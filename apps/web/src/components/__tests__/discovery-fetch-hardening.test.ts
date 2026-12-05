import assert from 'node:assert/strict';
import fs from 'node:fs';
import Module from 'node:module';
import path from 'node:path';
import { afterEach, describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';

const testDir = path.dirname(fileURLToPath(import.meta.url));
const componentsDir = path.resolve(testDir, '..');

const compareWorkspacePath = path.join(
  componentsDir,
  'compare/CompareWorkspace.tsx'
);
const chainBranchesPath = path.join(
  componentsDir,
  'item/ChainBranchesSection.tsx'
);
const merchantDirectoryPath = path.join(
  componentsDir,
  'merchants/MerchantDirectoryExplorer.tsx'
);
const comboOptimizerPath = path.join(
  componentsDir,
  'watchlist/WatchlistComboOptimizer.tsx'
);

function stubCssExtension(): void {
  const extMap = (
    Module as unknown as {
      _extensions?: Record<string, (mod: { exports: unknown }) => void>;
    }
  )._extensions;
  if (extMap && !extMap['.css']) {
    extMap['.css'] = (mod) => {
      mod.exports = {};
    };
  }
}

function skipQuoted(src: string, start: number, quote: string): number {
  let i = start + 1;
  while (i < src.length) {
    const ch = src[i];
    if (ch === '\\') {
      i += 2;
      continue;
    }
    if (ch === quote) {
      return i + 1;
    }
    i += 1;
  }
  return src.length;
}

/** Extracts full `fetch(...)` call substrings using balanced parentheses. */
function extractFetchCalls(source: string, callee = 'fetch'): string[] {
  const calls: string[] = [];
  const marker = `${callee}(`;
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
    if (
      source.startsWith(marker, i) &&
      (i === 0 || !/[A-Za-z0-9_$.]/.test(source[i - 1] ?? ''))
    ) {
      const openIdx = i + callee.length;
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

function makeMockResponse({
  ok,
  status,
  jsonData,
  cancelMode = 'resolve',
  hasBody = true,
}: {
  ok: boolean;
  status: number;
  jsonData?: unknown;
  cancelMode?: 'resolve' | 'reject' | 'throw';
  hasBody?: boolean;
}) {
  let cancelCalls = 0;
  let jsonCalls = 0;
  const response = {
    ok,
    status,
    body: hasBody
      ? {
          cancel() {
            cancelCalls += 1;
            if (cancelMode === 'throw') {
              throw new Error('sync stream cancel error');
            }
            if (cancelMode === 'reject') {
              return Promise.reject(new Error('stream already closed'));
            }
            return Promise.resolve();
          },
        }
      : null,
    async json() {
      jsonCalls += 1;
      return jsonData;
    },
  } as unknown as Response;

  return {
    response,
    get cancelCalls() {
      return cancelCalls;
    },
    get jsonCalls() {
      return jsonCalls;
    },
  };
}

describe('discovery fetch hardening source guards', () => {
  test('every fetch() across all 4 discovery components passes redirect: error', () => {
    const expectations: ReadonlyArray<readonly [string, number]> = [
      [compareWorkspacePath, 2],
      [chainBranchesPath, 1],
      [merchantDirectoryPath, 1],
      [comboOptimizerPath, 1],
    ];

    for (const [filePath, expectedCount] of expectations) {
      const source = fs.readFileSync(filePath, 'utf8');
      const calls = extractFetchCalls(source);
      assert.equal(
        calls.length,
        expectedCount,
        `${path.basename(filePath)} expected ${expectedCount} fetch() call(s), found ${calls.length}`
      );
      for (const call of calls) {
        assert.match(
          call,
          /\bredirect\s*:\s*['"]error['"]/,
          `${path.basename(filePath)} fetch() must pass redirect: 'error': ${call}`
        );
      }
    }

    const compareSource = fs.readFileSync(compareWorkspacePath, 'utf8');
    const lookupCalls = extractFetchCalls(compareSource, 'fetchProduct');
    assert.equal(lookupCalls.length, 1);
    assert.match(lookupCalls[0]!, /\bredirect\s*:\s*['"]error['"]/);
  });

  test('each discovery component exports cancelUnreadResponseBody and uses AbortController cleanup', () => {
    for (const filePath of [
      compareWorkspacePath,
      chainBranchesPath,
      merchantDirectoryPath,
      comboOptimizerPath,
    ]) {
      const source = fs.readFileSync(filePath, 'utf8');
      assert.match(
        source,
        /import\s*\{\s*cancelUnreadResponseBody\s*\}\s*from\s*['"]@\/lib\/fetch-response['"]/
      );
      assert.match(source, /export\s*\{\s*cancelUnreadResponseBody\s*\}/);
      assert.match(source, /cancelUnreadResponseBody\(/);
      assert.match(source, /new AbortController\(\)/);
      assert.match(source, /\.abort\(\)/);
    }
  });
});

describe('discovery fetch hardening runtime behavior', () => {
  const originalFetch = globalThis.fetch;

  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  test('cancelUnreadResponseBody safely cancels streams and ignores reject, sync throw, or missing body', async () => {
    stubCssExtension();
    const [compareMod, chainMod, merchantMod, comboMod] = await Promise.all([
      import('../compare/CompareWorkspace'),
      import('../item/ChainBranchesSection'),
      import('../merchants/MerchantDirectoryExplorer'),
      import('../watchlist/WatchlistComboOptimizer'),
    ]);

    for (const cancelFn of [
      compareMod.cancelUnreadResponseBody,
      chainMod.cancelUnreadResponseBody,
      merchantMod.cancelUnreadResponseBody,
      comboMod.cancelUnreadResponseBody,
    ]) {
      const okMock = makeMockResponse({ ok: false, status: 500 });
      cancelFn(okMock.response);
      assert.equal(okMock.cancelCalls, 1);

      const rejectMock = makeMockResponse({
        ok: false,
        status: 502,
        cancelMode: 'reject',
      });
      assert.doesNotThrow(() => cancelFn(rejectMock.response));
      assert.equal(rejectMock.cancelCalls, 1);

      const throwMock = makeMockResponse({
        ok: false,
        status: 503,
        cancelMode: 'throw',
      });
      assert.doesNotThrow(() => cancelFn(throwMock.response));
      assert.equal(throwMock.cancelCalls, 1);

      const noBodyMock = makeMockResponse({
        ok: false,
        status: 404,
        hasBody: false,
      });
      assert.doesNotThrow(() => cancelFn(noBodyMock.response));
      assert.doesNotThrow(() => cancelFn(null));
      assert.doesNotThrow(() => cancelFn(undefined));
    }

    await new Promise((resolve) => setTimeout(resolve, 0));
  });

  test('CompareWorkspace startCompareItemLookup passes redirect: error and cancels unread bodies on non-OK and abort', async () => {
    stubCssExtension();
    const { startCompareItemLookup } =
      await import('../compare/CompareWorkspace');

    const pending = new Map<string, AbortController>();
    const settled: Array<{ slug: string; itemSlug: string | null }> = [];
    const nonOkMock = makeMockResponse({ ok: false, status: 500 });
    let capturedInit: RequestInit | undefined;

    startCompareItemLookup(
      'bad-slug',
      pending,
      (slug, itemSlug) => settled.push({ slug, itemSlug }),
      (async (_input: string | URL | Request, init?: RequestInit) => {
        capturedInit = init;
        return nonOkMock.response;
      }) as typeof fetch
    );

    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.equal(capturedInit?.redirect, 'error');
    assert.ok(capturedInit?.signal instanceof AbortSignal);
    assert.equal(nonOkMock.cancelCalls, 1);
    assert.equal(nonOkMock.jsonCalls, 0);
    assert.deepEqual(settled, [{ slug: 'bad-slug', itemSlug: null }]);
    assert.equal(pending.size, 0);

    const abortedMock = makeMockResponse({
      ok: true,
      status: 200,
      jsonData: { ok: true, data: { item: { slug: 'should-not-read' } } },
    });
    const abortedSettled: Array<{ slug: string; itemSlug: string | null }> = [];
    let resolveAborted!: (res: Response) => void;
    startCompareItemLookup(
      'aborted-slug',
      pending,
      (slug, itemSlug) => abortedSettled.push({ slug, itemSlug }),
      (() =>
        new Promise<Response>((resolve) => {
          resolveAborted = resolve;
        })) as typeof fetch
    );
    pending.get('aborted-slug')!.abort();
    resolveAborted(abortedMock.response);
    await new Promise<void>((resolve) => setImmediate(resolve));

    assert.equal(abortedMock.cancelCalls, 1);
    assert.equal(abortedMock.jsonCalls, 0);
    assert.deepEqual(abortedSettled, []);
    assert.equal(pending.size, 0);
  });

  test('ChainBranchesSection fetchChainBranchesPayload enforces redirect: error and cancels unread bodies on non-OK and abort', async () => {
    stubCssExtension();
    const { fetchChainBranchesPayload } =
      await import('../item/ChainBranchesSection');

    let capturedInit: RequestInit | undefined;
    const nonOkMock = makeMockResponse({ ok: false, status: 503 });
    globalThis.fetch = (async (
      _url: string | URL | Request,
      init?: RequestInit
    ) => {
      capturedInit = init;
      return nonOkMock.response;
    }) as typeof fetch;

    const okController = new AbortController();
    await assert.rejects(
      () =>
        fetchChainBranchesPayload(
          '/api/v1/rate/chains/highlands/branches',
          okController.signal
        ),
      /HTTP 503/
    );
    assert.equal(capturedInit?.redirect, 'error');
    assert.equal(nonOkMock.cancelCalls, 1);
    assert.equal(nonOkMock.jsonCalls, 0);

    const abortedController = new AbortController();
    const abortedMock = makeMockResponse({
      ok: true,
      status: 200,
      jsonData: { ok: true, data: { branches: [] } },
    });
    globalThis.fetch = (async () => {
      abortedController.abort();
      return abortedMock.response;
    }) as typeof fetch;

    const abortedResult = await fetchChainBranchesPayload(
      '/api/v1/rate/chains/highlands/branches',
      abortedController.signal
    );
    assert.equal(abortedResult, null);
    assert.equal(abortedMock.cancelCalls, 1);
    assert.equal(abortedMock.jsonCalls, 0);
  });

  test('MerchantDirectoryExplorer fetchDirectoryPage enforces redirect: error and cancels unread bodies on non-OK and abort', async () => {
    stubCssExtension();
    const { fetchDirectoryPage } =
      await import('../merchants/MerchantDirectoryExplorer');

    const filters = {
      query: '',
      platform: 'all',
      officialOnly: false,
      riskTier: 'all' as const,
      seedingTier: 'all' as const,
      sortBy: 'trust_desc' as const,
    };

    let capturedInit: RequestInit | undefined;
    const nonOkMock = makeMockResponse({ ok: false, status: 429 });
    globalThis.fetch = (async (
      _url: string | URL | Request,
      init?: RequestInit
    ) => {
      capturedInit = init;
      return nonOkMock.response;
    }) as typeof fetch;

    const controller = new AbortController();
    await assert.rejects(
      () => fetchDirectoryPage(filters, 0, 24, controller.signal),
      /merchant directory HTTP 429/
    );
    assert.equal(capturedInit?.redirect, 'error');
    assert.equal(nonOkMock.cancelCalls, 1);
    assert.equal(nonOkMock.jsonCalls, 0);

    const abortedController = new AbortController();
    const abortedMock = makeMockResponse({
      ok: true,
      status: 200,
      jsonData: { data: { items: [], matched: 0 } },
    });
    globalThis.fetch = (async () => {
      abortedController.abort();
      return abortedMock.response;
    }) as typeof fetch;

    await assert.rejects(
      () => fetchDirectoryPage(filters, 0, 24, abortedController.signal),
      (err: unknown) => err instanceof DOMException && err.name === 'AbortError'
    );
    assert.equal(abortedMock.cancelCalls, 1);
    assert.equal(abortedMock.jsonCalls, 0);
  });

  test('WatchlistComboOptimizer fetchComboCartPlan enforces redirect: error and cancels unread bodies on non-OK and abort', async () => {
    stubCssExtension();
    const { fetchComboCartPlan } =
      await import('../watchlist/WatchlistComboOptimizer');

    let capturedInit: RequestInit | undefined;
    const rateLimitedMock = makeMockResponse({ ok: false, status: 429 });
    globalThis.fetch = (async (
      _url: string | URL | Request,
      init?: RequestInit
    ) => {
      capturedInit = init;
      return rateLimitedMock.response;
    }) as typeof fetch;

    const controller = new AbortController();
    const rateLimitedOutcome = await fetchComboCartPlan(
      '/api/v1/rate/combo-cart?items=a,b',
      controller.signal
    );
    assert.equal(capturedInit?.redirect, 'error');
    assert.deepEqual(rateLimitedOutcome, {
      kind: 'http_error',
      errorKey: 'comboRateLimitError',
    });
    assert.equal(rateLimitedMock.cancelCalls, 1);
    assert.equal(rateLimitedMock.jsonCalls, 0);

    const badRequestMock = makeMockResponse({ ok: false, status: 400 });
    globalThis.fetch = (async () => badRequestMock.response) as typeof fetch;
    const badRequestOutcome = await fetchComboCartPlan(
      '/api/v1/rate/combo-cart?items=a,b',
      controller.signal
    );
    assert.deepEqual(badRequestOutcome, {
      kind: 'http_error',
      errorKey: 'comboInvalidRequestError',
    });
    assert.equal(badRequestMock.cancelCalls, 1);
    assert.equal(badRequestMock.jsonCalls, 0);

    const abortedController = new AbortController();
    const abortedMock = makeMockResponse({
      ok: true,
      status: 200,
      jsonData: { ok: true, data: {} },
    });
    globalThis.fetch = (async () => {
      abortedController.abort();
      return abortedMock.response;
    }) as typeof fetch;
    const abortedOutcome = await fetchComboCartPlan(
      '/api/v1/rate/combo-cart?items=a,b',
      abortedController.signal
    );
    assert.deepEqual(abortedOutcome, { kind: 'aborted' });
    assert.equal(abortedMock.cancelCalls, 1);
    assert.equal(abortedMock.jsonCalls, 0);
  });
});
