import 'server-only';
import { NextRequest, NextResponse } from 'next/server';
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
  const candidate = Array.isArray(raw) ? raw[0] : raw;
  if (!candidate || typeof candidate !== 'object' || Array.isArray(candidate)) {
    return null;
  }
  return candidate as Record<string, unknown>;
}

function parseFiniteNumber(raw: unknown, fallback: number): number {
  if (typeof raw === 'number' && Number.isFinite(raw)) return raw;
  if (typeof raw === 'string' && raw.trim()) {
    const parsed = Number(raw);
    if (Number.isFinite(parsed)) return parsed;
  }
  return fallback;
}

function toAdminCommunityReviewItem(
  raw: Record<string, unknown>
): AdminCommunityReviewItem | null {
  const id = typeof raw.id === 'string' ? raw.id.trim() : '';
  if (!id) return null;

  const flag = firstJoinedRecord(raw.review_flags);
  if (!flag) return null;

  const generation = parseFiniteNumber(flag.generation, 0);
  const inputHash =
    typeof flag.input_hash === 'string' ? flag.input_hash.trim() : '';
  if (!Number.isSafeInteger(generation) || generation < 1 || !inputHash) {
    return null;
  }

  const product = firstJoinedRecord(raw.products);
  const masterProductId =
    product && typeof product.cluster_id === 'string'
      ? product.cluster_id.trim()
      : null;
  const itemId =
    typeof raw.item_id === 'string'
      ? raw.item_id.trim()
      : product && typeof product.item_id === 'string'
        ? product.item_id.trim()
        : null;

  const ratingExactRaw = raw.rating_exact;
  const ratingExact =
    ratingExactRaw === null || ratingExactRaw === undefined
      ? null
      : parseFiniteNumber(ratingExactRaw, 0) || null;

  const signals =
    flag.signals &&
    typeof flag.signals === 'object' &&
    !Array.isArray(flag.signals)
      ? (flag.signals as Record<string, unknown>)
      : {};

  const writerPros: string[] = [];
  const writerCons: string[] = [];
  const writerCriterionPoints: Record<
    string,
    { pros: string[]; cons: string[] }
  > = {};
  if (Array.isArray(raw.review_points)) {
    for (const pt of raw.review_points) {
      if (!pt || typeof pt !== 'object') continue;
      const rec = pt as Record<string, unknown>;
      if (rec.method !== 'writer') continue;
      const body = typeof rec.body === 'string' ? rec.body.trim() : '';
      if (!body) continue;
      const kind = rec.kind === 'con' ? 'con' : 'pro';
      const key =
        typeof rec.criterion_key === 'string' && rec.criterion_key.trim()
          ? rec.criterion_key.trim()
          : null;
      if (!key) {
        if (kind === 'pro') writerPros.push(body);
        else writerCons.push(body);
      } else {
        const bucket = writerCriterionPoints[key] ?? { pros: [], cons: [] };
        if (kind === 'pro') bucket.pros.push(body);
        else bucket.cons.push(body);
        writerCriterionPoints[key] = bucket;
      }
    }
  }

  return {
    id,
    product_id: typeof raw.product_id === 'string' ? raw.product_id : null,
    master_product_id: masterProductId,
    item_id: itemId,
    target_title: null,
    target_slug: null,
    author_name:
      typeof raw.author_name === 'string' && raw.author_name.trim()
        ? raw.author_name.trim()
        : 'Rate User',
    rating_star: parseFiniteNumber(raw.rating_star, 0),
    rating_exact: ratingExact,
    comment: typeof raw.comment === 'string' ? raw.comment : null,
    writer_verdict: typeof raw.verdict === 'string' ? raw.verdict : null,
    variation: typeof raw.variation === 'string' ? raw.variation : null,
    writer_pros: writerPros,
    writer_cons: writerCons,
    writer_criterion_points: writerCriterionPoints,
    created_at: typeof raw.created_at === 'string' ? raw.created_at : '',
    edited_at: typeof raw.edited_at === 'string' ? raw.edited_at : null,
    helpfulness_weight: parseFiniteNumber(raw.helpfulness_weight, 0),
    generation,
    input_hash: inputHash,
    verdict: typeof flag.verdict === 'string' ? flag.verdict : 'unanalyzed',
    flag_category:
      typeof flag.flag_category === 'string' ? flag.flag_category : null,
    include_in_rating: flag.include_in_rating === true,
    reason: typeof flag.reason === 'string' ? flag.reason : null,
    signals,
    detector: typeof flag.detector === 'string' ? flag.detector : '',
    detector_version:
      typeof flag.detector_version === 'string' ? flag.detector_version : '',
    analyzed_at: typeof flag.analyzed_at === 'string' ? flag.analyzed_at : null,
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

  const secretCheck = (deps?.verifySecret ?? verifyPlacePhotoAdminSecret)(
    request
  );
  if (!secretCheck.configured) {
    return NextResponse.json(
      {
        ok: false,
        error: 'Moderation secret is not configured',
        code: 'MODERATION_NOT_CONFIGURED',
      },
      { status: 503, headers }
    );
  }
  if (!secretCheck.authorized) {
    return NextResponse.json(
      {
        ok: false,
        error: 'Unauthorized moderation token',
        code: 'UNAUTHORIZED',
      },
      { status: 401, headers }
    );
  }

  try {
    const adminClient =
      deps && 'adminClient' in deps
        ? (deps.adminClient ?? null)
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

    const statusParam = normalizeStatusFilter(
      request.nextUrl.searchParams.get('status')
    );
    const rawLimit = Number.parseInt(
      request.nextUrl.searchParams.get('limit') ?? '50',
      10
    );
    const limit = Number.isFinite(rawLimit)
      ? Math.max(1, Math.min(rawLimit, 100))
      : 50;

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

    const rawReviews: AdminCommunityReviewItem[] = [];
    for (const row of queryEnvelope.data) {
      if (!row || typeof row !== 'object') continue;
      const item = toAdminCommunityReviewItem(row as Record<string, unknown>);
      if (item) rawReviews.push(item);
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
      return {
        ...review,
        target_title: summary?.place_title ?? null,
        target_slug: summary?.place_slug ?? null,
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

  const secretCheck = (deps?.verifySecret ?? verifyPlacePhotoAdminSecret)(
    request
  );
  if (!secretCheck.configured) {
    return NextResponse.json(
      {
        ok: false,
        error: 'Moderation secret is not configured',
        code: 'MODERATION_NOT_CONFIGURED',
      },
      { status: 503, headers }
    );
  }
  if (!secretCheck.authorized) {
    return NextResponse.json(
      {
        ok: false,
        error: 'Unauthorized moderation token',
        code: 'UNAUTHORIZED',
      },
      { status: 401, headers }
    );
  }

  const bodyResult = await readBoundedJsonBody(request, 8_192);
  if (bodyResult.tooLarge) {
    return payloadTooLargeResponse(headers);
  }

  const payload = bodyResult.value;
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    return NextResponse.json(
      { ok: false, error: 'Invalid request body', code: 'INVALID_BODY' },
      { status: 400, headers }
    );
  }

  const record = payload as Record<string, unknown>;
  const reviewId =
    typeof record.reviewId === 'string' ? record.reviewId.trim() : '';
  const action = typeof record.action === 'string' ? record.action.trim() : '';
  const generation = record.generation;
  const inputHash =
    typeof record.inputHash === 'string' ? record.inputHash.trim() : '';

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

  if (!inputHash || inputHash.length > 128) {
    return NextResponse.json(
      { ok: false, error: 'Invalid inputHash', code: 'INVALID_INPUT_HASH' },
      { status: 400, headers }
    );
  }

  let flagCategory: RejectionFlagCategory | null = null;
  if (action === 'reject') {
    const rawCat =
      typeof record.flagCategory === 'string' ? record.flagCategory.trim() : '';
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
  }

  const adminClient =
    deps && 'adminClient' in deps
      ? (deps.adminClient ?? null)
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
    !isApprove && flagCategory ? PUBLIC_REJECTION_REASONS[flagCategory] : null;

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
    await revalidateSubmittedReview(
      adminClient.schema(
        'rate'
      ) as unknown as AuthenticatedRateRequest['rateClient'],
      `admin:${reviewId}`,
      committed.master_product_id,
      deps?.revalidate,
      committed.item_id
    );
  }

  return NextResponse.json(
    { ok: true, data: { review: committed } },
    { status: 200, headers }
  );
}
