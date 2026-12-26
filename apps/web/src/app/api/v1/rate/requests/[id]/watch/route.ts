import { NextRequest, NextResponse } from 'next/server';
import {
  cancelStreamReaderBestEffort,
  cancelUnreadResponseBody,
  releaseStreamReaderLockBestEffort,
} from '@/lib/fetch-response';
import { createLogger, serializeError } from '@/lib/logger';
import {
  PUBLIC_API_CORS_HEADERS,
  buildPublicPolicyRateLimitHeaders,
  buildRateLimitHeaders,
  jsonApiError,
  payloadTooLargeResponse,
  rateLimitExceededResponse,
} from '@/server/rate/api-handler';
import {
  REVIEW_REQUEST_WATCH_RATE_LIMIT,
  REVIEW_REQUEST_WATCH_WINDOW_SECONDS,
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
  ...buildPublicPolicyRateLimitHeaders(
    REVIEW_REQUEST_WATCH_RATE_LIMIT,
    REVIEW_REQUEST_WATCH_WINDOW_SECONDS
  ),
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
  let rawContentLength: unknown = null;
  try {
    rawContentLength = request.headers.get('content-length');
  } catch {
    return { kind: 'invalid' };
  }
  if (typeof rawContentLength === 'string' && rawContentLength.trim() !== '') {
    const declared = Number(rawContentLength);
    if (Number.isFinite(declared) && declared > maxBytes) {
      cancelUnreadResponseBody(request);
      return { kind: 'too_large' };
    }
  }

  let bodyUsed = false;
  try {
    bodyUsed = request.bodyUsed === true;
  } catch {
    return { kind: 'invalid' };
  }
  if (bodyUsed) {
    return { kind: 'invalid' };
  }

  let body: ReadableStream<Uint8Array> | null;
  try {
    body = request.body;
  } catch {
    return { kind: 'invalid' };
  }

  if (body) {
    let reader: ReadableStreamDefaultReader<Uint8Array>;
    let candidate: unknown;
    try {
      if (typeof body.getReader !== 'function') {
        return { kind: 'invalid' };
      }
      candidate = body.getReader();
      if (
        !candidate ||
        typeof candidate !== 'object' ||
        typeof (candidate as { read?: unknown }).read !== 'function'
      ) {
        cancelStreamReaderBestEffort(
          candidate as { cancel?: () => unknown } | null | undefined
        );
        releaseStreamReaderLockBestEffort(
          candidate as { releaseLock?: () => unknown } | null | undefined
        );
        return { kind: 'invalid' };
      }
      reader = candidate as ReadableStreamDefaultReader<Uint8Array>;
    } catch {
      cancelStreamReaderBestEffort(
        candidate as { cancel?: () => unknown } | null | undefined
      );
      releaseStreamReaderLockBestEffort(
        candidate as { releaseLock?: () => unknown } | null | undefined
      );
      return { kind: 'invalid' };
    }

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

  let hasTextFn = false;
  try {
    hasTextFn = typeof request.text === 'function';
  } catch {
    return { kind: 'invalid' };
  }
  if (!hasTextFn) {
    return { kind: 'invalid' };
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
  let responseHeaders: Record<string, string> = NO_STORE_HEADERS;

  try {
    const paramsResult = await resolveRequestIdParam(context);
    if (!paramsResult.ok) {
      return NextResponse.json(
        {
          ok: false,
          error: 'Invalid review request ID.',
          code: 'INVALID_ID',
        },
        { status: 400, headers: responseHeaders }
      );
    }
    requestId = paramsResult.requestId;

    const auth = await authenticateReviewRequestUser(
      request,
      'watch a review request',
      responseHeaders
    );
    if (!auth.ok) {
      return ensurePrivateNoStore(auth.response);
    }

    const limit = checkReviewRequestWatchRateLimit(auth.userId);
    if (!limit.allowed) {
      return ensurePrivateNoStore(
        rateLimitExceededResponse(
          'Too many watch updates. Please wait before trying again.',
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

    let desiredWatch: boolean | undefined;
    const rawBody = await readBoundedOptionalBodyText(
      request,
      MAX_WATCH_BODY_BYTES
    );
    if (rawBody.kind === 'too_large') {
      return ensurePrivateNoStore(payloadTooLargeResponse(responseHeaders));
    }
    if (rawBody.kind === 'invalid') {
      return ensurePrivateNoStore(
        jsonApiError(400, 'Invalid request body.', undefined, responseHeaders)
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
          responseHeaders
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
          responseHeaders
        );
      }
      if (Object.prototype.hasOwnProperty.call(parsedValue, 'watch')) {
        const rawWatch = (parsedValue as Record<string, unknown>).watch;
        if (typeof rawWatch !== 'boolean') {
          return jsonApiError(
            400,
            'watch must be a boolean when provided.',
            undefined,
            responseHeaders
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
        { status: result.status, headers: responseHeaders }
      );
    }

    return NextResponse.json(
      {
        ok: true,
        request_id: result.requestId,
        watching: result.watching,
        watcher_count: result.watcherCount,
      },
      { status: 200, headers: responseHeaders }
    );
  } catch (error) {
    log.error('unexpected error toggling review request watch', {
      requestId: requestId || undefined,
      error: serializeError(error),
    });
    return NextResponse.json(
      { ok: false, error: 'Internal server error', code: 'INTERNAL_ERROR' },
      { status: 500, headers: responseHeaders }
    );
  }
}
