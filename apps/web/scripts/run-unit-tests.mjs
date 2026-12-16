#!/usr/bin/env node
// Runs every unit test of apps/web: each `src/**/__tests__/*.test.ts(x)` file in
// its own `tsx` process (DOS/Rate#2218). The list used to be hand-written in the
// `test` script of package.json, so every PR that added a test edited the same
// line and conflicted with the others.
//
//   pnpm --filter @repo/web test                    run every test (auto concurrency)
//   pnpm --filter @repo/web test -- --concurrency=1 run sequentially
//   pnpm --filter @repo/web test -- seo plural      only files whose path contains a word
//   pnpm --filter @repo/web test -- --list          print the discovered files and stop
//
// A file that exits 0 must also have run to its end (DOS/Rate#2909, #2911): a
// script-style file ends by printing its own completion line, e.g.
// `console.log('✅ place seo suite passed');`, as the last "passed" / ✅ line it
// prints; a `node:test` file must print its test summary. The runner fails a
// file without that evidence. Rule and details: scripts/lib/test-completion.mjs.
//
// e2e specs live in `e2e/` (Playwright) and are never picked up here.
import { constants as bufferConstants } from 'node:buffer';
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { createRequire } from 'node:module';
import { availableParallelism } from 'node:os';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  completionLine,
  importsNodeTest,
  incompleteReason,
  truncateSafe,
} from '../../../scripts/lib/test-completion.mjs';

const webRoot = join(dirname(fileURLToPath(import.meta.url)), '..');
const srcRoot = join(webRoot, 'src');
const importerRoot = join(webRoot, '..', 'importer');
const sharedDataRoot = join(webRoot, '..', '..', 'packages', 'shared-data');
const TEST_FILE_RE = /\.test\.tsx?$/;
const out = (text) => process.stdout.write(`${text}\n`);

const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
// eslint-disable-next-line no-control-regex
const CONTROL_CHAR_RE = /[\u0000-\u001F\u007F-\u009F]/;
// eslint-disable-next-line no-control-regex
const CONTROL_CHAR_GLOBAL_RE = /[\u0000-\u001F\u007F-\u009F]/g;
const UNSIGNED_INT_RE = /^[0-9]+$/;

const MAX_ARGS = 128;
const MAX_FILTER_COUNT = 64;
const MAX_FILTER_LENGTH = 256;
const MAX_PATH_LENGTH = 4096;
const MAX_WALK_DEPTH = 32;
const MAX_ERROR_TEXT_LENGTH = 512;
const MAX_CONCURRENCY = 32;
const DEFAULT_MAX_AUTO_CONCURRENCY = 6;
const MAX_TIMEOUT_MS = 3_600_000;
const KILL_GRACE_MS = 5_000;
const EXIT_DRAIN_GRACE_MS = 250;
const SHUTDOWN_POLL_MS = 50;
const OVERFLOW_EXCERPT_BYTES = 64 * 1024;
const MAX_ITEMS = 100_000;
const MAX_ALLOWED_BUFFER = bufferConstants.MAX_STRING_LENGTH;
const DEFAULT_MAX_BUFFER = Math.min(256 * 1024 * 1024, MAX_ALLOWED_BUFFER);
const IS_POSIX = process.platform !== 'win32';
const activeChildren = new Set();
let signalHandlersInstalled = false;
let shuttingDown = false;

function hasLoneSurrogate(value) {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = i + 1 < value.length ? value.charCodeAt(i + 1) : 0;
      if (next >= 0xdc00 && next <= 0xdfff) {
        i += 1;
      } else {
        return true;
      }
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      return true;
    }
  }
  return false;
}

function stripLoneSurrogates(value) {
  let result = '';
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = i + 1 < value.length ? value.charCodeAt(i + 1) : 0;
      if (next >= 0xdc00 && next <= 0xdfff) {
        result += value[i] + value[i + 1];
        i += 1;
      }
    } else if (code < 0xdc00 || code > 0xdfff) {
      result += value[i];
    }
  }
  return result;
}

function isSafeIntInRange(value, min, max) {
  return (
    typeof value === 'number' &&
    !Object.is(value, -0) &&
    Number.isSafeInteger(value) &&
    value >= min &&
    value <= max
  );
}

function isPlainObjectSafe(value) {
  try {
    if (value === null || typeof value !== 'object' || Array.isArray(value)) {
      return false;
    }
    const proto = Object.getPrototypeOf(value);
    return proto === Object.prototype || proto === null;
  } catch {
    return false;
  }
}

function hasForbiddenOwnKey(value) {
  try {
    for (const key of Reflect.ownKeys(value)) {
      if (typeof key === 'string' && FORBIDDEN_KEYS.has(key)) return true;
    }
    return false;
  } catch {
    return true;
  }
}

function readOwnPropSafe(obj, key) {
  try {
    if (!Object.prototype.hasOwnProperty.call(obj, key)) {
      return { ok: true, value: undefined };
    }
    return { ok: true, value: obj[key] };
  } catch {
    return { ok: false, value: undefined };
  }
}

function isSafeStringValue(value, maxLen) {
  return (
    typeof value === 'string' &&
    value.length > 0 &&
    value.length <= maxLen &&
    !CONTROL_CHAR_RE.test(value) &&
    !hasLoneSurrogate(value)
  );
}

function validateSafePath(value, label) {
  if (!isSafeStringValue(value, MAX_PATH_LENGTH)) {
    throw new TypeError(
      `${label} must be a non-empty string without control chars or lone surrogates`
    );
  }
}

/** Sanitize arbitrary error or output text for logging with surrogate-pair-safe truncation. */
export function sanitizeOutputText(value, maxLen = MAX_ERROR_TEXT_LENGTH) {
  if (!isSafeIntInRange(maxLen, 0, Number.MAX_SAFE_INTEGER)) {
    throw new RangeError(
      'sanitizeOutputText maxLen must be a safe non-negative integer'
    );
  }
  let raw = '';
  if (typeof value === 'string') {
    raw = value;
  } else if (value !== null && typeof value === 'object') {
    const msg = readOwnPropSafe(value, 'message');
    if (msg.ok && typeof msg.value === 'string') {
      raw = msg.value;
    }
  }
  if (!raw || maxLen === 0) return '';
  const cleaned = stripLoneSurrogates(raw).replace(CONTROL_CHAR_GLOBAL_RE, '');
  return truncateSafe(cleaned, maxLen);
}

/**
 * Validate a numeric CLI or runtime bound (concurrency, timeout, count, buffer).
 * Rejects -0, negative numbers, NaN, Infinity, floats, non-safe integers,
 * control chars, lone surrogates, prototype-pollution keys, and hostile objects.
 */
export function parseNumericBound(raw, options) {
  if (!isPlainObjectSafe(options) || hasForbiddenOwnKey(options)) {
    return { ok: false, error: 'invalid numeric bound options' };
  }
  const nameProp = readOwnPropSafe(options, 'name');
  const minProp = readOwnPropSafe(options, 'min');
  const maxProp = readOwnPropSafe(options, 'max');
  const fallbackProp = readOwnPropSafe(options, 'fallback');
  if (!nameProp.ok || !minProp.ok || !maxProp.ok || !fallbackProp.ok) {
    return { ok: false, error: 'numeric bound option getter threw' };
  }
  const name = isSafeStringValue(nameProp.value, 64) ? nameProp.value : 'value';
  const min = minProp.value;
  const max = maxProp.value;
  const fallback = fallbackProp.value;
  if (
    !isSafeIntInRange(min, 0, Number.MAX_SAFE_INTEGER) ||
    !isSafeIntInRange(max, min, Number.MAX_SAFE_INTEGER)
  ) {
    return { ok: false, error: `${name} bounds must be valid safe integers` };
  }
  if (raw === undefined) {
    if (fallback === null || isSafeIntInRange(fallback, min, max)) {
      return { ok: true, value: fallback };
    }
    return { ok: false, error: `${name} fallback is out of bounds` };
  }
  if (typeof raw === 'number') {
    if (!isSafeIntInRange(raw, min, max)) {
      return {
        ok: false,
        error: `${name} must be a safe integer between ${min} and ${max}`,
      };
    }
    return { ok: true, value: raw };
  }
  if (typeof raw === 'string') {
    if (
      !isSafeStringValue(raw, 32) ||
      !UNSIGNED_INT_RE.test(raw) ||
      raw.length > 16
    ) {
      return {
        ok: false,
        error: `${name} must be a base-10 integer between ${min} and ${max}`,
      };
    }
    const parsed = Number(raw);
    if (!isSafeIntInRange(parsed, min, max)) {
      return {
        ok: false,
        error: `${name} must be a safe integer between ${min} and ${max}`,
      };
    }
    return { ok: true, value: parsed };
  }
  return {
    ok: false,
    error: `${name} must be a safe integer between ${min} and ${max}`,
  };
}

/**
 * Parse and validate CLI arguments for the web unit-test runner.
 * Preserves `--list` and substring filters while rejecting malformed values,
 * control chars, null bytes, lone surrogates, and out-of-bounds numeric flags.
 */
export function parseRunnerArgs(argv) {
  let isArr = false;
  try {
    isArr = Array.isArray(argv);
  } catch {
    return { ok: false, error: 'argv must be an array' };
  }
  if (!isArr || hasForbiddenOwnKey(argv)) {
    return { ok: false, error: 'argv must be a clean array' };
  }
  let len;
  try {
    len = argv.length;
  } catch {
    return { ok: false, error: 'argv length getter threw' };
  }
  if (!isSafeIntInRange(len, 0, MAX_ARGS)) {
    return {
      ok: false,
      error: `argv length must be a safe integer between 0 and ${MAX_ARGS}`,
    };
  }

  let list = false;
  let concurrency = null;
  let timeoutMs = null;
  let optionsEnded = false;
  const filters = [];

  for (let i = 0; i < len; i += 1) {
    let arg;
    try {
      arg = argv[i];
    } catch {
      return { ok: false, error: `argv[${i}] getter threw` };
    }
    if (!isSafeStringValue(arg, MAX_FILTER_LENGTH)) {
      return {
        ok: false,
        error: `invalid CLI argument at index ${i}: expected non-empty string without control chars or lone surrogates`,
      };
    }
    if (!optionsEnded && arg === '--') {
      if (i === 0) {
        // pnpm forwards a leading `--` separator (e.g. `pnpm test -- --list`).
        continue;
      }
      optionsEnded = true;
      continue;
    }
    if (!optionsEnded && arg === '--list') {
      list = true;
      continue;
    }
    if (
      !optionsEnded &&
      (arg === '--concurrency' || arg.startsWith('--concurrency='))
    ) {
      let rawValue;
      if (arg === '--concurrency') {
        if (i + 1 >= len) {
          return { ok: false, error: '--concurrency requires a value' };
        }
        i += 1;
        try {
          rawValue = argv[i];
        } catch {
          return { ok: false, error: `argv[${i}] getter threw` };
        }
      } else {
        rawValue = arg.slice('--concurrency='.length);
      }
      const bound = parseNumericBound(rawValue, {
        name: 'concurrency',
        min: 1,
        max: MAX_CONCURRENCY,
        fallback: 1,
      });
      if (!bound.ok) return bound;
      concurrency = bound.value;
      continue;
    }
    if (
      !optionsEnded &&
      (arg === '--timeout' || arg.startsWith('--timeout='))
    ) {
      let rawValue;
      if (arg === '--timeout') {
        if (i + 1 >= len) {
          return { ok: false, error: '--timeout requires a value' };
        }
        i += 1;
        try {
          rawValue = argv[i];
        } catch {
          return { ok: false, error: `argv[${i}] getter threw` };
        }
      } else {
        rawValue = arg.slice('--timeout='.length);
      }
      const bound = parseNumericBound(rawValue, {
        name: 'timeout',
        min: 1,
        max: MAX_TIMEOUT_MS,
        fallback: null,
      });
      if (!bound.ok) return bound;
      timeoutMs = bound.value;
      continue;
    }
    if (!optionsEnded && arg.startsWith('--')) {
      return {
        ok: false,
        error: `unknown option: ${sanitizeOutputText(arg, 64)}`,
      };
    }
    if (filters.length >= MAX_FILTER_COUNT) {
      return {
        ok: false,
        error: `too many filters (maximum ${MAX_FILTER_COUNT})`,
      };
    }
    filters.push(arg);
  }

  return { ok: true, list, filters, concurrency, timeoutMs };
}

/**
 * Resolve effective worker concurrency: honors an explicit `--concurrency`
 * override, otherwise scales with host CPUs capped to avoid oversubscribing
 * local machines or destabilizing timing-sensitive unit tests.
 */
export function resolveConcurrency(
  explicit,
  cpuCount = availableParallelism()
) {
  if (explicit !== null && explicit !== undefined) {
    const bound = parseNumericBound(explicit, {
      name: 'concurrency',
      min: 1,
      max: MAX_CONCURRENCY,
      fallback: 1,
    });
    if (!bound.ok) {
      throw new RangeError(bound.error);
    }
    return bound.value;
  }
  const safeCpus = isSafeIntInRange(cpuCount, 1, Number.MAX_SAFE_INTEGER)
    ? cpuCount
    : 1;
  return Math.min(safeCpus, DEFAULT_MAX_AUTO_CONCURRENCY);
}

/**
 * Run an async worker across all items with bounded concurrency, preserving
 * input index order in the returned array. Validates and snapshots `items`
 * upfront; if a worker rejects unexpectedly, stops pulling new items, waits
 * for in-flight workers to settle, and rethrows the first error.
 */
export async function runWithConcurrency(items, concurrency, worker) {
  let isArr = false;
  try {
    isArr = Array.isArray(items);
  } catch {
    throw new TypeError('items must be an array');
  }
  if (!isArr || hasForbiddenOwnKey(items)) {
    throw new TypeError('items must be a clean array');
  }
  if (typeof worker !== 'function') {
    throw new TypeError('worker must be a function');
  }
  try {
    Reflect.ownKeys(worker);
  } catch {
    throw new TypeError('worker must be a valid function');
  }
  let len;
  try {
    len = items.length;
  } catch {
    throw new TypeError('items length getter threw');
  }
  if (!isSafeIntInRange(len, 0, MAX_ITEMS)) {
    throw new RangeError(
      `items length must be a safe integer between 0 and ${MAX_ITEMS}`
    );
  }
  const effective = resolveConcurrency(concurrency);
  const snapshot = new Array(len);
  for (let i = 0; i < len; i += 1) {
    try {
      snapshot[i] = items[i];
    } catch {
      throw new TypeError(`item getter at index ${i} threw`);
    }
  }
  if (len === 0) return [];

  const limit = Math.min(effective, len);
  const results = new Array(len);
  let nextIndex = 0;
  let aborted = false;
  let hasError = false;
  let firstError;

  const runWorker = async () => {
    while (!aborted && nextIndex < len) {
      const current = nextIndex;
      nextIndex += 1;
      try {
        results[current] = await worker(snapshot[current], current);
      } catch (err) {
        if (!hasError) {
          hasError = true;
          firstError = err;
        }
        aborted = true;
        return;
      }
    }
  };

  await Promise.allSettled(Array.from({ length: limit }, () => runWorker()));
  if (hasError) throw firstError;
  return results;
}

/** Filter discovered test paths safely against validated substring filters. */
export function filterTestFiles(files, filters) {
  let filesIsArr = false;
  let filtersIsArr = false;
  try {
    filesIsArr = Array.isArray(files);
    filtersIsArr = Array.isArray(filters);
  } catch {
    throw new TypeError('files and filters must be arrays');
  }
  if (
    !filesIsArr ||
    !filtersIsArr ||
    hasForbiddenOwnKey(files) ||
    hasForbiddenOwnKey(filters)
  ) {
    throw new TypeError('files and filters must be clean arrays');
  }
  let filesLen;
  let filtersLen;
  try {
    filesLen = files.length;
    filtersLen = filters.length;
  } catch {
    throw new TypeError('files or filters length getter threw');
  }
  if (
    !isSafeIntInRange(filesLen, 0, 100_000) ||
    !isSafeIntInRange(filtersLen, 0, MAX_FILTER_COUNT)
  ) {
    throw new RangeError('files or filters length out of bounds');
  }

  const safeFilters = [];
  for (let i = 0; i < filtersLen; i += 1) {
    let word;
    try {
      word = filters[i];
    } catch {
      throw new TypeError(`filter getter at index ${i} threw`);
    }
    if (!isSafeStringValue(word, MAX_FILTER_LENGTH)) {
      throw new TypeError(`invalid filter at index ${i}`);
    }
    safeFilters.push(word);
  }

  const matched = [];
  for (let i = 0; i < filesLen; i += 1) {
    let file;
    try {
      file = files[i];
    } catch {
      throw new TypeError(`file getter at index ${i} threw`);
    }
    if (!isSafeStringValue(file, MAX_PATH_LENGTH)) {
      throw new TypeError(`invalid test file path at index ${i}`);
    }
    if (
      safeFilters.length === 0 ||
      safeFilters.some((word) => file.includes(word))
    ) {
      matched.push(file);
    }
  }
  return matched;
}

/** Safely check whether this module was invoked directly as the CLI entrypoint. */
export function isMainModule(argv1, moduleUrl) {
  const targetArgv1 = arguments.length === 0 ? process.argv[1] : argv1;
  const targetModuleUrl = arguments.length < 2 ? import.meta.url : moduleUrl;
  if (
    !isSafeStringValue(targetArgv1, MAX_PATH_LENGTH) ||
    !isSafeStringValue(targetModuleUrl, MAX_PATH_LENGTH)
  ) {
    return false;
  }
  try {
    return pathToFileURL(resolve(targetArgv1)).href === targetModuleUrl;
  } catch {
    return false;
  }
}

/** `src/**\/__tests__/*.test.ts(x)` under apps/web, as sorted posix paths. */
export function discoverUnitTests(root = srcRoot) {
  validateSafePath(root, 'root');
  const found = [];
  const walk = (dir, inTests, depth) => {
    if (depth > MAX_WALK_DEPTH) {
      throw new RangeError(`directory depth exceeded ${MAX_WALK_DEPTH}`);
    }
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (!isSafeStringValue(entry.name, MAX_FILTER_LENGTH)) continue;
      const full = join(dir, entry.name);
      if (entry.isDirectory()) {
        if (entry.name === 'node_modules') continue;
        walk(full, inTests || entry.name === '__tests__', depth + 1);
      } else if (inTests && TEST_FILE_RE.test(entry.name)) {
        found.push(relative(webRoot, full).split(sep).join('/'));
      }
    }
  };
  walk(root, false, 0);
  return found.sort();
}

/**
 * The line a test file prints when it has run to the end, read from its source
 * (see scripts/lib/test-completion.mjs for the rule and why). `null` when the
 * source has no such line.
 */
export function completionMarker(source) {
  if (typeof source !== 'string') return null;
  return completionLine(source)?.text ?? null;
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
  validateSafePath(root, 'root');
  const marker = join(root, 'dist', 'index.js');
  if (!existsSync(marker)) return 'dist/index.js is missing';
  const builtAt = statSync(marker).mtimeMs;
  if (!Number.isFinite(builtAt)) return 'dist/index.js has invalid mtime';
  let newest = null;
  const consider = (file) => {
    const at = statSync(file).mtimeMs;
    if (Number.isFinite(at) && at > builtAt && (!newest || at > newest.at)) {
      newest = { file, at };
    }
  };
  const walk = (dir, depth) => {
    if (depth > MAX_WALK_DEPTH) {
      throw new RangeError(`directory depth exceeded ${MAX_WALK_DEPTH}`);
    }
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (!isSafeStringValue(entry.name, MAX_FILTER_LENGTH)) continue;
      const full = join(dir, entry.name);
      if (entry.isDirectory()) walk(full, depth + 1);
      else consider(full);
    }
  };
  if (existsSync(join(root, 'src'))) walk(join(root, 'src'), 0);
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
function runPnpm(args, rawOptions = {}) {
  const opts =
    isPlainObjectSafe(rawOptions) && !hasForbiddenOwnKey(rawOptions)
      ? rawOptions
      : {};
  const pipedProp = readOwnPropSafe(opts, 'piped');
  const timeoutProp = readOwnPropSafe(opts, 'timeoutMs');
  const bufferProp = readOwnPropSafe(opts, 'maxBuffer');
  const piped = pipedProp.ok && pipedProp.value === true;
  const timeoutBound = parseNumericBound(
    timeoutProp.ok ? timeoutProp.value : undefined,
    {
      name: 'timeout',
      min: 1,
      max: MAX_TIMEOUT_MS,
      fallback: null,
    }
  );
  const bufferBound = parseNumericBound(
    bufferProp.ok ? bufferProp.value : undefined,
    {
      name: 'maxBuffer',
      min: 1,
      max: MAX_ALLOWED_BUFFER,
      fallback: DEFAULT_MAX_BUFFER,
    }
  );
  const timeoutOption =
    timeoutBound.ok && timeoutBound.value !== null
      ? { timeout: timeoutBound.value }
      : {};
  // `piped`: the child writes to pipes this process relays, never straight to
  // our stdout/stderr. When those are files (`npm test > log`, nohup, a CI
  // redirect) Node writes them with `fs.writeSync`, which reads `error` off an
  // internal object, so a test that pollutes `Object.prototype` kills itself
  // on its first log line (DOS/Rate#2863). A pipe has no such path.
  const options = piped
    ? {
        cwd: webRoot,
        stdio: ['inherit', 'pipe', 'pipe'],
        maxBuffer: bufferBound.ok ? bufferBound.value : DEFAULT_MAX_BUFFER,
        ...timeoutOption,
      }
    : { cwd: webRoot, stdio: 'inherit', ...timeoutOption };
  const entry = process.env.npm_execpath;
  if (
    isSafeStringValue(entry, MAX_PATH_LENGTH) &&
    /pnpm/i.test(entry) &&
    /\.[cm]?js$/.test(entry)
  ) {
    return spawnSync(process.execPath, [entry, ...args], options);
  }
  const direct = spawnSync('pnpm', args, options);
  if (direct.error?.code !== 'ENOEXEC') return direct;
  const quoted = args.map((a) => `'${a.replaceAll("'", "'\\''")}'`).join(' ');
  return spawnSync('sh', ['-c', `pnpm ${quoted}`], options);
}

/** Resolve the tsx CLI entrypoint installed under apps/importer once per run. */
function resolveTsxCli() {
  const importerRequire = createRequire(join(importerRoot, 'package.json'));
  return importerRequire.resolve('tsx/cli');
}

function isProcessGroupAlive(pid) {
  if (!IS_POSIX || !isSafeIntInRange(pid, 1, Number.MAX_SAFE_INTEGER)) {
    return false;
  }
  try {
    process.kill(-pid, 0);
    return true;
  } catch (err) {
    return err?.code === 'EPERM';
  }
}

function signalChildTree(child, signal) {
  if (IS_POSIX && isSafeIntInRange(child.pid, 1, Number.MAX_SAFE_INTEGER)) {
    try {
      process.kill(-child.pid, signal);
      return;
    } catch {
      // Fall back to direct child signal if the process group already exited.
    }
  }
  try {
    child.kill(signal);
  } catch {
    // Ignore if child already exited.
  }
}

function hasLiveChildGroups(tracked) {
  for (const child of tracked) {
    if (IS_POSIX) {
      if (isProcessGroupAlive(child.pid)) return true;
    } else if (child.exitCode === null && child.signalCode === null) {
      return true;
    }
  }
  return false;
}

function installSignalHandlers() {
  if (signalHandlersInstalled) return;
  signalHandlersInstalled = true;
  for (const [signal, exitCode] of [
    ['SIGINT', 130],
    ['SIGTERM', 143],
  ]) {
    process.on(signal, () => {
      const tracked = [...activeChildren];
      if (shuttingDown) {
        for (const child of tracked) signalChildTree(child, 'SIGKILL');
        process.exit(exitCode);
      }
      shuttingDown = true;
      for (const child of tracked) signalChildTree(child, signal);
      const deadline = Date.now() + KILL_GRACE_MS;
      const poll = () => {
        if (!hasLiveChildGroups(tracked)) {
          process.exit(exitCode);
        }
        if (Date.now() >= deadline) {
          for (const child of tracked) signalChildTree(child, 'SIGKILL');
          process.exit(exitCode);
        }
        setTimeout(poll, SHUTDOWN_POLL_MS);
      };
      poll();
    });
  }
}

function decodeChunksSafe(chunks) {
  if (chunks.length === 0) return '';
  try {
    return Buffer.concat(chunks).toString('utf8');
  } catch {
    return '';
  }
}

function decodeTailExcerpt(chunks, maxBytes = OVERFLOW_EXCERPT_BYTES) {
  if (chunks.length === 0) return '';
  const kept = [];
  let remaining = maxBytes;
  for (let i = chunks.length - 1; i >= 0 && remaining > 0; i -= 1) {
    const chunk = chunks[i];
    if (chunk.length <= remaining) {
      kept.push(chunk);
      remaining -= chunk.length;
    } else {
      kept.push(chunk.subarray(chunk.length - remaining));
      remaining = 0;
    }
  }
  kept.reverse();
  return decodeChunksSafe(kept);
}

/**
 * Spawn a single test file asynchronously with piped stdio, maxBuffer guard,
 * and optional timeout. Keeps stdout/stderr piped so Object.prototype
 * pollution tests never hit Node's file-backed fs.writeSync path (DOS/Rate#2863).
 */
function runTsxFileAsync(tsxCli, file, rawOptions = {}) {
  const opts =
    isPlainObjectSafe(rawOptions) && !hasForbiddenOwnKey(rawOptions)
      ? rawOptions
      : {};
  const timeoutProp = readOwnPropSafe(opts, 'timeoutMs');
  const bufferProp = readOwnPropSafe(opts, 'maxBuffer');
  const timeoutBound = parseNumericBound(
    timeoutProp.ok ? timeoutProp.value : undefined,
    {
      name: 'timeout',
      min: 1,
      max: MAX_TIMEOUT_MS,
      fallback: null,
    }
  );
  const bufferBound = parseNumericBound(
    bufferProp.ok ? bufferProp.value : undefined,
    {
      name: 'maxBuffer',
      min: 1,
      max: MAX_ALLOWED_BUFFER,
      fallback: DEFAULT_MAX_BUFFER,
    }
  );
  const timeoutMs = timeoutBound.ok ? timeoutBound.value : null;
  const maxBuffer = bufferBound.ok ? bufferBound.value : DEFAULT_MAX_BUFFER;

  return new Promise((resolvePromise) => {
    const startedAt = performance.now();
    // tsx lives in @repo/crawlers; its cwd is apps/importer, hence ../web.
    // detached on POSIX puts tsx and its grandchild node process in their own
    // process group so timeout/maxBuffer/SIGINT kills the entire tree cleanly.
    const child = spawn(
      process.execPath,
      [
        tsxCli,
        '--tsconfig',
        '../web/tsconfig.test.json',
        '--import',
        '../web/scripts/register-css-module-stub.mjs',
        '--import',
        '../web/scripts/register-offline-supabase.mjs',
        `../web/${file}`,
      ],
      {
        cwd: importerRoot,
        stdio: ['ignore', 'pipe', 'pipe'],
        detached: IS_POSIX,
      }
    );
    activeChildren.add(child);

    const stdoutChunks = [];
    const stderrChunks = [];
    let stdoutBytes = 0;
    let stderrBytes = 0;
    let stdoutOverflowed = false;
    let stderrOverflowed = false;
    let settled = false;
    let timedOut = false;
    let bufferExceeded = false;
    let timeoutTimer = null;
    let killTimer = null;
    let exitDrainTimer = null;

    const destroyStreams = () => {
      try {
        child.stdout?.destroy();
      } catch {
        // Ignore stream cleanup errors.
      }
      try {
        child.stderr?.destroy();
      } catch {
        // Ignore stream cleanup errors.
      }
    };

    const terminateChild = () => {
      signalChildTree(child, 'SIGTERM');
      if (!killTimer) {
        killTimer = setTimeout(() => {
          signalChildTree(child, 'SIGKILL');
          destroyStreams();
          activeChildren.delete(child);
        }, KILL_GRACE_MS);
        // Keep killTimer ref'd while a timed-out/overflowed POSIX process group
        // may still have stubborn descendants; cleared early once group is gone.
      }
    };

    const finish = (status, signal, error) => {
      if (settled) return;
      settled = true;
      if (timeoutTimer) clearTimeout(timeoutTimer);
      if (exitDrainTimer) clearTimeout(exitDrainTimer);
      const groupStillAlive =
        IS_POSIX &&
        (timedOut || bufferExceeded) &&
        isProcessGroupAlive(child.pid);
      if (!groupStillAlive) {
        activeChildren.delete(child);
        if (killTimer) clearTimeout(killTimer);
      }
      const durationMs = Math.round(performance.now() - startedAt);
      resolvePromise({
        status,
        signal,
        error,
        timedOut,
        bufferExceeded,
        durationMs,
        stdout: stdoutOverflowed
          ? decodeTailExcerpt(stdoutChunks)
          : decodeChunksSafe(stdoutChunks),
        stderr: stderrOverflowed
          ? decodeTailExcerpt(stderrChunks)
          : decodeChunksSafe(stderrChunks),
      });
    };

    if (timeoutMs !== null) {
      timeoutTimer = setTimeout(() => {
        timedOut = true;
        terminateChild();
      }, timeoutMs);
      timeoutTimer.unref();
    }

    child.stdout.on('data', (chunk) => {
      if (stdoutOverflowed || bufferExceeded) return;
      stdoutBytes += chunk.length;
      if (stdoutBytes > maxBuffer) {
        stdoutOverflowed = true;
        bufferExceeded = true;
        terminateChild();
        return;
      }
      stdoutChunks.push(chunk);
    });

    child.stderr.on('data', (chunk) => {
      if (stderrOverflowed || bufferExceeded) return;
      stderrBytes += chunk.length;
      if (stderrBytes > maxBuffer) {
        stderrOverflowed = true;
        bufferExceeded = true;
        terminateChild();
        return;
      }
      stderrChunks.push(chunk);
    });

    child.on('error', (error) => {
      finish(null, null, error);
    });

    child.on('exit', (code, signal) => {
      if ((timedOut || bufferExceeded) && !exitDrainTimer) {
        // Keep exitDrainTimer ref'd so the event loop cannot exit before
        // finish() reports the timeout/maxBuffer failure.
        exitDrainTimer = setTimeout(() => {
          destroyStreams();
          finish(code, signal, null);
        }, EXIT_DRAIN_GRACE_MS);
      }
    });

    child.on('close', (code, signal) => {
      finish(code, signal, null);
    });
  });
}

async function main(argv) {
  const parsed = parseRunnerArgs(argv);
  if (!parsed.ok) {
    console.error(`Invalid arguments: ${sanitizeOutputText(parsed.error)}`);
    return 1;
  }
  const { list, filters, timeoutMs } = parsed;
  const concurrency = resolveConcurrency(parsed.concurrency);
  const all = discoverUnitTests();
  if (all.length === 0) {
    console.error('No unit tests found under src/**/__tests__.');
    return 1;
  }
  const files = filterTestFiles(all, filters);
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
    const build = runPnpm(['--filter', '@repo/shared-data', 'build'], {
      timeoutMs: timeoutMs ?? undefined,
    });
    if (build.status !== 0) {
      console.error(
        'Could not rebuild @repo/shared-data; fix the build above or run ' +
          '`pnpm --filter @repo/shared-data build` and retry.'
      );
      return 1;
    }
  }

  let tsxCli;
  try {
    tsxCli = resolveTsxCli();
  } catch (err) {
    console.error(
      `Could not resolve tsx/cli from apps/importer: ${sanitizeOutputText(err)}`
    );
    return 1;
  }

  installSignalHandlers();

  const effectiveWorkers = Math.min(concurrency, files.length);
  out(
    `Running ${files.length} unit test(s) with concurrency=${effectiveWorkers}...`
  );

  let completed = 0;
  const outcomes = await runWithConcurrency(
    files,
    effectiveWorkers,
    async (file) => {
      if (shuttingDown) {
        return { file, passed: false };
      }
      const result = await runTsxFileAsync(tsxCli, file, {
        timeoutMs: timeoutMs ?? undefined,
      });
      completed += 1;
      out(`\n[${completed}/${files.length}] ${file} (${result.durationMs}ms)`);
      if (result.stdout.length) process.stdout.write(result.stdout);
      if (result.stderr.length) process.stderr.write(result.stderr);
      if (result.error) {
        console.error(
          `could not start tsx: ${sanitizeOutputText(result.error)}`
        );
      }
      if (result.timedOut) {
        console.error(`${file} timed out after ${timeoutMs}ms`);
      }
      if (result.bufferExceeded) {
        console.error(`${file} exceeded maxBuffer`);
      }
      if (
        !result.error &&
        !result.timedOut &&
        !result.bufferExceeded &&
        result.status === null &&
        result.signal
      ) {
        console.error(`${file} terminated by signal ${result.signal}`);
      }
      if (
        result.error ||
        result.timedOut ||
        result.bufferExceeded ||
        result.status !== 0
      ) {
        return { file, passed: false };
      }
      let source;
      try {
        source = readFileSync(join(webRoot, file), 'utf8');
      } catch (err) {
        console.error(
          `${file} could not be read for completion check: ${sanitizeOutputText(err)}`
        );
        return { file, passed: false };
      }
      const reason = incompleteReason({
        source,
        streams: [result.stdout, result.stderr],
        nodeTest: importsNodeTest(source),
      });
      if (reason) {
        console.error(`${file} ${reason}`);
        return { file, passed: false };
      }
      return { file, passed: true };
    }
  );

  const failed = outcomes
    .filter((entry) => !entry.passed)
    .map((entry) => entry.file);

  if (failed.length > 0) {
    console.error(`\n${failed.length} of ${files.length} unit tests failed:`);
    for (const file of failed) console.error(`  ${file}`);
    return 1;
  }
  out(`\nAll ${files.length} unit tests passed.`);
  return 0;
}

if (isMainModule()) {
  main(process.argv.slice(2)).then(
    (code) => {
      process.exitCode = code;
    },
    (err) => {
      console.error(sanitizeOutputText(err));
      process.exitCode = 1;
    }
  );
}
