import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';
import {
  ingestExtensionCrowdSignal,
  type SupportedEcommercePlatform,
} from '@/server/rate';
import {
  BoundedSlidingWindowRateLimiter,
  buildPublicPolicyRateLimitHeaders,
  buildRateLimitHeaders,
  extractClientRateLimitKey,
  isSafeCrowdIngestHttpUrl,
  readBoundedJsonBody,
  type RateLimitCheckResult,
} from '@/server/rate/api-handler';
import { isRateDataUnavailableError } from '@/lib/isr-guards';
import { parseEcommerceUrlOrQuery } from '@/lib/rate-api';
import {
  ARRAY_INDEX_RE,
  HAS_CONTROL_CHAR_RE,
  HAS_LONE_SURROGATE_RE,
  UNSAFE_OBJECT_KEYS,
  appendItem,
  isPlainRecord,
  normalizeZero,
  safeIsArray,
  sanitizeLoneSurrogates,
  setOwnProperty,
} from '@/lib/client-guards';

const INGEST_RATE_LIMIT_MAX_REQUESTS = 15;
const INGEST_RATE_LIMIT_WINDOW_SECONDS = 60;
const INGEST_RATE_LIMIT_POLICY = `${INGEST_RATE_LIMIT_MAX_REQUESTS};w=${INGEST_RATE_LIMIT_WINDOW_SECONDS}`;
const INGEST_CORS_EXPOSE_HEADERS =
  'RateLimit-Limit, RateLimit-Remaining, RateLimit-Reset, RateLimit-Policy';
const INGEST_429_EXPOSE_HEADERS =
  'Retry-After, RateLimit-Limit, RateLimit-Remaining, RateLimit-Reset, RateLimit-Policy';

const CORS_HEADERS: Record<string, string> = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
  'Access-Control-Allow-Headers':
    'Content-Type, Authorization, X-Rate-Extension-Version',
  'Access-Control-Expose-Headers': INGEST_CORS_EXPOSE_HEADERS,
  ...buildPublicPolicyRateLimitHeaders(
    INGEST_RATE_LIMIT_MAX_REQUESTS,
    INGEST_RATE_LIMIT_WINDOW_SECONDS
  ),
  'Cache-Control': 'no-store',
  'X-Content-Type-Options': 'nosniff',
};

const HTTP_ORIGIN_PREFIX_RE = /^https?:\/\//i;
const HTTP_HEADER_NAME_RE = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;

const MAX_REQUEST_URL_LENGTH = 8_192;
const MAX_QUERY_PARAMS = 64;
const MAX_PROTO_DEPTH = 32;
const MAX_BODY_DEPTH = 8;
const MAX_BODY_KEYS = 200;
const MAX_BODY_ARRAY_ITEMS = 500;
const MAX_ERROR_CAUSE_DEPTH = 4;
const MAX_ERROR_CODE_LENGTH = 64;
const MAX_ERROR_NAME_LENGTH = 64;
const MAX_ERROR_MESSAGE_LENGTH = 1_024;
const MAX_STATUS_STRING_LENGTH = 16;

const TRANSIENT_GATEWAY_HTTP_STATUSES = new Set<number>([502, 503, 504]);

const TRANSIENT_OUTAGE_ERROR_CODES = new Set<string>([
  'PGRST002',
  '57P01',
  '57P02',
  '57P03',
  '53300',
  '57014',
  '08001',
  '08006',
  'ECONNRESET',
  'ETIMEDOUT',
  'ENOTFOUND',
  'ECONNREFUSED',
  'ABORT_ERR',
  'UND_ERR_CONNECT_TIMEOUT',
  'UND_ERR_HEADERS_TIMEOUT',
  'UND_ERR_BODY_TIMEOUT',
  'UND_ERR_SOCKET',
]);

const TRANSIENT_ERROR_NAMES = new Set<string>(['AbortError', 'TimeoutError']);

const TRANSIENT_NETWORK_MESSAGE_RE =
  /\b(?:AbortError|ECONNRESET|ETIMEDOUT|ENOTFOUND|ECONNREFUSED|fetch failed)\b/i;

type SearchParamsResult =
  | { readonly kind: 'ok'; readonly params: URLSearchParams }
  | { readonly kind: 'invalid_url' };

function isUnsafeKey(key: string): boolean {
  return UNSAFE_OBJECT_KEYS.has(key.toLowerCase());
}

function hasNonObjectProtoProp(obj: object, key: string): boolean {
  let cur: object | null = obj;
  let depth = 0;
  while (cur !== null && cur !== Object.prototype && depth < MAX_PROTO_DEPTH) {
    if (Object.prototype.hasOwnProperty.call(cur, key)) {
      return true;
    }
    cur = Object.getPrototypeOf(cur);
    depth += 1;
  }
  return false;
}

function setHeaderCaseInsensitive(
  headers: Record<string, string>,
  name: string,
  value: string
): void {
  const lower = name.toLowerCase();
  const existingKeys = Object.keys(headers);
  for (let i = 0; i < existingKeys.length; i += 1) {
    const existingKey = existingKeys[i]!;
    if (existingKey.toLowerCase() === lower && existingKey !== name) {
      delete headers[existingKey];
    }
  }
  setOwnProperty(headers, name, value);
}

function copySanitizedHeadersInto(
  target: Record<string, string>,
  source: unknown
): void {
  if (source === null || typeof source !== 'object' || safeIsArray(source)) {
    return;
  }
  let keys: string[];
  try {
    keys = Object.keys(source);
  } catch {
    return;
  }
  for (let i = 0; i < keys.length; i += 1) {
    const key = keys[i]!;
    if (isUnsafeKey(key) || !HTTP_HEADER_NAME_RE.test(key)) continue;
    let val: unknown;
    try {
      if (!Object.hasOwn(source, key)) continue;
      val = (source as Record<string, unknown>)[key];
    } catch {
      continue;
    }
    if (
      typeof val === 'string' &&
      !HAS_CONTROL_CHAR_RE.test(val) &&
      !HAS_LONE_SURROGATE_RE.test(val)
    ) {
      setHeaderCaseInsensitive(target, key, val);
    }
  }
}

function buildIngestHeaders(
  base: Record<string, string>,
  rateLimitCheck: RateLimitCheckResult | null
): Record<string, string> {
  const headers = Object.create(null) as Record<string, string>;
  copySanitizedHeadersInto(headers, base);
  const policyHeaders = buildPublicPolicyRateLimitHeaders(
    rateLimitCheck ? rateLimitCheck.limit : INGEST_RATE_LIMIT_MAX_REQUESTS,
    INGEST_RATE_LIMIT_WINDOW_SECONDS
  );
  copySanitizedHeadersInto(headers, policyHeaders);
  if (rateLimitCheck) {
    copySanitizedHeadersInto(headers, buildRateLimitHeaders(rateLimitCheck));
  }
  setHeaderCaseInsensitive(
    headers,
    'RateLimit-Policy',
    Object.hasOwn(policyHeaders, 'RateLimit-Policy') &&
      typeof policyHeaders['RateLimit-Policy'] === 'string'
      ? policyHeaders['RateLimit-Policy']
      : INGEST_RATE_LIMIT_POLICY
  );
  setHeaderCaseInsensitive(
    headers,
    'Access-Control-Expose-Headers',
    INGEST_CORS_EXPOSE_HEADERS
  );
  setHeaderCaseInsensitive(headers, 'Cache-Control', 'no-store');
  setHeaderCaseInsensitive(headers, 'X-Content-Type-Options', 'nosniff');
  return headers;
}

function buildIngestRateLimitHeaders(
  base: Record<string, string>,
  rateLimitCheck: RateLimitCheckResult
): Record<string, string> {
  const effectiveResetSeconds =
    typeof rateLimitCheck.resetSeconds === 'number' &&
    Number.isFinite(rateLimitCheck.resetSeconds) &&
    rateLimitCheck.resetSeconds >= 1
      ? Math.min(86_400, Math.ceil(rateLimitCheck.resetSeconds))
      : INGEST_RATE_LIMIT_WINDOW_SECONDS;
  const effectiveLimit =
    typeof rateLimitCheck.limit === 'number' &&
    Number.isFinite(rateLimitCheck.limit) &&
    rateLimitCheck.limit >= 1
      ? Math.min(100_000, Math.floor(rateLimitCheck.limit))
      : INGEST_RATE_LIMIT_MAX_REQUESTS;
  const rlHeaders = buildRateLimitHeaders({
    limit: effectiveLimit,
    remaining: 0,
    resetSeconds: effectiveResetSeconds,
  });
  const policyHeaders = buildPublicPolicyRateLimitHeaders(
    effectiveLimit,
    INGEST_RATE_LIMIT_WINDOW_SECONDS
  );

  const headers = Object.create(null) as Record<string, string>;
  copySanitizedHeadersInto(headers, base);
  setHeaderCaseInsensitive(
    headers,
    'RateLimit-Limit',
    rlHeaders['RateLimit-Limit'] ?? String(effectiveLimit)
  );
  setHeaderCaseInsensitive(
    headers,
    'RateLimit-Remaining',
    rlHeaders['RateLimit-Remaining'] ?? '0'
  );
  setHeaderCaseInsensitive(
    headers,
    'RateLimit-Reset',
    rlHeaders['RateLimit-Reset'] ?? String(effectiveResetSeconds)
  );
  setHeaderCaseInsensitive(
    headers,
    'RateLimit-Policy',
    Object.hasOwn(policyHeaders, 'RateLimit-Policy') &&
      typeof policyHeaders['RateLimit-Policy'] === 'string'
      ? policyHeaders['RateLimit-Policy']
      : INGEST_RATE_LIMIT_POLICY
  );
  setHeaderCaseInsensitive(
    headers,
    'Retry-After',
    String(effectiveResetSeconds)
  );
  setHeaderCaseInsensitive(
    headers,
    'Access-Control-Expose-Headers',
    INGEST_429_EXPOSE_HEADERS
  );
  setHeaderCaseInsensitive(headers, 'Cache-Control', 'no-store');
  setHeaderCaseInsensitive(headers, 'X-Content-Type-Options', 'nosniff');
  return headers;
}

function buildNullProtoResponseInit(
  status: number,
  headers: Record<string, string>
): ResponseInit {
  const init = Object.create(null) as Record<string, unknown>;
  setOwnProperty(init, 'status', status);
  setOwnProperty(init, 'headers', headers);
  return init as ResponseInit;
}

function buildNullProtoErrorBody(
  error: string,
  code?: string
): Record<string, unknown> {
  const body = Object.create(null) as Record<string, unknown>;
  setOwnProperty(body, 'ok', false);
  if (code !== undefined) {
    setOwnProperty(body, 'code', sanitizeLoneSurrogates(code));
  }
  setOwnProperty(body, 'error', sanitizeLoneSurrogates(error));
  return body;
}

function buildNullProtoValidationErrorBody(
  error: string,
  details: unknown
): Record<string, unknown> {
  const body = Object.create(null) as Record<string, unknown>;
  setOwnProperty(body, 'ok', false);
  setOwnProperty(body, 'error', sanitizeLoneSurrogates(error));
  setOwnProperty(body, 'details', details);
  return body;
}

function buildNullProtoSuccessBody(
  data: Record<string, unknown>
): Record<string, unknown> {
  const body = Object.create(null) as Record<string, unknown>;
  setOwnProperty(body, 'ok', true);
  setOwnProperty(body, 'data', data);
  return body;
}

function buildNullProtoIngestResult(fields: {
  readonly accepted: boolean;
  readonly quarantinedForWorker: boolean;
  readonly jobState: string;
  readonly jobId: string | null;
  readonly reason: string;
}): Record<string, unknown> {
  const data = Object.create(null) as Record<string, unknown>;
  setOwnProperty(data, 'accepted', fields.accepted);
  setOwnProperty(data, 'quarantinedForWorker', fields.quarantinedForWorker);
  setOwnProperty(data, 'jobState', sanitizeLoneSurrogates(fields.jobState));
  setOwnProperty(
    data,
    'jobId',
    fields.jobId === null ? null : sanitizeLoneSurrogates(fields.jobId)
  );
  setOwnProperty(data, 'reason', sanitizeLoneSurrogates(fields.reason));
  return data;
}

function isMalformedRawUrl(rawUrl: string): boolean {
  if (
    rawUrl.length === 0 ||
    rawUrl.length > MAX_REQUEST_URL_LENGTH ||
    HAS_CONTROL_CHAR_RE.test(rawUrl) ||
    HAS_LONE_SURROGATE_RE.test(rawUrl)
  ) {
    return true;
  }
  const trimmed = rawUrl.trim();
  return (
    trimmed.length === 0 ||
    rawUrl.startsWith('//') ||
    rawUrl.startsWith('/\\') ||
    rawUrl.startsWith('\\') ||
    trimmed.startsWith('//') ||
    trimmed.startsWith('/\\') ||
    trimmed.startsWith('\\')
  );
}

function parseBoundedUrl(rawUrl: string): URL | null {
  if (isMalformedRawUrl(rawUrl)) return null;
  const trimmed = rawUrl.trim();
  const isRelative = trimmed.startsWith('/');
  if (!isRelative && !HTTP_ORIGIN_PREFIX_RE.test(trimmed)) {
    return null;
  }
  let parsed: URL;
  try {
    parsed = isRelative
      ? new URL(trimmed, 'https://rate.vn')
      : new URL(trimmed);
  } catch {
    return null;
  }
  if (
    (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') ||
    (isRelative && parsed.origin !== 'https://rate.vn')
  ) {
    return null;
  }
  return parsed;
}

function copyBoundedSearchParams(
  rawParams: unknown
):
  | { readonly kind: 'ok'; readonly params: URLSearchParams }
  | { readonly kind: 'invalid_url' }
  | { readonly kind: 'unreadable' } {
  if (
    rawParams === null ||
    typeof rawParams !== 'object' ||
    safeIsArray(rawParams)
  ) {
    return { kind: 'unreadable' };
  }
  let hasEntries = false;
  try {
    hasEntries = hasNonObjectProtoProp(rawParams, 'entries');
  } catch {
    return { kind: 'unreadable' };
  }
  if (!hasEntries) {
    return { kind: 'unreadable' };
  }
  let entriesFn: unknown;
  try {
    entriesFn = (rawParams as { entries?: unknown }).entries;
  } catch {
    return { kind: 'unreadable' };
  }
  if (typeof entriesFn !== 'function') {
    return { kind: 'unreadable' };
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
      return { kind: 'unreadable' };
    }
    for (const entry of iterator) {
      count += 1;
      if (count > MAX_QUERY_PARAMS) {
        return { kind: 'invalid_url' };
      }
      if (
        !safeIsArray(entry) ||
        entry.length < 2 ||
        !Object.hasOwn(entry, 0) ||
        !Object.hasOwn(entry, 1)
      ) {
        return { kind: 'unreadable' };
      }
      const rawKey = entry[0];
      const rawVal = entry[1];
      if (typeof rawKey !== 'string' || typeof rawVal !== 'string') {
        return { kind: 'invalid_url' };
      }
      totalChars += rawKey.length + rawVal.length + 2;
      if (totalChars > MAX_REQUEST_URL_LENGTH) {
        return { kind: 'invalid_url' };
      }
      if (
        HAS_CONTROL_CHAR_RE.test(rawKey) ||
        HAS_CONTROL_CHAR_RE.test(rawVal) ||
        HAS_LONE_SURROGATE_RE.test(rawKey) ||
        HAS_LONE_SURROGATE_RE.test(rawVal)
      ) {
        return { kind: 'invalid_url' };
      }
      if (!rawKey || isUnsafeKey(rawKey)) continue;
      URLSearchParams.prototype.append.call(clean, rawKey, rawVal);
    }
  } catch {
    return { kind: 'unreadable' };
  }
  return { kind: 'ok', params: clean };
}

function safeValidateRequestUrl(request: unknown): SearchParamsResult {
  if (
    request === undefined ||
    request === null ||
    typeof request !== 'object' ||
    safeIsArray(request)
  ) {
    return { kind: 'invalid_url' };
  }

  // Intentionally read outside a swallowing catch so revoked Proxy requests
  // and throwing request getters propagate to POST's 500 handler.
  const hasNextUrl = hasNonObjectProtoProp(request, 'nextUrl');

  let nextUrlParams: URLSearchParams | null = null;
  let validatedHref: string | null = null;
  if (hasNextUrl) {
    const nextUrl = (request as { nextUrl?: unknown }).nextUrl;
    if (nextUrl !== undefined) {
      if (
        nextUrl === null ||
        typeof nextUrl !== 'object' ||
        safeIsArray(nextUrl)
      ) {
        return { kind: 'invalid_url' };
      }
      try {
        Object.getPrototypeOf(nextUrl);
      } catch {
        return { kind: 'invalid_url' };
      }
      let parsedHrefParams: URLSearchParams | null = null;
      try {
        if (hasNonObjectProtoProp(nextUrl, 'href')) {
          const href = (nextUrl as { href?: unknown }).href;
          if (href !== undefined) {
            if (typeof href !== 'string') {
              return { kind: 'invalid_url' };
            }
            const parsedHref = parseBoundedUrl(href);
            if (parsedHref === null) {
              return { kind: 'invalid_url' };
            }
            const copiedHref = copyBoundedSearchParams(parsedHref.searchParams);
            if (copiedHref.kind !== 'ok') {
              return { kind: 'invalid_url' };
            }
            validatedHref = href;
            parsedHrefParams = copiedHref.params;
          }
        }
      } catch {
        // Continue to searchParams or request.url fallback if nextUrl.href throws.
      }
      try {
        if (hasNonObjectProtoProp(nextUrl, 'searchParams')) {
          const rawSp = (nextUrl as { searchParams?: unknown }).searchParams;
          if (rawSp !== undefined) {
            const copied = copyBoundedSearchParams(rawSp);
            if (copied.kind === 'invalid_url') {
              return copied;
            }
            if (copied.kind === 'ok') {
              nextUrlParams = copied.params;
            }
          }
        }
      } catch {
        // Fall back to parsedHrefParams or request.url below.
      }
      if (nextUrlParams === null && parsedHrefParams !== null) {
        nextUrlParams = parsedHrefParams;
      }
    }
  }

  if (hasNonObjectProtoProp(request, 'url')) {
    const rawUrl = (request as { url?: unknown }).url;
    if (rawUrl !== undefined) {
      if (typeof rawUrl !== 'string') {
        return { kind: 'invalid_url' };
      }
      if (validatedHref !== null && rawUrl === validatedHref) {
        return {
          kind: 'ok',
          params: nextUrlParams ?? new URLSearchParams(),
        };
      }
      const parsed = parseBoundedUrl(rawUrl);
      if (!parsed) {
        return { kind: 'invalid_url' };
      }
      const copied = copyBoundedSearchParams(parsed.searchParams);
      if (copied.kind !== 'ok') {
        return { kind: 'invalid_url' };
      }
      return nextUrlParams !== null
        ? { kind: 'ok', params: nextUrlParams }
        : copied;
    }
  }

  if (nextUrlParams !== null) {
    return { kind: 'ok', params: nextUrlParams };
  }

  return { kind: 'invalid_url' };
}

function safeRequestHeaders(request: NextRequest | Request): Headers {
  if (
    request === null ||
    request === undefined ||
    typeof request !== 'object' ||
    safeIsArray(request)
  ) {
    throw new TypeError('Invalid request object');
  }
  if (!hasNonObjectProtoProp(request, 'headers')) {
    return new Headers();
  }
  const headers = (request as { headers?: unknown }).headers;
  if (
    headers !== null &&
    typeof headers === 'object' &&
    !safeIsArray(headers) &&
    hasNonObjectProtoProp(headers, 'get') &&
    typeof (headers as { get?: unknown }).get === 'function'
  ) {
    return headers as Headers;
  }
  return new Headers();
}

function safeExtractClientIp(request: NextRequest | Request): string {
  const headers = safeRequestHeaders(request);
  const rawKey = extractClientRateLimitKey(headers);
  return typeof rawKey === 'string'
    ? sanitizeLoneSurrogates(rawKey)
    : 'unknown';
}

function normalizeOptionalNumber(
  value: number | null | undefined
): number | null {
  if (typeof value !== 'number' || !Number.isFinite(value)) return null;
  return normalizeZero(value);
}

function safeGetOwn(obj: Record<string, unknown>, key: string): unknown {
  if (isUnsafeKey(key)) return undefined;
  try {
    return Object.hasOwn(obj, key) ? obj[key] : undefined;
  } catch {
    return undefined;
  }
}

function safeOwnRecordKeys(obj: Record<string, unknown>): string[] {
  let rawKeys: string[];
  try {
    rawKeys = Object.keys(obj);
  } catch {
    return [];
  }
  const out: string[] = [];
  for (let i = 0; i < rawKeys.length; i += 1) {
    const key = rawKeys[i];
    if (typeof key === 'string' && !isUnsafeKey(key)) {
      appendItem(out, key);
    }
  }
  return out;
}

function safeArrayLength(arr: readonly unknown[]): number {
  try {
    const len = arr.length;
    return typeof len === 'number' && Number.isSafeInteger(len) && len >= 0
      ? len
      : 0;
  } catch {
    return 0;
  }
}

function isArrayIndexKey(key: string, length: number): boolean {
  if (!ARRAY_INDEX_RE.test(key)) return false;
  const index = Number.parseInt(key, 10);
  return Number.isSafeInteger(index) && index >= 0 && index < length;
}

function sanitizeJsonValue(
  value: unknown,
  depth = 0,
  seen: WeakSet<object> = new WeakSet<object>()
): unknown {
  if (depth > MAX_BODY_DEPTH) return undefined;
  if (value === null || value === undefined) return value;
  if (typeof value === 'string') return sanitizeLoneSurrogates(value);
  if (typeof value === 'number') {
    return Number.isFinite(value) ? normalizeZero(value) : value;
  }
  if (typeof value === 'boolean') return value;
  if (typeof value !== 'object') return undefined;
  if (seen.has(value)) return undefined;

  if (safeIsArray(value)) {
    seen.add(value);
    try {
      const len = safeArrayLength(value);
      const out: unknown[] = [];
      if (len === 0) return out;
      let ownKeys: string[];
      try {
        ownKeys = Object.getOwnPropertyNames(value);
      } catch {
        return out;
      }
      const indices: number[] = [];
      for (let i = 0; i < ownKeys.length; i += 1) {
        const k = ownKeys[i];
        if (typeof k === 'string' && isArrayIndexKey(k, len)) {
          appendItem(indices, Number.parseInt(k, 10));
        }
      }
      indices.sort((a, b) => a - b);
      const limit = Math.min(indices.length, MAX_BODY_ARRAY_ITEMS);
      for (let i = 0; i < limit; i += 1) {
        const idx = indices[i];
        if (idx === undefined) continue;
        let entry: unknown;
        try {
          if (!Object.hasOwn(value, idx)) continue;
          entry = value[idx];
        } catch {
          continue;
        }
        const sanitized = sanitizeJsonValue(entry, depth + 1, seen);
        if (sanitized !== undefined) {
          appendItem(out, sanitized);
        }
      }
      return out;
    } finally {
      seen.delete(value);
    }
  }

  if (isPlainRecord(value)) {
    seen.add(value);
    try {
      const keys = safeOwnRecordKeys(value);
      const out = Object.create(null) as Record<string, unknown>;
      const limit = Math.min(keys.length, MAX_BODY_KEYS);
      for (let i = 0; i < limit; i += 1) {
        const key = keys[i];
        if (key === undefined) continue;
        const cleanKey = sanitizeLoneSurrogates(key);
        if (!cleanKey || isUnsafeKey(cleanKey)) continue;
        let prop: unknown;
        try {
          if (!Object.hasOwn(value, key)) continue;
          prop = value[key];
        } catch {
          continue;
        }
        if (prop === undefined) continue;
        const sanitized = sanitizeJsonValue(prop, depth + 1, seen);
        if (sanitized !== undefined) {
          setOwnProperty(out, cleanKey, sanitized);
        }
      }
      return out;
    } finally {
      seen.delete(value);
    }
  }

  return undefined;
}

function isSafePlainRecord(value: unknown): value is Record<string, unknown> {
  if (!isPlainRecord(value)) return false;
  try {
    if (Object.hasOwn(value, '__proto__')) {
      return false;
    }
    Object.getOwnPropertyNames(value);
    return true;
  } catch {
    return false;
  }
}

function tryReadOwnProp(
  obj: unknown,
  key: string
):
  | { readonly ok: true; readonly present: boolean; readonly value: unknown }
  | { readonly ok: false } {
  if (
    !obj ||
    typeof obj !== 'object' ||
    safeIsArray(obj) ||
    typeof key !== 'string' ||
    isUnsafeKey(key)
  ) {
    return { ok: false };
  }
  try {
    const present = Object.hasOwn(obj, key);
    return {
      ok: true,
      present,
      value: present ? (obj as Record<string, unknown>)[key] : undefined,
    };
  } catch {
    return { ok: false };
  }
}

function tryReadErrorProp(
  obj: unknown,
  key: string
):
  | { readonly ok: true; readonly present: boolean; readonly value: unknown }
  | { readonly ok: false } {
  const own = tryReadOwnProp(obj, key);
  if (!own.ok) {
    return { ok: false };
  }
  if (own.present) {
    return own;
  }
  try {
    const target = obj as object;
    if (!hasNonObjectProtoProp(target, key)) {
      return { ok: true, present: false, value: undefined };
    }
    return {
      ok: true,
      present: true,
      value: (target as Record<string, unknown>)[key],
    };
  } catch {
    return { ok: false };
  }
}

function tryCheckRateDataUnavailableError(
  error: unknown
): { readonly ok: true; readonly matched: boolean } | { readonly ok: false } {
  try {
    return { ok: true, matched: isRateDataUnavailableError(error) === true };
  } catch {
    return { ok: false };
  }
}

function isReadableErrorObject(value: object): boolean {
  if (isPlainRecord(value)) {
    return true;
  }
  try {
    if (value instanceof Error) {
      return true;
    }
    if (typeof DOMException === 'function' && value instanceof DOMException) {
      return true;
    }
    const tag = Object.prototype.toString.call(value);
    return tag === '[object Error]' || tag === '[object DOMException]';
  } catch {
    return false;
  }
}

function parseErrorHttpStatus(
  raw: unknown
):
  | { readonly ok: true; readonly status: number | undefined }
  | { readonly ok: false } {
  if (raw === undefined) {
    return { ok: true, status: undefined };
  }
  if (typeof raw === 'number') {
    if (Object.is(raw, -0)) {
      return { ok: false };
    }
    if (raw === 0) {
      return { ok: true, status: 0 };
    }
    if (!Number.isInteger(raw) || raw < 100 || raw >= 600) {
      return { ok: false };
    }
    return { ok: true, status: raw };
  }
  if (typeof raw === 'string') {
    if (
      raw.length === 0 ||
      raw.length > MAX_STATUS_STRING_LENGTH ||
      HAS_CONTROL_CHAR_RE.test(raw) ||
      HAS_LONE_SURROGATE_RE.test(raw)
    ) {
      return { ok: false };
    }
    if (/^ *0 *$/.test(raw)) {
      return { ok: true, status: 0 };
    }
    if (/^ *[1-5]\d{2} *$/.test(raw)) {
      return { ok: true, status: Number(raw.trim()) };
    }
    return { ok: false };
  }
  return { ok: false };
}

function isUnconfiguredSupabaseMessage(boundedLower: string): boolean {
  return (
    boundedLower.includes('supabase') && boundedLower.includes('not configured')
  );
}

function inspectIngestErrorObject(root: object):
  | {
      readonly ok: true;
      readonly isTransientOutage: boolean;
      readonly hasNonTransientCode: boolean;
      readonly hasReadableSignal: boolean;
      readonly status: number | undefined;
    }
  | { readonly ok: false } {
  const visited = new Set<object>();
  let cur: object | null = root;
  let depth = 0;
  let isTransientOutage = false;
  let hasNonTransientCode = false;
  let hasReadableSignal = false;
  let rootStatus: number | undefined;

  while (cur !== null && depth < MAX_ERROR_CAUSE_DEPTH) {
    if (visited.has(cur)) {
      break;
    }
    visited.add(cur);

    const guardCheck = tryCheckRateDataUnavailableError(cur);
    if (!guardCheck.ok) {
      return { ok: false };
    }
    if (!isReadableErrorObject(cur)) {
      return { ok: false };
    }
    try {
      if (Object.hasOwn(cur, '__proto__')) {
        return { ok: false };
      }
    } catch {
      return { ok: false };
    }

    const nameProp = tryReadErrorProp(cur, 'name');
    const codeProp = tryReadErrorProp(cur, 'code');
    const messageProp = tryReadErrorProp(cur, 'message');
    const detailsProp = tryReadErrorProp(cur, 'details');
    const statusProp = tryReadErrorProp(cur, 'status');
    const causeProp = tryReadErrorProp(cur, 'cause');
    if (
      !nameProp.ok ||
      !codeProp.ok ||
      !messageProp.ok ||
      !detailsProp.ok ||
      !statusProp.ok ||
      !causeProp.ok
    ) {
      return { ok: false };
    }

    if (depth === 0 && statusProp.present && statusProp.value !== undefined) {
      const parsedStatus = parseErrorHttpStatus(statusProp.value);
      if (!parsedStatus.ok) {
        return { ok: false };
      }
      rootStatus = parsedStatus.status;
    }

    let normalizedCode = '';
    let hasOversizedCode = false;
    if (typeof codeProp.value === 'string') {
      if (codeProp.value.length <= MAX_ERROR_CODE_LENGTH) {
        normalizedCode = codeProp.value.trim().toUpperCase();
      } else {
        hasOversizedCode = true;
      }
    }

    const nodeHasNonTransientCode =
      hasOversizedCode ||
      (normalizedCode.length > 0 &&
        !TRANSIENT_OUTAGE_ERROR_CODES.has(normalizedCode));

    if (depth === 0) {
      hasNonTransientCode = nodeHasNonTransientCode;
    }

    const normalizedName =
      typeof nameProp.value === 'string' &&
      nameProp.value.length <= MAX_ERROR_NAME_LENGTH
        ? nameProp.value.trim()
        : '';
    const boundedMessage =
      typeof messageProp.value === 'string'
        ? messageProp.value.slice(0, MAX_ERROR_MESSAGE_LENGTH)
        : '';
    const boundedDetails =
      typeof detailsProp.value === 'string'
        ? detailsProp.value.slice(0, MAX_ERROR_MESSAGE_LENGTH)
        : '';

    if (
      depth === 0 &&
      (normalizedName.length > 0 ||
        boundedMessage.trim().length > 0 ||
        boundedDetails.trim().length > 0)
    ) {
      hasReadableSignal = true;
    }

    if (
      guardCheck.matched ||
      (normalizedName.length > 0 &&
        TRANSIENT_ERROR_NAMES.has(normalizedName)) ||
      (normalizedCode.length > 0 &&
        TRANSIENT_OUTAGE_ERROR_CODES.has(normalizedCode)) ||
      (!nodeHasNonTransientCode &&
        ((boundedMessage.length > 0 &&
          (TRANSIENT_NETWORK_MESSAGE_RE.test(boundedMessage) ||
            isUnconfiguredSupabaseMessage(boundedMessage.toLowerCase()))) ||
          (boundedDetails.length > 0 &&
            TRANSIENT_NETWORK_MESSAGE_RE.test(boundedDetails))))
    ) {
      isTransientOutage = true;
    }

    if (causeProp.present && causeProp.value !== undefined) {
      if (causeProp.value === null) {
        break;
      }
      if (typeof causeProp.value === 'function') {
        return { ok: false };
      }
      if (typeof causeProp.value === 'object') {
        if (safeIsArray(causeProp.value)) {
          return { ok: false };
        }
        cur = causeProp.value;
        depth += 1;
        continue;
      }
    }
    break;
  }

  return {
    ok: true,
    isTransientOutage,
    hasNonTransientCode,
    hasReadableSignal,
    status: rootStatus,
  };
}

function isTransientIngestUnavailable(error: unknown): boolean {
  if (error === null || typeof error !== 'object' || safeIsArray(error)) {
    return false;
  }
  const inspected = inspectIngestErrorObject(error);
  if (!inspected.ok) {
    return false;
  }
  const status = inspected.status;
  if (status !== undefined && status !== 0 && status < 500) {
    return false;
  }
  if (
    status !== undefined &&
    TRANSIENT_GATEWAY_HTTP_STATUSES.has(status) &&
    !inspected.hasNonTransientCode
  ) {
    return true;
  }
  if (status === 0) {
    return (
      inspected.isTransientOutage ||
      (!inspected.hasNonTransientCode && inspected.hasReadableSignal)
    );
  }
  return inspected.isTransientOutage;
}

function sanitizeIngestResult(raw: unknown): Record<string, unknown> | null {
  if (!isSafePlainRecord(raw)) {
    return null;
  }
  const acceptedProp = tryReadOwnProp(raw, 'accepted');
  const quarantinedProp = tryReadOwnProp(raw, 'quarantinedForWorker');
  const jobStateProp = tryReadOwnProp(raw, 'jobState');
  const jobIdProp = tryReadOwnProp(raw, 'jobId');
  const reasonProp = tryReadOwnProp(raw, 'reason');
  if (
    !acceptedProp.ok ||
    !acceptedProp.present ||
    typeof acceptedProp.value !== 'boolean' ||
    !quarantinedProp.ok ||
    !quarantinedProp.present ||
    typeof quarantinedProp.value !== 'boolean' ||
    !jobStateProp.ok ||
    !jobStateProp.present ||
    typeof jobStateProp.value !== 'string' ||
    !jobIdProp.ok ||
    !jobIdProp.present ||
    (jobIdProp.value !== null && typeof jobIdProp.value !== 'string') ||
    !reasonProp.ok ||
    !reasonProp.present ||
    typeof reasonProp.value !== 'string'
  ) {
    return null;
  }
  const cleanJobState = sanitizeLoneSurrogates(jobStateProp.value).trim();
  if (cleanJobState.length === 0) {
    return null;
  }
  return buildNullProtoIngestResult({
    accepted: acceptedProp.value,
    quarantinedForWorker: quarantinedProp.value,
    jobState: cleanJobState,
    jobId:
      jobIdProp.value === null ? null : sanitizeLoneSurrogates(jobIdProp.value),
    reason: sanitizeLoneSurrogates(reasonProp.value),
  });
}

// platform and externalItemId are optional for callers that only have the
// product URL (the contact-page form, DOS/Rate#615); they are derived from it.
const CrowdIngestSchema = z.object({
  platform: z
    .enum([
      'shopee',
      'lazada',
      'tiki',
      'tiktok',
      'cellphones',
      'tgdd',
      'fptshop',
      'hoangha',
      'didongviet',
      'phongvu',
      'dienmayxanh',
      'topzone',
      'gearvn',
      'nguyenkim',
      'shopdunk',
      'hacom',
      'clickbuy',
      'viettelstore',
      'pico',
      'mediamart',
      'memoryzone',
      'anphatpc',
    ])
    .optional(),
  externalItemId: z.string().trim().min(1).max(128).optional(),
  externalShopId: z.string().trim().max(120).nullish(),
  url: z
    .string()
    .trim()
    .url()
    .max(1024)
    .refine(
      (u) => isSafeCrowdIngestHttpUrl(u),
      'Product URL must use http:// or https:// without embedded credentials'
    ),
  title: z.string().trim().min(3).max(320),
  selectedVariant: z.string().trim().max(160).nullish(),
  price: z.number().int().positive().max(500_000_000),
  originalPrice: z.number().int().positive().max(500_000_000).nullish(),
  ratingStar: z.number().min(0).max(5).nullish(),
  ratingCount: z.number().int().min(0).max(10_000_000).nullish(),
  userConsentOptIn: z.boolean(),
});

// Per-IP sliding window, kept in this serverless instance's memory: each
// warm instance has its own buckets, so it is a best-effort brake, not a
// global per-IP limit. The global bound is the enqueue_crowd_verify_signal
// RPC cap of 120 crowd jobs per minute in total (DOS/Rate#1234).
const ingestRateLimiter = new BoundedSlidingWindowRateLimiter({
  windowMs: INGEST_RATE_LIMIT_WINDOW_SECONDS * 1000,
  maxRequests: INGEST_RATE_LIMIT_MAX_REQUESTS,
  maxBuckets: 2_000,
});

export async function OPTIONS() {
  const response = new NextResponse(
    null,
    buildNullProtoResponseInit(204, buildIngestHeaders(CORS_HEADERS, null))
  );
  try {
    const existing = response.headers.get('X-Content-Type-Options');
    if (
      typeof existing !== 'string' ||
      existing.trim().toLowerCase() !== 'nosniff'
    ) {
      response.headers.set('X-Content-Type-Options', 'nosniff');
    }
  } catch {
    // Preserve 204 preflight response if header mutation fails.
  }
  return response;
}

/**
 * POST /api/v1/rate/extension/ingest
 * Zero-Trust Crowdsourced Signal Quarantine Endpoint (Two-Speed Hybrid Architecture v2).
 * Enforces:
 * - Fail-fast bounded request URL validation (<= 8,192 chars, <= 64 query params)
 *   before charging the per-instance IP rate limiter
 * - Explicit Opt-In Consent check (`userConsentOptIn === true`)
 * - Zod schema validation, a best-effort per-instance IP rate limit and the
 *   DB-side global cap (120 crowd jobs per minute in total)
 * - Accessory / Junk Gatekeeper
 * - Platform Capability Matrix check (only queues platforms with active verification workers)
 * - 100% Quarantine: Enqueues into `rate.crawl_jobs` via narrow `enqueue_crowd_verify_signal` RPC without `service_role`; NEVER mutates canonical prices directly.
 */
export async function POST(request: NextRequest) {
  let rateLimitCheck: RateLimitCheckResult | null = null;
  let reachedUpstream = false;
  try {
    const urlValidation = safeValidateRequestUrl(request);
    if (urlValidation.kind === 'invalid_url') {
      return NextResponse.json(
        buildNullProtoErrorBody('Invalid request query', 'INVALID_QUERY'),
        buildNullProtoResponseInit(400, buildIngestHeaders(CORS_HEADERS, null))
      );
    }

    const clientIp = safeExtractClientIp(request);
    rateLimitCheck = ingestRateLimiter.check(clientIp);
    if (!rateLimitCheck.allowed) {
      // The same 429 contract as /lookup and /inspect (DOS/Rate#1377).
      return NextResponse.json(
        buildNullProtoErrorBody(
          'Rate limit exceeded. Too many crowd signals from this address; try again in a minute.',
          'RATE_LIMIT_EXCEEDED'
        ),
        buildNullProtoResponseInit(
          429,
          buildIngestRateLimitHeaders(CORS_HEADERS, rateLimitCheck)
        )
      );
    }

    const bodyRead = await readBoundedJsonBody(request);
    if (isPlainRecord(bodyRead) && safeGetOwn(bodyRead, 'tooLarge') === true) {
      return NextResponse.json(
        buildNullProtoErrorBody('Request body too large', 'PAYLOAD_TOO_LARGE'),
        buildNullProtoResponseInit(
          413,
          buildIngestHeaders(CORS_HEADERS, rateLimitCheck)
        )
      );
    }
    const rawBody = isPlainRecord(bodyRead)
      ? safeGetOwn(bodyRead, 'value')
      : undefined;
    const body: unknown = sanitizeJsonValue(rawBody);
    const parsed = CrowdIngestSchema.safeParse(body);

    if (!parsed.success) {
      return NextResponse.json(
        buildNullProtoValidationErrorBody(
          'Invalid crowd signal payload.',
          sanitizeJsonValue(parsed.error.flatten())
        ),
        buildNullProtoResponseInit(
          400,
          buildIngestHeaders(CORS_HEADERS, rateLimitCheck)
        )
      );
    }

    const payload = parsed.data;
    let platform = payload.platform;
    let externalItemId = payload.externalItemId
      ? sanitizeLoneSurrogates(payload.externalItemId)
      : undefined;
    let externalShopId =
      typeof payload.externalShopId === 'string'
        ? sanitizeLoneSurrogates(payload.externalShopId)
        : null;
    const cleanUrl = sanitizeLoneSurrogates(payload.url);
    const cleanTitle = sanitizeLoneSurrogates(payload.title);
    const cleanVariant =
      typeof payload.selectedVariant === 'string'
        ? sanitizeLoneSurrogates(payload.selectedVariant)
        : null;

    if (!platform || !externalItemId) {
      const fromUrl = parseEcommerceUrlOrQuery(cleanUrl);
      const fromUrlRecord = isPlainRecord(fromUrl) ? fromUrl : null;
      const derivedPlatform = fromUrlRecord
        ? safeGetOwn(fromUrlRecord, 'platform')
        : undefined;
      const derivedItemId = fromUrlRecord
        ? safeGetOwn(fromUrlRecord, 'platformItemId')
        : undefined;
      const derivedShopId = fromUrlRecord
        ? safeGetOwn(fromUrlRecord, 'platformShopId')
        : undefined;
      if (
        typeof derivedPlatform !== 'string' ||
        !derivedPlatform ||
        derivedPlatform === 'rate' ||
        typeof derivedItemId !== 'string' ||
        !derivedItemId ||
        (platform && platform !== derivedPlatform)
      ) {
        return NextResponse.json(
          buildNullProtoSuccessBody(
            buildNullProtoIngestResult({
              accepted: false,
              quarantinedForWorker: false,
              jobState: 'rejected_invalid_url',
              jobId: null,
              reason: 'URL sản phẩm không hợp lệ.',
            })
          ),
          buildNullProtoResponseInit(
            200,
            buildIngestHeaders(CORS_HEADERS, rateLimitCheck)
          )
        );
      }
      platform = derivedPlatform as SupportedEcommercePlatform;
      externalItemId = externalItemId ?? sanitizeLoneSurrogates(derivedItemId);
      externalShopId =
        externalShopId ??
        (typeof derivedShopId === 'string'
          ? sanitizeLoneSurrogates(derivedShopId)
          : null);
    }

    const ingestInput = Object.create(null) as Record<string, unknown>;
    setOwnProperty(ingestInput, 'platform', platform);
    setOwnProperty(ingestInput, 'externalItemId', externalItemId);
    setOwnProperty(ingestInput, 'externalShopId', externalShopId);
    setOwnProperty(ingestInput, 'url', cleanUrl);
    setOwnProperty(ingestInput, 'title', cleanTitle);
    setOwnProperty(ingestInput, 'selectedVariant', cleanVariant);
    setOwnProperty(ingestInput, 'price', normalizeZero(payload.price));
    setOwnProperty(
      ingestInput,
      'originalPrice',
      normalizeOptionalNumber(payload.originalPrice)
    );
    setOwnProperty(
      ingestInput,
      'ratingStar',
      normalizeOptionalNumber(payload.ratingStar)
    );
    setOwnProperty(
      ingestInput,
      'ratingCount',
      normalizeOptionalNumber(payload.ratingCount)
    );
    setOwnProperty(ingestInput, 'userConsentOptIn', payload.userConsentOptIn);

    reachedUpstream = true;
    const result: unknown = await ingestExtensionCrowdSignal(
      ingestInput as unknown as Parameters<typeof ingestExtensionCrowdSignal>[0]
    );
    reachedUpstream = false;

    const sanitizedResult = sanitizeIngestResult(result);
    if (sanitizedResult === null) {
      return NextResponse.json(
        buildNullProtoErrorBody('Failed to process extension crowd signal.'),
        buildNullProtoResponseInit(
          500,
          buildIngestHeaders(CORS_HEADERS, rateLimitCheck)
        )
      );
    }

    return NextResponse.json(
      buildNullProtoSuccessBody(sanitizedResult),
      buildNullProtoResponseInit(
        200,
        buildIngestHeaders(CORS_HEADERS, rateLimitCheck)
      )
    );
  } catch (error) {
    if (reachedUpstream && isTransientIngestUnavailable(error)) {
      return NextResponse.json(
        buildNullProtoErrorBody(
          'Extension ingest is temporarily unavailable.',
          'SERVICE_UNAVAILABLE'
        ),
        buildNullProtoResponseInit(
          503,
          buildIngestHeaders(CORS_HEADERS, rateLimitCheck)
        )
      );
    }
    return NextResponse.json(
      buildNullProtoErrorBody('Failed to process extension crowd signal.'),
      buildNullProtoResponseInit(
        500,
        buildIngestHeaders(CORS_HEADERS, rateLimitCheck)
      )
    );
  }
}
