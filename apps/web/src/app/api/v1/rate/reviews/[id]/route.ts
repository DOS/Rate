import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';
import { hasRatingCriteria } from '@repo/shared-data/rules';
import { createLogger, serializeError } from '@/lib/logger';
import { isRateDataUnavailableError } from '@/lib/isr-guards';
import { REVIEW_FORM_VERSION } from '@/lib/review-form-v2';
import { getCachedPublishedMasterProductCategory } from '@/server/rate';
import {
  BoundedSlidingWindowRateLimiter,
  buildPublicPolicyRateLimitHeaders,
  buildRateLimitHeaders,
  jsonApiError,
  payloadTooLargeResponse,
  rateLimitExceededResponse,
  readBoundedJsonBody,
  type RateLimitCheckResult,
} from '@/server/rate/api-handler';
import {
  authenticateRateRequest,
  isMissingRpcError,
  mapRpcRejection,
  type RpcRejection,
} from '@/server/rate/request-auth';
import { revalidateSubmittedReview } from '@/server/rate/review-revalidation';
import { autoModerateCommunityReview } from '@/server/rate/community-review-moderation';
import {
  REVIEW_RPC_REJECTIONS,
  V2Lines,
  buildEditCommunityReviewRpcArgs,
  buildReviewItemFromMutationRecord,
  buildReviewV2Submission,
  executePostgrestRpcEnvelope,
  oneLine,
  reviewV2FieldFromRpcDetail,
  sanitizeLegacyCriteria,
  stripControls,
  type EditCommunityReviewInput,
} from '@/server/rate/review-v2';
import {
  ARRAY_INDEX_RE,
  HAS_CONTROL_CHAR_RE,
  HAS_LONE_SURROGATE_RE,
  UNSAFE_OBJECT_KEYS,
  appendItem,
  isPlainRecord,
  normalizeZero,
  safeIsArray,
  safeIsError,
  sanitizeLoneSurrogates,
  setOwnProperty,
} from '@/lib/client-guards';

const log = createLogger('api.reviews.item');

const REVIEW_MUTATION_RATE_LIMIT_MAX_REQUESTS = 15;
const REVIEW_MUTATION_RATE_LIMIT_WINDOW_SECONDS = 60;
const REVIEW_MUTATION_RATE_LIMIT_POLICY = `${REVIEW_MUTATION_RATE_LIMIT_MAX_REQUESTS};w=${REVIEW_MUTATION_RATE_LIMIT_WINDOW_SECONDS}`;
const REVIEW_ITEM_CORS_EXPOSE_HEADERS =
  'Retry-After, RateLimit-Limit, RateLimit-Remaining, RateLimit-Reset, RateLimit-Policy';

const UUID_REGEX =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const HTTP_ORIGIN_PREFIX_RE = /^https?:\/\//i;
const HTTP_HEADER_NAME_RE = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;
const CONTROL_CHARS_GLOBAL_RE = /\p{Cc}+/gu;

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
  'ABORT_ERR',
  'UND_ERR_CONNECT_TIMEOUT',
  'UND_ERR_HEADERS_TIMEOUT',
  'UND_ERR_BODY_TIMEOUT',
  'UND_ERR_SOCKET',
]);

const TRANSIENT_ERROR_NAMES = new Set<string>(['AbortError', 'TimeoutError']);

const TRANSIENT_NETWORK_MESSAGE_RE =
  /\b(?:AbortError|ECONNRESET|ETIMEDOUT|ENOTFOUND|ECONNREFUSED|fetch failed)\b/i;

type SafeOwnPropRead =
  | { readonly ok: true; readonly present: boolean; readonly value: unknown }
  | { readonly ok: false };

function isUnsafeKey(key: string): boolean {
  if (UNSAFE_OBJECT_KEYS.has(key.toLowerCase())) {
    return true;
  }
  const cleaned = sanitizeLoneSurrogates(key);
  return cleaned !== key && UNSAFE_OBJECT_KEYS.has(cleaned.toLowerCase());
}

function hasUnsafeOwnStringKey(value: object): boolean {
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

function safeReadOwnProp(obj: object, key: string): SafeOwnPropRead {
  if (isUnsafeKey(key)) {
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

function safeIsAccessiblePlainRecord(
  value: unknown
): value is Record<string, unknown> {
  if (!isPlainRecord(value)) {
    return false;
  }
  return !hasUnsafeOwnStringKey(value);
}

function safeHasOwn(obj: Record<string, unknown>, key: string): boolean {
  if (isUnsafeKey(key)) return false;
  try {
    return Object.hasOwn(obj, key);
  } catch {
    return false;
  }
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
          entry = value[idx];
        } catch {
          continue;
        }
        appendItem(out, sanitizeJsonValue(entry, depth + 1, seen));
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
      const out: Record<string, unknown> = {};
      const limit = Math.min(keys.length, MAX_BODY_KEYS);
      for (let i = 0; i < limit; i += 1) {
        const key = keys[i];
        if (key === undefined) continue;
        const cleanKey = sanitizeLoneSurrogates(key);
        if (!cleanKey || isUnsafeKey(cleanKey)) continue;
        let prop: unknown;
        try {
          prop = value[key];
        } catch {
          continue;
        }
        if (prop === undefined) continue;
        setOwnProperty(out, cleanKey, sanitizeJsonValue(prop, depth + 1, seen));
      }
      return out;
    } finally {
      seen.delete(value);
    }
  }

  return undefined;
}

function safeErrorField(err: unknown, key: string): string | undefined {
  if (err === null || typeof err !== 'object') return undefined;
  try {
    if (!Object.hasOwn(err, key)) return undefined;
    const val = (err as Record<string, unknown>)[key];
    return typeof val === 'string' ? sanitizeLoneSurrogates(val) : undefined;
  } catch {
    return undefined;
  }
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

function buildNullProtoResponseInit(
  status: number,
  headers: Record<string, string>
): ResponseInit {
  const init = Object.create(null) as Record<string, unknown>;
  setOwnProperty(init, 'status', status);
  setOwnProperty(init, 'headers', headers);
  return init as ResponseInit;
}

function buildReviewItemHeaders(
  base: Record<string, string>,
  rateLimitCheck: RateLimitCheckResult | null
): Record<string, string> {
  const headers = Object.create(null) as Record<string, string>;
  copySanitizedHeadersInto(headers, base);
  const policyHeaders = buildPublicPolicyRateLimitHeaders(
    rateLimitCheck
      ? rateLimitCheck.limit
      : REVIEW_MUTATION_RATE_LIMIT_MAX_REQUESTS,
    REVIEW_MUTATION_RATE_LIMIT_WINDOW_SECONDS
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
      : REVIEW_MUTATION_RATE_LIMIT_POLICY
  );
  setHeaderCaseInsensitive(
    headers,
    'Access-Control-Expose-Headers',
    REVIEW_ITEM_CORS_EXPOSE_HEADERS
  );
  setHeaderCaseInsensitive(headers, 'Cache-Control', 'private, no-store');
  setHeaderCaseInsensitive(headers, 'X-Content-Type-Options', 'nosniff');
  return headers;
}

function withReviewItem429Headers(
  response: NextResponse,
  limit: number = REVIEW_MUTATION_RATE_LIMIT_MAX_REQUESTS,
  windowSeconds: number = REVIEW_MUTATION_RATE_LIMIT_WINDOW_SECONDS
): NextResponse {
  const safeLimit =
    typeof limit === 'number' && Number.isFinite(limit) && limit >= 1
      ? Math.min(100_000, Math.floor(limit))
      : REVIEW_MUTATION_RATE_LIMIT_MAX_REQUESTS;
  const safeWindowSeconds =
    typeof windowSeconds === 'number' &&
    Number.isFinite(windowSeconds) &&
    windowSeconds >= 1
      ? Math.min(86_400, Math.floor(windowSeconds))
      : REVIEW_MUTATION_RATE_LIMIT_WINDOW_SECONDS;
  const policyHeaders = buildPublicPolicyRateLimitHeaders(
    safeLimit,
    safeWindowSeconds
  );
  const policyValue =
    Object.hasOwn(policyHeaders, 'RateLimit-Policy') &&
    typeof policyHeaders['RateLimit-Policy'] === 'string'
      ? policyHeaders['RateLimit-Policy']
      : `${safeLimit};w=${safeWindowSeconds}`;
  try {
    response.headers.set('RateLimit-Policy', policyValue);
    response.headers.set(
      'Access-Control-Expose-Headers',
      REVIEW_ITEM_CORS_EXPOSE_HEADERS
    );
    response.headers.set('Cache-Control', 'private, no-store');
    response.headers.set('X-Content-Type-Options', 'nosniff');
  } catch {
    // Preserve 429 response if header mutation fails.
  }
  return response;
}

function withReviewItemUpstream429Headers(
  response: NextResponse
): NextResponse {
  try {
    response.headers.set('Cache-Control', 'private, no-store');
    response.headers.set('X-Content-Type-Options', 'nosniff');
  } catch {
    // Preserve 429 response if header mutation fails.
  }
  return response;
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

function hasValidBoundedSearchParams(rawParams: unknown): boolean {
  if (
    rawParams === null ||
    typeof rawParams !== 'object' ||
    safeIsArray(rawParams)
  ) {
    return false;
  }
  let entriesFn: unknown;
  try {
    if (!hasNonObjectProtoProp(rawParams, 'entries')) {
      return false;
    }
    entriesFn = (rawParams as { entries?: unknown }).entries;
  } catch {
    return false;
  }
  if (typeof entriesFn !== 'function') {
    return false;
  }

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
      return false;
    }
    for (const entry of iterator) {
      count += 1;
      if (count > MAX_QUERY_PARAMS) {
        return false;
      }
      if (
        !safeIsArray(entry) ||
        entry.length < 2 ||
        !Object.hasOwn(entry, 0) ||
        !Object.hasOwn(entry, 1)
      ) {
        return false;
      }
      const rawKey = entry[0];
      const rawVal = entry[1];
      if (typeof rawKey !== 'string' || typeof rawVal !== 'string') {
        return false;
      }
      totalChars += rawKey.length + rawVal.length + 2;
      if (totalChars > MAX_REQUEST_URL_LENGTH) {
        return false;
      }
      if (
        HAS_CONTROL_CHAR_RE.test(rawKey) ||
        HAS_CONTROL_CHAR_RE.test(rawVal) ||
        HAS_LONE_SURROGATE_RE.test(rawKey) ||
        HAS_LONE_SURROGATE_RE.test(rawVal)
      ) {
        return false;
      }
    }
  } catch {
    return false;
  }
  return true;
}

function validateRequestUrl(request: unknown): boolean {
  if (
    request === undefined ||
    request === null ||
    typeof request !== 'object' ||
    safeIsArray(request)
  ) {
    return false;
  }

  let rawUrl: unknown;
  try {
    if (!hasNonObjectProtoProp(request, 'url')) {
      return false;
    }
    rawUrl = (request as { url?: unknown }).url;
  } catch {
    return false;
  }
  if (typeof rawUrl !== 'string') {
    return false;
  }
  const parsed = parseBoundedUrl(rawUrl);
  if (!parsed || !hasValidBoundedSearchParams(parsed.searchParams)) {
    return false;
  }

  try {
    if (hasNonObjectProtoProp(request, 'nextUrl')) {
      const nextUrl = (request as { nextUrl?: unknown }).nextUrl;
      if (nextUrl !== undefined) {
        if (
          nextUrl === null ||
          typeof nextUrl !== 'object' ||
          safeIsArray(nextUrl)
        ) {
          return false;
        }
        Object.getPrototypeOf(nextUrl);
        if (hasNonObjectProtoProp(nextUrl, 'href')) {
          const href = (nextUrl as { href?: unknown }).href;
          if (href !== undefined) {
            if (typeof href !== 'string') {
              return false;
            }
            if (href !== rawUrl) {
              const parsedHref = parseBoundedUrl(href);
              if (
                !parsedHref ||
                !hasValidBoundedSearchParams(parsedHref.searchParams)
              ) {
                return false;
              }
            }
          }
        }
        if (hasNonObjectProtoProp(nextUrl, 'searchParams')) {
          const rawSp = (nextUrl as { searchParams?: unknown }).searchParams;
          if (rawSp !== undefined && !hasValidBoundedSearchParams(rawSp)) {
            return false;
          }
        }
      }
    }
  } catch {
    return false;
  }

  return true;
}

function tryReadErrorProp(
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
    if (Object.hasOwn(obj, key)) {
      return {
        ok: true,
        present: true,
        value: (obj as Record<string, unknown>)[key],
      };
    }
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

function inspectReviewMutationErrorObject(root: object):
  | {
      readonly ok: true;
      readonly isTransientOutage: boolean;
      readonly status: number | undefined;
    }
  | { readonly ok: false } {
  const visited = new Set<object>();
  let cur: object | null = root;
  let depth = 0;
  let isTransientOutage = false;
  let hasNonTransientCode = false;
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
    if (hasUnsafeOwnStringKey(cur)) {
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

    let nodeStatus: number | undefined;
    if (statusProp.present && statusProp.value !== undefined) {
      const parsedStatus = parseErrorHttpStatus(statusProp.value);
      if (!parsedStatus.ok) {
        return { ok: false };
      }
      nodeStatus = parsedStatus.status;
      if (depth === 0) {
        rootStatus = nodeStatus;
      }
    }

    const nodeHasNonTransientStatus =
      nodeStatus !== undefined && nodeStatus !== 0 && nodeStatus < 500;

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

    const nodeHasReadableSignal =
      normalizedName.length > 0 ||
      boundedMessage.trim().length > 0 ||
      boundedDetails.trim().length > 0;

    if (
      !nodeHasNonTransientStatus &&
      (guardCheck.matched ||
        (normalizedName.length > 0 &&
          TRANSIENT_ERROR_NAMES.has(normalizedName)) ||
        (normalizedCode.length > 0 &&
          TRANSIENT_OUTAGE_ERROR_CODES.has(normalizedCode)) ||
        (!nodeHasNonTransientCode &&
          !hasNonTransientCode &&
          ((nodeStatus !== undefined &&
            TRANSIENT_GATEWAY_HTTP_STATUSES.has(nodeStatus)) ||
            (nodeStatus === 0 && nodeHasReadableSignal))) ||
        (!nodeHasNonTransientCode &&
          ((boundedMessage.length > 0 &&
            (TRANSIENT_NETWORK_MESSAGE_RE.test(boundedMessage) ||
              isUnconfiguredSupabaseMessage(boundedMessage.toLowerCase()))) ||
            (boundedDetails.length > 0 &&
              TRANSIENT_NETWORK_MESSAGE_RE.test(boundedDetails)))))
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
    status: rootStatus,
  };
}

function isTransientReviewMutationUnavailable(error: unknown): boolean {
  if (error === null || typeof error !== 'object' || safeIsArray(error)) {
    return false;
  }
  const inspected = inspectReviewMutationErrorObject(error);
  if (!inspected.ok) {
    return false;
  }
  const status = inspected.status;
  if (status !== undefined && status !== 0 && status < 500) {
    return false;
  }
  return inspected.isTransientOutage;
}

async function resolveRouteIdParam(
  paramsPromise: Promise<{ id: string }> | undefined | null
): Promise<string | null> {
  if (!paramsPromise) return null;
  let resolved: unknown;
  try {
    resolved = await paramsPromise;
  } catch {
    return null;
  }
  if (!safeIsAccessiblePlainRecord(resolved)) return null;
  return parseUuidParam(safeGetOwn(resolved, 'id'));
}

const REVIEW_ITEM_CORS_HEADERS: Record<string, string> = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'PATCH, DELETE, OPTIONS',
  'Access-Control-Allow-Headers':
    'Content-Type, Authorization, X-Rate-Extension-Version',
  'Access-Control-Expose-Headers': REVIEW_ITEM_CORS_EXPOSE_HEADERS,
  ...buildPublicPolicyRateLimitHeaders(
    REVIEW_MUTATION_RATE_LIMIT_MAX_REQUESTS,
    REVIEW_MUTATION_RATE_LIMIT_WINDOW_SECONDS
  ),
  'Cache-Control': 'private, no-store',
  'X-Content-Type-Options': 'nosniff',
};

function reviewEditServiceUnavailableResponse(
  rateLimitCheck: RateLimitCheckResult | null
): NextResponse {
  return NextResponse.json(
    {
      ok: false,
      error:
        'Dịch vụ chỉnh sửa đánh giá tạm thời không khả dụng, vui lòng thử lại sau.',
      code: 'SERVICE_UNAVAILABLE',
    },
    buildNullProtoResponseInit(
      503,
      buildReviewItemHeaders(REVIEW_ITEM_CORS_HEADERS, rateLimitCheck)
    )
  );
}

function reviewDeleteServiceUnavailableResponse(
  rateLimitCheck: RateLimitCheckResult | null
): NextResponse {
  return NextResponse.json(
    {
      ok: false,
      error:
        'Dịch vụ xóa đánh giá tạm thời không khả dụng, vui lòng thử lại sau.',
      code: 'SERVICE_UNAVAILABLE',
    },
    buildNullProtoResponseInit(
      503,
      buildReviewItemHeaders(REVIEW_ITEM_CORS_HEADERS, rateLimitCheck)
    )
  );
}

const reviewMutationLimiter = new BoundedSlidingWindowRateLimiter({
  windowMs: REVIEW_MUTATION_RATE_LIMIT_WINDOW_SECONDS * 1000,
  maxRequests: REVIEW_MUTATION_RATE_LIMIT_MAX_REQUESTS,
  maxBuckets: 5_000,
});

const MUTATION_RPC_REJECTIONS: Record<string, RpcRejection> = {
  ...REVIEW_RPC_REJECTIONS,
  P0002: {
    status: 404,
    code: 'NOT_FOUND',
    error: 'Không tìm thấy đánh giá.',
  },
  '42501': {
    status: 403,
    code: 'FORBIDDEN',
    error: 'Bạn không có quyền chỉnh sửa hoặc xóa đánh giá này.',
  },
};

const PatchReviewV2Schema = z.object({
  masterProductId: z
    .string()
    .trim()
    .uuid('Mã sản phẩm chuẩn hóa (masterProductId) không hợp lệ.')
    .optional(),
  formVersion: z.literal(REVIEW_FORM_VERSION).optional(),
  variation: z.string().max(200).nullable().optional(),
  comment: z
    .string()
    .transform((s) => sanitizeLoneSurrogates(stripControls(s)))
    .pipe(z.string().max(3000, 'Nội dung đánh giá dài tối đa 3.000 ký tự.'))
    .nullable()
    .optional(),
  criteriaRatings: z
    .record(z.string().max(40), z.number().finite().nullable())
    .refine((r) => isPlainRecord(r) && safeOwnRecordKeys(r).length <= 32),
  verdict: z
    .string()
    .max(1200)
    .transform((s) => sanitizeLoneSurrogates(oneLine(s))),
  pros: V2Lines,
  cons: V2Lines,
  criterionPoints: z
    .record(
      z.string().max(40),
      z.object({ pros: V2Lines.optional(), cons: V2Lines.optional() })
    )
    .refine((r) => isPlainRecord(r) && safeOwnRecordKeys(r).length <= 32)
    .nullable()
    .optional(),
});

const PatchReviewV1Schema = z.object({
  masterProductId: z
    .string()
    .trim()
    .uuid('Mã sản phẩm chuẩn hóa (masterProductId) không hợp lệ.')
    .optional(),
  ratingStar: z.coerce.number().int().min(1).max(5),
  comment: z
    .string()
    .transform((s) => sanitizeLoneSurrogates(stripControls(s)))
    .pipe(
      z.string().max(3000, 'Nội dung đánh giá có độ dài tối đa 3.000 ký tự.')
    )
    .nullable()
    .optional(),
  variation: z.string().max(200).nullable().optional(),
  criteriaRatings: z
    .record(z.string().max(40), z.unknown())
    .refine((r) => isPlainRecord(r) && safeOwnRecordKeys(r).length <= 32)
    .optional(),
});

function parseUuidParam(rawId: unknown): string | null {
  const cleaned =
    typeof rawId === 'string'
      ? sanitizeLoneSurrogates(rawId)
          .replace(CONTROL_CHARS_GLOBAL_RE, '')
          .trim()
          .toLowerCase()
      : '';
  return cleaned && UUID_REGEX.test(cleaned) ? cleaned : null;
}

function isV2EditPayload(rawBody: unknown): boolean {
  if (!isPlainRecord(rawBody)) {
    return false;
  }
  return (
    safeGetOwn(rawBody, 'formVersion') === REVIEW_FORM_VERSION ||
    safeHasOwn(rawBody, 'verdict') ||
    safeHasOwn(rawBody, 'pros') ||
    safeHasOwn(rawBody, 'cons') ||
    safeHasOwn(rawBody, 'criterionPoints')
  );
}

export async function OPTIONS() {
  const response = new NextResponse(
    null,
    buildNullProtoResponseInit(
      204,
      buildReviewItemHeaders(REVIEW_ITEM_CORS_HEADERS, null)
    )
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
 * PATCH /api/v1/rate/reviews/[id]
 * Updates the caller's own community review via `rate.edit_community_review`.
 * Preserves SQL NULL (omit) vs '' / {} (clear) semantics.
 */
export async function PATCH(
  request: NextRequest,
  context: { params: Promise<{ id: string }> }
) {
  let rateLimit: RateLimitCheckResult | null = null;
  let reachedUpstream = false;
  try {
    if (!validateRequestUrl(request)) {
      return NextResponse.json(
        {
          ok: false,
          error: 'Invalid request URL.',
          code: 'INVALID_REQUEST_URL',
        },
        buildNullProtoResponseInit(
          400,
          buildReviewItemHeaders(REVIEW_ITEM_CORS_HEADERS, null)
        )
      );
    }

    const reviewId = await resolveRouteIdParam(context?.params);
    if (!reviewId) {
      return NextResponse.json(
        {
          ok: false,
          error: 'Mã đánh giá không hợp lệ.',
          code: 'INVALID_REVIEW_ID',
        },
        buildNullProtoResponseInit(
          400,
          buildReviewItemHeaders(REVIEW_ITEM_CORS_HEADERS, null)
        )
      );
    }

    const bodyRead = await readBoundedJsonBody(request);
    if (bodyRead.tooLarge) {
      return payloadTooLargeResponse(REVIEW_ITEM_CORS_HEADERS);
    }
    const rawBody = sanitizeJsonValue(bodyRead.value);
    if (!isPlainRecord(rawBody)) {
      return NextResponse.json(
        {
          ok: false,
          error: 'Dữ liệu chỉnh sửa đánh giá không hợp lệ.',
          code: 'INVALID_BODY',
        },
        buildNullProtoResponseInit(
          400,
          buildReviewItemHeaders(REVIEW_ITEM_CORS_HEADERS, null)
        )
      );
    }

    reachedUpstream = true;
    const auth = await authenticateRateRequest(
      request,
      'edit a review',
      REVIEW_ITEM_CORS_HEADERS
    );
    reachedUpstream = false;
    if (!auth.ok) return auth.response;

    rateLimit = reviewMutationLimiter.check(auth.userId);
    if (!rateLimit.allowed) {
      return withReviewItem429Headers(
        rateLimitExceededResponse(
          'Bạn thao tác quá nhanh, vui lòng thử lại sau ít phút.',
          REVIEW_ITEM_CORS_HEADERS,
          rateLimit.resetSeconds,
          {
            limit: rateLimit.limit,
            resetSeconds: rateLimit.resetSeconds,
            windowSeconds: REVIEW_MUTATION_RATE_LIMIT_WINDOW_SECONDS,
          }
        ),
        rateLimit.limit,
        REVIEW_MUTATION_RATE_LIMIT_WINDOW_SECONDS
      );
    }

    let editInput: EditCommunityReviewInput;
    let v2Context: {
      pros: readonly string[];
      cons: readonly string[];
      hasExplicitCriterionPoints: boolean;
      criterionPoints?: Partial<
        Record<string, { pros?: string[]; cons?: string[] }>
      >;
    } | null = null;
    let legacyCriteria: Record<string, number> = {};
    const isV2Payload = isV2EditPayload(rawBody);

    if (isV2Payload) {
      const parsed = PatchReviewV2Schema.safeParse(rawBody);
      if (!parsed.success) {
        return NextResponse.json(
          {
            ok: false,
            error:
              parsed.error.issues[0]?.message ||
              'Dữ liệu chỉnh sửa đánh giá không hợp lệ.',
            code: 'INVALID_BODY',
          },
          buildNullProtoResponseInit(
            400,
            buildReviewItemHeaders(REVIEW_ITEM_CORS_HEADERS, rateLimit)
          )
        );
      }
      const body = parsed.data;
      const hasCriterionPoints =
        body.criterionPoints != null &&
        isPlainRecord(body.criterionPoints) &&
        safeOwnRecordKeys(body.criterionPoints).length > 0;
      if (body.masterProductId) {
        let published: boolean;
        let categorySlug: string | null;
        try {
          const categoryLookup = await getCachedPublishedMasterProductCategory(
            body.masterProductId
          );
          if (!safeIsAccessiblePlainRecord(categoryLookup)) {
            throw new Error('Malformed master product category lookup result');
          }
          const publishedProp = safeReadOwnProp(categoryLookup, 'published');
          const categoryProp = safeReadOwnProp(categoryLookup, 'category');
          const hasValidCategory =
            categoryProp.ok &&
            (categoryProp.value === undefined ||
              categoryProp.value === null ||
              typeof categoryProp.value === 'string');
          if (
            !publishedProp.ok ||
            !publishedProp.present ||
            typeof publishedProp.value !== 'boolean' ||
            !hasValidCategory
          ) {
            throw new Error('Invalid master product category lookup fields');
          }
          published = publishedProp.value;
          categorySlug =
            typeof categoryProp.value === 'string' ? categoryProp.value : null;
        } catch (err) {
          const unavailableCheck = tryCheckRateDataUnavailableError(err);
          log.error('PATCH review v2 category lookup unavailable', {
            reviewId,
            masterProductId: body.masterProductId,
            isRateDataUnavailable: unavailableCheck.ok
              ? unavailableCheck.matched
              : false,
            error: serializeError(err),
          });
          return reviewEditServiceUnavailableResponse(rateLimit);
        }
        if (!published) {
          return NextResponse.json(
            { ok: false, error: 'Product not found', code: 'NOT_FOUND' },
            buildNullProtoResponseInit(
              404,
              buildReviewItemHeaders(REVIEW_ITEM_CORS_HEADERS, rateLimit)
            )
          );
        }
        if (categorySlug && hasRatingCriteria(categorySlug)) {
          const checked = buildReviewV2Submission(categorySlug, {
            masterProductId: body.masterProductId,
            criteriaRatings: body.criteriaRatings,
            verdict: body.verdict,
            pros: body.pros,
            cons: body.cons,
            criterionPoints: hasCriterionPoints
              ? (body.criterionPoints ?? undefined)
              : undefined,
            comment: body.comment ?? undefined,
            variation: body.variation ?? undefined,
          });
          if (!checked.ok) {
            return NextResponse.json(
              {
                ok: false,
                error: 'Đánh giá chưa hợp lệ, xem lại các ô được đánh dấu.',
                code: 'INVALID_REVIEW',
                fieldErrors: checked.fieldErrors,
              },
              buildNullProtoResponseInit(
                400,
                buildReviewItemHeaders(REVIEW_ITEM_CORS_HEADERS, rateLimit)
              )
            );
          }
        }
      }

      editInput = {
        mode: 'v2',
        criteriaRatings: body.criteriaRatings,
        verdict: body.verdict,
        pros: body.pros,
        cons: body.cons,
        ...(body.criterionPoints !== undefined
          ? { criterionPoints: body.criterionPoints }
          : {}),
        ...(body.comment !== undefined ? { comment: body.comment } : {}),
        ...(body.variation !== undefined ? { variation: body.variation } : {}),
      };
      v2Context = {
        pros: body.pros,
        cons: body.cons,
        hasExplicitCriterionPoints: body.criterionPoints !== undefined,
        ...(hasCriterionPoints && body.criterionPoints
          ? { criterionPoints: body.criterionPoints }
          : {}),
      };
    } else {
      const parsed = PatchReviewV1Schema.safeParse(rawBody);
      if (!parsed.success) {
        return NextResponse.json(
          {
            ok: false,
            error:
              parsed.error.issues[0]?.message ||
              'Dữ liệu chỉnh sửa đánh giá không hợp lệ.',
            code: 'INVALID_BODY',
          },
          buildNullProtoResponseInit(
            400,
            buildReviewItemHeaders(REVIEW_ITEM_CORS_HEADERS, rateLimit)
          )
        );
      }
      const body = parsed.data;
      if (
        body.comment !== undefined &&
        (body.comment === null || body.comment.length < 15)
      ) {
        return NextResponse.json(
          {
            ok: false,
            error: 'Nội dung đánh giá phải có độ dài từ 15 đến 3.000 ký tự.',
            code: 'REJECTED',
          },
          buildNullProtoResponseInit(
            400,
            buildReviewItemHeaders(REVIEW_ITEM_CORS_HEADERS, rateLimit)
          )
        );
      }
      legacyCriteria = sanitizeLegacyCriteria(body.criteriaRatings);
      editInput = {
        mode: 'v1',
        ratingStar: normalizeZero(body.ratingStar),
        ...(body.criteriaRatings !== undefined
          ? { criteriaRatings: legacyCriteria }
          : {}),
        ...(body.comment !== undefined ? { comment: body.comment } : {}),
        ...(body.variation !== undefined ? { variation: body.variation } : {}),
      };
    }

    const rpcArgs = buildEditCommunityReviewRpcArgs(reviewId, editInput);
    reachedUpstream = true;
    const rpcEnvelope = await executePostgrestRpcEnvelope(
      () => auth.rateClient.rpc('edit_community_review', rpcArgs),
      { requireId: true }
    );
    reachedUpstream = false;

    if (!rpcEnvelope.ok) {
      if (rpcEnvelope.kind === 'outage') {
        log.error('edit_community_review outage', {
          status: rpcEnvelope.status,
          code: safeErrorField(rpcEnvelope.error, 'code'),
          message: safeErrorField(rpcEnvelope.error, 'message'),
        });
        return reviewEditServiceUnavailableResponse(rateLimit);
      }
      if (rpcEnvelope.kind === 'rpc_error' && rpcEnvelope.error) {
        if (
          rpcEnvelope.allowMissingRpcMapping &&
          isMissingRpcError(rpcEnvelope.error)
        ) {
          return NextResponse.json(
            {
              ok: false,
              error:
                'Chức năng chỉnh sửa đánh giá chưa sẵn sàng trên môi trường này.',
              code: 'REVIEWS_UNAVAILABLE',
            },
            buildNullProtoResponseInit(
              503,
              buildReviewItemHeaders(REVIEW_ITEM_CORS_HEADERS, rateLimit)
            )
          );
        }
        if (rpcEnvelope.allowRejectionMapping) {
          const field =
            safeErrorField(rpcEnvelope.error, 'code') === '22023'
              ? reviewV2FieldFromRpcDetail(
                  safeErrorField(rpcEnvelope.error, 'details')
                )
              : null;
          if (field && isV2Payload) {
            log.warn('edit_community_review rejected a field', { field });
            return NextResponse.json(
              {
                ok: false,
                error: 'Đánh giá chưa hợp lệ, xem lại các ô được đánh dấu.',
                code: 'INVALID_REVIEW',
                fieldErrors: [{ field, key: 'v2ErrRejected' }],
              },
              buildNullProtoResponseInit(
                400,
                buildReviewItemHeaders(REVIEW_ITEM_CORS_HEADERS, rateLimit)
              )
            );
          }
          const rejection = mapRpcRejection(
            rpcEnvelope.error,
            MUTATION_RPC_REJECTIONS
          );
          if (rejection?.status === 429) {
            return withReviewItemUpstream429Headers(
              rateLimitExceededResponse(
                rejection.error,
                REVIEW_ITEM_CORS_HEADERS,
                86_400,
                {
                  omitRateLimitHeaders: true,
                  resetSeconds: 86_400,
                }
              )
            );
          }
          if (rejection) {
            return NextResponse.json(
              { ok: false, error: rejection.error, code: rejection.code },
              buildNullProtoResponseInit(
                rejection.status,
                buildReviewItemHeaders(REVIEW_ITEM_CORS_HEADERS, rateLimit)
              )
            );
          }
        }
      }
      log.error('edit_community_review failed', {
        status: rpcEnvelope.status,
        code: safeErrorField(rpcEnvelope.error, 'code'),
        message: safeErrorField(rpcEnvelope.error, 'message'),
      });
      return NextResponse.json(
        {
          ok: false,
          error: 'Không thể cập nhật đánh giá lúc này.',
          code: 'PERSIST_FAILED',
        },
        buildNullProtoResponseInit(
          502,
          buildReviewItemHeaders(REVIEW_ITEM_CORS_HEADERS, rateLimit)
        )
      );
    }

    const rpcData = rpcEnvelope.data;

    const masterId = parseUuidParam(safeGetOwn(rpcData, 'master_product_id'));
    const itemId = parseUuidParam(safeGetOwn(rpcData, 'item_id'));
    const initialReview = buildReviewItemFromMutationRecord(rpcData, {
      ...(v2Context
        ? {
            isV2: true,
            pros: v2Context.pros,
            cons: v2Context.cons,
            criterionPoints: v2Context.criterionPoints,
            includeEmptyCriterionPoints: v2Context.hasExplicitCriterionPoints,
          }
        : { fallbackCriteria: legacyCriteria }),
    });
    reachedUpstream = true;
    const modResult = await autoModerateCommunityReview({
      reviewId: initialReview.id,
      review: initialReview,
      userId: auth.userId,
      masterProductId: masterId,
      itemId,
      dbFlagVerdict:
        typeof safeGetOwn(rpcData, 'flag_verdict') === 'string'
          ? (safeGetOwn(rpcData, 'flag_verdict') as string)
          : null,
      dbFlagCategory:
        typeof safeGetOwn(rpcData, 'flag_category') === 'string'
          ? (safeGetOwn(rpcData, 'flag_category') as string)
          : null,
      dbReason:
        typeof safeGetOwn(rpcData, 'reason') === 'string'
          ? (safeGetOwn(rpcData, 'reason') as string)
          : null,
      rateClient: auth.rateClient,
      allowAutoApprove: false,
    });

    if (!modResult.revalidated && (masterId || itemId)) {
      await revalidateSubmittedReview(
        auth.rateClient,
        auth.userId,
        masterId,
        undefined,
        itemId
      );
    }
    reachedUpstream = false;

    return NextResponse.json(
      {
        ok: true,
        mode: 'supabase_rpc',
        review: modResult.review,
      },
      buildNullProtoResponseInit(
        200,
        buildReviewItemHeaders(REVIEW_ITEM_CORS_HEADERS, rateLimit)
      )
    );
  } catch (err) {
    log.error('PATCH failed', { error: serializeError(err) });
    if (reachedUpstream && isTransientReviewMutationUnavailable(err)) {
      return reviewEditServiceUnavailableResponse(rateLimit);
    }
    return jsonApiError(
      500,
      'Failed to edit review',
      safeIsError(err) ? err : undefined,
      buildReviewItemHeaders(REVIEW_ITEM_CORS_HEADERS, rateLimit)
    );
  }
}

/**
 * DELETE /api/v1/rate/reviews/[id]
 * Deletes the caller's own community review via `rate.delete_community_review`,
 * preserving 24h anti-spam quota slots in `rate.review_deleted_submissions`.
 */
export async function DELETE(
  request: NextRequest,
  context: { params: Promise<{ id: string }> }
) {
  let rateLimit: RateLimitCheckResult | null = null;
  let reachedUpstream = false;
  try {
    if (!validateRequestUrl(request)) {
      return NextResponse.json(
        {
          ok: false,
          error: 'Invalid request URL.',
          code: 'INVALID_REQUEST_URL',
        },
        buildNullProtoResponseInit(
          400,
          buildReviewItemHeaders(REVIEW_ITEM_CORS_HEADERS, null)
        )
      );
    }

    const reviewId = await resolveRouteIdParam(context?.params);
    if (!reviewId) {
      return NextResponse.json(
        {
          ok: false,
          error: 'Mã đánh giá không hợp lệ.',
          code: 'INVALID_REVIEW_ID',
        },
        buildNullProtoResponseInit(
          400,
          buildReviewItemHeaders(REVIEW_ITEM_CORS_HEADERS, null)
        )
      );
    }

    reachedUpstream = true;
    const auth = await authenticateRateRequest(
      request,
      'delete a review',
      REVIEW_ITEM_CORS_HEADERS
    );
    reachedUpstream = false;
    if (!auth.ok) return auth.response;

    rateLimit = reviewMutationLimiter.check(auth.userId);
    if (!rateLimit.allowed) {
      return withReviewItem429Headers(
        rateLimitExceededResponse(
          'Bạn thao tác quá nhanh, vui lòng thử lại sau ít phút.',
          REVIEW_ITEM_CORS_HEADERS,
          rateLimit.resetSeconds,
          {
            limit: rateLimit.limit,
            resetSeconds: rateLimit.resetSeconds,
            windowSeconds: REVIEW_MUTATION_RATE_LIMIT_WINDOW_SECONDS,
          }
        ),
        rateLimit.limit,
        REVIEW_MUTATION_RATE_LIMIT_WINDOW_SECONDS
      );
    }

    reachedUpstream = true;
    const rpcEnvelope = await executePostgrestRpcEnvelope(
      () =>
        auth.rateClient.rpc('delete_community_review', {
          p_review_id: reviewId,
        }),
      { requireId: false }
    );
    reachedUpstream = false;

    if (!rpcEnvelope.ok) {
      if (rpcEnvelope.kind === 'outage') {
        log.error('delete_community_review outage', {
          status: rpcEnvelope.status,
          code: safeErrorField(rpcEnvelope.error, 'code'),
          message: safeErrorField(rpcEnvelope.error, 'message'),
        });
        return reviewDeleteServiceUnavailableResponse(rateLimit);
      }
      if (rpcEnvelope.kind === 'rpc_error' && rpcEnvelope.error) {
        if (
          rpcEnvelope.allowMissingRpcMapping &&
          isMissingRpcError(rpcEnvelope.error)
        ) {
          return NextResponse.json(
            {
              ok: false,
              error:
                'Chức năng xóa đánh giá chưa sẵn sàng trên môi trường này.',
              code: 'REVIEWS_UNAVAILABLE',
            },
            buildNullProtoResponseInit(
              503,
              buildReviewItemHeaders(REVIEW_ITEM_CORS_HEADERS, rateLimit)
            )
          );
        }
        if (rpcEnvelope.allowRejectionMapping) {
          const rejection = mapRpcRejection(
            rpcEnvelope.error,
            MUTATION_RPC_REJECTIONS
          );
          if (rejection?.status === 429) {
            return withReviewItemUpstream429Headers(
              rateLimitExceededResponse(
                rejection.error,
                REVIEW_ITEM_CORS_HEADERS,
                86_400,
                {
                  omitRateLimitHeaders: true,
                  resetSeconds: 86_400,
                }
              )
            );
          }
          if (rejection) {
            return NextResponse.json(
              { ok: false, error: rejection.error, code: rejection.code },
              buildNullProtoResponseInit(
                rejection.status,
                buildReviewItemHeaders(REVIEW_ITEM_CORS_HEADERS, rateLimit)
              )
            );
          }
        }
      }
      log.error('delete_community_review failed', {
        status: rpcEnvelope.status,
        code: safeErrorField(rpcEnvelope.error, 'code'),
        message: safeErrorField(rpcEnvelope.error, 'message'),
      });
      return NextResponse.json(
        {
          ok: false,
          error: 'Không thể xóa đánh giá lúc này.',
          code: 'PERSIST_FAILED',
        },
        buildNullProtoResponseInit(
          502,
          buildReviewItemHeaders(REVIEW_ITEM_CORS_HEADERS, rateLimit)
        )
      );
    }

    const record = rpcEnvelope.data;
    const masterId = parseUuidParam(safeGetOwn(record, 'master_product_id'));
    const itemId = parseUuidParam(safeGetOwn(record, 'item_id'));
    if (masterId || itemId) {
      reachedUpstream = true;
      await revalidateSubmittedReview(
        auth.rateClient,
        auth.userId,
        masterId,
        undefined,
        itemId
      );
      reachedUpstream = false;
    }

    return NextResponse.json(
      {
        ok: true,
        mode: 'supabase_rpc',
        id: reviewId,
        masterProductId: masterId,
      },
      buildNullProtoResponseInit(
        200,
        buildReviewItemHeaders(REVIEW_ITEM_CORS_HEADERS, rateLimit)
      )
    );
  } catch (err) {
    log.error('DELETE failed', { error: serializeError(err) });
    if (reachedUpstream && isTransientReviewMutationUnavailable(err)) {
      return reviewDeleteServiceUnavailableResponse(rateLimit);
    }
    return jsonApiError(
      500,
      'Failed to delete review',
      safeIsError(err) ? err : undefined,
      buildReviewItemHeaders(REVIEW_ITEM_CORS_HEADERS, rateLimit)
    );
  }
}
