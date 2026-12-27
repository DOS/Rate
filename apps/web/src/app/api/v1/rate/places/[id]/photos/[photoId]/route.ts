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
  payloadTooLargeResponse,
  readBoundedJsonBody,
} from '@/server/rate/api-handler';
import {
  PLACE_PHOTO_BUCKET,
  authenticatePlacePhotoUser,
  buildPlacePhotosResponseHeaders,
  getPlacePhotosAdminClient,
  isSchemaUnavailablePlacePhotoFailure,
  isValidUuid,
  placePhotoPostgrestFailureStatus,
  toPlacePhotoApiItem,
  validatePlacePhotoPostgrestEnvelope,
  verifyPlacePhotoAdminSecret,
  verifyVerifiedPlaceOwner,
} from '@/server/rate/place-photos';

const log = createLogger('api.places.photos.item');
const PHOTO_ITEM_METHODS = 'PATCH, DELETE, OPTIONS';
const MAX_PATCH_BODY_BYTES = 8_192;
const MAX_UUID_PARAM_LENGTH = 64;
const MAX_USER_ID_LENGTH = 128;
const MAX_HEADER_NAME_LENGTH = 128;
const MAX_COPIED_HEADER_VALUE_LENGTH = 512;
const MAX_STORAGE_PATH_LENGTH = 512;
const MAX_ERROR_MESSAGE_LENGTH = 300;

const HTTP_HEADER_NAME_RE = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;
const PRINTABLE_ASCII_HEADER_VALUE_RE = /^[\x20-\x7E]+$/;
const SAFE_ERROR_CODE_RE = /^[A-Za-z0-9_]{1,64}$/;
const SAFE_STORAGE_PATH_RE = /^[a-z0-9_-]{1,128}(?:\/[a-z0-9._-]{1,128})+$/i;

const FALLBACK_NO_STORE_HEADERS: Readonly<Record<string, string>> =
  Object.freeze({
    'Cache-Control': 'private, no-store',
    Vary: 'Origin',
    'X-Content-Type-Options': 'nosniff',
  });

const FORBIDDEN_COPIED_HEADERS: ReadonlySet<string> = new Set([
  'cache-control',
  'vary',
  'x-content-type-options',
  'content-type',
  'content-length',
  'transfer-encoding',
  'set-cookie',
  'location',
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
}

type ValidatedAuthEnvelope =
  | { readonly kind: 'ok'; readonly userId: string }
  | { readonly kind: 'rejected'; readonly response: Response }
  | { readonly kind: 'malformed' };

type ValidatedOwnerEnvelope =
  | { readonly kind: 'ok'; readonly isOwner: boolean }
  | {
      readonly kind: 'error';
      readonly status: number;
      readonly error: string;
      readonly code: string;
    }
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
    PHOTO_ITEM_METHODS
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

function safePostgrestFailureStatus(
  envelope: Parameters<typeof placePhotoPostgrestFailureStatus>[0]
): number {
  try {
    const raw: unknown = placePhotoPostgrestFailureStatus(envelope);
    return clampErrorHttpStatus(raw, 500);
  } catch {
    return 500;
  }
}

function applySecurityResponseHeaders(
  headerTarget: Headers,
  options: {
    readonly allowOriginEcho: boolean;
    readonly expectedOrigin: string | null;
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
}

function ensurePrivateNoStore(
  response: unknown,
  options: {
    readonly fallbackHeaders: Record<string, string>;
    readonly allowOriginEcho: boolean;
    readonly expectedOrigin: string | null;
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
  if (okProp.value !== true) {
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
    userIdProp.value.length === 0 ||
    userIdProp.value.length > MAX_USER_ID_LENGTH ||
    HAS_CONTROL_CHAR_RE.test(userIdProp.value) ||
    HAS_LONE_SURROGATE_RE.test(userIdProp.value)
  ) {
    return { kind: 'malformed' };
  }
  const trimmedUserId = userIdProp.value.trim();
  if (trimmedUserId.length === 0 || !isValidUuid(trimmedUserId)) {
    return { kind: 'malformed' };
  }
  return { kind: 'ok', userId: trimmedUserId };
}

function validateOwnerCheckEnvelope(
  rawOwnerCheck: unknown
): ValidatedOwnerEnvelope {
  if (!isStrictPlainRecord(rawOwnerCheck)) {
    return { kind: 'malformed' };
  }
  const okProp = safeOwnProp(rawOwnerCheck, 'ok');
  if (!okProp.ok || !okProp.present || typeof okProp.value !== 'boolean') {
    return { kind: 'malformed' };
  }
  if (okProp.value === true) {
    const isOwnerProp = safeOwnProp(rawOwnerCheck, 'isOwner');
    if (
      !isOwnerProp.ok ||
      !isOwnerProp.present ||
      typeof isOwnerProp.value !== 'boolean'
    ) {
      return { kind: 'malformed' };
    }
    return { kind: 'ok', isOwner: isOwnerProp.value };
  }

  const statusProp = safeOwnProp(rawOwnerCheck, 'status');
  const status =
    statusProp.ok && statusProp.present
      ? clampErrorHttpStatus(statusProp.value, 500)
      : 500;

  const errorProp = safeOwnProp(rawOwnerCheck, 'error');
  const cleanedError =
    errorProp.ok && errorProp.present && typeof errorProp.value === 'string'
      ? sanitizeInlineText(errorProp.value, MAX_ERROR_MESSAGE_LENGTH, true)
      : '';
  const error = cleanedError || 'Could not verify place ownership.';

  const codeProp = safeOwnProp(rawOwnerCheck, 'code');
  let code = 'QUERY_FAILED';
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

  return { kind: 'error', status, error, code };
}

function isAdminSecretAuthorized(rawAdminAuth: unknown): boolean {
  if (!isStrictPlainRecord(rawAdminAuth)) {
    return false;
  }
  const authorizedProp = safeOwnProp(rawAdminAuth, 'authorized');
  if (
    !authorizedProp.ok ||
    !authorizedProp.present ||
    authorizedProp.value !== true
  ) {
    return false;
  }
  const configuredProp = safeOwnProp(rawAdminAuth, 'configured');
  if (!configuredProp.ok) {
    return false;
  }
  if (configuredProp.present && configuredProp.value !== true) {
    return false;
  }
  return true;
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
  if (tooLargeProp.value === true) {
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

function readSafeRowUuidField(prop: SafePropRead): string {
  if (
    !prop.ok ||
    !prop.present ||
    typeof prop.value !== 'string' ||
    prop.value.length === 0 ||
    prop.value.length > MAX_UUID_PARAM_LENGTH ||
    HAS_CONTROL_CHAR_RE.test(prop.value) ||
    HAS_LONE_SURROGATE_RE.test(prop.value)
  ) {
    return '';
  }
  return prop.value;
}

function isSafeStorageObjectPath(value: unknown): value is string {
  if (typeof value !== 'string') return false;
  if (value.length === 0 || value.length > MAX_STORAGE_PATH_LENGTH) {
    return false;
  }
  if (
    HAS_CONTROL_CHAR_RE.test(value) ||
    HAS_LONE_SURROGATE_RE.test(value) ||
    value.includes('..') ||
    value.includes('\\') ||
    value.startsWith('/') ||
    value.endsWith('/') ||
    value.includes('//')
  ) {
    return false;
  }
  if (!SAFE_STORAGE_PATH_RE.test(value)) {
    return false;
  }
  const segments = value.split('/');
  for (let i = 0; i < segments.length; i += 1) {
    const seg = segments[i]!;
    if (seg === '.' || seg === '..' || seg.length === 0) {
      return false;
    }
  }
  return true;
}

function extractValidatedStoragePaths(
  existing: Record<string, unknown>,
  placeId: string,
  photoId: string
): string[] {
  const uniquePaths: string[] = [];
  const seen = new Set<string>();
  for (const key of ['storage_path', 'thumb_storage_path'] as const) {
    const prop = safeOwnProp(existing, key);
    if (!prop.ok) {
      safeLogWarn(
        'skipped unreadable place photo storage path during cleanup',
        {
          placeId,
          photoId,
          field: key,
        }
      );
      continue;
    }
    if (!prop.present || prop.value === null || prop.value === undefined) {
      continue;
    }
    if (prop.value === '') {
      continue;
    }
    if (!isSafeStorageObjectPath(prop.value)) {
      safeLogWarn('skipped invalid place photo storage path during cleanup', {
        placeId,
        photoId,
        field: key,
      });
      continue;
    }
    if (!seen.has(prop.value)) {
      seen.add(prop.value);
      uniquePaths.push(prop.value);
    }
  }
  return uniquePaths;
}

async function removeStorageObjectsBestEffort(
  adminClient: NonNullable<ReturnType<typeof getPlacePhotosAdminClient>>,
  placeId: string,
  photoId: string,
  pathsToRemove: readonly string[]
): Promise<void> {
  if (pathsToRemove.length === 0) return;

  try {
    const storage = (adminClient as { storage?: unknown }).storage;
    if (!storage || typeof storage !== 'object' || safeIsArray(storage)) {
      safeLogWarn(
        'deleted place_photos row but storage client is unavailable',
        { placeId, photoId }
      );
      return;
    }
    const fromFn = (storage as { from?: unknown }).from;
    if (typeof fromFn !== 'function') {
      safeLogWarn('deleted place_photos row but storage.from is unavailable', {
        placeId,
        photoId,
      });
      return;
    }
    const bucketClient = (fromFn as (bucket: string) => unknown).call(
      storage,
      PLACE_PHOTO_BUCKET
    );
    if (
      !bucketClient ||
      typeof bucketClient !== 'object' ||
      safeIsArray(bucketClient)
    ) {
      safeLogWarn(
        'deleted place_photos row but storage bucket client is unavailable',
        { placeId, photoId }
      );
      return;
    }
    const removeFn = (bucketClient as { remove?: unknown }).remove;
    if (typeof removeFn !== 'function') {
      safeLogWarn(
        'deleted place_photos row but storage bucket remove is unavailable',
        { placeId, photoId }
      );
      return;
    }

    const removeResult: unknown = await (
      removeFn as (keys: string[]) => unknown
    ).call(bucketClient, [...pathsToRemove]);

    if (removeResult === null || removeResult === undefined) {
      return;
    }
    if (!isStrictPlainRecord(removeResult)) {
      safeLogWarn(
        'deleted place_photos row but storage cleanup returned malformed response',
        { placeId, photoId }
      );
      return;
    }
    const errorProp = safeOwnProp(removeResult, 'error');
    if (!errorProp.ok) {
      safeLogWarn(
        'deleted place_photos row but storage cleanup returned unreadable error',
        { placeId, photoId }
      );
      return;
    }
    if (errorProp.present && errorProp.value != null) {
      safeLogWarn(
        'deleted place_photos row but storage cleanup reported error',
        { placeId, photoId },
        errorProp.value
      );
    }
  } catch (storageError) {
    safeLogWarn(
      'deleted place_photos row but storage cleanup threw error',
      { placeId, photoId },
      storageError
    );
  }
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
      'unexpected error handling place photo item OPTIONS',
      undefined,
      error
    );
    return internalErrorResponse(headers, {
      allowOriginEcho,
      expectedOrigin: validatedOrigin,
    });
  }
}

export async function PATCH(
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
      'update place photo',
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

    const rawOwnerCheck: unknown = await verifyVerifiedPlaceOwner(
      adminClient,
      placeId,
      auth.userId
    );
    const ownerCheck = validateOwnerCheckEnvelope(rawOwnerCheck);
    if (ownerCheck.kind === 'malformed') {
      safeLogError('malformed response from verifyVerifiedPlaceOwner', {
        placeId,
        photoId: cleanPhotoId,
      });
      return internalErrorResponse(headers, {
        allowOriginEcho,
        expectedOrigin: validatedOrigin,
      });
    }
    if (ownerCheck.kind === 'error') {
      return NextResponse.json(
        { ok: false, error: ownerCheck.error, code: ownerCheck.code },
        { status: ownerCheck.status, headers }
      );
    }
    if (!ownerCheck.isOwner) {
      return NextResponse.json(
        {
          ok: false,
          error:
            'Only verified owners of this place can set the primary photo.',
          code: 'OWNER_VERIFICATION_REQUIRED',
        },
        { status: 403, headers }
      );
    }

    const rawBodyResult: unknown = await readBoundedJsonBody(
      request,
      MAX_PATCH_BODY_BYTES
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
      return NextResponse.json(
        {
          ok: false,
          error: 'Field "is_primary" (boolean) is required.',
          code: 'INVALID_BODY',
        },
        { status: 400, headers }
      );
    }

    const isPrimaryProp = safeOwnProp(bodyEnvelope.payload, 'is_primary');
    if (
      !isPrimaryProp.ok ||
      !isPrimaryProp.present ||
      typeof isPrimaryProp.value !== 'boolean'
    ) {
      return NextResponse.json(
        {
          ok: false,
          error: 'Field "is_primary" (boolean) is required.',
          code: 'INVALID_BODY',
        },
        { status: 400, headers }
      );
    }
    const setPrimary = isPrimaryProp.value === true;

    const fetchEnvelope = validatePlacePhotoPostgrestEnvelope(
      await adminClient
        .schema('rate')
        .from('place_photos')
        .select('id, place_id, status, is_primary')
        .eq('id', cleanPhotoId)
        .eq('place_id', placeId)
        .maybeSingle(),
      { expectArray: false }
    );

    if (!fetchEnvelope.ok) {
      if (isSchemaUnavailablePlacePhotoFailure(fetchEnvelope)) {
        return NextResponse.json(
          {
            ok: false,
            error: 'Place photos schema is not available yet',
            code: 'schema_unavailable',
          },
          { status: 503, headers }
        );
      }
      const failureStatus = safePostgrestFailureStatus(fetchEnvelope);
      safeLogError(
        'failed to fetch place photo for PATCH',
        {
          placeId,
          photoId: cleanPhotoId,
          ...(fetchEnvelope.status !== null
            ? { status: fetchEnvelope.status }
            : {}),
        },
        fetchEnvelope.error
      );
      return NextResponse.json(
        { ok: false, error: 'Failed to load photo', code: 'QUERY_FAILED' },
        { status: failureStatus, headers }
      );
    }

    const existing = fetchEnvelope.data;
    if (!existing) {
      return NextResponse.json(
        { ok: false, error: 'Photo not found', code: 'NOT_FOUND' },
        { status: 404, headers }
      );
    }
    if (!isStrictPlainRecord(existing)) {
      safeLogError('place photo fetch for PATCH returned non-plain record', {
        placeId,
        photoId: cleanPhotoId,
      });
      return NextResponse.json(
        { ok: false, error: 'Failed to load photo', code: 'QUERY_FAILED' },
        { status: 503, headers }
      );
    }

    const existingIdProp = safeOwnProp(existing, 'id');
    const existingPlaceIdProp = safeOwnProp(existing, 'place_id');
    const existingStatusProp = safeOwnProp(existing, 'status');
    if (
      !existingIdProp.ok ||
      !existingPlaceIdProp.ok ||
      !existingStatusProp.ok
    ) {
      safeLogError('place photo fetch for PATCH returned unreadable fields', {
        placeId,
        photoId: cleanPhotoId,
      });
      return NextResponse.json(
        { ok: false, error: 'Failed to load photo', code: 'QUERY_FAILED' },
        { status: 503, headers }
      );
    }

    const rowPhotoId = readSafeRowUuidField(existingIdProp);
    const rowPlaceId = readSafeRowUuidField(existingPlaceIdProp);
    if (
      rowPhotoId.toLowerCase() !== cleanPhotoId.toLowerCase() ||
      rowPlaceId.toLowerCase() !== placeId.toLowerCase()
    ) {
      return NextResponse.json(
        { ok: false, error: 'Photo not found', code: 'NOT_FOUND' },
        { status: 404, headers }
      );
    }

    const existingStatus = existingStatusProp.present
      ? existingStatusProp.value
      : undefined;
    if (setPrimary && existingStatus !== 'approved') {
      return NextResponse.json(
        {
          ok: false,
          error: 'Only approved photos can be set as primary.',
          code: 'PHOTO_NOT_APPROVED',
        },
        { status: 400, headers }
      );
    }

    if (setPrimary) {
      const clearEnvelope = validatePlacePhotoPostgrestEnvelope(
        await adminClient
          .schema('rate')
          .from('place_photos')
          .update({ is_primary: false, updated_at: new Date().toISOString() })
          .eq('place_id', placeId)
          .eq('is_primary', true),
        { expectArray: null }
      );

      if (!clearEnvelope.ok) {
        if (isSchemaUnavailablePlacePhotoFailure(clearEnvelope)) {
          return NextResponse.json(
            {
              ok: false,
              error: 'Place photos schema is not available yet',
              code: 'schema_unavailable',
            },
            { status: 503, headers }
          );
        }
        const failureStatus = safePostgrestFailureStatus(clearEnvelope);
        safeLogError(
          'failed to clear existing primary place photo',
          {
            placeId,
            ...(clearEnvelope.status !== null
              ? { status: clearEnvelope.status }
              : {}),
          },
          clearEnvelope.error
        );
        return NextResponse.json(
          {
            ok: false,
            error: 'Could not update primary photo',
            code: failureStatus === 503 ? 'QUERY_FAILED' : 'UPDATE_FAILED',
          },
          { status: failureStatus, headers }
        );
      }
    }

    const updateEnvelope = validatePlacePhotoPostgrestEnvelope(
      await adminClient
        .schema('rate')
        .from('place_photos')
        .update({
          is_primary: setPrimary,
          updated_at: new Date().toISOString(),
        })
        .eq('id', cleanPhotoId)
        .eq('place_id', placeId)
        .select(
          'id, place_id, uploader_id, uploader_display_name, source, review_id, storage_path, thumb_storage_path, width, height, status, is_primary, created_at'
        )
        .single(),
      { expectArray: false }
    );

    if (!updateEnvelope.ok) {
      if (isSchemaUnavailablePlacePhotoFailure(updateEnvelope)) {
        return NextResponse.json(
          {
            ok: false,
            error: 'Place photos schema is not available yet',
            code: 'schema_unavailable',
          },
          { status: 503, headers }
        );
      }
      const failureStatus = safePostgrestFailureStatus(updateEnvelope);
      safeLogError(
        'failed to set primary place photo',
        {
          placeId,
          photoId: cleanPhotoId,
          ...(updateEnvelope.status !== null
            ? { status: updateEnvelope.status }
            : {}),
        },
        updateEnvelope.error
      );
      return NextResponse.json(
        {
          ok: false,
          error: 'Could not update primary photo',
          code: failureStatus === 503 ? 'QUERY_FAILED' : 'UPDATE_FAILED',
        },
        { status: failureStatus, headers }
      );
    }

    const updated = updateEnvelope.data;
    const updatedRowValid = isStrictPlainRecord(updated);
    const updatedIdProp = updatedRowValid
      ? safeOwnProp(updated, 'id')
      : ({ ok: false } as const);
    const updatedPlaceIdProp = updatedRowValid
      ? safeOwnProp(updated, 'place_id')
      : ({ ok: false } as const);
    const updatedIdMatches =
      readSafeRowUuidField(updatedIdProp).toLowerCase() ===
        cleanPhotoId.toLowerCase() &&
      readSafeRowUuidField(updatedPlaceIdProp).toLowerCase() ===
        placeId.toLowerCase();

    const rawPhotoItem: unknown =
      updatedRowValid && updatedIdMatches
        ? toPlacePhotoApiItem(updated, {
            viewerUserId: auth.userId,
          })
        : null;
    const photoItem = isStrictPlainRecord(rawPhotoItem) ? rawPhotoItem : null;
    if (!photoItem) {
      safeLogError('failed to serialize updated place photo', {
        placeId,
        photoId: cleanPhotoId,
      });
      return NextResponse.json(
        {
          ok: false,
          error: 'Could not update primary photo',
          code: 'UPDATE_FAILED',
        },
        { status: 500, headers }
      );
    }

    return NextResponse.json(
      {
        ok: true,
        data: {
          photo: photoItem,
        },
      },
      { status: 200, headers }
    );
  } catch (error) {
    safeLogError(
      'unexpected error updating place photo',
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

export async function DELETE(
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

    const rawAdminAuth: unknown = verifyPlacePhotoAdminSecret(request);
    const adminAuthorized = isAdminSecretAuthorized(rawAdminAuth);
    let callerUserId: string | null = null;
    if (!adminAuthorized) {
      const rawAuth: unknown = await authenticatePlacePhotoUser(
        request,
        'delete place photo',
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
      callerUserId = auth.userId;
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

    const fetchEnvelope = validatePlacePhotoPostgrestEnvelope(
      await adminClient
        .schema('rate')
        .from('place_photos')
        .select('id, place_id, uploader_id, storage_path, thumb_storage_path')
        .eq('id', cleanPhotoId)
        .eq('place_id', placeId)
        .maybeSingle(),
      { expectArray: false }
    );

    if (!fetchEnvelope.ok) {
      if (isSchemaUnavailablePlacePhotoFailure(fetchEnvelope)) {
        return NextResponse.json(
          {
            ok: false,
            error: 'Place photos schema is not available yet',
            code: 'schema_unavailable',
          },
          { status: 503, headers }
        );
      }
      const failureStatus = safePostgrestFailureStatus(fetchEnvelope);
      safeLogError(
        'failed to fetch place photo for DELETE',
        {
          placeId,
          photoId: cleanPhotoId,
          ...(fetchEnvelope.status !== null
            ? { status: fetchEnvelope.status }
            : {}),
        },
        fetchEnvelope.error
      );
      return NextResponse.json(
        { ok: false, error: 'Failed to load photo', code: 'QUERY_FAILED' },
        { status: failureStatus, headers }
      );
    }

    const existing = fetchEnvelope.data;
    if (!existing) {
      return NextResponse.json(
        { ok: false, error: 'Photo not found', code: 'NOT_FOUND' },
        { status: 404, headers }
      );
    }
    if (!isStrictPlainRecord(existing)) {
      safeLogError('place photo fetch for DELETE returned non-plain record', {
        placeId,
        photoId: cleanPhotoId,
      });
      return NextResponse.json(
        { ok: false, error: 'Failed to load photo', code: 'QUERY_FAILED' },
        { status: 503, headers }
      );
    }

    const existingIdProp = safeOwnProp(existing, 'id');
    const existingPlaceIdProp = safeOwnProp(existing, 'place_id');
    const uploaderIdProp = safeOwnProp(existing, 'uploader_id');
    if (!existingIdProp.ok || !existingPlaceIdProp.ok || !uploaderIdProp.ok) {
      safeLogError('place photo fetch for DELETE returned unreadable fields', {
        placeId,
        photoId: cleanPhotoId,
      });
      return NextResponse.json(
        { ok: false, error: 'Failed to load photo', code: 'QUERY_FAILED' },
        { status: 503, headers }
      );
    }

    const rowPhotoId = readSafeRowUuidField(existingIdProp);
    const rowPlaceId = readSafeRowUuidField(existingPlaceIdProp);
    if (
      rowPhotoId.toLowerCase() !== cleanPhotoId.toLowerCase() ||
      rowPlaceId.toLowerCase() !== placeId.toLowerCase()
    ) {
      return NextResponse.json(
        { ok: false, error: 'Photo not found', code: 'NOT_FOUND' },
        { status: 404, headers }
      );
    }

    if (!adminAuthorized) {
      const rowUploaderId =
        uploaderIdProp.present &&
        typeof uploaderIdProp.value === 'string' &&
        uploaderIdProp.value.length > 0 &&
        uploaderIdProp.value.length <= MAX_USER_ID_LENGTH &&
        !HAS_CONTROL_CHAR_RE.test(uploaderIdProp.value) &&
        !HAS_LONE_SURROGATE_RE.test(uploaderIdProp.value)
          ? uploaderIdProp.value.trim()
          : '';
      if (
        rowUploaderId.length === 0 ||
        callerUserId === null ||
        rowUploaderId.toLowerCase() !== callerUserId.toLowerCase()
      ) {
        return NextResponse.json(
          {
            ok: false,
            error:
              'Only the uploader or an administrator can delete this photo.',
            code: 'FORBIDDEN',
          },
          { status: 403, headers }
        );
      }
    }

    const deleteEnvelope = validatePlacePhotoPostgrestEnvelope(
      await adminClient
        .schema('rate')
        .from('place_photos')
        .delete()
        .eq('id', cleanPhotoId)
        .eq('place_id', placeId),
      { expectArray: null }
    );

    if (!deleteEnvelope.ok) {
      if (isSchemaUnavailablePlacePhotoFailure(deleteEnvelope)) {
        return NextResponse.json(
          {
            ok: false,
            error: 'Place photos schema is not available yet',
            code: 'schema_unavailable',
          },
          { status: 503, headers }
        );
      }
      const failureStatus = safePostgrestFailureStatus(deleteEnvelope);
      safeLogError(
        'failed to delete place photo row',
        {
          placeId,
          photoId: cleanPhotoId,
          ...(deleteEnvelope.status !== null
            ? { status: deleteEnvelope.status }
            : {}),
        },
        deleteEnvelope.error
      );
      return NextResponse.json(
        {
          ok: false,
          error: 'Could not delete photo',
          code: failureStatus === 503 ? 'QUERY_FAILED' : 'DELETE_FAILED',
        },
        { status: failureStatus, headers }
      );
    }

    const pathsToRemove = extractValidatedStoragePaths(
      existing,
      placeId,
      cleanPhotoId
    );
    await removeStorageObjectsBestEffort(
      adminClient,
      placeId,
      cleanPhotoId,
      pathsToRemove
    );

    return NextResponse.json(
      {
        ok: true,
        data: {
          deleted: true,
          id: cleanPhotoId,
        },
      },
      { status: 200, headers }
    );
  } catch (error) {
    safeLogError(
      'unexpected error deleting place photo',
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
