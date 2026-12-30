import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';
import { type ReviewItem } from '@/lib/rate-api';
import {
  isOrganizationCategorySlug,
  isPlaceCategorySlug,
} from '@/lib/rate-domain-core';
import { sanitizeRelationUuid } from '@/lib/item-relations';
import {
  getCachedMasterProductBySlug,
  getCachedMasterProductReviewsPage,
  getCachedMasterProductReviewSummary,
  getCachedPublishedMasterProductCategory,
  isCachedPublishedMasterProduct,
} from '@/server/rate';
import {
  DATA_FRESHNESS_HEADER,
  DATA_FRESHNESS_UNKNOWN,
  safeExtractCreatedRecordsFreshness,
  withPublicApiTelemetry,
} from '@/server/rate/agent-telemetry';
import {
  PUBLIC_API_CORS_HEADERS,
  jsonApiError,
  parseReviewsQueryParams,
  payloadTooLargeResponse,
  readBoundedJsonBody,
  rateLimitExceededResponse,
} from '@/server/rate/api-handler';
import { revalidateSubmittedReview } from '@/server/rate/review-revalidation';
import { autoModerateCommunityReview } from '@/server/rate/community-review-moderation';
import {
  authenticateRateRequest,
  isMissingRpcError,
  mapRpcRejection,
} from '@/server/rate/request-auth';
import {
  checkReviewsReadLimit,
  reviewsRateLimitKey,
} from '@/server/rate/reviews-read-limits';
import { createLogger, serializeError } from '@/lib/logger';
import { isRateDataUnavailableError } from '@/lib/isr-guards';
import {
  REVIEW_FORM_VERSION,
  isReviewFormV2Enabled,
} from '@/lib/review-form-v2';
import {
  REVIEW_RPC_REJECTIONS,
  V2Lines,
  asNumber,
  buildReviewItemFromMutationRecord,
  buildReviewV2Submission,
  executePostgrestRpcEnvelope,
  oneLine,
  reviewV2FieldFromRpcDetail,
  sanitizeLegacyCriteria,
  stripControls,
  submitCommunityReviewV2,
  toReviewItem,
  validatePostgrestCountEnvelope,
  validatePostgrestRecordEnvelope,
} from '@/server/rate/review-v2';
import { hasRatingCriteria } from '@repo/shared-data/rules';
import { resolveApiItemContext } from '@/server/rate/item-api';
import type { AuthenticatedRateRequest } from '@/server/rate/request-auth';
import {
  HAS_CONTROL_CHAR_RE,
  HAS_LONE_SURROGATE_RE,
  appendItem,
  isPlainRecord,
  normalizeZero,
  safeIsArray,
  safeIsError,
  sanitizeLoneSurrogates,
  setOwnProperty,
} from '@/lib/client-guards';

export { toReviewItem };

const log = createLogger('api.reviews');

const UNSAFE_KEYS: ReadonlySet<string> = new Set([
  '__proto__',
  'constructor',
  'prototype',
]);
const ARRAY_INDEX_RE = /^(?:0|[1-9]\d*)$/;
const HTTP_ORIGIN_PREFIX_RE = /^https?:\/\//i;
const CONTROL_CHARS_GLOBAL_RE = /\p{Cc}+/gu;
const COMMENT_CONTROL_CHARS_GLOBAL_RE = /[^\P{Cc}\n]+/gu;
const CRLF_GLOBAL_RE = /\r\n?/g;
const MAX_BODY_DEPTH = 8;
const MAX_BODY_KEYS = 200;
const MAX_BODY_ARRAY_ITEMS = 500;
const MAX_REQUEST_URL_LENGTH = 8_192;
const MAX_QUERY_PARAMS = 64;
const MAX_GET_SANITIZE_DEPTH = 10;
const MAX_GET_SANITIZE_KEYS = 256;
const MAX_GET_SANITIZE_ARRAY_ITEMS = 1_024;
const MAX_PROTO_DEPTH = 32;

type SearchParamsResult =
  | { readonly kind: 'ok'; readonly params: URLSearchParams }
  | { readonly kind: 'invalid_url' };

function isUnsafeKey(key: string): boolean {
  return UNSAFE_KEYS.has(key.toLowerCase());
}

function safeIsRateDataUnavailableError(error: unknown): boolean {
  try {
    return isRateDataUnavailableError(error) === true;
  } catch {
    return false;
  }
}

function buildNullProtoErrorBody(
  error: string,
  code?: string
): Record<string, unknown> {
  const body = Object.create(null) as Record<string, unknown>;
  setOwnProperty(body, 'ok', false);
  setOwnProperty(body, 'error', sanitizeLoneSurrogates(error));
  if (code !== undefined) {
    setOwnProperty(body, 'code', code);
  }
  return body;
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

type SafeOwnPropRead =
  | { readonly ok: true; readonly present: boolean; readonly value: unknown }
  | { readonly ok: false };

function safeReadOwnProp(obj: object, key: string): SafeOwnPropRead {
  if (isUnsafeKey(key) || isUnsafeKey(sanitizeLoneSurrogates(key))) {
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
  try {
    Reflect.ownKeys(value);
    return true;
  } catch {
    return false;
  }
}

function safeGetOwn(obj: Record<string, unknown>, key: string): unknown {
  if (isUnsafeKey(key) || isUnsafeKey(sanitizeLoneSurrogates(key))) {
    return undefined;
  }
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
    if (
      typeof key === 'string' &&
      !isUnsafeKey(key) &&
      !isUnsafeKey(sanitizeLoneSurrogates(key))
    ) {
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

function sanitizeJsonValue(value: unknown, depth = 0): unknown {
  if (depth > MAX_BODY_DEPTH) return undefined;
  if (value === null || value === undefined) return value;
  if (typeof value === 'string') return sanitizeLoneSurrogates(value);
  if (typeof value === 'number') {
    return Number.isFinite(value) ? normalizeZero(value) : value;
  }
  if (typeof value === 'boolean') return value;

  if (safeIsArray(value)) {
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
      appendItem(out, sanitizeJsonValue(entry, depth + 1));
    }
    return out;
  }

  if (isPlainRecord(value)) {
    const keys = safeOwnRecordKeys(value);
    const out: Record<string, unknown> = {};
    const limit = Math.min(keys.length, MAX_BODY_KEYS);
    for (let i = 0; i < limit; i += 1) {
      const key = keys[i];
      if (key === undefined) continue;
      const cleanKey = sanitizeLoneSurrogates(key);
      if (isUnsafeKey(cleanKey)) continue;
      let prop: unknown;
      try {
        prop = value[key];
      } catch {
        continue;
      }
      if (prop === undefined) continue;
      setOwnProperty(out, cleanKey, sanitizeJsonValue(prop, depth + 1));
    }
    return out;
  }

  return undefined;
}

function denseArrayItems<T>(
  input: unknown,
  maxItems: number = MAX_GET_SANITIZE_ARRAY_ITEMS
): T[] {
  const out: T[] = [];
  if (!safeIsArray(input)) return out;
  const len = safeArrayLength(input);
  if (len === 0) return out;
  let ownKeys: string[];
  try {
    ownKeys = Object.getOwnPropertyNames(input);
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
  const limit = Math.min(indices.length, maxItems);
  for (let i = 0; i < limit; i += 1) {
    const idx = indices[i];
    if (idx === undefined) continue;
    let entry: unknown;
    try {
      if (!Object.hasOwn(input, idx)) continue;
      entry = input[idx];
    } catch {
      continue;
    }
    if (entry !== undefined) {
      appendItem(out, entry as T);
    }
  }
  return out;
}

function sanitizeGetResponseValue(
  value: unknown,
  depth = 0,
  seen: WeakSet<object> = new WeakSet<object>()
): unknown {
  if (depth > MAX_GET_SANITIZE_DEPTH) return undefined;
  if (value === null || value === undefined || typeof value === 'boolean') {
    return value;
  }
  if (typeof value === 'string') return sanitizeLoneSurrogates(value);
  if (typeof value === 'number') {
    return Number.isFinite(value) ? normalizeZero(value) : null;
  }
  if (typeof value !== 'object') {
    return undefined;
  }
  if (seen.has(value)) {
    return undefined;
  }

  if (safeIsArray(value)) {
    seen.add(value);
    try {
      const dense = denseArrayItems<unknown>(
        value,
        MAX_GET_SANITIZE_ARRAY_ITEMS
      );
      const out: unknown[] = [];
      for (let i = 0; i < dense.length; i += 1) {
        const sanitized = sanitizeGetResponseValue(dense[i], depth + 1, seen);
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
      let rawKeys: string[];
      try {
        rawKeys = Object.keys(value);
      } catch {
        return Object.create(null) as Record<string, unknown>;
      }
      const out = Object.create(null) as Record<string, unknown>;
      let written = 0;
      for (
        let i = 0;
        i < rawKeys.length && written < MAX_GET_SANITIZE_KEYS;
        i += 1
      ) {
        const key = rawKeys[i];
        if (typeof key !== 'string' || isUnsafeKey(key)) continue;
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
        const sanitized = sanitizeGetResponseValue(prop, depth + 1, seen);
        if (sanitized !== undefined) {
          setOwnProperty(out, cleanKey, sanitized);
          written += 1;
        }
      }
      return out;
    } finally {
      seen.delete(value);
    }
  }

  return undefined;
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
      if (
        HAS_LONE_SURROGATE_RE.test(rawKey) ||
        HAS_LONE_SURROGATE_RE.test(rawVal)
      ) {
        return { kind: 'invalid_url' };
      }
      totalChars += rawKey.length + rawVal.length + 2;
      if (totalChars > MAX_REQUEST_URL_LENGTH) {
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

function safeGetSearchParams(request: unknown): SearchParamsResult {
  if (
    request === undefined ||
    request === null ||
    typeof request !== 'object' ||
    safeIsArray(request)
  ) {
    return { kind: 'invalid_url' };
  }

  // Intentionally check outside a swallowing catch so revoked Proxy requests
  // and throwing getters propagate to GET's 500 handler.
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

function safeQueryParam(sp: URLSearchParams, key: string): string | null {
  if (isUnsafeKey(key)) return null;
  try {
    const raw = URLSearchParams.prototype.get.call(sp, key);
    return typeof raw === 'string' ? sanitizeLoneSurrogates(raw) : null;
  } catch {
    return null;
  }
}

function safeRequestHeaders(request: NextRequest): Headers {
  if (request === null || typeof request !== 'object' || safeIsArray(request)) {
    throw new TypeError('Invalid request object');
  }
  if (!hasNonObjectProtoProp(request, 'headers')) {
    return new Headers();
  }
  const headers = request.headers;
  if (
    headers !== null &&
    typeof headers === 'object' &&
    !safeIsArray(headers) &&
    hasNonObjectProtoProp(headers, 'get') &&
    typeof headers.get === 'function'
  ) {
    return headers;
  }
  return new Headers();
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

const REVIEWS_CORS_HEADERS: Record<string, string> = {
  ...PUBLIC_API_CORS_HEADERS,
  'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
  'Access-Control-Allow-Headers':
    'Content-Type, Authorization, X-Rate-Extension-Version',
  'X-Content-Type-Options': 'nosniff',
};

const REVIEWS_POST_HEADERS: Record<string, string> = {
  ...REVIEWS_CORS_HEADERS,
  'Cache-Control': 'private, no-store',
};

const REVIEWS_POST_HEADER_ENTRIES: ReadonlyArray<readonly [string, string]> =
  Object.entries(REVIEWS_POST_HEADERS);

const REVIEWS_POST_DAILY_LIMIT = 5;
const REVIEWS_POST_DAILY_WINDOW_SECONDS = 86_400;

const REVIEWS_GET_ERROR_HEADERS: Record<string, string> = {
  ...REVIEWS_CORS_HEADERS,
  [DATA_FRESHNESS_HEADER]: DATA_FRESHNESS_UNKNOWN,
  'Cache-Control': 'no-store',
};

const REVIEWS_POST_RATE_LIMIT_HEADER_KEYS: ReadonlySet<string> = new Set([
  'ratelimit-limit',
  'ratelimit-remaining',
  'ratelimit-reset',
  'ratelimit-policy',
  'access-control-expose-headers',
]);

function withPostHeaders(response: NextResponse): NextResponse {
  // Preserve per-window RateLimit-* and Expose-Headers set by rateLimitExceededResponse on 429 (#6677).
  const preserveRateLimitHeaders = response.status === 429;
  for (let i = 0; i < REVIEWS_POST_HEADER_ENTRIES.length; i += 1) {
    const entry = REVIEWS_POST_HEADER_ENTRIES[i];
    if (!entry) continue;
    const [key, value] = entry;
    if (
      preserveRateLimitHeaders &&
      REVIEWS_POST_RATE_LIMIT_HEADER_KEYS.has(key.toLowerCase()) &&
      response.headers.has(key)
    ) {
      continue;
    }
    response.headers.set(key, value);
  }
  return response;
}

function reviewServiceUnavailableResponse(): NextResponse {
  return NextResponse.json(
    {
      ok: false,
      error: 'Dịch vụ đánh giá tạm thời không khả dụng, vui lòng thử lại sau.',
      code: 'SERVICE_UNAVAILABLE',
    },
    { status: 503, headers: REVIEWS_POST_HEADERS }
  );
}

export async function OPTIONS() {
  const response = new NextResponse(null, {
    status: 204,
    headers: {
      ...REVIEWS_CORS_HEADERS,
      [DATA_FRESHNESS_HEADER]: DATA_FRESHNESS_UNKNOWN,
    },
  });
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
 * GET /api/v1/rate/reviews?slug=<slug>&hideFake=<boolean>&limit=<1..200>&cursor=<token>
 * Returns AI-audited user and expert reviews + JReviews summary for a master product.
 */
export async function GET(request: NextRequest) {
  return withPublicApiTelemetry('/api/v1/rate/reviews', request, () =>
    handleReviewsGet(request)
  );
}

async function handleReviewsGet(request: NextRequest): Promise<NextResponse> {
  try {
    const headers = safeRequestHeaders(request);
    const searchParamsResult = safeGetSearchParams(request);
    // A `?cursor=` read is uncached (DOS/Rate#1961), so it also counts against
    // the stricter cursor limits, even when the cursor then fails validation.
    const hasCursor =
      searchParamsResult.kind === 'ok' &&
      (safeQueryParam(searchParamsResult.params, 'cursor') ?? '').trim() !== '';
    const verdict = checkReviewsReadLimit(
      reviewsRateLimitKey(headers),
      hasCursor
    );
    if (!verdict.allowed) {
      return rateLimitExceededResponse(
        verdict.message,
        REVIEWS_GET_ERROR_HEADERS,
        60,
        { limit: verdict.limit, windowSeconds: 60 }
      );
    }

    if (searchParamsResult.kind === 'invalid_url') {
      return NextResponse.json(
        buildNullProtoErrorBody('Invalid request query', 'INVALID_QUERY'),
        { status: 400, headers: REVIEWS_GET_ERROR_HEADERS }
      );
    }

    const searchParams = searchParamsResult.params;
    const parsedQuery = parseReviewsQueryParams(searchParams);
    if (!parsedQuery) {
      return NextResponse.json(
        buildNullProtoErrorBody(
          'Provide ?slug=<product-slug> or a valid ?masterProductId=<uuid>, with valid optional ?star=1..5, ?limit=1..200 and ?cursor',
          'INVALID_QUERY'
        ),
        { status: 400, headers: REVIEWS_GET_ERROR_HEADERS }
      );
    }

    let resolvedMasterId: string;
    if (parsedQuery.masterProductId) {
      // Same answer as the slug path: a draft or archived product is not found.
      if (
        !(await isCachedPublishedMasterProduct(parsedQuery.masterProductId))
      ) {
        return NextResponse.json(
          buildNullProtoErrorBody('Product not found', 'NOT_FOUND'),
          { status: 404, headers: REVIEWS_GET_ERROR_HEADERS }
        );
      }
      resolvedMasterId = sanitizeLoneSurrogates(parsedQuery.masterProductId);
    } else {
      const requestedSlug = sanitizeLoneSurrogates(parsedQuery.slug!);
      const variantParam = safeQueryParam(searchParams, 'v');
      const itemContext =
        (await resolveApiItemContext(requestedSlug, variantParam)) ??
        (requestedSlug.toLowerCase() !== requestedSlug
          ? await resolveApiItemContext(
              requestedSlug.toLowerCase(),
              variantParam
            )
          : null);
      const selectedRecord = isPlainRecord(itemContext)
        ? safeGetOwn(itemContext, 'selected')
        : undefined;
      const rawSelectedSlug = isPlainRecord(selectedRecord)
        ? safeGetOwn(selectedRecord, 'slug')
        : undefined;
      const targetSlug =
        typeof rawSelectedSlug === 'string' && rawSelectedSlug.trim() !== ''
          ? sanitizeLoneSurrogates(rawSelectedSlug)
          : requestedSlug;
      const product = await getCachedMasterProductBySlug(targetSlug);
      const rawProductId = isPlainRecord(product)
        ? safeGetOwn(product, 'id')
        : undefined;
      if (typeof rawProductId !== 'string' || rawProductId.trim() === '') {
        return NextResponse.json(
          buildNullProtoErrorBody('Product not found', 'NOT_FOUND'),
          { status: 404, headers: REVIEWS_GET_ERROR_HEADERS }
        );
      }
      resolvedMasterId = sanitizeLoneSurrogates(rawProductId);
    }

    const page = await getCachedMasterProductReviewsPage(resolvedMasterId, {
      limit: parsedQuery.limit,
      cursor: parsedQuery.cursor,
      hideFake: parsedQuery.hideFake,
      star: parsedQuery.star,
    });
    if (!isPlainRecord(page)) {
      throw new Error('Invalid reviews page result');
    }

    const rootSeen = new WeakSet<object>();
    rootSeen.add(page);
    const rawReviews = safeGetOwn(page, 'reviews');
    const sanitizedReviewsRaw = safeIsArray(rawReviews)
      ? sanitizeGetResponseValue(rawReviews, 0, rootSeen)
      : [];
    const sanitizedReviews = safeIsArray(sanitizedReviewsRaw)
      ? sanitizedReviewsRaw
      : [];

    const rawSummary = await getCachedMasterProductReviewSummary(
      resolvedMasterId,
      parsedQuery.cursor ||
        parsedQuery.hideFake ||
        parsedQuery.star != null ||
        parsedQuery.limit !== 50
        ? undefined
        : (sanitizedReviews as ReviewItem[])
    );
    const sanitizedSummary = sanitizeGetResponseValue(rawSummary, 0, rootSeen);

    const rawTotalCount = safeGetOwn(page, 'totalCount');
    const totalCount =
      typeof rawTotalCount === 'number' && Number.isFinite(rawTotalCount)
        ? normalizeZero(rawTotalCount)
        : 0;
    const rawNextCursor = safeGetOwn(page, 'nextCursor');
    const nextCursor =
      typeof rawNextCursor === 'string'
        ? sanitizeLoneSurrogates(rawNextCursor)
        : null;
    const hasMore = safeGetOwn(page, 'hasMore') === true;

    const responseBody = Object.create(null) as Record<string, unknown>;
    setOwnProperty(responseBody, 'ok', true);
    setOwnProperty(responseBody, 'masterProductId', resolvedMasterId);
    setOwnProperty(responseBody, 'count', sanitizedReviews.length);
    setOwnProperty(responseBody, 'totalCount', totalCount);
    setOwnProperty(responseBody, 'nextCursor', nextCursor);
    setOwnProperty(responseBody, 'hasMore', hasMore);
    setOwnProperty(
      responseBody,
      'summary',
      sanitizedSummary === undefined ? null : sanitizedSummary
    );
    setOwnProperty(responseBody, 'data', sanitizedReviews);

    return NextResponse.json(responseBody, {
      status: 200,
      headers: {
        ...REVIEWS_CORS_HEADERS,
        [DATA_FRESHNESS_HEADER]:
          safeExtractCreatedRecordsFreshness(sanitizedReviews),
        'Cache-Control': 'public, s-maxage=60, stale-while-revalidate=300',
      },
    });
  } catch (err) {
    if (safeIsRateDataUnavailableError(err)) {
      return NextResponse.json(
        buildNullProtoErrorBody(
          'Reviews are temporarily unavailable',
          'SERVICE_UNAVAILABLE'
        ),
        { status: 503, headers: REVIEWS_GET_ERROR_HEADERS }
      );
    }
    return NextResponse.json(
      buildNullProtoErrorBody('Failed to fetch product reviews'),
      { status: 500, headers: REVIEWS_GET_ERROR_HEADERS }
    );
  }
}

// Unknown fields (including a client-sent `reviewerType`) are stripped: the reviewer
// type is decided by the database, never by the request body.
const SubmitReviewSchema = z.object({
  masterProductId: z
    .string()
    .trim()
    .uuid('Mã sản phẩm chuẩn hóa (masterProductId) không hợp lệ.'),
  authorName: z.string().max(120).optional(),
  ratingStar: z.preprocess(
    (val) =>
      val === null || (typeof val === 'string' && !val.trim())
        ? undefined
        : val,
    z.coerce.number().finite().optional()
  ),
  comment: z
    .string()
    .transform((s) =>
      sanitizeLoneSurrogates(s)
        .replace(CRLF_GLOBAL_RE, '\n')
        .replace(COMMENT_CONTROL_CHARS_GLOBAL_RE, '')
        .trim()
    )
    .pipe(
      z
        .string()
        .min(15, 'Nội dung đánh giá phải có độ dài từ 15 đến 3.000 ký tự.')
        .max(3000, 'Nội dung đánh giá phải có độ dài từ 15 đến 3.000 ký tự.')
    ),
  variation: z.string().max(200).optional(),
  // Only the known criteria are read; a record of many keys is no review.
  criteriaRatings: z
    .record(z.string().max(40), z.unknown())
    .refine((r) => isPlainRecord(r) && safeOwnRecordKeys(r).length <= 20)
    .optional(),
});

/** The v2 body (DOS/Rate#1544): no star, the server computes it. */
const SubmitReviewV2Schema = z.object({
  masterProductId: z
    .string()
    .trim()
    .uuid('Mã sản phẩm chuẩn hóa (masterProductId) không hợp lệ.'),
  formVersion: z.literal(REVIEW_FORM_VERSION),
  authorName: z.string().max(120).optional(),
  variation: z.string().max(200).optional(),
  comment: z
    .string()
    .transform((s) => sanitizeLoneSurrogates(stripControls(s)))
    .pipe(z.string().max(3000, 'Nội dung đánh giá dài tối đa 3.000 ký tự.'))
    .optional(),
  criteriaRatings: z
    .record(z.string().max(40), z.number().finite().nullable())
    .refine((r) => isPlainRecord(r) && safeOwnRecordKeys(r).length <= 20),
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
    .refine((r) => isPlainRecord(r) && safeOwnRecordKeys(r).length <= 20)
    .optional(),
});

/**
 * POST /api/v1/rate/reviews
 * Submits a 5-criteria JReviews evaluation for the signed-in user
 * (Authorization: Bearer <Supabase access token>). The RPC runs as that user;
 * anti-spam classification and the rating weight are applied in the database.
 * Returns an error whenever the review was not stored.
 */
export async function POST(request: NextRequest) {
  try {
    const bodyRead = await readBoundedJsonBody(request);
    if (bodyRead.tooLarge) return payloadTooLargeResponse(REVIEWS_POST_HEADERS);
    const rawBody: unknown = sanitizeJsonValue(bodyRead.value);

    const auth = await authenticateRateRequest(
      request,
      'submit a review',
      REVIEWS_POST_HEADERS
    );
    if (!auth.ok) return auth.response;

    // With v2 on, every review is a v2 review: a v1 body (no verdict, pros
    // or cons, a star from the browser) is refused as INVALID_BODY.
    // Even when the global v2 flag is off, listing-less, place, and
    // organization items submit through v2 so they persist via `reviews.item_id`
    // instead of hitting v1's NO_LINKED_LISTING error (#2082).
    if (isReviewFormV2Enabled()) {
      return withPostHeaders(
        await submitReviewV2(auth.rateClient, auth.userId, rawBody)
      );
    }

    const listinglessV2Decision = await shouldRouteToListinglessV2(
      auth.rateClient,
      rawBody
    );
    if (listinglessV2Decision === 'unavailable') {
      log.error('listingless v2 review routing lookup unavailable');
      return reviewServiceUnavailableResponse();
    }
    if (listinglessV2Decision === 'v2') {
      return withPostHeaders(
        await submitReviewV2(auth.rateClient, auth.userId, rawBody)
      );
    }

    const parsed = SubmitReviewSchema.safeParse(rawBody ?? {});
    if (!parsed.success) {
      return NextResponse.json(
        {
          ok: false,
          error:
            parsed.error.issues[0]?.message || 'Dữ liệu đánh giá không hợp lệ.',
          code: 'INVALID_BODY',
        },
        { status: 400, headers: REVIEWS_POST_HEADERS }
      );
    }
    const body = parsed.data;

    const criteria = sanitizeLegacyCriteria(body.criteriaRatings);
    const criteriaKeys = safeOwnRecordKeys(criteria);
    let criteriaSum = 0;
    let criteriaCount = 0;
    for (let i = 0; i < criteriaKeys.length; i += 1) {
      const k = criteriaKeys[i];
      if (k === undefined) continue;
      const v = safeGetOwn(criteria, k);
      if (typeof v === 'number' && Number.isFinite(v)) {
        criteriaSum += normalizeZero(v);
        criteriaCount += 1;
      }
    }
    const computedAvgStar =
      criteriaCount > 0 ? Math.round(criteriaSum / criteriaCount) : 5;
    const ratingStar = normalizeZero(
      Math.max(
        1,
        Math.min(5, Math.round(asNumber(body.ratingStar, computedAvgStar)))
      )
    );
    const authorName =
      sanitizeLoneSurrogates(body.authorName || '')
        .replace(CONTROL_CHARS_GLOBAL_RE, '')
        .trim()
        .slice(0, 80) || 'Người dùng Rate';
    const variation =
      sanitizeLoneSurrogates(body.variation || '')
        .replace(CONTROL_CHARS_GLOBAL_RE, '')
        .trim()
        .slice(0, 120) || null;

    const rpcEnvelope = await executePostgrestRpcEnvelope(
      () =>
        auth.rateClient.rpc('submit_community_review', {
          p_master_product_id: body.masterProductId,
          p_author_name: authorName,
          p_rating_star: ratingStar,
          p_comment: body.comment,
          p_variation: variation ?? undefined,
          p_reviewer_type: 'user',
          p_criteria_ratings: criteria,
        }),
      { requireId: true }
    );

    if (!rpcEnvelope.ok) {
      if (rpcEnvelope.kind === 'outage') {
        log.error('submit_community_review outage', {
          status: rpcEnvelope.status,
          code: safeErrorField(rpcEnvelope.error, 'code'),
          message: safeErrorField(rpcEnvelope.error, 'message'),
        });
        return NextResponse.json(
          {
            ok: false,
            error:
              'Dịch vụ đánh giá tạm thời không khả dụng, vui lòng thử lại sau.',
            code: 'SERVICE_UNAVAILABLE',
          },
          { status: 503, headers: REVIEWS_POST_HEADERS }
        );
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
                'Chức năng gửi đánh giá chưa sẵn sàng trên môi trường này.',
              code: 'REVIEWS_UNAVAILABLE',
            },
            { status: 503, headers: REVIEWS_POST_HEADERS }
          );
        }
        // Errors the RPC raises on purpose carry a user-facing Vietnamese message.
        if (rpcEnvelope.allowRejectionMapping) {
          const rejection = mapRpcRejection(
            rpcEnvelope.error,
            REVIEW_RPC_REJECTIONS
          );
          // The database counts 5 reviews per rolling 24 hours (#1400, #6677).
          if (rejection?.status === 429) {
            return rateLimitExceededResponse(
              rejection.error,
              REVIEWS_POST_HEADERS,
              REVIEWS_POST_DAILY_WINDOW_SECONDS,
              {
                limit: REVIEWS_POST_DAILY_LIMIT,
                windowSeconds: REVIEWS_POST_DAILY_WINDOW_SECONDS,
              }
            );
          }
          if (rejection) {
            return NextResponse.json(
              { ok: false, error: rejection.error, code: rejection.code },
              { status: rejection.status, headers: REVIEWS_POST_HEADERS }
            );
          }
        }
      }
      log.error('submit_community_review failed', {
        status: rpcEnvelope.status,
        code: safeErrorField(rpcEnvelope.error, 'code'),
        message: safeErrorField(rpcEnvelope.error, 'message'),
      });
      return NextResponse.json(
        {
          ok: false,
          error: 'Không thể lưu đánh giá lúc này.',
          code: 'PERSIST_FAILED',
        },
        { status: 502, headers: REVIEWS_POST_HEADERS }
      );
    }

    const rpcData = rpcEnvelope.data;

    // This product's reviews and page only, not the whole catalogue
    // (DOS/Rate#1962, #2082). Run hybrid auto-moderation first so clean
    // reviews commit their verdict before cache revalidation (#4638).
    const v1ItemId =
      sanitizeRelationUuid(safeGetOwn(rpcData, 'item_id')) || null;
    const initialReview = toReviewItem(rpcData, criteria);
    const modResult = await autoModerateCommunityReview({
      reviewId: initialReview.id,
      review: initialReview,
      userId: auth.userId,
      masterProductId: body.masterProductId,
      itemId: v1ItemId,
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
    });

    if (!modResult.revalidated) {
      await revalidateSubmittedReview(
        auth.rateClient,
        auth.userId,
        body.masterProductId,
        undefined,
        v1ItemId
      );
    }

    return NextResponse.json(
      {
        ok: true,
        mode: 'supabase_rpc',
        review: modResult.review,
      },
      { headers: REVIEWS_POST_HEADERS }
    );
  } catch (err) {
    log.error('POST failed', { error: serializeError(err) });
    return jsonApiError(
      500,
      'Failed to submit review',
      safeIsError(err) ? err : undefined,
      REVIEWS_POST_HEADERS
    );
  }
}

type ListinglessV2RouteDecision = 'v2' | 'v1' | 'unavailable';

type MasterProductMaybeSingleEnvelopeResult =
  | { readonly ok: true; readonly data: Record<string, unknown> | null }
  | { readonly ok: false };

function validateMasterProductMaybeSingleEnvelope(
  raw: unknown
): MasterProductMaybeSingleEnvelopeResult {
  if (!safeIsAccessiblePlainRecord(raw)) {
    return { ok: false };
  }
  const dataProp = safeReadOwnProp(raw, 'data');
  const errorProp = safeReadOwnProp(raw, 'error');
  const statusProp = safeReadOwnProp(raw, 'status');
  if (!dataProp.ok || !errorProp.ok || !statusProp.ok) {
    return { ok: false };
  }
  if (!dataProp.present || !errorProp.present) {
    return { ok: false };
  }

  if (dataProp.value === null) {
    if (errorProp.value !== null) {
      return { ok: false };
    }
    if (statusProp.present && statusProp.value !== undefined) {
      const status = statusProp.value;
      if (
        typeof status !== 'number' ||
        !Number.isInteger(status) ||
        Object.is(status, -0) ||
        status === 204 ||
        status < 200 ||
        status >= 300
      ) {
        return { ok: false };
      }
    }
    return { ok: true, data: null };
  }

  const recordEnvelope = validatePostgrestRecordEnvelope(raw);
  if (!recordEnvelope.ok) {
    return { ok: false };
  }
  return { ok: true, data: recordEnvelope.data };
}

async function shouldRouteToListinglessV2(
  rateClient: AuthenticatedRateRequest['rateClient'],
  rawBody: unknown
): Promise<ListinglessV2RouteDecision> {
  if (!isPlainRecord(rawBody)) {
    return 'v1';
  }
  if (safeGetOwn(rawBody, 'formVersion') !== REVIEW_FORM_VERSION) {
    return 'v1';
  }
  const masterId = sanitizeRelationUuid(safeGetOwn(rawBody, 'masterProductId'));
  if (!masterId) {
    return 'v1';
  }

  try {
    const categoryResult =
      await getCachedPublishedMasterProductCategory(masterId);
    if (!safeIsAccessiblePlainRecord(categoryResult)) {
      return 'unavailable';
    }
    const publishedProp = safeReadOwnProp(categoryResult, 'published');
    const categoryProp = safeReadOwnProp(categoryResult, 'category');
    if (
      !publishedProp.ok ||
      !categoryProp.ok ||
      typeof publishedProp.value !== 'boolean'
    ) {
      return 'unavailable';
    }
    if (!publishedProp.value) {
      return 'v1';
    }
    const category = categoryProp.value;
    if (
      typeof category === 'string' &&
      category &&
      (isPlaceCategorySlug(category) || isOrganizationCategorySlug(category))
    ) {
      return 'v2';
    }

    const masterRes = await rateClient
      .from('master_products')
      .select('entity_type, min_price, merchant_count')
      .eq('id', masterId)
      .maybeSingle();
    const masterEnvelope = validateMasterProductMaybeSingleEnvelope(masterRes);
    if (!masterEnvelope.ok) {
      return 'unavailable';
    }
    const masterRow = masterEnvelope.data;
    if (!masterRow) {
      return 'v1';
    }

    const entityTypeProp = safeReadOwnProp(masterRow, 'entity_type');
    const minPriceProp = safeReadOwnProp(masterRow, 'min_price');
    const merchantCountProp = safeReadOwnProp(masterRow, 'merchant_count');
    if (!entityTypeProp.ok || !minPriceProp.ok || !merchantCountProp.ok) {
      return 'unavailable';
    }

    const entityType = entityTypeProp.value;
    if (entityType === 'organization' || entityType === 'place') {
      return 'v2';
    }
    const minPrice = minPriceProp.value;
    const merchantCount = merchantCountProp.value;
    const hasNoPrice =
      minPrice == null ||
      typeof minPrice !== 'number' ||
      !Number.isFinite(minPrice) ||
      minPrice <= 0;
    const hasNoMerchants =
      merchantCount == null ||
      typeof merchantCount !== 'number' ||
      !Number.isFinite(merchantCount) ||
      merchantCount <= 0;
    if (hasNoPrice && hasNoMerchants) {
      const productsRes = await rateClient
        .from('products')
        .select('id', { count: 'exact', head: true })
        .eq('cluster_id', masterId);
      const productsEnvelope = validatePostgrestCountEnvelope(productsRes);
      if (!productsEnvelope.ok) {
        return 'unavailable';
      }
      if (productsEnvelope.count === 0) {
        return 'v2';
      }
    }
    return 'v1';
  } catch (err) {
    log.error('shouldRouteToListinglessV2 lookup failed', {
      masterId,
      isRateDataUnavailable: safeIsRateDataUnavailableError(err),
      error: serializeError(err),
    });
    return 'unavailable';
  }
}

/**
 * The v2 path, behind NEXT_PUBLIC_RATE_REVIEW_FORM_V2 (DOS/Rate#1544) or
 * automatically enabled for listing-less / place / organization items (#2082).
 */
async function submitReviewV2(
  rateClient: AuthenticatedRateRequest['rateClient'],
  userId: string,
  rawBody: unknown
): Promise<NextResponse> {
  const parsed = SubmitReviewV2Schema.safeParse(rawBody);
  if (!parsed.success) {
    return NextResponse.json(
      {
        ok: false,
        error:
          parsed.error.issues[0]?.message || 'Dữ liệu đánh giá không hợp lệ.',
        code: 'INVALID_BODY',
      },
      { status: 400, headers: REVIEWS_POST_HEADERS }
    );
  }
  const body = parsed.data;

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
    if (
      !publishedProp.ok ||
      !categoryProp.ok ||
      typeof publishedProp.value !== 'boolean'
    ) {
      throw new Error('Invalid master product category lookup fields');
    }
    published = publishedProp.value;
    categorySlug =
      typeof categoryProp.value === 'string' ? categoryProp.value : null;
  } catch (err) {
    log.error('submitReviewV2 category lookup unavailable', {
      masterProductId: body.masterProductId,
      isRateDataUnavailable: safeIsRateDataUnavailableError(err),
      error: serializeError(err),
    });
    return reviewServiceUnavailableResponse();
  }
  if (!published) {
    return NextResponse.json(
      { ok: false, error: 'Product not found', code: 'NOT_FOUND' },
      { status: 404, headers: REVIEWS_POST_HEADERS }
    );
  }

  // The RPC refuses a category with no criteria list, or a product with
  // no category; say so here first.
  if (!categorySlug || !hasRatingCriteria(categorySlug)) {
    return NextResponse.json(
      {
        ok: false,
        error: 'Danh mục này chưa có tiêu chí chấm điểm.',
        code: 'INVALID_REVIEW',
        fieldErrors: [{ field: 'criteria', key: 'v2ErrCriterion' }],
      },
      { status: 400, headers: REVIEWS_POST_HEADERS }
    );
  }

  const checked = buildReviewV2Submission(categorySlug, body);
  if (!checked.ok) {
    return NextResponse.json(
      {
        ok: false,
        error: 'Đánh giá chưa hợp lệ, xem lại các ô được đánh dấu.',
        code: 'INVALID_REVIEW',
        fieldErrors: checked.fieldErrors,
      },
      { status: 400, headers: REVIEWS_POST_HEADERS }
    );
  }

  const result = await submitCommunityReviewV2(rateClient, checked.submission);
  if (!result.ok) {
    if (result.outage) {
      log.error('submit_community_review_v2 outage', {
        code: safeErrorField(result.error, 'code'),
        message: safeErrorField(result.error, 'message'),
      });
      return NextResponse.json(
        {
          ok: false,
          error:
            'Dịch vụ đánh giá tạm thời không khả dụng, vui lòng thử lại sau.',
          code: 'SERVICE_UNAVAILABLE',
        },
        { status: 503, headers: REVIEWS_POST_HEADERS }
      );
    }
    if (result.missing) {
      return NextResponse.json(
        {
          ok: false,
          error: 'Chức năng gửi đánh giá chưa sẵn sàng trên môi trường này.',
          code: 'REVIEWS_UNAVAILABLE',
        },
        { status: 503, headers: REVIEWS_POST_HEADERS }
      );
    }
    // A field the database refused: shown on that field of the form.
    const field =
      result.error?.code === '22023'
        ? reviewV2FieldFromRpcDetail(result.error.details)
        : null;
    if (field) {
      log.warn('submit_community_review_v2 rejected a field', { field });
      return NextResponse.json(
        {
          ok: false,
          error: 'Đánh giá chưa hợp lệ, xem lại các ô được đánh dấu.',
          code: 'INVALID_REVIEW',
          fieldErrors: [{ field, key: 'v2ErrRejected' }],
        },
        { status: 400, headers: REVIEWS_POST_HEADERS }
      );
    }
    if (
      result.error?.code === 'P0002' &&
      result.error.details === 'master_product_id'
    ) {
      return NextResponse.json(
        { ok: false, error: 'Product not found', code: 'NOT_FOUND' },
        { status: 404, headers: REVIEWS_POST_HEADERS }
      );
    }
    const rejection = result.error
      ? mapRpcRejection(result.error, REVIEW_RPC_REJECTIONS)
      : null;
    if (rejection?.status === 429) {
      return rateLimitExceededResponse(
        rejection.error,
        REVIEWS_POST_HEADERS,
        REVIEWS_POST_DAILY_WINDOW_SECONDS,
        {
          limit: REVIEWS_POST_DAILY_LIMIT,
          windowSeconds: REVIEWS_POST_DAILY_WINDOW_SECONDS,
        }
      );
    }
    if (rejection) {
      return NextResponse.json(
        { ok: false, error: rejection.error, code: rejection.code },
        { status: rejection.status, headers: REVIEWS_POST_HEADERS }
      );
    }
    log.error('submit_community_review_v2 failed', {
      code: safeErrorField(result.error, 'code'),
      message: safeErrorField(result.error, 'message'),
    });
    return NextResponse.json(
      {
        ok: false,
        error: 'Không thể lưu đánh giá lúc này.',
        code: 'PERSIST_FAILED',
      },
      { status: 502, headers: REVIEWS_POST_HEADERS }
    );
  }

  // This product's reviews and page only, not the whole catalogue
  // (DOS/Rate#1962, #2082). Run hybrid auto-moderation first so clean
  // reviews commit their verdict before cache revalidation (#4638).
  const v2ItemId =
    (isPlainRecord(result.record)
      ? sanitizeRelationUuid(safeGetOwn(result.record, 'item_id'))
      : null) || null;
  const submission = checked.submission;
  const initialReview: ReviewItem = buildReviewItemFromMutationRecord(
    result.record,
    {
      isV2: true,
      pros: submission.pros,
      cons: submission.cons,
      criterionPoints: submission.criterionPoints,
    }
  );
  const modResult = await autoModerateCommunityReview({
    reviewId: initialReview.id,
    review: initialReview,
    userId,
    masterProductId: body.masterProductId,
    itemId: v2ItemId,
    dbFlagVerdict:
      typeof safeGetOwn(result.record, 'flag_verdict') === 'string'
        ? (safeGetOwn(result.record, 'flag_verdict') as string)
        : null,
    dbFlagCategory:
      typeof safeGetOwn(result.record, 'flag_category') === 'string'
        ? (safeGetOwn(result.record, 'flag_category') as string)
        : null,
    dbReason:
      typeof safeGetOwn(result.record, 'reason') === 'string'
        ? (safeGetOwn(result.record, 'reason') as string)
        : null,
    rateClient,
  });

  if (!modResult.revalidated) {
    await revalidateSubmittedReview(
      rateClient,
      userId,
      body.masterProductId,
      undefined,
      v2ItemId
    );
  }

  return NextResponse.json(
    {
      ok: true,
      mode: 'supabase_rpc',
      review: modResult.review,
    },
    { headers: REVIEWS_POST_HEADERS }
  );
}
