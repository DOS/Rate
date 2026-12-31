import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { NextRequest } from 'next/server';
import * as agentCardRoute from '@/app/.well-known/agent-card.json/route';
import * as legacyMcpRoute from '@/app/.well-known/mcp.json/route';
import * as serverCardRoute from '@/app/.well-known/mcp/server-card.json/route';
import {
  RateDataUnavailableError,
  type MasterProduct,
  type MerchantOffer,
  type ReviewAnalysisSummary,
} from '@/lib/rate-api';
import { BoundedSlidingWindowRateLimiter } from '@/server/rate/api-handler';
import {
  MCP_PROMPT_DEFINITIONS,
  MCP_RESOURCE_DEFINITIONS,
  MCP_RESOURCE_TEMPLATE_DEFINITIONS,
  MCP_TOOL_DEFINITIONS,
  buildRateLlmsFullTxt,
  buildRateLlmsTxt,
  handleMcpHttpPost,
  type McpDataReaders,
} from '@/server/rate/mcp';
import {
  AdviseBuyOrWaitInputSchema,
  executeAdviseBuyOrWait,
  formatBuyOrWaitMarkdown,
} from '@/server/rate/mcp-buy-or-wait';
import type { MasterProductPriceHistoryWindowResult } from '@/server/rate/mcp-insights';

const ANCHOR_MS = Date.parse('2026-12-28T00:00:00.000Z');
const ANCHOR_ISO = new Date(ANCHOR_MS).toISOString();
const DAY_MS = 86_400_000;
const TEN_SCALE_FORBIDDEN_RE = /(?<!\d)\/\s*10(?!\d)|thang\s*10/i;
const TYPOGRAPHIC_DASH_RE = /[\u2013\u2014]/;
const LONE_SURROGATE_RE =
  /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

function makeMcpRequest(
  body: string,
  ip = '198.51.100.77',
  extraHeaders?: Record<string, string>
): NextRequest {
  return new NextRequest('https://rate.vn/api/mcp', {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
      'x-forwarded-for': ip,
      ...extraHeaders,
    },
    body,
  });
}

function makeSampleProduct(slug = 'sony-wh-1000xm5'): MasterProduct {
  return {
    id: '11111111-1111-4111-8111-111111115963',
    slug,
    name: 'Sony WH-1000XM5',
    brand: 'Sony',
    model: 'WH-1000XM5',
    status: 'published',
    specifications: { category_slug: 'earbuds' },
  } as unknown as MasterProduct;
}

function makeOffers(
  priceCurrent: number,
  priceOriginal: number | null = null
): MerchantOffer[] {
  return [
    {
      id: 'offer-1',
      price_current: priceCurrent,
      price_original: priceOriginal,
      availability: 'in_stock',
      observed_at: ANCHOR_ISO,
      merchant: { is_official: true, risk_score: 10 },
    },
  ] as unknown as MerchantOffer[];
}

function makeReviewSummary(): ReviewAnalysisSummary {
  return {
    total_analyzed: 32,
    authentic_pct: 91,
    suspicious_pct: 7,
    fake_pct: 2,
    pros: ['Great ANC'],
    cons: ['Case is bulky'],
    ai_summary: 'Solid flagship headphones',
  };
}

function makeHistoryWindow(
  entries: Array<{ daysAgo: number; price: number; original?: number | null }>,
  options?: { windowTruncated?: boolean }
): MasterProductPriceHistoryWindowResult {
  const prices = entries.map((e) => e.price);
  return {
    points: entries.map((entry, idx) => ({
      id: idx + 1,
      product_id: 'offer-1',
      merchant_name: 'Official Store',
      platform: 'shopee',
      is_official: true,
      price: entry.price,
      price_original: entry.original ?? null,
      recorded_at: new Date(ANCHOR_MS - entry.daysAgo * DAY_MS).toISOString(),
      source: 'crawler',
    })),
    byOffer: {},
    lowestEverPrice: Math.min(...prices),
    lowestEverDate: ANCHOR_ISO,
    lowestEverMerchant: 'Official Store',
    highestEverPrice: Math.max(...prices),
    currentMinPrice: prices[prices.length - 1] ?? null,
    fakeDiscountCount: 0,
    genuineDealCount: 0,
    windowTruncated: options?.windowTruncated ?? false,
  };
}

function makeReaders(options?: {
  product?: MasterProduct | null;
  offers?: MerchantOffer[];
  history?: MasterProductPriceHistoryWindowResult;
  reviews?: ReviewAnalysisSummary;
}): Partial<McpDataReaders> {
  const product =
    options && 'product' in options ? options.product! : makeSampleProduct();
  return {
    nowIso: () => ANCHOR_ISO,
    getCachedMasterProductBySlug: async (slug) =>
      product && product.slug === slug ? product : null,
    getCachedMasterProductOffers: async () =>
      options?.offers ?? makeOffers(6_490_000, 7_490_000),
    getMasterProductPriceHistoryWindow: async () =>
      options?.history ??
      makeHistoryWindow([
        { daysAgo: 60, price: 7_290_000, original: 7_490_000 },
        { daysAgo: 45, price: 7_290_000, original: 7_490_000 },
        { daysAgo: 31, price: 7_290_000, original: 7_490_000 },
        { daysAgo: 20, price: 7_290_000, original: 7_490_000 },
        { daysAgo: 12, price: 7_290_000, original: 7_490_000 },
        { daysAgo: 5, price: 7_290_000, original: 7_490_000 },
        { daysAgo: 0, price: 6_490_000, original: 7_490_000 },
      ]),
    getCachedMasterProductReviewSummary: async () =>
      options?.reviews ?? makeReviewSummary(),
  };
}

describe('DOS/Rate#5963 advise_buy_or_wait MCP tool & A2A skill sync', () => {
  it('registers advise_buy_or_wait as MCP tool #21 with clean read-only metadata', () => {
    assert.equal(MCP_TOOL_DEFINITIONS.length, 21);
    const tool = MCP_TOOL_DEFINITIONS.find(
      (def) => def.name === 'advise_buy_or_wait'
    );
    assert.ok(tool, 'advise_buy_or_wait must be registered');
    assert.equal(tool.annotations.readOnlyHint, true);
    assert.equal(tool.annotations.destructiveHint, false);
    assert.equal(tool.annotations.idempotentHint, true);
    assert.equal(tool.inputSchema.type, 'object');
    assert.ok(
      tool.inputSchema.properties !== null &&
        typeof tool.inputSchema.properties === 'object'
    );
    assert.equal(TYPOGRAPHIC_DASH_RE.test(tool.description), false);
    assert.equal(TEN_SCALE_FORBIDDEN_RE.test(tool.description), false);
  });

  it('executes tools/call returning valid buy_now verdict, confidence, reasons, target price, and canonical URL', async () => {
    const res = await handleMcpHttpPost(
      makeMcpRequest(
        JSON.stringify({
          jsonrpc: '2.0',
          id: 'bow-buy-now',
          method: 'tools/call',
          params: {
            name: 'advise_buy_or_wait',
            arguments: { slug: 'sony-wh-1000xm5', locale: 'en' },
          },
        }),
        '198.51.100.11'
      ),
      { readers: makeReaders() }
    );
    assert.equal(res.status, 200);
    const json = (await res.json()) as {
      result: {
        isError?: boolean;
        structuredContent: Record<string, unknown>;
      };
    };
    assert.equal(json.result.isError, undefined);
    const payload = json.result.structuredContent;
    assert.equal(payload.ok, true);
    assert.equal(payload.tool, 'advise_buy_or_wait');
    assert.equal(payload.slug, 'sony-wh-1000xm5');
    assert.equal(payload.locale, 'en');
    assert.equal(payload.verdict, 'buy_now');
    assert.equal(payload.insufficientData, false);
    assert.equal(typeof payload.confidence, 'number');
    assert.ok((payload.confidence as number) > 0);
    assert.equal(payload.suggestedTargetPriceVnd, 6_490_000);
    assert.ok(Array.isArray(payload.reasons));
    assert.ok((payload.reasons as string[]).length > 0);
    assert.equal(
      payload.canonical_citation_url,
      'https://rate.vn/earbuds/sony-wh-1000xm5'
    );
    const md = String(payload.summary_markdown ?? '');
    assert.ok(md.includes('https://rate.vn/earbuds/sony-wh-1000xm5'));
    assert.equal(TEN_SCALE_FORBIDDEN_RE.test(md), false);
    assert.equal(TYPOGRAPHIC_DASH_RE.test(md), false);
  });

  it('produces good_price, wait_for_drop, and avoid_inflated verdicts cleanly in vi and en', async () => {
    const goodPriceHistory = makeHistoryWindow([
      { daysAgo: 60, price: 6_900_000 },
      { daysAgo: 45, price: 7_000_000 },
      { daysAgo: 31, price: 7_000_000 },
      { daysAgo: 20, price: 7_000_000 },
      { daysAgo: 12, price: 7_000_000 },
      { daysAgo: 5, price: 7_100_000 },
      { daysAgo: 0, price: 7_100_000 },
    ]);
    const goodPriceRes = await executeAdviseBuyOrWait(
      AdviseBuyOrWaitInputSchema.parse({ slug: 'sony-wh-1000xm5' }),
      makeReaders({
        offers: makeOffers(7_100_000),
        history: goodPriceHistory,
      })
    );
    assert.equal(goodPriceRes.structuredContent.locale, 'vi');
    assert.equal(goodPriceRes.structuredContent.verdict, 'good_price');
    assert.equal(
      TYPOGRAPHIC_DASH_RE.test(
        String(goodPriceRes.structuredContent.summary_markdown)
      ),
      false
    );
    assert.equal(
      TEN_SCALE_FORBIDDEN_RE.test(
        String(goodPriceRes.structuredContent.summary_markdown)
      ),
      false
    );

    const waitHistory = makeHistoryWindow([
      { daysAgo: 60, price: 6_500_000 },
      { daysAgo: 45, price: 6_600_000 },
      { daysAgo: 31, price: 6_700_000 },
      { daysAgo: 20, price: 6_800_000 },
      { daysAgo: 12, price: 6_900_000 },
      { daysAgo: 5, price: 7_500_000 },
      { daysAgo: 0, price: 8_200_000 },
    ]);
    const waitRes = await executeAdviseBuyOrWait(
      AdviseBuyOrWaitInputSchema.parse({
        slug: 'sony-wh-1000xm5',
        locale: 'en',
      }),
      makeReaders({
        offers: makeOffers(8_200_000),
        history: waitHistory,
      })
    );
    assert.equal(waitRes.structuredContent.verdict, 'wait_for_drop');
    assert.equal(waitRes.structuredContent.suggestedTargetPriceVnd, 6_700_000);

    const inflatedHistory = makeHistoryWindow([
      { daysAgo: 60, price: 6_500_000 },
      { daysAgo: 45, price: 6_500_000 },
      { daysAgo: 31, price: 6_500_000 },
      { daysAgo: 20, price: 6_500_000 },
      { daysAgo: 12, price: 6_500_000 },
      { daysAgo: 5, price: 6_600_000 },
      { daysAgo: 0, price: 7_800_000, original: 9_900_000 },
    ]);
    const inflatedRes = await executeAdviseBuyOrWait(
      AdviseBuyOrWaitInputSchema.parse({
        slug: 'sony-wh-1000xm5',
        locale: 'en',
      }),
      makeReaders({
        offers: makeOffers(7_800_000, 9_900_000),
        history: inflatedHistory,
      })
    );
    assert.equal(inflatedRes.structuredContent.verdict, 'avoid_inflated');
    assert.equal(
      inflatedRes.structuredContent.suggestedTargetPriceVnd,
      6_500_000
    );
  });

  it('rejects unknown keys, unsafe slugs, invalid locales, and prototype pollution keys', async () => {
    const invalidInputs: unknown[] = [
      {},
      { slug: '' },
      { slug: '   ' },
      { slug: '../etc/passwd' },
      { slug: 'bad slug!' },
      { slug: 'a'.repeat(121) },
      { slug: '__proto__' },
      { slug: 'constructor' },
      { slug: 'prototype' },
      { slug: 'sony-wh-1000xm5', locale: 'cs' },
      { slug: 'sony-wh-1000xm5', extra: true },
      { slug: 'sony-wh-1000xm5', prototype: {} },
      { slug: 'sony-wh-1000xm5', constructor: {} },
    ];
    for (const candidate of invalidInputs) {
      const parsed = AdviseBuyOrWaitInputSchema.safeParse(candidate);
      assert.equal(
        parsed.success,
        false,
        `expected rejection for ${JSON.stringify(candidate)}`
      );
    }

    assert.equal(
      AdviseBuyOrWaitInputSchema.safeParse({ slug: 'a'.repeat(120) }).success,
      true,
      'expected 120-char slug to pass schema validation'
    );

    const protoRes = await handleMcpHttpPost(
      makeMcpRequest(
        '{"jsonrpc":"2.0","id":"bow-proto","method":"tools/call","params":{"name":"advise_buy_or_wait","arguments":{"slug":"sony-wh-1000xm5","__proto__":{"polluted":true}}}}',
        '198.51.100.12'
      ),
      { readers: makeReaders() }
    );
    assert.ok(protoRes.status === 400 || protoRes.status === 200);
    const protoJson = (await protoRes.json()) as {
      error?: { code: number };
    };
    assert.ok(
      protoJson.error?.code === -32600 || protoJson.error?.code === -32602
    );
    assert.equal(({} as Record<string, unknown>).polluted, undefined);
  });

  it('returns structured isError: true on NOT_FOUND and transient outages without leaking secrets', async () => {
    const notFound = await executeAdviseBuyOrWait(
      AdviseBuyOrWaitInputSchema.parse({ slug: 'missing-slug', locale: 'en' }),
      makeReaders({ product: null })
    );
    assert.equal(notFound.isError, true);
    assert.equal(notFound.structuredContent.ok, false);
    assert.equal(notFound.structuredContent.code, 'NOT_FOUND');

    const outage = await executeAdviseBuyOrWait(
      AdviseBuyOrWaitInputSchema.parse({
        slug: 'sony-wh-1000xm5',
        locale: 'en',
      }),
      {
        ...makeReaders(),
        getCachedMasterProductBySlug: async () => {
          throw new RateDataUnavailableError('db offline', {
            message: 'secret_token=should-never-leak',
          });
        },
      }
    );
    assert.equal(outage.isError, true);
    assert.equal(outage.structuredContent.ok, false);
    assert.equal(
      String(outage.structuredContent.error).includes('secret_token'),
      false
    );
  });

  it('sanitizes typographic dashes in formatBuyOrWaitMarkdown and bounds output length', () => {
    const md = formatBuyOrWaitMarkdown({
      slug: 'sony-wh-1000xm5',
      locale: 'en',
      currency: 'VND',
      verdict: 'buy_now',
      dataStatus: 'ok',
      insufficientData: false,
      confidence: 88,
      confidenceBand: 'high',
      suggestedTargetPriceVnd: 6_490_000,
      reasons: [
        'Price dropped \u2014 verified below 30d floor \u2013 rare deal.',
      ],
      signals: {
        omnibusStatus: 'omnibus_30d_certified',
        omnibusVerdict: 'verified_omnibus_reduction',
        isOmnibusCertified: true,
        observedSpanDays: 60,
        validObservationCount: 40,
        percentile90d: 5,
        cycle90dSignal: 'buy_now_floor',
        lowestInStockPriceVnd: 6_490_000,
        claimedOriginalPriceVnd: 7_490_000,
        priorFloorPriceVnd: 7_290_000,
        low90dVnd: 6_490_000,
        high90dVnd: 7_290_000,
        median90dVnd: 7_290_000,
        deltaVsPriorFloorPct: -11,
        claimedVsPriorFloorMarkupPct: 2.7,
        trustedOfferCount: 2,
        inStockOfferCount: 3,
        outOfStockOfferCount: 0,
        reviewTrustStatus: 'verified',
        reviewAuthenticPct: 91,
        reviewTotalAnalyzed: 32,
        stockCount: 3,
        windowTruncated: false,
      },
      observedAt: ANCHOR_ISO,
      canonicalUrl: 'https://evil.example/phish',
    });
    assert.equal(TYPOGRAPHIC_DASH_RE.test(md), false);
    assert.equal(TEN_SCALE_FORBIDDEN_RE.test(md), false);
    assert.equal(md.includes('evil.example'), false);
    assert.ok(md.includes('https://rate.vn'));
    assert.ok(
      md.includes('- Review trust: 91% authentic (32 analyzed)'),
      `expected percent unit in EN review trust summary, got:\n${md}`
    );
    assert.ok(
      md.includes('EU Omnibus 30-day certified'),
      'expected certified Omnibus label when windowTruncated is false and isOmnibusCertified is true'
    );
  });

  it('formats percent units in vi, withholds certified Omnibus label on truncated/uncertified windows, encodes markdown URL parens, and blocks 121-char slugs before quota', async () => {
    const baseSignals = {
      omnibusStatus: 'omnibus_30d_certified' as const,
      omnibusVerdict: 'unverified_window' as const,
      isOmnibusCertified: false,
      observedSpanDays: 60,
      validObservationCount: 40,
      percentile90d: null,
      cycle90dSignal: 'insufficient_data' as const,
      lowestInStockPriceVnd: 6_490_000,
      claimedOriginalPriceVnd: 7_490_000,
      priorFloorPriceVnd: null,
      low90dVnd: null,
      high90dVnd: null,
      median90dVnd: null,
      deltaVsPriorFloorPct: null,
      claimedVsPriorFloorMarkupPct: null,
      trustedOfferCount: 2,
      inStockOfferCount: 3,
      outOfStockOfferCount: 0,
      reviewTrustStatus: 'verified' as const,
      reviewAuthenticPct: 91.5,
      reviewTotalAnalyzed: 32,
      stockCount: 3,
      windowTruncated: true,
    };

    const viTruncatedMd = formatBuyOrWaitMarkdown({
      slug: 'sony-wh-1000xm5',
      locale: 'vi',
      currency: 'VND',
      verdict: 'wait_for_drop',
      dataStatus: 'insufficient_data',
      insufficientData: true,
      confidence: 35,
      confidenceBand: 'low',
      suggestedTargetPriceVnd: null,
      reasons: [],
      signals: baseSignals,
      observedAt: ANCHOR_ISO,
      canonicalUrl: 'https://rate.vn/earbuds/sony-wh-1000xm5(vn)',
    });
    assert.ok(
      viTruncatedMd.includes('91,5% tự nhiên (32 đánh giá phân tích)'),
      `expected Vietnamese decimal percent unit in review trust summary, got:\n${viTruncatedMd}`
    );
    assert.equal(
      viTruncatedMd.includes('Đã chứng nhận EU Omnibus 30 ngày'),
      false,
      'must not emit certified Omnibus label when windowTruncated is true'
    );
    assert.ok(
      viTruncatedMd.includes('Chưa xác minh (dữ liệu lịch sử bị giới hạn)'),
      `expected truncated history warning in vi markdown, got:\n${viTruncatedMd}`
    );
    assert.ok(
      viTruncatedMd.includes(
        '[rate.vn](https://rate.vn/earbuds/sony-wh-1000xm5%28vn%29)'
      ),
      `expected percent-encoded parentheses in vi markdown link, got:\n${viTruncatedMd}`
    );

    const enTruncatedEvenIfCertifiedFlagTrueMd = formatBuyOrWaitMarkdown({
      slug: 'sony-wh-1000xm5',
      locale: 'en',
      currency: 'VND',
      verdict: 'wait_for_drop',
      dataStatus: 'insufficient_data',
      insufficientData: true,
      confidence: 35,
      confidenceBand: 'low',
      suggestedTargetPriceVnd: null,
      reasons: [],
      signals: { ...baseSignals, isOmnibusCertified: true },
      observedAt: ANCHOR_ISO,
      canonicalUrl: 'https://rate.vn/earbuds/sony-wh-1000xm5(2026)',
    });
    assert.equal(
      enTruncatedEvenIfCertifiedFlagTrueMd.includes(
        'EU Omnibus 30-day certified'
      ),
      false,
      'windowTruncated must override certified Omnibus label even if isOmnibusCertified is true'
    );
    assert.ok(
      enTruncatedEvenIfCertifiedFlagTrueMd.includes(
        'Unverified (truncated history window)'
      )
    );
    assert.ok(
      enTruncatedEvenIfCertifiedFlagTrueMd.includes(
        'Review trust: 91.5% authentic (32 analyzed)'
      )
    );
    assert.ok(
      enTruncatedEvenIfCertifiedFlagTrueMd.includes(
        '[rate.vn](https://rate.vn/earbuds/sony-wh-1000xm5%282026%29)'
      )
    );

    const enUncertifiedMd = formatBuyOrWaitMarkdown({
      slug: 'sony-wh-1000xm5',
      locale: 'en',
      currency: 'VND',
      verdict: 'wait_for_drop',
      dataStatus: 'insufficient_data',
      insufficientData: true,
      confidence: 35,
      confidenceBand: 'low',
      suggestedTargetPriceVnd: null,
      reasons: [],
      signals: {
        ...baseSignals,
        windowTruncated: false,
        isOmnibusCertified: false,
      },
      observedAt: ANCHOR_ISO,
      canonicalUrl: 'https://rate.vn/earbuds/sony-wh-1000xm5',
    });
    assert.equal(
      enUncertifiedMd.includes('EU Omnibus 30-day certified'),
      false,
      'must not emit certified Omnibus label when isOmnibusCertified is false'
    );
    assert.ok(
      enUncertifiedMd.includes('EU Omnibus 30-day certification withheld')
    );

    // Oversized 121-char slug must fail validation (-32602) without consuming price-history quota
    const tightLimiter = new BoundedSlidingWindowRateLimiter({
      windowMs: 60_000,
      maxRequests: 1,
      maxBuckets: 10,
    });
    const opts = {
      readers: makeReaders(),
      priceHistoryRateLimiter: tightLimiter,
    };
    const oversizedRes = await handleMcpHttpPost(
      makeMcpRequest(
        JSON.stringify({
          jsonrpc: '2.0',
          id: 'bow-oversized',
          method: 'tools/call',
          params: {
            name: 'advise_buy_or_wait',
            arguments: { slug: 'a'.repeat(121), locale: 'en' },
          },
        }),
        '198.51.100.92'
      ),
      opts
    );
    assert.equal(oversizedRes.status, 200);
    const oversizedJson = (await oversizedRes.json()) as {
      error?: { code: number };
    };
    assert.equal(oversizedJson.error?.code, -32602);
    const validResAfterRejectedSlug = await handleMcpHttpPost(
      makeMcpRequest(
        JSON.stringify({
          jsonrpc: '2.0',
          id: 'bow-after-oversized',
          method: 'tools/call',
          params: {
            name: 'advise_buy_or_wait',
            arguments: { slug: 'sony-wh-1000xm5', locale: 'en' },
          },
        }),
        '198.51.100.92'
      ),
      opts
    );
    assert.equal(validResAfterRejectedSlug.status, 200);
    const validJson = (await validResAfterRejectedSlug.json()) as {
      result?: { structuredContent: Record<string, unknown> };
    };
    assert.equal(validJson.result?.structuredContent.ok, true);
  });

  it('enforces shared priceHistoryRateLimiter for public callers with internal token bypass', async () => {
    const tightLimiter = new BoundedSlidingWindowRateLimiter({
      windowMs: 60_000,
      maxRequests: 1,
      maxBuckets: 10,
    });
    const opts = {
      readers: makeReaders(),
      priceHistoryRateLimiter: tightLimiter,
      internalToken: 'internal-secret-token-5963',
    };
    const makeBody = () =>
      JSON.stringify({
        jsonrpc: '2.0',
        id: 'bow-rl',
        method: 'tools/call',
        params: {
          name: 'advise_buy_or_wait',
          arguments: { slug: 'sony-wh-1000xm5', locale: 'en' },
        },
      });
    assert.equal(
      (
        await handleMcpHttpPost(
          makeMcpRequest(makeBody(), '198.51.100.91'),
          opts
        )
      ).status,
      200
    );
    const limited = await handleMcpHttpPost(
      makeMcpRequest(makeBody(), '198.51.100.91'),
      opts
    );
    assert.equal(limited.status, 429);
    const bypassed = await handleMcpHttpPost(
      makeMcpRequest(makeBody(), '198.51.100.91', {
        authorization: 'Bearer internal-secret-token-5963',
      }),
      opts
    );
    assert.equal(bypassed.status, 200);
  });

  it('exposes advise-buy-or-wait skill in agent-card.json and 21 tools in discovery docs', async () => {
    const agentCard = (await (await agentCardRoute.GET()).json()) as {
      skills: Array<{ id: string }>;
    };
    assert.ok(
      agentCard.skills.some((skill) => skill.id === 'advise-buy-or-wait'),
      'agent-card.json must include advise-buy-or-wait skill'
    );

    const mcpJson = (await (await legacyMcpRoute.GET()).json()) as {
      tools: Array<{ name: string }>;
    };
    assert.equal(mcpJson.tools.length, 21);
    assert.ok(mcpJson.tools.some((t) => t.name === 'advise_buy_or_wait'));

    const serverCard = (await (await serverCardRoute.GET()).json()) as {
      tools: Array<{ name: string }>;
    };
    assert.equal(serverCard.tools.length, 21);
    assert.ok(serverCard.tools.some((t) => t.name === 'advise_buy_or_wait'));

    for (const doc of [buildRateLlmsTxt(), buildRateLlmsFullTxt()]) {
      assert.ok(doc.includes('advise_buy_or_wait'));
      assert.ok(doc.includes('16 localized tools'));
      assert.equal(doc.includes('15 localized tools'), false);
      assert.equal(TEN_SCALE_FORBIDDEN_RE.test(doc), false);
      assert.equal(TYPOGRAPHIC_DASH_RE.test(doc), false);
    }
  });

  it('advertises buy-or-wait markdown negotiation in llms.txt and llms-full.txt within byte cap (DOS/Rate#7055)', () => {
    const llmsTxt = buildRateLlmsTxt();
    const llmsFullTxt = buildRateLlmsFullTxt();

    const llmsBytes = Buffer.byteLength(llmsTxt, 'utf8');
    assert.ok(
      llmsBytes < 20 * 1024,
      `llms.txt must stay strictly under 20 KB (20480 bytes), got ${llmsBytes}`
    );

    const llmsEntryMatch = llmsTxt.match(
      /`GET \/api\/v1\/rate\/buy-or-wait` \([^)]+\)/
    );
    assert.ok(
      llmsEntryMatch?.[0],
      'llms.txt must document GET /api/v1/rate/buy-or-wait with parenthetical params'
    );
    const llmsFullEntryMatch = llmsFullTxt.match(
      /`\/api\/v1\/rate\/buy-or-wait` \([^)]+\)/
    );
    assert.ok(
      llmsFullEntryMatch?.[0],
      'llms-full.txt must document /api/v1/rate/buy-or-wait with parenthetical params'
    );

    for (const [label, entry] of [
      ['llms.txt', llmsEntryMatch[0]],
      ['llms-full.txt', llmsFullEntryMatch[0]],
    ] as const) {
      assert.ok(
        entry.includes('?slug=<slug>&locale=vi|en&format=json|markdown'),
        `${label} buy-or-wait entry must advertise ?slug=<slug>&locale=vi|en&format=json|markdown`
      );
      assert.ok(
        entry.includes('Accept: text/markdown'),
        `${label} buy-or-wait entry must advertise Accept: text/markdown`
      );
      assert.ok(
        entry.includes('Vary: Accept'),
        `${label} buy-or-wait entry must advertise Vary: Accept`
      );
      assert.equal(TYPOGRAPHIC_DASH_RE.test(entry), false);
    }

    assert.equal(TYPOGRAPHIC_DASH_RE.test(llmsTxt), false);
    assert.equal(TYPOGRAPHIC_DASH_RE.test(llmsFullTxt), false);
    assert.equal(TEN_SCALE_FORBIDDEN_RE.test(llmsTxt), false);
    assert.equal(TEN_SCALE_FORBIDDEN_RE.test(llmsFullTxt), false);

    // MCP surface counts remain frozen at 21/4/9/6.
    assert.equal(MCP_TOOL_DEFINITIONS.length, 21);
    assert.equal(MCP_RESOURCE_DEFINITIONS.length, 4);
    assert.equal(MCP_RESOURCE_TEMPLATE_DEFINITIONS.length, 9);
    assert.equal(MCP_PROMPT_DEFINITIONS.length, 6);
  });

  it('truncates astral emoji and flag sequences without lone surrogates at maxLen and markdown caps (DOS/Rate#6157)', () => {
    const baseResult = {
      slug: 'sony-wh-1000xm5',
      locale: 'en' as const,
      currency: 'VND' as const,
      verdict: 'buy_now' as const,
      dataStatus: 'ok' as const,
      insufficientData: false,
      confidence: 88,
      confidenceBand: 'high' as const,
      suggestedTargetPriceVnd: 6_490_000,
      reasons: [] as string[],
      signals: {
        omnibusStatus: 'omnibus_30d_certified' as const,
        omnibusVerdict: 'verified_omnibus_reduction' as const,
        isOmnibusCertified: true,
        observedSpanDays: 60,
        validObservationCount: 40,
        percentile90d: 5,
        cycle90dSignal: 'buy_now_floor' as const,
        lowestInStockPriceVnd: 6_490_000,
        claimedOriginalPriceVnd: 7_490_000,
        priorFloorPriceVnd: 7_290_000,
        low90dVnd: 6_490_000,
        high90dVnd: 7_490_000,
        median90dVnd: 7_290_000,
        deltaVsPriorFloorPct: -11,
        claimedVsPriorFloorMarkupPct: 2.7,
        trustedOfferCount: 2,
        inStockOfferCount: 3,
        outOfStockOfferCount: 0,
        reviewTrustStatus: 'verified' as const,
        reviewAuthenticPct: 91,
        reviewTotalAnalyzed: 32,
        stockCount: 3,
        windowTruncated: false,
      },
      observedAt: ANCHOR_ISO,
      canonicalUrl: 'https://rate.vn/earbuds/sony-wh-1000xm5',
    };

    const sanitizeCases: Array<{
      label: string;
      slug: string;
      reason: string;
      observedAt: string;
      expectedSlugTail: string;
      expectedReasonTail: string;
      expectedObservedTail: string;
    }> = [
      {
        label: 'fire emoji straddling cap',
        slug: `${'s'.repeat(119)}🔥`,
        reason: `${'r'.repeat(279)}🔥`,
        observedAt: `${'t'.repeat(63)}🔥`,
        expectedSlugTail: 's'.repeat(119),
        expectedReasonTail: 'r'.repeat(279),
        expectedObservedTail: 't'.repeat(63),
      },
      {
        label: 'phone emoji straddling cap',
        slug: `${'s'.repeat(119)}📱`,
        reason: `${'r'.repeat(279)}📱`,
        observedAt: `${'t'.repeat(63)}📱`,
        expectedSlugTail: 's'.repeat(119),
        expectedReasonTail: 'r'.repeat(279),
        expectedObservedTail: 't'.repeat(63),
      },
      {
        label: 'VN flag first pair straddling cap',
        slug: `${'s'.repeat(119)}🇻🇳`,
        reason: `${'r'.repeat(279)}🇻🇳`,
        observedAt: `${'t'.repeat(63)}🇻🇳`,
        expectedSlugTail: 's'.repeat(119),
        expectedReasonTail: 'r'.repeat(279),
        expectedObservedTail: 't'.repeat(63),
      },
      {
        label: 'VN flag second pair straddling cap',
        slug: `${'s'.repeat(117)}🇻🇳`,
        reason: `${'r'.repeat(277)}🇻🇳`,
        observedAt: `${'t'.repeat(61)}🇻🇳`,
        expectedSlugTail: `${'s'.repeat(117)}\uD83C\uDDFB`,
        expectedReasonTail: `${'r'.repeat(277)}\uD83C\uDDFB`,
        expectedObservedTail: `${'t'.repeat(61)}\uD83C\uDDFB`,
      },
    ];

    for (const tc of sanitizeCases) {
      const md = formatBuyOrWaitMarkdown({
        ...baseResult,
        slug: tc.slug,
        reasons: [tc.reason],
        observedAt: tc.observedAt,
      });
      assert.equal(LONE_SURROGATE_RE.test(md), false, tc.label);
      assert.ok(md.length <= 4_000, tc.label);
      const headerLine = md.split('\n')[0]!;
      assert.equal(
        headerLine,
        `### Buy or wait advice: ${tc.expectedSlugTail}`,
        tc.label
      );
      assert.ok(md.includes(`\n- ${tc.expectedReasonTail}\n`), tc.label);
      assert.ok(md.endsWith(`| Updated: ${tc.expectedObservedTail}`), tc.label);
    }

    // Exercise MAX_SUMMARY_MARKDOWN_CHARS - 3 (3997) boundary directly
    const marker = 'MARKER_6157';
    const probe = formatBuyOrWaitMarkdown({
      ...baseResult,
      canonicalUrl: 'https://rate.vn/',
      observedAt: marker,
    });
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
      const md = formatBuyOrWaitMarkdown({
        ...baseResult,
        canonicalUrl: `https://rate.vn/${'p'.repeat(urlPad)}`,
        observedAt: `${lead}${tc.emoji}${'z'.repeat(10)}`,
      });
      assert.ok(md.length <= 4_000, tc.label);
      assert.ok(md.endsWith('...'), tc.label);
      assert.equal(LONE_SURROGATE_RE.test(md), false, tc.label);
      const withoutEllipsis = md.slice(0, -3);
      assert.equal(withoutEllipsis.length, 3_996, tc.label);
      assert.ok(withoutEllipsis.endsWith(tc.expectedPrefixTail), tc.label);
    }
  });
});
