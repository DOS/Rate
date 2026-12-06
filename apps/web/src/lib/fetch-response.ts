function safeIsArray(value: unknown): value is readonly unknown[] {
  try {
    return Array.isArray(value);
  } catch {
    return false;
  }
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== 'object' || safeIsArray(value)) {
    return false;
  }
  let proto: unknown;
  try {
    proto = Object.getPrototypeOf(value);
  } catch {
    return false;
  }
  return proto === Object.prototype || proto === null;
}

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
