import assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';

const testDir = path.dirname(fileURLToPath(import.meta.url));
const webSrcRoot = path.resolve(testDir, '../..');
const fetchResponseRelPath = 'lib/fetch-response.ts';
const playgroundRelPath = 'components/developers/ApiPlaygroundClient.tsx';

const TEST_FILE_RE = /\.(?:test|spec)\.tsx?$/;
const INLINE_BODY_CANCEL_RE = /\bbody\s*\?\.\s*cancel\b/;
const REDIRECT_ERROR_RE = /\bredirect\s*:\s*['"]error['"]/;

const JS_CALL_PREFIX_KEYWORDS = new Set([
  'await',
  'return',
  'void',
  'typeof',
  'yield',
  'throw',
  'new',
  'else',
  'case',
  'delete',
  'in',
  'of',
  'default',
]);

function walkNonTestSourceFiles(dir: string, out: string[]): void {
  if (!existsSync(dir)) return;
  for (const entry of readdirSync(dir)) {
    if (
      entry === '__tests__' ||
      entry === 'node_modules' ||
      entry === '.next' ||
      entry === 'dist'
    ) {
      continue;
    }
    const fullPath = path.join(dir, entry);
    if (statSync(fullPath).isDirectory()) {
      walkNonTestSourceFiles(fullPath, out);
      continue;
    }
    if (
      (entry.endsWith('.ts') || entry.endsWith('.tsx')) &&
      !entry.endsWith('.d.ts') &&
      !TEST_FILE_RE.test(entry)
    ) {
      out.push(fullPath);
    }
  }
}

/**
 * Strips line and block comments while preserving string/template literals and
 * newline positions. Optionally blanks out static string/template literal
 * contents so example snippets are not mistaken for executable code.
 */
function maskCommentsAndStrings(
  source: string,
  options: { maskStringContents: boolean }
): string {
  const chars = source.split('');
  let i = 0;
  let inLineComment = false;
  let inBlockComment = false;
  let quote: "'" | '"' | '`' | null = null;
  let templateExprDepth = 0;
  const templateStack: number[] = [];

  const blankChar = (idx: number) => {
    if (chars[idx] !== '\n' && chars[idx] !== '\r') {
      chars[idx] = ' ';
    }
  };

  while (i < chars.length) {
    const ch = chars[i]!;
    const next = chars[i + 1];

    if (inLineComment) {
      blankChar(i);
      if (ch === '\n') inLineComment = false;
      i += 1;
      continue;
    }

    if (inBlockComment) {
      blankChar(i);
      if (ch === '*' && next === '/') {
        blankChar(i + 1);
        inBlockComment = false;
        i += 2;
        continue;
      }
      i += 1;
      continue;
    }

    if (quote !== null) {
      if (ch === '\\') {
        if (options.maskStringContents) {
          blankChar(i);
          if (i + 1 < chars.length) blankChar(i + 1);
        }
        i += 2;
        continue;
      }
      if (quote === '`' && ch === '$' && next === '{') {
        if (options.maskStringContents) {
          blankChar(i);
          blankChar(i + 1);
        }
        templateStack.push(templateExprDepth);
        templateExprDepth = 1;
        quote = null;
        i += 2;
        continue;
      }
      if (ch === quote) {
        quote = null;
        i += 1;
        continue;
      }
      if (options.maskStringContents) {
        blankChar(i);
      }
      i += 1;
      continue;
    }

    if (templateStack.length > 0) {
      if (ch === '{') {
        templateExprDepth += 1;
      } else if (ch === '}') {
        templateExprDepth -= 1;
        if (templateExprDepth === 0) {
          templateExprDepth = templateStack.pop()!;
          quote = '`';
          i += 1;
          continue;
        }
      }
    }

    if (ch === '/' && next === '/') {
      blankChar(i);
      blankChar(i + 1);
      inLineComment = true;
      i += 2;
      continue;
    }

    if (ch === '/' && next === '*') {
      blankChar(i);
      blankChar(i + 1);
      inBlockComment = true;
      i += 2;
      continue;
    }

    if (ch === "'" || ch === '"' || ch === '`') {
      quote = ch;
      i += 1;
      continue;
    }

    i += 1;
  }

  return chars.join('');
}

function findMatchingDelimiter(
  source: string,
  openIndex: number,
  openChar: string,
  closeChar: string
): number {
  let depth = 0;
  let inLineComment = false;
  let inBlockComment = false;
  let quote: "'" | '"' | '`' | null = null;
  let escaped = false;

  for (let i = openIndex; i < source.length; i += 1) {
    const ch = source[i]!;
    const next = source[i + 1];

    if (inLineComment) {
      if (ch === '\n') inLineComment = false;
      continue;
    }
    if (inBlockComment) {
      if (ch === '*' && next === '/') {
        inBlockComment = false;
        i += 1;
      }
      continue;
    }
    if (quote !== null) {
      if (escaped) {
        escaped = false;
        continue;
      }
      if (ch === '\\') {
        escaped = true;
        continue;
      }
      if (ch === quote) quote = null;
      continue;
    }

    if (ch === '/' && next === '/') {
      inLineComment = true;
      i += 1;
      continue;
    }
    if (ch === '/' && next === '*') {
      inBlockComment = true;
      i += 1;
      continue;
    }
    if (ch === "'" || ch === '"' || ch === '`') {
      quote = ch;
      continue;
    }

    if (ch === openChar) depth += 1;
    else if (ch === closeChar) {
      depth -= 1;
      if (depth === 0) return i;
    }
  }

  return -1;
}

function stripBuildPlaygroundSnippets(source: string): string {
  const marker = 'export function buildPlaygroundSnippets(';
  const start = source.indexOf(marker);
  if (start === -1) return source;
  const paramClose = findMatchingDelimiter(
    source,
    source.indexOf('(', start),
    '(',
    ')'
  );
  if (paramClose === -1) return source;
  const openBrace = source.indexOf('{', paramClose);
  if (openBrace === -1) return source;
  const closeBrace = findMatchingDelimiter(source, openBrace, '{', '}');
  if (closeBrace === -1) return source;

  const maskedBody = source
    .slice(openBrace, closeBrace + 1)
    .replace(/[^\r\n]/g, ' ');
  return source.slice(0, openBrace) + maskedBody + source.slice(closeBrace + 1);
}

function splitTopLevelArgs(argList: string): string[] {
  const args: string[] = [];
  let paren = 0;
  let brace = 0;
  let bracket = 0;
  let quote: "'" | '"' | '`' | null = null;
  let escaped = false;
  let start = 0;

  for (let i = 0; i < argList.length; i += 1) {
    const ch = argList[i]!;
    if (quote !== null) {
      if (escaped) {
        escaped = false;
        continue;
      }
      if (ch === '\\') {
        escaped = true;
        continue;
      }
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === "'" || ch === '"' || ch === '`') {
      quote = ch;
      continue;
    }
    if (ch === '(') paren += 1;
    else if (ch === ')') paren -= 1;
    else if (ch === '{') brace += 1;
    else if (ch === '}') brace -= 1;
    else if (ch === '[') bracket += 1;
    else if (ch === ']') bracket -= 1;
    else if (ch === ',' && paren === 0 && brace === 0 && bracket === 0) {
      args.push(argList.slice(start, i).trim());
      start = i + 1;
    }
  }

  const tail = argList.slice(start).trim();
  if (tail) args.push(tail);
  return args;
}

function resolveOptionsArgument(
  optionsArg: string,
  precedingSource: string
): string | null {
  const trimmed = optionsArg.trim();
  if (!trimmed) return null;
  if (trimmed.startsWith('{')) {
    return trimmed;
  }
  if (/^[A-Za-z_$][A-Za-z0-9_$]*$/.test(trimmed)) {
    const declRe = new RegExp(
      `\\b(?:const|let|var)\\s+${trimmed}\\b[^=]*=\\s*\\{`,
      'g'
    );
    let lastMatch: RegExpExecArray | null = null;
    let m: RegExpExecArray | null;
    while ((m = declRe.exec(precedingSource)) !== null) {
      lastMatch = m;
    }
    if (lastMatch) {
      const openBrace = lastMatch.index + lastMatch[0].length - 1;
      const closeBrace = findMatchingDelimiter(
        precedingSource,
        openBrace,
        '{',
        '}'
      );
      if (closeBrace !== -1) {
        return precedingSource.slice(openBrace, closeBrace + 1);
      }
    }
  }
  return trimmed;
}

function isExecutableFetchCall(
  maskedSource: string,
  matchIndex: number
): boolean {
  let cursor = matchIndex - 1;
  let sawSpaceOnLine = false;
  while (cursor >= 0) {
    const ch = maskedSource[cursor]!;
    if (ch === ' ' || ch === '\t') {
      sawSpaceOnLine = true;
      cursor -= 1;
      continue;
    }
    break;
  }

  if (cursor < 0) return true;
  const prevChar = maskedSource[cursor]!;

  // Ignore member calls like `client.fetch(...)` unless explicitly global.
  if (prevChar === '.') {
    const prefix = maskedSource.slice(Math.max(0, cursor - 16), cursor);
    return /(?:globalThis|window|self)$/.test(prefix);
  }

  // Ignore JSX button/label text such as `TS fetch()` where an identifier precedes `fetch(`.
  if (sawSpaceOnLine && /[A-Za-z0-9_$]/.test(prevChar)) {
    let wordStart = cursor;
    while (
      wordStart > 0 &&
      /[A-Za-z0-9_$]/.test(maskedSource[wordStart - 1]!)
    ) {
      wordStart -= 1;
    }
    const precedingWord = maskedSource.slice(wordStart, cursor + 1);
    return JS_CALL_PREFIX_KEYWORDS.has(precedingWord);
  }

  return true;
}

function lineNumberAt(source: string, index: number): number {
  let line = 1;
  for (let i = 0; i < index; i += 1) {
    if (source[i] === '\n') line += 1;
  }
  return line;
}

export function findInlineBodyCancelViolations(
  source: string,
  relPath: string
): string[] {
  if (relPath === fetchResponseRelPath) return [];
  const commentFree = maskCommentsAndStrings(source, {
    maskStringContents: false,
  });
  const violations: string[] = [];
  const lines = commentFree.split('\n');
  lines.forEach((line, idx) => {
    if (INLINE_BODY_CANCEL_RE.test(line)) {
      violations.push(
        `${relPath}:${idx + 1} uses inline body?.cancel instead of cancelUnreadResponseBody(...)`
      );
    }
  });
  return violations;
}

export function findFetchRedirectViolations(
  rawSource: string,
  relPath: string
): { violations: string[]; callCount: number } {
  const withoutSnippets =
    relPath === playgroundRelPath
      ? stripBuildPlaygroundSnippets(rawSource)
      : rawSource;
  const commentFree = maskCommentsAndStrings(withoutSnippets, {
    maskStringContents: false,
  });
  const maskedForScan = maskCommentsAndStrings(withoutSnippets, {
    maskStringContents: true,
  });

  const violations: string[] = [];
  let callCount = 0;
  const fetchCallRe = /\b(?:fetch|fetchImpl)\s*\(/g;
  let match: RegExpExecArray | null;

  while ((match = fetchCallRe.exec(maskedForScan)) !== null) {
    if (!isExecutableFetchCall(maskedForScan, match.index)) {
      continue;
    }
    const openParen = maskedForScan.indexOf('(', match.index);
    const closeParen = findMatchingDelimiter(commentFree, openParen, '(', ')');
    if (closeParen === -1) {
      violations.push(
        `${relPath}:${lineNumberAt(rawSource, match.index)} has an unbalanced fetch call`
      );
      continue;
    }

    callCount += 1;
    const rawArgs = commentFree.slice(openParen + 1, closeParen);
    const args = splitTopLevelArgs(rawArgs);
    const line = lineNumberAt(rawSource, match.index);

    if (args.length < 2) {
      violations.push(
        `${relPath}:${line} fetch call is missing options argument with redirect: 'error'`
      );
      continue;
    }

    const resolvedOptions = resolveOptionsArgument(
      args[1]!,
      commentFree.slice(0, match.index)
    );
    if (!resolvedOptions || !REDIRECT_ERROR_RE.test(resolvedOptions)) {
      violations.push(
        `${relPath}:${line} fetch call options argument must include redirect: 'error'`
      );
    }
  }

  return { violations, callCount };
}

describe('fetch hardening guard self-checks', () => {
  test('flags inline body?.cancel outside lib/fetch-response.ts', () => {
    const sample = `
      const res = await fetch('/api/test', { redirect: 'error' });
      if (!res.ok) {
        void res.body?.cancel?.()?.catch?.(() => {});
      }
    `;
    const bodyCancelViolations = findInlineBodyCancelViolations(
      sample,
      'components/Example.tsx'
    );
    assert.equal(bodyCancelViolations.length, 1);
    assert.equal(
      findInlineBodyCancelViolations(sample, fetchResponseRelPath).length,
      0
    );
  });

  test('flags fetch() and fetchImpl() calls missing redirect: error', () => {
    const missingOptions = `const res = await fetch('/api/test');`;
    assert.equal(
      findFetchRedirectViolations(missingOptions, 'components/A.tsx').violations
        .length,
      1
    );

    const missingRedirect = `const res = await fetch('/api/test', { method: 'POST' });`;
    assert.equal(
      findFetchRedirectViolations(missingRedirect, 'components/B.tsx')
        .violations.length,
      1
    );

    const badFetchInit = `
      const fetchInit: RequestInit = { method: 'GET' };
      const res = await fetchImpl('/api/test', fetchInit);
    `;
    assert.equal(
      findFetchRedirectViolations(badFetchInit, 'components/C.tsx').violations
        .length,
      1
    );
  });

  test('allows compliant fetch/fetchImpl calls and ignores comments, snippet templates, and JSX labels', () => {
    const clean = `
      // Example: fetch('/api/commented-out')
      export function buildPlaygroundSnippets() {
        return {
          fetchSnippet: \`const res = await fetch("https://rate.vn/api/test", { headers: { Accept: "application/json" } });\`,
        };
      }
      export async function run(fetchImpl: typeof fetch) {
        const fetchInit: RequestInit = { method: 'GET', redirect: 'error' };
        const a = await fetchImpl('/api/a', fetchInit);
        const b = await fetch('/api/b', { redirect: 'error' });
        return [a, b];
      }
      export function Label() {
        return <button type="button">TS fetch()</button>;
      }
    `;
    const result = findFetchRedirectViolations(clean, playgroundRelPath);
    assert.deepEqual(result.violations, []);
    assert.equal(result.callCount, 2);
  });
});

describe('apps/web/src fetch hardening repository guard', () => {
  const sourceFiles: string[] = [];
  walkNonTestSourceFiles(webSrcRoot, sourceFiles);
  sourceFiles.sort();

  test('scans a non-trivial set of non-test .ts/.tsx files under apps/web/src', () => {
    assert.ok(
      sourceFiles.length > 200,
      `Expected > 200 non-test source files under apps/web/src, found ${sourceFiles.length}`
    );
  });

  test('zero inline body?.cancel calls exist outside apps/web/src/lib/fetch-response.ts', () => {
    const violations: string[] = [];
    for (const filePath of sourceFiles) {
      const relPath = path.relative(webSrcRoot, filePath).replaceAll('\\', '/');
      const source = readFileSync(filePath, 'utf8');
      violations.push(...findInlineBodyCancelViolations(source, relPath));
    }
    assert.deepEqual(
      violations,
      [],
      `Found inline body?.cancel calls outside ${fetchResponseRelPath}:\n${violations.join('\n')}`
    );
  });

  test("every runtime fetch() and fetchImpl() call includes redirect: 'error' inside its options argument", () => {
    const violations: string[] = [];
    let totalCalls = 0;

    for (const filePath of sourceFiles) {
      const relPath = path.relative(webSrcRoot, filePath).replaceAll('\\', '/');
      const source = readFileSync(filePath, 'utf8');
      const result = findFetchRedirectViolations(source, relPath);
      totalCalls += result.callCount;
      violations.push(...result.violations);
    }

    assert.ok(
      totalCalls >= 25,
      `Expected >= 25 runtime fetch/fetchImpl calls under apps/web/src, found ${totalCalls}`
    );
    assert.deepEqual(
      violations,
      [],
      `Found runtime fetch/fetchImpl calls missing redirect: 'error':\n${violations.join('\n')}`
    );
  });
});
