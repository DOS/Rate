import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import Module, { createRequire } from 'node:module';
import { test } from 'node:test';
import { NextRequest } from 'next/server';
import { createHoleWatch } from '@/lib/__tests__/sparse-guard';
import type {
  MasterProduct,
  MasterProductPriceHistorySummary,
  MerchantOffer,
  ReviewAnalysisSummary,
  UrlInspectionResult,
} from '@/lib/rate-api';
import { BoundedSlidingWindowRateLimiter } from '../api-handler';
import type { CrossPlatformDealRadarResponse } from '../deals';
import {
  CANONICAL_RATE_ORIGIN,
  MCP_CORS_HEADERS,
  MCP_DISCOVERY_LINK_HEADER,
  MCP_LATEST_PROTOCOL_VERSION,
  MCP_RATE_LIMIT_POLICY,
  buildMcpCorsPreflightResponse,
  buildMcpMethodNotAllowedResponse,
  buildRateApiCatalogLinkset,
  buildRateLlmsFullTxt,
  buildRateLlmsTxt,
  buildRateWellKnownMcpDescriptor,
  handleMcpHttpPost,
  type McpDataReaders,
} from '../mcp';
import * as mcpRoute from '../../../app/api/mcp/route';

const FIXED_NOW_ISO = '2026-12-07T02:00:00.000Z';
const HAS_LONE_SURROGATE_RE =
  /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

function makeRevokedProxy<T extends object>(target: T): T {
  const { proxy, revoke } = Proxy.revocable(target, {});
  revoke();
  return proxy;
}

function makeMcpPostRequest(
  body: unknown,
  headers: Record<string, string> = {}
): NextRequest {
  const rawBody = typeof body === 'string' ? body : JSON.stringify(body);
  return new NextRequest('https://rate.vn/api/mcp', {
    method: 'POST',
    headers: {
      'content-type': 'application/json; charset=utf-8',
      accept: 'application/json',
      ...headers,
    },
    body: rawBody,
  });
}

function makeFreshLimiter(): BoundedSlidingWindowRateLimiter {
  return new BoundedSlidingWindowRateLimiter({
    windowMs: 60_000,
    maxRequests: 100,
    maxBuckets: 100,
  });
}

function makeMaster(overrides: Record<string, unknown> = {}): MasterProduct {
  return {
    id: '11111111-1111-4111-8111-000000000001',
    slug: 'apple-iphone-16-pro-256gb',
    name: 'Apple iPhone 16 Pro 256GB',
    brand: 'Apple',
    model: 'iPhone 16 Pro 256GB',
    model_key: 'apple-iphone-16-pro-256gb',
    has_5g: true,
    specifications: {
      display: { refresh_rate_hz: 120 },
      hardware: { chipset: 'A18 Pro' },
    },
    key_specs: {
      chipset: 'A18 Pro',
      ram_gb: 8,
    },
    images: ['/img/devices/apple-iphone-16-pro-256gb.jpg'],
    colors: ['Natural Titanium'],
    min_price: 25_000_000,
    max_price: 29_000_000,
    merchant_count: 2,
    total_reviews: 20,
    average_rating: 4.7,
    rating_score: 4.7,
    user_rating_weighted: 4.7,
    expert_rating: 8.8,
    authentic_review_count: 18,
    criteria_scores: {
      screen: { score: 4.8, writers: 10 },
      performance: { score: 4.9, writers: 10 },
      camera: { score: 4.7, writers: 10 },
      battery: { score: 4.5, writers: 10 },
      value: { score: 4.3, writers: 10 },
    },
    status: 'published',
    metadata: { category_slug: 'smartphones' },
    updated_at: '2026-12-06T12:00:00.000Z',
    ...overrides,
  } as unknown as MasterProduct;
}

function makeOffer(overrides: Record<string, unknown> = {}): MerchantOffer {
  return {
    id: 'offer-1',
    platform: 'shopee',
    title: 'Apple iPhone 16 Pro 256GB VN/A',
    price_current: 25_990_000,
    price_original: 29_990_000,
    stock: 10,
    rating_star: 4.9,
    rating_count: 50,
    url: 'https://shopee.vn/product/iphone-16-pro',
    availability: 'in_stock',
    merchant: {
      id: 'merchant-1',
      name: 'Shopee Mall Official',
      platform: 'shopee',
      is_official: true,
      rating_star: 4.9,
      follower_count: 10_000,
      location: 'Ho Chi Minh City',
      risk_score: 10,
      dosafe_risk_score: 0,
      review_risk_score: 10,
      review_risk_breakdown: { total_reviews: 20 },
    },
    ...overrides,
  } as unknown as MerchantOffer;
}

function makeBaseReaders(
  overrides: Partial<McpDataReaders> = {}
): Partial<McpDataReaders> {
  return {
    getCachedMasterProducts: async () => [makeMaster()],
    getCachedMasterProductBySlug: async () => makeMaster(),
    getCachedMasterProductOffers: async () => [makeOffer()],
    getCachedMasterProductReviews: async () => [],
    getCachedMasterProductReviewSummary: async () =>
      ({
        total_analyzed: 10,
        authentic_pct: 90,
        suspicious_pct: 5,
        fake_pct: 5,
        pros: ['Good screen'],
        cons: ['High price'],
        ai_summary: 'Solid flagship.',
      }) as unknown as ReviewAnalysisSummary,
    getCachedMasterProductPriceHistory: async () =>
      ({
        points: [],
        byOffer: {},
        lowestEverPrice: 25_000_000,
        lowestEverDate: '2026-12-01',
        highestEverPrice: 29_990_000,
        fakeDiscountCount: 0,
        genuineDealCount: 1,
      }) as unknown as MasterProductPriceHistorySummary,
    getCachedCompareMasterProducts: async () => [
      makeMaster(),
      makeMaster({
        id: '11111111-1111-4111-8111-000000000002',
        slug: 'samsung-galaxy-s25-ultra-256gb',
        name: 'Samsung Galaxy S25 Ultra 256GB',
        brand: 'Samsung',
      }),
    ],
    getCachedFilteredReviewCountsByMaster: async () => ({}),
    getCachedInspectProductOrShopUrl: async () =>
      ({
        matchedType: 'product',
        parsedUrl: { platform: 'shopee', url: 'https://shopee.vn/item-1' },
        masterProduct: makeMaster(),
        matchedOffer: makeOffer(),
        merchantProfile: null,
        allOffers: [makeOffer()],
        suggestions: [],
      }) as unknown as UrlInspectionResult,
    getCrossPlatformDealRadar: async () =>
      ({
        generatedAt: FIXED_NOW_ISO,
        categoryFilter: 'all',
        totalClustersAnalyzed: 1,
        totalOffersAnalyzed: 1,
        totalMerchantsAnalyzed: 1,
        genuineDeals: [],
        fakeSaleTraps: [],
        priceSpreadLeaders: [],
      }) as CrossPlatformDealRadarResponse,
    resolveCompareTokenTarget: async (token) => ({
      variantSlug: token.toLowerCase(),
      itemId: null,
    }),
    nowIso: () => FIXED_NOW_ISO,
    ...overrides,
  };
}

test('mcp.ts preserves import server-only, avoids Math.min/Math.max spread calls, and has no em-dashes', () => {
  const src = readFileSync(new URL('../mcp.ts', import.meta.url), 'utf8');
  assert.equal(src.startsWith("import 'server-only';"), true);
  assert.equal(/Math\.min\(\s*\.\.\./.test(src), false);
  assert.equal(/Math\.max\(\s*\.\.\./.test(src), false);
  assert.equal(src.includes('\u2014'), false);
  assert.equal(src.includes('\u2013'), false);
});

async function withPollutedObjectPrototype(
  keys: readonly string[],
  fn: () => Promise<void> | void
): Promise<void> {
  const proto = Object.prototype as Record<string, unknown>;
  try {
    for (const key of keys) {
      const desc = Object.create(null) as PropertyDescriptor;
      desc.configurable = true;
      desc.enumerable = true;
      desc.get = () => {
        throw new Error(`Polluted Object.prototype.${key} accessed`);
      };
      desc.set = () => {
        throw new Error(`Polluted Object.prototype.${key} setter invoked`);
      };
      Object.defineProperty(proto, key, desc);
    }
    await fn();
  } finally {
    for (const key of keys) {
      delete proto[key];
    }
  }
}

test('MCP protocol, tools, and discovery builders remain immune to Object.prototype pollution', async () => {
  // Pure discovery builders must survive full Object.prototype pollution including get/set descriptor keys.
  await withPollutedObjectPrototype(
    ['get', 'set', 'pollutedField', 'screen', 'value'],
    () => {
      const llmsTxt = buildRateLlmsTxt();
      assert.equal(llmsTxt.includes('Rate'), true);
      assert.equal(HAS_LONE_SURROGATE_RE.test(llmsTxt), false);

      const llmsFull = buildRateLlmsFullTxt();
      assert.equal(llmsFull.includes('llms-full.txt'), true);
      assert.equal(HAS_LONE_SURROGATE_RE.test(llmsFull), false);

      const descriptor = buildRateWellKnownMcpDescriptor();
      assert.equal(descriptor.mcpVersion, MCP_LATEST_PROTOCOL_VERSION);
      assert.equal(descriptor.url, 'https://mcp.rate.vn');
      assert.deepEqual(descriptor.endpoints, {
        mcp: 'https://mcp.rate.vn',
        aliases: [
          `${CANONICAL_RATE_ORIGIN}/mcp`,
          `${CANONICAL_RATE_ORIGIN}/api/mcp`,
        ],
        transport: 'streamable-http',
      });
      assert.deepEqual(descriptor.remotes, [
        {
          type: 'streamable-http',
          transport: 'streamable-http',
          url: 'https://mcp.rate.vn',
        },
        {
          type: 'streamable-http',
          transport: 'streamable-http',
          url: `${CANONICAL_RATE_ORIGIN}/mcp`,
        },
        {
          type: 'streamable-http',
          transport: 'streamable-http',
          url: `${CANONICAL_RATE_ORIGIN}/api/mcp`,
        },
      ]);
      assert.equal(
        descriptor.openApiUrl,
        'https://api.rate.vn/v1/openapi.json'
      );
      assert.deepEqual(descriptor.openApiAliases, [
        `${CANONICAL_RATE_ORIGIN}/api/v1/rate/openapi.json`,
      ]);
      assert.equal(Object.hasOwn(descriptor, 'pollutedField'), false);

      const catalog = buildRateApiCatalogLinkset();
      assert.equal(Array.isArray(catalog.linkset), true);
      assert.equal(catalog.linkset.length, 3);
    }
  );

  // HTTP / JSON-RPC handlers must survive domain/header/option Object.prototype pollution.
  await withPollutedObjectPrototype(
    [
      'pollutedField',
      'getCachedMasterProducts',
      'screen',
      'X-Polluted-Header',
      'readers',
      'rateLimiter',
    ],
    async () => {
      const methodNotAllowed = buildMcpMethodNotAllowedResponse();
      assert.equal(methodNotAllowed.status, 405);
      assert.equal(methodNotAllowed.headers.get('x-polluted-header'), null);

      const preflight = buildMcpCorsPreflightResponse();
      assert.equal(preflight.status, 204);
      assert.equal(preflight.headers.get('x-polluted-header'), null);

      const searchRes = await handleMcpHttpPost(
        makeMcpPostRequest({
          jsonrpc: '2.0',
          id: 1,
          method: 'tools/call',
          params: {
            name: 'search_verified_catalog',
            arguments: { category: 'smartphones', limit: 3 },
          },
        }),
        {
          readers: makeBaseReaders(),
          rateLimiter: makeFreshLimiter(),
        }
      );
      assert.equal(searchRes.status, 200);
      const searchJson = (await searchRes.json()) as {
        result?: { structuredContent?: Record<string, unknown> };
      };
      assert.equal(searchJson.result?.structuredContent?.ok, true);
      assert.equal(
        Object.hasOwn(
          searchJson.result?.structuredContent ?? {},
          'pollutedField'
        ),
        false
      );
    }
  );
});

test('handleMcpHttpPost isolates revoked Proxies, non-plain objects, and throwing getters', async () => {
  const revokedObj = makeRevokedProxy<Record<string, unknown>>({});
  const revokedArr = makeRevokedProxy<unknown[]>([]);

  // Revoked options and request objects must not throw uncaught exceptions
  const revokedReqRes = await handleMcpHttpPost(
    revokedObj as unknown as Request,
    revokedObj as unknown as Parameters<typeof handleMcpHttpPost>[1]
  );
  assert.equal(revokedReqRes.status, 415);

  const throwingOptions: Record<string, unknown> = {};
  Object.defineProperty(throwingOptions, 'readers', {
    enumerable: true,
    get() {
      throw new Error('throwing options.readers');
    },
  });
  Object.defineProperty(throwingOptions, 'rateLimiter', {
    enumerable: true,
    get() {
      throw new Error('throwing options.rateLimiter');
    },
  });
  const pingWithThrowingOpts = await handleMcpHttpPost(
    makeMcpPostRequest({ jsonrpc: '2.0', id: 'p-1', method: 'ping' }),
    throwingOptions as Parameters<typeof handleMcpHttpPost>[1]
  );
  assert.equal(pingWithThrowingOpts.status, 200);

  // Upstream throwing getters and revoked Proxies in search_verified_catalog
  const throwingProduct: Record<string, unknown> = {
    id: 'prod-throw',
    slug: 'safe-slug',
    name: 'Safe Phone',
    brand: 'SafeBrand',
    metadata: { category_slug: 'smartphones' },
  };
  Object.defineProperty(throwingProduct, 'updated_at', {
    enumerable: true,
    get() {
      throw new Error('throwing updated_at');
    },
  });
  Object.defineProperty(throwingProduct, 'expert_rating', {
    enumerable: true,
    get() {
      throw new Error('throwing expert_rating');
    },
  });

  const searchRes = await handleMcpHttpPost(
    makeMcpPostRequest({
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/call',
      params: {
        name: 'search_verified_catalog',
        arguments: { category: 'smartphones', limit: 5 },
      },
    }),
    {
      readers: makeBaseReaders({
        getCachedMasterProducts: async () =>
          [
            null,
            42,
            new Date(),
            revokedObj,
            throwingProduct,
            makeMaster(),
          ] as unknown as MasterProduct[],
        getCachedMasterProductOffers: async () =>
          revokedArr as unknown as MerchantOffer[],
      }),
      rateLimiter: makeFreshLimiter(),
    }
  );
  assert.equal(searchRes.status, 200);
  const searchBody = (await searchRes.json()) as {
    result?: { structuredContent?: { ok: boolean; items: unknown[] } };
  };
  assert.equal(searchBody.result?.structuredContent?.ok, true);
  assert.equal(
    (searchBody.result?.structuredContent?.items.length ?? 0) >= 1,
    true
  );

  // Upstream revoked Proxies inside payloads in get_22_store_offers_and_price_truth
  const offersRes = await handleMcpHttpPost(
    makeMcpPostRequest({
      jsonrpc: '2.0',
      id: 3,
      method: 'tools/call',
      params: {
        name: 'get_22_store_offers_and_price_truth',
        arguments: { slug: 'apple-iphone-16-pro-256gb' },
      },
    }),
    {
      readers: makeBaseReaders({
        getCachedMasterProductOffers: async () =>
          [revokedObj, new Map(), makeOffer()] as unknown as MerchantOffer[],
        getCachedMasterProductReviewSummary: async () =>
          ({
            total_analyzed: 5,
            authentic_pct: 80,
            suspicious_pct: 10,
            fake_pct: 10,
            pros: revokedArr,
            cons: revokedArr,
            ai_summary: 'Summary',
          }) as unknown as ReviewAnalysisSummary,
        getCachedMasterProductPriceHistory: async () =>
          ({
            points: revokedArr,
            byOffer: revokedObj,
            lowestEverPrice: 25_000_000,
            lowestEverDate: '2026-12-01',
            highestEverPrice: 29_990_000,
            fakeDiscountCount: 0,
            genuineDealCount: 1,
          }) as unknown as MasterProductPriceHistorySummary,
      }),
      rateLimiter: makeFreshLimiter(),
    }
  );
  assert.equal(offersRes.status, 200);
  const offersBody = (await offersRes.json()) as {
    result?: {
      structuredContent?: { ok: boolean; returned_offer_count: number };
    };
  };
  assert.equal(offersBody.result?.structuredContent?.ok, true);
  assert.equal(offersBody.result?.structuredContent?.returned_offer_count, 1);

  // Upstream revoked Proxy fields for bank facets, place facets, chain branches, and item relations
  for (const [toolName, args] of [
    ['get_bank_type_facets', {}],
    ['get_place_location_facets', { category: 'cafes' }],
    ['get_chain_branches', { slug: 'highlands-coffee' }],
    ['get_item_relations', { slug: 'highlands-coffee' }],
  ] as const) {
    const res = await handleMcpHttpPost(
      makeMcpPostRequest({
        jsonrpc: '2.0',
        id: `revoked-${toolName}`,
        method: 'tools/call',
        params: { name: toolName, arguments: args },
      }),
      {
        readers: makeBaseReaders({
          getCachedBankTypeFacets: async () =>
            [revokedObj, null, new Date()] as unknown as never[],
          getPlaceLocationFacets: async () =>
            ({
              provinces: revokedArr,
              districts: revokedArr,
            }) as unknown as never,
          resolvePublishedChainItemBySlug: async () =>
            ({
              id: 'chain-1',
              slug: 'highlands-coffee',
              name: 'Highlands Coffee',
              categorySlug: 'chains',
            }) as unknown as never,
          getCachedChainBranches: async () =>
            ({
              branches: [revokedObj],
              provinces: revokedArr,
              districts: revokedArr,
              total: 0,
              filtered_total: 0,
            }) as unknown as never,
          getCachedItemBySlug: async () =>
            ({
              id: 'item-1',
              slug: 'highlands-coffee',
              name: 'Highlands Coffee',
              category_id: null,
              brand: null,
            }) as unknown as never,
          getCachedItemRelations: async () =>
            ({
              forward: [revokedObj],
              reverse: revokedArr,
              reverse_stats: revokedArr,
            }) as unknown as never,
        }),
        rateLimiter: makeFreshLimiter(),
      }
    );
    assert.equal(res.status, 200);
    const json = (await res.json()) as {
      result?: { structuredContent?: { ok: boolean } };
    };
    assert.equal(json.result?.structuredContent?.ok, true);
  }
});

test('MCP tools scan sparse upstream arrays by own index keys without scanning holes', async () => {
  const holeWatch = createHoleWatch();

  const sparseProducts = new Array<MasterProduct>(10_000_000);
  sparseProducts[9_999_999] = makeMaster();

  const sparseOffers = new Array<MerchantOffer>(10_000_000);
  sparseOffers[0] = makeOffer({ id: 'sp-1', price_current: 25_000_000 });
  sparseOffers[9_999_999] = makeOffer({
    id: 'sp-2',
    platform: 'tiki',
    price_current: 26_500_000,
  });

  const sparsePoints = new Array<Record<string, unknown>>(10_000_000);
  sparsePoints[5_000_000] = {
    id: 1,
    product_id: 'sp-1',
    recorded_at: '2026-12-05T10:00:00.000Z',
    source: 'crawler',
  };

  const sparsePros = new Array<string>(10_000_000);
  sparsePros[0] = 'Sharp display';
  const sparseCons = new Array<string>(10_000_000);
  sparseCons[9_999_999] = 'Expensive';

  const sparseDeals = new Array<Record<string, unknown>>(10_000_000);
  sparseDeals[9_999_999] = {
    id: 'deal-1',
    verdict: 'genuine_all_time_low',
    productSlug: 'apple-iphone-16-pro-256gb',
    productName: 'Apple iPhone 16 Pro 256GB',
    brand: 'Apple',
    categorySlug: 'smartphones',
    platform: 'shopee',
    merchantId: 'm-1',
    merchantName: 'Shopee Mall',
    isOfficialMall: true,
    merchantRiskScore: 5,
    priceCurrent: 25_000_000,
    priceOriginal: 29_990_000,
    marketMedianPrice: 27_500_000,
    marketMinPrice: 25_000_000,
    marketMaxPrice: 29_990_000,
    savingsVsMedianVnd: 2_500_000,
    savingsVsMedianPct: 9.1,
    marketOfferCount: 4,
    jreviewsScore10: 9.0,
    offerUrl: 'https://shopee.vn/deal-1',
    productHref: '/smartphones/apple-iphone-16-pro-256gb',
  };

  const sparseBankFacets = new Array<Record<string, unknown>>(10_000_000);
  sparseBankFacets[4_000_000] = { bank_type: 'state_owned', bank_count: 4 };

  const readers = makeBaseReaders({
    getCachedMasterProducts: async () => holeWatch.track(sparseProducts),
    getCachedMasterProductOffers: async () => holeWatch.track(sparseOffers),
    getCachedMasterProductReviewSummary: async () =>
      ({
        total_analyzed: 12,
        authentic_pct: 92,
        suspicious_pct: 4,
        fake_pct: 4,
        pros: holeWatch.track(sparsePros),
        cons: holeWatch.track(sparseCons),
        ai_summary: 'Verified review summary',
      }) as unknown as ReviewAnalysisSummary,
    getCachedMasterProductPriceHistory: async () =>
      ({
        points: holeWatch.track(sparsePoints),
        byOffer: {},
        lowestEverPrice: 25_000_000,
        lowestEverDate: '2026-12-01',
        highestEverPrice: 29_990_000,
        fakeDiscountCount: 0,
        genuineDealCount: 1,
      }) as unknown as MasterProductPriceHistorySummary,
    getCrossPlatformDealRadar: async () =>
      ({
        generatedAt: FIXED_NOW_ISO,
        categoryFilter: 'all',
        totalClustersAnalyzed: 1,
        totalOffersAnalyzed: 2,
        totalMerchantsAnalyzed: 2,
        genuineDeals: holeWatch.track(sparseDeals),
        fakeSaleTraps: [],
        priceSpreadLeaders: [],
      }) as unknown as CrossPlatformDealRadarResponse,
    getCachedBankTypeFacets: async () =>
      holeWatch.track(sparseBankFacets) as unknown as never[],
  });

  const limiter = makeFreshLimiter();

  const r1 = await handleMcpHttpPost(
    makeMcpPostRequest({
      jsonrpc: '2.0',
      id: 10,
      method: 'tools/call',
      params: {
        name: 'search_verified_catalog',
        arguments: { category: 'smartphones', limit: 5 },
      },
    }),
    { readers, rateLimiter: limiter }
  );
  assert.equal(r1.status, 200);
  const b1 = (await r1.json()) as {
    result?: { structuredContent?: { returned_count: number } };
  };
  assert.equal(b1.result?.structuredContent?.returned_count, 1);

  const r2 = await handleMcpHttpPost(
    makeMcpPostRequest({
      jsonrpc: '2.0',
      id: 11,
      method: 'tools/call',
      params: {
        name: 'get_22_store_offers_and_price_truth',
        arguments: { slug: 'apple-iphone-16-pro-256gb' },
      },
    }),
    { readers, rateLimiter: limiter }
  );
  assert.equal(r2.status, 200);
  const b2 = (await r2.json()) as {
    result?: { structuredContent?: { returned_offer_count: number } };
  };
  assert.equal(b2.result?.structuredContent?.returned_offer_count, 2);

  const r3 = await handleMcpHttpPost(
    makeMcpPostRequest({
      jsonrpc: '2.0',
      id: 12,
      method: 'tools/call',
      params: {
        name: 'get_genuine_deals',
        arguments: { category: 'smartphones', limit: 5 },
      },
    }),
    { readers, rateLimiter: limiter }
  );
  assert.equal(r3.status, 200);
  const b3 = (await r3.json()) as {
    result?: { structuredContent?: { returned_count: number } };
  };
  assert.equal(b3.result?.structuredContent?.returned_count, 1);

  const r4 = await handleMcpHttpPost(
    makeMcpPostRequest({
      jsonrpc: '2.0',
      id: 13,
      method: 'tools/call',
      params: {
        name: 'get_bank_type_facets',
        arguments: {},
      },
    }),
    { readers, rateLimiter: limiter }
  );
  assert.equal(r4.status, 200);
  const b4 = (await r4.json()) as {
    result?: { structuredContent?: { total_banks: number } };
  };
  assert.equal(b4.result?.structuredContent?.total_banks, 4);

  holeWatch.assertNoHoleScan();
});

test('MCP guards sanitize lone UTF-16 surrogates, normalize -0, guard NaN/Infinity, and reject unsafe URLs', async () => {
  const dirtyProduct = makeMaster({
    name: 'iPhone\uD800 16 Pro\uDC00',
    brand: 'Apple\uD800',
    authentic_review_count: -0,
    key_specs: {
      chipset: 'A18\uD800 Pro',
      bad_nan: Number.NaN,
      bad_inf: Number.POSITIVE_INFINITY,
      neg_zero: -0,
      toString: 'should-strip',
    },
  });

  const dirtyOffer = makeOffer({
    id: 'dirty-offer-1',
    title: 'Listing\uD800 Title\uDC00',
    url: 'javascript:alert(1)',
    merchant: {
      id: 'm-\uD800-1',
      name: 'Shop\uD800 Mall\uDC00',
      platform: 'shopee',
      is_official: true,
      risk_score: -0,
      dosafe_risk_score: Number.NaN,
      review_risk_score: Number.POSITIVE_INFINITY,
      review_risk_breakdown: { total_reviews: 20 },
    },
  });

  const res = await handleMcpHttpPost(
    makeMcpPostRequest(
      '{"jsonrpc":"2.0","id":-0,"method":"tools/call","params":{"name":"get_22_store_offers_and_price_truth","arguments":{"slug":"apple-iphone-16-pro-256gb"}}}'
    ),
    {
      readers: makeBaseReaders({
        getCachedMasterProductBySlug: async () => dirtyProduct,
        getCachedMasterProductOffers: async () => [dirtyOffer],
        getCachedMasterProductReviewSummary: async () =>
          ({
            total_analyzed: -0,
            authentic_pct: Number.NaN,
            suspicious_pct: Number.POSITIVE_INFINITY,
            fake_pct: -0,
            pros: ['Good\uD800 battery'],
            cons: ['Price\uDC00'],
            ai_summary: 'Summary\uD800 text',
          }) as unknown as ReviewAnalysisSummary,
      }),
      rateLimiter: makeFreshLimiter(),
    }
  );
  assert.equal(res.status, 200);
  const rawText = await res.text();
  assert.equal(HAS_LONE_SURROGATE_RE.test(rawText), false);

  const body = JSON.parse(rawText) as {
    id: number;
    result: {
      structuredContent: {
        product: {
          authentic_review_count: number;
          key_specs: Record<string, unknown>;
        };
        review_trust_summary: {
          total_analyzed: number;
          authentic_pct: number;
          suspicious_pct: number;
          fake_pct: number;
        };
        offers: Array<{
          offer_url: string | null;
          merchant: {
            risk_score: number | null;
            dosafe_risk_score: number | null;
            review_risk_score: number | null;
          };
        }>;
      };
    };
  };

  assert.equal(Object.is(body.id, 0), true);
  assert.equal(
    Object.is(body.result.structuredContent.product.authentic_review_count, 0),
    true
  );
  assert.equal(body.result.structuredContent.product.key_specs.bad_nan, null);
  assert.equal(body.result.structuredContent.product.key_specs.bad_inf, null);
  assert.equal(
    Object.is(body.result.structuredContent.product.key_specs.neg_zero, 0),
    true
  );
  assert.equal(
    Object.hasOwn(body.result.structuredContent.product.key_specs, 'toString'),
    false
  );
  assert.equal(
    Object.is(
      body.result.structuredContent.review_trust_summary.total_analyzed,
      0
    ),
    true
  );
  assert.equal(
    body.result.structuredContent.review_trust_summary.authentic_pct,
    0
  );
  assert.equal(
    body.result.structuredContent.review_trust_summary.suspicious_pct,
    0
  );
  assert.equal(
    Object.is(body.result.structuredContent.review_trust_summary.fake_pct, 0),
    true
  );
  assert.equal(body.result.structuredContent.offers[0]?.offer_url, null);
  assert.equal(
    Object.is(body.result.structuredContent.offers[0]?.merchant.risk_score, 0),
    true
  );
  assert.equal(
    body.result.structuredContent.offers[0]?.merchant.dosafe_risk_score,
    null
  );
  assert.equal(
    body.result.structuredContent.offers[0]?.merchant.review_risk_score,
    null
  );

  // Path traversal in productHref falls back to CANONICAL_RATE_ORIGIN
  const dealRes = await handleMcpHttpPost(
    makeMcpPostRequest({
      jsonrpc: '2.0',
      id: 21,
      method: 'tools/call',
      params: {
        name: 'get_genuine_deals',
        arguments: { category: 'smartphones', limit: 5 },
      },
    }),
    {
      readers: makeBaseReaders({
        getCrossPlatformDealRadar: async () =>
          ({
            generatedAt: FIXED_NOW_ISO,
            categoryFilter: 'smartphones',
            totalClustersAnalyzed: 1,
            totalOffersAnalyzed: 1,
            totalMerchantsAnalyzed: 1,
            genuineDeals: [
              {
                id: 'deal-traversal',
                verdict: 'genuine_all_time_low',
                productSlug: 'apple-iphone-16-pro-256gb',
                productName: 'Apple iPhone 16 Pro 256GB',
                brand: 'Apple',
                categorySlug: 'smartphones',
                platform: 'shopee',
                merchantId: 'm-1',
                merchantName: 'Shopee Mall',
                isOfficialMall: true,
                merchantRiskScore: -0,
                priceCurrent: 25_000_000,
                priceOriginal: 29_990_000,
                marketMedianPrice: 27_500_000,
                marketMinPrice: 25_000_000,
                marketMaxPrice: 29_990_000,
                savingsVsMedianVnd: 2_500_000,
                savingsVsMedianPct: 9.1,
                marketOfferCount: 3,
                jreviewsScore10: 9.0,
                offerUrl: 'http://127.0.0.1/internal-secret',
                productHref: '/%2e%2e/secret',
              },
            ],
            fakeSaleTraps: [],
            priceSpreadLeaders: [],
          }) as unknown as CrossPlatformDealRadarResponse,
      }),
      rateLimiter: makeFreshLimiter(),
    }
  );
  assert.equal(dealRes.status, 200);
  const dealBody = (await dealRes.json()) as {
    result: {
      structuredContent: {
        deals: Array<{
          offer_url: string | null;
          canonical_citation_url: string;
        }>;
      };
    };
  };
  assert.equal(dealBody.result.structuredContent.deals[0]?.offer_url, null);
  assert.equal(
    dealBody.result.structuredContent.deals[0]?.canonical_citation_url,
    CANONICAL_RATE_ORIGIN
  );
});

test('handleMcpHttpPost emits verified RFC RateLimit-* and RateLimit-Policy headers on 429 without fabricating unknown quotas', async () => {
  const readers = makeBaseReaders();
  const expectedExposed = [
    'Retry-After',
    'MCP-Protocol-Version',
    'X-Rate-Data-Freshness',
    'RateLimit-Limit',
    'RateLimit-Remaining',
    'RateLimit-Reset',
    'RateLimit-Policy',
  ];

  const assertExposed = (res: Response) => {
    const expose = res.headers.get('access-control-expose-headers') ?? '';
    for (const name of expectedExposed) {
      assert.match(expose, new RegExp(`(?:^|,\\s*)${name}(?:\\s*,|$)`));
    }
  };

  // 1. Custom BoundedSlidingWindowRateLimiter with non-60s window emits exact w=120 policy
  const customWindowLimiter = new BoundedSlidingWindowRateLimiter({
    windowMs: 120_000,
    maxRequests: 1,
  });
  const ok120 = await handleMcpHttpPost(
    makeMcpPostRequest(
      { jsonrpc: '2.0', id: 'rl-ok', method: 'ping' },
      { 'x-forwarded-for': '203.0.113.10' }
    ),
    { readers, rateLimiter: customWindowLimiter }
  );
  assert.equal(ok120.status, 200);
  assertExposed(ok120);

  const denied120 = await handleMcpHttpPost(
    makeMcpPostRequest(
      { jsonrpc: '2.0', id: 'rl-120', method: 'ping' },
      { 'x-forwarded-for': '203.0.113.10' }
    ),
    { readers, rateLimiter: customWindowLimiter }
  );
  assert.equal(denied120.status, 429);
  assertExposed(denied120);
  assert.equal(denied120.headers.get('ratelimit-limit'), '1');
  assert.equal(denied120.headers.get('ratelimit-remaining'), '0');
  const reset120 = Number(denied120.headers.get('ratelimit-reset'));
  assert.ok(Number.isInteger(reset120) && reset120 >= 1 && reset120 <= 120);
  assert.equal(denied120.headers.get('retry-after'), String(reset120));
  assert.equal(denied120.headers.get('ratelimit-policy'), '1;w=120');

  // 2. Duck-typed allow()-only limiter never fabricates RateLimit-* or RateLimit-Policy
  const allowOnlyLimiter = {
    allow: () => false,
  } as unknown as BoundedSlidingWindowRateLimiter;
  const deniedAllowOnly = await handleMcpHttpPost(
    makeMcpPostRequest(
      { jsonrpc: '2.0', id: 'rl-allow-only', method: 'ping' },
      { 'x-forwarded-for': '203.0.113.11' }
    ),
    { readers, rateLimiter: allowOnlyLimiter }
  );
  assert.equal(deniedAllowOnly.status, 429);
  assertExposed(deniedAllowOnly);
  assert.equal(deniedAllowOnly.headers.get('retry-after'), '60');
  assert.equal(deniedAllowOnly.headers.get('ratelimit-limit'), null);
  assert.equal(deniedAllowOnly.headers.get('ratelimit-remaining'), null);
  assert.equal(deniedAllowOnly.headers.get('ratelimit-reset'), null);
  assert.equal(deniedAllowOnly.headers.get('ratelimit-policy'), null);
  const allowOnlyJson = (await deniedAllowOnly.json()) as {
    error?: {
      code: number;
      data?: { code?: string; retryAfterSeconds?: number };
    };
  };
  assert.equal(allowOnlyJson.error?.code, -32029);
  assert.equal(allowOnlyJson.error?.data?.code, 'RATE_LIMIT_EXCEEDED');
  assert.equal(allowOnlyJson.error?.data?.retryAfterSeconds, 60);

  // 3. Tool-level 429 branches emit accurate RateLimit-* headers
  const makeDeniedLimiter = (maxRequests: number, windowMs = 60_000) => {
    const instance = new BoundedSlidingWindowRateLimiter({
      windowMs,
      maxRequests,
    });
    for (let i = 0; i < maxRequests; i += 1) {
      instance.check('203.0.113.12');
    }
    return instance;
  };

  const priceHistory429 = await handleMcpHttpPost(
    makeMcpPostRequest(
      {
        jsonrpc: '2.0',
        id: 'ph-429',
        method: 'tools/call',
        params: {
          name: 'get_price_history_summary',
          arguments: { slug: 'apple-iphone-16-pro-256gb', days: 30 },
        },
      },
      { 'x-forwarded-for': '203.0.113.12' }
    ),
    {
      readers,
      rateLimiter: makeFreshLimiter(),
      priceHistoryRateLimiter: makeDeniedLimiter(2),
    }
  );
  assert.equal(priceHistory429.status, 429);
  assert.equal(priceHistory429.headers.get('ratelimit-limit'), '2');
  assert.equal(priceHistory429.headers.get('ratelimit-remaining'), '0');
  assert.equal(priceHistory429.headers.get('ratelimit-policy'), '2;w=60');

  const reviewHighlights429 = await handleMcpHttpPost(
    makeMcpPostRequest(
      {
        jsonrpc: '2.0',
        id: 'rh-429',
        method: 'tools/call',
        params: {
          name: 'get_item_review_highlights',
          arguments: { slug: 'apple-iphone-16-pro-256gb', limit: 3 },
        },
      },
      { 'x-forwarded-for': '203.0.113.12' }
    ),
    {
      readers,
      rateLimiter: makeFreshLimiter(),
      reviewHighlightsRateLimiter: makeDeniedLimiter(3),
    }
  );
  assert.equal(reviewHighlights429.status, 429);
  assert.equal(reviewHighlights429.headers.get('ratelimit-limit'), '3');
  assert.equal(reviewHighlights429.headers.get('ratelimit-remaining'), '0');
  assert.equal(reviewHighlights429.headers.get('ratelimit-policy'), '3;w=60');

  const buyOrWait429 = await handleMcpHttpPost(
    makeMcpPostRequest(
      {
        jsonrpc: '2.0',
        id: 'bow-429',
        method: 'tools/call',
        params: {
          name: 'advise_buy_or_wait',
          arguments: { slug: 'apple-iphone-16-pro-256gb', locale: 'en' },
        },
      },
      { 'x-forwarded-for': '203.0.113.12' }
    ),
    {
      readers,
      rateLimiter: makeFreshLimiter(),
      priceHistoryRateLimiter: makeDeniedLimiter(4),
    }
  );
  assert.equal(buyOrWait429.status, 429);
  assert.equal(buyOrWait429.headers.get('ratelimit-limit'), '4');
  assert.equal(buyOrWait429.headers.get('ratelimit-remaining'), '0');
  assert.equal(buyOrWait429.headers.get('ratelimit-policy'), '4;w=60');

  // 4. match_shopping_intent 429 emits verified limit/reset and only emits RateLimit-Policy when windowSeconds is verified
  const intentNoWindow429 = await handleMcpHttpPost(
    makeMcpPostRequest(
      {
        jsonrpc: '2.0',
        id: 'intent-nw-429',
        method: 'tools/call',
        params: {
          name: 'match_shopping_intent',
          arguments: { query: 'laptop 16GB RAM', locale: 'en' },
        },
      },
      { 'x-forwarded-for': '203.0.113.13' }
    ),
    {
      readers: {
        ...readers,
        checkIntentMatchDeploymentQuota: async () => ({
          allowed: false,
          limit: 20,
          remaining: 0,
          resetSeconds: 37,
        }),
      },
      rateLimiter: makeFreshLimiter(),
    }
  );
  assert.equal(intentNoWindow429.status, 429);
  assertExposed(intentNoWindow429);
  assert.equal(intentNoWindow429.headers.get('retry-after'), '37');
  assert.equal(intentNoWindow429.headers.get('ratelimit-limit'), '20');
  assert.equal(intentNoWindow429.headers.get('ratelimit-remaining'), '0');
  assert.equal(intentNoWindow429.headers.get('ratelimit-reset'), '37');
  assert.equal(intentNoWindow429.headers.get('ratelimit-policy'), null);

  const intentWithWindow429 = await handleMcpHttpPost(
    makeMcpPostRequest(
      {
        jsonrpc: '2.0',
        id: 'intent-w-429',
        method: 'tools/call',
        params: {
          name: 'match_shopping_intent',
          arguments: { query: 'laptop 16GB RAM', locale: 'en' },
        },
      },
      { 'x-forwarded-for': '203.0.113.14' }
    ),
    {
      readers: {
        ...readers,
        checkIntentMatchDeploymentQuota: async () =>
          ({
            allowed: false,
            limit: 15,
            remaining: 0,
            resetSeconds: 22,
            windowSeconds: 90,
          }) as unknown as {
            allowed: boolean;
            limit: number;
            remaining: number;
            resetSeconds: number;
          },
      },
      rateLimiter: makeFreshLimiter(),
    }
  );
  assert.equal(intentWithWindow429.status, 429);
  assert.equal(intentWithWindow429.headers.get('retry-after'), '22');
  assert.equal(intentWithWindow429.headers.get('ratelimit-limit'), '15');
  assert.equal(intentWithWindow429.headers.get('ratelimit-remaining'), '0');
  assert.equal(intentWithWindow429.headers.get('ratelimit-reset'), '22');
  assert.equal(intentWithWindow429.headers.get('ratelimit-policy'), '15;w=90');

  // 5. Prototype pollution cannot inject fake limit/reset/windowSeconds into 429 headers
  await withPollutedObjectPrototype(
    ['limit', 'resetSeconds', 'windowSeconds'],
    async () => {
      const pollutedLimiter = {
        allow: () => false,
        check: () => ({ allowed: false }),
      } as unknown as BoundedSlidingWindowRateLimiter;
      const pollutedPingRes = await handleMcpHttpPost(
        makeMcpPostRequest(
          { jsonrpc: '2.0', id: 'polluted-ping-429', method: 'ping' },
          { 'x-forwarded-for': '203.0.113.15' }
        ),
        { readers, rateLimiter: pollutedLimiter }
      );
      assert.equal(pollutedPingRes.status, 429);
      assert.equal(pollutedPingRes.headers.get('retry-after'), '60');
      assert.equal(pollutedPingRes.headers.get('ratelimit-limit'), null);
      assert.equal(pollutedPingRes.headers.get('ratelimit-remaining'), null);
      assert.equal(pollutedPingRes.headers.get('ratelimit-reset'), null);
      assert.equal(pollutedPingRes.headers.get('ratelimit-policy'), null);
    }
  );

  await withPollutedObjectPrototype(
    ['resetSeconds', 'windowSeconds'],
    async () => {
      const pollutedIntentRes = await handleMcpHttpPost(
        makeMcpPostRequest(
          {
            jsonrpc: '2.0',
            id: 'polluted-intent-429',
            method: 'tools/call',
            params: {
              name: 'match_shopping_intent',
              arguments: { query: 'laptop 16GB RAM', locale: 'en' },
            },
          },
          { 'x-forwarded-for': '203.0.113.16' }
        ),
        {
          readers: {
            ...readers,
            checkIntentMatchDeploymentQuota: async () =>
              ({ allowed: false }) as unknown as {
                allowed: boolean;
                limit: number;
                remaining: number;
                resetSeconds: number;
              },
          },
          rateLimiter: makeFreshLimiter(),
        }
      );
      assert.equal(pollutedIntentRes.status, 429);
      assert.equal(pollutedIntentRes.headers.get('retry-after'), '60');
      assert.equal(pollutedIntentRes.headers.get('ratelimit-limit'), null);
      assert.equal(pollutedIntentRes.headers.get('ratelimit-remaining'), null);
      assert.equal(pollutedIntentRes.headers.get('ratelimit-reset'), null);
      assert.equal(pollutedIntentRes.headers.get('ratelimit-policy'), null);
    }
  );
});

test('/api/mcp fallback responses keep exact Access-Control-Expose-Headers and CORS parity with MCP_CORS_HEADERS', async () => {
  const expectedExpose = MCP_CORS_HEADERS['Access-Control-Expose-Headers'];
  assert.equal(typeof expectedExpose, 'string');
  for (const name of [
    'Retry-After',
    'MCP-Protocol-Version',
    'X-Rate-Data-Freshness',
    'RateLimit-Limit',
    'RateLimit-Remaining',
    'RateLimit-Reset',
    'RateLimit-Policy',
    'Content-Signal',
    'Link',
  ]) {
    assert.match(expectedExpose!, new RegExp(`(?:^|,\\s*)${name}(?:\\s*,|$)`));
  }

  const assertCorsParity = (res: Response, label: string) => {
    for (const key of Object.keys(MCP_CORS_HEADERS)) {
      assert.equal(
        res.headers.get(key.toLowerCase()),
        MCP_CORS_HEADERS[key],
        `${label} must match MCP_CORS_HEADERS[${key}]`
      );
    }
  };

  const expectedContentSignal = 'ai-train=yes, search=yes, ai-input=yes';
  const expectedRateLimitPolicy = '60;w=60';

  const assertBaseSecurityHeaders = (res: Response, label: string) => {
    assert.equal(
      res.headers.get('x-content-type-options'),
      'nosniff',
      `${label} must emit X-Content-Type-Options: nosniff`
    );
    assert.equal(
      res.headers.get('content-signal'),
      expectedContentSignal,
      `${label} must emit Content-Signal`
    );
    assert.equal(
      res.headers.get('link'),
      MCP_DISCOVERY_LINK_HEADER,
      `${label} must emit MCP_DISCOVERY_LINK_HEADER`
    );
  };

  const preflight = buildMcpCorsPreflightResponse();
  assert.equal(preflight.status, 204);
  assertCorsParity(preflight, 'buildMcpCorsPreflightResponse');
  assertBaseSecurityHeaders(preflight, 'buildMcpCorsPreflightResponse');
  assert.equal(
    preflight.headers.get('ratelimit-policy'),
    expectedRateLimitPolicy
  );

  const methodNotAllowed = buildMcpMethodNotAllowedResponse();
  assert.equal(methodNotAllowed.status, 405);
  assertCorsParity(methodNotAllowed, 'buildMcpMethodNotAllowedResponse');
  assertBaseSecurityHeaders(
    methodNotAllowed,
    'buildMcpMethodNotAllowedResponse'
  );
  assert.equal(
    methodNotAllowed.headers.get('ratelimit-policy'),
    expectedRateLimitPolicy
  );

  const routeOptions = await mcpRoute.OPTIONS();
  assert.equal(routeOptions.status, 204);
  assertCorsParity(routeOptions, 'OPTIONS /api/mcp');
  assertBaseSecurityHeaders(routeOptions, 'OPTIONS /api/mcp');
  assert.equal(
    routeOptions.headers.get('ratelimit-policy'),
    expectedRateLimitPolicy
  );

  const routeGet = await mcpRoute.GET();
  assert.equal(routeGet.status, 405);
  assertCorsParity(routeGet, 'GET /api/mcp');
  assertBaseSecurityHeaders(routeGet, 'GET /api/mcp');
  assert.equal(
    routeGet.headers.get('ratelimit-policy'),
    expectedRateLimitPolicy
  );

  const routeDelete = await mcpRoute.DELETE();
  assert.equal(routeDelete.status, 405);
  assertCorsParity(routeDelete, 'DELETE /api/mcp');
  assertBaseSecurityHeaders(routeDelete, 'DELETE /api/mcp');
  assert.equal(
    routeDelete.headers.get('ratelimit-policy'),
    expectedRateLimitPolicy
  );

  // Fallback POST 400 responses must match exact CORS headers including all RateLimit-* exposed headers
  const malformedReqRes = await mcpRoute.POST(
    makeRevokedProxy<Record<string, unknown>>({}) as unknown as NextRequest
  );
  assert.equal(malformedReqRes.status, 400);
  assertCorsParity(malformedReqRes, 'POST fallback (malformed request)');
  assertBaseSecurityHeaders(
    malformedReqRes,
    'POST fallback (malformed request)'
  );
  assert.equal(
    malformedReqRes.headers.get('ratelimit-policy'),
    expectedRateLimitPolicy
  );

  const badProtoReq = {
    headers: {
      get: (name: string) =>
        name.toLowerCase() === 'mcp-protocol-version' ? 'bad version' : null,
    },
  } as unknown as NextRequest;
  const badProtoRes = await mcpRoute.POST(badProtoReq);
  assert.equal(badProtoRes.status, 400);
  assertCorsParity(
    badProtoRes,
    'POST fallback (malformed MCP-Protocol-Version)'
  );
  assertBaseSecurityHeaders(
    badProtoRes,
    'POST fallback (malformed MCP-Protocol-Version)'
  );
  assert.equal(
    badProtoRes.headers.get('ratelimit-policy'),
    expectedRateLimitPolicy
  );

  const badLenReq = {
    headers: {
      get: (name: string) =>
        name.toLowerCase() === 'content-length' ? 'not-a-number' : null,
    },
  } as unknown as NextRequest;
  const badLenRes = await mcpRoute.POST(badLenReq);
  assert.equal(badLenRes.status, 400);
  assertCorsParity(badLenRes, 'POST fallback (malformed Content-Length)');
  assertBaseSecurityHeaders(
    badLenRes,
    'POST fallback (malformed Content-Length)'
  );
  assert.equal(
    badLenRes.headers.get('ratelimit-policy'),
    expectedRateLimitPolicy
  );

  // handleMcpHttpPost 200, 202, 400, 415, and 429 responses emit nosniff and Content-Signal
  const okPingRes = await handleMcpHttpPost(
    makeMcpPostRequest({ jsonrpc: '2.0', id: 'hdr-200', method: 'ping' }),
    { readers: makeBaseReaders(), rateLimiter: makeFreshLimiter() }
  );
  assert.equal(okPingRes.status, 200);
  assertBaseSecurityHeaders(okPingRes, 'POST 200 (ping)');
  assert.equal(okPingRes.headers.get('ratelimit-policy'), null);

  const notifRes = await handleMcpHttpPost(
    makeMcpPostRequest({
      jsonrpc: '2.0',
      method: 'notifications/initialized',
    }),
    { readers: makeBaseReaders(), rateLimiter: makeFreshLimiter() }
  );
  assert.equal(notifRes.status, 202);
  assertBaseSecurityHeaders(notifRes, 'POST 202 (notification)');

  const badJsonRes = await handleMcpHttpPost(makeMcpPostRequest('{bad-json'), {
    readers: makeBaseReaders(),
    rateLimiter: makeFreshLimiter(),
  });
  assert.equal(badJsonRes.status, 400);
  assertBaseSecurityHeaders(badJsonRes, 'POST 400 (invalid JSON)');

  const badMediaRes = await handleMcpHttpPost(
    makeMcpPostRequest(
      { jsonrpc: '2.0', id: 'hdr-415', method: 'ping' },
      { 'content-type': 'text/plain' }
    ),
    { readers: makeBaseReaders(), rateLimiter: makeFreshLimiter() }
  );
  assert.equal(badMediaRes.status, 415);
  assertBaseSecurityHeaders(badMediaRes, 'POST 415 (unsupported media type)');

  const deniedLimiter = new BoundedSlidingWindowRateLimiter({
    windowMs: 120_000,
    maxRequests: 1,
  });
  deniedLimiter.check('203.0.113.55');
  const limitedRes = await handleMcpHttpPost(
    makeMcpPostRequest(
      { jsonrpc: '2.0', id: 'hdr-429', method: 'ping' },
      { 'x-forwarded-for': '203.0.113.55' }
    ),
    { readers: makeBaseReaders(), rateLimiter: deniedLimiter }
  );
  assert.equal(limitedRes.status, 429);
  assertBaseSecurityHeaders(limitedRes, 'POST 429 (rate limited)');
  assert.equal(limitedRes.headers.get('ratelimit-limit'), '1');
  assert.equal(limitedRes.headers.get('ratelimit-remaining'), '0');
  assert.equal(limitedRes.headers.get('ratelimit-policy'), '1;w=120');
  assert.ok(Number(limitedRes.headers.get('retry-after')) >= 1);

  // Prototype pollution must not inject headers or break fallback CORS copying
  await withPollutedObjectPrototype(['X-Polluted-Cors'], async () => {
    const pollutedFallback = await mcpRoute.POST(
      makeRevokedProxy<Record<string, unknown>>({}) as unknown as NextRequest
    );
    assert.equal(pollutedFallback.status, 400);
    assertCorsParity(pollutedFallback, 'POST fallback (polluted prototype)');
    assertBaseSecurityHeaders(
      pollutedFallback,
      'POST fallback (polluted prototype)'
    );
    assert.equal(pollutedFallback.headers.get('x-polluted-cors'), null);
  });

  // route.ts must reuse MCP_CORS_HEADERS, MCP_DISCOVERY_LINK_HEADER, and MCP_RATE_LIMIT_POLICY instead of hardcoding Access-Control-Expose-Headers
  const routeSrc = readFileSync(
    new URL('../../../app/api/mcp/route.ts', import.meta.url),
    'utf8'
  );
  assert.equal(routeSrc.includes('MCP_CORS_HEADERS'), true);
  assert.equal(routeSrc.includes('MCP_DISCOVERY_LINK_HEADER'), true);
  assert.equal(routeSrc.includes('MCP_RATE_LIMIT_POLICY'), true);
  assert.equal(routeSrc.includes('Access-Control-Expose-Headers'), false);
  assert.equal(routeSrc.includes('\u2014'), false);
  assert.equal(routeSrc.includes('\u2013'), false);
});

test('/api/mcp OPTIONS, GET, DELETE, PUT, PATCH, and POST catch fallbacks emit RateLimit-Policy, Link, and required headers', async () => {
  assert.equal(MCP_RATE_LIMIT_POLICY, '60;w=60');

  const localRequire = createRequire(import.meta.url);
  const modInternals = Module as unknown as {
    _load: (
      request: string,
      parent: NodeModule | null,
      isMain: boolean
    ) => unknown;
  };
  const routePath = localRequire.resolve('../../../app/api/mcp/route');
  const realMcp = localRequire('../mcp') as Record<string, unknown>;
  const expectedContentSignal = 'ai-train=yes, search=yes, ai-input=yes';

  const withMockedMcp = async (
    mcpOverride: Record<string, unknown>,
    fn: (route: typeof mcpRoute) => Promise<void>
  ) => {
    const origLoad = modInternals._load;
    const prevEntry = localRequire.cache[routePath];
    delete localRequire.cache[routePath];
    modInternals._load = function patchedLoad(
      req: string,
      parent: NodeModule | null,
      isMain: boolean
    ): unknown {
      if (req === '@/server/rate/mcp') {
        return mcpOverride;
      }
      return origLoad.call(this, req, parent, isMain);
    };
    try {
      const isolated = localRequire(routePath) as typeof mcpRoute;
      await fn(isolated);
    } finally {
      modInternals._load = origLoad;
      if (prevEntry) {
        localRequire.cache[routePath] = prevEntry;
      } else {
        delete localRequire.cache[routePath];
      }
    }
  };

  const assertFallbackHeaders = (
    res: Response,
    expectedStatus: number,
    expectedPolicy: string,
    expectedLink: string,
    label: string,
    expectAllow = true
  ) => {
    assert.equal(res.status, expectedStatus, `${label} status`);
    assert.equal(
      res.headers.get('ratelimit-policy'),
      expectedPolicy,
      `${label} must emit RateLimit-Policy`
    );
    assert.equal(
      res.headers.get('link'),
      expectedLink,
      `${label} must emit discovery Link header`
    );
    if (expectAllow) {
      assert.equal(
        res.headers.get('allow'),
        'POST, OPTIONS',
        `${label} must emit Allow: POST, OPTIONS`
      );
    }
    assert.equal(
      res.headers.get('cache-control'),
      'no-store',
      `${label} must emit Cache-Control: no-store`
    );
    assert.equal(
      res.headers.get('x-robots-tag'),
      'noindex, nofollow',
      `${label} must emit X-Robots-Tag: noindex, nofollow`
    );
    assert.equal(
      res.headers.get('x-content-type-options'),
      'nosniff',
      `${label} must emit X-Content-Type-Options: nosniff`
    );
    assert.equal(
      res.headers.get('content-signal'),
      expectedContentSignal,
      `${label} must emit Content-Signal`
    );
    assert.equal(
      res.headers.get('x-rate-data-freshness'),
      'unknown',
      `${label} must emit X-Rate-Data-Freshness: unknown`
    );
    for (const key of Object.keys(MCP_CORS_HEADERS)) {
      assert.equal(
        res.headers.get(key.toLowerCase()),
        MCP_CORS_HEADERS[key],
        `${label} must match MCP_CORS_HEADERS[${key}]`
      );
    }
  };

  const throwingBuilders = {
    buildMcpCorsPreflightResponse: () => {
      throw new Error('simulated preflight failure');
    },
    buildMcpMethodNotAllowedResponse: () => {
      throw new Error('simulated method-not-allowed failure');
    },
    handleMcpHttpPost: async () => {
      throw new Error('simulated post handler failure');
    },
  };

  const throwingPolicyOverride = {
    ...realMcp,
    ...throwingBuilders,
  } as Record<string, unknown>;
  Object.defineProperty(throwingPolicyOverride, 'MCP_RATE_LIMIT_POLICY', {
    enumerable: true,
    get() {
      throw new Error('simulated policy getter failure');
    },
  });

  const throwingLinkOverride = {
    ...realMcp,
    ...throwingBuilders,
  } as Record<string, unknown>;
  Object.defineProperty(throwingLinkOverride, 'MCP_DISCOVERY_LINK_HEADER', {
    enumerable: true,
    get() {
      throw new Error('simulated link getter failure');
    },
  });

  const customLink =
    '</.well-known/custom-card.json>; rel="mcp-server-card"; type="application/json"';

  const cases: ReadonlyArray<{
    name: string;
    override: Record<string, unknown>;
    expectedPolicy: string;
    expectedLink: string;
  }> = [
    {
      name: 'exported MCP_RATE_LIMIT_POLICY and MCP_DISCOVERY_LINK_HEADER',
      override: { ...realMcp, ...throwingBuilders },
      expectedPolicy: MCP_RATE_LIMIT_POLICY,
      expectedLink: MCP_DISCOVERY_LINK_HEADER,
    },
    {
      name: 'custom mocked MCP_RATE_LIMIT_POLICY and MCP_DISCOVERY_LINK_HEADER',
      override: {
        ...realMcp,
        ...throwingBuilders,
        MCP_RATE_LIMIT_POLICY: '90;w=60',
        MCP_DISCOVERY_LINK_HEADER: customLink,
      },
      expectedPolicy: '90;w=60',
      expectedLink: customLink,
    },
    {
      name: 'undefined mocked MCP_RATE_LIMIT_POLICY and MCP_DISCOVERY_LINK_HEADER',
      override: {
        ...realMcp,
        ...throwingBuilders,
        MCP_RATE_LIMIT_POLICY: undefined,
        MCP_DISCOVERY_LINK_HEADER: undefined,
      },
      expectedPolicy: '60;w=60',
      expectedLink: MCP_DISCOVERY_LINK_HEADER,
    },
    {
      name: 'throwing mocked MCP_RATE_LIMIT_POLICY',
      override: throwingPolicyOverride,
      expectedPolicy: '60;w=60',
      expectedLink: MCP_DISCOVERY_LINK_HEADER,
    },
    {
      name: 'throwing mocked MCP_DISCOVERY_LINK_HEADER',
      override: throwingLinkOverride,
      expectedPolicy: MCP_RATE_LIMIT_POLICY,
      expectedLink: MCP_DISCOVERY_LINK_HEADER,
    },
    {
      name: 'whitespace mocked MCP_DISCOVERY_LINK_HEADER',
      override: {
        ...realMcp,
        ...throwingBuilders,
        MCP_DISCOVERY_LINK_HEADER: '   ',
      },
      expectedPolicy: MCP_RATE_LIMIT_POLICY,
      expectedLink: MCP_DISCOVERY_LINK_HEADER,
    },
  ];

  for (const testCase of cases) {
    await withMockedMcp(testCase.override, async (isolatedRoute) => {
      assertFallbackHeaders(
        await isolatedRoute.OPTIONS(),
        204,
        testCase.expectedPolicy,
        testCase.expectedLink,
        `OPTIONS catch fallback (${testCase.name})`
      );
      assertFallbackHeaders(
        await isolatedRoute.GET(),
        405,
        testCase.expectedPolicy,
        testCase.expectedLink,
        `GET catch fallback (${testCase.name})`
      );
      assertFallbackHeaders(
        await isolatedRoute.DELETE(),
        405,
        testCase.expectedPolicy,
        testCase.expectedLink,
        `DELETE catch fallback (${testCase.name})`
      );
      assertFallbackHeaders(
        await isolatedRoute.PUT(),
        405,
        testCase.expectedPolicy,
        testCase.expectedLink,
        `PUT catch fallback (${testCase.name})`
      );
      assertFallbackHeaders(
        await isolatedRoute.PATCH(),
        405,
        testCase.expectedPolicy,
        testCase.expectedLink,
        `PATCH catch fallback (${testCase.name})`
      );

      assertFallbackHeaders(
        await isolatedRoute.POST(
          makeRevokedProxy<Record<string, unknown>>(
            {}
          ) as unknown as NextRequest
        ),
        400,
        testCase.expectedPolicy,
        testCase.expectedLink,
        `POST 400 malformed request (${testCase.name})`,
        false
      );
      assertFallbackHeaders(
        await isolatedRoute.POST({
          headers: {
            get: (name: string) =>
              name.toLowerCase() === 'mcp-protocol-version'
                ? 'bad version'
                : null,
          },
        } as unknown as NextRequest),
        400,
        testCase.expectedPolicy,
        testCase.expectedLink,
        `POST 400 malformed MCP-Protocol-Version (${testCase.name})`,
        false
      );
      assertFallbackHeaders(
        await isolatedRoute.POST({
          headers: {
            get: (name: string) =>
              name.toLowerCase() === 'content-length' ? 'not-a-number' : null,
          },
        } as unknown as NextRequest),
        400,
        testCase.expectedPolicy,
        testCase.expectedLink,
        `POST 400 malformed Content-Length (${testCase.name})`,
        false
      );
      assertFallbackHeaders(
        await isolatedRoute.POST(
          makeMcpPostRequest({ jsonrpc: '2.0', id: 'err-500', method: 'ping' })
        ),
        500,
        testCase.expectedPolicy,
        testCase.expectedLink,
        `POST 500 uncaught handleMcpHttpPost error (${testCase.name})`,
        false
      );
    });
  }
});

test('MCP transport responses emit RFC discovery Link header and handleMcpHttpPost rejects lone-surrogate MCP-Protocol-Version', async () => {
  const assertDiscoveryLinkHeader = (res: Response, label: string) => {
    const link = res.headers.get('link');
    assert.equal(
      link,
      MCP_DISCOVERY_LINK_HEADER,
      `${label} must emit MCP_DISCOVERY_LINK_HEADER`
    );
    assert.match(link!, /rel="mcp-server-card"/);
    assert.match(link!, /rel="service-desc"/);
    for (const target of [
      '/.well-known/mcp/server-card.json',
      '/.well-known/api-catalog',
      'https://api.rate.vn/v1/openapi.json',
      '/.well-known/mcp.json',
      '/.well-known/agent-card.json',
      '/llms.txt',
      '/llms-full.txt',
    ]) {
      assert.ok(
        link!.includes(target),
        `${label} Link header must include ${target}`
      );
    }
    const expose = res.headers.get('access-control-expose-headers') ?? '';
    assert.match(
      expose,
      /(?:^|,\s*)Link(?:\s*,|$)/,
      `${label} must expose Link in Access-Control-Expose-Headers`
    );
  };

  const preflight = buildMcpCorsPreflightResponse();
  assert.equal(preflight.status, 204);
  assert.equal(
    preflight.headers.get('x-rate-data-freshness'),
    'unknown',
    'OPTIONS preflight must emit X-Rate-Data-Freshness: unknown'
  );
  assert.equal(preflight.headers.get('allow'), 'POST, OPTIONS');
  assert.equal(
    preflight.headers.get('ratelimit-policy'),
    MCP_RATE_LIMIT_POLICY
  );
  assert.equal(
    preflight.headers.get('content-signal'),
    'ai-train=yes, search=yes, ai-input=yes'
  );
  assertDiscoveryLinkHeader(preflight, 'OPTIONS preflight');

  const methodNotAllowed = buildMcpMethodNotAllowedResponse();
  assert.equal(methodNotAllowed.status, 405);
  assertDiscoveryLinkHeader(methodNotAllowed, '405 method not allowed');

  const okRes = await handleMcpHttpPost(
    makeMcpPostRequest({ jsonrpc: '2.0', id: 'link-ping', method: 'ping' }),
    { rateLimiter: makeFreshLimiter() }
  );
  assert.equal(okRes.status, 200);
  assertDiscoveryLinkHeader(okRes, 'POST 200 ping');

  const notifRes = await handleMcpHttpPost(
    makeMcpPostRequest({
      jsonrpc: '2.0',
      method: 'notifications/initialized',
    }),
    { rateLimiter: makeFreshLimiter() }
  );
  assert.equal(notifRes.status, 202);
  assertDiscoveryLinkHeader(notifRes, 'POST 202 notification');

  for (const badVersion of ['2025-\uD800-06-18', '2025-\uDC00-06-18']) {
    const req = {
      headers: {
        get: (name: string) => {
          const lower = name.toLowerCase();
          if (lower === 'mcp-protocol-version') return badVersion;
          if (lower === 'content-type') return 'application/json';
          return null;
        },
      },
      text: async () =>
        JSON.stringify({ jsonrpc: '2.0', id: 'surrogate-1', method: 'ping' }),
    } as unknown as NextRequest;

    const res = await handleMcpHttpPost(req, {
      rateLimiter: makeFreshLimiter(),
    });
    assert.equal(res.status, 400);
    assertDiscoveryLinkHeader(res, 'POST 400 lone-surrogate header');
    const body = (await res.json()) as {
      jsonrpc: string;
      id: unknown;
      error?: { code?: number; message?: string };
    };
    assert.equal(body.jsonrpc, '2.0');
    assert.equal(body.id, null);
    assert.equal(body.error?.code, -32600);
    assert.equal(
      body.error?.message,
      'Invalid Request: malformed MCP-Protocol-Version header'
    );
  }
});
