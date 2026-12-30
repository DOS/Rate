import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { NextRequest } from 'next/server';
import type { MasterProduct, MerchantOffer } from '@/lib/rate-api';
import { handleMcpHttpPost, type McpDataReaders } from '@/server/rate/mcp';
import {
  computeCrossPlatformDealRadarFromData,
  type CrossPlatformDealRadarResponse,
} from '@/server/rate/deals';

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

function makeRadarMaster(
  id: string,
  slug: string,
  overrides: Record<string, unknown>
): MasterProduct {
  return {
    id,
    slug,
    name: `Product ${slug}`,
    brand: 'TestBrand',
    category_id: '55555555-5555-4555-8555-000000000001',
    category_slug: 'smartphones',
    entity_type: 'product',
    rating_score: null,
    user_rating_weighted: null,
    expert_rating: null,
    average_rating: null,
    total_reviews: 0,
    ...overrides,
  } as unknown as MasterProduct;
}

function makeRadarOffer(
  id: string,
  platform: 'shopee' | 'lazada' | 'tiki',
  priceCurrent: number,
  priceOriginal: number | null,
  riskScore: number
): MerchantOffer {
  return {
    id,
    platform,
    price_current: priceCurrent,
    price_original: priceOriginal,
    url: `https://${platform}.vn/${id}`,
    in_stock: true,
    updated_at: ANCHOR_ISO,
    merchant: {
      id: `merchant-${platform}-${id}`,
      name: `Shop ${platform} ${id}`,
      is_official: platform === 'shopee',
      risk_score: riskScore,
      trust_score: 100 - riskScore,
      dosafe_risk_score: riskScore,
      threat_source: 'dosafe_verified',
    },
  } as unknown as MerchantOffer;
}

describe('DOS/Rate#6884 single-rounding from rawRating5 in get_genuine_deals', () => {
  it('computes rating_5 and rating_display once from unrounded rawRating5 produced by deals radar', async () => {
    const categorySlugById = new Map([
      ['55555555-5555-4555-8555-000000000001', 'smartphones' as const],
    ]);
    const clusters = [
      {
        master: makeRadarMaster('m-424-buyer', 'phone-424-buyer', {
          rating_score: 4.24,
        }),
        offers: [
          makeRadarOffer('b1', 'shopee', 10_000_000, 12_000_000, 10),
          makeRadarOffer('b2', 'lazada', 12_500_000, 16_000_000, 40),
          makeRadarOffer('b3', 'tiki', 13_000_000, 16_000_000, 50),
        ],
      },
      {
        master: makeRadarMaster('m-848-expert', 'phone-848-expert', {
          expert_rating: 8.48,
        }),
        offers: [
          makeRadarOffer('e1', 'shopee', 10_000_000, 12_000_000, 10),
          makeRadarOffer('e2', 'lazada', 12_500_000, null, 40),
          makeRadarOffer('e3', 'tiki', 13_000_000, null, 50),
        ],
      },
      {
        master: makeRadarMaster('m-425-buyer', 'phone-425-buyer', {
          rating_score: 4.25,
        }),
        offers: [
          makeRadarOffer('c1', 'shopee', 10_000_000, 12_000_000, 10),
          makeRadarOffer('c2', 'lazada', 12_500_000, null, 40),
          makeRadarOffer('c3', 'tiki', 13_000_000, null, 50),
        ],
      },
      {
        master: makeRadarMaster('m-85-expert', 'phone-85-expert', {
          expert_rating: 8.5,
        }),
        offers: [
          makeRadarOffer('d1', 'shopee', 10_000_000, 12_000_000, 10),
          makeRadarOffer('d2', 'lazada', 12_500_000, null, 40),
          makeRadarOffer('d3', 'tiki', 13_000_000, null, 50),
        ],
      },
      {
        master: makeRadarMaster('m-004-buyer', 'phone-004-buyer', {
          rating_score: 0.04,
        }),
        offers: [
          makeRadarOffer('t1', 'shopee', 10_000_000, 12_000_000, 10),
          makeRadarOffer('t2', 'lazada', 12_500_000, null, 40),
          makeRadarOffer('t3', 'tiki', 13_000_000, null, 50),
        ],
      },
      {
        master: makeRadarMaster('m-none', 'phone-none', {}),
        offers: [
          makeRadarOffer('n1', 'shopee', 10_000_000, 12_000_000, 10),
          makeRadarOffer('n2', 'lazada', 12_500_000, null, 40),
          makeRadarOffer('n3', 'tiki', 13_000_000, null, 50),
        ],
      },
    ];

    const radar = computeCrossPlatformDealRadarFromData(clusters, {
      categorySlug: 'smartphones',
      limit: 10,
      itemLinks: { get: () => null } as never,
      categorySlugById,
    });

    const radarDealBySlug = new Map(
      radar.genuineDeals.map((deal) => [deal.productSlug, deal])
    );
    assert.equal(radarDealBySlug.get('phone-424-buyer')?.jreviewsScore10, 8.5);
    assert.equal(radarDealBySlug.get('phone-424-buyer')?.rawRating5, 4.24);
    assert.equal(radarDealBySlug.get('phone-848-expert')?.jreviewsScore10, 8.5);
    assert.equal(radarDealBySlug.get('phone-848-expert')?.rawRating5, 4.24);
    assert.equal(radarDealBySlug.get('phone-425-buyer')?.jreviewsScore10, 8.5);
    assert.equal(radarDealBySlug.get('phone-425-buyer')?.rawRating5, 4.25);
    assert.equal(radarDealBySlug.get('phone-85-expert')?.jreviewsScore10, 8.5);
    assert.equal(radarDealBySlug.get('phone-85-expert')?.rawRating5, 4.25);
    assert.equal(radarDealBySlug.get('phone-004-buyer')?.jreviewsScore10, 0.1);
    assert.equal(radarDealBySlug.get('phone-004-buyer')?.rawRating5, 0.04);
    assert.equal(radarDealBySlug.get('phone-none')?.jreviewsScore10, null);
    assert.equal(radarDealBySlug.get('phone-none')?.rawRating5, null);

    const trapFor424 = radar.fakeSaleTraps.find(
      (item) => item.productSlug === 'phone-424-buyer'
    );
    assert.ok(trapFor424);
    assert.equal(trapFor424.jreviewsScore10, 8.5);
    assert.equal(trapFor424.rawRating5, 4.24);

    const readers: Partial<McpDataReaders> = {
      nowIso: () => ANCHOR_ISO,
      getCrossPlatformDealRadar: async () => radar,
    };

    const res = await handleMcpHttpPost(makeRequest('198.51.100.247'), {
      readers,
    });
    assert.equal(res.status, 200);

    const body = (await res.json()) as DealsResponse;
    assert.equal(body.result?.isError, undefined);
    const bySlug = new Map(
      (body.result?.structuredContent?.deals ?? []).map((deal) => [
        (deal as unknown as { product_slug: string }).product_slug,
        deal,
      ])
    );

    assert.equal(bySlug.get('phone-424-buyer')?.jreviews_score_10, 8.5);
    assert.equal(bySlug.get('phone-424-buyer')?.rating_5, 4.2);
    assert.equal(bySlug.get('phone-424-buyer')?.rating_display, '★ 4.2/5');
    assert.equal(bySlug.get('phone-424-buyer')?.rating_source, 'buyer');

    assert.equal(bySlug.get('phone-848-expert')?.jreviews_score_10, 8.5);
    assert.equal(bySlug.get('phone-848-expert')?.rating_5, 4.2);
    assert.equal(bySlug.get('phone-848-expert')?.rating_display, '★ 4.2/5');
    assert.equal(bySlug.get('phone-848-expert')?.rating_source, 'expert');

    assert.equal(bySlug.get('phone-425-buyer')?.jreviews_score_10, 8.5);
    assert.equal(bySlug.get('phone-425-buyer')?.rating_5, 4.3);
    assert.equal(bySlug.get('phone-425-buyer')?.rating_display, '★ 4.3/5');
    assert.equal(bySlug.get('phone-425-buyer')?.rating_source, 'buyer');

    assert.equal(bySlug.get('phone-85-expert')?.jreviews_score_10, 8.5);
    assert.equal(bySlug.get('phone-85-expert')?.rating_5, 4.3);
    assert.equal(bySlug.get('phone-85-expert')?.rating_display, '★ 4.3/5');
    assert.equal(bySlug.get('phone-85-expert')?.rating_source, 'expert');

    assert.equal(bySlug.get('phone-004-buyer')?.jreviews_score_10, 0.1);
    assert.equal(bySlug.get('phone-004-buyer')?.rating_5, null);
    assert.equal(bySlug.get('phone-004-buyer')?.rating_display, null);
    assert.equal(bySlug.get('phone-004-buyer')?.rating_source, 'buyer');

    assert.equal(bySlug.get('phone-none')?.jreviews_score_10, null);
    assert.equal(bySlug.get('phone-none')?.rating_5, null);
    assert.equal(bySlug.get('phone-none')?.rating_display, null);
    assert.equal(bySlug.get('phone-none')?.rating_source, 'none');
  });

  it('prefers valid rawRating5, clamps over-5 values, rejects non-positive values, and falls back when omitted', async () => {
    const radar = {
      generatedAt: ANCHOR_ISO,
      categoryFilter: 'smartphones',
      totalClustersAnalyzed: 4,
      totalOffersAnalyzed: 12,
      totalMerchantsAnalyzed: 6,
      genuineDeals: [
        makeBaseDeal({
          id: 'raw-zero',
          jreviewsScore10: 8.5,
          rawRating5: 0,
          ratingSource: 'expert',
        }),
        makeBaseDeal({
          id: 'raw-negative',
          jreviewsScore10: 8.5,
          rawRating5: -1,
          ratingSource: 'expert',
        }),
        makeBaseDeal({
          id: 'raw-over-5',
          jreviewsScore10: 8.5,
          rawRating5: 6,
          ratingSource: 'expert',
        }),
        makeBaseDeal({
          id: 'raw-omitted',
          jreviewsScore10: 8.5,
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

    const res = await handleMcpHttpPost(makeRequest('198.51.100.248'), {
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

    assert.equal(byId.get('raw-zero')?.rating_5, null);
    assert.equal(byId.get('raw-zero')?.rating_display, null);
    assert.equal(byId.get('raw-negative')?.rating_5, null);
    assert.equal(byId.get('raw-negative')?.rating_display, null);
    assert.equal(byId.get('raw-over-5')?.rating_5, 5);
    assert.equal(byId.get('raw-over-5')?.rating_display, '★ 5.0/5');
    assert.equal(byId.get('raw-omitted')?.rating_5, 4.3);
    assert.equal(byId.get('raw-omitted')?.rating_display, '★ 4.3/5');
  });
});
