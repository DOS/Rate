import assert from 'node:assert/strict';
import { afterEach, describe, it } from 'node:test';
import { NextRequest } from 'next/server';
import {
  ItemModelUnavailableError,
  RateDataUnavailableError,
  resetRateClientForTests,
  setRateClientForTests,
  type MasterProduct,
  type MerchantOffer,
  type RateItem,
  type RateItemVariant,
  type RateSchemaClient,
} from '@/lib/rate-api';
import {
  resolveCompareTargets,
  resolveCompareTargetsResult,
  resolveWatchlistSlug,
  resolveWatchlistSlugResult,
  type ItemCompareClient,
} from '@/server/rate/item-compare';
import { executeComboCartOptimization } from '@/server/rate/combo-cart';
import * as watchlistRoute from '@/app/api/v1/rate/watchlist/route';
import * as comboCartRoute from '@/app/api/v1/rate/combo-cart/route';
import * as ogRoute from '@/app/api/v1/rate/og/route';
import * as markdownRoute from '@/app/api/v1/rate/markdown/route';

const SUPABASE_URL = 'https://stub.supabase.test';
const ANON_KEY = 'anon-test-key';
const GOOD_TOKEN = 'wave122-good-user-token';

const ITEM_ID = '11111111-1111-4111-8111-111111115025';
const MASTER_128_ID = '22222222-2222-4222-8222-222222225025';
const MASTER_256_ID = '33333333-3333-4333-8333-333333335025';
const MASTER_BUDS_ID = '44444444-4444-4444-8444-444444445025';
const CAT_PHONES_ID = '55555555-5555-4555-8555-555555555025';
const CAT_EARBUDS_ID = '66666666-6666-4666-8666-666666665025';
const USER_ID = '77777777-7777-4777-8777-777777775025';

const ORIGINAL_FETCH = globalThis.fetch;
const ORIGINAL_ENV = {
  NEXT_PUBLIC_SUPABASE_URL: process.env.NEXT_PUBLIC_SUPABASE_URL,
  NEXT_PUBLIC_SUPABASE_ANON_KEY: process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY,
  RATE_ITEM_MODEL: process.env.RATE_ITEM_MODEL,
};

process.env.NEXT_PUBLIC_SUPABASE_URL = SUPABASE_URL;
process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY = ANON_KEY;

afterEach(() => {
  resetRateClientForTests();
  globalThis.fetch = ORIGINAL_FETCH;
  if (ORIGINAL_ENV.RATE_ITEM_MODEL === undefined) {
    delete process.env.RATE_ITEM_MODEL;
  } else {
    process.env.RATE_ITEM_MODEL = ORIGINAL_ENV.RATE_ITEM_MODEL;
  }
});

function makeItemRow(overrides: Partial<RateItem> = {}): RateItem {
  return {
    id: ITEM_ID,
    item_key: 'apple:wave122-phone',
    slug: 'wave122-phone',
    name: 'Wave122 Phone',
    brand: 'Apple',
    model: 'Wave122 Phone',
    category_id: CAT_PHONES_ID,
    default_variant_id: MASTER_256_ID,
    min_price: 19_990_000,
    max_price: 22_990_000,
    price_variant_count: 2,
    merchant_count: 2,
    listing_count: 2,
    unknown_variant_listing_count: 0,
    updated_at: '2026-12-26T00:00:00Z',
    ...overrides,
  };
}

function makeVariantRow(
  id: string,
  slug: string,
  variantKey: string,
  storageGb: number,
  sortOrder: number
): RateItemVariant {
  return {
    id,
    item_id: ITEM_ID,
    slug,
    name: `Wave122 Phone ${variantKey.toUpperCase()}`,
    variant_key: variantKey,
    variant_name: variantKey.toUpperCase(),
    sort_order: sortOrder,
    storage_gb: storageGb,
    min_price: 19_990_000,
    max_price: 22_990_000,
    merchant_count: 2,
  };
}

function makeMasterRecord(
  id: string,
  slug: string,
  categoryId: string,
  categorySlug: string,
  name = slug
): MasterProduct {
  return {
    id,
    slug,
    name,
    brand: 'Apple',
    model: name,
    category_id: categoryId,
    entity_type: 'product',
    status: 'published',
    min_price: 19_990_000,
    max_price: 22_990_000,
    merchant_count: 2,
    images: [],
    metadata: { category_slug: categorySlug },
    specifications: {},
    updated_at: '2026-12-26T00:00:00Z',
  } as unknown as MasterProduct;
}

function makeOfferRecord(id: string, price: number): MerchantOffer {
  return {
    id,
    platform: 'shopee',
    title: 'Official Store Listing',
    price_current: price,
    price_original: price + 500_000,
    availability: 'in_stock',
    observed_at: new Date(Date.now() - 86_400_000).toISOString(),
    url: 'https://shopee.vn/wave122-offer',
    merchant: {
      id: '88888888-8888-4888-8888-888888885025',
      name: 'Official Flagship Store',
      platform: 'shopee',
      is_official: true,
      rating_star: 4.9,
      risk_score: 5,
      dosafe_risk_score: 5,
      dosafe_risk_known: true,
    },
  } as unknown as MerchantOffer;
}

function makeThrowingGetterObject(
  prop: string,
  base: Record<string, unknown> = { data: null, error: null, status: 200 }
): Record<string, unknown> {
  const obj: Record<string, unknown> = { ...base };
  Object.defineProperty(obj, prop, {
    enumerable: true,
    configurable: true,
    get() {
      throw new Error(`throwing getter on ${prop}`);
    },
  });
  return obj;
}

function makeRevokedProxy(): object {
  const { proxy, revoke } = Proxy.revocable({}, {});
  revoke();
  return proxy;
}

interface MockQueryState {
  table: string;
  selectCols: string;
  eqFilters: Map<string, unknown>;
  inFilters: Map<string, unknown[]>;
  rangeFrom: number;
  isMaybeSingle: boolean;
  isSingle: boolean;
}

function makeStubClient(
  resolveResult: (state: MockQueryState) => Promise<unknown>
): RateSchemaClient & ItemCompareClient {
  const from = (table: string) => {
    const state: MockQueryState = {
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
      contains() {
        return builder;
      },
      ilike() {
        return builder;
      },
      or() {
        return builder;
      },
      is() {
        return builder;
      },
      order() {
        return builder;
      },
      limit() {
        return builder;
      },
      range(fromIdx: number) {
        state.rangeFrom = fromIdx;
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
        onFulfilled?: (value: unknown) => unknown,
        onRejected?: (reason: unknown) => unknown
      ) {
        return resolveResult(state).then(onFulfilled, onRejected);
      },
    };
    return builder;
  };

  return {
    from,
    rpc: async () => ({ data: [], error: null, status: 200 }),
  } as unknown as RateSchemaClient & ItemCompareClient;
}

const PHONE_ITEM = makeItemRow();
const PHONE_128 = makeVariantRow(
  MASTER_128_ID,
  'wave122-phone-128gb',
  '128gb',
  128,
  1
);
const PHONE_256 = makeVariantRow(
  MASTER_256_ID,
  'wave122-phone-256gb',
  '256gb',
  256,
  2
);
const MASTER_128 = makeMasterRecord(
  MASTER_128_ID,
  'wave122-phone-128gb',
  CAT_PHONES_ID,
  'smartphones',
  'Wave122 Phone 128GB'
);
const MASTER_256 = makeMasterRecord(
  MASTER_256_ID,
  'wave122-phone-256gb',
  CAT_PHONES_ID,
  'smartphones',
  'Wave122 Phone 256GB'
);
const MASTER_BUDS = makeMasterRecord(
  MASTER_BUDS_ID,
  'wave122-buds',
  CAT_EARBUDS_ID,
  'earbuds',
  'Wave122 Buds'
);

function makeTrustViewRow(masterId: string, id: string, price: number) {
  return {
    id,
    cluster_id: masterId,
    master_product_id: masterId,
    platform: 'shopee',
    title: 'Official Store Listing',
    price_current: price,
    price_original: price + 500_000,
    availability: 'in_stock',
    last_crawled_at: new Date(Date.now() - 86_400_000).toISOString(),
    updated_at: '2026-12-26T00:00:00Z',
    url: 'https://shopee.vn/wave122-offer',
    merchant_id: '88888888-8888-4888-8888-888888885025',
    merchant_name: 'Official Flagship Store',
    merchant_platform: 'shopee',
    is_official: true,
    merchant_rating_star: 4.9,
    merchant_risk_score: 5,
    dosafe_risk_score: 5,
    dosafe_risk_known: true,
  };
}

function makeRouteMockClient(options: {
  itemsHandler: (state: MockQueryState) => Promise<unknown>;
  cachedCategoriesHandler?: () => Promise<unknown>;
  fallbackCategoryHandler?: () => Promise<unknown>;
  masterBySlug?: ReadonlyMap<string, MasterProduct>;
}): RateSchemaClient {
  const masters =
    options.masterBySlug ??
    new Map<string, MasterProduct>([
      [MASTER_128.slug, MASTER_128],
      [MASTER_256.slug, MASTER_256],
      [MASTER_BUDS.slug, MASTER_BUDS],
    ]);

  return makeStubClient(async (state) => {
    if (state.table === 'items') {
      return options.itemsHandler(state);
    }
    if (state.table === 'master_products') {
      const itemId = state.eqFilters.get('item_id');
      if (itemId === ITEM_ID) {
        return {
          data: state.rangeFrom === 0 ? [PHONE_128, PHONE_256] : [],
          error: null,
          status: 200,
        };
      }
      const slug = state.eqFilters.get('slug');
      if (typeof slug === 'string') {
        const hit = masters.get(slug) ?? null;
        if (state.selectCols.includes('variant_key')) {
          if (slug === PHONE_128.slug) {
            return {
              data: { ...PHONE_128, status: 'published' },
              error: null,
              status: 200,
            };
          }
          if (slug === PHONE_256.slug) {
            return {
              data: { ...PHONE_256, status: 'published' },
              error: null,
              status: 200,
            };
          }
          return { data: null, error: null, status: 200 };
        }
        return { data: hit, error: null, status: 200 };
      }
      return { data: null, error: null, status: 200 };
    }
    if (state.table === 'categories') {
      if (state.isMaybeSingle && state.eqFilters.has('id')) {
        if (options.fallbackCategoryHandler) {
          return options.fallbackCategoryHandler();
        }
        const id = state.eqFilters.get('id');
        if (id === CAT_PHONES_ID) {
          return { data: { slug: 'smartphones' }, error: null, status: 200 };
        }
        if (id === CAT_EARBUDS_ID) {
          return { data: { slug: 'earbuds' }, error: null, status: 200 };
        }
        return { data: null, error: null, status: 200 };
      }
      if (options.cachedCategoriesHandler) {
        return options.cachedCategoriesHandler();
      }
      return {
        data: [
          { id: CAT_PHONES_ID, slug: 'smartphones' },
          { id: CAT_EARBUDS_ID, slug: 'earbuds' },
        ],
        error: null,
        status: 200,
      };
    }
    if (state.table === 'v_products_with_merchant_trust') {
      if (state.rangeFrom > 0) {
        return { data: [], error: null, status: 200 };
      }
      const ids =
        state.inFilters.get('cluster_id') ??
        (state.eqFilters.has('cluster_id')
          ? [state.eqFilters.get('cluster_id')]
          : []);
      const rows: unknown[] = [];
      for (const id of ids) {
        if (id === MASTER_128_ID) {
          rows.push(makeTrustViewRow(MASTER_128_ID, 'off-128', 19_990_000));
        } else if (id === MASTER_256_ID) {
          rows.push(makeTrustViewRow(MASTER_256_ID, 'off-256', 22_990_000));
        } else if (id === MASTER_BUDS_ID) {
          rows.push(makeTrustViewRow(MASTER_BUDS_ID, 'off-buds', 4_500_000));
        }
      }
      return { data: rows, error: null, status: 200 };
    }
    if (state.table === 'products' || state.table === 'merchants') {
      return { data: [], error: null, status: 200 };
    }
    return { data: [], error: null, status: 200 };
  });
}

function stubAuthFetch(rpcResponse?: { status: number; json: unknown }): void {
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url =
      typeof input === 'string'
        ? input
        : input instanceof URL
          ? input.href
          : input.url;
    const { pathname } = new URL(url);
    if (pathname === '/auth/v1/user') {
      return new Response(
        JSON.stringify({
          id: USER_ID,
          email: 'owner@rate.test',
          is_anonymous: false,
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    }
    if (pathname === '/rest/v1/rpc/upsert_price_alert') {
      const payload = rpcResponse ?? {
        status: 200,
        json: { id: 'alert-wave122', target_price: 18_500_000 },
      };
      return new Response(JSON.stringify(payload.json), {
        status: payload.status,
        headers: { 'Content-Type': 'application/json' },
      });
    }
    return new Response(JSON.stringify({ message: 'unexpected fetch' }), {
      status: 500,
      headers: { 'Content-Type': 'application/json' },
    });
  }) as typeof fetch;
}

describe('Wave 122: item-compare status-bearing helpers & strict DB envelope validation (DOS/Rate#5025)', () => {
  it('returns healthy targets with itemModelActive=true, degraded=false and keeps wrappers backwards-compatible', async () => {
    const healthyClient = makeRouteMockClient({
      itemsHandler: async (state) => {
        if (state.eqFilters.get('slug') === PHONE_ITEM.slug) {
          return { data: PHONE_ITEM, error: null, status: '200' };
        }
        return { data: null, error: null, status: 200 };
      },
    });

    const watchRes = await resolveWatchlistSlugResult(PHONE_ITEM.slug, {
      client: healthyClient,
    });
    assert.equal(watchRes.itemModelActive, true);
    assert.equal(watchRes.degraded, false);
    assert.deepEqual(watchRes.target, {
      variantSlug: PHONE_256.slug,
      itemSlug: PHONE_ITEM.slug,
      itemCategoryId: CAT_PHONES_ID,
      sizeRequired: true,
    });
    assert.deepEqual(
      await resolveWatchlistSlug(PHONE_ITEM.slug, { client: healthyClient }),
      watchRes.target
    );

    const compareRes = await resolveCompareTargetsResult(
      [`${PHONE_ITEM.slug}@128gb`],
      { client: healthyClient }
    );
    assert.equal(compareRes.itemModelActive, true);
    assert.equal(compareRes.degraded, false);
    assert.deepEqual(compareRes.targets, [
      { variantSlug: PHONE_128.slug, itemId: ITEM_ID },
    ]);
    assert.deepEqual(
      await resolveCompareTargets([`${PHONE_ITEM.slug}@128gb`], {
        client: healthyClient,
      }),
      compareRes.targets
    );
  });

  it('classifies genuine pre-rollout missing schema as itemModelActive=false, degraded=false', async () => {
    for (const missingCase of [
      { code: 'PGRST205', status: 404 },
      { code: '42P01', status: 400 },
      { code: '42703', status: undefined },
      { code: 'PGRST204', status: '400' },
    ]) {
      const client = makeStubClient(async () => ({
        data: null,
        error: { code: missingCase.code, message: 'relation does not exist' },
        ...(missingCase.status !== undefined
          ? { status: missingCase.status }
          : {}),
      }));

      const watchRes = await resolveWatchlistSlugResult('wave122-phone', {
        client,
      });
      assert.deepEqual(
        watchRes,
        { target: null, itemModelActive: false, degraded: false },
        `watchlist missing-schema ${missingCase.code}/${String(missingCase.status)}`
      );

      const compareRes = await resolveCompareTargetsResult(
        ['wave122-phone@128gb'],
        { client }
      );
      assert.deepEqual(
        compareRes,
        { targets: null, itemModelActive: false, degraded: false },
        `compare missing-schema ${missingCase.code}/${String(missingCase.status)}`
      );
    }
  });

  it('rejects >=500 before missing-schema checks, error-less 4xx, string "503", invalid statuses, and unreadable envelopes as degraded=true', async () => {
    const outageCases: Array<{ label: string; response: unknown }> = [
      {
        label:
          '503 with PGRST205 error code (must reject 5xx before schema check)',
        response: {
          data: null,
          error: { code: 'PGRST205', message: 'schema cache unavailable' },
          status: 503,
        },
      },
      {
        label: 'string "503" with PGRST205 error code',
        response: {
          data: null,
          error: { code: 'PGRST205', message: 'schema cache unavailable' },
          status: '503',
        },
      },
      {
        label: 'error-embedded string "503" with PGRST205',
        response: {
          data: null,
          error: {
            code: 'PGRST205',
            status: '503',
            message: 'gateway outage',
          },
          status: 200,
        },
      },
      {
        label: 'error-less numeric 503',
        response: { data: null, error: null, status: 503 },
      },
      {
        label: 'error-less string "503"',
        response: { data: null, error: null, status: '503' },
      },
      {
        label: 'error-less 400',
        response: { data: null, error: null, status: 400 },
      },
      {
        label: 'error-less 401',
        response: { data: null, error: null, status: 401 },
      },
      {
        label: 'error-less 403',
        response: { data: null, error: null, status: 403 },
      },
      {
        label: 'error-less 429',
        response: { data: null, error: null, status: 429 },
      },
      {
        label: 'error-less string "429"',
        response: { data: null, error: null, status: '429' },
      },
      {
        label: 'status 0 with PGRST205 error',
        response: {
          data: null,
          error: { code: 'PGRST205', message: 'fetch failed' },
          status: 0,
        },
      },
      {
        label: 'invalid status 0 without error',
        response: { data: null, error: null, status: 0 },
      },
      {
        label: 'invalid status 99',
        response: { data: null, error: null, status: 99 },
      },
      {
        label: 'invalid status 600',
        response: { data: null, error: null, status: 600 },
      },
      {
        label: 'invalid status NaN',
        response: { data: null, error: null, status: Number.NaN },
      },
      {
        label: 'invalid status 200.5',
        response: { data: null, error: null, status: 200.5 },
      },
      {
        label: 'invalid status "bad"',
        response: { data: null, error: null, status: 'bad' },
      },
      {
        label: 'invalid status null',
        response: { data: null, error: null, status: null },
      },
      {
        label: 'empty envelope {}',
        response: {},
      },
      {
        label: 'throwing status getter',
        response: makeThrowingGetterObject('status'),
      },
      {
        label: 'throwing error getter',
        response: makeThrowingGetterObject('error'),
      },
      {
        label: 'throwing data getter',
        response: makeThrowingGetterObject('data'),
      },
      {
        label: 'revoked Proxy envelope',
        response: makeRevokedProxy(),
      },
      {
        label: 'error with throwing status getter and PGRST205 code',
        response: {
          data: null,
          error: makeThrowingGetterObject('status', {
            code: 'PGRST205',
            message: 'missing',
          }),
          status: 404,
        },
      },
    ];

    for (const tc of outageCases) {
      const client = makeStubClient(async () => tc.response);

      const watchRes = await resolveWatchlistSlugResult('wave122-phone', {
        client,
      });
      assert.deepEqual(
        watchRes,
        { target: null, itemModelActive: true, degraded: true },
        `resolveWatchlistSlugResult must degrade on: ${tc.label}`
      );

      const compareRes = await resolveCompareTargetsResult(
        ['wave122-phone@128gb'],
        { client }
      );
      assert.deepEqual(
        compareRes,
        { targets: null, itemModelActive: true, degraded: true },
        `resolveCompareTargetsResult must degrade on: ${tc.label}`
      );
    }
  });
});

describe('Wave 122: /api/v1/rate/watchlist GET & POST outage propagation (DOS/Rate#5025)', () => {
  it('GET downgrades to Cache-Control: no-store on Item-model outages and preserves public s-maxage on healthy & genuine missing-schema reads', async () => {
    // 1. Healthy Item read -> cacheable
    setRateClientForTests(
      makeRouteMockClient({
        itemsHandler: async (state) => {
          if (state.eqFilters.get('slug') === PHONE_ITEM.slug) {
            return { data: PHONE_ITEM, error: null, status: 200 };
          }
          return { data: null, error: null, status: 200 };
        },
      })
    );
    const healthyRes = await watchlistRoute.GET(
      new NextRequest(
        'https://rate.vn/api/v1/rate/watchlist?slugs=wave122-phone'
      )
    );
    assert.equal(healthyRes.status, 200);
    assert.equal(
      healthyRes.headers.get('cache-control'),
      'public, s-maxage=30, stale-while-revalidate=120'
    );

    // 2. Genuine pre-rollout missing Item schema -> cacheable fallback
    setRateClientForTests(
      makeRouteMockClient({
        itemsHandler: async () => ({
          data: null,
          error: { code: 'PGRST205', message: 'table rate.items not found' },
          status: 404,
        }),
      })
    );
    const missingSchemaRes = await watchlistRoute.GET(
      new NextRequest(
        'https://rate.vn/api/v1/rate/watchlist?slugs=wave122-phone-128gb'
      )
    );
    assert.equal(missingSchemaRes.status, 200);
    assert.equal(
      missingSchemaRes.headers.get('cache-control'),
      'public, s-maxage=30, stale-while-revalidate=120'
    );

    // 3. Transient Item-model outages -> Cache-Control: no-store
    const itemOutages: Array<{ label: string; fn: () => Promise<unknown> }> = [
      {
        label: 'HTTP 503 with PGRST205',
        fn: async () => ({
          data: null,
          error: { code: 'PGRST205', message: 'schema cache unavailable' },
          status: 503,
        }),
      },
      {
        label: 'error-less string "503"',
        fn: async () => ({ data: null, error: null, status: '503' }),
      },
      {
        label: 'error-less 429',
        fn: async () => ({ data: null, error: null, status: 429 }),
      },
      {
        label: 'network throw',
        fn: async () => {
          throw new Error('ECONNRESET items table');
        },
      },
    ];

    for (const tc of itemOutages) {
      setRateClientForTests(makeRouteMockClient({ itemsHandler: tc.fn }));
      const res = await watchlistRoute.GET(
        new NextRequest(
          'https://rate.vn/api/v1/rate/watchlist?slugs=wave122-phone-128gb'
        )
      );
      assert.equal(res.status, 200, `${tc.label} stays 200 degraded`);
      assert.equal(
        res.headers.get('cache-control'),
        'no-store',
        `GET watchlist must emit no-store on ${tc.label}`
      );
    }
  });

  it('GET rejects error-less 4xx, string "503", and invalid non-100..599 statuses in category fallback envelope', async () => {
    const badCategoryEnvelopes: Array<{ label: string; value: unknown }> = [
      {
        label: 'error-less 400',
        value: { data: null, error: null, status: 400 },
      },
      {
        label: 'error-less 401',
        value: { data: null, error: null, status: 401 },
      },
      {
        label: 'error-less 403',
        value: { data: null, error: null, status: 403 },
      },
      {
        label: 'error-less 429',
        value: { data: null, error: null, status: 429 },
      },
      {
        label: 'string "503"',
        value: { data: { slug: 'smartphones' }, error: null, status: '503' },
      },
      {
        label: 'invalid status 0',
        value: { data: { slug: 'smartphones' }, error: null, status: 0 },
      },
      {
        label: 'invalid status 99',
        value: { data: { slug: 'smartphones' }, error: null, status: 99 },
      },
      {
        label: 'invalid status 600',
        value: { data: { slug: 'smartphones' }, error: null, status: 600 },
      },
      {
        label: 'invalid status NaN',
        value: {
          data: { slug: 'smartphones' },
          error: null,
          status: Number.NaN,
        },
      },
      {
        label: 'invalid status 200.5',
        value: { data: { slug: 'smartphones' }, error: null, status: 200.5 },
      },
      {
        label: 'invalid status "bad"',
        value: { data: { slug: 'smartphones' }, error: null, status: 'bad' },
      },
    ];

    for (const tc of badCategoryEnvelopes) {
      setRateClientForTests(
        makeRouteMockClient({
          itemsHandler: async (state) => {
            if (state.eqFilters.get('slug') === PHONE_ITEM.slug) {
              return { data: PHONE_ITEM, error: null, status: 200 };
            }
            return { data: null, error: null, status: 200 };
          },
          cachedCategoriesHandler: async () => ({
            data: [],
            error: null,
            status: 200,
          }),
          fallbackCategoryHandler: async () => tc.value,
        })
      );
      const res = await watchlistRoute.GET(
        new NextRequest(
          'https://rate.vn/api/v1/rate/watchlist?slugs=wave122-phone'
        )
      );
      assert.equal(res.status, 200);
      assert.equal(
        res.headers.get('cache-control'),
        'no-store',
        `watchlist category fallback must reject ${tc.label} with no-store`
      );
    }
  });

  it('POST fails closed with 503 (private, no-store) on Item-model outage instead of 404 or bypassing SIZE_REQUIRED, while preserving missing-schema fallback', async () => {
    stubAuthFetch();

    const postWatchlist = (slug: string) =>
      watchlistRoute.POST(
        new NextRequest('https://rate.vn/api/v1/rate/watchlist', {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            authorization: `Bearer ${GOOD_TOKEN}`,
          },
          body: JSON.stringify({
            slug,
            targetPrice: 18_500_000,
            locale: 'vi',
          }),
        })
      );

    // 1. Healthy multi-variant Item -> 422 SIZE_REQUIRED
    setRateClientForTests(
      makeRouteMockClient({
        itemsHandler: async (state) => {
          if (state.eqFilters.get('slug') === PHONE_ITEM.slug) {
            return { data: PHONE_ITEM, error: null, status: 200 };
          }
          return { data: null, error: null, status: 200 };
        },
      })
    );
    const healthySizeReq = await postWatchlist(PHONE_ITEM.slug);
    assert.equal(healthySizeReq.status, 422);
    assert.equal(
      healthySizeReq.headers.get('cache-control'),
      'private, no-store'
    );
    const sizeReqJson = (await healthySizeReq.json()) as {
      ok: boolean;
      code: string;
    };
    assert.equal(sizeReqJson.code, 'SIZE_REQUIRED');

    // 2. Item-model outage on Item slug (would previously fall through to 404)
    //    AND on variant slug (would previously bypass retired/size checks)
    for (const slug of [PHONE_ITEM.slug, PHONE_128.slug]) {
      setRateClientForTests(
        makeRouteMockClient({
          itemsHandler: async () => ({
            data: null,
            error: null,
            status: '503',
          }),
        })
      );
      const outageRes = await postWatchlist(slug);
      assert.equal(
        outageRes.status,
        503,
        `POST watchlist must fail closed with 503 on outage for ${slug}`
      );
      assert.equal(outageRes.headers.get('cache-control'), 'private, no-store');
      const outageJson = (await outageRes.json()) as {
        ok: boolean;
        code: string;
      };
      assert.equal(outageJson.ok, false);
      assert.equal(outageJson.code, 'SERVICE_UNAVAILABLE');
    }

    // 3. Genuine pre-rollout missing schema -> falls back to direct master slug (200)
    setRateClientForTests(
      makeRouteMockClient({
        itemsHandler: async () => ({
          data: null,
          error: { code: 'PGRST205', message: 'table rate.items not found' },
          status: 404,
        }),
      })
    );
    const missingSchemaRes = await postWatchlist(PHONE_128.slug);
    assert.equal(missingSchemaRes.status, 200);
    assert.equal(
      missingSchemaRes.headers.get('cache-control'),
      'private, no-store'
    );
  });
});

describe('Wave 122: combo-cart Item-model outage propagation & downstream route no-store (DOS/Rate#5025)', () => {
  it('propagates degraded=true from resolveWatchlistSlugResult, resolveCompareTargetsResult, resolveComparePinFn throws, and hardened category envelope checks', async () => {
    const baseReaders = {
      getCachedMasterProductBySlug: async (slug: string) =>
        slug === MASTER_128.slug
          ? MASTER_128
          : slug === MASTER_BUDS.slug
            ? MASTER_BUDS
            : null,
      getMasterProductOffersBatch: async () =>
        new Map<string, MerchantOffer[]>([
          [MASTER_128_ID, [makeOfferRecord('off-128', 19_990_000)]],
          [MASTER_BUDS_ID, [makeOfferRecord('off-buds', 4_500_000)]],
        ]),
      getCachedMerchantProfileById: async () => null,
      getCachedCategorySlugById: async () =>
        new Map([
          [CAT_PHONES_ID, 'smartphones'],
          [CAT_EARBUDS_ID, 'earbuds'],
        ]),
    };

    // 1. Injected resolveCompareTokenTarget (resolveComparePinFn) throw -> degraded: true
    const pinThrowRes = await executeComboCartOptimization(
      { items: ['wave122-phone@rom-128gb', 'wave122-buds'] },
      {
        ...baseReaders,
        resolveWatchlistSlug: async () => null,
        resolveCompareTokenTarget: async () => {
          throw new RateDataUnavailableError('compare slugs', {
            message: 'HTTP 503',
          });
        },
      }
    );
    assert.equal(pinThrowRes.ok, true);
    if (pinThrowRes.ok) {
      assert.equal(pinThrowRes.degraded, true);
    }

    // 1b. Injected resolveCompareTokenTarget throw on @44mm millimeter pin -> degraded: true
    const mmPinThrowRes = await executeComboCartOptimization(
      { items: ['wave122-watch@44mm', 'wave122-buds'] },
      {
        ...baseReaders,
        resolveWatchlistSlug: async () => null,
        resolveCompareTokenTarget: async () => {
          throw new Error('ECONNRESET compare pin');
        },
      }
    );
    assert.equal(mmPinThrowRes.ok, true);
    if (mmPinThrowRes.ok) {
      assert.equal(mmPinThrowRes.degraded, true);
    }

    // 2. Injected resolveWatchlistSlug throwing RateDataUnavailableError -> degraded: true
    const watchThrowRes = await executeComboCartOptimization(
      { items: [MASTER_128.slug, MASTER_BUDS.slug] },
      {
        ...baseReaders,
        resolveWatchlistSlug: async () => {
          throw new RateDataUnavailableError('watchlist slug', {
            message: 'HTTP 503',
          });
        },
      }
    );
    assert.equal(watchThrowRes.ok, true);
    if (watchThrowRes.ok) {
      assert.equal(watchThrowRes.degraded, true);
    }

    // 3. Injected resolveWatchlistSlug throwing ItemModelUnavailableError -> degraded: false
    const watchMissingSchemaRes = await executeComboCartOptimization(
      { items: [MASTER_128.slug, MASTER_BUDS.slug] },
      {
        ...baseReaders,
        resolveWatchlistSlug: async () => {
          throw new ItemModelUnavailableError('watchlist slug', {
            code: 'PGRST205',
            message: 'table missing',
          });
        },
      }
    );
    assert.equal(watchMissingSchemaRes.ok, true);
    if (watchMissingSchemaRes.ok) {
      assert.equal(watchMissingSchemaRes.degraded, false);
    }

    // 4. Default path with resolveCompareTargetsResult degraded on pinned @rom-128gb token
    setRateClientForTests(
      makeRouteMockClient({
        itemsHandler: async () => ({
          data: null,
          error: null,
          status: 429,
        }),
      })
    );
    const defaultPinOutageRes = await executeComboCartOptimization(
      { items: ['wave122-phone@rom-128gb', MASTER_BUDS.slug] },
      baseReaders
    );
    assert.equal(defaultPinOutageRes.ok, true);
    if (defaultPinOutageRes.ok) {
      assert.equal(defaultPinOutageRes.degraded, true);
    }

    // 5. Hardened defaultGetCategorySlugByIdUncached envelope validation
    for (const badStatus of [
      400,
      401,
      403,
      429,
      '503',
      0,
      99,
      600,
      Number.NaN,
      200.5,
      'bad',
    ]) {
      setRateClientForTests(
        makeRouteMockClient({
          itemsHandler: async () => ({
            data: null,
            error: { code: 'PGRST205', message: 'table missing' },
            status: 404,
          }),
          cachedCategoriesHandler: async () => ({
            data: [],
            error: null,
            status: 200,
          }),
          fallbackCategoryHandler: async () => ({
            data: { slug: 'smartphones' },
            error: null,
            status: badStatus,
          }),
        })
      );
      const res = await executeComboCartOptimization({
        items: [MASTER_128.slug, MASTER_BUDS.slug],
      });
      assert.equal(res.ok, true);
      if (res.ok) {
        assert.equal(
          res.degraded,
          true,
          `defaultGetCategorySlugByIdUncached must degrade on status=${String(badStatus)}`
        );
      }
    }
  });

  it('causes /api/v1/rate/combo-cart, /api/v1/rate/og, and /api/v1/rate/markdown to emit Cache-Control: no-store on Item-model outage and keep cacheable headers on missing-schema fallback', async () => {
    // 1. Genuine missing-schema fallback -> public cacheable on /api/v1/rate/combo-cart and /api/v1/rate/markdown
    setRateClientForTests(
      makeRouteMockClient({
        itemsHandler: async () => ({
          data: null,
          error: { code: 'PGRST205', message: 'table rate.items missing' },
          status: 404,
        }),
      })
    );

    const comboMissingRes = await comboCartRoute.GET(
      new NextRequest(
        `https://rate.vn/api/v1/rate/combo-cart?items=${MASTER_128.slug},${MASTER_BUDS.slug}`,
        { headers: { 'x-forwarded-for': '198.51.100.122' } }
      )
    );
    assert.equal(comboMissingRes.status, 200);
    assert.equal(
      comboMissingRes.headers.get('cache-control'),
      'public, s-maxage=60, stale-while-revalidate=300'
    );

    const markdownMissingRes = await markdownRoute.GET(
      new NextRequest(
        `https://rate.vn/api/v1/rate/markdown?path=/combo-cart&items=${MASTER_128.slug},${MASTER_BUDS.slug}`,
        { headers: { 'x-forwarded-for': '198.51.100.123' } }
      )
    );
    assert.equal(markdownMissingRes.status, 200);
    assert.equal(
      markdownMissingRes.headers.get('cache-control'),
      'public, s-maxage=60, stale-while-revalidate=300'
    );

    // 2. Transient Item-model outage (HTTP 503) -> Cache-Control: no-store across all three routes
    setRateClientForTests(
      makeRouteMockClient({
        itemsHandler: async () => ({
          data: null,
          error: { code: 'PGRST205', message: 'schema cache unavailable' },
          status: 503,
        }),
      })
    );

    const comboOutageRes = await comboCartRoute.GET(
      new NextRequest(
        `https://rate.vn/api/v1/rate/combo-cart?items=${MASTER_128.slug},${MASTER_BUDS.slug}`,
        { headers: { 'x-forwarded-for': '198.51.100.124' } }
      )
    );
    assert.equal(comboOutageRes.status, 200);
    assert.equal(
      comboOutageRes.headers.get('cache-control'),
      'no-store',
      '/api/v1/rate/combo-cart must emit no-store on Item-model outage'
    );

    const ogOutageRes = await ogRoute.GET(
      new NextRequest(
        `https://rate.vn/api/v1/rate/og?type=combo&items=${MASTER_128.slug},${MASTER_BUDS.slug}`,
        { headers: { 'x-forwarded-for': '198.51.100.125' } }
      )
    );
    assert.equal(
      ogOutageRes.headers.get('cache-control'),
      'no-store',
      '/api/v1/rate/og combo must emit no-store on Item-model outage'
    );

    const markdownOutageRes = await markdownRoute.GET(
      new NextRequest(
        `https://rate.vn/api/v1/rate/markdown?path=/combo-cart&items=${MASTER_128.slug},${MASTER_BUDS.slug}`,
        { headers: { 'x-forwarded-for': '198.51.100.126' } }
      )
    );
    assert.equal(markdownOutageRes.status, 200);
    assert.equal(
      markdownOutageRes.headers.get('cache-control'),
      'no-store',
      '/api/v1/rate/markdown combo-cart must emit no-store on Item-model outage'
    );
  });
});
