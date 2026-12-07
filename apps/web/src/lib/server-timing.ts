/**
 * Per-request step timings for a `Server-Timing` header (DOS/Rate#1353), so a
 * slow API answer shows which database round trip took the time without
 * database access. Step names are fixed tokens chosen in code, never request
 * data, so the header carries no personal data. Outside
 * `collectServerTiming`, `timeStep` is a plain await.
 *
 * `rate-api` imports this and client modules reach `rate-api` through
 * `rate-domain`, so there is no `node:async_hooks` import here: the server
 * runtimes Next.js sets up expose `globalThis.AsyncLocalStorage`. Without it
 * (a browser bundle) timing is off and every step is a plain await.
 */
interface StepStore {
  getStore(): Map<string, number> | undefined;
  run<R>(store: Map<string, number>, callback: () => R): R;
}

let requestSteps: StepStore | null = null;
let requestStepsCtor: unknown = null;

const STEP_NAME = /^[a-z][a-z0-9-]{0,31}$/;
const MAX_SERVER_TIMING_ENTRIES = 128;
const MAX_SERVER_TIMING_MS = 1e12;
const UNSAFE_KEYS: ReadonlySet<string> = new Set([
  '__proto__',
  'constructor',
  'prototype',
]);

function normalizeZero(value: number): number {
  return Object.is(value, -0) ? 0 : value;
}

function setOwnProperty<T extends object>(
  target: T,
  key: PropertyKey,
  value: unknown
): void {
  const desc = Object.create(null) as PropertyDescriptor;
  desc.value = value;
  desc.writable = true;
  desc.enumerable = true;
  desc.configurable = true;
  Object.defineProperty(target, key, desc);
}

function appendItem<T>(list: T[], item: T): void {
  setOwnProperty(list, list.length, item);
}

function safeIsMap(value: unknown): value is Map<unknown, unknown> {
  try {
    return value instanceof Map;
  } catch {
    return false;
  }
}

function isValidStepName(name: unknown): name is string {
  return (
    typeof name === 'string' && !UNSAFE_KEYS.has(name) && STEP_NAME.test(name)
  );
}

function isValidStepStore(value: unknown): value is StepStore {
  try {
    return (
      typeof value === 'object' &&
      value !== null &&
      typeof (value as StepStore).getStore === 'function' &&
      typeof (value as StepStore).run === 'function'
    );
  } catch {
    return false;
  }
}

function stepStore(): StepStore | null {
  try {
    if (!Object.hasOwn(globalThis, 'AsyncLocalStorage')) {
      requestSteps = null;
      requestStepsCtor = null;
      return null;
    }
    const Storage = (globalThis as { AsyncLocalStorage?: new () => unknown })
      .AsyncLocalStorage;
    if (
      requestSteps &&
      requestStepsCtor === Storage &&
      isValidStepStore(requestSteps)
    ) {
      return requestSteps;
    }
    requestSteps = null;
    requestStepsCtor = null;
    if (typeof Storage !== 'function') return null;
    const candidate = new Storage();
    if (!isValidStepStore(candidate)) return null;
    requestSteps = candidate;
    requestStepsCtor = Storage;
    return requestSteps;
  } catch {
    requestSteps = null;
    requestStepsCtor = null;
    return null;
  }
}

function readNow(): number {
  try {
    if (
      typeof performance !== 'object' ||
      performance === null ||
      typeof performance.now !== 'function'
    ) {
      return Number.NaN;
    }
    const value = performance.now();
    return typeof value === 'number' && Number.isFinite(value)
      ? normalizeZero(value)
      : Number.NaN;
  } catch {
    return Number.NaN;
  }
}

function clampDelta(started: number, ended: number): number {
  const delta = ended - started;
  if (!Number.isFinite(delta) || delta <= 0) return 0;
  return normalizeZero(delta);
}

/**
 * Runs `work` and adds its duration to the step `name` of the request being
 * timed. A step run more than once (paged or chunked reads) sums; steps that
 * overlap each count their own wall time.
 */
export async function timeStep<T>(
  name: string,
  work: () => PromiseLike<T>
): Promise<T> {
  if (typeof work !== 'function') {
    throw new TypeError('timeStep work callback must be a function');
  }
  const store = stepStore();
  let steps: unknown;
  if (store) {
    try {
      steps = store.getStore();
    } catch {
      steps = undefined;
    }
  }
  if (!safeIsMap(steps) || !isValidStepName(name)) {
    return work();
  }
  const started = readNow();
  try {
    return await work();
  } finally {
    try {
      const delta = clampDelta(started, readNow());
      const previous = steps.get(name);
      const base =
        typeof previous === 'number' &&
        Number.isFinite(previous) &&
        previous >= 0
          ? normalizeZero(previous)
          : 0;
      const total = normalizeZero(base + delta);
      if (Number.isFinite(total) && total >= 0) {
        steps.set(name, total);
      }
    } catch {
      // Ignore tampered or revoked Map stores so work() result/error passes through.
    }
  }
}

function invokeTrackedWork<T>(
  state: { invoked: boolean },
  work: () => Promise<T>
): Promise<T> {
  state.invoked = true;
  return work();
}

/**
 * Runs `work` with step timing on; `header` adds a `total` step. It is empty
 * when the runtime has no AsyncLocalStorage.
 */
export async function collectServerTiming<T>(
  work: () => Promise<T>
): Promise<{ result: T; header: string }> {
  if (typeof work !== 'function') {
    throw new TypeError('collectServerTiming work callback must be a function');
  }
  const store = stepStore();
  if (!store) return { result: await work(), header: '' };
  let steps: Map<string, number>;
  try {
    steps = new Map<string, number>();
  } catch {
    return { result: await work(), header: '' };
  }
  if (!safeIsMap(steps)) {
    return { result: await work(), header: '' };
  }
  const started = readNow();
  const state = Object.create(null) as { invoked: boolean };
  state.invoked = false;
  let result: T;
  try {
    result = await store.run(
      steps,
      invokeTrackedWork.bind(null, state, work) as () => Promise<T>
    );
  } catch (error) {
    if (state.invoked) throw error;
    return { result: await work(), header: '' };
  }
  if (!state.invoked) {
    return { result: await work(), header: '' };
  }
  try {
    steps.set('total', clampDelta(started, readNow()));
  } catch {
    return { result, header: '' };
  }
  return { result, header: formatServerTiming(steps) };
}

/** `name;dur=12.3, ...` in insertion order; a malformed entry is left out. */
export function formatServerTiming(steps: ReadonlyMap<string, number>): string {
  if (!safeIsMap(steps)) return '';
  try {
    const entries: string[] = [];
    for (const [name, ms] of steps) {
      if (entries.length >= MAX_SERVER_TIMING_ENTRIES) break;
      if (
        isValidStepName(name) &&
        typeof ms === 'number' &&
        Number.isFinite(ms) &&
        ms >= 0 &&
        ms <= MAX_SERVER_TIMING_MS
      ) {
        const safeMs = normalizeZero(ms);
        appendItem(entries, `${name};dur=${safeMs.toFixed(1)}`);
      }
    }
    return entries.join(', ');
  } catch {
    return '';
  }
}
