import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { RateDataUnavailableError, type MasterProduct } from '@/lib/rate-api';
import {
  getCrossPlatformDealRadar,
  type DealRadarSupabaseClient,
} from '../deals';

const CAT_PHONES_ID = '55555555-5555-4555-8555-000000004868';

function makeUuid(prefix: string, index: number): string {
  return `${prefix}-${index.toString(16).padStart(12, '0')}`;
}

function makeMaster(index: number): MasterProduct {
  return {
    id: makeUuid('22222222-2222-4222-8222', index),
    slug: `radar-phone-${index}`,
    name: `Radar Phone ${index} 128GB`,
    brand: 'RateBrand',
    model: `Radar Phone ${index}`,
    model_key: `ratebrand:radar-phone-${index}:128gb`,
    category_id: CAT_PHONES_ID,
    entity_type: 'product',
    status: 'published',
    min_price: 10_000_000,
    max_price: 15_000_000,
    merchant_count: 5,
    rating_score: 4.7,
    user_rating_weighted: 4.7,
    average_rating: 4.7,
    total_reviews: 40,
    expert_rating: null,
    images: ['https://cdn.example.test/radar-phone.jpg'],
    thumbnail: null,
    metadata: { category_slug: 'smartphones' },
    specifications: { category_slug: 'smartphones' },
  } as unknown as MasterProduct;
}

interface RecordedClientQuery {
  table: string;
  selectCols: string;
  inFilters: Array<{ column: string; values: string[] }>;
  orders: Array<{ column: string; ascending: boolean }>;
  range: [number, number] | null;
}

function makeStrictPostgrestClient(params: {
  offers: Array<Record<string, unknown>>;
  merchants: Array<Record<string, unknown>>;
  masterItemRows: Array<{ id: string; item_id: string }>;
  items: Array<Record<string, unknown>>;
  variants: Array<Record<string, unknown>>;
  maxRowsCap?: number;
  omitRange?: boolean;
  noopRange?: boolean;
  failOffersAtOffset?: number;
  failItemsAtChunk?: number;
  returnPgrst103PastEnd?: boolean;
}) {
  const maxRowsCap = params.maxRowsCap ?? 1000;
  const queries: RecordedClientQuery[] = [];
  let itemQueryCount = 0;

  const execute = (q: RecordedClientQuery) => {
    queries.push(q);

    if (q.table === 'items' && params.failItemsAtChunk !== undefined) {
      itemQueryCount += 1;
      if (itemQueryCount >= params.failItemsAtChunk) {
        return Promise.resolve({
          data: null,
          error: { code: '57014', message: 'items chunk failure' },
        });
      }
    }

    if (
      q.table === 'v_products_with_merchant_trust' &&
      params.failOffersAtOffset !== undefined &&
      (q.range?.[0] ?? 0) >= params.failOffersAtOffset
    ) {
      return Promise.resolve({
        data: null,
        error: { code: '57014', message: 'statement timeout on page 2' },
      });
    }

    let rows: Array<Record<string, unknown>> = [];
    if (q.table === 'v_products_with_merchant_trust') {
      rows = [...params.offers];
    } else if (q.table === 'merchants') {
      rows = [...params.merchants];
    } else if (q.table === 'items') {
      rows = [...params.items];
    } else if (q.table === 'master_products') {
      rows =
        q.selectCols === 'id, item_id'
          ? [...params.masterItemRows]
          : [...params.variants];
    }

    for (const f of q.inFilters) {
      const allowed = new Set(f.values);
      rows = rows.filter((row) => allowed.has(String(row[f.column] ?? '')));
    }

    if (q.orders.length > 0) {
      rows.sort((a, b) => {
        for (const ord of q.orders) {
          const av = a[ord.column];
          const bv = b[ord.column];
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

    const from = params.noopRange ? 0 : q.range ? q.range[0] : 0;
    const requested =
      params.noopRange || !q.range ? maxRowsCap : q.range[1] - q.range[0] + 1;
    if (params.returnPgrst103PastEnd && from >= rows.length && from > 0) {
      return Promise.resolve({
        data: null,
        error: { code: 'PGRST103', message: 'Requested range not satisfiable' },
      });
    }
    const slice = rows.slice(from, from + Math.min(maxRowsCap, requested));
    return Promise.resolve({ data: slice, error: null });
  };

  const client: DealRadarSupabaseClient = {
    rpc: async () => ({ data: [], error: null }),
    from: (table: string) => {
      const state: RecordedClientQuery = {
        table,
        selectCols: '*',
        inFilters: [],
        orders: [],
        range: null,
      };
      const builder: Record<string, unknown> = {
        select: (cols: string) => {
          state.selectCols = cols;
          return builder;
        },
        in: (column: string, values: string[]) => {
          state.inFilters.push({ column, values: [...values] });
          return builder;
        },
        order: (column: string, opts?: { ascending?: boolean }) => {
          state.orders.push({
            column,
            ascending: opts?.ascending !== false,
          });
          return builder;
        },
        then: (
          onFulfilled?: (v: unknown) => unknown,
          onRejected?: (e: unknown) => unknown
        ) => execute(state).then(onFulfilled, onRejected),
      };
      if (!params.omitRange) {
        builder.range = (start: number, end: number) => {
          state.range = [start, end];
          return builder;
        };
      }
      return builder;
    },
  };

  return { client, queries };
}

describe('DOS/Rate#4868: deals.ts client offer & item-link chunking and pagination', () => {
  it('chunks >200 masterIds and paginates offers and sibling variants past 1,000 rows without truncation', async () => {
    const observedAt = new Date(Date.now() - 86_400_000).toISOString();
    // 230 retail master products -> requires 3 chunks of <=100 masterIds.
    const masters = Array.from({ length: 230 }, (_, i) => makeMaster(i + 1));

    // Place a winning genuine deal in chunk 1 (master #100) whose offers sit
    // AFTER 1,100 cheaper-priced rows of other chunk-1 masters so a truncated
    // 1,000-row query would drop all offers of master #100 completely.
    const targetMaster = masters[99]!;
    const targetItemId = makeUuid('11111111-1111-4111-8111', 100);
    const chunk3Master = masters[225]!;
    const chunk3ItemId = makeUuid('11111111-1111-4111-8111', 226);

    const offers: Array<Record<string, unknown>> = [];
    const merchants: Array<Record<string, unknown>> = [];
    const merchantSet = new Set<string>();
    const addMerchant = (id: string) => {
      if (merchantSet.has(id)) return;
      merchantSet.add(id);
      merchants.push({ id, follower_count: 50_000, metadata: {} });
    };

    // 1,120 low-price offers across masters[0..69] (16 offers each) in chunk 1
    // so page 0 (0..999) is completely filled by prices 1,000,000..1,119,000.
    for (let mIdx = 0; mIdx < 70; mIdx += 1) {
      const m = masters[mIdx]!;
      for (let k = 0; k < 16; k += 1) {
        const offerSeq = mIdx * 16 + k + 1;
        const merchId = makeUuid(
          '33333333-3333-4333-8333',
          (offerSeq % 20) + 1
        );
        addMerchant(merchId);
        offers.push({
          id: makeUuid('44444444-4444-4444-8444', offerSeq),
          cluster_id: m.id,
          merchant_id: merchId,
          platform: k % 2 === 0 ? 'shopee' : 'tiki',
          title: m.name,
          price_current: 1_000_000 + offerSeq * 100,
          price_original: null,
          rating_count: 50,
          availability: 'in_stock',
          observed_at: observedAt,
          url: `https://shop.example.test/filler/${offerSeq}`,
          merchant_name: `Filler Mall ${merchId.slice(-4)}`,
          merchant_is_official: true,
          threat_source: 'dosafe',
          dosafe_risk_score: 5,
          review_risk_score: 5,
          review_risk_breakdown: { total_reviews: 50 },
        });
      }
    }

    // Target master #100 offers priced at 16M..22M (definitely beyond row 1,120).
    const targetOfferSpecs = [
      { id: 9001, platform: 'shopee', price: 16_000_000, orig: 21_000_000 },
      { id: 9002, platform: 'tiki', price: 20_500_000, orig: null },
      { id: 9003, platform: 'lazada', price: 21_500_000, orig: null },
      { id: 9004, platform: 'cellphones', price: 22_000_000, orig: null },
    ];
    for (const spec of targetOfferSpecs) {
      const merchId = makeUuid('33333333-3333-4333-8333', spec.id);
      addMerchant(merchId);
      offers.push({
        id: makeUuid('44444444-4444-4444-8444', spec.id),
        cluster_id: targetMaster.id,
        merchant_id: merchId,
        platform: spec.platform,
        title: targetMaster.name,
        price_current: spec.price,
        price_original: spec.orig,
        rating_count: 100,
        availability: 'in_stock',
        observed_at: observedAt,
        url: `https://shop.example.test/target/${spec.id}`,
        merchant_name: `Target Mall ${spec.id}`,
        merchant_is_official: true,
        threat_source: 'dosafe',
        dosafe_risk_score: 4,
        review_risk_score: 4,
        review_risk_breakdown: { total_reviews: 80 },
      });
    }

    // Chunk 3 master #226 genuine deal to prove chunk 3 is fetched too.
    const chunk3OfferSpecs = [
      { id: 9501, platform: 'shopee', price: 15_000_000, orig: 20_000_000 },
      { id: 9502, platform: 'tiki', price: 19_500_000, orig: null },
      { id: 9503, platform: 'lazada', price: 20_500_000, orig: null },
    ];
    for (const spec of chunk3OfferSpecs) {
      const merchId = makeUuid('33333333-3333-4333-8333', spec.id);
      addMerchant(merchId);
      offers.push({
        id: makeUuid('44444444-4444-4444-8444', spec.id),
        cluster_id: chunk3Master.id,
        merchant_id: merchId,
        platform: spec.platform,
        title: chunk3Master.name,
        price_current: spec.price,
        price_original: spec.orig,
        rating_count: 100,
        availability: 'in_stock',
        observed_at: observedAt,
        url: `https://shop.example.test/chunk3/${spec.id}`,
        merchant_name: `Chunk3 Mall ${spec.id}`,
        merchant_is_official: true,
        threat_source: 'dosafe',
        dosafe_risk_score: 4,
        review_risk_score: 4,
        review_risk_breakdown: { total_reviews: 80 },
      });
    }

    // Item links: all 230 masters link to 230 items (requires 3 chunks for
    // master_products id IN and items/variants item_id IN).
    // Give chunk 1 items >1,100 sibling variants, with targetMaster's own
    // variant record placed past row 1,100 in `id ASC` order so truncating
    // sibling variants at 1,000 rows would lose canonical variantKey resolution.
    const masterItemRows = masters.map((m, idx) => ({
      id: m.id,
      item_id: makeUuid('11111111-1111-4111-8111', idx + 1),
    }));
    const items = masters.map((m, idx) => ({
      id: makeUuid('11111111-1111-4111-8111', idx + 1),
      item_key: `ratebrand:item-${idx + 1}`,
      slug: `canonical-phone-${idx + 1}`,
      name: `Canonical Phone ${idx + 1}`,
      brand: 'RateBrand',
      model: `Phone ${idx + 1}`,
      category_id: CAT_PHONES_ID,
      default_variant_id: makeUuid('00000000-0000-4000-8000', idx + 1),
      min_price: 10_000_000,
      max_price: 22_000_000,
      price_variant_count: 2,
      merchant_count: 4,
      listing_count: 4,
      unknown_variant_listing_count: 0,
      updated_at: null,
    }));

    const variants: Array<Record<string, unknown>> = [];
    // 1,100 low-UUID sibling variants on chunk-1 items (ids starting with 00000000-...)
    // so they occupy page 0 (0..999) and spill into page 1 (1000..1099).
    for (let v = 1; v <= 1100; v += 1) {
      const ownerItemIdx = ((v - 1) % 50) + 1;
      variants.push({
        id: makeUuid('00000000-0000-4000-8000', v),
        item_id: makeUuid('11111111-1111-4111-8111', ownerItemIdx),
        slug: `filler-variant-${v}`,
        name: `Filler Variant ${v}`,
        variant_key: `var-${v}`,
        variant_name: `Var ${v}`,
        sort_order: v,
        storage_gb: 128,
        min_price: 10_000_000,
        max_price: 12_000_000,
        merchant_count: 2,
      });
    }
    // Target master variant (UUID starts with 22222222-..., sorts AFTER 00000000-...,
    // so it lands past row 1,100 on page 2!).
    variants.push(
      {
        id: makeUuid('00000000-0000-4000-8000', 100),
        item_id: targetItemId,
        slug: 'canonical-phone-100-default',
        name: 'Canonical Phone 100 Default',
        variant_key: '128gb',
        variant_name: '128GB',
        sort_order: 1,
        storage_gb: 128,
        min_price: 16_000_000,
        max_price: 22_000_000,
        merchant_count: 4,
      },
      {
        id: targetMaster.id,
        item_id: targetItemId,
        slug: targetMaster.slug,
        name: targetMaster.name,
        variant_key: '512gb',
        variant_name: '512GB',
        sort_order: 2,
        storage_gb: 512,
        min_price: 16_000_000,
        max_price: 22_000_000,
        merchant_count: 4,
      },
      {
        id: chunk3Master.id,
        item_id: chunk3ItemId,
        slug: chunk3Master.slug,
        name: chunk3Master.name,
        variant_key: '1tb',
        variant_name: '1TB',
        sort_order: 2,
        storage_gb: 1024,
        min_price: 15_000_000,
        max_price: 20_500_000,
        merchant_count: 3,
      }
    );

    const { client, queries } = makeStrictPostgrestClient({
      offers,
      merchants,
      masterItemRows,
      items,
      variants,
      maxRowsCap: 1000,
    });

    const radar = await getCrossPlatformDealRadar(
      { limit: 50 },
      {
        client,
        getMasterProducts: async () => masters,
        getCategorySlugById: async () =>
          new Map([[CAT_PHONES_ID, 'smartphones']]),
      }
    );

    // Every single `.in()` filter across all tables must be <= 100 IDs.
    assert.ok(queries.length > 0);
    for (const q of queries) {
      for (const f of q.inFilters) {
        assert.ok(
          f.values.length <= 100,
          `query on ${q.table}.${f.column} exceeded 100-item chunk limit (${f.values.length})`
        );
      }
    }

    // Offers queries must include deterministic `id ASC` tiebreak and paginate past row 1,000.
    const offerQueries = queries.filter(
      (q) => q.table === 'v_products_with_merchant_trust'
    );
    assert.ok(
      offerQueries.some((q) => q.range?.[0] === 1000),
      'fetchOffersBatchFromClient must paginate past 1,000 rows'
    );
    for (const q of offerQueries) {
      assert.deepEqual(q.orders, [
        { column: 'price_current', ascending: true },
        { column: 'id', ascending: true },
      ]);
    }

    // Sibling variant queries must include deterministic `id ASC` order and paginate past row 1,000.
    const variantQueries = queries.filter(
      (q) => q.table === 'master_products' && q.selectCols === '*'
    );
    assert.ok(
      variantQueries.some((q) => q.range?.[0] === 1000),
      'fetchItemLinksFromClient must paginate sibling master_products past 1,000 rows'
    );
    for (const q of variantQueries) {
      assert.deepEqual(q.orders, [{ column: 'id', ascending: true }]);
    }

    // Deals past row 1,000 (chunk 1 target) and in chunk 3 must both survive
    // with canonical Item URLs and variant keys resolved past row 1,000.
    const targetDeal = radar.genuineDeals.find(
      (d) => d.productSlug === targetMaster.slug
    );
    assert.ok(targetDeal, 'target deal beyond offer row 1,000 must be present');
    assert.equal(targetDeal.itemSlug, 'canonical-phone-100');
    assert.equal(targetDeal.variantKey, '512gb');
    assert.equal(
      targetDeal.productHref,
      '/smartphones/canonical-phone-100?v=512gb'
    );

    const chunk3Deal = radar.genuineDeals.find(
      (d) => d.productSlug === chunk3Master.slug
    );
    assert.ok(chunk3Deal, 'chunk 3 deal must be present');
    assert.equal(chunk3Deal.itemSlug, 'canonical-phone-226');
  });

  it('preserves compatibility with lightweight mock builders omitting .range and handles PGRST103 / mid-page errors', async () => {
    const observedAt = new Date(Date.now() - 86_400_000).toISOString();
    const master = makeMaster(1);
    const baseOffers = [
      {
        id: makeUuid('44444444-4444-4444-8444', 1),
        cluster_id: master.id,
        merchant_id: makeUuid('33333333-3333-4333-8333', 1),
        platform: 'shopee',
        title: master.name,
        price_current: 16_000_000,
        price_original: 21_000_000,
        rating_count: 80,
        availability: 'in_stock',
        observed_at: observedAt,
        url: 'https://shop.example.test/no-range/1',
        merchant_name: 'Shop 1',
        merchant_is_official: true,
        threat_source: 'dosafe',
        dosafe_risk_score: 5,
        review_risk_score: 5,
        review_risk_breakdown: { total_reviews: 50 },
      },
      {
        id: makeUuid('44444444-4444-4444-8444', 2),
        cluster_id: master.id,
        merchant_id: makeUuid('33333333-3333-4333-8333', 2),
        platform: 'tiki',
        title: master.name,
        price_current: 20_000_000,
        price_original: null,
        rating_count: 80,
        availability: 'in_stock',
        observed_at: observedAt,
        url: 'https://shop.example.test/no-range/2',
        merchant_name: 'Shop 2',
        merchant_is_official: true,
        threat_source: 'dosafe',
        dosafe_risk_score: 5,
        review_risk_score: 5,
        review_risk_breakdown: { total_reviews: 50 },
      },
      {
        id: makeUuid('44444444-4444-4444-8444', 3),
        cluster_id: master.id,
        merchant_id: makeUuid('33333333-3333-4333-8333', 3),
        platform: 'lazada',
        title: master.name,
        price_current: 21_000_000,
        price_original: null,
        rating_count: 80,
        availability: 'in_stock',
        observed_at: observedAt,
        url: 'https://shop.example.test/no-range/3',
        merchant_name: 'Shop 3',
        merchant_is_official: true,
        threat_source: 'dosafe',
        dosafe_risk_score: 5,
        review_risk_score: 5,
        review_risk_breakdown: { total_reviews: 50 },
      },
    ];

    // 1. Mock builder WITHOUT `.range()` executes once without looping/duplicating.
    const noRange = makeStrictPostgrestClient({
      offers: baseOffers,
      merchants: [],
      masterItemRows: [],
      items: [],
      variants: [],
      omitRange: true,
    });
    const noRangeRadar = await getCrossPlatformDealRadar(
      { limit: 10 },
      {
        client: noRange.client,
        getMasterProducts: async () => [master],
        getCategorySlugById: async () =>
          new Map([[CAT_PHONES_ID, 'smartphones']]),
      }
    );
    assert.equal(noRangeRadar.totalOffersAnalyzed, 3);
    assert.equal(
      noRange.queries.filter(
        (q) => q.table === 'v_products_with_merchant_trust'
      ).length,
      1
    );

    // 2. Exact 1,000-row chunk followed by PGRST103 on page 2 completes cleanly.
    const exact1000Offers = Array.from({ length: 1000 }, (_, idx) => ({
      ...baseOffers[idx % 3]!,
      id: makeUuid('44444444-4444-4444-8444', idx + 1),
      price_current: 16_000_000 + idx * 1_000,
    }));
    const pgrst103Mock = makeStrictPostgrestClient({
      offers: exact1000Offers,
      merchants: [],
      masterItemRows: [],
      items: [],
      variants: [],
      maxRowsCap: 1000,
      returnPgrst103PastEnd: true,
    });
    const exactRadar = await getCrossPlatformDealRadar(
      { limit: 10 },
      {
        client: pgrst103Mock.client,
        getMasterProducts: async () => [master],
        getCategorySlugById: async () =>
          new Map([[CAT_PHONES_ID, 'smartphones']]),
      }
    );
    assert.equal(exactRadar.totalOffersAnalyzed, 1000);

    // 3. DB error on page 2 fails closed with RateDataUnavailableError.
    const failPage2Mock = makeStrictPostgrestClient({
      offers: exact1000Offers,
      merchants: [],
      masterItemRows: [],
      items: [],
      variants: [],
      maxRowsCap: 1000,
      failOffersAtOffset: 1000,
    });
    await assert.rejects(
      () =>
        getCrossPlatformDealRadar(
          { limit: 10 },
          {
            client: failPage2Mock.client,
            getMasterProducts: async () => [master],
            getCategorySlugById: async () =>
              new Map([[CAT_PHONES_ID, 'smartphones']]),
          }
        ),
      (err: unknown) => err instanceof RateDataUnavailableError
    );

    // 4. Exhausting maxPages (e.g. a no-op `.range()` returning 1,000 rows
    // every page) fails closed with RateDataUnavailableError instead of
    // returning silently truncated / duplicated rows.
    const noopRangeMock = makeStrictPostgrestClient({
      offers: exact1000Offers,
      merchants: [],
      masterItemRows: [],
      items: [],
      variants: [],
      maxRowsCap: 1000,
      noopRange: true,
    });
    await assert.rejects(
      () =>
        getCrossPlatformDealRadar(
          { limit: 10 },
          {
            client: noopRangeMock.client,
            getMasterProducts: async () => [master],
            getCategorySlugById: async () =>
              new Map([[CAT_PHONES_ID, 'smartphones']]),
          }
        ),
      (err: unknown) => err instanceof RateDataUnavailableError
    );

    // 5. Mid-chunk error in fetchItemLinksFromClient returns no partial links.
    const twoChunkMasters = Array.from({ length: 120 }, (_, i) =>
      makeMaster(i + 1)
    );
    const twoChunkOffers = baseOffers.map((o) => ({
      ...o,
      cluster_id: twoChunkMasters[0]!.id,
    }));
    const failItemChunk2Mock = makeStrictPostgrestClient({
      offers: twoChunkOffers,
      merchants: [],
      masterItemRows: twoChunkMasters.map((m, idx) => ({
        id: m.id,
        item_id: makeUuid('11111111-1111-4111-8111', idx + 1),
      })),
      items: twoChunkMasters.map((_, idx) => ({
        id: makeUuid('11111111-1111-4111-8111', idx + 1),
        item_key: `ratebrand:item-${idx + 1}`,
        slug: `canonical-phone-${idx + 1}`,
        name: `Canonical Phone ${idx + 1}`,
        brand: 'RateBrand',
        model: `Phone ${idx + 1}`,
        category_id: CAT_PHONES_ID,
        default_variant_id: twoChunkMasters[idx]!.id,
        min_price: 16_000_000,
        max_price: 21_000_000,
        price_variant_count: 1,
        merchant_count: 3,
        listing_count: 3,
        unknown_variant_listing_count: 0,
        updated_at: null,
      })),
      variants: [],
      failItemsAtChunk: 2,
    });
    const partialItemFailRadar = await getCrossPlatformDealRadar(
      { limit: 10 },
      {
        client: failItemChunk2Mock.client,
        getMasterProducts: async () => twoChunkMasters,
        getCategorySlugById: async () =>
          new Map([[CAT_PHONES_ID, 'smartphones']]),
      }
    );
    assert.equal(
      partialItemFailRadar.genuineDeals[0]?.itemSlug,
      undefined,
      'mid-chunk item error must not leak partial chunk-1 item links'
    );
  });
});
