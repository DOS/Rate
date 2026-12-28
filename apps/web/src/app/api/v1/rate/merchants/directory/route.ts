import { NextRequest, NextResponse } from 'next/server';
import { isRateDataUnavailableError } from '@/lib/isr-guards';
import { getCachedMerchantsList } from '@/server/rate';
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
import {
  pageMerchantDirectory,
  parseMerchantDirectoryFilters,
} from '@/lib/merchant-directory';
import type { MerchantSummary } from '@/lib/rate-domain';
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
const RADIX_PREFIX_RE = /^[+-]?0[xbo]/i;
const CONTROL_CHAR_RE = /\p{Cc}+/gu;

const MAX_REQUEST_URL_LENGTH = 8_192;
const MAX_QUERY_PARAMS = 64;
const MAX_DIRECTORY_MERCHANTS = 50_000;
const MAX_SANITIZE_DEPTH = 6;
const MAX_SANITIZE_KEYS = 128;
const MAX_SANITIZE_ARRAY_ITEMS = 50_000;

const PUBLIC_API_NOSNIFF_HEADERS: Record<string, string> = {
  ...PUBLIC_API_CORS_HEADERS,
  'X-Content-Type-Options': 'nosniff',
};

const PUBLIC_API_ERROR_HEADERS: Record<string, string> = {
  ...PUBLIC_API_CORS_HEADERS,
  'Cache-Control': 'no-store',
  'X-Content-Type-Options': 'nosniff',
};

type ExtractedSearchParams =
  | { readonly kind: 'ok'; readonly params: URLSearchParams }
  | { readonly kind: 'invalid_url' }
  | { readonly kind: 'error'; readonly error: unknown };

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
  maxItems: number = MAX_DIRECTORY_MERCHANTS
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

function sanitizeJsonValue(value: unknown, depth = 0): unknown {
  if (depth > MAX_SANITIZE_DEPTH) return undefined;
  if (value === null || value === undefined) return value;
  if (typeof value === 'string') return sanitizeLoneSurrogates(value);
  if (typeof value === 'number') {
    return Number.isFinite(value) ? normalizeZero(value) : null;
  }
  if (typeof value === 'boolean') return value;
  if (safeIsArray(value)) {
    const items = denseArrayItems<unknown>(value, MAX_SANITIZE_ARRAY_ITEMS);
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
    const out: Record<string, unknown> = {};
    const keys = safeOwnRecordKeys(value);
    for (let i = 0; i < keys.length; i += 1) {
      const key = keys[i];
      if (!key) continue;
      const cleanKey = sanitizeLoneSurrogates(key);
      if (!cleanKey || UNSAFE_KEYS.has(cleanKey)) continue;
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

function parseValidatedHttpOrRelativeUrl(rawUrl: string): URL | null {
  if (
    rawUrl.length === 0 ||
    rawUrl.length > MAX_REQUEST_URL_LENGTH ||
    HAS_CONTROL_CHAR_RE.test(rawUrl) ||
    HAS_LONE_SURROGATE_RE.test(rawUrl)
  ) {
    return null;
  }
  const trimmedUrl = rawUrl.trim();
  if (
    trimmedUrl.length === 0 ||
    trimmedUrl.startsWith('//') ||
    trimmedUrl.startsWith('/\\') ||
    trimmedUrl.startsWith('\\')
  ) {
    return null;
  }
  try {
    const isRelative = trimmedUrl.startsWith('/');
    const parsed = isRelative
      ? new URL(trimmedUrl, 'https://rate.vn')
      : new URL(trimmedUrl);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return null;
    }
    if (isRelative && parsed.origin !== 'https://rate.vn') {
      return null;
    }
    return parsed;
  } catch {
    return null;
  }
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
      totalChars += rawKey.length + rawVal.length + 2;
      if (totalChars > MAX_REQUEST_URL_LENGTH) {
        return { kind: 'invalid_url' };
      }
      const key = sanitizeLoneSurrogates(rawKey);
      if (!key || UNSAFE_KEYS.has(key)) continue;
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
            const parsedHref = parseValidatedHttpOrRelativeUrl(href);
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
          const sp = (nextUrl as { searchParams?: unknown }).searchParams;
          const copied = copyBoundedSearchParams(sp);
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
      const parsed = parseValidatedHttpOrRelativeUrl(rawUrl);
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

function safeNonNegativeInt(value: unknown, fallback: number): number {
  if (typeof value === 'number' && Number.isFinite(value) && value >= 0) {
    return normalizeZero(Math.floor(value));
  }
  return normalizeZero(fallback);
}

export async function OPTIONS() {
  return new NextResponse(null, {
    status: 204,
    headers: PUBLIC_API_NOSNIFF_HEADERS,
  });
}

/**
 * GET /api/v1/rate/merchants/directory
 * One page of the merchant directory with the /merchants filters (q, platform,
 * official, risk, seeding, sort) plus the number of matching stores, so the
 * page no longer ships every store to the browser (DOS/Rate#452).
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

function safeExtractChunkedRecordsFreshness(
  records: readonly unknown[]
): string {
  try {
    if (records.length === 0) return DATA_FRESHNESS_UNKNOWN;
    if (records.length <= 200) {
      const freshness = extractRecordsFreshness(records);
      return typeof freshness === 'string' && freshness.length > 0
        ? freshness
        : DATA_FRESHNESS_UNKNOWN;
    }
    const candidates: string[] = [];
    for (let i = 0; i < records.length; i += 200) {
      const chunkFreshness = extractRecordsFreshness(records.slice(i, i + 200));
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

async function handleMerchantsDirectoryGet(request: NextRequest) {
  try {
    const extracted = extractBoundedSearchParams(request);
    if (extracted.kind === 'error') {
      return jsonApiError(
        500,
        'Failed to fetch merchant directory',
        safeIsError(extracted.error) ? extracted.error : undefined,
        PUBLIC_API_ERROR_HEADERS
      );
    }
    if (extracted.kind === 'invalid_url') {
      return NextResponse.json(
        {
          ok: false,
          error: 'Invalid request URL',
          code: 'INVALID_QUERY',
        },
        {
          status: 400,
          headers: PUBLIC_API_ERROR_HEADERS,
        }
      );
    }
    const sp = extracted.params;
    const filters = parseMerchantDirectoryFilters((key) =>
      safeSearchParam(sp, key)
    );
    const offset = normalizeZero(
      parseBoundedIntParam(
        safeDecimalParam(safeSearchParam(sp, 'offset')),
        0,
        0,
        100_000
      )
    );
    const limit = normalizeZero(
      parseBoundedIntParam(
        safeDecimalParam(safeSearchParam(sp, 'limit')),
        48,
        1,
        500
      )
    );
    const merchants = await getCachedMerchantsList();
    const denseMerchants = denseArrayItems<MerchantSummary>(
      merchants,
      MAX_DIRECTORY_MERCHANTS
    );
    const page = pageMerchantDirectory(denseMerchants, filters, offset, limit);
    const pageItems = isPlainRecord(page)
      ? denseArrayItems<unknown>(safeGetOwn(page, 'items'), limit)
      : [];
    const safeItems: unknown[] = [];
    for (let i = 0; i < pageItems.length; i += 1) {
      const entry = pageItems[i];
      if (!isPlainRecord(entry)) continue;
      let publicMerchant: unknown;
      try {
        publicMerchant = withPublicReviewRisk(
          entry as Parameters<typeof withPublicReviewRisk>[0]
        );
      } catch {
        continue;
      }
      const sanitized = sanitizeJsonValue(publicMerchant, 0);
      if (isPlainRecord(sanitized)) {
        appendItem(safeItems, sanitized);
      }
    }

    const data: Record<string, unknown> = {};
    setOwnProperty(data, 'items', safeItems);
    setOwnProperty(
      data,
      'matched',
      safeNonNegativeInt(
        isPlainRecord(page) ? safeGetOwn(page, 'matched') : 0,
        safeItems.length
      )
    );
    setOwnProperty(
      data,
      'offset',
      safeNonNegativeInt(
        isPlainRecord(page) ? safeGetOwn(page, 'offset') : offset,
        offset
      )
    );

    const payload: Record<string, unknown> = {};
    setOwnProperty(payload, 'ok', true);
    setOwnProperty(payload, 'data', data);

    return NextResponse.json(payload, {
      status: 200,
      headers: {
        ...PUBLIC_API_NOSNIFF_HEADERS,
        [DATA_FRESHNESS_HEADER]: safeExtractChunkedRecordsFreshness(safeItems),
        'Cache-Control': 'public, s-maxage=60, stale-while-revalidate=300',
      },
    });
  } catch (error) {
    if (safeIsRateDataUnavailableError(error)) {
      return NextResponse.json(
        {
          ok: false,
          error: 'Merchant directory is temporarily unavailable',
          code: 'SERVICE_UNAVAILABLE',
        },
        {
          status: 503,
          headers: PUBLIC_API_ERROR_HEADERS,
        }
      );
    }
    return jsonApiError(
      500,
      'Failed to fetch merchant directory',
      safeIsError(error) ? error : undefined,
      PUBLIC_API_ERROR_HEADERS
    );
  }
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
    response = await handleMerchantsDirectoryGet(request);
  } catch (error) {
    if (safeIsRateDataUnavailableError(error)) {
      response = NextResponse.json(
        {
          ok: false,
          error: 'Merchant directory is temporarily unavailable',
          code: 'SERVICE_UNAVAILABLE',
        },
        {
          status: 503,
          headers: PUBLIC_API_ERROR_HEADERS,
        }
      );
    } else {
      response = jsonApiError(
        500,
        'Failed to fetch merchant directory',
        safeIsError(error) ? error : undefined,
        PUBLIC_API_ERROR_HEADERS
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
      endpoint: '/api/v1/rate/merchants/directory',
      userAgent,
      outcome: classifyHttpOutcome(status),
      durationMs: readElapsedMs(),
    });
  } catch {
    // Telemetry failures must never reject API responses.
  }

  return response;
}
