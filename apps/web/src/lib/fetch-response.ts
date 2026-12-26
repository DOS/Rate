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
