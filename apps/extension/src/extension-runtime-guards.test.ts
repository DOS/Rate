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

async function main(): Promise<void> {
  await testCheckoutDetectorGuards();
  testEcommerceDetectorGuards();
  await testObservationClientGuards();
  testVerdictDisplayGuards();
  process.stdout.write(
    'All extension-runtime-guards tests passed (4 modules).\n'
  );
}

main().catch((err) => {
  process.stderr.write(
    `extension-runtime-guards.test.ts failed: ${err instanceof Error ? (err.stack ?? err.message) : String(err)}\n`
  );
  process.exit(1);
});
