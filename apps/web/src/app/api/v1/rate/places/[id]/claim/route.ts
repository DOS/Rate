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
  PLACE_CLAIM_CREATE_RATE_LIMIT,
  PLACE_CLAIM_CREATE_WINDOW_SECONDS,
  PLACE_CLAIM_EVIDENCE_NOTE_MAX,
  PLACE_CLAIM_SUBMISSION_METHODS,
  PLACE_CLAIM_VERIFY_RATE_LIMIT,
  PLACE_CLAIM_VERIFY_WINDOW_SECONDS,
  authenticatePlaceClaimUser,
  buildPlaceClaimsResponseHeaders,
  checkPlaceClaimCreateRateLimit,
  checkPlaceClaimVerifyRateLimit,
  createPendingPlaceClaim,
  getPlaceClaimStatus,
  getPlaceClaimsAdminClient,
  getPlaceClaimsReadClient,
  normalizeBusinessEmail,
  resolvePlaceClaimTarget,
  tryAuthenticateOptionalPlaceClaimUser,
  verifyOwnPendingDnsTxtClaim,
  type PlaceClaimStatusPayload,
  type PlaceClaimSubmissionMethod,
  type PlaceClaimTarget,
  type PlaceClaimsAdminClient,
} from '@/server/rate/place-claims';
import {
  isValidUuid,
  sanitizePlacePhotoText,
} from '@/server/rate/place-photos';

const log = createLogger('api.places.claim');
const CLAIM_METHODS = 'GET, POST, PATCH, OPTIONS';
const MAX_CLAIM_BODY_BYTES = 8_192;
const MAX_UUID_PARAM_LENGTH = 64;
const MAX_USER_ID_LENGTH = 128;
const MAX_METHOD_LENGTH = 64;
const MAX_EMAIL_LENGTH = 254;
const MAX_HOST_LENGTH = 255;
const MAX_HEADER_NAME_LENGTH = 128;
const MAX_COPIED_HEADER_VALUE_LENGTH = 512;
const MAX_ERROR_MESSAGE_LENGTH = 300;
const MAX_DNS_TXT_RECORD_LENGTH = 512;
const MIN_RETRY_AFTER_SECONDS = 1;
const MAX_RETRY_AFTER_SECONDS = 86_400;

const HTTP_HEADER_NAME_RE = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;
const PRINTABLE_ASCII_HEADER_VALUE_RE = /^[\x20-\x7E]+$/;
const POSITIVE_INT_HEADER_RE = /^[1-9]\d*$/;
const NON_NEGATIVE_INT_HEADER_RE = /^\d+$/;
const RATE_LIMIT_POLICY_HEADER_RE = /^[1-9]\d*;w=[1-9]\d*$/;
const SAFE_ERROR_CODE_RE = /^[A-Za-z0-9_]{1,64}$/;

const SUBMISSION_METHOD_SET: ReadonlySet<string> = new Set(
  PLACE_CLAIM_SUBMISSION_METHODS
);

const RATE_LIMIT_EXPOSE_TOKENS: readonly string[] = Object.freeze([
  'RateLimit-Limit',
  'RateLimit-Remaining',
  'RateLimit-Reset',
  'RateLimit-Policy',
  'Retry-After',
]);

const DEFAULT_RATE_LIMIT_EXPOSE_HEADERS = RATE_LIMIT_EXPOSE_TOKENS.join(', ');

const FALLBACK_NO_STORE_HEADERS: Readonly<Record<string, string>> =
  Object.freeze({
    'Cache-Control': 'private, no-store',
    Vary: 'Origin',
    'X-Content-Type-Options': 'nosniff',
  });

const FALLBACK_RATE_LIMITED_HEADERS: Readonly<Record<string, string>> =
  Object.freeze({
    'Cache-Control': 'private, no-store',
    Vary: 'Origin',
    'X-Content-Type-Options': 'nosniff',
    'Access-Control-Expose-Headers': DEFAULT_RATE_LIMIT_EXPOSE_HEADERS,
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

type SafePropRead =
  | { readonly ok: true; readonly present: false; readonly value: undefined }
  | { readonly ok: true; readonly present: true; readonly value: unknown }
  | { readonly ok: false };

interface ValidatedCorsHeaders {
  readonly headers: Record<string, string>;
  readonly origin: string | null;
  readonly originAllowed: boolean;
  readonly allowOriginEcho: boolean;
  readonly exposeHeaders: string | null;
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

type ValidatedOptionalAuthEnvelope =
  | { readonly kind: 'anonymous' }
  | { readonly kind: 'rejected'; readonly response: Response }
  | {
      readonly kind: 'authenticated';
      readonly userId: string;
      readonly rateClient: unknown;
    }
  | { readonly kind: 'malformed' };

type ValidatedTargetEnvelope =
  | { readonly kind: 'ok'; readonly target: PlaceClaimTarget }
  | {
      readonly kind: 'error';
      readonly status: number;
      readonly code: string;
      readonly error: string;
      readonly exactSchemaUnavailable: boolean;
    }
  | { readonly kind: 'malformed' };

type ValidatedStatusEnvelope =
  | { readonly kind: 'ok'; readonly data: PlaceClaimStatusPayload }
  | {
      readonly kind: 'error';
      readonly status: number;
      readonly code: string;
      readonly error: string;
      readonly exactSchemaUnavailable: boolean;
    }
  | { readonly kind: 'malformed' };

type ValidatedBodyEnvelope =
  | { readonly kind: 'ok'; readonly payload: Record<string, unknown> }
  | { readonly kind: 'too_large' }
  | { readonly kind: 'invalid_body' }
  | { readonly kind: 'malformed' };

type ValidatedEmailEnvelope =
  | { readonly kind: 'ok'; readonly email: string; readonly domain: string }
  | { readonly kind: 'error'; readonly code: string; readonly error: string }
  | { readonly kind: 'malformed' };

type ValidatedCreatedEnvelope =
  | {
      readonly kind: 'ok';
      readonly claim: Record<string, unknown>;
      readonly dnsTxtRecord?: string;
    }
  | {
      readonly kind: 'error';
      readonly status: number;
      readonly code: string;
      readonly error: string;
    }
  | { readonly kind: 'malformed' };

type ValidatedVerifyEnvelope =
  | { readonly kind: 'ok'; readonly claim: Record<string, unknown> }
  | {
      readonly kind: 'error';
      readonly status: number;
      readonly code: string;
      readonly error: string;
    }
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

function isNonArrayObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !safeIsArray(value);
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

function hasOwnToJson(value: object): boolean {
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

function isSafeStringValue(value: unknown, maxLength: number): value is string {
  return (
    typeof value === 'string' &&
    value.length > 0 &&
    value.length <= maxLength &&
    !HAS_CONTROL_CHAR_RE.test(value) &&
    !HAS_LONE_SURROGATE_RE.test(value) &&
    value.trim().length > 0
  );
}

function parseSanitizedExposeTokens(raw: unknown): string[] {
  if (!isSafeHeaderValue(raw)) {
    return [];
  }
  const parts = raw.split(',');
  const out: string[] = [];
  const seen = new Set<string>();
  for (let i = 0; i < parts.length; i += 1) {
    const token = parts[i]!.trim();
    const lower = token.toLowerCase();
    if (
      token.length === 0 ||
      token.length > MAX_HEADER_NAME_LENGTH ||
      token.includes('*') ||
      UNSAFE_OBJECT_KEYS.has(lower) ||
      !HTTP_HEADER_NAME_RE.test(token) ||
      seen.has(lower)
    ) {
      continue;
    }
    seen.add(lower);
    out.push(token);
  }
  return out;
}

function mergeExposeHeaders(
  ...sources: ReadonlyArray<string | readonly string[] | null | undefined>
): string | null {
  const merged: string[] = [];
  const seen = new Set<string>();

  for (let i = 0; i < sources.length; i += 1) {
    const src = sources[i];
    if (!src) continue;
    const tokens =
      typeof src === 'string' ? parseSanitizedExposeTokens(src) : src;
    for (let j = 0; j < tokens.length; j += 1) {
      const token = tokens[j]!.trim();
      const lower = token.toLowerCase();
      if (
        token.length === 0 ||
        token.length > MAX_HEADER_NAME_LENGTH ||
        token.includes('*') ||
        UNSAFE_OBJECT_KEYS.has(lower) ||
        !HTTP_HEADER_NAME_RE.test(token) ||
        seen.has(lower)
      ) {
        continue;
      }
      seen.add(lower);
      merged.push(token);
    }
  }

  return merged.length > 0 ? merged.join(', ') : null;
}

function extractExposeHeadersFromRecord(source: unknown): string | null {
  if (!isStrictPlainRecord(source)) return null;
  let keys: string[];
  try {
    keys = Object.keys(source);
  } catch {
    return null;
  }

  const collected: string[] = [];
  for (let i = 0; i < keys.length; i += 1) {
    const key = keys[i]!;
    if (key.toLowerCase() !== 'access-control-expose-headers') {
      continue;
    }
    const prop = safeOwnProp(source, key);
    if (!prop.ok || !prop.present) continue;
    const tokens = parseSanitizedExposeTokens(prop.value);
    for (let j = 0; j < tokens.length; j += 1) {
      collected.push(tokens[j]!);
    }
  }

  return mergeExposeHeaders(collected);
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

function applyCanonicalInvariantHeaders(
  target: Record<string, string>,
  exposeHeaders: string | null
): void {
  setSafeOwnProperty(target, 'Cache-Control', 'private, no-store');
  setSafeOwnProperty(target, 'Vary', 'Origin');
  setSafeOwnProperty(target, 'X-Content-Type-Options', 'nosniff');
  if (exposeHeaders) {
    setSafeOwnProperty(target, 'Access-Control-Expose-Headers', exposeHeaders);
  }
}

function buildCorsHeaders(
  request: NextRequest,
  includeRateLimitExpose: boolean
): ValidatedCorsHeaders {
  const rawCors: unknown = buildPlaceClaimsResponseHeaders(
    request,
    CLAIM_METHODS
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
  const corsExposeHeaders = extractExposeHeadersFromRecord(
    rawHeadersProp.value
  );
  const exposeHeaders = includeRateLimitExpose
    ? mergeExposeHeaders(corsExposeHeaders, RATE_LIMIT_EXPOSE_TOKENS)
    : corsExposeHeaders;

  const headers: Record<string, string> = {};
  copySanitizedHeaders(rawHeadersProp.value, headers, {
    allowOriginEcho,
    expectedOrigin: allowOriginEcho ? origin : null,
    skipKeys: FORBIDDEN_COPIED_HEADERS,
  });
  applyCanonicalInvariantHeaders(headers, exposeHeaders);

  return { headers, origin, originAllowed, allowOriginEcho, exposeHeaders };
}

function buildWriteRouteHeaders(
  request: NextRequest,
  defaultLimit: number,
  defaultWindowSeconds: number
): ValidatedCorsHeaders {
  const cors = buildCorsHeaders(request, true);
  const headers: Record<string, string> = { ...cors.headers };
  const rawPolicyHeaders: unknown = buildPublicPolicyRateLimitHeaders(
    defaultLimit,
    defaultWindowSeconds
  );
  copySanitizedRateLimitHeaders(rawPolicyHeaders, headers);

  if (!Object.hasOwn(headers, 'RateLimit-Limit')) {
    setSafeOwnProperty(headers, 'RateLimit-Limit', String(defaultLimit));
  }
  if (!Object.hasOwn(headers, 'RateLimit-Remaining')) {
    setSafeOwnProperty(headers, 'RateLimit-Remaining', String(defaultLimit));
  }
  if (!Object.hasOwn(headers, 'RateLimit-Reset')) {
    setSafeOwnProperty(
      headers,
      'RateLimit-Reset',
      String(defaultWindowSeconds)
    );
  }
  if (!Object.hasOwn(headers, 'RateLimit-Policy')) {
    setSafeOwnProperty(
      headers,
      'RateLimit-Policy',
      `${defaultLimit};w=${defaultWindowSeconds}`
    );
  }
  applyCanonicalInvariantHeaders(headers, cors.exposeHeaders);

  return {
    ...cors,
    headers,
  };
}

function mergeRateLimitHeadersInto(
  headers: Readonly<Record<string, string>>,
  limit: NormalizedRateLimit,
  windowSeconds: number,
  exposeHeaders: string | null
): Record<string, string> {
  const merged: Record<string, string> = { ...headers };
  for (const existingKey of Object.keys(merged)) {
    const lower = existingKey.toLowerCase();
    if (
      lower === 'ratelimit-limit' ||
      lower === 'ratelimit-remaining' ||
      lower === 'ratelimit-reset'
    ) {
      delete merged[existingKey];
    }
  }
  const rawRlHeaders: unknown = buildRateLimitHeaders(limit);
  copySanitizedRateLimitHeaders(rawRlHeaders, merged);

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
    setSafeOwnProperty(
      merged,
      'RateLimit-Policy',
      `${limit.limit};w=${windowSeconds}`
    );
  }

  applyCanonicalInvariantHeaders(
    merged,
    mergeExposeHeaders(exposeHeaders, RATE_LIMIT_EXPOSE_TOKENS)
  );
  return merged;
}

function sanitizeFallbackHeaders(
  headers: Readonly<Record<string, string>>,
  options?: {
    readonly allowOriginEcho?: boolean;
    readonly expectedOrigin?: string | null;
    readonly exposeHeaders?: string | null;
    readonly includeRateLimitExpose?: boolean;
  }
): Record<string, string> {
  const sanitized: Record<string, string> = {};
  copySanitizedHeaders(headers, sanitized, {
    allowOriginEcho: options?.allowOriginEcho === true,
    expectedOrigin: options?.expectedOrigin ?? null,
    skipKeys: FORBIDDEN_COPIED_HEADERS,
  });
  const effectiveExpose = options?.includeRateLimitExpose
    ? mergeExposeHeaders(options.exposeHeaders, RATE_LIMIT_EXPOSE_TOKENS)
    : mergeExposeHeaders(options?.exposeHeaders);
  applyCanonicalInvariantHeaders(sanitized, effectiveExpose);
  return sanitized;
}

function internalErrorResponse(
  headers: Readonly<Record<string, string>> = FALLBACK_NO_STORE_HEADERS,
  options?: {
    readonly allowOriginEcho?: boolean;
    readonly expectedOrigin?: string | null;
    readonly exposeHeaders?: string | null;
    readonly includeRateLimitExpose?: boolean;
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

function readValidErrorStatus(raw: unknown): number | null {
  if (
    typeof raw === 'number' &&
    !Object.is(raw, -0) &&
    Number.isSafeInteger(raw) &&
    raw >= 400 &&
    raw <= 599
  ) {
    return raw;
  }
  return null;
}

function clampErrorHttpStatus(raw: unknown, fallback = 500): number {
  return readValidErrorStatus(raw) ?? fallback;
}

function readSafeErrorCode(raw: unknown): string | null {
  if (
    typeof raw !== 'string' ||
    HAS_CONTROL_CHAR_RE.test(raw) ||
    HAS_LONE_SURROGATE_RE.test(raw)
  ) {
    return null;
  }
  const trimmed = raw.trim();
  return SAFE_ERROR_CODE_RE.test(trimmed) ? trimmed : null;
}

function sanitizeErrorMessage(raw: unknown, fallback: string): string {
  if (typeof raw !== 'string') {
    return fallback;
  }
  const cleaned = sanitizeInlineText(raw, MAX_ERROR_MESSAGE_LENGTH, true);
  return cleaned || fallback;
}

function applySecurityResponseHeaders(
  headerTarget: Headers,
  options: {
    readonly status: number;
    readonly allowOriginEcho: boolean;
    readonly expectedOrigin: string | null;
    readonly exposeHeaders: string | null;
    readonly includeRateLimitExpose: boolean;
    readonly retryAfterSeconds?: number;
    readonly rateLimit?: {
      readonly limit: number;
      readonly resetSeconds: number;
      readonly windowSeconds: number;
    };
  }
): void {
  headerTarget.set('Cache-Control', 'private, no-store');
  headerTarget.set('Vary', 'Origin');
  headerTarget.set('X-Content-Type-Options', 'nosniff');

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
  const acac = headerTarget.get('Access-Control-Allow-Credentials');
  if (acac !== null && acac.trim().toLowerCase() !== 'true') {
    headerTarget.delete('Access-Control-Allow-Credentials');
  }
  if (!options.allowOriginEcho) {
    headerTarget.delete('Access-Control-Allow-Credentials');
    headerTarget.delete('Access-Control-Allow-Methods');
    headerTarget.delete('Access-Control-Allow-Headers');
  }

  const existingExpose = headerTarget.get('Access-Control-Expose-Headers');
  const mergedExpose = options.includeRateLimitExpose
    ? mergeExposeHeaders(
        options.exposeHeaders,
        existingExpose,
        RATE_LIMIT_EXPOSE_TOKENS
      )
    : mergeExposeHeaders(options.exposeHeaders, existingExpose);
  if (mergedExpose) {
    headerTarget.set('Access-Control-Expose-Headers', mergedExpose);
  } else if (existingExpose !== null) {
    headerTarget.delete('Access-Control-Expose-Headers');
  }

  if (options.status === 429) {
    if (options.retryAfterSeconds !== undefined) {
      headerTarget.set('Retry-After', String(options.retryAfterSeconds));
    }
    if (options.rateLimit) {
      const existingLimit = headerTarget.get('RateLimit-Limit')?.trim() ?? '';
      if (!POSITIVE_INT_HEADER_RE.test(existingLimit)) {
        headerTarget.set('RateLimit-Limit', String(options.rateLimit.limit));
      }
      const existingRemaining =
        headerTarget.get('RateLimit-Remaining')?.trim() ?? '';
      if (!NON_NEGATIVE_INT_HEADER_RE.test(existingRemaining)) {
        headerTarget.set('RateLimit-Remaining', '0');
      }
      const existingReset = headerTarget.get('RateLimit-Reset')?.trim() ?? '';
      if (!POSITIVE_INT_HEADER_RE.test(existingReset)) {
        headerTarget.set(
          'RateLimit-Reset',
          String(options.rateLimit.resetSeconds)
        );
      }
      headerTarget.set(
        'RateLimit-Policy',
        `${options.rateLimit.limit};w=${options.rateLimit.windowSeconds}`
      );
    } else {
      headerTarget.delete('RateLimit-Policy');
    }
  }
}

function ensurePrivateNoStore(
  response: unknown,
  options: {
    readonly fallbackHeaders: Readonly<Record<string, string>>;
    readonly allowOriginEcho: boolean;
    readonly expectedOrigin: string | null;
    readonly exposeHeaders: string | null;
    readonly includeRateLimitExpose: boolean;
    readonly retryAfterSeconds?: number;
    readonly rateLimit?: {
      readonly limit: number;
      readonly resetSeconds: number;
      readonly windowSeconds: number;
    };
  }
): NextResponse {
  const errorOpts = {
    allowOriginEcho: options.allowOriginEcho,
    expectedOrigin: options.expectedOrigin,
    exposeHeaders: options.exposeHeaders,
    includeRateLimitExpose: options.includeRateLimitExpose,
  };
  if (!safeIsResponse(response)) {
    return internalErrorResponse(options.fallbackHeaders, errorOpts);
  }
  const status = safeReadHttpStatus(response, 400, 599);
  if (status === null) {
    return internalErrorResponse(options.fallbackHeaders, errorOpts);
  }
  const headerOpts = {
    status,
    allowOriginEcho: options.allowOriginEcho,
    expectedOrigin: options.expectedOrigin,
    exposeHeaders: options.exposeHeaders,
    includeRateLimitExpose: options.includeRateLimitExpose,
    retryAfterSeconds: status === 429 ? options.retryAfterSeconds : undefined,
    rateLimit: status === 429 ? options.rateLimit : undefined,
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
    return internalErrorResponse(options.fallbackHeaders, errorOpts);
  }
}

async function resolvePlaceIdParam(
  context: { params: Promise<{ id: string }> } | undefined
): Promise<
  { readonly ok: true; readonly placeId: string } | { readonly ok: false }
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
      typeof rawIdProp.value !== 'string' ||
      rawIdProp.value.length === 0 ||
      rawIdProp.value.length > MAX_UUID_PARAM_LENGTH ||
      HAS_CONTROL_CHAR_RE.test(rawIdProp.value) ||
      HAS_LONE_SURROGATE_RE.test(rawIdProp.value)
    ) {
      return { ok: false };
    }
    const placeId = rawIdProp.value.trim();
    if (isValidUuid(placeId) !== true) {
      return { ok: false };
    }
    return { ok: true, placeId };
  } catch {
    return { ok: false };
  }
}

function validateAuthUserId(rawUserId: unknown): string | null {
  if (!isSafeStringValue(rawUserId, MAX_USER_ID_LENGTH)) {
    return null;
  }
  return rawUserId.trim();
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
  if (!userIdProp.ok || !userIdProp.present) {
    return { kind: 'malformed' };
  }
  const trimmedUserId = validateAuthUserId(userIdProp.value);
  if (trimmedUserId === null) {
    return { kind: 'malformed' };
  }
  return { kind: 'ok', userId: trimmedUserId };
}

function validateOptionalAuthEnvelope(
  rawOptionalAuth: unknown
): ValidatedOptionalAuthEnvelope {
  if (!isStrictPlainRecord(rawOptionalAuth)) {
    return { kind: 'malformed' };
  }
  const kindProp = safeOwnProp(rawOptionalAuth, 'kind');
  if (!kindProp.ok || !kindProp.present || typeof kindProp.value !== 'string') {
    return { kind: 'malformed' };
  }

  if (kindProp.value === 'anonymous') {
    return { kind: 'anonymous' };
  }

  if (kindProp.value === 'rejected') {
    const responseProp = safeOwnProp(rawOptionalAuth, 'response');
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

  if (kindProp.value === 'authenticated') {
    const authProp = safeOwnProp(rawOptionalAuth, 'auth');
    if (
      !authProp.ok ||
      !authProp.present ||
      !isStrictPlainRecord(authProp.value)
    ) {
      return { kind: 'malformed' };
    }
    const okProp = safeOwnProp(authProp.value, 'ok');
    if (!okProp.ok || (okProp.present && okProp.value !== true)) {
      return { kind: 'malformed' };
    }
    const userIdProp = safeOwnProp(authProp.value, 'userId');
    if (!userIdProp.ok || !userIdProp.present) {
      return { kind: 'malformed' };
    }
    const userId = validateAuthUserId(userIdProp.value);
    if (userId === null) {
      return { kind: 'malformed' };
    }
    const rateClientProp = safeOwnProp(authProp.value, 'rateClient');
    if (!rateClientProp.ok) {
      return { kind: 'malformed' };
    }
    const rateClient =
      rateClientProp.present && isNonArrayObject(rateClientProp.value)
        ? rateClientProp.value
        : null;
    return { kind: 'authenticated', userId, rateClient };
  }

  return { kind: 'malformed' };
}

function clampPositiveSeconds(raw: unknown): number | null {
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
  return clampPositiveSeconds(deltaSeconds);
}

function normalizeRateLimitEnvelope(
  rawLimit: unknown,
  defaultLimit: number,
  defaultWindowSeconds: number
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
      : defaultLimit;

  const rawRemaining =
    typeof remainingProp.value === 'number' &&
    Number.isFinite(remainingProp.value)
      ? Math.max(0, Math.min(safeLimit, Math.floor(remainingProp.value)))
      : 0;
  const safeRemaining = Object.is(rawRemaining, -0) ? 0 : rawRemaining;

  const clampedReset = clampPositiveSeconds(resetProp.value);
  const clampedRetryAfter = clampPositiveSeconds(retryAfterProp.value);
  const derivedFromResetAt = resetAtProp.present
    ? deriveResetSecondsFromResetAt(resetAtProp.value)
    : null;

  const safeResetSeconds =
    clampedReset ??
    derivedFromResetAt ??
    clampedRetryAfter ??
    defaultWindowSeconds;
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
  if (!valueProp.ok || !valueProp.present) {
    return { kind: 'malformed' };
  }
  if (!isStrictPlainRecord(valueProp.value)) {
    return { kind: 'invalid_body' };
  }
  return { kind: 'ok', payload: valueProp.value };
}

function validateEmailResultEnvelope(
  rawEmailResult: unknown
): ValidatedEmailEnvelope {
  if (!isStrictPlainRecord(rawEmailResult)) {
    return { kind: 'malformed' };
  }
  const okProp = safeOwnProp(rawEmailResult, 'ok');
  if (!okProp.ok || !okProp.present || typeof okProp.value !== 'boolean') {
    return { kind: 'malformed' };
  }
  if (!okProp.value) {
    const errorProp = safeOwnProp(rawEmailResult, 'error');
    const codeProp = safeOwnProp(rawEmailResult, 'code');
    if (!errorProp.ok || !codeProp.ok) {
      return { kind: 'malformed' };
    }
    return {
      kind: 'error',
      error: sanitizeErrorMessage(
        errorProp.present ? errorProp.value : undefined,
        'Please enter a valid business email address.'
      ),
      code:
        readSafeErrorCode(codeProp.present ? codeProp.value : undefined) ??
        'INVALID_EMAIL',
    };
  }

  const emailProp = safeOwnProp(rawEmailResult, 'email');
  const domainProp = safeOwnProp(rawEmailResult, 'domain');
  if (
    !emailProp.ok ||
    !emailProp.present ||
    !domainProp.ok ||
    !domainProp.present ||
    !isSafeStringValue(emailProp.value, MAX_EMAIL_LENGTH) ||
    !isSafeStringValue(domainProp.value, MAX_HOST_LENGTH)
  ) {
    return { kind: 'malformed' };
  }
  return {
    kind: 'ok',
    email: emailProp.value.trim(),
    domain: domainProp.value.trim(),
  };
}

function cloneSafePlainMetadata(
  rawMeta: unknown
): Record<string, unknown> | null {
  if (!isStrictPlainRecord(rawMeta) || hasOwnToJson(rawMeta)) {
    return null;
  }
  let keys: string[];
  try {
    keys = Object.keys(rawMeta);
  } catch {
    return null;
  }
  const clean: Record<string, unknown> = {};
  for (let i = 0; i < keys.length; i += 1) {
    const key = keys[i]!;
    if (UNSAFE_OBJECT_KEYS.has(key.toLowerCase())) {
      return null;
    }
    const prop = safeOwnProp(rawMeta, key);
    if (!prop.ok) {
      return null;
    }
    if (prop.present) {
      setSafeOwnProperty(clean, key, prop.value);
    }
  }
  return clean;
}

function validateClaimObject(
  rawClaim: unknown
): Record<string, unknown> | null {
  if (!isStrictPlainRecord(rawClaim) || hasOwnToJson(rawClaim)) {
    return null;
  }
  const idProp = safeOwnProp(rawClaim, 'id');
  if (
    !idProp.ok ||
    !idProp.present ||
    !isSafeStringValue(idProp.value, MAX_USER_ID_LENGTH)
  ) {
    return null;
  }

  let keys: string[];
  try {
    keys = Object.keys(rawClaim);
  } catch {
    return null;
  }

  const clean: Record<string, unknown> = {};
  for (let i = 0; i < keys.length; i += 1) {
    const key = keys[i]!;
    const lower = key.toLowerCase();
    if (UNSAFE_OBJECT_KEYS.has(lower)) {
      return null;
    }
    if (lower === 'verification_token_hash') {
      continue;
    }
    const prop = safeOwnProp(rawClaim, key);
    if (!prop.ok) {
      return null;
    }
    if (!prop.present) continue;
    if (key === 'metadata' && prop.value !== null && prop.value !== undefined) {
      const cleanMeta = cloneSafePlainMetadata(prop.value);
      if (!cleanMeta) {
        return null;
      }
      setSafeOwnProperty(clean, key, cleanMeta);
      continue;
    }
    setSafeOwnProperty(clean, key, prop.value);
  }

  return clean;
}

function validateTargetResultEnvelope(
  rawTargetResult: unknown
): ValidatedTargetEnvelope {
  if (!isStrictPlainRecord(rawTargetResult)) {
    return { kind: 'malformed' };
  }
  const okProp = safeOwnProp(rawTargetResult, 'ok');
  if (!okProp.ok || !okProp.present || typeof okProp.value !== 'boolean') {
    return { kind: 'malformed' };
  }

  if (!okProp.value) {
    const statusProp = safeOwnProp(rawTargetResult, 'status');
    const codeProp = safeOwnProp(rawTargetResult, 'code');
    const errorProp = safeOwnProp(rawTargetResult, 'error');
    if (!statusProp.ok || !codeProp.ok || !errorProp.ok) {
      return { kind: 'malformed' };
    }
    const rawValidStatus = readValidErrorStatus(
      statusProp.present ? statusProp.value : undefined
    );
    const exactCode = readSafeErrorCode(
      codeProp.present ? codeProp.value : undefined
    );
    return {
      kind: 'error',
      status: rawValidStatus ?? 500,
      code: exactCode ?? 'QUERY_FAILED',
      error: sanitizeErrorMessage(
        errorProp.present ? errorProp.value : undefined,
        'Could not load place details'
      ),
      exactSchemaUnavailable:
        rawValidStatus === 503 && exactCode === 'schema_unavailable',
    };
  }

  const targetProp = safeOwnProp(rawTargetResult, 'target');
  if (
    !targetProp.ok ||
    !targetProp.present ||
    !isStrictPlainRecord(targetProp.value)
  ) {
    return { kind: 'malformed' };
  }
  const placeIdProp = safeOwnProp(targetProp.value, 'placeId');
  const itemIdProp = safeOwnProp(targetProp.value, 'itemId');
  const websiteHostProp = safeOwnProp(targetProp.value, 'websiteHost');
  if (
    !placeIdProp.ok ||
    !placeIdProp.present ||
    !itemIdProp.ok ||
    !itemIdProp.present ||
    !websiteHostProp.ok ||
    !websiteHostProp.present ||
    !isSafeStringValue(placeIdProp.value, MAX_UUID_PARAM_LENGTH) ||
    !isSafeStringValue(itemIdProp.value, MAX_UUID_PARAM_LENGTH)
  ) {
    return { kind: 'malformed' };
  }
  let websiteHost: string | null = null;
  if (websiteHostProp.value !== null) {
    if (!isSafeStringValue(websiteHostProp.value, MAX_HOST_LENGTH)) {
      return { kind: 'malformed' };
    }
    websiteHost = websiteHostProp.value.trim();
  }

  return {
    kind: 'ok',
    target: {
      placeId: placeIdProp.value.trim(),
      itemId: itemIdProp.value.trim(),
      websiteHost,
    },
  };
}

function validateStatusResultEnvelope(
  rawStatusResult: unknown
): ValidatedStatusEnvelope {
  if (!isStrictPlainRecord(rawStatusResult)) {
    return { kind: 'malformed' };
  }
  const okProp = safeOwnProp(rawStatusResult, 'ok');
  if (!okProp.ok || !okProp.present || typeof okProp.value !== 'boolean') {
    return { kind: 'malformed' };
  }

  if (!okProp.value) {
    const statusProp = safeOwnProp(rawStatusResult, 'status');
    const codeProp = safeOwnProp(rawStatusResult, 'code');
    const errorProp = safeOwnProp(rawStatusResult, 'error');
    if (!statusProp.ok || !codeProp.ok || !errorProp.ok) {
      return { kind: 'malformed' };
    }
    const rawValidStatus = readValidErrorStatus(
      statusProp.present ? statusProp.value : undefined
    );
    const exactCode = readSafeErrorCode(
      codeProp.present ? codeProp.value : undefined
    );
    return {
      kind: 'error',
      status: rawValidStatus ?? 500,
      code: exactCode ?? 'QUERY_FAILED',
      error: sanitizeErrorMessage(
        errorProp.present ? errorProp.value : undefined,
        'Could not load claim status'
      ),
      exactSchemaUnavailable:
        rawValidStatus === 503 && exactCode === 'schema_unavailable',
    };
  }

  const dataProp = safeOwnProp(rawStatusResult, 'data');
  if (
    !dataProp.ok ||
    !dataProp.present ||
    !isStrictPlainRecord(dataProp.value) ||
    hasOwnToJson(dataProp.value)
  ) {
    return { kind: 'malformed' };
  }

  const placeIdProp = safeOwnProp(dataProp.value, 'place_id');
  const hasVerifiedProp = safeOwnProp(dataProp.value, 'has_verified_owner');
  const isVerifiedProp = safeOwnProp(dataProp.value, 'is_verified_owner');
  const websiteHostProp = safeOwnProp(dataProp.value, 'website_host');
  const myClaimProp = safeOwnProp(dataProp.value, 'my_claim');

  if (
    !placeIdProp.ok ||
    !placeIdProp.present ||
    !isSafeStringValue(placeIdProp.value, MAX_UUID_PARAM_LENGTH) ||
    !hasVerifiedProp.ok ||
    !hasVerifiedProp.present ||
    typeof hasVerifiedProp.value !== 'boolean' ||
    !isVerifiedProp.ok ||
    !isVerifiedProp.present ||
    typeof isVerifiedProp.value !== 'boolean' ||
    !websiteHostProp.ok ||
    !websiteHostProp.present ||
    !myClaimProp.ok ||
    !myClaimProp.present
  ) {
    return { kind: 'malformed' };
  }

  let websiteHost: string | null = null;
  if (websiteHostProp.value !== null) {
    if (!isSafeStringValue(websiteHostProp.value, MAX_HOST_LENGTH)) {
      return { kind: 'malformed' };
    }
    websiteHost = websiteHostProp.value.trim();
  }

  let myClaim: PlaceClaimStatusPayload['my_claim'] = null;
  if (myClaimProp.value !== null) {
    const cleanClaim = validateClaimObject(myClaimProp.value);
    if (!cleanClaim) {
      return { kind: 'malformed' };
    }
    myClaim = cleanClaim as unknown as PlaceClaimStatusPayload['my_claim'];
  }

  return {
    kind: 'ok',
    data: {
      place_id: placeIdProp.value.trim(),
      has_verified_owner: hasVerifiedProp.value,
      is_verified_owner: isVerifiedProp.value,
      website_host: websiteHost,
      my_claim: myClaim,
    },
  };
}

function validateCreatedEnvelope(
  rawCreated: unknown
): ValidatedCreatedEnvelope {
  if (!isStrictPlainRecord(rawCreated)) {
    return { kind: 'malformed' };
  }
  const okProp = safeOwnProp(rawCreated, 'ok');
  if (!okProp.ok || !okProp.present || typeof okProp.value !== 'boolean') {
    return { kind: 'malformed' };
  }

  if (!okProp.value) {
    const statusProp = safeOwnProp(rawCreated, 'status');
    const codeProp = safeOwnProp(rawCreated, 'code');
    const errorProp = safeOwnProp(rawCreated, 'error');
    if (!statusProp.ok || !codeProp.ok || !errorProp.ok) {
      return { kind: 'malformed' };
    }
    return {
      kind: 'error',
      status: clampErrorHttpStatus(
        statusProp.present ? statusProp.value : undefined,
        500
      ),
      code:
        readSafeErrorCode(codeProp.present ? codeProp.value : undefined) ??
        'DB_INSERT_FAILED',
      error: sanitizeErrorMessage(
        errorProp.present ? errorProp.value : undefined,
        'Could not submit ownership claim'
      ),
    };
  }

  const claimProp = safeOwnProp(rawCreated, 'claim');
  if (!claimProp.ok || !claimProp.present) {
    return { kind: 'malformed' };
  }
  const cleanClaim = validateClaimObject(claimProp.value);
  if (!cleanClaim) {
    return { kind: 'malformed' };
  }

  const dnsProp = safeOwnProp(rawCreated, 'dnsTxtRecord');
  if (!dnsProp.ok) {
    return { kind: 'malformed' };
  }
  let dnsTxtRecord: string | undefined;
  if (dnsProp.present && dnsProp.value !== undefined) {
    if (!isSafeStringValue(dnsProp.value, MAX_DNS_TXT_RECORD_LENGTH)) {
      return { kind: 'malformed' };
    }
    dnsTxtRecord = dnsProp.value.trim();
  }

  return {
    kind: 'ok',
    claim: cleanClaim,
    ...(dnsTxtRecord !== undefined ? { dnsTxtRecord } : {}),
  };
}

function validateVerifyResultEnvelope(
  rawResult: unknown
): ValidatedVerifyEnvelope {
  if (!isStrictPlainRecord(rawResult)) {
    return { kind: 'malformed' };
  }
  const okProp = safeOwnProp(rawResult, 'ok');
  if (!okProp.ok || !okProp.present || typeof okProp.value !== 'boolean') {
    return { kind: 'malformed' };
  }

  if (!okProp.value) {
    const statusProp = safeOwnProp(rawResult, 'status');
    const codeProp = safeOwnProp(rawResult, 'code');
    const errorProp = safeOwnProp(rawResult, 'error');
    if (!statusProp.ok || !codeProp.ok || !errorProp.ok) {
      return { kind: 'malformed' };
    }
    return {
      kind: 'error',
      status: clampErrorHttpStatus(
        statusProp.present ? statusProp.value : undefined,
        500
      ),
      code:
        readSafeErrorCode(codeProp.present ? codeProp.value : undefined) ??
        'UPDATE_FAILED',
      error: sanitizeErrorMessage(
        errorProp.present ? errorProp.value : undefined,
        'Could not verify business claim'
      ),
    };
  }

  const claimProp = safeOwnProp(rawResult, 'claim');
  if (!claimProp.ok || !claimProp.present) {
    return { kind: 'malformed' };
  }
  const cleanClaim = validateClaimObject(claimProp.value);
  if (!cleanClaim) {
    return { kind: 'malformed' };
  }

  return {
    kind: 'ok',
    claim: cleanClaim,
  };
}

export async function OPTIONS(request: NextRequest): Promise<NextResponse> {
  let safeErrorHeaders: Readonly<Record<string, string>> =
    FALLBACK_NO_STORE_HEADERS;
  let allowOriginEcho = false;
  let validatedOrigin: string | null = null;
  let exposeHeaders: string | null = null;

  try {
    const cors = buildCorsHeaders(request, false);
    allowOriginEcho = cors.allowOriginEcho;
    validatedOrigin = cors.allowOriginEcho ? cors.origin : null;
    exposeHeaders = cors.exposeHeaders;
    safeErrorHeaders = Object.freeze({ ...cors.headers });

    if (!cors.originAllowed) {
      return originNotAllowedResponse(cors.headers);
    }
    return new NextResponse(null, { status: 204, headers: cors.headers });
  } catch (error) {
    safeLogError(
      'unexpected error handling place claim OPTIONS',
      undefined,
      error
    );
    return internalErrorResponse(safeErrorHeaders, {
      allowOriginEcho,
      expectedOrigin: validatedOrigin,
      exposeHeaders,
      includeRateLimitExpose: false,
    });
  }
}

export async function GET(
  request: NextRequest,
  context: { params: Promise<{ id: string }> }
): Promise<NextResponse> {
  let safeErrorHeaders: Readonly<Record<string, string>> =
    FALLBACK_NO_STORE_HEADERS;
  let allowOriginEcho = false;
  let validatedOrigin: string | null = null;
  let exposeHeaders: string | null = null;
  let placeId = '';

  try {
    const cors = buildCorsHeaders(request, false);
    const headers = cors.headers;
    allowOriginEcho = cors.allowOriginEcho;
    validatedOrigin = cors.allowOriginEcho ? cors.origin : null;
    exposeHeaders = cors.exposeHeaders;
    safeErrorHeaders = Object.freeze({ ...headers });

    const paramsResult = await resolvePlaceIdParam(context);
    if (!paramsResult.ok) {
      return NextResponse.json(
        { ok: false, error: 'Invalid place ID', code: 'INVALID_PLACE_ID' },
        { status: 400, headers }
      );
    }
    placeId = paramsResult.placeId;

    const rawReadClient: unknown = getPlaceClaimsReadClient();
    if (rawReadClient === null || rawReadClient === undefined) {
      return NextResponse.json(
        {
          ok: true,
          data: {
            place_id: placeId,
            has_verified_owner: false,
            is_verified_owner: false,
            website_host: null,
            my_claim: null,
          },
        },
        { status: 200, headers }
      );
    }
    if (!isNonArrayObject(rawReadClient)) {
      safeLogError('malformed client from getPlaceClaimsReadClient', {
        placeId,
      });
      return internalErrorResponse(safeErrorHeaders, {
        allowOriginEcho,
        expectedOrigin: validatedOrigin,
        exposeHeaders,
        includeRateLimitExpose: false,
      });
    }
    const readClient = rawReadClient as unknown as PlaceClaimsAdminClient;

    const rawTargetResult: unknown = await resolvePlaceClaimTarget(
      readClient,
      placeId
    );
    const targetResult = validateTargetResultEnvelope(rawTargetResult);
    if (targetResult.kind === 'malformed') {
      safeLogError('malformed envelope from resolvePlaceClaimTarget', {
        placeId,
      });
      return internalErrorResponse(safeErrorHeaders, {
        allowOriginEcho,
        expectedOrigin: validatedOrigin,
        exposeHeaders,
        includeRateLimitExpose: false,
      });
    }
    if (targetResult.kind === 'error') {
      if (targetResult.exactSchemaUnavailable) {
        return NextResponse.json(
          {
            ok: true,
            data: {
              place_id: placeId,
              has_verified_owner: false,
              is_verified_owner: false,
              website_host: null,
              my_claim: null,
            },
          },
          { status: 200, headers }
        );
      }
      return NextResponse.json(
        { ok: false, error: targetResult.error, code: targetResult.code },
        { status: targetResult.status, headers }
      );
    }

    const rawOptionalAuth: unknown =
      await tryAuthenticateOptionalPlaceClaimUser(request, { ...headers });
    const optionalAuth = validateOptionalAuthEnvelope(rawOptionalAuth);
    if (optionalAuth.kind === 'malformed') {
      safeLogError(
        'malformed envelope from tryAuthenticateOptionalPlaceClaimUser',
        { placeId }
      );
      return internalErrorResponse(safeErrorHeaders, {
        allowOriginEcho,
        expectedOrigin: validatedOrigin,
        exposeHeaders,
        includeRateLimitExpose: false,
      });
    }
    if (optionalAuth.kind === 'rejected') {
      return ensurePrivateNoStore(optionalAuth.response, {
        fallbackHeaders: safeErrorHeaders,
        allowOriginEcho,
        expectedOrigin: validatedOrigin,
        exposeHeaders,
        includeRateLimitExpose: false,
      });
    }
    const viewerUserId =
      optionalAuth.kind === 'authenticated' ? optionalAuth.userId : null;
    const userRateClient =
      optionalAuth.kind === 'authenticated'
        ? (optionalAuth.rateClient as never)
        : null;

    const rawAdminClient: unknown = getPlaceClaimsAdminClient();
    if (
      rawAdminClient !== null &&
      rawAdminClient !== undefined &&
      !isNonArrayObject(rawAdminClient)
    ) {
      safeLogError('malformed client from getPlaceClaimsAdminClient', {
        placeId,
      });
      return internalErrorResponse(safeErrorHeaders, {
        allowOriginEcho,
        expectedOrigin: validatedOrigin,
        exposeHeaders,
        includeRateLimitExpose: false,
      });
    }
    const adminClient = (rawAdminClient ??
      null) as unknown as PlaceClaimsAdminClient | null;

    const rawStatusResult: unknown = await getPlaceClaimStatus(
      readClient,
      targetResult.target,
      viewerUserId,
      {
        userRateClient,
        adminClient,
      }
    );
    const statusResult = validateStatusResultEnvelope(rawStatusResult);
    if (statusResult.kind === 'malformed') {
      safeLogError('malformed envelope from getPlaceClaimStatus', { placeId });
      return internalErrorResponse(safeErrorHeaders, {
        allowOriginEcho,
        expectedOrigin: validatedOrigin,
        exposeHeaders,
        includeRateLimitExpose: false,
      });
    }
    if (statusResult.kind === 'error') {
      if (statusResult.exactSchemaUnavailable) {
        return NextResponse.json(
          {
            ok: true,
            data: {
              place_id: placeId,
              has_verified_owner: false,
              is_verified_owner: false,
              website_host: targetResult.target.websiteHost,
              my_claim: null,
            },
          },
          { status: 200, headers }
        );
      }
      safeLogError('failed to read place claim status', {
        placeId,
        code: statusResult.code,
        status: statusResult.status,
      });
      return NextResponse.json(
        { ok: false, error: statusResult.error, code: statusResult.code },
        { status: statusResult.status, headers }
      );
    }

    return NextResponse.json(
      { ok: true, data: statusResult.data },
      { status: 200, headers }
    );
  } catch (error) {
    safeLogError(
      'unexpected error reading place claim status',
      { placeId: placeId || undefined },
      error
    );
    return internalErrorResponse(safeErrorHeaders, {
      allowOriginEcho,
      expectedOrigin: validatedOrigin,
      exposeHeaders,
      includeRateLimitExpose: false,
    });
  }
}

export async function POST(
  request: NextRequest,
  context: { params: Promise<{ id: string }> }
): Promise<NextResponse> {
  let safeErrorHeaders: Readonly<Record<string, string>> =
    FALLBACK_RATE_LIMITED_HEADERS;
  let allowOriginEcho = false;
  let validatedOrigin: string | null = null;
  let exposeHeaders: string | null = DEFAULT_RATE_LIMIT_EXPOSE_HEADERS;
  let placeId = '';

  try {
    const cors = buildWriteRouteHeaders(
      request,
      PLACE_CLAIM_CREATE_RATE_LIMIT,
      PLACE_CLAIM_CREATE_WINDOW_SECONDS
    );
    let headers = cors.headers;
    allowOriginEcho = cors.allowOriginEcho;
    validatedOrigin = cors.allowOriginEcho ? cors.origin : null;
    exposeHeaders = cors.exposeHeaders;
    safeErrorHeaders = Object.freeze({ ...headers });

    if (!cors.originAllowed) {
      return originNotAllowedResponse(headers);
    }

    const paramsResult = await resolvePlaceIdParam(context);
    if (!paramsResult.ok) {
      return NextResponse.json(
        { ok: false, error: 'Invalid place ID', code: 'INVALID_PLACE_ID' },
        { status: 400, headers }
      );
    }
    placeId = paramsResult.placeId;

    const rawAuth: unknown = await authenticatePlaceClaimUser(
      request,
      'submit place ownership claim',
      { ...headers }
    );
    const auth = validateAuthEnvelope(rawAuth);
    if (auth.kind === 'malformed') {
      safeLogError('malformed envelope from authenticatePlaceClaimUser', {
        placeId,
      });
      return internalErrorResponse(safeErrorHeaders, {
        allowOriginEcho,
        expectedOrigin: validatedOrigin,
        exposeHeaders,
        includeRateLimitExpose: true,
      });
    }
    if (auth.kind === 'rejected') {
      return ensurePrivateNoStore(auth.response, {
        fallbackHeaders: safeErrorHeaders,
        allowOriginEcho,
        expectedOrigin: validatedOrigin,
        exposeHeaders,
        includeRateLimitExpose: true,
      });
    }

    const rawLimit: unknown = checkPlaceClaimCreateRateLimit(auth.userId);
    const limit = normalizeRateLimitEnvelope(
      rawLimit,
      PLACE_CLAIM_CREATE_RATE_LIMIT,
      PLACE_CLAIM_CREATE_WINDOW_SECONDS
    );
    if (!limit) {
      safeLogError('malformed envelope from checkPlaceClaimCreateRateLimit', {
        placeId,
      });
      return internalErrorResponse(safeErrorHeaders, {
        allowOriginEcho,
        expectedOrigin: validatedOrigin,
        exposeHeaders,
        includeRateLimitExpose: true,
      });
    }
    if (!limit.allowed) {
      return ensurePrivateNoStore(
        rateLimitExceededResponse(
          'Too many ownership claim requests. Please wait before submitting again.',
          { ...headers },
          limit.retryAfterSeconds,
          {
            limit: limit.limit,
            resetSeconds: limit.resetSeconds,
            windowSeconds: PLACE_CLAIM_CREATE_WINDOW_SECONDS,
          }
        ),
        {
          fallbackHeaders: safeErrorHeaders,
          allowOriginEcho,
          expectedOrigin: validatedOrigin,
          exposeHeaders,
          includeRateLimitExpose: true,
          retryAfterSeconds: limit.retryAfterSeconds,
          rateLimit: {
            limit: limit.limit,
            resetSeconds: limit.resetSeconds,
            windowSeconds: PLACE_CLAIM_CREATE_WINDOW_SECONDS,
          },
        }
      );
    }
    headers = mergeRateLimitHeadersInto(
      headers,
      limit,
      PLACE_CLAIM_CREATE_WINDOW_SECONDS,
      exposeHeaders
    );
    safeErrorHeaders = Object.freeze({ ...headers });

    const rawBodyResult: unknown = await readBoundedJsonBody(
      request,
      MAX_CLAIM_BODY_BYTES
    );
    const bodyEnvelope = validateBodyEnvelope(rawBodyResult);
    if (bodyEnvelope.kind === 'malformed') {
      safeLogError('malformed envelope from readBoundedJsonBody', { placeId });
      return internalErrorResponse(safeErrorHeaders, {
        allowOriginEcho,
        expectedOrigin: validatedOrigin,
        exposeHeaders,
        includeRateLimitExpose: true,
      });
    }
    if (bodyEnvelope.kind === 'too_large') {
      return ensurePrivateNoStore(payloadTooLargeResponse({ ...headers }), {
        fallbackHeaders: safeErrorHeaders,
        allowOriginEcho,
        expectedOrigin: validatedOrigin,
        exposeHeaders,
        includeRateLimitExpose: true,
      });
    }
    if (bodyEnvelope.kind === 'invalid_body') {
      return invalidBodyResponse(headers);
    }

    const record = bodyEnvelope.payload;
    const methodProp = safeOwnProp(record, 'verification_method');
    const emailProp = safeOwnProp(record, 'business_email');
    const evidenceProp = safeOwnProp(record, 'evidence_note');
    if (!methodProp.ok || !emailProp.ok || !evidenceProp.ok) {
      return invalidBodyResponse(headers);
    }

    const ownMethod = methodProp.present ? methodProp.value : undefined;
    const rawMethod =
      typeof ownMethod === 'string' &&
      ownMethod.length <= MAX_METHOD_LENGTH &&
      !HAS_CONTROL_CHAR_RE.test(ownMethod) &&
      !HAS_LONE_SURROGATE_RE.test(ownMethod)
        ? ownMethod.trim()
        : '';
    if (!SUBMISSION_METHOD_SET.has(rawMethod)) {
      return NextResponse.json(
        {
          ok: false,
          error:
            'Invalid verification_method. Must be "domain_email", "dns_txt", or "manual_docs".',
          code: 'INVALID_VERIFICATION_METHOD',
        },
        { status: 400, headers }
      );
    }
    const verificationMethod = rawMethod as PlaceClaimSubmissionMethod;

    const ownBusinessEmail = emailProp.present ? emailProp.value : undefined;
    const rawEmailResult: unknown = normalizeBusinessEmail(ownBusinessEmail);
    const emailResult = validateEmailResultEnvelope(rawEmailResult);
    if (emailResult.kind === 'malformed') {
      safeLogError('malformed envelope from normalizeBusinessEmail', {
        placeId,
      });
      return internalErrorResponse(safeErrorHeaders, {
        allowOriginEcho,
        expectedOrigin: validatedOrigin,
        exposeHeaders,
        includeRateLimitExpose: true,
      });
    }
    if (emailResult.kind === 'error') {
      return NextResponse.json(
        { ok: false, error: emailResult.error, code: emailResult.code },
        { status: 400, headers }
      );
    }

    const ownEvidenceNote = evidenceProp.present
      ? evidenceProp.value
      : undefined;
    const cleanedEvidence =
      typeof ownEvidenceNote === 'string' && ownEvidenceNote.trim()
        ? sanitizePlacePhotoText(ownEvidenceNote, PLACE_CLAIM_EVIDENCE_NOTE_MAX)
        : '';
    const evidenceNote = cleanedEvidence || null;

    const rawAdminClient: unknown = getPlaceClaimsAdminClient();
    if (rawAdminClient === null || rawAdminClient === undefined) {
      return NextResponse.json(
        {
          ok: false,
          error: 'Business claims service is not configured',
          code: 'schema_unavailable',
        },
        { status: 503, headers }
      );
    }
    if (!isNonArrayObject(rawAdminClient)) {
      safeLogError('malformed client from getPlaceClaimsAdminClient', {
        placeId,
      });
      return internalErrorResponse(safeErrorHeaders, {
        allowOriginEcho,
        expectedOrigin: validatedOrigin,
        exposeHeaders,
        includeRateLimitExpose: true,
      });
    }
    const adminClient = rawAdminClient as unknown as PlaceClaimsAdminClient;

    const rawTargetResult: unknown = await resolvePlaceClaimTarget(
      adminClient,
      placeId
    );
    const targetResult = validateTargetResultEnvelope(rawTargetResult);
    if (targetResult.kind === 'malformed') {
      safeLogError('malformed envelope from resolvePlaceClaimTarget', {
        placeId,
      });
      return internalErrorResponse(safeErrorHeaders, {
        allowOriginEcho,
        expectedOrigin: validatedOrigin,
        exposeHeaders,
        includeRateLimitExpose: true,
      });
    }
    if (targetResult.kind === 'error') {
      return NextResponse.json(
        { ok: false, error: targetResult.error, code: targetResult.code },
        { status: targetResult.status, headers }
      );
    }

    const rawCreated: unknown = await createPendingPlaceClaim(
      adminClient,
      targetResult.target,
      auth.userId,
      {
        verificationMethod,
        businessEmail: emailResult.email,
        emailDomain: emailResult.domain,
        evidenceNote,
      }
    );
    const created = validateCreatedEnvelope(rawCreated);
    if (created.kind === 'malformed') {
      safeLogError('malformed envelope from createPendingPlaceClaim', {
        placeId,
      });
      return internalErrorResponse(safeErrorHeaders, {
        allowOriginEcho,
        expectedOrigin: validatedOrigin,
        exposeHeaders,
        includeRateLimitExpose: true,
      });
    }
    if (created.kind === 'error') {
      return NextResponse.json(
        { ok: false, error: created.error, code: created.code },
        { status: created.status, headers }
      );
    }

    return NextResponse.json(
      {
        ok: true,
        data: {
          claim: created.claim,
          ...(created.dnsTxtRecord
            ? { dns_txt_record: created.dnsTxtRecord }
            : {}),
        },
      },
      { status: 201, headers }
    );
  } catch (error) {
    safeLogError(
      'unexpected error creating place ownership claim',
      { placeId: placeId || undefined },
      error
    );
    return internalErrorResponse(safeErrorHeaders, {
      allowOriginEcho,
      expectedOrigin: validatedOrigin,
      exposeHeaders,
      includeRateLimitExpose: true,
    });
  }
}

export async function PATCH(
  request: NextRequest,
  context: { params: Promise<{ id: string }> }
): Promise<NextResponse> {
  let safeErrorHeaders: Readonly<Record<string, string>> =
    FALLBACK_RATE_LIMITED_HEADERS;
  let allowOriginEcho = false;
  let validatedOrigin: string | null = null;
  let exposeHeaders: string | null = DEFAULT_RATE_LIMIT_EXPOSE_HEADERS;
  let placeId = '';

  try {
    const cors = buildWriteRouteHeaders(
      request,
      PLACE_CLAIM_VERIFY_RATE_LIMIT,
      PLACE_CLAIM_VERIFY_WINDOW_SECONDS
    );
    let headers = cors.headers;
    allowOriginEcho = cors.allowOriginEcho;
    validatedOrigin = cors.allowOriginEcho ? cors.origin : null;
    exposeHeaders = cors.exposeHeaders;
    safeErrorHeaders = Object.freeze({ ...headers });

    if (!cors.originAllowed) {
      return originNotAllowedResponse(headers);
    }

    const paramsResult = await resolvePlaceIdParam(context);
    if (!paramsResult.ok) {
      return NextResponse.json(
        { ok: false, error: 'Invalid place ID', code: 'INVALID_PLACE_ID' },
        { status: 400, headers }
      );
    }
    placeId = paramsResult.placeId;

    const rawAuth: unknown = await authenticatePlaceClaimUser(
      request,
      'verify place ownership DNS TXT record',
      { ...headers }
    );
    const auth = validateAuthEnvelope(rawAuth);
    if (auth.kind === 'malformed') {
      safeLogError('malformed envelope from authenticatePlaceClaimUser', {
        placeId,
      });
      return internalErrorResponse(safeErrorHeaders, {
        allowOriginEcho,
        expectedOrigin: validatedOrigin,
        exposeHeaders,
        includeRateLimitExpose: true,
      });
    }
    if (auth.kind === 'rejected') {
      return ensurePrivateNoStore(auth.response, {
        fallbackHeaders: safeErrorHeaders,
        allowOriginEcho,
        expectedOrigin: validatedOrigin,
        exposeHeaders,
        includeRateLimitExpose: true,
      });
    }

    const rawLimit: unknown = checkPlaceClaimVerifyRateLimit(auth.userId);
    const limit = normalizeRateLimitEnvelope(
      rawLimit,
      PLACE_CLAIM_VERIFY_RATE_LIMIT,
      PLACE_CLAIM_VERIFY_WINDOW_SECONDS
    );
    if (!limit) {
      safeLogError('malformed envelope from checkPlaceClaimVerifyRateLimit', {
        placeId,
      });
      return internalErrorResponse(safeErrorHeaders, {
        allowOriginEcho,
        expectedOrigin: validatedOrigin,
        exposeHeaders,
        includeRateLimitExpose: true,
      });
    }
    if (!limit.allowed) {
      return ensurePrivateNoStore(
        rateLimitExceededResponse(
          'Too many DNS TXT verification attempts. Please wait before trying again.',
          { ...headers },
          limit.retryAfterSeconds,
          {
            limit: limit.limit,
            resetSeconds: limit.resetSeconds,
            windowSeconds: PLACE_CLAIM_VERIFY_WINDOW_SECONDS,
          }
        ),
        {
          fallbackHeaders: safeErrorHeaders,
          allowOriginEcho,
          expectedOrigin: validatedOrigin,
          exposeHeaders,
          includeRateLimitExpose: true,
          retryAfterSeconds: limit.retryAfterSeconds,
          rateLimit: {
            limit: limit.limit,
            resetSeconds: limit.resetSeconds,
            windowSeconds: PLACE_CLAIM_VERIFY_WINDOW_SECONDS,
          },
        }
      );
    }
    headers = mergeRateLimitHeadersInto(
      headers,
      limit,
      PLACE_CLAIM_VERIFY_WINDOW_SECONDS,
      exposeHeaders
    );
    safeErrorHeaders = Object.freeze({ ...headers });

    const rawAdminClient: unknown = getPlaceClaimsAdminClient();
    if (rawAdminClient === null || rawAdminClient === undefined) {
      return NextResponse.json(
        {
          ok: false,
          error: 'Business claims service is not configured',
          code: 'schema_unavailable',
        },
        { status: 503, headers }
      );
    }
    if (!isNonArrayObject(rawAdminClient)) {
      safeLogError('malformed client from getPlaceClaimsAdminClient', {
        placeId,
      });
      return internalErrorResponse(safeErrorHeaders, {
        allowOriginEcho,
        expectedOrigin: validatedOrigin,
        exposeHeaders,
        includeRateLimitExpose: true,
      });
    }
    const adminClient = rawAdminClient as unknown as PlaceClaimsAdminClient;

    const rawResult: unknown = await verifyOwnPendingDnsTxtClaim(adminClient, {
      placeId,
      userId: auth.userId,
    });
    const result = validateVerifyResultEnvelope(rawResult);
    if (result.kind === 'malformed') {
      safeLogError('malformed envelope from verifyOwnPendingDnsTxtClaim', {
        placeId,
      });
      return internalErrorResponse(safeErrorHeaders, {
        allowOriginEcho,
        expectedOrigin: validatedOrigin,
        exposeHeaders,
        includeRateLimitExpose: true,
      });
    }
    if (result.kind === 'error') {
      return NextResponse.json(
        { ok: false, error: result.error, code: result.code },
        { status: result.status, headers }
      );
    }

    return NextResponse.json(
      { ok: true, data: { claim: result.claim } },
      { status: 200, headers }
    );
  } catch (error) {
    safeLogError(
      'unexpected error verifying place ownership DNS TXT claim',
      { placeId: placeId || undefined },
      error
    );
    return internalErrorResponse(safeErrorHeaders, {
      allowOriginEcho,
      expectedOrigin: validatedOrigin,
      exposeHeaders,
      includeRateLimitExpose: true,
    });
  }
}
