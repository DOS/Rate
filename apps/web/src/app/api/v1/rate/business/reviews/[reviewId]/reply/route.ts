import { NextRequest, NextResponse } from 'next/server';
import { createLogger, serializeError } from '@/lib/logger';
import {
  payloadTooLargeResponse,
  rateLimitExceededResponse,
  readBoundedJsonBody,
} from '@/server/rate/api-handler';
import {
  authenticateBusinessUser,
  buildBusinessApiResponseHeaders,
  checkBusinessReviewReplyRateLimit,
  getBusinessesAdminClient,
  replyToBusinessReview,
} from '@/server/rate/businesses';

const log = createLogger('api.business.reviews.reply');
const METHODS = 'POST, OPTIONS';

export async function OPTIONS(request: NextRequest) {
  const { headers, origin, originAllowed } = buildBusinessApiResponseHeaders(
    request,
    METHODS
  );
  if (origin !== null && !originAllowed) {
    return NextResponse.json(
      { ok: false, error: 'Origin not allowed', code: 'ORIGIN_NOT_ALLOWED' },
      { status: 403, headers }
    );
  }
  return new NextResponse(null, { status: 204, headers });
}

export async function POST(
  request: NextRequest,
  context: { params: Promise<{ reviewId: string }> }
) {
  const { headers, origin, originAllowed } = buildBusinessApiResponseHeaders(
    request,
    METHODS
  );
  if (origin !== null && !originAllowed) {
    return NextResponse.json(
      { ok: false, error: 'Origin not allowed', code: 'ORIGIN_NOT_ALLOWED' },
      { status: 403, headers }
    );
  }

  const auth = await authenticateBusinessUser(
    request,
    'reply to customer review as verified business',
    headers
  );
  if (!auth.ok) {
    return auth.response;
  }

  const limit = checkBusinessReviewReplyRateLimit(auth.userId);
  if (!limit.allowed) {
    return rateLimitExceededResponse(
      'Too many review reply requests. Please wait before trying again.',
      headers,
      limit.retryAfterSeconds
    );
  }

  const { reviewId } = await context.params;
  const cleanReviewId = typeof reviewId === 'string' ? reviewId.trim() : '';

  const bodyResult = await readBoundedJsonBody(request, 12_288);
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

  try {
    const rec = payload as Record<string, unknown>;
    const result = await replyToBusinessReview(
      adminClient,
      auth.userId,
      cleanReviewId,
      {
        business_id: rec.business_id,
        seller_reply: rec.seller_reply,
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
      reviewId: cleanReviewId,
      error: serializeError(error),
    });
    return NextResponse.json(
      { ok: false, error: 'Internal server error', code: 'INTERNAL_ERROR' },
      { status: 500, headers }
    );
  }
}
