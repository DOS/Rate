import { revalidateTag } from 'next/cache';
import { NextRequest, NextResponse } from 'next/server';
import {
  masterReviewsCacheTag,
  productCacheTag,
} from '@/server/rate/cache-tags';
import {
  BoundedSlidingWindowRateLimiter,
  REVIEW_REPORT_REASONS,
  resolveReviewVoteInput,
  sanitizePublicApiError,
  type ReviewReportReason,
  payloadTooLargeResponse,
  readBoundedJsonBody,
  rateLimitExceededResponse,
} from '@/server/rate/api-handler';
import { authenticateRateRequest } from '@/server/rate/request-auth';
import { createLogger, serializeError } from '@/lib/logger';
import { isItemRelationsMissingSchemaError } from '@/lib/item-relations';
import {
  appendItem,
  isPlainRecord,
  normalizeZero,
  safeIsArray,
  sanitizeLoneSurrogates,
  setOwnProperty,
} from '@/lib/client-guards';

const log = createLogger('api.reviews.vote');

// Cache flushes per voter (DOS/Rate#1306): a vote that changes counts
// revalidates the review caches and its product's page, at most this often
// per voter on one instance. Votes past it still count; the caches catch up
// at their own revalidate interval.
const voteRevalidationLimiter = new BoundedSlidingWindowRateLimiter({
  windowMs: 60_000,
  maxRequests: 6,
  maxBuckets: 5_000,
});

const REVIEW_VOTE_CORS_HEADERS: Record<string, string> = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
  'Access-Control-Allow-Headers':
    'Content-Type, Authorization, X-Rate-Extension-Version',
  'Cache-Control': 'private, no-store',
};

const UUID_REGEX =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const UNSAFE_KEYS: ReadonlySet<string> = new Set([
  '__proto__',
  'constructor',
  'prototype',
]);
const GATEWAY_OUTAGE_HTTP_STATUSES: ReadonlySet<number> = new Set([
  0, 429, 502, 503, 504,
]);
const ARRAY_INDEX_RE = /^(?:0|[1-9]\d*)$/;
const CONTROL_CHARS_GLOBAL_RE = /\p{Cc}+/gu;
const MAX_BODY_DEPTH = 6;
const MAX_BODY_KEYS = 100;
const MAX_BODY_ARRAY_ITEMS = 200;

type StrictOwnPropRead =
  | { readonly ok: true; readonly present: boolean; readonly value: unknown }
  | { readonly ok: false };

interface SafePostgrestError {
  code?: string;
  message?: string;
  details?: string | null;
  hint?: string | null;
}

type DeleteVoteEnvelopeResult =
  | { readonly ok: true; readonly deletedCount: number | null }
  | {
      readonly ok: false;
      readonly kind: 'outage' | 'malformed';
      readonly status: number | null;
      readonly error: SafePostgrestError | null;
    }
  | {
      readonly ok: false;
      readonly kind: 'client_error';
      readonly status: number | null;
      readonly error: SafePostgrestError;
    };

type ExistingVoteEnvelopeResult =
  | {
      readonly ok: true;
      readonly record: {
        readonly vote: unknown;
        readonly reported: boolean;
        readonly reportReason: unknown;
      } | null;
    }
  | {
      readonly ok: false;
      readonly kind: 'outage' | 'malformed';
      readonly status: number | null;
      readonly error: SafePostgrestError | null;
    };

type UpsertVoteEnvelopeResult =
  | { readonly ok: true }
  | {
      readonly ok: false;
      readonly kind: 'outage' | 'malformed';
      readonly status: number | null;
      readonly error: SafePostgrestError | null;
    }
  | {
      readonly ok: false;
      readonly kind: 'rate_limit' | 'not_eligible' | 'rejected';
      readonly status: number | null;
      readonly error: SafePostgrestError;
    };

type UpdatedReviewEnvelopeResult =
  | {
      readonly ok: true;
      readonly kind: 'found';
      readonly upvotes: number;
      readonly downvotes: number;
      readonly reports: number;
      readonly helpfulnessWeight: number;
    }
  | { readonly ok: true; readonly kind: 'not_found' }
  | {
      readonly ok: false;
      readonly kind: 'outage' | 'malformed';
      readonly status: number | null;
      readonly error: SafePostgrestError | null;
    };

function isUnsafeKey(key: string): boolean {
  return UNSAFE_KEYS.has(key.toLowerCase());
}

function readOwnPropStrict(obj: object, key: string): StrictOwnPropRead {
  if (isUnsafeKey(key) || isUnsafeKey(sanitizeLoneSurrogates(key))) {
    return { ok: false };
  }
  try {
    const present = Object.prototype.hasOwnProperty.call(obj, key);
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

function safeIsAccessibleObject(
  value: unknown
): value is Record<string, unknown> {
  if (value === null || typeof value !== 'object' || safeIsArray(value)) {
    return false;
  }
  try {
    Reflect.ownKeys(value);
    return true;
  } catch {
    return false;
  }
}

function safeIsAccessibleArray(value: unknown): value is readonly unknown[] {
  if (!safeIsArray(value)) {
    return false;
  }
  try {
    const len = value.length;
    if (typeof len !== 'number' || !Number.isSafeInteger(len) || len < 0) {
      return false;
    }
    Reflect.ownKeys(value);
    return true;
  } catch {
    return false;
  }
}

function parsePostgrestHttpStatus(raw: unknown): {
  readonly ok: boolean;
  readonly status: number | null;
} {
  if (raw === undefined) {
    return { ok: true, status: null };
  }
  if (typeof raw !== 'number' || !Number.isFinite(raw)) {
    return { ok: false, status: null };
  }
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

function isGatewayOrServerOutageStatus(status: number | null): boolean {
  if (status === null) return false;
  return (
    GATEWAY_OUTAGE_HTTP_STATUSES.has(status) || (status >= 501 && status < 600)
  );
}

function isAnyOutageStatus(status: number | null): boolean {
  if (status === null) return false;
  return status === 0 || status === 429 || (status >= 500 && status < 600);
}

function isTransientPgErrorCode(code: string | undefined): boolean {
  if (!code) return false;
  const upper = sanitizeLoneSurrogates(code).trim().toUpperCase();
  return (
    upper.startsWith('PGRST00') ||
    upper.startsWith('08') ||
    upper.startsWith('53') ||
    upper.startsWith('57') ||
    upper.startsWith('58')
  );
}

function inspectPostgrestError(rawError: unknown): {
  readonly readable: boolean;
  readonly error: SafePostgrestError;
  readonly errorStatus: number | null;
} {
  if (!safeIsAccessibleObject(rawError)) {
    return { readable: false, error: {}, errorStatus: null };
  }
  const codeProp = readOwnPropStrict(rawError, 'code');
  const messageProp = readOwnPropStrict(rawError, 'message');
  const detailsProp = readOwnPropStrict(rawError, 'details');
  const hintProp = readOwnPropStrict(rawError, 'hint');
  const statusProp = readOwnPropStrict(rawError, 'status');
  if (
    !codeProp.ok ||
    !messageProp.ok ||
    !detailsProp.ok ||
    !hintProp.ok ||
    !statusProp.ok
  ) {
    return { readable: false, error: {}, errorStatus: null };
  }
  const normalized = Object.create(null) as SafePostgrestError;
  if (codeProp.present && typeof codeProp.value === 'string') {
    setOwnProperty(normalized, 'code', codeProp.value);
  }
  if (messageProp.present && typeof messageProp.value === 'string') {
    setOwnProperty(normalized, 'message', messageProp.value);
  }
  if (
    detailsProp.present &&
    (typeof detailsProp.value === 'string' || detailsProp.value === null)
  ) {
    setOwnProperty(normalized, 'details', detailsProp.value);
  }
  if (
    hintProp.present &&
    (typeof hintProp.value === 'string' || hintProp.value === null)
  ) {
    setOwnProperty(normalized, 'hint', hintProp.value);
  }
  let errorStatus: number | null = null;
  if (statusProp.present && statusProp.value !== undefined) {
    const parsedErrStatus = parsePostgrestHttpStatus(statusProp.value);
    if (!parsedErrStatus.ok) {
      return { readable: false, error: {}, errorStatus: null };
    }
    errorStatus = parsedErrStatus.status;
  }
  return { readable: true, error: normalized, errorStatus };
}

function serviceUnavailableResponse(
  error = 'Review voting is temporarily unavailable'
): NextResponse {
  return NextResponse.json(
    {
      ok: false,
      error,
      code: 'SERVICE_UNAVAILABLE',
    },
    { status: 503, headers: REVIEW_VOTE_CORS_HEADERS }
  );
}

function logVoteServiceUnavailable(
  step: string,
  kind: 'outage' | 'malformed' | 'transport_throw',
  status: number | null,
  error: SafePostgrestError | null
): void {
  try {
    log.warn('review vote PostgREST call failed closed', {
      step,
      kind,
      status: status ?? undefined,
      code:
        typeof error?.code === 'string'
          ? sanitizeLoneSurrogates(error.code)
          : undefined,
      message:
        typeof error?.message === 'string'
          ? sanitizeLoneSurrogates(error.message)
          : undefined,
    });
  } catch {
    // Ignore logger failures on adversarial inputs
  }
}

function validateDeleteVoteEnvelope(raw: unknown): DeleteVoteEnvelopeResult {
  if (!safeIsAccessiblePlainRecord(raw)) {
    return { ok: false, kind: 'malformed', status: null, error: null };
  }
  const errorProp = readOwnPropStrict(raw, 'error');
  const dataProp = readOwnPropStrict(raw, 'data');
  const statusProp = readOwnPropStrict(raw, 'status');
  const countProp = readOwnPropStrict(raw, 'count');
  if (!errorProp.ok || !dataProp.ok || !statusProp.ok || !countProp.ok) {
    return { ok: false, kind: 'malformed', status: null, error: null };
  }
  if (!errorProp.present) {
    return { ok: false, kind: 'malformed', status: null, error: null };
  }
  const parsedStatus = parsePostgrestHttpStatus(
    statusProp.present ? statusProp.value : undefined
  );
  if (!parsedStatus.ok) {
    return { ok: false, kind: 'malformed', status: null, error: null };
  }
  const status = parsedStatus.status;
  const rawError = errorProp.value;
  const hasError = rawError !== null && rawError !== undefined;

  if (isAnyOutageStatus(status)) {
    const safeError = hasError ? inspectPostgrestError(rawError).error : null;
    return { ok: false, kind: 'outage', status, error: safeError };
  }

  if (status !== null && (status < 200 || (status >= 300 && status < 400))) {
    return { ok: false, kind: 'malformed', status, error: null };
  }

  if (hasError) {
    const inspected = inspectPostgrestError(rawError);
    if (!inspected.readable) {
      return { ok: false, kind: 'malformed', status, error: null };
    }
    if (status !== null && status >= 200 && status < 300) {
      return { ok: false, kind: 'malformed', status, error: inspected.error };
    }
    if (status === null && inspected.errorStatus !== null) {
      if (isAnyOutageStatus(inspected.errorStatus)) {
        return {
          ok: false,
          kind: 'outage',
          status: inspected.errorStatus,
          error: inspected.error,
        };
      }
      if (inspected.errorStatus < 400) {
        return {
          ok: false,
          kind: 'malformed',
          status: inspected.errorStatus,
          error: inspected.error,
        };
      }
    }
    if (isTransientPgErrorCode(inspected.error.code)) {
      return { ok: false, kind: 'outage', status, error: inspected.error };
    }
    return { ok: false, kind: 'client_error', status, error: inspected.error };
  }

  if (rawError === undefined) {
    return { ok: false, kind: 'malformed', status, error: null };
  }
  if (!countProp.present && !dataProp.present) {
    return { ok: false, kind: 'malformed', status, error: null };
  }
  if (status !== null && (status < 200 || status >= 300)) {
    return { ok: false, kind: 'malformed', status, error: null };
  }
  let deletedCount: number | null = null;
  if (
    countProp.present &&
    countProp.value !== null &&
    countProp.value !== undefined
  ) {
    const c = countProp.value;
    if (
      typeof c !== 'number' ||
      !Number.isSafeInteger(c) ||
      c < 0 ||
      Object.is(c, -0)
    ) {
      return { ok: false, kind: 'malformed', status, error: null };
    }
    deletedCount = c;
  }
  if (
    dataProp.present &&
    dataProp.value !== null &&
    dataProp.value !== undefined &&
    !safeIsAccessibleArray(dataProp.value)
  ) {
    return { ok: false, kind: 'malformed', status, error: null };
  }
  return { ok: true, deletedCount };
}

function validateExistingVoteEnvelope(
  raw: unknown
): ExistingVoteEnvelopeResult {
  if (!safeIsAccessiblePlainRecord(raw)) {
    return { ok: false, kind: 'malformed', status: null, error: null };
  }
  const dataProp = readOwnPropStrict(raw, 'data');
  const errorProp = readOwnPropStrict(raw, 'error');
  const statusProp = readOwnPropStrict(raw, 'status');
  if (!dataProp.ok || !errorProp.ok || !statusProp.ok) {
    return { ok: false, kind: 'malformed', status: null, error: null };
  }
  if (!errorProp.present) {
    return { ok: false, kind: 'malformed', status: null, error: null };
  }
  const parsedStatus = parsePostgrestHttpStatus(
    statusProp.present ? statusProp.value : undefined
  );
  if (!parsedStatus.ok) {
    return { ok: false, kind: 'malformed', status: null, error: null };
  }
  const status = parsedStatus.status;
  const rawError = errorProp.value;
  const hasError = rawError !== null && rawError !== undefined;

  if (isAnyOutageStatus(status)) {
    const safeError = hasError ? inspectPostgrestError(rawError).error : null;
    return { ok: false, kind: 'outage', status, error: safeError };
  }

  if (status !== null && (status < 200 || (status >= 300 && status < 400))) {
    return { ok: false, kind: 'malformed', status, error: null };
  }

  if (hasError) {
    const inspected = inspectPostgrestError(rawError);
    if (!inspected.readable) {
      return { ok: false, kind: 'malformed', status, error: null };
    }
    if (status !== null && status >= 200 && status < 300) {
      return { ok: false, kind: 'malformed', status, error: inspected.error };
    }
    if (status === null && inspected.errorStatus !== null) {
      if (isAnyOutageStatus(inspected.errorStatus)) {
        return {
          ok: false,
          kind: 'outage',
          status: inspected.errorStatus,
          error: inspected.error,
        };
      }
      if (inspected.errorStatus < 400) {
        return {
          ok: false,
          kind: 'malformed',
          status: inspected.errorStatus,
          error: inspected.error,
        };
      }
    }
    if (isTransientPgErrorCode(inspected.error.code)) {
      return { ok: false, kind: 'outage', status, error: inspected.error };
    }
    // Non-outage 4xx (e.g., RLS hiding the voter's own row): preserve existing
    // behavior and proceed to upsert as if no prior vote were read.
    return { ok: true, record: null };
  }

  if (rawError === undefined || !dataProp.present) {
    return { ok: false, kind: 'malformed', status, error: null };
  }
  if (
    status !== null &&
    (status < 200 || status >= 300 || status === 204 || status === 205)
  ) {
    return { ok: false, kind: 'malformed', status, error: null };
  }
  const rawData = dataProp.value;
  if (rawData === null) {
    return { ok: true, record: null };
  }
  if (!safeIsAccessiblePlainRecord(rawData)) {
    return { ok: false, kind: 'malformed', status, error: null };
  }
  const voteProp = readOwnPropStrict(rawData, 'vote');
  const reportedProp = readOwnPropStrict(rawData, 'reported');
  const reportReasonProp = readOwnPropStrict(rawData, 'report_reason');
  if (!voteProp.ok || !reportedProp.ok || !reportReasonProp.ok) {
    return { ok: false, kind: 'malformed', status, error: null };
  }
  return {
    ok: true,
    record: {
      vote: voteProp.value ?? null,
      reported: reportedProp.value === true,
      reportReason: reportReasonProp.value ?? null,
    },
  };
}

function validateUpsertVoteEnvelope(raw: unknown): UpsertVoteEnvelopeResult {
  if (!safeIsAccessiblePlainRecord(raw)) {
    return { ok: false, kind: 'malformed', status: null, error: null };
  }
  const dataProp = readOwnPropStrict(raw, 'data');
  const errorProp = readOwnPropStrict(raw, 'error');
  const statusProp = readOwnPropStrict(raw, 'status');
  if (!dataProp.ok || !errorProp.ok || !statusProp.ok) {
    return { ok: false, kind: 'malformed', status: null, error: null };
  }
  if (!errorProp.present) {
    return { ok: false, kind: 'malformed', status: null, error: null };
  }
  const parsedStatus = parsePostgrestHttpStatus(
    statusProp.present ? statusProp.value : undefined
  );
  if (!parsedStatus.ok) {
    return { ok: false, kind: 'malformed', status: null, error: null };
  }
  const status = parsedStatus.status;
  const rawError = errorProp.value;
  const hasError = rawError !== null && rawError !== undefined;

  // Fail closed on gateway/transport outages (0, 429, 501-599) before inspecting
  // error codes so spoofed bodies cannot mask an upstream outage.
  if (isGatewayOrServerOutageStatus(status)) {
    const safeError = hasError ? inspectPostgrestError(rawError).error : null;
    return { ok: false, kind: 'outage', status, error: safeError };
  }

  if (status !== null && (status < 200 || (status >= 300 && status < 400))) {
    return { ok: false, kind: 'malformed', status, error: null };
  }

  if (hasError) {
    const inspected = inspectPostgrestError(rawError);
    if (!inspected.readable) {
      return { ok: false, kind: 'malformed', status, error: null };
    }
    if (status !== null && status >= 200 && status < 300) {
      return { ok: false, kind: 'malformed', status, error: inspected.error };
    }
    if (status === null && inspected.errorStatus !== null) {
      if (isGatewayOrServerOutageStatus(inspected.errorStatus)) {
        return {
          ok: false,
          kind: 'outage',
          status: inspected.errorStatus,
          error: inspected.error,
        };
      }
      if (inspected.errorStatus < 400) {
        return {
          ok: false,
          kind: 'malformed',
          status: inspected.errorStatus,
          error: inspected.error,
        };
      }
    }
    // Check SQLSTATE 54000 ahead of generic HTTP 500 outage mapping because
    // PostgREST wraps Postgres program_limit_exceeded (54000) in HTTP 500.
    if (inspected.error.code === '54000') {
      return { ok: false, kind: 'rate_limit', status, error: inspected.error };
    }
    if (status === 500 || (status === null && inspected.errorStatus === 500)) {
      return {
        ok: false,
        kind: 'outage',
        status: status ?? 500,
        error: inspected.error,
      };
    }
    if (isTransientPgErrorCode(inspected.error.code)) {
      return { ok: false, kind: 'outage', status, error: inspected.error };
    }
    // The database guard rejects ineligible voters with 42501 and this
    // message (DOS/Rate#613). Other 42501s (a missing grant) are not the
    // voter's fault: they fall through to VOTE_REJECTED.
    if (
      inspected.error.code === '42501' &&
      typeof inspected.error.message === 'string' &&
      inspected.error.message.startsWith(
        'review_votes: account is not eligible'
      )
    ) {
      return {
        ok: false,
        kind: 'not_eligible',
        status,
        error: inspected.error,
      };
    }
    return { ok: false, kind: 'rejected', status, error: inspected.error };
  }

  if (rawError === undefined || !dataProp.present) {
    return { ok: false, kind: 'malformed', status, error: null };
  }
  if (status === 500) {
    return { ok: false, kind: 'outage', status: 500, error: null };
  }
  if (status !== null && (status < 200 || status >= 300)) {
    return { ok: false, kind: 'malformed', status, error: null };
  }
  if (
    dataProp.value !== null &&
    !safeIsAccessibleArray(dataProp.value) &&
    !safeIsAccessiblePlainRecord(dataProp.value)
  ) {
    return { ok: false, kind: 'malformed', status, error: null };
  }
  return { ok: true };
}

function validateUpdatedReviewEnvelope(
  raw: unknown
): UpdatedReviewEnvelopeResult {
  if (!safeIsAccessiblePlainRecord(raw)) {
    return { ok: false, kind: 'malformed', status: null, error: null };
  }
  const dataProp = readOwnPropStrict(raw, 'data');
  const errorProp = readOwnPropStrict(raw, 'error');
  const statusProp = readOwnPropStrict(raw, 'status');
  if (!dataProp.ok || !errorProp.ok || !statusProp.ok) {
    return { ok: false, kind: 'malformed', status: null, error: null };
  }
  if (!dataProp.present || !errorProp.present) {
    return { ok: false, kind: 'malformed', status: null, error: null };
  }
  const parsedStatus = parsePostgrestHttpStatus(
    statusProp.present ? statusProp.value : undefined
  );
  if (!parsedStatus.ok) {
    return { ok: false, kind: 'malformed', status: null, error: null };
  }
  const status = parsedStatus.status;
  const rawError = errorProp.value;

  if (rawError !== null) {
    if (rawError === undefined) {
      return { ok: false, kind: 'malformed', status, error: null };
    }
    const inspected = inspectPostgrestError(rawError);
    const isOutage =
      isAnyOutageStatus(status) ||
      (status === null && isAnyOutageStatus(inspected.errorStatus)) ||
      isTransientPgErrorCode(inspected.error.code);
    return {
      ok: false,
      kind: isOutage ? 'outage' : 'malformed',
      status,
      error: inspected.readable ? inspected.error : null,
    };
  }

  if (isAnyOutageStatus(status)) {
    return { ok: false, kind: 'outage', status, error: null };
  }
  if (
    status !== null &&
    (status < 200 || status >= 300 || status === 204 || status === 205)
  ) {
    return { ok: false, kind: 'malformed', status, error: null };
  }

  const rawData = dataProp.value;
  if (rawData === null) {
    return { ok: true, kind: 'not_found' };
  }
  if (!safeIsAccessiblePlainRecord(rawData)) {
    return { ok: false, kind: 'malformed', status, error: null };
  }
  const idProp = readOwnPropStrict(rawData, 'id');
  const upvotesProp = readOwnPropStrict(rawData, 'upvotes');
  const downvotesProp = readOwnPropStrict(rawData, 'downvotes');
  const reportCountProp = readOwnPropStrict(rawData, 'report_count');
  const helpfulnessWeightProp = readOwnPropStrict(
    rawData,
    'helpfulness_weight'
  );
  if (
    !idProp.ok ||
    !upvotesProp.ok ||
    !downvotesProp.ok ||
    !reportCountProp.ok ||
    !helpfulnessWeightProp.ok
  ) {
    return { ok: false, kind: 'malformed', status, error: null };
  }
  return {
    ok: true,
    kind: 'found',
    upvotes: toSafeVoteCount(upvotesProp.value),
    downvotes: toSafeVoteCount(downvotesProp.value),
    reports: toSafeVoteCount(reportCountProp.value),
    helpfulnessWeight: toSafeHelpfulnessWeight(helpfulnessWeightProp.value, 1),
  };
}

type RevalidationReadEnvelopeResult =
  | { readonly ok: true; readonly data: unknown }
  | { readonly ok: false; readonly missingSchema: boolean };

type VoteRateClient =
  Awaited<ReturnType<typeof authenticateRateRequest>> extends infer A
    ? A extends { ok: true; rateClient: infer C }
      ? C
      : never
    : never;

function validateRevalidationReadEnvelope(
  raw: unknown
): RevalidationReadEnvelopeResult {
  if (!safeIsAccessiblePlainRecord(raw)) {
    return { ok: false, missingSchema: false };
  }
  const dataProp = readOwnPropStrict(raw, 'data');
  const errorProp = readOwnPropStrict(raw, 'error');
  const statusProp = readOwnPropStrict(raw, 'status');
  if (!dataProp.ok || !errorProp.ok || !statusProp.ok) {
    return { ok: false, missingSchema: false };
  }
  if (!errorProp.present) {
    return { ok: false, missingSchema: false };
  }
  const parsedStatus = parsePostgrestHttpStatus(
    statusProp.present ? statusProp.value : undefined
  );
  if (!parsedStatus.ok) {
    return { ok: false, missingSchema: false };
  }
  const status = parsedStatus.status;
  const rawError = errorProp.value;
  const hasError = rawError !== null && rawError !== undefined;

  if (isAnyOutageStatus(status)) {
    return { ok: false, missingSchema: false };
  }
  if (status !== null && (status < 200 || (status >= 300 && status < 400))) {
    return { ok: false, missingSchema: false };
  }

  if (hasError) {
    const inspected = inspectPostgrestError(rawError);
    if (!inspected.readable) {
      return { ok: false, missingSchema: false };
    }
    if (status !== null && status >= 200 && status < 300) {
      return { ok: false, missingSchema: false };
    }
    if (status === null && inspected.errorStatus !== null) {
      if (
        isAnyOutageStatus(inspected.errorStatus) ||
        inspected.errorStatus < 400
      ) {
        return { ok: false, missingSchema: false };
      }
    }
    if (isTransientPgErrorCode(inspected.error.code)) {
      return { ok: false, missingSchema: false };
    }
    return {
      ok: false,
      missingSchema: isItemRelationsMissingSchemaError(inspected.error),
    };
  }

  if (rawError === undefined || !dataProp.present) {
    return { ok: false, missingSchema: false };
  }
  if (
    status !== null &&
    (status < 200 || status >= 300 || status === 204 || status === 205)
  ) {
    return { ok: false, missingSchema: false };
  }
  if (dataProp.value === undefined) {
    return { ok: false, missingSchema: false };
  }
  return { ok: true, data: dataProp.value };
}

async function readRevalidationQuery(
  run: () => PromiseLike<unknown>
): Promise<RevalidationReadEnvelopeResult> {
  try {
    const raw = await run();
    return validateRevalidationReadEnvelope(raw);
  } catch {
    return { ok: false, missingSchema: false };
  }
}

async function revalidateCommittedVoteTags(
  rateClient: VoteRateClient,
  reviewId: string,
  voterId: string
): Promise<void> {
  if (!voteRevalidationLimiter.allow(voterId)) {
    return;
  }
  let tags: string[] = [];
  try {
    tags = await reviewProductTags(rateClient, reviewId);
  } catch {
    return;
  }
  for (let i = 0; i < tags.length; i += 1) {
    const tag = tags[i];
    if (typeof tag !== 'string') continue;
    try {
      revalidateTag(tag, 'max');
    } catch {
      // Ignore outside Next.js static generation runtime
    }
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

function safeReadOwnField(obj: unknown, key: string): unknown {
  if (
    obj === null ||
    typeof obj !== 'object' ||
    isUnsafeKey(key) ||
    isUnsafeKey(sanitizeLoneSurrogates(key))
  ) {
    return undefined;
  }
  try {
    if (!Object.hasOwn(obj, key)) return undefined;
    return (obj as Record<string, unknown>)[key];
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
      if (key === undefined || isUnsafeKey(key)) continue;
      const cleanKey = sanitizeLoneSurrogates(key);
      if (!cleanKey || isUnsafeKey(cleanKey)) continue;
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

function safeNonEmptyString(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const cleaned = sanitizeLoneSurrogates(value).trim();
  return cleaned.length > 0 ? cleaned : null;
}

async function resolveReviewIdParam(
  paramsPromise: Promise<{ id: string }> | undefined | null
): Promise<string> {
  if (!paramsPromise) return '';
  let resolved: unknown;
  try {
    resolved = await paramsPromise;
  } catch {
    return '';
  }
  const rawId = safeReadOwnField(resolved, 'id');
  return typeof rawId === 'string'
    ? sanitizeLoneSurrogates(rawId).replace(CONTROL_CHARS_GLOBAL_RE, '').trim()
    : '';
}

export async function OPTIONS() {
  return new NextResponse(null, {
    status: 204,
    headers: REVIEW_VOTE_CORS_HEADERS,
  });
}

const NOT_ELIGIBLE_AGE_REASON =
  'Account must be at least 7 days old to vote or report reviews.';

function isValidConfirmedTimestamp(raw: unknown): boolean {
  if (typeof raw !== 'string') return false;
  const trimmed = sanitizeLoneSurrogates(raw)
    .replace(CONTROL_CHARS_GLOBAL_RE, '')
    .trim();
  if (!trimmed || trimmed.length > 64) return false;
  const ms = Date.parse(trimmed);
  return Number.isFinite(ms) && ms > 0;
}

/**
 * Review Trust Model Section 9: Voter Eligibility Gate. The database applies
 * the same rules in rate.review_votes_guard (DOS/Rate#613, #771):
 * - Rejects anonymous Supabase sessions (`is_anonymous === true`)
 * - Account must have a confirmed email or phone. The auth server omits these
 *   fields when they are null, so a missing field counts as unconfirmed.
 * - Account must be at least 7 days old; a missing or unparseable
 *   `created_at` fails closed.
 */
export function evaluateVoterEligibility(
  user:
    | {
        created_at?: string | null;
        email_confirmed_at?: string | null;
        phone_confirmed_at?: string | null;
        is_anonymous?: boolean | null;
      }
    | null
    | undefined
): { eligible: boolean; reason?: string } {
  if (user === null || typeof user !== 'object' || safeIsArray(user)) {
    return { eligible: false, reason: NOT_ELIGIBLE_AGE_REASON };
  }
  try {
    // Reject revoked Proxies and objects with throwing prototype traps.
    Object.getPrototypeOf(user);
  } catch {
    return { eligible: false, reason: NOT_ELIGIBLE_AGE_REASON };
  }
  let isAnonymous: unknown;
  let emailConfirmedAt: unknown;
  let phoneConfirmedAt: unknown;
  let createdAt: unknown;
  try {
    isAnonymous = Object.hasOwn(user, 'is_anonymous')
      ? user.is_anonymous
      : undefined;
    emailConfirmedAt = Object.hasOwn(user, 'email_confirmed_at')
      ? user.email_confirmed_at
      : undefined;
    phoneConfirmedAt = Object.hasOwn(user, 'phone_confirmed_at')
      ? user.phone_confirmed_at
      : undefined;
    createdAt = Object.hasOwn(user, 'created_at') ? user.created_at : undefined;
  } catch {
    return { eligible: false, reason: NOT_ELIGIBLE_AGE_REASON };
  }
  if (isAnonymous === true) {
    return {
      eligible: false,
      reason: 'Anonymous accounts cannot vote on reviews.',
    };
  }
  if (
    !isValidConfirmedTimestamp(emailConfirmedAt) &&
    !isValidConfirmedTimestamp(phoneConfirmedAt)
  ) {
    return {
      eligible: false,
      reason: 'Verified email or phone number is required to vote on reviews.',
    };
  }
  const cleanedCreatedAt =
    typeof createdAt === 'string'
      ? sanitizeLoneSurrogates(createdAt)
          .replace(CONTROL_CHARS_GLOBAL_RE, '')
          .trim()
      : '';
  const createdMs =
    cleanedCreatedAt && cleanedCreatedAt.length <= 64
      ? Date.parse(cleanedCreatedAt)
      : NaN;
  if (!Number.isFinite(createdMs) || createdMs <= 0) {
    return { eligible: false, reason: NOT_ELIGIBLE_AGE_REASON };
  }
  const ageDays = (Date.now() - createdMs) / 86_400_000;
  if (!Number.isFinite(ageDays) || ageDays < 7) {
    return { eligible: false, reason: NOT_ELIGIBLE_AGE_REASON };
  }
  return { eligible: true };
}

function toSafeVoteCount(value: unknown): number {
  if (
    typeof value === 'boolean' ||
    typeof value === 'symbol' ||
    value === null ||
    value === undefined
  ) {
    return 0;
  }
  let n: number;
  try {
    n = Number(value);
  } catch {
    return 0;
  }
  return Number.isFinite(n) && n > 0
    ? normalizeZero(Math.min(100_000_000, Math.floor(n)))
    : 0;
}

function toSafeHelpfulnessWeight(value: unknown, fallback = 1): number {
  const safeFallback = Number.isFinite(fallback) ? normalizeZero(fallback) : 1;
  if (
    typeof value === 'boolean' ||
    typeof value === 'symbol' ||
    value === null ||
    value === undefined ||
    (typeof value === 'string' && !value.trim())
  ) {
    return safeFallback;
  }
  let n: number;
  try {
    n = Number(value);
  } catch {
    return safeFallback;
  }
  return Number.isFinite(n)
    ? normalizeZero(Math.max(0, Math.min(10, n)))
    : safeFallback;
}

export async function POST(
  request: NextRequest,
  context: { params: Promise<{ id: string }> }
) {
  try {
    const reviewId = await resolveReviewIdParam(context?.params);

    if (!reviewId || !UUID_REGEX.test(reviewId)) {
      return NextResponse.json(
        { ok: false, error: 'Invalid review ID format (expected UUID)' },
        { status: 400, headers: REVIEW_VOTE_CORS_HEADERS }
      );
    }
    const bodyRead = await readBoundedJsonBody(request);
    if (bodyRead.tooLarge)
      return payloadTooLargeResponse(REVIEW_VOTE_CORS_HEADERS);
    const rawBody = sanitizeJsonValue(bodyRead.value);

    const auth = await authenticateRateRequest(
      request,
      'vote on a review',
      REVIEW_VOTE_CORS_HEADERS
    );
    if (!auth.ok) {
      return auth.response;
    }

    const parsedInput = resolveReviewVoteInput(rawBody);
    if (!parsedInput) {
      return NextResponse.json(
        {
          ok: false,
          error:
            'Invalid vote action; provide voteType in ["up", "down", "report", "clear"] or boolean helpful',
          code: 'INVALID_VOTE_ACTION',
        },
        { status: 400, headers: REVIEW_VOTE_CORS_HEADERS }
      );
    }
    if (parsedInput.error) {
      return NextResponse.json(
        {
          ok: false,
          error: `Invalid report reason; provide reportReason in [${REVIEW_REPORT_REASONS.map((r) => `"${r}"`).join(', ')}]`,
          code: 'INVALID_REPORT_REASON',
        },
        { status: 400, headers: REVIEW_VOTE_CORS_HEADERS }
      );
    }
    const { voteType, reportReason } = parsedInput;
    const { userId: voterId, user, rateClient } = auth;

    // Clearing one's own vote stays open to every signed-in voter, as in the
    // database guard (DOS/Rate#771): an account that voted before the rules
    // applied can still withdraw it.
    const eligibility =
      voteType === 'clear'
        ? { eligible: true as const }
        : evaluateVoterEligibility(user);
    if (!eligibility.eligible) {
      return NextResponse.json(
        {
          ok: false,
          error: eligibility.reason || 'Voter account is not eligible to vote',
          code: 'VOTER_NOT_ELIGIBLE',
        },
        { status: 403, headers: REVIEW_VOTE_CORS_HEADERS }
      );
    }

    // A clear that removed nothing changes no count, so it must not flush the
    // shared caches: clearing is open to every signed-in session and has no
    // rate limit (DOS/Rate#771).
    let votesChanged = true;
    if (voteType === 'clear') {
      let rawDeleteResult: unknown;
      try {
        rawDeleteResult = await rateClient
          .from('review_votes')
          .delete({ count: 'exact' })
          .eq('review_id', reviewId)
          .eq('voter_id', voterId);
      } catch {
        logVoteServiceUnavailable('clear', 'transport_throw', null, null);
        return serviceUnavailableResponse();
      }
      const deleteCheck = validateDeleteVoteEnvelope(rawDeleteResult);
      if (!deleteCheck.ok) {
        if (deleteCheck.kind === 'client_error') {
          return NextResponse.json(
            {
              ok: false,
              error: sanitizePublicApiError(
                deleteCheck.error,
                'Failed to clear review vote'
              ),
            },
            { status: 400, headers: REVIEW_VOTE_CORS_HEADERS }
          );
        }
        logVoteServiceUnavailable(
          'clear',
          deleteCheck.kind,
          deleteCheck.status,
          deleteCheck.error
        );
        return serviceUnavailableResponse();
      }
      votesChanged = deleteCheck.deletedCount !== 0;
    } else {
      // The same vote again changes nothing: no write, no cache flush. Its
      // own row is readable to the voter (RLS); if it is not, vote as before.
      let rawExistingResult: unknown;
      try {
        rawExistingResult = await rateClient
          .from('review_votes')
          .select('vote, reported, report_reason')
          .eq('review_id', reviewId)
          .eq('voter_id', voterId)
          .maybeSingle();
      } catch {
        logVoteServiceUnavailable(
          'dedup_select',
          'transport_throw',
          null,
          null
        );
        return serviceUnavailableResponse();
      }
      const existingCheck = validateExistingVoteEnvelope(rawExistingResult);
      if (!existingCheck.ok) {
        logVoteServiceUnavailable(
          'dedup_select',
          existingCheck.kind,
          existingCheck.status,
          existingCheck.error
        );
        return serviceUnavailableResponse();
      }
      const currentRecord = existingCheck.record;
      const sameVote =
        currentRecord !== null &&
        (voteType === 'report'
          ? currentRecord.reported &&
            currentRecord.vote === null &&
            currentRecord.reportReason === reportReason
          : currentRecord.vote === voteType && !currentRecord.reported);
      if (sameVote) votesChanged = false;
    }
    if (voteType !== 'clear' && votesChanged) {
      const votePayload: {
        review_id: string;
        voter_id: string;
        vote: 'up' | 'down' | null;
        reported: boolean;
        report_reason: ReviewReportReason | null;
      } =
        voteType === 'report'
          ? {
              review_id: reviewId,
              voter_id: voterId,
              vote: null,
              reported: true,
              report_reason: reportReason,
            }
          : {
              review_id: reviewId,
              voter_id: voterId,
              vote: voteType,
              reported: false,
              report_reason: null,
            };

      let rawUpsertResult: unknown;
      try {
        rawUpsertResult = await rateClient
          .from('review_votes')
          .upsert(votePayload, { onConflict: 'review_id,voter_id' });
      } catch {
        logVoteServiceUnavailable('upsert', 'transport_throw', null, null);
        return serviceUnavailableResponse();
      }

      const upsertCheck = validateUpsertVoteEnvelope(rawUpsertResult);
      if (!upsertCheck.ok) {
        if (upsertCheck.kind === 'not_eligible') {
          return NextResponse.json(
            {
              ok: false,
              error: 'Voter account is not eligible to vote on reviews.',
              code: 'VOTER_NOT_ELIGIBLE',
            },
            { status: 403, headers: REVIEW_VOTE_CORS_HEADERS }
          );
        }
        // The database counts 60 vote actions per rolling hour (#1400).
        if (upsertCheck.kind === 'rate_limit') {
          return rateLimitExceededResponse(
            'Rate limit exceeded (maximum 60 vote actions per hour)',
            REVIEW_VOTE_CORS_HEADERS,
            3600
          );
        }
        if (upsertCheck.kind !== 'rejected') {
          logVoteServiceUnavailable(
            'upsert',
            upsertCheck.kind,
            upsertCheck.status,
            upsertCheck.error
          );
          return serviceUnavailableResponse();
        }
        const rejectedError = upsertCheck.error;
        try {
          log.warn('vote upsert rejected', {
            code:
              typeof rejectedError.code === 'string'
                ? sanitizeLoneSurrogates(rejectedError.code)
                : undefined,
            message:
              typeof rejectedError.message === 'string'
                ? sanitizeLoneSurrogates(rejectedError.message)
                : undefined,
          });
        } catch {
          // Ignore logger failure on adversarial objects
        }
        return NextResponse.json(
          {
            ok: false,
            error: sanitizePublicApiError(
              rejectedError,
              'Failed to record review vote'
            ),
            code: 'VOTE_REJECTED',
          },
          { status: 400, headers: REVIEW_VOTE_CORS_HEADERS }
        );
      }
    }

    // This product's reviews and page only, not the whole catalogue
    // (DOS/Rate#1306); global review lists and stats catch up on their own
    // interval. Run at most once per request once the vote write has committed,
    // even if the subsequent read fails or returns not_found.
    let revalidationExecuted = false;
    const flushCommittedVoteCaches = async (): Promise<void> => {
      if (!votesChanged || revalidationExecuted) {
        return;
      }
      revalidationExecuted = true;
      await revalidateCommittedVoteTags(rateClient, reviewId, voterId);
    };

    let rawUpdatedReviewResult: unknown;
    try {
      rawUpdatedReviewResult = await rateClient
        .from('reviews')
        .select('id, upvotes, downvotes, report_count, helpfulness_weight')
        .eq('id', reviewId)
        .maybeSingle();
    } catch {
      logVoteServiceUnavailable(
        'post_write_select',
        'transport_throw',
        null,
        null
      );
      await flushCommittedVoteCaches();
      return serviceUnavailableResponse();
    }

    const updatedReviewCheck = validateUpdatedReviewEnvelope(
      rawUpdatedReviewResult
    );
    if (!updatedReviewCheck.ok) {
      logVoteServiceUnavailable(
        'post_write_select',
        updatedReviewCheck.kind,
        updatedReviewCheck.status,
        updatedReviewCheck.error
      );
      await flushCommittedVoteCaches();
      return serviceUnavailableResponse();
    }
    if (updatedReviewCheck.kind === 'not_found') {
      await flushCommittedVoteCaches();
      return NextResponse.json(
        { ok: false, error: 'Review not found after vote update' },
        { status: 404, headers: REVIEW_VOTE_CORS_HEADERS }
      );
    }

    await flushCommittedVoteCaches();

    return NextResponse.json(
      {
        ok: true,
        mode: 'authenticated',
        reviewId,
        voteType,
        upvotes: updatedReviewCheck.upvotes,
        downvotes: updatedReviewCheck.downvotes,
        reports: updatedReviewCheck.reports,
        helpfulnessWeight: updatedReviewCheck.helpfulnessWeight,
      },
      {
        status: 200,
        headers: REVIEW_VOTE_CORS_HEADERS,
      }
    );
  } catch (error) {
    log.error('vote failed', { error: serializeError(error) });
    return NextResponse.json(
      {
        ok: false,
        error: 'Failed to vote on review',
      },
      { status: 500, headers: REVIEW_VOTE_CORS_HEADERS }
    );
  }
}

/**
 * The cache tags of a review's product (its variant master): its reviews and
 * its page. None when they cannot be read; the caches then catch up on their
 * own interval.
 */
async function reviewProductTags(
  rateClient: VoteRateClient,
  reviewId: string
): Promise<string[]> {
  try {
    let productId: string | null = null;
    let itemId: string | null = null;
    const reviewWithItem = await readRevalidationQuery(() =>
      rateClient
        .from('reviews')
        .select('product_id, item_id')
        .eq('id', reviewId)
        .maybeSingle()
    );

    if (!reviewWithItem.ok && reviewWithItem.missingSchema) {
      const reviewFallback = await readRevalidationQuery(() =>
        rateClient
          .from('reviews')
          .select('product_id')
          .eq('id', reviewId)
          .maybeSingle()
      );
      productId =
        reviewFallback.ok && safeIsAccessiblePlainRecord(reviewFallback.data)
          ? safeNonEmptyString(safeGetOwn(reviewFallback.data, 'product_id'))
          : null;
    } else if (
      reviewWithItem.ok &&
      safeIsAccessiblePlainRecord(reviewWithItem.data)
    ) {
      productId = safeNonEmptyString(
        safeGetOwn(reviewWithItem.data, 'product_id')
      );
      itemId = safeNonEmptyString(safeGetOwn(reviewWithItem.data, 'item_id'));
    }

    const tags = new Set<string>();
    let resolvedItemId = itemId;

    if (productId) {
      const listing = await readRevalidationQuery(() =>
        rateClient
          .from('products')
          .select('cluster_id')
          .eq('id', productId)
          .maybeSingle()
      );
      const clusterId =
        listing.ok && safeIsAccessiblePlainRecord(listing.data)
          ? safeNonEmptyString(safeGetOwn(listing.data, 'cluster_id'))
          : null;
      if (clusterId) {
        tags.add(masterReviewsCacheTag(clusterId));
        const master = await readRevalidationQuery(() =>
          rateClient
            .from('master_products')
            .select('slug, item_id')
            .eq('id', clusterId)
            .maybeSingle()
        );
        if (!master.ok && master.missingSchema) {
          const masterFallback = await readRevalidationQuery(() =>
            rateClient
              .from('master_products')
              .select('slug')
              .eq('id', clusterId)
              .maybeSingle()
          );
          const fallbackSlug =
            masterFallback.ok &&
            safeIsAccessiblePlainRecord(masterFallback.data)
              ? safeNonEmptyString(safeGetOwn(masterFallback.data, 'slug'))
              : null;
          if (fallbackSlug) tags.add(productCacheTag(fallbackSlug));
        } else if (master.ok && safeIsAccessiblePlainRecord(master.data)) {
          const masterSlug = safeNonEmptyString(
            safeGetOwn(master.data, 'slug')
          );
          if (masterSlug) tags.add(productCacheTag(masterSlug));
          const masterItemId = safeNonEmptyString(
            safeGetOwn(master.data, 'item_id')
          );
          if (!resolvedItemId && masterItemId) {
            resolvedItemId = masterItemId;
          }
        }
      }
    }

    if (resolvedItemId) {
      const untypedClient = rateClient as unknown as {
        from: (t: string) => {
          select: (c: string) => {
            eq: (
              col: string,
              val: string
            ) => {
              maybeSingle: () => PromiseLike<unknown>;
              limit: (n: number) => PromiseLike<unknown>;
            };
          };
        };
      };
      const [itemSettled, linkedMastersSettled] = await Promise.allSettled([
        readRevalidationQuery(() =>
          untypedClient
            .from('items')
            .select('slug')
            .eq('id', resolvedItemId)
            .maybeSingle()
        ),
        readRevalidationQuery(() =>
          untypedClient
            .from('master_products')
            .select('id, slug')
            .eq('item_id', resolvedItemId)
            .limit(50)
        ),
      ]);
      const itemSlug =
        itemSettled.status === 'fulfilled' &&
        itemSettled.value.ok &&
        safeIsAccessiblePlainRecord(itemSettled.value.data)
          ? safeNonEmptyString(safeGetOwn(itemSettled.value.data, 'slug'))
          : null;
      if (itemSlug) {
        tags.add(productCacheTag(itemSlug));
      }
      if (
        linkedMastersSettled.status === 'fulfilled' &&
        linkedMastersSettled.value.ok &&
        safeIsAccessibleArray(linkedMastersSettled.value.data)
      ) {
        const linkedMasters = linkedMastersSettled.value.data;
        const len = safeArrayLength(linkedMasters);
        if (len > 0) {
          let ownKeys: string[] = [];
          try {
            ownKeys = Object.getOwnPropertyNames(linkedMasters);
          } catch {
            ownKeys = [];
          }
          const indices: number[] = [];
          for (let i = 0; i < ownKeys.length; i += 1) {
            const k = ownKeys[i];
            if (typeof k === 'string' && isArrayIndexKey(k, len)) {
              appendItem(indices, Number.parseInt(k, 10));
            }
          }
          indices.sort((a, b) => a - b);
          for (let i = 0; i < indices.length; i += 1) {
            const idx = indices[i];
            if (idx === undefined) continue;
            let entry: unknown;
            try {
              entry = linkedMasters[idx];
            } catch {
              continue;
            }
            if (!safeIsAccessiblePlainRecord(entry)) continue;
            const mId = safeNonEmptyString(safeGetOwn(entry, 'id'));
            if (mId) tags.add(masterReviewsCacheTag(mId));
            const mSlug = safeNonEmptyString(safeGetOwn(entry, 'slug'));
            if (mSlug) tags.add(productCacheTag(mSlug));
          }
        }
      }
    }

    const out: string[] = [];
    for (const tag of tags) {
      appendItem(out, tag);
    }
    return out;
  } catch {
    return [];
  }
}
