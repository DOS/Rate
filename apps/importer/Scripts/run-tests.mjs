#!/usr/bin/env node
/**
 * Runs the importer's tests (DOS/Rate#2600). Every `*.test.ts` under `src/` is discovered, so a
 * PR that adds a test never edits `package.json` and a merge cannot drop one from the run.
 *
 * Each file runs in its own process, in sorted order, as the old hand-chained script did:
 * - a file that imports `node:test` runs under `tsx --test`;
 * - an older script-style file (plain asserts at module level) runs under `tsx`.
 * `EXTRA_SCRIPTS` lists the few suites whose names do not end in `.test.ts`.
 *
 * A file that exits 0 must also have run to its end (DOS/Rate#2911): a script-style file ends by
 * printing its own completion line (e.g. `console.log('✅ paging suite passed')`) as the last
 * "passed" / ✅ line it prints, and a `node:test` file must print its test summary. A file
 * without that evidence fails, so an early `exit 0` (a promise that never settles) cannot pass.
 * Rule and details: scripts/lib/test-completion.mjs.
 *
 * Every file runs even after a failure; the summary names each failing file and the run exits 1.
 *
 * Usage (from apps/importer):
 *   pnpm test                 run everything
 *   pnpm test -- <substring>  run the files whose path contains the substring
 *   node Scripts/run-tests.mjs --list   print the files and their mode, run nothing
 */
import { spawnSync } from 'node:child_process';
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { importsNodeTest, incompleteReason } from '../../../scripts/lib/test-completion.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

/** Suites that are not named `*.test.ts` (script style, run under plain `tsx`). */
export const EXTRA_SCRIPTS = [
  'src/shopee/test-review-analyzer.ts',
  'src/shopee/test-ai-enricher.ts',
];

/** The runner's own test, run with `node --test`. */
const SELF_TESTS = ['Scripts/run-tests.test.mjs'];

/** Every `*.test.ts` under `dir`, as sorted POSIX paths relative to `base`. */
export function discoverTests(base = root, dir = 'src') {
  const found = [];
  const walk = rel => {
    for (const entry of readdirSync(path.join(base, rel), { withFileTypes: true })) {
      if (entry.name === 'node_modules' || entry.name.startsWith('.')) continue;
      const next = `${rel}/${entry.name}`;
      if (entry.isDirectory()) walk(next);
      else if (entry.name.endsWith('.test.ts')) found.push(next);
    }
  };
  walk(dir);
  return found.sort();
}

/** `node-test` when the source imports `node:test`, else `script`. */
export function modeOf(source) {
  return /(?:from\s*|import\s*\(\s*|require\s*\(\s*|import\s+)['"]node:test['"]/.test(source)
    ? 'node-test'
    : 'script';
}

/** The ordered run plan: `{ file, command, args }` for each suite. */
export function buildPlan(base = root) {
  const plan = discoverTests(base).map(file => ({
    file,
    mode: modeOf(readFileSync(path.join(base, file), 'utf8')),
  }));
  for (const file of EXTRA_SCRIPTS) plan.push({ file, mode: 'script' });
  for (const file of SELF_TESTS) plan.push({ file, mode: 'plain-node-test' });
  return plan.map(({ file, mode }) =>
    mode === 'plain-node-test'
      ? { file, mode, command: process.execPath, args: ['--test', file] }
      : { file, mode, command: 'tsx', args: mode === 'node-test' ? ['--test', file] : [file] }
  );
}

function main(argv) {
  const list = argv.includes('--list');
  const filters = argv.filter(arg => !arg.startsWith('--'));
  const plan = buildPlan().filter(
    step => filters.length === 0 || filters.some(f => step.file.includes(f))
  );
  if (plan.length === 0) {
    console.error(`no test file matches ${JSON.stringify(filters)}`);
    return 1;
  }
  if (list) {
    for (const step of plan) console.log(`${step.mode}\t${step.file}`);
    console.log(`${plan.length} file(s)`);
    return 0;
  }
  const failed = [];
  plan.forEach((step, index) => {
    console.log(`\n==> [${index + 1}/${plan.length}] ${step.file}`);
    // Piped and relayed, not inherited: the output is read for the completion line below.
    const result = spawnSync(step.command, step.args, {
      cwd: root,
      stdio: ['inherit', 'pipe', 'pipe'],
      encoding: 'utf8',
      maxBuffer: 512 * 1024 * 1024,
    });
    if (result.stdout) process.stdout.write(result.stdout);
    if (result.stderr) process.stderr.write(result.stderr);
    if (result.status !== 0) {
      failed.push(step.file);
      console.error(
        `==> FAIL ${step.file}${result.error ? ` (${result.error.message})` : ` (exit ${result.status ?? result.signal})`}`
      );
      return;
    }
    if (step.mode === 'plain-node-test') return;
    const source = readFileSync(path.join(root, step.file), 'utf8');
    const reason = incompleteReason({
      source,
      streams: [result.stdout ?? '', result.stderr ?? ''],
      nodeTest: importsNodeTest(source),
    });
    if (reason) {
      failed.push(step.file);
      console.error(`==> FAIL ${step.file} ${reason}`);
    }
  });
  if (failed.length > 0) {
    console.error(`\n${failed.length} of ${plan.length} test file(s) failed:`);
    for (const file of failed) console.error(`  - ${file}`);
    return 1;
  }
  console.log(`\nAll ${plan.length} test file(s) passed.`);
  return 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exit(main(process.argv.slice(2)));
}
