import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  completionMarker,
  discoverUnitTests,
  filterTestFiles,
  isMainModule,
  parseNumericBound,
  parseRunnerArgs,
  resolveConcurrency,
  runWithConcurrency,
  sanitizeOutputText,
  sharedDataStaleReason,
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
const marker = completionMarker as (source: unknown) => string | null;
const discover = discoverUnitTests as (root?: unknown) => string[];
const staleReason = sharedDataStaleReason as (root?: unknown) => string | null;
const parseArgs = parseRunnerArgs as (argv: unknown) => {
  ok: boolean;
  list?: boolean;
  filters?: string[];
  concurrency?: number | null;
  timeoutMs?: number | null;
  error?: string;
};
const resolveConc = resolveConcurrency as (
  explicit: unknown,
  cpuCount?: unknown
) => number;
const runConcurrent = runWithConcurrency as <T, R>(
  items: T[],
  concurrency: number | null,
  worker: (item: T, index: number) => Promise<R>
) => Promise<R[]>;
const parseBound = parseNumericBound as (
  raw: unknown,
  options: unknown
) => { ok: boolean; value?: number | null; error?: string };
const filterFiles = filterTestFiles as (
  files: unknown,
  filters: unknown
) => string[];
const sanitizeText = sanitizeOutputText as (
  value: unknown,
  maxLen?: unknown
) => string;
const checkMain = isMainModule as (
  argv1?: unknown,
  moduleUrl?: unknown
) => boolean;
const line = completionLine as (
  source: string
) => { text: string; regex: RegExp; ambiguous: boolean } | null;
const reason = incompleteReason as (input: {
  source: string;
  streams: string[];
  nodeTest: boolean;
}) => string | null;
const isNodeTest = importsNodeTest as (source: string) => boolean;

async function main() {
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

  // DOS/Rate#3336: CLI arg, numeric bound, filter, sanitization, path, and entrypoint guards.
  assert.deepEqual(parseArgs([]), {
    ok: true,
    list: false,
    filters: [],
    concurrency: null,
    timeoutMs: null,
  });
  assert.deepEqual(parseArgs(['--list', 'seo', 'plural']), {
    ok: true,
    list: true,
    filters: ['seo', 'plural'],
    concurrency: null,
    timeoutMs: null,
  });
  assert.deepEqual(
    parseArgs(['--concurrency=4', '--timeout', '5000', '--', '--literal']),
    {
      ok: true,
      list: false,
      filters: ['--literal'],
      concurrency: 4,
      timeoutMs: 5000,
    }
  );
  // Leading pnpm `--` separator still allows option parsing; a second `--` ends options
  assert.deepEqual(parseArgs(['--', '--list']), {
    ok: true,
    list: true,
    filters: [],
    concurrency: null,
    timeoutMs: null,
  });
  assert.deepEqual(parseArgs(['--', '--timeout=5000', 'seo']), {
    ok: true,
    list: false,
    filters: ['seo'],
    concurrency: null,
    timeoutMs: 5000,
  });
  assert.deepEqual(parseArgs(['--', '--', '--literal']), {
    ok: true,
    list: false,
    filters: ['--literal'],
    concurrency: null,
    timeoutMs: null,
  });

  // DOS/Rate#3738: auto concurrency scales safely and runWithConcurrency preserves order
  assert.equal(resolveConc(null, 1), 1);
  assert.equal(resolveConc(null, 4), 4);
  assert.equal(resolveConc(null, 18), 6);
  assert.equal(resolveConc(undefined, 0), 1);
  assert.equal(resolveConc(undefined, -0), 1);
  assert.equal(resolveConc(1, 18), 1);
  assert.equal(resolveConc(8, 4), 8);
  assert.throws(() => resolveConc(0, 4), RangeError);
  assert.throws(() => resolveConc(-0, 4), RangeError);
  assert.throws(() => resolveConc(33, 4), RangeError);
  assert.throws(() => resolveConc(Number.NaN, 4), RangeError);

  let activeWorkers = 0;
  let peakWorkers = 0;
  const concurrentOut = await runConcurrent(
    [30, 10, 20, 5, 15],
    2,
    async (ms, idx) => {
      activeWorkers += 1;
      if (activeWorkers > peakWorkers) peakWorkers = activeWorkers;
      await new Promise((r) => setTimeout(r, ms));
      activeWorkers -= 1;
      return `${idx}:${ms}`;
    }
  );
  assert.equal(peakWorkers, 2);
  assert.deepEqual(concurrentOut, ['0:30', '1:10', '2:20', '3:5', '4:15']);
  assert.deepEqual(await runConcurrent([], 4, async () => 'never'), []);

  const revokedArr = Proxy.revocable<unknown[]>([], {});
  revokedArr.revoke();
  const revokedObj = Proxy.revocable<Record<string, unknown>>({}, {});
  revokedObj.revoke();
  const revokedFn = Proxy.revocable(() => Promise.resolve('ok'), {});
  revokedFn.revoke();

  await assert.rejects(
    runConcurrent(null as unknown as unknown[], 2, async () => 1),
    TypeError
  );
  await assert.rejects(
    runConcurrent(revokedArr.proxy, 2, async () => 1),
    TypeError
  );
  await assert.rejects(
    runConcurrent([1], 2, revokedFn.proxy as unknown as () => Promise<unknown>),
    TypeError
  );
  const throwingLenProxy = new Proxy<unknown[]>([], {
    get(target, prop, receiver) {
      if (prop === 'length') throw new Error('boom-len');
      return Reflect.get(target, prop, receiver);
    },
  });
  await assert.rejects(
    runConcurrent(throwingLenProxy, 2, async () => 1),
    TypeError
  );
  const hugeLenProxy = new Proxy<unknown[]>([], {
    get(target, prop, receiver) {
      if (prop === 'length') return 1_000_000;
      return Reflect.get(target, prop, receiver);
    },
  });
  await assert.rejects(
    runConcurrent(hugeLenProxy, 2, async () => 1),
    RangeError
  );
  const throwingItemArr: unknown[] = ['ok'];
  Object.defineProperty(throwingItemArr, 1, {
    enumerable: true,
    get() {
      throw new RangeError('boom-elem');
    },
  });
  let startedBeforeGetterError = 0;
  await assert.rejects(
    runConcurrent(throwingItemArr, 2, async () => {
      startedBeforeGetterError += 1;
      return 1;
    }),
    TypeError
  );
  assert.equal(startedBeforeGetterError, 0);

  let pulledAfterError = 0;
  let siblingSettled = false;
  await assert.rejects(
    runConcurrent([0, 1, 2, 3, 4], 2, async (item) => {
      pulledAfterError += 1;
      if (item === 0) throw new Error('worker-boom');
      await new Promise((r) => setTimeout(r, 20));
      siblingSettled = true;
      return item;
    }),
    /worker-boom/
  );
  assert.equal(siblingSettled, true, 'waits for in-flight sibling to settle');
  assert.equal(
    pulledAfterError,
    2,
    'stops pulling new items once a worker rejects'
  );

  for (const badArgv of [null, undefined, 'seo', 42, {}, revokedArr.proxy]) {
    assert.equal(parseArgs(badArgv).ok, false);
  }
  for (const key of ['__proto__', 'constructor', 'prototype']) {
    const polluted = ['seo'];
    Object.defineProperty(polluted, key, { value: {}, enumerable: true });
    assert.equal(parseArgs(polluted).ok, false, `rejects own ${key} on argv`);
  }
  const throwingArgv = ['seo'];
  Object.defineProperty(throwingArgv, 1, {
    enumerable: true,
    get() {
      throw new Error('boom');
    },
  });
  assert.equal(parseArgs(throwingArgv).ok, false);

  for (const badArg of [
    '',
    123,
    null,
    'foo\u0000bar',
    'foo\nbar',
    'foo\u001b[31mbar',
    'bad\ud800surrogate',
    'bad\udc00surrogate',
    '--unknown',
    '--concurrency',
    '--timeout',
    '--concurrency=0',
    '--concurrency=-0',
    '--concurrency=-1',
    '--concurrency=999',
    '--timeout=NaN',
    '--timeout=Infinity',
    '--timeout=1.5',
    'a'.repeat(257),
  ]) {
    assert.equal(parseArgs([badArg]).ok, false, `rejects ${String(badArg)}`);
  }
  assert.equal(
    parseArgs(Array.from({ length: 65 }, (_, i) => `f${i}`)).ok,
    false
  );

  // parseNumericBound guards
  const boundOpts = { name: 'concurrency', min: 1, max: 32, fallback: 1 };
  assert.deepEqual(parseBound(undefined, boundOpts), { ok: true, value: 1 });
  assert.deepEqual(parseBound(8, boundOpts), { ok: true, value: 8 });
  assert.deepEqual(parseBound('16', boundOpts), { ok: true, value: 16 });
  const zeroBoundOpts = { name: 'count', min: 0, max: 100, fallback: 0 };
  assert.deepEqual(parseBound(0, zeroBoundOpts), { ok: true, value: 0 });
  assert.equal(parseBound(-0, zeroBoundOpts).ok, false, 'rejects -0');

  for (const badNum of [
    -0,
    -1,
    0,
    33,
    1.5,
    Number.NaN,
    Number.POSITIVE_INFINITY,
    Number.NEGATIVE_INFINITY,
    Number.MAX_SAFE_INTEGER + 1,
    '-0',
    '-1',
    '0x10',
    '1e2',
    ' 4 ',
    '4\u0000',
    '4\ud800',
    true,
    null,
    {},
    revokedObj.proxy,
  ]) {
    assert.equal(parseBound(badNum, boundOpts).ok, false);
  }
  assert.equal(parseBound(1, null).ok, false);
  assert.equal(parseBound(1, revokedObj.proxy).ok, false);
  for (const key of ['__proto__', 'constructor', 'prototype']) {
    const polluted = { name: 'x', min: 0, max: 5, fallback: 0 };
    Object.defineProperty(polluted, key, { value: {}, enumerable: true });
    assert.equal(parseBound(1, polluted).ok, false);
  }
  const throwingOpts: Record<string, unknown> = { name: 'x', min: 0, max: 5 };
  Object.defineProperty(throwingOpts, 'fallback', {
    get() {
      throw new Error('boom');
    },
  });
  assert.equal(parseBound(1, throwingOpts).ok, false);
  assert.equal(
    parseBound(1, { name: 'x', min: -0, max: 5, fallback: 1 }).ok,
    false
  );
  assert.equal(
    parseBound(1, { name: 'x', min: 5, max: 2, fallback: 1 }).ok,
    false
  );

  // filterTestFiles guards
  assert.deepEqual(
    filterFiles(['src/a.test.ts', 'src/b.test.ts'], ['b.test']),
    ['src/b.test.ts']
  );
  assert.throws(() => filterFiles(revokedArr.proxy, []), TypeError);
  assert.throws(
    () => filterFiles(['src/a.test.ts'], revokedArr.proxy),
    TypeError
  );
  assert.throws(() => filterFiles(['src/a.test.ts'], ['bad\u0000']), TypeError);
  assert.throws(() => filterFiles(['src/a\ud800.test.ts'], []), TypeError);
  const throwingFilesArr: string[] = [];
  Object.defineProperty(throwingFilesArr, 0, {
    enumerable: true,
    get() {
      throw new RangeError('hostile file element');
    },
  });
  assert.throws(() => filterFiles(throwingFilesArr, []), TypeError);
  const throwingFiltersArr: string[] = [];
  Object.defineProperty(throwingFiltersArr, 0, {
    enumerable: true,
    get() {
      throw new RangeError('hostile filter element');
    },
  });
  assert.throws(
    () => filterFiles(['src/a.test.ts'], throwingFiltersArr),
    TypeError
  );

  // sanitizeOutputText surrogate-pair-safe truncation & hostile object guards
  assert.equal(sanitizeText('ok\u0000\u0007\n\u007f!'), 'ok!');
  assert.equal(sanitizeText('a\ud800b\udc00c'), 'abc');
  assert.equal(sanitizeText('a🎉b', 2), 'a');
  assert.equal(sanitizeText('a🎉b', 3), 'a🎉');
  assert.equal(sanitizeText(new Error('boom\u0000\ud800')), 'boom');
  const throwingErr: Record<string, unknown> = {};
  Object.defineProperty(throwingErr, 'message', {
    get() {
      throw new Error('hostile');
    },
  });
  assert.equal(sanitizeText(throwingErr), '');
  assert.equal(sanitizeText(revokedObj.proxy), '');
  for (const badLen of [-0, -1, Number.NaN, Number.POSITIVE_INFINITY, 1.5]) {
    assert.throws(() => sanitizeText('abc', badLen), RangeError);
  }

  // completionMarker, discoverUnitTests, sharedDataStaleReason, and isMainModule guards
  assert.equal(marker(null), null);
  assert.equal(marker(revokedObj.proxy), null);
  assert.throws(() => discover('bad\u0000path'), TypeError);
  assert.throws(() => discover('bad\ud800path'), TypeError);
  assert.throws(() => staleReason('bad\u0000path'), TypeError);
  assert.throws(() => staleReason(revokedObj.proxy), TypeError);

  const selfPath = fileURLToPath(import.meta.url);
  assert.equal(checkMain(selfPath, pathToFileURL(selfPath).href), true);
  assert.equal(
    checkMain('/some/other/file.mjs', pathToFileURL(selfPath).href),
    false
  );
  for (const badMain of [
    null,
    undefined,
    '',
    'bad\u0000',
    'bad\ud800',
    revokedObj.proxy,
  ]) {
    assert.equal(checkMain(badMain, pathToFileURL(selfPath).href), false);
  }

  console.log('✅ unit runner completion marker suite passed (DOS/Rate#2909)');
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
