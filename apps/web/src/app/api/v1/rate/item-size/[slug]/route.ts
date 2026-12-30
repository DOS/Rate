import { NextResponse } from 'next/server';
import { isRateDataUnavailableError } from '@/lib/isr-guards';
import { loadItemSizePanel } from '@/server/rate/item-page';
import {
  DATA_FRESHNESS_HEADER,
  DATA_FRESHNESS_UNKNOWN,
  classifyHttpOutcome,
  extractRequestUserAgent,
  recordPublicApiCallMetric,
  resolveNewestFreshnessIso,
  safeExtractRecordsFreshness,
  startMonotonicTimer,
} from '@/server/rate/agent-telemetry';
import {
  PUBLIC_API_CORS_HEADERS,
  jsonApiError,
  withPublicOfferReviewRisk,
} from '@/server/rate/api-handler';
import { normalizeRateLocale, type SupportedRateLocale } from '@/lib/rate-i18n';
import { parseApiDisplayLocale } from '../../display-name';
import {
  HAS_CONTROL_CHAR_RE,
  HAS_LONE_SURROGATE_RE,
  appendItem,
  isPlainRecord,
  normalizeZero,
  safeIsArray,
  safeIsError,
  sanitizeLoneSurrogates,
  setOwnProperty,
  sliceUtf16Safe,
} from '@/lib/client-guards';

const UNSAFE_KEYS: ReadonlySet<string> = new Set([
  '__proto__',
  'constructor',
  'prototype',
]);
const ARRAY_INDEX_RE = /^(?:0|[1-9]\d*)$/;
const VALID_SLUG_RE = /^[a-zA-Z0-9._-]+$/;
const MAX_SLUG_LENGTH = 120;
const MAX_ITEM_SIZE_OFFERS = 500;
const MAX_REQUEST_URL_LENGTH = 8_192;
const MAX_QUERY_PARAMS = 64;
const MAX_LOCALE_PARAM_LENGTH = 64;
const MAX_SANITIZE_DEPTH = 8;
const MAX_SANITIZE_KEYS = 256;
// Preserve per-offer price history maps for up to MAX_ITEM_SIZE_OFFERS (500)
// offers while keeping generic plain records capped at MAX_SANITIZE_KEYS (256).
const MAX_BY_OFFER_KEYS = 512;
// Match getMasterProductPriceHistory()'s 1,000-observation window so lazy
// size charts never drop the newest chronological history points.
const MAX_SANITIZE_ARRAY_ITEMS = 1_000;

const ERROR_HEADERS: Record<string, string> = {
  ...PUBLIC_API_CORS_HEADERS,
  'Cache-Control': 'no-store',
  'X-Content-Type-Options': 'nosniff',
};

type SearchParamsResult =
  | { readonly kind: 'ok'; readonly params: URLSearchParams }
  | { readonly kind: 'invalid_url' };

function isUnsafeKey(key: string): boolean {
  return UNSAFE_KEYS.has(key.toLowerCase());
}

function safeGetOwn(obj: unknown, key: string): unknown {
  if (isUnsafeKey(key) || obj === null || typeof obj !== 'object') {
    return undefined;
  }
  try {
    return Object.hasOwn(obj, key)
      ? (obj as Record<string, unknown>)[key]
      : undefined;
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
  maxItems: number = MAX_ITEM_SIZE_OFFERS
): T[] {
  const out: T[] = [];
  if (!safeIsArray(input)) return out;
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
  const limit = Math.min(indices.length, maxItems);
  for (let i = 0; i < limit; i += 1) {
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

function safeIsRateDataUnavailableError(error: unknown): boolean {
  try {
    return isRateDataUnavailableError(error) === true;
  } catch {
    return false;
  }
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
      if (typeof rawKey !== 'string' || typeof rawVal !== 'string') continue;
      totalChars += rawKey.length + rawVal.length + 2;
      if (totalChars > MAX_REQUEST_URL_LENGTH) {
        return { kind: 'invalid_url' };
      }
      const key = sanitizeLoneSurrogates(rawKey);
      if (!key || isUnsafeKey(key)) continue;
      clean.append(key, sanitizeLoneSurrogates(rawVal));
    }
  } catch {
    return { kind: 'unreadable' };
  }
  return { kind: 'ok', params: clean };
}

function safeGetSearchParams(request: Request): SearchParamsResult {
  if (request === null || typeof request !== 'object' || safeIsArray(request)) {
    return { kind: 'ok', params: new URLSearchParams() };
  }

  let nextUrlParams: URLSearchParams | null = null;
  let validatedHref: string | null = null;
  try {
    if (hasNonObjectProtoProp(request, 'nextUrl')) {
      const nextUrl = (request as { nextUrl?: unknown }).nextUrl;
      if (
        nextUrl !== null &&
        typeof nextUrl === 'object' &&
        !safeIsArray(nextUrl)
      ) {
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
              const copiedHref = copyBoundedSearchParams(
                parsedHref.searchParams
              );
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
            const copied = copyBoundedSearchParams(
              (nextUrl as { searchParams?: unknown }).searchParams
            );
            if (copied.kind === 'invalid_url') {
              return copied;
            }
            if (copied.kind === 'ok') {
              nextUrlParams = copied.params;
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
  } catch {
    // Fallback to request.url below (e.g. revoked Proxy or throwing getter).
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
    // Return nextUrlParams or empty params on revoked Proxy or throwing request.url getter.
  }

  if (nextUrlParams !== null) {
    return { kind: 'ok', params: nextUrlParams };
  }

  return { kind: 'ok', params: new URLSearchParams() };
}

function safeGetParam(sp: URLSearchParams, key: string): string | null {
  if (isUnsafeKey(key)) return null;
  try {
    const val = URLSearchParams.prototype.get.call(sp, key);
    return typeof val === 'string' ? sanitizeLoneSurrogates(val) : null;
  } catch {
    return null;
  }
}

function safeDisplayLocale(sp: URLSearchParams): SupportedRateLocale {
  const fromSp = safeGetParam(sp, 'locale');
  if (fromSp === null) {
    return 'vi';
  }
  try {
    const bounded = sliceUtf16Safe(fromSp, MAX_LOCALE_PARAM_LENGTH);
    const synthetic = Object.create(null) as { url: string };
    synthetic.url = `https://rate.vn/api/v1/rate/item-size?locale=${encodeURIComponent(bounded)}`;
    return parseApiDisplayLocale(synthetic as unknown as Request);
  } catch {
    return normalizeRateLocale(fromSp);
  }
}

function sanitizeJsonValue(
  value: unknown,
  depth = 0,
  seen: WeakSet<object> = new WeakSet<object>(),
  maxKeys: number = MAX_SANITIZE_KEYS,
  parentKey?: string
): unknown {
  if (depth > MAX_SANITIZE_DEPTH) return undefined;
  if (value === null || value === undefined || typeof value === 'boolean') {
    return value;
  }
  if (typeof value === 'string') {
    return sanitizeLoneSurrogates(value);
  }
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
      const dense = denseArrayItems<unknown>(value, MAX_SANITIZE_ARRAY_ITEMS);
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
      const out = Object.create(null) as Record<string, unknown>;
      const keys = safeOwnRecordKeys(value, maxKeys);
      for (let i = 0; i < keys.length; i += 1) {
        const key = keys[i];
        if (key === undefined) continue;
        const cleanKey = sanitizeLoneSurrogates(key);
        if (!cleanKey || isUnsafeKey(cleanKey)) continue;
        const prop = safeGetOwn(value, key);
        if (prop === undefined) continue;
        const childMaxKeys =
          depth === 1 && parentKey === 'priceHistory' && cleanKey === 'byOffer'
            ? MAX_BY_OFFER_KEYS
            : MAX_SANITIZE_KEYS;
        const sanitized = sanitizeJsonValue(
          prop,
          depth + 1,
          seen,
          childMaxKeys,
          cleanKey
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

function cloneOwnPlainRecordStrict(
  record: Record<string, unknown>
): Record<string, unknown> {
  const out = Object.create(null) as Record<string, unknown>;
  const keys = Object.keys(record);
  const limit = Math.min(keys.length, MAX_SANITIZE_KEYS);
  for (let i = 0; i < limit; i += 1) {
    const key = keys[i];
    if (key === undefined || isUnsafeKey(key)) continue;
    const cleanKey = sanitizeLoneSurrogates(key);
    if (!cleanKey || isUnsafeKey(cleanKey)) continue;
    // Read own enumerable values without an inner catch so a throwing getter
    // skips the malformed offer instead of crashing downstream serialization.
    const val = record[key];
    setOwnProperty(out, cleanKey, val);
  }
  return out;
}

function safeMapPublicOffers(rawOffers: unknown): Record<string, unknown>[] {
  const items = denseArrayItems<unknown>(rawOffers, MAX_ITEM_SIZE_OFFERS);
  try {
    const snapshots: Parameters<typeof withPublicOfferReviewRisk>[0][] = [];
    for (let i = 0; i < items.length; i += 1) {
      const offer = items[i];
      if (!isPlainRecord(offer)) {
        throw new TypeError('Malformed offer record');
      }
      appendItem(
        snapshots,
        cloneOwnPlainRecordStrict(offer) as Parameters<
          typeof withPublicOfferReviewRisk
        >[0]
      );
    }
    const mapped = snapshots.map(withPublicOfferReviewRisk);
    const out: Record<string, unknown>[] = [];
    for (let i = 0; i < mapped.length; i += 1) {
      const item = mapped[i];
      if (!isPlainRecord(item)) {
        throw new TypeError('Malformed public offer');
      }
      const strictMapped = cloneOwnPlainRecordStrict(item);
      const sanitized = sanitizeJsonValue(strictMapped, 1);
      if (!isPlainRecord(sanitized)) {
        throw new TypeError('Malformed sanitized offer');
      }
      appendItem(out, sanitized);
    }
    return out;
  } catch {
    const out: Record<string, unknown>[] = [];
    for (let i = 0; i < items.length; i += 1) {
      const offer = items[i];
      if (!isPlainRecord(offer)) continue;
      try {
        const snapshot = cloneOwnPlainRecordStrict(offer);
        const mapped = withPublicOfferReviewRisk(
          snapshot as Parameters<typeof withPublicOfferReviewRisk>[0]
        );
        if (!isPlainRecord(mapped)) continue;
        const strictMapped = cloneOwnPlainRecordStrict(mapped);
        const sanitized = sanitizeJsonValue(strictMapped, 1);
        if (isPlainRecord(sanitized)) {
          appendItem(out, sanitized);
        }
      } catch {
        // Skip malformed offer records or throwing getters.
      }
    }
    return out;
  }
}

// Cached via `withRateDataCache` inside `loadItemSizePanel` and edge
// `Cache-Control` (5 min fresh, 10 min stale-while-revalidate). Dynamic route
// execution allows `OPTIONS()` preflight without Next.js ISR prerender
// rejecting non-GET handlers (#1285, #1811).
export async function OPTIONS() {
  const response = new NextResponse(null, {
    status: 204,
    headers: {
      ...PUBLIC_API_CORS_HEADERS,
      'X-Content-Type-Options': 'nosniff',
      [DATA_FRESHNESS_HEADER]: DATA_FRESHNESS_UNKNOWN,
    },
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

type RouteContext = { params: Promise<{ slug: string }> };

/**
 * GET /api/v1/rate/item-size/{variant slug}
 * One size of an Item page, loaded when the size is picked on an Item with
 * many sizes (DOS/Rate#1285): its price strip data, history and offers. Only
 * while `RATE_ITEM_MODEL` is on; 404 otherwise.
 */
export async function GET(request: Request, context: RouteContext) {
  const readElapsedMs = startMonotonicTimer();

  let userAgent: string | null = null;
  try {
    const rawUa = extractRequestUserAgent(request);
    userAgent = typeof rawUa === 'string' ? rawUa : null;
  } catch {
    userAgent = null;
  }

  let response: NextResponse;
  try {
    response = await handleItemSizeGet(request, context);
  } catch (error) {
    if (safeIsRateDataUnavailableError(error)) {
      const outageBody = Object.create(null) as Record<string, unknown>;
      setOwnProperty(outageBody, 'ok', false);
      setOwnProperty(
        outageBody,
        'error',
        'Item size detail is temporarily unavailable'
      );
      setOwnProperty(outageBody, 'code', 'SERVICE_UNAVAILABLE');
      response = NextResponse.json(outageBody, {
        status: 503,
        headers: ERROR_HEADERS,
      });
    } else {
      response = jsonApiError(
        500,
        'Failed to load the size',
        safeIsError(error) ? error : undefined,
        ERROR_HEADERS
      );
    }
  }

  try {
    if (!response.headers.has(DATA_FRESHNESS_HEADER)) {
      response.headers.set(DATA_FRESHNESS_HEADER, DATA_FRESHNESS_UNKNOWN);
    }
  } catch {
    // Never let freshness header enforcement break a built response.
  }

  try {
    const status = typeof response.status === 'number' ? response.status : 500;
    recordPublicApiCallMetric({
      endpoint: '/api/v1/rate/item-size/[slug]',
      userAgent,
      outcome: classifyHttpOutcome(status),
      durationMs: readElapsedMs(),
    });
  } catch {
    // Telemetry failures must never reject API responses.
  }

  return response;
}

function safeExtractItemSizeFreshness(
  product: Record<string, unknown>,
  offers: readonly unknown[]
): string {
  try {
    const candidates: string[] = [];
    const productFreshness = safeExtractRecordsFreshness(product);
    if (productFreshness !== DATA_FRESHNESS_UNKNOWN) {
      appendItem(candidates, productFreshness);
    }
    const offersFreshness = safeExtractRecordsFreshness(offers, undefined, {
      chunked: true,
    });
    if (offersFreshness !== DATA_FRESHNESS_UNKNOWN) {
      appendItem(candidates, offersFreshness);
    }
    return candidates.length > 0
      ? resolveNewestFreshnessIso(candidates)
      : DATA_FRESHNESS_UNKNOWN;
  } catch {
    return DATA_FRESHNESS_UNKNOWN;
  }
}

async function handleItemSizeGet(
  request: Request,
  context: RouteContext
): Promise<NextResponse> {
  try {
    const searchParamsResult = safeGetSearchParams(request);
    if (searchParamsResult.kind === 'invalid_url') {
      const invalidQueryBody = Object.create(null) as Record<string, unknown>;
      setOwnProperty(invalidQueryBody, 'ok', false);
      setOwnProperty(invalidQueryBody, 'error', 'Invalid request query');
      setOwnProperty(invalidQueryBody, 'code', 'INVALID_QUERY');
      return NextResponse.json(invalidQueryBody, {
        status: 400,
        headers: ERROR_HEADERS,
      });
    }

    const locale = safeDisplayLocale(searchParamsResult.params);
    const resolvedParams =
      context !== null &&
      typeof context === 'object' &&
      !safeIsArray(context) &&
      hasNonObjectProtoProp(context, 'params')
        ? await context.params
        : undefined;
    const rawSlug = isPlainRecord(resolvedParams)
      ? safeGetOwn(resolvedParams, 'slug')
      : undefined;
    if (
      typeof rawSlug !== 'string' ||
      rawSlug.length > MAX_SLUG_LENGTH * 2 ||
      HAS_CONTROL_CHAR_RE.test(rawSlug) ||
      HAS_LONE_SURROGATE_RE.test(rawSlug)
    ) {
      return jsonApiError(
        400,
        'Invalid product slug',
        undefined,
        ERROR_HEADERS
      );
    }
    const cleanSlug = rawSlug.trim();
    if (
      !cleanSlug ||
      cleanSlug.length > MAX_SLUG_LENGTH ||
      cleanSlug.includes('..') ||
      cleanSlug.endsWith('.') ||
      isUnsafeKey(cleanSlug) ||
      !VALID_SLUG_RE.test(cleanSlug)
    ) {
      return jsonApiError(
        400,
        'Invalid product slug',
        undefined,
        ERROR_HEADERS
      );
    }

    const data = await loadItemSizePanel(cleanSlug);
    if (!data) {
      const notFoundBody = Object.create(null) as Record<string, unknown>;
      setOwnProperty(notFoundBody, 'ok', false);
      setOwnProperty(notFoundBody, 'error', 'Product not found');
      setOwnProperty(notFoundBody, 'code', 'NOT_FOUND');
      return NextResponse.json(notFoundBody, {
        status: 404,
        headers: ERROR_HEADERS,
      });
    }
    if (!isPlainRecord(data)) {
      return jsonApiError(
        500,
        'Failed to load the size',
        undefined,
        ERROR_HEADERS
      );
    }

    const rawProduct = safeGetOwn(data, 'product');
    if (!isPlainRecord(rawProduct)) {
      return jsonApiError(
        500,
        'Failed to load the size',
        undefined,
        ERROR_HEADERS
      );
    }

    const rawDisplayNames = safeGetOwn(rawProduct, 'display_names');
    const localizedName = isPlainRecord(rawDisplayNames)
      ? safeGetOwn(rawDisplayNames, locale)
      : undefined;
    const rawName = safeGetOwn(rawProduct, 'name');
    const displayName = sanitizeLoneSurrogates(
      typeof localizedName === 'string'
        ? localizedName
        : typeof rawName === 'string'
          ? rawName
          : ''
    );

    const rootSeen = new WeakSet<object>([data]);
    const sanitizedProduct = sanitizeJsonValue(rawProduct, 1, rootSeen);
    const safeProduct = isPlainRecord(sanitizedProduct)
      ? sanitizedProduct
      : (Object.create(null) as Record<string, unknown>);
    setOwnProperty(safeProduct, 'display_name', displayName);

    const publicOffers = safeMapPublicOffers(safeGetOwn(data, 'offers'));

    const safeData = Object.create(null) as Record<string, unknown>;
    const dataKeys = safeOwnRecordKeys(data, MAX_SANITIZE_KEYS);
    for (let i = 0; i < dataKeys.length; i += 1) {
      const key = dataKeys[i];
      if (key === undefined) continue;
      const cleanKey = sanitizeLoneSurrogates(key);
      if (
        !cleanKey ||
        isUnsafeKey(cleanKey) ||
        cleanKey === 'product' ||
        cleanKey === 'offers'
      ) {
        continue;
      }
      const sanitized = sanitizeJsonValue(
        safeGetOwn(data, key),
        1,
        rootSeen,
        MAX_SANITIZE_KEYS,
        cleanKey
      );
      if (sanitized !== undefined) {
        setOwnProperty(safeData, cleanKey, sanitized);
      }
    }
    setOwnProperty(safeData, 'product', safeProduct);
    setOwnProperty(safeData, 'offers', publicOffers);

    const responseBody = Object.create(null) as Record<string, unknown>;
    setOwnProperty(responseBody, 'ok', true);
    // A seller with no analysed review has no review risk (#1376).
    setOwnProperty(responseBody, 'data', safeData);

    return NextResponse.json(responseBody, {
      status: 200,
      headers: {
        ...PUBLIC_API_CORS_HEADERS,
        [DATA_FRESHNESS_HEADER]: safeExtractItemSizeFreshness(
          safeProduct,
          publicOffers
        ),
        'Cache-Control': 'public, s-maxage=300, stale-while-revalidate=600',
        'X-Content-Type-Options': 'nosniff',
      },
    });
  } catch (error) {
    if (safeIsRateDataUnavailableError(error)) {
      const outageBody = Object.create(null) as Record<string, unknown>;
      setOwnProperty(outageBody, 'ok', false);
      setOwnProperty(
        outageBody,
        'error',
        'Item size detail is temporarily unavailable'
      );
      setOwnProperty(outageBody, 'code', 'SERVICE_UNAVAILABLE');
      return NextResponse.json(outageBody, {
        status: 503,
        headers: ERROR_HEADERS,
      });
    }
    return jsonApiError(
      500,
      'Failed to load the size',
      safeIsError(error) ? error : undefined,
      ERROR_HEADERS
    );
  }
}
