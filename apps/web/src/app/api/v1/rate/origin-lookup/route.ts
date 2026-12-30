import { NextRequest, NextResponse } from 'next/server';
import { isRateDataUnavailableError } from '@/lib/isr-guards';
import {
  ARRAY_INDEX_RE,
  HAS_CONTROL_CHAR_RE,
  HAS_LONE_SURROGATE_RE,
  appendItem,
  isPlainRecord,
  normalizeZero,
  safeIsArray,
  sanitizeLoneSurrogates,
  setOwnProperty,
} from '@/lib/client-guards';
import {
  lookupMasterProductByGtin,
  normalizeGtinQuery,
} from '@/lib/product-origin-profile';
import {
  DATA_FRESHNESS_HEADER,
  DATA_FRESHNESS_UNKNOWN,
  resolveNewestFreshnessIso,
  withPublicApiTelemetry,
} from '@/server/rate/agent-telemetry';
import {
  BoundedSlidingWindowRateLimiter,
  PUBLIC_API_CORS_HEADERS,
  buildPublicPolicyRateLimitHeaders,
  buildRateLimitHeaders,
  extractClientRateLimitKey,
  inspectRateLimiter,
  type RateLimitCheckResult,
} from '@/server/rate/api-handler';

const MAX_REQUEST_URL_LENGTH = 8_192;
const MAX_QUERY_PARAMS = 64;
const MAX_SANITIZE_DEPTH = 10;
const MAX_SANITIZE_KEYS = 256;
const MAX_SANITIZE_ARRAY_ITEMS = 1_024;
const MAX_PROTO_DEPTH = 32;

const FRESH_ORIGIN_LOOKUP_MAX_REQUESTS = 10;
const FRESH_ORIGIN_LOOKUP_WINDOW_SECONDS = 60;
const INSPECT_ORIGIN_LOOKUP_MAX_REQUESTS = 30;
const INSPECT_ORIGIN_LOOKUP_WINDOW_SECONDS = 60;

const HTTP_ORIGIN_PREFIX_RE = /^https?:\/\//i;
const UNSAFE_KEYS: ReadonlySet<string> = new Set([
  '__proto__',
  'constructor',
  'prototype',
]);

const PUBLIC_API_NOSNIFF_HEADERS: Record<string, string> = {
  ...PUBLIC_API_CORS_HEADERS,
  'X-Content-Type-Options': 'nosniff',
};

const PUBLIC_API_ERROR_HEADERS: Record<string, string> = {
  ...PUBLIC_API_CORS_HEADERS,
  'Cache-Control': 'no-store',
  'X-Content-Type-Options': 'nosniff',
  [DATA_FRESHNESS_HEADER]: DATA_FRESHNESS_UNKNOWN,
};

type SearchParamsResult =
  | { readonly kind: 'ok'; readonly params: URLSearchParams }
  | { readonly kind: 'invalid_url' };

/**
 * Stricter per-IP, per-instance in-memory burst-limiter bucket for `?fresh=1`
 * requests that bypass edge CDN caching (DOS/Rate#4385, DOS/Rate#4390,
 * DOS/Rate#4395).
 *
 * Caveat: `BoundedSlidingWindowRateLimiter` holds state in process memory per
 * warm serverless instance rather than a globally synchronized store across
 * regions/instances. It provides a zero-dependency burst-protection guard in
 * front of live Supabase reads: applied only after GTIN input validation passes
 * (so malformed queries cannot burn live refresh quota) and checked before
 * `inspectRateLimiter` on valid `?fresh=1` requests (so `?fresh=1` 429 bursts
 * do not drain the client's 30 req/min cached lookup budget); sustained
 * distributed abuse is mitigated at the edge/WAF layer.
 */
const freshOriginLookupRateLimiter = new BoundedSlidingWindowRateLimiter({
  windowMs: FRESH_ORIGIN_LOOKUP_WINDOW_SECONDS * 1000,
  maxRequests: FRESH_ORIGIN_LOOKUP_MAX_REQUESTS,
  maxBuckets: 5_000,
});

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
  let depth = 0;
  while (cur !== null && cur !== Object.prototype && depth < MAX_PROTO_DEPTH) {
    if (Object.prototype.hasOwnProperty.call(cur, key)) {
      return true;
    }
    cur = Object.getPrototypeOf(cur);
    depth += 1;
  }
  return false;
}

function safeGetOwn(obj: Record<string, unknown>, key: string): unknown {
  if (isUnsafeKey(key)) return undefined;
  try {
    return Object.hasOwn(obj, key) ? obj[key] : undefined;
  } catch {
    return undefined;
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

function sanitizeResponseValue(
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
        const sanitized = sanitizeResponseValue(dense[i], depth + 1, seen);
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
      let rawKeys: string[];
      try {
        rawKeys = Object.keys(value);
      } catch {
        return Object.create(null) as Record<string, unknown>;
      }
      const out = Object.create(null) as Record<string, unknown>;
      let written = 0;
      for (
        let i = 0;
        i < rawKeys.length && written < MAX_SANITIZE_KEYS;
        i += 1
      ) {
        const key = rawKeys[i];
        if (typeof key !== 'string' || isUnsafeKey(key)) continue;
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
        const sanitized = sanitizeResponseValue(prop, depth + 1, seen);
        if (sanitized !== undefined) {
          setOwnProperty(out, cleanKey, sanitized);
          written += 1;
        }
      }
      return out;
    } finally {
      seen.delete(value);
    }
  }

  return undefined;
}

function buildNullProtoErrorBody(
  error: string,
  code?: string,
  reason?: string
): Record<string, unknown> {
  const body = Object.create(null) as Record<string, unknown>;
  setOwnProperty(body, 'ok', false);
  if (code !== undefined) {
    setOwnProperty(body, 'code', sanitizeLoneSurrogates(code));
  }
  if (reason !== undefined) {
    setOwnProperty(body, 'reason', sanitizeLoneSurrogates(reason));
  }
  setOwnProperty(body, 'error', sanitizeLoneSurrogates(error));
  return body;
}

function extractOriginLookupFreshness(
  matchRecord: Record<string, unknown> | null
): string {
  if (!matchRecord) return DATA_FRESHNESS_UNKNOWN;
  const candidates: unknown[] = [];

  const matchedIdentifier = safeGetOwn(matchRecord, 'matchedIdentifier');
  if (isPlainRecord(matchedIdentifier)) {
    appendItem(candidates, safeGetOwn(matchedIdentifier, 'verifiedAt'));
  }

  const displayOrigin = safeGetOwn(matchRecord, 'displayOrigin');
  if (isPlainRecord(displayOrigin)) {
    appendItem(candidates, safeGetOwn(displayOrigin, 'verifiedAt'));
  }

  const originProfile = safeGetOwn(matchRecord, 'originProfile');
  if (isPlainRecord(originProfile)) {
    appendItem(candidates, safeGetOwn(originProfile, 'verifiedAt'));
  }

  const attestation = safeGetOwn(matchRecord, 'attestation');
  if (isPlainRecord(attestation)) {
    appendItem(candidates, safeGetOwn(attestation, 'revokedAt'));
  }

  const certifications = safeGetOwn(matchRecord, 'certifications');
  if (safeIsArray(certifications)) {
    const denseCerts = denseArrayItems<unknown>(
      certifications,
      MAX_SANITIZE_ARRAY_ITEMS
    );
    for (let i = 0; i < denseCerts.length; i += 1) {
      const cert = denseCerts[i];
      if (isPlainRecord(cert)) {
        appendItem(candidates, safeGetOwn(cert, 'updatedAt'));
      }
    }
  }

  return resolveNewestFreshnessIso(candidates);
}

function buildNullProtoRateLimitResponse(
  message: string,
  retryAfterSeconds = 60,
  rateLimit?: {
    readonly limit?: number;
    readonly resetSeconds?: number;
  },
  windowSeconds = INSPECT_ORIGIN_LOOKUP_WINDOW_SECONDS
): NextResponse {
  const cleanedMessage =
    typeof message === 'string' ? sanitizeLoneSurrogates(message) : '';
  const safeMessage =
    cleanedMessage.trim() !== '' ? cleanedMessage : 'Rate limit exceeded';
  const safeRetryAfterSeconds =
    typeof retryAfterSeconds === 'number' &&
    Number.isSafeInteger(retryAfterSeconds) &&
    retryAfterSeconds >= 1
      ? Math.min(86_400, retryAfterSeconds)
      : 60;
  const safeWindowSeconds =
    typeof windowSeconds === 'number' &&
    Number.isSafeInteger(windowSeconds) &&
    windowSeconds >= 1
      ? Math.min(86_400, windowSeconds)
      : INSPECT_ORIGIN_LOOKUP_WINDOW_SECONDS;
  const effectiveResetSeconds =
    typeof rateLimit?.resetSeconds === 'number' &&
    Number.isFinite(rateLimit.resetSeconds) &&
    rateLimit.resetSeconds >= 1
      ? Math.min(86_400, Math.trunc(rateLimit.resetSeconds))
      : safeRetryAfterSeconds;
  const effectiveLimit =
    typeof rateLimit?.limit === 'number' && Number.isFinite(rateLimit.limit)
      ? rateLimit.limit
      : INSPECT_ORIGIN_LOOKUP_MAX_REQUESTS;
  const rlHeaders = buildRateLimitHeaders({
    limit: effectiveLimit,
    remaining: 0,
    resetSeconds: effectiveResetSeconds,
  });
  const rlPolicyHeaders = buildPublicPolicyRateLimitHeaders(
    effectiveLimit,
    safeWindowSeconds
  );

  const headers = Object.create(null) as Record<string, string>;
  const baseKeys = Object.keys(PUBLIC_API_ERROR_HEADERS);
  for (let i = 0; i < baseKeys.length; i += 1) {
    const key = baseKeys[i];
    if (!key) continue;
    const lower = key.toLowerCase();
    if (
      lower === 'ratelimit-limit' ||
      lower === 'ratelimit-remaining' ||
      lower === 'ratelimit-reset' ||
      lower === 'ratelimit-policy' ||
      lower === 'retry-after' ||
      lower === 'access-control-expose-headers' ||
      lower === 'x-rate-data-freshness'
    ) {
      continue;
    }
    const val = PUBLIC_API_ERROR_HEADERS[key];
    if (typeof val === 'string') {
      setOwnProperty(headers, key, val);
    }
  }
  setOwnProperty(headers, 'RateLimit-Limit', rlHeaders['RateLimit-Limit']);
  setOwnProperty(
    headers,
    'RateLimit-Remaining',
    rlHeaders['RateLimit-Remaining']
  );
  setOwnProperty(headers, 'RateLimit-Reset', rlHeaders['RateLimit-Reset']);
  setOwnProperty(
    headers,
    'RateLimit-Policy',
    rlPolicyHeaders['RateLimit-Policy']
  );
  setOwnProperty(headers, 'Retry-After', String(effectiveResetSeconds));
  setOwnProperty(headers, DATA_FRESHNESS_HEADER, DATA_FRESHNESS_UNKNOWN);
  setOwnProperty(
    headers,
    'Access-Control-Expose-Headers',
    'Retry-After, RateLimit-Limit, RateLimit-Remaining, RateLimit-Reset, RateLimit-Policy, X-Rate-Data-Freshness'
  );
  setOwnProperty(headers, 'Cache-Control', 'no-store');
  setOwnProperty(headers, 'X-Content-Type-Options', 'nosniff');

  return NextResponse.json(
    buildNullProtoErrorBody(safeMessage, 'RATE_LIMIT_EXCEEDED'),
    {
      status: 429,
      headers,
    }
  );
}

function inspectRateLimitNullProtoResponse(
  rateLimit?: RateLimitCheckResult
): NextResponse {
  return buildNullProtoRateLimitResponse(
    'Rate limit exceeded. Maximum 30 inspections per minute.',
    INSPECT_ORIGIN_LOOKUP_WINDOW_SECONDS,
    {
      limit: rateLimit?.limit ?? INSPECT_ORIGIN_LOOKUP_MAX_REQUESTS,
      resetSeconds:
        rateLimit?.resetSeconds ?? INSPECT_ORIGIN_LOOKUP_WINDOW_SECONDS,
    },
    INSPECT_ORIGIN_LOOKUP_WINDOW_SECONDS
  );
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

  // Intentionally read outside a swallowing catch so revoked Proxy requests
  // and throwing getters propagate to GET's 500 handler.
  const hasNextUrl = hasNonObjectProtoProp(request, 'nextUrl');

  let nextUrlParams: URLSearchParams | null = null;
  let validatedHref: string | null = null;
  if (hasNextUrl) {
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
        // Continue to searchParams or request.url fallback if nextUrl.href throws.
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

function safeRequestHeaders(request: NextRequest | Request): Headers {
  if (request === null || typeof request !== 'object' || safeIsArray(request)) {
    throw new TypeError('Invalid request object');
  }
  if (!hasNonObjectProtoProp(request, 'headers')) {
    return new Headers();
  }
  const headers = (request as { headers?: unknown }).headers;
  if (
    headers !== null &&
    typeof headers === 'object' &&
    !safeIsArray(headers) &&
    hasNonObjectProtoProp(headers, 'get') &&
    typeof (headers as { get?: unknown }).get === 'function'
  ) {
    return headers as Headers;
  }
  return new Headers();
}

function invalidGtinResponse(
  reason: string,
  rateLimitCheck: RateLimitCheckResult
): NextResponse {
  const isImei = reason === 'imei_rejected';
  const errorMessage = isImei
    ? 'IMEI and serial numbers are verified locally in your browser only and are never accepted by this catalog lookup endpoint.'
    : 'Invalid GTIN code. Provide a valid 8, 12, 13, or 14-digit EAN/UPC/GTIN retail barcode with a valid GS1 check digit.';

  return NextResponse.json(
    buildNullProtoErrorBody(
      errorMessage,
      isImei ? 'IMEI_NOT_ALLOWED' : 'INVALID_GTIN',
      reason
    ),
    {
      status: 400,
      headers: {
        ...PUBLIC_API_ERROR_HEADERS,
        ...buildPublicPolicyRateLimitHeaders(
          rateLimitCheck.limit,
          INSPECT_ORIGIN_LOOKUP_WINDOW_SECONDS
        ),
        ...buildRateLimitHeaders(rateLimitCheck),
      },
    }
  );
}

export async function OPTIONS() {
  const response = new NextResponse(null, {
    status: 204,
    headers: {
      ...PUBLIC_API_NOSNIFF_HEADERS,
      ...buildPublicPolicyRateLimitHeaders(
        INSPECT_ORIGIN_LOOKUP_MAX_REQUESTS,
        INSPECT_ORIGIN_LOOKUP_WINDOW_SECONDS
      ),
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
 * GET /api/v1/rate/origin-lookup?code=<gtin>
 *
 * Lightweight read-only GTIN/EAN/UPC catalog lookup endpoint (DOS/Rate#4334).
 * - Accepts strictly digits-only 8/12/13/14-digit GS1 barcodes with valid
 *   Mod-10 checksum.
 * - Strictly rejects 15-digit IMEI, 16-digit IMEISV, and arbitrary serial
 *   numbers with HTTP 400 (privacy-by-design: IMEIs never leave the browser).
 * - Returns ratings strictly on the 5-star scale (zero 10-point scores).
 * - Pre-rollout resilient: returns `{ matched: false, schemaReady: false }`
 *   with HTTP 200 when `rate.product_identifiers` has not yet rolled out.
 */
async function handleOriginLookupGet(request: NextRequest | Request) {
  let rateLimitCheck: RateLimitCheckResult | null = null;
  let bypassEdgeCache = false;
  try {
    const headers = safeRequestHeaders(request);
    const searchParamsResult = safeGetSearchParams(request);
    if (searchParamsResult.kind === 'invalid_url') {
      return NextResponse.json(
        buildNullProtoErrorBody('Invalid request query', 'INVALID_QUERY'),
        {
          status: 400,
          headers: {
            ...PUBLIC_API_ERROR_HEADERS,
            ...buildPublicPolicyRateLimitHeaders(
              INSPECT_ORIGIN_LOOKUP_MAX_REQUESTS,
              INSPECT_ORIGIN_LOOKUP_WINDOW_SECONDS
            ),
          },
        }
      );
    }

    const clientKey = extractClientRateLimitKey(headers);
    const searchParams = searchParamsResult.params;
    const rawCode = safeQueryParam(searchParams, 'code');
    bypassEdgeCache = safeQueryParam(searchParams, 'fresh') === '1';

    let validation: ReturnType<typeof normalizeGtinQuery>;

    if (bypassEdgeCache) {
      // Validate GTIN first so malformed/IMEI ?fresh=1 queries never touch the
      // 10 req/min live bucket, and check freshOriginLookupRateLimiter before
      // charging inspectRateLimiter so ?fresh=1 429 bursts do not drain the
      // client's 30 req/min normal cached lookup budget (DOS/Rate#4395).
      validation = normalizeGtinQuery(rawCode ?? '');

      if (!validation.ok) {
        const inspectCheck = inspectRateLimiter.check(clientKey);
        rateLimitCheck = inspectCheck;
        if (!inspectCheck.allowed) {
          return inspectRateLimitNullProtoResponse(inspectCheck);
        }
        return invalidGtinResponse(validation.reason, inspectCheck);
      }

      const inspectPreview = inspectRateLimiter.peek(clientKey);
      if (!inspectPreview.allowed) {
        rateLimitCheck = inspectPreview;
        return inspectRateLimitNullProtoResponse(inspectPreview);
      }

      const freshCheck = freshOriginLookupRateLimiter.check(clientKey);
      if (!freshCheck.allowed) {
        rateLimitCheck = freshCheck;
        return buildNullProtoRateLimitResponse(
          'Rate limit exceeded. Maximum 10 live origin lookups per minute.',
          FRESH_ORIGIN_LOOKUP_WINDOW_SECONDS,
          freshCheck,
          FRESH_ORIGIN_LOOKUP_WINDOW_SECONDS
        );
      }

      const inspectCheck = inspectRateLimiter.check(clientKey);
      if (!inspectCheck.allowed) {
        rateLimitCheck = inspectCheck;
        return inspectRateLimitNullProtoResponse(inspectCheck);
      }

      rateLimitCheck =
        inspectCheck.remaining < freshCheck.remaining
          ? inspectCheck
          : freshCheck;
    } else {
      const inspectCheck = inspectRateLimiter.check(clientKey);
      rateLimitCheck = inspectCheck;
      if (!inspectCheck.allowed) {
        return inspectRateLimitNullProtoResponse(inspectCheck);
      }

      validation = normalizeGtinQuery(rawCode ?? '');

      if (!validation.ok) {
        return invalidGtinResponse(validation.reason, inspectCheck);
      }
    }

    let lookupCacheable = true;
    const result = await lookupMasterProductByGtin(validation.normalized, {
      onCacheability: (cacheable) => {
        lookupCacheable = cacheable;
      },
    });
    if (result === null || result === undefined) {
      return NextResponse.json(
        buildNullProtoErrorBody(
          'Invalid GTIN code. Provide a valid 8, 12, 13, or 14-digit EAN/UPC/GTIN retail barcode.',
          'INVALID_GTIN',
          'invalid_checksum'
        ),
        {
          status: 400,
          headers: {
            ...PUBLIC_API_ERROR_HEADERS,
            ...buildPublicPolicyRateLimitHeaders(
              rateLimitCheck.limit,
              INSPECT_ORIGIN_LOOKUP_WINDOW_SECONDS
            ),
            ...buildRateLimitHeaders(rateLimitCheck),
          },
        }
      );
    }

    if (!isPlainRecord(result)) {
      throw new Error('Invalid origin lookup result');
    }

    const sanitizedDataRaw = sanitizeResponseValue(result);
    if (!isPlainRecord(sanitizedDataRaw)) {
      throw new Error('Invalid origin lookup result');
    }

    const matched = safeGetOwn(sanitizedDataRaw, 'matched') === true;
    const schemaReady = safeGetOwn(sanitizedDataRaw, 'schemaReady') === true;
    const sanitizedMatch = safeGetOwn(sanitizedDataRaw, 'match');
    const matchRecord = isPlainRecord(sanitizedMatch) ? sanitizedMatch : null;
    const certifications = matchRecord
      ? safeGetOwn(matchRecord, 'certifications')
      : undefined;
    const attestation = matchRecord
      ? safeGetOwn(matchRecord, 'attestation')
      : undefined;

    const hasCertifications =
      matched && safeIsArray(certifications) && certifications.length > 0;
    const hasAttestation =
      matched && attestation !== null && attestation !== undefined;
    const cacheControl =
      bypassEdgeCache || !lookupCacheable
        ? 'no-store'
        : !schemaReady
          ? 'public, s-maxage=60, stale-while-revalidate=120'
          : hasCertifications || hasAttestation
            ? 'public, s-maxage=60, stale-while-revalidate=60'
            : 'public, s-maxage=300, stale-while-revalidate=900';

    const rateLimitHeaders = bypassEdgeCache
      ? {
          ...buildPublicPolicyRateLimitHeaders(
            rateLimitCheck.limit,
            FRESH_ORIGIN_LOOKUP_WINDOW_SECONDS
          ),
          ...buildRateLimitHeaders(rateLimitCheck),
        }
      : buildPublicPolicyRateLimitHeaders(
          rateLimitCheck.limit,
          INSPECT_ORIGIN_LOOKUP_WINDOW_SECONDS
        );

    const freshness = matched
      ? extractOriginLookupFreshness(matchRecord)
      : DATA_FRESHNESS_UNKNOWN;

    const responseBody = Object.create(null) as Record<string, unknown>;
    setOwnProperty(responseBody, 'ok', true);
    setOwnProperty(responseBody, 'data', sanitizedDataRaw);

    return NextResponse.json(responseBody, {
      status: 200,
      headers: {
        ...PUBLIC_API_CORS_HEADERS,
        ...rateLimitHeaders,
        'Cache-Control': cacheControl,
        'X-Content-Type-Options': 'nosniff',
        [DATA_FRESHNESS_HEADER]: freshness,
      },
    });
  } catch (error) {
    const errorHeaders = {
      ...PUBLIC_API_ERROR_HEADERS,
      ...(rateLimitCheck
        ? {
            ...buildPublicPolicyRateLimitHeaders(
              rateLimitCheck.limit,
              INSPECT_ORIGIN_LOOKUP_WINDOW_SECONDS
            ),
            ...buildRateLimitHeaders(rateLimitCheck),
          }
        : buildPublicPolicyRateLimitHeaders(
            bypassEdgeCache
              ? FRESH_ORIGIN_LOOKUP_MAX_REQUESTS
              : INSPECT_ORIGIN_LOOKUP_MAX_REQUESTS,
            INSPECT_ORIGIN_LOOKUP_WINDOW_SECONDS
          )),
    };
    if (safeIsRateDataUnavailableError(error)) {
      return NextResponse.json(
        buildNullProtoErrorBody(
          'Product origin lookup is temporarily unavailable',
          'SERVICE_UNAVAILABLE'
        ),
        {
          status: 503,
          headers: errorHeaders,
        }
      );
    }
    return NextResponse.json(
      buildNullProtoErrorBody('Failed to look up product origin identifier'),
      {
        status: 500,
        headers: errorHeaders,
      }
    );
  }
}

export async function GET(request: NextRequest | Request) {
  return withPublicApiTelemetry('/api/v1/rate/origin-lookup', request, () =>
    handleOriginLookupGet(request)
  );
}
