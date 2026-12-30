import { NextRequest, NextResponse } from 'next/server';
import {
  HAS_CONTROL_CHAR_RE,
  HAS_LONE_SURROGATE_RE,
  UNSAFE_OBJECT_KEYS,
  appendItem,
  isPlainRecord,
  safeIsArray,
  sanitizeInlineText,
  setSafeOwnProperty,
} from '@/lib/client-guards';
import {
  cancelStreamReaderBestEffort,
  cancelUnreadResponseBody,
  releaseStreamReaderLockBestEffort,
} from '@/lib/fetch-response';
import { createLogger, serializeError } from '@/lib/logger';
import {
  PUBLIC_API_CORS_HEADERS,
  buildPublicPolicyRateLimitHeaders,
  buildRateLimitHeaders,
  jsonApiError,
  payloadTooLargeResponse,
  rateLimitExceededResponse,
} from '@/server/rate/api-handler';
import type { AuthenticatedRateRequest } from '@/server/rate/request-auth';
import {
  REVIEW_REQUEST_WATCH_RATE_LIMIT,
  REVIEW_REQUEST_WATCH_WINDOW_SECONDS,
  authenticateReviewRequestUser,
  checkReviewRequestWatchRateLimit,
  isValidUuid,
  toggleReviewRequestWatch,
} from '@/server/rate/review-requests';

const log = createLogger('api.requests.watch');
const MAX_WATCH_BODY_BYTES = 2_048;
const MAX_WATCH_BODY_CHUNKS = 256;
const BODY_READ_TIMEOUT_MS = 5_000;
const MAX_CONTENT_LENGTH_HEADER_CHARS = 32;
const MAX_REQUEST_ID_LENGTH = 64;
const MAX_USER_ID_LENGTH = 128;
const MAX_EMAIL_LENGTH = 320;
const MAX_HEADER_NAME_LENGTH = 128;
const MAX_COPIED_HEADER_VALUE_LENGTH = 512;
const MAX_ERROR_MESSAGE_LENGTH = 240;
const MAX_JSON_INSPECT_DEPTH = 8;
const MIN_RETRY_AFTER_SECONDS = 1;
const MAX_RETRY_AFTER_SECONDS = 86_400;

const CONTENT_LENGTH_DIGITS_RE = /^\d+$/;
const HTTP_HEADER_NAME_RE = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;
const PRINTABLE_ASCII_HEADER_VALUE_RE = /^[\x20-\x7E]+$/;
const SAFE_ERROR_CODE_RE = /^[A-Za-z0-9_]{1,64}$/;
const RATE_LIMIT_POLICY_VALUE_RE = /^\d{1,6};w=\d{1,5}$/;

const DEFAULT_ALLOW_HEADERS =
  'Content-Type, Authorization, X-Rate-Extension-Version';
const EXPOSED_WATCH_HEADERS =
  'RateLimit-Limit, RateLimit-Remaining, RateLimit-Reset, RateLimit-Policy, Retry-After';

const TYPED_ARRAY_BYTE_LENGTH_GETTER = Object.getOwnPropertyDescriptor(
  Object.getPrototypeOf(Uint8Array.prototype),
  'byteLength'
)?.get;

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

type ValidatedWatchResult =
  | {
      readonly ok: true;
      readonly requestId: string;
      readonly watching: boolean;
      readonly watcherCount: number | null;
    }
  | {
      readonly ok: false;
      readonly status: number;
      readonly code: string;
      readonly error: string;
    };

type BoundedOptionalBodyResult =
  | { readonly kind: 'ok'; readonly text: string }
  | { readonly kind: 'too_large' }
  | { readonly kind: 'invalid' };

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

function safeUnrefTimer(
  timerId: ReturnType<typeof setTimeout> | undefined
): void {
  try {
    (timerId as { unref?: () => unknown } | undefined)?.unref?.();
  } catch {
    // Ignore timer unref errors in non-Node or mocked timer environments.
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

function safeIsUint8Array(value: unknown): value is Uint8Array {
  try {
    return value instanceof Uint8Array;
  } catch {
    return false;
  }
}

function safeIsValidUuid(value: string): boolean {
  try {
    return isValidUuid(value) === true;
  } catch {
    return false;
  }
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
    if (!CONTENT_LENGTH_DIGITS_RE.test(value) || value.length > 6) return false;
    const parsed = Number(value);
    return Number.isSafeInteger(parsed) && parsed >= 1 && parsed <= 100_000;
  }
  if (lowerKey === 'ratelimit-remaining') {
    if (!CONTENT_LENGTH_DIGITS_RE.test(value) || value.length > 6) return false;
    const parsed = Number(value);
    return Number.isSafeInteger(parsed) && parsed >= 0 && parsed <= 100_000;
  }
  if (lowerKey === 'ratelimit-reset') {
    if (!CONTENT_LENGTH_DIGITS_RE.test(value) || value.length > 5) return false;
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
      String(REVIEW_REQUEST_WATCH_RATE_LIMIT)
    );
  }
  if (!existingLower.has('ratelimit-remaining')) {
    setSafeOwnProperty(
      target,
      'RateLimit-Remaining',
      String(REVIEW_REQUEST_WATCH_RATE_LIMIT)
    );
  }
  if (!existingLower.has('ratelimit-reset')) {
    setSafeOwnProperty(
      target,
      'RateLimit-Reset',
      String(REVIEW_REQUEST_WATCH_WINDOW_SECONDS)
    );
  }
  if (!existingLower.has('ratelimit-policy')) {
    setSafeOwnProperty(
      target,
      'RateLimit-Policy',
      `${REVIEW_REQUEST_WATCH_RATE_LIMIT};w=${REVIEW_REQUEST_WATCH_WINDOW_SECONDS}`
    );
  }
}

function applyRequiredWatchHeaders(target: Record<string, string>): void {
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
  setSafeOwnProperty(target, 'Access-Control-Allow-Methods', 'POST, OPTIONS');
  setSafeOwnProperty(
    target,
    'Access-Control-Expose-Headers',
    EXPOSED_WATCH_HEADERS
  );
  setSafeOwnProperty(target, 'Cache-Control', 'private, no-store');
  setSafeOwnProperty(target, 'Vary', 'Origin');
  setSafeOwnProperty(target, 'X-Content-Type-Options', 'nosniff');
}

function createStaticWatchRouteHeaders(): Record<string, string> {
  const headers: Record<string, string> = {};
  copySanitizedHeaders(
    PUBLIC_API_CORS_HEADERS,
    headers,
    BASE_CORS_SKIP_HEADERS
  );
  applyDefaultPolicyRateLimitHeaders(headers);
  applyRequiredWatchHeaders(headers);
  return headers;
}

const WATCH_ROUTE_HEADERS: Readonly<Record<string, string>> = Object.freeze(
  createStaticWatchRouteHeaders()
);

function buildRuntimeWatchHeaders(): Record<string, string> {
  const headers: Record<string, string> = {};
  copySanitizedHeaders(
    PUBLIC_API_CORS_HEADERS,
    headers,
    BASE_CORS_SKIP_HEADERS
  );
  const policyHeaders: unknown = buildPublicPolicyRateLimitHeaders(
    REVIEW_REQUEST_WATCH_RATE_LIMIT,
    REVIEW_REQUEST_WATCH_WINDOW_SECONDS
  );
  copySanitizedHeaders(
    policyHeaders,
    headers,
    RATE_LIMIT_MERGE_SKIP_HEADERS,
    true
  );
  applyDefaultPolicyRateLimitHeaders(headers);
  applyRequiredWatchHeaders(headers);
  return headers;
}

function sanitizeFallbackHeaders(
  headers?: Readonly<Record<string, string>>
): Record<string, string> {
  const sanitized: Record<string, string> = {};
  copySanitizedHeaders(
    WATCH_ROUTE_HEADERS,
    sanitized,
    FALLBACK_COPY_SKIP_HEADERS,
    true
  );
  if (headers && headers !== WATCH_ROUTE_HEADERS) {
    copySanitizedHeaders(headers, sanitized, FALLBACK_COPY_SKIP_HEADERS, true);
  }
  applyDefaultPolicyRateLimitHeaders(sanitized);
  applyRequiredWatchHeaders(sanitized);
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
  const rlHeaders: unknown = buildRateLimitHeaders(limit);
  copySanitizedHeaders(rlHeaders, merged, RATE_LIMIT_MERGE_SKIP_HEADERS, true);
  applyDefaultPolicyRateLimitHeaders(merged);
  applyRequiredWatchHeaders(merged);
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

function applySecurityResponseHeaders(
  headerTarget: Headers,
  retryAfterSeconds?: number
): void {
  headerTarget.set('Access-Control-Allow-Origin', '*');
  headerTarget.set('Access-Control-Expose-Headers', EXPOSED_WATCH_HEADERS);
  headerTarget.set('Cache-Control', 'private, no-store');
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
    return internalErrorResponse(fallbackHeaders);
  }
  const status = safeReadHttpStatus(response, 400, 599);
  if (status === null) {
    return internalErrorResponse(fallbackHeaders);
  }
  try {
    applySecurityResponseHeaders(response.headers, retryAfterSeconds);
    return response;
  } catch {
    try {
      const clonedHeaders = new Headers(response.headers);
      applySecurityResponseHeaders(clonedHeaders, retryAfterSeconds);
      return new NextResponse(response.body, {
        status,
        headers: clonedHeaders,
      });
    } catch {
      return internalErrorResponse(fallbackHeaders);
    }
  }
}

async function resolveRequestIdParam(
  context: { params: Promise<{ id: string }> } | undefined
): Promise<
  { readonly ok: true; readonly requestId: string } | { readonly ok: false }
> {
  try {
    if (!isStrictPlainRecord(context)) {
      return { ok: false };
    }
    const paramsProp = safeOwnProp(context, 'params');
    if (
      !paramsProp.ok ||
      !paramsProp.present ||
      paramsProp.value === null ||
      paramsProp.value === undefined
    ) {
      return { ok: false };
    }

    const resolved: unknown = await (paramsProp.value as Promise<unknown>);
    if (!isStrictPlainRecord(resolved)) {
      return { ok: false };
    }

    const rawIdProp = safeOwnProp(resolved, 'id');
    if (
      !rawIdProp.ok ||
      !rawIdProp.present ||
      typeof rawIdProp.value !== 'string'
    ) {
      return { ok: false };
    }

    const rawId = rawIdProp.value;
    if (
      rawId.length === 0 ||
      rawId.length > MAX_REQUEST_ID_LENGTH ||
      HAS_CONTROL_CHAR_RE.test(rawId) ||
      HAS_LONE_SURROGATE_RE.test(rawId)
    ) {
      return { ok: false };
    }

    const requestId = rawId.trim();
    if (!safeIsValidUuid(requestId)) {
      return { ok: false };
    }
    return { ok: true, requestId };
  } catch {
    return { ok: false };
  }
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
      : REVIEW_REQUEST_WATCH_RATE_LIMIT;

  const rawRemaining =
    typeof remainingProp.value === 'number' &&
    Number.isFinite(remainingProp.value)
      ? Math.max(0, Math.min(safeLimit, Math.floor(remainingProp.value)))
      : 0;
  const safeRemaining = Object.is(rawRemaining, -0) ? 0 : rawRemaining;

  const derivedFromResetAt = resetAtProp.present
    ? deriveResetSecondsFromResetAt(resetAtProp.value)
    : null;
  const parsedRetryAfter = retryAfterProp.present
    ? parseClampedPositiveSeconds(retryAfterProp.value)
    : null;
  const fallbackResetSeconds =
    derivedFromResetAt ??
    parsedRetryAfter ??
    REVIEW_REQUEST_WATCH_WINDOW_SECONDS;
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

function hasUnsafeOwnKeysDeep(
  value: unknown,
  maxDepth = MAX_JSON_INSPECT_DEPTH
): boolean {
  if (maxDepth < 0) return true;
  if (value === null || typeof value !== 'object') return false;
  if (safeIsArray(value)) {
    for (let i = 0; i < value.length; i += 1) {
      if (hasUnsafeOwnKeysDeep(value[i], maxDepth - 1)) {
        return true;
      }
    }
    return false;
  }
  if (safeHasUnsafeOwnKey(value)) {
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
    if (UNSAFE_OBJECT_KEYS.has(key.toLowerCase())) {
      return true;
    }
    const prop = safeOwnProp(value as Record<string, unknown>, key);
    if (!prop.ok) {
      return true;
    }
    if (prop.present && hasUnsafeOwnKeysDeep(prop.value, maxDepth - 1)) {
      return true;
    }
  }
  return false;
}

function validateWatchResultEnvelope(
  rawResult: unknown,
  expectedRequestId: string
): ValidatedWatchResult | null {
  if (!isStrictPlainRecord(rawResult)) {
    return null;
  }
  try {
    if (Object.hasOwn(rawResult, 'toJSON')) {
      return null;
    }
  } catch {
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

    const status =
      statusProp.present &&
      typeof statusProp.value === 'number' &&
      !Object.is(statusProp.value, -0) &&
      Number.isSafeInteger(statusProp.value) &&
      statusProp.value >= 400 &&
      statusProp.value <= 599
        ? statusProp.value
        : 500;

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
    const error = cleanedError || 'Unable to update watch status right now.';

    return { ok: false, status, code, error };
  }

  const requestIdProp = safeOwnProp(rawResult, 'requestId');
  const watchingProp = safeOwnProp(rawResult, 'watching');
  const watcherCountProp = safeOwnProp(rawResult, 'watcherCount');
  if (
    !requestIdProp.ok ||
    !requestIdProp.present ||
    typeof requestIdProp.value !== 'string' ||
    requestIdProp.value.length === 0 ||
    requestIdProp.value.length > MAX_REQUEST_ID_LENGTH ||
    HAS_CONTROL_CHAR_RE.test(requestIdProp.value) ||
    HAS_LONE_SURROGATE_RE.test(requestIdProp.value)
  ) {
    return null;
  }
  const normalizedResultId = requestIdProp.value.trim();
  if (
    !safeIsValidUuid(normalizedResultId) ||
    normalizedResultId.toLowerCase() !== expectedRequestId.toLowerCase()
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

  if (!watcherCountProp.ok || !watcherCountProp.present) {
    return null;
  }
  let watcherCount: number | null;
  if (watcherCountProp.value === null) {
    watcherCount = null;
  } else if (
    typeof watcherCountProp.value === 'number' &&
    !Object.is(watcherCountProp.value, -0) &&
    Number.isSafeInteger(watcherCountProp.value) &&
    watcherCountProp.value >= 0
  ) {
    watcherCount = watcherCountProp.value;
  } else {
    return null;
  }

  return {
    ok: true,
    requestId: normalizedResultId,
    watching: watchingProp.value,
    watcherCount,
  };
}

async function readBoundedOptionalBodyText(
  request: Request,
  maxBytes: number
): Promise<BoundedOptionalBodyResult> {
  if (request === null || typeof request !== 'object' || safeIsArray(request)) {
    return { kind: 'invalid' };
  }
  const safeMaxBytes =
    typeof maxBytes === 'number' &&
    Number.isSafeInteger(maxBytes) &&
    maxBytes >= 1
      ? maxBytes
      : MAX_WATCH_BODY_BYTES;

  let rawContentLength: unknown = null;
  try {
    const reqHeaders = request.headers;
    if (
      reqHeaders === null ||
      typeof reqHeaders !== 'object' ||
      typeof reqHeaders.get !== 'function'
    ) {
      return { kind: 'invalid' };
    }
    rawContentLength = reqHeaders.get('content-length');
  } catch {
    return { kind: 'invalid' };
  }
  if (rawContentLength !== null && rawContentLength !== undefined) {
    if (typeof rawContentLength !== 'string') {
      cancelUnreadResponseBody(request);
      return { kind: 'invalid' };
    }
    if (rawContentLength !== '') {
      if (!CONTENT_LENGTH_DIGITS_RE.test(rawContentLength)) {
        cancelUnreadResponseBody(request);
        return { kind: 'invalid' };
      }
      const declared = Number(rawContentLength);
      if (!Number.isSafeInteger(declared) || declared > safeMaxBytes) {
        cancelUnreadResponseBody(request);
        return { kind: 'too_large' };
      }
      if (rawContentLength.length > MAX_CONTENT_LENGTH_HEADER_CHARS) {
        cancelUnreadResponseBody(request);
        return { kind: 'invalid' };
      }
    }
  }

  let bodyUsed = false;
  try {
    bodyUsed = request.bodyUsed === true;
  } catch {
    return { kind: 'invalid' };
  }
  if (bodyUsed) {
    return { kind: 'invalid' };
  }

  let body: ReadableStream<Uint8Array> | null;
  try {
    const rawBody: unknown = request.body;
    if (rawBody === null || rawBody === undefined) {
      body = null;
    } else if (typeof rawBody === 'object' && !safeIsArray(rawBody)) {
      body = rawBody as ReadableStream<Uint8Array>;
    } else {
      return { kind: 'invalid' };
    }
  } catch {
    return { kind: 'invalid' };
  }

  if (body) {
    let reader: ReadableStreamDefaultReader<Uint8Array>;
    let candidate: unknown;
    try {
      if (typeof body.getReader !== 'function') {
        return { kind: 'invalid' };
      }
      candidate = body.getReader();
      if (
        !candidate ||
        typeof candidate !== 'object' ||
        safeIsArray(candidate) ||
        typeof (candidate as { read?: unknown }).read !== 'function'
      ) {
        cancelStreamReaderBestEffort(
          candidate as { cancel?: () => unknown } | null | undefined
        );
        releaseStreamReaderLockBestEffort(
          candidate as { releaseLock?: () => unknown } | null | undefined
        );
        return { kind: 'invalid' };
      }
      reader = candidate as ReadableStreamDefaultReader<Uint8Array>;
    } catch {
      cancelStreamReaderBestEffort(
        candidate as { cancel?: () => unknown } | null | undefined
      );
      releaseStreamReaderLockBestEffort(
        candidate as { releaseLock?: () => unknown } | null | undefined
      );
      return { kind: 'invalid' };
    }

    const chunks: Uint8Array[] = [];
    let size = 0;
    let chunkCount = 0;
    let timedOut = false;
    let timerId: ReturnType<typeof setTimeout> | undefined;
    const timeoutPromise = new Promise<{ done: true; value: undefined }>(
      (resolve) => {
        timerId = setTimeout(() => {
          timedOut = true;
          resolve({ done: true, value: undefined });
          cancelStreamReaderBestEffort(reader);
        }, BODY_READ_TIMEOUT_MS);
        safeUnrefTimer(timerId);
      }
    );
    try {
      for (;;) {
        const readPromise = Promise.resolve(reader.read());
        void readPromise.catch(() => {});
        const step: unknown = await Promise.race([readPromise, timeoutPromise]);
        if (timedOut) {
          return { kind: 'invalid' };
        }
        if (!isStrictPlainRecord(step)) {
          cancelStreamReaderBestEffort(reader);
          return { kind: 'invalid' };
        }
        const doneProp = safeOwnProp(step, 'done');
        if (
          !doneProp.ok ||
          !doneProp.present ||
          typeof doneProp.value !== 'boolean'
        ) {
          cancelStreamReaderBestEffort(reader);
          return { kind: 'invalid' };
        }
        if (doneProp.value) break;

        chunkCount += 1;
        if (chunkCount > MAX_WATCH_BODY_CHUNKS) {
          cancelStreamReaderBestEffort(reader);
          return { kind: 'invalid' };
        }

        const valueProp = safeOwnProp(step, 'value');
        if (!valueProp.ok || !valueProp.present) {
          cancelStreamReaderBestEffort(reader);
          return { kind: 'invalid' };
        }
        const value = valueProp.value;
        if (!safeIsUint8Array(value)) {
          cancelStreamReaderBestEffort(reader);
          return { kind: 'invalid' };
        }
        let chunkLen: number;
        try {
          chunkLen =
            typeof TYPED_ARRAY_BYTE_LENGTH_GETTER === 'function'
              ? TYPED_ARRAY_BYTE_LENGTH_GETTER.call(value)
              : value.byteLength;
        } catch {
          cancelStreamReaderBestEffort(reader);
          return { kind: 'invalid' };
        }
        if (
          typeof chunkLen !== 'number' ||
          !Number.isSafeInteger(chunkLen) ||
          chunkLen < 0
        ) {
          cancelStreamReaderBestEffort(reader);
          return { kind: 'invalid' };
        }
        size += chunkLen;
        if (size > safeMaxBytes) {
          cancelStreamReaderBestEffort(reader);
          return { kind: 'too_large' };
        }
        if (chunkLen > 0) {
          let copy: Uint8Array;
          try {
            copy = new Uint8Array(chunkLen);
            copy.set(value);
          } catch {
            cancelStreamReaderBestEffort(reader);
            return { kind: 'invalid' };
          }
          appendItem(chunks, copy);
        }
      }
    } catch (error) {
      if (timedOut) {
        return { kind: 'invalid' };
      }
      cancelStreamReaderBestEffort(reader);
      throw error;
    } finally {
      if (timerId !== undefined) clearTimeout(timerId);
      releaseStreamReaderLockBestEffort(reader);
    }
    if (size === 0) {
      return { kind: 'ok', text: '' };
    }
    const bytes = new Uint8Array(size);
    let offset = 0;
    for (let i = 0; i < chunks.length; i += 1) {
      const chunk = chunks[i];
      if (!chunk) continue;
      bytes.set(chunk, offset);
      offset += chunk.byteLength;
    }
    try {
      return {
        kind: 'ok',
        text: new TextDecoder('utf-8', { fatal: true }).decode(bytes),
      };
    } catch {
      return { kind: 'invalid' };
    }
  }

  let hasTextFn = false;
  try {
    hasTextFn = typeof request.text === 'function';
  } catch {
    return { kind: 'invalid' };
  }
  if (!hasTextFn) {
    return { kind: 'invalid' };
  }

  let timedOut = false;
  let timerId: ReturnType<typeof setTimeout> | undefined;
  const timeoutPromise = new Promise<null>((resolve) => {
    timerId = setTimeout(() => {
      timedOut = true;
      resolve(null);
    }, BODY_READ_TIMEOUT_MS);
    safeUnrefTimer(timerId);
  });
  let text: unknown;
  try {
    const textPromise = Promise.resolve(request.text());
    void textPromise.catch(() => {});
    text = await Promise.race([textPromise, timeoutPromise]);
  } catch (error) {
    if (timedOut) {
      return { kind: 'invalid' };
    }
    throw error;
  } finally {
    if (timerId !== undefined) clearTimeout(timerId);
  }
  if (timedOut || typeof text !== 'string') {
    return { kind: 'invalid' };
  }
  if (
    text.length > safeMaxBytes ||
    new TextEncoder().encode(text).byteLength > safeMaxBytes
  ) {
    return { kind: 'too_large' };
  }
  return { kind: 'ok', text };
}

export function OPTIONS(_request?: Request) {
  try {
    const headers = buildRuntimeWatchHeaders();
    return new NextResponse(null, {
      status: 204,
      headers,
    });
  } catch (error) {
    safeLogError(
      'unexpected error handling review request watch OPTIONS',
      undefined,
      error
    );
    return internalErrorResponse();
  }
}

export async function POST(
  request: NextRequest,
  context: { params: Promise<{ id: string }> }
) {
  let requestId = '';
  let responseHeaders: Record<string, string> = sanitizeFallbackHeaders();

  try {
    responseHeaders = buildRuntimeWatchHeaders();

    const paramsResult = await resolveRequestIdParam(context);
    if (!paramsResult.ok) {
      return NextResponse.json(
        {
          ok: false,
          error: 'Invalid review request ID.',
          code: 'INVALID_ID',
        },
        { status: 400, headers: responseHeaders }
      );
    }
    requestId = paramsResult.requestId;

    const rawAuth: unknown = await authenticateReviewRequestUser(
      request,
      'watch a review request',
      { ...responseHeaders }
    );
    const auth = validateAuthEnvelope(rawAuth);
    if (auth.kind === 'malformed') {
      safeLogError('malformed response from authenticateReviewRequestUser', {
        requestId,
      });
      return internalErrorResponse(responseHeaders);
    }
    if (auth.kind === 'rejected') {
      return ensurePrivateNoStore(auth.response, responseHeaders);
    }

    const rawLimit: unknown = checkReviewRequestWatchRateLimit(auth.userId);
    const limit = normalizeRateLimitEnvelope(rawLimit);
    if (!limit) {
      safeLogError('malformed response from checkReviewRequestWatchRateLimit', {
        requestId,
      });
      return internalErrorResponse(responseHeaders);
    }
    if (!limit.allowed) {
      return ensurePrivateNoStore(
        rateLimitExceededResponse(
          'Too many watch updates. Please wait before trying again.',
          { ...responseHeaders },
          limit.retryAfterSeconds,
          { ...limit, windowSeconds: REVIEW_REQUEST_WATCH_WINDOW_SECONDS }
        ),
        responseHeaders,
        limit.retryAfterSeconds
      );
    }
    responseHeaders = mergeRateLimitHeadersInto(responseHeaders, limit);

    let desiredWatch: boolean | undefined;
    const rawBody = await readBoundedOptionalBodyText(
      request,
      MAX_WATCH_BODY_BYTES
    );
    if (rawBody.kind === 'too_large') {
      return ensurePrivateNoStore(
        payloadTooLargeResponse({ ...responseHeaders }),
        responseHeaders
      );
    }
    if (rawBody.kind === 'invalid') {
      return ensurePrivateNoStore(
        jsonApiError(400, 'Invalid request body.', undefined, responseHeaders),
        responseHeaders
      );
    }
    const trimmedBody = rawBody.text.trim();
    if (trimmedBody.length > 0) {
      let parsedValue: unknown;
      try {
        parsedValue = JSON.parse(trimmedBody) as unknown;
      } catch {
        return ensurePrivateNoStore(
          jsonApiError(400, 'Invalid JSON body.', undefined, responseHeaders),
          responseHeaders
        );
      }
      if (
        !isStrictPlainRecord(parsedValue) ||
        hasUnsafeOwnKeysDeep(parsedValue)
      ) {
        return ensurePrivateNoStore(
          jsonApiError(400, 'Invalid JSON body.', undefined, responseHeaders),
          responseHeaders
        );
      }
      const watchProp = safeOwnProp(parsedValue, 'watch');
      if (!watchProp.ok) {
        return ensurePrivateNoStore(
          jsonApiError(400, 'Invalid JSON body.', undefined, responseHeaders),
          responseHeaders
        );
      }
      if (watchProp.present) {
        if (typeof watchProp.value !== 'boolean') {
          return ensurePrivateNoStore(
            jsonApiError(
              400,
              'watch must be a boolean when provided.',
              undefined,
              responseHeaders
            ),
            responseHeaders
          );
        }
        desiredWatch = watchProp.value;
      }
    }

    const rawResult: unknown = await toggleReviewRequestWatch(
      { userId: auth.userId, email: auth.email, user: auth.user },
      requestId,
      desiredWatch === undefined ? undefined : { desiredWatch }
    );
    const result = validateWatchResultEnvelope(rawResult, requestId);
    if (!result) {
      safeLogError('malformed response from toggleReviewRequestWatch', {
        requestId,
      });
      return internalErrorResponse(responseHeaders);
    }

    if (!result.ok) {
      return NextResponse.json(
        { ok: false, code: result.code, error: result.error },
        { status: result.status, headers: responseHeaders }
      );
    }

    return NextResponse.json(
      {
        ok: true,
        request_id: result.requestId,
        watching: result.watching,
        watcher_count: result.watcherCount,
      },
      { status: 200, headers: responseHeaders }
    );
  } catch (error) {
    safeLogError(
      'unexpected error toggling review request watch',
      { requestId: requestId || undefined },
      error
    );
    return internalErrorResponse(responseHeaders);
  }
}
