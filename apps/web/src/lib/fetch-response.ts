import { isPlainRecord } from './client-guards';
function readSafeProp(target: unknown, key: string): unknown {
  if (
    target === null ||
    (typeof target !== 'object' && typeof target !== 'function')
  ) {
    return undefined;
  }
  if (isPlainRecord(target)) {
    try {
      return Object.hasOwn(target, key) ? target[key] : undefined;
    } catch {
      return undefined;
    }
  }
  try {
    return (target as Record<string, unknown>)[key];
  } catch {
    return undefined;
  }
}

function noop(): void {}

const ABORTED_READ = Symbol('aborted_read');

export type BoundedJsonResponseFailureReason =
  'aborted' | 'too_large' | 'stream_error' | 'invalid_json';

export type BoundedJsonResponseResult =
  | { readonly ok: true; readonly value: unknown }
  | {
      readonly ok: false;
      readonly reason: BoundedJsonResponseFailureReason;
      readonly aborted: boolean;
    };

/**
 * Safely cancels an unread fetch response body without throwing on closed
 * streams or emitting unhandled promise rejections.
 */
export function cancelUnreadResponseBody(
  res: { body?: { cancel?: () => unknown } | null } | null | undefined
): void {
  try {
    const body = readSafeProp(res, 'body');
    const cancel = readSafeProp(body, 'cancel');
    if (typeof cancel !== 'function') return;
    const result = (cancel as (this: unknown) => unknown).call(body);
    const then = readSafeProp(result, 'then');
    if (typeof then === 'function') {
      (
        then as (
          this: unknown,
          onFulfilled: () => void,
          onRejected: () => void
        ) => unknown
      ).call(result, noop, noop);
    }
  } catch {
    // Ignore stream cleanup failures on unread responses.
  }
}

/**
 * Safely cancels a ReadableStream reader without awaiting settlement,
 * throwing on closed or broken streams, or emitting unhandled rejections.
 */
export function cancelStreamReaderBestEffort(
  reader: { cancel?: () => unknown } | null | undefined
): void {
  try {
    const cancel = readSafeProp(reader, 'cancel');
    if (typeof cancel !== 'function') return;
    const result = (cancel as (this: unknown) => unknown).call(reader);
    const then = readSafeProp(result, 'then');
    if (typeof then === 'function') {
      (
        then as (
          this: unknown,
          onFulfilled: () => void,
          onRejected: () => void
        ) => unknown
      ).call(result, noop, noop);
    }
  } catch {
    // Ignore synchronous cancel() errors so stalled or broken streams never block teardown.
  }
}

/**
 * Safely releases a ReadableStream reader lock without throwing when the
 * lock was already released or the stream is in an invalid state.
 */
export function releaseStreamReaderLockBestEffort(
  reader: { releaseLock?: () => unknown } | null | undefined
): void {
  try {
    const releaseLock = readSafeProp(reader, 'releaseLock');
    if (typeof releaseLock !== 'function') return;
    (releaseLock as (this: unknown) => unknown).call(reader);
  } catch {
    // Ignore lock release failures so teardown never masks the primary outcome.
  }
}

/**
 * Reads and parses a JSON fetch response up to `maxBytes` bytes while racing
 * stalled streams against `signal` and using non-blocking best-effort cleanup.
 */
export async function readBoundedJsonResponse(
  response: Response,
  maxBytes: number,
  signal?: AbortSignal
): Promise<BoundedJsonResponseResult> {
  if (signal?.aborted) {
    cancelUnreadResponseBody(response);
    return { ok: false, reason: 'aborted', aborted: true };
  }

  if (
    typeof maxBytes !== 'number' ||
    !Number.isFinite(maxBytes) ||
    maxBytes < 0
  ) {
    cancelUnreadResponseBody(response);
    return { ok: false, reason: 'too_large', aborted: false };
  }

  let rawContentLength: string | null = null;
  try {
    rawContentLength = response?.headers?.get?.('content-length') ?? null;
  } catch {
    rawContentLength = null;
  }
  if (typeof rawContentLength === 'string' && rawContentLength.trim() !== '') {
    const declared = Number(rawContentLength.trim());
    if (Number.isFinite(declared) && declared > maxBytes) {
      cancelUnreadResponseBody(response);
      return { ok: false, reason: 'too_large', aborted: false };
    }
  }

  let body: ReadableStream<Uint8Array> | null | undefined;
  try {
    body = response?.body;
  } catch {
    body = null;
  }

  if (body != null) {
    let reader: ReadableStreamDefaultReader<Uint8Array> | null = null;
    try {
      if (typeof body.getReader !== 'function') {
        cancelUnreadResponseBody(response);
        return { ok: false, reason: 'stream_error', aborted: false };
      }
      reader = body.getReader();
      if (!reader || typeof reader.read !== 'function') {
        cancelStreamReaderBestEffort(reader);
        releaseStreamReaderLockBestEffort(reader);
        cancelUnreadResponseBody(response);
        return { ok: false, reason: 'stream_error', aborted: false };
      }
    } catch {
      cancelStreamReaderBestEffort(reader);
      releaseStreamReaderLockBestEffort(reader);
      cancelUnreadResponseBody(response);
      const aborted = Boolean(signal?.aborted);
      return {
        ok: false,
        reason: aborted ? 'aborted' : 'stream_error',
        aborted,
      };
    }

    let cancelled = false;
    const cancelOnce = (): void => {
      if (cancelled) return;
      cancelled = true;
      cancelStreamReaderBestEffort(reader);
    };

    let onAbort: (() => void) | null = null;
    const abortPromise: Promise<typeof ABORTED_READ> | null = signal
      ? new Promise<typeof ABORTED_READ>((resolve) => {
          if (signal.aborted) {
            resolve(ABORTED_READ);
            return;
          }
          onAbort = () => {
            cancelOnce();
            resolve(ABORTED_READ);
          };
          signal.addEventListener('abort', onAbort, { once: true });
        })
      : null;

    const chunks: Uint8Array[] = [];
    let totalBytes = 0;
    try {
      for (;;) {
        if (signal?.aborted) {
          cancelOnce();
          return { ok: false, reason: 'aborted', aborted: true };
        }
        const readPromise = Promise.resolve(reader.read());
        if (abortPromise) {
          readPromise.then(noop, noop);
        }
        const raced = abortPromise
          ? await Promise.race([readPromise, abortPromise])
          : await readPromise;
        if (raced === ABORTED_READ || signal?.aborted) {
          cancelOnce();
          return { ok: false, reason: 'aborted', aborted: true };
        }
        if (typeof raced !== 'object' || raced === null) {
          cancelOnce();
          return { ok: false, reason: 'stream_error', aborted: false };
        }
        if (raced.done) break;
        const chunk = raced.value;
        if (!(chunk instanceof Uint8Array)) {
          cancelOnce();
          return { ok: false, reason: 'stream_error', aborted: false };
        }
        const chunkLen = chunk.byteLength;
        if (
          typeof chunkLen !== 'number' ||
          !Number.isSafeInteger(chunkLen) ||
          chunkLen < 0
        ) {
          cancelOnce();
          return { ok: false, reason: 'stream_error', aborted: false };
        }
        totalBytes += chunkLen;
        if (totalBytes > maxBytes) {
          cancelOnce();
          return { ok: false, reason: 'too_large', aborted: false };
        }
        chunks.push(chunk);
      }
    } catch {
      cancelOnce();
      const aborted = Boolean(signal?.aborted);
      return {
        ok: false,
        reason: aborted ? 'aborted' : 'stream_error',
        aborted,
      };
    } finally {
      if (signal && onAbort) {
        signal.removeEventListener('abort', onAbort);
      }
      releaseStreamReaderLockBestEffort(reader);
    }

    if (signal?.aborted) {
      return { ok: false, reason: 'aborted', aborted: true };
    }

    let decoded: string;
    try {
      const combined = new Uint8Array(totalBytes);
      let offset = 0;
      for (const chunk of chunks) {
        combined.set(chunk, offset);
        offset += chunk.byteLength;
      }
      decoded = new TextDecoder().decode(combined);
    } catch {
      return { ok: false, reason: 'stream_error', aborted: false };
    }

    try {
      return {
        ok: true,
        value: JSON.parse(decoded) as unknown,
      };
    } catch {
      return { ok: false, reason: 'invalid_json', aborted: false };
    }
  }

  let onAbortText: (() => void) | null = null;
  const abortTextPromise: Promise<typeof ABORTED_READ> | null = signal
    ? new Promise<typeof ABORTED_READ>((resolve) => {
        if (signal.aborted) {
          resolve(ABORTED_READ);
          return;
        }
        onAbortText = () => {
          resolve(ABORTED_READ);
        };
        signal.addEventListener('abort', onAbortText, { once: true });
      })
    : null;

  let text: string;
  try {
    if (typeof response?.text !== 'function') {
      return { ok: false, reason: 'stream_error', aborted: false };
    }
    const textPromise = Promise.resolve(response.text());
    if (abortTextPromise) {
      textPromise.then(noop, noop);
    }
    const raced = abortTextPromise
      ? await Promise.race([textPromise, abortTextPromise])
      : await textPromise;
    if (raced === ABORTED_READ || signal?.aborted) {
      return { ok: false, reason: 'aborted', aborted: true };
    }
    if (typeof raced !== 'string') {
      return { ok: false, reason: 'stream_error', aborted: false };
    }
    text = raced;
  } catch {
    const aborted = Boolean(signal?.aborted);
    return {
      ok: false,
      reason: aborted ? 'aborted' : 'stream_error',
      aborted,
    };
  } finally {
    if (signal && onAbortText) {
      signal.removeEventListener('abort', onAbortText);
    }
  }

  if (new TextEncoder().encode(text).byteLength > maxBytes) {
    return { ok: false, reason: 'too_large', aborted: false };
  }

  try {
    return {
      ok: true,
      value: JSON.parse(text) as unknown,
    };
  } catch {
    return { ok: false, reason: 'invalid_json', aborted: false };
  }
}
