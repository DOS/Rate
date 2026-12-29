/**
 * Regression suite for DOS/Rate#4895:
 * Prevents transient auxiliary DB read failures (`review_flags`/`reviews`
 * filtered counts, `items` slug lookups, or `categories` lookup) from being
 * publicly cached with `s-maxage` across:
 * - `GET /api/v1/rate/leaderboard`
 * - `GET /api/leaderboard-rows`
 * - `GET /api/v1/rate/versus`
 * - `GET /api/v1/rate/deals`
 *
 * Also verifies backwards-compatible server helpers
 * (`getLeaderboardFilteredCountsWithStatus` / `getLeaderboardFilteredCounts`,
 * `getCrossPlatformDealRadarWithStatus` / `getCrossPlatformDealRadar`),
 * preserved 200 OK fail-open payload contracts, preserved `s-maxage` on
 * healthy reads, and prototype-pollution immunity.
 */
import assert from 'node:assert/strict';
import { after, afterEach, before, describe, it } from 'node:test';
import { NextRequest } from 'next/server';
import type { MasterProduct } from '@repo/shared-data';
import { ItemModelUnavailableError } from '@/lib/rate-api';
import {
  getCachedItemLinksForMasters,
  getCachedItemLinksForMastersWithStatus,
  getItemCatalogPage,
  getItemCatalogPageWithStatus,
} from '@/server/rate/item-directory';
import {
  getLeaderboardCategoryProducts,
  getLeaderboardCategoryProductsWithStatus,
  getLeaderboardFilteredCounts,
  getLeaderboardFilteredCountsWithStatus,
} from '@/server/rate/leaderboard-rows';
import {
  getCrossPlatformDealRadar,
  getCrossPlatformDealRadarWithStatus,
  type DealRadarSupabaseClient,
} from '@/server/rate/deals';

process.env.NEXT_PUBLIC_SUPABASE_URL = 'https://stub.supabase.test';
process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY = 'anon-test-key';

const HEALTHY_LEADERBOARD_CACHE_CONTROL =
  'public, s-maxage=300, stale-while-revalidate=600';
const HEALTHY_DEALS_CACHE_CONTROL =
  'public, s-maxage=120, stale-while-revalidate=300';

const PHONES_CATEGORY_ID = '77777777-8888-4777-8666-555555554895';
const ITEM_A_ID = '88888888-1111-4111-8111-111111114895';
const PHONE_A_ID = '11111111-1111-4111-8111-111111114895';
const PHONE_B_ID = '22222222-2222-4222-8222-222222224895';
const PRODUCT_A_ID = '33333333-3333-4333-8333-333333334895';
const MERCHANT_1_ID = '44444444-4444-4444-8444-444444444895';
const MERCHANT_2_ID = '55555555-5555-4555-8555-555555554895';
const REVIEW_FLAGGED_ID = '66666666-6666-4666-8666-666666664895';

type Row = Record<string, unknown>;

interface FaultFlags {
  failReviewFlags: boolean;
  failReviews: boolean;
  failCategories: boolean;
  failItemsTransient: boolean;
  missingItemsSchema: boolean;
}

const faults: FaultFlags = {
  failReviewFlags: false,
  failReviews: false,
  failCategories: false,
  failItemsTransient: false,
  missingItemsSchema: false,
};

function resetFaults(): void {
  faults.failReviewFlags = false;
  faults.failReviews = false;
  faults.failCategories = false;
  faults.failItemsTransient = false;
  faults.missingItemsSchema = false;
}

function makePhone(
  id: string,
  slug: string,
  name: string,
  overrides: Partial<Row> = {}
): Row {
  return {
    id,
    slug,
    name,
    brand: 'RateTest',
    model: name,
    category_id: PHONES_CATEGORY_ID,
    category: 'smartphones',
    category_slug: 'smartphones',
    metadata: { category_slug: 'smartphones' },
    entity_type: 'product',
    status: 'published',
    thumbnail: 'https://cdn.rate.test/phone.jpg',
    images: ['https://cdn.rate.test/phone.jpg'],
    rating_score: 4.6,
    user_rating_weighted: 4.6,
    average_rating: 4.6,
    rating_avg: 4.6,
    rating_count: 42,
    review_count: 42,
    total_reviews: 42,
    authentic_review_count: 42,
    expert_rating: 8.6,
    expert_score_10: 8.6,
    min_price: 15_990_000,
    max_price: 18_990_000,
    merchant_count: 2,
    key_specs: {
      chip: 'Snapdragon 8 Elite',
      ram: '12GB',
      storage: '256GB',
    },
    specifications: {
      category_slug: 'smartphones',
    },
    criteria_scores: {
      screen: 4.7,
      performance: 4.8,
      camera: 4.5,
      battery: 4.6,
      value: 4.4,
    },
    expert_criteria_scores: {
      screen: 8.5,
      performance: 9.0,
      camera: 8.4,
      battery: 8.6,
      value: 8.2,
    },
    ...overrides,
  };
}

const MASTER_ROWS: Row[] = [
  makePhone(PHONE_A_ID, 'cache-guard-phone-a', 'Cache Guard Phone A', {
    item_id: ITEM_A_ID,
    rating_score: 4.7,
    user_rating_weighted: 4.7,
    average_rating: 4.7,
    rating_avg: 4.7,
    min_price: 15_990_000,
  }),
  makePhone(PHONE_B_ID, 'cache-guard-phone-b', 'Cache Guard Phone B', {
    rating_score: 4.5,
    user_rating_weighted: 4.5,
    average_rating: 4.5,
    rating_avg: 4.5,
    min_price: 17_490_000,
  }),
];

const PRODUCT_ROWS: Row[] = [
  {
    id: PRODUCT_A_ID,
    cluster_id: PHONE_A_ID,
    master_product_id: PHONE_A_ID,
    merchant_id: MERCHANT_1_ID,
    merchant_name: 'Shopee Mall Official',
    merchant_is_official: true,
    platform: 'shopee',
    title: 'Cache Guard Phone A',
    url: 'https://shopee.vn/product/111/222',
    price_current: 15_990_000,
    price_original: 18_990_000,
    currency: 'VND',
    stock: 10,
    in_stock: true,
    rating_star: 4.8,
    rating_count: 45,
    review_count: 45,
    dosafe_risk_score: 5,
    review_risk_score: 5,
  },
];

const TRUST_VIEW_ROWS: Row[] = [
  {
    id: 'deal-offer-a-1',
    cluster_id: PHONE_A_ID,
    merchant_id: MERCHANT_1_ID,
    platform: 'shopee',
    title: 'Cache Guard Phone A',
    price_current: 15_990_000,
    price_original: 18_990_000,
    currency: 'VND',
    stock: 10,
    rating_star: 4.8,
    rating_count: 50,
    url: 'https://shopee.vn/product/111/222',
    merchant_name: 'Shopee Mall Official',
    merchant_is_official: true,
    threat_risk_score: 5,
    threat_source: 'dosafe',
    dosafe_risk_score: 5,
    review_risk_score: 5,
    get observed_at() {
      return new Date(Date.now() - 86_400_000).toISOString();
    },
  },
  {
    id: 'deal-offer-a-2',
    cluster_id: PHONE_A_ID,
    merchant_id: MERCHANT_2_ID,
    platform: 'lazada',
    title: 'Cache Guard Phone A',
    price_current: 18_990_000,
    price_original: null,
    currency: 'VND',
    stock: 8,
    rating_star: 4.7,
    rating_count: 40,
    url: 'https://lazada.vn/products/p-222.html',
    merchant_name: 'Lazada Mall Official',
    merchant_is_official: true,
    threat_risk_score: 5,
    threat_source: 'dosafe',
    dosafe_risk_score: 5,
    review_risk_score: 5,
    get observed_at() {
      return new Date(Date.now() - 86_400_000).toISOString();
    },
  },
];

const MERCHANT_ROWS: Row[] = [
  {
    id: MERCHANT_1_ID,
    name: 'Shopee Mall Official',
    slug: 'shopee-mall-official',
    platform: 'shopee',
    is_official: true,
    shop_url: 'https://shopee.vn/shopee-mall-official',
    rating_star: 4.9,
    review_count: 150,
    follower_count: 10_000,
    dosafe_risk_score: 5,
    review_risk_score: 5,
    metadata: {},
  },
  {
    id: MERCHANT_2_ID,
    name: 'Lazada Mall Official',
    slug: 'lazada-mall-official',
    platform: 'lazada',
    is_official: true,
    shop_url: 'https://lazada.vn/lazada-mall-official',
    rating_star: 4.8,
    review_count: 100,
    follower_count: 8_000,
    dosafe_risk_score: 5,
    review_risk_score: 5,
    metadata: {},
  },
];

function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

function postgrestWantedValues(filter: string | null): string[] | null {
  if (!filter) return null;
  if (filter.startsWith('eq.')) return [filter.slice(3)];
  if (filter.startsWith('in.(') && filter.endsWith(')')) {
    return filter
      .slice(4, -1)
      .split(',')
      .map((s) => s.replace(/^"|"$/g, ''));
  }
  return null;
}

function isFirstPageRequest(url: URL, init?: RequestInit): boolean {
  const reqHeaders = new Headers(init?.headers);
  const range = reqHeaders.get('range') ?? '';
  const offset = Number(url.searchParams.get('offset') ?? '0');
  if (offset > 0) return false;
  if (range && !range.startsWith('0-')) return false;
  return true;
}

const originalFetch = globalThis.fetch;

async function stubFetch(
  input: RequestInfo | URL,
  init?: RequestInit
): Promise<Response> {
  const urlStr =
    typeof input === 'string'
      ? input
      : input instanceof URL
        ? input.href
        : input.url;
  const url = new URL(urlStr);
  if (url.origin !== 'https://stub.supabase.test') {
    return originalFetch(input, init);
  }

  if (url.pathname.endsWith('/rest/v1/rpc/search_master_products')) {
    let parsedBody: { p_offset?: number } = {};
    if (typeof init?.body === 'string') {
      try {
        parsedBody = JSON.parse(init.body) as { p_offset?: number };
      } catch {
        parsedBody = {};
      }
    }
    return jsonResponse(
      200,
      Number(parsedBody.p_offset ?? 0) > 0 ? [] : MASTER_ROWS
    );
  }

  if (url.pathname.endsWith('/rest/v1/rpc/get_merchant_bait_report_summary')) {
    return jsonResponse(200, []);
  }

  if (url.pathname.endsWith('/rest/v1/categories')) {
    if (faults.failCategories) {
      return jsonResponse(500, {
        code: '57014',
        message: 'categories query timed out',
      });
    }
    return jsonResponse(200, [
      { id: PHONES_CATEGORY_ID, slug: 'smartphones', name: 'Smartphones' },
    ]);
  }

  if (url.pathname.endsWith('/rest/v1/review_flags')) {
    if (faults.failReviewFlags) {
      return jsonResponse(500, {
        code: '57014',
        message: 'review_flags query timed out',
      });
    }
    if (!isFirstPageRequest(url, init)) return jsonResponse(200, []);
    return jsonResponse(200, [{ review_id: REVIEW_FLAGGED_ID }]);
  }

  if (url.pathname.endsWith('/rest/v1/reviews')) {
    if (faults.failReviews) {
      return jsonResponse(500, {
        code: '57014',
        message: 'reviews query timed out',
      });
    }
    if (!isFirstPageRequest(url, init)) return jsonResponse(200, []);
    return jsonResponse(200, [
      { id: REVIEW_FLAGGED_ID, product_id: PRODUCT_A_ID },
    ]);
  }

  if (url.pathname.endsWith('/rest/v1/items')) {
    if (faults.missingItemsSchema) {
      return jsonResponse(404, {
        code: '42P01',
        message: 'relation "rate.items" does not exist',
      });
    }
    if (faults.failItemsTransient) {
      return jsonResponse(500, {
        code: '57014',
        message: 'items lookup timed out',
      });
    }
    return jsonResponse(200, []);
  }

  if (url.pathname.endsWith('/rest/v1/master_products')) {
    if (!isFirstPageRequest(url, init)) return jsonResponse(200, []);
    const slugFilter = postgrestWantedValues(url.searchParams.get('slug'));
    if (slugFilter) {
      return jsonResponse(
        200,
        MASTER_ROWS.filter((row) => slugFilter.includes(String(row.slug ?? '')))
      );
    }
    const idFilter = postgrestWantedValues(url.searchParams.get('id'));
    if (idFilter) {
      return jsonResponse(
        200,
        MASTER_ROWS.filter((row) => idFilter.includes(String(row.id ?? '')))
      );
    }
    return jsonResponse(200, MASTER_ROWS);
  }

  if (url.pathname.endsWith('/rest/v1/v_products_with_merchant_trust')) {
    if (!isFirstPageRequest(url, init)) return jsonResponse(200, []);
    const clusterFilter = postgrestWantedValues(
      url.searchParams.get('cluster_id')
    );
    if (clusterFilter) {
      return jsonResponse(
        200,
        TRUST_VIEW_ROWS.filter((row) =>
          clusterFilter.includes(String(row.cluster_id ?? ''))
        )
      );
    }
    return jsonResponse(200, TRUST_VIEW_ROWS);
  }

  if (url.pathname.endsWith('/rest/v1/products')) {
    if (!isFirstPageRequest(url, init)) return jsonResponse(200, []);
    const idFilter = postgrestWantedValues(url.searchParams.get('id'));
    if (idFilter) {
      return jsonResponse(
        200,
        PRODUCT_ROWS.filter((row) => idFilter.includes(String(row.id ?? '')))
      );
    }
    const clusterFilter = postgrestWantedValues(
      url.searchParams.get('cluster_id')
    );
    if (clusterFilter) {
      return jsonResponse(
        200,
        PRODUCT_ROWS.filter((row) =>
          clusterFilter.includes(String(row.cluster_id ?? ''))
        )
      );
    }
    return jsonResponse(200, PRODUCT_ROWS);
  }

  if (url.pathname.endsWith('/rest/v1/merchants')) {
    const idFilter = postgrestWantedValues(url.searchParams.get('id'));
    if (idFilter) {
      return jsonResponse(
        200,
        MERCHANT_ROWS.filter((row) => idFilter.includes(String(row.id ?? '')))
      );
    }
    return jsonResponse(200, MERCHANT_ROWS);
  }

  return jsonResponse(200, []);
}

async function withPollutedObjectPrototype(
  props: Record<string, unknown>,
  fn: () => Promise<void>
): Promise<void> {
  const proto = Object.prototype as Record<string, unknown>;
  const saved = new Map<string, PropertyDescriptor | undefined>();
  for (const key of Object.keys(props)) {
    saved.set(key, Object.getOwnPropertyDescriptor(proto, key));
    Object.defineProperty(proto, key, {
      value: props[key],
      configurable: true,
      writable: true,
      enumerable: true,
    });
  }
  try {
    await fn();
  } finally {
    for (const [key, desc] of saved.entries()) {
      if (desc) {
        Object.defineProperty(proto, key, desc);
      } else {
        delete proto[key];
      }
    }
  }
}

describe('CDN cache-poisoning guards for leaderboard, leaderboard-rows, versus, and deals (#4895)', () => {
  before(() => {
    globalThis.fetch = stubFetch as typeof fetch;
  });

  afterEach(() => {
    resetFaults();
  });

  after(() => {
    globalThis.fetch = originalFetch;
  });

  describe('server/rate/leaderboard-rows helpers', () => {
    it('returns degraded: false on healthy reads and keeps getLeaderboardFilteredCounts backwards-compatible', async () => {
      const deps = {
        getCachedFilteredReviewCountsByMaster: async () => ({
          [PHONE_A_ID]: 3,
        }),
      };
      const withStatus = await getLeaderboardFilteredCountsWithStatus(deps);
      assert.equal(withStatus.degraded, false);
      assert.deepEqual(withStatus.counts, { [PHONE_A_ID]: 3 });

      const compat = await getLeaderboardFilteredCounts(deps);
      assert.deepEqual(compat, { [PHONE_A_ID]: 3 });
    });

    it('returns degraded: true with empty counts when filtered review counts reject', async () => {
      const deps = {
        getCachedFilteredReviewCountsByMaster: async () => {
          throw new Error('review_flags unavailable');
        },
      };
      const withStatus = await getLeaderboardFilteredCountsWithStatus(deps);
      assert.equal(withStatus.degraded, true);
      assert.deepEqual(withStatus.counts, {});

      const compat = await getLeaderboardFilteredCounts(deps);
      assert.deepEqual(compat, {});
    });

    it('surfaces degraded: true on transient item-catalog outages and fails open on missing schema (DOS/Rate#4908)', async () => {
      const sampleRow = MASTER_ROWS[0] as unknown as MasterProduct;

      const degradedResult = await getLeaderboardCategoryProductsWithStatus(
        'smartphones',
        {
          getItemCatalogPageWithStatus: async () => ({
            rows: [sampleRow],
            itemModelActive: true,
            degraded: true,
          }),
          getCachedMasterProducts: async () => [sampleRow],
        }
      );
      assert.equal(degradedResult.degraded, true);
      assert.equal(degradedResult.rows.length, 1);

      const missingSchemaResult =
        await getLeaderboardCategoryProductsWithStatus('smartphones', {
          getItemCatalogPageWithStatus: async () => ({
            rows: [sampleRow],
            itemModelActive: false,
            degraded: false,
          }),
          getCachedMasterProducts: async () => [sampleRow],
        });
      assert.equal(missingSchemaResult.degraded, false);
      assert.equal(missingSchemaResult.rows.length, 1);

      const compatRows = await getLeaderboardCategoryProducts('smartphones', {
        getItemCatalogPageWithStatus: async () => ({
          rows: [sampleRow],
          itemModelActive: true,
          degraded: true,
        }),
        getCachedMasterProducts: async () => [sampleRow],
      });
      assert.equal(compatRows.length, 1);
    });
  });

  describe('server/rate/item-directory status helpers (DOS/Rate#4908)', () => {
    it('distinguishes transient DB outages from pre-rollout missing schema in getCachedItemLinksForMastersWithStatus and getItemCatalogPageWithStatus', async () => {
      const sampleRows = MASTER_ROWS as unknown as MasterProduct[];

      // 1. Healthy reads -> degraded: false, itemModelActive: true
      const healthyLinks = await getCachedItemLinksForMastersWithStatus(
        [PHONE_A_ID],
        { getItemLinksForMasters: async () => new Map() }
      );
      assert.equal(healthyLinks.degraded, false);
      assert.equal(healthyLinks.itemModelActive, true);
      assert.equal(healthyLinks.links.size, 0);

      // 2. Transient DB outage -> degraded: true, itemModelActive: true
      const transientErr = Object.assign(new Error('statement timeout'), {
        code: '57014',
      });
      const degradedLinks = await getCachedItemLinksForMastersWithStatus(
        [PHONE_A_ID],
        {
          getItemLinksForMasters: async () => {
            throw transientErr;
          },
        }
      );
      assert.equal(degradedLinks.degraded, true);
      assert.equal(degradedLinks.itemModelActive, true);
      assert.equal(degradedLinks.links.size, 0);

      // Backwards-compatible helper still returns empty Map
      const compatDegradedLinks = await getCachedItemLinksForMasters(
        [PHONE_A_ID],
        {
          getItemLinksForMasters: async () => {
            throw transientErr;
          },
        }
      );
      assert.equal(compatDegradedLinks.size, 0);

      // 3. Pre-rollout missing schema (ItemModelUnavailableError, 42P01, PGRST205) -> degraded: false, itemModelActive: false
      for (const schemaErr of [
        new ItemModelUnavailableError('item links', {
          code: '42P01',
          message: 'relation "rate.items" does not exist',
        }),
        { code: '42P01', message: 'relation "rate.items" does not exist' },
        { code: 'PGRST205', message: 'Could not find the table' },
      ]) {
        const missingLinks = await getCachedItemLinksForMastersWithStatus(
          [PHONE_A_ID],
          {
            getItemLinksForMasters: async () => {
              throw schemaErr;
            },
          }
        );
        assert.equal(missingLinks.degraded, false);
        assert.equal(missingLinks.itemModelActive, false);
        assert.equal(missingLinks.links.size, 0);

        const missingPage = await getItemCatalogPageWithStatus(
          async () => sampleRows,
          0,
          10,
          'rating_desc',
          {
            getItemLinksForMasters: async () => {
              throw schemaErr;
            },
          }
        );
        assert.equal(missingPage.degraded, false);
        assert.equal(missingPage.itemModelActive, false);
        assert.equal(missingPage.rows?.length, 2);
      }

      // 4. getItemCatalogPageWithStatus transient link outage -> degraded: true, slices variant rows cleanly
      const degradedPage = await getItemCatalogPageWithStatus(
        async () => sampleRows,
        0,
        10,
        'rating_desc',
        {
          getItemLinksForMasters: async () => {
            throw transientErr;
          },
        }
      );
      assert.equal(degradedPage.degraded, true);
      assert.equal(degradedPage.itemModelActive, true);
      assert.equal(degradedPage.rows?.length, 2);

      // Backwards-compatible getItemCatalogPage still returns sliced rows
      const compatPage = await getItemCatalogPage(
        async () => sampleRows,
        0,
        10,
        'rating_desc',
        {
          getItemLinksForMasters: async () => {
            throw transientErr;
          },
        }
      );
      assert.equal(compatPage?.length, 2);
    });
  });

  describe('server/rate/deals helpers', () => {
    it('surfaces categoryMapDegraded: false on healthy reads and keeps getCrossPlatformDealRadar backwards-compatible', async () => {
      const deps = {
        getCategorySlugById: async () =>
          new Map<string, string>([[PHONES_CATEGORY_ID, 'smartphones']]),
        getMasterProducts: async () =>
          MASTER_ROWS as unknown as MasterProduct[],
        getMasterProductOffersBatch: async () => new Map(),
        getItemLinksForMasters: async () => new Map(),
      };
      const withStatus = await getCrossPlatformDealRadarWithStatus(
        { categorySlug: 'all', limit: 10 },
        deps
      );
      assert.equal(withStatus.categoryMapDegraded, false);
      assert.equal(withStatus.radar.categoryFilter, 'all');
      assert.equal('categoryMapDegraded' in withStatus.radar, false);

      const compat = await getCrossPlatformDealRadar(
        { categorySlug: 'all', limit: 10 },
        deps
      );
      assert.equal(compat.categoryFilter, 'all');
      assert.equal('categoryMapDegraded' in compat, false);
    });

    it('surfaces categoryMapDegraded: true when category map lookup rejects or throws synchronously', async () => {
      const baseDeps = {
        getMasterProducts: async () =>
          MASTER_ROWS as unknown as MasterProduct[],
        getMasterProductOffersBatch: async () => new Map(),
        getItemLinksForMasters: async () => new Map(),
      };

      const asyncFail = await getCrossPlatformDealRadarWithStatus(
        { categorySlug: 'all', limit: 10 },
        {
          ...baseDeps,
          getCategorySlugById: async () => {
            throw new Error('categories timeout');
          },
        }
      );
      assert.equal(asyncFail.categoryMapDegraded, true);
      assert.equal(asyncFail.radar.categoryFilter, 'all');
      assert.ok(Array.isArray(asyncFail.radar.genuineDeals));

      const syncFail = await getCrossPlatformDealRadarWithStatus(
        { categorySlug: 'all', limit: 10 },
        {
          ...baseDeps,
          getCategorySlugById: () => {
            throw new Error('sync categories failure');
          },
        }
      );
      assert.equal(syncFail.categoryMapDegraded, true);
      assert.equal(syncFail.radar.categoryFilter, 'all');

      const compatFailOpen = await getCrossPlatformDealRadar(
        { categorySlug: 'all', limit: 10 },
        {
          ...baseDeps,
          getCategorySlugById: async () => {
            throw new Error('categories timeout');
          },
        }
      );
      assert.equal(compatFailOpen.categoryFilter, 'all');
      assert.ok(Array.isArray(compatFailOpen.genuineDeals));
    });

    it('recovers from degraded categories read without caching a degraded response', async () => {
      faults.failCategories = true;
      const degraded = await getCrossPlatformDealRadarWithStatus({
        categorySlug: 'all',
        limit: 10,
      });
      assert.equal(degraded.categoryMapDegraded, true);
      assert.equal(degraded.radar.categoryFilter, 'all');

      faults.failCategories = false;
      const recovered = await getCrossPlatformDealRadarWithStatus({
        categorySlug: 'all',
        limit: 10,
      });
      assert.equal(recovered.categoryMapDegraded, false);
      assert.equal(recovered.itemLinksDegraded, false);
      assert.equal(recovered.degraded, false);
      assert.equal(recovered.radar.categoryFilter, 'all');
    });

    it('propagates transient items outages in itemLinksDegraded without poisoning Data Cache, and fails open on missing schema (DOS/Rate#4908)', async () => {
      // 1. Default Data Cache path: transient items 57014 -> itemLinksDegraded: true, then recovers cleanly.
      faults.failItemsTransient = true;
      const degradedDefault = await getCrossPlatformDealRadarWithStatus({
        categorySlug: 'all',
        limit: 10,
      });
      assert.equal(degradedDefault.categoryMapDegraded, false);
      assert.equal(degradedDefault.itemLinksDegraded, true);
      assert.equal(degradedDefault.degraded, true);
      assert.equal('itemLinksDegraded' in degradedDefault.radar, false);
      assert.equal('degraded' in degradedDefault.radar, false);

      faults.failItemsTransient = false;
      const recoveredDefault = await getCrossPlatformDealRadarWithStatus({
        categorySlug: 'all',
        limit: 10,
      });
      assert.equal(recoveredDefault.itemLinksDegraded, false);
      assert.equal(recoveredDefault.degraded, false);

      // 2. Default Data Cache path: pre-rollout missing items schema (42P01) -> fails open (degraded: false).
      faults.missingItemsSchema = true;
      const missingSchemaDefault = await getCrossPlatformDealRadarWithStatus({
        categorySlug: 'all',
        limit: 10,
      });
      assert.equal(missingSchemaDefault.itemLinksDegraded, false);
      assert.equal(missingSchemaDefault.degraded, false);
      faults.missingItemsSchema = false;

      // 3. Custom dep path: transient throw -> itemLinksDegraded: true; missing schema -> itemLinksDegraded: false.
      const baseDeps = {
        getCategorySlugById: async () =>
          new Map<string, string>([[PHONES_CATEGORY_ID, 'smartphones']]),
        getMasterProducts: async () =>
          MASTER_ROWS as unknown as MasterProduct[],
        getMasterProductOffersBatch: async () => new Map(),
      };
      const depTransient = await getCrossPlatformDealRadarWithStatus(
        { categorySlug: 'all', limit: 10 },
        {
          ...baseDeps,
          getItemLinksForMasters: async () => {
            throw new Error('items timeout');
          },
        }
      );
      assert.equal(depTransient.itemLinksDegraded, true);
      assert.equal(depTransient.degraded, true);

      const depMissingSchema = await getCrossPlatformDealRadarWithStatus(
        { categorySlug: 'all', limit: 10 },
        {
          ...baseDeps,
          getItemLinksForMasters: async () => {
            throw new ItemModelUnavailableError('items', {
              code: 'PGRST205',
              message: 'Could not find the table',
            });
          },
        }
      );
      assert.equal(depMissingSchema.itemLinksDegraded, false);
      assert.equal(depMissingSchema.degraded, false);

      // 4. Custom Supabase client path: transient items query error -> itemLinksDegraded: true; 42P01 -> false.
      const makeItemsErrorClient = (
        itemsError: { code: string; message: string } | null
      ): DealRadarSupabaseClient => ({
        from(table: string) {
          let selectedCols = '';
          const builder: Record<string, unknown> = {
            select(cols: string) {
              selectedCols = cols;
              return builder;
            },
            eq: () => builder,
            gt: () => builder,
            in: () => builder,
            order: () => builder,
            limit: () => builder,
            range: () => builder,
            then: (
              onFulfilled?: (val: unknown) => unknown,
              onRejected?: (err: unknown) => unknown
            ) => {
              let payload: { data: unknown; error: unknown } = {
                data: [],
                error: null,
              };
              if (table === 'categories') {
                payload = {
                  data: [{ id: PHONES_CATEGORY_ID, slug: 'smartphones' }],
                  error: null,
                };
              } else if (table === 'master_products') {
                if (selectedCols.replace(/\s+/g, '') === 'id,item_id') {
                  payload = {
                    data: [{ id: PHONE_A_ID, item_id: ITEM_A_ID }],
                    error: null,
                  };
                } else {
                  payload = { data: MASTER_ROWS, error: null };
                }
              } else if (table === 'v_products_with_merchant_trust') {
                payload = { data: TRUST_VIEW_ROWS, error: null };
              } else if (table === 'merchants') {
                payload = { data: MERCHANT_ROWS, error: null };
              } else if (table === 'items') {
                payload = itemsError
                  ? { data: null, error: itemsError }
                  : { data: [], error: null };
              }
              return Promise.resolve(payload).then(onFulfilled, onRejected);
            },
          };
          return builder;
        },
        rpc: async (fn: string) =>
          fn === 'search_master_products'
            ? { data: MASTER_ROWS, error: null }
            : { data: [], error: null },
      });

      const clientTransient = await getCrossPlatformDealRadarWithStatus(
        { categorySlug: 'all', limit: 10 },
        {
          client: makeItemsErrorClient({
            code: '57014',
            message: 'statement timeout',
          }),
        }
      );
      assert.equal(clientTransient.itemLinksDegraded, true);
      assert.equal(clientTransient.degraded, true);

      const clientMissing = await getCrossPlatformDealRadarWithStatus(
        { categorySlug: 'all', limit: 10 },
        {
          client: makeItemsErrorClient({
            code: '42P01',
            message: 'relation "rate.items" does not exist',
          }),
        }
      );
      assert.equal(clientMissing.itemLinksDegraded, false);
      assert.equal(clientMissing.degraded, false);
    });
  });

  describe('GET /api/v1/rate/leaderboard', () => {
    it('preserves s-maxage on healthy reads and emits no-store when filtered review counts fail', async () => {
      const leaderboardRoute = await import('../leaderboard/route');

      const healthyRes = await leaderboardRoute.GET(
        new NextRequest(
          'https://rate.vn/api/v1/rate/leaderboard?category=smartphones&limit=5'
        )
      );
      assert.equal(healthyRes.status, 200);
      assert.equal(
        healthyRes.headers.get('cache-control'),
        HEALTHY_LEADERBOARD_CACHE_CONTROL
      );
      assert.equal(healthyRes.headers.get('access-control-allow-origin'), '*');
      const healthyBody = (await healthyRes.json()) as {
        ok: boolean;
        items: Array<{
          slug: string;
          filtered_noise_review_count: number;
        }>;
      };
      assert.equal(healthyBody.ok, true);
      assert.equal(healthyBody.items.length, 2);
      const phoneAHealthy = healthyBody.items.find(
        (item) => item.slug === 'cache-guard-phone-a'
      );
      assert.equal(phoneAHealthy?.filtered_noise_review_count, 1);

      faults.failReviewFlags = true;
      const degradedFlagsRes = await leaderboardRoute.GET(
        new NextRequest(
          'https://rate.vn/api/v1/rate/leaderboard?category=smartphones&limit=5'
        )
      );
      assert.equal(degradedFlagsRes.status, 200);
      assert.equal(degradedFlagsRes.headers.get('cache-control'), 'no-store');
      assert.equal(
        degradedFlagsRes.headers.get('access-control-allow-origin'),
        '*'
      );
      const degradedFlagsBody = (await degradedFlagsRes.json()) as {
        ok: boolean;
        items: Array<{
          slug: string;
          filtered_noise_review_count: number;
        }>;
      };
      assert.equal(degradedFlagsBody.ok, true);
      assert.equal(degradedFlagsBody.items.length, 2);
      const phoneADegraded = degradedFlagsBody.items.find(
        (item) => item.slug === 'cache-guard-phone-a'
      );
      assert.equal(phoneADegraded?.filtered_noise_review_count, 0);

      faults.failReviewFlags = false;
      faults.failReviews = true;
      const degradedReviewsRes = await leaderboardRoute.GET(
        new NextRequest(
          'https://rate.vn/api/v1/rate/leaderboard?category=smartphones&limit=5'
        )
      );
      assert.equal(degradedReviewsRes.status, 200);
      assert.equal(degradedReviewsRes.headers.get('cache-control'), 'no-store');
      const degradedReviewsBody = (await degradedReviewsRes.json()) as {
        ok: boolean;
        items: unknown[];
      };
      assert.equal(degradedReviewsBody.ok, true);
      assert.equal(degradedReviewsBody.items.length, 2);
    });
  });

  describe('GET /api/leaderboard-rows', () => {
    it('preserves s-maxage on healthy reads, emits no-store when degraded, and resists prototype pollution', async () => {
      const leaderboardRowsRoute =
        await import('../../../leaderboard-rows/route');

      const healthyRes = await leaderboardRowsRoute.GET(
        new NextRequest(
          'https://rate.vn/api/leaderboard-rows?category=smartphones&locale=en'
        )
      );
      assert.equal(healthyRes.status, 200);
      assert.equal(
        healthyRes.headers.get('cache-control'),
        HEALTHY_LEADERBOARD_CACHE_CONTROL
      );
      assert.equal(healthyRes.headers.get('access-control-allow-origin'), '*');
      const healthyBody = (await healthyRes.json()) as {
        category: string;
        rows: unknown[];
        filteredReviewCounts: Record<string, number>;
      };
      assert.equal(healthyBody.category, 'smartphones');
      assert.equal(healthyBody.rows.length, 2);
      assert.equal(healthyBody.filteredReviewCounts[PHONE_A_ID], 1);

      faults.failReviewFlags = true;
      const degradedRes = await leaderboardRowsRoute.GET(
        new NextRequest(
          'https://rate.vn/api/leaderboard-rows?category=smartphones&locale=en'
        )
      );
      assert.equal(degradedRes.status, 200);
      assert.equal(degradedRes.headers.get('cache-control'), 'no-store');
      assert.equal(degradedRes.headers.get('access-control-allow-origin'), '*');
      const degradedBody = (await degradedRes.json()) as {
        category: string;
        rows: unknown[];
        filteredReviewCounts: Record<string, number>;
      };
      assert.equal(degradedBody.category, 'smartphones');
      assert.equal(degradedBody.rows.length, 2);
      assert.deepEqual(degradedBody.filteredReviewCounts, {});

      faults.failReviewFlags = false;
      faults.failItemsTransient = true;
      const degradedItemsRes = await leaderboardRowsRoute.GET(
        new NextRequest(
          'https://rate.vn/api/leaderboard-rows?category=smartphones&locale=en'
        )
      );
      assert.equal(degradedItemsRes.status, 200);
      assert.equal(degradedItemsRes.headers.get('cache-control'), 'no-store');
      const degradedItemsBody = (await degradedItemsRes.json()) as {
        category: string;
        rows: unknown[];
        filteredReviewCounts: Record<string, number>;
      };
      assert.equal(degradedItemsBody.category, 'smartphones');
      assert.equal(degradedItemsBody.rows.length, 2);
      assert.equal('degraded' in degradedItemsBody, false);

      faults.failItemsTransient = false;
      faults.missingItemsSchema = true;
      const missingItemsSchemaRes = await leaderboardRowsRoute.GET(
        new NextRequest(
          'https://rate.vn/api/leaderboard-rows?category=smartphones&locale=en'
        )
      );
      assert.equal(missingItemsSchemaRes.status, 200);
      assert.equal(
        missingItemsSchemaRes.headers.get('cache-control'),
        HEALTHY_LEADERBOARD_CACHE_CONTROL
      );
      faults.missingItemsSchema = false;

      await withPollutedObjectPrototype({ degraded: true }, async () => {
        const pollutedRes = await leaderboardRowsRoute.GET(
          new NextRequest(
            'https://rate.vn/api/leaderboard-rows?category=smartphones&locale=en'
          )
        );
        assert.equal(pollutedRes.status, 200);
        assert.equal(
          pollutedRes.headers.get('cache-control'),
          HEALTHY_LEADERBOARD_CACHE_CONTROL
        );
      });
    });
  });

  describe('GET /api/v1/rate/versus', () => {
    it('preserves s-maxage on healthy reads and missing-schema fallback, and emits no-store on degraded auxiliary reads', async () => {
      const versusRoute = await import('../versus/route');
      const pairUrl =
        'https://rate.vn/api/v1/rate/versus?pair=cache-guard-phone-a-vs-cache-guard-phone-b';

      const healthyRes = await versusRoute.GET(new NextRequest(pairUrl));
      assert.equal(healthyRes.status, 200);
      assert.equal(
        healthyRes.headers.get('cache-control'),
        HEALTHY_LEADERBOARD_CACHE_CONTROL
      );
      assert.equal(healthyRes.headers.get('access-control-allow-origin'), '*');
      const healthyBody = (await healthyRes.json()) as {
        ok: boolean;
        product_a: { slug: string; filtered_noise_review_count: number };
        product_b: { slug: string; filtered_noise_review_count: number };
      };
      assert.equal(healthyBody.ok, true);
      assert.equal(healthyBody.product_a.filtered_noise_review_count, 1);

      faults.failReviewFlags = true;
      const degradedCountsRes = await versusRoute.GET(new NextRequest(pairUrl));
      assert.equal(degradedCountsRes.status, 200);
      assert.equal(degradedCountsRes.headers.get('cache-control'), 'no-store');
      assert.equal(
        degradedCountsRes.headers.get('access-control-allow-origin'),
        '*'
      );
      const degradedCountsBody = (await degradedCountsRes.json()) as {
        ok: boolean;
        product_a: { filtered_noise_review_count: number };
      };
      assert.equal(degradedCountsBody.ok, true);
      assert.equal(degradedCountsBody.product_a.filtered_noise_review_count, 0);

      faults.failReviewFlags = false;
      faults.failItemsTransient = true;
      const degradedItemsRes = await versusRoute.GET(new NextRequest(pairUrl));
      assert.equal(degradedItemsRes.status, 200);
      assert.equal(degradedItemsRes.headers.get('cache-control'), 'no-store');
      const degradedItemsBody = (await degradedItemsRes.json()) as {
        ok: boolean;
        versus_url: string;
      };
      assert.equal(degradedItemsBody.ok, true);
      assert.equal(
        degradedItemsBody.versus_url,
        '/compare/cache-guard-phone-a-vs-cache-guard-phone-b'
      );

      faults.failItemsTransient = false;
      faults.missingItemsSchema = true;
      const missingSchemaRes = await versusRoute.GET(new NextRequest(pairUrl));
      assert.equal(missingSchemaRes.status, 200);
      assert.equal(
        missingSchemaRes.headers.get('cache-control'),
        HEALTHY_LEADERBOARD_CACHE_CONTROL
      );
    });
  });

  describe('GET /api/v1/rate/deals', () => {
    it('preserves s-maxage on healthy reads, emits no-store when categories lookup fails, and keeps payload contract unchanged', async () => {
      const dealsRoute = await import('../deals/route');

      const healthyRes = await dealsRoute.GET(
        new Request('https://rate.vn/api/v1/rate/deals?category=all&limit=10')
      );
      assert.equal(healthyRes.status, 200);
      assert.equal(
        healthyRes.headers.get('cache-control'),
        HEALTHY_DEALS_CACHE_CONTROL
      );
      assert.equal(healthyRes.headers.get('access-control-allow-origin'), '*');
      const healthyBody = (await healthyRes.json()) as {
        ok: boolean;
        data: Record<string, unknown>;
      };
      assert.equal(healthyBody.ok, true);
      assert.equal('categoryMapDegraded' in healthyBody.data, false);
      assert.ok(Array.isArray(healthyBody.data.genuineDeals));
      assert.ok(Array.isArray(healthyBody.data.fakeSaleTraps));
      assert.ok(Array.isArray(healthyBody.data.priceSpreadLeaders));

      faults.failCategories = true;
      const degradedRes = await dealsRoute.GET(
        new Request('https://rate.vn/api/v1/rate/deals?category=all&limit=10')
      );
      assert.equal(degradedRes.status, 200);
      assert.equal(degradedRes.headers.get('cache-control'), 'no-store');
      assert.equal(degradedRes.headers.get('access-control-allow-origin'), '*');
      const degradedBody = (await degradedRes.json()) as {
        ok: boolean;
        data: Record<string, unknown>;
      };
      assert.equal(degradedBody.ok, true);
      assert.equal('categoryMapDegraded' in degradedBody.data, false);
      assert.ok(Array.isArray(degradedBody.data.genuineDeals));
      assert.ok(Array.isArray(degradedBody.data.fakeSaleTraps));
      assert.ok(Array.isArray(degradedBody.data.priceSpreadLeaders));

      faults.failCategories = false;
      faults.failItemsTransient = true;
      const degradedItemsDealsRes = await dealsRoute.GET(
        new Request('https://rate.vn/api/v1/rate/deals?category=all&limit=10')
      );
      assert.equal(degradedItemsDealsRes.status, 200);
      assert.equal(
        degradedItemsDealsRes.headers.get('cache-control'),
        'no-store'
      );
      const degradedItemsDealsBody = (await degradedItemsDealsRes.json()) as {
        ok: boolean;
        data: Record<string, unknown>;
      };
      assert.equal(degradedItemsDealsBody.ok, true);
      assert.equal('categoryMapDegraded' in degradedItemsDealsBody.data, false);
      assert.equal('itemLinksDegraded' in degradedItemsDealsBody.data, false);
      assert.equal('degraded' in degradedItemsDealsBody.data, false);

      faults.failItemsTransient = false;
      faults.missingItemsSchema = true;
      const missingItemsDealsRes = await dealsRoute.GET(
        new Request('https://rate.vn/api/v1/rate/deals?category=all&limit=10')
      );
      assert.equal(missingItemsDealsRes.status, 200);
      assert.equal(
        missingItemsDealsRes.headers.get('cache-control'),
        HEALTHY_DEALS_CACHE_CONTROL
      );
      faults.missingItemsSchema = false;

      await withPollutedObjectPrototype(
        { categoryMapDegraded: true, itemLinksDegraded: true, degraded: true },
        async () => {
          const pollutedRes = await dealsRoute.GET(
            new Request(
              'https://rate.vn/api/v1/rate/deals?category=all&limit=10'
            )
          );
          assert.equal(pollutedRes.status, 200);
          assert.equal(
            pollutedRes.headers.get('cache-control'),
            HEALTHY_DEALS_CACHE_CONTROL
          );
        }
      );
    });
  });
});
