/// <reference types="node" />
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { PINNED_ALERTS_STORAGE_KEY } from './sidepanel/panel-view.js';
import { t } from './i18n.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

interface FakeNode {
  id: string;
  tagName: string;
  innerHTML: string;
  textContent: string;
  value: string;
  checked: boolean;
  disabled: boolean;
  href: string;
  target: string;
  rel: string;
  className: string;
  style: Record<string, string>;
  children: FakeNode[];
  listeners: Map<string, Array<(e?: unknown) => void>>;
  addEventListener: (ev: string, fn: (e?: unknown) => void) => void;
  setAttribute: (k: string, v: string) => void;
  getAttribute: (k: string) => string | null;
  appendChild: (child: FakeNode) => FakeNode;
  focus: () => void;
  querySelectorAll: (sel: string) => FakeNode[];
  querySelector: (sel: string) => FakeNode | null;
}

function createFakeNode(
  id: string,
  tagName = 'div',
  selectorMap?: Map<string, FakeNode>
): FakeNode {
  const attrs = new Map<string, string>();
  const listeners = new Map<string, Array<(e?: unknown) => void>>();
  const children: FakeNode[] = [];
  return {
    id,
    tagName,
    innerHTML: '',
    textContent: '',
    value: '',
    checked: false,
    disabled: false,
    href: '',
    target: '',
    rel: '',
    className: '',
    style: {},
    children,
    listeners,
    addEventListener(ev: string, fn: (e?: unknown) => void) {
      const list = listeners.get(ev) ?? [];
      list.push(fn);
      listeners.set(ev, list);
    },
    setAttribute(k: string, v: string) {
      attrs.set(k, v);
    },
    getAttribute(k: string) {
      return attrs.get(k) ?? null;
    },
    appendChild(child: FakeNode) {
      children.push(child);
      return child;
    },
    focus() {},
    querySelectorAll(sel: string) {
      const found = selectorMap?.get(sel);
      return found ? [found] : [];
    },
    querySelector(sel: string) {
      return selectorMap?.get(sel) ?? null;
    },
  };
}

interface TrackedMockResponse {
  response: Response;
  getCancelCount: () => number;
  getReadAttempts: () => number;
}

function createTrackedResponse(options: {
  status: number;
  ok?: boolean;
  throwOnOk?: boolean;
  throwOnStatus?: boolean;
  jsonPayload?: unknown;
}): TrackedMockResponse {
  let cancelCount = 0;
  let readAttempts = 0;
  const okVal = options.ok ?? (options.status >= 200 && options.status <= 299);
  const encoded = new TextEncoder().encode(
    JSON.stringify(options.jsonPayload ?? { ok: true, data: {} })
  );
  const body = {
    getReader() {
      readAttempts += 1;
      let done = false;
      return {
        read: async () => {
          if (done) return { done: true, value: undefined };
          done = true;
          return { done: false, value: encoded };
        },
        cancel: async () => {
          cancelCount += 1;
        },
        releaseLock() {},
      };
    },
    cancel: async () => {
      cancelCount += 1;
    },
  };

  const mock: Record<string, unknown> = {
    headers: new Headers({ 'Content-Type': 'application/json' }),
    body,
    text: async () => {
      readAttempts += 1;
      return JSON.stringify(options.jsonPayload ?? { ok: true, data: {} });
    },
    json: async () => {
      readAttempts += 1;
      return options.jsonPayload ?? { ok: true, data: {} };
    },
  };
  Object.defineProperty(mock, 'ok', {
    enumerable: true,
    get() {
      if (options.throwOnOk) throw new Error('poisoned ok getter');
      return okVal;
    },
  });
  Object.defineProperty(mock, 'status', {
    enumerable: true,
    get() {
      if (options.throwOnStatus) throw new Error('poisoned status getter');
      return options.status;
    },
  });

  return {
    response: mock as unknown as Response,
    getCancelCount: () => cancelCount,
    getReadAttempts: () => readAttempts,
  };
}

function createDeferred<T>(): {
  promise: Promise<T>;
  resolve: (value: T) => void;
} {
  let resolveFn!: (value: T) => void;
  const promise = new Promise<T>((resolve) => {
    resolveFn = resolve;
  });
  return { promise, resolve: resolveFn };
}

async function flushMicrotasks(rounds = 10): Promise<void> {
  for (let i = 0; i < rounds; i += 1) {
    await new Promise((resolve) => setTimeout(resolve, 0));
  }
}

export async function runExtensionCrossSiteFallbackWave129Tests(): Promise<void> {
  const unhandled: unknown[] = [];
  const onUnhandled = (reason: unknown) => {
    unhandled.push(reason);
  };
  process.on('unhandledRejection', onUnhandled);

  const g = globalThis as Record<string, unknown>;
  const prevChrome = g.chrome;
  const prevFetch = g.fetch;
  const prevDocument = g.document;

  try {
    // -----------------------------------------------------------------------
    // 1. Locale parity & copy hygiene for en and vi messages.json
    // -----------------------------------------------------------------------
    const enMessages = JSON.parse(
      fs.readFileSync(
        path.resolve(__dirname, '_locales/en/messages.json'),
        'utf8'
      )
    ) as Record<string, { message?: string }>;
    const viMessages = JSON.parse(
      fs.readFileSync(
        path.resolve(__dirname, '_locales/vi/messages.json'),
        'utf8'
      )
    ) as Record<string, { message?: string }>;

    assert.deepEqual(
      Object.keys(enMessages).sort(),
      Object.keys(viMessages).sort(),
      'en and vi locale catalogues must have identical key sets'
    );

    for (const key of [
      'baitReportCrossSiteCta',
      'socialLinkCrossSiteFallback',
      'socialLinkOpenWebCta',
    ] as const) {
      const enMsg = enMessages[key]?.message ?? '';
      const viMsg = viMessages[key]?.message ?? '';
      assert.ok(enMsg.trim().length > 0, `en.${key} must be non-empty`);
      assert.ok(viMsg.trim().length > 0, `vi.${key} must be non-empty`);
      for (const [locale, msg] of [
        ['en', enMsg],
        ['vi', viMsg],
      ] as const) {
        assert.equal(
          /[\u2013\u2014]/.test(msg),
          false,
          `${locale}.${key} must not contain en-dash or em-dash`
        );
        assert.equal(
          /\/10\b|thang 10/i.test(msg),
          false,
          `${locale}.${key} must not mention /10 scale`
        );
        assert.equal(
          /rate\.vn|dos labs/i.test(msg),
          false,
          `${locale}.${key} must use Rate brand, not Rate.vn or DOS Labs`
        );
      }
      assert.ok(
        /[\u00C0-\u1EF9]/u.test(viMsg),
        `vi.${key} must use full Vietnamese diacritics`
      );
    }

    // -----------------------------------------------------------------------
    // 2. Sidepanel 403 CROSS_SITE deep links, strict status checks, and
    //    HTTP 204 / stale-generation body cancellation across all 3 feeds
    // -----------------------------------------------------------------------
    const socialToggleBtn = createFakeNode('social-toggle', 'button');
    const socialPanel = createFakeNode('social-panel', 'div');
    socialPanel.style.display = 'none';
    const socialInput = createFakeNode('social-input', 'input');
    const socialSubmitBtn = createFakeNode('social-submit', 'button');
    const socialFeedbackEl = createFakeNode('social-feedback', 'div');

    const baitToggleBtn = createFakeNode('bait-toggle', 'button');
    const baitPanel = createFakeNode('bait-panel', 'div');
    baitPanel.style.display = 'none';
    const baitQuotedInput = createFakeNode('bait-quoted', 'input');
    const baitSubmitBtn = createFakeNode('bait-submit', 'button');
    const baitFeedbackEl = createFakeNode('bait-feedback', 'div');

    const panelSelectorMap = new Map<string, FakeNode>([
      ['[data-social-link-toggle="true"]', socialToggleBtn],
      ['[data-social-link-panel="true"]', socialPanel],
      ['[data-social-link-input="true"]', socialInput],
      ['[data-social-link-submit-btn="true"]', socialSubmitBtn],
      ['[data-social-link-feedback="true"]', socialFeedbackEl],
      ['[data-bait-report-toggle="true"]', baitToggleBtn],
      ['[data-bait-report-panel="true"]', baitPanel],
      ['[data-bait-quoted-input="true"]', baitQuotedInput],
      ['[data-bait-submit-btn="true"]', baitSubmitBtn],
      ['[data-bait-feedback="true"]', baitFeedbackEl],
    ]);

    const elements = new Map<string, FakeNode>();
    const makeEl = (id: string, selectorMap?: Map<string, FakeNode>) => {
      const el = createFakeNode(id, 'div', selectorMap);
      elements.set(id, el);
      return el;
    };

    makeEl('panel-root', panelSelectorMap);
    makeEl('deal-radar-slot');
    makeEl('merchant-trust-slot');
    makeEl('pinned-alerts-slot');
    makeEl('form-quick-inspect');
    makeEl('inp-quick-query');
    const btnRefresh = makeEl('btn-refresh');
    makeEl('chk-crowd-optin');
    makeEl('chk-checkout-guard');
    makeEl('inp-api-base');

    const domReadyListeners: Array<() => void> = [];
    g.document = {
      documentElement: { lang: 'en' },
      title: '',
      addEventListener: (ev: string, fn: () => void) => {
        if (ev === 'DOMContentLoaded') domReadyListeners.push(fn);
      },
      getElementById: (id: string) => elements.get(id) ?? null,
      querySelectorAll: () => [],
      createElement: (tag: string) => createFakeNode(`created-${tag}`, tag),
    };

    const validMasterId = '55555555-5555-4555-8555-555555555555';
    const validMerchantId = '66666666-6666-4666-8666-666666666666';
    const matchedOfferId = 'offer-abc-99';

    let nextDetailUrl: string | undefined =
      '/smartphones/iphone-16-pro-max?variant=256gb&tab=reviews';
    let nextSocialSubmitResponse: () => Promise<unknown> = async () => ({
      ok: false,
      status: 403,
      code: 'CROSS_SITE',
      data: null,
    });
    let nextBaitSubmitResponse: () => Promise<unknown> = async () => ({
      ok: false,
      status: 403,
      code: 'CROSS_SITE',
      data: null,
    });

    type FetchMode = '204' | 'stale-pause' | 'throw-getters' | 'ok';
    let fetchMode: FetchMode = '204';
    const tracked204 = {
      deals: [] as TrackedMockResponse[],
      merchants: [] as TrackedMockResponse[],
      watchlist: [] as TrackedMockResponse[],
    };
    const trackedThrow = {
      deals: [] as TrackedMockResponse[],
      merchants: [] as TrackedMockResponse[],
      watchlist: [] as TrackedMockResponse[],
    };
    const staleDeferreds = new Map<
      'deals' | 'merchants' | 'watchlist',
      ReturnType<typeof createDeferred<Response>>
    >();

    g.fetch = async (url: string) => {
      const target = String(url);
      const bucket = target.includes('/api/v1/rate/deals')
        ? 'deals'
        : target.includes('/api/v1/rate/merchants')
          ? 'merchants'
          : target.includes('/api/v1/rate/watchlist')
            ? 'watchlist'
            : null;

      if (bucket && fetchMode === '204') {
        const mock = createTrackedResponse({ status: 204, ok: true });
        tracked204[bucket].push(mock);
        return mock.response;
      }
      if (
        bucket &&
        fetchMode === 'stale-pause' &&
        !staleDeferreds.has(bucket)
      ) {
        const deferred = createDeferred<Response>();
        staleDeferreds.set(bucket, deferred);
        return deferred.promise;
      }
      if (bucket && fetchMode === 'throw-getters') {
        const mock = createTrackedResponse({
          status: 200,
          ok: true,
          throwOnStatus: true,
        });
        trackedThrow[bucket].push(mock);
        return mock.response;
      }
      return createTrackedResponse({ status: 200, ok: true }).response;
    };

    g.chrome = {
      i18n: { getMessage: () => '' },
      storage: {
        local: {
          get: async () => ({
            apiBaseUrl: 'https://rate.vn',
            [PINNED_ALERTS_STORAGE_KEY]: [
              {
                slug: 'galaxy-s25-ultra-256gb',
                productName: 'Galaxy S25 Ultra 256GB',
                categorySlug: 'smartphones',
                targetPriceVnd: 24_000_000,
                bestPriceAtPinVnd: 26_000_000,
                currentPriceVnd: 26_000_000,
                pinnedAt: '2026-12-01T00:00:00.000Z',
              },
            ],
          }),
          set: async () => {},
        },
        onChanged: { addListener: () => {} },
      },
      runtime: {
        sendMessage: async (msg: Record<string, unknown>) => {
          if (msg.type === 'RATE_SIDEPANEL_FETCH_FULL') {
            return {
              ok: true,
              settings: {
                apiBaseUrl: 'https://rate.vn',
                crowdContributeOptIn: false,
                checkoutGuardEnabled: true,
              },
              signal: {
                platform: 'shopee',
                canonicalUrl: 'https://shopee.vn/item-i.1.2',
                title: 'iPhone 16 Pro Max 256GB',
                price: 25_990_000,
              },
              data: {
                matchStatus: 'exact_listing',
                categorySlug: 'smartphones',
                productDetailUrl: nextDetailUrl,
                masterProduct: {
                  id: validMasterId,
                  slug: 'iphone-16-pro-max',
                  name: 'iPhone 16 Pro Max',
                  category_slug: 'smartphones',
                },
                matchedOffer: {
                  id: matchedOfferId,
                },
                merchantProfile: {
                  id: validMerchantId,
                  name: 'Demo Shop',
                },
                priceAssessment: {
                  verdict: 'fair_market',
                  badgeLabel: 'Fair',
                  explanation: 'Fair price',
                  observedPrice: 25_990_000,
                  marketMedianPrice: 26_500_000,
                },
                offers: [],
                priceHistory: [],
              },
            };
          }
          if (msg.type === 'RATE_SUBMIT_SOCIAL_LINK') {
            return nextSocialSubmitResponse();
          }
          if (msg.type === 'RATE_SUBMIT_BAIT_REPORT') {
            return nextBaitSubmitResponse();
          }
          return { ok: false };
        },
      },
    };

    await import(
      new URL('./sidepanel/sidepanel.js?case=5123crosssite', import.meta.url)
        .href
    );
    const domReadyCb = domReadyListeners[0];
    assert.ok(domReadyCb, 'sidepanel must register DOMContentLoaded');
    domReadyCb();
    await flushMicrotasks(14);

    // Verify HTTP 204 responses cancelled body without reading JSON in all 3 feeds
    for (const feedName of ['deals', 'merchants', 'watchlist'] as const) {
      assert.ok(
        tracked204[feedName].length >= 1,
        `Expected at least one 204 fetch for ${feedName}`
      );
      for (const mock of tracked204[feedName]) {
        assert.equal(
          mock.getCancelCount(),
          1,
          `${feedName} 204 response must cancel unread body`
        );
        assert.equal(
          mock.getReadAttempts(),
          0,
          `${feedName} 204 response must not read JSON body`
        );
      }
    }

    const latestSocialClickHandler = () => {
      const list = socialSubmitBtn.listeners.get('click') ?? [];
      assert.ok(list.length >= 1, 'social submit click handler must exist');
      return list[list.length - 1]!;
    };
    const latestBaitClickHandler = () => {
      const list = baitSubmitBtn.listeners.get('click') ?? [];
      assert.ok(list.length >= 1, 'bait submit click handler must exist');
      return list[list.length - 1]!;
    };

    const triggerSocial = async (
      url = 'https://www.youtube.com/watch?v=dQw4w9WgXcQ'
    ) => {
      socialInput.value = url;
      socialFeedbackEl.textContent = '';
      socialFeedbackEl.innerHTML = '';
      socialFeedbackEl.style.color = '';
      socialFeedbackEl.children.length = 0;
      latestSocialClickHandler()();
      await flushMicrotasks(10);
    };

    const triggerBait = async () => {
      baitFeedbackEl.textContent = '';
      baitFeedbackEl.innerHTML = '';
      baitFeedbackEl.style.color = '';
      baitFeedbackEl.children.length = 0;
      latestBaitClickHandler()();
      await flushMicrotasks(10);
    };

    // 2a. Social link 403 CROSS_SITE -> amber fallback + safe product detailUrl (query & preserved)
    nextSocialSubmitResponse = async () => ({
      ok: false,
      status: 403,
      code: 'CROSS_SITE',
      data: null,
    });
    await triggerSocial();
    assert.equal(socialFeedbackEl.style.color, 'var(--amber-text)');
    assert.equal(
      socialFeedbackEl.textContent,
      `${t('socialLinkCrossSiteFallback')} `
    );
    assert.equal(socialFeedbackEl.innerHTML, '');
    assert.equal(socialFeedbackEl.children.length, 1);
    assert.equal(
      socialFeedbackEl.children[0]?.href,
      'https://rate.vn/smartphones/iphone-16-pro-max?variant=256gb&tab=reviews'
    );
    assert.equal(socialFeedbackEl.children[0]?.target, '_blank');
    assert.equal(socialFeedbackEl.children[0]?.rel, 'noopener noreferrer');
    assert.equal(
      socialFeedbackEl.children[0]?.textContent,
      `${t('socialLinkOpenWebCta')} ↗`
    );
    assert.equal(
      socialInput.value,
      'https://www.youtube.com/watch?v=dQw4w9WgXcQ',
      'social input must be preserved on 403 CROSS_SITE so user can copy it to Rate web'
    );

    // 2b. Social link non-CROSS_SITE 403 and non-integer status -> socialLinkNetworkError
    for (const resp of [
      { ok: false, status: 403, code: 'FORBIDDEN_ORIGIN', data: null },
      { ok: false, status: 403, code: 'ORIGIN_NOT_ALLOWED', data: null },
      { ok: false, status: 403, code: '', data: null },
      { ok: false, status: '403', code: 'CROSS_SITE', data: null },
      { ok: false, status: 403.5, code: 'CROSS_SITE', data: null },
    ]) {
      nextSocialSubmitResponse = async () => resp;
      await triggerSocial();
      assert.equal(socialFeedbackEl.style.color, 'var(--danger-text)');
      assert.equal(socialFeedbackEl.textContent, t('socialLinkNetworkError'));
      assert.equal(socialFeedbackEl.children.length, 0);
    }

    // 2c. Bait report 403 CROSS_SITE and 401 -> shared DOM merchant deep link (real &, no innerHTML)
    const expectedMerchantUrl = `https://rate.vn/merchants/${validMerchantId}?report_bait=1&product=${matchedOfferId}&price=25990000#mer-reviews`;

    nextBaitSubmitResponse = async () => ({
      ok: false,
      status: 403,
      code: 'CROSS_SITE',
      data: null,
    });
    await triggerBait();
    assert.equal(baitFeedbackEl.style.color, 'var(--amber-text)');
    assert.equal(baitFeedbackEl.innerHTML, '');
    assert.equal(baitFeedbackEl.children.length, 1);
    assert.equal(baitFeedbackEl.children[0]?.href, expectedMerchantUrl);
    assert.equal(baitFeedbackEl.children[0]?.target, '_blank');
    assert.equal(baitFeedbackEl.children[0]?.rel, 'noopener noreferrer');
    assert.equal(
      baitFeedbackEl.children[0]?.textContent,
      `${t('baitReportCrossSiteCta')} ↗`
    );

    nextBaitSubmitResponse = async () => ({
      ok: false,
      status: 401,
      code: 'AUTH_REQUIRED',
      data: null,
    });
    await triggerBait();
    assert.equal(baitFeedbackEl.style.color, 'var(--amber-text)');
    assert.equal(baitFeedbackEl.innerHTML, '');
    assert.equal(baitFeedbackEl.children.length, 1);
    assert.equal(baitFeedbackEl.children[0]?.href, expectedMerchantUrl);
    assert.equal(baitFeedbackEl.children[0]?.target, '_blank');
    assert.equal(baitFeedbackEl.children[0]?.rel, 'noopener noreferrer');
    assert.equal(
      baitFeedbackEl.children[0]?.textContent,
      `${t('baitReportAuthCta')} ↗`
    );

    // 2d. Bait report strict integer status guard rejects non-integer / string statuses
    for (const resp of [
      { ok: false, status: '403', code: 'CROSS_SITE', data: null },
      { ok: false, status: '401', code: 'AUTH_REQUIRED', data: null },
      { ok: false, status: 403.5, code: 'CROSS_SITE', data: null },
      { ok: false, status: Number.NaN, code: 'CROSS_SITE', data: null },
      { ok: false, status: 403, code: 'FORBIDDEN_ORIGIN', data: null },
      { ok: false, status: 403, code: 'ORIGIN_NOT_ALLOWED', data: null },
    ]) {
      nextBaitSubmitResponse = async () => resp;
      await triggerBait();
      assert.equal(baitFeedbackEl.style.color, 'var(--danger-text)');
      assert.equal(baitFeedbackEl.textContent, t('baitReportGenericErr'));
      assert.equal(baitFeedbackEl.children.length, 0);
    }

    // 2e. Poisoned productDetailUrl (javascript:) falls back safely on 403 CROSS_SITE
    const refreshHandlers = btnRefresh.listeners.get('click') ?? [];
    assert.equal(refreshHandlers.length, 1);

    nextDetailUrl = 'javascript:alert(1)';
    fetchMode = 'ok';
    refreshHandlers[0]!();
    await flushMicrotasks(12);

    nextSocialSubmitResponse = async () => ({
      ok: false,
      status: 403,
      code: 'CROSS_SITE',
      data: null,
    });
    await triggerSocial();
    assert.equal(socialFeedbackEl.style.color, 'var(--amber-text)');
    assert.equal(socialFeedbackEl.children.length, 1);
    assert.equal(
      socialFeedbackEl.children[0]?.href,
      'https://rate.vn/smartphones',
      'unsafe productDetailUrl must fall back to safe Rate URL'
    );

    // 2f. Stale-generation / stale-refreshSeq body cancellation without reading JSON
    fetchMode = 'stale-pause';
    staleDeferreds.clear();
    refreshHandlers[0]!();
    await flushMicrotasks(10);

    const staleDealsDeferred = staleDeferreds.get('deals');
    const staleMerchantsDeferred = staleDeferreds.get('merchants');
    const staleWatchlistDeferred = staleDeferreds.get('watchlist');
    assert.ok(staleDealsDeferred, 'first deals fetch must be in flight');
    assert.ok(
      staleMerchantsDeferred,
      'first merchants fetch must be in flight'
    );
    assert.ok(
      staleWatchlistDeferred,
      'first watchlist fetch must be in flight'
    );

    // Trigger a newer panel load + forced watchlist refresh so generation and refreshSeq advance
    fetchMode = 'ok';
    refreshHandlers[0]!();
    await flushMicrotasks(12);

    const staleDealsRes = createTrackedResponse({ status: 200, ok: true });
    const staleMerchantsRes = createTrackedResponse({ status: 200, ok: true });
    const staleWatchlistRes = createTrackedResponse({ status: 200, ok: true });

    staleDealsDeferred.resolve(staleDealsRes.response);
    staleMerchantsDeferred.resolve(staleMerchantsRes.response);
    staleWatchlistDeferred.resolve(staleWatchlistRes.response);
    await flushMicrotasks(12);

    for (const [label, tracked] of [
      ['deals stale generation', staleDealsRes],
      ['merchants stale generation', staleMerchantsRes],
      ['watchlist stale refreshSeq', staleWatchlistRes],
    ] as const) {
      assert.equal(
        tracked.getCancelCount(),
        1,
        `${label}: must cancel unread response body`
      );
      assert.equal(
        tracked.getReadAttempts(),
        0,
        `${label}: must not read JSON from stale response`
      );
    }

    // 2g. Throwing response getters still cancel unread response body in catch
    fetchMode = 'throw-getters';
    refreshHandlers[0]!();
    await flushMicrotasks(12);

    for (const feedName of ['deals', 'merchants', 'watchlist'] as const) {
      assert.ok(
        trackedThrow[feedName].length >= 1,
        `Expected throwing-getter fetch for ${feedName}`
      );
      for (const mock of trackedThrow[feedName]) {
        assert.equal(
          mock.getCancelCount(),
          1,
          `${feedName} throwing-getter response must release unread body in catch`
        );
        assert.equal(
          mock.getReadAttempts(),
          0,
          `${feedName} throwing-getter response must not attempt JSON read`
        );
      }
    }

    await new Promise((resolve) => setTimeout(resolve, 25));
    assert.deepEqual(
      unhandled,
      [],
      `Expected zero unhandled rejections, got: ${unhandled.map(String).join('; ')}`
    );
  } finally {
    process.off('unhandledRejection', onUnhandled);
    if (prevChrome === undefined) {
      delete g.chrome;
    } else {
      g.chrome = prevChrome;
    }
    if (prevFetch === undefined) {
      delete g.fetch;
    } else {
      g.fetch = prevFetch;
    }
    if (prevDocument === undefined) {
      delete g.document;
    } else {
      g.document = prevDocument;
    }
  }
}
