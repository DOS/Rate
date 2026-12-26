import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import type {
  SavedShoppingIntent,
  ShoppingIntentCriteria,
  ShoppingIntentMatchItem,
  ShoppingIntentMatchPayload,
  ShoppingIntentParsePayload,
} from '@/lib/shopping-intent-types';
import {
  MAX_SHOPPING_INTENT_RESPONSE_BYTES,
  executeShoppingIntentBatchCheck,
  fetchShoppingIntentMatch,
  fetchShoppingIntentParse,
  promoteShoppingIntentMatchToWatchlist,
} from '../ShoppingIntentPanel';
import { SHOPPING_INTENT_STORAGE_KEY } from '../shopping-intent-store';

const panelPath = fileURLToPath(
  new URL('../ShoppingIntentPanel.tsx', import.meta.url)
);
const selfTestPath = fileURLToPath(import.meta.url);

function createDeferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function makeCriteria(
  overrides: Partial<ShoppingIntentCriteria> = {}
): ShoppingIntentCriteria {
  return {
    categorySlug: 'laptops',
    minPriceVnd: null,
    maxPriceVnd: 25_000_000,
    minRamGb: 32,
    minStorageGb: 512,
    brands: ['ASUS'],
    trustedMerchantsOnly: true,
    genuineDealsOnly: true,
    minStars5: 4.5,
    keywords: ['oled'],
    ...overrides,
  };
}

function makeMatchItem(
  overrides: Partial<ShoppingIntentMatchItem> & {
    readonly masterProductId: string;
    readonly slug: string;
    readonly lowestVerifiedPriceVnd: number;
  }
): ShoppingIntentMatchItem {
  return {
    name: 'ASUS Zenbook 14 OLED 32GB',
    displayName: 'ASUS Zenbook 14 OLED 32GB',
    brand: 'ASUS',
    categorySlug: 'laptops',
    productHref: `/laptops/${overrides.slug}`,
    imageUrl: null,
    currency: 'VND',
    maxPriceVnd: overrides.lowestVerifiedPriceVnd + 2_000_000,
    ramGb: 32,
    storageGb: 1024,
    ratingStars5: 4.8,
    buyerStars5: 4.8,
    reviewCount: 41,
    expertStars5: 4.6,
    merchantCount: 5,
    platformCount: 3,
    bestOffer: {
      id: `off-${overrides.masterProductId}`,
      platform: 'tiki',
      merchantName: 'Tiki Trading',
      priceVnd: overrides.lowestVerifiedPriceVnd,
      originalPriceVnd: overrides.lowestVerifiedPriceVnd + 3_000_000,
      isOfficialMall: true,
      isTrustedMerchant: true,
      verifiedSafe: true,
      trustScore: 96,
      url: 'https://tiki.vn/product-p1.html',
    },
    dealVerdict: 'genuine_deal',
    savingsVsMedianPct: 11.4,
    savingsVsMedianVnd: 2_500_000,
    matchedTags: ['RAM 32GB', '1TB'],
    matchScore: 94,
    observedAt: '2026-12-26T09:30:00.000Z',
    ...overrides,
  };
}

function makeSavedIntent(
  overrides: Partial<SavedShoppingIntent> & {
    readonly id: string;
    readonly query: string;
  }
): SavedShoppingIntent {
  return {
    criteria: makeCriteria(),
    createdAt: '2026-12-10T08:00:00.000Z',
    updatedAt: '2026-12-15T08:00:00.000Z',
    syncState: 'local_only',
    alertsEnabled: true,
    paused: false,
    lastCheckedAt: '2026-12-18T08:00:00.000Z',
    lastSeenPricesByProductId: { 'mp-1': 22_500_000 },
    ...overrides,
  };
}

function makeValidParsePayload(): ShoppingIntentParsePayload {
  return {
    query: 'laptop oled 32gb under 25m',
    locale: 'en',
    criteria: makeCriteria(),
    summaryChips: [{ key: 'budget', kind: 'budget', label: '<= 25M VND' }],
  };
}

function makeValidMatchPayload(): ShoppingIntentMatchPayload {
  return {
    locale: 'en',
    criteria: makeCriteria(),
    summaryChips: [{ key: 'budget', kind: 'budget', label: '<= 25M VND' }],
    totalCandidatesScanned: 12,
    count: 1,
    matches: [
      makeMatchItem({
        masterProductId: 'mp-1',
        slug: 'zenbook-14-oled',
        lowestVerifiedPriceVnd: 21_990_000,
      }),
    ],
    freshness: '2026-12-26T10:00:00.000Z',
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
  stalledStream?: boolean;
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
  if (opts.streamChunks || opts.stalledStream) {
    let idx = 0;
    const chunks = opts.streamChunks ?? [];
    body = {
      cancel() {
        cancelCalls += 1;
        return Promise.resolve();
      },
      getReader() {
        return {
          async read() {
            if (opts.stalledStream) {
              return new Promise(() => {});
            }
            if (idx >= chunks.length) {
              return { done: true, value: undefined };
            }
            const value = chunks[idx]!;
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

function createMockWindowStorage() {
  const backing = new Map<string, string>();
  const mockWindow = {
    localStorage: {
      getItem(key: string) {
        return backing.get(key) ?? null;
      },
      setItem(key: string, val: string) {
        backing.set(key, val);
      },
      removeItem(key: string) {
        backing.delete(key);
      },
    },
    addEventListener() {},
    removeEventListener() {},
    dispatchEvent() {
      return true;
    },
  };
  return { backing, mockWindow };
}

function collectPanelFetchArgs(src: string): string[] {
  const skipQuoted = (text: string, start: number, quote: string): number => {
    let idx = start + 1;
    while (idx < text.length) {
      const ch = text[idx];
      if (ch === '\\') {
        idx += 2;
        continue;
      }
      if (ch === quote) return idx + 1;
      idx += 1;
    }
    return text.length;
  };
  const calls: string[] = [];
  let i = 0;
  while (i < src.length) {
    const ch = src[i];
    if (ch === '/' && src[i + 1] === '/') {
      const nl = src.indexOf('\n', i + 2);
      i = nl === -1 ? src.length : nl + 1;
      continue;
    }
    if (ch === '/' && src[i + 1] === '*') {
      const end = src.indexOf('*/', i + 2);
      i = end === -1 ? src.length : end + 2;
      continue;
    }
    if (ch === "'" || ch === '"' || ch === '`') {
      i = skipQuoted(src, i, ch);
      continue;
    }
    const callee = src.startsWith('doFetch(', i)
      ? 'doFetch'
      : src.startsWith('fetch(', i)
        ? 'fetch'
        : null;
    if (
      callee !== null &&
      (i === 0 || !/[A-Za-z0-9_$.]/.test(src[i - 1] ?? ''))
    ) {
      const openIdx = i + callee.length;
      let depth = 0;
      let j = openIdx;
      while (j < src.length) {
        const c = src[j];
        if (c === '/' && src[j + 1] === '/') {
          const nl = src.indexOf('\n', j + 2);
          j = nl === -1 ? src.length : nl + 1;
          continue;
        }
        if (c === '/' && src[j + 1] === '*') {
          const end = src.indexOf('*/', j + 2);
          j = end === -1 ? src.length : end + 2;
          continue;
        }
        if (c === "'" || c === '"' || c === '`') {
          j = skipQuoted(src, j, c);
          continue;
        }
        if (c === '(') depth += 1;
        else if (c === ')') {
          depth -= 1;
          if (depth === 0) {
            calls.push(src.slice(openIdx + 1, j));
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

describe('ShoppingIntentPanel Wave 143: static invariants & hygiene', () => {
  it('keeps exact 4 fetch/doFetch calls with both cache: "no-store" and redirect: "error", plus hygiene invariants', () => {
    const panelSrc = readFileSync(panelPath, 'utf8');
    const fetchArgs = collectPanelFetchArgs(panelSrc);
    assert.equal(
      fetchArgs.length,
      4,
      `Expected exact 4 fetch/doFetch call expressions, found ${fetchArgs.length}`
    );
    for (const args of fetchArgs) {
      assert.match(
        args,
        /\bredirect\s*:\s*['"]error['"]/,
        'Every fetch/doFetch call must pass redirect: "error"'
      );
      assert.match(
        args,
        /\bcache\s*:\s*['"]no-store['"]/,
        'Every fetch/doFetch call must pass cache: "no-store"'
      );
    }

    assert.match(panelSrc, /\bhandleCheckAllSaved\b/);
    assert.match(panelSrc, /\bmaxAutoRefreshesPerSession\b/);

    assert.doesNotMatch(
      panelSrc,
      /\bMath\.random\s*\(/,
      'ShoppingIntentPanel.tsx must not call Math.random'
    );

    const tenScaleRe = new RegExp(
      `(?<![\\w/.,-])\\d+(?:[.,]\\d+)?\\s*/\\s*10(?:\\.0)?(?![\\w/])|\\b${'out of'} 10\\b|${'thang'} 10`,
      'i'
    );
    for (const [label, filePath] of [
      ['ShoppingIntentPanel.tsx', panelPath],
      ['shopping-intent-panel-wave143.test.ts', selfTestPath],
    ] as const) {
      const src = readFileSync(filePath, 'utf8');
      assert.doesNotMatch(
        src,
        /[\u2013\u2014]|&[mn]dash;/i,
        `${label} must contain zero Unicode em/en-dashes`
      );
      assert.doesNotMatch(
        src,
        tenScaleRe,
        `${label} must keep 5-star ratings only`
      );
    }
  });
});

describe('ShoppingIntentPanel Wave 143: fetchShoppingIntentParse hardening', () => {
  it('sends cache: "no-store" and redirect: "error", and succeeds on real Response and bodyless mocks', async () => {
    const validData = makeValidParsePayload();
    const seenInits: Array<RequestInit | undefined> = [];

    const streamOutcome = await fetchShoppingIntentParse({
      query: validData.query,
      locale: 'en',
      signal: new AbortController().signal,
      fetchImpl: (async (_url, init) => {
        seenInits.push(init);
        return new Response(JSON.stringify({ ok: true, data: validData }), {
          status: 200,
          headers: { 'content-type': 'application/json; charset=utf-8' },
        });
      }) as typeof fetch,
    });
    assert.equal(streamOutcome.ok, true);
    if (streamOutcome.ok) {
      assert.deepEqual(streamOutcome.data, validData);
    }
    assert.equal(seenInits[0]?.cache, 'no-store');
    assert.equal(seenInits[0]?.redirect, 'error');

    // Bodyless text() mock
    const textMock = makeMockResponse({
      ok: true,
      status: 200,
      contentType: 'application/json',
      textValue: JSON.stringify({ ok: true, data: validData }),
      includeJson: false,
    });
    const textOutcome = await fetchShoppingIntentParse({
      query: validData.query,
      locale: 'en',
      signal: new AbortController().signal,
      fetchImpl: (async () => textMock.response) as typeof fetch,
    });
    assert.equal(textOutcome.ok, true);
    assert.equal(textMock.getTextCalls(), 1);

    // Bodyless json() mock
    const jsonMock = makeMockResponse({
      ok: true,
      status: 200,
      contentType: 'application/problem+json',
      jsonValue: { ok: true, data: validData },
    });
    const jsonOutcome = await fetchShoppingIntentParse({
      query: validData.query,
      locale: 'en',
      signal: new AbortController().signal,
      fetchImpl: (async () => jsonMock.response) as typeof fetch,
    });
    assert.equal(jsonOutcome.ok, true);
    assert.equal(jsonMock.getJsonCalls(), 1);
  });

  it('rejects HTTP 204/205, !res.ok, opaque responses, and bad content-type before reading JSON and cancels unread body', async () => {
    const validEnvelope = { ok: true, data: makeValidParsePayload() };
    const statusCases: Array<{
      ok: unknown;
      status: unknown;
      type?: unknown;
      expected: 'generic' | 'invalid' | 'rate_limit';
    }> = [
      { ok: true, status: 204, expected: 'generic' },
      { ok: true, status: 205, expected: 'generic' },
      { ok: false, status: 429, expected: 'rate_limit' },
      { ok: true, status: 429, expected: 'rate_limit' },
      { ok: false, status: 400, expected: 'invalid' },
      { ok: false, status: 413, expected: 'invalid' },
      { ok: false, status: 500, expected: 'generic' },
      { ok: false, status: 200, expected: 'generic' },
      { ok: true, status: 200, type: 'opaque', expected: 'generic' },
      { ok: true, status: 200, type: 'opaqueredirect', expected: 'generic' },
      { ok: true, status: 304, expected: 'generic' },
    ];

    for (const c of statusCases) {
      const mock = makeMockResponse({
        ok: c.ok,
        status: c.status,
        type: c.type,
        contentType: 'application/json',
        textValue: JSON.stringify(validEnvelope),
        jsonValue: validEnvelope,
      });
      const res = await fetchShoppingIntentParse({
        query: 'laptop 32gb',
        locale: 'en',
        signal: new AbortController().signal,
        fetchImpl: (async () => mock.response) as typeof fetch,
      });
      assert.equal(res.ok, false);
      if (!res.ok) {
        assert.equal(res.errorKind, c.expected);
      }
      assert.equal(mock.getCancelCalls(), 1);
      assert.equal(mock.getTextCalls(), 0);
      assert.equal(mock.getJsonCalls(), 0);
    }

    for (const badContentType of [
      null,
      'text/html',
      'text/plain; fake=application/json',
      'application/json, text/plain',
      'application/json\r\nX-Injected: 1',
    ]) {
      const mock = makeMockResponse({
        ok: true,
        status: 200,
        contentType: badContentType,
        textValue: JSON.stringify(validEnvelope),
        jsonValue: validEnvelope,
      });
      const res = await fetchShoppingIntentParse({
        query: 'laptop 32gb',
        locale: 'en',
        signal: new AbortController().signal,
        fetchImpl: (async () => mock.response) as typeof fetch,
      });
      assert.equal(res.ok, false);
      if (!res.ok) assert.equal(res.errorKind, 'generic');
      assert.equal(mock.getCancelCalls(), 1);
      assert.equal(mock.getTextCalls(), 0);
      assert.equal(mock.getJsonCalls(), 0);
    }
  });

  it('enforces bounded JSON size and abort racing on streams and bodyless mocks', async () => {
    // Declared oversized Content-Length
    const declaredBig = makeMockResponse({
      ok: true,
      status: 200,
      contentType: 'application/json',
      contentLength: String(MAX_SHOPPING_INTENT_RESPONSE_BYTES + 1),
      textValue: JSON.stringify({ ok: true, data: makeValidParsePayload() }),
    });
    const declaredRes = await fetchShoppingIntentParse({
      query: 'laptop',
      locale: 'en',
      signal: new AbortController().signal,
      fetchImpl: (async () => declaredBig.response) as typeof fetch,
    });
    assert.equal(declaredRes.ok, false);
    assert.equal(declaredBig.getCancelCalls(), 1);
    assert.equal(declaredBig.getTextCalls(), 0);

    // Oversized streamed body without Content-Length
    const hugeChunk = new Uint8Array(MAX_SHOPPING_INTENT_RESPONSE_BYTES + 16);
    hugeChunk.fill(0x20);
    const hugeStream = makeMockResponse({
      ok: true,
      status: 200,
      contentType: 'application/json',
      streamChunks: [hugeChunk],
    });
    const hugeStreamRes = await fetchShoppingIntentParse({
      query: 'laptop',
      locale: 'en',
      signal: new AbortController().signal,
      fetchImpl: (async () => hugeStream.response) as typeof fetch,
    });
    assert.equal(hugeStreamRes.ok, false);
    assert.ok(hugeStream.getCancelCalls() >= 1);

    // Oversized bodyless text()
    const hugeText = makeMockResponse({
      ok: true,
      status: 200,
      contentType: 'application/json',
      textValue: ' '.repeat(MAX_SHOPPING_INTENT_RESPONSE_BYTES + 8),
      includeJson: false,
    });
    const hugeTextRes = await fetchShoppingIntentParse({
      query: 'laptop',
      locale: 'en',
      signal: new AbortController().signal,
      fetchImpl: (async () => hugeText.response) as typeof fetch,
    });
    assert.equal(hugeTextRes.ok, false);
    assert.equal(hugeText.getCancelCalls(), 1);

    // Abort during stalled stream
    const streamCtrl = new AbortController();
    const stalledMock = makeMockResponse({
      ok: true,
      status: 200,
      contentType: 'application/json',
      stalledStream: true,
    });
    const stalledPromise = fetchShoppingIntentParse({
      query: 'laptop',
      locale: 'en',
      signal: streamCtrl.signal,
      fetchImpl: (async () => stalledMock.response) as typeof fetch,
    });
    await Promise.resolve();
    streamCtrl.abort();
    const stalledOutcome = await stalledPromise;
    assert.equal(stalledOutcome.ok, false);
    if (!stalledOutcome.ok) {
      assert.equal(stalledOutcome.aborted, true);
      assert.equal(stalledOutcome.errorKind, 'none');
    }
    assert.ok(stalledMock.getCancelCalls() >= 1);

    // Abort during in-flight fetch cancels late-resolving response body
    const lateCtrl = new AbortController();
    const deferred = createDeferred<Response>();
    const lateMock = makeMockResponse({
      ok: true,
      status: 200,
      contentType: 'application/json',
      jsonValue: { ok: true, data: makeValidParsePayload() },
    });
    const pendingParse = fetchShoppingIntentParse({
      query: 'laptop',
      locale: 'en',
      signal: lateCtrl.signal,
      fetchImpl: (() => deferred.promise) as typeof fetch,
    });
    lateCtrl.abort();
    const abortedOutcome = await pendingParse;
    assert.equal(abortedOutcome.ok, false);
    if (!abortedOutcome.ok) assert.equal(abortedOutcome.aborted, true);
    deferred.resolve(lateMock.response);
    await Promise.resolve();
    await Promise.resolve();
    assert.equal(lateMock.getCancelCalls(), 1);
  });

  it('rejects non-plain-record envelopes, inherited ok, prototype pollution, and invalid criteria payloads', async () => {
    class CustomBox {
      ok = true;
      data = makeValidParsePayload();
    }
    const inheritedOk = Object.create({ ok: true }) as Record<string, unknown>;
    inheritedOk.data = makeValidParsePayload();

    const getterOk: Record<string, unknown> = {
      data: makeValidParsePayload(),
    };
    Object.defineProperty(getterOk, 'ok', {
      get: () => true,
      enumerable: true,
    });

    const protoKeyEnvelope = JSON.parse(
      `{"ok":true,"__proto__":{"polluted":1},"data":${JSON.stringify(makeValidParsePayload())}}`
    ) as unknown;

    const badPayloads: unknown[] = [
      null,
      [],
      'ok',
      new CustomBox(),
      inheritedOk,
      getterOk,
      protoKeyEnvelope,
      { ok: false, data: makeValidParsePayload() },
      { ok: 'true', data: makeValidParsePayload() },
      { ok: true, data: null },
      { ok: true, data: [] },
      { ok: true, data: { query: 'laptop', locale: 'en' } },
      { ok: true, data: { criteria: null } },
      { ok: true, data: { criteria: [] } },
      { ok: true, data: { criteria: new CustomBox() } },
      {
        ok: true,
        data: {
          criteria: { ...makeCriteria(), brands: 'ASUS' },
          summaryChips: [],
        },
      },
      {
        ok: true,
        data: {
          criteria: makeCriteria(),
          summaryChips: 'not-an-array',
        },
      },
      {
        ok: true,
        data: {
          criteria: makeCriteria(),
        },
      },
      {
        ok: true,
        data: {
          criteria: makeCriteria(),
          summaryChips: [null],
        },
      },
      {
        ok: true,
        data: {
          criteria: { categorySlug: 'laptops' },
          summaryChips: [],
        },
      },
    ];

    for (const payload of badPayloads) {
      const mock = makeMockResponse({
        ok: true,
        status: 200,
        contentType: 'application/json',
        jsonValue: payload,
      });
      const res = await fetchShoppingIntentParse({
        query: 'laptop',
        locale: 'en',
        signal: new AbortController().signal,
        fetchImpl: (async () => mock.response) as typeof fetch,
      });
      assert.equal(
        res.ok,
        false,
        `Expected parse envelope/payload to fail closed`
      );
      if (!res.ok) assert.equal(res.errorKind, 'generic');
    }
  });
});

describe('ShoppingIntentPanel Wave 143: fetchShoppingIntentMatch hardening', () => {
  it('sends cache: "no-store" and redirect: "error", rejects 204/205 and !res.ok before parsing, and validates matches array strictly', async () => {
    const validMatch = makeValidMatchPayload();
    let capturedInit: RequestInit | undefined;

    const okOutcome = await fetchShoppingIntentMatch({
      criteria: makeCriteria(),
      locale: 'en',
      signal: new AbortController().signal,
      fetchImpl: (async (_url, init) => {
        capturedInit = init;
        return new Response(JSON.stringify({ ok: true, data: validMatch }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }) as typeof fetch,
    });
    assert.equal(okOutcome.ok, true);
    if (okOutcome.ok) {
      assert.equal(okOutcome.data.matches.length, 1);
    }
    assert.equal(capturedInit?.cache, 'no-store');
    assert.equal(capturedInit?.redirect, 'error');

    // Reject 204, 205, 429, 400 before reading JSON and cancel body
    for (const [status, expected] of [
      [204, 'generic'],
      [205, 'generic'],
      [429, 'rate_limit'],
      [400, 'invalid'],
    ] as const) {
      const mock = makeMockResponse({
        ok: status === 204 || status === 205,
        status,
        contentType: 'application/json',
        jsonValue: { ok: true, data: validMatch },
      });
      const res = await fetchShoppingIntentMatch({
        criteria: makeCriteria(),
        locale: 'en',
        signal: new AbortController().signal,
        fetchImpl: (async () => mock.response) as typeof fetch,
      });
      assert.equal(res.ok, false);
      if (!res.ok) assert.equal(res.errorKind, expected);
      assert.equal(mock.getCancelCalls(), 1);
      assert.equal(mock.getJsonCalls(), 0);
    }

    // Reject malformed match payloads (missing matches, non-array matches, sparse matches, non-record match item, inherited ok)
    const sparseMatches = new Array(2);
    sparseMatches[0] = validMatch.matches[0];

    const inheritedOk = Object.create({ ok: true }) as Record<string, unknown>;
    inheritedOk.data = validMatch;

    const badMatchPayloads: unknown[] = [
      inheritedOk,
      { ok: true, data: { ...validMatch, matches: 'bad' } },
      { ok: true, data: { ...validMatch, matches: null } },
      { ok: true, data: { ...validMatch, matches: sparseMatches } },
      { ok: true, data: { ...validMatch, matches: [null] } },
      { ok: true, data: { ...validMatch, matches: ['not-a-record'] } },
      { ok: true, data: { ...validMatch, criteria: 'invalid' } },
      { ok: true, data: { ...validMatch, criteria: undefined } },
      { ok: true, data: { matches: validMatch.matches, summaryChips: [] } },
      { ok: true, data: { ...validMatch, summaryChips: {} } },
      {
        ok: true,
        data: { matches: validMatch.matches, criteria: validMatch.criteria },
      },
      { ok: true, data: { ...validMatch, summaryChips: [null] } },
    ];

    for (const payload of badMatchPayloads) {
      const mock = makeMockResponse({
        ok: true,
        status: 200,
        contentType: 'application/json',
        jsonValue: payload,
      });
      const res = await fetchShoppingIntentMatch({
        criteria: makeCriteria(),
        locale: 'en',
        signal: new AbortController().signal,
        fetchImpl: (async () => mock.response) as typeof fetch,
      });
      assert.equal(res.ok, false);
      if (!res.ok) assert.equal(res.errorKind, 'generic');
    }
  });
});

describe('ShoppingIntentPanel Wave 143: executeShoppingIntentBatchCheck hardening', () => {
  it('sends cache: "no-store", rejects 204/205 and oversized bodies, validates envelope and skips non-plain-record result items', async () => {
    const originalWindow = globalThis.window;
    const { backing, mockWindow } = createMockWindowStorage();
    (globalThis as unknown as { window: typeof mockWindow }).window =
      mockWindow;

    try {
      const intentA = makeSavedIntent({
        id: 'intent-wave143-a',
        query: 'ASUS laptop 32GB',
      });
      const intentB = makeSavedIntent({
        id: 'intent-wave143-b',
        query: 'Paused laptop',
        paused: true,
      });
      backing.set(
        SHOPPING_INTENT_STORAGE_KEY,
        JSON.stringify([intentA, intentB])
      );

      // 1. 204 and 205 rejected before JSON parsing, cancelling body
      for (const status of [204, 205] as const) {
        const mock = makeMockResponse({
          ok: true,
          status,
          contentType: 'application/json',
          jsonValue: { ok: true, data: { results: [] } },
        });
        let seenInit: RequestInit | undefined;
        const res = await executeShoppingIntentBatchCheck({
          intents: [intentA, intentB],
          locale: 'en',
          signal: new AbortController().signal,
          fetchImpl: (async (_url, init) => {
            seenInit = init;
            return mock.response;
          }) as typeof fetch,
        });
        assert.equal(seenInit?.cache, 'no-store');
        assert.equal(seenInit?.redirect, 'error');
        assert.equal(res.ok, false);
        if (!res.ok) {
          assert.equal(res.errorKind, 'generic');
          assert.equal(res.skippedPausedCount, 1);
        }
        assert.equal(mock.getCancelCalls(), 1);
        assert.equal(mock.getJsonCalls(), 0);
      }

      // 2. Oversized streamed batch response rejected cleanly
      const bigChunk = new Uint8Array(MAX_SHOPPING_INTENT_RESPONSE_BYTES + 32);
      bigChunk.fill(0x20);
      const bigMock = makeMockResponse({
        ok: true,
        status: 200,
        contentType: 'application/json',
        streamChunks: [bigChunk],
      });
      const bigRes = await executeShoppingIntentBatchCheck({
        intents: [intentA],
        locale: 'en',
        signal: new AbortController().signal,
        fetchImpl: (async () => bigMock.response) as typeof fetch,
      });
      assert.equal(bigRes.ok, false);
      assert.ok(bigMock.getCancelCalls() >= 1);

      // 3. Inherited ok / non-plain-record data rejected
      const inheritedOk = Object.create({ ok: true }) as Record<
        string,
        unknown
      >;
      inheritedOk.data = { results: [] };
      const inheritedMock = makeMockResponse({
        ok: true,
        status: 200,
        contentType: 'application/json',
        jsonValue: inheritedOk,
      });
      const inheritedRes = await executeShoppingIntentBatchCheck({
        intents: [intentA],
        locale: 'en',
        signal: new AbortController().signal,
        fetchImpl: (async () => inheritedMock.response) as typeof fetch,
      });
      assert.equal(inheritedRes.ok, false);

      // 4. Result array with mixed hostile non-plain-record items + one valid plain record
      class HostileResultItem {
        id = intentA.id;
        matches = [];
      }
      const pollutedItem = JSON.parse(
        `{"id":"${intentA.id}","__proto__":{"x":1},"matches":[]}`
      ) as unknown;
      const inheritedIdItem = Object.create({ id: intentA.id }) as Record<
        string,
        unknown
      >;
      inheritedIdItem.matches = [];

      const validResItem = {
        id: intentA.id,
        criteria: intentA.criteria,
        summaryChips: [],
        totalCandidatesScanned: 5,
        count: 1,
        matches: [
          makeMatchItem({
            masterProductId: 'mp-1',
            slug: 'zenbook-dropped',
            lowestVerifiedPriceVnd: 20_500_000,
          }),
        ],
        dealSignature: 'sig-wave143',
        freshness: '2026-12-26T10:00:00.000Z',
      };

      const mixedResults: unknown[] = [
        null,
        'string-entry',
        ['array-entry'],
        new HostileResultItem(),
        pollutedItem,
        inheritedIdItem,
        {
          id: intentA.id,
          criteria: 'bad-criteria',
          summaryChips: [],
          matches: [],
        },
        { id: intentA.id, summaryChips: [], matches: [] },
        { id: intentA.id, criteria: intentA.criteria, matches: [] },
        {
          id: intentA.id,
          criteria: intentA.criteria,
          summaryChips: [null],
          matches: [],
        },
        {
          id: intentA.id,
          criteria: intentA.criteria,
          summaryChips: [],
          matches: [null],
        },
        validResItem,
      ];

      const mixedMock = makeMockResponse({
        ok: true,
        status: 200,
        contentType: 'application/json',
        jsonValue: {
          ok: true,
          data: {
            locale: 'en',
            count: 1,
            checkedAt: '2026-12-26T10:05:00.000Z',
            freshness: '2026-12-26T10:05:00.000Z',
            results: mixedResults,
          },
        },
      });

      const mixedRes = await executeShoppingIntentBatchCheck({
        intents: [intentA],
        currentSavedIntents: [intentA],
        locale: 'en',
        signal: new AbortController().signal,
        fetchImpl: (async () => mixedMock.response) as typeof fetch,
      });
      assert.equal(mixedRes.ok, true);
      if (mixedRes.ok) {
        assert.ok(Object.hasOwn(mixedRes.diffsById, intentA.id));
        assert.equal(
          mixedRes.diffsById[intentA.id]?.priceDropsByProductId['mp-1'],
          2_000_000
        );
      }
    } finally {
      (globalThis as unknown as { window: typeof originalWindow }).window =
        originalWindow;
    }
  });
});

describe('ShoppingIntentPanel Wave 143: promoteShoppingIntentMatchToWatchlist hardening', () => {
  it('preserves legacy body-cancel mock (syncedCloud=true, cancel=1), sends cache: "no-store", rejects 204/205, and re-checks abort after fetch', async () => {
    const originalWindow = globalThis.window;
    const { mockWindow } = createMockWindowStorage();
    (globalThis as unknown as { window: typeof mockWindow }).window =
      mockWindow;

    try {
      // 1. Legacy mock: { ok: true, status: 200, body: { cancel } } without headers/json/getReader
      let legacyCancelled = 0;
      let legacyInit: RequestInit | undefined;
      const legacyPromo = await promoteShoppingIntentMatchToWatchlist({
        match: makeMatchItem({
          masterProductId: 'mp-legacy',
          slug: 'legacy-laptop-1',
          lowestVerifiedPriceVnd: 20_000_000,
        }),
        locale: 'vi',
        getAuthHeaders: async () => ({
          'Content-Type': 'application/json',
          Authorization: 'Bearer test-token',
        }),
        fetchImpl: (async (_url, init) => {
          legacyInit = init;
          return {
            ok: true,
            status: 200,
            body: {
              cancel: () => {
                legacyCancelled += 1;
                return Promise.resolve();
              },
            },
          } as unknown as Response;
        }) as typeof fetch,
      });
      assert.equal(legacyPromo.promoted, true);
      assert.equal(legacyPromo.syncedCloud, true);
      assert.equal(legacyCancelled, 1);
      assert.equal(legacyInit?.cache, 'no-store');
      assert.equal(legacyInit?.redirect, 'error');

      // 2. HTTP 204 and 205 must never set syncedCloud = true, and still cancel unread body
      for (const status of [204, 205] as const) {
        let cancelled = 0;
        const promo = await promoteShoppingIntentMatchToWatchlist({
          match: makeMatchItem({
            masterProductId: `mp-${status}`,
            slug: `laptop-status-${status}`,
            lowestVerifiedPriceVnd: 19_000_000,
          }),
          locale: 'en',
          getAuthHeaders: async () => ({
            'Content-Type': 'application/json',
            Authorization: 'Bearer test-token',
          }),
          fetchImpl: (async () =>
            ({
              ok: true,
              status,
              body: {
                cancel: () => {
                  cancelled += 1;
                  return Promise.resolve();
                },
              },
            }) as unknown as Response) as typeof fetch,
        });
        assert.equal(promo.promoted, true);
        assert.equal(promo.syncedCloud, false);
        assert.equal(cancelled, 1);
      }

      // 3. Opaque response must never set syncedCloud = true
      let opaqueCancelled = 0;
      const opaquePromo = await promoteShoppingIntentMatchToWatchlist({
        match: makeMatchItem({
          masterProductId: 'mp-opaque',
          slug: 'laptop-opaque',
          lowestVerifiedPriceVnd: 19_000_000,
        }),
        locale: 'en',
        getAuthHeaders: async () => ({
          'Content-Type': 'application/json',
          Authorization: 'Bearer test-token',
        }),
        fetchImpl: (async () =>
          ({
            ok: true,
            status: 200,
            type: 'opaque',
            body: {
              cancel: () => {
                opaqueCancelled += 1;
                return Promise.resolve();
              },
            },
          }) as unknown as Response) as typeof fetch,
      });
      assert.equal(opaquePromo.promoted, true);
      assert.equal(opaquePromo.syncedCloud, false);
      assert.equal(opaqueCancelled, 1);

      // 4. Signal aborted right as doFetch resolves -> syncedCloud stays false and body cancelled
      const syncAbortCtrl = new AbortController();
      let syncAbortCancelled = 0;
      const syncAbortPromo = await promoteShoppingIntentMatchToWatchlist({
        match: makeMatchItem({
          masterProductId: 'mp-sync-abort',
          slug: 'laptop-sync-abort',
          lowestVerifiedPriceVnd: 18_500_000,
        }),
        locale: 'en',
        signal: syncAbortCtrl.signal,
        getAuthHeaders: async () => ({
          'Content-Type': 'application/json',
          Authorization: 'Bearer test-token',
        }),
        fetchImpl: (async () => {
          syncAbortCtrl.abort();
          return {
            ok: true,
            status: 200,
            body: {
              cancel: () => {
                syncAbortCancelled += 1;
                return Promise.resolve();
              },
            },
          } as unknown as Response;
        }) as typeof fetch,
      });
      assert.equal(syncAbortPromo.promoted, true);
      assert.equal(syncAbortPromo.syncedCloud, false);
      assert.equal(syncAbortCancelled, 1);

      // 5. Signal aborted while doFetch is pending -> resolves promptly with syncedCloud=false and cancels late response
      const asyncAbortCtrl = new AbortController();
      const deferred = createDeferred<Response>();
      let lateCancelled = 0;
      const asyncPromoPromise = promoteShoppingIntentMatchToWatchlist({
        match: makeMatchItem({
          masterProductId: 'mp-async-abort',
          slug: 'laptop-async-abort',
          lowestVerifiedPriceVnd: 18_000_000,
        }),
        locale: 'en',
        signal: asyncAbortCtrl.signal,
        getAuthHeaders: async () => ({
          'Content-Type': 'application/json',
          Authorization: 'Bearer test-token',
        }),
        fetchImpl: (() => deferred.promise) as typeof fetch,
      });
      await Promise.resolve();
      asyncAbortCtrl.abort();
      const asyncPromo = await asyncPromoPromise;
      assert.equal(asyncPromo.promoted, true);
      assert.equal(asyncPromo.syncedCloud, false);
      deferred.resolve({
        ok: true,
        status: 200,
        body: {
          cancel: () => {
            lateCancelled += 1;
            return Promise.resolve();
          },
        },
      } as unknown as Response);
      await Promise.resolve();
      await Promise.resolve();
      assert.equal(lateCancelled, 1);
    } finally {
      (globalThis as unknown as { window: typeof originalWindow }).window =
        originalWindow;
    }
  });
});
