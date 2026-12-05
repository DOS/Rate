#!/usr/bin/env node
// Runs every unit test of apps/web: each `src/**/__tests__/*.test.ts(x)` file in
// its own `tsx` process (DOS/Rate#2218). The list used to be hand-written in the
// `test` script of package.json, so every PR that added a test edited the same
// line and conflicted with the others.
//
//   pnpm --filter @repo/web test              run every test
//   pnpm --filter @repo/web test -- seo plural   only files whose path contains a word
//   pnpm --filter @repo/web test -- --list    print the discovered files and stop
//
// e2e specs live in `e2e/` (Playwright) and are never picked up here.
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { dirname, join, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const webRoot = join(dirname(fileURLToPath(import.meta.url)), '..');
const srcRoot = join(webRoot, 'src');
const sharedDataRoot = join(webRoot, '..', '..', 'packages', 'shared-data');
const TEST_FILE_RE = /\.test\.tsx?$/;
const out = (text) => process.stdout.write(`${text}\n`);

/** `src/**\/__tests__/*.test.ts(x)` under apps/web, as sorted posix paths. */
export function discoverUnitTests(root = srcRoot) {
  const found = [];
  const walk = (dir, inTests) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name);
      if (entry.isDirectory()) {
        if (entry.name === 'node_modules') continue;
        walk(full, inTests || entry.name === '__tests__');
      } else if (inTests && TEST_FILE_RE.test(entry.name)) {
        found.push(relative(webRoot, full).split(sep).join('/'));
      }
    }
  };
  walk(root, false);
  return found.sort();
}

/**
 * The line a test file prints when it has run to the end: the first string of
 * the last `console.log/warn/info(...)` in the source that says "passed" or
 * carries a ✅ or 🎉, cut
 * at its first `${`. A test whose last promise never settles makes Node exit
 * with code 0 before this line (DOS/Rate#2909: a stub that never answered, with
 * only an unref'd timer left, ended the process silently and skipped 6,500
 * lines of assertions). `null` when the source has no such line.
 */
export function completionMarker(source) {
  const call =
    /console\.(?:log|warn|info)\(\s*(['"`])((?:\\[\s\S]|(?!\1)[^\\])*)\1/g;
  let marker = null;
  for (const m of source.matchAll(call)) {
    if (!/passed|✅|🎉/iu.test(m[2])) continue;
    const text = m[2]
      .split('${')[0]
      .replace(/\\(['"`\\])/g, '$1')
      .trim();
    if (text.length >= 8) marker = text;
  }
  return marker;
}

/**
 * Why `packages/shared-data/dist` needs a rebuild, or `null` when it is fresh
 * (DOS/Rate#2378). dist is gitignored and the tests import `@repo/shared-data`
 * from it, so a checkout whose dist predates a shared-data change fails with
 * missing exports. Stale = dist missing, or any file under `src/` (or the
 * package's `tsconfig.json` / `package.json`) newer than `dist/index.js`.
 * A stat walk: milliseconds when fresh.
 */
export function sharedDataStaleReason(root = sharedDataRoot) {
  const marker = join(root, 'dist', 'index.js');
  if (!existsSync(marker)) return 'dist/index.js is missing';
  const builtAt = statSync(marker).mtimeMs;
  let newest = null;
  const consider = (file) => {
    const at = statSync(file).mtimeMs;
    if (at > builtAt && (!newest || at > newest.at)) newest = { file, at };
  };
  const walk = (dir) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else consider(full);
    }
  };
  if (existsSync(join(root, 'src'))) walk(join(root, 'src'));
  for (const name of ['tsconfig.json', 'package.json']) {
    if (existsSync(join(root, name))) consider(join(root, name));
  }
  return newest ? `${relative(root, newest.file)} is newer than dist` : null;
}

/**
 * Runs pnpm in apps/web with inherited stdio. `pnpm test` exposes the pnpm
 * entry file as npm_execpath, which runs under the current node; otherwise the
 * `pnpm` on PATH is used, through `sh` when it is a shim without a shebang
 * (ENOEXEC when spawned directly).
 */
function runPnpm(args, { piped = false } = {}) {
  // `piped`: the child writes to pipes this process relays, never straight to
  // our stdout/stderr. When those are files (`npm test > log`, nohup, a CI
  // redirect) Node writes them with `fs.writeSync`, which reads `error` off an
  // internal object, so a test that pollutes `Object.prototype` kills itself
  // on its first log line (DOS/Rate#2863). A pipe has no such path.
  const options = piped
    ? {
        cwd: webRoot,
        stdio: ['inherit', 'pipe', 'pipe'],
        maxBuffer: 512 * 1024 * 1024,
      }
    : { cwd: webRoot, stdio: 'inherit' };
  const entry = process.env.npm_execpath;
  if (entry && /pnpm/i.test(entry) && /\.[cm]?js$/.test(entry)) {
    return spawnSync(process.execPath, [entry, ...args], options);
  }
  const direct = spawnSync('pnpm', args, options);
  if (direct.error?.code !== 'ENOEXEC') return direct;
  const quoted = args.map((a) => `'${a.replaceAll("'", "'\\''")}'`).join(' ');
  return spawnSync('sh', ['-c', `pnpm ${quoted}`], options);
}

function main(argv) {
  const list = argv.includes('--list');
  const filters = argv.filter((a) => !a.startsWith('--'));
  const all = discoverUnitTests();
  if (all.length === 0) {
    console.error('No unit tests found under src/**/__tests__.');
    return 1;
  }
  const files =
    filters.length > 0
      ? all.filter((f) => filters.some((word) => f.includes(word)))
      : all;
  if (list) {
    out(files.join('\n'));
    return 0;
  }
  if (files.length === 0) {
    console.error(`No unit test matches: ${filters.join(', ')}`);
    return 1;
  }

  const stale = sharedDataStaleReason();
  if (stale) {
    out(`@repo/shared-data dist is stale (${stale}); rebuilding it first.`);
    const build = runPnpm(['--filter', '@repo/shared-data', 'build']);
    if (build.status !== 0) {
      console.error(
        'Could not rebuild @repo/shared-data; fix the build above or run ' +
          '`pnpm --filter @repo/shared-data build` and retry.'
      );
      return 1;
    }
  }

  const failed = [];
  for (const [index, file] of files.entries()) {
    out(`\n[${index + 1}/${files.length}] ${file}`);
    // tsx lives in @repo/crawlers; its cwd is apps/importer, hence ../web.
    const result = runPnpm(
      [
        '--filter',
        '@repo/crawlers',
        'exec',
        'tsx',
        '--tsconfig',
        '../web/tsconfig.test.json',
        `../web/${file}`,
      ],
      { piped: true }
    );
    if (result.stdout?.length) process.stdout.write(result.stdout);
    if (result.stderr?.length) process.stderr.write(result.stderr);
    if (result.error)
      console.error(`could not start pnpm: ${result.error.message}`);
    if (result.status !== 0) {
      failed.push(file);
      continue;
    }
    const marker = completionMarker(readFileSync(join(webRoot, file), 'utf8'));
    const printed = `${result.stdout ?? ''}${result.stderr ?? ''}`;
    if (marker && !printed.includes(marker)) {
      console.error(
        `${file} exited 0 without printing its completion line "${marker}": ` +
          'a promise never settled and Node left early, so later assertions did not run.'
      );
      failed.push(file);
    }
  }

  if (failed.length > 0) {
    console.error(`\n${failed.length} of ${files.length} unit tests failed:`);
    for (const file of failed) console.error(`  ${file}`);
    return 1;
  }
  out(`\nAll ${files.length} unit tests passed.`);
  return 0;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  process.exit(main(process.argv.slice(2)));
}
