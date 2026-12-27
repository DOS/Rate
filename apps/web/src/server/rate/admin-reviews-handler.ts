import 'server-only';
import { NextRequest, NextResponse } from 'next/server';
import {
  ARRAY_INDEX_RE,
  HAS_CONTROL_CHAR_RE,
  HAS_LONE_SURROGATE_RE,
  UNSAFE_OBJECT_KEYS,
  appendItem,
  isPlainRecord,
  normalizeZero,
  parseSafeDecimalNumber,
  safeIsArray,
  setOwnProperty,
} from '@/lib/client-guards';
import { createLogger, serializeError } from '@/lib/logger';
import {
  payloadTooLargeResponse,
  readBoundedJsonBody,
} from '@/server/rate/api-handler';
import {
  COMMUNITY_MODERATION_ADMIN_VERSION,
  COMMUNITY_MODERATION_DETECTOR,
  REJECTION_FLAG_CATEGORIES,
  communityModerationPostgrestFailureStatus,
  extractCommitVerdictRow,
  isSchemaUnavailableModerationEnvelopeFailure,
  validateCommunityModerationPostgrestEnvelope,
} from '@/server/rate/community-review-moderation';
import {
  batchLookupPlaceSummaries,
  buildPlacePhotosResponseHeaders,
  getPlacePhotosAdminClient,
  isSchemaUnavailableError,
  isValidUuid,
  verifyPlacePhotoAdminSecret,
  type PlacePhotosAdminClient,
} from '@/server/rate/place-photos';
import {
  isMissingRpcError,
  type AuthenticatedRateRequest,
} from '@/server/rate/request-auth';
import {
  revalidateSubmittedReview,
  type RevalidateTagFn,
} from '@/server/rate/review-revalidation';

const log = createLogger('api.admin.reviews');

export const ADMIN_REVIEWS_FALLBACK_NO_STORE_HEADERS: Readonly<
  Record<string, string>
> = Object.freeze({
  'Cache-Control': 'private, no-store',
  Vary: 'Origin',
});

type ReviewStatusFilter = 'pending' | 'approved' | 'rejected' | 'all';
type RejectionFlagCategory = (typeof REJECTION_FLAG_CATEGORIES)[number];

/**
 * Fixed public Vietnamese rejection reasons stored in `rate.review_flags.reason`.
 * `review_flags` is publicly readable (`anon` SELECT) and rendered on product
 * pages, so free-text moderator remarks must never be written to `p_reason`.
 */
export const PUBLIC_REJECTION_REASONS: Readonly<
  Record<RejectionFlagCategory, string>
> = Object.freeze({
  seeding_fake:
    'Đánh giá không đạt tiêu chuẩn kiểm duyệt cộng đồng (nghi vấn đánh giá ảo hoặc quảng cáo), loại khỏi điểm trung bình.',
  low_value_coin_spam:
    'Nội dung spam hoặc không phản ánh trải nghiệm sử dụng thực tế, loại khỏi điểm trung bình.',
  competitor_sabotage:
    'Đánh giá vi phạm quy tắc khách quan hoặc nghi vấn điều hướng sang đối thủ, loại khỏi điểm trung bình.',
  review_bombing:
    'Đánh giá thuộc nhóm đánh giá bất thường theo đợt, loại khỏi điểm trung bình.',
});

export interface AdminCommunityReviewItem {
  readonly id: string;
  readonly product_id: string | null;
  readonly master_product_id: string | null;
  readonly item_id: string | null;
  readonly target_title: string | null;
  readonly target_slug: string | null;
  readonly author_name: string;
  readonly rating_star: number;
  readonly rating_exact: number | null;
  readonly comment: string | null;
  readonly writer_verdict: string | null;
  readonly variation: string | null;
  readonly writer_pros: readonly string[];
  readonly writer_cons: readonly string[];
  readonly writer_criterion_points: Readonly<
    Record<
      string,
      { readonly pros: readonly string[]; readonly cons: readonly string[] }
    >
  >;
  readonly created_at: string;
  readonly edited_at: string | null;
  readonly helpfulness_weight: number;
  readonly generation: number;
  readonly input_hash: string;
  readonly verdict: string;
  readonly flag_category: string | null;
  readonly include_in_rating: boolean;
  readonly reason: string | null;
  readonly signals: Record<string, unknown>;
  readonly detector: string;
  readonly detector_version: string;
  readonly analyzed_at: string | null;
}

export interface AdminReviewsRouteDeps {
  readonly adminClient?: PlacePhotosAdminClient | null;
  readonly verifySecret?: (request: NextRequest) => {
    configured: boolean;
    authorized: boolean;
  };
  readonly revalidate?: RevalidateTagFn;
  readonly revalidateSubmittedReview?: typeof revalidateSubmittedReview;
}

const DEFAULT_QUEUE_LIMIT = 50;
const MAX_QUEUE_LIMIT = 100;
const MAX_SIGNALS_DEPTH = 4;
const MAX_SIGNALS_KEYS = 64;
const MAX_SIGNALS_ARRAY_ITEMS = 64;
const STRICT_DECIMAL_INT_RE = /^[+-]?\d+$/;

const OBJECT_PROTOTYPE_OWN_KEYS: ReadonlySet<string> = new Set(
  Object.getOwnPropertyNames(Object.prototype)
);
const FORBIDDEN_CRITERION_KEYS_LOWER: ReadonlySet<string> = new Set([
  '__proto__',
  'constructor',
  'prototype',
  'tostring',
  'valueof',
  'hasownproperty',
  'isprototypeof',
  'propertyisenumerable',
  'tolocalestring',
  '__definegetter__',
  '__definesetter__',
  '__lookupgetter__',
  '__lookupsetter__',
]);

type StrictOwnPropRead =
  | { readonly ok: true; readonly present: false; readonly value: undefined }
  | { readonly ok: true; readonly present: true; readonly value: unknown }
  | { readonly ok: false };

interface ResolvedAdminReviewsDeps {
  readonly hasAdminClient: boolean;
  readonly adminClient: PlacePhotosAdminClient | null;
  readonly verifySecret: (request: NextRequest) => {
    configured: boolean;
    authorized: boolean;
  };
  readonly revalidate: RevalidateTagFn | undefined;
  readonly revalidateSubmittedReview: typeof revalidateSubmittedReview;
}

function safeHasOwnProto(value: object): boolean {
  try {
    return Object.hasOwn(value, '__proto__');
  } catch {
    return true;
  }
}

function isStrictPlainRecord(value: unknown): value is Record<string, unknown> {
  if (!isPlainRecord(value)) return false;
  if (safeHasOwnProto(value)) return false;
  try {
    Reflect.ownKeys(value);
    return true;
  } catch {
    return false;
  }
}

function isStrictPlainArray(value: unknown): value is readonly unknown[] {
  if (!safeIsArray(value)) return false;
  try {
    if (Object.getPrototypeOf(value) !== Array.prototype) {
      return false;
    }
    if (Object.hasOwn(value, '__proto__')) {
      return false;
    }
    const len = value.length;
    return (
      typeof len === 'number' &&
      !Object.is(len, -0) &&
      Number.isSafeInteger(len) &&
      len >= 0
    );
  } catch {
    return false;
  }
}

function isWriteOnlyDescriptor(descriptor: PropertyDescriptor): boolean {
  const hasOwnValue = Object.hasOwn(descriptor, 'value');
  const hasOwnGetter =
    Object.hasOwn(descriptor, 'get') && typeof descriptor.get === 'function';
  return !hasOwnValue && !hasOwnGetter;
}

function readOwnProperty(
  target: Record<string, unknown>,
  key: string
): StrictOwnPropRead {
  if (UNSAFE_OBJECT_KEYS.has(key.toLowerCase())) {
    return { ok: false };
  }
  try {
    const desc = Object.getOwnPropertyDescriptor(target, key);
    if (desc === undefined) {
      return { ok: true, present: false, value: undefined };
    }
    if (isWriteOnlyDescriptor(desc)) {
      return { ok: false };
    }
    const value = Object.hasOwn(desc, 'value')
      ? desc.value
      : desc.get!.call(target);
    return { ok: true, present: true, value };
  } catch {
    return { ok: false };
  }
}

function readOwnArrayEntry(
  arr: readonly unknown[],
  index: number
): StrictOwnPropRead {
  try {
    const desc = Object.getOwnPropertyDescriptor(arr, String(index));
    if (desc === undefined) {
      return { ok: true, present: false, value: undefined };
    }
    if (isWriteOnlyDescriptor(desc)) {
      return { ok: false };
    }
    const value = Object.hasOwn(desc, 'value')
      ? desc.value
      : desc.get!.call(arr);
    return { ok: true, present: true, value };
  } catch {
    return { ok: false };
  }
}

function readDensePlainArrayEntries(raw: unknown): unknown[] {
  if (!isStrictPlainArray(raw)) return [];
  let len: number;
  try {
    len = raw.length;
  } catch {
    return [];
  }
  let keys: string[];
  try {
    keys = Object.keys(raw);
  } catch {
    return [];
  }
  const entries: unknown[] = [];
  for (let i = 0; i < keys.length; i += 1) {
    const key = keys[i]!;
    if (!ARRAY_INDEX_RE.test(key)) continue;
    const idx = Number(key);
    if (!Number.isSafeInteger(idx) || idx < 0 || idx >= len) continue;
    const entry = readOwnArrayEntry(raw, idx);
    if (!entry.ok || !entry.present) continue;
    appendItem(entries, entry.value);
  }
  return entries;
}

function isForbiddenCriterionKey(key: string): boolean {
  if (
    UNSAFE_OBJECT_KEYS.has(key.toLowerCase()) ||
    FORBIDDEN_CRITERION_KEYS_LOWER.has(key.toLowerCase()) ||
    OBJECT_PROTOTYPE_OWN_KEYS.has(key)
  ) {
    return true;
  }
  return HAS_CONTROL_CHAR_RE.test(key) || HAS_LONE_SURROGATE_RE.test(key);
}

function sanitizeSignalsValue(value: unknown, depth: number): unknown {
  if (
    value === null ||
    typeof value === 'boolean' ||
    typeof value === 'string'
  ) {
    return value;
  }
  if (typeof value === 'number') {
    return Number.isFinite(value) ? normalizeZero(value) : null;
  }
  if (depth >= MAX_SIGNALS_DEPTH) {
    return undefined;
  }
  if (isStrictPlainArray(value)) {
    const out: unknown[] = [];
    const entries = readDensePlainArrayEntries(value);
    for (
      let i = 0;
      i < entries.length && out.length < MAX_SIGNALS_ARRAY_ITEMS;
      i += 1
    ) {
      const sanitized = sanitizeSignalsValue(entries[i], depth + 1);
      if (sanitized !== undefined) {
        appendItem(out, sanitized);
      }
    }
    return out;
  }
  if (isStrictPlainRecord(value)) {
    return sanitizeSignalsRecord(value, depth + 1);
  }
  return undefined;
}

function sanitizeSignalsRecord(
  raw: unknown,
  depth = 0
): Record<string, unknown> {
  if (!isStrictPlainRecord(raw)) return {};
  const out: Record<string, unknown> = {};
  let keys: string[];
  try {
    keys = Object.keys(raw);
  } catch {
    return {};
  }
  let count = 0;
  for (let i = 0; i < keys.length && count < MAX_SIGNALS_KEYS; i += 1) {
    const key = keys[i]!;
    if (isForbiddenCriterionKey(key)) continue;
    const prop = readOwnProperty(raw, key);
    if (!prop.ok || !prop.present) continue;
    const sanitized = sanitizeSignalsValue(prop.value, depth);
    if (sanitized === undefined) continue;
    setOwnProperty(out, key, sanitized);
    count += 1;
  }
  return out;
}

function resolveAdminReviewsDeps(
  deps: unknown
):
  | { readonly ok: true; readonly value: ResolvedAdminReviewsDeps }
  | { readonly ok: false } {
  if (deps === undefined) {
    return {
      ok: true,
      value: {
        hasAdminClient: false,
        adminClient: null,
        verifySecret: verifyPlacePhotoAdminSecret,
        revalidate: undefined,
        revalidateSubmittedReview,
      },
    };
  }
  if (!isStrictPlainRecord(deps)) {
    return { ok: false };
  }
  const adminClientProp = readOwnProperty(deps, 'adminClient');
  const verifySecretProp = readOwnProperty(deps, 'verifySecret');
  const revalidateProp = readOwnProperty(deps, 'revalidate');
  const revalidateReviewProp = readOwnProperty(
    deps,
    'revalidateSubmittedReview'
  );
  if (
    !adminClientProp.ok ||
    !verifySecretProp.ok ||
    !revalidateProp.ok ||
    !revalidateReviewProp.ok
  ) {
    return { ok: false };
  }
  let verifySecretFn: NonNullable<AdminReviewsRouteDeps['verifySecret']> =
    verifyPlacePhotoAdminSecret;
  if (verifySecretProp.present && verifySecretProp.value !== undefined) {
    if (typeof verifySecretProp.value !== 'function') {
      return { ok: false };
    }
    verifySecretFn = verifySecretProp.value as NonNullable<
      AdminReviewsRouteDeps['verifySecret']
    >;
  }
  let revalidateFn: RevalidateTagFn | undefined;
  if (revalidateProp.present && revalidateProp.value !== undefined) {
    if (typeof revalidateProp.value !== 'function') {
      return { ok: false };
    }
    revalidateFn = revalidateProp.value as RevalidateTagFn;
  }
  let revalidateReviewFn: typeof revalidateSubmittedReview =
    revalidateSubmittedReview;
  if (
    revalidateReviewProp.present &&
    revalidateReviewProp.value !== undefined
  ) {
    if (typeof revalidateReviewProp.value !== 'function') {
      return { ok: false };
    }
    revalidateReviewFn =
      revalidateReviewProp.value as typeof revalidateSubmittedReview;
  }
  return {
    ok: true,
    value: {
      hasAdminClient: adminClientProp.present,
      adminClient: adminClientProp.present
        ? ((adminClientProp.value ?? null) as PlacePhotosAdminClient | null)
        : null,
      verifySecret: verifySecretFn,
      revalidate: revalidateFn,
      revalidateSubmittedReview: revalidateReviewFn,
    },
  };
}

function checkAdminSecret(
  request: NextRequest,
  verifySecret: NonNullable<AdminReviewsRouteDeps['verifySecret']>,
  headers: Record<string, string>
): NextResponse | null {
  let rawSecretCheck: unknown;
  try {
    rawSecretCheck = verifySecret(request);
  } catch (error) {
    log.error('error verifying moderation secret', {
      error: serializeError(error),
    });
    return NextResponse.json(
      { ok: false, error: 'Internal server error', code: 'INTERNAL_ERROR' },
      { status: 500, headers }
    );
  }
  if (!isStrictPlainRecord(rawSecretCheck)) {
    return NextResponse.json(
      {
        ok: false,
        error: 'Moderation secret is not configured',
        code: 'MODERATION_NOT_CONFIGURED',
      },
      { status: 503, headers }
    );
  }
  const configuredProp = readOwnProperty(rawSecretCheck, 'configured');
  const authorizedProp = readOwnProperty(rawSecretCheck, 'authorized');
  if (!configuredProp.ok || !authorizedProp.ok) {
    return NextResponse.json(
      { ok: false, error: 'Internal server error', code: 'INTERNAL_ERROR' },
      { status: 500, headers }
    );
  }
  if (configuredProp.value !== true) {
    return NextResponse.json(
      {
        ok: false,
        error: 'Moderation secret is not configured',
        code: 'MODERATION_NOT_CONFIGURED',
      },
      { status: 503, headers }
    );
  }
  if (authorizedProp.value !== true) {
    return NextResponse.json(
      {
        ok: false,
        error: 'Unauthorized moderation token',
        code: 'UNAUTHORIZED',
      },
      { status: 401, headers }
    );
  }
  return null;
}

function readRequestSearchParams(request: NextRequest): URLSearchParams | null {
  try {
    const nextUrl = (request as { nextUrl?: unknown }).nextUrl;
    if (nextUrl && typeof nextUrl === 'object') {
      const sp = (nextUrl as { searchParams?: unknown }).searchParams;
      if (
        sp &&
        typeof sp === 'object' &&
        typeof (sp as { get?: unknown }).get === 'function'
      ) {
        return sp as URLSearchParams;
      }
    }
  } catch {
    // Fall through to request.url fallback.
  }
  try {
    const url = (request as { url?: unknown }).url;
    if (typeof url === 'string' && url) {
      return new URL(url).searchParams;
    }
  } catch {
    // Fail safe to empty params.
  }
  return null;
}

function readSearchParam(
  searchParams: URLSearchParams | null,
  key: string
): string | null {
  if (!searchParams) return null;
  try {
    const value = searchParams.get(key);
    return typeof value === 'string' ? value : null;
  } catch {
    return null;
  }
}

function parseLimitParam(raw: string | null): number {
  if (typeof raw !== 'string') return DEFAULT_QUEUE_LIMIT;
  if (HAS_CONTROL_CHAR_RE.test(raw) || HAS_LONE_SURROGATE_RE.test(raw)) {
    return DEFAULT_QUEUE_LIMIT;
  }
  const trimmed = raw.trim();
  if (!trimmed || !STRICT_DECIMAL_INT_RE.test(trimmed)) {
    return DEFAULT_QUEUE_LIMIT;
  }
  const parsed = Number(trimmed);
  if (!Number.isSafeInteger(parsed) || Object.is(parsed, -0)) {
    return DEFAULT_QUEUE_LIMIT;
  }
  return Math.max(1, Math.min(normalizeZero(parsed), MAX_QUEUE_LIMIT));
}

export function ensureAdminReviewsPrivateNoStore<T extends Response>(
  response: T
): T {
  response.headers.set('Cache-Control', 'private, no-store');
  return response;
}

export function adminReviewsInternalErrorResponse(): NextResponse {
  return NextResponse.json(
    { ok: false, error: 'Internal server error', code: 'INTERNAL_ERROR' },
    {
      status: 500,
      headers: { ...ADMIN_REVIEWS_FALLBACK_NO_STORE_HEADERS },
    }
  );
}

function normalizeStatusFilter(raw: string | null): ReviewStatusFilter {
  if (
    raw === 'pending' ||
    raw === 'approved' ||
    raw === 'rejected' ||
    raw === 'all'
  ) {
    return raw;
  }
  return 'pending';
}

function firstJoinedRecord(raw: unknown): Record<string, unknown> | null {
  if (isStrictPlainArray(raw)) {
    const first = readOwnArrayEntry(raw, 0);
    if (!first.ok || !first.present) return null;
    return isStrictPlainRecord(first.value) ? first.value : null;
  }
  return isStrictPlainRecord(raw) ? raw : null;
}

function parseFiniteNumber(raw: unknown, fallback: number): number {
  const parsed = parseSafeDecimalNumber(raw);
  return parsed !== null ? parsed : normalizeZero(fallback);
}

function toAdminCommunityReviewItem(
  raw: Record<string, unknown>
): AdminCommunityReviewItem | null {
  if (!isStrictPlainRecord(raw)) return null;

  const idRead = readOwnProperty(raw, 'id');
  const reviewFlagsRead = readOwnProperty(raw, 'review_flags');
  const productsRead = readOwnProperty(raw, 'products');
  const itemIdRead = readOwnProperty(raw, 'item_id');
  const ratingExactRead = readOwnProperty(raw, 'rating_exact');
  const reviewPointsRead = readOwnProperty(raw, 'review_points');
  const productIdRead = readOwnProperty(raw, 'product_id');
  const authorNameRead = readOwnProperty(raw, 'author_name');
  const ratingStarRead = readOwnProperty(raw, 'rating_star');
  const commentRead = readOwnProperty(raw, 'comment');
  const verdictRead = readOwnProperty(raw, 'verdict');
  const variationRead = readOwnProperty(raw, 'variation');
  const createdAtRead = readOwnProperty(raw, 'created_at');
  const editedAtRead = readOwnProperty(raw, 'edited_at');
  const helpfulnessRead = readOwnProperty(raw, 'helpfulness_weight');

  if (
    !idRead.ok ||
    !reviewFlagsRead.ok ||
    !productsRead.ok ||
    !itemIdRead.ok ||
    !ratingExactRead.ok ||
    !reviewPointsRead.ok ||
    !productIdRead.ok ||
    !authorNameRead.ok ||
    !ratingStarRead.ok ||
    !commentRead.ok ||
    !verdictRead.ok ||
    !variationRead.ok ||
    !createdAtRead.ok ||
    !editedAtRead.ok ||
    !helpfulnessRead.ok
  ) {
    return null;
  }

  const id = typeof idRead.value === 'string' ? idRead.value.trim() : '';
  if (!id) return null;

  const flag = firstJoinedRecord(reviewFlagsRead.value);
  if (!flag) return null;

  const flagGenerationRead = readOwnProperty(flag, 'generation');
  const flagInputHashRead = readOwnProperty(flag, 'input_hash');
  const flagSignalsRead = readOwnProperty(flag, 'signals');
  const flagVerdictRead = readOwnProperty(flag, 'verdict');
  const flagCategoryRead = readOwnProperty(flag, 'flag_category');
  const flagIncludeRead = readOwnProperty(flag, 'include_in_rating');
  const flagReasonRead = readOwnProperty(flag, 'reason');
  const flagDetectorRead = readOwnProperty(flag, 'detector');
  const flagDetectorVersionRead = readOwnProperty(flag, 'detector_version');
  const flagAnalyzedAtRead = readOwnProperty(flag, 'analyzed_at');

  if (
    !flagGenerationRead.ok ||
    !flagInputHashRead.ok ||
    !flagSignalsRead.ok ||
    !flagVerdictRead.ok ||
    !flagCategoryRead.ok ||
    !flagIncludeRead.ok ||
    !flagReasonRead.ok ||
    !flagDetectorRead.ok ||
    !flagDetectorVersionRead.ok ||
    !flagAnalyzedAtRead.ok
  ) {
    return null;
  }

  const generation = parseFiniteNumber(flagGenerationRead.value, 0);
  const rawInputHash = flagInputHashRead.value;
  if (
    typeof rawInputHash !== 'string' ||
    HAS_CONTROL_CHAR_RE.test(rawInputHash) ||
    HAS_LONE_SURROGATE_RE.test(rawInputHash)
  ) {
    return null;
  }
  const inputHash = rawInputHash.trim();
  if (!Number.isSafeInteger(generation) || generation < 1 || !inputHash) {
    return null;
  }

  const product = firstJoinedRecord(productsRead.value);
  let masterProductId: string | null = null;
  let productItemId: string | null = null;
  if (product) {
    const clusterIdRead = readOwnProperty(product, 'cluster_id');
    const prodItemIdRead = readOwnProperty(product, 'item_id');
    if (!clusterIdRead.ok || !prodItemIdRead.ok) {
      return null;
    }
    masterProductId =
      typeof clusterIdRead.value === 'string'
        ? clusterIdRead.value.trim()
        : null;
    productItemId =
      typeof prodItemIdRead.value === 'string'
        ? prodItemIdRead.value.trim()
        : null;
  }

  const itemId =
    typeof itemIdRead.value === 'string'
      ? itemIdRead.value.trim()
      : productItemId;

  const ratingExactRaw = ratingExactRead.value;
  const ratingExact =
    ratingExactRaw === null || ratingExactRaw === undefined
      ? null
      : parseFiniteNumber(ratingExactRaw, 0) || null;

  const signals = sanitizeSignalsRecord(flagSignalsRead.value);

  const writerPros: string[] = [];
  const writerCons: string[] = [];
  const writerCriterionMap = Object.create(null) as Record<
    string,
    { pros: string[]; cons: string[] }
  >;

  for (const pt of readDensePlainArrayEntries(reviewPointsRead.value)) {
    if (!isStrictPlainRecord(pt)) continue;
    const methodRead = readOwnProperty(pt, 'method');
    const bodyRead = readOwnProperty(pt, 'body');
    const kindRead = readOwnProperty(pt, 'kind');
    const criterionKeyRead = readOwnProperty(pt, 'criterion_key');
    if (
      !methodRead.ok ||
      !bodyRead.ok ||
      !kindRead.ok ||
      !criterionKeyRead.ok
    ) {
      continue;
    }
    if (methodRead.value !== 'writer') continue;
    const body =
      typeof bodyRead.value === 'string' ? bodyRead.value.trim() : '';
    if (!body) continue;
    const kind = kindRead.value === 'con' ? 'con' : 'pro';
    const rawCriterionKey = criterionKeyRead.value;
    if (
      typeof rawCriterionKey === 'string' &&
      (HAS_CONTROL_CHAR_RE.test(rawCriterionKey) ||
        HAS_LONE_SURROGATE_RE.test(rawCriterionKey))
    ) {
      continue;
    }
    const key =
      typeof rawCriterionKey === 'string' && rawCriterionKey.trim()
        ? rawCriterionKey.trim()
        : null;
    if (!key) {
      if (kind === 'pro') appendItem(writerPros, body);
      else appendItem(writerCons, body);
      continue;
    }
    if (isForbiddenCriterionKey(key)) {
      continue;
    }
    let bucket = writerCriterionMap[key];
    if (!bucket) {
      bucket = { pros: [], cons: [] };
      setOwnProperty(writerCriterionMap, key, bucket);
    }
    if (kind === 'pro') appendItem(bucket.pros, body);
    else appendItem(bucket.cons, body);
  }

  const writerCriterionPoints: Record<
    string,
    { pros: string[]; cons: string[] }
  > = {};
  for (const key of Object.keys(writerCriterionMap)) {
    const bucket = writerCriterionMap[key];
    if (bucket) {
      setOwnProperty(writerCriterionPoints, key, bucket);
    }
  }

  return {
    id,
    product_id:
      typeof productIdRead.value === 'string' ? productIdRead.value : null,
    master_product_id: masterProductId,
    item_id: itemId,
    target_title: null,
    target_slug: null,
    author_name:
      typeof authorNameRead.value === 'string' && authorNameRead.value.trim()
        ? authorNameRead.value.trim()
        : 'Rate User',
    rating_star: parseFiniteNumber(ratingStarRead.value, 0),
    rating_exact: ratingExact,
    comment: typeof commentRead.value === 'string' ? commentRead.value : null,
    writer_verdict:
      typeof verdictRead.value === 'string' ? verdictRead.value : null,
    variation:
      typeof variationRead.value === 'string' ? variationRead.value : null,
    writer_pros: writerPros,
    writer_cons: writerCons,
    writer_criterion_points: writerCriterionPoints,
    created_at:
      typeof createdAtRead.value === 'string' ? createdAtRead.value : '',
    edited_at:
      typeof editedAtRead.value === 'string' ? editedAtRead.value : null,
    helpfulness_weight: parseFiniteNumber(helpfulnessRead.value, 0),
    generation,
    input_hash: inputHash,
    verdict:
      typeof flagVerdictRead.value === 'string'
        ? flagVerdictRead.value
        : 'unanalyzed',
    flag_category:
      typeof flagCategoryRead.value === 'string'
        ? flagCategoryRead.value
        : null,
    include_in_rating: flagIncludeRead.value === true,
    reason:
      typeof flagReasonRead.value === 'string' ? flagReasonRead.value : null,
    signals,
    detector:
      typeof flagDetectorRead.value === 'string' ? flagDetectorRead.value : '',
    detector_version:
      typeof flagDetectorVersionRead.value === 'string'
        ? flagDetectorVersionRead.value
        : '',
    analyzed_at:
      typeof flagAnalyzedAtRead.value === 'string'
        ? flagAnalyzedAtRead.value
        : null,
  };
}

export async function handleAdminReviewsOptions(
  request: NextRequest
): Promise<NextResponse> {
  const { headers, origin, originAllowed } = buildPlacePhotosResponseHeaders(
    request,
    'GET, PATCH, OPTIONS'
  );
  if (origin !== null && !originAllowed) {
    return NextResponse.json(
      { ok: false, error: 'Origin not allowed', code: 'ORIGIN_NOT_ALLOWED' },
      { status: 403, headers }
    );
  }
  return new NextResponse(null, { status: 204, headers });
}

export async function handleAdminReviewsGet(
  request: NextRequest,
  deps?: AdminReviewsRouteDeps
): Promise<NextResponse> {
  const { headers } = buildPlacePhotosResponseHeaders(
    request,
    'GET, PATCH, OPTIONS'
  );

  const depsResult = resolveAdminReviewsDeps(deps);
  if (!depsResult.ok) {
    return NextResponse.json(
      { ok: false, error: 'Internal server error', code: 'INTERNAL_ERROR' },
      { status: 500, headers }
    );
  }
  const resolvedDeps = depsResult.value;

  const authError = checkAdminSecret(
    request,
    resolvedDeps.verifySecret,
    headers
  );
  if (authError) {
    return authError;
  }

  try {
    const adminClient = resolvedDeps.hasAdminClient
      ? resolvedDeps.adminClient
      : getPlacePhotosAdminClient();
    if (!adminClient) {
      return NextResponse.json(
        {
          ok: false,
          error: 'Review moderation service is not configured',
          code: 'MODERATION_UNAVAILABLE',
        },
        { status: 503, headers }
      );
    }

    const searchParams = readRequestSearchParams(request);
    const statusParam = normalizeStatusFilter(
      readSearchParam(searchParams, 'status')
    );
    const limit = parseLimitParam(readSearchParam(searchParams, 'limit'));

    let query = adminClient
      .schema('rate')
      .from('reviews')
      .select(
        'id, product_id, item_id, author_name, rating_star, rating_exact, comment, verdict, variation, created_at, edited_at, helpfulness_weight, products(cluster_id, item_id), review_points(criterion_key, kind, body, method), review_flags!inner(generation, input_hash, verdict, flag_category, include_in_rating, reason, signals, detector, detector_version, analyzed_at)'
      )
      .eq('origin', 'community')
      .order('created_at', { ascending: statusParam === 'pending' })
      .limit(limit);

    if (statusParam === 'pending') {
      query = query
        .eq('review_flags.include_in_rating', false)
        .in('review_flags.verdict', ['unanalyzed', 'suspicious']);
    } else if (statusParam === 'approved') {
      query = query
        .eq('review_flags.include_in_rating', true)
        .eq('review_flags.verdict', 'authentic');
    } else if (statusParam === 'rejected') {
      query = query
        .eq('review_flags.include_in_rating', false)
        .eq('review_flags.verdict', 'fake');
    }

    let rawQueryResult: unknown;
    try {
      rawQueryResult = await query;
    } catch (error) {
      if (isSchemaUnavailableError(error)) {
        return NextResponse.json(
          {
            ok: false,
            error: 'Review moderation schema is not available yet',
            code: 'SCHEMA_UNAVAILABLE',
          },
          { status: 503, headers }
        );
      }
      log.error('transport error querying community review moderation queue', {
        error: serializeError(error),
      });
      return NextResponse.json(
        {
          ok: false,
          error: 'Could not load review moderation queue',
          code: 'QUERY_FAILED',
        },
        { status: 503, headers }
      );
    }

    const queryEnvelope = validateCommunityModerationPostgrestEnvelope(
      rawQueryResult,
      { expectArray: true }
    );
    if (!queryEnvelope.ok) {
      if (isSchemaUnavailableModerationEnvelopeFailure(queryEnvelope)) {
        return NextResponse.json(
          {
            ok: false,
            error: 'Review moderation schema is not available yet',
            code: 'SCHEMA_UNAVAILABLE',
          },
          { status: 503, headers }
        );
      }
      const failureStatus =
        communityModerationPostgrestFailureStatus(queryEnvelope);
      log.error('failed to query community review moderation queue', {
        status: queryEnvelope.status,
        malformed: queryEnvelope.malformed,
        error: serializeError(queryEnvelope.error),
      });
      return NextResponse.json(
        {
          ok: false,
          error: 'Could not load review moderation queue',
          code: 'QUERY_FAILED',
        },
        { status: failureStatus, headers }
      );
    }

    const rawDataProp = isStrictPlainRecord(rawQueryResult)
      ? readOwnProperty(rawQueryResult, 'data')
      : null;
    if (
      !rawDataProp ||
      !rawDataProp.ok ||
      !rawDataProp.present ||
      !isStrictPlainArray(rawDataProp.value) ||
      !isStrictPlainArray(queryEnvelope.data)
    ) {
      log.error('non-plain review queue array returned by PostgREST');
      return NextResponse.json(
        {
          ok: false,
          error: 'Could not load review moderation queue',
          code: 'QUERY_FAILED',
        },
        { status: 503, headers }
      );
    }

    const rawReviews: AdminCommunityReviewItem[] = [];
    for (const row of readDensePlainArrayEntries(queryEnvelope.data)) {
      if (!isStrictPlainRecord(row)) continue;
      const item = toAdminCommunityReviewItem(row);
      if (item) appendItem(rawReviews, item);
    }

    const masterIds = rawReviews
      .map((r) => r.master_product_id)
      .filter((id): id is string => Boolean(id));
    const itemIds = rawReviews
      .map((r) => r.item_id)
      .filter((id): id is string => Boolean(id));

    const [masterSummaries, itemSummaries] = await Promise.all([
      batchLookupPlaceSummaries(adminClient, 'master_products', masterIds),
      batchLookupPlaceSummaries(adminClient, 'items', itemIds),
    ]);

    const reviews: AdminCommunityReviewItem[] = rawReviews.map((review) => {
      const masterSummary = review.master_product_id
        ? masterSummaries.get(review.master_product_id.toLowerCase())
        : undefined;
      const itemSummary = review.item_id
        ? itemSummaries.get(review.item_id.toLowerCase())
        : undefined;
      const summary = masterSummary ?? itemSummary;
      let targetTitle: string | null = null;
      let targetSlug: string | null = null;
      if (isStrictPlainRecord(summary)) {
        const titleRead = readOwnProperty(summary, 'place_title');
        const slugRead = readOwnProperty(summary, 'place_slug');
        if (titleRead.ok && typeof titleRead.value === 'string') {
          targetTitle = titleRead.value;
        }
        if (slugRead.ok && typeof slugRead.value === 'string') {
          targetSlug = slugRead.value;
        }
      }
      return {
        ...review,
        target_title: targetTitle,
        target_slug: targetSlug,
      };
    });

    return NextResponse.json(
      { ok: true, data: { reviews } },
      { status: 200, headers }
    );
  } catch (error) {
    if (isSchemaUnavailableError(error)) {
      return NextResponse.json(
        {
          ok: false,
          error: 'Review moderation schema is not available yet',
          code: 'SCHEMA_UNAVAILABLE',
        },
        { status: 503, headers }
      );
    }
    log.error('unexpected error while loading review moderation queue', {
      error: serializeError(error),
    });
    return NextResponse.json(
      { ok: false, error: 'Internal server error', code: 'INTERNAL_ERROR' },
      { status: 500, headers }
    );
  }
}

export async function handleAdminReviewsPatch(
  request: NextRequest,
  deps?: AdminReviewsRouteDeps
): Promise<NextResponse> {
  const { headers } = buildPlacePhotosResponseHeaders(
    request,
    'GET, PATCH, OPTIONS'
  );

  const depsResult = resolveAdminReviewsDeps(deps);
  if (!depsResult.ok) {
    return NextResponse.json(
      { ok: false, error: 'Internal server error', code: 'INTERNAL_ERROR' },
      { status: 500, headers }
    );
  }
  const resolvedDeps = depsResult.value;

  const authError = checkAdminSecret(
    request,
    resolvedDeps.verifySecret,
    headers
  );
  if (authError) {
    return authError;
  }

  try {
    const bodyResult = await readBoundedJsonBody(request, 8_192);
    if (bodyResult.tooLarge) {
      return payloadTooLargeResponse(headers);
    }

    const payload = bodyResult.value;
    if (!isStrictPlainRecord(payload)) {
      return NextResponse.json(
        { ok: false, error: 'Invalid request body', code: 'INVALID_BODY' },
        { status: 400, headers }
      );
    }

    const reviewIdProp = readOwnProperty(payload, 'reviewId');
    const actionProp = readOwnProperty(payload, 'action');
    const generationProp = readOwnProperty(payload, 'generation');
    const inputHashProp = readOwnProperty(payload, 'inputHash');
    const flagCategoryProp = readOwnProperty(payload, 'flagCategory');

    if (
      !reviewIdProp.ok ||
      !actionProp.ok ||
      !generationProp.ok ||
      !inputHashProp.ok ||
      !flagCategoryProp.ok
    ) {
      return NextResponse.json(
        { ok: false, error: 'Invalid request body', code: 'INVALID_BODY' },
        { status: 400, headers }
      );
    }

    const rawReviewId = reviewIdProp.value;
    const reviewId =
      typeof rawReviewId === 'string' &&
      !HAS_CONTROL_CHAR_RE.test(rawReviewId) &&
      !HAS_LONE_SURROGATE_RE.test(rawReviewId)
        ? rawReviewId.trim()
        : '';

    const rawAction = actionProp.value;
    const action =
      typeof rawAction === 'string' &&
      !HAS_CONTROL_CHAR_RE.test(rawAction) &&
      !HAS_LONE_SURROGATE_RE.test(rawAction)
        ? rawAction.trim()
        : '';

    const generation = generationProp.value;
    const rawInputHash = inputHashProp.value;

    if (!isValidUuid(reviewId)) {
      return NextResponse.json(
        { ok: false, error: 'Invalid reviewId', code: 'INVALID_REVIEW_ID' },
        { status: 400, headers }
      );
    }

    if (action !== 'approve' && action !== 'reject') {
      return NextResponse.json(
        {
          ok: false,
          error: 'Invalid action. Must be "approve" or "reject".',
          code: 'INVALID_ACTION',
        },
        { status: 400, headers }
      );
    }

    if (
      typeof generation !== 'number' ||
      Object.is(generation, -0) ||
      !Number.isSafeInteger(generation) ||
      generation < 1
    ) {
      return NextResponse.json(
        {
          ok: false,
          error: 'Invalid generation. Must be a positive integer.',
          code: 'INVALID_GENERATION',
        },
        { status: 400, headers }
      );
    }

    if (
      typeof rawInputHash !== 'string' ||
      HAS_CONTROL_CHAR_RE.test(rawInputHash) ||
      HAS_LONE_SURROGATE_RE.test(rawInputHash)
    ) {
      return NextResponse.json(
        { ok: false, error: 'Invalid inputHash', code: 'INVALID_INPUT_HASH' },
        { status: 400, headers }
      );
    }
    const inputHash = rawInputHash.trim();
    if (!inputHash || inputHash.length > 128) {
      return NextResponse.json(
        { ok: false, error: 'Invalid inputHash', code: 'INVALID_INPUT_HASH' },
        { status: 400, headers }
      );
    }

    let flagCategory: RejectionFlagCategory | null = null;
    if (action === 'reject') {
      if (
        flagCategoryProp.present &&
        flagCategoryProp.value !== null &&
        flagCategoryProp.value !== undefined
      ) {
        if (
          typeof flagCategoryProp.value !== 'string' ||
          HAS_CONTROL_CHAR_RE.test(flagCategoryProp.value) ||
          HAS_LONE_SURROGATE_RE.test(flagCategoryProp.value)
        ) {
          return NextResponse.json(
            {
              ok: false,
              error: 'Invalid flagCategory for rejection',
              code: 'INVALID_FLAG_CATEGORY',
            },
            { status: 400, headers }
          );
        }
        const rawCat = flagCategoryProp.value.trim();
        if (rawCat) {
          if (
            !REJECTION_FLAG_CATEGORIES.includes(rawCat as RejectionFlagCategory)
          ) {
            return NextResponse.json(
              {
                ok: false,
                error: 'Invalid flagCategory for rejection',
                code: 'INVALID_FLAG_CATEGORY',
              },
              { status: 400, headers }
            );
          }
          flagCategory = rawCat as RejectionFlagCategory;
        } else {
          flagCategory = 'seeding_fake';
        }
      } else {
        flagCategory = 'seeding_fake';
      }
    }

    const adminClient = resolvedDeps.hasAdminClient
      ? resolvedDeps.adminClient
      : getPlacePhotosAdminClient();
    if (!adminClient) {
      return NextResponse.json(
        {
          ok: false,
          error: 'Review moderation service is not configured',
          code: 'schema_unavailable',
        },
        { status: 503, headers }
      );
    }

    const isApprove = action === 'approve';
    const publicReason: string | null =
      !isApprove &&
      flagCategory &&
      Object.hasOwn(PUBLIC_REJECTION_REASONS, flagCategory)
        ? PUBLIC_REJECTION_REASONS[flagCategory]
        : null;

    let rawRpcResult: unknown;
    try {
      rawRpcResult = await adminClient
        .schema('rate')
        .rpc('commit_community_review_verdict', {
          p_review_id: reviewId,
          p_generation: generation,
          p_input_hash: inputHash,
          p_verdict: isApprove ? 'authentic' : 'fake',
          p_flag_category: flagCategory as unknown as string,
          p_include_in_rating: isApprove,
          p_reason: publicReason as unknown as string,
          p_probability: isApprove ? 0 : 1,
          p_signals: {},
          p_detector: COMMUNITY_MODERATION_DETECTOR,
          p_detector_version: COMMUNITY_MODERATION_ADMIN_VERSION,
        });
    } catch (error) {
      if (
        isMissingRpcError(error as { code?: string }) ||
        isSchemaUnavailableError(error)
      ) {
        return NextResponse.json(
          {
            ok: false,
            error: 'Community review moderation RPC is not available yet',
            code: 'schema_unavailable',
          },
          { status: 503, headers }
        );
      }
      log.error('admin transport error committing community review verdict', {
        reviewId,
        action,
        error: serializeError(error),
      });
      return NextResponse.json(
        {
          ok: false,
          error: 'Could not moderate review',
          code: 'UPDATE_FAILED',
        },
        { status: 503, headers }
      );
    }

    const rpcEnvelope = validateCommunityModerationPostgrestEnvelope(
      rawRpcResult,
      { expectArray: 'rpc_row' }
    );
    if (!rpcEnvelope.ok) {
      if (
        isSchemaUnavailableModerationEnvelopeFailure(rpcEnvelope, {
          includeMissingRpc: true,
        })
      ) {
        return NextResponse.json(
          {
            ok: false,
            error: 'Community review moderation RPC is not available yet',
            code: 'schema_unavailable',
          },
          { status: 503, headers }
        );
      }
      const failureStatus =
        communityModerationPostgrestFailureStatus(rpcEnvelope);
      log.error('admin failed to commit community review verdict', {
        reviewId,
        action,
        status: rpcEnvelope.status,
        malformed: rpcEnvelope.malformed,
        error: serializeError(rpcEnvelope.error),
      });
      return NextResponse.json(
        {
          ok: false,
          error: 'Could not moderate review',
          code: 'UPDATE_FAILED',
        },
        { status: failureStatus, headers }
      );
    }

    const committed = extractCommitVerdictRow(rpcEnvelope.data);
    if (!committed) {
      log.error(
        'commit_community_review_verdict returned empty or malformed payload',
        {
          reviewId,
          action,
          status: rpcEnvelope.status,
        }
      );
      return NextResponse.json(
        {
          ok: false,
          error: 'Could not verify review moderation commit',
          code: 'UPDATE_FAILED',
        },
        { status: 503, headers }
      );
    }

    if (!committed.applied) {
      return NextResponse.json(
        {
          ok: false,
          error:
            'Review was edited or already moderated; refresh the queue and try again.',
          code: 'STALE_MODERATION_STATE',
        },
        { status: 409, headers }
      );
    }

    if (committed.master_product_id || committed.item_id) {
      try {
        await resolvedDeps.revalidateSubmittedReview(
          adminClient.schema(
            'rate'
          ) as unknown as AuthenticatedRateRequest['rateClient'],
          `admin:${reviewId}`,
          committed.master_product_id,
          resolvedDeps.revalidate,
          committed.item_id
        );
      } catch (error) {
        log.warn(
          'post-commit cache revalidation failed after admin review moderation',
          {
            reviewId,
            action,
            masterProductId: committed.master_product_id,
            itemId: committed.item_id,
            error: serializeError(error),
          }
        );
      }
    }

    return NextResponse.json(
      { ok: true, data: { review: committed } },
      { status: 200, headers }
    );
  } catch (error) {
    if (isSchemaUnavailableError(error)) {
      return NextResponse.json(
        {
          ok: false,
          error: 'Review moderation schema is not available yet',
          code: 'schema_unavailable',
        },
        { status: 503, headers }
      );
    }
    log.error('unexpected error while moderating community review', {
      error: serializeError(error),
    });
    return NextResponse.json(
      { ok: false, error: 'Internal server error', code: 'INTERNAL_ERROR' },
      { status: 500, headers }
    );
  }
}
