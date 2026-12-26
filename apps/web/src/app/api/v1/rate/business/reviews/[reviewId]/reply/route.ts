import { NextRequest, NextResponse } from 'next/server';
import { createLogger, serializeError } from '@/lib/logger';
import {
  buildPublicPolicyRateLimitHeaders,
  buildRateLimitHeaders,
  payloadTooLargeResponse,
  rateLimitExceededResponse,
  readBoundedJsonBody,
} from '@/server/rate/api-handler';
import {
  BUSINESS_REVIEW_REPLY_RATE_LIMIT,
  BUSINESS_REVIEW_REPLY_WINDOW_SECONDS,
  authenticateBusinessUser,
  buildBusinessApiResponseHeaders,
  checkBusinessReviewReplyRateLimit,
  getBusinessesAdminClient,
  replyToBusinessReview,
} from '@/server/rate/businesses';
import { isValidUuid } from '@/server/rate/place-photos';

const log = createLogger('api.business.reviews.reply');
const METHODS = 'POST, OPTIONS';
const FALLBACK_NO_STORE_HEADERS: Record<string, string> = Object.freeze({
  'Cache-Control': 'private, no-store',
  Vary: 'Origin',
});

function ensurePrivateNoStore(response: NextResponse): NextResponse {
  response.headers.set('Cache-Control', 'private, no-store');
  return response;
}

async function resolveReviewIdParam(
  context: { params: Promise<{ reviewId: string }> } | undefined
): Promise<
  { readonly ok: true; readonly reviewId: string } | { readonly ok: false }
> {
  try {
    const resolved = await context?.params;
    if (!resolved || typeof resolved !== 'object' || Array.isArray(resolved)) {
      return { ok: false };
    }
    const rawReviewId = Object.prototype.hasOwnProperty.call(
      resolved,
      'reviewId'
    )
      ? (resolved as Record<string, unknown>).reviewId
      : undefined;
    const reviewId = typeof rawReviewId === 'string' ? rawReviewId.trim() : '';
    if (!isValidUuid(reviewId)) {
      return { ok: false };
    }
    return { ok: true, reviewId };
  } catch {
    return { ok: false };
  }
}

export async function OPTIONS(request: NextRequest) {
  let headers: Record<string, string> = FALLBACK_NO_STORE_HEADERS;
  try {
    const cors = buildBusinessApiResponseHeaders(request, METHODS);
    headers = cors.headers;
    if (cors.origin !== null && !cors.originAllowed) {
      return NextResponse.json(
        { ok: false, error: 'Origin not allowed', code: 'ORIGIN_NOT_ALLOWED' },
        { status: 403, headers }
      );
    }
    return new NextResponse(null, { status: 204, headers });
  } catch (error) {
    log.error('unexpected error handling business review reply OPTIONS', {
      error: serializeError(error),
    });
    return NextResponse.json(
      { ok: false, error: 'Internal server error', code: 'INTERNAL_ERROR' },
      { status: 500, headers }
    );
  }
}

export async function POST(
  request: NextRequest,
  context: { params: Promise<{ reviewId: string }> }
) {
  let headers: Record<string, string> = FALLBACK_NO_STORE_HEADERS;
  let cleanReviewId = '';

  try {
    const cors = buildBusinessApiResponseHeaders(request, METHODS);
    headers = {
      ...cors.headers,
      ...buildPublicPolicyRateLimitHeaders(
        BUSINESS_REVIEW_REPLY_RATE_LIMIT,
        BUSINESS_REVIEW_REPLY_WINDOW_SECONDS
      ),
      'Access-Control-Expose-Headers':
        'RateLimit-Limit, RateLimit-Remaining, RateLimit-Reset, RateLimit-Policy',
    };
    if (cors.origin !== null && !cors.originAllowed) {
      return NextResponse.json(
        { ok: false, error: 'Origin not allowed', code: 'ORIGIN_NOT_ALLOWED' },
        { status: 403, headers }
      );
    }

    const paramsResult = await resolveReviewIdParam(context);
    if (!paramsResult.ok) {
      return NextResponse.json(
        { ok: false, error: 'Invalid reviewId.', code: 'INVALID_REVIEW_ID' },
        { status: 400, headers }
      );
    }
    cleanReviewId = paramsResult.reviewId;

    const auth = await authenticateBusinessUser(
      request,
      'reply to customer review as verified business',
      headers
    );
    if (!auth.ok) {
      return ensurePrivateNoStore(auth.response);
    }

    const limit = checkBusinessReviewReplyRateLimit(auth.userId);
    if (!limit.allowed) {
      return ensurePrivateNoStore(
        rateLimitExceededResponse(
          'Too many review reply requests. Please wait before trying again.',
          headers,
          limit.retryAfterSeconds,
          limit
        )
      );
    }
    headers = {
      ...headers,
      ...buildRateLimitHeaders(limit),
    };

    const bodyResult = await readBoundedJsonBody(request, 12_288);
    if (bodyResult.tooLarge) {
      return ensurePrivateNoStore(payloadTooLargeResponse(headers));
    }

    const payload = bodyResult.value;
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
      return NextResponse.json(
        { ok: false, error: 'Invalid request body', code: 'INVALID_BODY' },
        { status: 400, headers }
      );
    }

    const adminClient = getBusinessesAdminClient();
    if (!adminClient) {
      return NextResponse.json(
        {
          ok: false,
          error: 'Business review reply service is not configured yet.',
          code: 'schema_unavailable',
        },
        { status: 503, headers }
      );
    }

    const rec = payload as Record<string, unknown>;
    const businessId = Object.prototype.hasOwnProperty.call(rec, 'business_id')
      ? rec.business_id
      : undefined;
    const sellerReply = Object.prototype.hasOwnProperty.call(
      rec,
      'seller_reply'
    )
      ? rec.seller_reply
      : undefined;

    const result = await replyToBusinessReview(
      adminClient,
      auth.userId,
      cleanReviewId,
      {
        business_id: businessId,
        seller_reply: sellerReply,
      }
    );

    if (!result.ok) {
      return NextResponse.json(
        { ok: false, error: result.error, code: result.code },
        { status: result.status, headers }
      );
    }

    return NextResponse.json(
      { ok: true, data: { review: result.review } },
      { status: 200, headers }
    );
  } catch (error) {
    log.error('unexpected error posting business review reply', {
      reviewId: cleanReviewId || undefined,
      error: serializeError(error),
    });
    return NextResponse.json(
      { ok: false, error: 'Internal server error', code: 'INTERNAL_ERROR' },
      { status: 500, headers }
    );
  }
}
