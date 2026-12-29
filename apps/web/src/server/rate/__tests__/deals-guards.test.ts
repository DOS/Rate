import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { EMPTY_RADAR_SIGNAL } from '@/lib/deal-radar';
import { createHoleWatch } from '@/lib/__tests__/sparse-guard';
import type {
  MasterItemLink,
  MasterProduct,
  MerchantOffer,
} from '@/lib/rate-api';
import {
  computeCrossPlatformDealRadarFromData,
  computeProductRadarSignal,
  copySafeOwnValueForTests,
  getCrossPlatformDealRadar,
  normalizeDealRadarOptions,
  normalizeMetadataOrSpecsRecordForTests,
  type DealRadarDeps,
} from '../deals';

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
    thumbnail: 'https://cdn.example.com/iphone-16-pro.jpg',
    images: ['https://cdn.example.com/iphone-16-pro.jpg'],
    metadata: null,
    specifications: null,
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

test('deals.ts preserves import server-only and avoids Math.min/Math.max spread calls', () => {
  const src = readFileSync(new URL('../deals.ts', import.meta.url), 'utf8');
  assert.equal(src.startsWith("import 'server-only';"), true);
  assert.equal(/Math\.min\(\s*\.\.\./.test(src), false);
  assert.equal(/Math\.max\(\s*\.\.\./.test(src), false);
});

test('deals orchestration survives revoked Proxies and throwing getters', async () => {
  const revokedObj = makeRevokedProxy<Record<string, unknown>>({});
  const revokedArr = makeRevokedProxy<unknown[]>([]);
  const revokedMap = makeRevokedProxy(new Map<string, string>());

  assert.deepEqual(
    normalizeDealRadarOptions(
      revokedObj as unknown as Parameters<typeof normalizeDealRadarOptions>[0]
    ),
    {
      categoryFilter: 'all',
      platformFilter: 'all',
      limit: 12,
      officialOnly: false,
      minTrust: 0,
    }
  );

  const emptyFromRevoked = computeCrossPlatformDealRadarFromData(
    revokedArr as unknown as Parameters<
      typeof computeCrossPlatformDealRadarFromData
    >[0],
    {
      itemLinks: revokedMap as unknown as ReadonlyMap<string, MasterItemLink>,
      categorySlugById: revokedMap,
    }
  );
  assert.equal(emptyFromRevoked.totalClustersAnalyzed, 0);
  assert.equal(emptyFromRevoked.totalOffersAnalyzed, 0);

  const throwingMaster: Record<string, unknown> = {
    id: 'm-throw',
    slug: 'safe-phone-slug',
    category_slug: 'smartphones',
  };
  Object.defineProperty(throwingMaster, 'name', {
    enumerable: true,
    get() {
      throw new Error('throwing master.name');
    },
  });
  const throwingOffer: Record<string, unknown> = {
    id: 'o-throw',
    platform: 'shopee',
    price_current: 20_000_000,
    url: 'https://shopee.vn/item-1',
    availability: 'in_stock',
    merchant: { id: 'm-1', name: 'Shop', risk_score: 10 },
  };
  Object.defineProperty(throwingOffer, 'price_original', {
    enumerable: true,
    get() {
      throw new Error('throwing offer.price_original');
    },
  });

  const mixed = computeCrossPlatformDealRadarFromData([
    revokedObj as unknown as { master: MasterProduct; offers: MerchantOffer[] },
    {
      master: throwingMaster as unknown as MasterProduct,
      offers: [
        revokedObj as unknown as MerchantOffer,
        throwingOffer as unknown as MerchantOffer,
        makeOffer('o-2', 'tiki', 24_000_000),
      ],
    },
  ]);
  assert.equal(mixed.totalClustersAnalyzed, 1);
  assert.equal(mixed.totalOffersAnalyzed, 2);

  assert.deepEqual(
    computeProductRadarSignal(
      revokedObj as unknown as MasterProduct,
      revokedArr as unknown as MerchantOffer[]
    ),
    EMPTY_RADAR_SIGNAL
  );

  const radarViaRevokedDeps = await getCrossPlatformDealRadar(
    revokedObj as unknown as Parameters<typeof getCrossPlatformDealRadar>[0],
    {
      getMasterProducts: async () => [
        revokedObj as unknown as MasterProduct,
        makeMaster({ id: 'm-revoked-offers', slug: 'revoked-offers-slug' }),
      ],
      getMasterProductOffersBatch: async () =>
        new Map<string, MerchantOffer[]>([
          ['m-revoked-offers', revokedArr as unknown as MerchantOffer[]],
        ]),
      getItemLinksForMasters: async () =>
        new Map<string, MasterItemLink>([
          ['m-revoked-offers', revokedObj as unknown as MasterItemLink],
        ]),
      getCategorySlugById: async () => new Map<string, string>(),
    } satisfies DealRadarDeps
  );
  assert.equal(radarViaRevokedDeps.totalClustersAnalyzed, 0);
});

test('deals orchestration scans sparse arrays by own index keys without scanning holes', () => {
  const holeWatch = createHoleWatch();

  const sparseImages = new Array<string>(10_000_000);
  sparseImages[0] = 'https://cdn.example.com/sparse-img.jpg';
  const sparseVariants = new Array<unknown>(10_000_000);
  sparseVariants[1] = { key: '128gb' };

  const sparseOffers = new Array<MerchantOffer>(10_000_000);
  sparseOffers[0] = makeOffer('s1', 'shopee', 20_000_000);
  sparseOffers[5_000_000] = makeOffer('s2', 'tiki', 24_000_000);
  sparseOffers[9_999_999] = makeOffer('s3', 'lazada', 25_000_000);

  const sparseClusters = new Array<{
    master: MasterProduct;
    offers: MerchantOffer[];
  }>(10_000_000);
  sparseClusters[9_999_999] = {
    master: makeMaster({
      images: holeWatch.track(sparseImages),
      item_variants: holeWatch.track(sparseVariants),
    } as Partial<MasterProduct>),
    offers: holeWatch.track(sparseOffers),
  };

  const radar = computeCrossPlatformDealRadarFromData(
    holeWatch.track(sparseClusters)
  );
  assert.equal(radar.totalClustersAnalyzed, 1);
  assert.equal(radar.totalOffersAnalyzed, 3);
  assert.equal(radar.genuineDeals.length, 1);
  assert.equal(radar.genuineDeals[0]?.verdict, 'genuine_all_time_low');

  holeWatch.assertNoHoleScan();
});

test('deals orchestration guards invalid prices, unsafe URLs, lone surrogates, -0, and large offer lists', () => {
  const master = makeMaster({
    name: 'Galaxy\uD800 S25\uDC00 Ultra',
    brand: 'Samsung\uD800',
  });

  const offers: MerchantOffer[] = [
    // Invalid prices must be filtered out
    makeOffer('bad-nan', 'shopee', Number.NaN),
    makeOffer('bad-inf', 'shopee', Number.POSITIVE_INFINITY),
    makeOffer('bad-zero', 'shopee', 0),
    makeOffer('bad-neg', 'shopee', -500_000),
    // Valid offers with unsafe URLs and lone surrogates
    makeOffer('u1', 'shopee', 20_000_000, {
      url: 'javascript:alert(1)',
      merchant: {
        id: 'm-\uD800-1',
        name: 'Shop\uD800 Mall\uDC00',
        platform: 'shopee',
        is_official: true,
        risk_score: -0,
        dosafe_risk_score: -0,
        review_risk_score: -0,
      },
    }),
    makeOffer('u2', 'tiki', 24_000_000, {
      url: 'http://127.0.0.1/internal',
    }),
    makeOffer('u3', 'lazada', 25_000_000, {
      url: 'https://lazada.vn/item-\uD800',
      price_original: 32_000_000,
    }),
  ];

  const radar = computeCrossPlatformDealRadarFromData([{ master, offers }]);
  assert.equal(radar.totalClustersAnalyzed, 1);
  assert.equal(radar.totalOffersAnalyzed, 3);
  assert.equal(radar.genuineDeals.length, 1);

  const deal = radar.genuineDeals[0]!;
  assert.equal(deal.offerUrl, '');
  assert.equal(LONE_SURROGATE_RE.test(deal.productName), false);
  assert.equal(LONE_SURROGATE_RE.test(deal.brand), false);
  assert.equal(LONE_SURROGATE_RE.test(deal.merchantName), false);
  assert.equal(Object.is(deal.merchantRiskScore, 0), true);
  assert.equal(Object.is(deal.fakeMarkupPct, 0), true);

  assert.equal(radar.fakeSaleTraps.length, 1);
  assert.equal(radar.fakeSaleTraps[0]!.offerUrl, '');

  // Large offer list without call stack overflow (no Math.min/Math.max spread)
  const manyOffers: MerchantOffer[] = [];
  for (let i = 0; i < 2_000; i += 1) {
    manyOffers.push(
      makeOffer(
        `bulk-${i}`,
        i % 2 === 0 ? 'shopee' : 'tiki',
        20_000_000 + i * 1_000
      )
    );
  }
  const bulkRadar = computeCrossPlatformDealRadarFromData([
    { master: makeMaster({ slug: 'bulk-phone-test' }), offers: manyOffers },
  ]);
  assert.equal(bulkRadar.totalOffersAnalyzed, 2_000);
  assert.equal(bulkRadar.priceSpreadLeaders[0]?.minPrice, 20_000_000);
  assert.equal(bulkRadar.priceSpreadLeaders[0]?.maxPrice, 21_999_000);
});

test('deals copySafeOwnValue and normalizeMetadataOrSpecsRecord omit mixed-case and lone-surrogate unsafe keys', () => {
  const dirtyKeys = [
    '__PROTO__',
    'Constructor',
    '__pro\uD800to__',
    '__PRO\uD800TO__',
    'con\uD800structor',
    '\uD800',
    '\uDC00',
  ];

  const makeDirtyRecord = (): Record<string, unknown> => {
    const obj: Record<string, unknown> = {
      ok: 'real',
    };
    for (const key of dirtyKeys) {
      Object.defineProperty(obj, key, {
        value: 'polluted',
        enumerable: true,
        writable: true,
        configurable: true,
      });
    }
    Object.defineProperty(obj, 'o\uD800k', {
      value: 'shadow',
      enumerable: true,
      writable: true,
      configurable: true,
    });
    Object.defineProperty(obj, 'clean\uD800Key', {
      value: 'kept',
      enumerable: true,
      writable: true,
      configurable: true,
    });
    return obj;
  };

  const nestedInput = makeDirtyRecord();
  nestedInput.nested = makeDirtyRecord();

  const copied = copySafeOwnValueForTests(nestedInput) as Record<
    string,
    unknown
  >;
  const copiedNested = copied.nested as Record<string, unknown>;
  for (const target of [copied, copiedNested]) {
    for (const key of dirtyKeys) {
      assert.equal(
        Object.hasOwn(target, key),
        false,
        `copySafeOwnValue must omit ${key}`
      );
    }
    assert.equal(Object.hasOwn(target, '__proto__'), false);
    assert.equal(Object.hasOwn(target, 'constructor'), false);
    assert.equal(Object.hasOwn(target, ''), false);
    assert.equal(target.ok, 'real');
    assert.equal(Object.hasOwn(target, 'o\uD800k'), false);
    assert.equal(target.cleanKey, 'kept');
    assert.equal(Object.hasOwn(target, 'clean\uD800Key'), false);
  }

  for (const includeCurrencyKey of [true, false]) {
    const normalized = normalizeMetadataOrSpecsRecordForTests(
      makeDirtyRecord(),
      includeCurrencyKey
    );
    assert.ok(normalized);
    for (const key of dirtyKeys) {
      assert.equal(
        Object.hasOwn(normalized, key),
        false,
        `normalizeMetadataOrSpecsRecord(${includeCurrencyKey}) must omit ${key}`
      );
    }
    assert.equal(Object.hasOwn(normalized, '__proto__'), false);
    assert.equal(Object.hasOwn(normalized, 'constructor'), false);
    assert.equal(Object.hasOwn(normalized, ''), false);
    assert.equal(normalized.ok, 'real');
    assert.equal(Object.hasOwn(normalized, 'o\uD800k'), false);
    assert.equal(normalized.cleanKey, 'kept');
    assert.equal(Object.hasOwn(normalized, 'clean\uD800Key'), false);
  }
});
