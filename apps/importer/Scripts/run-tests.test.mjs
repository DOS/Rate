import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { EXTRA_SCRIPTS, buildPlan, discoverTests, modeOf } from './run-tests.mjs';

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
