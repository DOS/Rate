import 'server-only';
import { cache } from 'react';
import {
  POINT_AI_WEIGHT_SHARE,
  POINT_CLUSTER_OVERLAP,
  POINT_WRITER_SHARE_CAP,
  REVIEW_POINT_MAX,
  REVIEW_POINT_MIN,
  assignPointCriterion,
  comparablePoint,
  decayedWeight,
  hasContent,
  isEvasiveCon,
  pointTokens,
  wordOverlap,
} from '@repo/shared-data/rules';
import {
  RateDataUnavailableError,
  fetchAllRows,
  getRateClient,
} from '../../lib/rate-api';
import {
  isItemRelationsMissingSchemaError,
  sanitizeRelationUuid,
} from '../../lib/item-relations';
import {
  eligiblePointReviewWeight,
  isPointLineBeforeCutoff,
  normalizePointCriterionKey,
  preferProductPointsMethod,
  type PointEligibleReviewCandidate,
  type PointReviewLineCandidate,
  type StoredProductPointRow,
} from '../../lib/product-points-display';
import {
  RATE_CACHE_TAGS,
  masterReviewsCacheTag,
  productCacheTag,
  withRateDataCache,
} from './cache-tags';
import {
  appendItem,
  isPlainRecord,
  normalizeZero,
  safeIsArray,
} from '@/lib/client-guards';
import { isRateDataUnavailableError } from '@/lib/isr-guards';

export interface MasterProductPointsData {
  rows: StoredProductPointRow[];
  /** Distinct eligible reviews in `rate.review_points` counted up to `updated_at`. */
  reviewCount: number;
}

const MASTER_UUID_REGEX =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SAFE_PRODUCT_SLUG_REGEX = /^[a-z0-9._-]{1,120}$/;
const SAFE_CATEGORY_SLUG_REGEX = /^[a-z_-]{2,64}$/;
const DISALLOWED_SLUG_TOKEN_REGEX =
  /^(?:null|undefined|nan|none|infinity|-infinity|true|false|__proto__|constructor|prototype|tostring|valueof|hasownproperty)$/i;

export interface ProductPointsDeps {
  readonly client?: ReturnType<typeof getRateClient>;
}

const UNSAFE_OBJECT_KEYS_LOWER = new Set([
  '__proto__',
  'constructor',
  'prototype',
  'tostring',
  'valueof',
  'hasownproperty',
]);
const ARRAY_INDEX_REGEX = /^(?:0|[1-9]\d*)$/;
const MAX_ARRAY_ELEMENTS = 50_000;
const MAX_REVIEW_POINTS_PER_REVIEW = 500;
const MAX_SAFE_COUNT = 100_000_000;

function isUnsafeObjectKey(key: string): boolean {
  return (
    typeof key !== 'string' || UNSAFE_OBJECT_KEYS_LOWER.has(key.toLowerCase())
  );
}

function safeObjectKeys(value: object): string[] {
  try {
    return Object.keys(value);
  } catch {
    return [];
  }
}

function isArrayIndexKey(key: string): boolean {
  if (!ARRAY_INDEX_REGEX.test(key)) return false;
  const idx = Number(key);
  return Number.isSafeInteger(idx) && idx >= 0 && idx < 4_294_967_295;
}

function stripLoneSurrogates(value: string): string {
  if (value.length === 0) return '';
  let out = '';
  let chunkStart = 0;
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = i + 1 < value.length ? value.charCodeAt(i + 1) : 0;
      if (next >= 0xdc00 && next <= 0xdfff) {
        i += 1;
        continue;
      }
      out += value.slice(chunkStart, i);
      chunkStart = i + 1;
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      out += value.slice(chunkStart, i);
      chunkStart = i + 1;
    }
  }
  if (chunkStart === 0) return value;
  return out + value.slice(chunkStart);
}

function truncateUtf16Safe(value: string, maxLen: number): string {
  if (maxLen <= 0 || value.length === 0) return '';
  if (value.length <= maxLen) return value;
  let end = maxLen;
  const lastCode = value.charCodeAt(end - 1);
  if (lastCode >= 0xd800 && lastCode <= 0xdbff) {
    end -= 1;
  }
  return value.slice(0, end);
}

function sanitizeTextField(value: unknown, maxLen: number): string | null {
  if (typeof value !== 'string') return null;
  const bounded = truncateUtf16Safe(value, maxLen * 2);
  return truncateUtf16Safe(stripLoneSurrogates(bounded), maxLen);
}

function sanitizeNonNegativeMetric(value: unknown): number | string {
  if (typeof value === 'number') {
    if (!Number.isFinite(value) || value < 0) return 0;
    return normalizeZero(value);
  }
  if (typeof value === 'string') {
    const trimmed = truncateUtf16Safe(stripLoneSurrogates(value), 64).trim();
    if (!trimmed) return 0;
    const parsed = Number(trimmed);
    if (!Number.isFinite(parsed) || parsed < 0) return 0;
    return parsed === 0 ? 0 : trimmed;
  }
  return 0;
}

function sanitizeNonNegativeIntegerMetric(value: unknown): number | string {
  if (typeof value === 'number') {
    if (!Number.isFinite(value) || value < 0) return 0;
    return Math.min(MAX_SAFE_COUNT, Math.trunc(normalizeZero(value)));
  }
  if (typeof value === 'string') {
    const trimmed = truncateUtf16Safe(stripLoneSurrogates(value), 64).trim();
    if (!trimmed) return 0;
    const parsed = Number(trimmed);
    if (!Number.isFinite(parsed) || parsed < 0) return 0;
    return parsed === 0 ? 0 : trimmed;
  }
  return 0;
}

function ownProp(record: Record<string, unknown>, key: string): unknown {
  if (typeof record !== 'object' || record === null || isUnsafeObjectKey(key)) {
    return undefined;
  }
  try {
    if (!Object.prototype.hasOwnProperty.call(record, key)) {
      return undefined;
    }
    return record[key];
  } catch {
    return undefined;
  }
}

function denseArrayElements(
  value: unknown,
  maxItems = MAX_ARRAY_ELEMENTS
): unknown[] {
  if (!safeIsArray(value) || maxItems <= 0) return [];
  const keys = safeObjectKeys(value);
  const out: unknown[] = [];
  for (let i = 0; i < keys.length && out.length < maxItems; i += 1) {
    const key = keys[i];
    if (key === undefined || !isArrayIndexKey(key)) continue;
    try {
      out.push(value[Number(key)]);
    } catch {
      // Ignore throwing index getters or revoked proxies.
    }
  }
  return out;
}

function hasClientFromMethod(value: object): boolean {
  try {
    let cur: object | null = value;
    let depth = 0;
    while (cur && cur !== Object.prototype && depth < 16) {
      depth += 1;
      if (Object.prototype.hasOwnProperty.call(cur, 'from')) {
        const desc = Object.getOwnPropertyDescriptor(cur, 'from');
        return Boolean(
          desc && 'value' in desc && typeof desc.value === 'function'
        );
      }
      cur = Object.getPrototypeOf(cur);
    }
    return false;
  } catch {
    return false;
  }
}

function resolveClient(
  deps?: ProductPointsDeps
): ReturnType<typeof getRateClient> {
  if (isPlainRecord(deps)) {
    const candidate = ownProp(deps, 'client');
    if (
      typeof candidate === 'object' &&
      candidate !== null &&
      !safeIsArray(candidate) &&
      hasClientFromMethod(candidate)
    ) {
      return candidate as ReturnType<typeof getRateClient>;
    }
  }
  return getRateClient();
}

function readErrorDetails(error: unknown): {
  code: unknown;
  message: string | undefined;
  status: unknown;
} {
  if (!isPlainRecord(error)) {
    return { code: undefined, message: undefined, status: undefined };
  }
  const rawMessage = ownProp(error, 'message');
  return {
    code: ownProp(error, 'code'),
    message: typeof rawMessage === 'string' ? rawMessage : undefined,
    status: ownProp(error, 'status'),
  };
}

function isMissingProductPointsSchemaError(
  error: unknown,
  responseStatus?: unknown
): boolean {
  if (isRateDataUnavailableError(error)) return false;
  if (!isPlainRecord(error)) return false;
  return isItemRelationsMissingSchemaError(error, responseStatus);
}

function safeReadOwnEnvelopeProp(
  record: Record<string, unknown>,
  key: string
):
  | { readonly ok: true; readonly present: boolean; readonly value: unknown }
  | { readonly ok: false } {
  if (!isPlainRecord(record)) {
    return { ok: false };
  }
  try {
    const present = Object.prototype.hasOwnProperty.call(record, key);
    return {
      ok: true,
      present,
      value: present ? record[key] : undefined,
    };
  } catch {
    return { ok: false };
  }
}

function parseEnvelopeHttpStatus(raw: unknown): {
  readonly ok: boolean;
  readonly status: number | null;
} {
  if (raw === undefined) {
    return { ok: true, status: null };
  }
  if (typeof raw === 'number') {
    if (!Number.isInteger(raw) || raw < 100 || raw >= 600) {
      return { ok: false, status: null };
    }
    return { ok: true, status: raw };
  }
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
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

function isNonActionablePostgrestStatus(status: number | null): boolean {
  return (
    status !== null &&
    (status < 200 ||
      status === 204 ||
      status === 205 ||
      (status >= 300 && status < 400) ||
      status === 429 ||
      status >= 500)
  );
}

function readStrictPlainRecordArray(
  value: unknown,
  maxItems = MAX_ARRAY_ELEMENTS
):
  | { readonly ok: true; readonly items: Record<string, unknown>[] }
  | { readonly ok: false } {
  if (!safeIsArray(value) || maxItems <= 0) {
    return { ok: false };
  }
  let length: number;
  try {
    length = value.length;
  } catch {
    return { ok: false };
  }
  if (
    typeof length !== 'number' ||
    !Number.isSafeInteger(length) ||
    length < 0 ||
    length > maxItems
  ) {
    return { ok: false };
  }
  if (length === 0) {
    return { ok: true, items: [] };
  }
  let keys: string[];
  try {
    keys = Object.keys(value);
  } catch {
    return { ok: false };
  }
  // Verify every index 0..length-1 is an own enumerable index without probing
  // holes on sparse Proxy arrays.
  let seenIndices = 0;
  for (let k = 0; k < keys.length; k += 1) {
    const key = keys[k];
    if (key !== undefined && isArrayIndexKey(key) && Number(key) < length) {
      seenIndices += 1;
    }
  }
  if (seenIndices !== length) {
    return { ok: false };
  }
  const out: Record<string, unknown>[] = [];
  for (let i = 0; i < length; i += 1) {
    let hasOwnIndex: boolean;
    try {
      hasOwnIndex = Object.prototype.hasOwnProperty.call(value, i);
    } catch {
      return { ok: false };
    }
    if (!hasOwnIndex) {
      return { ok: false };
    }
    let item: unknown;
    try {
      item = value[i];
    } catch {
      return { ok: false };
    }
    if (!isPlainRecord(item)) {
      return { ok: false };
    }
    appendItem(out, item);
  }
  return { ok: true, items: out };
}

function readDbResponse(raw: unknown): {
  data: unknown;
  hasData: boolean;
  error: unknown;
  status: number | null;
  hasError: boolean;
  isServerStatusFailure: boolean;
  count: number | null;
} {
  if (!isPlainRecord(raw)) {
    return {
      data: null,
      hasData: false,
      error: { message: 'Malformed database response envelope' },
      status: null,
      hasError: true,
      isServerStatusFailure: true,
      count: null,
    };
  }
  const statusProp = safeReadOwnEnvelopeProp(raw, 'status');
  const errorProp = safeReadOwnEnvelopeProp(raw, 'error');
  const dataProp = safeReadOwnEnvelopeProp(raw, 'data');
  const countProp = safeReadOwnEnvelopeProp(raw, 'count');
  if (!statusProp.ok || !errorProp.ok || !dataProp.ok || !countProp.ok) {
    return {
      data: null,
      hasData: false,
      error: { message: 'Unreadable database response envelope' },
      status: null,
      hasError: true,
      isServerStatusFailure: true,
      count: null,
    };
  }
  if (!dataProp.present && !errorProp.present) {
    return {
      data: null,
      hasData: false,
      error: { message: 'Empty database response envelope' },
      status: null,
      hasError: true,
      isServerStatusFailure: true,
      count: null,
    };
  }
  const rawError = errorProp.present ? errorProp.value : null;
  const rawStatus = statusProp.present ? statusProp.value : undefined;
  if (rawStatus === 0 && rawError !== null && rawError !== undefined) {
    return {
      data: null,
      hasData: dataProp.present,
      error: rawError,
      status: 0,
      hasError: true,
      isServerStatusFailure: true,
      count: null,
    };
  }
  const parsedStatus = parseEnvelopeHttpStatus(rawStatus);
  if (!parsedStatus.ok) {
    return {
      data: null,
      hasData: dataProp.present,
      error: { message: 'Invalid database HTTP status' },
      status: null,
      hasError: true,
      isServerStatusFailure: true,
      count: null,
    };
  }
  const status = parsedStatus.status;
  if (isNonActionablePostgrestStatus(status)) {
    return {
      data: null,
      hasData: dataProp.present,
      error:
        rawError !== null && rawError !== undefined
          ? rawError
          : { status, message: `HTTP ${status}` },
      status,
      hasError: true,
      isServerStatusFailure: true,
      count: null,
    };
  }
  if (rawError !== null && rawError !== undefined) {
    let errIsServerStatus = false;
    if (isPlainRecord(rawError)) {
      const errStatusProp = safeReadOwnEnvelopeProp(rawError, 'status');
      if (!errStatusProp.ok) {
        errIsServerStatus = true;
      } else if (errStatusProp.present) {
        const parsedErrStatus = parseEnvelopeHttpStatus(errStatusProp.value);
        if (
          !parsedErrStatus.ok ||
          isNonActionablePostgrestStatus(parsedErrStatus.status)
        ) {
          errIsServerStatus = true;
        }
      }
    }
    return {
      data: null,
      hasData: dataProp.present,
      error: rawError,
      status,
      hasError: true,
      isServerStatusFailure: errIsServerStatus,
      count: null,
    };
  }
  if (
    status !== null &&
    (status < 200 || status === 204 || status === 205 || status >= 300)
  ) {
    return {
      data: null,
      hasData: dataProp.present,
      error: { status, message: `HTTP ${status}` },
      status,
      hasError: true,
      isServerStatusFailure: true,
      count: null,
    };
  }
  const rawCount = countProp.present ? countProp.value : null;
  const count =
    typeof rawCount === 'number' && Number.isFinite(rawCount) && rawCount >= 0
      ? Math.min(MAX_SAFE_COUNT, Math.trunc(normalizeZero(rawCount)))
      : null;
  return {
    data: dataProp.present ? dataProp.value : undefined,
    hasData: dataProp.present,
    error: null,
    status,
    hasError: false,
    isServerStatusFailure: false,
    count,
  };
}

function normalizePagedDbResponse<T>(
  raw: unknown,
  options: { ignoreMissingSchema?: boolean } = {}
): {
  data: T[] | null;
  error: { message: string; code?: string } | null;
  count?: number | null;
} {
  const {
    data,
    hasData,
    error,
    status,
    hasError,
    isServerStatusFailure,
    count,
  } = readDbResponse(raw);
  if (hasError) {
    if (
      !isServerStatusFailure &&
      options.ignoreMissingSchema &&
      isMissingProductPointsSchemaError(error, status)
    ) {
      return { data: [], error: null, count: 0 };
    }
    const { code, message, status: errStatus } = readErrorDetails(error);
    const parsedErrStatus = parseEnvelopeHttpStatus(errStatus);
    const errStatusNum = parsedErrStatus.ok ? parsedErrStatus.status : null;
    const effective5xx =
      status !== null && status >= 500
        ? status
        : errStatusNum !== null && errStatusNum >= 500
          ? errStatusNum
          : undefined;
    // Never forward PGRST103 on HTTP 5xx or non-actionable/envelope failures,
    // which would otherwise short-circuit fetchAllRows pagination on from > 0
    // as a clean end-of-range.
    const safeCode =
      effective5xx !== undefined
        ? `HTTP_${Math.trunc(effective5xx)}`
        : isServerStatusFailure
          ? 'ENVELOPE_ERROR'
          : typeof code === 'string'
            ? code
            : undefined;
    return {
      data: null,
      error: {
        message: message ?? 'unknown error',
        ...(safeCode ? { code: safeCode } : {}),
      },
      count: null,
    };
  }
  if (!hasData) {
    return {
      data: null,
      error: { message: 'Malformed database response data' },
      count: null,
    };
  }
  const validated = readStrictPlainRecordArray(data);
  if (!validated.ok) {
    return {
      data: null,
      error: { message: 'Malformed database response data' },
      count: null,
    };
  }
  return {
    data: validated.items as T[],
    error: null,
    count,
  };
}

function parseStoredProductPointRow(
  raw: unknown
): StoredProductPointRow | null {
  if (!isPlainRecord(raw)) return null;
  const rawMethod = ownProp(raw, 'method');
  const rawKind = ownProp(raw, 'kind');
  const rawLabel = ownProp(raw, 'label');
  const rawUpdatedAt = ownProp(raw, 'updated_at');
  const rawId = ownProp(raw, 'id');
  const rawMasterId = ownProp(raw, 'master_id');
  const rawCriterionKey = ownProp(raw, 'criterion_key');
  const rawSupport = ownProp(raw, 'support');
  const rawReviewerCount = ownProp(raw, 'reviewer_count');
  const rawHasExpert = ownProp(raw, 'has_expert');
  const rawHasOwnWords = ownProp(raw, 'has_own_words');
  const rawFirstSeen = ownProp(raw, 'first_seen');
  const rawLastSeen = ownProp(raw, 'last_seen');

  const cleanId = sanitizeTextField(rawId, 128) ?? '';
  const cleanCriterionKey = sanitizeTextField(rawCriterionKey, 64);
  const cleanKind = sanitizeTextField(rawKind, 32) ?? '';
  const cleanLabel = sanitizeTextField(rawLabel, 500) ?? '';
  const cleanFirstSeen = sanitizeTextField(rawFirstSeen, 64) ?? undefined;
  const cleanLastSeen = sanitizeTextField(rawLastSeen, 64) ?? undefined;
  const cleanMethod = sanitizeTextField(rawMethod, 32) ?? '';
  const cleanUpdatedAt = sanitizeTextField(rawUpdatedAt, 64) ?? '';
  const cleanMasterId = sanitizeTextField(rawMasterId, 128);

  return {
    id: cleanId,
    criterion_key: cleanCriterionKey,
    kind: cleanKind,
    label: cleanLabel,
    support: sanitizeNonNegativeMetric(rawSupport),
    reviewer_count: sanitizeNonNegativeIntegerMetric(rawReviewerCount),
    has_expert: rawHasExpert === true,
    has_own_words:
      typeof rawHasOwnWords === 'boolean' ? rawHasOwnWords : undefined,
    first_seen: cleanFirstSeen,
    last_seen: cleanLastSeen,
    method: cleanMethod,
    updated_at: cleanUpdatedAt,
    ...(cleanMasterId !== null ? { master_id: cleanMasterId } : {}),
  };
}

function parseReviewFlagRecord(
  raw: unknown
): { include_in_rating: boolean | null; verdict: string | null } | null {
  if (!isPlainRecord(raw)) return null;
  const rawInclude = ownProp(raw, 'include_in_rating');
  const rawVerdict = ownProp(raw, 'verdict');
  return {
    include_in_rating: typeof rawInclude === 'boolean' ? rawInclude : null,
    verdict: typeof rawVerdict === 'string' ? rawVerdict : null,
  };
}

function parseReviewPointLine(raw: unknown): PointReviewLineCandidate | null {
  if (!isPlainRecord(raw)) return null;
  const rawId = ownProp(raw, 'id');
  const rawKind = ownProp(raw, 'kind');
  const rawCriterionKey = ownProp(raw, 'criterion_key');
  const rawBody = ownProp(raw, 'body');
  const rawMethod = ownProp(raw, 'method');
  const rawCreatedAt = ownProp(raw, 'created_at');
  return {
    id: sanitizeTextField(rawId, 128),
    kind: sanitizeTextField(rawKind, 32),
    criterion_key: sanitizeTextField(rawCriterionKey, 64),
    body: sanitizeTextField(rawBody, 1000),
    method: sanitizeTextField(rawMethod, 32),
    created_at: sanitizeTextField(rawCreatedAt, 64),
  };
}

function parseEligibleReviewRow(
  raw: unknown
): PointEligibleReviewCandidate | null {
  if (!isPlainRecord(raw)) return null;
  const rawId = ownProp(raw, 'id');
  const id = (sanitizeTextField(rawId, 128) ?? '').trim();
  if (!id) return null;

  const rawReviewerType = ownProp(raw, 'reviewer_type');
  const rawHelpfulness = ownProp(raw, 'helpfulness_weight');
  const rawCreatedAt = ownProp(raw, 'created_at');
  const rawPlatformCreatedAt = ownProp(raw, 'platform_created_at');
  const rawCriteriaVersion = ownProp(raw, 'criteria_version');
  const rawReviewPoints = ownProp(raw, 'review_points');
  const rawReviewFlags = ownProp(raw, 'review_flags');

  let reviewPoints: PointReviewLineCandidate[] | null = null;
  if (safeIsArray(rawReviewPoints)) {
    reviewPoints = [];
    for (const item of denseArrayElements(
      rawReviewPoints,
      MAX_REVIEW_POINTS_PER_REVIEW
    )) {
      const parsedPoint = parseReviewPointLine(item);
      if (parsedPoint) {
        reviewPoints.push(parsedPoint);
      }
    }
  }

  let reviewFlags: {
    include_in_rating: boolean | null;
    verdict: string | null;
  } | null = null;
  if (safeIsArray(rawReviewFlags)) {
    for (const entry of denseArrayElements(rawReviewFlags, 32)) {
      const parsedFlag = parseReviewFlagRecord(entry);
      if (parsedFlag) {
        reviewFlags = parsedFlag;
        break;
      }
    }
  } else {
    reviewFlags = parseReviewFlagRecord(rawReviewFlags);
  }

  let helpfulnessWeight: number | string | null = null;
  if (
    typeof rawHelpfulness === 'number' &&
    Number.isFinite(rawHelpfulness) &&
    rawHelpfulness >= 0
  ) {
    helpfulnessWeight = normalizeZero(rawHelpfulness);
  } else if (typeof rawHelpfulness === 'string') {
    const trimmed = truncateUtf16Safe(
      stripLoneSurrogates(rawHelpfulness),
      64
    ).trim();
    const parsed = trimmed ? Number(trimmed) : NaN;
    if (Number.isFinite(parsed) && parsed >= 0) {
      helpfulnessWeight = parsed === 0 ? 0 : trimmed;
    }
  }

  return {
    id,
    reviewer_type: sanitizeTextField(rawReviewerType, 32),
    helpfulness_weight: helpfulnessWeight,
    created_at: sanitizeTextField(rawCreatedAt, 64),
    platform_created_at: sanitizeTextField(rawPlatformCreatedAt, 64),
    criteria_version:
      typeof rawCriteriaVersion === 'number' &&
      Number.isFinite(rawCriteriaVersion) &&
      rawCriteriaVersion >= 0
        ? normalizeZero(rawCriteriaVersion)
        : null,
    review_points: reviewPoints,
    review_flags: reviewFlags,
  };
}

function sanitizeMasterUuid(value: unknown): string {
  if (typeof value !== 'string') return '';
  const cleaned = stripLoneSurrogates(truncateUtf16Safe(value, 128))
    .replace(/\p{Cc}+/gu, '')
    .trim()
    .toLowerCase();
  return MASTER_UUID_REGEX.test(cleaned) &&
    !/^0+$/.test(cleaned.replace(/-/g, ''))
    ? cleaned
    : '';
}

function sanitizeSlugTag(value: unknown): string {
  if (typeof value !== 'string') return '';
  const cleaned = truncateUtf16Safe(
    stripLoneSurrogates(truncateUtf16Safe(value, 2048))
      .replace(/\p{Cc}+/gu, '')
      .trim()
      .toLowerCase(),
    120
  );
  if (
    !SAFE_PRODUCT_SLUG_REGEX.test(cleaned) ||
    !/[a-z0-9]/.test(cleaned) ||
    /^0+$/.test(cleaned) ||
    cleaned.startsWith('.') ||
    cleaned.endsWith('.') ||
    cleaned.includes('..') ||
    DISALLOWED_SLUG_TOKEN_REGEX.test(cleaned)
  ) {
    return '';
  }
  return cleaned;
}

function sanitizeCategorySlug(value: unknown): string {
  if (typeof value !== 'string') return '';
  const cleaned = stripLoneSurrogates(truncateUtf16Safe(value, 256))
    .replace(/\p{Cc}+/gu, '')
    .trim()
    .toLowerCase();
  return SAFE_CATEGORY_SLUG_REGEX.test(cleaned) &&
    !DISALLOWED_SLUG_TOKEN_REGEX.test(cleaned)
    ? cleaned
    : '';
}

const PRODUCT_POINTS_SELECT =
  'id, master_id, criterion_key, kind, label, support, reviewer_count, has_expert, first_seen, last_seen, method, updated_at';

const COUNTED_POINT_REVIEWS_SELECT =
  'id, reviewer_type, helpfulness_weight, created_at, platform_created_at, criteria_version, products!inner(cluster_id, origin), review_points!inner(id, kind, criterion_key, body, method, created_at), review_flags(include_in_rating, verdict)';

const COUNTED_ITEM_DIRECT_POINT_REVIEWS_SELECT =
  'id, reviewer_type, helpfulness_weight, created_at, platform_created_at, criteria_version, review_points!inner(id, kind, criterion_key, body, method, created_at), review_flags(include_in_rating, verdict)';

function latestPointUpdate(rows: readonly StoredProductPointRow[]): {
  ms: number;
  iso: string | null;
} {
  let latestMs = 0;
  let latestIso: string | null = null;
  for (const row of denseArrayElements(rows)) {
    if (!isPlainRecord(row)) continue;
    const rawUpdatedAt = ownProp(row, 'updated_at');
    if (typeof rawUpdatedAt !== 'string' || !rawUpdatedAt.trim()) continue;
    const ms = Date.parse(rawUpdatedAt);
    if (Number.isFinite(ms) && ms > latestMs) {
      latestMs = ms;
      latestIso = rawUpdatedAt.trim();
    }
  }
  return { ms: latestMs, iso: latestIso };
}

function parseMs(raw: string | undefined): number {
  if (typeof raw !== 'string' || !raw || raw.length > 64) return 0;
  const ms = Date.parse(raw);
  return Number.isFinite(ms) && ms > 0 ? ms : 0;
}

const NEGATED_PREFIX = 'không_';
const DIGITS_RE = /\p{N}+/gu;
const ASPECT_WORDS = new Set([
  'pin',
  'sạc',
  'mah',
  'màn',
  'nit',
  'chói',
  'camera',
  'chụp',
  'quay',
  'selfie',
  'zoom',
  'mượt',
  'lag',
  'giật',
  'chip',
  'game',
  'ram',
  'bền',
  'nhẹ',
  'nặng',
  'vỏ',
  'khung',
  'mỏng',
  'giá',
  'tiền',
  'rẻ',
  'đắt',
  'hời',
  'loa',
  'bass',
  'treble',
  'ios',
  'android',
  'phím',
  'touchpad',
  'trackpad',
  'nóng',
  'nhiệt',
  'quạt',
  'ồn',
  'spo2',
  'ngủ',
  'app',
  'bluetooth',
  'wifi',
  'gps',
  'nfc',
  'anc',
  'đeo',
  'cấn',
  'mic',
  'micro',
  'gọi',
  'sạch',
  'ngon',
  'nhanh',
  'chậm',
  'đợi',
  'lâu',
]);

interface CountedWriterLine {
  kind: 'pro' | 'con';
  criterionKey: string | null;
  comp: string;
  tokens: string[];
  tokenSet: Set<string>;
  digits: Set<string>;
  writtenAtMs: number;
  decayedSupport: number;
}

interface PreparedRowCandidate {
  index: number;
  method: 'ai' | 'code';
  comp: string;
  tokens: string[];
  tokenSet: Set<string>;
  digits: Set<string>;
  support: number;
  firstMs: number;
  lastMs: number;
}

function extractDigitSet(text: string): Set<string> {
  if (typeof text !== 'string' || !text) return new Set();
  const bounded = truncateUtf16Safe(stripLoneSurrogates(text), 1000);
  return new Set(bounded.normalize('NFKC').match(DIGITS_RE) ?? []);
}

function sameStringSet(
  a: ReadonlySet<string>,
  b: ReadonlySet<string>
): boolean {
  if (a.size !== b.size) return false;
  for (const item of a) {
    if (!b.has(item)) return false;
  }
  return true;
}

const SAFE_AI_POLISH_TOKENS = new Set([
  'nhưng',
  'tuy',
  'nhiên',
  'và',
  'với',
  'khi',
  'lúc',
  'vẫn',
  'còn',
  'hơn',
  'nên',
  'vì',
  'do',
  'ở',
  'trên',
  'cho',
  'điểm',
  'cộng',
  'trừ',
  'ổn',
  'định',
  'bền',
]);

function hasClaimConflict(
  method: 'ai' | 'code',
  rowTokens: readonly string[],
  rowTokenSet: ReadonlySet<string>,
  rowDigits: ReadonlySet<string>,
  lineTokens: readonly string[],
  lineTokenSet: ReadonlySet<string>,
  lineDigits: ReadonlySet<string>
): boolean {
  if (method === 'code') {
    if (!sameStringSet(rowDigits, lineDigits)) return true;
  } else {
    for (const d of rowDigits) {
      if (!lineDigits.has(d)) return true;
    }
    if (rowDigits.size === 0 && lineDigits.size > 0) {
      for (const tok of rowTokenSet) {
        if (!lineTokenSet.has(tok) && !SAFE_AI_POLISH_TOKENS.has(tok)) {
          return true;
        }
      }
    }
  }
  for (const tok of rowTokens) {
    if (
      tok.startsWith(NEGATED_PREFIX) &&
      lineTokenSet.has(tok.slice(NEGATED_PREFIX.length))
    ) {
      return true;
    }
  }
  for (const tok of lineTokens) {
    if (
      tok.startsWith(NEGATED_PREFIX) &&
      rowTokenSet.has(tok.slice(NEGATED_PREFIX.length))
    ) {
      return true;
    }
  }
  let rowOnlyAspect = false;
  for (const tok of rowTokenSet) {
    if (ASPECT_WORDS.has(tok) && !lineTokenSet.has(tok)) {
      rowOnlyAspect = true;
      break;
    }
  }
  if (!rowOnlyAspect) return false;
  for (const tok of lineTokenSet) {
    if (ASPECT_WORDS.has(tok) && !rowTokenSet.has(tok)) {
      return true;
    }
  }
  return false;
}

function scoreWriterLineAgainstRow(
  w: CountedWriterLine,
  cand: PreparedRowCandidate
): number {
  if (cand.firstMs > 0 && w.writtenAtMs < cand.firstMs - 1_000) return 0;
  if (cand.lastMs > 0 && w.writtenAtMs > cand.lastMs + 1_000) return 0;
  if (w.decayedSupport - cand.support > 0.02) return 0;
  if (cand.comp && cand.comp === w.comp) return 2;
  if (
    w.tokenSet.size === 0 ||
    cand.tokenSet.size === 0 ||
    hasClaimConflict(
      cand.method,
      cand.tokens,
      cand.tokenSet,
      cand.digits,
      w.tokens,
      w.tokenSet,
      w.digits
    )
  ) {
    return 0;
  }
  let shared = 0;
  for (const tok of w.tokenSet) {
    if (cand.tokenSet.has(tok)) shared += 1;
  }
  if (shared < Math.min(2, w.tokenSet.size)) return 0;
  const dice = wordOverlap(cand.tokens, w.tokens);
  if (w.tokenSet.size < 2 && dice < POINT_CLUSTER_OVERLAP) return 0;
  const [shorter, longer] =
    w.tokenSet.size <= cand.tokenSet.size
      ? [w.tokenSet, cand.tokenSet]
      : [cand.tokenSet, w.tokenSet];
  let contained = shorter.size >= 2;
  if (contained) {
    for (const tok of shorter) {
      if (!longer.has(tok)) {
        contained = false;
        break;
      }
    }
  }
  if (cand.method === 'code') {
    const eff = contained ? Math.max(dice, POINT_CLUSTER_OVERLAP) : dice;
    return eff >= POINT_CLUSTER_OVERLAP ? eff : 0;
  }
  const coverage = Math.max(
    shared / w.tokenSet.size,
    contained ? POINT_CLUSTER_OVERLAP : 0
  );
  return coverage >= POINT_CLUSTER_OVERLAP ? dice * 0.5 + coverage * 0.5 : 0;
}

function isProvablyOwnWordsRow(row: StoredProductPointRow): boolean {
  if (!isPlainRecord(row)) return false;
  const rawReviewerCount = ownProp(row, 'reviewer_count');
  const rawSupport = ownProp(row, 'support');
  const rawHasExpert = ownProp(row, 'has_expert');
  const parsedReviewers = Number(rawReviewerCount);
  const reviewerCount =
    Number.isFinite(parsedReviewers) && parsedReviewers > 0
      ? Math.min(MAX_SAFE_COUNT, Math.trunc(parsedReviewers))
      : 0;
  const parsedSupport = Number(rawSupport);
  const support =
    Number.isFinite(parsedSupport) && parsedSupport > 0 ? parsedSupport : 0;
  const aiCeiling =
    POINT_AI_WEIGHT_SHARE * POINT_WRITER_SHARE_CAP * reviewerCount + 1e-6;
  return Boolean(rawHasExpert) || support > aiCeiling;
}

function parseCountedPointTokens(
  kind: string | null | undefined,
  rawBody: unknown
): { body: string; tokens: string[] } | null {
  if (kind !== 'pro' && kind !== 'con') return null;
  if (typeof rawBody !== 'string' || rawBody.length > 2000) return null;
  const body = stripLoneSurrogates(rawBody).trim();
  const length = [...body.normalize('NFKC')].length;
  if (length < REVIEW_POINT_MIN || length > REVIEW_POINT_MAX) return null;
  if (!hasContent(body)) return null;
  if (kind === 'con' && isEvasiveCon(body)) return null;
  const tokens = pointTokens(body);
  return tokens.length > 0 ? { body, tokens } : null;
}

function annotateOwnWordsFromWriterLines(
  rows: readonly StoredProductPointRow[],
  writerLines: readonly CountedWriterLine[],
  categorySlug: string | null
): StoredProductPointRow[] {
  const ownFlags = rows.map(isProvablyOwnWordsRow);
  if (writerLines.length === 0 || ownFlags.every(Boolean)) {
    return rows.map((row, idx) => ({ ...row, has_own_words: ownFlags[idx] }));
  }

  const buckets = new Map<string, PreparedRowCandidate[]>();
  for (let idx = 0; idx < rows.length; idx += 1) {
    if (!Object.prototype.hasOwnProperty.call(rows, idx)) continue;
    if (ownFlags[idx]) continue;
    const row = rows[idx];
    if (!isPlainRecord(row)) continue;
    const rawKind = ownProp(row, 'kind');
    const rawCriterionKey = ownProp(row, 'criterion_key');
    const rawLabel = ownProp(row, 'label');
    const rawMethod = ownProp(row, 'method');
    const rawSupport = ownProp(row, 'support');
    const rawFirstSeen = ownProp(row, 'first_seen');
    const rawLastSeen = ownProp(row, 'last_seen');
    const label = typeof rawLabel === 'string' ? rawLabel : '';
    const kind = rawKind === 'con' ? 'con' : 'pro';
    const criterionKey = normalizePointCriterionKey(
      typeof rawCriterionKey === 'string' ? rawCriterionKey : null,
      categorySlug
    );
    const bucketKey = `${criterionKey ?? ''}:${kind}`;
    const tokens = pointTokens(label);
    const parsedSupport = Number(rawSupport);
    const cand: PreparedRowCandidate = {
      index: idx,
      method: rawMethod === 'ai' ? 'ai' : 'code',
      comp: comparablePoint(label),
      tokens,
      tokenSet: new Set(tokens),
      digits: extractDigitSet(label),
      support:
        Number.isFinite(parsedSupport) && parsedSupport > 0 ? parsedSupport : 0,
      firstMs: parseMs(
        typeof rawFirstSeen === 'string' ? rawFirstSeen : undefined
      ),
      lastMs: parseMs(
        typeof rawLastSeen === 'string' ? rawLastSeen : undefined
      ),
    };
    const list = buckets.get(bucketKey);
    if (list) list.push(cand);
    else buckets.set(bucketKey, [cand]);
  }

  for (const w of writerLines) {
    const candidates = buckets.get(`${w.criterionKey ?? ''}:${w.kind}`);
    if (!candidates || candidates.length === 0) continue;
    let best: PreparedRowCandidate | null = null;
    let bestScore = 0;
    let bestTimeDiff = Number.POSITIVE_INFINITY;
    for (const cand of candidates) {
      const score = scoreWriterLineAgainstRow(w, cand);
      if (score <= 0) continue;
      const timeDiff =
        cand.lastMs > 0 ? Math.abs(cand.lastMs - w.writtenAtMs) : 0;
      if (
        score > bestScore + 1e-9 ||
        (Math.abs(score - bestScore) <= 1e-9 && timeDiff < bestTimeDiff)
      ) {
        best = cand;
        bestScore = score;
        bestTimeDiff = timeDiff;
      }
    }
    if (best) {
      ownFlags[best.index] = true;
    }
  }

  return rows.map((row, idx) => ({ ...row, has_own_words: ownFlags[idx] }));
}

/**
 * Reads `rate.product_points` (and, when non-empty, counts the distinct eligible
 * `rate.review_points` reviews and resolves writer-authored cluster priority up
 * to `updated_at`) for one master product via the public anon client
 * (DOS/Rate#1624). Prefers `method = 'ai'` rows when the master has any valid
 * `ai` rows; otherwise falls back to `method = 'code'` rows. Throws
 * `RateDataUnavailableError` on database failure so Next.js Data Cache never
 * caches an empty outage response.
 */
export async function getMasterProductPoints(
  masterProductId: string,
  categorySlug?: string | null,
  itemId?: string | null,
  deps?: ProductPointsDeps
): Promise<MasterProductPointsData> {
  const cleanId = sanitizeMasterUuid(masterProductId);
  if (!cleanId) return { rows: [], reviewCount: 0 };
  const cleanCat = sanitizeCategorySlug(categorySlug) || null;
  const supabase = resolveClient(deps);
  const rawRows = await fetchAllRows<StoredProductPointRow>(
    `product_points for master ${cleanId}`,
    async (from, to) =>
      normalizePagedDbResponse<StoredProductPointRow>(
        await supabase
          .from('product_points')
          .select(PRODUCT_POINTS_SELECT, { count: 'exact' })
          .eq('master_id', cleanId)
          .in('method', ['ai', 'code'])
          .order('support', { ascending: false })
          .order('id', { ascending: true })
          .range(from, to)
      )
  );
  const parsedRawRows: StoredProductPointRow[] = [];
  for (const rawRow of denseArrayElements(rawRows)) {
    const parsed = parseStoredProductPointRow(rawRow);
    if (parsed) parsedRawRows.push(parsed);
  }
  const rows = preferProductPointsMethod(parsedRawRows);
  if (rows.length === 0) {
    return { rows: [], reviewCount: 0 };
  }

  const { ms: latestUpdatedMs, iso: latestUpdatedIso } =
    latestPointUpdate(rows);
  const productReviewRows = await fetchAllRows<PointEligibleReviewCandidate>(
    `product_points reviews for master ${cleanId}`,
    async (from, to) => {
      let query = supabase
        .from('reviews')
        .select(COUNTED_POINT_REVIEWS_SELECT, { count: 'exact' })
        .eq('products.cluster_id', cleanId)
        .eq('products.origin', 'crawl')
        .in('origin', ['crawl', 'community'])
        .in('review_points.method', ['writer', 'ai'])
        .in('review_points.kind', ['pro', 'con']);
      if (latestUpdatedIso) {
        query = query.lte('review_points.created_at', latestUpdatedIso);
      }
      return normalizePagedDbResponse<PointEligibleReviewCandidate>(
        await query.order('id', { ascending: true }).range(from, to)
      );
    }
  );

  let parentItemId = sanitizeRelationUuid(itemId);
  if (!parentItemId) {
    const rawMasterItemRow = await (
      supabase as unknown as {
        from: (t: string) => {
          select: (c: string) => {
            eq: (
              col: string,
              val: string
            ) => {
              maybeSingle: () => PromiseLike<unknown>;
            };
          };
        };
      }
    )
      .from('master_products')
      .select('item_id')
      .eq('id', cleanId)
      .maybeSingle();
    const masterItemRes = readDbResponse(rawMasterItemRow);
    if (masterItemRes.hasError) {
      if (
        masterItemRes.isServerStatusFailure ||
        !isMissingProductPointsSchemaError(
          masterItemRes.error,
          masterItemRes.status
        )
      ) {
        const { message } = readErrorDetails(masterItemRes.error);
        throw new RateDataUnavailableError(
          `product_points master item lookup for ${cleanId}`,
          message !== undefined ? { message } : null
        );
      }
    } else if (!masterItemRes.hasData) {
      throw new RateDataUnavailableError(
        `product_points master item lookup for ${cleanId}`,
        { message: 'Malformed database response data' }
      );
    } else if (isPlainRecord(masterItemRes.data)) {
      parentItemId = sanitizeRelationUuid(
        ownProp(masterItemRes.data, 'item_id')
      );
    } else if (masterItemRes.data !== null) {
      throw new RateDataUnavailableError(
        `product_points master item lookup for ${cleanId}`,
        { message: 'Malformed database response data' }
      );
    }
  }

  let itemDirectReviewRows: PointEligibleReviewCandidate[] = [];
  if (parentItemId) {
    itemDirectReviewRows = await fetchAllRows<PointEligibleReviewCandidate>(
      `product_points item-direct reviews for item ${parentItemId}`,
      async (from, to) => {
        let query = supabase
          .from('reviews')
          .select(COUNTED_ITEM_DIRECT_POINT_REVIEWS_SELECT, {
            count: 'exact',
          })
          .is('product_id', null)
          .filter('item_id', 'eq', parentItemId)
          .in('origin', ['crawl', 'community'])
          .in('review_points.method', ['writer', 'ai'])
          .in('review_points.kind', ['pro', 'con']);
        if (latestUpdatedIso) {
          query = query.lte('review_points.created_at', latestUpdatedIso);
        }
        return normalizePagedDbResponse<PointEligibleReviewCandidate>(
          await query.order('id', { ascending: true }).range(from, to),
          { ignoreMissingSchema: true }
        );
      }
    );
  }

  const seenReviewIds = new Set<string>();
  const reviewRows: PointEligibleReviewCandidate[] = [];
  const collectReviewRows = (source: unknown): void => {
    for (const rawRev of denseArrayElements(source)) {
      const rev = parseEligibleReviewRow(rawRev);
      if (!rev || seenReviewIds.has(rev.id)) continue;
      seenReviewIds.add(rev.id);
      reviewRows.push(rev);
    }
  };
  collectReviewRows(productReviewRows);
  collectReviewRows(itemDirectReviewRows);

  const nowMs = latestUpdatedMs > 0 ? latestUpdatedMs : Date.now();
  const nowDate = new Date(nowMs);
  const needsWriterCheck = rows.some((r) => !isProvablyOwnWordsRow(r));
  const countedReviewIds = new Set<string>();
  const fallbackReviewIds = new Set<string>();
  const seenLineIds = new Set<string>();
  const writerLines: CountedWriterLine[] = [];
  let sawReviewPointsArray = false;

  for (const rev of reviewRows) {
    const weight = eligiblePointReviewWeight(rev, latestUpdatedMs);
    if (!Number.isFinite(weight) || weight <= 0) continue;
    fallbackReviewIds.add(rev.id);
    if (!safeIsArray(rev.review_points)) continue;
    sawReviewPointsArray = true;
    const rawWritten = rev.platform_created_at ?? rev.created_at ?? '';
    const parsedWrittenMs = Date.parse(rawWritten);
    if (!Number.isFinite(parsedWrittenMs)) continue;
    const writtenAtMs = parsedWrittenMs > nowMs ? nowMs : parsedWrittenMs;

    const densePoints = denseArrayElements(
      rev.review_points,
      MAX_REVIEW_POINTS_PER_REVIEW
    ) as PointReviewLineCandidate[];
    for (let idx = 0; idx < densePoints.length; idx += 1) {
      const pt = densePoints[idx];
      if (!pt || !isPointLineBeforeCutoff(pt, latestUpdatedMs)) continue;
      const lineId =
        typeof pt.id === 'string' && pt.id.trim()
          ? pt.id.trim()
          : `${rev.id}:${idx}`;
      if (seenLineIds.has(lineId)) continue;
      seenLineIds.add(lineId);
      const isAi = pt.method === 'ai';
      if (isAi && countedReviewIds.has(rev.id)) continue;
      const parsed = parseCountedPointTokens(pt.kind, pt.body);
      if (!parsed) continue;
      countedReviewIds.add(rev.id);
      if (!isAi && needsWriterCheck) {
        writerLines.push({
          kind: pt.kind as 'pro' | 'con',
          criterionKey: assignPointCriterion(
            cleanCat,
            pt.criterion_key ?? null,
            parsed.body,
            rev.criteria_version ?? null
          ),
          comp: comparablePoint(parsed.body),
          tokens: parsed.tokens,
          tokenSet: new Set(parsed.tokens),
          digits: extractDigitSet(parsed.body),
          writtenAtMs,
          decayedSupport: decayedWeight(weight, new Date(writtenAtMs), nowDate),
        });
      }
    }
  }

  return {
    rows: annotateOwnWordsFromWriterLines(rows, writerLines, cleanCat),
    reviewCount: sawReviewPointsArray
      ? countedReviewIds.size
      : fallbackReviewIds.size,
  };
}

const _getCachedMasterProductPointsByKey = cache(
  (cleanId: string, cleanSlug: string, cleanCat: string, cleanItemId: string) =>
    withRateDataCache(
      getMasterProductPoints,
      [
        'rate-master-product-points',
        cleanId,
        ...(cleanSlug ? [cleanSlug] : []),
        ...(cleanCat ? [cleanCat] : []),
        ...(cleanItemId ? [cleanItemId] : []),
      ],
      {
        revalidate: 1800,
        tags: [
          RATE_CACHE_TAGS.REVIEWS,
          RATE_CACHE_TAGS.PRODUCTS,
          masterReviewsCacheTag(cleanId),
          ...(cleanSlug ? [productCacheTag(cleanSlug)] : []),
        ],
      }
    )(cleanId, cleanCat || null, cleanItemId || null)
);

/**
 * Server-cached `rate.product_points` reader deduplicated per render pass with
 * `React.cache()` and across requests with `withRateDataCache` (`revalidate: 1800`).
 */
export function getCachedMasterProductPoints(
  masterProductId: string,
  productSlug?: string | null,
  categorySlug?: string | null,
  itemId?: string | null
): Promise<MasterProductPointsData> {
  const cleanId = sanitizeMasterUuid(masterProductId);
  if (!cleanId) return Promise.resolve({ rows: [], reviewCount: 0 });
  const cleanSlug = sanitizeSlugTag(productSlug);
  const cleanCat = sanitizeCategorySlug(categorySlug);
  const cleanItemId = sanitizeRelationUuid(itemId);
  return _getCachedMasterProductPointsByKey(
    cleanId,
    cleanSlug,
    cleanCat,
    cleanItemId
  );
}
