import { NextRequest, NextResponse } from 'next/server';
import { isRateDataUnavailableError } from '@/lib/isr-guards';
import {
  DATA_FRESHNESS_HEADER,
  DATA_FRESHNESS_UNKNOWN,
  classifyHttpOutcome,
  extractRequestUserAgent,
  recordPublicApiCallMetric,
  resolveNewestFreshnessIso,
} from '@/server/rate/agent-telemetry';
import {
  BoundedSlidingWindowRateLimiter,
  PUBLIC_API_CORS_HEADERS,
  buildPublicPolicyRateLimitHeaders,
  buildRateLimitHeaders,
  extractClientRateLimitKey,
  jsonApiError,
  type RateLimitCheckResult,
  rateLimitExceededResponse,
} from '@/server/rate/api-handler';
import {
  executeComboCartOptimization,
  parseComboCartQuery,
} from '@/server/rate/combo-cart';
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
} from '@/lib/client-guards';

const UNSAFE_KEYS: ReadonlySet<string> = new Set([
  '__proto__',
  'constructor',
  'prototype',
]);
const ARRAY_INDEX_RE = /^(?:0|[1-9]\d*)$/;
const HTTP_ORIGIN_PREFIX_RE = /^https?:\/\//i;
const MAX_REQUEST_URL_LENGTH = 8_192;
const MAX_QUERY_PARAMS = 64;
const MAX_SANITIZE_DEPTH = 10;
const MAX_SANITIZE_ARRAY_ITEMS = 500;

const comboCartRateLimiter = new BoundedSlidingWindowRateLimiter({
  windowMs: 60_000,
  maxRequests: 60,
  maxBuckets: 5_000,
});

const PUBLIC_API_NOSNIFF_HEADERS: Record<string, string> = {
  ...PUBLIC_API_CORS_HEADERS,
  'X-Content-Type-Options': 'nosniff',
};

const NO_STORE_CORS_HEADERS: Record<string, string> = {
  ...PUBLIC_API_CORS_HEADERS,
  'Cache-Control': 'no-store',
  'X-Content-Type-Options': 'nosniff',
};

type ExtractedSearchParams =
  | { readonly kind: 'ok'; readonly params: URLSearchParams }
  | { readonly kind: 'invalid_url' }
  | { readonly kind: 'error'; readonly error: unknown };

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

function safeOwnRecordKeys(obj: Record<string, unknown>): string[] {
  let rawKeys: string[];
  try {
    rawKeys = Object.keys(obj);
  } catch {
    return [];
  }
  const out: string[] = [];
  for (let i = 0; i < rawKeys.length; i += 1) {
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

function safeIsRateDataUnavailableError(error: unknown): boolean {
  try {
    return isRateDataUnavailableError(error) === true;
  } catch {
    return false;
  }
}

function safeRequestHeaders(request: NextRequest): Headers {
  if (request === null || typeof request !== 'object' || safeIsArray(request)) {
    return new Headers();
  }
  try {
    if (!hasNonObjectProtoProp(request, 'headers')) {
      return new Headers();
    }
    const headers = request.headers;
    if (
      headers !== null &&
      typeof headers === 'object' &&
      !safeIsArray(headers) &&
      hasNonObjectProtoProp(headers, 'get') &&
      typeof headers.get === 'function'
    ) {
      return headers;
    }
  } catch {
    // Fall back to empty headers for malformed or revoked request objects.
  }
  return new Headers();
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
  if (!isRelative && !HTTP_ORIGIN_PREFIX_RE.test(trimmed)) {
    return null;
  }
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
        return { kind: 'unreadable' };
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
      clean.append(rawKey, rawVal);
    }
  } catch {
    return { kind: 'unreadable' };
  }
  return { kind: 'ok', params: clean };
}

function extractBoundedSearchParams(request: unknown): ExtractedSearchParams {
  if (request === null || typeof request !== 'object' || safeIsArray(request)) {
    return { kind: 'error', error: new TypeError('Invalid request object') };
  }

  let hasNextUrl = false;
  try {
    hasNextUrl = hasNonObjectProtoProp(request, 'nextUrl');
  } catch (error) {
    return { kind: 'error', error };
  }

  let nextUrlParams: URLSearchParams | null = null;
  let validatedHref: string | null = null;
  if (hasNextUrl) {
    let nextUrl: unknown;
    try {
      nextUrl = (request as { nextUrl?: unknown }).nextUrl;
    } catch (error) {
      return { kind: 'error', error };
    }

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
        // Fall back to searchParams or request.url if nextUrl.href throws.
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
        // Fall back to parsedHrefParams or request.url when nextUrl.searchParams throws.
      }

      if (nextUrlParams === null && parsedHrefParams !== null) {
        nextUrlParams = parsedHrefParams;
      }
    }
  }

  let hasUrl = false;
  try {
    hasUrl = hasNonObjectProtoProp(request, 'url');
  } catch (error) {
    return { kind: 'error', error };
  }

  if (hasUrl) {
    let rawUrl: unknown;
    try {
      rawUrl = (request as { url?: unknown }).url;
    } catch (error) {
      return { kind: 'error', error };
    }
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

  if (nextUrlParams !== null) {
    return { kind: 'ok', params: nextUrlParams };
  }

  return { kind: 'ok', params: new URLSearchParams() };
}

function sanitizePayloadValue(
  value: unknown,
  depth: number = 0,
  seen: WeakSet<object> = new WeakSet<object>()
): unknown {
  if (depth > MAX_SANITIZE_DEPTH) return undefined;
  if (value === null || typeof value === 'boolean') return value;
  if (typeof value === 'string') return sanitizeLoneSurrogates(value);
  if (typeof value === 'number') {
    return Number.isFinite(value) ? normalizeZero(value) : null;
  }
  if (typeof value !== 'object') return undefined;
  if (seen.has(value)) return undefined;
  if (safeIsArray(value)) {
    seen.add(value);
    try {
      const dense = denseArrayItems<unknown>(value, MAX_SANITIZE_ARRAY_ITEMS);
      const out: unknown[] = [];
      for (let i = 0; i < dense.length; i += 1) {
        const sanitized = sanitizePayloadValue(dense[i], depth + 1, seen);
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
      const keys = safeOwnRecordKeys(value);
      for (let i = 0; i < keys.length; i += 1) {
        const key = keys[i];
        if (key === undefined) continue;
        const cleanKey = sanitizeLoneSurrogates(key);
        if (!cleanKey || isUnsafeKey(cleanKey)) continue;
        const prop = safeGetOwn(value, key);
        if (prop === undefined) continue;
        const sanitized = sanitizePayloadValue(prop, depth + 1, seen);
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

export async function GET(request: NextRequest) {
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
    response = await handleComboCartGet(request);
  } catch (error) {
    const fallbackHeaders: Record<string, string> = {
      ...NO_STORE_CORS_HEADERS,
      ...buildPublicPolicyRateLimitHeaders(60, 60),
    };
    if (safeIsRateDataUnavailableError(error)) {
      const outageBody = Object.create(null) as Record<string, unknown>;
      setOwnProperty(outageBody, 'ok', false);
      setOwnProperty(
        outageBody,
        'error',
        'Combo cart optimization is temporarily unavailable'
      );
      setOwnProperty(outageBody, 'code', 'SERVICE_UNAVAILABLE');
      response = NextResponse.json(outageBody, {
        status: 503,
        headers: fallbackHeaders,
      });
    } else {
      response = jsonApiError(
        500,
        'Failed to optimize combo cart',
        safeIsError(error) ? error : undefined,
        fallbackHeaders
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
      endpoint: '/api/v1/rate/combo-cart',
      userAgent,
      outcome: classifyHttpOutcome(status),
      durationMs: readElapsedMs(),
    });
  } catch {
    // Telemetry failures must never reject API responses.
  }

  return response;
}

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

function safeExtractComboCartFreshness(
  result: Record<string, unknown>
): string {
  try {
    const offerObservedByKey = safeGetOwn(
      result,
      'offerObservedAtByAllocationKey'
    );
    const data = safeGetOwn(result, 'data');
    if (isPlainRecord(offerObservedByKey) && isPlainRecord(data)) {
      const plans: unknown[] = [];
      for (const planKey of [
        'singleStoreBest',
        'multiStoreOptimal',
        'multiStoreBest',
      ] as const) {
        const plan = safeGetOwn(data, planKey);
        if (isPlainRecord(plan)) {
          appendItem(plans, plan);
        }
      }
      const alternatives = denseArrayItems<unknown>(
        safeGetOwn(data, 'alternatives'),
        32
      );
      for (let i = 0; i < alternatives.length; i += 1) {
        const alt = alternatives[i];
        if (isPlainRecord(alt)) {
          appendItem(plans, alt);
        }
      }

      const selectedCandidates: unknown[] = [];
      for (let p = 0; p < plans.length; p += 1) {
        const plan = plans[p];
        if (!isPlainRecord(plan)) continue;
        const allocations = denseArrayItems<unknown>(
          safeGetOwn(plan, 'allocations'),
          64
        );
        for (let a = 0; a < allocations.length; a += 1) {
          const alloc = allocations[a];
          if (!isPlainRecord(alloc)) continue;
          const rawItemSlug = safeGetOwn(alloc, 'itemSlug');
          const rawOfferId = safeGetOwn(alloc, 'offerId');
          if (
            typeof rawItemSlug !== 'string' ||
            typeof rawOfferId !== 'string'
          ) {
            continue;
          }
          const itemSlug = rawItemSlug.trim().toLowerCase();
          const offerId = rawOfferId.trim();
          if (
            !itemSlug ||
            !offerId ||
            isUnsafeKey(itemSlug) ||
            isUnsafeKey(offerId)
          ) {
            continue;
          }
          const ts = safeGetOwn(offerObservedByKey, `${itemSlug}::${offerId}`);
          if (typeof ts === 'string') {
            appendItem(selectedCandidates, ts);
          }
        }
      }

      const newestSelected = resolveNewestFreshnessIso(selectedCandidates);
      if (newestSelected !== DATA_FRESHNESS_UNKNOWN) {
        return newestSelected;
      }
    }

    const masterMap = safeGetOwn(result, 'masterUpdatedAtById');
    if (!isPlainRecord(masterMap)) return DATA_FRESHNESS_UNKNOWN;
    const masterValues: unknown[] = [];
    const keys = safeOwnRecordKeys(masterMap);
    for (let i = 0; i < keys.length && i < 256; i += 1) {
      const key = keys[i];
      if (key === undefined) continue;
      const val = safeGetOwn(masterMap, key);
      if (typeof val === 'string') {
        appendItem(masterValues, val);
      }
    }
    return resolveNewestFreshnessIso(masterValues);
  } catch {
    return DATA_FRESHNESS_UNKNOWN;
  }
}

/**
 * GET /api/v1/rate/combo-cart?items=slug1,slug2,...&officialOnly=0|1&minTrust=80&maxStores=3&shippingVnd=0&locale=vi|en
 * Resolves 2 to 5 master product or Item slugs, runs single-store and bounded
 * multi-store combo cart optimization, and evaluates live verified safe merchant badges.
 */
async function handleComboCartGet(request: NextRequest) {
  let rateLimitCheck: RateLimitCheckResult | null = null;
  try {
    const clientIp = extractClientRateLimitKey(safeRequestHeaders(request));
    rateLimitCheck = comboCartRateLimiter.check(clientIp);
    if (!rateLimitCheck.allowed) {
      return rateLimitExceededResponse(
        'Rate limit exceeded. Maximum 60 combo-cart requests per minute.',
        NO_STORE_CORS_HEADERS,
        60,
        rateLimitCheck
      );
    }

    const extracted = extractBoundedSearchParams(request);
    if (extracted.kind === 'error') {
      throw extracted.error;
    }
    if (extracted.kind === 'invalid_url') {
      const invalidUrlBody = Object.create(null) as Record<string, unknown>;
      setOwnProperty(invalidUrlBody, 'ok', false);
      setOwnProperty(invalidUrlBody, 'error', 'Invalid combo-cart query');
      setOwnProperty(invalidUrlBody, 'code', 'INVALID_QUERY');
      return NextResponse.json(invalidUrlBody, {
        status: 400,
        headers: {
          ...NO_STORE_CORS_HEADERS,
          ...buildRateLimitHeaders(rateLimitCheck),
        },
      });
    }

    const parsedQuery = parseComboCartQuery(extracted.params);
    if (!isPlainRecord(parsedQuery) || safeGetOwn(parsedQuery, 'ok') !== true) {
      const rawErr = isPlainRecord(parsedQuery)
        ? safeGetOwn(parsedQuery, 'error')
        : undefined;
      const invalidQueryBody = Object.create(null) as Record<string, unknown>;
      setOwnProperty(invalidQueryBody, 'ok', false);
      setOwnProperty(
        invalidQueryBody,
        'error',
        typeof rawErr === 'string'
          ? sanitizeLoneSurrogates(rawErr)
          : 'Invalid combo-cart query'
      );
      setOwnProperty(invalidQueryBody, 'code', 'INVALID_QUERY');
      return NextResponse.json(invalidQueryBody, {
        status: 400,
        headers: {
          ...NO_STORE_CORS_HEADERS,
          ...buildRateLimitHeaders(rateLimitCheck),
        },
      });
    }

    const queryValue = safeGetOwn(parsedQuery, 'value') as Parameters<
      typeof executeComboCartOptimization
    >[0];
    const result = await executeComboCartOptimization(queryValue);
    if (!isPlainRecord(result) || safeGetOwn(result, 'ok') !== true) {
      const rawErr = isPlainRecord(result)
        ? safeGetOwn(result, 'error')
        : undefined;
      const rawCode = isPlainRecord(result)
        ? safeGetOwn(result, 'code')
        : undefined;
      const failBody = Object.create(null) as Record<string, unknown>;
      setOwnProperty(failBody, 'ok', false);
      setOwnProperty(
        failBody,
        'error',
        typeof rawErr === 'string'
          ? sanitizeLoneSurrogates(rawErr)
          : 'Failed to optimize combo cart'
      );
      setOwnProperty(
        failBody,
        'code',
        typeof rawCode === 'string'
          ? sanitizeLoneSurrogates(rawCode)
          : 'INVALID_QUERY'
      );
      return NextResponse.json(failBody, {
        status: 400,
        headers: {
          ...NO_STORE_CORS_HEADERS,
          ...buildRateLimitHeaders(rateLimitCheck),
        },
      });
    }

    const isDegraded = safeGetOwn(result, 'degraded') === true;
    const okBody = Object.create(null) as Record<string, unknown>;
    setOwnProperty(okBody, 'ok', true);
    setOwnProperty(
      okBody,
      'data',
      sanitizePayloadValue(safeGetOwn(result, 'data'))
    );

    return NextResponse.json(okBody, {
      status: 200,
      headers: {
        ...PUBLIC_API_NOSNIFF_HEADERS,
        ...buildPublicPolicyRateLimitHeaders(rateLimitCheck.limit, 60),
        [DATA_FRESHNESS_HEADER]: safeExtractComboCartFreshness(result),
        'Cache-Control': isDegraded
          ? 'no-store'
          : 'public, s-maxage=60, stale-while-revalidate=300',
      },
    });
  } catch (error) {
    const errorHeaders: Record<string, string> = {
      ...NO_STORE_CORS_HEADERS,
      ...(rateLimitCheck
        ? buildRateLimitHeaders(rateLimitCheck)
        : buildPublicPolicyRateLimitHeaders(60, 60)),
    };
    if (safeIsRateDataUnavailableError(error)) {
      const outageBody = Object.create(null) as Record<string, unknown>;
      setOwnProperty(outageBody, 'ok', false);
      setOwnProperty(
        outageBody,
        'error',
        'Combo cart optimization is temporarily unavailable'
      );
      setOwnProperty(outageBody, 'code', 'SERVICE_UNAVAILABLE');
      return NextResponse.json(outageBody, {
        status: 503,
        headers: errorHeaders,
      });
    }
    return jsonApiError(
      500,
      'Failed to optimize combo cart',
      safeIsError(error) ? error : undefined,
      errorHeaders
    );
  }
}
