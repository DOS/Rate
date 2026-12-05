import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { completionLine, importsNodeTest } from '../../../scripts/lib/test-completion.mjs';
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
