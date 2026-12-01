import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';
import { hasRatingCriteria } from '@repo/shared-data/rules';
import { createLogger, serializeError } from '@/lib/logger';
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
import {
  REVIEW_RPC_REJECTIONS,
  V2Lines,
  buildEditCommunityReviewRpcArgs,
  buildReviewItemFromMutationRecord,
  buildReviewV2Submission,
  oneLine,
  reviewV2FieldFromRpcDetail,
  sanitizeLegacyCriteria,
  stripControls,
  type EditCommunityReviewInput,
} from '@/server/rate/review-v2';

const log = createLogger('api.reviews.item');

const UUID_REGEX =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const REVIEW_ITEM_CORS_HEADERS: Record<string, string> = {
  ...PUBLIC_API_CORS_HEADERS,
  'Access-Control-Allow-Methods': 'PATCH, DELETE, OPTIONS',
  'Access-Control-Allow-Headers':
    'Content-Type, Authorization, X-Rate-Extension-Version',
  'Cache-Control': 'private, no-store',
};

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
    .transform(stripControls)
    .pipe(z.string().max(3000, 'Nội dung đánh giá dài tối đa 3.000 ký tự.'))
    .nullable()
    .optional(),
  criteriaRatings: z
    .record(z.string().max(40), z.number().finite().nullable())
    .refine((r) => Object.keys(r).length <= 32),
  verdict: z.string().max(1200).transform(oneLine),
  pros: V2Lines,
  cons: V2Lines,
  criterionPoints: z
    .record(
      z.string().max(40),
      z.object({ pros: V2Lines.optional(), cons: V2Lines.optional() })
    )
    .refine((r) => Object.keys(r).length <= 32)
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
    .transform(stripControls)
    .pipe(
      z.string().max(3000, 'Nội dung đánh giá có độ dài tối đa 3.000 ký tự.')
    )
    .nullable()
    .optional(),
  variation: z.string().max(200).nullable().optional(),
  criteriaRatings: z
    .record(z.string().max(40), z.unknown())
    .refine((r) => Object.keys(r).length <= 32)
    .optional(),
});

function parseUuidParam(rawId: unknown): string | null {
  const cleaned =
    typeof rawId === 'string'
      ? rawId
          .replace(/\p{Cc}+/gu, '')
          .trim()
          .toLowerCase()
      : '';
  return cleaned && UUID_REGEX.test(cleaned) ? cleaned : null;
}

function isV2EditPayload(rawBody: unknown): boolean {
  if (!rawBody || typeof rawBody !== 'object' || Array.isArray(rawBody)) {
    return false;
  }
  const obj = rawBody as Record<string, unknown>;
  return (
    obj.formVersion === REVIEW_FORM_VERSION ||
    'verdict' in obj ||
    'pros' in obj ||
    'cons' in obj ||
    'criterionPoints' in obj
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
  { params }: { params: Promise<{ id: string }> }
) {
  const { id: rawReviewId } = await params;
  const reviewId = parseUuidParam(rawReviewId);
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

  try {
    const bodyRead = await readBoundedJsonBody(request);
    if (bodyRead.tooLarge) {
      return payloadTooLargeResponse(REVIEW_ITEM_CORS_HEADERS);
    }
    const rawBody = bodyRead.value;
    if (!rawBody || typeof rawBody !== 'object' || Array.isArray(rawBody)) {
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

    if (isV2EditPayload(rawBody)) {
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
      if (body.masterProductId) {
        const { published, category: categorySlug } =
          await getCachedPublishedMasterProductCategory(body.masterProductId);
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
            criterionPoints:
              body.criterionPoints &&
              Object.keys(body.criterionPoints).length > 0
                ? body.criterionPoints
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
        ...(body.criterionPoints && Object.keys(body.criterionPoints).length > 0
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
        ratingStar: body.ratingStar,
        ...(body.criteriaRatings !== undefined
          ? { criteriaRatings: legacyCriteria }
          : {}),
        ...(body.comment !== undefined ? { comment: body.comment } : {}),
        ...(body.variation !== undefined ? { variation: body.variation } : {}),
      };
    }

    const rpcArgs = buildEditCommunityReviewRpcArgs(reviewId, editInput);
    const { data: rpcData, error: rpcError } = await auth.rateClient.rpc(
      'edit_community_review',
      rpcArgs
    );

    if (rpcError) {
      if (isMissingRpcError(rpcError)) {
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
      const field =
        rpcError.code === '22023'
          ? reviewV2FieldFromRpcDetail(rpcError.details)
          : null;
      if (field && isV2EditPayload(rawBody)) {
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
      const rejection = mapRpcRejection(rpcError, MUTATION_RPC_REJECTIONS);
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
      log.error('edit_community_review failed', {
        code: rpcError.code,
        message: rpcError.message,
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

    if (
      !rpcData ||
      typeof rpcData !== 'object' ||
      Array.isArray(rpcData) ||
      !('id' in rpcData)
    ) {
      log.error('edit_community_review returned invalid payload');
      return NextResponse.json(
        {
          ok: false,
          error: 'Không thể cập nhật đánh giá lúc này.',
          code: 'PERSIST_FAILED',
        },
        { status: 502, headers: REVIEW_ITEM_CORS_HEADERS }
      );
    }

    const record = rpcData as Record<string, unknown>;
    const masterId = parseUuidParam(record.master_product_id);
    const itemId = parseUuidParam(record.item_id);
    if (masterId || itemId) {
      await revalidateSubmittedReview(
        auth.rateClient,
        auth.userId,
        masterId,
        undefined,
        itemId
      );
    }

    const review = buildReviewItemFromMutationRecord(record, {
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

    return NextResponse.json(
      {
        ok: true,
        mode: 'supabase_rpc',
        review,
      },
      { headers: REVIEW_ITEM_CORS_HEADERS }
    );
  } catch (err) {
    log.error('PATCH failed', { error: serializeError(err) });
    return jsonApiError(
      500,
      'Failed to edit review',
      err,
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
  { params }: { params: Promise<{ id: string }> }
) {
  const { id: rawReviewId } = await params;
  const reviewId = parseUuidParam(rawReviewId);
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

  try {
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

    const { data: rpcData, error: rpcError } = await auth.rateClient.rpc(
      'delete_community_review',
      { p_review_id: reviewId }
    );

    if (rpcError) {
      if (isMissingRpcError(rpcError)) {
        return NextResponse.json(
          {
            ok: false,
            error: 'Chức năng xóa đánh giá chưa sẵn sàng trên môi trường này.',
            code: 'REVIEWS_UNAVAILABLE',
          },
          { status: 503, headers: REVIEW_ITEM_CORS_HEADERS }
        );
      }
      const rejection = mapRpcRejection(rpcError, MUTATION_RPC_REJECTIONS);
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
      log.error('delete_community_review failed', {
        code: rpcError.code,
        message: rpcError.message,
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

    const record =
      rpcData && typeof rpcData === 'object' && !Array.isArray(rpcData)
        ? (rpcData as Record<string, unknown>)
        : {};
    const masterId = parseUuidParam(record.master_product_id);
    const itemId = parseUuidParam(record.item_id);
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
      err,
      REVIEW_ITEM_CORS_HEADERS
    );
  }
}
