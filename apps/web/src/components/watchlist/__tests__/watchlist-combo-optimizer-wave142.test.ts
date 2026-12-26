import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { afterEach, describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { NextIntlClientProvider } from 'next-intl';
import {
  AppRouterContext,
  type AppRouterInstance,
} from 'next/dist/shared/lib/app-router-context.shared-runtime';
import enMessages from '../../../../locales/en.json';
import { pickClientMessages } from '../../../lib/client-messages';
import WatchlistComboOptimizer, {
  MAX_COMBO_CART_RESPONSE_BYTES,
  fetchComboCartPlan,
  parseComboCartApiEnvelope,
  parseComboCartApiPayload,
  resolveComboCatchErrorKey,
  resolveComboHttpErrorKey,
  startComboCartPlanFetch,
  type ComboCartApiPayload,
  type ComboFetchErrorKey,
} from '../WatchlistComboOptimizer';

const optimizerPath = fileURLToPath(
  new URL('../WatchlistComboOptimizer.tsx', import.meta.url)
);
const selfTestPath = fileURLToPath(import.meta.url);

const mockRouter: AppRouterInstance = {
  back: () => {},
  forward: () => {},
  refresh: () => {},
  push: () => {},
  replace: () => {},
  prefetch: () => {},
  bfcacheId: 'test-wave142',
};

const IntlProvider = NextIntlClientProvider as React.ComponentType<{
  locale: string;
  messages: Record<string, unknown>;
  timeZone: string;
  children?: React.ReactNode;
}>;

function createDeferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function makeValidPayload(
  overrides?: Partial<ComboCartApiPayload>
): ComboCartApiPayload {
  return {
    query: {
      items: ['iphone-16', 'airpods-pro-2'],
      officialOnly: false,
      minTrust: 80,
      maxStores: 3,
      shippingVnd: 30_000,
    },
    items: [
      {
        requestedSlug: 'iphone-16',
        resolvedSlug: 'iphone-16',
        itemSlug: 'iphone-16',
        masterProductId: 'mp-1',
        name: 'Apple iPhone 16',
        display_name: 'Apple iPhone 16',
        displayNames: {
          vi: 'Apple iPhone 16',
          en: 'Apple iPhone 16',
        },
        brand: 'Apple',
        categorySlug: 'smartphones',
        productHref: '/smartphones/iphone-16',
        sizeRequired: false,
        retiredVariant: false,
        found: true,
        offerCount: 2,
      },
      {
        requestedSlug: 'airpods-pro-2',
        resolvedSlug: 'airpods-pro-2',
        itemSlug: 'airpods-pro-2',
        masterProductId: 'mp-2',
        name: 'Apple AirPods Pro 2',
        brand: 'Apple',
        categorySlug: 'earbuds',
        productHref: '/earbuds/airpods-pro-2',
        sizeRequired: false,
        retiredVariant: false,
        found: true,
        offerCount: 2,
      },
    ],
    missingSlugs: [],
    singleStoreBest: {
      kind: 'single_store',
      distinctStoreCount: 1,
      itemsSubtotalVnd: 25_000_000,
      shippingVnd: 30_000,
      totalVnd: 25_030_000,
      allOfficial: true,
      avgTrustScore: 92,
      allocations: [
        {
          itemSlug: 'iphone-16',
          itemName: 'Apple iPhone 16',
          display_name: 'Apple iPhone 16',
          offerId: 'o1',
          offerTitle: 'iPhone 16 128GB',
          offerUrl: 'https://shopee.vn/product/1',
          platform: 'shopee',
          storeKey: 'store-1',
          merchantId: 'm1',
          merchantName: 'Apple Flagship Store',
          isOfficial: true,
          riskScore: 6,
          trustScore: 92,
          priceVnd: 20_000_000,
        },
      ],
      storeGroups: [
        {
          storeKey: 'store-1',
          merchantId: 'm1',
          merchantName: 'Apple Flagship Store',
          platform: 'shopee',
          isOfficial: true,
          riskScore: 6,
          trustScore: 92,
          itemCount: 1,
          itemsSubtotalVnd: 20_000_000,
          shippingVnd: 30_000,
          storeTotalVnd: 20_030_000,
          items: [
            {
              itemSlug: 'iphone-16',
              itemName: 'Apple iPhone 16',
              display_name: 'Apple iPhone 16',
              offerId: 'o1',
              offerTitle: 'iPhone 16 128GB',
              offerUrl: 'https://shopee.vn/product/1',
              platform: 'shopee',
              storeKey: 'store-1',
              merchantId: 'm1',
              merchantName: 'Apple Flagship Store',
              isOfficial: true,
              riskScore: 6,
              trustScore: 92,
              priceVnd: 20_000_000,
            },
          ],
          trustBadge: {
            verifiedSafe: true,
            badgeCode: 'verified_safe',
            reasons: ['dosafe_low_risk', 'official_store'],
            failedReasons: [],
            signals: {
              dosafeRiskScore: 5,
              reviewRiskScore: 8,
              combinedTrustScore: 92,
              isOfficial: true,
              offerCount: 12,
              activeFakeDiscountCount: 0,
            },
            storeKey: 'store-1',
            merchantId: 'm1',
            merchantName: 'Apple Flagship Store',
            platform: 'shopee',
            auditScope: 'merchant_wide',
            cartOfferCount: 1,
            cartFakeDiscountCount: 0,
          },
        },
      ],
    },
    multiStoreOptimal: null,
    savingsVsSingleStoreVnd: 0,
    savingsVsSingleStorePct: 0,
    cheapestPerItemSubtotalVnd: 25_000_000,
    uncoveredSlugs: [],
    merchantBadges: [],
    diagnostics: {
      itemCount: 2,
      maxStores: 3,
      minTrust: 80,
      officialOnly: false,
      shippingVndPerOrder: 30_000,
      searchNodesVisited: 4,
      maxSearchNodes: 50_000,
      nodeCapReached: false,
      candidateCapPerItem: 14,
      candidateTrimmed: false,
      searchComplete: true,
      itemDiagnostics: [],
    },
    ...overrides,
  };
}

function makeMockResponse(opts: {
  ok?: unknown;
  status?: unknown;
  type?: unknown;
  contentType?: string | null;
  contentLength?: string | null;
  omitHeaders?: boolean;
  textValue?: string;
  textFn?: () => Promise<string>;
  jsonValue?: unknown;
  jsonFn?: () => Promise<unknown>;
  includeText?: boolean;
  includeJson?: boolean;
  streamChunks?: Uint8Array[];
}) {
  let cancelCalls = 0;
  let textCalls = 0;
  let jsonCalls = 0;

  const headerMap = new Map<string, string>();
  if (opts.contentType !== undefined && opts.contentType !== null) {
    headerMap.set('content-type', opts.contentType);
  }
  if (opts.contentLength !== undefined && opts.contentLength !== null) {
    headerMap.set('content-length', opts.contentLength);
  }

  let body: unknown;
  if (opts.streamChunks) {
    let idx = 0;
    body = {
      cancel() {
        cancelCalls += 1;
        return Promise.resolve();
      },
      getReader() {
        return {
          async read() {
            if (idx >= opts.streamChunks!.length) {
              return { done: true, value: undefined };
            }
            const value = opts.streamChunks![idx]!;
            idx += 1;
            return { done: false, value };
          },
          cancel() {
            cancelCalls += 1;
            return Promise.resolve();
          },
          releaseLock() {},
        };
      },
    };
  } else {
    body = {
      cancel() {
        cancelCalls += 1;
        return Promise.resolve();
      },
    };
  }

  const response: Record<string, unknown> = {
    ok: 'ok' in opts ? opts.ok : true,
    status: 'status' in opts ? opts.status : 200,
    ...('type' in opts && opts.type !== undefined ? { type: opts.type } : {}),
    ...(opts.omitHeaders
      ? {}
      : {
          headers: {
            get: (name: string) => headerMap.get(name.toLowerCase()) ?? null,
          },
        }),
    body,
  };

  if (opts.includeText || opts.textValue !== undefined || opts.textFn) {
    response.text = async () => {
      textCalls += 1;
      if (opts.textFn) return opts.textFn();
      return opts.textValue ?? '';
    };
  }
  if (opts.includeJson !== false) {
    response.json = async () => {
      jsonCalls += 1;
      if (opts.jsonFn) return opts.jsonFn();
      return opts.jsonValue;
    };
  }

  return {
    response: response as unknown as Response,
    getCancelCalls: () => cancelCalls,
    getTextCalls: () => textCalls,
    getJsonCalls: () => jsonCalls,
  };
}

describe('WatchlistComboOptimizer Wave 142: status, opaque, and 204/205 guards', () => {
  const originalFetch = globalThis.fetch;

  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  test('rejects HTTP 204, 205, 1xx, 3xx, and malformed statuses without reading body and cancels stream', async () => {
    const validEnvelope = { ok: true, data: makeValidPayload() };
    const badStatuses: unknown[] = [
      204,
      205,
      304,
      100,
      102,
      301,
      302,
      307,
      0,
      -1,
      99,
      600,
      Number.NaN,
      Number.POSITIVE_INFINITY,
      200.5,
      '200',
      null,
      undefined,
    ];

    for (const status of badStatuses) {
      const mock = makeMockResponse({
        ok: true,
        status,
        contentType: 'application/json',
        textValue: JSON.stringify(validEnvelope),
        jsonValue: validEnvelope,
      });
      globalThis.fetch = (async () => mock.response) as typeof fetch;

      const controller = new AbortController();
      const outcome = await fetchComboCartPlan(
        '/api/v1/rate/combo-cart?items=iphone-16,airpods-pro-2',
        controller.signal
      );
      assert.deepEqual(
        outcome,
        { kind: 'http_error', errorKey: 'comboFetchError' },
        `status=${String(status)} must fail closed with comboFetchError`
      );
      assert.equal(
        mock.getCancelCalls(),
        1,
        `status=${String(status)} must cancel unread body`
      );
      assert.equal(mock.getTextCalls(), 0);
      assert.equal(mock.getJsonCalls(), 0);
    }
  });

  test('handles contradictory ok/status combinations and malformed ok values safely', async () => {
    const cases: Array<{
      ok: unknown;
      status: unknown;
      expected: ComboFetchErrorKey;
    }> = [
      { ok: true, status: 429, expected: 'comboRateLimitError' },
      { ok: true, status: 400, expected: 'comboInvalidRequestError' },
      { ok: false, status: 200, expected: 'comboFetchError' },
      { ok: 'true', status: 200, expected: 'comboFetchError' },
      { ok: 1, status: 200, expected: 'comboFetchError' },
    ];

    for (const c of cases) {
      const mock = makeMockResponse({
        ok: c.ok,
        status: c.status,
        contentType: 'application/json',
        jsonValue: { ok: true, data: makeValidPayload() },
      });
      globalThis.fetch = (async () => mock.response) as typeof fetch;

      const outcome = await fetchComboCartPlan(
        '/api/v1/rate/combo-cart?items=a,b',
        new AbortController().signal
      );
      assert.deepEqual(outcome, { kind: 'http_error', errorKey: c.expected });
      assert.equal(mock.getCancelCalls(), 1);
      assert.equal(mock.getJsonCalls(), 0);
    }
  });

  test('rejects opaque, opaqueredirect, error, and non-string res.type values while accepting basic/cors/default', async () => {
    const validEnvelope = { ok: true, data: makeValidPayload() };

    for (const badType of [
      'opaque',
      'opaqueredirect',
      'error',
      'OPAQUE',
      '  opaqueredirect ',
      '',
      'unknown',
      123,
      null,
      {},
    ]) {
      const mock = makeMockResponse({
        ok: true,
        status: 200,
        type: badType,
        contentType: 'application/json',
        textValue: JSON.stringify(validEnvelope),
      });
      globalThis.fetch = (async () => mock.response) as typeof fetch;

      const outcome = await fetchComboCartPlan(
        '/api/v1/rate/combo-cart?items=iphone-16,airpods-pro-2',
        new AbortController().signal
      );
      assert.deepEqual(
        outcome,
        { kind: 'http_error', errorKey: 'comboFetchError' },
        `type=${String(badType)} must fail closed`
      );
      assert.equal(mock.getCancelCalls(), 1);
      assert.equal(mock.getTextCalls(), 0);
    }

    for (const goodType of ['basic', 'cors', 'default', undefined]) {
      const mock = makeMockResponse({
        ok: true,
        status: 200,
        type: goodType,
        contentType: 'application/json; charset=utf-8',
        textValue: JSON.stringify(validEnvelope),
      });
      globalThis.fetch = (async () => mock.response) as typeof fetch;

      const outcome = await fetchComboCartPlan(
        '/api/v1/rate/combo-cart?items=iphone-16,airpods-pro-2',
        new AbortController().signal
      );
      assert.equal(outcome.kind, 'ok');
    }
  });

  test('resolveComboHttpErrorKey guards malformed status values safely', () => {
    assert.equal(resolveComboHttpErrorKey(429), 'comboRateLimitError');
    assert.equal(resolveComboHttpErrorKey(400), 'comboInvalidRequestError');
    assert.equal(resolveComboHttpErrorKey(204), 'comboFetchError');
    assert.equal(resolveComboHttpErrorKey(205), 'comboFetchError');
    assert.equal(resolveComboHttpErrorKey(Number.NaN), 'comboFetchError');
    assert.equal(
      resolveComboHttpErrorKey(Number.POSITIVE_INFINITY),
      'comboFetchError'
    );
    assert.equal(resolveComboHttpErrorKey(429.5), 'comboFetchError');
    assert.equal(
      resolveComboHttpErrorKey('429' as unknown as number),
      'comboFetchError'
    );
    assert.equal(
      resolveComboHttpErrorKey(null as unknown as number),
      'comboFetchError'
    );
  });
});

describe('WatchlistComboOptimizer Wave 142: non-object fetch returns & throwing response getters', () => {
  const originalFetch = globalThis.fetch;

  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  test('fails closed on non-object fetch() return values without throwing', async () => {
    const weirdReturns: unknown[] = [
      null,
      undefined,
      0,
      200,
      'ok',
      true,
      Symbol('res'),
      () => {},
      [],
    ];

    for (const val of weirdReturns) {
      globalThis.fetch = (async () => val) as unknown as typeof fetch;
      const outcome = await fetchComboCartPlan(
        '/api/v1/rate/combo-cart?items=a,b',
        new AbortController().signal
      );
      assert.deepEqual(
        outcome,
        { kind: 'http_error', errorKey: 'comboFetchError' },
        `non-object return ${String(val)} must fail closed`
      );
    }
  });

  test('guards throwing getters on res.ok, res.status, res.type, res.headers, res.headers.get, res.body, res.text, res.json', async () => {
    const makeThrowingRes = (prop: string) => {
      let cancelCalls = 0;
      const base: Record<string, unknown> = {
        ok: true,
        status: 200,
        type: 'basic',
        headers: {
          get: (name: string) =>
            name.toLowerCase() === 'content-type' ? 'application/json' : null,
        },
        body: {
          cancel() {
            cancelCalls += 1;
            return Promise.resolve();
          },
        },
        text: async () =>
          JSON.stringify({ ok: true, data: makeValidPayload() }),
      };

      if (prop === 'headers.get') {
        base.headers = {
          get() {
            throw new Error('headers.get exploded');
          },
        };
      } else {
        Object.defineProperty(base, prop, {
          get() {
            throw new Error(`getter ${prop} exploded`);
          },
          configurable: true,
        });
      }

      return {
        res: base as unknown as Response,
        getCancelCalls: () => cancelCalls,
      };
    };

    for (const prop of [
      'ok',
      'status',
      'type',
      'headers',
      'headers.get',
      'body',
      'text',
      'json',
    ]) {
      const { res, getCancelCalls } = makeThrowingRes(prop);
      globalThis.fetch = (async () => res) as typeof fetch;

      const outcome = await fetchComboCartPlan(
        '/api/v1/rate/combo-cart?items=a,b',
        new AbortController().signal
      );
      assert.deepEqual(
        outcome,
        { kind: 'http_error', errorKey: 'comboFetchError' },
        `throwing getter on ${prop} must fail closed`
      );
      if (prop !== 'body') {
        assert.equal(
          getCancelCalls(),
          1,
          `throwing getter on ${prop} must cancel unread body`
        );
      }
    }
  });
});

describe('WatchlistComboOptimizer Wave 142: Content-Type, Content-Length, and bounded body reads', () => {
  const originalFetch = globalThis.fetch;

  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  test('rejects missing headers, missing/non-JSON Content-Type, and hostile Content-Type headers', async () => {
    const validBody = JSON.stringify({ ok: true, data: makeValidPayload() });
    const badContentTypes: Array<string | null> = [
      null,
      '',
      'text/html; charset=utf-8',
      'text/plain',
      'application/javascript',
      'application/octet-stream',
      'application/json, text/html',
      'application/json\r\nX-Injected: 1',
      `application/json; p=${'\uD800'}`,
      `application/json; ${'a=1;'.repeat(200)}`,
    ];

    for (const ct of badContentTypes) {
      const mock = makeMockResponse({
        ok: true,
        status: 200,
        contentType: ct,
        textValue: validBody,
      });
      globalThis.fetch = (async () => mock.response) as typeof fetch;
      const outcome = await fetchComboCartPlan(
        '/api/v1/rate/combo-cart?items=a,b',
        new AbortController().signal
      );
      assert.deepEqual(
        outcome,
        { kind: 'http_error', errorKey: 'comboFetchError' },
        `content-type=${String(ct)} must be rejected`
      );
      assert.equal(mock.getCancelCalls(), 1);
      assert.equal(mock.getTextCalls(), 0);
    }

    const noHeadersMock = makeMockResponse({
      ok: true,
      status: 200,
      omitHeaders: true,
      textValue: validBody,
    });
    globalThis.fetch = (async () => noHeadersMock.response) as typeof fetch;
    const noHeadersOutcome = await fetchComboCartPlan(
      '/api/v1/rate/combo-cart?items=a,b',
      new AbortController().signal
    );
    assert.deepEqual(noHeadersOutcome, {
      kind: 'http_error',
      errorKey: 'comboFetchError',
    });
    assert.equal(noHeadersMock.getCancelCalls(), 1);
    assert.equal(noHeadersMock.getTextCalls(), 0);

    // Valid +json suffix and uppercase media type accepted
    for (const ct of [
      'application/json',
      'APPLICATION/JSON; charset=utf-8',
      'application/vnd.rate+json; charset=utf-8',
    ]) {
      const mock = makeMockResponse({
        ok: true,
        status: 200,
        contentType: ct,
        textValue: validBody,
      });
      globalThis.fetch = (async () => mock.response) as typeof fetch;
      const outcome = await fetchComboCartPlan(
        '/api/v1/rate/combo-cart?items=a,b',
        new AbortController().signal
      );
      assert.equal(outcome.kind, 'ok');
    }
  });

  test('rejects oversized or malformed Content-Length without reading body', async () => {
    const validBody = JSON.stringify({ ok: true, data: makeValidPayload() });
    const badLengths = [
      String(MAX_COMBO_CART_RESPONSE_BYTES + 1),
      '-1',
      '12.5',
      '0x10',
      '1e4',
      '100, 100',
      'NaN',
      '99999999999999999999999',
    ];

    for (const contentLength of badLengths) {
      const mock = makeMockResponse({
        ok: true,
        status: 200,
        contentType: 'application/json',
        contentLength,
        textValue: validBody,
      });
      globalThis.fetch = (async () => mock.response) as typeof fetch;

      const outcome = await fetchComboCartPlan(
        '/api/v1/rate/combo-cart?items=a,b',
        new AbortController().signal
      );
      assert.deepEqual(
        outcome,
        { kind: 'http_error', errorKey: 'comboFetchError' },
        `content-length=${contentLength} must fail closed`
      );
      assert.equal(mock.getCancelCalls(), 1);
      assert.equal(mock.getTextCalls(), 0);
    }
  });

  test('enforces byte limit on streaming ReadableStream bodies even when Content-Length is omitted or understated', async () => {
    const chunkA = new Uint8Array(MAX_COMBO_CART_RESPONSE_BYTES / 2 + 16).fill(
      0x61
    );
    const chunkB = new Uint8Array(MAX_COMBO_CART_RESPONSE_BYTES / 2 + 16).fill(
      0x62
    );

    const mock = makeMockResponse({
      ok: true,
      status: 200,
      contentType: 'application/json',
      contentLength: '64',
      streamChunks: [chunkA, chunkB],
    });
    globalThis.fetch = (async () => mock.response) as typeof fetch;

    const outcome = await fetchComboCartPlan(
      '/api/v1/rate/combo-cart?items=a,b',
      new AbortController().signal
    );
    assert.deepEqual(outcome, {
      kind: 'http_error',
      errorKey: 'comboFetchError',
    });
    assert.ok(mock.getCancelCalls() >= 1);
  });

  test('enforces UTF-8 byte limit on text() fallback including multi-byte UTF-8 payloads', async () => {
    // 3-byte UTF-8 character repeated so JS string .length <= MAX, but UTF-8 byteLength > MAX
    const charCount = Math.floor(MAX_COMBO_CART_RESPONSE_BYTES / 2);
    const multiByteString = JSON.stringify({
      ok: true,
      pad: '\u20AC'.repeat(charCount),
    });
    assert.ok(multiByteString.length <= MAX_COMBO_CART_RESPONSE_BYTES);
    assert.ok(
      new TextEncoder().encode(multiByteString).byteLength >
        MAX_COMBO_CART_RESPONSE_BYTES
    );

    const mock = makeMockResponse({
      ok: true,
      status: 200,
      contentType: 'application/json',
      textValue: multiByteString,
    });
    globalThis.fetch = (async () => mock.response) as typeof fetch;

    const outcome = await fetchComboCartPlan(
      '/api/v1/rate/combo-cart?items=a,b',
      new AbortController().signal
    );
    assert.deepEqual(outcome, {
      kind: 'http_error',
      errorKey: 'comboFetchError',
    });
    assert.equal(mock.getCancelCalls(), 1);
  });

  test('reads real Web Response with valid ComboCartApiPayload and renders SSR cleanly', async () => {
    const payload = makeValidPayload();
    globalThis.fetch = (async () =>
      new Response(JSON.stringify({ ok: true, data: payload }), {
        status: 200,
        headers: { 'content-type': 'application/json; charset=utf-8' },
      })) as typeof fetch;

    const outcome = await fetchComboCartPlan(
      '/api/v1/rate/combo-cart?items=iphone-16,airpods-pro-2',
      new AbortController().signal
    );
    assert.equal(outcome.kind, 'ok');
    if (outcome.kind !== 'ok') return;

    const messages = pickClientMessages(
      enMessages as unknown as Record<string, unknown>,
      'watchlist'
    );
    const html = renderToStaticMarkup(
      React.createElement(
        AppRouterContext.Provider,
        { value: mockRouter },
        React.createElement(
          IntlProvider,
          { locale: 'en', messages, timeZone: 'Asia/Ho_Chi_Minh' },
          React.createElement(WatchlistComboOptimizer, {
            watchedItems: [],
            catalogProducts: [],
            locale: 'en',
            initialSelectedSlugs: ['iphone-16', 'airpods-pro-2'],
            initialOptions: { shippingVnd: 30_000 },
            initialResult: outcome.data,
          })
        )
      )
    );
    assert.ok(html.includes('data-testid="combo-results"'));
    assert.ok(html.includes('Apple Flagship Store'));
  });
});

describe('WatchlistComboOptimizer Wave 142: JSON envelope & data shape validation', () => {
  const originalFetch = globalThis.fetch;

  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  test('rejects non-plain, polluted, inherited, getter-backed, and falsy envelopes', () => {
    const validData = makeValidPayload();
    const delegated = Object.create({ ok: true, data: validData });
    const revocable = Proxy.revocable({ ok: true, data: validData }, {});
    revocable.revoke();

    const getterEnvelope = {};
    Object.defineProperty(getterEnvelope, 'ok', {
      get() {
        return true;
      },
      enumerable: true,
    });
    Object.defineProperty(getterEnvelope, 'data', {
      value: validData,
      enumerable: true,
    });

    const protoPolluted = JSON.parse(
      `{"__proto__":{"polluted":true},"ok":true,"data":${JSON.stringify(validData)}}`
    ) as unknown;

    for (const bad of [
      null,
      undefined,
      'ok',
      123,
      true,
      [],
      new Date(),
      new Map(),
      delegated,
      revocable.proxy,
      getterEnvelope,
      protoPolluted,
      { ok: false, data: validData },
      { ok: 1, data: validData },
      { ok: 'true', data: validData },
      { data: validData },
      { ok: true },
      { ok: true, data: null },
    ]) {
      assert.equal(parseComboCartApiEnvelope(bad), null);
    }

    // Inherited Object.prototype.ok must not satisfy Object.hasOwn check
    (Object.prototype as Record<string, unknown>).ok = true;
    try {
      assert.equal(parseComboCartApiEnvelope({ data: validData }), null);
    } finally {
      delete (Object.prototype as Record<string, unknown>).ok;
    }
  });

  test('rejects malformed 200 json.data payloads that would crash React render', async () => {
    const valid = makeValidPayload();
    const sparseItems = new Array(2);
    sparseItems[0] = valid.items[0];

    const getterData = { ...valid } as Record<string, unknown>;
    Object.defineProperty(getterData, 'diagnostics', {
      get() {
        throw new Error('render crash');
      },
      enumerable: true,
    });

    const malformedPayloads: unknown[] = [
      // Missing or invalid diagnostics
      { ...valid, diagnostics: null },
      { ...valid, diagnostics: {} },
      {
        ...valid,
        diagnostics: { ...valid.diagnostics, searchComplete: 'true' },
      },
      // Missing or invalid missingSlugs / uncoveredSlugs
      { ...valid, missingSlugs: null },
      { ...valid, missingSlugs: [123] },
      { ...valid, uncoveredSlugs: 'iphone-16' },
      { ...valid, uncoveredSlugs: [null] },
      // Missing or invalid items
      { ...valid, items: null },
      { ...valid, items: [null] },
      { ...valid, items: [{ ...valid.items[0], requestedSlug: 42 }] },
      { ...valid, items: [{ ...valid.items[0], name: null }] },
      { ...valid, items: [{ ...valid.items[0], displayNames: 'invalid' }] },
      { ...valid, items: sparseItems },
      // Missing or invalid query
      { ...valid, query: null },
      { ...valid, query: { ...valid.query, items: 'iphone-16,airpods-pro-2' } },
      { ...valid, query: { ...valid.query, items: [123] } },
      { ...valid, query: { ...valid.query, minTrust: Number.NaN } },
      // Malformed plan cards
      {
        ...valid,
        singleStoreBest: { ...valid.singleStoreBest!, kind: 'multi_store' },
      },
      {
        ...valid,
        singleStoreBest: { ...valid.singleStoreBest!, storeGroups: null },
      },
      {
        ...valid,
        singleStoreBest: {
          ...valid.singleStoreBest!,
          storeGroups: [
            { ...valid.singleStoreBest!.storeGroups[0]!, items: null },
          ],
        },
      },
      {
        ...valid,
        singleStoreBest: {
          ...valid.singleStoreBest!,
          storeGroups: [
            { ...valid.singleStoreBest!.storeGroups[0]!, platform: 123 },
          ],
        },
      },
      {
        ...valid,
        singleStoreBest: {
          ...valid.singleStoreBest!,
          storeGroups: [
            { ...valid.singleStoreBest!.storeGroups[0]!, trustBadge: null },
          ],
        },
      },
      {
        ...valid,
        singleStoreBest: {
          ...valid.singleStoreBest!,
          storeGroups: [
            {
              ...valid.singleStoreBest!.storeGroups[0]!,
              items: [
                {
                  ...valid.singleStoreBest!.storeGroups[0]!.items[0]!,
                  itemSlug: null,
                },
              ],
            },
          ],
        },
      },
      // Non-finite savings
      { ...valid, savingsVsSingleStoreVnd: Number.NaN },
      { ...valid, savingsVsSingleStorePct: Number.POSITIVE_INFINITY },
      // Getter-backed diagnostics
      getterData,
    ];

    for (const badData of malformedPayloads) {
      assert.equal(parseComboCartApiPayload(badData), null);

      const mock = makeMockResponse({
        ok: true,
        status: 200,
        contentType: 'application/json',
        jsonValue: { ok: true, data: badData },
      });
      globalThis.fetch = (async () => mock.response) as typeof fetch;

      const outcome = await fetchComboCartPlan(
        '/api/v1/rate/combo-cart?items=iphone-16,airpods-pro-2',
        new AbortController().signal
      );
      assert.deepEqual(outcome, {
        kind: 'http_error',
        errorKey: 'comboFetchError',
      });
    }
  });
});

describe('WatchlistComboOptimizer Wave 142: resolveComboCatchErrorKey hardening', () => {
  test('never throws on revoked Proxies, throwing name getters, or hostile traps', () => {
    const revocable = Proxy.revocable({ name: 'AbortError' }, {});
    revocable.revoke();

    assert.equal(
      resolveComboCatchErrorKey(revocable.proxy, false),
      'comboFetchError'
    );
    assert.equal(resolveComboCatchErrorKey(revocable.proxy, true), null);

    const throwingGetterErr = Object.defineProperty({}, 'name', {
      get() {
        throw new Error('getter explosion');
      },
      enumerable: true,
    });
    assert.equal(
      resolveComboCatchErrorKey(throwingGetterErr, false),
      'comboFetchError'
    );
    assert.equal(resolveComboCatchErrorKey(throwingGetterErr, true), null);

    const throwingTrapProxy = new Proxy(
      {},
      {
        has() {
          throw new Error('has trap explosion');
        },
        get() {
          throw new Error('get trap explosion');
        },
      }
    );
    assert.equal(
      resolveComboCatchErrorKey(throwingTrapProxy, false),
      'comboFetchError'
    );

    function AbortError() {}
    assert.equal(
      resolveComboCatchErrorKey(AbortError, false),
      'comboFetchError'
    );

    assert.equal(
      resolveComboCatchErrorKey(
        new DOMException('Aborted', 'AbortError'),
        false
      ),
      null
    );
    assert.equal(resolveComboCatchErrorKey(null, false), 'comboFetchError');
    assert.equal(
      resolveComboCatchErrorKey(undefined, false),
      'comboFetchError'
    );
  });
});

describe('WatchlistComboOptimizer Wave 142: abort, unmount, and request-generation races', () => {
  const originalFetch = globalThis.fetch;

  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  test('returns aborted immediately without calling fetch when signal is already aborted', async () => {
    let fetchCalls = 0;
    globalThis.fetch = (async () => {
      fetchCalls += 1;
      return new Response('{}', {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }) as typeof fetch;

    const controller = new AbortController();
    controller.abort();
    const outcome = await fetchComboCartPlan(
      '/api/v1/rate/combo-cart?items=a,b',
      controller.signal
    );
    assert.deepEqual(outcome, { kind: 'aborted' });
    assert.equal(fetchCalls, 0);
  });

  test('unblocks hanging fetch on abort and cancels late-resolving response body', async () => {
    const deferredFetch = createDeferred<Response>();
    const lateMock = makeMockResponse({
      ok: true,
      status: 200,
      contentType: 'application/json',
      jsonValue: { ok: true, data: makeValidPayload() },
    });

    globalThis.fetch = (() => deferredFetch.promise) as typeof fetch;

    const controller = new AbortController();
    const planPromise = fetchComboCartPlan(
      '/api/v1/rate/combo-cart?items=a,b',
      controller.signal
    );
    controller.abort();

    const outcome = await planPromise;
    assert.deepEqual(outcome, { kind: 'aborted' });

    deferredFetch.resolve(lateMock.response);
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.equal(lateMock.getCancelCalls(), 1);
    assert.equal(lateMock.getJsonCalls(), 0);
  });

  test('unblocks stalled text() read on abort and cancels unread body', async () => {
    const stalledText = createDeferred<string>();
    const mock = makeMockResponse({
      ok: true,
      status: 200,
      contentType: 'application/json',
      textFn: () => stalledText.promise,
    });
    globalThis.fetch = (async () => mock.response) as typeof fetch;

    const controller = new AbortController();
    const planPromise = fetchComboCartPlan(
      '/api/v1/rate/combo-cart?items=a,b',
      controller.signal
    );
    await new Promise<void>((resolve) => setImmediate(resolve));
    controller.abort();

    const outcome = await planPromise;
    assert.deepEqual(outcome, { kind: 'aborted' });
    assert.equal(mock.getCancelCalls(), 1);
  });

  test('startComboCartPlanFetch prevents stale generations from overwriting newer state or clearing loading', async () => {
    const mountedRef = { current: true };
    const requestGenerationRef = { current: 1 };
    const loadingHistory: boolean[] = [];
    const errorHistory: Array<string | null> = [];
    const resultHistory: ComboCartApiPayload[] = [];

    const req1 =
      createDeferred<Awaited<ReturnType<typeof fetchComboCartPlan>>>();
    const req2 =
      createDeferred<Awaited<ReturnType<typeof fetchComboCartPlan>>>();

    const payload1 = makeValidPayload({ savingsVsSingleStoreVnd: 111_000 });
    const payload2 = makeValidPayload({ savingsVsSingleStoreVnd: 222_000 });

    const c1 = new AbortController();
    const p1 = startComboCartPlanFetch({
      requestUrl: '/api/v1/rate/combo-cart?items=a,b',
      generation: 1,
      requestGenerationRef,
      mountedRef,
      signal: c1.signal,
      setLoading: (next) => loadingHistory.push(next),
      setFetchError: (next) => errorHistory.push(next),
      setResult: (next) => resultHistory.push(next),
      translate: (key) => `tr:${key}`,
      fetchPlan: () => req1.promise,
    });

    // Newer generation starts before req1 finishes (even without aborting c1)
    requestGenerationRef.current = 2;
    const c2 = new AbortController();
    const p2 = startComboCartPlanFetch({
      requestUrl: '/api/v1/rate/combo-cart?items=a,c',
      generation: 2,
      requestGenerationRef,
      mountedRef,
      signal: c2.signal,
      setLoading: (next) => loadingHistory.push(next),
      setFetchError: (next) => errorHistory.push(next),
      setResult: (next) => resultHistory.push(next),
      translate: (key) => `tr:${key}`,
      fetchPlan: () => req2.promise,
    });

    // Stale req1 finishes first -> MUST NOT overwrite result or set loading=false
    req1.resolve({ kind: 'ok', data: payload1 });
    await p1;

    assert.deepEqual(resultHistory, []);
    assert.deepEqual(loadingHistory, [true, true]);

    // Active req2 finishes -> sets payload2 and clears loading
    req2.resolve({ kind: 'ok', data: payload2 });
    await p2;

    assert.deepEqual(resultHistory, [payload2]);
    assert.deepEqual(loadingHistory, [true, true, false]);
    assert.equal(errorHistory.at(-1), null);
  });

  test('startComboCartPlanFetch suppresses all state updates after unmount and survives throwing-getter rejections', async () => {
    // 1. Unmount while request is in flight -> zero late updates
    const mountedRef = { current: true };
    const requestGenerationRef = { current: 1 };
    const loadingHistory: boolean[] = [];
    const errorHistory: Array<string | null> = [];
    const resultHistory: ComboCartApiPayload[] = [];
    const deferred =
      createDeferred<Awaited<ReturnType<typeof fetchComboCartPlan>>>();

    const pUnmount = startComboCartPlanFetch({
      requestUrl: '/api/v1/rate/combo-cart?items=a,b',
      generation: 1,
      requestGenerationRef,
      mountedRef,
      signal: new AbortController().signal,
      setLoading: (next) => loadingHistory.push(next),
      setFetchError: (next) => errorHistory.push(next),
      setResult: (next) => resultHistory.push(next),
      translate: (key) => `tr:${key}`,
      fetchPlan: () => deferred.promise,
    });

    assert.deepEqual(loadingHistory, [true]);
    mountedRef.current = false;
    deferred.resolve({ kind: 'ok', data: makeValidPayload() });
    await pUnmount;

    assert.deepEqual(loadingHistory, [true]);
    assert.deepEqual(resultHistory, []);
    assert.deepEqual(errorHistory, [null]);

    // 2. Hostile throwing-getter error rejection produces translated fallback and clears loading cleanly
    const activeMounted = { current: true };
    const activeGen = { current: 1 };
    const activeLoading: boolean[] = [];
    const activeErrors: Array<string | null> = [];
    const revocableErr = Proxy.revocable({ name: 'TypeError' }, {});
    revocableErr.revoke();

    await startComboCartPlanFetch({
      requestUrl: '/api/v1/rate/combo-cart?items=a,b',
      generation: 1,
      requestGenerationRef: activeGen,
      mountedRef: activeMounted,
      signal: new AbortController().signal,
      setLoading: (next) => activeLoading.push(next),
      setFetchError: (next) => activeErrors.push(next),
      setResult: () => {},
      translate: (key) => `tr:${key}`,
      fetchPlan: () => Promise.reject(revocableErr.proxy),
    });

    assert.deepEqual(activeLoading, [true, false]);
    assert.deepEqual(activeErrors, [null, 'tr:comboFetchError']);
  });
});

describe('WatchlistComboOptimizer Wave 142: source hygiene & lifecycle guards', () => {
  test('contains zero em-dashes or en-dashes and wires mountedRef + requestGenerationRef', () => {
    const optimizerSrc = readFileSync(optimizerPath, 'utf8');
    const selfSrc = readFileSync(selfTestPath, 'utf8');

    for (const [name, src] of [
      ['WatchlistComboOptimizer.tsx', optimizerSrc],
      ['watchlist-combo-optimizer-wave142.test.ts', selfSrc],
    ] as const) {
      assert.doesNotMatch(
        src,
        /[\u2013\u2014]/,
        `${name} must contain zero em-dashes or en-dashes`
      );
    }

    assert.match(optimizerSrc, /\bmountedRef\b/);
    assert.match(optimizerSrc, /\brequestGenerationRef\b/);
    assert.match(optimizerSrc, /\bstartComboCartPlanFetch\(/);
    assert.match(optimizerSrc, /\bparseComboCartApiEnvelope\(/);
    assert.match(optimizerSrc, /\bMAX_COMBO_CART_RESPONSE_BYTES\b/);
  });
});
