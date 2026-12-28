import assert from 'node:assert/strict';
import Module from 'node:module';
import { describe, it } from 'node:test';
import { NextRequest } from 'next/server';
import * as realSharedRules from '@repo/shared-data/rules';
import * as realServerRate from '@/server/rate';
import * as realBusinesses from '@/server/rate/businesses';
import * as realComboCart from '@/server/rate/combo-cart';
import * as realDeals from '@/server/rate/deals';
import * as realItemApi from '@/server/rate/item-api';
import * as realItemCompare from '@/server/rate/item-compare';
import * as realItemDirectory from '@/server/rate/item-directory';
import * as realReviewRequests from '@/server/rate/review-requests';
import * as realReviewerProfiles from '@/server/rate/reviewer-profiles';
import * as realOriginProfile from '@/lib/product-origin-profile';
import {
  DATA_FRESHNESS_HEADER,
  DATA_FRESHNESS_UNKNOWN,
} from '@/server/rate/agent-telemetry';
import type * as ComboCartRouteModule from '../combo-cart/route';
import type * as LeaderboardRouteModule from '../leaderboard/route';
import type * as MarkdownRouteModule from '../markdown/route';

function isoHoursAgo(hours: number): string {
  return new Date(Date.now() - hours * 60 * 60 * 1000).toISOString();
}

function isoDaysAgo(days: number): string {
  return new Date(Date.now() - days * 24 * 60 * 60 * 1000).toISOString();
}

const PRODUCT_ID = '44444444-4444-4444-8444-444444446184';
const PRODUCT_ID_B = '55555555-5555-4555-8555-555555556184';

function withPatchedModules<T>(
  routeRelPath: string,
  mocks: Record<string, unknown>,
  fn: (route: T) => Promise<void>
): Promise<void> {
  const modInternals = Module as unknown as {
    _load: (
      request: string,
      parent: NodeModule | null,
      isMain: boolean
    ) => unknown;
  };
  const origLoad = modInternals._load;
  const routePath = require.resolve(routeRelPath);
  const prevEntry = require.cache[routePath];
  delete require.cache[routePath];

  modInternals._load = function patchedLoad(
    req: string,
    parent: NodeModule | null,
    isMain: boolean
  ): unknown {
    if (Object.hasOwn(mocks, req)) {
      return mocks[req];
    }
    return origLoad.call(this, req, parent, isMain);
  };

  return (async () => {
    try {
      const isolated = require(routePath) as T;
      await fn(isolated);
    } finally {
      modInternals._load = origLoad;
      if (prevEntry) {
        require.cache[routePath] = prevEntry;
      } else {
        delete require.cache[routePath];
      }
    }
  })();
}

function makeProduct(
  overrides: Record<string, unknown> = {}
): Record<string, unknown> {
  return {
    id: PRODUCT_ID,
    slug: 'alpha-phone-128gb',
    name: 'Alpha Phone 128GB',
    brand: 'Alpha',
    model: 'Alpha Phone',
    status: 'published',
    rating_score: 4.7,
    user_rating_weighted: 4.7,
    average_rating: 4.7,
    expert_rating: 9.0,
    total_reviews: 20,
    authentic_review_count: 20,
    min_price: 15_000_000,
    max_price: 16_000_000,
    merchant_count: 2,
    updated_at: isoDaysAgo(40),
    metadata: { category_slug: 'smartphones' },
    specifications: { category_slug: 'smartphones' },
    key_specs: {},
    images: [],
    ...overrides,
  };
}

function makeOffer(
  overrides: Record<string, unknown> = {}
): Record<string, unknown> {
  return {
    id: 'offer-valid-1',
    platform: 'shopee',
    title: 'Alpha Phone 128GB New Seal',
    url: 'https://shopee.vn/product/1/1',
    price_current: 15_000_000,
    price_original: 16_000_000,
    availability: 'in_stock',
    observed_at: isoHoursAgo(4),
    merchant: {
      id: 'm-1',
      name: 'Alpha Mall',
      platform: 'shopee',
      is_official: true,
      risk_score: 5,
    },
    ...overrides,
  };
}

let ipCounter = 1;
function nextTestIp(): string {
  ipCounter += 1;
  return `198.51.204.${ipCounter}`;
}

function makeMarkdownReq(path: string, extraQuery = ''): NextRequest {
  const qs = `path=${encodeURIComponent(path)}${extraQuery ? `&${extraQuery}` : ''}`;
  return new NextRequest(`https://rate.vn/api/v1/rate/markdown?${qs}`, {
    headers: { 'x-forwarded-for': nextTestIp() },
  });
}

describe('Wave 204 freshness header accuracy (DOS/Rate#6184)', () => {
  describe('leaderboard route offer filtering', () => {
    it('excludes stale, discontinued, out-of-stock, non-new, and outlier offers from X-Rate-Data-Freshness', async () => {
      const masterUpdated = isoDaysAgo(40);
      const staleIso = isoDaysAgo(20);
      const validOfferIso = isoHoursAgo(6);
      const excludedNewerIso = isoHoursAgo(1);
      const products = [makeProduct({ updated_at: masterUpdated })];

      const offerScenarios: Array<{
        name: string;
        offers: unknown[];
        expected: string;
      }> = [
        {
          name: 'stale offer newer than master updated_at is ignored',
          offers: [
            makeOffer({
              id: 'stale-offer',
              observed_at: staleIso,
              price_current: 15_000_000,
            }),
          ],
          expected: masterUpdated,
        },
        {
          name: 'discontinued offer with newest timestamp is ignored',
          offers: [
            makeOffer({
              id: 'valid-a',
              observed_at: validOfferIso,
              price_current: 15_000_000,
            }),
            makeOffer({
              id: 'disc-b',
              availability: 'discontinued',
              observed_at: excludedNewerIso,
              price_current: 15_200_000,
            }),
          ],
          expected: validOfferIso,
        },
        {
          name: 'out_of_stock offer with newest timestamp is ignored',
          offers: [
            makeOffer({
              id: 'valid-a',
              observed_at: validOfferIso,
              price_current: 15_000_000,
            }),
            makeOffer({
              id: 'oos-b',
              availability: 'out_of_stock',
              observed_at: excludedNewerIso,
              price_current: 15_200_000,
            }),
          ],
          expected: validOfferIso,
        },
        {
          name: 'non-new offer with newest timestamp is ignored',
          offers: [
            makeOffer({
              id: 'valid-a',
              observed_at: validOfferIso,
              price_current: 15_000_000,
            }),
            makeOffer({
              id: 'used-b',
              title: 'Alpha Phone 128GB like new 99%',
              observed_at: excludedNewerIso,
              price_current: 14_500_000,
            }),
          ],
          expected: validOfferIso,
        },
        {
          name: 'implausibly low outlier bait offer with newest timestamp is ignored',
          offers: [
            makeOffer({
              id: 'valid-a',
              observed_at: validOfferIso,
              price_current: 15_000_000,
            }),
            makeOffer({
              id: 'valid-b',
              observed_at: isoHoursAgo(8),
              price_current: 15_500_000,
            }),
            makeOffer({
              id: 'bait-outlier',
              title: 'Alpha Phone 128GB',
              observed_at: excludedNewerIso,
              price_current: 100_000,
            }),
          ],
          expected: validOfferIso,
        },
        {
          name: 'all offers filtered out falls back to master updated_at',
          offers: [
            makeOffer({
              id: 'disc-only',
              availability: 'discontinued',
              observed_at: excludedNewerIso,
            }),
            makeOffer({
              id: 'used-only',
              title: 'Alpha Phone 128GB máy cũ',
              observed_at: excludedNewerIso,
            }),
          ],
          expected: masterUpdated,
        },
      ];

      let currentOffers: unknown[] = [];

      await withPatchedModules<typeof LeaderboardRouteModule>(
        '../leaderboard/route',
        {
          '@/server/rate': {
            ...realServerRate,
            getCachedMasterProducts: async () => products,
            getCachedFilteredReviewCountsByMaster: async () => ({}),
            getMasterProductOffersBatch: async () =>
              new Map([[PRODUCT_ID, currentOffers]]),
          },
        },
        async (route) => {
          for (const scenario of offerScenarios) {
            currentOffers = scenario.offers;
            const res = await route.GET(
              new NextRequest(
                'https://rate.vn/api/v1/rate/leaderboard?category=smartphones&limit=5'
              )
            );
            assert.equal(res.status, 200, scenario.name);
            assert.equal(
              res.headers.get(DATA_FRESHNESS_HEADER),
              scenario.expected,
              scenario.name
            );
          }
        }
      );
    });

    it('degrades safely to HTTP 200 on malformed offers, throwing getters, non-Map batch, and throwing plausibleOffers', async () => {
      const masterUpdated = isoDaysAgo(10);
      const validOfferIso = isoHoursAgo(3);
      const throwingOffer = {};
      Object.defineProperty(throwingOffer, 'availability', {
        enumerable: true,
        get() {
          throw new Error('availability boom');
        },
      });
      Object.defineProperty(throwingOffer, 'observed_at', {
        enumerable: true,
        get() {
          return isoHoursAgo(1);
        },
      });

      const throwingTitleOffer = makeOffer({
        id: 'throwing-title',
        observed_at: isoHoursAgo(1),
      });
      Object.defineProperty(throwingTitleOffer, 'title', {
        enumerable: true,
        get() {
          throw new Error('title boom');
        },
      });

      const sparseOffers: unknown[] = [];
      sparseOffers[2] = makeOffer({
        id: 'sparse-valid',
        observed_at: validOfferIso,
        price_current: 15_000_000,
      });
      sparseOffers[5] = makeOffer({
        id: 'sparse-disc',
        availability: 'discontinued',
        observed_at: isoHoursAgo(1),
        price_current: 15_200_000,
      });
      let batchResult: unknown = new Map([
        [
          PRODUCT_ID,
          [
            null,
            'bad',
            throwingOffer,
            throwingTitleOffer,
            makeOffer({ observed_at: validOfferIso }),
          ],
        ],
      ]);

      await withPatchedModules<typeof LeaderboardRouteModule>(
        '../leaderboard/route',
        {
          '@/server/rate': {
            ...realServerRate,
            getCachedMasterProducts: async () => [
              makeProduct({ updated_at: masterUpdated }),
            ],
            getCachedFilteredReviewCountsByMaster: async () => ({}),
            getMasterProductOffersBatch: async () => batchResult,
          },
        },
        async (route) => {
          const resMalformed = await route.GET(
            new NextRequest(
              'https://rate.vn/api/v1/rate/leaderboard?category=smartphones&limit=5'
            )
          );
          assert.equal(resMalformed.status, 200);
          assert.equal(
            resMalformed.headers.get(DATA_FRESHNESS_HEADER),
            validOfferIso
          );

          // Sparse offer array excludes holes and discontinued entries cleanly.
          batchResult = new Map([[PRODUCT_ID, sparseOffers]]);
          const resSparse = await route.GET(
            new NextRequest(
              'https://rate.vn/api/v1/rate/leaderboard?category=smartphones&limit=5'
            )
          );
          assert.equal(resSparse.status, 200);
          assert.equal(
            resSparse.headers.get(DATA_FRESHNESS_HEADER),
            validOfferIso
          );

          // Non-Map return degrades safely to master updated_at.
          batchResult = { notAMap: true };
          const resNonMap = await route.GET(
            new NextRequest(
              'https://rate.vn/api/v1/rate/leaderboard?category=smartphones&limit=5'
            )
          );
          assert.equal(resNonMap.status, 200);
          assert.equal(
            resNonMap.headers.get(DATA_FRESHNESS_HEADER),
            masterUpdated
          );
        }
      );

      // Throwing plausibleOffers degrades safely to master updated_at without leaking bait timestamps.
      await withPatchedModules<typeof LeaderboardRouteModule>(
        '../leaderboard/route',
        {
          '@repo/shared-data/rules': {
            ...realSharedRules,
            plausibleOffers: () => {
              throw new Error('plausibleOffers boom');
            },
          },
          '@/server/rate': {
            ...realServerRate,
            getCachedMasterProducts: async () => [
              makeProduct({ updated_at: masterUpdated }),
            ],
            getCachedFilteredReviewCountsByMaster: async () => ({}),
            getMasterProductOffersBatch: async () =>
              new Map([
                [PRODUCT_ID, [makeOffer({ observed_at: isoHoursAgo(1) })]],
              ]),
          },
        },
        async (route) => {
          const res = await route.GET(
            new NextRequest(
              'https://rate.vn/api/v1/rate/leaderboard?category=smartphones&limit=5'
            )
          );
          assert.equal(res.status, 200);
          assert.equal(res.headers.get(DATA_FRESHNESS_HEADER), masterUpdated);
        }
      );
    });

    it('returns unknown when neither products nor filtered offers have valid timestamps', async () => {
      await withPatchedModules<typeof LeaderboardRouteModule>(
        '../leaderboard/route',
        {
          '@/server/rate': {
            ...realServerRate,
            getCachedMasterProducts: async () => [
              makeProduct({ updated_at: null }),
            ],
            getCachedFilteredReviewCountsByMaster: async () => ({}),
            getMasterProductOffersBatch: async () =>
              new Map([
                [
                  PRODUCT_ID,
                  [
                    makeOffer({
                      availability: 'out_of_stock',
                      observed_at: isoHoursAgo(2),
                    }),
                  ],
                ],
              ]),
          },
        },
        async (route) => {
          const res = await route.GET(
            new NextRequest(
              'https://rate.vn/api/v1/rate/leaderboard?category=smartphones&limit=5'
            )
          );
          assert.equal(res.status, 200);
          assert.equal(
            res.headers.get(DATA_FRESHNESS_HEADER),
            DATA_FRESHNESS_UNKNOWN
          );
        }
      );
    });
  });

  describe('markdown route X-Rate-Data-Freshness threading', () => {
    it('threads real loader timestamps across healthy branches and falls back to unknown when absent or errored', async () => {
      const productUpdatedIso = isoDaysAgo(10);
      const productBUpdatedIso = isoHoursAgo(12);
      const dealObservedIso = isoHoursAgo(5);
      const comboOfferIso = isoHoursAgo(3);
      const comboMasterIso = isoDaysAgo(5);
      const businessUpdatedIso = isoHoursAgo(7);
      const businessListingIso = isoHoursAgo(2);
      const merchantUpdatedIso = isoHoursAgo(9);
      const merchantListingIso = isoHoursAgo(4);
      const requestCreatedIso = isoHoursAgo(11);
      const reviewerPublishedIso = isoHoursAgo(8);
      const validOfferIso = isoHoursAgo(3);
      const excludedOfferIso = isoHoursAgo(1);
      const chainUpdatedIso = isoHoursAgo(14);

      let statsImpl: () => Promise<unknown> = async () => ({
        masterProductsCount: 1,
        listingsCount: 2,
        merchantsCount: 1,
        priceObservationsCount: 10,
        totalReviewsCount: 5,
        authenticReviewsCount: 4,
        filteredSeedingCount: 1,
        authenticRatioPct: 80,
        categoriesWithCounts: [
          {
            slug: 'smartphones',
            name: 'Smartphones',
            productCount: 1,
            routeHref: '/smartphones',
          },
        ],
        recentReviewsSample: [],
      });

      let radarImpl: () => Promise<unknown> = async () => ({
        degraded: false,
        categoryMapDegraded: false,
        itemLinksDegraded: false,
        radar: {
          generatedAt: new Date().toISOString(),
          categoryFilter: 'all',
          totalClustersAnalyzed: 1,
          totalOffersAnalyzed: 2,
          totalMerchantsAnalyzed: 2,
          genuineDeals: [
            {
              id: 'deal-1',
              verdict: 'genuine_deal',
              verdictBadgeVi: 'Deal tot',
              productSlug: 'alpha-phone-128gb',
              productName: 'Alpha Phone 128GB',
              brand: 'Alpha',
              categorySlug: 'smartphones',
              productHref: '/smartphones/alpha-phone-128gb',
              imageUrl: null,
              platform: 'shopee',
              merchantId: 'm-1',
              merchantName: 'Alpha Mall',
              isOfficialMall: true,
              merchantRiskScore: 5,
              offerUrl: 'https://shopee.vn/product/1/1',
              priceCurrent: 14_000_000,
              priceOriginal: 16_000_000,
              marketMedianPrice: 15_500_000,
              marketMinPrice: 14_000_000,
              marketMaxPrice: 16_000_000,
              savingsVsMedianVnd: 1_500_000,
              savingsVsMedianPct: 9.7,
              marketOfferCount: 3,
              claimedDiscountPct: 12.5,
              fakeMarkupPct: 0,
              jreviewsScore10: 9.0,
              explanationVi: 'Below market median.',
              observed_at: dealObservedIso,
            },
          ],
          fakeSaleTraps: [
            {
              id: 'trap-1',
              verdict: 'fake_sale',
              verdictBadgeVi: 'Giam ao',
              productSlug: 'alpha-phone-128gb',
              productName: 'Alpha Phone 128GB',
              brand: 'Alpha',
              categorySlug: 'smartphones',
              productHref: '/smartphones/alpha-phone-128gb',
              imageUrl: null,
              platform: 'shopee',
              merchantId: 'm-2',
              merchantName: 'Trap Shop',
              isOfficialMall: false,
              merchantRiskScore: 50,
              offerUrl: 'https://shopee.vn/product/2/2',
              priceCurrent: 15_900_000,
              priceOriginal: 20_000_000,
              marketMedianPrice: 15_500_000,
              marketMinPrice: 14_000_000,
              marketMaxPrice: 16_000_000,
              savingsVsMedianVnd: 0,
              savingsVsMedianPct: 0,
              marketOfferCount: 3,
              claimedDiscountPct: 20,
              fakeMarkupPct: 25,
              jreviewsScore10: 9.0,
              explanationVi: 'Inflated original price.',
              observed_at: excludedOfferIso,
            },
          ],
          priceSpreadLeaders: [],
        },
      });

      let comboImpl: () => Promise<unknown> = async () => ({
        ok: true,
        degraded: false,
        offerObservedAtByAllocationKey: {
          'alpha-phone::selected-1': comboOfferIso,
          'alpha-phone::unselected-newer': excludedOfferIso,
        },
        itemOfferPriceObservedAtBySlug: {
          'alpha-phone': excludedOfferIso,
        },
        masterUpdatedAtById: {
          [PRODUCT_ID]: comboMasterIso,
        },
        data: {
          items: [
            {
              requestedSlug: 'alpha-phone',
              resolvedSlug: 'alpha-phone-128gb',
              itemSlug: 'alpha-phone',
              productHref: '/smartphones/alpha-phone',
              found: true,
            },
          ],
          missingSlugs: [],
          uncoveredSlugs: [],
          singleStoreBest: {
            allocations: [{ itemSlug: 'alpha-phone', offerId: 'selected-1' }],
          },
          multiStoreOptimal: null,
          savingsVsSingleStoreVnd: 0,
          merchantBadges: [],
        },
      });

      let businessesImpl: () => Promise<unknown> = async () => ({
        businesses: [
          {
            id: 'biz-1',
            slug: 'fptshop-com-vn',
            name: 'FPT Shop',
            legal_name: 'FPT Retail JSC',
            primary_type: 'seller',
            business_roles: ['seller'],
            country_code: 'VN',
            website_url: 'https://fptshop.com.vn',
            primary_domain: 'fptshop.com.vn',
            additional_domains: [],
            logo_url: null,
            description: 'Verified retailer.',
            verification_status: 'verified',
            domain_verified_at: businessUpdatedIso,
            verified_at: businessUpdatedIso,
            approved_listing_count: 1,
            created_at: productUpdatedIso,
            updated_at: businessUpdatedIso,
          },
        ],
        total: 1,
        degraded: false,
      });

      let requestsImpl: () => Promise<unknown> = async () => ({
        ok: true,
        sort: 'newest',
        requests: [
          {
            id: 'req-1',
            requester_profile_id: null,
            item_id: null,
            requested_title: 'Alpha Phone 128GB',
            source_url: null,
            source_hostname: null,
            category_slug: 'smartphones',
            question_note: 'Battery life check',
            bounty_rate: 0,
            watcher_count: 2,
            status: 'open',
            fulfilled_review_id: null,
            created_at: requestCreatedIso,
          },
        ],
        totalOpenCount: 1,
        topRespondents: [],
        schemaReady: true,
        degraded: false,
        primaryReadFailed: false,
      });

      const productA = makeProduct({ updated_at: productUpdatedIso });
      const productB = makeProduct({
        id: PRODUCT_ID_B,
        slug: 'beta-phone-256gb',
        name: 'Beta Phone 256GB',
        model: 'Beta Phone',
        updated_at: productBUpdatedIso,
      });

      await withPatchedModules<typeof MarkdownRouteModule>(
        '../markdown/route',
        {
          '@/server/rate': {
            ...realServerRate,
            getCachedRatePlatformStats: () => statsImpl(),
            getCachedMasterProducts: async (opts?: {
              categorySlug?: string;
            }) =>
              opts?.categorySlug === 'chains'
                ? [
                    makeProduct({
                      slug: 'alpha-chain',
                      name: 'Alpha Chain',
                      entity_type: 'place',
                      updated_at: chainUpdatedIso,
                      metadata: { category_slug: 'chains' },
                      specifications: { category_slug: 'chains' },
                    }),
                  ]
                : [productA],
            getCachedChainSectorFacets: async () => [],
            getCachedChainBranchCountsBatch: async () => ({}),
            getCachedFilteredReviewCountsByMaster: async () => ({}),
            getCachedMerchantsList: async () => [
              {
                id: 'm-1',
                slug: 'alpha-mall',
                name: 'Alpha Mall',
                platform: 'shopee',
                is_official: true,
                trust_score: 95,
                risk_score: 5,
                total_products: 10,
                updated_at: merchantUpdatedIso,
              },
            ],
            getCachedMerchantProfileById: async () => ({
              id: 'm-1',
              slug: 'alpha-mall',
              name: 'Alpha Mall',
              platform: 'shopee',
              is_official: true,
              trust_score: 95,
              risk_score: 5,
              total_products: 1,
              updated_at: merchantUpdatedIso,
              listings: [
                {
                  id: 'list-1',
                  title: 'Alpha Phone 128GB',
                  price_current: 15_000_000,
                  price_original: 16_000_000,
                  url: 'https://shopee.vn/product/1/1',
                  observed_at: merchantListingIso,
                  master_product: productA,
                },
              ],
            }),
            getCachedCompareMasterProducts: async () => [productA, productB],
            getCachedMasterProductBySlug: async () => productA,
            getCachedMasterProductOffers: async () => [
              makeOffer({
                id: 'valid-offer',
                observed_at: validOfferIso,
                price_current: 15_000_000,
              }),
              makeOffer({
                id: 'valid-offer-2',
                observed_at: isoHoursAgo(5),
                price_current: 15_500_000,
              }),
              makeOffer({
                id: 'disc-offer',
                availability: 'discontinued',
                observed_at: excludedOfferIso,
                price_current: 15_200_000,
              }),
              makeOffer({
                id: 'non-new-offer',
                title: 'Alpha Phone 128GB like new 99%',
                observed_at: excludedOfferIso,
                price_current: 14_000_000,
              }),
              makeOffer({
                id: 'bait-offer',
                observed_at: excludedOfferIso,
                price_current: 99_000,
              }),
            ],
            getCachedMasterProductPriceHistory: async () => null,
            getCachedMasterProductReviewSummary: async () => null,
            getCachedMasterProductExpertCitations: async () => [],
          },
          '@/server/rate/deals': {
            ...realDeals,
            getCrossPlatformDealRadarWithStatus: () => radarImpl(),
          },
          '@/server/rate/combo-cart': {
            ...realComboCart,
            executeComboCartOptimization: () => comboImpl(),
          },
          '@/server/rate/businesses': {
            ...realBusinesses,
            listPublicBusinesses: () => businessesImpl(),
            getPublicBusinessDetailResult: async () => ({
              status: 'ok',
              degraded: false,
              detail: {
                business: {
                  id: 'biz-1',
                  slug: 'fptshop-com-vn',
                  name: 'FPT Shop',
                  legal_name: 'FPT Retail JSC',
                  primary_type: 'seller',
                  business_roles: ['seller'],
                  country_code: 'VN',
                  website_url: 'https://fptshop.com.vn',
                  primary_domain: 'fptshop.com.vn',
                  additional_domains: [],
                  logo_url: null,
                  description: 'Verified retailer.',
                  verification_status: 'verified',
                  domain_verified_at: businessUpdatedIso,
                  verified_at: businessUpdatedIso,
                  approved_listing_count: 1,
                  created_at: productUpdatedIso,
                  updated_at: businessUpdatedIso,
                },
                listings: [
                  {
                    id: 'bl-1',
                    business_id: 'biz-1',
                    item_id: null,
                    master_product_id: PRODUCT_ID,
                    merchant_id: 'm-1',
                    listing_kind: 'product',
                    relationship_role: 'authorized_reseller',
                    title: 'Alpha Phone 128GB',
                    category_slug: 'smartphones',
                    summary: null,
                    website_url: 'https://fptshop.com.vn',
                    address: null,
                    province: null,
                    price_vnd: 15_000_000,
                    status: 'approved',
                    created_at: productUpdatedIso,
                    updated_at: businessListingIso,
                  },
                ],
              },
            }),
            getPublicBusinessOrganizationRatingResult: async () => ({
              rating: null,
              degraded: false,
            }),
          },
          '@/server/rate/review-requests': {
            ...realReviewRequests,
            listReviewRequests: () => requestsImpl(),
          },
          '@/server/rate/reviewer-profiles': {
            ...realReviewerProfiles,
            getPublicReviewerProfile: async () => ({
              id: 'rev-1',
              slug: 'alice-reviewer',
              displayName: 'Alice Reviewer',
              avatarUrl: null,
              bio: 'Hardware reviewer',
              profileKind: 'member',
              identityLevel: 2,
              identityLevelKey: 'verified',
              trustXp: 1200,
              level: 3,
              rankTier: 'silver',
              rankProgress: {
                currentTier: 'silver',
                nextTier: 'gold',
                xpInTier: 200,
                xpToNext: 500,
                progressPct: 40,
              },
              reviewWeightVerified: 1.5,
              reviewWeightStandard: 1.0,
              createdAt: productUpdatedIso,
              memberStats: {
                realReviews: 1,
                verifiedOrders: 1,
                helpfulVotes: 2,
                extensionPrices: 0,
              },
              xpBreakdown: {
                verifiedReviews: 1000,
                extensionPrices: 0,
                helpfulVotes: 200,
                spamReports: 0,
              },
              achievements: [],
              recentReviews: [],
              expertSource: null,
              recentExpertScores: [
                {
                  id: 'es-1',
                  targetTitle: 'Alpha Phone 128GB',
                  targetHref: '/smartphones/alpha-phone-128gb',
                  sourceUrl: 'https://example.com/review',
                  sourceDomain: 'example.com',
                  score10: 9.0,
                  testedVariantNote: null,
                  publishedAt: reviewerPublishedIso,
                },
              ],
            }),
          },
          '@/server/rate/item-directory': {
            ...realItemDirectory,
            groupCatalogRowsByItemWithStatus: async (rows: unknown[]) => ({
              rows,
              degraded: false,
            }),
            getItemSlugsForResult: async () => ({
              slugs: null,
              degraded: false,
            }),
            whenItemModel: async () => null,
          },
          '@/server/rate/item-compare': {
            ...realItemCompare,
            resolveVersusPlan: async () => null,
          },
          '@/server/rate/item-api': {
            ...realItemApi,
            resolveApiItemContext: async () => null,
          },
          '@/lib/product-origin-profile': {
            ...realOriginProfile,
            getProductOriginProfileResult: async () => ({
              profile: null,
              degraded: false,
            }),
          },
        },
        async (route) => {
          const cases: Array<{
            name: string;
            req: NextRequest;
            expectedFreshness: string;
          }> = [
            {
              name: '/developers static route stays unknown',
              req: makeMarkdownReq('/developers', 'locale=en'),
              expectedFreshness: DATA_FRESHNESS_UNKNOWN,
            },
            {
              name: '/categories without review timestamps stays unknown',
              req: makeMarkdownReq('/categories', 'locale=en'),
              expectedFreshness: DATA_FRESHNESS_UNKNOWN,
            },
            {
              name: '/chains threads chain updated_at',
              req: makeMarkdownReq('/chains', 'locale=en'),
              expectedFreshness: chainUpdatedIso,
            },
            {
              name: '/ home threads real radar deal observed_at',
              req: makeMarkdownReq('/', 'locale=en'),
              expectedFreshness: dealObservedIso,
            },
            {
              name: '/deals threads deal observed_at and ignores generatedAt',
              req: makeMarkdownReq('/deals', 'locale=en'),
              expectedFreshness: excludedOfferIso,
            },
            {
              name: '/combo-cart with items threads selected allocation observed_at only',
              req: makeMarkdownReq(
                '/combo-cart',
                'items=alpha-phone,beta-buds&locale=en'
              ),
              expectedFreshness: comboOfferIso,
            },
            {
              name: '/leaderboard threads newest product updated_at',
              req: makeMarkdownReq('/leaderboard', 'cat=smartphones&locale=en'),
              expectedFreshness: productUpdatedIso,
            },
            {
              name: '/businesses threads business updated_at',
              req: makeMarkdownReq('/businesses', 'locale=en'),
              expectedFreshness: businessUpdatedIso,
            },
            {
              name: '/businesses/<slug> threads newest listing updated_at',
              req: makeMarkdownReq('/businesses/fptshop-com-vn', 'locale=en'),
              expectedFreshness: businessListingIso,
            },
            {
              name: '/requests threads newest created_at when healthy',
              req: makeMarkdownReq('/requests', 'locale=en'),
              expectedFreshness: requestCreatedIso,
            },
            {
              name: '/reviewers/<slug> threads newest expert score publishedAt',
              req: makeMarkdownReq('/reviewers/alice-reviewer', 'locale=en'),
              expectedFreshness: reviewerPublishedIso,
            },
            {
              name: '/merchants threads newest merchant updated_at',
              req: makeMarkdownReq('/merchants', 'locale=en'),
              expectedFreshness: merchantUpdatedIso,
            },
            {
              name: '/merchants/<slug> threads newest listing observed_at',
              req: makeMarkdownReq('/merchants/alpha-mall', 'locale=en'),
              expectedFreshness: merchantListingIso,
            },
            {
              name: '/compare/<a>-vs-<b> threads newest compared product updated_at',
              req: makeMarkdownReq(
                '/compare/alpha-phone-128gb-vs-beta-phone-256gb',
                'locale=en'
              ),
              expectedFreshness: productBUpdatedIso,
            },
            {
              name: '/<category> threads newest category product updated_at',
              req: makeMarkdownReq('/smartphones', 'locale=en'),
              expectedFreshness: productUpdatedIso,
            },
            {
              name: '/<category>/<slug> excludes discontinued/non-new/outlier offers',
              req: makeMarkdownReq(
                '/smartphones/alpha-phone-128gb',
                'locale=en'
              ),
              expectedFreshness: validOfferIso,
            },
          ];

          for (const tc of cases) {
            const res = await route.GET(tc.req);
            assert.equal(res.status, 200, tc.name);
            assert.equal(
              res.headers.get(DATA_FRESHNESS_HEADER),
              tc.expectedFreshness,
              tc.name
            );
          }

          // Combo-cart falls back to masterUpdatedAtById when offer map is empty.
          comboImpl = async () => ({
            ok: true,
            degraded: false,
            itemOfferPriceObservedAtBySlug: {},
            masterUpdatedAtById: {
              [PRODUCT_ID]: comboMasterIso,
            },
            data: {
              items: [],
              missingSlugs: [],
              uncoveredSlugs: [],
              singleStoreBest: null,
              multiStoreOptimal: null,
              savingsVsSingleStoreVnd: 0,
              merchantBadges: [],
            },
          });
          const resComboMaster = await route.GET(
            makeMarkdownReq(
              '/combo-cart',
              'items=alpha-phone,beta-buds&locale=en'
            )
          );
          assert.equal(resComboMaster.status, 200);
          assert.equal(
            resComboMaster.headers.get(DATA_FRESHNESS_HEADER),
            comboMasterIso
          );

          // Home returns unknown when radar loader rejects (degraded).
          radarImpl = async () => {
            throw new Error('radar offline');
          };
          const resHomeDegraded = await route.GET(
            makeMarkdownReq('/', 'locale=en')
          );
          assert.equal(resHomeDegraded.status, 200);
          assert.equal(
            resHomeDegraded.headers.get(DATA_FRESHNESS_HEADER),
            DATA_FRESHNESS_UNKNOWN
          );

          // Requests returns unknown on primaryReadFailed.
          requestsImpl = async () => ({
            ok: true,
            sort: 'newest',
            requests: [
              {
                id: 'req-stale',
                requester_profile_id: null,
                item_id: null,
                requested_title: 'Alpha Phone',
                source_url: null,
                source_hostname: null,
                category_slug: 'smartphones',
                question_note: null,
                bounty_rate: 0,
                watcher_count: 0,
                status: 'open',
                fulfilled_review_id: null,
                created_at: requestCreatedIso,
              },
            ],
            totalOpenCount: 1,
            topRespondents: [],
            schemaReady: true,
            degraded: true,
            primaryReadFailed: true,
          });
          const resReqFailed = await route.GET(
            makeMarkdownReq('/requests', 'locale=en')
          );
          assert.equal(resReqFailed.status, 200);
          assert.equal(
            resReqFailed.headers.get(DATA_FRESHNESS_HEADER),
            DATA_FRESHNESS_UNKNOWN
          );

          // Businesses empty list returns unknown.
          businessesImpl = async () => ({
            businesses: [],
            total: 0,
            degraded: false,
          });
          const resBizEmpty = await route.GET(
            makeMarkdownReq('/businesses', 'locale=en')
          );
          assert.equal(resBizEmpty.status, 200);
          assert.equal(
            resBizEmpty.headers.get(DATA_FRESHNESS_HEADER),
            DATA_FRESHNESS_UNKNOWN
          );

          // Categories with null stats returns unknown.
          statsImpl = async () => null;
          const resCatNull = await route.GET(
            makeMarkdownReq('/categories', 'locale=en')
          );
          assert.equal(resCatNull.status, 200);
          assert.equal(
            resCatNull.headers.get(DATA_FRESHNESS_HEADER),
            DATA_FRESHNESS_UNKNOWN
          );
        }
      );
    });
  });

  describe('combo-cart route selected allocation freshness', () => {
    it('uses selected plan allocations only, ignoring unselected newer offers and itemOfferPriceObservedAtBySlug', async () => {
      const selectedDec26 = '2026-12-26T10:00:00.000Z';
      const unselectedDec27 = '2026-12-27T18:00:00.000Z';
      const masterDec20 = '2026-12-20T09:00:00.000Z';
      const altDec26Later = '2026-12-26T15:30:00.000Z';

      let comboResult: Record<string, unknown> = {
        ok: true,
        degraded: false,
        offerObservedAtByAllocationKey: {
          'alpha-phone::cheap-selected': selectedDec26,
          'beta-buds::cheap-selected': selectedDec26,
          'alpha-phone::expensive-unselected': unselectedDec27,
        },
        itemOfferPriceObservedAtBySlug: {
          'alpha-phone': unselectedDec27,
          'beta-buds': selectedDec26,
        },
        masterUpdatedAtById: {
          [PRODUCT_ID]: masterDec20,
        },
        data: {
          items: [],
          missingSlugs: [],
          uncoveredSlugs: [],
          singleStoreBest: {
            allocations: [
              { itemSlug: 'alpha-phone', offerId: 'cheap-selected' },
            ],
          },
          multiStoreOptimal: {
            allocations: [{ itemSlug: 'beta-buds', offerId: 'cheap-selected' }],
          },
          savingsVsSingleStoreVnd: 0,
          merchantBadges: [],
        },
      };

      await withPatchedModules<typeof ComboCartRouteModule>(
        '../combo-cart/route',
        {
          '@/server/rate/combo-cart': {
            ...realComboCart,
            executeComboCartOptimization: async () => comboResult,
          },
        },
        async (route) => {
          const resSelected = await route.GET(
            new NextRequest(
              'https://rate.vn/api/v1/rate/combo-cart?items=alpha-phone,beta-buds',
              { headers: { 'x-forwarded-for': nextTestIp() } }
            )
          );
          assert.equal(resSelected.status, 200);
          assert.equal(
            resSelected.headers.get(DATA_FRESHNESS_HEADER),
            selectedDec26
          );

          // multiStoreBest and alternatives allocations are also included.
          comboResult = {
            ok: true,
            degraded: false,
            offerObservedAtByAllocationKey: {
              'alpha-phone::cheap-selected': selectedDec26,
              'alpha-phone::alt-selected': altDec26Later,
              'alpha-phone::expensive-unselected': unselectedDec27,
            },
            itemOfferPriceObservedAtBySlug: {
              'alpha-phone': unselectedDec27,
            },
            masterUpdatedAtById: {
              [PRODUCT_ID]: masterDec20,
            },
            data: {
              items: [],
              missingSlugs: [],
              uncoveredSlugs: [],
              singleStoreBest: null,
              multiStoreBest: {
                allocations: [
                  { itemSlug: 'alpha-phone', offerId: 'cheap-selected' },
                ],
              },
              alternatives: [
                {
                  allocations: [
                    { itemSlug: 'alpha-phone', offerId: 'alt-selected' },
                  ],
                },
              ],
              savingsVsSingleStoreVnd: 0,
              merchantBadges: [],
            },
          };
          const resAlt = await route.GET(
            new NextRequest(
              'https://rate.vn/api/v1/rate/combo-cart?items=alpha-phone,beta-buds',
              { headers: { 'x-forwarded-for': nextTestIp() } }
            )
          );
          assert.equal(resAlt.status, 200);
          assert.equal(
            resAlt.headers.get(DATA_FRESHNESS_HEADER),
            altDec26Later
          );

          // Missing selected allocation timestamps fall back to masterUpdatedAtById (NOT itemOfferPriceObservedAtBySlug).
          comboResult = {
            ok: true,
            degraded: false,
            offerObservedAtByAllocationKey: {
              'alpha-phone::expensive-unselected': unselectedDec27,
            },
            itemOfferPriceObservedAtBySlug: {
              'alpha-phone': unselectedDec27,
            },
            masterUpdatedAtById: {
              [PRODUCT_ID]: masterDec20,
            },
            data: {
              items: [],
              missingSlugs: [],
              uncoveredSlugs: [],
              singleStoreBest: {
                allocations: [
                  { itemSlug: 'alpha-phone', offerId: 'missing-key' },
                ],
              },
              multiStoreOptimal: null,
              savingsVsSingleStoreVnd: 0,
              merchantBadges: [],
            },
          };
          const resMasterFallback = await route.GET(
            new NextRequest(
              'https://rate.vn/api/v1/rate/combo-cart?items=alpha-phone,beta-buds',
              { headers: { 'x-forwarded-for': nextTestIp() } }
            )
          );
          assert.equal(resMasterFallback.status, 200);
          assert.equal(
            resMasterFallback.headers.get(DATA_FRESHNESS_HEADER),
            masterDec20
          );

          // No selected allocation and no master timestamp yields unknown.
          comboResult = {
            ok: true,
            degraded: false,
            offerObservedAtByAllocationKey: {},
            itemOfferPriceObservedAtBySlug: {
              'alpha-phone': unselectedDec27,
            },
            masterUpdatedAtById: {},
            data: {
              items: [],
              missingSlugs: [],
              uncoveredSlugs: [],
              singleStoreBest: null,
              multiStoreOptimal: null,
              savingsVsSingleStoreVnd: 0,
              merchantBadges: [],
            },
          };
          const resUnknown = await route.GET(
            new NextRequest(
              'https://rate.vn/api/v1/rate/combo-cart?items=alpha-phone,beta-buds',
              { headers: { 'x-forwarded-for': nextTestIp() } }
            )
          );
          assert.equal(resUnknown.status, 200);
          assert.equal(
            resUnknown.headers.get(DATA_FRESHNESS_HEADER),
            DATA_FRESHNESS_UNKNOWN
          );
        }
      );
    });
  });
});
