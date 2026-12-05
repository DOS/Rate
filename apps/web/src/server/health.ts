import { getRateClient } from '@/lib/rate-api';
import { createLogger } from '@/lib/logger';

const log = createLogger('health');

/** A probe that takes longer than this counts as a failure. */
export const DATABASE_CHECK_TIMEOUT_MS = 3_000;
const MAX_DATABASE_CHECK_TIMEOUT_MS = 60_000;
/**
 * /api/health is public: one probe result is reused for this long per
 * instance, so the endpoint cannot be used to load the database.
 */
export const DATABASE_CHECK_TTL_MS = 15_000;

export type CheckStatus = 'ok' | 'error';

export interface HealthCheckDeps {
  getClient?: () => unknown;
  timeoutMs?: number;
}

interface NormalizedHealthCheckDeps {
  getClient: (() => unknown) | null;
  timeoutMs: number;
}

let cached: { status: CheckStatus; at: number } | null = null;
let inFlight: Promise<CheckStatus> | null = null;
let probeGeneration = 0;

/**
 * Checks whether a value is a plain object literal or null-prototype record,
 * blocking arrays, primitives, and prototype-chain surprises.
 */
export function isPlainRecord(
  value: unknown
): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return false;
  }
  try {
    const proto = Object.getPrototypeOf(value);
    return proto === Object.prototype || proto === null;
  } catch {
    return false;
  }
}

/**
 * Reads an own property safely without consulting Object.prototype and without
 * propagating throwing getters.
 */
export function ownProp(obj: unknown, key: string): unknown {
  if (!obj || (typeof obj !== 'object' && typeof obj !== 'function')) {
    return undefined;
  }
  try {
    return Object.prototype.hasOwnProperty.call(obj, key)
      ? (obj as Record<string, unknown>)[key]
      : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Resolves a data-descriptor method along an object's prototype chain while
 * stopping before Object.prototype so polluted prototype methods are ignored.
 */
export function resolveObjectMethod(
  obj: unknown,
  methodName: string
): ((...args: unknown[]) => unknown) | null {
  if (!obj || typeof obj !== 'object') {
    return null;
  }
  try {
    let cur: object | null = obj;
    while (cur && cur !== Object.prototype) {
      if (Object.prototype.hasOwnProperty.call(cur, methodName)) {
        const desc = Object.getOwnPropertyDescriptor(cur, methodName);
        if (desc && 'value' in desc && typeof desc.value === 'function') {
          return (desc.value as (...args: unknown[]) => unknown).bind(obj);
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

/**
 * Extracts an error message safely without reading polluted Object.prototype
 * properties or crashing on throwing getters.
 */
export function extractSafeErrorMessage(err: unknown): string {
  if (typeof err === 'string') {
    return err;
  }
  if (err instanceof Error) {
    try {
      const ownMessage = ownProp(err, 'message');
      if (typeof ownMessage === 'string' && ownMessage.length > 0) {
        return ownMessage;
      }
      const msg = err.message;
      if (typeof msg === 'string' && msg.length > 0) {
        return msg;
      }
      const name = err.name;
      return typeof name === 'string' && name.length > 0 ? name : 'Error';
    } catch {
      return 'Unreadable error';
    }
  }
  if (err && typeof err === 'object') {
    const ownMessage = ownProp(err, 'message');
    if (typeof ownMessage === 'string' && ownMessage.length > 0) {
      return ownMessage;
    }
    const ownCode = ownProp(err, 'code');
    if (typeof ownCode === 'string' && ownCode.length > 0) {
      return `error code ${ownCode}`;
    }
    return 'Database error object';
  }
  try {
    return String(err);
  } catch {
    return 'Unknown error';
  }
}

function normalizeDeps(deps?: HealthCheckDeps): NormalizedHealthCheckDeps {
  const safeDeps = isPlainRecord(deps) ? deps : null;
  const rawGetClient = safeDeps ? ownProp(safeDeps, 'getClient') : undefined;
  const rawTimeoutMs = safeDeps ? ownProp(safeDeps, 'timeoutMs') : undefined;
  const timeoutMs =
    typeof rawTimeoutMs === 'number' &&
    Number.isFinite(rawTimeoutMs) &&
    rawTimeoutMs > 0
      ? Math.min(MAX_DATABASE_CHECK_TIMEOUT_MS, Math.max(1, rawTimeoutMs))
      : DATABASE_CHECK_TIMEOUT_MS;
  return {
    getClient:
      typeof rawGetClient === 'function'
        ? (rawGetClient as () => unknown)
        : null,
    timeoutMs,
  };
}

async function probeDatabase(
  deps: NormalizedHealthCheckDeps
): Promise<CheckStatus> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), deps.timeoutMs);
  if (timer && typeof (timer as { unref?: unknown }).unref === 'function') {
    (timer as { unref: () => void }).unref();
  }
  try {
    // The pages' own client and key: a disabled or rotated key fails here
    // exactly as it fails for every uncached page (DOS/Rate#814).
    const client = deps.getClient ? deps.getClient() : getRateClient();
    const fromFn = resolveObjectMethod(client, 'from');
    if (!fromFn) {
      log.error('database check failed', {
        message: 'invalid database client: missing from method',
        timedOut: controller.signal.aborted,
      });
      return 'error';
    }
    const fromResult = fromFn('categories');
    const selectFn = resolveObjectMethod(fromResult, 'select');
    if (!selectFn) {
      log.error('database check failed', {
        message: 'invalid query builder: missing select method',
        timedOut: controller.signal.aborted,
      });
      return 'error';
    }
    const selectResult = selectFn('id');
    const limitFn = resolveObjectMethod(selectResult, 'limit');
    if (!limitFn) {
      log.error('database check failed', {
        message: 'invalid query builder: missing limit method',
        timedOut: controller.signal.aborted,
      });
      return 'error';
    }
    const limitResult = limitFn(1);
    const abortSignalFn = resolveObjectMethod(limitResult, 'abortSignal');
    if (!abortSignalFn) {
      log.error('database check failed', {
        message: 'invalid query builder: missing abortSignal method',
        timedOut: controller.signal.aborted,
      });
      return 'error';
    }
    const result = await (abortSignalFn(
      controller.signal
    ) as PromiseLike<unknown>);
    if (!result || typeof result !== 'object') {
      log.error('database check failed', {
        message: 'database probe returned malformed result',
        timedOut: controller.signal.aborted,
      });
      return 'error';
    }
    const error = ownProp(result, 'error');
    if (error) {
      // postgrest-js retries a network error until the abort, so keep the
      // cause next to the timeout flag.
      log.error('database check failed', {
        message: extractSafeErrorMessage(error),
        timedOut: controller.signal.aborted,
      });
      return 'error';
    }
    return 'ok';
  } catch (err) {
    log.error('database check failed', {
      message: extractSafeErrorMessage(err),
      timedOut: controller.signal.aborted,
    });
    return 'error';
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Whether the app can read the database with its own client. Concurrent
 * callers share one probe, and a result is reused for DATABASE_CHECK_TTL_MS.
 */
export async function checkDatabase(
  now = Date.now(),
  deps?: HealthCheckDeps
): Promise<CheckStatus> {
  const safeNow =
    typeof now === 'number' && Number.isFinite(now) && now > 0
      ? now
      : Date.now();
  if (
    cached &&
    safeNow >= cached.at &&
    safeNow - cached.at < DATABASE_CHECK_TTL_MS
  ) {
    return cached.status;
  }
  if (!inFlight) {
    const generation = probeGeneration;
    const resolvedDeps = normalizeDeps(deps);
    inFlight = probeDatabase(resolvedDeps)
      .catch((): CheckStatus => 'error')
      .then((status) => {
        if (generation === probeGeneration) {
          cached = { status, at: safeNow };
        }
        return status;
      })
      .finally(() => {
        if (generation === probeGeneration) {
          inFlight = null;
        }
      });
  }
  return inFlight;
}

/** Tests only: forget the cached probe result. */
export function resetHealthCacheForTests(): void {
  cached = null;
  inFlight = null;
  probeGeneration += 1;
}
