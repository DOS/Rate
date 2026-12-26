/**
 * Shared bounded JSON response reader for MV3 extension contexts
 * (service worker, observation client, and sidepanel).
 *
 * All reader cancellations are non-blocking so never-settling stream cancel
 * promises cannot deadlock callers, reader locks are always released in
 * `finally`, and optional `AbortSignal` racing bounds post-header body reads.
 */

export interface ReadBoundedJsonOptions {
  signal?: AbortSignal;
}

const ABORTED = Symbol('readBoundedJsonResponse.aborted');

function extractAbortSignal(
  options: ReadBoundedJsonOptions | undefined
): AbortSignal | undefined {
  try {
    const candidate = options?.signal;
    if (
      candidate &&
      typeof candidate === 'object' &&
      typeof candidate.aborted === 'boolean' &&
      typeof candidate.addEventListener === 'function' &&
      typeof candidate.removeEventListener === 'function'
    ) {
      return candidate;
    }
  } catch {
    // Ignore poisoned options or signal getters.
  }
  return undefined;
}

function isSignalAborted(signal: AbortSignal | undefined): boolean {
  if (!signal) return false;
  try {
    return signal.aborted === true;
  } catch {
    return true;
  }
}

function cancelReaderNonBlocking(
  reader: { cancel?: () => unknown } | null | undefined
): void {
  try {
    if (reader && typeof reader.cancel === 'function') {
      void Promise.resolve(reader.cancel()).catch(() => {});
    }
  } catch {
    // Ignore reader cancel errors.
  }
}

function releaseReaderLock(
  reader: { releaseLock?: () => void } | null | undefined
): void {
  try {
    if (reader && typeof reader.releaseLock === 'function') {
      reader.releaseLock();
    }
  } catch {
    // Ignore lock release errors.
  }
}

function raceWithAbort<T>(
  opPromise: Promise<T>,
  abortPromise: Promise<typeof ABORTED> | null
): Promise<T | typeof ABORTED> {
  if (!abortPromise) {
    return opPromise;
  }
  // Attach a no-op rejection handler before Promise.race so if abort wins and
  // opPromise later rejects (for example after cancel/releaseLock), no
  // unhandled rejection is emitted.
  opPromise.catch(() => {});
  return Promise.race([opPromise, abortPromise]);
}

/** Cancels an unread Response stream so aborted/non-OK fetches do not leak sockets. */
export function releaseResponseBody(
  res: { body?: { cancel?: () => unknown } | null } | null | undefined
): void {
  try {
    const result = res?.body?.cancel?.();
    if (result && typeof (result as PromiseLike<unknown>).then === 'function') {
      void Promise.resolve(result).catch(() => {});
    }
  } catch {
    // Ignore stream cleanup failures on unread responses.
  }
}

/**
 * Reads and parses a JSON Response up to `maxBytes`, cancelling non-blockingly
 * and releasing the response body whenever the payload is malformed, oversized,
 * aborted, or unreadable.
 */
export async function readBoundedJsonResponse(
  res: Response,
  maxBytes: number,
  options?: ReadBoundedJsonOptions
): Promise<unknown> {
  if (!res || !Number.isSafeInteger(maxBytes) || maxBytes <= 0) {
    releaseResponseBody(res);
    return null;
  }

  const signal = extractAbortSignal(options);
  if (isSignalAborted(signal)) {
    releaseResponseBody(res);
    return null;
  }

  try {
    const rawContentLength = res.headers?.get?.('content-length');
    if (typeof rawContentLength === 'string') {
      const trimmedLen = rawContentLength.trim();
      if (/^\d+$/.test(trimmedLen)) {
        const declaredBytes = Number(trimmedLen);
        if (!Number.isSafeInteger(declaredBytes) || declaredBytes > maxBytes) {
          releaseResponseBody(res);
          return null;
        }
      }
    }
  } catch {
    // Ignore throwing headers getters; fall through to bounded body read.
  }

  let abortPromise: Promise<typeof ABORTED> | null = null;
  let cleanupAbort: () => void = () => {};
  if (signal) {
    abortPromise = new Promise<typeof ABORTED>((resolve) => {
      const onAbort = () => {
        resolve(ABORTED);
      };
      try {
        signal.addEventListener('abort', onAbort, { once: true });
        cleanupAbort = () => {
          cleanupAbort = () => {};
          try {
            signal.removeEventListener('abort', onAbort);
          } catch {
            // Ignore listener cleanup errors.
          }
        };
        if (isSignalAborted(signal)) {
          cleanupAbort();
          resolve(ABORTED);
        }
      } catch {
        resolve(ABORTED);
      }
    });
  }

  try {
    let reader: ReadableStreamDefaultReader<Uint8Array> | null = null;
    try {
      const body = res.body as
        | { getReader?: () => ReadableStreamDefaultReader<Uint8Array> }
        | null
        | undefined;
      if (body && typeof body.getReader === 'function') {
        reader = body.getReader();
      }
    } catch {
      releaseResponseBody(res);
      return null;
    }

    if (reader) {
      const chunks: Uint8Array[] = [];
      let totalBytes = 0;
      let shouldCancelReader = false;
      let shouldReleaseBody = false;
      try {
        while (true) {
          if (isSignalAborted(signal)) {
            shouldCancelReader = true;
            shouldReleaseBody = true;
            return null;
          }
          const step = await raceWithAbort(
            Promise.resolve(reader.read()),
            abortPromise
          );
          if (step === ABORTED || !step || typeof step !== 'object') {
            shouldCancelReader = true;
            shouldReleaseBody = true;
            return null;
          }
          if (step.done) break;
          const rawChunk: unknown = step.value;
          let bytes: Uint8Array;
          if (rawChunk instanceof Uint8Array) {
            bytes = rawChunk;
          } else if (ArrayBuffer.isView(rawChunk)) {
            bytes = new Uint8Array(
              rawChunk.buffer,
              rawChunk.byteOffset,
              rawChunk.byteLength
            );
          } else {
            shouldCancelReader = true;
            shouldReleaseBody = true;
            return null;
          }
          totalBytes += bytes.byteLength;
          if (totalBytes > maxBytes) {
            shouldCancelReader = true;
            shouldReleaseBody = true;
            return null;
          }
          if (bytes.byteLength > 0) {
            chunks.push(bytes);
          }
        }
      } catch {
        shouldCancelReader = true;
        shouldReleaseBody = true;
        return null;
      } finally {
        if (shouldCancelReader) {
          cancelReaderNonBlocking(reader);
        }
        releaseReaderLock(reader);
        if (shouldReleaseBody) {
          releaseResponseBody(res);
        }
      }

      try {
        const merged = new Uint8Array(totalBytes);
        let offset = 0;
        for (const chunk of chunks) {
          merged.set(chunk, offset);
          offset += chunk.byteLength;
        }
        const text = new TextDecoder('utf-8').decode(merged);
        if (!text.trim()) {
          releaseResponseBody(res);
          return null;
        }
        return JSON.parse(text) as unknown;
      } catch {
        releaseResponseBody(res);
        return null;
      }
    }

    try {
      if (typeof res.text === 'function') {
        const text = await raceWithAbort(
          Promise.resolve(res.text()),
          abortPromise
        );
        if (text === ABORTED || typeof text !== 'string' || !text.trim()) {
          releaseResponseBody(res);
          return null;
        }
        if (
          text.length > maxBytes ||
          new TextEncoder().encode(text).byteLength > maxBytes
        ) {
          releaseResponseBody(res);
          return null;
        }
        return JSON.parse(text) as unknown;
      }
      if (typeof res.json === 'function') {
        const parsed = await raceWithAbort(
          Promise.resolve(res.json()),
          abortPromise
        );
        if (parsed === ABORTED) {
          releaseResponseBody(res);
          return null;
        }
        return parsed;
      }
    } catch {
      releaseResponseBody(res);
      return null;
    }

    releaseResponseBody(res);
    return null;
  } finally {
    cleanupAbort();
  }
}
