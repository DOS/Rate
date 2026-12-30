import { randomUUID } from 'node:crypto';
import { NextRequest, NextResponse } from 'next/server';
import { REVIEW_IMAGES_MAX } from '@/lib/rate-domain-core';
import {
  HAS_CONTROL_CHAR_RE,
  HAS_LONE_SURROGATE_RE,
  UNSAFE_OBJECT_KEYS,
  forEachOwnArrayEntry,
  isPlainRecord,
  safeIsArray,
  sanitizeInlineText,
  setSafeOwnProperty,
} from '@/lib/client-guards';
import { cancelUnreadResponseBody } from '@/lib/fetch-response';
import { createLogger, serializeError } from '@/lib/logger';
import { rateLimitExceededResponse } from '@/server/rate/api-handler';
import {
  PLACE_PHOTO_MAX_BYTES,
  PLACE_PHOTO_MAX_DIMENSION,
  PlacePhotoValidationError,
  processPlacePhoto,
  type ProcessedPlacePhoto,
} from '@/server/rate/place-photo-processor';
import {
  PLACE_PHOTO_BUCKET,
  PLACE_PHOTO_UPLOAD_RATE_LIMIT,
  PLACE_PHOTO_UPLOAD_WINDOW_SECONDS,
  authenticatePlacePhotoUser,
  buildPlacePhotosResponseHeaders,
  checkPlaceExists,
  checkPlacePhotoUploadRateLimit,
  getPlacePhotosAdminClient,
  getPlacePhotosReadClient,
  isLegacyApiKeyDisabledError,
  isSchemaUnavailableError,
  isSchemaUnavailablePlacePhotoFailure,
  isValidUuid,
  placePhotoPostgrestFailureStatus,
  resolveUploaderDisplayName,
  toPlacePhotoApiItem,
  tryAuthenticateOptionalPlacePhotoUser,
  validatePlacePhotoPostgrestEnvelope,
  verifyReviewForPlaceAndAuthor,
  verifyVerifiedPlaceOwner,
  type PlacePhotoApiItem,
  type PlacePhotoSource,
} from '@/server/rate/place-photos';

const log = createLogger('api.places.photos');
const PHOTOS_METHODS = 'GET, POST, OPTIONS';
const MAX_MULTIPART_CONTENT_LENGTH = PLACE_PHOTO_MAX_BYTES + 65_536;
const MAX_CONTENT_LENGTH_HEADER_CHARS = 32;
const MAX_CONTENT_TYPE_HEADER_CHARS = 512;
const MAX_VALIDATION_ERROR_LENGTH = 240;
const MAX_ERROR_MESSAGE_LENGTH = 300;
const MAX_UUID_PARAM_LENGTH = 64;
const MAX_USER_ID_LENGTH = 128;
const MAX_SOURCE_LENGTH = 64;
const MAX_HEADER_NAME_LENGTH = 128;
const MAX_COPIED_HEADER_VALUE_LENGTH = 512;
const MAX_UPLOADER_DISPLAY_NAME_LENGTH = 80;
const MIN_RETRY_AFTER_SECONDS = 1;
const MAX_RETRY_AFTER_SECONDS = 86_400;
const MAX_APPROVED_ROWS_SCAN = 48;
const MAX_OWN_ROWS_SCAN = 24;

const CONTROL_CHARS_GLOBAL_RE = /\p{Cc}+/gu;
const LONE_SURROGATE_GLOBAL_RE =
  /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g;
const HTTP_HEADER_NAME_RE = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;
const PRINTABLE_ASCII_HEADER_VALUE_RE = /^[\x20-\x7E]+$/;
const SAFE_ERROR_CODE_RE = /^[A-Za-z0-9_]{1,64}$/;
const SAFE_VALIDATION_CODE_RE = /^[A-Z0-9_]{1,64}$/;
const CONTENT_LENGTH_DIGITS_RE = /^\d+$/;

const TYPED_ARRAY_PROTOTYPE = Object.getPrototypeOf(
  Uint8Array.prototype
) as object;
const TYPED_ARRAY_BYTE_LENGTH_GETTER = Object.getOwnPropertyDescriptor(
  TYPED_ARRAY_PROTOTYPE,
  'byteLength'
)?.get;
const TYPED_ARRAY_BYTE_OFFSET_GETTER = Object.getOwnPropertyDescriptor(
  TYPED_ARRAY_PROTOTYPE,
  'byteOffset'
)?.get;
const TYPED_ARRAY_BUFFER_GETTER = Object.getOwnPropertyDescriptor(
  TYPED_ARRAY_PROTOTYPE,
  'buffer'
)?.get;
const ARRAY_BUFFER_BYTE_LENGTH_GETTER = Object.getOwnPropertyDescriptor(
  ArrayBuffer.prototype,
  'byteLength'
)?.get;
const ARRAY_BUFFER_DETACHED_GETTER = Object.getOwnPropertyDescriptor(
  ArrayBuffer.prototype,
  'detached'
)?.get;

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
  | {
      readonly kind: 'ok';
      readonly userId: string;
      readonly email: string | null;
      readonly userMetadata: Record<string, unknown> | null;
    }
  | { readonly kind: 'rejected'; readonly response: Response }
  | { readonly kind: 'malformed' };

interface NormalizedRateLimit {
  readonly allowed: boolean;
  readonly limit: number;
  readonly resetSeconds: number;
  readonly retryAfterSeconds: number;
}

type ValidatedPlaceCheckEnvelope =
  | {
      readonly kind: 'ok';
      readonly exists: boolean;
      readonly schemaUnavailable: boolean;
      readonly lookupFailed: boolean;
    }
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

type ValidatedReviewEnvelope =
  | { readonly kind: 'ok' }
  | {
      readonly kind: 'error';
      readonly status: number;
      readonly error: string;
      readonly code: string;
    }
  | { readonly kind: 'malformed' };

type ValidatedProcessedPhoto =
  | {
      readonly kind: 'ok';
      readonly buffer: Buffer;
      readonly thumbBuffer: Buffer;
      readonly width: number;
      readonly height: number;
      readonly sizeBytes: number;
      readonly mimeType: 'image/webp';
    }
  | { readonly kind: 'malformed' };

interface StorageBucketClient {
  readonly upload: (
    path: string,
    data: Buffer,
    options: {
      contentType: string;
      cacheControl: string;
      upsert: boolean;
    }
  ) => Promise<unknown>;
  readonly remove?: (paths: string[]) => Promise<unknown>;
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
    PHOTOS_METHODS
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

function safeIsRequest(value: unknown): boolean {
  try {
    return value instanceof Request;
  } catch {
    return false;
  }
}

function safeIsPlacePhotoValidationError(
  value: unknown
): value is PlacePhotoValidationError {
  try {
    return value instanceof PlacePhotoValidationError;
  } catch {
    return false;
  }
}

function safeIsSchemaUnavailableError(error: unknown): boolean {
  try {
    return isSchemaUnavailableError(error) === true;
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
    readonly retryAfterSeconds?: number;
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

function sanitizeValidationErrorMessage(
  rawMessage: unknown,
  fallback = 'Invalid photo upload.'
): string {
  if (typeof rawMessage !== 'string') return fallback;
  const noSurrogates = HAS_LONE_SURROGATE_RE.test(rawMessage)
    ? rawMessage.replace(LONE_SURROGATE_GLOBAL_RE, '')
    : rawMessage;
  const cleaned = noSurrogates
    .replace(CONTROL_CHARS_GLOBAL_RE, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!cleaned) return fallback;
  const bounded =
    cleaned.length > MAX_VALIDATION_ERROR_LENGTH
      ? cleaned.slice(0, MAX_VALIDATION_ERROR_LENGTH)
      : cleaned;
  const wellFormed = HAS_LONE_SURROGATE_RE.test(bounded)
    ? bounded.replace(LONE_SURROGATE_GLOBAL_RE, '').trim()
    : bounded.trim();
  return wellFormed || fallback;
}

function sanitizeErrorCode(raw: unknown, fallback: string): string {
  if (
    typeof raw !== 'string' ||
    HAS_CONTROL_CHAR_RE.test(raw) ||
    HAS_LONE_SURROGATE_RE.test(raw)
  ) {
    return fallback;
  }
  const trimmed = raw.trim();
  return SAFE_ERROR_CODE_RE.test(trimmed) ? trimmed : fallback;
}

function safeReadRequestHeader(
  request: NextRequest,
  name: string
):
  | { readonly ok: true; readonly value: string | null }
  | { readonly ok: false } {
  try {
    const reqHeaders = request.headers;
    if (
      !reqHeaders ||
      typeof reqHeaders !== 'object' ||
      typeof reqHeaders.get !== 'function'
    ) {
      return { ok: false };
    }
    const raw: unknown = reqHeaders.get(name);
    if (raw === null || raw === undefined) {
      return { ok: true, value: null };
    }
    if (typeof raw !== 'string') {
      return { ok: false };
    }
    return { ok: true, value: raw };
  } catch {
    return { ok: false };
  }
}

function parseStrictContentLength(
  rawValue: string
):
  | { readonly kind: 'ok'; readonly length: number }
  | { readonly kind: 'too_large' }
  | { readonly kind: 'invalid' } {
  if (
    HAS_CONTROL_CHAR_RE.test(rawValue) ||
    HAS_LONE_SURROGATE_RE.test(rawValue)
  ) {
    return { kind: 'invalid' };
  }
  const trimmed = rawValue.trim();
  if (
    trimmed.length === 0 ||
    trimmed.length > MAX_CONTENT_LENGTH_HEADER_CHARS ||
    !CONTENT_LENGTH_DIGITS_RE.test(trimmed)
  ) {
    return { kind: 'invalid' };
  }
  const parsed = Number(trimmed);
  if (!Number.isSafeInteger(parsed) || parsed > MAX_MULTIPART_CONTENT_LENGTH) {
    return { kind: 'too_large' };
  }
  return { kind: 'ok', length: parsed };
}

function isMultipartFormDataContentType(rawValue: string): boolean {
  if (
    rawValue.length === 0 ||
    rawValue.length > MAX_CONTENT_TYPE_HEADER_CHARS ||
    HAS_CONTROL_CHAR_RE.test(rawValue) ||
    HAS_LONE_SURROGATE_RE.test(rawValue)
  ) {
    return false;
  }
  const semiIndex = rawValue.indexOf(';');
  const mediaType = (semiIndex === -1 ? rawValue : rawValue.slice(0, semiIndex))
    .trim()
    .toLowerCase();
  return mediaType === 'multipart/form-data';
}

function inspectBinaryBuffer(
  raw: unknown
): { readonly ok: true; readonly buffer: Buffer } | { readonly ok: false } {
  try {
    if (raw instanceof Uint8Array) {
      const intrinsicByteLength = TYPED_ARRAY_BYTE_LENGTH_GETTER
        ? (TYPED_ARRAY_BYTE_LENGTH_GETTER.call(raw) as unknown)
        : raw.byteLength;
      const intrinsicByteOffset = TYPED_ARRAY_BYTE_OFFSET_GETTER
        ? (TYPED_ARRAY_BYTE_OFFSET_GETTER.call(raw) as unknown)
        : raw.byteOffset;
      const backingBuffer = TYPED_ARRAY_BUFFER_GETTER
        ? (TYPED_ARRAY_BUFFER_GETTER.call(raw) as unknown)
        : raw.buffer;

      const reportedByteLength = raw.byteLength;
      const reportedLength = raw.length;
      const reportedByteOffset = raw.byteOffset;
      const reportedBuffer = raw.buffer;

      if (
        typeof intrinsicByteLength !== 'number' ||
        typeof intrinsicByteOffset !== 'number' ||
        !Number.isSafeInteger(intrinsicByteLength) ||
        !Number.isSafeInteger(intrinsicByteOffset) ||
        intrinsicByteLength <= 0 ||
        intrinsicByteLength > PLACE_PHOTO_MAX_BYTES ||
        intrinsicByteOffset < 0 ||
        reportedByteLength !== intrinsicByteLength ||
        reportedLength !== intrinsicByteLength ||
        reportedByteOffset !== intrinsicByteOffset ||
        reportedBuffer !== backingBuffer
      ) {
        return { ok: false };
      }
      if (backingBuffer instanceof ArrayBuffer) {
        if (
          ARRAY_BUFFER_DETACHED_GETTER &&
          ARRAY_BUFFER_DETACHED_GETTER.call(backingBuffer) === true
        ) {
          return { ok: false };
        }
      } else if (
        typeof SharedArrayBuffer === 'undefined' ||
        !(backingBuffer instanceof SharedArrayBuffer)
      ) {
        return { ok: false };
      }

      const normalized = Buffer.from(
        backingBuffer,
        intrinsicByteOffset,
        intrinsicByteLength
      );
      return { ok: true, buffer: normalized };
    }
    return { ok: false };
  } catch {
    return { ok: false };
  }
}

function readUploadedArrayBuffer(
  raw: unknown
):
  | { readonly kind: 'ok'; readonly buffer: Buffer }
  | { readonly kind: 'empty' }
  | { readonly kind: 'too_large' }
  | { readonly kind: 'invalid' } {
  try {
    if (raw instanceof ArrayBuffer) {
      if (
        ARRAY_BUFFER_DETACHED_GETTER &&
        ARRAY_BUFFER_DETACHED_GETTER.call(raw) === true
      ) {
        return { kind: 'invalid' };
      }
      const intrinsicLength = ARRAY_BUFFER_BYTE_LENGTH_GETTER
        ? (ARRAY_BUFFER_BYTE_LENGTH_GETTER.call(raw) as unknown)
        : raw.byteLength;
      if (
        typeof intrinsicLength !== 'number' ||
        !Number.isSafeInteger(intrinsicLength) ||
        intrinsicLength < 0
      ) {
        return { kind: 'invalid' };
      }
      if (intrinsicLength === 0) {
        return { kind: 'empty' };
      }
      if (intrinsicLength > PLACE_PHOTO_MAX_BYTES) {
        return { kind: 'too_large' };
      }
      const buf = Buffer.from(raw);
      if (buf.byteLength <= 0) {
        return { kind: 'empty' };
      }
      if (buf.byteLength > PLACE_PHOTO_MAX_BYTES) {
        return { kind: 'too_large' };
      }
      return { kind: 'ok', buffer: buf };
    }

    if (raw instanceof Uint8Array) {
      const intrinsicLength = TYPED_ARRAY_BYTE_LENGTH_GETTER
        ? (TYPED_ARRAY_BYTE_LENGTH_GETTER.call(raw) as unknown)
        : raw.byteLength;
      const intrinsicOffset = TYPED_ARRAY_BYTE_OFFSET_GETTER
        ? (TYPED_ARRAY_BYTE_OFFSET_GETTER.call(raw) as unknown)
        : raw.byteOffset;
      const backing = TYPED_ARRAY_BUFFER_GETTER
        ? (TYPED_ARRAY_BUFFER_GETTER.call(raw) as unknown)
        : raw.buffer;

      if (
        typeof intrinsicLength !== 'number' ||
        typeof intrinsicOffset !== 'number' ||
        !Number.isSafeInteger(intrinsicLength) ||
        !Number.isSafeInteger(intrinsicOffset) ||
        intrinsicLength < 0 ||
        intrinsicOffset < 0
      ) {
        return { kind: 'invalid' };
      }
      if (backing instanceof ArrayBuffer) {
        if (
          ARRAY_BUFFER_DETACHED_GETTER &&
          ARRAY_BUFFER_DETACHED_GETTER.call(backing) === true
        ) {
          return { kind: 'invalid' };
        }
      } else if (
        typeof SharedArrayBuffer === 'undefined' ||
        !(backing instanceof SharedArrayBuffer)
      ) {
        return { kind: 'invalid' };
      }
      if (intrinsicLength === 0) {
        return { kind: 'empty' };
      }
      if (intrinsicLength > PLACE_PHOTO_MAX_BYTES) {
        return { kind: 'too_large' };
      }
      const buf = Buffer.from(backing, intrinsicOffset, intrinsicLength);
      if (buf.byteLength <= 0) {
        return { kind: 'empty' };
      }
      if (buf.byteLength > PLACE_PHOTO_MAX_BYTES) {
        return { kind: 'too_large' };
      }
      return { kind: 'ok', buffer: buf };
    }

    return { kind: 'invalid' };
  } catch {
    return { kind: 'invalid' };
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
      typeof rawIdProp.value !== 'string'
    ) {
      return { ok: false };
    }
    if (
      rawIdProp.value.length === 0 ||
      rawIdProp.value.length > MAX_UUID_PARAM_LENGTH ||
      HAS_CONTROL_CHAR_RE.test(rawIdProp.value) ||
      HAS_LONE_SURROGATE_RE.test(rawIdProp.value)
    ) {
      return { ok: false };
    }
    const placeId = rawIdProp.value.trim();
    if (!isValidUuid(placeId)) {
      return { ok: false };
    }
    return { ok: true, placeId };
  } catch {
    return { ok: false };
  }
}

function validateOptionalAuthUserId(rawOptionalAuth: unknown): string | null {
  if (rawOptionalAuth === null || rawOptionalAuth === undefined) {
    return null;
  }
  if (!isStrictPlainRecord(rawOptionalAuth)) {
    safeLogWarn(
      'malformed response from tryAuthenticateOptionalPlacePhotoUser'
    );
    return null;
  }
  const okProp = safeOwnProp(rawOptionalAuth, 'ok');
  if (!okProp.ok) {
    safeLogWarn(
      'unreadable ok field from tryAuthenticateOptionalPlacePhotoUser'
    );
    return null;
  }
  if (okProp.present && okProp.value !== true) {
    return null;
  }
  const userIdProp = safeOwnProp(rawOptionalAuth, 'userId');
  if (
    !userIdProp.ok ||
    !userIdProp.present ||
    typeof userIdProp.value !== 'string' ||
    userIdProp.value.length === 0 ||
    userIdProp.value.length > MAX_USER_ID_LENGTH ||
    HAS_CONTROL_CHAR_RE.test(userIdProp.value) ||
    HAS_LONE_SURROGATE_RE.test(userIdProp.value)
  ) {
    safeLogWarn('invalid userId from tryAuthenticateOptionalPlacePhotoUser');
    return null;
  }
  const trimmed = userIdProp.value.trim();
  if (!isValidUuid(trimmed)) {
    safeLogWarn('non-UUID userId from tryAuthenticateOptionalPlacePhotoUser');
    return null;
  }
  return trimmed;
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
  if (!isValidUuid(trimmedUserId)) {
    return { kind: 'malformed' };
  }

  const emailProp = safeOwnProp(rawAuth, 'email');
  if (!emailProp.ok) {
    return { kind: 'malformed' };
  }
  const email =
    emailProp.present && typeof emailProp.value === 'string'
      ? emailProp.value
      : null;

  const userProp = safeOwnProp(rawAuth, 'user');
  if (!userProp.ok) {
    return { kind: 'malformed' };
  }
  let userMetadata: Record<string, unknown> | null = null;
  if (userProp.present && isStrictPlainRecord(userProp.value)) {
    const metaProp = safeOwnProp(userProp.value, 'user_metadata');
    if (!metaProp.ok) {
      return { kind: 'malformed' };
    }
    if (metaProp.present && isStrictPlainRecord(metaProp.value)) {
      userMetadata = metaProp.value;
    }
  }

  return {
    kind: 'ok',
    userId: trimmedUserId,
    email,
    userMetadata,
  };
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
  const resetProp = safeOwnProp(rawLimit, 'resetSeconds');
  const retryAfterProp = safeOwnProp(rawLimit, 'retryAfterSeconds');
  if (!limitProp.ok || !resetProp.ok || !retryAfterProp.ok) {
    return null;
  }

  const safeLimit =
    typeof limitProp.value === 'number' &&
    Number.isFinite(limitProp.value) &&
    limitProp.value >= 1
      ? Math.min(100_000, Math.floor(limitProp.value))
      : PLACE_PHOTO_UPLOAD_RATE_LIMIT;

  const clampedReset = clampRetryAfterSeconds(resetProp.value);
  const clampedRetryAfter = clampRetryAfterSeconds(retryAfterProp.value);
  const safeResetSeconds =
    clampedReset ?? clampedRetryAfter ?? PLACE_PHOTO_UPLOAD_WINDOW_SECONDS;
  const safeRetryAfterSeconds = clampedRetryAfter ?? safeResetSeconds;

  return {
    allowed: allowedProp.value,
    limit: safeLimit,
    resetSeconds: safeResetSeconds,
    retryAfterSeconds: safeRetryAfterSeconds,
  };
}

function validatePlaceCheckEnvelope(
  rawCheck: unknown
): ValidatedPlaceCheckEnvelope {
  if (!isStrictPlainRecord(rawCheck)) {
    return { kind: 'malformed' };
  }
  const existsProp = safeOwnProp(rawCheck, 'exists');
  const schemaProp = safeOwnProp(rawCheck, 'schemaUnavailable');
  const lookupProp = safeOwnProp(rawCheck, 'lookupFailed');
  if (
    !existsProp.ok ||
    !existsProp.present ||
    typeof existsProp.value !== 'boolean' ||
    !schemaProp.ok ||
    !schemaProp.present ||
    typeof schemaProp.value !== 'boolean' ||
    !lookupProp.ok ||
    (lookupProp.present &&
      lookupProp.value !== undefined &&
      typeof lookupProp.value !== 'boolean')
  ) {
    return { kind: 'malformed' };
  }
  return {
    kind: 'ok',
    exists: existsProp.value,
    schemaUnavailable: schemaProp.value,
    lookupFailed: lookupProp.value === true,
  };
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
  const errorProp = safeOwnProp(rawOwnerCheck, 'error');
  const codeProp = safeOwnProp(rawOwnerCheck, 'code');
  if (!statusProp.ok || !errorProp.ok || !codeProp.ok) {
    return { kind: 'malformed' };
  }

  const status = statusProp.present
    ? clampErrorHttpStatus(statusProp.value, 500)
    : 500;
  const cleanedError =
    errorProp.present && typeof errorProp.value === 'string'
      ? sanitizeInlineText(errorProp.value, MAX_ERROR_MESSAGE_LENGTH, true)
      : '';
  const error = cleanedError || 'Could not verify place ownership.';
  const code = sanitizeErrorCode(
    codeProp.present ? codeProp.value : undefined,
    'QUERY_FAILED'
  );

  return { kind: 'error', status, error, code };
}

function validateReviewCheckEnvelope(
  rawReviewCheck: unknown
): ValidatedReviewEnvelope {
  if (!isStrictPlainRecord(rawReviewCheck)) {
    return { kind: 'malformed' };
  }
  const okProp = safeOwnProp(rawReviewCheck, 'ok');
  if (!okProp.ok || !okProp.present || typeof okProp.value !== 'boolean') {
    return { kind: 'malformed' };
  }
  if (okProp.value === true) {
    return { kind: 'ok' };
  }

  const statusProp = safeOwnProp(rawReviewCheck, 'status');
  const errorProp = safeOwnProp(rawReviewCheck, 'error');
  const codeProp = safeOwnProp(rawReviewCheck, 'code');
  const transientProp = safeOwnProp(rawReviewCheck, 'transientOutage');
  if (
    !statusProp.ok ||
    !errorProp.ok ||
    !codeProp.ok ||
    !transientProp.ok ||
    (transientProp.present &&
      transientProp.value !== undefined &&
      typeof transientProp.value !== 'boolean')
  ) {
    return { kind: 'malformed' };
  }

  const status =
    transientProp.value === true
      ? 503
      : clampErrorHttpStatus(
          statusProp.present ? statusProp.value : undefined,
          500
        );
  const cleanedError =
    errorProp.present && typeof errorProp.value === 'string'
      ? sanitizeInlineText(errorProp.value, MAX_ERROR_MESSAGE_LENGTH, true)
      : '';
  const error = cleanedError || 'Could not verify review.';
  const code = sanitizeErrorCode(
    codeProp.present ? codeProp.value : undefined,
    'REVIEW_VERIFICATION_FAILED'
  );

  return { kind: 'error', status, error, code };
}

function validateProcessedPhotoEnvelope(
  rawProcessed: unknown
): ValidatedProcessedPhoto {
  if (!isStrictPlainRecord(rawProcessed)) {
    return { kind: 'malformed' };
  }
  const bufferProp = safeOwnProp(rawProcessed, 'buffer');
  const thumbProp = safeOwnProp(rawProcessed, 'thumbBuffer');
  const widthProp = safeOwnProp(rawProcessed, 'width');
  const heightProp = safeOwnProp(rawProcessed, 'height');
  const sizeProp = safeOwnProp(rawProcessed, 'sizeBytes');
  const mimeProp = safeOwnProp(rawProcessed, 'mimeType');
  if (
    !bufferProp.ok ||
    !bufferProp.present ||
    !thumbProp.ok ||
    !thumbProp.present ||
    !widthProp.ok ||
    !widthProp.present ||
    !heightProp.ok ||
    !heightProp.present ||
    !sizeProp.ok ||
    !sizeProp.present ||
    !mimeProp.ok ||
    !mimeProp.present
  ) {
    return { kind: 'malformed' };
  }

  const mainBuf = inspectBinaryBuffer(bufferProp.value);
  const thumbBuf = inspectBinaryBuffer(thumbProp.value);
  if (
    !mainBuf.ok ||
    !thumbBuf.ok ||
    mainBuf.buffer.byteLength <= 0 ||
    mainBuf.buffer.byteLength > PLACE_PHOTO_MAX_BYTES ||
    thumbBuf.buffer.byteLength <= 0 ||
    thumbBuf.buffer.byteLength > PLACE_PHOTO_MAX_BYTES
  ) {
    return { kind: 'malformed' };
  }

  if (
    typeof widthProp.value !== 'number' ||
    typeof heightProp.value !== 'number' ||
    typeof sizeProp.value !== 'number' ||
    Object.is(widthProp.value, -0) ||
    Object.is(heightProp.value, -0) ||
    Object.is(sizeProp.value, -0) ||
    !Number.isSafeInteger(widthProp.value) ||
    !Number.isSafeInteger(heightProp.value) ||
    !Number.isSafeInteger(sizeProp.value) ||
    widthProp.value < 1 ||
    widthProp.value > PLACE_PHOTO_MAX_DIMENSION ||
    heightProp.value < 1 ||
    heightProp.value > PLACE_PHOTO_MAX_DIMENSION ||
    sizeProp.value < 1 ||
    sizeProp.value > PLACE_PHOTO_MAX_BYTES
  ) {
    return { kind: 'malformed' };
  }

  if (mimeProp.value !== 'image/webp') {
    return { kind: 'malformed' };
  }

  return {
    kind: 'ok',
    buffer: mainBuf.buffer,
    thumbBuffer: thumbBuf.buffer,
    width: widthProp.value,
    height: heightProp.value,
    sizeBytes: sizeProp.value,
    mimeType: 'image/webp',
  };
}

function resolveStorageBucketClient(
  adminClient: NonNullable<ReturnType<typeof getPlacePhotosAdminClient>>
): StorageBucketClient | null {
  try {
    const storage = (adminClient as { storage?: unknown }).storage;
    if (!isNonArrayObject(storage)) {
      return null;
    }
    const fromFn = (storage as { from?: unknown }).from;
    if (typeof fromFn !== 'function') {
      return null;
    }
    const bucketClient = (fromFn as (bucket: string) => unknown).call(
      storage,
      PLACE_PHOTO_BUCKET
    );
    if (!isNonArrayObject(bucketClient)) {
      return null;
    }
    const uploadFn = (bucketClient as { upload?: unknown }).upload;
    if (typeof uploadFn !== 'function') {
      return null;
    }
    const removeFn = (bucketClient as { remove?: unknown }).remove;
    return {
      upload: (path, data, options) =>
        Promise.resolve(
          (
            uploadFn as (
              p: string,
              d: Buffer,
              o: {
                contentType: string;
                cacheControl: string;
                upsert: boolean;
              }
            ) => unknown
          ).call(bucketClient, path, data, options)
        ),
      ...(typeof removeFn === 'function'
        ? {
            remove: (paths: string[]) =>
              Promise.resolve(
                (removeFn as (p: string[]) => unknown).call(bucketClient, paths)
              ),
          }
        : {}),
    };
  } catch {
    return null;
  }
}

function validateStorageUploadResponse(
  rawUpload: unknown
): { readonly ok: true } | { readonly ok: false; readonly error: unknown } {
  if (!isStrictPlainRecord(rawUpload)) {
    return {
      ok: false,
      error: new Error('Malformed storage upload response.'),
    };
  }
  const errorProp = safeOwnProp(rawUpload, 'error');
  const dataProp = safeOwnProp(rawUpload, 'data');
  if (!errorProp.ok || !dataProp.ok) {
    return {
      ok: false,
      error: new Error('Unreadable storage upload response.'),
    };
  }
  if (!errorProp.present && !dataProp.present) {
    return {
      ok: false,
      error: new Error('Empty storage upload response.'),
    };
  }
  if (errorProp.present && errorProp.value != null) {
    return { ok: false, error: errorProp.value };
  }
  return { ok: true };
}

async function cleanupUploadedStorage(
  bucket: StorageBucketClient | null,
  paths: readonly string[],
  meta: { readonly placeId: string; readonly photoId: string }
): Promise<void> {
  if (!bucket || typeof bucket.remove !== 'function' || paths.length === 0) {
    return;
  }
  try {
    const result: unknown = await bucket.remove([...paths]);
    if (result === null || result === undefined) {
      return;
    }
    if (!isStrictPlainRecord(result)) {
      safeLogWarn(
        'storage returned malformed response cleaning up uploaded place photo objects',
        {
          placeId: meta.placeId || undefined,
          photoId: meta.photoId || undefined,
        }
      );
      return;
    }
    const errorProp = safeOwnProp(result, 'error');
    if (!errorProp.ok) {
      safeLogWarn(
        'storage returned unreadable error cleaning up uploaded place photo objects',
        {
          placeId: meta.placeId || undefined,
          photoId: meta.photoId || undefined,
        }
      );
      return;
    }
    if (errorProp.present && errorProp.value != null) {
      safeLogWarn(
        'storage returned error cleaning up uploaded place photo objects',
        {
          placeId: meta.placeId || undefined,
          photoId: meta.photoId || undefined,
        },
        errorProp.value
      );
    }
  } catch (cleanupError) {
    safeLogWarn(
      'failed to clean up uploaded place photo objects',
      {
        placeId: meta.placeId || undefined,
        photoId: meta.photoId || undefined,
      },
      cleanupError
    );
  }
}

async function rollbackPlacePhotoRow(
  adminClient: NonNullable<ReturnType<typeof getPlacePhotosAdminClient>> | null,
  meta: { readonly placeId: string; readonly photoId: string }
): Promise<boolean> {
  if (!adminClient || !meta.photoId) {
    safeLogWarn(
      'cannot rollback place_photos row: admin client or photoId unavailable; preserving storage objects for reconciliation',
      {
        placeId: meta.placeId || undefined,
        photoId: meta.photoId || undefined,
      }
    );
    return false;
  }

  try {
    const rawDelete: unknown = await adminClient
      .schema('rate')
      .from('place_photos')
      .delete()
      .eq('id', meta.photoId);
    const deleteEnvelope = validatePlacePhotoPostgrestEnvelope(rawDelete, {
      expectArray: null,
    });
    const deleteOk = readPostgrestEnvelopeOk(deleteEnvelope);
    if (deleteOk !== true) {
      const deleteStatus = readPostgrestEnvelopeStatus(deleteEnvelope);
      safeLogWarn(
        'failed to rollback place_photos row; preserving storage objects for reconciliation',
        {
          placeId: meta.placeId || undefined,
          photoId: meta.photoId,
          ...(deleteStatus !== null ? { status: deleteStatus } : {}),
        },
        readPostgrestEnvelopeError(
          deleteEnvelope,
          'Malformed place_photos rollback delete envelope'
        )
      );
      return false;
    }
    return true;
  } catch (rollbackError) {
    safeLogWarn(
      'unexpected error rolling back place_photos row; preserving storage objects for reconciliation',
      {
        placeId: meta.placeId || undefined,
        photoId: meta.photoId,
      },
      rollbackError
    );
    return false;
  }
}

async function rollbackFailedPlacePhotoUpload(options: {
  readonly adminClient: NonNullable<
    ReturnType<typeof getPlacePhotosAdminClient>
  > | null;
  readonly bucket: StorageBucketClient | null;
  readonly paths: readonly string[];
  readonly insertAttempted: boolean;
  readonly requireDbRollback?: boolean;
  readonly placeId: string;
  readonly photoId: string;
}): Promise<void> {
  const shouldRollbackDb = options.requireDbRollback ?? options.insertAttempted;
  if (shouldRollbackDb) {
    const dbDeleted = await rollbackPlacePhotoRow(options.adminClient, {
      placeId: options.placeId,
      photoId: options.photoId,
    });
    if (!dbDeleted) {
      return;
    }
  }
  await cleanupUploadedStorage(options.bucket, options.paths, {
    placeId: options.placeId,
    photoId: options.photoId,
  });
}

function isDefinitivePlacePhotoInsertRejection(
  insertEnvelope: unknown,
  insertOk: boolean | null
): boolean {
  if (insertOk !== false || !isStrictPlainRecord(insertEnvelope)) {
    return false;
  }

  const malformedProp = safeOwnProp(insertEnvelope, 'malformed');
  if (
    !malformedProp.ok ||
    (malformedProp.present && malformedProp.value !== false)
  ) {
    return false;
  }

  const errorLessProp = safeOwnProp(insertEnvelope, 'errorLessNon2xx');
  if (
    !errorLessProp.ok ||
    (errorLessProp.present && errorLessProp.value !== false)
  ) {
    return false;
  }

  const errorProp = safeOwnProp(insertEnvelope, 'error');
  if (
    !errorProp.ok ||
    !errorProp.present ||
    errorProp.value === null ||
    errorProp.value === undefined
  ) {
    return false;
  }

  if (isNonArrayObject(errorProp.value)) {
    const errCodeProp = safeOwnProp(errorProp.value, 'code');
    if (!errCodeProp.ok) {
      return false;
    }
    if (
      errCodeProp.present &&
      typeof errCodeProp.value === 'string' &&
      errCodeProp.value.trim() === '23505'
    ) {
      return false;
    }
    const errStatusProp = safeOwnProp(errorProp.value, 'status');
    if (!errStatusProp.ok) {
      return false;
    }
    if (errStatusProp.present) {
      const rawErrStatus = errStatusProp.value;
      if (
        rawErrStatus === 408 ||
        rawErrStatus === 429 ||
        (typeof rawErrStatus === 'string' &&
          (rawErrStatus.trim() === '408' || rawErrStatus.trim() === '429'))
      ) {
        return false;
      }
    }
  }

  const status = readPostgrestEnvelopeStatus(insertEnvelope);
  if (status === 408 || status === 429) {
    return false;
  }

  const failedInsert = insertEnvelope as Extract<
    ReturnType<typeof validatePlacePhotoPostgrestEnvelope>,
    { readonly ok: false }
  >;
  if (safeIsSchemaUnavailableEnvelope(failedInsert)) {
    return true;
  }

  if (status === null || status < 400 || status > 499) {
    return false;
  }

  return safePostgrestFailureStatus(failedInsert) !== 503;
}

function safeIsSchemaUnavailableEnvelope(
  envelope: Extract<
    ReturnType<typeof validatePlacePhotoPostgrestEnvelope>,
    { readonly ok: false }
  >
): boolean {
  try {
    return isSchemaUnavailablePlacePhotoFailure(envelope) === true;
  } catch {
    return false;
  }
}

function safeIsLegacyApiKeyDisabled(error: unknown): boolean {
  try {
    return isLegacyApiKeyDisabledError(error) === true;
  } catch {
    return false;
  }
}

function readPostgrestEnvelopeStatus(envelope: unknown): number | null {
  if (!isStrictPlainRecord(envelope)) return null;
  const statusProp = safeOwnProp(envelope, 'status');
  if (
    !statusProp.ok ||
    !statusProp.present ||
    typeof statusProp.value !== 'number' ||
    Object.is(statusProp.value, -0) ||
    !Number.isSafeInteger(statusProp.value)
  ) {
    return null;
  }
  return statusProp.value;
}

function readPostgrestEnvelopeError(
  envelope: unknown,
  fallbackMessage: string
): unknown {
  if (!isStrictPlainRecord(envelope)) {
    return new Error(fallbackMessage);
  }
  const errorProp = safeOwnProp(envelope, 'error');
  if (!errorProp.ok || !errorProp.present) {
    return new Error(fallbackMessage);
  }
  return errorProp.value;
}

function readPostgrestEnvelopeOk(envelope: unknown): boolean | null {
  if (!isStrictPlainRecord(envelope)) return null;
  const okProp = safeOwnProp(envelope, 'ok');
  if (!okProp.ok || !okProp.present || typeof okProp.value !== 'boolean') {
    return null;
  }
  return okProp.value;
}

function collectPlacePhotoItems(
  rows: unknown,
  options: {
    readonly viewerUserId: string | null;
    readonly maxItems: number;
    readonly approvedOnly: boolean;
  }
): PlacePhotoApiItem[] {
  const items: PlacePhotoApiItem[] = [];
  forEachOwnArrayEntry(rows, options.maxItems, (raw) => {
    if (!isStrictPlainRecord(raw)) return;
    let mapped: unknown;
    try {
      mapped = toPlacePhotoApiItem(raw, {
        viewerUserId: options.viewerUserId,
      });
    } catch {
      return;
    }
    if (!isStrictPlainRecord(mapped)) return;
    if (options.approvedOnly) {
      const statusProp = safeOwnProp(mapped, 'status');
      if (
        !statusProp.ok ||
        !statusProp.present ||
        statusProp.value !== 'approved'
      ) {
        return;
      }
    }
    items.push(mapped as unknown as PlacePhotoApiItem);
  });
  return items;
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
    if (cors.origin !== null && !cors.originAllowed) {
      return originNotAllowedResponse(headers);
    }
    return new NextResponse(null, { status: 204, headers });
  } catch (error) {
    safeLogError(
      'unexpected error handling place photos OPTIONS',
      undefined,
      error
    );
    return internalErrorResponse(headers, {
      allowOriginEcho,
      expectedOrigin: validatedOrigin,
    });
  }
}

export async function GET(
  request: NextRequest,
  context: { params: Promise<{ id: string }> }
): Promise<NextResponse> {
  let headers: Record<string, string> = { ...FALLBACK_NO_STORE_HEADERS };
  let allowOriginEcho = false;
  let validatedOrigin: string | null = null;
  let placeId = '';

  try {
    const cors = buildRouteHeaders(request);
    headers = cors.headers;
    allowOriginEcho = cors.allowOriginEcho;
    validatedOrigin = cors.allowOriginEcho ? cors.origin : null;

    const paramsResult = await resolvePlaceIdParam(context);
    if (!paramsResult.ok) {
      return NextResponse.json(
        { ok: false, error: 'Invalid place ID', code: 'INVALID_PLACE_ID' },
        { status: 400, headers }
      );
    }
    placeId = paramsResult.placeId;

    const readClient = getPlacePhotosReadClient();
    if (!isNonArrayObject(readClient)) {
      return NextResponse.json(
        {
          ok: true,
          data: {
            photos: [],
            own_photo_count: 0,
            my_photos: [],
          },
        },
        { status: 200, headers }
      );
    }

    let viewerUserId: string | null = null;
    try {
      const rawOptionalAuth: unknown =
        await tryAuthenticateOptionalPlacePhotoUser(request, { ...headers });
      viewerUserId = validateOptionalAuthUserId(rawOptionalAuth);
    } catch (optionalAuthError) {
      safeLogWarn(
        'optional place photo auth threw; continuing anonymously',
        { placeId },
        optionalAuthError
      );
      viewerUserId = null;
    }

    const approvedEnvelope = validatePlacePhotoPostgrestEnvelope(
      await readClient
        .schema('rate')
        .from('place_photos')
        .select(
          'id, place_id, uploader_display_name, source, review_id, storage_path, thumb_storage_path, width, height, status, is_primary, created_at'
        )
        .eq('place_id', placeId)
        .eq('status', 'approved')
        .order('is_primary', { ascending: false })
        .order('created_at', { ascending: false })
        .limit(48),
      { expectArray: true }
    );

    const approvedOk = readPostgrestEnvelopeOk(approvedEnvelope);
    if (approvedOk !== true) {
      const failedEnvelope = approvedEnvelope as Extract<
        ReturnType<typeof validatePlacePhotoPostgrestEnvelope>,
        { readonly ok: false }
      >;
      if (
        approvedOk === false &&
        safeIsSchemaUnavailableEnvelope(failedEnvelope)
      ) {
        return NextResponse.json(
          {
            ok: true,
            data: {
              photos: [],
              own_photo_count: 0,
              my_photos: [],
            },
          },
          { status: 200, headers }
        );
      }
      const failureStatus =
        approvedOk === false ? safePostgrestFailureStatus(failedEnvelope) : 503;
      const envStatus = readPostgrestEnvelopeStatus(approvedEnvelope);
      safeLogError(
        'failed to query approved place photos',
        {
          placeId,
          ...(envStatus !== null ? { status: envStatus } : {}),
        },
        readPostgrestEnvelopeError(
          approvedEnvelope,
          'Malformed approved photos envelope'
        )
      );
      return NextResponse.json(
        {
          ok: false,
          error: 'Could not load place photos',
          code: 'QUERY_FAILED',
        },
        { status: failureStatus, headers }
      );
    }

    const approvedDataProp = safeOwnProp(
      approvedEnvelope as unknown as Record<string, unknown>,
      'data'
    );
    if (
      !approvedDataProp.ok ||
      !approvedDataProp.present ||
      !safeIsArray(approvedDataProp.value)
    ) {
      safeLogError('approved place photos envelope contained non-array data', {
        placeId,
      });
      return NextResponse.json(
        {
          ok: false,
          error: 'Could not load place photos',
          code: 'QUERY_FAILED',
        },
        { status: 503, headers }
      );
    }

    const photos = collectPlacePhotoItems(approvedDataProp.value, {
      viewerUserId,
      maxItems: MAX_APPROVED_ROWS_SCAN,
      approvedOnly: true,
    });

    let myPhotos: PlacePhotoApiItem[] = [];
    if (viewerUserId) {
      const adminClient = getPlacePhotosAdminClient();
      if (!isNonArrayObject(adminClient)) {
        safeLogWarn(
          'skipping my_photos query because place-photos admin client is unavailable',
          { placeId }
        );
      } else {
        try {
          const ownEnvelope = validatePlacePhotoPostgrestEnvelope(
            await adminClient
              .schema('rate')
              .from('place_photos')
              .select(
                'id, place_id, uploader_id, uploader_display_name, source, review_id, storage_path, thumb_storage_path, width, height, status, is_primary, moderation_reason, created_at'
              )
              .eq('place_id', placeId)
              .eq('uploader_id', viewerUserId)
              .in('status', ['pending', 'rejected'])
              .order('created_at', { ascending: false })
              .limit(24),
            { expectArray: true }
          );

          const ownOk = readPostgrestEnvelopeOk(ownEnvelope);
          if (ownOk !== true) {
            const failedOwn = ownEnvelope as Extract<
              ReturnType<typeof validatePlacePhotoPostgrestEnvelope>,
              { readonly ok: false }
            >;
            const ownStatus = readPostgrestEnvelopeStatus(ownEnvelope);
            const ownErr = readPostgrestEnvelopeError(
              ownEnvelope,
              'Malformed own photos envelope'
            );
            if (
              ownOk === false &&
              (safeIsSchemaUnavailableEnvelope(failedOwn) ||
                safeIsLegacyApiKeyDisabled(ownErr))
            ) {
              safeLogWarn(
                'degrading my_photos to empty list due to unavailable admin key or schema',
                {
                  placeId,
                  ...(ownStatus !== null ? { status: ownStatus } : {}),
                },
                ownErr
              );
            } else {
              safeLogWarn(
                'failed to query own place photos; degrading my_photos to empty list',
                {
                  placeId,
                  ...(ownStatus !== null ? { status: ownStatus } : {}),
                },
                ownErr
              );
            }
          } else {
            const ownDataProp = safeOwnProp(
              ownEnvelope as unknown as Record<string, unknown>,
              'data'
            );
            if (
              !ownDataProp.ok ||
              !ownDataProp.present ||
              !safeIsArray(ownDataProp.value)
            ) {
              safeLogWarn(
                'own place photos envelope contained non-array data; degrading my_photos to empty list',
                { placeId }
              );
            } else {
              myPhotos = collectPlacePhotoItems(ownDataProp.value, {
                viewerUserId,
                maxItems: MAX_OWN_ROWS_SCAN,
                approvedOnly: false,
              });
            }
          }
        } catch (myError) {
          safeLogWarn(
            'unexpected error querying own place photos; degrading my_photos to empty list',
            { placeId },
            myError
          );
        }
      }
    }

    return NextResponse.json(
      {
        ok: true,
        data: {
          photos,
          own_photo_count: photos.length,
          my_photos: myPhotos,
        },
      },
      { status: 200, headers }
    );
  } catch (error) {
    if (safeIsSchemaUnavailableError(error)) {
      return NextResponse.json(
        {
          ok: true,
          data: {
            photos: [],
            own_photo_count: 0,
            my_photos: [],
          },
        },
        {
          status: 200,
          headers: sanitizeFallbackHeaders(headers, {
            allowOriginEcho,
            expectedOrigin: validatedOrigin,
          }),
        }
      );
    }
    safeLogError(
      'unexpected error reading place photos',
      { placeId: placeId || undefined },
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
  context: { params: Promise<{ id: string }> }
): Promise<NextResponse> {
  let headers: Record<string, string> = { ...FALLBACK_NO_STORE_HEADERS };
  let allowOriginEcho = false;
  let validatedOrigin: string | null = null;
  let placeId = '';
  let photoId = '';
  let adminClientForCleanup: NonNullable<
    ReturnType<typeof getPlacePhotosAdminClient>
  > | null = null;
  let storageBucketForCleanup: StorageBucketClient | null = null;
  let insertAttempted = false;
  const uploadedPaths: string[] = [];

  try {
    const cors = buildRouteHeaders(request);
    headers = cors.headers;
    allowOriginEcho = cors.allowOriginEcho;
    validatedOrigin = cors.allowOriginEcho ? cors.origin : null;
    if (cors.origin !== null && !cors.originAllowed) {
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

    const rawAuth: unknown = await authenticatePlacePhotoUser(
      request,
      'upload place photos',
      { ...headers }
    );
    const auth = validateAuthEnvelope(rawAuth);
    if (auth.kind === 'malformed') {
      safeLogError('malformed response from authenticatePlacePhotoUser', {
        placeId,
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

    const rawLimit: unknown = checkPlacePhotoUploadRateLimit(auth.userId);
    const limit = normalizeRateLimitEnvelope(rawLimit);
    if (!limit) {
      safeLogError('malformed response from checkPlacePhotoUploadRateLimit', {
        placeId,
      });
      return internalErrorResponse(headers, {
        allowOriginEcho,
        expectedOrigin: validatedOrigin,
      });
    }
    if (!limit.allowed) {
      return ensurePrivateNoStore(
        rateLimitExceededResponse(
          'Too many photo uploads. Please wait before uploading again.',
          { ...headers },
          limit.retryAfterSeconds,
          {
            limit: limit.limit,
            resetSeconds: limit.resetSeconds,
            windowSeconds: PLACE_PHOTO_UPLOAD_WINDOW_SECONDS,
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

    const adminClient = getPlacePhotosAdminClient();
    if (!isNonArrayObject(adminClient)) {
      return NextResponse.json(
        {
          ok: false,
          error: 'Photo storage service is not configured',
          code: 'schema_unavailable',
        },
        { status: 503, headers }
      );
    }
    adminClientForCleanup = adminClient;

    const contentLengthHeader = safeReadRequestHeader(
      request,
      'content-length'
    );
    if (!contentLengthHeader.ok) {
      cancelUnreadResponseBody(request);
      return NextResponse.json(
        {
          ok: false,
          error: 'Invalid Content-Length header.',
          code: 'INVALID_CONTENT_LENGTH',
        },
        { status: 400, headers }
      );
    }
    if (contentLengthHeader.value !== null) {
      const lengthResult = parseStrictContentLength(contentLengthHeader.value);
      if (lengthResult.kind === 'invalid') {
        cancelUnreadResponseBody(request);
        return NextResponse.json(
          {
            ok: false,
            error: 'Invalid Content-Length header.',
            code: 'INVALID_CONTENT_LENGTH',
          },
          { status: 400, headers }
        );
      }
      if (lengthResult.kind === 'too_large') {
        cancelUnreadResponseBody(request);
        return NextResponse.json(
          {
            ok: false,
            error: 'Photo upload exceeds the 5 MB maximum file size.',
            code: 'FILE_TOO_LARGE',
          },
          { status: 413, headers }
        );
      }
    }

    const contentTypeHeader = safeReadRequestHeader(request, 'content-type');
    if (!contentTypeHeader.ok) {
      cancelUnreadResponseBody(request);
      return NextResponse.json(
        {
          ok: false,
          error: 'Invalid multipart form data',
          code: 'INVALID_FORM_DATA',
        },
        { status: 400, headers }
      );
    }
    if (contentTypeHeader.value !== null) {
      if (!isMultipartFormDataContentType(contentTypeHeader.value)) {
        cancelUnreadResponseBody(request);
        return NextResponse.json(
          {
            ok: false,
            error: 'Invalid multipart form data',
            code: 'INVALID_FORM_DATA',
          },
          { status: 400, headers }
        );
      }
    } else if (safeIsRequest(request)) {
      cancelUnreadResponseBody(request);
      return NextResponse.json(
        {
          ok: false,
          error: 'Invalid multipart form data',
          code: 'INVALID_FORM_DATA',
        },
        { status: 400, headers }
      );
    }

    let formData: FormData;
    try {
      const parsedForm: unknown = await request.formData();
      if (
        !parsedForm ||
        typeof parsedForm !== 'object' ||
        typeof (parsedForm as { get?: unknown }).get !== 'function'
      ) {
        return NextResponse.json(
          {
            ok: false,
            error: 'Invalid multipart form data',
            code: 'INVALID_FORM_DATA',
          },
          { status: 400, headers }
        );
      }
      formData = parsedForm as FormData;
    } catch {
      return NextResponse.json(
        {
          ok: false,
          error: 'Invalid multipart form data',
          code: 'INVALID_FORM_DATA',
        },
        { status: 400, headers }
      );
    }

    const rightsGranted: unknown = formData.get('rights_granted');
    if (typeof rightsGranted !== 'string' || rightsGranted !== 'true') {
      return NextResponse.json(
        {
          ok: false,
          error:
            'You must confirm that you own the rights and grant permission to display this photo.',
          code: 'RIGHTS_REQUIRED',
        },
        { status: 400, headers }
      );
    }

    const rawSource: unknown = formData.get('source');
    let sourceValue: string;
    if (rawSource === null) {
      sourceValue = 'review';
    } else if (
      typeof rawSource !== 'string' ||
      rawSource.length > MAX_SOURCE_LENGTH ||
      HAS_CONTROL_CHAR_RE.test(rawSource) ||
      HAS_LONE_SURROGATE_RE.test(rawSource)
    ) {
      return NextResponse.json(
        {
          ok: false,
          error: 'Invalid photo source. Must be "review" or "owner".',
          code: 'INVALID_SOURCE',
        },
        { status: 400, headers }
      );
    } else {
      sourceValue = rawSource === '' ? 'review' : rawSource.trim();
    }
    if (sourceValue !== 'review' && sourceValue !== 'owner') {
      return NextResponse.json(
        {
          ok: false,
          error: 'Invalid photo source. Must be "review" or "owner".',
          code: 'INVALID_SOURCE',
        },
        { status: 400, headers }
      );
    }
    const source: PlacePhotoSource = sourceValue;

    const rawReviewId: unknown = formData.get('review_id');
    let reviewId: string | null = null;
    if (rawReviewId !== null) {
      if (
        typeof rawReviewId !== 'string' ||
        rawReviewId.length > MAX_UUID_PARAM_LENGTH ||
        HAS_CONTROL_CHAR_RE.test(rawReviewId) ||
        HAS_LONE_SURROGATE_RE.test(rawReviewId)
      ) {
        return NextResponse.json(
          { ok: false, error: 'Invalid review_id', code: 'INVALID_REVIEW_ID' },
          { status: 400, headers }
        );
      }
      const candidate = rawReviewId.trim();
      if (candidate !== '') {
        if (!isValidUuid(candidate)) {
          return NextResponse.json(
            {
              ok: false,
              error: 'Invalid review_id',
              code: 'INVALID_REVIEW_ID',
            },
            { status: 400, headers }
          );
        }
        reviewId = candidate;
      }
    }

    const fileEntry: unknown = formData.get('file');
    if (
      !isNonArrayObject(fileEntry) ||
      typeof (fileEntry as { arrayBuffer?: unknown }).arrayBuffer !== 'function'
    ) {
      return NextResponse.json(
        { ok: false, error: 'Photo file is required', code: 'MISSING_FILE' },
        { status: 400, headers }
      );
    }

    let declaredFileSize: unknown = null;
    try {
      declaredFileSize = (fileEntry as { size?: unknown }).size;
    } catch {
      declaredFileSize = null;
    }
    if (
      typeof declaredFileSize === 'number' &&
      (declaredFileSize > PLACE_PHOTO_MAX_BYTES ||
        declaredFileSize === Number.POSITIVE_INFINITY)
    ) {
      return NextResponse.json(
        {
          ok: false,
          error: 'Photo exceeds the 5 MB maximum file size.',
          code: 'FILE_TOO_LARGE',
        },
        { status: 413, headers }
      );
    }

    const rawPlaceCheck: unknown = await checkPlaceExists(adminClient, placeId);
    const placeCheck = validatePlaceCheckEnvelope(rawPlaceCheck);
    if (placeCheck.kind === 'malformed') {
      safeLogError('malformed response from checkPlaceExists', { placeId });
      return internalErrorResponse(headers, {
        allowOriginEcho,
        expectedOrigin: validatedOrigin,
      });
    }
    if (placeCheck.schemaUnavailable) {
      return NextResponse.json(
        {
          ok: false,
          error: 'Place photos schema is not available yet',
          code: 'schema_unavailable',
        },
        { status: 503, headers }
      );
    }
    if (placeCheck.lookupFailed) {
      return NextResponse.json(
        {
          ok: false,
          error: 'Unable to verify place right now. Please try again.',
          code: 'PLACE_LOOKUP_FAILED',
        },
        { status: 503, headers }
      );
    }
    if (!placeCheck.exists) {
      return NextResponse.json(
        { ok: false, error: 'Place not found', code: 'PLACE_NOT_FOUND' },
        { status: 404, headers }
      );
    }

    if (source === 'owner') {
      const rawOwnerCheck: unknown = await verifyVerifiedPlaceOwner(
        adminClient,
        placeId,
        auth.userId
      );
      const ownerCheck = validateOwnerCheckEnvelope(rawOwnerCheck);
      if (ownerCheck.kind === 'malformed') {
        safeLogError('malformed response from verifyVerifiedPlaceOwner', {
          placeId,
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
              'Only verified owners of this place can upload owner photos.',
            code: 'OWNER_VERIFICATION_REQUIRED',
          },
          { status: 403, headers }
        );
      }
    }

    // Validate review ownership and place match, then enforce max REVIEW_IMAGES_MAX (6) photos per (place_id, review_id)
    if (reviewId) {
      const rawReviewCheck: unknown = await verifyReviewForPlaceAndAuthor(
        adminClient,
        placeId,
        reviewId,
        auth.userId
      );
      const reviewCheck = validateReviewCheckEnvelope(rawReviewCheck);
      if (reviewCheck.kind === 'malformed') {
        safeLogError('malformed response from verifyReviewForPlaceAndAuthor', {
          placeId,
          reviewId,
        });
        return internalErrorResponse(headers, {
          allowOriginEcho,
          expectedOrigin: validatedOrigin,
        });
      }
      if (reviewCheck.kind === 'error') {
        return NextResponse.json(
          { ok: false, error: reviewCheck.error, code: reviewCheck.code },
          { status: reviewCheck.status, headers }
        );
      }

      const countEnvelope = validatePlacePhotoPostgrestEnvelope(
        await adminClient
          .schema('rate')
          .from('place_photos')
          .select('id', { count: 'exact', head: true })
          .eq('place_id', placeId)
          .eq('review_id', reviewId),
        { expectCount: true }
      );

      const countOk = readPostgrestEnvelopeOk(countEnvelope);
      if (countOk !== true) {
        const failedCount = countEnvelope as Extract<
          ReturnType<typeof validatePlacePhotoPostgrestEnvelope>,
          { readonly ok: false }
        >;
        if (countOk === false && safeIsSchemaUnavailableEnvelope(failedCount)) {
          return NextResponse.json(
            {
              ok: false,
              error: 'Place photos schema is not available yet',
              code: 'schema_unavailable',
            },
            { status: 503, headers }
          );
        }
        const failureStatus =
          countOk === false ? safePostgrestFailureStatus(failedCount) : 503;
        const countStatus = readPostgrestEnvelopeStatus(countEnvelope);
        safeLogError(
          'failed to count existing review photos',
          {
            placeId,
            reviewId,
            ...(countStatus !== null ? { status: countStatus } : {}),
          },
          readPostgrestEnvelopeError(countEnvelope, 'Malformed count envelope')
        );
        return NextResponse.json(
          {
            ok: false,
            error: 'Could not validate photo limit',
            code: failureStatus === 503 ? 'QUERY_FAILED' : 'COUNT_FAILED',
          },
          { status: failureStatus, headers }
        );
      }

      const countProp = safeOwnProp(
        countEnvelope as unknown as Record<string, unknown>,
        'count'
      );
      if (
        !countProp.ok ||
        !countProp.present ||
        typeof countProp.value !== 'number' ||
        Object.is(countProp.value, -0) ||
        !Number.isSafeInteger(countProp.value) ||
        countProp.value < 0
      ) {
        safeLogError('count envelope returned invalid count value', {
          placeId,
          reviewId,
        });
        return NextResponse.json(
          {
            ok: false,
            error: 'Could not validate photo limit',
            code: 'QUERY_FAILED',
          },
          { status: 503, headers }
        );
      }

      if (countProp.value >= REVIEW_IMAGES_MAX) {
        return NextResponse.json(
          {
            ok: false,
            error: `A maximum of ${REVIEW_IMAGES_MAX} photos is allowed per review.`,
            code: 'MAX_PHOTOS_EXCEEDED',
          },
          { status: 400, headers }
        );
      }
    }

    let rawProcessed: ProcessedPlacePhoto;
    try {
      const rawArrayBuffer: unknown = await (
        fileEntry as { arrayBuffer: () => Promise<unknown> }
      ).arrayBuffer();
      const bufferResult = readUploadedArrayBuffer(rawArrayBuffer);
      if (bufferResult.kind === 'empty') {
        return NextResponse.json(
          { ok: false, error: 'Photo file is empty.', code: 'EMPTY_FILE' },
          { status: 400, headers }
        );
      }
      if (bufferResult.kind === 'too_large') {
        return NextResponse.json(
          {
            ok: false,
            error: 'Photo exceeds the 5 MB maximum file size.',
            code: 'FILE_TOO_LARGE',
          },
          { status: 413, headers }
        );
      }
      if (bufferResult.kind === 'invalid') {
        return NextResponse.json(
          { ok: false, error: 'Invalid photo upload.', code: 'INVALID_IMAGE' },
          { status: 400, headers }
        );
      }
      rawProcessed = await processPlacePhoto(bufferResult.buffer);
    } catch (error) {
      if (safeIsPlacePhotoValidationError(error)) {
        let rawStatus: unknown;
        let rawCode: unknown;
        let rawMessage: unknown;
        try {
          rawStatus = error.status;
          rawCode = error.code;
          rawMessage = error.message;
        } catch {
          rawStatus = 400;
          rawCode = 'INVALID_IMAGE';
          rawMessage = undefined;
        }
        const safeStatus =
          typeof rawStatus === 'number' &&
          !Object.is(rawStatus, -0) &&
          Number.isInteger(rawStatus) &&
          rawStatus >= 400 &&
          rawStatus <= 499
            ? rawStatus
            : 400;
        const safeCode =
          typeof rawCode === 'string' &&
          !HAS_CONTROL_CHAR_RE.test(rawCode) &&
          !HAS_LONE_SURROGATE_RE.test(rawCode) &&
          SAFE_VALIDATION_CODE_RE.test(rawCode)
            ? rawCode
            : 'INVALID_IMAGE';
        return NextResponse.json(
          {
            ok: false,
            error: sanitizeValidationErrorMessage(rawMessage),
            code: safeCode,
          },
          { status: safeStatus, headers }
        );
      }
      safeLogError(
        'unexpected error processing place photo',
        { placeId },
        error
      );
      return NextResponse.json(
        {
          ok: false,
          error: 'Failed to process photo',
          code: 'PROCESSING_FAILED',
        },
        { status: 400, headers }
      );
    }

    const processed = validateProcessedPhotoEnvelope(rawProcessed);
    if (processed.kind === 'malformed') {
      safeLogError('malformed response from processPlacePhoto', { placeId });
      return internalErrorResponse(headers, {
        allowOriginEcho,
        expectedOrigin: validatedOrigin,
      });
    }

    photoId = randomUUID();
    const storagePath = `${placeId}/${photoId}.webp`;
    const thumbStoragePath = `${placeId}/${photoId}_thumb.webp`;

    const storageBucket = resolveStorageBucketClient(adminClient);
    if (!storageBucket) {
      safeLogError('place photos storage client is unavailable', {
        placeId,
        photoId,
      });
      return NextResponse.json(
        {
          ok: false,
          error: 'Failed to store uploaded photo',
          code: 'STORAGE_UPLOAD_FAILED',
        },
        { status: 502, headers }
      );
    }
    storageBucketForCleanup = storageBucket;

    uploadedPaths.push(storagePath);
    const mainUpload: unknown = await storageBucket.upload(
      storagePath,
      processed.buffer,
      {
        contentType: processed.mimeType,
        cacheControl: '31536000',
        upsert: false,
      }
    );
    const mainUploadCheck = validateStorageUploadResponse(mainUpload);
    if (!mainUploadCheck.ok) {
      await cleanupUploadedStorage(storageBucket, uploadedPaths, {
        placeId,
        photoId,
      });
      uploadedPaths.length = 0;
      safeLogError(
        'failed to upload main place photo to storage',
        { placeId, photoId },
        mainUploadCheck.error
      );
      return NextResponse.json(
        {
          ok: false,
          error: 'Failed to store uploaded photo',
          code: 'STORAGE_UPLOAD_FAILED',
        },
        { status: 502, headers }
      );
    }

    uploadedPaths.push(thumbStoragePath);
    const thumbUpload: unknown = await storageBucket.upload(
      thumbStoragePath,
      processed.thumbBuffer,
      {
        contentType: processed.mimeType,
        cacheControl: '31536000',
        upsert: false,
      }
    );
    const thumbUploadCheck = validateStorageUploadResponse(thumbUpload);
    if (!thumbUploadCheck.ok) {
      await cleanupUploadedStorage(storageBucket, uploadedPaths, {
        placeId,
        photoId,
      });
      uploadedPaths.length = 0;
      safeLogError(
        'failed to upload thumbnail place photo to storage',
        { placeId, photoId },
        thumbUploadCheck.error
      );
      return NextResponse.json(
        {
          ok: false,
          error: 'Failed to store photo thumbnail',
          code: 'STORAGE_UPLOAD_FAILED',
        },
        { status: 502, headers }
      );
    }

    const nowIso = new Date().toISOString();
    const status = source === 'owner' ? 'approved' : 'pending';
    let rawDisplayName: unknown;
    try {
      rawDisplayName = resolveUploaderDisplayName({
        user_metadata: auth.userMetadata,
        email: auth.email,
      });
    } catch {
      rawDisplayName = 'Rate Member';
    }
    const uploaderDisplayName =
      sanitizeInlineText(
        rawDisplayName,
        MAX_UPLOADER_DISPLAY_NAME_LENGTH,
        true
      ) || 'Rate Member';

    const insertPayload = {
      id: photoId,
      place_id: placeId,
      uploader_id: auth.userId,
      uploader_display_name: uploaderDisplayName,
      source,
      review_id: reviewId,
      storage_path: storagePath,
      thumb_storage_path: thumbStoragePath,
      width: processed.width,
      height: processed.height,
      size_bytes: processed.sizeBytes,
      mime_type: processed.mimeType,
      status,
      is_primary: false,
      rights_granted_at: nowIso,
      report_count: 0,
    };

    insertAttempted = true;
    const insertEnvelope = validatePlacePhotoPostgrestEnvelope(
      await adminClient
        .schema('rate')
        .from('place_photos')
        .insert(insertPayload)
        .select(
          'id, place_id, uploader_id, uploader_display_name, source, review_id, storage_path, thumb_storage_path, width, height, status, is_primary, moderation_reason, created_at'
        )
        .single(),
      { expectArray: false }
    );

    const insertOk = readPostgrestEnvelopeOk(insertEnvelope);
    if (insertOk !== true) {
      const definitiveRejection = isDefinitivePlacePhotoInsertRejection(
        insertEnvelope,
        insertOk
      );
      await rollbackFailedPlacePhotoUpload({
        adminClient,
        bucket: storageBucket,
        paths: uploadedPaths,
        insertAttempted,
        requireDbRollback: insertAttempted && !definitiveRejection,
        placeId,
        photoId,
      });
      insertAttempted = false;
      uploadedPaths.length = 0;

      const failedInsert = insertEnvelope as Extract<
        ReturnType<typeof validatePlacePhotoPostgrestEnvelope>,
        { readonly ok: false }
      >;
      if (insertOk === false && safeIsSchemaUnavailableEnvelope(failedInsert)) {
        return NextResponse.json(
          {
            ok: false,
            error: 'Place photos schema is not available yet',
            code: 'schema_unavailable',
          },
          { status: 503, headers }
        );
      }

      const failureStatus =
        insertOk === false ? safePostgrestFailureStatus(failedInsert) : 503;
      const insertStatus = readPostgrestEnvelopeStatus(insertEnvelope);
      safeLogError(
        'failed to insert place_photos record',
        {
          placeId,
          photoId,
          ...(insertStatus !== null ? { status: insertStatus } : {}),
        },
        readPostgrestEnvelopeError(insertEnvelope, 'Malformed insert envelope')
      );
      return NextResponse.json(
        {
          ok: false,
          error: 'Could not save uploaded photo record',
          code: failureStatus === 503 ? 'QUERY_FAILED' : 'DB_INSERT_FAILED',
        },
        { status: failureStatus, headers }
      );
    }

    const insertDataProp = safeOwnProp(
      insertEnvelope as unknown as Record<string, unknown>,
      'data'
    );
    let rawPhotoItem: unknown = null;
    if (
      insertDataProp.ok &&
      insertDataProp.present &&
      isStrictPlainRecord(insertDataProp.value)
    ) {
      try {
        rawPhotoItem = toPlacePhotoApiItem(insertDataProp.value, {
          viewerUserId: auth.userId,
        });
      } catch {
        rawPhotoItem = null;
      }
    }
    const photoItem = isStrictPlainRecord(rawPhotoItem) ? rawPhotoItem : null;
    if (!photoItem) {
      await rollbackFailedPlacePhotoUpload({
        adminClient,
        bucket: storageBucket,
        paths: uploadedPaths,
        insertAttempted,
        placeId,
        photoId,
      });
      insertAttempted = false;
      uploadedPaths.length = 0;
      safeLogError(
        'place_photos insert returned empty or invalid photo record',
        {
          placeId,
          photoId,
        }
      );
      return NextResponse.json(
        {
          ok: false,
          error: 'Could not save uploaded photo record',
          code: 'QUERY_FAILED',
        },
        { status: 503, headers }
      );
    }

    insertAttempted = false;
    uploadedPaths.length = 0;

    return NextResponse.json(
      {
        ok: true,
        data: {
          photo: photoItem,
        },
      },
      { status: 201, headers }
    );
  } catch (error) {
    if (insertAttempted || uploadedPaths.length > 0) {
      await rollbackFailedPlacePhotoUpload({
        adminClient: adminClientForCleanup,
        bucket: storageBucketForCleanup,
        paths: uploadedPaths,
        insertAttempted,
        placeId,
        photoId,
      });
      insertAttempted = false;
      uploadedPaths.length = 0;
    }
    safeLogError(
      'unexpected error uploading place photo',
      {
        placeId: placeId || undefined,
        photoId: photoId || undefined,
      },
      error
    );
    return internalErrorResponse(headers, {
      allowOriginEcho,
      expectedOrigin: validatedOrigin,
    });
  }
}
