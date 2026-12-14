import { afterEach, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import Module from 'node:module';

import { MAX_VALID_VND_PRICE } from '@/lib/rate-domain';

const LONE_SURROGATE_RE =
  /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

let cssStubbed = false;
function stubCssExtension() {
  if (cssStubbed) return;
  cssStubbed = true;
  const moduleWithExtensions = Module as unknown as {
    _extensions?: Record<
      string,
      (mod: { exports: unknown }, filename: string) => void
    >;
  };
  if (moduleWithExtensions._extensions) {
    moduleWithExtensions._extensions['.css'] = (mod) => {
      mod.exports = new Proxy(
        {},
        {
          get: (_target, prop) => (typeof prop === 'string' ? prop : ''),
        }
      );
    };
  }
}

async function loadHeroModule() {
  stubCssExtension();
  return await import('../HeroSearchInspector');
}

async function loadHeroInspectModule() {
  stubCssExtension();
  return await import('../HeroInspectPanel');
}

function makeRevokedProxy<T extends object>(target: T): T {
  const { proxy, revoke } = Proxy.revocable(target, {});
  revoke();
  return proxy;
}

describe('HeroSearchInspector input sanitization and URL guards', () => {
  test('strips lone surrogates before control chars so recombination cannot occur', async () => {
    const { sanitizeHeroSearchInput, sanitizeHeroInspectInput } =
      await loadHeroModule();
    const hostile = '\uD800\u0000\uDC00';
    assert.equal(sanitizeHeroSearchInput(hostile), '');
    assert.equal(sanitizeHeroInspectInput(hostile), '');

    const mixed = `abc\uD800\u0000\u0007\uDC00def`;
    const cleaned = sanitizeHeroSearchInput(mixed);
    assert.equal(cleaned, 'abcdef');
    assert.equal(LONE_SURROGATE_RE.test(cleaned), false);
  });

  test('preserves valid emoji pairs and never splits them at UTF-16 boundaries', async () => {
    const { sanitizeHeroSearchInput } = await loadHeroModule();
    const emoji = '\uD83D\uDE00';
    assert.equal(sanitizeHeroSearchInput(`iPhone ${emoji}`), `iPhone ${emoji}`);

    // 'a' (1) + emoji (2) = 3 code units; maxLen=2 drops the whole emoji rather than leaving a lone surrogate.
    const sliced = sanitizeHeroSearchInput(`a${emoji}b`, 2);
    assert.equal(sliced, 'a');
    assert.equal(LONE_SURROGATE_RE.test(sliced), false);
  });

  test('strips back-to-back control chars and bounds input length', async () => {
    const {
      MAX_HERO_INSPECT_INPUT_LENGTH,
      MAX_HERO_QUERY_LENGTH,
      sanitizeHeroInspectInput,
      sanitizeHeroSearchInput,
    } = await loadHeroModule();
    const withControls = 'iPhone\u0000\u0001\u0007\u001f\u007f 16';
    assert.equal(sanitizeHeroSearchInput(withControls), 'iPhone 16');

    const huge = 'x'.repeat(MAX_HERO_QUERY_LENGTH + 500);
    assert.equal(sanitizeHeroSearchInput(huge).length, MAX_HERO_QUERY_LENGTH);

    const hugeUrl =
      'https://shopee.vn/' + 'a'.repeat(MAX_HERO_INSPECT_INPUT_LENGTH + 500);
    assert.equal(
      sanitizeHeroInspectInput(hugeUrl).length,
      MAX_HERO_INSPECT_INPUT_LENGTH
    );

    assert.equal(sanitizeHeroSearchInput(Symbol('x')), '');
    assert.equal(sanitizeHeroSearchInput(null), '');
    assert.equal(sanitizeHeroSearchInput(12345), '');
  });

  test('sanitizeHeroId rejects prototype keys, path traversal, control chars, and surrogates', async () => {
    const { sanitizeHeroId } = await loadHeroModule();
    assert.equal(sanitizeHeroId('shop-123'), 'shop-123');
    assert.equal(sanitizeHeroId('__proto__'), null);
    assert.equal(sanitizeHeroId('constructor'), null);
    assert.equal(sanitizeHeroId('prototype'), null);
    assert.equal(sanitizeHeroId('.'), null);
    assert.equal(sanitizeHeroId('..'), null);
    assert.equal(sanitizeHeroId('a/b'), null);
    assert.equal(sanitizeHeroId('a?b=1'), null);
    assert.equal(sanitizeHeroId('a#hash'), null);
    assert.equal(sanitizeHeroId('shop\u00001'), null);
    assert.equal(sanitizeHeroId('shop\uD8001'), null);
    assert.equal(sanitizeHeroId(Symbol('id')), null);
  });

  test('parseSafeHeroHttpUrl and isLikelyEcommerceUrl enforce safe http/https without credentials', async () => {
    const { parseSafeHeroHttpUrl, isLikelyEcommerceUrl } =
      await loadHeroModule();
    assert.notEqual(parseSafeHeroHttpUrl('https://shopee.vn/item-i.1.2'), null);
    assert.notEqual(parseSafeHeroHttpUrl('http://tiki.vn/p123'), null);
    assert.equal(
      parseSafeHeroHttpUrl('https://user:pass@shopee.vn/item'),
      null
    );
    assert.equal(parseSafeHeroHttpUrl('https://admin@tiki.vn/p1'), null);
    assert.equal(parseSafeHeroHttpUrl('javascript:alert(1)'), null);
    assert.equal(
      parseSafeHeroHttpUrl('data:text/html,<script>alert(1)</script>'),
      null
    );
    assert.equal(parseSafeHeroHttpUrl('file:///etc/passwd'), null);
    assert.equal(parseSafeHeroHttpUrl('ftp://shopee.vn/item'), null);

    assert.equal(
      isLikelyEcommerceUrl('  \u0000https://shopee.vn/item-i.123.456  '),
      true
    );
    assert.equal(isLikelyEcommerceUrl('shopee.vn/item-i.123.456'), true);
    assert.equal(isLikelyEcommerceUrl('//tiki.vn/p123'), true);
    assert.equal(isLikelyEcommerceUrl('i.88201679.27110898667'), true);

    assert.equal(isLikelyEcommerceUrl('javascript:alert(1)'), false);
    assert.equal(isLikelyEcommerceUrl('javascript:i.123.456'), false);
    assert.equal(isLikelyEcommerceUrl('data:text/plain,shopee.vn/item'), false);
    assert.equal(
      isLikelyEcommerceUrl('https://user:pass@shopee.vn/item'),
      false
    );
    assert.equal(isLikelyEcommerceUrl('//user:pass@shopee.vn/item'), false);
    assert.equal(isLikelyEcommerceUrl('iphone 16 pro max'), false);
    assert.equal(isLikelyEcommerceUrl(Symbol('url')), false);
  });
});

describe('HeroSearchInspector numeric and display guards', () => {
  test('normalizes -0, rejects NaN/Infinity/Symbols/radix strings for prices and counts', async () => {
    const {
      formatHeroInspectorPriceVnd,
      sanitizeHeroInspectorCount,
      sanitizeHeroInspectorPriceVnd,
    } = await loadHeroModule();
    assert.equal(Object.is(sanitizeHeroInspectorPriceVnd(-0), 0), true);
    assert.equal(sanitizeHeroInspectorPriceVnd(Number.NaN), 0);
    assert.equal(sanitizeHeroInspectorPriceVnd(Number.POSITIVE_INFINITY), 0);
    assert.equal(sanitizeHeroInspectorPriceVnd(-500), 0);
    assert.equal(sanitizeHeroInspectorPriceVnd(MAX_VALID_VND_PRICE + 1), 0);
    assert.equal(sanitizeHeroInspectorPriceVnd('0x100000'), 0);
    assert.equal(sanitizeHeroInspectorPriceVnd('0b101010'), 0);
    assert.equal(sanitizeHeroInspectorPriceVnd('0o777777'), 0);
    assert.equal(sanitizeHeroInspectorPriceVnd(Symbol('price')), 0);
    assert.equal(sanitizeHeroInspectorPriceVnd('18000000\u0000'), 0);
    assert.equal(sanitizeHeroInspectorPriceVnd('18000000\uD800'), 0);
    assert.equal(sanitizeHeroInspectorPriceVnd(18_990_000), 18_990_000);

    assert.equal(Object.is(sanitizeHeroInspectorCount(-0), 0), true);
    assert.equal(sanitizeHeroInspectorCount(Number.NaN), 0);
    assert.equal(sanitizeHeroInspectorCount(Number.POSITIVE_INFINITY), 0);
    assert.equal(sanitizeHeroInspectorCount('0x20'), 0);
    assert.equal(sanitizeHeroInspectorCount(Symbol('count')), 0);
    assert.equal(sanitizeHeroInspectorCount(12.9), 12);
    assert.equal(sanitizeHeroInspectorCount(99_999_999, 500), 500);

    assert.equal(formatHeroInspectorPriceVnd(Symbol('p'), 'vi'), '-');
    assert.equal(
      formatHeroInspectorPriceVnd(
        10_000_000,
        'vi',
        makeRevokedProxy({}) as never
      ),
      '10.000.000 ₫'
    );
  });

  test('sanitizeHeroInspectorRating clamps strictly to 5-star scale and rejects hostile inputs', async () => {
    const { sanitizeHeroInspectorRating } = await loadHeroModule();
    assert.equal(sanitizeHeroInspectorRating(4.7, 0), 4.7);
    assert.equal(sanitizeHeroInspectorRating(9.2, 0), 5);
    assert.equal(Object.is(sanitizeHeroInspectorRating(-0, -0, 0), 0), true);
    assert.equal(sanitizeHeroInspectorRating(Symbol('r'), 4.5, 10), 4.5);
    // The marketplace average with 0 authentic reviews is unrated (#3518).
    assert.equal(sanitizeHeroInspectorRating(0, 5, 34, 0), 0);
    assert.equal(sanitizeHeroInspectorRating(0, 5, 34, 2), 5);
    assert.equal(sanitizeHeroInspectorRating('0x4', '0x4', 10), 0);
    assert.equal(sanitizeHeroInspectorRating(0, 4.6, 0), 0);
    assert.equal(
      sanitizeHeroInspectorRating(Number.NaN, Number.POSITIVE_INFINITY, 10),
      0
    );
  });

  test('resolveHeroMerchantTrustBadge and resolveHeroReviewAuthenticityDisplay guard hostile objects', async () => {
    const { resolveHeroMerchantTrustBadge } = await loadHeroModule();
    const { resolveHeroReviewAuthenticityDisplay } =
      await loadHeroInspectModule();
    assert.equal(resolveHeroMerchantTrustBadge(makeRevokedProxy({})), null);
    assert.equal(
      resolveHeroMerchantTrustBadge(Object.create({ trust_score: 95 })),
      null
    );
    const throwingMerchant = {};
    Object.defineProperty(throwingMerchant, 'trust_score', {
      enumerable: true,
      get() {
        throw new Error('boom');
      },
    });
    assert.equal(resolveHeroMerchantTrustBadge(throwingMerchant), null);

    const zeroTrust = resolveHeroMerchantTrustBadge({ trust_score: -0 });
    assert.notEqual(zeroTrust, null);
    assert.equal(Object.is(zeroTrust?.score, 0), true);
    assert.equal(resolveHeroMerchantTrustBadge({ trust_score: '0x50' }), null);

    const copy = {
      formatAuthentic: ({ pct, total }: { pct: string; total: number }) =>
        `${pct} (${total})`,
      emptyLabel: 'No data',
    };
    assert.equal(
      resolveHeroReviewAuthenticityDisplay(makeRevokedProxy({}), 'en', copy),
      null
    );
    assert.equal(
      resolveHeroReviewAuthenticityDisplay(
        Object.create({ total_analyzed: 50, authentic_pct: 90 }),
        'en',
        copy
      ),
      null
    );
    const throwingSummary = {};
    Object.defineProperty(throwingSummary, 'total_analyzed', {
      enumerable: true,
      get() {
        throw new Error('boom');
      },
    });
    assert.equal(
      resolveHeroReviewAuthenticityDisplay(throwingSummary, 'en', copy)
        ?.hasAnalyzedReviews,
      false
    );
  });
});

describe('HeroSearchInspector record and array payload guards', () => {
  test('sanitizeHeroProductSuggestions handles sparse arrays, revoked Proxies, throwing getters, and prototype keys', async () => {
    const { sanitizeHeroProductSuggestions } = await loadHeroModule();
    const sparse: unknown[] = new Array(5);
    sparse[0] = makeRevokedProxy({ id: 'revoked' });

    const throwingItem: Record<string, unknown> = {
      id: 'p-throw',
      slug: 'p-throw',
      name: 'Valid Product',
    };
    Object.defineProperty(throwingItem, 'brand', {
      enumerable: true,
      get() {
        throw new Error('getter boom');
      },
    });
    sparse[1] = throwingItem;

    const polluted = JSON.parse(
      '{"id":"p-ok","slug":"iphone-16","name":"iPhone\\u0000 16","brand":"Apple","min_price":20000000,"merchant_count":5,"__proto__":{"polluted":true}}'
    );
    sparse[3] = polluted;

    const result = sanitizeHeroProductSuggestions(sparse);
    assert.equal(result.length, 2);
    assert.equal(result[0]?.id, 'p-throw');
    assert.equal(result[0]?.brand, '');
    assert.equal(result[1]?.id, 'p-ok');
    assert.equal(result[1]?.name, 'iPhone 16');
    assert.equal(Object.hasOwn(result[1] as object, '__proto__'), false);
    assert.equal(({} as Record<string, unknown>).polluted, undefined);
  });

  test('sanitizeHeroMerchantSuggestions handles hostile arrays and entries', async () => {
    const { sanitizeHeroMerchantSuggestions } = await loadHeroModule();
    const sparse: unknown[] = new Array(4);
    sparse[0] = makeRevokedProxy({ id: 'm1' });
    sparse[2] = {
      id: 'shop-1',
      name: 'Apple\uD800\u0000\uDC00 Flagship',
      platform: 'shopee',
      platform_shop_id: '88201679',
      is_official: true,
      trust_score: 92,
      dosafe_risk_score: 5,
    };
    const out = sanitizeHeroMerchantSuggestions(sparse);
    assert.equal(out.length, 1);
    assert.equal(out[0]?.id, 'shop-1');
    assert.equal(out[0]?.name, 'Apple Flagship');
    assert.deepEqual(sanitizeHeroMerchantSuggestions(makeRevokedProxy([])), []);
  });

  test('sanitizeHeroInspectResult and verdict helpers guard revoked Proxies, sparse allOffers, and throwing getters', async () => {
    const {
      buildHeroCompareItem,
      resolveHeroItemEntityType,
      resolveHeroProductDisplayName,
    } = await loadHeroModule();
    const {
      resolveHeroInspectBestPriceVnd,
      resolveHeroInspectDiscountAnalysis,
      sanitizeHeroInspectResult,
    } = await loadHeroInspectModule();
    assert.equal(sanitizeHeroInspectResult(makeRevokedProxy({})), null);
    assert.equal(sanitizeHeroInspectResult(null), null);
    assert.equal(sanitizeHeroInspectResult([]), null);

    const sparseOffers: unknown[] = new Array(4);
    sparseOffers[0] = makeRevokedProxy({ id: 'bad' });
    sparseOffers[2] = {
      id: 'offer-1',
      price_current: 19_500_000,
      currency: 'VND',
      availability: 'in_stock',
    };

    const rawInspect: Record<string, unknown> = {
      query: '  https://shopee.vn/item-i.1.2\u0000 ',
      parsedUrl: { platform: 'shopee\u0000' },
      masterProduct: {
        id: 'mp-1',
        slug: 'iphone-16',
        name: 'iPhone 16',
        brand: 'Apple',
        category_id: 'smartphones',
        images: ['https://cdn.example.com/a.jpg', 123, null],
      },
      merchantProfile: {
        id: 'shop-1',
        name: 'Apple Store',
        platform: 'shopee',
        is_official: true,
        product_count: 15.8,
        review_risk_score: -0,
      },
      allOffers: sparseOffers,
    };

    const sanitized = sanitizeHeroInspectResult(rawInspect);
    assert.notEqual(sanitized, null);
    assert.equal(sanitized?.query, 'https://shopee.vn/item-i.1.2');
    assert.equal(sanitized?.parsedUrl.platform, 'shopee');
    assert.equal(sanitized?.allOffers.length, 1);
    assert.equal(sanitized?.merchantProfile?.product_count, 15);
    assert.equal(
      Object.is(sanitized?.merchantProfile?.review_risk_score, 0),
      true
    );

    assert.equal(
      resolveHeroItemEntityType(makeRevokedProxy({}) as never),
      'product'
    );
    assert.equal(
      resolveHeroProductDisplayName(makeRevokedProxy({}) as never, 'en'),
      ''
    );
    assert.equal(
      resolveHeroInspectBestPriceVnd(makeRevokedProxy({}) as never),
      0
    );
    assert.equal(
      resolveHeroInspectDiscountAnalysis(makeRevokedProxy({}) as never),
      null
    );

    const compareItem = buildHeroCompareItem(makeRevokedProxy({}) as never);
    assert.equal(compareItem.min_price, 0);
    assert.equal(compareItem.slug, '');
  });
});

describe('HeroSearchInspector bounded JSON and fetch hardening', () => {
  const originalFetch = globalThis.fetch;

  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  test('readBoundedHeroJson cancels unread body on non-JSON content-type and oversized content-length', async () => {
    const { MAX_HERO_RESPONSE_BYTES, readBoundedHeroJson } =
      await loadHeroModule();
    let htmlCancelled = false;
    const htmlResp = {
      headers: new Headers({ 'content-type': 'text/html' }),
      body: {
        cancel: () => {
          htmlCancelled = true;
          return Promise.resolve();
        },
      },
      text: async () => '<html></html>',
    } as unknown as Response;
    assert.equal(await readBoundedHeroJson(htmlResp), null);
    assert.equal(htmlCancelled, true);

    let bigCancelled = false;
    const bigResp = {
      headers: new Headers({
        'content-type': 'application/json',
        'content-length': String(MAX_HERO_RESPONSE_BYTES + 1),
      }),
      body: {
        cancel: () => {
          bigCancelled = true;
          return Promise.resolve();
        },
      },
      text: async () => '{}',
    } as unknown as Response;
    assert.equal(await readBoundedHeroJson(bigResp), null);
    assert.equal(bigCancelled, true);

    const hugeBodyResp = {
      headers: new Headers({ 'content-type': 'application/json' }),
      text: async () => 'a'.repeat(128),
    } as unknown as Response;
    assert.equal(await readBoundedHeroJson(hugeBodyResp, 64), null);
  });

  test('fetchHeroMerchantSuggestions uses redirect error, cancels non-OK bodies, and sanitizes data', async () => {
    const { fetchHeroMerchantSuggestions } = await loadHeroModule();
    let capturedInit: RequestInit | undefined;
    let nonOkCancelled = false;

    globalThis.fetch = (async (
      _url: string | URL | Request,
      init?: RequestInit
    ) => {
      capturedInit = init;
      return {
        ok: false,
        status: 503,
        headers: new Headers({ 'content-type': 'text/plain' }),
        body: {
          cancel: () => {
            nonOkCancelled = true;
            return Promise.resolve();
          },
        },
      } as unknown as Response;
    }) as typeof fetch;

    const controller = new AbortController();
    const failed = await fetchHeroMerchantSuggestions('apple', controller);
    assert.equal(failed, null);
    assert.equal(capturedInit?.redirect, 'error');
    assert.equal(nonOkCancelled, true);

    globalThis.fetch = (async () =>
      ({
        ok: true,
        status: 200,
        headers: new Headers({ 'content-type': 'application/json' }),
        text: async () =>
          JSON.stringify({
            data: [
              {
                id: 'shop-88',
                name: 'Apple\u0000 Official',
                platform: 'shopee',
                platform_shop_id: '88',
                is_official: true,
                trust_score: 96,
                dosafe_risk_score: 4,
              },
            ],
          }),
      }) as unknown as Response) as typeof fetch;

    const okItems = await fetchHeroMerchantSuggestions('apple', controller);
    assert.notEqual(okItems, null);
    assert.equal(okItems?.length, 1);
    assert.equal(okItems?.[0]?.name, 'Apple Official');
  });

  test('startHeroUrlLookupFetch rejects oversized OK payloads and skips empty sanitized input', async () => {
    const { MAX_HERO_RESPONSE_BYTES } = await loadHeroModule();
    const { startHeroUrlLookupFetch } = await loadHeroInspectModule();
    let fetchCalled = false;
    globalThis.fetch = (async () => {
      fetchCalled = true;
      return {} as Response;
    }) as typeof fetch;

    const abortRef: { current: AbortController | null } = { current: null };
    const events: string[] = [];
    await startHeroUrlLookupFetch('\uD800\u0000\uDC00   ', 'vi', abortRef, {
      onStart: () => events.push('start'),
      onSuccess: () => events.push('success'),
      onError: (m) => events.push(`error:${m}`),
      onClearLoading: () => events.push('clear'),
      fallbackLookupFailedMessage: 'Failed',
      fallbackConnectionMessage: 'Conn',
    });
    assert.equal(fetchCalled, false);
    assert.deepEqual(events, []);

    let cancelled = false;
    globalThis.fetch = (async () =>
      ({
        ok: true,
        status: 200,
        headers: new Headers({
          'content-type': 'application/json',
          'content-length': String(MAX_HERO_RESPONSE_BYTES + 10),
        }),
        body: {
          cancel: () => {
            cancelled = true;
            return Promise.resolve();
          },
        },
        text: async () => '{}',
      }) as unknown as Response) as typeof fetch;

    const oversizedEvents: string[] = [];
    await startHeroUrlLookupFetch(
      'https://shopee.vn/item-i.1.2',
      'vi',
      abortRef,
      {
        onStart: () => oversizedEvents.push('start'),
        onSuccess: () => oversizedEvents.push('success'),
        onError: (m) => oversizedEvents.push(`error:${m}`),
        onClearLoading: () => oversizedEvents.push('clear'),
        fallbackLookupFailedMessage: 'Failed',
        fallbackConnectionMessage: 'Conn',
      }
    );
    assert.equal(cancelled, true);
    assert.deepEqual(oversizedEvents, ['start', 'error:Failed', 'clear']);
  });
});
