import { timingSafeEqual } from 'node:crypto';
import { NextRequest, NextResponse } from 'next/server';
import { createLogger, serializeError } from '@/lib/logger';
import { isRateDataUnavailableError } from '@/lib/isr-guards';
import {
  computeSha256Hex,
  normalizeHex32,
  parseOriginEvidenceChainParam,
  parseOriginEvidenceUidParam,
  type DosChainId,
} from '@/lib/product-origin-attestation';
import {
  HAS_CONTROL_CHAR_RE,
  HAS_LONE_SURROGATE_RE,
  UNSAFE_OBJECT_KEYS,
  hasUnsafeOwnKey,
  isPlainRecord,
  safeIsArray,
  sanitizeInlineText,
  sanitizeLoneSurrogates,
  setOwnProperty,
} from '@/lib/client-guards';
import { isOriginSchemaMissingError } from '@/lib/product-origin-profile';
import { getRateClient } from '@/lib/rate-api';
import {
  DATA_FRESHNESS_HEADER,
  DATA_FRESHNESS_UNKNOWN,
  resolveNewestFreshnessIso,
  withPublicApiTelemetry,
} from '@/server/rate/agent-telemetry';
import {
  PUBLIC_API_CORS_HEADERS,
  buildPublicPolicyRateLimitHeaders,
  buildRateLimitHeaders,
  extractClientRateLimitKey,
  inspectRateLimiter,
  type RateLimitCheckResult,
} from '@/server/rate/api-handler';

export const runtime = 'nodejs';

const log = createLogger('api.rate.origin-evidence');

const MAX_REQUEST_URL_LENGTH = 8_192;
const MAX_QUERY_PARAMS = 64;
const MAX_PROTO_DEPTH = 32;
const MAX_RAW_UID_LENGTH = 128;
const MAX_STATUS_STRING_LENGTH = 16;
const MAX_HEX32_STRING_LENGTH = 80;
const MAX_ERROR_CAUSE_DEPTH = 4;
const MAX_ERROR_CODE_LENGTH = 64;
const MAX_ERROR_NAME_LENGTH = 64;
const MAX_ERROR_MESSAGE_LENGTH = 1_024;

const INSPECT_ORIGIN_EVIDENCE_MAX_REQUESTS = 30;
const INSPECT_ORIGIN_EVIDENCE_WINDOW_SECONDS = 60;

const HTTP_ORIGIN_PREFIX_RE = /^https?:\/\//i;

const TRANSIENT_GATEWAY_HTTP_STATUSES = new Set<number>([502, 503, 504]);

const TRANSIENT_OUTAGE_ERROR_CODES = new Set<string>([
  'PGRST002',
  '57P01',
  '57P02',
  '57P03',
  '53300',
  '57014',
  '08001',
  '08006',
  'ECONNRESET',
  'ETIMEDOUT',
  'ENOTFOUND',
  'ECONNREFUSED',
  'ABORT_ERR',
  'UND_ERR_CONNECT_TIMEOUT',
  'UND_ERR_HEADERS_TIMEOUT',
  'UND_ERR_BODY_TIMEOUT',
  'UND_ERR_SOCKET',
]);

const TRANSIENT_ERROR_NAMES = new Set<string>(['AbortError', 'TimeoutError']);

const TRANSIENT_NETWORK_MESSAGE_RE =
  /\b(?:AbortError|ECONNRESET|ETIMEDOUT|ENOTFOUND|ECONNREFUSED|fetch failed)\b/i;

const EVIDENCE_CORS_HEADERS: Record<string, string> = {
  ...PUBLIC_API_CORS_HEADERS,
  'Access-Control-Expose-Headers':
    'RateLimit-Limit, RateLimit-Remaining, RateLimit-Reset, RateLimit-Policy, X-Rate-Data-Freshness, X-Content-SHA256',
};

const EVIDENCE_NOSNIFF_HEADERS: Record<string, string> = {
  ...EVIDENCE_CORS_HEADERS,
  ...buildPublicPolicyRateLimitHeaders(
    INSPECT_ORIGIN_EVIDENCE_MAX_REQUESTS,
    INSPECT_ORIGIN_EVIDENCE_WINDOW_SECONDS
  ),
  'X-Content-Type-Options': 'nosniff',
};

const PUBLIC_API_ERROR_HEADERS: Record<string, string> = {
  ...EVIDENCE_CORS_HEADERS,
  'Cache-Control': 'no-store',
  'X-Content-Type-Options': 'nosniff',
  [DATA_FRESHNESS_HEADER]: DATA_FRESHNESS_UNKNOWN,
};

const NOT_FOUND_CACHE_CONTROL =
  'public, s-maxage=60, stale-while-revalidate=120';
const IMMUTABLE_CACHE_CONTROL = 'public, max-age=31536000, immutable';
const utf8Encoder = new TextEncoder();

interface OriginEvidenceRouteContext {
  params: Promise<{ uid: string }>;
}

type SearchParamsResult =
  | { readonly kind: 'ok'; readonly params: URLSearchParams }
  | { readonly kind: 'invalid_url' };

function isUnsafeKey(key: string): boolean {
  return UNSAFE_OBJECT_KEYS.has(key.toLowerCase());
}

function tryCheckRateDataUnavailableError(
  error: unknown
): { readonly ok: true; readonly matched: boolean } | { readonly ok: false } {
  try {
    return { ok: true, matched: isRateDataUnavailableError(error) === true };
  } catch {
    return { ok: false };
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

function buildNullProtoErrorBody(
  error: string,
  code?: string
): Record<string, unknown> {
  const body = Object.create(null) as Record<string, unknown>;
  setOwnProperty(body, 'ok', false);
  if (code !== undefined) {
    setOwnProperty(body, 'code', sanitizeLoneSurrogates(code));
  }
  setOwnProperty(body, 'error', sanitizeLoneSurrogates(error));
  return body;
}

function buildNullProtoResponseInit(
  status: number,
  headers: Record<string, string>
): ResponseInit {
  const init = Object.create(null) as Record<string, unknown>;
  setOwnProperty(init, 'status', status);
  setOwnProperty(init, 'headers', headers);
  return init as ResponseInit;
}

function buildErrorHeaders(
  rateLimitCheck: RateLimitCheckResult | null
): Record<string, string> {
  return {
    ...PUBLIC_API_ERROR_HEADERS,
    ...(rateLimitCheck
      ? {
          ...buildPublicPolicyRateLimitHeaders(
            rateLimitCheck.limit,
            INSPECT_ORIGIN_EVIDENCE_WINDOW_SECONDS
          ),
          ...buildRateLimitHeaders(rateLimitCheck),
        }
      : buildPublicPolicyRateLimitHeaders(
          INSPECT_ORIGIN_EVIDENCE_MAX_REQUESTS,
          INSPECT_ORIGIN_EVIDENCE_WINDOW_SECONDS
        )),
  };
}

function buildNullProtoRateLimitResponse(
  message: string,
  retryAfterSeconds = INSPECT_ORIGIN_EVIDENCE_WINDOW_SECONDS,
  rateLimit?: {
    readonly limit?: number;
    readonly resetSeconds?: number;
  }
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
      : INSPECT_ORIGIN_EVIDENCE_WINDOW_SECONDS;
  const effectiveResetSeconds =
    typeof rateLimit?.resetSeconds === 'number' &&
    Number.isFinite(rateLimit.resetSeconds) &&
    rateLimit.resetSeconds >= 1
      ? Math.min(86_400, Math.trunc(rateLimit.resetSeconds))
      : safeRetryAfterSeconds;
  const effectiveLimit =
    typeof rateLimit?.limit === 'number' && Number.isFinite(rateLimit.limit)
      ? rateLimit.limit
      : INSPECT_ORIGIN_EVIDENCE_MAX_REQUESTS;
  const rlHeaders = buildRateLimitHeaders({
    limit: effectiveLimit,
    remaining: 0,
    resetSeconds: effectiveResetSeconds,
  });
  const rlPolicyHeaders = buildPublicPolicyRateLimitHeaders(
    effectiveLimit,
    INSPECT_ORIGIN_EVIDENCE_WINDOW_SECONDS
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
    buildNullProtoResponseInit(429, headers)
  );
}

function inspectRateLimitNullProtoResponse(
  rateLimit?: RateLimitCheckResult
): NextResponse {
  return buildNullProtoRateLimitResponse(
    'Rate limit exceeded. Maximum 30 inspections per minute.',
    INSPECT_ORIGIN_EVIDENCE_WINDOW_SECONDS,
    {
      limit: rateLimit?.limit ?? INSPECT_ORIGIN_EVIDENCE_MAX_REQUESTS,
      resetSeconds:
        rateLimit?.resetSeconds ?? INSPECT_ORIGIN_EVIDENCE_WINDOW_SECONDS,
    }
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
      totalChars += rawKey.length + rawVal.length + 2;
      if (totalChars > MAX_REQUEST_URL_LENGTH) {
        return { kind: 'invalid_url' };
      }
      if (
        HAS_CONTROL_CHAR_RE.test(rawKey) ||
        HAS_CONTROL_CHAR_RE.test(rawVal) ||
        HAS_LONE_SURROGATE_RE.test(rawKey) ||
        HAS_LONE_SURROGATE_RE.test(rawVal)
      ) {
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

function isSafeEvidencePlainRecord(
  value: unknown
): value is Record<string, unknown> {
  return isPlainRecord(value) && !hasUnsafeOwnKey(value, UNSAFE_OBJECT_KEYS);
}

function tryReadEvidenceOwnProp(
  obj: unknown,
  key: string
):
  | { readonly ok: true; readonly present: boolean; readonly value: unknown }
  | { readonly ok: false } {
  if (
    !obj ||
    typeof obj !== 'object' ||
    safeIsArray(obj) ||
    typeof key !== 'string' ||
    UNSAFE_OBJECT_KEYS.has(key.toLowerCase())
  ) {
    return { ok: false };
  }
  try {
    const present = Object.hasOwn(obj, key);
    return {
      ok: true,
      present,
      value: present ? (obj as Record<string, unknown>)[key] : undefined,
    };
  } catch {
    return { ok: false };
  }
}

async function resolveUidParam(
  context: OriginEvidenceRouteContext | undefined | null
): Promise<string> {
  try {
    if (!isSafeEvidencePlainRecord(context)) {
      return '';
    }
    const paramsProp = tryReadEvidenceOwnProp(context, 'params');
    if (
      !paramsProp.ok ||
      !paramsProp.present ||
      paramsProp.value === null ||
      paramsProp.value === undefined
    ) {
      return '';
    }
    const rawParams = paramsProp.value;
    let resolved: unknown;
    if (
      rawParams !== null &&
      typeof rawParams === 'object' &&
      hasNonObjectProtoProp(rawParams, 'then')
    ) {
      resolved = await (rawParams as PromiseLike<unknown>);
    } else {
      resolved = rawParams;
    }
    if (!isSafeEvidencePlainRecord(resolved)) {
      return '';
    }
    const uidProp = tryReadEvidenceOwnProp(resolved, 'uid');
    if (!uidProp.ok || !uidProp.present || typeof uidProp.value !== 'string') {
      return '';
    }
    const rawUid = uidProp.value;
    if (
      rawUid.length === 0 ||
      rawUid.length > MAX_RAW_UID_LENGTH ||
      isUnsafeKey(rawUid) ||
      HAS_CONTROL_CHAR_RE.test(rawUid) ||
      HAS_LONE_SURROGATE_RE.test(rawUid)
    ) {
      return '';
    }
    return rawUid;
  } catch {
    return '';
  }
}

function resolveChainParam(sp: URLSearchParams): DosChainId | null {
  try {
    const values = URLSearchParams.prototype.getAll.call(sp, 'chain');
    if (values.length === 0) {
      return parseOriginEvidenceChainParam(null);
    }
    if (values.length > 1) {
      return null;
    }
    const rawChain = values[0];
    if (typeof rawChain !== 'string') {
      return null;
    }
    return parseOriginEvidenceChainParam(sanitizeLoneSurrogates(rawChain));
  } catch {
    return null;
  }
}

function hashesMatchConstantTime(
  actualHex: string,
  expectedHex: string
): boolean {
  const a = Buffer.from(actualHex, 'ascii');
  const b = Buffer.from(expectedHex, 'ascii');
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

type ParsedEvidenceHttpStatus =
  | { readonly ok: true; readonly status: number | undefined }
  | { readonly ok: false };

function parseEvidenceQueryHttpStatus(
  raw: unknown,
  hasExplicitError = false
): ParsedEvidenceHttpStatus {
  if (raw === undefined) {
    return { ok: true, status: undefined };
  }
  if (typeof raw === 'number') {
    if (Object.is(raw, -0)) {
      return { ok: false };
    }
    if (raw === 0) {
      return hasExplicitError ? { ok: true, status: 0 } : { ok: false };
    }
    if (!Number.isInteger(raw) || raw < 100 || raw >= 600) {
      return { ok: false };
    }
    return { ok: true, status: raw };
  }
  if (typeof raw === 'string') {
    if (
      raw.length === 0 ||
      raw.length > MAX_STATUS_STRING_LENGTH ||
      HAS_CONTROL_CHAR_RE.test(raw) ||
      HAS_LONE_SURROGATE_RE.test(raw)
    ) {
      return { ok: false };
    }
    if (hasExplicitError && /^ *0 *$/.test(raw)) {
      return { ok: true, status: 0 };
    }
    if (/^ *[1-5]\d{2} *$/.test(raw)) {
      return { ok: true, status: Number(raw.trim()) };
    }
    return { ok: false };
  }
  return { ok: false };
}

function tryReadEvidenceErrorProp(
  obj: unknown,
  key: string
):
  | { readonly ok: true; readonly present: boolean; readonly value: unknown }
  | { readonly ok: false } {
  const own = tryReadEvidenceOwnProp(obj, key);
  if (!own.ok) {
    return { ok: false };
  }
  if (own.present) {
    return own;
  }
  try {
    const target = obj as object;
    if (!hasNonObjectProtoProp(target, key)) {
      return { ok: true, present: false, value: undefined };
    }
    return {
      ok: true,
      present: true,
      value: (target as Record<string, unknown>)[key],
    };
  } catch {
    return { ok: false };
  }
}

function isUnconfiguredSupabaseMessage(boundedLower: string): boolean {
  return (
    boundedLower.includes('supabase') && boundedLower.includes('not configured')
  );
}

function isReadableEvidenceErrorObject(value: object): boolean {
  if (isPlainRecord(value)) {
    return true;
  }
  try {
    if (value instanceof Error) {
      return true;
    }
    if (typeof DOMException === 'function' && value instanceof DOMException) {
      return true;
    }
    const tag = Object.prototype.toString.call(value);
    return tag === '[object Error]' || tag === '[object DOMException]';
  } catch {
    return false;
  }
}

function inspectEvidenceErrorObject(root: object):
  | {
      readonly ok: true;
      readonly isTransientOutage: boolean;
      readonly hasNonTransientCode: boolean;
      readonly hasReadableSignal: boolean;
    }
  | { readonly ok: false } {
  const visited = new Set<object>();
  let cur: object | null = root;
  let depth = 0;
  let isTransientOutage = false;
  let hasNonTransientCode = false;
  let hasReadableSignal = false;

  while (cur !== null && depth < MAX_ERROR_CAUSE_DEPTH) {
    if (visited.has(cur)) {
      break;
    }
    visited.add(cur);

    const guardCheck = tryCheckRateDataUnavailableError(cur);
    if (!guardCheck.ok) {
      return { ok: false };
    }
    if (!isReadableEvidenceErrorObject(cur)) {
      return { ok: false };
    }
    if (hasUnsafeOwnKey(cur, UNSAFE_OBJECT_KEYS)) {
      return { ok: false };
    }

    const nameProp = tryReadEvidenceErrorProp(cur, 'name');
    const codeProp = tryReadEvidenceErrorProp(cur, 'code');
    const messageProp = tryReadEvidenceErrorProp(cur, 'message');
    const detailsProp = tryReadEvidenceErrorProp(cur, 'details');
    const causeProp = tryReadEvidenceErrorProp(cur, 'cause');
    if (
      !nameProp.ok ||
      !codeProp.ok ||
      !messageProp.ok ||
      !detailsProp.ok ||
      !causeProp.ok
    ) {
      return { ok: false };
    }

    let normalizedCode = '';
    let hasOversizedCode = false;
    if (typeof codeProp.value === 'string') {
      if (codeProp.value.length <= MAX_ERROR_CODE_LENGTH) {
        normalizedCode = codeProp.value.trim().toUpperCase();
      } else {
        hasOversizedCode = true;
      }
    }

    const nodeHasNonTransientCode =
      hasOversizedCode ||
      (normalizedCode.length > 0 &&
        !TRANSIENT_OUTAGE_ERROR_CODES.has(normalizedCode));

    if (depth === 0) {
      hasNonTransientCode = nodeHasNonTransientCode;
    }

    const normalizedName =
      typeof nameProp.value === 'string' &&
      nameProp.value.length <= MAX_ERROR_NAME_LENGTH
        ? nameProp.value.trim()
        : '';
    const boundedMessage =
      typeof messageProp.value === 'string'
        ? messageProp.value.slice(0, MAX_ERROR_MESSAGE_LENGTH)
        : '';
    const boundedDetails =
      typeof detailsProp.value === 'string'
        ? detailsProp.value.slice(0, MAX_ERROR_MESSAGE_LENGTH)
        : '';

    if (
      depth === 0 &&
      (normalizedName.length > 0 ||
        boundedMessage.trim().length > 0 ||
        boundedDetails.trim().length > 0)
    ) {
      hasReadableSignal = true;
    }

    if (
      guardCheck.matched ||
      (normalizedName.length > 0 &&
        TRANSIENT_ERROR_NAMES.has(normalizedName)) ||
      (normalizedCode.length > 0 &&
        TRANSIENT_OUTAGE_ERROR_CODES.has(normalizedCode)) ||
      (!nodeHasNonTransientCode &&
        ((boundedMessage.length > 0 &&
          (TRANSIENT_NETWORK_MESSAGE_RE.test(boundedMessage) ||
            isUnconfiguredSupabaseMessage(boundedMessage.toLowerCase()))) ||
          (boundedDetails.length > 0 &&
            TRANSIENT_NETWORK_MESSAGE_RE.test(boundedDetails))))
    ) {
      isTransientOutage = true;
    }

    // Always continue validating cause objects up to MAX_ERROR_CAUSE_DEPTH
    // so a hostile cause (revoked Proxy, throwing getter, own __proto__)
    // cannot hide behind a root match.
    if (causeProp.present && causeProp.value !== undefined) {
      if (causeProp.value === null) {
        break;
      }
      if (typeof causeProp.value === 'function') {
        return { ok: false };
      }
      if (typeof causeProp.value === 'object') {
        if (safeIsArray(causeProp.value)) {
          return { ok: false };
        }
        cur = causeProp.value;
        depth += 1;
        continue;
      }
    }
    break;
  }

  return {
    ok: true,
    isTransientOutage,
    hasNonTransientCode,
    hasReadableSignal,
  };
}

function isPostgrestOrNetworkUnavailable(
  error: unknown,
  status?: number
): boolean {
  // Only omitted status, network-failure status 0, or HTTP 5xx envelopes may
  // classify as 503 SERVICE_UNAVAILABLE; contradictory 1xx/2xx/3xx/4xx
  // envelopes always fail closed to 500 (or 404 for genuine missing schema).
  if (status !== undefined && status !== 0 && status < 500) {
    return false;
  }

  const hasExplicitError = error !== null && error !== undefined;
  if (!hasExplicitError) {
    return status !== undefined && TRANSIENT_GATEWAY_HTTP_STATUSES.has(status);
  }

  let inspected:
    | {
        readonly ok: true;
        readonly isTransientOutage: boolean;
        readonly hasNonTransientCode: boolean;
        readonly hasReadableSignal: boolean;
      }
    | { readonly ok: false }
    | null = null;

  if (typeof error === 'object') {
    if (safeIsArray(error)) {
      return false;
    }
    inspected = inspectEvidenceErrorObject(error);
    if (!inspected.ok) {
      return false;
    }
  } else if (typeof error === 'string') {
    const guardCheck = tryCheckRateDataUnavailableError(error);
    if (!guardCheck.ok) {
      return false;
    }
    if (error.trim().length === 0) {
      return false;
    }
  } else {
    // Reject functions (including revoked function Proxies), booleans,
    // numbers, bigints, and symbols fail-closed as 500.
    return false;
  }

  if (status !== undefined && TRANSIENT_GATEWAY_HTTP_STATUSES.has(status)) {
    return true;
  }

  if (status === 0) {
    return (
      inspected !== null &&
      (inspected.isTransientOutage ||
        (!inspected.hasNonTransientCode && inspected.hasReadableSignal))
    );
  }

  return inspected !== null && inspected.isTransientOutage;
}

function safeLogError(message: string, meta: Record<string, unknown>): void {
  try {
    log.error(message, meta);
  } catch {
    // Never let logging or error serialization failures mask an HTTP response.
  }
}

function isEvidenceErrorlessFailureStatus(status: number | undefined): boolean {
  return (
    status !== undefined &&
    (status < 200 || status === 204 || status === 205 || status >= 300)
  );
}

function formatLoggedStatus(
  rawStatus: unknown,
  parsedStatus: ParsedEvidenceHttpStatus
): number | string {
  if (parsedStatus.ok && parsedStatus.status !== undefined) {
    return parsedStatus.status;
  }
  if (typeof rawStatus === 'number') {
    if (Object.is(rawStatus, -0)) return 0;
    return Number.isFinite(rawStatus) ? rawStatus : String(rawStatus);
  }
  if (typeof rawStatus === 'string') {
    return sanitizeInlineText(rawStatus, 32, true) || 'invalid_string';
  }
  return typeof rawStatus;
}

function normalizeStrictHex32(raw: unknown): string | null {
  if (
    typeof raw !== 'string' ||
    raw.length > MAX_HEX32_STRING_LENGTH ||
    HAS_CONTROL_CHAR_RE.test(raw) ||
    HAS_LONE_SURROGATE_RE.test(raw)
  ) {
    return null;
  }
  return normalizeHex32(raw);
}

function buildInternalErrorResponse(
  rateLimitCheck: RateLimitCheckResult | null
): NextResponse {
  return NextResponse.json(
    buildNullProtoErrorBody('Failed to load attestation evidence'),
    buildNullProtoResponseInit(500, buildErrorHeaders(rateLimitCheck))
  );
}

function buildServiceUnavailableResponse(
  rateLimitCheck: RateLimitCheckResult | null
): NextResponse {
  return NextResponse.json(
    buildNullProtoErrorBody(
      'Attestation evidence is temporarily unavailable',
      'SERVICE_UNAVAILABLE'
    ),
    buildNullProtoResponseInit(503, buildErrorHeaders(rateLimitCheck))
  );
}

function buildIntegrityMismatchResponse(
  rateLimitCheck: RateLimitCheckResult
): NextResponse {
  return NextResponse.json(
    buildNullProtoErrorBody(
      'Stored attestation evidence failed integrity verification.',
      'EVIDENCE_INTEGRITY_MISMATCH'
    ),
    buildNullProtoResponseInit(500, buildErrorHeaders(rateLimitCheck))
  );
}

function buildNotFoundResponse(rateLimitLimit: number): NextResponse {
  return NextResponse.json(
    buildNullProtoErrorBody(
      'Attestation evidence not found.',
      'EVIDENCE_NOT_FOUND'
    ),
    buildNullProtoResponseInit(404, {
      ...EVIDENCE_CORS_HEADERS,
      ...buildPublicPolicyRateLimitHeaders(
        rateLimitLimit,
        INSPECT_ORIGIN_EVIDENCE_WINDOW_SECONDS
      ),
      'Cache-Control': NOT_FOUND_CACHE_CONTROL,
      'X-Content-Type-Options': 'nosniff',
      [DATA_FRESHNESS_HEADER]: DATA_FRESHNESS_UNKNOWN,
    })
  );
}

export async function OPTIONS() {
  const response = new NextResponse(
    null,
    buildNullProtoResponseInit(204, {
      ...EVIDENCE_NOSNIFF_HEADERS,
      [DATA_FRESHNESS_HEADER]: DATA_FRESHNESS_UNKNOWN,
    })
  );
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
 * GET /api/v1/rate/origin-evidence/[uid]?chain=mainnet|testnet|7979|3939
 *
 * Serves the immutable RFC 8785 (JCS) canonical evidence UTF-8 bytes for a
 * DOS Chain EAS product origin attestation (DOS/Rate#4358, DOS/Rate#4366).
 * - Validates bounded URL and query constraints (<= 8,192 chars, <= 64 params)
 *   before charging the per-client rate limiter.
 * - Accepts `0x<64-hex>` or `0x<64-hex>.json` UID parameter; returns 400 on
 *   invalid format.
 * - Accepts optional `?chain=mainnet|testnet` (or `7979`/`3939`) query
 *   parameter, defaulting to DOS Chain Mainnet (`7979`) and returning 400
 *   (`INVALID_CHAIN_PARAM`) on invalid or duplicate values.
 * - Reads `canonical_jcs_bytes` from `rate.product_attestations` filtered by
 *   `(chain_id, attestation_uid)` via the read-only anon client; gracefully
 *   returns 404 with short CDN cache if the table has not yet rolled out or
 *   no row exists.
 * - Fail-closed integrity verification: recomputes SHA-256 over the exact raw
 *   UTF-8 bytes and verifies it matches `evidence_bundle_hash` (returns 500 on
 *   any mismatch or corruption).
 * - Returns raw bytes verbatim without re-serialization, along with immutable
 *   CDN caching and `X-Content-SHA256`.
 * - Pins `X-Rate-Data-Freshness` strictly to `created_at` (falling back to
 *   `unknown` when absent or invalid) so cached immutable responses do not
 *   expose mutated `updated_at` timestamps. Live revocation status is queried
 *   via `/api/v1/rate/origin-lookup`, not this immutable JCS bytes bundle.
 */
async function handleOriginEvidenceGet(
  request: NextRequest | Request,
  context: OriginEvidenceRouteContext
) {
  let rateLimitCheck: RateLimitCheckResult | null = null;
  let reachedUpstream = false;
  try {
    const headers = safeRequestHeaders(request);
    const searchParamsResult = safeGetSearchParams(request);
    if (searchParamsResult.kind === 'invalid_url') {
      return NextResponse.json(
        buildNullProtoErrorBody('Invalid request query', 'INVALID_QUERY'),
        buildNullProtoResponseInit(400, buildErrorHeaders(null))
      );
    }

    rateLimitCheck = inspectRateLimiter.check(
      extractClientRateLimitKey(headers)
    );
    if (!rateLimitCheck.allowed) {
      return inspectRateLimitNullProtoResponse(rateLimitCheck);
    }

    const rawUid = await resolveUidParam(context);
    const normalizedUid = parseOriginEvidenceUidParam(rawUid);
    if (!normalizedUid) {
      return NextResponse.json(
        buildNullProtoErrorBody(
          'Invalid attestation UID. Expected a 32-byte 0x-prefixed hex UID with optional .json suffix.',
          'INVALID_ATTESTATION_UID'
        ),
        buildNullProtoResponseInit(400, buildErrorHeaders(rateLimitCheck))
      );
    }

    const chainId = resolveChainParam(searchParamsResult.params);
    if (chainId === null) {
      return NextResponse.json(
        buildNullProtoErrorBody(
          'Invalid chain parameter. Expected mainnet, testnet, 7979, or 3939.',
          'INVALID_CHAIN_PARAM'
        ),
        buildNullProtoResponseInit(400, buildErrorHeaders(rateLimitCheck))
      );
    }

    reachedUpstream = true;
    const client = getRateClient();
    const rawRes: unknown = await client
      .from('product_attestations')
      .select(
        'attestation_uid, evidence_bundle_hash, canonical_jcs_bytes, created_at'
      )
      .eq('chain_id', chainId)
      .eq('attestation_uid', normalizedUid)
      .maybeSingle();
    reachedUpstream = false;

    if (!isSafeEvidencePlainRecord(rawRes)) {
      log.error('origin-evidence query returned malformed response envelope', {
        chainId,
        attestationUid: normalizedUid,
      });
      return buildInternalErrorResponse(rateLimitCheck);
    }

    const statusProp = tryReadEvidenceOwnProp(rawRes, 'status');
    const errorProp = tryReadEvidenceOwnProp(rawRes, 'error');
    const dataProp = tryReadEvidenceOwnProp(rawRes, 'data');

    if (
      !statusProp.ok ||
      !errorProp.ok ||
      !dataProp.ok ||
      (!dataProp.present && !errorProp.present)
    ) {
      log.error('origin-evidence query returned malformed response envelope', {
        chainId,
        attestationUid: normalizedUid,
      });
      return buildInternalErrorResponse(rateLimitCheck);
    }

    const error = errorProp.present ? errorProp.value : undefined;
    const hasExplicitError = error !== null && error !== undefined;
    const rawStatus = statusProp.present ? statusProp.value : undefined;
    const parsedStatus = parseEvidenceQueryHttpStatus(
      rawStatus,
      hasExplicitError
    );

    if (
      !parsedStatus.ok ||
      (parsedStatus.status !== undefined && parsedStatus.status >= 500)
    ) {
      const loggedStatus = formatLoggedStatus(rawStatus, parsedStatus);
      const isOutage =
        parsedStatus.ok &&
        isPostgrestOrNetworkUnavailable(error, parsedStatus.status);
      safeLogError(
        isOutage
          ? 'origin-evidence query unavailable'
          : 'origin-evidence query failed with invalid or HTTP 5xx status',
        {
          chainId,
          attestationUid: normalizedUid,
          status: loggedStatus,
          ...(hasExplicitError ? { error: serializeError(error) } : {}),
        }
      );
      if (isOutage) {
        return buildServiceUnavailableResponse(rateLimitCheck);
      }
      return buildInternalErrorResponse(rateLimitCheck);
    }

    const status = parsedStatus.status;

    if (hasExplicitError) {
      if (isPostgrestOrNetworkUnavailable(error, status)) {
        safeLogError('origin-evidence query unavailable', {
          chainId,
          attestationUid: normalizedUid,
          status,
          error: serializeError(error),
        });
        return buildServiceUnavailableResponse(rateLimitCheck);
      }
      if (status !== 0 && isOriginSchemaMissingError(error, status)) {
        return buildNotFoundResponse(rateLimitCheck.limit);
      }
      safeLogError('origin-evidence query failed', {
        chainId,
        attestationUid: normalizedUid,
        status,
        error: serializeError(error),
      });
      return buildInternalErrorResponse(rateLimitCheck);
    }

    if (isEvidenceErrorlessFailureStatus(status)) {
      log.error(
        'origin-evidence query returned error-less failure HTTP status',
        {
          chainId,
          attestationUid: normalizedUid,
          status,
        }
      );
      return buildInternalErrorResponse(rateLimitCheck);
    }

    if (!dataProp.present || dataProp.value === undefined) {
      log.error(
        'origin-evidence query envelope missing or undefined data property',
        {
          chainId,
          attestationUid: normalizedUid,
          status,
        }
      );
      return buildInternalErrorResponse(rateLimitCheck);
    }

    const data = dataProp.value;
    if (data === null) {
      return buildNotFoundResponse(rateLimitCheck.limit);
    }

    if (!isSafeEvidencePlainRecord(data)) {
      log.error('origin-evidence query returned malformed data payload', {
        chainId,
        attestationUid: normalizedUid,
        status,
      });
      return buildInternalErrorResponse(rateLimitCheck);
    }

    const uidProp = tryReadEvidenceOwnProp(data, 'attestation_uid');
    const hashProp = tryReadEvidenceOwnProp(data, 'evidence_bundle_hash');
    const bytesProp = tryReadEvidenceOwnProp(data, 'canonical_jcs_bytes');
    if (!uidProp.ok || !hashProp.ok || !bytesProp.ok) {
      log.error('origin-evidence row properties unreadable', {
        chainId,
        attestationUid: normalizedUid,
      });
      return buildInternalErrorResponse(rateLimitCheck);
    }

    const rowUid = uidProp.present ? normalizeStrictHex32(uidProp.value) : null;
    if (!rowUid || !hashesMatchConstantTime(rowUid, normalizedUid)) {
      log.error('origin-evidence row attestation_uid missing or mismatched', {
        chainId,
        attestationUid: normalizedUid,
        rowUid: rowUid ?? 'invalid',
      });
      return buildIntegrityMismatchResponse(rateLimitCheck);
    }

    const expectedHash = hashProp.present
      ? normalizeStrictHex32(hashProp.value)
      : null;
    const rawCanonicalJcs =
      bytesProp.present && typeof bytesProp.value === 'string'
        ? bytesProp.value
        : '';

    if (
      !expectedHash ||
      rawCanonicalJcs.length === 0 ||
      HAS_LONE_SURROGATE_RE.test(rawCanonicalJcs)
    ) {
      log.error(
        'origin-evidence row missing canonical bytes, hash, or contains invalid UTF-16 surrogates',
        {
          chainId,
          attestationUid: normalizedUid,
        }
      );
      return buildIntegrityMismatchResponse(rateLimitCheck);
    }

    const rawBytes = utf8Encoder.encode(rawCanonicalJcs);
    const actualHash = computeSha256Hex(rawBytes);

    if (!hashesMatchConstantTime(actualHash, expectedHash)) {
      log.error('origin-evidence SHA-256 integrity mismatch', {
        chainId,
        attestationUid: normalizedUid,
        expectedHash,
        actualHash,
      });
      return buildIntegrityMismatchResponse(rateLimitCheck);
    }

    // Pin freshness strictly to created_at; live revocation status is queried
    // via /api/v1/rate/origin-lookup, not this immutable JCS bytes bundle.
    const createdAtProp = tryReadEvidenceOwnProp(data, 'created_at');
    const freshness =
      createdAtProp.ok && createdAtProp.present
        ? resolveNewestFreshnessIso([createdAtProp.value])
        : DATA_FRESHNESS_UNKNOWN;

    return new NextResponse(
      rawBytes,
      buildNullProtoResponseInit(200, {
        ...EVIDENCE_CORS_HEADERS,
        ...buildPublicPolicyRateLimitHeaders(
          rateLimitCheck.limit,
          INSPECT_ORIGIN_EVIDENCE_WINDOW_SECONDS
        ),
        'Content-Type': 'application/json; charset=utf-8',
        'Cache-Control': IMMUTABLE_CACHE_CONTROL,
        'X-Content-SHA256': actualHash,
        'X-Content-Type-Options': 'nosniff',
        [DATA_FRESHNESS_HEADER]: freshness,
      })
    );
  } catch (error) {
    const isOutage = reachedUpstream && isPostgrestOrNetworkUnavailable(error);
    try {
      log.error(
        isOutage
          ? 'origin-evidence unavailable'
          : 'origin-evidence unexpected error',
        {
          error: serializeError(error),
        }
      );
    } catch {
      // Never let logging failures mask the HTTP error response.
    }
    if (isOutage) {
      return buildServiceUnavailableResponse(rateLimitCheck);
    }
    return buildInternalErrorResponse(rateLimitCheck);
  }
}

export async function GET(
  request: NextRequest | Request,
  context: OriginEvidenceRouteContext
) {
  return withPublicApiTelemetry(
    '/api/v1/rate/origin-evidence/[uid]',
    request,
    () => handleOriginEvidenceGet(request, context)
  );
}
