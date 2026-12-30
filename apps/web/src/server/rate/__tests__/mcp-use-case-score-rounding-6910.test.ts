import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { NextRequest } from 'next/server';
import type {
  MasterProduct,
  MasterProductPriceHistorySummary,
  ReviewAnalysisSummary,
} from '@/lib/rate-api';
import { BoundedSlidingWindowRateLimiter } from '../api-handler';
import {
  handleMcpHttpPost,
  type HandleMcpRequestOptions,
  type McpDataReaders,
} from '../mcp';

const NOW_ISO = '2026-12-30T14:00:00.000Z';

interface CompareDeviceOutput {
  slug: string;
  bayesian_rating_5: number | null;
  use_case_score_5: number | null;
  use_case_score_10: number | null;
}

interface CompareToolEnvelope {
  result: {
    isError?: boolean;
    structuredContent: {
      ok: boolean;
      recommended_slug_for_use_case: string | null;
      devices: CompareDeviceOutput[];
    };
  };
}

let reqCounter = 0;

function makeCompareRequest(slugs: string[]): NextRequest {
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
      id: `use-case-score-6910-${reqCounter}`,
      method: 'tools/call',
      params: {
        name: 'compare_devices_by_use_case',
        arguments: { slugs },
      },
    }),
  });
}

function makeMasterProduct(
  overrides: Partial<MasterProduct> & Record<string, unknown>
): MasterProduct {
  return {
    id: 'mp-6910',
    item_id: 'item-6910',
    slug: 'phone-6910',
    name: 'Phone 6910',
    brand: 'TestBrand',
    status: 'published',
    metadata: { category_slug: 'smartphones' },
    rating_score: 0,
    user_rating_weighted: 0,
    authentic_review_count: 0,
    total_reviews: 0,
    merchant_count: 1,
    min_price: 10_000_000,
    updated_at: '2026-12-20T00:00:00.000Z',
    ...overrides,
  } as MasterProduct;
}

function makeOptions(
  products: Array<MasterProduct & { item_id?: string | null }>
): HandleMcpRequestOptions {
  const bySlug = new Map(products.map((p) => [p.slug, p]));
  const limiter = new BoundedSlidingWindowRateLimiter({
    maxRequests: 1000,
    windowMs: 60_000,
  });
  const readers: Partial<McpDataReaders> = {
    nowIso: () => NOW_ISO,
    getCachedMasterProducts: async () => products,
    getCachedCompareMasterProducts: async (csvSlugs) =>
      csvSlugs
        .split(',')
        .map((s) => bySlug.get(s.trim()))
        .filter((p): p is MasterProduct => p !== undefined),
    getCachedMasterProductBySlug: async (slug) => bySlug.get(slug) ?? null,
    getCachedMasterProductOffers: async () => [],
    getCachedMasterProductReviews: async () => [],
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
    getCachedMasterProductPriceHistory: async () =>
      ({
        points: [],
        min_price: null,
        max_price: null,
        median_price: null,
      }) as unknown as MasterProductPriceHistorySummary,
    resolveCompareTokenTarget: async (token) => {
      const product = bySlug.get(token);
      return {
        variantSlug: product?.slug ?? null,
        itemId: product?.item_id ?? null,
      };
    },
    getCachedFilteredReviewCountsByMaster: async () => ({}),
    groupCatalogRowsByItem: async (rows) => rows as MasterProduct[],
    getItemSlugsFor: async () => ({}),
    getCachedCategorySlugById: async () => new Map<string, string>(),
    getCategorySlugByIdUncached: async () => undefined,
  };
  return {
    readers,
    rateLimiter: limiter,
    auditUrlRateLimiter: limiter,
    priceHistoryRateLimiter: limiter,
  };
}

describe('DOS/Rate#6910 compare_devices_by_use_case use_case_score_10 rounding', () => {
  it('computes use_case_score_10 directly from unrounded useCaseScore5 without double-rounding', async () => {
    const phone434 = makeMasterProduct({
      id: 'mp-6910-434',
      item_id: 'item-6910-434',
      slug: 'phone-434-6910',
      name: 'Phone 4.34',
      rating_score: 4.34,
      user_rating_weighted: 4.34,
      authentic_review_count: 12,
      total_reviews: 12,
    });
    const phone426 = makeMasterProduct({
      id: 'mp-6910-426',
      item_id: 'item-6910-426',
      slug: 'phone-426-6910',
      name: 'Phone 4.26',
      rating_score: 4.26,
      user_rating_weighted: 4.26,
      authentic_review_count: 12,
      total_reviews: 12,
    });

    const res = await handleMcpHttpPost(
      makeCompareRequest([phone434.slug, phone426.slug]),
      makeOptions([phone434, phone426])
    );
    assert.equal(res.status, 200);
    const body = (await res.json()) as CompareToolEnvelope;
    assert.equal(
      body.result.isError,
      undefined,
      `Unexpected MCP error: ${JSON.stringify(body.result.structuredContent)}`
    );
    assert.equal(body.result.structuredContent.ok, true);

    const bySlug = new Map(
      body.result.structuredContent.devices.map((d) => [d.slug, d])
    );
    const d434 = bySlug.get(phone434.slug)!;
    const d426 = bySlug.get(phone426.slug)!;

    // 4.34 * 2 = 8.68 -> 8.7 (double-rounding via displayedScore5(4.34)=4.3 produced 8.6)
    assert.equal(d434.use_case_score_5, 4.34);
    assert.equal(d434.use_case_score_10, 8.7);
    assert.equal(d434.bayesian_rating_5, 4.3);

    // 4.26 * 2 = 8.52 -> 8.5 (double-rounding via displayedScore5(4.26)=4.3 produced 8.6)
    assert.equal(d426.use_case_score_5, 4.26);
    assert.equal(d426.use_case_score_10, 8.5);
    assert.equal(d426.bayesian_rating_5, 4.3);

    assert.equal(
      body.result.structuredContent.recommended_slug_for_use_case,
      phone434.slug
    );
  });

  it('returns null use_case_score_10 for unrated/non-positive scores and caps valid max at 10', async () => {
    const phoneZero = makeMasterProduct({
      id: 'mp-6910-zero',
      item_id: 'item-6910-zero',
      slug: 'phone-zero-6910',
      name: 'Phone Unrated',
      rating_score: 0,
      user_rating_weighted: 0,
      authentic_review_count: 0,
      total_reviews: 0,
    });
    const phoneFive = makeMasterProduct({
      id: 'mp-6910-five',
      item_id: 'item-6910-five',
      slug: 'phone-five-6910',
      name: 'Phone Perfect',
      rating_score: 5,
      user_rating_weighted: 5,
      authentic_review_count: 10,
      total_reviews: 10,
    });

    const res = await handleMcpHttpPost(
      makeCompareRequest([phoneZero.slug, phoneFive.slug]),
      makeOptions([phoneZero, phoneFive])
    );
    assert.equal(res.status, 200);
    const body = (await res.json()) as CompareToolEnvelope;
    assert.equal(
      body.result.isError,
      undefined,
      `Unexpected MCP error: ${JSON.stringify(body.result.structuredContent)}`
    );
    assert.equal(body.result.structuredContent.ok, true);

    const bySlug = new Map(
      body.result.structuredContent.devices.map((d) => [d.slug, d])
    );
    const dZero = bySlug.get(phoneZero.slug)!;
    const dFive = bySlug.get(phoneFive.slug)!;

    assert.equal(dZero.use_case_score_5, null);
    assert.equal(dZero.use_case_score_10, null);
    assert.equal(dFive.use_case_score_5, 5);
    assert.equal(dFive.use_case_score_10, 10);
    assert.equal(dFive.bayesian_rating_5, 5);
    assert.equal(
      body.result.structuredContent.recommended_slug_for_use_case,
      phoneFive.slug
    );
  });
});
