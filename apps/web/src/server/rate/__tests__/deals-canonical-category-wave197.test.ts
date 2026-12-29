import assert from 'node:assert/strict';
import { test } from 'node:test';
import type {
  MasterItemLink,
  MasterProduct,
  MerchantOffer,
  RateItem,
  RateItemVariant,
} from '@/lib/rate-api';
import {
  computeCrossPlatformDealRadarFromData,
  getCrossPlatformDealRadar,
  getCrossPlatformDealRadarWithStatus,
  type DealRadarDeps,
  type DealRadarSupabaseClient,
} from '../deals';

process.env.NEXT_PUBLIC_SUPABASE_URL = 'https://stub.supabase.test';
process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY = 'anon-test-key';

const CAT_SMARTPHONES = 'c1000000-0000-4000-8000-000000000001';
const CAT_TABLETS = 'c1000000-0000-4000-8000-000000000002';
const CAT_BANKS = 'c1000000-0000-4000-8000-000000000003';
const CAT_RESTAURANTS = 'c1000000-0000-4000-8000-000000000004';
const CAT_UNMAPPED = 'c1000000-0000-4000-8000-000000000099';

const ITEM_TABLET = '11111111-1111-4111-8111-111111116074';
const ITEM_BANK = '11111111-1111-4111-8111-111111116075';
const ITEM_RESTAURANT = '11111111-1111-4111-8111-111111116076';
const ITEM_UNMAPPED = '11111111-1111-4111-8111-111111116077';

const MASTER_TABLET_128 = '22222222-2222-4222-8222-222222226128';
const MASTER_TABLET_256 = '22222222-2222-4222-8222-222222226256';
const MASTER_BANK_LINKED = '22222222-2222-4222-8222-222222226300';
const MASTER_RESTAURANT_LINKED = '22222222-2222-4222-8222-222222226400';
const MASTER_UNLINKED = '22222222-2222-4222-8222-222222226500';
const MASTER_UNMAPPED_CAT = '22222222-2222-4222-8222-222222226600';

function makeMaster(overrides: Record<string, unknown> = {}): MasterProduct {
  return {
    id: MASTER_TABLET_128,
    slug: 'ipad-pro-m4-128gb',
    name: 'Apple iPad Pro M4 128GB',
    brand: 'Apple',
    model: 'iPad Pro M4',
    model_key: 'apple:ipad-pro-m4:128gb',
    category_id: CAT_SMARTPHONES,
    entity_type: null,
    status: 'published',
    min_price: 22_000_000,
    max_price: 29_000_000,
    merchant_count: 3,
    rating_score: 4.8,
    user_rating_weighted: 4.8,
    average_rating: 4.8,
    expert_rating: 9.0,
    images: ['https://cdn.example.test/ipad-pro-m4.jpg'],
    thumbnail: null,
    metadata: { category_slug: 'smartphones' },
    specifications: { category_slug: 'smartphones' },
    ...overrides,
  } as unknown as MasterProduct;
}

function makeOffer(
  id: string,
  platform: 'shopee' | 'lazada' | 'tiki',
  priceCurrent: number,
  priceOriginal: number | null,
  riskScore: number
): MerchantOffer {
  return {
    id,
    platform,
    url: `https://shop.example.test/${platform}/${id}`,
    price_current: priceCurrent,
    price_original: priceOriginal,
    availability: 'in_stock',
    observed_at: new Date(Date.now() - 86_400_000).toISOString(),
    merchant: {
      id: `merchant-${platform}-${id}`,
      name: `${platform.toUpperCase()} Store ${id}`,
      platform,
      is_official: riskScore <= 10,
      risk_score: riskScore,
      dosafe_risk_score: riskScore,
      review_risk_score: 0,
    },
  } as unknown as MerchantOffer;
}

function makeStandardOffers(prefix: string): MerchantOffer[] {
  return [
    makeOffer(`${prefix}-1`, 'shopee', 22_000_000, 24_000_000, 5),
    makeOffer(`${prefix}-2`, 'lazada', 25_000_000, null, 20),
    makeOffer(`${prefix}-3`, 'tiki', 26_500_000, 35_000_000, 50),
  ];
}

function makeItemLink(
  itemId: string,
  itemSlug: string,
  itemName: string,
  itemCategoryId: string | null,
  variants: RateItemVariant[]
): MasterItemLink {
  const item: RateItem = {
    id: itemId,
    item_key: `key:${itemSlug}`,
    slug: itemSlug,
    name: itemName,
    brand: 'Apple',
    model: itemName,
    category_id: itemCategoryId,
    default_variant_id: variants[0]?.id ?? null,
    min_price: 22_000_000,
    max_price: 29_000_000,
    price_variant_count: variants.length,
    merchant_count: 3,
    listing_count: 3,
    unknown_variant_listing_count: 0,
    updated_at: null,
  };
  return { item, variants };
}

function assertHrefMatchesCategory(entry: {
  categorySlug: string;
  productHref: string;
}): void {
  assert.ok(
    entry.productHref.startsWith(`/${entry.categorySlug}/`) ||
      entry.productHref === `/${entry.categorySlug}`,
    `Expected productHref "${entry.productHref}" to match categorySlug "${entry.categorySlug}"`
  );
}

test('computeCrossPlatformDealRadarFromData aligns categorySlug and productHref across all 3 arrays when Item category overrides master category', () => {
  const categorySlugById = new Map<string, string>([
    [CAT_SMARTPHONES, 'smartphones'],
    [CAT_TABLETS, 'tablets'],
    [CAT_BANKS, 'banks'],
    [CAT_RESTAURANTS, 'restaurants'],
  ]);

  const tabletVariants: RateItemVariant[] = [
    {
      id: MASTER_TABLET_128,
      item_id: ITEM_TABLET,
      slug: 'ipad-pro-m4-128gb',
      name: 'Apple iPad Pro M4 128GB',
      variant_key: '128gb',
      variant_name: '128GB',
      sort_order: 1,
      storage_gb: 128,
      min_price: 22_000_000,
      max_price: 26_500_000,
      merchant_count: 3,
    },
    {
      id: MASTER_TABLET_256,
      item_id: ITEM_TABLET,
      slug: 'ipad-pro-m4-256gb',
      name: 'Apple iPad Pro M4 256GB',
      variant_key: '256gb',
      variant_name: '256GB',
      sort_order: 2,
      storage_gb: 256,
      min_price: 26_000_000,
      max_price: 30_000_000,
      merchant_count: 2,
    },
  ];

  const itemLinks = new Map<string, MasterItemLink>([
    [
      MASTER_TABLET_128,
      makeItemLink(
        ITEM_TABLET,
        'ipad-pro-m4',
        'Apple iPad Pro M4',
        CAT_TABLETS,
        tabletVariants
      ),
    ],
  ]);

  const clusters = [
    {
      master: makeMaster(),
      offers: makeStandardOffers('tab'),
    },
  ];

  const allRadar = computeCrossPlatformDealRadarFromData(clusters, {
    categorySlug: 'all',
    limit: 12,
    itemLinks,
    categorySlugById,
  });

  assert.equal(allRadar.totalClustersAnalyzed, 1);
  assert.equal(allRadar.genuineDeals.length, 1);
  assert.equal(allRadar.fakeSaleTraps.length, 1);
  assert.equal(allRadar.priceSpreadLeaders.length, 1);

  for (const entry of [
    ...allRadar.genuineDeals,
    ...allRadar.fakeSaleTraps,
    ...allRadar.priceSpreadLeaders,
  ]) {
    assert.equal(entry.categorySlug, 'tablets');
    assert.equal(entry.productHref, '/tablets/ipad-pro-m4?v=128gb');
    assert.equal(entry.itemSlug, 'ipad-pro-m4');
    assert.equal(entry.variantKey, '128gb');
    assert.equal(entry.productName, 'Apple iPad Pro M4 128GB');
    assert.ok(entry.displayNames?.vi && entry.displayNames?.en);
    assertHrefMatchesCategory(entry);
  }

  // Filtering by stale master category excludes the linked tablet item
  const staleCategoryRadar = computeCrossPlatformDealRadarFromData(clusters, {
    categorySlug: 'smartphones',
    limit: 12,
    itemLinks,
    categorySlugById,
  });
  assert.equal(staleCategoryRadar.totalClustersAnalyzed, 0);
  assert.equal(staleCategoryRadar.totalOffersAnalyzed, 0);
  assert.equal(staleCategoryRadar.totalMerchantsAnalyzed, 0);
  assert.equal(staleCategoryRadar.genuineDeals.length, 0);
  assert.equal(staleCategoryRadar.fakeSaleTraps.length, 0);
  assert.equal(staleCategoryRadar.priceSpreadLeaders.length, 0);

  // Filtering by canonical item category includes the linked tablet item in all 3 arrays
  const canonicalCategoryRadar = computeCrossPlatformDealRadarFromData(
    clusters,
    {
      categorySlug: 'tablets',
      limit: 12,
      itemLinks,
      categorySlugById,
    }
  );
  assert.equal(canonicalCategoryRadar.totalClustersAnalyzed, 1);
  assert.equal(canonicalCategoryRadar.genuineDeals.length, 1);
  assert.equal(canonicalCategoryRadar.fakeSaleTraps.length, 1);
  assert.equal(canonicalCategoryRadar.priceSpreadLeaders.length, 1);
  for (const entry of [
    ...canonicalCategoryRadar.genuineDeals,
    ...canonicalCategoryRadar.fakeSaleTraps,
    ...canonicalCategoryRadar.priceSpreadLeaders,
  ]) {
    assert.equal(entry.categorySlug, 'tablets');
    assert.equal(entry.productHref, '/tablets/ipad-pro-m4?v=128gb');
    assertHrefMatchesCategory(entry);
  }
});

test('computeCrossPlatformDealRadarFromData skips retail masters linked to non-retail canonical item categories', () => {
  const categorySlugById = new Map<string, string>([
    [CAT_SMARTPHONES, 'smartphones'],
    [CAT_BANKS, 'banks'],
    [CAT_RESTAURANTS, 'restaurants'],
  ]);

  const itemLinks = new Map<string, MasterItemLink>([
    [
      MASTER_BANK_LINKED,
      makeItemLink(ITEM_BANK, 'acme-bank', 'Acme Bank', CAT_BANKS, [
        {
          id: MASTER_BANK_LINKED,
          item_id: ITEM_BANK,
          slug: 'stale-retail-bank',
          name: 'Stale Retail Bank',
          variant_key: 'standard',
          variant_name: 'Standard',
          sort_order: 1,
          storage_gb: null,
          min_price: 22_000_000,
          max_price: 26_500_000,
          merchant_count: 3,
        },
      ]),
    ],
    [
      MASTER_RESTAURANT_LINKED,
      makeItemLink(
        ITEM_RESTAURANT,
        'pho-central',
        'Pho Central',
        CAT_RESTAURANTS,
        [
          {
            id: MASTER_RESTAURANT_LINKED,
            item_id: ITEM_RESTAURANT,
            slug: 'stale-retail-restaurant',
            name: 'Stale Retail Restaurant',
            variant_key: 'standard',
            variant_name: 'Standard',
            sort_order: 1,
            storage_gb: null,
            min_price: 22_000_000,
            max_price: 26_500_000,
            merchant_count: 3,
          },
        ]
      ),
    ],
  ]);

  const clusters = [
    {
      master: makeMaster({
        id: MASTER_BANK_LINKED,
        slug: 'stale-retail-bank',
        name: 'Stale Retail Bank',
        brand: 'Acme',
        entity_type: null,
      }),
      offers: makeStandardOffers('bank'),
    },
    {
      master: makeMaster({
        id: MASTER_RESTAURANT_LINKED,
        slug: 'stale-retail-restaurant',
        name: 'Stale Retail Restaurant',
        brand: 'Pho',
        entity_type: null,
      }),
      offers: makeStandardOffers('rest'),
    },
  ];

  for (const filter of [
    'all',
    'smartphones',
    'banks',
    'restaurants',
  ] as const) {
    const radar = computeCrossPlatformDealRadarFromData(clusters, {
      categorySlug: filter,
      limit: 12,
      itemLinks,
      categorySlugById,
    });
    assert.equal(radar.totalClustersAnalyzed, 0);
    assert.equal(radar.totalOffersAnalyzed, 0);
    assert.equal(radar.totalMerchantsAnalyzed, 0);
    assert.equal(radar.genuineDeals.length, 0);
    assert.equal(radar.fakeSaleTraps.length, 0);
    assert.equal(radar.priceSpreadLeaders.length, 0);
  }
});

test('computeCrossPlatformDealRadarFromData preserves fallback for unlinked masters and unmapped item categories', () => {
  const categorySlugById = new Map<string, string>([
    [CAT_SMARTPHONES, 'smartphones'],
  ]);

  const itemLinks = new Map<string, MasterItemLink>([
    [
      MASTER_UNMAPPED_CAT,
      makeItemLink(
        ITEM_UNMAPPED,
        'unmapped-phone',
        'Unmapped Phone',
        CAT_UNMAPPED,
        [
          {
            id: MASTER_UNMAPPED_CAT,
            item_id: ITEM_UNMAPPED,
            slug: 'unmapped-phone-128gb',
            name: 'Unmapped Phone 128GB',
            variant_key: '128gb',
            variant_name: '128GB',
            sort_order: 1,
            storage_gb: 128,
            min_price: 22_000_000,
            max_price: 26_500_000,
            merchant_count: 3,
          },
        ]
      ),
    ],
  ]);

  const clusters = [
    {
      master: makeMaster({
        id: MASTER_UNLINKED,
        slug: 'unlinked-phone-128gb',
        name: 'Unlinked Phone 128GB',
        brand: 'Legacy',
      }),
      offers: makeStandardOffers('unl'),
    },
    {
      master: makeMaster({
        id: MASTER_UNMAPPED_CAT,
        slug: 'unmapped-phone-128gb',
        name: 'Unmapped Phone 128GB',
        brand: 'Legacy',
      }),
      offers: makeStandardOffers('unm'),
    },
  ];

  const radar = computeCrossPlatformDealRadarFromData(clusters, {
    categorySlug: 'smartphones',
    limit: 12,
    itemLinks,
    categorySlugById,
  });

  assert.equal(radar.totalClustersAnalyzed, 2);
  for (const entry of [
    ...radar.genuineDeals,
    ...radar.fakeSaleTraps,
    ...radar.priceSpreadLeaders,
  ]) {
    assert.equal(entry.categorySlug, 'smartphones');
    assertHrefMatchesCategory(entry);
  }
  const unlinkedDeal = radar.genuineDeals.find(
    (d) => d.productSlug === 'unlinked-phone-128gb'
  );
  assert.equal(unlinkedDeal?.productHref, '/smartphones/unlinked-phone-128gb');
  const unmappedDeal = radar.genuineDeals.find(
    (d) => d.productSlug === 'unmapped-phone-128gb'
  );
  assert.equal(unmappedDeal?.productHref, '/smartphones/unmapped-phone');
});

test('getCrossPlatformDealRadar keeps categorySlug, productHref, and categoryFilter consistent end-to-end', async () => {
  const categorySlugById = new Map<string, string>([
    [CAT_SMARTPHONES, 'smartphones'],
    [CAT_TABLETS, 'tablets'],
    [CAT_BANKS, 'banks'],
  ]);

  const masterTablet = makeMaster();
  const masterBank = makeMaster({
    id: MASTER_BANK_LINKED,
    slug: 'stale-retail-bank',
    name: 'Stale Retail Bank',
    brand: 'Acme',
    entity_type: null,
  });

  const itemLinks = new Map<string, MasterItemLink>([
    [
      MASTER_TABLET_128,
      makeItemLink(
        ITEM_TABLET,
        'ipad-pro-m4',
        'Apple iPad Pro M4',
        CAT_TABLETS,
        [
          {
            id: MASTER_TABLET_128,
            item_id: ITEM_TABLET,
            slug: 'ipad-pro-m4-128gb',
            name: 'Apple iPad Pro M4 128GB',
            variant_key: '128gb',
            variant_name: '128GB',
            sort_order: 1,
            storage_gb: 128,
            min_price: 22_000_000,
            max_price: 26_500_000,
            merchant_count: 3,
          },
          {
            id: MASTER_TABLET_256,
            item_id: ITEM_TABLET,
            slug: 'ipad-pro-m4-256gb',
            name: 'Apple iPad Pro M4 256GB',
            variant_key: '256gb',
            variant_name: '256GB',
            sort_order: 2,
            storage_gb: 256,
            min_price: 26_000_000,
            max_price: 30_000_000,
            merchant_count: 2,
          },
        ]
      ),
    ],
    [
      MASTER_BANK_LINKED,
      makeItemLink(ITEM_BANK, 'acme-bank', 'Acme Bank', CAT_BANKS, [
        {
          id: MASTER_BANK_LINKED,
          item_id: ITEM_BANK,
          slug: 'stale-retail-bank',
          name: 'Stale Retail Bank',
          variant_key: 'standard',
          variant_name: 'Standard',
          sort_order: 1,
          storage_gb: null,
          min_price: 22_000_000,
          max_price: 26_500_000,
          merchant_count: 3,
        },
      ]),
    ],
  ]);

  const deps: DealRadarDeps = {
    getMasterProducts: async () => [masterTablet, masterBank],
    getMasterProductOffersBatch: async () =>
      new Map([
        [MASTER_TABLET_128, makeStandardOffers('tab')],
        [MASTER_BANK_LINKED, makeStandardOffers('bank')],
      ]),
    getItemLinksForMasters: async () => itemLinks,
    getCategorySlugById: async () => categorySlugById,
  };

  const allRes = await getCrossPlatformDealRadar(
    { categorySlug: 'all', limit: 12 },
    deps
  );
  assert.equal(allRes.totalClustersAnalyzed, 1);
  for (const entry of [
    ...allRes.genuineDeals,
    ...allRes.fakeSaleTraps,
    ...allRes.priceSpreadLeaders,
  ]) {
    assert.equal(entry.categorySlug, 'tablets');
    assert.equal(entry.productHref, '/tablets/ipad-pro-m4?v=128gb');
    assertHrefMatchesCategory(entry);
  }

  const smartphonesRes = await getCrossPlatformDealRadar(
    { categorySlug: 'smartphones', limit: 12 },
    deps
  );
  assert.equal(smartphonesRes.totalClustersAnalyzed, 0);
  assert.equal(smartphonesRes.genuineDeals.length, 0);
  assert.equal(smartphonesRes.fakeSaleTraps.length, 0);
  assert.equal(smartphonesRes.priceSpreadLeaders.length, 0);
});

const MASTER_PHONE_OK = '22222222-2222-4222-8222-222222226700';

test('getCrossPlatformDealRadar surfaces cross-category Item deals when mocked getMasterProducts honors categorySlug (DOS/Rate#6092)', async () => {
  const categorySlugById = new Map<string, string>([
    [CAT_SMARTPHONES, 'smartphones'],
    [CAT_TABLETS, 'tablets'],
  ]);

  const masterTablet = makeMaster();
  const masterPhone = makeMaster({
    id: MASTER_PHONE_OK,
    slug: 'iphone-16-128gb',
    name: 'Apple iPhone 16 128GB',
    model: 'iPhone 16',
    model_key: 'apple:iphone-16:128gb',
    category_id: CAT_SMARTPHONES,
    metadata: { category_slug: 'smartphones' },
    specifications: { category_slug: 'smartphones' },
  });
  const allMasters = [masterTablet, masterPhone];

  const itemLinks = new Map<string, MasterItemLink>([
    [
      MASTER_TABLET_128,
      makeItemLink(
        ITEM_TABLET,
        'ipad-pro-m4',
        'Apple iPad Pro M4',
        CAT_TABLETS,
        [
          {
            id: MASTER_TABLET_128,
            item_id: ITEM_TABLET,
            slug: 'ipad-pro-m4-128gb',
            name: 'Apple iPad Pro M4 128GB',
            variant_key: '128gb',
            variant_name: '128GB',
            sort_order: 1,
            storage_gb: 128,
            min_price: 22_000_000,
            max_price: 26_500_000,
            merchant_count: 3,
          },
          {
            id: MASTER_TABLET_256,
            item_id: ITEM_TABLET,
            slug: 'ipad-pro-m4-256gb',
            name: 'Apple iPad Pro M4 256GB',
            variant_key: '256gb',
            variant_name: '256GB',
            sort_order: 2,
            storage_gb: 256,
            min_price: 26_000_000,
            max_price: 30_000_000,
            merchant_count: 2,
          },
        ]
      ),
    ],
  ]);

  // Mocked master reader strictly honors params.categorySlug against master.category_id.
  const deps: DealRadarDeps = {
    getMasterProducts: async (params) => {
      const requested = params?.categorySlug;
      if (!requested) return allMasters;
      return allMasters.filter(
        (m) =>
          (m.category_id ? categorySlugById.get(m.category_id) : undefined) ===
          requested
      );
    },
    getMasterProductOffersBatch: async () =>
      new Map([
        [MASTER_TABLET_128, makeStandardOffers('tab')],
        [MASTER_PHONE_OK, makeStandardOffers('ph')],
      ]),
    getItemLinksForMasters: async () => itemLinks,
    getCategorySlugById: async () => categorySlugById,
  };

  const smartphonesRes = await getCrossPlatformDealRadar(
    { categorySlug: 'smartphones', limit: 12 },
    deps
  );
  assert.equal(smartphonesRes.totalClustersAnalyzed, 1);
  assert.deepEqual(
    smartphonesRes.genuineDeals.map((d) => d.productSlug),
    ['iphone-16-128gb']
  );

  const tabletsRes = await getCrossPlatformDealRadar(
    { categorySlug: 'tablets', limit: 12 },
    deps
  );
  assert.equal(tabletsRes.totalClustersAnalyzed, 1);
  assert.deepEqual(
    tabletsRes.genuineDeals.map((d) => d.productSlug),
    ['ipad-pro-m4-128gb']
  );
  for (const entry of [
    ...tabletsRes.genuineDeals,
    ...tabletsRes.fakeSaleTraps,
    ...tabletsRes.priceSpreadLeaders,
  ]) {
    assert.equal(entry.categorySlug, 'tablets');
    assert.equal(entry.productHref, '/tablets/ipad-pro-m4?v=128gb');
    assertHrefMatchesCategory(entry);
  }

  const allRes = await getCrossPlatformDealRadar(
    { categorySlug: 'all', limit: 12 },
    deps
  );
  assert.equal(allRes.totalClustersAnalyzed, 2);
  assert.deepEqual(allRes.genuineDeals.map((d) => d.productSlug).sort(), [
    'ipad-pro-m4-128gb',
    'iphone-16-128gb',
  ]);
  assert.equal(allRes.fakeSaleTraps.length, 2);
  assert.equal(allRes.priceSpreadLeaders.length, 2);
});

function makeClientOfferRows(
  clusterId: string,
  prefix: string
): Array<Record<string, unknown>> {
  const observedAt = new Date(Date.now() - 86_400_000).toISOString();
  return [
    {
      id: `${prefix}-1`,
      cluster_id: clusterId,
      platform: 'shopee',
      url: `https://shop.example.test/shopee/${prefix}-1`,
      price_current: 22_000_000,
      price_original: 24_000_000,
      availability: 'in_stock',
      observed_at: observedAt,
      merchant_id: `merchant-shopee-${prefix}-1`,
      merchant_name: `SHOPEE Store ${prefix}-1`,
      merchant_is_official: true,
      threat_source: 'dosafe',
      dosafe_risk_score: 5,
      review_risk_score: 0,
    },
    {
      id: `${prefix}-2`,
      cluster_id: clusterId,
      platform: 'lazada',
      url: `https://shop.example.test/lazada/${prefix}-2`,
      price_current: 25_000_000,
      price_original: null,
      availability: 'in_stock',
      observed_at: observedAt,
      merchant_id: `merchant-lazada-${prefix}-2`,
      merchant_name: `LAZADA Store ${prefix}-2`,
      merchant_is_official: false,
      threat_source: 'dosafe',
      dosafe_risk_score: 20,
      review_risk_score: 0,
    },
    {
      id: `${prefix}-3`,
      cluster_id: clusterId,
      platform: 'tiki',
      url: `https://shop.example.test/tiki/${prefix}-3`,
      price_current: 26_500_000,
      price_original: 35_000_000,
      availability: 'in_stock',
      observed_at: observedAt,
      merchant_id: `merchant-tiki-${prefix}-3`,
      merchant_name: `TIKI Store ${prefix}-3`,
      merchant_is_official: false,
      threat_source: 'dosafe',
      dosafe_risk_score: 50,
      review_risk_score: 0,
    },
  ];
}

function makeCategoryHonoringClient(options: {
  itemsError?: { code?: string; message: string; status?: number } | null;
}): DealRadarSupabaseClient {
  const categories = [
    { id: CAT_SMARTPHONES, slug: 'smartphones' },
    { id: CAT_TABLETS, slug: 'tablets' },
  ];
  const itemRow = {
    id: ITEM_TABLET,
    item_key: 'key:ipad-pro-m4',
    slug: 'ipad-pro-m4',
    name: 'Apple iPad Pro M4',
    brand: 'Apple',
    model: 'iPad Pro M4',
    category_id: CAT_TABLETS,
    status: 'published',
    default_variant_id: MASTER_TABLET_128,
    min_price: 22_000_000,
    max_price: 29_000_000,
    price_variant_count: 1,
    merchant_count: 3,
    listing_count: 3,
    unknown_variant_listing_count: 0,
    updated_at: null,
  };
  const masterRows: Array<Record<string, unknown>> = [
    {
      ...(makeMaster({
        item_id: ITEM_TABLET,
        variant_key: '128gb',
        variant_name: '128GB',
        sort_order: 1,
        storage_gb: 128,
      }) as unknown as Record<string, unknown>),
    },
    {
      ...(makeMaster({
        id: MASTER_PHONE_OK,
        slug: 'iphone-16-128gb',
        name: 'Apple iPhone 16 128GB',
        model: 'iPhone 16',
        model_key: 'apple:iphone-16:128gb',
        category_id: CAT_SMARTPHONES,
        item_id: null,
      }) as unknown as Record<string, unknown>),
    },
  ];
  const offerRows = [
    ...makeClientOfferRows(MASTER_TABLET_128, 'ctab'),
    ...makeClientOfferRows(MASTER_PHONE_OK, 'cph'),
  ];

  const makeQuery = (table: string, cols: string) => {
    const eqFilters: Array<[string, unknown]> = [];
    const inFilters: Array<[string, unknown[]]> = [];

    const execute = async () => {
      if (table === 'categories') {
        return { data: categories, error: null };
      }
      if (table === 'items') {
        if (options.itemsError) {
          return {
            data: null,
            error: options.itemsError,
            status: options.itemsError.status ?? 400,
          };
        }
        let rows = [itemRow];
        for (const [k, v] of eqFilters) {
          rows = rows.filter((r) => (r as Record<string, unknown>)[k] === v);
        }
        for (const [k, vals] of inFilters) {
          rows = rows.filter((r) =>
            vals.includes((r as Record<string, unknown>)[k])
          );
        }
        if (cols === 'id') {
          return { data: rows.map((r) => ({ id: r.id })), error: null };
        }
        return { data: rows, error: null };
      }
      if (table === 'master_products') {
        let rows = [...masterRows];
        for (const [k, v] of eqFilters) {
          rows = rows.filter((r) => r[k] === v);
        }
        for (const [k, vals] of inFilters) {
          rows = rows.filter((r) => vals.includes(r[k]));
        }
        return { data: rows, error: null };
      }
      if (table === 'v_products_with_merchant_trust') {
        let rows = [...offerRows];
        for (const [k, vals] of inFilters) {
          rows = rows.filter((r) => vals.includes(r[k]));
        }
        return { data: rows, error: null };
      }
      return { data: [], error: null };
    };

    const builder: Record<string, unknown> = {
      eq(k: string, v: unknown) {
        eqFilters.push([k, v]);
        return builder;
      },
      in(k: string, vals: unknown[]) {
        inFilters.push([k, vals]);
        return builder;
      },
      gte() {
        return builder;
      },
      order() {
        return builder;
      },
      limit() {
        return builder;
      },
      then(
        onFulfilled: (v: unknown) => unknown,
        onRejected?: (e: unknown) => unknown
      ) {
        return execute().then(onFulfilled, onRejected);
      },
    };
    return builder;
  };

  return {
    from(table: string) {
      return {
        select(cols: string) {
          return makeQuery(table, cols);
        },
      };
    },
  };
}

test('getCrossPlatformDealRadarWithStatus loads linked Item masters from client when master_products honors category_id (DOS/Rate#6092)', async () => {
  const client = makeCategoryHonoringClient({});

  const smartphones = await getCrossPlatformDealRadarWithStatus(
    { categorySlug: 'smartphones', limit: 12 },
    { client }
  );
  assert.equal(smartphones.degraded, false);
  assert.equal(smartphones.radar.totalClustersAnalyzed, 1);
  assert.deepEqual(
    smartphones.radar.genuineDeals.map((d) => d.productSlug),
    ['iphone-16-128gb']
  );

  const tablets = await getCrossPlatformDealRadarWithStatus(
    { categorySlug: 'tablets', limit: 12 },
    { client }
  );
  assert.equal(tablets.degraded, false);
  assert.equal(tablets.radar.totalClustersAnalyzed, 1);
  assert.deepEqual(
    tablets.radar.genuineDeals.map((d) => d.productSlug),
    ['ipad-pro-m4-128gb']
  );
  assert.equal(tablets.radar.genuineDeals[0]?.categorySlug, 'tablets');
  assert.equal(
    tablets.radar.genuineDeals[0]?.productHref,
    '/tablets/ipad-pro-m4'
  );

  const all = await getCrossPlatformDealRadarWithStatus(
    { categorySlug: 'all', limit: 12 },
    { client }
  );
  assert.equal(all.degraded, false);
  assert.equal(all.radar.totalClustersAnalyzed, 2);
  assert.deepEqual(all.radar.genuineDeals.map((d) => d.productSlug).sort(), [
    'ipad-pro-m4-128gb',
    'iphone-16-128gb',
  ]);
});

test('getCrossPlatformDealRadarWithStatus distinguishes missing items schema from transient errors (DOS/Rate#6092)', async () => {
  const missingSchemaClient = makeCategoryHonoringClient({
    itemsError: { code: '42P01', message: 'relation items does not exist' },
  });
  const missingRes = await getCrossPlatformDealRadarWithStatus(
    { categorySlug: 'tablets', limit: 12 },
    { client: missingSchemaClient }
  );
  assert.equal(missingRes.itemLinksDegraded, false);
  assert.equal(missingRes.degraded, false);
  assert.equal(missingRes.radar.totalClustersAnalyzed, 0);

  const transientErrClient = makeCategoryHonoringClient({
    itemsError: { code: '57014', message: 'statement timeout', status: 500 },
  });
  const transientRes = await getCrossPlatformDealRadarWithStatus(
    { categorySlug: 'tablets', limit: 12 },
    { client: transientErrClient }
  );
  assert.equal(transientRes.itemLinksDegraded, true);
  assert.equal(transientRes.degraded, true);
});
