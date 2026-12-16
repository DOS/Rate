import assert from 'node:assert/strict';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  unlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  discoverTestBases,
  parseCliArgs,
  resolveTscCli,
  sharedDataBuildReason,
} from './run-tests.mjs';

const THIS_DIR = path.dirname(fileURLToPath(import.meta.url));
const PKG_ROOT = path.resolve(THIS_DIR, '..');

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

test('discoverTestBases and sharedDataBuildReason detect missing outputs, stale mtimes, and deleted source files', () => {
  const tmp = mkdtempSync(path.join(os.tmpdir(), 'shared-data-runner-'));
  try {
    mkdirSync(path.join(tmp, 'src', '__tests__'), { recursive: true });
    mkdirSync(path.join(tmp, 'src', 'rules'), { recursive: true });
    writeFileSync(path.join(tmp, 'package.json'), '{}\n');
    writeFileSync(path.join(tmp, 'tsconfig.json'), '{}\n');
    writeFileSync(path.join(tmp, 'src', 'index.ts'), 'export const x = 1;\n');
    writeFileSync(path.join(tmp, 'src', 'server.ts'), 'export const s = 1;\n');
    writeFileSync(
      path.join(tmp, 'src', 'rules', 'index.ts'),
      'export * from "./price-limits.js";\n'
    );
    writeFileSync(
      path.join(tmp, 'src', 'rules', 'price-limits.ts'),
      'export const LIMIT = 10;\n'
    );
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
    assert.match(sharedDataBuildReason(tmp) ?? '', /is missing$/);

    mkdirSync(path.join(tmp, 'dist', '__tests__'), { recursive: true });
    mkdirSync(path.join(tmp, 'dist', 'rules'), { recursive: true });
    for (const rel of [
      'dist/index.js',
      'dist/server.js',
      'dist/rules/index.js',
      'dist/rules/price-limits.js',
      'dist/__tests__/alpha.test.js',
      'dist/__tests__/timing.js',
    ]) {
      writeFileSync(path.join(tmp, rel), 'export {};\n');
    }
    assert.equal(
      sharedDataBuildReason(tmp),
      path.join('dist', '__tests__', 'beta.test.js') + ' is missing'
    );
    assert.equal(
      sharedDataBuildReason(tmp, { ifMissingOnly: true }),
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
      'src/server.ts',
      'src/rules/index.ts',
      'src/rules/price-limits.ts',
      'src/__tests__/alpha.test.ts',
      'src/__tests__/beta.test.ts',
      'src/__tests__/timing.ts',
    ]) {
      utimesSync(path.join(tmp, rel), tOld, tOld);
    }
    for (const rel of [
      'dist/index.js',
      'dist/server.js',
      'dist/rules/index.js',
      'dist/rules/price-limits.js',
      'dist/__tests__/alpha.test.js',
      'dist/__tests__/beta.test.js',
      'dist/__tests__/timing.js',
    ]) {
      utimesSync(path.join(tmp, rel), tNew, tNew);
    }

    assert.equal(sharedDataBuildReason(tmp), null);

    // Touch a source file after dist: default mode detects staleness, --if-missing skips mtime check.
    const tLater = new Date('2026-12-16T10:10:00Z');
    utimesSync(path.join(tmp, 'src', 'index.ts'), tLater, tLater);
    assert.match(sharedDataBuildReason(tmp) ?? '', /index\.ts is newer than dist/);
    assert.equal(sharedDataBuildReason(tmp, { ifMissingOnly: true }), null);

    // Reset mtime, then delete an imported source file without touching surviving files:
    // default mode invalidates dist because dist/rules/price-limits.js has no matching source file.
    utimesSync(path.join(tmp, 'src', 'index.ts'), tOld, tOld);
    assert.equal(sharedDataBuildReason(tmp), null);
    unlinkSync(path.join(tmp, 'src', 'rules', 'price-limits.ts'));
    assert.match(
      sharedDataBuildReason(tmp) ?? '',
      /price-limits\.js has no matching source file$/
    );
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('resolveTscCli resolves the compiler via exported typescript/package.json manifest', () => {
  // Fixture testing strict TypeScript 7 exports map that blocks ./bin/tsc direct subpath resolution.
  const tmp = mkdtempSync(path.join(os.tmpdir(), 'shared-data-tsc-resolve-'));
  try {
    const tsDir = path.join(tmp, 'node_modules', 'typescript');
    mkdirSync(path.join(tsDir, 'bin'), { recursive: true });
    writeFileSync(path.join(tmp, 'package.json'), '{"name":"fixture"}\n');
    writeFileSync(
      path.join(tsDir, 'package.json'),
      JSON.stringify({
        name: 'typescript',
        version: '7.0.2',
        exports: { './package.json': './package.json' },
        bin: { tsc: './bin/tsc' },
      })
    );
    writeFileSync(path.join(tsDir, 'bin', 'tsc'), '#!/usr/bin/env node\n');

    const resolved = resolveTscCli(tmp);
    assert.equal(
      realpathSync(resolved),
      realpathSync(path.join(tsDir, 'bin', 'tsc'))
    );
    assert.equal(existsSync(resolved), true);

    // Reject a bin path that escapes the typescript package directory.
    writeFileSync(
      path.join(tsDir, 'package.json'),
      JSON.stringify({
        name: 'typescript',
        version: '7.0.2',
        exports: { './package.json': './package.json' },
        bin: { tsc: '../../outside.js' },
      })
    );
    assert.throws(() => resolveTscCli(tmp), /escapes package directory/);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }

  // Also test against the real package TypeScript installation when node_modules is present.
  if (existsSync(path.join(PKG_ROOT, 'node_modules', 'typescript'))) {
    const realTsc = resolveTscCli(PKG_ROOT);
    assert.equal(existsSync(realTsc), true);
  }
});
