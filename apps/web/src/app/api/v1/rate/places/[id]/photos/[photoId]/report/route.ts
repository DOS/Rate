import { NextRequest, NextResponse } from 'next/server';
import {
  HAS_CONTROL_CHAR_RE,
  HAS_LONE_SURROGATE_RE,
  UNSAFE_OBJECT_KEYS,
  isPlainRecord,
  safeIsArray,
  setSafeOwnProperty,
  sliceUtf16Safe,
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
  PLACE_PHOTO_REPORT_NOTE_MAX,
  PLACE_PHOTO_REPORT_RATE_LIMIT,
  PLACE_PHOTO_REPORT_REASONS,
  PLACE_PHOTO_REPORT_WINDOW_SECONDS,
  authenticatePlacePhotoUser,
  buildPlacePhotosResponseHeaders,
  checkPlacePhotoReportRateLimit,
  getPlacePhotosAdminClient,
  isSchemaUnavailablePlacePhotoFailure,
  isValidUuid,
  placePhotoPostgrestFailureStatus,
  sanitizePlacePhotoText,
  validatePlacePhotoPostgrestEnvelope,
  type PlacePhotoReportReason,
} from '@/server/rate/place-photos';

const log = createLogger('api.places.photos.report');
const REPORT_METHODS = 'POST, OPTIONS';
const MAX_REPORT_BODY_BYTES = 8_192;
const MAX_UUID_PARAM_LENGTH = 64;
const MAX_USER_ID_LENGTH = 128;
const MAX_REASON_LENGTH = 64;
const MAX_RAW_NOTE_LENGTH = PLACE_PHOTO_REPORT_NOTE_MAX * 4;
const MAX_HEADER_NAME_LENGTH = 128;
const MAX_COPIED_HEADER_VALUE_LENGTH = 512;
const MIN_RETRY_AFTER_SECONDS = 1;
const MAX_RETRY_AFTER_SECONDS = 86_400;

const HTTP_HEADER_NAME_RE = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;
const PRINTABLE_ASCII_HEADER_VALUE_RE = /^[\x20-\x7E]+$/;
const POSITIVE_INT_HEADER_RE = /^[1-9]\d*$/;
const NON_NEGATIVE_INT_HEADER_RE = /^\d+$/;
const RATE_LIMIT_POLICY_HEADER_RE = /^[1-9]\d*;w=[1-9]\d*$/;
// Allow standard line breaks and tabs inside free-text textarea notes (later
// normalized by sanitizePlacePhotoText), while rejecting all other C0/C1
// control characters (NUL, BEL, ESC, DEL, C1 controls).
const DISALLOWED_NOTE_CONTROL_CHAR_RE = /(?![\r\n\t])\p{Cc}/u;

const EXPOSED_REPORT_HEADERS =
  'RateLimit-Limit, RateLimit-Remaining, RateLimit-Reset, RateLimit-Policy, Retry-After';

const FALLBACK_NO_STORE_HEADERS: Readonly<Record<string, string>> =
  Object.freeze({
    'Cache-Control': 'private, no-store',
    Vary: 'Origin',
    'X-Content-Type-Options': 'nosniff',
    'Access-Control-Expose-Headers': EXPOSED_REPORT_HEADERS,
  });

const FORBIDDEN_COPIED_HEADERS: ReadonlySet<string> = new Set([
  'cache-control',
  'vary',
  'x-content-type-options',
  'access-control-expose-headers',
  'content-type',
  'content-length',
  'transfer-encoding',
  'set-cookie',
  'location',
  'ratelimit-limit',
  'ratelimit-remaining',
  'ratelimit-reset',
  'ratelimit-policy',
  'retry-after',
]);

const CORS_ALLOW_HEADERS: ReadonlySet<string> = new Set([
  'access-control-allow-origin',
  'access-control-allow-credentials',
  'access-control-allow-methods',
  'access-control-allow-headers',
]);

const REASON_SET: ReadonlySet<string> = new Set(PLACE_PHOTO_REPORT_REASONS);

type SafePropRead =
  | { readonly ok: true; readonly present: false; readonly value: undefined }
  | { readonly ok: true; readonly present: true; readonly value: unknown }
  | { readonly ok: false };

interface ValidatedCorsHeaders {
  readonly headers: Record<string, string>;
  readonly origin: string | null;
  readonly originAllowed: boolean;
  readonly allowOriginEcho: boolean;
}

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

function safeLogWarn(
  message: string,
  meta?: Record<string, unknown>,
  rawError?: unknown
): void {
  try {
    const payload =
      rawError !== undefined
        ? { ...meta, error: serializeError(rawError) }
        : meta;
    log.warn(message, payload);
  } catch {
    // Never let logger or serializer failures mask HTTP responses.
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
  if (typeof value !== 'string') {
    return false;
  }
  if (
    value.length === 0 ||
    value.length > MAX_COPIED_HEADER_VALUE_LENGTH ||
    HAS_CONTROL_CHAR_RE.test(value) ||
    HAS_LONE_SURROGATE_RE.test(value) ||
    !PRINTABLE_ASCII_HEADER_VALUE_RE.test(value)
  ) {
    return false;
  }
  return value.trim().length > 0;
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
    if (!options.allowOriginEcho && CORS_ALLOW_HEADERS.has(lower)) {
      continue;
    }
    const prop = safeOwnProp(source, key);
    if (!prop.ok || !prop.present || !isSafeHeaderValue(prop.value)) {
      continue;
    }
    const trimmed = prop.value.trim();
    if (lower === 'access-control-allow-origin') {
      if (
        !options.allowOriginEcho ||
        trimmed === '*' ||
        trimmed.includes('*') ||
        (options.expectedOrigin !== undefined &&
          options.expectedOrigin !== null &&
          trimmed !== options.expectedOrigin)
      ) {
        continue;
      }
    }
    if (
      lower === 'access-control-allow-credentials' &&
      trimmed.toLowerCase() !== 'true'
    ) {
      continue;
    }
    const prevKey = existingByLower.get(lower);
    if (prevKey && prevKey !== key) {
      delete target[prevKey];
    }
    setSafeOwnProperty(target, key, trimmed);
    existingByLower.set(lower, key);
  }
}

function applyCanonicalInvariantHeaders(target: Record<string, string>): void {
  setSafeOwnProperty(target, 'Cache-Control', 'private, no-store');
  setSafeOwnProperty(target, 'Vary', 'Origin');
  setSafeOwnProperty(target, 'X-Content-Type-Options', 'nosniff');
  setSafeOwnProperty(
    target,
    'Access-Control-Expose-Headers',
    EXPOSED_REPORT_HEADERS
  );
}

function sanitizeFallbackHeaders(
  headers: Readonly<Record<string, string>>,
  options?: {
    readonly allowOriginEcho?: boolean;
    readonly expectedOrigin?: string | null;
  }
): Record<string, string> {
  const sanitized: Record<string, string> = {};
  copySanitizedHeaders(headers, sanitized, {
    allowOriginEcho: options?.allowOriginEcho === true,
    expectedOrigin: options?.expectedOrigin ?? null,
    skipKeys: FORBIDDEN_COPIED_HEADERS,
  });
  applyCanonicalInvariantHeaders(sanitized);
  return sanitized;
}

function buildRouteHeaders(request: NextRequest): ValidatedCorsHeaders {
  const rawCors: unknown = buildPlacePhotosResponseHeaders(
    request,
    REPORT_METHODS
  );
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

  let origin: string | null = null;
  let originAllowed = originAllowedProp.value;
  if (typeof originProp.value === 'string') {
    if (!isSafeHeaderValue(originProp.value)) {
      origin = originProp.value;
      originAllowed = false;
    } else {
      const trimmedOrigin = originProp.value.trim();
      origin = trimmedOrigin;
      if (trimmedOrigin === '*' || trimmedOrigin.includes('*')) {
        originAllowed = false;
      }
    }
  }

  const allowOriginEcho = origin !== null && originAllowed;
  const headers: Record<string, string> = {};
  copySanitizedHeaders(rawHeadersProp.value, headers, {
    allowOriginEcho,
    expectedOrigin: allowOriginEcho ? origin : null,
    skipKeys: FORBIDDEN_COPIED_HEADERS,
  });
  applyCanonicalInvariantHeaders(headers);

  return { headers, origin, originAllowed, allowOriginEcho };
}

function copySanitizedRateLimitHeaders(
  source: unknown,
  target: Record<string, string>
): void {
  if (!isStrictPlainRecord(source)) return;
  let keys: string[];
  try {
    keys = Object.keys(source);
  } catch {
    return;
  }

  const canonicalKeyByLower = new Map<string, string>([
    ['ratelimit-limit', 'RateLimit-Limit'],
    ['ratelimit-remaining', 'RateLimit-Remaining'],
    ['ratelimit-reset', 'RateLimit-Reset'],
    ['ratelimit-policy', 'RateLimit-Policy'],
  ]);

  const existingByLower = new Map<string, string>();
  for (const existingKey of Object.keys(target)) {
    existingByLower.set(existingKey.toLowerCase(), existingKey);
  }

  for (let i = 0; i < keys.length; i += 1) {
    const key = keys[i]!;
    const lower = key.toLowerCase();
    const canonical = canonicalKeyByLower.get(lower);
    if (!canonical) continue;

    const prop = safeOwnProp(source, key);
    if (!prop.ok || !prop.present || !isSafeHeaderValue(prop.value)) {
      continue;
    }
    const trimmed = prop.value.trim();
    const valid =
      (lower === 'ratelimit-limit' && POSITIVE_INT_HEADER_RE.test(trimmed)) ||
      (lower === 'ratelimit-remaining' &&
        NON_NEGATIVE_INT_HEADER_RE.test(trimmed)) ||
      (lower === 'ratelimit-reset' && POSITIVE_INT_HEADER_RE.test(trimmed)) ||
      (lower === 'ratelimit-policy' &&
        RATE_LIMIT_POLICY_HEADER_RE.test(trimmed));
    if (!valid) continue;

    const prevKey = existingByLower.get(lower);
    if (prevKey && prevKey !== canonical) {
      delete target[prevKey];
    }
    setSafeOwnProperty(target, canonical, trimmed);
    existingByLower.set(lower, canonical);
  }
}

function mergeRateLimitHeadersInto(
  headers: Readonly<Record<string, string>>,
  limit: NormalizedRateLimit
): Record<string, string> {
  const merged: Record<string, string> = { ...headers };
  const rlHeaders: unknown = buildRateLimitHeaders(limit);
  copySanitizedRateLimitHeaders(rlHeaders, merged);

  if (!Object.hasOwn(merged, 'RateLimit-Limit')) {
    setSafeOwnProperty(merged, 'RateLimit-Limit', String(limit.limit));
  }
  if (!Object.hasOwn(merged, 'RateLimit-Remaining')) {
    setSafeOwnProperty(merged, 'RateLimit-Remaining', String(limit.remaining));
  }
  if (!Object.hasOwn(merged, 'RateLimit-Reset')) {
    setSafeOwnProperty(merged, 'RateLimit-Reset', String(limit.resetSeconds));
  }
  if (!Object.hasOwn(merged, 'RateLimit-Policy')) {
    const policyHeaders: unknown = buildPublicPolicyRateLimitHeaders(
      limit.limit,
      PLACE_PHOTO_REPORT_WINDOW_SECONDS
    );
    let policyValue = `${limit.limit};w=${PLACE_PHOTO_REPORT_WINDOW_SECONDS}`;
    if (isStrictPlainRecord(policyHeaders)) {
      const policyProp = safeOwnProp(policyHeaders, 'RateLimit-Policy');
      if (
        policyProp.ok &&
        policyProp.present &&
        isSafeHeaderValue(policyProp.value) &&
        RATE_LIMIT_POLICY_HEADER_RE.test(policyProp.value.trim())
      ) {
        policyValue = policyProp.value.trim();
      }
    }
    setSafeOwnProperty(merged, 'RateLimit-Policy', policyValue);
  }

  applyCanonicalInvariantHeaders(merged);
  return merged;
}

function internalErrorResponse(
  headers: Readonly<Record<string, string>> = FALLBACK_NO_STORE_HEADERS,
  options?: {
    readonly allowOriginEcho?: boolean;
    readonly expectedOrigin?: string | null;
  }
): NextResponse {
  return NextResponse.json(
    { ok: false, error: 'Internal server error', code: 'INTERNAL_ERROR' },
    { status: 500, headers: sanitizeFallbackHeaders(headers, options) }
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

function safeIsNextResponse(value: unknown): value is NextResponse {
  try {
    return value instanceof NextResponse;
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
  options: {
    readonly allowOriginEcho: boolean;
    readonly expectedOrigin: string | null;
    readonly retryAfterSeconds?: number;
  }
): void {
  headerTarget.set('Cache-Control', 'private, no-store');
  headerTarget.set('Vary', 'Origin');
  headerTarget.set('X-Content-Type-Options', 'nosniff');
  headerTarget.set('Access-Control-Expose-Headers', EXPOSED_REPORT_HEADERS);

  const acao = headerTarget.get('Access-Control-Allow-Origin');
  if (acao !== null) {
    const trimmed = acao.trim();
    if (
      !options.allowOriginEcho ||
      trimmed === '*' ||
      trimmed.includes('*') ||
      (options.expectedOrigin !== null && trimmed !== options.expectedOrigin)
    ) {
      headerTarget.delete('Access-Control-Allow-Origin');
    }
  }
  if (!options.allowOriginEcho) {
    headerTarget.delete('Access-Control-Allow-Credentials');
    headerTarget.delete('Access-Control-Allow-Methods');
    headerTarget.delete('Access-Control-Allow-Headers');
  }
  if (options.retryAfterSeconds !== undefined) {
    headerTarget.set('Retry-After', String(options.retryAfterSeconds));
  }
}

function ensurePrivateNoStore(
  response: unknown,
  options: {
    readonly fallbackHeaders: Record<string, string>;
    readonly allowOriginEcho: boolean;
    readonly expectedOrigin: string | null;
    readonly retryAfterSeconds?: number;
  }
): NextResponse {
  if (!safeIsResponse(response)) {
    return internalErrorResponse(options.fallbackHeaders, {
      allowOriginEcho: options.allowOriginEcho,
      expectedOrigin: options.expectedOrigin,
    });
  }
  const status = safeReadHttpStatus(response, 400, 599);
  if (status === null) {
    return internalErrorResponse(options.fallbackHeaders, {
      allowOriginEcho: options.allowOriginEcho,
      expectedOrigin: options.expectedOrigin,
    });
  }
  const headerOpts = {
    allowOriginEcho: options.allowOriginEcho,
    expectedOrigin: options.expectedOrigin,
    retryAfterSeconds: status === 429 ? options.retryAfterSeconds : undefined,
  };
  if (safeIsNextResponse(response)) {
    try {
      applySecurityResponseHeaders(response.headers, headerOpts);
      return response;
    } catch {
      // Fall through to cloned NextResponse below.
    }
  }
  try {
    const clonedHeaders = new Headers(response.headers);
    applySecurityResponseHeaders(clonedHeaders, headerOpts);
    return new NextResponse(response.body, {
      status,
      headers: clonedHeaders,
    });
  } catch {
    return internalErrorResponse(options.fallbackHeaders, {
      allowOriginEcho: options.allowOriginEcho,
      expectedOrigin: options.expectedOrigin,
    });
  }
}

async function resolvePhotoRouteParams(
  context: { params: Promise<{ id: string; photoId: string }> } | undefined
): Promise<
  | { readonly ok: true; readonly placeId: string; readonly photoId: string }
  | { readonly ok: false }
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
    const rawPhotoIdProp = safeOwnProp(resolved, 'photoId');
    if (
      !rawIdProp.ok ||
      !rawIdProp.present ||
      typeof rawIdProp.value !== 'string' ||
      !rawPhotoIdProp.ok ||
      !rawPhotoIdProp.present ||
      typeof rawPhotoIdProp.value !== 'string'
    ) {
      return { ok: false };
    }
    if (
      rawIdProp.value.length === 0 ||
      rawIdProp.value.length > MAX_UUID_PARAM_LENGTH ||
      HAS_CONTROL_CHAR_RE.test(rawIdProp.value) ||
      HAS_LONE_SURROGATE_RE.test(rawIdProp.value) ||
      rawPhotoIdProp.value.length === 0 ||
      rawPhotoIdProp.value.length > MAX_UUID_PARAM_LENGTH ||
      HAS_CONTROL_CHAR_RE.test(rawPhotoIdProp.value) ||
      HAS_LONE_SURROGATE_RE.test(rawPhotoIdProp.value)
    ) {
      return { ok: false };
    }
    const placeId = rawIdProp.value.trim();
    const photoId = rawPhotoIdProp.value.trim();
    if (!isValidUuid(placeId) || !isValidUuid(photoId)) {
      return { ok: false };
    }
    return { ok: true, placeId, photoId };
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

function clampRetryAfterSeconds(raw: unknown): number | null {
  if (typeof raw !== 'number' || !Number.isFinite(raw) || raw <= 0) {
    return null;
  }
  const rounded = Math.ceil(raw);
  if (!Number.isFinite(rounded) || rounded < MIN_RETRY_AFTER_SECONDS) {
    return null;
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
  return clampRetryAfterSeconds(deltaSeconds);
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
      : PLACE_PHOTO_REPORT_RATE_LIMIT;

  const rawRemaining =
    typeof remainingProp.value === 'number' &&
    Number.isFinite(remainingProp.value)
      ? Math.max(0, Math.min(safeLimit, Math.floor(remainingProp.value)))
      : 0;
  const safeRemaining = Object.is(rawRemaining, -0) ? 0 : rawRemaining;

  const clampedReset = clampRetryAfterSeconds(resetProp.value);
  const clampedRetryAfter = clampRetryAfterSeconds(retryAfterProp.value);
  const derivedFromResetAt = resetAtProp.present
    ? deriveResetSecondsFromResetAt(resetAtProp.value)
    : null;

  const safeResetSeconds =
    clampedReset ??
    derivedFromResetAt ??
    clampedRetryAfter ??
    PLACE_PHOTO_REPORT_WINDOW_SECONDS;
  const safeRetryAfterSeconds = clampedRetryAfter ?? safeResetSeconds;

  return {
    allowed: allowedProp.value,
    limit: safeLimit,
    remaining: safeRemaining,
    resetSeconds: safeResetSeconds,
    retryAfterSeconds: safeRetryAfterSeconds,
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

function readSafeOwnErrorCode(error: unknown): string {
  if (error === null || typeof error !== 'object' || safeIsArray(error)) {
    return '';
  }
  try {
    if (!Object.hasOwn(error, 'code')) {
      return '';
    }
    const desc = Object.getOwnPropertyDescriptor(error, 'code');
    if (!desc) {
      return '';
    }
    let rawCode: unknown;
    if (Object.hasOwn(desc, 'value')) {
      rawCode = desc.value;
    } else if (Object.hasOwn(desc, 'get') && typeof desc.get === 'function') {
      rawCode = desc.get.call(error);
    } else {
      return '';
    }
    if (
      typeof rawCode !== 'string' ||
      rawCode.length === 0 ||
      rawCode.length > 64 ||
      HAS_CONTROL_CHAR_RE.test(rawCode) ||
      HAS_LONE_SURROGATE_RE.test(rawCode)
    ) {
      return '';
    }
    return rawCode.trim();
  } catch {
    return '';
  }
}

function computeNextReportCount(rawReportCount: unknown): number {
  if (
    typeof rawReportCount !== 'number' ||
    !Number.isFinite(rawReportCount) ||
    rawReportCount <= 0
  ) {
    return 1;
  }
  const floored = Math.floor(rawReportCount);
  if (!Number.isFinite(floored) || floored <= 0) {
    return 1;
  }
  if (floored >= Number.MAX_SAFE_INTEGER) {
    return Number.MAX_SAFE_INTEGER;
  }
  const next = floored + 1;
  return Number.isSafeInteger(next) ? next : Number.MAX_SAFE_INTEGER;
}

export async function OPTIONS(request: NextRequest): Promise<NextResponse> {
  let headers: Record<string, string> = { ...FALLBACK_NO_STORE_HEADERS };
  let allowOriginEcho = false;
  let validatedOrigin: string | null = null;
  try {
    const cors = buildRouteHeaders(request);
    headers = cors.headers;
    allowOriginEcho = cors.allowOriginEcho;
    validatedOrigin = cors.allowOriginEcho ? cors.origin : null;
    if (!cors.originAllowed) {
      return originNotAllowedResponse(headers);
    }
    return new NextResponse(null, { status: 204, headers });
  } catch (error) {
    safeLogError(
      'unexpected error handling place photo report OPTIONS',
      undefined,
      error
    );
    return internalErrorResponse(headers, {
      allowOriginEcho,
      expectedOrigin: validatedOrigin,
    });
  }
}

export async function POST(
  request: NextRequest,
  context: { params: Promise<{ id: string; photoId: string }> }
): Promise<NextResponse> {
  let headers: Record<string, string> = { ...FALLBACK_NO_STORE_HEADERS };
  let allowOriginEcho = false;
  let validatedOrigin: string | null = null;
  let placeId = '';
  let cleanPhotoId = '';

  try {
    const cors = buildRouteHeaders(request);
    headers = cors.headers;
    allowOriginEcho = cors.allowOriginEcho;
    validatedOrigin = cors.allowOriginEcho ? cors.origin : null;
    if (!cors.originAllowed) {
      return originNotAllowedResponse(headers);
    }

    const paramsResult = await resolvePhotoRouteParams(context);
    if (!paramsResult.ok) {
      return NextResponse.json(
        { ok: false, error: 'Invalid place or photo ID', code: 'INVALID_ID' },
        { status: 400, headers }
      );
    }
    placeId = paramsResult.placeId;
    cleanPhotoId = paramsResult.photoId;

    const rawAuth: unknown = await authenticatePlacePhotoUser(
      request,
      'report place photo',
      headers
    );
    const auth = validateAuthEnvelope(rawAuth);
    if (auth.kind === 'malformed') {
      safeLogError('malformed response from authenticatePlacePhotoUser', {
        placeId,
        photoId: cleanPhotoId,
      });
      return internalErrorResponse(headers, {
        allowOriginEcho,
        expectedOrigin: validatedOrigin,
      });
    }
    if (auth.kind === 'rejected') {
      return ensurePrivateNoStore(auth.response, {
        fallbackHeaders: headers,
        allowOriginEcho,
        expectedOrigin: validatedOrigin,
      });
    }

    const rawLimit: unknown = checkPlacePhotoReportRateLimit(auth.userId);
    const limit = normalizeRateLimitEnvelope(rawLimit);
    if (!limit) {
      safeLogError('malformed response from checkPlacePhotoReportRateLimit', {
        placeId,
        photoId: cleanPhotoId,
      });
      return internalErrorResponse(headers, {
        allowOriginEcho,
        expectedOrigin: validatedOrigin,
      });
    }
    if (!limit.allowed) {
      return ensurePrivateNoStore(
        rateLimitExceededResponse(
          'Too many photo reports. Please wait before submitting another report.',
          headers,
          limit.retryAfterSeconds,
          {
            limit: limit.limit,
            resetSeconds: limit.resetSeconds,
            windowSeconds: PLACE_PHOTO_REPORT_WINDOW_SECONDS,
          }
        ),
        {
          fallbackHeaders: headers,
          allowOriginEcho,
          expectedOrigin: validatedOrigin,
          retryAfterSeconds: limit.retryAfterSeconds,
        }
      );
    }
    headers = mergeRateLimitHeadersInto(headers, limit);

    const rawBodyResult: unknown = await readBoundedJsonBody(
      request,
      MAX_REPORT_BODY_BYTES
    );
    const bodyEnvelope = validateBodyEnvelope(rawBodyResult);
    if (bodyEnvelope.kind === 'malformed') {
      safeLogError('malformed response from readBoundedJsonBody', {
        placeId,
        photoId: cleanPhotoId,
      });
      return internalErrorResponse(headers, {
        allowOriginEcho,
        expectedOrigin: validatedOrigin,
      });
    }
    if (bodyEnvelope.kind === 'too_large') {
      return ensurePrivateNoStore(payloadTooLargeResponse(headers), {
        fallbackHeaders: headers,
        allowOriginEcho,
        expectedOrigin: validatedOrigin,
      });
    }
    if (bodyEnvelope.kind === 'invalid_body') {
      return invalidBodyResponse(headers);
    }

    const record = bodyEnvelope.payload;
    const reasonProp = safeOwnProp(record, 'reason');
    if (!reasonProp.ok) {
      return invalidBodyResponse(headers);
    }
    const rawReasonValue = reasonProp.present ? reasonProp.value : undefined;
    const rawReason =
      typeof rawReasonValue === 'string' &&
      rawReasonValue.length <= MAX_REASON_LENGTH &&
      !HAS_CONTROL_CHAR_RE.test(rawReasonValue) &&
      !HAS_LONE_SURROGATE_RE.test(rawReasonValue)
        ? rawReasonValue.trim()
        : '';
    if (!REASON_SET.has(rawReason)) {
      return NextResponse.json(
        {
          ok: false,
          error: `Invalid reason. Must be one of: ${PLACE_PHOTO_REPORT_REASONS.join(', ')}.`,
          code: 'INVALID_REASON',
        },
        { status: 400, headers }
      );
    }
    const reason = rawReason as PlacePhotoReportReason;

    const noteProp = safeOwnProp(record, 'note');
    if (!noteProp.ok) {
      return invalidBodyResponse(headers);
    }
    const ownNote = noteProp.present ? noteProp.value : undefined;
    let note: string | null = null;
    if (ownNote !== undefined && ownNote !== null && ownNote !== '') {
      if (typeof ownNote !== 'string') {
        return NextResponse.json(
          {
            ok: false,
            error: 'Field "note" must be a string',
            code: 'INVALID_NOTE',
          },
          { status: 400, headers }
        );
      }
      if (
        HAS_LONE_SURROGATE_RE.test(ownNote) ||
        DISALLOWED_NOTE_CONTROL_CHAR_RE.test(ownNote)
      ) {
        return NextResponse.json(
          {
            ok: false,
            error: 'Field "note" contains invalid characters',
            code: 'INVALID_NOTE',
          },
          { status: 400, headers }
        );
      }
      if (
        ownNote.length > MAX_RAW_NOTE_LENGTH ||
        ownNote.trim().length > PLACE_PHOTO_REPORT_NOTE_MAX
      ) {
        return NextResponse.json(
          {
            ok: false,
            error: `Note must be ${PLACE_PHOTO_REPORT_NOTE_MAX} characters or fewer.`,
            code: 'NOTE_TOO_LONG',
          },
          { status: 400, headers }
        );
      }
      const cleaned = sliceUtf16Safe(
        sanitizePlacePhotoText(ownNote, PLACE_PHOTO_REPORT_NOTE_MAX + 2),
        PLACE_PHOTO_REPORT_NOTE_MAX
      ).trim();
      note = cleaned || null;
    }

    const adminClient = getPlacePhotosAdminClient();
    if (
      !adminClient ||
      typeof adminClient !== 'object' ||
      safeIsArray(adminClient)
    ) {
      return NextResponse.json(
        {
          ok: false,
          error: 'Place photos service is not configured',
          code: 'schema_unavailable',
        },
        { status: 503, headers }
      );
    }

    const photoEnvelope = validatePlacePhotoPostgrestEnvelope(
      await adminClient
        .schema('rate')
        .from('place_photos')
        .select('id, place_id, status, report_count')
        .eq('id', cleanPhotoId)
        .eq('place_id', placeId)
        .maybeSingle(),
      { expectArray: false }
    );

    if (!photoEnvelope.ok) {
      if (isSchemaUnavailablePlacePhotoFailure(photoEnvelope)) {
        return NextResponse.json(
          {
            ok: false,
            error: 'Place photos schema is not available yet',
            code: 'schema_unavailable',
          },
          { status: 503, headers }
        );
      }
      const failureStatus = placePhotoPostgrestFailureStatus(photoEnvelope);
      safeLogError(
        'failed to fetch place photo before report',
        {
          placeId,
          photoId: cleanPhotoId,
          ...(photoEnvelope.status !== null
            ? { status: photoEnvelope.status }
            : {}),
        },
        photoEnvelope.error
      );
      return NextResponse.json(
        { ok: false, error: 'Failed to load photo', code: 'QUERY_FAILED' },
        { status: failureStatus, headers }
      );
    }

    const photo = photoEnvelope.data;
    if (!photo) {
      return NextResponse.json(
        { ok: false, error: 'Photo not found', code: 'NOT_FOUND' },
        { status: 404, headers }
      );
    }
    if (!isStrictPlainRecord(photo)) {
      safeLogError('place photo fetch returned non-plain record', {
        placeId,
        photoId: cleanPhotoId,
      });
      return NextResponse.json(
        { ok: false, error: 'Failed to load photo', code: 'QUERY_FAILED' },
        { status: 503, headers }
      );
    }

    const photoIdProp = safeOwnProp(photo, 'id');
    const photoPlaceIdProp = safeOwnProp(photo, 'place_id');
    const photoStatusProp = safeOwnProp(photo, 'status');
    const photoReportCountProp = safeOwnProp(photo, 'report_count');
    if (
      !photoIdProp.ok ||
      !photoPlaceIdProp.ok ||
      !photoStatusProp.ok ||
      !photoReportCountProp.ok
    ) {
      safeLogError('place photo fetch returned unreadable row fields', {
        placeId,
        photoId: cleanPhotoId,
      });
      return NextResponse.json(
        { ok: false, error: 'Failed to load photo', code: 'QUERY_FAILED' },
        { status: 503, headers }
      );
    }

    const rowPhotoId =
      photoIdProp.present &&
      typeof photoIdProp.value === 'string' &&
      !HAS_CONTROL_CHAR_RE.test(photoIdProp.value) &&
      !HAS_LONE_SURROGATE_RE.test(photoIdProp.value)
        ? photoIdProp.value
        : '';
    const rowPlaceId =
      photoPlaceIdProp.present &&
      typeof photoPlaceIdProp.value === 'string' &&
      !HAS_CONTROL_CHAR_RE.test(photoPlaceIdProp.value) &&
      !HAS_LONE_SURROGATE_RE.test(photoPlaceIdProp.value)
        ? photoPlaceIdProp.value
        : '';
    const rowStatus = photoStatusProp.present
      ? photoStatusProp.value
      : undefined;

    if (
      rowPhotoId.toLowerCase() !== cleanPhotoId.toLowerCase() ||
      rowPlaceId.toLowerCase() !== placeId.toLowerCase() ||
      rowStatus !== 'approved'
    ) {
      return NextResponse.json(
        { ok: false, error: 'Photo not found', code: 'NOT_FOUND' },
        { status: 404, headers }
      );
    }

    const insertEnvelope = validatePlacePhotoPostgrestEnvelope(
      await adminClient.schema('rate').from('place_photo_reports').insert({
        photo_id: cleanPhotoId,
        reporter_id: auth.userId,
        reason,
        note,
      }),
      { expectArray: null }
    );

    if (!insertEnvelope.ok) {
      if (isSchemaUnavailablePlacePhotoFailure(insertEnvelope)) {
        return NextResponse.json(
          {
            ok: false,
            error: 'Place photos schema is not available yet',
            code: 'schema_unavailable',
          },
          { status: 503, headers }
        );
      }
      const failureStatus = placePhotoPostgrestFailureStatus(insertEnvelope);
      const errCode =
        failureStatus !== 503 ? readSafeOwnErrorCode(insertEnvelope.error) : '';
      if (errCode === '23505') {
        return NextResponse.json(
          {
            ok: false,
            error: 'You have already reported this photo.',
            code: 'ALREADY_REPORTED',
          },
          { status: 409, headers }
        );
      }
      safeLogError(
        'failed to insert place photo report',
        {
          placeId,
          photoId: cleanPhotoId,
          ...(insertEnvelope.status !== null
            ? { status: insertEnvelope.status }
            : {}),
        },
        insertEnvelope.error
      );
      return NextResponse.json(
        {
          ok: false,
          error: 'Could not submit report',
          code: failureStatus === 503 ? 'QUERY_FAILED' : 'REPORT_FAILED',
        },
        { status: failureStatus, headers }
      );
    }

    const nextReportCount = computeNextReportCount(
      photoReportCountProp.present ? photoReportCountProp.value : undefined
    );

    try {
      const countEnvelope = validatePlacePhotoPostgrestEnvelope(
        await adminClient
          .schema('rate')
          .from('place_photos')
          .update({
            report_count: nextReportCount,
            updated_at: new Date().toISOString(),
          })
          .eq('id', cleanPhotoId)
          .eq('place_id', placeId),
        { expectArray: null }
      );

      if (!countEnvelope.ok) {
        safeLogWarn(
          'report inserted but report_count increment failed',
          {
            placeId,
            photoId: cleanPhotoId,
            ...(countEnvelope.status !== null
              ? { status: countEnvelope.status }
              : {}),
          },
          countEnvelope.error
        );
      }
    } catch (countError) {
      safeLogWarn(
        'report inserted but report_count increment threw error',
        {
          placeId,
          photoId: cleanPhotoId,
        },
        countError
      );
    }

    return NextResponse.json(
      {
        ok: true,
        data: {
          reported: true,
          photo_id: cleanPhotoId,
          reason,
          report_count: nextReportCount,
        },
      },
      { status: 201, headers }
    );
  } catch (error) {
    safeLogError(
      'unexpected error reporting place photo',
      {
        placeId: placeId || undefined,
        photoId: cleanPhotoId || undefined,
      },
      error
    );
    return internalErrorResponse(headers, {
      allowOriginEcho,
      expectedOrigin: validatedOrigin,
    });
  }
}
