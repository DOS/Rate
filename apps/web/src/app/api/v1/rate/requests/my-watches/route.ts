import { NextRequest, NextResponse } from 'next/server';
import {
  HAS_CONTROL_CHAR_RE,
  HAS_LONE_SURROGATE_RE,
  UNSAFE_OBJECT_KEYS,
  appendItem,
  isPlainRecord,
  normalizeZero,
  safeIsArray,
  sanitizeInlineText,
  setSafeOwnProperty,
} from '@/lib/client-guards';
import { createLogger, serializeError } from '@/lib/logger';
import {
  PUBLIC_API_CORS_HEADERS,
  buildPublicPolicyRateLimitHeaders,
  buildRateLimitHeaders,
  jsonApiError,
  payloadTooLargeResponse,
  rateLimitExceededResponse,
  readBoundedJsonBody,
} from '@/server/rate/api-handler';
import {
  REVIEW_REQUEST_MY_WATCHES_RATE_LIMIT,
  REVIEW_REQUEST_MY_WATCHES_WINDOW_SECONDS,
  authenticateReviewRequestUser,
  checkReviewRequestMyWatchesRateLimit,
  listCallerWatchedRequestIds,
} from '@/server/rate/review-requests';

const log = createLogger('api.requests.my-watches');

const MAX_MY_WATCHES_BODY_BYTES = 16_384;
const MAX_MY_WATCHES_IDS = 100;
const MAX_REQUEST_ID_LENGTH = 64;
const MAX_USER_ID_LENGTH = 128;
const MAX_HEADER_NAME_LENGTH = 128;
const MAX_COPIED_HEADER_VALUE_LENGTH = 512;
const MAX_ERROR_MESSAGE_LENGTH = 240;
const MIN_RETRY_AFTER_SECONDS = 1;
const MAX_RETRY_AFTER_SECONDS = 86_400;

const UNSIGNED_DIGITS_RE = /^\d+$/;
const HTTP_HEADER_NAME_RE = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;
const PRINTABLE_ASCII_HEADER_VALUE_RE = /^[\x20-\x7E]+$/;
const SAFE_ERROR_CODE_RE = /^[A-Za-z0-9_]{1,64}$/;
const RATE_LIMIT_POLICY_VALUE_RE = /^\d{1,6};w=\d{1,5}$/;

const DEFAULT_ALLOW_HEADERS =
  'Content-Type, Authorization, X-Rate-Extension-Version';
const MY_WATCHES_ALLOW_METHODS = 'POST, OPTIONS';
const EXPOSED_MY_WATCHES_HEADERS =
  'RateLimit-Limit, RateLimit-Remaining, RateLimit-Reset, RateLimit-Policy, Retry-After';
const RATE_LIMIT_EXCEEDED_MESSAGE =
  'Too many watch status lookups. Please wait before trying again.';
const DEFAULT_LOOKUP_ERROR_MESSAGE = 'Unable to read watch status right now.';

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
  'retry-after',
]);

const RATE_LIMIT_MERGE_SKIP_HEADERS: ReadonlySet<string> = new Set([
  ...FORBIDDEN_OVERRIDE_HEADERS,
  'access-control-allow-origin',
  'access-control-allow-credentials',
  'access-control-allow-methods',
  'access-control-allow-headers',
  'access-control-expose-headers',
  'retry-after',
]);

const FALLBACK_COPY_SKIP_HEADERS: ReadonlySet<string> = new Set([
  ...FORBIDDEN_OVERRIDE_HEADERS,
  'access-control-allow-origin',
  'access-control-allow-credentials',
  'access-control-allow-methods',
  'access-control-expose-headers',
  'retry-after',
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
  | { readonly kind: 'ok'; readonly userId: string }
  | { readonly kind: 'rejected'; readonly response: Response }
  | { readonly kind: 'malformed' };

type ValidatedParsedBodyEnvelope =
  | { readonly kind: 'too_large' }
  | { readonly kind: 'invalid_json' }
  | { readonly kind: 'ok'; readonly value: Record<string, unknown> }
  | { readonly kind: 'malformed' };

type ValidatedIdsInput =
  | { readonly ok: true; readonly ids: string[] }
  | { readonly ok: false; readonly error: string };

type ValidatedWatchedIdsResult =
  | { readonly ok: true; readonly watchedIds: string[] }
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
    PRINTABLE_ASCII_HEADER_VALUE_RE.test(value) &&
    value.trim().length > 0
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
    if (!RATE_LIMIT_POLICY_VALUE_RE.test(value)) return false;
    const parts = value.split(';w=');
    const limitNum = Number(parts[0]);
    const windowNum = Number(parts[1]);
    return (
      Number.isSafeInteger(limitNum) &&
      limitNum >= 1 &&
      limitNum <= 100_000 &&
      Number.isSafeInteger(windowNum) &&
      windowNum >= MIN_RETRY_AFTER_SECONDS &&
      windowNum <= MAX_RETRY_AFTER_SECONDS
    );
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

function applyDefaultPolicyRateLimitHeaders(
  target: Record<string, string>
): void {
  const existingLower = new Set(
    Object.keys(target).map((k) => k.toLowerCase())
  );
  if (!existingLower.has('ratelimit-limit')) {
    setSafeOwnProperty(
      target,
      'RateLimit-Limit',
      String(REVIEW_REQUEST_MY_WATCHES_RATE_LIMIT)
    );
  }
  if (!existingLower.has('ratelimit-remaining')) {
    setSafeOwnProperty(
      target,
      'RateLimit-Remaining',
      String(REVIEW_REQUEST_MY_WATCHES_RATE_LIMIT)
    );
  }
  if (!existingLower.has('ratelimit-reset')) {
    setSafeOwnProperty(
      target,
      'RateLimit-Reset',
      String(REVIEW_REQUEST_MY_WATCHES_WINDOW_SECONDS)
    );
  }
  if (!existingLower.has('ratelimit-policy')) {
    setSafeOwnProperty(
      target,
      'RateLimit-Policy',
      `${REVIEW_REQUEST_MY_WATCHES_RATE_LIMIT};w=${REVIEW_REQUEST_MY_WATCHES_WINDOW_SECONDS}`
    );
  }
}

function applyRequiredSecurityHeaders(target: Record<string, string>): void {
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
    MY_WATCHES_ALLOW_METHODS
  );
  setSafeOwnProperty(
    target,
    'Access-Control-Expose-Headers',
    EXPOSED_MY_WATCHES_HEADERS
  );
  setSafeOwnProperty(target, 'Cache-Control', 'private, no-store');
  setSafeOwnProperty(target, 'Vary', 'Origin');
  setSafeOwnProperty(target, 'X-Content-Type-Options', 'nosniff');
}

function createStaticMyWatchesHeaders(): Record<string, string> {
  const headers: Record<string, string> = {};
  copySanitizedHeaders(
    PUBLIC_API_CORS_HEADERS,
    headers,
    BASE_CORS_SKIP_HEADERS
  );
  applyDefaultPolicyRateLimitHeaders(headers);
  applyRequiredSecurityHeaders(headers);
  return headers;
}

// Ownership answers belong to the signed-in caller only: never cached or shared.
const STATIC_MY_WATCHES_HEADERS: Readonly<Record<string, string>> =
  Object.freeze(createStaticMyWatchesHeaders());

function buildRuntimeMyWatchesHeaders(): Record<string, string> {
  const headers: Record<string, string> = {};
  copySanitizedHeaders(
    PUBLIC_API_CORS_HEADERS,
    headers,
    BASE_CORS_SKIP_HEADERS
  );
  const policyHeaders: unknown = buildPublicPolicyRateLimitHeaders(
    REVIEW_REQUEST_MY_WATCHES_RATE_LIMIT,
    REVIEW_REQUEST_MY_WATCHES_WINDOW_SECONDS
  );
  copySanitizedHeaders(
    policyHeaders,
    headers,
    RATE_LIMIT_MERGE_SKIP_HEADERS,
    true
  );
  applyDefaultPolicyRateLimitHeaders(headers);
  applyRequiredSecurityHeaders(headers);
  return headers;
}

function sanitizeFallbackHeaders(
  headers?: Readonly<Record<string, string>>
): Record<string, string> {
  const sanitized: Record<string, string> = {};
  copySanitizedHeaders(
    STATIC_MY_WATCHES_HEADERS,
    sanitized,
    FALLBACK_COPY_SKIP_HEADERS,
    true
  );
  if (headers && headers !== STATIC_MY_WATCHES_HEADERS) {
    copySanitizedHeaders(headers, sanitized, FALLBACK_COPY_SKIP_HEADERS, true);
  }
  applyDefaultPolicyRateLimitHeaders(sanitized);
  applyRequiredSecurityHeaders(sanitized);
  return sanitized;
}

function mergeRateLimitHeadersInto(
  headers: Readonly<Record<string, string>>,
  limit: NormalizedRateLimit
): Record<string, string> {
  const merged = sanitizeFallbackHeaders(headers);
  setSafeOwnProperty(merged, 'RateLimit-Limit', String(limit.limit));
  setSafeOwnProperty(merged, 'RateLimit-Remaining', String(limit.remaining));
  setSafeOwnProperty(merged, 'RateLimit-Reset', String(limit.resetSeconds));
  try {
    const rlHeaders: unknown = buildRateLimitHeaders(limit);
    copySanitizedHeaders(
      rlHeaders,
      merged,
      RATE_LIMIT_MERGE_SKIP_HEADERS,
      true
    );
  } catch (error) {
    safeLogError(
      'buildRateLimitHeaders threw while building my-watches headers',
      undefined,
      error
    );
  }
  applyDefaultPolicyRateLimitHeaders(merged);
  applyRequiredSecurityHeaders(merged);
  return merged;
}

function internalErrorResponse(
  headers?: Readonly<Record<string, string>>
): NextResponse {
  return NextResponse.json(
    { ok: false, error: 'Internal server error', code: 'INTERNAL_ERROR' },
    { status: 500, headers: sanitizeFallbackHeaders(headers) }
  );
}

function applySecurityResponseHeaders(
  headerTarget: Headers,
  retryAfterSeconds?: number,
  rateLimitPolicy?: string
): void {
  headerTarget.delete('Access-Control-Allow-Credentials');
  headerTarget.set('Access-Control-Allow-Origin', '*');
  headerTarget.set('Access-Control-Allow-Methods', MY_WATCHES_ALLOW_METHODS);
  headerTarget.set('Access-Control-Expose-Headers', EXPOSED_MY_WATCHES_HEADERS);
  headerTarget.set('Cache-Control', 'private, no-store');
  headerTarget.set('Vary', 'Origin');
  headerTarget.set('X-Content-Type-Options', 'nosniff');
  if (retryAfterSeconds !== undefined) {
    headerTarget.set('Retry-After', String(retryAfterSeconds));
  }
  if (rateLimitPolicy !== undefined) {
    headerTarget.set('RateLimit-Policy', rateLimitPolicy);
  }
}

function ensurePrivateNoStore(
  response: unknown,
  fallbackHeaders: Readonly<Record<string, string>>,
  retryAfterSeconds?: number,
  rateLimitPolicy?: string
): Response {
  if (!safeIsResponse(response)) {
    return internalErrorResponse(fallbackHeaders);
  }
  const status = safeReadHttpStatus(response, 400, 599);
  if (status === null) {
    return internalErrorResponse(fallbackHeaders);
  }
  try {
    applySecurityResponseHeaders(
      response.headers,
      retryAfterSeconds,
      rateLimitPolicy
    );
    return response;
  } catch {
    try {
      const clonedHeaders = new Headers(response.headers);
      applySecurityResponseHeaders(
        clonedHeaders,
        retryAfterSeconds,
        rateLimitPolicy
      );
      return new NextResponse(response.body, {
        status,
        headers: clonedHeaders,
      });
    } catch {
      return internalErrorResponse(fallbackHeaders);
    }
  }
}

function safeRateLimitExceededResponse(
  headers: Readonly<Record<string, string>>,
  limit: NormalizedRateLimit
): Response {
  const canonicalPolicy = `${limit.limit};w=${REVIEW_REQUEST_MY_WATCHES_WINDOW_SECONDS}`;
  try {
    const response: unknown = rateLimitExceededResponse(
      RATE_LIMIT_EXCEEDED_MESSAGE,
      { ...headers },
      limit.retryAfterSeconds,
      { ...limit, windowSeconds: REVIEW_REQUEST_MY_WATCHES_WINDOW_SECONDS }
    );
    if (
      safeIsResponse(response) &&
      safeReadHttpStatus(response, 429, 429) === 429
    ) {
      return ensurePrivateNoStore(
        response,
        headers,
        limit.retryAfterSeconds,
        canonicalPolicy
      );
    }
  } catch (error) {
    safeLogError(
      'rateLimitExceededResponse threw while building 429 response',
      undefined,
      error
    );
  }

  const fallback429Headers = sanitizeFallbackHeaders(headers);
  for (const key of Object.keys(fallback429Headers)) {
    if (key.toLowerCase() === 'ratelimit-policy') {
      delete fallback429Headers[key];
    }
  }
  setSafeOwnProperty(
    fallback429Headers,
    'RateLimit-Limit',
    String(limit.limit)
  );
  setSafeOwnProperty(fallback429Headers, 'RateLimit-Remaining', '0');
  setSafeOwnProperty(
    fallback429Headers,
    'RateLimit-Reset',
    String(limit.resetSeconds)
  );
  setSafeOwnProperty(fallback429Headers, 'RateLimit-Policy', canonicalPolicy);
  setSafeOwnProperty(
    fallback429Headers,
    'Retry-After',
    String(limit.retryAfterSeconds)
  );
  return NextResponse.json(
    {
      ok: false,
      error: RATE_LIMIT_EXCEEDED_MESSAGE,
      code: 'RATE_LIMIT_EXCEEDED',
    },
    { status: 429, headers: fallback429Headers }
  );
}

function safePayloadTooLargeResponse(
  headers: Readonly<Record<string, string>>
): Response {
  const safeHeaders = sanitizeFallbackHeaders(headers);
  try {
    const response: unknown = payloadTooLargeResponse({ ...safeHeaders });
    if (
      safeIsResponse(response) &&
      safeReadHttpStatus(response, 413, 413) === 413
    ) {
      return ensurePrivateNoStore(response, safeHeaders);
    }
  } catch (error) {
    safeLogError(
      'payloadTooLargeResponse threw while building 413 response',
      undefined,
      error
    );
  }

  return NextResponse.json(
    {
      ok: false,
      error: 'Request body too large',
      code: 'PAYLOAD_TOO_LARGE',
    },
    { status: 413, headers: safeHeaders }
  );
}

function safeJsonApiError(
  status: number,
  fallbackMessage: string,
  err: unknown,
  headers: Readonly<Record<string, string>>
): Response {
  const safeStatus = clampErrorHttpStatus(status, 500);
  const safeMessage =
    sanitizeInlineText(fallbackMessage, MAX_ERROR_MESSAGE_LENGTH, true) ||
    'Internal server error';
  const safeHeaders = sanitizeFallbackHeaders(headers);

  try {
    const response: unknown = jsonApiError(safeStatus, safeMessage, err, {
      ...safeHeaders,
    });
    if (
      safeIsResponse(response) &&
      safeReadHttpStatus(response, 400, 599) !== null
    ) {
      return ensurePrivateNoStore(response, safeHeaders);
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

function invalidIdsResponse(
  error: string,
  headers: Readonly<Record<string, string>>
): NextResponse {
  return NextResponse.json(
    { ok: false, code: 'INVALID_IDS', error },
    { status: 400, headers: sanitizeFallbackHeaders(headers) }
  );
}

function validateAuthEnvelope(rawAuth: unknown): ValidatedAuthEnvelope {
  if (!isStrictPlainRecord(rawAuth) || safeHasOwnToJson(rawAuth)) {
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

  return { kind: 'ok', userId: trimmedUserId };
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
  if (!isStrictPlainRecord(rawLimit) || safeHasOwnToJson(rawLimit)) {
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
      : REVIEW_REQUEST_MY_WATCHES_RATE_LIMIT;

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
    REVIEW_REQUEST_MY_WATCHES_WINDOW_SECONDS;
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
    safeHasOwnToJson(valueProp.value)
  ) {
    return { kind: 'invalid_json' };
  }
  return { kind: 'ok', value: valueProp.value };
}

function validateCleanStringIdArray(rawArray: unknown):
  | { readonly ok: true; readonly items: string[] }
  | {
      readonly ok: false;
      readonly reason: 'not_array' | 'too_many' | 'bad_item';
    } {
  if (!safeIsArray(rawArray)) {
    return { ok: false, reason: 'not_array' };
  }
  if (safeHasUnsafeOwnKey(rawArray) || safeHasOwnToJson(rawArray)) {
    return { ok: false, reason: 'not_array' };
  }

  let length: number;
  try {
    const rawLen = rawArray.length;
    if (
      typeof rawLen !== 'number' ||
      Object.is(rawLen, -0) ||
      !Number.isSafeInteger(rawLen) ||
      rawLen < 0
    ) {
      return { ok: false, reason: 'not_array' };
    }
    length = rawLen;
  } catch {
    return { ok: false, reason: 'not_array' };
  }

  if (length > MAX_MY_WATCHES_IDS) {
    return { ok: false, reason: 'too_many' };
  }

  const items: string[] = [];
  for (let i = 0; i < length; i += 1) {
    const key = String(i);
    let entry: unknown;
    try {
      if (!Object.hasOwn(rawArray, key)) {
        return { ok: false, reason: 'bad_item' };
      }
      const desc = Object.getOwnPropertyDescriptor(rawArray, key);
      if (!desc) {
        return { ok: false, reason: 'bad_item' };
      }
      if (Object.hasOwn(desc, 'value')) {
        entry = desc.value;
      } else if (Object.hasOwn(desc, 'get') && typeof desc.get === 'function') {
        entry = desc.get.call(rawArray);
      } else {
        return { ok: false, reason: 'bad_item' };
      }
    } catch {
      return { ok: false, reason: 'bad_item' };
    }

    if (
      typeof entry !== 'string' ||
      entry.length === 0 ||
      entry.length > MAX_REQUEST_ID_LENGTH ||
      HAS_CONTROL_CHAR_RE.test(entry) ||
      HAS_LONE_SURROGATE_RE.test(entry)
    ) {
      return { ok: false, reason: 'bad_item' };
    }
    const trimmed = entry.trim();
    if (trimmed.length === 0) {
      return { ok: false, reason: 'bad_item' };
    }
    appendItem(items, trimmed);
  }

  return { ok: true, items };
}

function extractValidatedRequestIds(
  body: Record<string, unknown>
): ValidatedIdsInput {
  const idsProp = safeOwnProp(body, 'ids');
  if (!idsProp.ok || !idsProp.present) {
    return {
      ok: false,
      error: `Provide ids as an array of up to ${MAX_MY_WATCHES_IDS} review request UUIDs.`,
    };
  }

  const checked = validateCleanStringIdArray(idsProp.value);
  if (!checked.ok) {
    if (checked.reason === 'too_many') {
      return {
        ok: false,
        error: `Provide at most ${MAX_MY_WATCHES_IDS} review request UUIDs.`,
      };
    }
    if (checked.reason === 'bad_item') {
      return {
        ok: false,
        error: 'Every entry in ids must be a valid review request UUID.',
      };
    }
    return {
      ok: false,
      error: `Provide ids as an array of up to ${MAX_MY_WATCHES_IDS} review request UUIDs.`,
    };
  }

  return { ok: true, ids: checked.items };
}

function validateWatchedIdsResult(
  rawResult: unknown
): ValidatedWatchedIdsResult | null {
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
    const error = cleanedError || DEFAULT_LOOKUP_ERROR_MESSAGE;

    return { ok: false, status, code, error };
  }

  const watchedIdsProp = safeOwnProp(rawResult, 'watchedIds');
  if (!watchedIdsProp.ok || !watchedIdsProp.present) {
    return null;
  }

  const checked = validateCleanStringIdArray(watchedIdsProp.value);
  if (!checked.ok) {
    return null;
  }

  return { ok: true, watchedIds: checked.items };
}

export function OPTIONS(_request?: Request) {
  try {
    const headers = buildRuntimeMyWatchesHeaders();
    return new NextResponse(null, {
      status: 204,
      headers,
    });
  } catch (error) {
    safeLogError(
      'unexpected error handling my watches OPTIONS',
      undefined,
      error
    );
    return internalErrorResponse();
  }
}

export async function POST(request: NextRequest) {
  let responseHeaders: Record<string, string> = sanitizeFallbackHeaders();
  try {
    responseHeaders = buildRuntimeMyWatchesHeaders();

    const rawAuth: unknown = await authenticateReviewRequestUser(
      request,
      'check watched review requests',
      { ...responseHeaders }
    );
    const auth = validateAuthEnvelope(rawAuth);
    if (auth.kind === 'malformed') {
      safeLogError('malformed response from authenticateReviewRequestUser');
      return internalErrorResponse(responseHeaders);
    }
    if (auth.kind === 'rejected') {
      return ensurePrivateNoStore(auth.response, responseHeaders);
    }

    const rawLimit: unknown = checkReviewRequestMyWatchesRateLimit(auth.userId);
    const limit = normalizeRateLimitEnvelope(rawLimit);
    if (!limit) {
      safeLogError(
        'malformed response from checkReviewRequestMyWatchesRateLimit'
      );
      return internalErrorResponse(responseHeaders);
    }
    if (!limit.allowed) {
      return safeRateLimitExceededResponse(responseHeaders, limit);
    }
    responseHeaders = mergeRateLimitHeadersInto(responseHeaders, limit);

    const rawParsedBody: unknown = await readBoundedJsonBody(
      request,
      MAX_MY_WATCHES_BODY_BYTES
    );
    const parsedBody = validateParsedBodyEnvelope(rawParsedBody);
    if (parsedBody.kind === 'malformed') {
      safeLogError('malformed response from readBoundedJsonBody');
      return internalErrorResponse(responseHeaders);
    }
    if (parsedBody.kind === 'too_large') {
      return safePayloadTooLargeResponse(responseHeaders);
    }
    if (parsedBody.kind === 'invalid_json') {
      return safeJsonApiError(
        400,
        'Invalid JSON body.',
        undefined,
        responseHeaders
      );
    }

    const idsInput = extractValidatedRequestIds(parsedBody.value);
    if (!idsInput.ok) {
      return invalidIdsResponse(idsInput.error, responseHeaders);
    }

    const rawResult: unknown = await listCallerWatchedRequestIds(
      { userId: auth.userId },
      idsInput.ids
    );
    const result = validateWatchedIdsResult(rawResult);
    if (!result) {
      safeLogError('malformed response from listCallerWatchedRequestIds');
      return internalErrorResponse(responseHeaders);
    }

    if (!result.ok) {
      return NextResponse.json(
        { ok: false, code: result.code, error: result.error },
        {
          status: result.status,
          headers: sanitizeFallbackHeaders(responseHeaders),
        }
      );
    }

    return NextResponse.json(
      {
        ok: true,
        watched_ids: result.watchedIds,
      },
      {
        status: 200,
        headers: sanitizeFallbackHeaders(responseHeaders),
      }
    );
  } catch (error) {
    safeLogError('unexpected error handling my watches POST', undefined, error);
    return internalErrorResponse(responseHeaders);
  }
}
