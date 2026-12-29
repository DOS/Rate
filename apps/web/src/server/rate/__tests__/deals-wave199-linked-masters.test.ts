import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  resetRateClientForTests,
  setRateClientForTests,
  type MasterItemLink,
  type MasterProduct,
  type MerchantOffer,
  type RateItem,
  type RateItemVariant,
} from '@/lib/rate-api';
import {
  getCrossPlatformDealRadarWithStatus,
  type DealRadarSupabaseClient,
} from '../deals';

process.env.NEXT_PUBLIC_SUPABASE_URL = 'https://stub.supabase.test';
process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY = 'anon-test-key';

const CAT_SMARTPHONES = 'c2000000-0000-4000-8000-000000000001';
const CAT_TABLETS = 'c2000000-0000-4000-8000-000000000002';

const ITEM_DRAFT_HIGH = '11111111-1111-4111-8111-111111119001';
const ITEM_UNPRICED_HIGH = '11111111-1111-4111-8111-111111119002';
const ITEM_PUB_TIE_B = '11111111-1111-4111-8111-111111119020';
const ITEM_PUB_TIE_A = '11111111-1111-4111-8111-111111119010';
const ITEM_ARCHIVED_HIGH = '11111111-1111-4111-8111-111111119003';

const MASTER_PUB_A = '22222222-2222-4222-8222-222222229010';
const MASTER_PUB_B = '22222222-2222-4222-8222-222222229020';
const MASTER_DIRECT_TABLET = '22222222-2222-4222-8222-222222229030';

interface RecordedStep {
  readonly method: string;
  readonly args: unknown[];
}

interface RecordedQuery {
  readonly table: string;
  readonly cols: string;
  readonly steps: RecordedStep[];
}

function makeMasterRow(
  overrides: Record<string, unknown> = {}
): Record<string, unknown> {
  return {
    id: MASTER_PUB_A,
    slug: 'tablet-tie-a',
    name: 'Tablet Tie A 128GB',
    brand: 'Acme',
    model: 'Tablet Tie A',
    model_key: 'acme:tablet-tie-a:128gb',
    category_id: CAT_SMARTPHONES,
    item_id: ITEM_PUB_TIE_A,
    variant_key: '128gb',
    variant_name: '128GB',
    sort_order: 1,
    storage_gb: 128,
    entity_type: null,
    status: 'published',
    min_price: 10_000_000,
    max_price: 14_000_000,
    merchant_count: 5,
    rating_score: 4.8,
    user_rating_weighted: 4.8,
    average_rating: 4.8,
    expert_rating: 9.0,
    images: ['https://cdn.example.test/tablet.jpg'],
    thumbnail: null,
    metadata: { category_slug: 'smartphones' },
    specifications: { category_slug: 'smartphones' },
    ...overrides,
  };
}

function makeOfferRows(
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

test('fetchLinkedItemMastersFromClientWithStatus filters published priced items before limit and adds id asc tie-breaker on items and master_products', async () => {
  const queries: RecordedQuery[] = [];

  const categories = [
    { id: CAT_SMARTPHONES, slug: 'smartphones' },
    { id: CAT_TABLETS, slug: 'tablets' },
  ];

  // Deliberately include higher merchant_count unpublished/unpriced items so
  // omitting eq('status', 'published') or gt('price_variant_count', 0) before
  // limit would crowd out the published priced items.
  const items = [
    {
      id: ITEM_DRAFT_HIGH,
      item_key: 'key:draft',
      slug: 'draft-tablet',
      name: 'Draft Tablet',
      brand: 'Acme',
      model: 'Draft',
      category_id: CAT_TABLETS,
      status: 'draft',
      price_variant_count: 3,
      merchant_count: 99,
      default_variant_id: null,
      min_price: 10_000_000,
      max_price: 14_000_000,
      listing_count: 3,
      unknown_variant_listing_count: 0,
      updated_at: null,
    },
    {
      id: ITEM_ARCHIVED_HIGH,
      item_key: 'key:archived',
      slug: 'archived-tablet',
      name: 'Archived Tablet',
      brand: 'Acme',
      model: 'Archived',
      category_id: CAT_TABLETS,
      status: 'archived',
      price_variant_count: 2,
      merchant_count: 95,
      default_variant_id: null,
      min_price: 10_000_000,
      max_price: 14_000_000,
      listing_count: 2,
      unknown_variant_listing_count: 0,
      updated_at: null,
    },
    {
      id: ITEM_UNPRICED_HIGH,
      item_key: 'key:unpriced',
      slug: 'unpriced-tablet',
      name: 'Unpriced Tablet',
      brand: 'Acme',
      model: 'Unpriced',
      category_id: CAT_TABLETS,
      status: 'published',
      price_variant_count: 0,
      merchant_count: 90,
      default_variant_id: null,
      min_price: 0,
      max_price: 0,
      listing_count: 0,
      unknown_variant_listing_count: 0,
      updated_at: null,
    },
    {
      id: ITEM_PUB_TIE_B,
      item_key: 'key:tie-b',
      slug: 'tablet-tie-b',
      name: 'Tablet Tie B',
      brand: 'Acme',
      model: 'Tie B',
      category_id: CAT_TABLETS,
      status: 'published',
      price_variant_count: 1,
      merchant_count: 5,
      default_variant_id: MASTER_PUB_B,
      min_price: 10_000_000,
      max_price: 14_000_000,
      listing_count: 3,
      unknown_variant_listing_count: 0,
      updated_at: null,
    },
    {
      id: ITEM_PUB_TIE_A,
      item_key: 'key:tie-a',
      slug: 'tablet-tie-a',
      name: 'Tablet Tie A',
      brand: 'Acme',
      model: 'Tie A',
      category_id: CAT_TABLETS,
      status: 'published',
      price_variant_count: 2,
      merchant_count: 5,
      default_variant_id: MASTER_PUB_A,
      min_price: 10_000_000,
      max_price: 14_000_000,
      listing_count: 3,
      unknown_variant_listing_count: 0,
      updated_at: null,
    },
  ];

  const masterRows = [
    makeMasterRow({
      id: MASTER_PUB_B,
      slug: 'tablet-tie-b-128gb',
      name: 'Tablet Tie B 128GB',
      item_id: ITEM_PUB_TIE_B,
      merchant_count: 5,
    }),
    makeMasterRow({
      id: MASTER_PUB_A,
      slug: 'tablet-tie-a-128gb',
      name: 'Tablet Tie A 128GB',
      item_id: ITEM_PUB_TIE_A,
      merchant_count: 5,
    }),
  ];

  const offerRows = [
    ...makeOfferRows(MASTER_PUB_A, 'pa'),
    ...makeOfferRows(MASTER_PUB_B, 'pb'),
  ];

  const applySteps = (
    initialRows: Array<Record<string, unknown>>,
    steps: RecordedStep[]
  ): Array<Record<string, unknown>> => {
    let rows = [...initialRows];
    const orders: Array<{ col: string; ascending: boolean }> = [];
    let limitVal: number | null = null;
    for (const step of steps) {
      if (step.method === 'eq') {
        const [col, val] = step.args as [string, unknown];
        rows = rows.filter((r) => r[col] === val);
      } else if (step.method === 'gt') {
        const [col, val] = step.args as [string, number];
        rows = rows.filter(
          (r) => typeof r[col] === 'number' && (r[col] as number) > val
        );
      } else if (step.method === 'gte') {
        const [col, val] = step.args as [string, number];
        rows = rows.filter(
          (r) => typeof r[col] === 'number' && (r[col] as number) >= val
        );
      } else if (step.method === 'in') {
        const [col, vals] = step.args as [string, unknown[]];
        rows = rows.filter((r) => vals.includes(r[col]));
      } else if (step.method === 'order') {
        const [col, opts] = step.args as [
          string,
          { ascending?: boolean } | undefined,
        ];
        orders.push({ col, ascending: opts?.ascending !== false });
      } else if (step.method === 'limit') {
        limitVal = step.args[0] as number;
      }
    }
    if (orders.length > 0) {
      rows.sort((a, b) => {
        for (const ord of orders) {
          const av = a[ord.col];
          const bv = b[ord.col];
          let cmp = 0;
          if (typeof av === 'number' && typeof bv === 'number') {
            cmp = av - bv;
          } else {
            const as = String(av ?? '');
            const bs = String(bv ?? '');
            cmp = as < bs ? -1 : as > bs ? 1 : 0;
          }
          if (cmp !== 0) return ord.ascending ? cmp : -cmp;
        }
        return 0;
      });
    }
    if (limitVal !== null) {
      rows = rows.slice(0, limitVal);
    }
    return rows;
  };

  const client: DealRadarSupabaseClient = {
    from(table: string) {
      return {
        select(cols: string) {
          const steps: RecordedStep[] = [];
          const recordAndReturn =
            (method: string) =>
            (...args: unknown[]) => {
              steps.push({ method, args });
              return builder;
            };
          const execute = async () => {
            queries.push({ table, cols, steps: [...steps] });
            if (table === 'categories') {
              return { data: categories, error: null };
            }
            if (table === 'items') {
              const rows = applySteps(items, steps);
              if (cols === 'id') {
                return { data: rows.map((r) => ({ id: r.id })), error: null };
              }
              return { data: rows, error: null };
            }
            if (table === 'master_products') {
              return { data: applySteps(masterRows, steps), error: null };
            }
            if (table === 'v_products_with_merchant_trust') {
              return { data: applySteps(offerRows, steps), error: null };
            }
            return { data: [], error: null };
          };
          const builder: Record<string, unknown> = {
            eq: recordAndReturn('eq'),
            gt: recordAndReturn('gt'),
            gte: recordAndReturn('gte'),
            in: recordAndReturn('in'),
            order: recordAndReturn('order'),
            limit: recordAndReturn('limit'),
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

  const res = await getCrossPlatformDealRadarWithStatus(
    { categorySlug: 'tablets', limit: 12 },
    { client }
  );

  assert.equal(res.degraded, false);
  assert.equal(res.itemLinksDegraded, false);
  assert.equal(res.radar.totalClustersAnalyzed, 2);
  assert.deepEqual(res.radar.genuineDeals.map((d) => d.productSlug).sort(), [
    'tablet-tie-a-128gb',
    'tablet-tie-b-128gb',
  ]);

  // Verify exact filter-before-limit and id asc tie-breaker on items query
  const linkedItemsQuery = queries.find(
    (q) => q.table === 'items' && q.cols === 'id'
  );
  assert.ok(linkedItemsQuery, 'expected linked items id query');
  assert.deepEqual(linkedItemsQuery.steps, [
    { method: 'eq', args: ['category_id', CAT_TABLETS] },
    { method: 'eq', args: ['status', 'published'] },
    { method: 'gt', args: ['price_variant_count', 0] },
    { method: 'order', args: ['merchant_count', { ascending: false }] },
    { method: 'order', args: ['id', { ascending: true }] },
    { method: 'limit', args: [36] },
  ]);

  // Verify id asc tie-breaker on linked master_products query
  const linkedMastersQuery = queries.find(
    (q) =>
      q.table === 'master_products' &&
      q.cols === '*' &&
      q.steps.some((s) => s.method === 'in' && s.args[0] === 'item_id')
  );
  assert.ok(linkedMastersQuery, 'expected linked master_products query');
  assert.deepEqual(linkedMastersQuery.steps, [
    { method: 'eq', args: ['status', 'published'] },
    { method: 'in', args: ['item_id', [ITEM_PUB_TIE_A, ITEM_PUB_TIE_B]] },
    { method: 'gte', args: ['min_price', 1] },
    { method: 'order', args: ['merchant_count', { ascending: false }] },
    { method: 'order', args: ['id', { ascending: true }] },
    { method: 'limit', args: [36] },
  ]);
});

test('loadCrossPlatformDealRadarDataWithStatus catches supplemental getMasterProducts failure independently and preserves direct deals with degraded=true', async () => {
  const directMaster = makeMasterRow({
    id: MASTER_DIRECT_TABLET,
    slug: 'direct-tablet-128gb',
    name: 'Direct Tablet 128GB',
    category_id: CAT_TABLETS,
    item_id: null,
    metadata: { category_slug: 'tablets' },
    specifications: { category_slug: 'tablets' },
  }) as unknown as MasterProduct;

  const asyncFailRes = await getCrossPlatformDealRadarWithStatus(
    { categorySlug: 'tablets', limit: 12 },
    {
      getMasterProducts: async (params) => {
        if (!params?.categorySlug) {
          throw new Error('supplemental unfiltered timeout');
        }
        return [directMaster];
      },
      getMasterProductOffersBatch: async () =>
        new Map([[MASTER_DIRECT_TABLET, makeMerchantOffers('dir')]]),
      getItemLinksForMasters: async () => new Map<string, MasterItemLink>(),
      getCategorySlugById: async () =>
        new Map<string, string>([[CAT_TABLETS, 'tablets']]),
    }
  );

  assert.equal(asyncFailRes.categoryMapDegraded, false);
  assert.equal(asyncFailRes.itemLinksDegraded, true);
  assert.equal(asyncFailRes.degraded, true);
  assert.equal(asyncFailRes.radar.totalClustersAnalyzed, 1);
  assert.deepEqual(
    asyncFailRes.radar.genuineDeals.map((d) => d.productSlug),
    ['direct-tablet-128gb']
  );

  const syncFailRes = await getCrossPlatformDealRadarWithStatus(
    { categorySlug: 'tablets', limit: 12 },
    {
      getMasterProducts: (params) => {
        if (!params?.categorySlug) {
          throw new Error('supplemental sync boom');
        }
        return Promise.resolve([directMaster]);
      },
      getMasterProductOffersBatch: async () =>
        new Map([[MASTER_DIRECT_TABLET, makeMerchantOffers('dirs')]]),
      getItemLinksForMasters: async () =>
        new Map<string, MasterItemLink>([
          [
            MASTER_DIRECT_TABLET,
            makeItemLink(
              ITEM_PUB_TIE_A,
              'direct-tablet',
              CAT_TABLETS,
              MASTER_DIRECT_TABLET
            ),
          ],
        ]),
      getCategorySlugById: async () =>
        new Map<string, string>([[CAT_TABLETS, 'tablets']]),
    }
  );

  assert.equal(syncFailRes.itemLinksDegraded, true);
  assert.equal(syncFailRes.degraded, true);
  assert.equal(syncFailRes.radar.totalClustersAnalyzed, 1);
  assert.equal(
    syncFailRes.radar.genuineDeals[0]?.productHref,
    '/tablets/direct-tablet'
  );
});

test('loadCrossPlatformDealRadarDataWithStatus default branch marks degraded=true when defaultClient lacks .from for cat !== all', async () => {
  const directMaster = makeMasterRow({
    id: MASTER_DIRECT_TABLET,
    slug: 'direct-tablet-default-128gb',
    name: 'Direct Tablet Default 128GB',
    category_id: CAT_TABLETS,
    item_id: null,
    metadata: { category_slug: 'tablets' },
    specifications: { category_slug: 'tablets' },
  });

  const makeFrom = (table: string) => {
    const makeBuilder = (cols: string) => {
      const filters: Array<[string, unknown]> = [];
      let isMaybeSingle = false;
      let rangeSlice: [number, number] | null = null;
      const execute = async () => {
        const finish = (rows: Array<Record<string, unknown>>) => {
          const sliced = rangeSlice
            ? rows.slice(rangeSlice[0], rangeSlice[1] + 1)
            : rows;
          return { data: sliced, error: null, status: 200 };
        };
        if (table === 'categories') {
          const rows = [
            { id: CAT_SMARTPHONES, slug: 'smartphones' },
            { id: CAT_TABLETS, slug: 'tablets' },
          ].filter((row) =>
            filters.every(([k, v]) => (row as Record<string, unknown>)[k] === v)
          );
          if (isMaybeSingle) {
            return { data: rows[0] ?? null, error: null, status: 200 };
          }
          return finish(rows);
        }
        if (table === 'master_products') {
          if (cols === 'id, item_id') {
            return finish([]);
          }
          return finish([directMaster]);
        }
        if (table === 'v_products_with_merchant_trust') {
          return finish(makeOfferRows(MASTER_DIRECT_TABLET, 'def'));
        }
        return finish([]);
      };
      const builder: Record<string, unknown> = {
        eq(k: string, v: unknown) {
          filters.push([k, v]);
          return builder;
        },
        in() {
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
        range(start: number, end: number) {
          rangeSlice = [start, end];
          return builder;
        },
        limit() {
          return builder;
        },
        maybeSingle() {
          isMaybeSingle = true;
          return execute();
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
      select(cols: string) {
        return makeBuilder(cols);
      },
    };
  };

  // Expose `.from` for category/direct master/offer lookups, and hide `.from`
  // strictly during the `resolveObjectMethod(defaultClient, 'from')` check
  // inside `loadCrossPlatformDealRadarRawDataWithStatus`.
  let hidFrom = false;
  const statefulClient: Record<string, unknown> = {
    async rpc(fn: string) {
      if (fn === 'search_master_products') {
        return { data: [directMaster], error: null, status: 200 };
      }
      return { data: [], error: null, status: 200 };
    },
  };
  Object.defineProperty(statefulClient, 'from', {
    configurable: true,
    enumerable: true,
    get() {
      const lines = (new Error().stack ?? '').split('\n');
      if (
        lines[2]?.includes('resolveObjectMethod') &&
        lines[3]?.includes('loadCrossPlatformDealRadarRawDataWithStatus')
      ) {
        hidFrom = true;
        return undefined;
      }
      return makeFrom;
    },
  });

  try {
    setRateClientForTests(statefulClient as never);
    const res = await getCrossPlatformDealRadarWithStatus({
      categorySlug: 'tablets',
      limit: 13,
    });
    assert.equal(hidFrom, true, 'expected missing-.from check to trigger');
    assert.equal(res.categoryMapDegraded, false);
    assert.equal(res.itemLinksDegraded, true);
    assert.equal(res.degraded, true);
    assert.equal(res.radar.totalClustersAnalyzed, 1);
    assert.deepEqual(
      res.radar.genuineDeals.map((d) => d.productSlug),
      ['direct-tablet-default-128gb']
    );
  } finally {
    setRateClientForTests(null);
    resetRateClientForTests();
  }
});
