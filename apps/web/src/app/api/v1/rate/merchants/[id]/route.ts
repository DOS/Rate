import { NextResponse } from 'next/server';
import { isRateDataUnavailableError } from '@/lib/isr-guards';
import { formatProductDisplayTitle } from '@/lib/product-display-title';
import { resolveMerchantReviewProductTitle } from '@/lib/rate-api';
import { normalizeRateLocale, type SupportedRateLocale } from '@/lib/rate-i18n';
import { getCachedMerchantProfileById } from '@/server/rate';
import {
  DATA_FRESHNESS_HEADER,
  DATA_FRESHNESS_UNKNOWN,
  classifyHttpOutcome,
  extractRecordsFreshness,
  extractRequestUserAgent,
  recordPublicApiCallMetric,
  resolveNewestFreshnessIso,
} from '@/server/rate/agent-telemetry';
import {
  PUBLIC_API_CORS_HEADERS,
  withPublicReviewRisk,
  jsonApiError,
  parseBoundedIntParam,
} from '@/server/rate/api-handler';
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
const PUBLIC_RISK_FALLBACK_OMIT_KEYS: ReadonlySet<string> = new Set([
  'dosafe_risk_known',
  'dosafe_risk_score',
  'review_risk_score',
  'pricing_risk_score',
  'pricing_risk',
]);
const BASE_PROFILE_DEFERRED_KEYS: ReadonlySet<string> = new Set([
  'listings',
  'recent_reviews',
]);
const SAFE_MERCHANT_ID_RE = /^[a-zA-Z0-9._-]+$/;
const ARRAY_INDEX_RE = /^(?:0|[1-9]\d*)$/;

const MAX_REQUEST_URL_LENGTH = 8_192;
const MAX_QUERY_PARAMS = 64;
const MAX_LOCALE_PARAM_LENGTH = 64;
const MAX_PROFILE_ARRAY_ITEMS = 50_000;
const DEFAULT_OVERFLOW_LISTINGS_LIMIT = 10;
const MAX_OVERFLOW_LISTINGS_LIMIT = 100;
const MAX_SANITIZE_DEPTH = 6;
const MAX_SANITIZE_KEYS = 128;
const CONTROL_CHAR_RE = /\p{Cc}/gu;
const RADIX_PREFIX_RE = /^[+-]?0[xbo]/i;

const ERROR_HEADERS: Record<string, string> = {
  ...PUBLIC_API_CORS_HEADERS,
  'Cache-Control': 'no-store',
  'X-Content-Type-Options': 'nosniff',
};

type SearchParamsResult =
  | { readonly kind: 'ok'; readonly params: URLSearchParams }
  | { readonly kind: 'invalid_url' };

function safeGetOwn(obj: unknown, key: string): unknown {
  if (UNSAFE_KEYS.has(key) || obj === null || typeof obj !== 'object') {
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

function safeOwnRecordKeys(obj: Record<string, unknown>): string[] {
  let rawKeys: string[];
  try {
    rawKeys = Object.keys(obj);
  } catch {
    return [];
  }
  const out: string[] = [];
  const limit = Math.min(rawKeys.length, MAX_SANITIZE_KEYS);
  for (let i = 0; i < limit; i += 1) {
    const key = rawKeys[i];
    if (typeof key === 'string' && !UNSAFE_KEYS.has(key)) {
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
  maxItems: number = MAX_PROFILE_ARRAY_ITEMS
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

function cloneOwnPlainRecordStrict(
  record: Record<string, unknown>
): Record<string, unknown> {
  const out = Object.create(null) as Record<string, unknown>;
  const keys = Object.keys(record);
  const limit = Math.min(keys.length, MAX_SANITIZE_KEYS);
  for (let i = 0; i < limit; i += 1) {
    const key = keys[i];
    if (key === undefined || UNSAFE_KEYS.has(key)) continue;
    const cleanKey = sanitizeLoneSurrogates(key);
    if (!cleanKey || UNSAFE_KEYS.has(cleanKey)) continue;
    // Read own enumerable values without an inner catch so a throwing getter
    // skips the malformed row instead of emitting corrupted partial data.
    const val = record[key];
    setOwnProperty(out, cleanKey, val);
  }
  return out;
}

function sanitizeJsonValue(
  value: unknown,
  depth = 0,
  omitTopLevelKeys?: ReadonlySet<string>
): unknown {
  if (depth > MAX_SANITIZE_DEPTH) return undefined;
  if (value === null || value === undefined) return value;
  if (typeof value === 'string') return sanitizeLoneSurrogates(value);
  if (typeof value === 'number') {
    return Number.isFinite(value) ? normalizeZero(value) : null;
  }
  if (typeof value === 'boolean') return value;
  if (safeIsArray(value)) {
    const items = denseArrayItems<unknown>(value, MAX_PROFILE_ARRAY_ITEMS);
    const out: unknown[] = [];
    for (let i = 0; i < items.length; i += 1) {
      const sanitized = sanitizeJsonValue(items[i], depth + 1);
      if (sanitized !== undefined) {
        appendItem(out, sanitized);
      }
    }
    return out;
  }
  if (isPlainRecord(value)) {
    const out = Object.create(null) as Record<string, unknown>;
    const keys = safeOwnRecordKeys(value);
    for (let i = 0; i < keys.length; i += 1) {
      const key = keys[i];
      if (!key) continue;
      if (depth === 0 && omitTopLevelKeys?.has(key)) continue;
      const cleanKey = sanitizeLoneSurrogates(key);
      if (!cleanKey || UNSAFE_KEYS.has(cleanKey)) continue;
      if (depth === 0 && omitTopLevelKeys?.has(cleanKey)) continue;
      const sanitized = sanitizeJsonValue(safeGetOwn(value, key), depth + 1);
      if (sanitized !== undefined) {
        setOwnProperty(out, cleanKey, sanitized);
      }
    }
    return out;
  }
  return undefined;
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
  return (
    rawUrl.length > MAX_REQUEST_URL_LENGTH ||
    rawUrl.startsWith('//') ||
    rawUrl.startsWith('/\\') ||
    HAS_CONTROL_CHAR_RE.test(rawUrl) ||
    HAS_LONE_SURROGATE_RE.test(rawUrl)
  );
}

function parseValidatedHttpOrRelativeUrl(rawUrl: string): URL | null {
  if (rawUrl.length === 0 || isMalformedRawUrl(rawUrl)) {
    return null;
  }
  let parsed: URL;
  try {
    parsed = rawUrl.startsWith('/')
      ? new URL(rawUrl, 'https://rate.vn')
      : new URL(rawUrl);
  } catch {
    return null;
  }
  if (
    (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') ||
    (rawUrl.startsWith('/') && parsed.origin !== 'https://rate.vn')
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
      if (!key || UNSAFE_KEYS.has(key)) continue;
      clean.append(key, sanitizeLoneSurrogates(rawVal));
    }
  } catch {
    return { kind: 'unreadable' };
  }
  return { kind: 'ok', params: clean };
}

function safeGetSearchParams(request: unknown): SearchParamsResult {
  if (request === null || typeof request !== 'object' || safeIsArray(request)) {
    return { kind: 'ok', params: new URLSearchParams() };
  }

  try {
    if (hasNonObjectProtoProp(request, 'nextUrl')) {
      const nextUrl = (request as { nextUrl?: unknown }).nextUrl;
      if (
        nextUrl !== null &&
        typeof nextUrl === 'object' &&
        !safeIsArray(nextUrl)
      ) {
        try {
          if (hasNonObjectProtoProp(nextUrl, 'href')) {
            const href = (nextUrl as { href?: unknown }).href;
            if (
              typeof href === 'string' &&
              parseValidatedHttpOrRelativeUrl(href) === null
            ) {
              return { kind: 'invalid_url' };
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
            if (copied.kind === 'ok' || copied.kind === 'invalid_url') {
              return copied;
            }
          }
        } catch {
          // Fall back to request.url below.
        }
      }
    }
  } catch {
    // Fall back to request.url below (e.g. revoked Proxy or throwing getter).
  }

  try {
    if (hasNonObjectProtoProp(request, 'url')) {
      const rawUrl = (request as { url?: unknown }).url;
      if (typeof rawUrl === 'string' && rawUrl.length > 0) {
        const parsed = parseValidatedHttpOrRelativeUrl(rawUrl);
        if (!parsed) {
          return { kind: 'invalid_url' };
        }
        const copied = copyBoundedSearchParams(parsed.searchParams);
        if (copied.kind === 'ok') {
          return copied;
        }
        return { kind: 'invalid_url' };
      }
    }
  } catch {
    // Return empty params on revoked Proxy or throwing request.url getter.
  }

  return { kind: 'ok', params: new URLSearchParams() };
}

function safeSearchParam(sp: URLSearchParams, key: string): string | null {
  if (UNSAFE_KEYS.has(key)) return null;
  try {
    const raw = URLSearchParams.prototype.get.call(sp, key);
    return typeof raw === 'string' ? sanitizeLoneSurrogates(raw) : null;
  } catch {
    return null;
  }
}

function safeDecimalParam(raw: string | null): string | null {
  if (raw === null) return null;
  const cleaned = raw.replace(CONTROL_CHAR_RE, '').trim();
  if (!cleaned || RADIX_PREFIX_RE.test(cleaned)) return null;
  return cleaned;
}

function safeParseListingPagination(
  sp: URLSearchParams
): { readonly offset: number; readonly limit: number } | undefined {
  const rawOffset = safeSearchParam(sp, 'offset');
  const rawLimit = safeSearchParam(sp, 'limit');
  if (rawOffset === null && rawLimit === null) {
    return undefined;
  }
  const offset = normalizeZero(
    parseBoundedIntParam(
      safeDecimalParam(rawOffset),
      0,
      0,
      MAX_PROFILE_ARRAY_ITEMS
    )
  );
  const limit = normalizeZero(
    parseBoundedIntParam(
      safeDecimalParam(rawLimit),
      DEFAULT_OVERFLOW_LISTINGS_LIMIT,
      1,
      MAX_OVERFLOW_LISTINGS_LIMIT
    )
  );
  return { offset, limit };
}

function safeParseDisplayLocale(sp: URLSearchParams): SupportedRateLocale {
  const fromSp = safeSearchParam(sp, 'locale');
  if (fromSp === null) {
    return 'vi';
  }
  const bounded = sliceUtf16Safe(fromSp, MAX_LOCALE_PARAM_LENGTH);
  try {
    const synthetic = Object.create(null) as { url: string };
    synthetic.url = `https://rate.vn/api/v1/rate/merchants?locale=${encodeURIComponent(bounded)}`;
    return parseApiDisplayLocale(synthetic as unknown as Request);
  } catch {
    return normalizeRateLocale(bounded);
  }
}

async function safeResolveMerchantId(context: unknown): Promise<string | null> {
  if (!isPlainRecord(context)) return null;
  const rawParams = safeGetOwn(context, 'params');
  if (rawParams === null || rawParams === undefined) return null;
  const resolvedParams: unknown = await Promise.resolve(rawParams);
  if (!isPlainRecord(resolvedParams)) return null;
  const rawId = safeGetOwn(resolvedParams, 'id');
  if (typeof rawId !== 'string') return null;
  const cleanId = sanitizeLoneSurrogates(rawId).trim();
  if (
    !cleanId ||
    cleanId.length > 120 ||
    !SAFE_MERCHANT_ID_RE.test(cleanId) ||
    cleanId.includes('..') ||
    UNSAFE_KEYS.has(cleanId.toLowerCase())
  ) {
    return null;
  }
  return cleanId;
}

function safeWithPublicReviewRisk(
  profile: Record<string, unknown>
): Record<string, unknown> {
  try {
    const transformed = withPublicReviewRisk(
      profile as Parameters<typeof withPublicReviewRisk>[0]
    );
    if (isPlainRecord(transformed)) {
      return transformed;
    }
  } catch {
    // Fall back to sanitized profile with risk scores safely nulled and internal flags omitted.
  }
  const fallback = Object.create(null) as Record<string, unknown>;
  const keys = safeOwnRecordKeys(profile);
  for (let i = 0; i < keys.length; i += 1) {
    const key = keys[i];
    if (!key) continue;
    const cleanKey = sanitizeLoneSurrogates(key);
    if (
      !cleanKey ||
      UNSAFE_KEYS.has(cleanKey) ||
      PUBLIC_RISK_FALLBACK_OMIT_KEYS.has(cleanKey)
    ) {
      continue;
    }
    const val = safeGetOwn(profile, key);
    if (val === undefined) continue;
    if (cleanKey === 'review_risk_breakdown' && isPlainRecord(val)) {
      const cleanBreakdown = Object.create(null) as Record<string, unknown>;
      const breakdownKeys = safeOwnRecordKeys(val);
      for (let j = 0; j < breakdownKeys.length; j += 1) {
        const bk = breakdownKeys[j];
        if (!bk) continue;
        const cleanBk = sanitizeLoneSurrogates(bk);
        if (
          !cleanBk ||
          UNSAFE_KEYS.has(cleanBk) ||
          cleanBk === 'dosafe_risk_score'
        ) {
          continue;
        }
        const bv = safeGetOwn(val, bk);
        if (bv !== undefined) {
          setOwnProperty(cleanBreakdown, cleanBk, bv);
        }
      }
      setOwnProperty(fallback, cleanKey, cleanBreakdown);
    } else {
      setOwnProperty(fallback, cleanKey, val);
    }
  }
  setOwnProperty(fallback, 'review_risk_score', null);
  setOwnProperty(fallback, 'dosafe_risk_score', null);
  return fallback;
}

function safeFormatProductDisplayTitle(
  name: string,
  brand: string | null,
  locale: SupportedRateLocale,
  categorySlug: string | null
): string {
  try {
    const formatted = formatProductDisplayTitle({ name, brand }, locale, {
      categorySlug,
    });
    if (typeof formatted === 'string') {
      return sanitizeLoneSurrogates(formatted);
    }
  } catch {
    // Fall back to sanitized raw name when display title formatting throws.
  }
  return sanitizeLoneSurrogates(name);
}

function safeResolveMerchantReviewProductTitle(
  productTitle: string,
  displayNames: Record<string, string> | undefined,
  locale: SupportedRateLocale
): string {
  try {
    const resolved = resolveMerchantReviewProductTitle(
      {
        product_title: productTitle,
        product_display_names: displayNames as Parameters<
          typeof resolveMerchantReviewProductTitle
        >[0]['product_display_names'],
      },
      locale
    );
    if (typeof resolved === 'string') {
      return sanitizeLoneSurrogates(resolved);
    }
  } catch {
    // Fall back to sanitized raw product_title when helper throws.
  }
  return sanitizeLoneSurrogates(productTitle);
}

function localizeListings(
  rawListings: unknown,
  locale: SupportedRateLocale,
  window?: { readonly offset: number; readonly limit: number }
): Record<string, unknown>[] {
  const allItems = denseArrayItems<unknown>(
    rawListings,
    MAX_PROFILE_ARRAY_ITEMS
  );
  const items = window
    ? allItems.slice(window.offset, window.offset + window.limit)
    : allItems;
  const out: Record<string, unknown>[] = [];
  for (let i = 0; i < items.length; i += 1) {
    const rawListing = items[i];
    if (!isPlainRecord(rawListing)) continue;
    try {
      const snapshotListing = cloneOwnPlainRecordStrict(rawListing);
      const sanitizedListing = sanitizeJsonValue(snapshotListing, 0);
      if (!isPlainRecord(sanitizedListing)) continue;

      const rawMp = safeGetOwn(snapshotListing, 'master_product');
      if (isPlainRecord(rawMp)) {
        const snapshotMp = cloneOwnPlainRecordStrict(rawMp);
        const sanitizedMp = sanitizeJsonValue(snapshotMp, 0);
        if (isPlainRecord(sanitizedMp)) {
          const displayNames = safeGetOwn(sanitizedMp, 'display_names');
          const localizedEntry = isPlainRecord(displayNames)
            ? safeGetOwn(displayNames, locale)
            : undefined;
          const rawName = safeGetOwn(sanitizedMp, 'name');
          const rawBrand = safeGetOwn(sanitizedMp, 'brand');
          const rawCategorySlug = safeGetOwn(sanitizedMp, 'category_slug');
          const safeName = typeof rawName === 'string' ? rawName : '';
          const displayName =
            typeof localizedEntry === 'string' &&
            localizedEntry.trim().length > 0
              ? sanitizeLoneSurrogates(localizedEntry)
              : safeFormatProductDisplayTitle(
                  safeName,
                  typeof rawBrand === 'string' ? rawBrand : null,
                  locale,
                  typeof rawCategorySlug === 'string' ? rawCategorySlug : null
                );
          setOwnProperty(sanitizedMp, 'display_name', displayName);
          setOwnProperty(sanitizedListing, 'master_product', sanitizedMp);
        }
      }
      appendItem(out, sanitizedListing);
    } catch {
      // Skip malformed listing rows so sibling listings still serialize cleanly.
    }
  }
  return out;
}

function localizeRecentReviews(
  rawReviews: unknown,
  locale: SupportedRateLocale
): Record<string, unknown>[] {
  const items = denseArrayItems<unknown>(rawReviews, MAX_PROFILE_ARRAY_ITEMS);
  const out: Record<string, unknown>[] = [];
  for (let i = 0; i < items.length; i += 1) {
    const rawReview = items[i];
    if (!isPlainRecord(rawReview)) continue;
    try {
      const snapshotReview = cloneOwnPlainRecordStrict(rawReview);
      const sanitizedReview = sanitizeJsonValue(snapshotReview, 0);
      if (!isPlainRecord(sanitizedReview)) continue;

      const rawProductTitle = safeGetOwn(sanitizedReview, 'product_title');
      const rawDisplayNames = safeGetOwn(
        sanitizedReview,
        'product_display_names'
      );
      const safeDisplayNames: Record<string, string> | undefined =
        isPlainRecord(rawDisplayNames)
          ? (() => {
              const mapObj = Object.create(null) as Record<string, string>;
              const keys = safeOwnRecordKeys(rawDisplayNames);
              for (let j = 0; j < keys.length; j += 1) {
                const k = keys[j];
                if (!k) continue;
                const cleanK = sanitizeLoneSurrogates(k);
                if (!cleanK || UNSAFE_KEYS.has(cleanK)) continue;
                const v = safeGetOwn(rawDisplayNames, k);
                if (typeof v === 'string') {
                  setOwnProperty(mapObj, cleanK, sanitizeLoneSurrogates(v));
                }
              }
              return mapObj;
            })()
          : undefined;

      const productDisplayName = safeResolveMerchantReviewProductTitle(
        typeof rawProductTitle === 'string' ? rawProductTitle : '',
        safeDisplayNames,
        locale
      );
      setOwnProperty(
        sanitizedReview,
        'product_display_name',
        productDisplayName
      );
      appendItem(out, sanitizedReview);
    } catch {
      // Skip malformed review rows so sibling reviews still serialize cleanly.
    }
  }
  return out;
}

export async function OPTIONS() {
  const response = new NextResponse(null, {
    status: 204,
    headers: {
      ...PUBLIC_API_CORS_HEADERS,
      'X-Content-Type-Options': 'nosniff',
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

type RouteContext = {
  params: Promise<{ id: string }>;
};

/**
 * GET /api/v1/rate/merchants/[id]
 * Returns detailed Merchant Trust Profile, Dual Risk Breakdown, Listings with Fake Discount verdicts,
 * and recent buyer reviews with AI flags.
 * Accepts optional `?locale=vi|en` (defaults to `vi`) to attach additive `display_name`
 * on each listing's `master_product` and `product_display_name` on each entry in `recent_reviews`
 * without mutating cached profile data or raw `name` / `product_title`.
 */
function startMonotonicTimer(): () => number {
  try {
    if (typeof globalThis.performance?.now === 'function') {
      const start = globalThis.performance.now();
      if (typeof start === 'number' && Number.isFinite(start)) {
        return () => {
          try {
            const end = globalThis.performance.now();
            if (typeof end === 'number' && Number.isFinite(end)) {
              const delta = end - start;
              return delta > 0 ? normalizeZero(delta) : 0;
            }
          } catch {
            // Ignore clock read failure.
          }
          return 0;
        };
      }
    }
  } catch {
    // Fall through to Date.now fallback.
  }
  try {
    const start = Date.now();
    if (typeof start === 'number' && Number.isFinite(start)) {
      return () => {
        try {
          const end = Date.now();
          if (typeof end === 'number' && Number.isFinite(end)) {
            const delta = end - start;
            return delta > 0 ? normalizeZero(delta) : 0;
          }
        } catch {
          // Ignore clock read failure.
        }
        return 0;
      };
    }
  } catch {
    // Ignore clock read failure.
  }
  return () => 0;
}

function safeExtractMerchantProfileFreshness(
  profile: Record<string, unknown>,
  listings: readonly unknown[]
): string {
  try {
    const candidates: string[] = [];
    const profileFreshness = extractRecordsFreshness(profile);
    if (
      typeof profileFreshness === 'string' &&
      profileFreshness.length > 0 &&
      profileFreshness !== DATA_FRESHNESS_UNKNOWN
    ) {
      appendItem(candidates, profileFreshness);
    }
    for (let i = 0; i < listings.length; i += 200) {
      const chunkFreshness = extractRecordsFreshness(
        listings.slice(i, i + 200)
      );
      if (
        typeof chunkFreshness === 'string' &&
        chunkFreshness.length > 0 &&
        chunkFreshness !== DATA_FRESHNESS_UNKNOWN
      ) {
        appendItem(candidates, chunkFreshness);
      }
    }
    return candidates.length > 0
      ? resolveNewestFreshnessIso(candidates)
      : DATA_FRESHNESS_UNKNOWN;
  } catch {
    return DATA_FRESHNESS_UNKNOWN;
  }
}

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
    response = await handleMerchantProfileGet(request, context);
  } catch (error) {
    if (safeIsRateDataUnavailableError(error)) {
      const outageBody = Object.create(null) as Record<string, unknown>;
      setOwnProperty(outageBody, 'ok', false);
      setOwnProperty(
        outageBody,
        'error',
        'Merchant profile is temporarily unavailable'
      );
      setOwnProperty(outageBody, 'code', 'SERVICE_UNAVAILABLE');
      response = NextResponse.json(outageBody, {
        status: 503,
        headers: ERROR_HEADERS,
      });
    } else {
      response = jsonApiError(
        500,
        'Failed to fetch merchant profile',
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
      endpoint: '/api/v1/rate/merchants/[id]',
      userAgent,
      outcome: classifyHttpOutcome(status),
      durationMs: readElapsedMs(),
    });
  } catch {
    // Telemetry failures must never reject API responses.
  }

  return response;
}

async function handleMerchantProfileGet(
  request: Request,
  context: RouteContext
) {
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
    const sp = searchParamsResult.params;
    const locale = safeParseDisplayLocale(sp);
    const listingPagination = safeParseListingPagination(sp);
    const cleanId = await safeResolveMerchantId(context);
    if (!cleanId) {
      return jsonApiError(
        400,
        'Invalid merchant identifier',
        undefined,
        ERROR_HEADERS
      );
    }

    const profile = listingPagination
      ? await getCachedMerchantProfileById(cleanId, {
          window: listingPagination,
        })
      : await getCachedMerchantProfileById(cleanId);

    if (!isPlainRecord(profile)) {
      const notFoundBody = Object.create(null) as Record<string, unknown>;
      setOwnProperty(notFoundBody, 'ok', false);
      setOwnProperty(notFoundBody, 'error', 'Merchant not found');
      setOwnProperty(notFoundBody, 'code', 'NOT_FOUND');
      return NextResponse.json(notFoundBody, {
        status: 404,
        headers: ERROR_HEADERS,
      });
    }

    const publicProfile = safeWithPublicReviewRisk(profile);
    const sanitizedBase = sanitizeJsonValue(
      publicProfile,
      0,
      BASE_PROFILE_DEFERRED_KEYS
    );
    const localizedProfile: Record<string, unknown> = isPlainRecord(
      sanitizedBase
    )
      ? sanitizedBase
      : (Object.create(null) as Record<string, unknown>);

    const localizedListings = localizeListings(
      safeGetOwn(publicProfile, 'listings'),
      locale,
      listingPagination
    );
    setOwnProperty(localizedProfile, 'listings', localizedListings);
    setOwnProperty(
      localizedProfile,
      'recent_reviews',
      localizeRecentReviews(safeGetOwn(publicProfile, 'recent_reviews'), locale)
    );

    const responseBody = Object.create(null) as Record<string, unknown>;
    setOwnProperty(responseBody, 'ok', true);
    setOwnProperty(responseBody, 'data', localizedProfile);

    return NextResponse.json(responseBody, {
      status: 200,
      headers: {
        ...PUBLIC_API_CORS_HEADERS,
        [DATA_FRESHNESS_HEADER]: safeExtractMerchantProfileFreshness(
          localizedProfile,
          localizedListings
        ),
        'Cache-Control': 'public, s-maxage=60, stale-while-revalidate=300',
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
        'Merchant profile is temporarily unavailable'
      );
      setOwnProperty(outageBody, 'code', 'SERVICE_UNAVAILABLE');
      return NextResponse.json(outageBody, {
        status: 503,
        headers: ERROR_HEADERS,
      });
    }
    return jsonApiError(
      500,
      'Failed to fetch merchant profile',
      safeIsError(error) ? error : undefined,
      ERROR_HEADERS
    );
  }
}
