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
