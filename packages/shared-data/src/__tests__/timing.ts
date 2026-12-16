// Test helper (DOS/Rate#3117): growth-ratio guard for ReDoS tests. Same semantics as
// apps/web/src/lib/__tests__/timing.ts `assertLinearTime`; kept as a local copy because this
// package compiles with `rootDir: ./src` and cannot import from apps/web.
//
// It runs the same work at n/4 and at n and fails when the larger run costs more than `maxRatio`
// times the smaller one. Linear scales about 4x, quadratic about 16x, so the verdict is the same
// on a laptop and on a loaded CI worker. Each side keeps the fastest of `attempts` runs.
//
// `makeRun(count)` builds the adversarial input for `count` repeats (outside the timed region)
// and returns the function to time; `n` is the full repeat count.
import { performance } from 'node:perf_hooks';

export interface LinearTimeOptions {
  /** Larger-over-smaller time that still counts as linear. Linear is ~4, quadratic ~16. */
  maxRatio?: number;
  /** Runs per size; the fastest is kept. */
  attempts?: number;
  /**
   * The ratio is judged only when the larger run took at least this long: a run this short
   * cannot be a polynomial blow-up at these sizes and its ratio is timer noise. It is a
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

export function assertLinearTime(
  label: string,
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
  if (!Number.isInteger(n) || n < 4) {
    throw new Error(`n must be an integer >= 4, got ${n}`);
  }
  const small = makeRun(Math.max(1, Math.floor(n / 4)));
  const large = makeRun(n);
  small(); // warm up: regex compilation and JIT must not land in the small run
  large();
  // Alternate small and large runs (as the web copy does) so a CPU spike slows both sides.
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
  const result: LinearTimeResult = { smallMs, largeMs, ratio, judged };
  if (result.judged && ratio > maxRatio) {
    throw new Error(
      `${label}: not linear. n=${n} took ${largeMs.toFixed(2)}ms, n/4 took ` +
        `${smallMs.toFixed(2)}ms (ratio ${ratio.toFixed(1)}, limit ${maxRatio}; ` +
        'linear is about 4, quadratic about 16)'
    );
  }
  return result;
}
