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

/**
 * True when the source itself imports `node:test` (the file reports its own pass
 * count). Anchored to a statement at the start of a line, so a string that merely
 * contains such an import (a test of this very check) does not count.
 */
export const importsNodeTest = (source) =>
  /^[ \t]*(?:import\b[^\n]*?from\s*|\}\s*from\s*|import\s*|(?:const|let|var)\b[^\n=]*=\s*(?:await\s+import|require)\s*\(\s*)['"]node:test['"]/m.test(
    source
  );

/** What marks a printed line as a "this finished" line. */
export const COMPLETION_WORD = /passed|✅|🎉/iu;

const MAX_LINE = 2000;
const MAX_PIECES = 8;

const escapeRegExp = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

// eslint-disable-next-line no-control-regex
const ANSI = /\u001b\[[0-9;]*[A-Za-z]/g;

/** `text` without terminal colour codes. */
export const stripAnsi = (text) => String(text ?? '').replace(ANSI, '');

/** The pattern of the last line a string literal prints, `${...}` as "anything". */
function wholeLinePattern(literal) {
  const unescaped = literal.replace(/\\n/g, '\n').replace(/\\(['"`\\])/g, '$1');
  const lastLine =
    unescaped
      .split('\n')
      .map((l) => l.trim())
      .filter(Boolean)
      .at(-1) ?? '';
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
  let found = null;
  const earlier = [];
  for (const m of source.matchAll(CALL)) {
    if (!COMPLETION_WORD.test(m[2])) continue;
    const text = m[2]
      .split('${')[0]
      .replace(/\\n/g, '\n')
      .replace(/\\(['"`\\])/g, '$1')
      .split('\n')
      .map((l) => l.trim())
      .filter(Boolean)
      .at(-1);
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
export function incompleteReason({ source, streams, nodeTest }) {
  const texts = streams.map((s) => stripAnsi(s ?? ''));
  if (nodeTest) {
    const text = texts.join('\n');
    const summary = /^\s*(?:ℹ|#) tests (\d+)\s*$/m.exec(text);
    return summary && Number(summary[1]) > 0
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
      const l = raw.trim().slice(0, MAX_LINE);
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
