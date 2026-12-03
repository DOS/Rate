// Shared helpers for the agent release scripts in scripts/ops (DOS/Rate#865).
// They drive the GitHub CLI with argument arrays, never a shell string, so no
// value is ever interpreted by a shell.

import { spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';

export const DEFAULT_REPO = 'DOS/Rate';

const TRANSIENT_GH_ERROR_RE =
  /\b(?:502|503|504)\b|bad gateway|service unavailable|gateway timeout|econnreset|etimedout|eai_again|connection reset by peer|tls handshake timeout|unexpected eof|i\/o timeout|stream error/i;

const HTTP_4XX_RE = /\bHTTP(?:\/\d(?:\.\d)?)?\s+4\d\d\b|\(HTTP\s+4\d\d\)/i;

/**
 * True when `stderr` reports a transient GitHub gateway or transport failure
 * (HTTP 502/503/504, socket reset, DNS/TLS/stream timeout). Returns false for
 * 4xx client errors and empty or non-string values.
 */
export function isTransientGhError(stderr) {
  if (typeof stderr !== 'string' || !stderr) return false;
  if (HTTP_4XX_RE.test(stderr)) return false;
  return TRANSIENT_GH_ERROR_RE.test(stderr);
}

const RETRYABLE_SUBCOMMANDS = {
  pr: new Set(['view', 'list', 'checks', 'status', 'diff']),
  issue: new Set(['view', 'list', 'status', 'edit']),
  run: new Set(['list', 'view']),
  repo: new Set(['view']),
  label: new Set(['create']),
  project: new Set(['item-edit', 'item-add']),
};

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
  if (typeof doc !== 'string' || !doc.trim()) return false;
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
  if (typeof input !== 'string' || !input.trim()) return [];
  try {
    const parsed = JSON.parse(input);
    if (parsed && typeof parsed === 'object') {
      return typeof parsed.query === 'string' ? [parsed.query] : [];
    }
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
        i += 1;
      }
      continue;
    }

    if (!endpoint) endpoint = arg;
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
  if (!Array.isArray(args) || args.length === 0) return false;
  const cmd = args[0];
  const sub = args[1];
  if (typeof cmd !== 'string') return false;

  if (cmd === 'api') return isRetryableApiArgs(args, input);
  if (typeof sub !== 'string') return false;
  return RETRYABLE_SUBCOMMANDS[cmd]?.has(sub) ?? false;
}

function sleepSync(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

function defaultRunner(args, options) {
  return spawnSync('gh', args, options);
}

export function gh(
  args,
  {
    allowFailure = false,
    input,
    maxRetries = 2,
    retryDelayMs = 1000,
    runner,
  } = {}
) {
  const run = runner ?? defaultRunner;
  const options = {
    encoding: 'utf8',
    input,
    maxBuffer: 64 * 1024 * 1024,
  };
  let r;
  for (let attempt = 0; ; attempt += 1) {
    r = run(args, options);
    if (
      r.status !== 0 &&
      !r.error &&
      attempt < maxRetries &&
      isRetryableGhArgs(args, input) &&
      isTransientGhError(r.stderr)
    ) {
      const delayMs = retryDelayMs * 2 ** attempt;
      if (delayMs > 0) sleepSync(delayMs);
      continue;
    }
    break;
  }
  if (r.error) throw r.error;
  if (r.status !== 0 && !allowFailure) {
    throw new Error(
      `gh ${args[0]} ${args[1] ?? ''} failed: ${String(r.stderr ?? '').trim()}`
    );
  }
  return r;
}

export function ghJson(args) {
  const out = gh(args).stdout.trim();
  return out ? JSON.parse(out) : null;
}

/**
 * Every item of a paginated REST list: `jq` selects the items of one page,
 * each printed as one JSON line.
 */
export function ghPaginated(path, jq) {
  return gh(['api', '--paginate', path, '--jq', jq])
    .stdout.split('\n')
    .filter((line) => line.trim())
    .map((line) => JSON.parse(line));
}

/** A path segment per branch-name part: `fix#12` must not become `fix`. */
export const encodeRef = (ref) =>
  ref.split('/').map(encodeURIComponent).join('/');

export const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export const isMain = (url) =>
  url === pathToFileURL(process.argv[1] ?? '').href;

/** Prints the message and exits non-zero: the scripts' one failure path. */
export function fail(message) {
  console.error(message);
  process.exit(1);
}
