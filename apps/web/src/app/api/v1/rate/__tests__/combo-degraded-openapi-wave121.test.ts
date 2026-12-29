/**
 * Regression suite for DOS/Rate#5012 (Wave 121):
 * - Enforces Cache-Control: no-store when executeComboCartOptimization returns
 *   degraded: true on GET /api/v1/rate/og?type=combo (both 200 PNG and 404 miss
 *   paths) and GET /api/v1/rate/markdown?path=/combo-cart&items=...
 * - Preserves public edge caching on clean combo reads and clean 404 misses,
 *   including prototype-pollution immunity against Object.prototype.degraded.
 * - Verifies OpenAPI 3.1 parity for /origin-lookup 503, /watchlist and
 *   /combo-cart degraded no-store triggers, and /og + /markdown combo degraded
 *   no-store documentation.
 */
import assert from 'node:assert/strict';
import { afterEach, describe, it } from 'node:test';
import { NextRequest } from 'next/server';
import {
  OG_TRUTH_CARD_CACHE_CONTROL,
  type ComboTruthCardData,
} from '@/lib/og-truth-card';
import {
  resetRateClientForTests,
  setRateClientForTests,
  type RateSchemaClient,
} from '@/lib/rate-api';
import { BoundedSlidingWindowRateLimiter } from '@/server/rate/api-handler';
import { buildRateOpenApiSpec } from '@/server/rate/openapi';
import * as ogRoute from '../og/route';
import * as markdownRoute from '../markdown/route';
import * as comboCartRoute from '../combo-cart/route';
import * as openapiRoute from '../openapi/route';
import * as openapiJsonRoute from '../openapi.json/route';

const EM_EN_DASH_RE = /[\u2013\u2014]/;
const TEN_POINT_RE = /\d+(?:[.,]\d+)?\s*\/\s*10\b|thang\s+10/i;

const COMBO_MASTER_A_ID = '55555555-5555-4555-8555-555555555012';
const COMBO_MASTER_B_ID = '66666666-6666-4666-8666-666666665012';
const COMBO_CATEGORY_A_ID = '77777777-7777-4777-8777-777777775012';
const COMBO_CATEGORY_B_ID = '88888888-8888-4888-8888-888888885012';
const MERCHANT_ID = '99999999-9999-4999-8999-999999995012';
const NOW_ISO = new Date().toISOString();

const SAMPLE_COMBO_CARD: ComboTruthCardData = {
  type: 'combo',
  items: [
    { slug: 'wave121-combo-phone', name: 'Wave 121 Combo Phone' },
    { slug: 'wave121-combo-buds', name: 'Wave 121 Combo Buds' },
  ],
  query: {
    officialOnly: false,
    minTrust: 80,
    maxStores: 3,
    shippingVnd: 0,
  },
  singleStoreBest: {
    distinctStoreCount: 1,
    itemsSubtotalVnd: 24_500_000,
    shippingVnd: 0,
    totalVnd: 24_500_000,
    allOfficial: true,
    avgTrustScore: 95,
    verifiedSafeStoreCount: 1,
    storeNames: ['Wave 121 Official'],
  },
  multiStoreOptimal: {
    distinctStoreCount: 1,
    itemsSubtotalVnd: 24_500_000,
    shippingVnd: 0,
    totalVnd: 24_500_000,
    allOfficial: true,
    avgTrustScore: 95,
    verifiedSafeStoreCount: 1,
    storeNames: ['Wave 121 Official'],
  },
  savingsVsSingleStoreVnd: 0,
  savingsVsSingleStorePct: 0,
  snapshotTimestampIso: NOW_ISO,
};

function makeFreshLimiter(): BoundedSlidingWindowRateLimiter {
  return new BoundedSlidingWindowRateLimiter({
    windowMs: 60_000,
    maxRequests: 100,
    maxBuckets: 100,
  });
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

function makeComboClient(options: {
  cachedCategories: () => Promise<unknown>;
  fallbackCategory?: (id: string) => Promise<unknown>;
}): RateSchemaClient {
  const masterA = {
    id: COMBO_MASTER_A_ID,
    slug: 'wave121-combo-phone',
    name: 'Wave 121 Combo Phone',
    brand: 'Apple',
    model: 'Combo Phone',
    category_id: COMBO_CATEGORY_A_ID,
    entity_type: 'product',
    status: 'published',
    min_price: 20_000_000,
    max_price: 22_000_000,
    merchant_count: 1,
    rating_score: 4.7,
    user_rating_weighted: 4.7,
    average_rating: 4.7,
    expert_rating: 8.6,
    total_reviews: 25,
    authentic_review_count: 24,
    metadata: { category_slug: 'smartphones' },
    specifications: {},
    created_at: '2026-12-01T00:00:00Z',
    updated_at: '2026-12-20T00:00:00Z',
  };
  const masterB = {
    id: COMBO_MASTER_B_ID,
    slug: 'wave121-combo-buds',
    name: 'Wave 121 Combo Buds',
    brand: 'Apple',
    model: 'Combo Buds',
    category_id: COMBO_CATEGORY_B_ID,
    entity_type: 'product',
    status: 'published',
    min_price: 4_500_000,
    max_price: 5_000_000,
    merchant_count: 1,
    rating_score: 4.8,
    user_rating_weighted: 4.8,
    average_rating: 4.8,
    expert_rating: 8.8,
    total_reviews: 19,
    authentic_review_count: 18,
    metadata: { category_slug: 'earbuds' },
    specifications: {},
    created_at: '2026-12-01T00:00:00Z',
    updated_at: '2026-12-20T00:00:00Z',
  };
  const offers = [
    {
      id: 'offer-wave121-phone',
      cluster_id: COMBO_MASTER_A_ID,
      master_product_id: COMBO_MASTER_A_ID,
      merchant_id: MERCHANT_ID,
      merchant_name: 'Wave 121 Official',
      merchant_is_official: true,
      platform: 'shopee',
      currency: 'VND',
      title: 'Wave 121 Combo Phone Official',
      price_current: 20_000_000,
      price_original: 22_000_000,
      availability: 'in_stock',
      in_stock: true,
      is_official: true,
      dosafe_risk_score: 4,
      review_risk_score: 4,
      risk_score: 4,
      url: 'https://shopee.vn/wave121-combo-phone',
      observed_at: NOW_ISO,
      updated_at: NOW_ISO,
    },
    {
      id: 'offer-wave121-buds',
      cluster_id: COMBO_MASTER_B_ID,
      master_product_id: COMBO_MASTER_B_ID,
      merchant_id: MERCHANT_ID,
      merchant_name: 'Wave 121 Official',
      merchant_is_official: true,
      platform: 'shopee',
      currency: 'VND',
      title: 'Wave 121 Combo Buds Official',
      price_current: 4_500_000,
      price_original: 5_000_000,
      availability: 'in_stock',
      in_stock: true,
      is_official: true,
      dosafe_risk_score: 4,
      review_risk_score: 4,
      risk_score: 4,
      url: 'https://shopee.vn/wave121-combo-buds',
      observed_at: NOW_ISO,
      updated_at: NOW_ISO,
    },
  ];

  return {
    rpc: async () => ({ data: [], error: null, status: 200 }),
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
              : matched && state.rangeFrom === 0
                ? [matched]
                : [],
          error: null,
          status: 200,
        };
      }
      if (
        state.table === 'products' ||
        state.table === 'v_products_with_merchant_trust'
      ) {
        if (state.rangeFrom > 0) {
          return { data: [], error: null, status: 200 };
        }
        const clusterIds = state.inFilters.get('cluster_id');
        if (clusterIds) {
          return {
            data: offers.filter((o) => clusterIds.includes(o.cluster_id)),
            error: null,
            status: 200,
          };
        }
        const clusterId = state.eqFilters.get('cluster_id');
        if (clusterId) {
          return {
            data: offers.filter((o) => o.cluster_id === clusterId),
            error: null,
            status: 200,
          };
        }
        return { data: offers, error: null, status: 200 };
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

async function withPollutedDegradedPrototype(
  fn: () => Promise<void>
): Promise<void> {
  const proto = Object.prototype as Record<string, unknown>;
  const prev = Object.getOwnPropertyDescriptor(proto, 'degraded');
  try {
    Object.defineProperty(proto, 'degraded', {
      value: true,
      configurable: true,
      writable: true,
    });
    await fn();
  } finally {
    if (prev) {
      Object.defineProperty(proto, 'degraded', prev);
    } else {
      delete proto.degraded;
    }
  }
}

const savedItemModel = process.env.RATE_ITEM_MODEL;

afterEach(() => {
  setRateClientForTests(null);
  resetRateClientForTests();
  if (savedItemModel === undefined) {
    delete process.env.RATE_ITEM_MODEL;
  } else {
    process.env.RATE_ITEM_MODEL = savedItemModel;
  }
});

describe('Wave 121 combo degraded OG/Markdown no-store & OpenAPI parity (DOS/Rate#5012)', () => {
  describe('1. GET /api/v1/rate/og?type=combo', () => {
    it('preserves public s-maxage on clean combo 200 PNG and short cache on clean 404 miss via DEFAULT_RESOLVERS', async () => {
      process.env.RATE_ITEM_MODEL = '0';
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

      const cleanPngRes = await ogRoute.GET(
        new NextRequest(
          'https://rate.vn/api/v1/rate/og?type=combo&items=wave121-combo-phone,wave121-combo-buds&locale=en',
          { headers: { 'x-forwarded-for': '198.51.100.121' } }
        )
      );
      assert.equal(cleanPngRes.status, 200);
      assert.equal(cleanPngRes.headers.get('content-type'), 'image/png');
      assert.equal(
        cleanPngRes.headers.get('cache-control'),
        OG_TRUTH_CARD_CACHE_CONTROL
      );

      const cleanMissRes = await ogRoute.GET(
        new NextRequest(
          'https://rate.vn/api/v1/rate/og?type=combo&items=wave121-combo-phone,wave121-missing-slug&locale=en',
          { headers: { 'x-forwarded-for': '198.51.100.122' } }
        )
      );
      assert.equal(cleanMissRes.status, 404);
      assert.equal(
        cleanMissRes.headers.get('cache-control'),
        'public, max-age=0, s-maxage=60'
      );

      // Backwards-compatible defaultResolveComboTruthCard still returns card or null directly.
      const directCard = await ogRoute.defaultResolveComboTruthCard({
        type: 'combo',
        items: ['wave121-combo-phone', 'wave121-combo-buds'],
        officialOnly: false,
        minTrust: 80,
        maxStores: 3,
        shippingVnd: 0,
        locale: 'en',
        format: 'og',
        download: false,
      });
      assert.ok(directCard);
      assert.equal(directCard.type, 'combo');
      assert.equal(directCard.items.length, 2);
    });

    it('emits Cache-Control: no-store on both 200 PNG and 404 miss when executeComboCartOptimization degrades', async () => {
      process.env.RATE_ITEM_MODEL = '0';

      const outageCases: ReadonlyArray<{
        label: string;
        client: () => RateSchemaClient;
      }> = [
        {
          label: 'cached categories throws',
          client: () =>
            makeComboClient({
              cachedCategories: async () => {
                throw new Error('categories cache outage');
              },
            }),
        },
        {
          label: 'fallback category returns error-less 503',
          client: () =>
            makeComboClient({
              cachedCategories: async () => ({
                data: [],
                error: null,
                status: 200,
              }),
              fallbackCategory: async () => ({
                data: null,
                error: null,
                status: 503,
              }),
            }),
        },
        {
          label: 'fallback category returns malformed HTML string',
          client: () =>
            makeComboClient({
              cachedCategories: async () => ({
                data: [],
                error: null,
                status: 200,
              }),
              fallbackCategory: async () => ({
                data: '<html>503</html>',
                error: null,
                status: 200,
              }),
            }),
        },
      ];

      for (let i = 0; i < outageCases.length; i += 1) {
        const tc = outageCases[i]!;
        setRateClientForTests(tc.client());

        const pngRes = await ogRoute.GET(
          new NextRequest(
            'https://rate.vn/api/v1/rate/og?type=combo&items=wave121-combo-phone,wave121-combo-buds&locale=en',
            { headers: { 'x-forwarded-for': `198.51.100.${130 + i}` } }
          )
        );
        assert.equal(
          pngRes.status,
          200,
          `${tc.label} must still render 200 PNG`
        );
        assert.equal(pngRes.headers.get('content-type'), 'image/png');
        assert.equal(
          pngRes.headers.get('cache-control'),
          'no-store',
          `${tc.label} 200 PNG must emit Cache-Control: no-store`
        );

        const missRes = await ogRoute.GET(
          new NextRequest(
            'https://rate.vn/api/v1/rate/og?type=combo&items=wave121-combo-phone,wave121-missing-slug&locale=en',
            { headers: { 'x-forwarded-for': `198.51.100.${140 + i}` } }
          )
        );
        assert.equal(missRes.status, 404, `${tc.label} miss stays 404`);
        assert.equal(
          missRes.headers.get('cache-control'),
          'no-store',
          `${tc.label} 404 miss must emit Cache-Control: no-store`
        );
      }
    });

    it('supports both ComboTruthCardResolution and legacy ComboTruthCardData resolvers and resists Object.prototype.degraded pollution', async () => {
      const baseResolvers = {
        resolveProduct: async () => null,
        resolveVersus: async () => null,
        resolveDeals: async () => {
          throw new Error('unused');
        },
      };

      // Status-bearing degraded 200 PNG -> no-store
      const degraded200 = await ogRoute.handleOgTruthCardRequest(
        new NextRequest(
          'https://rate.vn/api/v1/rate/og?type=combo&items=wave121-combo-phone,wave121-combo-buds&locale=en'
        ),
        {
          ...baseResolvers,
          resolveCombo: async () => ({
            card: SAMPLE_COMBO_CARD,
            degraded: true,
          }),
          rateLimiter: makeFreshLimiter(),
        }
      );
      assert.equal(degraded200.status, 200);
      assert.equal(degraded200.headers.get('cache-control'), 'no-store');

      // Status-bearing degraded 404 miss -> no-store
      const degraded404 = await ogRoute.handleOgTruthCardRequest(
        new NextRequest(
          'https://rate.vn/api/v1/rate/og?type=combo&items=wave121-combo-phone,wave121-combo-buds&locale=en'
        ),
        {
          ...baseResolvers,
          resolveCombo: async () => ({
            card: null,
            degraded: true,
          }),
          rateLimiter: makeFreshLimiter(),
        }
      );
      assert.equal(degraded404.status, 404);
      assert.equal(degraded404.headers.get('cache-control'), 'no-store');

      // Legacy ComboTruthCardData return + prototype pollution -> still public s-maxage
      await withPollutedDegradedPrototype(async () => {
        const legacyRes = await ogRoute.handleOgTruthCardRequest(
          new NextRequest(
            'https://rate.vn/api/v1/rate/og?type=combo&items=wave121-combo-phone,wave121-combo-buds&locale=en'
          ),
          {
            ...baseResolvers,
            resolveCombo: async () => SAMPLE_COMBO_CARD,
            rateLimiter: makeFreshLimiter(),
          }
        );
        assert.equal(legacyRes.status, 200);
        assert.equal(
          legacyRes.headers.get('cache-control'),
          OG_TRUTH_CARD_CACHE_CONTROL
        );
      });
    });
  });

  describe('2. GET /api/v1/rate/markdown?path=/combo-cart', () => {
    it('preserves public s-maxage=60 on clean combo Markdown and resists Object.prototype.degraded pollution', async () => {
      process.env.RATE_ITEM_MODEL = '0';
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

      await withPollutedDegradedPrototype(async () => {
        const res = await markdownRoute.GET(
          new NextRequest(
            'https://rate.vn/api/v1/rate/markdown?path=/combo-cart&items=wave121-combo-phone,wave121-combo-buds&locale=en',
            { headers: { 'x-forwarded-for': '198.51.100.160' } }
          )
        );
        assert.equal(res.status, 200);
        assert.equal(
          res.headers.get('content-type'),
          'text/markdown; charset=utf-8'
        );
        assert.equal(
          res.headers.get('cache-control'),
          'public, s-maxage=60, stale-while-revalidate=300'
        );
        const body = await res.text();
        assert.ok(body.includes('# Rate - Multi-Platform Combo Cart Plan'));
        assert.equal(EM_EN_DASH_RE.test(body), false);
        assert.equal(TEN_POINT_RE.test(body), false);
      });
    });

    it('emits Cache-Control: no-store when executeComboCartOptimization returns degraded: true', async () => {
      process.env.RATE_ITEM_MODEL = '0';

      const outageCases: ReadonlyArray<{
        label: string;
        client: () => RateSchemaClient;
      }> = [
        {
          label: 'cached categories throws',
          client: () =>
            makeComboClient({
              cachedCategories: async () => {
                throw new Error('categories cache timeout');
              },
            }),
        },
        {
          label: 'fallback category query error',
          client: () =>
            makeComboClient({
              cachedCategories: async () => ({
                data: [],
                error: null,
                status: 200,
              }),
              fallbackCategory: async () => ({
                data: null,
                error: { code: '57014', message: 'statement timeout' },
                status: 500,
              }),
            }),
        },
        {
          label: 'fallback category error-less 503',
          client: () =>
            makeComboClient({
              cachedCategories: async () => ({
                data: [],
                error: null,
                status: 200,
              }),
              fallbackCategory: async () => ({
                data: null,
                error: null,
                status: 503,
              }),
            }),
        },
      ];

      for (let i = 0; i < outageCases.length; i += 1) {
        const tc = outageCases[i]!;
        setRateClientForTests(tc.client());
        const res = await markdownRoute.GET(
          new NextRequest(
            'https://rate.vn/api/v1/rate/markdown?path=/combo-cart&items=wave121-combo-phone,wave121-combo-buds&locale=en',
            { headers: { 'x-forwarded-for': `198.51.100.${170 + i}` } }
          )
        );
        assert.equal(
          res.status,
          200,
          `${tc.label} must still return 200 Markdown`
        );
        assert.equal(
          res.headers.get('content-type'),
          'text/markdown; charset=utf-8'
        );
        assert.equal(
          res.headers.get('cache-control'),
          'no-store',
          `${tc.label} must emit Cache-Control: no-store`
        );
      }
    });
  });

  describe('3. OpenAPI 3.1 parity for 503 and degraded Cache-Control: no-store', () => {
    it('syncs /origin-lookup 503, /watchlist and /combo-cart degradedReason, and /og + /markdown combo degraded no-store across direct spec and route handlers', async () => {
      const directSpec = buildRateOpenApiSpec('https://rate.vn');
      const [resOpenapi, resOpenapiJson] = await Promise.all([
        openapiRoute.GET(
          new NextRequest('https://rate.vn/api/v1/rate/openapi')
        ),
        openapiJsonRoute.GET(
          new NextRequest('https://rate.vn/api/v1/rate/openapi.json')
        ),
      ]);
      assert.equal(resOpenapi.status, 200);
      assert.equal(resOpenapiJson.status, 200);
      const routeSpec = (await resOpenapi.json()) as typeof directSpec;
      const routeJsonSpec = (await resOpenapiJson.json()) as typeof directSpec;
      assert.deepEqual(routeSpec, routeJsonSpec);

      for (const spec of [directSpec, routeSpec]) {
        // 1. /api/v1/rate/origin-lookup documents 503 with Cache-Control: no-store + ApiError
        const origin503 =
          spec.paths['/api/v1/rate/origin-lookup']?.get?.responses['503'];
        assert.ok(origin503, '/api/v1/rate/origin-lookup must document 503');
        assert.equal(
          origin503.headers?.['Cache-Control']?.schema.example,
          'no-store'
        );
        assert.equal(
          (
            origin503.content?.['application/json']?.schema as {
              $ref?: string;
            }
          )?.$ref,
          '#/components/schemas/ApiError'
        );
        assert.equal(EM_EN_DASH_RE.test(origin503.description), false);

        // 2. /api/v1/rate/watchlist documents degraded no-store on 200 Cache-Control
        const watchlistCc =
          spec.paths['/api/v1/rate/watchlist']?.get?.responses['200']
            ?.headers?.['Cache-Control'];
        assert.ok(watchlistCc);
        assert.equal(
          watchlistCc.schema.example,
          'public, s-maxage=30, stale-while-revalidate=120'
        );
        assert.match(watchlistCc.description, /Returns `no-store` when/i);
        assert.equal(EM_EN_DASH_RE.test(watchlistCc.description), false);

        // 3. /api/v1/rate/combo-cart documents degraded no-store on 200 Cache-Control
        const comboGet = spec.paths['/api/v1/rate/combo-cart']?.get;
        assert.ok(comboGet);
        assert.match(
          comboGet.description ?? '',
          /Limited to 60 requests per minute/i
        );
        assert.doesNotMatch(
          comboGet.description ?? '',
          /120 requests per minute/i
        );
        const comboCc = comboGet.responses['200']?.headers?.['Cache-Control'];
        assert.ok(comboCc);
        assert.equal(
          comboCc.schema.example,
          'public, s-maxage=60, stale-while-revalidate=300'
        );
        assert.match(comboCc.description, /Returns `no-store` when/i);
        assert.equal(EM_EN_DASH_RE.test(comboCc.description), false);

        // 4. /api/v1/rate/og documents type=combo degraded no-store on 200 Cache-Control
        const ogCc =
          spec.paths['/api/v1/rate/og']?.get?.responses['200']?.headers?.[
            'Cache-Control'
          ];
        assert.ok(ogCc);
        assert.match(ogCc.description, /`type=combo`/);
        assert.match(ogCc.description, /Returns `no-store` when/i);
        assert.equal(EM_EN_DASH_RE.test(ogCc.description), false);

        // 5. /api/v1/rate/markdown documents /combo-cart degraded no-store on 200 Cache-Control
        const markdownCc =
          spec.paths['/api/v1/rate/markdown']?.get?.responses['200']?.headers?.[
            'Cache-Control'
          ];
        assert.ok(markdownCc);
        assert.match(markdownCc.description, /`\/combo-cart`/);
        assert.match(
          markdownCc.description,
          /`\/combo-cart\?items=\.\.\.`.*no-store/i
        );
        assert.equal(EM_EN_DASH_RE.test(markdownCc.description), false);
      }

      const optionsRes = await comboCartRoute.OPTIONS();
      assert.equal(optionsRes.status, 204);
      assert.equal(optionsRes.headers.get('ratelimit-limit'), '60');
      assert.equal(optionsRes.headers.get('ratelimit-remaining'), '60');
      assert.equal(optionsRes.headers.get('ratelimit-reset'), '60');
      assert.equal(optionsRes.headers.get('ratelimit-policy'), '60;w=60');
    });
  });
});
