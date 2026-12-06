import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  completionMarker,
  discoverUnitTests,
} from '../../../scripts/run-unit-tests.mjs';
import {
  completionLine,
  importsNodeTest,
  incompleteReason,
} from '../../../../../scripts/lib/test-completion.mjs';
import { assertLinearTime } from './timing';

// DOS/Rate#2909: a test whose last promise never settles makes Node exit with
// code 0 before the later assertions run. The runner reads the line the file
// prints at the end from its source and fails the file when it is missing.
const marker = completionMarker as (source: string) => string | null;
const discover = discoverUnitTests as () => string[];
const line = completionLine as (
  source: string
) => { text: string; regex: RegExp; ambiguous: boolean } | null;
const reason = incompleteReason as (input: {
  source: string;
  streams: string[];
  nodeTest: boolean;
}) => string | null;
const isNodeTest = importsNodeTest as (source: string) => boolean;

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

  // DOS/Rate#2911: the run must print the completion line as its LAST
  // "passed" line, as a whole line, on its own stream.
  const src =
    "console.log('✅ section one passed');\nconsole.log('✅ place seo suite passed');";
  const done = (out: string, err = '') =>
    reason({ source: src, streams: [out, err], nodeTest: false });
  assert.equal(
    done('✅ section one passed\n✅ place seo suite passed\n'),
    null
  );
  assert.equal(done('  ✅ place seo suite passed  \n\u001b[0m'), null);
  // An early exit leaves the earlier line last: not complete.
  assert.match(
    done('✅ section one passed\n') ?? '',
    /not its completion line/
  );
  assert.match(done('') ?? '', /missing/);
  // A prefix of the line is not the line.
  assert.match(
    done('✅ place seo suite passed, then it died\n') ?? '',
    /not its completion/
  );
  // Another "passed" line printed after it means it was not the last.
  assert.match(
    done('✅ place seo suite passed\n✅ late section passed\n') ?? '',
    /not its completion line/
  );
  // stdout and stderr are judged apart (their order is unknown).
  assert.equal(
    done('✅ place seo suite passed\n', '  ✅ a warn-side line passed\n'),
    null
  );
  // `${...}` in the literal matches anything, and the line is whole.
  const dyn = 'console.warn(`✅ csv guards ${n}/16 passed`);';
  const dynReason = (out: string) =>
    reason({ source: dyn, streams: ['', out], nodeTest: false });
  assert.equal(dynReason('✅ csv guards 16/16 passed\n'), null);
  assert.notEqual(dynReason('✅ csv guards 16/16 passed and more\n'), null);
  // No completion line in the source: the file fails, it is not exempt.
  assert.match(
    reason({ source: 'assert.ok(1);', streams: ['ok'], nodeTest: false }) ?? '',
    /has no completion line/
  );
  // node:test files prove themselves with their summary.
  const nt = "import test from 'node:test';\ntest('a', () => {});";
  assert.equal(isNodeTest(nt), true);
  assert.equal(isNodeTest("// node:test later\nimport x from './x';"), false);
  assert.equal(
    reason({
      source: nt,
      streams: ['ℹ tests 1\nℹ pass 1\n', ''],
      nodeTest: true,
    }),
    null
  );
  assert.equal(
    reason({ source: nt, streams: ['# tests 2\n', ''], nodeTest: true }),
    null
  );
  assert.notEqual(
    reason({ source: nt, streams: ['ℹ tests 0\n', ''], nodeTest: true }),
    null
  );
  assert.notEqual(
    reason({ source: nt, streams: ['', ''], nodeTest: true }),
    null
  );
  // A final line shaped like an earlier progress line is flagged as ambiguous.
  assert.equal(
    line(
      "console.log('✅ section passed 1');\nconsole.log('✅ section passed');"
    )?.ambiguous,
    true
  );
  assert.equal(line(src)?.ambiguous, false);

  // Every script-style web test ends with its own distinct completion line,
  // and no two files share one: a new file cannot slip back into the
  // exit-code-only group, and the runner can tell a full run from an early exit.
  const webRoot = join(import.meta.dirname, '..', '..', '..');
  const seen = new Map<string, string>();
  const missing: string[] = [];
  const ambiguous: string[] = [];
  for (const file of discover()) {
    const source = readFileSync(join(webRoot, file), 'utf8');
    if (isNodeTest(source)) continue;
    const found = line(source);
    if (!found) missing.push(file);
    else {
      if (found.ambiguous) ambiguous.push(file);
      const other = seen.get(found.text);
      assert.equal(
        other,
        undefined,
        `${file} and ${other} share "${found.text}"`
      );
      seen.set(found.text, file);
    }
  }
  assert.deepEqual(
    missing,
    [],
    'script-style test files without a completion line'
  );
  assert.deepEqual(
    ambiguous,
    [],
    'completion line also printed earlier in the file'
  );

  // Linear on long inputs (growth ratio, DOS/Rate#3117).
  const longSources: Array<[(count: number) => string, number]> = [
    [(count) => `console.log('${'a'.repeat(count)}`, 200_000],
    [(count) => "console.log('\\\\".repeat(count), 20_000],
    [(count) => "console.log('x passed'); ".repeat(count), 20_000],
    [(count) => '`${'.repeat(count), 50_000],
  ];
  for (const [i, [makeSource, n]] of longSources.entries()) {
    assertLinearTime(
      `completion marker on long input ${i}`,
      (count) => {
        const source = makeSource(count);
        return () => marker(source);
      },
      n
    );
  }

  console.log('✅ unit runner completion marker suite passed (DOS/Rate#2909)');
}

main();
