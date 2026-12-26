import { NextRequest, NextResponse } from 'next/server';
import { createLogger, serializeError } from '@/lib/logger';
import {
  PUBLIC_API_CORS_HEADERS,
  buildPublicPolicyRateLimitHeaders,
  buildRateLimitHeaders,
  jsonApiError,
  payloadTooLargeResponse,
  rateLimitExceededResponse,
  readBoundedJsonBody,
} from '@/server/rate/api-handler';
import {
  REVIEW_REQUEST_CREATE_RATE_LIMIT,
  REVIEW_REQUEST_CREATE_WINDOW_SECONDS,
  authenticateReviewRequestUser,
  checkReviewRequestCreateRateLimit,
  createReviewRequest,
  listReviewRequests,
  normalizeRequestSort,
} from '@/server/rate/review-requests';

const log = createLogger('api.requests');

const REQUESTS_CORS_HEADERS: Record<string, string> = {
  ...PUBLIC_API_CORS_HEADERS,
  'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
};

const GET_CACHE_HEADERS: Record<string, string> = {
  ...REQUESTS_CORS_HEADERS,
  'Cache-Control': 'public, s-maxage=30, stale-while-revalidate=60',
};

const GET_NO_STORE_HEADERS: Record<string, string> = {
  ...REQUESTS_CORS_HEADERS,
  'Cache-Control': 'no-store',
};

const NO_STORE_HEADERS: Record<string, string> = {
  ...REQUESTS_CORS_HEADERS,
  ...buildPublicPolicyRateLimitHeaders(
    REVIEW_REQUEST_CREATE_RATE_LIMIT,
    REVIEW_REQUEST_CREATE_WINDOW_SECONDS
  ),
  'Cache-Control': 'private, no-store',
};

function ensurePrivateNoStore(response: NextResponse): NextResponse {
  response.headers.set('Cache-Control', 'private, no-store');
  return response;
}

export function OPTIONS() {
  return new NextResponse(null, {
    status: 204,
    headers: REQUESTS_CORS_HEADERS,
  });
}

export async function GET(request: NextRequest) {
  try {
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
        degraded: result.degraded,
        primary_read_failed: result.primaryReadFailed === true,
        total_open_count: result.totalOpenCount,
        requests: result.requests,
        top_respondents: result.topRespondents,
      },
      {
        status: 200,
        headers:
          !result.schemaReady || result.degraded
            ? GET_NO_STORE_HEADERS
            : GET_CACHE_HEADERS,
      }
    );
  } catch (error) {
    return jsonApiError(
      500,
      'Failed to load review requests',
      error,
      GET_NO_STORE_HEADERS
    );
  }
}

export async function POST(request: NextRequest) {
  let responseHeaders: Record<string, string> = NO_STORE_HEADERS;
  try {
    const auth = await authenticateReviewRequestUser(
      request,
      'create a review request',
      responseHeaders
    );
    if (!auth.ok) {
      return ensurePrivateNoStore(auth.response);
    }

    const limit = checkReviewRequestCreateRateLimit(auth.userId);
    if (!limit.allowed) {
      return ensurePrivateNoStore(
        rateLimitExceededResponse(
          'Too many review requests. Please wait before submitting again.',
          responseHeaders,
          limit.retryAfterSeconds,
          limit
        )
      );
    }
    responseHeaders = {
      ...NO_STORE_HEADERS,
      ...buildRateLimitHeaders(limit),
    };

    const parsedBody = await readBoundedJsonBody(request, 16_384);
    if (parsedBody.tooLarge) {
      return ensurePrivateNoStore(payloadTooLargeResponse(responseHeaders));
    }
    if (parsedBody.value === null) {
      return jsonApiError(
        400,
        'Invalid JSON body.',
        undefined,
        responseHeaders
      );
    }

    const result = await createReviewRequest(
      { userId: auth.userId, email: auth.email, user: auth.user },
      parsedBody.value
    );

    if (!result.ok) {
      return NextResponse.json(
        { ok: false, code: result.code, error: result.error },
        { status: result.status, headers: responseHeaders }
      );
    }

    return NextResponse.json(
      {
        ok: true,
        request: result.request,
        watching: result.watching,
      },
      { status: 201, headers: responseHeaders }
    );
  } catch (error) {
    log.error('unexpected error creating review request', {
      error: serializeError(error),
    });
    return NextResponse.json(
      { ok: false, error: 'Internal server error', code: 'INTERNAL_ERROR' },
      { status: 500, headers: responseHeaders }
    );
  }
}
