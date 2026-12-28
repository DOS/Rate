import { createHmac } from 'node:crypto';
import { type NextRequest, NextResponse } from 'next/server';
import {
  normalizeAlertUnsubscribeSecret,
  verifyAlertUnsubscribeToken,
  type AlertUnsubscribeTokenPayload,
} from '@/lib/alert-unsubscribe-token';
import {
  MAX_UNSUBSCRIBE_BODY_BYTES,
  isSafeUnsubscribeWebhookUrl,
  unsubscribePostRateLimiter,
  validatePublicWebhookUrl,
} from '@/lib/alert-unsubscribe-webhook';
import {
  cancelStreamReaderBestEffort,
  cancelUnreadResponseBody,
  releaseStreamReaderLockBestEffort,
} from '@/lib/fetch-response';
import { isRateDataUnavailableError } from '@/lib/isr-guards';
import { createLogger, serializeError } from '@/lib/logger';
import {
  buildPublicPolicyRateLimitHeaders,
  buildRateLimitHeaders,
  extractClientRateLimitKey,
  payloadTooLargeResponse,
  rateLimitExceededResponse,
  type RateLimitCheckResult,
} from '@/server/rate/api-handler';
import { normalizeOpenApiServerOrigin } from '@/server/rate/openapi';
import {
  HAS_CONTROL_CHAR_RE,
  HAS_LONE_SURROGATE_RE,
  appendItem,
  isPlainRecord,
  normalizeZero,
  safeIsArray,
  safeIsError,
  setOwnProperty,
} from '@/lib/client-guards';

const log = createLogger('api.watchlist.unsubscribe');

const UNSUBSCRIBE_RATE_LIMIT_MAX_REQUESTS = 20;
const UNSUBSCRIBE_RATE_LIMIT_WINDOW_SECONDS = 60;
const UNSUBSCRIBE_RATE_LIMIT_POLICY = `${UNSUBSCRIBE_RATE_LIMIT_MAX_REQUESTS};w=${UNSUBSCRIBE_RATE_LIMIT_WINDOW_SECONDS}`;
const UNSUBSCRIBE_429_EXPOSE_HEADERS =
  'Retry-After, RateLimit-Limit, RateLimit-Remaining, RateLimit-Reset, RateLimit-Policy';

const MAX_REQUEST_URL_LENGTH = 8_192;
const MAX_QUERY_PARAMS = 64;
const MAX_PROTO_DEPTH = 32;
const MAX_ERROR_CAUSE_DEPTH = 4;
const MAX_ERROR_CODE_LENGTH = 64;
const MAX_ERROR_NAME_LENGTH = 64;
const MAX_ERROR_MESSAGE_LENGTH = 1_024;
const MAX_STATUS_STRING_LENGTH = 16;

const MAX_CONTENT_TYPE_HEADER_LENGTH = 512;
const BODY_READ_TIMEOUT_MS = 5_000;
const UPSTREAM_TIMEOUT_MS = 8_000;

const NO_STORE_HEADERS: Record<string, string> = {
  'Cache-Control': 'no-store',
  'X-Content-Type-Options': 'nosniff',
};

const UTF8_FATAL_DECODER = new TextDecoder('utf-8', { fatal: true });
const HTTP_ORIGIN_PREFIX_RE = /^https?:\/\//i;
const HTTP_HEADER_NAME_RE = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;
const DIGITS_ONLY_RE = /^\d{1,10}$/;
const PORT_DIGITS_RE = /^\d{1,5}$/;
const UNSAFE_HOST_CHARS_RE = /[\s\p{Cc}/\\@]/u;
const WHITESPACE_OR_CONTROL_RE = /[\s\p{Cc}]/u;
const MULTIPART_BOUNDARY_PRESENT_RE = /\bboundary\s*=/i;
const MULTIPART_BOUNDARY_NORMALIZE_RE = /\bboundary\s*=\s*/i;
const NEWLINE_GLOBAL_RE = /\n/g;
const RESEND_AUDIENCE_ID_RE = /^[A-Za-z0-9_-]{1,128}$/;
const VERCEL_PREVIEW_HOST_RE = /^[a-z0-9-]+(?:\.[a-z0-9-]+)*\.vercel\.app$/;
const UND_ERR_CODE_RE = /^UND_ERR_[A-Z0-9_]+$/;
const TRANSIENT_GATEWAY_HTTP_STATUSES = new Set<number>([502, 503, 504]);
const TRANSIENT_OUTAGE_ERROR_CODES = new Set<string>([
  'PGRST000',
  'PGRST001',
  'PGRST002',
  'PGRST003',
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
  'EAI_AGAIN',
  'EHOSTUNREACH',
  'ENETUNREACH',
  'EPIPE',
  'ABORT_ERR',
]);
const TRANSIENT_ERROR_NAMES = new Set<string>(['AbortError', 'TimeoutError']);
const TRANSIENT_NETWORK_MESSAGE_RE =
  /\b(?:AbortError|TimeoutError|ECONNRESET|ETIMEDOUT|ENOTFOUND|ECONNREFUSED|UND_ERR_[A-Z0-9_]+|fetch failed)\b/i;
const UPSTREAM_FETCH_TIMED_OUT = Symbol(
  'watchlist_unsubscribe_upstream_timed_out'
);
const TYPED_ARRAY_BYTE_LENGTH_GETTER = Object.getOwnPropertyDescriptor(
  Object.getPrototypeOf(Uint8Array.prototype),
  'byteLength'
)?.get;
const UNSAFE_KEYS: ReadonlySet<string> = new Set([
  '__proto__',
  'constructor',
  'prototype',
]);

type SafePropRead =
  | { readonly ok: true; readonly present: false; readonly value: undefined }
  | { readonly ok: true; readonly present: true; readonly value: unknown }
  | { readonly ok: false };

type ValidatedRequestUrl =
  | {
      readonly ok: true;
      readonly url: URL;
      readonly searchParams: URLSearchParams;
    }
  | { readonly ok: false };

interface UpstreamResponseStatus {
  readonly accepted: boolean;
  readonly status: number | null;
  readonly canRetryConflict: boolean;
}

type UpstreamFetchResult =
  | { readonly ok: true; readonly response: unknown }
  | {
      readonly ok: false;
      readonly timedOut: boolean;
      readonly error?: unknown;
    };

function isUnsafeKey(key: string): boolean {
  return UNSAFE_KEYS.has(key.toLowerCase());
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

function readSafeStringHeader(source: unknown, key: string): string | null {
  if (!isPlainRecord(source) || isUnsafeKey(key)) return null;
  try {
    if (!Object.hasOwn(source, key)) return null;
    const val = source[key];
    return typeof val === 'string' &&
      !HAS_CONTROL_CHAR_RE.test(val) &&
      !HAS_LONE_SURROGATE_RE.test(val)
      ? val
      : null;
  } catch {
    return null;
  }
}

function buildNoStoreHeaders(
  baseHeaders: Record<string, string>,
  extraHeaders?: Record<string, string>
): Record<string, string> {
  const headers = Object.create(null) as Record<string, string>;
  copySanitizedHeadersInto(headers, extraHeaders);
  copySanitizedHeadersInto(headers, baseHeaders);
  setHeaderCaseInsensitive(headers, 'Cache-Control', 'no-store');
  setHeaderCaseInsensitive(headers, 'X-Content-Type-Options', 'nosniff');
  return headers;
}

function buildOptionsHeaders(
  baseHeaders: Record<string, string>
): Record<string, string> {
  const headers = buildNoStoreHeaders(
    baseHeaders,
    buildPostRateLimitHeaders(null)
  );
  setHeaderCaseInsensitive(headers, 'Allow', 'GET, POST, OPTIONS');
  return headers;
}

function buildRedirectHeaders(
  baseHeaders: Record<string, string>,
  location: string
): Record<string, string> {
  const headers = buildNoStoreHeaders(baseHeaders);
  setHeaderCaseInsensitive(headers, 'Location', location);
  return headers;
}

function normalizeRateLimitBounds(rateLimit: RateLimitCheckResult | null): {
  readonly limit: number;
  readonly remaining: number;
  readonly resetSeconds: number;
} | null {
  if (
    rateLimit === null ||
    typeof rateLimit !== 'object' ||
    safeIsArray(rateLimit)
  ) {
    return null;
  }
  const limitProp = readSafeOwnProperty(rateLimit, 'limit');
  const remainingProp = readSafeOwnProperty(rateLimit, 'remaining');
  const resetProp = readSafeOwnProperty(rateLimit, 'resetSeconds');
  const rawLimit = limitProp.ok ? limitProp.value : undefined;
  const rawRemaining = remainingProp.ok ? remainingProp.value : undefined;
  const rawReset = resetProp.ok ? resetProp.value : undefined;

  const limit =
    typeof rawLimit === 'number' && Number.isFinite(rawLimit) && rawLimit >= 1
      ? Math.min(100_000, Math.floor(rawLimit))
      : UNSUBSCRIBE_RATE_LIMIT_MAX_REQUESTS;
  const remaining =
    typeof rawRemaining === 'number' && Number.isFinite(rawRemaining)
      ? Math.max(0, Math.min(limit, Math.floor(rawRemaining)))
      : 0;
  const resetSeconds =
    typeof rawReset === 'number' && Number.isFinite(rawReset) && rawReset >= 1
      ? Math.min(86_400, Math.ceil(rawReset))
      : UNSUBSCRIBE_RATE_LIMIT_WINDOW_SECONDS;
  return { limit, remaining, resetSeconds };
}

function buildPostRateLimitHeaders(
  rateLimit: RateLimitCheckResult | null
): Record<string, string> {
  const headers = Object.create(null) as Record<string, string>;
  const normalized = normalizeRateLimitBounds(rateLimit);
  const policyLimit = normalized
    ? normalized.limit
    : UNSUBSCRIBE_RATE_LIMIT_MAX_REQUESTS;
  const policyHeaders = buildPublicPolicyRateLimitHeaders(
    policyLimit,
    UNSUBSCRIBE_RATE_LIMIT_WINDOW_SECONDS
  );
  copySanitizedHeadersInto(headers, policyHeaders);
  if (normalized) {
    copySanitizedHeadersInto(headers, buildRateLimitHeaders(normalized));
  }
  setHeaderCaseInsensitive(
    headers,
    'RateLimit-Policy',
    readSafeStringHeader(policyHeaders, 'RateLimit-Policy') ??
      UNSUBSCRIBE_RATE_LIMIT_POLICY
  );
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

function buildNullProtoJsonBody(
  body: Record<string, unknown>
): Record<string, unknown> {
  const out = Object.create(null) as Record<string, unknown>;
  if (!isPlainRecord(body)) return out;
  let keys: string[];
  try {
    keys = Object.keys(body);
  } catch {
    return out;
  }
  for (let i = 0; i < keys.length; i += 1) {
    const key = keys[i]!;
    if (isUnsafeKey(key)) continue;
    const prop = readSafeOwnProperty(body, key);
    if (prop.ok && prop.present) {
      setOwnProperty(out, key, prop.value);
    }
  }
  return out;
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
  rawParams: URLSearchParams
):
  | { readonly ok: true; readonly params: URLSearchParams }
  | { readonly ok: false } {
  const clean = new URLSearchParams();
  let count = 0;
  let totalChars = 0;
  try {
    for (const [rawKey, rawVal] of URLSearchParams.prototype.entries.call(
      rawParams
    )) {
      count += 1;
      if (count > MAX_QUERY_PARAMS) {
        return { ok: false };
      }
      if (typeof rawKey !== 'string' || typeof rawVal !== 'string') {
        return { ok: false };
      }
      totalChars += rawKey.length + rawVal.length + 2;
      if (totalChars > MAX_REQUEST_URL_LENGTH) {
        return { ok: false };
      }
      if (
        HAS_CONTROL_CHAR_RE.test(rawKey) ||
        HAS_CONTROL_CHAR_RE.test(rawVal) ||
        HAS_LONE_SURROGATE_RE.test(rawKey) ||
        HAS_LONE_SURROGATE_RE.test(rawVal)
      ) {
        return { ok: false };
      }
      if (!rawKey || isUnsafeKey(rawKey)) continue;
      URLSearchParams.prototype.append.call(clean, rawKey, rawVal);
    }
  } catch {
    return { ok: false };
  }
  return { ok: true, params: clean };
}

function validateRequestUrl(request: unknown): ValidatedRequestUrl {
  if (
    request === undefined ||
    request === null ||
    typeof request !== 'object' ||
    safeIsArray(request)
  ) {
    return { ok: false };
  }
  let rawUrl: unknown;
  try {
    if (!hasNonObjectProtoProp(request, 'url')) {
      return { ok: false };
    }
    rawUrl = (request as { url?: unknown }).url;
  } catch {
    return { ok: false };
  }
  if (typeof rawUrl !== 'string') {
    return { ok: false };
  }
  const parsed = parseBoundedUrl(rawUrl);
  if (!parsed) {
    return { ok: false };
  }
  const copied = copyBoundedSearchParams(parsed.searchParams);
  if (!copied.ok) {
    return { ok: false };
  }
  return { ok: true, url: parsed, searchParams: copied.params };
}

function safeReadRequestHeaders(
  request: NextRequest | Request
): Pick<Headers, 'get'> | null {
  if (
    request === null ||
    request === undefined ||
    typeof request !== 'object' ||
    safeIsArray(request)
  ) {
    return null;
  }
  if (!hasNonObjectProtoProp(request, 'headers')) {
    return null;
  }
  const headers = (request as { headers?: unknown }).headers;
  if (
    headers !== null &&
    typeof headers === 'object' &&
    !safeIsArray(headers) &&
    hasNonObjectProtoProp(headers, 'get') &&
    typeof (headers as { get?: unknown }).get === 'function'
  ) {
    return headers as Pick<Headers, 'get'>;
  }
  return null;
}

function tryReadErrorProp(
  obj: unknown,
  key: string
):
  | { readonly ok: true; readonly present: boolean; readonly value: unknown }
  | { readonly ok: false } {
  const own = readSafeOwnProperty(obj, key);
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

function isTransientErrorCode(normalizedCode: string): boolean {
  return (
    TRANSIENT_OUTAGE_ERROR_CODES.has(normalizedCode) ||
    UND_ERR_CODE_RE.test(normalizedCode)
  );
}

function inspectUnsubscribeErrorObject(root: object):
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
    if (!isReadableErrorObject(cur) || safeHasOwnProto(cur)) {
      return { ok: false };
    }

    const nameProp = tryReadErrorProp(cur, 'name');
    const codeProp = tryReadErrorProp(cur, 'code');
    const messageProp = tryReadErrorProp(cur, 'message');
    const detailsProp = tryReadErrorProp(cur, 'details');
    const statusProp = tryReadErrorProp(cur, 'status');
    const statusCodeProp = tryReadErrorProp(cur, 'statusCode');
    const causeProp = tryReadErrorProp(cur, 'cause');
    if (
      !nameProp.ok ||
      !codeProp.ok ||
      !messageProp.ok ||
      !detailsProp.ok ||
      !statusProp.ok ||
      !statusCodeProp.ok ||
      !causeProp.ok
    ) {
      return { ok: false };
    }

    let nodeStatus: number | undefined;
    if (statusProp.present && statusProp.value !== undefined) {
      const parsedStatus = parseErrorHttpStatus(statusProp.value);
      if (!parsedStatus.ok) {
        return { ok: false };
      }
      nodeStatus = parsedStatus.status;
    } else if (statusCodeProp.present && statusCodeProp.value !== undefined) {
      const parsedStatusCode = parseErrorHttpStatus(statusCodeProp.value);
      if (!parsedStatusCode.ok) {
        return { ok: false };
      }
      nodeStatus = parsedStatusCode.status;
    }

    if (depth === 0) {
      rootStatus = nodeStatus;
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
      (normalizedCode.length > 0 && !isTransientErrorCode(normalizedCode));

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
      (normalizedCode.length > 0 && isTransientErrorCode(normalizedCode)) ||
      (!nodeHasNonTransientCode &&
        ((nodeStatus !== undefined &&
          TRANSIENT_GATEWAY_HTTP_STATUSES.has(nodeStatus)) ||
          (boundedMessage.length > 0 &&
            TRANSIENT_NETWORK_MESSAGE_RE.test(boundedMessage)) ||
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

function isTransientUnsubscribeUnavailable(error: unknown): boolean {
  if (error === null || typeof error !== 'object' || safeIsArray(error)) {
    return false;
  }
  const inspected = inspectUnsubscribeErrorObject(error);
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

function noop(): void {}

function safeLogError(message: string, meta?: Record<string, unknown>): void {
  try {
    log.error(message, meta);
  } catch {
    // Ignore logger failure on adversarial error objects
  }
}

function safeHasOwnProto(value: object): boolean {
  try {
    const keys = Reflect.ownKeys(value);
    for (let i = 0; i < keys.length; i += 1) {
      const key = keys[i];
      if (typeof key === 'string' && isUnsafeKey(key)) {
        return true;
      }
    }
    return false;
  } catch {
    return true;
  }
}

function isStrictPlainRecord(value: unknown): value is Record<string, unknown> {
  if (!isPlainRecord(value)) return false;
  return !safeHasOwnProto(value);
}

function safeIsResponse(value: unknown): value is Response {
  if (typeof Response !== 'function') return false;
  try {
    return value instanceof Response;
  } catch {
    return false;
  }
}

function safeIsUint8Array(value: unknown): value is Uint8Array {
  try {
    return value instanceof Uint8Array;
  } catch {
    return false;
  }
}

function readSafeOwnProperty(target: unknown, key: string): SafePropRead {
  if (
    target === null ||
    typeof target !== 'object' ||
    safeIsArray(target) ||
    isUnsafeKey(key)
  ) {
    return { ok: false };
  }
  try {
    if (!Object.hasOwn(target, key)) {
      return { ok: true, present: false, value: undefined };
    }
    const desc = Object.getOwnPropertyDescriptor(target, key);
    if (!desc) {
      return { ok: false };
    }
    if (Object.hasOwn(desc, 'value')) {
      return { ok: true, present: true, value: desc.value };
    }
    if (Object.hasOwn(desc, 'get') && typeof desc.get === 'function') {
      return { ok: true, present: true, value: desc.get.call(target) };
    }
    // Reject write-only accessors (setter without getter).
    return { ok: false };
  } catch {
    return { ok: false };
  }
}

function readOwnOrNativeProtoProp(
  target: unknown,
  key: string,
  isNativeInstance: boolean,
  nativeProto: object | undefined
): SafePropRead {
  const own = readSafeOwnProperty(target, key);
  if (!own.ok || own.present) {
    return own;
  }
  if (!isNativeInstance || !nativeProto) {
    return { ok: true, present: false, value: undefined };
  }
  try {
    const desc = Object.getOwnPropertyDescriptor(nativeProto, key);
    if (!desc) {
      return { ok: true, present: false, value: undefined };
    }
    if (Object.hasOwn(desc, 'value')) {
      return { ok: true, present: true, value: desc.value };
    }
    if (Object.hasOwn(desc, 'get') && typeof desc.get === 'function') {
      return { ok: true, present: true, value: desc.get.call(target) };
    }
    return { ok: false };
  } catch {
    return { ok: false };
  }
}

function readEnvProp(
  key: string
): { readonly ok: true; readonly value: string } | { readonly ok: false } {
  let envObj: unknown;
  try {
    envObj = typeof process !== 'undefined' ? process.env : undefined;
  } catch {
    return { ok: false };
  }
  if (
    envObj === null ||
    typeof envObj !== 'object' ||
    safeIsArray(envObj) ||
    safeHasOwnProto(envObj)
  ) {
    return { ok: false };
  }
  const prop = readSafeOwnProperty(envObj, key);
  if (!prop.ok) {
    return { ok: false };
  }
  if (!prop.present || prop.value === undefined) {
    return { ok: true, value: '' };
  }
  if (typeof prop.value !== 'string') {
    return { ok: false };
  }
  return { ok: true, value: prop.value };
}

function readEnvString(key: string): string {
  const prop = readEnvProp(key);
  return prop.ok ? prop.value : '';
}

function hasHttpHeaderControlChar(value: string): boolean {
  return HAS_CONTROL_CHAR_RE.test(value.replaceAll('\t', ' '));
}

function readOwnProperty(
  record: Record<string, unknown>,
  key: string
): unknown {
  if (!isStrictPlainRecord(record)) return undefined;
  const prop = readSafeOwnProperty(record, key);
  return prop.ok && prop.present ? prop.value : undefined;
}

function readUpstreamResponseStatus(res: unknown): UpstreamResponseStatus {
  try {
    if (
      res === null ||
      typeof res !== 'object' ||
      safeIsArray(res) ||
      safeHasOwnProto(res)
    ) {
      return { accepted: false, status: null, canRetryConflict: false };
    }
    const proto = Object.getPrototypeOf(res);
    const isNativeRes = safeIsResponse(res);
    if (!isNativeRes && proto !== Object.prototype && proto !== null) {
      return { accepted: false, status: null, canRetryConflict: false };
    }

    const responseProto =
      typeof Response === 'function' ? Response.prototype : undefined;
    const okProp = readOwnOrNativeProtoProp(
      res,
      'ok',
      isNativeRes,
      responseProto
    );
    const statusProp = readOwnOrNativeProtoProp(
      res,
      'status',
      isNativeRes,
      responseProto
    );
    if (
      !okProp.ok ||
      !okProp.present ||
      !statusProp.ok ||
      !statusProp.present
    ) {
      return { accepted: false, status: null, canRetryConflict: false };
    }

    const okVal = okProp.value;
    const statusVal = statusProp.value;
    if (typeof okVal !== 'boolean') {
      return { accepted: false, status: null, canRetryConflict: false };
    }
    if (
      typeof statusVal !== 'number' ||
      Object.is(statusVal, -0) ||
      !Number.isSafeInteger(statusVal) ||
      statusVal < 100 ||
      statusVal > 599
    ) {
      return { accepted: false, status: null, canRetryConflict: false };
    }

    const accepted =
      okVal === true &&
      statusVal >= 200 &&
      statusVal < 300 &&
      statusVal !== 205;
    const canRetryConflict =
      okVal === false && (statusVal === 409 || statusVal === 422);

    return { accepted, status: statusVal, canRetryConflict };
  } catch {
    return { accepted: false, status: null, canRetryConflict: false };
  } finally {
    cancelUnreadResponseBody(res as Response);
  }
}

async function fetchWithUpstreamTimeout(
  url: string,
  init: Omit<RequestInit, 'signal'>,
  timeoutLabel: string
): Promise<UpstreamFetchResult> {
  const controller = new AbortController();
  let timedOut = false;
  let fetchWon = false;

  let resolveTimeout!: (value: typeof UPSTREAM_FETCH_TIMED_OUT) => void;
  const timeoutPromise = new Promise<typeof UPSTREAM_FETCH_TIMED_OUT>(
    (resolve) => {
      resolveTimeout = resolve;
    }
  );

  const timeoutId = setTimeout(() => {
    timedOut = true;
    try {
      const timeoutErr = new Error(`${timeoutLabel} timed out`);
      timeoutErr.name = 'TimeoutError';
      controller.abort(timeoutErr);
    } catch {
      try {
        controller.abort();
      } catch {
        // Ignore abort errors on custom or already-aborted controllers.
      }
    }
    resolveTimeout(UPSTREAM_FETCH_TIMED_OUT);
  }, UPSTREAM_TIMEOUT_MS);

  try {
    const fetchPromise = Promise.resolve(
      fetch(url, {
        ...init,
        redirect: 'error',
        signal: controller.signal,
      })
    );
    fetchPromise.then((lateRes) => {
      if (timedOut && !fetchWon) {
        cancelUnreadResponseBody(lateRes as Response);
      }
    }, noop);

    const raced: unknown = await Promise.race([fetchPromise, timeoutPromise]);
    if (
      raced === UPSTREAM_FETCH_TIMED_OUT ||
      timedOut ||
      controller.signal.aborted
    ) {
      if (raced !== UPSTREAM_FETCH_TIMED_OUT) {
        cancelUnreadResponseBody(raced as Response);
      }
      return { ok: false, timedOut: true };
    }
    fetchWon = true;
    return { ok: true, response: raced };
  } catch (err: unknown) {
    return { ok: false, timedOut, error: err };
  } finally {
    clearTimeout(timeoutId);
  }
}

function safeHeaderGet(request: Request, name: string): string | null {
  try {
    const headers = safeReadRequestHeaders(request);
    if (!headers) return null;
    const val = headers.get(name);
    return typeof val === 'string' ? val : null;
  } catch {
    return null;
  }
}

function jsonNoStore(
  status: number,
  body: Record<string, unknown>,
  extraHeaders?: Record<string, string>
): NextResponse {
  return NextResponse.json(
    buildNullProtoJsonBody(body),
    buildNullProtoResponseInit(
      status,
      buildNoStoreHeaders(NO_STORE_HEADERS, extraHeaders)
    )
  );
}

function isLoopbackUrlHostname(hostname: string): boolean {
  return (
    hostname === 'localhost' || hostname === '127.0.0.1' || hostname === '[::1]'
  );
}

function collectTrustedPreviewHosts(): string[] {
  const out: string[] = [];
  for (const candidate of [
    readEnvString('VERCEL_URL'),
    readEnvString('VERCEL_BRANCH_URL'),
  ]) {
    if (!candidate || HAS_LONE_SURROGATE_RE.test(candidate)) {
      continue;
    }
    const cleaned = candidate.trim().toLowerCase();
    if (cleaned && VERCEL_PREVIEW_HOST_RE.test(cleaned)) {
      appendItem(out, cleaned);
    }
  }
  return out;
}

function resolveSafeRedirectOrigin(reqUrl: URL): string {
  const configuredOrigin = normalizeOpenApiServerOrigin(
    readEnvString('APP_PUBLIC_URL') || 'https://rate.vn'
  );
  try {
    if (
      isLoopbackUrlHostname(reqUrl.hostname) &&
      (reqUrl.protocol === 'http:' || reqUrl.protocol === 'https:') &&
      !reqUrl.username &&
      !reqUrl.password &&
      (reqUrl.port === '' || PORT_DIGITS_RE.test(reqUrl.port))
    ) {
      return reqUrl.origin;
    }
    const reqHostLower = reqUrl.host.toLowerCase();
    for (const previewHost of collectTrustedPreviewHosts()) {
      if (reqUrl.protocol === 'https:' && reqHostLower === previewHost) {
        return `https://${previewHost}`;
      }
    }
  } catch {
    // Fall back to configured canonical origin
  }
  return configuredOrigin;
}

function canonicalizeHostHeaderOrigin(
  protocol: string,
  rawHost: string | null | undefined
): string | null {
  if (typeof rawHost !== 'string' || HAS_LONE_SURROGATE_RE.test(rawHost)) {
    return null;
  }
  const trimmed = rawHost.trim();
  if (
    !trimmed ||
    trimmed.length > 255 ||
    UNSAFE_HOST_CHARS_RE.test(trimmed) ||
    trimmed.startsWith('.') ||
    trimmed.endsWith('.') ||
    trimmed.includes('..')
  ) {
    return null;
  }
  if (protocol !== 'http:' && protocol !== 'https:') return null;
  try {
    const parsed = new URL(`${protocol}//${trimmed}`);
    if (parsed.username || parsed.password || parsed.origin === 'null') {
      return null;
    }
    return parsed.origin;
  } catch {
    return null;
  }
}

/**
 * Verifies same-origin browser requests without trusting spoofed `X-Forwarded-Host`
 * outside Vercel, enforcing scheme matching (`http:` vs `https:`), `Sec-Fetch-Site`
 * (`same-origin` when present), and default-port normalization (`:443` / `:80`).
 */
function isTrustedSameOriginPost(request: Request, reqUrl: URL): boolean {
  const rawSecFetchSite = safeHeaderGet(request, 'sec-fetch-site');
  if (rawSecFetchSite !== null && HAS_LONE_SURROGATE_RE.test(rawSecFetchSite)) {
    return false;
  }
  const secFetchSite = rawSecFetchSite?.trim().toLowerCase() ?? '';
  if (secFetchSite !== '' && secFetchSite !== 'same-origin') {
    return false;
  }

  const rawOrigin = safeHeaderGet(request, 'origin');
  if (
    typeof rawOrigin !== 'string' ||
    !rawOrigin ||
    rawOrigin.length > 2048 ||
    HAS_LONE_SURROGATE_RE.test(rawOrigin) ||
    WHITESPACE_OR_CONTROL_RE.test(rawOrigin)
  ) {
    return false;
  }

  let parsedOrigin: URL;
  try {
    parsedOrigin = new URL(rawOrigin);
  } catch {
    return false;
  }

  if (
    (parsedOrigin.protocol !== 'http:' && parsedOrigin.protocol !== 'https:') ||
    parsedOrigin.username !== '' ||
    parsedOrigin.password !== '' ||
    parsedOrigin.origin === 'null'
  ) {
    return false;
  }

  const trustedOrigins = new Set<string>([
    normalizeOpenApiServerOrigin(
      readEnvString('APP_PUBLIC_URL') || 'https://rate.vn'
    ),
  ]);
  if (
    isLoopbackUrlHostname(reqUrl.hostname) &&
    (reqUrl.protocol === 'http:' || reqUrl.protocol === 'https:') &&
    !reqUrl.username &&
    !reqUrl.password
  ) {
    trustedOrigins.add(reqUrl.origin);
  }
  for (const previewHost of collectTrustedPreviewHosts()) {
    trustedOrigins.add(`https://${previewHost}`);
  }

  if (!trustedOrigins.has(parsedOrigin.origin)) {
    return false;
  }

  const proto = reqUrl.protocol === 'http:' ? 'http:' : 'https:';
  const forwardedHost = safeHeaderGet(request, 'x-forwarded-host')
    ?.split(',')[0]
    ?.trim();
  const forwardedOrigin = canonicalizeHostHeaderOrigin(proto, forwardedHost);
  const directOrigin = canonicalizeHostHeaderOrigin(
    proto,
    safeHeaderGet(request, 'host') ?? reqUrl.host
  );

  // Only prefer X-Forwarded-Host when set by Vercel or when it already resolves
  // to an allowlisted canonical origin (e.g. `rate.vn:443` behind an ingress proxy).
  const effectiveOrigin =
    readEnvString('VERCEL') === '1'
      ? (forwardedOrigin ?? directOrigin)
      : forwardedOrigin && trustedOrigins.has(forwardedOrigin)
        ? forwardedOrigin
        : directOrigin;

  return effectiveOrigin !== null && parsedOrigin.origin === effectiveOrigin;
}

function isCrossSiteFetchMetadata(request: Request, reqUrl: URL): boolean {
  const rawSecFetchSite = safeHeaderGet(request, 'sec-fetch-site');
  if (rawSecFetchSite !== null && HAS_LONE_SURROGATE_RE.test(rawSecFetchSite)) {
    return true;
  }
  const secFetchSite = rawSecFetchSite?.trim().toLowerCase() ?? '';
  if (secFetchSite !== '' && secFetchSite !== 'same-origin') {
    return true;
  }
  if (safeHeaderGet(request, 'origin') !== null) {
    return !isTrustedSameOriginPost(request, reqUrl);
  }
  return false;
}

function resolveLocalizedWatchlistPath(
  rawLocale: string | null | undefined
): '/watchlist' | '/vi/watchlist' | '/en/watchlist' {
  if (typeof rawLocale !== 'string' || HAS_LONE_SURROGATE_RE.test(rawLocale)) {
    return '/watchlist';
  }
  const cleaned = rawLocale.trim().toLowerCase();
  if (cleaned === 'vi') return '/vi/watchlist';
  if (cleaned === 'en') return '/en/watchlist';
  return '/watchlist';
}

async function readBoundedRawBody(
  request: Request,
  maxBytes = MAX_UNSUBSCRIBE_BODY_BYTES
): Promise<
  | { kind: 'ok'; bytes: Uint8Array }
  | { kind: 'too_large' }
  | { kind: 'malformed' }
> {
  const safeMaxBytes =
    typeof maxBytes === 'number' && Number.isFinite(maxBytes) && maxBytes > 0
      ? normalizeZero(Math.floor(maxBytes))
      : MAX_UNSUBSCRIBE_BODY_BYTES;
  const rawLength = safeHeaderGet(request, 'content-length');
  let declaredLength: number | null = null;
  if (rawLength !== null) {
    if (
      HAS_LONE_SURROGATE_RE.test(rawLength) ||
      hasHttpHeaderControlChar(rawLength)
    ) {
      return { kind: 'malformed' };
    }
    const trimmedLength = rawLength.trim();
    if (trimmedLength !== '') {
      if (!DIGITS_ONLY_RE.test(trimmedLength)) {
        return { kind: 'malformed' };
      }
      const declared = Number.parseInt(trimmedLength, 10);
      if (!Number.isSafeInteger(declared) || declared < 0) {
        return { kind: 'malformed' };
      }
      if (declared > safeMaxBytes) {
        return { kind: 'too_large' };
      }
      declaredLength = declared;
    }
  }

  let body: ReadableStream<Uint8Array> | null;
  try {
    const rawBody: unknown = request?.body;
    if (rawBody === null || rawBody === undefined) {
      body = null;
    } else if (typeof rawBody === 'object' && !safeIsArray(rawBody)) {
      body = rawBody as ReadableStream<Uint8Array>;
    } else {
      return { kind: 'malformed' };
    }
  } catch {
    return { kind: 'malformed' };
  }

  if (body === null) {
    if (declaredLength !== null && declaredLength > 0) {
      return { kind: 'malformed' };
    }
    return { kind: 'ok', bytes: new Uint8Array(0) };
  }

  let reader: ReadableStreamDefaultReader<Uint8Array>;
  let candidate: unknown = null;
  try {
    if (typeof body.getReader !== 'function') {
      return { kind: 'malformed' };
    }
    candidate = body.getReader();
    if (
      candidate === null ||
      typeof candidate !== 'object' ||
      safeIsArray(candidate) ||
      typeof (candidate as { read?: unknown }).read !== 'function'
    ) {
      cancelStreamReaderBestEffort(
        candidate as { cancel?: () => unknown } | null
      );
      releaseStreamReaderLockBestEffort(
        candidate as { releaseLock?: () => unknown } | null
      );
      return { kind: 'malformed' };
    }
    reader = candidate as ReadableStreamDefaultReader<Uint8Array>;
  } catch {
    if (candidate !== null && typeof candidate === 'object') {
      cancelStreamReaderBestEffort(
        candidate as { cancel?: () => unknown } | null
      );
      releaseStreamReaderLockBestEffort(
        candidate as { releaseLock?: () => unknown } | null
      );
    }
    return { kind: 'malformed' };
  }
  const chunks: Uint8Array[] = [];
  let size = 0;
  let timedOut = false;
  let timerId: ReturnType<typeof setTimeout> | undefined;
  const timeoutPromise = new Promise<{ done: true; value: undefined }>(
    (resolve) => {
      timerId = setTimeout(() => {
        timedOut = true;
        resolve({ done: true, value: undefined });
        cancelStreamReaderBestEffort(reader);
      }, BODY_READ_TIMEOUT_MS);
    }
  );

  try {
    for (;;) {
      const readPromise = Promise.resolve(reader.read());
      void readPromise.catch(() => {});
      const step: unknown = await Promise.race([readPromise, timeoutPromise]);
      if (timedOut) {
        return { kind: 'malformed' };
      }
      if (!isStrictPlainRecord(step)) {
        cancelStreamReaderBestEffort(reader);
        return { kind: 'malformed' };
      }
      const doneProp = readSafeOwnProperty(step, 'done');
      if (
        !doneProp.ok ||
        !doneProp.present ||
        typeof doneProp.value !== 'boolean'
      ) {
        cancelStreamReaderBestEffort(reader);
        return { kind: 'malformed' };
      }
      if (doneProp.value) break;
      const valueProp = readSafeOwnProperty(step, 'value');
      if (!valueProp.ok || !valueProp.present) {
        cancelStreamReaderBestEffort(reader);
        return { kind: 'malformed' };
      }
      const value = valueProp.value;
      if (!safeIsUint8Array(value)) {
        cancelStreamReaderBestEffort(reader);
        return { kind: 'malformed' };
      }
      const chunkLen =
        typeof TYPED_ARRAY_BYTE_LENGTH_GETTER === 'function'
          ? TYPED_ARRAY_BYTE_LENGTH_GETTER.call(value)
          : value.byteLength;
      if (!Number.isSafeInteger(chunkLen) || chunkLen < 0) {
        cancelStreamReaderBestEffort(reader);
        return { kind: 'malformed' };
      }
      size += chunkLen;
      if (size > safeMaxBytes) {
        cancelStreamReaderBestEffort(reader);
        return { kind: 'too_large' };
      }
      if (chunkLen > 0) {
        const copy = new Uint8Array(chunkLen);
        copy.set(value);
        appendItem(chunks, copy);
      }
    }
  } catch {
    if (!timedOut) {
      cancelStreamReaderBestEffort(reader);
    }
    return { kind: 'malformed' };
  } finally {
    if (timerId !== undefined) clearTimeout(timerId);
    releaseStreamReaderLockBestEffort(reader);
  }

  try {
    const combined = new Uint8Array(size);
    let offset = 0;
    for (let i = 0; i < chunks.length; i += 1) {
      const chunk = chunks[i];
      if (!chunk) continue;
      combined.set(chunk, offset);
      offset += chunk.byteLength;
    }
    if (offset !== size) {
      return { kind: 'malformed' };
    }
    return { kind: 'ok', bytes: combined };
  } catch {
    return { kind: 'malformed' };
  }
}

function hasCaseInsensitiveOneClickPair(
  entries: Iterable<[string, FormDataEntryValue | string]>
): boolean {
  let matchCount = 0;
  let matchedOneClick = false;
  try {
    for (const [key, val] of entries) {
      if (typeof key !== 'string' || HAS_LONE_SURROGATE_RE.test(key)) {
        continue;
      }
      if (key.trim().toLowerCase() === 'list-unsubscribe') {
        matchCount += 1;
        if (
          typeof val === 'string' &&
          !HAS_LONE_SURROGATE_RE.test(val) &&
          val.trim().toLowerCase() === 'one-click'
        ) {
          matchedOneClick = true;
        }
      }
    }
  } catch {
    return false;
  }
  return matchCount === 1 && matchedOneClick;
}

async function parseMultipartOneClick(
  rawContentType: string,
  bytes: Uint8Array
): Promise<boolean> {
  if (
    HAS_LONE_SURROGATE_RE.test(rawContentType) ||
    !MULTIPART_BOUNDARY_PRESENT_RE.test(rawContentType)
  ) {
    return false;
  }
  const normalizedContentType = rawContentType.replace(
    MULTIPART_BOUNDARY_NORMALIZE_RE,
    'boundary='
  );
  const tryParse = async (payload: Uint8Array): Promise<boolean> => {
    const synthetic = new Request('http://localhost/unsubscribe', {
      method: 'POST',
      headers: { 'content-type': normalizedContentType },
      body: Buffer.from(payload),
    });
    const formData = await synthetic.formData();
    return hasCaseInsensitiveOneClickPair(formData.entries());
  };

  try {
    return await tryParse(bytes);
  } catch {
    try {
      const text = UTF8_FATAL_DECODER.decode(bytes);
      if (!text.includes('\r\n') && text.includes('\n')) {
        const crlfBytes = new TextEncoder().encode(
          text.replace(NEWLINE_GLOBAL_RE, '\r\n')
        );
        return await tryParse(crlfBytes);
      }
    } catch {
      return false;
    }
    return false;
  }
}

type ExtractedPostToken =
  { ok: true; token: string } | { ok: false; response: NextResponse };

async function extractPostUnsubscribeToken(
  request: Request,
  reqUrl: URL,
  searchParams: URLSearchParams,
  postRateLimitHeaders: Record<string, string>
): Promise<ExtractedPostToken> {
  const rawContentType = safeHeaderGet(request, 'content-type') ?? '';
  if (
    rawContentType.length > MAX_CONTENT_TYPE_HEADER_LENGTH ||
    HAS_LONE_SURROGATE_RE.test(rawContentType) ||
    hasHttpHeaderControlChar(rawContentType)
  ) {
    return {
      ok: false,
      response: jsonNoStore(
        400,
        {
          ok: false,
          code: 'UNSUPPORTED_CONTENT_TYPE',
          error: 'Malformed Content-Type header',
        },
        postRateLimitHeaders
      ),
    };
  }
  const mediaType = rawContentType.split(';')[0]?.trim().toLowerCase() ?? '';
  const queryToken = searchParams.get('token')?.trim() ?? '';
  const queryTokenHasLoneSurrogate = HAS_LONE_SURROGATE_RE.test(queryToken);

  if (mediaType === 'application/json') {
    if (!isTrustedSameOriginPost(request, reqUrl)) {
      return {
        ok: false,
        response: jsonNoStore(
          403,
          {
            ok: false,
            code: 'CROSS_SITE',
            error: 'Cross-site unsubscribe request rejected',
          },
          postRateLimitHeaders
        ),
      };
    }

    const bodyRead = await readBoundedRawBody(request);
    if (bodyRead.kind === 'too_large') {
      return {
        ok: false,
        response: payloadTooLargeResponse(
          buildNoStoreHeaders(NO_STORE_HEADERS, postRateLimitHeaders)
        ),
      };
    }
    if (bodyRead.kind === 'malformed' || bodyRead.bytes.byteLength === 0) {
      return {
        ok: false,
        response: jsonNoStore(
          400,
          {
            ok: false,
            code: 'INVALID_BODY',
            error: 'Invalid JSON request body',
          },
          postRateLimitHeaders
        ),
      };
    }

    let sawForbiddenKey = false;
    let parsed: unknown;
    try {
      const jsonText = UTF8_FATAL_DECODER.decode(bodyRead.bytes);
      parsed = JSON.parse(jsonText, (key, value) => {
        if (isUnsafeKey(key)) {
          sawForbiddenKey = true;
          return undefined;
        }
        return value;
      });
    } catch {
      return {
        ok: false,
        response: jsonNoStore(
          400,
          {
            ok: false,
            code: 'INVALID_BODY',
            error: 'Invalid JSON request body',
          },
          postRateLimitHeaders
        ),
      };
    }

    if (sawForbiddenKey || !isPlainRecord(parsed)) {
      return {
        ok: false,
        response: jsonNoStore(
          400,
          {
            ok: false,
            code: 'INVALID_BODY',
            error: 'Invalid JSON request body',
          },
          postRateLimitHeaders
        ),
      };
    }

    const rawBodyToken = readOwnProperty(parsed, 'token');
    const bodyToken =
      typeof rawBodyToken === 'string' &&
      !HAS_LONE_SURROGATE_RE.test(rawBodyToken)
        ? rawBodyToken.trim()
        : '';
    if (
      !bodyToken ||
      queryTokenHasLoneSurrogate ||
      (queryToken && queryToken !== bodyToken)
    ) {
      return {
        ok: false,
        response: jsonNoStore(
          400,
          {
            ok: false,
            code: 'INVALID_TOKEN',
            error: 'Missing or mismatched unsubscribe token',
          },
          postRateLimitHeaders
        ),
      };
    }
    return { ok: true, token: bodyToken };
  }

  if (
    mediaType === 'application/x-www-form-urlencoded' ||
    mediaType === 'multipart/form-data'
  ) {
    const bodyRead = await readBoundedRawBody(request);
    if (bodyRead.kind === 'too_large') {
      return {
        ok: false,
        response: payloadTooLargeResponse(
          buildNoStoreHeaders(NO_STORE_HEADERS, postRateLimitHeaders)
        ),
      };
    }
    if (bodyRead.kind === 'malformed') {
      return {
        ok: false,
        response: jsonNoStore(
          400,
          {
            ok: false,
            code: 'INVALID_ONE_CLICK_BODY',
            error: 'Malformed form request body',
          },
          postRateLimitHeaders
        ),
      };
    }

    let hasOneClick = false;
    if (mediaType === 'application/x-www-form-urlencoded') {
      try {
        const text = UTF8_FATAL_DECODER.decode(bodyRead.bytes);
        const params = new URLSearchParams(text);
        hasOneClick = hasCaseInsensitiveOneClickPair(params.entries());
      } catch {
        hasOneClick = false;
      }
    } else {
      hasOneClick = await parseMultipartOneClick(
        rawContentType,
        bodyRead.bytes
      );
    }

    if (!hasOneClick) {
      if (isCrossSiteFetchMetadata(request, reqUrl)) {
        return {
          ok: false,
          response: jsonNoStore(
            403,
            {
              ok: false,
              code: 'CROSS_SITE',
              error:
                'Cross-site form POST without List-Unsubscribe=One-Click rejected',
            },
            postRateLimitHeaders
          ),
        };
      }
      return {
        ok: false,
        response: jsonNoStore(
          400,
          {
            ok: false,
            code: 'INVALID_ONE_CLICK_BODY',
            error: 'RFC 8058 form POST requires List-Unsubscribe=One-Click',
          },
          postRateLimitHeaders
        ),
      };
    }

    if (!queryToken || queryTokenHasLoneSurrogate) {
      return {
        ok: false,
        response: jsonNoStore(
          400,
          {
            ok: false,
            code: 'INVALID_TOKEN',
            error: 'Missing unsubscribe token query parameter',
          },
          postRateLimitHeaders
        ),
      };
    }
    return { ok: true, token: queryToken };
  }

  const rawLength = safeHeaderGet(request, 'content-length')?.trim() ?? '';
  if (DIGITS_ONLY_RE.test(rawLength)) {
    const parsedLength = Number.parseInt(rawLength, 10);
    if (
      Number.isSafeInteger(parsedLength) &&
      parsedLength > MAX_UNSUBSCRIBE_BODY_BYTES
    ) {
      return {
        ok: false,
        response: payloadTooLargeResponse(
          buildNoStoreHeaders(NO_STORE_HEADERS, postRateLimitHeaders)
        ),
      };
    }
  }
  if (isCrossSiteFetchMetadata(request, reqUrl)) {
    return {
      ok: false,
      response: jsonNoStore(
        403,
        {
          ok: false,
          code: 'CROSS_SITE',
          error: 'Cross-site unsubscribe request rejected',
        },
        postRateLimitHeaders
      ),
    };
  }
  return {
    ok: false,
    response: jsonNoStore(
      400,
      {
        ok: false,
        code: 'UNSUPPORTED_CONTENT_TYPE',
        error:
          'Expected application/json or RFC 8058 List-Unsubscribe=One-Click form body',
      },
      postRateLimitHeaders
    ),
  };
}

interface PersistenceConfig {
  resend: { apiKey: string; audienceId: string } | null;
  webhookUrl: string | null;
}

function resolvePersistenceConfig():
  { ok: true; config: PersistenceConfig } | { ok: false; error: string } {
  const resendKeyProp = readEnvProp('RESEND_API_KEY');
  const resendAudienceProp = readEnvProp('RESEND_AUDIENCE_ID');
  const webhookProp = readEnvProp('RATE_UNSUBSCRIBE_WEBHOOK_URL');
  if (!resendKeyProp.ok || !resendAudienceProp.ok || !webhookProp.ok) {
    return {
      ok: false,
      error: 'Unsubscribe persistence is misconfigured',
    };
  }

  const resendKeyRaw = resendKeyProp.value.trim();
  const resendAudienceRaw = resendAudienceProp.value.trim();
  let resend: { apiKey: string; audienceId: string } | null = null;
  if (resendAudienceRaw && !resendKeyRaw) {
    return {
      ok: false,
      error: 'Unsubscribe persistence is not configured',
    };
  }
  if (resendKeyRaw && resendAudienceRaw) {
    if (
      HAS_LONE_SURROGATE_RE.test(resendKeyRaw) ||
      HAS_LONE_SURROGATE_RE.test(resendAudienceRaw) ||
      WHITESPACE_OR_CONTROL_RE.test(resendKeyRaw) ||
      !RESEND_AUDIENCE_ID_RE.test(resendAudienceRaw)
    ) {
      return {
        ok: false,
        error: 'Unsubscribe persistence is misconfigured',
      };
    }
    resend = { apiKey: resendKeyRaw, audienceId: resendAudienceRaw };
  }

  const rawWebhook = webhookProp.value.trim();
  let webhookUrl: string | null = null;
  if (rawWebhook) {
    if (
      HAS_LONE_SURROGATE_RE.test(rawWebhook) ||
      !isSafeUnsubscribeWebhookUrl(rawWebhook)
    ) {
      return {
        ok: false,
        error: 'Unsubscribe webhook URL must be a public https:// endpoint',
      };
    }
    try {
      webhookUrl = new URL(rawWebhook).toString();
    } catch {
      return {
        ok: false,
        error: 'Unsubscribe webhook URL must be a public https:// endpoint',
      };
    }
  }

  if (!resend && !webhookUrl) {
    return {
      ok: false,
      error: 'Unsubscribe persistence is not configured',
    };
  }

  return { ok: true, config: { resend, webhookUrl } };
}

function serializeWebhookPayload(
  verified: AlertUnsubscribeTokenPayload
): string | null {
  if (!isStrictPlainRecord(verified)) {
    return null;
  }
  const webhookPayload = Object.create(null) as Record<string, unknown>;
  setOwnProperty(webhookPayload, 'event', 'price_alert.unsubscribed');
  let verifiedKeys: string[];
  try {
    verifiedKeys = Object.keys(verified);
  } catch {
    return null;
  }
  for (let i = 0; i < verifiedKeys.length; i += 1) {
    const key = verifiedKeys[i]!;
    if (isUnsafeKey(key) || key === 'event' || key === 'unsubscribedAt') {
      continue;
    }
    const prop = readSafeOwnProperty(verified, key);
    if (!prop.ok || !prop.present) {
      return null;
    }
    setOwnProperty(webhookPayload, key, prop.value);
  }
  setOwnProperty(webhookPayload, 'unsubscribedAt', new Date().toISOString());

  let payloadKeys: string[];
  try {
    payloadKeys = Object.keys(webhookPayload);
  } catch {
    return null;
  }
  for (let i = 0; i < payloadKeys.length; i += 1) {
    const key = payloadKeys[i]!;
    if (isUnsafeKey(key)) return null;
    let desc: PropertyDescriptor | undefined;
    try {
      desc = Object.getOwnPropertyDescriptor(webhookPayload, key);
    } catch {
      return null;
    }
    if (!desc || !Object.hasOwn(desc, 'value')) {
      return null;
    }
  }

  try {
    const serialized = JSON.stringify(webhookPayload);
    return typeof serialized === 'string' && serialized.length > 0
      ? serialized
      : null;
  } catch {
    return null;
  }
}

async function upsertResendUnsubscribedContact(
  apiKey: string,
  audienceId: string,
  email: string
): Promise<boolean> {
  const baseContactsUrl = `https://api.resend.com/audiences/${encodeURIComponent(audienceId)}/contacts`;
  const headers = {
    Authorization: `Bearer ${apiKey}`,
    'Content-Type': 'application/json',
  };

  const createFetch = await fetchWithUpstreamTimeout(
    baseContactsUrl,
    {
      method: 'POST',
      headers,
      body: JSON.stringify({ email, unsubscribed: true }),
      redirect: 'error',
    },
    'Resend unsubscribe POST'
  );
  if (!createFetch.ok) {
    safeLogError(
      createFetch.timedOut
        ? 'Resend unsubscribe POST timed out'
        : 'Resend unsubscribe request threw',
      createFetch.error !== undefined
        ? { error: serializeError(createFetch.error) }
        : undefined
    );
    return false;
  }

  const createOutcome = readUpstreamResponseStatus(createFetch.response);
  if (createOutcome.accepted) {
    return true;
  }

  if (createOutcome.canRetryConflict) {
    const patchFetch = await fetchWithUpstreamTimeout(
      `${baseContactsUrl}/${encodeURIComponent(email)}`,
      {
        method: 'PATCH',
        headers,
        body: JSON.stringify({ unsubscribed: true }),
        redirect: 'error',
      },
      'Resend unsubscribe PATCH'
    );
    if (!patchFetch.ok) {
      safeLogError(
        patchFetch.timedOut
          ? 'Resend unsubscribe PATCH fallback timed out'
          : 'Resend unsubscribe PATCH fallback threw',
        patchFetch.error !== undefined
          ? { error: serializeError(patchFetch.error) }
          : undefined
      );
      return false;
    }

    const patchOutcome = readUpstreamResponseStatus(patchFetch.response);
    if (patchOutcome.accepted) {
      return true;
    }
    safeLogError('Resend unsubscribe contact PATCH fallback failed', {
      status: patchOutcome.status,
    });
    return false;
  }

  safeLogError('Resend unsubscribe contact POST failed', {
    status: createOutcome.status,
  });
  return false;
}

async function persistUnsubscribeSuppression(
  verified: AlertUnsubscribeTokenPayload,
  secret: string,
  config: PersistenceConfig
): Promise<boolean> {
  let webhookBody: string | null = null;
  let webhookSigHex = '';
  if (config.webhookUrl) {
    webhookBody = serializeWebhookPayload(verified);
    if (webhookBody === null) {
      safeLogError('Unsubscribe webhook payload serialization failed');
      return false;
    }
    webhookSigHex = createHmac('sha256', secret)
      .update(webhookBody, 'utf8')
      .digest('hex');
  }

  const tasks: Promise<boolean>[] = [];

  if (config.resend) {
    appendItem(
      tasks,
      upsertResendUnsubscribedContact(
        config.resend.apiKey,
        config.resend.audienceId,
        verified.email
      )
    );
  }

  if (config.webhookUrl && webhookBody !== null) {
    const targetUrl = config.webhookUrl;
    const bodyToSend = webhookBody;
    const sigHex = webhookSigHex;
    appendItem(
      tasks,
      (async (): Promise<boolean> => {
        const hookFetch = await fetchWithUpstreamTimeout(
          targetUrl,
          {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              'X-Rate-Unsubscribe-Signature': `sha256=${sigHex}`,
            },
            body: bodyToSend,
            redirect: 'error',
          },
          'Unsubscribe webhook POST'
        );
        if (!hookFetch.ok) {
          safeLogError(
            hookFetch.timedOut
              ? 'Unsubscribe webhook request timed out'
              : 'Unsubscribe webhook request threw',
            hookFetch.error !== undefined
              ? { error: serializeError(hookFetch.error) }
              : undefined
          );
          return false;
        }
        const hookOutcome = readUpstreamResponseStatus(hookFetch.response);
        if (!hookOutcome.accepted) {
          safeLogError('Unsubscribe webhook returned non-2xx', {
            status: hookOutcome.status,
          });
          return false;
        }
        return true;
      })()
    );
  }

  const outcomes = await Promise.all(tasks);
  return outcomes.length > 0 && outcomes.every((item) => item === true);
}

export async function OPTIONS() {
  const response = new NextResponse(
    null,
    buildNullProtoResponseInit(204, buildOptionsHeaders(NO_STORE_HEADERS))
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
    // Preserve 204 preflight response if header inspection fails.
  }
  return response;
}

/**
 * GET /api/v1/rate/watchlist/unsubscribe?token=<token>
 * RFC 8058 Section 3.1 mail-scanner safe landing handler: never mutates state
 * on GET. Validates request URL bounds, token signature, and expiration, then
 * redirects (303) to the localized /watchlist confirmation banner.
 */
export async function GET(request: NextRequest) {
  try {
    const validatedUrl = validateRequestUrl(request);
    if (!validatedUrl.ok) {
      return jsonNoStore(400, {
        ok: false,
        code: 'MALFORMED_TOKEN',
        error: 'Malformed request URL',
      });
    }

    const secret = normalizeAlertUnsubscribeSecret(
      readEnvString('RATE_ALERT_UNSUBSCRIBE_SECRET')
    );
    if (!secret) {
      return jsonNoStore(503, {
        ok: false,
        code: 'UNSUBSCRIBE_BACKEND_UNCONFIGURED',
        error: 'Unsubscribe verification is not configured',
      });
    }

    const { searchParams } = validatedUrl;
    const rawToken = searchParams.get('token')?.trim() ?? '';
    if (HAS_LONE_SURROGATE_RE.test(rawToken)) {
      return jsonNoStore(400, {
        ok: false,
        code: 'MALFORMED_TOKEN',
        error: 'Malformed unsubscribe token',
      });
    }
    const verified = verifyAlertUnsubscribeToken(rawToken, secret);
    if (!verified.ok) {
      return jsonNoStore(400, {
        ok: false,
        code: verified.code,
        error: verified.error,
      });
    }

    const origin = resolveSafeRedirectOrigin(validatedUrl.url);
    const path = resolveLocalizedWatchlistPath(searchParams.get('locale'));
    const redirectUrl = new URL(path, origin);
    redirectUrl.searchParams.set('unsubscribe', rawToken);

    return new NextResponse(
      null,
      buildNullProtoResponseInit(
        303,
        buildRedirectHeaders(NO_STORE_HEADERS, redirectUrl.toString())
      )
    );
  } catch (error) {
    try {
      log.error('GET /watchlist/unsubscribe failed', {
        error: serializeError(safeIsError(error) ? error : error),
      });
    } catch {
      // Ignore logger failure on adversarial error objects
    }
    if (isTransientUnsubscribeUnavailable(error)) {
      return jsonNoStore(503, {
        ok: false,
        code: 'SERVICE_UNAVAILABLE',
        error: 'Unsubscribe service is temporarily unavailable',
      });
    }
    return jsonNoStore(500, {
      ok: false,
      code: 'INTERNAL_ERROR',
      error: 'Internal server error',
    });
  }
}

/**
 * POST /api/v1/rate/watchlist/unsubscribe
 * Executes RFC 8058 one-click email suppression (`List-Unsubscribe=One-Click`
 * form body + `?token=<token>`) or same-origin browser JSON confirmation
 * (`{ "token": "<token>" }`), failing closed when persistence is unconfigured.
 */
export async function POST(request: NextRequest) {
  let rateLimit: RateLimitCheckResult | null = null;
  try {
    // Preserve revoked-Proxy fail-closed 500 contract on POST while still
    // rejecting non-string and throwing request.url values with 400.
    if (request !== null && typeof request === 'object') {
      Object.getPrototypeOf(request);
    }

    const validatedUrl = validateRequestUrl(request);
    if (!validatedUrl.ok) {
      return jsonNoStore(
        400,
        {
          ok: false,
          code: 'MALFORMED_TOKEN',
          error: 'Malformed request URL',
        },
        buildPostRateLimitHeaders(null)
      );
    }

    const clientKey = extractClientRateLimitKey(
      safeReadRequestHeaders(request)
    );
    rateLimit = unsubscribePostRateLimiter.check(clientKey);
    if (!rateLimit.allowed) {
      const normalized = normalizeRateLimitBounds(rateLimit);
      const safeLimit = normalized
        ? normalized.limit
        : UNSUBSCRIBE_RATE_LIMIT_MAX_REQUESTS;
      const safeResetSeconds = normalized
        ? normalized.resetSeconds
        : UNSUBSCRIBE_RATE_LIMIT_WINDOW_SECONDS;
      const rateLimitRes = rateLimitExceededResponse(
        'Rate limit exceeded. Maximum 20 unsubscribe requests per minute.',
        buildNoStoreHeaders(NO_STORE_HEADERS),
        safeResetSeconds,
        {
          limit: safeLimit,
          resetSeconds: safeResetSeconds,
        }
      );
      const policyHeaders = buildPublicPolicyRateLimitHeaders(
        safeLimit,
        UNSUBSCRIBE_RATE_LIMIT_WINDOW_SECONDS
      );
      const policyValue =
        readSafeStringHeader(policyHeaders, 'RateLimit-Policy') ??
        UNSUBSCRIBE_RATE_LIMIT_POLICY;
      rateLimitRes.headers.set('RateLimit-Policy', policyValue);
      rateLimitRes.headers.set('Cache-Control', 'no-store');
      rateLimitRes.headers.set('X-Content-Type-Options', 'nosniff');
      rateLimitRes.headers.set(
        'Access-Control-Expose-Headers',
        UNSUBSCRIBE_429_EXPOSE_HEADERS
      );
      return rateLimitRes;
    }

    const postRateLimitHeaders = buildPostRateLimitHeaders(rateLimit);

    const secret = normalizeAlertUnsubscribeSecret(
      readEnvString('RATE_ALERT_UNSUBSCRIBE_SECRET')
    );
    if (!secret) {
      return jsonNoStore(
        503,
        {
          ok: false,
          code: 'UNSUBSCRIBE_BACKEND_UNCONFIGURED',
          error: 'Unsubscribe verification is not configured',
        },
        postRateLimitHeaders
      );
    }

    const extracted = await extractPostUnsubscribeToken(
      request,
      validatedUrl.url,
      validatedUrl.searchParams,
      postRateLimitHeaders
    );
    if (!extracted.ok) {
      return extracted.response;
    }

    const verified = verifyAlertUnsubscribeToken(extracted.token, secret);
    if (!verified.ok) {
      return jsonNoStore(
        400,
        {
          ok: false,
          code: verified.code,
          error: verified.error,
        },
        postRateLimitHeaders
      );
    }

    const persistence = resolvePersistenceConfig();
    if (!persistence.ok) {
      return jsonNoStore(
        503,
        {
          ok: false,
          code: 'UNSUBSCRIBE_BACKEND_UNCONFIGURED',
          error: persistence.error,
        },
        postRateLimitHeaders
      );
    }

    if (persistence.config.webhookUrl) {
      const dnsValidated = await validatePublicWebhookUrl(
        persistence.config.webhookUrl
      );
      if (!dnsValidated.ok) {
        safeLogError('Unsubscribe webhook failed pre-flight DNS/IP check', {
          reason: dnsValidated.reason,
        });
        if (dnsValidated.reason === 'dns_error') {
          return jsonNoStore(
            502,
            {
              ok: false,
              code: 'PERSIST_FAILED',
              error: 'Could not persist unsubscribe preference',
            },
            postRateLimitHeaders
          );
        }
        return jsonNoStore(
          503,
          {
            ok: false,
            code: 'UNSUBSCRIBE_BACKEND_UNCONFIGURED',
            error: dnsValidated.error,
          },
          postRateLimitHeaders
        );
      }
      persistence.config.webhookUrl = dnsValidated.url;
    }

    const persisted = await persistUnsubscribeSuppression(
      verified.payload,
      secret,
      persistence.config
    );
    if (!persisted) {
      return jsonNoStore(
        502,
        {
          ok: false,
          code: 'PERSIST_FAILED',
          error: 'Could not persist unsubscribe preference',
        },
        postRateLimitHeaders
      );
    }

    return jsonNoStore(
      200,
      {
        ok: true,
        unsubscribed: true,
      },
      postRateLimitHeaders
    );
  } catch (error) {
    try {
      log.error('POST /watchlist/unsubscribe failed', {
        error: serializeError(safeIsError(error) ? error : error),
      });
    } catch {
      // Ignore logger failure on adversarial error objects
    }
    const catchRateLimitHeaders = buildPostRateLimitHeaders(rateLimit);
    if (isTransientUnsubscribeUnavailable(error)) {
      return jsonNoStore(
        503,
        {
          ok: false,
          code: 'SERVICE_UNAVAILABLE',
          error: 'Unsubscribe service is temporarily unavailable',
        },
        catchRateLimitHeaders
      );
    }
    return jsonNoStore(
      500,
      {
        ok: false,
        code: 'INTERNAL_ERROR',
        error: 'Internal server error',
      },
      catchRateLimitHeaders
    );
  }
}
