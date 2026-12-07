import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { createHoleWatch } from '@/lib/__tests__/sparse-guard';
import type { MasterProduct, MerchantOffer } from '@/lib/rate-api';
import {
  buildCandidateExternalItemIds,
  canonicalizeProductUrl,
  detectAccessoryOrJunk,
  detectPlatformFromInput,
  doesOfferUrlMatchCandidateIds,
  evaluateExtensionPriceVerdict,
  evaluateInspectListingVerdict,
  extractKeywordFromProductUrl,
  extractStorageAndAmbiguity,
  getExtensionPlatformCapability,
  ingestExtensionCrowdSignal,
  lookupExtensionProduct,
  resolveExtensionEntityType,
  type CrowdIngestRpcClient,
  type ExtensionLookupParams,
  type ExtensionLookupReaders,
} from '../extension';
import {
  deduplicateComboSlugs,
  executeComboCartOptimization,
  isSafeComboSlugToken,
  parseComboCartQuery,
  type ComboCartDataReaders,
} from '../combo-cart';

const LONE_SURROGATE_RE =
  /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

function makeRevokedProxy<T extends object>(target: T): T {
  const { proxy, revoke } = Proxy.revocable(target, {});
  revoke();
  return proxy;
}

function makeMaster(overrides: Partial<MasterProduct> = {}): MasterProduct {
  return {
    id: '22222222-2222-4222-8222-222222220128',
    slug: 'iphone-16-pro-128gb',
    name: 'iPhone 16 Pro 128GB',
    brand: 'Apple',
    model: 'iPhone 16 Pro',
    model_key: 'apple-iphone-16-pro',
    category_id: null,
    category_slug: 'smartphones',
    entity_type: 'product',
    status: 'published',
    min_price: 25_000_000,
    max_price: 29_000_000,
    merchant_count: 3,
    rating_score: 4.5,
    user_rating_weighted: 4.5,
    average_rating: 4.5,
    total_reviews: 20,
    expert_rating: null,
    screen_size_inch: 6.3,
    ram_gb: 8,
    storage_gb: 128,
    has_5g: true,
    images: ['https://cdn.example.com/iphone-16-pro.jpg'],
    metadata: {},
    specifications: {},
    key_specs: {},
    ...overrides,
  } as unknown as MasterProduct;
}

function makeOffer(
  id: string,
  platform: string,
  priceCurrent: number,
  overrides: Record<string, unknown> = {}
): MerchantOffer {
  return {
    id,
    platform,
    title: `iPhone 16 Pro 128GB (${id})`,
    url: `https://${platform}.vn/item-${id}`,
    price_current: priceCurrent,
    price_original: null,
    availability: 'in_stock',
    observed_at: new Date().toISOString(),
    merchant: {
      id: `merchant-${id}`,
      name: `Official ${platform}`,
      platform,
      is_official: true,
      risk_score: 10,
      dosafe_risk_score: 5,
      review_risk_score: 8,
    },
    ...overrides,
  } as unknown as MerchantOffer;
}

test('extension.ts and combo-cart.ts preserve server-only boundary and avoid Math.min/Math.max spread calls', () => {
  for (const rel of ['../extension.ts', '../combo-cart.ts']) {
    const src = readFileSync(new URL(rel, import.meta.url), 'utf8');
    assert.equal(src.startsWith("import 'server-only';"), true);
    assert.equal(/Math\.min\(\s*\.\.\./.test(src), false);
    assert.equal(/Math\.max\(\s*\.\.\./.test(src), false);
  }
});

test('extension helpers survive revoked Proxies, non-plain objects, throwing getters, lone surrogates, and unsafe URLs', () => {
  const revokedObj = makeRevokedProxy<Record<string, unknown>>({});
  const revokedArr = makeRevokedProxy<string[]>([]);

  assert.equal(getExtensionPlatformCapability(revokedObj), null);
  assert.equal(getExtensionPlatformCapability('shopee\uD800'), null);
  assert.equal(getExtensionPlatformCapability('__proto__'), null);
  assert.equal(getExtensionPlatformCapability('x'.repeat(256)), null);

  // Safe URL validation
  assert.equal(canonicalizeProductUrl('javascript:alert(1)'), null);
  assert.equal(canonicalizeProductUrl('data:text/html,hi'), null);
  assert.equal(canonicalizeProductUrl('http://127.0.0.1/item'), null);
  assert.equal(canonicalizeProductUrl('http://localhost/item'), null);
  assert.equal(
    canonicalizeProductUrl('https://user:pass@shopee.vn/item'),
    null
  );
  assert.equal(canonicalizeProductUrl('https://shopee.vn/item-\uD800'), null);
  assert.equal(
    canonicalizeProductUrl(`https://shopee.vn/${'a'.repeat(2100)}`),
    null
  );
  assert.equal(
    canonicalizeProductUrl('https://shopee.vn/iphone-i.123.456?utm_source=x'),
    'https://shopee.vn/iphone-i.123.456'
  );

  assert.equal(extractKeywordFromProductUrl('https://shopee.vn/\uD800'), '');
  assert.equal(
    extractKeywordFromProductUrl(`https://shopee.vn/${'a'.repeat(2100)}`),
    ''
  );
  assert.equal(detectPlatformFromInput('shopee\uD800', null), null);
  assert.equal(
    detectPlatformFromInput(null, 'https://shopee.vn/item-\uD800'),
    null
  );

  // Revoked Proxy and throwing getters on gatekeeper, storage, candidate IDs, URL match, entity type
  assert.equal(
    detectAccessoryOrJunk(
      revokedObj as unknown as Parameters<typeof detectAccessoryOrJunk>[0]
    ).isAccessory,
    false
  );
  assert.equal(
    detectAccessoryOrJunk(
      new Date() as unknown as Parameters<typeof detectAccessoryOrJunk>[0]
    ).isAccessory,
    false
  );

  const throwingObj: Record<string, unknown> = {};
  Object.defineProperty(throwingObj, 'title', {
    enumerable: true,
    get() {
      throw new Error('throwing title');
    },
  });
  Object.defineProperty(throwingObj, 'selectedVariant', {
    enumerable: true,
    get() {
      throw new Error('throwing variant');
    },
  });
  Object.defineProperty(throwingObj, 'externalId', {
    enumerable: true,
    get() {
      throw new Error('throwing externalId');
    },
  });

  const storageFromThrow = extractStorageAndAmbiguity(
    throwingObj as unknown as Parameters<typeof extractStorageAndAmbiguity>[0]
  );
  assert.equal(storageFromThrow.storageGb, null);

  const storageFromSurrogate = extractStorageAndAmbiguity({
    title: `iPhone 16 Pro \uD800 256GB ${'a'.repeat(450)}\uD83D\uDE00`,
    selectedVariant: '256GB \uDC00',
  });
  assert.equal(storageFromSurrogate.storageGb, 256);
  assert.equal(
    LONE_SURROGATE_RE.test(storageFromSurrogate.cleanModelSearchQuery),
    false
  );

  assert.deepEqual(
    buildCandidateExternalItemIds(
      revokedObj as unknown as Parameters<
        typeof buildCandidateExternalItemIds
      >[0]
    ),
    []
  );
  assert.deepEqual(
    buildCandidateExternalItemIds(
      throwingObj as unknown as Parameters<
        typeof buildCandidateExternalItemIds
      >[0]
    ),
    []
  );

  assert.equal(
    doesOfferUrlMatchCandidateIds('https://shopee.vn/i.1234.56789', revokedArr),
    false
  );
  assert.equal(
    doesOfferUrlMatchCandidateIds('https://shopee.vn/i.1234.56789\uD800', [
      '56789',
    ]),
    false
  );

  assert.equal(
    resolveExtensionEntityType(
      revokedObj as unknown as Parameters<typeof resolveExtensionEntityType>[0],
      'smartphones'
    ),
    'product'
  );
});

test('evaluateExtensionPriceVerdict and evaluateInspectListingVerdict handle sparse arrays without hole scanning, iterative min/max, -0, and lone surrogates', () => {
  const holeWatch = createHoleWatch();

  const sparseOffers = new Array<MerchantOffer>(10_000_000);
  sparseOffers[0] = makeOffer('s1', 'shopee', 24_000_000);
  sparseOffers[5_000_000] = makeOffer('s2', 'tiki', 26_000_000);
  sparseOffers[9_999_999] = makeOffer('s3', 'lazada', 28_000_000);

  const trackedOffers = holeWatch.track(sparseOffers);
  const verdict = evaluateExtensionPriceVerdict({
    isAccessory: false,
    accessoryReason: null,
    isAmbiguousVariant: false,
    observedPrice: 26_000_000,
    observedOriginalPrice: null,
    offers: trackedOffers,
    priceHistory: null,
    currency: 'VND',
    categorySlug: 'smartphones',
  });
  assert.equal(verdict.marketMinPrice, 24_000_000);
  assert.equal(verdict.marketMedianPrice, 26_000_000);
  assert.equal(verdict.marketMaxPrice, 28_000_000);
  assert.equal(Object.is(verdict.vsMarketMedianPct, 0), true);
  assert.equal(Object.is(verdict.claimedDiscountPct, 0), true);

  // Sparse candidate array in doesOfferUrlMatchCandidateIds
  const sparseCandidates = new Array<string>(10_000_000);
  sparseCandidates[9_999_999] = '987654321';
  assert.equal(
    doesOfferUrlMatchCandidateIds(
      'https://shopee.vn/iphone-i.111.987654321',
      holeWatch.track(sparseCandidates)
    ),
    true
  );

  holeWatch.assertNoHoleScan();

  // Lone surrogate sanitization in accessoryReason & messageParams
  const accessoryVerdict = evaluateExtensionPriceVerdict({
    isAccessory: true,
    accessoryReason: 'Case\uD800 cover\uDC00',
    accessoryMessage: {
      messageKey: 'accessory_keyword',
      messageParams: {
        keyword: 'case\uD800',
        observedPrice: -0,
      },
    },
    isAmbiguousVariant: false,
    observedPrice: -0,
    observedOriginalPrice: Number.POSITIVE_INFINITY,
    offers: [],
    priceHistory: null,
  });
  assert.equal(LONE_SURROGATE_RE.test(accessoryVerdict.explanation), false);
  assert.equal(
    LONE_SURROGATE_RE.test(
      String(accessoryVerdict.messageParams?.keyword ?? '')
    ),
    false
  );
  assert.equal(
    Object.is(accessoryVerdict.messageParams?.observedPrice, 0),
    true
  );
  assert.equal(Object.is(accessoryVerdict.observedPrice, 0), true);
  assert.equal(accessoryVerdict.observedOriginalPrice, null);

  // Large offer list without call stack overflow (iterative min/max)
  const manyOffers: MerchantOffer[] = [];
  for (let i = 0; i < 5_000; i += 1) {
    manyOffers.push(
      makeOffer(
        `bulk-${i}`,
        i % 2 === 0 ? 'shopee' : 'tiki',
        20_000_000 + i * 500
      )
    );
  }
  const bulkVerdict = evaluateExtensionPriceVerdict({
    isAccessory: false,
    accessoryReason: null,
    isAmbiguousVariant: false,
    observedPrice: 21_000_000,
    observedOriginalPrice: null,
    offers: manyOffers,
    priceHistory: null,
    currency: 'VND',
    categorySlug: 'smartphones',
  });
  assert.equal(bulkVerdict.marketMinPrice, 20_000_000);
  assert.equal(bulkVerdict.marketMaxPrice, 20_000_000 + 4_999 * 500);

  // evaluateInspectListingVerdict with revoked Proxy and throwing getters
  const revokedInspection = makeRevokedProxy<Record<string, unknown>>({});
  const inspectResult = evaluateInspectListingVerdict({
    inspection: revokedInspection as unknown as Parameters<
      typeof evaluateInspectListingVerdict
    >[0]['inspection'],
    masterProduct: revokedInspection as unknown as MasterProduct,
    url: 'javascript:alert(1)',
    fallbackTitle: 'Phone\uD800',
    queryPrice: Number.NaN,
    observedPrice: Number.POSITIVE_INFINITY,
    observedOriginalPrice: -0,
  });
  assert.equal(inspectResult.entityType, 'product');
  assert.equal(inspectResult.priceVerdict.verdict, 'insufficient_data');
});

test('lookupExtensionProduct and ingestExtensionCrowdSignal resist revoked Proxies, sparse arrays, lone surrogates, and Object.prototype pollution', async () => {
  const holeWatch = createHoleWatch();
  const revokedObj = makeRevokedProxy<Record<string, unknown>>({});
  const revokedArr = makeRevokedProxy<unknown[]>([]);

  // Lookup with revoked params and readers returns safe not_found
  const fromRevoked = await lookupExtensionProduct(
    revokedObj as unknown as ExtensionLookupParams,
    revokedObj as unknown as ExtensionLookupReaders
  );
  assert.equal(fromRevoked.matchStatus, 'not_found');

  // Lookup with sparse arrays, unsafe URLs, lone surrogates, and revoked client
  const sparseProducts = new Array<MasterProduct>(10_000_000);
  sparseProducts[9_999_999] = makeMaster({
    name: 'iPhone 16 Pro\uD800 128GB',
    images: [
      'javascript:alert(1)',
      'https://cdn.example.com/ok.jpg',
      'https://cdn.example.com/bad\uD800.jpg',
    ],
  });
  const sparseOffers = new Array<MerchantOffer>(10_000_000);
  sparseOffers[0] = makeOffer('o1', 'shopee', 25_000_000, {
    url: 'javascript:alert(1)',
  });
  sparseOffers[9_999_999] = makeOffer('o2', 'tiki', 27_000_000, {
    url: 'https://tiki.vn/iphone-16-pro-p123456.html',
  });
  const sparseReviews = new Array<unknown>(10_000_000);
  sparseReviews[9_999_999] = { id: 'r1', content: 'Good\uD800' };
  const sparseMerchants = new Array<unknown>(10_000_000);
  sparseMerchants[9_999_999] = {
    id: 'merchant-o1',
    name: 'Mall\uD800',
    is_official: true,
    review_risk_score: -0,
  };

  const lookupRes = await lookupExtensionProduct(
    {
      platform: 'shopee',
      url: 'https://shopee.vn/iphone-16-pro-i.111.222',
      title: 'iPhone 16 Pro 128GB\uD800',
      price: 25_000_000,
    },
    {
      getMasterProducts: async () => holeWatch.track(sparseProducts),
      getMasterProductBySlug: async () => null,
      getRateClient: () =>
        revokedObj as unknown as ReturnType<
          NonNullable<ExtensionLookupReaders['getRateClient']>
        >,
      getCategorySlugMap: async () => new Map<string, string>(),
      resolveListingItemContext: async () => null,
      resolveVariantItemContext: async () => null,
      getMasterProductOffers: async () => holeWatch.track(sparseOffers),
      getMasterProductPriceHistory: async () =>
        null as unknown as Awaited<
          ReturnType<
            NonNullable<ExtensionLookupReaders['getMasterProductPriceHistory']>
          >
        >,
      getMasterProductReviews: async () =>
        holeWatch.track(sparseReviews) as unknown as Awaited<
          ReturnType<
            NonNullable<ExtensionLookupReaders['getMasterProductReviews']>
          >
        >,
      getMasterProductReviewSummary: async () =>
        null as unknown as Awaited<
          ReturnType<
            NonNullable<ExtensionLookupReaders['getMasterProductReviewSummary']>
          >
        >,
      getMerchantsList: async () =>
        holeWatch.track(sparseMerchants) as unknown as Awaited<
          ReturnType<NonNullable<ExtensionLookupReaders['getMerchantsList']>>
        >,
      getItemSlugsFor: async () => ({}),
    }
  );
  assert.equal(lookupRes.matchStatus, 'canonical_model');
  assert.equal(
    LONE_SURROGATE_RE.test(lookupRes.masterProduct?.name ?? ''),
    false
  );
  assert.deepEqual(lookupRes.masterProduct?.images, [
    'https://cdn.example.com/ok.jpg',
  ]);
  assert.equal(lookupRes.allOffers[0]?.url, '');
  assert.equal(
    lookupRes.allOffers[1]?.url,
    'https://tiki.vn/iphone-16-pro-p123456.html'
  );
  assert.equal(
    Object.is(lookupRes.merchantProfile?.review_risk_score, 0),
    true
  );

  // ingestExtensionCrowdSignal with sparse RPC data and lone surrogates
  const sparseRpcData = new Array<unknown>(10_000_000);
  sparseRpcData[9_999_999] = { state: 'enqueued\uD800', job_id: 'job-1\uDC00' };
  const fakeRpc: CrowdIngestRpcClient = {
    rpc: async () => ({
      data: holeWatch.track(sparseRpcData),
      error: null,
    }),
  };
  const ingestRes = await ingestExtensionCrowdSignal(
    {
      platform: 'shopee',
      externalItemId: '987654321',
      url: 'https://shopee.vn/iphone-16-pro-i.111.987654321',
      title: 'iPhone 16 Pro 128GB\uD800',
      price: 25_000_000,
      ratingStar: 4.5,
      ratingCount: -0,
      userConsentOptIn: true,
    },
    fakeRpc
  );
  assert.equal(ingestRes.accepted, true);
  assert.equal(ingestRes.jobState, 'enqueued');
  assert.equal(ingestRes.jobId, 'job-1');

  // Revoked Proxy input to ingestExtensionCrowdSignal
  const revokedIngest = await ingestExtensionCrowdSignal(
    revokedObj as unknown as Parameters<typeof ingestExtensionCrowdSignal>[0]
  );
  assert.equal(revokedIngest.accepted, false);
  assert.equal(revokedIngest.jobState, 'skipped_no_consent');

  // Revoked Proxy array as offers in evaluateExtensionPriceVerdict
  const revokedOffersVerdict = evaluateExtensionPriceVerdict({
    isAccessory: false,
    accessoryReason: null,
    isAmbiguousVariant: false,
    observedPrice: 25_000_000,
    observedOriginalPrice: null,
    offers: revokedArr as unknown as MerchantOffer[],
    priceHistory: null,
  });
  assert.equal(revokedOffersVerdict.verdict, 'insufficient_data');

  holeWatch.assertNoHoleScan();
});

test('combo-cart guards resist revoked Proxies, sparse arrays without hole scanning, lone surrogates, -0, and unsafe URLs', async () => {
  const holeWatch = createHoleWatch();
  const revokedObj = makeRevokedProxy<Record<string, unknown>>({});
  const revokedArr = makeRevokedProxy<string[]>([]);
  const revokedMap = makeRevokedProxy(new Map<string, MerchantOffer[]>());

  assert.equal(isSafeComboSlugToken('iphone-16-pro'), true);
  assert.equal(isSafeComboSlugToken('iphone-16\uD800'), false);
  assert.equal(isSafeComboSlugToken('__proto__'), false);

  // Sparse array in deduplicateComboSlugs without hole scanning
  const sparseSlugs = new Array<string>(10_000_000);
  sparseSlugs[0] = 'iphone-16-pro';
  sparseSlugs[5_000_000] = 'galaxy-s25\uD800';
  sparseSlugs[9_999_999] = 'pixel-9-pro';
  assert.deepEqual(deduplicateComboSlugs(holeWatch.track(sparseSlugs)), [
    'iphone-16-pro',
    'pixel-9-pro',
  ]);
  assert.deepEqual(deduplicateComboSlugs(revokedArr), []);

  // parseComboCartQuery with revoked Proxy & lone surrogates
  assert.equal(
    parseComboCartQuery(revokedObj as unknown as URLSearchParams).ok,
    false
  );
  assert.equal(
    parseComboCartQuery(
      new URLSearchParams('items=iphone-16-pro,galaxy-s25\uD800')
    ).ok,
    false
  );

  // executeComboCartOptimization rejects huge sparse items array WITHOUT scanning holes
  const sparseItemsInput = new Array<string>(10_000_000);
  sparseItemsInput[0] = 'iphone-16-pro';
  sparseItemsInput[9_999_999] = 'pixel-9-pro';
  const sparseItemsRes = await executeComboCartOptimization({
    items: holeWatch.track(sparseItemsInput),
  });
  assert.equal(sparseItemsRes.ok, false);

  // executeComboCartOptimization with revoked input & revoked Maps
  const revokedInputRes = await executeComboCartOptimization(
    revokedObj as unknown as Parameters<typeof executeComboCartOptimization>[0],
    revokedObj as unknown as ComboCartDataReaders
  );
  assert.equal(revokedInputRes.ok, false);

  const m1 = makeMaster({
    id: 'm1',
    slug: 'iphone-16-pro',
    name: 'iPhone 16 Pro\uD800',
    brand: 'Apple\uDC00',
    images: ['javascript:alert(1)', 'https://cdn.example.com/m1.jpg'],
  });
  const m2 = makeMaster({
    id: 'm2',
    slug: 'pixel-9-pro',
    name: 'Pixel 9 Pro',
    brand: 'Google',
    images: ['https://cdn.example.com/m2.jpg'],
  });

  const sparseOffersM1 = new Array<MerchantOffer>(10_000_000);
  sparseOffersM1[0] = makeOffer('c1', 'shopee', 25_000_000, {
    url: 'javascript:alert(1)',
    merchant: {
      id: 'shop-1',
      name: 'Shop\uD800 One',
      platform: 'shopee',
      is_official: true,
      risk_score: -0,
      dosafe_risk_score: -0,
      review_risk_score: -0,
    },
  });
  sparseOffersM1[9_999_999] = makeOffer('c2', 'tiki', 26_000_000, {
    url: 'http://127.0.0.1/private',
  });

  const sparseOffersM2 = new Array<MerchantOffer>(10_000_000);
  sparseOffersM2[9_999_999] = makeOffer('c3', 'shopee', 20_000_000, {
    url: 'https://shopee.vn/pixel-9-pro-i.1.2',
    merchant: {
      id: 'shop-1',
      name: 'Shop One',
      platform: 'shopee',
      is_official: true,
      risk_score: 5,
    },
  });

  const sparseProfileListings = new Array<unknown>(10_000_000);
  sparseProfileListings[9_999_999] = {
    availability: 'in_stock',
    platform: 'shopee',
    observed_at: new Date().toISOString(),
    price_current: 25_000_000,
    price_original: null,
    discount_analysis: { verdict: 'fair_price\uD800' },
  };

  const trackedM1Offers = holeWatch.track(sparseOffersM1);
  const trackedM2Offers = holeWatch.track(sparseOffersM2);
  const trackedListings = holeWatch.track(sparseProfileListings);

  const okRes = await executeComboCartOptimization(
    {
      items: ['iphone-16-pro', 'pixel-9-pro'],
      minTrust: -0,
      shippingVnd: -0,
    },
    {
      resolveWatchlistSlug: async () => null,
      getCachedMasterProductBySlug: async (slug) =>
        slug === 'iphone-16-pro' ? m1 : slug === 'pixel-9-pro' ? m2 : null,
      getMasterProductOffersBatch: async () =>
        new Map<string, MerchantOffer[]>([
          ['m1', trackedM1Offers],
          ['m2', trackedM2Offers],
        ]),
      getCachedMerchantProfileById: async () =>
        ({ listings: trackedListings }) as unknown as Awaited<
          ReturnType<
            NonNullable<ComboCartDataReaders['getCachedMerchantProfileById']>
          >
        >,
      getCachedCategorySlugById: async () =>
        revokedMap as unknown as ReadonlyMap<string, string>,
      getCategorySlugByIdUncached: async () => 'smartphones',
    }
  );

  assert.equal(okRes.ok, true);
  if (okRes.ok) {
    assert.equal(Object.is(okRes.data.query.minTrust, 0), true);
    assert.equal(Object.is(okRes.data.query.shippingVnd, 0), true);
    assert.equal(
      LONE_SURROGATE_RE.test(okRes.data.items[0]?.name ?? ''),
      false
    );
    assert.equal(
      LONE_SURROGATE_RE.test(okRes.data.items[0]?.brand ?? ''),
      false
    );
    assert.equal(okRes.data.singleStoreBest !== null, true);
    const allocM1 = okRes.data.singleStoreBest?.allocations.find(
      (a) => a.itemSlug === 'iphone-16-pro'
    );
    assert.equal(allocM1?.offerUrl, '');
  }

  // Revoked offers array inside Map degrades cleanly without throwing
  const revokedOffersMapRes = await executeComboCartOptimization(
    {
      items: ['iphone-16-pro', 'pixel-9-pro'],
    },
    {
      resolveWatchlistSlug: async () => null,
      getCachedMasterProductBySlug: async (slug) =>
        slug === 'iphone-16-pro' ? m1 : slug === 'pixel-9-pro' ? m2 : null,
      getMasterProductOffersBatch: async () =>
        new Map<string, MerchantOffer[]>([
          ['m1', revokedArr as unknown as MerchantOffer[]],
          ['m2', [revokedObj as unknown as MerchantOffer]],
        ]),
      getCachedCategorySlugById: async () => new Map<string, string>(),
    }
  );
  assert.equal(revokedOffersMapRes.ok, true);

  holeWatch.assertNoHoleScan();
});

test('extension and combo-cart helpers resist Object.prototype pollution and setter traps', async () => {
  const proto = Object.prototype as Record<string, unknown>;
  const pollutedKeys = [
    'isAccessory',
    'price_current',
    'url',
    'is_official',
    'risk_score',
    'keyword',
    'items',
    'minTrust',
    'getAll',
  ] as const;
  const saved = new Map<string, PropertyDescriptor | undefined>();
  for (const key of pollutedKeys) {
    saved.set(key, Object.getOwnPropertyDescriptor(proto, key));
  }
  try {
    Object.defineProperty(proto, 'isAccessory', {
      value: true,
      writable: true,
      configurable: true,
    });
    Object.defineProperty(proto, 'price_current', {
      value: 1,
      writable: true,
      configurable: true,
    });
    Object.defineProperty(proto, 'url', {
      value: 'javascript:alert(1)',
      writable: true,
      configurable: true,
    });
    Object.defineProperty(proto, 'is_official', {
      value: true,
      writable: true,
      configurable: true,
    });
    Object.defineProperty(proto, 'risk_score', {
      value: 99,
      writable: true,
      configurable: true,
    });
    Object.defineProperty(proto, 'keyword', {
      configurable: true,
      get() {
        return 'polluted-kw';
      },
      set() {
        throw new Error('polluted prototype setter invoked');
      },
    });
    Object.defineProperty(proto, 'items', {
      value: ['polluted-a', 'polluted-b'],
      writable: true,
      configurable: true,
    });
    Object.defineProperty(proto, 'minTrust', {
      value: 99,
      writable: true,
      configurable: true,
    });
    Object.defineProperty(proto, 'getAll', {
      value: () => ['polluted-a,polluted-b'],
      writable: true,
      configurable: true,
    });

    const verdict = evaluateExtensionPriceVerdict({
      isAccessory: false,
      accessoryReason: null,
      isAmbiguousVariant: false,
      observedPrice: 25_000_000,
      observedOriginalPrice: null,
      offers: [
        makeOffer('p1', 'shopee', 25_000_000),
        makeOffer('p2', 'tiki', 26_000_000),
      ],
      priceHistory: null,
    });
    assert.equal(verdict.marketMinPrice, 25_000_000);
    assert.notEqual(verdict.verdict, 'accessory_skip');

    // Setter trap on Object.prototype.keyword must not fire in normalizeVerdictMessage
    const msgVerdict = evaluateExtensionPriceVerdict({
      isAccessory: true,
      accessoryReason: 'Case detected',
      accessoryMessage: {
        messageKey: 'accessory_keyword',
        messageParams: { keyword: 'phone case' },
      },
      isAmbiguousVariant: false,
      observedPrice: 100_000,
      observedOriginalPrice: null,
      offers: [],
      priceHistory: null,
    });
    assert.equal(msgVerdict.messageParams?.keyword, 'phone case');

    // Polluted Object.prototype.getAll must not be resolved as a reader method
    assert.equal(
      parseComboCartQuery({} as unknown as URLSearchParams).ok,
      false
    );
    const parsed = parseComboCartQuery(
      new URLSearchParams('items=iphone-16-pro,pixel-9-pro')
    );
    assert.equal(parsed.ok, true);
  } finally {
    for (const [key, desc] of saved.entries()) {
      if (desc) Object.defineProperty(proto, key, desc);
      else delete proto[key];
    }
  }
});
