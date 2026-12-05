import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { completionMarker } from '../../../scripts/run-unit-tests.mjs';

// DOS/Rate#2909: a test whose last promise never settles makes Node exit with
// code 0 before the later assertions run. The runner reads the line the file
// prints at the end from its source and fails the file when it is missing.
const marker = completionMarker as (source: string) => string | null;

function main() {
  console.log('🧪 unit runner completion marker suite (DOS/Rate#2909)');

  // The last "passed" / ✅ / 🎉 console line wins, cut at its first `${`.
  assert.equal(
    marker(
      [
        "console.log('  ✅ [1/2] first section passed');",
        'console.log(',
        "  '🎉 Core suite passed: sections 1 to 2'",
        ');',
      ].join('\n')
    ),
    '🎉 Core suite passed: sections 1 to 2'
  );
  assert.equal(
    marker('console.warn(`  ✅ csv guards ${n}/16 passed`);'),
    '✅ csv guards'
  );
  assert.equal(
    marker("console.log('it\\'s all fine and passed');"),
    "it's all fine and passed"
  );
  // Not a completion line: no passed/✅/🎉, or too short to be specific.
  assert.equal(marker("console.log('starting up');"), null);
  assert.equal(marker("console.log('✅');"), null);
  assert.equal(marker('assert.equal(1, 1);'), null);

  // The failure the check exists for: Node leaves with code 0 while a promise
  // is pending, and the completion line is never printed.
  const hang = spawnSync(
    process.execPath,
    [
      '-e',
      "console.log('  ✅ [93/93] earlier section passed'); (async () => { await new Promise(() => {}); console.log('🎉 suite passed'); })();",
    ],
    { encoding: 'utf8' }
  );
  assert.equal(hang.status, 0, 'a pending promise exits 0');
  assert.ok(hang.stdout.includes('[93/93]'));
  assert.equal(hang.stdout.includes('🎉 suite passed'), false);

  // Linear on long inputs (< 300 ms).
  for (const source of [
    `console.log('${'a'.repeat(200_000)}`,
    "console.log('\\\\".repeat(20_000),
    "console.log('x passed'); ".repeat(20_000),
    '`${'.repeat(50_000),
  ]) {
    const t0 = performance.now();
    marker(source);
    const ms = performance.now() - t0;
    assert.ok(ms < 300, `took ${ms.toFixed(0)} ms`);
  }

  console.log('✅ unit runner completion marker suite passed (DOS/Rate#2909)');
}

main();
