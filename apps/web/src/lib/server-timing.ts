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

function isValidStepStore(value: unknown): value is StepStore {
  return (
    typeof value === 'object' &&
    value !== null &&
    typeof (value as StepStore).getStore === 'function' &&
    typeof (value as StepStore).run === 'function'
  );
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
    const value = performance.now();
    return typeof value === 'number' && Number.isFinite(value)
      ? value
      : Number.NaN;
  } catch {
    return Number.NaN;
  }
}

function clampDelta(started: number, ended: number): number {
  const delta = ended - started;
  return Number.isFinite(delta) ? Math.max(0, delta) : 0;
}

const STEP_NAME = /^[a-z][a-z0-9-]{0,31}$/;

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
  if (!(steps instanceof Map) || typeof name !== 'string') {
    return work();
  }
  const started = readNow();
  try {
    return await work();
  } finally {
    const delta = clampDelta(started, readNow());
    const previous = steps.get(name);
    const base =
      typeof previous === 'number' && Number.isFinite(previous) && previous >= 0
        ? previous
        : 0;
    steps.set(name, base + delta);
  }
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
  if (!(steps instanceof Map)) {
    return { result: await work(), header: '' };
  }
  const started = readNow();
  let workInvoked = false;
  const runWork = () => {
    workInvoked = true;
    return work();
  };
  let result: T;
  try {
    result = await store.run(steps, runWork);
  } catch (error) {
    if (workInvoked) throw error;
    return { result: await work(), header: '' };
  }
  if (!workInvoked) {
    return { result: await work(), header: '' };
  }
  steps.set('total', clampDelta(started, readNow()));
  return { result, header: formatServerTiming(steps) };
}

/** `name;dur=12.3, …` in insertion order; a malformed entry is left out. */
export function formatServerTiming(steps: ReadonlyMap<string, number>): string {
  if (!(steps instanceof Map)) return '';
  try {
    const entries: string[] = [];
    for (const [name, ms] of steps) {
      if (
        typeof name === 'string' &&
        STEP_NAME.test(name) &&
        typeof ms === 'number' &&
        Number.isFinite(ms) &&
        ms >= 0
      ) {
        entries.push(`${name};dur=${ms.toFixed(1)}`);
      }
    }
    return entries.join(', ');
  } catch {
    return '';
  }
}
