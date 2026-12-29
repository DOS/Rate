import { AsyncLocalStorage } from 'node:async_hooks';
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
import { BoundedSlidingWindowRateLimiter } from '@/server/rate/api-handler';
import { executeComboCartOptimization } from '@/server/rate/combo-cart';
import type { WatchlistSlugResult } from '@/server/rate/item-compare';
import { handleMcpHttpPost, type McpDataReaders } from '@/server/rate/mcp';
import { buildRateOpenApiSpec } from '@/server/rate/openapi';

Object.assign(globalThis, { AsyncLocalStorage });

const ITEM_ID = '11111111-1111-4111-8111-111111115040';
const MASTER_128_ID = '22222222-2222-4222-8222-222222225040';
const MASTER_256_ID = '33333333-3333-4333-8333-333333335040';
const MASTER_BUDS_ID = '44444444-4444-4444-8444-444444445040';
const CAT_PHONES_ID = '55555555-5555-4555-8555-555555555040';
const CAT_EARBUDS_ID = '66666666-6666-4666-8666-666666665040';
const MERCHANT_ID = '88888888-8888-4888-8888-888888885040';

const ORIGINAL_ITEM_MODEL_ENV = process.env.RATE_ITEM_MODEL;

afterEach(() => {
  resetRateClientForTests();
  if (ORIGINAL_ITEM_MODEL_ENV === undefined) {
    delete process.env.RATE_ITEM_MODEL;
  } else {
    process.env.RATE_ITEM_MODEL = ORIGINAL_ITEM_MODEL_ENV;
  }
});

const PHONE_ITEM: RateItem = {
  id: ITEM_ID,
  item_key: 'apple:wave123-phone',
  slug: 'wave123-phone',
  name: 'Wave123 Phone',
  brand: 'Apple',
  model: 'Wave123 Phone',
  category_id: CAT_PHONES_ID,
  default_variant_id: MASTER_256_ID,
  min_price: 19_990_000,
  max_price: 22_990_000,
  price_variant_count: 2,
  merchant_count: 2,
  listing_count: 2,
  unknown_variant_listing_count: 0,
  updated_at: '2026-12-26T00:00:00Z',
};

const PHONE_128: RateItemVariant = {
  id: MASTER_128_ID,
  item_id: ITEM_ID,
  slug: 'wave123-phone-128gb',
  name: 'Wave123 Phone 128GB',
  variant_key: '128gb',
  variant_name: '128GB',
  sort_order: 1,
  storage_gb: 128,
  min_price: 19_990_000,
  max_price: 19_990_000,
  merchant_count: 2,
};

const PHONE_256: RateItemVariant = {
  id: MASTER_256_ID,
  item_id: ITEM_ID,
  slug: 'wave123-phone-256gb',
  name: 'Wave123 Phone 256GB',
  variant_key: '256gb',
  variant_name: '256GB',
  sort_order: 2,
  storage_gb: 256,
  min_price: 22_990_000,
  max_price: 22_990_000,
  merchant_count: 2,
};

function makeMasterRecord(
  id: string,
  slug: string,
  categoryId: string,
  categorySlug: string,
  name: string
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

const MASTER_128 = makeMasterRecord(
  MASTER_128_ID,
  'wave123-phone-128gb',
  CAT_PHONES_ID,
  'smartphones',
  'Wave123 Phone 128GB'
);
const MASTER_256 = makeMasterRecord(
  MASTER_256_ID,
  'wave123-phone-256gb',
  CAT_PHONES_ID,
  'smartphones',
  'Wave123 Phone 256GB'
);
const MASTER_BUDS = makeMasterRecord(
  MASTER_BUDS_ID,
  'wave123-buds',
  CAT_EARBUDS_ID,
  'earbuds',
  'Wave123 Buds'
);

function makeOfferRecord(id: string, price: number): MerchantOffer {
  return {
    id,
    platform: 'shopee',
    title: 'Official Flagship Offer',
    price_current: price,
    price_original: price + 500_000,
    availability: 'in_stock',
    observed_at: new Date(Date.now() - 86_400_000).toISOString(),
    url: 'https://shopee.vn/wave123-offer',
    merchant: {
      id: MERCHANT_ID,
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

function makeTrustViewRow(masterId: string, id: string, price: number) {
  return {
    id,
    cluster_id: masterId,
    master_product_id: masterId,
    platform: 'shopee',
    title: 'Official Flagship Offer',
    price_current: price,
    price_original: price + 500_000,
    availability: 'in_stock',
    last_crawled_at: new Date(Date.now() - 86_400_000).toISOString(),
    updated_at: '2026-12-26T00:00:00Z',
    url: 'https://shopee.vn/wave123-offer',
    merchant_id: MERCHANT_ID,
    merchant_name: 'Official Flagship Store',
    merchant_platform: 'shopee',
    is_official: true,
    merchant_rating_star: 4.9,
    merchant_risk_score: 5,
    dosafe_risk_score: 5,
    dosafe_risk_known: true,
  };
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
): RateSchemaClient {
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
  } as unknown as RateSchemaClient;
}

function makeDefaultRouteClient(options: {
  itemsHandler: (state: MockQueryState) => Promise<unknown>;
  cachedCategoriesHandler?: () => Promise<unknown>;
  fallbackCategoryHandler?: () => Promise<unknown>;
  variantsHandler?: (state: MockQueryState) => Promise<unknown>;
}): RateSchemaClient {
  const masters = new Map<string, MasterProduct>([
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
        if (options.variantsHandler) {
          return options.variantsHandler(state);
        }
        return {
          data: state.rangeFrom === 0 ? [PHONE_128, PHONE_256] : [],
          error: null,
          status: 200,
        };
      }
      const slug = state.eqFilters.get('slug');
      if (typeof slug === 'string') {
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
        return { data: masters.get(slug) ?? null, error: null, status: 200 };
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
    return { data: [], error: null, status: 200 };
  });
}

function makeFreshLimiter(): BoundedSlidingWindowRateLimiter {
  return new BoundedSlidingWindowRateLimiter({
    windowMs: 60_000,
    maxRequests: 100,
  });
}

async function callOptimizeComboCartMcp(
  items: string[],
  readers?: Partial<McpDataReaders>
): Promise<Record<string, unknown>> {
  const req = new NextRequest('https://rate.vn/api/mcp', {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      accept: 'application/json',
      'x-forwarded-for': '203.0.113.123',
    },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 'wave123-combo',
      method: 'tools/call',
      params: {
        name: 'optimize_combo_cart',
        arguments: { items },
      },
    }),
  });
  const res = await handleMcpHttpPost(req, {
    ...(readers ? { readers } : {}),
    rateLimiter: makeFreshLimiter(),
  });
  assert.equal(res.status, 200);
  const rpc = (await res.json()) as {
    result?: {
      isError?: boolean;
      content?: Array<{ type: string; text?: string }>;
    };
  };
  assert.ok(rpc.result, 'MCP response must include result');
  assert.notEqual(rpc.result.isError, true, 'MCP tool must not error');
  const text = rpc.result.content?.[0]?.text;
  assert.equal(typeof text, 'string');
  return JSON.parse(text!) as Record<string, unknown>;
}

function makeBaseUnitReaders() {
  return {
    getCachedMasterProductBySlug: async (slug: string) =>
      slug === MASTER_128.slug
        ? MASTER_128
        : slug === MASTER_256.slug
          ? MASTER_256
          : slug === MASTER_BUDS.slug
            ? MASTER_BUDS
            : null,
    getMasterProductOffersBatch: async () =>
      new Map<string, MerchantOffer[]>([
        [MASTER_128_ID, [makeOfferRecord('off-128', 19_990_000)]],
        [MASTER_256_ID, [makeOfferRecord('off-256', 22_990_000)]],
        [MASTER_BUDS_ID, [makeOfferRecord('off-buds', 4_500_000)]],
      ]),
    getCachedMerchantProfileById: async () => null,
    getCachedCategorySlugById: async () =>
      new Map([
        [CAT_PHONES_ID, 'smartphones'],
        [CAT_EARBUDS_ID, 'earbuds'],
      ]),
  };
}

describe('Wave 123: ComboCartDataReaders.resolveWatchlistSlugResult (DOS/Rate#5040)', () => {
  it('prefers resolveWatchlistSlugResult over resolveWatchlistSlug and propagates degraded and non-missing-schema throws', async () => {
    const baseReaders = makeBaseUnitReaders();
    let legacyCalled = false;

    const cleanRes = await executeComboCartOptimization(
      { items: [PHONE_ITEM.slug, MASTER_BUDS.slug] },
      {
        ...baseReaders,
        resolveWatchlistSlug: async () => {
          legacyCalled = true;
          return null;
        },
        resolveWatchlistSlugResult: async (slug) =>
          slug === PHONE_ITEM.slug
            ? {
                target: {
                  variantSlug: MASTER_256.slug,
                  itemSlug: PHONE_ITEM.slug,
                  itemCategoryId: CAT_PHONES_ID,
                  sizeRequired: true,
                },
                itemModelActive: true,
                degraded: false,
              }
            : { target: null, itemModelActive: true, degraded: false },
      }
    );
    assert.equal(legacyCalled, false, 'must prefer resolveWatchlistSlugResult');
    assert.equal(cleanRes.ok, true);
    if (cleanRes.ok) {
      assert.equal(cleanRes.degraded, false);
      assert.equal(cleanRes.data.items[0]?.resolvedSlug, MASTER_256.slug);
    }

    const degradedRes = await executeComboCartOptimization(
      { items: [MASTER_128.slug, MASTER_BUDS.slug] },
      {
        ...baseReaders,
        resolveWatchlistSlugResult: async () => ({
          target: null,
          itemModelActive: true,
          degraded: true,
        }),
      }
    );
    assert.equal(degradedRes.ok, true);
    if (degradedRes.ok) {
      assert.equal(degradedRes.degraded, true);
    }

    const throwOutageRes = await executeComboCartOptimization(
      { items: [MASTER_128.slug, MASTER_BUDS.slug] },
      {
        ...baseReaders,
        resolveWatchlistSlugResult: async () => {
          throw new RateDataUnavailableError('watchlist slug', {
            message: 'HTTP 503',
          });
        },
      }
    );
    assert.equal(throwOutageRes.ok, true);
    if (throwOutageRes.ok) {
      assert.equal(throwOutageRes.degraded, true);
    }

    const missingSchemaThrowRes = await executeComboCartOptimization(
      { items: [MASTER_128.slug, MASTER_BUDS.slug] },
      {
        ...baseReaders,
        resolveWatchlistSlugResult: async () => {
          throw new ItemModelUnavailableError('watchlist slug', {
            code: 'PGRST205',
            message: 'table missing',
          });
        },
      }
    );
    assert.equal(missingSchemaThrowRes.ok, true);
    if (missingSchemaThrowRes.ok) {
      assert.equal(missingSchemaThrowRes.degraded, false);
    }
  });

  it('fails closed on malformed resolveWatchlistSlugResult envelopes and avoids live compare-pin DB hits for custom mocks', async () => {
    const baseReaders = makeBaseUnitReaders();
    const { proxy: revokedProxy, revoke } = Proxy.revocable({}, {});
    revoke();
    const throwingDegraded: Record<string, unknown> = { target: null };
    Object.defineProperty(throwingDegraded, 'degraded', {
      enumerable: true,
      get() {
        throw new Error('getter explosion');
      },
    });

    for (const badEnvelope of [
      null,
      {},
      { target: null, degraded: 'yes' },
      throwingDegraded,
      revokedProxy,
    ]) {
      const res = await executeComboCartOptimization(
        { items: [MASTER_128.slug, MASTER_BUDS.slug] },
        {
          ...baseReaders,
          resolveWatchlistSlugResult: async () =>
            badEnvelope as unknown as WatchlistSlugResult,
        }
      );
      assert.equal(res.ok, true);
      if (res.ok) {
        assert.equal(res.degraded, true);
      }
    }

    let liveDbTouched = false;
    setRateClientForTests(
      makeStubClient(async () => {
        liveDbTouched = true;
        return { data: null, error: null, status: 503 };
      })
    );
    const customPinnedRes = await executeComboCartOptimization(
      { items: ['wave123-phone@rom-128gb', MASTER_BUDS.slug] },
      {
        ...baseReaders,
        resolveWatchlistSlugResult: async () => ({
          target: null,
          itemModelActive: true,
          degraded: false,
        }),
      }
    );
    assert.equal(liveDbTouched, false);
    assert.equal(customPinnedRes.ok, true);
    if (customPinnedRes.ok) {
      assert.equal(customPinnedRes.degraded, false);
    }
  });
});

describe('Wave 123: MCP optimize_combo_cart outage propagation with default and custom readers (DOS/Rate#5040)', () => {
  it('omits degraded on clean default reads and genuine missing Item schema', async () => {
    setRateClientForTests(
      makeDefaultRouteClient({
        itemsHandler: async (state) => {
          if (!state.isMaybeSingle && !state.isSingle) {
            return { data: [], error: null, status: 200 };
          }
          if (state.eqFilters.get('slug') === PHONE_ITEM.slug) {
            return { data: PHONE_ITEM, error: null, status: 200 };
          }
          return { data: null, error: null, status: 200 };
        },
      })
    );

    const healthyPayload = await callOptimizeComboCartMcp([
      PHONE_ITEM.slug,
      MASTER_BUDS.slug,
    ]);
    assert.equal(healthyPayload.ok, true);
    assert.equal(healthyPayload.tool, 'optimize_combo_cart');
    assert.equal('degraded' in healthyPayload, false);

    setRateClientForTests(
      makeDefaultRouteClient({
        itemsHandler: async () => ({
          data: null,
          error: { code: 'PGRST205', message: 'table rate.items not found' },
          status: 404,
        }),
      })
    );

    const missingSchemaPayload = await callOptimizeComboCartMcp([
      MASTER_128.slug,
      MASTER_BUDS.slug,
    ]);
    assert.equal(missingSchemaPayload.ok, true);
    assert.equal('degraded' in missingSchemaPayload, false);
  });

  it('surfaces degraded: true on default Item slug, compare-pin, and category-slug DB outages', async () => {
    // 1. Item slug resolution DB outage (HTTP 503)
    setRateClientForTests(
      makeDefaultRouteClient({
        itemsHandler: async () => ({
          data: null,
          error: { code: 'PGRST205', message: 'schema cache unavailable' },
          status: 503,
        }),
      })
    );
    const itemOutagePayload = await callOptimizeComboCartMcp([
      MASTER_128.slug,
      MASTER_BUDS.slug,
    ]);
    assert.equal(itemOutagePayload.ok, true);
    assert.equal(itemOutagePayload.degraded, true);

    // 2. Compare-pin resolution DB outage: base watchlist lookup returns clean
    //    null for wave123-phone, then compare-pin resolution (@rom-128gb)
    //    hits resolveCompareTargetsResult and receives a 503 outage.
    let phoneLookupCount = 0;
    setRateClientForTests(
      makeDefaultRouteClient({
        itemsHandler: async (state) => {
          if (!state.isMaybeSingle && !state.isSingle) {
            return { data: [], error: null, status: 200 };
          }
          const slug = state.eqFilters.get('slug');
          if (slug === PHONE_ITEM.slug) {
            phoneLookupCount += 1;
            if (phoneLookupCount === 1) {
              return { data: null, error: null, status: 200 };
            }
            return { data: null, error: null, status: 503 };
          }
          return { data: null, error: null, status: 200 };
        },
      })
    );
    const comparePinOutagePayload = await callOptimizeComboCartMcp([
      'wave123-phone@rom-128gb',
      MASTER_BUDS.slug,
    ]);
    assert.ok(
      phoneLookupCount >= 2,
      'compare-pin fallback must invoke default resolveCompareTargetsResult'
    );
    assert.equal(comparePinOutagePayload.ok, true);
    assert.equal(comparePinOutagePayload.degraded, true);

    // 3. Auxiliary item category-slug DB outage
    setRateClientForTests(
      makeDefaultRouteClient({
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
          data: null,
          error: null,
          status: 503,
        }),
      })
    );
    const categoryOutagePayload = await callOptimizeComboCartMcp([
      MASTER_128.slug,
      MASTER_BUDS.slug,
    ]);
    assert.equal(categoryOutagePayload.ok, true);
    assert.equal(categoryOutagePayload.degraded, true);
  });

  it('preserves full backward compatibility for custom MCP reader overrides and supports custom resolveWatchlistSlugResult', async () => {
    const baseReaders = makeBaseUnitReaders();
    let liveDbTouched = false;
    setRateClientForTests(
      makeStubClient(async () => {
        liveDbTouched = true;
        return { data: null, error: null, status: 503 };
      })
    );

    // 1. Custom resolveWatchlistSlug + resolveCompareTokenTarget mocks work cleanly
    const customLegacyPayload = await callOptimizeComboCartMcp(
      ['wave123-phone@rom-128gb', MASTER_BUDS.slug],
      {
        ...baseReaders,
        resolveWatchlistSlug: async () => null,
        resolveCompareTokenTarget: async (token) =>
          token === 'wave123-phone@rom-128gb'
            ? { variantSlug: MASTER_128.slug, itemId: ITEM_ID }
            : { variantSlug: null, itemId: null },
      }
    );
    assert.equal(liveDbTouched, false);
    assert.equal(customLegacyPayload.ok, true);
    assert.equal('degraded' in customLegacyPayload, false);

    // 2. Partial custom readers (no watchlist/compare override) do not touch live DB
    const partialCustomPayload = await callOptimizeComboCartMcp(
      [MASTER_128.slug, MASTER_BUDS.slug],
      baseReaders
    );
    assert.equal(liveDbTouched, false);
    assert.equal(partialCustomPayload.ok, true);
    assert.equal('degraded' in partialCustomPayload, false);

    // 3. Custom resolveWatchlistSlugResult propagates degraded: true
    const customDegradedPayload = await callOptimizeComboCartMcp(
      [MASTER_128.slug, MASTER_BUDS.slug],
      {
        ...baseReaders,
        resolveWatchlistSlugResult: async () => ({
          target: null,
          itemModelActive: true,
          degraded: true,
        }),
      }
    );
    assert.equal(liveDbTouched, false);
    assert.equal(customDegradedPayload.ok, true);
    assert.equal(customDegradedPayload.degraded, true);

    // 4. Custom resolveWatchlistSlugResult throwing ItemModelUnavailableError omits degraded
    const customMissingSchemaPayload = await callOptimizeComboCartMcp(
      [MASTER_128.slug, MASTER_BUDS.slug],
      {
        ...baseReaders,
        resolveWatchlistSlugResult: async () => {
          throw new ItemModelUnavailableError('watchlist slug', {
            code: 'PGRST205',
            message: 'table missing',
          });
        },
      }
    );
    assert.equal(liveDbTouched, false);
    assert.equal(customMissingSchemaPayload.ok, true);
    assert.equal('degraded' in customMissingSchemaPayload, false);

    // 5. Custom resolveCompareTokenTarget throw surfaces degraded: true
    const customPinThrowPayload = await callOptimizeComboCartMcp(
      ['wave123-phone@rom-128gb', MASTER_BUDS.slug],
      {
        ...baseReaders,
        resolveWatchlistSlug: async () => null,
        resolveCompareTokenTarget: async () => {
          throw new RateDataUnavailableError('compare pin', {
            message: 'HTTP 503',
          });
        },
      }
    );
    assert.equal(liveDbTouched, false);
    assert.equal(customPinThrowPayload.ok, true);
    assert.equal(customPinThrowPayload.degraded, true);
  });
});

describe('Wave 123: OpenAPI watchlist/combo-cart/markdown outage documentation sync (DOS/Rate#5040)', () => {
  it('documents 503 SERVICE_UNAVAILABLE on POST /api/v1/rate/watchlist and Item + category-slug degradedReason notes across GET watchlist, combo-cart, and markdown', () => {
    const spec = buildRateOpenApiSpec('https://rate.vn');

    const watchlistPost503 =
      spec.paths['/api/v1/rate/watchlist']?.post?.responses['503'];
    assert.ok(
      watchlistPost503,
      'POST /api/v1/rate/watchlist must document HTTP 503'
    );
    assert.match(
      watchlistPost503.description,
      /SERVICE_UNAVAILABLE/,
      'POST /api/v1/rate/watchlist 503 must mention SERVICE_UNAVAILABLE'
    );
    const post503Schema = watchlistPost503.content?.['application/json']
      ?.schema as { $ref?: string } | undefined;
    assert.equal(
      post503Schema?.$ref,
      '#/components/schemas/ApiError',
      'POST /api/v1/rate/watchlist 503 must reference ApiError schema'
    );

    const watchlistGetCc =
      spec.paths['/api/v1/rate/watchlist']?.get?.responses['200']?.headers?.[
        'Cache-Control'
      ]?.description ?? '';
    assert.match(watchlistGetCc, /Item slug resolution/i);
    assert.match(watchlistGetCc, /category-slug/i);

    const comboCartGetCc =
      spec.paths['/api/v1/rate/combo-cart']?.get?.responses['200']?.headers?.[
        'Cache-Control'
      ]?.description ?? '';
    assert.match(comboCartGetCc, /Item slug or compare-pin resolution/i);
    assert.match(comboCartGetCc, /category-slug/i);

    const markdownGetCc =
      spec.paths['/api/v1/rate/markdown']?.get?.responses['200']?.headers?.[
        'Cache-Control'
      ]?.description ?? '';
    assert.match(markdownGetCc, /Item slug\/compare-pin resolution/i);
    assert.match(markdownGetCc, /category-slug/i);
  });
});
