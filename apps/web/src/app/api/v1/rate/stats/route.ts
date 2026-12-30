import { NextResponse } from 'next/server';
import { isRateDataUnavailableError } from '@/lib/isr-guards';
import { resolveRecentReviewProductTitle } from '@/lib/rate-api';
import { normalizeRateLocale, type SupportedRateLocale } from '@/lib/rate-i18n';
import { getCachedRatePlatformStats } from '@/server/rate';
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
} from '@/server/rate/api-handler';
import { parseApiDisplayLocale } from '../display-name';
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

const PUBLIC_API_NOSNIFF_HEADERS: Record<string, string> = {
  ...PUBLIC_API_CORS_HEADERS,
  'X-Content-Type-Options': 'nosniff',
};

const PUBLIC_API_ERROR_HEADERS: Record<string, string> = {
  ...PUBLIC_API_CORS_HEADERS,
  'Cache-Control': 'no-store',
  'X-Content-Type-Options': 'nosniff',
};

const MAX_REQUEST_URL_LENGTH = 8_192;
const MAX_QUERY_PARAMS = 64;
const MAX_LOCALE_PARAM_LENGTH = 64;
const MAX_SANITIZE_DEPTH = 8;
const MAX_SANITIZE_KEYS = 128;
const MAX_SANITIZE_ARRAY_ITEMS = 256;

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
      URLSearchParams.prototype.append.call(
        clean,
        key,
        sanitizeLoneSurrogates(rawVal)
      );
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
    return { kind: 'ok', params: new URLSearchParams() };
  }

  let hasNextUrl = false;
  try {
    hasNextUrl = hasNonObjectProtoProp(request, 'nextUrl');
  } catch {
    // A revoked Proxy request falls back safely to default locale ('vi').
    return { kind: 'ok', params: new URLSearchParams() };
  }

  let nextUrlParams: URLSearchParams | null = null;
  let validatedHref: string | null = null;
  if (hasNextUrl) {
    // Intentionally read outside a swallowing catch so a non-Proxy request
    // whose own `nextUrl` getter throws propagates to GET's 500 handler.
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
    // Fall back safely on throwing request.url getter.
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
  const bounded = sliceUtf16Safe(fromSp, MAX_LOCALE_PARAM_LENGTH);
  try {
    const synthetic = Object.create(null) as { url: string };
    synthetic.url = `https://rate.vn/api/v1/rate/stats?locale=${encodeURIComponent(bounded)}`;
    return parseApiDisplayLocale(synthetic as unknown as Request);
  } catch {
    return normalizeRateLocale(bounded);
  }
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
  maxItems: number = MAX_SANITIZE_ARRAY_ITEMS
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
    const key = ownKeys[i];
    if (typeof key === 'string' && isArrayIndexKey(key, len)) {
      appendItem(indices, Number.parseInt(key, 10));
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

function sanitizeJsonValue(
  value: unknown,
  depth = 0,
  seen: WeakSet<object> = new WeakSet<object>()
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
      const keys = safeOwnRecordKeys(value, MAX_SANITIZE_KEYS);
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
        const sanitized = sanitizeJsonValue(prop, depth + 1, seen);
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

function buildLocalizedStatsPayload(
  rawStats: unknown,
  locale: SupportedRateLocale
): Record<string, unknown> {
  const localizedStats = Object.create(null) as Record<string, unknown>;
  if (!isPlainRecord(rawStats)) {
    setOwnProperty(localizedStats, 'recentReviewsSample', []);
    return localizedStats;
  }

  const rootSeen = new WeakSet<object>([rawStats]);
  const keys = safeOwnRecordKeys(rawStats, MAX_SANITIZE_KEYS);
  for (let i = 0; i < keys.length; i += 1) {
    const key = keys[i];
    if (key === undefined || key === 'recentReviewsSample') continue;
    const cleanKey = sanitizeLoneSurrogates(key);
    if (
      !cleanKey ||
      cleanKey === 'recentReviewsSample' ||
      isUnsafeKey(cleanKey)
    ) {
      continue;
    }
    let prop: unknown;
    try {
      if (!Object.hasOwn(rawStats, key)) continue;
      prop = rawStats[key];
    } catch {
      continue;
    }
    if (prop === undefined) continue;
    const sanitized = sanitizeJsonValue(prop, 1, rootSeen);
    if (sanitized !== undefined) {
      setOwnProperty(localizedStats, cleanKey, sanitized);
    }
  }

  let rawReviews: unknown;
  try {
    rawReviews = Object.hasOwn(rawStats, 'recentReviewsSample')
      ? rawStats.recentReviewsSample
      : undefined;
  } catch {
    rawReviews = undefined;
  }

  const denseReviews = denseArrayItems<unknown>(
    rawReviews,
    MAX_SANITIZE_ARRAY_ITEMS
  );
  const localizedReviews: Record<string, unknown>[] = [];
  const trackReviewsArray =
    rawReviews !== null &&
    typeof rawReviews === 'object' &&
    !rootSeen.has(rawReviews);
  if (trackReviewsArray) {
    rootSeen.add(rawReviews as object);
  }
  try {
    for (let i = 0; i < denseReviews.length; i += 1) {
      const entry = denseReviews[i];
      if (!isPlainRecord(entry)) continue;
      const cleanReview = sanitizeJsonValue(entry, 1, rootSeen);
      if (!isPlainRecord(cleanReview)) continue;
      let displayTitle: string;
      try {
        const rawTitle = resolveRecentReviewProductTitle(
          cleanReview as Parameters<typeof resolveRecentReviewProductTitle>[0],
          locale
        );
        displayTitle =
          typeof rawTitle === 'string' ? sanitizeLoneSurrogates(rawTitle) : '';
      } catch {
        displayTitle = '';
      }
      setOwnProperty(cleanReview, 'product_display_name', displayTitle);
      appendItem(localizedReviews, cleanReview);
    }
  } finally {
    if (trackReviewsArray) {
      rootSeen.delete(rawReviews as object);
    }
  }
  setOwnProperty(localizedStats, 'recentReviewsSample', localizedReviews);
  return localizedStats;
}

export async function OPTIONS() {
  const response = new NextResponse(null, {
    status: 204,
    headers: {
      ...PUBLIC_API_NOSNIFF_HEADERS,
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

/**
 * GET /api/v1/rate/stats
 * Returns live Rate platform telemetry, category counts, and recent AI-audited buyer reviews.
 */
export async function GET(request?: Request) {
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
    response = await handleStatsGet(request);
  } catch (error) {
    if (safeIsRateDataUnavailableError(error)) {
      const outageBody = Object.create(null) as Record<string, unknown>;
      setOwnProperty(outageBody, 'ok', false);
      setOwnProperty(
        outageBody,
        'error',
        'Platform stats are temporarily unavailable'
      );
      setOwnProperty(outageBody, 'code', 'SERVICE_UNAVAILABLE');
      response = NextResponse.json(outageBody, {
        status: 503,
        headers: PUBLIC_API_ERROR_HEADERS,
      });
    } else {
      response = jsonApiError(
        500,
        'Failed to fetch platform stats',
        safeIsError(error) ? error : undefined,
        PUBLIC_API_ERROR_HEADERS,
        'INTERNAL_ERROR'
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
      endpoint: '/api/v1/rate/stats',
      userAgent,
      outcome: classifyHttpOutcome(status),
      durationMs: readElapsedMs(),
    });
  } catch {
    // Telemetry failures must never reject API responses.
  }

  return response;
}

function safeExtractStatsFreshness(localizedStats: unknown): string {
  try {
    if (!isPlainRecord(localizedStats)) {
      return DATA_FRESHNESS_UNKNOWN;
    }
    const candidates: string[] = [];
    const rootFreshness = safeExtractRecordsFreshness(localizedStats);
    if (rootFreshness !== DATA_FRESHNESS_UNKNOWN) {
      appendItem(candidates, rootFreshness);
    }
    let rawReviews: unknown;
    try {
      rawReviews = Object.hasOwn(localizedStats, 'recentReviewsSample')
        ? localizedStats.recentReviewsSample
        : undefined;
    } catch {
      rawReviews = undefined;
    }
    if (safeIsArray(rawReviews)) {
      const reviewsFreshness = safeExtractRecordsFreshness(
        rawReviews,
        undefined,
        { chunked: true }
      );
      if (reviewsFreshness !== DATA_FRESHNESS_UNKNOWN) {
        appendItem(candidates, reviewsFreshness);
      }
      const denseReviews = denseArrayItems<unknown>(
        rawReviews,
        MAX_SANITIZE_ARRAY_ITEMS
      );
      for (let i = 0; i < denseReviews.length; i += 1) {
        const entry = denseReviews[i];
        if (!isPlainRecord(entry)) continue;
        try {
          if (
            Object.hasOwn(entry, 'created_at') &&
            typeof entry.created_at === 'string'
          ) {
            appendItem(candidates, entry.created_at);
          }
        } catch {
          // Skip throwing created_at getters.
        }
      }
    }
    return candidates.length > 0
      ? resolveNewestFreshnessIso(candidates)
      : DATA_FRESHNESS_UNKNOWN;
  } catch {
    return DATA_FRESHNESS_UNKNOWN;
  }
}

async function handleStatsGet(request?: Request): Promise<NextResponse> {
  try {
    const searchParamsResult = safeGetSearchParams(request);
    if (searchParamsResult.kind === 'invalid_url') {
      const invalidQueryBody = Object.create(null) as Record<string, unknown>;
      setOwnProperty(invalidQueryBody, 'ok', false);
      setOwnProperty(invalidQueryBody, 'error', 'Invalid request query');
      setOwnProperty(invalidQueryBody, 'code', 'INVALID_QUERY');
      return NextResponse.json(invalidQueryBody, {
        status: 400,
        headers: PUBLIC_API_ERROR_HEADERS,
      });
    }

    const locale = safeDisplayLocale(searchParamsResult.params);
    const stats = await getCachedRatePlatformStats();
    const localizedStats = buildLocalizedStatsPayload(stats, locale);

    const responseBody = Object.create(null) as Record<string, unknown>;
    setOwnProperty(responseBody, 'ok', true);
    setOwnProperty(responseBody, 'data', localizedStats);

    return NextResponse.json(responseBody, {
      status: 200,
      headers: {
        ...PUBLIC_API_NOSNIFF_HEADERS,
        [DATA_FRESHNESS_HEADER]: safeExtractStatsFreshness(localizedStats),
        'Cache-Control': 'public, s-maxage=60, stale-while-revalidate=300',
      },
    });
  } catch (error) {
    if (safeIsRateDataUnavailableError(error)) {
      const outageBody = Object.create(null) as Record<string, unknown>;
      setOwnProperty(outageBody, 'ok', false);
      setOwnProperty(
        outageBody,
        'error',
        'Platform stats are temporarily unavailable'
      );
      setOwnProperty(outageBody, 'code', 'SERVICE_UNAVAILABLE');
      return NextResponse.json(outageBody, {
        status: 503,
        headers: PUBLIC_API_ERROR_HEADERS,
      });
    }
    return jsonApiError(
      500,
      'Failed to fetch platform stats',
      safeIsError(error) ? error : undefined,
      PUBLIC_API_ERROR_HEADERS,
      'INTERNAL_ERROR'
    );
  }
}
