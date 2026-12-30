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
  BUSINESS_MUTATION_RATE_LIMIT,
  BUSINESS_MUTATION_WINDOW_SECONDS,
  authenticateBusinessUser,
  buildBusinessApiResponseHeaders,
  checkBusinessMutationRateLimit,
  createOwnerBusiness,
  getBusinessesAdminClient,
  getOwnerBusinessWorkspace,
  updateOwnerBusiness,
  type CreateOwnerBusinessInput,
  type UpdateOwnerBusinessInput,
} from '@/server/rate/businesses';

const log = createLogger('api.business');
const METHODS = 'GET, POST, PATCH, OPTIONS';
const MAX_MUTATION_BODY_BYTES = 16_384;
const MAX_COPIED_HEADER_VALUE_LENGTH = 512;
const MAX_ERROR_MESSAGE_LENGTH = 240;
const MAX_USER_ID_LENGTH = 128;
const MAX_WORKSPACE_ROWS = 10_000;
const MAX_BUSINESS_ROLES_LENGTH = 64;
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

const POST_BODY_FIELDS = [
  'name',
  'legal_name',
  'primary_type',
  'business_roles',
  'website_url',
  'country_code',
  'contact_email',
  'contact_phone',
  'tax_id',
  'description',
  'logo_url',
] as const;

const PATCH_BODY_FIELDS = ['business_id', ...POST_BODY_FIELDS] as const;

type SafePropRead =
  | { readonly ok: true; readonly present: false; readonly value: undefined }
  | { readonly ok: true; readonly present: true; readonly value: unknown }
  | { readonly ok: false };

interface NormalizedServiceError {
  readonly status: number;
  readonly error: string;
  readonly code: string;
}

interface NormalizedRateLimit {
  readonly allowed: boolean;
  readonly limit: number;
  readonly remaining: number;
  readonly resetSeconds: number;
  readonly retryAfterSeconds: number;
  readonly windowSeconds: number;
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

function safeLogError(message: string, rawError?: unknown): void {
  try {
    if (rawError !== undefined) {
      log.error(message, { error: serializeError(rawError) });
    } else {
      log.error(message);
    }
  } catch {
    // Never let logger exceptions mask or replace HTTP responses.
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
    if (
      lower === 'access-control-allow-origin' &&
      (!options.allowOriginEcho || prop.value.trim() === '*')
    ) {
      continue;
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

const CONTROLLED_SECURITY_HEADERS: ReadonlySet<string> = new Set([
  'cache-control',
  'vary',
  'x-content-type-options',
]);

const MUTATION_SKIP_BASE_HEADERS: ReadonlySet<string> = new Set([
  'cache-control',
  'vary',
  'x-content-type-options',
  'access-control-expose-headers',
]);

const RATE_LIMIT_MERGE_SKIP_HEADERS: ReadonlySet<string> = new Set([
  'cache-control',
  'vary',
  'x-content-type-options',
  'access-control-allow-origin',
  'access-control-allow-credentials',
  'access-control-expose-headers',
]);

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
    skipKeys: options.includeMutationRateLimitHeaders
      ? MUTATION_SKIP_BASE_HEADERS
      : CONTROLLED_SECURITY_HEADERS,
  });

  if (options.includeMutationRateLimitHeaders) {
    const policyHeaders: unknown = buildPublicPolicyRateLimitHeaders(
      BUSINESS_MUTATION_RATE_LIMIT,
      BUSINESS_MUTATION_WINDOW_SECONDS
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
    { status: 500, headers: { ...headers } }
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

function schemaUnavailableResponse(
  headers: Record<string, string>
): NextResponse {
  return NextResponse.json(
    {
      ok: false,
      error: 'Business profiles service is not configured yet.',
      code: 'schema_unavailable',
    },
    { status: 503, headers }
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
  headerTarget.set('X-Content-Type-Options', 'nosniff');
  if (!headerTarget.get('Vary')) {
    headerTarget.set('Vary', 'Origin');
  }
  if (headerTarget.get('Access-Control-Allow-Origin') === '*') {
    headerTarget.delete('Access-Control-Allow-Origin');
  }
  if (exposeMutationHeaders) {
    headerTarget.set('Access-Control-Expose-Headers', EXPOSED_MUTATION_HEADERS);
  }
}

function ensurePrivateNoStore(
  response: Response,
  options: {
    readonly fallbackHeaders: Record<string, string>;
    readonly exposeMutationHeaders: boolean;
  }
): Response {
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
      const status = safeReadHttpStatus(response, 400, 599) ?? 500;
      return new NextResponse(response.body, {
        status,
        headers: clonedHeaders,
      });
    } catch {
      return internalErrorResponse(options.fallbackHeaders);
    }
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
  const retryAfterProp = safeOwnProp(rawLimit, 'retryAfterSeconds');
  const windowProp = safeOwnProp(rawLimit, 'windowSeconds');
  if (
    !limitProp.ok ||
    !remainingProp.ok ||
    !resetProp.ok ||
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
      : BUSINESS_MUTATION_RATE_LIMIT;
  const safeRemaining =
    typeof remainingProp.value === 'number' &&
    Number.isFinite(remainingProp.value)
      ? Math.max(0, Math.min(safeLimit, Math.floor(remainingProp.value)))
      : 0;
  const safeResetSeconds = clampRetryAfterSeconds(
    resetProp.value,
    BUSINESS_MUTATION_WINDOW_SECONDS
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
      : BUSINESS_MUTATION_WINDOW_SECONDS;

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

function extractSafeRolesField(
  raw: unknown
): { readonly ok: true; readonly value: unknown } | { readonly ok: false } {
  if (!safeIsArray(raw)) {
    return { ok: true, value: raw };
  }
  let len: number;
  try {
    const rawLen = raw.length;
    if (
      typeof rawLen !== 'number' ||
      !Number.isSafeInteger(rawLen) ||
      rawLen < 0 ||
      rawLen > MAX_BUSINESS_ROLES_LENGTH
    ) {
      return { ok: false };
    }
    len = rawLen;
  } catch {
    return { ok: false };
  }
  const copied: unknown[] = [];
  for (let i = 0; i < len; i += 1) {
    try {
      const idxKey = String(i);
      if (!Object.hasOwn(raw, idxKey)) {
        return { ok: false };
      }
      const desc = Object.getOwnPropertyDescriptor(raw, idxKey);
      if (!desc) {
        return { ok: false };
      }
      if (Object.hasOwn(desc, 'value')) {
        copied.push(desc.value);
      } else if (Object.hasOwn(desc, 'get') && typeof desc.get === 'function') {
        copied.push(desc.get.call(raw));
      } else {
        return { ok: false };
      }
    } catch {
      return { ok: false };
    }
  }
  return { ok: true, value: copied };
}

function extractMutationInput<T extends readonly string[]>(
  payload: Record<string, unknown>,
  fields: T
):
  | { readonly ok: true; readonly input: Record<string, unknown> }
  | { readonly ok: false } {
  const input = Object.create(null) as Record<string, unknown>;
  for (let i = 0; i < fields.length; i += 1) {
    const field = fields[i]!;
    const prop = safeOwnProp(payload, field);
    if (!prop.ok) {
      return { ok: false };
    }
    if (!prop.present) {
      setSafeOwnProperty(input, field, undefined);
      continue;
    }
    if (field === 'business_roles' && prop.value !== undefined) {
      const roles = extractSafeRolesField(prop.value);
      if (!roles.ok) {
        return { ok: false };
      }
      setSafeOwnProperty(input, field, roles.value);
      continue;
    }
    setSafeOwnProperty(input, field, prop.value);
  }
  return { ok: true, input };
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

function extractSafeRecordArray(
  value: unknown,
  maxRows: number
): Record<string, unknown>[] | null {
  if (!safeIsArray(value)) return null;
  let len: number;
  try {
    const rawLen = value.length;
    if (
      typeof rawLen !== 'number' ||
      !Number.isSafeInteger(rawLen) ||
      rawLen < 0 ||
      rawLen > maxRows
    ) {
      return null;
    }
    len = rawLen;
  } catch {
    return null;
  }
  const rows: Record<string, unknown>[] = [];
  for (let i = 0; i < len; i += 1) {
    let entry: unknown;
    try {
      const idxKey = String(i);
      if (!Object.hasOwn(value, idxKey)) {
        return null;
      }
      const desc = Object.getOwnPropertyDescriptor(value, idxKey);
      if (!desc) {
        return null;
      }
      if (Object.hasOwn(desc, 'value')) {
        entry = desc.value;
      } else if (Object.hasOwn(desc, 'get') && typeof desc.get === 'function') {
        entry = desc.get.call(value);
      } else {
        return null;
      }
    } catch {
      return null;
    }
    if (!isStrictPlainRecord(entry)) {
      return null;
    }
    rows.push(entry);
  }
  return rows;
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
    safeLogError('unexpected error handling business OPTIONS', error);
    return internalErrorResponse(headers);
  }
}

export async function GET(request: NextRequest) {
  let headers: Record<string, string> = { ...FALLBACK_NO_STORE_HEADERS };
  try {
    const cors = buildRouteHeaders(request, {
      includeMutationRateLimitHeaders: false,
    });
    headers = cors.headers;
    if (cors.origin !== null && !cors.originAllowed) {
      return originNotAllowedResponse(headers);
    }

    const rawAuth: unknown = await authenticateBusinessUser(
      request,
      'view business workspace',
      headers
    );
    const auth = validateAuthEnvelope(rawAuth);
    if (auth.kind === 'malformed') {
      safeLogError('malformed response from authenticateBusinessUser');
      return internalErrorResponse(headers);
    }
    if (auth.kind === 'rejected') {
      return ensurePrivateNoStore(auth.response, {
        fallbackHeaders: headers,
        exposeMutationHeaders: false,
      });
    }

    const adminClient = getBusinessesAdminClient();
    if (!adminClient || typeof adminClient !== 'object') {
      return schemaUnavailableResponse(headers);
    }

    const rawResult: unknown = await getOwnerBusinessWorkspace(
      adminClient,
      auth.userId
    );
    if (!isStrictPlainRecord(rawResult)) {
      safeLogError('malformed response from getOwnerBusinessWorkspace');
      return internalErrorResponse(headers);
    }
    const okProp = safeOwnProp(rawResult, 'ok');
    if (!okProp.ok || !okProp.present || typeof okProp.value !== 'boolean') {
      safeLogError('missing or invalid ok flag from getOwnerBusinessWorkspace');
      return internalErrorResponse(headers);
    }
    if (!okProp.value) {
      const errResult = normalizeServiceError(
        rawResult,
        'Failed to load business workspace.',
        'WORKSPACE_QUERY_FAILED'
      );
      return NextResponse.json(
        { ok: false, error: errResult.error, code: errResult.code },
        { status: errResult.status, headers }
      );
    }

    const businessesProp = safeOwnProp(rawResult, 'businesses');
    const legacyClaimsProp = safeOwnProp(rawResult, 'legacy_claims');
    const reviewsProp = safeOwnProp(rawResult, 'reviews');
    const degradedProp = safeOwnProp(rawResult, 'reviews_degraded');

    const businesses =
      businessesProp.ok && businessesProp.present
        ? extractSafeRecordArray(businessesProp.value, MAX_WORKSPACE_ROWS)
        : null;
    const legacyClaims =
      legacyClaimsProp.ok && legacyClaimsProp.present
        ? extractSafeRecordArray(legacyClaimsProp.value, MAX_WORKSPACE_ROWS)
        : null;
    const reviews =
      reviewsProp.ok && reviewsProp.present
        ? extractSafeRecordArray(reviewsProp.value, MAX_WORKSPACE_ROWS)
        : null;
    const degradedValid =
      degradedProp.ok &&
      (!degradedProp.present ||
        degradedProp.value === undefined ||
        typeof degradedProp.value === 'boolean');

    if (!businesses || !legacyClaims || !reviews || !degradedValid) {
      safeLogError('invalid workspace payload from getOwnerBusinessWorkspace');
      return internalErrorResponse(headers);
    }

    const reviewsDegraded = degradedProp.present && degradedProp.value === true;

    return NextResponse.json(
      {
        ok: true,
        data: {
          businesses,
          legacy_claims: legacyClaims,
          reviews,
          ...(reviewsDegraded ? { reviews_degraded: true } : {}),
        },
      },
      { status: 200, headers }
    );
  } catch (error) {
    safeLogError('unexpected error loading business workspace', error);
    return internalErrorResponse(headers);
  }
}

export async function POST(request: NextRequest) {
  let headers: Record<string, string> = { ...FALLBACK_NO_STORE_HEADERS };
  try {
    const cors = buildRouteHeaders(request, {
      includeMutationRateLimitHeaders: true,
    });
    headers = cors.headers;
    if (cors.origin !== null && !cors.originAllowed) {
      return originNotAllowedResponse(headers);
    }

    const rawAuth: unknown = await authenticateBusinessUser(
      request,
      'create business profile',
      headers
    );
    const auth = validateAuthEnvelope(rawAuth);
    if (auth.kind === 'malformed') {
      safeLogError('malformed response from authenticateBusinessUser');
      return internalErrorResponse(headers);
    }
    if (auth.kind === 'rejected') {
      return ensurePrivateNoStore(auth.response, {
        fallbackHeaders: headers,
        exposeMutationHeaders: true,
      });
    }

    const rawLimit: unknown = checkBusinessMutationRateLimit(auth.userId);
    const limit = normalizeRateLimitEnvelope(rawLimit);
    if (!limit) {
      safeLogError('malformed response from checkBusinessMutationRateLimit');
      return internalErrorResponse(headers);
    }
    if (!limit.allowed) {
      return ensurePrivateNoStore(
        rateLimitExceededResponse(
          'Too many business profile requests. Please wait before trying again.',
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
      MAX_MUTATION_BODY_BYTES
    );
    const bodyEnvelope = validateBodyEnvelope(rawBodyResult);
    if (bodyEnvelope.kind === 'malformed') {
      safeLogError('malformed response from readBoundedJsonBody');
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

    const extracted = extractMutationInput(
      bodyEnvelope.payload,
      POST_BODY_FIELDS
    );
    if (!extracted.ok) {
      return invalidBodyResponse(headers);
    }

    const adminClient = getBusinessesAdminClient();
    if (!adminClient || typeof adminClient !== 'object') {
      return schemaUnavailableResponse(headers);
    }

    const rawResult: unknown = await createOwnerBusiness(
      adminClient,
      auth.userId,
      extracted.input as unknown as CreateOwnerBusinessInput
    );
    if (!isStrictPlainRecord(rawResult)) {
      safeLogError('malformed response from createOwnerBusiness');
      return internalErrorResponse(headers);
    }
    const okProp = safeOwnProp(rawResult, 'ok');
    if (!okProp.ok || !okProp.present || typeof okProp.value !== 'boolean') {
      safeLogError('missing or invalid ok flag from createOwnerBusiness');
      return internalErrorResponse(headers);
    }
    if (!okProp.value) {
      const errResult = normalizeServiceError(
        rawResult,
        'Could not create business profile.',
        'BUSINESS_CREATE_FAILED'
      );
      return NextResponse.json(
        { ok: false, error: errResult.error, code: errResult.code },
        { status: errResult.status, headers }
      );
    }

    const businessProp = safeOwnProp(rawResult, 'business');
    if (
      !businessProp.ok ||
      !businessProp.present ||
      !isStrictPlainRecord(businessProp.value)
    ) {
      safeLogError('invalid business payload from createOwnerBusiness');
      return internalErrorResponse(headers);
    }

    return NextResponse.json(
      { ok: true, data: { business: businessProp.value } },
      { status: 201, headers }
    );
  } catch (error) {
    safeLogError('unexpected error creating business profile', error);
    return internalErrorResponse(headers);
  }
}

export async function PATCH(request: NextRequest) {
  let headers: Record<string, string> = { ...FALLBACK_NO_STORE_HEADERS };
  try {
    const cors = buildRouteHeaders(request, {
      includeMutationRateLimitHeaders: true,
    });
    headers = cors.headers;
    if (cors.origin !== null && !cors.originAllowed) {
      return originNotAllowedResponse(headers);
    }

    const rawAuth: unknown = await authenticateBusinessUser(
      request,
      'update business profile',
      headers
    );
    const auth = validateAuthEnvelope(rawAuth);
    if (auth.kind === 'malformed') {
      safeLogError('malformed response from authenticateBusinessUser');
      return internalErrorResponse(headers);
    }
    if (auth.kind === 'rejected') {
      return ensurePrivateNoStore(auth.response, {
        fallbackHeaders: headers,
        exposeMutationHeaders: true,
      });
    }

    const rawLimit: unknown = checkBusinessMutationRateLimit(auth.userId);
    const limit = normalizeRateLimitEnvelope(rawLimit);
    if (!limit) {
      safeLogError('malformed response from checkBusinessMutationRateLimit');
      return internalErrorResponse(headers);
    }
    if (!limit.allowed) {
      return ensurePrivateNoStore(
        rateLimitExceededResponse(
          'Too many business profile updates. Please wait before trying again.',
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
      MAX_MUTATION_BODY_BYTES
    );
    const bodyEnvelope = validateBodyEnvelope(rawBodyResult);
    if (bodyEnvelope.kind === 'malformed') {
      safeLogError('malformed response from readBoundedJsonBody');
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

    const extracted = extractMutationInput(
      bodyEnvelope.payload,
      PATCH_BODY_FIELDS
    );
    if (!extracted.ok) {
      return invalidBodyResponse(headers);
    }

    const adminClient = getBusinessesAdminClient();
    if (!adminClient || typeof adminClient !== 'object') {
      return schemaUnavailableResponse(headers);
    }

    const rawResult: unknown = await updateOwnerBusiness(
      adminClient,
      auth.userId,
      extracted.input as unknown as UpdateOwnerBusinessInput
    );
    if (!isStrictPlainRecord(rawResult)) {
      safeLogError('malformed response from updateOwnerBusiness');
      return internalErrorResponse(headers);
    }
    const okProp = safeOwnProp(rawResult, 'ok');
    if (!okProp.ok || !okProp.present || typeof okProp.value !== 'boolean') {
      safeLogError('missing or invalid ok flag from updateOwnerBusiness');
      return internalErrorResponse(headers);
    }
    if (!okProp.value) {
      const errResult = normalizeServiceError(
        rawResult,
        'Could not update business profile.',
        'BUSINESS_UPDATE_FAILED'
      );
      return NextResponse.json(
        { ok: false, error: errResult.error, code: errResult.code },
        { status: errResult.status, headers }
      );
    }

    const businessProp = safeOwnProp(rawResult, 'business');
    if (
      !businessProp.ok ||
      !businessProp.present ||
      !isStrictPlainRecord(businessProp.value)
    ) {
      safeLogError('invalid business payload from updateOwnerBusiness');
      return internalErrorResponse(headers);
    }

    return NextResponse.json(
      { ok: true, data: { business: businessProp.value } },
      { status: 200, headers }
    );
  } catch (error) {
    safeLogError('unexpected error updating business profile', error);
    return internalErrorResponse(headers);
  }
}
