/**
 * Shared bounded HTTP response body readers with Content-Length pre-check,
 * incremental ReadableStream UTF-8 byte caps, AbortSignal racing, and
 * prototype-pollution-safe response inspection (DOS/Rate#4967).
 */

const UNSAFE_OBJECT_KEYS: ReadonlySet<string> = new Set([
  '__proto__',
  'constructor',
  'prototype',
  'tostring',
  'tolocalestring',
  'valueof',
  'hasownproperty',
  'isprototypeof',
  'propertyisenumerable',
  ...Object.getOwnPropertyNames(Object.prototype).map(key => key.toLowerCase()),
]);

export class BoundedBodyLimitError extends Error {
  readonly maxBytes: number;

  constructor(maxBytes: number) {
    super(`HTTP response body exceeded maximum allowed size (${maxBytes} bytes).`);
    this.name = 'BoundedBodyLimitError';
    this.maxBytes = maxBytes;
  }
}

export class BoundedBodyUnavailableError extends Error {
  constructor(message = 'HTTP response has no readable body.') {
    super(message);
    this.name = 'BoundedBodyUnavailableError';
  }
}

export class BoundedBodyTypeError extends TypeError {
  constructor(message = 'HTTP response text() must return a string.') {
    super(message);
    this.name = 'BoundedBodyTypeError';
  }
}

export interface ReadBoundedBodyOptions {
  readonly maxBytes: number;
  readonly signal?: AbortSignal;
  readonly truncateOnLimit?: boolean;
}

export interface ReadBoundedJsonOptions {
  readonly maxBytes: number;
  readonly signal?: AbortSignal;
}

function isUnsafeObjectKey(key: unknown): boolean {
  if (typeof key !== 'string') return true;
  return UNSAFE_OBJECT_KEYS.has(key.toLowerCase());
}

function isSafeArray(value: unknown): value is unknown[] {
  try {
    return Array.isArray(value);
  } catch {
    return false;
  }
}

function isSafePromise(value: unknown): value is Promise<unknown> {
  try {
    return value instanceof Promise;
  } catch {
    return false;
  }
}

export function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || isSafeArray(value)) {
    return false;
  }
  try {
    const proto = Object.getPrototypeOf(value);
    return proto === Object.prototype || proto === null;
  } catch {
    return false;
  }
}

function readProtoChainProp(
  obj: unknown,
  propName: string
): { readonly found: boolean; readonly value: unknown; readonly threw: boolean } {
  if (typeof obj !== 'object' || obj === null || isSafeArray(obj) || isUnsafeObjectKey(propName)) {
    return { found: false, value: undefined, threw: false };
  }
  try {
    let cur: object | null = obj;
    while (cur && cur !== Object.prototype) {
      if (Object.prototype.hasOwnProperty.call(cur, propName)) {
        const desc = Object.getOwnPropertyDescriptor(cur, propName);
        if (!desc) {
          return { found: false, value: undefined, threw: false };
        }
        if ('get' in desc && typeof desc.get === 'function') {
          return { found: true, value: desc.get.call(obj), threw: false };
        }
        if ('value' in desc) {
          return { found: true, value: desc.value, threw: false };
        }
        return { found: false, value: undefined, threw: false };
      }
      cur = Object.getPrototypeOf(cur) as object | null;
    }
    return { found: false, value: undefined, threw: false };
  } catch {
    return { found: true, value: undefined, threw: true };
  }
}

function resolveObjectMethod<T extends (...args: never[]) => unknown>(
  obj: unknown,
  methodName: string
): T | null {
  if (
    typeof obj !== 'object' ||
    obj === null ||
    isSafeArray(obj) ||
    isUnsafeObjectKey(methodName)
  ) {
    return null;
  }
  try {
    let cur: object | null = obj;
    while (cur && cur !== Object.prototype) {
      if (Object.prototype.hasOwnProperty.call(cur, methodName)) {
        const desc = Object.getOwnPropertyDescriptor(cur, methodName);
        if (desc && 'value' in desc && typeof desc.value === 'function') {
          return (desc.value as (...args: unknown[]) => unknown).bind(obj) as unknown as T;
        }
        return null;
      }
      cur = Object.getPrototypeOf(cur) as object | null;
    }
    return null;
  } catch {
    return null;
  }
}

function awaitPromiseLike(value: unknown): Promise<unknown> {
  if (isSafePromise(value)) {
    return value;
  }
  const thenFn = resolveObjectMethod<
    (onFulfilled: (v: unknown) => void, onRejected: (err: unknown) => void) => unknown
  >(value, 'then');
  if (!thenFn) {
    return Promise.resolve(value);
  }
  return new Promise<unknown>((resolve, reject) => {
    try {
      thenFn(resolve, reject);
    } catch (err) {
      reject(err);
    }
  });
}

function createAbortError(signal?: AbortSignal): Error {
  if (signal && signal.reason instanceof Error) {
    return signal.reason;
  }
  return new DOMException('The operation was aborted.', 'AbortError');
}

export function isAbortError(err: unknown): boolean {
  if (typeof err !== 'object' || err === null) return false;
  const nameProp = readProtoChainProp(err, 'name');
  if (nameProp.threw || !nameProp.found) return false;
  return nameProp.value === 'AbortError' || nameProp.value === 'TimeoutError';
}

function cancelBoundedResponseBodyStream(response: unknown): void {
  try {
    const bodyProp = readProtoChainProp(response, 'body');
    if (bodyProp.threw || !bodyProp.found) return;
    const body = bodyProp.value;
    if (typeof body !== 'object' || body === null) return;
    const cancelFn = resolveObjectMethod<() => unknown>(body, 'cancel');
    if (!cancelFn) return;
    const result = cancelFn();
    if (isSafePromise(result)) {
      void result.catch(() => {});
      return;
    }
    if (typeof result === 'object' && result !== null) {
      const thenFn = resolveObjectMethod<
        (onFulfilled: () => void, onRejected: () => void) => unknown
      >(result, 'then');
      if (thenFn) {
        thenFn(
          () => {},
          () => {}
        );
      }
    }
  } catch {
    // Ignore stream cleanup failures on unread or malformed responses.
  }
}

export function releaseBoundedResponseBody(response: unknown): void {
  try {
    const bodyUsedProp = readProtoChainProp(response, 'bodyUsed');
    if (!bodyUsedProp.threw && bodyUsedProp.found && bodyUsedProp.value === true) return;
    cancelBoundedResponseBodyStream(response);
  } catch {
    // Ignore stream cleanup failures on unread or malformed responses.
  }
}

function readDeclaredContentLength(response: unknown): number | null {
  const headersProp = readProtoChainProp(response, 'headers');
  if (headersProp.threw || !headersProp.found) return null;
  const headers = headersProp.value;
  if (typeof headers !== 'object' || headers === null) return null;

  let raw: unknown = null;
  const getFn = resolveObjectMethod<(name: string) => unknown>(headers, 'get');
  if (getFn) {
    try {
      raw = getFn('content-length');
    } catch {
      return null;
    }
  } else if (isPlainRecord(headers)) {
    try {
      for (const key of Object.keys(headers)) {
        if (key.toLowerCase() === 'content-length') {
          raw = headers[key];
          break;
        }
      }
    } catch {
      return null;
    }
  }

  if (typeof raw !== 'string') return null;
  if (!/^\s*\d+\s*$/.test(raw)) return null;
  const parsed = Number(raw.trim());
  if (Number.isNaN(parsed) || parsed < 0) return null;
  return parsed;
}

function toUint8ArrayChunk(rawChunk: unknown): Uint8Array {
  if (rawChunk instanceof Uint8Array) {
    return rawChunk;
  }
  if (ArrayBuffer.isView(rawChunk)) {
    return new Uint8Array(rawChunk.buffer, rawChunk.byteOffset, rawChunk.byteLength);
  }
  if (rawChunk instanceof ArrayBuffer) {
    return new Uint8Array(rawChunk);
  }
  if (typeof rawChunk === 'string') {
    return new TextEncoder().encode(rawChunk);
  }
  return new Uint8Array(0);
}

function resolveBodyGetReader(response: unknown): (() => unknown) | null {
  const bodyProp = readProtoChainProp(response, 'body');
  if (bodyProp.threw || !bodyProp.found) return null;
  const body = bodyProp.value;
  if (typeof body !== 'object' || body === null) return null;
  return resolveObjectMethod<() => unknown>(body, 'getReader');
}

function parseMaxBytes(
  response: unknown,
  options: ReadBoundedBodyOptions | ReadBoundedJsonOptions
): number {
  const rawMax = options?.maxBytes;
  if (typeof rawMax !== 'number' || !Number.isFinite(rawMax) || rawMax < 0) {
    releaseBoundedResponseBody(response);
    throw new RangeError('maxBytes must be a non-negative finite number.');
  }
  return Math.floor(rawMax);
}

/**
 * Reads an HTTP response body as UTF-8 text while enforcing a strict byte cap
 * and honouring an active AbortSignal through body consumption.
 * Pre-checks Content-Length, streams via ReadableStreamDefaultReader when
 * available, cancels/releases the stream immediately on overflow or abort,
 * and falls back safely to response.text() on minimal mock responses.
 */
export async function readBoundedResponseText(
  response: unknown,
  options: ReadBoundedBodyOptions
): Promise<string> {
  const byteLimit = parseMaxBytes(response, options);
  const signal = options.signal;
  const truncateOnLimit = options.truncateOnLimit === true;

  if (signal?.aborted) {
    releaseBoundedResponseBody(response);
    throw createAbortError(signal);
  }

  if (!truncateOnLimit) {
    const declaredBytes = readDeclaredContentLength(response);
    if (declaredBytes !== null && declaredBytes > byteLimit) {
      releaseBoundedResponseBody(response);
      throw new BoundedBodyLimitError(byteLimit);
    }
  }

  const getReaderFn = resolveBodyGetReader(response);
  if (getReaderFn) {
    let reader: unknown;
    try {
      reader = getReaderFn();
    } catch (err) {
      releaseBoundedResponseBody(response);
      throw err;
    }

    const readFn = resolveObjectMethod<() => unknown>(reader, 'read');
    const cancelFn = resolveObjectMethod<(reason?: unknown) => unknown>(reader, 'cancel');
    const releaseLockFn = resolveObjectMethod<() => unknown>(reader, 'releaseLock');
    if (!readFn) {
      if (cancelFn) {
        try {
          void awaitPromiseLike(cancelFn()).catch(() => {});
        } catch {
          // Ignore sync cancel failures on malformed readers.
        }
      }
      if (releaseLockFn) {
        try {
          releaseLockFn();
        } catch {
          // Ignore lock release failures on malformed readers.
        }
      }
      releaseBoundedResponseBody(response);
      throw new BoundedBodyUnavailableError('HTTP response stream reader is missing read().');
    }

    let cancelPromise: Promise<void> | null = null;
    let usedReaderCancel = false;
    const cancelReaderOnce = (reason?: unknown): Promise<void> => {
      if (cancelPromise !== null) return cancelPromise;
      if (!cancelFn) {
        cancelPromise = Promise.resolve();
        return cancelPromise;
      }
      try {
        const cancelResult = cancelFn(reason);
        usedReaderCancel = true;
        cancelPromise = awaitPromiseLike(cancelResult).then(
          () => undefined,
          () => undefined
        );
      } catch {
        cancelPromise = Promise.resolve();
      }
      return cancelPromise;
    };

    let onAbort: (() => void) | null = null;
    const abortPromise = signal
      ? new Promise<never>((_, reject) => {
          onAbort = () => {
            const err = createAbortError(signal);
            reject(err);
            void cancelReaderOnce(err);
          };
          if (signal.aborted) {
            onAbort();
          } else {
            signal.addEventListener('abort', onAbort, { once: true });
          }
        })
      : null;
    void abortPromise?.catch(() => {});

    const chunks: Uint8Array[] = [];
    let totalBytes = 0;
    let exceededLimit = false;
    let truncated = false;
    let malformedStep = false;
    let caughtError = false;

    try {
      while (true) {
        const readPromise = awaitPromiseLike(readFn());
        void readPromise.catch(() => {});
        const step = abortPromise
          ? await Promise.race([readPromise, abortPromise])
          : await readPromise;
        if (signal?.aborted) {
          throw createAbortError(signal);
        }
        if (typeof step !== 'object' || step === null || isSafeArray(step)) {
          malformedStep = true;
          const malformedErr = new BoundedBodyUnavailableError(
            'HTTP response stream reader returned a malformed step.'
          );
          void cancelReaderOnce(malformedErr);
          throw malformedErr;
        }
        const doneProp = readProtoChainProp(step, 'done');
        if (!doneProp.threw && doneProp.found && doneProp.value === true) {
          break;
        }
        const valueProp = readProtoChainProp(step, 'value');
        const chunk = toUint8ArrayChunk(
          !valueProp.threw && valueProp.found ? valueProp.value : undefined
        );
        if (chunk.byteLength === 0) continue;
        if (totalBytes + chunk.byteLength > byteLimit) {
          if (truncateOnLimit) {
            const remaining = byteLimit - totalBytes;
            if (remaining > 0) {
              chunks.push(chunk.subarray(0, remaining));
              totalBytes += remaining;
            }
            truncated = true;
            break;
          }
          exceededLimit = true;
          break;
        }
        chunks.push(chunk);
        totalBytes += chunk.byteLength;
      }

      if (exceededLimit) {
        const limitErr = new BoundedBodyLimitError(byteLimit);
        void cancelReaderOnce(limitErr);
        throw limitErr;
      }
      if (truncated) {
        void cancelReaderOnce();
      }
    } catch (err) {
      caughtError = true;
      void cancelReaderOnce(err);
      if (signal?.aborted && !isAbortError(err)) {
        throw createAbortError(signal);
      }
      throw err;
    } finally {
      if (signal && onAbort) {
        signal.removeEventListener('abort', onAbort);
      }
      if (releaseLockFn) {
        try {
          releaseLockFn();
        } catch {
          // Ignore if reader lock was already released.
        }
      }
      if ((exceededLimit || truncated || malformedStep || caughtError) && !usedReaderCancel) {
        cancelBoundedResponseBodyStream(response);
      }
    }

    if (totalBytes === 0) return '';
    if (chunks.length === 1) {
      return new TextDecoder('utf-8', { fatal: false }).decode(chunks[0]);
    }
    const combined = new Uint8Array(totalBytes);
    let offset = 0;
    for (const chunk of chunks) {
      combined.set(chunk, offset);
      offset += chunk.byteLength;
    }
    return new TextDecoder('utf-8', { fatal: false }).decode(combined);
  }

  let bodyReleased = false;
  const releaseOnce = (): void => {
    if (bodyReleased) return;
    bodyReleased = true;
    releaseBoundedResponseBody(response);
  };

  const textFn = resolveObjectMethod<() => unknown>(response, 'text');
  if (!textFn) {
    releaseOnce();
    throw new BoundedBodyUnavailableError('HTTP response is missing a text() method.');
  }

  let onAbort: (() => void) | null = null;
  const abortPromise = signal
    ? new Promise<never>((_, reject) => {
        onAbort = () => {
          reject(createAbortError(signal));
          releaseOnce();
        };
        if (signal.aborted) {
          onAbort();
        } else {
          signal.addEventListener('abort', onAbort, { once: true });
        }
      })
    : null;
  void abortPromise?.catch(() => {});

  try {
    const textPromise = awaitPromiseLike(textFn());
    void textPromise.catch(() => {});
    const rawText = abortPromise
      ? await Promise.race([textPromise, abortPromise])
      : await textPromise;
    if (signal?.aborted) {
      throw createAbortError(signal);
    }
    if (typeof rawText !== 'string') {
      throw new BoundedBodyTypeError('HTTP response text() must return a string.');
    }
    const byteLength = Buffer.byteLength(rawText, 'utf8');
    if (byteLength > byteLimit) {
      if (truncateOnLimit) {
        const prefix = rawText.length > byteLimit ? rawText.slice(0, byteLimit) : rawText;
        const encoded = new TextEncoder().encode(prefix);
        return new TextDecoder('utf-8', { fatal: false }).decode(encoded.subarray(0, byteLimit));
      }
      throw new BoundedBodyLimitError(byteLimit);
    }
    return rawText;
  } catch (err) {
    if (signal?.aborted && !isAbortError(err)) {
      throw createAbortError(signal);
    }
    throw err;
  } finally {
    if (signal && onAbort) {
      signal.removeEventListener('abort', onAbort);
    }
    releaseOnce();
  }
}

/**
 * Reads and parses a JSON response body while enforcing a strict UTF-8 byte cap
 * and honouring an active AbortSignal through body consumption.
 * Falls back safely to response.json() on minimal mock responses without .body/.text().
 */
export async function readBoundedJsonValue(
  response: unknown,
  options: ReadBoundedJsonOptions
): Promise<unknown> {
  const byteLimit = parseMaxBytes(response, options);
  const signal = options.signal;

  if (signal?.aborted) {
    releaseBoundedResponseBody(response);
    throw createAbortError(signal);
  }

  const declaredBytes = readDeclaredContentLength(response);
  if (declaredBytes !== null && declaredBytes > byteLimit) {
    releaseBoundedResponseBody(response);
    throw new BoundedBodyLimitError(byteLimit);
  }

  const hasStreamReader = resolveBodyGetReader(response) !== null;
  const hasTextMethod = resolveObjectMethod<() => unknown>(response, 'text') !== null;
  if (hasStreamReader || hasTextMethod) {
    const rawText = await readBoundedResponseText(response, { maxBytes: byteLimit, signal });
    return JSON.parse(rawText) as unknown;
  }

  let bodyReleased = false;
  const releaseOnce = (): void => {
    if (bodyReleased) return;
    bodyReleased = true;
    releaseBoundedResponseBody(response);
  };

  const jsonFn = resolveObjectMethod<() => unknown>(response, 'json');
  if (!jsonFn) {
    releaseOnce();
    throw new BoundedBodyUnavailableError('HTTP response has no readable JSON body.');
  }

  let onAbort: (() => void) | null = null;
  const abortPromise = signal
    ? new Promise<never>((_, reject) => {
        onAbort = () => {
          reject(createAbortError(signal));
          releaseOnce();
        };
        if (signal.aborted) {
          onAbort();
        } else {
          signal.addEventListener('abort', onAbort, { once: true });
        }
      })
    : null;
  void abortPromise?.catch(() => {});

  try {
    const jsonPromise = awaitPromiseLike(jsonFn());
    void jsonPromise.catch(() => {});
    const parsed = abortPromise
      ? await Promise.race([jsonPromise, abortPromise])
      : await jsonPromise;
    if (signal?.aborted) {
      throw createAbortError(signal);
    }
    let serialized: string | undefined;
    try {
      serialized = JSON.stringify(parsed);
    } catch {
      throw new SyntaxError('HTTP response JSON payload could not be serialized.');
    }
    if (typeof serialized !== 'string') {
      throw new SyntaxError('HTTP response JSON payload could not be serialized.');
    }
    if (Buffer.byteLength(serialized, 'utf8') > byteLimit) {
      throw new BoundedBodyLimitError(byteLimit);
    }
    return parsed;
  } catch (err) {
    if (signal?.aborted && !isAbortError(err)) {
      throw createAbortError(signal);
    }
    throw err;
  } finally {
    if (signal && onAbort) {
      signal.removeEventListener('abort', onAbort);
    }
    releaseOnce();
  }
}
