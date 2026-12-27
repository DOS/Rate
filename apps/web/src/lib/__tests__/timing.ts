// Test helper (DOS/Rate#2863): wall-clock guards that survive a loaded machine.
//
// The ReDoS tests assert that an adversarial input runs "in linear time" by
// timing it against a small budget (20-100 ms). One measurement on a busy CI
// worker or laptop picks up scheduler pauses and GC, so a correct function
// read 100+ ms and the test failed. A quadratic regression is different: it
// takes seconds on these inputs and is slow on every run.
//
// `timeBest` therefore runs `fn` up to `attempts` times, stops as soon as one
// run is under `maxMs`, and reports the fastest run. The limit is unchanged; a
// real regression still fails because no run gets under it.
export interface Timed<T> {
  result: T;
  /** Fastest run, in milliseconds. */
  ms: number;
}

export function timeBest<T>(
  fn: () => T,
  maxMs: number,
  attempts = 5
): Timed<T> {
  let best = Number.POSITIVE_INFINITY;
  let result!: T;
  for (let i = 0; i < attempts; i += 1) {
    const start = performance.now();
    result = fn();
    const ms = performance.now() - start;
    if (ms < best) best = ms;
    if (best < maxMs) break;
  }
  return { result, ms: best };
}

// DOS/Rate#3117: a ReDoS test must not depend on how fast the runner is.
//
// `assertLinearTime` proves linear behaviour by growth, not by a budget: it runs the same work at
// n/4 and at n and fails when the larger run costs more than `maxRatio` times the smaller one.
// A linear function scales about 4x, a quadratic one about 16x, so the verdict is the same on a
// laptop and on a loaded CI worker. Each side keeps the fastest of `attempts` runs, which drops
// scheduler pauses and GC.
//
// `makeRun(count)` builds the adversarial input for `count` repeats (outside the timed region)
// and returns the function to time. Call sites write their old input as a function of `count`:
// `makeRun: count => { const s = ' '.repeat(count); return () => f(s); }`, and pass the old
// repeat count as `n`.
export interface LinearTimeOptions {
  /** Larger-over-smaller time that still counts as linear. Linear is ~4, quadratic ~16. */
  maxRatio?: number;
  /** Runs per size; the fastest is kept. */
  attempts?: number;
  /**
   * The ratio is judged only when the larger run took at least this long: a run this short
   * cannot be a polynomial blow-up at these sizes, and its ratio is timer noise. It is a
   * reliability cut-off for the ratio, not a speed budget (a slow runner still passes).
   */
  noiseFloorMs?: number;
  /**
   * Extra rounds of `attempts` pairs, run only while the ratio is over the limit (DOS/Rate#4155).
   * Both sides keep their fastest run across all rounds, so noise converges to the real ratio
   * while a polynomial stays over the limit.
   */
  extraRounds?: number;
}

export interface LinearTimeResult {
  smallMs: number;
  largeMs: number;
  ratio: number;
  judged: boolean;
}

const MIN_DENOMINATOR_MS = 0.05;
// No extra round starts after this long: a real blow-up is slow on every run, so it fails promptly.
const EXTRA_ROUNDS_BUDGET_MS = 1_000;

function bestMs(fn: () => unknown, attempts: number): number {
  let best = Number.POSITIVE_INFINITY;
  for (let i = 0; i < attempts; i += 1) {
    const start = performance.now();
    fn();
    const ms = performance.now() - start;
    if (ms < best) best = ms;
  }
  return best;
}

async function bestMsAsync(
  fn: () => Promise<unknown>,
  attempts: number
): Promise<number> {
  let best = Number.POSITIVE_INFINITY;
  for (let i = 0; i < attempts; i += 1) {
    const start = performance.now();
    await fn();
    const ms = performance.now() - start;
    if (ms < best) best = ms;
  }
  return best;
}

function throwIfNotLinear(
  label: string,
  n: number,
  maxRatio: number,
  result: LinearTimeResult
): void {
  if (result.judged && result.ratio > maxRatio) {
    throw new Error(
      `${label}: not linear. n=${n} took ${result.largeMs.toFixed(2)}ms, n/4 took ` +
        `${result.smallMs.toFixed(2)}ms (ratio ${result.ratio.toFixed(1)}, limit ${maxRatio}; ` +
        'linear is about 4, quadratic about 16)'
    );
  }
}

export function measureLinearTime(
  makeRun: (count: number) => () => unknown,
  n: number,
  options: LinearTimeOptions = {}
): LinearTimeResult {
  const {
    maxRatio = 10,
    attempts = 7,
    noiseFloorMs = 2,
    extraRounds = 4,
  } = options;
  if (!Number.isInteger(n) || n < 4)
    throw new Error(`n must be an integer >= 4, got ${n}`);
  const small = makeRun(Math.max(1, Math.floor(n / 4)));
  const large = makeRun(n);
  small(); // warm up: regex compilation and JIT must not land in the small run
  large();
  // Alternate small and large runs (matching importer copy, DOS/Rate#3497) so a
  // parallel CPU spike slows both sides instead of skewing only one block.
  let smallMs = Number.POSITIVE_INFINITY;
  let largeMs = Number.POSITIVE_INFINITY;
  let ratio = Number.POSITIVE_INFINITY;
  let judged = false;
  const startedAt = performance.now();
  for (let round = 0; round <= extraRounds; round += 1) {
    for (let i = 0; i < attempts; i += 1) {
      smallMs = Math.min(smallMs, bestMs(small, 1));
      largeMs = Math.min(largeMs, bestMs(large, 1));
    }
    ratio = largeMs / Math.max(smallMs, MIN_DENOMINATOR_MS);
    judged = largeMs >= noiseFloorMs && maxRatio > 0;
    if (!judged || ratio <= maxRatio) break;
    if (performance.now() - startedAt >= EXTRA_ROUNDS_BUDGET_MS) break;
  }
  return { smallMs, largeMs, ratio, judged };
}

export function assertLinearTime(
  label: string,
  makeRun: (count: number) => () => unknown,
  n: number,
  options: LinearTimeOptions = {}
): LinearTimeResult {
  const { maxRatio = 10 } = options;
  const result = measureLinearTime(makeRun, n, options);
  throwIfNotLinear(label, n, maxRatio, result);
  return result;
}

export async function measureLinearTimeAsync(
  makeRun: (count: number) => () => Promise<unknown>,
  n: number,
  options: LinearTimeOptions = {}
): Promise<LinearTimeResult> {
  const {
    maxRatio = 10,
    attempts = 7,
    noiseFloorMs = 2,
    extraRounds = 4,
  } = options;
  if (!Number.isInteger(n) || n < 4)
    throw new Error(`n must be an integer >= 4, got ${n}`);
  const small = makeRun(Math.max(1, Math.floor(n / 4)));
  const large = makeRun(n);
  await small(); // warm up: regex compilation, JIT, and async plumbing must not skew small
  await large();
  // Alternate small and large runs (matching measureLinearTime, DOS/Rate#3497, #5781) so a
  // parallel CPU spike slows both sides instead of skewing only one block.
  let smallMs = Number.POSITIVE_INFINITY;
  let largeMs = Number.POSITIVE_INFINITY;
  let ratio = Number.POSITIVE_INFINITY;
  let judged = false;
  const startedAt = performance.now();
  for (let round = 0; round <= extraRounds; round += 1) {
    for (let i = 0; i < attempts; i += 1) {
      smallMs = Math.min(smallMs, await bestMsAsync(small, 1));
      largeMs = Math.min(largeMs, await bestMsAsync(large, 1));
    }
    ratio = largeMs / Math.max(smallMs, MIN_DENOMINATOR_MS);
    judged = largeMs >= noiseFloorMs && maxRatio > 0;
    if (!judged || ratio <= maxRatio) break;
    if (performance.now() - startedAt >= EXTRA_ROUNDS_BUDGET_MS) break;
  }
  return { smallMs, largeMs, ratio, judged };
}

export async function assertLinearTimeAsync(
  label: string,
  makeRun: (count: number) => () => Promise<unknown>,
  n: number,
  options: LinearTimeOptions = {}
): Promise<LinearTimeResult> {
  const { maxRatio = 10 } = options;
  const result = await measureLinearTimeAsync(makeRun, n, options);
  throwIfNotLinear(label, n, maxRatio, result);
  return result;
}
