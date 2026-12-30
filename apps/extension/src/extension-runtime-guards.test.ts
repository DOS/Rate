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
  extractTiktokRehydrationData,
  flattenJsonLdEntities,
  isUsefulTitleSpecSegment,
  parseVndPriceText,
  pickVariantOffer,
  sanitizeAnPhatItemId,
  sanitizeProductUrl,
} from './extractors/ecommerce-detector.js';
import {
  readBoundedJsonResponse as directReadBoundedJsonResponse,
  releaseResponseBody as directReleaseResponseBody,
} from './bounded-json.js';
import {
  HOLD_UNTIL_KEY,
  ObservationClient,
  PENDING_ERASURE_KEY,
  SUBMITTER_KEY,
  normalizeObservationOrigin,
  readBoundedJsonResponse,
  releaseResponseBody,
} from './background/observation-client.js';
import { runServiceWorkerAbortWave121Tests } from './background/service-worker-abort-wave121.test.js';
import { runContentScriptRecoveryWave126Tests } from './content/content-script-recovery-wave126.test.js';
import { runExtensionBoundedTimeoutWave124Tests } from './extension-bounded-timeout-wave124.test.js';
import { runExtensionSubmitTimeoutWave125Tests } from './extension-submit-timeout-wave125.test.js';
import { runExtensionSubmitEnvelopeWave127Tests } from './extension-submit-envelope-wave127.test.js';
import { runExtensionCrossSiteFallbackWave129Tests } from './extension-cross-site-fallback-wave129.test.js';
import { runSidepanelLocaleErrorWave137Tests } from './sidepanel/sidepanel-locale-error-wave137.test.js';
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
  PINNED_ALERTS_STORAGE_KEY,
  buildOfferOutboundAriaLabel,
  buildSvgSparkline,
  cheapestBuyableOfferId,
  classifyLookupFailure,
  extractLivePricesFromWatchlistResponse,
  orderOffersForPanel,
  renderActionRowsHtml,
  renderLookupErrorHtml,
  renderMerchantTrustDirectoryCardHtml,
  renderOfferItem,
  renderOffersCardHtml,
  renderPinAlertButtonHtml,
  renderPinnedAlertsCardHtml,
  renderReviewCardHtml,
  renderVariantPickerHtml,
  sanitizePinnedAlerts,
  sortMerchantTrustFeed,
} from './sidepanel/panel-view.js';
import {
  buildTrustPillViewModel,
  renderTrustPillShadowHtml,
} from './content/trust-pill-view.js';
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
  assert.ok(aria.startsWith('Rate. '));

  const ariaThrowing = buildPillAriaLabel(
    'Deal\u0000\uD800',
    'Save\u0007\uDC00 10%',
    makeThrowingArray() as unknown as string[]
  );
  assert.equal(LONE_SURROGATE_RE.test(ariaThrowing), false);
  assert.equal(/\p{Cc}/u.test(ariaThrowing), false);
  assert.ok(ariaThrowing.includes('Rate: Deal'));
  assert.ok(ariaThrowing.includes('Save 10%'));

  // Multiline/tabbed extraDetails & trailingNotes collapse whitespace and resist revoked/throwing inputs
  const ariaMultiline = buildPillAriaLabel(
    'Deal',
    'Save 5%',
    ['Expert\n\t4.2'],
    ['Buyer:\t4.5\u0000 out of 5 stars', null]
  );
  assert.ok(ariaMultiline.includes('Expert 4.2'));
  assert.ok(ariaMultiline.includes('Buyer: 4.5 out of 5 stars'));
  assert.equal(/\p{Cc}/u.test(ariaMultiline), false);
  const ariaBadTrailing = buildPillAriaLabel(
    'Deal',
    'Save 5%',
    [],
    revokedArr as unknown as string[]
  );
  assert.ok(ariaBadTrailing.includes('Rate: Deal'));

  // Brand touchpoint guard (#4683): manifest short_name and locale strings use "Rate", never "Rate.vn"
  const manifestRaw = JSON.parse(
    fs.readFileSync(path.resolve(__dirname, '../manifest.json'), 'utf8')
  ) as { short_name?: string };
  assert.equal(manifestRaw.short_name, 'Rate');
  for (const loc of ['en', 'vi'] as const) {
    const locText = fs.readFileSync(
      path.resolve(__dirname, `_locales/${loc}/messages.json`),
      'utf8'
    );
    assert.equal(
      /Rate\.vn|RATE\.VN/.test(locText),
      false,
      `apps/extension/src/_locales/${loc}/messages.json must not contain Rate.vn brand leaks`
    );
  }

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
    assert.equal(html.includes('data-buyer-rating-state="empty"'), true);
  }

  // 4b. renderReviewCardHtml Buyer 5-star SVG bar guards: throwing getters, revoked proxies, invalid numbers
  const throwingBuyerMaster = makeThrowingObject([
    'rating_score_5',
    'rating_score',
    'user_rating_weighted',
    'average_rating',
    'expert_rating',
  ]);
  const throwingBuyerHtml = renderReviewCardHtml(
    {
      total_analyzed: 12,
      authentic_pct: 80,
      suspicious_pct: 10,
      fake_pct: 10,
      pros: [],
      cons: [],
      ai_summary: null,
    },
    throwingBuyerMaster as unknown as never,
    'en'
  );
  assert.equal(
    throwingBuyerHtml.includes('data-buyer-rating-state="empty"'),
    true
  );
  assert.equal(LONE_SURROGATE_RE.test(throwingBuyerHtml), false);
  for (const badRating of [-0, -1, 0, 101, NaN, Infinity]) {
    const badBuyerHtml = renderReviewCardHtml(
      {
        total_analyzed: 5,
        authentic_pct: 80,
        suspicious_pct: 10,
        fake_pct: 10,
        pros: [],
        cons: [],
        ai_summary: null,
      },
      {
        rating_score_5: badRating,
        user_rating_weighted: badRating,
        average_rating: badRating,
      },
      'en'
    );
    assert.equal(
      badBuyerHtml.includes('data-buyer-rating-state="empty"'),
      true
    );
  }
  const outOfRangeScore5Html = renderReviewCardHtml(
    {
      total_analyzed: 5,
      authentic_pct: 80,
      suspicious_pct: 10,
      fake_pct: 10,
      pros: [],
      cons: [],
      ai_summary: null,
    },
    {
      rating_score_5: 5.5,
      user_rating_weighted: 0,
      average_rating: 0,
    },
    'en'
  );
  assert.equal(
    outOfRangeScore5Html.includes('data-buyer-rating-state="empty"'),
    true
  );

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

  // 7b. renderMerchantTrustDirectoryCardHtml: revoked proxies, throwing getters,
  //     prototype pollution, unsafe scores/slugs/logos/limits, lone surrogates
  assert.equal(
    renderMerchantTrustDirectoryCardHtml(
      revokedArr as unknown as never,
      revokedObj as unknown as never
    ),
    ''
  );
  const protoObj3847 = Object.prototype as Record<string, unknown>;
  const hadProtoLogo3847 = Object.prototype.hasOwnProperty.call(
    protoObj3847,
    'logo_url'
  );
  const hadProtoVerified3847 = Object.prototype.hasOwnProperty.call(
    protoObj3847,
    'is_verified'
  );
  const hadProtoOfficial3847 = Object.prototype.hasOwnProperty.call(
    protoObj3847,
    'is_official'
  );
  const prevProtoLogo3847 = protoObj3847.logo_url;
  const prevProtoVerified3847 = protoObj3847.is_verified;
  const prevProtoOfficial3847 = protoObj3847.is_official;
  try {
    protoObj3847.logo_url = 'https://cdn.rate.vn/proto-leak.png';
    protoObj3847.is_verified = true;
    protoObj3847.is_official = true;
    const hostileDirHtml = renderMerchantTrustDirectoryCardHtml(
      [
        revokedObj as unknown as never,
        makeThrowingObject([
          'id',
          'slug',
          'name',
          'platform',
          'logo_url',
          'is_official',
          'is_verified',
          'verified',
          'trust_score',
          'risk_score',
          'dosafe_risk_score',
          'review_risk_score',
          'product_count',
        ]) as unknown as never,
        {
          id: '../traversal',
          slug: '__proto__',
          name: 'Clean\u0000\uD800 <img src=x onerror=alert(1)> Shop',
          platform: 'shopee\u0007\uDC00',
          is_official: false,
          dosafe_risk_score: -5,
          review_risk_score: 150,
          risk_score: Infinity,
          trust_score: -0,
          product_count: Number.MAX_SAFE_INTEGER + 1,
        },
      ],
      {
        apiBaseUrl: 'javascript:alert(1)',
        platform: 'shopee\u0000\uD800',
        locale: 'en\u0000\uD800',
        limit: -0,
      }
    );
    assert.equal(
      hostileDirHtml.includes('data-merchant-trust-directory="true"'),
      true
    );
    assert.equal(LONE_SURROGATE_RE.test(hostileDirHtml), false);
    assert.equal(
      /\p{Cc}/u.test(hostileDirHtml.replace(/[\r\n\t]/g, '')),
      false
    );
    assert.equal(hostileDirHtml.includes('proto-leak.png'), false);
    assert.equal(
      hostileDirHtml.includes('data-merchant-badge="verified"'),
      false
    );
    assert.equal(
      hostileDirHtml.includes('data-merchant-badge="official"'),
      false
    );
    assert.equal(hostileDirHtml.toLowerCase().includes('javascript:'), false);
    assert.equal(hostileDirHtml.includes('__proto__'), false);
    assert.equal(hostileDirHtml.includes('traversal'), false);
    assert.equal(hostileDirHtml.includes('<img'), false);
    assert.equal(
      hostileDirHtml.includes('href="https://rate.vn/merchants"'),
      true
    );
    // Out-of-range trust_score (> 100) must sort behind valid [0, 100] scores
    const outOfRangeSort = sortMerchantTrustFeed(
      [
        {
          id: 'hostile-high',
          platform: 'shopee',
          name: 'Hostile',
          slug: 'hostile',
          is_official: false,
          dosafe_risk_score: null,
          review_risk_score: null,
          risk_score: null,
          trust_score: 150,
          product_count: 999,
        },
        {
          id: 'valid-80',
          platform: 'shopee',
          name: 'Valid',
          slug: 'valid',
          is_official: false,
          dosafe_risk_score: 10,
          review_risk_score: 10,
          risk_score: 10,
          trust_score: 80,
          product_count: 5,
        },
      ],
      'shopee'
    );
    assert.equal(outOfRangeSort[0]?.id, 'valid-80');
    assert.equal(
      (hostileDirHtml.match(/<[^>]+>/g) ?? []).some((tag) =>
        /\s+on[a-z]+\s*=/i.test(tag.replace(/"[^"]*"/g, '""'))
      ),
      false
    );
  } finally {
    if (hadProtoLogo3847) {
      protoObj3847.logo_url = prevProtoLogo3847;
    } else {
      delete protoObj3847.logo_url;
    }
    if (hadProtoVerified3847) {
      protoObj3847.is_verified = prevProtoVerified3847;
    } else {
      delete protoObj3847.is_verified;
    }
    if (hadProtoOfficial3847) {
      protoObj3847.is_official = prevProtoOfficial3847;
    } else {
      delete protoObj3847.is_official;
    }
  }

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

  // 7c. DOS/Rate#3884: buildOfferOutboundAriaLabel, offer 5-star SVG chips &
  //     renderOfferItem runtime guards against hostile inputs
  assert.equal(buildOfferOutboundAriaLabel(null, undefined, 123, {}), '');
  assert.equal(
    buildOfferOutboundAriaLabel(
      revokedObj,
      makeThrowingObject(['toString']),
      revokedArr
    ),
    ''
  );
  const sanitizedAria = buildOfferOutboundAriaLabel(
    '15\u00A0990\u00A0000\u00A0₫\u0000\uD800',
    'Shop\n\tA & "B" <script>\u0007\uDC00',
    'SHOPEE\r\n',
    'shopee'
  );
  assert.equal(LONE_SURROGATE_RE.test(sanitizedAria), false);
  assert.equal(/\p{Cc}/u.test(sanitizedAria), false);
  assert.equal(/[\u2013\u2014]/.test(sanitizedAria), false);
  assert.ok(
    sanitizedAria.startsWith('15\u00A0990\u00A0000\u00A0₫'),
    'buildOfferOutboundAriaLabel must preserve exact visible NBSP price text at start (WCAG 2.5.3)'
  );
  assert.ok(
    sanitizedAria.includes('Shop A & "B" <script>'),
    'newlines and tabs must collapse to spaces without gluing adjacent words'
  );
  assert.equal(
    sanitizedAria.split(' - ').filter((s) => s.toLowerCase() === 'shopee')
      .length,
    1,
    'duplicate segments must deduplicate case-insensitively'
  );

  // Hostile offer ratings & XSS inputs in renderOffersCardHtml
  const hostileOfferHtml = renderOffersCardHtml(
    [
      revokedObj as unknown as never,
      makeThrowingObject([
        'id',
        'platform',
        'price_current',
        'rating_star',
        'url',
        'merchant',
      ]) as unknown as never,
      {
        id: 'hostile-rating-nan',
        platform: 'shopee\u0000\uD800',
        title: 'Phone',
        price_current: 10_000_000,
        price_original: null,
        url: 'javascript:alert(1)',
        rating_star: Number.NaN,
        rating_count: 0,
        historical_sold: 0,
        merchant: {
          id: 'm-nan',
          name: '"><img src=x onerror=alert(1)>\u0000\uD800',
          is_official: false,
          risk_score: 50,
          dosafe_risk_score: 50,
          review_risk_score: 50,
        },
      },
      {
        id: 'hostile-rating-neg-zero',
        platform: 'tiki',
        title: 'Phone',
        price_current: 11_000_000,
        price_original: null,
        url: 'https://tiki.vn/item-p1.html',
        rating_star: -0,
        rating_count: 0,
        historical_sold: 0,
        merchant: {
          id: 'm-tiki',
          name: 'Tiki Shop',
          is_official: false,
          risk_score: 20,
          dosafe_risk_score: 20,
          review_risk_score: 20,
        },
      },
      {
        id: 'hostile-rating-inf',
        platform: 'lazada',
        title: 'Phone',
        price_current: 12_000_000,
        price_original: null,
        url: 'https://www.lazada.vn/item-i1.html',
        rating_star: Number.POSITIVE_INFINITY,
        rating_count: 0,
        historical_sold: 0,
        merchant: {
          id: 'm-lazada',
          name: 'Lazada Shop',
          is_official: false,
          risk_score: 20,
          dosafe_risk_score: 20,
          review_risk_score: 20,
        },
      },
      {
        id: 'valid-rating-5star',
        platform: 'cellphones',
        title: 'Phone',
        price_current: 13_000_000,
        price_original: null,
        url: 'https://cellphones.com.vn/phone.html',
        rating_star: 4.8,
        rating_count: 100,
        historical_sold: 500,
        merchant: {
          id: 'm-cps',
          name: 'CellphoneS',
          is_official: true,
          risk_score: 8,
          dosafe_risk_score: 8,
          review_risk_score: 8,
        },
      },
    ],
    'en\u0000\uD800'
  );
  assert.equal(LONE_SURROGATE_RE.test(hostileOfferHtml), false);
  assert.equal(
    /\p{Cc}/u.test(hostileOfferHtml.replace(/[\r\n\t]/g, '')),
    false
  );
  assert.equal(hostileOfferHtml.includes('<img'), false);
  assert.equal(hostileOfferHtml.toLowerCase().includes('javascript:'), false);
  assert.equal(/\/\s*10(?!\d)/i.test(hostileOfferHtml), false);
  assert.equal(hostileOfferHtml.includes('★ '), false);
  assert.equal(
    (hostileOfferHtml.match(/data-offer-rating="true"/g) ?? []).length,
    1,
    'only the valid positive finite rating should render an offer rating chip'
  );
  assert.ok(hostileOfferHtml.includes('data-offer-stars="4.8"'));
  assert.equal(
    renderOfferItem(revokedObj as unknown as never, {
      doc: revokedObj as unknown as Document,
    }),
    null
  );
}

async function testServiceWorkerGuards(): Promise<void> {
  const revokedObj = makeRevokedProxy({});
  const g = globalThis as Record<string, unknown>;
  const prevChrome = g.chrome;
  const prevFetch = g.fetch;

  try {
    const onMessageListeners: Array<
      (
        msg: unknown,
        sender: unknown,
        sendResponse: (res: unknown) => void
      ) => boolean
    > = [];
    const onInstalledListeners: Array<(details: unknown) => Promise<void>> = [];
    let localSetCalls = 0;
    const localStore = new Map<string, unknown>();
    const sessionStore = new Map<string, unknown>([
      [
        'tab_latest',
        {
          signal: {
            platform: 'shopee',
            canonicalUrl: 'https://shopee.vn/item-i.1.2',
            title: 'Test Phone',
          },
          updatedAt: -0,
          source: 'quick_query',
        },
      ],
    ]);
    let tabsQueryMode: 'throwing' | 'revoked' | 'empty' = 'throwing';
    let fetchMode: 'ok' | 'throwing_response' | 'bad_status' | '429_throwing' =
      'ok';
    const seenFetchRequests: Array<{
      url: string;
      headers: Record<string, string>;
    }> = [];

    g.fetch = async (
      url: string,
      init?: { headers?: Record<string, string> }
    ) => {
      seenFetchRequests.push({ url, headers: init?.headers ?? {} });
      if (fetchMode === 'throwing_response') {
        return makeThrowingObject(['status', 'ok', 'headers', 'body', 'json']);
      }
      if (fetchMode === 'bad_status') {
        return {
          ok: false,
          status: Number.MAX_SAFE_INTEGER + 1,
          headers: { get: () => null },
          json: async () => ({ ok: false }),
          body: { cancel: () => {} },
        };
      }
      if (fetchMode === '429_throwing') {
        return {
          ok: false,
          status: 429,
          headers: makeThrowingObject(['get']),
          json: async () => ({ ok: false }),
          body: { cancel: () => {} },
        };
      }
      return {
        ok: true,
        status: 200,
        headers: { get: () => null },
        json: async () => ({ ok: true, data: null }),
        body: { cancel: () => {} },
      };
    };

    g.chrome = {
      i18n: { getMessage: () => '' },
      runtime: {
        id: 'rate-ext-3328',
        getManifest: () => ({ version: '2.1.0\r\n\u0000\uD800' }),
        getURL: (p: string) => `chrome-extension://rate-ext-3328/${p}`,
        onStartup: { addListener: () => {} },
        onInstalled: {
          addListener: (fn: (details: unknown) => Promise<void>) => {
            onInstalledListeners.push(fn);
          },
        },
        onMessage: {
          addListener: (
            fn: (
              msg: unknown,
              sender: unknown,
              sendResponse: (res: unknown) => void
            ) => boolean
          ) => {
            onMessageListeners.push(fn);
          },
        },
      },
      sidePanel: { setPanelBehavior: async () => {}, open: async () => {} },
      action: {
        setBadgeText: async () => {},
        setBadgeBackgroundColor: async () => {},
      },
      tabs: {
        create: async () => {},
        query: async () => {
          if (tabsQueryMode === 'throwing') return makeThrowingArray();
          if (tabsQueryMode === 'revoked') return makeRevokedProxy([]);
          return [];
        },
      },
      storage: {
        local: {
          get: async (keys: string | string[]) => {
            const list = Array.isArray(keys) ? keys : [keys];
            const out: Record<string, unknown> = {};
            for (const k of list) {
              if (localStore.has(k)) out[k] = localStore.get(k);
            }
            return out;
          },
          set: async (items: Record<string, unknown>) => {
            localSetCalls += 1;
            for (const [k, v] of Object.entries(items)) {
              localStore.set(k, v);
            }
          },
          remove: async (key: string) => {
            localStore.delete(key);
          },
        },
        session: {
          get: async (keys: string | string[]) => {
            const list = Array.isArray(keys) ? keys : [keys];
            const out: Record<string, unknown> = {};
            for (const k of list) {
              if (sessionStore.has(k)) out[k] = sessionStore.get(k);
            }
            return out;
          },
          set: async (items: Record<string, unknown>) => {
            for (const [k, v] of Object.entries(items)) {
              sessionStore.set(k, v);
            }
          },
          remove: async (keys: string | string[]) => {
            const list = Array.isArray(keys) ? keys : [keys];
            for (const k of list) sessionStore.delete(k);
          },
        },
      },
    };

    await import(
      new URL('./background/service-worker.js?case=3328sw', import.meta.url)
        .href
    );
    const onMessage = onMessageListeners[0];
    const onInstalled = onInstalledListeners[0];
    assert.ok(onMessage);
    assert.ok(onInstalled);

    const dispatch = (
      msg: unknown,
      sender: unknown
    ): Promise<Record<string, unknown>> =>
      new Promise((resolve) => {
        const ret = onMessage(msg, sender, (res) =>
          resolve(res as Record<string, unknown>)
        );
        if (ret === false) {
          // If handler returned synchronously without calling sendResponse
          queueMicrotask(() => resolve({ __noResponse: true }));
        }
      });

    // 1. onInstalled survives revoked proxy and throwing details
    await onInstalled(revokedObj);
    await onInstalled(makeThrowingObject(['reason']));

    // 2. Content-script sender validation: -0 frameId, subframe, inactive lifecycle, unsafe tab IDs,
    //    dangerous URLs, revoked proxy, throwing getters, prototype-pollution platform
    for (const badSender of [
      revokedObj,
      makeThrowingObject([
        'id',
        'frameId',
        'documentLifecycle',
        'tab',
        'url',
        'origin',
      ]),
      { frameId: -0, tab: { id: 1 }, url: 'https://shopee.vn/item-i.1.2' },
      { frameId: 1, tab: { id: 1 }, url: 'https://shopee.vn/item-i.1.2' },
      { frameId: NaN, tab: { id: 1 }, url: 'https://shopee.vn/item-i.1.2' },
      { frameId: '0', tab: { id: 1 }, url: 'https://shopee.vn/item-i.1.2' },
      {
        frameId: 0,
        documentLifecycle: 'prerender',
        tab: { id: 1 },
        url: 'https://shopee.vn/item-i.1.2',
      },
      {
        frameId: 0,
        tab: { id: -0 },
        url: 'https://shopee.vn/item-i.1.2',
      },
      {
        frameId: 0,
        tab: { id: -5 },
        url: 'https://shopee.vn/item-i.1.2',
      },
      {
        frameId: 0,
        tab: { id: Number.MAX_SAFE_INTEGER + 1 },
        url: 'https://shopee.vn/item-i.1.2',
      },
      {
        frameId: 0,
        tab: { id: 7 },
        url: 'javascript:alert(1)',
      },
      {
        frameId: 0,
        tab: { id: 7 },
        url: 'data:text/html,<script>alert(1)</script>',
      },
      {
        frameId: 0,
        tab: { id: 7 },
        url: 'http://shopee.vn/item-i.1.2',
      },
      {
        frameId: 0,
        tab: { id: 7 },
        url: 'https://shopee.vn:8443/item-i.1.2',
      },
      {
        frameId: 0,
        tab: { id: 7 },
        url: 'https://evil.example/item',
      },
    ]) {
      const res = await dispatch({ type: 'RATE_OPEN_SIDE_PANEL' }, badSender);
      assert.equal(res.ok, false);
    }

    const validContentSender = {
      id: 'rate-ext-3328',
      frameId: 0,
      documentLifecycle: 'active',
      tab: { id: 9, active: true },
      url: 'https://shopee.vn/item-i.1.2',
    };

    for (const protoPlatform of ['__proto__', 'constructor', 'prototype']) {
      const res = await dispatch(
        {
          type: 'RATE_PRODUCT_DETECTED',
          signal: {
            platform: protoPlatform,
            canonicalUrl: 'https://shopee.vn/item-i.1.2',
            title: 'Phone',
          },
        },
        validContentSender
      );
      assert.equal(res.ok, false);
    }

    const privilegedSender = {
      id: 'rate-ext-3328',
      url: 'chrome-extension://rate-ext-3328/sidepanel/sidepanel.html',
    };

    // 3. RATE_UPDATE_SETTINGS: empty update does not write storage; malicious apiBaseUrl falls back
    localSetCalls = 0;
    const emptyUpdateResp = await dispatch(
      { type: 'RATE_UPDATE_SETTINGS' },
      privilegedSender
    );
    assert.equal(emptyUpdateResp.ok, true);
    assert.equal(localSetCalls, 0);

    const badApiResp = await dispatch(
      { type: 'RATE_UPDATE_SETTINGS', apiBaseUrl: 'javascript:alert(1)' },
      privilegedSender
    );
    assert.equal(badApiResp.ok, true);
    assert.equal(
      (badApiResp.settings as { apiBaseUrl: string }).apiBaseUrl,
      'https://rate.vn'
    );

    // 4. RATE_SIDEPANEL_QUICK_QUERY:
    //    - sanitizes manifest version header (strips \r\n, \u0000, lone surrogate)
    //    - surrogate-pair-safe truncation of astral emoji query (never splits pair)
    //    - rejects javascript:/data:/credentialed bare URLs
    fetchMode = 'ok';
    seenFetchRequests.length = 0;
    const astralQueryRes = await dispatch(
      {
        type: 'RATE_SIDEPANEL_QUICK_QUERY',
        query: `${'😀'.repeat(510)}\u0000\u0007\uD800`,
      },
      privilegedSender
    );
    assert.equal(astralQueryRes.ok, true);
    assert.equal(seenFetchRequests.length, 1);
    const verHeader = seenFetchRequests[0]!.headers['X-Rate-Extension-Version'];
    assert.equal(verHeader, '2.1.0');
    assert.equal(LONE_SURROGATE_RE.test(verHeader ?? ''), false);
    assert.equal(/\p{Cc}/u.test(verHeader ?? ''), false);
    const parsedQuickUrl = new URL(seenFetchRequests[0]!.url);
    const sentTitle = parsedQuickUrl.searchParams.get('title') ?? '';
    assert.equal(LONE_SURROGATE_RE.test(sentTitle), false);
    assert.equal(/\p{Cc}/u.test(sentTitle), false);
    assert.equal([...sentTitle].length, 500);

    for (const badBareQuery of [
      'javascript:alert(1)',
      'data:text/html,shopee.vn',
      'user:pass@shopee.vn/item-i.1.2',
      'evilshopee.vn/item-i.1.2',
    ]) {
      const bareRes = await dispatch(
        { type: 'RATE_SIDEPANEL_QUICK_QUERY', query: badBareQuery },
        privilegedSender
      );
      assert.equal(bareRes.ok, true);
      assert.equal(
        (bareRes.signal as { canonicalUrl: string }).canonicalUrl,
        ''
      );
    }

    const validBareRes = await dispatch(
      { type: 'RATE_SIDEPANEL_QUICK_QUERY', query: 'shopee.vn/item-i.1.2' },
      privilegedSender
    );
    assert.equal(validBareRes.ok, true);
    const bareCanonical = (validBareRes.signal as { canonicalUrl: string })
      .canonicalUrl;
    const parsedBareCanonical = new URL(bareCanonical);
    assert.equal(parsedBareCanonical.protocol, 'https:');
    assert.equal(parsedBareCanonical.hostname, 'shopee.vn');

    // 5. Throwing Response, non-safe-integer HTTP status, and throwing 429 Retry-After header
    fetchMode = 'throwing_response';
    const throwingRespRes = await dispatch(
      { type: 'RATE_SIDEPANEL_QUICK_QUERY', query: 'iPhone 16 Pro' },
      privilegedSender
    );
    assert.equal(throwingRespRes.ok, false);
    assert.equal(throwingRespRes.status, null);

    fetchMode = 'bad_status';
    const badStatusRes = await dispatch(
      { type: 'RATE_SIDEPANEL_QUICK_QUERY', query: 'iPhone 16 Pro' },
      privilegedSender
    );
    assert.equal(badStatusRes.ok, false);
    assert.equal(badStatusRes.status, null);

    // 6. RATE_SIDEPANEL_FETCH_FULL survives throwing & revoked chrome.tabs.query + surrogate-safe variant truncation
    fetchMode = 'ok';
    tabsQueryMode = 'throwing';
    const fetchFullThrowing = await dispatch(
      {
        type: 'RATE_SIDEPANEL_FETCH_FULL',
        selectedVariant: `${'😀'.repeat(210)}\u0000\uD800`,
      },
      privilegedSender
    );
    assert.equal(fetchFullThrowing.ok, true);
    const selectedVar = (
      fetchFullThrowing.signal as { selectedVariant: string }
    ).selectedVariant;
    assert.equal(LONE_SURROGATE_RE.test(selectedVar), false);
    assert.equal(/\p{Cc}/u.test(selectedVar), false);
    assert.equal([...selectedVar].length, 200);

    tabsQueryMode = 'revoked';
    const fetchFullRevoked = await dispatch(
      { type: 'RATE_SIDEPANEL_FETCH_FULL' },
      privilegedSender
    );
    assert.equal(fetchFullRevoked.ok, false);
    assert.equal(fetchFullRevoked.status, null);

    // 7. RATE_PRODUCT_CLEARED survives corrupt -0 / unsafe updatedAt in session storage
    sessionStore.set('tab_9', {
      signal: {
        platform: 'shopee',
        canonicalUrl: 'https://shopee.vn/item-i.1.2',
        title: 'Phone',
      },
      updatedAt: Number.MAX_SAFE_INTEGER + 1,
      source: 'page',
    });
    const clearedResp = await dispatch(
      { type: 'RATE_PRODUCT_CLEARED' },
      validContentSender
    );
    assert.equal(clearedResp.ok, true);

    // 8. RATE_CHECKOUT_GUARD_LOOKUP rejects dangerous URLs and survives revoked/throwing items
    const badCheckoutUrlResp = await dispatch(
      {
        type: 'RATE_CHECKOUT_GUARD_LOOKUP',
        pageUrl: 'javascript:alert(1)',
        items: [],
      },
      validContentSender
    );
    assert.equal(badCheckoutUrlResp.ok, false);

    const checkoutSender = {
      id: 'rate-ext-3328',
      frameId: 0,
      documentLifecycle: 'active',
      tab: { id: 9, active: true },
      url: 'https://shopee.vn/cart',
    };
    const throwingItemsResp = await dispatch(
      {
        type: 'RATE_CHECKOUT_GUARD_LOOKUP',
        pageUrl: 'https://shopee.vn/cart',
        items: makeThrowingArray(),
      },
      checkoutSender
    );
    assert.equal(throwingItemsResp.ok, true);
    assert.deepEqual(throwingItemsResp.warnings, []);

    // 9. Throwing or non-function sendResponse never crashes onMessage
    assert.equal(
      onMessage({ type: 'RATE_OPEN_SIDE_PANEL' }, validContentSender, (() => {
        throw new Error('channel closed');
      }) as unknown as (res: unknown) => void),
      false
    );
    assert.equal(
      onMessage(
        { type: 'RATE_OPEN_SIDE_PANEL' },
        validContentSender,
        null as unknown as (res: unknown) => void
      ),
      false
    );

    // 10. 429 with throwing headers.get still engages cooldown cleanly
    fetchMode = '429_throwing';
    const rateLimitedRes = await dispatch(
      { type: 'RATE_SIDEPANEL_QUICK_QUERY', query: 'iPhone 16 Pro' },
      privilegedSender
    );
    assert.equal(rateLimitedRes.ok, false);
    assert.equal(rateLimitedRes.status, 429);
    assert.equal(
      typeof rateLimitedRes.retryAfterSeconds === 'number' &&
        rateLimitedRes.retryAfterSeconds > 0,
      true
    );
  } finally {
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
  }
}

async function testContentScriptGuards(): Promise<void> {
  const revokedObj = makeRevokedProxy({});
  const g = globalThis as Record<string, unknown>;
  const prevChrome = g.chrome;
  const prevWindow = g.window;
  const prevDocument = g.document;
  const prevMutationObserver = g.MutationObserver;
  const prevRaf = g.requestAnimationFrame;

  interface FakeElement {
    tagName: string;
    id: string;
    className: string;
    type: string;
    href: string;
    target: string;
    rel: string;
    textContent: string;
    innerHTML: string;
    attrs: Record<string, string>;
    children: FakeElement[];
    shadowRoot: FakeElement | null;
    setAttribute: (k: string, v: string) => void;
    getAttribute: (k: string) => string | null;
    hasAttribute: (k: string) => boolean;
    appendChild: (child: FakeElement) => FakeElement;
    replaceChildren: () => void;
    attachShadow: () => FakeElement;
    addEventListener: () => void;
    getElementById: (id: string) => FakeElement | null;
    remove: () => void;
  }

  function makeFakeElement(tag: string): FakeElement {
    const el: FakeElement = {
      tagName: tag.toUpperCase(),
      id: '',
      className: '',
      type: '',
      href: '',
      target: '',
      rel: '',
      textContent: '',
      innerHTML: '',
      attrs: {},
      children: [],
      shadowRoot: null,
      setAttribute(k: string, v: string) {
        this.attrs[k] = v;
      },
      getAttribute(k: string) {
        return Object.hasOwn(this.attrs, k) ? this.attrs[k]! : null;
      },
      hasAttribute(k: string) {
        return Object.hasOwn(this.attrs, k);
      },
      appendChild(child: FakeElement) {
        this.children.push(child);
        return child;
      },
      replaceChildren() {
        this.children.length = 0;
      },
      attachShadow() {
        if (!this.shadowRoot) {
          this.shadowRoot = makeFakeElement('#shadow-root');
        }
        return this.shadowRoot;
      },
      addEventListener() {},
      getElementById(targetId: string): FakeElement | null {
        for (const child of this.children) {
          if (child.id === targetId) return child;
          const nested = child.getElementById(targetId);
          if (nested) return nested;
        }
        return null;
      },
      remove() {},
    };
    return el;
  }

  try {
    const storageListeners: Array<
      (changes: unknown, areaName: string) => void
    > = [];
    const sentMessages: Array<Record<string, unknown>> = [];
    const windowListeners = new Map<string, () => void>();
    const rafQueue: Array<() => void> = [];
    const flushRaf = async () => {
      for (let i = 0; i < 10; i += 1) {
        const batch = rafQueue.splice(0, rafQueue.length);
        for (const cb of batch) {
          await Promise.resolve(cb());
        }
        await new Promise((resolve) => setTimeout(resolve, 0));
        if (rafQueue.length === 0 && i >= 2) break;
      }
    };

    const bodyEl = makeFakeElement('body');
    let currentHref = 'javascript:alert(1)';
    let nextMessageResponse: unknown = {
      ok: true,
      enabled: true,
      warnings: [],
    };

    g.requestAnimationFrame = (cb: () => void) => {
      rafQueue.push(cb);
      return rafQueue.length;
    };
    g.MutationObserver = class {
      observe() {}
      disconnect() {}
    };
    g.window = {
      location: {
        get href() {
          return currentHref;
        },
      },
      addEventListener: (event: string, fn: () => void) => {
        windowListeners.set(event, fn);
      },
    };
    g.document = {
      body: bodyEl,
      prerendering: false,
      title: 'Shopee Cart',
      getElementById: (id: string) => bodyEl.getElementById(id),
      createElement: (tag: string) => makeFakeElement(tag),
      querySelector: () => null,
      querySelectorAll: (selector: string) => {
        if (currentHref.includes('/cart') && selector === '.cart-item') {
          const anchorNode = {
            nodeType: 1,
            tagName: 'A',
            textContent: 'iPhone 16 Pro Max 256GB',
            getAttribute: (attr: string) =>
              attr === 'href' ? 'https://shopee.vn/iphone-16-i.1.2' : null,
            hasAttribute: () => false,
            querySelector: () => null,
            querySelectorAll: () => [],
          };
          const priceNode = {
            nodeType: 1,
            tagName: 'SPAN',
            textContent: '29.990.000₫',
            getAttribute: () => null,
            hasAttribute: () => false,
            querySelector: () => null,
            querySelectorAll: () => [],
          };
          return [
            {
              nodeType: 1,
              tagName: 'DIV',
              textContent: 'iPhone 16 Pro Max 256GB 29.990.000₫',
              querySelector: (sub: string) =>
                sub.includes('a') ? anchorNode : priceNode,
              querySelectorAll: (sub: string) =>
                sub.includes('a') ? [anchorNode] : [priceNode],
              getAttribute: () => null,
              hasAttribute: () => false,
            },
          ];
        }
        return [];
      },
    };
    g.chrome = {
      i18n: { getMessage: () => '' },
      runtime: {
        sendMessage: async (msg: Record<string, unknown>) => {
          sentMessages.push(msg);
          return nextMessageResponse;
        },
      },
      storage: {
        local: {
          get: async () => ({ checkoutGuardEnabled: true }),
        },
        onChanged: {
          addListener: (fn: (changes: unknown, areaName: string) => void) => {
            storageListeners.push(fn);
          },
        },
      },
    };

    await import(
      new URL('./content/content-script.js?case=3328cs', import.meta.url).href
    );
    await flushRaf();

    // 1. Dangerous javascript: location.href sends zero runtime messages
    assert.equal(sentMessages.length, 0);

    // 2. data: location.href also sends zero runtime messages
    currentHref = 'data:text/html,<script>alert(1)</script>';
    windowListeners.get('popstate')?.();
    await flushRaf();
    assert.equal(sentMessages.length, 0);

    // 3. Checkout guard banner sanitizes lone surrogates, control chars, -0 / NaN / Infinity / unsafe ints,
    //    revoked proxies, throwing getters, and dangerous comparisonUrl schemes
    currentHref = 'https://shopee.vn/cart';
    nextMessageResponse = {
      ok: true,
      enabled: true,
      warnings: [
        revokedObj,
        makeThrowingObject(['itemTitle', 'reason', 'comparisonUrl']),
        {
          itemTitle: `${'😀'.repeat(210)}\u0000\u0007\r\n\uD800`,
          reason: 'cheaper_official',
          cheaperMerchantName: `Shop\u0000\u0007\uD800 ${'🔥'.repeat(130)}`,
          savingsVnd: -0,
          savingsPct: Number.MAX_SAFE_INTEGER + 1,
          comparisonUrl: 'javascript:alert(1)',
        },
        {
          itemTitle: 'Markup\u0000\uDC00 Trap Item',
          reason: 'markup_trap',
          markupPct: -0,
          referencePriceVnd: Infinity,
          comparisonUrl: 'data:text/html,evil',
        },
      ],
    };
    windowListeners.get('popstate')?.();
    await flushRaf();

    const guardHost = bodyEl.getElementById('rate-vn-checkout-guard-host');
    assert.ok(guardHost);
    assert.ok(guardHost.shadowRoot);
    const collectTextAndLinks = (
      node: FakeElement,
      texts: string[],
      links: string[]
    ) => {
      if (node.textContent) texts.push(node.textContent);
      if (node.href) links.push(node.href);
      for (const child of node.children) {
        collectTextAndLinks(child, texts, links);
      }
    };
    const texts: string[] = [];
    const links: string[] = [];
    collectTextAndLinks(guardHost.shadowRoot, texts, links);
    const allText = texts.join('\n');
    assert.equal(LONE_SURROGATE_RE.test(allText), false);
    assert.equal(/\p{Cc}/u.test(allText.replace(/\n/g, '')), false);
    assert.equal(allText.includes('-0'), false);
    assert.equal(allText.includes('Markup Trap Item'), true);
    const guardItems: FakeElement[] = [];
    const collectGuardItems = (node: FakeElement) => {
      if (node.className === 'guard-item') guardItems.push(node);
      for (const child of node.children) collectGuardItems(child);
    };
    collectGuardItems(guardHost.shadowRoot);
    assert.equal(guardItems.length, 2);
    assert.equal(links.length, 2);
    for (const link of links) {
      const parsed = new URL(link);
      assert.equal(parsed.protocol, 'https:');
      assert.equal(parsed.hostname, 'rate.vn');
    }

    // 4. storage.onChanged listener resilience against revoked proxies & throwing getters
    const storageListener = storageListeners[0];
    assert.ok(storageListener);
    storageListener(revokedObj, 'local');
    storageListener(makeThrowingObject(['checkoutGuardEnabled']), 'local');
    storageListener(
      { checkoutGuardEnabled: makeThrowingObject(['newValue']) },
      'local'
    );
    storageListener({ checkoutGuardEnabled: { newValue: false } }, 'sync');
  } finally {
    if (prevChrome === undefined) {
      delete g.chrome;
    } else {
      g.chrome = prevChrome;
    }
    if (prevWindow === undefined) {
      delete g.window;
    } else {
      g.window = prevWindow;
    }
    if (prevDocument === undefined) {
      delete g.document;
    } else {
      g.document = prevDocument;
    }
    if (prevMutationObserver === undefined) {
      delete g.MutationObserver;
    } else {
      g.MutationObserver = prevMutationObserver;
    }
    if (prevRaf === undefined) {
      delete g.requestAnimationFrame;
    } else {
      g.requestAnimationFrame = prevRaf;
    }
  }
}

async function testSidepanelGuards(): Promise<void> {
  // 1. MV3 IIFE contract: sidepanel.ts must remain export-free
  const sidepanelSource = fs.readFileSync(
    path.resolve(__dirname, 'sidepanel/sidepanel.ts'),
    'utf8'
  );
  assert.equal(
    /^\s*export\s/m.test(sidepanelSource),
    false,
    'sidepanel.ts must remain export-free for MV3 IIFE bundling'
  );

  const revokedObj = makeRevokedProxy({});
  const revokedArr = makeRevokedProxy([]);
  const g = globalThis as Record<string, unknown>;
  const prevChrome = g.chrome;
  const prevDocument = g.document;
  const prevFetch = g.fetch;
  const prevDateNow = Date.now;

  interface FakeSidepanelEl {
    id: string;
    innerHTML: string;
    value: string;
    checked: boolean;
    className: string;
    listeners: Map<string, Array<(e?: unknown) => void>>;
    attrs: Record<string, string>;
    setAttribute: (k: string, v: string) => void;
    getAttribute: (k: string) => string | null;
    addEventListener: (ev: string, fn: (e?: unknown) => void) => void;
    querySelector: () => null;
    querySelectorAll: () => unknown[];
  }

  const fakeElements = new Map<string, FakeSidepanelEl>();
  const makeEl = (id: string): FakeSidepanelEl => {
    const el: FakeSidepanelEl = {
      id,
      innerHTML: '',
      value: '',
      checked: false,
      className: '',
      listeners: new Map(),
      attrs: {},
      setAttribute(k: string, v: string) {
        this.attrs[k] = v;
      },
      getAttribute(k: string) {
        return Object.hasOwn(this.attrs, k) ? this.attrs[k]! : null;
      },
      addEventListener(ev: string, fn: (e?: unknown) => void) {
        const list = this.listeners.get(ev) ?? [];
        list.push(fn);
        this.listeners.set(ev, list);
      },
      querySelector: () => null,
      querySelectorAll: () => [],
    };
    fakeElements.set(id, el);
    return el;
  };

  const panelRoot = makeEl('panel-root');
  const pinnedSlot = makeEl('pinned-alerts-slot');
  const dealRadarSlot = makeEl('deal-radar-slot');
  const merchantSlot = makeEl('merchant-trust-slot');
  const btnRefresh = makeEl('btn-refresh');
  const formQuickInspect = makeEl('form-quick-inspect');
  const inpQuickQuery = makeEl('inp-quick-query');
  const chkOptIn = makeEl('chk-crowd-optin');
  const chkCheckoutGuard = makeEl('chk-checkout-guard');
  const inpApiBase = makeEl('inp-api-base');

  const flushMicrotasks = async () => {
    for (let i = 0; i < 8; i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 0));
    }
  };

  try {
    const domReadyListeners: Array<() => void> = [];
    const storageListeners: Array<
      (changes: unknown, areaName: string) => void
    > = [];
    const sentMessages: Array<Record<string, unknown>> = [];
    const fetchedUrls: string[] = [];
    let nextFetchFullResponse: unknown = null;
    let nextQuickQueryResponse: unknown = null;

    g.document = {
      documentElement: { lang: 'en' },
      addEventListener: (ev: string, fn: () => void) => {
        if (ev === 'DOMContentLoaded') domReadyListeners.push(fn);
      },
      getElementById: (id: string) => fakeElements.get(id) ?? null,
      querySelectorAll: () => [],
    };

    g.fetch = async (url: string) => {
      fetchedUrls.push(url);
      const parsed = new URL(url);
      if (parsed.pathname === '/api/v1/rate/deals') {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            ok: true,
            genuineDeals: [
              revokedObj,
              {
                productName: `${'😀'.repeat(510)}\u0000\u0007\uD800`,
                platform: 'shopee\u0000',
                merchantName: 'Shop\u0000\uDC00',
                productHref: 'javascript:alert(1)',
                offerUrl: 'data:text/html,<script>alert(1)</script>',
                savingsVsMedianVnd: -0,
                savingsVsMedianPct: Infinity,
                priceCurrent: Number.MAX_SAFE_INTEGER + 1,
              },
            ],
            priceSpreadLeaders: [
              {
                productName: 'Spread\u0000\uD800 Phone',
                cheapestPlatform: 'tiki',
                priciestPlatform: 'lazada',
                minPrice: -500_000,
                maxPrice: NaN,
                spreadVnd: -0,
                cheapestOfferUrl: 'javascript:alert(2)',
              },
            ],
            fakeSaleTraps: [
              {
                productName: 'Trap\u0007\uDC00 Item',
                platform: 'lazada',
                fakeMarkupPct: 99_999,
                priceOriginal: Infinity,
                priceCurrent: -100,
              },
            ],
          }),
          body: { cancel: () => {} },
        };
      }
      if (parsed.pathname === '/api/v1/rate/merchants') {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            ok: true,
            data: [
              revokedObj,
              {
                id: '../evil',
                slug: '__proto__',
                name: 'Safe\u0000\uD800 Merchant',
                platform: 'shopee',
                is_official: true,
                trust_score: -0,
                risk_score: 150,
                dosafe_risk_score: -5,
                review_risk_score: Infinity,
                product_count: Number.MAX_SAFE_INTEGER + 1,
              },
            ],
          }),
          body: { cancel: () => {} },
        };
      }
      if (parsed.pathname === '/api/v1/rate/watchlist') {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            ok: true,
            data: [
              { slug: 'iphone-16-pro', bestPriceVnd: -0 },
              { slug: 'galaxy-s25', bestPriceVnd: Number.MAX_SAFE_INTEGER + 1 },
            ],
          }),
          body: { cancel: () => {} },
        };
      }
      return {
        ok: false,
        status: 404,
        json: async () => null,
        body: { cancel: () => {} },
      };
    };

    g.chrome = {
      i18n: {
        getMessage: () => '',
      },
      storage: {
        local: {
          // Synchronous throw must be caught cleanly during DOMContentLoaded hydration
          get: () => {
            throw new Error('storage.local.get synchronous failure');
          },
          set: async () => {},
        },
        onChanged: {
          addListener: (fn: (changes: unknown, areaName: string) => void) => {
            storageListeners.push(fn);
          },
        },
      },
      runtime: {
        sendMessage: async (msg: Record<string, unknown>) => {
          sentMessages.push(msg);
          if (msg.type === 'RATE_SIDEPANEL_FETCH_FULL') {
            return nextFetchFullResponse;
          }
          if (msg.type === 'RATE_SIDEPANEL_QUICK_QUERY') {
            return nextQuickQueryResponse;
          }
          return { ok: false };
        },
      },
    };

    // 2. Load sidepanel.ts and trigger DOMContentLoaded with adversarial full-lookup payload
    nextFetchFullResponse = {
      ok: true,
      settings: {
        apiBaseUrl: 'javascript:alert(1)',
        crowdContributeOptIn: false,
        checkoutGuardEnabled: true,
      },
      signal: {
        platform: 'shopee\u0000\uD800',
        canonicalUrl: 'javascript:alert(1)',
        title: `${'😀'.repeat(510)}\u0000\u0007\uD800`,
        price: -0,
      },
      data: {
        matchStatus: 'exact_listing',
        categorySlug: '__proto__',
        productDetailUrl: 'javascript:alert(1)',
        compareUrl: 'data:text/html,evil',
        leaderboardUrl: 'javascript:alert(2)',
        versusUrl: 'javascript:alert(3)',
        selectedVariant: '256GB\u0000\uD800',
        masterProduct: {
          slug: 'iphone-16-pro',
          name: 'iPhone 16 Pro\u0000\uD800',
          key_specs: {
            screen: '6.3"\u0000\uD800 OLED',
            chip: 'A18\u0007 Pro',
          },
        },
        priceAssessment: {
          verdict: 'fair_price',
          observedPrice: -0,
          marketMedianPrice: Number.MAX_SAFE_INTEGER + 1,
          badgeLabel: 'Fair\u0000\uD800',
          explanation: 'Reasonable\u0007\uDC00',
        },
        merchantProfile: {
          trust_score: -0,
          risk_score: 999,
          dosafe_risk_score: -10,
          review_risk_score: NaN,
          pricing_risk_score: 30,
          pricing_risk: {
            score: 30,
            reason_codes: ['LOW_STORE_RATING_PENALTY'],
            fake_sale_ratio_pct: null,
            bait_price_ratio_pct: null,
            seo_bait_oos_ratio_pct: null,
          },
        },
        priceHistory: {
          lowestEverPrice: -50_000,
          highestEverPrice: Infinity,
          points: revokedArr,
        },
        leaderboardStandings: [
          revokedObj,
          makeThrowingObject([
            'criterion',
            'rank',
            'totalInCategory',
            'score5',
          ]),
          {
            criterion: 'combined',
            rank: -0,
            totalInCategory: Number.MAX_SAFE_INTEGER + 1,
            score5: -0,
          },
          {
            criterion: '__proto__',
            rank: 1.5,
            totalInCategory: -5,
            score5: NaN,
          },
        ],
        radarSignal: {
          verdict: 'spread',
          spreadPct: Number.MAX_SAFE_INTEGER + 1,
          savingsPct: -0,
          fakeMarkupPct: Infinity,
        },
        allOffers: [revokedObj, makeThrowingObject(['price_current', 'url'])],
      },
    };

    await import(
      new URL('./sidepanel/sidepanel.js?case=3334sp', import.meta.url).href
    );
    const domReadyCb = domReadyListeners[0];
    assert.ok(domReadyCb);
    assert.doesNotThrow(() => domReadyCb());
    await flushMicrotasks();

    // Verify rendered HTML has zero lone surrogates, zero control chars, zero javascript:/data: hrefs,
    // and zero -0 or NaN artifacts
    for (const slot of [panelRoot, dealRadarSlot, merchantSlot, pinnedSlot]) {
      assert.equal(
        LONE_SURROGATE_RE.test(slot.innerHTML),
        false,
        `Lone surrogate leaked in ${slot.id}`
      );
      assert.equal(
        /\p{Cc}/u.test(slot.innerHTML.replace(/[\r\n\t]/g, '')),
        false,
        `Control char leaked in ${slot.id}`
      );
      assert.equal(
        slot.innerHTML.toLowerCase().includes('javascript:'),
        false,
        `javascript: URI leaked in ${slot.id}`
      );
      assert.equal(
        slot.innerHTML.toLowerCase().includes('data:text/html'),
        false,
        `data: URI leaked in ${slot.id}`
      );
    }

    // Verify all fetch calls targeted the safe fallback origin (https://rate.vn), never javascript:
    assert.equal(fetchedUrls.length >= 2, true);
    for (const u of fetchedUrls) {
      const parsed = new URL(u);
      assert.equal(parsed.protocol, 'https:');
      assert.equal(parsed.hostname, 'rate.vn');
    }

    // Verify stored pricing_risk reason_codes array renders even when ratio fields are null (#4817)
    assert.ok(
      panelRoot.innerHTML.includes(t('pricingReasonLowStoreRating')),
      'sidepanel must render array-backed pricing_risk reason_codes even with null ratios'
    );

    // Verify merchant slug '__proto__' / id '../evil' fell back safely to /merchants
    assert.equal(merchantSlot.innerHTML.includes('__proto__'), false);
    assert.equal(merchantSlot.innerHTML.includes('..%2Fevil'), false);
    // Verify #3847 Merchant Trust Directory builder & CSP-safe logo fallback binding
    assert.equal(
      merchantSlot.innerHTML.includes('data-merchant-trust-directory="true"'),
      true
    );
    assert.equal(
      merchantSlot.innerHTML.includes('data-merchant-avatar='),
      true
    );
    assert.equal(
      merchantSlot.innerHTML.includes('data-merchant-badge="official"'),
      true
    );
    assert.equal((merchantSlot.listeners.get('error') ?? []).length, 1);

    // 3. storage.onChanged guards: revoked proxy, throwing getters, non-string areaName,
    //    corrupt crowdConsentVersion (-0, -1, 2.5, NaN, Infinity, unsafe int)
    const storageChangeCb = storageListeners[0];
    assert.ok(storageChangeCb);
    storageChangeCb(revokedObj, 'local');
    storageChangeCb(makeThrowingObject(['apiBaseUrl']), 'local');
    storageChangeCb({ apiBaseUrl: makeThrowingObject(['newValue']) }, 'local');
    storageChangeCb(
      { apiBaseUrl: { newValue: 'javascript:alert(1)' } },
      'local'
    );
    assert.equal(inpApiBase.value, 'https://rate.vn');

    for (const badVersion of [
      -0,
      -1,
      2.5,
      NaN,
      Infinity,
      Number.MAX_SAFE_INTEGER + 1,
    ]) {
      storageChangeCb(
        {
          crowdContributeOptIn: { newValue: true },
          crowdConsentVersion: { newValue: badVersion },
        },
        'local'
      );
      assert.equal(chkOptIn.checked, false);
    }
    assert.equal(chkCheckoutGuard.checked, true);

    // 4. Quick query form submit: surrogate-safe truncation + error payload with invalid status/retryAfter
    inpQuickQuery.value = `${'😀'.repeat(510)}\u0000\u0007\uD800`;
    nextQuickQueryResponse = {
      ok: false,
      status: -0,
      retryAfterSeconds: Infinity,
      signal: { title: 'Err\u0000\uD800 Title' },
    };
    const submitHandlers = formQuickInspect.listeners.get('submit') ?? [];
    assert.equal(submitHandlers.length > 0, true);
    submitHandlers[0]!({ preventDefault() {} });
    await flushMicrotasks();

    const quickMsg = sentMessages.find(
      (m) => m.type === 'RATE_SIDEPANEL_QUICK_QUERY'
    );
    assert.ok(quickMsg);
    const sentQuery = String(quickMsg.query ?? '');
    assert.equal(LONE_SURROGATE_RE.test(sentQuery), false);
    assert.equal(/\p{Cc}/u.test(sentQuery), false);
    assert.equal([...sentQuery].length, 500);
    assert.equal(LONE_SURROGATE_RE.test(panelRoot.innerHTML), false);
    assert.equal(panelRoot.innerHTML.includes('Infinity'), false);

    // 5. Poisoned Date.now() returning -0 / throwing during refresh with pinned alerts
    storageChangeCb(
      {
        ratePinnedPriceAlertsV1: {
          newValue: [
            {
              slug: 'iphone-16-pro',
              productName: 'iPhone 16 Pro',
              categorySlug: 'smartphones',
              targetPriceVnd: 25_000_000,
              bestPriceAtPinVnd: 27_000_000,
              currentPriceVnd: 27_000_000,
              pinnedAt: '2026-01-01T00:00:00.000Z',
            },
          ],
        },
      },
      'local'
    );
    Date.now = () => {
      throw new Error('clock failure');
    };
    const refreshHandlers = btnRefresh.listeners.get('click') ?? [];
    assert.equal(refreshHandlers.length > 0, true);
    assert.doesNotThrow(() => refreshHandlers[0]!());
    await flushMicrotasks();
    assert.equal(LONE_SURROGATE_RE.test(pinnedSlot.innerHTML), false);
  } finally {
    Date.now = prevDateNow;
    if (prevChrome === undefined) {
      delete g.chrome;
    } else {
      g.chrome = prevChrome;
    }
    if (prevDocument === undefined) {
      delete g.document;
    } else {
      g.document = prevDocument;
    }
    if (prevFetch === undefined) {
      delete g.fetch;
    } else {
      g.fetch = prevFetch;
    }
  }
}

function testTrustPillViewGuards(): void {
  const revokedObj = makeRevokedProxy({});

  // 1. Null, non-plain, revoked proxy, and non-renderable lookups fail closed
  for (const bad of [
    null,
    undefined,
    'text',
    42,
    [],
    revokedObj,
    { matchStatus: 'not_found', isAccessoryOrPart: false },
    { matchStatus: 'accessory_skip', isAccessoryOrPart: false },
    { matchStatus: 'exact_listing', isAccessoryOrPart: true },
  ]) {
    assert.equal(buildTrustPillViewModel(bad as unknown as never), null);
    assert.equal(renderTrustPillShadowHtml(bad as unknown as never), '');
  }

  // 2. Throwing getters on masterProduct, reviewSummary, priceAssessment, radarSignal
  const throwingLookup = {
    matchStatus: 'exact_listing',
    isAccessoryOrPart: false,
    masterProduct: makeThrowingObject([
      'rating_score_5',
      'rating_score',
      'user_rating_weighted',
      'average_rating',
      'expert_rating',
    ]),
    reviewSummary: makeThrowingObject(['total_analyzed', 'authentic_pct']),
    priceAssessment: makeThrowingObject([
      'verdict',
      'badgeLabel',
      'explanation',
      'cheaperOfferCount',
      'maxSavingsAmount',
      'marketMinPrice',
      'implausiblyLow',
    ]),
    radarSignal: makeThrowingObject([
      'verdict',
      'genuineDeal',
      'savingsPct',
      'fakeMarkupPct',
      'spreadPct',
    ]),
  } as unknown as ExtensionLookupData;
  const throwingHtml = renderTrustPillShadowHtml(throwingLookup, 'en');
  assert.ok(throwingHtml.includes('id="rate-pill-trigger"'));
  assert.ok(throwingHtml.includes('data-pill-buyer-state="empty"'));
  assert.equal(throwingHtml.includes('data-pill-expert-rating="true"'), false);
  assert.equal(LONE_SURROGATE_RE.test(throwingHtml), false);

  // 3. Invalid Buyer & Expert ratings (-0, -1, 0, 101, NaN, Infinity) fall back safely
  for (const badRating of [
    -0,
    -1,
    0,
    101,
    Number.NaN,
    Number.POSITIVE_INFINITY,
  ]) {
    const view = buildTrustPillViewModel(
      {
        matchStatus: 'canonical_model',
        isAccessoryOrPart: false,
        masterProduct: {
          rating_score_5: badRating,
          user_rating_weighted: badRating,
          average_rating: badRating,
          expert_rating: badRating,
        },
        reviewSummary: {
          total_analyzed: 10,
          authentic_pct: badRating,
        },
        priceAssessment: null,
        radarSignal: null,
      } as unknown as ExtensionLookupData,
      'en'
    );
    assert.ok(view);
    assert.equal(view.buyerStars5, null);
    assert.equal(view.expertStars5, null);
    assert.equal(
      view.authenticRatio,
      badRating === 0 && !Object.is(badRating, -0) ? 0 : null
    );
  }

  // 4. Prototype pollution must not leak rating, expert_rating, verdict, or radarSignal
  const protoObj = Object.prototype as Record<string, unknown>;
  const savedProto = [
    'rating_score_5',
    'expert_rating',
    'radarSignal',
    'reviewSummary',
  ].map(
    (k) =>
      [
        k,
        Object.prototype.hasOwnProperty.call(protoObj, k),
        protoObj[k],
      ] as const
  );
  try {
    protoObj.rating_score_5 = 4.9;
    protoObj.expert_rating = 9.8;
    protoObj.radarSignal = { verdict: 'fake_sale_trap', fakeMarkupPct: 88 };
    protoObj.reviewSummary = { total_analyzed: 99, authentic_pct: 99 };

    const cleanLookup = {
      matchStatus: 'canonical_model',
      isAccessoryOrPart: false,
      masterProduct: {},
      priceAssessment: null,
    } as unknown as ExtensionLookupData;
    const view = buildTrustPillViewModel(cleanLookup, 'en');
    assert.ok(view);
    assert.equal(view.buyerStars5, null);
    assert.equal(view.expertStars5, null);
    assert.equal(view.radarBadge, null);
    assert.equal(view.authenticRatio, null);
  } finally {
    for (const [k, hadOwn, prevVal] of savedProto) {
      if (hadOwn) protoObj[k] = prevVal;
      else delete protoObj[k];
    }
  }

  // 5. XSS payloads, lone surrogates, and control chars are escaped/stripped
  const hostileHtml = renderTrustPillShadowHtml(
    {
      matchStatus: 'exact_listing',
      isAccessoryOrPart: false,
      priceAssessment: {
        verdict: 'above_market',
        badgeLabel: '"><img src=x onerror=alert(1)>\u0000\uD800',
        explanation: '<script>alert(2)</script>',
        cheaperOfferCount: 0,
        maxSavingsAmount: 0,
        marketMinPrice: 1_500_000,
      },
      masterProduct: {
        rating_score_5: 4.3,
        expert_rating: 8.5,
      },
      reviewSummary: {
        total_analyzed: 12,
        authentic_pct: 150,
      },
      radarSignal: null,
    } as unknown as ExtensionLookupData,
    'en\u0000\uD800'
  );
  assert.equal(hostileHtml.includes('<img'), false);
  assert.equal(hostileHtml.includes('<script>'), false);
  assert.equal(LONE_SURROGATE_RE.test(hostileHtml), false);
  assert.equal(/\p{Cc}/u.test(hostileHtml.replace(/[\r\n\t]/g, '')), false);
  assert.equal(hostileHtml.includes('150%'), false);
  assert.equal(
    (hostileHtml.match(/<[^>]+>/g) ?? []).some((tag) =>
      /\s+on[a-z]+\s*=/i.test(tag.replace(/"[^"]*"/g, '""'))
    ),
    false,
    'rendered Trust Pill HTML must contain zero inline event handlers'
  );
  assert.equal(/\/\s*10\b/i.test(hostileHtml), false);
  // Expert chip is intentionally omitted from the compact floating Trust Pill (shown in Side Panel).
  assert.equal(hostileHtml.includes('data-pill-expert-rating="true"'), false);

  // 6. Automated benchmark score origin uses distinct label in Trust Pill view model & Side Panel (#4170)
  const autoLookup = {
    matchStatus: 'canonical_model',
    isAccessoryOrPart: false,
    priceAssessment: {
      verdict: 'fair_market_price',
      badgeLabel: 'Fair market price',
      explanation: 'Aligned with median.',
      cheaperOfferCount: 0,
      maxSavingsAmount: 0,
      marketMinPrice: 12_990_000,
    },
    masterProduct: {
      rating_score_5: null,
      expert_rating: 7.6,
      expert_score_origin: 'automated_benchmark',
    },
    reviewSummary: null,
    radarSignal: null,
  } as unknown as ExtensionLookupData;
  const autoPillModel = buildTrustPillViewModel(autoLookup, 'en');
  assert.ok(autoPillModel);
  assert.equal(autoPillModel.isAutomatedBenchmark, true);
  assert.equal(autoPillModel.expertLabel, t('pillAutomatedBenchmarkLabel'));
  assert.notEqual(autoPillModel.expertLabel, t('pillExpertLabel'));

  const autoPillHtml = renderTrustPillShadowHtml(autoLookup, 'en');
  assert.equal(autoPillHtml.includes('data-pill-expert-rating="true"'), false);
  assert.equal(autoPillHtml.includes(t('pillExpertLabel')), false);

  const autoReviewCardHtml = renderReviewCardHtml(
    null,
    {
      rating_score_5: null,
      rating_score: null,
      user_rating_weighted: 0,
      average_rating: 0,
      expert_rating: 7.6,
      expert_score_origin: 'automated_benchmark',
    },
    'en'
  );
  assert.ok(
    autoReviewCardHtml.includes('data-score-origin="automated_benchmark"')
  );
  assert.ok(autoReviewCardHtml.includes(t('reviewAutomatedBenchmarkLabel')));
  assert.equal(
    autoReviewCardHtml.includes(`>${t('reviewExpertLabel')}<`),
    false
  );
}

async function testIssue4926HostAndFetchResilienceGuards(): Promise<void> {
  // 1. Apex lazada.vn host parity in manifest.json and CHROMEWEBSTORE.md
  const manifestPath = path.resolve(__dirname, '../manifest.json');
  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8')) as {
    host_permissions?: string[];
    content_scripts?: Array<{ matches?: string[] }>;
  };
  const hostPerms = manifest.host_permissions ?? [];
  const csMatches = manifest.content_scripts?.[0]?.matches ?? [];
  assert.ok(
    hostPerms.includes('https://lazada.vn/*'),
    'manifest.json host_permissions must include https://lazada.vn/*'
  );
  assert.ok(
    hostPerms.includes('https://*.lazada.vn/*'),
    'manifest.json host_permissions must include https://*.lazada.vn/*'
  );
  assert.ok(
    csMatches.includes('https://lazada.vn/*'),
    'manifest.json content_scripts[0].matches must include https://lazada.vn/*'
  );
  assert.ok(
    csMatches.includes('https://*.lazada.vn/*'),
    'manifest.json content_scripts[0].matches must include https://*.lazada.vn/*'
  );

  const cwsDoc = fs.readFileSync(
    path.resolve(__dirname, '../CHROMEWEBSTORE.md'),
    'utf8'
  );
  const cwsPermSection = cwsDoc.slice(
    cwsDoc.indexOf('## 2. Permissions'),
    cwsDoc.indexOf('## 3.')
  );
  assert.ok(
    cwsPermSection.includes('`https://lazada.vn/*`'),
    'CHROMEWEBSTORE.md must list `https://lazada.vn/*`'
  );
  assert.ok(
    cwsPermSection.includes('`https://*.lazada.vn/*`'),
    'CHROMEWEBSTORE.md must list `https://*.lazada.vn/*`'
  );

  // Verify service-worker.ts has endpoint validation and bounded response parsing
  const swSource = fs.readFileSync(
    path.resolve(__dirname, 'background/service-worker.ts'),
    'utf8'
  );
  const baitIdx = swSource.indexOf("msgType === 'RATE_SUBMIT_BAIT_REPORT'");
  const socialIdx = swSource.indexOf("msgType === 'RATE_SUBMIT_SOCIAL_LINK'");
  assert.ok(baitIdx > 0 && socialIdx > baitIdx);
  const baitSlice = swSource.slice(baitIdx, socialIdx);
  const socialSlice = swSource.slice(socialIdx);
  assert.ok(baitSlice.includes('if (!apiBaseUrl)'));
  assert.ok(baitSlice.includes('isSafeHttpOrHttpsUrl(endpoint)'));
  assert.ok(baitSlice.includes('readBoundedJsonResponse('));
  assert.equal(baitSlice.includes('await res.json()'), false);
  assert.ok(socialSlice.includes('if (!apiBaseUrl)'));
  assert.ok(socialSlice.includes('isSafeHttpOrHttpsUrl(endpoint)'));
  assert.ok(socialSlice.includes('readBoundedJsonResponse('));
  assert.equal(socialSlice.includes('await res.json()'), false);

  const g = globalThis as Record<string, unknown>;
  const prevChrome = g.chrome;
  const prevFetch = g.fetch;
  const prevDocument = g.document;
  const prevDateNow = Date.now;

  // 2. Service-worker submission hardening & apex lazada.vn sender acceptance
  try {
    const onMessageListeners: Array<
      (
        msg: unknown,
        sender: unknown,
        sendResponse: (res: unknown) => void
      ) => boolean
    > = [];
    const seenRequests: Array<{ url: string; body: string }> = [];
    let nextFetchHandler: (
      url: string,
      init?: { body?: string; signal?: AbortSignal }
    ) => Promise<unknown> = async () =>
      new Response(JSON.stringify({ ok: true, code: 'OK', data: { id: 1 } }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });

    g.fetch = async (
      url: string,
      init?: { body?: string; signal?: AbortSignal }
    ) => {
      seenRequests.push({ url, body: String(init?.body ?? '') });
      return nextFetchHandler(url, init);
    };

    g.chrome = {
      i18n: { getMessage: () => '' },
      runtime: {
        id: 'rate-ext-4926',
        getManifest: () => ({ version: '2.0.1' }),
        getURL: (p: string) => `chrome-extension://rate-ext-4926/${p}`,
        onStartup: { addListener: () => {} },
        onInstalled: { addListener: () => {} },
        onMessage: {
          addListener: (
            fn: (
              msg: unknown,
              sender: unknown,
              sendResponse: (res: unknown) => void
            ) => boolean
          ) => {
            onMessageListeners.push(fn);
          },
        },
      },
      sidePanel: { setPanelBehavior: async () => {}, open: async () => {} },
      action: {
        setBadgeText: async () => {},
        setBadgeBackgroundColor: async () => {},
      },
      tabs: { create: async () => {}, query: async () => [] },
      storage: {
        local: {
          get: async () => ({ apiBaseUrl: 'https://rate.vn' }),
          set: async () => {},
          remove: async () => {},
        },
        session: {
          get: async () => ({}),
          set: async () => {},
          remove: async () => {},
        },
      },
    };

    await import(
      new URL('./background/service-worker.js?case=4926sw', import.meta.url)
        .href
    );
    const onMessage = onMessageListeners[0];
    assert.ok(onMessage);

    const dispatch = (
      msg: unknown,
      sender: unknown
    ): Promise<Record<string, unknown>> =>
      new Promise((resolve) => {
        const ret = onMessage(msg, sender, (res) =>
          resolve(res as Record<string, unknown>)
        );
        if (ret === false) {
          queueMicrotask(() => resolve({ __noResponse: true }));
        }
      });

    const privilegedSender = {
      id: 'rate-ext-4926',
      url: 'chrome-extension://rate-ext-4926/sidepanel/sidepanel.html',
    };

    // Apex lazada.vn sender is accepted
    const apexLazadaRes = await dispatch(
      { type: 'RATE_OPEN_SIDE_PANEL' },
      {
        id: 'rate-ext-4926',
        frameId: 0,
        documentLifecycle: 'active',
        tab: { id: 12, windowId: 1, active: true },
        url: 'https://lazada.vn/products/iphone-16-i12345.html',
      }
    );
    assert.equal(apexLazadaRes.ok, true);

    const validUuid = '11111111-1111-4111-8111-111111111111';

    // 2a. RATE_SUBMIT_SOCIAL_LINK rejects non-https, control chars, lone surrogates, credentials, malformed URLs
    seenRequests.length = 0;
    for (const badSocialUrl of [
      null,
      undefined,
      123,
      'http://youtube.com/watch?v=1234567890',
      'javascript:alert(1)',
      'https:youtube.com/watch?v=1234567890',
      'https://user:pass@youtube.com/watch?v=1234567890',
      'https://user@youtube.com/watch?v=1234567890',
      'https://@youtube.com/watch?v=1234567890',
      'https://youtube.com/watch?v=1234\u00005678',
      'https://youtube.com/watch?v=1234\r\n5678',
      'https://youtube.com/watch?v=1234\t5678',
      'https://youtube.com/watch?v=1234\uD8005678',
      'https://youtube.com/watch?v=1234 5678',
      'https://localhost/watch?v=1234567890',
      'https://:::invalid/watch?v=1234567890',
      'https://a.b',
    ]) {
      const badRes = await dispatch(
        {
          type: 'RATE_SUBMIT_SOCIAL_LINK',
          masterProductId: validUuid,
          url: badSocialUrl,
        },
        privilegedSender
      );
      assert.equal(
        badRes.ok,
        false,
        `Expected rejection for social URL: ${String(badSocialUrl)}`
      );
      assert.equal(badRes.status, 400);
    }
    assert.equal(
      seenRequests.length,
      0,
      'Invalid social URLs must not trigger fetch'
    );

    // 2b. RATE_SUBMIT_SOCIAL_LINK accepts valid https URL (including @ in path) and parses bounded JSON
    const validSocialUrl =
      'https://www.tiktok.com/@reviewer/video/7123456789012345678';
    const validSocialRes = await dispatch(
      {
        type: 'RATE_SUBMIT_SOCIAL_LINK',
        masterProductId: validUuid,
        url: validSocialUrl,
      },
      privilegedSender
    );
    assert.equal(validSocialRes.ok, true);
    assert.equal(validSocialRes.status, 200);
    assert.equal(validSocialRes.code, 'OK');
    assert.equal(seenRequests.length, 1);
    assert.deepEqual(JSON.parse(seenRequests[0]!.body), {
      url: validSocialUrl,
    });

    // 2c. Oversized Content-Length in RATE_SUBMIT_BAIT_REPORT cancels body without reading
    let clCancelCalls = 0;
    let clGetReaderCalls = 0;
    nextFetchHandler = async () => ({
      ok: true,
      status: 200,
      headers: {
        get: (name: string) =>
          name.toLowerCase() === 'content-length' ? '262144' : null,
      },
      body: {
        getReader: () => {
          clGetReaderCalls += 1;
          throw new Error('must not read oversized content-length stream');
        },
        cancel: () => {
          clCancelCalls += 1;
        },
      },
    });
    const oversizedClBaitRes = await dispatch(
      {
        type: 'RATE_SUBMIT_BAIT_REPORT',
        merchantId: validUuid,
        action: 'report',
        reason: 'messaged_out_of_stock',
      },
      privilegedSender
    );
    assert.equal(oversizedClBaitRes.ok, false);
    assert.equal(oversizedClBaitRes.status, 200);
    assert.equal(oversizedClBaitRes.code, 'INVALID_RESPONSE');
    assert.equal(typeof oversizedClBaitRes.error, 'string');
    assert.ok(String(oversizedClBaitRes.error).length > 0);
    assert.equal(oversizedClBaitRes.data, null);
    assert.equal(clGetReaderCalls, 0);
    assert.equal(clCancelCalls, 1);

    // 2d. Oversized streaming ReadableStream (no Content-Length) in RATE_SUBMIT_SOCIAL_LINK stops early and cancels
    let streamCancelled = false;
    let pullCount = 0;
    const chunk40k = new Uint8Array(40 * 1024).fill(65);
    nextFetchHandler = async () =>
      new Response(
        new ReadableStream<Uint8Array>({
          pull(controller) {
            pullCount += 1;
            if (pullCount <= 5) {
              controller.enqueue(chunk40k);
            } else {
              controller.close();
            }
          },
          cancel() {
            streamCancelled = true;
          },
        }),
        { status: 200 }
      );
    const oversizedStreamSocialRes = await dispatch(
      {
        type: 'RATE_SUBMIT_SOCIAL_LINK',
        masterProductId: validUuid,
        url: validSocialUrl,
      },
      privilegedSender
    );
    assert.equal(oversizedStreamSocialRes.ok, false);
    assert.equal(oversizedStreamSocialRes.status, 200);
    assert.equal(oversizedStreamSocialRes.code, 'INVALID_RESPONSE');
    assert.equal(typeof oversizedStreamSocialRes.error, 'string');
    assert.ok(String(oversizedStreamSocialRes.error).length > 0);
    assert.equal(oversizedStreamSocialRes.data, null);
    assert.equal(streamCancelled, true);
    assert.ok(
      pullCount < 5,
      `Oversized stream should abort early (pulls=${pullCount})`
    );

    // 2e. Malformed JSON in RATE_SUBMIT_BAIT_REPORT releases body cleanly
    let malformedCancelCalls = 0;
    nextFetchHandler = async () => ({
      ok: true,
      status: 200,
      headers: { get: () => null },
      text: async () => '{invalid-json',
      body: {
        cancel: () => {
          malformedCancelCalls += 1;
        },
      },
    });
    const malformedBaitRes = await dispatch(
      {
        type: 'RATE_SUBMIT_BAIT_REPORT',
        merchantId: validUuid,
        action: 'report',
        reason: 'messaged_out_of_stock',
      },
      privilegedSender
    );
    assert.equal(malformedBaitRes.ok, false);
    assert.equal(malformedBaitRes.status, 200);
    assert.equal(malformedBaitRes.code, 'INVALID_RESPONSE');
    assert.equal(typeof malformedBaitRes.error, 'string');
    assert.ok(String(malformedBaitRes.error).length > 0);
    assert.equal(malformedBaitRes.data, null);
    assert.equal(malformedCancelCalls, 1);
  } finally {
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
  }

  // 3. Sidepanel fetch resilience: bounded readJsonResponseSafely + per-chunk error isolation
  try {
    interface FakeEl4926 {
      id: string;
      innerHTML: string;
      value: string;
      checked: boolean;
      className: string;
      listeners: Map<string, Array<(e?: unknown) => void>>;
      attrs: Record<string, string>;
      setAttribute: (k: string, v: string) => void;
      getAttribute: (k: string) => string | null;
      addEventListener: (ev: string, fn: (e?: unknown) => void) => void;
      querySelector: () => null;
      querySelectorAll: () => unknown[];
    }
    const elements = new Map<string, FakeEl4926>();
    const makeEl = (id: string): FakeEl4926 => {
      const el: FakeEl4926 = {
        id,
        innerHTML: '',
        value: '',
        checked: false,
        className: '',
        listeners: new Map(),
        attrs: {},
        setAttribute(k: string, v: string) {
          this.attrs[k] = v;
        },
        getAttribute(k: string) {
          return Object.hasOwn(this.attrs, k) ? this.attrs[k]! : null;
        },
        addEventListener(ev: string, fn: (e?: unknown) => void) {
          const list = this.listeners.get(ev) ?? [];
          list.push(fn);
          this.listeners.set(ev, list);
        },
        querySelector: () => null,
        querySelectorAll: () => [],
      };
      elements.set(id, el);
      return el;
    };

    makeEl('panel-root');
    const pinnedSlot = makeEl('pinned-alerts-slot');
    const dealRadarSlot = makeEl('deal-radar-slot');
    const merchantSlot = makeEl('merchant-trust-slot');
    makeEl('btn-refresh');
    makeEl('form-quick-inspect');
    makeEl('inp-quick-query');
    makeEl('chk-crowd-optin');
    makeEl('chk-checkout-guard');
    makeEl('inp-api-base');

    const domReadyListeners: Array<() => void> = [];
    const savedPinnedSnapshots: Array<
      Array<{ slug: string; currentPriceVnd?: number | null }>
    > = [];
    let dealsCancelCalls = 0;
    let merchantsStreamCancelled = false;
    const watchlistSignals: Array<AbortSignal | undefined> = [];
    let watchlistChunkCalls = 0;

    // 22 pinned alerts -> splits into 2 chunks (20 + 2)
    const initialPinnedAlerts = Array.from({ length: 22 }, (_, i) => ({
      slug: `pinned-item-${i + 1}`,
      productName: `Pinned Item ${i + 1}`,
      categorySlug: 'smartphones',
      targetPriceVnd: 25_000_000,
      bestPriceAtPinVnd: 27_000_000,
      currentPriceVnd: 27_000_000,
      pinnedAt: '2026-01-01T00:00:00.000Z',
    }));

    g.document = {
      documentElement: { lang: 'en' },
      addEventListener: (ev: string, fn: () => void) => {
        if (ev === 'DOMContentLoaded') domReadyListeners.push(fn);
      },
      getElementById: (id: string) => elements.get(id) ?? null,
      querySelectorAll: () => [],
    };

    g.fetch = async (url: string, init?: { signal?: AbortSignal }) => {
      const parsed = new URL(url);
      if (parsed.pathname === '/api/v1/rate/deals') {
        // Malformed JSON mock: readJsonResponseSafely must call releaseResponseBody(res)
        return {
          ok: true,
          status: 200,
          headers: { get: () => null },
          json: async () => {
            throw new SyntaxError('Unexpected token');
          },
          body: {
            cancel: () => {
              dealsCancelCalls += 1;
            },
          },
        };
      }
      if (parsed.pathname === '/api/v1/rate/merchants') {
        // Oversized streaming body (> 512 KiB): readJsonResponseSafely must cancel and return null
        let emitted = 0;
        const chunk200k = new Uint8Array(200 * 1024).fill(65);
        return new Response(
          new ReadableStream<Uint8Array>({
            pull(controller) {
              emitted += 1;
              if (emitted <= 5) {
                controller.enqueue(chunk200k);
              } else {
                controller.close();
              }
            },
            cancel() {
              merchantsStreamCancelled = true;
            },
          }),
          { status: 200 }
        );
      }
      if (parsed.pathname === '/api/v1/rate/watchlist') {
        watchlistChunkCalls += 1;
        watchlistSignals.push(init?.signal);
        const slugsParam = parsed.searchParams.get('slugs') ?? '';
        // Fail chunk 1 (containing pinned-item-1) transiently; chunk 2 (containing pinned-item-21) succeeds
        if (slugsParam.includes('pinned-item-1,')) {
          throw new Error('transient chunk 1 network failure');
        }
        return new Response(
          JSON.stringify({
            ok: true,
            items: {
              'pinned-item-21': {
                current_min_price: 24_500_000,
                best_offer: { price: 24_500_000, currency: 'VND' },
              },
            },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      return new Response(null, { status: 404 });
    };

    g.chrome = {
      i18n: { getMessage: () => '' },
      storage: {
        local: {
          get: async (keys: string | string[]) => {
            const list = Array.isArray(keys) ? keys : [keys];
            const out: Record<string, unknown> = {};
            if (list.includes(PINNED_ALERTS_STORAGE_KEY)) {
              out[PINNED_ALERTS_STORAGE_KEY] = initialPinnedAlerts;
            }
            if (list.includes('apiBaseUrl')) {
              out.apiBaseUrl = 'https://rate.vn';
            }
            return out;
          },
          set: async (items: Record<string, unknown>) => {
            const savedList = items[PINNED_ALERTS_STORAGE_KEY];
            if (Array.isArray(savedList)) {
              savedPinnedSnapshots.push(
                savedList as Array<{
                  slug: string;
                  currentPriceVnd?: number | null;
                }>
              );
            }
          },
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
              signal: null,
              data: null,
            };
          }
          return { ok: false };
        },
      },
    };

    await import(
      new URL('./sidepanel/sidepanel.js?case=4926sp', import.meta.url).href
    );
    const domReadyCb = domReadyListeners[0];
    assert.ok(domReadyCb);
    domReadyCb();
    for (let i = 0; i < 12; i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 0));
    }

    // Malformed deal radar response released body cleanly
    assert.equal(dealsCancelCalls, 1);
    assert.equal(dealRadarSlot.innerHTML, '');

    // Oversized merchant trust stream cancelled cleanly
    assert.equal(merchantsStreamCancelled, true);
    assert.equal(merchantSlot.innerHTML, '');

    // Per-chunk isolation in refreshPinnedAlertsLivePrices: 2 chunks ran with distinct signals,
    // chunk 1 failed, and chunk 2's live price update for pinned-item-21 survived!
    assert.equal(watchlistChunkCalls, 2);
    assert.equal(watchlistSignals.length, 2);
    assert.ok(watchlistSignals[0] instanceof AbortSignal);
    assert.ok(watchlistSignals[1] instanceof AbortSignal);
    assert.notEqual(
      watchlistSignals[0],
      watchlistSignals[1],
      'Each watchlist chunk must use its own isolated AbortSignal'
    );
    assert.ok(
      savedPinnedSnapshots.length >= 1,
      'Surviving watchlist chunk must persist updated pinned alerts'
    );
    const latestSaved = savedPinnedSnapshots[savedPinnedSnapshots.length - 1]!;
    const updatedItem21 = latestSaved.find((a) => a.slug === 'pinned-item-21');
    assert.ok(updatedItem21);
    assert.equal(updatedItem21.currentPriceVnd, 24_500_000);
    assert.ok(
      pinnedSlot.innerHTML.includes('24,500,000') ||
        pinnedSlot.innerHTML.includes('24.500.000'),
      'Pinned alerts UI must render surviving chunk live price'
    );
  } finally {
    Date.now = prevDateNow;
    if (prevChrome === undefined) {
      delete g.chrome;
    } else {
      g.chrome = prevChrome;
    }
    if (prevDocument === undefined) {
      delete g.document;
    } else {
      g.document = prevDocument;
    }
    if (prevFetch === undefined) {
      delete g.fetch;
    } else {
      g.fetch = prevFetch;
    }
  }
}

async function testIssue4965TiktokSingleSkuAndBoundedJsonGuards(): Promise<void> {
  const makeMockTiktokDoc = (opts: {
    jsonLd?: string[];
    scriptsById?: Record<string, string>;
    selectors?: Record<string, Array<{ textContent?: string }>>;
  }): Document => {
    const scriptsById = opts.scriptsById ?? {};
    const selectors = opts.selectors ?? {};
    const jsonLdNodes = (opts.jsonLd ?? []).map((textContent) => ({
      textContent,
    }));
    const getById = (id: string) =>
      Object.hasOwn(scriptsById, id) ? { textContent: scriptsById[id] } : null;
    const queryAll = (sel: string) => {
      if (sel === 'script[type="application/ld+json"]') return jsonLdNodes;
      if (Object.hasOwn(selectors, sel)) return selectors[sel]!;
      return [];
    };
    const queryOne = (sel: string) => {
      if (sel.startsWith('script#')) {
        return getById(sel.slice('script#'.length));
      }
      const list = queryAll(sel);
      return list.length > 0 ? list[0] : null;
    };
    return {
      title: '',
      getElementById: getById,
      querySelectorAll: queryAll,
      querySelector: queryOne,
    } as unknown as Document;
  };

  // 1a. Single-SKU TikTok SSR lacking price/stock (no DOM variant) preserves JSON-LD
  // price, originalPrice, stockState, stockQty, and skuId fallback, and does NOT set multiSkuMatched.
  const singleSkuMissingFieldsDoc = makeMockTiktokDoc({
    jsonLd: [
      JSON.stringify({
        '@type': 'Product',
        name: 'Samsung Galaxy S25 Ultra 256GB',
        sku: 'jsonld-sku-s25-256',
        offers: {
          '@type': 'Offer',
          price: 29_990_000,
          highPrice: 33_990_000,
          availability: 'https://schema.org/InStock',
          inventoryLevel: { value: 12 },
        },
      }),
    ],
    scriptsById: {
      __UNIVERSAL_DATA_FOR_REHYDRATION__: JSON.stringify({
        __DEFAULT_SCOPE__: {
          'webapp.pdp': {
            product_info: {
              product_id: '7777777778001',
              product_base: { title: 'Samsung Galaxy S25 Ultra 256GB' },
              seller: { seller_id: 'shop_samsung_vn' },
              skus: [
                {
                  sale_props: [{ prop_value: '256GB' }],
                },
              ],
            },
          },
        },
      }),
    },
  });
  const singleSkuRehydration = extractTiktokRehydrationData(
    singleSkuMissingFieldsDoc,
    { expectedItemId: '7777777778001' }
  );
  assert.notEqual(singleSkuRehydration.multiSkuMatched, true);
  assert.notEqual(singleSkuRehydration.multiSkuConflict, true);
  assert.equal(singleSkuRehydration.price, null);
  assert.equal(singleSkuRehydration.stockState, null);

  const singleSkuSignal = extractProductSignalFromDom(
    singleSkuMissingFieldsDoc,
    'https://shop.tiktok.com/view/product/7777777778001'
  );
  assert.ok(singleSkuSignal);
  assert.equal(singleSkuSignal.price, 29_990_000);
  assert.equal(singleSkuSignal.originalPrice, 33_990_000);
  assert.equal(singleSkuSignal.stockState, 'in_stock');
  assert.equal(singleSkuSignal.stockQty, 12);
  assert.equal(singleSkuSignal.skuId, 'jsonld-sku-s25-256');
  assert.equal(singleSkuSignal.externalShopId, 'shop_samsung_vn');
  assert.equal(singleSkuSignal.extractorSource, 'json_ld');

  // 1b. Single-SKU TikTok SSR lacking price/stock WITH matching live DOM variant
  // still preserves valid JSON-LD price/originalPrice/stockState/stockQty/skuId and does NOT set multiSkuMatched.
  const singleSkuDomMatchedMissingDoc = makeMockTiktokDoc({
    jsonLd: [
      JSON.stringify({
        '@type': 'Product',
        name: 'Samsung Galaxy S25 Ultra 256GB',
        sku: 'jsonld-sku-s25-256',
        offers: {
          '@type': 'Offer',
          price: 29_990_000,
          highPrice: 33_990_000,
          availability: 'https://schema.org/InStock',
          inventoryLevel: { value: 7 },
        },
      }),
    ],
    scriptsById: {
      __UNIVERSAL_DATA_FOR_REHYDRATION__: JSON.stringify({
        __DEFAULT_SCOPE__: {
          'webapp.pdp': {
            product_info: {
              product_id: '7777777778002',
              product_base: { title: 'Samsung Galaxy S25 Ultra 256GB' },
              skus: [
                {
                  sale_props: [{ prop_value: '256GB' }],
                },
              ],
            },
          },
        },
      }),
    },
    selectors: {
      '[data-e2e="pdp-sku-item"][aria-selected="true"]': [
        { textContent: '256GB' },
      ],
    },
  });
  const singleSkuDomMatchedRehydration = extractTiktokRehydrationData(
    singleSkuDomMatchedMissingDoc,
    { expectedItemId: '7777777778002', selectedVariant: '256GB' }
  );
  assert.notEqual(singleSkuDomMatchedRehydration.multiSkuMatched, true);
  assert.notEqual(singleSkuDomMatchedRehydration.multiSkuConflict, true);
  const singleSkuDomMatchedSignal = extractProductSignalFromDom(
    singleSkuDomMatchedMissingDoc,
    'https://shop.tiktok.com/view/product/7777777778002'
  );
  assert.ok(singleSkuDomMatchedSignal);
  assert.equal(singleSkuDomMatchedSignal.price, 29_990_000);
  assert.equal(singleSkuDomMatchedSignal.originalPrice, 33_990_000);
  assert.equal(singleSkuDomMatchedSignal.stockState, 'in_stock');
  assert.equal(singleSkuDomMatchedSignal.stockQty, 7);
  assert.equal(singleSkuDomMatchedSignal.skuId, 'jsonld-sku-s25-256');
  assert.equal(singleSkuDomMatchedSignal.extractorSource, 'json_ld');

  // 2. Multi-SKU (skuRecords.length > 1) matched SKU still sets multiSkuMatched: true and overrides JSON-LD.
  const multiSkuMatchedDoc = makeMockTiktokDoc({
    jsonLd: [
      JSON.stringify({
        '@type': 'Product',
        name: 'iPhone 16 Pro Max VN/A',
        sku: 'jsonld-sku-256',
        offers: {
          '@type': 'Offer',
          price: 28_990_000,
          highPrice: 32_990_000,
          availability: 'https://schema.org/InStock',
          inventoryLevel: { value: 20 },
        },
      }),
    ],
    scriptsById: {
      __UNIVERSAL_DATA_FOR_REHYDRATION__: JSON.stringify({
        __DEFAULT_SCOPE__: {
          'webapp.pdp': {
            product_info: {
              product_id: '7777777778003',
              product_base: { title: 'iPhone 16 Pro Max VN/A' },
              skus: [
                {
                  sku_id: 'sku-256',
                  is_default: true,
                  price: { real_price: '28.990.000\u20ab' },
                  stock: 20,
                  sale_props: [{ prop_value: '256GB' }],
                },
                {
                  sku_id: 'sku-512',
                  price: {
                    real_price: '34.990.000\u20ab',
                    original_price: '39.990.000\u20ab',
                  },
                  stock: 0,
                  sale_props: [{ prop_value: '512GB' }],
                },
              ],
            },
          },
        },
      }),
    },
    selectors: {
      '[data-e2e="pdp-sku-item"][aria-selected="true"]': [
        { textContent: '512GB' },
      ],
    },
  });
  const multiSkuRehydration = extractTiktokRehydrationData(multiSkuMatchedDoc, {
    expectedItemId: '7777777778003',
    selectedVariant: '512GB',
  });
  assert.equal(multiSkuRehydration.multiSkuMatched, true);
  assert.notEqual(multiSkuRehydration.multiSkuConflict, true);
  const multiSkuSignal = extractProductSignalFromDom(
    multiSkuMatchedDoc,
    'https://shop.tiktok.com/view/product/7777777778003'
  );
  assert.ok(multiSkuSignal);
  assert.equal(multiSkuSignal.price, 34_990_000);
  assert.equal(multiSkuSignal.originalPrice, 39_990_000);
  assert.equal(multiSkuSignal.stockState, 'out_of_stock');
  assert.equal(multiSkuSignal.stockQty, 0);
  assert.equal(multiSkuSignal.skuId, 'sku-512');

  // 3. Single-SKU conflicting DOM variant still sets multiSkuConflict: true and withholds JSON-LD.
  const singleSkuConflictDoc = makeMockTiktokDoc({
    jsonLd: [
      JSON.stringify({
        '@type': 'Product',
        name: 'iPhone 16 Pro Max VN/A',
        sku: 'jsonld-sku-256',
        offers: {
          '@type': 'Offer',
          price: 28_990_000,
          availability: 'https://schema.org/InStock',
        },
      }),
    ],
    scriptsById: {
      __UNIVERSAL_DATA_FOR_REHYDRATION__: JSON.stringify({
        __DEFAULT_SCOPE__: {
          'webapp.pdp': {
            product_info: {
              product_id: '7777777778004',
              product_base: { title: 'iPhone 16 Pro Max VN/A' },
              skus: [
                {
                  sku_id: 'sku-256',
                  price: { real_price: '28.990.000\u20ab' },
                  stock: 15,
                  sale_props: [{ prop_value: '256GB' }],
                },
              ],
            },
          },
        },
      }),
    },
    selectors: {
      '[data-e2e="pdp-sku-item"][aria-selected="true"]': [
        { textContent: '1TB' },
      ],
      '[data-e2e="pdp-price"]': [{ textContent: '41.990.000\u20ab' }],
    },
  });
  const singleSkuConflictRehydration = extractTiktokRehydrationData(
    singleSkuConflictDoc,
    { expectedItemId: '7777777778004', selectedVariant: '1TB' }
  );
  assert.equal(singleSkuConflictRehydration.multiSkuConflict, true);
  assert.notEqual(singleSkuConflictRehydration.multiSkuMatched, true);
  const singleSkuConflictSignal = extractProductSignalFromDom(
    singleSkuConflictDoc,
    'https://shop.tiktok.com/view/product/7777777778004'
  );
  assert.ok(singleSkuConflictSignal);
  assert.equal(singleSkuConflictSignal.price, 41_990_000);
  assert.equal(singleSkuConflictSignal.stockState, 'unknown');
  assert.equal(singleSkuConflictSignal.skuId, null);

  // 4a. Direct readBoundedJsonResponse guard: overflowing Content-Length digits reject and cancel
  let overflowCancelCalls = 0;
  const overflowRes = await readBoundedJsonResponse(
    {
      headers: {
        get: (name: string) =>
          name.toLowerCase() === 'content-length' ? '9'.repeat(400) : null,
      },
      body: {
        getReader: () => {
          throw new Error('must not read overflowing content-length stream');
        },
        cancel: () => {
          overflowCancelCalls += 1;
        },
      },
    } as unknown as Response,
    64 * 1024
  );
  assert.equal(overflowRes, null);
  assert.equal(overflowCancelCalls, 1);

  // 4b. ObservationClient register() and code() reject oversized Content-Length and streams and cancel bodies
  const obsPayload = {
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
    extractor: { source: 'dom', extension_version: '2.1.0' },
  } as ExtensionObservationV1;

  // Oversized Content-Length on register()
  const regClStore = new Map<string, unknown>();
  let regClCancelCalls = 0;
  let regClReaderCalls = 0;
  const regClClient = new ObservationClient({
    storage: {
      get: async (k) => (regClStore.has(k) ? { [k]: regClStore.get(k) } : {}),
      set: async (items) => {
        for (const [k, v] of Object.entries(items)) regClStore.set(k, v);
      },
      remove: async (k) => {
        regClStore.delete(k);
      },
    },
    fetch: async () =>
      ({
        ok: true,
        status: 200,
        headers: {
          get: (name: string) =>
            name.toLowerCase() === 'content-length' ? '131072' : null,
        },
        body: {
          getReader: () => {
            regClReaderCalls += 1;
            throw new Error('must not read oversized register Content-Length');
          },
          cancel: () => {
            regClCancelCalls += 1;
          },
        },
      }) as unknown as Response,
    now: () => 1_700_000_000_000,
    extensionVersion: '2.1.0',
    optedIn: async () => true,
    submitterPath: '/api/v1/rate/extension/submitter',
    observationPath: '/api/v1/rate/extension/observations',
  });
  await regClClient.send('https://rate.vn', obsPayload);
  assert.equal(regClStore.has(SUBMITTER_KEY), false);
  assert.equal(regClReaderCalls, 0);
  assert.ok(regClCancelCalls >= 1);

  // Oversized streaming ReadableStream on register()
  const regStreamStore = new Map<string, unknown>();
  let regStreamCancelled = false;
  let regStreamPulls = 0;
  const chunk40k = new Uint8Array(40 * 1024).fill(65);
  const regStreamClient = new ObservationClient({
    storage: {
      get: async (k) =>
        regStreamStore.has(k) ? { [k]: regStreamStore.get(k) } : {},
      set: async (items) => {
        for (const [k, v] of Object.entries(items)) regStreamStore.set(k, v);
      },
      remove: async (k) => {
        regStreamStore.delete(k);
      },
    },
    fetch: async () =>
      new Response(
        new ReadableStream<Uint8Array>({
          pull(controller) {
            regStreamPulls += 1;
            if (regStreamPulls <= 5) {
              controller.enqueue(chunk40k);
            } else {
              controller.close();
            }
          },
          cancel() {
            regStreamCancelled = true;
          },
        }),
        { status: 200 }
      ),
    now: () => 1_700_000_000_000,
    extensionVersion: '2.1.0',
    optedIn: async () => true,
    submitterPath: '/api/v1/rate/extension/submitter',
    observationPath: '/api/v1/rate/extension/observations',
  });
  await regStreamClient.send('https://rate.vn', obsPayload);
  assert.equal(regStreamStore.has(SUBMITTER_KEY), false);
  assert.equal(regStreamCancelled, true);
  assert.ok(regStreamPulls < 5);

  // Oversized Content-Length and oversized streaming 404 observation response in code(res)
  const existingSubmitter = {
    id: '11111111-1111-4111-8111-111111111111',
    apiBaseUrl: 'https://rate.vn',
  };
  const obsClStore = new Map<string, unknown>([
    [SUBMITTER_KEY, existingSubmitter],
  ]);
  let obsClCancelCalls = 0;
  let obsClReaderCalls = 0;
  const obsClClient = new ObservationClient({
    storage: {
      get: async (k) => (obsClStore.has(k) ? { [k]: obsClStore.get(k) } : {}),
      set: async (items) => {
        for (const [k, v] of Object.entries(items)) obsClStore.set(k, v);
      },
      remove: async (k) => {
        obsClStore.delete(k);
      },
    },
    fetch: async () =>
      ({
        ok: false,
        status: 404,
        headers: {
          get: (name: string) =>
            name.toLowerCase() === 'content-length' ? '131072' : null,
        },
        body: {
          getReader: () => {
            obsClReaderCalls += 1;
            throw new Error(
              'must not read oversized observation Content-Length'
            );
          },
          cancel: () => {
            obsClCancelCalls += 1;
          },
        },
      }) as unknown as Response,
    now: () => 1_700_000_000_000,
    extensionVersion: '2.1.0',
    optedIn: async () => true,
    submitterPath: '/api/v1/rate/extension/submitter',
    observationPath: '/api/v1/rate/extension/observations',
  });
  await obsClClient.send('https://rate.vn', obsPayload);
  assert.equal(
    obsClStore.has(SUBMITTER_KEY),
    true,
    'Oversized 404 response must not be parsed as UNKNOWN_SUBMITTER'
  );
  assert.equal(obsClReaderCalls, 0);
  assert.ok(obsClCancelCalls >= 1);

  const obsStreamStore = new Map<string, unknown>([
    [SUBMITTER_KEY, existingSubmitter],
  ]);
  let obsStreamCancelled = false;
  let obsStreamPulls = 0;
  const obsStreamClient = new ObservationClient({
    storage: {
      get: async (k) =>
        obsStreamStore.has(k) ? { [k]: obsStreamStore.get(k) } : {},
      set: async (items) => {
        for (const [k, v] of Object.entries(items)) obsStreamStore.set(k, v);
      },
      remove: async (k) => {
        obsStreamStore.delete(k);
      },
    },
    fetch: async () =>
      new Response(
        new ReadableStream<Uint8Array>({
          pull(controller) {
            obsStreamPulls += 1;
            if (obsStreamPulls <= 5) {
              controller.enqueue(chunk40k);
            } else {
              controller.close();
            }
          },
          cancel() {
            obsStreamCancelled = true;
          },
        }),
        { status: 404 }
      ),
    now: () => 1_700_000_000_000,
    extensionVersion: '2.1.0',
    optedIn: async () => true,
    submitterPath: '/api/v1/rate/extension/submitter',
    observationPath: '/api/v1/rate/extension/observations',
  });
  await obsStreamClient.send('https://rate.vn', obsPayload);
  assert.equal(obsStreamStore.has(SUBMITTER_KEY), true);
  assert.equal(obsStreamCancelled, true);
  assert.ok(obsStreamPulls < 5);

  // 4c. Service-worker requestLookup rejects oversized Content-Length and oversized stream (> 256 KiB)
  const g = globalThis as Record<string, unknown>;
  const prevChrome = g.chrome;
  const prevFetch = g.fetch;
  try {
    const onMessageListeners: Array<
      (
        msg: unknown,
        sender: unknown,
        sendResponse: (res: unknown) => void
      ) => boolean
    > = [];
    let nextLookupFetch: () => Promise<unknown> = async () =>
      new Response(JSON.stringify({ ok: true, data: null }), { status: 200 });

    g.fetch = async () => nextLookupFetch();
    g.chrome = {
      i18n: { getMessage: () => '' },
      runtime: {
        id: 'rate-ext-4965',
        getManifest: () => ({ version: '2.1.0' }),
        getURL: (p: string) => `chrome-extension://rate-ext-4965/${p}`,
        onStartup: { addListener: () => {} },
        onInstalled: { addListener: () => {} },
        onMessage: {
          addListener: (
            fn: (
              msg: unknown,
              sender: unknown,
              sendResponse: (res: unknown) => void
            ) => boolean
          ) => {
            onMessageListeners.push(fn);
          },
        },
      },
      sidePanel: { setPanelBehavior: async () => {}, open: async () => {} },
      action: {
        setBadgeText: async () => {},
        setBadgeBackgroundColor: async () => {},
      },
      tabs: { create: async () => {}, query: async () => [] },
      storage: {
        local: {
          get: async () => ({ apiBaseUrl: 'https://rate.vn' }),
          set: async () => {},
          remove: async () => {},
        },
        session: {
          get: async () => ({}),
          set: async () => {},
          remove: async () => {},
        },
      },
    };

    await import(
      new URL('./background/service-worker.js?case=4965sw', import.meta.url)
        .href
    );
    const onMessage = onMessageListeners[0];
    assert.ok(onMessage);

    const dispatch = (
      msg: unknown,
      sender: unknown
    ): Promise<Record<string, unknown>> =>
      new Promise((resolve) => {
        const ret = onMessage(msg, sender, (res) =>
          resolve(res as Record<string, unknown>)
        );
        if (ret === false) {
          queueMicrotask(() => resolve({ __noResponse: true }));
        }
      });

    const privilegedSender = {
      id: 'rate-ext-4965',
      url: 'chrome-extension://rate-ext-4965/sidepanel/sidepanel.html',
    };

    // Oversized Content-Length (> 256 KiB) in requestLookup fails closed and cancels body
    let lookupClCancelCalls = 0;
    let lookupClReaderCalls = 0;
    nextLookupFetch = async () => ({
      ok: true,
      status: 200,
      headers: {
        get: (name: string) =>
          name.toLowerCase() === 'content-length' ? '524288' : null,
      },
      body: {
        getReader: () => {
          lookupClReaderCalls += 1;
          throw new Error('must not read oversized lookup Content-Length');
        },
        cancel: () => {
          lookupClCancelCalls += 1;
        },
      },
    });
    const oversizedClLookupRes = await dispatch(
      { type: 'RATE_SIDEPANEL_QUICK_QUERY', query: 'iPhone 16 Pro Max' },
      privilegedSender
    );
    assert.equal(oversizedClLookupRes.ok, false);
    assert.equal(oversizedClLookupRes.status, 200);
    assert.equal(lookupClReaderCalls, 0);
    assert.equal(lookupClCancelCalls, 1);

    // Oversized streaming ReadableStream (> 256 KiB) in requestLookup aborts early and cancels
    let lookupStreamCancelled = false;
    let lookupStreamPulls = 0;
    const chunk100k = new Uint8Array(100 * 1024).fill(65);
    nextLookupFetch = async () =>
      new Response(
        new ReadableStream<Uint8Array>({
          pull(controller) {
            lookupStreamPulls += 1;
            if (lookupStreamPulls <= 6) {
              controller.enqueue(chunk100k);
            } else {
              controller.close();
            }
          },
          cancel() {
            lookupStreamCancelled = true;
          },
        }),
        { status: 200 }
      );
    const oversizedStreamLookupRes = await dispatch(
      { type: 'RATE_SIDEPANEL_QUICK_QUERY', query: 'Samsung S25 Ultra' },
      privilegedSender
    );
    assert.equal(oversizedStreamLookupRes.ok, false);
    assert.equal(oversizedStreamLookupRes.status, 200);
    assert.equal(lookupStreamCancelled, true);
    assert.ok(
      lookupStreamPulls < 6,
      `Oversized lookup stream should abort early (pulls=${lookupStreamPulls})`
    );
  } finally {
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
  }
}

async function testIssue4986BoundedJsonCancelAndSignalGuards(): Promise<void> {
  const TIMEOUT_SENTINEL = Symbol('timeout');
  const racePromptly = async <T>(
    promise: Promise<T>,
    timeoutMs = 300
  ): Promise<T | typeof TIMEOUT_SENTINEL> => {
    let timer: ReturnType<typeof setTimeout> | null = null;
    try {
      return await Promise.race([
        promise,
        new Promise<typeof TIMEOUT_SENTINEL>((resolve) => {
          timer = setTimeout(() => resolve(TIMEOUT_SENTINEL), timeoutMs);
        }),
      ]);
    } finally {
      if (timer !== null) clearTimeout(timer);
    }
  };

  const unhandled: unknown[] = [];
  const onUnhandled = (reason: unknown) => {
    unhandled.push(reason);
  };
  process.on('unhandledRejection', onUnhandled);

  try {
    // 1. Re-export identity between bounded-json.ts and observation-client.ts
    assert.equal(readBoundedJsonResponse, directReadBoundedJsonResponse);
    assert.equal(releaseResponseBody, directReleaseResponseBody);

    // 2. Never-settling reader.cancel() on oversized stream resolves promptly to null
    {
      let cancelCalls = 0;
      let releaseCalls = 0;
      let bodyCancelCalls = 0;
      const oversizedRes = {
        headers: { get: () => null },
        body: {
          getReader: () => ({
            read: async () => ({
              done: false,
              value: new Uint8Array(32).fill(65),
            }),
            cancel: () => {
              cancelCalls += 1;
              return new Promise(() => {});
            },
            releaseLock: () => {
              releaseCalls += 1;
            },
          }),
          cancel: () => {
            bodyCancelCalls += 1;
            return new Promise(() => {});
          },
        },
      } as unknown as Response;

      const out = await racePromptly(
        directReadBoundedJsonResponse(oversizedRes, 16)
      );
      assert.equal(out, null);
      assert.equal(cancelCalls, 1);
      assert.equal(releaseCalls, 1);
      assert.equal(bodyCancelCalls, 0);
    }

    // 3. Never-settling reader.cancel() on invalid (non-ArrayBufferView) chunk
    {
      let cancelCalls = 0;
      let releaseCalls = 0;
      let bodyCancelCalls = 0;
      const invalidChunkRes = {
        headers: { get: () => null },
        body: {
          getReader: () => ({
            read: async () => ({
              done: false,
              value: 'invalid-string-chunk',
            }),
            cancel: () => {
              cancelCalls += 1;
              return new Promise(() => {});
            },
            releaseLock: () => {
              releaseCalls += 1;
            },
          }),
          cancel: () => {
            bodyCancelCalls += 1;
          },
        },
      } as unknown as Response;

      const out = await racePromptly(
        directReadBoundedJsonResponse(invalidChunkRes, 1024)
      );
      assert.equal(out, null);
      assert.equal(cancelCalls, 1);
      assert.equal(releaseCalls, 1);
      assert.equal(bodyCancelCalls, 0);
    }

    // 4. Never-settling reader.cancel() when reader.read() rejects
    {
      let cancelCalls = 0;
      let releaseCalls = 0;
      let bodyCancelCalls = 0;
      const throwingReadRes = {
        headers: { get: () => null },
        body: {
          getReader: () => ({
            read: async () => {
              throw new Error('stream read failure');
            },
            cancel: () => {
              cancelCalls += 1;
              return new Promise(() => {});
            },
            releaseLock: () => {
              releaseCalls += 1;
            },
          }),
          cancel: () => {
            bodyCancelCalls += 1;
          },
        },
      } as unknown as Response;

      const out = await racePromptly(
        directReadBoundedJsonResponse(throwingReadRes, 1024)
      );
      assert.equal(out, null);
      assert.equal(cancelCalls, 1);
      assert.equal(releaseCalls, 1);
      assert.equal(bodyCancelCalls, 0);
    }

    // 5. Rejecting and synchronously throwing reader.cancel() emit zero unhandled rejections
    {
      let rejectCancelCalls = 0;
      let rejectReleaseCalls = 0;
      const rejectingCancelRes = {
        headers: { get: () => null },
        body: {
          getReader: () => ({
            read: async () => ({
              done: false,
              value: new Uint8Array(32).fill(66),
            }),
            cancel: () => {
              rejectCancelCalls += 1;
              return Promise.reject(new Error('cancel rejected'));
            },
            releaseLock: () => {
              rejectReleaseCalls += 1;
            },
          }),
          cancel: () => Promise.reject(new Error('body cancel rejected')),
        },
      } as unknown as Response;

      const out = await racePromptly(
        directReadBoundedJsonResponse(rejectingCancelRes, 16)
      );
      assert.equal(out, null);
      assert.equal(rejectCancelCalls, 1);
      assert.equal(rejectReleaseCalls, 1);

      let syncThrowCancelCalls = 0;
      let syncThrowReleaseCalls = 0;
      const syncThrowCancelRes = {
        headers: { get: () => null },
        body: {
          getReader: () => ({
            read: async () => ({
              done: false,
              value: new Uint8Array(32).fill(67),
            }),
            cancel: () => {
              syncThrowCancelCalls += 1;
              throw new Error('sync cancel throw');
            },
            releaseLock: () => {
              syncThrowReleaseCalls += 1;
            },
          }),
          cancel: () => {
            throw new Error('sync body cancel throw');
          },
        },
      } as unknown as Response;

      const out2 = await racePromptly(
        directReadBoundedJsonResponse(syncThrowCancelRes, 16)
      );
      assert.equal(out2, null);
      assert.equal(syncThrowCancelCalls, 1);
      assert.equal(syncThrowReleaseCalls, 1);
    }

    // 6. signal abort during stalled reader.read() returns null promptly with zero unhandled rejections
    {
      const ac = new AbortController();
      let cancelCalls = 0;
      let releaseCalls = 0;
      let bodyCancelCalls = 0;
      let rejectPendingRead: ((err: Error) => void) | null = null;
      const stalledMockRes = {
        headers: { get: () => null },
        body: {
          getReader: () => ({
            read: () =>
              new Promise<ReadableStreamReadResult<Uint8Array>>(
                (_resolve, reject) => {
                  rejectPendingRead = reject;
                }
              ),
            cancel: () => {
              cancelCalls += 1;
              return new Promise(() => {});
            },
            releaseLock: () => {
              releaseCalls += 1;
              // Simulate WHATWG releaseLock rejecting pending read requests
              rejectPendingRead?.(
                new TypeError('Reader lock released during pending read')
              );
            },
          }),
          cancel: () => {
            bodyCancelCalls += 1;
          },
        },
      } as unknown as Response;

      setTimeout(() => ac.abort(), 10);
      const out = await racePromptly(
        directReadBoundedJsonResponse(stalledMockRes, 1024, {
          signal: ac.signal,
        }),
        500
      );
      assert.equal(out, null);
      assert.equal(cancelCalls, 1);
      assert.equal(releaseCalls, 1);
      assert.equal(bodyCancelCalls, 0);
    }

    // 7. signal abort during stalled real ReadableStream cancels underlying source promptly
    {
      const ac = new AbortController();
      let streamCancelled = false;
      const stalledRealRes = new Response(
        new ReadableStream<Uint8Array>({
          pull() {
            return new Promise(() => {});
          },
          cancel() {
            streamCancelled = true;
          },
        }),
        { status: 200 }
      );
      setTimeout(() => ac.abort(), 10);
      const out = await racePromptly(
        directReadBoundedJsonResponse(stalledRealRes, 1024, {
          signal: ac.signal,
        }),
        500
      );
      assert.equal(out, null);
      assert.equal(streamCancelled, true);
    }

    // 8. signal abort during stalled fallback res.text() and res.json()
    {
      const acText = new AbortController();
      let textBodyCancels = 0;
      let rejectText: ((err: Error) => void) | null = null;
      const stalledTextRes = {
        headers: { get: () => null },
        body: {
          cancel: () => {
            textBodyCancels += 1;
            rejectText?.(new Error('text aborted'));
          },
        },
        text: () =>
          new Promise<string>((_resolve, reject) => {
            rejectText = reject;
          }),
      } as unknown as Response;
      setTimeout(() => acText.abort(), 10);
      const textOut = await racePromptly(
        directReadBoundedJsonResponse(stalledTextRes, 1024, {
          signal: acText.signal,
        }),
        500
      );
      assert.equal(textOut, null);
      assert.equal(textBodyCancels, 1);

      const acJson = new AbortController();
      let jsonBodyCancels = 0;
      let rejectJson: ((err: Error) => void) | null = null;
      const stalledJsonRes = {
        headers: { get: () => null },
        body: {
          cancel: () => {
            jsonBodyCancels += 1;
            rejectJson?.(new Error('json aborted'));
          },
        },
        json: () =>
          new Promise<unknown>((_resolve, reject) => {
            rejectJson = reject;
          }),
      } as unknown as Response;
      setTimeout(() => acJson.abort(), 10);
      const jsonOut = await racePromptly(
        directReadBoundedJsonResponse(stalledJsonRes, 1024, {
          signal: acJson.signal,
        }),
        500
      );
      assert.equal(jsonOut, null);
      assert.equal(jsonBodyCancels, 1);
    }

    // 9. Already-aborted signal fails fast before getReader(); normal completion cleans up listener
    {
      const preAborted = new AbortController();
      preAborted.abort();
      let preAbortedReaderCalls = 0;
      let preAbortedCancelCalls = 0;
      const preAbortedRes = {
        headers: { get: () => null },
        body: {
          getReader: () => {
            preAbortedReaderCalls += 1;
            throw new Error('must not acquire reader when already aborted');
          },
          cancel: () => {
            preAbortedCancelCalls += 1;
          },
        },
      } as unknown as Response;
      const preOut = await directReadBoundedJsonResponse(preAbortedRes, 1024, {
        signal: preAborted.signal,
      });
      assert.equal(preOut, null);
      assert.equal(preAbortedReaderCalls, 0);
      assert.equal(preAbortedCancelCalls, 1);

      let addedListeners = 0;
      let removedListeners = 0;
      const spySignal = {
        aborted: false,
        addEventListener: () => {
          addedListeners += 1;
        },
        removeEventListener: () => {
          removedListeners += 1;
        },
      } as unknown as AbortSignal;
      const okRes = new Response(JSON.stringify({ ok: true }), { status: 200 });
      const okOut = await directReadBoundedJsonResponse(okRes, 1024, {
        signal: spySignal,
      });
      assert.deepEqual(okOut, { ok: true });
      assert.equal(addedListeners, 1);
      assert.equal(removedListeners, 1);
    }

    // 10. Non-safe-integer Content-Length rejected before reading stream
    {
      let unsafeClCancels = 0;
      const unsafeClRes = {
        headers: {
          get: (name: string) =>
            name.toLowerCase() === 'content-length' ? '9007199254740993' : null,
        },
        body: {
          getReader: () => {
            throw new Error('must not read unsafe Content-Length');
          },
          cancel: () => {
            unsafeClCancels += 1;
          },
        },
      } as unknown as Response;
      const unsafeOut = await directReadBoundedJsonResponse(
        unsafeClRes,
        64 * 1024
      );
      assert.equal(unsafeOut, null);
      assert.equal(unsafeClCancels, 1);
    }

    // 11. Static guards: shared helper usage and zero await reader.cancel() calls
    const boundedSrc = fs.readFileSync(
      path.resolve(__dirname, 'bounded-json.ts'),
      'utf8'
    );
    const obsSrc = fs.readFileSync(
      path.resolve(__dirname, 'background/observation-client.ts'),
      'utf8'
    );
    const sidepanelSrc = fs.readFileSync(
      path.resolve(__dirname, 'sidepanel/sidepanel.ts'),
      'utf8'
    );

    for (const [label, src] of [
      ['bounded-json.ts', boundedSrc],
      ['observation-client.ts', obsSrc],
      ['sidepanel.ts', sidepanelSrc],
    ] as const) {
      assert.equal(
        /\bawait\s+reader\.cancel\s*\(/.test(src),
        false,
        `${label} must not contain blocking await reader.cancel() calls`
      );
    }

    assert.ok(
      sidepanelSrc.includes("from '../bounded-json.js'"),
      'sidepanel.ts must import bounded JSON helpers from ../bounded-json.js'
    );
    assert.ok(
      sidepanelSrc.includes('readBoundedJsonResponse('),
      'sidepanel.ts must delegate JSON response reading to readBoundedJsonResponse'
    );
    assert.equal(
      /\bfunction\s+releaseResponseBody\s*\(/.test(sidepanelSrc),
      false,
      'sidepanel.ts must not duplicate releaseResponseBody'
    );
    assert.equal(
      /\bgetReader\s*\(/.test(sidepanelSrc),
      false,
      'sidepanel.ts must not duplicate stream reader loop'
    );
    assert.ok(
      obsSrc.includes("from '../bounded-json.js'"),
      'observation-client.ts must import and re-export bounded JSON helpers from ../bounded-json.js'
    );

    // Allow any deferred microtasks/timers to surface unhandled rejections
    await new Promise((resolve) => setTimeout(resolve, 25));
    assert.deepEqual(
      unhandled,
      [],
      `Expected zero unhandled rejections, got: ${unhandled.map(String).join('; ')}`
    );
  } finally {
    process.off('unhandledRejection', onUnhandled);
  }
}

async function main(): Promise<void> {
  await testCheckoutDetectorGuards();
  testEcommerceDetectorGuards();
  await testObservationClientGuards();
  testVerdictDisplayGuards();
  await testRateLimitGuards();
  testI18nGuards();
  testPanelViewGuards();
  testTrustPillViewGuards();
  await testServiceWorkerGuards();
  await testContentScriptGuards();
  await testSidepanelGuards();
  await testIssue4926HostAndFetchResilienceGuards();
  await testIssue4965TiktokSingleSkuAndBoundedJsonGuards();
  await testIssue4986BoundedJsonCancelAndSignalGuards();
  await runServiceWorkerAbortWave121Tests();
  await runExtensionBoundedTimeoutWave124Tests();
  await runExtensionSubmitTimeoutWave125Tests();
  await runContentScriptRecoveryWave126Tests();
  await runExtensionSubmitEnvelopeWave127Tests();
  await runExtensionCrossSiteFallbackWave129Tests();
  await runSidepanelLocaleErrorWave137Tests();
  process.stdout.write(
    'All extension-runtime-guards tests passed (21 modules).\n'
  );
}

main().catch((err) => {
  process.stderr.write(
    `extension-runtime-guards.test.ts failed: ${err instanceof Error ? (err.stack ?? err.message) : String(err)}\n`
  );
  process.exit(1);
});
