import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { completionLine, importsNodeTest } from '../../../scripts/lib/test-completion.mjs';
import {
  EXTRA_SCRIPTS,
  buildPlan,
  discoverTests,
  filterPlan,
  isMainModule,
  modeOf,
  parseNumericBound,
  parseRunnerArgs,
  resolveConcurrency,
  runWithConcurrency,
  sanitizeOutputText,
} from './run-tests.mjs';

test('modeOf: node:test imports run under tsx --test, the rest as scripts', () => {
  assert.equal(modeOf("import test from 'node:test';\n"), 'node-test');
  assert.equal(modeOf('import { test } from "node:test";'), 'node-test');
  assert.equal(modeOf("const { test } = require('node:test');"), 'node-test');
  assert.equal(modeOf("import assert from 'node:assert/strict';\nassert.ok(1);"), 'script');
  assert.equal(modeOf("// uses node:test someday\nimport x from './x.js';"), 'script');
});

test('discoverTests finds every *.test.ts in sorted order and skips node_modules and dot dirs', () => {
  const base = mkdtempSync(path.join(tmpdir(), 'run-tests-'));
  for (const rel of ['src/b/__tests__', 'src/a', 'src/node_modules/x', 'src/.hidden']) {
    mkdirSync(path.join(base, rel), { recursive: true });
  }
  for (const rel of [
    'src/b/__tests__/z.test.ts',
    'src/a/m.test.ts',
    'src/a/helper.ts',
    'src/a/m.test.mjs',
    'src/node_modules/x/n.test.ts',
    'src/.hidden/h.test.ts',
  ]) {
    writeFileSync(path.join(base, rel), '');
  }
  assert.deepEqual(discoverTests(base), ['src/a/m.test.ts', 'src/b/__tests__/z.test.ts']);
});

test('the real plan covers the extra scripts and ends with this file', () => {
  const plan = buildPlan();
  const files = plan.map(step => step.file);
  for (const extra of EXTRA_SCRIPTS) assert.ok(files.includes(extra), extra);
  assert.equal(files.at(-1), 'Scripts/run-tests.test.mjs');
  assert.equal(new Set(files).size, files.length, 'no file runs twice');
  assert.ok(plan.some(step => step.mode === 'node-test' && step.args[0] === '--test'));
});

// DOS/Rate#2911: a script-style file that exits 0 early would pass on its exit code alone, so
// every one ends with its own distinct completion line (the runner fails a file without it).
test('every script-style file ends with its own distinct completion line', () => {
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  const seen = new Map();
  const problems = [];
  for (const step of buildPlan()) {
    if (step.mode !== 'script') continue;
    const source = readFileSync(path.join(root, step.file), 'utf8');
    assert.equal(importsNodeTest(source), false, `${step.file} runs as a script`);
    const line = completionLine(source);
    if (!line) problems.push(`${step.file}: no completion line`);
    else {
      if (line.ambiguous) problems.push(`${step.file}: completion line also printed earlier`);
      if (seen.has(line.text))
        problems.push(`${step.file} and ${seen.get(line.text)} share "${line.text}"`);
      seen.set(line.text, step.file);
    }
  }
  assert.deepEqual(problems, []);
});

test('the runner and the completion check agree on which files are node:test files', () => {
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  for (const step of buildPlan()) {
    if (step.mode === 'plain-node-test') continue;
    const source = readFileSync(path.join(root, step.file), 'utf8');
    assert.equal(importsNodeTest(source), step.mode === 'node-test', step.file);
  }
});

test('parseRunnerArgs preserves CLI contract and rejects hostile or malformed inputs', () => {
  assert.deepEqual(parseRunnerArgs([]), {
    ok: true,
    list: false,
    filters: [],
    concurrency: null,
    timeoutMs: null,
  });
  assert.deepEqual(parseRunnerArgs(['--list', 'shopee', 'logger']), {
    ok: true,
    list: true,
    filters: ['shopee', 'logger'],
    concurrency: null,
    timeoutMs: null,
  });
  assert.deepEqual(parseRunnerArgs(['--concurrency=4', '--timeout', '5000', '--', '--literal']), {
    ok: true,
    list: false,
    filters: ['--literal'],
    concurrency: 4,
    timeoutMs: 5000,
  });
  // Leading pnpm `--` separator still allows option parsing; a second `--` ends options
  assert.deepEqual(parseRunnerArgs(['--', '--list']), {
    ok: true,
    list: true,
    filters: [],
    concurrency: null,
    timeoutMs: null,
  });
  assert.deepEqual(parseRunnerArgs(['--', '--timeout=5000', 'seo']), {
    ok: true,
    list: false,
    filters: ['seo'],
    concurrency: null,
    timeoutMs: 5000,
  });
  assert.deepEqual(parseRunnerArgs(['--', '--', '--literal']), {
    ok: true,
    list: false,
    filters: ['--literal'],
    concurrency: null,
    timeoutMs: null,
  });

  // Non-arrays and revoked proxy
  const revoked = Proxy.revocable([], {});
  revoked.revoke();
  for (const bad of [null, undefined, 'shopee', 42, {}, revoked.proxy]) {
    assert.equal(parseRunnerArgs(bad).ok, false);
  }

  // Prototype-pollution own keys on argv array
  for (const key of ['__proto__', 'constructor', 'prototype']) {
    const polluted = ['shopee'];
    Object.defineProperty(polluted, key, { value: {}, enumerable: true });
    assert.equal(parseRunnerArgs(polluted).ok, false, `rejects own ${key}`);
  }

  // Throwing element getter
  const throwingArgv = ['shopee'];
  Object.defineProperty(throwingArgv, 1, {
    enumerable: true,
    get() {
      throw new Error('boom');
    },
  });
  assert.equal(parseRunnerArgs(throwingArgv).ok, false);

  // Non-strings, empty, control chars, null bytes, lone surrogates, unknown flags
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
    assert.equal(parseRunnerArgs([badArg]).ok, false, `rejects ${String(badArg)}`);
  }

  // Too many filters
  assert.equal(parseRunnerArgs(Array.from({ length: 65 }, (_, i) => `f${i}`)).ok, false);
});

test('parseNumericBound guards -0, negative, NaN, Infinity, non-safe ints, and hostile options', () => {
  const opts = { name: 'concurrency', min: 1, max: 32, fallback: 1 };
  assert.deepEqual(parseNumericBound(undefined, opts), { ok: true, value: 1 });
  assert.deepEqual(parseNumericBound(4, opts), { ok: true, value: 4 });
  assert.deepEqual(parseNumericBound('16', opts), { ok: true, value: 16 });

  const zeroOpts = { name: 'count', min: 0, max: 100, fallback: 0 };
  assert.deepEqual(parseNumericBound(0, zeroOpts), { ok: true, value: 0 });
  assert.equal(parseNumericBound(-0, zeroOpts).ok, false, 'rejects -0');

  const revoked = Proxy.revocable({}, {});
  revoked.revoke();

  for (const bad of [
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
    revoked.proxy,
  ]) {
    assert.equal(parseNumericBound(bad, opts).ok, false);
  }

  // Hostile options objects
  assert.equal(parseNumericBound(1, null).ok, false);
  assert.equal(parseNumericBound(1, revoked.proxy).ok, false);
  for (const key of ['__proto__', 'constructor', 'prototype']) {
    const polluted = { name: 'x', min: 0, max: 5, fallback: 0 };
    Object.defineProperty(polluted, key, { value: {}, enumerable: true });
    assert.equal(parseNumericBound(1, polluted).ok, false);
  }
  const throwingOpts = { name: 'x', min: 0, max: 5 };
  Object.defineProperty(throwingOpts, 'fallback', {
    get() {
      throw new Error('boom');
    },
  });
  assert.equal(parseNumericBound(1, throwingOpts).ok, false);
  assert.equal(parseNumericBound(1, { name: 'x', min: -0, max: 5, fallback: 1 }).ok, false);
  assert.equal(parseNumericBound(1, { name: 'x', min: 5, max: 2, fallback: 1 }).ok, false);
});

test('sanitizeOutputText strips control chars and lone surrogates with surrogate-pair-safe truncation', () => {
  assert.equal(sanitizeOutputText('ok\u0000\u0007\n\u007f!'), 'ok!');
  assert.equal(sanitizeOutputText('a\ud800b\udc00c'), 'abc');
  // Surrogate pair truncation: 'a🎉b' has length 4 (a + 2 code units + b); maxLen 2 drops the split pair
  assert.equal(sanitizeOutputText('a🎉b', 2), 'a');
  assert.equal(sanitizeOutputText('a🎉b', 3), 'a🎉');
  assert.equal(sanitizeOutputText(new Error('boom\u0000\ud800')), 'boom');

  const throwingErr = {};
  Object.defineProperty(throwingErr, 'message', {
    get() {
      throw new Error('hostile');
    },
  });
  assert.equal(sanitizeOutputText(throwingErr), '');

  const revoked = Proxy.revocable({}, {});
  revoked.revoke();
  assert.equal(sanitizeOutputText(revoked.proxy), '');

  for (const badLen of [-0, -1, Number.NaN, Number.POSITIVE_INFINITY, 1.5]) {
    assert.throws(() => sanitizeOutputText('abc', badLen), RangeError);
  }
});

test('filterPlan, modeOf, discoverTests, buildPlan, and isMainModule guard runtime boundaries', () => {
  const sample = [
    { file: 'src/a.test.ts', mode: 'script', command: 'tsx', args: ['src/a.test.ts'] },
    { file: 'src/b.test.ts', mode: 'node-test', command: 'tsx', args: ['--test', 'src/b.test.ts'] },
  ];
  assert.equal(filterPlan(sample, []).length, 2);
  assert.deepEqual(
    filterPlan(sample, ['b.test']).map(s => s.file),
    ['src/b.test.ts']
  );

  const revoked = Proxy.revocable([], {});
  revoked.revoke();
  assert.throws(() => filterPlan(revoked.proxy, []), TypeError);
  assert.throws(() => filterPlan(sample, revoked.proxy), TypeError);
  assert.throws(() => filterPlan(sample, ['bad\u0000']), TypeError);

  const pollutedStep = { file: 'src/a.test.ts' };
  Object.defineProperty(pollutedStep, '__proto__', { value: {}, enumerable: true });
  assert.throws(() => filterPlan([pollutedStep], []), TypeError);

  const throwingStep = {};
  Object.defineProperty(throwingStep, 'file', {
    get() {
      throw new Error('boom');
    },
  });
  assert.throws(() => filterPlan([throwingStep], []), TypeError);

  const throwingPlanArr = [];
  Object.defineProperty(throwingPlanArr, 0, {
    enumerable: true,
    get() {
      throw new RangeError('hostile plan element');
    },
  });
  assert.throws(() => filterPlan(throwingPlanArr, []), TypeError);

  const throwingFilterArr = [];
  Object.defineProperty(throwingFilterArr, 0, {
    enumerable: true,
    get() {
      throw new RangeError('hostile filter element');
    },
  });
  assert.throws(() => filterPlan(sample, throwingFilterArr), TypeError);

  // modeOf rejects non-strings safely
  assert.equal(modeOf(null), 'script');
  assert.equal(modeOf(undefined), 'script');
  assert.equal(modeOf(revoked.proxy), 'script');

  // discoverTests and buildPlan reject malformed paths and traversal
  assert.throws(() => discoverTests('/tmp/ok', '../escape'), RangeError);
  assert.throws(() => discoverTests('/tmp/ok', '/etc'), RangeError);
  assert.throws(() => discoverTests('bad\u0000path'), TypeError);
  assert.throws(() => buildPlan('bad\ud800path'), TypeError);

  // EXTRA_SCRIPTS is frozen
  assert.equal(Object.isFrozen(EXTRA_SCRIPTS), true);

  // isMainModule entrypoint guard
  const selfPath = fileURLToPath(import.meta.url);
  assert.equal(isMainModule(selfPath, pathToFileURL(selfPath).href), true);
  assert.equal(isMainModule('/some/other/file.mjs', pathToFileURL(selfPath).href), false);
  for (const bad of [null, undefined, '', 'bad\u0000', 'bad\ud800', revoked.proxy]) {
    assert.equal(isMainModule(bad, pathToFileURL(selfPath).href), false);
  }
});

test('resolveConcurrency and runWithConcurrency bound worker parallelism and preserve index order', async () => {
  assert.equal(resolveConcurrency(null, 1), 1);
  assert.equal(resolveConcurrency(null, 4), 4);
  assert.equal(resolveConcurrency(null, 18), 6);
  assert.equal(resolveConcurrency(undefined, 0), 1);
  assert.equal(resolveConcurrency(undefined, -0), 1);
  assert.equal(resolveConcurrency(1, 18), 1);
  assert.equal(resolveConcurrency(8, 4), 8);
  assert.throws(() => resolveConcurrency(0, 4), RangeError);
  assert.throws(() => resolveConcurrency(-0, 4), RangeError);
  assert.throws(() => resolveConcurrency(33, 4), RangeError);
  assert.throws(() => resolveConcurrency(Number.NaN, 4), RangeError);

  let active = 0;
  let peak = 0;
  const output = await runWithConcurrency([30, 10, 20, 5, 15], 2, async (ms, idx) => {
    active += 1;
    if (active > peak) peak = active;
    await new Promise(resolve => setTimeout(resolve, ms));
    active -= 1;
    return `${idx}:${ms}`;
  });
  assert.equal(peak, 2);
  assert.deepEqual(output, ['0:30', '1:10', '2:20', '3:5', '4:15']);
  assert.deepEqual(await runWithConcurrency([], 4, async () => 'never'), []);

  // Hostile inputs & abort/drain guards (#3338 parity)
  const revokedArr = Proxy.revocable([], {});
  revokedArr.revoke();
  const revokedFn = Proxy.revocable(async () => 'ok', {});
  revokedFn.revoke();
  await assert.rejects(
    runWithConcurrency(null, 2, async () => 1),
    TypeError
  );
  await assert.rejects(
    runWithConcurrency(revokedArr.proxy, 2, async () => 1),
    TypeError
  );
  await assert.rejects(runWithConcurrency([1], 2, revokedFn.proxy), TypeError);

  const throwingLenProxy = new Proxy([], {
    get(target, prop, receiver) {
      if (prop === 'length') throw new Error('boom-len');
      return Reflect.get(target, prop, receiver);
    },
  });
  await assert.rejects(
    runWithConcurrency(throwingLenProxy, 2, async () => 1),
    TypeError
  );

  const hugeLenProxy = new Proxy([], {
    get(target, prop, receiver) {
      if (prop === 'length') return 1_000_000;
      return Reflect.get(target, prop, receiver);
    },
  });
  await assert.rejects(
    runWithConcurrency(hugeLenProxy, 2, async () => 1),
    RangeError
  );

  const throwingItemArr = ['ok'];
  Object.defineProperty(throwingItemArr, 1, {
    enumerable: true,
    get() {
      throw new RangeError('boom-elem');
    },
  });
  let startedBeforeGetterError = 0;
  await assert.rejects(
    runWithConcurrency(throwingItemArr, 2, async () => {
      startedBeforeGetterError += 1;
      return 1;
    }),
    TypeError
  );
  assert.equal(startedBeforeGetterError, 0);

  let pulledAfterError = 0;
  let siblingSettled = false;
  await assert.rejects(
    runWithConcurrency([0, 1, 2, 3, 4], 2, async item => {
      pulledAfterError += 1;
      if (item === 0) throw new Error('worker-boom');
      await new Promise(resolve => setTimeout(resolve, 20));
      siblingSettled = true;
      return item;
    }),
    /worker-boom/
  );
  assert.equal(siblingSettled, true);
  assert.equal(pulledAfterError, 2);
});
