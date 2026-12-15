import { NextRequest, NextResponse } from 'next/server';
import { createLogger, serializeError } from '@/lib/logger';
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

const log = createLogger('api.requests.my-watches');

// DOS/Rate#4098: every exported handler runs inside a top-level try/catch so an
// unexpected throw (header building, params, auth, body read or DB client)
// returns a sanitized 500 with `Cache-Control: private, no-store`, never a raw
// error message or a cacheable framework error page.
const FALLBACK_NO_STORE_HEADERS: Readonly<Record<string, string>> =
  Object.freeze({
    'Cache-Control': 'private, no-store',
    Vary: 'Origin',
  });

function ensurePrivateNoStore<T extends Response>(response: T): T {
  response.headers.set('Cache-Control', 'private, no-store');
  return response;
}

function internalErrorResponse(): NextResponse {
  return NextResponse.json(
    { ok: false, error: 'Internal server error', code: 'INTERNAL_ERROR' },
    { status: 500, headers: { ...FALLBACK_NO_STORE_HEADERS } }
  );
}

// Ownership answers belong to the signed-in caller only: never cached or shared.
const MY_WATCHES_HEADERS: Record<string, string> = {
  ...PUBLIC_API_CORS_HEADERS,
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
  'Cache-Control': 'private, no-store',
};

function handleOptions() {
  return new NextResponse(null, {
    status: 204,
    headers: MY_WATCHES_HEADERS,
  });
}

async function handlePost(request: NextRequest) {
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

export function OPTIONS() {
  try {
    return ensurePrivateNoStore(handleOptions());
  } catch (error) {
    log.error('unexpected error handling my watches OPTIONS', {
      error: serializeError(error),
    });
    return internalErrorResponse();
  }
}

export async function POST(request: NextRequest) {
  try {
    return ensurePrivateNoStore(await handlePost(request));
  } catch (error) {
    log.error('unexpected error handling my watches POST', {
      error: serializeError(error),
    });
    return internalErrorResponse();
  }
}
