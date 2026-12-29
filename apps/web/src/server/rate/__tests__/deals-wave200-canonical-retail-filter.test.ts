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
  getCrossPlatformDealRadarWithStatus,
  type DealRadarSupabaseClient,
} from '../deals';

process.env.NEXT_PUBLIC_SUPABASE_URL = 'https://stub.supabase.test';
process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY = 'anon-test-key';

const CAT_SMARTPHONES = 'c2000000-0000-4000-8000-000000000101';
const CAT_TABLETS = 'c2000000-0000-4000-8000-000000000102';
const CAT_RESTAURANTS = 'c2000000-0000-4000-8000-000000000103';
const CAT_BANKS = 'c2000000-0000-4000-8000-000000000104';

const ITEM_TABLET = '11111111-1111-4111-8111-111111119101';
const ITEM_PHONE = '11111111-1111-4111-8111-111111119102';

const MASTER_STALE_PLACE_LINKED = '22222222-2222-4222-8222-222222229101';
const MASTER_STALE_ORG_LINKED = '22222222-2222-4222-8222-222222229102';
const MASTER_EXPLICIT_PLACE = '22222222-2222-4222-8222-222222229103';
const MASTER_EXPLICIT_ORG = '22222222-2222-4222-8222-222222229104';
const MASTER_STALE_PLACE_UNLINKED = '22222222-2222-4222-8222-222222229105';
const MASTER_STALE_ORG_UNLINKED = '22222222-2222-4222-8222-222222229106';

function makeMaster(overrides: Record<string, unknown> = {}): MasterProduct {
  return {
    id: MASTER_STALE_PLACE_LINKED,
    slug: 'stale-place-tablet-128gb',
    name: 'Stale Place Tablet 128GB',
    brand: 'Acme',
    model: 'Stale Place Tablet',
    model_key: 'acme:stale-place-tablet:128gb',
    category_id: CAT_RESTAURANTS,
    item_id: null,
    variant_key: '128gb',
    variant_name: '128GB',
    sort_order: 1,
    storage_gb: 128,
    entity_type: 'product',
    status: 'published',
    min_price: 10_000_000,
    max_price: 14_000_000,
    merchant_count: 5,
    rating_score: 4.8,
    user_rating_weighted: 4.8,
    average_rating: 4.8,
    expert_rating: 9.0,
    images: ['https://cdn.example.test/device.jpg'],
    thumbnail: null,
    metadata: { category_slug: 'restaurants' },
    specifications: { category_slug: 'restaurants' },
    ...overrides,
  } as unknown as MasterProduct;
}

function makeMerchantOffers(prefix: string): MerchantOffer[] {
  const observedAt = new Date(Date.now() - 86_400_000).toISOString();
  return [
    {
      id: `${prefix}-1`,
      platform: 'shopee',
      url: `https://shop.example.test/shopee/${prefix}-1`,
      price_current: 10_000_000,
      price_original: 12_000_000,
      availability: 'in_stock',
      observed_at: observedAt,
      merchant: {
        id: `merchant-shopee-${prefix}-1`,
        name: `SHOPEE Store ${prefix}-1`,
        platform: 'shopee',
        is_official: true,
        risk_score: 5,
        dosafe_risk_score: 5,
        review_risk_score: 0,
      },
    },
    {
      id: `${prefix}-2`,
      platform: 'lazada',
      url: `https://shop.example.test/lazada/${prefix}-2`,
      price_current: 12_000_000,
      price_original: null,
      availability: 'in_stock',
      observed_at: observedAt,
      merchant: {
        id: `merchant-lazada-${prefix}-2`,
        name: `LAZADA Store ${prefix}-2`,
        platform: 'lazada',
        is_official: false,
        risk_score: 20,
        dosafe_risk_score: 20,
        review_risk_score: 0,
      },
    },
    {
      id: `${prefix}-3`,
      platform: 'tiki',
      url: `https://shop.example.test/tiki/${prefix}-3`,
      price_current: 13_000_000,
      price_original: 18_000_000,
      availability: 'in_stock',
      observed_at: observedAt,
      merchant: {
        id: `merchant-tiki-${prefix}-3`,
        name: `TIKI Store ${prefix}-3`,
        platform: 'tiki',
        is_official: false,
        risk_score: 50,
        dosafe_risk_score: 50,
        review_risk_score: 0,
      },
    },
  ] as unknown as MerchantOffer[];
}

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
      price_current: 10_000_000,
      price_original: 12_000_000,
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
      price_current: 12_000_000,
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
      price_current: 13_000_000,
      price_original: 18_000_000,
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

function makeItemLink(
  itemId: string,
  slug: string,
  categoryId: string,
  masterId: string
): MasterItemLink {
  const variant: RateItemVariant = {
    id: masterId,
    item_id: itemId,
    slug: `${slug}-128gb`,
    name: `${slug} 128GB`,
    variant_key: '128gb',
    variant_name: '128GB',
    sort_order: 1,
    storage_gb: 128,
    min_price: 10_000_000,
    max_price: 13_000_000,
    merchant_count: 5,
  };
  const item: RateItem = {
    id: itemId,
    item_key: `key:${slug}`,
    slug,
    name: slug,
    brand: 'Acme',
    model: slug,
    category_id: categoryId,
    default_variant_id: masterId,
    min_price: 10_000_000,
    max_price: 13_000_000,
    price_variant_count: 1,
    merchant_count: 5,
    listing_count: 3,
    unknown_variant_listing_count: 0,
    updated_at: null,
  };
  return { item, variants: [variant] };
}

test('retains retail masters with stale place/organization category when linked canonical Item is retail (DOS/Rate#6127)', async () => {
  const categorySlugById = new Map<string, string>([
    [CAT_SMARTPHONES, 'smartphones'],
    [CAT_TABLETS, 'tablets'],
    [CAT_RESTAURANTS, 'restaurants'],
    [CAT_BANKS, 'banks'],
  ]);

  const stalePlaceLinked = makeMaster({
    id: MASTER_STALE_PLACE_LINKED,
    slug: 'stale-place-tablet-128gb',
    name: 'Stale Place Tablet 128GB',
    category_id: CAT_RESTAURANTS,
    entity_type: 'product',
    metadata: { category_slug: 'restaurants' },
    specifications: { category_slug: 'restaurants' },
  });
  const staleOrgLinked = makeMaster({
    id: MASTER_STALE_ORG_LINKED,
    slug: 'stale-org-phone-128gb',
    name: 'Stale Org Phone 128GB',
    category_id: CAT_BANKS,
    entity_type: null,
    metadata: { category_slug: 'banks' },
    specifications: { category_slug: 'banks' },
  });

  const itemLinks = new Map<string, MasterItemLink>([
    [
      MASTER_STALE_PLACE_LINKED,
      makeItemLink(
        ITEM_TABLET,
        'acme-tablet',
        CAT_TABLETS,
        MASTER_STALE_PLACE_LINKED
      ),
    ],
    [
      MASTER_STALE_ORG_LINKED,
      makeItemLink(
        ITEM_PHONE,
        'acme-phone',
        CAT_SMARTPHONES,
        MASTER_STALE_ORG_LINKED
      ),
    ],
  ]);

  const offersRequestedIds: string[][] = [];
  const itemLinksRequestedIds: string[][] = [];

  const res = await getCrossPlatformDealRadarWithStatus(
    { categorySlug: 'all', limit: 12 },
    {
      getMasterProducts: async () => [stalePlaceLinked, staleOrgLinked],
      getMasterProductOffersBatch: async (ids) => {
        offersRequestedIds.push([...ids]);
        return new Map([
          [MASTER_STALE_PLACE_LINKED, makeMerchantOffers('sp')],
          [MASTER_STALE_ORG_LINKED, makeMerchantOffers('so')],
        ]);
      },
      getItemLinksForMasters: async (ids) => {
        itemLinksRequestedIds.push([...ids]);
        return itemLinks;
      },
      getCategorySlugById: async () => categorySlugById,
    }
  );

  assert.equal(res.degraded, false);
  assert.deepEqual(offersRequestedIds, [
    [MASTER_STALE_PLACE_LINKED, MASTER_STALE_ORG_LINKED],
  ]);
  assert.deepEqual(itemLinksRequestedIds, [
    [MASTER_STALE_PLACE_LINKED, MASTER_STALE_ORG_LINKED],
  ]);
  assert.equal(res.radar.totalClustersAnalyzed, 2);
  assert.deepEqual(
    res.radar.genuineDeals
      .map((d) => ({
        productSlug: d.productSlug,
        categorySlug: d.categorySlug,
        productHref: d.productHref,
      }))
      .sort((a, b) => a.productSlug.localeCompare(b.productSlug)),
    [
      {
        productSlug: 'stale-org-phone-128gb',
        categorySlug: 'smartphones',
        productHref: '/smartphones/acme-phone',
      },
      {
        productSlug: 'stale-place-tablet-128gb',
        categorySlug: 'tablets',
        productHref: '/tablets/acme-tablet',
      },
    ]
  );
  assert.equal(res.radar.fakeSaleTraps.length, 2);
  assert.equal(res.radar.priceSpreadLeaders.length, 2);
});

test('excludes explicit entity_type place and organization before fetching offers or itemLinks (DOS/Rate#6127)', async () => {
  const categorySlugById = new Map<string, string>([
    [CAT_SMARTPHONES, 'smartphones'],
    [CAT_RESTAURANTS, 'restaurants'],
    [CAT_BANKS, 'banks'],
  ]);

  const explicitPlace = makeMaster({
    id: MASTER_EXPLICIT_PLACE,
    slug: 'explicit-place-entity',
    name: 'Explicit Place Entity',
    category_id: CAT_SMARTPHONES,
    entity_type: 'place',
    metadata: { category_slug: 'smartphones' },
    specifications: { category_slug: 'smartphones' },
  });
  const explicitOrg = makeMaster({
    id: MASTER_EXPLICIT_ORG,
    slug: 'explicit-org-entity',
    name: 'Explicit Org Entity',
    category_id: CAT_SMARTPHONES,
    entity_type: 'organization',
    metadata: { category_slug: 'smartphones' },
    specifications: { category_slug: 'smartphones' },
  });

  let offersCalled = false;
  let itemLinksCalled = false;

  const res = await getCrossPlatformDealRadarWithStatus(
    { categorySlug: 'all', limit: 12 },
    {
      getMasterProducts: async () => [explicitPlace, explicitOrg],
      getMasterProductOffersBatch: async () => {
        offersCalled = true;
        return new Map();
      },
      getItemLinksForMasters: async () => {
        itemLinksCalled = true;
        return new Map();
      },
      getCategorySlugById: async () => categorySlugById,
    }
  );

  assert.equal(offersCalled, false);
  assert.equal(itemLinksCalled, false);
  assert.equal(res.degraded, false);
  assert.equal(res.radar.totalClustersAnalyzed, 0);
  assert.equal(res.radar.genuineDeals.length, 0);
  assert.equal(res.radar.fakeSaleTraps.length, 0);
  assert.equal(res.radar.priceSpreadLeaders.length, 0);
});

test('excludes non-retail master categories with no linked retail Item after canonical resolution (DOS/Rate#6127)', async () => {
  const categorySlugById = new Map<string, string>([
    [CAT_SMARTPHONES, 'smartphones'],
    [CAT_RESTAURANTS, 'restaurants'],
    [CAT_BANKS, 'banks'],
  ]);

  const unlinkedPlaceCat = makeMaster({
    id: MASTER_STALE_PLACE_UNLINKED,
    slug: 'unlinked-restaurant-cat',
    name: 'Unlinked Restaurant Cat',
    category_id: CAT_RESTAURANTS,
    entity_type: 'product',
    metadata: { category_slug: 'restaurants' },
    specifications: { category_slug: 'restaurants' },
  });
  const unlinkedOrgCat = makeMaster({
    id: MASTER_STALE_ORG_UNLINKED,
    slug: 'unlinked-bank-cat',
    name: 'Unlinked Bank Cat',
    category_id: CAT_BANKS,
    entity_type: null,
    metadata: { category_slug: 'banks' },
    specifications: { category_slug: 'banks' },
  });
  const explicitPlace = makeMaster({
    id: MASTER_EXPLICIT_PLACE,
    slug: 'explicit-place-mixed',
    name: 'Explicit Place Mixed',
    category_id: CAT_SMARTPHONES,
    entity_type: 'place',
    metadata: { category_slug: 'smartphones' },
    specifications: { category_slug: 'smartphones' },
  });

  const offersRequestedIds: string[][] = [];
  const itemLinksRequestedIds: string[][] = [];

  const res = await getCrossPlatformDealRadarWithStatus(
    { categorySlug: 'all', limit: 12 },
    {
      getMasterProducts: async () => [
        unlinkedPlaceCat,
        unlinkedOrgCat,
        explicitPlace,
      ],
      getMasterProductOffersBatch: async (ids) => {
        offersRequestedIds.push([...ids]);
        return new Map([
          [MASTER_STALE_PLACE_UNLINKED, makeMerchantOffers('up')],
          [MASTER_STALE_ORG_UNLINKED, makeMerchantOffers('uo')],
          [MASTER_EXPLICIT_PLACE, makeMerchantOffers('ep')],
        ]);
      },
      getItemLinksForMasters: async (ids) => {
        itemLinksRequestedIds.push([...ids]);
        return new Map();
      },
      getCategorySlugById: async () => categorySlugById,
    }
  );

  assert.equal(res.degraded, false);
  // Pre-filter passes unlinked retail/null entities so itemLinks can be checked,
  // while explicit entity_type='place' is still excluded before fetching.
  assert.deepEqual(offersRequestedIds, [
    [MASTER_STALE_PLACE_UNLINKED, MASTER_STALE_ORG_UNLINKED],
  ]);
  assert.deepEqual(itemLinksRequestedIds, [
    [MASTER_STALE_PLACE_UNLINKED, MASTER_STALE_ORG_UNLINKED],
  ]);
  // Final exclusion in computeCrossPlatformDealRadarFromData drops both
  // because canonicalTarget.categorySlug stays non-retail without an Item link.
  assert.equal(res.radar.totalClustersAnalyzed, 0);
  assert.equal(res.radar.totalOffersAnalyzed, 0);
  assert.equal(res.radar.totalMerchantsAnalyzed, 0);
  assert.equal(res.radar.genuineDeals.length, 0);
  assert.equal(res.radar.fakeSaleTraps.length, 0);
  assert.equal(res.radar.priceSpreadLeaders.length, 0);
});

test('client path defers master category exclusion until canonical Item resolution and skips explicit place/org before offer query (DOS/Rate#6127)', async () => {
  const categories = [
    { id: CAT_SMARTPHONES, slug: 'smartphones' },
    { id: CAT_TABLETS, slug: 'tablets' },
    { id: CAT_RESTAURANTS, slug: 'restaurants' },
    { id: CAT_BANKS, slug: 'banks' },
  ];
  const items = [
    {
      id: ITEM_TABLET,
      item_key: 'key:client-tablet',
      slug: 'client-tablet',
      name: 'Client Tablet',
      brand: 'Acme',
      model: 'Client Tablet',
      category_id: CAT_TABLETS,
      status: 'published',
      default_variant_id: MASTER_STALE_PLACE_LINKED,
      min_price: 10_000_000,
      max_price: 13_000_000,
      price_variant_count: 1,
      merchant_count: 5,
      listing_count: 3,
      unknown_variant_listing_count: 0,
      updated_at: null,
    },
  ];
  const masterRows: Array<Record<string, unknown>> = [
    {
      ...(makeMaster({
        id: MASTER_STALE_PLACE_LINKED,
        slug: 'client-stale-place-tablet-128gb',
        name: 'Client Stale Place Tablet 128GB',
        category_id: CAT_RESTAURANTS,
        item_id: ITEM_TABLET,
        entity_type: 'product',
        metadata: { category_slug: 'restaurants' },
        specifications: { category_slug: 'restaurants' },
      }) as unknown as Record<string, unknown>),
    },
    {
      ...(makeMaster({
        id: MASTER_STALE_ORG_UNLINKED,
        slug: 'client-unlinked-bank',
        name: 'Client Unlinked Bank',
        category_id: CAT_BANKS,
        item_id: null,
        entity_type: null,
        metadata: { category_slug: 'banks' },
        specifications: { category_slug: 'banks' },
      }) as unknown as Record<string, unknown>),
    },
    {
      ...(makeMaster({
        id: MASTER_EXPLICIT_ORG,
        slug: 'client-explicit-org',
        name: 'Client Explicit Org',
        category_id: CAT_SMARTPHONES,
        item_id: ITEM_TABLET,
        entity_type: 'organization',
        metadata: { category_slug: 'smartphones' },
        specifications: { category_slug: 'smartphones' },
      }) as unknown as Record<string, unknown>),
    },
  ];
  const offerRows = [
    ...makeClientOfferRows(MASTER_STALE_PLACE_LINKED, 'csp'),
    ...makeClientOfferRows(MASTER_STALE_ORG_UNLINKED, 'cuo'),
    ...makeClientOfferRows(MASTER_EXPLICIT_ORG, 'ceo'),
  ];

  const offerClusterIdQueries: string[][] = [];

  const client: DealRadarSupabaseClient = {
    from(table: string) {
      return {
        select(cols: string) {
          const eqFilters: Array<[string, unknown]> = [];
          const inFilters: Array<[string, unknown[]]> = [];
          const execute = async () => {
            if (table === 'categories') {
              return { data: categories, error: null };
            }
            if (table === 'items') {
              let rows = [...items];
              for (const [k, v] of eqFilters) {
                rows = rows.filter(
                  (r) => (r as Record<string, unknown>)[k] === v
                );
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
              for (const [k, vals] of inFilters) {
                if (k === 'cluster_id') {
                  offerClusterIdQueries.push(vals as string[]);
                }
              }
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
            gt() {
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
        },
      };
    },
  };

  const allRes = await getCrossPlatformDealRadarWithStatus(
    { categorySlug: 'all', limit: 12 },
    { client }
  );

  assert.equal(allRes.degraded, false);
  assert.deepEqual(offerClusterIdQueries, [
    [MASTER_STALE_PLACE_LINKED, MASTER_STALE_ORG_UNLINKED],
  ]);
  assert.equal(allRes.radar.totalClustersAnalyzed, 1);
  assert.equal(allRes.radar.genuineDeals.length, 1);
  assert.equal(
    allRes.radar.genuineDeals[0]?.productSlug,
    'client-stale-place-tablet-128gb'
  );
  assert.equal(allRes.radar.genuineDeals[0]?.categorySlug, 'tablets');
  assert.equal(
    allRes.radar.genuineDeals[0]?.productHref,
    '/tablets/client-tablet?v=128gb'
  );

  offerClusterIdQueries.length = 0;

  const tabletsRes = await getCrossPlatformDealRadarWithStatus(
    { categorySlug: 'tablets', limit: 12 },
    { client }
  );

  assert.equal(tabletsRes.degraded, false);
  assert.deepEqual(offerClusterIdQueries, [[MASTER_STALE_PLACE_LINKED]]);
  assert.equal(tabletsRes.radar.totalClustersAnalyzed, 1);
  assert.equal(tabletsRes.radar.genuineDeals.length, 1);
  assert.equal(
    tabletsRes.radar.genuineDeals[0]?.productSlug,
    'client-stale-place-tablet-128gb'
  );
  assert.equal(tabletsRes.radar.genuineDeals[0]?.categorySlug, 'tablets');
  assert.equal(
    tabletsRes.radar.genuineDeals[0]?.productHref,
    '/tablets/client-tablet?v=128gb'
  );
});
