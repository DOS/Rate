import { NextRequest, NextResponse } from 'next/server';
import { isRateDataUnavailableError } from '@/lib/isr-guards';
import {
  productRatingScore5,
  resolveListingPriceCurrency,
  resolveStoredRatingScore,
} from '@/lib/rate-domain';
import { normalizeRateLocale, type SupportedRateLocale } from '@/lib/rate-i18n';
import {
  EXTENSION_CAPABILITY_MATRIX,
  lookupExtensionProduct,
} from '@/server/rate';
import {
  BoundedSlidingWindowRateLimiter,
  buildPublicPolicyRateLimitHeaders,
  buildRateLimitHeaders,
  extractClientRateLimitKey,
  parseBoundedStringParam,
  parseOptionalVndPriceParam,
  type RateLimitCheckResult,
  withPublicReviewRisk,
  withPublicOfferReviewRisk,
  rateLimitExceededResponse,
} from '@/server/rate/api-handler';
import { parseApiDisplayLocale, withApiDisplayName } from '../../display-name';
import {
  HAS_CONTROL_CHAR_RE,
  HAS_LONE_SURROGATE_RE,
  appendItem,
  isPlainRecord,
  normalizeZero,
  safeIsArray,
  sanitizeLoneSurrogates,
  setOwnProperty,
  sliceUtf16Safe,
} from '@/lib/client-guards';

const CORS_HEADERS: Record<string, string> = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type, X-Rate-Extension-Version',
  'Access-Control-Expose-Headers':
    'RateLimit-Limit, RateLimit-Remaining, RateLimit-Reset, RateLimit-Policy',
  ...buildPublicPolicyRateLimitHeaders(60, 60),
  'X-Content-Type-Options': 'nosniff',
};

const ERROR_HEADERS: Record<string, string> = {
  ...CORS_HEADERS,
  'Cache-Control': 'no-store',
  'X-Content-Type-Options': 'nosniff',
};

const MAX_REQUEST_URL_LENGTH = 8_192;
const MAX_QUERY_PARAMS = 64;
const MAX_LOCALE_PARAM_LENGTH = 64;
const MAX_SANITIZE_DEPTH = 8;
const MAX_SANITIZE_KEYS = 256;
// Preserve per-offer price history maps for up to MAX_OFFER_ARRAY_ITEMS (500)
// offers while keeping generic plain records capped at MAX_SANITIZE_KEYS (256).
const MAX_BY_OFFER_KEYS = 512;
const MAX_SANITIZE_ARRAY_ITEMS = 1_024;
// Cover up to 1,000 history observations + 500 live_listing points produced by
// getMasterProductPriceHistory without dropping newest points.
const MAX_PRICE_HISTORY_POINTS = 1_536;
const MAX_OFFER_ARRAY_ITEMS = 500;

const UNSAFE_KEYS: ReadonlySet<string> = new Set([
  '__proto__',
  'constructor',
  'prototype',
]);
const ARRAY_INDEX_RE = /^(?:0|[1-9]\d*)$/;

type SearchParamsResult =
  | { readonly kind: 'ok'; readonly params: URLSearchParams }
  | { readonly kind: 'invalid_url' };

function isUnsafeKey(key: string): boolean {
  return UNSAFE_KEYS.has(key.toLowerCase());
}

function safeIsRateDataUnavailableError(error: unknown): boolean {
  try {
    return isRateDataUnavailableError(error) === true;
  } catch {
    return false;
  }
}

function buildNullProtoErrorBody(
  error: string,
  code?: string
): Record<string, unknown> {
  const body = Object.create(null) as Record<string, unknown>;
  setOwnProperty(body, 'ok', false);
  setOwnProperty(body, 'error', sanitizeLoneSurrogates(error));
  if (code !== undefined) {
    setOwnProperty(body, 'code', code);
  }
  return body;
}

function hasNonObjectProtoProp(obj: object, key: string): boolean {
  let cur: object | null = obj;
  while (cur !== null && cur !== Object.prototype) {
    if (Object.prototype.hasOwnProperty.call(cur, key)) {
      return true;
    }
    cur = Object.getPrototypeOf(cur);
  }
  return false;
}

function normalizeOptionalFiniteNumber(
  value: number | null | undefined
): number | undefined {
  if (typeof value !== 'number' || !Number.isFinite(value)) return undefined;
  return normalizeZero(value);
}

function normalizeNullableFiniteNumber(
  value: number | null | undefined
): number | null {
  if (typeof value !== 'number' || !Number.isFinite(value)) return null;
  return normalizeZero(value);
}

function safeGetOwn(obj: Record<string, unknown>, key: string): unknown {
  if (isUnsafeKey(key)) return undefined;
  try {
    return Object.hasOwn(obj, key) ? obj[key] : undefined;
  } catch {
    return undefined;
  }
}

function safeOwnRecordKeys(
  obj: Record<string, unknown>,
  maxKeys: number = MAX_SANITIZE_KEYS
): string[] {
  let rawKeys: string[];
  try {
    rawKeys = Object.keys(obj);
  } catch {
    return [];
  }
  const out: string[] = [];
  for (let i = 0; i < rawKeys.length && out.length < maxKeys; i += 1) {
    const key = rawKeys[i];
    if (typeof key === 'string' && !isUnsafeKey(key)) {
      appendItem(out, key);
    }
  }
  return out;
}

function safeArrayLength(arr: readonly unknown[]): number {
  try {
    const len = arr.length;
    return typeof len === 'number' && Number.isSafeInteger(len) && len >= 0
      ? len
      : 0;
  } catch {
    return 0;
  }
}

function isArrayIndexKey(key: string, length: number): boolean {
  if (!ARRAY_INDEX_RE.test(key)) return false;
  const index = Number.parseInt(key, 10);
  return Number.isSafeInteger(index) && index >= 0 && index < length;
}

function denseArrayItems<T>(
  input: unknown,
  maxItems: number = MAX_SANITIZE_ARRAY_ITEMS,
  preserveTail = false
): T[] {
  const out: T[] = [];
  if (!safeIsArray(input) || !Number.isSafeInteger(maxItems) || maxItems <= 0) {
    return out;
  }
  const len = safeArrayLength(input);
  if (len === 0) return out;
  let ownKeys: string[];
  try {
    ownKeys = Object.getOwnPropertyNames(input);
  } catch {
    return out;
  }
  const indices: number[] = [];
  for (let i = 0; i < ownKeys.length; i += 1) {
    const k = ownKeys[i];
    if (typeof k === 'string' && isArrayIndexKey(k, len)) {
      appendItem(indices, Number.parseInt(k, 10));
    }
  }
  indices.sort((a, b) => a - b);
  const start =
    preserveTail && indices.length > maxItems ? indices.length - maxItems : 0;
  const end = preserveTail
    ? indices.length
    : Math.min(indices.length, maxItems);
  for (let i = start; i < end; i += 1) {
    const idx = indices[i];
    if (idx === undefined) continue;
    let entry: unknown;
    try {
      if (!Object.hasOwn(input, idx)) continue;
      entry = input[idx];
    } catch {
      continue;
    }
    if (entry !== undefined) {
      appendItem(out, entry as T);
    }
  }
  return out;
}

function sanitizeJsonValue(
  value: unknown,
  depth = 0,
  seen: WeakSet<object> = new WeakSet<object>(),
  maxKeys: number = MAX_SANITIZE_KEYS,
  parentKey?: string,
  maxArrayItems: number = MAX_SANITIZE_ARRAY_ITEMS,
  preserveArrayTail = false
): unknown {
  if (depth > MAX_SANITIZE_DEPTH) return undefined;
  if (value === null || value === undefined || typeof value === 'boolean') {
    return value;
  }
  if (typeof value === 'string') return sanitizeLoneSurrogates(value);
  if (typeof value === 'number') {
    return Number.isFinite(value) ? normalizeZero(value) : null;
  }
  if (typeof value !== 'object') {
    return undefined;
  }
  if (seen.has(value)) {
    return undefined;
  }

  if (safeIsArray(value)) {
    seen.add(value);
    try {
      const dense = denseArrayItems<unknown>(
        value,
        maxArrayItems,
        preserveArrayTail
      );
      const out: unknown[] = [];
      for (let i = 0; i < dense.length; i += 1) {
        const sanitized = sanitizeJsonValue(dense[i], depth + 1, seen);
        if (sanitized !== undefined) {
          appendItem(out, sanitized);
        }
      }
      return out;
    } finally {
      seen.delete(value);
    }
  }

  if (isPlainRecord(value)) {
    seen.add(value);
    try {
      const keys = safeOwnRecordKeys(value, maxKeys);
      const out = Object.create(null) as Record<string, unknown>;
      for (let i = 0; i < keys.length; i += 1) {
        const key = keys[i];
        if (key === undefined) continue;
        const cleanKey = sanitizeLoneSurrogates(key);
        if (!cleanKey || isUnsafeKey(cleanKey)) continue;
        let prop: unknown;
        try {
          if (!Object.hasOwn(value, key)) continue;
          prop = value[key];
        } catch {
          continue;
        }
        if (prop === undefined) continue;
        const isRootPriceHistory = depth === 1 && parentKey === 'priceHistory';
        const childMaxKeys =
          isRootPriceHistory && cleanKey === 'byOffer'
            ? MAX_BY_OFFER_KEYS
            : MAX_SANITIZE_KEYS;
        const isPriceHistoryPoints =
          isRootPriceHistory && cleanKey === 'points';
        const childMaxArrayItems = isPriceHistoryPoints
          ? MAX_PRICE_HISTORY_POINTS
          : MAX_SANITIZE_ARRAY_ITEMS;
        const sanitized = sanitizeJsonValue(
          prop,
          depth + 1,
          seen,
          childMaxKeys,
          undefined,
          childMaxArrayItems,
          isPriceHistoryPoints
        );
        if (sanitized !== undefined) {
          setOwnProperty(out, cleanKey, sanitized);
        }
      }
      return out;
    } finally {
      seen.delete(value);
    }
  }

  return undefined;
}

function copySafeOwnRecord(
  obj: Record<string, unknown>,
  skipKeys?: ReadonlySet<string>,
  seen: WeakSet<object> = new WeakSet<object>(),
  depth = 0
): Record<string, unknown> {
  const out = Object.create(null) as Record<string, unknown>;
  if (depth > MAX_SANITIZE_DEPTH || seen.has(obj)) {
    return out;
  }
  seen.add(obj);
  try {
    const keys = safeOwnRecordKeys(obj, MAX_SANITIZE_KEYS);
    for (let i = 0; i < keys.length; i += 1) {
      const key = keys[i];
      if (key === undefined || skipKeys?.has(key)) continue;
      const cleanKey = sanitizeLoneSurrogates(key);
      if (!cleanKey || skipKeys?.has(cleanKey) || isUnsafeKey(cleanKey)) {
        continue;
      }
      let prop: unknown;
      try {
        if (!Object.hasOwn(obj, key)) continue;
        prop = obj[key];
      } catch {
        continue;
      }
      if (prop === undefined) continue;
      const sanitized = sanitizeJsonValue(
        prop,
        depth + 1,
        seen,
        MAX_SANITIZE_KEYS,
        depth === 0 ? cleanKey : undefined
      );
      if (sanitized !== undefined) {
        setOwnProperty(out, cleanKey, sanitized);
      }
    }
  } finally {
    seen.delete(obj);
  }
  return out;
}

function extractDenseOfferRecords<T>(
  value: unknown,
  seen: WeakSet<object>
): T[] {
  if (!safeIsArray(value) || seen.has(value)) return [];
  seen.add(value);
  try {
    const dense = denseArrayItems<unknown>(value, MAX_OFFER_ARRAY_ITEMS);
    const out: T[] = [];
    for (let i = 0; i < dense.length; i += 1) {
      const entry = dense[i];
      if (!isPlainRecord(entry) || seen.has(entry)) continue;
      appendItem(out, copySafeOwnRecord(entry, undefined, seen, 2) as T);
    }
    return out;
  } finally {
    seen.delete(value);
  }
}

function isMalformedRawUrl(rawUrl: string): boolean {
  if (
    rawUrl.length === 0 ||
    rawUrl.length > MAX_REQUEST_URL_LENGTH ||
    HAS_CONTROL_CHAR_RE.test(rawUrl) ||
    HAS_LONE_SURROGATE_RE.test(rawUrl)
  ) {
    return true;
  }
  const trimmed = rawUrl.trim();
  return (
    trimmed.length === 0 ||
    rawUrl.startsWith('//') ||
    rawUrl.startsWith('/\\') ||
    rawUrl.startsWith('\\') ||
    trimmed.startsWith('//') ||
    trimmed.startsWith('/\\') ||
    trimmed.startsWith('\\')
  );
}

function parseBoundedUrl(rawUrl: string): URL | null {
  if (isMalformedRawUrl(rawUrl)) return null;
  const trimmed = rawUrl.trim();
  const isRelative = trimmed.startsWith('/');
  let parsed: URL;
  try {
    parsed = isRelative
      ? new URL(trimmed, 'https://rate.vn')
      : new URL(trimmed);
  } catch {
    return null;
  }
  if (
    (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') ||
    (isRelative && parsed.origin !== 'https://rate.vn')
  ) {
    return null;
  }
  return parsed;
}

function copyBoundedSearchParams(
  rawParams: unknown
):
  | { readonly kind: 'ok'; readonly params: URLSearchParams }
  | { readonly kind: 'invalid_url' }
  | { readonly kind: 'unreadable' } {
  if (
    rawParams === null ||
    typeof rawParams !== 'object' ||
    safeIsArray(rawParams)
  ) {
    return { kind: 'unreadable' };
  }
  let hasEntries = false;
  try {
    hasEntries = hasNonObjectProtoProp(rawParams, 'entries');
  } catch {
    return { kind: 'unreadable' };
  }
  if (!hasEntries) {
    return { kind: 'unreadable' };
  }
  let entriesFn: unknown;
  try {
    entriesFn = (rawParams as { entries?: unknown }).entries;
  } catch {
    return { kind: 'unreadable' };
  }
  if (typeof entriesFn !== 'function') {
    return { kind: 'unreadable' };
  }

  const clean = new URLSearchParams();
  let count = 0;
  let totalChars = 0;
  try {
    const iterator = (entriesFn as (this: unknown) => Iterable<unknown>).call(
      rawParams
    );
    if (
      iterator === null ||
      iterator === undefined ||
      typeof (iterator as { [Symbol.iterator]?: unknown })[Symbol.iterator] !==
        'function'
    ) {
      return { kind: 'unreadable' };
    }
    for (const entry of iterator) {
      count += 1;
      if (count > MAX_QUERY_PARAMS) {
        return { kind: 'invalid_url' };
      }
      if (
        !safeIsArray(entry) ||
        entry.length < 2 ||
        !Object.hasOwn(entry, 0) ||
        !Object.hasOwn(entry, 1)
      ) {
        return { kind: 'unreadable' };
      }
      const rawKey = entry[0];
      const rawVal = entry[1];
      if (typeof rawKey !== 'string' || typeof rawVal !== 'string') {
        return { kind: 'invalid_url' };
      }
      if (
        HAS_LONE_SURROGATE_RE.test(rawKey) ||
        HAS_LONE_SURROGATE_RE.test(rawVal)
      ) {
        return { kind: 'invalid_url' };
      }
      totalChars += rawKey.length + rawVal.length + 2;
      if (totalChars > MAX_REQUEST_URL_LENGTH) {
        return { kind: 'invalid_url' };
      }
      if (!rawKey || isUnsafeKey(rawKey)) continue;
      URLSearchParams.prototype.append.call(clean, rawKey, rawVal);
    }
  } catch {
    return { kind: 'unreadable' };
  }
  return { kind: 'ok', params: clean };
}

function safeGetSearchParams(request: unknown): SearchParamsResult {
  if (
    request === undefined ||
    request === null ||
    typeof request !== 'object' ||
    safeIsArray(request)
  ) {
    return { kind: 'invalid_url' };
  }

  let hasNextUrl = false;
  try {
    hasNextUrl = hasNonObjectProtoProp(request, 'nextUrl');
  } catch {
    return { kind: 'invalid_url' };
  }

  let nextUrlParams: URLSearchParams | null = null;
  let validatedHref: string | null = null;
  if (hasNextUrl) {
    // Intentionally read outside a swallowing catch so a non-Proxy request
    // whose own `nextUrl` getter throws propagates to GET's 500 handler.
    const nextUrl = (request as { nextUrl?: unknown }).nextUrl;
    if (nextUrl !== undefined) {
      if (
        nextUrl === null ||
        typeof nextUrl !== 'object' ||
        safeIsArray(nextUrl)
      ) {
        return { kind: 'invalid_url' };
      }
      let parsedHrefParams: URLSearchParams | null = null;
      try {
        if (hasNonObjectProtoProp(nextUrl, 'href')) {
          const href = (nextUrl as { href?: unknown }).href;
          if (href !== undefined) {
            if (typeof href !== 'string') {
              return { kind: 'invalid_url' };
            }
            const parsedHref = parseBoundedUrl(href);
            if (parsedHref === null) {
              return { kind: 'invalid_url' };
            }
            const copiedHref = copyBoundedSearchParams(parsedHref.searchParams);
            if (copiedHref.kind !== 'ok') {
              return { kind: 'invalid_url' };
            }
            validatedHref = href;
            parsedHrefParams = copiedHref.params;
          }
        }
      } catch {
        // Continue to searchParams or request.url fallback if href throws.
      }
      try {
        if (hasNonObjectProtoProp(nextUrl, 'searchParams')) {
          const rawSp = (nextUrl as { searchParams?: unknown }).searchParams;
          if (rawSp !== undefined) {
            const copied = copyBoundedSearchParams(rawSp);
            if (copied.kind === 'invalid_url') {
              return copied;
            }
            if (copied.kind === 'ok') {
              nextUrlParams = copied.params;
            }
          }
        }
      } catch {
        // Fall back to parsedHrefParams or request.url below.
      }
      if (nextUrlParams === null && parsedHrefParams !== null) {
        nextUrlParams = parsedHrefParams;
      }
    }
  }

  try {
    if (hasNonObjectProtoProp(request, 'url')) {
      const rawUrl = (request as { url?: unknown }).url;
      if (rawUrl !== undefined) {
        if (typeof rawUrl !== 'string') {
          return { kind: 'invalid_url' };
        }
        if (validatedHref !== null && rawUrl === validatedHref) {
          return {
            kind: 'ok',
            params: nextUrlParams ?? new URLSearchParams(),
          };
        }
        const parsed = parseBoundedUrl(rawUrl);
        if (!parsed) {
          return { kind: 'invalid_url' };
        }
        const copied = copyBoundedSearchParams(parsed.searchParams);
        if (copied.kind !== 'ok') {
          return { kind: 'invalid_url' };
        }
        return nextUrlParams !== null
          ? { kind: 'ok', params: nextUrlParams }
          : copied;
      }
    }
  } catch {
    return { kind: 'invalid_url' };
  }

  if (nextUrlParams !== null) {
    return { kind: 'ok', params: nextUrlParams };
  }

  return { kind: 'invalid_url' };
}

function safeQueryParam(sp: URLSearchParams, key: string): string | null {
  if (isUnsafeKey(key)) return null;
  try {
    const raw = URLSearchParams.prototype.get.call(sp, key);
    return typeof raw === 'string' ? sanitizeLoneSurrogates(raw) : null;
  } catch {
    return null;
  }
}

function safeDisplayLocale(sp: URLSearchParams): SupportedRateLocale {
  const fromSp = safeQueryParam(sp, 'locale');
  if (fromSp === null) {
    return 'vi';
  }
  const bounded = sliceUtf16Safe(fromSp, MAX_LOCALE_PARAM_LENGTH);
  try {
    const synthetic = Object.create(null) as { url: string };
    synthetic.url = `https://rate.vn/api/v1/rate/extension/lookup?locale=${encodeURIComponent(bounded)}`;
    return parseApiDisplayLocale(synthetic as unknown as NextRequest);
  } catch {
    return normalizeRateLocale(bounded);
  }
}

function safeExtractClientIp(request: NextRequest): string {
  if (request === null || typeof request !== 'object') {
    throw new Error('Invalid request headers');
  }
  let headers: Headers | undefined;
  try {
    headers = hasNonObjectProtoProp(request, 'headers')
      ? request.headers
      : undefined;
  } catch {
    throw new Error('Invalid request headers');
  }
  const rawKey = extractClientRateLimitKey(headers);
  return typeof rawKey === 'string'
    ? sanitizeLoneSurrogates(rawKey)
    : 'unknown';
}

const LOOKUP_OVERRIDE_KEYS: ReadonlySet<string> = new Set([
  'masterProduct',
  'item',
  'matchedOffer',
  'allOffers',
  'topCheaperOffers',
  'merchantProfile',
]);

const lookupRateLimiter = new BoundedSlidingWindowRateLimiter({
  windowMs: 60_000,
  maxRequests: 60,
  maxBuckets: 2_000,
});

export async function OPTIONS() {
  const response = new NextResponse(null, {
    status: 204,
    headers: CORS_HEADERS,
  });
  try {
    const existing = response.headers.get('X-Content-Type-Options');
    if (
      typeof existing !== 'string' ||
      existing.trim().toLowerCase() !== 'nosniff'
    ) {
      response.headers.set('X-Content-Type-Options', 'nosniff');
    }
  } catch {
    // Preserve 204 preflight response if header mutation fails.
  }
  return response;
}

/**
 * GET /api/v1/rate/extension/lookup
 * Fast-Path Read-Only Lookup for Rate Browser Extension MV3 (Two-Speed Hybrid Architecture v2).
 * Query parameters:
 * - platform: shopee | lazada | tiki | tiktok | cellphones | tgdd | fptshop | hoangha | didongviet | phongvu | dienmayxanh | topzone | gearvn | nguyenkim | shopdunk | hacom | clickbuy | viettelstore | pico | mediamart | memoryzone | anphatpc
 * - externalId: platform item ID or shopId_itemId
 * - shopId: platform shop ID
 * - url: product URL (automatically canonicalized, stripping tracking params)
 * - title: product title on page
 * - selectedVariant: selected SKU / storage tier label on DOM (e.g. "256GB")
 * - price: observed current price in VND
 * - originalPrice: observed strikethrough price in VND
 * - mode: 'pill' (lightweight summary for Shadow DOM badge) | 'full' (complete history & reviews for Side Panel)
 */
export async function GET(request: NextRequest) {
  let rateLimitCheck: RateLimitCheckResult | null = null;
  try {
    const clientIp = safeExtractClientIp(request);
    rateLimitCheck = lookupRateLimiter.check(clientIp);
    if (!rateLimitCheck.allowed) {
      // The same 429 as /lookup and /inspect (DOS/Rate#1377).
      return rateLimitExceededResponse(
        'Rate limit exceeded. Maximum 60 lookup requests per minute.',
        ERROR_HEADERS,
        60,
        { ...rateLimitCheck, windowSeconds: 60 }
      );
    }

    const searchParamsResult = safeGetSearchParams(request);
    if (searchParamsResult.kind === 'invalid_url') {
      return NextResponse.json(
        buildNullProtoErrorBody('Invalid request query', 'INVALID_QUERY'),
        {
          status: 400,
          headers: {
            ...ERROR_HEADERS,
            ...buildRateLimitHeaders(rateLimitCheck),
            'X-Content-Type-Options': 'nosniff',
          },
        }
      );
    }

    const sp = searchParamsResult.params;
    const locale = safeDisplayLocale(sp);
    const platform = parseBoundedStringParam(
      safeQueryParam(sp, 'platform'),
      32
    );
    const externalId = parseBoundedStringParam(
      safeQueryParam(sp, 'externalId'),
      128
    );
    const shopId = parseBoundedStringParam(safeQueryParam(sp, 'shopId'), 120);
    const url = parseBoundedStringParam(safeQueryParam(sp, 'url'), 1024);
    const title = parseBoundedStringParam(safeQueryParam(sp, 'title'), 320);
    const selectedVariant = parseBoundedStringParam(
      safeQueryParam(sp, 'selectedVariant') ?? safeQueryParam(sp, 'skuText'),
      160
    );
    const mode = safeQueryParam(sp, 'mode') === 'pill' ? 'pill' : 'full';

    if (!url && !title && !externalId) {
      const missingBody = buildNullProtoErrorBody(
        'At least one of ?url=, ?title=, or ?externalId= must be provided.'
      );
      setOwnProperty(
        missingBody,
        'capabilities',
        sanitizeJsonValue(EXTENSION_CAPABILITY_MATRIX)
      );
      return NextResponse.json(missingBody, {
        status: 400,
        headers: {
          ...ERROR_HEADERS,
          ...buildRateLimitHeaders(rateLimitCheck),
          'X-Content-Type-Options': 'nosniff',
        },
      });
    }

    const categoryParam = parseBoundedStringParam(
      safeQueryParam(sp, 'category') ?? safeQueryParam(sp, 'categorySlug'),
      64
    );
    const currencyParam = parseBoundedStringParam(
      safeQueryParam(sp, 'currency'),
      16
    );
    const resolvedParamCurrency = resolveListingPriceCurrency({
      categorySlug: categoryParam,
      currency: currencyParam,
    });
    const price = normalizeOptionalFiniteNumber(
      parseOptionalVndPriceParam(
        safeQueryParam(sp, 'price'),
        undefined,
        resolvedParamCurrency
      )
    );
    const originalPrice = normalizeOptionalFiniteNumber(
      parseOptionalVndPriceParam(
        safeQueryParam(sp, 'originalPrice'),
        undefined,
        resolvedParamCurrency
      )
    );

    const rawResult = await lookupExtensionProduct({
      platform,
      externalId,
      shopId,
      url,
      title,
      selectedVariant,
      categorySlug: categoryParam,
      currency: currencyParam,
      price,
      originalPrice,
      mode,
    });

    if (!isPlainRecord(rawResult)) {
      throw new Error('Invalid extension lookup result');
    }

    const rootSeen = new WeakSet<object>();
    const rawCategorySlug = safeGetOwn(rawResult, 'categorySlug');
    const safeCategorySlug =
      typeof rawCategorySlug === 'string'
        ? sanitizeLoneSurrogates(rawCategorySlug)
        : null;
    const rawMasterProduct = safeGetOwn(rawResult, 'masterProduct');
    const rawItem = safeGetOwn(rawResult, 'item');
    const rawMatchedOffer = safeGetOwn(rawResult, 'matchedOffer');
    const rawAllOffers = safeGetOwn(rawResult, 'allOffers');
    const rawTopCheaperOffers = safeGetOwn(rawResult, 'topCheaperOffers');
    const rawMerchantProfile = safeGetOwn(rawResult, 'merchantProfile');

    const safeBase = copySafeOwnRecord(
      rawResult,
      LOOKUP_OVERRIDE_KEYS,
      rootSeen,
      0
    );
    rootSeen.add(rawResult);

    const result = {
      allOffers: extractDenseOfferRecords<
        Parameters<typeof withPublicOfferReviewRisk>[0]
      >(rawAllOffers, rootSeen),
      topCheaperOffers: extractDenseOfferRecords<
        Parameters<typeof withPublicOfferReviewRisk>[0]
      >(rawTopCheaperOffers, rootSeen),
    };

    let masterProduct: Record<string, unknown> | null = null;
    if (isPlainRecord(rawMasterProduct) && !rootSeen.has(rawMasterProduct)) {
      const safeMasterBase = copySafeOwnRecord(
        rawMasterProduct,
        undefined,
        rootSeen,
        1
      );
      setOwnProperty(
        safeMasterBase,
        'rating_score',
        normalizeNullableFiniteNumber(
          resolveStoredRatingScore(
            safeMasterBase as Parameters<typeof resolveStoredRatingScore>[0]
          )
        ) || null
      );
      setOwnProperty(
        safeMasterBase,
        'rating_score_5',
        normalizeNullableFiniteNumber(
          productRatingScore5(
            safeMasterBase as Parameters<typeof productRatingScore5>[0]
          )
        )
      );
      const masterWithDisplay = withApiDisplayName(
        safeMasterBase as unknown as Parameters<typeof withApiDisplayName>[0],
        locale,
        { categorySlug: safeCategorySlug }
      );
      const cleanMaster = sanitizeJsonValue(masterWithDisplay, 1, rootSeen);
      masterProduct = isPlainRecord(cleanMaster) ? cleanMaster : null;
    }

    let itemPayload: Record<string, unknown> | undefined;
    if (isPlainRecord(rawItem) && !rootSeen.has(rawItem)) {
      const safeItemBase = copySafeOwnRecord(rawItem, undefined, rootSeen, 1);
      const itemWithDisplay = withApiDisplayName(
        safeItemBase as unknown as Parameters<typeof withApiDisplayName>[0],
        locale,
        { categorySlug: safeCategorySlug }
      );
      const cleanItem = sanitizeJsonValue(itemWithDisplay, 1, rootSeen);
      if (isPlainRecord(cleanItem)) {
        itemPayload = cleanItem;
      }
    }

    let matchedOffer: Record<string, unknown> | null = null;
    if (isPlainRecord(rawMatchedOffer) && !rootSeen.has(rawMatchedOffer)) {
      const safeMatchedBase = copySafeOwnRecord(
        rawMatchedOffer,
        undefined,
        rootSeen,
        1
      );
      const matchedWithRisk = withPublicOfferReviewRisk(
        safeMatchedBase as Parameters<typeof withPublicOfferReviewRisk>[0]
      );
      const cleanMatched = sanitizeJsonValue(matchedWithRisk, 1, rootSeen);
      matchedOffer = isPlainRecord(cleanMatched) ? cleanMatched : null;
    }

    // A seller with no analysed review has no review risk (#1258,
    // #1376), on the store card and on every offer alike.
    const mappedOffers = {
      allOffers: result.allOffers.map(withPublicOfferReviewRisk),
      topCheaperOffers: result.topCheaperOffers.map(withPublicOfferReviewRisk),
    };
    const sanitizedAllOffers = sanitizeJsonValue(
      mappedOffers.allOffers,
      1,
      rootSeen
    );
    const sanitizedTopCheaperOffers = sanitizeJsonValue(
      mappedOffers.topCheaperOffers,
      1,
      rootSeen
    );

    let merchantProfile: Record<string, unknown> | null = null;
    if (
      isPlainRecord(rawMerchantProfile) &&
      !rootSeen.has(rawMerchantProfile)
    ) {
      const safeMerchantBase = copySafeOwnRecord(
        rawMerchantProfile,
        undefined,
        rootSeen,
        1
      );
      const merchantWithRisk = withPublicReviewRisk(
        safeMerchantBase as Parameters<typeof withPublicReviewRisk>[0]
      );
      const cleanMerchant = sanitizeJsonValue(merchantWithRisk, 1, rootSeen);
      merchantProfile = isPlainRecord(cleanMerchant) ? cleanMerchant : null;
    }

    setOwnProperty(safeBase, 'masterProduct', masterProduct);
    if (itemPayload !== undefined) {
      setOwnProperty(safeBase, 'item', itemPayload);
    }
    setOwnProperty(safeBase, 'matchedOffer', matchedOffer);
    setOwnProperty(
      safeBase,
      'allOffers',
      safeIsArray(sanitizedAllOffers) ? sanitizedAllOffers : []
    );
    setOwnProperty(
      safeBase,
      'topCheaperOffers',
      safeIsArray(sanitizedTopCheaperOffers) ? sanitizedTopCheaperOffers : []
    );
    setOwnProperty(safeBase, 'merchantProfile', merchantProfile);

    const responseBody = Object.create(null) as Record<string, unknown>;
    setOwnProperty(responseBody, 'ok', true);
    setOwnProperty(responseBody, 'data', safeBase);

    return NextResponse.json(responseBody, {
      status: 200,
      headers: {
        ...CORS_HEADERS,
        ...buildPublicPolicyRateLimitHeaders(rateLimitCheck.limit, 60),
        'Cache-Control': 'public, s-maxage=30, stale-while-revalidate=120',
        'X-Content-Type-Options': 'nosniff',
      },
    });
  } catch (error) {
    if (safeIsRateDataUnavailableError(error)) {
      return NextResponse.json(
        buildNullProtoErrorBody(
          'Extension lookup is temporarily unavailable',
          'SERVICE_UNAVAILABLE'
        ),
        {
          status: 503,
          headers: {
            ...ERROR_HEADERS,
            ...(rateLimitCheck
              ? buildRateLimitHeaders(rateLimitCheck)
              : buildPublicPolicyRateLimitHeaders(60, 60)),
            'X-Content-Type-Options': 'nosniff',
          },
        }
      );
    }
    return NextResponse.json(
      buildNullProtoErrorBody('Failed to lookup extension product'),
      {
        status: 500,
        headers: {
          ...ERROR_HEADERS,
          ...(rateLimitCheck
            ? buildRateLimitHeaders(rateLimitCheck)
            : buildPublicPolicyRateLimitHeaders(60, 60)),
          'X-Content-Type-Options': 'nosniff',
        },
      }
    );
  }
}
