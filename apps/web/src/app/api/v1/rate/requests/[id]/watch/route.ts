import { NextRequest, NextResponse } from 'next/server';
import {
  PUBLIC_API_CORS_HEADERS,
  jsonApiError,
} from '@/server/rate/api-handler';
import { authenticateRateRequest } from '@/server/rate/request-auth';
import {
  isValidUuid,
  toggleReviewRequestWatch,
} from '@/server/rate/review-requests';

const NO_STORE_HEADERS: Record<string, string> = {
  ...PUBLIC_API_CORS_HEADERS,
  'Cache-Control': 'no-store',
};

export function OPTIONS() {
  return new NextResponse(null, {
    status: 204,
    headers: PUBLIC_API_CORS_HEADERS,
  });
}

export async function POST(
  request: NextRequest,
  context: { params: Promise<{ id: string }> }
) {
  const { id } = await context.params;
  if (!isValidUuid(id)) {
    return jsonApiError(400, 'Invalid review request ID.');
  }

  const auth = await authenticateRateRequest(
    request,
    'watch a review request',
    PUBLIC_API_CORS_HEADERS
  );
  if (!auth.ok) {
    return auth.response;
  }

  const result = await toggleReviewRequestWatch(
    { userId: auth.userId, rateClient: auth.rateClient },
    id
  );

  if (!result.ok) {
    return NextResponse.json(
      { ok: false, code: result.code, error: result.error },
      { status: result.status, headers: NO_STORE_HEADERS }
    );
  }

  return NextResponse.json(
    {
      ok: true,
      request_id: result.requestId,
      watching: result.watching,
      watcher_count: result.watcherCount,
    },
    { status: 200, headers: NO_STORE_HEADERS }
  );
}
