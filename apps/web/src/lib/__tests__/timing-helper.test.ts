// DOS/Rate#3117: the ratio helper tells linear from polynomial work regardless of runner speed.
import assert from 'node:assert/strict';
import { assertLinearTime, measureLinearTime } from './timing';

/** Blocks for `ms`, so a run's cost is set by the test instead of by the machine. */
function busy(ms: number): void {
  const end = performance.now() + ms;
  while (performance.now() < end);
}

function main(): void {
  // A linear scan passes.
  const linear = assertLinearTime(
    'linear scan',
    (count) => {
      const s = 'a'.repeat(count) + 'x';
      return () => s.split('').reverse().join('');
    },
    200_000
  );
  assert.ok(linear.ratio < 10, `linear ratio ${linear.ratio}`);

  // A quadratic loop fails, and the message says why.
  assert.throws(
    () =>
      assertLinearTime(
        'quadratic loop',
        (count) => {
          const arr = new Array<number>(count).fill(1);
          return () => {
            let sum = 0;
            for (let i = 0; i < arr.length; i += 1) {
              for (let j = 0; j < arr.length; j += 1) sum += arr[i]! & arr[j]!;
            }
            return sum;
          };
        },
        8_000
      ),
    /quadratic loop: not linear.*ratio/
  );

  // The classic polynomial regex: `\s+$` on a run of spaces that ends in a non-space.
  const poly = /\s+$/;
  assert.throws(
    () =>
      assertLinearTime(
        'polynomial regex',
        (count) => {
          const s = ' '.repeat(count) + 'x';
          return () => poly.test(s);
        },
        30_000
      ),
    /polynomial regex: not linear/
  );

  // DOS/Rate#4155: noise that slows every large run of the first round is measured again, and the
  // real (linear) ratio wins.
  let largeRuns = 0;
  const noisy = (count: number) => () => {
    if (count < 40) return busy(1);
    largeRuns += 1;
    return busy(largeRuns <= 8 ? 30 : 4); // the warm-up and the 7 runs of round one
  };
  assert.throws(
    () => assertLinearTime('one round', noisy, 40, { extraRounds: 0 }),
    /one round: not linear/
  );
  largeRuns = 0;
  const recovered = assertLinearTime('noisy round', noisy, 40);
  assert.ok(recovered.ratio <= 10, `recovered ratio ${recovered.ratio}`);
  assert.ok(largeRuns > 8, 'an over-limit ratio is measured again');

  // Extra rounds do not excuse work that is over the limit on every run.
  assert.throws(
    () =>
      assertLinearTime(
        'steady blow-up',
        (count) => () => busy(count < 40 ? 1 : 30),
        40
      ),
    /steady blow-up: not linear/
  );

  // Work too short to judge is not failed on timer noise.
  const tiny = measureLinearTime(() => () => 1 + 1, 40);
  assert.equal(tiny.judged, false);

  assert.throws(
    () => measureLinearTime(() => () => 0, 3),
    /n must be an integer >= 4/
  );
  console.log('✅ timing helper suite passed (DOS/Rate#3117)');
}

main();
