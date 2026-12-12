import { NextRequest, NextResponse } from 'next/server';
import {
  PUBLIC_API_CORS_HEADERS,
  jsonApiError,
  payloadTooLargeResponse,
  rateLimitExceededResponse,
  readBoundedJsonBody,
} from '@/server/rate/api-handler';
import {
  authenticateReviewRequestUser,
  checkReviewRequestMyWatchesRateLimit,
  listCallerWatchedRequestIds,
} from '@/server/rate/review-requests';

// Ownership answers belong to the signed-in caller only: never cached or shared.
const MY_WATCHES_HEADERS: Record<string, string> = {
  ...PUBLIC_API_CORS_HEADERS,
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
  'Cache-Control': 'private, no-store',
};

export function OPTIONS() {
  return new NextResponse(null, {
    status: 204,
    headers: MY_WATCHES_HEADERS,
  });
}

export async function POST(request: NextRequest) {
  const auth = await authenticateReviewRequestUser(
    request,
    'check watched review requests',
    MY_WATCHES_HEADERS
  );
  if (!auth.ok) {
    return auth.response;
  }

  const limit = checkReviewRequestMyWatchesRateLimit(auth.userId);
  if (!limit.allowed) {
    return rateLimitExceededResponse(
      'Too many watch status lookups. Please wait before trying again.',
      MY_WATCHES_HEADERS,
      limit.retryAfterSeconds
    );
  }

  const parsedBody = await readBoundedJsonBody(request, 16_384);
  if (parsedBody.tooLarge) {
    return payloadTooLargeResponse(MY_WATCHES_HEADERS);
  }
  if (
    parsedBody.value === null ||
    typeof parsedBody.value !== 'object' ||
    Array.isArray(parsedBody.value)
  ) {
    return jsonApiError(
      400,
      'Invalid JSON body.',
      undefined,
      MY_WATCHES_HEADERS
    );
  }

  const ids = Object.prototype.hasOwnProperty.call(parsedBody.value, 'ids')
    ? (parsedBody.value as Record<string, unknown>).ids
    : undefined;

  const result = await listCallerWatchedRequestIds(
    { userId: auth.userId },
    ids
  );

  if (!result.ok) {
    return NextResponse.json(
      { ok: false, code: result.code, error: result.error },
      { status: result.status, headers: MY_WATCHES_HEADERS }
    );
  }

  return NextResponse.json(
    {
      ok: true,
      watched_ids: result.watchedIds,
    },
    { status: 200, headers: MY_WATCHES_HEADERS }
  );
}
