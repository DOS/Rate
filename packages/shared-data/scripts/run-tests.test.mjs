import assert from 'node:assert/strict';
import {
  mkdirSync,
  mkdtempSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import {
  discoverTestBases,
  parseCliArgs,
  sharedDataBuildReason,
} from './run-tests.mjs';

test('parseCliArgs accepts [] and --if-missing while rejecting invalid flags, getters, and control chars', () => {
  assert.deepEqual(parseCliArgs([]), { ifMissingOnly: false });
  assert.deepEqual(parseCliArgs(['--if-missing']), { ifMissingOnly: true });
  assert.deepEqual(parseCliArgs(['--', '--if-missing']), {
    ifMissingOnly: true,
  });

  assert.throws(() => parseCliArgs(null), TypeError);
  const sparse = [];
  sparse[1] = '--if-missing';
  assert.throws(() => parseCliArgs(sparse), TypeError);
  const withGetter = [];
  Object.defineProperty(withGetter, 0, {
    enumerable: true,
    get() {
      return '--if-missing';
    },
  });
  assert.throws(() => parseCliArgs(withGetter), TypeError);
  assert.throws(() => parseCliArgs(['--unknown']), /unknown argument/);
  assert.throws(
    () => parseCliArgs(['--if-missing\u0000']),
    /control characters or lone surrogates/
  );
  assert.throws(
    () => parseCliArgs(['--if-missing\uD800']),
    /control characters or lone surrogates/
  );
});

test('discoverTestBases and sharedDataBuildReason detect missing or stale dist outputs accurately', () => {
  const tmp = mkdtempSync(path.join(os.tmpdir(), 'shared-data-runner-'));
  try {
    mkdirSync(path.join(tmp, 'src', '__tests__'), { recursive: true });
    writeFileSync(path.join(tmp, 'package.json'), '{}\n');
    writeFileSync(path.join(tmp, 'tsconfig.json'), '{}\n');
    writeFileSync(path.join(tmp, 'src', 'index.ts'), 'export const x = 1;\n');
    writeFileSync(
      path.join(tmp, 'src', '__tests__', 'beta.test.ts'),
      'export {};\n'
    );
    writeFileSync(
      path.join(tmp, 'src', '__tests__', 'alpha.test.ts'),
      'export {};\n'
    );
    writeFileSync(
      path.join(tmp, 'src', '__tests__', 'timing.ts'),
      'export {};\n'
    );

    assert.deepEqual(discoverTestBases(tmp), ['alpha', 'beta']);
    assert.equal(sharedDataBuildReason(tmp), 'dist/index.js is missing');

    mkdirSync(path.join(tmp, 'dist', '__tests__'), { recursive: true });
    writeFileSync(path.join(tmp, 'dist', 'index.js'), 'export const x = 1;\n');
    writeFileSync(
      path.join(tmp, 'dist', '__tests__', 'alpha.test.js'),
      'export {};\n'
    );
    assert.equal(
      sharedDataBuildReason(tmp),
      path.join('dist', '__tests__', 'beta.test.js') + ' is missing'
    );

    writeFileSync(
      path.join(tmp, 'dist', '__tests__', 'beta.test.js'),
      'export {};\n'
    );

    const tOld = new Date('2026-12-16T10:00:00Z');
    const tNew = new Date('2026-12-16T10:05:00Z');
    for (const rel of [
      'package.json',
      'tsconfig.json',
      'src/index.ts',
      'src/__tests__/alpha.test.ts',
      'src/__tests__/beta.test.ts',
      'src/__tests__/timing.ts',
    ]) {
      utimesSync(path.join(tmp, rel), tOld, tOld);
    }
    for (const rel of [
      'dist/index.js',
      'dist/__tests__/alpha.test.js',
      'dist/__tests__/beta.test.js',
    ]) {
      utimesSync(path.join(tmp, rel), tNew, tNew);
    }

    assert.equal(sharedDataBuildReason(tmp), null);

    // Touch a source file after dist: default mode detects staleness, --if-missing skips mtime check.
    const tLater = new Date('2026-12-16T10:10:00Z');
    utimesSync(path.join(tmp, 'src', 'index.ts'), tLater, tLater);
    assert.match(sharedDataBuildReason(tmp) ?? '', /index\.ts is newer than dist/);
    assert.equal(
      sharedDataBuildReason(tmp, { ifMissingOnly: true }),
      null
    );
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});
