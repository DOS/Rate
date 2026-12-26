import { NextRequest, NextResponse } from 'next/server';
import {
  cancelStreamReaderBestEffort,
  releaseStreamReaderLockBestEffort,
} from '@/lib/fetch-response';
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
const BODY_READ_TIMEOUT_MS = 5_000;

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

type BoundedOptionalBodyResult =
  { kind: 'ok'; text: string } | { kind: 'too_large' } | { kind: 'invalid' };

async function readBoundedOptionalBodyText(
  request: Request,
  maxBytes: number
): Promise<BoundedOptionalBodyResult> {
  const rawContentLength = request.headers.get('content-length');
  if (rawContentLength !== null && rawContentLength.trim() !== '') {
    const declared = Number(rawContentLength);
    if (Number.isFinite(declared) && declared > maxBytes) {
      return { kind: 'too_large' };
    }
  }

  if (request.body) {
    const reader = request.body.getReader();
    const chunks: Uint8Array[] = [];
    let size = 0;
    let timedOut = false;
    let timerId: ReturnType<typeof setTimeout> | undefined;
    const timeoutPromise = new Promise<{ done: true; value: undefined }>(
      (resolve) => {
        timerId = setTimeout(() => {
          timedOut = true;
          resolve({ done: true, value: undefined });
          cancelStreamReaderBestEffort(reader);
        }, BODY_READ_TIMEOUT_MS);
      }
    );
    try {
      for (;;) {
        const readPromise = Promise.resolve(reader.read());
        void readPromise.catch(() => {});
        const step: unknown = await Promise.race([readPromise, timeoutPromise]);
        if (timedOut) {
          return { kind: 'invalid' };
        }
        if (step === null || typeof step !== 'object' || Array.isArray(step)) {
          cancelStreamReaderBestEffort(reader);
          return { kind: 'invalid' };
        }
        const { done, value } = step as { done?: unknown; value?: unknown };
        if (done === true) break;
        if (!(value instanceof Uint8Array)) {
          cancelStreamReaderBestEffort(reader);
          return { kind: 'invalid' };
        }
        const chunkLen = value.byteLength;
        if (!Number.isSafeInteger(chunkLen) || chunkLen < 0) {
          cancelStreamReaderBestEffort(reader);
          return { kind: 'invalid' };
        }
        size += chunkLen;
        if (size > maxBytes) {
          cancelStreamReaderBestEffort(reader);
          return { kind: 'too_large' };
        }
        chunks.push(value);
      }
    } catch (error) {
      if (timedOut) {
        return { kind: 'invalid' };
      }
      cancelStreamReaderBestEffort(reader);
      throw error;
    } finally {
      if (timerId !== undefined) clearTimeout(timerId);
      releaseStreamReaderLockBestEffort(reader);
    }
    if (size === 0) {
      return { kind: 'ok', text: '' };
    }
    const bytes = new Uint8Array(size);
    let offset = 0;
    for (const chunk of chunks) {
      bytes.set(chunk, offset);
      offset += chunk.byteLength;
    }
    return { kind: 'ok', text: new TextDecoder().decode(bytes) };
  }

  let timedOut = false;
  let timerId: ReturnType<typeof setTimeout> | undefined;
  const timeoutPromise = new Promise<null>((resolve) => {
    timerId = setTimeout(() => {
      timedOut = true;
      resolve(null);
    }, BODY_READ_TIMEOUT_MS);
  });
  let text: unknown;
  try {
    const textPromise = Promise.resolve(request.text());
    void textPromise.catch(() => {});
    text = await Promise.race([textPromise, timeoutPromise]);
  } catch (error) {
    if (timedOut) {
      return { kind: 'invalid' };
    }
    throw error;
  } finally {
    if (timerId !== undefined) clearTimeout(timerId);
  }
  if (timedOut || typeof text !== 'string') {
    return { kind: 'invalid' };
  }
  if (new TextEncoder().encode(text).byteLength > maxBytes) {
    return { kind: 'too_large' };
  }
  return { kind: 'ok', text };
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
    if (rawBody.kind === 'too_large') {
      return ensurePrivateNoStore(payloadTooLargeResponse(NO_STORE_HEADERS));
    }
    if (rawBody.kind === 'invalid') {
      return ensurePrivateNoStore(
        jsonApiError(400, 'Invalid request body.', undefined, NO_STORE_HEADERS)
      );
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
