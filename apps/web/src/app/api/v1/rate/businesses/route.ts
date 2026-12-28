import { NextRequest, NextResponse } from 'next/server';
import {
  isBusinessType,
  parseBusinessRoleFilters,
  type BusinessType,
} from '@/lib/business-directory';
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
  DATA_FRESHNESS_HEADER,
  DATA_FRESHNESS_UNKNOWN,
  classifyHttpOutcome,
  extractRecordsFreshness,
  extractRequestUserAgent,
  recordPublicApiCallMetric,
} from '@/server/rate/agent-telemetry';
import {
  MAX_PUBLIC_BUSINESS_OFFSET,
  buildBusinessApiResponseHeaders,
  listPublicBusinesses,
} from '@/server/rate/businesses';

const log = createLogger('api.businesses.list');
const METHODS = 'GET, OPTIONS';

const DEFAULT_LIMIT = 24;
const MIN_LIMIT = 1;
const MAX_LIMIT = 50;
const DEFAULT_OFFSET = 0;
const MIN_OFFSET = 0;
const SAFE_MAX_PUBLIC_BUSINESS_OFFSET =
  typeof MAX_PUBLIC_BUSINESS_OFFSET === 'number' &&
  Number.isSafeInteger(MAX_PUBLIC_BUSINESS_OFFSET) &&
  MAX_PUBLIC_BUSINESS_OFFSET >= 0
    ? MAX_PUBLIC_BUSINESS_OFFSET
    : 10_000;
// Clamp over-cap offsets to MAX_PUBLIC_BUSINESS_OFFSET + 1 so listPublicBusinesses
// short-circuits with an empty page and zero DB queries (DOS/Rate#4520) while
// keeping the echoed offset tightly bounded.
const MAX_OFFSET = SAFE_MAX_PUBLIC_BUSINESS_OFFSET + 1;

const MAX_REQUEST_URL_LENGTH = 8_192;
const MAX_QUERY_PARAMS = 64;
const MAX_SEARCH_QUERY_LENGTH = 200;
const MAX_TYPE_PARAM_LENGTH = 64;
const MAX_VALIDATED_ROLES = 32;

const MAX_HEADER_NAME_LENGTH = 128;
const MAX_COPIED_HEADER_VALUE_LENGTH = 512;
const MAX_LIST_DEPTH = 8;
const MAX_LIST_ARRAY_ITEMS = 500;
const MAX_LIST_OBJECT_KEYS = 200;
const MAX_LIST_NODES = 25_000;

const PUBLIC_CACHE_CONTROL = 'public, s-maxage=120, stale-while-revalidate=300';

const UNSIGNED_DIGITS_RE = /^\d+$/;
const HTTP_HEADER_NAME_RE = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;
const PRINTABLE_ASCII_HEADER_VALUE_RE = /^[\x20-\x7E]+$/;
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

type SearchParamsResult =
  | { readonly kind: 'ok'; readonly params: URLSearchParams }
  | { readonly kind: 'invalid' }
  | { readonly kind: 'threw'; readonly error: unknown };

type ValidatedRoleFiltersResult =
  | { readonly kind: 'ok'; readonly roles: readonly BusinessType[] | null }
  | { readonly kind: 'invalid' }
  | { readonly kind: 'malformed' };

interface ValidatedListResult {
  readonly businesses: readonly Record<string, unknown>[];
  readonly total: number;
  readonly degraded: boolean;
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

  // Preserve omitted Cache-Control on 204 preflight without mutating the source object.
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

function copyBoundedSearchParams(rawParams: unknown): SearchParamsResult {
  let entriesFn: unknown;
  try {
    entriesFn = (rawParams as { entries?: unknown }).entries;
  } catch (error) {
    return { kind: 'threw', error };
  }
  if (typeof entriesFn !== 'function') {
    return { kind: 'invalid' };
  }

  const clean = new URLSearchParams();
  let count = 0;
  let totalChars = 0;
  try {
    const iterator = (entriesFn as (this: unknown) => Iterable<unknown>).call(
      rawParams
    );
    if (
      iterator === null ||
      iterator === undefined ||
      typeof (iterator as { [Symbol.iterator]?: unknown })[Symbol.iterator] !==
        'function'
    ) {
      return { kind: 'invalid' };
    }
    for (const entry of iterator) {
      count += 1;
      if (count > MAX_QUERY_PARAMS) {
        return { kind: 'invalid' };
      }
      if (!safeIsArray(entry) || entry.length < 2) {
        return { kind: 'invalid' };
      }
      const keyProp = safeArrayIndexProp(entry, 0);
      const valProp = safeArrayIndexProp(entry, 1);
      if (
        !keyProp.ok ||
        !keyProp.present ||
        typeof keyProp.value !== 'string' ||
        !valProp.ok ||
        !valProp.present ||
        typeof valProp.value !== 'string'
      ) {
        return { kind: 'invalid' };
      }
      totalChars += keyProp.value.length + valProp.value.length + 2;
      if (totalChars > MAX_REQUEST_URL_LENGTH) {
        return { kind: 'invalid' };
      }
      clean.append(keyProp.value, valProp.value);
    }
  } catch (error) {
    return { kind: 'threw', error };
  }
  return { kind: 'ok', params: clean };
}

function extractBoundedSearchParams(request: unknown): SearchParamsResult {
  if (request === null || typeof request !== 'object' || safeIsArray(request)) {
    return { kind: 'threw', error: new TypeError('Invalid request object') };
  }

  let nextUrl: unknown;
  try {
    nextUrl = (request as { nextUrl?: unknown }).nextUrl;
  } catch (error) {
    return { kind: 'threw', error };
  }

  if (nextUrl !== undefined && nextUrl !== null) {
    if (typeof nextUrl !== 'object' || safeIsArray(nextUrl)) {
      return { kind: 'invalid' };
    }
    let href: unknown;
    let searchParams: unknown;
    try {
      href = (nextUrl as { href?: unknown }).href;
      searchParams = (nextUrl as { searchParams?: unknown }).searchParams;
    } catch (error) {
      return { kind: 'threw', error };
    }
    if (href !== undefined && href !== null) {
      if (
        typeof href !== 'string' ||
        href.length > MAX_REQUEST_URL_LENGTH ||
        HAS_CONTROL_CHAR_RE.test(href) ||
        HAS_LONE_SURROGATE_RE.test(href)
      ) {
        return { kind: 'invalid' };
      }
    }
    if (searchParams !== undefined && searchParams !== null) {
      if (typeof searchParams !== 'object' || safeIsArray(searchParams)) {
        return { kind: 'invalid' };
      }
      return copyBoundedSearchParams(searchParams);
    }
  }

  let rawUrl: unknown;
  try {
    rawUrl = (request as { url?: unknown }).url;
  } catch (error) {
    return { kind: 'threw', error };
  }

  if (rawUrl === undefined || rawUrl === null) {
    return { kind: 'ok', params: new URLSearchParams() };
  }
  if (
    typeof rawUrl !== 'string' ||
    rawUrl.length > MAX_REQUEST_URL_LENGTH ||
    HAS_CONTROL_CHAR_RE.test(rawUrl) ||
    HAS_LONE_SURROGATE_RE.test(rawUrl)
  ) {
    return { kind: 'invalid' };
  }
  if (rawUrl.length === 0) {
    return { kind: 'ok', params: new URLSearchParams() };
  }
  try {
    const parsed = new URL(rawUrl, 'https://rate.vn');
    return copyBoundedSearchParams(parsed.searchParams);
  } catch {
    return { kind: 'invalid' };
  }
}

function parseStrictBoundedInt(
  raw: string | null,
  defaultValue: number,
  min: number,
  max: number
): number {
  if (
    raw === null ||
    raw.length === 0 ||
    raw.length > MAX_REQUEST_URL_LENGTH ||
    HAS_CONTROL_CHAR_RE.test(raw) ||
    HAS_LONE_SURROGATE_RE.test(raw)
  ) {
    return defaultValue;
  }
  const trimmed = raw.trim();
  if (!trimmed || !UNSIGNED_DIGITS_RE.test(trimmed)) {
    return defaultValue;
  }
  const stripped = trimmed.replace(/^0+/, '') || '0';
  if (stripped.length > 9) {
    return max;
  }
  const parsed = Number(stripped);
  if (!Number.isSafeInteger(parsed)) {
    return max;
  }
  return normalizeZero(Math.max(min, Math.min(max, parsed)));
}

function validateParsedRoleFilters(raw: unknown): ValidatedRoleFiltersResult {
  if (!isStrictPlainRecord(raw) || safeHasOwnToJson(raw)) {
    return { kind: 'malformed' };
  }
  const okProp = safeOwnProp(raw, 'ok');
  if (!okProp.ok || !okProp.present || typeof okProp.value !== 'boolean') {
    return { kind: 'malformed' };
  }
  if (!okProp.value) {
    return { kind: 'invalid' };
  }

  const rolesProp = safeOwnProp(raw, 'roles');
  if (
    !rolesProp.ok ||
    !rolesProp.present ||
    !safeIsArray(rolesProp.value) ||
    safeHasUnsafeOwnKey(rolesProp.value) ||
    safeHasOwnToJson(rolesProp.value)
  ) {
    return { kind: 'malformed' };
  }

  const rawRoles = rolesProp.value;
  let len: number;
  let keys: string[];
  try {
    const rawLen = rawRoles.length;
    if (
      typeof rawLen !== 'number' ||
      !Number.isSafeInteger(rawLen) ||
      rawLen < 0 ||
      rawLen > MAX_VALIDATED_ROLES
    ) {
      return { kind: 'malformed' };
    }
    len = rawLen;
    keys = Object.keys(rawRoles);
  } catch {
    return { kind: 'malformed' };
  }
  if (keys.length !== len) {
    return { kind: 'malformed' };
  }

  const validatedRoles: BusinessType[] = [];
  const seen = new Set<BusinessType>();
  for (let i = 0; i < len; i += 1) {
    const itemProp = safeArrayIndexProp(rawRoles, i);
    if (!itemProp.ok || !itemProp.present || !isBusinessType(itemProp.value)) {
      return { kind: 'malformed' };
    }
    if (!seen.has(itemProp.value)) {
      seen.add(itemProp.value);
      appendItem(validatedRoles, itemProp.value);
    }
  }

  return {
    kind: 'ok',
    roles: validatedRoles.length > 0 ? validatedRoles : null,
  };
}

function cloneSafeJsonValue(
  value: unknown,
  depth: number,
  seen: Set<object>,
  budget: { nodes: number }
): unknown {
  budget.nodes += 1;
  if (budget.nodes > MAX_LIST_NODES || depth > MAX_LIST_DEPTH) {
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
        rawLen > MAX_LIST_ARRAY_ITEMS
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
  if (keys.length > MAX_LIST_OBJECT_KEYS) {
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

function validateListResult(rawResult: unknown): ValidatedListResult | null {
  if (!isStrictPlainRecord(rawResult) || safeHasOwnToJson(rawResult)) {
    return null;
  }

  const degradedProp = safeOwnProp(rawResult, 'degraded');
  if (!degradedProp.ok) {
    return null;
  }
  if (
    degradedProp.present &&
    degradedProp.value !== undefined &&
    typeof degradedProp.value !== 'boolean'
  ) {
    return null;
  }
  const degraded = degradedProp.present && degradedProp.value === true;

  const totalProp = safeOwnProp(rawResult, 'total');
  if (
    !totalProp.ok ||
    !totalProp.present ||
    typeof totalProp.value !== 'number' ||
    Object.is(totalProp.value, -0) ||
    !Number.isFinite(totalProp.value) ||
    !Number.isSafeInteger(totalProp.value) ||
    totalProp.value < 0
  ) {
    return null;
  }

  const businessesProp = safeOwnProp(rawResult, 'businesses');
  if (
    !businessesProp.ok ||
    !businessesProp.present ||
    !safeIsArray(businessesProp.value)
  ) {
    return null;
  }

  const clonedBusinesses = cloneSafeJsonValue(
    businessesProp.value,
    0,
    new Set<object>(),
    { nodes: 0 }
  );
  if (
    clonedBusinesses === INVALID_JSON_VALUE ||
    !safeIsArray(clonedBusinesses)
  ) {
    return null;
  }

  const validatedBusinesses: Record<string, unknown>[] = [];
  for (let i = 0; i < clonedBusinesses.length; i += 1) {
    const item = clonedBusinesses[i];
    if (!isStrictPlainRecord(item)) {
      return null;
    }
    const idProp = safeOwnProp(item, 'id');
    const slugProp = safeOwnProp(item, 'slug');
    const nameProp = safeOwnProp(item, 'name');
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
    appendItem(validatedBusinesses, item);
  }

  return {
    businesses: validatedBusinesses,
    total: totalProp.value,
    degraded,
  };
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
      'unexpected error handling OPTIONS for public businesses list',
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

function safeExtractRecordsFreshness(records: unknown): string {
  try {
    const freshness = extractRecordsFreshness(records);
    return typeof freshness === 'string' && freshness.length > 0
      ? freshness
      : DATA_FRESHNESS_UNKNOWN;
  } catch {
    return DATA_FRESHNESS_UNKNOWN;
  }
}

async function handleBusinessesGet(request: NextRequest) {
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

    const queryResult = extractBoundedSearchParams(request);
    if (queryResult.kind === 'threw') {
      safeLogError(
        'unexpected error reading public businesses query parameters',
        undefined,
        queryResult.error
      );
      return internalErrorResponse(
        errorHeaders,
        allowOriginEcho,
        expectedOrigin
      );
    }
    if (queryResult.kind === 'invalid') {
      return NextResponse.json(
        {
          ok: false,
          error: 'Invalid query parameters',
          code: 'INVALID_QUERY',
        },
        { status: 400, headers: { ...errorHeaders } }
      );
    }

    const sp = queryResult.params;
    const q = sanitizeInlineText(sp.get('q'), MAX_SEARCH_QUERY_LENGTH, true);

    const rawType = sp.get('type');
    let type: BusinessType | null = null;
    if (rawType !== null) {
      if (
        rawType.length > MAX_TYPE_PARAM_LENGTH ||
        HAS_CONTROL_CHAR_RE.test(rawType) ||
        HAS_LONE_SURROGATE_RE.test(rawType)
      ) {
        return NextResponse.json(
          {
            ok: false,
            error: 'Invalid business type filter',
            code: 'INVALID_TYPE',
          },
          { status: 400, headers: { ...errorHeaders } }
        );
      }
      const trimmedType = rawType.trim();
      if (trimmedType.length > 0) {
        if (!isBusinessType(trimmedType)) {
          return NextResponse.json(
            {
              ok: false,
              error: 'Invalid business type filter',
              code: 'INVALID_TYPE',
            },
            { status: 400, headers: { ...errorHeaders } }
          );
        }
        type = trimmedType;
      }
    }

    const rawParsedRoles: unknown = parseBusinessRoleFilters(sp);
    const parsedRoles = validateParsedRoleFilters(rawParsedRoles);
    if (parsedRoles.kind === 'invalid') {
      return NextResponse.json(
        {
          ok: false,
          error: 'Invalid business role filter',
          code: 'INVALID_ROLE',
        },
        { status: 400, headers: { ...errorHeaders } }
      );
    }
    if (parsedRoles.kind === 'malformed') {
      safeLogError('malformed envelope from parseBusinessRoleFilters');
      return internalErrorResponse(
        errorHeaders,
        allowOriginEcho,
        expectedOrigin
      );
    }
    const roles = parsedRoles.roles;

    const limit = parseStrictBoundedInt(
      sp.get('limit'),
      DEFAULT_LIMIT,
      MIN_LIMIT,
      MAX_LIMIT
    );
    const offset = parseStrictBoundedInt(
      sp.get('offset'),
      DEFAULT_OFFSET,
      MIN_OFFSET,
      MAX_OFFSET
    );

    const rawResult: unknown = await listPublicBusinesses({
      q: q || null,
      type,
      roles,
      limit,
      offset,
    });

    const validated = validateListResult(rawResult);
    if (!validated) {
      safeLogError(
        'malformed envelope or businesses payload from listPublicBusinesses',
        { limit, offset }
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
          { limit, offset }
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
        data: {
          businesses: validated.businesses,
          total: validated.total,
          limit,
          offset,
          ...(validated.degraded ? { degraded: true } : {}),
        },
      },
      {
        status: 200,
        headers: {
          ...responseHeaders,
          [DATA_FRESHNESS_HEADER]: safeExtractRecordsFreshness(
            validated.businesses
          ),
        },
      }
    );
  } catch (error) {
    safeLogError(
      'unexpected error loading public businesses',
      undefined,
      error
    );
    return internalErrorResponse(errorHeaders, allowOriginEcho, expectedOrigin);
  }
}

export async function GET(request: NextRequest) {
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
    response = await handleBusinessesGet(request);
  } catch (error) {
    safeLogError(
      'unexpected error loading public businesses',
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
      endpoint: '/api/v1/rate/businesses',
      userAgent,
      outcome: classifyHttpOutcome(status),
      durationMs: readElapsedMs(),
    });
  } catch {
    // Telemetry failures must never reject API responses.
  }

  return response;
}
