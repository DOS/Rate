import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  MAX_COMMAND_PALETTE_RESPONSE_BYTES,
  buildCommandPaletteSearchUrl,
  cancelCommandPaletteCatalogSearch,
  fetchCommandPaletteProducts,
  parseCommandPaletteProductsPayload,
  readBoundedCommandPaletteJson,
  runCommandPaletteCatalogSearch,
  scheduleCommandPaletteCatalogSearch,
  type CommandPaletteProductEntry,
  type CommandPaletteSearchRefs,
  type CommandPaletteSearchTimerApi,
} from '../GlobalCommandPalette';

const testDir = dirname(fileURLToPath(import.meta.url));
const commandDir = join(testDir, '..');

const SAMPLE_PRODUCT = {
  slug: 'apple-iphone-16-pro-256gb',
  item_slug: 'apple-iphone-16-pro',
  display_name: 'iPhone 16 Pro',
  brand: 'Apple',
  min_price: 25_990_000,
  currency: 'VND',
  rating_score_5: 4.8,
  metadata: { category_slug: 'smartphones' },
};

const SECOND_PRODUCT = {
  slug: 'samsung-galaxy-s25-ultra-256gb',
  item_slug: 'samsung-galaxy-s25-ultra',
  display_name: 'Galaxy S25 Ultra',
  brand: 'Samsung',
  min_price: 29_990_000,
  currency: 'VND',
  rating_score_5: 4.7,
  metadata: { category_slug: 'smartphones' },
};

function createRefs(mounted = true): CommandPaletteSearchRefs {
  return {
    mountedRef: { current: mounted },
    requestSeqRef: { current: 0 },
    abortRef: { current: null },
    timerRef: { current: null },
  };
}

function createFakeTimerApi() {
  let nextId = 1;
  const scheduled = new Map<number, { fn: () => void; delayMs: number }>();
  const cleared: number[] = [];

  const api: CommandPaletteSearchTimerApi = {
    setTimeout(callback, delayMs) {
      const id = nextId++;
      scheduled.set(id, { fn: callback, delayMs });
      return id as unknown as ReturnType<typeof setTimeout>;
    },
    clearTimeout(id) {
      const numId = id as unknown as number;
      cleared.push(numId);
      scheduled.delete(numId);
    },
  };

  return {
    api,
    scheduled,
    cleared,
    flushAll() {
      const entries = [...scheduled.entries()];
      scheduled.clear();
      for (const [, entry] of entries) {
        entry.fn();
      }
    },
  };
}

function createTrackedBodyResponse(options: {
  readonly ok?: boolean;
  readonly status?: number;
  readonly type?: unknown;
  readonly redirected?: unknown;
  readonly headers?: Record<string, string> | null;
  readonly chunks?: readonly Uint8Array[];
  readonly text?: () => Promise<string>;
  readonly json?: () => Promise<unknown>;
  readonly omitBody?: boolean;
}) {
  let cancelCount = 0;
  let readerCancelCount = 0;
  const rawHeaders =
    options.headers === null
      ? null
      : (options.headers ?? { 'content-type': 'application/json' });
  const headerMap =
    rawHeaders === null
      ? null
      : {
          get(name: string) {
            const lower = name.toLowerCase();
            for (const [k, v] of Object.entries(rawHeaders)) {
              if (k.toLowerCase() === lower) return v;
            }
            return null;
          },
        };

  const body = options.omitBody
    ? null
    : {
        cancel() {
          cancelCount += 1;
          return Promise.resolve();
        },
        getReader() {
          const chunks = options.chunks ?? [
            new TextEncoder().encode(
              JSON.stringify({ ok: true, data: [SAMPLE_PRODUCT] })
            ),
          ];
          let idx = 0;
          return {
            async read() {
              if (idx < chunks.length) {
                const value = chunks[idx++];
                return { done: false as const, value };
              }
              return { done: true as const, value: undefined };
            },
            cancel() {
              readerCancelCount += 1;
              return Promise.resolve();
            },
            releaseLock() {},
          };
        },
      };

  const response = {
    ok: options.ok ?? true,
    status: options.status ?? 200,
    type: options.type ?? 'basic',
    redirected: options.redirected ?? false,
    headers: headerMap,
    body,
    text: options.text,
    json: options.json,
  } as unknown as Response;

  return {
    response,
    getCancelCount: () => cancelCount,
    getReaderCancelCount: () => readerCancelCount,
  };
}

function createDeferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe('GlobalCommandPalette Wave 146 fetch & envelope hardening (DOS/Rate#5350)', () => {
  it('accepts omitted ok and ok:true in parseCommandPaletteProductsPayload while rejecting explicit non-true ok and non-array data', () => {
    const omittedOk = parseCommandPaletteProductsPayload(
      { data: [SAMPLE_PRODUCT] },
      'en'
    );
    assert.equal(omittedOk.length, 1);
    assert.equal(omittedOk[0]?.slug, 'apple-iphone-16-pro');

    const explicitTrue = parseCommandPaletteProductsPayload(
      { ok: true, data: [SAMPLE_PRODUCT] },
      'en'
    );
    assert.equal(explicitTrue.length, 1);
    assert.equal(explicitTrue[0]?.name, 'iPhone 16 Pro');

    for (const invalidOk of [false, 'true', 1, 0, null, undefined, {}, []]) {
      assert.deepEqual(
        parseCommandPaletteProductsPayload(
          { ok: invalidOk, data: [SAMPLE_PRODUCT] },
          'en'
        ),
        [],
        `Expected explicit ok=${String(invalidOk)} to be rejected`
      );
    }

    for (const invalidData of [null, undefined, {}, '[]', 42, true]) {
      assert.deepEqual(
        parseCommandPaletteProductsPayload(
          { ok: true, data: invalidData },
          'en'
        ),
        [],
        `Expected non-array data=${String(invalidData)} to be rejected`
      );
    }

    const polluted = JSON.parse(
      `{"__proto__":{"polluted":true},"ok":true,"data":[${JSON.stringify(SAMPLE_PRODUCT)}]}`
    ) as unknown;
    assert.deepEqual(parseCommandPaletteProductsPayload(polluted, 'en'), []);

    const throwingProxy = new Proxy(
      {},
      {
        getOwnPropertyDescriptor() {
          throw new Error('hostile hasOwn');
        },
        get() {
          throw new Error('hostile get');
        },
      }
    );
    assert.deepEqual(
      parseCommandPaletteProductsPayload(throwingProxy, 'en'),
      []
    );
  });

  it('builds sanitized search URLs and succeeds on valid 200 JSON responses with strict ok:true array envelopes', async () => {
    assert.equal(buildCommandPaletteSearchUrl('a', 'en'), null);
    assert.equal(buildCommandPaletteSearchUrl('   ', 'en'), null);
    assert.equal(
      buildCommandPaletteSearchUrl('  iPhone\u0000 16  ', 'vi'),
      '/api/v1/rate/products?category=all&q=iPhone+16&limit=8&locale=vi'
    );

    const calls: Array<{ url: string; init: RequestInit | undefined }> = [];
    const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
      calls.push({ url: String(input), init });
      return new Response(
        JSON.stringify({ ok: true, data: [SAMPLE_PRODUCT] }),
        {
          status: 200,
          headers: { 'content-type': 'application/json; charset=utf-8' },
        }
      );
    }) as typeof fetch;

    const controller = new AbortController();
    const result = await fetchCommandPaletteProducts({
      query: 'iphone 16',
      locale: 'en',
      expertLabel: 'Expert',
      signal: controller.signal,
      fetchImpl,
    });

    assert.equal(result.ok, true);
    if (result.ok) {
      assert.equal(result.items.length, 1);
      assert.equal(result.items[0]?.href, '/smartphones/apple-iphone-16-pro');
      assert.equal(result.items[0]?.starsText, '★ 4.8');
    }
    assert.equal(calls.length, 1);
    assert.equal(
      calls[0]?.url,
      '/api/v1/rate/products?category=all&q=iphone+16&limit=8&locale=en'
    );
    assert.equal(calls[0]?.init?.method, 'GET');
    assert.equal(calls[0]?.init?.redirect, 'error');
    assert.equal(calls[0]?.init?.signal, controller.signal);
  });

  it('rejects 204, 205, non-2xx statuses, ok:false, opaque types, and redirected responses while cancelling unread bodies', async () => {
    const rejectedCases: ReadonlyArray<{
      readonly label: string;
      readonly opts: Parameters<typeof createTrackedBodyResponse>[0];
    }> = [
      { label: 'HTTP 204', opts: { ok: true, status: 204 } },
      { label: 'HTTP 205', opts: { ok: true, status: 205 } },
      { label: 'HTTP 100', opts: { ok: true, status: 100 } },
      { label: 'HTTP 302', opts: { ok: false, status: 302 } },
      { label: 'HTTP 404', opts: { ok: false, status: 404 } },
      { label: 'HTTP 500', opts: { ok: false, status: 500 } },
      { label: 'HTTP 200 with ok:false', opts: { ok: false, status: 200 } },
      { label: 'non-integer status', opts: { ok: true, status: 200.5 } },
      { label: 'NaN status', opts: { ok: true, status: Number.NaN } },
      {
        label: 'opaque response type',
        opts: { ok: true, status: 200, type: 'opaque' },
      },
      {
        label: 'opaqueredirect response type',
        opts: { ok: true, status: 200, type: 'opaqueredirect' },
      },
      {
        label: 'error response type',
        opts: { ok: true, status: 200, type: 'error' },
      },
      {
        label: 'non-string response type',
        opts: { ok: true, status: 200, type: 123 },
      },
      {
        label: 'redirected:true',
        opts: { ok: true, status: 200, redirected: true },
      },
      {
        label: 'non-boolean redirected',
        opts: { ok: true, status: 200, redirected: 'yes' },
      },
    ];

    for (const tc of rejectedCases) {
      const tracked = createTrackedBodyResponse(tc.opts);
      const result = await fetchCommandPaletteProducts({
        query: 'iphone',
        locale: 'en',
        fetchImpl: (async () => tracked.response) as typeof fetch,
      });
      assert.deepEqual(
        result,
        { ok: false, aborted: false },
        `Expected ${tc.label} to be rejected`
      );
      assert.equal(
        tracked.getCancelCount(),
        1,
        `Expected ${tc.label} to cancel unread response body`
      );
    }
  });

  it('rejects explicit non-JSON Content-Type and invalid/oversized Content-Length before reading the body stream', async () => {
    const invalidContentTypes = [
      'text/html; charset=utf-8',
      'text/plain',
      'application/xml',
      'application/octet-stream',
      'application/json, text/html',
      'application/json\r\nX-Evil: 1',
      'application/json\uD800',
      `application/json; p=${'a'.repeat(600)}`,
    ];

    for (const ct of invalidContentTypes) {
      const tracked = createTrackedBodyResponse({
        headers: { 'content-type': ct },
      });
      const result = await fetchCommandPaletteProducts({
        query: 'iphone',
        locale: 'en',
        fetchImpl: (async () => tracked.response) as typeof fetch,
      });
      assert.deepEqual(
        result,
        { ok: false, aborted: false },
        `Expected Content-Type "${ct}" to be rejected`
      );
      assert.equal(
        tracked.getCancelCount(),
        1,
        `Expected Content-Type "${ct}" to cancel unread body`
      );
    }

    // Valid +json suffix and omitted Content-Type are accepted
    for (const headers of [
      { 'content-type': 'application/problem+json; charset=utf-8' },
      null,
    ]) {
      const tracked = createTrackedBodyResponse({ headers });
      const result = await fetchCommandPaletteProducts({
        query: 'iphone',
        locale: 'en',
        fetchImpl: (async () => tracked.response) as typeof fetch,
      });
      assert.equal(result.ok, true);
    }

    const invalidContentLengths = [
      String(MAX_COMMAND_PALETTE_RESPONSE_BYTES + 1),
      '-10',
      '123abc',
      '1e4',
      '9007199254740993',
      '10\n20',
    ];

    for (const cl of invalidContentLengths) {
      let readerCreated = false;
      const tracked = createTrackedBodyResponse({
        headers: {
          'content-type': 'application/json',
          'content-length': cl,
        },
      });
      const origBody = tracked.response.body as unknown as {
        getReader: () => unknown;
        cancel: () => Promise<void>;
      };
      const wrappedResponse = {
        ...tracked.response,
        body: {
          cancel: origBody.cancel,
          getReader() {
            readerCreated = true;
            return origBody.getReader();
          },
        },
      } as unknown as Response;

      const result = await fetchCommandPaletteProducts({
        query: 'iphone',
        locale: 'en',
        fetchImpl: (async () => wrappedResponse) as typeof fetch,
      });
      assert.deepEqual(
        result,
        { ok: false, aborted: false },
        `Expected Content-Length "${cl}" to be rejected`
      );
      assert.equal(readerCreated, false);
      assert.equal(tracked.getCancelCount(), 1);
    }
  });

  it('enforces bounded streaming, text(), and json() byte caps and cancels oversize streams', async () => {
    const encoder = new TextEncoder();
    const validBytes = encoder.encode(
      JSON.stringify({ ok: true, data: [SAMPLE_PRODUCT] })
    );

    // Exact byte boundary passes
    const exactStream = createTrackedBodyResponse({
      chunks: [validBytes.slice(0, 20), validBytes.slice(20)],
    });
    const exactRes = await fetchCommandPaletteProducts({
      query: 'iphone',
      locale: 'en',
      maxBytes: validBytes.byteLength,
      fetchImpl: (async () => exactStream.response) as typeof fetch,
    });
    assert.equal(exactRes.ok, true);

    // 1 byte over limit fails and cancels stream reader (even if Content-Length lies small)
    const overStream = createTrackedBodyResponse({
      headers: { 'content-type': 'application/json', 'content-length': '10' },
      chunks: [validBytes.slice(0, 20), validBytes.slice(20)],
    });
    const overRes = await fetchCommandPaletteProducts({
      query: 'iphone',
      locale: 'en',
      maxBytes: validBytes.byteLength - 1,
      fetchImpl: (async () => overStream.response) as typeof fetch,
    });
    assert.deepEqual(overRes, { ok: false, aborted: false });
    assert.equal(overStream.getReaderCancelCount(), 1);

    // Multi-byte UTF-8 text() fallback rejects when UTF-8 bytes exceed maxBytes
    const vietnameseText = JSON.stringify({
      ok: true,
      data: [{ ...SAMPLE_PRODUCT, display_name: 'Điện thoại thông minh' }],
    });
    const utf8Bytes = encoder.encode(vietnameseText).byteLength;
    assert.ok(utf8Bytes > vietnameseText.length);

    const utf8OverText = createTrackedBodyResponse({
      omitBody: true,
      text: async () => vietnameseText,
    });
    const utf8OverRes = await readBoundedCommandPaletteJson(
      utf8OverText.response,
      vietnameseText.length
    );
    assert.deepEqual(utf8OverRes, { ok: false, aborted: false });

    const utf8ExactText = createTrackedBodyResponse({
      omitBody: true,
      text: async () => vietnameseText,
    });
    const utf8ExactRes = await readBoundedCommandPaletteJson(
      utf8ExactText.response,
      utf8Bytes
    );
    assert.equal(utf8ExactRes.ok, true);

    // Bounded json() fallback rejects oversized and circular objects
    const oversizedJsonFallback = createTrackedBodyResponse({
      omitBody: true,
      json: async () => ({ ok: true, data: [SAMPLE_PRODUCT] }),
    });
    assert.deepEqual(
      await readBoundedCommandPaletteJson(oversizedJsonFallback.response, 16),
      { ok: false, aborted: false }
    );

    const circular: Record<string, unknown> = { ok: true };
    circular.self = circular;
    const circularJsonFallback = createTrackedBodyResponse({
      omitBody: true,
      json: async () => circular,
    });
    assert.deepEqual(
      await readBoundedCommandPaletteJson(circularJsonFallback.response, 1024),
      { ok: false, aborted: false }
    );
  });

  it('enforces strict ok === true and Array.isArray(data) envelope validation in fetchCommandPaletteProducts', async () => {
    const malformedBodies = [
      JSON.stringify({ data: [SAMPLE_PRODUCT] }), // omitted ok must fail strict fetch runner
      JSON.stringify({ ok: false, data: [SAMPLE_PRODUCT] }),
      JSON.stringify({ ok: 'true', data: [SAMPLE_PRODUCT] }),
      JSON.stringify({ ok: 1, data: [SAMPLE_PRODUCT] }),
      JSON.stringify({ ok: true }),
      JSON.stringify({ ok: true, data: null }),
      JSON.stringify({ ok: true, data: {} }),
      JSON.stringify({ ok: true, data: 'not-array' }),
      `{"__proto__":{"polluted":true},"ok":true,"data":[${JSON.stringify(SAMPLE_PRODUCT)}]}`,
      'not-valid-json{',
      '[]',
      'null',
    ];

    for (const rawBody of malformedBodies) {
      const res = await fetchCommandPaletteProducts({
        query: 'iphone',
        locale: 'en',
        fetchImpl: (async () =>
          new Response(rawBody, {
            status: 200,
            headers: { 'content-type': 'application/json' },
          })) as typeof fetch,
      });
      assert.deepEqual(
        res,
        { ok: false, aborted: false },
        `Expected malformed envelope ${rawBody.slice(0, 60)} to fail closed`
      );
    }
  });

  it('guards throwing response getters, throwing fetch, and late-settling aborted responses without throwing', async () => {
    const throwingResponses: readonly unknown[] = [
      null,
      undefined,
      'string-response',
      Object.defineProperty({}, 'ok', {
        get() {
          throw new Error('throwing ok');
        },
      }),
      Object.defineProperty({ ok: true }, 'status', {
        get() {
          throw new Error('throwing status');
        },
      }),
      Object.defineProperty({ ok: true, status: 200 }, 'type', {
        get() {
          throw new Error('throwing type');
        },
      }),
      Object.defineProperty({ ok: true, status: 200 }, 'redirected', {
        get() {
          throw new Error('throwing redirected');
        },
      }),
      Object.defineProperty({ ok: true, status: 200 }, 'headers', {
        get() {
          throw new Error('throwing headers');
        },
      }),
      {
        ok: true,
        status: 200,
        headers: {
          get() {
            throw new Error('throwing headers.get');
          },
        },
      },
      Object.defineProperty(
        { ok: true, status: 200, headers: new Headers() },
        'body',
        {
          get() {
            throw new Error('throwing body');
          },
        }
      ),
      {
        ok: true,
        status: 200,
        headers: new Headers({ 'content-type': 'application/json' }),
        body: {
          cancel() {
            throw new Error('throwing cancel');
          },
          getReader() {
            throw new Error('throwing getReader');
          },
        },
      },
      {
        ok: true,
        status: 200,
        headers: new Headers({ 'content-type': 'application/json' }),
        body: {}, // non-null body missing getReader
      },
    ];

    for (const hostileRes of throwingResponses) {
      const outcome = await fetchCommandPaletteProducts({
        query: 'iphone',
        locale: 'en',
        fetchImpl: (async () => hostileRes as Response) as typeof fetch,
      });
      assert.deepEqual(outcome, { ok: false, aborted: false });
    }

    // Synchronous throw in fetchImpl
    const syncThrowOutcome = await fetchCommandPaletteProducts({
      query: 'iphone',
      locale: 'en',
      fetchImpl: (() => {
        throw new Error('sync fetch error');
      }) as unknown as typeof fetch,
    });
    assert.deepEqual(syncThrowOutcome, { ok: false, aborted: false });

    // Late-settling fetch after abort cancels unread body
    const deferred = createDeferred<Response>();
    const lateController = new AbortController();
    const pendingFetch = fetchCommandPaletteProducts({
      query: 'iphone',
      locale: 'en',
      signal: lateController.signal,
      fetchImpl: (() => deferred.promise) as unknown as typeof fetch,
    });

    lateController.abort();
    const abortedOutcome = await pendingFetch;
    assert.deepEqual(abortedOutcome, { ok: false, aborted: true });

    const lateTracked = createTrackedBodyResponse({ ok: true, status: 200 });
    deferred.resolve(lateTracked.response);
    await Promise.resolve();
    await Promise.resolve();
    assert.equal(lateTracked.getCancelCount(), 1);
  });

  it('prevents rapid query-change generation races and late settlements from overwriting newer results', async () => {
    const refs = createRefs(true);
    const resultsHistory: Array<{
      readonly query: string;
      readonly items: readonly CommandPaletteProductEntry[];
    }> = [];
    const searchingHistory: boolean[] = [];

    const firstDeferred = createDeferred<Response>();
    const secondDeferred = createDeferred<Response>();
    const signals: AbortSignal[] = [];

    // Hostile fetch that ignores AbortSignal so we prove requestSeqRef + abortRef ownership stops stale commits.
    const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
      if (init?.signal) signals.push(init.signal);
      const url = String(input);
      if (url.includes('q=iphone')) {
        return firstDeferred.promise;
      }
      return secondDeferred.promise;
    }) as typeof fetch;

    const callbacks = {
      setCatalogResults: (next: {
        readonly query: string;
        readonly items: readonly CommandPaletteProductEntry[];
      }) => resultsHistory.push(next),
      setIsSearching: (searching: boolean) => searchingHistory.push(searching),
    };

    const runA = runCommandPaletteCatalogSearch({
      refs,
      query: 'iphone',
      locale: 'en',
      callbacks,
      fetchImpl,
    });
    // Allow search A to enter fetchImpl before search B supersedes it.
    await Promise.resolve();
    assert.equal(signals.length, 1);

    const runB = runCommandPaletteCatalogSearch({
      refs,
      query: 'samsung',
      locale: 'en',
      callbacks,
      fetchImpl,
    });
    await Promise.resolve();
    assert.equal(signals.length, 2);

    assert.equal(signals[0]?.aborted, true, 'First search must be aborted');
    assert.equal(signals[1]?.aborted, false, 'Second search stays active');

    // Second search resolves first
    secondDeferred.resolve(
      new Response(JSON.stringify({ ok: true, data: [SECOND_PRODUCT] }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })
    );
    assert.equal(await runB, 'committed');
    assert.equal(resultsHistory.length, 1);
    assert.equal(resultsHistory[0]?.query, 'samsung');
    assert.equal(resultsHistory[0]?.items[0]?.name, 'Galaxy S25 Ultra');

    // First search resolves late with valid payload -> MUST be ignored
    const lateFirst = createTrackedBodyResponse({
      chunks: [
        new TextEncoder().encode(
          JSON.stringify({ ok: true, data: [SAMPLE_PRODUCT] })
        ),
      ],
    });
    firstDeferred.resolve(lateFirst.response);
    assert.equal(await runA, 'aborted');
    await new Promise((resolve) => setTimeout(resolve, 0));
    assert.equal(lateFirst.getCancelCount(), 1);
    assert.equal(resultsHistory.length, 1);
    assert.deepEqual(searchingHistory, [true, true, false]);
  });

  it('blocks state callbacks after unmount and guards throwing abort() / clearTimeout() in cleanup', async () => {
    // Pre-unmounted call invokes zero callbacks and zero fetches
    const unmountedRefs = createRefs(false);
    let callbackCalls = 0;
    let fetchCalls = 0;
    const unmountedOutcome = await runCommandPaletteCatalogSearch({
      refs: unmountedRefs,
      query: 'iphone',
      locale: 'en',
      callbacks: {
        setCatalogResults: () => {
          callbackCalls += 1;
        },
        setIsSearching: () => {
          callbackCalls += 1;
        },
      },
      fetchImpl: (async () => {
        fetchCalls += 1;
        return new Response('{}');
      }) as typeof fetch,
    });
    assert.equal(unmountedOutcome, 'aborted');
    assert.equal(callbackCalls, 0);
    assert.equal(fetchCalls, 0);

    // Unmount mid-flight prevents post-unmount state updates
    const refs = createRefs(true);
    const deferred = createDeferred<Response>();
    const resultsLog: unknown[] = [];
    const searchingLog: boolean[] = [];

    const inFlight = runCommandPaletteCatalogSearch({
      refs,
      query: 'iphone',
      locale: 'en',
      callbacks: {
        setCatalogResults: (next) => resultsLog.push(next),
        setIsSearching: (s) => searchingLog.push(s),
      },
      fetchImpl: (() => deferred.promise) as unknown as typeof fetch,
    });

    assert.deepEqual(searchingLog, [true]);
    refs.mountedRef.current = false;
    cancelCommandPaletteCatalogSearch(refs);

    deferred.resolve(
      new Response(JSON.stringify({ ok: true, data: [SAMPLE_PRODUCT] }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })
    );
    assert.equal(await inFlight, 'aborted');
    assert.equal(resultsLog.length, 0);
    assert.deepEqual(searchingLog, [true]);

    // Throwing abort() and throwing clearTimeout() during cleanup do not throw
    const throwingTimerApi: CommandPaletteSearchTimerApi = {
      setTimeout: (cb) => {
        void cb;
        return 77 as unknown as ReturnType<typeof setTimeout>;
      },
      clearTimeout: () => {
        throw new Error('throwing clearTimeout');
      },
    };
    const cleanupRefs = createRefs(true);
    const cleanup = scheduleCommandPaletteCatalogSearch({
      refs: cleanupRefs,
      query: 'iphone',
      locale: 'en',
      callbacks: {
        setCatalogResults: () => {},
        setIsSearching: () => {},
      },
      timerApi: throwingTimerApi,
    });
    assert.ok(cleanupRefs.abortRef.current);
    cleanupRefs.abortRef.current.abort = () => {
      throw new Error('throwing abort');
    };
    assert.doesNotThrow(() => cleanup());
    assert.equal(cleanupRefs.timerRef.current, null);
    assert.equal(cleanupRefs.abortRef.current, null);
  });

  it('handles debounced timer cancellation, rogue timer callbacks, throwing setTimeout, and short/URL query resets', async () => {
    const refs = createRefs(true);
    const timers = createFakeTimerApi();
    const resultsLog: Array<{
      readonly query: string;
      readonly items: readonly CommandPaletteProductEntry[];
    }> = [];
    const searchingLog: boolean[] = [];
    let fetchCount = 0;

    const callbacks = {
      setCatalogResults: (next: {
        readonly query: string;
        readonly items: readonly CommandPaletteProductEntry[];
      }) => resultsLog.push(next),
      setIsSearching: (s: boolean) => searchingLog.push(s),
    };

    // Debounce cancelled before firing -> zero fetches
    const cleanup1 = scheduleCommandPaletteCatalogSearch({
      refs,
      query: 'ip',
      locale: 'en',
      debounceMs: 180,
      callbacks,
      timerApi: timers.api,
      fetchImpl: (async () => {
        fetchCount += 1;
        return new Response(
          JSON.stringify({ ok: true, data: [SAMPLE_PRODUCT] }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        );
      }) as typeof fetch,
    });
    assert.equal(timers.scheduled.size, 1);
    cleanup1();
    assert.equal(timers.scheduled.size, 0);
    timers.flushAll();
    assert.equal(fetchCount, 0);

    // Calling cleanup1 again after search 2 started must NOT cancel search 2
    const cleanup2 = scheduleCommandPaletteCatalogSearch({
      refs,
      query: 'iphone',
      locale: 'en',
      debounceMs: 180,
      callbacks,
      timerApi: timers.api,
      fetchImpl: (async () => {
        fetchCount += 1;
        return new Response(
          JSON.stringify({ ok: true, data: [SAMPLE_PRODUCT] }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        );
      }) as typeof fetch,
    });
    cleanup1();
    assert.equal(timers.scheduled.size, 1);
    timers.flushAll();
    await new Promise((resolve) => setTimeout(resolve, 10));
    assert.equal(fetchCount, 1);
    assert.equal(resultsLog[resultsLog.length - 1]?.query, 'iphone');
    assert.equal(resultsLog[resultsLog.length - 1]?.items.length, 1);
    cleanup2();

    // Short query and pure retail URL skipSearch reset results immediately without fetch
    scheduleCommandPaletteCatalogSearch({
      refs,
      query: 'a',
      locale: 'en',
      callbacks,
      timerApi: timers.api,
      fetchImpl: (async () => {
        fetchCount += 1;
        return new Response('{}');
      }) as typeof fetch,
    });
    assert.deepEqual(resultsLog[resultsLog.length - 1], {
      query: '',
      items: [],
    });
    assert.equal(searchingLog[searchingLog.length - 1], false);
    assert.equal(fetchCount, 1);

    scheduleCommandPaletteCatalogSearch({
      refs,
      query: 'https://shopee.vn/item-i.1.2',
      skipSearch: true,
      locale: 'en',
      callbacks,
      timerApi: timers.api,
      fetchImpl: (async () => {
        fetchCount += 1;
        return new Response('{}');
      }) as typeof fetch,
    });
    assert.equal(fetchCount, 1);

    // Rogue timer callback after cancel (broken clearTimeout) is still blocked by requestSeqRef
    let rogueCallback: (() => void) | null = null;
    const brokenTimerApi: CommandPaletteSearchTimerApi = {
      setTimeout: (cb) => {
        rogueCallback = cb;
        return 1 as unknown as ReturnType<typeof setTimeout>;
      },
      clearTimeout: () => {
        // Deliberately fails to cancel rogueCallback
      },
    };
    const rogueCleanup = scheduleCommandPaletteCatalogSearch({
      refs,
      query: 'macbook',
      locale: 'en',
      callbacks,
      timerApi: brokenTimerApi,
      fetchImpl: (async () => {
        fetchCount += 1;
        return new Response('{}');
      }) as typeof fetch,
    });
    rogueCleanup();
    assert.ok(rogueCallback);
    (rogueCallback as () => void)();
    await Promise.resolve();
    assert.equal(fetchCount, 1);

    // Throwing setTimeout fails closed and resets searching state
    const throwingSetTimeoutApi: CommandPaletteSearchTimerApi = {
      setTimeout: () => {
        throw new Error('timer quota exceeded');
      },
      clearTimeout: () => {},
    };
    scheduleCommandPaletteCatalogSearch({
      refs,
      query: 'galaxy',
      locale: 'en',
      callbacks,
      timerApi: throwingSetTimeoutApi,
    });
    assert.deepEqual(resultsLog[resultsLog.length - 1], {
      query: 'galaxy',
      items: [],
    });
    assert.equal(searchingLog[searchingLog.length - 1], false);
    assert.equal(refs.abortRef.current, null);
  });

  it('wires mountedRef, requestSeqRef, bounded reader, and zero-dash hygiene in GlobalCommandPalette source', () => {
    const paletteSrc = readFileSync(
      join(commandDir, 'GlobalCommandPalette.tsx'),
      'utf8'
    );
    const waveTestSrc = readFileSync(
      join(testDir, 'global-command-palette-fetch-wave146.test.ts'),
      'utf8'
    );

    assert.match(paletteSrc, /\bmountedRef\s*=\s*useRef\(true\)/);
    assert.match(paletteSrc, /\brequestSeqRef\s*=\s*useRef\(0\)/);
    assert.match(
      paletteSrc,
      /\bsearchAbortRef\s*=\s*useRef<AbortController \| null>\(null\)/
    );
    assert.match(paletteSrc, /\bscheduleCommandPaletteCatalogSearch\(/);
    assert.match(paletteSrc, /\bcancelCommandPaletteCatalogSearch\(/);
    assert.match(paletteSrc, /\breadBoundedJsonResponse\(/);
    assert.match(paletteSrc, /\bcancelUnreadResponseBody\(/);
    assert.doesNotMatch(paletteSrc, /await\s+response\.json\(\)/);
    assert.doesNotMatch(paletteSrc, /[\u2013\u2014]/);
    assert.doesNotMatch(waveTestSrc, /[\u2013\u2014]/);
  });
});
