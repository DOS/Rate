import { NextRequest, NextResponse } from 'next/server';
import { isRateDataUnavailableError } from '@/lib/isr-guards';
import { getCachedMerchantsList } from '@/server/rate';
import {
  PUBLIC_API_CORS_HEADERS,
  withPublicReviewRisk,
  jsonApiError,
  parseBoundedIntParam,
  parseBoundedNumberParam,
  parseBoundedStringParam,
  SUPPORTED_PLATFORM_SLUGS,
} from '@/server/rate/api-handler';
import {
  DATA_FRESHNESS_HEADER,
  DATA_FRESHNESS_UNKNOWN,
  classifyHttpOutcome,
  extractRecordsFreshness,
  extractRequestUserAgent,
  recordPublicApiCallMetric,
} from '@/server/rate/agent-telemetry';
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
const ALLOWED_MERCHANT_SORTS: ReadonlySet<string> = new Set([
  'trust_desc',
  'products_desc',
  'seeding_asc',
  'followers_desc',
]);
const ARRAY_INDEX_RE = /^(?:0|[1-9]\d*)$/;
const RADIX_PREFIX_RE = /^[+-]?0[xbo]/i;
const CONTROL_CHAR_RE = /\p{Cc}+/gu;
const PRINTABLE_ASCII_HEADER_VALUE_RE = /^[\x20-\x7E]+$/;

const MAX_REQUEST_URL_LENGTH = 8_192;
const MAX_QUERY_PARAMS = 64;
const MAX_HEADER_VALUE_LENGTH = 256;
const MAX_MERCHANTS_ITEMS = 50_000;
const MAX_SANITIZE_DEPTH = 6;
const MAX_SANITIZE_KEYS = 128;
const MAX_SANITIZE_ARRAY_ITEMS = 50_000;

const PUBLIC_API_ERROR_HEADERS: Record<string, string> = {
  ...PUBLIC_API_CORS_HEADERS,
  'Cache-Control': 'no-store',
  'X-Content-Type-Options': 'nosniff',
  [DATA_FRESHNESS_HEADER]: DATA_FRESHNESS_UNKNOWN,
};

type ExtractedSearchParams =
  | { readonly kind: 'ok'; readonly params: URLSearchParams }
  | { readonly kind: 'invalid_url' }
  | { readonly kind: 'error'; readonly error: unknown };

function safeHasUnsafeOwnKey(value: object): boolean {
  try {
    return (
      Object.hasOwn(value, '__proto__') ||
      Object.hasOwn(value, 'constructor') ||
      Object.hasOwn(value, 'prototype')
    );
  } catch {
    return true;
  }
}

function safeHasOwnToJson(value: object): boolean {
  try {
    return Object.hasOwn(value, 'toJSON');
  } catch {
    return true;
  }
}

function isStrictPlainRecord(value: unknown): value is Record<string, unknown> {
  if (!isPlainRecord(value) || safeHasUnsafeOwnKey(value)) {
    return false;
  }
  try {
    Object.getOwnPropertyNames(value);
    return true;
  } catch {
    return false;
  }
}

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
  maxItems: number = MAX_MERCHANTS_ITEMS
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

function validateMerchantsEnvelope(
  input: unknown
): readonly Record<string, unknown>[] | null {
  if (!safeIsArray(input)) return null;

  let len: number;
  let ownKeys: string[];
  try {
    if (
      Object.getPrototypeOf(input) !== Array.prototype ||
      safeHasUnsafeOwnKey(input) ||
      safeHasOwnToJson(input)
    ) {
      return null;
    }
    const rawLen = input.length;
    if (
      typeof rawLen !== 'number' ||
      Object.is(rawLen, -0) ||
      !Number.isSafeInteger(rawLen) ||
      rawLen < 0 ||
      rawLen > MAX_MERCHANTS_ITEMS
    ) {
      return null;
    }
    len = rawLen;
    ownKeys = Object.getOwnPropertyNames(input);
  } catch {
    return null;
  }

  if (len === 0) return [];

  const indices: number[] = [];
  for (let i = 0; i < ownKeys.length; i += 1) {
    const key = ownKeys[i];
    if (typeof key === 'string' && isArrayIndexKey(key, len)) {
      appendItem(indices, Number.parseInt(key, 10));
    }
  }
  // Reject sparse arrays without scanning prototype holes.
  if (indices.length !== len) {
    return null;
  }
  indices.sort((a, b) => a - b);

  const out: Record<string, unknown>[] = [];
  for (let i = 0; i < indices.length; i += 1) {
    const idx = indices[i];
    if (idx === undefined) return null;
    let entry: unknown;
    try {
      const desc = Object.getOwnPropertyDescriptor(input, idx);
      if (!desc || !desc.enumerable) {
        return null;
      }
      entry = input[idx];
    } catch {
      return null;
    }
    if (!isStrictPlainRecord(entry) || safeHasOwnToJson(entry)) {
      return null;
    }
    appendItem(out, entry);
  }
  return out;
}

function sanitizeJsonValue(
  value: unknown,
  depth = 0,
  seen: WeakSet<object> = new WeakSet<object>()
): unknown {
  if (depth > MAX_SANITIZE_DEPTH) return undefined;
  if (value === null || value === undefined) return value;
  if (typeof value === 'string') return sanitizeLoneSurrogates(value);
  if (typeof value === 'number') {
    return Number.isFinite(value) ? normalizeZero(value) : null;
  }
  if (typeof value === 'boolean') return value;
  if (typeof value !== 'object') return undefined;
  if (seen.has(value)) return undefined;

  if (safeIsArray(value)) {
    seen.add(value);
    try {
      const items = denseArrayItems<unknown>(value, MAX_SANITIZE_ARRAY_ITEMS);
      const out: unknown[] = [];
      for (let i = 0; i < items.length; i += 1) {
        const sanitized = sanitizeJsonValue(items[i], depth + 1, seen);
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
      const out: Record<string, unknown> = {};
      const keys = safeOwnRecordKeys(value);
      for (let i = 0; i < keys.length; i += 1) {
        const key = keys[i];
        if (!key) continue;
        const sanitized = sanitizeJsonValue(
          safeGetOwn(value, key),
          depth + 1,
          seen
        );
        if (sanitized !== undefined) {
          setOwnProperty(out, sanitizeLoneSurrogates(key), sanitized);
        }
      }
      return out;
    } finally {
      seen.delete(value);
    }
  }
  return undefined;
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
      if (!safeIsArray(entry) || entry.length < 2) {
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
      clean.append(key, sanitizeLoneSurrogates(rawVal));
    }
  } catch {
    return { kind: 'unreadable' };
  }
  return { kind: 'ok', params: clean };
}

function extractSearchParams(request: unknown): ExtractedSearchParams {
  if (request === null || typeof request !== 'object' || safeIsArray(request)) {
    return { kind: 'error', error: new TypeError('Invalid request object') };
  }

  let hasNextUrl = false;
  try {
    hasNextUrl = hasNonObjectProtoProp(request, 'nextUrl');
  } catch (error) {
    return { kind: 'error', error };
  }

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
      try {
        if (hasNonObjectProtoProp(nextUrl, 'href')) {
          const href = (nextUrl as { href?: unknown }).href;
          if (
            typeof href === 'string' &&
            href.length > MAX_REQUEST_URL_LENGTH
          ) {
            return { kind: 'invalid_url' };
          }
        }
      } catch {
        // Fall back to searchParams or request.url if nextUrl.href throws.
      }

      try {
        if (hasNonObjectProtoProp(nextUrl, 'searchParams')) {
          const sp = (nextUrl as { searchParams?: unknown }).searchParams;
          const copied = copyBoundedSearchParams(sp);
          if (copied.kind === 'ok' || copied.kind === 'invalid_url') {
            return copied;
          }
        }
      } catch {
        // Fall back to request.url when nextUrl.searchParams throws.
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
    if (typeof rawUrl === 'string' && rawUrl.length > 0) {
      if (rawUrl.length > MAX_REQUEST_URL_LENGTH) {
        return { kind: 'invalid_url' };
      }
      try {
        const parsed = new URL(
          sanitizeLoneSurrogates(rawUrl),
          'https://rate.vn'
        );
        const copied = copyBoundedSearchParams(parsed.searchParams);
        if (copied.kind === 'ok') {
          return copied;
        }
        return { kind: 'invalid_url' };
      } catch {
        return { kind: 'invalid_url' };
      }
    }
  }

  return { kind: 'ok', params: new URLSearchParams() };
}

function safeSearchParam(sp: URLSearchParams, key: string): string | null {
  try {
    const raw = sp.get(key);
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

function isSafeHeaderValue(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.length > 0 &&
    value.length <= MAX_HEADER_VALUE_LENGTH &&
    !HAS_CONTROL_CHAR_RE.test(value) &&
    !HAS_LONE_SURROGATE_RE.test(value) &&
    PRINTABLE_ASCII_HEADER_VALUE_RE.test(value)
  );
}

function safeExtractRecordsFreshness(records: readonly unknown[]): string {
  try {
    const freshness = extractRecordsFreshness(records);
    if (isSafeHeaderValue(freshness)) {
      const trimmed = freshness.trim();
      if (trimmed.length > 0) {
        return trimmed;
      }
    }
  } catch {
    // Fall back to unknown when freshness extraction throws.
  }
  return DATA_FRESHNESS_UNKNOWN;
}

function safeIsRateDataUnavailableError(error: unknown): boolean {
  try {
    return isRateDataUnavailableError(error) === true;
  } catch {
    return false;
  }
}

export async function OPTIONS() {
  const response = new NextResponse(null, {
    status: 204,
    headers: PUBLIC_API_CORS_HEADERS,
  });
  try {
    response.headers.set('X-Content-Type-Options', 'nosniff');
  } catch {
    // Preserve 204 preflight response if header mutation fails.
  }
  return response;
}

/**
 * GET /api/v1/rate/merchants
 * Returns tracked merchants with Dual Risk Scores (DOSafe + AI Review Risk) and listing counts.
 */
async function handleMerchantsGet(
  request: NextRequest | Request
): Promise<NextResponse> {
  try {
    const extracted = extractSearchParams(request);
    if (extracted.kind === 'error') {
      return jsonApiError(
        500,
        'Failed to fetch merchants list',
        safeIsError(extracted.error) ? extracted.error : undefined,
        PUBLIC_API_ERROR_HEADERS
      );
    }
    if (extracted.kind === 'invalid_url') {
      return jsonApiError(
        400,
        'Invalid request URL',
        undefined,
        PUBLIC_API_ERROR_HEADERS
      );
    }

    const sp = extracted.params;
    const q =
      parseBoundedStringParam(safeSearchParam(sp, 'q'), 160) || undefined;
    const rawPlatform = (
      parseBoundedStringParam(safeSearchParam(sp, 'platform'), 32) || ''
    ).toLowerCase();
    // Only a tracked platform: a free string would make a cache entry per
    // value (DOS/Rate#1308).
    if (
      rawPlatform &&
      (UNSAFE_KEYS.has(rawPlatform) ||
        !SUPPORTED_PLATFORM_SLUGS.has(rawPlatform))
    ) {
      return jsonApiError(
        400,
        'Unknown platform',
        undefined,
        PUBLIC_API_ERROR_HEADERS
      );
    }
    const platform = rawPlatform || undefined;
    const rawOfficial = (
      safeSearchParam(sp, 'officialOnly') ??
      safeSearchParam(sp, 'official') ??
      ''
    )
      .replace(CONTROL_CHAR_RE, '')
      .trim()
      .toLowerCase();
    const officialOnly = rawOfficial === '1' || rawOfficial === 'true';
    const rawMinTrust = parseBoundedNumberParam(
      safeDecimalParam(
        safeSearchParam(sp, 'min_trust') ?? safeSearchParam(sp, 'minTrust')
      ),
      0,
      100
    );
    const minTrust =
      typeof rawMinTrust === 'number' && Number.isFinite(rawMinTrust)
        ? normalizeZero(rawMinTrust)
        : undefined;
    const rawSort = (safeSearchParam(sp, 'sort') ?? '')
      .replace(CONTROL_CHAR_RE, '')
      .trim()
      .toLowerCase();
    const sort = ALLOWED_MERCHANT_SORTS.has(rawSort)
      ? (rawSort as
          'trust_desc' | 'products_desc' | 'seeding_asc' | 'followers_desc')
      : undefined;
    const limit = normalizeZero(
      parseBoundedIntParam(
        safeDecimalParam(safeSearchParam(sp, 'limit')),
        50,
        1,
        100
      )
    );

    const merchants = await getCachedMerchantsList({
      q,
      platform,
      officialOnly,
      minTrust,
      sort,
      limit,
    });

    const safeMerchants = validateMerchantsEnvelope(merchants);
    if (safeMerchants === null) {
      return jsonApiError(
        500,
        'Failed to fetch merchants list',
        undefined,
        PUBLIC_API_ERROR_HEADERS
      );
    }

    const data: unknown[] = [];
    for (let i = 0; i < safeMerchants.length; i += 1) {
      const entry = safeMerchants[i];
      if (!entry) {
        return jsonApiError(
          500,
          'Failed to fetch merchants list',
          undefined,
          PUBLIC_API_ERROR_HEADERS
        );
      }
      let publicMerchant: unknown;
      try {
        publicMerchant = withPublicReviewRisk(
          entry as Parameters<typeof withPublicReviewRisk>[0]
        );
      } catch {
        return jsonApiError(
          500,
          'Failed to fetch merchants list',
          undefined,
          PUBLIC_API_ERROR_HEADERS
        );
      }
      if (
        !isStrictPlainRecord(publicMerchant) ||
        safeHasOwnToJson(publicMerchant)
      ) {
        return jsonApiError(
          500,
          'Failed to fetch merchants list',
          undefined,
          PUBLIC_API_ERROR_HEADERS
        );
      }
      const sanitized = sanitizeJsonValue(publicMerchant, 0, new WeakSet());
      if (!isPlainRecord(sanitized)) {
        return jsonApiError(
          500,
          'Failed to fetch merchants list',
          undefined,
          PUBLIC_API_ERROR_HEADERS
        );
      }
      appendItem(data, sanitized);
    }

    const payload: Record<string, unknown> = {};
    setOwnProperty(payload, 'ok', true);
    setOwnProperty(payload, 'count', data.length);
    setOwnProperty(payload, 'data', data);

    return NextResponse.json(payload, {
      status: 200,
      headers: {
        ...PUBLIC_API_CORS_HEADERS,
        'Cache-Control': 'public, s-maxage=60, stale-while-revalidate=300',
        'X-Content-Type-Options': 'nosniff',
        [DATA_FRESHNESS_HEADER]: safeExtractRecordsFreshness(safeMerchants),
      },
    });
  } catch (error) {
    if (safeIsRateDataUnavailableError(error)) {
      return jsonApiError(
        503,
        'Merchants list is temporarily unavailable',
        undefined,
        PUBLIC_API_ERROR_HEADERS
      );
    }
    return jsonApiError(
      500,
      'Failed to fetch merchants list',
      safeIsError(error) ? error : undefined,
      PUBLIC_API_ERROR_HEADERS
    );
  }
}

export async function GET(request: NextRequest | Request) {
  let startedAt = 0;
  try {
    startedAt = Date.now();
  } catch {
    startedAt = 0;
  }

  let userAgent: string | null = null;
  try {
    const rawUa = extractRequestUserAgent(request);
    userAgent = typeof rawUa === 'string' ? rawUa : null;
  } catch {
    userAgent = null;
  }

  let response: NextResponse;
  try {
    response = await handleMerchantsGet(request);
  } catch (error) {
    response = safeIsRateDataUnavailableError(error)
      ? jsonApiError(
          503,
          'Merchants list is temporarily unavailable',
          undefined,
          PUBLIC_API_ERROR_HEADERS
        )
      : jsonApiError(
          500,
          'Failed to fetch merchants list',
          safeIsError(error) ? error : undefined,
          PUBLIC_API_ERROR_HEADERS
        );
  }

  try {
    if (!response.headers.has(DATA_FRESHNESS_HEADER)) {
      response.headers.set(DATA_FRESHNESS_HEADER, DATA_FRESHNESS_UNKNOWN);
    }
  } catch {
    // Never let freshness header enforcement reject a built response.
  }

  try {
    const existingNosniff = response.headers.get('X-Content-Type-Options');
    if (
      typeof existingNosniff !== 'string' ||
      existingNosniff.trim().toLowerCase() !== 'nosniff'
    ) {
      response.headers.set('X-Content-Type-Options', 'nosniff');
    }
  } catch {
    // Never let nosniff header enforcement reject a built response.
  }

  try {
    const status = typeof response.status === 'number' ? response.status : 500;
    const rawDuration = startedAt > 0 ? Date.now() - startedAt : 0;
    const durationMs =
      typeof rawDuration === 'number' &&
      Number.isFinite(rawDuration) &&
      rawDuration > 0
        ? normalizeZero(rawDuration)
        : 0;
    recordPublicApiCallMetric({
      endpoint: '/api/v1/rate/merchants',
      userAgent,
      outcome: classifyHttpOutcome(status),
      durationMs,
    });
  } catch {
    // Telemetry failures must never reject API responses.
  }

  return response;
}
