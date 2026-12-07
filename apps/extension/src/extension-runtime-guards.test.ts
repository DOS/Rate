/// <reference types="node" />
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { ExtensionObservationV1 } from '@repo/shared-data/rules';
import {
  CheckoutLookupCoordinator,
  buildCartItemLookupSignal,
  buildCartItemsSignature,
  buildCartLookupCacheKey,
  detectCheckoutPlatform,
  evaluateCheckoutItemTrap,
  extractCartLineItems,
  foldCheckoutAscii,
  isForbiddenCheckoutNode,
  looksLikePiiText,
  sanitizeCartLineItems,
  sanitizeRateComparisonUrl,
} from './extractors/checkout-detector.js';
import {
  cleanExtractedProductTitle,
  detectEcommercePlatform,
  extractIdsFromUrl,
  extractPriceFromJsonLdOffers,
  extractProductSignalFromDom,
  extractRatingFromJsonLd,
  extractSafePathnameFromCanonicalUrl,
  extractSelectedVariantFromDom,
  extractSkuId,
  extractStockFromJsonLdOffers,
  flattenJsonLdEntities,
  isUsefulTitleSpecSegment,
  parseVndPriceText,
  pickVariantOffer,
  sanitizeAnPhatItemId,
  sanitizeProductUrl,
} from './extractors/ecommerce-detector.js';
import {
  HOLD_UNTIL_KEY,
  ObservationClient,
  PENDING_ERASURE_KEY,
  SUBMITTER_KEY,
  normalizeObservationOrigin,
  releaseResponseBody,
} from './background/observation-client.js';
import {
  buildPillAriaLabel,
  resolveActionBadge,
  resolvePillTheme,
  verdictTexts,
} from './verdict-display.js';
import {
  DEFAULT_RATE_LIMIT_COOLDOWN_SECONDS,
  LookupCooldown,
  RateLimitRetry,
  cooldownSecondsLeft,
  parseRetryAfterSeconds,
  rateLimitedUntilMs,
} from './rate-limit.js';
import {
  applyDocumentMessages,
  contentLangAttr,
  contentTextHtml,
  escapeHtml,
  formatCatalogueEntry,
  isForeignVietnamese,
  isVietnameseText,
  resolveExtensionMasterDisplayName,
  t,
  tHtml,
} from './i18n.js';
import {
  buildSvgSparkline,
  cheapestBuyableOfferId,
  classifyLookupFailure,
  extractLivePricesFromWatchlistResponse,
  orderOffersForPanel,
  renderActionRowsHtml,
  renderLookupErrorHtml,
  renderOffersCardHtml,
  renderPinAlertButtonHtml,
  renderPinnedAlertsCardHtml,
  renderReviewCardHtml,
  renderVariantPickerHtml,
  sanitizePinnedAlerts,
  sortMerchantTrustFeed,
} from './sidepanel/panel-view.js';
import type {
  ExtensionLookupData,
  ExtractedCartLineItem,
  SupportedEcommercePlatform,
} from './types.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const LONE_SURROGATE_RE =
  /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

function makeRevokedProxy<T extends object>(target: T): T {
  const { proxy, revoke } = Proxy.revocable(target, {});
  revoke();
  return proxy;
}

function makeThrowingObject(keys: readonly string[]): Record<string, unknown> {
  const obj: Record<string, unknown> = {};
  for (const key of keys) {
    Object.defineProperty(obj, key, {
      enumerable: true,
      get() {
        throw new Error(`throwing getter: ${key}`);
      },
    });
  }
  return obj;
}

function makeThrowingArray(): unknown[] {
  const arr: unknown[] = [];
  Object.defineProperty(arr, 0, {
    enumerable: true,
    get() {
      throw new Error('throwing array element');
    },
  });
  arr.length = 1;
  return arr;
}

async function testCheckoutDetectorGuards(): Promise<void> {
  const revokedObj = makeRevokedProxy({});
  const revokedArr = makeRevokedProxy([]);

  // 1. Non-string, control-char, lone-surrogate, and non-http/https URLs
  for (const badUrl of [
    null,
    undefined,
    123,
    {},
    revokedObj,
    'javascript:alert(1)',
    'data:text/html,<script>alert(1)</script>',
    'file:///etc/passwd',
    'ftp://shopee.vn/cart',
    'http://shopee.vn/cart',
    'https://user:pass@shopee.vn/cart',
    'not a valid url',
  ]) {
    assert.equal(detectCheckoutPlatform(badUrl as unknown as string), null);
  }

  assert.equal(
    detectCheckoutPlatform('https://shopee.vn/cart\u0000\uD800'),
    'shopee'
  );
  assert.equal(foldCheckoutAscii(123 as unknown as string), '');
  const folded = foldCheckoutAscii('\u0110i\u00ean\uD800 tho\u1ea1i\uDC00');
  assert.equal(LONE_SURROGATE_RE.test(folded), false);
  assert.equal(folded, 'dien thoai');

  // Surrogate-safe truncation in looksLikePiiText
  assert.equal(looksLikePiiText(null as unknown as string), false);
  assert.equal(looksLikePiiText(`${'😀'.repeat(510)} user@example.com`), false);
  assert.equal(looksLikePiiText('Contact \uD800 test@example.com'), true);

  // sanitizeRateComparisonUrl rejects dangerous schemes and lone surrogates
  for (const badHref of [
    null,
    undefined,
    42,
    revokedObj,
    'javascript:alert(1)',
    'data:text/html,hi',
    'https://evil.example/smartphones/iphone',
    '//evil.example/path',
    '/\\evil.example/path',
    'https://user:pass@rate.vn/smartphones/iphone',
  ]) {
    const out = sanitizeRateComparisonUrl(badHref);
    assert.equal(out, 'https://rate.vn');
  }
  const cleanRateHref = sanitizeRateComparisonUrl(
    'https://rate.vn/smartphones/iphone\uD800\u0007'
  );
  assert.equal(LONE_SURROGATE_RE.test(cleanRateHref), false);
  assert.equal(new URL(cleanRateHref).hostname, 'rate.vn');

  // 2. Prototype-pollution keys, revoked Proxies, and throwing DOM getters
  assert.equal(isForbiddenCheckoutNode(null), true);
  assert.equal(isForbiddenCheckoutNode(revokedObj), true);
  assert.equal(
    isForbiddenCheckoutNode(
      makeThrowingObject([
        'nodeType',
        'nodeName',
        'tagName',
        'hidden',
        'isContentEditable',
        'getAttribute',
        'hasAttribute',
      ])
    ),
    false
  );

  const throwingDoc = makeThrowingObject(['querySelectorAll', 'querySelector']);
  assert.deepEqual(
    extractCartLineItems(
      throwingDoc as unknown as Document,
      'https://shopee.vn/cart'
    ),
    []
  );
  assert.deepEqual(
    extractCartLineItems(
      revokedObj as unknown as Document,
      'https://shopee.vn/cart'
    ),
    []
  );

  // sanitizeCartLineItems with revoked proxy, throwing array, negative/-0/NaN/Infinity/unsafe prices
  assert.deepEqual(
    sanitizeCartLineItems(revokedArr, 'https://shopee.vn/cart'),
    []
  );
  assert.deepEqual(
    sanitizeCartLineItems(makeThrowingArray(), 'https://shopee.vn/cart'),
    []
  );
  assert.deepEqual(
    sanitizeCartLineItems(
      [
        revokedObj,
        makeThrowingObject(['title', 'unitPriceVnd', 'productUrl']),
        { title: 'iPhone 16 Pro 256GB', productUrl: null, unitPriceVnd: -100 },
        { title: 'iPhone 16 Pro 256GB', productUrl: null, unitPriceVnd: -0 },
        { title: 'iPhone 16 Pro 256GB', productUrl: null, unitPriceVnd: NaN },
        {
          title: 'iPhone 16 Pro 256GB',
          productUrl: null,
          unitPriceVnd: Infinity,
        },
        {
          title: 'iPhone 16 Pro 256GB',
          productUrl: null,
          unitPriceVnd: Number.MAX_SAFE_INTEGER + 1,
        },
        {
          title: 'Valid Phone \uD800\u0007 256GB',
          productUrl: 'javascript:alert(1)',
          unitPriceVnd: 15_000_000,
        },
      ],
      'https://shopee.vn/cart'
    ),
    [
      {
        title: 'Valid Phone 256GB',
        productUrl: null,
        unitPriceVnd: 15_000_000,
      },
    ]
  );

  // buildCartItemsSignature guards
  assert.equal(
    buildCartItemsSignature(
      'javascript:alert(1)',
      revokedArr as unknown as ExtractedCartLineItem[]
    ),
    '["",[]]'
  );
  const sigJson = buildCartItemsSignature('https://shopee.vn/cart', [
    revokedObj as unknown as ExtractedCartLineItem,
    makeThrowingObject([
      'title',
      'unitPriceVnd',
      'productUrl',
    ]) as unknown as ExtractedCartLineItem,
    { title: 'Negative', productUrl: null, unitPriceVnd: -50_000 },
    { title: 'NaN item', productUrl: null, unitPriceVnd: NaN },
    { title: 'Inf item', productUrl: null, unitPriceVnd: Infinity },
    {
      title: 'Zero\u0000\uD800 item',
      productUrl: 'data:text/plain,evil',
      unitPriceVnd: -0,
    },
  ]);
  const parsedSig = JSON.parse(sigJson) as [
    string,
    Array<[string, string, number]>,
  ];
  assert.equal(parsedSig[0], 'https://shopee.vn/cart');
  assert.equal(parsedSig[1].length, 1);
  assert.equal(parsedSig[1][0]![0], '');
  assert.equal(LONE_SURROGATE_RE.test(parsedSig[1][0]![1]), false);
  assert.equal(Object.is(parsedSig[1][0]![2], -0), false);
  assert.equal(parsedSig[1][0]![2], 0);

  // buildCartItemLookupSignal and buildCartLookupCacheKey guards
  const badSignal = buildCartItemLookupSignal(
    '__proto__' as unknown as SupportedEcommercePlatform,
    {
      title: 'Title\u0000\uD800',
      productUrl: 'javascript:alert(1)',
      unitPriceVnd: -0,
    }
  );
  assert.equal(badSignal.platform, 'shopee');
  assert.equal(badSignal.canonicalUrl, '');
  assert.equal(badSignal.price, null);
  assert.equal(LONE_SURROGATE_RE.test(badSignal.title), false);

  const badSignalNeg = buildCartItemLookupSignal('shopee', {
    title: 'Phone',
    productUrl: 'data:text/html,x',
    unitPriceVnd: -500_000,
  });
  assert.equal(badSignalNeg.price, null);
  assert.equal(badSignalNeg.canonicalUrl, '');

  const cacheKey = buildCartLookupCacheKey(
    'javascript:alert(1)',
    'constructor' as unknown as SupportedEcommercePlatform,
    revokedObj as unknown as ExtractedCartLineItem
  );
  const parsedKey = JSON.parse(cacheKey) as string[];
  assert.equal(parsedKey[0], 'https://rate.vn');
  assert.equal(parsedKey[1], '');

  // evaluateCheckoutItemTrap guards
  assert.equal(
    evaluateCheckoutItemTrap(
      revokedObj as unknown as ExtractedCartLineItem,
      revokedObj as unknown as ExtensionLookupData
    ),
    null
  );
  assert.equal(
    evaluateCheckoutItemTrap(
      {
        title: 'Phone',
        productUrl: null,
        unitPriceVnd: Number.MAX_SAFE_INTEGER + 1,
      },
      {
        matchStatus: 'exact_listing',
        priceAssessment: { marketMedianPrice: 10_000_000 },
      } as unknown as ExtensionLookupData
    ),
    null
  );

  // CheckoutLookupCoordinator guards (options, surrogate-safe cache id, revoked and throwing fetcher)
  const coordinator = new CheckoutLookupCoordinator({
    ttlMs: Number.MAX_SAFE_INTEGER + 1,
    maxEntries: -5,
    maxConcurrency: NaN,
    now: () => -0,
  });
  const astralKey = `${'😀'.repeat(600)}\u0000\uD800`;
  const coordRes = await coordinator.lookupItem(astralKey, async () => ({
    ok: true,
    data: null,
  }));
  assert.equal(coordRes.ok, true);
  assert.equal(coordRes.cached, false);
  const coordHit = await coordinator.lookupItem(astralKey, async () => {
    throw new Error('should use cache');
  });
  assert.equal(coordHit.cached, true);
  const badFetcherRes = await coordinator.lookupItem(
    'k',
    null as unknown as () => Promise<{
      ok: boolean;
      data: ExtensionLookupData | null;
    }>
  );
  assert.deepEqual(badFetcherRes, { ok: false, data: null, cached: false });
}

function testEcommerceDetectorGuards(): void {
  const revokedObj = makeRevokedProxy({});
  const revokedArr = makeRevokedProxy([]);

  // 1. Prototype-pollution platform keys in extractIdsFromUrl
  for (const pollutedPlatform of [
    '__proto__',
    'constructor',
    'prototype',
    'unknown-store',
  ]) {
    assert.deepEqual(
      extractIdsFromUrl(
        pollutedPlatform as unknown as SupportedEcommercePlatform,
        'https://cellphones.com.vn/iphone-16-pro-max.html'
      ),
      { externalItemId: null, externalShopId: null }
    );
  }

  // 2. Non-http/https URLs and lone surrogates
  for (const badUrl of [
    null,
    undefined,
    99,
    'javascript:alert(1)',
    'data:text/html,-i12345.html',
    'vbscript:msgbox(1)',
    'file:///etc/passwd',
    'blob:https://shopee.vn/123',
    'ftp://shopee.vn/foo-i.1.2',
    'https://user:pass@shopee.vn/foo-i.1.2',
  ]) {
    assert.equal(sanitizeProductUrl(badUrl as unknown as string), null);
    assert.equal(detectEcommercePlatform(badUrl as unknown as string), null);
    assert.equal(
      extractSafePathnameFromCanonicalUrl(badUrl as unknown as string),
      null
    );
    assert.deepEqual(extractIdsFromUrl('shopee', badUrl as unknown as string), {
      externalItemId: null,
      externalShopId: null,
    });
  }

  // 3. Numeric guards: -0, negative, NaN, Infinity, non-safe-integer
  for (const badPrice of [
    -0,
    -50_000,
    0,
    NaN,
    Infinity,
    -Infinity,
    Number.MAX_SAFE_INTEGER + 1,
    '-50.000\u0111',
    '\u2212100.000\u0111',
  ]) {
    assert.equal(parseVndPriceText(badPrice), null);
  }

  // extractSkuId rejects negative numbers, non-safe integers, and non-http URLs
  assert.equal(extractSkuId('shopee', 'javascript:alert(1)', -123), null);
  assert.equal(
    extractSkuId(
      'shopee',
      'https://shopee.vn/x-i.1.2',
      Number.MAX_SAFE_INTEGER + 1
    ),
    null
  );
  assert.equal(extractSkuId('shopee', 'https://shopee.vn/x-i.1.2', -0), '0');
  assert.equal(extractSkuId('tiki', 'data:text/html,?spid=12345', null), null);

  // extractRatingFromJsonLd rejects negative strings, hex literals, control chars, -0, NaN, Infinity
  assert.deepEqual(
    extractRatingFromJsonLd({
      ratingValue: '0x4',
      reviewCount: '-150',
    }),
    { ratingStar: null, ratingCount: null }
  );
  assert.deepEqual(
    extractRatingFromJsonLd({
      ratingValue: '\u00004.5',
      reviewCount: '150\u0000',
    }),
    { ratingStar: null, ratingCount: null }
  );
  assert.deepEqual(
    extractRatingFromJsonLd({
      ratingValue: -0,
      reviewCount: -0,
    }),
    { ratingStar: null, ratingCount: null }
  );
  assert.deepEqual(
    extractRatingFromJsonLd({
      ratingValue: Infinity,
      reviewCount: NaN,
    }),
    { ratingStar: null, ratingCount: null }
  );
  assert.deepEqual(extractRatingFromJsonLd(revokedObj), {
    ratingStar: null,
    ratingCount: null,
  });

  // flattenJsonLdEntities handles -0 depth, negative depth, NaN, revoked proxies
  assert.deepEqual(flattenJsonLdEntities({ '@type': 'Product' }, -0), [
    { '@type': 'Product' },
  ]);
  assert.deepEqual(flattenJsonLdEntities({ '@type': 'Product' }, -1), []);
  assert.deepEqual(flattenJsonLdEntities({ '@type': 'Product' }, NaN), []);
  assert.deepEqual(flattenJsonLdEntities(revokedObj), []);
  assert.deepEqual(flattenJsonLdEntities(revokedArr), []);

  // sanitizeAnPhatItemId strips control chars and lone surrogates
  const anPhatId = sanitizeAnPhatItemId('/laptop-asus\u0000\uD800-pro/');
  assert.equal(LONE_SURROGATE_RE.test(anPhatId), false);
  assert.equal(anPhatId, 'ap-laptop-asus-pro');

  // cleanExtractedProductTitle and isUsefulTitleSpecSegment surrogate safety
  const cleanedTitle = cleanExtractedProductTitle(
    `${'😀'.repeat(600)}\u0000\uD800 | Shopee`
  );
  assert.equal(LONE_SURROGATE_RE.test(cleanedTitle), false);
  assert.equal(isUsefulTitleSpecSegment(null as unknown as string), false);
  assert.equal(isUsefulTitleSpecSegment('256GB\u0000\uD800'), true);

  // Revoked Proxy and throwing getters in DOM/JSON-LD extractors
  assert.equal(
    extractProductSignalFromDom(
      revokedObj as unknown as Document,
      'https://shopee.vn/item-i.1.2'
    ),
    null
  );
  assert.equal(
    extractSelectedVariantFromDom(revokedObj as unknown as Document),
    null
  );
  assert.deepEqual(extractPriceFromJsonLdOffers(revokedObj), {
    price: null,
    originalPrice: null,
  });
  assert.deepEqual(extractStockFromJsonLdOffers(revokedArr), {
    stockState: null,
    stockQty: null,
  });
  assert.equal(
    pickVariantOffer(
      revokedArr as unknown as Record<string, unknown>[],
      '256GB'
    ),
    null
  );
}

async function testObservationClientGuards(): Promise<void> {
  const revokedObj = makeRevokedProxy({});
  const revokedArr = makeRevokedProxy([]);

  // 1. normalizeObservationOrigin rejects non-strings, dangerous schemes, malformed URLs, proto keys
  for (const badOrigin of [
    null,
    undefined,
    123,
    {},
    revokedObj,
    '',
    'not-a-url',
    '__proto__',
    'constructor',
    'prototype',
    'javascript:alert(1)',
    'data:text/html,hi',
    'file:///etc/passwd',
    'ftp://rate.vn',
    'chrome-extension://abcdef/page.html',
    'https://user:pass@rate.vn',
    'https://rate.vn?a=1',
    'https://rate.vn#hash',
    'https://rate.vn/\u0000api',
    'https://rate.vn/has space',
  ]) {
    assert.equal(
      normalizeObservationOrigin(badOrigin as unknown as string),
      '',
      `Expected empty origin for ${typeof badOrigin === 'string' ? badOrigin : typeof badOrigin}`
    );
  }
  const normalizedValid = normalizeObservationOrigin('https://RATE.VN///');
  assert.equal(normalizedValid, 'https://rate.vn');
  assert.equal(new URL(normalizedValid).protocol, 'https:');
  assert.equal(new URL(normalizedValid).hostname, 'rate.vn');

  // 2. releaseResponseBody handles revoked proxies and throwing getters
  releaseResponseBody(null);
  releaseResponseBody(undefined);
  releaseResponseBody(revokedObj as unknown as Response);
  releaseResponseBody(
    makeThrowingObject(['body']) as unknown as {
      body?: { cancel?: () => unknown } | null;
    }
  );
  releaseResponseBody({
    body: {
      cancel() {
        return Promise.reject(new Error('cancel failed'));
      },
    },
  });

  // 3. ObservationClient resilient to poisoned storage, throwing clock, invalid URLs/paths
  const store = new Map<string, unknown>([
    [SUBMITTER_KEY, revokedObj],
    [PENDING_ERASURE_KEY, revokedArr],
    [
      HOLD_UNTIL_KEY,
      Object.assign(Object.create(null), {
        __proto__: Date.now() + 60_000,
        constructor: Date.now() + 60_000,
        prototype: Date.now() + 60_000,
        'javascript:alert(1)': Date.now() + 60_000,
        'https://rate.vn': NaN,
      }),
    ],
  ]);

  let fetchCount = 0;
  const seenHeaders: Array<Record<string, string>> = [];
  const client = new ObservationClient({
    storage: {
      get: async (key) => (store.has(key) ? { [key]: store.get(key) } : {}),
      set: async (items) => {
        for (const [k, v] of Object.entries(items)) store.set(k, v);
      },
      remove: async (key) => {
        store.delete(key);
      },
    },
    fetch: async (_url, init) => {
      fetchCount += 1;
      seenHeaders.push((init.headers as Record<string, string>) ?? {});
      return new Response(
        JSON.stringify({
          submitterId: '11111111-1111-4111-8111-111111111111',
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    },
    now: () => {
      throw new Error('clock boom');
    },
    extensionVersion: '2.0.0\r\n\uD800',
    optedIn: async () => true,
    submitterPath: '/api/v1/rate/extension/submitter',
    observationPath: '/api/v1/rate/extension/observations',
  });

  const dummyObs = {
    schema_version: 1,
    marketplace: 'shopee',
    listing_url: 'https://shopee.vn/item-i.1.2',
    external_item_id: '2',
    external_shop_id: '1',
    sku_id: null,
    variant_label: null,
    price_vnd: 10_000_000,
    list_price_vnd: null,
    stock_state: 'in_stock',
    stock_qty: 5,
    observed_at: new Date().toISOString(),
    extractor: { source: 'dom', extension_version: '2.0.0' },
  } as ExtensionObservationV1;

  // Dangerous origins must never call fetch
  await client.send('javascript:alert(1)', dummyObs);
  await client.send('data:text/html,evil', dummyObs);
  await client.syncServer('not-a-url');
  assert.equal(fetchCount, 0);

  // Valid origin succeeds despite poisoned storage + throwing clock, and sanitizes version header
  await client.send('https://rate.vn', dummyObs);
  assert.equal(fetchCount, 2);
  assert.equal(seenHeaders[0]?.['X-Rate-Extension-Version'], '2.0.0');

  // Poisoned pending erasure array with throwing element does not crash retryErasures
  store.set(PENDING_ERASURE_KEY, makeThrowingArray());
  await client.retryErasures();

  // Invalid request paths must not call fetch
  let badPathFetchCount = 0;
  const badPathClient = new ObservationClient({
    storage: {
      get: async () => ({}),
      set: async () => {},
      remove: async () => {},
    },
    fetch: async () => {
      badPathFetchCount += 1;
      return new Response(null, { status: 200 });
    },
    now: () => -0,
    extensionVersion: '2.0.0',
    optedIn: async () => true,
    submitterPath: '//evil.example/steal',
    observationPath: '/api\r\n/obs',
  });
  await badPathClient.send('https://rate.vn', dummyObs);
  assert.equal(badPathFetchCount, 0);

  // Single-read extensionVersion getter (returns valid version on 1st read, throws on 2nd)
  // and non-safe-integer clock fallback in safeNow()
  let versionReads = 0;
  const singleReadHeaders: Array<Record<string, string>> = [];
  const singleReadDeps = {
    storage: {
      get: async () => ({}),
      set: async () => {},
      remove: async () => {},
    },
    fetch: async (_url: string, init: RequestInit) => {
      singleReadHeaders.push((init.headers as Record<string, string>) ?? {});
      return new Response(
        JSON.stringify({
          submitterId: '22222222-2222-4222-8222-222222222222',
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    },
    now: () => Number.MAX_SAFE_INTEGER + 100,
    get extensionVersion(): string {
      versionReads += 1;
      if (versionReads === 1) return '2.0.0';
      throw new Error(
        'second read should not happen within one headers() call'
      );
    },
    optedIn: async () => true,
    submitterPath: '/api/v1/rate/extension/submitter',
    observationPath: '/api/v1/rate/extension/observations',
  };
  const singleReadClient = new ObservationClient(singleReadDeps);
  await singleReadClient.send('https://rate.vn', dummyObs);
  assert.equal(singleReadHeaders.length, 2);
  assert.equal(singleReadHeaders[0]?.['X-Rate-Extension-Version'], '2.0.0');
  assert.equal(singleReadHeaders[1]?.['X-Rate-Extension-Version'], '');
  assert.equal(versionReads, 2);
}

function testVerdictDisplayGuards(): void {
  const revokedObj = makeRevokedProxy({});
  const revokedArr = makeRevokedProxy([]);

  // 1. Revoked proxies, non-plain built-ins, and throwing getters
  for (const badInput of [
    null,
    undefined,
    42,
    'string',
    [],
    new Date(),
    new Map(),
    new Set(),
    /regex/,
    revokedObj,
  ]) {
    assert.deepEqual(
      verdictTexts(badInput as unknown as Parameters<typeof verdictTexts>[0]),
      { label: '', explanation: '' }
    );
    assert.deepEqual(
      resolveActionBadge(
        badInput as unknown as Parameters<typeof resolveActionBadge>[0]
      ),
      { text: '', color: null }
    );
  }
  const throwingAssessment = makeThrowingObject([
    'badgeLabel',
    'explanation',
    'messageKey',
    'messageParams',
    'currency',
    'matchStatus',
    'isAccessoryOrPart',
    'priceAssessment',
  ]);
  assert.deepEqual(
    verdictTexts(
      throwingAssessment as unknown as Parameters<typeof verdictTexts>[0]
    ),
    { label: '', explanation: '' }
  );
  assert.deepEqual(
    resolveActionBadge(
      throwingAssessment as unknown as Parameters<typeof resolveActionBadge>[0]
    ),
    { text: '?', color: '#6b7280' }
  );

  // 2. Prototype-pollution messageKey and control-char / lone-surrogate sanitization in fallback
  for (const key of ['__proto__', 'constructor', 'prototype']) {
    const res = verdictTexts({
      badgeLabel: 'Safe\u0000\uD800 Label',
      explanation: 'Safe\u0007\uDC00 Explanation',
      messageKey: key,
      messageParams: { effectivePrice: 10_000_000 },
    });
    assert.equal(LONE_SURROGATE_RE.test(res.label), false);
    assert.equal(LONE_SURROGATE_RE.test(res.explanation), false);
    assert.equal(res.label, 'Safe Label');
    assert.equal(res.explanation, 'Safe Explanation');
  }

  // 3. Invalid pct / NaN / Infinity / huge pct fall back to sanitized server text
  for (const badPct of [NaN, Infinity, -Infinity, 1e20]) {
    const res = verdictTexts({
      badgeLabel: 'Fallback',
      explanation: 'Fallback expl',
      messageKey: 'above_market',
      messageParams: {
        effectivePrice: 20_000_000,
        marketMedianPrice: 18_000_000,
        vsMarketMedianPct: badPct,
      },
    });
    assert.deepEqual(res, { label: 'Fallback', explanation: 'Fallback expl' });
  }

  // -0 percentage is normalized cleanly to "0" (not "-0")
  const zeroPctRes = verdictTexts({
    badgeLabel: 'Fallback',
    explanation: 'Fallback expl',
    messageKey: 'above_market',
    messageParams: {
      effectivePrice: 20_000_000,
      marketMedianPrice: 20_000_000,
      vsMarketMedianPct: -0,
    },
  });
  assert.equal(zeroPctRes.label.includes('-0'), false);

  // Lone surrogates stripped from keyword param
  const keywordRes = verdictTexts({
    badgeLabel: 'Accessory',
    explanation: 'Fallback',
    messageKey: 'accessory_keyword',
    messageParams: { keyword: 'case\uD800\u0000' },
  });
  assert.equal(LONE_SURROGATE_RE.test(keywordRes.explanation), false);

  // Non-string currencyOverride falls back to assessment.currency
  const pctRes = verdictTexts(
    {
      badgeLabel: 'Fallback',
      explanation: 'Fallback',
      messageKey: 'fair_market',
      currency: 'PCT',
      messageParams: { effectivePrice: 5.5, marketMedianPrice: 5.6 },
    },
    123 as unknown as string
  );
  assert.ok(pctRes.explanation.includes('%'));

  // resolvePillTheme handles non-string verdict safely
  assert.equal(
    resolvePillTheme(null as unknown as string, false).border,
    '#3b82f6'
  );
  assert.equal(resolvePillTheme('__proto__', true).border, '#f59e0b');

  // buildPillAriaLabel handles non-string args, revoked/throwing/sparse extraDetails, control chars & lone surrogates
  const aria = buildPillAriaLabel(
    null as unknown as string,
    undefined as unknown as string,
    revokedArr as unknown as string[]
  );
  assert.ok(aria.startsWith('Rate.vn. '));

  const ariaThrowing = buildPillAriaLabel(
    'Deal\u0000\uD800',
    'Save\u0007\uDC00 10%',
    makeThrowingArray() as unknown as string[]
  );
  assert.equal(LONE_SURROGATE_RE.test(ariaThrowing), false);
  assert.equal(/\p{Cc}/u.test(ariaThrowing), false);
  assert.ok(ariaThrowing.includes('Rate.vn: Deal'));
  assert.ok(ariaThrowing.includes('Save 10%'));

  // Source hygiene: no en-dashes or em-dashes in this test file
  const ownSource = fs.readFileSync(
    path.resolve(__dirname, 'extension-runtime-guards.test.ts'),
    'utf8'
  );
  assert.equal(/[\u2013\u2014]/.test(ownSource), false);
}

async function testRateLimitGuards(): Promise<void> {
  const revokedObj = makeRevokedProxy({});
  const now = Date.parse('2026-10-30T10:00:00Z');

  // 1. parseRetryAfterSeconds: non-safe-integer, -0, negative, NaN, Infinity, control chars, revoked/throwing options
  for (const badNow of [
    -1,
    NaN,
    Infinity,
    -Infinity,
    1.5,
    Number.MAX_SAFE_INTEGER + 1,
  ]) {
    assert.equal(
      parseRetryAfterSeconds('Fri, 30 Oct 2026 10:01:30 GMT', badNow),
      null
    );
  }

  const zeroWithNegZeroOpts = parseRetryAfterSeconds('0', now, {
    minSeconds: -0,
    maxSeconds: -0,
    maxLength: -0,
  });
  assert.equal(zeroWithNegZeroOpts, null);

  const pastDateNegZeroMin = parseRetryAfterSeconds(
    'Fri, 30 Oct 2026 09:59:59 GMT',
    now,
    { minSeconds: -0, maxSeconds: 600 }
  );
  assert.equal(pastDateNegZeroMin, 0);
  assert.equal(Object.is(pastDateNegZeroMin, -0), false);

  const deltaWithNegZeroMin = parseRetryAfterSeconds('0', now, {
    minSeconds: -0,
    maxSeconds: 600,
  });
  assert.equal(deltaWithNegZeroMin, 0);
  assert.equal(Object.is(deltaWithNegZeroMin, -0), false);

  // Invalid numeric options fall back to defaults cleanly
  assert.equal(
    parseRetryAfterSeconds('60', now, {
      minSeconds: Number.MAX_SAFE_INTEGER + 1,
      maxSeconds: -5,
      maxLength: NaN,
    }),
    60
  );
  assert.equal(
    parseRetryAfterSeconds('60', now, revokedObj as unknown as never),
    60
  );
  assert.equal(
    parseRetryAfterSeconds(
      '60',
      now,
      makeThrowingObject([
        'minSeconds',
        'maxSeconds',
        'maxLength',
      ]) as unknown as never
    ),
    60
  );

  // Control chars in Retry-After header are rejected
  assert.equal(parseRetryAfterSeconds('60\u0000', now), null);
  assert.equal(
    parseRetryAfterSeconds('Fri, 30 Oct 2026 10:01:30 GMT\u0007', now),
    null
  );

  // 2. rateLimitedUntilMs: non-safe-integer, negative, NaN, Infinity, -0, and overflow timestamps
  for (const badNow of [
    -1,
    NaN,
    Infinity,
    -Infinity,
    1.5,
    Number.MAX_SAFE_INTEGER + 1,
  ]) {
    assert.equal(rateLimitedUntilMs('60', badNow), 0);
  }
  const fromNegZeroNow = rateLimitedUntilMs('0', -0);
  assert.equal(fromNegZeroNow, 0);
  assert.equal(Object.is(fromNegZeroNow, -0), false);

  const overflowUntil = rateLimitedUntilMs(
    '60',
    Number.MAX_SAFE_INTEGER - 1000
  );
  assert.equal(overflowUntil, Number.MAX_SAFE_INTEGER);
  assert.equal(Number.isSafeInteger(overflowUntil), true);

  // 3. cooldownSecondsLeft: non-safe-integer, -0, negative, NaN, Infinity, past timestamps
  for (const badTs of [
    -1,
    NaN,
    Infinity,
    -Infinity,
    1.5,
    Number.MAX_SAFE_INTEGER + 1,
    '60000',
    revokedObj,
  ]) {
    const leftA = cooldownSecondsLeft(badTs, now);
    assert.equal(leftA, 0);
    assert.equal(Object.is(leftA, -0), false);
    const leftB = cooldownSecondsLeft(now + 10_000, badTs as unknown as number);
    assert.equal(leftB, 0);
    assert.equal(Object.is(leftB, -0), false);
  }
  const justPassed = cooldownSecondsLeft(now - 500, now);
  assert.equal(justPassed, 0);
  assert.equal(Object.is(justPassed, -0), false);

  // 4. RateLimitRetry: revoked proxy, throwing getters, non-safe-integer / -0 / negative / NaN budgets
  const retryWithBadTimers = new RateLimitRetry(revokedObj as unknown as never);
  retryWithBadTimers.track('sig-1');
  assert.equal(
    retryWithBadTimers.after('sig-1', revokedObj as unknown as never, () => {}),
    null
  );
  assert.equal(
    retryWithBadTimers.after(
      'sig-1',
      makeThrowingObject([
        'ok',
        'status',
        'retryAfterSeconds',
      ]) as unknown as never,
      () => {}
    ),
    null
  );

  const throwingTimers = {
    set() {
      throw new Error('set boom');
    },
    clear() {
      throw new Error('clear boom');
    },
  };
  const retryThrowing = new RateLimitRetry(throwingTimers);
  retryThrowing.track('sig-2');
  assert.equal(
    retryThrowing.after(
      'sig-2',
      { ok: false, status: 429, retryAfterSeconds: 5 },
      () => {}
    ),
    null
  );
  retryThrowing.cancel();

  const recordedDelays: number[] = [];
  const fakeTimers = {
    set(_run: () => void, ms: number) {
      recordedDelays.push(ms);
      return recordedDelays.length;
    },
    clear() {},
  };
  const retryBudget = new RateLimitRetry(fakeTimers);
  retryBudget.track('sig-3');
  assert.equal(
    retryBudget.after(
      'sig-3',
      { ok: false, status: 429, retryAfterSeconds: -0 },
      () => {}
    ),
    1_000
  );
  assert.equal(
    retryBudget.after(
      'sig-3',
      {
        ok: false,
        status: 429,
        retryAfterSeconds: Number.MAX_SAFE_INTEGER + 1,
      },
      () => {}
    ),
    (DEFAULT_RATE_LIMIT_COOLDOWN_SECONDS + 1) * 1000
  );
  assert.equal(
    retryBudget.after(
      'sig-3',
      { ok: false, status: 429, retryAfterSeconds: NaN },
      () => {}
    ),
    (DEFAULT_RATE_LIMIT_COOLDOWN_SECONDS + 1) * 1000
  );

  // 5. LookupCooldown: revoked proxy store, throwing getters, corrupt payloads, prototype keys
  const revokedStoreCooldown = new LookupCooldown(
    revokedObj as unknown as never,
    () => Number.MAX_SAFE_INTEGER + 1
  );
  assert.equal(await revokedStoreCooldown.secondsLeft(), 0);
  assert.equal(await revokedStoreCooldown.hold('10'), 10);
  assert.equal(await revokedStoreCooldown.secondsLeft(), 10);

  let storedPayload: unknown = Object.assign(Object.create(null), {
    badNaN: NaN,
    badInf: Infinity,
    badUnsafe: Number.MAX_SAFE_INTEGER + 1,
    badNeg: -100,
    validKey: now + 20_000,
  });
  const keyedCooldown = new LookupCooldown(
    {
      get: async () => storedPayload,
      set: async (v: unknown) => {
        storedPayload = v;
      },
    },
    () => now
  );
  // Control-char keys are rejected; prototype-colliding keys are handled safely without polluting Object.prototype
  assert.equal(await keyedCooldown.secondsLeft('bad\u0000key'), 0);
  assert.equal(await keyedCooldown.hold('30', 'bad\u0000key'), 0);
  for (const protoKey of ['__proto__', 'constructor', 'prototype']) {
    assert.equal(await keyedCooldown.secondsLeft(protoKey), 0);
    assert.equal(await keyedCooldown.hold('30', protoKey), 30);
    assert.equal(await keyedCooldown.secondsLeft(protoKey), 30);
    await keyedCooldown.clear(protoKey);
    assert.equal(await keyedCooldown.secondsLeft(protoKey), 0);
  }
  assert.equal(
    Object.prototype.hasOwnProperty.call(Object.prototype, 'validKey'),
    false
  );
  assert.equal(await keyedCooldown.secondsLeft('validKey'), 20);
  assert.equal(await keyedCooldown.hold('25', 'otherKey'), 25);
  assert.equal(Object.getPrototypeOf(storedPayload), null);

  // Corrupt store returning revoked proxy or throwing getters never crashes
  storedPayload = revokedObj;
  assert.equal(await keyedCooldown.secondsLeft(), 0);
  assert.equal(await keyedCooldown.secondsLeft('newKey'), 0);
  storedPayload = makeThrowingObject(['untilMs', 'keys', 'newKey']);
  assert.equal(await keyedCooldown.secondsLeft(), 0);
  assert.equal(await keyedCooldown.secondsLeft('newKey'), 0);
}

function testI18nGuards(): void {
  const revokedObj = makeRevokedProxy({});
  const revokedArr = makeRevokedProxy([]);

  // 1. escapeHtml strips lone surrogates and control chars while keeping valid astral pairs
  const escaped = escapeHtml('Hi \uD800\u0000\u0007😀\uDC00 <b>ok</b>');
  assert.equal(LONE_SURROGATE_RE.test(escaped), false);
  assert.equal(/\p{Cc}/u.test(escaped), false);
  assert.equal(escaped, 'Hi 😀 &lt;b&gt;ok&lt;/b&gt;');

  // 2. formatCatalogueEntry: lone surrogates, control chars, prototype keys, throwing getters, non-string args, -0
  const formatted = formatCatalogueEntry(
    {
      message: 'A=$A$ B=$B$ C=$C$ D=$D$ E=$E$ F=$F$ P=$__proto__$',
      placeholders: {
        a: { content: '$1' },
        b: { content: '$2' },
        c: { content: '$3' },
        d: { content: '$4' },
        e: { content: '$5' },
        f: { content: '$6' },
      },
    },
    [
      -0 as unknown as string,
      NaN as unknown as string,
      Infinity as unknown as string,
      { evil: true } as unknown as string,
      revokedObj as unknown as string,
      'ok\u0000\uD800😀\uDC00',
    ]
  );
  assert.equal(LONE_SURROGATE_RE.test(formatted), false);
  assert.equal(/\p{Cc}/u.test(formatted), false);
  assert.equal(formatted, 'A=0 B= C= D= E= F=ok😀 P=$__proto__$');

  assert.equal(
    formatCatalogueEntry(
      revokedObj as unknown as never,
      revokedArr as unknown as string[]
    ),
    ''
  );
  assert.equal(
    formatCatalogueEntry(
      makeThrowingObject(['message', 'placeholders']) as unknown as never,
      makeThrowingArray() as unknown as string[]
    ),
    ''
  );

  // 3. t() and tHtml(): prototype-pollution keys, control chars, lone surrogates, -0, revoked arrays
  for (const badKey of [
    '__proto__',
    'constructor',
    'prototype',
    'toString',
    'langCode\u0000',
    'langCode\uD800',
  ]) {
    assert.equal(t(badKey as unknown as never), '');
    assert.equal(tHtml(badKey as unknown as never, ['<b>x</b>']), '');
  }
  const tNegZero = t('offersCardTitle', [-0]);
  assert.equal(tNegZero.includes('-0'), false);
  assert.equal(tNegZero.includes('0'), true);
  assert.equal(
    LONE_SURROGATE_RE.test(
      t('offersCardTitle', ['5\uD800\u0000' as unknown as string])
    ),
    false
  );
  assert.equal(
    /\p{Cc}/u.test(t('offersCardTitle', ['5\u0007' as unknown as string])),
    false
  );

  const htmlOut = tHtml('noProductBody', [
    '<b>A\uD800\u0000</b>',
    -0 as unknown as string,
    revokedObj as unknown as string,
  ]);
  assert.equal(LONE_SURROGATE_RE.test(htmlOut), false);
  assert.equal(/\p{Cc}/u.test(htmlOut), false);
  assert.equal(htmlOut.includes('<b>A</b>'), true);
  assert.equal(htmlOut.includes('-0'), false);

  // 4. resolveExtensionMasterDisplayName & Vietnamese text helpers
  assert.equal(resolveExtensionMasterDisplayName(revokedObj as never), '');
  assert.equal(
    resolveExtensionMasterDisplayName(
      makeThrowingObject(['display_name', 'name']) as never
    ),
    ''
  );
  const displayName = resolveExtensionMasterDisplayName({
    display_name: '  iPhone\u0000\uD800 16 😀\uDC00  ',
  });
  assert.equal(LONE_SURROGATE_RE.test(displayName), false);
  assert.equal(/\p{Cc}/u.test(displayName), false);
  assert.equal(displayName, 'iPhone 16 😀');

  assert.equal(isVietnameseText('Gi\u00e1\u0000\uD800 t\u1ed1t'), true);
  assert.equal(isForeignVietnamese(revokedObj as unknown as string), false);
  assert.equal(contentLangAttr(revokedObj as unknown as string), '');
  const safeContentHtml = contentTextHtml('Shop\u0000\uD800 <A>');
  assert.equal(LONE_SURROGATE_RE.test(safeContentHtml), false);
  assert.equal(/\p{Cc}/u.test(safeContentHtml), false);
  assert.equal(safeContentHtml, 'Shop &lt;A&gt;');

  // 5. applyDocumentMessages: revoked proxy & throwing getters
  applyDocumentMessages(revokedObj as unknown as Document);
  applyDocumentMessages(
    makeThrowingObject([
      'documentElement',
      'title',
      'querySelectorAll',
    ]) as unknown as Document
  );
}

function testPanelViewGuards(): void {
  const revokedObj = makeRevokedProxy({});
  const revokedArr = makeRevokedProxy([]);

  // 1. buildSvgSparkline: revoked proxy, throwing array, -0, NaN, Infinity, non-safe-integer
  const sparkRevoked = buildSvgSparkline(revokedArr as unknown as never);
  assert.equal(sparkRevoked.includes('<svg'), false);
  const sparkBadPrices = buildSvgSparkline([
    { recorded_at: '2026-10-01', price: -0 } as unknown as never,
    { recorded_at: '2026-10-02', price: NaN } as unknown as never,
    { recorded_at: '2026-10-03', price: Infinity } as unknown as never,
    {
      recorded_at: '2026-10-04',
      price: Number.MAX_SAFE_INTEGER + 1,
    } as unknown as never,
    revokedObj as unknown as never,
    makeThrowingObject(['price', 'recorded_at']) as unknown as never,
  ]);
  assert.equal(sparkBadPrices.includes('<svg'), false);

  // 2. renderVariantPickerHtml: surrogate-pair-safe truncation, control chars, unsafe minPrice
  const longAstralLabel = `${'😀'.repeat(210)}\u0000\uD800`;
  const variantHtml = renderVariantPickerHtml({
    variantCandidates: [
      {
        label: longAstralLabel,
        slug: 'v1',
        minPrice: Number.MAX_SAFE_INTEGER + 1,
        maxPrice: Number.MAX_SAFE_INTEGER + 1,
        storageGb: null,
      },
      {
        label: '256GB\u0007\uDC00',
        slug: 'v2',
        minPrice: -0,
        maxPrice: -0,
        storageGb: 256,
      },
    ],
    detectedStorageGb: null,
    selectedVariant: null,
  });
  assert.equal(LONE_SURROGATE_RE.test(variantHtml), false);
  assert.equal(/\p{Cc}/u.test(variantHtml.replace(/[\r\n\t]/g, '')), false);
  assert.equal(variantHtml.includes('-0'), false);

  // 3. orderOffersForPanel / cheapestBuyableOfferId / renderOffersCardHtml:
  //    rejects -0, NaN, Infinity, non-safe-integer prices; enforces strict http/https URLs
  const mixedOffers = [
    {
      id: 'unsafe-int',
      platform: 'shopee',
      title: 'Phone',
      price_current: Number.MAX_SAFE_INTEGER + 1,
      availability: 'in_stock',
      url: 'https://shopee.vn/unsafe',
      merchant: { name: 'Unsafe Price Shop', risk_score: 10 },
    },
    {
      id: 'neg-zero',
      platform: 'tiki',
      title: 'Phone',
      price_current: -0,
      availability: 'in_stock',
      url: '/relative-not-allowed',
      merchant: { name: 'Zero\u0000\uD800 Shop', risk_score: 10 },
    },
    {
      id: 'valid-buyable',
      platform: 'lazada',
      title: 'Phone',
      price_current: 20_000_000,
      availability: 'in_stock',
      url: 'ftp://lazada.vn/not-http',
      merchant: { name: 'Valid\u0007\uDC00 Shop', risk_score: 10 },
    },
  ];
  assert.equal(cheapestBuyableOfferId(mixedOffers as never), 'valid-buyable');
  const ordered = orderOffersForPanel(mixedOffers as never);
  assert.equal(ordered[0]?.id, 'valid-buyable');
  const offersHtml = renderOffersCardHtml(mixedOffers as never);
  assert.equal(LONE_SURROGATE_RE.test(offersHtml), false);
  assert.equal(/\p{Cc}/u.test(offersHtml.replace(/[\r\n\t]/g, '')), false);
  const offerHrefs = [...offersHtml.matchAll(/href="([^"]+)"/g)].map(
    (m) => m[1]!
  );
  assert.equal(offerHrefs.length, 3);
  for (const href of offerHrefs) {
    const parsed = new URL(href.replace(/&amp;/g, '&'));
    assert.ok(parsed.protocol === 'https:' || parsed.protocol === 'http:');
    assert.equal(parsed.username, '');
    assert.equal(parsed.password, '');
  }
  assert.equal(new URL(offerHrefs[0]!).hostname, 'rate.vn');
  assert.equal(new URL(offerHrefs[2]!).hostname, 'rate.vn');

  // 4. renderReviewCardHtml: rejects non-safe-integer, -0, float, hex, control-char counts
  for (const badCount of [
    -0,
    -5,
    NaN,
    Infinity,
    3.5,
    Number.MAX_SAFE_INTEGER + 1,
    '0x10',
    '\u000010',
  ]) {
    const html = renderReviewCardHtml(
      {
        total_analyzed: badCount as unknown as number,
        authentic_pct: 90,
        suspicious_pct: 5,
        fake_pct: 5,
        pros: [],
        cons: [],
        ai_summary: 'Summary\u0000\uD800',
      },
      null,
      'vi'
    );
    assert.equal(LONE_SURROGATE_RE.test(html), false);
    assert.equal(html.includes('Summary'), false);
  }

  // 5. classifyLookupFailure & renderLookupErrorHtml
  for (const badStatus of [
    null,
    undefined,
    -0,
    -1,
    NaN,
    Infinity,
    500.5,
    Number.MAX_SAFE_INTEGER + 1,
  ]) {
    assert.equal(
      classifyLookupFailure(badStatus as unknown as number),
      'network'
    );
  }
  const errHtml = renderLookupErrorHtml(
    'rate_limited',
    'Product\u0000\uD800 😀',
    Number.MAX_SAFE_INTEGER + 1
  );
  assert.equal(LONE_SURROGATE_RE.test(errHtml), false);
  assert.equal(/\p{Cc}/u.test(errHtml.replace(/[\r\n\t]/g, '')), false);

  // 6. renderActionRowsHtml: strict http/https URLs + surrogate-safe truncation
  const actionsHtml = renderActionRowsHtml([
    { href: 'javascript:alert(1)', label: 'Bad JS\u0000\uD800' },
    { href: 'data:text/html,hi', label: 'Bad Data' },
    { href: 'ftp://rate.vn/file', label: 'Bad FTP' },
    { href: 'https://../evil', label: 'Bad Host' },
    { href: '/relative/path', label: 'Bad Relative' },
    {
      href: 'https://rate.vn/inspect?q=a&amp;b=1',
      label: `${'😀'.repeat(210)}\uD800`,
      icon: `${'🔥'.repeat(20)}\uDC00`,
    },
  ]);
  assert.equal(LONE_SURROGATE_RE.test(actionsHtml), false);
  assert.equal(/\p{Cc}/u.test(actionsHtml.replace(/[\r\n\t]/g, '')), false);
  const actionHrefs = [...actionsHtml.matchAll(/href="([^"]+)"/g)].map(
    (m) => m[1]!
  );
  assert.equal(actionHrefs.length, 6);
  for (let i = 0; i < 5; i += 1) {
    assert.equal(actionHrefs[i], 'https://rate.vn');
  }
  const validActionUrl = new URL(actionHrefs[5]!.replace(/&amp;/g, '&'));
  assert.equal(validActionUrl.protocol, 'https:');
  assert.equal(validActionUrl.hostname, 'rate.vn');
  assert.equal(validActionUrl.pathname, '/inspect');
  assert.equal(validActionUrl.searchParams.get('q'), 'a');
  assert.equal(validActionUrl.searchParams.get('b'), '1');

  // 7. sortMerchantTrustFeed: revoked proxy, throwing getters, non-safe-integer product_count
  assert.deepEqual(
    sortMerchantTrustFeed(revokedArr as unknown as never, 'shopee'),
    []
  );
  const sortedMerchants = sortMerchantTrustFeed(
    [
      revokedObj as unknown as never,
      makeThrowingObject([
        'platform',
        'trust_score',
        'product_count',
      ]) as unknown as never,
      {
        id: 'm1',
        platform: 'shopee',
        name: 'A',
        slug: 'a',
        is_official: false,
        dosafe_risk_score: null,
        review_risk_score: null,
        risk_score: 10,
        trust_score: 90,
        product_count: Number.MAX_SAFE_INTEGER + 1,
      },
      {
        id: 'm2',
        platform: 'shopee',
        name: 'B',
        slug: 'b',
        is_official: false,
        dosafe_risk_score: null,
        review_risk_score: null,
        risk_score: 10,
        trust_score: 90,
        product_count: 25,
      },
    ],
    'shopee'
  );
  assert.equal(sortedMerchants[0]?.id, 'm2');

  // 8. Pinned alerts & watchlist extraction: revoked proxy, proto keys, unsafe prices
  assert.deepEqual(sanitizePinnedAlerts(revokedArr), []);
  assert.equal(
    renderPinAlertButtonHtml({
      pinnedAlert: null,
      defaultTargetVnd: -0,
    }),
    ''
  );
  assert.equal(
    renderPinAlertButtonHtml({
      pinnedAlert: null,
      defaultTargetVnd: Number.MAX_SAFE_INTEGER + 1,
    }),
    ''
  );
  assert.equal(renderPinAlertButtonHtml(revokedObj as unknown as never), '');
  assert.equal(
    renderPinnedAlertsCardHtml(revokedArr as unknown as never, {
      apiBaseUrl: 'https://rate.vn',
    }),
    ''
  );
  const extractedWatchlist = extractLivePricesFromWatchlistResponse({
    ok: true,
    items: Object.assign(Object.create(null), {
      __proto__: { current_min_price: 10_000_000 },
      constructor: { current_min_price: 10_000_000 },
      prototype: { current_min_price: 10_000_000 },
      'iphone-16-pro': {
        best_offer: { price: Number.MAX_SAFE_INTEGER + 1, currency: 'VND' },
      },
      'macbook-air-m3': {
        best_offer: { price: 25_000_000, currency: 'VND' },
      },
    }),
  });
  assert.equal(extractedWatchlist.has('__proto__'), false);
  assert.equal(extractedWatchlist.has('constructor'), false);
  assert.equal(extractedWatchlist.has('prototype'), false);
  assert.equal(extractedWatchlist.get('iphone-16-pro'), null);
  assert.equal(extractedWatchlist.get('macbook-air-m3'), 25_000_000);
}

async function main(): Promise<void> {
  await testCheckoutDetectorGuards();
  testEcommerceDetectorGuards();
  await testObservationClientGuards();
  testVerdictDisplayGuards();
  await testRateLimitGuards();
  testI18nGuards();
  testPanelViewGuards();
  process.stdout.write(
    'All extension-runtime-guards tests passed (7 modules).\n'
  );
}

main().catch((err) => {
  process.stderr.write(
    `extension-runtime-guards.test.ts failed: ${err instanceof Error ? (err.stack ?? err.message) : String(err)}\n`
  );
  process.exit(1);
});
