import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  MAX_CHAIN_BRANCHES_RESPONSE_BYTES,
  abortActiveChainBranchesRequest,
  fetchChainBranchesPayload,
  readBoundedChainBranchesJson,
  runChainBranchesFetch,
  runChainBranchesInitialSyncEffect,
  type ChainBranchesPayloadWithDisplayName,
  type ChainBranchesRequestState,
} from '../ChainBranchesSection';

const testDir = path.dirname(fileURLToPath(import.meta.url));
const sectionPath = path.resolve(testDir, '../ChainBranchesSection.tsx');
const selfPath = fileURLToPath(import.meta.url);
const DASH_RE = /[\u2013\u2014]|&[mn]dash;/i;

function makeSamplePayload(
  overrides: Partial<ChainBranchesPayloadWithDisplayName> = {}
): ChainBranchesPayloadWithDisplayName {
  return {
    total: 2,
    filtered_total: 2,
    limit: 24,
    offset: 0,
    provinces: [{ code: 'ho-chi-minh', count: 2 }],
    districts: [{ code: 'quan-1', province_code: 'ho-chi-minh', count: 2 }],
    branches: [
      {
        item_id: 'branch-1',
        slug: 'highlands-dong-khoi',
        name: 'Highlands Coffee Dong Khoi',
        display_name: 'Highlands Coffee Dong Khoi',
        category_slug: 'cafes',
        thumbnail_url: null,
        rating_score: 4.5,
        user_rating_weighted: 4.5,
        authentic_review_count: 12,
        expert_rating: 8.4,
        expert_source_count: 1,
        address: '100 Dong Khoi, Quan 1',
        province_code: 'ho-chi-minh',
        district_code: 'quan-1',
        price_min: 45_000,
        price_max: 75_000,
        price_tier: '$$',
        price_unit: 'VND',
        opening_hours: '07:00-22:00',
        phone: null,
        star_rating: 4.5,
      },
    ],
    ...overrides,
  };
}

function makeStreamingMockResponse(options: {
  readonly chunks: readonly Uint8Array[];
  readonly headers?: Headers;
  readonly status?: number;
  readonly ok?: boolean;
  readonly holdAtChunkIndex?: number;
  readonly onHold?: () => void;
}) {
  let bodyCancelCalls = 0;
  let readerCancelCalls = 0;
  let releaseLockCalls = 0;
  let readCalls = 0;
  let index = 0;
  let releaseHeldRead: (() => void) | null = null;

  const response = {
    ok: options.ok ?? true,
    status: options.status ?? 200,
    headers:
      options.headers ??
      new Headers({ 'content-type': 'application/json; charset=utf-8' }),
    body: {
      getReader() {
        return {
          read() {
            readCalls += 1;
            const current = index;
            if (
              options.holdAtChunkIndex !== undefined &&
              current === options.holdAtChunkIndex
            ) {
              options.onHold?.();
              return new Promise<ReadableStreamReadResult<Uint8Array>>(
                (resolve) => {
                  releaseHeldRead = () => {
                    index += 1;
                    const value = options.chunks[current];
                    if (value === undefined) {
                      resolve({ done: true, value: undefined });
                    } else {
                      resolve({ done: false, value });
                    }
                  };
                }
              );
            }
            index += 1;
            const value = options.chunks[current];
            if (value === undefined) {
              return Promise.resolve({ done: true, value: undefined });
            }
            return Promise.resolve({ done: false, value });
          },
          cancel() {
            readerCancelCalls += 1;
            return Promise.resolve();
          },
          releaseLock() {
            releaseLockCalls += 1;
          },
        };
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
    get readCalls() {
      return readCalls;
    },
    releaseHeld() {
      releaseHeldRead?.();
    },
  };
}

describe('ChainBranchesSection Wave 145 hardening (#5337)', () => {
  const originalFetch = globalThis.fetch;

  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  test('source hygiene: zero em-dashes, en-dashes, or HTML dash entities', () => {
    assert.equal(DASH_RE.test(fs.readFileSync(sectionPath, 'utf8')), false);
    assert.equal(DASH_RE.test(fs.readFileSync(selfPath, 'utf8')), false);
  });

  test('fetchChainBranchesPayload rejects 204, 205, and invalid/non-2xx statuses even when res.ok === true', async () => {
    const cases: ReadonlyArray<readonly [unknown, boolean, RegExp]> = [
      [204, true, /HTTP 204/],
      [205, true, /HTTP 205/],
      [100, true, /HTTP 100/],
      [102, true, /HTTP 102/],
      [301, true, /HTTP 301/],
      [304, true, /HTTP 304/],
      [400, true, /HTTP 400/],
      [500, true, /HTTP 500/],
      [Number.NaN, true, /HTTP NaN/],
      [Number.POSITIVE_INFINITY, true, /HTTP Infinity/],
      [200.5, true, /HTTP 200\.5/],
      [undefined, true, /HTTP invalid/],
      ['200', true, /HTTP invalid/],
      [Symbol('status'), true, /HTTP invalid/],
      [200, false, /HTTP 200/],
    ];

    for (const [status, ok, expectedErr] of cases) {
      let cancelCalls = 0;
      let textCalls = 0;
      globalThis.fetch = (async () =>
        ({
          ok,
          status,
          headers: new Headers({ 'content-type': 'application/json' }),
          body: {
            cancel() {
              cancelCalls += 1;
              return Promise.resolve();
            },
          },
          async text() {
            textCalls += 1;
            return JSON.stringify({ ok: true, data: makeSamplePayload() });
          },
        }) as unknown as Response) as typeof fetch;

      const controller = new AbortController();
      await assert.rejects(
        () =>
          fetchChainBranchesPayload(
            '/api/v1/rate/chains/highlands-coffee/branches',
            controller.signal
          ),
        expectedErr,
        `expected status=${String(status)} ok=${String(ok)} to reject`
      );
      assert.equal(cancelCalls, 1);
      assert.equal(textCalls, 0);
    }
  });

  test('fetchChainBranchesPayload rejects opaque/redirected responses, smuggled headers, and prototype-polluting envelopes', async () => {
    const badResponses: ReadonlyArray<Record<string, unknown>> = [
      { ok: true, status: 200, type: 'opaque' },
      { ok: true, status: 200, type: 'opaqueredirect' },
      { ok: true, status: 200, type: 'error' },
      { ok: true, status: 200, redirected: true },
      {
        ok: true,
        status: 200,
        headers: new Headers({
          'content-type': 'text/plain; fake=application/json',
        }),
      },
      {
        ok: true,
        status: 200,
        headers: new Headers({
          'content-type': 'application/json, text/html',
        }),
      },
      {
        ok: true,
        status: 200,
        headers: new Headers({
          'content-type': 'application/json',
          'content-length': String(MAX_CHAIN_BRANCHES_RESPONSE_BYTES + 1),
        }),
      },
      {
        ok: true,
        status: 200,
        headers: new Headers({
          'content-type': 'application/json',
          'content-length': '0x10',
        }),
      },
      {
        ok: true,
        status: 200,
        headers: {
          get() {
            throw new Error('hostile headers.get');
          },
        },
      },
    ];

    for (const template of badResponses) {
      let cancelCalls = 0;
      globalThis.fetch = (async () =>
        ({
          ...template,
          body: {
            cancel() {
              cancelCalls += 1;
              return Promise.resolve();
            },
          },
          async text() {
            throw new Error('body must not be read');
          },
        }) as unknown as Response) as typeof fetch;

      const controller = new AbortController();
      await assert.rejects(
        () =>
          fetchChainBranchesPayload(
            '/api/v1/rate/chains/highlands-coffee/branches',
            controller.signal
          ),
        /Malformed chain branches response/
      );
      assert.equal(cancelCalls, 1);
    }

    // Reject JSON envelope carrying own __proto__ key.
    const protoPayload = JSON.stringify({
      ok: true,
      data: makeSamplePayload(),
    }).replace('{', '{"__proto__":{"polluted":true},');
    const encoded = new TextEncoder().encode(protoPayload);
    const streamMock = makeStreamingMockResponse({ chunks: [encoded] });
    globalThis.fetch = (async () => streamMock.response) as typeof fetch;

    const controller = new AbortController();
    await assert.rejects(
      () =>
        fetchChainBranchesPayload(
          '/api/v1/rate/chains/highlands-coffee/branches',
          controller.signal
        ),
      /Malformed chain branches response/
    );
  });

  test('streaming reader decodes multi-byte Vietnamese UTF-8 split across chunks and accepts exact byte cap', async () => {
    const sample = makeSamplePayload();
    const viName = 'Cà phê Sữa Đá Nguyễn Huệ Quận 1';
    const rawJson = JSON.stringify({
      ok: true,
      data: {
        ...sample,
        branches: [
          {
            ...sample.branches[0]!,
            name: viName,
            display_name: viName,
          },
        ],
      },
    });
    const bytes = new TextEncoder().encode(rawJson);
    // Split right through the middle of multi-byte UTF-8 sequences.
    const split1 = bytes.slice(0, 61);
    const split2 = bytes.slice(61, 82);
    const split3 = bytes.slice(82);

    const streamMock = makeStreamingMockResponse({
      chunks: [split1, split2, split3],
    });
    globalThis.fetch = (async () => streamMock.response) as typeof fetch;

    const controller = new AbortController();
    const result = await fetchChainBranchesPayload(
      '/api/v1/rate/chains/highlands-coffee/branches',
      controller.signal
    );
    assert.ok(result);
    assert.equal(result.branches[0]?.display_name, viName);
    assert.equal(streamMock.releaseLockCalls, 1);

    // Exact MAX_CHAIN_BRANCHES_RESPONSE_BYTES boundary passes.
    const baseJson = JSON.stringify({ ok: true, data: sample });
    const baseBytes = new TextEncoder().encode(baseJson).byteLength;
    const padSpaces = MAX_CHAIN_BRANCHES_RESPONSE_BYTES - baseBytes;
    const exactBytes = new TextEncoder().encode(
      `${' '.repeat(padSpaces)}${baseJson}`
    );
    assert.equal(exactBytes.byteLength, MAX_CHAIN_BRANCHES_RESPONSE_BYTES);
    const exactMock = makeStreamingMockResponse({
      chunks: [exactBytes.slice(0, 512_000), exactBytes.slice(512_000)],
    });
    globalThis.fetch = (async () => exactMock.response) as typeof fetch;

    const exactResult = await fetchChainBranchesPayload(
      '/api/v1/rate/chains/highlands-coffee/branches',
      controller.signal
    );
    assert.ok(exactResult);
    assert.equal(exactResult.branches.length, 1);
  });

  test('streaming reader cancels reader + body immediately on UTF-8 byte overflow (including multi-byte Vietnamese payloads)', async () => {
    // 400,000 Vietnamese 'ệ' chars = 400,000 UTF-16 code units (< 1 MiB)
    // but 1,200,000 UTF-8 bytes (> 1,048,576 bytes).
    const chunkText = 'ệ'.repeat(150_000); // 450,000 UTF-8 bytes per chunk
    const chunkBytes = new TextEncoder().encode(chunkText);
    assert.equal(chunkText.length, 150_000);
    assert.equal(chunkBytes.byteLength, 450_000);

    // Chunk 1: 450,000 bytes; Chunk 2: 900,000 bytes; Chunk 3: 1,350,000 bytes -> overflow!
    // Chunk 4 must never be read.
    const streamMock = makeStreamingMockResponse({
      chunks: [chunkBytes, chunkBytes, chunkBytes, chunkBytes],
    });
    globalThis.fetch = (async () => streamMock.response) as typeof fetch;

    const controller = new AbortController();
    await assert.rejects(
      () =>
        fetchChainBranchesPayload(
          '/api/v1/rate/chains/highlands-coffee/branches',
          controller.signal
        ),
      /Malformed chain branches response/
    );
    assert.equal(streamMock.readCalls, 3);
    assert.equal(streamMock.readerCancelCalls, 1);
    assert.equal(streamMock.releaseLockCalls, 1);
    assert.equal(streamMock.bodyCancelCalls, 1);
  });

  test('streaming reader cancels reader + body immediately on mid-stream abort without hanging', async () => {
    const controller = new AbortController();
    const firstChunk = new TextEncoder().encode('{"ok":true,"data":');
    const secondChunk = new TextEncoder().encode(
      `${JSON.stringify(makeSamplePayload())}}`
    );

    const streamMock = makeStreamingMockResponse({
      chunks: [firstChunk, secondChunk],
      holdAtChunkIndex: 1,
      onHold: () => {
        setTimeout(() => controller.abort(), 5);
      },
    });
    globalThis.fetch = (async () => streamMock.response) as typeof fetch;

    const result = await fetchChainBranchesPayload(
      '/api/v1/rate/chains/highlands-coffee/branches',
      controller.signal
    );
    assert.equal(result, null);
    assert.equal(streamMock.readerCancelCalls, 1);
    assert.equal(streamMock.releaseLockCalls, 1);
    assert.equal(streamMock.bodyCancelCalls, 1);
  });

  test('fetchChainBranchesPayload handles pre-aborted signals and cancels late responses on fetch abort', async () => {
    let fetchCalls = 0;
    globalThis.fetch = (async () => {
      fetchCalls += 1;
      throw new Error('should not be called');
    }) as typeof fetch;

    const preAborted = new AbortController();
    preAborted.abort();
    const preResult = await fetchChainBranchesPayload(
      '/api/v1/rate/chains/highlands-coffee/branches',
      preAborted.signal
    );
    assert.equal(preResult, null);
    assert.equal(fetchCalls, 0);

    // Stalled fetch aborted before resolving cancels late response body.
    const stalledController = new AbortController();
    let resolveFetch!: (res: Response) => void;
    let lateCancelCalls = 0;
    globalThis.fetch = (() =>
      new Promise<Response>((resolve) => {
        resolveFetch = resolve;
      })) as typeof fetch;

    const pending = fetchChainBranchesPayload(
      '/api/v1/rate/chains/highlands-coffee/branches',
      stalledController.signal
    );
    stalledController.abort();
    const abortedResult = await pending;
    assert.equal(abortedResult, null);

    resolveFetch({
      ok: true,
      status: 200,
      body: {
        cancel() {
          lateCancelCalls += 1;
          return Promise.resolve();
        },
      },
    } as unknown as Response);
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.equal(lateCancelCalls, 1);
  });

  test('legacy text() and json() fallbacks enforce UTF-8 byte caps, wrap JSON errors safely, and respect abort', async () => {
    const controller = new AbortController();

    // 1. Multi-byte Vietnamese text() payload with UTF-16 length < 1 MiB but UTF-8 bytes > 1 MiB.
    const hugeVietnameseJson = JSON.stringify({
      ok: true,
      data: {
        ...makeSamplePayload(),
        note: 'ệ'.repeat(400_000),
      },
    });
    assert.ok(hugeVietnameseJson.length < MAX_CHAIN_BRANCHES_RESPONSE_BYTES);
    assert.ok(
      new TextEncoder().encode(hugeVietnameseJson).byteLength >
        MAX_CHAIN_BRANCHES_RESPONSE_BYTES
    );

    let textOverflowCancel = 0;
    const textOverflowRes = {
      ok: true,
      status: 200,
      headers: new Headers({ 'content-type': 'application/json' }),
      body: {
        cancel() {
          textOverflowCancel += 1;
          return Promise.resolve();
        },
      },
      async text() {
        return hugeVietnameseJson;
      },
    } as unknown as Response;

    assert.equal(
      await readBoundedChainBranchesJson(textOverflowRes, controller.signal),
      null
    );
    assert.equal(textOverflowCancel, 1);

    // 2. Legacy text() invalid JSON wraps cleanly as Malformed chain branches response.
    globalThis.fetch = (async () =>
      ({
        ok: true,
        status: 200,
        headers: new Headers({ 'content-type': 'application/json' }),
        body: { cancel: () => Promise.resolve() },
        async text() {
          return '{not-valid-json';
        },
      }) as unknown as Response) as typeof fetch;

    await assert.rejects(
      () =>
        fetchChainBranchesPayload(
          '/api/v1/rate/chains/highlands-coffee/branches',
          controller.signal
        ),
      /Malformed chain branches response/
    );

    // 3. Legacy json()-only mock succeeds for valid payload, rejects on throw and oversized UTF-8 payload.
    globalThis.fetch = (async () =>
      ({
        ok: true,
        status: 200,
        body: null,
        async json() {
          return { ok: true, data: makeSamplePayload() };
        },
      }) as unknown as Response) as typeof fetch;
    const jsonOk = await fetchChainBranchesPayload(
      '/api/v1/rate/chains/highlands-coffee/branches',
      controller.signal
    );
    assert.ok(jsonOk);
    assert.equal(jsonOk.branches.length, 1);

    let jsonErrCancel = 0;
    globalThis.fetch = (async () =>
      ({
        ok: true,
        status: 200,
        body: {
          cancel() {
            jsonErrCancel += 1;
            return Promise.resolve();
          },
        },
        async json() {
          throw new SyntaxError('Unexpected end of JSON input');
        },
      }) as unknown as Response) as typeof fetch;
    await assert.rejects(
      () =>
        fetchChainBranchesPayload(
          '/api/v1/rate/chains/highlands-coffee/branches',
          controller.signal
        ),
      /Malformed chain branches response/
    );
    assert.equal(jsonErrCancel, 1);

    let jsonHugeCancel = 0;
    const hugeJsonRes = {
      ok: true,
      status: 200,
      body: {
        cancel() {
          jsonHugeCancel += 1;
          return Promise.resolve();
        },
      },
      async json() {
        return {
          ok: true,
          data: makeSamplePayload(),
          pad: 'ệ'.repeat(400_000),
        };
      },
    } as unknown as Response;
    assert.equal(
      await readBoundedChainBranchesJson(hugeJsonRes, controller.signal),
      null
    );
    assert.equal(jsonHugeCancel, 1);

    // 4. Legacy text() aborts mid-read cleanly.
    const midAbortController = new AbortController();
    let midTextCancel = 0;
    const stalledTextRes = {
      ok: true,
      status: 200,
      body: {
        cancel() {
          midTextCancel += 1;
          return Promise.resolve();
        },
      },
      text() {
        setTimeout(() => midAbortController.abort(), 5);
        return new Promise<string>(() => {});
      },
    } as unknown as Response;
    assert.equal(
      await readBoundedChainBranchesJson(
        stalledTextRes,
        midAbortController.signal
      ),
      null
    );
    assert.equal(midTextCancel, 1);
  });

  test('runChainBranchesFetch clears abortRef on error, preserves failed pendingRequest for retry, and clears pendingRequest on success', async () => {
    const refs = {
      abortRef: { current: null as AbortController | null },
      mountedRef: { current: true },
    };
    const pendingLog: Array<ChainBranchesRequestState | null> = [];
    const loadingLog: boolean[] = [];
    const errorLog: boolean[] = [];
    const commits: number[] = [];
    const requestedUrls: string[] = [];

    const failedTarget: ChainBranchesRequestState = {
      provinceCode: 'ho-chi-minh',
      districtCode: 'quan-1',
      sort: 'expert_desc',
      offset: 24,
    };

    const errorOutcome = await runChainBranchesFetch({
      refs,
      chainSlug: 'highlands-coffee',
      locale: 'vi',
      next: failedTarget,
      requestPageSize: 24,
      callbacks: {
        setPendingRequest: (v) => pendingLog.push(v),
        setLoading: (v) => loadingLog.push(v),
        setError: (v) => errorLog.push(v),
        onCommit: ({ page }) => commits.push(page),
        fetchPayload: async (url) => {
          requestedUrls.push(url);
          assert.ok(refs.abortRef.current instanceof AbortController);
          throw new Error('HTTP 204');
        },
      },
    });

    assert.equal(errorOutcome, 'error');
    assert.equal(refs.abortRef.current, null);
    assert.equal(commits.length, 0);
    assert.equal(pendingLog.length, 1);
    assert.deepEqual(pendingLog[0], failedTarget);
    assert.deepEqual(loadingLog, [true, false]);
    assert.deepEqual(errorLog, [false, true]);

    // Retry uses the preserved failed pendingRequest and hits the exact same URL.
    const retryTarget = pendingLog.at(-1);
    assert.ok(retryTarget);
    const retryOutcome = await runChainBranchesFetch({
      refs,
      chainSlug: 'highlands-coffee',
      locale: 'vi',
      next: retryTarget,
      requestPageSize: 24,
      callbacks: {
        setPendingRequest: (v) => pendingLog.push(v),
        setLoading: (v) => loadingLog.push(v),
        setError: (v) => errorLog.push(v),
        onCommit: ({ page }) => commits.push(page),
        fetchPayload: async (url) => {
          requestedUrls.push(url);
          return makeSamplePayload({
            total: 48,
            filtered_total: 48,
            limit: 24,
            offset: 24,
          });
        },
      },
    });

    assert.equal(retryOutcome, 'committed');
    assert.equal(refs.abortRef.current, null);
    assert.equal(requestedUrls.length, 2);
    assert.equal(requestedUrls[1], requestedUrls[0]);
    assert.ok(requestedUrls[1]!.includes('province=ho-chi-minh'));
    assert.ok(requestedUrls[1]!.includes('district=quan-1'));
    assert.ok(requestedUrls[1]!.includes('sort=expert_desc'));
    assert.ok(requestedUrls[1]!.includes('offset=24'));
    assert.deepEqual(commits, [2]);
    assert.equal(pendingLog.at(-1), null);
    assert.equal(loadingLog.at(-1), false);
  });

  test('runChainBranchesFetch surfaces error instead of stuck loading on non-signal AbortError or null payload while still owner', async () => {
    const refs = {
      abortRef: { current: null as AbortController | null },
      mountedRef: { current: true },
    };
    const loadingLog: boolean[] = [];
    const errorLog: boolean[] = [];

    // 1. Browser-initiated AbortError while controller.signal is NOT aborted.
    globalThis.fetch = (async () => {
      throw new DOMException('Browser aborted connection', 'AbortError');
    }) as typeof fetch;

    const abortErrOutcome = await runChainBranchesFetch({
      refs,
      chainSlug: 'highlands-coffee',
      locale: 'en',
      next: {
        provinceCode: 'ho-chi-minh',
        districtCode: null,
        sort: 'rating_desc',
        offset: 0,
      },
      requestPageSize: 24,
      callbacks: {
        setPendingRequest: () => {},
        setLoading: (v) => loadingLog.push(v),
        setError: (v) => errorLog.push(v),
        onCommit: () => {
          throw new Error('must not commit');
        },
      },
    });

    assert.equal(abortErrOutcome, 'error');
    assert.equal(refs.abortRef.current, null);
    assert.deepEqual(loadingLog, [true, false]);
    assert.deepEqual(errorLog, [false, true]);

    // 2. Unexpected null payload while still owner also clears loading and sets error.
    const nullOutcome = await runChainBranchesFetch({
      refs,
      chainSlug: 'highlands-coffee',
      locale: 'en',
      next: {
        provinceCode: null,
        districtCode: null,
        sort: 'rating_desc',
        offset: 0,
      },
      requestPageSize: 24,
      callbacks: {
        setPendingRequest: () => {},
        setLoading: (v) => loadingLog.push(v),
        setError: (v) => errorLog.push(v),
        onCommit: () => {
          throw new Error('must not commit');
        },
        fetchPayload: async () => null,
      },
    });

    assert.equal(nullOutcome, 'error');
    assert.equal(refs.abortRef.current, null);
    assert.equal(loadingLog.at(-1), false);
    assert.equal(errorLog.at(-1), true);
  });

  test('runChainBranchesFetch guards mountedRef on unmount for both late success and late error', async () => {
    // Late success after unmount
    {
      const refs = {
        abortRef: { current: null as AbortController | null },
        mountedRef: { current: true },
      };
      let resolveFetch!: (
        p: ChainBranchesPayloadWithDisplayName | null
      ) => void;
      const events: string[] = [];

      const runPromise = runChainBranchesFetch({
        refs,
        chainSlug: 'highlands-coffee',
        next: {
          provinceCode: 'ho-chi-minh',
          districtCode: null,
          sort: 'rating_desc',
          offset: 0,
        },
        requestPageSize: 24,
        callbacks: {
          setPendingRequest: (v) =>
            events.push(`pending:${v ? v.provinceCode : 'null'}`),
          setLoading: (v) => events.push(`loading:${v}`),
          setError: (v) => events.push(`error:${v}`),
          onCommit: () => events.push('commit'),
          fetchPayload: () =>
            new Promise((resolve) => {
              resolveFetch = resolve;
            }),
        },
      });

      assert.equal(events.length, 3);
      refs.mountedRef.current = false;
      resolveFetch(makeSamplePayload());

      const outcome = await runPromise;
      assert.equal(outcome, 'aborted');
      assert.equal(refs.abortRef.current, null);
      assert.equal(events.length, 3);
    }

    // Late error after unmount
    {
      const refs = {
        abortRef: { current: null as AbortController | null },
        mountedRef: { current: true },
      };
      let rejectFetch!: (err: Error) => void;
      const events: string[] = [];

      const runPromise = runChainBranchesFetch({
        refs,
        chainSlug: 'highlands-coffee',
        next: {
          provinceCode: 'ha-noi',
          districtCode: null,
          sort: 'rating_desc',
          offset: 0,
        },
        requestPageSize: 24,
        callbacks: {
          setPendingRequest: (v) =>
            events.push(`pending:${v ? v.provinceCode : 'null'}`),
          setLoading: (v) => events.push(`loading:${v}`),
          setError: (v) => events.push(`error:${v}`),
          onCommit: () => events.push('commit'),
          fetchPayload: () =>
            new Promise((_resolve, reject) => {
              rejectFetch = reject;
            }),
        },
      });

      assert.equal(events.length, 3);
      refs.mountedRef.current = false;
      rejectFetch(new Error('network boom'));

      const outcome = await runPromise;
      assert.equal(outcome, 'aborted');
      assert.equal(refs.abortRef.current, null);
      assert.equal(events.length, 3);
    }
  });

  test('runChainBranchesFetch enforces strict abortRef controller ownership across superseded fetches and out-of-range retries', async () => {
    // 1. Superseded stale request settling late (ignoring abort) cannot commit or clear newer controller.
    const refs = {
      abortRef: { current: null as AbortController | null },
      mountedRef: { current: true },
    };
    let resolveFirst!: (p: ChainBranchesPayloadWithDisplayName | null) => void;
    let resolveSecond!: (p: ChainBranchesPayloadWithDisplayName | null) => void;
    let firstSignal!: AbortSignal;
    let secondSignal!: AbortSignal;
    const committedProvinces: Array<string | null> = [];

    const firstRun = runChainBranchesFetch({
      refs,
      chainSlug: 'highlands-coffee',
      next: {
        provinceCode: 'ha-noi',
        districtCode: null,
        sort: 'rating_desc',
        offset: 0,
      },
      requestPageSize: 24,
      callbacks: {
        setPendingRequest: () => {},
        setLoading: () => {},
        setError: () => {},
        onCommit: ({ provinceCode }) => committedProvinces.push(provinceCode),
        fetchPayload: (_url, signal) => {
          firstSignal = signal;
          return new Promise((resolve) => {
            resolveFirst = resolve;
          });
        },
      },
    });

    const firstController = refs.abortRef.current;
    assert.ok(firstController instanceof AbortController);

    const secondRun = runChainBranchesFetch({
      refs,
      chainSlug: 'highlands-coffee',
      next: {
        provinceCode: 'ho-chi-minh',
        districtCode: null,
        sort: 'rating_desc',
        offset: 0,
      },
      requestPageSize: 24,
      callbacks: {
        setPendingRequest: () => {},
        setLoading: () => {},
        setError: () => {},
        onCommit: ({ provinceCode }) => committedProvinces.push(provinceCode),
        fetchPayload: (_url, signal) => {
          secondSignal = signal;
          return new Promise((resolve) => {
            resolveSecond = resolve;
          });
        },
      },
    });

    assert.equal(firstSignal.aborted, true);
    assert.equal(secondSignal.aborted, false);
    const secondController = refs.abortRef.current;
    assert.notEqual(secondController, firstController);

    // First request resolves late despite abort; must not commit or clear secondController.
    resolveFirst(makeSamplePayload({ total: 99 }));
    assert.equal(await firstRun, 'aborted');
    assert.equal(refs.abortRef.current, secondController);
    assert.deepEqual(committedProvinces, []);

    resolveSecond(makeSamplePayload({ total: 2 }));
    assert.equal(await secondRun, 'committed');
    assert.equal(refs.abortRef.current, null);
    assert.deepEqual(committedProvinces, ['ho-chi-minh']);

    // 2. Recursive out-of-range retry preserves controller ownership and commits page 2 cleanly.
    const retryUrls: string[] = [];
    const retryCommits: Array<{ offset: number; page: number }> = [];
    const retryOutcome = await runChainBranchesFetch({
      refs,
      chainSlug: 'highlands-coffee',
      next: {
        provinceCode: 'ho-chi-minh',
        districtCode: null,
        sort: 'rating_desc',
        offset: 48,
      },
      requestPageSize: 24,
      callbacks: {
        setPendingRequest: () => {},
        setLoading: () => {},
        setError: () => {},
        onCommit: ({ offset, page }) => retryCommits.push({ offset, page }),
        fetchPayload: async (url) => {
          retryUrls.push(url);
          if (retryUrls.length === 1) {
            return makeSamplePayload({
              total: 30,
              filtered_total: 30,
              limit: 24,
              offset: 48,
              branches: [],
            });
          }
          return makeSamplePayload({
            total: 30,
            filtered_total: 30,
            limit: 24,
            offset: 24,
          });
        },
      },
    });

    assert.equal(retryOutcome, 'committed');
    assert.equal(refs.abortRef.current, null);
    assert.equal(retryUrls.length, 2);
    assert.ok(retryUrls[0]!.includes('offset=48'));
    assert.ok(retryUrls[1]!.includes('offset=24'));
    assert.deepEqual(retryCommits, [{ offset: 24, page: 2 }]);

    // 3. A newer user fetch superseding an in-flight out-of-range retry wins cleanly.
    let resolveRetryStep2!: (
      p: ChainBranchesPayloadWithDisplayName | null
    ) => void;
    let resolveThird!: (p: ChainBranchesPayloadWithDisplayName | null) => void;
    const supersededCommits: Array<string | null> = [];
    let callCount = 0;

    const retryRace = runChainBranchesFetch({
      refs,
      chainSlug: 'highlands-coffee',
      next: {
        provinceCode: 'ha-noi',
        districtCode: null,
        sort: 'rating_desc',
        offset: 48,
      },
      requestPageSize: 24,
      callbacks: {
        setPendingRequest: () => {},
        setLoading: () => {},
        setError: () => {},
        onCommit: ({ provinceCode }) => supersededCommits.push(provinceCode),
        fetchPayload: async () => {
          callCount += 1;
          if (callCount === 1) {
            return makeSamplePayload({
              total: 30,
              filtered_total: 30,
              limit: 24,
              offset: 48,
              branches: [],
            });
          }
          return await new Promise((resolve) => {
            resolveRetryStep2 = resolve;
          });
        },
      },
    });

    // Wait for step 1 to resolve and step 2 to enter flight.
    await new Promise<void>((resolve) => setImmediate(resolve));
    const retryStep2Controller = refs.abortRef
      .current as AbortController | null;
    assert.ok(retryStep2Controller instanceof AbortController);

    const thirdRun = runChainBranchesFetch({
      refs,
      chainSlug: 'highlands-coffee',
      next: {
        provinceCode: 'ho-chi-minh',
        districtCode: null,
        sort: 'name_asc',
        offset: 0,
      },
      requestPageSize: 24,
      callbacks: {
        setPendingRequest: () => {},
        setLoading: () => {},
        setError: () => {},
        onCommit: ({ provinceCode }) => supersededCommits.push(provinceCode),
        fetchPayload: () =>
          new Promise((resolve) => {
            resolveThird = resolve;
          }),
      },
    });

    assert.equal(retryStep2Controller.signal.aborted, true);
    const thirdController = refs.abortRef.current;
    assert.notEqual(thirdController, retryStep2Controller);

    resolveRetryStep2(makeSamplePayload({ total: 30, filtered_total: 30 }));
    assert.equal(await retryRace, 'aborted');
    assert.equal(refs.abortRef.current, thirdController);
    assert.deepEqual(supersededCommits, []);

    resolveThird(makeSamplePayload());
    assert.equal(await thirdRun, 'committed');
    assert.equal(refs.abortRef.current, null);
    assert.deepEqual(supersededCommits, ['ho-chi-minh']);
  });

  test('runChainBranchesInitialSyncEffect returns cleanup destructor that aborts StrictMode / prop-change fetches cleanly', async () => {
    const refs = {
      abortRef: { current: null as AbortController | null },
      mountedRef: { current: true },
    };
    const initialData = makeSamplePayload({
      total: 30,
      filtered_total: 30,
      provinces: [{ code: 'ho-chi-minh', count: 30 }],
      districts: [{ code: 'quan-1', province_code: 'ho-chi-minh', count: 30 }],
    });

    const signals: AbortSignal[] = [];
    const resolvers: Array<
      (p: ChainBranchesPayloadWithDisplayName | null) => void
    > = [];
    const commits: Array<string | null> = [];
    const syncCalls: number[] = [];

    const startEffect = () =>
      runChainBranchesInitialSyncEffect({
        abortRef: refs.abortRef,
        initialData,
        hasWindow: true,
        readSearch: () => '?province=ho-chi-minh&sort=expert_desc',
        syncUrl: () => {
          syncCalls.push(1);
        },
        onReset: () => {},
        onFetch: (next, pageSize) => {
          void runChainBranchesFetch({
            refs,
            chainSlug: 'highlands-coffee',
            next,
            requestPageSize: pageSize,
            callbacks: {
              setPendingRequest: () => {},
              setLoading: () => {},
              setError: () => {},
              onCommit: ({ provinceCode }) => commits.push(provinceCode),
              fetchPayload: (_url, signal) => {
                signals.push(signal);
                return new Promise((resolve) => {
                  resolvers.push(resolve);
                });
              },
            },
          });
        },
      });

    // StrictMode mount #1
    const cleanup1 = startEffect();
    assert.equal(signals.length, 1);
    assert.equal(signals[0]!.aborted, false);
    assert.ok(refs.abortRef.current instanceof AbortController);

    // StrictMode simulated cleanup must abort mount #1 fetch and clear abortRef.
    cleanup1();
    assert.equal(signals[0]!.aborted, true);
    assert.equal(refs.abortRef.current, null);

    // StrictMode mount #2 starts fresh fetch.
    const cleanup2 = startEffect();
    assert.equal(signals.length, 2);
    assert.equal(signals[1]!.aborted, false);

    // Late resolution of mount #1 fetch is ignored; mount #2 commits cleanly.
    resolvers[0]!(makeSamplePayload());
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.deepEqual(commits, []);

    resolvers[1]!(makeSamplePayload());
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.deepEqual(commits, ['ho-chi-minh']);
    assert.equal(refs.abortRef.current, null);

    cleanup2();
    assert.equal(syncCalls.length, 2);

    // Direct abortActiveChainBranchesRequest swallows throwing abort() implementations safely.
    const throwingAbortRef = {
      current: {
        abort() {
          throw new Error('custom abort throw');
        },
      } as unknown as AbortController,
    };
    assert.doesNotThrow(() =>
      abortActiveChainBranchesRequest(throwingAbortRef)
    );
    assert.equal(throwingAbortRef.current, null);
  });
});
