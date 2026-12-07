#!/usr/bin/env node
// Compares this repo's reference copy of the `rate` schema migrations
// (supabase/migrations) with the only deployable ledger, DOS/DOS.Me
// supabase/migrations. A migration that exists only here is never applied to
// any environment, so code that calls its RPCs breaks once it reaches beta/prod.
//
// Usage: node scripts/check-migration-drift.mjs [--ref dev] [--ledger <path>]
//   --ledger <path>  read a local DOS-Me checkout instead of the GitHub API
//   default          read DOS/DOS.Me through `gh api` (needs gh auth with access)
// Exit code 1 when any file is missing from the ledger, differs from it, or an error occurs.

import { execFileSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

export const repoRoot = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '..'
);
export const defaultLocalDir = path.join(repoRoot, 'supabase', 'migrations');

// eslint-disable-next-line no-control-regex
const CONTROL_CHAR_RE = /[\u0000-\u001F\u007F-\u009F]/;
// eslint-disable-next-line no-control-regex
const NON_WS_CONTROL_CHAR_RE =
  /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F]/;
// eslint-disable-next-line no-control-regex
const NON_WS_CONTROL_CHAR_GLOBAL_RE =
  /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F]/g;

const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const GIT_REF_RE = /^[a-zA-Z0-9._/@+-]{1,256}$/;
const SAFE_SQL_FILENAME_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,254}\.sql$/;
const RATE_MIGRATION_RE = /^\d+_(rate_|init_rate_schema|jreviews_|review_votes)/;

export const MAX_PATH_LEN = 4_096;
export const MAX_ARGS = 64;
export const MAX_MIGRATIONS = 10_000;
export const MAX_BUFFER_BYTES = 256 * 1024 * 1024;
export const DEFAULT_MAX_BUFFER_BYTES = 32 * 1024 * 1024;
export const MAX_TIMEOUT_MS = 300_000;
export const DEFAULT_TIMEOUT_MS = 60_000;
export const DEFAULT_ERROR_MAX_LEN = 4_000;

export function hasLoneSurrogate(str) {
  if (typeof str !== 'string') return false;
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

function stripLoneSurrogates(str) {
  let out = '';
  for (let i = 0; i < str.length; i += 1) {
    const code = str.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = i + 1 < str.length ? str.charCodeAt(i + 1) : 0;
      if (next >= 0xdc00 && next <= 0xdfff) {
        out += str[i] + str[i + 1];
        i += 1;
      }
    } else if (code < 0xdc00 || code > 0xdfff) {
      out += str[i];
    }
  }
  return out;
}

export function hasControlOrLoneSurrogate(str) {
  return (
    typeof str !== 'string' || CONTROL_CHAR_RE.test(str) || hasLoneSurrogate(str)
  );
}

export function isPlainObject(value) {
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

export function assertNoForbiddenOwnKeys(obj, label) {
  let keys;
  try {
    keys = Reflect.ownKeys(obj);
  } catch {
    throw new TypeError(`${label} cannot be inspected`);
  }
  for (const key of keys) {
    if (typeof key === 'string' && FORBIDDEN_KEYS.has(key)) {
      throw new TypeError(`${label} contains forbidden key: ${key}`);
    }
  }
}

function readOwnProp(obj, key, label) {
  try {
    if (!Object.prototype.hasOwnProperty.call(obj, key)) return undefined;
    return obj[key];
  } catch {
    throw new TypeError(`${label}.${key} threw while reading`);
  }
}

export function isSafeIntInRange(value, min, max) {
  return (
    typeof value === 'number' &&
    !Object.is(value, -0) &&
    Number.isSafeInteger(value) &&
    value >= min &&
    value <= max
  );
}

export function assertSafeIntInRange(value, min, max, label) {
  if (!isSafeIntInRange(value, min, max)) {
    throw new RangeError(
      `${label} must be a safe integer between ${min} and ${max}`
    );
  }
  return value;
}

export function truncateSafe(value, maxLen) {
  if (typeof value !== 'string') {
    throw new TypeError('truncateSafe value must be a string');
  }
  assertSafeIntInRange(maxLen, 0, Number.MAX_SAFE_INTEGER, 'truncateSafe maxLen');
  if (maxLen === 0) return '';
  if (value.length <= maxLen) return value;
  const end =
    value.charCodeAt(maxLen - 1) >= 0xd800 &&
    value.charCodeAt(maxLen - 1) <= 0xdbff
      ? maxLen - 1
      : maxLen;
  return value.slice(0, end);
}

export function sanitizeErrorText(value, maxLen = DEFAULT_ERROR_MAX_LEN) {
  assertSafeIntInRange(
    maxLen,
    0,
    Number.MAX_SAFE_INTEGER,
    'sanitizeErrorText maxLen'
  );
  if (typeof value !== 'string') return '';
  const cleaned = stripLoneSurrogates(value).replace(
    NON_WS_CONTROL_CHAR_GLOBAL_RE,
    ''
  );
  return truncateSafe(cleaned, maxLen);
}

export function validateGitRef(ref) {
  if (
    typeof ref !== 'string' ||
    ref.length === 0 ||
    hasControlOrLoneSurrogate(ref) ||
    !GIT_REF_RE.test(ref) ||
    ref.startsWith('-') ||
    ref.startsWith('/') ||
    ref.endsWith('/') ||
    ref.includes('..') ||
    ref.includes('//') ||
    ref.includes('@{') ||
    ref.endsWith('.')
  ) {
    throw new TypeError('ref must be a valid Git ref name');
  }
  return ref;
}

export function validateFsPath(value, label = 'path') {
  if (
    typeof value !== 'string' ||
    value.length === 0 ||
    value.length > MAX_PATH_LEN ||
    hasControlOrLoneSurrogate(value)
  ) {
    throw new TypeError(
      `${label} must be a non-empty string without control characters or lone surrogates`
    );
  }
  return value;
}

export function validateMigrationFilename(name, label = 'migration filename') {
  if (
    typeof name !== 'string' ||
    name.length === 0 ||
    hasControlOrLoneSurrogate(name) ||
    FORBIDDEN_KEYS.has(name) ||
    name.includes('..') ||
    !SAFE_SQL_FILENAME_RE.test(name)
  ) {
    throw new TypeError(`${label} must be a safe .sql filename`);
  }
  return name;
}

export function sanitizeEnv(env) {
  if (env === undefined) return undefined;
  if (!isPlainObject(env)) {
    throw new TypeError('env must be a plain object');
  }
  assertNoForbiddenOwnKeys(env, 'env');
  const clean = Object.create(null);
  let keys;
  try {
    keys = Object.keys(env);
  } catch {
    throw new TypeError('env keys cannot be read');
  }
  for (const key of keys) {
    if (
      typeof key !== 'string' ||
      key.length === 0 ||
      FORBIDDEN_KEYS.has(key) ||
      hasControlOrLoneSurrogate(key)
    ) {
      throw new TypeError('env contains an invalid key');
    }
    const val = readOwnProp(env, key, 'env');
    if (val === undefined) continue;
    if (
      typeof val !== 'string' ||
      NON_WS_CONTROL_CHAR_RE.test(val) ||
      hasLoneSurrogate(val)
    ) {
      throw new TypeError(`env.${key} must be a valid string`);
    }
    clean[key] = val;
  }
  return clean;
}

export function parseCliArgs(argv = process.argv.slice(2)) {
  let isArr;
  try {
    isArr = Array.isArray(argv);
  } catch {
    throw new TypeError('argv must be an array');
  }
  if (!isArr) {
    throw new TypeError('argv must be an array');
  }
  assertNoForbiddenOwnKeys(argv, 'argv');
  let length;
  try {
    length = argv.length;
  } catch {
    throw new TypeError('argv length cannot be read');
  }
  assertSafeIntInRange(length, 0, MAX_ARGS, 'argv length');

  let ref = 'dev';
  let ledgerPath = null;
  let sawRef = false;
  let sawLedger = false;

  for (let i = 0; i < length; i += 1) {
    let arg;
    try {
      arg = argv[i];
    } catch {
      throw new TypeError(`argv[${i}] threw while reading`);
    }
    if (typeof arg !== 'string' || arg.length === 0 || hasControlOrLoneSurrogate(arg)) {
      throw new TypeError(
        `argv[${i}] must be a non-empty string without control characters or lone surrogates`
      );
    }

    if (arg === '--ref' || arg.startsWith('--ref=')) {
      if (sawRef) {
        throw new TypeError('duplicate --ref flag');
      }
      sawRef = true;
      let val;
      if (arg === '--ref') {
        if (i + 1 >= length) {
          throw new TypeError('--ref requires a value');
        }
        i += 1;
        try {
          val = argv[i];
        } catch {
          throw new TypeError(`argv[${i}] threw while reading`);
        }
      } else {
        val = arg.slice('--ref='.length);
      }
      if (typeof val !== 'string' || val.startsWith('-')) {
        throw new TypeError('--ref requires a non-flag value');
      }
      ref = validateGitRef(val);
      continue;
    }

    if (arg === '--ledger' || arg.startsWith('--ledger=')) {
      if (sawLedger) {
        throw new TypeError('duplicate --ledger flag');
      }
      sawLedger = true;
      let val;
      if (arg === '--ledger') {
        if (i + 1 >= length) {
          throw new TypeError('--ledger requires a path value');
        }
        i += 1;
        try {
          val = argv[i];
        } catch {
          throw new TypeError(`argv[${i}] threw while reading`);
        }
      } else {
        val = arg.slice('--ledger='.length);
      }
      if (typeof val !== 'string' || val.length === 0 || val.startsWith('--')) {
        throw new TypeError('--ledger requires a valid path value');
      }
      ledgerPath = validateFsPath(val, '--ledger');
      continue;
    }

    throw new TypeError(`unknown argument: ${sanitizeErrorText(arg, 128)}`);
  }

  return { ref, ledgerPath };
}

// Line endings and trailing whitespace differ between checkouts on Windows.
export function normalize(sql) {
  if (typeof sql !== 'string' || sql.includes('\0') || hasLoneSurrogate(sql)) {
    throw new TypeError('SQL content must be a string without null bytes or lone surrogates');
  }
  return sql
    .replace(/\r\n/g, '\n')
    .split('\n')
    .map((line) => line.trimEnd())
    .join('\n')
    .trim();
}

export function isRateMigration(name) {
  if (
    typeof name !== 'string' ||
    name.length === 0 ||
    hasControlOrLoneSurrogate(name)
  ) {
    return false;
  }
  return RATE_MIGRATION_RE.test(name);
}

export function buildLedgerListApiPath(ref) {
  const safeRef = validateGitRef(ref);
  return `repos/DOS/DOS.Me/contents/supabase/migrations?ref=${encodeURIComponent(safeRef)}`;
}

export function buildLedgerFileApiPath(name, ref) {
  const safeName = validateMigrationFilename(name);
  const safeRef = validateGitRef(ref);
  return `repos/DOS/DOS.Me/contents/supabase/migrations/${encodeURIComponent(safeName)}?ref=${encodeURIComponent(safeRef)}`;
}

export function parseLedgerListing(raw) {
  if (typeof raw !== 'string' || raw.includes('\0')) {
    throw new TypeError('ledger listing must be a string without null bytes');
  }
  let parsed;
  try {
    parsed = JSON.parse(raw.replace(/\]\s*\[/g, ','));
  } catch (err) {
    throw new Error(
      `failed to parse ledger listing JSON: ${sanitizeErrorText(err instanceof Error ? err.message : String(err))}`
    );
  }
  if (!Array.isArray(parsed)) {
    throw new TypeError('ledger listing JSON must be an array');
  }
  assertNoForbiddenOwnKeys(parsed, 'ledger listing');
  assertSafeIntInRange(parsed.length, 0, MAX_MIGRATIONS, 'ledger listing length');

  const names = [];
  for (let i = 0; i < parsed.length; i += 1) {
    const entry = parsed[i];
    if (!isPlainObject(entry)) {
      throw new TypeError(`ledger listing[${i}] must be a plain object`);
    }
    assertNoForbiddenOwnKeys(entry, `ledger listing[${i}]`);
    const name = readOwnProp(entry, 'name', `ledger listing[${i}]`);
    if (typeof name !== 'string' || !name.endsWith('.sql')) {
      continue;
    }
    names.push(validateMigrationFilename(name, `ledger listing[${i}].name`));
  }
  return names;
}

export function compareMigrations(options) {
  if (!isPlainObject(options)) {
    throw new TypeError('compareMigrations options must be a plain object');
  }
  assertNoForbiddenOwnKeys(options, 'compareMigrations options');

  const localNames = readOwnProp(
    options,
    'localNames',
    'compareMigrations options'
  );
  const remoteNames = readOwnProp(
    options,
    'ledgerNames',
    'compareMigrations options'
  );
  const readLocal = readOwnProp(
    options,
    'readLocal',
    'compareMigrations options'
  );
  const readLedger = readOwnProp(
    options,
    'readLedger',
    'compareMigrations options'
  );

  if (!Array.isArray(localNames)) {
    throw new TypeError('localNames must be an array');
  }
  if (!Array.isArray(remoteNames)) {
    throw new TypeError('ledgerNames must be an array');
  }
  if (typeof readLocal !== 'function' || typeof readLedger !== 'function') {
    throw new TypeError('readLocal and readLedger must be functions');
  }
  assertNoForbiddenOwnKeys(localNames, 'localNames');
  assertNoForbiddenOwnKeys(remoteNames, 'ledgerNames');
  assertSafeIntInRange(localNames.length, 0, MAX_MIGRATIONS, 'localNames length');
  assertSafeIntInRange(remoteNames.length, 0, MAX_MIGRATIONS, 'ledgerNames length');

  const sortedLocal = localNames
    .map((n, i) => validateMigrationFilename(n, `localNames[${i}]`))
    .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  const localSet = new Set(sortedLocal);
  const ledgerSet = new Set(
    remoteNames.map((n, i) => validateMigrationFilename(n, `ledgerNames[${i}]`))
  );

  const missing = [];
  const differs = [];
  const matches = [];
  for (const name of sortedLocal) {
    if (!ledgerSet.has(name)) {
      missing.push(name);
      continue;
    }
    const same = normalize(readLocal(name)) === normalize(readLedger(name));
    (same ? matches : differs).push(name);
  }
  const onlyInLedger = [...ledgerSet]
    .filter((n) => isRateMigration(n) && !localSet.has(n))
    .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));

  return { matches, differs, missing, onlyInLedger };
}

function runGh(args, { maxBuffer = DEFAULT_MAX_BUFFER_BYTES, timeout = DEFAULT_TIMEOUT_MS, env } = {}) {
  assertSafeIntInRange(maxBuffer, 1, MAX_BUFFER_BYTES, 'maxBuffer');
  assertSafeIntInRange(timeout, 1, MAX_TIMEOUT_MS, 'timeout');
  const safeEnv = env !== undefined ? sanitizeEnv(env) : undefined;
  try {
    return execFileSync('gh', args, {
      encoding: 'utf8',
      maxBuffer,
      timeout,
      ...(safeEnv ? { env: safeEnv } : {}),
    });
  } catch (err) {
    const detail =
      (err && typeof err.stderr === 'string' && err.stderr.trim()) ||
      (err instanceof Error ? err.message : String(err));
    throw new Error(`gh api failed: ${sanitizeErrorText(detail)}`);
  }
}

function readLocalMigrationDir(dirPath) {
  const safeDir = validateFsPath(dirPath, 'localDir');
  if (!existsSync(safeDir)) {
    throw new Error(`local migrations directory not found: ${safeDir}`);
  }
  const entries = readdirSync(safeDir).filter((f) => f.endsWith('.sql'));
  return entries.map((f) => validateMigrationFilename(f));
}

function readLedgerMigrationNames(ledgerPath, ref, ghRunner) {
  if (ledgerPath) {
    const safeLedger = validateFsPath(ledgerPath, 'ledgerPath');
    const dir = path.join(safeLedger, 'supabase', 'migrations');
    if (!existsSync(dir)) {
      throw new Error(`local ledger migrations directory not found: ${dir}`);
    }
    return readdirSync(dir)
      .filter((f) => f.endsWith('.sql'))
      .map((f) => validateMigrationFilename(f));
  }
  const raw = ghRunner(['api', buildLedgerListApiPath(ref), '--paginate']);
  return parseLedgerListing(raw);
}

function readLedgerMigrationContent(name, ledgerPath, ref, ghRunner) {
  const safeName = validateMigrationFilename(name);
  if (ledgerPath) {
    const safeLedger = validateFsPath(ledgerPath, 'ledgerPath');
    return readFileSync(
      path.join(safeLedger, 'supabase', 'migrations', safeName),
      'utf8'
    );
  }
  return ghRunner([
    'api',
    buildLedgerFileApiPath(safeName, ref),
    '-H',
    'Accept: application/vnd.github.raw',
  ]);
}

export function runDriftCheck(options = {}) {
  if (!isPlainObject(options)) {
    throw new TypeError('options must be a plain object');
  }
  assertNoForbiddenOwnKeys(options, 'options');

  const rawArgv = readOwnProp(options, 'argv', 'options');
  const rawLocalDir = readOwnProp(options, 'localDir', 'options');
  const rawGhRunner = readOwnProp(options, 'ghRunner', 'options');
  const rawLog = readOwnProp(options, 'log', 'options');
  const rawError = readOwnProp(options, 'error', 'options');

  const log = rawLog === undefined ? console.log : rawLog;
  const error = rawError === undefined ? console.error : rawError;
  if (typeof log !== 'function' || typeof error !== 'function') {
    throw new TypeError('log and error handlers must be functions');
  }

  try {
    const { ref, ledgerPath } = parseCliArgs(
      rawArgv === undefined ? process.argv.slice(2) : rawArgv
    );
    const localDir =
      rawLocalDir === undefined
        ? defaultLocalDir
        : validateFsPath(rawLocalDir, 'localDir');
    const ghRunner =
      rawGhRunner === undefined
        ? (args) => runGh(args)
        : rawGhRunner;
    if (typeof ghRunner !== 'function') {
      throw new TypeError('ghRunner must be a function');
    }

    const localNames = readLocalMigrationDir(localDir);
    const ledgerNamesList = readLedgerMigrationNames(ledgerPath, ref, ghRunner);

    const { matches, differs, missing, onlyInLedger } = compareMigrations({
      localNames,
      ledgerNames: ledgerNamesList,
      readLocal: (name) => readFileSync(path.join(localDir, name), 'utf8'),
      readLedger: (name) =>
        readLedgerMigrationContent(name, ledgerPath, ref, ghRunner),
    });

    const source = ledgerPath
      ? `local ledger ${ledgerPath}`
      : `DOS/DOS.Me@${ref}`;
    log(`Rate migration drift vs ${source}`);
    log(`  identical: ${matches.length}`);
    for (const n of differs) log(`  DIFFERS:        ${n}`);
    for (const n of missing) log(`  NOT IN LEDGER:  ${n}`);
    for (const n of onlyInLedger) log(`  only in ledger: ${n}`);

    if (differs.length > 0 || missing.length > 0) {
      error(
        '\nDrift found. Migrations only take effect through DOS/DOS.Me; sync these files there (PR with the rate replay test) or fix the copy here.'
      );
      return 1;
    }

    log(
      '\nNo drift: every reference migration is in the ledger with the same content.'
    );
    return 0;
  } catch (err) {
    error(sanitizeErrorText(err instanceof Error ? err.message : String(err)));
    return 1;
  }
}

export function isMainModule(
  argv1 = process.argv[1],
  metaUrl = import.meta.url
) {
  if (
    typeof argv1 !== 'string' ||
    argv1.length === 0 ||
    hasControlOrLoneSurrogate(argv1)
  ) {
    return false;
  }
  if (typeof metaUrl !== 'string' || metaUrl.length === 0) {
    return false;
  }
  try {
    return pathToFileURL(path.resolve(argv1)).href === metaUrl;
  } catch {
    return false;
  }
}

if (isMainModule()) {
  process.exit(runDriftCheck());
}
