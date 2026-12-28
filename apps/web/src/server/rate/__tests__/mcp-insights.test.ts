import assert from 'node:assert/strict';
import { NextRequest } from 'next/server';
import type {
  MasterProduct,
  MasterProductPriceHistorySummary,
  MerchantOffer,
  RateSchemaClient,
  ReviewAnalysisSummary,
  ReviewItem,
} from '@/lib/rate-api';
import { evaluateReviewTrustAssessment } from '@/lib/review-scoring';
import { BoundedSlidingWindowRateLimiter } from '../api-handler';
import {
  MCP_TOOL_DEFINITIONS,
  buildRateLlmsFullTxt,
  buildRateLlmsTxt,
  buildRateWellKnownMcpDescriptor,
  handleMcpHttpPost,
  type HandleMcpRequestOptions,
  type McpDataReaders,
} from '../mcp';
import {
  buildOffersWindowCacheFingerprint,
  buildReviewHighlightsCacheTags,
  computePriceHistoryWindowSummary,
  computeReviewAuthenticityScore,
  executeGetItemReviewHighlights,
  executeGetPriceHistorySummary,
  formatStars5Badge,
  getCachedMasterProductReviewHighlights,
  isPlausibleHistoryPrice,
  queryMasterProductPriceHistoryWindow,
  queryMasterProductReviewHighlights,
  resolvePriceHistoryPlausibilityBounds,
  sanitizeReviewHighlightText,
  selectVerifiedReviewHighlights,
  type McpInsightsDataReaders,
  type SelectVerifiedReviewHighlightsResult,
} from '../mcp-insights';
import {
  RATE_CACHE_TAGS,
  masterReviewsCacheTag,
  productCacheTag,
  type withRateDataCache,
} from '../cache-tags';

const FIXED_NOW_ISO = '2026-12-17T06:00:00.000Z';
const TEN_SCALE_FORBIDDEN_RE =
  /(?:\/\s?10(?:\.0)?\b|\bout of 10\b|\b10[- ]point\b|\bthang (?:điểm )?10\b|\/\s*5\s+stars?\b)/i;

function makeMcpRequest(body: unknown): NextRequest {
  const payload = typeof body === 'string' ? body : JSON.stringify(body);
  return new NextRequest('https://rate.vn/api/mcp', {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      accept: 'application/json',
      'x-forwarded-for': '198.51.100.77',
    },
    body: payload,
  });
}

function makeMasterProduct(
  overrides: Partial<MasterProduct> & {
    id: string;
    slug: string;
    name: string;
    categorySlug?: string;
  }
): MasterProduct {
  const { categorySlug = 'smartphones', ...rest } = overrides;
  return {
    brand: 'Apple',
    model: rest.name,
    model_key: rest.slug,
    category_id: categorySlug,
    entity_type: 'product',
    images: [],
    specifications: { storage_gb: 256, ram_gb: 8 },
    metadata: { category_slug: categorySlug },
    min_price: 29_990_000,
    max_price: 33_490_000,
    merchant_count: 3,
    average_rating: 4.8,
    total_reviews: 28,
    authentic_review_count: 25,
    user_rating_weighted: 4.8,
    rating_score: 4.82,
    expert_rating: 9.2,
    expert_score_origin: 'external_expert',
    updated_at: '2026-12-16T10:00:00.000Z',
    ...rest,
  } as MasterProduct;
}

function makeOffer(
  overrides?: Partial<MerchantOffer> & Record<string, unknown>
): MerchantOffer {
  return {
    id: 'offer-tgdd-1',
    master_product_id: 'mp-iphone-16-pro-max',
    merchant_id: 'merchant-tgdd',
    platform: 'tgdd',
    platform_item_id: 'tgdd-16pm',
    merchant_name: 'Thế Giới Di Động',
    merchant_slug: 'the-gioi-di-dong',
    merchant_is_official: true,
    merchant_dosafe_risk_score: 4,
    merchant_dosafe_risk_known: true,
    merchant_review_risk_score: 6,
    merchant_rating_star: 4.9,
    title: 'Apple iPhone 16 Pro Max 256GB Chính hãng VN/A',
    price_current: 29_990_000,
    price_original: 34_990_000,
    stock: 15,
    availability: 'in_stock',
    url: 'https://www.thegioididong.com/dtdd/iphone-16-pro-max',
    rating_star: 4.9,
    rating_count: 85,
    updated_at: '2026-12-17T05:30:00.000Z',
    ...overrides,
  } as MerchantOffer;
}

function makeReview(
  overrides?: Partial<ReviewItem> & Record<string, unknown>
): ReviewItem {
  return {
    id: 'rev-1',
    master_product_id: 'mp-iphone-16-pro-max',
    platform: 'cellphones',
    reviewer_name: 'Minh Nguyen',
    reviewer_type: 'user',
    origin: 'community',
    rating_star: 5,
    comment:
      'Màn hình OLED 120Hz rất mượt, pin dùng thực tế gần 2 ngày và camera zoom 5x chụp đêm cực kỳ sắc nét sau 3 tuần sử dụng.',
    created_at: '2026-12-10T08:00:00.000Z',
    authenticity_score: 0.91,
    include_in_rating: true,
    verified_purchase: true,
    verdict: 'authentic',
    upvotes: 14,
    downvotes: 0,
    variation: '256GB Titan Tự Nhiên',
    ...overrides,
  } as unknown as ReviewItem;
}

function makeReviewSummary(
  overrides?: Record<string, unknown>
): ReviewAnalysisSummary {
  return {
    total_analyzed: 0,
    authentic_pct: 0,
    suspicious_pct: 0,
    fake_pct: 0,
    pros: [],
    cons: [],
    ai_summary: null,
    ...overrides,
  } as unknown as ReviewAnalysisSummary;
}

function makeEmptyPriceHistory(
  overrides?: Record<string, unknown>
): MasterProductPriceHistorySummary {
  return {
    lowestEverPrice: null,
    lowestEverDate: null,
    lowestEverMerchant: null,
    highestEverPrice: null,
    currentLowestPrice: null,
    currentMinPrice: null,
    byOffer: {},
    points: [],
    ...overrides,
  } as unknown as MasterProductPriceHistorySummary;
}

function makeOpts(readers: Partial<McpDataReaders>): HandleMcpRequestOptions {
  return {
    readers,
    rateLimiter: new BoundedSlidingWindowRateLimiter({
      windowMs: 60_000,
      maxRequests: 1_000,
    }),
    auditUrlRateLimiter: new BoundedSlidingWindowRateLimiter({
      windowMs: 60_000,
      maxRequests: 1_000,
    }),
    priceHistoryRateLimiter: new BoundedSlidingWindowRateLimiter({
      windowMs: 60_000,
      maxRequests: 1_000,
    }),
    reviewHighlightsRateLimiter: new BoundedSlidingWindowRateLimiter({
      windowMs: 60_000,
      maxRequests: 1_000,
    }),
  };
}

async function testPriceHistoryWindowMathAndSignals(): Promise<void> {
  const basePoints = [
    {
      price: 30_500_000,
      recorded_at: '2026-12-01T00:00:00.000Z',
      platform: 'tgdd',
      offer_id: 'off-tgdd',
    },
    {
      price: 31_000_000,
      recorded_at: '2026-12-05T00:00:00.000Z',
      platform: 'fptshop',
      offer_id: 'off-fpt',
    },
    {
      price: 31_500_000,
      recorded_at: '2026-12-09T00:00:00.000Z',
      platform: 'cellphones',
      offer_id: 'off-cps',
    },
    {
      price: 32_500_000,
      recorded_at: '2026-12-12T00:00:00.000Z',
      platform: 'hoangha',
      offer_id: 'off-hh',
    },
    {
      price: 33_000_000,
      recorded_at: '2026-12-15T00:00:00.000Z',
      platform: 'shopdunk',
      offer_id: 'off-sd',
    },
    // Synthetic live_listing point must be ignored so historical points stay clean.
    {
      price: 25_000_000,
      recorded_at: '2026-12-16T00:00:00.000Z',
      platform: 'live_listing',
      source: 'live_listing',
    },
    // Bait offer point excluded via baitOfferIds.
    {
      price: 99_000,
      recorded_at: '2026-12-14T00:00:00.000Z',
      platform: 'shopee',
      offer_id: 'off-bait',
    },
    // Older 75-day point included in 90d window, excluded from 30d window.
    {
      price: 34_900_000,
      recorded_at: '2026-10-03T00:00:00.000Z',
      platform: 'tgdd',
      offer_id: 'off-tgdd',
    },
  ];

  const baitIds = new Set(['off-bait']);

  // 1. 30d_floor when current lowest offer <= min 30d price
  const floorSummary = computePriceHistoryWindowSummary({
    days: 30,
    snapshotIso: FIXED_NOW_ISO,
    currency: 'VND',
    historyPoints: basePoints,
    plausibleInStockOffers: [
      makeOffer({ id: 'off-tgdd', price_current: 29_990_000 }),
    ],
    baitOfferIds: baitIds,
  });
  assert.equal(floorSummary.historyPointCount, 5);
  assert.equal(floorSummary.minPrice, 29_990_000);
  assert.equal(floorSummary.maxPrice, 33_000_000);
  assert.equal(floorSummary.currentPricePercentile, 0);
  assert.equal(floorSummary.priceSignal, '30d_floor');

  // 2. near_floor when percentile <= 25 (strictly above min)
  const nearFloorSummary = computePriceHistoryWindowSummary({
    days: 30,
    snapshotIso: FIXED_NOW_ISO,
    currency: 'VND',
    historyPoints: basePoints,
    plausibleInStockOffers: [
      makeOffer({ id: 'off-tgdd', price_current: 30_800_000 }),
    ],
    baitOfferIds: baitIds,
  });
  assert.equal(nearFloorSummary.priceSignal, 'near_floor');
  assert.ok(
    nearFloorSummary.currentPricePercentile !== null &&
      nearFloorSummary.currentPricePercentile > 0 &&
      nearFloorSummary.currentPricePercentile <= 25
  );

  // 3. typical when 25 < percentile <= 75
  const typicalSummary = computePriceHistoryWindowSummary({
    days: 30,
    snapshotIso: FIXED_NOW_ISO,
    currency: 'VND',
    historyPoints: basePoints,
    plausibleInStockOffers: [
      makeOffer({ id: 'off-cps', price_current: 31_600_000 }),
    ],
    baitOfferIds: baitIds,
  });
  assert.equal(typicalSummary.priceSignal, 'typical');
  assert.ok(
    typicalSummary.currentPricePercentile !== null &&
      typicalSummary.currentPricePercentile > 25 &&
      typicalSummary.currentPricePercentile <= 75
  );

  // 4. elevated when percentile > 75
  const elevatedSummary = computePriceHistoryWindowSummary({
    days: 30,
    snapshotIso: FIXED_NOW_ISO,
    currency: 'VND',
    historyPoints: basePoints,
    plausibleInStockOffers: [
      makeOffer({ id: 'off-sd', price_current: 32_900_000 }),
    ],
    baitOfferIds: baitIds,
  });
  assert.equal(elevatedSummary.priceSignal, 'elevated');
  assert.ok(
    elevatedSummary.currentPricePercentile !== null &&
      elevatedSummary.currentPricePercentile >= 75
  );

  // 5. 90d window includes the 75-day point (34,900,000 VND) and reports `90d_floor` at the 90-day floor
  const ninetyDaySummary = computePriceHistoryWindowSummary({
    days: 90,
    snapshotIso: FIXED_NOW_ISO,
    currency: 'VND',
    historyPoints: basePoints,
    plausibleInStockOffers: [
      makeOffer({ id: 'off-cps', price_current: 31_500_000 }),
    ],
    baitOfferIds: baitIds,
  });
  assert.equal(ninetyDaySummary.historyPointCount, 6);
  assert.equal(ninetyDaySummary.maxPrice, 34_900_000);

  const ninetyDayFloorSummary = computePriceHistoryWindowSummary({
    days: 90,
    snapshotIso: FIXED_NOW_ISO,
    currency: 'VND',
    historyPoints: basePoints,
    plausibleInStockOffers: [
      makeOffer({ id: 'off-tgdd', price_current: 29_900_000 }),
    ],
    baitOfferIds: baitIds,
  });
  assert.equal(ninetyDayFloorSummary.priceSignal, '90d_floor');
  assert.equal(ninetyDayFloorSummary.currentPricePercentile, 0);

  // 6. insufficient_data when zero historical points exist
  const insufficientSummary = computePriceHistoryWindowSummary({
    days: 30,
    snapshotIso: FIXED_NOW_ISO,
    currency: 'VND',
    historyPoints: [],
    plausibleInStockOffers: [
      makeOffer({ id: 'off-tgdd', price_current: 30_500_000 }),
    ],
    baitOfferIds: baitIds,
  });
  assert.equal(insufficientSummary.priceSignal, 'insufficient_data');
}

async function testGetPriceHistorySummaryEndToEnd(): Promise<void> {
  const product = makeMasterProduct({
    id: 'mp-iphone-16-pro-max',
    slug: 'apple-iphone-16-pro-max-256gb',
    name: 'Apple iPhone 16 Pro Max 256GB',
    categorySlug: 'smartphones',
  });
  const watch42 = makeMasterProduct({
    id: 'mp-watch-s10',
    slug: 'apple-watch-series-10-42mm',
    name: 'Apple Watch Series 10 42mm GPS',
    categorySlug: 'smartwatches',
    min_price: 9_690_000,
    max_price: 11_990_000,
  });
  const savingsProduct = makeMasterProduct({
    id: 'mp-vcb-12m',
    slug: 'vietcombank-online-savings-12m',
    name: 'Tiết kiệm trực tuyến Vietcombank 12 tháng',
    brand: 'Vietcombank',
    categorySlug: 'bank-savings',
    min_price: 4.7,
    max_price: 4.8,
    metadata: { category_slug: 'bank-savings', price_currency: 'PCT' },
  });

  const readers: Partial<McpDataReaders> = {
    nowIso: () => FIXED_NOW_ISO,
    resolveCompareTokenTarget: async (token) => {
      if (token === 'apple-iphone-16-pro-max@256gb') {
        return {
          variantSlug: 'apple-iphone-16-pro-max-256gb',
          itemId: 'item-iphone-16-pro-max',
        };
      }
      return { variantSlug: token, itemId: null };
    },
    getCachedMasterProductBySlug: async (slug) => {
      if (slug === 'apple-iphone-16-pro-max-256gb') return product;
      if (slug === 'apple-watch-series-10-42mm') return watch42;
      if (slug === 'vietcombank-online-savings-12m') return savingsProduct;
      return null;
    },
    getCachedMasterProductOffers: async (id) => {
      if (id === 'mp-iphone-16-pro-max') {
        return [
          makeOffer({
            id: 'off-1',
            merchant_id: 'merchant-tgdd',
            platform: 'tgdd',
            price_current: 29_990_000,
            price_observed_at: '2026-12-17T05:50:00.000Z',
          }),
          makeOffer({
            id: 'off-2',
            merchant_id: 'merchant-cps',
            platform: 'cellphones',
            merchant_name: 'CellphoneS',
            price_current: 30_490_000,
            price_observed_at: '2026-12-17T05:20:00.000Z',
          }),
          // Sold-out listing excluded from active store_count & floor
          makeOffer({
            id: 'off-soldout',
            merchant_id: 'merchant-shopee-soldout',
            platform: 'shopee',
            price_current: 28_000_000,
            stock: 0,
            availability: 'out_of_stock',
          }),
          // Bait phone-case listing excluded by plausibleOffers
          makeOffer({
            id: 'off-bait',
            merchant_id: 'merchant-lazada-bait',
            platform: 'lazada',
            title: 'Ốp lưng silicon iPhone 16 Pro Max',
            price_current: 120_000,
          }),
        ];
      }
      if (id === 'mp-watch-s10') {
        return [
          makeOffer({
            id: 'watch-42',
            master_product_id: 'mp-watch-s10',
            merchant_id: 'merchant-tgdd',
            platform: 'tgdd',
            title: 'Apple Watch Series 10 42mm Viền Nhôm',
            price_current: 9_690_000,
            price_observed_at: '2026-12-17T04:00:00.000Z',
          }),
          makeOffer({
            id: 'watch-46',
            master_product_id: 'mp-watch-s10',
            merchant_id: 'merchant-fpt',
            platform: 'fptshop',
            title: 'Apple Watch Series 10 46mm Viền Nhôm',
            price_current: 10_990_000,
            price_observed_at: '2026-12-17T04:00:00.000Z',
          }),
        ];
      }
      if (id === 'mp-vcb-12m') {
        return [
          makeOffer({
            id: 'vcb-offer',
            master_product_id: 'mp-vcb-12m',
            merchant_id: 'merchant-vcb',
            platform: 'tgdd',
            title: 'Vietcombank Online 12M',
            price_current: 4.7,
            currency: 'PCT',
            price_observed_at: '2026-12-17T03:00:00.000Z',
          }),
        ];
      }
      return [];
    },
    getCachedMasterProductPriceHistory: async (id) => {
      if (id === 'mp-iphone-16-pro-max') {
        return makeEmptyPriceHistory({
          lowestEverPrice: 29_890_000,
          highestEverPrice: 34_990_000,
          currentLowestPrice: 29_990_000,
          points: [
            {
              price: 30_290_000,
              recorded_at: '2026-12-02T00:00:00.000Z',
              platform: 'tgdd',
              offer_id: 'off-1',
            },
            {
              price: 31_490_000,
              recorded_at: '2026-12-08T00:00:00.000Z',
              platform: 'cellphones',
              offer_id: 'off-2',
            },
            {
              price: 32_490_000,
              recorded_at: '2026-12-14T00:00:00.000Z',
              platform: 'fptshop',
              offer_id: 'off-3',
            },
          ],
        });
      }
      if (id === 'mp-watch-s10') {
        return makeEmptyPriceHistory({
          lowestEverPrice: 9_490_000,
          highestEverPrice: 11_990_000,
          currentLowestPrice: 9_690_000,
          points: [
            {
              price: 9_890_000,
              recorded_at: '2026-12-05T00:00:00.000Z',
              platform: 'tgdd',
              offer_id: 'watch-42',
            },
            {
              price: 10_290_000,
              recorded_at: '2026-12-10T00:00:00.000Z',
              platform: 'tgdd',
              offer_id: 'watch-42',
            },
            {
              price: 11_590_000,
              recorded_at: '2026-12-11T00:00:00.000Z',
              platform: 'fptshop',
              offer_id: 'watch-46',
            },
          ],
        });
      }
      return makeEmptyPriceHistory({
        lowestEverPrice: 4.6,
        highestEverPrice: 4.9,
        currentLowestPrice: 4.7,
        points: [
          {
            price: 4.6,
            recorded_at: '2026-12-01T00:00:00.000Z',
            platform: 'tgdd',
          },
          {
            price: 4.8,
            recorded_at: '2026-12-12T00:00:00.000Z',
            platform: 'tgdd',
          },
        ],
      });
    },
    getCachedMasterProductReviews: async () => [],
    getCachedMasterProductReviewSummary: async () => makeReviewSummary(),
  };

  const opts = makeOpts(readers);

  // Happy-path JSON-RPC POST /api/mcp with variant-pinned slug & default days=30
  const res = await handleMcpHttpPost(
    makeMcpRequest({
      jsonrpc: '2.0',
      id: 'phs-1',
      method: 'tools/call',
      params: {
        name: 'get_price_history_summary',
        arguments: {
          slug: 'Apple-iPhone-16-Pro-Max@256GB',
          locale: 'en',
        },
      },
    }),
    opts
  );
  assert.equal(res.status, 200);
  assert.equal(
    res.headers.get('X-Rate-Data-Freshness'),
    '2026-12-17T05:50:00.000Z'
  );
  const json = (await res.json()) as {
    result: {
      isError?: boolean;
      structuredContent: Record<string, unknown>;
    };
  };
  assert.equal(json.result.isError, undefined);
  const sc = json.result.structuredContent;
  assert.equal(sc.ok, true);
  assert.equal(sc.tool, 'get_price_history_summary');
  assert.equal(
    sc.canonical_citation_url,
    'https://rate.vn/smartphones/apple-iphone-16-pro-max-256gb'
  );
  assert.equal(sc.price_observed_at, '2026-12-17T05:50:00.000Z');
  const summary = sc.price_summary as Record<string, unknown>;
  assert.equal(summary.window_days, 30);
  assert.equal(summary.currency, 'VND');
  assert.equal(summary.store_count, 2);
  assert.equal(summary.platform_count, 2);
  assert.equal(summary.current_lowest_price, 29_990_000);
  assert.equal(summary.min_price, 29_990_000);
  assert.equal(summary.max_price, 32_490_000);
  assert.equal(summary.current_lowest_price_vnd, 29_990_000);
  assert.equal(summary.min_price_vnd, 29_990_000);
  assert.equal(summary.max_price_vnd, 32_490_000);
  assert.equal(summary.price_signal, '30d_floor');
  assert.equal(summary.current_price_percentile, 0);
  assert.equal(summary.excluded_unavailable_offer_count, 1);
  assert.equal(summary.excluded_bait_offer_count, 1);
  assert.equal(TEN_SCALE_FORBIDDEN_RE.test(JSON.stringify(sc)), false);
  assert.equal(/[\u2013\u2014]/.test(JSON.stringify(sc)), false);

  const insightsReaders = readers as unknown as McpInsightsDataReaders;

  // Millimeter pin scoping on 42mm watch excludes 46mm offer & history point
  const watchResult = await executeGetPriceHistorySummary(
    { slug: 'apple-watch-series-10@42mm', days: 30, locale: 'vi' },
    {
      ...insightsReaders,
      resolveCompareTokenTarget: async () => ({
        variantSlug: 'apple-watch-series-10-42mm',
        itemId: 'item-watch-s10',
      }),
    }
  );
  assert.equal(watchResult.structuredContent.ok, true);
  const watchSummary = watchResult.structuredContent.price_summary as Record<
    string,
    unknown
  >;
  assert.equal(watchSummary.store_count, 1);
  assert.equal(watchSummary.max_price_vnd, 10_290_000);

  // bank-savings PCT currency test: currency-neutral *_price carries PCT rates while *_price_vnd is null
  const pctResult = await executeGetPriceHistorySummary(
    { slug: 'vietcombank-online-savings-12m', days: 90, locale: 'en' },
    insightsReaders
  );
  assert.equal(pctResult.structuredContent.ok, true);
  const pctSummary = pctResult.structuredContent.price_summary as Record<
    string,
    unknown
  >;
  assert.equal(pctSummary.currency, 'PCT');
  assert.equal(pctSummary.window_days, 90);
  assert.equal(pctSummary.current_lowest_price, 4.7);
  assert.equal(pctSummary.min_price, 4.6);
  assert.equal(pctSummary.max_price, 4.8);
  assert.equal(pctSummary.lowest_ever_price, 4.6);
  assert.equal(pctSummary.highest_ever_price, 4.9);
  assert.equal(pctSummary.current_lowest_price_vnd, null);
  assert.equal(pctSummary.min_price_vnd, null);
  assert.equal(pctSummary.median_price_vnd, null);
  assert.equal(pctSummary.max_price_vnd, null);
  assert.equal(pctSummary.lowest_ever_price_vnd, null);
  assert.equal(pctSummary.highest_ever_price_vnd, null);

  // Unknown slug returns ok: false, isError: true
  const missingRes = await handleMcpHttpPost(
    makeMcpRequest({
      jsonrpc: '2.0',
      id: 'phs-404',
      method: 'tools/call',
      params: {
        name: 'get_price_history_summary',
        arguments: { slug: 'nonexistent-phone-999' },
      },
    }),
    opts
  );
  const missingJson = (await missingRes.json()) as {
    result: { isError?: boolean; structuredContent: Record<string, unknown> };
  };
  assert.equal(missingJson.result.isError, true);
  assert.equal(missingJson.result.structuredContent.ok, false);

  // Invalid days (60), extra strictObject keys, and prototype keys return JSON-RPC -32602
  for (const badArgs of [
    { slug: 'apple-iphone-16-pro-max-256gb', days: 60 },
    { slug: 'apple-iphone-16-pro-max-256gb', unexpected: true },
    { slug: '__proto__' },
  ]) {
    const invalidRes = await handleMcpHttpPost(
      makeMcpRequest({
        jsonrpc: '2.0',
        id: 'phs-invalid',
        method: 'tools/call',
        params: {
          name: 'get_price_history_summary',
          arguments: badArgs,
        },
      }),
      opts
    );
    const invalidJson = (await invalidRes.json()) as {
      error?: { code: number };
    };
    assert.equal(invalidJson.error?.code, -32602);
  }
}

async function testGetItemReviewHighlightsEndToEnd(): Promise<void> {
  // Sanitizer strips PII (emails + VN phone numbers) and replaces em/en-dashes
  const cleaned = sanitizeReviewHighlightText(
    'Liên hệ user@example.com hoặc 0912 345 678 \u2014 máy rất mượt \u2013 pin trâu!'
  );
  assert.equal(cleaned.includes('user@example.com'), false);
  assert.equal(cleaned.includes('0912 345 678'), false);
  assert.equal(/[\u2013\u2014]/.test(cleaned), false);
  assert.ok(cleaned.includes('[redacted]'));

  assert.equal(formatStars5Badge(4.82), '★ 4.8/5');
  assert.equal(formatStars5Badge(null), null);

  // Direct Tier 1 (authenticity >= 0.7) vs Tier 2 fallback vs gated fake exclusion
  const highTrustReview = makeReview({
    id: 'rev-high',
    rating_star: 5,
    authenticity_score: 0.92,
    verified_purchase: true,
    verdict: 'authentic',
    comment:
      'Camera chụp thiếu sáng chi tiết tốt, màn hình chống chói hiệu quả ngoài trời nắng gắt, loa ngoài âm lượng lớn và rõ.',
  });
  const mediumVerifiedReview = makeReview({
    id: 'rev-med',
    rating_star: 4,
    authenticity_score: 0.62,
    verified_purchase: true,
    verdict: 'authentic',
    comment:
      'Máy hoàn thiện chắc chắn, hiệu năng ổn định khi chỉnh ảnh RAW nhưng sạc có dây vẫn giới hạn công suất trung bình.',
  });
  const fakeSeedingReview = makeReview({
    id: 'rev-fake',
    rating_star: 5,
    authenticity_score: 0.12,
    include_in_rating: false,
    verified_purchase: false,
    verdict: 'fake',
    comment: 'Ok ok',
  });

  const unverifiedHighScoreReview = makeReview({
    id: 'rev-unverified-high',
    rating_star: 5,
    authenticity_score: 0.94,
    verified_purchase: false,
    verdict: 'authentic',
    comment:
      'Bài viết cộng đồng chưa xác thực mua hàng nhưng mô tả khá dài về thiết kế, màn hình và cảm giác cầm nắm hằng ngày.',
  });
  const suspiciousVerifiedReview = makeReview({
    id: 'rev-suspicious-verified',
    rating_star: 5,
    authenticity_score: 0.78,
    verified_purchase: true,
    verdict: 'suspicious',
    comment:
      'Sản phẩm tuyệt vời đóng gói kỹ giao hàng nhanh shop tư vấn nhiệt tình sẽ ủng hộ shop dài lâu trong thời gian tới.',
  });

  const highTrustAssessment = evaluateReviewTrustAssessment(highTrustReview);
  assert.ok(
    computeReviewAuthenticityScore(highTrustReview, highTrustAssessment) >= 0.7
  );

  const tier1Selection = selectVerifiedReviewHighlights(
    [
      fakeSeedingReview,
      unverifiedHighScoreReview,
      suspiciousVerifiedReview,
      mediumVerifiedReview,
      highTrustReview,
    ],
    {
      limit: 5,
      citationUrl: 'https://rate.vn/smartphones/apple-iphone-16-pro-max-256gb',
    }
  );
  assert.equal(tier1Selection.selectionTier, 'high_trust_verified');
  assert.equal(tier1Selection.eligibleVerifiedCount, 2);
  assert.equal(tier1Selection.highTrustVerifiedCount, 1);
  assert.equal(tier1Selection.highlights.length, 1);
  assert.equal(tier1Selection.highlights[0]?.id, 'rev-high');
  assert.equal(tier1Selection.highlights[0]?.verified, true);
  assert.equal(tier1Selection.highlights[0]?.rating_display, '★ 5.0/5');

  const tier2Fallback = selectVerifiedReviewHighlights(
    [
      fakeSeedingReview,
      unverifiedHighScoreReview,
      suspiciousVerifiedReview,
      mediumVerifiedReview,
    ],
    {
      limit: 5,
      citationUrl: 'https://rate.vn/smartphones/apple-iphone-16-pro-max-256gb',
    }
  );
  assert.equal(tier2Fallback.selectionTier, 'verified_fallback');
  assert.equal(tier2Fallback.eligibleVerifiedCount, 1);
  assert.equal(tier2Fallback.highlights.length, 1);
  assert.equal(tier2Fallback.highlights[0]?.id, 'rev-med');
  assert.equal(tier2Fallback.highlights[0]?.verified, true);
  assert.equal(tier2Fallback.highlights[0]?.rating_display, '★ 4.0/5');

  const emptyWhenOnlyUnverifiedOrSuspicious = selectVerifiedReviewHighlights(
    [fakeSeedingReview, unverifiedHighScoreReview, suspiciousVerifiedReview],
    {
      limit: 5,
      citationUrl: 'https://rate.vn/smartphones/apple-iphone-16-pro-max-256gb',
    }
  );
  assert.equal(emptyWhenOnlyUnverifiedOrSuspicious.selectionTier, 'none');
  assert.equal(emptyWhenOnlyUnverifiedOrSuspicious.eligibleVerifiedCount, 0);
  assert.equal(emptyWhenOnlyUnverifiedOrSuspicious.highlights.length, 0);

  const product = makeMasterProduct({
    id: 'mp-iphone-16-pro-max',
    slug: 'apple-iphone-16-pro-max-256gb',
    name: 'Apple iPhone 16 Pro Max 256GB',
    categorySlug: 'smartphones',
    rating_score: 4.82,
    expert_rating: 9.2,
    expert_score_origin: 'external_expert',
  });
  const benchmarkService = makeMasterProduct({
    id: 'mp-vps-1',
    slug: 'vietnix-nvme-vps-4gb',
    name: 'Vietnix NVMe VPS 4GB',
    brand: 'Vietnix',
    categorySlug: 'vps-hosting',
    rating_score: 4.5,
    expert_rating: 8.8,
    expert_score_origin: 'automated_benchmark',
  });

  const readers: Partial<McpDataReaders> = {
    nowIso: () => FIXED_NOW_ISO,
    getCachedMasterProductBySlug: async (slug) => {
      if (slug === 'apple-iphone-16-pro-max-256gb') return product;
      if (slug === 'vietnix-nvme-vps-4gb') return benchmarkService;
      return null;
    },
    getCachedMasterProductOffers: async () => [],
    getCachedMasterProductPriceHistory: async () => makeEmptyPriceHistory(),
    getCachedMasterProductPoints: async (id) => {
      if (id === 'mp-iphone-16-pro-max') {
        return {
          reviewCount: 28,
          rows: [
            {
              id: 'pt-pro-1',
              criterion_key: 'battery',
              kind: 'pro',
              label: 'Thời lượng pin thực tế vượt 1,5 ngày sử dụng hỗn hợp',
              support: 18.5,
              reviewer_count: 19,
              has_expert: true,
              has_own_words: true,
              method: 'ai',
              updated_at: '2026-12-17T04:15:00.000Z',
            },
            {
              id: 'pt-con-1',
              criterion_key: 'design',
              kind: 'con',
              label: 'Trọng lượng 227g hơi đầm tay khi cầm một tay lâu',
              support: 7.2,
              reviewer_count: 8,
              has_expert: false,
              has_own_words: true,
              method: 'ai',
              updated_at: '2026-12-17T04:15:00.000Z',
            },
          ],
        };
      }
      return { rows: [], reviewCount: 0 };
    },
    getCachedMasterProductReviews: async (id) => {
      if (id === 'mp-iphone-16-pro-max') {
        return [highTrustReview, mediumVerifiedReview, fakeSeedingReview];
      }
      if (id === 'mp-vps-1') {
        return [mediumVerifiedReview];
      }
      return [];
    },
    getCachedMasterProductReviewSummary: async (id) => {
      if (id === 'mp-iphone-16-pro-max') {
        return makeReviewSummary({
          total_analyzed: 30,
          authentic_pct: 83.3,
          suspicious_pct: 10,
          fake_pct: 6.7,
        });
      }
      return makeReviewSummary({
        total_analyzed: 6,
        authentic_pct: 83.3,
        suspicious_pct: 16.7,
        fake_pct: 0,
        pros: ['Uptime ổn định trên 99.95%'],
        cons: ['Bảng điều khiển backup hơi ít tùy chọn lịch tự động'],
      });
    },
  };

  const opts = makeOpts(readers);
  const res = await handleMcpHttpPost(
    makeMcpRequest({
      jsonrpc: '2.0',
      id: 'irh-1',
      method: 'tools/call',
      params: {
        name: 'get_item_review_highlights',
        arguments: {
          slug: 'apple-iphone-16-pro-max-256gb',
          limit: 3,
          locale: 'en',
        },
      },
    }),
    opts
  );
  assert.equal(res.status, 200);
  assert.equal(
    res.headers.get('X-Rate-Data-Freshness'),
    '2026-12-17T04:15:00.000Z'
  );
  const json = (await res.json()) as {
    result: {
      isError?: boolean;
      structuredContent: Record<string, unknown>;
    };
  };
  assert.equal(json.result.isError, undefined);
  const sc = json.result.structuredContent;
  assert.equal(sc.ok, true);
  assert.equal(sc.tool, 'get_item_review_highlights');
  assert.equal(
    sc.canonical_citation_url,
    'https://rate.vn/smartphones/apple-iphone-16-pro-max-256gb'
  );
  const itemBlock = sc.item as Record<string, unknown>;
  assert.equal(itemBlock.buyer_rating_5, 4.8);
  assert.equal(itemBlock.buyer_rating_display, '★ 4.8/5');
  assert.equal(itemBlock.expert_rating_5, 4.6);
  assert.equal(itemBlock.expert_rating_display, '★ 4.6/5');

  const pointsBlock = sc.clustered_points as Record<string, unknown>;
  assert.equal(pointsBlock.source, 'product_points');
  assert.equal(pointsBlock.method, 'ai');
  const pros = pointsBlock.pros as Array<Record<string, unknown>>;
  const cons = pointsBlock.cons as Array<Record<string, unknown>>;
  assert.equal(pros.length, 1);
  assert.equal(
    pros[0]?.label,
    'Thời lượng pin thực tế vượt 1,5 ngày sử dụng hỗn hợp'
  );
  assert.equal(pros[0]?.reviewer_count, 19);
  assert.equal(cons.length, 1);
  assert.equal(
    cons[0]?.label,
    'Trọng lượng 227g hơi đầm tay khi cầm một tay lâu'
  );

  const highlightsBlock = sc.review_highlights as Record<string, unknown>;
  assert.equal(highlightsBlock.selection_tier, 'high_trust_verified');
  const items = highlightsBlock.items as Array<Record<string, unknown>>;
  assert.equal(items.length, 1);
  assert.equal(items[0]?.id, 'rev-high');
  assert.equal(items[0]?.rating_5, 5);
  assert.equal(items[0]?.rating_display, '★ 5.0/5');
  assert.ok(
    String(items[0]?.canonical_citation_url).startsWith(
      'https://rate.vn/smartphones/apple-iphone-16-pro-max-256gb'
    )
  );

  const serialized = JSON.stringify(sc);
  assert.equal(
    TEN_SCALE_FORBIDDEN_RE.test(serialized),
    false,
    'Must never expose /10 ratings in review highlights output'
  );
  assert.equal(
    /[\u2013\u2014]/.test(serialized),
    false,
    'Must never emit em-dashes or en-dashes'
  );

  // Fallback to reviewSummary pros/cons + Tier 2 verified review fallback + automated benchmark labeling
  const fallbackResult = await executeGetItemReviewHighlights(
    { slug: 'vietnix-nvme-vps-4gb', limit: 5, locale: 'vi' },
    readers as unknown as McpInsightsDataReaders
  );
  assert.equal(fallbackResult.structuredContent.ok, true);
  const fbPoints = fallbackResult.structuredContent.clustered_points as Record<
    string,
    unknown
  >;
  assert.equal(fbPoints.source, 'review_summary_fallback');
  const fbHighlights = fallbackResult.structuredContent
    .review_highlights as Record<string, unknown>;
  assert.equal(fbHighlights.selection_tier, 'verified_fallback');
  const fbItem = fallbackResult.structuredContent.item as Record<
    string,
    unknown
  >;
  assert.equal(fbItem.expert_rating_5, 4.4);
  assert.equal(fbItem.expert_rating_display, '★ 4.4/5');
  assert.equal(
    fbItem.expert_methodology_url,
    'https://rate.vn/methodology#automated-benchmark'
  );
  assert.equal(
    TEN_SCALE_FORBIDDEN_RE.test(
      JSON.stringify(fallbackResult.structuredContent)
    ),
    false
  );

  // Invalid limit (0 or 11) returns JSON-RPC -32602
  for (const badLimit of [0, 11]) {
    const badRes = await handleMcpHttpPost(
      makeMcpRequest({
        jsonrpc: '2.0',
        id: 'irh-bad',
        method: 'tools/call',
        params: {
          name: 'get_item_review_highlights',
          arguments: {
            slug: 'apple-iphone-16-pro-max-256gb',
            limit: badLimit,
          },
        },
      }),
      opts
    );
    const badJson = (await badRes.json()) as { error?: { code: number } };
    assert.equal(badJson.error?.code, -32602);
  }
}

function testRegistryAndDiscoveryParity(): void {
  assert.equal(MCP_TOOL_DEFINITIONS.length, 21);
  const names = MCP_TOOL_DEFINITIONS.map((t) => t.name);
  assert.ok(names.includes('get_price_history_summary'));
  assert.ok(names.includes('get_item_review_highlights'));
  assert.ok(names.includes('verify_product_origin'));
  assert.ok(names.includes('match_shopping_intent'));
  assert.ok(names.includes('advise_buy_or_wait'));

  const descriptor = buildRateWellKnownMcpDescriptor();
  const tools = descriptor.tools as ReadonlyArray<{ name: string }>;
  assert.equal(tools.length, 21);

  const llmsTxt = buildRateLlmsTxt();
  const llmsFullTxt = buildRateLlmsFullTxt();
  for (const doc of [llmsTxt, llmsFullTxt]) {
    assert.ok(doc.includes('get_price_history_summary'));
    assert.ok(doc.includes('get_item_review_highlights'));
    assert.ok(doc.includes('verify_product_origin'));
    assert.ok(doc.includes('match_shopping_intent'));
    assert.ok(doc.includes('advise_buy_or_wait'));
    assert.ok(doc.includes('16 localized tools'));
    assert.equal(TEN_SCALE_FORBIDDEN_RE.test(doc), false);
    assert.equal(/[\u2013\u2014]/.test(doc), false);
  }
}

async function testPaginatedPriceHistoryWindowAndCompareTokenFallback(): Promise<void> {
  // 1. Paginated 90-day window reader: 2,400 in-window rows across 3 PostgREST pages (1000 + 1000 + 400)
  // where row #12 (day 82) holds the 90-day floor (24,990,000 VND) and an older row outside the 90-day
  // window holds the all-time low (23,490,000 VND). Ensures zero 1,000-row truncation.
  const nowMs = Date.parse(FIXED_NOW_ISO);
  const dayMs = 86_400_000;
  const windowStartIso = new Date(nowMs - 90 * dayMs).toISOString();
  const windowEndIso = FIXED_NOW_ISO;

  interface MockHistoryRow {
    id: number;
    product_id: string;
    price: number;
    price_original: number | null;
    recorded_at: string;
    source: string;
  }

  const allDbRows: MockHistoryRow[] = [
    // Outside the 90-day window (140 days ago): all-time low
    {
      id: 1,
      product_id: 'off-dense-1',
      price: 23_490_000,
      price_original: 28_990_000,
      recorded_at: new Date(nowMs - 140 * dayMs).toISOString(),
      source: 'crawler',
    },
    // Outside the 90-day window (120 days ago): all-time high
    {
      id: 2,
      product_id: 'off-dense-1',
      price: 35_990_000,
      price_original: null,
      recorded_at: new Date(nowMs - 120 * dayMs).toISOString(),
      source: 'crawler',
    },
  ];

  // 2,400 rows inside [now - 85d, now - 1h], ordered chronologically.
  // Early row idx=11 (~84.6d ago, on page 1 when ascending, which a 1,000-newest-row query would drop!)
  // carries the 90-day minimum 24,990,000 VND; later rows oscillate between 26.99M and 29.99M VND.
  const start85dMs = nowMs - 85 * dayMs;
  const stepMs = Math.floor((84 * dayMs) / 2_400);
  for (let idx = 0; idx < 2_400; idx += 1) {
    const price = idx === 11 ? 24_990_000 : 26_990_000 + (idx % 4) * 1_000_000;
    allDbRows.push({
      id: 100 + idx,
      product_id: idx % 2 === 0 ? 'off-dense-1' : 'off-dense-2',
      price,
      price_original: 31_990_000,
      recorded_at: new Date(start85dMs + idx * stepMs).toISOString(),
      source: 'crawler',
    });
  }

  let pagedRangeCalls = 0;
  const mockClient: Pick<RateSchemaClient, 'from'> = {
    from: (table: string) => {
      assert.equal(table, 'price_history');
      let productFilter: string[] = [];
      let gteIso: string | null = null;
      let lteIso: string | null = null;
      let wantsCount = false;
      const orderings: Array<{ col: string; ascending: boolean }> = [];
      let rangeBounds: { from: number; to: number } | null = null;
      let limitCount: number | null = null;

      const execute = () => {
        let filtered = allDbRows.filter(
          (r) =>
            productFilter.includes(r.product_id) &&
            r.price > 0 &&
            (gteIso === null || r.recorded_at >= gteIso) &&
            (lteIso === null || r.recorded_at <= lteIso)
        );
        filtered = [...filtered].sort((a, b) => {
          for (const ord of orderings) {
            const av = a[ord.col as keyof MockHistoryRow] ?? '';
            const bv = b[ord.col as keyof MockHistoryRow] ?? '';
            if (av < bv) return ord.ascending ? -1 : 1;
            if (av > bv) return ord.ascending ? 1 : -1;
          }
          return 0;
        });
        const total = filtered.length;
        if (rangeBounds) {
          pagedRangeCalls += 1;
          // Enforce PostgREST 1,000-row max_rows ceiling per page
          const hardTo = Math.min(rangeBounds.to, rangeBounds.from + 999);
          const sliced = filtered.slice(rangeBounds.from, hardTo + 1);
          return {
            data: sliced,
            error: null,
            ...(wantsCount ? { count: total } : {}),
          };
        }
        if (limitCount !== null) {
          return {
            data: filtered.slice(0, limitCount),
            error: null,
          };
        }
        return { data: filtered.slice(0, 1000), error: null };
      };

      const builder = {
        select: (_cols: string, opts?: { count?: string }) => {
          wantsCount = opts?.count === 'exact';
          return builder;
        },
        in: (_col: string, vals: string[]) => {
          productFilter = vals;
          return builder;
        },
        gte: (_col: string, iso: string) => {
          gteIso = iso;
          return builder;
        },
        lte: (col: string, val: string | number) => {
          if (col === 'recorded_at' && typeof val === 'string') {
            lteIso = val;
          }
          return builder;
        },
        gt: () => builder,
        order: (col: string, opts?: { ascending?: boolean }) => {
          orderings.push({ col, ascending: opts?.ascending !== false });
          return builder;
        },
        range: (from: number, to: number) => {
          rangeBounds = { from, to };
          return Promise.resolve(execute());
        },
        limit: (n: number) => {
          limitCount = n;
          return Promise.resolve(execute());
        },
      };
      return builder as unknown as ReturnType<RateSchemaClient['from']>;
    },
  };

  const denseOffers: MerchantOffer[] = [
    makeOffer({
      id: 'off-dense-1',
      merchant_id: 'merchant-tgdd',
      platform: 'tgdd',
      price_current: 27_490_000,
      price_observed_at: '2026-12-17T05:30:00.000Z',
    }),
    makeOffer({
      id: 'off-dense-2',
      merchant_id: 'merchant-cps',
      platform: 'cellphones',
      merchant_name: 'CellphoneS',
      price_current: 27_990_000,
      price_observed_at: '2026-12-17T05:15:00.000Z',
    }),
  ];

  const pagedHistory = await queryMasterProductPriceHistoryWindow(
    'mp-dense-phone',
    denseOffers,
    windowStartIso,
    windowEndIso,
    mockClient
  );
  assert.equal(pagedRangeCalls, 3, 'Expected 3 PostgREST pages for 2,400 rows');
  assert.equal(pagedHistory.points.length, 2_400);
  assert.equal(pagedHistory.lowestEverPrice, 23_490_000);
  assert.equal(pagedHistory.highestEverPrice, 35_990_000);

  const denseProduct = makeMasterProduct({
    id: 'mp-dense-phone',
    slug: 'dense-flagship-phone-256gb',
    name: 'Dense Flagship Phone 256GB',
    categorySlug: 'smartphones',
    min_price: 27_490_000,
    max_price: 29_990_000,
  });

  // 2. End-to-end via `getMasterProductPriceHistoryWindow` + resilient fallback when `resolveCompareTokenTarget` rejects
  const resilientReaders: McpInsightsDataReaders = {
    nowIso: () => FIXED_NOW_ISO,
    resolveCompareTokenTarget: async () => {
      throw new Error('transient compare token resolver outage');
    },
    getCachedMasterProductBySlug: async (slug) =>
      slug === 'dense-flagship-phone-256gb' ? denseProduct : null,
    getCachedMasterProductOffers: async () => denseOffers,
    getCachedMasterProductPriceHistory: async () =>
      makeEmptyPriceHistory({
        points: pagedHistory.points.slice(-1000),
      }),
    getMasterProductPriceHistoryWindow: (id, offers, startIso, endIso) =>
      queryMasterProductPriceHistoryWindow(
        id,
        offers,
        startIso,
        endIso,
        mockClient
      ),
    getCachedMasterProductPoints: async () => ({ rows: [], reviewCount: 0 }),
    getCachedMasterProductReviews: async () => [],
    getCachedMasterProductReviewSummary: async () => makeReviewSummary(),
  };

  const denseResult = await executeGetPriceHistorySummary(
    { slug: 'dense-flagship-phone-256gb', days: 90, locale: 'en' },
    resilientReaders
  );
  assert.equal(denseResult.structuredContent.ok, true);
  const denseSummary = denseResult.structuredContent.price_summary as Record<
    string,
    unknown
  >;
  assert.equal(denseSummary.history_point_count, 2_400);
  assert.equal(denseSummary.window_truncated, false);
  // Proves day-82 minimum (24,990,000 VND) was preserved instead of being truncated at 1,000 newest rows (26,990,000 VND)
  assert.equal(denseSummary.min_price_vnd, 24_990_000);
  assert.equal(denseSummary.lowest_ever_price_vnd, 23_490_000);
  assert.equal(denseSummary.highest_ever_price_vnd, 35_990_000);

  // 3. Window cap truncation invariant: when a window exceeds `maxRowsCap` (tested at 1,500),
  // descending pagination retains the NEWEST 1,500 observations (preserving latest freshness)
  // while flagging `window_truncated: true` and downgrading `price_signal` to `'insufficient_data'`.
  const cappedHistory = await queryMasterProductPriceHistoryWindow(
    'mp-dense-phone',
    denseOffers,
    windowStartIso,
    windowEndIso,
    mockClient,
    1_500
  );
  assert.equal(cappedHistory.points.length, 1_500);
  assert.equal(cappedHistory.windowTruncated, true);
  assert.equal(
    cappedHistory.points[cappedHistory.points.length - 1]?.recorded_at,
    pagedHistory.points[pagedHistory.points.length - 1]?.recorded_at
  );

  const cappedResult = await executeGetPriceHistorySummary(
    { slug: 'dense-flagship-phone-256gb', days: 90, locale: 'en' },
    {
      ...resilientReaders,
      getMasterProductPriceHistoryWindow: (id, offers, startIso, endIso) =>
        queryMasterProductPriceHistoryWindow(
          id,
          offers,
          startIso,
          endIso,
          mockClient,
          1_500
        ),
    }
  );
  const cappedSummary = cappedResult.structuredContent.price_summary as Record<
    string,
    unknown
  >;
  assert.equal(cappedSummary.window_truncated, true);
  assert.equal(cappedSummary.price_signal, 'insufficient_data');
  assert.equal(cappedSummary.current_price_percentile, null);

  // 4. Legacy 1,000-row custom reader fallback (`getCachedMasterProductPriceHistory` without
  // `getMasterProductPriceHistoryWindow`): when 1,000 newest rows do not reach `windowStartIso`
  // for `days: 90`, `adaptLegacyPriceHistoryToWindow` marks `window_truncated: true` and
  // downgrades `price_signal` to `'insufficient_data'`.
  const legacyCappedRes = await handleMcpHttpPost(
    makeMcpRequest({
      jsonrpc: '2.0',
      id: 'phs-legacy-capped',
      method: 'tools/call',
      params: {
        name: 'get_price_history_summary',
        arguments: {
          slug: 'dense-flagship-phone-256gb',
          days: 90,
          locale: 'en',
        },
      },
    }),
    makeOpts({
      nowIso: () => FIXED_NOW_ISO,
      getCachedMasterProductBySlug: async (slug) =>
        slug === 'dense-flagship-phone-256gb' ? denseProduct : null,
      getCachedMasterProductOffers: async () => denseOffers,
      getCachedMasterProductPriceHistory: async () =>
        makeEmptyPriceHistory({
          lowestEverPrice: 23_490_000,
          highestEverPrice: 35_990_000,
          currentLowestPrice: 27_490_000,
          points: pagedHistory.points.slice(-1000),
        }),
    })
  );
  const legacyCappedJson = (await legacyCappedRes.json()) as {
    result: { structuredContent: Record<string, unknown> };
  };
  const legacyCappedSummary = legacyCappedJson.result.structuredContent
    .price_summary as Record<string, unknown>;
  assert.equal(legacyCappedSummary.window_truncated, true);
  assert.equal(legacyCappedSummary.price_signal, 'insufficient_data');
  assert.equal(legacyCappedSummary.current_price_percentile, null);

  const resilientHighlights = await executeGetItemReviewHighlights(
    { slug: 'dense-flagship-phone-256gb', limit: 3, locale: 'en' },
    resilientReaders
  );
  assert.equal(resilientHighlights.structuredContent.ok, true);

  // 5. Large-window median regression (>5,000 samples): 5,000 samples at 1,000,000 VND
  // followed by 5,001 samples at 2,000,000 VND must yield median 2,000,000 VND (never
  // silently capping median computation at the first 5,000 elements).
  const largeMedianPoints = Array.from({ length: 10_001 }, (_, idx) => ({
    id: idx + 1,
    product_id: 'off-dense-1',
    price: idx < 5_000 ? 1_000_000 : 2_000_000,
    recorded_at: new Date(
      start85dMs + idx * Math.floor((80 * dayMs) / 10_001)
    ).toISOString(),
    source: 'crawler',
  }));
  const largeMedianSummary = computePriceHistoryWindowSummary({
    days: 90,
    snapshotIso: FIXED_NOW_ISO,
    currency: 'VND',
    historyPoints: largeMedianPoints,
    plausibleInStockOffers: [
      makeOffer({
        id: 'off-dense-1',
        price_current: 2_000_000,
        price_observed_at: FIXED_NOW_ISO,
      }),
    ],
  });
  assert.equal(largeMedianSummary.windowTruncated, false);
  assert.equal(largeMedianSummary.sampleCount, 10_001);
  assert.equal(largeMedianSummary.minPrice, 1_000_000);
  assert.equal(largeMedianSummary.medianPrice, 2_000_000);
  assert.equal(largeMedianSummary.maxPrice, 2_000_000);

  // 6. Multi-chunk global row cap (>150 offers across 2 chunks): total rows fetched across
  // all chunks combined must be bounded by `maxWindowRowsOverride` (1,200), not `1,200 * 2`.
  const multiChunkOffers: MerchantOffer[] = Array.from(
    { length: 160 },
    (_, idx) =>
      makeOffer({
        id: `off-chunk-${idx + 1}`,
        merchant_id: `merchant-chunk-${idx + 1}`,
        platform: 'shopee',
        price_current: 20_000_000 + (idx % 5) * 100_000,
        price_observed_at: FIXED_NOW_ISO,
      })
  );
  const multiChunkRows: MockHistoryRow[] = [];
  for (let i = 0; i < 900; i += 1) {
    multiChunkRows.push({
      id: 10_000 + i,
      product_id: 'off-chunk-1',
      price: 20_000_000,
      price_original: null,
      recorded_at: new Date(start85dMs + i * 60_000).toISOString(),
      source: 'crawler',
    });
    multiChunkRows.push({
      id: 20_000 + i,
      product_id: 'off-chunk-155',
      price: 20_500_000,
      price_original: null,
      recorded_at: new Date(start85dMs + (900 + i) * 60_000).toISOString(),
      source: 'crawler',
    });
  }
  let totalMultiChunkRowsReturned = 0;
  const multiChunkClient: Pick<RateSchemaClient, 'from'> = {
    from: () => {
      let filterIds: string[] = [];
      let gteVal: string | null = null;
      let lteVal: string | null = null;
      let wantsCount = false;
      let rangeBounds: { from: number; to: number } | null = null;
      let limitVal: number | null = null;
      const run = () => {
        const matched = multiChunkRows.filter(
          (r) =>
            filterIds.includes(r.product_id) &&
            (gteVal === null || r.recorded_at >= gteVal) &&
            (lteVal === null || r.recorded_at <= lteVal)
        );
        if (rangeBounds) {
          const hardTo = Math.min(rangeBounds.to, rangeBounds.from + 999);
          const sliced = matched.slice(rangeBounds.from, hardTo + 1);
          totalMultiChunkRowsReturned += sliced.length;
          return {
            data: sliced,
            error: null,
            ...(wantsCount ? { count: matched.length } : {}),
          };
        }
        return {
          data: matched.slice(0, limitVal ?? 1),
          error: null,
        };
      };
      const b = {
        select: (_c: string, opts?: { count?: string }) => {
          wantsCount = opts?.count === 'exact';
          return b;
        },
        in: (_c: string, vals: string[]) => {
          filterIds = vals;
          return b;
        },
        gte: (_c: string, iso: string) => {
          gteVal = iso;
          return b;
        },
        lte: (col: string, val: string | number) => {
          if (col === 'recorded_at' && typeof val === 'string') lteVal = val;
          return b;
        },
        gt: () => b,
        order: () => b,
        range: (from: number, to: number) => {
          rangeBounds = { from, to };
          return Promise.resolve(run());
        },
        limit: (n: number) => {
          limitVal = n;
          return Promise.resolve(run());
        },
      };
      return b as unknown as ReturnType<RateSchemaClient['from']>;
    },
  };
  const multiChunkHistory = await queryMasterProductPriceHistoryWindow(
    'mp-multi-chunk',
    multiChunkOffers,
    windowStartIso,
    windowEndIso,
    multiChunkClient,
    1_200
  );
  assert.equal(multiChunkHistory.windowTruncated, true);
  assert.equal(multiChunkHistory.points.length, 1_200);
  assert.equal(
    totalMultiChunkRowsReturned,
    1_200,
    'Expected global cap of 1,200 rows across both 150-offer chunks combined'
  );

  // 7. Dedicated public per-tool rate limit for `get_price_history_summary` (bypassed for internal token).
  const tightHistoryLimiter = new BoundedSlidingWindowRateLimiter({
    windowMs: 60_000,
    maxRequests: 2,
    maxBuckets: 10,
  });
  const baseLimitOpts: HandleMcpRequestOptions = {
    ...makeOpts({
      nowIso: () => FIXED_NOW_ISO,
      getCachedMasterProductBySlug: async (slug) =>
        slug === 'dense-flagship-phone-256gb' ? denseProduct : null,
      getCachedMasterProductOffers: async () => denseOffers,
      getMasterProductPriceHistoryWindow: async () => pagedHistory,
    }),
    priceHistoryRateLimiter: tightHistoryLimiter,
    internalToken: 'internal-secret-token-for-test-001',
  };
  const makeHistoryCall = (extraHeaders?: Record<string, string>) =>
    new NextRequest('https://rate.vn/api/mcp', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        accept: 'application/json',
        'x-forwarded-for': '203.0.113.55',
        ...extraHeaders,
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 'phs-rl',
        method: 'tools/call',
        params: {
          name: 'get_price_history_summary',
          arguments: { slug: 'dense-flagship-phone-256gb', days: 30 },
        },
      }),
    });
  assert.equal(
    (await handleMcpHttpPost(makeHistoryCall(), baseLimitOpts)).status,
    200
  );
  assert.equal(
    (await handleMcpHttpPost(makeHistoryCall(), baseLimitOpts)).status,
    200
  );
  const limitedPublicRes = await handleMcpHttpPost(
    makeHistoryCall(),
    baseLimitOpts
  );
  assert.equal(limitedPublicRes.status, 429);
  const internalBypassRes = await handleMcpHttpPost(
    makeHistoryCall({
      authorization: 'Bearer internal-secret-token-for-test-001',
    }),
    baseLimitOpts
  );
  assert.equal(internalBypassRes.status, 200);

  // 8. Exact multiple of 1,000 matching `chunkCap` (`maxWindowRowsOverride = 1_000`) must NOT
  // falsely mark `windowTruncated = true` when exact row count equals `chunkCap`.
  const exactThousandRows = Array.from({ length: 1_000 }, (_, i) => ({
    id: 50_000 + i,
    product_id: 'off-dense-1',
    price: 27_490_000,
    price_original: null,
    recorded_at: new Date(start85dMs + i * 60_000).toISOString(),
    source: 'crawler',
  }));
  const exactCapClient: Pick<RateSchemaClient, 'from'> = {
    from: () => {
      let wantsCount = false;
      let rangeBounds: { from: number; to: number } | null = null;
      let limitVal: number | null = null;
      const run = () => {
        if (rangeBounds) {
          const hardTo = Math.min(rangeBounds.to, rangeBounds.from + 999);
          return {
            data: exactThousandRows.slice(rangeBounds.from, hardTo + 1),
            error: null,
            ...(wantsCount ? { count: exactThousandRows.length } : {}),
          };
        }
        return {
          data: exactThousandRows.slice(0, limitVal ?? 1),
          error: null,
        };
      };
      const b = {
        select: (_c: string, opts?: { count?: string }) => {
          wantsCount = opts?.count === 'exact';
          return b;
        },
        in: () => b,
        gte: () => b,
        lte: () => b,
        gt: () => b,
        order: () => b,
        range: (from: number, to: number) => {
          rangeBounds = { from, to };
          return Promise.resolve(run());
        },
        limit: (n: number) => {
          limitVal = n;
          return Promise.resolve(run());
        },
      };
      return b as unknown as ReturnType<RateSchemaClient['from']>;
    },
  };
  const exactCapHistory = await queryMasterProductPriceHistoryWindow(
    'mp-dense-phone',
    denseOffers,
    windowStartIso,
    windowEndIso,
    exactCapClient,
    1_000
  );
  assert.equal(exactCapHistory.points.length, 1_000);
  assert.equal(
    exactCapHistory.windowTruncated,
    false,
    'Exact 1,000 rows matching maxWindowRowsOverride=1,000 must not report windowTruncated=true'
  );
}

async function testPaginatedReviewHighlightsBeyondFirstPage(): Promise<void> {
  const ITEM_UUID = '11111111-2222-4333-8444-555555555555';

  interface MockDbReviewRow {
    id: string;
    cluster_id: string | null;
    product_id: string | null;
    item_id: string | null;
    rating_star: number;
    rating_exact: number | null;
    comment: string;
    variation: string | null;
    created_at: string;
    edited_at: string | null;
    origin: string;
    reviewer_type: string;
    upvotes: number;
    downvotes: number;
    report_count: number;
    helpfulness_weight: number | null;
    verdict: string | null;
    review_flags: Record<string, unknown> | null;
    review_points: Array<Record<string, unknown>>;
  }

  function createReviewHighlightsMockClient(
    allDbReviews: readonly MockDbReviewRow[],
    itemIdByMaster: Readonly<Record<string, string>> = {}
  ): {
    client: Pick<RateSchemaClient, 'from'>;
    getRangeCalls: () => number;
  } {
    let rangeCalls = 0;
    const client: Pick<RateSchemaClient, 'from'> = {
      from: (table: string) => {
        if (table === 'master_products') {
          let masterId = '';
          const mb = {
            select: () => mb,
            eq: (_col: string, val: string) => {
              masterId = val;
              return mb;
            },
            maybeSingle: () =>
              Promise.resolve({
                data: itemIdByMaster[masterId]
                  ? { item_id: itemIdByMaster[masterId] }
                  : null,
                error: null,
              }),
          };
          return mb as unknown as ReturnType<RateSchemaClient['from']>;
        }

        let selectStr = '';
        let wantsCount = false;
        let clusterIdFilter: string | null = null;
        let reviewerTypeFilter: string | null = null;
        let productIdNullOnly = false;
        let itemIdFilter: string | null = null;
        let excludeRatingFalse = false;
        let weightPositiveOrNull = false;

        const rb = {
          select: (cols: string, opts?: { count?: string }) => {
            selectStr = cols;
            wantsCount = opts?.count === 'exact';
            return rb;
          },
          eq: (col: string, val: unknown) => {
            if (col === 'products.cluster_id' && typeof val === 'string') {
              clusterIdFilter = val;
            } else if (col === 'reviewer_type' && typeof val === 'string') {
              reviewerTypeFilter = val;
            }
            return rb;
          },
          not: (col: string, op: string, val: unknown) => {
            if (
              col === 'review_flags.include_in_rating' &&
              op === 'is' &&
              val === false
            ) {
              excludeRatingFalse = true;
            }
            return rb;
          },
          is: (col: string, val: unknown) => {
            if (col === 'product_id' && val === null) {
              productIdNullOnly = true;
            }
            return rb;
          },
          filter: (col: string, op: string, val: unknown) => {
            if (col === 'item_id' && op === 'eq' && typeof val === 'string') {
              itemIdFilter = val;
            }
            return rb;
          },
          or: (expr: string) => {
            if (expr.includes('helpfulness_weight.gt.0')) {
              weightPositiveOrNull = true;
            }
            return rb;
          },
          order: () => rb,
          range: (from: number, to: number) => {
            rangeCalls += 1;
            const requireInnerFlags = selectStr.includes('review_flags!inner');
            const requireInnerProducts = selectStr.includes('products!inner');
            const matched = allDbReviews
              .filter((r) => {
                if (requireInnerProducts && r.product_id === null) return false;
                if (
                  clusterIdFilter !== null &&
                  r.cluster_id !== clusterIdFilter
                ) {
                  return false;
                }
                if (productIdNullOnly && r.product_id !== null) return false;
                if (itemIdFilter !== null && r.item_id !== itemIdFilter) {
                  return false;
                }
                if (
                  reviewerTypeFilter !== null &&
                  r.reviewer_type !== reviewerTypeFilter
                ) {
                  return false;
                }
                if (requireInnerFlags && !r.review_flags) return false;
                if (
                  excludeRatingFalse &&
                  r.review_flags &&
                  r.review_flags.include_in_rating === false
                ) {
                  return false;
                }
                if (
                  weightPositiveOrNull &&
                  r.helpfulness_weight !== null &&
                  !(r.helpfulness_weight > 0)
                ) {
                  return false;
                }
                return true;
              })
              .sort((a, b) => {
                const wa = a.helpfulness_weight ?? -1;
                const wb = b.helpfulness_weight ?? -1;
                if (wb !== wa) return wb - wa;
                if (b.upvotes !== a.upvotes) return b.upvotes - a.upvotes;
                return b.created_at.localeCompare(a.created_at);
              });
            const hardTo = Math.min(to, from + 999);
            const sliced = matched.slice(from, hardTo + 1);
            return Promise.resolve({
              data: sliced,
              error: null,
              ...(wantsCount ? { count: matched.length } : {}),
            });
          },
        };
        return rb as unknown as ReturnType<RateSchemaClient['from']>;
      },
    };
    return { client, getRangeCalls: () => rangeCalls };
  }

  // Case 1: 120 reviews where the newest 60 (covering the entire 50-row default page 1)
  // are unanalyzed/fake/unverified noise, while older reviews #61..#65 are high-trust
  // verified buyer reviews plus 1 item-direct expert review without a `review_flags` row.
  const baseNewestMs = Date.parse('2026-12-16T12:00:00.000Z');
  const dbRowsCase1: MockDbReviewRow[] = [];
  for (let i = 0; i < 60; i += 1) {
    const isFake = i % 2 === 0;
    dbRowsCase1.push({
      id: `rev-noise-${i + 1}`,
      cluster_id: 'mp-paged-reviews',
      product_id: 'prod-listing-1',
      item_id: null,
      rating_star: 5,
      rating_exact: null,
      comment: isFake
        ? 'Shop giao nhanh đóng gói kỹ sẽ ủng hộ tiếp lần sau'
        : 'Mới đặt hàng chờ dùng thử thêm vài hôm nữa',
      variation: '256GB',
      created_at: new Date(baseNewestMs - i * 60_000).toISOString(),
      edited_at: null,
      origin: isFake ? 'crawl' : 'community',
      reviewer_type: 'user',
      upvotes: 0,
      downvotes: 0,
      report_count: 0,
      helpfulness_weight: 0,
      verdict: null,
      review_flags: isFake
        ? {
            verdict: 'fake',
            fake_probability: 0.94,
            flag_category: 'seeding_fake',
            include_in_rating: false,
            signals: { verified_purchase: false },
          }
        : {
            verdict: 'unanalyzed',
            fake_probability: null,
            flag_category: 'authentic',
            include_in_rating: false,
            signals: null,
          },
      review_points: [],
    });
  }
  for (let i = 0; i < 5; i += 1) {
    dbRowsCase1.push({
      id: `rev-older-verified-${61 + i}`,
      cluster_id: 'mp-paged-reviews',
      product_id: 'prod-listing-1',
      item_id: null,
      rating_star: 5,
      rating_exact: 4.8,
      comment:
        'Đã dùng thực tế 3 tháng: pin onscreen liên tục đạt hơn 9 tiếng, camera chụp đêm rất sạch nhiễu và màn hình chống chói ngoài trời cực tốt.',
      variation: '256GB Titan Tự Nhiên',
      created_at: new Date(baseNewestMs - (90 + i) * 86_400_000).toISOString(),
      edited_at: null,
      origin: 'crawl',
      reviewer_type: 'user',
      upvotes: 12 - i,
      downvotes: 0,
      report_count: 0,
      helpfulness_weight: 1.85 - i * 0.05,
      verdict: null,
      review_flags: {
        verdict: 'authentic',
        fake_probability: 0.05,
        flag_category: 'authentic',
        include_in_rating: true,
        signals: { verified_purchase: true, authenticity_score: 0.94 },
      },
      review_points: [
        {
          kind: 'pro',
          criterion_key: 'battery',
          body: 'Pin onscreen thực tế hơn 9 tiếng',
          method: 'writer',
        },
      ],
    });
  }
  dbRowsCase1.push({
    id: 'rev-older-item-direct-expert',
    cluster_id: null,
    product_id: null,
    item_id: ITEM_UUID,
    rating_star: 5,
    rating_exact: 4.9,
    comment:
      'Đo lab sau 60 ngày sử dụng: độ sáng HDR đỉnh đạt 1850 nits, nhiệt độ mặt lưng dưới 39 độ C khi quay 4K60 liên tục 25 phút.',
    variation: null,
    created_at: new Date(baseNewestMs - 120 * 86_400_000).toISOString(),
    edited_at: null,
    origin: 'community',
    reviewer_type: 'expert',
    upvotes: 24,
    downvotes: 0,
    report_count: 0,
    helpfulness_weight: 2.35,
    verdict: 'Pin và tản nhiệt dẫn đầu phân khúc flagship năm nay',
    review_flags: null,
    review_points: [],
  });

  const mockCase1 = createReviewHighlightsMockClient(dbRowsCase1, {
    'mp-paged-reviews': ITEM_UUID,
  });

  // Simulate `getCachedMasterProductReviews` returning ONLY the newest 50 noise reviews
  const newest50Only: ReviewItem[] = dbRowsCase1.slice(0, 50).map((r) => ({
    id: r.id,
    author_name: 'Buyer',
    rating_star: r.rating_star,
    rating_exact: r.rating_exact,
    comment: r.comment,
    variation: r.variation,
    created_at: r.created_at,
    edited_at: null,
    seller_reply: null,
    seller_reply_at: null,
    origin: 'crawl',
    reviewer_type: 'user',
    upvotes: 0,
    downvotes: 0,
    report_count: 0,
    helpfulness_weight: 0,
    include_in_rating: false,
    criteria_ratings: {},
    criteria_version: null,
    verdict: 'fake',
    fake_probability: 0.94,
    flag_category: 'seeding_fake',
    reason: null,
    signals: { verified_purchase: false },
    images: [],
    value_tier: null,
  }));

  const pagedProduct = makeMasterProduct({
    id: 'mp-paged-reviews',
    slug: 'paged-flagship-phone-256gb',
    name: 'Paged Flagship Phone 256GB',
    categorySlug: 'smartphones',
  });

  const case1Res = await handleMcpHttpPost(
    makeMcpRequest({
      jsonrpc: '2.0',
      id: 'irh-paged-1',
      method: 'tools/call',
      params: {
        name: 'get_item_review_highlights',
        arguments: {
          slug: 'paged-flagship-phone-256gb',
          limit: 4,
          locale: 'en',
        },
      },
    }),
    makeOpts({
      nowIso: () => FIXED_NOW_ISO,
      getCachedMasterProductBySlug: async (slug) =>
        slug === 'paged-flagship-phone-256gb' ? pagedProduct : null,
      getCachedMasterProductReviews: async () => newest50Only,
      getMasterProductReviewHighlights: (id, itemId) =>
        queryMasterProductReviewHighlights(id, itemId, mockCase1.client),
      getCachedMasterProductReviewSummary: async () =>
        makeReviewSummary({ total_analyzed: 120, authentic_pct: 65 }),
    })
  );
  assert.equal(case1Res.status, 200);
  const case1Json = (await case1Res.json()) as {
    result: { structuredContent: Record<string, unknown> };
  };
  const case1Highlights = case1Json.result.structuredContent
    .review_highlights as Record<string, unknown>;
  assert.equal(
    case1Highlights.selection_tier,
    'high_trust_verified',
    'Must discover older high-trust verified reviews beyond the newest 50 noise reviews'
  );
  assert.equal(case1Highlights.eligible_verified_count, 6);
  assert.equal(case1Highlights.high_trust_verified_count, 6);
  assert.equal(case1Highlights.returned_count, 4);
  const case1Items = case1Highlights.items as Array<Record<string, unknown>>;
  assert.equal(case1Items[0]?.id, 'rev-older-item-direct-expert');
  assert.equal(
    case1Items[0]?.canonical_citation_url,
    'https://rate.vn/smartphones/paged-flagship-phone-256gb#jreviews-section'
  );

  // Case 2: Tier upgrade beyond page 1 AND >1,000 eligible rows multi-page PostgREST scan.
  // Page 1 (newest 50) + first 1,100 eligible rows contain only `verified_fallback` reviews
  // (`authenticity_score: 0.55 < 0.7`), while row #1,150 (PostgREST page 2) is an older
  // `high_trust_verified` review (`authenticity_score: 0.93 >= 0.7`).
  const dbRowsCase2: MockDbReviewRow[] = [];
  for (let i = 0; i < 1_150; i += 1) {
    dbRowsCase2.push({
      id: `rev-fallback-${i + 1}`,
      cluster_id: 'mp-tier-upgrade',
      product_id: 'prod-listing-2',
      item_id: null,
      rating_star: 4,
      rating_exact: null,
      comment:
        'Máy dùng ổn định cho công việc văn phòng, pin đủ một ngày làm việc cơ bản.',
      variation: '128GB',
      created_at: new Date(baseNewestMs - i * 60_000).toISOString(),
      edited_at: null,
      origin: 'crawl',
      reviewer_type: 'user',
      upvotes: 2,
      downvotes: 0,
      report_count: 0,
      helpfulness_weight: 1.49,
      verdict: null,
      review_flags: {
        verdict: 'authentic',
        fake_probability: 0.45,
        flag_category: 'authentic',
        include_in_rating: true,
        signals: { verified_purchase: true, authenticity_score: 0.55 },
      },
      review_points: [],
    });
  }
  dbRowsCase2.push({
    id: 'rev-page2-high-trust',
    cluster_id: 'mp-tier-upgrade',
    product_id: 'prod-listing-2',
    item_id: null,
    rating_star: 5,
    rating_exact: 4.7,
    comment:
      'Đánh giá chi tiết sau 4 tháng: loa kép âm lượng lớn không rè, màn hình 120Hz mượt mà và sạc nhanh 45W đầy 70% trong đúng 30 phút.',
    variation: '256GB',
    created_at: new Date(baseNewestMs - 180 * 86_400_000).toISOString(),
    edited_at: null,
    origin: 'crawl',
    reviewer_type: 'user',
    upvotes: 0,
    downvotes: 0,
    report_count: 0,
    helpfulness_weight: 1.0,
    verdict: null,
    review_flags: {
      verdict: 'authentic',
      fake_probability: 0.06,
      flag_category: 'authentic',
      include_in_rating: true,
      signals: { verified_purchase: true, authenticity_score: 0.93 },
    },
    review_points: [],
  });

  const mockCase2 = createReviewHighlightsMockClient(dbRowsCase2);
  const case2Snapshot = await queryMasterProductReviewHighlights(
    'mp-tier-upgrade',
    null,
    mockCase2.client
  );
  assert.ok(
    mockCase2.getRangeCalls() >= 3,
    'Expected multi-page PostgREST scan across >1,000 eligible review rows'
  );
  assert.equal(
    case2Snapshot.selectionTier,
    'high_trust_verified',
    'Must upgrade from verified_fallback to high_trust_verified using older page-2 high-trust review'
  );
  assert.equal(case2Snapshot.eligibleVerifiedCount, 1_151);
  assert.equal(case2Snapshot.highTrustVerifiedCount, 1);
  assert.equal(case2Snapshot.highlights[0]?.id, 'rev-page2-high-trust');

  // Case 3: Dedicated public per-tool rate limit for `get_item_review_highlights` (bypassed for internal token).
  const tightReviewsLimiter = new BoundedSlidingWindowRateLimiter({
    windowMs: 60_000,
    maxRequests: 2,
    maxBuckets: 10,
  });
  const reviewLimitOpts: HandleMcpRequestOptions = {
    ...makeOpts({
      nowIso: () => FIXED_NOW_ISO,
      getCachedMasterProductBySlug: async (slug) =>
        slug === 'paged-flagship-phone-256gb' ? pagedProduct : null,
      getCachedMasterProductReviews: async () => [],
      getMasterProductReviewHighlights: async () => case2Snapshot,
      getCachedMasterProductReviewSummary: async () => makeReviewSummary(),
    }),
    reviewHighlightsRateLimiter: tightReviewsLimiter,
    internalToken: 'internal-secret-token-for-test-002',
  };
  const makeHighlightsCall = (extraHeaders?: Record<string, string>) =>
    new NextRequest('https://rate.vn/api/mcp', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        accept: 'application/json',
        'x-forwarded-for': '203.0.113.88',
        ...extraHeaders,
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 'irh-rl',
        method: 'tools/call',
        params: {
          name: 'get_item_review_highlights',
          arguments: { slug: 'paged-flagship-phone-256gb', limit: 3 },
        },
      }),
    });
  assert.equal(
    (await handleMcpHttpPost(makeHighlightsCall(), reviewLimitOpts)).status,
    200
  );
  assert.equal(
    (await handleMcpHttpPost(makeHighlightsCall(), reviewLimitOpts)).status,
    200
  );
  assert.equal(
    (await handleMcpHttpPost(makeHighlightsCall(), reviewLimitOpts)).status,
    429
  );
  assert.equal(
    (
      await handleMcpHttpPost(
        makeHighlightsCall({
          authorization: 'Bearer internal-secret-token-for-test-002',
        }),
        reviewLimitOpts
      )
    ).status,
    200
  );
}

async function testWave58bPrePromoteHardening(): Promise<void> {
  // 1. Phone PII redaction handles parenthesized & formatted Vietnamese numbers
  //    across excerpts, writer points, and summaries without touching prices or outer parens.
  const phoneCases: ReadonlyArray<readonly [string, string]> = [
    ['Liên hệ (+84) 912 345 678 để hỗ trợ', 'Liên hệ [redacted] để hỗ trợ'],
    ['Hotline +84 (912) 345 678 giao nhanh', 'Hotline [redacted] giao nhanh'],
    ['Gọi (+84) (0) 912 345 678 ngay', 'Gọi [redacted] ngay'],
    ['Zalo (0912) 345 678 tư vấn', 'Zalo [redacted] tư vấn'],
    ['CSKH (028) 3822-1234 giờ hành chính', 'CSKH [redacted] giờ hành chính'],
    ['Số 0 (912) 345 678 đã xác nhận', 'Số [redacted] đã xác nhận'],
    [
      'Liên hệ sdt0912345678 hoặc zalo+84912345678',
      'Liên hệ sdt[redacted] hoặc zalo[redacted]',
    ],
    ['Gọi 0.912.345.678 ngay', 'Gọi [redacted] ngay'],
    ['Hotline 0912 345 678 24/7', 'Hotline [redacted] 24/7'],
    ['0912345678 - 24/7', '[redacted] - 24/7'],
    ['Gọi 0912345678 (24)', 'Gọi [redacted] (24)'],
    ['Liên hệ 0912 345 678 - 09 8765 4321', 'Liên hệ [redacted] - [redacted]'],
    [
      'Trọng lượng 0.5 0912 345 678 giao tận nơi',
      'Trọng lượng 0.5 [redacted] giao tận nơi',
    ],
    [
      'Ghi chú (gọi 0912 345 678) trước khi giao',
      'Ghi chú (gọi [redacted]) trước khi giao',
    ],
    [
      'Giá máy 29.990.000 VND và 84.990.000 VND chính hãng',
      'Giá máy 29.990.000 VND và 84.990.000 VND chính hãng',
    ],
    [
      'Doanh thu 84.990.000.000 VND hoặc mã 84 123 456 78 giữ nguyên',
      'Doanh thu 84.990.000.000 VND hoặc mã 84 123 456 78 giữ nguyên',
    ],
  ];
  for (const [input, expected] of phoneCases) {
    assert.equal(
      sanitizeReviewHighlightText(input, 320),
      expected,
      `Phone PII redaction mismatch for: ${input}`
    );
  }

  // Verify writer pros/cons, excerpt, and AI summary all redact parenthesized phone PII,
  // and review citation URLs use `#jreviews-section`.
  const phoneProduct = makeMasterProduct({
    id: 'mp-phone-pii-anchor',
    slug: 'test-pii-anchor-phone',
    name: 'Test PII Anchor Phone',
    min_price: 12_990_000,
    max_price: 13_490_000,
  });
  const piiRes = await executeGetItemReviewHighlights(
    { slug: 'test-pii-anchor-phone', limit: 3, locale: 'vi' },
    {
      nowIso: () => FIXED_NOW_ISO,
      getCachedMasterProductBySlug: async (slug) =>
        slug === 'test-pii-anchor-phone' ? phoneProduct : null,
      getCachedMasterProductOffers: async () => [],
      getCachedMasterProductReviews: async () => [
        {
          id: 'rev-pii-1',
          author_name: 'Buyer',
          rating_star: 5,
          rating_exact: 4.8,
          comment: 'Shop hỗ trợ qua (+84) 912 345 678 rất nhanh và nhiệt tình.',
          variation: '256GB',
          created_at: '2026-12-15T10:00:00.000Z',
          origin: 'crawl',
          reviewer_type: 'user',
          is_verified_buyer: true,
          upvotes: 3,
          downvotes: 0,
          report_count: 0,
          helpfulness_weight: 1.5,
          include_in_rating: true,
          criteria_ratings: {},
          verdict: 'authentic',
          fake_probability: 0.05,
          flag_category: 'authentic',
          reason: null,
          signals: { authenticity_score: 0.92 },
          writer_pros: ['CSKH gọi +84 (912) 345 678 xác nhận bảo hành'],
          writer_cons: [],
        } as ReviewItem,
      ],
      getCachedMasterProductReviewSummary: async () => ({
        ...makeReviewSummary({ total_analyzed: 10, authentic_pct: 90 }),
        ai_summary: 'Tổng kết: liên hệ (+84) 912 345 678 để bảo hành.',
      }),
      getCachedMasterProductPriceHistory: async () => ({
        points: [],
        byOffer: {},
        lowestEverPrice: null,
        lowestEverDate: null,
        lowestEverMerchant: null,
        highestEverPrice: null,
        currentMinPrice: null,
        fakeDiscountCount: 0,
        genuineDealCount: 0,
      }),
    }
  );
  assert.equal(piiRes.structuredContent.ok, true);
  assert.equal(
    piiRes.structuredContent.canonical_citation_url,
    'https://rate.vn/smartphones/test-pii-anchor-phone'
  );
  const piiClusteredPoints = piiRes.structuredContent
    .clustered_points as Record<string, unknown>;
  assert.equal(
    piiClusteredPoints.canonical_citation_url,
    'https://rate.vn/smartphones/test-pii-anchor-phone#jreviews-section'
  );
  const piiHighlights = piiRes.structuredContent.review_highlights as Record<
    string,
    unknown
  >;
  assert.equal(
    piiHighlights.canonical_citation_url,
    'https://rate.vn/smartphones/test-pii-anchor-phone#jreviews-section'
  );
  const piiItems = piiHighlights.items as Array<Record<string, unknown>>;
  assert.equal(piiItems.length, 1);
  assert.equal(
    piiItems[0]?.canonical_citation_url,
    'https://rate.vn/smartphones/test-pii-anchor-phone#jreviews-section'
  );
  assert.doesNotMatch(String(piiItems[0]?.excerpt ?? ''), /912/);
  assert.doesNotMatch(
    String((piiItems[0]?.writer_pros as string[])?.[0] ?? ''),
    /912/
  );
  const piiTrustSummary = piiRes.structuredContent.trust_summary as Record<
    string,
    unknown
  >;
  assert.doesNotMatch(String(piiTrustSummary.ai_summary ?? ''), /912/);
  assert.match(String(piiTrustSummary.ai_summary ?? ''), /\[redacted\]/);

  // 2. `reviews.is_verified_buyer` is selected, propagated, and explicit `false`
  //    takes precedence over AI `verdict === 'authentic'` fallback.
  const selectedCols: string[] = [];
  const verifiedBuyerMockClient: Pick<RateSchemaClient, 'from'> = {
    from: (table: string) => {
      if (table === 'master_products') {
        const mb = {
          select: () => mb,
          eq: () => mb,
          maybeSingle: () => Promise.resolve({ data: null, error: null }),
        };
        return mb as unknown as ReturnType<RateSchemaClient['from']>;
      }
      let isExpertQuery = false;
      const rb = {
        select: (cols: string) => {
          selectedCols.push(cols);
          return rb;
        },
        eq: (col: string, val: unknown) => {
          if (col === 'reviewer_type' && val === 'expert') {
            isExpertQuery = true;
          }
          return rb;
        },
        not: () => rb,
        is: () => rb,
        filter: () => rb,
        or: () => rb,
        order: () => rb,
        range: () => {
          if (isExpertQuery) {
            return Promise.resolve({ data: [], error: null, count: 0 });
          }
          return Promise.resolve({
            data: [
              {
                id: 'rev-unverified-crawl-authentic',
                rating_star: 5,
                rating_exact: 4.9,
                comment:
                  'Đánh giá chi tiết màn hình 120Hz rất sáng, loa kép rõ nhưng đây là người chưa mua hàng trên sàn.',
                variation: '256GB',
                created_at: '2026-12-15T10:00:00.000Z',
                edited_at: null,
                origin: 'crawl',
                reviewer_type: 'user',
                is_verified_buyer: false,
                upvotes: 50,
                downvotes: 0,
                report_count: 0,
                helpfulness_weight: 2.0,
                verdict: null,
                review_flags: {
                  verdict: 'authentic',
                  fake_probability: 0.02,
                  flag_category: 'authentic',
                  include_in_rating: true,
                  signals: { authenticity_score: 0.96 },
                },
                review_points: [],
              },
              {
                id: 'rev-verified-crawl-authentic',
                rating_star: 5,
                rating_exact: 4.8,
                comment:
                  'Đã mua dùng 3 tuần, pin trụ trọn ngày và camera chụp đêm ít nhiễu hơn đời cũ.',
                variation: '256GB',
                created_at: '2026-12-14T10:00:00.000Z',
                edited_at: null,
                origin: 'crawl',
                reviewer_type: 'user',
                is_verified_buyer: true,
                upvotes: 10,
                downvotes: 0,
                report_count: 0,
                helpfulness_weight: 1.5,
                verdict: null,
                review_flags: {
                  verdict: 'authentic',
                  fake_probability: 0.04,
                  flag_category: 'authentic',
                  include_in_rating: true,
                  signals: { authenticity_score: 0.94 },
                },
                review_points: [],
              },
              {
                id: 'rev-legacy-community-default-true-non-authentic',
                rating_star: 5,
                rating_exact: 4.9,
                comment:
                  'Đánh giá cộng đồng cũ thừa hưởng mặc định is_verified_buyer=true nhưng chưa qua xác thực authentic.',
                variation: '256GB',
                created_at: '2026-12-13T10:00:00.000Z',
                edited_at: null,
                origin: 'community',
                reviewer_type: 'user',
                is_verified_buyer: true,
                upvotes: 30,
                downvotes: 0,
                report_count: 0,
                helpfulness_weight: 2.0,
                verdict: null,
                review_flags: {
                  verdict: 'unanalyzed',
                  fake_probability: null,
                  flag_category: null,
                  include_in_rating: true,
                  signals: { authenticity_score: 0.91 },
                },
                review_points: [],
              },
            ],
            error: null,
            count: 3,
          });
        },
      };
      return rb as unknown as ReturnType<RateSchemaClient['from']>;
    },
  };

  const verifiedBuyerSnapshot = await queryMasterProductReviewHighlights(
    'mp-verified-buyer-precedence',
    null,
    verifiedBuyerMockClient
  );
  assert.ok(
    selectedCols.length > 0 &&
      selectedCols.every((c) => c.includes('is_verified_buyer')),
    'All highlight review queries must select is_verified_buyer'
  );
  assert.equal(verifiedBuyerSnapshot.eligibleVerifiedCount, 1);
  assert.deepEqual(
    verifiedBuyerSnapshot.highlights.map((h) => h.id),
    ['rev-verified-crawl-authentic']
  );

  // Direct unit check: explicit `is_verified_buyer: false` overrides AI `verdict: 'authentic'`,
  // while `is_verified_buyer: null` still falls back to `verdict: 'authentic'`.
  const directHighlightRes = selectVerifiedReviewHighlights(
    [
      {
        id: 'rev-explicit-false',
        rating_star: 5,
        comment: 'Chi tiết đầy đủ nhưng is_verified_buyer=false từ sàn TMĐT.',
        created_at: '2026-12-15T10:00:00.000Z',
        reviewer_type: 'user',
        is_verified_buyer: false,
        verdict: 'authentic',
        include_in_rating: true,
        helpfulness_weight: 2.0,
        signals: { authenticity_score: 0.95 },
      },
      {
        id: 'rev-legacy-community-negative-signal',
        rating_star: 5,
        comment:
          'Đánh giá cộng đồng cũ thừa hưởng is_verified_buyer=true nhưng signals.verified_purchase=false.',
        created_at: '2026-12-15T09:00:00.000Z',
        reviewer_type: 'user',
        origin: 'community',
        is_verified_buyer: true,
        verdict: 'authentic',
        include_in_rating: true,
        helpfulness_weight: 2.0,
        signals: { authenticity_score: 0.95, verified_purchase: false },
      },
      {
        id: 'rev-legacy-community-unanalyzed',
        rating_star: 5,
        comment:
          'Đánh giá cộng đồng cũ thừa hưởng is_verified_buyer=true nhưng verdict không phải authentic.',
        created_at: '2026-12-15T08:00:00.000Z',
        reviewer_type: 'user',
        origin: 'community',
        is_verified_buyer: true,
        verdict: 'unanalyzed',
        include_in_rating: true,
        helpfulness_weight: 2.0,
        signals: { authenticity_score: 0.91 },
      },
      {
        id: 'rev-null-fallback',
        rating_star: 5,
        comment:
          'Đánh giá cộng đồng không có cờ sàn nhưng AI xác nhận authentic.',
        created_at: '2026-12-14T10:00:00.000Z',
        reviewer_type: 'user',
        origin: 'community',
        is_verified_buyer: null,
        verdict: 'authentic',
        include_in_rating: true,
        helpfulness_weight: 1.5,
        signals: { authenticity_score: 0.9 },
      },
    ],
    { limit: 5, citationUrl: 'https://rate.vn/smartphones/test-phone' }
  );
  assert.deepEqual(
    directHighlightRes.highlights.map((h) => h.id),
    ['rev-null-fallback']
  );
  assert.equal(
    directHighlightRes.highlights[0]?.canonical_citation_url,
    'https://rate.vn/smartphones/test-phone#jreviews-section'
  );

  // 3. Sold-out / discontinued unflagged bait listing (100,000 VND alongside 10,000,000 VND active
  //    offers) MUST be excluded from `queryMasterProductPriceHistoryWindow` and `executeGetPriceHistorySummary`.
  //    Anchor timestamps relative to live `Date.now()` so offer freshness checks stay deterministic forever.
  const liveNowMs = Date.now();
  const liveNowIso = new Date(liveNowMs).toISOString();
  const liveWindowStartIso = new Date(
    liveNowMs - 30 * 86_400_000
  ).toISOString();
  const liveDay7AgoIso = new Date(liveNowMs - 7 * 86_400_000).toISOString();
  const liveDay5AgoIso = new Date(liveNowMs - 5 * 86_400_000).toISOString();
  const liveDay2AgoIso = new Date(liveNowMs - 2 * 86_400_000).toISOString();
  const queriedProductIds: string[] = [];
  const baitWindowClient: Pick<RateSchemaClient, 'from'> = {
    from: () => {
      let currentIds: string[] = [];
      let orderAsc = true;
      let orderCol = 'recorded_at';
      const allRows = [
        {
          id: 1,
          product_id: 'off-active-10m',
          price: 10_000_000,
          price_original: 11_000_000,
          recorded_at: liveDay7AgoIso,
          source: 'crawl',
        },
        {
          id: 2,
          product_id: 'off-active-10m',
          price: 9_800_000,
          price_original: 11_000_000,
          recorded_at: liveDay2AgoIso,
          source: 'crawl',
        },
        {
          id: 3,
          product_id: 'off-discontinued-bait-100k',
          price: 100_000,
          price_original: 100_000,
          recorded_at: liveDay5AgoIso,
          source: 'crawl',
        },
      ];
      const filteredSorted = () => {
        const allowed = new Set(currentIds);
        const rows = allRows.filter((r) => allowed.has(r.product_id));
        if (orderCol === 'price') {
          rows.sort((a, b) =>
            orderAsc ? a.price - b.price : b.price - a.price
          );
        }
        return rows;
      };
      const qb = {
        select: () => qb,
        in: (_col: string, ids: string[]) => {
          currentIds = ids;
          queriedProductIds.push(...ids);
          return qb;
        },
        gt: () => qb,
        gte: () => qb,
        lte: () => qb,
        order: (col: string, opts?: { ascending?: boolean }) => {
          orderCol = col;
          orderAsc = opts?.ascending !== false;
          return qb;
        },
        limit: (n: number) => ({
          maybeSingle: () =>
            Promise.resolve({
              data: filteredSorted().slice(0, n)[0] ?? null,
              error: null,
            }),
          then: (resolve: (v: { data: typeof allRows; error: null }) => void) =>
            resolve({ data: filteredSorted().slice(0, n), error: null }),
        }),
        range: (from: number, to: number) =>
          Promise.resolve({
            data: filteredSorted().slice(from, to + 1),
            error: null,
          }),
      };
      return qb as unknown as ReturnType<RateSchemaClient['from']>;
    },
  };

  const mixedBaitOffers: MerchantOffer[] = [
    {
      id: 'off-active-10m',
      master_product_id: 'mp-bait-soldout',
      platform: 'cellphones',
      title: 'Test Flagship 256GB',
      price_current: 10_000_000,
      price_original: 11_000_000,
      availability: 'in_stock',
      url: 'https://cellphones.com.vn/test-flagship',
      observed_at: liveNowIso,
      merchant: {
        name: 'CellphoneS',
        is_official: true,
        bait_price_warning: false,
      },
    } as unknown as MerchantOffer,
    {
      id: 'off-active-10m-2',
      master_product_id: 'mp-bait-soldout',
      platform: 'fptshop',
      title: 'Test Flagship 256GB',
      price_current: 10_200_000,
      price_original: 11_000_000,
      availability: 'in_stock',
      url: 'https://fptshop.com.vn/test-flagship',
      observed_at: liveNowIso,
      merchant: {
        name: 'FPT Shop',
        is_official: true,
        bait_price_warning: false,
      },
    } as unknown as MerchantOffer,
    {
      id: 'off-discontinued-bait-100k',
      master_product_id: 'mp-bait-soldout',
      platform: 'shopee',
      title: 'Test Flagship 256GB (Phụ kiện / Cọc)',
      price_current: 100_000,
      price_original: 100_000,
      availability: 'out_of_stock',
      url: 'https://shopee.vn/test-flagship-bait',
      observed_at: liveDay5AgoIso,
      merchant: {
        name: 'Unflagged Shop',
        is_official: false,
        bait_price_warning: false,
      },
    } as unknown as MerchantOffer,
  ];

  const windowWithSoldOutBait = await queryMasterProductPriceHistoryWindow(
    'mp-bait-soldout',
    mixedBaitOffers,
    liveWindowStartIso,
    liveNowIso,
    baitWindowClient
  );
  assert.equal(
    queriedProductIds.includes('off-discontinued-bait-100k'),
    false,
    'Discontinued bait listing must never be queried in MCP price history window'
  );
  assert.equal(windowWithSoldOutBait.lowestEverPrice, 9_800_000);
  assert.equal(
    windowWithSoldOutBait.points.some((pt) => pt.price === 100_000),
    false
  );

  // Also verify `executeGetPriceHistorySummary` strips sold-out bait points even when a reader
  // returns pre-populated points containing the unflagged discontinued 100k listing.
  const baitSummaryRes = await executeGetPriceHistorySummary(
    { slug: 'test-bait-soldout-phone', days: 30 },
    {
      nowIso: () => liveNowIso,
      getCachedMasterProductBySlug: async (slug) =>
        slug === 'test-bait-soldout-phone'
          ? makeMasterProduct({
              id: 'mp-bait-soldout',
              slug: 'test-bait-soldout-phone',
              name: 'Test Bait Soldout Phone',
              min_price: 10_000_000,
              max_price: 10_000_000,
            })
          : null,
      getCachedMasterProductOffers: async () => mixedBaitOffers,
      getCachedMasterProductReviews: async () => [],
      getCachedMasterProductReviewSummary: async () => makeReviewSummary(),
      getCachedMasterProductPriceHistory: async () => ({
        points: [
          {
            id: 1,
            product_id: 'off-active-10m',
            merchant_name: 'CellphoneS',
            platform: 'cellphones',
            is_official: true,
            price: 10_000_000,
            price_original: 11_000_000,
            recorded_at: liveDay7AgoIso,
            source: 'crawl',
          },
          {
            id: 2,
            product_id: 'off-discontinued-bait-100k',
            merchant_name: 'Unflagged Shop',
            platform: 'shopee',
            is_official: false,
            price: 100_000,
            price_original: 100_000,
            recorded_at: liveDay5AgoIso,
            source: 'crawl',
          },
        ],
        byOffer: {},
        lowestEverPrice: 100_000,
        lowestEverDate: liveDay5AgoIso,
        lowestEverMerchant: 'Unflagged Shop',
        highestEverPrice: 10_000_000,
        currentMinPrice: 10_000_000,
        fakeDiscountCount: 0,
        genuineDealCount: 0,
      }),
    }
  );
  assert.equal(baitSummaryRes.structuredContent.ok, true);
  const baitPriceSummary = baitSummaryRes.structuredContent
    .price_summary as Record<string, unknown>;
  assert.equal(baitPriceSummary.min_price_vnd, 10_000_000);
  assert.notEqual(baitPriceSummary.price_signal, 'elevated');
  assert.equal(baitPriceSummary.excluded_unavailable_offer_count, 1);
}

async function testIssue4226HardeningFixes(): Promise<void> {
  // 1. Price history plausibility bounds & anomaly filtering
  {
    // Live offer anchors: 10M..11M -> median 10.5M, bounds [4.2M, 47.25M]
    const liveBounds = resolvePriceHistoryPlausibilityBounds({
      anchorPrices: [10_000_000, 10_500_000, 11_000_000],
    });
    assert.equal(liveBounds.minPlausible, 4_200_000);
    assert.equal(liveBounds.maxPlausible, 47_250_000);
    // Legitimate 45% flash sale is preserved
    assert.equal(isPlausibleHistoryPrice(5_775_000, liveBounds), true);
    // Clearance launch MSRP (e.g. 30M original, now 8M) stays intact via maxReferencePrices
    const clearanceBounds = resolvePriceHistoryPlausibilityBounds({
      anchorPrices: [8_000_000],
      maxReferencePrices: [30_000_000, 999_000_000],
    });
    assert.equal(isPlausibleHistoryPrice(30_000_000, clearanceBounds), true);
    assert.equal(isPlausibleHistoryPrice(120_000_000, clearanceBounds), false);
    // Extreme crawl-spike anomalies are rejected
    assert.equal(isPlausibleHistoryPrice(100_000, liveBounds), false);
    assert.equal(isPlausibleHistoryPrice(999_000_000, liveBounds), false);
    assert.equal(isPlausibleHistoryPrice(0, liveBounds), false);
    assert.equal(isPlausibleHistoryPrice(-5_000, liveBounds), false);

    // Self-anchor fallback when no live offers exist, requires >= 3 history points
    const selfAnchored = resolvePriceHistoryPlausibilityBounds({
      anchorPrices: [],
      fallbackPrices: [100_000, 9_800_000, 10_000_000, 10_200_000, 999_000_000],
    });
    assert.equal(selfAnchored.minPlausible, 4_000_000);
    assert.equal(selfAnchored.maxPlausible, 45_000_000);
    assert.equal(isPlausibleHistoryPrice(100_000, selfAnchored), false);
    assert.equal(isPlausibleHistoryPrice(999_000_000, selfAnchored), false);
    assert.equal(isPlausibleHistoryPrice(6_500_000, selfAnchored), true);

    // Sparse 1-2 point series without live anchors remain completely unfiltered
    const sparseBounds = resolvePriceHistoryPlausibilityBounds({
      anchorPrices: [],
      fallbackPrices: [5_000_000, 12_000_000],
    });
    assert.equal(sparseBounds.minPlausible, null);
    assert.equal(sparseBounds.maxPlausible, null);
    assert.equal(isPlausibleHistoryPrice(5_000_000, sparseBounds), true);
    assert.equal(isPlausibleHistoryPrice(12_000_000, sparseBounds), true);
  }

  // 2. queryMasterProductPriceHistoryWindow filters corrupted 100k floor and 999M spike
  //    on a legitimate 10M offer while keeping genuine 6.5M sale and 12M launch high.
  {
    const nowMs = Date.now();
    const nowIso = new Date(nowMs).toISOString();
    const startIso = new Date(nowMs - 30 * 86_400_000).toISOString();
    const day60Ago = new Date(nowMs - 60 * 86_400_000).toISOString();
    const day45Ago = new Date(nowMs - 45 * 86_400_000).toISOString();
    const day15Ago = new Date(nowMs - 15 * 86_400_000).toISOString();
    const day10Ago = new Date(nowMs - 10 * 86_400_000).toISOString();
    const day5Ago = new Date(nowMs - 5 * 86_400_000).toISOString();
    const day2Ago = new Date(nowMs - 2 * 86_400_000).toISOString();

    const rawHistoryRows = [
      // Corrupted all-time low tick (100k VND) on an active 10M offer
      {
        id: 1,
        product_id: 'off-legit-10m',
        price: 100_000,
        price_original: 10_000_000,
        recorded_at: day60Ago,
        source: 'crawl',
      },
      // Genuine launch high (12M VND)
      {
        id: 2,
        product_id: 'off-legit-10m',
        price: 12_000_000,
        price_original: 12_500_000,
        recorded_at: day45Ago,
        source: 'crawl',
      },
      // Corrupted 999M crawl spike inside window
      {
        id: 3,
        product_id: 'off-legit-10m',
        price: 999_000_000,
        price_original: 999_000_000,
        recorded_at: day15Ago,
        source: 'crawl',
      },
      // Legitimate promo floor (6.5M VND)
      {
        id: 4,
        product_id: 'off-legit-10m',
        price: 6_500_000,
        price_original: 10_500_000,
        recorded_at: day10Ago,
        source: 'crawl',
      },
      // Normal recent tick
      {
        id: 5,
        product_id: 'off-legit-10m',
        price: 9_900_000,
        price_original: 10_500_000,
        recorded_at: day5Ago,
        source: 'crawl',
      },
      {
        id: 6,
        product_id: 'off-legit-10m',
        price: 10_000_000,
        price_original: 10_500_000,
        recorded_at: day2Ago,
        source: 'crawl',
      },
    ];

    const capturedExtremeQueries: Array<{
      gtPrice: number | null;
      ltePrice: number | null;
      limit: number;
    }> = [];

    const spikeClient: Pick<RateSchemaClient, 'from'> = {
      from: () => {
        let ids: string[] = [];
        let gtPrice: number | null = null;
        let ltePrice: number | null = null;
        let gteDate: string | null = null;
        let lteDate: string | null = null;
        let orderCol = 'recorded_at';
        let orderAsc = true;

        const runFilter = () => {
          const idSet = new Set(ids);
          const rows = rawHistoryRows.filter((r) => {
            if (!idSet.has(r.product_id)) return false;
            if (gtPrice !== null && !(r.price > gtPrice)) return false;
            if (ltePrice !== null && !(r.price <= ltePrice)) return false;
            if (gteDate !== null && r.recorded_at < gteDate) return false;
            if (lteDate !== null && r.recorded_at > lteDate) return false;
            return true;
          });
          rows.sort((a, b) => {
            if (orderCol === 'price') {
              return orderAsc ? a.price - b.price : b.price - a.price;
            }
            return orderAsc
              ? a.recorded_at.localeCompare(b.recorded_at)
              : b.recorded_at.localeCompare(a.recorded_at);
          });
          return rows;
        };

        const qb = {
          select: () => qb,
          in: (_col: string, nextIds: string[]) => {
            ids = nextIds;
            return qb;
          },
          gt: (col: string, val: number) => {
            if (col === 'price') {
              gtPrice = val;
            }
            return qb;
          },
          gte: (col: string, val: string) => {
            if (col === 'recorded_at') gteDate = val;
            return qb;
          },
          lte: (col: string, val: number | string) => {
            if (col === 'price' && typeof val === 'number') {
              ltePrice = val;
            } else if (col === 'recorded_at' && typeof val === 'string') {
              lteDate = val;
            }
            return qb;
          },
          order: (col: string, opts?: { ascending?: boolean }) => {
            orderCol = col;
            orderAsc = opts?.ascending !== false;
            return qb;
          },
          limit: (n: number) => {
            capturedExtremeQueries.push({ gtPrice, ltePrice, limit: n });
            return Promise.resolve({
              data: runFilter().slice(0, n),
              error: null,
            });
          },
          range: (from: number, to: number) =>
            Promise.resolve({
              data: runFilter().slice(from, to + 1),
              error: null,
            }),
        };
        return qb as unknown as ReturnType<RateSchemaClient['from']>;
      },
    };

    const legitOffer = makeOffer({
      id: 'off-legit-10m',
      master_product_id: 'mp-spike-test',
      price_current: 10_000_000,
      price_original: 10_500_000,
      observed_at: nowIso,
      updated_at: nowIso,
    });

    const spikeWindow = await queryMasterProductPriceHistoryWindow(
      'mp-spike-test',
      [legitOffer],
      startIso,
      nowIso,
      spikeClient
    );

    assert.equal(capturedExtremeQueries.length, 2);
    for (const q of capturedExtremeQueries) {
      assert.ok(
        q.gtPrice !== null && q.gtPrice > 0,
        'Extreme query must push a lower price plausibility bound via .gt("price", ...)'
      );
      assert.ok(
        q.ltePrice !== null && q.ltePrice < 100_000_000,
        'Extreme query must push an upper price plausibility bound via .lte("price", ...)'
      );
      assert.ok(
        q.limit > 1,
        'Extreme query must fetch bounded candidate rows instead of single-row limit(1)'
      );
    }
    assert.equal(spikeWindow.lowestEverPrice, 6_500_000);
    assert.equal(spikeWindow.lowestEverDate, day10Ago);
    assert.equal(spikeWindow.highestEverPrice, 12_000_000);
    assert.equal(
      spikeWindow.points.some(
        (p) => p.price === 100_000 || p.price === 999_000_000
      ),
      false,
      'Window points must exclude both 100k floor and 999M spike anomalies'
    );
    assert.equal(
      spikeWindow.points.some((p) => p.price === 6_500_000),
      true,
      'Legitimate 6.5M sale tick must remain in window points'
    );

    // 3. executeGetPriceHistorySummary sanitizes anomalous lowestEverPrice / highestEverPrice
    //    returned from a legacy reader and suppresses stale lowest_ever_date.
    const sanitizedSummaryRes = await executeGetPriceHistorySummary(
      { slug: 'spike-test-phone', days: 30, locale: 'en' },
      {
        nowIso: () => nowIso,
        getCachedMasterProductBySlug: async (slug) =>
          slug === 'spike-test-phone'
            ? makeMasterProduct({
                id: 'mp-spike-test',
                slug: 'spike-test-phone',
                name: 'Spike Test Phone',
                min_price: 10_000_000,
                max_price: 11_000_000,
              })
            : null,
        getCachedMasterProductOffers: async () => [legitOffer],
        getCachedMasterProductReviews: async () => [],
        getCachedMasterProductReviewSummary: async () => makeReviewSummary(),
        getCachedMasterProductPriceHistory: async () =>
          makeEmptyPriceHistory({
            lowestEverPrice: 100_000,
            lowestEverDate: day60Ago,
            highestEverPrice: 999_000_000,
            currentLowestPrice: 10_000_000,
            points: [
              {
                price: 100_000,
                recorded_at: day15Ago,
                platform: 'tgdd',
                offer_id: 'off-legit-10m',
              },
              {
                price: 999_000_000,
                recorded_at: day10Ago,
                platform: 'tgdd',
                offer_id: 'off-legit-10m',
              },
              {
                price: 9_400_000,
                recorded_at: day5Ago,
                platform: 'tgdd',
                offer_id: 'off-legit-10m',
              },
              {
                price: 10_000_000,
                recorded_at: day2Ago,
                platform: 'tgdd',
                offer_id: 'off-legit-10m',
              },
            ],
          }),
      }
    );
    assert.equal(sanitizedSummaryRes.structuredContent.ok, true);
    const priceSummary = sanitizedSummaryRes.structuredContent
      .price_summary as Record<string, unknown>;
    assert.equal(priceSummary.min_price_vnd, 9_400_000);
    assert.equal(priceSummary.max_price_vnd, 10_000_000);
    assert.equal(priceSummary.lowest_ever_price_vnd, 9_400_000);
    assert.equal(priceSummary.highest_ever_price_vnd, 10_000_000);
    // Preserves the genuine window min date rather than stale 100k date or null
    assert.equal(priceSummary.lowest_ever_date, day5Ago);

    // 3a. When raw lowestEverPrice equals the window minPrice (9.4M) but raw
    //     lowestEverDate is missing/invalid, fall back to summary.minPriceDateIso.
    //     When raw lowestEverPrice is strictly lower (8.9M) with missing date,
    //     keep lowest_ever_date null rather than misattributing the 9.4M date.
    const dateFallbackProduct = makeMasterProduct({
      id: 'mp-date-fallback',
      slug: 'spike-test-phone',
      name: 'Spike Test Phone',
      min_price: 10_000_000,
      max_price: 11_000_000,
    });
    const equalLowestMissingDateRes = await executeGetPriceHistorySummary(
      { slug: 'spike-test-phone', days: 30, locale: 'en' },
      {
        nowIso: () => nowIso,
        getCachedMasterProductBySlug: async (slug) =>
          slug === 'spike-test-phone' ? dateFallbackProduct : null,
        getCachedMasterProductOffers: async () => [legitOffer],
        getCachedMasterProductReviews: async () => [],
        getCachedMasterProductReviewSummary: async () => makeReviewSummary(),
        getCachedMasterProductPriceHistory: async () =>
          makeEmptyPriceHistory({
            lowestEverPrice: 9_400_000,
            lowestEverDate: null,
            highestEverPrice: 10_000_000,
            currentLowestPrice: 10_000_000,
            points: [
              {
                price: 9_400_000,
                recorded_at: day5Ago,
                platform: 'tgdd',
                offer_id: 'off-legit-10m',
              },
              {
                price: 10_000_000,
                recorded_at: day2Ago,
                platform: 'tgdd',
                offer_id: 'off-legit-10m',
              },
            ],
          }),
      }
    );
    assert.equal(equalLowestMissingDateRes.structuredContent.ok, true);
    const equalLowestSummary = equalLowestMissingDateRes.structuredContent
      .price_summary as Record<string, unknown>;
    assert.equal(equalLowestSummary.lowest_ever_price_vnd, 9_400_000);
    assert.equal(equalLowestSummary.lowest_ever_date, day5Ago);

    const strictlyLowerMissingDateRes = await executeGetPriceHistorySummary(
      { slug: 'spike-test-phone', days: 30, locale: 'en' },
      {
        nowIso: () => nowIso,
        getCachedMasterProductBySlug: async (slug) =>
          slug === 'spike-test-phone' ? dateFallbackProduct : null,
        getCachedMasterProductOffers: async () => [legitOffer],
        getCachedMasterProductReviews: async () => [],
        getCachedMasterProductReviewSummary: async () => makeReviewSummary(),
        getCachedMasterProductPriceHistory: async () =>
          makeEmptyPriceHistory({
            lowestEverPrice: 8_900_000,
            lowestEverDate: null,
            highestEverPrice: 10_000_000,
            currentLowestPrice: 10_000_000,
            points: [
              {
                price: 9_400_000,
                recorded_at: day5Ago,
                platform: 'tgdd',
                offer_id: 'off-legit-10m',
              },
            ],
          }),
      }
    );
    assert.equal(strictlyLowerMissingDateRes.structuredContent.ok, true);
    const strictlyLowerSummary = strictlyLowerMissingDateRes.structuredContent
      .price_summary as Record<string, unknown>;
    assert.equal(strictlyLowerSummary.lowest_ever_price_vnd, 8_900_000);
    assert.equal(strictlyLowerSummary.lowest_ever_date, null);

    // 3b. Out-of-stock listing with corrupted 100k price_current must NEVER anchor
    //     or invert plausibility bounds; 2-phase self-anchored SQL extremes also skip
    //     >10 corrupted 100k outliers to recover an older genuine 6.5M promotion.
    const oosCorruptedOffer = makeOffer({
      id: 'off-oos-corrupt',
      master_product_id: 'mp-oos-2phase',
      price_current: 100_000,
      price_original: 100_000,
      stock: 0,
      availability: 'out_of_stock',
      observed_at: day2Ago,
      updated_at: day2Ago,
    });
    const oosRows = [
      // 12 corrupted 100k outliers outside window (more than candidate limit 10)
      ...Array.from({ length: 12 }, (_, idx) => ({
        id: idx + 1,
        product_id: 'off-oos-corrupt',
        price: 100_000,
        price_original: 100_000,
        recorded_at: new Date(nowMs - (70 + idx) * 86_400_000).toISOString(),
        source: 'crawl',
      })),
      // Genuine 6.5M promotion outside the 30-day window
      {
        id: 20,
        product_id: 'off-oos-corrupt',
        price: 6_500_000,
        price_original: 10_000_000,
        recorded_at: day45Ago,
        source: 'crawl',
      },
      // Recent valid 10M observations inside window
      {
        id: 21,
        product_id: 'off-oos-corrupt',
        price: 9_900_000,
        price_original: 10_500_000,
        recorded_at: day15Ago,
        source: 'crawl',
      },
      {
        id: 22,
        product_id: 'off-oos-corrupt',
        price: 10_000_000,
        price_original: 10_500_000,
        recorded_at: day10Ago,
        source: 'crawl',
      },
      {
        id: 23,
        product_id: 'off-oos-corrupt',
        price: 10_100_000,
        price_original: 10_500_000,
        recorded_at: day5Ago,
        source: 'crawl',
      },
      {
        id: 24,
        product_id: 'off-oos-corrupt',
        price: 100_000,
        price_original: 100_000,
        recorded_at: day2Ago,
        source: 'crawl',
      },
    ];
    const oos2PhaseClient: Pick<RateSchemaClient, 'from'> = {
      from: () => {
        let gtPrice: number | null = null;
        let ltePrice: number | null = null;
        let gteDate: string | null = null;
        let lteDate: string | null = null;
        let orderCol = 'recorded_at';
        let orderAsc = true;
        const filterRows = () =>
          oosRows
            .filter((r) => {
              if (gtPrice !== null && !(r.price > gtPrice)) return false;
              if (ltePrice !== null && !(r.price <= ltePrice)) return false;
              if (gteDate !== null && r.recorded_at < gteDate) return false;
              if (lteDate !== null && r.recorded_at > lteDate) return false;
              return true;
            })
            .sort((a, b) =>
              orderCol === 'price'
                ? orderAsc
                  ? a.price - b.price
                  : b.price - a.price
                : orderAsc
                  ? a.recorded_at.localeCompare(b.recorded_at)
                  : b.recorded_at.localeCompare(a.recorded_at)
            );
        const qb = {
          select: () => qb,
          in: () => qb,
          gt: (col: string, val: number) => {
            if (col === 'price') gtPrice = val;
            return qb;
          },
          gte: (col: string, val: string) => {
            if (col === 'recorded_at') gteDate = val;
            return qb;
          },
          lte: (col: string, val: number | string) => {
            if (col === 'price' && typeof val === 'number') ltePrice = val;
            if (col === 'recorded_at' && typeof val === 'string') lteDate = val;
            return qb;
          },
          order: (col: string, opts?: { ascending?: boolean }) => {
            orderCol = col;
            orderAsc = opts?.ascending !== false;
            return qb;
          },
          limit: (n: number) =>
            Promise.resolve({ data: filterRows().slice(0, n), error: null }),
          range: (from: number, to: number) =>
            Promise.resolve({
              data: filterRows().slice(from, to + 1),
              error: null,
            }),
        };
        return qb as unknown as ReturnType<RateSchemaClient['from']>;
      },
    };
    const oosWindow = await queryMasterProductPriceHistoryWindow(
      'mp-oos-2phase',
      [oosCorruptedOffer],
      startIso,
      nowIso,
      oos2PhaseClient
    );
    assert.equal(oosWindow.lowestEverPrice, 6_500_000);
    assert.equal(oosWindow.lowestEverDate, day45Ago);
    assert.equal(oosWindow.highestEverPrice, 10_100_000);
    assert.equal(
      oosWindow.points.some((p) => p.price === 100_000),
      false,
      'Corrupted out-of-stock 100k offer must not invert self-anchored history filtering'
    );
  }

  // 4. executeGetItemReviewHighlights enforces watch connectivity on @42mm-lte pin
  //    even when 42mm case size matches a GPS-only slug.
  {
    const gpsWatch = makeMasterProduct({
      id: 'mp-aw11-42-gps',
      slug: 'apple-watch-series-11-42mm-gps',
      name: 'Apple Watch Series 11 42mm GPS',
      categorySlug: 'smartwatches',
      min_price: 10_490_000,
      max_price: 11_490_000,
    });
    const conflictRes = await executeGetItemReviewHighlights(
      { slug: 'apple-watch-series-11-42mm-gps@42mm-lte', limit: 3 },
      {
        nowIso: () => FIXED_NOW_ISO,
        getCachedMasterProductBySlug: async (slug) =>
          slug === 'apple-watch-series-11-42mm-gps' ? gpsWatch : null,
        getCachedMasterProductOffers: async () => [
          makeOffer({
            id: 'aw11-42-gps-off',
            master_product_id: gpsWatch.id,
            title: 'Apple Watch Series 11 42mm GPS',
            price_current: 10_490_000,
          }),
        ],
        getCachedMasterProductReviews: async () => [],
        getCachedMasterProductReviewSummary: async () => makeReviewSummary(),
        getCachedMasterProductPriceHistory: async () => makeEmptyPriceHistory(),
      }
    );
    assert.equal(conflictRes.isError, true);
    assert.equal(conflictRes.structuredContent.ok, false);

    // Non-conflicting neutral watch variant with storage (e.g. 64GB) MUST be preserved
    // instead of falling back to the Item's default 32GB sibling when @42mm-lte is pinned.
    const watch64 = makeMasterProduct({
      id: 'mp-aw11-42-64gb',
      slug: 'apple-watch-11-42mm-64gb',
      name: 'Apple Watch Series 11 42mm 64GB',
      categorySlug: 'smartwatches',
      min_price: 13_490_000,
      max_price: 13_990_000,
    });
    const watch32Default = makeMasterProduct({
      id: 'mp-aw11-42-32gb',
      slug: 'apple-watch-11-42mm-32gb',
      name: 'Apple Watch Series 11 42mm 32GB',
      categorySlug: 'smartwatches',
      min_price: 10_490_000,
      max_price: 10_990_000,
    });
    const preserved64Res = await executeGetPriceHistorySummary(
      { slug: 'apple-watch-11-42mm-64gb@42mm-lte', days: 30, locale: 'en' },
      {
        nowIso: () => FIXED_NOW_ISO,
        resolveCompareTokenTarget: async (token) => {
          if (token === 'apple-watch-11-42mm-64gb') {
            return {
              variantSlug: 'apple-watch-11-42mm-64gb',
              itemId: 'item-aw11',
            };
          }
          // Combined pin falls back to Item's default 32GB variant if base check was skipped
          return {
            variantSlug: 'apple-watch-11-42mm-32gb',
            itemId: 'item-aw11',
          };
        },
        getCachedMasterProductBySlug: async (slug) =>
          slug === 'apple-watch-11-42mm-64gb'
            ? watch64
            : slug === 'apple-watch-11-42mm-32gb'
              ? watch32Default
              : null,
        getCachedMasterProductOffers: async (id) =>
          id === watch64.id
            ? [
                makeOffer({
                  id: 'off-64-lte',
                  master_product_id: watch64.id,
                  title: 'Apple Watch Series 11 42mm 64GB LTE',
                  price_current: 13_490_000,
                }),
              ]
            : [
                makeOffer({
                  id: 'off-32-lte',
                  master_product_id: watch32Default.id,
                  title: 'Apple Watch Series 11 42mm 32GB LTE',
                  price_current: 10_490_000,
                }),
              ],
        getCachedMasterProductReviews: async () => [],
        getCachedMasterProductReviewSummary: async () => makeReviewSummary(),
        getCachedMasterProductPriceHistory: async () => makeEmptyPriceHistory(),
      }
    );
    assert.equal(preserved64Res.structuredContent.ok, true);
    const preserved64Summary = preserved64Res.structuredContent
      .price_summary as Record<string, unknown>;
    assert.equal(
      preserved64Summary.current_lowest_price_vnd,
      13_490_000,
      'Must preserve requested 64GB variant instead of falling back to 32GB default sibling'
    );

    // Bare `@42mm` pin stays symmetric across token resolution, offer scoping,
    // and review highlights: if direct resolution returns an LTE variant slug,
    // both executeGetPriceHistorySummary and executeGetItemReviewHighlights
    // skip the conflicting LTE variant and fall through to the neutral base
    // cluster scoped to 42mm non-LTE offers (never landing in not-found or
    // returning unscoped LTE highlights).
    const watchNeutralCluster = makeMasterProduct({
      id: 'mp-aw11-neutral',
      slug: 'apple-watch-series-11',
      name: 'Apple Watch Series 11',
      categorySlug: 'smartwatches',
      min_price: 10_490_000,
      max_price: 14_490_000,
    });
    const watchLteVariant = makeMasterProduct({
      id: 'mp-aw11-42-lte',
      slug: 'apple-watch-series-11-42mm-lte',
      name: 'Apple Watch Series 11 42mm LTE',
      categorySlug: 'smartwatches',
      min_price: 13_990_000,
      max_price: 14_490_000,
    });
    const bareMmReaders = {
      nowIso: () => FIXED_NOW_ISO,
      resolveCompareTokenTarget: async (token: string) => {
        if (token === 'apple-watch-series-11@42mm') {
          return {
            variantSlug: 'apple-watch-series-11-42mm-lte',
            itemId: 'item-aw11',
          };
        }
        return {
          variantSlug: 'apple-watch-series-11',
          itemId: 'item-aw11',
        };
      },
      getCachedMasterProductBySlug: async (slug: string) =>
        slug === 'apple-watch-series-11'
          ? watchNeutralCluster
          : slug === 'apple-watch-series-11-42mm-lte'
            ? watchLteVariant
            : null,
      getCachedMasterProductOffers: async (id: string) =>
        id === watchNeutralCluster.id
          ? [
              makeOffer({
                id: 'off-neutral-42-gps',
                master_product_id: watchNeutralCluster.id,
                title: 'Apple Watch Series 11 42mm GPS',
                price_current: 10_490_000,
              }),
              makeOffer({
                id: 'off-neutral-42-lte',
                master_product_id: watchNeutralCluster.id,
                title: 'Apple Watch Series 11 42mm LTE',
                price_current: 13_990_000,
              }),
            ]
          : [
              makeOffer({
                id: 'off-dedicated-42-lte',
                master_product_id: watchLteVariant.id,
                title: 'Apple Watch Series 11 42mm LTE',
                price_current: 13_990_000,
              }),
            ],
      getCachedMasterProductReviews: async () => [],
      getCachedMasterProductReviewSummary: async () => makeReviewSummary(),
      getCachedMasterProductPriceHistory: async () => makeEmptyPriceHistory(),
    };
    const bareMmHistoryRes = await executeGetPriceHistorySummary(
      { slug: 'apple-watch-series-11@42mm', days: 30, locale: 'en' },
      bareMmReaders
    );
    assert.equal(bareMmHistoryRes.structuredContent.ok, true);
    const bareMmHistorySummary = bareMmHistoryRes.structuredContent
      .price_summary as Record<string, unknown>;
    assert.equal(bareMmHistorySummary.current_lowest_price_vnd, 10_490_000);
    assert.equal(bareMmHistorySummary.active_offer_count, 1);

    const bareMmReviewsRes = await executeGetItemReviewHighlights(
      { slug: 'apple-watch-series-11@42mm', limit: 3 },
      bareMmReaders
    );
    assert.equal(bareMmReviewsRes.structuredContent.ok, true);
    const bareMmItem = bareMmReviewsRes.structuredContent.item as Record<
      string,
      unknown
    >;
    assert.equal(bareMmItem.slug, 'apple-watch-series-11@42mm');

    // Direct LTE slug with bare `@42mm` is rejected symmetrically in both tools
    const directLteBareHistory = await executeGetPriceHistorySummary(
      { slug: 'apple-watch-series-11-42mm-lte@42mm', days: 30, locale: 'en' },
      {
        ...bareMmReaders,
        resolveCompareTokenTarget: async () => ({
          variantSlug: 'apple-watch-series-11-42mm-lte',
          itemId: 'item-aw11',
        }),
      }
    );
    assert.equal(directLteBareHistory.structuredContent.ok, false);
    const directLteBareReviews = await executeGetItemReviewHighlights(
      { slug: 'apple-watch-series-11-42mm-lte@42mm', limit: 3 },
      {
        ...bareMmReaders,
        resolveCompareTokenTarget: async () => ({
          variantSlug: 'apple-watch-series-11-42mm-lte',
          itemId: 'item-aw11',
        }),
      }
    );
    assert.equal(directLteBareReviews.structuredContent.ok, false);
  }

  // 5. Review highlights cache tags & warm-instance tag revalidation
  {
    const tagsWithSlug = buildReviewHighlightsCacheTags(
      'mp-review-cache-1',
      'Apple-iPhone-16-Pro-256GB'
    );
    assert.deepEqual(tagsWithSlug, [
      RATE_CACHE_TAGS.REVIEWS,
      masterReviewsCacheTag('mp-review-cache-1'),
      productCacheTag('apple-iphone-16-pro-256gb'),
    ]);
    assert.deepEqual(buildReviewHighlightsCacheTags('mp-review-cache-1'), [
      RATE_CACHE_TAGS.REVIEWS,
      masterReviewsCacheTag('mp-review-cache-1'),
    ]);

    // Simulated Next.js tag-aware Data Cache verifying:
    // (a) concurrent misses coalesce onto 1 DB call
    // (b) repeated calls hit Data Cache without re-querying DB
    // (c) invalidating masterReviewsCacheTag OR RATE_CACHE_TAGS.REVIEWS refreshes immediately
    // (d) rejected DB query clears in-flight map so the next retry succeeds
    const dataCache = new Map<
      string,
      { value: SelectVerifiedReviewHighlightsResult; tags: readonly string[] }
    >();
    const invalidateTag = (tag: string) => {
      for (const [k, entry] of dataCache.entries()) {
        if (entry.tags.includes(tag)) {
          dataCache.delete(k);
        }
      }
    };
    const simulatedCacheWrapper = ((
      fn: (...args: unknown[]) => Promise<unknown>,
      keyParts?: string[],
      options?: { revalidate?: number | false; tags?: string[] }
    ) => {
      const cacheKey = (keyParts ?? []).join('|');
      const entryTags = options?.tags ?? [];
      return async (...args: unknown[]) => {
        const hit = dataCache.get(cacheKey);
        if (hit) return hit.value;
        const fresh = (await fn(
          ...args
        )) as SelectVerifiedReviewHighlightsResult;
        dataCache.set(cacheKey, { value: fresh, tags: entryTags });
        return fresh;
      };
    }) as unknown as typeof withRateDataCache;

    const inFlightMap = new Map<
      string,
      Promise<SelectVerifiedReviewHighlightsResult>
    >();
    let dbCalls = 0;
    let version = 1;
    let shouldFailOnce = false;

    const makeSnapshot = (v: number): SelectVerifiedReviewHighlightsResult => ({
      highlights: [
        {
          id: `rev-v${v}`,
          reviewer_type: 'user',
          origin: 'community',
          rating_5: 5,
          rating_display: '★ 5.0/5',
          authenticity_score: 0.95,
          verified: true,
          verdict: 'authentic',
          trust_tier: 'high',
          helpful_upvotes: v,
          excerpt: `Version ${v} verified review highlight`,
          writer_pros: [],
          writer_cons: [],
          variation: '256GB',
          created_at: FIXED_NOW_ISO,
          canonical_citation_url:
            'https://rate.vn/smartphones/test-cache#jreviews-section',
        },
      ],
      selectionTier: 'high_trust_verified',
      eligibleVerifiedCount: v,
      highTrustVerifiedCount: v,
      latestReviewIso: FIXED_NOW_ISO,
    });

    const queryFn = async () => {
      dbCalls += 1;
      await new Promise((r) => setTimeout(r, 15));
      if (shouldFailOnce) {
        shouldFailOnce = false;
        throw new Error('transient db timeout');
      }
      return makeSnapshot(version);
    };

    // (a) Concurrent misses coalesce onto 1 DB call
    const [r1, r2] = await Promise.all([
      getCachedMasterProductReviewHighlights('mp-tag-test', null, {
        productSlug: 'test-cache',
        cacheWrapper: simulatedCacheWrapper,
        queryFn,
        inFlightMap,
      }),
      getCachedMasterProductReviewHighlights('mp-tag-test', null, {
        productSlug: 'test-cache',
        cacheWrapper: simulatedCacheWrapper,
        queryFn,
        inFlightMap,
      }),
    ]);
    assert.equal(dbCalls, 1);
    assert.equal(r1.highlights[0]?.id, 'rev-v1');
    assert.equal(r2.highlights[0]?.id, 'rev-v1');
    assert.equal(
      inFlightMap.size,
      0,
      'in-flight map must be empty after settlement'
    );

    // (b) Subsequent read hits Data Cache (still 1 DB call)
    version = 2;
    const cachedRead = await getCachedMasterProductReviewHighlights(
      'mp-tag-test',
      null,
      {
        productSlug: 'test-cache',
        cacheWrapper: simulatedCacheWrapper,
        queryFn,
        inFlightMap,
      }
    );
    assert.equal(dbCalls, 1);
    assert.equal(cachedRead.highlights[0]?.id, 'rev-v1');

    // (c1) Revalidating masterReviewsCacheTag immediately serves v2 on same warm process
    invalidateTag(masterReviewsCacheTag('mp-tag-test'));
    const afterMasterTag = await getCachedMasterProductReviewHighlights(
      'mp-tag-test',
      null,
      {
        productSlug: 'test-cache',
        cacheWrapper: simulatedCacheWrapper,
        queryFn,
        inFlightMap,
      }
    );
    assert.equal(dbCalls, 2);
    assert.equal(afterMasterTag.highlights[0]?.id, 'rev-v2');

    // (c2) Revalidating global RATE_CACHE_TAGS.REVIEWS immediately serves v3
    version = 3;
    invalidateTag(RATE_CACHE_TAGS.REVIEWS);
    const afterGlobalTag = await getCachedMasterProductReviewHighlights(
      'mp-tag-test',
      null,
      {
        productSlug: 'test-cache',
        cacheWrapper: simulatedCacheWrapper,
        queryFn,
        inFlightMap,
      }
    );
    assert.equal(dbCalls, 3);
    assert.equal(afterGlobalTag.highlights[0]?.id, 'rev-v3');

    // (d) Rejected query clears in-flight map so next retry succeeds
    version = 4;
    shouldFailOnce = true;
    invalidateTag(productCacheTag('test-cache'));
    await assert.rejects(
      () =>
        getCachedMasterProductReviewHighlights('mp-tag-test', null, {
          productSlug: 'test-cache',
          cacheWrapper: simulatedCacheWrapper,
          queryFn,
          inFlightMap,
        }),
      /transient db timeout/
    );
    assert.equal(inFlightMap.size, 0);
    const recovered = await getCachedMasterProductReviewHighlights(
      'mp-tag-test',
      null,
      {
        productSlug: 'test-cache',
        cacheWrapper: simulatedCacheWrapper,
        queryFn,
        inFlightMap,
      }
    );
    assert.equal(dbCalls, 5);
    assert.equal(recovered.highlights[0]?.id, 'rev-v4');

    // (e) End-to-end executeGetItemReviewHighlights threads productSlug into
    //     getMasterProductReviewHighlights so productCacheTag(slug) is registered in production.
    const threadedSlugs: Array<string | null | undefined> = [];
    const threadedProduct = makeMasterProduct({
      id: 'mp-thread-slug',
      slug: 'apple-iphone-16-pro-256gb',
      name: 'Apple iPhone 16 Pro 256GB',
    });
    const threadedRes = await executeGetItemReviewHighlights(
      { slug: 'apple-iphone-16-pro-256gb', limit: 3 },
      {
        nowIso: () => FIXED_NOW_ISO,
        getCachedMasterProductBySlug: async (s) =>
          s === 'apple-iphone-16-pro-256gb' ? threadedProduct : null,
        getCachedMasterProductOffers: async () => [],
        getCachedMasterProductReviews: async () => [],
        getCachedMasterProductReviewSummary: async () => makeReviewSummary(),
        getCachedMasterProductPriceHistory: async () => makeEmptyPriceHistory(),
        getMasterProductReviewHighlights: async (id, itemId, options) => {
          threadedSlugs.push(options?.productSlug);
          return getCachedMasterProductReviewHighlights(id, itemId, {
            productSlug: options?.productSlug,
            cacheWrapper: simulatedCacheWrapper,
            queryFn: async () => makeSnapshot(9),
            inFlightMap,
          });
        },
      }
    );
    assert.equal(threadedRes.structuredContent.ok, true);
    assert.deepEqual(threadedSlugs, ['apple-iphone-16-pro-256gb']);
    const registeredEntry = dataCache.get(
      'rate-mcp-review-highlights|mp-thread-slug|auto|apple-iphone-16-pro-256gb'
    );
    assert.ok(
      registeredEntry?.tags.includes(
        productCacheTag('apple-iphone-16-pro-256gb')
      ),
      'executeGetItemReviewHighlights must register productCacheTag(slug) on Data Cache entry'
    );
  }
}

async function testOfferFreshnessUsesSnapshotReferenceClock(): Promise<void> {
  const product = makeMasterProduct({
    id: 'mp-clock-drift-4749',
    slug: 'apple-iphone-16-pro-max-256gb',
    name: 'Apple iPhone 16 Pro Max 256GB',
    categorySlug: 'smartphones',
  });
  const offerObservedAtFixedNow = makeOffer({
    id: 'off-fixed-now',
    master_product_id: product.id,
    merchant_id: 'merchant-tgdd',
    platform: 'tgdd',
    price_current: 29_990_000,
    price_observed_at: FIXED_NOW_ISO,
  });

  const baseReaders = (nowIso: string): McpInsightsDataReaders => ({
    nowIso: () => nowIso,
    getCachedMasterProductBySlug: async (slug) =>
      slug === product.slug ? product : null,
    getCachedMasterProductOffers: async (id) =>
      id === product.id ? [offerObservedAtFixedNow] : [],
    getCachedMasterProductPriceHistory: async () =>
      makeEmptyPriceHistory({
        lowestEverPrice: 29_990_000,
        highestEverPrice: 31_490_000,
        currentLowestPrice: 29_990_000,
        points: [
          {
            price: 30_490_000,
            recorded_at: '2026-12-10T00:00:00.000Z',
            platform: 'tgdd',
            offer_id: 'off-fixed-now',
          },
        ],
      }),
    getCachedMasterProductReviews: async () => [],
    getCachedMasterProductReviewSummary: async () => makeReviewSummary(),
  });

  const originalDateNow = Date.now;
  try {
    // 1. Wall clock far in the future (well past 2026-12-31 staleness boundary),
    //    but injected readers.nowIso() is FIXED_NOW_ISO: offer must stay current.
    const farFutureMs = Date.parse('2027-06-01T00:00:00.000Z');
    Date.now = () => farFutureMs;

    const currentResult = await executeGetPriceHistorySummary(
      { slug: product.slug, days: 30, locale: 'en' },
      baseReaders(FIXED_NOW_ISO)
    );
    assert.equal(currentResult.isError, undefined);
    assert.equal(currentResult.structuredContent.ok, true);
    const currentSummary = currentResult.structuredContent
      .price_summary as Record<string, unknown>;
    assert.equal(currentSummary.store_count, 1);
    assert.equal(currentSummary.current_lowest_price, 29_990_000);
    assert.equal(currentSummary.excluded_unavailable_offer_count, 0);

    // Also verify queryMasterProductPriceHistoryWindow uses windowEndIso rather
    // than wall-clock Date.now() when classifying active vs stale offers.
    // Put a 20d-stale offer before the current offer: only if windowEndIso is
    // threaded into isOfferCurrent will the current offer be sorted first.
    let firstQueriedIds: string[] | null = null;
    const mockClient: Pick<RateSchemaClient, 'from'> = {
      from: () => {
        const builder = {
          select: () => builder,
          in: (_col: string, ids: string[]) => {
            if (firstQueriedIds === null) firstQueriedIds = [...ids];
            return builder;
          },
          gte: () => builder,
          lte: () => builder,
          gt: () => builder,
          order: () => builder,
          range: async () => ({ data: [], error: null, count: 0 }),
          limit: async () => ({ data: [], error: null, count: 0 }),
        };
        return builder as unknown as ReturnType<RateSchemaClient['from']>;
      },
    };
    const staleOffer = makeOffer({
      id: 'off-stale-20d',
      master_product_id: product.id,
      merchant_id: 'merchant-stale',
      platform: 'shopee',
      price_current: 30_190_000,
      price_observed_at: new Date(
        Date.parse(FIXED_NOW_ISO) - 20 * 86_400_000
      ).toISOString(),
    });
    await queryMasterProductPriceHistoryWindow(
      product.id,
      [staleOffer, offerObservedAtFixedNow],
      '2026-11-17T06:00:00.000Z',
      FIXED_NOW_ISO,
      mockClient
    );
    assert.deepEqual(
      firstQueriedIds,
      ['off-fixed-now', 'off-stale-20d'],
      'queryMasterProductPriceHistoryWindow must prioritize active offers using windowEndIso even when wall-clock is far in the future'
    );

    // 2. Wall clock pinned at FIXED_NOW_ISO, but injected readers.nowIso() is
    //    20 days later: offer must be excluded as stale (>14d freshness window).
    Date.now = () => Date.parse(FIXED_NOW_ISO);
    const twentyDaysLaterIso = new Date(
      Date.parse(FIXED_NOW_ISO) + 20 * 86_400_000
    ).toISOString();

    const expiredResult = await executeGetPriceHistorySummary(
      { slug: product.slug, days: 30, locale: 'en' },
      baseReaders(twentyDaysLaterIso)
    );
    assert.equal(expiredResult.isError, undefined);
    assert.equal(expiredResult.structuredContent.ok, true);
    const expiredSummary = expiredResult.structuredContent
      .price_summary as Record<string, unknown>;
    assert.equal(expiredSummary.store_count, 0);
    assert.equal(expiredSummary.current_lowest_price, null);
    assert.equal(expiredSummary.excluded_unavailable_offer_count, 1);
  } finally {
    Date.now = originalDateNow;
  }
}

function testOffersWindowCacheFingerprintHardening(): void {
  assert.equal(buildOffersWindowCacheFingerprint([]), 'offers:0');

  const baseOffer = makeOffer({
    id: 'off-fp-1',
    master_product_id: 'mp-fp-1',
    merchant_id: 'merchant-fp-1',
    platform: 'tgdd',
    title: 'Apple iPhone 16 Pro 256GB Chinh Hang VN/A',
    price_current: 28_990_000,
    price_original: null,
    availability: 'in_stock',
    price_observed_at: FIXED_NOW_ISO,
    merchant: {
      id: 'merchant-fp-1',
      name: 'The Gioi Di Dong',
      platform: 'tgdd',
      is_official: true,
      rating_star: 4.9,
      follower_count: 10_000,
      location: 'Ho Chi Minh',
      risk_score: 4,
      dosafe_risk_score: 4,
      review_risk_score: 4,
      review_risk_breakdown: null,
      bait_price_warning: false,
    },
  });

  const baseFp = buildOffersWindowCacheFingerprint([baseOffer]);
  assert.match(baseFp, /^offers:1:[0-9a-f]{16}$/);

  // Another new-unit title keeps the same fingerprint
  const otherNewTitleOffer = {
    ...baseOffer,
    title: 'iPhone 16 Pro 256GB - Hang Chinh Hang Moi 100%',
  };
  assert.equal(
    buildOffersWindowCacheFingerprint([otherNewTitleOffer]),
    baseFp,
    'fingerprint must remain stable across equivalent new-unit titles'
  );

  // Flipping title to an activated/non-new listing invalidates the fingerprint
  const nonNewTitleOffer = {
    ...baseOffer,
    title: '(kích t12) Apple iPhone 16 Pro 256GB Chinh Hang',
  };
  const nonNewFp = buildOffersWindowCacheFingerprint([nonNewTitleOffer]);
  assert.notEqual(
    nonNewFp,
    baseFp,
    'fingerprint must change when an offer title becomes non-new/activated'
  );

  // Toggling merchant.bait_price_warning invalidates the fingerprint
  const baitOffer = {
    ...baseOffer,
    merchant: {
      ...baseOffer.merchant!,
      bait_price_warning: true,
    },
  };
  const baitFp = buildOffersWindowCacheFingerprint([baitOffer]);
  assert.notEqual(
    baitFp,
    baseFp,
    'fingerprint must change when merchant.bait_price_warning toggles'
  );

  // Setting or changing price_original invalidates the fingerprint
  const withOriginalOffer = {
    ...baseOffer,
    price_original: 31_990_000,
  };
  const withHigherOriginalOffer = {
    ...baseOffer,
    price_original: 33_990_000,
  };
  const origFp1 = buildOffersWindowCacheFingerprint([withOriginalOffer]);
  const origFp2 = buildOffersWindowCacheFingerprint([withHigherOriginalOffer]);
  assert.notEqual(
    origFp1,
    baseFp,
    'fingerprint must change when price_original is populated'
  );
  assert.notEqual(
    origFp2,
    origFp1,
    'fingerprint must change when price_original changes value'
  );

  // Null/missing merchant object stays safe and matches bait_price_warning=false
  const noMerchantOffer = {
    ...baseOffer,
    merchant: undefined,
  } as unknown as MerchantOffer;
  assert.equal(
    buildOffersWindowCacheFingerprint([noMerchantOffer]),
    baseFp,
    'missing merchant object must default bait_price_warning to 0 safely'
  );

  // Align fingerprint cap with getCachedMasterProductPriceHistoryWindow (1,000 offers):
  // mutations beyond offer #600 (e.g. offer #605 and #1000) must invalidate the fingerprint (DOS/Rate#4851).
  const manyOffers: MerchantOffer[] = Array.from({ length: 1_000 }, (_, idx) =>
    makeOffer({
      id: `off-fp-many-${idx + 1}`,
      master_product_id: 'mp-fp-many',
      merchant_id: `merchant-fp-many-${idx + 1}`,
      platform: 'tgdd',
      title: `Apple iPhone 16 Pro 256GB Listing ${idx + 1}`,
      price_current: 28_990_000 + idx * 1_000,
      price_original: null,
      availability: 'in_stock',
      price_observed_at: FIXED_NOW_ISO,
      merchant: {
        id: `merchant-fp-many-${idx + 1}`,
        name: `Merchant ${idx + 1}`,
        platform: 'tgdd',
        is_official: true,
        rating_star: 4.9,
        follower_count: 10_000,
        location: 'Ho Chi Minh',
        risk_score: 4,
        dosafe_risk_score: 4,
        review_risk_score: 4,
        review_risk_breakdown: null,
        bait_price_warning: false,
      },
    })
  );
  const manyBaseFp = buildOffersWindowCacheFingerprint(manyOffers);
  assert.match(manyBaseFp, /^offers:1000:[0-9a-f]{16}$/);

  const mutatedOffer605Title = manyOffers.map((off, idx) =>
    idx === 604
      ? {
          ...off,
          title: '(kích t12) Apple iPhone 16 Pro 256GB Listing 605',
        }
      : off
  );
  assert.notEqual(
    buildOffersWindowCacheFingerprint(mutatedOffer605Title),
    manyBaseFp,
    'mutating offer #605 title to non-new must change the fingerprint'
  );

  const mutatedOffer605Bait = manyOffers.map((off, idx) =>
    idx === 604
      ? {
          ...off,
          merchant: {
            ...off.merchant!,
            bait_price_warning: true,
          },
        }
      : off
  );
  assert.notEqual(
    buildOffersWindowCacheFingerprint(mutatedOffer605Bait),
    manyBaseFp,
    'mutating offer #605 bait_price_warning must change the fingerprint'
  );

  const mutatedOffer1000Price = manyOffers.map((off, idx) =>
    idx === 999
      ? {
          ...off,
          price_original: 32_990_000,
        }
      : off
  );
  assert.notEqual(
    buildOffersWindowCacheFingerprint(mutatedOffer1000Price),
    manyBaseFp,
    'mutating offer #1000 price_original must change the fingerprint'
  );
}

async function main(): Promise<void> {
  await testPriceHistoryWindowMathAndSignals();
  await testGetPriceHistorySummaryEndToEnd();
  await testGetItemReviewHighlightsEndToEnd();
  testRegistryAndDiscoveryParity();
  await testPaginatedPriceHistoryWindowAndCompareTokenFallback();
  await testPaginatedReviewHighlightsBeyondFirstPage();
  await testWave58bPrePromoteHardening();
  await testIssue4226HardeningFixes();
  await testOfferFreshnessUsesSnapshotReferenceClock();
  testOffersWindowCacheFingerprintHardening();
  console.log('✅ MCP insights unit tests passed');
}

void main().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
