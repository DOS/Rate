// DOS/Rate#3117: the ratio helper tells linear from polynomial work regardless of runner speed.
import assert from 'node:assert/strict';
import { assertLinearTime, measureLinearTime } from './timing';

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
