import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { NextRequest } from 'next/server';
import { BoundedSlidingWindowRateLimiter } from '../api-handler';
import {
  CANONICAL_RATE_ORIGIN,
  MAX_MCP_BODY_BYTES,
  MAX_MCP_RESULT_ITEMS,
  MCP_LATEST_PROTOCOL_VERSION,
  MCP_SERVER_INFO,
  MCP_SERVER_INSTRUCTIONS,
  MCP_SUPPORTED_CATEGORY_COUNT,
  MCP_SUPPORTED_CATEGORY_GROUPS,
  MCP_TOOL_DEFINITIONS,
  SUPPORTED_CATEGORY_ENUM,
  buildRateApiCatalogLinkset,
  buildRateLlmsFullTxt,
  buildRateLlmsTxt,
  buildRateWellKnownMcpDescriptor,
  handleMcpHttpPost,
  sanitizeMcpInputJsonSchema,
  type McpDataReaders,
} from '../mcp';
import { computeEffectivePrice } from '../../../lib/effective-price';
import {
  DELETE as deleteMcpRoute,
  GET as getMcpRoute,
  OPTIONS as optionsMcpRoute,
  POST as postMcpRoute,
} from '../../../app/api/mcp/route';
import { GET as getApiCatalogRoute } from '../../../app/.well-known/api-catalog/route';
import { GET as getLlmsFullTxtRoute } from '../../../app/llms-full.txt/route';
import { GET as getLlmsTxtRoute } from '../../../app/llms.txt/route';
import { GET as getWellKnownMcpRoute } from '../../../app/.well-known/mcp.json/route';
import {
  parseEcommerceUrlOrQuery,
  type MasterProduct,
  type MasterProductFilterParams,
  type MasterProductPriceHistorySummary,
  type MerchantOffer,
  type ReviewAnalysisSummary,
  type UrlInspectionResult,
} from '../../../lib/rate-api';
import { ALL_CANONICAL_CATEGORY_SLUGS } from '../../../lib/rate-domain';
import { normalizeChainBranchesPayload } from '../../../lib/chain-branches';
import { normalizeItemRelationsPayload } from '../../../lib/item-relations';
import { formatProductDisplayTitle } from '../../../lib/product-display-title';
import { getCachedItemBySlug } from '../index';
import type { CrossPlatformDealRadarResponse } from '../deals';

const FIXED_NOW_ISO = '2026-11-22T14:30:00.000Z';

function makeProduct(
  overrides: Partial<MasterProduct> & { id: string; slug: string; name: string }
): MasterProduct {
  return {
    brand: 'Apple',
    model: overrides.name,
    model_key: overrides.slug,
    has_5g: true,
    specifications: {
      display: { refresh_rate_hz: 120, type: 'LTPO OLED' },
      hardware: { chipset: 'Apple A18 Pro', ram_gb: 8 },
      battery: { capacity_mah: 4685, fast_charging_w: 30 },
    },
    key_specs: {
      chipset: 'Apple A18 Pro',
      ram_gb: 8,
      storage_gb: 256,
    },
    images: ['/img/devices/apple-iphone-16-pro-max-256gb.jpg'],
    colors: ['Natural Titanium'],
    min_price: 28_990_000,
    max_price: 32_990_000,
    merchant_count: 4,
    total_reviews: 48,
    average_rating: 4.8,
    rating_score: 4.82,
    user_rating_weighted: 4.82,
    expert_rating: 9.4,
    authentic_review_count: 42,
    criteria_scores: {
      screen: { score: 4.8, writers: 12 },
      performance: { score: 4.9, writers: 12 },
      camera: { score: 4.9, writers: 12 },
      battery: { score: 4.6, writers: 12 },
      value: { score: 4.2, writers: 12 },
    },
    status: 'published',
    metadata: { category_slug: 'smartphones' },
    updated_at: '2026-11-22T12:00:00.000Z',
    ...overrides,
  } as MasterProduct;
}

function makeOffer(
  overrides: Partial<MerchantOffer> & {
    id: string;
    platform: string;
    price_current: number;
  }
): MerchantOffer {
  return {
    title: 'Apple iPhone 16 Pro Max 256GB Chính hãng VN/A',
    price_original: 34_990_000,
    stock: 15,
    rating_star: 4.9,
    rating_count: 120,
    url: `https://${overrides.platform}.vn/product/${overrides.id}`,
    availability: 'in_stock',
    merchant: {
      id: `merchant-${overrides.platform}`,
      name: `${overrides.platform.toUpperCase()} Official`,
      platform: overrides.platform,
      is_official: true,
      rating_star: 4.9,
      follower_count: 50_000,
      location: 'Ho Chi Minh City',
      risk_score: 8,
      dosafe_risk_score: 0,
      review_risk_score: 8,
      review_risk_breakdown: { total_reviews: 25 },
    },
    ...overrides,
  };
}

const iphoneProduct = makeProduct({
  id: '11111111-1111-4111-8111-000000000001',
  slug: 'apple-iphone-16-pro-max-256gb',
  name: 'Apple iPhone 16 Pro Max 256GB',
  brand: 'Apple',
});

const galaxyProduct = makeProduct({
  id: '11111111-1111-4111-8111-000000000002',
  slug: 'samsung-galaxy-s25-ultra-256gb',
  name: 'Samsung Galaxy S25 Ultra 256GB',
  brand: 'Samsung',
  min_price: 26_490_000,
  max_price: 30_990_000,
  rating_score: 4.78,
  user_rating_weighted: 4.78,
  expert_rating: 9.2,
  criteria_scores: {
    screen: { score: 4.9, writers: 10 },
    performance: { score: 4.95, writers: 10 },
    camera: { score: 4.6, writers: 10 },
    battery: { score: 4.85, writers: 10 },
    value: { score: 4.7, writers: 10 },
  },
});

const macbookProduct = makeProduct({
  id: '11111111-1111-4111-8111-000000000003',
  slug: 'apple-macbook-air-m3-16gb-256gb',
  name: 'Apple MacBook Air M3 16GB 256GB',
  brand: 'Apple',
  metadata: { category_slug: 'laptops' },
});

const sampleOffersForIphone: MerchantOffer[] = [
  // Bait-price silicone case trap (must be excluded from floor!)
  makeOffer({
    id: 'offer-bait-case',
    platform: 'shopee',
    title: 'Ốp lưng silicon iPhone 16 Pro Max',
    price_current: 89_000,
    price_original: 150_000,
    merchant: {
      id: 'merchant-random',
      name: 'Random Case Shop',
      platform: 'shopee',
      is_official: false,
      rating_star: 4.2,
      follower_count: 100,
      location: 'Hanoi',
      risk_score: 45,
      dosafe_risk_score: 0,
      // No analysed reviews -> must be nulled by withPublicOfferReviewRisk
      review_risk_score: 25,
      review_risk_breakdown: { total_reviews: 0 },
    },
  }),
  // Sold-out stale cheap listing (must be excluded from floor!)
  makeOffer({
    id: 'offer-sold-out',
    platform: 'tiki',
    price_current: 25_990_000,
    availability: 'out_of_stock',
  }),
  // Valid Official Mall floor offer
  makeOffer({
    id: 'offer-cps-official',
    platform: 'cellphones',
    price_current: 28_990_000,
    price_original: 34_990_000,
    url: 'https://cellphones.com.vn/iphone-16-pro-max.html',
  }),
  makeOffer({
    id: 'offer-shopee-mall',
    platform: 'shopee',
    price_current: 29_490_000,
    price_original: 34_990_000,
    url: 'https://shopee.vn/Apple-iPhone-16-Pro-Max-i.88201679.27110898667',
    merchant: {
      id: 'merchant-shopee-unanalysed',
      name: 'Apple Flagship Store',
      platform: 'shopee',
      is_official: true,
      rating_star: 4.9,
      follower_count: 900_000,
      location: 'Ho Chi Minh City',
      risk_score: 5,
      dosafe_risk_score: 0,
      dosafe_risk_known: false,
      review_risk_score: 12,
      review_risk_breakdown: { total_reviews: 0 },
    } as MerchantOffer['merchant'] & { dosafe_risk_known: boolean },
  }),
  makeOffer({
    id: 'offer-tgdd',
    platform: 'tgdd',
    price_current: 30_990_000,
    price_original: 34_990_000,
    url: 'https://www.thegioididong.com/dtdd/iphone-16-pro-max',
  }),
];

const sampleOffersForGalaxy: MerchantOffer[] = [
  makeOffer({
    id: 'offer-galaxy-cps',
    platform: 'cellphones',
    title: 'Samsung Galaxy S25 Ultra 256GB',
    price_current: 26_490_000,
    price_original: 31_990_000,
    url: 'https://cellphones.com.vn/samsung-galaxy-s25-ultra.html',
  }),
  makeOffer({
    id: 'offer-galaxy-fpt',
    platform: 'fptshop',
    title: 'Samsung Galaxy S25 Ultra 256GB',
    price_current: 27_990_000,
    price_original: 31_990_000,
    url: 'https://fptshop.com.vn/dien-thoai/samsung-galaxy-s25-ultra',
  }),
  makeOffer({
    id: 'offer-galaxy-hhm',
    platform: 'hoangha',
    title: 'Samsung Galaxy S25 Ultra 256GB',
    price_current: 26_790_000,
    price_original: 31_990_000,
    url: 'https://hoanghamobile.com/dien-thoai/samsung-galaxy-s25-ultra',
  }),
];

function createMockReaders(): McpDataReaders {
  const catalog = Array.from({ length: 14 }, (_, i) =>
    i === 0
      ? iphoneProduct
      : i === 1
        ? galaxyProduct
        : makeProduct({
            id: `11111111-1111-4111-8111-0000000000${String(i + 10).padStart(2, '0')}`,
            slug: `sample-phone-${i + 1}`,
            name: `Sample Phone ${i + 1}`,
            min_price: 10_000_000 + i * 500_000,
          })
  );

  return {
    nowIso: () => FIXED_NOW_ISO,
    resolveCompareTokenTarget: async (rawToken) => {
      const trimmed = rawToken.trim();
      if (trimmed.includes('@')) {
        const [base, vKey] = trimmed.split('@');
        if (
          base?.toLowerCase() === 'iphone-16-pro-max' &&
          vKey?.toLowerCase() === '256gb'
        ) {
          return {
            variantSlug: iphoneProduct.slug,
            itemId: 'item-iphone-16-pro-max',
          };
        }
        return { variantSlug: null, itemId: null };
      }
      if (trimmed.toLowerCase() === 'iphone-16-pro-max') {
        return {
          variantSlug: iphoneProduct.slug,
          itemId: 'item-iphone-16-pro-max',
        };
      }
      if (trimmed.toLowerCase() === iphoneProduct.slug) {
        return {
          variantSlug: iphoneProduct.slug,
          itemId: 'item-iphone-16-pro-max',
        };
      }
      return { variantSlug: trimmed.toLowerCase(), itemId: null };
    },
    getCachedMasterProducts: async (params) => {
      const lim = params?.limit ?? 24;
      return catalog
        .filter((p) =>
          params?.search
            ? p.name.toLowerCase().includes(params.search.toLowerCase())
            : true
        )
        .slice(0, lim);
    },
    getCachedMasterProductBySlug: async (slug) => {
      const lower = slug.toLowerCase();
      if (lower === iphoneProduct.slug) return iphoneProduct;
      if (lower === galaxyProduct.slug) return galaxyProduct;
      if (lower === macbookProduct.slug) return macbookProduct;
      return null;
    },
    getCachedMasterProductOffers: async (id) => {
      if (id === iphoneProduct.id) return sampleOffersForIphone;
      if (id === galaxyProduct.id) return sampleOffersForGalaxy;
      return [
        makeOffer({
          id: `offer-${id}-1`,
          platform: 'cellphones',
          price_current: 15_990_000,
        }),
        makeOffer({
          id: `offer-${id}-2`,
          platform: 'fptshop',
          price_current: 16_490_000,
        }),
      ];
    },
    getCachedMasterProductReviews: async () => [],
    getCachedMasterProductReviewSummary:
      async (): Promise<ReviewAnalysisSummary> => ({
        total_analyzed: 48,
        authentic_pct: 88,
        suspicious_pct: 8,
        fake_pct: 4,
        pros: [
          'Excellent 5x tetraprism camera',
          'Cool thermals under sustained load',
        ],
        cons: ['30W wired charging is slower than peers'],
        ai_summary:
          'Verified buyers praise camera consistency and battery life.',
      }),
    getCachedMasterProductPriceHistory:
      async (): Promise<MasterProductPriceHistorySummary> => ({
        points: [
          {
            id: 1,
            product_id: 'offer-cps-official',
            merchant_name: 'CELLPHONES Official',
            platform: 'cellphones',
            is_official: true,
            price: 28_990_000,
            price_original: 34_990_000,
            recorded_at: '2026-11-22T13:45:00.000Z',
            source: 'crawler',
          },
        ],
        byOffer: {
          'offer-cps-official': {
            product_id: 'offer-cps-official',
            merchant_name: 'CELLPHONES Official',
            platform: 'cellphones',
            price_current: 28_990_000,
            price_original: 34_990_000,
            claimed_discount_pct: 17,
            real_discount_vs_median_pct: 4.9,
            historical_min_price: 28_790_000,
            historical_max_price: 33_990_000,
            historical_median_price: 30_490_000,
            observation_count: 14,
            verdict: 'genuine_deal',
            badge_label: 'Genuine Deal',
            explanation: '4.9% below historical median.',
          },
        },
        lowestEverPrice: 28_790_000,
        lowestEverDate: '2026-11-11T00:00:00.000Z',
        lowestEverMerchant: 'CELLPHONES Official',
        highestEverPrice: 33_990_000,
        currentMinPrice: 28_990_000,
        fakeDiscountCount: 0,
        genuineDealCount: 2,
      }),
    getCachedCompareMasterProducts: async (csv) => {
      const slugs = csv.split(',').map((s) => s.trim().toLowerCase());
      const matched = slugs
        .map((s) => {
          if (s === iphoneProduct.slug) return iphoneProduct;
          if (s === galaxyProduct.slug) return galaxyProduct;
          if (s === macbookProduct.slug) return macbookProduct;
          return null;
        })
        .filter((p): p is MasterProduct => p !== null);
      if (matched.length === 0) return [];
      const firstCat =
        (matched[0]!.metadata as { category_slug?: string })?.category_slug ??
        'smartphones';
      return matched.filter(
        (p) =>
          ((p.metadata as { category_slug?: string })?.category_slug ??
            'smartphones') === firstCat
      );
    },
    getCachedFilteredReviewCountsByMaster: async () => ({
      [iphoneProduct.id]: 6,
      [galaxyProduct.id]: 3,
    }),
    getCachedInspectProductOrShopUrl: async (
      rawQuery
    ): Promise<UrlInspectionResult> => ({
      query: rawQuery,
      matchedType: 'product_listing',
      parsedUrl: parseEcommerceUrlOrQuery(rawQuery),
      masterProduct: iphoneProduct,
      matchedOffer: sampleOffersForIphone[3]!,
      allOffers: sampleOffersForIphone,
      discountAnalysis: null,
      priceHistory: null,
      reviewSummary: null,
      merchantProfile: null,
      suggestions: [galaxyProduct],
    }),
    getCrossPlatformDealRadar: async (
      opts
    ): Promise<CrossPlatformDealRadarResponse> => {
      const deals = Array.from({ length: 12 }, (_, idx) => ({
        id: `deal-phone-${idx + 1}`,
        verdict:
          idx === 0
            ? ('genuine_all_time_low' as const)
            : ('best_market_deal' as const),
        verdictBadgeVi: 'Giá Tốt Nhất Hiện Có',
        productSlug: idx === 0 ? iphoneProduct.slug : `sample-phone-${idx + 1}`,
        productName: idx === 0 ? iphoneProduct.name : `Sample Phone ${idx + 1}`,
        brand: idx % 2 === 0 ? 'Apple' : 'Samsung',
        categorySlug: 'smartphones' as const,
        productHref: `/smartphones/${idx === 0 ? iphoneProduct.slug : `sample-phone-${idx + 1}`}`,
        imageUrl: '/img/devices/apple-iphone-16-pro-max-256gb.jpg',
        platform: idx % 2 === 0 ? 'cellphones' : 'shopee',
        merchantId: `merchant-${idx + 1}`,
        merchantName:
          idx % 2 === 0 ? 'CellphoneS Official' : 'Third-Party Shop',
        isOfficialMall: idx % 2 === 0,
        merchantRiskScore: 8,
        offerUrl: 'https://cellphones.com.vn/iphone-16-pro-max.html',
        priceCurrent: 18_000_000 + idx * 2_000_000,
        priceOriginal: 22_000_000 + idx * 2_000_000,
        marketMedianPrice: 20_500_000 + idx * 2_000_000,
        marketMinPrice: 18_000_000 + idx * 2_000_000,
        marketMaxPrice: 23_000_000 + idx * 2_000_000,
        savingsVsMedianVnd: 2_500_000,
        savingsVsMedianPct: 11.2,
        marketOfferCount: 6,
        claimedDiscountPct: 18,
        fakeMarkupPct: 0,
        jreviewsScore10: 9.4,
        explanationVi: 'Rẻ hơn trung vị.',
      }));
      return {
        generatedAt: FIXED_NOW_ISO,
        categoryFilter: opts?.categorySlug ?? 'all',
        platformFilter: opts?.platform ?? 'all',
        totalClustersAnalyzed: 28,
        totalOffersAnalyzed: 164,
        totalMerchantsAnalyzed: 22,
        genuineDeals: deals,
        fakeSaleTraps: [],
        priceSpreadLeaders: [],
      };
    },
  };
}

function makeMcpRequest(
  body: string | ReadableStream<Uint8Array>,
  headers?: Record<string, string>
): NextRequest {
  const init: RequestInit & { duplex?: 'half' } = {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-forwarded-for': '203.0.113.10',
      ...headers,
    },
    body,
    ...(typeof body !== 'string' ? { duplex: 'half' } : {}),
  };
  return new NextRequest('https://rate.vn/api/mcp', init as never);
}

async function runMcpTestSuite() {
  console.warn(
    '🧪 Running Rate Shopping MCP Server & AI Discovery Test Suite...'
  );

  // 0. Source-level server-only and zero em-dash / en-dash check
  const mcpSourcePath = path.resolve(__dirname, '../mcp.ts');
  const mcpSource = fs.readFileSync(mcpSourcePath, 'utf8');
  assert.ok(
    mcpSource.startsWith("import 'server-only';"),
    "mcp.ts must start with import 'server-only';"
  );
  for (const [label, text] of [
    ['mcp.ts', mcpSource],
    ['/llms.txt', buildRateLlmsTxt()],
    ['/llms-full.txt', buildRateLlmsFullTxt()],
    ['/.well-known/api-catalog', JSON.stringify(buildRateApiCatalogLinkset())],
    [
      '/.well-known/mcp.json',
      JSON.stringify(buildRateWellKnownMcpDescriptor()),
    ],
  ] as const) {
    assert.equal(
      /[\u2013\u2014]/.test(text),
      false,
      `${label} must contain zero em-dashes or en-dashes`
    );
  }

  // 1. Route HTTP method guards (GET -> 405, DELETE -> 405, OPTIONS -> 204)
  const getRes = await getMcpRoute();
  assert.equal(getRes.status, 405);
  assert.equal(getRes.headers.get('allow'), 'POST, OPTIONS');
  assert.equal(getRes.headers.get('access-control-allow-origin'), '*');
  const getErrJson = (await getRes.json()) as {
    jsonrpc: string;
    error: { code: number };
  };
  assert.equal(getErrJson.jsonrpc, '2.0');
  assert.equal(getErrJson.error.code, -32600);

  const deleteRes = await deleteMcpRoute();
  assert.equal(deleteRes.status, 405);
  assert.equal(deleteRes.headers.get('allow'), 'POST, OPTIONS');

  const optRes = await optionsMcpRoute();
  assert.equal(optRes.status, 204);
  assert.equal(optRes.headers.get('allow'), 'POST, OPTIONS');
  assert.equal(
    optRes.headers.get('access-control-allow-methods'),
    'POST, OPTIONS'
  );

  const readers = createMockReaders();
  const limiter = new BoundedSlidingWindowRateLimiter({
    windowMs: 60_000,
    maxRequests: 100,
  });
  const auditLimiter = new BoundedSlidingWindowRateLimiter({
    windowMs: 60_000,
    maxRequests: 100,
  });

  // 2. initialize (2025-06-18, 2025-03-26 backward compatibility, and unknown version negotiation)
  const initRes = await postMcpRoute(
    makeMcpRequest(
      JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: {
          protocolVersion: '2025-06-18',
          capabilities: {},
          clientInfo: { name: 'claude-desktop', version: '1.2.0' },
        },
      })
    )
  );
  assert.equal(initRes.status, 200);
  assert.equal(
    initRes.headers.get('mcp-protocol-version'),
    MCP_LATEST_PROTOCOL_VERSION
  );
  const initBody = (await initRes.json()) as {
    jsonrpc: string;
    id: number;
    result: {
      protocolVersion: string;
      capabilities: {
        tools: { listChanged: boolean };
        resources: { subscribe: boolean; listChanged: boolean };
        prompts: { listChanged: boolean };
      };
      serverInfo: { name: string; version: string };
    };
  };
  assert.equal(initBody.jsonrpc, '2.0');
  assert.equal(initBody.id, 1);
  assert.equal(initBody.result.protocolVersion, '2025-06-18');
  assert.equal(initBody.result.capabilities.tools.listChanged, false);
  assert.deepEqual(initBody.result.capabilities.resources, {
    subscribe: false,
    listChanged: false,
  });
  assert.deepEqual(initBody.result.capabilities.prompts, {
    listChanged: false,
  });
  assert.equal(initBody.result.serverInfo.name, 'rate-vn-shopping-mcp');
  assert.equal(initBody.result.serverInfo.version, '1.1.1');
  assert.equal(MCP_SERVER_INFO.version, '1.1.1');

  const initLegacyRes = await handleMcpHttpPost(
    makeMcpRequest(
      JSON.stringify({
        jsonrpc: '2.0',
        id: 'init-legacy',
        method: 'initialize',
        params: { protocolVersion: '2025-03-26' },
      })
    ),
    { readers, rateLimiter: limiter, auditUrlRateLimiter: auditLimiter }
  );
  assert.equal(initLegacyRes.status, 200);
  assert.equal(initLegacyRes.headers.get('mcp-protocol-version'), '2025-03-26');
  const initLegacyJson = (await initLegacyRes.json()) as {
    result: { protocolVersion: string };
  };
  assert.equal(initLegacyJson.result.protocolVersion, '2025-03-26');

  const initFutureRes = await handleMcpHttpPost(
    makeMcpRequest(
      JSON.stringify({
        jsonrpc: '2.0',
        id: 'init-future',
        method: 'initialize',
        params: { protocolVersion: '2099-01-01' },
      })
    ),
    { readers, rateLimiter: limiter, auditUrlRateLimiter: auditLimiter }
  );
  assert.equal(initFutureRes.status, 200);
  const initFutureJson = (await initFutureRes.json()) as {
    result: { protocolVersion: string };
  };
  assert.equal(initFutureJson.result.protocolVersion, '2025-06-18');

  // 3. notifications/initialized (202 Accepted without id, 200 JSON-RPC ack with id) & ping
  const notifRes = await postMcpRoute(
    makeMcpRequest(
      JSON.stringify({
        jsonrpc: '2.0',
        method: 'notifications/initialized',
      })
    )
  );
  assert.equal(notifRes.status, 202);
  assert.equal(await notifRes.text(), '');

  const notifWithIdRes = await postMcpRoute(
    makeMcpRequest(
      JSON.stringify({
        jsonrpc: '2.0',
        id: 'notif-1',
        method: 'notifications/initialized',
      })
    )
  );
  assert.equal(notifWithIdRes.status, 200);
  assert.deepEqual(await notifWithIdRes.json(), {
    jsonrpc: '2.0',
    id: 'notif-1',
    result: {},
  });

  const pingRes = await postMcpRoute(
    makeMcpRequest(JSON.stringify({ jsonrpc: '2.0', id: 7, method: 'ping' }))
  );
  assert.equal(pingRes.status, 200);
  assert.deepEqual(await pingRes.json(), {
    jsonrpc: '2.0',
    id: 7,
    result: {},
  });

  // 4. tools/list & Zod 4 JSON Schema verification
  const listRes = await postMcpRoute(
    makeMcpRequest(
      JSON.stringify({ jsonrpc: '2.0', id: 'list-1', method: 'tools/list' })
    )
  );
  assert.equal(listRes.status, 200);
  const listJson = (await listRes.json()) as {
    result: { tools: typeof MCP_TOOL_DEFINITIONS };
  };
  assert.equal(listJson.result.tools.length, 21);
  assert.deepEqual(
    listJson.result.tools.map((t) => t.name),
    [
      'search_verified_catalog',
      'get_22_store_offers_and_price_truth',
      'compare_devices_by_use_case',
      'audit_listing_url',
      'get_genuine_deals',
      'optimize_combo_cart',
      'calculate_effective_price',
      'get_chain_branches',
      'get_place_location_facets',
      'get_item_relations',
      'get_bank_type_facets',
      'search_verified_businesses',
      'get_business_profile',
      'get_merchant_trust_profile',
      'get_category_leaderboard',
      'get_reviewer_profile',
      'get_price_history_summary',
      'get_item_review_highlights',
      'verify_product_origin',
      'match_shopping_intent',
      'advise_buy_or_wait',
    ]
  );
  for (const tool of listJson.result.tools) {
    assert.equal(tool.inputSchema.type, 'object');
    assert.equal(
      typeof tool.inputSchema.properties,
      'object',
      `${tool.name} inputSchema must expose a properties object`
    );
    assert.ok(
      tool.inputSchema.properties !== null &&
        !Array.isArray(tool.inputSchema.properties),
      `${tool.name} inputSchema.properties must be a plain object`
    );
    // DOS/Rate#4107: Omit additionalProperties and $schema from exported JSON Schema
    // for strict Google Gemini FunctionDeclaration compatibility while keeping
    // server-side Zod .strictObject() validation intact on tools/call.
    assert.equal(
      Object.prototype.hasOwnProperty.call(
        tool.inputSchema,
        'additionalProperties'
      ),
      false,
      `${tool.name} inputSchema must omit additionalProperties`
    );
    assert.equal(
      Object.prototype.hasOwnProperty.call(tool.inputSchema, '$schema'),
      false,
      `${tool.name} inputSchema must omit $schema`
    );
    assert.equal(tool.annotations.readOnlyHint, true);
    assert.equal(tool.annotations.destructiveHint, false);
  }
  const offersSchema = listJson.result.tools.find(
    (t) => t.name === 'get_22_store_offers_and_price_truth'
  )!.inputSchema as {
    required?: string[];
    properties: Record<string, { maximum?: number }>;
  };
  assert.deepEqual(offersSchema.required, ['slug']);
  assert.equal(offersSchema.properties.limit?.maximum, MAX_MCP_RESULT_ITEMS);

  const comboSchema = listJson.result.tools.find(
    (t) => t.name === 'optimize_combo_cart'
  )!.inputSchema as {
    required?: string[];
    properties: Record<string, { minItems?: number; maxItems?: number }>;
  };
  assert.deepEqual(comboSchema.required, ['items']);
  assert.equal(comboSchema.properties.items?.minItems, 2);
  assert.equal(comboSchema.properties.items?.maxItems, 5);

  const effPriceSchema = listJson.result.tools.find(
    (t) => t.name === 'calculate_effective_price'
  )!.inputSchema as {
    required?: string[];
    properties: Record<string, { maximum?: number }>;
  };
  assert.deepEqual(effPriceSchema.required, ['slug']);
  assert.equal(effPriceSchema.properties.discountPercent?.maximum, 80);
  assert.equal(effPriceSchema.properties.installmentFeePercent?.maximum, 15);

  const chainBranchesSchema = listJson.result.tools.find(
    (t) => t.name === 'get_chain_branches'
  )!.inputSchema as {
    required?: string[];
    properties: Record<
      string,
      { minimum?: number; maximum?: number; enum?: string[] }
    >;
  };
  assert.deepEqual(chainBranchesSchema.required, ['slug']);
  assert.equal(chainBranchesSchema.properties.limit?.minimum, 1);
  assert.equal(chainBranchesSchema.properties.limit?.maximum, 50);
  assert.equal(chainBranchesSchema.properties.offset?.minimum, 0);
  assert.equal(chainBranchesSchema.properties.offset?.maximum, 500);
  assert.deepEqual(chainBranchesSchema.properties.sort?.enum, [
    'rating_desc',
    'name_asc',
  ]);

  const placeFacetsSchema = listJson.result.tools.find(
    (t) => t.name === 'get_place_location_facets'
  )!.inputSchema as {
    required?: string[];
    properties: Record<string, { enum?: string[] }>;
  };
  assert.deepEqual(placeFacetsSchema.required, ['category']);
  assert.equal(placeFacetsSchema.properties.category?.enum?.length, 12);

  const itemRelationsSchema = listJson.result.tools.find(
    (t) => t.name === 'get_item_relations'
  )!.inputSchema as {
    required?: string[];
  };
  assert.deepEqual(itemRelationsSchema.required, ['slug']);

  // 5. Tool 1: search_verified_catalog (caps <= 10, excludes bait/sold-out, includes citations + freshness)
  const searchRes = await handleMcpHttpPost(
    makeMcpRequest(
      JSON.stringify({
        jsonrpc: '2.0',
        id: 'call-search',
        method: 'tools/call',
        params: {
          name: 'search_verified_catalog',
          arguments: { category: 'smartphones', limit: 10 },
        },
      })
    ),
    { readers, rateLimiter: limiter, auditUrlRateLimiter: auditLimiter }
  );
  assert.equal(searchRes.status, 200);
  const searchJson = (await searchRes.json()) as {
    result: {
      isError?: boolean;
      content: Array<{ type: string; text: string }>;
      structuredContent: {
        ok: boolean;
        returned_count: number;
        canonical_citation_url: string;
        observed_at: string;
        items: Array<{
          slug: string;
          verified_min_price_vnd: number | null;
          excluded_unavailable_offer_count: number;
          excluded_bait_offer_count: number;
          canonical_citation_url: string;
          observed_at: string;
          price_observed_at: string;
        }>;
      };
    };
  };
  assert.equal(searchJson.result.isError, undefined);
  assert.equal(searchJson.result.structuredContent.ok, true);
  assert.equal(searchJson.result.structuredContent.returned_count, 10);
  assert.equal(
    searchJson.result.structuredContent.canonical_citation_url,
    'https://rate.vn/smartphones'
  );
  const firstSearchItem = searchJson.result.structuredContent.items[0]!;
  assert.equal(firstSearchItem.slug, 'apple-iphone-16-pro-max-256gb');
  // Bait 89k case and 25.99M sold-out listing must be excluded -> floor is 28,990,000 VND!
  assert.equal(firstSearchItem.verified_min_price_vnd, 28_990_000);
  assert.equal(firstSearchItem.excluded_unavailable_offer_count, 1);
  assert.equal(firstSearchItem.excluded_bait_offer_count, 1);
  for (const item of searchJson.result.structuredContent.items) {
    assert.ok(
      item.canonical_citation_url.startsWith(`${CANONICAL_RATE_ORIGIN}/`)
    );
    assert.ok(Date.parse(item.observed_at) > 0);
    assert.ok(Date.parse(item.price_observed_at) > 0);
  }
  assert.deepEqual(
    JSON.parse(searchJson.result.content[0]!.text),
    searchJson.result.structuredContent
  );

  // 6. Tool 2: get_22_store_offers_and_price_truth
  const offersRes = await handleMcpHttpPost(
    makeMcpRequest(
      JSON.stringify({
        jsonrpc: '2.0',
        id: 'call-offers',
        method: 'tools/call',
        params: {
          name: 'get_22_store_offers_and_price_truth',
          arguments: {
            slug: 'apple-iphone-16-pro-max-256gb',
            officialOnly: true,
            limit: 10,
          },
        },
      })
    ),
    { readers, rateLimiter: limiter, auditUrlRateLimiter: auditLimiter }
  );
  assert.equal(offersRes.status, 200);
  const offersBody = (await offersRes.json()) as {
    result: {
      structuredContent: {
        ok: boolean;
        canonical_citation_url: string;
        price_observed_at: string;
        price_truth: {
          verified_min_price_vnd: number;
          excluded_unavailable_offer_count: number;
          excluded_bait_offer_count: number;
        };
        review_trust_summary: {
          trust_model: string;
          authentic_pct: number;
        };
        offers: Array<{
          id: string;
          price_current_vnd: number;
          merchant: { review_risk_score: number | null };
          canonical_citation_url: string;
          price_observed_at: string | null;
          observed_at: string | null;
        }>;
      };
    };
  };
  const offersData = offersBody.result.structuredContent;
  assert.equal(offersData.ok, true);
  assert.equal(
    offersData.canonical_citation_url,
    'https://rate.vn/smartphones/apple-iphone-16-pro-max-256gb'
  );
  assert.equal(offersData.price_observed_at, '2026-11-22T13:45:00.000Z');
  assert.equal(offersData.price_truth.verified_min_price_vnd, 28_990_000);
  assert.equal(offersData.price_truth.excluded_unavailable_offer_count, 1);
  assert.equal(offersData.price_truth.excluded_bait_offer_count, 1);
  assert.equal(
    offersData.review_trust_summary.trust_model,
    'review_trust_v2_6_axis'
  );
  assert.equal(offersData.review_trust_summary.authentic_pct, 88);
  assert.equal(offersData.offers.length, 3);
  assert.equal(offersData.offers[0]!.id, 'offer-cps-official');
  // Merchant with 0 analysed reviews must report null review_risk_score (#1376)
  const shopeeOffer = offersData.offers.find(
    (o) => o.id === 'offer-shopee-mall'
  )!;
  assert.equal(shopeeOffer.merchant.review_risk_score, null);
  for (const offer of offersData.offers) {
    assert.equal(
      offer.canonical_citation_url,
      'https://rate.vn/smartphones/apple-iphone-16-pro-max-256gb#offers-table'
    );
  }
  assert.equal(
    offersData.offers[0]!.price_observed_at,
    '2026-11-22T13:45:00.000Z'
  );
  assert.equal(offersData.offers[0]!.observed_at, '2026-11-22T13:45:00.000Z');
  for (const unverifiedSibling of offersData.offers.slice(1)) {
    assert.equal(unverifiedSibling.price_observed_at, null);
    assert.equal(unverifiedSibling.observed_at, null);
  }

  // DOS/Rate#2531: an in-stock offer last crawled long ago is no verified floor.
  // It is counted with the unavailable ones; a fresh offer is unchanged.
  const staleReaders: McpDataReaders = {
    ...readers,
    getCachedMasterProductOffers: async (id) => [
      ...(await readers.getCachedMasterProductOffers(id)),
      makeOffer({
        id: 'offer-stale-cheapest',
        platform: 'hoangha',
        price_current: 27_000_000,
        observed_at: '2026-01-01T00:00:00.000Z',
      }),
    ],
  };
  const staleOffersRes = await handleMcpHttpPost(
    makeMcpRequest(
      JSON.stringify({
        jsonrpc: '2.0',
        id: 'call-offers-stale',
        method: 'tools/call',
        params: {
          name: 'get_22_store_offers_and_price_truth',
          arguments: {
            slug: 'apple-iphone-16-pro-max-256gb',
            officialOnly: true,
            limit: 10,
          },
        },
      })
    ),
    {
      readers: staleReaders,
      // Its own limiter: the shared one has a fixed budget the later calls use.
      rateLimiter: new BoundedSlidingWindowRateLimiter({
        windowMs: 60_000,
        maxRequests: 10,
      }),
      auditUrlRateLimiter: auditLimiter,
    }
  );
  const staleOffersData = (
    (await staleOffersRes.json()) as {
      result: {
        structuredContent: {
          price_truth: {
            verified_min_price_vnd: number;
            excluded_unavailable_offer_count: number;
          };
          offers: Array<{ id: string }>;
        };
      };
    }
  ).result.structuredContent;
  assert.equal(
    staleOffersData.price_truth.verified_min_price_vnd,
    28_990_000,
    'the stale 27M offer is not the verified floor'
  );
  assert.equal(
    staleOffersData.price_truth.excluded_unavailable_offer_count,
    2,
    'sold out plus stale'
  );
  assert.ok(
    !staleOffersData.offers.some((o) => o.id === 'offer-stale-cheapest'),
    'a stale offer is not listed as a current offer'
  );

  // Not-found slug returns domain isError: true with citation URL
  const missingSlugRes = await handleMcpHttpPost(
    makeMcpRequest(
      JSON.stringify({
        jsonrpc: '2.0',
        id: 'call-missing-slug',
        method: 'tools/call',
        params: {
          name: 'get_22_store_offers_and_price_truth',
          arguments: { slug: 'unknown-device-slug-2026' },
        },
      })
    ),
    { readers, rateLimiter: limiter, auditUrlRateLimiter: auditLimiter }
  );
  const missingSlugJson = (await missingSlugRes.json()) as {
    result: {
      isError: boolean;
      structuredContent: { ok: boolean; canonical_citation_url: string };
    };
  };
  assert.equal(missingSlugJson.result.isError, true);
  assert.equal(missingSlugJson.result.structuredContent.ok, false);
  assert.equal(
    missingSlugJson.result.structuredContent.canonical_citation_url,
    CANONICAL_RATE_ORIGIN
  );

  // 7. Tool 3: compare_devices_by_use_case (weight overrides shift winner & cross-category check)
  const comparePhotoRes = await handleMcpHttpPost(
    makeMcpRequest(
      JSON.stringify({
        jsonrpc: '2.0',
        id: 'call-compare-photo',
        method: 'tools/call',
        params: {
          name: 'compare_devices_by_use_case',
          arguments: {
            slugs: [
              'apple-iphone-16-pro-max-256gb',
              'samsung-galaxy-s25-ultra-256gb',
            ],
            weights: {
              camera: 90,
              screen: 0,
              performance: 0,
              battery: 0,
              value: 10,
            },
          },
        },
      })
    ),
    { readers, rateLimiter: limiter, auditUrlRateLimiter: auditLimiter }
  );
  const comparePhotoJson = (await comparePhotoRes.json()) as {
    result: {
      structuredContent: {
        ok: boolean;
        recommended_slug_for_use_case: string;
        canonical_citation_url: string;
        devices: Array<{
          slug: string;
          canonical_citation_url: string;
          observed_at: string;
        }>;
      };
    };
  };
  assert.equal(comparePhotoJson.result.structuredContent.ok, true);
  assert.equal(
    comparePhotoJson.result.structuredContent.recommended_slug_for_use_case,
    'apple-iphone-16-pro-max-256gb'
  );
  assert.ok(
    comparePhotoJson.result.structuredContent.canonical_citation_url.startsWith(
      'https://rate.vn/compare?cat=smartphones&slugs='
    )
  );

  const compareValueRes = await handleMcpHttpPost(
    makeMcpRequest(
      JSON.stringify({
        jsonrpc: '2.0',
        id: 'call-compare-value',
        method: 'tools/call',
        params: {
          name: 'compare_devices_by_use_case',
          arguments: {
            slugs: [
              'apple-iphone-16-pro-max-256gb',
              'samsung-galaxy-s25-ultra-256gb',
            ],
            weights: {
              camera: 0,
              screen: 0,
              performance: 10,
              battery: 40,
              value: 50,
            },
          },
        },
      })
    ),
    { readers, rateLimiter: limiter, auditUrlRateLimiter: auditLimiter }
  );
  const compareValueJson = (await compareValueRes.json()) as {
    result: { structuredContent: { recommended_slug_for_use_case: string } };
  };
  assert.equal(
    compareValueJson.result.structuredContent.recommended_slug_for_use_case,
    'samsung-galaxy-s25-ultra-256gb'
  );

  const crossCatRes = await handleMcpHttpPost(
    makeMcpRequest(
      JSON.stringify({
        jsonrpc: '2.0',
        id: 'call-compare-cross',
        method: 'tools/call',
        params: {
          name: 'compare_devices_by_use_case',
          arguments: {
            slugs: [
              'apple-iphone-16-pro-max-256gb',
              'apple-macbook-air-m3-16gb-256gb',
            ],
          },
        },
      })
    ),
    { readers, rateLimiter: limiter, auditUrlRateLimiter: auditLimiter }
  );
  const crossCatJson = (await crossCatRes.json()) as {
    result: {
      isError: boolean;
      structuredContent: { excluded_cross_category_slugs: string[] };
    };
  };
  assert.equal(crossCatJson.result.isError, true);
  assert.deepEqual(
    crossCatJson.result.structuredContent.excluded_cross_category_slugs,
    ['apple-macbook-air-m3-16gb-256gb']
  );

  // 8. Tool 4: audit_listing_url + SSRF / unsupported host rejection
  const auditRes = await handleMcpHttpPost(
    makeMcpRequest(
      JSON.stringify({
        jsonrpc: '2.0',
        id: 'call-audit',
        method: 'tools/call',
        params: {
          name: 'audit_listing_url',
          arguments: {
            url: 'https://shopee.vn/Apple-iPhone-16-Pro-Max-i.88201679.27110898667?utm_source=fb&sp_atk=xyz',
            observedPriceVnd: 29_490_000,
            observedOriginalPriceVnd: 45_990_000,
          },
        },
      })
    ),
    { readers, rateLimiter: limiter, auditUrlRateLimiter: auditLimiter }
  );
  const auditJson = (await auditRes.json()) as {
    result: {
      structuredContent: {
        ok: boolean;
        canonical_listing_url: string;
        canonical_citation_url: string;
        inspect_citation_url: string;
        observed_at: string;
        merchant_risk_summary: { review_risk_score: number | null };
        top_competing_offers: Array<{ canonical_citation_url: string }>;
      };
    };
  };
  assert.equal(auditJson.result.structuredContent.ok, true);
  assert.ok(
    !auditJson.result.structuredContent.canonical_listing_url.includes(
      'utm_source'
    )
  );
  assert.equal(
    auditJson.result.structuredContent.canonical_citation_url,
    'https://rate.vn/smartphones/apple-iphone-16-pro-max-256gb'
  );
  assert.equal(
    auditJson.result.structuredContent.merchant_risk_summary.review_risk_score,
    null
  );
  assert.ok(
    auditJson.result.structuredContent.top_competing_offers.length <= 5
  );

  for (const badUrl of [
    'http://localhost:3000/secret',
    'http://127.0.0.1/admin',
    'javascript:alert(1)',
    'https://evil.example/product/123',
  ]) {
    const badUrlRes = await handleMcpHttpPost(
      makeMcpRequest(
        JSON.stringify({
          jsonrpc: '2.0',
          id: 'bad-url',
          method: 'tools/call',
          params: { name: 'audit_listing_url', arguments: { url: badUrl } },
        })
      ),
      { readers, rateLimiter: limiter, auditUrlRateLimiter: auditLimiter }
    );
    const badUrlJson = (await badUrlRes.json()) as { error: { code: number } };
    assert.equal(
      badUrlJson.error.code,
      -32602,
      `must reject unsafe URL ${badUrl}`
    );
  }

  // 9. Tool 5: get_genuine_deals (caps <= 10, filters officialOnly & maxBudgetVnd)
  const dealsRes = await handleMcpHttpPost(
    makeMcpRequest(
      JSON.stringify({
        jsonrpc: '2.0',
        id: 'call-deals',
        method: 'tools/call',
        params: {
          name: 'get_genuine_deals',
          arguments: {
            category: 'smartphones',
            officialOnly: true,
            maxBudgetVnd: 30_000_000,
            limit: 10,
          },
        },
      })
    ),
    { readers, rateLimiter: limiter, auditUrlRateLimiter: auditLimiter }
  );
  const dealsJson = (await dealsRes.json()) as {
    result: {
      structuredContent: {
        ok: boolean;
        canonical_citation_url: string;
        deals: Array<{
          is_official_mall: boolean;
          price_current_vnd: number;
          canonical_citation_url: string;
          observed_at: string;
        }>;
      };
    };
  };
  assert.equal(dealsJson.result.structuredContent.ok, true);
  assert.equal(
    dealsJson.result.structuredContent.canonical_citation_url,
    'https://rate.vn/deals'
  );
  assert.ok(
    dealsJson.result.structuredContent.deals.length > 0 &&
      dealsJson.result.structuredContent.deals.length <= MAX_MCP_RESULT_ITEMS
  );
  for (const deal of dealsJson.result.structuredContent.deals) {
    assert.equal(deal.is_official_mall, true);
    assert.ok(deal.price_current_vnd <= 30_000_000);
    assert.ok(
      deal.canonical_citation_url.startsWith('https://rate.vn/smartphones/')
    );
    assert.equal(deal.observed_at, FIXED_NOW_ISO);
  }

  // 10. Security & anti-DoS guards: oversize body (413 / -32600), streamed oversize, Content-Type (415),
  //     batch arrays, invalid JSON-RPC, prototype keys, lone surrogates, rate limit 429, and error sanitization
  const oversizeHeaderRes = await handleMcpHttpPost(
    makeMcpRequest('{"jsonrpc":"2.0","id":1,"method":"ping"}', {
      'content-length': String(MAX_MCP_BODY_BYTES + 1),
    }),
    { readers, rateLimiter: limiter, auditUrlRateLimiter: auditLimiter }
  );
  assert.equal(oversizeHeaderRes.status, 413);
  const oversizeHeaderJson = (await oversizeHeaderRes.json()) as {
    error: { code: number; data: { code: string } };
  };
  assert.equal(oversizeHeaderJson.error.code, -32600);
  assert.equal(oversizeHeaderJson.error.data.code, 'PAYLOAD_TOO_LARGE');

  let streamedBytes = 0;
  const hugeStream = new ReadableStream<Uint8Array>({
    pull(controller) {
      streamedBytes += 4096;
      if (streamedBytes > 128 * 1024) controller.close();
      else controller.enqueue(new Uint8Array(4096).fill(65));
    },
  });
  const oversizeStreamRes = await handleMcpHttpPost(
    makeMcpRequest(hugeStream),
    { readers, rateLimiter: limiter, auditUrlRateLimiter: auditLimiter }
  );
  assert.equal(oversizeStreamRes.status, 413);
  assert.ok(
    streamedBytes <= MAX_MCP_BODY_BYTES + 8192,
    `oversize stream cancelled early at ${streamedBytes} bytes`
  );

  // Exact 16384-byte valid JSON body passes size guard
  const padPrefix = '{"jsonrpc":"2.0","id":"';
  const padSuffix = '","method":"ping"}';
  const exact16kId = 'x'.repeat(200);
  const exactPadded =
    `${padPrefix}${exact16kId}${padSuffix}` +
    ' '.repeat(
      MAX_MCP_BODY_BYTES -
        Buffer.byteLength(`${padPrefix}${exact16kId}${padSuffix}`, 'utf8')
    );
  assert.equal(Buffer.byteLength(exactPadded, 'utf8'), MAX_MCP_BODY_BYTES);
  const exact16kRes = await handleMcpHttpPost(makeMcpRequest(exactPadded), {
    readers,
    rateLimiter: limiter,
    auditUrlRateLimiter: auditLimiter,
  });
  assert.equal(exact16kRes.status, 200);

  // Wrong Content-Type -> 415
  const wrongCtRes = await handleMcpHttpPost(
    makeMcpRequest('{"jsonrpc":"2.0","id":1,"method":"ping"}', {
      'content-type': 'text/plain',
    }),
    { readers, rateLimiter: limiter, auditUrlRateLimiter: auditLimiter }
  );
  assert.equal(wrongCtRes.status, 415);

  // Batch array -> 400 -32600
  const batchRes = await handleMcpHttpPost(
    makeMcpRequest(
      JSON.stringify([
        { jsonrpc: '2.0', id: 1, method: 'ping' },
        { jsonrpc: '2.0', id: 2, method: 'ping' },
      ])
    ),
    { readers, rateLimiter: limiter, auditUrlRateLimiter: auditLimiter }
  );
  assert.equal(batchRes.status, 400);
  assert.equal(
    ((await batchRes.json()) as { error: { code: number } }).error.code,
    -32600
  );

  // Invalid JSON & invalid JSON-RPC envelopes
  const badJsonRes = await handleMcpHttpPost(makeMcpRequest('{broken'), {
    readers,
    rateLimiter: limiter,
    auditUrlRateLimiter: auditLimiter,
  });
  assert.equal(badJsonRes.status, 400);
  assert.equal(
    ((await badJsonRes.json()) as { error: { code: number } }).error.code,
    -32700
  );

  for (const invalidEnvelope of [
    '{"jsonrpc":"1.0","id":1,"method":"ping"}',
    '{"jsonrpc":"2.0","id":null,"method":"ping"}',
    '{"jsonrpc":"2.0","method":"tools/list"}',
    '{"jsonrpc":"2.0","id":{},"method":"ping"}',
  ]) {
    const res = await handleMcpHttpPost(makeMcpRequest(invalidEnvelope), {
      readers,
      rateLimiter: limiter,
      auditUrlRateLimiter: auditLimiter,
    });
    assert.equal(res.status, 400);
    assert.equal(
      ((await res.json()) as { error: { code: number } }).error.code,
      -32600
    );
  }

  // Prototype pollution keys rejected at root, params, and nested arguments
  for (const protoPayload of [
    '{"jsonrpc":"2.0","id":1,"method":"ping","__proto__":{"polluted":true}}',
    '{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"get_genuine_deals","arguments":{"constructor":{"prototype":{"polluted":true}}}}}',
    '{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"prototype":{}}}',
  ]) {
    const protoRes = await handleMcpHttpPost(makeMcpRequest(protoPayload), {
      readers,
      rateLimiter: limiter,
      auditUrlRateLimiter: auditLimiter,
    });
    assert.equal(protoRes.status, 400);
    assert.equal(
      ((await protoRes.json()) as { error: { code: number } }).error.code,
      -32600
    );
    assert.equal(
      ({} as Record<string, unknown>).polluted,
      undefined,
      'Object.prototype must never be polluted'
    );
  }

  // Lone UTF-16 surrogate sanitization via .toWellFormed()
  let capturedWellFormedSearch = '';
  const surrogateRes = await handleMcpHttpPost(
    makeMcpRequest(
      '{"jsonrpc":"2.0","id":"surr-1","method":"tools/call","params":{"name":"search_verified_catalog","arguments":{"query":"iPhone \\uD800 16"}}}'
    ),
    {
      readers: {
        ...readers,
        getCachedMasterProducts: async (p) => {
          capturedWellFormedSearch = p?.search ?? '';
          return [iphoneProduct];
        },
      },
      rateLimiter: limiter,
      auditUrlRateLimiter: auditLimiter,
    }
  );
  assert.equal(surrogateRes.status, 200);
  assert.equal(capturedWellFormedSearch, 'iPhone \uFFFD 16');

  // Strict Zod 4 rejection of limit > 10 and unknown extra arguments
  for (const invalidCallArgs of [
    { category: 'smartphones', limit: 11 },
    { category: 'smartphones', offset: 20 },
    { minPriceVnd: 30_000_000, maxPriceVnd: 10_000_000 },
  ]) {
    const badArgsRes = await handleMcpHttpPost(
      makeMcpRequest(
        JSON.stringify({
          jsonrpc: '2.0',
          id: 'bad-args',
          method: 'tools/call',
          params: {
            name: 'search_verified_catalog',
            arguments: invalidCallArgs,
          },
        })
      ),
      { readers, rateLimiter: limiter, auditUrlRateLimiter: auditLimiter }
    );
    assert.equal(badArgsRes.status, 200);
    assert.equal(
      ((await badArgsRes.json()) as { error: { code: number } }).error.code,
      -32602
    );
  }

  // Unknown method (-32601) and unknown tool (-32602)
  const unknownMethodRes = await handleMcpHttpPost(
    makeMcpRequest(
      '{"jsonrpc":"2.0","id":9,"method":"sampling/createMessage"}'
    ),
    { readers, rateLimiter: limiter, auditUrlRateLimiter: auditLimiter }
  );
  assert.equal(
    ((await unknownMethodRes.json()) as { error: { code: number } }).error.code,
    -32601
  );

  const unknownToolRes = await handleMcpHttpPost(
    makeMcpRequest(
      '{"jsonrpc":"2.0","id":10,"method":"tools/call","params":{"name":"drop_database","arguments":{}}}'
    ),
    { readers, rateLimiter: limiter, auditUrlRateLimiter: auditLimiter }
  );
  assert.equal(
    ((await unknownToolRes.json()) as { error: { code: number } }).error.code,
    -32602
  );

  // Internal DB error sanitization (never leak PGRST / table / schema names)
  const dbFailRes = await handleMcpHttpPost(
    makeMcpRequest(
      '{"jsonrpc":"2.0","id":"db-err","method":"tools/call","params":{"name":"get_genuine_deals","arguments":{}}}'
    ),
    {
      readers: {
        ...readers,
        getCrossPlatformDealRadar: async () => {
          throw new Error(
            'PGRST116: relation "rate.master_products" does not exist in schema "rate" on supabase'
          );
        },
      },
      rateLimiter: limiter,
      auditUrlRateLimiter: auditLimiter,
    }
  );
  assert.equal(dbFailRes.status, 200);
  const dbFailText = await dbFailRes.text();
  assert.doesNotMatch(
    dbFailText,
    /PGRST|master_products|schema|supabase/i,
    'must never leak internal database details'
  );
  const dbFailParsed = JSON.parse(dbFailText) as {
    result: { isError: boolean };
  };
  assert.equal(dbFailParsed.result.isError, true);

  // Rate limit 429 + Retry-After on both overall MCP limiter and audit_listing_url limiter
  const strictLimiter = new BoundedSlidingWindowRateLimiter({
    windowMs: 60_000,
    maxRequests: 2,
  });
  for (let i = 0; i < 2; i++) {
    const ok = await handleMcpHttpPost(
      makeMcpRequest('{"jsonrpc":"2.0","id":1,"method":"ping"}', {
        'x-forwarded-for': '198.51.100.77',
      }),
      { readers, rateLimiter: strictLimiter, auditUrlRateLimiter: auditLimiter }
    );
    assert.equal(ok.status, 200);
  }
  const rlRes = await handleMcpHttpPost(
    makeMcpRequest('{"jsonrpc":"2.0","id":3,"method":"ping"}', {
      'x-forwarded-for': '198.51.100.77',
    }),
    { readers, rateLimiter: strictLimiter, auditUrlRateLimiter: auditLimiter }
  );
  assert.equal(rlRes.status, 429);
  const rlReset = Number(rlRes.headers.get('ratelimit-reset'));
  assert.ok(Number.isInteger(rlReset) && rlReset >= 1 && rlReset <= 60);
  assert.equal(rlRes.headers.get('retry-after'), String(rlReset));
  assert.equal(rlRes.headers.get('ratelimit-limit'), '2');
  assert.equal(rlRes.headers.get('ratelimit-remaining'), '0');
  assert.equal(rlRes.headers.get('ratelimit-policy'), '2;w=60');
  const exposedHeaders =
    rlRes.headers.get('access-control-expose-headers') ?? '';
  for (const headerName of [
    'Retry-After',
    'MCP-Protocol-Version',
    'X-Rate-Data-Freshness',
    'RateLimit-Limit',
    'RateLimit-Remaining',
    'RateLimit-Reset',
    'RateLimit-Policy',
  ]) {
    assert.match(
      exposedHeaders,
      new RegExp(`(?:^|,\\s*)${headerName}(?:\\s*,|$)`)
    );
  }
  const rlJson = (await rlRes.json()) as {
    error: { code: number; data: { code: string } };
  };
  assert.equal(rlJson.error.code, -32029);
  assert.equal(rlJson.error.data.code, 'RATE_LIMIT_EXCEEDED');

  const strictAuditLimiter = new BoundedSlidingWindowRateLimiter({
    windowMs: 60_000,
    maxRequests: 1,
  });
  const auditOk = await handleMcpHttpPost(
    makeMcpRequest(
      JSON.stringify({
        jsonrpc: '2.0',
        id: 'a1',
        method: 'tools/call',
        params: {
          name: 'audit_listing_url',
          arguments: {
            url: 'https://cellphones.com.vn/iphone-16-pro-max.html',
          },
        },
      }),
      { 'x-forwarded-for': '198.51.100.88' }
    ),
    { readers, rateLimiter: limiter, auditUrlRateLimiter: strictAuditLimiter }
  );
  assert.equal(auditOk.status, 200);
  const auditRl = await handleMcpHttpPost(
    makeMcpRequest(
      JSON.stringify({
        jsonrpc: '2.0',
        id: 'a2',
        method: 'tools/call',
        params: {
          name: 'audit_listing_url',
          arguments: {
            url: 'https://cellphones.com.vn/iphone-16-pro-max.html',
          },
        },
      }),
      { 'x-forwarded-for': '198.51.100.88' }
    ),
    { readers, rateLimiter: limiter, auditUrlRateLimiter: strictAuditLimiter }
  );
  assert.equal(auditRl.status, 429);
  const auditReset = Number(auditRl.headers.get('ratelimit-reset'));
  assert.ok(
    Number.isInteger(auditReset) && auditReset >= 1 && auditReset <= 60
  );
  assert.equal(auditRl.headers.get('retry-after'), String(auditReset));
  assert.equal(auditRl.headers.get('ratelimit-limit'), '1');
  assert.equal(auditRl.headers.get('ratelimit-remaining'), '0');
  assert.equal(auditRl.headers.get('ratelimit-policy'), '1;w=60');
  assert.match(
    auditRl.headers.get('access-control-expose-headers') ?? '',
    /(?:^|,\s*)RateLimit-Policy(?:\s*,|$)/
  );

  // 11. /llms.txt and /.well-known/mcp.json route handlers
  const llmsRes = await getLlmsTxtRoute();
  assert.equal(llmsRes.status, 200);
  assert.equal(
    llmsRes.headers.get('content-type'),
    'text/plain; charset=utf-8'
  );
  assert.equal(
    llmsRes.headers.get('cache-control'),
    'public, s-maxage=3600, stale-while-revalidate=86400'
  );
  const llmsAllowHeaders =
    llmsRes.headers.get('access-control-allow-headers') ?? '';
  assert.match(llmsAllowHeaders, /MCP-Protocol-Version/);
  assert.match(llmsAllowHeaders, /Accept/);
  const llmsBody = await llmsRes.text();
  for (const expectedFragment of [
    'Server Version: `1.1.1`',
    'https://rate.vn/api/mcp',
    'https://rate.vn/.well-known/mcp.json',
    'https://rate.vn/api/v1/rate/openapi.json',
    'https://api.rate.vn/v1/combo-cart',
    'https://api.rate.vn/v1/og',
    'search_verified_catalog',
    'get_22_store_offers_and_price_truth',
    'compare_devices_by_use_case',
    'audit_listing_url',
    'get_genuine_deals',
    'optimize_combo_cart',
    'calculate_effective_price',
    'get_chain_branches',
    'get_place_location_facets',
    'get_item_relations',
    'get_bank_type_facets',
    'search_verified_businesses',
    'get_business_profile',
    'get_merchant_trust_profile',
    'get_category_leaderboard',
    'get_reviewer_profile',
    'get_price_history_summary',
    'get_item_review_highlights',
    'verify_product_origin',
    'https://mcp.rate.vn',
    'https://api.rate.vn/v1/openapi.json',
    'https://rate.vn/mcp',
    'https://rate.vn/.well-known/mcp/server-card.json',
    'rate://product/{category}/{slug}',
    'rate://merchant/{id}',
    'rate://business/{slug}',
    'rate://versus/{slugA}-vs-{slugB}',
    'rate://reviewers/{slug}',
    '38 Canonical Categories',
    'Wave E6',
    'https://api.rate.vn/v1/chains/highlands-coffee/branches',
    'https://api.rate.vn/v1/chains/{slug}/branches',
    '6-axis Review Trust Model v2',
    'anphatpc',
    'availability',
    'design',
    'display',
    'hardware',
    'battery',
    'camera',
    'connectivity',
    'cellular',
    'multimedia',
    'regulatory',
    '16 localized tools',
    '/requests',
    '/reviewers/{slug}',
    'display_name',
    '`locale` (`vi`, `en`; defaults to `vi`)',
    'while keeping raw `name` unchanged',
    '?locale=vi|en',
    'type=combo',
    'Combo Cart Optimizer',
    '/item-size/{slug}',
    '/merchants/{id}',
    '/watchlist',
    '/extension/lookup',
    'product_display_name',
    'recentReviewsSample',
    'recent_reviews',
    '`chain` and `data.branches[]`',
    'https://rate.vn/llms-full.txt',
    'https://rate.vn/.well-known/api-catalog',
    'https://rate.vn/sitemap.xml',
    'Accept: text/markdown',
    '/api/v1/rate/markdown',
    '/compare',
    '/inspect',
    '/privacy-policy',
    '/contact-us',
  ]) {
    assert.ok(
      llmsBody.includes(expectedFragment),
      `/llms.txt must mention ${expectedFragment}`
    );
  }
  const llmsLines = llmsBody.split('\n');
  const localizedDisplayNamesLine = llmsLines.find((line) =>
    line.startsWith('- Localized Display Names (`?locale=vi|en`):')
  );
  assert.ok(
    localizedDisplayNamesLine,
    '/llms.txt must include Localized Display Names line'
  );
  assert.match(localizedDisplayNamesLine, /display_name/);
  assert.match(localizedDisplayNamesLine, /product_display_name/);
  assert.match(localizedDisplayNamesLine, /\/stats.*recentReviewsSample/);
  assert.match(
    localizedDisplayNamesLine,
    /\/merchants\/\{id\}.*recent_reviews/
  );
  assert.doesNotMatch(localizedDisplayNamesLine, /[\u2013\u2014]/);

  const openApiLine = llmsLines.find((line) =>
    line.startsWith('- [OpenAPI 3.1.0 Specification]')
  );
  assert.ok(openApiLine, '/llms.txt must include OpenAPI 3.1.0 line');
  assert.match(openApiLine, /display_name/);
  assert.match(openApiLine, /product_display_name/);
  assert.match(openApiLine, /\/stats.*recentReviewsSample/);
  assert.match(openApiLine, /\/merchants\/\{id\}.*recent_reviews/);
  assert.doesNotMatch(openApiLine, /[\u2013\u2014]/);

  const chainBranchesLine = llmsLines.find((line) =>
    line.startsWith('- [Chain Branches API]')
  );
  assert.ok(
    chainBranchesLine,
    '/llms.txt must include Chain Branches API line'
  );
  assert.match(
    chainBranchesLine,
    /\(https:\/\/api\.rate\.vn\/v1\/chains\/highlands-coffee\/branches\)/
  );
  assert.match(chainBranchesLine, /\?locale=vi\|en/);
  assert.match(chainBranchesLine, /display_name/);
  assert.match(chainBranchesLine, /`chain` and `data\.branches\[\]`/);
  assert.doesNotMatch(chainBranchesLine, /[\u2013\u2014]/);
  assert.equal(
    llmsBody.includes('/api/v1/rate/chains/'),
    false,
    '/llms.txt must not advertise legacy /api/v1/rate/chains/ links or prose paths'
  );
  const llmsTxtDirect = buildRateLlmsTxt();
  assert.equal(llmsTxtDirect, llmsBody);
  assert.equal(
    /[\u2013\u2014]/.test(llmsTxtDirect),
    false,
    'buildRateLlmsTxt() must contain zero em-dashes or en-dashes'
  );

  // 11a. /llms-full.txt & /.well-known/api-catalog route handlers (#2688)
  const llmsFullRes = await getLlmsFullTxtRoute();
  assert.equal(llmsFullRes.status, 200);
  assert.equal(
    llmsFullRes.headers.get('content-type'),
    'text/plain; charset=utf-8'
  );
  assert.equal(
    llmsFullRes.headers.get('cache-control'),
    'public, s-maxage=3600, stale-while-revalidate=86400'
  );
  assert.equal(llmsFullRes.headers.get('access-control-allow-origin'), '*');
  const llmsFullBody = await llmsFullRes.text();
  assert.equal(llmsFullBody, buildRateLlmsFullTxt());
  assert.ok(
    Buffer.byteLength(llmsFullBody, 'utf8') <= 30 * 1024,
    '/llms-full.txt must be <= 30 KB'
  );
  assert.equal(
    /[\u2013\u2014]/.test(llmsFullBody),
    false,
    '/llms-full.txt must contain zero em-dashes or en-dashes'
  );
  assert.doesNotMatch(
    llmsFullBody,
    /(?:\d+\s*\/\s*10\b|\bout of 10\b|\bthang (?:điểm )?10\b)/i,
    '/llms-full.txt must follow strict 5-star scale policy'
  );
  for (const tool of MCP_TOOL_DEFINITIONS) {
    assert.ok(
      llmsFullBody.includes(tool.name),
      `/llms-full.txt must document MCP tool ${tool.name}`
    );
  }
  for (const catSlug of ALL_CANONICAL_CATEGORY_SLUGS) {
    assert.ok(
      llmsFullBody.includes(`https://rate.vn/${catSlug}`),
      `/llms-full.txt must link category ${catSlug}`
    );
  }
  for (const expectedFullFragment of [
    '6-Axis Review Trust Model v2',
    'Price Truth',
    'Accept: text/markdown',
    '/api/v1/rate/markdown',
    '/compare',
    '/inspect',
    '/privacy-policy',
    '/contact-us',
    'https://rate.vn/sitemap.xml',
    'https://rate.vn/.well-known/api-catalog',
    'canonical_citation_url',
    'observed_at',
    '★ X.X/5',
    'https://api.rate.vn/v1/chains/{slug}/branches',
    'https://api.rate.vn/v1/combo-cart',
    'https://api.rate.vn/v1/og',
  ]) {
    assert.ok(
      llmsFullBody.includes(expectedFullFragment),
      `/llms-full.txt must mention ${expectedFullFragment}`
    );
  }
  assert.equal(
    llmsFullBody.includes('/api/v1/rate/chains/'),
    false,
    '/llms-full.txt must not advertise legacy /api/v1/rate/chains/ links or prose paths'
  );

  const apiCatalogRes = await getApiCatalogRoute();
  assert.equal(apiCatalogRes.status, 200);
  assert.equal(
    apiCatalogRes.headers.get('content-type'),
    'application/linkset+json; charset=utf-8'
  );
  assert.equal(
    apiCatalogRes.headers.get('cache-control'),
    'public, s-maxage=3600, stale-while-revalidate=86400'
  );
  assert.equal(apiCatalogRes.headers.get('access-control-allow-origin'), '*');
  const apiCatalogJson = (await apiCatalogRes.json()) as {
    linkset: Array<Record<string, unknown>>;
  };
  assert.deepEqual(apiCatalogJson, buildRateApiCatalogLinkset());
  assert.equal(apiCatalogJson.linkset.length, 3);
  assert.deepEqual(apiCatalogJson.linkset[0], {
    anchor: 'https://api.rate.vn/v1',
    'service-desc': [
      {
        href: 'https://api.rate.vn/v1/openapi.json',
        type: 'application/openapi+json',
      },
    ],
    'service-doc': [
      {
        href: 'https://rate.vn/developers',
        type: 'text/html',
      },
    ],
    status: [
      {
        href: 'https://rate.vn/api/health',
        type: 'application/json',
      },
    ],
    describedby: [
      {
        href: 'https://rate.vn/llms.txt',
        type: 'text/plain',
      },
      {
        href: 'https://rate.vn/llms-full.txt',
        type: 'text/plain',
      },
    ],
  });
  assert.deepEqual(apiCatalogJson.linkset[1], {
    anchor: 'https://mcp.rate.vn',
    'service-desc': [
      {
        href: 'https://rate.vn/.well-known/mcp/server-card.json',
        type: 'application/json',
      },
      {
        href: 'https://rate.vn/.well-known/mcp.json',
        type: 'application/json',
      },
    ],
    'service-doc': [
      {
        href: 'https://rate.vn/mcp',
        type: 'text/html',
      },
      {
        href: 'https://rate.vn/llms.txt',
        type: 'text/plain',
      },
    ],
    status: [
      {
        href: 'https://rate.vn/api/health',
        type: 'application/json',
      },
    ],
  });
  assert.deepEqual(apiCatalogJson.linkset[2], {
    anchor: 'https://rate.vn/api/mcp',
    'service-desc': [
      {
        href: 'https://rate.vn/.well-known/mcp/server-card.json',
        type: 'application/json',
      },
      {
        href: 'https://rate.vn/.well-known/mcp.json',
        type: 'application/json',
      },
    ],
    'service-doc': [
      {
        href: 'https://rate.vn/mcp',
        type: 'text/html',
      },
      {
        href: 'https://rate.vn/llms.txt',
        type: 'text/plain',
      },
    ],
  });

  // 11b. 33-category coverage in server instructions, tool text and /llms.txt (#1927, #1937, #1968, #1976, #2082, #2104, #2157)
  const expectedCategoryGroups: ReadonlyArray<
    readonly [string, readonly string[]]
  > = [
    ['tech', ['smartphones', 'tablets', 'laptops', 'smartwatches', 'earbuds']],
    [
      'Wave E1 appliances',
      [
        'tvs',
        'air-conditioners',
        'refrigerators',
        'washing-machines',
        'air-purifiers',
      ],
    ],
    ['Wave E2 services', ['bank-savings', 'internet-telecom']],
    ['Wave E3 retail', ['supplements', 'cosmetics', 'mother-baby']],
    ['Wave E4 places', ['restaurants', 'cafes', 'hotels', 'homestays']],
    [
      'Wave E5 places',
      ['dental-clinics', 'gyms-fitness', 'spas-aesthetics', 'english-centers'],
    ],
    ['Wave E5 services', ['credit-cards']],
    ['Wave E6 hardware', ['monitors', 'cameras']],
    ['Wave E6 services', ['vps-hosting']],
    ['Real Estate places', ['real-estate-projects']],
    [
      'Real Estate organizations',
      [
        'real-estate-developers',
        'real-estate-contractors',
        'property-management',
      ],
    ],
    ['Chain organizations', ['chains']],
    ['Bank organizations', ['banks']],
    ['Bank branch places', ['bank-branches']],
    [
      'Service provider organizations',
      ['hosting-providers', 'telecom-providers'],
    ],
    ['Healthcare and education places', ['hospitals-clinics', 'schools']],
  ];
  assert.deepEqual(
    MCP_SUPPORTED_CATEGORY_GROUPS.map((g) => [g.label, [...g.slugs]]),
    expectedCategoryGroups.map(([label, slugs]) => [label, [...slugs]])
  );
  const enumCategories = SUPPORTED_CATEGORY_ENUM.options.filter(
    (c) => c !== 'all'
  );
  assert.equal(enumCategories.length, 38);
  assert.equal(SUPPORTED_CATEGORY_ENUM.options.length, 39);
  assert.equal(MCP_SUPPORTED_CATEGORY_COUNT, 38);
  assert.deepEqual(
    MCP_SUPPORTED_CATEGORY_GROUPS.flatMap((g) => [...g.slugs]),
    enumCategories,
    'advertised category groups must match SUPPORTED_CATEGORY_ENUM exactly'
  );
  assert.deepEqual(
    enumCategories,
    [...ALL_CANONICAL_CATEGORY_SLUGS],
    'SUPPORTED_CATEGORY_ENUM must stay aligned with ALL_CANONICAL_CATEGORY_SLUGS'
  );

  const searchTool = MCP_TOOL_DEFINITIONS.find(
    (t) => t.name === 'search_verified_catalog'
  )!;
  const dealsTool = MCP_TOOL_DEFINITIONS.find(
    (t) => t.name === 'get_genuine_deals'
  )!;
  for (const [label, text] of [
    ['MCP_SERVER_INSTRUCTIONS', MCP_SERVER_INSTRUCTIONS],
    ['search_verified_catalog description', searchTool.description],
  ] as const) {
    assert.match(text, /38 categories/, `${label} must say 38 categories`);
    assert.doesNotMatch(
      text,
      /\b5 (device |hardware |tech )?categories\b/,
      `${label} must not claim only 5 categories`
    );
    assert.match(
      text,
      /no published items yet returns empty results/,
      `${label} must explain empty categories`
    );
    assert.doesNotMatch(
      text,
      /from every tool|every tool returns/i,
      `${label} must not claim every tool returns empty results`
    );
  }
  for (const [groupLabel, slugs] of expectedCategoryGroups) {
    assert.ok(
      MCP_SERVER_INSTRUCTIONS.includes(
        `${groupLabel} (${slugs.length}: ${slugs.join(', ')})`
      ),
      `MCP_SERVER_INSTRUCTIONS must list the ${groupLabel} group`
    );
  }
  assert.match(MCP_SERVER_INSTRUCTIONS, /category-filtered tools/);
  assert.match(MCP_SERVER_INSTRUCTIONS, /compare_devices_by_use_case/);
  assert.match(MCP_SERVER_INSTRUCTIONS, /ok: false, isError: true/);
  assert.match(MCP_SERVER_INSTRUCTIONS, /fewer than two requested slugs/);
  assert.match(
    dealsTool.description,
    /38 accepted category filters|38 categories/
  );
  assert.match(
    dealsTool.description,
    /19 non-place, non-organization categories/
  );
  assert.match(dealsTool.description, /Wave E4, Wave E5, and Real Estate/);
  assert.match(dealsTool.description, /returns no deals/);
  assert.match(dealsTool.description, /empty results/);
  const compareTool = MCP_TOOL_DEFINITIONS.find(
    (t) => t.name === 'compare_devices_by_use_case'
  )!;
  assert.match(compareTool.description, /category-scoped specs/);
  assert.match(compareTool.description, /ok: false, isError: true/);
  assert.match(compareTool.description, /fewer than two requested slugs/);
  assert.doesNotMatch(compareTool.description, /\b5 categories\b/);
  assert.doesNotMatch(compareTool.description, /standardized 10-group specs/);

  const initInstructionsRes = await handleMcpHttpPost(
    makeMcpRequest(
      JSON.stringify({
        jsonrpc: '2.0',
        id: 'init-instructions',
        method: 'initialize',
        params: { protocolVersion: '2025-06-18' },
      })
    ),
    { readers, rateLimiter: limiter, auditUrlRateLimiter: auditLimiter }
  );
  const initInstructionsJson = (await initInstructionsRes.json()) as {
    result: { instructions: string };
  };
  assert.equal(
    initInstructionsJson.result.instructions,
    MCP_SERVER_INSTRUCTIONS
  );

  const searchSchemaFor19 = searchTool.inputSchema as {
    properties: Record<string, { enum?: string[]; description?: string }>;
  };
  assert.deepEqual(searchSchemaFor19.properties.category?.enum, [
    ...SUPPORTED_CATEGORY_ENUM.options,
  ]);
  assert.match(
    searchSchemaFor19.properties.category?.description ?? '',
    /38 supported categories/
  );
  const dealsSchemaFor19 = dealsTool.inputSchema as {
    properties: Record<string, { enum?: string[]; description?: string }>;
  };
  assert.deepEqual(dealsSchemaFor19.properties.category?.enum, [
    ...SUPPORTED_CATEGORY_ENUM.options,
  ]);
  assert.match(
    dealsSchemaFor19.properties.category?.description ?? '',
    /19 non-place, non-organization categories/
  );
  assert.match(
    dealsSchemaFor19.properties.category?.description ?? '',
    /Wave E4, Wave E5, and Real Estate/
  );
  const compareSchemaFor19 = compareTool.inputSchema as {
    properties: Record<string, { description?: string }>;
  };
  assert.match(
    compareSchemaFor19.properties.persona?.description ?? '',
    /4 without screen on earbuds/
  );
  assert.match(
    compareSchemaFor19.properties.persona?.description ?? '',
    /screen \+ value on tvs/
  );
  assert.match(
    compareSchemaFor19.properties.persona?.description ?? '',
    /value only on other Wave E1-E5/
  );
  assert.match(
    compareSchemaFor19.properties.persona?.description ?? '',
    /maps to price on bank-savings, internet-telecom, restaurants, cafes, dental-clinics, spas-aesthetics, credit-cards, and vps-hosting/
  );

  assert.match(llmsBody, /across 38 categories/);
  assert.match(
    llmsBody,
    /`value` slot maps to `price` on `bank-savings`, `internet-telecom`, `restaurants`, `cafes`, `dental-clinics`, `spas-aesthetics`, `credit-cards`, and `vps-hosting`/
  );
  assert.match(llmsBody, /\*\*38 Canonical Categories\*\*/);
  assert.match(llmsBody, /no published items yet returns empty results/);
  assert.match(llmsBody, /for category-filtered tools/);
  assert.match(llmsBody, /`ok: false`.*`isError: true`/);
  assert.match(llmsBody, /fewer than two requested slugs/);
  assert.match(llmsBody, /19 non-place, non-organization categories/);
  assert.match(llmsBody, /category-scoped specification templates/);
  assert.match(llmsBody, /`earbuds` omitting `screen`/);
  assert.doesNotMatch(llmsBody, /from every tool|every tool returns/i);
  assert.doesNotMatch(llmsBody, /\b5 (hardware |tech )?categories\b/);
  assert.doesNotMatch(llmsBody, /5 Canonical Categories/);
  assert.doesNotMatch(llmsBody, /32 category slugs|32 Canonical Categories/);
  assert.doesNotMatch(llmsBody, /across 10-group (hardware )?specs/);
  assert.ok(
    llmsBody.includes(
      '`chains`, `banks`, `bank-branches`, `hosting-providers`, and `telecom-providers`'
    )
  );
  for (const [groupLabel, slugs] of expectedCategoryGroups) {
    assert.ok(
      llmsBody.includes(`  - ${groupLabel} (${slugs.length}): `),
      `/llms.txt must list the ${groupLabel} group`
    );
    for (const slug of slugs) {
      assert.ok(
        llmsBody.includes(`[\`${slug}\`](https://rate.vn/${slug})`),
        `/llms.txt must link the ${slug} category`
      );
    }
  }

  const wkRes = await getWellKnownMcpRoute();
  assert.equal(wkRes.status, 200);
  assert.match(wkRes.headers.get('content-type') ?? '', /application\/json/);
  assert.match(
    wkRes.headers.get('access-control-allow-headers') ?? '',
    /MCP-Protocol-Version/
  );
  assert.equal(
    wkRes.headers.get('cache-control'),
    'public, s-maxage=3600, stale-while-revalidate=86400'
  );
  const wkJson = (await wkRes.json()) as {
    mcpVersion: string;
    description: string;
    serverInfo: { name: string; version: string };
    transport: string;
    url: string;
    endpoints: { mcp: string; aliases?: string[]; transport: string };
    tools: Array<{ name: string; description: string }>;
  };
  assert.match(wkJson.description, /38 categories/);
  assert.match(wkJson.description, /category-scoped specs/);
  assert.match(wkJson.description, /category-filtered tools/);
  assert.match(wkJson.description, /compare_devices_by_use_case/);
  assert.match(wkJson.description, /ok: false, isError: true/);
  assert.doesNotMatch(
    wkJson.description,
    /from every tool|every tool returns/i
  );
  assert.doesNotMatch(wkJson.description, /10-group standardized specs/);
  assert.doesNotMatch(
    wkJson.description,
    /\b5 (device |hardware |tech )?categories\b/
  );
  assert.match(wkJson.description, /empty results/);
  assert.equal(wkJson.mcpVersion, '2025-06-18');
  assert.equal(wkJson.serverInfo.version, '1.1.1');
  assert.equal(wkJson.transport, 'streamable-http');
  assert.equal(wkJson.url, 'https://mcp.rate.vn');
  assert.equal(wkJson.endpoints.mcp, 'https://mcp.rate.vn');
  assert.deepEqual(wkJson.endpoints.aliases, [
    'https://rate.vn/mcp',
    'https://rate.vn/api/mcp',
  ]);
  assert.equal(wkJson.endpoints.transport, 'streamable-http');
  assert.equal(wkJson.tools.length, 21);
  assert.deepEqual(
    wkJson.tools.map((t) => t.name),
    [
      'search_verified_catalog',
      'get_22_store_offers_and_price_truth',
      'compare_devices_by_use_case',
      'audit_listing_url',
      'get_genuine_deals',
      'optimize_combo_cart',
      'calculate_effective_price',
      'get_chain_branches',
      'get_place_location_facets',
      'get_item_relations',
      'get_bank_type_facets',
      'search_verified_businesses',
      'get_business_profile',
      'get_merchant_trust_profile',
      'get_category_leaderboard',
      'get_reviewer_profile',
      'get_price_history_summary',
      'get_item_review_highlights',
      'verify_product_origin',
      'match_shopping_intent',
      'advise_buy_or_wait',
    ]
  );

  // 12. Round-1 review regressions (protocol headers, stream errors, IDs, price filters, synthetic points, DOSafe masking, compare deduplication)
  // 12a. audit_listing_url canonicalizes tracking params BEFORE getCachedInspectProductOrShopUrl and handles rate.vn dotted paths safely
  let capturedInspectQuery = '';
  const canonicalAuditRes = await handleMcpHttpPost(
    makeMcpRequest(
      JSON.stringify({
        jsonrpc: '2.0',
        id: 'audit-canon',
        method: 'tools/call',
        params: {
          name: 'audit_listing_url',
          arguments: {
            url: 'https://shopee.vn/Apple-iPhone-16-Pro-Max-i.88201679.27110898667?utm_source=zalo&sp_atk=abc123&fbclid=xyz',
          },
        },
      })
    ),
    {
      readers: {
        ...readers,
        getCachedInspectProductOrShopUrl: async (rawQuery) => {
          capturedInspectQuery = rawQuery;
          return readers.getCachedInspectProductOrShopUrl(rawQuery);
        },
      },
      rateLimiter: limiter,
      auditUrlRateLimiter: auditLimiter,
    }
  );
  assert.equal(canonicalAuditRes.status, 200);
  assert.ok(
    !capturedInspectQuery.includes('utm_source') &&
      !capturedInspectQuery.includes('sp_atk') &&
      !capturedInspectQuery.includes('fbclid'),
    `expected canonicalized URL before cache reader, got: ${capturedInspectQuery}`
  );

  for (const allowedRateUrl of [
    'https://rate.vn/smartphones/nokia-8.1',
    'https://rate.vn/merchants/anker.vn',
  ]) {
    const okRateUrlRes = await handleMcpHttpPost(
      makeMcpRequest(
        JSON.stringify({
          jsonrpc: '2.0',
          id: 'ok-rate-url',
          method: 'tools/call',
          params: {
            name: 'audit_listing_url',
            arguments: { url: allowedRateUrl },
          },
        })
      ),
      { readers, rateLimiter: limiter, auditUrlRateLimiter: auditLimiter }
    );
    const okRateUrlJson = (await okRateUrlRes.json()) as {
      result?: { structuredContent: { ok: boolean } };
      error?: unknown;
    };
    assert.equal(
      okRateUrlJson.error,
      undefined,
      `must allow ${allowedRateUrl}`
    );
    assert.equal(okRateUrlJson.result?.structuredContent.ok, true);
  }

  for (const rejectedRateUrl of [
    'https://rate.vn/merchants/..',
    'https://rate.vn/api/mcp',
  ]) {
    const rejRes = await handleMcpHttpPost(
      makeMcpRequest(
        JSON.stringify({
          jsonrpc: '2.0',
          id: 'rej-rate-url',
          method: 'tools/call',
          params: {
            name: 'audit_listing_url',
            arguments: { url: rejectedRateUrl },
          },
        })
      ),
      { readers, rateLimiter: limiter, auditUrlRateLimiter: auditLimiter }
    );
    assert.equal(
      ((await rejRes.json()) as { error: { code: number } }).error.code,
      -32602,
      `must reject ${rejectedRateUrl}`
    );
  }

  // 12b. Aborted/errored ReadableStream returns 400 JSON-RPC -32700 (never unhandled 500)
  const abortedStream = new ReadableStream<Uint8Array>({
    pull(controller) {
      controller.error(new Error('client socket reset mid-stream'));
    },
  });
  const abortedRes = await handleMcpHttpPost(makeMcpRequest(abortedStream), {
    readers,
    rateLimiter: limiter,
    auditUrlRateLimiter: auditLimiter,
  });
  assert.equal(abortedRes.status, 400);
  assert.equal(
    ((await abortedRes.json()) as { error: { code: number } }).error.code,
    -32700
  );

  // 12c. MCP-Protocol-Version header negotiation on initialize vs strict check on ping
  const initFutureHeaderRes = await handleMcpHttpPost(
    makeMcpRequest(
      JSON.stringify({
        jsonrpc: '2.0',
        id: 'init-hdr',
        method: 'initialize',
        params: { protocolVersion: '2099-01-01' },
      }),
      { 'mcp-protocol-version': '2099-01-01' }
    ),
    { readers, rateLimiter: limiter, auditUrlRateLimiter: auditLimiter }
  );
  assert.equal(initFutureHeaderRes.status, 200);
  assert.equal(
    initFutureHeaderRes.headers.get('mcp-protocol-version'),
    '2025-06-18'
  );

  const ping202503Res = await handleMcpHttpPost(
    makeMcpRequest('{"jsonrpc":"2.0","id":1,"method":"ping"}', {
      'mcp-protocol-version': '2025-03-26',
    }),
    { readers, rateLimiter: limiter, auditUrlRateLimiter: auditLimiter }
  );
  assert.equal(ping202503Res.status, 200);
  assert.equal(ping202503Res.headers.get('mcp-protocol-version'), '2025-03-26');

  const pingUnsupportedVerRes = await handleMcpHttpPost(
    makeMcpRequest('{"jsonrpc":"2.0","id":1,"method":"ping"}', {
      'mcp-protocol-version': '2099-01-01',
    }),
    { readers, rateLimiter: limiter, auditUrlRateLimiter: auditLimiter }
  );
  assert.equal(pingUnsupportedVerRes.status, 400);
  assert.equal(
    ((await pingUnsupportedVerRes.json()) as { error: { code: number } }).error
      .code,
    -32600
  );

  // 12d. search_verified_catalog enforces minPriceVnd/maxPriceVnd & price_asc on verified_min_price_vnd (never bait stored min_price)
  const baitStoredFloorProduct = makeProduct({
    id: '11111111-1111-4111-8111-000000000099',
    slug: 'bait-stored-floor-phone',
    name: 'Bait Stored Floor Phone',
    // Stored min_price polluted by 89k case, while real offer is 28.99M
    min_price: 89_000,
    max_price: 30_990_000,
  });
  const searchPriceFilterRes = await handleMcpHttpPost(
    makeMcpRequest(
      JSON.stringify({
        jsonrpc: '2.0',
        id: 'search-price-truth',
        method: 'tools/call',
        params: {
          name: 'search_verified_catalog',
          arguments: {
            category: 'smartphones',
            maxPriceVnd: 27_000_000,
            sort: 'price_asc',
            limit: 10,
          },
        },
      })
    ),
    {
      readers: {
        ...readers,
        getCachedMasterProducts: async () => [
          baitStoredFloorProduct,
          galaxyProduct,
        ],
        getCachedMasterProductOffers: async (id) =>
          id === baitStoredFloorProduct.id
            ? sampleOffersForIphone
            : sampleOffersForGalaxy,
      },
      rateLimiter: limiter,
      auditUrlRateLimiter: auditLimiter,
    }
  );
  const searchPriceFilterJson = (await searchPriceFilterRes.json()) as {
    result: {
      structuredContent: {
        items: Array<{ slug: string; verified_min_price_vnd: number }>;
      };
    };
  };
  assert.deepEqual(
    searchPriceFilterJson.result.structuredContent.items.map((i) => i.slug),
    ['samsung-galaxy-s25-ultra-256gb']
  );

  // 12e. get_22_store_offers_and_price_truth ignores synthetic live_listing / id < 0 points and sold-out offer timestamps, and masks dosafe_risk_known: false -> null (#1465)
  const syntheticHistRes = await handleMcpHttpPost(
    makeMcpRequest(
      JSON.stringify({
        jsonrpc: '2.0',
        id: 'offers-synth',
        method: 'tools/call',
        params: {
          name: 'get_22_store_offers_and_price_truth',
          arguments: { slug: 'apple-iphone-16-pro-max-256gb' },
        },
      })
    ),
    {
      readers: {
        ...readers,
        getCachedMasterProductPriceHistory: async () => ({
          points: [
            {
              id: -1,
              product_id: 'offer-cps-official',
              merchant_name: 'CELLPHONES Official',
              platform: 'cellphones',
              is_official: true,
              price: 28_990_000,
              price_original: 34_990_000,
              recorded_at: '2099-01-01T00:00:00.000Z',
              source: 'live_listing',
            },
            {
              id: 2,
              product_id: 'offer-sold-out',
              merchant_name: 'TIKI Sold Out',
              platform: 'tiki',
              is_official: true,
              price: 25_990_000,
              price_original: 34_990_000,
              recorded_at: '2098-01-01T00:00:00.000Z',
              source: 'crawler',
            },
            {
              id: 3,
              product_id: 'offer-cps-official',
              merchant_name: 'CELLPHONES Official',
              platform: 'cellphones',
              is_official: true,
              price: 28_990_000,
              price_original: 34_990_000,
              recorded_at: '2026-11-22T11:15:00.000Z',
              source: 'crawler',
            },
          ],
          byOffer: {},
          lowestEverPrice: 28_790_000,
          lowestEverDate: '2026-11-11T00:00:00.000Z',
          lowestEverMerchant: 'CELLPHONES Official',
          highestEverPrice: 33_990_000,
          currentMinPrice: 28_990_000,
          fakeDiscountCount: 0,
          genuineDealCount: 1,
        }),
      },
      rateLimiter: limiter,
      auditUrlRateLimiter: auditLimiter,
    }
  );
  const syntheticHistJson = (await syntheticHistRes.json()) as {
    result: {
      structuredContent: {
        price_observed_at: string;
        offers: Array<{
          id: string;
          merchant: {
            dosafe_risk_score: number | null;
            review_risk_score: number | null;
          };
        }>;
      };
    };
  };
  assert.equal(
    syntheticHistJson.result.structuredContent.price_observed_at,
    '2026-11-22T11:15:00.000Z'
  );
  const shopeeMasked = syntheticHistJson.result.structuredContent.offers.find(
    (o) => o.id === 'offer-shopee-mall'
  )!;
  assert.equal(shopeeMasked.merchant.dosafe_risk_score, null);
  assert.equal(shopeeMasked.merchant.review_risk_score, null);

  // 12f. JSON-RPC numeric IDs (0 and -5 allowed, fractional 1.5 & >53-bit integer rejected), Accept q=0 -> 406, enum message, and compare deduplication/not_found/unrated
  for (const validNumericId of [0, -5]) {
    const idOkRes = await handleMcpHttpPost(
      makeMcpRequest(
        JSON.stringify({ jsonrpc: '2.0', id: validNumericId, method: 'ping' })
      ),
      { readers, rateLimiter: limiter, auditUrlRateLimiter: auditLimiter }
    );
    assert.equal(idOkRes.status, 200);
    assert.equal(((await idOkRes.json()) as { id: number }).id, validNumericId);
  }

  for (const unsafeIdBody of [
    '{"jsonrpc":"2.0","id":1.5,"method":"ping"}',
    '{"jsonrpc":"2.0","id":9007199254740993,"method":"ping"}',
  ]) {
    const badIdRes = await handleMcpHttpPost(makeMcpRequest(unsafeIdBody), {
      readers,
      rateLimiter: limiter,
      auditUrlRateLimiter: auditLimiter,
    });
    assert.equal(badIdRes.status, 400);
    assert.equal(
      ((await badIdRes.json()) as { error: { code: number } }).error.code,
      -32600
    );
  }

  const qZeroAcceptRes = await handleMcpHttpPost(
    makeMcpRequest('{"jsonrpc":"2.0","id":1,"method":"ping"}', {
      accept: 'application/json;q=0, text/event-stream;q=1',
    }),
    { readers, rateLimiter: limiter, auditUrlRateLimiter: auditLimiter }
  );
  assert.equal(qZeroAcceptRes.status, 406);

  const invalidPlatformRes = await handleMcpHttpPost(
    makeMcpRequest(
      JSON.stringify({
        jsonrpc: '2.0',
        id: 'bad-plat',
        method: 'tools/call',
        params: {
          name: 'get_genuine_deals',
          arguments: { platform: 'amazon' },
        },
      })
    ),
    { readers, rateLimiter: limiter, auditUrlRateLimiter: auditLimiter }
  );
  const invalidPlatformJson = (await invalidPlatformRes.json()) as {
    error: { code: number; message: string };
  };
  assert.equal(invalidPlatformJson.error.code, -32602);
  assert.match(invalidPlatformJson.error.message, /platform/i);

  const compareDedupRes = await handleMcpHttpPost(
    makeMcpRequest(
      JSON.stringify({
        jsonrpc: '2.0',
        id: 'cmp-dedup',
        method: 'tools/call',
        params: {
          name: 'compare_devices_by_use_case',
          arguments: {
            slugs: [
              'iphone-16-pro-max',
              'apple-iphone-16-pro-max-256gb',
              'iphone-16-pro-max@999tb',
              'samsung-galaxy-s25-ultra-256gb',
            ],
          },
        },
      })
    ),
    { readers, rateLimiter: limiter, auditUrlRateLimiter: auditLimiter }
  );
  const compareDedupJson = (await compareDedupRes.json()) as {
    result: {
      structuredContent: {
        ok: boolean;
        deduplicated_slugs: string[];
        not_found_slugs: string[];
      };
    };
  };
  assert.equal(compareDedupJson.result.structuredContent.ok, true);
  assert.deepEqual(
    compareDedupJson.result.structuredContent.deduplicated_slugs,
    ['apple-iphone-16-pro-max-256gb']
  );
  assert.deepEqual(compareDedupJson.result.structuredContent.not_found_slugs, [
    'iphone-16-pro-max@999tb',
  ]);

  // Unrated devices return recommended_slug_for_use_case: null rather than fabricating a winner
  const unratedA = makeProduct({
    id: '11111111-1111-4111-8111-000000000091',
    slug: 'unrated-phone-a',
    name: 'Unrated Phone A',
    total_reviews: 0,
    average_rating: 0,
    rating_score: 0,
    user_rating_weighted: 0,
    expert_rating: 0,
    authentic_review_count: 0,
    criteria_scores: {},
  });
  const unratedB = makeProduct({
    id: '11111111-1111-4111-8111-000000000092',
    slug: 'unrated-phone-b',
    name: 'Unrated Phone B',
    total_reviews: 0,
    average_rating: 0,
    rating_score: 0,
    user_rating_weighted: 0,
    expert_rating: 0,
    authentic_review_count: 0,
    criteria_scores: {},
  });
  const compareUnratedRes = await handleMcpHttpPost(
    makeMcpRequest(
      JSON.stringify({
        jsonrpc: '2.0',
        id: 'cmp-unrated',
        method: 'tools/call',
        params: {
          name: 'compare_devices_by_use_case',
          arguments: { slugs: ['unrated-phone-a', 'unrated-phone-b'] },
        },
      })
    ),
    {
      readers: {
        ...readers,
        getCachedCompareMasterProducts: async () => [unratedA, unratedB],
        getCachedFilteredReviewCountsByMaster: async () => ({}),
      },
      rateLimiter: limiter,
      auditUrlRateLimiter: auditLimiter,
    }
  );
  const compareUnratedJson = (await compareUnratedRes.json()) as {
    result: {
      structuredContent: {
        ok: boolean;
        recommended_slug_for_use_case: string | null;
      };
    };
  };
  assert.equal(compareUnratedJson.result.structuredContent.ok, true);
  assert.equal(
    compareUnratedJson.result.structuredContent.recommended_slug_for_use_case,
    null
  );

  // 12b. Non-phone categories support v7/v8 criteria, domain weight overrides,
  // category_criteria_scores_5, and accurate directory metadata without fallback (#2110).
  const compareV7Limiter = new BoundedSlidingWindowRateLimiter({
    windowMs: 60_000,
    maxRequests: 50,
  });
  const nonPhoneCompareCases: Array<{
    id: string;
    category: string;
    expectedDirectory: string;
    productA: MasterProduct;
    productB: MasterProduct;
    overrideWeightsA: Record<string, number>;
    overrideWeightsB: Record<string, number>;
  }> = [
    {
      id: 'cmp-monitors',
      category: 'monitors',
      expectedDirectory: 'tech_electronics',
      productA: makeProduct({
        id: '21100000-0000-4000-8000-000000000001',
        slug: 'dell-u2723qe-mcp',
        name: 'Dell U2723QE',
        brand: 'Dell',
        metadata: { category_slug: 'monitors' },
        rating_score: 4.6,
        user_rating_weighted: 4.6,
        criteria_scores: {
          color: { score: 4.95, writers: 8 },
          response_time: { score: 4.0, writers: 8 },
          brightness: { score: 4.6, writers: 8 },
          design: { score: 4.5, writers: 8 },
          connectivity: { score: 4.8, writers: 8 },
          value: { score: 4.4, writers: 8 },
        },
      }),
      productB: makeProduct({
        id: '21100000-0000-4000-8000-000000000002',
        slug: 'lg-27gp850-mcp',
        name: 'LG 27GP850',
        brand: 'LG',
        metadata: { category_slug: 'monitors' },
        rating_score: 4.6,
        user_rating_weighted: 4.6,
        criteria_scores: {
          color: { score: 4.2, writers: 8 },
          response_time: { score: 4.95, writers: 8 },
          brightness: { score: 4.5, writers: 8 },
          design: { score: 4.3, writers: 8 },
          connectivity: { score: 4.2, writers: 8 },
          value: { score: 4.6, writers: 8 },
        },
      }),
      overrideWeightsA: { color: 85, response_time: 15 },
      overrideWeightsB: { color: 15, response_time: 85 },
    },
    {
      id: 'cmp-ac',
      category: 'air-conditioners',
      expectedDirectory: 'tech_electronics',
      productA: makeProduct({
        id: '21100000-0000-4000-8000-000000000003',
        slug: 'daikin-ftky-mcp',
        name: 'Daikin FTKY',
        brand: 'Daikin',
        metadata: { category_slug: 'air-conditioners' },
        rating_score: 4.6,
        user_rating_weighted: 4.6,
        criteria_scores: {
          cooling: { score: 4.95, writers: 8 },
          energy_efficiency: { score: 4.1, writers: 8 },
          noise: { score: 4.5, writers: 8 },
          ease_of_use: { score: 4.4, writers: 8 },
          features: { score: 4.5, writers: 8 },
          value: { score: 4.3, writers: 8 },
        },
      }),
      productB: makeProduct({
        id: '21100000-0000-4000-8000-000000000004',
        slug: 'panasonic-xu-mcp',
        name: 'Panasonic XU',
        brand: 'Panasonic',
        metadata: { category_slug: 'air-conditioners' },
        rating_score: 4.6,
        user_rating_weighted: 4.6,
        criteria_scores: {
          cooling: { score: 4.2, writers: 8 },
          energy_efficiency: { score: 4.95, writers: 8 },
          noise: { score: 4.5, writers: 8 },
          ease_of_use: { score: 4.5, writers: 8 },
          features: { score: 4.4, writers: 8 },
          value: { score: 4.5, writers: 8 },
        },
      }),
      overrideWeightsA: { cooling: 85, energy_efficiency: 15 },
      overrideWeightsB: { cooling: 15, energy_efficiency: 85 },
    },
    {
      id: 'cmp-bank',
      category: 'bank-savings',
      expectedDirectory: 'services',
      productA: makeProduct({
        id: '21100000-0000-4000-8000-000000000005',
        slug: 'cake-12m-mcp',
        name: 'Cake 12M',
        brand: 'Cake',
        metadata: { category_slug: 'bank-savings' },
        rating_score: 4.5,
        user_rating_weighted: 4.5,
        criteria_scores: {
          interest_rate: { score: 4.95, writers: 8 },
          price: { score: 4.6, writers: 8 },
          ease_of_use: { score: 4.7, writers: 8 },
          service_quality: { score: 4.2, writers: 8 },
          safety: { score: 4.1, writers: 8 },
        },
      }),
      productB: makeProduct({
        id: '21100000-0000-4000-8000-000000000006',
        slug: 'vcb-12m-mcp',
        name: 'VCB 12M',
        brand: 'Vietcombank',
        metadata: { category_slug: 'bank-savings' },
        rating_score: 4.5,
        user_rating_weighted: 4.5,
        criteria_scores: {
          interest_rate: { score: 4.1, writers: 8 },
          price: { score: 4.5, writers: 8 },
          ease_of_use: { score: 4.4, writers: 8 },
          service_quality: { score: 4.8, writers: 8 },
          safety: { score: 4.95, writers: 8 },
        },
      }),
      overrideWeightsA: { interest_rate: 85, safety: 15 },
      overrideWeightsB: { interest_rate: 15, safety: 85 },
    },
    {
      id: 'cmp-dev',
      category: 'real-estate-developers',
      expectedDirectory: 'organizations',
      productA: makeProduct({
        id: '21100000-0000-4000-8000-000000000007',
        slug: 'vinhomes-dev-mcp',
        name: 'Vinhomes',
        brand: 'Vinhomes',
        metadata: { category_slug: 'real-estate-developers' },
        rating_score: 4.5,
        user_rating_weighted: 4.5,
        criteria_scores: {
          legal_track_record: { score: 4.95, writers: 8 },
          delivery_timeliness: { score: 4.1, writers: 8 },
          handover_quality: { score: 4.6, writers: 8 },
          transparency: { score: 4.5, writers: 8 },
          after_sales: { score: 4.4, writers: 8 },
        },
      }),
      productB: makeProduct({
        id: '21100000-0000-4000-8000-000000000008',
        slug: 'namlong-dev-mcp',
        name: 'Nam Long',
        brand: 'Nam Long',
        metadata: { category_slug: 'real-estate-developers' },
        rating_score: 4.5,
        user_rating_weighted: 4.5,
        criteria_scores: {
          legal_track_record: { score: 4.2, writers: 8 },
          delivery_timeliness: { score: 4.95, writers: 8 },
          handover_quality: { score: 4.6, writers: 8 },
          transparency: { score: 4.6, writers: 8 },
          after_sales: { score: 4.5, writers: 8 },
        },
      }),
      overrideWeightsA: { legal_track_record: 85, delivery_timeliness: 15 },
      overrideWeightsB: { legal_track_record: 15, delivery_timeliness: 85 },
    },
  ];

  for (const tc of nonPhoneCompareCases) {
    const tcReaders: McpDataReaders = {
      ...readers,
      getCachedCompareMasterProducts: async () => [tc.productA, tc.productB],
      getCachedFilteredReviewCountsByMaster: async () => ({}),
      getCachedMasterProductOffers: async () => [],
    };
    const balancedRes = await handleMcpHttpPost(
      makeMcpRequest(
        JSON.stringify({
          jsonrpc: '2.0',
          id: `${tc.id}-balanced`,
          method: 'tools/call',
          params: {
            name: 'compare_devices_by_use_case',
            arguments: { slugs: [tc.productA.slug, tc.productB.slug] },
          },
        })
      ),
      {
        readers: tcReaders,
        rateLimiter: compareV7Limiter,
        auditUrlRateLimiter: auditLimiter,
      }
    );
    const balancedJson = (await balancedRes.json()) as {
      result: {
        structuredContent: {
          ok: boolean;
          directory: string;
          locked_category: string;
          weights_fallback_applied: boolean;
          compared_criteria: string[];
          applied_weights_pct: Record<string, number>;
          devices: Array<{
            slug: string;
            criteria_scores_5: Record<string, number | null>;
            category_criteria_scores_5: Record<string, number | null>;
          }>;
        };
      };
    };
    const bsc = balancedJson.result.structuredContent;
    assert.equal(bsc.ok, true, tc.id);
    assert.equal(bsc.directory, tc.expectedDirectory, tc.id);
    assert.equal(bsc.locked_category, tc.category, tc.id);
    assert.equal(
      bsc.weights_fallback_applied,
      false,
      `${tc.id} balanced no fallback`
    );
    assert.ok(bsc.compared_criteria.length >= 5, `${tc.id} compared_criteria`);
    assert.ok(
      bsc.devices[0]?.category_criteria_scores_5,
      `${tc.id} category_criteria_scores_5`
    );
    assert.ok(
      bsc.devices[0]?.criteria_scores_5,
      `${tc.id} legacy criteria_scores_5`
    );

    const winARes = await handleMcpHttpPost(
      makeMcpRequest(
        JSON.stringify({
          jsonrpc: '2.0',
          id: `${tc.id}-win-a`,
          method: 'tools/call',
          params: {
            name: 'compare_devices_by_use_case',
            arguments: {
              slugs: [tc.productA.slug, tc.productB.slug],
              weights: tc.overrideWeightsA,
            },
          },
        })
      ),
      {
        readers: tcReaders,
        rateLimiter: compareV7Limiter,
        auditUrlRateLimiter: auditLimiter,
      }
    );
    const winAJson = (await winARes.json()) as {
      result: {
        structuredContent: {
          weights_fallback_applied: boolean;
          recommended_slug_for_use_case: string;
        };
      };
    };
    assert.equal(
      winAJson.result.structuredContent.weights_fallback_applied,
      false,
      `${tc.id} override A`
    );
    assert.equal(
      winAJson.result.structuredContent.recommended_slug_for_use_case,
      tc.productA.slug,
      `${tc.id} A wins`
    );

    const winBRes = await handleMcpHttpPost(
      makeMcpRequest(
        JSON.stringify({
          jsonrpc: '2.0',
          id: `${tc.id}-win-b`,
          method: 'tools/call',
          params: {
            name: 'compare_devices_by_use_case',
            arguments: {
              slugs: [tc.productA.slug, tc.productB.slug],
              weights: tc.overrideWeightsB,
            },
          },
        })
      ),
      {
        readers: tcReaders,
        rateLimiter: compareV7Limiter,
        auditUrlRateLimiter: auditLimiter,
      }
    );
    const winBJson = (await winBRes.json()) as {
      result: {
        structuredContent: {
          weights_fallback_applied: boolean;
          recommended_slug_for_use_case: string;
        };
      };
    };
    assert.equal(
      winBJson.result.structuredContent.weights_fallback_applied,
      false,
      `${tc.id} override B`
    );
    assert.equal(
      winBJson.result.structuredContent.recommended_slug_for_use_case,
      tc.productB.slug,
      `${tc.id} B wins`
    );
  }

  // Reject unknown weight keys with -32602 Invalid params.
  const invalidWeightRes = await handleMcpHttpPost(
    makeMcpRequest(
      JSON.stringify({
        jsonrpc: '2.0',
        id: 'cmp-invalid-weight-key',
        method: 'tools/call',
        params: {
          name: 'compare_devices_by_use_case',
          arguments: {
            slugs: [iphoneProduct.slug, galaxyProduct.slug],
            weights: { bogus_criterion: 50 },
          },
        },
      })
    ),
    {
      readers,
      rateLimiter: compareV7Limiter,
      auditUrlRateLimiter: auditLimiter,
    }
  );
  const invalidWeightJson = (await invalidWeightRes.json()) as {
    error: { code: number };
  };
  assert.equal(invalidWeightJson.error.code, -32602);

  // Empty weights object {} preserves persona weights without triggering fallback.
  const emptyWeightsRes = await handleMcpHttpPost(
    makeMcpRequest(
      JSON.stringify({
        jsonrpc: '2.0',
        id: 'cmp-empty-weights',
        method: 'tools/call',
        params: {
          name: 'compare_devices_by_use_case',
          arguments: {
            slugs: [iphoneProduct.slug, galaxyProduct.slug],
            persona: 'photography',
            weights: {},
          },
        },
      })
    ),
    {
      readers,
      rateLimiter: compareV7Limiter,
      auditUrlRateLimiter: auditLimiter,
    }
  );
  const emptyWeightsJson = (await emptyWeightsRes.json()) as {
    result: {
      structuredContent: {
        ok: boolean;
        weights_fallback_applied: boolean;
        recommended_slug_for_use_case: string;
      };
    };
  };
  assert.equal(emptyWeightsJson.result.structuredContent.ok, true);
  assert.equal(
    emptyWeightsJson.result.structuredContent.weights_fallback_applied,
    false
  );
  assert.equal(
    emptyWeightsJson.result.structuredContent.recommended_slug_for_use_case,
    iphoneProduct.slug
  );

  // 13. Tool 6: optimize_combo_cart (v1.1.0 - Plan A/B, bounded fan-out, retired variant guard, validation, DB sanitization)
  const comboEarbudProduct = makeProduct({
    id: '11111111-1111-4111-8111-000000000010',
    slug: 'apple-airpods-pro-2-usb-c',
    name: 'Apple AirPods Pro 2 USB-C',
    metadata: { category_slug: 'earbuds' },
    updated_at: '2026-11-22T10:15:00.000Z',
  });
  const comboWatchProduct = makeProduct({
    id: '11111111-1111-4111-8111-000000000011',
    slug: 'apple-watch-series-10-42mm',
    name: 'Apple Watch Series 10 42mm',
    metadata: { category_slug: 'smartwatches' },
    updated_at: '2026-11-22T10:20:00.000Z',
  });

  const COMBO_CPS_ID = 'cccccccc-cccc-4ccc-8ccc-ccccccccccc1';
  const COMBO_MALL_ID = 'cccccccc-cccc-4ccc-8ccc-ccccccccccc2';
  const COMBO_EXPENSIVE_ID = 'cccccccc-cccc-4ccc-8ccc-ccccccccccc3';
  const comboProfileLookups: string[] = [];

  const comboReaders: McpDataReaders = {
    ...readers,
    resolveWatchlistSlug: async (slug) => {
      const lower = slug.toLowerCase();
      if (lower === 'apple-iphone-16') {
        return {
          variantSlug: iphoneProduct.slug,
          itemSlug: 'apple-iphone-16',
          itemCategoryId: 'cat-phone',
          sizeRequired: true,
        };
      }
      if (lower === 'apple-iphone-16-512gb-retired') {
        return {
          variantSlug: iphoneProduct.slug,
          itemSlug: 'apple-iphone-16',
          itemCategoryId: 'cat-phone',
          sizeRequired: true,
        };
      }
      return null;
    },
    getCachedMasterProductBySlug: async (slug) => {
      const lower = slug.toLowerCase();
      if (lower === iphoneProduct.slug) return iphoneProduct;
      if (lower === comboEarbudProduct.slug) return comboEarbudProduct;
      if (lower === comboWatchProduct.slug) return comboWatchProduct;
      return null;
    },
    getMasterProductOffersBatch: async () =>
      new Map<string, MerchantOffer[]>([
        [
          iphoneProduct.id,
          [
            makeOffer({
              id: 'c-p-bait',
              platform: 'shopee',
              price_current: 99_000,
              merchant: {
                id: 'cccccccc-cccc-4ccc-8ccc-ccccccccccc9',
                name: 'Bait Shop',
                platform: 'shopee',
                is_official: false,
                rating_star: 4.2,
                follower_count: 100,
                location: 'Hanoi',
                risk_score: 5,
                dosafe_risk_score: 5,
                review_risk_score: 5,
                review_risk_breakdown: { total_reviews: 20 },
              },
            }),
            makeOffer({
              id: 'c-p-oos',
              platform: 'tiki',
              price_current: 20_000_000,
              availability: 'out_of_stock',
              merchant: {
                id: COMBO_MALL_ID,
                name: 'Apple Flagship Store',
                platform: 'shopee',
                is_official: true,
                rating_star: 4.9,
                follower_count: 200_000,
                location: 'Ho Chi Minh City',
                risk_score: 6,
                dosafe_risk_score: 4,
                review_risk_score: 6,
                review_risk_breakdown: { total_reviews: 30 },
              },
            }),
            makeOffer({
              id: 'c-p-cps',
              platform: 'cellphones',
              price_current: 28_990_000,
              price_original: null,
              merchant: {
                id: COMBO_CPS_ID,
                name: 'CellphoneS Official',
                platform: 'cellphones',
                is_official: true,
                rating_star: 4.9,
                follower_count: 150_000,
                location: 'Ho Chi Minh City',
                risk_score: 5,
                dosafe_risk_score: 3,
                review_risk_score: 5,
                review_risk_breakdown: { total_reviews: 40 },
              },
            }),
            makeOffer({
              id: 'c-p-mall',
              platform: 'shopee',
              price_current: 27_500_000,
              price_original: null,
              merchant: {
                id: COMBO_MALL_ID,
                name: 'Apple Flagship Store',
                platform: 'shopee',
                is_official: true,
                rating_star: 4.9,
                follower_count: 200_000,
                location: 'Ho Chi Minh City',
                risk_score: 6,
                dosafe_risk_score: 4,
                review_risk_score: 6,
                review_risk_breakdown: { total_reviews: 30 },
              },
            }),
            makeOffer({
              id: 'c-p-exp',
              platform: 'tiki',
              price_current: 33_000_000,
              price_original: null,
              merchant: {
                id: COMBO_EXPENSIVE_ID,
                name: 'Overpriced Tiki Mall',
                platform: 'tiki',
                is_official: true,
                rating_star: 4.8,
                follower_count: 80_000,
                location: 'Ho Chi Minh City',
                risk_score: 5,
                dosafe_risk_score: 5,
                review_risk_score: 5,
                review_risk_breakdown: { total_reviews: 25 },
              },
            }),
          ],
        ],
        [
          comboEarbudProduct.id,
          [
            makeOffer({
              id: 'c-e-cps',
              platform: 'cellphones',
              title: 'Apple AirPods Pro 2 USB-C Chính hãng VN/A',
              price_current: 5_600_000,
              price_original: null,
              merchant: {
                id: COMBO_CPS_ID,
                name: 'CellphoneS Official',
                platform: 'cellphones',
                is_official: true,
                rating_star: 4.9,
                follower_count: 150_000,
                location: 'Ho Chi Minh City',
                risk_score: 5,
                dosafe_risk_score: 3,
                review_risk_score: 5,
                review_risk_breakdown: { total_reviews: 40 },
              },
            }),
            makeOffer({
              id: 'c-e-exp',
              platform: 'tiki',
              title: 'Apple AirPods Pro 2 USB-C',
              price_current: 6_500_000,
              price_original: null,
              merchant: {
                id: COMBO_EXPENSIVE_ID,
                name: 'Overpriced Tiki Mall',
                platform: 'tiki',
                is_official: true,
                rating_star: 4.8,
                follower_count: 80_000,
                location: 'Ho Chi Minh City',
                risk_score: 5,
                dosafe_risk_score: 5,
                review_risk_score: 5,
                review_risk_breakdown: { total_reviews: 25 },
              },
            }),
          ],
        ],
        [
          comboWatchProduct.id,
          [
            makeOffer({
              id: 'c-w-cps',
              platform: 'cellphones',
              title: 'Apple Watch Series 10 42mm Chính hãng VN/A',
              price_current: 10_500_000,
              price_original: null,
              merchant: {
                id: COMBO_CPS_ID,
                name: 'CellphoneS Official',
                platform: 'cellphones',
                is_official: true,
                rating_star: 4.9,
                follower_count: 150_000,
                location: 'Ho Chi Minh City',
                risk_score: 5,
                dosafe_risk_score: 3,
                review_risk_score: 5,
                review_risk_breakdown: { total_reviews: 40 },
              },
            }),
            makeOffer({
              id: 'c-w-mall',
              platform: 'shopee',
              title: 'Apple Watch Series 10 42mm',
              price_current: 9_800_000,
              price_original: null,
              merchant: {
                id: COMBO_MALL_ID,
                name: 'Apple Flagship Store',
                platform: 'shopee',
                is_official: true,
                rating_star: 4.9,
                follower_count: 200_000,
                location: 'Ho Chi Minh City',
                risk_score: 6,
                dosafe_risk_score: 4,
                review_risk_score: 6,
                review_risk_breakdown: { total_reviews: 30 },
              },
            }),
          ],
        ],
      ]),
    getCachedMerchantProfileById: async (merchantId) => {
      comboProfileLookups.push(merchantId);
      if (merchantId === COMBO_CPS_ID) {
        return {
          listings: [
            {
              id: 'l-cps-1',
              platform: 'cellphones',
              title: 'Clean listing',
              price_current: 28_990_000,
              price_original: null,
              availability: 'in_stock',
              discount_analysis: null,
            },
          ],
        } as never;
      }
      if (merchantId === COMBO_MALL_ID) {
        return {
          listings: [
            {
              id: 'l-mall-fake',
              platform: 'shopee',
              title: 'Fake sale outside cart',
              price_current: 5_000_000,
              price_original: 9_000_000,
              availability: 'in_stock',
              discount_analysis: { verdict: 'fake_discount' },
            },
          ],
        } as never;
      }
      return null;
    },
    getCachedCategorySlugById: async () =>
      new Map([
        ['cat-phone', 'smartphones'],
        ['cat-earbud', 'earbuds'],
      ]),
  };

  const comboRes = await handleMcpHttpPost(
    makeMcpRequest(
      JSON.stringify({
        jsonrpc: '2.0',
        id: 'call-combo',
        method: 'tools/call',
        params: {
          name: 'optimize_combo_cart',
          arguments: {
            items: [
              'apple-iphone-16',
              'apple-airpods-pro-2-usb-c',
              'apple-watch-series-10-42mm',
            ],
            officialOnly: true,
            minTrust: 80,
            maxStores: 2,
            shippingVndPerOrder: 30_000,
          },
        },
      })
    ),
    {
      readers: comboReaders,
      rateLimiter: limiter,
      auditUrlRateLimiter: auditLimiter,
    }
  );
  assert.equal(comboRes.status, 200);
  const comboJson = (await comboRes.json()) as {
    result: {
      isError?: boolean;
      structuredContent: {
        ok: boolean;
        tool: string;
        canonical_citation_url: string;
        observed_at: string;
        items: Array<{
          requested_slug: string;
          resolved_slug: string | null;
          size_required: boolean;
          retired_variant: boolean;
          canonical_citation_url: string;
          observed_at: string;
        }>;
        single_store_best: {
          total_vnd: number;
          distinct_store_count: number;
          store_groups: Array<{
            merchant_id: string | null;
            trust_badge: { verified_safe: boolean; audit_scope: string };
          }>;
        } | null;
        multi_store_optimal: {
          total_vnd: number;
          distinct_store_count: number;
          shipping_vnd: number;
        } | null;
        savings_vs_single_store_vnd: number;
        merchant_badges: Array<{
          merchant_id: string | null;
          verified_safe: boolean;
          audit_scope: string;
        }>;
      };
    };
  };
  assert.equal(comboJson.result.isError, undefined);
  const comboData = comboJson.result.structuredContent;
  assert.equal(comboData.ok, true);
  assert.equal(comboData.tool, 'optimize_combo_cart');
  assert.ok(
    comboData.canonical_citation_url.startsWith(
      'https://rate.vn/watchlist?items='
    )
  );
  assert.equal(comboData.observed_at, FIXED_NOW_ISO);
  assert.equal(comboData.items[0]!.resolved_slug, iphoneProduct.slug);
  assert.equal(
    comboData.items[0]!.canonical_citation_url,
    'https://rate.vn/smartphones/apple-iphone-16'
  );
  // Plan A: CellphoneS covers all 3 = 28,990,000 + 5,600,000 + 10,500,000 + 30,000 = 45,120,000
  assert.equal(comboData.single_store_best?.total_vnd, 45_120_000);
  assert.equal(
    comboData.single_store_best?.store_groups[0]!.trust_badge.verified_safe,
    true
  );
  assert.equal(
    comboData.single_store_best?.store_groups[0]!.trust_badge.audit_scope,
    'merchant_wide'
  );
  // Plan B: Flagship Store (phone 27.5M + watch 9.8M) + CellphoneS (earbud 5.6M) + 2*30k shipping = 42,960,000
  assert.equal(comboData.multi_store_optimal?.total_vnd, 42_960_000);
  assert.equal(comboData.multi_store_optimal?.distinct_store_count, 2);
  assert.equal(comboData.multi_store_optimal?.shipping_vnd, 60_000);
  assert.equal(comboData.savings_vs_single_store_vnd, 2_160_000);
  const mallBadge = comboData.merchant_badges.find(
    (b) => b.merchant_id === COMBO_MALL_ID
  );
  assert.equal(mallBadge?.verified_safe, false);
  assert.equal(mallBadge?.audit_scope, 'merchant_wide');
  // Bounded fan-out: COMBO_EXPENSIVE_ID was never in Plan A or Plan B, so never queried
  assert.equal(comboProfileLookups.includes(COMBO_EXPENSIVE_ID), false);
  assert.deepEqual(
    [...comboProfileLookups].sort(),
    [COMBO_CPS_ID, COMBO_MALL_ID].sort()
  );

  // Retired variant slug triggers retired_variant: true without sibling offer substitution
  const comboRetiredRes = await handleMcpHttpPost(
    makeMcpRequest(
      JSON.stringify({
        jsonrpc: '2.0',
        id: 'call-combo-retired',
        method: 'tools/call',
        params: {
          name: 'optimize_combo_cart',
          arguments: {
            items: [
              'apple-iphone-16-512gb-retired',
              'apple-airpods-pro-2-usb-c',
            ],
          },
        },
      })
    ),
    {
      readers: comboReaders,
      rateLimiter: limiter,
      auditUrlRateLimiter: auditLimiter,
    }
  );
  const comboRetiredJson = (await comboRetiredRes.json()) as {
    result: {
      structuredContent: {
        ok: boolean;
        missing_slugs: string[];
        uncovered_slugs: string[];
        single_store_best: unknown;
        multi_store_optimal: unknown;
        items: Array<{
          retired_variant: boolean;
          size_required: boolean;
          found: boolean;
          canonical_citation_url: string;
        }>;
      };
    };
  };
  assert.equal(comboRetiredJson.result.structuredContent.ok, true);
  assert.equal(
    comboRetiredJson.result.structuredContent.items[0]!.retired_variant,
    true
  );
  assert.equal(
    comboRetiredJson.result.structuredContent.items[0]!.size_required,
    true
  );
  assert.equal(
    comboRetiredJson.result.structuredContent.items[0]!.found,
    false
  );
  assert.equal(
    comboRetiredJson.result.structuredContent.items[0]!.canonical_citation_url,
    'https://rate.vn/smartphones/apple-iphone-16'
  );
  assert.equal(
    comboRetiredJson.result.structuredContent.single_store_best,
    null
  );
  assert.equal(
    comboRetiredJson.result.structuredContent.multi_store_optimal,
    null
  );

  // Duplicate resolved products (Item slug + its default variant) -> domain isError: true
  const comboDupRes = await handleMcpHttpPost(
    makeMcpRequest(
      JSON.stringify({
        jsonrpc: '2.0',
        id: 'call-combo-dup-resolved',
        method: 'tools/call',
        params: {
          name: 'optimize_combo_cart',
          arguments: {
            items: ['apple-iphone-16', iphoneProduct.slug],
          },
        },
      })
    ),
    {
      readers: comboReaders,
      rateLimiter: limiter,
      auditUrlRateLimiter: auditLimiter,
    }
  );
  const comboDupJson = (await comboDupRes.json()) as {
    result: { isError: boolean; structuredContent: { ok: boolean } };
  };
  assert.equal(comboDupJson.result.isError, true);
  assert.equal(comboDupJson.result.structuredContent.ok, false);

  // Strict validation on optimize_combo_cart (-32602)
  for (const badComboArgs of [
    { items: ['apple-iphone-16'] },
    { items: ['apple-iphone-16', 'APPLE-IPHONE-16'] },
    { items: ['s1', 's2', 's3', 's4', 's5', 's6'] },
    { items: ['apple-iphone-16', '__proto__'] },
    { items: ['apple-iphone-16', 'constructor'] },
    { items: ['apple-iphone-16', 'apple-airpods-pro-2-usb-c'], maxStores: 6 },
    { items: ['apple-iphone-16', 'apple-airpods-pro-2-usb-c'], minTrust: 101 },
    {
      items: ['apple-iphone-16', 'apple-airpods-pro-2-usb-c'],
      shippingVndPerOrder: -1,
    },
    {
      items: ['apple-iphone-16', 'apple-airpods-pro-2-usb-c'],
      unexpectedKey: true,
    },
  ]) {
    const badRes = await handleMcpHttpPost(
      makeMcpRequest(
        JSON.stringify({
          jsonrpc: '2.0',
          id: 'bad-combo',
          method: 'tools/call',
          params: { name: 'optimize_combo_cart', arguments: badComboArgs },
        })
      ),
      {
        readers: comboReaders,
        rateLimiter: limiter,
        auditUrlRateLimiter: auditLimiter,
      }
    );
    assert.equal(
      ((await badRes.json()) as { error: { code: number } }).error.code,
      -32602,
      `must reject invalid optimize_combo_cart args: ${JSON.stringify(badComboArgs)}`
    );
  }

  // DB error sanitization on optimize_combo_cart
  const comboDbErrRes = await handleMcpHttpPost(
    makeMcpRequest(
      JSON.stringify({
        jsonrpc: '2.0',
        id: 'combo-db-err',
        method: 'tools/call',
        params: {
          name: 'optimize_combo_cart',
          arguments: {
            items: ['apple-iphone-16', 'apple-airpods-pro-2-usb-c'],
          },
        },
      })
    ),
    {
      readers: {
        ...comboReaders,
        getMasterProductOffersBatch: async () => {
          throw new Error('PGRST500: relation "rate.products" failed');
        },
      },
      rateLimiter: limiter,
      auditUrlRateLimiter: auditLimiter,
    }
  );
  const comboDbErrText = await comboDbErrRes.text();
  assert.doesNotMatch(comboDbErrText, /PGRST|rate\.products/i);
  assert.equal(
    (JSON.parse(comboDbErrText) as { result: { isError: boolean } }).result
      .isError,
    true
  );

  // 14. Tool 7: calculate_effective_price (v1.1.0 - VN/A spread, voucher cap, trade-in, installment, @variant pin, validation)
  const effectiveOffersMixed: MerchantOffer[] = [
    // Sold-out cheap offer (excluded)
    makeOffer({
      id: 'eff-oos',
      platform: 'tiki',
      title: 'Apple iPhone 16 Pro Max 256GB Chính hãng VN/A',
      price_current: 24_000_000,
      availability: 'out_of_stock',
    }),
    // Bait offer (excluded)
    makeOffer({
      id: 'eff-bait',
      platform: 'shopee',
      title: 'Cường lực iPhone 16 Pro Max',
      price_current: 99_000,
      merchant: {
        id: 'm-bait',
        name: 'Accessory Bait',
        platform: 'shopee',
        is_official: false,
        rating_star: 4.1,
        follower_count: 100,
        location: 'Hanoi',
        risk_score: 50,
        dosafe_risk_score: 40,
        review_risk_score: 50,
        review_risk_breakdown: null,
      },
    }),
    // Cheapest plausible imported offer
    makeOffer({
      id: 'eff-imported',
      platform: 'shopee',
      title: 'iPhone 16 Pro Max 256GB Bản Mỹ LL/A Xách tay',
      price_current: 26_500_000,
      merchant: {
        id: 'm-imported',
        name: 'Global Import Shop',
        platform: 'shopee',
        is_official: false,
        rating_star: 4.7,
        follower_count: 25_000,
        location: 'Ho Chi Minh City',
        risk_score: 20,
        dosafe_risk_score: 15,
        review_risk_score: 20,
        review_risk_breakdown: { total_reviews: 18 },
      },
    }),
    // Best Official VN/A offer
    makeOffer({
      id: 'eff-vna-cps',
      platform: 'cellphones',
      title: 'Apple iPhone 16 Pro Max 256GB Chính hãng VN/A',
      price_current: 28_990_000,
      merchant: {
        id: 'm-cps',
        name: 'CellphoneS Official',
        platform: 'cellphones',
        is_official: true,
        rating_star: 4.9,
        follower_count: 150_000,
        location: 'Ho Chi Minh City',
        risk_score: 5,
        dosafe_risk_score: 0,
        review_risk_score: 5,
        review_risk_breakdown: { total_reviews: 50 },
      },
    }),
  ];

  const effCalcArgs = {
    slug: 'iphone-16-pro-max@256gb',
    discountMode: 'percent' as const,
    discountPercent: 10,
    discountMaxCapVnd: 1_500_000,
    tradeInEnabled: true,
    oldDeviceResaleBenchmarkVnd: 12_000_000,
    tradeInConditionTier: 'grade_2_light_wear' as const,
    tradeInBonusVnd: 1_000_000,
    installmentTerm: 6 as const,
    installmentFeePercent: 3,
  };

  const expectedCheapestCalc = computeEffectivePrice({
    ...effCalcArgs,
    basePriceVnd: 26_500_000,
  });
  const expectedVnaCalc = computeEffectivePrice({
    ...effCalcArgs,
    basePriceVnd: 28_990_000,
  });

  const effRes = await handleMcpHttpPost(
    makeMcpRequest(
      JSON.stringify({
        jsonrpc: '2.0',
        id: 'call-eff-price',
        method: 'tools/call',
        params: {
          name: 'calculate_effective_price',
          arguments: effCalcArgs,
        },
      })
    ),
    {
      readers: {
        ...readers,
        getCachedMasterProductOffers: async () => effectiveOffersMixed,
      },
      rateLimiter: limiter,
      auditUrlRateLimiter: auditLimiter,
    }
  );
  assert.equal(effRes.status, 200);
  const effJson = (await effRes.json()) as {
    result: {
      isError?: boolean;
      structuredContent: {
        ok: boolean;
        tool: string;
        is_reference_estimate: boolean;
        canonical_citation_url: string;
        observed_at: string;
        price_observed_at: string;
        excluded_unavailable_offer_count: number;
        excluded_bait_offer_count: number;
        best_plausible_offer: {
          id: string;
          origin: string;
          seller_channel: string;
          price_current_vnd: number;
        } | null;
        best_official_vna_offer: {
          id: string;
          origin: string;
          seller_channel: string;
          price_current_vnd: number;
        } | null;
        best_plausible_effective_price: {
          voucher_savings_vnd: number;
          store_trade_in_credit_vnd: number;
          self_resale_comparison_delta_vnd: number;
          conversion_fee_vnd: number;
          total_paid_vnd: number;
          monthly_payment_vnd: number;
        };
        best_official_vna_effective_price: {
          total_paid_vnd: number;
          monthly_payment_vnd: number;
        } | null;
        vna_vs_cheapest_base_delta_vnd: number | null;
        vna_vs_cheapest_effective_delta_vnd: number | null;
      };
    };
  };
  assert.equal(effJson.result.isError, undefined);
  const effData = effJson.result.structuredContent;
  assert.equal(effData.ok, true);
  assert.equal(effData.tool, 'calculate_effective_price');
  assert.equal(effData.is_reference_estimate, true);
  assert.equal(
    effData.canonical_citation_url,
    'https://rate.vn/smartphones/apple-iphone-16-pro-max-256gb'
  );
  assert.equal(effData.observed_at, iphoneProduct.updated_at);
  assert.equal(effData.price_observed_at, iphoneProduct.updated_at);
  assert.equal(effData.excluded_unavailable_offer_count, 1);
  assert.equal(effData.excluded_bait_offer_count, 1);
  assert.equal(effData.best_plausible_offer?.id, 'eff-imported');
  assert.equal(effData.best_plausible_offer?.origin, 'imported');
  assert.equal(
    effData.best_plausible_offer?.seller_channel,
    'independent_shop'
  );
  assert.equal(effData.best_official_vna_offer?.id, 'eff-vna-cps');
  assert.equal(effData.best_official_vna_offer?.origin, 'official_vna');
  assert.equal(
    effData.best_official_vna_offer?.seller_channel,
    'authorized_vat'
  );
  assert.equal(
    effData.best_plausible_effective_price.voucher_savings_vnd,
    expectedCheapestCalc.voucherSavingsVnd
  );
  assert.equal(
    effData.best_plausible_effective_price.store_trade_in_credit_vnd,
    expectedCheapestCalc.storeTradeInCreditVnd
  );
  assert.equal(
    effData.best_plausible_effective_price.conversion_fee_vnd,
    expectedCheapestCalc.conversionFeeVnd
  );
  assert.equal(
    effData.best_plausible_effective_price.total_paid_vnd,
    expectedCheapestCalc.totalPaidVnd
  );
  assert.equal(
    effData.best_plausible_effective_price.monthly_payment_vnd,
    expectedCheapestCalc.monthlyPaymentVnd
  );
  assert.equal(
    effData.best_official_vna_effective_price?.total_paid_vnd,
    expectedVnaCalc.totalPaidVnd
  );
  assert.equal(effData.vna_vs_cheapest_base_delta_vnd, 2_490_000);
  assert.equal(
    effData.vna_vs_cheapest_effective_delta_vnd,
    expectedVnaCalc.totalPaidVnd - expectedCheapestCalc.totalPaidVnd
  );

  // Imported-only offers -> best_official_vna_offer is null
  const effNoVnaRes = await handleMcpHttpPost(
    makeMcpRequest(
      JSON.stringify({
        jsonrpc: '2.0',
        id: 'call-eff-no-vna',
        method: 'tools/call',
        params: {
          name: 'calculate_effective_price',
          arguments: { slug: iphoneProduct.slug },
        },
      })
    ),
    {
      readers: {
        ...readers,
        getCachedMasterProductOffers: async () => [effectiveOffersMixed[2]!],
      },
      rateLimiter: limiter,
      auditUrlRateLimiter: auditLimiter,
    }
  );
  const effNoVnaJson = (await effNoVnaRes.json()) as {
    result: {
      structuredContent: {
        best_official_vna_offer: unknown;
        best_official_vna_effective_price: unknown;
        vna_vs_cheapest_effective_delta_vnd: unknown;
      };
    };
  };
  assert.equal(
    effNoVnaJson.result.structuredContent.best_official_vna_offer,
    null
  );
  assert.equal(
    effNoVnaJson.result.structuredContent.best_official_vna_effective_price,
    null
  );
  assert.equal(
    effNoVnaJson.result.structuredContent.vna_vs_cheapest_effective_delta_vnd,
    null
  );

  // Invalid @variant pin or unknown slug -> isError: true + is_reference_estimate: true
  for (const missingPin of [
    'iphone-16-pro-max@999tb',
    'nonexistent-phone-2026',
  ]) {
    const missingPinRes = await handleMcpHttpPost(
      makeMcpRequest(
        JSON.stringify({
          jsonrpc: '2.0',
          id: 'eff-missing',
          method: 'tools/call',
          params: {
            name: 'calculate_effective_price',
            arguments: { slug: missingPin },
          },
        })
      ),
      { readers, rateLimiter: limiter, auditUrlRateLimiter: auditLimiter }
    );
    const missingPinJson = (await missingPinRes.json()) as {
      result: {
        isError: boolean;
        structuredContent: { ok: boolean; is_reference_estimate: boolean };
      };
    };
    assert.equal(missingPinJson.result.isError, true);
    assert.equal(missingPinJson.result.structuredContent.ok, false);
    assert.equal(
      missingPinJson.result.structuredContent.is_reference_estimate,
      true
    );
  }

  // Strict validation on calculate_effective_price (-32602)
  for (const badEffArgs of [
    { slug: '__proto__' },
    { slug: 'constructor' },
    { slug: 'toString' },
    { slug: 'bad..slug' },
    { slug: iphoneProduct.slug, discountPercent: 81 },
    { slug: iphoneProduct.slug, installmentFeePercent: 16 },
    { slug: iphoneProduct.slug, installmentTerm: 24 },
    { slug: iphoneProduct.slug, discountAmountVnd: -1 },
    { slug: iphoneProduct.slug, extraField: 'nope' },
  ]) {
    const badEffRes = await handleMcpHttpPost(
      makeMcpRequest(
        JSON.stringify({
          jsonrpc: '2.0',
          id: 'bad-eff',
          method: 'tools/call',
          params: {
            name: 'calculate_effective_price',
            arguments: badEffArgs,
          },
        })
      ),
      { readers, rateLimiter: limiter, auditUrlRateLimiter: auditLimiter }
    );
    assert.equal(
      ((await badEffRes.json()) as { error: { code: number } }).error.code,
      -32602,
      `must reject invalid calculate_effective_price args: ${JSON.stringify(badEffArgs)}`
    );
  }

  // Existing product with zero plausible offers and min_price <= 0 -> isError: true + is_reference_estimate: true
  const unpricedProduct = makeProduct({
    id: '11111111-1111-4111-8111-000000000095',
    slug: 'unpriced-phone',
    name: 'Unpriced Phone',
    min_price: 0,
    max_price: 0,
  });
  const unpricedEffRes = await handleMcpHttpPost(
    makeMcpRequest(
      JSON.stringify({
        jsonrpc: '2.0',
        id: 'eff-unpriced',
        method: 'tools/call',
        params: {
          name: 'calculate_effective_price',
          arguments: { slug: unpricedProduct.slug },
        },
      })
    ),
    {
      readers: {
        ...readers,
        getCachedMasterProductBySlug: async () => unpricedProduct,
        getCachedMasterProductOffers: async () => [],
      },
      rateLimiter: limiter,
      auditUrlRateLimiter: auditLimiter,
    }
  );
  const unpricedEffJson = (await unpricedEffRes.json()) as {
    result: {
      isError: boolean;
      structuredContent: { ok: boolean; is_reference_estimate: boolean };
    };
  };
  assert.equal(unpricedEffJson.result.isError, true);
  assert.equal(unpricedEffJson.result.structuredContent.ok, false);
  assert.equal(
    unpricedEffJson.result.structuredContent.is_reference_estimate,
    true
  );

  // dosafe_risk_known: false & unmeasured review_risk_score masking on best_plausible_offer.merchant
  const maskedEffRes = await handleMcpHttpPost(
    makeMcpRequest(
      JSON.stringify({
        jsonrpc: '2.0',
        id: 'eff-masked',
        method: 'tools/call',
        params: {
          name: 'calculate_effective_price',
          arguments: { slug: iphoneProduct.slug },
        },
      })
    ),
    {
      readers: {
        ...readers,
        getCachedMasterProductOffers: async () => [sampleOffersForIphone[3]!],
      },
      rateLimiter: limiter,
      auditUrlRateLimiter: auditLimiter,
    }
  );
  const maskedEffJson = (await maskedEffRes.json()) as {
    result: {
      structuredContent: {
        best_plausible_offer: {
          id: string;
          merchant: {
            dosafe_risk_score: number | null;
            review_risk_score: number | null;
          };
        } | null;
        best_official_vna_offer: { id: string } | null;
        vna_vs_cheapest_effective_delta_vnd: number | null;
      };
    };
  };
  assert.equal(
    maskedEffJson.result.structuredContent.best_plausible_offer?.id,
    'offer-shopee-mall'
  );
  assert.equal(
    maskedEffJson.result.structuredContent.best_official_vna_offer?.id,
    'offer-shopee-mall'
  );
  assert.equal(
    maskedEffJson.result.structuredContent.vna_vs_cheapest_effective_delta_vnd,
    0
  );
  assert.equal(
    maskedEffJson.result.structuredContent.best_plausible_offer?.merchant
      .dosafe_risk_score,
    null
  );
  assert.equal(
    maskedEffJson.result.structuredContent.best_plausible_offer?.merchant
      .review_risk_score,
    null
  );

  // DB error sanitization on calculate_effective_price
  const effDbErrRes = await handleMcpHttpPost(
    makeMcpRequest(
      JSON.stringify({
        jsonrpc: '2.0',
        id: 'eff-db-err',
        method: 'tools/call',
        params: {
          name: 'calculate_effective_price',
          arguments: { slug: iphoneProduct.slug },
        },
      })
    ),
    {
      readers: {
        ...readers,
        getCachedMasterProductOffers: async () => {
          throw new Error('PGRST501: relation "rate.master_products" failed');
        },
      },
      rateLimiter: limiter,
      auditUrlRateLimiter: auditLimiter,
    }
  );
  const effDbErrText = await effDbErrRes.text();
  assert.doesNotMatch(effDbErrText, /PGRST|master_products/i);
  assert.equal(
    (JSON.parse(effDbErrText) as { result: { isError: boolean } }).result
      .isError,
    true
  );

  // 13. Wave E2 PCT decimal precision across MCP catalog, offers, compare, and audit_url
  const pctProductA = makeProduct({
    id: '11111111-1111-4111-8111-000000000101',
    slug: 'vcb-online-12m',
    name: 'Vietcombank Online Savings 12M',
    brand: 'Vietcombank',
    min_price: 4.85,
    max_price: 5.45,
    metadata: { category_slug: 'bank-savings', currency: 'PCT' },
  });
  const pctProductB = makeProduct({
    id: '11111111-1111-4111-8111-000000000102',
    slug: 'acb-online-12m',
    name: 'ACB Online Savings 12M',
    brand: 'ACB',
    min_price: 5.15,
    max_price: 5.65,
    metadata: { category_slug: 'bank-savings', currency: 'PCT' },
  });
  const pctOfferA = {
    ...makeOffer({
      id: 'offer-vcb-12m',
      platform: 'vietcombank',
      title: 'Vietcombank Online Savings 12M',
      price_current: 4.85,
      price_original: 5.45,
      url: 'https://www.vietcombank.com.vn/lai-suat',
    }),
    currency: 'PCT' as const,
  };
  const pctOfferB = {
    ...makeOffer({
      id: 'offer-acb-12m',
      platform: 'acb',
      title: 'ACB Online Savings 12M',
      price_current: 5.15,
      price_original: 5.65,
      url: 'https://acb.com.vn/lai-suat',
    }),
    currency: 'PCT' as const,
  };
  const pctReaders: McpDataReaders = {
    ...readers,
    getCachedMasterProducts: async () => [pctProductA, pctProductB],
    getCachedMasterProductBySlug: async (slug) =>
      slug === pctProductA.slug
        ? pctProductA
        : slug === pctProductB.slug
          ? pctProductB
          : null,
    getCachedCompareMasterProducts: async () => [pctProductA, pctProductB],
    getCachedMasterProductOffers: async (id) =>
      id === pctProductA.id ? [pctOfferA, pctOfferB] : [pctOfferB],
    getCachedInspectProductOrShopUrl: async (rawQuery) => ({
      query: rawQuery,
      matchedType: 'product_listing',
      parsedUrl: parseEcommerceUrlOrQuery(rawQuery),
      masterProduct: pctProductA,
      matchedOffer: pctOfferA,
      allOffers: [pctOfferA, pctOfferB],
      discountAnalysis: null,
      priceHistory: null,
      reviewSummary: null,
      merchantProfile: null,
      suggestions: [pctProductB],
    }),
  };

  const pctSearchRes = await handleMcpHttpPost(
    makeMcpRequest(
      JSON.stringify({
        jsonrpc: '2.0',
        id: 'pct-search',
        method: 'tools/call',
        params: {
          name: 'search_verified_catalog',
          arguments: { category: 'bank-savings' },
        },
      })
    ),
    {
      readers: pctReaders,
      rateLimiter: limiter,
      auditUrlRateLimiter: auditLimiter,
    }
  );
  const pctSearchBody = JSON.parse(await pctSearchRes.text()) as {
    result: {
      structuredContent: {
        items: Array<{
          currency: string;
          verified_min_price_vnd: number;
          verified_median_price_vnd: number;
          verified_max_price_vnd: number;
        }>;
      };
    };
  };
  assert.equal(
    pctSearchBody.result.structuredContent.items[0]?.currency,
    'PCT'
  );
  assert.equal(
    pctSearchBody.result.structuredContent.items[0]?.verified_min_price_vnd,
    4.85
  );
  assert.equal(
    pctSearchBody.result.structuredContent.items[0]?.verified_median_price_vnd,
    5
  );
  assert.equal(
    pctSearchBody.result.structuredContent.items[0]?.verified_max_price_vnd,
    5.15
  );

  const pctOffersRes = await handleMcpHttpPost(
    makeMcpRequest(
      JSON.stringify({
        jsonrpc: '2.0',
        id: 'pct-offers',
        method: 'tools/call',
        params: {
          name: 'get_22_store_offers_and_price_truth',
          arguments: { slug: pctProductA.slug },
        },
      })
    ),
    {
      readers: pctReaders,
      rateLimiter: limiter,
      auditUrlRateLimiter: auditLimiter,
    }
  );
  const pctOffersBody = JSON.parse(await pctOffersRes.text()) as {
    result: {
      structuredContent: {
        price_truth: { currency: string; verified_min_price_vnd: number };
        offers: Array<{
          currency: string;
          price_current_vnd: number;
          price_original_vnd: number | null;
        }>;
      };
    };
  };
  assert.equal(
    pctOffersBody.result.structuredContent.price_truth.currency,
    'PCT'
  );
  assert.equal(
    pctOffersBody.result.structuredContent.price_truth.verified_min_price_vnd,
    4.85
  );
  assert.equal(
    pctOffersBody.result.structuredContent.offers[0]?.currency,
    'PCT'
  );
  assert.equal(
    pctOffersBody.result.structuredContent.offers[0]?.price_current_vnd,
    4.85
  );
  assert.equal(
    pctOffersBody.result.structuredContent.offers[0]?.price_original_vnd,
    5.45
  );

  const pctCompareRes = await handleMcpHttpPost(
    makeMcpRequest(
      JSON.stringify({
        jsonrpc: '2.0',
        id: 'pct-compare',
        method: 'tools/call',
        params: {
          name: 'compare_devices_by_use_case',
          arguments: { slugs: [pctProductA.slug, pctProductB.slug] },
        },
      })
    ),
    {
      readers: pctReaders,
      rateLimiter: limiter,
      auditUrlRateLimiter: auditLimiter,
    }
  );
  const pctCompareBody = JSON.parse(await pctCompareRes.text()) as {
    result: {
      structuredContent: {
        devices: Array<{ currency: string; verified_min_price_vnd: number }>;
      };
    };
  };
  assert.equal(
    pctCompareBody.result.structuredContent.devices[0]?.currency,
    'PCT'
  );
  assert.equal(
    pctCompareBody.result.structuredContent.devices[0]?.verified_min_price_vnd,
    4.85
  );

  const pctAuditRes = await handleMcpHttpPost(
    makeMcpRequest(
      JSON.stringify({
        jsonrpc: '2.0',
        id: 'pct-audit',
        method: 'tools/call',
        params: {
          name: 'audit_listing_url',
          arguments: {
            url: 'https://rate.vn/bank-savings/vcb-online-12m',
            observedPriceVnd: 4.85,
            observedOriginalPriceVnd: 5.45,
          },
        },
      })
    ),
    {
      readers: pctReaders,
      rateLimiter: limiter,
      auditUrlRateLimiter: auditLimiter,
    }
  );
  const pctAuditBody = JSON.parse(await pctAuditRes.text()) as {
    result: {
      structuredContent: {
        gatekeeper: {
          is_accessory_or_part: boolean;
          reason: string | null;
        };
        price_verdict: {
          verdict: string;
          currency?: string;
        };
        matched_offer: {
          currency: string;
          price_current_vnd: number;
          price_original_vnd: number | null;
        };
        top_competing_offers: Array<{
          currency: string;
          price_current_vnd: number;
        }>;
      };
    };
  };
  assert.equal(
    pctAuditBody.result.structuredContent.gatekeeper.is_accessory_or_part,
    false
  );
  assert.notEqual(
    pctAuditBody.result.structuredContent.price_verdict.verdict,
    'accessory_skip'
  );
  assert.equal(
    pctAuditBody.result.structuredContent.price_verdict.currency,
    'PCT'
  );
  assert.equal(
    pctAuditBody.result.structuredContent.matched_offer.currency,
    'PCT'
  );
  assert.equal(
    pctAuditBody.result.structuredContent.matched_offer.price_current_vnd,
    4.85
  );
  assert.equal(
    pctAuditBody.result.structuredContent.matched_offer.price_original_vnd,
    5.45
  );
  assert.equal(
    pctAuditBody.result.structuredContent.top_competing_offers[0]
      ?.price_current_vnd,
    4.85
  );

  assert.equal(
    pctOffersBody.result.structuredContent.offers[0]?.currency,
    'PCT'
  );

  // 14. DOS/Rate#2126: search_verified_catalog province, district, sector filters & 33-category persona description
  const searchToolProps = (
    searchTool.inputSchema as {
      properties?: Record<string, { type?: string; description?: string }>;
    }
  ).properties;
  assert.equal(searchToolProps?.province?.type, 'string');
  assert.equal(searchToolProps?.district?.type, 'string');
  assert.equal(searchToolProps?.sector?.type, 'string');
  assert.equal(searchToolProps?.bankType?.type, 'string');

  const compareToolProps = (
    compareTool.inputSchema as {
      properties?: Record<string, { description?: string }>;
    }
  ).properties;
  assert.match(
    compareToolProps?.persona?.description ?? '',
    /all 38 canonical categories/
  );
  assert.doesNotMatch(
    compareToolProps?.persona?.description ?? '',
    /32 canonical categories/
  );

  for (const [label, invalidArgs] of [
    ['district without province', { category: 'cafes', district: 'quan-1' }],
    [
      'province on non-place category',
      { category: 'smartphones', province: 'ho-chi-minh' },
    ],
    ['sector on non-chains category', { category: 'cafes', sector: 'cafes' }],
    ['invalid province', { category: 'cafes', province: 'bad!province' }],
    ['invalid sector', { category: 'chains', sector: 'bad_sector' }],
    [
      'bankType on non-banks category',
      { category: 'smartphones', bankType: 'state_owned' },
    ],
    ['invalid bankType', { category: 'banks', bankType: 'invalid_type' }],
    [
      'invalid bankType __proto__',
      { category: 'banks', bankType: '__proto__' },
    ],
  ] as const) {
    const invalidRes = await handleMcpHttpPost(
      makeMcpRequest(
        JSON.stringify({
          jsonrpc: '2.0',
          id: `invalid-loc-${label}`,
          method: 'tools/call',
          params: {
            name: 'search_verified_catalog',
            arguments: invalidArgs,
          },
        })
      ),
      { readers, rateLimiter: limiter, auditUrlRateLimiter: auditLimiter }
    );
    const invalidJson = (await invalidRes.json()) as {
      error?: { code: number; message: string };
    };
    assert.equal(invalidJson.error?.code, -32602, label);
  }

  const capturedLocationParams: Array<MasterProductFilterParams | undefined> =
    [];
  const cafeItem = makeProduct({
    id: '10000000-0000-4000-8000-000000002126',
    slug: 'the-coffee-house-q1',
    name: 'The Coffee House Q1',
    brand: 'The Coffee House',
    specifications: { category_slug: 'cafes' },
  });
  const chainItem = makeProduct({
    id: '20000000-0000-4000-8000-000000002126',
    slug: 'highlands-coffee-chain',
    name: 'Highlands Coffee',
    brand: 'Highlands Coffee',
    specifications: { category_slug: 'chains' },
  });
  const bankItem = makeProduct({
    id: '30000000-0000-4000-8000-000000002182',
    slug: 'vietcombank',
    name: 'Vietcombank',
    brand: 'Vietcombank',
    specifications: { category_slug: 'banks' },
    metadata: { category_slug: 'banks' },
  });
  const locReaders: McpDataReaders = {
    ...readers,
    getPlaceItemIdsByLocation: async (cat, prov, dist) => {
      if (cat === 'cafes' && prov === 'ho-chi-minh') {
        return dist === 'quan-1'
          ? ['aaaaaaaa-1111-4111-8111-aaaaaaaaaaa1']
          : [
              'aaaaaaaa-1111-4111-8111-aaaaaaaaaaa1',
              'aaaaaaaa-1111-4111-8111-aaaaaaaaaaa2',
            ];
      }
      return [];
    },
    getChainItemIdsBySector: async (sectorSlug) =>
      sectorSlug === 'cafes' ? ['cccccccc-3333-4333-8333-ccccccccccc1'] : [],
    getBankItemIdsByType: async (bankType) =>
      bankType === 'state_owned'
        ? ['bbbbbbbb-4444-4444-8444-bbbbbbbbbbb1']
        : [],
    getCachedMasterProducts: async (params) => {
      capturedLocationParams.push(params);
      if (params?.categorySlug === 'chains') return [chainItem];
      if (
        params?.categorySlug === 'banks' ||
        params?.itemIds?.includes('bbbbbbbb-4444-4444-8444-bbbbbbbbbbb1')
      ) {
        return [bankItem];
      }
      return [cafeItem];
    },
    getCachedMasterProductOffers: async () => [],
  };

  const placeSearchRes = await handleMcpHttpPost(
    makeMcpRequest(
      JSON.stringify({
        jsonrpc: '2.0',
        id: 'mcp-place-loc',
        method: 'tools/call',
        params: {
          name: 'search_verified_catalog',
          arguments: {
            category: 'cafes',
            province: 'Ho-Chi-Minh',
            district: 'Quan-1',
          },
        },
      })
    ),
    {
      readers: locReaders,
      rateLimiter: limiter,
      auditUrlRateLimiter: auditLimiter,
    }
  );
  const placeSearchJson = (await placeSearchRes.json()) as {
    result: {
      structuredContent: {
        ok: boolean;
        returned_count: number;
        items: Array<{ slug: string }>;
      };
    };
  };
  assert.equal(placeSearchJson.result.structuredContent.ok, true);
  assert.deepEqual(capturedLocationParams[0]?.itemIds, [
    'aaaaaaaa-1111-4111-8111-aaaaaaaaaaa1',
  ]);
  assert.deepEqual(
    placeSearchJson.result.structuredContent.items.map((i) => i.slug),
    ['the-coffee-house-q1']
  );

  const sectorSearchRes = await handleMcpHttpPost(
    makeMcpRequest(
      JSON.stringify({
        jsonrpc: '2.0',
        id: 'mcp-chain-sector',
        method: 'tools/call',
        params: {
          name: 'search_verified_catalog',
          arguments: { category: 'chains', sector: 'Cafes' },
        },
      })
    ),
    {
      readers: locReaders,
      rateLimiter: limiter,
      auditUrlRateLimiter: auditLimiter,
    }
  );
  const sectorSearchJson = (await sectorSearchRes.json()) as {
    result: {
      structuredContent: {
        ok: boolean;
        items: Array<{ slug: string }>;
      };
    };
  };
  assert.equal(sectorSearchJson.result.structuredContent.ok, true);
  assert.deepEqual(capturedLocationParams[1]?.itemIds, [
    'cccccccc-3333-4333-8333-ccccccccccc1',
  ]);
  assert.deepEqual(
    sectorSearchJson.result.structuredContent.items.map((i) => i.slug),
    ['highlands-coffee-chain']
  );

  // Empty location match short-circuits without calling getCachedMasterProducts.
  const emptyLocRes = await handleMcpHttpPost(
    makeMcpRequest(
      JSON.stringify({
        jsonrpc: '2.0',
        id: 'mcp-empty-loc',
        method: 'tools/call',
        params: {
          name: 'search_verified_catalog',
          arguments: { category: 'all', province: 'da-nang' },
        },
      })
    ),
    {
      readers: locReaders,
      rateLimiter: limiter,
      auditUrlRateLimiter: auditLimiter,
    }
  );
  const emptyLocJson = (await emptyLocRes.json()) as {
    result: {
      structuredContent: {
        ok: boolean;
        returned_count: number;
        items: unknown[];
      };
    };
  };
  assert.equal(emptyLocJson.result.structuredContent.ok, true);
  assert.equal(emptyLocJson.result.structuredContent.returned_count, 0);
  assert.deepEqual(emptyLocJson.result.structuredContent.items, []);
  assert.equal(capturedLocationParams.length, 2);

  // search_verified_catalog bankType filter on banks and category=all, plus empty fallback
  const bankSearchRes = await handleMcpHttpPost(
    makeMcpRequest(
      JSON.stringify({
        jsonrpc: '2.0',
        id: 'mcp-bank-type-1',
        method: 'tools/call',
        params: {
          name: 'search_verified_catalog',
          arguments: { category: 'banks', bankType: 'STATE_OWNED' },
        },
      })
    ),
    {
      readers: locReaders,
      rateLimiter: limiter,
      auditUrlRateLimiter: auditLimiter,
    }
  );
  const bankSearchJson = (await bankSearchRes.json()) as {
    result: {
      structuredContent: {
        ok: boolean;
        items: Array<{ slug: string }>;
      };
    };
  };
  assert.equal(bankSearchJson.result.structuredContent.ok, true);
  assert.deepEqual(capturedLocationParams[2]?.itemIds, [
    'bbbbbbbb-4444-4444-8444-bbbbbbbbbbb1',
  ]);
  assert.deepEqual(
    bankSearchJson.result.structuredContent.items.map((i) => i.slug),
    ['vietcombank']
  );

  const bankAllEmptyRes = await handleMcpHttpPost(
    makeMcpRequest(
      JSON.stringify({
        jsonrpc: '2.0',
        id: 'mcp-bank-type-empty',
        method: 'tools/call',
        params: {
          name: 'search_verified_catalog',
          arguments: { category: 'all', bankType: 'digital_bank' },
        },
      })
    ),
    {
      readers: locReaders,
      rateLimiter: limiter,
      auditUrlRateLimiter: auditLimiter,
    }
  );
  const bankAllEmptyJson = (await bankAllEmptyRes.json()) as {
    result: {
      structuredContent: {
        ok: boolean;
        returned_count: number;
        items: unknown[];
      };
    };
  };
  assert.equal(bankAllEmptyJson.result.structuredContent.ok, true);
  assert.equal(bankAllEmptyJson.result.structuredContent.returned_count, 0);
  assert.deepEqual(bankAllEmptyJson.result.structuredContent.items, []);
  assert.equal(capturedLocationParams.length, 3);

  // 15. DOS/Rate#2135: audit_listing_url passes categorySlug, entityType, and currency to price floor & verdict
  const floorMcpLimiter = new BoundedSlidingWindowRateLimiter({
    windowMs: 60_000,
    maxRequests: 100,
  });
  const floorAuditLimiter = new BoundedSlidingWindowRateLimiter({
    windowMs: 60_000,
    maxRequests: 100,
  });
  const callAuditCase = async (params: {
    id: string;
    url: string;
    observedPriceVnd?: number;
    product: MasterProduct | null;
    offer?: ReturnType<typeof makeOffer> | null;
    allOffers?: Array<ReturnType<typeof makeOffer>>;
  }) => {
    const caseReaders: McpDataReaders = {
      ...readers,
      getCachedInspectProductOrShopUrl: async (rawQuery) => ({
        query: rawQuery,
        matchedType: params.offer ? 'product_listing' : 'master_product',
        parsedUrl: parseEcommerceUrlOrQuery(rawQuery),
        masterProduct: params.product,
        matchedOffer: params.offer ?? null,
        allOffers: params.allOffers ?? (params.offer ? [params.offer] : []),
        discountAnalysis: null,
        priceHistory: null,
        reviewSummary: null,
        merchantProfile: null,
        suggestions: [],
      }),
    };
    const res = await handleMcpHttpPost(
      makeMcpRequest(
        JSON.stringify({
          jsonrpc: '2.0',
          id: params.id,
          method: 'tools/call',
          params: {
            name: 'audit_listing_url',
            arguments: {
              url: params.url,
              ...(params.observedPriceVnd !== undefined
                ? { observedPriceVnd: params.observedPriceVnd }
                : {}),
            },
          },
        })
      ),
      {
        readers: caseReaders,
        rateLimiter: floorMcpLimiter,
        auditUrlRateLimiter: floorAuditLimiter,
      }
    );
    const json = (await res.json()) as {
      result?: {
        structuredContent: {
          ok: boolean;
          gatekeeper: { is_accessory_or_part: boolean; reason: string | null };
          price_verdict: { verdict: string; currency?: string };
        };
      };
      error?: unknown;
    };
    assert.ok(
      json.result,
      `${params.id} expected result, got error: ${JSON.stringify(json.error)}`
    );
    assert.equal(json.result.structuredContent.ok, true, params.id);
    return json.result.structuredContent;
  };

  const nonAccessoryAuditCases = [
    {
      id: 'audit-bank-savings-pct',
      url: 'https://rate.vn/bank-savings/vcb-online-12m',
      observedPriceVnd: 5.4,
      expectedCurrency: 'PCT',
      product: makeProduct({
        id: '21350000-0000-4000-8000-000000000001',
        slug: 'vcb-online-12m-2135',
        name: 'Vietcombank Online Savings 12M',
        entity_type: 'service',
        min_price: 5.0,
        max_price: 5.8,
        specifications: { category_slug: 'bank-savings' },
        metadata: { category_slug: 'bank-savings', currency: 'PCT' },
      }),
    },
    {
      id: 'audit-vps-hosting',
      url: 'https://rate.vn/vps-hosting/vietnix-vps',
      observedPriceVnd: 180_000,
      expectedCurrency: 'VND',
      product: makeProduct({
        id: '21350000-0000-4000-8000-000000000002',
        slug: 'vietnix-vps-2135',
        name: 'Vietnix VPS Basic',
        entity_type: 'service',
        min_price: 180_000,
        max_price: 220_000,
        specifications: { category_slug: 'vps-hosting' },
        metadata: { category_slug: 'vps-hosting' },
      }),
    },
    {
      id: 'audit-internet-telecom',
      url: 'https://rate.vn/internet-telecom/viettel-home-net',
      observedPriceVnd: 180_000,
      expectedCurrency: 'VND',
      product: makeProduct({
        id: '21350000-0000-4000-8000-000000000003',
        slug: 'viettel-home-net-2135',
        name: 'Viettel Home Net',
        min_price: 180_000,
        max_price: 210_000,
        specifications: { category_slug: 'internet-telecom' },
        metadata: { category_slug: 'internet-telecom' },
      }),
    },
    {
      id: 'audit-supplements',
      url: 'https://shopee.vn/Blackmores-Fish-Oil-i.88201679.21350004',
      observedPriceVnd: 250_000,
      expectedCurrency: 'VND',
      product: makeProduct({
        id: '21350000-0000-4000-8000-000000000004',
        slug: 'blackmores-fish-oil-2135',
        name: 'Blackmores Fish Oil 1000mg',
        entity_type: 'product',
        min_price: 250_000,
        max_price: 320_000,
        specifications: { category_slug: 'supplements' },
        metadata: { category_slug: 'supplements' },
      }),
    },
    {
      id: 'audit-cosmetics',
      url: 'https://shopee.vn/La-Roche-Posay-50ml-i.88201679.21350005',
      observedPriceVnd: 250_000,
      expectedCurrency: 'VND',
      product: makeProduct({
        id: '21350000-0000-4000-8000-000000000005',
        slug: 'laroche-sunscreen-2135',
        name: 'La Roche-Posay Anthelios',
        entity_type: 'product',
        min_price: 250_000,
        max_price: 350_000,
        specifications: { category_slug: 'cosmetics' },
        metadata: { category_slug: 'cosmetics' },
      }),
    },
    {
      id: 'audit-mother-baby',
      url: 'https://shopee.vn/Huggies-Dry-Pants-i.88201679.21350006',
      observedPriceVnd: 250_000,
      expectedCurrency: 'VND',
      product: makeProduct({
        id: '21350000-0000-4000-8000-000000000006',
        slug: 'huggies-dry-pants-2135',
        name: 'Huggies Dry Pants M60',
        entity_type: 'product',
        min_price: 250_000,
        max_price: 310_000,
        specifications: { category_slug: 'mother-baby' },
        metadata: { category_slug: 'mother-baby' },
      }),
    },
    {
      id: 'audit-air-purifiers',
      url: 'https://shopee.vn/Xiaomi-Air-Purifier-4-Compact-i.88201679.21350007',
      observedPriceVnd: 850_000,
      expectedCurrency: 'VND',
      product: makeProduct({
        id: '21350000-0000-4000-8000-000000000007',
        slug: 'xiaomi-air-purifier-compact-2135',
        name: 'Xiaomi Smart Air Purifier 4 Compact',
        entity_type: 'product',
        min_price: 850_000,
        max_price: 1_190_000,
        specifications: { category_slug: 'air-purifiers' },
        metadata: { category_slug: 'air-purifiers' },
      }),
    },
    {
      id: 'audit-organization-chains',
      url: 'https://rate.vn/chains/highlands-coffee',
      observedPriceVnd: 150_000,
      expectedCurrency: 'VND',
      product: makeProduct({
        id: '21350000-0000-4000-8000-000000000008',
        slug: 'highlands-chain-2135',
        name: 'Highlands Coffee',
        entity_type: 'organization',
        min_price: 0,
        max_price: 0,
        specifications: { category_slug: 'chains' },
        metadata: { category_slug: 'chains' },
      }),
    },
    {
      id: 'audit-organization-developers',
      url: 'https://rate.vn/real-estate-developers/vinhomes-jsc',
      observedPriceVnd: 100,
      expectedCurrency: 'VND',
      product: makeProduct({
        id: '21350000-0000-4000-8000-000000000009',
        slug: 'vinhomes-jsc-2135',
        name: 'Vinhomes JSC',
        min_price: 0,
        max_price: 0,
        specifications: { category_slug: 'real-estate-developers' },
        metadata: { category_slug: 'real-estate-developers' },
      }),
    },
    {
      id: 'audit-place-cafes',
      url: 'https://rate.vn/cafes/the-coffee-house-q1',
      observedPriceVnd: 45_000,
      expectedCurrency: 'VND',
      product: makeProduct({
        id: '21350000-0000-4000-8000-000000000010',
        slug: 'the-coffee-house-q1-2135',
        name: 'The Coffee House District 1',
        entity_type: 'place',
        min_price: 45_000,
        max_price: 65_000,
        specifications: { category_slug: 'cafes' },
        metadata: { category_slug: 'cafes' },
      }),
    },
  ];

  for (const c of nonAccessoryAuditCases) {
    const out = await callAuditCase({
      id: c.id,
      url: c.url,
      observedPriceVnd: c.observedPriceVnd,
      product: c.product,
    });
    assert.equal(
      out.gatekeeper.is_accessory_or_part,
      false,
      `${c.id} must not be flagged as accessory`
    );
    assert.notEqual(
      out.price_verdict.verdict,
      'accessory_skip',
      `${c.id} must not return accessory_skip`
    );
    assert.equal(
      out.price_verdict.currency,
      c.expectedCurrency,
      `${c.id} currency`
    );
  }

  const phoneFloorMaster = makeProduct({
    id: '21350000-0000-4000-8000-000000000011',
    slug: 'iphone-16-2135',
    name: 'Apple iPhone 16 128GB',
    entity_type: 'product',
    min_price: 20_990_000,
    max_price: 22_990_000,
    specifications: { category_slug: 'smartphones' },
  });

  const subFloorPhoneAudit = await callAuditCase({
    id: 'audit-subfloor-phone',
    url: 'https://shopee.vn/Apple-iPhone-16-i.88201679.21350011',
    observedPriceVnd: 500_000,
    product: phoneFloorMaster,
    offer: makeOffer({
      id: 'offer-phone-subfloor-2135',
      platform: 'shopee',
      title: 'Apple iPhone 16 128GB',
      price_current: 500_000,
      url: 'https://shopee.vn/Apple-iPhone-16-i.88201679.21350011',
    }),
  });
  assert.equal(subFloorPhoneAudit.gatekeeper.is_accessory_or_part, true);
  assert.equal(subFloorPhoneAudit.price_verdict.verdict, 'accessory_skip');

  const caseKeywordAudit = await callAuditCase({
    id: 'audit-accessory-op-lung',
    url: 'https://shopee.vn/Op-lung-iPhone-16-i.88201679.21350012',
    observedPriceVnd: 250_000,
    product: phoneFloorMaster,
    offer: makeOffer({
      id: 'offer-phone-case-2135',
      platform: 'shopee',
      title: 'Ốp lưng iPhone 16 Pro Max',
      price_current: 250_000,
      url: 'https://shopee.vn/Op-lung-iPhone-16-i.88201679.21350012',
    }),
  });
  assert.equal(caseKeywordAudit.gatekeeper.is_accessory_or_part, true);
  assert.equal(caseKeywordAudit.price_verdict.verdict, 'accessory_skip');

  const glassKeywordAudit = await callAuditCase({
    id: 'audit-accessory-cuong-luc',
    url: 'https://shopee.vn/Kinh-cuong-luc-iPhone-16-i.88201679.21350013',
    observedPriceVnd: 150_000,
    product: phoneFloorMaster,
    offer: makeOffer({
      id: 'offer-phone-glass-2135',
      platform: 'shopee',
      title: 'Kính cường lực iPhone 16',
      price_current: 150_000,
      url: 'https://shopee.vn/Kinh-cuong-luc-iPhone-16-i.88201679.21350013',
    }),
  });
  assert.equal(glassKeywordAudit.gatekeeper.is_accessory_or_part, true);
  assert.equal(glassKeywordAudit.price_verdict.verdict, 'accessory_skip');

  // 16. DOS/Rate#2152: get_chain_branches, get_place_location_facets, and get_item_relations
  const relationsMcpLimiter = new BoundedSlidingWindowRateLimiter({
    windowMs: 60_000,
    maxRequests: 100,
  });
  const relationsAuditLimiter = new BoundedSlidingWindowRateLimiter({
    windowMs: 60_000,
    maxRequests: 100,
  });

  // 16a. -32602 validation failures
  const invalidWave6Cases: ReadonlyArray<{
    label: string;
    tool: string;
    args: Record<string, unknown>;
  }> = [
    {
      label: 'get_chain_branches district without province',
      tool: 'get_chain_branches',
      args: { slug: 'highlands-coffee', district: 'quan-1' },
    },
    {
      label: 'get_chain_branches malformed province',
      tool: 'get_chain_branches',
      args: { slug: 'highlands-coffee', province: 'bad!province' },
    },
    {
      label: 'get_chain_branches malformed district',
      tool: 'get_chain_branches',
      args: {
        slug: 'highlands-coffee',
        province: 'ho-chi-minh',
        district: '__proto__',
      },
    },
    {
      label: 'get_chain_branches malformed slug',
      tool: 'get_chain_branches',
      args: { slug: '../bad-slug' },
    },
    {
      label: 'get_chain_branches unsupported sort',
      tool: 'get_chain_branches',
      args: { slug: 'highlands-coffee', sort: 'reviews_desc' },
    },
    {
      label: 'get_chain_branches limit over 50',
      tool: 'get_chain_branches',
      args: { slug: 'highlands-coffee', limit: 51 },
    },
    {
      label: 'get_chain_branches offset over 500',
      tool: 'get_chain_branches',
      args: { slug: 'highlands-coffee', offset: 501 },
    },
    {
      label: 'get_place_location_facets non-place category smartphones',
      tool: 'get_place_location_facets',
      args: { category: 'smartphones' },
    },
    {
      label: 'get_place_location_facets non-place category chains',
      tool: 'get_place_location_facets',
      args: { category: 'chains' },
    },
    {
      label: 'get_place_location_facets non-place category developers',
      tool: 'get_place_location_facets',
      args: { category: 'real-estate-developers' },
    },
    {
      label: 'get_place_location_facets malformed province',
      tool: 'get_place_location_facets',
      args: { category: 'cafes', province: 'ha noi!' },
    },
    {
      label: 'get_item_relations disallowed slug',
      tool: 'get_item_relations',
      args: { slug: 'constructor' },
    },
    {
      label: 'get_item_relations path traversal slug',
      tool: 'get_item_relations',
      args: { slug: 'foo..bar' },
    },
  ];

  for (const tc of invalidWave6Cases) {
    const invalidRes = await handleMcpHttpPost(
      makeMcpRequest(
        JSON.stringify({
          jsonrpc: '2.0',
          id: `invalid-2152-${tc.label}`,
          method: 'tools/call',
          params: { name: tc.tool, arguments: tc.args },
        })
      ),
      {
        readers,
        rateLimiter: relationsMcpLimiter,
        auditUrlRateLimiter: relationsAuditLimiter,
      }
    );
    const invalidJson = (await invalidRes.json()) as {
      error?: { code: number; message: string };
    };
    assert.equal(invalidJson.error?.code, -32602, tc.label);
  }

  // 16b. Happy paths via McpDataReaders
  let capturedChainBranchCall: {
    chainId: string;
    provinceCode?: string | null;
    districtCode?: string | null;
    sort?: string | null;
    limit?: number;
    offset?: number;
  } | null = null;
  let capturedFacetsCall: {
    category: string;
    province?: string | null;
  } | null = null;
  let capturedRelationsItemId = '';

  const highlandsChainItemId = '21520000-0000-4000-8000-000000000001';
  const vietcombankItemId = '21820000-0000-4000-8000-000000000001';
  const projectItemId = '21520000-0000-4000-8000-000000000002';
  const unlinkedMasterProduct = makeProduct({
    id: '21520000-0000-4000-8000-000000000003',
    slug: 'standalone-monitor-2152',
    name: 'Standalone Monitor 2152',
    metadata: { category_slug: 'monitors' },
  });
  const linkedMasterWithItem = makeProduct({
    id: '21520000-0000-4000-8000-000000000004',
    slug: 'vinhomes-grand-park-tower-s1',
    name: 'Vinhomes Grand Park Tower S1',
    metadata: { category_slug: 'real-estate-projects' },
  });
  (linkedMasterWithItem as { item_id?: string }).item_id = projectItemId;

  const wave6Readers: McpDataReaders = {
    ...readers,
    getCachedCategorySlugById: async () =>
      new Map([['cat-re-projects', 'real-estate-projects']]),
    resolvePublishedChainItemBySlug: async (slug) =>
      slug === 'highlands-coffee'
        ? {
            id: highlandsChainItemId,
            slug: 'highlands-coffee',
            name: 'Highlands Coffee',
            categorySlug: 'chains',
          }
        : slug === 'vietcombank'
          ? {
              id: vietcombankItemId,
              slug: 'vietcombank',
              name: 'Vietcombank',
              categorySlug: 'banks',
            }
          : null,
    getCachedChainBranches: async (chainId, options) => {
      capturedChainBranchCall = {
        chainId,
        provinceCode: options?.provinceCode,
        districtCode: options?.districtCode,
        sort: options?.sort,
        limit: options?.limit,
        offset: options?.offset,
      };
      return normalizeChainBranchesPayload({
        total: 12,
        filtered_total: 3,
        limit: options?.limit ?? 20,
        offset: options?.offset ?? 0,
        provinces: [
          { code: 'ho-chi-minh', count: 8 },
          { code: 'ha-noi', count: 4 },
        ],
        districts: [{ code: 'quan-1', province_code: 'ho-chi-minh', count: 3 }],
        branches: [
          {
            item_id: '21520000-0000-4000-8000-000000000010',
            slug: 'highlands-coffee-nguyen-hue',
            name: 'Highlands Coffee Nguyen Hue',
            category_slug: 'cafes',
            thumbnail_url: null,
            rating_score: 4.35,
            user_rating_weighted: 4.35,
            authentic_review_count: 42,
            expert_rating: 4.6,
            expert_source_count: 3,
            address: '123 Nguyen Hue, District 1',
            province_code: 'ho-chi-minh',
            district_code: 'quan-1',
            price_min: 39_000,
            price_max: 69_000,
            price_tier: 'mid',
            price_unit: 'per_item',
            opening_hours: '07:00-22:30',
            phone: '02812345678',
            star_rating: null,
          },
        ],
      });
    },
    getPlaceLocationFacets: async (category, province) => {
      capturedFacetsCall = { category, province };
      if (category === 'homestays') {
        return { provinces: [], districts: [] };
      }
      return {
        provinces: [
          { code: 'ho-chi-minh', count: 24 },
          { code: 'ha-noi', count: 18 },
        ],
        districts: [
          { code: 'quan-1', province_code: 'ho-chi-minh', count: 10 },
          { code: 'binh-thanh', province_code: 'ho-chi-minh', count: 6 },
        ],
      };
    },
    getCachedItemBySlug: async (slug) =>
      slug === 'vinhomes-grand-park'
        ? {
            id: projectItemId,
            item_key: 'real-estate-projects:vinhomes-grand-park',
            slug: 'vinhomes-grand-park',
            name: 'Vinhomes Grand Park',
            brand: 'Vinhomes',
            model: 'Vinhomes Grand Park',
            category_id: 'cat-re-projects',
            default_variant_id: null,
            min_price: 2_500_000_000,
            max_price: 8_000_000_000,
            price_variant_count: 1,
            merchant_count: 0,
            listing_count: 0,
            unknown_variant_listing_count: 0,
            updated_at: '2026-11-25T10:00:00.000Z',
          }
        : null,
    getCachedMasterProductBySlug: async (slug) => {
      if (slug === unlinkedMasterProduct.slug) return unlinkedMasterProduct;
      if (slug === linkedMasterWithItem.slug) return linkedMasterWithItem;
      return readers.getCachedMasterProductBySlug(slug);
    },
    getCachedItemRelations: async (itemId) => {
      capturedRelationsItemId = itemId;
      if (itemId !== projectItemId) {
        return { forward: [], reverse: [], reverse_stats: [] };
      }
      return normalizeItemRelationsPayload({
        forward: [
          {
            id: '21520000-0000-4000-8000-000000000101',
            relation_type: 'developed_by',
            forward_label_vi: 'Chu dau tu',
            forward_label_en: 'Developer',
            is_clickable_field: true,
            display_order: 1,
            role_label: 'Primary Developer',
            phase_or_scope: 'All phases',
            is_primary: true,
            sort_order: 1,
            confidence: 0.98,
            source_url: 'https://vinhomes.vn/grand-park',
            item: {
              id: '21520000-0000-4000-8000-000000000021',
              item_key: 'real-estate-developers:vinhomes-jsc',
              slug: 'vinhomes-jsc',
              name: 'Vinhomes JSC',
              brand: 'Vinhomes',
              category_slug: 'real-estate-developers',
              category_name: 'Real Estate Developers',
              entity_type: 'organization',
              thumbnail: null,
              expert_rating: 4.4,
              user_rating_weighted: 4.5,
              rating_score: 4.5,
              authentic_review_count: 18,
            },
          },
          {
            id: '21520000-0000-4000-8000-000000000102',
            relation_type: 'built_by',
            forward_label_vi: 'Nha thau xay dung',
            forward_label_en: 'Contractor',
            is_clickable_field: true,
            display_order: 2,
            role_label: null,
            phase_or_scope: null,
            is_primary: true,
            sort_order: 2,
            confidence: 0.95,
            source_url: null,
            item: {
              id: '21520000-0000-4000-8000-000000000022',
              item_key: 'real-estate-contractors:coteccons',
              slug: 'coteccons',
              name: 'Coteccons',
              brand: 'Coteccons',
              category_slug: 'real-estate-contractors',
              category_name: 'Real Estate Contractors',
              entity_type: 'organization',
              thumbnail: null,
              expert_rating: 4.2,
              user_rating_weighted: 4.2,
              rating_score: 4.2,
              authentic_review_count: 9,
            },
          },
          {
            id: '21520000-0000-4000-8000-000000000103',
            relation_type: 'managed_by',
            forward_label_vi: 'Don vi quan ly van hanh',
            forward_label_en: 'Property Manager',
            is_clickable_field: true,
            display_order: 3,
            role_label: null,
            phase_or_scope: null,
            is_primary: true,
            sort_order: 3,
            confidence: 0.92,
            source_url: null,
            item: {
              id: '21520000-0000-4000-8000-000000000023',
              item_key: 'property-management:vinhomes-management',
              slug: 'vinhomes-management',
              name: 'Vinhomes Management',
              brand: 'Vinhomes',
              category_slug: 'property-management',
              category_name: 'Property Management',
              entity_type: 'organization',
              thumbnail: null,
              expert_rating: null,
              user_rating_weighted: 4.1,
              rating_score: 4.1,
              authentic_review_count: 11,
            },
          },
        ],
        reverse: [
          {
            id: '21520000-0000-4000-8000-000000000104',
            relation_type: 'part_of_chain',
            reverse_label_vi: 'Chi nhanh thuoc chuoi',
            reverse_label_en: 'Chain Branches',
            display_order: 5,
            role_label: null,
            phase_or_scope: null,
            is_primary: true,
            sort_order: 1,
            confidence: 0.99,
            source_url: null,
            item: {
              id: '21520000-0000-4000-8000-000000000024',
              item_key: 'cafes:highlands-grand-park',
              slug: 'highlands-grand-park',
              name: 'Highlands Coffee Grand Park',
              brand: 'Highlands',
              category_slug: 'cafes',
              category_name: 'Cafes',
              entity_type: 'place',
              thumbnail: null,
              expert_rating: 4.0,
              user_rating_weighted: 4.4,
              rating_score: 4.4,
              authentic_review_count: 15,
              min_price: 39_000,
              max_price: 65_000,
            },
          },
        ],
        reverse_stats: [
          {
            relation_type: 'part_of_chain',
            reverse_label_vi: 'Chi nhanh thuoc chuoi',
            reverse_label_en: 'Chain Branches',
            display_order: 5,
            item_count: 1,
            relation_count: 1,
            avg_expert_rating: 4.0,
            avg_user_rating: 4.4,
            total_authentic_reviews: 15,
          },
        ],
      });
    },
  };

  // get_chain_branches happy path
  const chainHappyRes = await handleMcpHttpPost(
    makeMcpRequest(
      JSON.stringify({
        jsonrpc: '2.0',
        id: 'chain-happy-1',
        method: 'tools/call',
        params: {
          name: 'get_chain_branches',
          arguments: {
            slug: 'highlands-coffee',
            province: 'HO-CHI-MINH',
            district: 'QUAN-1',
            sort: 'name_asc',
            limit: 10,
            offset: 1,
          },
        },
      })
    ),
    {
      readers: wave6Readers,
      rateLimiter: relationsMcpLimiter,
      auditUrlRateLimiter: relationsAuditLimiter,
    }
  );
  const chainHappyJson = (await chainHappyRes.json()) as {
    result: {
      isError?: boolean;
      structuredContent: {
        ok: boolean;
        found: boolean;
        chain: { slug: string; canonical_citation_url: string } | null;
        branches: Array<{
          slug: string;
          bayesian_rating_5: number | null;
          expert_rating_5: number | null;
          canonical_citation_url: string;
        }>;
        facets: {
          provinces: Array<{ code: string; count: number }>;
          districts: Array<{
            code: string;
            province_code: string;
            count: number;
          }>;
        };
        pagination: {
          total: number;
          filtered_total: number;
          limit: number;
          offset: number;
          returned_count: number;
          has_more: boolean;
        };
      };
    };
  };
  assert.equal(chainHappyJson.result.isError, undefined);
  assert.equal(chainHappyJson.result.structuredContent.found, true);
  assert.equal(
    chainHappyJson.result.structuredContent.chain?.canonical_citation_url,
    'https://rate.vn/chains/highlands-coffee'
  );
  assert.deepEqual(capturedChainBranchCall, {
    chainId: highlandsChainItemId,
    provinceCode: 'ho-chi-minh',
    districtCode: 'quan-1',
    sort: 'name_asc',
    limit: 10,
    offset: 1,
  });
  assert.equal(
    chainHappyJson.result.structuredContent.branches[0]?.canonical_citation_url,
    'https://rate.vn/cafes/highlands-coffee-nguyen-hue'
  );
  assert.equal(
    chainHappyJson.result.structuredContent.branches[0]?.bayesian_rating_5,
    4.4
  );
  assert.equal(
    chainHappyJson.result.structuredContent.branches[0]?.expert_rating_5,
    4.6
  );
  assert.equal(
    chainHappyJson.result.structuredContent.pagination.has_more,
    true
  );

  // get_chain_branches happy path for a bank organization (categorySlug: 'banks')
  const bankChainHappyRes = await handleMcpHttpPost(
    makeMcpRequest(
      JSON.stringify({
        jsonrpc: '2.0',
        id: 'chain-bank-happy-1',
        method: 'tools/call',
        params: {
          name: 'get_chain_branches',
          arguments: {
            slug: 'vietcombank',
            province: 'ho-chi-minh',
          },
        },
      })
    ),
    {
      readers: wave6Readers,
      rateLimiter: relationsMcpLimiter,
      auditUrlRateLimiter: relationsAuditLimiter,
    }
  );
  const bankChainHappyJson = (await bankChainHappyRes.json()) as {
    result: {
      isError?: boolean;
      structuredContent: {
        ok: boolean;
        found: boolean;
        canonical_citation_url: string;
        chain: {
          slug: string;
          category?: string;
          canonical_citation_url: string;
        } | null;
      };
    };
  };
  assert.equal(bankChainHappyJson.result.isError, undefined);
  assert.equal(bankChainHappyJson.result.structuredContent.found, true);
  assert.equal(
    bankChainHappyJson.result.structuredContent.chain?.category,
    'banks'
  );
  assert.equal(
    bankChainHappyJson.result.structuredContent.chain?.canonical_citation_url,
    'https://rate.vn/banks/vietcombank'
  );
  assert.equal(
    bankChainHappyJson.result.structuredContent.canonical_citation_url,
    'https://rate.vn/banks/vietcombank'
  );

  // get_chain_branches not-found state
  const chainNotFoundRes = await handleMcpHttpPost(
    makeMcpRequest(
      JSON.stringify({
        jsonrpc: '2.0',
        id: 'chain-not-found-1',
        method: 'tools/call',
        params: {
          name: 'get_chain_branches',
          arguments: { slug: 'unknown-chain-2152' },
        },
      })
    ),
    {
      readers: wave6Readers,
      rateLimiter: relationsMcpLimiter,
      auditUrlRateLimiter: relationsAuditLimiter,
    }
  );
  const chainNotFoundJson = (await chainNotFoundRes.json()) as {
    result: {
      isError?: boolean;
      structuredContent: {
        found: boolean;
        slug: string;
        branches: unknown[];
        facets: { provinces: unknown[]; districts: unknown[] };
      };
    };
  };
  assert.equal(chainNotFoundJson.result.isError, undefined);
  assert.equal(chainNotFoundJson.result.structuredContent.found, false);
  assert.equal(
    chainNotFoundJson.result.structuredContent.slug,
    'unknown-chain-2152'
  );
  assert.deepEqual(chainNotFoundJson.result.structuredContent.branches, []);
  assert.deepEqual(chainNotFoundJson.result.structuredContent.facets, {
    provinces: [],
    districts: [],
  });

  // get_place_location_facets happy path & empty state
  const facetsHappyRes = await handleMcpHttpPost(
    makeMcpRequest(
      JSON.stringify({
        jsonrpc: '2.0',
        id: 'facets-happy-1',
        method: 'tools/call',
        params: {
          name: 'get_place_location_facets',
          arguments: { category: 'cafes', province: 'HO-CHI-MINH' },
        },
      })
    ),
    {
      readers: wave6Readers,
      rateLimiter: relationsMcpLimiter,
      auditUrlRateLimiter: relationsAuditLimiter,
    }
  );
  const facetsHappyJson = (await facetsHappyRes.json()) as {
    result: {
      structuredContent: {
        ok: boolean;
        category: string;
        province: string | null;
        province_count: number;
        district_count: number;
        canonical_citation_url: string;
      };
    };
  };
  assert.equal(facetsHappyJson.result.structuredContent.ok, true);
  assert.deepEqual(capturedFacetsCall, {
    category: 'cafes',
    province: 'ho-chi-minh',
  });
  assert.equal(facetsHappyJson.result.structuredContent.province_count, 2);
  assert.equal(facetsHappyJson.result.structuredContent.district_count, 2);
  assert.equal(
    facetsHappyJson.result.structuredContent.canonical_citation_url,
    'https://rate.vn/cafes'
  );

  const facetsEmptyRes = await handleMcpHttpPost(
    makeMcpRequest(
      JSON.stringify({
        jsonrpc: '2.0',
        id: 'facets-empty-1',
        method: 'tools/call',
        params: {
          name: 'get_place_location_facets',
          arguments: { category: 'homestays' },
        },
      })
    ),
    {
      readers: wave6Readers,
      rateLimiter: relationsMcpLimiter,
      auditUrlRateLimiter: relationsAuditLimiter,
    }
  );
  const facetsEmptyJson = (await facetsEmptyRes.json()) as {
    result: {
      structuredContent: {
        province_count: number;
        district_count: number;
        provinces: unknown[];
        districts: unknown[];
      };
    };
  };
  assert.equal(facetsEmptyJson.result.structuredContent.province_count, 0);
  assert.equal(facetsEmptyJson.result.structuredContent.district_count, 0);

  // get_item_relations happy path (Item slug)
  const relHappyRes = await handleMcpHttpPost(
    makeMcpRequest(
      JSON.stringify({
        jsonrpc: '2.0',
        id: 'rel-happy-1',
        method: 'tools/call',
        params: {
          name: 'get_item_relations',
          arguments: { slug: 'vinhomes-grand-park' },
        },
      })
    ),
    {
      readers: wave6Readers,
      rateLimiter: relationsMcpLimiter,
      auditUrlRateLimiter: relationsAuditLimiter,
    }
  );
  const relHappyJson = (await relHappyRes.json()) as {
    result: {
      structuredContent: {
        found: boolean;
        item: { slug: string; canonical_citation_url: string } | null;
        outgoing_count: number;
        incoming_count: number;
        outgoing_relations: Array<{
          relation_type: string;
          relation_label_en: string;
          target: {
            slug: string;
            expert_rating_5: number | null;
            canonical_citation_url: string;
          };
        }>;
        incoming_relations: Array<{
          relation_type: string;
          source: { slug: string; canonical_citation_url: string };
        }>;
        incoming_stats: Array<{
          relation_type: string;
          avg_expert_rating_5: number | null;
        }>;
      };
    };
  };
  assert.equal(relHappyJson.result.structuredContent.found, true);
  assert.equal(capturedRelationsItemId, projectItemId);
  assert.equal(
    relHappyJson.result.structuredContent.item?.canonical_citation_url,
    'https://rate.vn/real-estate-projects/vinhomes-grand-park'
  );
  assert.equal(relHappyJson.result.structuredContent.outgoing_count, 3);
  assert.equal(relHappyJson.result.structuredContent.incoming_count, 1);
  assert.equal(
    relHappyJson.result.structuredContent.outgoing_relations[0]?.relation_type,
    'developed_by'
  );
  assert.equal(
    relHappyJson.result.structuredContent.outgoing_relations[0]?.target
      .expert_rating_5,
    4.4
  );
  assert.equal(
    relHappyJson.result.structuredContent.outgoing_relations[1]?.target
      .expert_rating_5,
    4.2
  );
  assert.equal(
    relHappyJson.result.structuredContent.outgoing_relations[2]?.target
      .expert_rating_5,
    null
  );
  assert.equal(
    relHappyJson.result.structuredContent.outgoing_relations[0]?.target
      .canonical_citation_url,
    'https://rate.vn/real-estate-developers/vinhomes-jsc'
  );
  assert.equal(
    (
      relHappyJson.result.structuredContent.incoming_relations[0]?.source as {
        expert_rating_5?: number | null;
      }
    )?.expert_rating_5,
    4
  );
  assert.equal(
    relHappyJson.result.structuredContent.incoming_relations[0]?.source
      .canonical_citation_url,
    'https://rate.vn/cafes/highlands-grand-park'
  );
  assert.equal(
    relHappyJson.result.structuredContent.incoming_stats[0]
      ?.avg_expert_rating_5,
    4
  );

  // get_item_relations master fallback (with item_id and without item_id) & not-found
  const relMasterRes = await handleMcpHttpPost(
    makeMcpRequest(
      JSON.stringify({
        jsonrpc: '2.0',
        id: 'rel-master-1',
        method: 'tools/call',
        params: {
          name: 'get_item_relations',
          arguments: { slug: linkedMasterWithItem.slug },
        },
      })
    ),
    {
      readers: wave6Readers,
      rateLimiter: relationsMcpLimiter,
      auditUrlRateLimiter: relationsAuditLimiter,
    }
  );
  const relMasterJson = (await relMasterRes.json()) as {
    result: {
      structuredContent: { found: boolean; outgoing_count: number };
    };
  };
  assert.equal(relMasterJson.result.structuredContent.found, true);
  assert.equal(relMasterJson.result.structuredContent.outgoing_count, 3);

  const relUnlinkedRes = await handleMcpHttpPost(
    makeMcpRequest(
      JSON.stringify({
        jsonrpc: '2.0',
        id: 'rel-unlinked-1',
        method: 'tools/call',
        params: {
          name: 'get_item_relations',
          arguments: { slug: unlinkedMasterProduct.slug },
        },
      })
    ),
    {
      readers: wave6Readers,
      rateLimiter: relationsMcpLimiter,
      auditUrlRateLimiter: relationsAuditLimiter,
    }
  );
  const relUnlinkedJson = (await relUnlinkedRes.json()) as {
    result: {
      structuredContent: {
        found: boolean;
        item: { slug: string; canonical_citation_url: string } | null;
        outgoing_count: number;
        incoming_count: number;
        outgoing_relations: unknown[];
        incoming_relations: unknown[];
        incoming_stats: unknown[];
      };
    };
  };
  assert.equal(relUnlinkedJson.result.structuredContent.found, true);
  assert.equal(
    relUnlinkedJson.result.structuredContent.item?.canonical_citation_url,
    'https://rate.vn/monitors/standalone-monitor-2152'
  );
  assert.equal(relUnlinkedJson.result.structuredContent.outgoing_count, 0);
  assert.equal(relUnlinkedJson.result.structuredContent.incoming_count, 0);
  assert.deepEqual(
    relUnlinkedJson.result.structuredContent.outgoing_relations,
    []
  );
  assert.deepEqual(
    relUnlinkedJson.result.structuredContent.incoming_relations,
    []
  );
  assert.deepEqual(relUnlinkedJson.result.structuredContent.incoming_stats, []);

  for (const badItemSlug of ['', '../bad', '__proto__', 'null', '000']) {
    assert.equal(await getCachedItemBySlug(badItemSlug), null);
  }

  const relNotFoundRes = await handleMcpHttpPost(
    makeMcpRequest(
      JSON.stringify({
        jsonrpc: '2.0',
        id: 'rel-not-found-1',
        method: 'tools/call',
        params: {
          name: 'get_item_relations',
          arguments: { slug: 'nonexistent-item-2152' },
        },
      })
    ),
    {
      readers: wave6Readers,
      rateLimiter: relationsMcpLimiter,
      auditUrlRateLimiter: relationsAuditLimiter,
    }
  );
  const relNotFoundJson = (await relNotFoundRes.json()) as {
    result: {
      structuredContent: {
        found: boolean;
        outgoing_relations: unknown[];
        incoming_relations: unknown[];
      };
    };
  };
  assert.equal(relNotFoundJson.result.structuredContent.found, false);
  assert.deepEqual(
    relNotFoundJson.result.structuredContent.outgoing_relations,
    []
  );
  assert.deepEqual(
    relNotFoundJson.result.structuredContent.incoming_relations,
    []
  );

  // DB error sanitization on new tools
  const relDbErrRes = await handleMcpHttpPost(
    makeMcpRequest(
      JSON.stringify({
        jsonrpc: '2.0',
        id: 'rel-db-err-1',
        method: 'tools/call',
        params: {
          name: 'get_item_relations',
          arguments: { slug: 'vinhomes-grand-park' },
        },
      })
    ),
    {
      readers: {
        ...wave6Readers,
        getCachedItemRelations: async () => {
          throw new Error('PGRST501: relation "rate.item_relations" failed');
        },
      },
      rateLimiter: relationsMcpLimiter,
      auditUrlRateLimiter: relationsAuditLimiter,
    }
  );
  const relDbErrText = await relDbErrRes.text();
  assert.doesNotMatch(relDbErrText, /PGRST|rate\.item_relations/i);
  const relDbErrBody = JSON.parse(relDbErrText) as {
    result: {
      isError: boolean;
      structuredContent: { ok: boolean; tool: string; error: string };
    };
  };
  assert.equal(relDbErrBody.result.isError, true);
  assert.equal(relDbErrBody.result.structuredContent.ok, false);
  assert.equal(
    relDbErrBody.result.structuredContent.tool,
    'get_item_relations'
  );
  assert.doesNotMatch(
    relDbErrBody.result.structuredContent.error,
    /PGRST|item_relations/i
  );

  // 17. DOS/Rate#2182: get_bank_type_facets validation, happy path, empty fallback, and error sanitization
  const invalidBankFacetsArgsRes = await handleMcpHttpPost(
    makeMcpRequest(
      JSON.stringify({
        jsonrpc: '2.0',
        id: 'bank-facets-invalid-args',
        method: 'tools/call',
        params: {
          name: 'get_bank_type_facets',
          arguments: { unexpected: true },
        },
      })
    ),
    {
      readers: wave6Readers,
      rateLimiter: relationsMcpLimiter,
      auditUrlRateLimiter: relationsAuditLimiter,
    }
  );
  const invalidBankFacetsArgsJson = (await invalidBankFacetsArgsRes.json()) as {
    error?: { code: number };
  };
  assert.equal(invalidBankFacetsArgsJson.error?.code, -32602);

  const bankFacetsReaders: McpDataReaders = {
    ...wave6Readers,
    getCachedBankTypeFacets: async () => [
      { bank_type: 'state_owned', bank_count: 4 },
      { bank_type: 'joint_stock', bank_count: 14 },
      { bank_type: 'foreign', bank_count: 5 },
      { bank_type: 'digital_bank', bank_count: 3 },
    ],
  };
  const bankFacetsHappyRes = await handleMcpHttpPost(
    makeMcpRequest(
      JSON.stringify({
        jsonrpc: '2.0',
        id: 'bank-facets-happy',
        method: 'tools/call',
        params: {
          name: 'get_bank_type_facets',
          arguments: {},
        },
      })
    ),
    {
      readers: bankFacetsReaders,
      rateLimiter: relationsMcpLimiter,
      auditUrlRateLimiter: relationsAuditLimiter,
    }
  );
  const bankFacetsHappyJson = (await bankFacetsHappyRes.json()) as {
    result: {
      isError?: boolean;
      structuredContent: {
        ok: boolean;
        tool: string;
        category: string;
        facet_count: number;
        total_banks: number;
        canonical_citation_url: string;
        bank_types: Array<{
          bank_type: string;
          bank_count: number;
          label_en: string;
          label_vi: string;
        }>;
      };
    };
  };
  assert.equal(bankFacetsHappyJson.result.isError, undefined);
  assert.equal(bankFacetsHappyJson.result.structuredContent.ok, true);
  assert.equal(
    bankFacetsHappyJson.result.structuredContent.tool,
    'get_bank_type_facets'
  );
  assert.equal(bankFacetsHappyJson.result.structuredContent.category, 'banks');
  assert.equal(bankFacetsHappyJson.result.structuredContent.facet_count, 4);
  assert.equal(bankFacetsHappyJson.result.structuredContent.total_banks, 26);
  assert.equal(
    bankFacetsHappyJson.result.structuredContent.canonical_citation_url,
    'https://rate.vn/banks'
  );
  assert.deepEqual(
    bankFacetsHappyJson.result.structuredContent.bank_types.map(
      (b) => b.bank_type
    ),
    ['state_owned', 'joint_stock', 'foreign', 'digital_bank']
  );
  assert.equal(
    bankFacetsHappyJson.result.structuredContent.bank_types[3]?.label_vi,
    'Ngân hàng số'
  );

  // Empty / missing-RPC fallback degrades cleanly
  const bankFacetsEmptyRes = await handleMcpHttpPost(
    makeMcpRequest(
      JSON.stringify({
        jsonrpc: '2.0',
        id: 'bank-facets-empty',
        method: 'tools/call',
        params: {
          name: 'get_bank_type_facets',
          arguments: {},
        },
      })
    ),
    {
      readers: wave6Readers,
      rateLimiter: relationsMcpLimiter,
      auditUrlRateLimiter: relationsAuditLimiter,
    }
  );
  const bankFacetsEmptyJson = (await bankFacetsEmptyRes.json()) as {
    result: {
      isError?: boolean;
      structuredContent: {
        ok: boolean;
        facet_count: number;
        total_banks: number;
        bank_types: unknown[];
      };
    };
  };
  assert.equal(bankFacetsEmptyJson.result.isError, undefined);
  assert.equal(bankFacetsEmptyJson.result.structuredContent.ok, true);
  assert.equal(bankFacetsEmptyJson.result.structuredContent.facet_count, 0);
  assert.equal(bankFacetsEmptyJson.result.structuredContent.total_banks, 0);
  assert.deepEqual(bankFacetsEmptyJson.result.structuredContent.bank_types, []);

  // DB error sanitization on get_bank_type_facets
  const bankFacetsErrRes = await handleMcpHttpPost(
    makeMcpRequest(
      JSON.stringify({
        jsonrpc: '2.0',
        id: 'bank-facets-db-err',
        method: 'tools/call',
        params: {
          name: 'get_bank_type_facets',
          arguments: {},
        },
      })
    ),
    {
      readers: {
        ...wave6Readers,
        getCachedBankTypeFacets: async () => {
          throw new Error('PGRST502: rate.get_bank_type_facets failed');
        },
      },
      rateLimiter: relationsMcpLimiter,
      auditUrlRateLimiter: relationsAuditLimiter,
    }
  );
  const bankFacetsErrText = await bankFacetsErrRes.text();
  assert.doesNotMatch(bankFacetsErrText, /PGRST|rate\.get_bank_type_facets/i);
  const bankFacetsErrBody = JSON.parse(bankFacetsErrText) as {
    result: {
      isError: boolean;
      structuredContent: { ok: boolean; tool: string; error: string };
    };
  };
  assert.equal(bankFacetsErrBody.result.isError, true);
  assert.equal(bankFacetsErrBody.result.structuredContent.ok, false);
  assert.equal(
    bankFacetsErrBody.result.structuredContent.tool,
    'get_bank_type_facets'
  );
  assert.doesNotMatch(
    bankFacetsErrBody.result.structuredContent.error,
    /PGRST|get_bank_type_facets/i
  );

  // 17. DOS/Rate#2451: Additive localized display_name across MCP tools (vi, en, cs, missing/invalid fallback)
  for (const toolName of [
    'search_verified_catalog',
    'get_22_store_offers_and_price_truth',
    'compare_devices_by_use_case',
    'audit_listing_url',
    'get_genuine_deals',
    'optimize_combo_cart',
    'calculate_effective_price',
    'get_chain_branches',
    'get_item_relations',
  ] as const) {
    const def = MCP_TOOL_DEFINITIONS.find((t) => t.name === toolName);
    assert.ok(def, `Expected tool definition for ${toolName}`);
    const schema = def.inputSchema as {
      required?: string[];
      additionalProperties?: boolean;
      properties?: Record<string, { type?: string }>;
    };
    // DOS/Rate#4107: Exported JSON Schema omits additionalProperties for Gemini clients;
    // server-side Zod .strictObject() still enforces unknown-key rejection.
    assert.equal(
      Object.prototype.hasOwnProperty.call(schema, 'additionalProperties'),
      false
    );
    assert.equal(schema.properties?.locale?.type, 'string');
    assert.equal(
      schema.required?.includes('locale') ?? false,
      false,
      `${toolName} locale must remain optional for backwards compatibility`
    );
  }

  const tvSamsungProduct = makeProduct({
    id: '11111111-1111-4111-8111-000000002451',
    slug: 'samsung-qa65qn70h',
    name: 'Samsung QA65QN70H',
    brand: 'Samsung',
    model: 'QA65QN70H',
    min_price: 24_500_000,
    max_price: 27_990_000,
    screen_size_inch: 65,
    specifications: {
      category_slug: 'tvs',
      custom_fields: {
        panel_tech: 'Neo QLED',
        resolution: '4K',
        screen_size_inch: 65,
      },
    },
    metadata: { category_slug: 'tvs' },
    key_specs: {},
  });
  const tvLgProduct = makeProduct({
    id: '11111111-1111-4111-8111-000000002452',
    slug: 'lg-oled55c4psa',
    name: 'LG OLED55C4PSA',
    brand: 'LG',
    model: 'OLED55C4PSA',
    min_price: 29_500_000,
    max_price: 32_990_000,
    screen_size_inch: 55,
    specifications: {
      category_slug: 'tvs',
      custom_fields: {
        panel_tech: 'OLED',
        resolution: '4K',
        screen_size_inch: 55,
      },
    },
    metadata: { category_slug: 'tvs' },
    key_specs: {},
  });
  const tvSamsungOffers: MerchantOffer[] = [
    makeOffer({
      id: 'offer-tv-samsung-dmx',
      platform: 'dienmayxanh',
      title: 'Tivi Samsung Neo QLED QA65QN70H',
      price_current: 24_500_000,
      price_original: 29_990_000,
      url: 'https://www.dienmayxanh.com/tivi/samsung-qa65qn70h',
      merchant: {
        id: 'merchant-dmx-2451',
        name: 'Dien May Xanh',
        platform: 'dienmayxanh',
        is_official: true,
        rating_star: 4.9,
        follower_count: 100_000,
        location: 'Ho Chi Minh City',
        risk_score: 5,
        dosafe_risk_score: 5,
        review_risk_score: 8,
        review_risk_breakdown: { total_reviews: 25 },
      },
    }),
  ];
  const tvLgOffers: MerchantOffer[] = [
    makeOffer({
      id: 'offer-tv-lg-dmx',
      platform: 'dienmayxanh',
      title: 'Tivi LG OLED55C4PSA',
      price_current: 29_500_000,
      price_original: 34_990_000,
      url: 'https://www.dienmayxanh.com/tivi/lg-oled55c4psa',
      merchant: {
        id: 'merchant-dmx-2451',
        name: 'Dien May Xanh',
        platform: 'dienmayxanh',
        is_official: true,
        rating_star: 4.9,
        follower_count: 100_000,
        location: 'Ho Chi Minh City',
        risk_score: 5,
        dosafe_risk_score: 5,
        review_risk_score: 8,
        review_risk_breakdown: { total_reviews: 25 },
      },
    }),
  ];

  const baseDisplayReaders = createMockReaders();
  const displayNameReaders: McpDataReaders = {
    ...baseDisplayReaders,
    resolveCompareTokenTarget: async (rawToken) => {
      const lower = rawToken.trim().toLowerCase();
      if (lower === tvSamsungProduct.slug) {
        return {
          variantSlug: tvSamsungProduct.slug,
          itemId: 'item-tv-samsung',
        };
      }
      if (lower === tvLgProduct.slug) {
        return { variantSlug: tvLgProduct.slug, itemId: 'item-tv-lg' };
      }
      return baseDisplayReaders.resolveCompareTokenTarget!(rawToken);
    },
    getCachedMasterProducts: async () => [tvSamsungProduct, tvLgProduct],
    getCachedMasterProductBySlug: async (slug) => {
      if (slug === tvSamsungProduct.slug) return tvSamsungProduct;
      if (slug === tvLgProduct.slug) return tvLgProduct;
      return baseDisplayReaders.getCachedMasterProductBySlug(slug);
    },
    getCachedCompareMasterProducts: async () => [tvSamsungProduct, tvLgProduct],
    getCachedMasterProductOffers: async (masterId) => {
      if (masterId === tvSamsungProduct.id) return tvSamsungOffers;
      if (masterId === tvLgProduct.id) return tvLgOffers;
      return baseDisplayReaders.getCachedMasterProductOffers(masterId);
    },
    getCachedMerchantProfileById: async (merchantId) => ({
      id: merchantId,
      name: 'Dien May Xanh',
      platform: 'dienmayxanh',
      is_official: true,
      risk_score: 5,
      dosafe_risk_score: 5,
      review_risk_score: 8,
      review_risk_breakdown: { total_reviews: 25 },
      listings: [],
    }),
    getCachedInspectProductOrShopUrl:
      async (): Promise<UrlInspectionResult> => ({
        query: 'https://www.dienmayxanh.com/tivi/samsung-qa65qn70h',
        matchedType: 'product_listing',
        parsedUrl: parseEcommerceUrlOrQuery(
          'https://www.dienmayxanh.com/tivi/samsung-qa65qn70h'
        ),
        masterProduct: tvSamsungProduct,
        matchedOffer: tvSamsungOffers[0]!,
        allOffers: tvSamsungOffers,
        discountAnalysis: null,
        priceHistory: null,
        reviewSummary: null,
        merchantProfile: null,
        suggestions: [tvLgProduct],
      }),
    getCrossPlatformDealRadar:
      async (): Promise<CrossPlatformDealRadarResponse> => ({
        generatedAt: FIXED_NOW_ISO,
        categoryFilter: 'tvs',
        platformFilter: 'all',
        totalClustersAnalyzed: 2,
        totalOffersAnalyzed: 2,
        totalMerchantsAnalyzed: 1,
        genuineDeals: [
          {
            id: 'deal-tv-samsung',
            verdict: 'best_market_deal',
            verdictBadgeVi: 'Giá Tốt Nhất Hiện Có',
            productSlug: tvSamsungProduct.slug,
            productName: tvSamsungProduct.name,
            displayNames: {
              vi: 'Tivi Samsung Neo QLED 4K 65 inch QA65QN70H',
              en: 'Samsung Neo QLED 4K 65" TV QA65QN70H',
            },
            brand: 'Samsung',
            categorySlug: 'tvs',
            productHref: '/tvs/samsung-qa65qn70h',
            imageUrl: null,
            platform: 'dienmayxanh',
            merchantId: 'merchant-dmx-2451',
            merchantName: 'Dien May Xanh',
            isOfficialMall: true,
            merchantRiskScore: 5,
            offerUrl: 'https://www.dienmayxanh.com/tivi/samsung-qa65qn70h',
            priceCurrent: 24_500_000,
            priceOriginal: 29_990_000,
            marketMedianPrice: 27_000_000,
            marketMinPrice: 24_500_000,
            marketMaxPrice: 28_500_000,
            savingsVsMedianVnd: 2_500_000,
            savingsVsMedianPct: 9.3,
            marketOfferCount: 3,
            claimedDiscountPct: 18,
            fakeMarkupPct: 0,
            jreviewsScore10: 9.0,
            explanationVi: 'Below market median',
          },
        ],
        fakeSaleTraps: [],
        priceSpreadLeaders: [],
      }),
    getCachedItemRelations: async () => ({
      ...normalizeItemRelationsPayload({
        forward: [
          {
            id: 'rel-tv-brand',
            relation_type: 'made_by',
            role_label: null,
            phase_or_scope: null,
            is_primary: true,
            confidence: 0.99,
            source_url: null,
            item: {
              id: 'item-lg-oled',
              slug: tvLgProduct.slug,
              name: tvLgProduct.name,
              brand: 'LG',
              category_slug: 'tvs',
              category_name: 'TVs',
              entity_type: 'product',
              rating_score: 4.5,
              user_rating_weighted: 4.5,
              expert_rating: 9.0,
              authentic_review_count: 10,
            },
          },
        ],
        reverse: [],
        reverse_stats: [],
      }),
    }),
  };

  const displayMcpLimiter = new BoundedSlidingWindowRateLimiter({
    windowMs: 60_000,
    maxRequests: 200,
    maxBuckets: 50,
  });
  const displayAuditLimiter = new BoundedSlidingWindowRateLimiter({
    windowMs: 60_000,
    maxRequests: 100,
    maxBuckets: 50,
  });

  const expectedSamsungByLocale = {
    vi: 'Tivi Samsung Neo QLED 4K 65 inch QA65QN70H',
    en: 'Samsung Neo QLED 4K 65" TV QA65QN70H',
  } as const;
  const expectedLgByLocale = {
    vi: 'Tivi LG OLED 4K 55 inch OLED55C4PSA',
    en: 'LG OLED 4K 55" TV OLED55C4PSA',
  } as const;

  const callMcpDisplayTool = async (
    name: string,
    args: Record<string, unknown>
  ) => {
    const res = await handleMcpHttpPost(
      makeMcpRequest(
        JSON.stringify({
          jsonrpc: '2.0',
          id: `display-${name}-${String(args.locale ?? 'omitted')}`,
          method: 'tools/call',
          params: { name, arguments: args },
        })
      ),
      {
        readers: displayNameReaders,
        rateLimiter: displayMcpLimiter,
        auditUrlRateLimiter: displayAuditLimiter,
      }
    );
    assert.equal(res.status, 200);
    return (await res.json()) as {
      result: {
        isError?: boolean;
        structuredContent: Record<string, unknown>;
      };
    };
  };

  for (const [localeArg, expectedLoc] of [
    [undefined, 'vi'],
    ['vi', 'vi'],
    ['en', 'en'],
    ['cs', 'vi'],
    ['fr-FR', 'vi'],
  ] as const) {
    const withLocale = <T extends Record<string, unknown>>(base: T) =>
      localeArg === undefined ? base : { ...base, locale: localeArg };
    const expectedSamsung = expectedSamsungByLocale[expectedLoc];
    const expectedLg = expectedLgByLocale[expectedLoc];

    const searchBody = await callMcpDisplayTool(
      'search_verified_catalog',
      withLocale({ category: 'tvs' })
    );
    const searchItems = searchBody.result.structuredContent.items as Array<{
      name: string;
      display_name: string;
    }>;
    assert.equal(searchItems[0]?.name, 'Samsung QA65QN70H');
    assert.equal(searchItems[0]?.display_name, expectedSamsung);
    assert.equal(searchItems[1]?.name, 'LG OLED55C4PSA');
    assert.equal(searchItems[1]?.display_name, expectedLg);

    const offersBody = await callMcpDisplayTool(
      'get_22_store_offers_and_price_truth',
      withLocale({ slug: tvSamsungProduct.slug })
    );
    const offerProduct = offersBody.result.structuredContent.product as {
      name: string;
      display_name: string;
    };
    assert.equal(offerProduct.name, 'Samsung QA65QN70H');
    assert.equal(offerProduct.display_name, expectedSamsung);

    const compareBody = await callMcpDisplayTool(
      'compare_devices_by_use_case',
      withLocale({ slugs: [tvSamsungProduct.slug, tvLgProduct.slug] })
    );
    const comparedDevices = compareBody.result.structuredContent
      .devices as Array<{
      name: string;
      display_name: string;
    }>;
    assert.equal(comparedDevices[0]?.name, 'Samsung QA65QN70H');
    assert.equal(comparedDevices[0]?.display_name, expectedSamsung);
    assert.equal(comparedDevices[1]?.name, 'LG OLED55C4PSA');
    assert.equal(comparedDevices[1]?.display_name, expectedLg);

    const auditBody = await callMcpDisplayTool(
      'audit_listing_url',
      withLocale({
        url: 'https://www.dienmayxanh.com/tivi/samsung-qa65qn70h',
      })
    );
    const matchedProduct = auditBody.result.structuredContent
      .matched_product as {
      name: string;
      display_name: string;
    };
    const auditSuggestions = auditBody.result.structuredContent
      .suggestions as Array<{
      name: string;
      display_name: string;
    }>;
    assert.equal(matchedProduct.name, 'Samsung QA65QN70H');
    assert.equal(matchedProduct.display_name, expectedSamsung);
    assert.equal(auditSuggestions[0]?.name, 'LG OLED55C4PSA');
    assert.equal(auditSuggestions[0]?.display_name, expectedLg);

    const dealsBody = await callMcpDisplayTool(
      'get_genuine_deals',
      withLocale({ category: 'tvs' })
    );
    const mcpDeals = dealsBody.result.structuredContent.deals as Array<{
      product_name: string;
      display_name: string;
    }>;
    assert.equal(mcpDeals[0]?.product_name, 'Samsung QA65QN70H');
    assert.equal(mcpDeals[0]?.display_name, expectedSamsung);

    const comboBody = await callMcpDisplayTool(
      'optimize_combo_cart',
      withLocale({ items: [tvSamsungProduct.slug, tvLgProduct.slug] })
    );
    const comboSC = comboBody.result.structuredContent as {
      query: { locale: string };
      items: Array<{ name: string; display_name: string }>;
      single_store_best: {
        allocations: Array<{ item_name: string; display_name: string }>;
        store_groups: Array<{
          items: Array<{ item_name: string; display_name: string }>;
        }>;
      } | null;
      diagnostics: {
        item_diagnostics: Array<{ name: string; display_name: string }>;
      };
    };
    assert.equal(comboSC.query.locale, expectedLoc);
    assert.equal(comboSC.items[0]?.name, 'Samsung QA65QN70H');
    assert.equal(comboSC.items[0]?.display_name, expectedSamsung);
    assert.equal(comboSC.items[1]?.name, 'LG OLED55C4PSA');
    assert.equal(comboSC.items[1]?.display_name, expectedLg);
    assert.equal(
      comboSC.single_store_best?.allocations[0]?.item_name,
      'Samsung QA65QN70H'
    );
    assert.equal(
      comboSC.single_store_best?.allocations[0]?.display_name,
      expectedSamsung
    );
    assert.equal(
      comboSC.single_store_best?.store_groups[0]?.items[0]?.item_name,
      'Samsung QA65QN70H'
    );
    assert.equal(
      comboSC.single_store_best?.store_groups[0]?.items[0]?.display_name,
      expectedSamsung
    );
    assert.equal(
      comboSC.diagnostics.item_diagnostics[0]?.display_name,
      expectedSamsung
    );

    const effBody = await callMcpDisplayTool(
      'calculate_effective_price',
      withLocale({ slug: tvSamsungProduct.slug })
    );
    const effProduct = effBody.result.structuredContent.product as {
      name: string;
      display_name: string;
    };
    assert.equal(effProduct.name, 'Samsung QA65QN70H');
    assert.equal(effProduct.display_name, expectedSamsung);
  }

  // Verify get_item_relations attaches sanitized additive display_name too
  const tvRelEn = await callMcpDisplayTool('get_item_relations', {
    slug: tvSamsungProduct.slug,
    locale: 'en',
  });
  const tvRelItem = tvRelEn.result.structuredContent.item as {
    name: string;
    display_name: string;
  };
  assert.equal(tvRelItem.name, 'Samsung QA65QN70H');
  assert.equal(tvRelItem.display_name, expectedSamsungByLocale.en);

  // Verify sanitization caps display_name at 240 chars and strips control chars
  const noisyTv = makeProduct({
    id: '11111111-1111-4111-8111-000000002453',
    slug: 'noisy-tv-2451',
    name: `Samsung\u0007 ${'X'.repeat(300)}`,
    brand: 'Samsung',
    metadata: { category_slug: 'smartphones' },
  });
  const noisyRes = await handleMcpHttpPost(
    makeMcpRequest(
      JSON.stringify({
        jsonrpc: '2.0',
        id: 'display-sanitize-2451',
        method: 'tools/call',
        params: {
          name: 'get_22_store_offers_and_price_truth',
          arguments: { slug: noisyTv.slug, locale: 'en' },
        },
      })
    ),
    {
      readers: {
        ...displayNameReaders,
        resolveCompareTokenTarget: async () => ({
          variantSlug: noisyTv.slug,
          itemId: null,
        }),
        getCachedMasterProductBySlug: async () => noisyTv,
      },
      rateLimiter: displayMcpLimiter,
      auditUrlRateLimiter: displayAuditLimiter,
    }
  );
  const noisyJson = (await noisyRes.json()) as {
    result: {
      structuredContent: {
        product: { display_name: string };
      };
    };
  };
  assert.ok(
    noisyJson.result.structuredContent.product.display_name.length <= 240
  );
  assert.equal(
    /\p{Cc}/u.test(noisyJson.result.structuredContent.product.display_name),
    false
  );

  // 18. DOS/Rate#2510: Forward slug into sanitizeMcpDisplayName / formatProductDisplayTitle
  // in get_chain_branches, get_item_relations, and get_genuine_deals fallback so inch size
  // inferred from slug matches REST endpoints when raw name omits the model/inch token.
  const slugFallbackItemId = '25100000-0000-4000-8000-000000000001';
  const slugFallbackReaders: McpDataReaders = {
    ...displayNameReaders,
    getCachedCategorySlugById: async () => new Map([['cat-tvs-2510', 'tvs']]),
    resolvePublishedChainItemBySlug: async (slug) =>
      slug === 'samsung-qa65qn70h'
        ? {
            id: slugFallbackItemId,
            slug: 'samsung-qa65qn70h',
            name: 'Tivi Samsung Neo QLED',
            categorySlug: 'tvs' as unknown as 'chains',
          }
        : null,
    getCachedChainBranches: async () =>
      normalizeChainBranchesPayload({
        total: 1,
        filtered_total: 1,
        limit: 20,
        offset: 0,
        provinces: [{ code: 'ho-chi-minh', count: 1 }],
        districts: [{ code: 'quan-1', province_code: 'ho-chi-minh', count: 1 }],
        branches: [
          {
            item_id: '25100000-0000-4000-8000-000000000002',
            slug: 'lg-oled55c4psa',
            name: 'Tivi LG OLED',
            category_slug: 'tvs',
            thumbnail_url: null,
            rating_score: 4.6,
            user_rating_weighted: 4.6,
            authentic_review_count: 10,
            expert_rating: 8.8,
            expert_source_count: 2,
            address: '100 Dong Khoi, District 1',
            province_code: 'ho-chi-minh',
            district_code: 'quan-1',
            price_min: 29_500_000,
            price_max: 32_990_000,
            price_tier: null,
            price_unit: 'VND',
            opening_hours: '08:30-21:30',
            phone: null,
            star_rating: null,
          },
        ],
      }),
    getCachedItemBySlug: async (slug) =>
      slug === 'samsung-qa65qn70h'
        ? {
            id: slugFallbackItemId,
            item_key: 'tvs:samsung-qa65qn70h',
            slug: 'samsung-qa65qn70h',
            name: 'Tivi Samsung Neo QLED',
            brand: 'Samsung',
            model: '',
            category_id: 'cat-tvs-2510',
            default_variant_id: null,
            min_price: 24_500_000,
            max_price: 27_990_000,
            price_variant_count: 1,
            merchant_count: 2,
            listing_count: 2,
            unknown_variant_listing_count: 0,
            updated_at: FIXED_NOW_ISO,
          }
        : null,
    getCachedItemRelations: async () =>
      normalizeItemRelationsPayload({
        forward: [
          {
            id: 'rel-2510-fwd',
            relation_type: 'made_by',
            role_label: null,
            phase_or_scope: null,
            is_primary: true,
            confidence: 0.98,
            source_url: null,
            item: {
              id: '25100000-0000-4000-8000-000000000003',
              slug: 'lg-oled55c4psa',
              name: 'Tivi LG OLED',
              brand: 'LG',
              category_slug: 'tvs',
              category_name: 'TVs',
              entity_type: 'product',
              rating_score: 4.6,
              user_rating_weighted: 4.6,
              expert_rating: 9.0,
              authentic_review_count: 12,
            },
          },
        ],
        reverse: [
          {
            id: 'rel-2510-rev',
            relation_type: 'made_by',
            role_label: null,
            phase_or_scope: null,
            is_primary: false,
            confidence: 0.95,
            source_url: null,
            item: {
              id: '25100000-0000-4000-8000-000000000004',
              slug: 'sony-xr75x90l',
              name: 'Tivi Sony Bravia',
              brand: 'Sony',
              category_slug: 'tvs',
              category_name: 'TVs',
              entity_type: 'product',
              rating_score: 4.5,
              user_rating_weighted: 4.5,
              expert_rating: 8.6,
              authentic_review_count: 8,
              min_price: 35_000_000,
              max_price: 38_000_000,
            },
          },
        ],
        reverse_stats: [],
      }),
    getCrossPlatformDealRadar:
      async (): Promise<CrossPlatformDealRadarResponse> => ({
        generatedAt: FIXED_NOW_ISO,
        categoryFilter: 'tvs',
        platformFilter: 'all',
        totalClustersAnalyzed: 1,
        totalOffersAnalyzed: 1,
        totalMerchantsAnalyzed: 1,
        genuineDeals: [
          {
            id: 'deal-tv-2510',
            verdict: 'best_market_deal',
            verdictBadgeVi: 'Gia Tot Nhat Hien Co',
            productSlug: 'samsung-qa65qn70h',
            productName: 'Tivi Samsung Neo QLED',
            brand: 'Samsung',
            categorySlug: 'tvs',
            productHref: '/tvs/samsung-qa65qn70h',
            imageUrl: null,
            platform: 'dienmayxanh',
            merchantId: 'merchant-dmx-2510',
            merchantName: 'Dien May Xanh',
            isOfficialMall: true,
            merchantRiskScore: 5,
            offerUrl: 'https://www.dienmayxanh.com/tivi/samsung-qa65qn70h',
            priceCurrent: 24_500_000,
            priceOriginal: 29_990_000,
            marketMedianPrice: 27_000_000,
            marketMinPrice: 24_500_000,
            marketMaxPrice: 28_500_000,
            savingsVsMedianVnd: 2_500_000,
            savingsVsMedianPct: 9.3,
            marketOfferCount: 3,
            claimedDiscountPct: 18,
            fakeMarkupPct: 0,
            jreviewsScore10: 9.0,
            explanationVi: 'Below market median',
          },
        ],
        fakeSaleTraps: [],
        priceSpreadLeaders: [],
      }),
  };

  for (const loc of ['vi', 'en'] as const) {
    const chainBranchesRes = await handleMcpHttpPost(
      makeMcpRequest(
        JSON.stringify({
          jsonrpc: '2.0',
          id: `slug-chain-branches-${loc}`,
          method: 'tools/call',
          params: {
            name: 'get_chain_branches',
            arguments: { slug: 'samsung-qa65qn70h', locale: loc },
          },
        })
      ),
      {
        readers: slugFallbackReaders,
        rateLimiter: displayMcpLimiter,
        auditUrlRateLimiter: displayAuditLimiter,
      }
    );
    assert.equal(chainBranchesRes.status, 200);
    const chainBranchesBody = (await chainBranchesRes.json()) as {
      result: {
        isError?: boolean;
        structuredContent: {
          chain: { name: string; display_name: string };
          branches: Array<{ name: string; display_name: string }>;
        };
      };
    };
    assert.equal(chainBranchesBody.result.isError, undefined);
    const expectedChainDisplay = formatProductDisplayTitle(
      {
        slug: 'samsung-qa65qn70h',
        name: 'Tivi Samsung Neo QLED',
        category_slug: 'tvs',
      },
      loc,
      { categorySlug: 'tvs' }
    );
    const expectedBranchDisplay = formatProductDisplayTitle(
      {
        slug: 'lg-oled55c4psa',
        name: 'Tivi LG OLED',
        category_slug: 'tvs',
      },
      loc,
      { categorySlug: 'tvs' }
    );
    assert.equal(
      chainBranchesBody.result.structuredContent.chain.name,
      'Tivi Samsung Neo QLED'
    );
    assert.equal(
      chainBranchesBody.result.structuredContent.chain.display_name,
      expectedChainDisplay
    );
    assert.match(
      chainBranchesBody.result.structuredContent.chain.display_name,
      /65/
    );
    assert.equal(
      chainBranchesBody.result.structuredContent.branches[0]?.name,
      'Tivi LG OLED'
    );
    assert.equal(
      chainBranchesBody.result.structuredContent.branches[0]?.display_name,
      expectedBranchDisplay
    );
    assert.match(
      chainBranchesBody.result.structuredContent.branches[0]?.display_name ??
        '',
      /55/
    );

    const itemRelationsRes = await handleMcpHttpPost(
      makeMcpRequest(
        JSON.stringify({
          jsonrpc: '2.0',
          id: `slug-item-relations-${loc}`,
          method: 'tools/call',
          params: {
            name: 'get_item_relations',
            arguments: { slug: 'samsung-qa65qn70h', locale: loc },
          },
        })
      ),
      {
        readers: slugFallbackReaders,
        rateLimiter: displayMcpLimiter,
        auditUrlRateLimiter: displayAuditLimiter,
      }
    );
    assert.equal(itemRelationsRes.status, 200);
    const itemRelationsBody = (await itemRelationsRes.json()) as {
      result: {
        isError?: boolean;
        structuredContent: {
          item: { name: string; display_name: string };
          outgoing_relations: Array<{
            target: { name: string; display_name: string };
          }>;
          incoming_relations: Array<{
            source: { name: string; display_name: string };
          }>;
        };
      };
    };
    assert.equal(itemRelationsBody.result.isError, undefined);
    const expectedSummaryDisplay = formatProductDisplayTitle(
      {
        slug: 'samsung-qa65qn70h',
        name: 'Tivi Samsung Neo QLED',
        brand: 'Samsung',
        category_slug: 'tvs',
      },
      loc,
      { categorySlug: 'tvs' }
    );
    const expectedTargetDisplay = formatProductDisplayTitle(
      {
        slug: 'lg-oled55c4psa',
        name: 'Tivi LG OLED',
        brand: 'LG',
        category_slug: 'tvs',
      },
      loc,
      { categorySlug: 'tvs' }
    );
    const expectedSourceDisplay = formatProductDisplayTitle(
      {
        slug: 'sony-xr75x90l',
        name: 'Tivi Sony Bravia',
        brand: 'Sony',
        category_slug: 'tvs',
      },
      loc,
      { categorySlug: 'tvs' }
    );
    assert.equal(
      itemRelationsBody.result.structuredContent.item.display_name,
      expectedSummaryDisplay
    );
    assert.match(
      itemRelationsBody.result.structuredContent.item.display_name,
      /65/
    );
    assert.equal(
      itemRelationsBody.result.structuredContent.outgoing_relations[0]?.target
        .display_name,
      expectedTargetDisplay
    );
    assert.match(
      itemRelationsBody.result.structuredContent.outgoing_relations[0]?.target
        .display_name ?? '',
      /55/
    );
    assert.equal(
      itemRelationsBody.result.structuredContent.incoming_relations[0]?.source
        .display_name,
      expectedSourceDisplay
    );
    assert.match(
      itemRelationsBody.result.structuredContent.incoming_relations[0]?.source
        .display_name ?? '',
      /75/
    );

    const dealsFallbackRes = await handleMcpHttpPost(
      makeMcpRequest(
        JSON.stringify({
          jsonrpc: '2.0',
          id: `slug-deals-fallback-${loc}`,
          method: 'tools/call',
          params: {
            name: 'get_genuine_deals',
            arguments: { category: 'tvs', locale: loc },
          },
        })
      ),
      {
        readers: slugFallbackReaders,
        rateLimiter: displayMcpLimiter,
        auditUrlRateLimiter: displayAuditLimiter,
      }
    );
    assert.equal(dealsFallbackRes.status, 200);
    const dealsFallbackBody = (await dealsFallbackRes.json()) as {
      result: {
        isError?: boolean;
        structuredContent: {
          deals: Array<{ product_name: string; display_name: string }>;
        };
      };
    };
    assert.equal(dealsFallbackBody.result.isError, undefined);
    assert.equal(
      dealsFallbackBody.result.structuredContent.deals[0]?.display_name,
      expectedSummaryDisplay
    );
    assert.match(
      dealsFallbackBody.result.structuredContent.deals[0]?.display_name ?? '',
      /65/
    );
  }

  // DOS/Rate#3729: Explicit ## When to Use Rate & /businesses docs in /llms.txt
  const llmsTxtDoc = buildRateLlmsTxt();
  assert.ok(
    llmsTxtDoc.includes('## When to Use Rate'),
    '/llms.txt must include explicit ## When to Use Rate section'
  );
  const llmsUrls = new Set(
    Array.from(llmsTxtDoc.matchAll(/https:\/\/[^\s)>`]+/g), (m) => m[0])
  );
  assert.ok(
    llmsUrls.has('https://rate.vn/businesses'),
    '/llms.txt must link https://rate.vn/businesses'
  );
  assert.ok(
    llmsTxtDoc.includes('/businesses/{slug}'),
    '/llms.txt must document /businesses/{slug}'
  );
  assert.ok(
    llmsTxtDoc.includes('/api/v1/rate/businesses'),
    '/llms.txt must document /api/v1/rate/businesses'
  );
  assert.equal(
    /[\u2013\u2014]/.test(llmsTxtDoc),
    false,
    '/llms.txt must contain zero em-dashes or en-dashes'
  );

  // DOS/Rate#4107 & #6336: Gemini / OpenAPI 3.0 subset schema hygiene across all MCP tools
  // (boolean additionalProperties remains forbidden; object-valued map schemas are allowed
  // and recursively validated for dynamic dictionary fields like compare weights).
  const FORBIDDEN_GEMINI_SCHEMA_KEYS = new Set([
    '$schema',
    'exclusiveMinimum',
    'exclusiveMaximum',
    'propertyNames',
    'const',
    'oneOf',
    '$ref',
    '$defs',
    'default',
  ]);

  const assertGeminiCompatibleSchemaNode = (
    node: unknown,
    nodePath: string
  ): void => {
    if (Array.isArray(node)) {
      node.forEach((item, index) => {
        assertGeminiCompatibleSchemaNode(item, `${nodePath}[${index}]`);
      });
      return;
    }
    if (node === null || typeof node !== 'object') {
      return;
    }
    const record = node as Record<string, unknown>;
    for (const [key, value] of Object.entries(record)) {
      if (key === 'additionalProperties') {
        assert.ok(
          value !== null && typeof value === 'object' && !Array.isArray(value),
          `${nodePath}.additionalProperties must be a schema object (boolean values are forbidden for Gemini compatibility)`
        );
        assertGeminiCompatibleSchemaNode(
          value,
          `${nodePath}.additionalProperties`
        );
        continue;
      }
      assert.equal(
        FORBIDDEN_GEMINI_SCHEMA_KEYS.has(key),
        false,
        `${nodePath} must not contain forbidden JSON Schema key "${key}"`
      );
      if (
        (key === 'minimum' || key === 'maximum') &&
        typeof value === 'number'
      ) {
        assert.ok(
          Number.isFinite(value) &&
            !Object.is(value, -0) &&
            Math.abs(value) < Number.MAX_SAFE_INTEGER,
          `${nodePath}.${key} must not contain unsafe/sentinel bound (${value})`
        );
      }
      if (key === 'enum') {
        assert.equal(
          record.type,
          'string',
          `${nodePath}.enum is only allowed on type: "string" for strict Gemini Schema`
        );
        assert.ok(
          Array.isArray(value) &&
            value.every((entry) => typeof entry === 'string'),
          `${nodePath}.enum must contain only string values`
        );
      } else if (key === 'properties') {
        assert.ok(
          value !== null && typeof value === 'object' && !Array.isArray(value),
          `${nodePath}.properties must be a plain object`
        );
        for (const [propName, propSchema] of Object.entries(
          value as Record<string, unknown>
        )) {
          assertGeminiCompatibleSchemaNode(
            propSchema,
            `${nodePath}.properties.${propName}`
          );
        }
      } else if (key === 'required') {
        assert.ok(
          Array.isArray(value) &&
            value.every((entry) => typeof entry === 'string'),
          `${nodePath}.required must be a string array`
        );
      } else {
        assertGeminiCompatibleSchemaNode(value, `${nodePath}.${key}`);
      }
    }
    if (record.type === 'object') {
      assert.ok(
        record.properties !== null &&
          typeof record.properties === 'object' &&
          !Array.isArray(record.properties),
        `${nodePath} (type: object) must declare a properties object`
      );
    }
    if (record.type === 'array') {
      assert.ok(
        record.items !== null &&
          typeof record.items === 'object' &&
          !Array.isArray(record.items),
        `${nodePath} (type: array) must declare an items schema object`
      );
    }
  };

  assert.equal(MCP_TOOL_DEFINITIONS.length, 21);
  for (const tool of MCP_TOOL_DEFINITIONS) {
    assert.equal(
      tool.inputSchema.type,
      'object',
      `${tool.name} root inputSchema must have type: object`
    );
    assert.ok(
      tool.inputSchema.properties !== null &&
        typeof tool.inputSchema.properties === 'object' &&
        !Array.isArray(tool.inputSchema.properties),
      `${tool.name} root inputSchema must have a properties object`
    );
    assertGeminiCompatibleSchemaNode(tool.inputSchema, tool.name);
  }

  // Spot-check key sanitized properties on real MCP tools
  const searchCatalogProps = (
    MCP_TOOL_DEFINITIONS.find((t) => t.name === 'search_verified_catalog')!
      .inputSchema as { properties: Record<string, Record<string, unknown>> }
  ).properties;
  assert.equal(searchCatalogProps.minPriceVnd?.type, 'number');
  assert.equal(searchCatalogProps.minPriceVnd?.minimum, 0);
  assert.equal(searchCatalogProps.minPriceVnd?.maximum, 1_000_000_000);
  assert.equal(
    'exclusiveMinimum' in (searchCatalogProps.minPriceVnd ?? {}),
    false
  );
  assert.equal('default' in (searchCatalogProps.category ?? {}), false);

  const calcPriceProps = (
    MCP_TOOL_DEFINITIONS.find((t) => t.name === 'calculate_effective_price')!
      .inputSchema as { properties: Record<string, Record<string, unknown>> }
  ).properties;
  assert.equal(calcPriceProps.discountMaxCapVnd?.type, 'integer');
  assert.equal(calcPriceProps.discountMaxCapVnd?.minimum, 0);
  assert.equal(calcPriceProps.discountMaxCapVnd?.maximum, 1_000_000_000);
  assert.equal('anyOf' in (calcPriceProps.discountMaxCapVnd ?? {}), false);
  assert.ok(
    typeof calcPriceProps.discountMaxCapVnd?.description === 'string' &&
      calcPriceProps.discountMaxCapVnd.description.length > 0
  );
  assert.deepEqual(calcPriceProps.installmentTerm?.anyOf, [
    { type: 'string', enum: ['cash'] },
    { type: 'integer', minimum: 3, maximum: 12 },
  ]);
  assert.equal('default' in (calcPriceProps.installmentTerm ?? {}), false);

  const compareProps = (
    MCP_TOOL_DEFINITIONS.find((t) => t.name === 'compare_devices_by_use_case')!
      .inputSchema as { properties: Record<string, Record<string, unknown>> }
  ).properties;
  assert.equal(compareProps.weights?.type, 'object');
  assert.deepEqual(compareProps.weights?.properties, {});
  assert.equal(compareProps.weights?.maxProperties, 16);
  assert.deepEqual(compareProps.weights?.additionalProperties, {
    type: 'number',
    minimum: 0,
    maximum: 100,
    description: 'Relative weight (0 to 100) for the criterion key.',
  });
  assert.match(
    String(compareProps.weights?.description ?? ''),
    /category_criteria_keys/
  );

  // Direct unit coverage for sanitizeMcpInputJsonSchema edge cases
  const sparseRequired = new Array<string>(100_000);
  sparseRequired[0] = 'intExclusive';
  sparseRequired[1] = 'intExclusive';
  sparseRequired[2] = '__proto__';
  sparseRequired[3] = 'constructor';
  sparseRequired[4] = 'constField';

  const syntheticSanitized = sanitizeMcpInputJsonSchema({
    $schema: 'https://json-schema.org/draft/2020-12/schema',
    $defs: { Unused: { type: 'string' } },
    type: 'object',
    additionalProperties: false,
    propertyNames: { minLength: 1 },
    required: sparseRequired,
    properties: {
      intExclusive: {
        type: 'integer',
        exclusiveMinimum: 0,
        exclusiveMaximum: 10,
        default: 5,
      },
      intFractionalExclusive: {
        type: 'integer',
        exclusiveMinimum: 2.3,
        exclusiveMaximum: 10.5,
      },
      numExclusive: {
        type: 'number',
        exclusiveMinimum: -0,
        exclusiveMaximum: 5.5,
      },
      safeIntBounds: {
        type: 'integer',
        minimum: Number.MIN_SAFE_INTEGER,
        maximum: Number.MAX_SAFE_INTEGER,
      },
      sentinelExclusiveBounds: {
        type: 'integer',
        exclusiveMinimum: Number.MIN_SAFE_INTEGER,
        exclusiveMaximum: Number.MAX_SAFE_INTEGER,
      },
      outerSentinelAnyOf: {
        minimum: Number.MIN_SAFE_INTEGER,
        anyOf: [{ type: 'integer', minimum: 1 }, { type: 'null' }],
      },
      constField: {
        type: 'string',
        const: 'fixed_token',
      },
      numericConstUnion: {
        oneOf: [
          { type: 'number', const: 3 },
          { type: 'number', const: 6 },
          { type: 'number', const: 12 },
        ],
      },
      numericEnumField: {
        type: 'number',
        enum: [1.5, 2.5, 5],
      },
      nullableAnyOf: {
        description: 'Nullable integer',
        anyOf: [{ type: 'integer', exclusiveMinimum: 0 }, { type: ['null'] }],
      },
      nullableTypeArray: {
        type: ['string', 'string', 'null'],
        minLength: 1,
      },
      oneOfLiterals: {
        oneOf: [
          { type: 'string', const: 'alpha' },
          { type: 'string', const: 'beta' },
        ],
      },
      bareObject: {
        type: 'object',
        $ref: '#/$defs/Unused',
      },
      bareArray: {
        type: 'array',
      },
    },
  }) as {
    required?: string[];
    properties: Record<string, Record<string, unknown>>;
  };
  assertGeminiCompatibleSchemaNode(syntheticSanitized, 'synthetic');
  assert.deepEqual(syntheticSanitized.required, ['intExclusive', 'constField']);
  assert.equal(syntheticSanitized.properties.intExclusive?.minimum, 1);
  assert.equal(syntheticSanitized.properties.intExclusive?.maximum, 9);
  assert.equal(
    'default' in (syntheticSanitized.properties.intExclusive ?? {}),
    false
  );
  assert.equal(
    syntheticSanitized.properties.intFractionalExclusive?.minimum,
    3
  );
  assert.equal(
    syntheticSanitized.properties.intFractionalExclusive?.maximum,
    10
  );
  assert.equal(
    Object.is(syntheticSanitized.properties.numExclusive?.minimum, 0),
    true
  );
  assert.equal(syntheticSanitized.properties.numExclusive?.maximum, 5.5);
  assert.equal(
    'minimum' in (syntheticSanitized.properties.safeIntBounds ?? {}),
    false
  );
  assert.equal(
    'maximum' in (syntheticSanitized.properties.safeIntBounds ?? {}),
    false
  );
  assert.equal(
    'minimum' in (syntheticSanitized.properties.sentinelExclusiveBounds ?? {}),
    false
  );
  assert.equal(
    'maximum' in (syntheticSanitized.properties.sentinelExclusiveBounds ?? {}),
    false
  );
  assert.equal(
    syntheticSanitized.properties.outerSentinelAnyOf?.type,
    'integer'
  );
  assert.equal(syntheticSanitized.properties.outerSentinelAnyOf?.minimum, 1);
  assert.deepEqual(syntheticSanitized.properties.constField?.enum, [
    'fixed_token',
  ]);
  assert.equal(
    syntheticSanitized.properties.numericConstUnion?.type,
    'integer'
  );
  assert.equal(syntheticSanitized.properties.numericConstUnion?.minimum, 3);
  assert.equal(syntheticSanitized.properties.numericConstUnion?.maximum, 12);
  assert.equal(
    'enum' in (syntheticSanitized.properties.numericConstUnion ?? {}),
    false
  );
  assert.equal(syntheticSanitized.properties.numericEnumField?.type, 'number');
  assert.equal(syntheticSanitized.properties.numericEnumField?.minimum, 1.5);
  assert.equal(syntheticSanitized.properties.numericEnumField?.maximum, 5);
  assert.equal(
    'enum' in (syntheticSanitized.properties.numericEnumField ?? {}),
    false
  );
  assert.equal(syntheticSanitized.properties.nullableAnyOf?.type, 'integer');
  assert.equal(syntheticSanitized.properties.nullableAnyOf?.minimum, 1);
  assert.equal(
    syntheticSanitized.properties.nullableAnyOf?.description,
    'Nullable integer'
  );
  assert.equal(syntheticSanitized.properties.nullableTypeArray?.type, 'string');
  assert.equal(syntheticSanitized.properties.oneOfLiterals?.type, 'string');
  assert.deepEqual(syntheticSanitized.properties.oneOfLiterals?.enum, [
    'alpha',
    'beta',
  ]);
  assert.deepEqual(syntheticSanitized.properties.bareObject?.properties, {});
  assert.deepEqual(syntheticSanitized.properties.bareArray?.items, {});

  // Verify server-side Zod .strictObject() validation still rejects unknown keys
  // and strict positive-number violations even after JSON Schema sanitization.
  const strictValidationLimiter = new BoundedSlidingWindowRateLimiter({
    windowMs: 60_000,
    maxRequests: 100,
    maxBuckets: 50,
  });
  const unknownKeyRes = await handleMcpHttpPost(
    makeMcpRequest(
      JSON.stringify({
        jsonrpc: '2.0',
        id: 'strict-unknown-key-4107',
        method: 'tools/call',
        params: {
          name: 'search_verified_catalog',
          arguments: { category: 'smartphones', unknownExtraParam: 'nope' },
        },
      })
    ),
    {
      readers,
      rateLimiter: strictValidationLimiter,
      auditUrlRateLimiter: strictValidationLimiter,
    }
  );
  assert.equal(unknownKeyRes.status, 200);
  const unknownKeyJson = (await unknownKeyRes.json()) as {
    error?: { code: number; message: string };
  };
  assert.equal(unknownKeyJson.error?.code, -32602);

  const nestedUnknownKeyRes = await handleMcpHttpPost(
    makeMcpRequest(
      JSON.stringify({
        jsonrpc: '2.0',
        id: 'strict-nested-unknown-key-4107',
        method: 'tools/call',
        params: {
          name: 'compare_devices_by_use_case',
          arguments: {
            slugs: [iphoneProduct.slug, galaxyProduct.slug],
            weights: { performance: 50, unexpectedAxis: 10 },
          },
        },
      })
    ),
    {
      readers,
      rateLimiter: strictValidationLimiter,
      auditUrlRateLimiter: strictValidationLimiter,
    }
  );
  assert.equal(nestedUnknownKeyRes.status, 200);
  const nestedUnknownKeyJson = (await nestedUnknownKeyRes.json()) as {
    error?: { code: number; message: string };
  };
  assert.equal(nestedUnknownKeyJson.error?.code, -32602);

  const nonPositivePriceRes = await handleMcpHttpPost(
    makeMcpRequest(
      JSON.stringify({
        jsonrpc: '2.0',
        id: 'strict-positive-price-4107',
        method: 'tools/call',
        params: {
          name: 'search_verified_catalog',
          arguments: { category: 'smartphones', minPriceVnd: 0 },
        },
      })
    ),
    {
      readers,
      rateLimiter: strictValidationLimiter,
      auditUrlRateLimiter: strictValidationLimiter,
    }
  );
  assert.equal(nonPositivePriceRes.status, 200);
  const nonPositivePriceJson = (await nonPositivePriceRes.json()) as {
    error?: { code: number; message: string };
  };
  assert.equal(nonPositivePriceJson.error?.code, -32602);

  // =========================================================================
  // 20. DOS/Rate#4555: TDQS v1.2 Grade A+ tool metadata, 100% recursive
  //     parameter description coverage, and MCP 2025-06-18 outputSchema parity
  // =========================================================================
  const allToolNameSet = new Set<string>(
    MCP_TOOL_DEFINITIONS.map((t) => t.name)
  );
  const orderingAntiPatternRe =
    /\b(?:always|must|first)\s+call\s+[a-z0-9_]+\s+(?:first|before)\b|\bcall\s+[a-z0-9_]+\s+first\b/i;
  const tenScaleForbiddenRe =
    /(?<![\w/.,-])\d+(?:[.,]\d+)?\s?\/\s?10(?:\.0)?(?![\w/])|\bout of 10\b|\bthang (?:điểm )?10\b|\b10[- ]point\b/i;

  const assertFullParameterDescriptions = (
    node: unknown,
    nodePath: string,
    isRootObject: boolean
  ): number => {
    assert.ok(
      node !== null && typeof node === 'object' && !Array.isArray(node),
      `${nodePath} must be a JSON Schema object`
    );
    const rec = node as Record<string, unknown>;
    let checked = 0;

    if (!isRootObject) {
      assert.equal(
        typeof rec.description,
        'string',
        `${nodePath} must have a non-empty string description`
      );
      const desc = (rec.description as string).trim();
      assert.ok(
        desc.length >= 12,
        `${nodePath} description is too short (${desc.length} chars): "${desc}"`
      );
      assert.equal(
        /[\u2013\u2014]/.test(desc),
        false,
        `${nodePath} description must contain zero em/en-dashes`
      );
      assert.equal(
        tenScaleForbiddenRe.test(desc),
        false,
        `${nodePath} description must not reference 10-point ratings`
      );
      checked += 1;
    }

    if (
      rec.properties !== null &&
      typeof rec.properties === 'object' &&
      !Array.isArray(rec.properties)
    ) {
      for (const [propName, propSchema] of Object.entries(
        rec.properties as Record<string, unknown>
      )) {
        checked += assertFullParameterDescriptions(
          propSchema,
          `${nodePath}.properties.${propName}`,
          false
        );
      }
    }

    if (
      rec.items !== null &&
      typeof rec.items === 'object' &&
      !Array.isArray(rec.items)
    ) {
      checked += assertFullParameterDescriptions(
        rec.items,
        `${nodePath}.items`,
        false
      );
    }

    return checked;
  };

  const matchesOutputSchemaType = (
    value: unknown,
    expectedType: unknown
  ): boolean => {
    const allowed = Array.isArray(expectedType)
      ? expectedType
      : typeof expectedType === 'string'
        ? [expectedType]
        : [];
    if (allowed.length === 0) return true;
    for (const kind of allowed) {
      if (kind === 'null' && value === null) return true;
      if (kind === 'string' && typeof value === 'string') return true;
      if (kind === 'boolean' && typeof value === 'boolean') return true;
      if (
        kind === 'integer' &&
        typeof value === 'number' &&
        Number.isInteger(value)
      ) {
        return true;
      }
      if (
        kind === 'number' &&
        typeof value === 'number' &&
        Number.isFinite(value)
      ) {
        return true;
      }
      if (kind === 'array' && Array.isArray(value)) return true;
      if (
        kind === 'object' &&
        value !== null &&
        typeof value === 'object' &&
        !Array.isArray(value)
      ) {
        return true;
      }
    }
    return false;
  };

  const assertPayloadMatchesOutputSchema = (
    toolName: string,
    payload: Record<string, unknown>
  ) => {
    const toolDef = MCP_TOOL_DEFINITIONS.find((t) => t.name === toolName);
    assert.ok(toolDef, `Missing MCP tool definition for ${toolName}`);
    const schema = toolDef.outputSchema as {
      type: string;
      properties: Record<string, { type?: string | string[] }>;
      required?: string[];
    };
    assert.equal(schema.type, 'object');
    for (const reqKey of schema.required ?? []) {
      assert.ok(
        Object.prototype.hasOwnProperty.call(payload, reqKey),
        `${toolName} structuredContent missing required outputSchema field "${reqKey}"`
      );
    }
    for (const [key, val] of Object.entries(payload)) {
      const propSchema = schema.properties[key];
      assert.ok(
        propSchema,
        `${toolName} structuredContent emitted undocumented top-level key "${key}"`
      );
      assert.equal(
        matchesOutputSchemaType(val, propSchema.type),
        true,
        `${toolName} structuredContent.${key} (${typeof val}) violates outputSchema type ${JSON.stringify(propSchema.type)}`
      );
    }
  };

  let totalDescribedSchemaNodes = 0;
  for (const tool of MCP_TOOL_DEFINITIONS) {
    assert.ok(
      typeof tool.title === 'string' &&
        tool.title.trim().length >= 10 &&
        tool.title !== tool.name,
      `${tool.name} must have a meaningful title distinct from snake_case name`
    );
    assert.equal(
      tool.title,
      tool.annotations.title,
      `${tool.name} title must match annotations.title`
    );
    assert.equal(
      /[\u2013\u2014]/.test(`${tool.title} ${tool.description}`),
      false,
      `${tool.name} title/description must contain zero em/en-dashes`
    );
    assert.equal(
      tenScaleForbiddenRe.test(`${tool.title} ${tool.description}`),
      false,
      `${tool.name} title/description must never reference 10-point ratings`
    );
    assert.ok(
      tool.description.length >= 250 && tool.description.length <= 650,
      `${tool.name} description should stay crisp and structured (250..650 chars), got ${tool.description.length}`
    );
    assert.match(
      tool.description,
      /\bUse\b.*\bdo not use\b/i,
      `${tool.name} must state both when to use and when not to use`
    );
    const mentionedSiblings = [...allToolNameSet].filter(
      (candidate) =>
        candidate !== tool.name && tool.description.includes(candidate)
    );
    assert.ok(
      mentionedSiblings.length >= 2,
      `${tool.name} must disambiguate against at least 2 exact sibling tools, found ${mentionedSiblings.length}`
    );
    assert.equal(
      orderingAntiPatternRe.test(tool.description),
      false,
      `${tool.name} must not contain TDQS ordering anti-patterns`
    );

    // 100% recursive parameter description coverage (including nested objects & array items)
    totalDescribedSchemaNodes += assertFullParameterDescriptions(
      tool.inputSchema,
      `${tool.name}.inputSchema`,
      true
    );

    // MCP 2025-06-18 outputSchema structure & property descriptions
    const outSchema = tool.outputSchema as {
      type?: unknown;
      properties?: Record<string, Record<string, unknown>>;
      required?: unknown;
    };
    assert.equal(
      outSchema.type,
      'object',
      `${tool.name} outputSchema must be an object`
    );
    assert.ok(
      outSchema.properties &&
        typeof outSchema.properties === 'object' &&
        Object.keys(outSchema.properties).length >= 5,
      `${tool.name} outputSchema must declare documented top-level properties`
    );
    assert.deepEqual(outSchema.required, [
      'ok',
      'canonical_citation_url',
      'observed_at',
    ]);
    for (const [outProp, outPropSchema] of Object.entries(
      outSchema.properties
    )) {
      assert.ok(
        typeof outPropSchema.description === 'string' &&
          outPropSchema.description.trim().length >= 8,
        `${tool.name}.outputSchema.properties.${outProp} must have a non-empty description`
      );
      assert.equal(
        /[\u2013\u2014]/.test(outPropSchema.description as string),
        false,
        `${tool.name}.outputSchema.properties.${outProp} must have zero em/en-dashes`
      );
      assert.equal(
        tenScaleForbiddenRe.test(outPropSchema.description as string),
        false,
        `${tool.name}.outputSchema.properties.${outProp} must not reference 10-point ratings`
      );
    }
  }

  // DOS/Rate#6336: compare_devices_by_use_case.weights is published as a compact
  // numeric map (0..100, maxProperties: 16) pointing to category_criteria_keys
  // rather than expanding 86 near-identical nested properties into tools/list.
  const compareWeightsProps = (compareProps.weights?.properties ??
    {}) as Record<string, { description?: string }>;
  assert.equal(
    Object.keys(compareWeightsProps).length,
    0,
    'compare_devices_by_use_case.weights must stay a compact map without expanded criterion keys'
  );
  assert.ok(
    totalDescribedSchemaNodes >= 90,
    `expected >= 90 described inputSchema nodes across all 21 tools, got ${totalDescribedSchemaNodes}`
  );

  // Runtime structuredContent <-> outputSchema conformance on success AND isError: true
  const outputSchemaLimiter = new BoundedSlidingWindowRateLimiter({
    windowMs: 60_000,
    maxRequests: 100,
    maxBuckets: 50,
  });
  const runtimeChecks: Array<{
    name: string;
    args: Record<string, unknown>;
    expectError?: boolean;
  }> = [
    {
      name: 'search_verified_catalog',
      args: { category: 'smartphones', limit: 2 },
    },
    {
      name: 'get_22_store_offers_and_price_truth',
      args: { slug: iphoneProduct.slug },
    },
    {
      name: 'get_22_store_offers_and_price_truth',
      args: { slug: 'nonexistent-slug-4555' },
      expectError: true,
    },
    {
      name: 'compare_devices_by_use_case',
      args: { slugs: [iphoneProduct.slug, galaxyProduct.slug] },
    },
    {
      name: 'compare_devices_by_use_case',
      args: { slugs: ['missing-a-4555', 'missing-b-4555'] },
      expectError: true,
    },
    {
      name: 'audit_listing_url',
      args: { url: 'https://cellphones.com.vn/iphone-16-pro-max.html' },
    },
    { name: 'get_genuine_deals', args: { category: 'smartphones', limit: 2 } },
    {
      name: 'optimize_combo_cart',
      args: { items: [iphoneProduct.slug, galaxyProduct.slug] },
    },
    {
      name: 'calculate_effective_price',
      args: { slug: iphoneProduct.slug },
    },
    {
      name: 'calculate_effective_price',
      args: { slug: 'nonexistent-slug-4555' },
      expectError: true,
    },
    { name: 'get_chain_branches', args: { slug: 'highlands-coffee' } },
    { name: 'get_place_location_facets', args: { category: 'cafes' } },
    { name: 'get_item_relations', args: { slug: iphoneProduct.slug } },
    { name: 'get_bank_type_facets', args: {} },
    { name: 'search_verified_businesses', args: { limit: 2 } },
    { name: 'get_business_profile', args: { slug: 'fpt-retail' } },
    {
      name: 'get_merchant_trust_profile',
      args: { slug: 'cellphones-official' },
    },
    {
      name: 'get_category_leaderboard',
      args: { category: 'smartphones', limit: 2 },
    },
    { name: 'get_reviewer_profile', args: { slug: 'dxomark' } },
    {
      name: 'get_price_history_summary',
      args: { slug: iphoneProduct.slug, days: 30 },
    },
    {
      name: 'get_price_history_summary',
      args: { slug: 'nonexistent-slug-4555', days: 30 },
      expectError: true,
    },
    {
      name: 'get_item_review_highlights',
      args: { slug: iphoneProduct.slug, limit: 3 },
    },
    {
      name: 'get_item_review_highlights',
      args: { slug: 'nonexistent-slug-4555', limit: 3 },
      expectError: true,
    },
    {
      name: 'verify_product_origin',
      args: { code: iphoneProduct.slug },
    },
    {
      name: 'verify_product_origin',
      args: { code: 'IMEI: 356938035643809' },
      expectError: true,
    },
    {
      name: 'advise_buy_or_wait',
      args: { slug: iphoneProduct.slug, locale: 'en' },
    },
    {
      name: 'advise_buy_or_wait',
      args: { slug: 'nonexistent-slug-5963', locale: 'en' },
      expectError: true,
    },
  ];

  const outputSchemaReaders: McpDataReaders = {
    ...readers,
    getProductOriginProfile: async () => ({
      identifiers: [],
      certifications: [],
      attestation: null,
      originProfile: null,
      schemaReady: true,
    }),
  };

  for (const check of runtimeChecks) {
    const res = await handleMcpHttpPost(
      makeMcpRequest(
        JSON.stringify({
          jsonrpc: '2.0',
          id: `output-schema-${check.name}-${check.expectError ? 'err' : 'ok'}`,
          method: 'tools/call',
          params: { name: check.name, arguments: check.args },
        })
      ),
      {
        readers: outputSchemaReaders,
        rateLimiter: outputSchemaLimiter,
        auditUrlRateLimiter: outputSchemaLimiter,
      }
    );
    assert.equal(res.status, 200);
    const body = (await res.json()) as {
      result: {
        isError?: boolean;
        content: Array<{ type: string; text: string }>;
        structuredContent: Record<string, unknown>;
      };
    };
    assert.ok(body.result, `${check.name} must return a JSON-RPC result`);
    assert.equal(
      Boolean(body.result.isError),
      Boolean(check.expectError),
      `${check.name} isError mismatch`
    );
    assert.ok(
      Array.isArray(body.result.content) && body.result.content.length >= 1,
      `${check.name} must include backward-compatible text content`
    );
    assert.deepEqual(
      JSON.parse(body.result.content[0]!.text),
      body.result.structuredContent,
      `${check.name} text content must equal structuredContent`
    );
    assertPayloadMatchesOutputSchema(check.name, body.result.structuredContent);
  }

  // =========================================================================
  // 21. DOS/Rate#6336: Compact compare weights map & tools/list size budget
  // =========================================================================
  const compactListRes = await handleMcpHttpPost(
    makeMcpRequest(
      JSON.stringify({
        jsonrpc: '2.0',
        id: 'tools-list-budget-6336',
        method: 'tools/list',
      })
    ),
    {
      readers,
      rateLimiter: outputSchemaLimiter,
      auditUrlRateLimiter: outputSchemaLimiter,
    }
  );
  assert.equal(compactListRes.status, 200);
  const compactListJson = (await compactListRes.json()) as {
    result: {
      tools: Array<{
        name: string;
        description: string;
        inputSchema: Record<string, unknown>;
      }>;
    };
  };
  const compareToolListed = compactListJson.result.tools.find(
    (t) => t.name === 'compare_devices_by_use_case'
  )!;
  const compareInputSchemaChars = JSON.stringify(
    compareToolListed.inputSchema
  ).length;
  assert.ok(
    compareInputSchemaChars < 3_000,
    `compare_devices_by_use_case inputSchema must be < 3,000 chars, got ${compareInputSchemaChars}`
  );
  const totalDescAndInputChars = compactListJson.result.tools.reduce(
    (sum, t) =>
      sum + t.description.length + JSON.stringify(t.inputSchema).length,
    0
  );
  assert.ok(
    totalDescAndInputChars <= 40_000,
    `total tools/list descriptions + inputSchemas must stay <= 40,000 chars, got ${totalDescAndInputChars}`
  );

  // sanitizeMcpInputJsonSchema strips boolean additionalProperties while keeping
  // and recursively sanitizing object-valued map schemas.
  const sanitizedMapSchema = sanitizeMcpInputJsonSchema({
    type: 'object',
    additionalProperties: false,
    properties: {
      allowTrue: { type: 'object', additionalProperties: true },
      weights: {
        type: 'object',
        maxProperties: 16,
        additionalProperties: {
          $schema: 'https://json-schema.org/draft/2020-12/schema',
          type: 'number',
          exclusiveMinimum: 0,
          maximum: 100,
          default: 10,
        },
      },
    },
  }) as {
    additionalProperties?: unknown;
    properties: {
      allowTrue: { additionalProperties?: unknown };
      weights: {
        maxProperties?: number;
        additionalProperties?: Record<string, unknown>;
      };
    };
  };
  assert.equal('additionalProperties' in sanitizedMapSchema, false);
  assert.equal(
    'additionalProperties' in sanitizedMapSchema.properties.allowTrue,
    false
  );
  assert.equal(sanitizedMapSchema.properties.weights.maxProperties, 16);
  assert.deepEqual(sanitizedMapSchema.properties.weights.additionalProperties, {
    type: 'number',
    minimum: 0,
    maximum: 100,
  });

  // Server-side validation still enforces range, type, maxProperties, and unsafe keys.
  const validWeightKeyList = [
    'display',
    'performance',
    'camera',
    'battery',
    'value',
    'design',
    'software',
    'sound',
    'anc',
    'comfort',
    'calls',
    'cooling',
    'energy_efficiency',
    'durability',
    'noise',
    'price',
    'screen',
  ] as const;
  const sixteenValidWeights = Object.fromEntries(
    validWeightKeyList.slice(0, 16).map((k) => [k, 10])
  );
  const seventeenValidWeights = Object.fromEntries(
    validWeightKeyList.map((k) => [k, 10])
  );
  const sixteenKeysRes = await handleMcpHttpPost(
    makeMcpRequest(
      JSON.stringify({
        jsonrpc: '2.0',
        id: 'weights-exactly-16-keys-6336',
        method: 'tools/call',
        params: {
          name: 'compare_devices_by_use_case',
          arguments: {
            slugs: [iphoneProduct.slug, galaxyProduct.slug],
            weights: sixteenValidWeights,
          },
        },
      })
    ),
    {
      readers,
      rateLimiter: outputSchemaLimiter,
      auditUrlRateLimiter: outputSchemaLimiter,
    }
  );
  assert.equal(sixteenKeysRes.status, 200);
  const sixteenKeysJson = (await sixteenKeysRes.json()) as {
    result?: { structuredContent?: { ok?: boolean } };
  };
  assert.equal(sixteenKeysJson.result?.structuredContent?.ok, true);

  for (const [
    caseId,
    rawWeightsJson,
    expectedStatus,
    expectedCode,
    expectedMsgRe,
  ] of [
    [
      'weights-too-many-keys-6336',
      JSON.stringify(seventeenValidWeights),
      200,
      -32602,
      /at most 16 custom weight keys/,
    ],
    [
      'weights-out-of-range-high-6336',
      '{"performance":101}',
      200,
      -32602,
      undefined,
    ],
    [
      'weights-out-of-range-low-6336',
      '{"performance":-1}',
      200,
      -32602,
      undefined,
    ],
    ['weights-non-number-6336', '{"performance":"50"}', 200, -32602, undefined],
    [
      'weights-unsafe-constructor-6336',
      '{"constructor":50}',
      400,
      -32600,
      undefined,
    ],
    [
      'weights-unsafe-prototype-6336',
      '{"prototype":50}',
      400,
      -32600,
      undefined,
    ],
    ['weights-unsafe-proto-6336', '{"__proto__":50}', 400, -32600, undefined],
  ] as const) {
    const res = await handleMcpHttpPost(
      makeMcpRequest(
        `{"jsonrpc":"2.0","id":"${caseId}","method":"tools/call","params":{"name":"compare_devices_by_use_case","arguments":{"slugs":[${JSON.stringify(iphoneProduct.slug)},${JSON.stringify(galaxyProduct.slug)}],"weights":${rawWeightsJson}}}}`
      ),
      {
        readers,
        rateLimiter: outputSchemaLimiter,
        auditUrlRateLimiter: outputSchemaLimiter,
      }
    );
    assert.equal(res.status, expectedStatus, `${caseId} status`);
    const body = (await res.json()) as {
      error?: { code: number; message?: string };
    };
    assert.equal(
      body.error?.code,
      expectedCode,
      `${caseId} must return ${expectedCode}`
    );
    if (expectedMsgRe) {
      assert.match(
        body.error?.message ?? '',
        expectedMsgRe,
        `${caseId} error message`
      );
    }
  }

  console.warn(
    '  ✅ Rate Shopping MCP Server v1.1.1 (/api/mcp), /llms.txt & /.well-known/mcp.json suite passed (#1896, #3729, #4107, #4555, #6336)'
  );
}

runMcpTestSuite().catch((err) => {
  console.error(err);
  process.exit(1);
});
