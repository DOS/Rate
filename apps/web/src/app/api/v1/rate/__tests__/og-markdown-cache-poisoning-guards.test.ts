/**
 * Regression suite for DOS/Rate#4882:
 * Prevents transient DB and secondary enrichment failures from poisoning
 * Vercel Edge CDN or ISR caches across:
 * - Business OG Truth Cards (`GET /api/v1/rate/og?type=business`)
 * - Markdown API views (`/businesses`, `/businesses/[slug]`, `/leaderboard`,
 *   `/compare/...`, `/{category}/{slug}`, `/requests`)
 * - `listReviewRequests` transient main-query failure classification
 */
import assert from 'node:assert/strict';
import { after, afterEach, before, describe, it } from 'node:test';
import { NextRequest } from 'next/server';
import {
  OG_TRUTH_CARD_CACHE_CONTROL,
  renderOgTruthCardHttpResponse,
  type BusinessTruthCardData,
} from '@/lib/og-truth-card';
import { resetOriginSchemaCacheForTests } from '@/lib/product-origin-profile';
import { BoundedSlidingWindowRateLimiter } from '@/server/rate/api-handler';
import {
  resetBusinessesTestOverrides,
  setBusinessesTestOverrides,
  type BusinessesClient,
} from '@/server/rate/businesses';
import {
  listReviewRequests,
  resetReviewRequestsTestOverrides,
  setReviewRequestsTestOverrides,
  type ReviewRequestsSchemaClient,
} from '@/server/rate/review-requests';

process.env.NEXT_PUBLIC_SUPABASE_URL = 'https://stub.supabase.test';
process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY = 'anon-test-key';

const HEALTHY_MARKDOWN_CACHE_CONTROL =
  'public, s-maxage=300, stale-while-revalidate=3600';
const HEALTHY_REQUESTS_CACHE_CONTROL =
  'public, s-maxage=30, stale-while-revalidate=60';

const BIZ_ID = '11111111-1111-4111-8111-111111111111';
const ORG_ITEM_ID = '44444444-4444-4444-8444-444444444444';
const PHONE_A_ID = 'aaaaaaaa-1111-4111-8111-111111111111';
const PHONE_B_ID = 'bbbbbbbb-2222-4222-8222-222222222222';
const OFFER_A_ID = 'cccccccc-3333-4333-8333-333333333333';
const MERCHANT_ID = 'dddddddd-4444-4444-8444-444444444444';
const REQUEST_ID = 'eeeeeeee-5555-4555-8555-555555555555';

const BUSINESS_ROW = {
  id: BIZ_ID,
  slug: 'cellphones-com-vn',
  name: 'CellphoneS Vietnam',
  legal_name: 'Cong ty TNHH Thuong mai va Dich vu Ky thuat Dieu Phuc',
  primary_type: 'seller',
  business_roles: ['seller', 'distributor'],
  country_code: 'VN',
  website_url: 'https://cellphones.com.vn',
  primary_domain: 'cellphones.com.vn',
  additional_domains: [],
  logo_url: null,
  description: 'Authorized electronics retail chain in Vietnam.',
  verification_status: 'verified',
  domain_verified_at: '2026-12-01T00:00:00.000Z',
  verified_at: '2026-12-01T00:00:00.000Z',
  created_at: '2026-12-01T00:00:00.000Z',
  updated_at: '2026-12-10T00:00:00.000Z',
};

const BUSINESS_LISTING_ROWS = [
  {
    id: '55555555-5555-4555-8555-555555555551',
    business_id: BIZ_ID,
    item_id: ORG_ITEM_ID,
    master_product_id: null,
    merchant_id: null,
    listing_kind: 'organization',
    relationship_role: 'owner',
    title: 'CellphoneS Vietnam',
    category_slug: 'chains',
    summary: 'Official organization listing',
    website_url: 'https://cellphones.com.vn',
    address: null,
    province: null,
    price_vnd: null,
    status: 'approved',
    created_at: '2026-12-02T00:00:00.000Z',
    updated_at: '2026-12-10T00:00:00.000Z',
  },
];

const BUSINESS_ITEM_ROWS = [
  {
    id: ORG_ITEM_ID,
    slug: 'cellphones-com-vn',
    name: 'CellphoneS Vietnam',
    entity_type: 'organization',
    category_id: null,
    thumbnail: null,
    average_rating: 4.5,
    user_rating_weighted: 4.6,
    authentic_review_count: 128,
    total_reviews: 140,
    min_price: null,
  },
];

function makeBusinessClient(opts?: {
  failBusinesses?: boolean;
  failListings?: boolean;
  failOrgListings?: boolean;
  failItems?: boolean;
}): BusinessesClient {
  return {
    schema: () => ({
      from: (table: string) => {
        const filters: Array<(row: Record<string, unknown>) => boolean> = [];
        let eqListingKind: unknown = undefined;
        const execute = () => {
          const source: Array<Record<string, unknown>> =
            table === 'businesses'
              ? [BUSINESS_ROW]
              : table === 'business_listings'
                ? BUSINESS_LISTING_ROWS
                : table === 'items'
                  ? BUSINESS_ITEM_ROWS
                  : [];
          return source.filter((row) => filters.every((fn) => fn(row)));
        };
        const shouldFail = () => {
          if (table === 'businesses' && opts?.failBusinesses) return true;
          if (table === 'business_listings' && opts?.failListings) return true;
          if (
            table === 'business_listings' &&
            opts?.failOrgListings &&
            eqListingKind === 'organization'
          ) {
            return true;
          }
          if (table === 'items' && opts?.failItems) return true;
          return false;
        };
        const dbErr = { code: '57014', message: 'statement timeout' };
        const builder = {
          select: () => builder,
          eq: (col: string, val: unknown) => {
            if (col === 'listing_kind') {
              eqListingKind = val;
            }
            filters.push((row) => row[col] === val);
            return builder;
          },
          in: (col: string, vals: readonly unknown[]) => {
            filters.push((row) => vals.includes(row[col]));
            return builder;
          },
          gt: () => builder,
          overlaps: () => builder,
          or: () => builder,
          order: () => builder,
          limit: (n: number) => {
            if (shouldFail()) {
              return Promise.resolve({ data: null, count: null, error: dbErr });
            }
            const rows = execute();
            return Promise.resolve({
              data: rows.slice(0, n),
              count: rows.length,
              error: null,
            });
          },
          range: (from: number, to: number) => {
            if (shouldFail()) {
              return Promise.resolve({ data: null, count: null, error: dbErr });
            }
            const rows = execute();
            return Promise.resolve({
              data: rows.slice(from, to + 1),
              count: rows.length,
              error: null,
            });
          },
          maybeSingle: () => {
            if (shouldFail()) {
              return Promise.resolve({ data: null, error: dbErr });
            }
            return Promise.resolve({ data: execute()[0] ?? null, error: null });
          },
          then: <TResult1 = unknown>(
            onfulfilled?:
              ((value: unknown) => TResult1 | PromiseLike<TResult1>) | null,
            onrejected?:
              ((reason: unknown) => TResult1 | PromiseLike<TResult1>) | null
          ) => {
            const payload = shouldFail()
              ? { data: null, count: null, error: dbErr }
              : { data: execute(), count: execute().length, error: null };
            return Promise.resolve(payload).then(onfulfilled, onrejected);
          },
        };
        return builder;
      },
    }),
  } as unknown as BusinessesClient;
}

const MASTER_ROWS: Array<Record<string, unknown>> = [
  {
    id: PHONE_A_ID,
    slug: 'guard-cache-phone-a',
    name: 'Guard Cache Phone A',
    brand: 'RateLab',
    model: 'Guard Cache Phone A',
    status: 'published',
    category_id: null,
    entity_type: 'product',
    rating_score: 4.5,
    user_rating_weighted: 4.5,
    average_rating: 4.5,
    expert_rating: 8.4,
    total_reviews: 42,
    authentic_review_count: 40,
    min_price: 15_000_000,
    max_price: 18_000_000,
    merchant_count: 1,
    expert_criteria_scores: {
      screen: 8.4,
      performance: 8.6,
      camera: 8.2,
      battery: 8.4,
      value: 8.0,
    },
    criteria_scores: {},
    metadata: { category_slug: 'smartphones' },
    specifications: { chip: 'Snapdragon 8' },
    key_specs: { ram: '12GB' },
    thumbnail: null,
    images: [],
  },
  {
    id: PHONE_B_ID,
    slug: 'guard-cache-phone-b',
    name: 'Guard Cache Phone B',
    brand: 'RateLab',
    model: 'Guard Cache Phone B',
    status: 'published',
    category_id: null,
    entity_type: 'product',
    rating_score: 4.3,
    user_rating_weighted: 4.3,
    average_rating: 4.3,
    expert_rating: 8.0,
    total_reviews: 30,
    authentic_review_count: 28,
    min_price: 14_000_000,
    max_price: 16_000_000,
    merchant_count: 1,
    expert_criteria_scores: {
      screen: 8.0,
      performance: 8.2,
      camera: 8.0,
      battery: 8.0,
      value: 8.2,
    },
    criteria_scores: {},
    metadata: { category_slug: 'smartphones' },
    specifications: { chip: 'Snapdragon 8' },
    key_specs: { ram: '8GB' },
    thumbnail: null,
    images: [],
  },
];

const PRODUCT_OFFER_ROWS: Array<Record<string, unknown>> = [
  {
    id: OFFER_A_ID,
    cluster_id: PHONE_A_ID,
    merchant_id: MERCHANT_ID,
    title: 'Guard Cache Phone A 256GB',
    platform: 'shopee',
    price_current: 15_000_000,
    price_original: 17_000_000,
    currency: 'VND',
    availability: 'in_stock',
    in_stock: true,
    url: 'https://shopee.vn/guard-cache-phone-a',
    affiliate_url: null,
    last_crawled_at: '2026-12-20T00:00:00.000Z',
    updated_at: '2026-12-20T00:00:00.000Z',
    merchant_name: 'Official Store',
    merchant_is_official: true,
    merchant_trust_score: 4.8,
  },
];

const MERCHANT_ROW = {
  id: MERCHANT_ID,
  slug: 'official-store',
  name: 'Official Store',
  platform: 'shopee',
  shop_url: 'https://shopee.vn/official-store',
  is_official: true,
  trust_score: 4.8,
  total_reviews: 500,
  authentic_review_count: 480,
  rating_average: 4.8,
  created_at: '2026-12-01T00:00:00.000Z',
  updated_at: '2026-12-20T00:00:00.000Z',
};

const CHAIN_ID = 'ffffffff-6666-4666-8666-666666666666';
const CHAIN_ROW: Record<string, unknown> = {
  id: CHAIN_ID,
  slug: 'guard-cache-chain-a',
  name: 'Guard Cache Chain A',
  brand: 'Guard Cache Chain A',
  model: 'Guard Cache Chain A',
  status: 'published',
  category_id: null,
  entity_type: 'organization',
  rating_score: 4.4,
  user_rating_weighted: 4.4,
  average_rating: 4.4,
  expert_rating: null,
  total_reviews: 20,
  authentic_review_count: 19,
  min_price: null,
  max_price: null,
  merchant_count: 0,
  expert_criteria_scores: {},
  criteria_scores: {},
  metadata: { category_slug: 'chains' },
  specifications: {},
  key_specs: {},
  thumbnail: null,
  images: [],
};

let failReviewFlags = false;
let failCategories = false;
let failCategoriesSlugMapOnly = false;
let failItemLinks = false;
let missingItemLinksSchema = false;
let failReviewAnalysis = false;
let failExpertCitations = false;
let failPriceHistory = false;
let productIdentifiersMode: 'ok' | 'error' | 'missing_table' = 'ok';
let failOriginProfilesTable = false;
let itemsSlugLookupMode: 'ok' | 'error' | 'missing_table' = 'ok';

const jsonRes = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });

const originalFetch = globalThis.fetch;

let handleOgTruthCardRequest: typeof import('../og/route').handleOgTruthCardRequest;
let getMarkdown: typeof import('../markdown/route').GET;
let getReviewRequests: typeof import('../requests/route').GET;

function resetFailureFlags() {
  failReviewFlags = false;
  failCategories = false;
  failCategoriesSlugMapOnly = false;
  failItemLinks = false;
  missingItemLinksSchema = false;
  failReviewAnalysis = false;
  failExpertCitations = false;
  failPriceHistory = false;
  productIdentifiersMode = 'ok';
  failOriginProfilesTable = false;
  itemsSlugLookupMode = 'ok';
  resetOriginSchemaCacheForTests();
}

function makeFreshLimiter() {
  return new BoundedSlidingWindowRateLimiter({
    windowMs: 60_000,
    maxRequests: 100,
    maxBuckets: 100,
  });
}

describe('CDN & ISR cache-poisoning guards (DOS/Rate#4882)', () => {
  before(async () => {
    globalThis.fetch = (async (
      input: RequestInfo | URL,
      init?: RequestInit
    ) => {
      const rawUrl =
        typeof input === 'string'
          ? input
          : input instanceof URL
            ? input.href
            : input.url;
      if (rawUrl.startsWith('data:')) {
        return originalFetch(input, init);
      }
      const parsed = new URL(rawUrl);
      if (parsed.origin !== 'https://stub.supabase.test') {
        return originalFetch(input, init);
      }

      const acceptHeader =
        init?.headers instanceof Headers
          ? (init.headers.get('accept') ?? '')
          : init?.headers && !Array.isArray(init.headers)
            ? String(
                (init.headers as Record<string, string>)['Accept'] ??
                  (init.headers as Record<string, string>)['accept'] ??
                  ''
              )
            : '';
      const offset = Number(parsed.searchParams.get('offset') ?? 0);

      if (parsed.pathname === '/rest/v1/rpc/search_master_products') {
        let pCategoryId: unknown = null;
        if (typeof init?.body === 'string') {
          try {
            const parsedBody = JSON.parse(init.body) as Record<string, unknown>;
            pCategoryId = parsedBody.p_category_id;
          } catch {
            // Ignore malformed body in stub.
          }
        }
        if (pCategoryId === 'cat-chains') {
          return jsonRes(200, [CHAIN_ROW]);
        }
        return jsonRes(200, MASTER_ROWS);
      }

      if (parsed.pathname === '/rest/v1/categories') {
        const selectParam = (parsed.searchParams.get('select') ?? '').replace(
          /\s+/g,
          ''
        );
        if (
          failCategories ||
          (failCategoriesSlugMapOnly && selectParam === 'id,slug')
        ) {
          return jsonRes(500, {
            code: '57014',
            message: 'categories timeout',
          });
        }
        const categories = [
          { id: 'cat-smartphones', slug: 'smartphones' },
          { id: 'cat-chains', slug: 'chains' },
        ];
        const slugFilter = parsed.searchParams.get('slug');
        const matched = slugFilter?.startsWith('eq.')
          ? categories.filter((row) => row.slug === slugFilter.slice(3))
          : categories;
        if (acceptHeader.includes('application/vnd.pgrst.object+json')) {
          return jsonRes(200, matched[0] ?? null);
        }
        return jsonRes(200, matched);
      }

      if (parsed.pathname === '/rest/v1/master_products') {
        const selectParam = parsed.searchParams.get('select') ?? '';
        if (
          missingItemLinksSchema &&
          selectParam.replace(/\s+/g, '') === 'id,item_id'
        ) {
          return jsonRes(404, {
            code: 'PGRST205',
            message: 'Could not find the table in schema cache',
          });
        }
        if (failItemLinks && selectParam.replace(/\s+/g, '') === 'id,item_id') {
          return jsonRes(500, {
            code: '57014',
            message: 'item links timeout',
          });
        }
        if (offset > 0) return jsonRes(200, []);
        const idFilter = parsed.searchParams.get('id');
        const slugFilter = parsed.searchParams.get('slug');
        const categoryFilter = parsed.searchParams.get('category_id');
        const metadataCategoryFilter = parsed.searchParams.get(
          'metadata->>category_slug'
        );
        let matched = [...MASTER_ROWS, CHAIN_ROW];
        if (
          categoryFilter === 'eq.cat-chains' ||
          metadataCategoryFilter === 'eq.chains'
        ) {
          matched = [CHAIN_ROW];
        } else if (
          categoryFilter === 'eq.cat-smartphones' ||
          metadataCategoryFilter === 'eq.smartphones'
        ) {
          matched = MASTER_ROWS;
        }
        if (idFilter?.startsWith('eq.')) {
          const targetId = idFilter.slice(3);
          matched = matched.filter((row) => row.id === targetId);
        }
        if (slugFilter?.startsWith('eq.')) {
          const targetSlug = slugFilter.slice(3);
          matched = matched.filter((row) => row.slug === targetSlug);
        } else if (slugFilter?.startsWith('in.(') && slugFilter.endsWith(')')) {
          const wanted = slugFilter
            .slice(4, -1)
            .split(',')
            .map((s) => s.replace(/^"|"$/g, ''));
          matched = matched.filter((row) => wanted.includes(String(row.slug)));
        }
        if (acceptHeader.includes('application/vnd.pgrst.object+json')) {
          return jsonRes(200, matched[0] ?? null);
        }
        return jsonRes(200, matched);
      }

      if (parsed.pathname === '/rest/v1/merchants') {
        const idFilter = parsed.searchParams.get('id');
        const slugFilter = parsed.searchParams.get('slug');
        let matched = [MERCHANT_ROW];
        if (idFilter?.startsWith('eq.')) {
          matched = matched.filter((row) => row.id === idFilter.slice(3));
        }
        if (slugFilter?.startsWith('eq.')) {
          matched = matched.filter((row) => row.slug === slugFilter.slice(3));
        }
        if (acceptHeader.includes('application/vnd.pgrst.object+json')) {
          return jsonRes(200, matched[0] ?? null);
        }
        return jsonRes(200, matched);
      }

      if (
        parsed.pathname === '/rest/v1/products' ||
        parsed.pathname === '/rest/v1/v_products_with_merchant_trust'
      ) {
        if (offset > 0) return jsonRes(200, []);
        const clusterFilter = parsed.searchParams.get('cluster_id');
        if (clusterFilter?.startsWith('eq.')) {
          const clusterId = clusterFilter.slice(3);
          return jsonRes(
            200,
            PRODUCT_OFFER_ROWS.filter((row) => row.cluster_id === clusterId)
          );
        }
        const merchantFilter = parsed.searchParams.get('merchant_id');
        if (merchantFilter?.startsWith('eq.')) {
          const merchantId = merchantFilter.slice(3);
          return jsonRes(
            200,
            PRODUCT_OFFER_ROWS.filter(
              (row) => row.merchant_id === merchantId
            ).map((row) => ({
              ...row,
              master_product: MASTER_ROWS[0],
            }))
          );
        }
        return jsonRes(200, PRODUCT_OFFER_ROWS);
      }

      if (parsed.pathname === '/rest/v1/items') {
        if (
          itemsSlugLookupMode === 'error' &&
          parsed.searchParams.get('select') === 'id,slug'
        ) {
          return jsonRes(500, {
            code: '57014',
            message: 'items lookup timeout',
          });
        }
        if (
          itemsSlugLookupMode === 'missing_table' &&
          parsed.searchParams.get('select') === 'id,slug'
        ) {
          return jsonRes(404, {
            code: 'PGRST205',
            message: 'Could not find the table in schema cache',
          });
        }
        if (acceptHeader.includes('application/vnd.pgrst.object+json')) {
          return jsonRes(200, null);
        }
        return jsonRes(200, []);
      }

      if (parsed.pathname === '/rest/v1/product_identifiers') {
        if (productIdentifiersMode === 'error') {
          return jsonRes(500, {
            code: '57014',
            message: 'product_identifiers timeout',
          });
        }
        if (productIdentifiersMode === 'missing_table') {
          return jsonRes(404, {
            code: 'PGRST205',
            message: 'Could not find the table in schema cache',
          });
        }
        return jsonRes(200, []);
      }

      if (parsed.pathname === '/rest/v1/product_origin_profiles') {
        if (failOriginProfilesTable) {
          return jsonRes(500, {
            code: '57014',
            message: 'product_origin_profiles timeout',
          });
        }
        return jsonRes(200, []);
      }

      if (parsed.pathname === '/rest/v1/review_flags') {
        if (failReviewFlags) {
          return jsonRes(500, {
            code: '57014',
            message: 'review_flags timeout',
          });
        }
        return jsonRes(200, []);
      }

      if (parsed.pathname === '/rest/v1/review_analysis') {
        if (failReviewAnalysis) {
          return jsonRes(500, {
            code: '57014',
            message: 'review_analysis timeout',
          });
        }
        return jsonRes(200, []);
      }

      if (parsed.pathname === '/rest/v1/expert_citations') {
        const orderParam = parsed.searchParams.get('order') ?? '';
        if (failExpertCitations && orderParam.includes('published_at')) {
          return jsonRes(500, {
            code: '57014',
            message: 'expert_citations timeout',
          });
        }
        return jsonRes(200, []);
      }

      if (parsed.pathname === '/rest/v1/price_history') {
        if (failPriceHistory) {
          return jsonRes(500, {
            code: '57014',
            message: 'price_history timeout',
          });
        }
        return jsonRes(200, []);
      }

      if (acceptHeader.includes('application/vnd.pgrst.object+json')) {
        return jsonRes(200, null);
      }
      return jsonRes(200, []);
    }) as typeof fetch;

    const [ogMod, markdownMod, requestsMod] = await Promise.all([
      import('../og/route'),
      import('../markdown/route'),
      import('../requests/route'),
    ]);
    handleOgTruthCardRequest = ogMod.handleOgTruthCardRequest;
    getMarkdown = markdownMod.GET;
    getReviewRequests = requestsMod.GET;
  });

  afterEach(() => {
    resetFailureFlags();
    resetBusinessesTestOverrides();
    resetReviewRequestsTestOverrides();
  });

  after(() => {
    globalThis.fetch = originalFetch;
    resetOriginSchemaCacheForTests();
    resetBusinessesTestOverrides();
    resetReviewRequestsTestOverrides();
  });

  describe('renderOgTruthCardHttpResponse cacheControl option', () => {
    const sampleBusinessCard: BusinessTruthCardData = {
      type: 'business',
      slug: 'cellphones-com-vn',
      name: 'CellphoneS Vietnam',
      primaryDomain: 'cellphones.com.vn',
      primaryType: 'seller',
      countryCode: 'VN',
      isDomainVerified: true,
      approvedListingCount: 1,
      approvedListingCountCapped: false,
      ratingValue5: 4.6,
      reviewCount: 128,
    };

    it('preserves default public s-maxage when cacheControl is omitted', async () => {
      const res = await renderOgTruthCardHttpResponse(sampleBusinessCard, {
        format: 'og',
        locale: 'en',
      });
      assert.equal(res.status, 200);
      assert.equal(res.headers.get('content-type'), 'image/png');
      assert.equal(
        res.headers.get('cache-control'),
        OG_TRUTH_CARD_CACHE_CONTROL
      );
    });

    it('applies explicit cacheControl override (no-store)', async () => {
      const res = await renderOgTruthCardHttpResponse(sampleBusinessCard, {
        format: 'og',
        locale: 'en',
        cacheControl: 'no-store',
      });
      assert.equal(res.status, 200);
      assert.equal(res.headers.get('content-type'), 'image/png');
      assert.equal(res.headers.get('cache-control'), 'no-store');
    });
  });

  describe('GET /api/v1/rate/og?type=business', () => {
    it('preserves public s-maxage on healthy verified business OG card', async () => {
      setBusinessesTestOverrides({ readClient: makeBusinessClient() });
      const res = await handleOgTruthCardRequest(
        new NextRequest(
          'https://rate.vn/api/v1/rate/og?type=business&slug=cellphones-com-vn&locale=en'
        ),
        {
          resolveProduct: async () => null,
          resolveVersus: async () => null,
          resolveDeals: async () => {
            throw new Error('unused');
          },
          rateLimiter: makeFreshLimiter(),
        }
      );
      assert.equal(res.status, 200);
      assert.equal(res.headers.get('content-type'), 'image/png');
      assert.equal(
        res.headers.get('cache-control'),
        OG_TRUTH_CARD_CACHE_CONTROL
      );
    });

    it('returns 503 no-store instead of a cached 404 when primary business lookup is degraded', async () => {
      setBusinessesTestOverrides({
        readClient: makeBusinessClient({ failBusinesses: true }),
      });
      const res = await handleOgTruthCardRequest(
        new NextRequest(
          'https://rate.vn/api/v1/rate/og?type=business&slug=cellphones-com-vn&locale=en'
        ),
        {
          resolveProduct: async () => null,
          resolveVersus: async () => null,
          resolveDeals: async () => {
            throw new Error('unused');
          },
          rateLimiter: makeFreshLimiter(),
        }
      );
      assert.equal(res.status, 503);
      assert.equal(res.headers.get('cache-control'), 'no-store');
      assert.equal(res.headers.get('x-robots-tag'), 'noindex, nofollow');
    });

    it('returns 200 no-store when business detail secondary listings read is degraded', async () => {
      setBusinessesTestOverrides({
        readClient: makeBusinessClient({ failListings: true }),
      });
      const res = await handleOgTruthCardRequest(
        new NextRequest(
          'https://rate.vn/api/v1/rate/og?type=business&slug=cellphones-com-vn&locale=en'
        ),
        {
          resolveProduct: async () => null,
          resolveVersus: async () => null,
          resolveDeals: async () => {
            throw new Error('unused');
          },
          rateLimiter: makeFreshLimiter(),
        }
      );
      assert.equal(res.status, 200);
      assert.equal(res.headers.get('content-type'), 'image/png');
      assert.equal(res.headers.get('cache-control'), 'no-store');
    });

    it('returns 200 no-store when organization rating enrichment read is degraded', async () => {
      setBusinessesTestOverrides({
        readClient: makeBusinessClient({ failOrgListings: true }),
      });
      const res = await handleOgTruthCardRequest(
        new NextRequest(
          'https://rate.vn/api/v1/rate/og?type=business&slug=cellphones-com-vn&locale=en'
        ),
        {
          resolveProduct: async () => null,
          resolveVersus: async () => null,
          resolveDeals: async () => {
            throw new Error('unused');
          },
          rateLimiter: makeFreshLimiter(),
        }
      );
      assert.equal(res.status, 200);
      assert.equal(res.headers.get('content-type'), 'image/png');
      assert.equal(res.headers.get('cache-control'), 'no-store');
    });
  });

  describe('GET /api/v1/rate/og?type=product and type=versus degraded no-store (DOS/Rate#4897)', () => {
    it('product OG keeps public s-maxage when healthy and emits no-store when filtered review counts or category map fail', async () => {
      const productUrl =
        'https://rate.vn/api/v1/rate/og?type=product&slug=guard-cache-phone-a&locale=en';
      const healthyRes = await handleOgTruthCardRequest(
        new NextRequest(productUrl)
      );
      assert.equal(healthyRes.status, 200);
      assert.equal(healthyRes.headers.get('content-type'), 'image/png');
      assert.equal(
        healthyRes.headers.get('cache-control'),
        OG_TRUTH_CARD_CACHE_CONTROL
      );

      failReviewFlags = true;
      const reviewCountsDegradedRes = await handleOgTruthCardRequest(
        new NextRequest(productUrl)
      );
      assert.equal(reviewCountsDegradedRes.status, 200);
      assert.equal(
        reviewCountsDegradedRes.headers.get('content-type'),
        'image/png'
      );
      assert.equal(
        reviewCountsDegradedRes.headers.get('cache-control'),
        'no-store'
      );
      failReviewFlags = false;

      failCategories = true;
      const categoriesDegradedRes = await handleOgTruthCardRequest(
        new NextRequest(productUrl)
      );
      assert.equal(categoriesDegradedRes.status, 200);
      assert.equal(
        categoriesDegradedRes.headers.get('content-type'),
        'image/png'
      );
      assert.equal(
        categoriesDegradedRes.headers.get('cache-control'),
        'no-store'
      );
      failCategories = false;
    });

    it('versus OG keeps public s-maxage when healthy and emits no-store when category map lookup fails', async () => {
      const versusUrl =
        'https://rate.vn/api/v1/rate/og?type=versus&versus=guard-cache-phone-a-vs-guard-cache-phone-b&locale=en';
      const healthyRes = await handleOgTruthCardRequest(
        new NextRequest(versusUrl)
      );
      assert.equal(healthyRes.status, 200);
      assert.equal(healthyRes.headers.get('content-type'), 'image/png');
      assert.equal(
        healthyRes.headers.get('cache-control'),
        OG_TRUTH_CARD_CACHE_CONTROL
      );

      failCategories = true;
      const degradedRes = await handleOgTruthCardRequest(
        new NextRequest(versusUrl)
      );
      assert.equal(degradedRes.status, 200);
      assert.equal(degradedRes.headers.get('content-type'), 'image/png');
      assert.equal(degradedRes.headers.get('cache-control'), 'no-store');
      failCategories = false;
    });

    it('deals OG keeps public s-maxage when healthy or missing items schema, emits no-store when deal radar degrades, and stays backwards-compatible with plain custom resolveDeals (DOS/Rate#4908)', async () => {
      const dealsUrl = 'https://rate.vn/api/v1/rate/og?type=deals&locale=en';
      const healthyRes = await handleOgTruthCardRequest(
        new NextRequest(dealsUrl)
      );
      assert.equal(healthyRes.status, 200);
      assert.equal(healthyRes.headers.get('content-type'), 'image/png');
      assert.equal(
        healthyRes.headers.get('cache-control'),
        OG_TRUTH_CARD_CACHE_CONTROL
      );

      failCategories = true;
      const categoriesDegradedRes = await handleOgTruthCardRequest(
        new NextRequest(dealsUrl)
      );
      assert.equal(categoriesDegradedRes.status, 200);
      assert.equal(
        categoriesDegradedRes.headers.get('content-type'),
        'image/png'
      );
      assert.equal(
        categoriesDegradedRes.headers.get('cache-control'),
        'no-store'
      );
      failCategories = false;

      failItemLinks = true;
      const itemLinksDegradedRes = await handleOgTruthCardRequest(
        new NextRequest(dealsUrl)
      );
      assert.equal(itemLinksDegradedRes.status, 200);
      assert.equal(
        itemLinksDegradedRes.headers.get('content-type'),
        'image/png'
      );
      assert.equal(
        itemLinksDegradedRes.headers.get('cache-control'),
        'no-store'
      );
      failItemLinks = false;

      missingItemLinksSchema = true;
      const missingSchemaRes = await handleOgTruthCardRequest(
        new NextRequest(dealsUrl)
      );
      assert.equal(missingSchemaRes.status, 200);
      assert.equal(
        missingSchemaRes.headers.get('cache-control'),
        OG_TRUTH_CARD_CACHE_CONTROL
      );
      missingItemLinksSchema = false;

      // Custom resolver returning plain DealsTruthCardData keeps public s-maxage.
      const customPlainRes = await handleOgTruthCardRequest(
        new NextRequest(dealsUrl),
        {
          resolveProduct: async () => null,
          resolveVersus: async () => null,
          resolveDeals: async () => ({
            type: 'deals',
            genuineDealCount: 1,
            fakeSaleTrapCount: 0,
            totalOffersAnalyzed: 5,
            totalClustersAnalyzed: 2,
            topDeals: [],
          }),
          rateLimiter: makeFreshLimiter(),
        }
      );
      assert.equal(customPlainRes.status, 200);
      assert.equal(
        customPlainRes.headers.get('cache-control'),
        OG_TRUTH_CARD_CACHE_CONTROL
      );
    });
  });

  describe('GET /api/v1/rate/markdown businesses views', () => {
    it('/businesses keeps public s-maxage when healthy and emits no-store when degraded', async () => {
      setBusinessesTestOverrides({ readClient: makeBusinessClient() });
      const healthyRes = await getMarkdown(
        new NextRequest(
          'https://rate.vn/api/v1/rate/markdown?path=/businesses&locale=en'
        )
      );
      assert.equal(healthyRes.status, 200);
      assert.equal(
        healthyRes.headers.get('cache-control'),
        HEALTHY_MARKDOWN_CACHE_CONTROL
      );

      setBusinessesTestOverrides({
        readClient: makeBusinessClient({ failBusinesses: true }),
      });
      const degradedPrimaryRes = await getMarkdown(
        new NextRequest(
          'https://rate.vn/api/v1/rate/markdown?path=/businesses&locale=en'
        )
      );
      assert.equal(degradedPrimaryRes.status, 200);
      assert.equal(degradedPrimaryRes.headers.get('cache-control'), 'no-store');

      setBusinessesTestOverrides({
        readClient: makeBusinessClient({ failListings: true }),
      });
      const degradedListingsRes = await getMarkdown(
        new NextRequest(
          'https://rate.vn/api/v1/rate/markdown?path=/businesses&locale=en'
        )
      );
      assert.equal(degradedListingsRes.status, 200);
      assert.equal(
        degradedListingsRes.headers.get('cache-control'),
        'no-store'
      );
    });

    it('/businesses/[slug] handles healthy, 404, 503 degraded, and 200 partial-degraded states', async () => {
      setBusinessesTestOverrides({ readClient: makeBusinessClient() });
      const healthyRes = await getMarkdown(
        new NextRequest(
          'https://rate.vn/api/v1/rate/markdown?path=/businesses/cellphones-com-vn&locale=en'
        )
      );
      assert.equal(healthyRes.status, 200);
      assert.equal(
        healthyRes.headers.get('cache-control'),
        HEALTHY_MARKDOWN_CACHE_CONTROL
      );

      const notFoundRes = await getMarkdown(
        new NextRequest(
          'https://rate.vn/api/v1/rate/markdown?path=/businesses/missing-biz&locale=en'
        )
      );
      assert.equal(notFoundRes.status, 404);
      assert.equal(notFoundRes.headers.get('cache-control'), 'no-store');

      setBusinessesTestOverrides({
        readClient: makeBusinessClient({ failBusinesses: true }),
      });
      const degradedPrimaryRes = await getMarkdown(
        new NextRequest(
          'https://rate.vn/api/v1/rate/markdown?path=/businesses/cellphones-com-vn&locale=en'
        )
      );
      assert.equal(degradedPrimaryRes.status, 503);
      assert.equal(degradedPrimaryRes.headers.get('cache-control'), 'no-store');

      setBusinessesTestOverrides({
        readClient: makeBusinessClient({ failListings: true }),
      });
      const degradedListingsRes = await getMarkdown(
        new NextRequest(
          'https://rate.vn/api/v1/rate/markdown?path=/businesses/cellphones-com-vn&locale=en'
        )
      );
      assert.equal(degradedListingsRes.status, 200);
      assert.equal(
        degradedListingsRes.headers.get('cache-control'),
        'no-store'
      );

      setBusinessesTestOverrides({
        readClient: makeBusinessClient({ failOrgListings: true }),
      });
      const degradedOrgRatingRes = await getMarkdown(
        new NextRequest(
          'https://rate.vn/api/v1/rate/markdown?path=/businesses/cellphones-com-vn&locale=en'
        )
      );
      assert.equal(degradedOrgRatingRes.status, 200);
      assert.equal(
        degradedOrgRatingRes.headers.get('cache-control'),
        'no-store'
      );
    });
  });

  describe('GET /api/v1/rate/markdown secondary enrichment degradation', () => {
    it('/leaderboard preserves public s-maxage when healthy and emits no-store when filtered review counts fail', async () => {
      const healthyRes = await getMarkdown(
        new NextRequest(
          'https://rate.vn/api/v1/rate/markdown?path=/leaderboard&cat=smartphones&locale=en'
        )
      );
      assert.equal(healthyRes.status, 200);
      assert.equal(
        healthyRes.headers.get('cache-control'),
        HEALTHY_MARKDOWN_CACHE_CONTROL
      );

      failReviewFlags = true;
      const degradedRes = await getMarkdown(
        new NextRequest(
          'https://rate.vn/api/v1/rate/markdown?path=/leaderboard&cat=smartphones&locale=en'
        )
      );
      assert.equal(degradedRes.status, 200);
      assert.equal(degradedRes.headers.get('cache-control'), 'no-store');
      failReviewFlags = false;

      failItemLinks = true;
      const itemGroupingDegradedRes = await getMarkdown(
        new NextRequest(
          'https://rate.vn/api/v1/rate/markdown?path=/leaderboard&cat=smartphones&locale=en'
        )
      );
      assert.equal(itemGroupingDegradedRes.status, 200);
      assert.equal(
        itemGroupingDegradedRes.headers.get('cache-control'),
        'no-store'
      );
      failItemLinks = false;
    });

    it('/chains and category listings preserve public s-maxage when healthy and emit no-store when item grouping degrades (DOS/Rate#4897)', async () => {
      const chainsUrl =
        'https://rate.vn/api/v1/rate/markdown?path=/chains&locale=en';
      const healthyChainsRes = await getMarkdown(new NextRequest(chainsUrl));
      assert.equal(healthyChainsRes.status, 200);
      assert.equal(
        healthyChainsRes.headers.get('cache-control'),
        HEALTHY_MARKDOWN_CACHE_CONTROL
      );

      failItemLinks = true;
      const degradedChainsRes = await getMarkdown(new NextRequest(chainsUrl));
      assert.equal(degradedChainsRes.status, 200);
      assert.equal(degradedChainsRes.headers.get('cache-control'), 'no-store');
      failItemLinks = false;

      const categoryUrl =
        'https://rate.vn/api/v1/rate/markdown?path=/smartphones&locale=en';
      const healthyCatRes = await getMarkdown(new NextRequest(categoryUrl));
      assert.equal(healthyCatRes.status, 200);
      assert.equal(
        healthyCatRes.headers.get('cache-control'),
        HEALTHY_MARKDOWN_CACHE_CONTROL
      );

      failItemLinks = true;
      const degradedCatRes = await getMarkdown(new NextRequest(categoryUrl));
      assert.equal(degradedCatRes.status, 200);
      assert.equal(degradedCatRes.headers.get('cache-control'), 'no-store');
      failItemLinks = false;
    });

    it('/compare/[a]-vs-[b] preserves public s-maxage when healthy or item-model-off and emits no-store when filtered review counts or item slugs fail', async () => {
      const compareUrl =
        'https://rate.vn/api/v1/rate/markdown?path=/compare/guard-cache-phone-a-vs-guard-cache-phone-b&locale=en';
      const healthyRes = await getMarkdown(new NextRequest(compareUrl));
      assert.equal(healthyRes.status, 200);
      assert.equal(
        healthyRes.headers.get('cache-control'),
        HEALTHY_MARKDOWN_CACHE_CONTROL
      );

      failReviewFlags = true;
      const reviewFlagsDegradedRes = await getMarkdown(
        new NextRequest(compareUrl)
      );
      assert.equal(reviewFlagsDegradedRes.status, 200);
      assert.equal(
        reviewFlagsDegradedRes.headers.get('cache-control'),
        'no-store'
      );
      failReviewFlags = false;

      itemsSlugLookupMode = 'error';
      const itemSlugsDegradedRes = await getMarkdown(
        new NextRequest(compareUrl)
      );
      assert.equal(itemSlugsDegradedRes.status, 200);
      assert.equal(
        itemSlugsDegradedRes.headers.get('cache-control'),
        'no-store'
      );

      itemsSlugLookupMode = 'missing_table';
      const itemModelOffRes = await getMarkdown(new NextRequest(compareUrl));
      assert.equal(itemModelOffRes.status, 200);
      assert.equal(
        itemModelOffRes.headers.get('cache-control'),
        HEALTHY_MARKDOWN_CACHE_CONTROL
      );
      itemsSlugLookupMode = 'ok';
    });

    it('/merchants/[slug] preserves public s-maxage when healthy and emits no-store when item slug lookup fails', async () => {
      const merchantUrl =
        'https://rate.vn/api/v1/rate/markdown?path=/merchants/official-store&locale=en';
      const healthyRes = await getMarkdown(new NextRequest(merchantUrl));
      assert.equal(healthyRes.status, 200);
      assert.equal(
        healthyRes.headers.get('cache-control'),
        HEALTHY_MARKDOWN_CACHE_CONTROL
      );

      itemsSlugLookupMode = 'error';
      const degradedRes = await getMarkdown(new NextRequest(merchantUrl));
      assert.equal(degradedRes.status, 200);
      assert.equal(degradedRes.headers.get('cache-control'), 'no-store');
      itemsSlugLookupMode = 'ok';
    });

    it('/{category}/{slug} preserves public s-maxage when healthy or origin schema is pre-rollout and emits no-store when any secondary enrichment fails', async () => {
      const url =
        'https://rate.vn/api/v1/rate/markdown?path=/smartphones/guard-cache-phone-a&locale=en';

      const healthyRes = await getMarkdown(new NextRequest(url));
      assert.equal(healthyRes.status, 200);
      assert.equal(
        healthyRes.headers.get('cache-control'),
        HEALTHY_MARKDOWN_CACHE_CONTROL
      );

      failReviewAnalysis = true;
      const reviewSummaryDegradedRes = await getMarkdown(new NextRequest(url));
      assert.equal(reviewSummaryDegradedRes.status, 200);
      assert.equal(
        reviewSummaryDegradedRes.headers.get('cache-control'),
        'no-store'
      );
      failReviewAnalysis = false;

      failExpertCitations = true;
      const citationsDegradedRes = await getMarkdown(new NextRequest(url));
      assert.equal(citationsDegradedRes.status, 200);
      assert.equal(
        citationsDegradedRes.headers.get('cache-control'),
        'no-store'
      );
      failExpertCitations = false;

      productIdentifiersMode = 'error';
      const originIdentifiersDegradedRes = await getMarkdown(
        new NextRequest(url)
      );
      assert.equal(originIdentifiersDegradedRes.status, 200);
      assert.equal(
        originIdentifiersDegradedRes.headers.get('cache-control'),
        'no-store'
      );
      productIdentifiersMode = 'ok';

      failOriginProfilesTable = true;
      const originProfilesDegradedRes = await getMarkdown(new NextRequest(url));
      assert.equal(originProfilesDegradedRes.status, 200);
      assert.equal(
        originProfilesDegradedRes.headers.get('cache-control'),
        'no-store'
      );
      failOriginProfilesTable = false;

      productIdentifiersMode = 'missing_table';
      const originPreRolloutRes = await getMarkdown(new NextRequest(url));
      assert.equal(originPreRolloutRes.status, 200);
      assert.equal(
        originPreRolloutRes.headers.get('cache-control'),
        HEALTHY_MARKDOWN_CACHE_CONTROL
      );
      productIdentifiersMode = 'ok';
      resetOriginSchemaCacheForTests();

      failPriceHistory = true;
      const priceHistoryDegradedRes = await getMarkdown(new NextRequest(url));
      assert.equal(priceHistoryDegradedRes.status, 200);
      assert.equal(
        priceHistoryDegradedRes.headers.get('cache-control'),
        'no-store'
      );
      failPriceHistory = false;
    });

    it('/ and /deals preserve public s-maxage when healthy or missing items schema and emit no-store when deal radar degrades (DOS/Rate#4908)', async () => {
      const dealsUrl =
        'https://rate.vn/api/v1/rate/markdown?path=/deals&locale=en';
      const homeUrl = 'https://rate.vn/api/v1/rate/markdown?path=/&locale=en';

      const healthyDealsRes = await getMarkdown(new NextRequest(dealsUrl));
      assert.equal(healthyDealsRes.status, 200);
      assert.equal(
        healthyDealsRes.headers.get('cache-control'),
        HEALTHY_MARKDOWN_CACHE_CONTROL
      );

      failCategories = true;
      const dealsCategoryDegradedRes = await getMarkdown(
        new NextRequest(dealsUrl)
      );
      assert.equal(dealsCategoryDegradedRes.status, 200);
      assert.equal(
        dealsCategoryDegradedRes.headers.get('cache-control'),
        'no-store'
      );
      failCategories = false;

      failItemLinks = true;
      const dealsItemLinksDegradedRes = await getMarkdown(
        new NextRequest(dealsUrl)
      );
      assert.equal(dealsItemLinksDegradedRes.status, 200);
      assert.equal(
        dealsItemLinksDegradedRes.headers.get('cache-control'),
        'no-store'
      );
      failItemLinks = false;

      missingItemLinksSchema = true;
      const dealsMissingSchemaRes = await getMarkdown(
        new NextRequest(dealsUrl)
      );
      assert.equal(dealsMissingSchemaRes.status, 200);
      assert.equal(
        dealsMissingSchemaRes.headers.get('cache-control'),
        HEALTHY_MARKDOWN_CACHE_CONTROL
      );
      missingItemLinksSchema = false;

      const healthyHomeRes = await getMarkdown(new NextRequest(homeUrl));
      assert.equal(healthyHomeRes.status, 200);
      assert.equal(
        healthyHomeRes.headers.get('cache-control'),
        HEALTHY_MARKDOWN_CACHE_CONTROL
      );

      failCategoriesSlugMapOnly = true;
      const homeCategoryDegradedRes = await getMarkdown(
        new NextRequest(homeUrl)
      );
      assert.equal(homeCategoryDegradedRes.status, 200);
      assert.equal(
        homeCategoryDegradedRes.headers.get('cache-control'),
        'no-store'
      );
      failCategoriesSlugMapOnly = false;

      failItemLinks = true;
      const homeItemLinksDegradedRes = await getMarkdown(
        new NextRequest(homeUrl)
      );
      assert.equal(homeItemLinksDegradedRes.status, 200);
      assert.equal(
        homeItemLinksDegradedRes.headers.get('cache-control'),
        'no-store'
      );
      failItemLinks = false;

      missingItemLinksSchema = true;
      const homeMissingSchemaRes = await getMarkdown(new NextRequest(homeUrl));
      assert.equal(homeMissingSchemaRes.status, 200);
      assert.equal(
        homeMissingSchemaRes.headers.get('cache-control'),
        HEALTHY_MARKDOWN_CACHE_CONTROL
      );
      missingItemLinksSchema = false;
    });
  });

  describe('listReviewRequests transient vs missing-schema classification', () => {
    function makeRequestsClient(
      mode: 'healthy' | 'transient_error' | 'transient_throw' | 'missing_table'
    ): ReviewRequestsSchemaClient {
      return {
        from(table: string) {
          if (table === 'review_requests' && mode === 'transient_throw') {
            throw new Error('simulated network disconnect');
          }
          let isHead = false;
          const run = () => {
            if (table === 'review_requests' && !isHead) {
              if (mode === 'transient_error') {
                return Promise.resolve({
                  data: null,
                  error: { code: '57014', message: 'statement timeout' },
                  count: null,
                });
              }
              if (mode === 'missing_table') {
                return Promise.resolve({
                  data: null,
                  error: {
                    code: 'PGRST205',
                    message: 'Could not find the table in schema cache',
                  },
                  count: null,
                });
              }
              return Promise.resolve({
                data: [
                  {
                    id: REQUEST_ID,
                    requester_profile_id: null,
                    item_id: null,
                    requested_title: 'Sony WH-1000XM6',
                    source_url: 'https://shopee.vn/sony-wh-1000xm6',
                    category_slug: 'headphones',
                    question_note: null,
                    bounty_rate: 0,
                    watcher_count: 5,
                    status: 'open',
                    fulfilled_review_id: null,
                    created_at: '2026-12-20T00:00:00.000Z',
                  },
                ],
                error: null,
                count: 1,
              });
            }
            if (table === 'review_requests' && isHead) {
              return Promise.resolve({ data: null, error: null, count: 1 });
            }
            return Promise.resolve({ data: [], error: null, count: 0 });
          };
          const builder: Record<string, unknown> = {
            select(_cols: string, opts?: { head?: boolean }) {
              if (opts?.head) isHead = true;
              return builder;
            },
            eq: () => builder,
            gt: () => builder,
            in: () => builder,
            order: () => builder,
            limit: () => builder,
            maybeSingle: () => run(),
            single: () => run(),
            then: (
              onFulfilled?: (v: unknown) => unknown,
              onRejected?: (e: unknown) => unknown
            ) => run().then(onFulfilled, onRejected),
          };
          return builder as unknown as ReturnType<
            ReviewRequestsSchemaClient['from']
          >;
        },
      };
    }

    it('returns schemaReady: true, degraded: true, primaryReadFailed: true on transient main-query errors and throws', async () => {
      const errResult = await listReviewRequests({
        sort: 'hot',
        client: makeRequestsClient('transient_error'),
      });
      assert.equal(errResult.schemaReady, true);
      assert.equal(errResult.degraded, true);
      assert.equal(errResult.primaryReadFailed, true);
      assert.deepEqual(errResult.requests, []);

      const throwResult = await listReviewRequests({
        sort: 'hot',
        client: makeRequestsClient('transient_throw'),
      });
      assert.equal(throwResult.schemaReady, true);
      assert.equal(throwResult.degraded, true);
      assert.equal(throwResult.primaryReadFailed, true);
      assert.deepEqual(throwResult.requests, []);
    });

    it('preserves schemaReady: false, degraded: true, primaryReadFailed: true on genuine missing-relation errors', async () => {
      const missingResult = await listReviewRequests({
        sort: 'hot',
        client: makeRequestsClient('missing_table'),
      });
      assert.equal(missingResult.schemaReady, false);
      assert.equal(missingResult.degraded, true);
      assert.equal(missingResult.primaryReadFailed, true);
    });

    it('keeps no-store and explicit outage signals on /api/v1/rate/requests and /api/v1/rate/markdown?path=/requests on transient failure and s-maxage when healthy', async () => {
      setReviewRequestsTestOverrides({
        readClient: makeRequestsClient('transient_error'),
      });
      const apiDegraded = await getReviewRequests(
        new NextRequest('https://rate.vn/api/v1/rate/requests?sort=hot')
      );
      assert.equal(apiDegraded.status, 200);
      assert.equal(apiDegraded.headers.get('cache-control'), 'no-store');
      const apiDegradedBody = (await apiDegraded.json()) as {
        schema_ready: boolean;
        degraded: boolean;
        primary_read_failed: boolean;
      };
      assert.equal(apiDegradedBody.schema_ready, true);
      assert.equal(apiDegradedBody.degraded, true);
      assert.equal(apiDegradedBody.primary_read_failed, true);

      const mdDegraded = await getMarkdown(
        new NextRequest(
          'https://rate.vn/api/v1/rate/markdown?path=/requests&locale=en'
        )
      );
      assert.equal(mdDegraded.status, 200);
      assert.equal(mdDegraded.headers.get('cache-control'), 'no-store');
      const mdDegradedText = await mdDegraded.text();
      assert.match(
        mdDegradedText,
        /Review requests feed is currently unavailable/
      );
      assert.doesNotMatch(
        mdDegradedText,
        /No matching community review requests found\./
      );

      setReviewRequestsTestOverrides({
        readClient: makeRequestsClient('healthy'),
      });
      const apiHealthy = await getReviewRequests(
        new NextRequest('https://rate.vn/api/v1/rate/requests?sort=hot')
      );
      assert.equal(apiHealthy.status, 200);
      assert.equal(
        apiHealthy.headers.get('cache-control'),
        HEALTHY_REQUESTS_CACHE_CONTROL
      );
      const apiHealthyBody = (await apiHealthy.json()) as {
        schema_ready: boolean;
        degraded: boolean;
        primary_read_failed: boolean;
      };
      assert.equal(apiHealthyBody.schema_ready, true);
      assert.equal(apiHealthyBody.degraded, false);
      assert.equal(apiHealthyBody.primary_read_failed, false);

      const mdHealthy = await getMarkdown(
        new NextRequest(
          'https://rate.vn/api/v1/rate/markdown?path=/requests&locale=en'
        )
      );
      assert.equal(mdHealthy.status, 200);
      assert.equal(
        mdHealthy.headers.get('cache-control'),
        HEALTHY_MARKDOWN_CACHE_CONTROL
      );
    });
  });
});
