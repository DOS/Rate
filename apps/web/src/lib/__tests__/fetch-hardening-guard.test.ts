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

const REGEX_PREFIX_KEYWORDS = new Set([
  ...JS_CALL_PREFIX_KEYWORDS,
  'instanceof',
  'do',
  'export',
  'extends',
  'import',
  'keyof',
  'as',
  'satisfies',
  'is',
  'asserts',
]);

const CONTROL_PAREN_KEYWORDS = new Set(['if', 'while', 'for', 'with']);

interface RegexScanContext {
  canStartRegex: boolean;
  afterDot: boolean;
  lastWord: string;
  lastPunct: string;
  parenStack: boolean[];
}

function createRegexScanContext(): RegexScanContext {
  return {
    canStartRegex: true,
    afterDot: false,
    lastWord: '',
    lastPunct: '',
    parenStack: [],
  };
}

/**
 * Returns the closing `/` index of a regex literal on the same line, or -1 if
 * the `/` cannot form a valid single-line regex literal.
 */
function scanRegexLiteralEnd(source: string, slashIndex: number): number {
  const next = source[slashIndex + 1];
  if (next === '/' || next === '*') return -1;

  let inCharClass = false;
  let j = slashIndex + 1;
  while (j < source.length) {
    const ch = source[j]!;
    if (ch === '\n' || ch === '\r') {
      return -1;
    }
    if (ch === '\\') {
      const escaped = source[j + 1];
      if (escaped === undefined || escaped === '\n' || escaped === '\r') {
        return -1;
      }
      j += 2;
      continue;
    }
    if (ch === '[') {
      inCharClass = true;
      j += 1;
      continue;
    }
    if (ch === ']' && inCharClass) {
      inCharClass = false;
      j += 1;
      continue;
    }
    if (ch === '/' && !inCharClass) {
      return j;
    }
    j += 1;
  }

  return -1;
}

function tryConsumeRegexLiteral(
  source: string,
  slashIndex: number,
  ctx: RegexScanContext
): { contentEnd: number; afterFlags: number } | null {
  if (!ctx.canStartRegex) return null;
  if (source[slashIndex - 1] === '<') return null;
  if (source[slashIndex + 1] === '>' && ctx.lastPunct === '}') return null;

  const contentEnd = scanRegexLiteralEnd(source, slashIndex);
  if (contentEnd === -1) return null;

  let afterFlags = contentEnd + 1;
  while (afterFlags < source.length && /[a-zA-Z]/.test(source[afterFlags]!)) {
    afterFlags += 1;
  }
  ctx.canStartRegex = false;
  ctx.afterDot = false;
  ctx.lastWord = '';
  ctx.lastPunct = '/';
  return { contentEnd, afterFlags };
}

function consumeWordOrNumberToken(
  source: string,
  startIndex: number,
  ctx: RegexScanContext
): number {
  const ch = source[startIndex]!;
  if (
    /[0-9]/.test(ch) ||
    (ch === '.' && /[0-9]/.test(source[startIndex + 1] ?? ''))
  ) {
    let i = startIndex + 1;
    while (i < source.length) {
      const cur = source[i]!;
      if (/[0-9A-Za-z_.]/.test(cur)) {
        if (
          (cur === 'e' || cur === 'E') &&
          (source[i + 1] === '+' || source[i + 1] === '-')
        ) {
          i += 2;
          continue;
        }
        i += 1;
        continue;
      }
      break;
    }
    ctx.canStartRegex = false;
    ctx.afterDot = false;
    ctx.lastWord = '';
    ctx.lastPunct = '';
    return i;
  }

  let i = startIndex + 1;
  while (i < source.length && /[A-Za-z0-9_$]/.test(source[i]!)) {
    i += 1;
  }
  const word = source.slice(startIndex, i);
  ctx.canStartRegex = !ctx.afterDot && REGEX_PREFIX_KEYWORDS.has(word);
  ctx.lastWord = ctx.afterDot ? '' : word;
  ctx.afterDot = false;
  ctx.lastPunct = '';
  return i;
}

function updateRegexContextOnChar(
  source: string,
  index: number,
  ctx: RegexScanContext
): number {
  const ch = source[index]!;
  const next = source[index + 1];

  if (
    ch === ' ' ||
    ch === '\t' ||
    ch === '\n' ||
    ch === '\r' ||
    ch === '\f' ||
    ch === '\v'
  ) {
    return index + 1;
  }
  if (/[A-Za-z0-9_$]/.test(ch) || (ch === '.' && /[0-9]/.test(next ?? ''))) {
    return consumeWordOrNumberToken(source, index, ctx);
  }
  if (ch === '(') {
    ctx.parenStack.push(CONTROL_PAREN_KEYWORDS.has(ctx.lastWord));
    ctx.canStartRegex = true;
    ctx.afterDot = false;
    ctx.lastWord = '';
    ctx.lastPunct = '(';
    return index + 1;
  }
  if (ch === ')') {
    ctx.canStartRegex = ctx.parenStack.pop() ?? false;
    ctx.afterDot = false;
    ctx.lastWord = '';
    ctx.lastPunct = ')';
    return index + 1;
  }
  if (ch === '[') {
    ctx.canStartRegex = true;
    ctx.afterDot = false;
    ctx.lastWord = '';
    ctx.lastPunct = '[';
    return index + 1;
  }
  if (ch === ']') {
    ctx.canStartRegex = false;
    ctx.afterDot = false;
    ctx.lastWord = '';
    ctx.lastPunct = ']';
    return index + 1;
  }
  if (ch === '{') {
    ctx.canStartRegex = true;
    ctx.afterDot = false;
    ctx.lastWord = '';
    ctx.lastPunct = '{';
    return index + 1;
  }
  if (ch === '}') {
    ctx.canStartRegex = true;
    ctx.afterDot = false;
    ctx.lastWord = '';
    ctx.lastPunct = '}';
    return index + 1;
  }
  if (ch === '.') {
    if (next === '.' && source[index + 2] === '.') {
      ctx.canStartRegex = true;
      ctx.afterDot = false;
      ctx.lastWord = '';
      ctx.lastPunct = '...';
      return index + 3;
    }
    ctx.canStartRegex = false;
    ctx.afterDot = true;
    ctx.lastWord = '';
    ctx.lastPunct = '.';
    return index + 1;
  }
  if ((ch === '+' && next === '+') || (ch === '-' && next === '-')) {
    ctx.canStartRegex = false;
    ctx.afterDot = false;
    ctx.lastWord = '';
    ctx.lastPunct = ch + ch;
    return index + 2;
  }
  if (ch === '=' && next === '>') {
    ctx.canStartRegex = true;
    ctx.afterDot = false;
    ctx.lastWord = '';
    ctx.lastPunct = '=>';
    return index + 2;
  }
  if (ch === '>' && next !== '=') {
    ctx.canStartRegex = false;
    ctx.afterDot = false;
    ctx.lastWord = '';
    ctx.lastPunct = '>';
    return index + 1;
  }

  ctx.canStartRegex = true;
  ctx.afterDot = false;
  ctx.lastWord = '';
  ctx.lastPunct = ch;
  return index + 1;
}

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
 * Strips line and block comments while preserving string/template/regex literals
 * and newline positions. Optionally blanks out static string/template/regex
 * literal contents so example snippets or regex quotes cannot interfere with
 * scanning executable code.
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
  const regexCtx = createRegexScanContext();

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
        regexCtx.canStartRegex = true;
        regexCtx.afterDot = false;
        regexCtx.lastWord = '';
        regexCtx.lastPunct = '{';
        i += 2;
        continue;
      }
      if (ch === quote) {
        regexCtx.canStartRegex = false;
        regexCtx.afterDot = false;
        regexCtx.lastWord = '';
        regexCtx.lastPunct = quote;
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

    if (ch === '/') {
      const regexSpan = tryConsumeRegexLiteral(source, i, regexCtx);
      if (regexSpan) {
        if (options.maskStringContents) {
          for (let k = i + 1; k < regexSpan.contentEnd; k += 1) {
            blankChar(k);
          }
        }
        i = regexSpan.afterFlags;
        continue;
      }
      regexCtx.canStartRegex = true;
      regexCtx.afterDot = false;
      regexCtx.lastWord = '';
      regexCtx.lastPunct = '/';
      i += next === '=' ? 2 : 1;
      continue;
    }

    if (ch === "'" || ch === '"' || ch === '`') {
      quote = ch;
      i += 1;
      continue;
    }

    i = updateRegexContextOnChar(source, i, regexCtx);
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
  const regexCtx = createRegexScanContext();

  let i = openIndex;
  while (i < source.length) {
    const ch = source[i]!;
    const next = source[i + 1];

    if (inLineComment) {
      if (ch === '\n') inLineComment = false;
      i += 1;
      continue;
    }
    if (inBlockComment) {
      if (ch === '*' && next === '/') {
        inBlockComment = false;
        i += 2;
        continue;
      }
      i += 1;
      continue;
    }
    if (quote !== null) {
      if (escaped) {
        escaped = false;
        i += 1;
        continue;
      }
      if (ch === '\\') {
        escaped = true;
        i += 1;
        continue;
      }
      if (ch === quote) {
        regexCtx.canStartRegex = false;
        regexCtx.afterDot = false;
        regexCtx.lastWord = '';
        regexCtx.lastPunct = quote;
        quote = null;
      }
      i += 1;
      continue;
    }

    if (ch === '/' && next === '/') {
      inLineComment = true;
      i += 2;
      continue;
    }
    if (ch === '/' && next === '*') {
      inBlockComment = true;
      i += 2;
      continue;
    }
    if (ch === '/') {
      const regexSpan = tryConsumeRegexLiteral(source, i, regexCtx);
      if (regexSpan) {
        i = regexSpan.afterFlags;
        continue;
      }
      regexCtx.canStartRegex = true;
      regexCtx.afterDot = false;
      regexCtx.lastWord = '';
      regexCtx.lastPunct = '/';
      i += next === '=' ? 2 : 1;
      continue;
    }
    if (ch === "'" || ch === '"' || ch === '`') {
      quote = ch;
      i += 1;
      continue;
    }

    if (ch === openChar) depth += 1;
    else if (ch === closeChar) {
      depth -= 1;
      if (depth === 0) return i;
    }
    i = updateRegexContextOnChar(source, i, regexCtx);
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
  const regexCtx = createRegexScanContext();

  let i = 0;
  while (i < argList.length) {
    const ch = argList[i]!;
    const next = argList[i + 1];
    if (quote !== null) {
      if (escaped) {
        escaped = false;
        i += 1;
        continue;
      }
      if (ch === '\\') {
        escaped = true;
        i += 1;
        continue;
      }
      if (ch === quote) {
        regexCtx.canStartRegex = false;
        regexCtx.afterDot = false;
        regexCtx.lastWord = '';
        regexCtx.lastPunct = quote;
        quote = null;
      }
      i += 1;
      continue;
    }
    if (ch === '/') {
      const regexSpan = tryConsumeRegexLiteral(argList, i, regexCtx);
      if (regexSpan) {
        i = regexSpan.afterFlags;
        continue;
      }
      regexCtx.canStartRegex = true;
      regexCtx.afterDot = false;
      regexCtx.lastWord = '';
      regexCtx.lastPunct = '/';
      i += next === '=' ? 2 : 1;
      continue;
    }
    if (ch === "'" || ch === '"' || ch === '`') {
      quote = ch;
      i += 1;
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
    i = updateRegexContextOnChar(argList, i, regexCtx);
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

  // Ignore generator function declarations such as `function* fetchProduct(...)`.
  if (prevChar === '*') {
    const prefix = maskedSource.slice(Math.max(0, cursor - 16), cursor);
    if (/\bfunction\s*$/.test(prefix)) return false;
  }

  // Ignore declarations and JSX button/label text such as `function fetchProduct()` or `TS fetch()`.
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

function isMethodDefinitionBodyStart(
  source: string,
  closeParen: number
): boolean {
  let j = closeParen + 1;
  while (j < source.length && /\s/.test(source[j]!)) {
    j += 1;
  }
  return source[j] === '{';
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
  const fetchCallRe = /\b(?:fetch|fetchImpl|fetchProduct)\s*\(/g;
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
    if (isMethodDefinitionBodyStart(commentFree, closeParen)) {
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

  test('flags fetch(), fetchImpl(), and fetchProduct() calls missing redirect: error', () => {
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

    const badFetchProduct = `const res = await fetchProduct('/api/test', {});`;
    const badFetchProductResult = findFetchRedirectViolations(
      badFetchProduct,
      'components/D.tsx'
    );
    assert.equal(badFetchProductResult.violations.length, 1);
    assert.equal(badFetchProductResult.callCount, 1);
  });

  test('handles regex literals containing unpaired quotes and disambiguates division', () => {
    const afterRegexQuote = `
      const re = /'/;
      const res = await fetch('/api/test');
    `;
    const regexResult = findFetchRedirectViolations(
      afterRegexQuote,
      'components/RegexSingleQuote.tsx'
    );
    assert.equal(regexResult.callCount, 1);
    assert.equal(regexResult.violations.length, 1);

    const afterCharClassQuotes = `
      const re = /["']/g;
      const res = await fetch('/api/test');
    `;
    const charClassResult = findFetchRedirectViolations(
      afterCharClassQuotes,
      'components/RegexCharClass.tsx'
    );
    assert.equal(charClassResult.callCount, 1);
    assert.equal(charClassResult.violations.length, 1);

    const divisionAndRegex = `
      const half = total / 2;
      const scaled = (a + b) / 10;
      const item = arr[0] / 3;
      const inc = count++ / 4;
      const escapedSlash = /[/'"]/g;
      const fetchInRegex = /fetch\\(/;
      const ok = await fetch(url.replace(/'/g, ''), { redirect: 'error' });
    `;
    const divResult = findFetchRedirectViolations(
      divisionAndRegex,
      'components/DivisionAndRegex.tsx'
    );
    assert.deepEqual(divResult.violations, []);
    assert.equal(divResult.callCount, 1);
  });

  test('allows compliant fetch/fetchImpl/fetchProduct calls and ignores declarations, comments, snippet templates, and JSX labels', () => {
    const clean = `
      // Example: fetch('/api/commented-out')
      export function buildPlaygroundSnippets() {
        return {
          fetchSnippet: \`const res = await fetch("https://rate.vn/api/test", { headers: { Accept: "application/json" } });\`,
        };
      }
      function fetchProduct(url: string, init: RequestInit) {
        return fetch(url, { ...init, redirect: 'error' });
      }
      const wrapper = {
        fetchProduct(url: string) {
          return fetch(url, { redirect: 'error' });
        },
      };
      export async function run(fetchImpl: typeof fetch) {
        const fetchInit: RequestInit = { method: 'GET', redirect: 'error' };
        const a = await fetchImpl('/api/a', fetchInit);
        const b = await fetch('/api/b', { redirect: 'error' });
        const c = await fetchProduct('/api/c', { redirect: 'error' });
        return [a, b, c];
      }
      export function Label() {
        return <button type="button">TS fetch()</button>;
      }
    `;
    const result = findFetchRedirectViolations(clean, playgroundRelPath);
    assert.deepEqual(result.violations, []);
    assert.equal(result.callCount, 5);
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

  test("every runtime fetch(), fetchImpl(), and fetchProduct() call includes redirect: 'error' inside its options argument", () => {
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
      `Expected >= 25 runtime fetch/fetchImpl/fetchProduct calls under apps/web/src, found ${totalCalls}`
    );
    assert.deepEqual(
      violations,
      [],
      `Found runtime fetch/fetchImpl/fetchProduct calls missing redirect: 'error':\n${violations.join('\n')}`
    );
  });
});
