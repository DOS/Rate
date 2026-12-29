import { AsyncLocalStorage } from 'node:async_hooks';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { test } from 'node:test';
import { createClient } from '@supabase/supabase-js';
import type {
  MasterItemLink,
  MasterProduct,
  MerchantOffer,
  RateItem,
  RateItemVariant,
} from '@/lib/rate-api';
import type { DealRadarDeps, DealRadarSupabaseClient } from '../deals';

// Install AsyncLocalStorage before loading modules that transitively import
// next/cache or next/navigation so unstable_cache works against
// globalThis.__incrementalCache.
Object.assign(globalThis, { AsyncLocalStorage });
const loadModule = createRequire(import.meta.url);
const { RateDataUnavailableError, selectOfferForUrlInspection } = loadModule(
  '@/lib/rate-api'
) as typeof import('@/lib/rate-api');
const { sanitizeJsonLdOffers } = loadModule(
  '@/lib/seo'
) as typeof import('@/lib/seo');
const { optimizeComboCart } = loadModule(
  '@/lib/combo-cart-optimizer'
) as typeof import('@/lib/combo-cart-optimizer');
const { selectEffectivePriceBaseOffers } = loadModule(
  '@/lib/effective-price'
) as typeof import('@/lib/effective-price');
const { resolveHeroInspectBestPriceVnd } = loadModule(
  '@/components/home/HeroInspectPanel'
) as typeof import('@/components/home/HeroInspectPanel');
const { resolveInspectMasterMinPriceVnd } = loadModule(
  '@/components/inspect/DeepInspectWorkspace'
) as typeof import('@/components/inspect/DeepInspectWorkspace');
const { EMPTY_RADAR_SIGNAL } = loadModule(
  '@/lib/deal-radar'
) as typeof import('@/lib/deal-radar');
const { freshMarketStats, isOfferNonNew, productMarketStats } = loadModule(
  '@/lib/product-market-stats'
) as typeof import('@/lib/product-market-stats');
const { computeOffersPriceSpreadAudit } = loadModule(
  '@/components/leaderboard/ProductOffersExplorer'
) as typeof import('@/components/leaderboard/ProductOffersExplorer');
const { evaluateExtensionPriceVerdict, lookupExtensionProduct } = loadModule(
  '../extension'
) as typeof import('../extension');
const {
  resolveWatchlistMasterPriceBounds,
  selectBestOfferFromListings,
  withPlausibleMinPrice,
} = loadModule('../api-handler') as typeof import('../api-handler');
const {
  DEEP_DISCOUNT_EVIDENCE_THRESHOLD_PCT,
  MIN_DEEP_DISCOUNT_MERCHANT_REVIEWS,
  MIN_DEEP_DISCOUNT_SELLER_FOLLOWERS,
  MIN_DEEP_DISCOUNT_STRONG_RATINGS,
  SPREAD_OUTLIER_MAX_MEDIAN_RATIO,
  SPREAD_OUTLIER_MIN_MEDIAN_RATIO,
  SPREAD_OUTLIER_MIN_OFFERS,
  computeCrossPlatformDealRadarFromData,
  computeProductRadarSignal,
  getCrossPlatformDealRadar,
  hasDeepDiscountSellerEvidence,
  normalizeDealRadarOptions,
  trimDealRadarDatasetToBudgetForTests,
} = loadModule('../deals') as typeof import('../deals');

process.env.NEXT_PUBLIC_SUPABASE_URL = 'https://stub.supabase.test';
process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY = 'anon-test-key';

const UNSAFE_PROTO_KEYS = [
  '__proto__',
  'constructor',
  'prototype',
  'toString',
  'valueOf',
  'hasOwnProperty',
] as const;

const CAT_PHONES_ID = '55555555-5555-4555-8555-000000000001';
const CAT_TABLETS_ID = '55555555-5555-4555-8555-000000000002';
const ITEM_PHONE_ID = '11111111-1111-4111-8111-111111110001';
const MASTER_PHONE_ID = '22222222-2222-4222-8222-222222220128';
const MASTER_PHONE_256_ID = '22222222-2222-4222-8222-222222220256';
const MASTER_ORG_ID = '22222222-2222-4222-8222-222222220999';

function toNullProto<T extends object>(obj: T): T {
  const out = Object.create(null) as Record<string, unknown>;
  for (const [key, value] of Object.entries(obj)) {
    Object.defineProperty(out, key, {
      value,
      enumerable: true,
      writable: true,
      configurable: true,
    });
  }
  return out as T;
}

function deepToNullProto<T>(value: T): T {
  if (Array.isArray(value)) {
    return value.map((item) => deepToNullProto(item)) as unknown as T;
  }
  if (value && typeof value === 'object') {
    const out = Object.create(null) as Record<string, unknown>;
    for (const [key, entry] of Object.entries(value)) {
      Object.defineProperty(out, key, {
        value: deepToNullProto(entry),
        enumerable: true,
        writable: true,
        configurable: true,
      });
    }
    return out as T;
  }
  return value;
}

async function withPollutedPrototypes(
  objectProps: Record<string, unknown>,
  arrayProps: Record<number, unknown>,
  fn: () => Promise<void> | void
): Promise<void> {
  const objectProto = Object.prototype as Record<string, unknown>;
  const arrayProto = Array.prototype as unknown as Record<number, unknown>;
  const savedObj = new Map<string, PropertyDescriptor | undefined>();
  const savedArr = new Map<number, PropertyDescriptor | undefined>();

  for (const [key, value] of Object.entries(objectProps)) {
    savedObj.set(key, Object.getOwnPropertyDescriptor(objectProto, key));
    Object.defineProperty(objectProto, key, {
      value,
      writable: true,
      configurable: true,
      enumerable: false,
    });
  }
  for (const [indexKey, value] of Object.entries(arrayProps)) {
    const idx = Number(indexKey);
    savedArr.set(idx, Object.getOwnPropertyDescriptor(arrayProto, idx));
    Object.defineProperty(arrayProto, idx, {
      value,
      writable: true,
      configurable: true,
      enumerable: false,
    });
  }

  try {
    await fn();
  } finally {
    for (const [key, desc] of savedObj.entries()) {
      if (desc) {
        Object.defineProperty(objectProto, key, desc);
      } else {
        delete objectProto[key];
      }
    }
    for (const [idx, desc] of savedArr.entries()) {
      if (desc) {
        Object.defineProperty(arrayProto, idx, desc);
      } else {
        delete arrayProto[idx];
      }
    }
  }
}

function makeMaster(overrides: Record<string, unknown> = {}): MasterProduct {
  return {
    id: MASTER_PHONE_ID,
    slug: 'guard-phone-128gb',
    name: 'Guard Phone 128GB',
    brand: 'GuardBrand',
    model: 'Guard Phone',
    model_key: 'guardbrand:guard-phone:128gb',
    category_id: CAT_PHONES_ID,
    entity_type: null,
    status: 'published',
    min_price: 10_000_000,
    max_price: 14_000_000,
    merchant_count: 3,
    rating_score: 4.6,
    user_rating_weighted: 4.6,
    average_rating: 4.6,
    expert_rating: 8.8,
    images: ['https://cdn.example.test/guard-phone.jpg'],
    thumbnail: null,
    metadata: { category_slug: 'smartphones' },
    specifications: { category_slug: 'smartphones' },
    ...overrides,
  } as unknown as MasterProduct;
}

function makeOffer(
  id: string,
  platform: string,
  priceCurrent: number,
  priceOriginal: number | null,
  riskScore: number | null,
  overrides: Record<string, unknown> = {}
): MerchantOffer {
  const merchantBase: Record<string, unknown> = {
    id: `merchant-${platform}-${id}`,
    name: `${platform.toUpperCase()} Seller ${id}`,
    platform,
    is_official: riskScore !== null && riskScore <= 10,
    risk_score: riskScore,
    dosafe_risk_score: riskScore,
    review_risk_score: 0,
  };
  return {
    id,
    platform,
    url: `https://shop.example.test/${platform}/${id}`,
    price_current: priceCurrent,
    price_original: priceOriginal,
    availability: 'in_stock',
    observed_at: new Date().toISOString(),
    merchant: merchantBase,
    ...overrides,
  } as unknown as MerchantOffer;
}

function makeItemLink(
  masterId: string,
  itemSlug: string,
  itemCategoryId: string,
  variants: RateItemVariant[]
): MasterItemLink {
  const item: RateItem = {
    id: ITEM_PHONE_ID,
    item_key: 'guardbrand:guard-phone',
    slug: itemSlug,
    name: 'Guard Phone',
    brand: 'GuardBrand',
    model: 'Guard Phone',
    category_id: itemCategoryId,
    default_variant_id: masterId,
    min_price: 10_000_000,
    max_price: 14_000_000,
    price_variant_count: variants.length,
    merchant_count: 3,
    listing_count: 3,
    unknown_variant_listing_count: 0,
    updated_at: null,
  };
  return { item, variants };
}

test('normalizeDealRadarOptions enforces plain-record, prototype-key, and Object.prototype guards', async () => {
  assert.deepEqual(normalizeDealRadarOptions(undefined), {
    categoryFilter: 'all',
    platformFilter: 'all',
    limit: 12,
    officialOnly: false,
    minTrust: 0,
  });

  const plainOpts = {
    categorySlug: ' smartphones\u0000 ',
    platform: ' LAZADA\u0007 ',
    limit: 25.9,
  };
  const nullProtoOpts = toNullProto(plainOpts);
  assert.deepEqual(normalizeDealRadarOptions(plainOpts), {
    categoryFilter: 'smartphones',
    platformFilter: 'lazada',
    limit: 25,
    officialOnly: false,
    minTrust: 0,
  });
  assert.deepEqual(
    normalizeDealRadarOptions(nullProtoOpts),
    normalizeDealRadarOptions(plainOpts)
  );

  // Non-plain option objects must be ignored cleanly
  class CustomOptions {
    categorySlug = 'smartphones';
    platform = 'lazada';
    limit = 30;
  }
  for (const invalid of [
    null,
    'smartphones',
    123,
    ['smartphones'],
    new Date(),
    new CustomOptions(),
  ]) {
    assert.deepEqual(normalizeDealRadarOptions(invalid as never), {
      categoryFilter: 'all',
      platformFilter: 'all',
      limit: 12,
      officialOnly: false,
      minTrust: 0,
    });
  }

  // Prototype keys are rejected for categorySlug and platform
  for (const protoKey of UNSAFE_PROTO_KEYS) {
    assert.deepEqual(
      normalizeDealRadarOptions({
        categorySlug: protoKey,
        platform: protoKey,
        limit: 10,
      }),
      {
        categoryFilter: 'all',
        platformFilter: 'all',
        limit: 10,
        officialOnly: false,
        minTrust: 0,
      }
    );
  }

  // Limit boundaries
  assert.equal(normalizeDealRadarOptions({ limit: 0 }).limit, 12);
  assert.equal(normalizeDealRadarOptions({ limit: -5 }).limit, 12);
  assert.equal(normalizeDealRadarOptions({ limit: Number.NaN }).limit, 12);
  assert.equal(normalizeDealRadarOptions({ limit: 999 }).limit, 50);

  // officialOnly and minTrust normalization and clamping (DOS/Rate#6560)
  assert.equal(
    normalizeDealRadarOptions({ officialOnly: true }).officialOnly,
    true
  );
  assert.equal(normalizeDealRadarOptions({ minTrust: 85 }).minTrust, 85);
  assert.equal(normalizeDealRadarOptions({ minTrust: 80.000001 }).minTrust, 80);
  assert.equal(normalizeDealRadarOptions({ minTrust: 80.06 }).minTrust, 80.1);
  assert.equal(normalizeDealRadarOptions({ minTrust: -10 }).minTrust, 0);
  assert.equal(normalizeDealRadarOptions({ minTrust: 150 }).minTrust, 100);
  assert.equal(normalizeDealRadarOptions({ minTrust: Number.NaN }).minTrust, 0);

  // Object.prototype pollution does not leak into empty or omitted options
  await withPollutedPrototypes(
    {
      categorySlug: 'laptops',
      platform: 'tiki',
      limit: 42,
      officialOnly: true,
      minTrust: 95,
    },
    {},
    () => {
      assert.deepEqual(normalizeDealRadarOptions({}), {
        categoryFilter: 'all',
        platformFilter: 'all',
        limit: 12,
        officialOnly: false,
        minTrust: 0,
      });
      assert.deepEqual(normalizeDealRadarOptions(Object.create(null)), {
        categoryFilter: 'all',
        platformFilter: 'all',
        limit: 12,
        officialOnly: false,
        minTrust: 0,
      });
      assert.deepEqual(normalizeDealRadarOptions(undefined), {
        categoryFilter: 'all',
        platformFilter: 'all',
        limit: 12,
        officialOnly: false,
        minTrust: 0,
      });
    }
  );
});

test('computeCrossPlatformDealRadarFromData preserves Object.create(null) parity and rejects malformed/sparse/prototype inputs', async () => {
  const master = makeMaster();
  const offers = [
    makeOffer('o1', 'shopee', 10_000_000, 12_000_000, 10),
    makeOffer('o2', 'lazada', 12_500_000, null, 40),
    makeOffer('o3', 'tiki', 13_000_000, 16_000_000, 50),
  ];
  const variants: RateItemVariant[] = [
    {
      id: MASTER_PHONE_ID,
      item_id: ITEM_PHONE_ID,
      slug: 'guard-phone-128gb',
      name: 'Guard Phone 128GB',
      variant_key: '128gb',
      variant_name: '128GB',
      sort_order: 1,
      storage_gb: 128,
      min_price: 10_000_000,
      max_price: 13_000_000,
      merchant_count: 3,
    },
    {
      id: MASTER_PHONE_256_ID,
      item_id: ITEM_PHONE_ID,
      slug: 'guard-phone-256gb',
      name: 'Guard Phone 256GB',
      variant_key: '256gb',
      variant_name: '256GB',
      sort_order: 2,
      storage_gb: 256,
      min_price: 12_000_000,
      max_price: 15_000_000,
      merchant_count: 2,
    },
  ];
  const itemLinks = new Map<string, MasterItemLink>([
    [
      MASTER_PHONE_ID,
      makeItemLink(MASTER_PHONE_ID, 'guard-phone', CAT_TABLETS_ID, variants),
    ],
  ]);
  const categorySlugById = new Map<string, string>([
    [CAT_PHONES_ID, 'smartphones'],
    [CAT_TABLETS_ID, 'tablets'],
  ]);

  const plainRes = computeCrossPlatformDealRadarFromData([{ master, offers }], {
    categorySlug: 'all',
    platform: 'all',
    limit: 12,
    itemLinks,
    categorySlugById,
  });

  const nullProtoItemLinks = new Map<string, MasterItemLink>([
    [
      MASTER_PHONE_ID,
      deepToNullProto(
        makeItemLink(MASTER_PHONE_ID, 'guard-phone', CAT_TABLETS_ID, variants)
      ),
    ],
  ]);
  const nullProtoRes = computeCrossPlatformDealRadarFromData(
    [
      toNullProto({
        master: deepToNullProto(master),
        offers: offers.map((o) => deepToNullProto(o)),
      }),
    ],
    toNullProto({
      categorySlug: 'all' as const,
      platform: 'all',
      limit: 12,
      itemLinks: nullProtoItemLinks,
      categorySlugById,
    })
  );

  const stripTs = (r: typeof plainRes) => ({ ...r, generatedAt: 'FIXED' });
  assert.deepEqual(stripTs(nullProtoRes), stripTs(plainRes));
  assert.equal(plainRes.totalClustersAnalyzed, 1);
  assert.equal(plainRes.totalOffersAnalyzed, 3);
  assert.equal(plainRes.totalMerchantsAnalyzed, 3);
  assert.equal(plainRes.genuineDeals[0]?.verdict, 'genuine_all_time_low');
  assert.equal(
    plainRes.genuineDeals[0]?.productHref,
    '/tablets/guard-phone?v=128gb'
  );
  assert.equal(plainRes.fakeSaleTraps[0]?.verdict, 'inflated_fake_sale');
  assert.equal(plainRes.priceSpreadLeaders[0]?.spreadVnd, 3_000_000);

  // Malformed, array, Date, and custom-class inputs are skipped safely
  class CustomMaster {
    id = MASTER_PHONE_ID;
    slug = 'custom-class-master';
  }
  class CustomOffer {
    id = 'custom-offer';
    platform = 'shopee';
    price_current = 1_000_000;
  }

  const badClusters = [
    null,
    undefined,
    [],
    new Date(),
    { master: null, offers },
    { master: [], offers },
    { master: new Date(), offers },
    { master: new CustomMaster(), offers },
    {
      master: makeMaster({ slug: 'bad-offers-cluster' }),
      offers: 'not-an-array' as never,
    },
    {
      master: makeMaster({ slug: 'proto-offers-cluster' }),
      offers: [
        null,
        [],
        new Date(),
        new CustomOffer(),
        makeOffer('__proto__', '__proto__', 10_000_000, null, 5, {
          merchant: { id: 'constructor', name: 'Safe Shop', risk_score: 5 },
        }),
        makeOffer('toString', 'hasOwnProperty', 12_000_000, null, 50, {
          merchant: new CustomOffer(),
        }),
      ],
    },
  ] as never;

  const badRes = computeCrossPlatformDealRadarFromData(badClusters, {
    itemLinks: { get: () => null } as never,
    categorySlugById: ['smartphones'] as never,
  });
  assert.equal(badRes.totalClustersAnalyzed, 1);
  assert.equal(badRes.totalOffersAnalyzed, 2);
  assert.equal(badRes.genuineDeals[0]?.productSlug, 'proto-offers-cluster');
  // Prototype platform names fell back to 'shopee' and prototype merchant ids cleared
  assert.equal(badRes.genuineDeals[0]?.platform, 'shopee');
  assert.equal(badRes.genuineDeals[0]?.merchantId, '');

  // Prototype keys for master.slug must be ignored
  for (const protoSlug of UNSAFE_PROTO_KEYS) {
    const protoClusterRes = computeCrossPlatformDealRadarFromData([
      {
        master: makeMaster({ slug: protoSlug }),
        offers,
      },
    ]);
    assert.equal(protoClusterRes.totalClustersAnalyzed, 0);
  }

  // Prototype keys inside itemLinks and categorySlugById Maps are ignored
  const pollutedMapsLinks = new Map<string, MasterItemLink>([
    ['constructor', makeItemLink('constructor', 'bad', CAT_PHONES_ID, [])],
    [
      MASTER_PHONE_ID,
      makeItemLink(MASTER_PHONE_ID, 'constructor', 'toString', []),
    ],
  ]);
  const pollutedCatMap = new Map<string, string>([
    ['__proto__', 'banks'],
    ['constructor', 'smartphones'],
    [CAT_PHONES_ID, 'constructor'],
  ]);
  const mapGuardRes = computeCrossPlatformDealRadarFromData(
    [{ master, offers }],
    {
      itemLinks: pollutedMapsLinks,
      categorySlugById: pollutedCatMap,
    }
  );
  assert.equal(
    mapGuardRes.genuineDeals[0]?.productHref,
    '/smartphones/guard-phone-128gb'
  );

  // Sparse arrays + Array.prototype[0] + Object.prototype pollution
  const sparseClusters: Array<{
    master: MasterProduct;
    offers: MerchantOffer[];
  }> = [];
  const sparseOffers: MerchantOffer[] = [];
  sparseOffers[1] = makeOffer('so1', 'shopee', 9_000_000, null, 10);
  sparseOffers[2] = makeOffer('so2', 'lazada', 12_000_000, null, 50);
  const sparseImages: string[] = [];
  sparseImages[1] = 'https://cdn.example.test/valid.jpg';
  sparseClusters[1] = {
    master: makeMaster({
      id: 'sparse-master-id',
      slug: 'sparse-phone',
      name: 'Sparse Phone',
      brand: 'SparseBrand',
      category_id: undefined,
      entity_type: undefined,
      images: sparseImages,
      metadata: {},
      specifications: {},
    }),
    offers: sparseOffers,
  };

  // Minimal offer & merchant missing optional fields to test Object.prototype isolation
  const bareOffers: MerchantOffer[] = [
    {
      id: 'bare-1',
      platform: 'shopee',
      url: 'https://shop.example.test/bare/1',
      price_current: 8_000_000,
      merchant: {
        id: 'm-bare-1',
        name: 'Bare Shop 1',
      },
    } as unknown as MerchantOffer,
    {
      id: 'bare-2',
      platform: 'lazada',
      url: 'https://shop.example.test/bare/2',
      price_current: 10_000_000,
      merchant: {
        id: 'm-bare-2',
        name: 'Bare Shop 2',
        risk_score: 40,
      },
    } as unknown as MerchantOffer,
  ];

  await withPollutedPrototypes(
    {
      slug: 'polluted-slug',
      id: 'polluted-id',
      name: 'Polluted Name',
      brand: 'Polluted Brand',
      model: 'Polluted Model',
      category_id: 'polluted-cat-id',
      category_slug: 'banks',
      entity_type: 'organization',
      metadata: { category_slug: 'banks', currency: 'PCT' },
      specifications: { category_slug: 'banks' },
      currency: 'PCT',
      availability: 'out_of_stock',
      observed_at: '2001-01-01T00:00:00Z',
      price_current: 1_000,
      price_original: 99_000_000,
      platform: 'tiki',
      risk_score: 1,
      dosafe_risk_score: 1,
      review_risk_score: 1,
      is_official: true,
      expert_rating: 9.9,
      item_slug: 'polluted-item-slug',
      variant_key: '999gb',
      itemLinks: new Map([
        [
          'sparse-master-id',
          makeItemLink('sparse-master-id', 'evil-item', CAT_TABLETS_ID, []),
        ],
      ]),
      categorySlugById: new Map([[CAT_TABLETS_ID, 'tablets']]),
    },
    {
      0: {
        master: makeMaster({ slug: 'array-proto-polluted-master' }),
        offers,
      },
    },
    () => {
      const sparseRes = computeCrossPlatformDealRadarFromData(
        sparseClusters,
        {}
      );
      assert.equal(sparseRes.totalClustersAnalyzed, 1);
      assert.equal(sparseRes.totalOffersAnalyzed, 2);
      assert.equal(sparseRes.genuineDeals.length, 1);
      assert.equal(sparseRes.genuineDeals[0]?.productSlug, 'sparse-phone');
      assert.equal(sparseRes.genuineDeals[0]?.currency, 'VND');
      assert.equal(sparseRes.genuineDeals[0]?.categorySlug, 'smartphones');
      assert.equal(
        sparseRes.genuineDeals[0]?.imageUrl,
        'https://cdn.example.test/valid.jpg'
      );
      assert.equal(
        sparseRes.genuineDeals[0]?.productHref,
        '/smartphones/sparse-phone'
      );

      // Unscored bare merchant m-bare-1 must NOT inherit risk_score=1 from Object.prototype!
      const bareRes = computeCrossPlatformDealRadarFromData([
        {
          master: makeMaster({
            slug: 'bare-phone',
            category_id: undefined,
            metadata: {},
            specifications: {},
          }),
          offers: bareOffers,
        },
      ]);
      assert.equal(bareRes.totalClustersAnalyzed, 1);
      assert.equal(bareRes.totalOffersAnalyzed, 2);
      assert.equal(bareRes.genuineDeals.length, 0);
      assert.equal(bareRes.priceSpreadLeaders.length, 1);
      assert.equal(bareRes.priceSpreadLeaders[0]?.currency, 'VND');
    }
  );
});

test('computeProductRadarSignal enforces plain-record, sparse-array, prototype-key, and Object.prototype guards', async () => {
  const master = makeMaster();
  const offers = [
    makeOffer('s1', 'shopee', 10_000_000, 12_000_000, 10),
    makeOffer('s2', 'lazada', 12_500_000, null, 40),
    makeOffer('s3', 'tiki', 13_000_000, 16_000_000, 50),
  ];

  const plainSig = computeProductRadarSignal(master, offers);
  const nullProtoSig = computeProductRadarSignal(
    deepToNullProto(master),
    offers.map((o) => deepToNullProto(o))
  );
  assert.deepEqual(nullProtoSig, plainSig);
  assert.equal(plainSig.verdict, 'genuine_deal');

  class CustomMaster {
    slug = 'custom-master';
  }
  assert.deepEqual(
    computeProductRadarSignal(null as never, offers),
    EMPTY_RADAR_SIGNAL
  );
  assert.deepEqual(
    computeProductRadarSignal([] as never, offers),
    EMPTY_RADAR_SIGNAL
  );
  assert.deepEqual(
    computeProductRadarSignal(new Date() as never, offers),
    EMPTY_RADAR_SIGNAL
  );
  assert.deepEqual(
    computeProductRadarSignal(new CustomMaster() as never, offers),
    EMPTY_RADAR_SIGNAL
  );

  for (const protoSlug of UNSAFE_PROTO_KEYS) {
    assert.deepEqual(
      computeProductRadarSignal(makeMaster({ slug: protoSlug }), offers),
      EMPTY_RADAR_SIGNAL
    );
  }

  const sparseOffers: MerchantOffer[] = [];
  sparseOffers[1] = offers[0]!;
  sparseOffers[2] = offers[1]!;
  sparseOffers[3] = offers[2]!;

  await withPollutedPrototypes(
    {
      slug: 'guard-phone-128gb',
      availability: 'out_of_stock',
      risk_score: 1,
    },
    {
      0: makeOffer('evil-0', 'shopee', 1_000_000, null, 1),
    },
    () => {
      // Missing own slug must NOT pick up Object.prototype.slug
      assert.deepEqual(
        computeProductRadarSignal({} as MasterProduct, offers),
        EMPTY_RADAR_SIGNAL
      );
      // Sparse offers must ignore Array.prototype[0] and Object.prototype.availability
      const sparseSig = computeProductRadarSignal(master, sparseOffers);
      assert.equal(sparseSig.verdict, 'genuine_deal');
      assert.equal(sparseSig.genuineDeal?.priceCurrent, 10_000_000);
    }
  );
});

test('getCrossPlatformDealRadar hardens deps, DB/RPC responses, class-prototype SupabaseClient, and prototype pollution', async () => {
  const master = makeMaster();
  const offers = [
    makeOffer('d1', 'shopee', 10_000_000, 12_000_000, 10),
    makeOffer('d2', 'lazada', 12_500_000, null, 40),
    makeOffer('d3', 'tiki', 13_000_000, 16_000_000, 50),
  ];
  const itemLinksMap = new Map<string, MasterItemLink>([
    [
      MASTER_PHONE_ID,
      makeItemLink(MASTER_PHONE_ID, 'guard-phone', CAT_TABLETS_ID, [
        {
          id: MASTER_PHONE_ID,
          item_id: ITEM_PHONE_ID,
          slug: 'guard-phone-128gb',
          name: 'Guard Phone 128GB',
          variant_key: '128gb',
          variant_name: '128GB',
          sort_order: 1,
          storage_gb: 128,
          min_price: 10_000_000,
          max_price: 13_000_000,
          merchant_count: 3,
        },
        {
          id: MASTER_PHONE_256_ID,
          item_id: ITEM_PHONE_ID,
          slug: 'guard-phone-256gb',
          name: 'Guard Phone 256GB',
          variant_key: '256gb',
          variant_name: '256GB',
          sort_order: 2,
          storage_gb: 256,
          min_price: 12_000_000,
          max_price: 15_000_000,
          merchant_count: 2,
        },
      ]),
    ],
  ]);
  const catSlugMap = new Map<string, string>([
    [CAT_PHONES_ID, 'smartphones'],
    [CAT_TABLETS_ID, 'tablets'],
  ]);

  // 1. Function deps injection + Object.create(null) parity
  const fnDeps: DealRadarDeps = {
    getMasterProducts: async () => [master],
    getMasterProductOffersBatch: async () =>
      new Map([[MASTER_PHONE_ID, offers]]),
    getItemLinksForMasters: async () => itemLinksMap,
    getCategorySlugById: async () => catSlugMap,
  };
  const fnRes = await getCrossPlatformDealRadar({ limit: 10 }, fnDeps);
  assert.equal(fnRes.totalClustersAnalyzed, 1);
  assert.equal(
    fnRes.genuineDeals[0]?.productHref,
    '/tablets/guard-phone?v=128gb'
  );

  // 2. Non-retail category short-circuits before calling deps/client
  let calledDeps = false;
  const nonRetailRes = await getCrossPlatformDealRadar(
    { categorySlug: 'banks' as never },
    {
      getMasterProducts: async () => {
        calledDeps = true;
        return [master];
      },
    }
  );
  assert.equal(calledDeps, false);
  assert.equal(nonRetailRes.totalClustersAnalyzed, 0);

  // 3. Class-prototype SupabaseClient compatibility (methods on prototype)
  class StubQueryBuilder implements PromiseLike<{
    data: unknown;
    error: unknown;
  }> {
    constructor(
      private readonly resolver: () => Promise<{
        data: unknown;
        error: unknown;
      }>
    ) {}
    select() {
      return this;
    }
    eq() {
      return this;
    }
    in() {
      return this;
    }
    order() {
      return this;
    }
    limit() {
      return this;
    }
    then<TResult1 = { data: unknown; error: unknown }, TResult2 = never>(
      onfulfilled?:
        | ((value: {
            data: unknown;
            error: unknown;
          }) => TResult1 | PromiseLike<TResult1>)
        | null,
      onrejected?:
        ((reason: unknown) => TResult2 | PromiseLike<TResult2>) | null
    ): PromiseLike<TResult1 | TResult2> {
      return this.resolver().then(onfulfilled, onrejected);
    }
  }

  class ClassProtoSupabaseClient {
    private readonly mode:
      'rpc' | 'from-fallback' | 'rpc-error' | 'null-proto-error' | 'malformed';
    constructor(
      mode:
        'rpc' | 'from-fallback' | 'rpc-error' | 'null-proto-error' | 'malformed'
    ) {
      this.mode = mode;
    }
    rpc(fnName: string) {
      if (fnName !== 'search_master_products') {
        return Promise.resolve({ data: [], error: null });
      }
      if (this.mode === 'rpc-error') {
        const err = new Error('rpc statement timeout') as Error & {
          code?: string;
        };
        err.code = '57014';
        return Promise.resolve({ data: null, error: err });
      }
      if (this.mode === 'null-proto-error') {
        return Promise.resolve(
          toNullProto({
            data: null,
            error: toNullProto({
              code: '57014',
              message: 'null proto db error',
            }),
          })
        );
      }
      if (this.mode === 'from-fallback') {
        return Promise.resolve({
          data: null,
          error: { code: 'PGRST202', message: 'rpc missing' },
        });
      }
      if (this.mode === 'malformed') {
        const sparseMasters: unknown[] = [];
        sparseMasters[1] = [];
        sparseMasters[2] = new Date();
        sparseMasters[3] = toNullProto(
          master as unknown as Record<string, unknown>
        );
        return Promise.resolve(
          toNullProto({
            data: sparseMasters,
            error: null,
          })
        );
      }
      return Promise.resolve({
        data: [
          deepToNullProto(master),
          makeMaster({
            id: MASTER_ORG_ID,
            slug: 'org-ignored',
            entity_type: 'organization',
            metadata: { category_slug: 'banks' },
          }),
        ],
        error: null,
      });
    }
    from(table: string) {
      return new StubQueryBuilder(async () => {
        if (table === 'categories') {
          return {
            data: [
              { id: CAT_PHONES_ID, slug: 'smartphones' },
              { id: CAT_TABLETS_ID, slug: 'tablets' },
            ],
            error: null,
          };
        }
        if (table === 'master_products') {
          if (this.mode === 'from-fallback') {
            return { data: [master], error: null };
          }
          return {
            data: [
              { id: MASTER_PHONE_ID, item_id: ITEM_PHONE_ID },
              {
                id: MASTER_PHONE_ID,
                item_id: ITEM_PHONE_ID,
                slug: 'guard-phone-128gb',
                name: 'Guard Phone 128GB',
                variant_key: '128gb',
                variant_name: '128GB',
                sort_order: 1,
                storage_gb: 128,
                min_price: 10_000_000,
                max_price: 13_000_000,
                merchant_count: 3,
              },
              {
                id: MASTER_PHONE_256_ID,
                item_id: ITEM_PHONE_ID,
                slug: 'guard-phone-256gb',
                name: 'Guard Phone 256GB',
                variant_key: '256gb',
                variant_name: '256GB',
                sort_order: 2,
                storage_gb: 256,
                min_price: 12_000_000,
                max_price: 15_000_000,
                merchant_count: 2,
              },
            ],
            error: null,
          };
        }
        if (table === 'v_products_with_merchant_trust') {
          if (this.mode === 'malformed') {
            const sparseOfferRows: unknown[] = [];
            sparseOfferRows[1] = 'bad-row';
            sparseOfferRows[2] = toNullProto({
              cluster_id: MASTER_PHONE_ID,
              id: 'm-o1',
              platform: 'shopee',
              price_current: 10_000_000,
              price_original: 12_000_000,
              url: 'https://shop.example.test/m1',
              merchant_id: 'm1',
              merchant_name: 'Shop 1',
              merchant_is_official: true,
              threat_source: 'dosafe',
              dosafe_risk_score: 5,
            });
            sparseOfferRows[3] = toNullProto({
              cluster_id: MASTER_PHONE_ID,
              id: 'm-o2',
              platform: 'lazada',
              price_current: 13_000_000,
              price_original: 16_000_000,
              url: 'https://shop.example.test/m2',
              merchant_id: 'm2',
              merchant_name: 'Shop 2',
              merchant_is_official: false,
              threat_source: 'dosafe',
              dosafe_risk_score: 40,
            });
            return { data: sparseOfferRows, error: null };
          }
          return {
            data: offers.map((o) => ({
              cluster_id: MASTER_PHONE_ID,
              ...o,
            })),
            error: null,
          };
        }
        if (table === 'items') {
          return {
            data: [
              {
                id: ITEM_PHONE_ID,
                item_key: 'guardbrand:guard-phone',
                slug: 'guard-phone',
                name: 'Guard Phone',
                brand: 'GuardBrand',
                model: 'Guard Phone',
                category_id: CAT_TABLETS_ID,
                default_variant_id: MASTER_PHONE_ID,
                min_price: 10_000_000,
                max_price: 13_000_000,
                price_variant_count: 2,
                merchant_count: 3,
                listing_count: 3,
                unknown_variant_listing_count: 0,
                updated_at: null,
              },
            ],
            error: null,
          };
        }
        return { data: [], error: null };
      });
    }
  }

  const classClientRes = await getCrossPlatformDealRadar(
    { limit: 10 },
    { client: new ClassProtoSupabaseClient('rpc') }
  );
  assert.equal(classClientRes.totalClustersAnalyzed, 1);
  assert.equal(
    classClientRes.genuineDeals[0]?.productHref,
    '/tablets/guard-phone?v=128gb'
  );

  const fallbackRes = await getCrossPlatformDealRadar(
    { limit: 10 },
    { supabase: new ClassProtoSupabaseClient('from-fallback') }
  );
  assert.equal(fallbackRes.totalClustersAnalyzed, 1);

  await assert.rejects(
    () =>
      getCrossPlatformDealRadar(
        { limit: 10 },
        { client: new ClassProtoSupabaseClient('rpc-error') }
      ),
    (err: unknown) =>
      err instanceof RateDataUnavailableError &&
      err.message.includes('rpc statement timeout')
  );

  await assert.rejects(
    () =>
      getCrossPlatformDealRadar(
        { limit: 10 },
        { client: new ClassProtoSupabaseClient('null-proto-error') }
      ),
    (err: unknown) =>
      err instanceof RateDataUnavailableError &&
      err.message.includes('null proto db error')
  );

  // Real @supabase/supabase-js client (methods on SupabaseClient prototype)
  const realClient = createClient(
    'https://stub.supabase.test',
    'anon-test-key',
    {
      global: {
        fetch: async (input) => {
          const parsedUrl = new URL(
            typeof input === 'string' ? input : input.toString()
          );
          if (parsedUrl.pathname === '/rest/v1/rpc/search_master_products') {
            return new Response(JSON.stringify([master]), {
              status: 200,
              headers: { 'content-type': 'application/json' },
            });
          }
          if (parsedUrl.pathname === '/rest/v1/categories') {
            return new Response(
              JSON.stringify([{ id: CAT_PHONES_ID, slug: 'smartphones' }]),
              {
                status: 200,
                headers: { 'content-type': 'application/json' },
              }
            );
          }
          if (
            parsedUrl.pathname === '/rest/v1/v_products_with_merchant_trust'
          ) {
            return new Response(
              JSON.stringify(
                offers.map((o) => ({
                  cluster_id: MASTER_PHONE_ID,
                  id: o.id,
                  platform: o.platform,
                  price_current: o.price_current,
                  price_original: o.price_original,
                  url: o.url,
                  merchant_id: o.merchant.id,
                  merchant_name: o.merchant.name,
                  merchant_is_official: o.merchant.is_official,
                  threat_source: 'dosafe',
                  dosafe_risk_score: o.merchant.risk_score,
                }))
              ),
              {
                status: 200,
                headers: { 'content-type': 'application/json' },
              }
            );
          }
          return new Response(JSON.stringify([]), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          });
        },
      },
    }
  );
  const realClientRes = await getCrossPlatformDealRadar(
    { limit: 10 },
    { client: realClient as unknown as DealRadarSupabaseClient }
  );
  assert.equal(realClientRes.totalClustersAnalyzed, 1);
  assert.equal(realClientRes.genuineDeals[0]?.productSlug, 'guard-phone-128gb');

  // Invalid injected clients fail closed with RateDataUnavailableError
  for (const badClient of [
    null,
    undefined,
    [],
    new Date(),
    {},
    Object.create(null),
    { from: 'not-a-function' },
  ]) {
    await assert.rejects(
      () =>
        getCrossPlatformDealRadar(
          { limit: 10 },
          { client: badClient as never }
        ),
      RateDataUnavailableError
    );
  }

  // Non-plain deps object is ignored cleanly
  class CustomDeps {
    getMasterProducts = async () => {
      throw new Error('custom non-plain deps must not execute');
    };
  }
  const nonPlainDepsRes = await getCrossPlatformDealRadar(
    { categorySlug: 'banks' as never },
    new CustomDeps() as never
  );
  assert.equal(nonPlainDepsRes.totalClustersAnalyzed, 0);

  // Sparse DB arrays + Array.prototype[0] + Object.prototype pollution on DB/RPC & deps
  await withPollutedPrototypes(
    {
      data: [makeMaster({ slug: 'polluted-db-data' })],
      error: { code: 'POLLUTED', message: 'polluted error' },
      code: 'POLLUTED',
      message: 'polluted error message',
      client: {
        from: () => {
          throw new Error('Object.prototype.client must not be used');
        },
      },
      supabase: {
        from: () => {
          throw new Error('Object.prototype.supabase must not be used');
        },
      },
      getMasterProducts: async () => {
        throw new Error('Object.prototype.getMasterProducts must not be used');
      },
      from: () => {
        throw new Error('Object.prototype.from must not be used');
      },
      rpc: () => {
        throw new Error('Object.prototype.rpc must not be used');
      },
      select: () => {
        throw new Error('Object.prototype.select must not be used');
      },
      eq: () => {
        throw new Error('Object.prototype.eq must not be used');
      },
      in: () => {
        throw new Error('Object.prototype.in must not be used');
      },
      order: () => {
        throw new Error('Object.prototype.order must not be used');
      },
      limit: () => {
        throw new Error('Object.prototype.limit must not be used');
      },
    },
    {
      0: {
        cluster_id: MASTER_PHONE_ID,
        id: 'evil-offer-0',
        platform: 'shopee',
        price_current: 500_000,
        url: 'https://shop.example.test/evil',
        merchant: { id: 'evil-m', name: 'Evil', risk_score: 1 },
      },
    },
    async () => {
      const malformedRes = await getCrossPlatformDealRadar(
        { limit: 10 },
        { client: new ClassProtoSupabaseClient('malformed') }
      );
      assert.equal(malformedRes.totalClustersAnalyzed, 1);
      assert.equal(malformedRes.totalOffersAnalyzed, 2);
      assert.equal(malformedRes.genuineDeals[0]?.priceCurrent, 10_000_000);

      // Empty client {} must not pick up Object.prototype.from
      await assert.rejects(
        () => getCrossPlatformDealRadar({ limit: 10 }, { client: {} }),
        RateDataUnavailableError
      );

      // Incomplete query builder must not pick up Object.prototype.select
      await assert.rejects(
        () =>
          getCrossPlatformDealRadar(
            { limit: 10 },
            { client: { from: () => ({}) } }
          ),
        RateDataUnavailableError
      );

      // Malformed non-plain DB response fails closed without inheriting Object.prototype.error/data
      const nonPlainDbClient: DealRadarSupabaseClient = {
        rpc: async () => [],
        from: () => ({
          select: async () => new Date(),
        }),
      };
      await assert.rejects(
        () =>
          getCrossPlatformDealRadar(
            { limit: 10 },
            { client: nonPlainDbClient }
          ),
        (err: unknown) =>
          err instanceof RateDataUnavailableError &&
          !err.message.includes('polluted')
      );

      // Empty error {} must not inherit Object.prototype.code/message
      const emptyErrClient: DealRadarSupabaseClient = {
        from: () => ({
          select: () => ({
            eq: () => ({
              limit: async () => ({ data: null, error: {} }),
            }),
          }),
        }),
      };
      await assert.rejects(
        () =>
          getCrossPlatformDealRadar({ limit: 10 }, { client: emptyErrClient }),
        (err: unknown) =>
          err instanceof RateDataUnavailableError &&
          !err.message.includes('polluted') &&
          err.message.includes('Unknown error')
      );
    }
  );
});

test('DOS/Rate#2872 radar score ignores a marketplace star with no reviews behind it', () => {
  const offers = [
    makeOffer('o1', 'shopee', 10_000_000, 12_000_000, 10),
    makeOffer('o2', 'lazada', 12_500_000, null, 40),
    makeOffer('o3', 'tiki', 13_000_000, 16_000_000, 50),
  ];
  const score = (fields: Record<string, unknown>) =>
    computeCrossPlatformDealRadarFromData(
      [
        {
          master: makeMaster({
            rating_score: null,
            user_rating_weighted: null,
            expert_rating: null,
            average_rating: 5,
            ...fields,
          }),
          offers,
        },
      ],
      {
        itemLinks: { get: () => null } as never,
        categorySlugById: new Map([[CAT_PHONES_ID, 'smartphones']]),
      }
    ).genuineDeals[0]?.jreviewsScore10;

  assert.equal(score({ total_reviews: 0 }), null, 'star 5.0 with 0 reviews');
  assert.equal(score({}), null, 'no count is no proven review');
  assert.equal(score({ total_reviews: 12, average_rating: 4.5 }), 9);
});

test('DOS/Rate#3433 getCrossPlatformDealRadar filters priced retail masters sorted by merchant_count', async () => {
  const seenDepCalls: Array<Record<string, unknown>> = [];
  const resFromDeps = await getCrossPlatformDealRadar(
    { categorySlug: 'all', limit: 20 },
    {
      getCategorySlugById: async () =>
        new Map([[CAT_PHONES_ID, 'smartphones']]),
      getMasterProducts: async (params) => {
        seenDepCalls.push({ ...(params ?? {}) });
        return [makeMaster()];
      },
      getMasterProductOffersBatch: async () =>
        new Map([
          [
            MASTER_PHONE_ID,
            [
              makeOffer('o1', 'shopee', 10_000_000, 12_000_000, 10),
              makeOffer('o2', 'lazada', 12_500_000, null, 40),
              makeOffer('o3', 'tiki', 13_000_000, 16_000_000, 50),
            ],
          ],
        ]),
      getItemLinksForMasters: async () => new Map(),
    }
  );
  assert.equal(seenDepCalls.length, 1);
  assert.equal(seenDepCalls[0]?.minPrice, 1);
  assert.equal(seenDepCalls[0]?.sort, 'merchants_desc');
  assert.equal(resFromDeps.totalClustersAnalyzed, 1);

  const seenRpcCalls: Array<{ fn: string; params: Record<string, unknown> }> =
    [];
  const rpcClient: DealRadarSupabaseClient = {
    rpc: async (fn, params) => {
      seenRpcCalls.push({
        fn,
        params: (params ?? {}) as Record<string, unknown>,
      });
      return { data: [makeMaster()], error: null };
    },
    from: (table) => ({
      select: () => ({
        eq: () => ({
          in: async () => ({ data: [], error: null }),
          limit: async () => ({ data: [], error: null }),
        }),
        in: async () => ({ data: [], error: null }),
        limit: async () => ({
          data:
            table === 'categories'
              ? [{ id: CAT_PHONES_ID, slug: 'smartphones' }]
              : [],
          error: null,
        }),
      }),
    }),
  };
  await getCrossPlatformDealRadar(
    { categorySlug: 'all', limit: 20 },
    { client: rpcClient }
  );
  assert.equal(seenRpcCalls[0]?.fn, 'search_master_products');
  assert.equal(seenRpcCalls[0]?.params?.p_min_price, 1);
  assert.equal(seenRpcCalls[0]?.params?.p_sort, 'merchants_desc');
});

test('DOS/Rate#4115 priceSpreadLeaders enforces cross-platform, distinct-merchant, and comparable SKU variant token guards', () => {
  const macMaxMaster = makeMaster({
    id: '22222222-2222-4222-8222-222222224115',
    slug: 'macbook-pro-m5-max-16-2048gb',
    name: 'MacBook Pro M5 Max 16 2TB',
    brand: 'Apple',
    model: 'MacBook Pro M5 Max 16',
    metadata: { category_slug: 'laptops' },
    specifications: { category_slug: 'laptops' },
  });

  // 1. Self-spread on single platform / same merchant (Di Dong Viet standard vs Di Dong Viet PROLED) is omitted
  const selfSpreadOnly = computeCrossPlatformDealRadarFromData([
    {
      master: macMaxMaster,
      offers: [
        makeOffer('ddv-std', 'didongviet', 104_990_000, null, 8, {
          title: 'MacBook Pro 16 inch M5 Max 2026 36GB/2TB Chính Hãng',
          merchant: {
            id: 'merchant-ddv',
            name: 'Di Động Việt',
            platform: 'didongviet',
            risk_score: 8,
          },
        }),
        makeOffer('ddv-proled', 'didongviet', 130_990_000, null, 8, {
          title: 'Macbook Pro 16 inch PROLED M5 Max 36GB/2TB',
          merchant: {
            id: 'merchant-ddv',
            name: 'Di Động Việt',
            platform: 'didongviet',
            risk_score: 8,
          },
        }),
      ],
    },
  ]);
  assert.equal(selfSpreadOnly.priceSpreadLeaders.length, 0);

  // 2. Same merchant identity across different platform keys (or ASCII vs diacritics) is blocked
  const sameMerchantDifferentPlatform = computeCrossPlatformDealRadarFromData([
    {
      master: macMaxMaster,
      offers: [
        makeOffer('ddv-a', 'didongviet', 104_990_000, null, 8, {
          title: 'MacBook Pro 16 inch M5 Max 36GB/2TB',
          merchant: {
            id: 'merchant-ddv-1',
            name: 'Di Động Việt',
            platform: 'didongviet',
            risk_score: 8,
          },
        }),
        makeOffer('ddv-b', 'shopee', 112_990_000, null, 8, {
          title: 'MacBook Pro 16 inch M5 Max 36GB/2TB',
          merchant: {
            id: 'merchant-ddv-2',
            name: 'Di Dong Viet',
            platform: 'shopee',
            risk_score: 8,
          },
        }),
      ],
    },
  ]);
  assert.equal(sameMerchantDifferentPlatform.priceSpreadLeaders.length, 0);

  // 3. Card 2 & Card 3 from #4115: PROLED vs standard and RAM tier mismatch (24GB vs 48GB) across platforms are blocked
  const proledAndRamConflict = computeCrossPlatformDealRadarFromData([
    {
      master: makeMaster({
        id: '22222222-2222-4222-8222-222222224116',
        slug: 'macbook-pro-m5-pro-14-1024gb',
        name: 'MacBook Pro M5 Pro 14 1TB',
        brand: 'Apple',
        model: 'MacBook Pro M5 Pro 14',
        metadata: { category_slug: 'laptops' },
        specifications: { category_slug: 'laptops' },
      }),
      offers: [
        makeOffer('ddv-24gb-std', 'didongviet', 64_990_000, null, 8, {
          title: 'MacBook Pro 14 inch M5 Pro 2026 24GB/1TB Chính Hãng',
          merchant: {
            id: 'merchant-ddv',
            name: 'Di Động Việt',
            platform: 'didongviet',
            risk_score: 8,
          },
        }),
        makeOffer('tz-48gb-proled', 'topzone', 84_690_000, null, 8, {
          title: 'MacBook Pro PROLED XDR 14 inch M5 Pro 18CPU 20GPU 48GB/1TB',
          merchant: {
            id: 'merchant-tz',
            name: 'TopZone',
            platform: 'topzone',
            risk_score: 8,
          },
        }),
      ],
    },
  ]);
  assert.equal(proledAndRamConflict.priceSpreadLeaders.length, 0);

  // 4. Pure RAM mismatch (both standard display, 24GB/1TB vs 48GB/1TB) is blocked
  const ramOnlyConflict = computeCrossPlatformDealRadarFromData([
    {
      master: macMaxMaster,
      offers: [
        makeOffer('cps-24gb', 'cellphones', 64_990_000, null, 8, {
          title: 'MacBook Pro 14 M5 Pro 24GB 1TB SSD Chính hãng',
          merchant: {
            id: 'merchant-cps',
            name: 'CellphoneS',
            platform: 'cellphones',
            risk_score: 8,
          },
        }),
        makeOffer('fpt-48gb', 'fptshop', 79_990_000, null, 8, {
          title: 'MacBook Pro 14 M5 Pro 48GB 1TB SSD Chính hãng',
          merchant: {
            id: 'merchant-fpt',
            name: 'FPT Shop',
            platform: 'fptshop',
            risk_score: 8,
          },
        }),
      ],
    },
  ]);
  assert.equal(ramOnlyConflict.priceSpreadLeaders.length, 0);

  // 5. Explicit CPU/GPU core mismatch (15CPU 16GPU vs 18CPU 20GPU with same 24GB RAM) is blocked
  const cpuGpuConflict = computeCrossPlatformDealRadarFromData([
    {
      master: macMaxMaster,
      offers: [
        makeOffer('cps-15c16g', 'cellphones', 64_990_000, null, 8, {
          title: 'MacBook Pro 14 inch M5 Pro 15CPU 16GPU 24GB/1TB',
          merchant: {
            id: 'merchant-cps',
            name: 'CellphoneS',
            platform: 'cellphones',
            risk_score: 8,
          },
        }),
        makeOffer('dmx-18c20g', 'dienmayxanh', 71_690_000, null, 8, {
          title: 'MacBook Pro 14 inch M5 Pro 18CPU 20GPU 24GB/1TB',
          merchant: {
            id: 'merchant-dmx',
            name: 'Điện Máy Xanh',
            platform: 'dienmayxanh',
            risk_score: 8,
          },
        }),
      ],
    },
  ]);
  assert.equal(cpuGpuConflict.priceSpreadLeaders.length, 0);

  // 6. Nano-texture vs standard display conflict is blocked
  const nanoTextureConflict = computeCrossPlatformDealRadarFromData([
    {
      master: macMaxMaster,
      offers: [
        makeOffer('cps-std', 'cellphones', 64_990_000, null, 8, {
          title: 'MacBook Pro 14 inch M5 Pro 24GB/1TB',
          merchant: {
            id: 'merchant-cps',
            name: 'CellphoneS',
            platform: 'cellphones',
            risk_score: 8,
          },
        }),
        makeOffer('tz-nano', 'topzone', 69_490_000, null, 8, {
          title: 'MacBook Pro 14 inch M5 Pro Nano-texture 24GB/1TB',
          merchant: {
            id: 'merchant-tz',
            name: 'TopZone',
            platform: 'topzone',
            risk_score: 8,
          },
        }),
      ],
    },
  ]);
  assert.equal(nanoTextureConflict.priceSpreadLeaders.length, 0);

  // 7. Mixed cluster (Card 1 from #4115): skips invalid PROLED vs standard and self-spread pairs,
  // and selects the valid comparable cross-platform pair (DDV standard 104.99M vs TopZone standard 114.69M)
  const mixedClusterRes = computeCrossPlatformDealRadarFromData([
    {
      master: macMaxMaster,
      offers: [
        makeOffer('ddv-std', 'didongviet', 104_990_000, null, 8, {
          title: 'MacBook Pro 16 inch M5 Max 2026 36GB/2TB Chính Hãng',
          merchant: {
            id: 'merchant-ddv',
            name: 'Di Động Việt',
            platform: 'didongviet',
            risk_score: 8,
          },
        }),
        makeOffer('tz-std', 'topzone', 114_690_000, null, 8, {
          title: 'MacBook Pro 16 inch M5 Max 36GB/2TB',
          merchant: {
            id: 'merchant-tz',
            name: 'TopZone',
            platform: 'topzone',
            risk_score: 8,
          },
        }),
        makeOffer('tz-proled', 'topzone', 130_690_000, null, 8, {
          title: 'MacBook Pro PROLED XDR 16 inch M5 Max 18CPU 32GPU 36GB/2TB',
          merchant: {
            id: 'merchant-tz',
            name: 'TopZone',
            platform: 'topzone',
            risk_score: 8,
          },
        }),
        makeOffer('ddv-proled', 'didongviet', 130_990_000, null, 8, {
          title: 'Macbook Pro 16 inch PROLED M5 Max 36GB/2TB',
          merchant: {
            id: 'merchant-ddv',
            name: 'Di Động Việt',
            platform: 'didongviet',
            risk_score: 8,
          },
        }),
      ],
    },
  ]);
  assert.equal(mixedClusterRes.priceSpreadLeaders.length, 1);
  const leader = mixedClusterRes.priceSpreadLeaders[0]!;
  assert.equal(leader.cheapestPlatform, 'didongviet');
  assert.equal(leader.cheapestMerchantName, 'Di Động Việt');
  assert.equal(leader.priciestPlatform, 'topzone');
  assert.equal(leader.priciestMerchantName, 'TopZone');
  assert.equal(leader.minPrice, 104_990_000);
  assert.equal(leader.maxPrice, 114_690_000);
  assert.equal(leader.spreadVnd, 9_700_000);

  // 8. When two comparable PROLED offers across distinct platforms have a wider spread
  // than two comparable standard offers, select the wider PROLED pair
  const widerProledPairRes = computeCrossPlatformDealRadarFromData([
    {
      master: macMaxMaster,
      offers: [
        makeOffer('ddv-std', 'didongviet', 104_990_000, null, 8, {
          title: 'MacBook Pro 16 inch M5 Max 2026 36GB/2TB Chính Hãng',
          merchant: {
            id: 'merchant-ddv',
            name: 'Di Động Việt',
            platform: 'didongviet',
            risk_score: 8,
          },
        }),
        makeOffer('tz-std', 'topzone', 110_000_000, null, 8, {
          title: 'MacBook Pro 16 inch M5 Max 36GB/2TB',
          merchant: {
            id: 'merchant-tz',
            name: 'TopZone',
            platform: 'topzone',
            risk_score: 8,
          },
        }),
        makeOffer('tz-proled', 'topzone', 124_000_000, null, 8, {
          title: 'MacBook Pro PROLED XDR 16 inch M5 Max 36GB/2TB',
          merchant: {
            id: 'merchant-tz',
            name: 'TopZone',
            platform: 'topzone',
            risk_score: 8,
          },
        }),
        makeOffer('ddv-proled', 'didongviet', 136_000_000, null, 8, {
          title: 'Macbook Pro 16 inch PROLED M5 Max 36GB/2TB',
          merchant: {
            id: 'merchant-ddv',
            name: 'Di Động Việt',
            platform: 'didongviet',
            risk_score: 8,
          },
        }),
      ],
    },
  ]);
  assert.equal(widerProledPairRes.priceSpreadLeaders.length, 1);
  const proledLeader = widerProledPairRes.priceSpreadLeaders[0]!;
  assert.equal(proledLeader.cheapestPlatform, 'topzone');
  assert.equal(proledLeader.priciestPlatform, 'didongviet');
  assert.equal(proledLeader.minPrice, 124_000_000);
  assert.equal(proledLeader.maxPrice, 136_000_000);
  assert.equal(proledLeader.spreadVnd, 12_000_000);
});

test('DOS/Rate#4262 priceSpreadLeaders rejects median-band outliers on >= 5 offer clusters and falls back cleanly', () => {
  assert.equal(SPREAD_OUTLIER_MIN_OFFERS, 5);
  assert.equal(SPREAD_OUTLIER_MIN_MEDIAN_RATIO, 0.6);
  assert.equal(SPREAD_OUTLIER_MAX_MEDIAN_RATIO, 1.45);

  const djiMaster = makeMaster({
    id: '22222222-2222-4222-8222-222222224262',
    slug: 'dji-osmo-pocket-4p',
    name: 'DJI Osmo Pocket 4P',
    brand: 'DJI',
    model: 'Osmo Pocket 4P',
    metadata: { category_slug: 'accessories' },
    specifications: { category_slug: 'accessories' },
  });

  // 1. Exact DJI Osmo Pocket 4P 12-offer cluster: 11 offers at 15.99M-16.09M + 1 Lazada outlier at 31.093M (1.93x median)
  const djiOffers: MerchantOffer[] = [
    makeOffer('dji-pv', 'phongvu', 15_990_000, null, 8, {
      merchant: {
        id: 'merchant-pv',
        name: 'Phong Vũ',
        platform: 'phongvu',
        risk_score: 8,
      },
    }),
    makeOffer('dji-hh-1', 'hoanghamobile', 16_090_000, null, 8, {
      merchant: {
        id: 'merchant-hh',
        name: 'Hoàng Hà Mobile',
        platform: 'hoanghamobile',
        risk_score: 8,
      },
    }),
    makeOffer('dji-cps-1', 'cellphones', 16_090_000, null, 8, {
      merchant: {
        id: 'merchant-cps',
        name: 'CellphoneS',
        platform: 'cellphones',
        risk_score: 8,
      },
    }),
    makeOffer('dji-fpt-1', 'fptshop', 16_090_000, null, 8, {
      merchant: {
        id: 'merchant-fpt',
        name: 'FPT Shop',
        platform: 'fptshop',
        risk_score: 8,
      },
    }),
    makeOffer('dji-ddv-1', 'didongviet', 16_090_000, null, 8, {
      merchant: {
        id: 'merchant-ddv',
        name: 'Di Động Việt',
        platform: 'didongviet',
        risk_score: 8,
      },
    }),
    makeOffer('dji-tgdd-1', 'tgdd', 16_090_000, null, 8, {
      merchant: {
        id: 'merchant-tgdd',
        name: 'Thế Giới Di Động',
        platform: 'tgdd',
        risk_score: 8,
      },
    }),
    makeOffer('dji-shp-1', 'shopee', 16_090_000, null, 8, {
      merchant: {
        id: 'merchant-shp-1',
        name: 'DJI Official Store',
        platform: 'shopee',
        risk_score: 8,
      },
    }),
    makeOffer('dji-shp-2', 'shopee', 16_090_000, null, 8, {
      merchant: {
        id: 'merchant-shp-2',
        name: 'TechPro Mall',
        platform: 'shopee',
        risk_score: 8,
      },
    }),
    makeOffer('dji-tiki-1', 'tiki', 16_090_000, null, 8, {
      merchant: {
        id: 'merchant-tiki',
        name: 'Tiki Trading',
        platform: 'tiki',
        risk_score: 8,
      },
    }),
    makeOffer('dji-pv-2', 'phongvu', 16_090_000, null, 8, {
      merchant: {
        id: 'merchant-pv-2',
        name: 'Phong Vũ Pro',
        platform: 'phongvu',
        risk_score: 8,
      },
    }),
    makeOffer('dji-dmx-1', 'dienmayxanh', 16_090_000, null, 8, {
      merchant: {
        id: 'merchant-dmx',
        name: 'Điện Máy Xanh',
        platform: 'dienmayxanh',
        risk_score: 8,
      },
    }),
    makeOffer('dji-lzd-outlier', 'lazada', 31_093_000, null, 12, {
      merchant: {
        id: 'merchant-lzd-outlier',
        name: 'Lazada Odd Bundle',
        platform: 'lazada',
        risk_score: 12,
      },
    }),
  ];

  const djiRes = computeCrossPlatformDealRadarFromData([
    { master: djiMaster, offers: djiOffers },
  ]);
  assert.equal(djiRes.priceSpreadLeaders.length, 1);
  const djiLeader = djiRes.priceSpreadLeaders[0]!;
  assert.equal(djiLeader.medianPrice, 16_090_000);
  assert.equal(djiLeader.offerCount, 12);
  // 10 distinct platforms in cluster, but lazada only has the 1.93x excluded outlier -> 9 in-band platforms (DOS/Rate#4271)
  assert.equal(djiLeader.platformCount, 9);
  assert.equal(djiLeader.cheapestPlatform, 'phongvu');
  assert.equal(djiLeader.minPrice, 15_990_000);
  assert.equal(djiLeader.maxPrice, 16_090_000);
  assert.notEqual(djiLeader.priciestPlatform, 'lazada');
  assert.equal(djiLeader.spreadVnd, 100_000);
  assert.equal(djiLeader.spreadPct, 0.6);

  // When a platform has BOTH an in-band offer and an outlier offer, it remains counted in platformCount
  const djiMixedLazadaRes = computeCrossPlatformDealRadarFromData([
    {
      master: djiMaster,
      offers: [
        ...djiOffers,
        makeOffer('dji-lzd-inband', 'lazada', 16_090_000, null, 8, {
          merchant: {
            id: 'merchant-lzd-inband',
            name: 'Lazada Official Store',
            platform: 'lazada',
            risk_score: 8,
          },
        }),
      ],
    },
  ]);
  assert.equal(djiMixedLazadaRes.priceSpreadLeaders.length, 1);
  assert.equal(djiMixedLazadaRes.priceSpreadLeaders[0]?.offerCount, 13);
  assert.equal(djiMixedLazadaRes.priceSpreadLeaders[0]?.platformCount, 10);
  assert.equal(djiMixedLazadaRes.priceSpreadLeaders[0]?.maxPrice, 16_090_000);

  // When filtered to lazada, the only lazada listing is an outlier so no spread is fabricated
  const djiLazadaRes = computeCrossPlatformDealRadarFromData(
    [{ master: djiMaster, offers: djiOffers }],
    { platform: 'lazada' }
  );
  assert.equal(djiLazadaRes.priceSpreadLeaders.length, 0);

  // 2. Exact Apple iPhone Air 256GB 11-offer cluster: 10 offers at 22.99M-26.99M (median 23.39M) + 1 Shopee outlier at 34.999M (1.496x)
  const iphoneAirMaster = makeMaster({
    id: '22222222-2222-4222-8222-222222224263',
    slug: 'apple-iphone-air-256gb',
    name: 'Apple iPhone Air 256GB',
    brand: 'Apple',
    model: 'iPhone Air',
    metadata: { category_slug: 'smartphones' },
    specifications: { category_slug: 'smartphones' },
  });
  const iphoneAirOffers: MerchantOffer[] = [
    makeOffer('air-1', 'didongviet', 22_990_000, null, 8),
    makeOffer('air-2', 'hoanghamobile', 23_090_000, null, 8),
    makeOffer('air-3', 'cellphones', 23_190_000, null, 8),
    makeOffer('air-4', 'fptshop', 23_290_000, null, 8),
    makeOffer('air-5', 'tgdd', 23_350_000, null, 8),
    makeOffer('air-6', 'topzone', 23_390_000, null, 8),
    makeOffer('air-7', 'phongvu', 23_990_000, null, 8),
    makeOffer('air-8', 'tiki', 24_990_000, null, 8),
    makeOffer('air-9', 'dienmayxanh', 25_990_000, null, 8),
    makeOffer('air-10', 'lazada', 26_990_000, null, 8),
    makeOffer('air-11-outlier', 'shopee', 34_999_000, null, 12),
  ];

  const iphoneAirRes = computeCrossPlatformDealRadarFromData([
    { master: iphoneAirMaster, offers: iphoneAirOffers },
  ]);
  assert.equal(iphoneAirRes.priceSpreadLeaders.length, 1);
  const airLeader = iphoneAirRes.priceSpreadLeaders[0]!;
  assert.equal(airLeader.medianPrice, 23_390_000);
  assert.equal(airLeader.offerCount, 11);
  assert.equal(airLeader.platformCount, 10);
  assert.equal(airLeader.cheapestPlatform, 'didongviet');
  assert.equal(airLeader.priciestPlatform, 'lazada');
  assert.equal(airLeader.minPrice, 22_990_000);
  assert.equal(airLeader.maxPrice, 26_990_000);
  assert.equal(airLeader.spreadVnd, 4_000_000);
  assert.equal(airLeader.spreadPct, 17.4);

  // 3. Low-side bait/outlier (< 0.6x median on >= 5 offers, while >= 0.4x so it passes plausibleOffers)
  const lowOutlierRes = computeCrossPlatformDealRadarFromData([
    {
      master: makeMaster({
        id: '22222222-2222-4222-8222-222222224264',
        slug: 'low-outlier-phone',
      }),
      offers: [
        makeOffer('low-bait', 'shopee', 10_000_000, null, 15), // 0.5x median 20M
        makeOffer('low-pv', 'phongvu', 19_500_000, null, 8),
        makeOffer('low-hh', 'hoanghamobile', 20_000_000, null, 8),
        makeOffer('low-cps', 'cellphones', 20_500_000, null, 8),
        makeOffer('low-fpt', 'fptshop', 22_000_000, null, 8),
      ],
    },
  ]);
  assert.equal(lowOutlierRes.priceSpreadLeaders.length, 1);
  const lowLeader = lowOutlierRes.priceSpreadLeaders[0]!;
  assert.equal(lowLeader.medianPrice, 20_000_000);
  assert.equal(lowLeader.offerCount, 5);
  assert.equal(lowLeader.platformCount, 4);
  assert.equal(lowLeader.cheapestPlatform, 'phongvu');
  assert.equal(lowLeader.priciestPlatform, 'fptshop');
  assert.equal(lowLeader.minPrice, 19_500_000);
  assert.equal(lowLeader.maxPrice, 22_000_000);
  assert.equal(lowLeader.spreadVnd, 2_500_000);

  // 4. Exact inclusive band boundaries (0.6x and 1.45x are kept; 1 VND outside is rejected)
  const exactBoundaryRes = computeCrossPlatformDealRadarFromData([
    {
      master: makeMaster({
        id: '22222222-2222-4222-8222-222222224265',
        slug: 'exact-band-boundary',
      }),
      offers: [
        makeOffer('b-low', 'shopee', 12_000_000, null, 8), // exact 0.6x
        makeOffer('b-mid-1', 'phongvu', 19_000_000, null, 8),
        makeOffer('b-mid-2', 'hoanghamobile', 20_000_000, null, 8),
        makeOffer('b-mid-3', 'cellphones', 21_000_000, null, 8),
        makeOffer('b-high', 'lazada', 29_000_000, null, 8), // exact 1.45x
      ],
    },
  ]);
  assert.equal(exactBoundaryRes.priceSpreadLeaders.length, 1);
  assert.equal(exactBoundaryRes.priceSpreadLeaders[0]?.offerCount, 5);
  assert.equal(exactBoundaryRes.priceSpreadLeaders[0]?.platformCount, 5);
  assert.equal(exactBoundaryRes.priceSpreadLeaders[0]?.minPrice, 12_000_000);
  assert.equal(exactBoundaryRes.priceSpreadLeaders[0]?.maxPrice, 29_000_000);

  // Integer-safe boundary check: 1_150_000 * 1.45 has float drift (1667499.9999999998),
  // but exact 145% (1_667_500) must remain in-band.
  const floatDriftBoundaryRes = computeCrossPlatformDealRadarFromData([
    {
      master: makeMaster({
        id: '22222222-2222-4222-8222-222222224270',
        slug: 'float-drift-band-boundary',
      }),
      offers: [
        makeOffer('fd-low', 'shopee', 690_000, null, 8), // exact 60% of 1_150_000
        makeOffer('fd-mid-1', 'phongvu', 1_100_000, null, 8),
        makeOffer('fd-mid-2', 'hoanghamobile', 1_150_000, null, 8),
        makeOffer('fd-mid-3', 'cellphones', 1_200_000, null, 8),
        makeOffer('fd-high', 'lazada', 1_667_500, null, 8), // exact 145% of 1_150_000
      ],
    },
  ]);
  assert.equal(floatDriftBoundaryRes.priceSpreadLeaders.length, 1);
  assert.equal(floatDriftBoundaryRes.priceSpreadLeaders[0]?.minPrice, 690_000);
  assert.equal(
    floatDriftBoundaryRes.priceSpreadLeaders[0]?.maxPrice,
    1_667_500
  );

  const justOutsideBoundaryRes = computeCrossPlatformDealRadarFromData([
    {
      master: makeMaster({
        id: '22222222-2222-4222-8222-222222224266',
        slug: 'just-outside-band-boundary',
      }),
      offers: [
        makeOffer('o-low', 'shopee', 11_999_999, null, 8), // < 0.6x
        makeOffer('o-mid-1', 'phongvu', 19_000_000, null, 8),
        makeOffer('o-mid-2', 'hoanghamobile', 20_000_000, null, 8),
        makeOffer('o-mid-3', 'cellphones', 21_000_000, null, 8),
        makeOffer('o-high', 'lazada', 29_000_001, null, 8), // > 1.45x
      ],
    },
  ]);
  assert.equal(justOutsideBoundaryRes.priceSpreadLeaders.length, 1);
  assert.equal(justOutsideBoundaryRes.priceSpreadLeaders[0]?.offerCount, 5);
  assert.equal(justOutsideBoundaryRes.priceSpreadLeaders[0]?.platformCount, 3);
  assert.equal(
    justOutsideBoundaryRes.priceSpreadLeaders[0]?.minPrice,
    19_000_000
  );
  assert.equal(
    justOutsideBoundaryRes.priceSpreadLeaders[0]?.maxPrice,
    21_000_000
  );

  // 5. Small cluster (< 5 offers, e.g. 4 offers): band guard must NOT falsely suppress small clusters
  const smallCluster4Res = computeCrossPlatformDealRadarFromData([
    {
      master: makeMaster({
        id: '22222222-2222-4222-8222-222222224267',
        slug: 'small-cluster-4-offers',
      }),
      offers: [
        makeOffer('sm-1', 'phongvu', 15_990_000, null, 8),
        makeOffer('sm-2', 'hoanghamobile', 16_090_000, null, 8),
        makeOffer('sm-3', 'cellphones', 16_090_000, null, 8),
        makeOffer('sm-4', 'lazada', 31_093_000, null, 8),
      ],
    },
  ]);
  assert.equal(smallCluster4Res.priceSpreadLeaders.length, 1);
  assert.equal(smallCluster4Res.priceSpreadLeaders[0]?.offerCount, 4);
  assert.equal(smallCluster4Res.priceSpreadLeaders[0]?.platformCount, 4);
  assert.equal(smallCluster4Res.priceSpreadLeaders[0]?.minPrice, 15_990_000);
  assert.equal(smallCluster4Res.priceSpreadLeaders[0]?.maxPrice, 31_093_000);

  // 6a. All-outlier fallback: only 1 offer inside band returns null cleanly (no spread leader)
  const singleInBandRes = computeCrossPlatformDealRadarFromData([
    {
      master: makeMaster({
        id: '22222222-2222-4222-8222-222222224268',
        slug: 'all-outlier-single-in-band',
      }),
      offers: [
        makeOffer('ao-1', 'shopee', 1_000_000, null, 8),
        makeOffer('ao-2', 'lazada', 1_100_000, null, 8),
        makeOffer('ao-3', 'phongvu', 2_000_000, null, 8), // median = 2M, band = [1.2M, 2.9M]
        makeOffer('ao-4', 'cellphones', 3_500_000, null, 8),
        makeOffer('ao-5', 'fptshop', 4_000_000, null, 8),
      ],
    },
  ]);
  assert.equal(singleInBandRes.priceSpreadLeaders.length, 0);

  // 6b. In-band offers all on the same platform while cross-platform offers are outliers -> returns null cleanly
  const samePlatformInBandOnlyRes = computeCrossPlatformDealRadarFromData([
    {
      master: makeMaster({
        id: '22222222-2222-4222-8222-222222224269',
        slug: 'same-platform-in-band-only',
      }),
      offers: [
        makeOffer('sp-1', 'lazada', 10_000_000, null, 8), // < 0.6x median 20M
        makeOffer('sp-2', 'shopee', 19_500_000, null, 8),
        makeOffer('sp-3', 'shopee', 20_000_000, null, 8),
        makeOffer('sp-4', 'shopee', 20_500_000, null, 8),
        makeOffer('sp-5', 'tiki', 35_000_000, null, 8), // > 1.45x median 20M
      ],
    },
  ]);
  assert.equal(samePlatformInBandOnlyRes.priceSpreadLeaders.length, 0);
});

test('DOS/Rate#4818 enforces seller-evidence gate on deep-discount outliers and excludes activated/non-new titles across Deal Radar, spreads, and market stats', async () => {
  assert.equal(DEEP_DISCOUNT_EVIDENCE_THRESHOLD_PCT, 15);
  assert.equal(MIN_DEEP_DISCOUNT_SELLER_FOLLOWERS, 500);
  assert.equal(MIN_DEEP_DISCOUNT_STRONG_RATINGS, 10);
  assert.equal(MIN_DEEP_DISCOUNT_MERCHANT_REVIEWS, 10);

  const s25Master = makeMaster({
    id: '22222222-2222-4222-8222-222222224818',
    slug: 'samsung-galaxy-s25-ultra-256gb',
    name: 'Samsung Galaxy S25 Ultra 256GB',
    brand: 'Samsung',
    model: 'Galaxy S25 Ultra',
    min_price: 18_000_000,
    max_price: 33_990_000,
    merchant_count: 6,
    metadata: { category_slug: 'smartphones' },
    specifications: { category_slug: 'smartphones' },
  });

  const makeChainOffer = (
    id: string,
    platform: string,
    name: string,
    price: number,
    overrides: Record<string, unknown> = {}
  ) =>
    makeOffer(id, platform, price, null, 8, {
      title: 'Samsung Galaxy S25 Ultra 12GB 256GB Chính Hãng',
      rating_count: 50,
      merchant: {
        id: `m-${id}`,
        name,
        platform,
        is_official: true,
        follower_count: 0,
        risk_score: 8,
        dosafe_risk_score: 5,
        review_risk_score: 8,
        review_risk_breakdown: { total_reviews: 200 },
      },
      ...overrides,
    });

  const baselineChainOffers: MerchantOffer[] = [
    makeChainOffer('hh', 'hoangha', 'Hoàng Hà Mobile', 23_990_000),
    makeChainOffer('cb', 'clickbuy', 'Clickbuy', 24_790_000),
    makeChainOffer('cps', 'cellphones', 'CellphoneS', 25_490_000),
    makeChainOffer('fpt', 'fptshop', 'FPT Shop', 27_490_000),
    makeChainOffer('tgdd', 'tgdd', 'Thế Giới Di Động', 27_710_000),
    makeOffer('lzd-high', 'lazada', 33_990_000, null, 13, {
      title: 'Samsung Galaxy S25 Ultra 256GB',
      rating_count: 0,
      merchant: {
        id: 'm-lzd-high',
        name: 'Lazada High Store',
        platform: 'lazada',
        is_official: false,
        follower_count: 0,
        risk_score: 13,
        dosafe_risk_score: null,
        review_risk_score: 13,
        review_risk_breakdown: { total_reviews: 0 },
      },
    }),
  ];

  // 1. Seller-evidence gate alone (clean title, 4 followers, 0 ratings, 0 analyzed reviews, -29.4% below median):
  // tech_lab must NOT enter genuineDeals or anchor priceSpreadLeaders.
  const techLabCleanTitle = makeOffer(
    'tech-lab-clean',
    'shopee',
    18_000_000,
    null,
    13,
    {
      title: 'Điện thoại Samsung Galaxy S25 Ultra 12/256GB - Hàng Chính Hãng',
      rating_count: 0,
      merchant: {
        id: 'm-tech-lab',
        name: 'tech_lab',
        platform: 'shopee',
        is_official: false,
        follower_count: 4,
        risk_score: 13,
        dosafe_risk_score: null,
        review_risk_score: 13,
        review_risk_breakdown: { total_reviews: 0 },
      },
    }
  );
  assert.equal(hasDeepDiscountSellerEvidence(techLabCleanTitle), false);

  const unprovenRadar = computeCrossPlatformDealRadarFromData([
    { master: s25Master, offers: [techLabCleanTitle, ...baselineChainOffers] },
  ]);
  assert.equal(
    unprovenRadar.genuineDeals.some((d) => d.merchantName === 'tech_lab'),
    false,
    '4-follower 0-rating non-official deep-discount shop must not enter genuineDeals'
  );
  assert.equal(
    unprovenRadar.genuineDeals[0]?.merchantName,
    'Hoàng Hà Mobile',
    'next qualified official store takes genuineDeals cleanly'
  );
  assert.equal(
    unprovenRadar.priceSpreadLeaders[0]?.cheapestMerchantName,
    'Hoàng Hà Mobile',
    'unproven deep-discount outlier must not anchor priceSpreadLeaders'
  );
  assert.equal(unprovenRadar.priceSpreadLeaders[0]?.minPrice, 23_990_000);

  // Follower-only shop with 0 ratings & 0 analyzed reviews and low-follower shop with only 3 ratings are also blocked.
  for (const weakShop of [
    makeOffer('follower-only', 'shopee', 18_000_000, null, 10, {
      title: 'Samsung Galaxy S25 Ultra 256GB',
      rating_count: 0,
      merchant: {
        id: 'm-follower-only',
        name: 'Follower Only Shop',
        platform: 'shopee',
        is_official: false,
        follower_count: 2_000,
        risk_score: 10,
        dosafe_risk_score: 5,
        review_risk_score: 10,
        review_risk_breakdown: { total_reviews: 0 },
      },
    }),
    makeOffer('tiny-shop', 'shopee', 18_000_000, null, 10, {
      title: 'Samsung Galaxy S25 Ultra 256GB',
      rating_count: 3,
      merchant: {
        id: 'm-tiny',
        name: 'Tiny Shop',
        platform: 'shopee',
        is_official: false,
        follower_count: 50,
        risk_score: 10,
        dosafe_risk_score: 5,
        review_risk_score: 10,
        review_risk_breakdown: { total_reviews: 0 },
      },
    }),
  ]) {
    assert.equal(hasDeepDiscountSellerEvidence(weakShop), false);
    const res = computeCrossPlatformDealRadarFromData([
      { master: s25Master, offers: [weakShop, ...baselineChainOffers] },
    ]);
    assert.equal(
      res.genuineDeals.some((d) => d.merchantName === weakShop.merchant.name),
      false
    );
    assert.notEqual(
      res.priceSpreadLeaders[0]?.cheapestMerchantName,
      weakShop.merchant.name
    );
  }

  // 2. Qualified deep-discount sellers: official store (0 followers/0 ratings),
  // established non-official Shopee shop (follower_count >= 500 + rating_count >= 1),
  // and established non-official Tiki shop (rating_count >= 10 or analyzed reviews >= 10).
  const qualifiedSellers: MerchantOffer[] = [
    makeOffer('official-deep', 'shopee', 18_500_000, null, 8, {
      title: 'Samsung Galaxy S25 Ultra 256GB Chính Hãng',
      rating_count: 0,
      merchant: {
        id: 'm-official-deep',
        name: 'Samsung Official Mall',
        platform: 'shopee',
        is_official: true,
        follower_count: 0,
        risk_score: 8,
        dosafe_risk_score: 5,
        review_risk_score: 8,
        review_risk_breakdown: { total_reviews: 0 },
      },
    }),
    makeOffer('est-shopee', 'shopee', 18_500_000, null, 10, {
      title: 'Samsung Galaxy S25 Ultra 256GB Chính Hãng',
      rating_count: 5,
      merchant: {
        id: 'm-est-shopee',
        name: 'Established Shopee Retailer',
        platform: 'shopee',
        is_official: false,
        follower_count: 1_500,
        risk_score: 10,
        dosafe_risk_score: 5,
        review_risk_score: 10,
        review_risk_breakdown: { total_reviews: 0 },
      },
    }),
    makeOffer('est-tiki-ratings', 'tiki', 18_500_000, null, 10, {
      title: 'Samsung Galaxy S25 Ultra 256GB Chính Hãng',
      rating_count: 15,
      merchant: {
        id: 'm-est-tiki-r',
        name: 'Established Tiki Seller',
        platform: 'tiki',
        is_official: false,
        follower_count: 0,
        risk_score: 10,
        dosafe_risk_score: 5,
        review_risk_score: 10,
        review_risk_breakdown: { total_reviews: 0 },
      },
    }),
    makeOffer('est-tiki-reviews', 'tiki', 18_500_000, null, 10, {
      title: 'Samsung Galaxy S25 Ultra 256GB Chính Hãng',
      rating_count: 0,
      merchant: {
        id: 'm-est-tiki-rev',
        name: 'Established Reviewed Seller',
        platform: 'tiki',
        is_official: false,
        follower_count: 0,
        risk_score: 10,
        dosafe_risk_score: 5,
        review_risk_score: 10,
        review_risk_breakdown: { total_reviews: 20 },
      },
    }),
  ];

  for (const seller of qualifiedSellers) {
    assert.equal(hasDeepDiscountSellerEvidence(seller), true);
    const res = computeCrossPlatformDealRadarFromData([
      { master: s25Master, offers: [seller, ...baselineChainOffers] },
    ]);
    assert.equal(
      res.genuineDeals[0]?.merchantName,
      seller.merchant.name,
      `${seller.merchant.name} must qualify for genuineDeals`
    );
    assert.equal(
      res.priceSpreadLeaders[0]?.cheapestMerchantName,
      seller.merchant.name,
      `${seller.merchant.name} must qualify for priceSpreadLeaders`
    );
  }

  // 3. Defense-in-depth activated / non-new title guard: EVEN an official store
  // with activated wording is excluded from Deal Radar, product radar badge,
  // market stats ("from" price), and product-page spread audit.
  for (const activatedTitle of [
    '(kích t12) Điện thoại Samsung Galaxy S25 Ultra 12/256GB - Hàng Chính Hãng',
    'Samsung Galaxy S25 Ultra 256GB kích hoạt t10',
    'Samsung Galaxy S25 Ultra 256GB đã kích hoạt',
    'Samsung Galaxy S25 Ultra 256GB máy kích',
    'Samsung Galaxy S25 Ultra 256GB active online',
  ]) {
    const activatedOffer = makeChainOffer(
      'activated-official',
      'shopee',
      'Official Activated Listing',
      18_000_000,
      { title: activatedTitle }
    );
    assert.equal(isOfferNonNew(activatedOffer), true);

    const radar = computeCrossPlatformDealRadarFromData([
      { master: s25Master, offers: [activatedOffer, ...baselineChainOffers] },
    ]);
    assert.equal(
      radar.genuineDeals.some(
        (d) => d.merchantName === 'Official Activated Listing'
      ),
      false,
      `activated title must be excluded from genuineDeals: ${activatedTitle}`
    );
    assert.equal(
      radar.priceSpreadLeaders[0]?.minPrice,
      23_990_000,
      `activated title must not set spread minPrice: ${activatedTitle}`
    );
    const signal = computeProductRadarSignal(s25Master, [
      activatedOffer,
      ...baselineChainOffers,
    ]);
    assert.notEqual(signal.genuineDeal?.priceCurrent, 18_000_000);

    const stats = freshMarketStats(productMarketStats(s25Master), [
      activatedOffer,
      ...baselineChainOffers,
    ]);
    assert.equal(
      stats.minPrice,
      23_990_000,
      `freshMarketStats must exclude activated title from lowest price: ${activatedTitle}`
    );

    const spreadAudit = computeOffersPriceSpreadAudit([
      activatedOffer,
      ...baselineChainOffers,
    ]);
    assert.equal(
      spreadAudit?.cheapest.price_current,
      23_990_000,
      `ProductOffersExplorer spread audit must exclude activated title: ${activatedTitle}`
    );
  }

  // 4. Negative controls: activation promo incentives & parenthetical software
  // licenses are NEVER falsely excluded from Deal Radar or market stats.
  for (const newPromoTitle of [
    'iPhone 16 128GB - Kích hoạt tháng 12, tặng Care+',
    'iPhone 16 128GB - Kích hoạt tháng 12 giảm 500K',
    'MacBook Air M1 256GB cài sẵn Office bản quyền (đã kích hoạt)',
  ]) {
    const promoOffer = makeChainOffer(
      'new-promo-offer',
      'shopee',
      'New Promo Mall',
      18_500_000,
      { title: newPromoTitle }
    );
    assert.equal(isOfferNonNew(promoOffer), false);
    const radar = computeCrossPlatformDealRadarFromData([
      { master: s25Master, offers: [promoOffer, ...baselineChainOffers] },
    ]);
    assert.equal(
      radar.genuineDeals[0]?.merchantName,
      'New Promo Mall',
      `legitimate new promo/software title must remain eligible: ${newPromoTitle}`
    );
  }

  // 5. Client-backed getCrossPlatformDealRadar hydrates follower_count + rating_count
  // from merchants + v_products_with_merchant_trust so unproven deep-discount shops
  // are blocked while established shops qualify.
  const buildClientForEvidence = (
    followerCount: number,
    ratingCount: number
  ): DealRadarSupabaseClient => ({
    rpc: async (fn: string) =>
      fn === 'search_master_products'
        ? { data: [s25Master], error: null }
        : { data: [], error: null },
    from: (table: string) => {
      const payload = () => {
        if (table === 'categories') {
          return {
            data: [{ id: CAT_PHONES_ID, slug: 'smartphones' }],
            error: null,
          };
        }
        if (table === 'v_products_with_merchant_trust') {
          return {
            data: [
              {
                id: 'c-shopee-lead',
                cluster_id: s25Master.id,
                merchant_id: 'm-client-lead',
                platform: 'shopee',
                title: 'Samsung Galaxy S25 Ultra 256GB Chính Hãng',
                price_current: 18_000_000,
                price_original: 25_000_000,
                rating_count: ratingCount,
                url: 'https://shopee.vn/product/1/4818',
                merchant_name: 'Client Shopee Seller',
                merchant_is_official: false,
                threat_source: 'dosafe',
                dosafe_risk_score: 5,
                review_risk_score: 10,
                review_risk_breakdown: { total_reviews: 0 },
              },
              {
                id: 'c-peer-1',
                cluster_id: s25Master.id,
                merchant_id: 'm-client-peer-1',
                platform: 'hoangha',
                title: 'Samsung Galaxy S25 Ultra 256GB',
                price_current: 23_990_000,
                price_original: null,
                rating_count: 50,
                url: 'https://hoanghamobile.com/p/s25u',
                merchant_name: 'Hoàng Hà Mobile',
                merchant_is_official: true,
                threat_source: 'dosafe',
                dosafe_risk_score: 5,
                review_risk_score: 5,
                review_risk_breakdown: { total_reviews: 100 },
              },
              {
                id: 'c-peer-2',
                cluster_id: s25Master.id,
                merchant_id: 'm-client-peer-2',
                platform: 'cellphones',
                title: 'Samsung Galaxy S25 Ultra 256GB',
                price_current: 25_490_000,
                price_original: null,
                rating_count: 50,
                url: 'https://cellphones.com.vn/p/s25u',
                merchant_name: 'CellphoneS',
                merchant_is_official: true,
                threat_source: 'dosafe',
                dosafe_risk_score: 5,
                review_risk_score: 5,
                review_risk_breakdown: { total_reviews: 100 },
              },
              {
                id: 'c-peer-3',
                cluster_id: s25Master.id,
                merchant_id: 'm-client-peer-3',
                platform: 'tgdd',
                title: 'Samsung Galaxy S25 Ultra 256GB',
                price_current: 27_710_000,
                price_original: null,
                rating_count: 50,
                url: 'https://thegioididong.com/p/s25u',
                merchant_name: 'Thế Giới Di Động',
                merchant_is_official: true,
                threat_source: 'dosafe',
                dosafe_risk_score: 5,
                review_risk_score: 5,
                review_risk_breakdown: { total_reviews: 100 },
              },
            ],
            error: null,
          };
        }
        if (table === 'merchants') {
          return {
            data: [
              {
                id: 'm-client-lead',
                follower_count: followerCount,
                metadata: {},
              },
            ],
            error: null,
          };
        }
        return { data: [], error: null };
      };
      const chain: Record<string, unknown> = {
        select: () => chain,
        eq: () => chain,
        in: () => chain,
        order: () => chain,
        limit: () => chain,
        then: (
          onFulfilled?: (v: unknown) => unknown,
          onRejected?: (e: unknown) => unknown
        ) => Promise.resolve(payload()).then(onFulfilled, onRejected),
      };
      return chain;
    },
  });

  const clientUnprovenRes = await getCrossPlatformDealRadar(
    { limit: 10 },
    { client: buildClientForEvidence(4, 0) }
  );
  assert.equal(
    clientUnprovenRes.genuineDeals.some(
      (d) => d.merchantName === 'Client Shopee Seller'
    ),
    false,
    'client-backed Deal Radar must block 4-follower 0-rating deep-discount shop'
  );
  assert.equal(
    clientUnprovenRes.genuineDeals[0]?.merchantName,
    'Hoàng Hà Mobile',
    'real lowest evidenced offer must still be surfaced as the best deal'
  );
  assert.equal(
    clientUnprovenRes.genuineDeals[0]?.marketMinPrice,
    23_990_000,
    'unproven deep-discount outlier must not pin marketMinPrice below the real evidenced floor'
  );
  assert.equal(
    clientUnprovenRes.genuineDeals[0]?.verdict,
    'genuine_all_time_low',
    'evidenced lowest offer must keep genuine_all_time_low when an unproven outlier is blocked'
  );
  assert.equal(
    clientUnprovenRes.priceSpreadLeaders[0]?.cheapestMerchantName,
    'Hoàng Hà Mobile'
  );

  // Strict boolean is_official coercion: string "false" must NOT bypass evidence gate.
  const stringOfficialRadar = computeCrossPlatformDealRadarFromData(
    [
      {
        master: s25Master,
        offers: [
          {
            ...makeOffer('o-str-official', 'shopee', 18_000_000, null, 0),
            title: 'Samsung Galaxy S25 Ultra 256GB Chính Hãng',
            rating_count: 0,
            merchant: {
              ...makeOffer('o-str-official', 'shopee', 18_000_000, null, 0)
                .merchant,
              name: 'Spoofed Official',
              is_official: 'false' as unknown as boolean,
              follower_count: 4,
              review_risk_breakdown: { total_reviews: 0 },
            },
          },
          makeOffer('o-s-hh', 'hoangha', 23_990_000, null, 5),
          makeOffer('o-s-cps', 'cellphones', 25_490_000, null, 5),
          makeOffer('o-s-tgdd', 'tgdd', 27_710_000, null, 5),
        ],
      },
    ],
    {
      itemLinks: { get: () => null } as never,
      categorySlugById: new Map([[CAT_PHONES_ID, 'smartphones']]),
    }
  );
  assert.equal(
    stringOfficialRadar.genuineDeals[0]?.merchantName,
    'HOANGHA Seller o-s-hh'
  );

  // Activated marker past 300-char prefix must still be dropped in normalizeOfferRecord.
  const longPrefixTitle = `${'Samsung Galaxy S25 Ultra 5G Chính Hãng '.repeat(9)}(kích t12)`;
  assert.ok(longPrefixTitle.length > 300);
  const longTitleRadar = computeCrossPlatformDealRadarFromData(
    [
      {
        master: s25Master,
        offers: [
          {
            ...makeOffer('o-long-act', 'shopee', 18_000_000, null, 0),
            title: longPrefixTitle,
          },
          makeOffer('o-l-hh', 'hoangha', 23_990_000, null, 5),
          makeOffer('o-l-cps', 'cellphones', 25_490_000, null, 5),
        ],
      },
    ],
    {
      itemLinks: { get: () => null } as never,
      categorySlugById: new Map([[CAT_PHONES_ID, 'smartphones']]),
    }
  );
  assert.equal(longTitleRadar.totalOffersAnalyzed, 2);
  assert.equal(
    longTitleRadar.genuineDeals[0]?.merchantName,
    'HOANGHA Seller o-l-hh'
  );

  // Schema.org JSON-LD and URL inspection fallback must exclude activated offers
  // while preserving explicit shop matches on inspection.
  const baseAct = makeOffer('o-jsonld-act', 'shopee', 18_000_000, null, 5);
  const activatedOffer: MerchantOffer = {
    ...baseAct,
    title:
      '(kích t12) Điện thoại Samsung Galaxy S25 Ultra 12/256GB - Hàng Chính Hãng',
    merchant: {
      ...baseAct.merchant,
      id: 'merchant-tech-lab',
      name: 'tech_lab',
      is_official: false,
    },
  };
  const baseNew = makeOffer('o-jsonld-new', 'hoangha', 23_990_000, null, 5);
  const newOffer: MerchantOffer = {
    ...baseNew,
    title: 'Samsung Galaxy S25 Ultra 12GB/256GB Chính Hãng',
    merchant: {
      ...baseNew.merchant,
      id: 'merchant-hoangha',
      name: 'Hoàng Hà Mobile',
      is_official: true,
    },
  };
  const jsonLdOffers = sanitizeJsonLdOffers([activatedOffer, newOffer], true);
  assert.equal(jsonLdOffers.length, 1);
  assert.equal(jsonLdOffers[0]?.price, 23_990_000);

  const genericInspect = selectOfferForUrlInspection(
    [activatedOffer, newOffer],
    null
  );
  assert.equal(genericInspect?.id, 'o-jsonld-new');
  const explicitShopInspect = selectOfferForUrlInspection(
    [activatedOffer, newOffer],
    { id: 'merchant-tech-lab', platform_shop_id: 'merchant-tech-lab' }
  );
  assert.equal(explicitShopInspect?.id, 'o-jsonld-act');

  // Watchlist best_offer and current_min_price must exclude activated listings.
  const watchlistBest = selectBestOfferFromListings([activatedOffer, newOffer]);
  assert.equal(watchlistBest.bestOffer?.id, 'o-jsonld-new');
  assert.equal(watchlistBest.bestOffer?.price, 23_990_000);
  const watchlistBounds = resolveWatchlistMasterPriceBounds(
    { min_price: 18_000_000, max_price: 25_490_000 },
    watchlistBest.bestOffer?.price,
    1_000_000_000,
    [activatedOffer, newOffer]
  );
  assert.equal(watchlistBounds.currentMinPrice, 23_990_000);
  assert.equal(watchlistBounds.currentMaxPrice, 23_990_000);

  // Combo-cart optimizer must not allocate an activated cheapest listing.
  const secondItemOffer: MerchantOffer = {
    ...makeOffer('o-combo-item2', 'hoangha', 1_200_000, null, 5),
    title: 'Samsung Galaxy Buds3 Pro Chính Hãng',
    merchant: {
      ...baseNew.merchant,
      id: 'merchant-hoangha',
      name: 'Hoàng Hà Mobile',
      is_official: true,
    },
  };
  const comboResult = optimizeComboCart(
    [
      {
        slug: 'samsung-galaxy-s25-ultra-256gb',
        name: 'Samsung Galaxy S25 Ultra 256GB',
        offers: [activatedOffer, newOffer],
      },
      {
        slug: 'samsung-galaxy-buds3-pro',
        name: 'Samsung Galaxy Buds3 Pro',
        offers: [secondItemOffer],
      },
    ],
    { minTrust: 0, maxStores: 2, officialOnly: false }
  );
  const comboPlan =
    comboResult.multiStoreOptimal ?? comboResult.singleStoreBest;
  const comboPhoneAlloc = comboPlan?.allocations.find(
    (a) => a.itemSlug === 'samsung-galaxy-s25-ultra-256gb'
  );
  assert.equal(comboPhoneAlloc?.offerId, 'o-jsonld-new');
  assert.equal(comboPhoneAlloc?.priceVnd, 23_990_000);

  // Effective-price tier selection must exclude activated listings (even with
  // "Hàng Chính Hãng" in the title) from both bestPlausibleOffer and bestOfficialVnaOffer.
  const effSelection = selectEffectivePriceBaseOffers(
    [activatedOffer, newOffer],
    0
  );
  assert.equal(effSelection.bestPlausibleOffer?.offer.id, 'o-jsonld-new');
  assert.equal(effSelection.bestPlausiblePriceVnd, 23_990_000);
  assert.equal(effSelection.bestOfficialVnaOffer?.offer.id, 'o-jsonld-new');
  assert.equal(effSelection.bestOfficialVnaPriceVnd, 23_990_000);

  // Home HeroInspectPanel and /inspect best-price resolvers must exclude activated listings.
  assert.equal(
    resolveHeroInspectBestPriceVnd({
      masterProduct: { min_price: 18_000_000, name: s25Master.name },
      allOffers: [activatedOffer, newOffer],
    }),
    23_990_000
  );
  assert.equal(
    resolveInspectMasterMinPriceVnd({
      matchedOffer: activatedOffer,
      allOffers: [activatedOffer, newOffer],
      master: { min_price: 18_000_000 },
    }),
    23_990_000
  );
  assert.equal(
    withPlausibleMinPrice({ min_price: 18_000_000 }, [activatedOffer, newOffer])
      .min_price,
    23_990_000
  );

  // Extension / inspect verdict must never label an explicitly inspected
  // activated listing as genuine_deal, with or without a live observed price,
  // and even when the live activated listing is not matched in the DB.
  const extActivatedStored = evaluateExtensionPriceVerdict({
    isAccessory: false,
    accessoryReason: null,
    isAmbiguousVariant: false,
    observedPrice: 18_000_000,
    observedOriginalPrice: null,
    offers: [activatedOffer, newOffer],
    observedOfferId: activatedOffer.id,
    hasLiveObservedPrice: false,
    priceHistory: null,
  });
  assert.equal(extActivatedStored.verdict, 'insufficient_data');
  assert.equal(extActivatedStored.messageKey, 'non_new_listing');
  const extActivatedLive = evaluateExtensionPriceVerdict({
    isAccessory: false,
    accessoryReason: null,
    isAmbiguousVariant: false,
    observedPrice: 17_900_000,
    observedOriginalPrice: null,
    offers: [activatedOffer, newOffer],
    observedOfferId: activatedOffer.id,
    hasLiveObservedPrice: true,
    priceHistory: null,
  });
  assert.equal(extActivatedLive.verdict, 'insufficient_data');
  assert.equal(extActivatedLive.messageKey, 'non_new_listing');
  const extActivatedUnmatched = evaluateExtensionPriceVerdict({
    isAccessory: false,
    accessoryReason: null,
    isAmbiguousVariant: false,
    observedPrice: 18_000_000,
    observedOriginalPrice: null,
    offers: [newOffer],
    observedOfferId: null,
    observedTitle:
      '(kích t12) Điện thoại Samsung Galaxy S25 Ultra 12/256GB - Hàng Chính Hãng',
    hasLiveObservedPrice: true,
    priceHistory: null,
  });
  assert.equal(extActivatedUnmatched.verdict, 'insufficient_data');
  assert.equal(extActivatedUnmatched.messageKey, 'non_new_listing');
  assert.deepEqual(extActivatedUnmatched.messageParams, {
    effectivePrice: 18_000_000,
    marketMedianPrice: 23_990_000,
  });
  // An activated listing with an inflated strikethrough price >= 98% of the
  // new-unit median must still report non_new_listing (not fake_discount).
  const extActivatedFakeSale = evaluateExtensionPriceVerdict({
    isAccessory: false,
    accessoryReason: null,
    isAmbiguousVariant: false,
    observedPrice: 24_200_000,
    observedOriginalPrice: 32_000_000,
    offers: [newOffer],
    observedOfferId: null,
    observedTitle:
      '(kích t12) Điện thoại Samsung Galaxy S25 Ultra 12/256GB - Hàng Chính Hãng',
    hasLiveObservedPrice: true,
    priceHistory: null,
  });
  assert.equal(extActivatedFakeSale.verdict, 'insufficient_data');
  assert.equal(extActivatedFakeSale.messageKey, 'non_new_listing');

  // Activated listing priced at bait level (5M vs 23.99M new median) must report
  // non_new_listing BEFORE implausibly_low so it is not mislabeled counterfeit/bait.
  const extActivatedBaitLevel = evaluateExtensionPriceVerdict({
    isAccessory: false,
    accessoryReason: null,
    isAmbiguousVariant: false,
    observedPrice: 5_000_000,
    observedOriginalPrice: null,
    offers: [newOffer],
    observedOfferId: null,
    observedTitle:
      '(kích t12) Điện thoại Samsung Galaxy S25 Ultra 12/256GB - Hàng Chính Hãng',
    hasLiveObservedPrice: true,
    priceHistory: null,
  });
  assert.equal(extActivatedBaitLevel.verdict, 'insufficient_data');
  assert.equal(extActivatedBaitLevel.messageKey, 'non_new_listing');
  assert.notEqual(extActivatedBaitLevel.implausiblyLow, true);

  // Activated listing with zero new-unit peers must report non_new_listing_no_market
  // instead of insufficient_history.
  const extActivatedNoPeers = evaluateExtensionPriceVerdict({
    isAccessory: false,
    accessoryReason: null,
    isAmbiguousVariant: false,
    observedPrice: 18_000_000,
    observedOriginalPrice: null,
    offers: [activatedOffer],
    observedOfferId: activatedOffer.id,
    hasLiveObservedPrice: true,
    priceHistory: null,
  });
  assert.equal(extActivatedNoPeers.verdict, 'insufficient_data');
  assert.equal(extActivatedNoPeers.messageKey, 'non_new_listing_no_market');

  // Deep-discount outlier (>= 15% below new-unit median) from an unproven 4-follower
  // 0-rating non-official seller (or unmatched offer) must return a neutral verdict,
  // while the same deep discount from an official store qualifies as genuine_deal.
  const unprovenDeepOffer: MerchantOffer = {
    ...makeOffer('o-ext-unproven-deep', 'shopee', 19_000_000, null, 5),
    title: 'Samsung Galaxy S25 Ultra 12GB/256GB Chính Hãng',
    rating_count: 0,
    merchant: {
      ...baseAct.merchant,
      id: 'merchant-ext-unproven',
      name: 'new_shop_4',
      is_official: false,
      follower_count: 4,
      review_risk_breakdown: { total_reviews: 0 },
    },
  };
  const officialDeepOffer: MerchantOffer = {
    ...makeOffer('o-ext-official-deep', 'hoangha', 19_000_000, null, 5),
    title: 'Samsung Galaxy S25 Ultra 12GB/256GB Chính Hãng',
    rating_count: 25,
    merchant: {
      ...baseNew.merchant,
      id: 'merchant-ext-official',
      name: 'Hoàng Hà Official',
      is_official: true,
      follower_count: 50_000,
    },
  };
  const peerNew1 = newOffer;
  const peerNew2: MerchantOffer = {
    ...newOffer,
    id: 'o-jsonld-new-2',
    price_current: 24_990_000,
  };
  const peerNew3: MerchantOffer = {
    ...newOffer,
    id: 'o-jsonld-new-3',
    price_current: 25_490_000,
  };
  const extUnprovenDeepVerdict = evaluateExtensionPriceVerdict({
    isAccessory: false,
    accessoryReason: null,
    isAmbiguousVariant: false,
    observedPrice: 19_000_000,
    observedOriginalPrice: null,
    offers: [unprovenDeepOffer, peerNew1, peerNew2, peerNew3],
    observedOfferId: unprovenDeepOffer.id,
    hasLiveObservedPrice: false,
    priceHistory: null,
  });
  assert.equal(extUnprovenDeepVerdict.verdict, 'insufficient_data');
  const extUnmatchedDeepVerdict = evaluateExtensionPriceVerdict({
    isAccessory: false,
    accessoryReason: null,
    isAmbiguousVariant: false,
    observedPrice: 19_000_000,
    observedOriginalPrice: null,
    offers: [peerNew1, peerNew2, peerNew3],
    observedOfferId: null,
    hasLiveObservedPrice: true,
    priceHistory: null,
  });
  assert.equal(extUnmatchedDeepVerdict.verdict, 'insufficient_data');
  const extOfficialDeepVerdict = evaluateExtensionPriceVerdict({
    isAccessory: false,
    accessoryReason: null,
    isAmbiguousVariant: false,
    observedPrice: 19_000_000,
    observedOriginalPrice: null,
    offers: [officialDeepOffer, peerNew1, peerNew2, peerNew3],
    observedOfferId: officialDeepOffer.id,
    hasLiveObservedPrice: false,
    priceHistory: null,
  });
  assert.equal(extOfficialDeepVerdict.verdict, 'genuine_deal');

  // selectOfferForUrlInspection computes generic fallback outlier plausibility
  // on the new-only pool so cheap used/activated offers cannot skew new listings.
  const cheapUsedA: MerchantOffer = {
    ...makeOffer('o-used-a', 'shopee', 5_000_000, null, 5),
    title: 'Samsung Galaxy S25 Ultra 256GB cũ 95%',
  };
  const cheapUsedB: MerchantOffer = {
    ...makeOffer('o-used-b', 'shopee', 5_500_000, null, 5),
    title: 'Samsung Galaxy S25 Ultra 256GB máy cũ',
  };
  const cheapUsedC: MerchantOffer = {
    ...makeOffer('o-used-c', 'shopee', 6_000_000, null, 5),
    title: 'Samsung Galaxy S25 Ultra 256GB likenew 99%',
  };
  const newBaitOffer: MerchantOffer = {
    ...makeOffer('o-new-bait', 'shopee', 4_500_000, null, 5),
    title: 'Samsung Galaxy S25 Ultra 12GB/256GB Chính Hãng',
  };
  const selectedNewOnly = selectOfferForUrlInspection(
    [cheapUsedA, cheapUsedB, cheapUsedC, newBaitOffer, peerNew1, peerNew2],
    null
  );
  assert.equal(
    selectedNewOnly?.id,
    peerNew1.id,
    'cheap used listings must not pull median down and let a 4.5M new bait listing beat 23.99M'
  );

  // lookupExtensionProduct propagates isNonNew: true on allOffers and matchedOffer
  // while preserving explicit URL matching on the activated listing.
  const activatedWithUrl: MerchantOffer = {
    ...activatedOffer,
    url: 'https://shopee.vn/item-i.2259.4818',
  };
  const extLookupRes = await lookupExtensionProduct(
    {
      url: 'https://shopee.vn/item-i.2259.4818',
      title: activatedWithUrl.title,
      price: 18_000_000,
      mode: 'full',
    },
    {
      getMasterProducts: async () => [s25Master],
      getMasterProductOffers: async () => [activatedWithUrl, newOffer],
      getMasterProductPriceHistory: async () => ({
        points: [],
        byOffer: {},
        lowestEverPrice: 23_990_000,
        lowestEverDate: null,
        lowestEverMerchant: 'Hoàng Hà Mobile',
        highestEverPrice: 25_490_000,
        currentMinPrice: 23_990_000,
        fakeDiscountCount: 0,
        genuineDealCount: 0,
      }),
      getMasterProductReviews: async () => [],
      getMasterProductReviewSummary: async () =>
        ({
          total_reviews: 0,
          authentic_count: 0,
          fake_count: 0,
          coin_spam_count: 0,
          seeding_fake_count: 0,
          sabotage_count: 0,
          authenticity_rate: 100,
        }) as never,
      getMerchantsList: async () => [],
      getCategorySlugMap: async () => new Map(),
      getItemSlugsFor: async () => null,
      resolveListingItemContext: async () => null,
      resolveVariantItemContext: async () => null,
      getMasterProductBySlug: async () => s25Master,
      getRateClient: () =>
        ({
          from: () => ({
            select: () => ({
              eq: () => ({
                in: () => ({
                  limit: async () => ({ data: [], error: null }),
                }),
                eq: () => ({
                  maybeSingle: async () => ({ data: null, error: null }),
                }),
              }),
              in: () => ({
                limit: async () => ({ data: [], error: null }),
              }),
            }),
          }),
        }) as never,
    }
  );
  assert.equal(extLookupRes.matchedOffer?.id, activatedWithUrl.id);
  assert.equal(extLookupRes.matchedOffer?.isNonNew, true);
  const flaggedActInAll = extLookupRes.allOffers.find(
    (o) => o.id === activatedWithUrl.id
  );
  const cleanNewInAll = extLookupRes.allOffers.find(
    (o) => o.id === newOffer.id
  );
  assert.equal(flaggedActInAll?.isNonNew, true);
  assert.equal(cleanNewInAll?.isNonNew, undefined);

  const clientEstablishedRes = await getCrossPlatformDealRadar(
    { limit: 10 },
    { client: buildClientForEvidence(1_500, 5) }
  );
  assert.equal(
    clientEstablishedRes.genuineDeals[0]?.merchantName,
    'Client Shopee Seller',
    'client-backed Deal Radar must admit established 1500-follower 5-rating seller'
  );
  assert.equal(
    clientEstablishedRes.priceSpreadLeaders[0]?.cheapestMerchantName,
    'Client Shopee Seller'
  );
});

test('getCrossPlatformDealRadar reuses a single unstable_cache entry across minTrust, officialOnly, and platform filters without extra reads (DOS/Rate#6570)', async () => {
  const globalRecord = globalThis as unknown as Record<string, unknown>;
  const hadOwnCache = Object.prototype.hasOwnProperty.call(
    globalRecord,
    '__incrementalCache'
  );
  const previousCache = globalRecord.__incrementalCache;
  const previousFetch = globalThis.fetch;

  const store = new Map<string, string>();
  const cacheGets: string[] = [];
  const cacheSets: string[] = [];
  const masterFetchLimits: number[] = [];
  let offersViewFetches = 0;

  const masterOfficial = makeMaster({
    id: MASTER_PHONE_ID,
    slug: 'cache-key-phone-official',
    name: 'Cache Key Phone Official',
    category_id: CAT_PHONES_ID,
    min_price: 10_000_000,
    max_price: 14_000_000,
    merchant_count: 3,
    metadata: { category_slug: 'smartphones' },
  });
  const masterNullTrust = makeMaster({
    id: MASTER_PHONE_256_ID,
    slug: 'cache-key-phone-null-trust',
    name: 'Cache Key Phone Null Trust',
    category_id: CAT_PHONES_ID,
    min_price: 9_000_000,
    max_price: 13_000_000,
    merchant_count: 3,
    metadata: { category_slug: 'smartphones' },
  });

  const nowIso = new Date().toISOString();
  const rawTrustRows = [
    {
      id: 'row-off-lazada',
      cluster_id: MASTER_PHONE_ID,
      merchant_id: 'm-lazada-off',
      merchant_name: 'Lazada Official Store',
      platform: 'lazada',
      url: 'https://lazada.vn/item/off-1',
      title: 'Cache Key Phone Official 128GB',
      price_current: 10_000_000,
      price_original: 12_000_000,
      currency: 'VND',
      is_official: true,
      merchant_is_official: true,
      risk_score: 8,
      threat_risk_score: 8,
      dosafe_risk_score: 8,
      review_risk_score: 0,
      threat_source: 'dosafe',
      observed_at: nowIso,
      rating_count: 100,
    },
    {
      id: 'row-off-shopee',
      cluster_id: MASTER_PHONE_ID,
      merchant_id: 'm-shopee-nonoff',
      merchant_name: 'Shopee Regular Shop',
      platform: 'shopee',
      url: 'https://shopee.vn/item/nonoff-1',
      title: 'Cache Key Phone Official 128GB',
      price_current: 11_000_000,
      price_original: 12_500_000,
      currency: 'VND',
      is_official: false,
      merchant_is_official: false,
      risk_score: 20,
      threat_risk_score: 20,
      dosafe_risk_score: 20,
      review_risk_score: 0,
      threat_source: 'dosafe',
      observed_at: nowIso,
      rating_count: 50,
    },
    {
      id: 'row-off-tiki',
      cluster_id: MASTER_PHONE_ID,
      merchant_id: 'm-tiki-off',
      merchant_name: 'Tiki Trading',
      platform: 'tiki',
      url: 'https://tiki.vn/item/tiki-1',
      title: 'Cache Key Phone Official 128GB',
      price_current: 13_000_000,
      price_original: 14_000_000,
      currency: 'VND',
      is_official: true,
      merchant_is_official: true,
      risk_score: 5,
      threat_risk_score: 5,
      dosafe_risk_score: 5,
      review_risk_score: 0,
      threat_source: 'dosafe',
      observed_at: nowIso,
      rating_count: 80,
    },
    {
      id: 'row-null-shopee',
      cluster_id: MASTER_PHONE_256_ID,
      merchant_id: 'm-shopee-null-risk',
      merchant_name: 'Unscored Shopee Seller',
      platform: 'shopee',
      url: 'https://shopee.vn/item/null-1',
      title: 'Cache Key Phone Null Trust 256GB',
      price_current: 9_000_000,
      price_original: null,
      currency: 'VND',
      is_official: false,
      merchant_is_official: false,
      risk_score: null,
      threat_risk_score: null,
      dosafe_risk_score: null,
      review_risk_score: null,
      threat_source: null,
      observed_at: nowIso,
      rating_count: 40,
    },
    {
      id: 'row-null-lazada',
      cluster_id: MASTER_PHONE_256_ID,
      merchant_id: 'm-lazada-peer',
      merchant_name: 'Lazada Peer Store',
      platform: 'lazada',
      url: 'https://lazada.vn/item/peer-2',
      title: 'Cache Key Phone Null Trust 256GB',
      price_current: 11_500_000,
      price_original: null,
      currency: 'VND',
      is_official: false,
      merchant_is_official: false,
      risk_score: 25,
      threat_risk_score: 25,
      dosafe_risk_score: 25,
      review_risk_score: 0,
      threat_source: 'dosafe',
      observed_at: nowIso,
      rating_count: 40,
    },
    {
      id: 'row-null-tiki',
      cluster_id: MASTER_PHONE_256_ID,
      merchant_id: 'm-tiki-peer',
      merchant_name: 'Tiki Peer Store',
      platform: 'tiki',
      url: 'https://tiki.vn/item/peer-3',
      title: 'Cache Key Phone Null Trust 256GB',
      price_current: 12_500_000,
      price_original: null,
      currency: 'VND',
      is_official: true,
      merchant_is_official: true,
      risk_score: 10,
      threat_risk_score: 10,
      dosafe_risk_score: 10,
      review_risk_score: 0,
      threat_source: 'dosafe',
      observed_at: nowIso,
      rating_count: 40,
    },
  ];

  const jsonResp = (body: unknown, url?: URL) => {
    if (Array.isArray(body) && url) {
      const offsetRaw = url.searchParams.get('offset');
      const offset = offsetRaw !== null ? Number(offsetRaw) : 0;
      if (Number.isFinite(offset) && offset > 0) {
        return new Response(JSON.stringify([]), {
          status: 200,
          headers: {
            'content-type': 'application/json',
            'content-range': `*/${body.length}`,
          },
        });
      }
    }
    return new Response(JSON.stringify(body), {
      status: 200,
      headers: {
        'content-type': 'application/json',
        'content-range': `0-${Array.isArray(body) ? Math.max(0, body.length - 1) : 0}/${Array.isArray(body) ? body.length : 1}`,
      },
    });
  };

  globalRecord.__incrementalCache = {
    isOnDemandRevalidate: false,
    async generateSimpleCacheKey(invocationKey: string): Promise<string> {
      return invocationKey;
    },
    async get(cacheKey: string): Promise<unknown> {
      cacheGets.push(cacheKey);
      const body = store.get(cacheKey);
      if (body === undefined) return null;
      return {
        isStale: false,
        value: {
          kind: 'FETCH',
          data: { body },
        },
      };
    },
    async set(
      cacheKey: string,
      entry: { data?: { body?: string } }
    ): Promise<void> {
      const body = entry?.data?.body;
      if (typeof body === 'string') {
        cacheSets.push(cacheKey);
        store.set(cacheKey, body);
      }
    },
  };

  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const rawUrl =
      typeof input === 'string'
        ? input
        : input instanceof URL
          ? input.toString()
          : input.url;
    const url = new URL(rawUrl);
    if (url.pathname.includes('/rest/v1/rpc/')) {
      const bodyText = typeof init?.body === 'string' ? init.body : '';
      if (bodyText) {
        try {
          const parsed = JSON.parse(bodyText) as Record<string, unknown>;
          if (typeof parsed.p_limit === 'number') {
            masterFetchLimits.push(parsed.p_limit);
          }
        } catch {
          // ignore malformed body
        }
      }
      return jsonResp([masterOfficial, masterNullTrust]);
    }
    if (url.pathname.endsWith('/rest/v1/categories')) {
      return jsonResp([
        { id: CAT_PHONES_ID, slug: 'smartphones' },
        { id: CAT_TABLETS_ID, slug: 'tablets' },
      ]);
    }
    if (url.pathname.endsWith('/rest/v1/master_products')) {
      const select = url.searchParams.get('select') ?? '';
      if (select.includes('item_id')) {
        if (url.searchParams.get('item_id')) {
          return jsonResp(
            [
              {
                id: MASTER_PHONE_ID,
                item_id: ITEM_PHONE_ID,
                slug: 'cache-key-phone-official',
                name: 'Cache Key Phone Official',
                variant_key: '128gb',
                variant_name: '128GB',
                sort_order: 1,
                storage_gb: 128,
                min_price: 10_000_000,
                max_price: 13_000_000,
                merchant_count: 3,
              },
              {
                id: MASTER_PHONE_256_ID,
                item_id: ITEM_PHONE_ID,
                slug: 'cache-key-phone-null-trust',
                name: 'Cache Key Phone Null Trust',
                variant_key: '256gb',
                variant_name: '256GB',
                sort_order: 2,
                storage_gb: 256,
                min_price: 9_000_000,
                max_price: 12_500_000,
                merchant_count: 3,
              },
            ],
            url
          );
        }
        return jsonResp([{ id: MASTER_PHONE_ID, item_id: ITEM_PHONE_ID }], url);
      }
      const limitParam = Number(url.searchParams.get('limit'));
      if (Number.isFinite(limitParam)) {
        masterFetchLimits.push(limitParam);
      }
      return jsonResp([masterOfficial, masterNullTrust], url);
    }
    if (url.pathname.endsWith('/rest/v1/items')) {
      return jsonResp(
        [
          {
            id: ITEM_PHONE_ID,
            item_key: 'guardbrand:cache-key-phone',
            slug: 'cache-key-phone',
            name: 'Cache Key Phone',
            brand: 'GuardBrand',
            model: 'Cache Key Phone',
            category_id: CAT_TABLETS_ID,
            default_variant_id: MASTER_PHONE_ID,
            min_price: 9_000_000,
            max_price: 13_000_000,
            price_variant_count: 2,
            merchant_count: 3,
            listing_count: 6,
            unknown_variant_listing_count: 0,
            updated_at: null,
          },
        ],
        url
      );
    }
    if (url.pathname.endsWith('/rest/v1/v_products_with_merchant_trust')) {
      const offsetRaw = url.searchParams.get('offset');
      const offset = offsetRaw !== null ? Number(offsetRaw) : 0;
      if (!offset) {
        offersViewFetches += 1;
      }
      return jsonResp(rawTrustRows, url);
    }
    return jsonResp([], url);
  }) as typeof fetch;

  try {
    const t01 = await getCrossPlatformDealRadar({
      categorySlug: 'all',
      limit: 12,
      minTrust: 0.1,
    });
    await new Promise((resolve) => setTimeout(resolve, 15));
    const t02 = await getCrossPlatformDealRadar({
      categorySlug: 'all',
      limit: 12,
      minTrust: 0.2,
    });
    const t03 = await getCrossPlatformDealRadar({
      categorySlug: 'all',
      limit: 12,
      minTrust: 0.3,
    });
    const officialRes = await getCrossPlatformDealRadar({
      categorySlug: 'all',
      limit: 12,
      officialOnly: true,
    });
    const lazadaRes = await getCrossPlatformDealRadar({
      categorySlug: 'all',
      limit: 12,
      platform: 'lazada',
    });
    const shopeeRes = await getCrossPlatformDealRadar({
      categorySlug: 'all',
      limit: 12,
      platform: 'shopee',
    });

    // Cached snapshot generatedAt must remain stable across cache hits (DOS/Rate#6570).
    assert.equal(t02.generatedAt, t01.generatedAt);
    assert.equal(t03.generatedAt, t01.generatedAt);
    assert.equal(officialRes.generatedAt, t01.generatedAt);
    assert.equal(lazadaRes.generatedAt, t01.generatedAt);
    assert.equal(shopeeRes.generatedAt, t01.generatedAt);

    // Only one master_products fetch and one offers-view fetch across all
    // stepped minTrust, officialOnly, and platform queries.
    assert.deepEqual(masterFetchLimits, [200]);
    assert.equal(offersViewFetches, 1);

    const radarCacheGets = cacheGets.filter((k) =>
      k.includes('rate-cross-platform-deal-radar-v12')
    );
    const radarCacheSets = cacheSets.filter((k) =>
      k.includes('rate-cross-platform-deal-radar-v12')
    );
    assert.equal(radarCacheGets.length, 6);
    assert.equal(radarCacheSets.length, 1);
    assert.equal(
      new Set(radarCacheGets).size,
      1,
      'all selective filter variants for category=all&limit=12 must share one cache key'
    );
    const sharedKey = radarCacheGets[0]!;
    for (const leaked of ['0.1', '0.2', '0.3', 'true', 'lazada', 'shopee']) {
      assert.equal(
        sharedKey.includes(leaked),
        false,
        `cache key must not include filter value "${leaked}"`
      );
    }

    // itemLinksEntries and categorySlugEntries survived JSON cache round-trip.
    assert.equal(
      t01.genuineDeals.find((d) => d.productSlug === 'cache-key-phone-official')
        ?.productHref,
      '/tablets/cache-key-phone?v=128gb'
    );

    // Fail-closed minTrust: null risk_score offer is excluded when minTrust > 0.
    assert.equal(
      t01.genuineDeals.some(
        (d) =>
          d.productSlug === 'cache-key-phone-null-trust' &&
          d.merchantName === 'Unscored Shopee Seller'
      ),
      false
    );
    assert.equal(t02.genuineDeals.length, t01.genuineDeals.length);
    assert.equal(t03.genuineDeals.length, t01.genuineDeals.length);

    // In-memory officialOnly and platform filtering still apply cleanly.
    assert.ok(officialRes.genuineDeals.length >= 1);
    assert.ok(officialRes.genuineDeals.every((d) => d.isOfficialMall === true));
    assert.ok(lazadaRes.genuineDeals.length >= 1);
    assert.ok(lazadaRes.genuineDeals.every((d) => d.platform === 'lazada'));
    assert.ok(shopeeRes.genuineDeals.every((d) => d.platform === 'shopee'));

    // Unfiltered category=all retains Math.max(36, lim * 2) fetch cost and uses its own cache entry.
    await getCrossPlatformDealRadar({ categorySlug: 'all', limit: 12 });
    assert.deepEqual(masterFetchLimits, [200, 36]);
    const unfilteredGets = cacheGets.filter((k) =>
      k.includes('rate-cross-platform-deal-radar-v12')
    );
    assert.equal(new Set(unfilteredGets).size, 2);
  } finally {
    globalThis.fetch = previousFetch;
    if (hadOwnCache) {
      globalRecord.__incrementalCache = previousCache;
    } else {
      delete globalRecord.__incrementalCache;
    }
  }
});

test('getCrossPlatformDealRadar widens candidateFetchLimit for selective category=all filters and surfaces deals past index 36 (DOS/Rate#6570)', async () => {
  const masters: MasterProduct[] = [];
  const offersByMaster = new Map<string, MerchantOffer[]>();

  for (let i = 0; i < 50; i += 1) {
    const id = `22222222-2222-4222-8222-00000000${String(i).padStart(4, '0')}`;
    const isRareMatch = i === 45;
    masters.push(
      makeMaster({
        id,
        slug: `pool-phone-${i}`,
        name: `Pool Phone ${i}`,
        category_id: CAT_PHONES_ID,
        merchant_count: 100 - i,
      })
    );
    if (isRareMatch) {
      offersByMaster.set(id, [
        makeOffer(`rare-${i}-1`, 'lazada', 10_000_000, 12_000_000, 5, {
          merchant: {
            id: `m-rare-laz-${i}`,
            name: 'Rare Lazada Official',
            platform: 'lazada',
            is_official: true,
            risk_score: 5,
            dosafe_risk_score: 5,
            review_risk_score: 0,
            threat_source: 'dosafe',
          },
        }),
        makeOffer(`rare-${i}-2`, 'shopee', 12_500_000, null, 30),
        makeOffer(`rare-${i}-3`, 'tiki', 13_000_000, null, 30),
      ]);
    } else {
      offersByMaster.set(id, [
        makeOffer(`common-${i}-1`, 'shopee', 10_000_000, null, 45, {
          merchant: {
            id: `m-common-${i}-1`,
            name: `Common Shop ${i} A`,
            platform: 'shopee',
            is_official: false,
            risk_score: 45,
            dosafe_risk_score: 45,
            review_risk_score: 0,
          },
        }),
        makeOffer(`common-${i}-2`, 'shopee', 12_000_000, null, 50, {
          merchant: {
            id: `m-common-${i}-2`,
            name: `Common Shop ${i} B`,
            platform: 'shopee',
            is_official: false,
            risk_score: 50,
            dosafe_risk_score: 50,
            review_risk_score: 0,
          },
        }),
      ]);
    }
  }

  const capturedLimits: Array<{
    categorySlug: string | undefined;
    limit: number | undefined;
  }> = [];
  const poolDeps: DealRadarDeps = {
    getMasterProducts: async (params) => {
      capturedLimits.push({
        categorySlug: params?.categorySlug,
        limit: params?.limit,
      });
      const lim = params?.limit ?? masters.length;
      return masters.slice(0, lim);
    },
    getMasterProductOffersBatch: async (ids) => {
      const out = new Map<string, MerchantOffer[]>();
      for (const id of ids) {
        out.set(id, offersByMaster.get(id) ?? []);
      }
      return out;
    },
    getItemLinksForMasters: async () => new Map(),
    getCategorySlugById: async () => new Map([[CAT_PHONES_ID, 'smartphones']]),
  };

  // Unfiltered category=all uses Math.max(36, lim * 2) = 36 and misses index 45.
  const unfiltered12 = await getCrossPlatformDealRadar(
    { categorySlug: 'all', limit: 12 },
    poolDeps
  );
  assert.equal(capturedLimits.at(-1)?.limit, 36);
  assert.equal(
    unfiltered12.genuineDeals.some((d) => d.productSlug === 'pool-phone-45'),
    false
  );

  // Selective platform filter on category=all widens to Math.min(Math.max(lim * 8, 200), 500) = 200.
  const lazada12 = await getCrossPlatformDealRadar(
    { categorySlug: 'all', limit: 12, platform: 'lazada' },
    poolDeps
  );
  assert.equal(capturedLimits.at(-1)?.limit, 200);
  assert.equal(lazada12.genuineDeals.length, 1);
  assert.equal(lazada12.genuineDeals[0]?.productSlug, 'pool-phone-45');
  assert.equal(lazada12.genuineDeals[0]?.platform, 'lazada');

  // officialOnly=true on category=all widens to 200 and surfaces index 45.
  const official12 = await getCrossPlatformDealRadar(
    { categorySlug: 'all', limit: 12, officialOnly: true },
    poolDeps
  );
  assert.equal(capturedLimits.at(-1)?.limit, 200);
  assert.equal(official12.genuineDeals[0]?.productSlug, 'pool-phone-45');
  assert.equal(official12.genuineDeals[0]?.isOfficialMall, true);

  // minTrust > 0 on category=all widens to 200 and surfaces index 45.
  const trust12 = await getCrossPlatformDealRadar(
    { categorySlug: 'all', limit: 12, minTrust: 0.1 },
    poolDeps
  );
  assert.equal(capturedLimits.at(-1)?.limit, 200);
  assert.equal(trust12.genuineDeals[0]?.productSlug, 'pool-phone-45');

  // Unfiltered limit=25 stays at Math.max(36, 25 * 2) = 50.
  await getCrossPlatformDealRadar({ categorySlug: 'all', limit: 25 }, poolDeps);
  assert.equal(capturedLimits.at(-1)?.limit, 50);

  // Selective filter with limit=50 widens to Math.min(Math.max(50 * 8, 200), 500) = 400.
  await getCrossPlatformDealRadar(
    { categorySlug: 'all', limit: 50, platform: 'lazada' },
    poolDeps
  );
  assert.equal(capturedLimits.at(-1)?.limit, 400);

  // Category-scoped selective filter keeps primary fetch limit at Math.max(36, lim * 2) = 36.
  capturedLimits.length = 0;
  await getCrossPlatformDealRadar(
    { categorySlug: 'smartphones', limit: 12, platform: 'lazada' },
    poolDeps
  );
  const primaryCatCall = capturedLimits.find(
    (c) => c.categorySlug === 'smartphones'
  );
  assert.equal(primaryCatCall?.limit, 36);
});

test('getCrossPlatformDealRadar compacts 400-master cached dataset under 1.5 MB and deduplicates sibling item links (DOS/Rate#6570)', async () => {
  const globalRecord = globalThis as unknown as Record<string, unknown>;
  const hadOwnCache = Object.prototype.hasOwnProperty.call(
    globalRecord,
    '__incrementalCache'
  );
  const previousCache = globalRecord.__incrementalCache;
  const previousFetch = globalThis.fetch;

  const store = new Map<string, string>();
  const cacheSets: string[] = [];
  let masterRpcFetches = 0;
  const nowIso = new Date().toISOString();

  const bloatedSpecs = {
    category_slug: 'smartphones',
    display: { size_inch: 6.7, panel: 'AMOLED', notes: 'x'.repeat(1200) },
    camera: { rear: '50MP + 12MP + 10MP', features: 'y'.repeat(1200) },
    battery: { mah: 5000, charging: 'z'.repeat(800) },
  };
  const bloatedMetadata = {
    category_slug: 'smartphones',
    currency: 'VND',
    crawl_notes: 'm'.repeat(1000),
  };
  const bloatedBreakdown = {
    total_reviews: 42,
    sample_spam: 's'.repeat(400),
    sample_genuine: 'g'.repeat(400),
  };

  const masters400 = Array.from({ length: 400 }, (_, i) => {
    const id = `44444444-4444-4444-8444-${String(i).padStart(12, '0')}`;
    const itemIdx = Math.floor(i / 4);
    const itemId = `55555555-5555-4555-8555-${String(itemIdx).padStart(12, '0')}`;
    return {
      id,
      item_id: itemId,
      slug: `bulk-phone-${i}`,
      name: `Bulk Phone Model ${i} 128GB`,
      brand: 'BulkBrand',
      model: `Bulk ${itemIdx}`,
      model_key: `bulkbrand:bulk-${itemIdx}:${(i % 4) * 128 + 128}gb`,
      category_id: CAT_PHONES_ID,
      entity_type: null,
      status: 'published',
      min_price: 10_000_000,
      max_price: 14_000_000,
      merchant_count: 8,
      rating_score: 4.5,
      user_rating_weighted: 4.5,
      average_rating: 4.5,
      expert_rating: 8.6,
      thumbnail: `https://cdn.example.test/bulk-${i}.jpg`,
      images: Array.from(
        { length: 6 },
        (_, imgIdx) => `https://cdn.example.test/bulk-${i}-${imgIdx}.jpg`
      ),
      metadata: bloatedMetadata,
      specifications: bloatedSpecs,
    };
  });

  const platforms = ['lazada', 'shopee', 'tiki', 'cellphones'];
  const trustRows400 = masters400.flatMap((m, i) =>
    Array.from({ length: 8 }, (_, j) => {
      const plat = platforms[j % platforms.length]!;
      return {
        id: `bulk-offer-${i}-${j}`,
        cluster_id: m.id,
        merchant_id: `m-${plat}-${j}`,
        merchant_name: `${plat.toUpperCase()} Store ${j}`,
        platform: plat,
        url: `https://${plat}.vn/product/${i}-${j}`,
        title: `Bulk Phone Model ${i} 128GB Chinh Hang`,
        price_current: 10_000_000 + j * 400_000,
        price_original: 12_000_000 + j * 400_000,
        currency: 'VND',
        merchant_is_official: j % 2 === 0,
        threat_risk_score: j % 2 === 0 ? 5 : 22,
        dosafe_risk_score: j % 2 === 0 ? 5 : 22,
        review_risk_score: 0,
        threat_source: 'dosafe',
        observed_at: nowIso,
        rating_count: 25,
        review_risk_breakdown: bloatedBreakdown,
      };
    })
  );

  const items100 = Array.from({ length: 100 }, (_, itemIdx) => ({
    id: `55555555-5555-4555-8555-${String(itemIdx).padStart(12, '0')}`,
    item_key: `bulkbrand:bulk-${itemIdx}`,
    slug: `bulk-item-${itemIdx}`,
    name: `Bulk Phone Model ${itemIdx}`,
    brand: 'BulkBrand',
    model: `Bulk ${itemIdx}`,
    category_id: CAT_PHONES_ID,
    default_variant_id: masters400[itemIdx * 4]!.id,
    min_price: 10_000_000,
    max_price: 14_000_000,
    price_variant_count: 4,
    merchant_count: 8,
    listing_count: 32,
    unknown_variant_listing_count: 0,
    updated_at: null,
  }));

  const variants400 = masters400.map((m, i) => ({
    id: m.id,
    item_id: m.item_id,
    slug: m.slug,
    name: m.name,
    variant_key: `${(i % 4) * 128 + 128}gb`,
    variant_name: `${(i % 4) * 128 + 128}GB`,
    sort_order: i % 4,
    storage_gb: (i % 4) * 128 + 128,
    min_price: 10_000_000,
    max_price: 14_000_000,
    merchant_count: 8,
  }));

  const jsonResp = (body: unknown, url?: URL) => {
    if (Array.isArray(body) && url) {
      const offsetRaw = url.searchParams.get('offset');
      const offset = offsetRaw !== null ? Number(offsetRaw) : 0;
      if (Number.isFinite(offset) && offset > 0) {
        return new Response(JSON.stringify([]), {
          status: 200,
          headers: {
            'content-type': 'application/json',
            'content-range': `*/${body.length}`,
          },
        });
      }
    }
    return new Response(JSON.stringify(body), {
      status: 200,
      headers: {
        'content-type': 'application/json',
        'content-range': `0-${Array.isArray(body) ? Math.max(0, body.length - 1) : 0}/${Array.isArray(body) ? body.length : 1}`,
      },
    });
  };

  globalRecord.__incrementalCache = {
    isOnDemandRevalidate: false,
    async generateSimpleCacheKey(invocationKey: string): Promise<string> {
      return invocationKey;
    },
    async get(cacheKey: string): Promise<unknown> {
      const body = store.get(cacheKey);
      if (body === undefined) return null;
      return {
        isStale: false,
        value: {
          kind: 'FETCH',
          data: { body },
        },
      };
    },
    async set(
      cacheKey: string,
      entry: { data?: { body?: string } }
    ): Promise<void> {
      const body = entry?.data?.body;
      if (typeof body === 'string') {
        cacheSets.push(cacheKey);
        store.set(cacheKey, body);
      }
    },
  };

  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const rawUrl =
      typeof input === 'string'
        ? input
        : input instanceof URL
          ? input.toString()
          : input.url;
    const url = new URL(rawUrl);
    if (url.pathname.includes('/rest/v1/rpc/')) {
      masterRpcFetches += 1;
      return jsonResp(masters400, url);
    }
    if (url.pathname.endsWith('/rest/v1/categories')) {
      return jsonResp([{ id: CAT_PHONES_ID, slug: 'smartphones' }], url);
    }
    if (url.pathname.endsWith('/rest/v1/master_products')) {
      const select = url.searchParams.get('select') ?? '';
      const idFilter = url.searchParams.get('id');
      const itemIdFilter = url.searchParams.get('item_id');
      if (select.includes('item_id') && idFilter) {
        const wantedIds = new Set(
          idFilter.replace(/^in\.\(|\)$/g, '').split(',')
        );
        return jsonResp(
          masters400
            .filter((m) => wantedIds.has(m.id))
            .map((m) => ({ id: m.id, item_id: m.item_id })),
          url
        );
      }
      if (itemIdFilter) {
        const wantedItems = new Set(
          itemIdFilter.replace(/^in\.\(|\)$/g, '').split(',')
        );
        return jsonResp(
          variants400.filter((v) => wantedItems.has(v.item_id)),
          url
        );
      }
      return jsonResp([], url);
    }
    if (url.pathname.endsWith('/rest/v1/items')) {
      const idFilter = url.searchParams.get('id') ?? '';
      const wantedItems = new Set(
        idFilter.replace(/^in\.\(|\)$/g, '').split(',')
      );
      return jsonResp(
        items100.filter((it) => wantedItems.has(it.id)),
        url
      );
    }
    if (url.pathname.endsWith('/rest/v1/v_products_with_merchant_trust')) {
      const clusterFilter = url.searchParams.get('cluster_id') ?? '';
      const wanted = new Set(
        clusterFilter.replace(/^in\.\(|\)$/g, '').split(',')
      );
      return jsonResp(
        trustRows400.filter((row) => wanted.has(row.cluster_id)),
        url
      );
    }
    return jsonResp([], url);
  }) as typeof fetch;

  try {
    const first = await getCrossPlatformDealRadar({
      categorySlug: 'all',
      limit: 50,
      platform: 'lazada',
    });
    await new Promise((resolve) => setTimeout(resolve, 15));
    const second = await getCrossPlatformDealRadar({
      categorySlug: 'all',
      limit: 50,
      officialOnly: true,
    });

    assert.equal(masterRpcFetches, 1);
    assert.equal(second.generatedAt, first.generatedAt);
    assert.ok(first.genuineDeals.length > 0);
    assert.equal(
      first.genuineDeals[0]?.productHref.startsWith('/smartphones/bulk-item-'),
      true
    );

    const radarCacheKey = cacheSets.find((k) =>
      k.includes('rate-cross-platform-deal-radar-v12')
    );
    assert.ok(radarCacheKey, 'expected compact radar dataset to be cached');
    const serialized = store.get(radarCacheKey!)!;
    const parsed = JSON.parse(serialized) as Record<string, unknown>;
    assert.notEqual(parsed.tooLarge, true);
    assert.ok(
      serialized.length < 1_500_000,
      `expected compact 400-master payload < 1.5 MB, got ${serialized.length} bytes`
    );
    assert.ok(
      serialized.length < 2 * 1024 * 1024,
      `expected compact 400-master payload < 2 MB, got ${serialized.length} bytes`
    );
    assert.equal((parsed.itemsByIdEntries as unknown[]).length, 100);
    assert.equal((parsed.masterToItemIdEntries as unknown[]).length, 400);
    assert.equal(parsed.generatedAt, first.generatedAt);
  } finally {
    globalThis.fetch = previousFetch;
    if (hadOwnCache) {
      globalRecord.__incrementalCache = previousCache;
    } else {
      delete globalRecord.__incrementalCache;
    }
  }
});

test('getCrossPlatformDealRadar preserves offers with null observed_at and 30-day-old updated_at through compact cache projection (DOS/Rate#6570)', async () => {
  const staleUpdatedAt = new Date(
    Date.now() - 30 * 24 * 60 * 60 * 1000
  ).toISOString();
  const freshObservedAt = new Date().toISOString();
  const master = makeMaster({
    id: MASTER_PHONE_ID,
    slug: 'unknown-observed-phone',
    name: 'Unknown Observed Phone',
    category_id: CAT_PHONES_ID,
  });

  const radar = await getCrossPlatformDealRadar(
    { categorySlug: 'all', limit: 12 },
    {
      getMasterProducts: async () => [master],
      getMasterProductOffersBatch: async () =>
        new Map([
          [
            MASTER_PHONE_ID,
            [
              makeOffer('o-null-obs', 'shopee', 9_000_000, 12_000_000, 5, {
                observed_at: null,
                updated_at: staleUpdatedAt,
              }),
              makeOffer('o-fresh-2', 'lazada', 11_000_000, null, 20, {
                observed_at: freshObservedAt,
              }),
              makeOffer('o-fresh-3', 'tiki', 12_000_000, null, 20, {
                observed_at: freshObservedAt,
              }),
            ],
          ],
        ]),
      getItemLinksForMasters: async () => new Map(),
      getCategorySlugById: async () =>
        new Map([[CAT_PHONES_ID, 'smartphones']]),
    }
  );

  assert.equal(radar.totalClustersAnalyzed, 1);
  assert.equal(radar.totalOffersAnalyzed, 3);
  assert.equal(radar.genuineDeals.length, 1);
  assert.equal(radar.genuineDeals[0]?.priceCurrent, 9_000_000);
  assert.equal(radar.genuineDeals[0]?.marketMedianPrice, 11_000_000);
  assert.equal(radar.genuineDeals[0]?.observed_at, staleUpdatedAt);
});

test('trimDealRadarDatasetToBudget enforces UTF-8 byte budget on multibyte Vietnamese payloads, remaps merchants, prunes maps, and falls back to keepCount=0 (DOS/Rate#6581)', () => {
  const vnText =
    'Điện thoại thông minh chính hãng giá tốt nhất Việt Nam - ưu đãi đặc biệt cuối tuần ';
  const vnLong = vnText.repeat(12);
  const merchantDropped = {
    id: 'm-dropped',
    name: `Cửa hàng bị cắt ${vnText}`,
    platform: 'shopee',
  };
  const merchantKeptFirst = {
    id: 'm-kept-1',
    name: `Cửa hàng giữ lại 1 ${vnText}`,
    platform: 'lazada',
  };
  const merchantKeptSecond = {
    id: 'm-kept-2',
    name: `Cửa hàng giữ lại 2 ${vnText}`,
    platform: 'tiki',
  };
  const merchantUnused = {
    id: 'm-unused',
    name: 'Unused shop',
    platform: 'shopee',
  };

  const makeCompactCluster = (
    id: string,
    slug: string,
    merchantIdx: number,
    offerId: string
  ) => ({
    m: makeMaster({
      id,
      slug,
      name: `Sản phẩm ${vnLong}`,
    }),
    o: [
      [
        offerId,
        'shopee',
        `Ưu đãi ${vnLong}`,
        `https://shop.example.test/${offerId}`,
        10_000_000,
        12_000_000,
        10,
        'in_stock',
        '2026-12-01T00:00:00.000Z',
        'VND',
        merchantIdx,
        'fresh',
      ] as const,
    ],
  });

  const itemId1 = '33333333-3333-4333-8333-000000000001';
  const itemId2 = '33333333-3333-4333-8333-000000000002';
  const itemId3 = '33333333-3333-4333-8333-000000000003';
  const masterId1 = '22222222-2222-4222-8222-000000000001';
  const masterId2 = '22222222-2222-4222-8222-000000000002';
  const masterId3 = '22222222-2222-4222-8222-000000000003';
  const slug1 = 'vn-phone-1';
  const slug2 = 'vn-phone-2';
  const slug3 = 'vn-phone-3';

  const dataset = {
    generatedAt: '2026-12-29T00:00:00.000Z',
    merchants: [
      merchantDropped,
      merchantKeptFirst,
      merchantKeptSecond,
      merchantUnused,
    ],
    clusters: [
      makeCompactCluster(masterId1, slug1, 1, 'offer-1'),
      makeCompactCluster(masterId2, slug2, 2, 'offer-2'),
      makeCompactCluster(masterId3, slug3, 0, 'offer-3'),
    ],
    itemsByIdEntries: [
      [itemId1, makeItemLink(masterId1, slug1, CAT_PHONES_ID, [])] as const,
      [itemId2, makeItemLink(masterId2, slug2, CAT_PHONES_ID, [])] as const,
      [itemId3, makeItemLink(masterId3, slug3, CAT_PHONES_ID, [])] as const,
    ],
    masterToItemIdEntries: [
      [masterId1, itemId1] as const,
      [masterId2, itemId2] as const,
      [masterId3, itemId3] as const,
    ],
    categorySlugEntries: [[CAT_PHONES_ID, 'smartphones']] as const,
    displayNamesBySlugEntries: [
      [
        slug1,
        { vi: `Tên hiển thị 1 ${vnText}`, en: 'Display Name 1' },
      ] as const,
      [
        slug2,
        { vi: `Tên hiển thị 2 ${vnText}`, en: 'Display Name 2' },
      ] as const,
      [
        slug3,
        { vi: `Tên hiển thị 3 ${vnText}`, en: 'Display Name 3' },
      ] as const,
    ],
  };

  const fullSerialized = JSON.stringify(dataset);
  const fullUtf16Len = fullSerialized.length;
  const fullUtf8Bytes = Buffer.byteLength(fullSerialized, 'utf8');
  assert.ok(
    fullUtf8Bytes > fullUtf16Len,
    'expected Vietnamese payload UTF-8 byte length to exceed UTF-16 length'
  );

  // Pick a budget strictly above UTF-16 length (so .length would skip trimming)
  // yet below full UTF-8 byte length (so Buffer.byteLength triggers trimming).
  const maxBytes = fullUtf16Len + 256;
  assert.ok(fullUtf16Len <= maxBytes);
  assert.ok(fullUtf8Bytes > maxBytes);

  const trimmed = trimDealRadarDatasetToBudgetForTests(dataset, maxBytes);
  const trimmedUtf8Bytes = Buffer.byteLength(JSON.stringify(trimmed), 'utf8');
  assert.ok(
    trimmedUtf8Bytes <= maxBytes,
    `expected trimmed UTF-8 bytes (${trimmedUtf8Bytes}) <= maxBytes (${maxBytes})`
  );
  assert.equal(trimmed.clusters.length, 2);
  assert.deepEqual(trimmed.categorySlugEntries, dataset.categorySlugEntries);
  assert.equal(trimmed.generatedAt, dataset.generatedAt);

  // Verify merchant indexes were compacted and remap to original merchants
  assert.deepEqual(trimmed.merchants, [merchantKeptFirst, merchantKeptSecond]);
  assert.equal(trimmed.clusters[0]?.o[0]?.[10], 0);
  assert.equal(trimmed.clusters[1]?.o[0]?.[10], 1);
  for (let i = 0; i < trimmed.clusters.length; i += 1) {
    const origCluster = dataset.clusters[i]!;
    const trimmedCluster = trimmed.clusters[i]!;
    for (let j = 0; j < trimmedCluster.o.length; j += 1) {
      const origMerchantIdx = origCluster.o[j]![10];
      const remappedMerchantIdx = trimmedCluster.o[j]![10];
      assert.deepEqual(
        trimmed.merchants[remappedMerchantIdx],
        dataset.merchants[origMerchantIdx]
      );
    }
  }

  // Verify secondary maps are pruned to kept clusters only
  assert.deepEqual(trimmed.masterToItemIdEntries, [
    [masterId1, itemId1],
    [masterId2, itemId2],
  ]);
  assert.deepEqual(
    trimmed.itemsByIdEntries.map(([id]) => id),
    [itemId1, itemId2]
  );
  assert.deepEqual(
    trimmed.displayNamesBySlugEntries?.map(([slug]) => slug),
    [slug1, slug2]
  );

  // Verify keepCount = 0 fallback when even an empty shell exceeds maxBytes
  const fallback = trimDealRadarDatasetToBudgetForTests(dataset, 1);
  assert.equal(fallback.clusters.length, 0);
  assert.equal(fallback.merchants.length, 0);
  assert.equal(fallback.itemsByIdEntries.length, 0);
  assert.equal(fallback.masterToItemIdEntries.length, 0);
  assert.equal(fallback.displayNamesBySlugEntries, undefined);
  assert.deepEqual(fallback.categorySlugEntries, dataset.categorySlugEntries);
  assert.equal(fallback.generatedAt, dataset.generatedAt);
});
