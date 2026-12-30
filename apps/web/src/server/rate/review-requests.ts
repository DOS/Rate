import 'server-only';
import { randomBytes, randomUUID } from 'node:crypto';
import { NextResponse } from 'next/server';
import { getRateClient } from '@/lib/rate-api';
import { isPlainRecord } from '@/lib/client-guards';
import { createLogger } from '@/lib/logger';
import {
  isValidUuid,
  normalizeRequestSort,
  parseRequestSourceUrl,
  sanitizeRequestInput,
  type PublicReviewerProfileSummary,
  type ReviewRequestItem,
  type ReviewRequestSort,
  type ReviewRequestStatus,
} from '@/lib/review-requests-shared';
import {
  BoundedSlidingWindowRateLimiter,
  type RateLimitCheckResult,
} from './api-handler';
import { getPlacePhotosAdminClient } from './place-photos';
import {
  authenticateRateRequest,
  type AuthenticatedRateRequest,
  type RejectedRateRequest,
} from './request-auth';

export {
  MAX_REQUEST_BOUNTY,
  MAX_REQUEST_NOTE_LENGTH,
  MAX_REQUEST_TITLE_LENGTH,
  MAX_REQUEST_URL_LENGTH,
  MIN_REQUEST_BOUNTY,
  MIN_REQUEST_TITLE_LENGTH,
  REVIEW_REQUEST_SORTS,
  isValidUuid,
  normalizeRequestSort,
  parseRequestSourceUrl,
  sanitizeRequestInput,
  type ParsedRequestSourceUrl,
  type PublicReviewerProfileSummary,
  type ReviewRequestItem,
  type ReviewRequestSort,
  type ReviewRequestStatus,
  type SanitizeRequestInputResult,
  type SanitizedCreateReviewRequestInput,
} from '@/lib/review-requests-shared';

const log = createLogger('server.rate.review-requests');

const REVIEW_REQUEST_PUBLIC_COLUMNS =
  'id, requester_profile_id, item_id, requested_title, source_url, category_slug, question_note, bounty_rate, watcher_count, status, fulfilled_review_id, created_at';

const REVIEWER_PROFILE_PUBLIC_COLUMNS =
  'id, slug, display_name, rank_tier, level, identity_level';

const MISSING_SCHEMA_CODES = new Set([
  'PGRST205',
  'PGRST204',
  'PGRST200',
  '42P01',
  '42703',
  '42501',
]);

interface PostgrestLikeError {
  code?: unknown;
  status?: unknown;
  message?: unknown;
}

interface PostgrestLikeResult<T = unknown> {
  data: T | null;
  error: PostgrestLikeError | null;
  count?: number | null;
  status?: number | null;
}

interface PostgrestQueryBuilder {
  select: (
    columns: string,
    options?: { count?: 'exact' | 'planned' | 'estimated'; head?: boolean }
  ) => PostgrestQueryBuilder;
  insert: (values: Record<string, unknown>) => PostgrestQueryBuilder;
  update?: (values: Record<string, unknown>) => PostgrestQueryBuilder;
  delete: () => PostgrestQueryBuilder;
  eq: (column: string, value: unknown) => PostgrestQueryBuilder;
  gt: (column: string, value: unknown) => PostgrestQueryBuilder;
  in: (column: string, values: readonly unknown[]) => PostgrestQueryBuilder;
  order: (
    column: string,
    options?: { ascending?: boolean }
  ) => PostgrestQueryBuilder;
  limit: (count: number) => PostgrestQueryBuilder;
  maybeSingle: () => Promise<PostgrestLikeResult>;
  single: () => Promise<PostgrestLikeResult>;
  then: <TResult1 = PostgrestLikeResult, TResult2 = never>(
    onfulfilled?:
      ((value: PostgrestLikeResult) => TResult1 | PromiseLike<TResult1>) | null,
    onrejected?: ((reason: unknown) => TResult2 | PromiseLike<TResult2>) | null
  ) => Promise<TResult1 | TResult2>;
}

export interface ReviewRequestsSchemaClient {
  from: (table: string) => PostgrestQueryBuilder;
}

export interface ReviewRequestCallerUserMetadata {
  readonly email?: string | null;
  readonly email_confirmed_at?: string | null;
  readonly phone_confirmed_at?: string | null;
  readonly user_metadata?: Record<string, unknown> | null;
}

export interface ReviewRequestCaller {
  readonly userId: string;
  readonly email?: string | null;
  readonly user?: ReviewRequestCallerUserMetadata | null;
  /** Ignored for writes; mutations always execute via the server admin client. */
  readonly rateClient?: unknown;
}

export interface ReviewRequestsTestOverrides {
  adminClient?: ReviewRequestsSchemaClient | null;
  readClient?: ReviewRequestsSchemaClient | null;
  authenticate?: (
    request: Request,
    action: string,
    headers?: Record<string, string>
  ) => Promise<AuthenticatedRateRequest | RejectedRateRequest>;
}

const MAX_SLUG_PROVISION_ATTEMPTS = 5;
const PROFILE_DISPLAY_NAME_MAX = 80;
const PROFILE_SLUG_PREFIX_MAX = 32;
const CONTROL_CHARS_GLOBAL_RE = /\p{Cc}+/gu;
const HAS_LONE_SURROGATE_RE =
  /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;
const LONE_SURROGATE_GLOBAL_RE =
  /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g;
const UNSAFE_SLUG_PREFIXES = new Set([
  '__proto__',
  'proto',
  'constructor',
  'prototype',
  'rate-member',
]);

let testOverrides: ReviewRequestsTestOverrides | null = null;
const WRITE_CAPABILITY_CACHE_TTL_MS = 60_000;
let writeCapabilityCache: {
  readonly enabled: boolean;
  readonly expiresAt: number;
} | null = null;

export const REVIEW_REQUEST_CREATE_RATE_LIMIT = 10;
export const REVIEW_REQUEST_CREATE_WINDOW_SECONDS = 600;
export const REVIEW_REQUEST_WATCH_RATE_LIMIT = 30;
export const REVIEW_REQUEST_WATCH_WINDOW_SECONDS = 60;
export const REVIEW_REQUEST_MY_WATCHES_RATE_LIMIT = 60;
export const REVIEW_REQUEST_MY_WATCHES_WINDOW_SECONDS = 60;

function createReviewRequestCreateLimiter() {
  return new BoundedSlidingWindowRateLimiter({
    windowMs: REVIEW_REQUEST_CREATE_WINDOW_SECONDS * 1_000,
    maxRequests: REVIEW_REQUEST_CREATE_RATE_LIMIT,
    maxBuckets: 5_000,
  });
}

function createReviewRequestWatchLimiter() {
  return new BoundedSlidingWindowRateLimiter({
    windowMs: REVIEW_REQUEST_WATCH_WINDOW_SECONDS * 1_000,
    maxRequests: REVIEW_REQUEST_WATCH_RATE_LIMIT,
    maxBuckets: 5_000,
  });
}

function createReviewRequestMyWatchesLimiter() {
  return new BoundedSlidingWindowRateLimiter({
    windowMs: REVIEW_REQUEST_MY_WATCHES_WINDOW_SECONDS * 1_000,
    maxRequests: REVIEW_REQUEST_MY_WATCHES_RATE_LIMIT,
    maxBuckets: 5_000,
  });
}

let reviewRequestCreateLimiter = createReviewRequestCreateLimiter();
let reviewRequestWatchLimiter = createReviewRequestWatchLimiter();
let reviewRequestMyWatchesLimiter = createReviewRequestMyWatchesLimiter();

export function setReviewRequestsTestOverrides(
  overrides: ReviewRequestsTestOverrides | null
): void {
  testOverrides = overrides;
  writeCapabilityCache = null;
}

export function resetReviewRequestsTestOverrides(): void {
  testOverrides = null;
  writeCapabilityCache = null;
}

export function resetReviewRequestsRateLimitersForTests(): void {
  reviewRequestCreateLimiter = createReviewRequestCreateLimiter();
  reviewRequestWatchLimiter = createReviewRequestWatchLimiter();
  reviewRequestMyWatchesLimiter = createReviewRequestMyWatchesLimiter();
}

export function checkReviewRequestCreateRateLimit(
  userId: string
): RateLimitCheckResult & { retryAfterSeconds: number; windowSeconds: number } {
  const result = reviewRequestCreateLimiter.check(
    `review-request-create:${userId}`
  );
  return {
    ...result,
    retryAfterSeconds: result.resetSeconds,
    windowSeconds: REVIEW_REQUEST_CREATE_WINDOW_SECONDS,
  };
}

export function checkReviewRequestWatchRateLimit(
  userId: string
): RateLimitCheckResult & { retryAfterSeconds: number; windowSeconds: number } {
  const result = reviewRequestWatchLimiter.check(
    `review-request-watch:${userId}`
  );
  return {
    ...result,
    retryAfterSeconds: result.resetSeconds,
    windowSeconds: REVIEW_REQUEST_WATCH_WINDOW_SECONDS,
  };
}

export function checkReviewRequestMyWatchesRateLimit(
  userId: string
): RateLimitCheckResult & { retryAfterSeconds: number; windowSeconds: number } {
  const result = reviewRequestMyWatchesLimiter.check(
    `review-request-my-watches:${userId}`
  );
  return {
    ...result,
    retryAfterSeconds: result.resetSeconds,
    windowSeconds: REVIEW_REQUEST_MY_WATCHES_WINDOW_SECONDS,
  };
}

function safeIsResponse(value: unknown): value is Response {
  if (!value || typeof value !== 'object') return false;
  try {
    return value instanceof Response;
  } catch {
    return false;
  }
}

function buildSanitizedAuthFailureHeaders(
  headers?: Record<string, string>
): Record<string, string> {
  const safeHeaders: Record<string, string> = {};
  if (isSafePlainRecord(headers)) {
    try {
      for (const [key, value] of Object.entries(headers)) {
        const lower = key.toLowerCase();
        if (
          lower === '__proto__' ||
          lower === 'constructor' ||
          lower === 'prototype' ||
          lower === 'cache-control'
        ) {
          continue;
        }
        if (typeof value === 'string') {
          safeHeaders[key] = value;
        }
      }
    } catch {
      // Ignore throwing header entries and preserve private no-store fallback.
    }
  }
  safeHeaders['Cache-Control'] = 'private, no-store';
  return safeHeaders;
}

function buildAuthInternalErrorRejection(
  headers?: Record<string, string>
): RejectedRateRequest {
  return {
    ok: false,
    response: NextResponse.json(
      {
        ok: false,
        code: 'INTERNAL_ERROR',
        error: 'Internal server error',
      },
      {
        status: 500,
        headers: buildSanitizedAuthFailureHeaders(headers),
      }
    ),
  };
}

function isAnonymousAuthUser(
  user: unknown
): { readonly ok: true; readonly anonymous: boolean } | { readonly ok: false } {
  if (!isSafePlainRecord(user)) {
    return { ok: false };
  }
  const prop = safeReadOwnEnvelopeProp(user, 'is_anonymous');
  if (!prop.ok) {
    return { ok: false };
  }
  if (!prop.present || prop.value === undefined || prop.value === null) {
    return { ok: true, anonymous: false };
  }
  if (typeof prop.value !== 'boolean') {
    return { ok: false };
  }
  return { ok: true, anonymous: prop.value };
}

export async function authenticateReviewRequestUser(
  request: Request,
  action: string,
  headers?: Record<string, string>
): Promise<AuthenticatedRateRequest | RejectedRateRequest> {
  let rawAuth: unknown;
  try {
    rawAuth = testOverrides?.authenticate
      ? await testOverrides.authenticate(request, action, headers)
      : await authenticateRateRequest(request, action, headers);
  } catch {
    log.warn('authenticateReviewRequestUser auth provider threw');
    return buildAuthInternalErrorRejection(headers);
  }

  if (!isSafePlainRecord(rawAuth)) {
    log.warn('authenticateReviewRequestUser malformed auth envelope', {
      malformed: true,
    });
    return buildAuthInternalErrorRejection(headers);
  }

  const okProp = safeReadOwnEnvelopeProp(rawAuth, 'ok');
  if (!okProp.ok || !okProp.present || typeof okProp.value !== 'boolean') {
    log.warn('authenticateReviewRequestUser unreadable auth ok field', {
      malformed: true,
    });
    return buildAuthInternalErrorRejection(headers);
  }

  if (!okProp.value) {
    const responseProp = safeReadOwnEnvelopeProp(rawAuth, 'response');
    if (
      !responseProp.ok ||
      !responseProp.present ||
      !safeIsResponse(responseProp.value)
    ) {
      log.warn('authenticateReviewRequestUser malformed rejection response', {
        malformed: true,
      });
      return buildAuthInternalErrorRejection(headers);
    }
    return {
      ok: false,
      response: responseProp.value as NextResponse,
    };
  }

  const userIdProp = safeReadOwnEnvelopeProp(rawAuth, 'userId');
  const emailProp = safeReadOwnEnvelopeProp(rawAuth, 'email');
  const userProp = safeReadOwnEnvelopeProp(rawAuth, 'user');
  const rateClientProp = safeReadOwnEnvelopeProp(rawAuth, 'rateClient');
  if (
    !userIdProp.ok ||
    !userIdProp.present ||
    typeof userIdProp.value !== 'string' ||
    !userIdProp.value.trim() ||
    !emailProp.ok ||
    (emailProp.present &&
      emailProp.value !== null &&
      emailProp.value !== undefined &&
      typeof emailProp.value !== 'string') ||
    !userProp.ok ||
    !userProp.present ||
    !rateClientProp.ok
  ) {
    log.warn('authenticateReviewRequestUser malformed authenticated payload', {
      malformed: true,
    });
    return buildAuthInternalErrorRejection(headers);
  }

  const anonCheck = isAnonymousAuthUser(userProp.value);
  if (!anonCheck.ok) {
    log.warn('authenticateReviewRequestUser malformed auth user object', {
      malformed: true,
    });
    return buildAuthInternalErrorRejection(headers);
  }

  if (anonCheck.anonymous) {
    return {
      ok: false,
      response: NextResponse.json(
        {
          ok: false,
          code: 'ANONYMOUS_NOT_ALLOWED',
          error: `Sign in with a full Rate account to ${action}.`,
        },
        {
          status: 403,
          headers: buildSanitizedAuthFailureHeaders(headers),
        }
      ),
    };
  }

  return {
    ok: true,
    userId: userIdProp.value,
    email: typeof emailProp.value === 'string' ? emailProp.value : null,
    user: userProp.value as unknown as AuthenticatedRateRequest['user'],
    rateClient: rateClientProp.value as AuthenticatedRateRequest['rateClient'],
  };
}

export function getReviewRequestsAdminClient(): ReviewRequestsSchemaClient | null {
  if (testOverrides && 'adminClient' in testOverrides) {
    return testOverrides.adminClient ?? null;
  }
  const baseAdmin = getPlacePhotosAdminClient();
  if (!baseAdmin) return null;
  return asSchemaClient(baseAdmin.schema('rate'));
}

export interface ReviewRequestsWriteAvailabilityResult {
  readonly enabled: boolean;
  readonly degraded: boolean;
}

const NON_OUTAGE_WRITE_PROBE_CODES = new Set([
  'PGRST205',
  'PGRST204',
  'PGRST200',
  'PGRST301',
  'PGRST302',
  'PGRST303',
  '42P01',
  '42703',
  '42501',
  '401',
  '403',
  '404',
]);

function safeReadErrorProp(error: unknown, key: string): unknown {
  if (!error || typeof error !== 'object') return undefined;
  try {
    return (error as Record<string, unknown>)[key];
  } catch {
    return undefined;
  }
}

function isOutageHttpStatus(raw: unknown): boolean {
  let num: number;
  if (typeof raw === 'number') {
    if (!Number.isFinite(raw)) return false;
    num = raw;
  } else if (typeof raw === 'string') {
    const parsed = parseEnvelopeHttpStatus(raw);
    if (!parsed.ok || parsed.status === null) return false;
    num = parsed.status;
  } else {
    return false;
  }
  return (
    num === 0 ||
    num === 204 ||
    num === 205 ||
    num === 429 ||
    num < 200 ||
    num >= 500 ||
    (num >= 300 && num < 400)
  );
}

function resolveCombinedHttpStatus(
  errorStatus: unknown,
  responseStatus: unknown
): number {
  const errNum =
    typeof errorStatus === 'number' && Number.isFinite(errorStatus)
      ? errorStatus
      : 0;
  const resNum =
    typeof responseStatus === 'number' && Number.isFinite(responseStatus)
      ? responseStatus
      : 0;
  if (errNum >= 500) return errNum;
  if (resNum >= 500) return resNum;
  return errNum > 0 ? errNum : resNum;
}

export type ReviewRequestPostgrestEnvelopeValidation<
  TData = unknown,
  TCount extends number | null = number | null,
> =
  | {
      readonly ok: true;
      readonly data: TData;
      readonly count: TCount;
      readonly status: number | null;
    }
  | {
      readonly ok: false;
      readonly error: unknown;
      readonly status: number | null;
      readonly malformed: boolean;
      readonly errorLessNon2xx: boolean;
    };

type ReviewRequestPostgrestEnvelopeFailure = Extract<
  ReviewRequestPostgrestEnvelopeValidation<unknown, number | null>,
  { readonly ok: false }
>;

function safeCheckEnvelopeArray(
  value: unknown
): { readonly ok: true; readonly isArray: boolean } | { readonly ok: false } {
  try {
    return { ok: true, isArray: Array.isArray(value) };
  } catch {
    return { ok: false };
  }
}

function isSafePlainRecord(value: unknown): value is Record<string, unknown> {
  if (!isPlainRecord(value)) return false;
  try {
    return !Object.hasOwn(value, '__proto__');
  } catch {
    return false;
  }
}

function validatePlainRecordArray(
  raw: unknown
):
  | { readonly ok: true; readonly rows: Record<string, unknown>[] }
  | { readonly ok: false } {
  const arrCheck = safeCheckEnvelopeArray(raw);
  if (!arrCheck.ok || !arrCheck.isArray) {
    return { ok: false };
  }
  const arr = raw as readonly unknown[];
  let length: number;
  try {
    const rawLen = arr.length;
    if (
      typeof rawLen !== 'number' ||
      !Number.isSafeInteger(rawLen) ||
      rawLen < 0
    ) {
      return { ok: false };
    }
    length = rawLen;
  } catch {
    return { ok: false };
  }
  const rows: Record<string, unknown>[] = [];
  for (let i = 0; i < length; i += 1) {
    const key = String(i);
    let present: boolean;
    let entry: unknown;
    try {
      present = Object.hasOwn(arr, key);
      entry = present ? arr[i] : undefined;
    } catch {
      return { ok: false };
    }
    if (!present || !isSafePlainRecord(entry)) {
      return { ok: false };
    }
    rows.push(entry);
  }
  return { ok: true, rows };
}

function safeReadOwnEnvelopeProp(
  obj: object,
  key: string
):
  | { readonly ok: true; readonly present: boolean; readonly value: unknown }
  | { readonly ok: false } {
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

function safeReadRowStringProp(
  row: Record<string, unknown>,
  key: string
): { readonly ok: true; readonly value: string } | { readonly ok: false } {
  const prop = safeReadOwnEnvelopeProp(row, key);
  if (!prop.ok || !prop.present || typeof prop.value !== 'string') {
    return { ok: false };
  }
  const trimmed = prop.value.trim();
  if (!trimmed) {
    return { ok: false };
  }
  return { ok: true, value: trimmed };
}

function parseEnvelopeHttpStatus(raw: unknown): {
  readonly ok: boolean;
  readonly status: number | null;
} {
  if (raw === undefined) {
    return { ok: true, status: null };
  }
  if (typeof raw === 'number') {
    if (Object.is(raw, -0)) {
      return { ok: false, status: null };
    }
    if (raw === 0) {
      return { ok: true, status: 0 };
    }
    if (!Number.isInteger(raw) || raw < 100 || raw >= 600) {
      return { ok: false, status: null };
    }
    return { ok: true, status: raw };
  }
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (trimmed === '0') {
      return { ok: true, status: 0 };
    }
    if (/^\d{3}$/.test(trimmed)) {
      const parsed = Number(trimmed);
      if (parsed >= 100 && parsed < 600) {
        return { ok: true, status: parsed };
      }
    }
    return { ok: false, status: null };
  }
  return { ok: false, status: null };
}

function isPoisonedNonOutageEnvelopeError(error: unknown): boolean {
  return (
    isMissingReviewRequestsSchemaError(error) ||
    isNonOutageWriteCapabilityProbeError(error) ||
    isUniqueViolationError(error) ||
    isForeignKeyViolationError(error)
  );
}

/**
 * Self-contained PostgREST envelope validator for review-request queries and
 * mutations. Preserves compatibility when `status` is `undefined` in unit-test
 * mocks, rejects non-plain envelopes and rows (including `Date`, `Map`,
 * `RegExp`, custom class instances, objects with own `__proto__`, sparse
 * arrays, revoked proxies, and throwing getters), invalid/non-integer/NaN/`-0`
 * statuses, transport-failure `status: 0`, HTTP `1xx` (`< 200`), HTTP `204` on
 * reads/returning/count queries or error-bearing writes (allowing error-less
 * `204` only on non-returning mutations with `expectArray: null`), HTTP `205`,
 * HTTP `3xx` (`300-399`), HTTP `429`, HTTP `>= 500`, error-less `4xx`,
 * non-null `error`, and malformed `data`/`count` shapes.
 */
export function validateReviewRequestPostgrestEnvelope(
  raw: unknown,
  options: { readonly expectArray: true }
): ReviewRequestPostgrestEnvelopeValidation<unknown[]>;
export function validateReviewRequestPostgrestEnvelope(
  raw: unknown,
  options: { readonly expectArray: false }
): ReviewRequestPostgrestEnvelopeValidation<Record<string, unknown> | null>;
export function validateReviewRequestPostgrestEnvelope(
  raw: unknown,
  options: { readonly expectArray: null }
): ReviewRequestPostgrestEnvelopeValidation<
  unknown[] | Record<string, unknown> | null
>;
export function validateReviewRequestPostgrestEnvelope(
  raw: unknown,
  options: { readonly expectCount: true }
): ReviewRequestPostgrestEnvelopeValidation<null, number>;
export function validateReviewRequestPostgrestEnvelope(
  raw: unknown,
  options:
    { readonly expectArray: boolean | null } | { readonly expectCount: true }
): ReviewRequestPostgrestEnvelopeValidation<
  unknown[] | Record<string, unknown> | null,
  number | null
> {
  if (!isSafePlainRecord(raw)) {
    return {
      ok: false,
      error: new Error('Malformed PostgREST response envelope.'),
      status: null,
      malformed: true,
      errorLessNon2xx: false,
    };
  }

  const statusProp = safeReadOwnEnvelopeProp(raw, 'status');
  const errorProp = safeReadOwnEnvelopeProp(raw, 'error');
  const dataProp = safeReadOwnEnvelopeProp(raw, 'data');
  const countProp = safeReadOwnEnvelopeProp(raw, 'count');
  if (!statusProp.ok || !errorProp.ok || !dataProp.ok || !countProp.ok) {
    return {
      ok: false,
      error: new Error('Unreadable PostgREST response envelope.'),
      status: null,
      malformed: true,
      errorLessNon2xx: false,
    };
  }

  if (!dataProp.present && !errorProp.present && !countProp.present) {
    return {
      ok: false,
      error: new Error('Empty PostgREST response envelope.'),
      status: null,
      malformed: true,
      errorLessNon2xx: false,
    };
  }

  const parsedStatus = parseEnvelopeHttpStatus(
    statusProp.present ? statusProp.value : undefined
  );
  if (!parsedStatus.ok) {
    return {
      ok: false,
      error: new Error('Invalid PostgREST HTTP status.'),
      status: null,
      malformed: true,
      errorLessNon2xx: false,
    };
  }

  const status = parsedStatus.status;
  const rawError = errorProp.present ? errorProp.value : null;
  const hasError = rawError !== null && rawError !== undefined;
  const isExpectCount =
    'expectCount' in options && options.expectCount === true;
  const expectArray = 'expectArray' in options ? options.expectArray : null;

  if (status === 0) {
    return {
      ok: false,
      error:
        hasError && !isPoisonedNonOutageEnvelopeError(rawError)
          ? rawError
          : new Error('PostgREST transport failure (HTTP 0).'),
      status: 0,
      malformed: false,
      errorLessNon2xx: !hasError,
    };
  }

  if (status !== null && status < 200) {
    return {
      ok: false,
      error:
        hasError && !isPoisonedNonOutageEnvelopeError(rawError)
          ? rawError
          : new Error(`PostgREST upstream returned HTTP ${status}.`),
      status,
      malformed: false,
      errorLessNon2xx: !hasError,
    };
  }

  if (status === 204 && (isExpectCount || expectArray !== null || hasError)) {
    return {
      ok: false,
      error:
        hasError && !isPoisonedNonOutageEnvelopeError(rawError)
          ? rawError
          : new Error('PostgREST upstream returned HTTP 204.'),
      status: 204,
      malformed: false,
      errorLessNon2xx: !hasError,
    };
  }

  if (status === 205) {
    return {
      ok: false,
      error:
        hasError && !isPoisonedNonOutageEnvelopeError(rawError)
          ? rawError
          : new Error('PostgREST upstream returned HTTP 205.'),
      status: 205,
      malformed: false,
      errorLessNon2xx: !hasError,
    };
  }

  if (status !== null && status >= 300 && status < 400) {
    return {
      ok: false,
      error:
        hasError && !isPoisonedNonOutageEnvelopeError(rawError)
          ? rawError
          : new Error(`PostgREST upstream returned HTTP ${status}.`),
      status,
      malformed: false,
      errorLessNon2xx: !hasError,
    };
  }

  if (status === 429) {
    return {
      ok: false,
      error:
        hasError && !isPoisonedNonOutageEnvelopeError(rawError)
          ? rawError
          : new Error('PostgREST upstream returned HTTP 429.'),
      status: 429,
      malformed: false,
      errorLessNon2xx: !hasError,
    };
  }

  if (status !== null && status >= 500) {
    return {
      ok: false,
      error:
        hasError && !isPoisonedNonOutageEnvelopeError(rawError)
          ? rawError
          : new Error(`PostgREST upstream returned HTTP ${status}.`),
      status,
      malformed: false,
      errorLessNon2xx: !hasError,
    };
  }

  if (hasError) {
    return {
      ok: false,
      error: rawError,
      status,
      malformed: false,
      errorLessNon2xx: false,
    };
  }

  if (status !== null && (status < 200 || status >= 300)) {
    return {
      ok: false,
      error: new Error(`PostgREST upstream returned HTTP ${status}.`),
      status,
      malformed: false,
      errorLessNon2xx: true,
    };
  }

  if (isExpectCount) {
    const rawCount = countProp.present ? countProp.value : null;
    if (
      typeof rawCount !== 'number' ||
      !Number.isSafeInteger(rawCount) ||
      rawCount < 0
    ) {
      return {
        ok: false,
        error: new Error('Invalid count in PostgREST response envelope.'),
        status,
        malformed: true,
        errorLessNon2xx: false,
      };
    }
    if (dataProp.present && dataProp.value !== null) {
      const validatedRows = validatePlainRecordArray(dataProp.value);
      if (!validatedRows.ok) {
        return {
          ok: false,
          error: new Error(
            'Unexpected data shape in PostgREST count envelope.'
          ),
          status,
          malformed: true,
          errorLessNon2xx: false,
        };
      }
    }
    return {
      ok: true,
      data: null,
      count: rawCount === 0 ? 0 : rawCount,
      status,
    };
  }

  let count: number | null = null;
  if (
    countProp.present &&
    countProp.value !== null &&
    countProp.value !== undefined
  ) {
    if (
      typeof countProp.value !== 'number' ||
      !Number.isSafeInteger(countProp.value) ||
      countProp.value < 0
    ) {
      return {
        ok: false,
        error: new Error('Invalid count in PostgREST response envelope.'),
        status,
        malformed: true,
        errorLessNon2xx: false,
      };
    }
    count = countProp.value === 0 ? 0 : countProp.value;
  }

  if (!dataProp.present) {
    // Allow `{ error: null }` on non-returning mutations (`expectArray: null`),
    // which PostgREST / supabase-js mocks may emit without a `data` key.
    if (expectArray === null && errorProp.present) {
      return {
        ok: true,
        data: null,
        count,
        status,
      };
    }
    return {
      ok: false,
      error: new Error('Missing data field in PostgREST response envelope.'),
      status,
      malformed: true,
      errorLessNon2xx: false,
    };
  }

  if (expectArray === true) {
    const validatedRows = validatePlainRecordArray(dataProp.value);
    if (!validatedRows.ok) {
      return {
        ok: false,
        error: new Error('Expected array data in PostgREST response envelope.'),
        status,
        malformed: true,
        errorLessNon2xx: false,
      };
    }
    return {
      ok: true,
      data: validatedRows.rows,
      count,
      status,
    };
  }

  if (dataProp.value === null) {
    return {
      ok: true,
      data: null,
      count,
      status,
    };
  }

  if (expectArray === null) {
    const singleDataArrayCheck = safeCheckEnvelopeArray(dataProp.value);
    if (!singleDataArrayCheck.ok) {
      return {
        ok: false,
        error: new Error(
          'Expected object or null data in PostgREST response envelope.'
        ),
        status,
        malformed: true,
        errorLessNon2xx: false,
      };
    }
    if (singleDataArrayCheck.isArray) {
      const validatedRows = validatePlainRecordArray(dataProp.value);
      if (!validatedRows.ok) {
        return {
          ok: false,
          error: new Error(
            'Expected array of plain records in PostgREST response envelope.'
          ),
          status,
          malformed: true,
          errorLessNon2xx: false,
        };
      }
      return {
        ok: true,
        data: validatedRows.rows,
        count,
        status,
      };
    }
    if (!isSafePlainRecord(dataProp.value)) {
      return {
        ok: false,
        error: new Error(
          'Expected object or null data in PostgREST response envelope.'
        ),
        status,
        malformed: true,
        errorLessNon2xx: false,
      };
    }
    return {
      ok: true,
      data: dataProp.value,
      count,
      status,
    };
  }

  if (!isSafePlainRecord(dataProp.value)) {
    return {
      ok: false,
      error: new Error(
        'Expected object or null data in PostgREST response envelope.'
      ),
      status,
      malformed: true,
      errorLessNon2xx: false,
    };
  }

  return {
    ok: true,
    data: dataProp.value,
    count,
    status,
  };
}

function isOutageEnvelopeFailure(
  envelope: ReviewRequestPostgrestEnvelopeFailure
): boolean {
  return (
    envelope.malformed ||
    envelope.errorLessNon2xx ||
    (envelope.status !== null && isOutageHttpStatus(envelope.status)) ||
    isOutageHttpStatus(safeReadErrorProp(envelope.error, 'status'))
  );
}

function isMissingReviewRequestsSchemaEnvelopeFailure(
  envelope: ReviewRequestPostgrestEnvelopeFailure
): boolean {
  if (isOutageEnvelopeFailure(envelope)) {
    return false;
  }
  return isMissingReviewRequestsSchemaError(envelope.error, envelope.status);
}

function isUniqueViolationEnvelopeFailure(
  envelope: ReviewRequestPostgrestEnvelopeFailure
): boolean {
  if (isOutageEnvelopeFailure(envelope)) {
    return false;
  }
  return isUniqueViolationError(envelope.error);
}

function isForeignKeyViolationEnvelopeFailure(
  envelope: ReviewRequestPostgrestEnvelopeFailure
): boolean {
  if (isOutageEnvelopeFailure(envelope)) {
    return false;
  }
  return isForeignKeyViolationError(envelope.error);
}

function buildEnvelopeFailureLogMeta(
  envelope: ReviewRequestPostgrestEnvelopeFailure
): Record<string, unknown> {
  const code = safeReadErrorProp(envelope.error, 'code');
  const meta: Record<string, unknown> = {};
  if (code !== undefined) {
    meta.code = code;
  }
  if (envelope.status !== null) {
    meta.status = envelope.status;
  }
  if (envelope.malformed) {
    meta.malformed = true;
  }
  if (code === 'AUX_QUERY_THREW') {
    const msg = safeReadErrorProp(envelope.error, 'message');
    if (typeof msg === 'string') {
      meta.error = msg;
    }
  }
  return meta;
}

function isNonOutageWriteCapabilityProbeError(
  error: unknown,
  responseStatus?: unknown
): boolean {
  if (!error || typeof error !== 'object') return false;
  const errStatus = safeReadErrorProp(error, 'status');
  if (isOutageHttpStatus(errStatus) || isOutageHttpStatus(responseStatus)) {
    return false;
  }
  const status = resolveCombinedHttpStatus(errStatus, responseStatus);
  if (status >= 500) {
    return false;
  }
  // Revoked, rotated, or invalid admin credentials (HTTP 401/403) are
  // deterministic auth failures, never transient DB outages, even when
  // PostgREST returns a JWT code (e.g. PGRST301) or code-less gateway body.
  if (status === 401 || status === 403) {
    return true;
  }
  const codeField = safeReadErrorProp(error, 'code');
  const rawCode =
    typeof codeField === 'string' ? codeField.trim().toUpperCase() : '';
  if (rawCode.length > 0) {
    return NON_OUTAGE_WRITE_PROBE_CODES.has(rawCode);
  }
  if (status === 404) {
    return true;
  }
  const msgField = safeReadErrorProp(error, 'message');
  const message = typeof msgField === 'string' ? msgField.toLowerCase() : '';
  return (
    message.includes('could not find the table') ||
    ((message.includes('relation') ||
      message.includes('table') ||
      message.includes('column')) &&
      message.includes('does not exist'))
  );
}

/**
 * Status-bearing companion to `isReviewRequestsWriteAvailable` that separates
 * deterministic config/schema/permission unavailability (`degraded: false`)
 * from transient DB/network probe outages (`degraded: true`) and never poisons
 * the in-memory capability cache with transient failures.
 */
export async function getReviewRequestsWriteAvailabilityResult(deps?: {
  client?: ReviewRequestsSchemaClient | null;
  bypassCache?: boolean;
}): Promise<ReviewRequestsWriteAvailabilityResult> {
  const canUseCache =
    deps?.client === undefined && !deps?.bypassCache && testOverrides === null;

  const now = Date.now();
  if (
    canUseCache &&
    writeCapabilityCache &&
    writeCapabilityCache.expiresAt > now
  ) {
    return { enabled: writeCapabilityCache.enabled, degraded: false };
  }

  const adminClient =
    deps?.client !== undefined ? deps.client : getReviewRequestsAdminClient();
  if (!adminClient) {
    return { enabled: false, degraded: false };
  }

  try {
    const res = await adminClient
      .from('reviewer_profile_bindings')
      .select('profile_id')
      .limit(1);
    const envelope = validateReviewRequestPostgrestEnvelope(res, {
      expectArray: true,
    });
    if (envelope.ok) {
      if (canUseCache) {
        writeCapabilityCache = {
          enabled: true,
          expiresAt: now + WRITE_CAPABILITY_CACHE_TTL_MS,
        };
      }
      return { enabled: true, degraded: false };
    }
    if (
      !isOutageEnvelopeFailure(envelope) &&
      isNonOutageWriteCapabilityProbeError(envelope.error, envelope.status)
    ) {
      if (canUseCache) {
        writeCapabilityCache = {
          enabled: false,
          expiresAt: now + WRITE_CAPABILITY_CACHE_TTL_MS,
        };
      }
      return { enabled: false, degraded: false };
    }
    // Transient DB/network failure or unexpected response shape: do not cache
    // `false` so subsequent probes recover immediately once the outage clears.
    return { enabled: false, degraded: true };
  } catch (err) {
    if (isNonOutageWriteCapabilityProbeError(err)) {
      if (canUseCache) {
        writeCapabilityCache = {
          enabled: false,
          expiresAt: now + WRITE_CAPABILITY_CACHE_TTL_MS,
        };
      }
      return { enabled: false, degraded: false };
    }
    return { enabled: false, degraded: true };
  }
}

/**
 * Verifies with a short-TTL cached, non-mutating bounded GET probe using the
 * actual server admin (`service_role`) credentials that `reviewer_profile_bindings`
 * is reachable before SSR displays the review request form. Fails closed (`false`)
 * if admin credentials are missing, revoked, or the binding table is unavailable.
 */
export async function isReviewRequestsWriteAvailable(deps?: {
  client?: ReviewRequestsSchemaClient | null;
  bypassCache?: boolean;
}): Promise<boolean> {
  const { enabled } = await getReviewRequestsWriteAvailabilityResult(deps);
  return enabled;
}

export interface ListReviewRequestsOptions {
  readonly sort?: unknown;
  readonly limit?: unknown;
  readonly client?: unknown;
}

export interface ListReviewRequestsResult {
  readonly ok: true;
  readonly requests: readonly ReviewRequestItem[];
  readonly totalOpenCount: number;
  readonly topRespondents: readonly PublicReviewerProfileSummary[];
  readonly schemaReady: boolean;
  readonly degraded: boolean;
  readonly primaryReadFailed?: boolean;
  readonly sort: ReviewRequestSort;
}

export type CreateReviewRequestResult =
  | {
      readonly ok: true;
      readonly request: ReviewRequestItem;
      readonly watching: boolean;
    }
  | {
      readonly ok: false;
      readonly status: 400 | 401 | 403 | 503;
      readonly code: string;
      readonly error: string;
    };

export type ListCallerWatchedRequestIdsResult =
  | { readonly ok: true; readonly watchedIds: readonly string[] }
  | {
      readonly ok: false;
      readonly status: 400 | 401 | 503;
      readonly code: string;
      readonly error: string;
    };

export type ToggleReviewRequestWatchResult =
  | {
      readonly ok: true;
      readonly requestId: string;
      readonly watching: boolean;
      readonly watcherCount: number | null;
    }
  | {
      readonly ok: false;
      readonly status: 400 | 401 | 403 | 404 | 503;
      readonly code: string;
      readonly error: string;
    };

type ResolveCallerProfileResult =
  | { readonly ok: true; readonly profileId: string }
  | {
      readonly ok: false;
      readonly status: 403 | 503;
      readonly code: string;
      readonly error: string;
    };

function isUniqueViolationError(error: unknown): boolean {
  const code = safeReadErrorProp(error, 'code');
  return typeof code === 'string' && code.trim() === '23505';
}

function isForeignKeyViolationError(error: unknown): boolean {
  const code = safeReadErrorProp(error, 'code');
  return typeof code === 'string' && code.trim() === '23503';
}

function cleanPlainText(raw: string, maxLen: number): string {
  const sliced = raw
    .replace(CONTROL_CHARS_GLOBAL_RE, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, maxLen);
  const noSurrogates = HAS_LONE_SURROGATE_RE.test(sliced)
    ? sliced.replace(LONE_SURROGATE_GLOBAL_RE, '')
    : sliced;
  return noSurrogates.trim();
}

function collectCallerEmailLocalVariants(
  caller: Pick<ReviewRequestCaller, 'email' | 'user'>
): ReadonlySet<string> {
  const variants = new Set<string>();
  const rawEmails = [caller.email, caller.user?.email];
  for (const raw of rawEmails) {
    if (typeof raw !== 'string') continue;
    const trimmed = raw.trim().toLowerCase();
    const atIdx = trimmed.indexOf('@');
    if (atIdx <= 0) continue;
    const local = trimmed.slice(0, atIdx);
    const base = local.includes('+')
      ? local.slice(0, local.indexOf('+'))
      : local;
    for (const part of [local, base]) {
      const cleaned = cleanPlainText(
        part,
        PROFILE_DISPLAY_NAME_MAX
      ).toLowerCase();
      if (cleaned) variants.add(cleaned);
      const spaced = cleanPlainText(
        part.replace(/[._-]+/g, ' '),
        PROFILE_DISPLAY_NAME_MAX
      ).toLowerCase();
      if (spaced) variants.add(spaced);
    }
  }
  return variants;
}

/**
 * Derives a PII-safe public display_name for auto-provisioned baseline profiles.
 * Uses only explicit non-email public name metadata (`display_name`, `full_name`,
 * `name`). Rejects email-shaped values AND values matching the caller's email
 * local part (since signup helpers can default `full_name` to the email local
 * part, which may be a phone number or employee ID); falls back to `'Rate Member'`.
 */
export function deriveBaselineReviewerDisplayName(
  caller: Pick<ReviewRequestCaller, 'email' | 'user'>
): string {
  const emailLocalVariants = collectCallerEmailLocalVariants(caller);
  const meta = caller.user?.user_metadata;
  if (meta && typeof meta === 'object' && !Array.isArray(meta)) {
    for (const key of ['display_name', 'full_name', 'name']) {
      const candidate = Object.prototype.hasOwnProperty.call(meta, key)
        ? meta[key]
        : undefined;
      if (typeof candidate !== 'string') continue;
      if (candidate.includes('@')) continue;
      const cleaned = cleanPlainText(candidate, PROFILE_DISPLAY_NAME_MAX);
      if (cleaned.length < 2) continue;
      const normalizedKey = cleaned.toLowerCase();
      const spacedKey = cleanPlainText(
        cleaned.replace(/[._-]+/g, ' '),
        PROFILE_DISPLAY_NAME_MAX
      ).toLowerCase();
      if (
        emailLocalVariants.has(normalizedKey) ||
        emailLocalVariants.has(spacedKey)
      ) {
        continue;
      }
      return cleaned;
    }
  }

  return 'Rate Member';
}

/**
 * Generates a unique, constraint-compliant, PII-safe reviewer profile slug
 * (`^[a-z0-9]+(?:-[a-z0-9]+)*$`, <= 80 chars) without embedding `user_id` or email.
 */
export function buildBaselineReviewerSlug(displayName: string): string {
  const ascii = displayName
    .replace(/[đĐ]/g, 'd')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .replace(/-{2,}/g, '-')
    .slice(0, PROFILE_SLUG_PREFIX_MAX)
    .replace(/-+$/g, '');

  const prefix = !ascii || UNSAFE_SLUG_PREFIXES.has(ascii) ? 'member' : ascii;
  const suffix = randomBytes(4).toString('hex');
  return `${prefix}-${suffix}`;
}

function parseOptionalIsoTimestamp(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 64) return null;
  const parsed = Date.parse(trimmed);
  return Number.isFinite(parsed) ? new Date(parsed).toISOString() : null;
}

/**
 * Server-only helper for authenticated write mutations (`createReviewRequest`,
 * `toggleReviewRequestWatch`). Uses the server admin (`service_role`) client
 * strictly scoped to `caller.userId`, and auto-provisions a baseline
 * `rate_member` profile + binding on first write with race-safe `23505` recovery.
 * Never called from public GET/SSR reads, and `user_id` /
 * `reviewer_profile_bindings` are never returned to callers.
 */
async function resolveCallerProfileId(
  adminClient: ReviewRequestsSchemaClient,
  caller: Pick<ReviewRequestCaller, 'userId' | 'email' | 'user'>
): Promise<ResolveCallerProfileResult> {
  const normalizedUserId =
    typeof caller.userId === 'string' ? caller.userId.trim() : '';
  if (!normalizedUserId) {
    return {
      ok: false,
      status: 403,
      code: 'PROFILE_REQUIRED',
      error: 'A reviewer profile is required to perform this action.',
    };
  }

  const lookupExistingBinding = async (): Promise<
    | { readonly kind: 'found'; readonly profileId: string }
    | { readonly kind: 'missing' }
    | { readonly kind: 'error'; readonly response: ResolveCallerProfileResult }
  > => {
    const bindingRes = await adminClient
      .from('reviewer_profile_bindings')
      .select('profile_id')
      .eq('user_id', normalizedUserId)
      .maybeSingle();

    const bindingEnvelope = validateReviewRequestPostgrestEnvelope(bindingRes, {
      expectArray: false,
    });
    if (!bindingEnvelope.ok) {
      if (isMissingReviewRequestsSchemaEnvelopeFailure(bindingEnvelope)) {
        return {
          kind: 'error',
          response: {
            ok: false,
            status: 503,
            code: 'SCHEMA_NOT_READY',
            error:
              'Review requests are temporarily unavailable while database migration is rolling out.',
          },
        };
      }
      log.warn(
        'resolveCallerProfileId lookup error',
        buildEnvelopeFailureLogMeta(bindingEnvelope)
      );
      return {
        kind: 'error',
        response: {
          ok: false,
          status: 503,
          code: 'WRITE_UNAVAILABLE',
          error:
            'Unable to verify reviewer profile right now. Please try again.',
        },
      };
    }

    if (bindingEnvelope.data === null) {
      return { kind: 'missing' };
    }

    const profileIdProp = safeReadRowStringProp(
      bindingEnvelope.data,
      'profile_id'
    );
    if (!profileIdProp.ok) {
      log.warn('resolveCallerProfileId malformed binding row', {
        malformed: true,
      });
      return {
        kind: 'error',
        response: {
          ok: false,
          status: 503,
          code: 'WRITE_UNAVAILABLE',
          error:
            'Unable to verify reviewer profile right now. Please try again.',
        },
      };
    }
    return { kind: 'found', profileId: profileIdProp.value };
  };

  const existing = await lookupExistingBinding();
  if (existing.kind === 'found') {
    return { ok: true, profileId: existing.profileId };
  }
  if (existing.kind === 'error') {
    return existing.response;
  }

  // First write by a signed-in user without a reviewer_profile_bindings row:
  // auto-provision a baseline rate_member profile and bind it to caller.userId.
  const displayName = deriveBaselineReviewerDisplayName(caller);
  const emailVerifiedAt = parseOptionalIsoTimestamp(
    caller.user?.email_confirmed_at
  );
  const phoneVerifiedAt = parseOptionalIsoTimestamp(
    caller.user?.phone_confirmed_at
  );
  const identityLevel = phoneVerifiedAt ? 2 : emailVerifiedAt ? 1 : 0;

  const cleanupOrphanProfileById = async (profileId: string): Promise<void> => {
    try {
      const cleanupRes = await adminClient
        .from('reviewer_profiles')
        .delete()
        .eq('id', profileId);
      const cleanupEnvelope = validateReviewRequestPostgrestEnvelope(
        cleanupRes,
        { expectArray: null }
      );
      if (!cleanupEnvelope.ok) {
        log.warn(
          'resolveCallerProfileId orphan profile cleanup failed',
          buildEnvelopeFailureLogMeta(cleanupEnvelope)
        );
      }
    } catch {
      log.warn('resolveCallerProfileId orphan profile cleanup threw');
    }
  };

  let createdProfileId = '';
  for (let attempt = 0; attempt < MAX_SLUG_PROVISION_ATTEMPTS; attempt += 1) {
    const candidateProfileId = randomUUID();
    const slug = buildBaselineReviewerSlug(displayName);
    let profileRes: unknown;
    try {
      profileRes = await adminClient
        .from('reviewer_profiles')
        .insert({
          id: candidateProfileId,
          slug,
          display_name: displayName,
          profile_kind: 'rate_member',
          identity_level: identityLevel,
          is_public: true,
        })
        .select('id')
        .single();
    } catch (err) {
      if (isMissingReviewRequestsSchemaError(err)) {
        return {
          ok: false,
          status: 503,
          code: 'SCHEMA_NOT_READY',
          error:
            'Review requests are temporarily unavailable while database migration is rolling out.',
        };
      }
      await cleanupOrphanProfileById(candidateProfileId);
      const errCode = safeReadErrorProp(err, 'code');
      if (
        (typeof errCode === 'string' && errCode.trim().length > 0) ||
        (typeof errCode === 'number' && Number.isFinite(errCode))
      ) {
        log.warn('resolveCallerProfileId profile provision threw', {
          code: typeof errCode === 'string' ? errCode.trim() : errCode,
        });
      } else {
        log.warn('resolveCallerProfileId profile provision threw');
      }
      return {
        ok: false,
        status: 503,
        code: 'WRITE_UNAVAILABLE',
        error:
          'Unable to initialize reviewer profile right now. Please try again.',
      };
    }

    const profileEnvelope = validateReviewRequestPostgrestEnvelope(profileRes, {
      expectArray: false,
    });
    if (!profileEnvelope.ok) {
      if (isUniqueViolationEnvelopeFailure(profileEnvelope)) {
        continue;
      }
      if (isMissingReviewRequestsSchemaEnvelopeFailure(profileEnvelope)) {
        return {
          ok: false,
          status: 503,
          code: 'SCHEMA_NOT_READY',
          error:
            'Review requests are temporarily unavailable while database migration is rolling out.',
        };
      }
      await cleanupOrphanProfileById(candidateProfileId);
      log.warn(
        'resolveCallerProfileId profile provision error',
        buildEnvelopeFailureLogMeta(profileEnvelope)
      );
      return {
        ok: false,
        status: 503,
        code: 'WRITE_UNAVAILABLE',
        error:
          'Unable to initialize reviewer profile right now. Please try again.',
      };
    }

    const idProp =
      profileEnvelope.data !== null
        ? safeReadRowStringProp(profileEnvelope.data, 'id')
        : { ok: false as const };
    if (!idProp.ok) {
      await cleanupOrphanProfileById(candidateProfileId);
      log.warn('resolveCallerProfileId malformed profile provision row', {
        malformed: true,
        ...(profileEnvelope.status !== null
          ? { status: profileEnvelope.status }
          : {}),
      });
      return {
        ok: false,
        status: 503,
        code: 'WRITE_UNAVAILABLE',
        error:
          'Unable to initialize reviewer profile right now. Please try again.',
      };
    }

    createdProfileId = idProp.value;
    break;
  }

  if (!createdProfileId) {
    return {
      ok: false,
      status: 503,
      code: 'WRITE_UNAVAILABLE',
      error:
        'Unable to initialize reviewer profile right now. Please try again.',
    };
  }

  const bindingPayload: Record<string, unknown> = {
    profile_id: createdProfileId,
    user_id: normalizedUserId,
  };
  if (emailVerifiedAt) {
    bindingPayload.email_verified_at = emailVerifiedAt;
  }
  if (phoneVerifiedAt) {
    bindingPayload.phone_verified_at = phoneVerifiedAt;
  }

  const resolveBindingInsertFailure = async (
    failure: unknown,
    failureStatus?: unknown,
    outageFailure = false
  ): Promise<ResolveCallerProfileResult> => {
    // Both thrown transport errors and resolved PostgREST fetch failures
    // (`{ error, status: 0 }`) can occur AFTER PostgreSQL already committed.
    // Always verify binding ownership before deleting `createdProfileId` so we
    // never cascade-delete a committed profile or requests created under it.
    try {
      const verify = await lookupExistingBinding();
      if (verify.kind === 'found') {
        if (verify.profileId === createdProfileId) {
          return { ok: true, profileId: createdProfileId };
        }
        await cleanupOrphanProfileById(createdProfileId);
        return { ok: true, profileId: verify.profileId };
      }
      if (verify.kind === 'missing') {
        await cleanupOrphanProfileById(createdProfileId);
        if (
          !outageFailure &&
          isMissingReviewRequestsSchemaError(failure, failureStatus)
        ) {
          return {
            ok: false,
            status: 503,
            code: 'SCHEMA_NOT_READY',
            error:
              'Review requests are temporarily unavailable while database migration is rolling out.',
          };
        }
        const failureCode = safeReadErrorProp(failure, 'code');
        if (failureCode !== undefined) {
          log.warn('resolveCallerProfileId binding insert error', {
            code: failureCode,
          });
        } else {
          log.warn('resolveCallerProfileId binding insert failed');
        }
        return {
          ok: false,
          status: 503,
          code: 'WRITE_UNAVAILABLE',
          error:
            'Unable to initialize reviewer profile right now. Please try again.',
        };
      }
      // Lookup returned an error: defer cleanup because commit state is unknown.
      return verify.response;
    } catch {
      log.warn(
        'resolveCallerProfileId binding verify failed; deferring cleanup'
      );
      return {
        ok: false,
        status: 503,
        code: 'WRITE_UNAVAILABLE',
        error:
          'Unable to initialize reviewer profile right now. Please try again.',
      };
    }
  };

  let bindRes: unknown;
  try {
    bindRes = await adminClient
      .from('reviewer_profile_bindings')
      .insert(bindingPayload)
      .select('profile_id')
      .single();
  } catch (err) {
    return resolveBindingInsertFailure(err);
  }

  const bindEnvelope = validateReviewRequestPostgrestEnvelope(bindRes, {
    expectArray: false,
  });
  if (bindEnvelope.ok && bindEnvelope.data !== null) {
    const boundProp = safeReadRowStringProp(bindEnvelope.data, 'profile_id');
    if (boundProp.ok && boundProp.value === createdProfileId) {
      return { ok: true, profileId: createdProfileId };
    }
    return resolveBindingInsertFailure(
      new Error('Malformed reviewer_profile_bindings insert response.'),
      bindEnvelope.status ?? undefined,
      true
    );
  }

  if (bindEnvelope.ok) {
    return resolveBindingInsertFailure(
      new Error('Empty reviewer_profile_bindings insert response.'),
      bindEnvelope.status ?? undefined,
      true
    );
  }

  return resolveBindingInsertFailure(
    bindEnvelope.error,
    bindEnvelope.status ?? undefined,
    isOutageEnvelopeFailure(bindEnvelope)
  );
}

function asSchemaClient(raw: unknown): ReviewRequestsSchemaClient | null {
  if (
    typeof raw === 'object' &&
    raw !== null &&
    'from' in raw &&
    typeof (raw as { from?: unknown }).from === 'function'
  ) {
    return raw as ReviewRequestsSchemaClient;
  }
  return null;
}

function getSafePublicClient(
  override?: unknown
): ReviewRequestsSchemaClient | null {
  if (override !== undefined) {
    return asSchemaClient(override);
  }
  if (testOverrides && 'readClient' in testOverrides) {
    return testOverrides.readClient ?? null;
  }
  try {
    return asSchemaClient(getRateClient());
  } catch {
    return null;
  }
}

export function isMissingReviewRequestsSchemaError(
  error: unknown,
  httpStatus?: unknown
): boolean {
  const isObj = typeof error === 'object' && error !== null;
  const errStatus = isObj ? safeReadErrorProp(error, 'status') : undefined;
  if (isOutageHttpStatus(errStatus) || isOutageHttpStatus(httpStatus)) {
    return false;
  }
  const status = resolveCombinedHttpStatus(errStatus, httpStatus);
  if (status >= 500) {
    return false;
  }
  if (!isObj) {
    return status === 404;
  }
  const codeField = safeReadErrorProp(error, 'code');
  const rawCode =
    typeof codeField === 'string' ? codeField.trim().toUpperCase() : '';
  if (rawCode.length > 0) {
    return MISSING_SCHEMA_CODES.has(rawCode);
  }
  if (status === 404) {
    return true;
  }
  const msgField = safeReadErrorProp(error, 'message');
  if (typeof msgField === 'string') {
    const lower = msgField.toLowerCase();
    return (
      lower.includes('could not find the table') ||
      lower.includes('pgrst205') ||
      lower.includes('42p01') ||
      ((lower.includes('relation') ||
        lower.includes('table') ||
        lower.includes('column')) &&
        lower.includes('does not exist'))
    );
  }
  return false;
}

function clampLimit(raw: unknown): number {
  const num =
    typeof raw === 'number'
      ? raw
      : typeof raw === 'string' && /^\d+$/.test(raw.trim())
        ? Number(raw.trim())
        : 24;
  if (!Number.isFinite(num) || !Number.isInteger(num)) return 24;
  return Math.max(1, Math.min(50, num));
}

function toSafeInt(value: unknown, fallback = 0): number {
  if (typeof value === 'number' && Number.isFinite(value)) {
    return Math.max(0, Math.trunc(value));
  }
  if (typeof value === 'string' && /^\d+$/.test(value.trim())) {
    return Math.max(0, Math.trunc(Number(value.trim())));
  }
  return fallback;
}

function normalizeStatus(raw: unknown): ReviewRequestStatus {
  if (raw === 'fulfilled' || raw === 'closed') return raw;
  return 'open';
}

function normalizeProfileRow(
  raw: unknown
): PublicReviewerProfileSummary | null {
  if (typeof raw !== 'object' || raw === null) return null;
  const row = raw as Record<string, unknown>;
  const id = typeof row.id === 'string' ? row.id.trim() : '';
  const slug = typeof row.slug === 'string' ? row.slug.trim() : '';
  const displayName =
    typeof row.display_name === 'string' ? row.display_name.trim() : '';
  if (!id || !slug || !displayName) return null;
  const rankTier =
    typeof row.rank_tier === 'string' && row.rank_tier.trim()
      ? row.rank_tier.trim().toLowerCase()
      : 'bronze';
  const level = Math.max(1, toSafeInt(row.level, 1));
  let identityLevel = 'unverified';
  if (typeof row.identity_level === 'string' && row.identity_level.trim()) {
    identityLevel = row.identity_level.trim().toLowerCase();
  } else if (
    typeof row.identity_level === 'number' &&
    Number.isFinite(row.identity_level)
  ) {
    const levelInt = Math.trunc(row.identity_level);
    identityLevel =
      levelInt >= 3
        ? 'vneid'
        : levelInt === 2
          ? 'phone'
          : levelInt === 1
            ? 'email'
            : 'unverified';
  }

  return {
    id,
    slug,
    display_name: displayName,
    rank_tier: rankTier,
    level,
    identity_level: identityLevel,
  };
}

function normalizeRequestRow(
  raw: unknown,
  profilesById: ReadonlyMap<string, PublicReviewerProfileSummary>
): ReviewRequestItem | null {
  if (typeof raw !== 'object' || raw === null) return null;
  const row = raw as Record<string, unknown>;
  const id = typeof row.id === 'string' ? row.id.trim() : '';
  const title =
    typeof row.requested_title === 'string' ? row.requested_title.trim() : '';
  if (!id || !title) return null;

  const rawSourceUrl =
    typeof row.source_url === 'string' ? row.source_url.trim() : '';
  const parsedUrl = rawSourceUrl ? parseRequestSourceUrl(rawSourceUrl) : null;

  const requesterProfileId =
    typeof row.requester_profile_id === 'string' &&
    row.requester_profile_id.trim()
      ? row.requester_profile_id.trim()
      : null;

  return {
    id,
    requester_profile_id: requesterProfileId,
    item_id:
      typeof row.item_id === 'string' && row.item_id.trim()
        ? row.item_id.trim()
        : null,
    requested_title: title,
    source_url: parsedUrl ? parsedUrl.url : null,
    source_hostname: parsedUrl ? parsedUrl.hostname : null,
    category_slug:
      typeof row.category_slug === 'string' && row.category_slug.trim()
        ? row.category_slug.trim()
        : null,
    question_note:
      typeof row.question_note === 'string' && row.question_note.trim()
        ? row.question_note.trim()
        : null,
    bounty_rate: toSafeInt(row.bounty_rate, 0),
    watcher_count: toSafeInt(row.watcher_count, 0),
    status: normalizeStatus(row.status),
    fulfilled_review_id:
      typeof row.fulfilled_review_id === 'string' &&
      row.fulfilled_review_id.trim()
        ? row.fulfilled_review_id.trim()
        : null,
    created_at:
      typeof row.created_at === 'string' && row.created_at.trim()
        ? row.created_at.trim()
        : new Date().toISOString(),
    requester: requesterProfileId
      ? (profilesById.get(requesterProfileId) ?? null)
      : null,
  };
}

/**
 * Lists public review requests enriched with public reviewer profile metadata.
 * Fails open cleanly when Wave EO migration tables are not yet deployed.
 */
export async function listReviewRequests(
  options: ListReviewRequestsOptions = {}
): Promise<ListReviewRequestsResult> {
  const sort = normalizeRequestSort(options.sort);
  const limit = clampLimit(options.limit);
  const client = getSafePublicClient(options.client);

  if (!client) {
    return {
      ok: true,
      requests: [],
      totalOpenCount: 0,
      topRespondents: [],
      schemaReady: false,
      degraded: true,
      primaryReadFailed: true,
      sort,
    };
  }

  try {
    let query = client
      .from('review_requests')
      .select(REVIEW_REQUEST_PUBLIC_COLUMNS, { count: 'exact' });

    if (sort === 'hot') {
      query = query
        .eq('status', 'open')
        .order('watcher_count', { ascending: false })
        .order('created_at', { ascending: false });
    } else if (sort === 'bounty') {
      query = query
        .eq('status', 'open')
        .gt('bounty_rate', 0)
        .order('bounty_rate', { ascending: false })
        .order('watcher_count', { ascending: false });
    } else if (sort === 'newest') {
      query = query
        .eq('status', 'open')
        .order('created_at', { ascending: false });
    } else {
      query = query
        .eq('status', 'fulfilled')
        .order('created_at', { ascending: false });
    }

    const [listRes, openCountRes, topRes] = await Promise.all([
      query.limit(limit),
      Promise.resolve()
        .then(() =>
          client
            .from('review_requests')
            .select('id', { count: 'exact', head: true })
            .eq('status', 'open')
        )
        .catch((err): PostgrestLikeResult => ({
          data: null,
          error: {
            code: 'AUX_QUERY_THREW',
            message: err instanceof Error ? err.message : String(err),
          },
          count: null,
        })),
      Promise.resolve()
        .then(() =>
          client
            .from('reviewer_profiles')
            .select(REVIEWER_PROFILE_PUBLIC_COLUMNS)
            .order('level', { ascending: false })
            .limit(5)
        )
        .catch((err): PostgrestLikeResult => ({
          data: null,
          error: {
            code: 'AUX_QUERY_THREW',
            message: err instanceof Error ? err.message : String(err),
          },
          count: null,
        })),
    ]);

    const listEnvelope = validateReviewRequestPostgrestEnvelope(listRes, {
      expectArray: true,
    });
    if (!listEnvelope.ok) {
      if (isMissingReviewRequestsSchemaEnvelopeFailure(listEnvelope)) {
        return {
          ok: true,
          requests: [],
          totalOpenCount: 0,
          topRespondents: [],
          schemaReady: false,
          degraded: true,
          primaryReadFailed: true,
          sort,
        };
      }
      log.warn(
        'listReviewRequests query error',
        buildEnvelopeFailureLogMeta(listEnvelope)
      );
      return {
        ok: true,
        requests: [],
        totalOpenCount: 0,
        topRespondents: [],
        schemaReady: true,
        degraded: true,
        primaryReadFailed: true,
        sort,
      };
    }

    let degraded = false;

    const rawRows = listEnvelope.data;
    const profileIds = Array.from(
      new Set(
        rawRows
          .map((row) =>
            typeof row === 'object' &&
            row !== null &&
            typeof (row as Record<string, unknown>).requester_profile_id ===
              'string'
              ? (
                  (row as Record<string, unknown>)
                    .requester_profile_id as string
                ).trim()
              : ''
          )
          .filter(Boolean)
      )
    );

    const profilesById = new Map<string, PublicReviewerProfileSummary>();

    const topRespondents: PublicReviewerProfileSummary[] = [];
    const topEnvelope = validateReviewRequestPostgrestEnvelope(topRes, {
      expectArray: true,
    });
    if (!topEnvelope.ok) {
      degraded = true;
      log.warn(
        'listReviewRequests topRespondents query error',
        buildEnvelopeFailureLogMeta(topEnvelope)
      );
    } else {
      for (const rawProfile of topEnvelope.data) {
        const prof = normalizeProfileRow(rawProfile);
        if (prof) {
          topRespondents.push(prof);
          profilesById.set(prof.id, prof);
        }
      }
    }

    const missingProfileIds = profileIds.filter((id) => !profilesById.has(id));
    if (missingProfileIds.length > 0) {
      try {
        const profRes = await client
          .from('reviewer_profiles')
          .select(REVIEWER_PROFILE_PUBLIC_COLUMNS)
          .in('id', missingProfileIds);
        const profEnvelope = validateReviewRequestPostgrestEnvelope(profRes, {
          expectArray: true,
        });
        if (!profEnvelope.ok) {
          degraded = true;
          log.warn(
            'listReviewRequests requester profiles query error',
            buildEnvelopeFailureLogMeta(profEnvelope)
          );
        } else {
          for (const rawProfile of profEnvelope.data) {
            const prof = normalizeProfileRow(rawProfile);
            if (prof) {
              profilesById.set(prof.id, prof);
            }
          }
        }
      } catch (err) {
        degraded = true;
        log.warn('listReviewRequests requester profiles query threw', {
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }

    const requests: ReviewRequestItem[] = [];
    for (const rawRow of rawRows) {
      const item = normalizeRequestRow(rawRow, profilesById);
      if (item) requests.push(item);
    }

    const openCountEnvelope = validateReviewRequestPostgrestEnvelope(
      openCountRes,
      { expectCount: true }
    );
    if (!openCountEnvelope.ok) {
      degraded = true;
      log.warn(
        'listReviewRequests openCount query error',
        buildEnvelopeFailureLogMeta(openCountEnvelope)
      );
    }

    const totalOpenCount = openCountEnvelope.ok
      ? openCountEnvelope.count
      : requests.filter((r) => r.status === 'open').length;

    return {
      ok: true,
      requests,
      totalOpenCount,
      topRespondents,
      schemaReady: true,
      degraded,
      primaryReadFailed: false,
      sort,
    };
  } catch (err) {
    const missingSchema = isMissingReviewRequestsSchemaError(err);
    if (!missingSchema) {
      log.warn('listReviewRequests failed open', {
        error: err instanceof Error ? err.message : String(err),
      });
    }
    return {
      ok: true,
      requests: [],
      totalOpenCount: 0,
      topRespondents: [],
      schemaReady: !missingSchema,
      degraded: true,
      primaryReadFailed: true,
      sort,
    };
  }
}

/**
 * Creates a review request via the server admin (`service_role`) client,
 * strictly scoped to the authenticated caller's `userId`.
 * Fails closed with 503 when the server admin client is unconfigured or tables
 * are not yet deployed.
 */
export async function createReviewRequest(
  caller: ReviewRequestCaller,
  rawInput: unknown
): Promise<CreateReviewRequestResult> {
  const validated = sanitizeRequestInput(rawInput);
  if (!validated.ok) {
    return {
      ok: false,
      status: 400,
      code: 'INVALID_INPUT',
      error: validated.error,
    };
  }

  if (validated.data.bounty_rate > 0) {
    return {
      ok: false,
      status: 400,
      code: 'BOUNTY_NOT_ENABLED',
      error:
        'RATE bounties require escrow lock and are not enabled yet. Submit with bounty_rate: 0.',
    };
  }

  const adminClient = getReviewRequestsAdminClient();
  if (!adminClient) {
    return {
      ok: false,
      status: 503,
      code: 'WRITE_UNAVAILABLE',
      error: 'Review requests are temporarily unavailable.',
    };
  }

  try {
    // Pre-validate optional foreign-key references (`item_id`, `category_slug`)
    // BEFORE auto-provisioning a public `reviewer_profiles` row so a rejected
    // request never publishes a reviewer profile for a first-time caller.
    if (validated.data.item_id) {
      const itemRes = await adminClient
        .from('items')
        .select('id')
        .eq('id', validated.data.item_id)
        .eq('status', 'published')
        .maybeSingle();
      const itemEnvelope = validateReviewRequestPostgrestEnvelope(itemRes, {
        expectArray: false,
      });
      if (!itemEnvelope.ok) {
        if (isMissingReviewRequestsSchemaEnvelopeFailure(itemEnvelope)) {
          return {
            ok: false,
            status: 503,
            code: 'SCHEMA_NOT_READY',
            error:
              'Review requests are temporarily unavailable while database migration is rolling out.',
          };
        }
        log.warn(
          'createReviewRequest item reference lookup error',
          buildEnvelopeFailureLogMeta(itemEnvelope)
        );
        return {
          ok: false,
          status: 503,
          code: 'WRITE_UNAVAILABLE',
          error: 'Unable to submit review request right now. Please try again.',
        };
      }
      if (itemEnvelope.data === null) {
        return {
          ok: false,
          status: 400,
          code: 'INVALID_REFERENCE',
          error: 'Invalid item_id or category_slug.',
        };
      }
      if (!safeReadRowStringProp(itemEnvelope.data, 'id').ok) {
        log.warn('createReviewRequest malformed item reference row', {
          malformed: true,
        });
        return {
          ok: false,
          status: 503,
          code: 'WRITE_UNAVAILABLE',
          error: 'Unable to submit review request right now. Please try again.',
        };
      }
    }

    if (validated.data.category_slug) {
      const categoryRes = await adminClient
        .from('categories')
        .select('slug')
        .eq('slug', validated.data.category_slug)
        .maybeSingle();
      const categoryEnvelope = validateReviewRequestPostgrestEnvelope(
        categoryRes,
        { expectArray: false }
      );
      if (!categoryEnvelope.ok) {
        if (isMissingReviewRequestsSchemaEnvelopeFailure(categoryEnvelope)) {
          return {
            ok: false,
            status: 503,
            code: 'SCHEMA_NOT_READY',
            error:
              'Review requests are temporarily unavailable while database migration is rolling out.',
          };
        }
        log.warn(
          'createReviewRequest category reference lookup error',
          buildEnvelopeFailureLogMeta(categoryEnvelope)
        );
        return {
          ok: false,
          status: 503,
          code: 'WRITE_UNAVAILABLE',
          error: 'Unable to submit review request right now. Please try again.',
        };
      }
      if (categoryEnvelope.data === null) {
        return {
          ok: false,
          status: 400,
          code: 'INVALID_REFERENCE',
          error: 'Invalid item_id or category_slug.',
        };
      }
      if (!safeReadRowStringProp(categoryEnvelope.data, 'slug').ok) {
        log.warn('createReviewRequest malformed category reference row', {
          malformed: true,
        });
        return {
          ok: false,
          status: 503,
          code: 'WRITE_UNAVAILABLE',
          error: 'Unable to submit review request right now. Please try again.',
        };
      }
    }

    const resolvedProfile = await resolveCallerProfileId(adminClient, caller);
    if (!resolvedProfile.ok) {
      return resolvedProfile;
    }
    const { profileId } = resolvedProfile;

    const insertRes = await adminClient
      .from('review_requests')
      .insert({
        requester_profile_id: profileId,
        requested_title: validated.data.requested_title,
        source_url: validated.data.source_url,
        item_id: validated.data.item_id,
        category_slug: validated.data.category_slug,
        question_note: validated.data.question_note,
        bounty_rate: validated.data.bounty_rate,
      })
      .select(REVIEW_REQUEST_PUBLIC_COLUMNS)
      .single();

    const insertEnvelope = validateReviewRequestPostgrestEnvelope(insertRes, {
      expectArray: false,
    });
    if (!insertEnvelope.ok) {
      if (isForeignKeyViolationEnvelopeFailure(insertEnvelope)) {
        return {
          ok: false,
          status: 400,
          code: 'INVALID_REFERENCE',
          error: 'Invalid item_id or category_slug.',
        };
      }
      if (isMissingReviewRequestsSchemaEnvelopeFailure(insertEnvelope)) {
        return {
          ok: false,
          status: 503,
          code: 'SCHEMA_NOT_READY',
          error:
            'Review requests are temporarily unavailable while database migration is rolling out.',
        };
      }
      log.warn(
        'createReviewRequest insert error',
        buildEnvelopeFailureLogMeta(insertEnvelope)
      );
      return {
        ok: false,
        status: 503,
        code: 'WRITE_UNAVAILABLE',
        error: 'Unable to submit review request right now. Please try again.',
      };
    }

    const profilesById = new Map<string, PublicReviewerProfileSummary>();
    const profileRes = await adminClient
      .from('reviewer_profiles')
      .select(REVIEWER_PROFILE_PUBLIC_COLUMNS)
      .eq('id', profileId)
      .maybeSingle();
    const profileEnvelope = validateReviewRequestPostgrestEnvelope(profileRes, {
      expectArray: false,
    });
    if (!profileEnvelope.ok) {
      log.warn(
        'createReviewRequest requester profile lookup error',
        buildEnvelopeFailureLogMeta(profileEnvelope)
      );
    } else if (profileEnvelope.data !== null) {
      const normalizedProfile = normalizeProfileRow(profileEnvelope.data);
      if (normalizedProfile) {
        profilesById.set(normalizedProfile.id, normalizedProfile);
      }
    }

    const normalized = normalizeRequestRow(insertEnvelope.data, profilesById);
    if (!normalized) {
      return {
        ok: false,
        status: 503,
        code: 'WRITE_UNAVAILABLE',
        error: 'Unable to read created review request.',
      };
    }

    // Seed the requester as the initial watcher inside the per-request watch
    // lock and ALWAYS reconcile `review_requests.watcher_count` from live rows
    // so neither seed failures nor concurrent watches during creation can leave
    // the stored count drifted.
    let watching = false;
    let finalRequest = normalized;
    await withRequestWatchLock(normalized.id, async () => {
      try {
        const seedWatchRes = await adminClient
          .from('review_request_watchers')
          .insert({
            request_id: normalized.id,
            profile_id: profileId,
          });
        const seedWatchEnvelope = validateReviewRequestPostgrestEnvelope(
          seedWatchRes,
          { expectArray: null }
        );
        if (
          seedWatchEnvelope.ok ||
          isUniqueViolationEnvelopeFailure(seedWatchEnvelope)
        ) {
          watching = true;
        } else {
          log.warn(
            'createReviewRequest initial watcher seed error',
            buildEnvelopeFailureLogMeta(seedWatchEnvelope)
          );
        }
      } catch {
        log.warn('createReviewRequest initial watcher seed threw');
      }

      const reconciledCount = await syncReviewRequestWatcherCount(
        adminClient,
        normalized.id,
        null
      );
      if (typeof reconciledCount === 'number') {
        finalRequest = {
          ...normalized,
          watcher_count: reconciledCount,
        };
      } else if (!watching) {
        finalRequest = {
          ...normalized,
          watcher_count: 0,
        };
      }
    });

    return { ok: true, request: finalRequest, watching };
  } catch (err) {
    if (isMissingReviewRequestsSchemaError(err)) {
      return {
        ok: false,
        status: 503,
        code: 'SCHEMA_NOT_READY',
        error:
          'Review requests are temporarily unavailable while database migration is rolling out.',
      };
    }
    log.warn('createReviewRequest exception', {
      error: err instanceof Error ? err.message : String(err),
    });
    return {
      ok: false,
      status: 503,
      code: 'WRITE_UNAVAILABLE',
      error: 'Unable to submit review request right now. Please try again.',
    };
  }
}

const MAX_WATCHER_COUNT_CAS_ATTEMPTS = 6;
const pendingRequestWatchLocks = new Map<string, Promise<void>>();

/**
 * Serializes concurrent watch mutations and watcher_count syncs targeting the
 * same `requestId` within this server instance.
 */
async function withRequestWatchLock<T>(
  requestId: string,
  fn: () => Promise<T>
): Promise<T> {
  const previous = pendingRequestWatchLocks.get(requestId) ?? Promise.resolve();
  let releaseCurrent: () => void = () => {};
  const current = new Promise<void>((resolve) => {
    releaseCurrent = resolve;
  });
  const chained = previous.then(() => current);
  pendingRequestWatchLocks.set(requestId, chained);

  await previous;
  try {
    return await fn();
  } finally {
    releaseCurrent();
    if (pendingRequestWatchLocks.get(requestId) === chained) {
      pendingRequestWatchLocks.delete(requestId);
    }
  }
}

/**
 * Synchronizes `review_requests.watcher_count` to the authoritative count in
 * `review_request_watchers` using a compare-and-swap (CAS) loop on the stored
 * `watcher_count` column plus a post-CAS exact count verification.
 * Always reads stored `watcher_count` AFTER the watcher row mutation and
 * re-checks live exact count after every successful CAS update so opposing
 * concurrent watch/unwatch calls (even across separate instances) cannot leave
 * a stale ABA value persisted in `review_requests.watcher_count`.
 */
async function syncReviewRequestWatcherCount(
  adminClient: ReviewRequestsSchemaClient,
  requestId: string,
  initialStoredCount: number | null
): Promise<number | null> {
  let expectedStoredCount = initialStoredCount;
  let lastPersistedCount: number | null = null;

  for (let attempt = 0; attempt < MAX_WATCHER_COUNT_CAS_ATTEMPTS; attempt++) {
    if (expectedStoredCount === null) {
      const currentRes = await adminClient
        .from('review_requests')
        .select('watcher_count')
        .eq('id', requestId)
        .maybeSingle();
      const currentEnvelope = validateReviewRequestPostgrestEnvelope(
        currentRes,
        { expectArray: false }
      );
      if (!currentEnvelope.ok) {
        log.warn(
          'syncReviewRequestWatcherCount stored count read error',
          buildEnvelopeFailureLogMeta(currentEnvelope)
        );
        return lastPersistedCount;
      }
      if (currentEnvelope.data === null) {
        return lastPersistedCount;
      }
      const rawStoredProp = safeReadOwnEnvelopeProp(
        currentEnvelope.data,
        'watcher_count'
      );
      if (!rawStoredProp.ok) {
        log.warn('syncReviewRequestWatcherCount malformed stored count row', {
          malformed: true,
        });
        return lastPersistedCount;
      }
      const rawStored = rawStoredProp.value;
      if (rawStored === null || rawStored === undefined) {
        expectedStoredCount = 0;
      } else if (typeof rawStored === 'number' && Number.isFinite(rawStored)) {
        expectedStoredCount = Math.max(0, Math.trunc(rawStored));
      } else {
        log.warn('syncReviewRequestWatcherCount invalid stored count value', {
          malformed: true,
        });
        return lastPersistedCount;
      }
    }

    const exactCountRes = await adminClient
      .from('review_request_watchers')
      .select('profile_id', { count: 'exact', head: true })
      .eq('request_id', requestId);

    const exactCountEnvelope = validateReviewRequestPostgrestEnvelope(
      exactCountRes,
      { expectCount: true }
    );
    if (!exactCountEnvelope.ok) {
      log.warn(
        'toggleReviewRequestWatch watcher count read error',
        buildEnvelopeFailureLogMeta(exactCountEnvelope)
      );
      return lastPersistedCount;
    }

    const nextCount = exactCountEnvelope.count;
    if (nextCount === expectedStoredCount) {
      return nextCount;
    }

    const requestsTable = adminClient.from('review_requests');
    if (typeof requestsTable.update !== 'function') {
      return nextCount;
    }

    const updateRes = await requestsTable
      .update({ watcher_count: nextCount })
      .eq('id', requestId)
      .eq('watcher_count', expectedStoredCount)
      .select('watcher_count');

    const updateEnvelope = validateReviewRequestPostgrestEnvelope(updateRes, {
      expectArray: true,
    });
    if (!updateEnvelope.ok) {
      log.warn(
        'toggleReviewRequestWatch watcher_count sync error',
        buildEnvelopeFailureLogMeta(updateEnvelope)
      );
      return lastPersistedCount;
    }

    if (updateEnvelope.data.length > 0) {
      lastPersistedCount = nextCount;
      // Post-CAS confirmation: re-read authoritative watcher count AFTER our
      // CAS commit. If an opposing concurrent mutation committed before this
      // CAS write (ABA race across instances), the post-CAS live count will
      // differ from `nextCount` and the loop repairs it immediately.
      const verifyCountRes = await adminClient
        .from('review_request_watchers')
        .select('profile_id', { count: 'exact', head: true })
        .eq('request_id', requestId);
      const verifyCountEnvelope = validateReviewRequestPostgrestEnvelope(
        verifyCountRes,
        { expectCount: true }
      );
      if (verifyCountEnvelope.ok) {
        const verifiedCount = verifyCountEnvelope.count;
        if (verifiedCount === nextCount) {
          return verifiedCount;
        }
        expectedStoredCount = nextCount;
        continue;
      }
      log.warn(
        'syncReviewRequestWatcherCount post-CAS count verify error',
        buildEnvelopeFailureLogMeta(verifyCountEnvelope)
      );
      return nextCount;
    }
    // Zero rows updated: another concurrent toggle updated watcher_count first.
    // Loop and re-read both stored and exact counts before retrying CAS.
    expectedStoredCount = null;
  }

  return lastPersistedCount;
}

export interface ToggleReviewRequestWatchOptions {
  /**
   * Optional explicit target watch state (`true` = idempotently watch,
   * `false` = idempotently unwatch). When omitted, toggles current state.
   */
  readonly desiredWatch?: boolean;
}

/**
 * Updates or toggles the authenticated caller's watch (+1) on a review request
 * via the server admin (`service_role`) client, strictly scoped to
 * `caller.userId`, verifying the target request exists before provisioning any
 * public profile, and synchronizing `review_requests.watcher_count` via CAS.
 */
export async function toggleReviewRequestWatch(
  caller: ReviewRequestCaller,
  requestId: string,
  options?: ToggleReviewRequestWatchOptions
): Promise<ToggleReviewRequestWatchResult> {
  if (!isValidUuid(requestId)) {
    return {
      ok: false,
      status: 400,
      code: 'INVALID_REQUEST_ID',
      error: 'Invalid review request ID.',
    };
  }

  const adminClient = getReviewRequestsAdminClient();
  if (!adminClient) {
    return {
      ok: false,
      status: 503,
      code: 'WRITE_UNAVAILABLE',
      error: 'Review request watching is temporarily unavailable.',
    };
  }

  const normalizedId = requestId.trim().toLowerCase();

  try {
    // Check target request existence BEFORE provisioning a public reviewer
    // profile so stale links / 404s never publish an unnecessary profile row.
    const targetRes = await adminClient
      .from('review_requests')
      .select('id, watcher_count')
      .eq('id', normalizedId)
      .maybeSingle();

    const targetEnvelope = validateReviewRequestPostgrestEnvelope(targetRes, {
      expectArray: false,
    });
    if (!targetEnvelope.ok) {
      if (isMissingReviewRequestsSchemaEnvelopeFailure(targetEnvelope)) {
        return {
          ok: false,
          status: 503,
          code: 'SCHEMA_NOT_READY',
          error:
            'Review request watching is temporarily unavailable while database migration is rolling out.',
        };
      }
      log.warn(
        'toggleReviewRequestWatch target lookup error',
        buildEnvelopeFailureLogMeta(targetEnvelope)
      );
      return {
        ok: false,
        status: 503,
        code: 'WATCH_UNAVAILABLE',
        error: 'Unable to update watch status right now.',
      };
    }

    if (targetEnvelope.data === null) {
      return {
        ok: false,
        status: 404,
        code: 'REQUEST_NOT_FOUND',
        error: 'Review request not found.',
      };
    }

    if (!safeReadRowStringProp(targetEnvelope.data, 'id').ok) {
      log.warn('toggleReviewRequestWatch malformed target row', {
        malformed: true,
      });
      return {
        ok: false,
        status: 503,
        code: 'WATCH_UNAVAILABLE',
        error: 'Unable to update watch status right now.',
      };
    }

    const rawInitialCountProp = safeReadOwnEnvelopeProp(
      targetEnvelope.data,
      'watcher_count'
    );
    const rawInitialCount = rawInitialCountProp.ok
      ? rawInitialCountProp.value
      : null;
    const initialStoredCount =
      typeof rawInitialCount === 'number' && Number.isFinite(rawInitialCount)
        ? Math.max(0, Math.trunc(rawInitialCount))
        : null;

    // For an explicit unwatch (`desiredWatch === false`), never provision a new
    // public reviewer profile if the caller has no binding yet: they cannot be
    // watching the request, so return a clean no-op `watching: false`.
    let profileId: string;
    if (options?.desiredWatch === false) {
      const normalizedUserId =
        typeof caller.userId === 'string' ? caller.userId.trim() : '';
      if (!normalizedUserId || !isValidUuid(normalizedUserId)) {
        return {
          ok: false,
          status: 403,
          code: 'PROFILE_REQUIRED',
          error: 'Sign in with a valid Rate account to manage watches.',
        };
      }
      const existingBinding = await adminClient
        .from('reviewer_profile_bindings')
        .select('profile_id')
        .eq('user_id', normalizedUserId)
        .maybeSingle();
      const bindingEnvelope = validateReviewRequestPostgrestEnvelope(
        existingBinding,
        { expectArray: false }
      );
      if (!bindingEnvelope.ok) {
        if (isMissingReviewRequestsSchemaEnvelopeFailure(bindingEnvelope)) {
          return {
            ok: false,
            status: 503,
            code: 'SCHEMA_NOT_READY',
            error:
              'Review request watching is temporarily unavailable while database migration is rolling out.',
          };
        }
        log.warn(
          'toggleReviewRequestWatch binding lookup error',
          buildEnvelopeFailureLogMeta(bindingEnvelope)
        );
        return {
          ok: false,
          status: 503,
          code: 'WATCH_UNAVAILABLE',
          error: 'Unable to update watch status right now.',
        };
      }
      if (bindingEnvelope.data === null) {
        return {
          ok: true,
          requestId: normalizedId,
          watching: false,
          watcherCount: initialStoredCount,
        };
      }
      const boundProp = safeReadRowStringProp(
        bindingEnvelope.data,
        'profile_id'
      );
      if (!boundProp.ok) {
        log.warn('toggleReviewRequestWatch malformed binding row', {
          malformed: true,
        });
        return {
          ok: false,
          status: 503,
          code: 'WATCH_UNAVAILABLE',
          error: 'Unable to update watch status right now.',
        };
      }
      profileId = boundProp.value;
    } else {
      const resolvedProfile = await resolveCallerProfileId(adminClient, caller);
      if (!resolvedProfile.ok) {
        return resolvedProfile;
      }
      profileId = resolvedProfile.profileId;
    }

    return await withRequestWatchLock(normalizedId, async () => {
      let shouldWatch: boolean;
      if (typeof options?.desiredWatch === 'boolean') {
        shouldWatch = options.desiredWatch;
      } else {
        const existingRes = await adminClient
          .from('review_request_watchers')
          .select('request_id')
          .eq('request_id', normalizedId)
          .eq('profile_id', profileId)
          .maybeSingle();

        const existingEnvelope = validateReviewRequestPostgrestEnvelope(
          existingRes,
          { expectArray: false }
        );
        if (!existingEnvelope.ok) {
          if (isMissingReviewRequestsSchemaEnvelopeFailure(existingEnvelope)) {
            return {
              ok: false,
              status: 503,
              code: 'SCHEMA_NOT_READY',
              error:
                'Review request watching is temporarily unavailable while database migration is rolling out.',
            };
          }
          log.warn(
            'toggleReviewRequestWatch lookup error',
            buildEnvelopeFailureLogMeta(existingEnvelope)
          );
          return {
            ok: false,
            status: 503,
            code: 'WATCH_UNAVAILABLE',
            error: 'Unable to update watch status right now.',
          };
        }
        if (
          existingEnvelope.data !== null &&
          !safeReadRowStringProp(existingEnvelope.data, 'request_id').ok
        ) {
          log.warn('toggleReviewRequestWatch malformed watcher row', {
            malformed: true,
          });
          return {
            ok: false,
            status: 503,
            code: 'WATCH_UNAVAILABLE',
            error: 'Unable to update watch status right now.',
          };
        }
        shouldWatch = existingEnvelope.data === null;
      }

      let watching: boolean;
      if (!shouldWatch) {
        const delRes = await adminClient
          .from('review_request_watchers')
          .delete()
          .eq('request_id', normalizedId)
          .eq('profile_id', profileId);
        const delEnvelope = validateReviewRequestPostgrestEnvelope(delRes, {
          expectArray: null,
        });
        if (!delEnvelope.ok) {
          if (isMissingReviewRequestsSchemaEnvelopeFailure(delEnvelope)) {
            return {
              ok: false,
              status: 503,
              code: 'SCHEMA_NOT_READY',
              error:
                'Review request watching is temporarily unavailable while database migration is rolling out.',
            };
          }
          log.warn(
            'toggleReviewRequestWatch delete error',
            buildEnvelopeFailureLogMeta(delEnvelope)
          );
          return {
            ok: false,
            status: 503,
            code: 'WATCH_UNAVAILABLE',
            error: 'Unable to update watch status right now.',
          };
        }
        watching = false;
      } else {
        const insRes = await adminClient
          .from('review_request_watchers')
          .insert({
            request_id: normalizedId,
            profile_id: profileId,
          });
        const insEnvelope = validateReviewRequestPostgrestEnvelope(insRes, {
          expectArray: null,
        });
        if (!insEnvelope.ok) {
          if (isUniqueViolationEnvelopeFailure(insEnvelope)) {
            watching = true;
          } else if (isForeignKeyViolationEnvelopeFailure(insEnvelope)) {
            return {
              ok: false,
              status: 404,
              code: 'REQUEST_NOT_FOUND',
              error: 'Review request not found.',
            };
          } else if (
            isMissingReviewRequestsSchemaEnvelopeFailure(insEnvelope)
          ) {
            return {
              ok: false,
              status: 503,
              code: 'SCHEMA_NOT_READY',
              error:
                'Review request watching is temporarily unavailable while database migration is rolling out.',
            };
          } else {
            log.warn(
              'toggleReviewRequestWatch insert error',
              buildEnvelopeFailureLogMeta(insEnvelope)
            );
            return {
              ok: false,
              status: 503,
              code: 'WATCH_UNAVAILABLE',
              error: 'Unable to update watch status right now.',
            };
          }
        } else {
          watching = true;
        }
      }

      // Pass `null` so syncReviewRequestWatcherCount always reads the current
      // stored count AFTER our row mutation (never relying on pre-mutation state).
      const watcherCount = await syncReviewRequestWatcherCount(
        adminClient,
        normalizedId,
        null
      );

      return {
        ok: true,
        requestId: normalizedId,
        watching,
        watcherCount,
      };
    });
  } catch (err) {
    if (isMissingReviewRequestsSchemaError(err)) {
      return {
        ok: false,
        status: 503,
        code: 'SCHEMA_NOT_READY',
        error:
          'Review request watching is temporarily unavailable while database migration is rolling out.',
      };
    }
    log.warn('toggleReviewRequestWatch exception', {
      error: err instanceof Error ? err.message : String(err),
    });
    return {
      ok: false,
      status: 503,
      code: 'WATCH_UNAVAILABLE',
      error: 'Unable to update watch status right now. Please try again.',
    };
  }
}

const MAX_MY_WATCHES_REQUEST_IDS = 100;

/**
 * Returns the subset of `requestIds` currently watched by the signed-in caller
 * (`caller.userId`), without provisioning a reviewer profile if none exists yet.
 * Private caller-only read; never returns `profile_id` or `user_id`.
 */
export async function listCallerWatchedRequestIds(
  caller: Pick<ReviewRequestCaller, 'userId'>,
  rawIds: unknown
): Promise<ListCallerWatchedRequestIdsResult> {
  if (!Array.isArray(rawIds)) {
    return {
      ok: false,
      status: 400,
      code: 'INVALID_IDS',
      error: 'Provide ids as an array of up to 100 review request UUIDs.',
    };
  }

  if (rawIds.length > MAX_MY_WATCHES_REQUEST_IDS) {
    return {
      ok: false,
      status: 400,
      code: 'INVALID_IDS',
      error: `Provide at most ${MAX_MY_WATCHES_REQUEST_IDS} review request UUIDs.`,
    };
  }

  const normalizedIds: string[] = [];
  const seen = new Set<string>();
  for (const item of rawIds) {
    if (typeof item !== 'string' || !isValidUuid(item)) {
      return {
        ok: false,
        status: 400,
        code: 'INVALID_IDS',
        error: 'Every entry in ids must be a valid review request UUID.',
      };
    }
    const id = item.trim().toLowerCase();
    if (!seen.has(id)) {
      seen.add(id);
      normalizedIds.push(id);
    }
  }

  if (normalizedIds.length === 0) {
    return { ok: true, watchedIds: [] };
  }

  const normalizedUserId =
    typeof caller.userId === 'string' ? caller.userId.trim() : '';
  if (!normalizedUserId || !isValidUuid(normalizedUserId)) {
    return {
      ok: false,
      status: 401,
      code: 'UNAUTHENTICATED',
      error: 'Sign in to view your watched review requests.',
    };
  }

  const adminClient = getReviewRequestsAdminClient();
  if (!adminClient) {
    return {
      ok: false,
      status: 503,
      code: 'WRITE_UNAVAILABLE',
      error: 'Review request watches are temporarily unavailable.',
    };
  }

  try {
    const bindingRes = await adminClient
      .from('reviewer_profile_bindings')
      .select('profile_id')
      .eq('user_id', normalizedUserId)
      .maybeSingle();

    const bindingEnvelope = validateReviewRequestPostgrestEnvelope(bindingRes, {
      expectArray: false,
    });
    if (!bindingEnvelope.ok) {
      log.warn(
        'listCallerWatchedRequestIds binding lookup error',
        buildEnvelopeFailureLogMeta(bindingEnvelope)
      );
      return {
        ok: false,
        status: 503,
        code: isMissingReviewRequestsSchemaEnvelopeFailure(bindingEnvelope)
          ? 'SCHEMA_NOT_READY'
          : 'WATCH_LOOKUP_UNAVAILABLE',
        error: 'Unable to read watch status right now.',
      };
    }

    if (bindingEnvelope.data === null) {
      return { ok: true, watchedIds: [] };
    }

    const profileIdProp = safeReadRowStringProp(
      bindingEnvelope.data,
      'profile_id'
    );
    if (!profileIdProp.ok) {
      log.warn('listCallerWatchedRequestIds malformed binding row', {
        malformed: true,
      });
      return {
        ok: false,
        status: 503,
        code: 'WATCH_LOOKUP_UNAVAILABLE',
        error: 'Unable to read watch status right now.',
      };
    }
    const profileId = profileIdProp.value;

    const watchRes = await adminClient
      .from('review_request_watchers')
      .select('request_id')
      .eq('profile_id', profileId)
      .in('request_id', normalizedIds);

    const watchEnvelope = validateReviewRequestPostgrestEnvelope(watchRes, {
      expectArray: true,
    });
    if (!watchEnvelope.ok) {
      log.warn(
        'listCallerWatchedRequestIds watchers lookup error',
        buildEnvelopeFailureLogMeta(watchEnvelope)
      );
      return {
        ok: false,
        status: 503,
        code: isMissingReviewRequestsSchemaEnvelopeFailure(watchEnvelope)
          ? 'SCHEMA_NOT_READY'
          : 'WATCH_LOOKUP_UNAVAILABLE',
        error: 'Unable to read watch status right now.',
      };
    }

    const watchedIds: string[] = [];
    for (const row of watchEnvelope.data) {
      if (row && typeof row === 'object') {
        const reqIdProp = safeReadRowStringProp(
          row as Record<string, unknown>,
          'request_id'
        );
        if (reqIdProp.ok) {
          const id = reqIdProp.value.toLowerCase();
          if (seen.has(id)) {
            watchedIds.push(id);
          }
        }
      }
    }

    return { ok: true, watchedIds };
  } catch (err) {
    log.warn('listCallerWatchedRequestIds exception', {
      error: err instanceof Error ? err.message : String(err),
    });
    return {
      ok: false,
      status: 503,
      code: isMissingReviewRequestsSchemaError(err)
        ? 'SCHEMA_NOT_READY'
        : 'WATCH_LOOKUP_UNAVAILABLE',
      error: 'Unable to read watch status right now.',
    };
  }
}
