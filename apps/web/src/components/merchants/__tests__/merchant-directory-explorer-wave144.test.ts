import assert from 'node:assert/strict';
import fs from 'node:fs';
import Module from 'node:module';
import path from 'node:path';
import { afterEach, describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';

import type { MerchantDirectoryFilters } from '@/lib/merchant-directory';
import {
  MAX_DIRECTORY_RESPONSE_BYTES,
  abortMerchantDirectoryShowMore,
  createMerchantDirectoryLifecycleRefs,
  fetchDirectoryPage,
  parseMerchantDirectoryPageEnvelope,
  prepareMerchantDirectoryFilterFetch,
  runMerchantDirectoryFilterFetch,
  runMerchantDirectoryShowMore,
  shouldRetryFilterFetchOnReset,
  teardownMerchantDirectoryLifecycle,
  type MerchantDirectoryExplorerItem,
  type MerchantDirectoryExplorerPage,
  type MerchantDirectoryLoadError,
  type MerchantDirectoryPageState,
} from '../MerchantDirectoryExplorer';

const here = path.dirname(fileURLToPath(import.meta.url));
const explorerPath = path.resolve(here, '../MerchantDirectoryExplorer.tsx');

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

stubCssExtension();

const DEFAULT_FILTERS: MerchantDirectoryFilters = {
  query: '',
  platform: 'all',
  officialOnly: false,
  riskTier: 'all',
  seedingTier: 'all',
  sortBy: 'trust_desc',
};

function makeMerchant(
  id: string,
  name = `Store ${id}`
): MerchantDirectoryExplorerItem {
  return {
    id,
    platform: 'shopee',
    platform_shop_id: `shop-${id}`,
    name,
    slug: `slug-${id}`,
    url: `https://shopee.vn/${id}`,
    logo_url: null,
    is_official: true,
    rating_star: 4.8,
    follower_count: 1000,
    location: 'Ho Chi Minh',
    dosafe_risk_score: 5,
    dosafe_risk_known: true,
    review_risk_score: 8,
    risk_score: 8,
    trust_score: 92,
    product_count: 15,
    min_price: 100_000,
    max_price: 500_000,
    review_risk_breakdown: {
      total_reviews: 20,
      authentic_count: 19,
      coin_spam_count: 1,
      seeding_fake_count: 0,
      sabotage_or_bombing_count: 0,
      suspicious_ratio_pct: 5,
    },
    updated_at: '2026-12-01T00:00:00Z',
  };
}

function makeDeferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function makeStreamResponse(options: {
  status?: number;
  ok?: boolean;
  type?: string;
  redirected?: boolean;
  headers?: Record<string, string>;
  chunks?: Uint8Array[];
  readError?: Error;
}) {
  let bodyCancelCalls = 0;
  let readerCancelCalls = 0;
  let releaseLockCalls = 0;
  let readIndex = 0;
  const chunks = options.chunks ?? [];
  const headerMap = new Map<string, string>();
  for (const [k, v] of Object.entries(options.headers ?? {})) {
    headerMap.set(k.toLowerCase(), v);
  }

  const reader = {
    async read() {
      if (options.readError && readIndex > 0) {
        throw options.readError;
      }
      if (readIndex >= chunks.length) {
        return { done: true, value: undefined };
      }
      const value = chunks[readIndex]!;
      readIndex += 1;
      return { done: false, value };
    },
    cancel() {
      readerCancelCalls += 1;
      return Promise.resolve();
    },
    releaseLock() {
      releaseLockCalls += 1;
    },
  };

  const response = {
    ok: options.ok ?? true,
    status: options.status ?? 200,
    type: options.type,
    redirected: options.redirected,
    headers: {
      get(name: string) {
        return headerMap.get(name.toLowerCase()) ?? null;
      },
    },
    body: {
      getReader() {
        return reader;
      },
      cancel() {
        bodyCancelCalls += 1;
        return Promise.resolve();
      },
    },
  } as unknown as Response;

  return {
    response,
    get bodyCancelCalls() {
      return bodyCancelCalls;
    },
    get readerCancelCalls() {
      return readerCancelCalls;
    },
    get releaseLockCalls() {
      return releaseLockCalls;
    },
    get readsCompleted() {
      return readIndex;
    },
  };
}

function makeTextResponse(options: {
  status?: number;
  ok?: boolean;
  type?: string;
  redirected?: boolean;
  headers?: Record<string, string> | { get: (name: string) => unknown };
  textValue?: string;
}) {
  let bodyCancelCalls = 0;
  let textCalls = 0;
  const headers =
    options.headers &&
    'get' in options.headers &&
    typeof options.headers.get === 'function'
      ? options.headers
      : {
          get(name: string) {
            const entries = Object.entries(
              (options.headers as Record<string, string> | undefined) ?? {}
            );
            const found = entries.find(
              ([k]) => k.toLowerCase() === name.toLowerCase()
            );
            return found ? found[1] : null;
          },
        };

  const response = {
    ok: options.ok ?? true,
    status: options.status ?? 200,
    type: options.type,
    redirected: options.redirected,
    headers,
    body: {
      cancel() {
        bodyCancelCalls += 1;
        return Promise.resolve();
      },
    },
    async text() {
      textCalls += 1;
      return options.textValue ?? '';
    },
  } as unknown as Response;

  return {
    response,
    get bodyCancelCalls() {
      return bodyCancelCalls;
    },
    get textCalls() {
      return textCalls;
    },
  };
}

describe('MerchantDirectoryExplorer Wave 144 fetch hardening (#5324)', () => {
  const originalFetch = globalThis.fetch;

  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  test('rejects HTTP 204 and 205 empty-body responses and cancels unread body', async () => {
    for (const status of [204, 205] as const) {
      const mock = makeTextResponse({
        ok: true,
        status,
        headers: { 'content-type': 'application/json' },
        textValue: '',
      });
      globalThis.fetch = (async () => mock.response) as typeof fetch;

      await assert.rejects(
        () => fetchDirectoryPage(DEFAULT_FILTERS, 0, 24),
        new RegExp(`merchant directory HTTP ${status} empty body`)
      );
      assert.equal(mock.bodyCancelCalls, 1);
      assert.equal(mock.textCalls, 0);
    }
  });

  test('rejects opaque, opaqueredirect, error, and redirected responses', async () => {
    for (const type of ['opaque', 'opaqueredirect', 'error'] as const) {
      const mock = makeTextResponse({
        ok: false,
        status: 0,
        type,
        textValue: '{"ok":true,"data":{"items":[]}}',
      });
      globalThis.fetch = (async () => mock.response) as typeof fetch;

      await assert.rejects(
        () => fetchDirectoryPage(DEFAULT_FILTERS, 0, 24),
        new RegExp(`merchant directory unsupported response type ${type}`)
      );
      assert.equal(mock.bodyCancelCalls, 1);
      assert.equal(mock.textCalls, 0);
    }

    const redirectedMock = makeTextResponse({
      ok: true,
      status: 200,
      type: 'basic',
      redirected: true,
      headers: { 'content-type': 'application/json' },
      textValue: '{"ok":true,"data":{"items":[]}}',
    });
    globalThis.fetch = (async () => redirectedMock.response) as typeof fetch;

    await assert.rejects(
      () => fetchDirectoryPage(DEFAULT_FILTERS, 0, 24),
      /merchant directory redirected response/
    );
    assert.equal(redirectedMock.bodyCancelCalls, 1);
    assert.equal(redirectedMock.textCalls, 0);
  });

  test('rejects explicit non-JSON content-type headers and accepts valid JSON media types', async () => {
    const rejectedHeaders = [
      'text/html; charset=utf-8',
      'text/plain',
      'application/octet-stream',
      'text/html, application/json',
      'application/json\r\nX-Injected: 1',
      'application/json\uD800',
    ];
    for (const ct of rejectedHeaders) {
      const mock = makeTextResponse({
        ok: true,
        status: 200,
        headers: { 'content-type': ct },
        textValue: '{"ok":true,"data":{"items":[]}}',
      });
      globalThis.fetch = (async () => mock.response) as typeof fetch;

      await assert.rejects(
        () => fetchDirectoryPage(DEFAULT_FILTERS, 0, 24),
        /merchant directory non-JSON response/
      );
      assert.equal(mock.bodyCancelCalls, 1);
      assert.equal(mock.textCalls, 0);
    }

    // Throwing headers.get fails closed.
    const throwingHeadersMock = makeTextResponse({
      ok: true,
      status: 200,
      headers: {
        get() {
          throw new Error('headers exploded');
        },
      },
      textValue: '{"ok":true,"data":{"items":[]}}',
    });
    globalThis.fetch = (async () =>
      throwingHeadersMock.response) as typeof fetch;
    await assert.rejects(
      () => fetchDirectoryPage(DEFAULT_FILTERS, 0, 24),
      /merchant directory non-JSON response/
    );
    assert.equal(throwingHeadersMock.bodyCancelCalls, 1);

    // Valid JSON content-types succeed.
    for (const validCt of [
      'application/json',
      'application/json; charset=utf-8',
      'application/problem+json',
    ]) {
      const payload = JSON.stringify({
        ok: true,
        data: { items: [makeMerchant('m-ct')], matched: 1, offset: 0 },
      });
      const mock = makeTextResponse({
        ok: true,
        status: 200,
        headers: { 'content-type': validCt },
        textValue: payload,
      });
      globalThis.fetch = (async () => mock.response) as typeof fetch;

      const page = await fetchDirectoryPage(DEFAULT_FILTERS, 0, 24);
      assert.equal(page.items.length, 1);
      assert.equal(page.items[0]!.id, 'm-ct');
    }
  });

  test('enforces Content-Length pre-check and chunked ReadableStream byte cap with reader cleanup', async () => {
    // 1. Oversize Content-Length rejected before reading body.
    for (const badLen of [
      String(MAX_DIRECTORY_RESPONSE_BYTES + 1),
      '-10',
      '0x100',
      '10, 99999999',
      'NaN',
    ]) {
      const mock = makeStreamResponse({
        headers: {
          'content-type': 'application/json',
          'content-length': badLen,
        },
        chunks: [new TextEncoder().encode('{"ok":true,"data":{"items":[]}}')],
      });
      globalThis.fetch = (async () => mock.response) as typeof fetch;

      await assert.rejects(
        () => fetchDirectoryPage(DEFAULT_FILTERS, 0, 24),
        /merchant directory response too large/
      );
      assert.equal(mock.bodyCancelCalls, 1);
      assert.equal(mock.readsCompleted, 0);
    }

    // 2. Chunked stream exceeding MAX_DIRECTORY_RESPONSE_BYTES without Content-Length.
    const halfPlusOne = Math.floor(MAX_DIRECTORY_RESPONSE_BYTES / 2) + 1;
    const chunkA = new Uint8Array(halfPlusOne).fill(97);
    const chunkB = new Uint8Array(halfPlusOne).fill(98);
    const chunkC = new Uint8Array(64).fill(99);
    const oversizeStream = makeStreamResponse({
      headers: { 'content-type': 'application/json' },
      chunks: [chunkA, chunkB, chunkC],
    });
    globalThis.fetch = (async () => oversizeStream.response) as typeof fetch;

    await assert.rejects(
      () => fetchDirectoryPage(DEFAULT_FILTERS, 0, 24),
      /merchant directory response too large/
    );
    assert.equal(oversizeStream.readsCompleted, 2);
    assert.equal(oversizeStream.readerCancelCalls, 1);
    assert.equal(oversizeStream.releaseLockCalls, 1);
    assert.equal(oversizeStream.bodyCancelCalls, 1);

    // 3. Valid multi-chunk UTF-8 stream within cap succeeds and releases lock.
    const validBytes = new TextEncoder().encode(
      JSON.stringify({
        ok: true,
        data: {
          items: [makeMerchant('m-stream', 'Cửa hàng chính hãng 🔥')],
          matched: 1,
          offset: 0,
        },
      })
    );
    const splitPoint = Math.floor(validBytes.byteLength / 2);
    const validStream = makeStreamResponse({
      headers: { 'content-type': 'application/json; charset=utf-8' },
      chunks: [
        validBytes.subarray(0, splitPoint),
        validBytes.subarray(splitPoint),
      ],
    });
    globalThis.fetch = (async () => validStream.response) as typeof fetch;

    const page = await fetchDirectoryPage(DEFAULT_FILTERS, 0, 24);
    assert.equal(page.items.length, 1);
    assert.equal(page.items[0]!.id, 'm-stream');
    assert.equal(page.items[0]!.name, 'Cửa hàng chính hãng 🔥');
    assert.equal(validStream.releaseLockCalls, 1);

    // 4. Oversize text() fallback (multibyte UTF-8 where UTF-16 length <= cap but UTF-8 bytes > cap).
    const threeByteChar = 'ệ';
    const repeatCount = Math.floor(MAX_DIRECTORY_RESPONSE_BYTES / 3) + 10;
    const multiByteOversize = threeByteChar.repeat(repeatCount);
    assert.ok(multiByteOversize.length < MAX_DIRECTORY_RESPONSE_BYTES);
    const textOversizeMock = makeTextResponse({
      headers: { 'content-type': 'application/json' },
      textValue: multiByteOversize,
    });
    globalThis.fetch = (async () => textOversizeMock.response) as typeof fetch;

    await assert.rejects(
      () => fetchDirectoryPage(DEFAULT_FILTERS, 0, 24),
      /merchant directory response too large/
    );
    assert.equal(textOversizeMock.bodyCancelCalls, 1);
  });

  test('validates strict { ok: true, data: { items: [...] } } envelope before sanitizing', async () => {
    const invalidBodies: unknown[] = [
      null,
      'string',
      42,
      [],
      { ok: false, data: { items: [] } },
      { ok: false, error: 'rate limited' },
      { data: { items: [] } },
      { ok: 'true', data: { items: [] } },
      { ok: 1, data: { items: [] } },
      { ok: true, data: null },
      { ok: true, data: [] },
      { ok: true, data: {} },
      { ok: true, data: { items: null } },
      { ok: true, data: { items: 'not-an-array' } },
      Object.create({ ok: true, data: { items: [] } }),
      JSON.parse('{"__proto__":{},"ok":true,"data":{"items":[]}}'),
      JSON.parse('{"ok":true,"data":{"__proto__":{},"items":[]}}'),
    ];

    for (const body of invalidBodies) {
      assert.equal(parseMerchantDirectoryPageEnvelope(body), null);
    }

    // Revoked proxy fails closed.
    const { proxy: revoked, revoke } = Proxy.revocable(
      { ok: true, data: { items: [] } },
      {}
    );
    revoke();
    assert.equal(parseMerchantDirectoryPageEnvelope(revoked), null);

    // HTTP 200 with { ok: false } throws in fetchDirectoryPage instead of wiping to empty.
    const okFalseMock = makeTextResponse({
      ok: true,
      status: 200,
      headers: { 'content-type': 'application/json' },
      textValue: JSON.stringify({ ok: false, data: { items: [] } }),
    });
    globalThis.fetch = (async () => okFalseMock.response) as typeof fetch;

    await assert.rejects(
      () => fetchDirectoryPage(DEFAULT_FILTERS, 0, 24),
      /merchant directory invalid envelope/
    );

    // HTTP 200 with malformed data throws.
    const malformedDataMock = makeTextResponse({
      ok: true,
      status: 200,
      headers: { 'content-type': 'application/json' },
      textValue: JSON.stringify({ ok: true, data: {} }),
    });
    globalThis.fetch = (async () => malformedDataMock.response) as typeof fetch;

    await assert.rejects(
      () => fetchDirectoryPage(DEFAULT_FILTERS, 0, 24),
      /merchant directory invalid envelope/
    );
  });

  test('aborts pre-aborted and in-flight fetches cleanly with DOMException AbortError and cancels late response', async () => {
    const preAborted = new AbortController();
    preAborted.abort();
    let fetchCalled = false;
    globalThis.fetch = (async () => {
      fetchCalled = true;
      return makeTextResponse({}).response;
    }) as typeof fetch;

    await assert.rejects(
      () => fetchDirectoryPage(DEFAULT_FILTERS, 0, 24, preAborted.signal),
      (err: unknown) => err instanceof DOMException && err.name === 'AbortError'
    );
    assert.equal(fetchCalled, false);

    // Hung fetch aborted mid-flight cancels late-settling response body.
    const midController = new AbortController();
    const lateMock = makeTextResponse({
      ok: true,
      status: 200,
      headers: { 'content-type': 'application/json' },
      textValue: '{"ok":true,"data":{"items":[]}}',
    });
    const deferredResp = makeDeferred<Response>();
    globalThis.fetch = (() => deferredResp.promise) as typeof fetch;

    const pending = fetchDirectoryPage(
      DEFAULT_FILTERS,
      0,
      24,
      midController.signal
    );
    midController.abort();
    await assert.rejects(
      () => pending,
      (err: unknown) => err instanceof DOMException && err.name === 'AbortError'
    );
    deferredResp.resolve(lateMock.response);
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.equal(lateMock.bodyCancelCalls, 1);
    assert.equal(lateMock.textCalls, 0);
  });
});

describe('MerchantDirectoryExplorer Wave 144 lifecycle and race guards (#5324)', () => {
  test('enforces synchronous double-click lock on runMerchantDirectoryShowMore', async () => {
    const refs = createMerchantDirectoryLifecycleRefs();
    const filterKey = JSON.stringify(DEFAULT_FILTERS);
    let pageState: MerchantDirectoryPageState = {
      key: filterKey,
      items: [makeMerchant('m-1')],
      matched: 3,
    };
    const loadingHistory: boolean[] = [];
    const errorHistory: Array<MerchantDirectoryLoadError | null> = [];
    const deferred = makeDeferred<MerchantDirectoryExplorerPage>();
    let fetchCalls = 0;

    const fetchPage = async () => {
      fetchCalls += 1;
      return deferred.promise;
    };

    const first = runMerchantDirectoryShowMore({
      refs,
      filters: DEFAULT_FILTERS,
      filterKey,
      offset: 1,
      setPageState: (updater) => {
        pageState = updater(pageState);
      },
      setLoadingMore: (v) => loadingHistory.push(v),
      setLoadError: (e) => errorHistory.push(e),
      fetchPage,
    });

    // Synchronous second click before first resolves must be ignored.
    const second = runMerchantDirectoryShowMore({
      refs,
      filters: DEFAULT_FILTERS,
      filterKey,
      offset: 1,
      setPageState: (updater) => {
        pageState = updater(pageState);
      },
      setLoadingMore: (v) => loadingHistory.push(v),
      setLoadError: (e) => errorHistory.push(e),
      fetchPage,
    });

    assert.equal(await second, false);
    assert.equal(fetchCalls, 1);
    assert.equal(refs.loadingMoreRef.current, true);
    assert.deepEqual(loadingHistory, [true]);

    deferred.resolve({
      items: [makeMerchant('m-1'), makeMerchant('m-2')],
      matched: 3,
      offset: 1,
    });
    assert.equal(await first, true);
    assert.equal(refs.loadingMoreRef.current, false);
    assert.equal(refs.showMoreAbortRef.current, null);
    assert.deepEqual(loadingHistory, [true, false]);
    assert.deepEqual(
      pageState.items.map((m) => m.id),
      ['m-1', 'm-2']
    );
    assert.equal(errorHistory[errorHistory.length - 1], null);
  });

  test('aborts in-flight pagination on filter change and prevents stale pagination from clearing a newer active loadingMore', async () => {
    const refs = createMerchantDirectoryLifecycleRefs();
    const filterAKey = JSON.stringify(DEFAULT_FILTERS);
    const filterB: MerchantDirectoryFilters = {
      ...DEFAULT_FILTERS,
      platform: 'lazada',
    };
    const filterBKey = JSON.stringify(filterB);

    let pageState: MerchantDirectoryPageState = {
      key: filterAKey,
      items: [makeMerchant('a-1')],
      matched: 10,
    };
    let loadingMore = false;
    const loadingHistory: boolean[] = [];
    let loadError: MerchantDirectoryLoadError | null = null;

    const showMoreADeferred = makeDeferred<MerchantDirectoryExplorerPage>();
    let showMoreASignal: AbortSignal | undefined;

    const showMoreA = runMerchantDirectoryShowMore({
      refs,
      filters: DEFAULT_FILTERS,
      filterKey: filterAKey,
      offset: 1,
      setPageState: (updater) => {
        pageState = updater(pageState);
      },
      setLoadingMore: (v) => {
        loadingMore = v;
        loadingHistory.push(v);
      },
      setLoadError: (e) => {
        loadError = e;
      },
      fetchPage: async (_f, _o, _l, signal) => {
        showMoreASignal = signal;
        return showMoreADeferred.promise;
      },
    });

    assert.equal(loadingMore, true);
    assert.equal(refs.loadingMoreRef.current, true);
    assert.equal(showMoreASignal?.aborted, false);

    // Filter changes to B: synchronously aborts showMoreA and resets loadingMore.
    const preparedB = prepareMerchantDirectoryFilterFetch(refs, {
      setLoadingMore: (v) => {
        loadingMore = v;
        loadingHistory.push(v);
      },
      setLoadError: (e) => {
        loadError = e;
      },
    });
    assert.equal(showMoreASignal?.aborted, true);
    assert.equal(loadingMore, false);
    assert.equal(refs.loadingMoreRef.current, false);

    // Filter B completes cleanly.
    const filterBOk = await runMerchantDirectoryFilterFetch({
      refs,
      generation: preparedB.generation,
      controller: preparedB.controller,
      filters: filterB,
      filterKey: filterBKey,
      setPageState: (next) => {
        pageState = next;
      },
      setLoadingMore: (v) => {
        loadingMore = v;
        loadingHistory.push(v);
      },
      setLoadError: (e) => {
        loadError = e;
      },
      fetchPage: async () => ({
        items: [makeMerchant('b-1')],
        matched: 12,
        offset: 0,
      }),
    });
    assert.equal(filterBOk, true);
    assert.equal(pageState.key, filterBKey);

    // Start a NEW pagination request for filter B while stale showMoreA is still unsettled.
    const showMoreBDeferred = makeDeferred<MerchantDirectoryExplorerPage>();
    const showMoreB = runMerchantDirectoryShowMore({
      refs,
      filters: filterB,
      filterKey: filterBKey,
      offset: 1,
      setPageState: (updater) => {
        pageState = updater(pageState);
      },
      setLoadingMore: (v) => {
        loadingMore = v;
        loadingHistory.push(v);
      },
      setLoadError: (e) => {
        loadError = e;
      },
      fetchPage: async () => showMoreBDeferred.promise,
    });
    assert.equal(loadingMore, true);
    assert.equal(refs.loadingMoreRef.current, true);

    // Stale showMoreA now resolves (even ignoring abort) - MUST NOT append or clear showMoreB's loadingMore!
    showMoreADeferred.resolve({
      items: [makeMerchant('a-stale')],
      matched: 10,
      offset: 1,
    });
    assert.equal(await showMoreA, false);
    assert.equal(loadingMore, true);
    assert.equal(refs.loadingMoreRef.current, true);
    assert.equal(loadError, null);
    assert.deepEqual(
      pageState.items.map((m) => m.id),
      ['b-1']
    );

    // Active showMoreB resolves and appends cleanly.
    showMoreBDeferred.resolve({
      items: [makeMerchant('b-2')],
      matched: 12,
      offset: 1,
    });
    assert.equal(await showMoreB, true);
    assert.equal(loadingMore, false);
    assert.equal(refs.loadingMoreRef.current, false);
    assert.deepEqual(
      pageState.items.map((m) => m.id),
      ['b-1', 'b-2']
    );
  });

  test('stale filter fetch cannot overwrite newer filter results or surface stale errors', async () => {
    const refs = createMerchantDirectoryLifecycleRefs();
    const filterA: MerchantDirectoryFilters = {
      ...DEFAULT_FILTERS,
      query: 'alpha',
    };
    const filterB: MerchantDirectoryFilters = {
      ...DEFAULT_FILTERS,
      query: 'beta',
    };
    const keyA = JSON.stringify(filterA);
    const keyB = JSON.stringify(filterB);

    let pageState: MerchantDirectoryPageState = {
      key: JSON.stringify(DEFAULT_FILTERS),
      items: [makeMerchant('initial')],
      matched: 1,
    };
    let loadError: MerchantDirectoryLoadError | null = null;

    const deferredA = makeDeferred<MerchantDirectoryExplorerPage>();
    const preparedA = prepareMerchantDirectoryFilterFetch(refs, {
      setLoadError: (e) => {
        loadError = e;
      },
    });
    const runA = runMerchantDirectoryFilterFetch({
      refs,
      generation: preparedA.generation,
      controller: preparedA.controller,
      filters: filterA,
      filterKey: keyA,
      setPageState: (next) => {
        pageState = next;
      },
      setLoadError: (e) => {
        loadError = e;
      },
      fetchPage: async () => deferredA.promise,
    });

    // Supersede A with B.
    const preparedB = prepareMerchantDirectoryFilterFetch(refs, {
      setLoadError: (e) => {
        loadError = e;
      },
    });
    assert.equal(preparedA.controller.signal.aborted, true);

    const okB = await runMerchantDirectoryFilterFetch({
      refs,
      generation: preparedB.generation,
      controller: preparedB.controller,
      filters: filterB,
      filterKey: keyB,
      setPageState: (next) => {
        pageState = next;
      },
      setLoadError: (e) => {
        loadError = e;
      },
      fetchPage: async () => ({
        items: [makeMerchant('beta-1')],
        matched: 1,
        offset: 0,
      }),
    });
    assert.equal(okB, true);
    assert.deepEqual(
      pageState.items.map((m) => m.id),
      ['beta-1']
    );

    // Late A resolves with stale payload -> ignored.
    deferredA.resolve({
      items: [makeMerchant('alpha-stale')],
      matched: 99,
      offset: 0,
    });
    assert.equal(await runA, false);
    assert.equal(pageState.key, keyB);
    assert.deepEqual(
      pageState.items.map((m) => m.id),
      ['beta-1']
    );
    assert.equal(loadError, null);
  });

  test('teardownMerchantDirectoryLifecycle aborts in-flight requests and blocks post-unmount state writes', async () => {
    const refs = createMerchantDirectoryLifecycleRefs();
    const filterKey = JSON.stringify(DEFAULT_FILTERS);
    let stateWrites = 0;
    let loadingWrites = 0;
    let errorWrites = 0;

    const filterDeferred = makeDeferred<MerchantDirectoryExplorerPage>();
    const showMoreDeferred = makeDeferred<MerchantDirectoryExplorerPage>();

    const preparedFilter = prepareMerchantDirectoryFilterFetch(refs);
    const filterRun = runMerchantDirectoryFilterFetch({
      refs,
      generation: preparedFilter.generation,
      controller: preparedFilter.controller,
      filters: DEFAULT_FILTERS,
      filterKey,
      setPageState: () => {
        stateWrites += 1;
      },
      setLoadError: () => {
        errorWrites += 1;
      },
      fetchPage: async () => filterDeferred.promise,
    });

    let showMoreSignal: AbortSignal | undefined;
    const showMoreRun = runMerchantDirectoryShowMore({
      refs,
      filters: DEFAULT_FILTERS,
      filterKey,
      offset: 1,
      setPageState: (updater) => {
        stateWrites += 1;
        return updater({
          key: filterKey,
          items: [makeMerchant('m-1')],
          matched: 5,
        });
      },
      setLoadingMore: () => {
        loadingWrites += 1;
      },
      setLoadError: () => {
        errorWrites += 1;
      },
      fetchPage: async (_f, _o, _l, signal) => {
        showMoreSignal = signal;
        return showMoreDeferred.promise;
      },
    });

    // Reset counters after initial synchronous setLoadingMore(true) / setLoadError(null).
    const initialLoadingWrites = loadingWrites;
    const initialErrorWrites = errorWrites;

    teardownMerchantDirectoryLifecycle(refs);
    assert.equal(refs.mountedRef.current, false);
    assert.equal(refs.loadingMoreRef.current, false);
    assert.equal(preparedFilter.controller.signal.aborted, true);
    assert.equal(showMoreSignal?.aborted, true);

    filterDeferred.reject(new Error('network blew up after unmount'));
    showMoreDeferred.resolve({
      items: [makeMerchant('late-unmounted')],
      matched: 5,
      offset: 1,
    });

    assert.equal(await filterRun, false);
    assert.equal(await showMoreRun, false);
    assert.equal(stateWrites, 0);
    assert.equal(loadingWrites, initialLoadingWrites);
    assert.equal(errorWrites, initialErrorWrites);
  });

  test('tracks non-abort filter and pagination failures without wiping visible directory and ignores AbortError', async () => {
    const refs = createMerchantDirectoryLifecycleRefs();
    const filterKey = JSON.stringify(DEFAULT_FILTERS);
    let pageState: MerchantDirectoryPageState = {
      key: filterKey,
      items: [makeMerchant('keep-1'), makeMerchant('keep-2')],
      matched: 10,
    };
    let loadError: MerchantDirectoryLoadError | null = null;
    let loadingMore = false;

    // 1. Non-abort filter failure preserves existing pageState and surfaces error.
    const prepared1 = prepareMerchantDirectoryFilterFetch(refs, {
      setLoadError: (e) => {
        loadError = e;
      },
    });
    const failedFilter = await runMerchantDirectoryFilterFetch({
      refs,
      generation: prepared1.generation,
      controller: prepared1.controller,
      filters: DEFAULT_FILTERS,
      filterKey,
      setPageState: (next) => {
        pageState = next;
      },
      setLoadError: (e) => {
        loadError = e;
      },
      fetchPage: async () => {
        throw new Error('merchant directory invalid envelope');
      },
    });
    assert.equal(failedFilter, false);
    assert.deepEqual(loadError, {
      kind: 'filter',
      message: 'merchant directory invalid envelope',
    });
    assert.deepEqual(
      pageState.items.map((m) => m.id),
      ['keep-1', 'keep-2']
    );

    // 2. Non-abort show-more failure preserves pageState, releases lock, and surfaces error.
    const failedShowMore = await runMerchantDirectoryShowMore({
      refs,
      filters: DEFAULT_FILTERS,
      filterKey,
      offset: 2,
      setPageState: (updater) => {
        pageState = updater(pageState);
      },
      setLoadingMore: (v) => {
        loadingMore = v;
      },
      setLoadError: (e) => {
        loadError = e;
      },
      fetchPage: async () => {
        throw new Error('merchant directory HTTP 503');
      },
    });
    assert.equal(failedShowMore, false);
    assert.equal(loadingMore, false);
    assert.equal(refs.loadingMoreRef.current, false);
    assert.deepEqual(loadError, {
      kind: 'show_more',
      message: 'merchant directory HTTP 503',
    });
    assert.deepEqual(
      pageState.items.map((m) => m.id),
      ['keep-1', 'keep-2']
    );

    // 3. Explicit AbortError does not set loadError.
    loadError = null;
    const abortedShowMore = await runMerchantDirectoryShowMore({
      refs,
      filters: DEFAULT_FILTERS,
      filterKey,
      offset: 2,
      setPageState: (updater) => {
        pageState = updater(pageState);
      },
      setLoadingMore: (v) => {
        loadingMore = v;
      },
      setLoadError: (e) => {
        loadError = e;
      },
      fetchPage: async () => {
        throw new DOMException('The operation was aborted.', 'AbortError');
      },
    });
    assert.equal(abortedShowMore, false);
    assert.equal(loadError, null);
    assert.equal(loadingMore, false);

    // 4. abortMerchantDirectoryShowMore is safe when no controller is active.
    assert.doesNotThrow(() =>
      abortMerchantDirectoryShowMore(refs, (v) => {
        loadingMore = v;
      })
    );
    assert.equal(loadingMore, false);
  });

  test('shouldRetryFilterFetchOnReset retries when a filter fetch failed or pageState lags filterKey', () => {
    const defaultKey = JSON.stringify(DEFAULT_FILTERS);
    const staleKey = JSON.stringify({ ...DEFAULT_FILTERS, platform: 'lazada' });

    assert.equal(
      shouldRetryFilterFetchOnReset({
        loadError: { kind: 'filter', message: 'merchant directory HTTP 500' },
        pageStateKey: staleKey,
        filterKey: defaultKey,
      }),
      true
    );
    assert.equal(
      shouldRetryFilterFetchOnReset({
        loadError: { kind: 'filter', message: 'merchant directory HTTP 500' },
        pageStateKey: defaultKey,
        filterKey: defaultKey,
      }),
      true
    );
    assert.equal(
      shouldRetryFilterFetchOnReset({
        loadError: null,
        pageStateKey: staleKey,
        filterKey: defaultKey,
      }),
      true
    );
    assert.equal(
      shouldRetryFilterFetchOnReset({
        loadError: {
          kind: 'show_more',
          message: 'merchant directory HTTP 503',
        },
        pageStateKey: defaultKey,
        filterKey: defaultKey,
      }),
      false
    );
    assert.equal(
      shouldRetryFilterFetchOnReset({
        loadError: null,
        pageStateKey: defaultKey,
        filterKey: defaultKey,
      }),
      false
    );
  });

  test('keeps strict ASCII hyphens in MerchantDirectoryExplorer and Wave 144 test file', () => {
    for (const filePath of [explorerPath, fileURLToPath(import.meta.url)]) {
      const content = fs.readFileSync(filePath, 'utf8');
      assert.equal(
        /[\u2013\u2014]|&[mn]dash;/i.test(content),
        false,
        `${filePath} must not contain em-dashes, en-dashes, or HTML dash entities`
      );
    }
  });
});
