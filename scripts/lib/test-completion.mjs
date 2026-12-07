// How the unit-test runners (apps/web/scripts/run-unit-tests.mjs and
// apps/importer/Scripts/run-tests.mjs) tell a file that ran to its end from one
// that Node left early (DOS/Rate#2909, #2911).
//
// A test whose last promise never settles makes Node exit with code 0 before the
// remaining assertions run (#2909: an unref'd timer was all that was left and
// about 6,500 lines were skipped). The exit code alone cannot see that, so:
//
//  * a script-style file must end by printing one completion line, and the
//    runner fails a file without one (a new file cannot join an exit-code-only
//    group);
//  * the runner reads that line from the file's source (the last
//    `console.log/warn/info` that says "passed" or carries a check mark or
//    party popper) and requires it to be the LAST "passed" / check-mark line the
//    run printed on its stream (stdout and stderr are checked apart, as the
//    runner gets them as two pipes), matched as a whole line, so an earlier
//    print cannot stand in for it;
//  * a `node:test` file reports its own pass count, so the runner requires that
//    summary with at least one test instead.
//
// Rule for authors: end a script-style test with its own distinct line, e.g.
// `console.log('✅ place seo suite passed');`, printed only after the last
// assertion and worded differently from the progress lines above it.

const CALL =
  /console\.(?:log|warn|info)\(\s*(['"`])((?:\\[\s\S]|(?!\1)[^\\])*)\1/g;

const MAX_LINE = 2000;
const MAX_PIECES = 8;
const MAX_STREAMS = 16;

const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

// eslint-disable-next-line no-control-regex
const ANSI = /\u001b\[[0-9;]*[A-Za-z]/g;
// eslint-disable-next-line no-control-regex
const NON_WS_CONTROL_CHAR_GLOBAL_RE =
  /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F]/g;

function isSafeIntInRange(value, min, max) {
  return (
    typeof value === 'number' &&
    !Object.is(value, -0) &&
    Number.isSafeInteger(value) &&
    value >= min &&
    value <= max
  );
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

function hasForbiddenOwnKey(obj) {
  try {
    for (const key of Reflect.ownKeys(obj)) {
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

function coerceSafeStreamText(value) {
  if (value === null || value === undefined) return { ok: true, text: '' };
  if (typeof value === 'string') return { ok: true, text: value };
  try {
    if (Buffer.isBuffer(value)) {
      return { ok: true, text: Buffer.prototype.toString.call(value, 'utf8') };
    }
  } catch {
    return { ok: false, text: '' };
  }
  return { ok: false, text: '' };
}

/** Surrogate-pair-safe string truncation. */
export function truncateSafe(value, maxLen) {
  if (typeof value !== 'string') {
    throw new TypeError('truncateSafe value must be a string');
  }
  if (!isSafeIntInRange(maxLen, 0, Number.MAX_SAFE_INTEGER)) {
    throw new RangeError(
      'truncateSafe maxLen must be a safe non-negative integer'
    );
  }
  if (maxLen === 0) return '';
  if (value.length <= maxLen) return value;
  const end =
    value.charCodeAt(maxLen - 1) >= 0xd800 &&
    value.charCodeAt(maxLen - 1) <= 0xdbff
      ? maxLen - 1
      : maxLen;
  return value.slice(0, end);
}

/**
 * True when the source itself imports `node:test` (the file reports its own pass
 * count). Anchored to a statement at the start of a line, so a string that merely
 * contains such an import (a test of this very check) does not count.
 */
export const importsNodeTest = (source) => {
  if (typeof source !== 'string') return false;
  return /^[ \t]*(?:import\b[^\n]*?from\s*|\}\s*from\s*|import\s*|(?:const|let|var)\b[^\n=]*=\s*(?:await\s+import|require)\s*\(\s*)['"]node:test['"]/m.test(
    source
  );
};

/** What marks a printed line as a "this finished" line. */
export const COMPLETION_WORD = /passed|✅|🎉/iu;

const escapeRegExp = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** `text` without terminal colour codes, non-whitespace control chars, or lone surrogates. */
export const stripAnsi = (text) => {
  const coerced = coerceSafeStreamText(text);
  if (!coerced.ok) return '';
  return stripLoneSurrogates(coerced.text.replace(ANSI, '')).replace(
    NON_WS_CONTROL_CHAR_GLOBAL_RE,
    ''
  );
};

/** The pattern of the last line a string literal prints, `${...}` as "anything". */
function wholeLinePattern(literal) {
  const unescaped = stripLoneSurrogates(
    literal.replace(/\\n/g, '\n').replace(/\\(['"`\\])/g, '$1')
  ).replace(NON_WS_CONTROL_CHAR_GLOBAL_RE, '');
  const lastLine = truncateSafe(
    unescaped
      .split('\n')
      .map((l) => l.trim())
      .filter(Boolean)
      .at(-1) ?? '',
    MAX_LINE
  );
  const pieces = lastLine.split(/\$\{[^}]*\}/);
  const kept =
    pieces.length > MAX_PIECES
      ? [
          ...pieces.slice(0, MAX_PIECES - 1),
          pieces.slice(MAX_PIECES - 1).join(''),
        ]
      : pieces;
  return new RegExp(`^${kept.map(escapeRegExp).join('.*')}$`, 'u');
}

/**
 * The completion line of a test source: `{ text, regex, ambiguous }` or `null`
 * when the source has none. `text` is the line cut at its first `${` (at least 8
 * characters, so a bare "✅" never counts); `regex` matches the whole printed
 * line; `ambiguous` is true when an earlier completion-like print starts with
 * the same text, so an early exit after it could pass for a finished run.
 */
export function completionLine(source) {
  if (typeof source !== 'string') return null;
  let found = null;
  const earlier = [];
  for (const m of source.matchAll(CALL)) {
    if (!COMPLETION_WORD.test(m[2])) continue;
    const rawText = stripLoneSurrogates(
      m[2]
        .split('${')[0]
        .replace(/\\n/g, '\n')
        .replace(/\\(['"`\\])/g, '$1')
    )
      .replace(NON_WS_CONTROL_CHAR_GLOBAL_RE, '')
      .split('\n')
      .map((l) => l.trim())
      .filter(Boolean)
      .at(-1);
    const text = rawText ? truncateSafe(rawText, MAX_LINE) : '';
    if (!text || text.length < 8) continue;
    if (found) earlier.push(found.text);
    found = { text, regex: wholeLinePattern(m[2]) };
  }
  if (!found) return null;
  return {
    ...found,
    ambiguous: earlier.some((t) => t.startsWith(found.text)),
  };
}

/**
 * Why a run that exited 0 still did not finish, or `null` when it did.
 * `source` is the test file, `streams` what it printed on stdout and on stderr
 * (the two are kept apart: their relative order is not known), `nodeTest`
 * whether it imports `node:test`.
 */
export function incompleteReason(input) {
  if (!isPlainObject(input) || hasForbiddenOwnKey(input)) {
    return 'invalid incompleteReason input: expected a plain options object';
  }
  const sourceProp = readOwnPropSafe(input, 'source');
  const streamsProp = readOwnPropSafe(input, 'streams');
  const nodeTestProp = readOwnPropSafe(input, 'nodeTest');
  if (!sourceProp.ok || !streamsProp.ok || !nodeTestProp.ok) {
    return 'invalid incompleteReason input: option getter threw';
  }

  const source = sourceProp.value;
  const streams = streamsProp.value;
  const nodeTest = nodeTestProp.value;

  if (typeof nodeTest !== 'boolean') {
    return 'invalid incompleteReason input: nodeTest must be a boolean';
  }
  if (typeof source !== 'string') {
    return 'invalid incompleteReason input: source must be a string';
  }

  let isArr = false;
  try {
    isArr = Array.isArray(streams);
  } catch {
    return 'invalid incompleteReason input: streams must be an array';
  }
  if (!isArr || hasForbiddenOwnKey(streams)) {
    return 'invalid incompleteReason input: streams must be an array';
  }
  let streamsLen;
  try {
    streamsLen = streams.length;
  } catch {
    return 'invalid incompleteReason input: streams length threw';
  }
  if (!isSafeIntInRange(streamsLen, 0, MAX_STREAMS)) {
    return 'invalid incompleteReason input: streams length out of bounds';
  }

  const texts = [];
  for (let i = 0; i < streamsLen; i += 1) {
    let rawStream;
    try {
      rawStream = streams[i];
    } catch {
      return `invalid incompleteReason input: streams[${i}] threw`;
    }
    const coerced = coerceSafeStreamText(rawStream);
    if (!coerced.ok) {
      return `invalid incompleteReason input: streams[${i}] must be a string or Buffer`;
    }
    texts.push(stripAnsi(coerced.text));
  }

  if (nodeTest) {
    const text = texts.join('\n');
    const summary = /^\s*(?:ℹ|#) tests (\d+)\s*$/m.exec(text);
    const count = summary ? Number(summary[1]) : NaN;
    return isSafeIntInRange(count, 1, Number.MAX_SAFE_INTEGER)
      ? null
      : 'printed no node:test summary with at least one test, so nothing proves it ran to the end';
  }
  const line = completionLine(source);
  if (!line) {
    return (
      'has no completion line: end the file with its own console.log such as ' +
      "'✅ <name> passed' so an early exit 0 cannot pass for a full run"
    );
  }
  let lastOverall = null;
  for (const text of texts) {
    let last = null;
    for (const raw of text.split('\n')) {
      const l = truncateSafe(raw.trim(), MAX_LINE);
      if (l && COMPLETION_WORD.test(l)) last = l;
    }
    if (last !== null && line.regex.test(last)) return null;
    lastOverall = last ?? lastOverall;
  }
  const last = lastOverall;
  return (
    `exited 0 but its last "passed" line is ${last === null ? 'missing' : JSON.stringify(last)}, ` +
    `not its completion line "${line.text}": a promise never settled and Node left early, ` +
    'so later assertions did not run'
  );
}
