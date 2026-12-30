import { NextRequest, NextResponse } from 'next/server';
import {
  HAS_CONTROL_CHAR_RE,
  HAS_LONE_SURROGATE_RE,
  UNSAFE_OBJECT_KEYS,
  isPlainRecord,
  safeIsArray,
  sanitizeInlineText,
  setSafeOwnProperty,
} from '@/lib/client-guards';
import { createLogger, serializeError } from '@/lib/logger';
import {
  buildPublicPolicyRateLimitHeaders,
  buildRateLimitHeaders,
  payloadTooLargeResponse,
  rateLimitExceededResponse,
  readBoundedJsonBody,
} from '@/server/rate/api-handler';
import {
  BUSINESS_REVIEW_REPLY_RATE_LIMIT,
  BUSINESS_REVIEW_REPLY_WINDOW_SECONDS,
  authenticateBusinessUser,
  buildBusinessApiResponseHeaders,
  checkBusinessReviewReplyRateLimit,
  getBusinessesAdminClient,
  replyToBusinessReview,
} from '@/server/rate/businesses';
import { isValidUuid } from '@/server/rate/place-photos';

const log = createLogger('api.business.reviews.reply');
const METHODS = 'POST, OPTIONS';
const MAX_REPLY_BODY_BYTES = 12_288;
const MAX_REVIEW_ID_LENGTH = 64;
const MAX_USER_ID_LENGTH = 128;
const MAX_HEADER_NAME_LENGTH = 128;
const MAX_COPIED_HEADER_VALUE_LENGTH = 512;
const MAX_ERROR_MESSAGE_LENGTH = 240;
const MAX_REVIEW_TEXT_LENGTH = 16_384;
const MAX_TIMESTAMP_LENGTH = 64;
const MIN_RETRY_AFTER_SECONDS = 1;
const MAX_RETRY_AFTER_SECONDS = 86_400;

const HTTP_HEADER_NAME_RE = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;
const PRINTABLE_ASCII_HEADER_VALUE_RE = /^[\x20-\x7E]+$/;
const SAFE_ERROR_CODE_RE = /^[A-Za-z0-9_]{1,64}$/;

const EXPOSED_MUTATION_HEADERS =
  'RateLimit-Limit, RateLimit-Remaining, RateLimit-Reset, RateLimit-Policy, Retry-After';

const FALLBACK_NO_STORE_HEADERS: Readonly<Record<string, string>> =
  Object.freeze({
    'Cache-Control': 'private, no-store',
    Vary: 'Origin',
    'X-Content-Type-Options': 'nosniff',
  });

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

const POST_SKIP_BASE_HEADERS: ReadonlySet<string> = new Set([
  ...FORBIDDEN_OVERRIDE_HEADERS,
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
  readonly windowSeconds: number;
}

interface NormalizedServiceError {
  readonly status: number;
  readonly error: string;
  readonly code: string;
}

interface ValidatedReviewPayload {
  readonly id: string;
  readonly seller_reply: string;
  readonly seller_reply_at: string;
}

type ValidatedAuthEnvelope =
  | { readonly kind: 'ok'; readonly userId: string }
  | { readonly kind: 'rejected'; readonly response: Response }
  | { readonly kind: 'malformed' };

type ValidatedBodyEnvelope =
  | { readonly kind: 'ok'; readonly payload: Record<string, unknown> }
  | { readonly kind: 'too_large' }
  | { readonly kind: 'invalid_body' }
  | { readonly kind: 'malformed' };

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

function copySanitizedHeaders(
  source: unknown,
  target: Record<string, string>,
  options: {
    readonly allowOriginEcho: boolean;
    readonly expectedOrigin?: string | null;
    readonly skipKeys?: ReadonlySet<string>;
  }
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
      options.skipKeys?.has(lower)
    ) {
      continue;
    }
    const prop = safeOwnProp(source, key);
    if (!prop.ok || !prop.present || !isSafeHeaderValue(prop.value)) {
      continue;
    }
    if (lower === 'access-control-allow-origin') {
      const trimmed = prop.value.trim();
      if (!options.allowOriginEcho || trimmed === '*') {
        continue;
      }
      if (
        options.expectedOrigin !== undefined &&
        options.expectedOrigin !== null &&
        trimmed !== options.expectedOrigin
      ) {
        continue;
      }
    }
    if (
      lower === 'access-control-allow-credentials' &&
      !options.allowOriginEcho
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

function sanitizeFallbackHeaders(
  headers: Readonly<Record<string, string>>
): Record<string, string> {
  const sanitized: Record<string, string> = {};
  copySanitizedHeaders(headers, sanitized, {
    allowOriginEcho: true,
    skipKeys: FORBIDDEN_OVERRIDE_HEADERS,
  });
  setSafeOwnProperty(sanitized, 'Cache-Control', 'private, no-store');
  setSafeOwnProperty(sanitized, 'Vary', 'Origin');
  setSafeOwnProperty(sanitized, 'X-Content-Type-Options', 'nosniff');
  return sanitized;
}

function buildRouteHeaders(
  request: NextRequest,
  options: { readonly includeMutationRateLimitHeaders: boolean }
): {
  readonly headers: Record<string, string>;
  readonly origin: string | null;
  readonly originAllowed: boolean;
} {
  const rawCors: unknown = buildBusinessApiResponseHeaders(request, METHODS);
  if (!isStrictPlainRecord(rawCors)) {
    throw new Error('Malformed CORS header envelope');
  }
  const originProp = safeOwnProp(rawCors, 'origin');
  const originAllowedProp = safeOwnProp(rawCors, 'originAllowed');
  const rawHeadersProp = safeOwnProp(rawCors, 'headers');
  if (
    !originProp.ok ||
    !originProp.present ||
    (originProp.value !== null && typeof originProp.value !== 'string') ||
    !originAllowedProp.ok ||
    !originAllowedProp.present ||
    typeof originAllowedProp.value !== 'boolean' ||
    !rawHeadersProp.ok ||
    !rawHeadersProp.present ||
    !isStrictPlainRecord(rawHeadersProp.value)
  ) {
    throw new Error('Invalid CORS header envelope fields');
  }

  const origin = originProp.value;
  const originAllowed =
    origin === null
      ? originAllowedProp.value
      : originAllowedProp.value && isSafeHeaderValue(origin);
  const allowOriginEcho = origin !== null && originAllowed;

  const headers: Record<string, string> = {};
  copySanitizedHeaders(rawHeadersProp.value, headers, {
    allowOriginEcho,
    expectedOrigin: allowOriginEcho ? origin : null,
    skipKeys: options.includeMutationRateLimitHeaders
      ? POST_SKIP_BASE_HEADERS
      : FORBIDDEN_OVERRIDE_HEADERS,
  });

  if (options.includeMutationRateLimitHeaders) {
    const policyHeaders: unknown = buildPublicPolicyRateLimitHeaders(
      BUSINESS_REVIEW_REPLY_RATE_LIMIT,
      BUSINESS_REVIEW_REPLY_WINDOW_SECONDS
    );
    copySanitizedHeaders(policyHeaders, headers, {
      allowOriginEcho: false,
      skipKeys: RATE_LIMIT_MERGE_SKIP_HEADERS,
    });
    setSafeOwnProperty(
      headers,
      'Access-Control-Expose-Headers',
      EXPOSED_MUTATION_HEADERS
    );
  }

  setSafeOwnProperty(headers, 'Cache-Control', 'private, no-store');
  setSafeOwnProperty(headers, 'Vary', 'Origin');
  setSafeOwnProperty(headers, 'X-Content-Type-Options', 'nosniff');

  return { headers, origin, originAllowed };
}

function mergeRateLimitHeadersInto(
  headers: Record<string, string>,
  limit: NormalizedRateLimit
): Record<string, string> {
  const merged: Record<string, string> = { ...headers };
  const rlHeaders: unknown = buildRateLimitHeaders(limit);
  copySanitizedHeaders(rlHeaders, merged, {
    allowOriginEcho: false,
    skipKeys: RATE_LIMIT_MERGE_SKIP_HEADERS,
  });
  setSafeOwnProperty(
    merged,
    'Access-Control-Expose-Headers',
    EXPOSED_MUTATION_HEADERS
  );
  setSafeOwnProperty(merged, 'Cache-Control', 'private, no-store');
  setSafeOwnProperty(merged, 'Vary', 'Origin');
  setSafeOwnProperty(merged, 'X-Content-Type-Options', 'nosniff');
  return merged;
}

function internalErrorResponse(
  headers: Readonly<Record<string, string>> = FALLBACK_NO_STORE_HEADERS
): NextResponse {
  return NextResponse.json(
    { ok: false, error: 'Internal server error', code: 'INTERNAL_ERROR' },
    { status: 500, headers: sanitizeFallbackHeaders(headers) }
  );
}

function originNotAllowedResponse(
  headers: Record<string, string>
): NextResponse {
  return NextResponse.json(
    { ok: false, error: 'Origin not allowed', code: 'ORIGIN_NOT_ALLOWED' },
    { status: 403, headers }
  );
}

function invalidBodyResponse(headers: Record<string, string>): NextResponse {
  return NextResponse.json(
    { ok: false, error: 'Invalid request body', code: 'INVALID_BODY' },
    { status: 400, headers }
  );
}

function safeIsResponse(value: unknown): value is Response {
  try {
    return value instanceof Response;
  } catch {
    return false;
  }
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
  exposeMutationHeaders: boolean
): void {
  headerTarget.set('Cache-Control', 'private, no-store');
  headerTarget.set('Vary', 'Origin');
  headerTarget.set('X-Content-Type-Options', 'nosniff');
  if (headerTarget.get('Access-Control-Allow-Origin') === '*') {
    headerTarget.delete('Access-Control-Allow-Origin');
  }
  if (exposeMutationHeaders) {
    headerTarget.set('Access-Control-Expose-Headers', EXPOSED_MUTATION_HEADERS);
  }
}

function ensurePrivateNoStore(
  response: unknown,
  options: {
    readonly fallbackHeaders: Record<string, string>;
    readonly exposeMutationHeaders: boolean;
  }
): Response {
  if (!safeIsResponse(response)) {
    return internalErrorResponse(options.fallbackHeaders);
  }
  const status = safeReadHttpStatus(response, 400, 599);
  if (status === null) {
    return internalErrorResponse(options.fallbackHeaders);
  }
  try {
    applySecurityResponseHeaders(
      response.headers,
      options.exposeMutationHeaders
    );
    return response;
  } catch {
    try {
      const clonedHeaders = new Headers(response.headers);
      applySecurityResponseHeaders(
        clonedHeaders,
        options.exposeMutationHeaders
      );
      return new NextResponse(response.body, {
        status,
        headers: clonedHeaders,
      });
    } catch {
      return internalErrorResponse(options.fallbackHeaders);
    }
  }
}

async function resolveReviewIdParam(
  context: { params: Promise<{ reviewId: string }> } | undefined
): Promise<
  { readonly ok: true; readonly reviewId: string } | { readonly ok: false }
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

    const rawReviewIdProp = safeOwnProp(resolved, 'reviewId');
    if (
      !rawReviewIdProp.ok ||
      !rawReviewIdProp.present ||
      typeof rawReviewIdProp.value !== 'string'
    ) {
      return { ok: false };
    }

    const rawReviewId = rawReviewIdProp.value;
    if (
      rawReviewId.length === 0 ||
      rawReviewId.length > MAX_REVIEW_ID_LENGTH ||
      HAS_CONTROL_CHAR_RE.test(rawReviewId) ||
      HAS_LONE_SURROGATE_RE.test(rawReviewId)
    ) {
      return { ok: false };
    }

    const reviewId = rawReviewId.trim();
    if (!isValidUuid(reviewId)) {
      return { ok: false };
    }
    return { ok: true, reviewId };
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
  return { kind: 'ok', userId: trimmedUserId };
}

function clampRetryAfterSeconds(raw: unknown, fallback: number): number {
  if (typeof raw !== 'number' || !Number.isFinite(raw) || raw <= 0) {
    return fallback;
  }
  const rounded = Math.ceil(raw);
  if (!Number.isFinite(rounded) || rounded < MIN_RETRY_AFTER_SECONDS) {
    return fallback;
  }
  return Math.min(MAX_RETRY_AFTER_SECONDS, rounded);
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
  if (!Number.isFinite(deltaSeconds) || deltaSeconds <= 0) {
    return null;
  }
  return clampRetryAfterSeconds(
    deltaSeconds,
    BUSINESS_REVIEW_REPLY_WINDOW_SECONDS
  );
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
  const windowProp = safeOwnProp(rawLimit, 'windowSeconds');
  if (
    !limitProp.ok ||
    !remainingProp.ok ||
    !resetProp.ok ||
    !resetAtProp.ok ||
    !retryAfterProp.ok ||
    !windowProp.ok
  ) {
    return null;
  }

  const safeLimit =
    typeof limitProp.value === 'number' &&
    Number.isFinite(limitProp.value) &&
    limitProp.value >= 1
      ? Math.min(100_000, Math.floor(limitProp.value))
      : BUSINESS_REVIEW_REPLY_RATE_LIMIT;

  const rawRemaining =
    typeof remainingProp.value === 'number' &&
    Number.isFinite(remainingProp.value)
      ? Math.max(0, Math.min(safeLimit, Math.floor(remainingProp.value)))
      : 0;
  const safeRemaining = Object.is(rawRemaining, -0) ? 0 : rawRemaining;

  const derivedFromResetAt = resetAtProp.present
    ? deriveResetSecondsFromResetAt(resetAtProp.value)
    : null;
  const fallbackResetSeconds =
    derivedFromResetAt ?? BUSINESS_REVIEW_REPLY_WINDOW_SECONDS;
  const safeResetSeconds = clampRetryAfterSeconds(
    resetProp.value,
    fallbackResetSeconds
  );
  const safeRetryAfterSeconds = clampRetryAfterSeconds(
    retryAfterProp.value,
    safeResetSeconds
  );
  const safeWindowSeconds =
    typeof windowProp.value === 'number' &&
    Number.isFinite(windowProp.value) &&
    windowProp.value >= 1
      ? Math.min(MAX_RETRY_AFTER_SECONDS, Math.floor(windowProp.value))
      : BUSINESS_REVIEW_REPLY_WINDOW_SECONDS;

  return {
    allowed: allowedProp.value,
    limit: safeLimit,
    remaining: safeRemaining,
    resetSeconds: safeResetSeconds,
    retryAfterSeconds: safeRetryAfterSeconds,
    windowSeconds: safeWindowSeconds,
  };
}

function validateBodyEnvelope(rawBodyResult: unknown): ValidatedBodyEnvelope {
  if (!isStrictPlainRecord(rawBodyResult)) {
    return { kind: 'malformed' };
  }
  const tooLargeProp = safeOwnProp(rawBodyResult, 'tooLarge');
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
  const valueProp = safeOwnProp(rawBodyResult, 'value');
  if (!valueProp.ok) {
    return { kind: 'malformed' };
  }
  if (!valueProp.present || !isStrictPlainRecord(valueProp.value)) {
    return { kind: 'invalid_body' };
  }
  return { kind: 'ok', payload: valueProp.value };
}

function normalizeServiceError(
  result: Record<string, unknown>,
  fallbackError: string,
  fallbackCode: string,
  fallbackStatus = 500
): NormalizedServiceError {
  const statusProp = safeOwnProp(result, 'status');
  const status =
    statusProp.ok &&
    statusProp.present &&
    typeof statusProp.value === 'number' &&
    !Object.is(statusProp.value, -0) &&
    Number.isSafeInteger(statusProp.value) &&
    statusProp.value >= 400 &&
    statusProp.value <= 599
      ? statusProp.value
      : fallbackStatus;

  const errorProp = safeOwnProp(result, 'error');
  const cleanedError =
    errorProp.ok && errorProp.present && typeof errorProp.value === 'string'
      ? sanitizeInlineText(errorProp.value, MAX_ERROR_MESSAGE_LENGTH, true)
      : '';
  const error = cleanedError || fallbackError;

  const codeProp = safeOwnProp(result, 'code');
  let code = fallbackCode;
  if (
    codeProp.ok &&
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

  return { status, error, code };
}

function isSafeNonEmptyString(
  value: unknown,
  maxLength: number
): value is string {
  return (
    typeof value === 'string' &&
    value.length > 0 &&
    value.length <= maxLength &&
    !HAS_CONTROL_CHAR_RE.test(value) &&
    !HAS_LONE_SURROGATE_RE.test(value) &&
    value.trim().length > 0
  );
}

function validateReviewPayload(
  rawReview: unknown
): ValidatedReviewPayload | null {
  if (!isStrictPlainRecord(rawReview)) {
    return null;
  }
  const idProp = safeOwnProp(rawReview, 'id');
  const sellerReplyProp = safeOwnProp(rawReview, 'seller_reply');
  const sellerReplyAtProp = safeOwnProp(rawReview, 'seller_reply_at');
  if (
    !idProp.ok ||
    !idProp.present ||
    !isSafeNonEmptyString(idProp.value, MAX_USER_ID_LENGTH) ||
    !sellerReplyProp.ok ||
    !sellerReplyProp.present ||
    !isSafeNonEmptyString(sellerReplyProp.value, MAX_REVIEW_TEXT_LENGTH) ||
    !sellerReplyAtProp.ok ||
    !sellerReplyAtProp.present ||
    !isSafeNonEmptyString(sellerReplyAtProp.value, MAX_TIMESTAMP_LENGTH)
  ) {
    return null;
  }

  return {
    id: idProp.value,
    seller_reply: sellerReplyProp.value,
    seller_reply_at: sellerReplyAtProp.value,
  };
}

export async function OPTIONS(request: NextRequest) {
  let headers: Record<string, string> = { ...FALLBACK_NO_STORE_HEADERS };
  try {
    const cors = buildRouteHeaders(request, {
      includeMutationRateLimitHeaders: false,
    });
    headers = cors.headers;
    if (cors.origin !== null && !cors.originAllowed) {
      return originNotAllowedResponse(headers);
    }
    return new NextResponse(null, { status: 204, headers });
  } catch (error) {
    safeLogError(
      'unexpected error handling business review reply OPTIONS',
      undefined,
      error
    );
    return internalErrorResponse(headers);
  }
}

export async function POST(
  request: NextRequest,
  context: { params: Promise<{ reviewId: string }> }
) {
  let headers: Record<string, string> = { ...FALLBACK_NO_STORE_HEADERS };
  let cleanReviewId = '';

  try {
    const cors = buildRouteHeaders(request, {
      includeMutationRateLimitHeaders: true,
    });
    headers = cors.headers;
    if (cors.origin !== null && !cors.originAllowed) {
      return originNotAllowedResponse(headers);
    }

    const paramsResult = await resolveReviewIdParam(context);
    if (!paramsResult.ok) {
      return NextResponse.json(
        { ok: false, error: 'Invalid reviewId.', code: 'INVALID_REVIEW_ID' },
        { status: 400, headers }
      );
    }
    cleanReviewId = paramsResult.reviewId;

    const rawAuth: unknown = await authenticateBusinessUser(
      request,
      'reply to customer review as verified business',
      headers
    );
    const auth = validateAuthEnvelope(rawAuth);
    if (auth.kind === 'malformed') {
      safeLogError('malformed response from authenticateBusinessUser', {
        reviewId: cleanReviewId,
      });
      return internalErrorResponse(headers);
    }
    if (auth.kind === 'rejected') {
      return ensurePrivateNoStore(auth.response, {
        fallbackHeaders: headers,
        exposeMutationHeaders: true,
      });
    }

    const rawLimit: unknown = checkBusinessReviewReplyRateLimit(auth.userId);
    const limit = normalizeRateLimitEnvelope(rawLimit);
    if (!limit) {
      safeLogError(
        'malformed response from checkBusinessReviewReplyRateLimit',
        {
          reviewId: cleanReviewId,
        }
      );
      return internalErrorResponse(headers);
    }
    if (!limit.allowed) {
      return ensurePrivateNoStore(
        rateLimitExceededResponse(
          'Too many review reply requests. Please wait before trying again.',
          headers,
          limit.retryAfterSeconds,
          limit
        ),
        { fallbackHeaders: headers, exposeMutationHeaders: true }
      );
    }
    headers = mergeRateLimitHeadersInto(headers, limit);

    const rawBodyResult: unknown = await readBoundedJsonBody(
      request,
      MAX_REPLY_BODY_BYTES
    );
    const bodyEnvelope = validateBodyEnvelope(rawBodyResult);
    if (bodyEnvelope.kind === 'malformed') {
      safeLogError('malformed response from readBoundedJsonBody', {
        reviewId: cleanReviewId,
      });
      return internalErrorResponse(headers);
    }
    if (bodyEnvelope.kind === 'too_large') {
      return ensurePrivateNoStore(payloadTooLargeResponse(headers), {
        fallbackHeaders: headers,
        exposeMutationHeaders: true,
      });
    }
    if (bodyEnvelope.kind === 'invalid_body') {
      return invalidBodyResponse(headers);
    }

    const businessIdProp = safeOwnProp(bodyEnvelope.payload, 'business_id');
    const sellerReplyProp = safeOwnProp(bodyEnvelope.payload, 'seller_reply');
    if (!businessIdProp.ok || !sellerReplyProp.ok) {
      return invalidBodyResponse(headers);
    }

    const adminClient = getBusinessesAdminClient();
    if (
      !adminClient ||
      typeof adminClient !== 'object' ||
      safeIsArray(adminClient)
    ) {
      return NextResponse.json(
        {
          ok: false,
          error: 'Business review reply service is not configured yet.',
          code: 'schema_unavailable',
        },
        { status: 503, headers }
      );
    }

    const replyInput = Object.create(null) as {
      business_id?: unknown;
      seller_reply: unknown;
    };
    setSafeOwnProperty(
      replyInput,
      'business_id',
      businessIdProp.present ? businessIdProp.value : undefined
    );
    setSafeOwnProperty(
      replyInput,
      'seller_reply',
      sellerReplyProp.present ? sellerReplyProp.value : undefined
    );

    const rawResult: unknown = await replyToBusinessReview(
      adminClient,
      auth.userId,
      cleanReviewId,
      replyInput
    );
    if (!isStrictPlainRecord(rawResult)) {
      safeLogError('malformed response from replyToBusinessReview', {
        reviewId: cleanReviewId,
      });
      return internalErrorResponse(headers);
    }
    const okProp = safeOwnProp(rawResult, 'ok');
    if (!okProp.ok || !okProp.present || typeof okProp.value !== 'boolean') {
      safeLogError('missing or invalid ok flag from replyToBusinessReview', {
        reviewId: cleanReviewId,
      });
      return internalErrorResponse(headers);
    }

    if (!okProp.value) {
      const errResult = normalizeServiceError(
        rawResult,
        'Failed to post business review reply.',
        'REVIEW_REPLY_FAILED'
      );
      return NextResponse.json(
        { ok: false, error: errResult.error, code: errResult.code },
        { status: errResult.status, headers }
      );
    }

    const reviewProp = safeOwnProp(rawResult, 'review');
    const review =
      reviewProp.ok && reviewProp.present
        ? validateReviewPayload(reviewProp.value)
        : null;
    if (!review) {
      safeLogError('invalid review payload from replyToBusinessReview', {
        reviewId: cleanReviewId,
      });
      return internalErrorResponse(headers);
    }

    return NextResponse.json(
      { ok: true, data: { review } },
      { status: 200, headers }
    );
  } catch (error) {
    safeLogError(
      'unexpected error posting business review reply',
      { reviewId: cleanReviewId || undefined },
      error
    );
    return internalErrorResponse(headers);
  }
}
