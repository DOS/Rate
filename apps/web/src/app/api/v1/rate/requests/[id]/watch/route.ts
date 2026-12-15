import { NextRequest, NextResponse } from 'next/server';
import { createLogger, serializeError } from '@/lib/logger';
import {
  PUBLIC_API_CORS_HEADERS,
  jsonApiError,
  payloadTooLargeResponse,
  rateLimitExceededResponse,
} from '@/server/rate/api-handler';
import {
  authenticateReviewRequestUser,
  checkReviewRequestWatchRateLimit,
  isValidUuid,
  toggleReviewRequestWatch,
} from '@/server/rate/review-requests';

const log = createLogger('api.requests.watch');
const MAX_WATCH_BODY_BYTES = 2_048;

const NO_STORE_HEADERS: Record<string, string> = Object.freeze({
  ...PUBLIC_API_CORS_HEADERS,
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
  'Cache-Control': 'private, no-store',
});

function ensurePrivateNoStore(response: NextResponse): NextResponse {
  response.headers.set('Cache-Control', 'private, no-store');
  return response;
}

async function resolveRequestIdParam(
  context: { params: Promise<{ id: string }> } | undefined
): Promise<
  { readonly ok: true; readonly requestId: string } | { readonly ok: false }
> {
  try {
    const resolved = await context?.params;
    if (!resolved || typeof resolved !== 'object' || Array.isArray(resolved)) {
      return { ok: false };
    }
    const rawId = Object.prototype.hasOwnProperty.call(resolved, 'id')
      ? (resolved as Record<string, unknown>).id
      : undefined;
    const requestId = typeof rawId === 'string' ? rawId.trim() : '';
    if (!isValidUuid(requestId)) {
      return { ok: false };
    }
    return { ok: true, requestId };
  } catch {
    return { ok: false };
  }
}

async function readBoundedOptionalBodyText(
  request: Request,
  maxBytes: number
): Promise<{ tooLarge: true } | { tooLarge: false; text: string }> {
  const rawContentLength = request.headers.get('content-length');
  if (rawContentLength !== null && rawContentLength.trim() !== '') {
    const declared = Number(rawContentLength);
    if (Number.isFinite(declared) && declared > maxBytes) {
      return { tooLarge: true };
    }
  }

  if (request.body) {
    const reader = request.body.getReader();
    const chunks: Uint8Array[] = [];
    let size = 0;
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        if (value instanceof Uint8Array) {
          size += value.byteLength;
          if (size > maxBytes) {
            try {
              await reader.cancel();
            } catch {
              // Ignore reader cancellation errors once the payload is already rejected.
            }
            return { tooLarge: true };
          }
          chunks.push(value);
        }
      }
    } catch (error) {
      try {
        await reader.cancel();
      } catch {
        // Ignore reader cancellation errors so the original stream error propagates.
      }
      throw error;
    }
    if (size === 0) {
      return { tooLarge: false, text: '' };
    }
    const bytes = new Uint8Array(size);
    let offset = 0;
    for (const chunk of chunks) {
      bytes.set(chunk, offset);
      offset += chunk.byteLength;
    }
    return { tooLarge: false, text: new TextDecoder().decode(bytes) };
  }

  const text = await request.text();
  if (new TextEncoder().encode(text).byteLength > maxBytes) {
    return { tooLarge: true };
  }
  return { tooLarge: false, text };
}

export function OPTIONS() {
  return new NextResponse(null, {
    status: 204,
    headers: NO_STORE_HEADERS,
  });
}

export async function POST(
  request: NextRequest,
  context: { params: Promise<{ id: string }> }
) {
  let requestId = '';

  try {
    const paramsResult = await resolveRequestIdParam(context);
    if (!paramsResult.ok) {
      return NextResponse.json(
        {
          ok: false,
          error: 'Invalid review request ID.',
          code: 'INVALID_ID',
        },
        { status: 400, headers: NO_STORE_HEADERS }
      );
    }
    requestId = paramsResult.requestId;

    const auth = await authenticateReviewRequestUser(
      request,
      'watch a review request',
      NO_STORE_HEADERS
    );
    if (!auth.ok) {
      return ensurePrivateNoStore(auth.response);
    }

    const limit = checkReviewRequestWatchRateLimit(auth.userId);
    if (!limit.allowed) {
      return ensurePrivateNoStore(
        rateLimitExceededResponse(
          'Too many watch updates. Please wait before trying again.',
          NO_STORE_HEADERS,
          limit.retryAfterSeconds
        )
      );
    }

    let desiredWatch: boolean | undefined;
    const rawBody = await readBoundedOptionalBodyText(
      request,
      MAX_WATCH_BODY_BYTES
    );
    if (rawBody.tooLarge) {
      return ensurePrivateNoStore(payloadTooLargeResponse(NO_STORE_HEADERS));
    }
    const trimmedBody = rawBody.text.trim();
    if (trimmedBody.length > 0) {
      let parsedValue: unknown;
      try {
        parsedValue = JSON.parse(trimmedBody) as unknown;
      } catch {
        return jsonApiError(
          400,
          'Invalid JSON body.',
          undefined,
          NO_STORE_HEADERS
        );
      }
      if (
        parsedValue === null ||
        typeof parsedValue !== 'object' ||
        Array.isArray(parsedValue)
      ) {
        return jsonApiError(
          400,
          'Invalid JSON body.',
          undefined,
          NO_STORE_HEADERS
        );
      }
      if (Object.prototype.hasOwnProperty.call(parsedValue, 'watch')) {
        const rawWatch = (parsedValue as Record<string, unknown>).watch;
        if (typeof rawWatch !== 'boolean') {
          return jsonApiError(
            400,
            'watch must be a boolean when provided.',
            undefined,
            NO_STORE_HEADERS
          );
        }
        desiredWatch = rawWatch;
      }
    }

    const result = await toggleReviewRequestWatch(
      { userId: auth.userId, email: auth.email, user: auth.user },
      requestId,
      desiredWatch === undefined ? undefined : { desiredWatch }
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
  } catch (error) {
    log.error('unexpected error toggling review request watch', {
      requestId: requestId || undefined,
      error: serializeError(error),
    });
    return NextResponse.json(
      { ok: false, error: 'Internal server error', code: 'INTERNAL_ERROR' },
      { status: 500, headers: NO_STORE_HEADERS }
    );
  }
}
