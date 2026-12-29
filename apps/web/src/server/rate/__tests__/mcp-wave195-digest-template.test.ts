import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { NextRequest } from 'next/server';
import { buildAiDigestPayload, formatAiDigestMarkdown } from '@/lib/ai-digest';
import type { CrossPlatformDealRadarResponse } from '@/server/rate/deals';
import { BoundedSlidingWindowRateLimiter } from '../api-handler';
import {
  MCP_RESOURCE_TEMPLATE_DEFINITIONS,
  MCP_RESOURCE_TEMPLATE_URI_DIGEST_DEALS_CATEGORY,
  MCP_RESOURCE_URI_DIGEST_DEALS,
  MCP_SERVER_INSTRUCTIONS,
  MCP_TOOL_DEFINITIONS,
  buildRateLlmsFullTxt,
  buildRateLlmsTxt,
  buildRateWellKnownMcpDescriptor,
  handleMcpHttpPost,
  type McpDataReaders,
} from '../mcp';
import { GET as getServerCardRoute } from '../../../app/.well-known/mcp/server-card.json/route';
import { GET as getWellKnownMcpRoute } from '../../../app/.well-known/mcp.json/route';

const EM_EN_DASH_RE = /[\u2013\u2014]/;
const TEN_SCALE_FORBIDDEN_RE =
  /(?:(?<![\w/.,-])\d+(?:[.,]\d+)?\s?\/\s?10(?:\.0)?(?![\w/])|(?:^|\s)\/\s?10(?:\.0)?(?![\w/.,-])|\bout of 10\b|\b10[- ]point\b|\bthang (?:điểm )?10\b|\/\s*5\s+(?:stars?|sao|hvězd)\b)/i;
const LONE_SURROGATE_RE =
  /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

function makeMcpRequest(body: unknown): NextRequest {
  const payload = typeof body === 'string' ? body : JSON.stringify(body);
  return new NextRequest('https://rate.vn/api/mcp', {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      accept: 'application/json',
    },
    body: payload,
  });
}

function makeOpts(readers?: Partial<McpDataReaders>) {
  return {
    rateLimiter: new BoundedSlidingWindowRateLimiter({
      windowMs: 60_000,
      maxRequests: 500,
    }),
    auditUrlRateLimiter: new BoundedSlidingWindowRateLimiter({
      windowMs: 60_000,
      maxRequests: 500,
    }),
    readers: readers as McpDataReaders | undefined,
  };
}

function createMixedCategoryDealRadar(): CrossPlatformDealRadarResponse {
  return {
    generatedAt: '2026-12-28T06:00:00.000Z',
    categoryFilter: 'smartphones',
    platformFilter: 'all',
    totalClustersAnalyzed: 42,
    totalOffersAnalyzed: 210,
    totalMerchantsAnalyzed: 18,
    genuineDeals: [
      {
        id: 'deal-phone-1',
        verdict: 'genuine_all_time_low',
        verdictBadgeVi: 'Gia thap nhat',
        productSlug: 'iphone-16-pro-max-256gb',
        productName: 'iPhone 16 Pro Max 256GB',
        brand: 'Apple',
        categorySlug: 'smartphones',
        productHref: '/smartphones/iphone-16-pro-max-256gb',
        imageUrl: null,
        platform: 'cellphones',
        merchantId: 'm-cps',
        merchantName: 'CellphoneS',
        isOfficialMall: true,
        merchantRiskScore: 10,
        offerUrl: 'https://cellphones.com.vn/iphone-16-pro-max-256gb',
        currency: 'VND',
        priceCurrent: 28_990_000,
        priceOriginal: 34_990_000,
        marketMedianPrice: 31_990_000,
        marketMinPrice: 28_990_000,
        marketMaxPrice: 34_990_000,
        savingsVsMedianVnd: 3_000_000,
        savingsVsMedianPct: 9.4,
        marketOfferCount: 8,
        claimedDiscountPct: 17.1,
        fakeMarkupPct: 0,
        jreviewsScore10: 9.2,
        ratingSource: 'expert',
        explanationVi: 'Giam that so voi trung vi',
        observed_at: '2026-12-28T05:50:00.000Z',
      },
      {
        id: 'deal-laptop-leak',
        verdict: 'best_market_deal',
        verdictBadgeVi: 'Deal tot',
        productSlug: 'macbook-air-m4-13',
        productName: 'MacBook Air M4 13',
        brand: 'Apple',
        categorySlug: 'laptops',
        productHref: '/laptops/macbook-air-m4-13',
        imageUrl: null,
        platform: 'fptshop',
        merchantId: 'm-fpt',
        merchantName: 'FPT Shop',
        isOfficialMall: true,
        merchantRiskScore: 12,
        offerUrl: 'https://fptshop.com.vn/macbook-air-m4',
        currency: 'VND',
        priceCurrent: 24_990_000,
        priceOriginal: 27_990_000,
        marketMedianPrice: 26_990_000,
        marketMinPrice: 24_990_000,
        marketMaxPrice: 28_990_000,
        savingsVsMedianVnd: 2_000_000,
        savingsVsMedianPct: 7.4,
        marketOfferCount: 6,
        claimedDiscountPct: 10.7,
        fakeMarkupPct: 0,
        jreviewsScore10: 8.8,
        ratingSource: 'buyer',
        explanationVi: 'Ro ri cheo danh muc',
        observed_at: '2026-12-28T05:50:00.000Z',
      },
    ],
    fakeSaleTraps: [
      {
        id: 'trap-phone-1',
        verdict: 'inflated_fake_sale',
        verdictBadgeVi: 'Giam gia ao',
        productSlug: 'galaxy-s25-ultra-256gb',
        productName: 'Samsung Galaxy S25 Ultra 256GB',
        brand: 'Samsung',
        categorySlug: 'smartphones',
        productHref: '/smartphones/galaxy-s25-ultra-256gb',
        imageUrl: null,
        platform: 'shopee',
        merchantId: 'm-shop',
        merchantName: 'Demo Seller',
        isOfficialMall: false,
        merchantRiskScore: 45,
        offerUrl: 'https://shopee.vn/demo-s25-ultra',
        currency: 'VND',
        priceCurrent: 31_990_000,
        priceOriginal: 41_990_000,
        marketMedianPrice: 28_990_000,
        marketMinPrice: 27_990_000,
        marketMaxPrice: 32_990_000,
        savingsVsMedianVnd: -3_000_000,
        savingsVsMedianPct: -10.3,
        marketOfferCount: 5,
        claimedDiscountPct: 23.8,
        fakeMarkupPct: 10.3,
        jreviewsScore10: 8.4,
        ratingSource: 'marketplace',
        explanationVi: 'Nang gia niem yet ao',
        observed_at: '2026-12-28T05:52:00.000Z',
      },
      {
        id: 'trap-laptop-leak',
        verdict: 'inflated_fake_sale',
        verdictBadgeVi: 'Giam gia ao',
        productSlug: 'thinkpad-x1-carbon',
        productName: 'ThinkPad X1 Carbon',
        brand: 'Lenovo',
        categorySlug: 'laptops',
        productHref: '/laptops/thinkpad-x1-carbon',
        imageUrl: null,
        platform: 'lazada',
        merchantId: 'm-laz',
        merchantName: 'Laz Seller',
        isOfficialMall: false,
        merchantRiskScore: 55,
        offerUrl: 'https://lazada.vn/thinkpad-x1',
        currency: 'VND',
        priceCurrent: 45_000_000,
        priceOriginal: 58_000_000,
        marketMedianPrice: 41_000_000,
        marketMinPrice: 39_000_000,
        marketMaxPrice: 46_000_000,
        savingsVsMedianVnd: -4_000_000,
        savingsVsMedianPct: -9.8,
        marketOfferCount: 4,
        claimedDiscountPct: 22.4,
        fakeMarkupPct: 9.8,
        jreviewsScore10: null,
        ratingSource: 'none',
        explanationVi: 'Ro ri cheo danh muc',
        observed_at: '2026-12-28T05:52:00.000Z',
      },
    ],
    priceSpreadLeaders: [
      {
        id: 'spread-phone-1',
        productSlug: 'xiaomi-15-ultra',
        productName: 'Xiaomi 15 Ultra',
        brand: 'Xiaomi',
        categorySlug: 'smartphones',
        productHref: '/smartphones/xiaomi-15-ultra',
        imageUrl: null,
        currency: 'VND',
        platformCount: 4,
        offerCount: 9,
        minPrice: 24_990_000,
        maxPrice: 29_990_000,
        medianPrice: 26_990_000,
        spreadVnd: 5_000_000,
        spreadPct: 20,
        cheapestPlatform: 'hoangha',
        cheapestMerchantName: 'HoangHa',
        cheapestOfferUrl: 'https://hoanghamobile.com/xiaomi-15-ultra',
        priciestPlatform: 'tgdd',
        priciestMerchantName: 'TGDD',
        explanationVi: 'Chenh lech lon giua cac san',
        observed_at: '2026-12-28T05:55:00.000Z',
      },
      {
        id: 'spread-laptop-leak',
        productSlug: 'dell-xps-15-leak',
        productName: 'Dell XPS 15 Leaked',
        brand: 'Dell',
        categorySlug: 'laptops',
        productHref: '/laptops/dell-xps-15-leak',
        imageUrl: null,
        currency: 'VND',
        platformCount: 3,
        offerCount: 5,
        minPrice: 40_000_000,
        maxPrice: 48_000_000,
        medianPrice: 44_000_000,
        spreadVnd: 8_000_000,
        spreadPct: 20,
        cheapestPlatform: 'phongvu',
        cheapestMerchantName: 'Phong Vu',
        cheapestOfferUrl: 'https://phongvu.vn/dell-xps-15',
        priciestPlatform: 'fptshop',
        priciestMerchantName: 'FPT Shop',
        explanationVi: 'Ro ri cheo danh muc',
        observed_at: '2026-12-28T05:55:00.000Z',
      },
    ],
  };
}

describe('DOS/Rate#6041 Wave 195 rate://digest/deals/{category} template & AI discovery sync', () => {
  it('registers template #8 rate://digest/deals/{category}, updates server instructions, and keeps tool count at 21', async () => {
    assert.equal(MCP_TOOL_DEFINITIONS.length, 21);
    assert.equal(MCP_RESOURCE_TEMPLATE_DEFINITIONS.length, 9);
    assert.equal(
      MCP_RESOURCE_TEMPLATE_URI_DIGEST_DEALS_CATEGORY,
      'rate://digest/deals/{category}'
    );
    assert.ok(
      MCP_SERVER_INSTRUCTIONS.includes('9 dynamic Markdown resource templates')
    );
    assert.ok(
      MCP_SERVER_INSTRUCTIONS.includes(
        MCP_RESOURCE_TEMPLATE_URI_DIGEST_DEALS_CATEGORY
      )
    );

    const listRes = await handleMcpHttpPost(
      makeMcpRequest({
        jsonrpc: '2.0',
        id: 'tpl-list-w195',
        method: 'resources/templates/list',
      }),
      makeOpts()
    );
    assert.equal(listRes.status, 200);
    const listJson = (await listRes.json()) as {
      result: {
        resourceTemplates: Array<{
          uriTemplate: string;
          name: string;
          title: string;
          description: string;
          mimeType: string;
        }>;
      };
    };
    assert.equal(listJson.result.resourceTemplates.length, 9);
    const tpl = listJson.result.resourceTemplates[7]!;
    assert.equal(
      tpl.uriTemplate,
      MCP_RESOURCE_TEMPLATE_URI_DIGEST_DEALS_CATEGORY
    );
    assert.equal(tpl.mimeType, 'text/markdown');
    assert.equal(EM_EN_DASH_RE.test(tpl.title), false);
    assert.equal(EM_EN_DASH_RE.test(tpl.description), false);
    assert.equal(TEN_SCALE_FORBIDDEN_RE.test(tpl.description), false);

    // /.well-known/mcp.json and /.well-known/mcp/server-card.json stay in sync
    const wellKnownRes = await getWellKnownMcpRoute();
    assert.equal(wellKnownRes.status, 200);
    const wellKnownJson = (await wellKnownRes.json()) as {
      tools: unknown[];
      resourceTemplates: Array<{ uriTemplate: string }>;
    };
    const descriptor = buildRateWellKnownMcpDescriptor();
    assert.equal(wellKnownJson.tools.length, 21);
    assert.equal(wellKnownJson.resourceTemplates.length, 9);
    assert.deepEqual(
      wellKnownJson.resourceTemplates,
      descriptor.resourceTemplates
    );

    const cardRes = await getServerCardRoute();
    assert.equal(cardRes.status, 200);
    const cardJson = (await cardRes.json()) as { tools: unknown[] };
    assert.equal(cardJson.tools.length, 21);
  });

  it('serves category-scoped Markdown for rate://digest/deals/smartphones with zero cross-category leakage', async () => {
    const mixedRadar = createMixedCategoryDealRadar();
    let capturedOptions: Record<string, unknown> | null = null;
    const opts = makeOpts({
      getCrossPlatformDealRadar: async (options) => {
        capturedOptions = (options ?? null) as Record<string, unknown> | null;
        return mixedRadar;
      },
    });

    const res = await handleMcpHttpPost(
      makeMcpRequest({
        jsonrpc: '2.0',
        id: 'read-digest-smartphones',
        method: 'resources/read',
        params: { uri: 'rate://digest/deals/smartphones' },
      }),
      opts
    );
    assert.equal(res.status, 200);
    assert.deepEqual(capturedOptions, {
      categorySlug: 'smartphones',
      platform: 'all',
      limit: 10,
    });

    const json = (await res.json()) as {
      result: {
        contents: Array<{ uri: string; mimeType: string; text: string }>;
      };
    };
    const content = json.result.contents[0]!;
    assert.equal(content.uri, 'rate://digest/deals/smartphones');
    assert.equal(content.mimeType, 'text/markdown');

    const expectedFilteredRadar: CrossPlatformDealRadarResponse = {
      ...mixedRadar,
      categoryFilter: 'smartphones',
      genuineDeals: mixedRadar.genuineDeals.filter(
        (d) => d.categorySlug === 'smartphones'
      ),
      fakeSaleTraps: mixedRadar.fakeSaleTraps.filter(
        (d) => d.categorySlug === 'smartphones'
      ),
      priceSpreadLeaders: mixedRadar.priceSpreadLeaders.filter(
        (d) => d.categorySlug === 'smartphones'
      ),
    };
    assert.equal(
      content.text,
      formatAiDigestMarkdown(
        buildAiDigestPayload(expectedFilteredRadar, {
          locale: 'en',
          category: 'smartphones',
          limit: 10,
        })
      )
    );

    // Smartphones included, laptops strictly excluded across all sections
    assert.ok(content.text.includes('https://rate.vn/deals?cat=smartphones'));
    assert.ok(content.text.includes('iPhone 16 Pro Max 256GB'));
    assert.ok(content.text.includes('Samsung Galaxy S25 Ultra 256GB'));
    assert.ok(content.text.includes('Xiaomi 15 Ultra'));
    assert.equal(content.text.includes('MacBook Air M4 13'), false);
    assert.equal(content.text.includes('ThinkPad X1 Carbon'), false);
    assert.equal(content.text.includes('Dell XPS 15 Leaked'), false);

    // 5-star ratings only and strict hygiene
    assert.ok(content.text.includes('★ 4.6'));
    const trapRow = content.text
      .split('\n')
      .find((line) => line.includes('Samsung Galaxy S25 Ultra 256GB'));
    assert.ok(
      trapRow && !trapRow.includes('★'),
      'marketplace rating must not leak into Expert Rating column'
    );
    assert.equal(EM_EN_DASH_RE.test(content.text), false);
    assert.equal(TEN_SCALE_FORBIDDEN_RE.test(content.text), false);
    assert.equal(LONE_SURROGATE_RE.test(content.text), false);

    // Static unfiltered rate://digest/deals still calls categorySlug: 'all'
    let staticOpts: Record<string, unknown> | null = null;
    const staticRes = await handleMcpHttpPost(
      makeMcpRequest({
        jsonrpc: '2.0',
        id: 'read-digest-static',
        method: 'resources/read',
        params: { uri: MCP_RESOURCE_URI_DIGEST_DEALS },
      }),
      makeOpts({
        getCrossPlatformDealRadar: async (options) => {
          staticOpts = (options ?? null) as Record<string, unknown> | null;
          return mixedRadar;
        },
      })
    );
    assert.equal(staticRes.status, 200);
    assert.deepEqual(staticOpts, {
      categorySlug: 'all',
      platform: 'all',
      limit: 10,
    });
  });

  it('rejects invalid, prototype, uppercase, extra-segment, and oversized digest category URIs cleanly', async () => {
    const opts = makeOpts();
    const invalidUris = [
      'rate://digest/deals/__proto__',
      'rate://digest/deals/constructor',
      'rate://digest/deals/toString',
      'rate://digest/deals/not-a-category',
      'rate://digest/deals/all',
      'rate://digest/deals/SMARTPHONES',
      'rate://digest/deals/{category}',
      'rate://digest/deals/../smartphones',
      'rate://digest/deals/smartphones/extra',
      `rate://digest/deals/${'a'.repeat(65)}`,
      `rate://digest/deals/${'a'.repeat(300)}`,
    ];

    for (const uri of invalidUris) {
      const res = await handleMcpHttpPost(
        makeMcpRequest({
          jsonrpc: '2.0',
          id: `bad-digest-${uri.slice(0, 48)}`,
          method: 'resources/read',
          params: { uri },
        }),
        opts
      );
      assert.equal(res.status, 200);
      const json = (await res.json()) as { error?: { code: number } };
      assert.equal(
        json.error?.code,
        -32602,
        `expected -32602 for invalid digest URI ${uri}`
      );
    }

    const unknownDigestRes = await handleMcpHttpPost(
      makeMcpRequest({
        jsonrpc: '2.0',
        id: 'unknown-digest-subresource',
        method: 'resources/read',
        params: { uri: 'rate://digest/unknown' },
      }),
      opts
    );
    assert.equal(unknownDigestRes.status, 200);
    assert.equal(
      ((await unknownDigestRes.json()) as { error?: { code: number } }).error
        ?.code,
      -32002
    );
  });

  it('handles empty category digests, prototype pollution, and sanitizes upstream reader failures', async () => {
    const proto = Object.prototype as Record<string, unknown>;
    proto.categorySlug = 'smartphones';
    try {
      const inheritedOnlyRadar = {
        generatedAt: '2026-12-28T06:00:00.000Z',
        categoryFilter: 'smartphones',
        totalClustersAnalyzed: 0,
        totalOffersAnalyzed: 0,
        totalMerchantsAnalyzed: 0,
        genuineDeals: [
          {
            id: 'proto-polluted-deal',
            verdict: 'best_market_deal',
            verdictBadgeVi: 'Deal tot',
            productSlug: 'proto-leaked-phone',
            productName: 'Proto Leaked Phone',
            brand: 'Test',
            productHref: '/smartphones/proto-leaked-phone',
            imageUrl: null,
            platform: 'shopee',
            merchantId: 'm-proto',
            merchantName: 'Proto Seller',
            isOfficialMall: false,
            merchantRiskScore: 10,
            offerUrl: 'https://shopee.vn/proto-leaked-phone',
            currency: 'VND',
            priceCurrent: 10_000_000,
            priceOriginal: 12_000_000,
            marketMedianPrice: 11_000_000,
            marketMinPrice: 10_000_000,
            marketMaxPrice: 12_000_000,
            savingsVsMedianVnd: 1_000_000,
            savingsVsMedianPct: 9.1,
            marketOfferCount: 3,
            claimedDiscountPct: 16.7,
            fakeMarkupPct: 0,
            jreviewsScore10: 8.6,
            ratingSource: 'expert',
            explanationVi: 'Prototype pollution test fixture',
            observed_at: '2026-12-28T05:50:00.000Z',
          },
        ],
        fakeSaleTraps: [],
        priceSpreadLeaders: [],
      } as unknown as CrossPlatformDealRadarResponse;

      const emptyRes = await handleMcpHttpPost(
        makeMcpRequest({
          jsonrpc: '2.0',
          id: 'digest-cat-empty-proto',
          method: 'resources/read',
          params: { uri: 'rate://digest/deals/smartphones' },
        }),
        makeOpts({
          getCrossPlatformDealRadar: async () => inheritedOnlyRadar,
        })
      );
      assert.equal(emptyRes.status, 200);
      const emptyText = (
        (await emptyRes.json()) as {
          result: { contents: Array<{ text: string }> };
        }
      ).result.contents[0]!.text;
      assert.equal(emptyText.includes('Proto Leaked Phone'), false);
      assert.ok(
        emptyText.includes('No verified genuine deals match this filter.')
      );
    } finally {
      delete proto.categorySlug;
    }

    const failRes = await handleMcpHttpPost(
      makeMcpRequest({
        jsonrpc: '2.0',
        id: 'digest-cat-fail',
        method: 'resources/read',
        params: { uri: 'rate://digest/deals/smartphones' },
      }),
      makeOpts({
        getCrossPlatformDealRadar: async () => {
          throw new Error('PGRST500 internal secret_table leak');
        },
      })
    );
    assert.equal(failRes.status, 200);
    const failJson = (await failRes.json()) as {
      error: { code: number; message: string };
    };
    assert.equal(failJson.error.code, -32603);
    assert.equal(failJson.error.message.includes('PGRST500'), false);
    assert.equal(failJson.error.message.includes('secret_table'), false);
  });

  it('syncs llms.txt (<= 20 KB) and llms-full.txt (<= 30 KB) with all Wave 195 AI discovery endpoints', () => {
    const requiredTokens = [
      '/.well-known/agent-card.json',
      '/api/v1/rate/ai-digest',
      '/api/v1/rate/buy-or-wait',
      '/api/v1/rate/watchlist/intent-parse',
      '/api/v1/rate/watchlist/intent-match',
      '/api/v1/rate/watchlist/intent-check',
      MCP_RESOURCE_TEMPLATE_URI_DIGEST_DEALS_CATEGORY,
    ];

    const llmsTxt = buildRateLlmsTxt();
    assert.ok(
      Buffer.byteLength(llmsTxt, 'utf8') <= 20 * 1024,
      `llms.txt exceeded 20 KB: ${Buffer.byteLength(llmsTxt, 'utf8')} bytes`
    );
    assert.equal(EM_EN_DASH_RE.test(llmsTxt), false);
    assert.equal(TEN_SCALE_FORBIDDEN_RE.test(llmsTxt), false);
    for (const token of requiredTokens) {
      assert.ok(llmsTxt.includes(token), `llms.txt missing ${token}`);
    }

    const llmsFullTxt = buildRateLlmsFullTxt();
    assert.ok(
      Buffer.byteLength(llmsFullTxt, 'utf8') <= 30 * 1024,
      `llms-full.txt exceeded 30 KB: ${Buffer.byteLength(llmsFullTxt, 'utf8')} bytes`
    );
    assert.equal(EM_EN_DASH_RE.test(llmsFullTxt), false);
    assert.equal(TEN_SCALE_FORBIDDEN_RE.test(llmsFullTxt), false);
    for (const token of requiredTokens) {
      assert.ok(llmsFullTxt.includes(token), `llms-full.txt missing ${token}`);
    }
  });

  it('filters rate://digest/deals/{category} by canonical productHref category and fails closed on invalid hrefs (#6056)', async () => {
    const makeDeal = (
      id: string,
      productName: string,
      productSlug: string,
      productHref: unknown,
      includeHref = true
    ) => {
      const item: Record<string, unknown> = {
        id,
        verdict: 'best_market_deal',
        verdictBadgeVi: 'Deal tot',
        productSlug,
        productName,
        brand: 'Apple',
        categorySlug: 'smartphones',
        imageUrl: null,
        platform: 'cellphones',
        merchantId: 'm-cps',
        merchantName: 'CellphoneS',
        isOfficialMall: true,
        merchantRiskScore: 10,
        offerUrl: `https://cellphones.com.vn/${productSlug}`,
        currency: 'VND',
        priceCurrent: 20_000_000,
        priceOriginal: 23_000_000,
        marketMedianPrice: 22_000_000,
        marketMinPrice: 20_000_000,
        marketMaxPrice: 24_000_000,
        savingsVsMedianVnd: 2_000_000,
        savingsVsMedianPct: 9.1,
        marketOfferCount: 5,
        claimedDiscountPct: 13.0,
        fakeMarkupPct: 0,
        jreviewsScore10: 9.0,
        ratingSource: 'expert',
        explanationVi: 'Canonical productHref test fixture',
        observed_at: '2026-12-28T05:50:00.000Z',
      };
      if (includeHref) {
        item.productHref = productHref;
      }
      return item;
    };

    const radar = {
      generatedAt: '2026-12-28T06:00:00.000Z',
      categoryFilter: 'smartphones',
      platformFilter: 'all',
      totalClustersAnalyzed: 12,
      totalOffersAnalyzed: 40,
      totalMerchantsAnalyzed: 5,
      genuineDeals: [
        makeDeal(
          'ok-direct-query',
          'Included Direct Phone',
          'apple-iphone-16',
          '/smartphones/apple-iphone-16?v=128gb'
        ),
        makeDeal(
          'ok-vi-locale',
          'Included VI Phone',
          'apple-iphone-16-vi',
          '/vi/smartphones/apple-iphone-16-vi'
        ),
        makeDeal(
          'ok-en-locale',
          'Included EN Phone',
          'apple-iphone-16-en',
          '/en/smartphones/apple-iphone-16-en'
        ),
        makeDeal(
          'ok-absolute-hash',
          'Included Absolute Phone',
          'apple-iphone-16-abs',
          'https://rate.vn/smartphones/apple-iphone-16-abs?v=256gb#specs'
        ),
        makeDeal(
          'ok-missing-href',
          'Included Missing Href Phone',
          'apple-iphone-16-missing',
          undefined,
          false
        ),
        makeDeal(
          'ok-empty-href',
          'Included Empty Href Phone',
          'apple-iphone-16-empty',
          ''
        ),
        makeDeal(
          'ok-whitespace-href',
          'Included Whitespace Href Phone',
          'apple-iphone-16-ws',
          '   '
        ),
        makeDeal(
          'bad-cross-cat-tablet',
          'Excluded Tablet Leak',
          'ipad-pro-m4',
          '/tablets/ipad-pro-m4?v=128gb'
        ),
        makeDeal(
          'bad-absolute-laptop',
          'Excluded Laptop Leak',
          'macbook-air',
          'https://rate.vn/laptops/macbook-air'
        ),
        makeDeal(
          'bad-javascript-href',
          'Excluded JS Href',
          'js-phone',
          'javascript:alert(1)'
        ),
        makeDeal(
          'bad-deals-fallback',
          'Excluded Deals Path',
          'deals-phone',
          '/deals'
        ),
        makeDeal(
          'bad-single-segment',
          'Excluded Single Segment',
          'single-seg-phone',
          '/smartphones'
        ),
        makeDeal(
          'bad-traversal',
          'Excluded Traversal Phone',
          'traversal-phone',
          '/smartphones/../tablets/ipad-pro'
        ),
        makeDeal(
          'bad-double-slash-origin',
          'Excluded Double Slash Phone',
          'double-slash-phone',
          'https://rate.vn//smartphones/double-slash-phone'
        ),
        makeDeal(
          'bad-non-string',
          'Excluded Non String Href',
          'non-string-phone',
          123
        ),
      ],
      fakeSaleTraps: [
        makeDeal(
          'bad-trap-tablet',
          'Excluded Trap Tablet',
          'trap-ipad',
          '/tablets/trap-ipad'
        ),
        makeDeal(
          'ok-trap-phone',
          'Included Trap Phone',
          'trap-phone',
          '/vi/smartphones/trap-phone'
        ),
      ],
      priceSpreadLeaders: [
        {
          id: 'bad-spread-laptop',
          productSlug: 'spread-laptop',
          productName: 'Excluded Spread Laptop',
          brand: 'Apple',
          categorySlug: 'smartphones',
          productHref: 'https://rate.vn/laptops/spread-laptop',
          imageUrl: null,
          currency: 'VND',
          platformCount: 3,
          offerCount: 6,
          minPrice: 20_000_000,
          maxPrice: 25_000_000,
          medianPrice: 22_000_000,
          spreadVnd: 5_000_000,
          spreadPct: 25,
          cheapestPlatform: 'cellphones',
          cheapestMerchantName: 'CellphoneS',
          cheapestOfferUrl: 'https://cellphones.com.vn/spread-laptop',
          priciestPlatform: 'fptshop',
          priciestMerchantName: 'FPT Shop',
          explanationVi: 'Spread cross-category leak fixture',
          observed_at: '2026-12-28T05:55:00.000Z',
        },
        {
          id: 'ok-spread-phone',
          productSlug: 'spread-phone',
          productName: 'Included Spread Phone',
          brand: 'Apple',
          categorySlug: 'smartphones',
          productHref: '/en/smartphones/spread-phone?v=128gb',
          imageUrl: null,
          currency: 'VND',
          platformCount: 3,
          offerCount: 6,
          minPrice: 20_000_000,
          maxPrice: 24_000_000,
          medianPrice: 22_000_000,
          spreadVnd: 4_000_000,
          spreadPct: 20,
          cheapestPlatform: 'cellphones',
          cheapestMerchantName: 'CellphoneS',
          cheapestOfferUrl: 'https://cellphones.com.vn/spread-phone',
          priciestPlatform: 'fptshop',
          priciestMerchantName: 'FPT Shop',
          explanationVi: 'Spread matching canonical href fixture',
          observed_at: '2026-12-28T05:55:00.000Z',
        },
      ],
    } as unknown as CrossPlatformDealRadarResponse;

    const res = await handleMcpHttpPost(
      makeMcpRequest({
        jsonrpc: '2.0',
        id: 'read-digest-6056',
        method: 'resources/read',
        params: { uri: 'rate://digest/deals/smartphones' },
      }),
      makeOpts({
        getCrossPlatformDealRadar: async () => radar,
      })
    );
    assert.equal(res.status, 200);
    const json = (await res.json()) as {
      result: { contents: Array<{ text: string }> };
    };
    const text = json.result.contents[0]!.text;

    const expectedIncluded = [
      'Included Direct Phone',
      'Included VI Phone',
      'Included EN Phone',
      'Included Absolute Phone',
      'Included Missing Href Phone',
      'Included Empty Href Phone',
      'Included Whitespace Href Phone',
      'Included Trap Phone',
      'Included Spread Phone',
    ];
    for (const label of expectedIncluded) {
      assert.ok(text.includes(label), `expected included item: ${label}`);
    }

    const expectedExcluded = [
      'Excluded Tablet Leak',
      'Excluded Laptop Leak',
      'Excluded JS Href',
      'Excluded Deals Path',
      'Excluded Single Segment',
      'Excluded Traversal Phone',
      'Excluded Double Slash Phone',
      'Excluded Non String Href',
      'Excluded Trap Tablet',
      'Excluded Spread Laptop',
    ];
    for (const label of expectedExcluded) {
      assert.equal(
        text.includes(label),
        false,
        `expected excluded item: ${label}`
      );
    }

    assert.equal(EM_EN_DASH_RE.test(text), false);
    assert.equal(TEN_SCALE_FORBIDDEN_RE.test(text), false);
    assert.equal(LONE_SURROGATE_RE.test(text), false);
  });
});
