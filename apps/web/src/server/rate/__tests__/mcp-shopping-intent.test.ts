import { AsyncLocalStorage } from 'node:async_hooks';
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  MIN_SHOPPING_BUDGET_VND,
  MatchShoppingIntentInputSchema,
  executeMatchShoppingIntent,
  formatShoppingIntentMarkdown,
  mapCurrentMarketDealVerdict,
  mergeShoppingIntentCriteria,
  toCanonicalRateCitationUrl,
} from '../mcp-shopping-intent';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  MCP_PROMPT_DEFINITIONS,
  MCP_TOOL_DEFINITIONS,
  handleMcpHttpPost,
  type McpDataReaders,
} from '../mcp';
import {
  INTENT_MATCH_CLIENT_LIMIT_PER_MIN,
  parseShoppingIntent,
} from '../shopping-intent';
import type { MasterProduct, MerchantOffer } from '@/lib/rate-api';
import * as agentCardRoute from '@/app/.well-known/agent-card.json/route';
import * as legacyMcpRoute from '@/app/.well-known/mcp.json/route';
import * as serverCardRoute from '@/app/.well-known/mcp/server-card.json/route';

Object.assign(globalThis, { AsyncLocalStorage });

const FIXED_NOW_ISO = '2026-12-28T01:00:00.000Z';
const TEN_SCALE_FORBIDDEN_RE =
  /(?<![\w/.,-])\d+(?:[.,]\d+)?\s?\/\s?10(?:\.0)?(?![\w/])|\bout of 10\b|\bthang (?:điểm )?10\b|\b10[- ]point\b/i;
const LONE_SURROGATE_RE =
  /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

function makeMcpRequest(body: string, ip = '198.51.100.77'): Request {
  return new Request('https://rate.vn/api/mcp', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'x-forwarded-for': ip,
      'MCP-Protocol-Version': '2025-06-18',
    },
    body,
  });
}

function makeLaptopProduct(
  overrides: Partial<MasterProduct> = {}
): MasterProduct {
  return {
    id: 'mp-laptop-1',
    item_id: 'item-laptop-1',
    slug: 'asus-zenbook-14-oled-16gb-512gb',
    name: 'ASUS Zenbook 14 OLED 16GB 512GB',
    brand: 'ASUS',
    model: 'Zenbook 14 OLED',
    category_id: 'cat-laptops',
    category: { id: 'cat-laptops', slug: 'laptops', name: 'Laptops' },
    status: 'published',
    rating_score: 4.6,
    user_rating_weighted: 4.6,
    average_rating: 4.6,
    expert_rating: 9.0,
    total_reviews: 42,
    authentic_review_count: 38,
    min_price: 21_990_000,
    max_price: 24_990_000,
    merchant_count: 4,
    metadata: { ram_gb: 16, storage_gb: 512 },
    specifications: {
      hardware: {
        ram: '16GB LPDDR5X',
        storage: '512GB SSD NVMe',
      },
    },
    ...overrides,
  } as unknown as MasterProduct;
}

function makeLaptopOffers(
  overrides: Partial<MerchantOffer> = {}
): MerchantOffer[] {
  return [
    {
      id: 'offer-laptop-1-cps',
      product_id: 'mp-laptop-1',
      master_product_id: 'mp-laptop-1',
      platform: 'cellphones',
      merchant_name: 'CellphoneS Official',
      price_current: 21_990_000,
      price_original: 25_990_000,
      in_stock: true,
      availability: 'in_stock',
      is_official: true,
      is_trusted: true,
      verified_safe: true,
      trust_score: 94,
      url: 'https://cellphones.com.vn/asus-zenbook-14-oled.html',
      observed_at: '2026-12-27T23:30:00.000Z',
      updated_at: '2026-12-27T23:30:00.000Z',
      merchant: {
        id: 'merch-cps',
        name: 'CellphoneS Official',
        platform: 'cellphones',
        is_official: true,
        trust_score: 94,
        risk_score: 5,
        dosafe_risk_score: 5,
        dosafe_risk_known: true,
        review_risk_score: 8,
      },
      ...overrides,
    } as unknown as MerchantOffer,
    {
      id: 'offer-laptop-1-fpt',
      product_id: 'mp-laptop-1',
      master_product_id: 'mp-laptop-1',
      platform: 'fptshop',
      merchant_name: 'FPT Shop',
      price_current: 23_990_000,
      price_original: 25_990_000,
      in_stock: true,
      availability: 'in_stock',
      is_official: true,
      is_trusted: true,
      verified_safe: true,
      trust_score: 92,
      url: 'https://fptshop.com.vn/asus-zenbook-14-oled',
      observed_at: '2026-12-27T22:00:00.000Z',
      updated_at: '2026-12-27T22:00:00.000Z',
      merchant: {
        id: 'merch-fpt',
        name: 'FPT Shop',
        platform: 'fptshop',
        is_official: true,
        trust_score: 92,
        risk_score: 6,
        dosafe_risk_score: 6,
        dosafe_risk_known: true,
        review_risk_score: 9,
      },
    } as unknown as MerchantOffer,
  ];
}

function makeMockReaders(): Partial<McpDataReaders> {
  return {
    nowIso: () => FIXED_NOW_ISO,
    getCachedMasterProducts: async () => [makeLaptopProduct()],
    getMasterProductOffersBatch: async () =>
      new Map([['mp-laptop-1', makeLaptopOffers()]]),
    getCachedCategorySlugById: async () =>
      new Map([['cat-laptops', 'laptops']]),
    getItemLinksForMasters: async () => new Map(),
  };
}

describe('DOS/Rate#5952 match_shopping_intent MCP tool & build-shopping-plan prompt', () => {
  it('registers tool #20 with strictly read-only annotations and prompt #4', async () => {
    assert.equal(MCP_TOOL_DEFINITIONS.length, 21);
    const tool = MCP_TOOL_DEFINITIONS.find(
      (def) => def.name === 'match_shopping_intent'
    );
    assert.ok(tool, 'match_shopping_intent must be registered');
    assert.deepEqual(tool.annotations, {
      title: 'Match Natural-Language Shopping Intent',
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    });

    assert.equal(MCP_PROMPT_DEFINITIONS.length, 6);
    const prompt = MCP_PROMPT_DEFINITIONS.find(
      (def) => def.name === 'build-shopping-plan'
    );
    assert.ok(prompt, 'build-shopping-plan prompt must be registered');
    assert.deepEqual(
      prompt.arguments.map((a) => [a.name, a.required]),
      [
        ['goal', true],
        ['budget_vnd', false],
        ['locale', false],
      ]
    );
  });

  it('merges structured overrides over parsed intent and clears conflicting minPriceVnd', () => {
    const parsed = parseShoppingIntent('laptop 15tr den 25tr RAM 8GB', 'vi');
    const merged = mergeShoppingIntentCriteria(parsed.criteria, {
      category: 'laptops',
      max_price_vnd: 12_000_000,
      min_ram_gb: 16,
      min_storage_gb: 512,
      trusted_only: true,
      genuine_deals_only: true,
      min_stars_5: 4.35,
    });
    assert.equal(merged.categorySlug, 'laptops');
    assert.equal(merged.minPriceVnd, null);
    assert.equal(merged.maxPriceVnd, 12_000_000);
    assert.equal(merged.minRamGb, 16);
    assert.equal(merged.minStorageGb, 512);
    assert.equal(merged.trustedMerchantsOnly, true);
    assert.equal(merged.genuineDealsOnly, true);
    assert.equal(merged.minStars5, 4.4);
  });

  it('canonicalizes product URLs strictly to https://rate.vn', () => {
    assert.equal(
      toCanonicalRateCitationUrl('/laptops/asus-zenbook-14-oled-16gb-512gb'),
      'https://rate.vn/laptops/asus-zenbook-14-oled-16gb-512gb'
    );
    assert.equal(
      toCanonicalRateCitationUrl('https://evil.example/laptops/fake'),
      'https://rate.vn'
    );
    assert.equal(
      toCanonicalRateCitationUrl('javascript:alert(1)'),
      'https://rate.vn'
    );
  });

  it('executes match_shopping_intent via JSON-RPC tools/call returning 5-star ratings and canonical URLs', async () => {
    const res = await handleMcpHttpPost(
      makeMcpRequest(
        JSON.stringify({
          jsonrpc: '2.0',
          id: 'intent-1',
          method: 'tools/call',
          params: {
            name: 'match_shopping_intent',
            arguments: {
              query: 'laptop 16GB RAM dưới 25tr uy tín',
              locale: 'vi',
              limit: 5,
            },
          },
        })
      ),
      { readers: makeMockReaders() }
    );
    assert.equal(res.status, 200);
    const json = (await res.json()) as {
      result: {
        isError?: boolean;
        content: Array<{ type: string; text: string }>;
        structuredContent: Record<string, unknown>;
      };
    };
    assert.equal(json.result.isError, undefined);
    const payload = json.result.structuredContent;
    assert.equal(payload.ok, true);
    assert.equal(payload.tool, 'match_shopping_intent');
    assert.equal(payload.locale, 'vi');
    assert.equal(payload.count, 1);

    const matches = payload.matches as Array<Record<string, unknown>>;
    assert.equal(matches.length, 1);
    const top = matches[0]!;
    assert.equal(
      top.canonical_citation_url,
      'https://rate.vn/laptops/asus-zenbook-14-oled-16gb-512gb'
    );
    assert.equal(top.rating_stars_5, 4.6);
    assert.equal(top.rating_stars_text, '★ 4.6');
    assert.equal(top.expert_stars_5, 4.5);
    assert.equal(top.expert_stars_text, '★ 4.5');
    assert.ok(top.best_offer && typeof top.best_offer === 'object');
    assert.equal(typeof top.deal_verdict, 'string');

    const serialized = json.result.content[0]!.text;
    assert.equal(TEN_SCALE_FORBIDDEN_RE.test(serialized), false);
    assert.equal(/[\u2013\u2014]/.test(serialized), false);

    const markdown = payload.summary_markdown as string;
    assert.ok(
      markdown.includes(
        'https://rate.vn/laptops/asus-zenbook-14-oled-16gb-512gb'
      )
    );
    assert.ok(markdown.includes('★ 4.6'));
    assert.equal(TEN_SCALE_FORBIDDEN_RE.test(markdown), false);
    assert.equal(/[\u2013\u2014]/.test(markdown), false);
  });

  it('formats empty match markdown cleanly in English', () => {
    const md = formatShoppingIntentMarkdown(
      {
        locale: 'en',
        criteria: {
          categorySlug: 'laptops',
          minPriceVnd: null,
          maxPriceVnd: 10_000_000,
          minRamGb: 32,
          minStorageGb: null,
          brands: [],
          trustedMerchantsOnly: true,
          genuineDealsOnly: true,
          minStars5: 4.8,
          keywords: [],
        },
        summaryChips: [{ key: 'cat', kind: 'category', label: 'Laptops' }],
        totalCandidatesScanned: 12,
        count: 0,
        matches: [],
        freshness: 'unknown',
      },
      '32GB laptop under 10M'
    );
    assert.ok(md.includes('Shopping intent matches'));
    assert.ok(md.includes('No verified in-stock products matched'));
    assert.equal(/[\u2013\u2014]/.test(md), false);
  });

  it('preserves Expert / Chuyen gia label when rendering expert-only fallback ratings', async () => {
    const expertOnlyItem = {
      masterProductId: 'mp-exp-1',
      slug: 'expert-only-laptop',
      name: 'Expert Only Laptop',
      displayName: 'Expert Only Laptop',
      brand: 'ASUS',
      categorySlug: 'laptops' as const,
      productHref: '/laptops/expert-only-laptop',
      imageUrl: null,
      currency: 'VND' as const,
      lowestVerifiedPriceVnd: 19_990_000,
      maxPriceVnd: 21_990_000,
      ramGb: 16,
      storageGb: 512,
      ratingStars5: 4.5,
      buyerStars5: null,
      reviewCount: 0,
      expertStars5: 4.5,
      merchantCount: 2,
      platformCount: 2,
      bestOffer: null,
      dealVerdict: 'none' as const,
      savingsVsMedianPct: null,
      savingsVsMedianVnd: null,
      matchedTags: [],
      matchScore: 70,
      observedAt: FIXED_NOW_ISO,
    };

    const viMd = formatShoppingIntentMarkdown(
      {
        locale: 'vi',
        criteria: {
          categorySlug: 'laptops',
          minPriceVnd: null,
          maxPriceVnd: 25_000_000,
          minRamGb: null,
          minStorageGb: null,
          brands: [],
          trustedMerchantsOnly: false,
          genuineDealsOnly: false,
          minStars5: null,
          keywords: [],
        },
        summaryChips: [],
        totalCandidatesScanned: 1,
        count: 1,
        matches: [expertOnlyItem],
        freshness: FIXED_NOW_ISO,
      },
      'laptop'
    );
    assert.ok(viMd.includes('Chuyên gia ★ 4.5'));
    assert.equal(TEN_SCALE_FORBIDDEN_RE.test(viMd), false);

    const enMd = formatShoppingIntentMarkdown(
      {
        locale: 'en',
        criteria: {
          categorySlug: 'laptops',
          minPriceVnd: null,
          maxPriceVnd: 25_000_000,
          minRamGb: null,
          minStorageGb: null,
          brands: [],
          trustedMerchantsOnly: false,
          genuineDealsOnly: false,
          minStars5: null,
          keywords: [],
        },
        summaryChips: [],
        totalCandidatesScanned: 1,
        count: 1,
        matches: [expertOnlyItem],
        freshness: FIXED_NOW_ISO,
      },
      'laptop'
    );
    assert.ok(enMd.includes('Expert ★ 4.5'));
    assert.equal(TEN_SCALE_FORBIDDEN_RE.test(enMd), false);

    const res = await executeMatchShoppingIntent(
      MatchShoppingIntentInputSchema.parse({
        query: 'laptop 16GB RAM dưới 25tr',
        locale: 'vi',
      }),
      {
        nowIso: () => FIXED_NOW_ISO,
        getCachedMasterProducts: async () => [
          makeLaptopProduct({
            rating_score: null,
            user_rating_weighted: null,
            average_rating: null,
            total_reviews: 0,
            authentic_review_count: 0,
            expert_rating: 9.0,
          } as unknown as Partial<MasterProduct>),
        ],
        getMasterProductOffersBatch: async () =>
          new Map([['mp-laptop-1', makeLaptopOffers()]]),
        getCachedCategorySlugById: async () =>
          new Map([['cat-laptops', 'laptops']]),
        getItemLinksForMasters: async () => new Map(),
      }
    );
    const matches = res.structuredContent.matches as Array<
      Record<string, unknown>
    >;
    assert.equal(matches.length, 1);
    assert.equal(matches[0]!.rating_source, 'expert');
    assert.equal(matches[0]!.rating_stars_text, 'Chuyên gia ★ 4.5');
    assert.ok(
      String(res.structuredContent.summary_markdown).includes(
        'Chuyên gia ★ 4.5'
      )
    );
  });

  it('rejects invalid, oversized, non-retail, and prototype-polluting inputs cleanly', async () => {
    const invalidInputs: unknown[] = [
      { query: '' },
      { query: 'a'.repeat(301) },
      { query: 'hello\u0000world' },
      { query: 'laptop', category: 'restaurants' },
      { query: 'laptop', min_stars_5: 5.5 },
      { query: 'laptop', min_stars_5: 0 },
      { query: 'laptop', limit: 0 },
      { query: 'laptop', limit: 21 },
      { query: 'laptop', locale: 'fr' },
      { query: 'laptop', constructor: { polluted: true } },
    ];
    for (const candidate of invalidInputs) {
      const parsed = MatchShoppingIntentInputSchema.safeParse(candidate);
      assert.equal(
        parsed.success,
        false,
        `expected rejection for ${JSON.stringify(candidate)}`
      );
    }

    const protoRes = await handleMcpHttpPost(
      makeMcpRequest(
        '{"jsonrpc":"2.0","id":"proto-1","method":"tools/call","params":{"name":"match_shopping_intent","arguments":{"query":"laptop","__proto__":{"polluted":true}}}}'
      ),
      { readers: makeMockReaders() }
    );
    assert.ok(
      protoRes.status === 400 || protoRes.status === 200,
      `expected structured rejection status for __proto__, got ${protoRes.status}`
    );
    const protoJson = (await protoRes.json()) as {
      error?: { code: number; message: string };
    };
    assert.ok(
      protoJson.error?.code === -32600 || protoJson.error?.code === -32602,
      `expected JSON-RPC -32600 or -32602, got ${String(protoJson.error?.code)}`
    );
    assert.equal(({} as Record<string, unknown>).polluted, undefined);

    const usdRes = await executeMatchShoppingIntent(
      MatchShoppingIntentInputSchema.parse({
        query: 'laptop under 800 USD',
        locale: 'en',
      }),
      makeMockReaders()
    );
    assert.equal(usdRes.isError, true);
    assert.equal(usdRes.structuredContent.ok, false);
    assert.match(String(usdRes.structuredContent.error), /USD/i);

    const emptyCriteriaRes = await executeMatchShoppingIntent(
      MatchShoppingIntentInputSchema.parse({
        query: 'find good best',
        locale: 'en',
      }),
      makeMockReaders()
    );
    assert.equal(emptyCriteriaRes.isError, true);
    assert.equal(emptyCriteriaRes.structuredContent.ok, false);
  });

  it('returns multi-step workflow for build-shopping-plan prompt and validates args', async () => {
    const okRes = await handleMcpHttpPost(
      makeMcpRequest(
        JSON.stringify({
          jsonrpc: '2.0',
          id: 'prompt-plan-1',
          method: 'prompts/get',
          params: {
            name: 'build-shopping-plan',
            arguments: {
              goal: 'laptop 16GB RAM dưới 25tr giảm giá thật',
              budget_vnd: '24000000',
              locale: 'vi',
            },
          },
        })
      ),
      { readers: makeMockReaders() }
    );
    assert.equal(okRes.status, 200);
    const okJson = (await okRes.json()) as {
      result: {
        description: string;
        messages: Array<{
          role: string;
          content: { type: string; text: string };
        }>;
      };
    };
    const text = okJson.result.messages[0]!.content.text;
    assert.ok(text.includes('match_shopping_intent'));
    assert.ok(text.includes('compare_devices_by_use_case'));
    assert.ok(text.includes('get_22_store_offers_and_price_truth'));
    assert.ok(text.includes('get_merchant_trust_profile'));
    assert.ok(text.includes('optimize_combo_cart'));
    assert.ok(text.includes('max_price_vnd: 24000000'));
    assert.ok(text.includes('★ X.X/5'));
    assert.equal(/[\u2013\u2014]/.test(text), false);

    const badRes = await handleMcpHttpPost(
      makeMcpRequest(
        JSON.stringify({
          jsonrpc: '2.0',
          id: 'prompt-plan-bad',
          method: 'prompts/get',
          params: {
            name: 'build-shopping-plan',
            arguments: { budget_vnd: '-500' },
          },
        })
      ),
      { readers: makeMockReaders() }
    );
    const badJson = (await badRes.json()) as { error?: { code: number } };
    assert.equal(badJson.error?.code, -32602);

    // Reject budgets strictly below shared MIN_SHOPPING_BUDGET_VND (1,000 VND)
    for (const tooLow of ['0', '1', '999']) {
      const lowRes = await handleMcpHttpPost(
        makeMcpRequest(
          JSON.stringify({
            jsonrpc: '2.0',
            id: `prompt-plan-low-${tooLow}`,
            method: 'prompts/get',
            params: {
              name: 'build-shopping-plan',
              arguments: {
                goal: 'laptop 16GB RAM',
                budget_vnd: tooLow,
                locale: 'en',
              },
            },
          })
        ),
        { readers: makeMockReaders() }
      );
      const lowJson = (await lowRes.json()) as {
        error?: { code: number; message: string };
      };
      assert.equal(lowJson.error?.code, -32602);
      if (tooLow !== '0') {
        assert.ok(
          lowJson.error?.message.includes(String(MIN_SHOPPING_BUDGET_VND)),
          `expected budget_vnd=${tooLow} error to reference ${MIN_SHOPPING_BUDGET_VND}`
        );
      }
    }

    // Exact floor (1,000 VND) is accepted
    const minRes = await handleMcpHttpPost(
      makeMcpRequest(
        JSON.stringify({
          jsonrpc: '2.0',
          id: 'prompt-plan-min',
          method: 'prompts/get',
          params: {
            name: 'build-shopping-plan',
            arguments: {
              goal: 'laptop 16GB RAM',
              budget_vnd: String(MIN_SHOPPING_BUDGET_VND),
              locale: 'en',
            },
          },
        })
      ),
      { readers: makeMockReaders() }
    );
    const minJson = (await minRes.json()) as {
      result?: { messages: Array<{ content: { text: string } }> };
    };
    assert.ok(
      minJson.result?.messages[0]?.content.text.includes('max_price_vnd: 1000')
    );

    // Ensure Workflow Steps do not promise EU Omnibus verification from match_shopping_intent
    const workflowSection =
      text.split('Mandatory Grounding, Rating & Safety Rules:')[0] ?? text;
    assert.equal(/omnibus/i.test(workflowSection), false);
    assert.ok(workflowSection.includes('current-market price comparisons'));
  });

  it('uses honest current-market comparison wording with zero historical-low or EU Omnibus overclaims (DOS/Rate#5986)', async () => {
    assert.equal(
      mapCurrentMarketDealVerdict('all_time_low'),
      'lowest_current_price'
    );
    assert.equal(
      mapCurrentMarketDealVerdict('genuine_deal'),
      'below_current_median'
    );
    assert.equal(
      mapCurrentMarketDealVerdict('fake_sale_trap'),
      'fake_sale_warning'
    );
    assert.equal(mapCurrentMarketDealVerdict('none'), 'none');

    const toolDef = MCP_TOOL_DEFINITIONS.find(
      (def) => def.name === 'match_shopping_intent'
    );
    assert.ok(toolDef);
    assert.equal(/omnibus/i.test(toolDef.description), false);
    assert.equal(/all-time low|all_time_low/i.test(toolDef.description), false);

    const localesDir = path.resolve(
      path.dirname(fileURLToPath(import.meta.url)),
      '../../../../locales'
    );
    for (const localeFile of ['en.json', 'vi.json']) {
      const messages = JSON.parse(
        fs.readFileSync(path.join(localesDir, localeFile), 'utf8')
      ) as { developers?: { mcpTools?: Record<string, string> } };
      const copy = messages.developers?.mcpTools?.match_shopping_intent ?? '';
      assert.ok(copy.length > 0, `${localeFile} copy missing`);
      assert.equal(/omnibus/i.test(copy), false);
      assert.equal(/all-time low|đáy lịch sử/i.test(copy), false);
    }

    const baseItem = {
      masterProductId: 'mp-low-1',
      slug: 'budget-laptop-16gb',
      name: 'Budget Laptop 16GB',
      displayName: 'Budget Laptop 16GB',
      brand: 'ASUS',
      categorySlug: 'laptops' as const,
      productHref: '/laptops/budget-laptop-16gb',
      imageUrl: null,
      currency: 'VND' as const,
      lowestVerifiedPriceVnd: 15_990_000,
      maxPriceVnd: 18_990_000,
      ramGb: 16,
      storageGb: 512,
      ratingStars5: 4.5,
      buyerStars5: 4.5,
      reviewCount: 12,
      expertStars5: null,
      merchantCount: 4,
      platformCount: 3,
      bestOffer: null,
      dealVerdict: 'all_time_low' as const,
      savingsVsMedianPct: 8.5,
      savingsVsMedianVnd: 1_500_000,
      matchedTags: [],
      matchScore: 88,
      observedAt: FIXED_NOW_ISO,
    };
    const makePayload = (locale: 'vi' | 'en') => ({
      locale,
      criteria: {
        categorySlug: 'laptops' as const,
        minPriceVnd: null,
        maxPriceVnd: 20_000_000,
        minRamGb: 16,
        minStorageGb: null,
        brands: [],
        trustedMerchantsOnly: false,
        genuineDealsOnly: false,
        minStars5: null,
        keywords: [],
      },
      summaryChips: [],
      totalCandidatesScanned: 1,
      count: 1,
      matches: [baseItem],
      freshness: FIXED_NOW_ISO,
    });

    const enMd = formatShoppingIntentMarkdown(makePayload('en'), 'laptop');
    assert.ok(enMd.includes('Lowest current price'));
    assert.ok(enMd.includes('8.5% below current median'));
    assert.equal(/all-time low|đáy lịch sử|omnibus/i.test(enMd), false);

    const viMd = formatShoppingIntentMarkdown(makePayload('vi'), 'laptop');
    assert.ok(viMd.includes('Thấp nhất hiện tại'));
    assert.ok(viMd.includes('Thấp hơn trung vị hiện tại 8.5%'));
    assert.equal(/all-time low|đáy lịch sử|omnibus/i.test(viMd), false);

    // Runtime structured output with 3+ current offers triggering matcher all_time_low
    const threeOffers: MerchantOffer[] = [
      ...makeLaptopOffers(),
      {
        id: 'offer-laptop-1-tgdd',
        product_id: 'mp-laptop-1',
        master_product_id: 'mp-laptop-1',
        platform: 'tgdd',
        merchant_name: 'The Gioi Di Dong',
        price_current: 24_990_000,
        price_original: 25_990_000,
        in_stock: true,
        availability: 'in_stock',
        is_official: true,
        is_trusted: true,
        verified_safe: true,
        trust_score: 93,
        url: 'https://thegioididong.com/asus-zenbook-14-oled',
        observed_at: '2026-12-27T21:00:00.000Z',
        updated_at: '2026-12-27T21:00:00.000Z',
        merchant: {
          id: 'merch-tgdd',
          name: 'The Gioi Di Dong',
          platform: 'tgdd',
          is_official: true,
          trust_score: 93,
          risk_score: 4,
          dosafe_risk_score: 4,
          dosafe_risk_known: true,
          review_risk_score: 7,
        },
      } as unknown as MerchantOffer,
    ];
    const execRes = await executeMatchShoppingIntent(
      MatchShoppingIntentInputSchema.parse({
        query: 'laptop 16GB RAM dưới 25tr',
        locale: 'en',
      }),
      {
        ...makeMockReaders(),
        getMasterProductOffersBatch: async () =>
          new Map([['mp-laptop-1', threeOffers]]),
      }
    );
    const matches = execRes.structuredContent.matches as Array<
      Record<string, unknown>
    >;
    assert.equal(matches.length, 1);
    assert.equal(matches[0]!.deal_verdict, 'lowest_current_price');
    assert.equal(matches[0]!.deal_verdict_label, 'Lowest current price');
    assert.equal(matches[0]!.deal_comparison_scope, 'current_market_offers');
    assert.equal(
      /all_time_low|all-time low|đáy lịch sử|omnibus/i.test(
        execRes.content[0]!.text
      ),
      false
    );
  });

  it('exposes match-shopping-intent skill in agent-card.json and 21 tools + 4 prompts in mcp discovery docs', async () => {
    const agentCard = (await (await agentCardRoute.GET()).json()) as {
      skills: Array<{ id: string }>;
    };
    assert.ok(
      agentCard.skills.some((skill) => skill.id === 'match-shopping-intent'),
      'agent-card.json must include match-shopping-intent skill'
    );

    const mcpJson = (await (await legacyMcpRoute.GET()).json()) as {
      tools: Array<{ name: string }>;
      prompts: Array<{ name: string }>;
    };
    assert.equal(mcpJson.tools.length, 21);
    assert.equal(mcpJson.prompts.length, 6);
    assert.ok(mcpJson.tools.some((t) => t.name === 'match_shopping_intent'));
    assert.ok(mcpJson.prompts.some((p) => p.name === 'build-shopping-plan'));

    const serverCard = (await (await serverCardRoute.GET()).json()) as {
      tools: Array<{ name: string }>;
      prompts: Array<{ name: string }>;
    };
    assert.equal(serverCard.tools.length, 21);
    assert.equal(serverCard.prompts.length, 6);
    assert.ok(serverCard.tools.some((t) => t.name === 'match_shopping_intent'));
    assert.ok(serverCard.prompts.some((p) => p.name === 'build-shopping-plan'));
  });

  it('enforces shared deployment quota and fails closed before running matcher', async () => {
    let matcherCalls = 0;
    const baseReaders: Partial<McpDataReaders> = {
      ...makeMockReaders(),
      getCachedMasterProducts: async () => {
        matcherCalls += 1;
        return [makeLaptopProduct()];
      },
    };
    const makeCallBody = () =>
      JSON.stringify({
        jsonrpc: '2.0',
        id: 'quota-test',
        method: 'tools/call',
        params: {
          name: 'match_shopping_intent',
          arguments: { query: 'laptop 16GB RAM', locale: 'en' },
        },
      });

    // 1. Client-scope quota exhausted -> HTTP 429, JSON-RPC -32029, Retry-After + RateLimit-* headers
    const res429 = await handleMcpHttpPost(
      makeMcpRequest(makeCallBody(), '198.51.100.81'),
      {
        readers: {
          ...baseReaders,
          checkIntentMatchDeploymentQuota: async () => ({
            allowed: false,
            limit: 20,
            remaining: 0,
            resetSeconds: 42,
            scope: 'client',
          }),
        },
      }
    );
    assert.equal(res429.status, 429);
    assert.equal(res429.headers.get('Retry-After'), '42');
    assert.equal(res429.headers.get('RateLimit-Limit'), '20');
    assert.equal(res429.headers.get('RateLimit-Remaining'), '0');
    assert.equal(res429.headers.get('RateLimit-Reset'), '42');
    const json429 = (await res429.json()) as {
      error?: { code: number; message?: string; data?: { code?: string } };
    };
    assert.equal(json429.error?.code, -32029);
    assert.equal(
      json429.error?.message,
      `Rate limit exceeded. Maximum ${INTENT_MATCH_CLIENT_LIMIT_PER_MIN} shopping intent match requests per minute.`
    );
    assert.equal(json429.error?.data?.code, 'RATE_LIMIT_EXCEEDED');
    assert.equal(matcherCalls, 0);

    // 1b. Deployment-scope quota exhausted -> HTTP 429, Retry-After only (omit client RateLimit-* / RateLimit-Policy)
    const res429Deployment = await handleMcpHttpPost(
      makeMcpRequest(makeCallBody(), '198.51.100.85'),
      {
        readers: {
          ...baseReaders,
          checkIntentMatchDeploymentQuota: async () =>
            ({
              allowed: false,
              limit: 20,
              remaining: 0,
              resetSeconds: 31,
              windowSeconds: 60,
              scope: 'deployment',
            }) as unknown as {
              allowed: boolean;
              limit: number;
              remaining: number;
              resetSeconds: number;
              scope: 'deployment';
            },
        },
      }
    );
    assert.equal(res429Deployment.status, 429);
    assert.equal(res429Deployment.headers.get('Retry-After'), '31');
    assert.equal(res429Deployment.headers.get('RateLimit-Limit'), null);
    assert.equal(res429Deployment.headers.get('RateLimit-Remaining'), null);
    assert.equal(res429Deployment.headers.get('RateLimit-Reset'), null);
    assert.equal(res429Deployment.headers.get('RateLimit-Policy'), null);
    const json429Deployment = (await res429Deployment.json()) as {
      error?: {
        code: number;
        message?: string;
        data?: { code?: string; retryAfterSeconds?: number };
      };
    };
    assert.equal(json429Deployment.error?.code, -32029);
    assert.equal(
      json429Deployment.error?.message,
      'Shopping intent matching is temporarily at deployment capacity. Please retry shortly.'
    );
    assert.equal(json429Deployment.error?.data?.code, 'RATE_LIMIT_EXCEEDED');
    assert.equal(json429Deployment.error?.data?.retryAfterSeconds, 31);
    assert.equal(matcherCalls, 0);

    // 1c. Inherited Object.prototype.scope cannot suppress client-scope RateLimit-* headers or rewrite copy
    const proto = Object.prototype as Record<string, unknown>;
    const hadScopeProp = Object.prototype.hasOwnProperty.call(proto, 'scope');
    const prevScopeDesc = Object.getOwnPropertyDescriptor(proto, 'scope');
    Object.defineProperty(proto, 'scope', {
      value: 'deployment',
      configurable: true,
      writable: true,
    });
    try {
      const res429Polluted = await handleMcpHttpPost(
        makeMcpRequest(makeCallBody(), '198.51.100.86'),
        {
          readers: {
            ...baseReaders,
            checkIntentMatchDeploymentQuota: async () => ({
              allowed: false,
              limit: 20,
              remaining: 0,
              resetSeconds: 29,
            }),
          },
        }
      );
      assert.equal(res429Polluted.status, 429);
      assert.equal(res429Polluted.headers.get('Retry-After'), '29');
      assert.equal(res429Polluted.headers.get('RateLimit-Limit'), '20');
      assert.equal(res429Polluted.headers.get('RateLimit-Remaining'), '0');
      assert.equal(res429Polluted.headers.get('RateLimit-Reset'), '29');
      const json429Polluted = (await res429Polluted.json()) as {
        error?: { code: number; message?: string };
      };
      assert.equal(
        json429Polluted.error?.message,
        `Rate limit exceeded. Maximum ${INTENT_MATCH_CLIENT_LIMIT_PER_MIN} shopping intent match requests per minute.`
      );
      assert.equal(matcherCalls, 0);
    } finally {
      if (hadScopeProp && prevScopeDesc) {
        Object.defineProperty(proto, 'scope', prevScopeDesc);
      } else {
        delete proto.scope;
      }
    }

    // 2. Shared quota store unavailable -> fail closed HTTP 503
    const res503Store = await handleMcpHttpPost(
      makeMcpRequest(makeCallBody(), '198.51.100.82'),
      {
        readers: {
          ...baseReaders,
          checkIntentMatchDeploymentQuota: async () => ({
            allowed: false,
            quotaStoreUnavailable: true,
            limit: 20,
            remaining: 0,
            resetSeconds: 17,
          }),
        },
      }
    );
    assert.equal(res503Store.status, 503);
    assert.equal(res503Store.headers.get('Retry-After'), '17');
    assert.equal(matcherCalls, 0);

    // 3. Shared quota throws -> fail closed HTTP 503
    const res503Throw = await handleMcpHttpPost(
      makeMcpRequest(makeCallBody(), '198.51.100.83'),
      {
        readers: {
          ...baseReaders,
          checkIntentMatchDeploymentQuota: async () => {
            throw new Error('cache offline');
          },
        },
      }
    );
    assert.equal(res503Throw.status, 503);
    assert.equal(res503Throw.headers.get('Retry-After'), '5');
    assert.equal(matcherCalls, 0);

    // 4. Malformed quota envelope -> fail closed HTTP 503
    const res503Malformed = await handleMcpHttpPost(
      makeMcpRequest(makeCallBody(), '198.51.100.84'),
      {
        readers: {
          ...baseReaders,
          checkIntentMatchDeploymentQuota: async () =>
            null as unknown as {
              allowed: boolean;
              limit: number;
              remaining: number;
              resetSeconds: number;
            },
        },
      }
    );
    assert.equal(res503Malformed.status, 503);
    assert.equal(res503Malformed.headers.get('Retry-After'), '5');
    assert.equal(matcherCalls, 0);
  });

  it('truncates astral emoji and flag sequences without lone surrogates at maxLen and markdown caps (DOS/Rate#6157)', async () => {
    const baseCriteria = {
      categorySlug: 'smartphones' as const,
      minPriceVnd: null,
      maxPriceVnd: 30_000_000,
      minRamGb: null,
      minStorageGb: null,
      brands: [],
      trustedMerchantsOnly: false,
      genuineDealsOnly: false,
      minStars5: null,
      keywords: [],
    };
    const makeMatchItem = (
      overrides: Partial<{
        slug: string;
        displayName: string;
        productHref: string;
        merchantName: string;
      }> = {}
    ) => ({
      masterProductId: 'mp-utf16-1',
      slug: overrides.slug ?? 'utf16-phone',
      name: 'UTF16 Phone',
      displayName: overrides.displayName ?? 'UTF16 Phone',
      brand: 'Apple',
      categorySlug: 'smartphones' as const,
      productHref: overrides.productHref ?? '/smartphones/utf16-phone',
      imageUrl: null,
      currency: 'VND' as const,
      lowestVerifiedPriceVnd: 20_000_000,
      maxPriceVnd: 22_000_000,
      ramGb: 8,
      storageGb: 256,
      ratingStars5: 4.5,
      buyerStars5: 4.5,
      reviewCount: 10,
      expertStars5: null,
      merchantCount: 2,
      platformCount: 2,
      bestOffer: {
        id: 'offer-utf16-1',
        platform: 'shopee',
        merchantName: overrides.merchantName ?? 'Official Store',
        priceVnd: 20_000_000,
        originalPriceVnd: 22_000_000,
        isOfficialMall: true,
        isTrustedMerchant: true,
        verifiedSafe: true,
        trustScore: 95,
        url: 'https://shopee.vn/utf16-phone',
      },
      dealVerdict: 'none' as const,
      savingsVsMedianPct: null,
      savingsVsMedianVnd: null,
      matchedTags: [],
      matchScore: 80,
      observedAt: FIXED_NOW_ISO,
    });

    const sanitizeCases: Array<{
      label: string;
      emoji: string;
      padOffset: number;
      expectedSuffix: string;
    }> = [
      {
        label: 'fire emoji straddling cap',
        emoji: '🔥',
        padOffset: 1,
        expectedSuffix: '',
      },
      {
        label: 'phone emoji straddling cap',
        emoji: '📱',
        padOffset: 1,
        expectedSuffix: '',
      },
      {
        label: 'VN flag first pair straddling cap',
        emoji: '🇻🇳',
        padOffset: 1,
        expectedSuffix: '',
      },
      {
        label: 'VN flag second pair straddling cap',
        emoji: '🇻🇳',
        padOffset: 3,
        expectedSuffix: '\uD83C\uDDFB',
      },
    ];

    for (const tc of sanitizeCases) {
      const query = `${'q'.repeat(300 - tc.padOffset)}${tc.emoji}`;
      const displayName = `${'d'.repeat(160 - tc.padOffset)}${tc.emoji}`;
      const chipLabel = `${'c'.repeat(80 - tc.padOffset)}${tc.emoji}`;
      const md = formatShoppingIntentMarkdown(
        {
          locale: 'en',
          criteria: baseCriteria,
          summaryChips: [{ key: 'cat', kind: 'category', label: chipLabel }],
          totalCandidatesScanned: 1,
          count: 1,
          matches: [
            makeMatchItem({
              displayName,
              merchantName: `${'m'.repeat(120 - tc.padOffset)}${tc.emoji}`,
            }),
          ],
          freshness: FIXED_NOW_ISO,
        },
        query
      );
      assert.equal(LONE_SURROGATE_RE.test(md), false, tc.label);
      assert.ok(md.length <= 4_000, tc.label);
      assert.ok(
        md.includes(
          `### Shopping intent matches: "${'q'.repeat(300 - tc.padOffset)}${tc.expectedSuffix}"`
        ),
        tc.label
      );
      assert.ok(
        md.includes(`\`${'c'.repeat(80 - tc.padOffset)}${tc.expectedSuffix}\``),
        tc.label
      );
      assert.ok(
        md.includes(
          `**[${'d'.repeat(160 - tc.padOffset)}${tc.expectedSuffix}](`
        ),
        tc.label
      );
    }

    // Exercise executeMatchShoppingIntent output shaping (200-char name, 80-char brand, display_name <= 200;
    // merchant_name is pre-truncated to 120 chars by shopping-intent.ts before shapeBestOffer's 160-char cap)
    const execRes = await executeMatchShoppingIntent(
      MatchShoppingIntentInputSchema.parse({
        query: 'laptop 16GB RAM dưới 25tr',
        locale: 'en',
      }),
      {
        ...makeMockReaders(),
        getCachedMasterProducts: async () => [
          makeLaptopProduct({
            name: `16GB 512GB ${'n'.repeat(188)}🔥`,
            brand: `${'b'.repeat(79)}📱`,
          }),
        ],
        getMasterProductOffersBatch: async () =>
          new Map([
            [
              'mp-laptop-1',
              makeLaptopOffers({
                merchant_name: `${'s'.repeat(117)}🇻🇳`,
                merchant: {
                  id: 'merch-cps',
                  name: `${'s'.repeat(117)}🇻🇳`,
                  platform: 'cellphones',
                  is_official: true,
                  trust_score: 94,
                  risk_score: 5,
                  dosafe_risk_score: 5,
                  dosafe_risk_known: true,
                  review_risk_score: 8,
                },
              } as unknown as Partial<MerchantOffer>),
            ],
          ]),
      }
    );
    assert.equal(
      execRes.structuredContent.count,
      1,
      JSON.stringify(execRes.structuredContent)
    );
    const shaped = (
      execRes.structuredContent.matches as Array<Record<string, unknown>>
    )[0]!;
    assert.equal(shaped.name, `16GB 512GB ${'n'.repeat(188)}`);
    assert.equal(shaped.display_name, `${'b'.repeat(79)}📱 ${'n'.repeat(118)}`);
    assert.equal(LONE_SURROGATE_RE.test(String(shaped.display_name)), false);
    assert.equal(shaped.brand, 'b'.repeat(79));
    assert.equal(
      (shaped.best_offer as Record<string, unknown>).merchant_name,
      `${'s'.repeat(117)}\uD83C\uDDFB`
    );
    assert.equal(LONE_SURROGATE_RE.test(execRes.content[0]!.text), false);

    // Exercise MAX_SUMMARY_MARKDOWN_CHARS - 3 (3997) boundary directly
    const marker = 'MARKER_6157';
    const probe = formatShoppingIntentMarkdown(
      {
        locale: 'en',
        criteria: baseCriteria,
        summaryChips: [],
        totalCandidatesScanned: 2,
        count: 2,
        matches: [
          makeMatchItem({ productHref: '/smartphones/filler' }),
          makeMatchItem({ slug: 'utf16-target', displayName: marker }),
        ],
        freshness: FIXED_NOW_ISO,
      },
      'smartphones'
    );
    const markerStart = probe.indexOf(marker);
    assert.ok(markerStart > 0);

    const markdownCases: Array<{
      label: string;
      emoji: string;
      targetIdx: number;
      expectedPrefixTail: string;
    }> = [
      {
        label: 'markdown cap splits fire emoji',
        emoji: '🔥',
        targetIdx: 3_996,
        expectedPrefixTail: 'a'.repeat(10),
      },
      {
        label: 'markdown cap splits phone emoji',
        emoji: '📱',
        targetIdx: 3_996,
        expectedPrefixTail: 'a'.repeat(10),
      },
      {
        label: 'markdown cap splits VN flag first pair',
        emoji: '🇻🇳',
        targetIdx: 3_996,
        expectedPrefixTail: 'a'.repeat(10),
      },
      {
        label: 'markdown cap splits VN flag second pair',
        emoji: '🇻🇳',
        targetIdx: 3_994,
        expectedPrefixTail: `${'a'.repeat(10)}\uD83C\uDDFB`,
      },
    ];

    for (const tc of markdownCases) {
      const lead = 'a'.repeat(10);
      const urlPad = tc.targetIdx - lead.length - markerStart;
      assert.ok(urlPad >= 0, tc.label);
      const md = formatShoppingIntentMarkdown(
        {
          locale: 'en',
          criteria: baseCriteria,
          summaryChips: [],
          totalCandidatesScanned: 2,
          count: 2,
          matches: [
            makeMatchItem({
              productHref: `/smartphones/filler${'p'.repeat(urlPad)}`,
            }),
            makeMatchItem({
              slug: 'utf16-target',
              displayName: `${lead}${tc.emoji}${'z'.repeat(10)}`,
            }),
          ],
          freshness: FIXED_NOW_ISO,
        },
        'smartphones'
      );
      assert.ok(md.length <= 4_000, tc.label);
      assert.ok(md.endsWith('...'), tc.label);
      assert.equal(LONE_SURROGATE_RE.test(md), false, tc.label);
      const withoutEllipsis = md.slice(0, -3);
      assert.equal(withoutEllipsis.length, 3_996, tc.label);
      assert.ok(withoutEllipsis.endsWith(tc.expectedPrefixTail), tc.label);
    }
  });
});
