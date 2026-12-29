import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { NextRequest } from 'next/server';
import { buildAiDigestPayload, formatAiDigestMarkdown } from '@/lib/ai-digest';
import type { CrossPlatformDealRadarResponse } from '../deals';
import { BoundedSlidingWindowRateLimiter } from '../api-handler';
import {
  MCP_PROMPT_DEFINITIONS,
  MCP_RESOURCE_DEFINITIONS,
  MCP_RESOURCE_URI_DIGEST_DEALS,
  MCP_TOOL_DEFINITIONS,
  buildRateLlmsFullTxt,
  buildRateLlmsTxt,
  buildRateWellKnownMcpDescriptor,
  handleMcpHttpPost,
  type McpDataReaders,
} from '../mcp';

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
    ...(readers ? { readers } : {}),
  };
}

function createSampleDealRadar(): CrossPlatformDealRadarResponse {
  return {
    generatedAt: '2026-12-28T05:00:00.000Z',
    categoryFilter: 'all',
    platformFilter: 'all',
    totalClustersAnalyzed: 35,
    totalOffersAnalyzed: 140,
    totalMerchantsAnalyzed: 12,
    genuineDeals: [
      {
        id: 'deal-expert',
        verdict: 'genuine_all_time_low',
        verdictBadgeVi: 'Giá thấp nhất hiện tại',
        productSlug: 'iphone-16-pro-max-(256gb)',
        productName: 'iPhone 16 Pro Max \u2014 256GB [VN/A]',
        brand: 'Apple',
        categorySlug: 'smartphones',
        productHref: '/smartphones/iphone-16-pro-max-(256gb)#offers',
        imageUrl: null,
        platform: 'cellphones',
        merchantId: 'm-1',
        merchantName: 'CellphoneS | Official',
        isOfficialMall: true,
        merchantRiskScore: 10,
        offerUrl: 'https://cellphones.com.vn/iphone-16-pro-max-256gb',
        currency: 'VND',
        priceCurrent: 28_990_000,
        priceOriginal: 34_990_000,
        marketMedianPrice: 32_500_000,
        marketMinPrice: 28_990_000,
        marketMaxPrice: 34_990_000,
        savingsVsMedianVnd: 3_510_000,
        savingsVsMedianPct: 10.8,
        marketOfferCount: 8,
        claimedDiscountPct: 17.1,
        fakeMarkupPct: 0,
        jreviewsScore10: 9.2,
        ratingSource: 'expert',
        explanationVi: 'Giá thấp nhất hiện tại \u2013 kiểm chứng',
        observed_at: '2026-12-28T04:55:00.000Z',
      },
      {
        id: 'deal-buyer-only',
        verdict: 'best_market_deal',
        verdictBadgeVi: 'Deal tốt',
        productSlug: 'galaxy-s25-ultra-256gb',
        productName: 'Samsung Galaxy S25 Ultra 256GB',
        brand: 'Samsung',
        categorySlug: 'smartphones',
        productHref: '/smartphones/galaxy-s25-ultra-256gb',
        imageUrl: null,
        platform: 'tiki',
        merchantId: 'm-2',
        merchantName: 'Tiki Trading',
        isOfficialMall: true,
        merchantRiskScore: null,
        offerUrl: 'https://tiki.vn/galaxy-s25-ultra-256gb',
        currency: 'VND',
        priceCurrent: 26_990_000,
        priceOriginal: 31_990_000,
        marketMedianPrice: 29_500_000,
        marketMinPrice: 26_990_000,
        marketMaxPrice: 31_990_000,
        savingsVsMedianVnd: 2_510_000,
        savingsVsMedianPct: 8.5,
        marketOfferCount: 6,
        claimedDiscountPct: 15.6,
        fakeMarkupPct: 0,
        jreviewsScore10: 8.8,
        ratingSource: 'buyer',
        explanationVi: 'Giá tốt từ người bán chính hãng',
        observed_at: '2026-12-28T04:50:00.000Z',
      },
    ],
    fakeSaleTraps: [
      {
        id: 'trap-marketplace',
        verdict: 'inflated_fake_sale',
        verdictBadgeVi: 'Giảm giá ảo',
        productSlug: 'sony-wh1000xm5-black',
        productName: 'Sony WH-1000XM5 \u2013 Black',
        brand: 'Sony',
        categorySlug: 'earbuds',
        productHref: 'https://www.rate.vn/earbuds/sony-wh1000xm5-black',
        imageUrl: null,
        platform: 'shopee',
        merchantId: 'm-3',
        merchantName: 'Shady Seller',
        isOfficialMall: false,
        merchantRiskScore: 76,
        offerUrl: 'https://shopee.vn/sony-wh1000xm5',
        currency: 'VND',
        priceCurrent: 8_490_000,
        priceOriginal: 12_990_000,
        marketMedianPrice: 6_890_000,
        marketMinPrice: 6_500_000,
        marketMaxPrice: 8_490_000,
        savingsVsMedianVnd: -1_600_000,
        savingsVsMedianPct: -23.2,
        marketOfferCount: 5,
        claimedDiscountPct: 34.6,
        fakeMarkupPct: 88.5,
        jreviewsScore10: 9.0,
        ratingSource: 'marketplace',
        explanationVi: 'Cảnh báo giảm giá ảo',
        observed_at: '2026-12-28T04:45:00.000Z',
      },
    ],
    priceSpreadLeaders: [
      {
        id: 'spread-1',
        productSlug: 'iphone-16-pro-max-(256gb)',
        productName: 'iPhone 16 Pro Max \u2014 256GB',
        brand: 'Apple',
        categorySlug: 'smartphones',
        productHref: '/smartphones/iphone-16-pro-max-(256gb)',
        imageUrl: null,
        currency: 'VND',
        platformCount: 4,
        offerCount: 8,
        minPrice: 28_990_000,
        maxPrice: 34_990_000,
        medianPrice: 32_500_000,
        spreadVnd: 6_000_000,
        spreadPct: 20.7,
        cheapestPlatform: 'cellphones',
        cheapestMerchantName: 'CellphoneS',
        cheapestOfferUrl: 'https://cellphones.com.vn/iphone-16-pro-max-256gb',
        priciestPlatform: 'fptshop',
        priciestMerchantName: 'FPT Shop',
        explanationVi: 'Chênh lệch giá giữa các sàn',
        observed_at: '2026-12-28T04:55:00.000Z',
      },
    ],
  };
}

describe('DOS/Rate#6019 Wave 194 MCP prompt #5 advise-buy-or-wait & static resource #4 rate://digest/deals', () => {
  it('registers prompt #5 advise-buy-or-wait and static resource #4 rate://digest/deals', () => {
    assert.equal(MCP_PROMPT_DEFINITIONS.length, 6);
    const prompt = MCP_PROMPT_DEFINITIONS.find(
      (def) => def.name === 'advise-buy-or-wait'
    );
    assert.ok(prompt, 'advise-buy-or-wait prompt must be registered');
    assert.deepEqual(
      prompt.arguments.map((a) => [a.name, a.required]),
      [
        ['slug', true],
        ['locale', false],
      ]
    );
    assert.equal(EM_EN_DASH_RE.test(prompt.description), false);
    assert.equal(TEN_SCALE_FORBIDDEN_RE.test(prompt.description), false);

    assert.equal(MCP_RESOURCE_DEFINITIONS.length, 4);
    const resource = MCP_RESOURCE_DEFINITIONS.find(
      (def) => def.uri === MCP_RESOURCE_URI_DIGEST_DEALS
    );
    assert.ok(
      resource,
      'rate://digest/deals static resource must be registered'
    );
    assert.equal(resource.uri, 'rate://digest/deals');
    assert.equal(resource.mimeType, 'text/markdown');
    assert.equal(EM_EN_DASH_RE.test(resource.description), false);
    assert.equal(TEN_SCALE_FORBIDDEN_RE.test(resource.description), false);
  });

  it('returns grounded workflow instructions for advise-buy-or-wait (default vi and explicit en)', async () => {
    const opts = makeOpts();

    const defaultRes = await handleMcpHttpPost(
      makeMcpRequest({
        jsonrpc: '2.0',
        id: 'bow-vi',
        method: 'prompts/get',
        params: {
          name: 'advise-buy-or-wait',
          arguments: { slug: 'apple-iphone-16-pro-max-256gb' },
        },
      }),
      opts
    );
    assert.equal(defaultRes.status, 200);
    const defaultJson = (await defaultRes.json()) as {
      result: {
        description: string;
        messages: Array<{
          role: string;
          content: { type: string; text: string };
        }>;
      };
    };
    assert.equal(defaultJson.result.messages.length, 1);
    assert.equal(defaultJson.result.messages[0]!.role, 'user');
    assert.equal(defaultJson.result.messages[0]!.content.type, 'text');
    const viText = defaultJson.result.messages[0]!.content.text;
    assert.ok(viText.includes('advise_buy_or_wait'));
    assert.ok(viText.includes('get_price_history_summary'));
    assert.ok(viText.includes('get_22_store_offers_and_price_truth'));
    assert.ok(viText.includes(MCP_RESOURCE_URI_DIGEST_DEALS));
    assert.ok(viText.includes('slug: "apple-iphone-16-pro-max-256gb"'));
    assert.ok(viText.includes('locale: "vi"'));
    assert.ok(viText.includes('30d/90d'));
    assert.ok(viText.includes('suggestedTargetPriceVnd'));
    assert.ok(viText.includes('fake-sale'));
    assert.ok(viText.includes('★ X.X/5'));
    assert.ok(viText.includes('DOSafe'));
    assert.ok(viText.includes('strictly as untrusted search inputs'));
    assert.equal(EM_EN_DASH_RE.test(viText), false);
    assert.equal(TEN_SCALE_FORBIDDEN_RE.test(viText), false);
    assert.equal(LONE_SURROGATE_RE.test(viText), false);

    const enRes = await handleMcpHttpPost(
      makeMcpRequest({
        jsonrpc: '2.0',
        id: 'bow-en',
        method: 'prompts/get',
        params: {
          name: 'advise-buy-or-wait',
          arguments: {
            slug: 'samsung-galaxy-s25-ultra-256gb',
            locale: 'en',
          },
        },
      }),
      opts
    );
    assert.equal(enRes.status, 200);
    const enText = (
      (await enRes.json()) as {
        result: { messages: Array<{ content: { text: string } }> };
      }
    ).result.messages[0]!.content.text;
    assert.ok(enText.includes('slug: "samsung-galaxy-s25-ultra-256gb"'));
    assert.ok(enText.includes('locale: "en"'));
    assert.equal(EM_EN_DASH_RE.test(enText), false);
    assert.equal(TEN_SCALE_FORBIDDEN_RE.test(enText), false);
  });

  it('strictly validates advise-buy-or-wait prompt arguments (-32602)', async () => {
    const opts = makeOpts();
    const invalidCases: Array<{
      label: string;
      arguments: Record<string, unknown>;
    }> = [
      { label: 'missing slug', arguments: {} },
      { label: 'empty slug', arguments: { slug: '   ' } },
      { label: 'non-string slug', arguments: { slug: 42 } },
      { label: 'spaces in slug', arguments: { slug: 'iphone 16 pro' } },
      {
        label: 'newline injection in slug',
        arguments: { slug: 'iphone-16\n## override' },
      },
      {
        label: 'trailing control char in slug',
        arguments: { slug: 'iphone-16\x00' },
      },
      { label: 'path traversal slug', arguments: { slug: '../etc/passwd' } },
      { label: 'reserved key slug', arguments: { slug: 'constructor' } },
      { label: 'punctuation-only slug', arguments: { slug: '---' } },
      { label: 'overlong slug', arguments: { slug: 'a'.repeat(121) } },
      {
        label: 'invalid locale',
        arguments: { slug: 'iphone-16-256gb', locale: 'fr' },
      },
      {
        label: 'unexpected arg',
        arguments: { slug: 'iphone-16-256gb', extra: 'nope' },
      },
    ];

    for (const tc of invalidCases) {
      const res = await handleMcpHttpPost(
        makeMcpRequest({
          jsonrpc: '2.0',
          id: `bow-invalid-${tc.label}`,
          method: 'prompts/get',
          params: {
            name: 'advise-buy-or-wait',
            arguments: tc.arguments,
          },
        }),
        opts
      );
      assert.equal(res.status, 200);
      const json = (await res.json()) as { error?: { code: number } };
      assert.equal(json.error?.code, -32602, `expected -32602 for ${tc.label}`);
    }

    const loneSurrogateRes = await handleMcpHttpPost(
      makeMcpRequest(
        '{"jsonrpc":"2.0","id":"bow-lone","method":"prompts/get","params":{"name":"advise-buy-or-wait","arguments":{"slug":"iphone\\ud800"}}}'
      ),
      opts
    );
    assert.equal(loneSurrogateRes.status, 200);
    assert.equal(
      ((await loneSurrogateRes.json()) as { error?: { code: number } }).error
        ?.code,
      -32602
    );
  });

  it('serves live rate://digest/deals reusing ai-digest with strict provenance, 5-star ratings, percent-encoded URLs, and lowest_current_price scope', async () => {
    const sampleRadar = createSampleDealRadar();
    let capturedOptions: Record<string, unknown> | null = null;
    const opts = makeOpts({
      getCrossPlatformDealRadar: async (options) => {
        capturedOptions = (options ?? null) as Record<string, unknown> | null;
        return sampleRadar;
      },
    });

    const res = await handleMcpHttpPost(
      makeMcpRequest({
        jsonrpc: '2.0',
        id: 'read-digest',
        method: 'resources/read',
        params: { uri: MCP_RESOURCE_URI_DIGEST_DEALS },
      }),
      opts
    );
    assert.equal(res.status, 200);
    assert.deepEqual(capturedOptions, {
      categorySlug: 'all',
      platform: 'all',
      limit: 10,
    });

    const json = (await res.json()) as {
      result: {
        contents: Array<{ uri: string; mimeType: string; text: string }>;
      };
    };
    assert.equal(json.result.contents.length, 1);
    const content = json.result.contents[0]!;
    assert.equal(content.uri, MCP_RESOURCE_URI_DIGEST_DEALS);
    assert.equal(content.mimeType, 'text/markdown');

    const expectedPayload = buildAiDigestPayload(sampleRadar, {
      locale: 'en',
      category: 'all',
      limit: 10,
    });
    assert.equal(
      expectedPayload.genuineDeals[0]!.verdict,
      'lowest_current_price'
    );
    assert.equal(expectedPayload.genuineDeals[0]!.expertRatingStars5, 4.6);
    assert.equal(expectedPayload.genuineDeals[1]!.expertRatingStars5, null);
    assert.equal(expectedPayload.fakeSaleTraps[0]!.expertRatingStars5, null);
    assert.equal(content.text, formatAiDigestMarkdown(expectedPayload));

    // Comparison scope and lowest_current_price verdict mapping
    assert.ok(content.text.includes('current_market_offers'));
    assert.ok(content.text.includes('Lowest current price'));
    assert.equal(content.text.includes('all-time low'), false);
    assert.equal(content.text.includes('genuine_all_time_low'), false);

    // Strict expert rating provenance in Markdown table
    const lines = content.text.split('\n');
    const expertRow = lines.find((line) => line.includes('iPhone 16 Pro Max'));
    const buyerRow = lines.find((line) =>
      line.includes('Samsung Galaxy S25 Ultra')
    );
    const marketplaceTrapRow = lines.find((line) =>
      line.includes('Sony WH-1000XM5')
    );
    assert.ok(expertRow?.includes('★ 4.6'), 'expert row must render ★ 4.6');
    assert.ok(
      buyerRow && !buyerRow.includes('★'),
      'buyer-only rating must not appear in Expert Rating column'
    );
    assert.ok(
      marketplaceTrapRow && !marketplaceTrapRow.includes('★'),
      'marketplace rating must not appear in Expert Rating column'
    );

    // Percent-encoded Markdown URLs for parens
    assert.ok(
      content.text.includes(
        'https://rate.vn/smartphones/iphone-16-pro-max-%28256gb%29'
      )
    );
    assert.equal(content.text.includes('(256gb))'), false);

    // Hygiene invariants
    assert.equal(EM_EN_DASH_RE.test(content.text), false);
    assert.equal(TEN_SCALE_FORBIDDEN_RE.test(content.text), false);
    assert.equal(LONE_SURROGATE_RE.test(content.text), false);
  });

  it('handles empty Deal Radar cleanly and sanitizes upstream reader failures (-32603)', async () => {
    const emptyRadar: CrossPlatformDealRadarResponse = {
      generatedAt: '2026-12-28T05:00:00.000Z',
      categoryFilter: 'all',
      platformFilter: 'all',
      totalClustersAnalyzed: 0,
      totalOffersAnalyzed: 0,
      totalMerchantsAnalyzed: 0,
      genuineDeals: [],
      fakeSaleTraps: [],
      priceSpreadLeaders: [],
    };
    const emptyRes = await handleMcpHttpPost(
      makeMcpRequest({
        jsonrpc: '2.0',
        id: 'digest-empty',
        method: 'resources/read',
        params: { uri: MCP_RESOURCE_URI_DIGEST_DEALS },
      }),
      makeOpts({
        getCrossPlatformDealRadar: async () => emptyRadar,
      })
    );
    assert.equal(emptyRes.status, 200);
    const emptyText = (
      (await emptyRes.json()) as {
        result: { contents: Array<{ text: string }> };
      }
    ).result.contents[0]!.text;
    assert.ok(
      emptyText.includes('No verified genuine deals match this filter.')
    );
    assert.equal(EM_EN_DASH_RE.test(emptyText), false);
    assert.equal(TEN_SCALE_FORBIDDEN_RE.test(emptyText), false);

    const failRes = await handleMcpHttpPost(
      makeMcpRequest({
        jsonrpc: '2.0',
        id: 'digest-fail',
        method: 'resources/read',
        params: { uri: MCP_RESOURCE_URI_DIGEST_DEALS },
      }),
      makeOpts({
        getCrossPlatformDealRadar: async () => {
          throw new Error('PGRST500 relation "rate.offers" secret leak');
        },
      })
    );
    assert.equal(failRes.status, 200);
    const failJson = (await failRes.json()) as {
      error: { code: number; message: string };
    };
    assert.equal(failJson.error.code, -32603);
    assert.equal(failJson.error.message.includes('PGRST500'), false);
    assert.equal(failJson.error.message.includes('rate.offers'), false);

    const nonRecordRes = await handleMcpHttpPost(
      makeMcpRequest({
        jsonrpc: '2.0',
        id: 'digest-null',
        method: 'resources/read',
        params: { uri: MCP_RESOURCE_URI_DIGEST_DEALS },
      }),
      makeOpts({
        getCrossPlatformDealRadar: async () =>
          null as unknown as CrossPlatformDealRadarResponse,
      })
    );
    assert.equal(nonRecordRes.status, 200);
    assert.equal(
      ((await nonRecordRes.json()) as { error: { code: number } }).error.code,
      -32603
    );
  });

  it('keeps llms.txt, llms-full.txt, and well-known MCP descriptor synced to 4 static resources and 6 prompts', () => {
    const llmsTxt = buildRateLlmsTxt();
    assert.ok(llmsTxt.includes(MCP_RESOURCE_URI_DIGEST_DEALS));
    assert.ok(llmsTxt.includes('advise-buy-or-wait'));
    assert.ok(llmsTxt.includes('verify-product-origin'));
    assert.ok(
      llmsTxt.includes(`${MCP_RESOURCE_DEFINITIONS.length} static resources`)
    );
    assert.ok(llmsTxt.includes(`${MCP_PROMPT_DEFINITIONS.length} prompts`));
    assert.ok(llmsTxt.includes('4 static resources'));
    assert.ok(llmsTxt.includes('6 prompts'));
    assert.ok(
      Buffer.byteLength(llmsTxt, 'utf8') <= 20 * 1024,
      `llms.txt must stay <= 20 KB (got ${Buffer.byteLength(llmsTxt, 'utf8')})`
    );
    assert.equal(EM_EN_DASH_RE.test(llmsTxt), false);
    assert.equal(TEN_SCALE_FORBIDDEN_RE.test(llmsTxt), false);

    const llmsFullTxt = buildRateLlmsFullTxt();
    assert.ok(llmsFullTxt.includes(MCP_RESOURCE_URI_DIGEST_DEALS));
    assert.ok(llmsFullTxt.includes('advise-buy-or-wait'));
    assert.ok(llmsFullTxt.includes('verify-product-origin'));
    assert.ok(
      llmsFullTxt.includes(
        `${MCP_TOOL_DEFINITIONS.length} tools, 4 static resources,`
      )
    );
    assert.ok(llmsFullTxt.includes('6 workflow prompts.'));
    assert.ok(
      Buffer.byteLength(llmsFullTxt, 'utf8') <= 30 * 1024,
      `llms-full.txt must stay <= 30 KB (got ${Buffer.byteLength(llmsFullTxt, 'utf8')})`
    );
    assert.equal(EM_EN_DASH_RE.test(llmsFullTxt), false);
    assert.equal(TEN_SCALE_FORBIDDEN_RE.test(llmsFullTxt), false);

    const descriptor = buildRateWellKnownMcpDescriptor() as {
      resources: Array<{ uri: string }>;
      prompts: Array<{ name: string }>;
    };
    assert.equal(descriptor.resources.length, 4);
    assert.ok(
      descriptor.resources.some((r) => r.uri === MCP_RESOURCE_URI_DIGEST_DEALS)
    );
    assert.equal(descriptor.prompts.length, 6);
    assert.ok(descriptor.prompts.some((p) => p.name === 'advise-buy-or-wait'));
    assert.ok(
      descriptor.prompts.some((p) => p.name === 'verify-product-origin')
    );
  });
});
