import assert from 'node:assert/strict';
import { afterEach, describe, it } from 'node:test';
import { NextRequest } from 'next/server';
import {
  lookupMasterProductByGtin,
  resetOriginSchemaCacheForTests,
} from '@/lib/product-origin-profile';
import {
  RateDataUnavailableError,
  resetRateClientForTests,
  setRateClientForTests,
  type MasterProduct,
  type MerchantOffer,
  type RateSchemaClient,
} from '@/lib/rate-api';
import * as originLookupRoute from '../origin-lookup/route';
import * as watchlistRoute from '../watchlist/route';
import * as comboCartRoute from '../combo-cart/route';
import { executeComboCartOptimization } from '@/server/rate/combo-cart';

const VALID_EAN13 = '8934563138165';
const MASTER_ORIGIN_ID = '11111111-1111-4111-8111-111111114999';
const WATCHLIST_ITEM_ID = '22222222-2222-4222-8222-222222224999';
const WATCHLIST_MASTER_ID = '33333333-3333-4333-8333-333333334999';
const WATCHLIST_CATEGORY_ID = '44444444-4444-4444-8444-444444444999';
const COMBO_MASTER_A_ID = '55555555-5555-4555-8555-555555554999';
const COMBO_MASTER_B_ID = '66666666-6666-4666-8666-666666664999';
const COMBO_CATEGORY_A_ID = '77777777-7777-4777-8777-777777774999';
const COMBO_CATEGORY_B_ID = '88888888-8888-4888-8888-888888884999';

function makeThrowingGetterEnvelope(prop: 'status' | 'error' | 'data'): object {
  const obj: Record<string, unknown> = { data: null, error: null, status: 200 };
  Object.defineProperty(obj, prop, {
    enumerable: true,
    configurable: true,
    get() {
      throw new Error(`throwing getter on ${prop}`);
    },
  });
  return obj;
}

function makeThrowingSlugDataEnvelope(): object {
  const data: Record<string, unknown> = {};
  Object.defineProperty(data, 'slug', {
    enumerable: true,
    configurable: true,
    get() {
      throw new Error('throwing getter on data.slug');
    },
  });
  return { data, error: null, status: 200 };
}

function makeRevokedProxy(): object {
  const { proxy, revoke } = Proxy.revocable({}, {});
  revoke();
  return proxy;
}

function makeMockQueryBuilder(
  resolveResult: (state: {
    table: string;
    selectCols: string;
    eqFilters: Map<string, unknown>;
    inFilters: Map<string, unknown[]>;
    rangeFrom: number;
    isMaybeSingle: boolean;
    isSingle: boolean;
  }) => Promise<unknown>
): (table: string) => unknown {
  return (table: string) => {
    const state = {
      table,
      selectCols: '',
      eqFilters: new Map<string, unknown>(),
      inFilters: new Map<string, unknown[]>(),
      rangeFrom: 0,
      isMaybeSingle: false,
      isSingle: false,
    };
    const builder: Record<string, unknown> = {
      select(cols: string) {
        state.selectCols = cols;
        return builder;
      },
      eq(col: string, val: unknown) {
        state.eqFilters.set(col, val);
        return builder;
      },
      in(col: string, vals: unknown[]) {
        state.inFilters.set(col, vals);
        return builder;
      },
      ilike() {
        return builder;
      },
      contains() {
        return builder;
      },
      or() {
        return builder;
      },
      order() {
        return builder;
      },
      limit() {
        return builder;
      },
      range(from: number) {
        state.rangeFrom = from;
        return builder;
      },
      maybeSingle() {
        state.isMaybeSingle = true;
        return resolveResult(state);
      },
      single() {
        state.isSingle = true;
        return resolveResult(state);
      },
      then(
        onFulfilled?: (val: unknown) => unknown,
        onRejected?: (err: unknown) => unknown
      ) {
        return resolveResult(state).then(onFulfilled, onRejected);
      },
    };
    return builder;
  };
}

function makeOriginClient(
  responses: Partial<
    Record<
      | 'product_identifiers'
      | 'master_products'
      | 'product_certifications'
      | 'product_attestations'
      | 'product_origin_profiles',
      unknown | (() => Promise<unknown>)
    >
  >
): RateSchemaClient {
  return {
    from: makeMockQueryBuilder(async (state) => {
      const handler =
        responses[state.table as keyof typeof responses] ??
        ({ data: [], error: null, status: 200 } as const);
      return typeof handler === 'function'
        ? await (handler as () => Promise<unknown>)()
        : handler;
    }),
  } as unknown as RateSchemaClient;
}

function makeWatchlistClient(options: {
  cachedCategories: () => Promise<unknown>;
  fallbackCategory?: (id: string) => Promise<unknown>;
}): RateSchemaClient {
  const itemRow = {
    id: WATCHLIST_ITEM_ID,
    slug: 'wave120-watch-item',
    name: 'Wave 120 Watch Item',
    brand: 'Apple',
    category_id: WATCHLIST_CATEGORY_ID,
    entity_type: 'product',
    status: 'published',
    default_variant_id: WATCHLIST_MASTER_ID,
    metadata: {},
  };
  const masterRow = {
    id: WATCHLIST_MASTER_ID,
    item_id: WATCHLIST_ITEM_ID,
    slug: 'wave120-watch-item-256gb',
    variant_key: '256gb',
    variant_name: '256GB',
    sort_order: 1,
    storage_gb: 256,
    name: 'Wave 120 Watch Item 256GB',
    brand: 'Apple',
    model: 'Wave 120',
    category_id: WATCHLIST_CATEGORY_ID,
    entity_type: 'product',
    status: 'published',
    min_price: 20_000_000,
    max_price: 22_000_000,
    merchant_count: 1,
    metadata: { category_slug: 'smartphones' },
    specifications: {},
    rating_score: 4.8,
    user_rating_weighted: 4.8,
    average_rating: 4.8,
    expert_rating: null,
    total_reviews: 10,
    authentic_review_count: 10,
    created_at: '2026-12-01T00:00:00Z',
    updated_at: '2026-12-20T00:00:00Z',
  };

  return {
    from: makeMockQueryBuilder(async (state) => {
      if (state.table === 'items') {
        const slug = state.eqFilters.get('slug');
        const id = state.eqFilters.get('id');
        const matched =
          slug === itemRow.slug || id === itemRow.id ? itemRow : null;
        return {
          data:
            state.isMaybeSingle || state.isSingle
              ? matched
              : matched
                ? [matched]
                : [],
          error: null,
          status: 200,
        };
      }
      if (state.table === 'master_products') {
        const slug = state.eqFilters.get('slug');
        const itemId = state.eqFilters.get('item_id');
        if (itemId === WATCHLIST_ITEM_ID) {
          return {
            data: state.rangeFrom > 0 ? [] : [masterRow],
            error: null,
            status: 200,
          };
        }
        const matched = slug === masterRow.slug ? masterRow : null;
        return {
          data:
            state.isMaybeSingle || state.isSingle
              ? matched
              : matched && state.rangeFrom === 0
                ? [matched]
                : [],
          error: null,
          status: 200,
        };
      }
      if (state.table === 'categories') {
        if (state.isMaybeSingle) {
          const id = String(state.eqFilters.get('id') ?? '');
          return options.fallbackCategory
            ? await options.fallbackCategory(id)
            : { data: null, error: null, status: 200 };
        }
        return await options.cachedCategories();
      }
      return { data: [], error: null, status: 200 };
    }),
  } as unknown as RateSchemaClient;
}

function makeComboClient(options: {
  cachedCategories: () => Promise<unknown>;
  fallbackCategory?: (id: string) => Promise<unknown>;
}): RateSchemaClient {
  const masterA = {
    id: COMBO_MASTER_A_ID,
    slug: 'wave120-combo-phone',
    name: 'Wave 120 Combo Phone',
    brand: 'Apple',
    model: 'Combo Phone',
    category_id: COMBO_CATEGORY_A_ID,
    entity_type: 'product',
    status: 'published',
    min_price: 20_000_000,
    max_price: 22_000_000,
    merchant_count: 1,
    metadata: { category_slug: 'smartphones' },
    specifications: {},
    created_at: '2026-12-01T00:00:00Z',
    updated_at: '2026-12-20T00:00:00Z',
  };
  const masterB = {
    id: COMBO_MASTER_B_ID,
    slug: 'wave120-combo-buds',
    name: 'Wave 120 Combo Buds',
    brand: 'Apple',
    model: 'Combo Buds',
    category_id: COMBO_CATEGORY_B_ID,
    entity_type: 'product',
    status: 'published',
    min_price: 4_500_000,
    max_price: 5_000_000,
    merchant_count: 1,
    metadata: { category_slug: 'earbuds' },
    specifications: {},
    created_at: '2026-12-01T00:00:00Z',
    updated_at: '2026-12-20T00:00:00Z',
  };

  return {
    from: makeMockQueryBuilder(async (state) => {
      if (state.table === 'master_products') {
        const slug = state.eqFilters.get('slug');
        const matched =
          slug === masterA.slug
            ? masterA
            : slug === masterB.slug
              ? masterB
              : null;
        return {
          data:
            state.isMaybeSingle || state.isSingle
              ? matched
              : matched
                ? [matched]
                : [],
          error: null,
          status: 200,
        };
      }
      if (state.table === 'categories') {
        if (state.isMaybeSingle) {
          const id = String(state.eqFilters.get('id') ?? '');
          return options.fallbackCategory
            ? await options.fallbackCategory(id)
            : { data: null, error: null, status: 200 };
        }
        return await options.cachedCategories();
      }
      return {
        data: state.isMaybeSingle || state.isSingle ? null : [],
        error: null,
        status: 200,
      };
    }),
  } as unknown as RateSchemaClient;
}

function makeMasterRecord(
  id: string,
  slug: string,
  categoryId: string,
  categorySlug: string
): MasterProduct {
  return {
    id,
    slug,
    name: slug,
    brand: 'Apple',
    model: slug,
    category_id: categoryId,
    status: 'published',
    min_price: 10_000_000,
    max_price: 12_000_000,
    merchant_count: 1,
    metadata: { category_slug: categorySlug },
    specifications: { category_slug: categorySlug },
  } as unknown as MasterProduct;
}

function makeOfferRecord(id: string, price: number): MerchantOffer {
  return {
    id,
    merchant_id: 'merchant-wave120',
    platform: 'shopee',
    merchant_name: 'Wave 120 Official',
    price_current: price,
    price_original: null,
    availability: 'in_stock',
    is_official: true,
    dosafe_risk_score: 0,
    review_risk_score: 0,
    review_risk_breakdown: { total_reviews: 20 },
    url: `https://shopee.vn/product/1/${id}`,
  } as unknown as MerchantOffer;
}

const savedEnv = {
  NEXT_PUBLIC_SUPABASE_URL: process.env.NEXT_PUBLIC_SUPABASE_URL,
  NEXT_PUBLIC_SUPABASE_ANON_KEY: process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY,
  SUPABASE_URL: process.env.SUPABASE_URL,
  SUPABASE_ANON_KEY: process.env.SUPABASE_ANON_KEY,
  RATE_ITEM_MODEL: process.env.RATE_ITEM_MODEL,
};

function restoreEnv(): void {
  for (const [key, val] of Object.entries(savedEnv)) {
    if (val === undefined) delete process.env[key];
    else process.env[key] = val;
  }
}

afterEach(() => {
  setRateClientForTests(null);
  resetRateClientForTests();
  resetOriginSchemaCacheForTests();
  restoreEnv();
});

describe('Wave 120 outage masking and CDN poisoning fixes (DOS/Rate#4999)', () => {
  describe('1. lookupMasterProductByGtin & GET /api/v1/rate/origin-lookup', () => {
    it('throws RateDataUnavailableError and calls onCacheability(false) when getRateClient() throws, without arming missing-schema TTL', async () => {
      delete process.env.NEXT_PUBLIC_SUPABASE_URL;
      delete process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY;
      delete process.env.SUPABASE_URL;
      delete process.env.SUPABASE_ANON_KEY;
      setRateClientForTests(null);
      resetRateClientForTests();

      const cacheabilityCalls: boolean[] = [];
      await assert.rejects(
        () =>
          lookupMasterProductByGtin(VALID_EAN13, {
            onCacheability: (cacheable) => {
              cacheabilityCalls.push(cacheable);
            },
          }),
        (err: unknown) => err instanceof RateDataUnavailableError
      );
      assert.deepEqual(cacheabilityCalls, [false]);

      // Subsequent lookup with a healthy client must still query DB (TTL was not armed).
      const healthyClient = makeOriginClient({
        product_identifiers: {
          data: [
            {
              id: '10000000-0000-4000-8000-000000004999',
              master_product_id: MASTER_ORIGIN_ID,
              item_id: null,
              identifier_type: 'ean13',
              identifier_value: VALID_EAN13,
              normalized_value: VALID_EAN13,
              market_code: 'VN/A',
              gs1_prefix_country: 'VN',
              country_of_origin: 'VN',
              authorized_distributor: 'Official VN',
              provenance: 'brand_official',
              source_url: null,
              verified_at: null,
            },
          ],
          error: null,
          status: 200,
        },
        master_products: {
          data: [
            {
              id: MASTER_ORIGIN_ID,
              slug: 'wave120-origin-item',
              name: 'Wave 120 Origin Item',
              brand: 'RateBrand',
              model: null,
              category_id: null,
              status: 'published',
              rating_score: 4.7,
              user_rating_weighted: 4.7,
              average_rating: 4.7,
              expert_rating: null,
              total_reviews: 12,
              authentic_review_count: 12,
              min_price: 500_000,
              merchant_count: 2,
              thumbnail: null,
              images: null,
              metadata: { category_slug: 'cosmetics' },
              specifications: null,
            },
          ],
          error: null,
          status: 200,
        },
      });
      const recovered = await lookupMasterProductByGtin(VALID_EAN13, {
        client: healthyClient,
      });
      assert.equal(recovered?.matched, true);
      assert.equal(recovered?.schemaReady, true);
    });

    it('GET /api/v1/rate/origin-lookup maps getRateClient() failure and upstream RateDataUnavailableError to HTTP 503 + Cache-Control: no-store while keeping genuine PGRST205 at HTTP 200', async () => {
      // 1. Missing Supabase env -> getRateClient() throws -> 503 + no-store
      delete process.env.NEXT_PUBLIC_SUPABASE_URL;
      delete process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY;
      delete process.env.SUPABASE_URL;
      delete process.env.SUPABASE_ANON_KEY;
      setRateClientForTests(null);
      resetRateClientForTests();

      const missingClientRes = await originLookupRoute.GET(
        new NextRequest(
          `https://rate.vn/api/v1/rate/origin-lookup?code=${VALID_EAN13}`,
          { headers: { 'x-forwarded-for': '198.51.100.10' } }
        )
      );
      assert.equal(missingClientRes.status, 503);
      assert.equal(missingClientRes.headers.get('cache-control'), 'no-store');
      const missingClientJson = (await missingClientRes.json()) as {
        ok: boolean;
        error: string;
      };
      assert.equal(missingClientJson.ok, false);
      assert.equal(missingClientJson.error.includes('SUPABASE'), false);

      // 2. Upstream error-less 503, 503+PGRST205, and malformed envelope -> 503 + no-store
      const outageEnvelopes: ReadonlyArray<{ label: string; value: unknown }> =
        [
          {
            label: 'error-less 503',
            value: { data: null, error: null, status: 503 },
          },
          {
            label: '503 with PGRST205',
            value: {
              data: null,
              error: { code: 'PGRST205', message: 'Service Unavailable' },
              status: 503,
            },
          },
          {
            label: 'malformed HTML string data',
            value: { data: '<html>503</html>', error: null, status: 200 },
          },
        ];

      for (let i = 0; i < outageEnvelopes.length; i += 1) {
        const tc = outageEnvelopes[i]!;
        resetOriginSchemaCacheForTests();
        setRateClientForTests(
          makeOriginClient({ product_identifiers: tc.value })
        );
        const res = await originLookupRoute.GET(
          new NextRequest(
            `https://rate.vn/api/v1/rate/origin-lookup?code=${VALID_EAN13}`,
            { headers: { 'x-forwarded-for': `198.51.100.${20 + i}` } }
          )
        );
        assert.equal(res.status, 503, `${tc.label} must return HTTP 503`);
        assert.equal(
          res.headers.get('cache-control'),
          'no-store',
          `${tc.label} must emit Cache-Control: no-store`
        );
      }

      // 3. Genuine PGRST205 pre-rollout missing-table (HTTP 404) stays HTTP 200
      resetOriginSchemaCacheForTests();
      setRateClientForTests(
        makeOriginClient({
          product_identifiers: {
            data: null,
            error: {
              code: 'PGRST205',
              message:
                'Could not find the table rate.product_identifiers in the schema cache',
            },
            status: 404,
          },
        })
      );
      const pgrst205Res = await originLookupRoute.GET(
        new NextRequest(
          `https://rate.vn/api/v1/rate/origin-lookup?code=${VALID_EAN13}`,
          { headers: { 'x-forwarded-for': '198.51.100.30' } }
        )
      );
      assert.equal(pgrst205Res.status, 200);
      assert.equal(
        pgrst205Res.headers.get('cache-control'),
        'public, s-maxage=60, stale-while-revalidate=120'
      );
      const pgrst205Body = (await pgrst205Res.json()) as {
        ok: boolean;
        data: { matched: boolean; schemaReady: boolean; gtin: string };
      };
      assert.equal(pgrst205Body.ok, true);
      assert.equal(pgrst205Body.data.matched, false);
      assert.equal(pgrst205Body.data.schemaReady, false);
      assert.equal(pgrst205Body.data.gtin, VALID_EAN13);
    });
  });

  describe('2. GET /api/v1/rate/watchlist category-slug degradation', () => {
    it('preserves public s-maxage=30 on healthy cached, fallback-hit, and fallback-not-found reads', async () => {
      process.env.RATE_ITEM_MODEL = '1';

      // 1. Healthy cached category hit
      setRateClientForTests(
        makeWatchlistClient({
          cachedCategories: async () => ({
            data: [{ id: WATCHLIST_CATEGORY_ID, slug: 'smartphones' }],
            error: null,
            status: 200,
          }),
        })
      );
      const cachedRes = await watchlistRoute.GET(
        new NextRequest(
          'https://rate.vn/api/v1/rate/watchlist?slugs=wave120-watch-item'
        )
      );
      assert.equal(cachedRes.status, 200);
      assert.equal(
        cachedRes.headers.get('cache-control'),
        'public, s-maxage=30, stale-while-revalidate=120'
      );
      const cachedBody = (await cachedRes.json()) as {
        ok: boolean;
        items: Record<string, { product_href: string }>;
      };
      assert.equal(cachedBody.ok, true);
      assert.equal(
        cachedBody.items['wave120-watch-item']?.product_href,
        '/smartphones/wave120-watch-item'
      );

      // 2. Healthy cache miss + healthy fallback hit
      setRateClientForTests(
        makeWatchlistClient({
          cachedCategories: async () => ({
            data: [],
            error: null,
            status: 200,
          }),
          fallbackCategory: async () => ({
            data: { slug: 'smartphones' },
            error: null,
            status: 200,
          }),
        })
      );
      const fallbackHitRes = await watchlistRoute.GET(
        new NextRequest(
          'https://rate.vn/api/v1/rate/watchlist?slugs=wave120-watch-item'
        )
      );
      assert.equal(fallbackHitRes.status, 200);
      assert.equal(
        fallbackHitRes.headers.get('cache-control'),
        'public, s-maxage=30, stale-while-revalidate=120'
      );

      // 3. Healthy cache miss + healthy not-found (data: null, error: null, status: 200)
      setRateClientForTests(
        makeWatchlistClient({
          cachedCategories: async () => ({
            data: [],
            error: null,
            status: 200,
          }),
          fallbackCategory: async () => ({
            data: null,
            error: null,
            status: 200,
          }),
        })
      );
      const fallbackMissRes = await watchlistRoute.GET(
        new NextRequest(
          'https://rate.vn/api/v1/rate/watchlist?slugs=wave120-watch-item'
        )
      );
      assert.equal(fallbackMissRes.status, 200);
      assert.equal(
        fallbackMissRes.headers.get('cache-control'),
        'public, s-maxage=30, stale-while-revalidate=120'
      );
    });

    it('emits Cache-Control: no-store when getCachedCategorySlugById throws or fallback returns error, error-less 5xx, malformed envelope, or throws', async () => {
      process.env.RATE_ITEM_MODEL = '1';

      // 1. getCachedCategorySlugById() throws (error-less 503 on cached categories list)
      setRateClientForTests(
        makeWatchlistClient({
          cachedCategories: async () => {
            throw new Error('cached categories DB timeout');
          },
        })
      );
      const cachedThrowRes = await watchlistRoute.GET(
        new NextRequest(
          'https://rate.vn/api/v1/rate/watchlist?slugs=wave120-watch-item'
        )
      );
      assert.equal(cachedThrowRes.status, 200);
      assert.equal(cachedThrowRes.headers.get('cache-control'), 'no-store');

      // 2. Fallback query outage / malformed cases
      const fallbackOutages: ReadonlyArray<{
        label: string;
        fn: () => Promise<unknown>;
      }> = [
        {
          label: 'fallback query error',
          fn: async () => ({
            data: null,
            error: { code: '57014', message: 'statement timeout' },
            status: 500,
          }),
        },
        {
          label: 'fallback error-less numeric 503',
          fn: async () => ({ data: null, error: null, status: 503 }),
        },
        {
          label: 'fallback error-less string 502 with data',
          fn: async () => ({
            data: { slug: 'smartphones' },
            error: null,
            status: '502',
          }),
        },
        {
          label: 'fallback null envelope',
          fn: async () => null,
        },
        {
          label: 'fallback empty envelope',
          fn: async () => ({}),
        },
        {
          label: 'fallback HTML string data',
          fn: async () => ({
            data: '<html>503</html>',
            error: null,
            status: 200,
          }),
        },
        {
          label: 'fallback array data',
          fn: async () => ({ data: [], error: null, status: 200 }),
        },
        {
          label: 'fallback throwing status getter',
          fn: async () => makeThrowingGetterEnvelope('status'),
        },
        {
          label: 'fallback throwing data.slug getter',
          fn: async () => makeThrowingSlugDataEnvelope(),
        },
        {
          label: 'fallback revoked Proxy envelope',
          fn: async () => makeRevokedProxy(),
        },
        {
          label: 'fallback throws error',
          fn: async () => {
            throw new Error('ECONNRESET categories fallback');
          },
        },
      ];

      for (const tc of fallbackOutages) {
        setRateClientForTests(
          makeWatchlistClient({
            cachedCategories: async () => ({
              data: [],
              error: null,
              status: 200,
            }),
            fallbackCategory: tc.fn,
          })
        );
        const res = await watchlistRoute.GET(
          new NextRequest(
            'https://rate.vn/api/v1/rate/watchlist?slugs=wave120-watch-item'
          )
        );
        assert.equal(res.status, 200, `${tc.label} stays 200 degraded`);
        assert.equal(
          res.headers.get('cache-control'),
          'no-store',
          `${tc.label} must emit Cache-Control: no-store`
        );
      }
    });
  });

  describe('3. executeComboCartOptimization & GET /api/v1/rate/combo-cart category-slug degradation', () => {
    it('propagates degraded flag from resolveItemCategorySlugs in executeComboCartOptimization', async () => {
      const masterA = makeMasterRecord(
        COMBO_MASTER_A_ID,
        'wave120-combo-a',
        COMBO_CATEGORY_A_ID,
        'smartphones'
      );
      const masterB = makeMasterRecord(
        COMBO_MASTER_B_ID,
        'wave120-combo-b',
        COMBO_CATEGORY_B_ID,
        'earbuds'
      );
      const baseReaders = {
        resolveWatchlistSlug: async () => null,
        getCachedMasterProductBySlug: async (slug: string) =>
          slug === 'wave120-combo-a'
            ? masterA
            : slug === 'wave120-combo-b'
              ? masterB
              : null,
        getMasterProductOffersBatch: async () =>
          new Map<string, MerchantOffer[]>([
            [COMBO_MASTER_A_ID, [makeOfferRecord('off-a', 20_000_000)]],
            [COMBO_MASTER_B_ID, [makeOfferRecord('off-b', 4_500_000)]],
          ]),
        getCachedMerchantProfileById: async () => null,
      };

      const healthyRes = await executeComboCartOptimization(
        { items: ['wave120-combo-a', 'wave120-combo-b'] },
        {
          ...baseReaders,
          getCachedCategorySlugById: async () =>
            new Map([
              [COMBO_CATEGORY_A_ID, 'smartphones'],
              [COMBO_CATEGORY_B_ID, 'earbuds'],
            ]),
        }
      );
      assert.equal(healthyRes.ok, true);
      if (healthyRes.ok) {
        assert.equal(healthyRes.degraded, false);
      }

      const cachedThrowRes = await executeComboCartOptimization(
        { items: ['wave120-combo-a', 'wave120-combo-b'] },
        {
          ...baseReaders,
          getCachedCategorySlugById: async () => {
            throw new Error('category cache outage');
          },
        }
      );
      assert.equal(cachedThrowRes.ok, true);
      if (cachedThrowRes.ok) {
        assert.equal(cachedThrowRes.degraded, true);
      }

      const nonMapRes = await executeComboCartOptimization(
        { items: ['wave120-combo-a', 'wave120-combo-b'] },
        {
          ...baseReaders,
          getCachedCategorySlugById: async () => ({ notAMap: true }) as never,
          getCategorySlugByIdUncached: async () => 'smartphones',
        }
      );
      assert.equal(nonMapRes.ok, true);
      if (nonMapRes.ok) {
        assert.equal(nonMapRes.degraded, true);
      }

      const uncachedThrowRes = await executeComboCartOptimization(
        { items: ['wave120-combo-a', 'wave120-combo-b'] },
        {
          ...baseReaders,
          getCachedCategorySlugById: async () => new Map(),
          getCategorySlugByIdUncached: async () => {
            throw new RateDataUnavailableError('categories', {
              message: 'HTTP 503',
            });
          },
        }
      );
      assert.equal(uncachedThrowRes.ok, true);
      if (uncachedThrowRes.ok) {
        assert.equal(uncachedThrowRes.degraded, true);
      }
    });

    it('GET /api/v1/rate/combo-cart preserves public s-maxage=60 on healthy reads and downgrades to no-store on category-slug throws, errors, error-less 5xx, and malformed envelopes', async () => {
      process.env.RATE_ITEM_MODEL = '0';

      // 1. Healthy cached read -> public, s-maxage=60, stale-while-revalidate=300
      setRateClientForTests(
        makeComboClient({
          cachedCategories: async () => ({
            data: [
              { id: COMBO_CATEGORY_A_ID, slug: 'smartphones' },
              { id: COMBO_CATEGORY_B_ID, slug: 'earbuds' },
            ],
            error: null,
            status: 200,
          }),
        })
      );
      const healthyRes = await comboCartRoute.GET(
        new NextRequest(
          'https://rate.vn/api/v1/rate/combo-cart?items=wave120-combo-phone,wave120-combo-buds',
          { headers: { 'x-forwarded-for': '198.51.100.40' } }
        )
      );
      assert.equal(healthyRes.status, 200);
      assert.equal(
        healthyRes.headers.get('cache-control'),
        'public, s-maxage=60, stale-while-revalidate=300'
      );

      // 2. Healthy cache miss + healthy null not-found -> stays public cacheable
      setRateClientForTests(
        makeComboClient({
          cachedCategories: async () => ({
            data: [],
            error: null,
            status: 200,
          }),
          fallbackCategory: async () => ({
            data: null,
            error: null,
            status: 200,
          }),
        })
      );
      const healthyNotFoundRes = await comboCartRoute.GET(
        new NextRequest(
          'https://rate.vn/api/v1/rate/combo-cart?items=wave120-combo-phone,wave120-combo-buds',
          { headers: { 'x-forwarded-for': '198.51.100.41' } }
        )
      );
      assert.equal(healthyNotFoundRes.status, 200);
      assert.equal(
        healthyNotFoundRes.headers.get('cache-control'),
        'public, s-maxage=60, stale-while-revalidate=300'
      );

      // 3. Cached category lookup throws -> no-store
      setRateClientForTests(
        makeComboClient({
          cachedCategories: async () => {
            throw new Error('categories list unavailable');
          },
        })
      );
      const cachedErrRes = await comboCartRoute.GET(
        new NextRequest(
          'https://rate.vn/api/v1/rate/combo-cart?items=wave120-combo-phone,wave120-combo-buds',
          { headers: { 'x-forwarded-for': '198.51.100.42' } }
        )
      );
      assert.equal(cachedErrRes.status, 200);
      assert.equal(cachedErrRes.headers.get('cache-control'), 'no-store');

      // 4. Fallback category lookup errors, error-less 5xx, malformed envelopes, and throws -> no-store
      const fallbackOutages: ReadonlyArray<{
        label: string;
        fn: () => Promise<unknown>;
      }> = [
        {
          label: 'fallback query error',
          fn: async () => ({
            data: null,
            error: { code: '57014', message: 'statement timeout' },
            status: 500,
          }),
        },
        {
          label: 'fallback error-less numeric 503',
          fn: async () => ({ data: null, error: null, status: 503 }),
        },
        {
          label: 'fallback error-less string 503 with data',
          fn: async () => ({
            data: { slug: 'smartphones' },
            error: null,
            status: '503',
          }),
        },
        {
          label: 'fallback null envelope',
          fn: async () => null,
        },
        {
          label: 'fallback empty envelope',
          fn: async () => ({}),
        },
        {
          label: 'fallback HTML string data',
          fn: async () => ({
            data: '<html>503</html>',
            error: null,
            status: 200,
          }),
        },
        {
          label: 'fallback array data',
          fn: async () => ({ data: [], error: null, status: 200 }),
        },
        {
          label: 'fallback throwing status getter',
          fn: async () => makeThrowingGetterEnvelope('status'),
        },
        {
          label: 'fallback throwing data.slug getter',
          fn: async () => makeThrowingSlugDataEnvelope(),
        },
        {
          label: 'fallback revoked Proxy envelope',
          fn: async () => makeRevokedProxy(),
        },
        {
          label: 'fallback throws error',
          fn: async () => {
            throw new Error('socket hang up on categories');
          },
        },
      ];

      for (let i = 0; i < fallbackOutages.length; i += 1) {
        const tc = fallbackOutages[i]!;
        setRateClientForTests(
          makeComboClient({
            cachedCategories: async () => ({
              data: [],
              error: null,
              status: 200,
            }),
            fallbackCategory: tc.fn,
          })
        );
        const res = await comboCartRoute.GET(
          new NextRequest(
            'https://rate.vn/api/v1/rate/combo-cart?items=wave120-combo-phone,wave120-combo-buds',
            { headers: { 'x-forwarded-for': `198.51.100.${50 + i}` } }
          )
        );
        assert.equal(res.status, 200, `${tc.label} stays 200 degraded`);
        assert.equal(
          res.headers.get('cache-control'),
          'no-store',
          `${tc.label} must emit Cache-Control: no-store`
        );
      }
    });
  });
});
