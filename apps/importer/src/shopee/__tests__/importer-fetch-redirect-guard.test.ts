import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { releaseResponseBody as releaseReviewAnalyzerBody } from '../ai-review-analyzer.js';
import { releaseResponseBody as releaseSpecEnricherBody } from '../ai-spec-enricher.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const importerSrcDir = path.resolve(__dirname, '../..');

function skipQuoted(src: string, start: number, quote: string): number {
  let i = start + 1;
  while (i < src.length) {
    const ch = src[i];
    if (ch === '\\') {
      i += 2;
      continue;
    }
    if (quote === '`' && ch === '$' && src[i + 1] === '{') {
      i += 2;
      let braceDepth = 1;
      while (i < src.length && braceDepth > 0) {
        const inner = src[i];
        if (inner === '/' && src[i + 1] === '/') {
          const nl = src.indexOf('\n', i + 2);
          i = nl === -1 ? src.length : nl + 1;
          continue;
        }
        if (inner === '/' && src[i + 1] === '*') {
          const end = src.indexOf('*/', i + 2);
          i = end === -1 ? src.length : end + 2;
          continue;
        }
        if (inner === "'" || inner === '"' || inner === '`') {
          i = skipQuoted(src, i, inner);
          continue;
        }
        if (inner === '{') braceDepth += 1;
        else if (inner === '}') braceDepth -= 1;
        i += 1;
      }
      continue;
    }
    if (ch === quote) {
      return i + 1;
    }
    i += 1;
  }
  return src.length;
}

/** Extracts full `callee(...)` call substrings using balanced parentheses. */
function extractFetchCalls(source: string, callees: readonly string[]): string[] {
  const calls: string[] = [];
  let i = 0;
  while (i < source.length) {
    const ch = source[i];
    if (ch === '/' && source[i + 1] === '/') {
      const nl = source.indexOf('\n', i + 2);
      i = nl === -1 ? source.length : nl + 1;
      continue;
    }
    if (ch === '/' && source[i + 1] === '*') {
      const end = source.indexOf('*/', i + 2);
      i = end === -1 ? source.length : end + 2;
      continue;
    }
    if (ch === "'" || ch === '"' || ch === '`') {
      i = skipQuoted(source, i, ch);
      continue;
    }
    const matchedCallee = callees.find(
      callee =>
        source.startsWith(`${callee}(`, i) &&
        (i === 0 || !/[A-Za-z0-9_$.]/.test(source[i - 1] ?? ''))
    );
    if (matchedCallee) {
      const openIdx = i + matchedCallee.length;
      let depth = 0;
      let j = openIdx;
      while (j < source.length) {
        const c = source[j];
        if (c === '/' && source[j + 1] === '/') {
          const nl = source.indexOf('\n', j + 2);
          j = nl === -1 ? source.length : nl + 1;
          continue;
        }
        if (c === '/' && source[j + 1] === '*') {
          const end = source.indexOf('*/', j + 2);
          j = end === -1 ? source.length : end + 2;
          continue;
        }
        if (c === "'" || c === '"' || c === '`') {
          j = skipQuoted(source, j, c);
          continue;
        }
        if (c === '(') depth += 1;
        else if (c === ')') {
          depth -= 1;
          if (depth === 0) {
            calls.push(source.slice(i, j + 1));
            i = j + 1;
            break;
          }
        }
        j += 1;
      }
      if (depth !== 0) break;
      continue;
    }
    i += 1;
  }
  return calls;
}

function listNonTestTsFiles(rootDir: string): string[] {
  const files: string[] = [];
  const walk = (dir: string) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (entry.name === 'node_modules' || entry.name === '__tests__') continue;
      const fullPath = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(fullPath);
        continue;
      }
      if (!entry.name.endsWith('.ts')) continue;
      if (
        entry.name.endsWith('.test.ts') ||
        entry.name.endsWith('-test.ts') ||
        entry.name.startsWith('test-')
      ) {
        continue;
      }
      files.push(fullPath);
    }
  };
  walk(rootDir);
  return files.sort();
}

describe('DOS/Rate#2671 importer fetch redirect and releaseResponseBody guards', () => {
  it('every runtime fetch call under apps/importer/src sets redirect error', () => {
    const files = listNonTestTsFiles(importerSrcDir);
    assert.ok(files.length > 0, 'expected non-test .ts files under apps/importer/src');

    let totalCalls = 0;
    const filesWithFetch = new Set<string>();
    for (const filePath of files) {
      const source = fs.readFileSync(filePath, 'utf8');
      const calls = extractFetchCalls(source, ['fetch', 'fetchFn', 'fetchImpl']);
      if (calls.length === 0) continue;
      const rel = path.relative(importerSrcDir, filePath).replace(/\\/g, '/');
      filesWithFetch.add(rel);
      for (const [idx, call] of calls.entries()) {
        totalCalls += 1;
        assert.match(
          call,
          /\bredirect\s*:\s*['"]error['"]/,
          `${rel} fetch call #${idx + 1} must set redirect to error:\n${call}`
        );
      }
    }

    assert.ok(totalCalls >= 5, `expected at least 5 runtime fetch calls, found ${totalCalls}`);
    for (const expectedFile of [
      'shopee/ai-review-analyzer.ts',
      'shopee/ai-spec-enricher.ts',
      'shopee/alert-mailer.ts',
      'shopee/jobs/review-ai-points.ts',
    ]) {
      assert.ok(
        filesWithFetch.has(expectedFile),
        `expected ${expectedFile} to contain runtime fetch calls`
      );
    }
  });

  it('releaseResponseBody handles null, undefined, missing body, sync throws, rejected promises, and happy path', async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => {
      unhandled.push(reason);
    };
    process.on('unhandledRejection', onUnhandled);

    try {
      for (const [name, releaseFn] of [
        ['ai-spec-enricher', releaseSpecEnricherBody],
        ['ai-review-analyzer', releaseReviewAnalyzerBody],
      ] as const) {
        assert.doesNotThrow(() => releaseFn(null), `${name} null`);
        assert.doesNotThrow(() => releaseFn(undefined), `${name} undefined`);
        assert.doesNotThrow(() => releaseFn({}), `${name} missing body`);
        assert.doesNotThrow(() => releaseFn({ body: null }), `${name} null body`);
        assert.doesNotThrow(() => releaseFn({ body: {} }), `${name} missing cancel`);

        let syncThrowCalled = 0;
        assert.doesNotThrow(() => {
          releaseFn({
            body: {
              cancel() {
                syncThrowCalled += 1;
                throw new Error('sync cancel failure');
              },
            },
          });
        }, `${name} sync throw`);
        assert.equal(syncThrowCalled, 1, `${name} sync throw should invoke cancel once`);

        let rejectCalled = 0;
        assert.doesNotThrow(() => {
          releaseFn({
            body: {
              cancel() {
                rejectCalled += 1;
                return Promise.reject(new Error('async cancel rejection'));
              },
            },
          });
        }, `${name} rejected promise`);
        assert.equal(rejectCalled, 1, `${name} reject should invoke cancel once`);

        let happyCalled = 0;
        assert.doesNotThrow(() => {
          releaseFn({
            body: {
              cancel() {
                happyCalled += 1;
                return Promise.resolve();
              },
            },
          });
        }, `${name} happy path`);
        assert.equal(happyCalled, 1, `${name} happy path should invoke cancel once`);
      }

      await new Promise(resolve => setTimeout(resolve, 20));
      assert.equal(unhandled.length, 0, 'releaseResponseBody must not emit unhandled rejections');
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  });
});
