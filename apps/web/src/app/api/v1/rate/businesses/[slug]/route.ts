import { NextRequest, NextResponse } from 'next/server';
import {
  HAS_CONTROL_CHAR_RE,
  HAS_LONE_SURROGATE_RE,
  UNSAFE_OBJECT_KEYS,
  appendItem,
  isPlainRecord,
  normalizeZero,
  safeIsArray,
  setSafeOwnProperty,
} from '@/lib/client-guards';
import { createLogger, serializeError } from '@/lib/logger';
import {
  DATA_FRESHNESS_HEADER,
  DATA_FRESHNESS_UNKNOWN,
  classifyHttpOutcome,
  extractRecordsFreshness,
  extractRequestUserAgent,
  recordPublicApiCallMetric,
  resolveNewestFreshnessIso,
} from '@/server/rate/agent-telemetry';
import {
  buildBusinessApiResponseHeaders,
  getPublicBusinessDetailResult,
} from '@/server/rate/businesses';

const log = createLogger('api.businesses.detail');
const METHODS = 'GET, OPTIONS';

const MAX_SLUG_LENGTH = 255;
const MAX_RAW_SLUG_LENGTH = 1_024;
const MAX_HEADER_NAME_LENGTH = 128;
const MAX_COPIED_HEADER_VALUE_LENGTH = 512;
const MAX_DETAIL_DEPTH = 8;
const MAX_DETAIL_ARRAY_ITEMS = 500;
const MAX_DETAIL_OBJECT_KEYS = 200;
const MAX_DETAIL_NODES = 25_000;

const PUBLIC_CACHE_CONTROL = 'public, s-maxage=120, stale-while-revalidate=300';

const HTTP_HEADER_NAME_RE = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;
const PRINTABLE_ASCII_HEADER_VALUE_RE = /^[\x20-\x7E]+$/;
const WHITESPACE_RE = /\s/u;
const NON_ASCII_WHITESPACE_RE =
  /[\u00A0\u1680\u2000-\u200A\u2028\u2029\u202F\u205F\u3000\uFEFF]/;
const POSITIVE_INT_HEADER_RE = /^[1-9]\d*$/;
const NON_NEGATIVE_INT_HEADER_RE = /^\d+$/;
const RATE_LIMIT_POLICY_HEADER_RE = /^[1-9]\d*;w=[1-9]\d*$/;

const FALLBACK_NO_STORE_HEADERS: Readonly<Record<string, string>> =
  Object.freeze({
    'Cache-Control': 'no-store',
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

const INVALID_JSON_VALUE = Symbol('invalid-json-value');

type SafePropRead =
  | { readonly ok: true; readonly present: false; readonly value: undefined }
  | { readonly ok: true; readonly present: true; readonly value: unknown }
  | { readonly ok: false };

type ResolvedOptionsHeaders =
  | {
      readonly ok: true;
      readonly origin: string | null;
      readonly originAllowed: boolean;
      readonly noStoreHeaders: Readonly<Record<string, string>>;
      readonly preflightHeaders: Readonly<Record<string, string>>;
    }
  | { readonly ok: false };

type ResolvedGetHeaders =
  | {
      readonly ok: true;
      readonly origin: string | null;
      readonly originAllowed: boolean;
      readonly headers: Readonly<Record<string, string>>;
    }
  | { readonly ok: false };

type ValidatedDetailResult =
  | { readonly kind: 'invalid_slug' }
  | { readonly kind: 'degraded' }
  | { readonly kind: 'not_found' }
  | {
      readonly kind: 'ok';
      readonly degraded: boolean;
      readonly detail: Record<string, unknown>;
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
    return { ok: false };
  } catch {
    return { ok: false };
  }
}

function safeArrayIndexProp(
  arr: readonly unknown[],
  index: number
): SafePropRead {
  const key = String(index);
  try {
    if (!Object.hasOwn(arr, key)) {
      return { ok: true, present: false, value: undefined };
    }
    const desc = Object.getOwnPropertyDescriptor(arr, key);
    if (!desc) {
      return { ok: false };
    }
    if (Object.hasOwn(desc, 'value')) {
      return { ok: true, present: true, value: desc.value };
    }
    if (Object.hasOwn(desc, 'get') && typeof desc.get === 'function') {
      return { ok: true, present: true, value: desc.get.call(arr) };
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

function isValidRateLimitHeaderValue(
  lowerName: string,
  value: string
): boolean {
  const trimmed = value.trim();
  if (lowerName === 'ratelimit-limit' || lowerName === 'ratelimit-reset') {
    return POSITIVE_INT_HEADER_RE.test(trimmed);
  }
  if (lowerName === 'ratelimit-remaining') {
    return NON_NEGATIVE_INT_HEADER_RE.test(trimmed);
  }
  if (lowerName === 'ratelimit-policy') {
    return RATE_LIMIT_POLICY_HEADER_RE.test(trimmed);
  }
  return true;
}

function copySanitizedHeaders(
  source: unknown,
  target: Record<string, string>,
  options: {
    readonly allowOriginEcho: boolean;
    readonly expectedOrigin: string | null;
    readonly allowRateLimitHeaders: boolean;
  }
): boolean {
  if (!isStrictPlainRecord(source) || safeHasOwnToJson(source)) {
    return false;
  }
  let keys: string[];
  try {
    keys = Object.keys(source);
  } catch {
    return false;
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
      !HTTP_HEADER_NAME_RE.test(key)
    ) {
      continue;
    }

    const prop = safeOwnProp(source, key);
    if (!prop.ok) {
      return false;
    }
    if (FORBIDDEN_COPIED_HEADERS.has(lower)) {
      continue;
    }
    if (!prop.present || !isSafeHeaderValue(prop.value)) {
      continue;
    }
    if (CORS_ALLOW_HEADERS.has(lower) && !options.allowOriginEcho) {
      continue;
    }
    if (lower === 'access-control-allow-origin') {
      const trimmed = prop.value.trim();
      if (
        !options.allowOriginEcho ||
        trimmed === '*' ||
        options.expectedOrigin === null ||
        trimmed !== options.expectedOrigin
      ) {
        continue;
      }
    }
    if (
      lower === 'access-control-allow-credentials' &&
      (!options.allowOriginEcho || prop.value.trim().toLowerCase() !== 'true')
    ) {
      continue;
    }
    if (
      (lower.startsWith('ratelimit-') ||
        lower === 'access-control-expose-headers') &&
      !options.allowRateLimitHeaders
    ) {
      continue;
    }
    if (
      lower.startsWith('ratelimit-') &&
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

  return true;
}

function sanitizeNoStoreFallbackHeaders(
  headers: Readonly<Record<string, string>>,
  allowOriginEcho: boolean,
  expectedOrigin: string | null
): Record<string, string> {
  const sanitized: Record<string, string> = {};
  copySanitizedHeaders(headers, sanitized, {
    allowOriginEcho,
    expectedOrigin,
    allowRateLimitHeaders: false,
  });
  setSafeOwnProperty(sanitized, 'Cache-Control', 'no-store');
  setSafeOwnProperty(sanitized, 'Vary', 'Origin');
  setSafeOwnProperty(sanitized, 'X-Content-Type-Options', 'nosniff');
  return sanitized;
}

function internalErrorResponse(
  headers: Readonly<Record<string, string>> = FALLBACK_NO_STORE_HEADERS,
  allowOriginEcho = false,
  expectedOrigin: string | null = null
): NextResponse {
  return NextResponse.json(
    {
      ok: false,
      error: 'Internal server error',
      code: 'INTERNAL_ERROR',
    },
    {
      status: 500,
      headers: sanitizeNoStoreFallbackHeaders(
        headers,
        allowOriginEcho,
        expectedOrigin
      ),
    }
  );
}

function validateHeaderEnvelope(
  rawEnvelope: unknown,
  options: { readonly allowRateLimitHeaders: boolean }
):
  | {
      readonly ok: true;
      readonly origin: string | null;
      readonly originAllowed: boolean;
      readonly allowOriginEcho: boolean;
      readonly baseHeaders: Record<string, string>;
    }
  | { readonly ok: false } {
  if (!isStrictPlainRecord(rawEnvelope) || safeHasOwnToJson(rawEnvelope)) {
    return { ok: false };
  }

  const originProp = safeOwnProp(rawEnvelope, 'origin');
  const originAllowedProp = safeOwnProp(rawEnvelope, 'originAllowed');
  const headersProp = safeOwnProp(rawEnvelope, 'headers');
  if (
    !originProp.ok ||
    !originProp.present ||
    (originProp.value !== null && typeof originProp.value !== 'string') ||
    !originAllowedProp.ok ||
    !originAllowedProp.present ||
    typeof originAllowedProp.value !== 'boolean' ||
    !headersProp.ok ||
    !headersProp.present ||
    !isStrictPlainRecord(headersProp.value) ||
    safeHasOwnToJson(headersProp.value)
  ) {
    return { ok: false };
  }

  const origin = originProp.value;
  if (origin === null && !originAllowedProp.value) {
    return { ok: false };
  }
  const originIsSafeHeader =
    origin !== null && isSafeHeaderValue(origin) && origin.trim() === origin;
  const originAllowed =
    origin === null ? true : originAllowedProp.value && originIsSafeHeader;
  const allowOriginEcho = origin !== null && originAllowed;

  const baseHeaders: Record<string, string> = {};
  const copied = copySanitizedHeaders(headersProp.value, baseHeaders, {
    allowOriginEcho,
    expectedOrigin: allowOriginEcho ? origin : null,
    allowRateLimitHeaders: options.allowRateLimitHeaders,
  });
  if (!copied) {
    return { ok: false };
  }

  return {
    ok: true,
    origin,
    originAllowed,
    allowOriginEcho,
    baseHeaders,
  };
}

function resolveOptionsHeaders(request: NextRequest): ResolvedOptionsHeaders {
  const rawEnvelope: unknown = buildBusinessApiResponseHeaders(
    request,
    METHODS,
    { publicCache: false }
  );
  const validated = validateHeaderEnvelope(rawEnvelope, {
    allowRateLimitHeaders: false,
  });
  if (!validated.ok) {
    return { ok: false };
  }

  const noStoreHeaders: Record<string, string> = { ...validated.baseHeaders };
  setSafeOwnProperty(noStoreHeaders, 'Cache-Control', 'no-store');
  setSafeOwnProperty(noStoreHeaders, 'Vary', 'Origin');
  setSafeOwnProperty(noStoreHeaders, 'X-Content-Type-Options', 'nosniff');

  const preflightHeaders: Record<string, string> = { ...validated.baseHeaders };
  setSafeOwnProperty(preflightHeaders, 'Vary', 'Origin');
  setSafeOwnProperty(preflightHeaders, 'X-Content-Type-Options', 'nosniff');

  return {
    ok: true,
    origin: validated.origin,
    originAllowed: validated.originAllowed,
    noStoreHeaders: Object.freeze(noStoreHeaders),
    preflightHeaders: Object.freeze(preflightHeaders),
  };
}

function resolveGetHeaders(
  request: NextRequest,
  publicCache: boolean
): ResolvedGetHeaders {
  const rawEnvelope: unknown = buildBusinessApiResponseHeaders(
    request,
    METHODS,
    { publicCache }
  );
  const validated = validateHeaderEnvelope(rawEnvelope, {
    allowRateLimitHeaders: publicCache,
  });
  if (!validated.ok) {
    return { ok: false };
  }

  const headers: Record<string, string> = { ...validated.baseHeaders };
  setSafeOwnProperty(
    headers,
    'Cache-Control',
    publicCache ? PUBLIC_CACHE_CONTROL : 'no-store'
  );
  setSafeOwnProperty(headers, 'Vary', 'Origin');
  setSafeOwnProperty(headers, 'X-Content-Type-Options', 'nosniff');

  return {
    ok: true,
    origin: validated.origin,
    originAllowed: validated.originAllowed,
    headers: Object.freeze(headers),
  };
}

async function resolveSlugParam(
  context: { params: Promise<{ slug: string }> } | undefined | null
): Promise<string> {
  try {
    if (!isStrictPlainRecord(context)) {
      return '';
    }
    const paramsProp = safeOwnProp(context, 'params');
    if (
      !paramsProp.ok ||
      !paramsProp.present ||
      paramsProp.value === null ||
      paramsProp.value === undefined
    ) {
      return '';
    }
    const resolved: unknown = await paramsProp.value;
    if (!isStrictPlainRecord(resolved)) {
      return '';
    }
    const slugProp = safeOwnProp(resolved, 'slug');
    if (
      !slugProp.ok ||
      !slugProp.present ||
      typeof slugProp.value !== 'string'
    ) {
      return '';
    }
    const rawSlug = slugProp.value;
    if (
      rawSlug.length === 0 ||
      rawSlug.length > MAX_RAW_SLUG_LENGTH ||
      HAS_CONTROL_CHAR_RE.test(rawSlug) ||
      HAS_LONE_SURROGATE_RE.test(rawSlug) ||
      NON_ASCII_WHITESPACE_RE.test(rawSlug)
    ) {
      return '';
    }
    const trimmed = rawSlug.trim();
    if (
      trimmed.length === 0 ||
      trimmed.length > MAX_SLUG_LENGTH ||
      WHITESPACE_RE.test(trimmed)
    ) {
      return '';
    }
    return trimmed;
  } catch {
    return '';
  }
}

function cloneSafeJsonValue(
  value: unknown,
  depth: number,
  seen: Set<object>,
  budget: { nodes: number }
): unknown {
  budget.nodes += 1;
  if (budget.nodes > MAX_DETAIL_NODES || depth > MAX_DETAIL_DEPTH) {
    return INVALID_JSON_VALUE;
  }

  if (value === null || typeof value === 'boolean') {
    return value;
  }

  if (typeof value === 'number') {
    if (!Number.isFinite(value)) {
      return INVALID_JSON_VALUE;
    }
    return normalizeZero(value);
  }

  if (typeof value === 'string') {
    if (HAS_LONE_SURROGATE_RE.test(value)) {
      return INVALID_JSON_VALUE;
    }
    return value;
  }

  if (typeof value !== 'object') {
    return INVALID_JSON_VALUE;
  }

  if (safeIsArray(value)) {
    if (
      seen.has(value) ||
      safeHasUnsafeOwnKey(value) ||
      safeHasOwnToJson(value)
    ) {
      return INVALID_JSON_VALUE;
    }

    let len: number;
    let keys: string[];
    try {
      const rawLen = value.length;
      if (
        typeof rawLen !== 'number' ||
        !Number.isSafeInteger(rawLen) ||
        rawLen < 0 ||
        rawLen > MAX_DETAIL_ARRAY_ITEMS
      ) {
        return INVALID_JSON_VALUE;
      }
      len = rawLen;
      keys = Object.keys(value);
    } catch {
      return INVALID_JSON_VALUE;
    }

    if (keys.length !== len) {
      return INVALID_JSON_VALUE;
    }

    seen.add(value);
    const cloned: unknown[] = [];
    for (let i = 0; i < len; i += 1) {
      const itemProp = safeArrayIndexProp(value, i);
      if (!itemProp.ok || !itemProp.present) {
        seen.delete(value);
        return INVALID_JSON_VALUE;
      }
      const clonedItem = cloneSafeJsonValue(
        itemProp.value,
        depth + 1,
        seen,
        budget
      );
      if (clonedItem === INVALID_JSON_VALUE) {
        seen.delete(value);
        return INVALID_JSON_VALUE;
      }
      appendItem(cloned, clonedItem);
    }
    seen.delete(value);
    return cloned;
  }

  if (
    seen.has(value) ||
    !isStrictPlainRecord(value) ||
    safeHasOwnToJson(value)
  ) {
    return INVALID_JSON_VALUE;
  }

  let keys: string[];
  try {
    keys = Object.keys(value);
  } catch {
    return INVALID_JSON_VALUE;
  }
  if (keys.length > MAX_DETAIL_OBJECT_KEYS) {
    return INVALID_JSON_VALUE;
  }

  seen.add(value);
  const cloned: Record<string, unknown> = {};
  for (let i = 0; i < keys.length; i += 1) {
    const key = keys[i]!;
    if (
      UNSAFE_OBJECT_KEYS.has(key.toLowerCase()) ||
      key === 'toJSON' ||
      HAS_LONE_SURROGATE_RE.test(key)
    ) {
      seen.delete(value);
      return INVALID_JSON_VALUE;
    }
    const prop = safeOwnProp(value, key);
    if (!prop.ok) {
      seen.delete(value);
      return INVALID_JSON_VALUE;
    }
    if (!prop.present || prop.value === undefined) {
      continue;
    }
    const clonedVal = cloneSafeJsonValue(prop.value, depth + 1, seen, budget);
    if (clonedVal === INVALID_JSON_VALUE) {
      seen.delete(value);
      return INVALID_JSON_VALUE;
    }
    setSafeOwnProperty(cloned, key, clonedVal);
  }
  seen.delete(value);
  return cloned;
}

function isNonEmptyCleanIdentifier(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.trim().length > 0 &&
    !HAS_CONTROL_CHAR_RE.test(value) &&
    !HAS_LONE_SURROGATE_RE.test(value)
  );
}

function validateAndCloneBusinessDetail(
  rawDetail: unknown
): Record<string, unknown> | null {
  if (!isStrictPlainRecord(rawDetail) || safeHasOwnToJson(rawDetail)) {
    return null;
  }

  const cloned = cloneSafeJsonValue(rawDetail, 0, new Set<object>(), {
    nodes: 0,
  });
  if (cloned === INVALID_JSON_VALUE || !isStrictPlainRecord(cloned)) {
    return null;
  }

  const businessProp = safeOwnProp(cloned, 'business');
  const listingsProp = safeOwnProp(cloned, 'listings');
  if (
    !businessProp.ok ||
    !businessProp.present ||
    !isStrictPlainRecord(businessProp.value) ||
    !listingsProp.ok ||
    !listingsProp.present ||
    !safeIsArray(listingsProp.value)
  ) {
    return null;
  }

  const idProp = safeOwnProp(businessProp.value, 'id');
  const slugProp = safeOwnProp(businessProp.value, 'slug');
  const nameProp = safeOwnProp(businessProp.value, 'name');
  if (
    !idProp.ok ||
    !idProp.present ||
    !isNonEmptyCleanIdentifier(idProp.value) ||
    !slugProp.ok ||
    !slugProp.present ||
    !isNonEmptyCleanIdentifier(slugProp.value) ||
    !nameProp.ok ||
    !nameProp.present ||
    typeof nameProp.value !== 'string' ||
    nameProp.value.trim().length === 0
  ) {
    return null;
  }

  for (let i = 0; i < listingsProp.value.length; i += 1) {
    if (!isStrictPlainRecord(listingsProp.value[i])) {
      return null;
    }
  }

  return cloned;
}

function validateDetailResult(rawResult: unknown): ValidatedDetailResult {
  if (!isStrictPlainRecord(rawResult) || safeHasOwnToJson(rawResult)) {
    return { kind: 'malformed' };
  }

  const statusProp = safeOwnProp(rawResult, 'status');
  if (
    !statusProp.ok ||
    !statusProp.present ||
    typeof statusProp.value !== 'string'
  ) {
    return { kind: 'malformed' };
  }

  if (statusProp.value === 'invalid_slug') {
    return { kind: 'invalid_slug' };
  }
  if (statusProp.value === 'degraded') {
    return { kind: 'degraded' };
  }
  if (statusProp.value === 'not_found') {
    return { kind: 'not_found' };
  }
  if (statusProp.value !== 'ok') {
    return { kind: 'malformed' };
  }

  const degradedProp = safeOwnProp(rawResult, 'degraded');
  if (!degradedProp.ok) {
    return { kind: 'malformed' };
  }
  if (
    degradedProp.present &&
    degradedProp.value !== undefined &&
    typeof degradedProp.value !== 'boolean'
  ) {
    return { kind: 'malformed' };
  }
  const degraded = degradedProp.present && degradedProp.value === true;

  const detailProp = safeOwnProp(rawResult, 'detail');
  if (!detailProp.ok || !detailProp.present) {
    return { kind: 'malformed' };
  }
  const detail = validateAndCloneBusinessDetail(detailProp.value);
  if (!detail) {
    return { kind: 'malformed' };
  }

  return { kind: 'ok', degraded, detail };
}

export async function OPTIONS(request: NextRequest) {
  let errorHeaders: Readonly<Record<string, string>> =
    FALLBACK_NO_STORE_HEADERS;
  let allowOriginEcho = false;
  let expectedOrigin: string | null = null;

  try {
    const resolved = resolveOptionsHeaders(request);
    if (!resolved.ok) {
      safeLogError(
        'malformed header envelope from buildBusinessApiResponseHeaders in OPTIONS'
      );
      return internalErrorResponse(errorHeaders);
    }

    allowOriginEcho = resolved.origin !== null && resolved.originAllowed;
    expectedOrigin = allowOriginEcho ? resolved.origin : null;
    errorHeaders = resolved.noStoreHeaders;

    if (resolved.origin !== null && !resolved.originAllowed) {
      return NextResponse.json(
        { ok: false, error: 'Origin not allowed', code: 'ORIGIN_NOT_ALLOWED' },
        { status: 403, headers: { ...resolved.noStoreHeaders } }
      );
    }

    return new NextResponse(null, {
      status: 204,
      headers: { ...resolved.preflightHeaders },
    });
  } catch (error) {
    safeLogError(
      'unexpected error handling OPTIONS for public business detail',
      undefined,
      error
    );
    return internalErrorResponse(errorHeaders, allowOriginEcho, expectedOrigin);
  }
}

function startMonotonicTimer(): () => number {
  try {
    if (typeof globalThis.performance?.now === 'function') {
      const start = globalThis.performance.now();
      if (typeof start === 'number' && Number.isFinite(start)) {
        return () => {
          try {
            const end = globalThis.performance.now();
            if (typeof end === 'number' && Number.isFinite(end)) {
              const delta = end - start;
              return delta > 0 ? normalizeZero(delta) : 0;
            }
          } catch {
            // Ignore clock read failure.
          }
          return 0;
        };
      }
    }
  } catch {
    // Fall through to Date.now fallback.
  }
  try {
    const start = Date.now();
    if (typeof start === 'number' && Number.isFinite(start)) {
      return () => {
        try {
          const end = Date.now();
          if (typeof end === 'number' && Number.isFinite(end)) {
            const delta = end - start;
            return delta > 0 ? normalizeZero(delta) : 0;
          }
        } catch {
          // Ignore clock read failure.
        }
        return 0;
      };
    }
  } catch {
    // Ignore clock read failure.
  }
  return () => 0;
}

function safeExtractBusinessDetailFreshness(
  detail: Record<string, unknown>
): string {
  try {
    const candidates: string[] = [];
    const businessProp = safeOwnProp(detail, 'business');
    if (businessProp.ok && businessProp.present) {
      const bizFreshness = extractRecordsFreshness(businessProp.value);
      if (
        typeof bizFreshness === 'string' &&
        bizFreshness.length > 0 &&
        bizFreshness !== DATA_FRESHNESS_UNKNOWN
      ) {
        appendItem(candidates, bizFreshness);
      }
    }
    const listingsProp = safeOwnProp(detail, 'listings');
    if (
      listingsProp.ok &&
      listingsProp.present &&
      safeIsArray(listingsProp.value)
    ) {
      const listings = listingsProp.value;
      for (let i = 0; i < listings.length; i += 200) {
        const chunkFreshness = extractRecordsFreshness(
          listings.slice(i, i + 200)
        );
        if (
          typeof chunkFreshness === 'string' &&
          chunkFreshness.length > 0 &&
          chunkFreshness !== DATA_FRESHNESS_UNKNOWN
        ) {
          appendItem(candidates, chunkFreshness);
        }
      }
    }
    return candidates.length > 0
      ? resolveNewestFreshnessIso(candidates)
      : DATA_FRESHNESS_UNKNOWN;
  } catch {
    return DATA_FRESHNESS_UNKNOWN;
  }
}

async function handleBusinessDetailGet(
  request: NextRequest,
  context: { params: Promise<{ slug: string }> }
) {
  let errorHeaders: Readonly<Record<string, string>> =
    FALLBACK_NO_STORE_HEADERS;
  let allowOriginEcho = false;
  let expectedOrigin: string | null = null;

  try {
    const noStoreResolved = resolveGetHeaders(request, false);
    if (!noStoreResolved.ok) {
      safeLogError(
        'malformed no-store header envelope from buildBusinessApiResponseHeaders'
      );
      return internalErrorResponse(errorHeaders);
    }

    allowOriginEcho =
      noStoreResolved.origin !== null && noStoreResolved.originAllowed;
    expectedOrigin = allowOriginEcho ? noStoreResolved.origin : null;
    errorHeaders = noStoreResolved.headers;

    const rawSlug = await resolveSlugParam(context);
    if (!rawSlug || rawSlug.length > MAX_SLUG_LENGTH) {
      return NextResponse.json(
        {
          ok: false,
          error: 'Invalid business slug or domain',
          code: 'INVALID_SLUG',
        },
        { status: 400, headers: { ...errorHeaders } }
      );
    }

    const rawResult: unknown = await getPublicBusinessDetailResult(rawSlug);
    const validated = validateDetailResult(rawResult);

    if (validated.kind === 'invalid_slug') {
      return NextResponse.json(
        {
          ok: false,
          error: 'Invalid business slug or domain',
          code: 'INVALID_SLUG',
        },
        { status: 400, headers: { ...errorHeaders } }
      );
    }

    if (validated.kind === 'degraded') {
      return NextResponse.json(
        {
          ok: false,
          error: 'Business directory is temporarily unavailable',
          code: 'SERVICE_UNAVAILABLE',
        },
        { status: 503, headers: { ...errorHeaders } }
      );
    }

    if (validated.kind === 'not_found') {
      return NextResponse.json(
        {
          ok: false,
          error: 'Verified business not found',
          code: 'BUSINESS_NOT_FOUND',
        },
        { status: 404, headers: { ...errorHeaders } }
      );
    }

    if (validated.kind === 'malformed') {
      safeLogError(
        'malformed envelope or detail from getPublicBusinessDetailResult',
        { slug: rawSlug }
      );
      return internalErrorResponse(
        errorHeaders,
        allowOriginEcho,
        expectedOrigin
      );
    }

    let responseHeaders: Readonly<Record<string, string>>;
    if (validated.degraded) {
      responseHeaders = errorHeaders;
    } else {
      const publicCacheResolved = resolveGetHeaders(request, true);
      if (!publicCacheResolved.ok) {
        safeLogError(
          'malformed public-cache header envelope from buildBusinessApiResponseHeaders',
          { slug: rawSlug }
        );
        return internalErrorResponse(
          errorHeaders,
          allowOriginEcho,
          expectedOrigin
        );
      }
      responseHeaders = publicCacheResolved.headers;
    }

    return NextResponse.json(
      {
        ok: true,
        data: validated.detail,
      },
      {
        status: 200,
        headers: {
          ...responseHeaders,
          [DATA_FRESHNESS_HEADER]: safeExtractBusinessDetailFreshness(
            validated.detail
          ),
        },
      }
    );
  } catch (error) {
    safeLogError(
      'unexpected error loading public business detail',
      undefined,
      error
    );
    return internalErrorResponse(errorHeaders, allowOriginEcho, expectedOrigin);
  }
}

export async function GET(
  request: NextRequest,
  context: { params: Promise<{ slug: string }> }
) {
  const readElapsedMs = startMonotonicTimer();

  let userAgent: string | null = null;
  try {
    const rawUa = extractRequestUserAgent(request);
    userAgent = typeof rawUa === 'string' ? rawUa : null;
  } catch {
    userAgent = null;
  }

  let response: NextResponse;
  try {
    response = await handleBusinessDetailGet(request, context);
  } catch (error) {
    safeLogError(
      'unexpected error loading public business detail',
      undefined,
      error
    );
    response = internalErrorResponse();
  }

  try {
    if (!response.headers.has(DATA_FRESHNESS_HEADER)) {
      response.headers.set(DATA_FRESHNESS_HEADER, DATA_FRESHNESS_UNKNOWN);
    }
    const expose = response.headers.get('Access-Control-Expose-Headers');
    if (!expose) {
      response.headers.set(
        'Access-Control-Expose-Headers',
        DATA_FRESHNESS_HEADER
      );
    } else {
      const tokens = expose.split(',').map((t) => t.trim().toLowerCase());
      if (!tokens.includes(DATA_FRESHNESS_HEADER.toLowerCase())) {
        response.headers.set(
          'Access-Control-Expose-Headers',
          `${expose}, ${DATA_FRESHNESS_HEADER}`
        );
      }
    }
  } catch {
    // Never let freshness header enforcement break a built response.
  }

  try {
    const status = typeof response.status === 'number' ? response.status : 500;
    recordPublicApiCallMetric({
      endpoint: '/api/v1/rate/businesses/[slug]',
      userAgent,
      outcome: classifyHttpOutcome(status),
      durationMs: readElapsedMs(),
    });
  } catch {
    // Telemetry failures must never reject API responses.
  }

  return response;
}
