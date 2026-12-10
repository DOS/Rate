// Test helper (DOS/Rate#2863; importer copy of apps/web/src/lib/__tests__/timing.ts, DOS/Rate#3497).
// Only the growth-ratio check is kept; the web copy's `timeBest` is not used by the importer.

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
   * Importer copy (DOS/Rate#3497): the small run uses n / smallDivisor repeats (default 4). A
   * divisor of 16 makes linear ~16 and quadratic ~256 (measured 400+), so a `maxRatio` near 150 separates them
   * even when scheduler noise doubles one side.
   */
  smallDivisor?: number;
  /**
   * Importer copy (DOS/Rate#3497): the ratio's denominator is never below this many ms, so a
   * sub-millisecond small run (pure timer noise) cannot inflate the ratio. Default 0.05.
   */
  minSmallMs?: number;
  /**
   * The ratio is judged only when the larger run took at least this long: a run this short
   * cannot be a polynomial blow-up at these sizes, and its ratio is timer noise. It is a
   * reliability cut-off for the ratio, not a speed budget (a slow runner still passes).
   */
  noiseFloorMs?: number;
}

export interface LinearTimeResult {
  smallMs: number;
  largeMs: number;
  ratio: number;
  judged: boolean;
}

const MIN_DENOMINATOR_MS = 0.05;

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

export function measureLinearTime(
  makeRun: (count: number) => () => unknown,
  n: number,
  options: LinearTimeOptions = {}
): LinearTimeResult {
  const {
    maxRatio = 10,
    attempts = 7,
    noiseFloorMs = 2,
    smallDivisor = 4,
    minSmallMs = MIN_DENOMINATOR_MS,
  } = options;
  if (!Number.isInteger(n) || n < 4) throw new Error(`n must be an integer >= 4, got ${n}`);
  const small = makeRun(Math.max(1, Math.floor(n / smallDivisor)));
  const large = makeRun(n);
  small(); // warm up: regex compilation and JIT must not land in the small run
  large();
  // Importer copy (DOS/Rate#3497): the small and large runs alternate, so a load spike on a busy
  // machine slows both sides of the ratio instead of only the block that happened to run in it.
  let smallMs = Number.POSITIVE_INFINITY;
  let largeMs = Number.POSITIVE_INFINITY;
  for (let i = 0; i < attempts; i += 1) {
    smallMs = Math.min(smallMs, bestMs(small, 1));
    largeMs = Math.min(largeMs, bestMs(large, 1));
  }
  const ratio = largeMs / Math.max(smallMs, minSmallMs);
  return {
    smallMs,
    largeMs,
    ratio,
    judged: largeMs >= noiseFloorMs && maxRatio > 0,
  };
}

export function assertLinearTime(
  label: string,
  makeRun: (count: number) => () => unknown,
  n: number,
  options: LinearTimeOptions = {}
): LinearTimeResult {
  const { maxRatio = 10, smallDivisor = 4 } = options;
  const result = measureLinearTime(makeRun, n, options);
  if (result.judged && result.ratio > maxRatio) {
    throw new Error(
      `${label}: not linear. n=${n} took ${result.largeMs.toFixed(2)}ms, n/${smallDivisor} took ` +
        `${result.smallMs.toFixed(2)}ms (ratio ${result.ratio.toFixed(1)}, limit ${maxRatio}; ` +
        `linear is about ${smallDivisor}, quadratic about ${smallDivisor ** 2})`
    );
  }
  return result;
}

/**
 * Options of the importer's ReDoS tests (DOS/Rate#3497). Small run = n/16, so linear is ~16 and
 * quadratic 256 or more; the limit sits between them. Tuned against a machine at load average
 * 30 to 84, where the default n/4 vs n, limit 10 read 11 to 14 for linear code. `minSmallMs`
 * stops a sub-millisecond small run from inflating the ratio without turning the limit into an
 * absolute budget (large / minSmallMs / ratio stays well under the cost of a real regression).
 */
export const REDOS_LINEAR_OPTIONS: LinearTimeOptions = {
  attempts: 15,
  noiseFloorMs: 5,
  smallDivisor: 16,
  minSmallMs: 1,
  maxRatio: 80,
};

/**
 * The first `count / n` of `text` (never below 1 character): one adversarial payload on each side
 * of the ratio, for a test whose payloads are fixed strings of a repeated unit. A prefix keeps the
 * repeated unit that makes a backtracking pattern slow (it can drop a closing character such as
 * the trailing `!`, which only makes the small run cheaper). A function that cuts its input at a
 * fixed length (a title cap) needs `text.slice(0, count)` with `n` at the cap instead, so the large
 * run sits at the cut and a quadratic pass after it stays visible.
 */
export const shrink = (text: string, count: number, n: number): string =>
  text.slice(0, Math.max(1, Math.floor((text.length * count) / n)));
