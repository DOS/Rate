import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { NextRequest } from 'next/server';
import { type ItemRelationsPayload } from '@repo/shared-data/rules';
import {
  RateDataUnavailableError,
  type MasterProduct,
  type MerchantOffer,
  type MerchantProfileDetail,
  type RateItem,
  type ReviewAnalysisSummary,
} from '@/lib/rate-api';
import { extractMcpPayloadFreshness } from '../agent-telemetry';
import { BoundedSlidingWindowRateLimiter } from '../api-handler';
import type { CrossPlatformDealRadarResponse } from '../deals';
import {
  handleMcpHttpPost,
  type HandleMcpRequestOptions,
  type McpDataReaders,
} from '../mcp';
import type { MasterProductPriceHistoryWindowResult } from '../mcp-insights';

const NOW_ISO = '2026-12-30T11:30:00.000Z';
const GENERATED_ISO = '2026-12-30T11:29:59.000Z';
const DB_ISO_OLDER = '2026-12-20T08:00:00.000Z';
const DB_ISO_NEWER = '2026-12-28T15:45:00.000Z';

interface ToolCallEnvelope {
  result: {
    isError?: boolean;
    structuredContent: Record<string, unknown>;
  };
}

let reqCounter = 0;

function makeToolCallRequest(
  name: string,
  args: Record<string, unknown>
): NextRequest {
  reqCounter += 1;
  return new NextRequest('https://rate.vn/api/mcp', {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
      'x-forwarded-for': `198.51.100.${(reqCounter % 200) + 1}`,
    },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: `freshness-6858-${reqCounter}`,
      method: 'tools/call',
      params: { name, arguments: args },
    }),
  });
}

function makeBaseOpts(
  overrides: Partial<McpDataReaders>
): HandleMcpRequestOptions {
  const limiter = new BoundedSlidingWindowRateLimiter({
    maxRequests: 1000,
    windowMs: 60_000,
  });
  const baseReaders: Partial<McpDataReaders> = {
    nowIso: () => NOW_ISO,
    getCachedMasterProducts: async () => [],
    getCachedMasterProductBySlug: async () => null,
    getCachedMasterProductOffers: async () => [],
    getCachedMasterProductReviewSummary: async () =>
      ({
        total_analyzed: 0,
        authentic_pct: 0,
        suspicious_pct: 0,
        fake_pct: 0,
        pros: [],
        cons: [],
        ai_summary: '',
      }) as ReviewAnalysisSummary,
    getMasterProductPriceHistoryWindow: async () =>
      ({
        points: [],
        windowDays: 90,
        minPrice: null,
        maxPrice: null,
        medianPrice: null,
        windowTruncated: false,
      }) as unknown as MasterProductPriceHistoryWindowResult,
    resolveCompareTokenTarget: async () => ({
      variantSlug: null,
      itemId: null,
    }),
    getCachedFilteredReviewCountsByMaster: async () => ({}),
    groupCatalogRowsByItem: async (rows) => rows as MasterProduct[],
    getItemSlugsFor: async () => ({}),
    getCachedItemBySlug: async () => null,
    getCachedItemRelations: async () =>
      ({
        forward: [],
        reverse: [],
        reverse_stats: [],
      }) as unknown as ItemRelationsPayload,
    getCategorySlugByIdUncached: async () => 'smartphones',
    getCachedMerchantProfileById: async () => null,
    getCrossPlatformDealRadar: async () =>
      ({
        generatedAt: undefined,
        categoryFilter: 'all',
        totalClustersAnalyzed: 0,
        totalOffersAnalyzed: 0,
        totalMerchantsAnalyzed: 0,
        genuineDeals: [],
      }) as unknown as CrossPlatformDealRadarResponse,
    ...overrides,
  };
  return {
    readers: baseReaders,
    rateLimiter: limiter,
    auditUrlRateLimiter: limiter,
    priceHistoryRateLimiter: limiter,
  };
}

async function callTool(
  name: string,
  args: Record<string, unknown>,
  overrides: Partial<McpDataReaders>
): Promise<{
  isError: boolean;
  freshnessHeader: string | null;
  extractedFreshness: string;
  data: Record<string, unknown>;
}> {
  const res = await handleMcpHttpPost(
    makeToolCallRequest(name, args),
    makeBaseOpts(overrides)
  );
  assert.equal(res.status, 200);
  const body = (await res.json()) as ToolCallEnvelope;
  const isError = body.result.isError === true;
  const data = body.result.structuredContent;
  return {
    isError,
    freshnessHeader: res.headers.get('x-rate-data-freshness'),
    extractedFreshness: extractMcpPayloadFreshness(data, isError),
    data,
  };
}

function makeMasterProduct(
  overrides: Partial<MasterProduct> & Record<string, unknown> = {}
): MasterProduct {
  return {
    id: 'mp-6858-1',
    item_id: 'item-6858-1',
    slug: 'sample-phone-6858',
    name: 'Sample Phone 6858',
    brand: 'Acme',
    status: 'published',
    category_id: 'cat-smartphones',
    category_slug: 'smartphones',
    category: {
      id: 'cat-smartphones',
      slug: 'smartphones',
      name: 'Smartphones',
    },
    rating_score: 4.5,
    user_rating_weighted: 4.5,
    average_rating: 4.5,
    expert_rating: 8.4,
    authentic_review_count: 15,
    total_reviews: 15,
    merchant_count: 2,
    min_price: 15_000_000,
    max_price: 18_000_000,
    metadata: { ram_gb: 8, storage_gb: 256 },
    specifications: { category_slug: 'smartphones' },
    ...overrides,
  } as unknown as MasterProduct;
}

function makeRateItem(
  overrides: Partial<RateItem> & Record<string, unknown> = {}
): RateItem {
  return {
    id: 'item-6858-1',
    slug: 'sample-phone-6858',
    name: 'Sample Phone 6858',
    brand: 'Acme',
    category_id: 'cat-smartphones',
    status: 'published',
    ...overrides,
  } as unknown as RateItem;
}

function makeMerchantProfile(
  overrides: Partial<MerchantProfileDetail> & Record<string, unknown> = {}
): MerchantProfileDetail {
  return {
    id: 'merch-6858-1',
    slug: 'acme-flagship',
    name: 'Acme Flagship',
    platform: 'shopee',
    is_official: true,
    location: 'Ho Chi Minh City',
    url: 'https://shopee.vn/acme-flagship',
    logo_url: null,
    rating_star: 4.8,
    follower_count: 1200,
    product_count: 0,
    listings: [],
    ...overrides,
  } as unknown as MerchantProfileDetail;
}

function makeDeal(overrides: Record<string, unknown> = {}) {
  return {
    id: 'deal-6858-1',
    verdict: 'best_market_deal',
    verdictBadgeVi: 'Deal tot',
    productSlug: 'sample-phone-6858',
    productName: 'Sample Phone 6858',
    brand: 'Acme',
    categorySlug: 'smartphones',
    productHref: '/smartphones/sample-phone-6858',
    imageUrl: null,
    platform: 'shopee',
    merchantId: 'merch-6858-1',
    merchantName: 'Acme Flagship',
    isOfficialMall: true,
    merchantRiskScore: 5,
    offerUrl: 'https://shopee.vn/item-6858',
    priceCurrent: 14_500_000,
    priceOriginal: 17_000_000,
    marketMedianPrice: 16_000_000,
    marketMinPrice: 14_500_000,
    marketMaxPrice: 18_000_000,
    savingsVsMedianVnd: 1_500_000,
    savingsVsMedianPct: 9.4,
    marketOfferCount: 4,
    claimedDiscountPct: 14.7,
    fakeMarkupPct: 0,
    jreviewsScore10: 8.7,
    ratingSource: 'expert',
    explanationVi: 'Verified below median',
    ...overrides,
  };
}

describe('DOS/Rate#6858 MCP wall-clock snapshotAt freshness guard', () => {
  describe('match_shopping_intent', () => {
    it('returns unknown freshness and cache_snapshot when no offer timestamps exist', async () => {
      const res = await callTool(
        'match_shopping_intent',
        { query: 'smartphone under 20 million' },
        {
          getCachedMasterProducts: async () => [],
        }
      );

      assert.equal(res.isError, false);
      assert.equal(res.data.observed_at, NOW_ISO);
      assert.equal(res.data.freshness, 'unknown');
      assert.equal(res.data.freshness_source, 'cache_snapshot');
      assert.equal(res.extractedFreshness, 'unknown');
      assert.equal(res.freshnessHeader, 'unknown');
    });

    it('preserves real offer timestamp without cache_snapshot marker', async () => {
      const product = makeMasterProduct();
      const offer = {
        id: 'offer-6858-1',
        product_id: product.id,
        master_product_id: product.id,
        platform: 'shopee',
        merchant_name: 'Acme Flagship',
        price_current: 15_000_000,
        price_original: 18_000_000,
        in_stock: true,
        availability: 'in_stock',
        is_official: true,
        is_trusted: true,
        verified_safe: true,
        observed_at: DB_ISO_OLDER,
        merchant: { is_official: true, risk_score: 5 },
      } as unknown as MerchantOffer;

      const res = await callTool(
        'match_shopping_intent',
        { query: 'smartphone under 20 million' },
        {
          getCachedMasterProducts: async () => [product],
          getCachedMasterProductOffers: async () => [offer],
        }
      );

      assert.equal(res.isError, false);
      assert.equal(res.data.observed_at, DB_ISO_OLDER);
      assert.equal(res.data.freshness, DB_ISO_OLDER);
      assert.equal('freshness_source' in res.data, false);
      assert.equal(res.extractedFreshness, DB_ISO_OLDER);
      assert.equal(res.freshnessHeader, DB_ISO_OLDER);
    });

    it('marks cache_snapshot on error fallback', async () => {
      const res = await callTool(
        'match_shopping_intent',
        { query: 'smartphone under 20 million' },
        {
          getCachedMasterProducts: async () => {
            throw new RateDataUnavailableError('catalog', {
              message: 'db down',
            });
          },
        }
      );

      assert.equal(res.isError, true);
      assert.equal(res.data.ok, false);
      assert.equal(res.data.freshness_source, 'cache_snapshot');
      assert.equal(res.extractedFreshness, 'unknown');
      assert.equal(res.freshnessHeader, 'unknown');
    });
  });

  describe('advise_buy_or_wait', () => {
    it('returns unknown freshness and cache_snapshot when offer has no timestamp', async () => {
      const product = makeMasterProduct();
      const offer = {
        id: 'offer-6858-bow',
        price_current: 15_000_000,
        price_original: 18_000_000,
        availability: 'in_stock',
        observed_at: null,
        merchant: { is_official: true, risk_score: 5 },
      } as unknown as MerchantOffer;

      const res = await callTool(
        'advise_buy_or_wait',
        { slug: product.slug, locale: 'en' },
        {
          getCachedMasterProductBySlug: async () => product,
          getCachedMasterProductOffers: async () => [offer],
          getCachedMasterProductReviewSummary: async () =>
            ({
              total_analyzed: 10,
              authentic_pct: 90,
              suspicious_pct: 5,
              fake_pct: 5,
              pros: [],
              cons: [],
              ai_summary: 'ok',
            }) as ReviewAnalysisSummary,
        }
      );

      assert.equal(res.isError, false);
      assert.equal(res.data.observed_at, NOW_ISO);
      assert.equal(res.data.freshness_source, 'cache_snapshot');
      assert.match(String(res.data.summary_markdown), /Updated: unknown/);
      assert.equal(res.extractedFreshness, 'unknown');
      assert.equal(res.freshnessHeader, 'unknown');
    });

    it('preserves real offer timestamp without cache_snapshot marker', async () => {
      const product = makeMasterProduct();
      const offer = {
        id: 'offer-6858-bow-ts',
        price_current: 15_000_000,
        price_original: 18_000_000,
        availability: 'in_stock',
        observed_at: DB_ISO_NEWER,
        merchant: { is_official: true, risk_score: 5 },
      } as unknown as MerchantOffer;

      const res = await callTool(
        'advise_buy_or_wait',
        { slug: product.slug, locale: 'en' },
        {
          getCachedMasterProductBySlug: async () => product,
          getCachedMasterProductOffers: async () => [offer],
          getCachedMasterProductReviewSummary: async () =>
            ({
              total_analyzed: 0,
              authentic_pct: 0,
              suspicious_pct: 0,
              fake_pct: 0,
              pros: [],
              cons: [],
              ai_summary: '',
            }) as ReviewAnalysisSummary,
        }
      );

      assert.equal(res.isError, false);
      assert.equal(res.data.observed_at, DB_ISO_NEWER);
      assert.equal('freshness_source' in res.data, false);
      assert.match(
        String(res.data.summary_markdown),
        new RegExp(`Updated: ${DB_ISO_NEWER}`)
      );
      assert.equal(res.extractedFreshness, DB_ISO_NEWER);
      assert.equal(res.freshnessHeader, DB_ISO_NEWER);
    });

    it('marks cache_snapshot on not-found error result', async () => {
      const res = await callTool(
        'advise_buy_or_wait',
        { slug: 'missing-product-6858' },
        {
          getCachedMasterProductBySlug: async () => null,
        }
      );

      assert.equal(res.isError, true);
      assert.equal(res.data.ok, false);
      assert.equal(res.data.code, 'NOT_FOUND');
      assert.equal(res.data.freshness_source, 'cache_snapshot');
      assert.equal(res.extractedFreshness, 'unknown');
      assert.equal(res.freshnessHeader, 'unknown');
    });
  });

  describe('get_merchant_trust_profile', () => {
    it('marks cache_snapshot when merchant is not found', async () => {
      const res = await callTool(
        'get_merchant_trust_profile',
        { slug: 'missing-merchant' },
        { getCachedMerchantProfileById: async () => null }
      );

      assert.equal(res.isError, false);
      assert.equal(res.data.found, false);
      assert.equal(res.data.observed_at, NOW_ISO);
      assert.equal(res.data.freshness_source, 'cache_snapshot');
      assert.equal(res.extractedFreshness, 'unknown');
      assert.equal(res.freshnessHeader, 'unknown');
    });

    it('marks cache_snapshot on root and merchant when updated_at is missing', async () => {
      const res = await callTool(
        'get_merchant_trust_profile',
        { slug: 'acme-flagship' },
        {
          getCachedMerchantProfileById: async () =>
            makeMerchantProfile({ updated_at: undefined }),
        }
      );

      assert.equal(res.isError, false);
      assert.equal(res.data.found, true);
      assert.equal(res.data.observed_at, NOW_ISO);
      assert.equal(res.data.freshness_source, 'cache_snapshot');
      const merchant = res.data.merchant as Record<string, unknown>;
      assert.equal(merchant.observed_at, NOW_ISO);
      assert.equal(merchant.freshness_source, 'cache_snapshot');
      assert.equal(res.extractedFreshness, 'unknown');
      assert.equal(res.freshnessHeader, 'unknown');
    });

    it('preserves real merchant updated_at without cache_snapshot marker', async () => {
      const res = await callTool(
        'get_merchant_trust_profile',
        { slug: 'acme-flagship' },
        {
          getCachedMerchantProfileById: async () =>
            makeMerchantProfile({ updated_at: DB_ISO_OLDER }),
        }
      );

      assert.equal(res.isError, false);
      assert.equal(res.data.found, true);
      assert.equal(res.data.observed_at, DB_ISO_OLDER);
      assert.equal('freshness_source' in res.data, false);
      const merchant = res.data.merchant as Record<string, unknown>;
      assert.equal(merchant.observed_at, DB_ISO_OLDER);
      assert.equal('freshness_source' in merchant, false);
      assert.equal(res.extractedFreshness, DB_ISO_OLDER);
      assert.equal(res.freshnessHeader, DB_ISO_OLDER);
    });
  });

  describe('get_item_relations', () => {
    it('marks cache_snapshot when item is not found', async () => {
      const res = await callTool(
        'get_item_relations',
        { slug: 'missing-item-6858' },
        {}
      );

      assert.equal(res.isError, false);
      assert.equal(res.data.found, false);
      assert.equal(res.data.observed_at, NOW_ISO);
      assert.equal(res.data.freshness_source, 'cache_snapshot');
      assert.equal(res.extractedFreshness, 'unknown');
      assert.equal(res.freshnessHeader, 'unknown');
    });

    it('marks cache_snapshot when resolved RateItem lacks updated_at', async () => {
      const res = await callTool(
        'get_item_relations',
        { slug: 'sample-phone-6858' },
        {
          getCachedItemBySlug: async () =>
            makeRateItem({ updated_at: undefined }),
        }
      );

      assert.equal(res.isError, false);
      assert.equal(res.data.found, true);
      assert.equal(res.data.observed_at, NOW_ISO);
      assert.equal(res.data.freshness_source, 'cache_snapshot');
      assert.equal(res.extractedFreshness, 'unknown');
      assert.equal(res.freshnessHeader, 'unknown');
    });

    it('preserves real RateItem updated_at without cache_snapshot marker', async () => {
      const res = await callTool(
        'get_item_relations',
        { slug: 'sample-phone-6858' },
        {
          getCachedItemBySlug: async () =>
            makeRateItem({ updated_at: DB_ISO_OLDER }),
        }
      );

      assert.equal(res.isError, false);
      assert.equal(res.data.found, true);
      assert.equal(res.data.observed_at, DB_ISO_OLDER);
      assert.equal('freshness_source' in res.data, false);
      assert.equal(res.extractedFreshness, DB_ISO_OLDER);
      assert.equal(res.freshnessHeader, DB_ISO_OLDER);
    });

    it('marks cache_snapshot when master product fallback lacks updated_at', async () => {
      const res = await callTool(
        'get_item_relations',
        { slug: 'sample-phone-6858' },
        {
          getCachedItemBySlug: async () => null,
          getCachedMasterProductBySlug: async () =>
            makeMasterProduct({ updated_at: undefined }),
        }
      );

      assert.equal(res.isError, false);
      assert.equal(res.data.found, true);
      assert.equal(res.data.observed_at, NOW_ISO);
      assert.equal(res.data.freshness_source, 'cache_snapshot');
      assert.equal(res.extractedFreshness, 'unknown');
      assert.equal(res.freshnessHeader, 'unknown');
    });

    it('preserves real master product fallback updated_at without cache_snapshot marker', async () => {
      const res = await callTool(
        'get_item_relations',
        { slug: 'sample-phone-6858' },
        {
          getCachedItemBySlug: async () => null,
          getCachedMasterProductBySlug: async () =>
            makeMasterProduct({ updated_at: DB_ISO_NEWER }),
        }
      );

      assert.equal(res.isError, false);
      assert.equal(res.data.found, true);
      assert.equal(res.data.observed_at, DB_ISO_NEWER);
      assert.equal('freshness_source' in res.data, false);
      assert.equal(res.extractedFreshness, DB_ISO_NEWER);
      assert.equal(res.freshnessHeader, DB_ISO_NEWER);
    });
  });

  describe('get_genuine_deals', () => {
    it('returns unknown freshness when radar deals are empty even with fresh generatedAt', async () => {
      const res = await callTool(
        'get_genuine_deals',
        { category: 'smartphones', limit: 10 },
        {
          getCrossPlatformDealRadar: async () =>
            ({
              generatedAt: GENERATED_ISO,
              categoryFilter: 'smartphones',
              totalClustersAnalyzed: 0,
              totalOffersAnalyzed: 0,
              totalMerchantsAnalyzed: 0,
              genuineDeals: [],
            }) as unknown as CrossPlatformDealRadarResponse,
        }
      );

      assert.equal(res.isError, false);
      assert.equal(res.data.observed_at, GENERATED_ISO);
      assert.equal(res.data.freshness_source, 'cache_snapshot');
      assert.equal(res.extractedFreshness, 'unknown');
      assert.equal(res.freshnessHeader, 'unknown');
    });

    it('marks root and deals cache_snapshot without leaking generatedAt or price_observed_at and preserves #6845 star fields', async () => {
      const res = await callTool(
        'get_genuine_deals',
        { category: 'smartphones', limit: 10 },
        {
          getCrossPlatformDealRadar: async () =>
            ({
              generatedAt: GENERATED_ISO,
              categoryFilter: 'smartphones',
              totalClustersAnalyzed: 3,
              totalOffersAnalyzed: 12,
              totalMerchantsAnalyzed: 5,
              genuineDeals: [makeDeal({ id: 'deal-no-ts' })],
            }) as unknown as CrossPlatformDealRadarResponse,
        }
      );

      assert.equal(res.isError, false);
      assert.equal(res.data.observed_at, GENERATED_ISO);
      assert.equal(res.data.price_observed_at, null);
      assert.equal(res.data.freshness_source, 'cache_snapshot');
      const deals = res.data.deals as Array<Record<string, unknown>>;
      assert.equal(deals.length, 1);
      const firstDeal = deals[0]!;
      assert.equal(firstDeal.freshness_source, 'cache_snapshot');
      assert.equal(firstDeal.rating_5, 4.4);
      assert.equal(firstDeal.rating_display, '★ 4.4/5');
      assert.equal(firstDeal.rating_source, 'expert');
      assert.equal(res.extractedFreshness, 'unknown');
      assert.equal(res.freshnessHeader, 'unknown');
    });

    it('surfaces real deal timestamp over newer radar generatedAt when another deal lacks timestamps', async () => {
      const res = await callTool(
        'get_genuine_deals',
        { category: 'smartphones', limit: 10 },
        {
          getCrossPlatformDealRadar: async () =>
            ({
              generatedAt: GENERATED_ISO,
              categoryFilter: 'smartphones',
              totalClustersAnalyzed: 3,
              totalOffersAnalyzed: 12,
              totalMerchantsAnalyzed: 5,
              genuineDeals: [
                makeDeal({ id: 'deal-no-ts' }),
                makeDeal({
                  id: 'deal-with-ts',
                  price_observed_at: DB_ISO_OLDER,
                }),
              ],
            }) as unknown as CrossPlatformDealRadarResponse,
        }
      );

      assert.equal(res.isError, false);
      assert.equal(res.data.freshness_source, 'cache_snapshot');
      assert.equal(res.data.price_observed_at, DB_ISO_OLDER);
      const deals = res.data.deals as Array<Record<string, unknown>>;
      assert.equal(deals.length, 2);
      const firstDeal = deals[0]!;
      const secondDeal = deals[1]!;
      assert.equal(firstDeal.freshness_source, 'cache_snapshot');
      assert.equal('freshness_source' in secondDeal, false);
      assert.equal(res.extractedFreshness, DB_ISO_OLDER);
      assert.equal(res.freshnessHeader, DB_ISO_OLDER);
    });

    it('never spoofs freshness from radar generatedAt alone when deals lack source timestamps', async () => {
      const res = await callTool(
        'get_genuine_deals',
        { category: 'smartphones', limit: 10 },
        {
          getCrossPlatformDealRadar: async () =>
            ({
              generatedAt: DB_ISO_OLDER,
              categoryFilter: 'smartphones',
              totalClustersAnalyzed: 3,
              totalOffersAnalyzed: 12,
              totalMerchantsAnalyzed: 5,
              genuineDeals: [makeDeal({ id: 'deal-uses-radar-ts' })],
            }) as unknown as CrossPlatformDealRadarResponse,
        }
      );

      assert.equal(res.isError, false);
      assert.equal(res.data.observed_at, DB_ISO_OLDER);
      assert.equal(res.data.price_observed_at, null);
      assert.equal(res.data.freshness_source, 'cache_snapshot');
      const deals = res.data.deals as Array<Record<string, unknown>>;
      assert.equal(deals.length, 1);
      const firstDeal = deals[0]!;
      assert.equal(firstDeal.freshness_source, 'cache_snapshot');
      assert.equal(res.extractedFreshness, 'unknown');
      assert.equal(res.freshnessHeader, 'unknown');
    });

    it('prefers real deal price_observed_at while keeping root marked cache_snapshot', async () => {
      const res = await callTool(
        'get_genuine_deals',
        { category: 'smartphones', limit: 10 },
        {
          getCrossPlatformDealRadar: async () =>
            ({
              generatedAt: GENERATED_ISO,
              categoryFilter: 'smartphones',
              totalClustersAnalyzed: 3,
              totalOffersAnalyzed: 12,
              totalMerchantsAnalyzed: 5,
              genuineDeals: [
                makeDeal({
                  id: 'deal-newer-ts',
                  price_observed_at: DB_ISO_NEWER,
                }),
              ],
            }) as unknown as CrossPlatformDealRadarResponse,
        }
      );

      assert.equal(res.isError, false);
      assert.equal(res.data.freshness_source, 'cache_snapshot');
      assert.equal(res.data.price_observed_at, DB_ISO_NEWER);
      const deals = res.data.deals as Array<Record<string, unknown>>;
      assert.equal(deals.length, 1);
      const firstDeal = deals[0]!;
      assert.equal('freshness_source' in firstDeal, false);
      assert.equal(res.extractedFreshness, DB_ISO_NEWER);
      assert.equal(res.freshnessHeader, DB_ISO_NEWER);
    });
  });
});
