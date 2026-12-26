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

export interface BoundedTimeoutSignal {
  signal: AbortSignal | undefined;
  cleanup: () => void;
}

const ABORTED = Symbol('readBoundedJsonResponse.aborted');
const MAX_TIMEOUT_MS = 2_147_483_647;
const MAX_FALLBACK_JSON_DEPTH = 64;

function measureFallbackJsonBytes(
  value: unknown,
  maxBytes: number,
  state: { bytes: number },
  seen: WeakSet<object>,
  depth: number
): boolean {
  if (depth > MAX_FALLBACK_JSON_DEPTH || state.bytes > maxBytes) {
    return false;
  }
  if (value === null || value === undefined) {
    state.bytes += 4;
    return state.bytes <= maxBytes;
  }
  const kind = typeof value;
  if (kind === 'boolean') {
    state.bytes += value ? 4 : 5;
    return state.bytes <= maxBytes;
  }
  if (kind === 'number') {
    state.bytes += Number.isFinite(value) ? String(value).length : 4;
    return state.bytes <= maxBytes;
  }
  if (kind === 'string') {
    const str = value as string;
    if (str.length + 2 > maxBytes - state.bytes) {
      state.bytes = maxBytes + 1;
      return false;
    }
    try {
      state.bytes += new TextEncoder().encode(JSON.stringify(str)).byteLength;
    } catch {
      state.bytes += new TextEncoder().encode(str).byteLength + 2;
    }
    return state.bytes <= maxBytes;
  }
  if (kind !== 'object') {
    return false;
  }
  const obj = value as object;
  let isArr = false;
  try {
    isArr = Array.isArray(obj);
  } catch {
    if (depth === 0) return false;
    state.bytes += 4;
    return state.bytes <= maxBytes;
  }
  if (seen.has(obj)) return false;
  seen.add(obj);
  try {
    state.bytes += 2;
    if (state.bytes > maxBytes) return false;
    if (isArr) {
      const arr = obj as readonly unknown[];
      let len = 0;
      try {
        len =
          Number.isSafeInteger(arr.length) && arr.length >= 0 ? arr.length : 0;
      } catch {
        if (depth === 0) return false;
        state.bytes += 4;
        return state.bytes <= maxBytes;
      }
      if (len > maxBytes) return false;
      for (let i = 0; i < len; i += 1) {
        if (i > 0) {
          state.bytes += 1;
          if (state.bytes > maxBytes) return false;
        }
        let item: unknown;
        try {
          item = arr[i];
        } catch {
          item = null;
        }
        if (!measureFallbackJsonBytes(item, maxBytes, state, seen, depth + 1)) {
          return false;
        }
      }
      return true;
    }
    let keys: string[];
    try {
      keys = Object.keys(obj);
    } catch {
      if (depth === 0) return false;
      state.bytes += 4;
      return state.bytes <= maxBytes;
    }
    if (keys.length > maxBytes) return false;
    const rec = obj as Record<string, unknown>;
    for (let i = 0; i < keys.length; i += 1) {
      const key = keys[i]!;
      if (i > 0) {
        state.bytes += 1;
        if (state.bytes > maxBytes) return false;
      }
      if (!measureFallbackJsonBytes(key, maxBytes, state, seen, depth + 1)) {
        return false;
      }
      state.bytes += 1;
      if (state.bytes > maxBytes) return false;
      let propVal: unknown;
      try {
        propVal = rec[key];
      } catch {
        propVal = null;
      }
      if (
        !measureFallbackJsonBytes(propVal, maxBytes, state, seen, depth + 1)
      ) {
        return false;
      }
    }
    return true;
  } finally {
    seen.delete(obj);
  }
}

function isValidAbortSignal(candidate: unknown): candidate is AbortSignal {
  try {
    return (
      candidate !== null &&
      typeof candidate === 'object' &&
      typeof (candidate as AbortSignal).aborted === 'boolean' &&
      typeof (candidate as AbortSignal).addEventListener === 'function' &&
      typeof (candidate as AbortSignal).removeEventListener === 'function'
    );
  } catch {
    return false;
  }
}

/**
 * Creates a request timeout `AbortSignal` using `AbortSignal.timeout` when
 * available and valid, falling back to `AbortController` + `setTimeout`.
 * Always invoke `cleanup()` in a `finally` block so fallback timers are cleared.
 */
export function createBoundedTimeoutSignal(
  timeoutMs: number
): BoundedTimeoutSignal {
  if (
    typeof timeoutMs !== 'number' ||
    !Number.isSafeInteger(timeoutMs) ||
    Object.is(timeoutMs, -0) ||
    timeoutMs <= 0 ||
    timeoutMs > MAX_TIMEOUT_MS
  ) {
    return { signal: undefined, cleanup: () => {} };
  }
  try {
    if (
      typeof AbortSignal !== 'undefined' &&
      typeof AbortSignal.timeout === 'function'
    ) {
      const signal = AbortSignal.timeout(timeoutMs);
      if (isValidAbortSignal(signal)) {
        return { signal, cleanup: () => {} };
      }
    }
  } catch {
    // Fall back to AbortController + setTimeout below.
  }
  if (typeof AbortController !== 'undefined') {
    try {
      const controller = new AbortController();
      const signal = controller.signal;
      if (
        !isValidAbortSignal(signal) ||
        typeof controller.abort !== 'function'
      ) {
        return { signal: undefined, cleanup: () => {} };
      }
      let cleanedUp = false;
      const timer = setTimeout(() => {
        if (cleanedUp) return;
        try {
          controller.abort();
        } catch {
          // Ignore abort errors on closed controllers.
        }
      }, timeoutMs);
      return {
        signal,
        cleanup: () => {
          if (cleanedUp) return;
          cleanedUp = true;
          try {
            clearTimeout(timer);
          } catch {
            // Ignore timer cleanup errors.
          }
        },
      };
    } catch {
      return { signal: undefined, cleanup: () => {} };
    }
  }
  return { signal: undefined, cleanup: () => {} };
}

function extractAbortSignal(
  options: ReadBoundedJsonOptions | undefined
): AbortSignal | undefined {
  try {
    const candidate = options?.signal;
    if (isValidAbortSignal(candidate)) {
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
): boolean {
  if (!reader) return false;
  try {
    if (typeof reader.cancel !== 'function') {
      return false;
    }
    const cancelResult = reader.cancel();
    try {
      void Promise.resolve(cancelResult).catch(() => {});
    } catch {
      // Ignore thenable coercion errors after cancel() succeeded synchronously.
    }
    return true;
  } catch {
    // Ignore synchronous reader.cancel() errors so caller falls back to releaseResponseBody.
    return false;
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
          if (
            step === ABORTED ||
            isSignalAborted(signal) ||
            !step ||
            typeof step !== 'object' ||
            Array.isArray(step)
          ) {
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
        let readerCancelled = false;
        if (shouldCancelReader) {
          readerCancelled = cancelReaderNonBlocking(reader);
        }
        releaseReaderLock(reader);
        if (shouldReleaseBody && !readerCancelled) {
          releaseResponseBody(res);
        }
      }

      if (isSignalAborted(signal)) {
        releaseResponseBody(res);
        return null;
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
        if (
          text === ABORTED ||
          isSignalAborted(signal) ||
          typeof text !== 'string' ||
          !text.trim()
        ) {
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
        if (parsed === ABORTED || isSignalAborted(signal)) {
          releaseResponseBody(res);
          return null;
        }
        let withinLimit = false;
        try {
          const serialized = JSON.stringify(parsed);
          withinLimit =
            typeof serialized === 'string' &&
            serialized.length <= maxBytes &&
            new TextEncoder().encode(serialized).byteLength <= maxBytes;
        } catch {
          withinLimit = measureFallbackJsonBytes(
            parsed,
            maxBytes,
            { bytes: 0 },
            new WeakSet(),
            0
          );
        }
        if (!withinLimit) {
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
