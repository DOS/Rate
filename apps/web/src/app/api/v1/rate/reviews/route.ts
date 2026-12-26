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
const CONTROL_CHARS_GLOBAL_RE = /\p{Cc}+/gu;
const COMMENT_CONTROL_CHARS_GLOBAL_RE = /[^\P{Cc}\n]+/gu;
const CRLF_GLOBAL_RE = /\r\n?/g;
const MAX_BODY_DEPTH = 8;
const MAX_BODY_KEYS = 200;
const MAX_BODY_ARRAY_ITEMS = 500;
const MAX_QUERY_PARAMS = 64;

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

function sanitizeSearchParams(
  rawParams: URLSearchParams | null | undefined
): URLSearchParams {
  const clean = new URLSearchParams();
  if (!rawParams || typeof rawParams.entries !== 'function') {
    return clean;
  }
  try {
    let count = 0;
    for (const [rawKey, rawVal] of rawParams.entries()) {
      if (count >= MAX_QUERY_PARAMS) break;
      count += 1;
      if (typeof rawKey !== 'string' || typeof rawVal !== 'string') continue;
      const key = sanitizeLoneSurrogates(rawKey);
      if (!key || UNSAFE_KEYS.has(key)) continue;
      clean.append(key, sanitizeLoneSurrogates(rawVal));
    }
  } catch {
    return clean;
  }
  return clean;
}

function safeRequestHeaders(request: NextRequest): Headers {
  try {
    const headers = request.headers;
    if (headers && typeof headers.get === 'function') {
      return headers;
    }
  } catch {
    // Fall back to empty headers for malformed/revoked request objects.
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
};

const REVIEWS_POST_HEADERS: Record<string, string> = {
  ...REVIEWS_CORS_HEADERS,
  'Cache-Control': 'private, no-store',
};

const REVIEWS_POST_HEADER_ENTRIES: ReadonlyArray<readonly [string, string]> =
  Object.entries(REVIEWS_POST_HEADERS);

const REVIEWS_GET_ERROR_HEADERS: Record<string, string> = {
  ...REVIEWS_CORS_HEADERS,
  'Cache-Control': 'no-store',
};

function withPostHeaders(response: NextResponse): NextResponse {
  for (let i = 0; i < REVIEWS_POST_HEADER_ENTRIES.length; i += 1) {
    const entry = REVIEWS_POST_HEADER_ENTRIES[i];
    if (entry) {
      response.headers.set(entry[0], entry[1]);
    }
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
  return new NextResponse(null, {
    status: 204,
    headers: REVIEWS_CORS_HEADERS,
  });
}

/**
 * GET /api/v1/rate/reviews?slug=<slug>&hideFake=<boolean>&limit=<1..200>&cursor=<token>
 * Returns AI-audited user and expert reviews + JReviews summary for a master product.
 */
export async function GET(request: NextRequest) {
  try {
    const searchParams = sanitizeSearchParams(request.nextUrl.searchParams);
    // A `?cursor=` read is uncached (DOS/Rate#1961), so it also counts against
    // the stricter cursor limits, even when the cursor then fails validation.
    const hasCursor = (searchParams.get('cursor') ?? '').trim() !== '';
    const verdict = checkReviewsReadLimit(
      reviewsRateLimitKey(safeRequestHeaders(request)),
      hasCursor
    );
    if (!verdict.allowed) {
      return rateLimitExceededResponse(
        verdict.message,
        REVIEWS_GET_ERROR_HEADERS,
        60
      );
    }

    const parsedQuery = parseReviewsQueryParams(searchParams);
    if (!parsedQuery) {
      return jsonApiError(
        400,
        'Provide ?slug=<product-slug> or a valid ?masterProductId=<uuid>, with valid optional ?star=1..5, ?limit=1..200 and ?cursor',
        undefined,
        REVIEWS_GET_ERROR_HEADERS
      );
    }

    let resolvedMasterId: string;
    if (parsedQuery.masterProductId) {
      // Same answer as the slug path: a draft or archived product is not found.
      if (
        !(await isCachedPublishedMasterProduct(parsedQuery.masterProductId))
      ) {
        return NextResponse.json(
          { ok: false, error: 'Product not found', code: 'NOT_FOUND' },
          { status: 404, headers: REVIEWS_GET_ERROR_HEADERS }
        );
      }
      resolvedMasterId = parsedQuery.masterProductId;
    } else {
      const requestedSlug = sanitizeLoneSurrogates(parsedQuery.slug!);
      const variantParam = searchParams.get('v');
      const itemContext =
        (await resolveApiItemContext(requestedSlug, variantParam)) ??
        (requestedSlug.toLowerCase() !== requestedSlug
          ? await resolveApiItemContext(
              requestedSlug.toLowerCase(),
              variantParam
            )
          : null);
      const product = await getCachedMasterProductBySlug(
        itemContext ? itemContext.selected.slug : requestedSlug
      );
      if (!product) {
        return NextResponse.json(
          { ok: false, error: 'Product not found', code: 'NOT_FOUND' },
          { status: 404, headers: REVIEWS_GET_ERROR_HEADERS }
        );
      }
      resolvedMasterId = product.id;
    }

    const page = await getCachedMasterProductReviewsPage(resolvedMasterId, {
      limit: parsedQuery.limit,
      cursor: parsedQuery.cursor,
      hideFake: parsedQuery.hideFake,
      star: parsedQuery.star,
    });
    const reviews = safeIsArray(page?.reviews) ? page.reviews : [];
    const summary = await getCachedMasterProductReviewSummary(
      resolvedMasterId,
      parsedQuery.cursor ||
        parsedQuery.hideFake ||
        parsedQuery.star != null ||
        parsedQuery.limit !== 50
        ? undefined
        : reviews
    );

    return NextResponse.json(
      {
        ok: true,
        masterProductId: resolvedMasterId,
        count: safeArrayLength(reviews),
        totalCount: page.totalCount,
        nextCursor: page.nextCursor,
        hasMore: page.hasMore,
        summary,
        data: reviews,
      },
      {
        status: 200,
        headers: {
          ...REVIEWS_CORS_HEADERS,
          'Cache-Control': 'public, s-maxage=60, stale-while-revalidate=300',
        },
      }
    );
  } catch (err) {
    return jsonApiError(
      500,
      'Failed to fetch product reviews',
      safeIsError(err) ? err : undefined,
      REVIEWS_GET_ERROR_HEADERS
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
          // The database counts 5 reviews per rolling 24 hours (#1400).
          if (rejection?.status === 429) {
            return rateLimitExceededResponse(
              rejection.error,
              REVIEWS_POST_HEADERS,
              86_400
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
      isRateDataUnavailable: isRateDataUnavailableError(err),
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
      isRateDataUnavailable: isRateDataUnavailableError(err),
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
        86_400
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
