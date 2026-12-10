import { NextRequest, NextResponse } from 'next/server';
import {
  PUBLIC_API_CORS_HEADERS,
  jsonApiError,
  payloadTooLargeResponse,
  readBoundedJsonBody,
} from '@/server/rate/api-handler';
import { authenticateRateRequest } from '@/server/rate/request-auth';
import {
  createReviewRequest,
  listReviewRequests,
  normalizeRequestSort,
} from '@/server/rate/review-requests';

const GET_CACHE_HEADERS: Record<string, string> = {
  ...PUBLIC_API_CORS_HEADERS,
  'Cache-Control': 'public, s-maxage=30, stale-while-revalidate=60',
};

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

export async function GET(request: NextRequest) {
  const { searchParams } = new URL(request.url);
  const sort = normalizeRequestSort(searchParams.get('sort'));
  const limitParam = searchParams.get('limit');

  const result = await listReviewRequests({
    sort,
    limit: limitParam ?? undefined,
  });

  return NextResponse.json(
    {
      ok: true,
      sort: result.sort,
      schema_ready: result.schemaReady,
      total_open_count: result.totalOpenCount,
      requests: result.requests,
      top_respondents: result.topRespondents,
    },
    {
      status: 200,
      headers: GET_CACHE_HEADERS,
    }
  );
}

export async function POST(request: NextRequest) {
  const auth = await authenticateRateRequest(
    request,
    'create a review request',
    PUBLIC_API_CORS_HEADERS
  );
  if (!auth.ok) {
    return auth.response;
  }

  const parsedBody = await readBoundedJsonBody(request, 16_384);
  if (parsedBody.tooLarge) {
    return payloadTooLargeResponse(NO_STORE_HEADERS);
  }
  if (parsedBody.value === null) {
    return jsonApiError(400, 'Invalid JSON body.');
  }

  const result = await createReviewRequest(
    { userId: auth.userId, rateClient: auth.rateClient },
    parsedBody.value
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
      request: result.request,
    },
    { status: 201, headers: NO_STORE_HEADERS }
  );
}
