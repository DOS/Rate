import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { NextRequest } from 'next/server';
import { handleMcpHttpPost, type McpDataReaders } from '@/server/rate/mcp';
import type { CrossPlatformDealRadarResponse } from '@/server/rate/deals';

const ANCHOR_ISO = '2026-12-30T11:00:00.000Z';

interface DealOutputItem {
  id: string;
  jreviews_score_10: number | null;
  rating_5: number | null;
  rating_display: string | null;
  rating_source: string;
}

interface DealsResponse {
  result?: {
    isError?: boolean;
    structuredContent?: {
      ok: boolean;
      tool: string;
      returned_count: number;
      deals: DealOutputItem[];
    };
  };
}

function makeBaseDeal(overrides: Record<string, unknown>) {
  return {
    id: 'deal-base',
    verdict: 'best_market_deal',
    verdictBadgeVi: 'Deal tot',
    productSlug: 'apple-iphone-16-pro-256gb',
    productName: 'Apple iPhone 16 Pro 256GB',
    brand: 'Apple',
    categorySlug: 'smartphones',
    productHref: '/smartphones/apple-iphone-16-pro-256gb',
    imageUrl: null,
    platform: 'shopee',
    merchantId: 'merchant-1',
    merchantName: 'Apple Flagship Store',
    isOfficialMall: true,
    merchantRiskScore: 5,
    offerUrl: 'https://shopee.vn/item-1',
    priceCurrent: 25_000_000,
    priceOriginal: 28_990_000,
    marketMedianPrice: 27_000_000,
    marketMinPrice: 25_000_000,
    marketMaxPrice: 29_500_000,
    savingsVsMedianVnd: 2_000_000,
    savingsVsMedianPct: 7.4,
    marketOfferCount: 4,
    claimedDiscountPct: 13.8,
    fakeMarkupPct: 0,
    jreviewsScore10: null,
    explanationVi: 'Verified below median',
    observed_at: ANCHOR_ISO,
    ...overrides,
  };
}

function makeRequest(ip: string): NextRequest {
  return new NextRequest('https://rate.vn/api/mcp', {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
      'x-forwarded-for': ip,
    },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 'deals-stars-6845',
      method: 'tools/call',
      params: {
        name: 'get_genuine_deals',
        arguments: { category: 'smartphones', limit: 10 },
      },
    }),
  });
}

describe('DOS/Rate#6845 get_genuine_deals 5-star rating fields and rating_source', () => {
  it('emits rating_5, rating_display, and rating_source while preserving jreviews_score_10', async () => {
    const radar = {
      generatedAt: ANCHOR_ISO,
      categoryFilter: 'smartphones',
      totalClustersAnalyzed: 7,
      totalOffersAnalyzed: 28,
      totalMerchantsAnalyzed: 12,
      genuineDeals: [
        makeBaseDeal({
          id: 'deal-expert',
          jreviewsScore10: 9.2,
          ratingSource: 'expert',
        }),
        makeBaseDeal({
          id: 'deal-half-up',
          jreviewsScore10: 8.7, // 8.7 / 2 = 4.35 -> single half-up rounding = 4.4
          ratingSource: 'buyer',
        }),
        makeBaseDeal({
          id: 'deal-marketplace',
          jreviewsScore10: 8.0,
          ratingSource: 'marketplace',
        }),
        makeBaseDeal({
          id: 'deal-missing-source',
          jreviewsScore10: 9.0,
          // ratingSource intentionally omitted
        }),
        makeBaseDeal({
          id: 'deal-null-score',
          jreviewsScore10: null,
          ratingSource: 'none',
        }),
        makeBaseDeal({
          id: 'deal-zero-score',
          jreviewsScore10: 0,
          ratingSource: 'buyer',
        }),
        makeBaseDeal({
          id: 'deal-invalid-source',
          jreviewsScore10: 7.4,
          ratingSource: 'untrusted-injected-source',
        }),
      ],
      fakeSaleTraps: [],
      priceSpreadLeaders: [],
    } as unknown as CrossPlatformDealRadarResponse;

    const readers: Partial<McpDataReaders> = {
      nowIso: () => ANCHOR_ISO,
      getCrossPlatformDealRadar: async () => radar,
    };

    const res = await handleMcpHttpPost(makeRequest('198.51.100.245'), {
      readers,
    });
    assert.equal(res.status, 200);

    const body = (await res.json()) as DealsResponse;
    assert.equal(body.result?.isError, undefined);
    const structured = body.result?.structuredContent;
    assert.ok(structured);
    assert.equal(structured.ok, true);
    assert.equal(structured.tool, 'get_genuine_deals');
    assert.equal(structured.returned_count, 7);

    const byId = new Map(structured.deals.map((deal) => [deal.id, deal]));

    assert.deepEqual(byId.get('deal-expert'), {
      ...byId.get('deal-expert'),
      jreviews_score_10: 9.2,
      rating_5: 4.6,
      rating_display: '★ 4.6/5',
      rating_source: 'expert',
    });

    assert.deepEqual(byId.get('deal-half-up'), {
      ...byId.get('deal-half-up'),
      jreviews_score_10: 8.7,
      rating_5: 4.4,
      rating_display: '★ 4.4/5',
      rating_source: 'buyer',
    });

    assert.deepEqual(byId.get('deal-marketplace'), {
      ...byId.get('deal-marketplace'),
      jreviews_score_10: 8.0,
      rating_5: 4.0,
      rating_display: '★ 4.0/5',
      rating_source: 'marketplace',
    });

    assert.deepEqual(byId.get('deal-missing-source'), {
      ...byId.get('deal-missing-source'),
      jreviews_score_10: 9.0,
      rating_5: 4.5,
      rating_display: '★ 4.5/5',
      rating_source: 'none',
    });

    assert.deepEqual(byId.get('deal-null-score'), {
      ...byId.get('deal-null-score'),
      jreviews_score_10: null,
      rating_5: null,
      rating_display: null,
      rating_source: 'none',
    });

    assert.deepEqual(byId.get('deal-zero-score'), {
      ...byId.get('deal-zero-score'),
      jreviews_score_10: 0,
      rating_5: null,
      rating_display: null,
      rating_source: 'buyer',
    });

    assert.deepEqual(byId.get('deal-invalid-source'), {
      ...byId.get('deal-invalid-source'),
      jreviews_score_10: 7.4,
      rating_5: 3.7,
      rating_display: '★ 3.7/5',
      rating_source: 'none',
    });
  });

  it('handles negative, over-10, and non-finite scores safely', async () => {
    const radar = {
      generatedAt: ANCHOR_ISO,
      categoryFilter: 'smartphones',
      totalClustersAnalyzed: 3,
      totalOffersAnalyzed: 9,
      totalMerchantsAnalyzed: 4,
      genuineDeals: [
        makeBaseDeal({
          id: 'deal-negative',
          jreviewsScore10: -2,
          ratingSource: 'expert',
        }),
        makeBaseDeal({
          id: 'deal-over-10',
          jreviewsScore10: 12,
          ratingSource: 'expert',
        }),
        makeBaseDeal({
          id: 'deal-nan',
          jreviewsScore10: Number.NaN,
          ratingSource: 'expert',
        }),
      ],
      fakeSaleTraps: [],
      priceSpreadLeaders: [],
    } as unknown as CrossPlatformDealRadarResponse;

    const readers: Partial<McpDataReaders> = {
      nowIso: () => ANCHOR_ISO,
      getCrossPlatformDealRadar: async () => radar,
    };

    const res = await handleMcpHttpPost(makeRequest('198.51.100.246'), {
      readers,
    });
    assert.equal(res.status, 200);

    const body = (await res.json()) as DealsResponse;
    const byId = new Map(
      (body.result?.structuredContent?.deals ?? []).map((deal) => [
        deal.id,
        deal,
      ])
    );

    assert.equal(byId.get('deal-negative')?.jreviews_score_10, -2);
    assert.equal(byId.get('deal-negative')?.rating_5, null);
    assert.equal(byId.get('deal-negative')?.rating_display, null);
    assert.equal(byId.get('deal-negative')?.rating_source, 'expert');

    assert.equal(byId.get('deal-over-10')?.jreviews_score_10, 12);
    assert.equal(byId.get('deal-over-10')?.rating_5, 5);
    assert.equal(byId.get('deal-over-10')?.rating_display, '★ 5.0/5');
    assert.equal(byId.get('deal-over-10')?.rating_source, 'expert');

    assert.equal(byId.get('deal-nan')?.jreviews_score_10, null);
    assert.equal(byId.get('deal-nan')?.rating_5, null);
    assert.equal(byId.get('deal-nan')?.rating_display, null);
    assert.equal(byId.get('deal-nan')?.rating_source, 'expert');
  });
});
