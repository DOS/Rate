// Shared helpers for the agent release scripts in scripts/ops (DOS/Rate#865).
// They drive the GitHub CLI with argument arrays, never a shell string, so no
// value is ever interpreted by a shell.

import { spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';

export const DEFAULT_REPO = 'DOS/Rate';

const TRANSIENT_GH_ERROR_RE =
  /\b(?:502|503|504)\b|bad gateway|service unavailable|gateway timeout|econnreset|etimedout|eai_again|connection reset by peer|tls handshake timeout|unexpected eof|i\/o timeout|stream error/i;

const HTTP_4XX_RE = /\bHTTP(?:\/\d(?:\.\d)?)?\s+4\d\d\b|\(HTTP\s+4\d\d\)/i;
const CONTROL_CHAR_RE = /[\u0000-\u001F\u007F-\u009F]/;
const NON_WS_CONTROL_CHAR_RE = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F]/;
const FAIL_CONTROL_CHAR_GLOBAL_RE = /[\u0000-\u0008\u000B-\u001F\u007F-\u009F]/g;
const FORBIDDEN_JSON_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const MAX_RETRIES = 20;
const MAX_RETRY_DELAY_MS = 60_000;
const MAX_SLEEP_MS = 2_147_483_647;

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

function hasControlOrLoneSurrogate(str) {
  return CONTROL_CHAR_RE.test(str) || hasLoneSurrogate(str);
}

function isSafeArgString(value) {
  return (
    typeof value === 'string' &&
    !value.includes('\u0000') &&
    !hasLoneSurrogate(value)
  );
}

function isPlainObject(value) {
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

function readSafeArgsArray(args) {
  try {
    if (!Array.isArray(args)) return null;
    const len = args.length;
    if (!Number.isSafeInteger(len) || len <= 0) return null;
    const copy = new Array(len);
    for (let i = 0; i < len; i += 1) {
      if (!(i in args)) return null;
      const item = args[i];
      if (!isSafeArgString(item)) return null;
      copy[i] = item;
    }
    return copy;
  } catch {
    return null;
  }
}

function parseSafeJson(text, label) {
  if (
    typeof text !== 'string' ||
    text.includes('\u0000') ||
    hasLoneSurrogate(text)
  ) {
    throw new Error(`${label} received malformed JSON payload`);
  }
  return JSON.parse(text, (key, value) =>
    FORBIDDEN_JSON_KEYS.has(key) ? undefined : value
  );
}

/**
 * True when `stderr` reports a transient GitHub gateway or transport failure
 * (HTTP 502/503/504, socket reset, DNS/TLS/stream timeout). Returns false for
 * 4xx client errors and empty or non-string values.
 */
export function isTransientGhError(stderr) {
  if (!isSafeArgString(stderr) || !stderr) return false;
  if (HTTP_4XX_RE.test(stderr)) return false;
  return TRANSIENT_GH_ERROR_RE.test(stderr);
}

const RETRYABLE_SUBCOMMANDS = Object.assign(Object.create(null), {
  pr: new Set(['view', 'list', 'checks', 'status', 'diff']),
  issue: new Set(['view', 'list', 'status', 'edit']),
  run: new Set(['list', 'view']),
  repo: new Set(['view']),
  label: new Set(['create']),
  project: new Set(['item-edit', 'item-add']),
});

const API_VALUE_FLAGS = new Set([
  '-X',
  '--method',
  '-H',
  '--header',
  '-f',
  '--raw-field',
  '-F',
  '--field',
  '--jq',
  '-q',
  '-t',
  '--template',
  '--cache',
  '--hostname',
  '--input',
  '-p',
  '--preview',
]);

/**
 * True when a GraphQL document contains at least one top-level selection block,
 * balanced braces and parentheses, and no top-level `mutation` or
 * `subscription` operation.
 */
function isReadOnlyGraphql(doc) {
  if (
    typeof doc !== 'string' ||
    !doc.trim() ||
    NON_WS_CONTROL_CHAR_RE.test(doc) ||
    hasLoneSurrogate(doc)
  ) {
    return false;
  }
  // Single-pass strip ensures block strings (including escaped `\"""`) precede
  // single-line strings and `#` comments are stripped in the same scan so an
  // unmatched `"` in a comment cannot pair with a quote on a later line.
  const stripped = doc.replace(
    /"""(?:\\"""|[\s\S])*?"""|"(?:\\.|[^"\\\r\n])*"|#[^\r\n]*/g,
    ' '
  );
  if (!stripped.trim()) return false;

  let braceDepth = 0;
  let parenDepth = 0;
  let sawOperationOrBlock = false;
  const tokenRe = /[{}()]|[A-Za-z_][A-Za-z0-9_]*/g;
  for (const [token] of stripped.matchAll(tokenRe)) {
    if (token === '{') {
      if (braceDepth === 0 && parenDepth === 0) sawOperationOrBlock = true;
      braceDepth += 1;
    } else if (token === '}') {
      if (braceDepth === 0) return false;
      braceDepth -= 1;
    } else if (token === '(') {
      parenDepth += 1;
    } else if (token === ')') {
      if (parenDepth === 0) return false;
      parenDepth -= 1;
    } else if (braceDepth === 0 && parenDepth === 0) {
      const lower = token.toLowerCase();
      if (lower === 'mutation' || lower === 'subscription') return false;
    }
  }
  return sawOperationOrBlock && braceDepth === 0 && parenDepth === 0;
}

function extractGraphqlQueries(queries, input) {
  if (queries.length > 0) return queries;
  if (
    typeof input !== 'string' ||
    !input.trim() ||
    NON_WS_CONTROL_CHAR_RE.test(input) ||
    hasLoneSurrogate(input)
  ) {
    return [];
  }
  try {
    const parsed = JSON.parse(input);
    if (isPlainObject(parsed)) {
      return Object.prototype.hasOwnProperty.call(parsed, 'query') &&
        typeof parsed.query === 'string'
        ? [parsed.query]
        : [];
    }
    return [];
  } catch {
    // Raw GraphQL document passed on stdin.
  }
  return [input];
}

function isRetryableApiArgs(args, input) {
  let method = null;
  let hasBodyOrFields = false;
  let hasInputFlag = false;
  let hasFileInput = false;
  let endpoint = null;
  const queries = [];
  let stopFlags = false;

  const recordField = (val, isTypedField) => {
    hasBodyOrFields = true;
    // `-F` / `--field` interpret `@<path>` as file reads, which cannot be
    // inspected from argv.
    if (isTypedField && val.startsWith('query=@')) return false;
    if (val.startsWith('query=')) {
      queries.push(val.slice('query='.length));
    }
    return true;
  };

  for (let i = 1; i < args.length; i += 1) {
    const arg = args[i];
    if (typeof arg !== 'string') return false;

    if (!stopFlags && arg === '--') {
      stopFlags = true;
      continue;
    }

    if (!stopFlags && arg.startsWith('-')) {
      if (arg === '-X' || arg === '--method') {
        if (i + 1 >= args.length || typeof args[i + 1] !== 'string') {
          return false;
        }
        method = args[++i].toUpperCase();
        continue;
      }
      if (arg.startsWith('-X') && arg.length > 2) {
        method = arg.slice(2).toUpperCase();
        continue;
      }
      if (arg.startsWith('--method=')) {
        method = arg.slice('--method='.length).toUpperCase();
        continue;
      }

      if (
        arg === '-f' ||
        arg === '-F' ||
        arg === '--raw-field' ||
        arg === '--field'
      ) {
        if (i + 1 >= args.length || typeof args[i + 1] !== 'string') {
          return false;
        }
        const val = args[++i];
        if (!recordField(val, arg === '-F' || arg === '--field')) return false;
        continue;
      }
      if ((arg.startsWith('-f') || arg.startsWith('-F')) && arg.length > 2) {
        if (!recordField(arg.slice(2), arg.startsWith('-F'))) return false;
        continue;
      }
      if (arg.startsWith('--raw-field=') || arg.startsWith('--field=')) {
        const val = arg.slice(arg.indexOf('=') + 1);
        if (!recordField(val, arg.startsWith('--field='))) return false;
        continue;
      }

      if (arg === '--input') {
        if (i + 1 >= args.length || typeof args[i + 1] !== 'string') {
          return false;
        }
        hasBodyOrFields = true;
        hasInputFlag = true;
        if (args[++i] !== '-') hasFileInput = true;
        continue;
      }
      if (arg.startsWith('--input=')) {
        hasBodyOrFields = true;
        hasInputFlag = true;
        if (arg.slice('--input='.length) !== '-') hasFileInput = true;
        continue;
      }

      if (API_VALUE_FLAGS.has(arg)) {
        if (i + 1 >= args.length || !isSafeArgString(args[i + 1])) {
          return false;
        }
        i += 1;
      }
      continue;
    }

    if (!endpoint) endpoint = arg;
  }

  if (!endpoint || hasControlOrLoneSurrogate(endpoint)) {
    return false;
  }

  if (endpoint === 'graphql') {
    if (hasFileInput) return false;
    // When `--input` is combined with `-f query=...`, `gh api` sends `--input`
    // as the body; fail closed so stdin mutations cannot hide behind `-f`.
    if (hasInputFlag && queries.length > 0) return false;
    if (method !== null && method !== 'POST' && method !== 'GET') return false;
    const docs = extractGraphqlQueries(queries, input);
    return docs.length > 0 && docs.every(isReadOnlyGraphql);
  }

  if (method !== null) {
    return method === 'GET' || method === 'HEAD';
  }
  // In `gh api`, passing -f/-F/--input without `-X GET` defaults to POST.
  return !hasBodyOrFields;
}

/**
 * True when a `gh` invocation is read-only or idempotent and safe to retry on
 * a transient gateway or transport error. Fails closed (false) for any
 * non-idempotent mutation.
 */
export function isRetryableGhArgs(args, input) {
  const safeArgs = readSafeArgsArray(args);
  if (!safeArgs) return false;
  if (input !== undefined && !isSafeArgString(input)) return false;

  const cmd = safeArgs[0];
  if (!cmd || hasControlOrLoneSurrogate(cmd)) return false;

  if (cmd === 'api') return isRetryableApiArgs(safeArgs, input);
  const sub = safeArgs[1];
  if (!sub || hasControlOrLoneSurrogate(sub)) return false;
  return (
    Object.prototype.hasOwnProperty.call(RETRYABLE_SUBCOMMANDS, cmd) &&
    RETRYABLE_SUBCOMMANDS[cmd].has(sub)
  );
}

function sleepSync(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

function defaultRunner(args, options) {
  return spawnSync('gh', args, options);
}

export function gh(args, rawOptions = {}) {
  const safeArgs = readSafeArgsArray(args);
  if (!safeArgs || !safeArgs[0] || hasControlOrLoneSurrogate(safeArgs[0])) {
    throw new TypeError('gh args must be a non-empty array of valid strings');
  }
  if (rawOptions !== undefined && !isPlainObject(rawOptions)) {
    throw new TypeError('gh options must be a plain object');
  }

  const {
    allowFailure = false,
    input,
    maxRetries = 2,
    retryDelayMs = 1000,
    runner,
  } = rawOptions ?? {};

  if (typeof allowFailure !== 'boolean') {
    throw new TypeError('gh allowFailure option must be a boolean');
  }
  if (input !== undefined && !isSafeArgString(input)) {
    throw new TypeError('gh input option must be a valid string');
  }
  if (
    typeof maxRetries !== 'number' ||
    !Number.isSafeInteger(maxRetries) ||
    maxRetries < 0 ||
    Object.is(maxRetries, -0) ||
    maxRetries > MAX_RETRIES
  ) {
    throw new RangeError(
      `gh maxRetries option must be a safe integer in [0, ${MAX_RETRIES}]`
    );
  }
  if (
    typeof retryDelayMs !== 'number' ||
    !Number.isFinite(retryDelayMs) ||
    retryDelayMs < 0 ||
    Object.is(retryDelayMs, -0) ||
    retryDelayMs > MAX_RETRY_DELAY_MS
  ) {
    throw new RangeError(
      `gh retryDelayMs option must be a finite number in [0, ${MAX_RETRY_DELAY_MS}]`
    );
  }
  if (runner !== undefined && typeof runner !== 'function') {
    throw new TypeError('gh runner option must be a function');
  }

  const run = runner ?? defaultRunner;
  const options = {
    encoding: 'utf8',
    input,
    maxBuffer: 64 * 1024 * 1024,
  };
  let r;
  for (let attempt = 0; ; attempt += 1) {
    r = run(safeArgs, options);
    if (r === null || typeof r !== 'object') {
      throw new Error('gh runner returned an invalid result');
    }
    if (
      r.status !== 0 &&
      !r.error &&
      attempt < maxRetries &&
      isRetryableGhArgs(safeArgs, input) &&
      isTransientGhError(r.stderr)
    ) {
      const delayMs = Math.min(retryDelayMs * 2 ** attempt, MAX_SLEEP_MS);
      if (delayMs > 0) sleepSync(delayMs);
      continue;
    }
    break;
  }
  if (r.error) throw r.error;
  if (r.status !== 0 && !allowFailure) {
    throw new Error(
      `gh ${safeArgs[0]} ${safeArgs[1] ?? ''} failed: ${String(r.stderr ?? '').trim()}`
    );
  }
  return r;
}

export function ghJson(args, options) {
  const res = gh(args, options);
  if (typeof res.stdout !== 'string') {
    throw new Error('ghJson received non-string stdout');
  }
  const out = res.stdout.trim();
  return out ? parseSafeJson(out, 'ghJson') : null;
}

/**
 * Every item of a paginated REST list: `jq` selects the items of one page,
 * each printed as one JSON line.
 */
export function ghPaginated(path, jq, options) {
  if (
    typeof path !== 'string' ||
    !path ||
    hasControlOrLoneSurrogate(path) ||
    path.startsWith('-') ||
    /\s/.test(path)
  ) {
    throw new TypeError('ghPaginated path must be a valid GitHub API path');
  }
  const pathWithoutQuery = path.split('?')[0];
  if (pathWithoutQuery.split('/').includes('..')) {
    throw new TypeError('ghPaginated path must not contain ".." segments');
  }
  if (
    typeof jq !== 'string' ||
    !jq.trim() ||
    NON_WS_CONTROL_CHAR_RE.test(jq) ||
    hasLoneSurrogate(jq)
  ) {
    throw new TypeError('ghPaginated jq filter must be a valid string');
  }

  const res = gh(['api', '--paginate', path, '--jq', jq], options);
  if (typeof res.stdout !== 'string') {
    throw new Error('ghPaginated received non-string stdout');
  }
  if (res.stdout.includes('\u0000') || hasLoneSurrogate(res.stdout)) {
    throw new Error('ghPaginated received malformed stdout');
  }
  return res.stdout
    .split(/\r?\n/)
    .filter((line) => line.trim())
    .map((line) => parseSafeJson(line, 'ghPaginated'));
}

/** A path segment per branch-name part: `fix#12` must not become `fix`. */
export const encodeRef = (ref) => {
  if (
    typeof ref !== 'string' ||
    !ref ||
    hasControlOrLoneSurrogate(ref) ||
    ref.includes('\\') ||
    ref.includes('..')
  ) {
    throw new TypeError('encodeRef ref must be a valid git ref string');
  }
  const segments = ref.split('/');
  for (const segment of segments) {
    if (!segment || segment === '.' || segment === '..') {
      throw new TypeError('encodeRef ref contains an invalid path segment');
    }
  }
  return segments.map(encodeURIComponent).join('/');
};

export const sleep = (ms) => {
  if (
    typeof ms !== 'number' ||
    !Number.isFinite(ms) ||
    ms < 0 ||
    Object.is(ms, -0) ||
    ms > MAX_SLEEP_MS
  ) {
    throw new RangeError(
      `sleep duration must be a finite number in [0, ${MAX_SLEEP_MS}]`
    );
  }
  return new Promise((resolve) => setTimeout(resolve, ms));
};

export const isMain = (url, argv1 = process.argv[1]) => {
  if (typeof url !== 'string' || !url || hasControlOrLoneSurrogate(url)) {
    return false;
  }
  if (
    typeof argv1 !== 'string' ||
    !argv1 ||
    argv1.includes('\u0000') ||
    hasLoneSurrogate(argv1)
  ) {
    return false;
  }
  try {
    return url === pathToFileURL(argv1).href;
  } catch {
    return false;
  }
};

function formatFailMessage(message) {
  let text;
  try {
    if (typeof message === 'string') {
      text = message;
    } else if (message instanceof Error) {
      text = message.message;
    } else if (message == null) {
      text = '';
    } else {
      text = String(message);
    }
  } catch {
    text = '[unformattable error message]';
  }
  return stripLoneSurrogates(text).replace(FAIL_CONTROL_CHAR_GLOBAL_RE, '');
}

/** Prints the message and exits non-zero: the scripts' one failure path. */
export function fail(message, rawOptions = {}) {
  let errFn = console.error;
  let exitFn = process.exit;
  if (isPlainObject(rawOptions)) {
    try {
      if (typeof rawOptions.error === 'function') errFn = rawOptions.error;
      if (typeof rawOptions.exit === 'function') exitFn = rawOptions.exit;
    } catch {
      // Fall back to default error and exit handlers.
    }
  }
  errFn(formatFailMessage(message));
  exitFn(1);
}
