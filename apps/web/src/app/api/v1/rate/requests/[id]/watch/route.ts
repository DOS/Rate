import { NextRequest, NextResponse } from 'next/server';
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

const MAX_WATCH_BODY_BYTES = 2_048;

const NO_STORE_HEADERS: Record<string, string> = {
  ...PUBLIC_API_CORS_HEADERS,
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
  'Cache-Control': 'private, no-store',
};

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
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value instanceof Uint8Array) {
        size += value.byteLength;
        if (size > maxBytes) {
          await reader.cancel().catch(() => {});
          return { tooLarge: true };
        }
        chunks.push(value);
      }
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
  const { id } = await context.params;
  if (!isValidUuid(id)) {
    return jsonApiError(
      400,
      'Invalid review request ID.',
      undefined,
      NO_STORE_HEADERS
    );
  }

  const auth = await authenticateReviewRequestUser(
    request,
    'watch a review request',
    NO_STORE_HEADERS
  );
  if (!auth.ok) {
    return auth.response;
  }

  const limit = checkReviewRequestWatchRateLimit(auth.userId);
  if (!limit.allowed) {
    return rateLimitExceededResponse(
      'Too many watch updates. Please wait before trying again.',
      NO_STORE_HEADERS,
      limit.retryAfterSeconds
    );
  }

  let desiredWatch: boolean | undefined;
  const rawBody = await readBoundedOptionalBodyText(
    request,
    MAX_WATCH_BODY_BYTES
  );
  if (rawBody.tooLarge) {
    return payloadTooLargeResponse(NO_STORE_HEADERS);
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
    id,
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
}
