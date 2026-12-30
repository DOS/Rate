import { NextRequest, NextResponse } from 'next/server';
import {
  HAS_CONTROL_CHAR_RE,
  HAS_LONE_SURROGATE_RE,
  UNSAFE_OBJECT_KEYS,
  isPlainRecord,
  normalizeZero,
  safeIsArray,
  sanitizeInlineText,
  setSafeOwnProperty,
} from '@/lib/client-guards';
import { createLogger, serializeError } from '@/lib/logger';
import {
  DATA_FRESHNESS_HEADER,
  DATA_FRESHNESS_UNKNOWN,
  safeExtractCreatedRecordsFreshness,
  withPublicApiTelemetry,
} from '@/server/rate/agent-telemetry';
import {
  PUBLIC_API_CORS_HEADERS,
  buildPublicPolicyRateLimitHeaders,
  buildRateLimitHeaders,
  jsonApiError,
  payloadTooLargeResponse,
  rateLimitExceededResponse,
  readBoundedJsonBody,
} from '@/server/rate/api-handler';
import type { AuthenticatedRateRequest } from '@/server/rate/request-auth';
import {
  REVIEW_REQUEST_CREATE_RATE_LIMIT,
  REVIEW_REQUEST_CREATE_WINDOW_SECONDS,
  REVIEW_REQUEST_SORTS,
  authenticateReviewRequestUser,
  checkReviewRequestCreateRateLimit,
  createReviewRequest,
  listReviewRequests,
  normalizeRequestSort,
  type ReviewRequestSort,
} from '@/server/rate/review-requests';

const log = createLogger('api.requests');

const MAX_CREATE_BODY_BYTES = 16_384;
const MAX_REQUEST_URL_CHARS = 8_192;
const MAX_SORT_PARAM_LENGTH = 32;
const MAX_LIMIT_PARAM_LENGTH = 16;
const MIN_GET_LIMIT = 1;
const MAX_GET_LIMIT = 50;
const MAX_USER_ID_LENGTH = 128;
const MAX_EMAIL_LENGTH = 320;
const MAX_ENTITY_ID_LENGTH = 128;
const MAX_HEADER_NAME_LENGTH = 128;
const MAX_COPIED_HEADER_VALUE_LENGTH = 512;
const MAX_ERROR_MESSAGE_LENGTH = 240;
const MAX_JSON_INSPECT_DEPTH = 8;
const MAX_JSON_ARRAY_ITEMS = 500;
const MIN_RETRY_AFTER_SECONDS = 1;
const MAX_RETRY_AFTER_SECONDS = 86_400;
const DEFAULT_PUBLIC_GET_RATE_LIMIT = 120;
const DEFAULT_PUBLIC_GET_WINDOW_SECONDS = 60;

const UNSIGNED_DIGITS_RE = /^\d+$/;
const HTTP_HEADER_NAME_RE = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;
const PRINTABLE_ASCII_HEADER_VALUE_RE = /^[\x20-\x7E]+$/;
const SAFE_ERROR_CODE_RE = /^[A-Za-z0-9_]{1,64}$/;
const RATE_LIMIT_POLICY_VALUE_RE = /^\d{1,6};w=\d{1,5}$/;

const VALID_REQUEST_SORTS: ReadonlySet<string> = new Set(REVIEW_REQUEST_SORTS);

const DEFAULT_ALLOW_HEADERS =
  'Content-Type, Authorization, X-Rate-Extension-Version';
const REQUESTS_ALLOW_METHODS = 'GET, POST, OPTIONS';
const EXPOSED_PUBLIC_HEADERS =
  'RateLimit-Limit, RateLimit-Remaining, RateLimit-Reset, RateLimit-Policy, Retry-After, X-Rate-Data-Freshness';
const EXPOSED_POST_HEADERS =
  'RateLimit-Limit, RateLimit-Remaining, RateLimit-Reset, RateLimit-Policy, Retry-After';
const GET_PUBLIC_CACHE_CONTROL =
  'public, s-maxage=30, stale-while-revalidate=60';

const FORBIDDEN_OVERRIDE_HEADERS: ReadonlySet<string> = new Set([
  'cache-control',
  'vary',
  'x-content-type-options',
  'content-type',
  'content-length',
  'transfer-encoding',
  'set-cookie',
  'location',
]);

const BASE_CORS_SKIP_HEADERS: ReadonlySet<string> = new Set([
  ...FORBIDDEN_OVERRIDE_HEADERS,
  'access-control-allow-origin',
  'access-control-allow-credentials',
  'access-control-allow-methods',
  'access-control-expose-headers',
  'ratelimit-limit',
  'ratelimit-remaining',
  'ratelimit-reset',
  'ratelimit-policy',
]);

const PUBLIC_CORS_SKIP_HEADERS: ReadonlySet<string> = new Set([
  ...FORBIDDEN_OVERRIDE_HEADERS,
  'access-control-allow-origin',
  'access-control-allow-credentials',
  'access-control-allow-methods',
  'access-control-expose-headers',
]);

const RATE_LIMIT_MERGE_SKIP_HEADERS: ReadonlySet<string> = new Set([
  ...FORBIDDEN_OVERRIDE_HEADERS,
  'access-control-allow-origin',
  'access-control-allow-credentials',
  'access-control-allow-methods',
  'access-control-allow-headers',
  'access-control-expose-headers',
]);

const FALLBACK_COPY_SKIP_HEADERS: ReadonlySet<string> = new Set([
  ...FORBIDDEN_OVERRIDE_HEADERS,
  'access-control-allow-origin',
  'access-control-allow-credentials',
  'access-control-allow-methods',
  'access-control-expose-headers',
]);

type SafePropRead =
  | { readonly ok: true; readonly present: false; readonly value: undefined }
  | { readonly ok: true; readonly present: true; readonly value: unknown }
  | { readonly ok: false };

interface NormalizedRateLimit {
  readonly allowed: boolean;
  readonly limit: number;
  readonly remaining: number;
  readonly resetSeconds: number;
  readonly retryAfterSeconds: number;
}

type ValidatedAuthEnvelope =
  | {
      readonly kind: 'ok';
      readonly userId: string;
      readonly email: string | null;
      readonly user: AuthenticatedRateRequest['user'];
    }
  | { readonly kind: 'rejected'; readonly response: Response }
  | { readonly kind: 'malformed' };

type ValidatedParsedBodyEnvelope =
  | { readonly kind: 'too_large' }
  | { readonly kind: 'invalid_json' }
  | { readonly kind: 'ok'; readonly value: Record<string, unknown> }
  | { readonly kind: 'malformed' };

interface ValidatedListResult {
  readonly sort: ReviewRequestSort;
  readonly schemaReady: boolean;
  readonly degraded: boolean;
  readonly primaryReadFailed: boolean;
  readonly totalOpenCount: number;
  readonly requests: readonly unknown[];
  readonly topRespondents: readonly unknown[];
  readonly canCache: boolean;
}

type ValidatedCreateResult =
  | {
      readonly ok: true;
      readonly request: Record<string, unknown>;
      readonly watching: boolean;
    }
  | {
      readonly ok: false;
      readonly status: number;
      readonly code: string;
      readonly error: string;
    };

function safeLogError(
  message: string,
  meta?: Record<string, unknown>,
  rawError?: unknown
): void {
  try {
    const payload =
      rawError !== undefined
        ? { ...meta, error: serializeError(rawError) }
        : meta;
    log.error(message, payload);
  } catch {
    // Never let logger or serializer failures mask HTTP error responses.
  }
}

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
  return isPlainRecord(value) && !safeHasUnsafeOwnKey(value);
}

function safeOwnProp(
  record: Record<string, unknown>,
  key: string
): SafePropRead {
  if (UNSAFE_OBJECT_KEYS.has(key.toLowerCase())) {
    return { ok: false };
  }
  try {
    if (!Object.hasOwn(record, key)) {
      return { ok: true, present: false, value: undefined };
    }
    const desc = Object.getOwnPropertyDescriptor(record, key);
    if (!desc) {
      return { ok: false };
    }
    if (Object.hasOwn(desc, 'value')) {
      return { ok: true, present: true, value: desc.value };
    }
    if (Object.hasOwn(desc, 'get') && typeof desc.get === 'function') {
      return { ok: true, present: true, value: desc.get.call(record) };
    }
    // Reject write-only accessors (setter without getter).
    return { ok: false };
  } catch {
    return { ok: false };
  }
}

function safeIsResponse(value: unknown): value is Response {
  try {
    return value instanceof Response;
  } catch {
    return false;
  }
}

function clampErrorHttpStatus(raw: unknown, fallback = 500): number {
  if (
    typeof raw === 'number' &&
    !Object.is(raw, -0) &&
    Number.isSafeInteger(raw) &&
    raw >= 400 &&
    raw <= 599
  ) {
    return raw;
  }
  return fallback;
}

function safeReadHttpStatus(
  response: Response,
  minStatus: number,
  maxStatus: number
): number | null {
  try {
    const status = response.status;
    if (
      typeof status === 'number' &&
      !Object.is(status, -0) &&
      Number.isSafeInteger(status) &&
      status >= minStatus &&
      status <= maxStatus
    ) {
      return status;
    }
  } catch {
    // Treat throwing status getter as invalid.
  }
  return null;
}

function isSafeHeaderValue(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.length > 0 &&
    value.length <= MAX_COPIED_HEADER_VALUE_LENGTH &&
    !HAS_CONTROL_CHAR_RE.test(value) &&
    !HAS_LONE_SURROGATE_RE.test(value) &&
    PRINTABLE_ASCII_HEADER_VALUE_RE.test(value)
  );
}

function isValidRateLimitHeaderValue(lowerKey: string, value: string): boolean {
  if (lowerKey === 'ratelimit-limit') {
    if (!UNSIGNED_DIGITS_RE.test(value) || value.length > 6) return false;
    const parsed = Number(value);
    return Number.isSafeInteger(parsed) && parsed >= 1 && parsed <= 100_000;
  }
  if (lowerKey === 'ratelimit-remaining') {
    if (!UNSIGNED_DIGITS_RE.test(value) || value.length > 6) return false;
    const parsed = Number(value);
    return Number.isSafeInteger(parsed) && parsed >= 0 && parsed <= 100_000;
  }
  if (lowerKey === 'ratelimit-reset') {
    if (!UNSIGNED_DIGITS_RE.test(value) || value.length > 5) return false;
    const parsed = Number(value);
    return (
      Number.isSafeInteger(parsed) &&
      parsed >= MIN_RETRY_AFTER_SECONDS &&
      parsed <= MAX_RETRY_AFTER_SECONDS
    );
  }
  if (lowerKey === 'ratelimit-policy') {
    return RATE_LIMIT_POLICY_VALUE_RE.test(value);
  }
  return true;
}

function copySanitizedHeaders(
  source: unknown,
  target: Record<string, string>,
  skipKeys: ReadonlySet<string>,
  validateRateLimitFormat = false
): void {
  if (!isStrictPlainRecord(source)) return;
  let keys: string[];
  try {
    keys = Object.keys(source);
  } catch {
    return;
  }
  const existingByLower = new Map<string, string>();
  for (const existingKey of Object.keys(target)) {
    existingByLower.set(existingKey.toLowerCase(), existingKey);
  }

  for (let i = 0; i < keys.length; i += 1) {
    const key = keys[i]!;
    const lower = key.toLowerCase();
    if (
      key.length === 0 ||
      key.length > MAX_HEADER_NAME_LENGTH ||
      UNSAFE_OBJECT_KEYS.has(lower) ||
      !HTTP_HEADER_NAME_RE.test(key) ||
      skipKeys.has(lower)
    ) {
      continue;
    }
    const prop = safeOwnProp(source, key);
    if (!prop.ok || !prop.present || !isSafeHeaderValue(prop.value)) {
      continue;
    }
    if (
      validateRateLimitFormat &&
      !isValidRateLimitHeaderValue(lower, prop.value)
    ) {
      continue;
    }
    const prevKey = existingByLower.get(lower);
    if (prevKey && prevKey !== key) {
      delete target[prevKey];
    }
    setSafeOwnProperty(target, key, prop.value);
    existingByLower.set(lower, key);
  }
}

function applyDefaultRateLimitHeaders(
  target: Record<string, string>,
  limit: number,
  windowSeconds: number
): void {
  const existingLower = new Set(
    Object.keys(target).map((k) => k.toLowerCase())
  );
  if (!existingLower.has('ratelimit-limit')) {
    setSafeOwnProperty(target, 'RateLimit-Limit', String(limit));
  }
  if (!existingLower.has('ratelimit-remaining')) {
    setSafeOwnProperty(target, 'RateLimit-Remaining', String(limit));
  }
  if (!existingLower.has('ratelimit-reset')) {
    setSafeOwnProperty(target, 'RateLimit-Reset', String(windowSeconds));
  }
  if (!existingLower.has('ratelimit-policy')) {
    setSafeOwnProperty(
      target,
      'RateLimit-Policy',
      `${limit};w=${windowSeconds}`
    );
  }
}

function applyCommonCorsAndSecurityHeaders(
  target: Record<string, string>,
  exposedHeaders: string
): void {
  const hasAllowHeaders = Object.keys(target).some(
    (k) => k.toLowerCase() === 'access-control-allow-headers'
  );
  if (!hasAllowHeaders) {
    setSafeOwnProperty(
      target,
      'Access-Control-Allow-Headers',
      DEFAULT_ALLOW_HEADERS
    );
  }
  setSafeOwnProperty(target, 'Access-Control-Allow-Origin', '*');
  setSafeOwnProperty(
    target,
    'Access-Control-Allow-Methods',
    REQUESTS_ALLOW_METHODS
  );
  setSafeOwnProperty(target, 'Access-Control-Expose-Headers', exposedHeaders);
  setSafeOwnProperty(target, 'Vary', 'Origin');
  setSafeOwnProperty(target, 'X-Content-Type-Options', 'nosniff');
}

function createStaticOptionsHeaders(): Record<string, string> {
  const headers: Record<string, string> = {};
  copySanitizedHeaders(
    PUBLIC_API_CORS_HEADERS,
    headers,
    PUBLIC_CORS_SKIP_HEADERS,
    true
  );
  applyDefaultRateLimitHeaders(
    headers,
    DEFAULT_PUBLIC_GET_RATE_LIMIT,
    DEFAULT_PUBLIC_GET_WINDOW_SECONDS
  );
  applyCommonCorsAndSecurityHeaders(headers, EXPOSED_PUBLIC_HEADERS);
  return headers;
}

function createStaticPostNoStoreHeaders(): Record<string, string> {
  const headers: Record<string, string> = {};
  copySanitizedHeaders(
    PUBLIC_API_CORS_HEADERS,
    headers,
    BASE_CORS_SKIP_HEADERS
  );
  applyDefaultRateLimitHeaders(
    headers,
    REVIEW_REQUEST_CREATE_RATE_LIMIT,
    REVIEW_REQUEST_CREATE_WINDOW_SECONDS
  );
  applyCommonCorsAndSecurityHeaders(headers, EXPOSED_POST_HEADERS);
  setSafeOwnProperty(headers, 'Cache-Control', 'private, no-store');
  return headers;
}

const STATIC_OPTIONS_HEADERS: Readonly<Record<string, string>> = Object.freeze(
  createStaticOptionsHeaders()
);

const STATIC_POST_NO_STORE_HEADERS: Readonly<Record<string, string>> =
  Object.freeze(createStaticPostNoStoreHeaders());

function buildRuntimeOptionsHeaders(): Record<string, string> {
  const headers: Record<string, string> = {};
  copySanitizedHeaders(
    PUBLIC_API_CORS_HEADERS,
    headers,
    BASE_CORS_SKIP_HEADERS
  );
  const policyHeaders: unknown = buildPublicPolicyRateLimitHeaders(
    DEFAULT_PUBLIC_GET_RATE_LIMIT,
    DEFAULT_PUBLIC_GET_WINDOW_SECONDS
  );
  copySanitizedHeaders(
    policyHeaders,
    headers,
    RATE_LIMIT_MERGE_SKIP_HEADERS,
    true
  );
  applyDefaultRateLimitHeaders(
    headers,
    DEFAULT_PUBLIC_GET_RATE_LIMIT,
    DEFAULT_PUBLIC_GET_WINDOW_SECONDS
  );
  applyCommonCorsAndSecurityHeaders(headers, EXPOSED_PUBLIC_HEADERS);
  return headers;
}

function buildRuntimeGetHeaders(cacheable: boolean): Record<string, string> {
  const headers = buildRuntimeOptionsHeaders();
  setSafeOwnProperty(
    headers,
    'Cache-Control',
    cacheable ? GET_PUBLIC_CACHE_CONTROL : 'no-store'
  );
  return headers;
}

function sanitizePublicNoStoreHeaders(
  headers?: Readonly<Record<string, string>>
): Record<string, string> {
  const sanitized: Record<string, string> = {};
  copySanitizedHeaders(
    STATIC_OPTIONS_HEADERS,
    sanitized,
    FALLBACK_COPY_SKIP_HEADERS,
    true
  );
  if (headers && headers !== STATIC_OPTIONS_HEADERS) {
    copySanitizedHeaders(headers, sanitized, FALLBACK_COPY_SKIP_HEADERS, true);
  }
  applyDefaultRateLimitHeaders(
    sanitized,
    DEFAULT_PUBLIC_GET_RATE_LIMIT,
    DEFAULT_PUBLIC_GET_WINDOW_SECONDS
  );
  applyCommonCorsAndSecurityHeaders(sanitized, EXPOSED_PUBLIC_HEADERS);
  setSafeOwnProperty(sanitized, 'Cache-Control', 'no-store');
  return sanitized;
}

function buildRuntimePostHeaders(): Record<string, string> {
  const headers: Record<string, string> = {};
  copySanitizedHeaders(
    PUBLIC_API_CORS_HEADERS,
    headers,
    BASE_CORS_SKIP_HEADERS
  );
  const policyHeaders: unknown = buildPublicPolicyRateLimitHeaders(
    REVIEW_REQUEST_CREATE_RATE_LIMIT,
    REVIEW_REQUEST_CREATE_WINDOW_SECONDS
  );
  copySanitizedHeaders(
    policyHeaders,
    headers,
    RATE_LIMIT_MERGE_SKIP_HEADERS,
    true
  );
  applyDefaultRateLimitHeaders(
    headers,
    REVIEW_REQUEST_CREATE_RATE_LIMIT,
    REVIEW_REQUEST_CREATE_WINDOW_SECONDS
  );
  applyCommonCorsAndSecurityHeaders(headers, EXPOSED_POST_HEADERS);
  setSafeOwnProperty(headers, 'Cache-Control', 'private, no-store');
  return headers;
}

function sanitizePrivateFallbackHeaders(
  headers?: Readonly<Record<string, string>>
): Record<string, string> {
  const sanitized: Record<string, string> = {};
  copySanitizedHeaders(
    STATIC_POST_NO_STORE_HEADERS,
    sanitized,
    FALLBACK_COPY_SKIP_HEADERS,
    true
  );
  if (headers && headers !== STATIC_POST_NO_STORE_HEADERS) {
    copySanitizedHeaders(headers, sanitized, FALLBACK_COPY_SKIP_HEADERS, true);
  }
  applyDefaultRateLimitHeaders(
    sanitized,
    REVIEW_REQUEST_CREATE_RATE_LIMIT,
    REVIEW_REQUEST_CREATE_WINDOW_SECONDS
  );
  applyCommonCorsAndSecurityHeaders(sanitized, EXPOSED_POST_HEADERS);
  setSafeOwnProperty(sanitized, 'Cache-Control', 'private, no-store');
  return sanitized;
}

function mergeRateLimitHeadersInto(
  headers: Readonly<Record<string, string>>,
  limit: NormalizedRateLimit
): Record<string, string> {
  const merged = sanitizePrivateFallbackHeaders(headers);
  setSafeOwnProperty(merged, 'RateLimit-Limit', String(limit.limit));
  setSafeOwnProperty(merged, 'RateLimit-Remaining', String(limit.remaining));
  setSafeOwnProperty(merged, 'RateLimit-Reset', String(limit.resetSeconds));
  const rlHeaders: unknown = buildRateLimitHeaders(limit);
  copySanitizedHeaders(rlHeaders, merged, RATE_LIMIT_MERGE_SKIP_HEADERS, true);
  applyDefaultRateLimitHeaders(
    merged,
    REVIEW_REQUEST_CREATE_RATE_LIMIT,
    REVIEW_REQUEST_CREATE_WINDOW_SECONDS
  );
  applyCommonCorsAndSecurityHeaders(merged, EXPOSED_POST_HEADERS);
  setSafeOwnProperty(merged, 'Cache-Control', 'private, no-store');
  return merged;
}

function privateInternalErrorResponse(
  headers?: Readonly<Record<string, string>>
): NextResponse {
  return NextResponse.json(
    { ok: false, error: 'Internal server error', code: 'INTERNAL_ERROR' },
    { status: 500, headers: sanitizePrivateFallbackHeaders(headers) }
  );
}

function publicInternalErrorResponse(
  headers?: Readonly<Record<string, string>>
): NextResponse {
  return NextResponse.json(
    { ok: false, error: 'Internal server error', code: 'INTERNAL_ERROR' },
    { status: 500, headers: sanitizePublicNoStoreHeaders(headers) }
  );
}

function applySecurityResponseHeaders(
  headerTarget: Headers,
  cacheControl: string,
  exposedHeaders: string,
  retryAfterSeconds?: number
): void {
  headerTarget.delete('Access-Control-Allow-Credentials');
  headerTarget.set('Access-Control-Allow-Origin', '*');
  headerTarget.set('Access-Control-Allow-Methods', REQUESTS_ALLOW_METHODS);
  headerTarget.set('Access-Control-Expose-Headers', exposedHeaders);
  headerTarget.set('Cache-Control', cacheControl);
  headerTarget.set('Vary', 'Origin');
  headerTarget.set('X-Content-Type-Options', 'nosniff');
  if (retryAfterSeconds !== undefined) {
    headerTarget.set('Retry-After', String(retryAfterSeconds));
  }
}

function ensurePrivateNoStore(
  response: unknown,
  fallbackHeaders: Readonly<Record<string, string>>,
  retryAfterSeconds?: number
): Response {
  if (!safeIsResponse(response)) {
    return privateInternalErrorResponse(fallbackHeaders);
  }
  const status = safeReadHttpStatus(response, 400, 599);
  if (status === null) {
    return privateInternalErrorResponse(fallbackHeaders);
  }
  try {
    applySecurityResponseHeaders(
      response.headers,
      'private, no-store',
      EXPOSED_POST_HEADERS,
      retryAfterSeconds
    );
    return response;
  } catch {
    try {
      const clonedHeaders = new Headers(response.headers);
      applySecurityResponseHeaders(
        clonedHeaders,
        'private, no-store',
        EXPOSED_POST_HEADERS,
        retryAfterSeconds
      );
      return new NextResponse(response.body, {
        status,
        headers: clonedHeaders,
      });
    } catch {
      return privateInternalErrorResponse(fallbackHeaders);
    }
  }
}

function ensurePublicNoStore(
  response: unknown,
  fallbackHeaders: Readonly<Record<string, string>>,
  fallbackMessage: string,
  fallbackStatus: number
): Response {
  if (!safeIsResponse(response)) {
    return NextResponse.json(
      { ok: false, error: fallbackMessage },
      {
        status: fallbackStatus,
        headers: sanitizePublicNoStoreHeaders(fallbackHeaders),
      }
    );
  }
  const status = safeReadHttpStatus(response, 400, 599);
  if (status === null) {
    return NextResponse.json(
      { ok: false, error: fallbackMessage },
      {
        status: fallbackStatus,
        headers: sanitizePublicNoStoreHeaders(fallbackHeaders),
      }
    );
  }
  try {
    applySecurityResponseHeaders(
      response.headers,
      'no-store',
      EXPOSED_PUBLIC_HEADERS
    );
    return response;
  } catch {
    try {
      const clonedHeaders = new Headers(response.headers);
      applySecurityResponseHeaders(
        clonedHeaders,
        'no-store',
        EXPOSED_PUBLIC_HEADERS
      );
      return new NextResponse(response.body, {
        status,
        headers: clonedHeaders,
      });
    } catch {
      return NextResponse.json(
        { ok: false, error: fallbackMessage },
        {
          status: fallbackStatus,
          headers: sanitizePublicNoStoreHeaders(fallbackHeaders),
        }
      );
    }
  }
}

function safeJsonApiError(
  status: number,
  fallbackMessage: string,
  err: unknown,
  headers: Readonly<Record<string, string>>,
  isPrivate: boolean
): Response {
  const safeStatus = clampErrorHttpStatus(status, 500);
  const safeMessage =
    sanitizeInlineText(fallbackMessage, MAX_ERROR_MESSAGE_LENGTH, true) ||
    'Internal server error';
  const safeHeaders = isPrivate
    ? sanitizePrivateFallbackHeaders(headers)
    : sanitizePublicNoStoreHeaders(headers);

  try {
    const response: unknown = jsonApiError(safeStatus, safeMessage, err, {
      ...safeHeaders,
    });
    if (isPrivate) {
      if (
        safeIsResponse(response) &&
        safeReadHttpStatus(response, 400, 599) !== null
      ) {
        return ensurePrivateNoStore(response, safeHeaders);
      }
    } else if (
      safeIsResponse(response) &&
      safeReadHttpStatus(response, 400, 599) !== null
    ) {
      return ensurePublicNoStore(
        response,
        safeHeaders,
        safeMessage,
        safeStatus
      );
    }
  } catch (error) {
    safeLogError(
      'jsonApiError threw while building error response',
      undefined,
      error
    );
  }

  return NextResponse.json(
    { ok: false, error: safeMessage },
    { status: safeStatus, headers: safeHeaders }
  );
}

function hasUnsafeOwnKeysDeep(
  value: unknown,
  maxDepth = MAX_JSON_INSPECT_DEPTH
): boolean {
  if (maxDepth < 0) return true;
  if (value === null || typeof value !== 'object') return false;
  if (safeIsArray(value)) {
    if (safeHasUnsafeOwnKey(value) || safeHasOwnToJson(value)) {
      return true;
    }
    let len: number;
    try {
      const rawLen = value.length;
      if (
        typeof rawLen !== 'number' ||
        !Number.isSafeInteger(rawLen) ||
        rawLen < 0 ||
        rawLen > MAX_JSON_ARRAY_ITEMS
      ) {
        return true;
      }
      len = rawLen;
    } catch {
      return true;
    }
    for (let i = 0; i < len; i += 1) {
      let item: unknown;
      try {
        if (!Object.hasOwn(value, i)) {
          return true;
        }
        item = value[i];
      } catch {
        return true;
      }
      if (hasUnsafeOwnKeysDeep(item, maxDepth - 1)) {
        return true;
      }
    }
    return false;
  }
  if (!isStrictPlainRecord(value) || safeHasOwnToJson(value)) {
    return true;
  }
  let keys: string[];
  try {
    keys = Object.keys(value);
  } catch {
    return true;
  }
  for (let i = 0; i < keys.length; i += 1) {
    const key = keys[i]!;
    if (UNSAFE_OBJECT_KEYS.has(key.toLowerCase()) || key === 'toJSON') {
      return true;
    }
    const prop = safeOwnProp(value, key);
    if (!prop.ok) {
      return true;
    }
    if (prop.present && hasUnsafeOwnKeysDeep(prop.value, maxDepth - 1)) {
      return true;
    }
  }
  return false;
}

function sanitizeSortParam(rawSort: unknown): ReviewRequestSort {
  if (
    typeof rawSort !== 'string' ||
    rawSort.length === 0 ||
    rawSort.length > MAX_SORT_PARAM_LENGTH ||
    HAS_CONTROL_CHAR_RE.test(rawSort) ||
    HAS_LONE_SURROGATE_RE.test(rawSort)
  ) {
    return 'hot';
  }
  try {
    const normalized: unknown = normalizeRequestSort(rawSort.trim());
    if (typeof normalized === 'string' && VALID_REQUEST_SORTS.has(normalized)) {
      return normalized as ReviewRequestSort;
    }
  } catch {
    // Fall back to default sort if helper throws.
  }
  return 'hot';
}

function sanitizeLimitParam(rawLimit: unknown): number | undefined {
  if (
    typeof rawLimit !== 'string' ||
    rawLimit.length === 0 ||
    rawLimit.length > MAX_LIMIT_PARAM_LENGTH ||
    HAS_CONTROL_CHAR_RE.test(rawLimit) ||
    HAS_LONE_SURROGATE_RE.test(rawLimit)
  ) {
    return undefined;
  }
  const trimmed = rawLimit.trim();
  if (!trimmed || !UNSIGNED_DIGITS_RE.test(trimmed)) {
    return undefined;
  }
  const stripped = trimmed.replace(/^0+/, '') || '0';
  if (stripped.length > 9) {
    return MAX_GET_LIMIT;
  }
  const parsed = Number(stripped);
  if (!Number.isSafeInteger(parsed)) {
    return undefined;
  }
  return Math.max(MIN_GET_LIMIT, Math.min(MAX_GET_LIMIT, parsed));
}

function parseGetQueryParams(request: unknown):
  | {
      readonly ok: true;
      readonly sort: ReviewRequestSort;
      readonly limit: number | undefined;
    }
  | { readonly ok: false; readonly error?: unknown } {
  if (request === null || typeof request !== 'object' || safeIsArray(request)) {
    return { ok: false };
  }
  let rawUrl: unknown;
  try {
    rawUrl = (request as { url?: unknown }).url;
  } catch (error) {
    return { ok: false, error };
  }
  if (
    typeof rawUrl !== 'string' ||
    rawUrl.length === 0 ||
    rawUrl.length > MAX_REQUEST_URL_CHARS ||
    HAS_CONTROL_CHAR_RE.test(rawUrl) ||
    HAS_LONE_SURROGATE_RE.test(rawUrl)
  ) {
    return { ok: false };
  }

  let parsedUrl: URL;
  try {
    parsedUrl = new URL(rawUrl);
  } catch (error) {
    return { ok: false, error };
  }

  let rawSort: string | null;
  let rawLimit: string | null;
  try {
    rawSort = parsedUrl.searchParams.get('sort');
    rawLimit = parsedUrl.searchParams.get('limit');
  } catch (error) {
    return { ok: false, error };
  }

  return {
    ok: true,
    sort: sanitizeSortParam(rawSort),
    limit: sanitizeLimitParam(rawLimit),
  };
}

function validateListReviewRequestsResult(
  rawResult: unknown
): ValidatedListResult | null {
  if (!isStrictPlainRecord(rawResult) || safeHasOwnToJson(rawResult)) {
    return null;
  }

  const okProp = safeOwnProp(rawResult, 'ok');
  if (!okProp.ok || !okProp.present || okProp.value !== true) {
    return null;
  }

  const sortProp = safeOwnProp(rawResult, 'sort');
  if (
    !sortProp.ok ||
    !sortProp.present ||
    typeof sortProp.value !== 'string' ||
    !VALID_REQUEST_SORTS.has(sortProp.value)
  ) {
    return null;
  }

  const schemaReadyProp = safeOwnProp(rawResult, 'schemaReady');
  if (
    !schemaReadyProp.ok ||
    !schemaReadyProp.present ||
    typeof schemaReadyProp.value !== 'boolean'
  ) {
    return null;
  }

  const degradedProp = safeOwnProp(rawResult, 'degraded');
  if (
    !degradedProp.ok ||
    !degradedProp.present ||
    typeof degradedProp.value !== 'boolean'
  ) {
    return null;
  }

  const primaryReadFailedProp = safeOwnProp(rawResult, 'primaryReadFailed');
  if (!primaryReadFailedProp.ok) {
    return null;
  }
  if (
    primaryReadFailedProp.present &&
    primaryReadFailedProp.value !== undefined &&
    typeof primaryReadFailedProp.value !== 'boolean'
  ) {
    return null;
  }
  const primaryReadFailed =
    primaryReadFailedProp.present && primaryReadFailedProp.value === true;

  const totalOpenCountProp = safeOwnProp(rawResult, 'totalOpenCount');
  if (
    !totalOpenCountProp.ok ||
    !totalOpenCountProp.present ||
    typeof totalOpenCountProp.value !== 'number' ||
    Object.is(totalOpenCountProp.value, -0) ||
    !Number.isFinite(totalOpenCountProp.value) ||
    !Number.isSafeInteger(totalOpenCountProp.value) ||
    totalOpenCountProp.value < 0
  ) {
    return null;
  }

  const requestsProp = safeOwnProp(rawResult, 'requests');
  if (
    !requestsProp.ok ||
    !requestsProp.present ||
    !safeIsArray(requestsProp.value) ||
    hasUnsafeOwnKeysDeep(requestsProp.value)
  ) {
    return null;
  }

  const topRespondentsProp = safeOwnProp(rawResult, 'topRespondents');
  if (
    !topRespondentsProp.ok ||
    !topRespondentsProp.present ||
    !safeIsArray(topRespondentsProp.value) ||
    hasUnsafeOwnKeysDeep(topRespondentsProp.value)
  ) {
    return null;
  }

  const schemaReady = schemaReadyProp.value;
  const degraded = degradedProp.value;
  const canCache =
    schemaReady === true && degraded === false && primaryReadFailed !== true;

  return {
    sort: sortProp.value as ReviewRequestSort,
    schemaReady,
    degraded,
    primaryReadFailed,
    totalOpenCount: normalizeZero(totalOpenCountProp.value),
    requests: requestsProp.value,
    topRespondents: topRespondentsProp.value,
    canCache,
  };
}

function validateAuthEnvelope(rawAuth: unknown): ValidatedAuthEnvelope {
  if (!isStrictPlainRecord(rawAuth)) {
    return { kind: 'malformed' };
  }
  const okProp = safeOwnProp(rawAuth, 'ok');
  if (!okProp.ok || !okProp.present || typeof okProp.value !== 'boolean') {
    return { kind: 'malformed' };
  }
  if (!okProp.value) {
    const responseProp = safeOwnProp(rawAuth, 'response');
    if (
      !responseProp.ok ||
      !responseProp.present ||
      !safeIsResponse(responseProp.value)
    ) {
      return { kind: 'malformed' };
    }
    const status = safeReadHttpStatus(responseProp.value, 400, 599);
    if (status === null) {
      return { kind: 'malformed' };
    }
    return { kind: 'rejected', response: responseProp.value };
  }

  const userIdProp = safeOwnProp(rawAuth, 'userId');
  if (
    !userIdProp.ok ||
    !userIdProp.present ||
    typeof userIdProp.value !== 'string' ||
    userIdProp.value.length > MAX_USER_ID_LENGTH ||
    HAS_CONTROL_CHAR_RE.test(userIdProp.value) ||
    HAS_LONE_SURROGATE_RE.test(userIdProp.value)
  ) {
    return { kind: 'malformed' };
  }
  const trimmedUserId = userIdProp.value.trim();
  if (trimmedUserId.length === 0) {
    return { kind: 'malformed' };
  }

  const emailProp = safeOwnProp(rawAuth, 'email');
  if (!emailProp.ok) {
    return { kind: 'malformed' };
  }
  let email: string | null = null;
  if (
    emailProp.present &&
    emailProp.value !== null &&
    emailProp.value !== undefined
  ) {
    if (
      typeof emailProp.value !== 'string' ||
      emailProp.value.length > MAX_EMAIL_LENGTH ||
      HAS_CONTROL_CHAR_RE.test(emailProp.value) ||
      HAS_LONE_SURROGATE_RE.test(emailProp.value)
    ) {
      return { kind: 'malformed' };
    }
    email = emailProp.value;
  }

  const userProp = safeOwnProp(rawAuth, 'user');
  if (
    !userProp.ok ||
    !userProp.present ||
    !isStrictPlainRecord(userProp.value)
  ) {
    return { kind: 'malformed' };
  }

  return {
    kind: 'ok',
    userId: trimmedUserId,
    email,
    user: userProp.value as unknown as AuthenticatedRateRequest['user'],
  };
}

function parseClampedPositiveSeconds(raw: unknown): number | null {
  if (typeof raw !== 'number' || !Number.isFinite(raw) || raw <= 0) {
    return null;
  }
  const rounded = Math.ceil(raw);
  if (!Number.isFinite(rounded) || rounded < MIN_RETRY_AFTER_SECONDS) {
    return null;
  }
  return Math.min(MAX_RETRY_AFTER_SECONDS, rounded);
}

function clampRetryAfterSeconds(raw: unknown, fallback: number): number {
  return parseClampedPositiveSeconds(raw) ?? fallback;
}

function deriveResetSecondsFromResetAt(rawResetAt: unknown): number | null {
  if (typeof rawResetAt !== 'number' || !Number.isFinite(rawResetAt)) {
    return null;
  }
  const nowMs = Date.now();
  const deltaSeconds =
    rawResetAt > 1e11
      ? (rawResetAt - nowMs) / 1_000
      : rawResetAt - nowMs / 1_000;
  return parseClampedPositiveSeconds(deltaSeconds);
}

function normalizeRateLimitEnvelope(
  rawLimit: unknown
): NormalizedRateLimit | null {
  if (!isStrictPlainRecord(rawLimit)) {
    return null;
  }
  const allowedProp = safeOwnProp(rawLimit, 'allowed');
  if (
    !allowedProp.ok ||
    !allowedProp.present ||
    typeof allowedProp.value !== 'boolean'
  ) {
    return null;
  }

  const limitProp = safeOwnProp(rawLimit, 'limit');
  const remainingProp = safeOwnProp(rawLimit, 'remaining');
  const resetProp = safeOwnProp(rawLimit, 'resetSeconds');
  const resetAtProp = safeOwnProp(rawLimit, 'resetAt');
  const retryAfterProp = safeOwnProp(rawLimit, 'retryAfterSeconds');
  if (
    !limitProp.ok ||
    !remainingProp.ok ||
    !resetProp.ok ||
    !resetAtProp.ok ||
    !retryAfterProp.ok
  ) {
    return null;
  }

  const safeLimit =
    typeof limitProp.value === 'number' &&
    Number.isFinite(limitProp.value) &&
    limitProp.value >= 1
      ? Math.min(100_000, Math.floor(limitProp.value))
      : REVIEW_REQUEST_CREATE_RATE_LIMIT;

  const rawRemaining =
    typeof remainingProp.value === 'number' &&
    Number.isFinite(remainingProp.value)
      ? Math.max(0, Math.min(safeLimit, Math.floor(remainingProp.value)))
      : 0;
  const safeRemaining = normalizeZero(rawRemaining);

  const derivedFromResetAt = resetAtProp.present
    ? deriveResetSecondsFromResetAt(resetAtProp.value)
    : null;
  const parsedRetryAfter = retryAfterProp.present
    ? parseClampedPositiveSeconds(retryAfterProp.value)
    : null;
  const fallbackResetSeconds =
    derivedFromResetAt ??
    parsedRetryAfter ??
    REVIEW_REQUEST_CREATE_WINDOW_SECONDS;
  const safeResetSeconds = clampRetryAfterSeconds(
    resetProp.value,
    fallbackResetSeconds
  );
  const safeRetryAfterSeconds = clampRetryAfterSeconds(
    retryAfterProp.value,
    safeResetSeconds
  );

  return {
    allowed: allowedProp.value,
    limit: safeLimit,
    remaining: safeRemaining,
    resetSeconds: safeResetSeconds,
    retryAfterSeconds: safeRetryAfterSeconds,
  };
}

function validateParsedBodyEnvelope(
  rawParsedBody: unknown
): ValidatedParsedBodyEnvelope {
  if (!isStrictPlainRecord(rawParsedBody) || safeHasOwnToJson(rawParsedBody)) {
    return { kind: 'malformed' };
  }
  const tooLargeProp = safeOwnProp(rawParsedBody, 'tooLarge');
  if (
    !tooLargeProp.ok ||
    !tooLargeProp.present ||
    typeof tooLargeProp.value !== 'boolean'
  ) {
    return { kind: 'malformed' };
  }
  if (tooLargeProp.value) {
    return { kind: 'too_large' };
  }
  const valueProp = safeOwnProp(rawParsedBody, 'value');
  if (!valueProp.ok || !valueProp.present) {
    return { kind: 'malformed' };
  }
  if (
    valueProp.value === null ||
    !isStrictPlainRecord(valueProp.value) ||
    hasUnsafeOwnKeysDeep(valueProp.value)
  ) {
    return { kind: 'invalid_json' };
  }
  return { kind: 'ok', value: valueProp.value };
}

function validateCreateReviewRequestResult(
  rawResult: unknown
): ValidatedCreateResult | null {
  if (!isStrictPlainRecord(rawResult) || safeHasOwnToJson(rawResult)) {
    return null;
  }

  const okProp = safeOwnProp(rawResult, 'ok');
  if (!okProp.ok || !okProp.present || typeof okProp.value !== 'boolean') {
    return null;
  }

  if (!okProp.value) {
    const statusProp = safeOwnProp(rawResult, 'status');
    const codeProp = safeOwnProp(rawResult, 'code');
    const errorProp = safeOwnProp(rawResult, 'error');
    if (!statusProp.ok || !codeProp.ok || !errorProp.ok) {
      return null;
    }

    const status = clampErrorHttpStatus(statusProp.value, 500);

    let code = 'INTERNAL_ERROR';
    if (
      codeProp.present &&
      typeof codeProp.value === 'string' &&
      !HAS_CONTROL_CHAR_RE.test(codeProp.value) &&
      !HAS_LONE_SURROGATE_RE.test(codeProp.value)
    ) {
      const trimmedCode = codeProp.value.trim();
      if (SAFE_ERROR_CODE_RE.test(trimmedCode)) {
        code = trimmedCode;
      }
    }

    const cleanedError =
      errorProp.present && typeof errorProp.value === 'string'
        ? sanitizeInlineText(errorProp.value, MAX_ERROR_MESSAGE_LENGTH, true)
        : '';
    const error = cleanedError || 'Unable to submit review request right now.';

    return { ok: false, status, code, error };
  }

  const requestProp = safeOwnProp(rawResult, 'request');
  const watchingProp = safeOwnProp(rawResult, 'watching');
  if (
    !requestProp.ok ||
    !requestProp.present ||
    !isStrictPlainRecord(requestProp.value) ||
    hasUnsafeOwnKeysDeep(requestProp.value)
  ) {
    return null;
  }

  const idProp = safeOwnProp(requestProp.value, 'id');
  if (
    !idProp.ok ||
    !idProp.present ||
    typeof idProp.value !== 'string' ||
    idProp.value.length === 0 ||
    idProp.value.length > MAX_ENTITY_ID_LENGTH ||
    HAS_CONTROL_CHAR_RE.test(idProp.value) ||
    HAS_LONE_SURROGATE_RE.test(idProp.value) ||
    idProp.value.trim().length === 0
  ) {
    return null;
  }

  if (
    !watchingProp.ok ||
    !watchingProp.present ||
    typeof watchingProp.value !== 'boolean'
  ) {
    return null;
  }

  return {
    ok: true,
    request: requestProp.value,
    watching: watchingProp.value,
  };
}

export function OPTIONS(_request?: Request) {
  try {
    const headers = buildRuntimeOptionsHeaders();
    setSafeOwnProperty(headers, DATA_FRESHNESS_HEADER, DATA_FRESHNESS_UNKNOWN);
    return new NextResponse(null, {
      status: 204,
      headers,
    });
  } catch (error) {
    safeLogError(
      'unexpected error handling review requests OPTIONS',
      undefined,
      error
    );
    return publicInternalErrorResponse();
  }
}

export async function GET(request: NextRequest) {
  return withPublicApiTelemetry('/api/v1/rate/requests', request, () =>
    handleRequestsGet(request)
  );
}

async function handleRequestsGet(request: NextRequest): Promise<Response> {
  let noStoreHeaders: Record<string, string> = sanitizePublicNoStoreHeaders();
  try {
    noStoreHeaders = buildRuntimeGetHeaders(false);
    const parsedQuery = parseGetQueryParams(request);
    if (!parsedQuery.ok) {
      return safeJsonApiError(
        500,
        'Failed to load review requests',
        parsedQuery.error,
        noStoreHeaders,
        false
      );
    }

    const rawResult: unknown = await listReviewRequests({
      sort: parsedQuery.sort,
      limit: parsedQuery.limit,
    });

    const result = validateListReviewRequestsResult(rawResult);
    if (!result) {
      safeLogError('malformed response from listReviewRequests');
      return safeJsonApiError(
        500,
        'Failed to load review requests',
        undefined,
        noStoreHeaders,
        false
      );
    }

    return NextResponse.json(
      {
        ok: true,
        sort: result.sort,
        schema_ready: result.schemaReady,
        degraded: result.degraded,
        primary_read_failed: result.primaryReadFailed,
        total_open_count: result.totalOpenCount,
        requests: result.requests,
        top_respondents: result.topRespondents,
      },
      {
        status: 200,
        headers: {
          ...buildRuntimeGetHeaders(result.canCache),
          [DATA_FRESHNESS_HEADER]: safeExtractCreatedRecordsFreshness(
            result.requests
          ),
        },
      }
    );
  } catch (error) {
    safeLogError('unexpected error loading review requests', undefined, error);
    return safeJsonApiError(
      500,
      'Failed to load review requests',
      error,
      noStoreHeaders,
      false
    );
  }
}

export async function POST(request: NextRequest) {
  let responseHeaders: Record<string, string> =
    sanitizePrivateFallbackHeaders();
  try {
    responseHeaders = buildRuntimePostHeaders();

    const rawAuth: unknown = await authenticateReviewRequestUser(
      request,
      'create a review request',
      { ...responseHeaders }
    );
    const auth = validateAuthEnvelope(rawAuth);
    if (auth.kind === 'malformed') {
      safeLogError('malformed response from authenticateReviewRequestUser');
      return privateInternalErrorResponse(responseHeaders);
    }
    if (auth.kind === 'rejected') {
      return ensurePrivateNoStore(auth.response, responseHeaders);
    }

    const rawLimit: unknown = checkReviewRequestCreateRateLimit(auth.userId);
    const limit = normalizeRateLimitEnvelope(rawLimit);
    if (!limit) {
      safeLogError('malformed response from checkReviewRequestCreateRateLimit');
      return privateInternalErrorResponse(responseHeaders);
    }
    if (!limit.allowed) {
      return ensurePrivateNoStore(
        rateLimitExceededResponse(
          'Too many review requests. Please wait before submitting again.',
          { ...responseHeaders },
          limit.retryAfterSeconds,
          { ...limit, windowSeconds: REVIEW_REQUEST_CREATE_WINDOW_SECONDS }
        ),
        responseHeaders,
        limit.retryAfterSeconds
      );
    }
    responseHeaders = mergeRateLimitHeadersInto(responseHeaders, limit);

    const rawParsedBody: unknown = await readBoundedJsonBody(
      request,
      MAX_CREATE_BODY_BYTES
    );
    const parsedBody = validateParsedBodyEnvelope(rawParsedBody);
    if (parsedBody.kind === 'malformed') {
      safeLogError('malformed response from readBoundedJsonBody');
      return privateInternalErrorResponse(responseHeaders);
    }
    if (parsedBody.kind === 'too_large') {
      return ensurePrivateNoStore(
        payloadTooLargeResponse({ ...responseHeaders }),
        responseHeaders
      );
    }
    if (parsedBody.kind === 'invalid_json') {
      return safeJsonApiError(
        400,
        'Invalid JSON body.',
        undefined,
        responseHeaders,
        true
      );
    }

    const rawResult: unknown = await createReviewRequest(
      { userId: auth.userId, email: auth.email, user: auth.user },
      parsedBody.value
    );
    const result = validateCreateReviewRequestResult(rawResult);
    if (!result) {
      safeLogError('malformed response from createReviewRequest');
      return privateInternalErrorResponse(responseHeaders);
    }

    if (!result.ok) {
      return NextResponse.json(
        { ok: false, code: result.code, error: result.error },
        {
          status: result.status,
          headers: sanitizePrivateFallbackHeaders(responseHeaders),
        }
      );
    }

    return NextResponse.json(
      {
        ok: true,
        request: result.request,
        watching: result.watching,
      },
      {
        status: 201,
        headers: sanitizePrivateFallbackHeaders(responseHeaders),
      }
    );
  } catch (error) {
    safeLogError('unexpected error creating review request', undefined, error);
    return privateInternalErrorResponse(responseHeaders);
  }
}
