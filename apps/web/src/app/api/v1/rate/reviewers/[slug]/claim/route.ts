import { NextResponse } from 'next/server';
import {
  HAS_CONTROL_CHAR_RE,
  HAS_LONE_SURROGATE_RE,
  UNSAFE_OBJECT_KEYS,
  isPlainRecord,
  setSafeOwnProperty,
} from '@/lib/client-guards';
import { isRateDataUnavailableError } from '@/lib/isr-guards';
import { createLogger, serializeError } from '@/lib/logger';
import {
  PUBLIC_API_CORS_HEADERS,
  buildPublicPolicyRateLimitHeaders,
  buildRateLimitHeaders,
  payloadTooLargeResponse,
  rateLimitExceededResponse,
  readBoundedJsonBody,
} from '@/server/rate/api-handler';
import {
  EXPERT_CLAIM_RATE_LIMIT,
  EXPERT_CLAIM_WINDOW_SECONDS,
  authenticateReviewerClaimUser,
  checkExpertClaimRateLimit,
  initiateExpertClaim,
  isValidReviewerSlug,
} from '@/server/rate/reviewer-profiles';

const log = createLogger('api.reviewers.claim');
const MAX_CLAIM_BODY_BYTES = 8_192;
const MAX_RAW_SLUG_LENGTH = 128;
const MAX_USER_ID_LENGTH = 128;
const MAX_HEADER_NAME_LENGTH = 128;
const MAX_COPIED_HEADER_VALUE_LENGTH = 512;
const MIN_RETRY_AFTER_SECONDS = 1;
const MAX_RETRY_AFTER_SECONDS = 86_400;

const HTTP_HEADER_NAME_RE = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;
const PRINTABLE_ASCII_HEADER_VALUE_RE = /^[\x20-\x7E]+$/;

const DEFAULT_ALLOW_HEADERS =
  'Content-Type, Authorization, X-Rate-Extension-Version';
const EXPOSED_CLAIM_HEADERS =
  'RateLimit-Limit, RateLimit-Remaining, RateLimit-Reset, RateLimit-Policy, Retry-After';

const NULL_BODY_STATUSES: ReadonlySet<number> = new Set([204, 205, 304]);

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
  | { readonly kind: 'ok'; readonly userId: string }
  | { readonly kind: 'rejected'; readonly response: Response }
  | { readonly kind: 'malformed' };

type ValidatedBodyEnvelope =
  | { readonly kind: 'ok'; readonly value: unknown }
  | { readonly kind: 'too_large' }
  | { readonly kind: 'malformed' };

interface ValidatedClaimResult {
  readonly ok: boolean;
  readonly status: number;
  readonly code: string | undefined;
  readonly payload: Record<string, unknown>;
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

function safeIsRateDataUnavailableError(error: unknown): boolean {
  try {
    return isRateDataUnavailableError(error) === true;
  } catch {
    return false;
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
  skipKeys: ReadonlySet<string>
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
      String(EXPERT_CLAIM_RATE_LIMIT)
    );
  }
  if (!existingLower.has('ratelimit-remaining')) {
    setSafeOwnProperty(
      target,
      'RateLimit-Remaining',
      String(EXPERT_CLAIM_RATE_LIMIT)
    );
  }
  if (!existingLower.has('ratelimit-reset')) {
    setSafeOwnProperty(
      target,
      'RateLimit-Reset',
      String(EXPERT_CLAIM_WINDOW_SECONDS)
    );
  }
  if (!existingLower.has('ratelimit-policy')) {
    setSafeOwnProperty(
      target,
      'RateLimit-Policy',
      `${EXPERT_CLAIM_RATE_LIMIT};w=${EXPERT_CLAIM_WINDOW_SECONDS}`
    );
  }
}

function applyRequiredClaimHeaders(target: Record<string, string>): void {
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
    EXPOSED_CLAIM_HEADERS
  );
  setSafeOwnProperty(target, 'Cache-Control', 'private, no-store');
  setSafeOwnProperty(target, 'Vary', 'Origin');
  setSafeOwnProperty(target, 'X-Content-Type-Options', 'nosniff');
}

function createStaticClaimRouteHeaders(): Record<string, string> {
  const headers: Record<string, string> = {};
  copySanitizedHeaders(
    PUBLIC_API_CORS_HEADERS,
    headers,
    BASE_CORS_SKIP_HEADERS
  );
  applyDefaultPolicyRateLimitHeaders(headers);
  applyRequiredClaimHeaders(headers);
  return headers;
}

const CLAIM_ROUTE_HEADERS: Readonly<Record<string, string>> = Object.freeze(
  createStaticClaimRouteHeaders()
);

function buildRuntimeClaimHeaders(): Record<string, string> {
  const headers: Record<string, string> = {};
  copySanitizedHeaders(
    PUBLIC_API_CORS_HEADERS,
    headers,
    BASE_CORS_SKIP_HEADERS
  );
  const policyHeaders: unknown = buildPublicPolicyRateLimitHeaders(
    EXPERT_CLAIM_RATE_LIMIT,
    EXPERT_CLAIM_WINDOW_SECONDS
  );
  copySanitizedHeaders(policyHeaders, headers, RATE_LIMIT_MERGE_SKIP_HEADERS);
  applyDefaultPolicyRateLimitHeaders(headers);
  applyRequiredClaimHeaders(headers);
  return headers;
}

function sanitizeFallbackHeaders(
  headers?: Readonly<Record<string, string>>
): Record<string, string> {
  const sanitized: Record<string, string> = {};
  copySanitizedHeaders(
    CLAIM_ROUTE_HEADERS,
    sanitized,
    FALLBACK_COPY_SKIP_HEADERS
  );
  if (headers && headers !== CLAIM_ROUTE_HEADERS) {
    copySanitizedHeaders(headers, sanitized, FALLBACK_COPY_SKIP_HEADERS);
  }
  applyDefaultPolicyRateLimitHeaders(sanitized);
  applyRequiredClaimHeaders(sanitized);
  return sanitized;
}

function mergeRateLimitHeadersInto(
  headers: Readonly<Record<string, string>>,
  limit: NormalizedRateLimit
): Record<string, string> {
  const merged = sanitizeFallbackHeaders(headers);
  const rlHeaders: unknown = buildRateLimitHeaders(limit);
  copySanitizedHeaders(rlHeaders, merged, RATE_LIMIT_MERGE_SKIP_HEADERS);
  applyDefaultPolicyRateLimitHeaders(merged);
  applyRequiredClaimHeaders(merged);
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
  retryAfterSeconds?: number
): void {
  headerTarget.set('Access-Control-Allow-Origin', '*');
  headerTarget.set('Access-Control-Expose-Headers', EXPOSED_CLAIM_HEADERS);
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

async function resolveReviewerSlugParam(
  context: { params: Promise<{ slug: string }> } | undefined
): Promise<
  { readonly ok: true; readonly slug: string } | { readonly ok: false }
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

    const rawSlugProp = safeOwnProp(resolved, 'slug');
    if (
      !rawSlugProp.ok ||
      !rawSlugProp.present ||
      typeof rawSlugProp.value !== 'string'
    ) {
      return { ok: false };
    }

    const rawSlug = rawSlugProp.value;
    if (
      rawSlug.length === 0 ||
      rawSlug.length > MAX_RAW_SLUG_LENGTH ||
      HAS_CONTROL_CHAR_RE.test(rawSlug) ||
      HAS_LONE_SURROGATE_RE.test(rawSlug)
    ) {
      return { ok: false };
    }

    const slug = rawSlug.trim();
    if (isValidReviewerSlug(slug) !== true) {
      return { ok: false };
    }
    return { ok: true, slug };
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
      : EXPERT_CLAIM_RATE_LIMIT;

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
    derivedFromResetAt ?? parsedRetryAfter ?? EXPERT_CLAIM_WINDOW_SECONDS;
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
  if (!valueProp.ok || !valueProp.present) {
    return { kind: 'malformed' };
  }
  return { kind: 'ok', value: valueProp.value };
}

function validateClaimResultEnvelope(
  rawResult: unknown
): ValidatedClaimResult | null {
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

  const statusProp = safeOwnProp(rawResult, 'status');
  if (
    !statusProp.ok ||
    !statusProp.present ||
    typeof statusProp.value !== 'number' ||
    Object.is(statusProp.value, -0) ||
    !Number.isSafeInteger(statusProp.value) ||
    statusProp.value < 200 ||
    statusProp.value > 599 ||
    NULL_BODY_STATUSES.has(statusProp.value)
  ) {
    return null;
  }

  const codeProp = safeOwnProp(rawResult, 'code');
  if (!codeProp.ok) {
    return null;
  }
  const code =
    codeProp.present && typeof codeProp.value === 'string'
      ? codeProp.value
      : undefined;

  let keys: string[];
  try {
    keys = Object.keys(rawResult);
  } catch {
    return null;
  }

  const payload: Record<string, unknown> = {};
  for (let i = 0; i < keys.length; i += 1) {
    const key = keys[i]!;
    if (UNSAFE_OBJECT_KEYS.has(key.toLowerCase())) {
      return null;
    }
    if (key === 'ok') {
      setSafeOwnProperty(payload, 'ok', okProp.value);
      continue;
    }
    if (key === 'status') {
      setSafeOwnProperty(payload, 'status', statusProp.value);
      continue;
    }
    if (key === 'code') {
      if (codeProp.present) {
        setSafeOwnProperty(payload, 'code', codeProp.value);
      }
      continue;
    }
    const prop = safeOwnProp(rawResult, key);
    if (!prop.ok) {
      return null;
    }
    if (prop.present) {
      setSafeOwnProperty(payload, key, prop.value);
    }
  }

  setSafeOwnProperty(payload, 'ok', okProp.value);
  setSafeOwnProperty(payload, 'status', statusProp.value);

  return {
    ok: okProp.value,
    status: statusProp.value,
    code,
    payload,
  };
}

export function OPTIONS(_request?: Request) {
  try {
    const headers = buildRuntimeClaimHeaders();
    return new NextResponse(null, {
      status: 204,
      headers,
    });
  } catch (error) {
    safeLogError(
      'unexpected error handling reviewer claim OPTIONS',
      undefined,
      error
    );
    return internalErrorResponse();
  }
}

export async function POST(
  request: Request,
  context: { params: Promise<{ slug: string }> }
) {
  let slug = '';
  let responseHeaders: Record<string, string> = sanitizeFallbackHeaders();

  try {
    responseHeaders = buildRuntimeClaimHeaders();

    const paramsResult = await resolveReviewerSlugParam(context);
    if (!paramsResult.ok) {
      return NextResponse.json(
        {
          ok: false,
          code: 'INVALID_SLUG',
          error: 'Invalid reviewer profile slug',
        },
        { status: 400, headers: responseHeaders }
      );
    }
    slug = paramsResult.slug;

    const rawAuth: unknown = await authenticateReviewerClaimUser(
      request,
      'claim an expert profile',
      { ...responseHeaders }
    );
    const auth = validateAuthEnvelope(rawAuth);
    if (auth.kind === 'malformed') {
      safeLogError('malformed response from authenticateReviewerClaimUser', {
        slug,
      });
      return internalErrorResponse(responseHeaders);
    }
    if (auth.kind === 'rejected') {
      return ensurePrivateNoStore(auth.response, responseHeaders);
    }

    const rawLimit: unknown = checkExpertClaimRateLimit(auth.userId);
    const limit = normalizeRateLimitEnvelope(rawLimit);
    if (!limit) {
      safeLogError('malformed response from checkExpertClaimRateLimit', {
        slug,
      });
      return internalErrorResponse(responseHeaders);
    }
    if (!limit.allowed) {
      return ensurePrivateNoStore(
        rateLimitExceededResponse(
          'Too many expert claim attempts. Please wait before submitting again.',
          { ...responseHeaders },
          limit.retryAfterSeconds,
          { ...limit, windowSeconds: EXPERT_CLAIM_WINDOW_SECONDS }
        ),
        responseHeaders,
        limit.retryAfterSeconds
      );
    }
    responseHeaders = mergeRateLimitHeadersInto(responseHeaders, limit);

    const rawBody: unknown = await readBoundedJsonBody(
      request,
      MAX_CLAIM_BODY_BYTES
    );
    const body = validateBodyEnvelope(rawBody);
    if (body.kind === 'malformed') {
      safeLogError('malformed response from readBoundedJsonBody', { slug });
      return internalErrorResponse(responseHeaders);
    }
    if (body.kind === 'too_large') {
      return ensurePrivateNoStore(
        payloadTooLargeResponse({ ...responseHeaders }),
        responseHeaders
      );
    }

    const rawResult: unknown = await initiateExpertClaim(
      { userId: auth.userId },
      slug,
      body.value
    );
    const result = validateClaimResultEnvelope(rawResult);
    if (!result) {
      safeLogError('malformed response from initiateExpertClaim', { slug });
      return internalErrorResponse(responseHeaders);
    }

    if (
      !result.ok &&
      (result.code === 'SERVICE_UNAVAILABLE' ||
        result.code === 'CLAIM_INSERT_FAILED')
    ) {
      safeLogWarn('expert claim request failed with server/upstream error', {
        slug,
        status: result.status,
        code: result.code,
      });
    }
    return NextResponse.json(result.payload, {
      status: result.status,
      headers: responseHeaders,
    });
  } catch (error) {
    if (safeIsRateDataUnavailableError(error)) {
      safeLogWarn(
        'expert claim temporarily unavailable due to upstream outage',
        { slug: slug || undefined },
        error
      );
      return NextResponse.json(
        {
          ok: false,
          code: 'SERVICE_UNAVAILABLE',
          error:
            'Expert claim service is temporarily unavailable. Please try again shortly.',
        },
        { status: 503, headers: sanitizeFallbackHeaders(responseHeaders) }
      );
    }
    safeLogError(
      'unexpected error initiating expert claim',
      { slug: slug || undefined },
      error
    );
    return internalErrorResponse(responseHeaders);
  }
}
