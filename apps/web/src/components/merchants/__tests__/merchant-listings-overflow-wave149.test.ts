import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, it } from 'node:test';
import {
  MAX_MERCHANT_OVERFLOW_RESPONSE_BYTES,
  MAX_OVERFLOW_LISTINGS_ITEMS,
  MAX_OVERFLOW_PAGE_SIZE,
  MAX_OVERFLOW_TOTAL_PAGES,
  abortAllMerchantOverflowControllers,
  buildMerchantOverflowApiUrl,
  clampOverflowPage,
  computeOverflowTotalPages,
  invalidateMerchantOverflowEpoch,
  navigateMerchantOverflowPage,
  parseMerchantOverflowListingsEnvelope,
  readBoundedMerchantOverflowJson,
  sanitizeOverflowMerchantId,
  sanitizeOverflowPageSize,
  type ApiListingItem,
} from '../MerchantListingsOverflow';

const SRC_PATH = resolve(
  import.meta.dirname,
  '../MerchantListingsOverflow.tsx'
);

function makeTrackedStreamResponse(options: {
  status?: number;
  ok?: boolean;
  type?: ResponseType;
  redirected?: boolean;
  headers?: Record<string, string>;
  chunks?: ReadonlyArray<Uint8Array | unknown>;
  stallAtChunk?: number;
  throwOnGetReader?: boolean;
  throwOnReadAt?: number;
  throwOnCancel?: boolean;
  rejectOnCancel?: boolean;
  throwOnReleaseLock?: boolean;
}) {
  let bodyCancelCalls = 0;
  let readerCancelCalls = 0;
  let releaseLockCalls = 0;
  const chunks = options.chunks ?? [
    new TextEncoder().encode(
      JSON.stringify({ ok: true, data: { listings: [] } })
    ),
  ];
  let idx = 0;

  const reader = {
    read(): Promise<{ done: boolean; value?: unknown }> {
      if (options.throwOnReadAt === idx) {
        idx += 1;
        return Promise.reject(new Error('stream read boom'));
      }
      if (options.stallAtChunk === idx) {
        idx += 1;
        return new Promise(() => {
          // Intentionally never settles to simulate a stalled upstream stream.
        });
      }
      if (idx >= chunks.length) {
        return Promise.resolve({ done: true, value: undefined });
      }
      const value = chunks[idx];
      idx += 1;
      return Promise.resolve({ done: false, value });
    },
    cancel(): Promise<void> {
      readerCancelCalls += 1;
      if (options.throwOnCancel) {
        throw new Error('sync cancel failure');
      }
      if (options.rejectOnCancel) {
        return Promise.reject(new Error('async cancel failure'));
      }
      return Promise.resolve();
    },
    releaseLock(): void {
      releaseLockCalls += 1;
      if (options.throwOnReleaseLock) {
        throw new Error('releaseLock failure');
      }
    },
  };

  const body = {
    getReader() {
      if (options.throwOnGetReader) {
        throw new Error('getReader boom');
      }
      return reader;
    },
    cancel() {
      bodyCancelCalls += 1;
      return Promise.resolve();
    },
  };

  const hdrs = new Headers(
    options.headers ?? { 'content-type': 'application/json' }
  );

  const response = {
    ok: options.ok ?? true,
    status: options.status ?? 200,
    type: options.type ?? ('basic' as ResponseType),
    redirected: options.redirected ?? false,
    headers: hdrs,
    body,
  };

  return {
    response,
    getCounts: () => ({
      bodyCancelCalls,
      readerCancelCalls,
      releaseLockCalls,
    }),
  };
}

function createWave149Harness(
  fetchImpl: typeof fetch,
  overrides: {
    merchantId?: string;
    locale?: string;
    totalPages?: number;
    pageSize?: number;
    timeoutMs?: number;
    maxBytes?: number;
  } = {}
) {
  let page = 1;
  let loadingPage: number | null = null;
  let pages: Readonly<Record<number, readonly ApiListingItem[]>> = {};
  let failedPages: Readonly<Record<number, boolean>> = {};
  const inFlightPages = new Set<number>();
  const inFlightControllers = new Map<number, AbortController>();
  const mountedRef = { current: true };
  const epochRef = { current: 0 };
  let stateWriteCount = 0;

  const navigate = (
    nextPage: number,
    callOverrides: {
      merchantId?: string;
      locale?: string;
      totalPages?: number;
      pageSize?: number;
      timeoutMs?: number;
      maxBytes?: number;
      fetchImpl?: typeof fetch;
    } = {}
  ) =>
    navigateMerchantOverflowPage(nextPage, {
      merchantId: callOverrides.merchantId ?? overrides.merchantId ?? 'shop-1',
      locale: callOverrides.locale ?? overrides.locale ?? 'vi',
      totalPages: callOverrides.totalPages ?? overrides.totalPages ?? 4,
      pageSize: callOverrides.pageSize ?? overrides.pageSize ?? 10,
      pages,
      loadingPage,
      inFlightPages,
      inFlightControllers,
      mountedRef,
      epochRef,
      timeoutMs: callOverrides.timeoutMs ?? overrides.timeoutMs,
      maxBytes: callOverrides.maxBytes ?? overrides.maxBytes,
      setPage: (next) => {
        stateWriteCount += 1;
        page = next;
      },
      setLoadingPage: (updater) => {
        stateWriteCount += 1;
        loadingPage =
          typeof updater === 'function' ? updater(loadingPage) : updater;
      },
      setPages: (updater) => {
        stateWriteCount += 1;
        pages = updater(pages);
      },
      setFailedPages: (updater) => {
        stateWriteCount += 1;
        failedPages = updater(failedPages);
      },
      fetchImpl: callOverrides.fetchImpl ?? fetchImpl,
    });

  return {
    navigate,
    mountedRef,
    epochRef,
    inFlightPages,
    inFlightControllers,
    resetForContextChange: () => {
      invalidateMerchantOverflowEpoch({
        epochRef,
        inFlightControllers,
        inFlightPages,
      });
      page = 1;
      pages = {};
      loadingPage = null;
      failedPages = {};
    },
    getState: () => ({
      page,
      loadingPage,
      pages,
      failedPages,
      inFlightSize: inFlightPages.size,
      controllerCount: inFlightControllers.size,
      stateWriteCount,
    }),
  };
}

describe('MerchantListingsOverflow Wave 149 response bounds and status guards (DOS/Rate#5388)', () => {
  it('rejects HTTP 204 and 205 responses and cancels unread bodies', async () => {
    const real204 = new Response(null, { status: 204 });
    const real205 = new Response(null, { status: 205 });
    assert.deepEqual(await readBoundedMerchantOverflowJson(real204), {
      ok: false,
      reason: 'invalid_status',
      aborted: false,
    });
    assert.deepEqual(await readBoundedMerchantOverflowJson(real205), {
      ok: false,
      reason: 'invalid_status',
      aborted: false,
    });

    for (const status of [204, 205, 199, 302, 404, 500, 200.5, Number.NaN]) {
      const tracked = makeTrackedStreamResponse({ status, ok: true });
      const res = await readBoundedMerchantOverflowJson(tracked.response);
      assert.equal(res.ok, false);
      if (!res.ok) {
        assert.equal(res.reason, 'invalid_status');
      }
      assert.equal(tracked.getCounts().bodyCancelCalls, 1);
      assert.equal(tracked.getCounts().readerCancelCalls, 0);
    }
  });

  it('rejects non-ok, opaque, redirected, and non-object responses while cancelling unread bodies', async () => {
    for (const bad of [null, undefined, 'ok', 200, true]) {
      const res = await readBoundedMerchantOverflowJson(bad);
      assert.equal(res.ok, false);
      if (!res.ok) assert.equal(res.reason, 'invalid_response');
    }

    const nonOk = makeTrackedStreamResponse({ ok: false, status: 200 });
    assert.equal(
      (await readBoundedMerchantOverflowJson(nonOk.response)).ok,
      false
    );
    assert.equal(nonOk.getCounts().bodyCancelCalls, 1);

    for (const type of [
      'opaque',
      'opaqueredirect',
      'error',
    ] as ResponseType[]) {
      const tracked = makeTrackedStreamResponse({ type });
      const res = await readBoundedMerchantOverflowJson(tracked.response);
      assert.equal(res.ok, false);
      if (!res.ok) assert.equal(res.reason, 'invalid_response');
      assert.equal(tracked.getCounts().bodyCancelCalls, 1);
    }

    const redirected = makeTrackedStreamResponse({ redirected: true });
    const redRes = await readBoundedMerchantOverflowJson(redirected.response);
    assert.equal(redRes.ok, false);
    if (!redRes.ok) assert.equal(redRes.reason, 'invalid_response');
    assert.equal(redirected.getCounts().bodyCancelCalls, 1);
  });

  it('validates Content-Type and Content-Length strictly and cancels unread bodies on rejection', async () => {
    const badTypes = [
      'text/html',
      'text/plain; charset=utf-8',
      'application/octet-stream',
      'application/json, text/html',
      `application/json; x=${'a'.repeat(600)}`,
    ];
    for (const ct of badTypes) {
      const tracked = makeTrackedStreamResponse({
        headers: { 'content-type': ct },
      });
      const res = await readBoundedMerchantOverflowJson(tracked.response);
      assert.equal(res.ok, false);
      if (!res.ok) assert.equal(res.reason, 'invalid_content_type');
      assert.equal(tracked.getCounts().bodyCancelCalls, 1);
    }

    const badControlCt = {
      ok: true,
      status: 200,
      headers: {
        get(name: string) {
          return name === 'content-type'
            ? 'application/json\r\nX-Inject: 1'
            : null;
        },
      },
      body: {
        cancelCalls: 0,
        cancel() {
          this.cancelCalls += 1;
          return Promise.resolve();
        },
      },
    };
    const ctrlRes = await readBoundedMerchantOverflowJson(badControlCt);
    assert.equal(ctrlRes.ok, false);
    if (!ctrlRes.ok) assert.equal(ctrlRes.reason, 'invalid_content_type');
    assert.equal(badControlCt.body.cancelCalls, 1);

    const goodTypes = [
      'application/json',
      'application/json; charset=utf-8',
      'APPLICATION/VND.RATE+JSON; charset=utf-8',
      '',
    ];
    for (const ct of goodTypes) {
      const tracked = makeTrackedStreamResponse({
        headers: ct ? { 'content-type': ct } : {},
      });
      const res = await readBoundedMerchantOverflowJson(tracked.response);
      assert.equal(res.ok, true);
    }

    const badLengths = [
      '-1',
      '12.5',
      '0x10',
      '10, 10',
      '99999999999999999999',
      '1025',
    ];
    for (const cl of badLengths) {
      const tracked = makeTrackedStreamResponse({
        headers: { 'content-type': 'application/json', 'content-length': cl },
      });
      const res = await readBoundedMerchantOverflowJson(tracked.response, 1024);
      assert.equal(res.ok, false);
      if (!res.ok) assert.equal(res.reason, 'too_large');
      assert.equal(tracked.getCounts().bodyCancelCalls, 1);
    }
  });

  it('guards throwing response and header getters and revoked Proxies without throwing', async () => {
    let cancelCalls = 0;
    const throwingOk = {
      get ok() {
        throw new Error('ok getter boom');
      },
      body: {
        cancel() {
          cancelCalls += 1;
          return Promise.resolve();
        },
      },
    };
    assert.deepEqual(await readBoundedMerchantOverflowJson(throwingOk), {
      ok: false,
      reason: 'invalid_response',
      aborted: false,
    });
    assert.equal(cancelCalls, 1);

    let headerCancelCalls = 0;
    const throwingHeaders = {
      ok: true,
      status: 200,
      headers: {
        get() {
          throw new Error('headers.get boom');
        },
      },
      body: {
        cancel() {
          headerCancelCalls += 1;
          return Promise.resolve();
        },
      },
    };
    assert.deepEqual(await readBoundedMerchantOverflowJson(throwingHeaders), {
      ok: false,
      reason: 'invalid_content_type',
      aborted: false,
    });
    assert.equal(headerCancelCalls, 1);

    const { proxy, revoke } = Proxy.revocable({}, {});
    revoke();
    assert.deepEqual(await readBoundedMerchantOverflowJson(proxy), {
      ok: false,
      reason: 'invalid_response',
      aborted: false,
    });
  });

  it('streams multi-chunk UTF-8 JSON within bounds, enforces streaming byte caps, and tears down readers safely', async () => {
    // Split a 3-byte Vietnamese UTF-8 character across chunk boundary.
    const fullBytes = new TextEncoder().encode(
      JSON.stringify({
        ok: true,
        data: { listings: [{ id: '1', title: 'Điện thoại' }] },
      })
    );
    const eWithDotLead = fullBytes.indexOf(0xe1);
    assert.ok(eWithDotLead > 0, 'expected 3-byte UTF-8 lead byte 0xe1');
    const splitPoint = eWithDotLead + 1;
    assert.equal(
      (fullBytes[splitPoint]! & 0xc0) === 0x80,
      true,
      'splitPoint must land on a UTF-8 continuation byte'
    );
    const validStream = makeTrackedStreamResponse({
      chunks: [fullBytes.slice(0, splitPoint), fullBytes.slice(splitPoint)],
    });
    const okRes = await readBoundedMerchantOverflowJson(
      validStream.response,
      fullBytes.byteLength
    );
    assert.equal(okRes.ok, true);
    if (okRes.ok) {
      assert.deepEqual(okRes.value, {
        ok: true,
        data: { listings: [{ id: '1', title: 'Điện thoại' }] },
      });
    }
    assert.equal(validStream.getCounts().releaseLockCalls, 1);
    assert.equal(validStream.getCounts().readerCancelCalls, 0);

    // Understated Content-Length but streaming payload exceeds maxBytes.
    const oversized = makeTrackedStreamResponse({
      headers: { 'content-type': 'application/json', 'content-length': '10' },
      chunks: [new Uint8Array(64).fill(97), new Uint8Array(64).fill(98)],
      rejectOnCancel: true,
      throwOnReleaseLock: true,
    });
    const tooLarge = await readBoundedMerchantOverflowJson(
      oversized.response,
      100
    );
    assert.deepEqual(tooLarge, {
      ok: false,
      reason: 'too_large',
      aborted: false,
    });
    assert.equal(oversized.getCounts().readerCancelCalls, 1);
    assert.equal(oversized.getCounts().releaseLockCalls, 1);

    // Non-Uint8Array chunk fails closed and cleans up reader.
    const badChunk = makeTrackedStreamResponse({
      chunks: ['not-a-uint8array'],
      throwOnCancel: true,
    });
    assert.deepEqual(await readBoundedMerchantOverflowJson(badChunk.response), {
      ok: false,
      reason: 'stream_error',
      aborted: false,
    });
    assert.equal(badChunk.getCounts().readerCancelCalls, 1);
    assert.equal(badChunk.getCounts().releaseLockCalls, 1);

    // Empty stream fails as invalid_json and releases lock.
    const emptyStream = makeTrackedStreamResponse({ chunks: [] });
    assert.deepEqual(
      await readBoundedMerchantOverflowJson(emptyStream.response),
      {
        ok: false,
        reason: 'invalid_json',
        aborted: false,
      }
    );
    assert.equal(emptyStream.getCounts().releaseLockCalls, 1);

    // getReader() throwing cleans up unread response body.
    const brokenGetReader = makeTrackedStreamResponse({
      throwOnGetReader: true,
    });
    assert.deepEqual(
      await readBoundedMerchantOverflowJson(brokenGetReader.response),
      {
        ok: false,
        reason: 'stream_error',
        aborted: false,
      }
    );
    assert.equal(brokenGetReader.getCounts().bodyCancelCalls, 1);
  });

  it('aborts stalled streams immediately on signal abort and enforces UTF-8 byte caps on text()/json() fallbacks', async () => {
    const controller = new AbortController();
    const stalled = makeTrackedStreamResponse({
      chunks: [new TextEncoder().encode('{"ok":')],
      stallAtChunk: 1,
    });
    const pending = readBoundedMerchantOverflowJson(
      stalled.response,
      MAX_MERCHANT_OVERFLOW_RESPONSE_BYTES,
      controller.signal
    );
    queueMicrotask(() => controller.abort());
    assert.deepEqual(await pending, {
      ok: false,
      reason: 'aborted',
      aborted: true,
    });
    assert.equal(stalled.getCounts().readerCancelCalls, 1);
    assert.equal(stalled.getCounts().releaseLockCalls, 1);

    // Multi-byte UTF-8 text() fallback: UTF-16 length <= 24, UTF-8 byteLength > 24.
    const multiByteText = JSON.stringify({ t: 'điện thoại ₫₫₫' });
    assert.ok(multiByteText.length <= 24);
    assert.ok(new TextEncoder().encode(multiByteText).byteLength > 24);
    const textFallbackRes = {
      ok: true,
      status: 200,
      headers: new Headers({ 'content-type': 'application/json' }),
      body: null,
      text: async () => multiByteText,
    };
    assert.deepEqual(
      await readBoundedMerchantOverflowJson(textFallbackRes, 24),
      {
        ok: false,
        reason: 'too_large',
        aborted: false,
      }
    );

    // Minimal legacy json() mock accepted within bounds and rejected when oversized or circular.
    const minimalOk = {
      ok: true,
      json: async () => ({ ok: true, data: { listings: [] } }),
    };
    const minResult = await readBoundedMerchantOverflowJson(minimalOk, 1024);
    assert.equal(minResult.ok, true);

    const minimalHuge = {
      ok: true,
      json: async () => ({ ok: true, data: { pad: 'đ'.repeat(30) } }),
    };
    assert.deepEqual(await readBoundedMerchantOverflowJson(minimalHuge, 40), {
      ok: false,
      reason: 'too_large',
      aborted: false,
    });

    const circular: Record<string, unknown> = {};
    circular.self = circular;
    const minimalCircular = {
      ok: true,
      json: async () => circular,
    };
    assert.deepEqual(
      await readBoundedMerchantOverflowJson(minimalCircular, 1024),
      {
        ok: false,
        reason: 'invalid_json',
        aborted: false,
      }
    );
  });
});

describe('MerchantListingsOverflow Wave 149 envelope validation and clamping (DOS/Rate#5388)', () => {
  it('enforces strict plain-record { ok: true, data: { listings: [...] } } and rejects prototype pollution', () => {
    const nullProtoEnvelope = Object.create(null) as Record<string, unknown>;
    const nullProtoData = Object.create(null) as Record<string, unknown>;
    const nullProtoItem = Object.create(null) as Record<string, unknown>;
    nullProtoItem.id = 'item-1\u0000\uD800';
    nullProtoItem.title = '  Phone\t\nPro \uD800 ';
    nullProtoItem.price_current = -0;
    nullProtoItem.url = 'https://shopee.vn/item-1';
    nullProtoData.listings = [nullProtoItem];
    nullProtoEnvelope.ok = true;
    nullProtoEnvelope.data = nullProtoData;

    const parsed = parseMerchantOverflowListingsEnvelope(nullProtoEnvelope);
    assert.deepEqual(parsed, [
      {
        id: 'item-1',
        title: 'Phone Pro',
        price_current: 0,
        url: 'https://shopee.vn/item-1',
      },
    ]);

    // Unsafe URLs and non-finite prices are neutralized on valid rows.
    const sanitizedRow = parseMerchantOverflowListingsEnvelope({
      ok: true,
      data: {
        listings: [
          {
            id: 'item-2',
            title: 'Laptop',
            price_current: Number.POSITIVE_INFINITY,
            url: 'javascript:alert(1)',
          },
          {
            id: 'item-3',
            title: 'Private Link',
            price_current: 5_000_000,
            url: 'http://127.0.0.1/admin',
          },
        ],
      },
    });
    assert.deepEqual(sanitizedRow, [
      { id: 'item-2', title: 'Laptop', price_current: null, url: null },
      {
        id: 'item-3',
        title: 'Private Link',
        price_current: 5_000_000,
        url: null,
      },
    ]);

    // Rejects missing ok, ok: false, non-boolean ok, non-plain objects, polluted keys, sparse arrays, oversized arrays.
    const delegated = Object.create({ ok: true, data: { listings: [] } });
    const sparse: unknown[] = [];
    sparse[1] = { id: 'a', title: 'A' };
    const oversizedListings = Array.from(
      { length: MAX_OVERFLOW_LISTINGS_ITEMS + 1 },
      (_, i) => ({ id: `i-${i}`, title: `T ${i}` })
    );
    const throwingItem = {
      get title() {
        throw new Error('getter boom');
      },
    };
    const invalidCases: unknown[] = [
      null,
      'string',
      [],
      new Date(),
      delegated,
      { data: { listings: [] } },
      { ok: false, data: { listings: [] } },
      { ok: 'true', data: { listings: [] } },
      { ok: 1, data: { listings: [] } },
      { ok: true, data: null },
      { ok: true, data: [] },
      { ok: true, data: {} },
      { ok: true, data: { listings: null } },
      { ok: true, data: { listings: 'bad' } },
      { ok: true, data: { listings: [null] } },
      { ok: true, data: { listings: [new Date()] } },
      { ok: true, data: { listings: sparse } },
      { ok: true, data: { listings: oversizedListings } },
      { ok: true, data: { listings: [throwingItem] } },
      JSON.parse(
        '{"__proto__":{"polluted":1},"ok":true,"data":{"listings":[]}}'
      ),
      JSON.parse(
        '{"ok":true,"data":{"__proto__":{"polluted":1},"listings":[]}}'
      ),
      JSON.parse(
        '{"ok":true,"data":{"listings":[{"__proto__":{"polluted":1},"id":"1"}]}}'
      ),
      { constructor: {}, ok: true, data: { listings: [] } },
      { ok: true, data: { prototype: {}, listings: [] } },
      { __PROTO__: {}, ok: true, data: { listings: [] } },
    ];
    for (const bad of invalidCases) {
      assert.equal(parseMerchantOverflowListingsEnvelope(bad), null);
    }
  });

  it('clamps finite pages/sizes safely and validates merchantId/URL construction', () => {
    assert.equal(sanitizeOverflowPageSize(10), 10);
    assert.equal(sanitizeOverflowPageSize(10.9), 10);
    assert.equal(sanitizeOverflowPageSize(0), 10);
    assert.equal(sanitizeOverflowPageSize(-5), 10);
    assert.equal(sanitizeOverflowPageSize(Number.NaN), 10);
    assert.equal(sanitizeOverflowPageSize(Number.POSITIVE_INFINITY), 10);
    assert.equal(sanitizeOverflowPageSize(999), MAX_OVERFLOW_PAGE_SIZE);

    assert.equal(computeOverflowTotalPages(24, 10), 3);
    assert.equal(computeOverflowTotalPages(0, 10), 1);
    assert.equal(computeOverflowTotalPages(-5, 10), 1);
    assert.equal(computeOverflowTotalPages(Number.NaN, 10), 1);
    assert.equal(computeOverflowTotalPages(Number.POSITIVE_INFINITY, 10), 1);
    assert.equal(computeOverflowTotalPages(24, 0), 3);
    assert.equal(
      computeOverflowTotalPages(10_000_000, 10),
      MAX_OVERFLOW_TOTAL_PAGES
    );

    assert.equal(clampOverflowPage(2, 5), 2);
    assert.equal(clampOverflowPage(2.8, 5), 2);
    assert.equal(clampOverflowPage(0, 5), 1);
    assert.equal(clampOverflowPage(-3, 5), 1);
    assert.equal(clampOverflowPage(99, 5), 5);
    assert.equal(clampOverflowPage(Number.NaN, 5), 1);
    assert.equal(clampOverflowPage(Number.POSITIVE_INFINITY, 5), 1);
    assert.equal(clampOverflowPage(2, Number.NaN), 1);

    assert.equal(sanitizeOverflowMerchantId('shop_1.abc-2'), 'shop_1.abc-2');
    for (const badId of [
      '',
      '   ',
      '.',
      '..',
      '../etc',
      'shop/1',
      'shop?a=1',
      'shop#1',
      '__proto__',
      'constructor',
      'prototype',
      'shop\u00001',
      'shop\uD800',
      'a'.repeat(121),
    ]) {
      assert.equal(sanitizeOverflowMerchantId(badId), null);
      assert.equal(buildMerchantOverflowApiUrl(badId, 'vi', 10, 10), null);
    }

    assert.equal(
      buildMerchantOverflowApiUrl('shop-1', 'en', 10, 10),
      '/api/v1/rate/merchants/shop-1?locale=en&offset=10&limit=10'
    );
    assert.equal(buildMerchantOverflowApiUrl('shop-1', 'vi', -1, 10), null);
    assert.equal(
      buildMerchantOverflowApiUrl('shop-1', 'vi', Number.NaN, 10),
      null
    );
  });
});

describe('MerchantListingsOverflow Wave 149 aborts, timeouts, unmount, and races (DOS/Rate#5388)', () => {
  it('aborts stalled requests on timeout, cancels late response bodies, and recovers on retry', async () => {
    let attempt = 0;
    let firstSignal: AbortSignal | undefined;
    let resolveLateFirst!: (res: Response) => void;
    let lateBodyCancelCalls = 0;

    const harness = createWave149Harness(
      async (_input, init) => {
        attempt += 1;
        assert.equal(init?.redirect, 'error');
        assert.ok(init?.signal instanceof AbortSignal);
        if (attempt === 1) {
          firstSignal = init.signal;
          return new Promise<Response>((resolvePromise) => {
            resolveLateFirst = resolvePromise;
          });
        }
        return new Response(
          JSON.stringify({
            ok: true,
            data: {
              listings: [
                {
                  id: 'item-21',
                  title: 'After Timeout',
                  price_current: 500_000,
                },
              ],
            },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        );
      },
      { timeoutMs: 25 }
    );

    const timedOut = await harness.navigate(2);
    assert.equal(timedOut, 'failed');
    assert.equal(firstSignal?.aborted, true);
    assert.equal(harness.getState().failedPages[2], true);
    assert.equal(harness.getState().loadingPage, null);
    assert.equal(harness.getState().inFlightSize, 0);
    assert.equal(harness.getState().controllerCount, 0);

    // Late response settling after timeout must have its unread body cancelled.
    resolveLateFirst({
      ok: true,
      status: 200,
      headers: new Headers({ 'content-type': 'application/json' }),
      body: {
        cancel() {
          lateBodyCancelCalls += 1;
          return Promise.resolve();
        },
      },
    } as unknown as Response);
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(lateBodyCancelCalls, 1);

    // Retry succeeds cleanly and clears failedPages[2].
    assert.equal(await harness.navigate(2), 'loaded');
    assert.equal(harness.getState().failedPages[2], undefined);
    assert.equal(harness.getState().pages[2]?.[0]?.title, 'After Timeout');
    assert.equal(harness.getState().inFlightSize, 0);
    assert.equal(harness.getState().controllerCount, 0);
  });

  it('suppresses all state updates after unmount and cancels late responses', async () => {
    let resolveFetch!: (res: Response) => void;
    let capturedSignal: AbortSignal | undefined;
    let lateCancelCalls = 0;

    const harness = createWave149Harness(async (_input, init) => {
      capturedSignal = init?.signal ?? undefined;
      return new Promise<Response>((resolvePromise) => {
        resolveFetch = resolvePromise;
      });
    });

    const inFlight = harness.navigate(2);
    assert.equal(harness.getState().controllerCount, 1);
    const writesBeforeUnmount = harness.getState().stateWriteCount;

    // Simulate component unmount.
    harness.mountedRef.current = false;
    abortAllMerchantOverflowControllers(harness.inFlightControllers);

    assert.equal(capturedSignal?.aborted, true);
    assert.equal(await inFlight, 'aborted');
    assert.equal(harness.getState().stateWriteCount, writesBeforeUnmount);

    // Late response after unmount is cancelled with zero extra state writes.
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
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(lateCancelCalls, 1);
    assert.equal(harness.getState().stateWriteCount, writesBeforeUnmount);

    // Navigating after unmount is a no-op returning 'aborted'.
    assert.equal(await harness.navigate(3), 'aborted');
    assert.equal(harness.getState().stateWriteCount, writesBeforeUnmount);
  });

  it('invalidates in-flight requests across merchantId/locale/pageSize epoch changes without colliding with new epoch slots', async () => {
    let resolveOldPage2!: (res: Response) => void;
    let resolveNewPage2!: (res: Response) => void;
    let oldSignal: AbortSignal | undefined;
    let callCount = 0;

    const harness = createWave149Harness(async (input, init) => {
      callCount += 1;
      const url = String(input);
      if (callCount === 1) {
        assert.match(url, /\/merchants\/shop-old\?/);
        oldSignal = init?.signal ?? undefined;
        return new Promise<Response>((resolvePromise) => {
          resolveOldPage2 = resolvePromise;
        });
      }
      assert.match(url, /\/merchants\/shop-new\?/);
      return new Promise<Response>((resolvePromise) => {
        resolveNewPage2 = resolvePromise;
      });
    });

    const oldReq = harness.navigate(2, { merchantId: 'shop-old' });
    assert.equal(harness.getState().controllerCount, 1);

    // Switch merchantId -> epoch bumps, old controller aborts, state resets.
    harness.resetForContextChange();
    assert.equal(oldSignal?.aborted, true);
    assert.equal(harness.getState().page, 1);
    assert.equal(harness.getState().inFlightSize, 0);

    // Immediately start page 2 fetch for the new merchant while old promise settles.
    const newReq = harness.navigate(2, { merchantId: 'shop-new' });
    assert.equal(harness.getState().inFlightSize, 1);
    assert.equal(harness.getState().controllerCount, 1);

    resolveOldPage2(
      new Response(
        JSON.stringify({
          ok: true,
          data: { listings: [{ id: 'old-1', title: 'Stale Old Merchant' }] },
        }),
        { status: 200, headers: { 'content-type': 'application/json' } }
      )
    );
    assert.equal(await oldReq, 'aborted');

    // Old request's finally must NOT clear the new epoch's in-flight slot or loadingPage.
    assert.equal(harness.getState().loadingPage, 2);
    assert.equal(harness.getState().inFlightSize, 1);
    assert.equal(harness.getState().controllerCount, 1);
    assert.equal(Object.hasOwn(harness.getState().pages, 2), false);

    resolveNewPage2(
      new Response(
        JSON.stringify({
          ok: true,
          data: { listings: [{ id: 'new-1', title: 'Fresh New Merchant' }] },
        }),
        { status: 200, headers: { 'content-type': 'application/json' } }
      )
    );
    assert.equal(await newReq, 'loaded');
    assert.equal(harness.getState().pages[2]?.[0]?.title, 'Fresh New Merchant');
    assert.equal(harness.getState().loadingPage, null);
    assert.equal(harness.getState().inFlightSize, 0);
    assert.equal(harness.getState().controllerCount, 0);
  });

  it('handles concurrent multi-page clicks without loadingPage or retry state collisions', async () => {
    let resolvePage2!: (res: Response) => void;
    let resolvePage3!: (res: Response) => void;

    const harness = createWave149Harness(async (input) => {
      const url = String(input);
      if (url.includes('offset=10')) {
        return new Promise<Response>((resolvePromise) => {
          resolvePage2 = resolvePromise;
        });
      }
      return new Promise<Response>((resolvePromise) => {
        resolvePage3 = resolvePromise;
      });
    });

    const p2 = harness.navigate(2);
    assert.equal(harness.getState().page, 2);
    assert.equal(harness.getState().loadingPage, 2);

    const p3 = harness.navigate(3);
    assert.equal(harness.getState().page, 3);
    assert.equal(harness.getState().loadingPage, 3);
    assert.equal(harness.getState().inFlightSize, 2);
    assert.equal(harness.getState().controllerCount, 2);

    // Page 2 fails (HTTP 204) while user is waiting on page 3: must NOT clear loadingPage 3!
    resolvePage2(new Response(null, { status: 204 }));
    assert.equal(await p2, 'failed');
    assert.equal(harness.getState().failedPages[2], true);
    assert.equal(harness.getState().loadingPage, 3);
    assert.equal(harness.getState().inFlightSize, 1);

    // Page 3 succeeds and clears loadingPage.
    resolvePage3(
      new Response(
        JSON.stringify({
          ok: true,
          data: { listings: [{ id: 'p3-1', title: 'Page 3 Item' }] },
        }),
        { status: 200, headers: { 'content-type': 'application/json' } }
      )
    );
    assert.equal(await p3, 'loaded');
    assert.equal(harness.getState().loadingPage, null);
    assert.equal(harness.getState().pages[3]?.[0]?.title, 'Page 3 Item');
    assert.equal(harness.getState().failedPages[2], true);

    // Non-finite nextPage clamps safely to SSR page 1 without fetching.
    assert.equal(await harness.navigate(Number.NaN), 'cached');
    assert.equal(harness.getState().page, 1);

    // Invalid merchantId fails closed without invoking fetch.
    let called = false;
    const badMerchantResult = await harness.navigate(2, {
      merchantId: '../evil',
      fetchImpl: async () => {
        called = true;
        return new Response('{}', { status: 200 });
      },
    });
    assert.equal(badMerchantResult, 'failed');
    assert.equal(called, false);
    assert.equal(harness.getState().failedPages[2], true);
  });

  it('wires mount/epoch cleanup before early return and contains zero Unicode em/en dashes', () => {
    const src = readFileSync(SRC_PATH, 'utf8');
    assert.equal(/[\u2013\u2014]|&[mn]dash;/i.test(src), false);
    const earlyReturnIdx = src.indexOf('if (totalPages <= 1) return null;');
    const lastUseEffectIdx = src.lastIndexOf('useEffect(');
    assert.ok(earlyReturnIdx > 0, 'expected early return for totalPages <= 1');
    assert.ok(
      lastUseEffectIdx > 0 && lastUseEffectIdx < earlyReturnIdx,
      'all useEffect hooks must run before conditional early return'
    );
    assert.ok(src.includes('invalidateMerchantOverflowEpoch'));
    assert.ok(src.includes('cancelUnreadResponseBody'));
    assert.ok(src.includes('cancelStreamReaderBestEffort'));
    assert.ok(src.includes('releaseStreamReaderLockBestEffort'));
  });
});
