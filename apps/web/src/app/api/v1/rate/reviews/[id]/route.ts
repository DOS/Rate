import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';
import { hasRatingCriteria } from '@repo/shared-data/rules';
import { createLogger, serializeError } from '@/lib/logger';
import { isRateDataUnavailableError } from '@/lib/isr-guards';
import { REVIEW_FORM_VERSION } from '@/lib/review-form-v2';
import { getCachedPublishedMasterProductCategory } from '@/server/rate';
import {
  BoundedSlidingWindowRateLimiter,
  PUBLIC_API_CORS_HEADERS,
  jsonApiError,
  payloadTooLargeResponse,
  rateLimitExceededResponse,
  readBoundedJsonBody,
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
  appendItem,
  isPlainRecord,
  normalizeZero,
  safeIsArray,
  safeIsError,
  sanitizeLoneSurrogates,
  setOwnProperty,
} from '@/lib/client-guards';

const log = createLogger('api.reviews.item');

const UUID_REGEX =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const UNSAFE_KEYS: ReadonlySet<string> = new Set([
  '__proto__',
  'constructor',
  'prototype',
]);
const ARRAY_INDEX_RE = /^(?:0|[1-9]\d*)$/;
const CONTROL_CHARS_GLOBAL_RE = /\p{Cc}+/gu;
const MAX_BODY_DEPTH = 8;
const MAX_BODY_KEYS = 200;
const MAX_BODY_ARRAY_ITEMS = 500;

type SafeOwnPropRead =
  | { readonly ok: true; readonly present: boolean; readonly value: unknown }
  | { readonly ok: false };

function safeReadOwnProp(obj: object, key: string): SafeOwnPropRead {
  if (UNSAFE_KEYS.has(key)) {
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

function safeHasOwn(obj: Record<string, unknown>, key: string): boolean {
  if (UNSAFE_KEYS.has(key)) return false;
  try {
    return Object.hasOwn(obj, key);
  } catch {
    return false;
  }
}

function safeGetOwn(obj: Record<string, unknown>, key: string): unknown {
  if (UNSAFE_KEYS.has(key)) return undefined;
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
    if (typeof key === 'string' && !UNSAFE_KEYS.has(key)) {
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
      if (UNSAFE_KEYS.has(cleanKey)) continue;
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
  if (!isPlainRecord(resolved)) return null;
  return parseUuidParam(safeGetOwn(resolved, 'id'));
}

const REVIEW_ITEM_CORS_HEADERS: Record<string, string> = {
  ...PUBLIC_API_CORS_HEADERS,
  'Access-Control-Allow-Methods': 'PATCH, DELETE, OPTIONS',
  'Access-Control-Allow-Headers':
    'Content-Type, Authorization, X-Rate-Extension-Version',
  'Cache-Control': 'private, no-store',
};

function reviewEditServiceUnavailableResponse(): NextResponse {
  return NextResponse.json(
    {
      ok: false,
      error:
        'Dịch vụ chỉnh sửa đánh giá tạm thời không khả dụng, vui lòng thử lại sau.',
      code: 'SERVICE_UNAVAILABLE',
    },
    { status: 503, headers: REVIEW_ITEM_CORS_HEADERS }
  );
}

const reviewMutationLimiter = new BoundedSlidingWindowRateLimiter({
  windowMs: 60_000,
  maxRequests: 15,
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
  return new NextResponse(null, {
    status: 204,
    headers: REVIEW_ITEM_CORS_HEADERS,
  });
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
  try {
    const reviewId = await resolveRouteIdParam(context?.params);
    if (!reviewId) {
      return NextResponse.json(
        {
          ok: false,
          error: 'Mã đánh giá không hợp lệ.',
          code: 'INVALID_REVIEW_ID',
        },
        { status: 400, headers: REVIEW_ITEM_CORS_HEADERS }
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
        { status: 400, headers: REVIEW_ITEM_CORS_HEADERS }
      );
    }

    const auth = await authenticateRateRequest(
      request,
      'edit a review',
      REVIEW_ITEM_CORS_HEADERS
    );
    if (!auth.ok) return auth.response;

    if (!reviewMutationLimiter.allow(auth.userId)) {
      return rateLimitExceededResponse(
        'Bạn thao tác quá nhanh, vui lòng thử lại sau ít phút.',
        REVIEW_ITEM_CORS_HEADERS,
        60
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
          { status: 400, headers: REVIEW_ITEM_CORS_HEADERS }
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
          log.error('PATCH review v2 category lookup unavailable', {
            reviewId,
            masterProductId: body.masterProductId,
            isRateDataUnavailable: isRateDataUnavailableError(err),
            error: serializeError(err),
          });
          return reviewEditServiceUnavailableResponse();
        }
        if (!published) {
          return NextResponse.json(
            { ok: false, error: 'Product not found', code: 'NOT_FOUND' },
            { status: 404, headers: REVIEW_ITEM_CORS_HEADERS }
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
              { status: 400, headers: REVIEW_ITEM_CORS_HEADERS }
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
          { status: 400, headers: REVIEW_ITEM_CORS_HEADERS }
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
          { status: 400, headers: REVIEW_ITEM_CORS_HEADERS }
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
    const rpcEnvelope = await executePostgrestRpcEnvelope(
      () => auth.rateClient.rpc('edit_community_review', rpcArgs),
      { requireId: true }
    );

    if (!rpcEnvelope.ok) {
      if (rpcEnvelope.kind === 'outage') {
        log.error('edit_community_review outage', {
          status: rpcEnvelope.status,
          code: safeErrorField(rpcEnvelope.error, 'code'),
          message: safeErrorField(rpcEnvelope.error, 'message'),
        });
        return reviewEditServiceUnavailableResponse();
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
            { status: 503, headers: REVIEW_ITEM_CORS_HEADERS }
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
              { status: 400, headers: REVIEW_ITEM_CORS_HEADERS }
            );
          }
          const rejection = mapRpcRejection(
            rpcEnvelope.error,
            MUTATION_RPC_REJECTIONS
          );
          if (rejection?.status === 429) {
            return rateLimitExceededResponse(
              rejection.error,
              REVIEW_ITEM_CORS_HEADERS,
              86_400
            );
          }
          if (rejection) {
            return NextResponse.json(
              { ok: false, error: rejection.error, code: rejection.code },
              { status: rejection.status, headers: REVIEW_ITEM_CORS_HEADERS }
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
        { status: 502, headers: REVIEW_ITEM_CORS_HEADERS }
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

    return NextResponse.json(
      {
        ok: true,
        mode: 'supabase_rpc',
        review: modResult.review,
      },
      { headers: REVIEW_ITEM_CORS_HEADERS }
    );
  } catch (err) {
    log.error('PATCH failed', { error: serializeError(err) });
    return jsonApiError(
      500,
      'Failed to edit review',
      safeIsError(err) ? err : undefined,
      REVIEW_ITEM_CORS_HEADERS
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
  try {
    const reviewId = await resolveRouteIdParam(context?.params);
    if (!reviewId) {
      return NextResponse.json(
        {
          ok: false,
          error: 'Mã đánh giá không hợp lệ.',
          code: 'INVALID_REVIEW_ID',
        },
        { status: 400, headers: REVIEW_ITEM_CORS_HEADERS }
      );
    }
    const auth = await authenticateRateRequest(
      request,
      'delete a review',
      REVIEW_ITEM_CORS_HEADERS
    );
    if (!auth.ok) return auth.response;

    if (!reviewMutationLimiter.allow(auth.userId)) {
      return rateLimitExceededResponse(
        'Bạn thao tác quá nhanh, vui lòng thử lại sau ít phút.',
        REVIEW_ITEM_CORS_HEADERS,
        60
      );
    }

    const rpcEnvelope = await executePostgrestRpcEnvelope(
      () =>
        auth.rateClient.rpc('delete_community_review', {
          p_review_id: reviewId,
        }),
      { requireId: false }
    );

    if (!rpcEnvelope.ok) {
      if (rpcEnvelope.kind === 'outage') {
        log.error('delete_community_review outage', {
          status: rpcEnvelope.status,
          code: safeErrorField(rpcEnvelope.error, 'code'),
          message: safeErrorField(rpcEnvelope.error, 'message'),
        });
        return NextResponse.json(
          {
            ok: false,
            error:
              'Dịch vụ xóa đánh giá tạm thời không khả dụng, vui lòng thử lại sau.',
            code: 'SERVICE_UNAVAILABLE',
          },
          { status: 503, headers: REVIEW_ITEM_CORS_HEADERS }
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
                'Chức năng xóa đánh giá chưa sẵn sàng trên môi trường này.',
              code: 'REVIEWS_UNAVAILABLE',
            },
            { status: 503, headers: REVIEW_ITEM_CORS_HEADERS }
          );
        }
        if (rpcEnvelope.allowRejectionMapping) {
          const rejection = mapRpcRejection(
            rpcEnvelope.error,
            MUTATION_RPC_REJECTIONS
          );
          if (rejection?.status === 429) {
            return rateLimitExceededResponse(
              rejection.error,
              REVIEW_ITEM_CORS_HEADERS,
              86_400
            );
          }
          if (rejection) {
            return NextResponse.json(
              { ok: false, error: rejection.error, code: rejection.code },
              { status: rejection.status, headers: REVIEW_ITEM_CORS_HEADERS }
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
        { status: 502, headers: REVIEW_ITEM_CORS_HEADERS }
      );
    }

    const record = rpcEnvelope.data;
    const masterId = parseUuidParam(safeGetOwn(record, 'master_product_id'));
    const itemId = parseUuidParam(safeGetOwn(record, 'item_id'));
    if (masterId || itemId) {
      await revalidateSubmittedReview(
        auth.rateClient,
        auth.userId,
        masterId,
        undefined,
        itemId
      );
    }

    return NextResponse.json(
      {
        ok: true,
        mode: 'supabase_rpc',
        id: reviewId,
        masterProductId: masterId,
      },
      { headers: REVIEW_ITEM_CORS_HEADERS }
    );
  } catch (err) {
    log.error('DELETE failed', { error: serializeError(err) });
    return jsonApiError(
      500,
      'Failed to delete review',
      safeIsError(err) ? err : undefined,
      REVIEW_ITEM_CORS_HEADERS
    );
  }
}
