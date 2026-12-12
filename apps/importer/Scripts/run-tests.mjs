#!/usr/bin/env node
/**
 * Runs the importer's tests (DOS/Rate#2600). Every `*.test.ts` under `src/` is discovered, so a
 * PR that adds a test never edits `package.json` and a merge cannot drop one from the run.
 *
 * Each file runs in its own isolated process (bounded parallel worker pool by default, or
 * sequential with `--concurrency=1`):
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
import { constants as bufferConstants } from 'node:buffer';
import { spawn } from 'node:child_process';
import { readdirSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { availableParallelism } from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  importsNodeTest,
  incompleteReason,
  truncateSafe,
} from '../../../scripts/lib/test-completion.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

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
    throw new RangeError('sanitizeOutputText maxLen must be a safe non-negative integer');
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
 * Validate a numeric CLI or runtime bound (concurrency, timeout, count).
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
    if (!isSafeStringValue(raw, 32) || !UNSIGNED_INT_RE.test(raw) || raw.length > 16) {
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
 * Parse and validate CLI arguments for the importer test runner.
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
    if (!optionsEnded && (arg === '--concurrency' || arg.startsWith('--concurrency='))) {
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
    if (!optionsEnded && (arg === '--timeout' || arg.startsWith('--timeout='))) {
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
export function resolveConcurrency(explicit, cpuCount = availableParallelism()) {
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
  const safeCpus = isSafeIntInRange(cpuCount, 1, Number.MAX_SAFE_INTEGER) ? cpuCount : 1;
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
    throw new RangeError(`items length must be a safe integer between 0 and ${MAX_ITEMS}`);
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

/** Filter a run plan safely against validated substring filters. */
export function filterPlan(plan, filters) {
  let planIsArr = false;
  let filtersIsArr = false;
  try {
    planIsArr = Array.isArray(plan);
    filtersIsArr = Array.isArray(filters);
  } catch {
    throw new TypeError('plan and filters must be arrays');
  }
  if (!planIsArr || !filtersIsArr || hasForbiddenOwnKey(plan) || hasForbiddenOwnKey(filters)) {
    throw new TypeError('plan and filters must be clean arrays');
  }
  let planLen;
  let filtersLen;
  try {
    planLen = plan.length;
    filtersLen = filters.length;
  } catch {
    throw new TypeError('plan or filters length getter threw');
  }
  if (
    !isSafeIntInRange(planLen, 0, 100_000) ||
    !isSafeIntInRange(filtersLen, 0, MAX_FILTER_COUNT)
  ) {
    throw new RangeError('plan or filters length out of bounds');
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
  for (let i = 0; i < planLen; i += 1) {
    let step;
    try {
      step = plan[i];
    } catch {
      throw new TypeError(`plan step getter at index ${i} threw`);
    }
    if (!isPlainObjectSafe(step) || hasForbiddenOwnKey(step)) {
      throw new TypeError(`invalid plan step at index ${i}`);
    }
    const fileProp = readOwnPropSafe(step, 'file');
    if (!fileProp.ok || !isSafeStringValue(fileProp.value, MAX_PATH_LENGTH)) {
      throw new TypeError(`invalid plan step file at index ${i}`);
    }
    if (safeFilters.length === 0 || safeFilters.some(f => fileProp.value.includes(f))) {
      matched.push(step);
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
    return pathToFileURL(path.resolve(targetArgv1)).href === targetModuleUrl;
  } catch {
    return false;
  }
}

/** Suites that are not named `*.test.ts` (script style, run under plain `tsx`). */
export const EXTRA_SCRIPTS = Object.freeze([
  'src/shopee/test-review-analyzer.ts',
  'src/shopee/test-ai-enricher.ts',
]);

/** The runner's own test, run with `node --test`. */
const SELF_TESTS = Object.freeze(['Scripts/run-tests.test.mjs']);

/** Every `*.test.ts` under `dir`, as sorted POSIX paths relative to `base`. */
export function discoverTests(base = root, dir = 'src') {
  validateSafePath(base, 'base');
  validateSafePath(dir, 'dir');
  if (path.isAbsolute(dir)) {
    throw new RangeError('dir must be a relative path within base');
  }
  const resolvedBase = path.resolve(base);
  const resolvedDir = path.resolve(resolvedBase, dir);
  if (resolvedDir !== resolvedBase && !resolvedDir.startsWith(`${resolvedBase}${path.sep}`)) {
    throw new RangeError('dir must stay within base');
  }
  const found = [];
  const walk = (rel, depth) => {
    if (depth > MAX_WALK_DEPTH) {
      throw new RangeError(`directory depth exceeded ${MAX_WALK_DEPTH}`);
    }
    for (const entry of readdirSync(path.join(base, rel), { withFileTypes: true })) {
      if (!isSafeStringValue(entry.name, MAX_FILTER_LENGTH)) continue;
      if (entry.name === 'node_modules' || entry.name.startsWith('.')) continue;
      const next = `${rel}/${entry.name}`;
      if (entry.isDirectory()) walk(next, depth + 1);
      else if (entry.name.endsWith('.test.ts')) found.push(next);
    }
  };
  walk(dir, 0);
  return found.sort();
}

/** `node-test` when the source imports `node:test`, else `script`. */
export function modeOf(source) {
  if (typeof source !== 'string') return 'script';
  return /(?:from\s*|import\s*\(\s*|require\s*\(\s*|import\s+)['"]node:test['"]/.test(source)
    ? 'node-test'
    : 'script';
}

/** The ordered run plan: `{ file, command, args }` for each suite. */
export function buildPlan(base = root) {
  validateSafePath(base, 'base');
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

/** Resolve the tsx CLI entrypoint installed under apps/importer once per run. */
function resolveTsxCli() {
  const importerRequire = createRequire(path.join(root, 'package.json'));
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
 * Spawn a single test command asynchronously with piped stdio, maxBuffer guard,
 * and optional timeout.
 */
function runStepAsync(command, args, rawTimeoutMs) {
  const safeTimeoutMs = isSafeIntInRange(rawTimeoutMs, 1, MAX_TIMEOUT_MS) ? rawTimeoutMs : null;

  return new Promise(resolvePromise => {
    const startedAt = performance.now();
    // Piped and relayed, not inherited: the output is read for the completion line below.
    // detached on POSIX puts tsx and its grandchild node process in their own process group
    // so timeout/maxBuffer/SIGINT terminates the entire tree cleanly.
    const child = spawn(command, args, {
      cwd: root,
      stdio: ['ignore', 'pipe', 'pipe'],
      detached: IS_POSIX,
    });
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
        IS_POSIX && (timedOut || bufferExceeded) && isProcessGroupAlive(child.pid);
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
        stdout: stdoutOverflowed ? decodeTailExcerpt(stdoutChunks) : decodeChunksSafe(stdoutChunks),
        stderr: stderrOverflowed ? decodeTailExcerpt(stderrChunks) : decodeChunksSafe(stderrChunks),
      });
    };

    if (safeTimeoutMs !== null) {
      timeoutTimer = setTimeout(() => {
        timedOut = true;
        terminateChild();
      }, safeTimeoutMs);
      timeoutTimer.unref();
    }

    child.stdout.on('data', chunk => {
      if (stdoutOverflowed || bufferExceeded) return;
      stdoutBytes += chunk.length;
      if (stdoutBytes > DEFAULT_MAX_BUFFER) {
        stdoutOverflowed = true;
        bufferExceeded = true;
        terminateChild();
        return;
      }
      stdoutChunks.push(chunk);
    });

    child.stderr.on('data', chunk => {
      if (stderrOverflowed || bufferExceeded) return;
      stderrBytes += chunk.length;
      if (stderrBytes > DEFAULT_MAX_BUFFER) {
        stderrOverflowed = true;
        bufferExceeded = true;
        terminateChild();
        return;
      }
      stderrChunks.push(chunk);
    });

    child.on('error', error => {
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
    console.error(`invalid arguments: ${sanitizeOutputText(parsed.error)}`);
    return 1;
  }
  const { list, filters, timeoutMs } = parsed;
  const concurrency = resolveConcurrency(parsed.concurrency);
  const plan = filterPlan(buildPlan(), filters);
  if (plan.length === 0) {
    console.error(`no test file matches ${JSON.stringify(filters)}`);
    return 1;
  }
  if (list) {
    for (const step of plan) console.log(`${step.mode}\t${step.file}`);
    console.log(`${plan.length} file(s)`);
    return 0;
  }

  let tsxCli = null;
  if (plan.some(step => step.command === 'tsx')) {
    try {
      tsxCli = resolveTsxCli();
    } catch (err) {
      console.error(`could not resolve tsx/cli: ${sanitizeOutputText(err)}`);
      return 1;
    }
  }

  installSignalHandlers();

  const effectiveWorkers = Math.min(concurrency, plan.length);
  console.log(`Running ${plan.length} test file(s) with concurrency=${effectiveWorkers}...`);

  let completed = 0;
  const outcomes = await runWithConcurrency(plan, effectiveWorkers, async step => {
    if (shuttingDown) {
      return { file: step.file, passed: false };
    }
    const command = step.command === 'tsx' ? process.execPath : step.command;
    const args = step.command === 'tsx' ? [tsxCli, ...step.args] : step.args;
    const result = await runStepAsync(command, args, timeoutMs);
    completed += 1;
    console.log(`\n==> [${completed}/${plan.length}] ${step.file} (${result.durationMs}ms)`);
    if (result.stdout) process.stdout.write(result.stdout);
    if (result.stderr) process.stderr.write(result.stderr);
    if (result.timedOut) {
      console.error(`==> FAIL ${step.file} (timed out after ${timeoutMs}ms)`);
      return { file: step.file, passed: false };
    }
    if (result.bufferExceeded) {
      console.error(`==> FAIL ${step.file} (exceeded maxBuffer)`);
      return { file: step.file, passed: false };
    }
    if (result.error || result.status !== 0) {
      console.error(
        `==> FAIL ${step.file}${result.error ? ` (${sanitizeOutputText(result.error)})` : ` (exit ${result.status ?? result.signal})`}`
      );
      return { file: step.file, passed: false };
    }
    if (step.mode === 'plain-node-test') {
      return { file: step.file, passed: true };
    }
    let source;
    try {
      source = readFileSync(path.join(root, step.file), 'utf8');
    } catch (err) {
      console.error(
        `==> FAIL ${step.file} (could not read source for completion check: ${sanitizeOutputText(err)})`
      );
      return { file: step.file, passed: false };
    }
    const reason = incompleteReason({
      source,
      streams: [result.stdout, result.stderr],
      nodeTest: importsNodeTest(source),
    });
    if (reason) {
      console.error(`==> FAIL ${step.file} ${reason}`);
      return { file: step.file, passed: false };
    }
    return { file: step.file, passed: true };
  });

  const failed = outcomes.filter(entry => !entry.passed).map(entry => entry.file);
  if (failed.length > 0) {
    console.error(`\n${failed.length} of ${plan.length} test file(s) failed:`);
    for (const file of failed) console.error(`  - ${file}`);
    return 1;
  }
  console.log(`\nAll ${plan.length} test file(s) passed.`);
  return 0;
}

if (isMainModule()) {
  main(process.argv.slice(2)).then(
    code => {
      process.exitCode = code;
    },
    err => {
      console.error(sanitizeOutputText(err));
      process.exitCode = 1;
    }
  );
}
