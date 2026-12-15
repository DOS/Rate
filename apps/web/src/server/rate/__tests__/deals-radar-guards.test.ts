import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createClient } from '@supabase/supabase-js';
import {
  RateDataUnavailableError,
  type MasterItemLink,
  type MasterProduct,
  type MerchantOffer,
  type RateItem,
  type RateItemVariant,
} from '@/lib/rate-api';
import { EMPTY_RADAR_SIGNAL } from '@/lib/deal-radar';
import {
  computeCrossPlatformDealRadarFromData,
  computeProductRadarSignal,
  getCrossPlatformDealRadar,
  normalizeDealRadarOptions,
  type DealRadarDeps,
  type DealRadarSupabaseClient,
} from '../deals';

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
      }
    );
  }

  // Limit boundaries
  assert.equal(normalizeDealRadarOptions({ limit: 0 }).limit, 12);
  assert.equal(normalizeDealRadarOptions({ limit: -5 }).limit, 12);
  assert.equal(normalizeDealRadarOptions({ limit: Number.NaN }).limit, 12);
  assert.equal(normalizeDealRadarOptions({ limit: 999 }).limit, 50);

  // Object.prototype pollution does not leak into empty or omitted options
  await withPollutedPrototypes(
    {
      categorySlug: 'laptops',
      platform: 'tiki',
      limit: 42,
    },
    {},
    () => {
      assert.deepEqual(normalizeDealRadarOptions({}), {
        categoryFilter: 'all',
        platformFilter: 'all',
        limit: 12,
      });
      assert.deepEqual(normalizeDealRadarOptions(Object.create(null)), {
        categoryFilter: 'all',
        platformFilter: 'all',
        limit: 12,
      });
      assert.deepEqual(normalizeDealRadarOptions(undefined), {
        categoryFilter: 'all',
        platformFilter: 'all',
        limit: 12,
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
              risk_score: 5,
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
              risk_score: 40,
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
                  risk_score: o.merchant.risk_score,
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

      // Malformed non-plain DB response { data } does not inherit Object.prototype.error/data
      const nonPlainDbClient: DealRadarSupabaseClient = {
        rpc: async () => [],
        from: () => ({
          select: async () => new Date(),
        }),
      };
      const emptyFromBadDb = await getCrossPlatformDealRadar(
        { limit: 10 },
        { client: nonPlainDbClient }
      );
      assert.equal(emptyFromBadDb.totalClustersAnalyzed, 0);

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
