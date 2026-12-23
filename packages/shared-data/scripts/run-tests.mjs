#!/usr/bin/env node
// Runs compiled @repo/shared-data tests under dist/__tests__/*.test.js,
// invoking tsc first only when dist outputs are missing, orphaned by a deleted
// source module, or older than src/, package.json, or tsconfig.json
// (DOS/Rate#4181).

import { spawnSync } from 'node:child_process';
import {
  existsSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
} from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const THIS_FILE = fileURLToPath(import.meta.url);
const DEFAULT_PKG_ROOT = path.resolve(path.dirname(THIS_FILE), '..');
const CONTROL_CHAR_RE = /[\u0000-\u001F\u007F-\u009F]/;
const MAX_WALK_DEPTH = 16;

function hasLoneSurrogate(str) {
  for (let i = 0; i < str.length; i += 1) {
    const code = str.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = i + 1 < str.length ? str.charCodeAt(i + 1) : 0;
      if (next < 0xdc00 || next > 0xdfff) return true;
      i += 1;
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      return true;
    }
  }
  return false;
}

function isSafeString(value, maxLen = 512) {
  return (
    typeof value === 'string' &&
    value.length > 0 &&
    value.length <= maxLen &&
    !CONTROL_CHAR_RE.test(value) &&
    !hasLoneSurrogate(value)
  );
}

function toPosixRel(rootDir, targetPath) {
  return path.relative(rootDir, targetPath).split(path.sep).join('/');
}

export function parseCliArgs(argv) {
  if (!Array.isArray(argv)) {
    throw new TypeError('argv must be an array of strings');
  }
  const len = argv.length;
  if (!Number.isSafeInteger(len) || len < 0 || len > 32) {
    throw new TypeError('argv must be a valid array');
  }
  let ifMissingOnly = false;
  for (let i = 0; i < len; i += 1) {
    const desc = Object.getOwnPropertyDescriptor(argv, i);
    if (!desc || !Object.prototype.hasOwnProperty.call(desc, 'value')) {
      throw new TypeError('argv entries must be plain string values');
    }
    const arg = desc.value;
    if (typeof arg !== 'string') {
      throw new TypeError('argv entries must be strings');
    }
    if (CONTROL_CHAR_RE.test(arg) || hasLoneSurrogate(arg)) {
      throw new Error(
        'CLI arguments must not contain control characters or lone surrogates'
      );
    }
    if (arg === '--') continue;
    if (arg === '--if-missing') {
      ifMissingOnly = true;
    } else {
      throw new Error(`unknown argument: ${arg}`);
    }
  }
  return { ifMissingOnly };
}

export function discoverTestRelPaths(root = DEFAULT_PKG_ROOT) {
  if (!isSafeString(root, 4096)) {
    throw new TypeError('package root must be a valid path string');
  }
  const srcDir = path.join(root, 'src');
  if (!existsSync(srcDir)) {
    throw new Error(`missing src directory: ${srcDir}`);
  }
  const testFiles = collectFiles(
    srcDir,
    (name, full) =>
      path.basename(path.dirname(full)) === '__tests__' &&
      name.endsWith('.test.ts') &&
      !name.endsWith('.d.test.ts')
  );
  const relJsPaths = testFiles.map(
    (full) => `${toPosixRel(srcDir, full).slice(0, -'.ts'.length)}.js`
  );
  relJsPaths.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  if (relJsPaths.length === 0) {
    throw new Error(`no *.test.ts files found under ${srcDir}`);
  }
  return relJsPaths;
}

export function discoverTestBases(root = DEFAULT_PKG_ROOT) {
  if (!isSafeString(root, 4096)) {
    throw new TypeError('package root must be a valid path string');
  }
  const testsDir = path.join(root, 'src', '__tests__');
  if (!existsSync(testsDir)) {
    throw new Error(`missing tests directory: ${testsDir}`);
  }
  const bases = [];
  for (const entry of readdirSync(testsDir, { withFileTypes: true })) {
    if (!entry.isFile() || !isSafeString(entry.name, 255)) continue;
    if (entry.name.endsWith('.test.ts') && !entry.name.endsWith('.d.test.ts')) {
      bases.push(entry.name.slice(0, -'.test.ts'.length));
    }
  }
  bases.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  if (bases.length === 0) {
    throw new Error(`no *.test.ts files found in ${testsDir}`);
  }
  return bases;
}

function collectFiles(baseDir, predicate) {
  const found = [];
  if (!existsSync(baseDir)) return found;
  const walk = (dir, depth) => {
    if (depth > MAX_WALK_DEPTH) {
      throw new RangeError(`directory depth exceeded ${MAX_WALK_DEPTH}`);
    }
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (!isSafeString(entry.name, 255)) continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full, depth + 1);
      else if (entry.isFile() && predicate(entry.name, full)) found.push(full);
    }
  };
  walk(baseDir, 0);
  return found;
}

export function sharedDataBuildReason(
  root = DEFAULT_PKG_ROOT,
  { ifMissingOnly = false } = {}
) {
  if (!isSafeString(root, 4096)) {
    throw new TypeError('package root must be a valid path string');
  }
  if (typeof ifMissingOnly !== 'boolean') {
    throw new TypeError('ifMissingOnly must be a boolean');
  }
  const srcDir = path.join(root, 'src');
  const distDir = path.join(root, 'dist');
  const testBases = discoverTestBases(root);

  const srcTsFiles = collectFiles(
    srcDir,
    (name) => name.endsWith('.ts') && !name.endsWith('.d.ts')
  );
  const expectedRelOutputs = new Set([
    'index.js',
    ...testBases.map((base) => `__tests__/${base}.test.js`),
  ]);
  // Include exported package subpaths whenever their source entrypoints exist,
  // plus every compiled .ts module under src/.
  for (const sub of ['origin/product-origin-attestation', 'rules/index', 'server']) {
    if (existsSync(path.join(srcDir, `${sub}.ts`))) {
      expectedRelOutputs.add(`${sub}.js`);
    }
  }
  for (const srcFile of srcTsFiles) {
    const relNoExt = toPosixRel(srcDir, srcFile).slice(0, -'.ts'.length);
    expectedRelOutputs.add(`${relNoExt}.js`);
  }

  let oldestOutputMtime = Infinity;
  for (const relJs of [...expectedRelOutputs].sort()) {
    const outPath = path.join(distDir, ...relJs.split('/'));
    if (!existsSync(outPath)) {
      return `${path.relative(root, outPath)} is missing`;
    }
    const mtimeMs = statSync(outPath).mtimeMs;
    if (!Number.isFinite(mtimeMs)) {
      return `${path.relative(root, outPath)} has invalid mtime`;
    }
    if (mtimeMs < oldestOutputMtime) oldestOutputMtime = mtimeMs;
  }

  if (ifMissingOnly) return null;

  // Detect deleted or renamed .ts source modules: any emitted dist/**/*.js
  // without a matching src/**/*.ts invalidates dist so stale imports cannot pass.
  const distJsFiles = collectFiles(distDir, (name) => name.endsWith('.js'));
  for (const distJs of distJsFiles) {
    const relJs = toPosixRel(distDir, distJs);
    const matchingSrc = path.join(
      srcDir,
      ...`${relJs.slice(0, -'.js'.length)}.ts`.split('/')
    );
    if (!existsSync(matchingSrc)) {
      return `${path.relative(root, distJs)} has no matching source file`;
    }
  }

  let newest = null;
  const consider = (file) => {
    const at = statSync(file).mtimeMs;
    if (
      Number.isFinite(at) &&
      at > oldestOutputMtime &&
      (!newest || at > newest.at)
    ) {
      newest = { file, at };
    }
  };
  for (const file of collectFiles(srcDir, () => true)) {
    consider(file);
  }
  for (const cfg of ['package.json', 'tsconfig.json']) {
    const cfgPath = path.join(root, cfg);
    if (existsSync(cfgPath)) consider(cfgPath);
  }
  return newest ? `${path.relative(root, newest.file)} is newer than dist` : null;
}

export function resolveTscCli(root = DEFAULT_PKG_ROOT) {
  if (!isSafeString(root, 4096)) {
    throw new TypeError('package root must be a valid path string');
  }
  const req = createRequire(path.join(root, 'package.json'));
  // TypeScript 7 exports `./package.json` and restricts `./bin/tsc` in its
  // package exports map; resolve the manifest first and read `bin.tsc`.
  const tsPkgPath = req.resolve('typescript/package.json');
  const tsPkg = JSON.parse(readFileSync(tsPkgPath, 'utf8'));
  const binRel =
    typeof tsPkg.bin === 'string'
      ? tsPkg.bin
      : tsPkg.bin && typeof tsPkg.bin === 'object'
        ? tsPkg.bin.tsc
        : null;
  if (!isSafeString(binRel, 512)) {
    throw new Error(
      `typescript/package.json at ${tsPkgPath} does not declare a valid tsc bin path`
    );
  }
  const tsPkgDir = path.dirname(tsPkgPath);
  const resolved = path.resolve(tsPkgDir, binRel);
  if (
    resolved !== tsPkgDir &&
    !resolved.startsWith(`${tsPkgDir}${path.sep}`)
  ) {
    throw new Error(
      `typescript/package.json tsc bin escapes package directory: ${binRel}`
    );
  }
  if (!existsSync(resolved)) {
    throw new Error(`resolved tsc CLI does not exist: ${resolved}`);
  }
  return resolved;
}

function runMain() {
  const { ifMissingOnly } = parseCliArgs(process.argv.slice(2));
  const reason = sharedDataBuildReason(DEFAULT_PKG_ROOT, { ifMissingOnly });
  if (reason !== null) {
    console.log(`[@repo/shared-data] Building dist (${reason})...`);
    const tscCli = resolveTscCli(DEFAULT_PKG_ROOT);
    rmSync(path.join(DEFAULT_PKG_ROOT, 'dist'), {
      recursive: true,
      force: true,
    });
    const build = spawnSync(
      process.execPath,
      [tscCli, '-p', path.join(DEFAULT_PKG_ROOT, 'tsconfig.json')],
      { cwd: DEFAULT_PKG_ROOT, stdio: 'inherit' }
    );
    if (build.error) throw build.error;
    if (build.signal) {
      console.error(
        `[@repo/shared-data] tsc build killed by signal ${build.signal}`
      );
      process.exit(1);
    }
    if (build.status !== 0) {
      process.exit(build.status ?? 1);
    }
  }

  const testRelPaths = discoverTestRelPaths(DEFAULT_PKG_ROOT);
  for (const relJs of testRelPaths) {
    const compiledTest = path.join(
      DEFAULT_PKG_ROOT,
      'dist',
      ...relJs.split('/')
    );
    const res = spawnSync(process.execPath, [compiledTest], {
      cwd: DEFAULT_PKG_ROOT,
      stdio: 'inherit',
    });
    if (res.error) throw res.error;
    if (res.signal) {
      console.error(
        `[@repo/shared-data] test ${relJs} killed by signal ${res.signal}`
      );
      process.exit(1);
    }
    if (res.status !== 0) {
      process.exit(res.status ?? 1);
    }
  }
}

const isEntrypoint =
  typeof process.argv[1] === 'string' &&
  pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url;

if (isEntrypoint) {
  runMain();
}
