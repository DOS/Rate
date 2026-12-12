import { NextResponse } from 'next/server';
import {
  PUBLIC_API_CORS_HEADERS,
  payloadTooLargeResponse,
  rateLimitExceededResponse,
  readBoundedJsonBody,
} from '@/server/rate/api-handler';
import {
  authenticateReviewerClaimUser,
  checkExpertClaimRateLimit,
  initiateExpertClaim,
  isValidReviewerSlug,
} from '@/server/rate/reviewer-profiles';

const MAX_CLAIM_BODY_BYTES = 8_192;

const CLAIM_ROUTE_HEADERS: Record<string, string> = {
  ...PUBLIC_API_CORS_HEADERS,
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
  'Cache-Control': 'private, no-store',
};

export function OPTIONS() {
  return new NextResponse(null, {
    status: 204,
    headers: CLAIM_ROUTE_HEADERS,
  });
}

export async function POST(
  request: Request,
  context: { params: Promise<{ slug: string }> }
) {
  const auth = await authenticateReviewerClaimUser(
    request,
    'claim an expert profile',
    CLAIM_ROUTE_HEADERS
  );
  if (!auth.ok) {
    return auth.response;
  }

  const limit = checkExpertClaimRateLimit(auth.userId);
  if (!limit.allowed) {
    return rateLimitExceededResponse(
      'Too many expert claim attempts. Please wait before submitting again.',
      CLAIM_ROUTE_HEADERS,
      limit.retryAfterSeconds
    );
  }

  const { slug } = await context.params;
  if (!isValidReviewerSlug(slug)) {
    return NextResponse.json(
      {
        ok: false,
        code: 'INVALID_SLUG',
        error: 'Invalid reviewer profile slug',
      },
      { status: 400, headers: CLAIM_ROUTE_HEADERS }
    );
  }

  const body = await readBoundedJsonBody(request, MAX_CLAIM_BODY_BYTES);
  if (body.tooLarge) {
    return payloadTooLargeResponse(CLAIM_ROUTE_HEADERS);
  }

  const result = await initiateExpertClaim(
    { userId: auth.userId },
    slug,
    body.value
  );
  return NextResponse.json(result, {
    status: result.status,
    headers: CLAIM_ROUTE_HEADERS,
  });
}
