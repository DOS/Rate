import assert from 'node:assert/strict';
import Module from 'node:module';
import { describe, it } from 'node:test';
import { NextRequest } from 'next/server';
import { RateDataUnavailableError } from '@/lib/rate-api';
import * as realApiHandler from '@/server/rate/api-handler';
import * as realBuyOrWaitService from '@/server/rate/buy-or-wait';
import { buildRateOpenApiSpec } from '@/server/rate/openapi';
import type * as BuyOrWaitRouteModule from '../buy-or-wait/route';

const BASE_URL = 'https://rate.vn/api/v1/rate/buy-or-wait';
const EM_EN_DASH_RE = /[\u2013\u2014]/;
const TEN_POINT_RE = /\d+(?:[.,]\d+)?\s*\/\s*10\b|thang\s+(?:điểm\s+)?10/i;

const MOCK_RESULT = {
  ok: true as const,
  degraded: false,
  data: {
    slug: 'iphone-16-256gb',
    locale: 'en' as const,
    currency: 'VND' as const,
    verdict: 'buy_now' as const,
    dataStatus: 'ok' as const,
    insufficientData: false,
    confidence: 88,
    confidenceBand: 'high' as const,
    suggestedTargetPriceVnd: 19_500_000,
    reasons: [
      'Verified Omnibus drop: current price is -11.4% versus the prior 30-day floor (22,000,000 VND).',
      '90-day cycle position: P8 against a median of 22,000,000 VND across 11 observed day(s).',
    ],
    signals: {
      omnibusStatus: 'omnibus_30d_certified' as const,
      omnibusVerdict: 'verified_omnibus_reduction' as const,
      isOmnibusCertified: true,
      observedSpanDays: 70,
      validObservationCount: 11,
      percentile90d: 8,
      cycle90dSignal: 'buy_now_floor' as const,
      lowestInStockPriceVnd: 19_500_000,
      claimedOriginalPriceVnd: 22_000_000,
      priorFloorPriceVnd: 22_000_000,
      low90dVnd: 19_500_000,
      high90dVnd: 22_500_000,
      median90dVnd: 22_000_000,
      deltaVsPriorFloorPct: -11.4,
      claimedVsPriorFloorMarkupPct: 0,
      trustedOfferCount: 2,
      inStockOfferCount: 2,
      outOfStockOfferCount: 0,
      reviewTrustStatus: 'verified' as const,
      reviewAuthenticPct: 92,
      reviewTotalAnalyzed: 40,
      stockCount: 2,
      windowTruncated: false,
    },
    observedAt: '2026-12-28T00:00:00.000Z',
    canonicalUrl: 'https://rate.vn/smartphones/iphone-16-256gb',
  },
};

async function withStubbedRoute(
  executeStub: typeof realBuyOrWaitService.executeBuyOrWaitAdvice,
  fn: (route: typeof BuyOrWaitRouteModule) => Promise<void>,
  apiHandlerOverrides?: Partial<typeof realApiHandler>
): Promise<void> {
  const modInternals = Module as unknown as {
    _load: (
      request: string,
      parent: NodeModule | null,
      isMain: boolean
    ) => unknown;
  };
  const origLoad = modInternals._load;
  const routePath = require.resolve('../buy-or-wait/route');
  const prevEntry = require.cache[routePath];
  delete require.cache[routePath];

  modInternals._load = function patchedLoad(
    req: string,
    parent: NodeModule | null,
    isMain: boolean
  ): unknown {
    if (req === '@/server/rate/buy-or-wait') {
      return {
        ...realBuyOrWaitService,
        executeBuyOrWaitAdvice: executeStub,
      };
    }
    if (apiHandlerOverrides && req === '@/server/rate/api-handler') {
      return {
        ...realApiHandler,
        ...apiHandlerOverrides,
      };
    }
    return origLoad.call(this, req, parent, isMain);
  };

  try {
    const isolated = require(routePath) as typeof BuyOrWaitRouteModule;
    await fn(isolated);
  } finally {
    modInternals._load = origLoad;
    if (prevEntry) {
      require.cache[routePath] = prevEntry;
    } else {
      delete require.cache[routePath];
    }
  }
}

describe('GET /api/v1/rate/buy-or-wait route + OpenAPI parity (DOS/Rate#5953)', () => {
  it('answers OPTIONS 204 with CORS, nosniff, and RateLimit-Policy headers', async () => {
    await withStubbedRoute(
      async () => MOCK_RESULT,
      async (route) => {
        const res = await route.OPTIONS();
        assert.equal(res.status, 204);
        assert.equal(res.headers.get('access-control-allow-origin'), '*');
        assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
        assert.equal(res.headers.get('ratelimit-limit'), '60');
        assert.equal(res.headers.get('ratelimit-remaining'), '60');
        assert.equal(res.headers.get('ratelimit-reset'), '60');
        assert.equal(res.headers.get('ratelimit-policy'), '60;w=60');
      }
    );
  });

  it('answers 200 with rate-limit, nosniff, and cache headers', async () => {
    await withStubbedRoute(
      async () => MOCK_RESULT,
      async (route) => {
        const req = new NextRequest(
          `${BASE_URL}?slug=iphone-16-256gb&locale=en`,
          {
            headers: { 'x-forwarded-for': '203.0.113.10' },
          }
        );
        const res = await route.GET(req);
        assert.equal(res.status, 200);
        assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
        assert.equal(res.headers.get('ratelimit-limit'), '60');
        // Cacheable 200 responses emit policy-level headers, never per-client remaining.
        assert.equal(res.headers.get('ratelimit-remaining'), '60');
        assert.equal(res.headers.get('ratelimit-reset'), '60');
        assert.equal(res.headers.get('ratelimit-policy'), '60;w=60');
        assert.ok(res.headers.get('x-rate-data-freshness'));
        assert.equal(
          res.headers.get('cache-control'),
          'public, s-maxage=120, stale-while-revalidate=300'
        );

        const text = await res.text();
        assert.equal(EM_EN_DASH_RE.test(text), false);
        assert.equal(TEN_POINT_RE.test(text), false);
        const body = JSON.parse(text) as {
          ok: boolean;
          data: typeof MOCK_RESULT.data;
        };
        assert.equal(body.ok, true);
        assert.equal(body.data.verdict, 'buy_now');
        assert.equal(
          body.data.canonicalUrl,
          'https://rate.vn/smartphones/iphone-16-256gb'
        );
      }
    );
  });

  it('emits unknown X-Rate-Data-Freshness when freshnessSource is cache_snapshot and preserves real DB timestamps otherwise (DOS/Rate#6883)', async () => {
    const requestNowIso = '2026-12-30T12:00:00.000Z';
    const requestNowMs = Date.parse(requestNowIso);
    const productUpdatedAtIso = '2026-12-20T08:30:00.000Z';
    const offerObservedAtIso = '2026-12-25T10:15:00.000Z';

    const emptyHistoryWindow = {
      points: [],
      byOffer: {},
      lowestEverPrice: null,
      lowestEverDate: null,
      lowestEverMerchant: null,
      highestEverPrice: null,
      currentMinPrice: null,
      fakeDiscountCount: 0,
      genuineDealCount: 0,
      windowTruncated: false,
    };

    const emptyReviewSummary = {
      total_analyzed: 0,
      authentic_pct: 100,
      suspicious_pct: 0,
      fake_pct: 0,
      pros: [],
      cons: [],
      ai_summary: null,
    };

    await withStubbedRoute(
      (params) =>
        realBuyOrWaitService.executeBuyOrWaitAdvice(params, {
          getCachedMasterProductBySlug: async () =>
            ({
              id: 'prod-no-ts',
              slug: 'no-timestamp-phone',
              name: 'No Timestamp Phone',
              status: 'published',
              specifications: { category_slug: 'smartphones' },
            }) as never,
          getCachedMasterProductOffers: async () => [],
          getCachedMasterProductPriceHistoryWindow: async () =>
            emptyHistoryWindow,
          getCachedMasterProductReviewSummary: async () => emptyReviewSummary,
          now: () => requestNowMs,
        }),
      async (route) => {
        const res = await route.GET(
          new NextRequest(`${BASE_URL}?slug=no-timestamp-phone&locale=en`, {
            headers: { 'x-forwarded-for': '203.0.113.20' },
          })
        );
        assert.equal(res.status, 200);
        assert.equal(res.headers.get('x-rate-data-freshness'), 'unknown');
        const body = (await res.json()) as {
          ok: boolean;
          data: { observedAt: string };
        };
        assert.equal(body.ok, true);
        assert.equal(body.data.observedAt, requestNowIso);
      }
    );

    await withStubbedRoute(
      (params) =>
        realBuyOrWaitService.executeBuyOrWaitAdvice(params, {
          getCachedMasterProductBySlug: async () =>
            ({
              id: 'prod-updated-at',
              slug: 'updated-at-phone',
              name: 'Updated At Phone',
              status: 'published',
              updated_at: productUpdatedAtIso,
              specifications: { category_slug: 'smartphones' },
            }) as never,
          getCachedMasterProductOffers: async () => [],
          getCachedMasterProductPriceHistoryWindow: async () =>
            emptyHistoryWindow,
          getCachedMasterProductReviewSummary: async () => emptyReviewSummary,
          now: () => requestNowMs,
        }),
      async (route) => {
        const res = await route.GET(
          new NextRequest(`${BASE_URL}?slug=updated-at-phone&locale=en`, {
            headers: { 'x-forwarded-for': '203.0.113.21' },
          })
        );
        assert.equal(res.status, 200);
        assert.equal(
          res.headers.get('x-rate-data-freshness'),
          productUpdatedAtIso
        );
      }
    );

    await withStubbedRoute(
      (params) =>
        realBuyOrWaitService.executeBuyOrWaitAdvice(params, {
          getCachedMasterProductBySlug: async () =>
            ({
              id: 'prod-offer-ts',
              slug: 'offer-ts-phone',
              name: 'Offer Timestamp Phone',
              status: 'published',
              updated_at: productUpdatedAtIso,
              specifications: { category_slug: 'smartphones' },
            }) as never,
          getCachedMasterProductOffers: async () =>
            [
              {
                id: 'offer-1',
                price_current: 15_000_000,
                price_original: 16_000_000,
                availability: 'in_stock',
                observed_at: offerObservedAtIso,
                merchant: { is_official: true, risk_score: 10 },
              },
            ] as never,
          getCachedMasterProductPriceHistoryWindow: async () =>
            emptyHistoryWindow,
          getCachedMasterProductReviewSummary: async () => emptyReviewSummary,
          now: () => requestNowMs,
        }),
      async (route) => {
        const res = await route.GET(
          new NextRequest(`${BASE_URL}?slug=offer-ts-phone&locale=en`, {
            headers: { 'x-forwarded-for': '203.0.113.22' },
          })
        );
        assert.equal(res.status, 200);
        assert.equal(
          res.headers.get('x-rate-data-freshness'),
          offerObservedAtIso
        );
      }
    );
  });

  it('answers 400 on missing, duplicate, or invalid slug/locale parameters', async () => {
    await withStubbedRoute(
      async () => MOCK_RESULT,
      async (route) => {
        const cases = [
          `${BASE_URL}`,
          `${BASE_URL}?slug=a&slug=b`,
          `${BASE_URL}?slug=../bad`,
          `${BASE_URL}?slug=${'a'.repeat(121)}`,
          `${BASE_URL}?slug=iphone-16-256gb&locale=fr`,
          `${BASE_URL}?slug=iphone-16-256gb&locale=vi&locale=en`,
        ];
        for (const url of cases) {
          const res = await route.GET(
            new NextRequest(url, {
              headers: { 'x-forwarded-for': '203.0.113.11' },
            })
          );
          assert.equal(res.status, 400, `Expected 400 for ${url}`);
          assert.equal(res.headers.get('cache-control'), 'no-store');
          assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
        }
      }
    );
  });

  it('answers 404 when product is not found', async () => {
    await withStubbedRoute(
      async () => ({
        ok: false,
        code: 'NOT_FOUND',
        error: 'Product not found',
      }),
      async (route) => {
        const res = await route.GET(
          new NextRequest(`${BASE_URL}?slug=missing-item`, {
            headers: { 'x-forwarded-for': '203.0.113.12' },
          })
        );
        assert.equal(res.status, 404);
        assert.equal(res.headers.get('cache-control'), 'no-store');
        const body = (await res.json()) as { ok: boolean; code: string };
        assert.equal(body.ok, false);
        assert.equal(body.code, 'NOT_FOUND');
      }
    );
  });

  it('enforces the 60 req/min rate limit with 429, no-store, and RateLimit-Policy', async () => {
    await withStubbedRoute(
      async () => MOCK_RESULT,
      async (route) => {
        let lastStatus = 0;
        let lastRes: Response | null = null;
        for (let i = 0; i < 61; i += 1) {
          const res = await route.GET(
            new NextRequest(`${BASE_URL}?slug=iphone-16-256gb`, {
              headers: { 'x-forwarded-for': '203.0.113.99' },
            })
          );
          lastStatus = res.status;
          lastRes = res;
        }
        assert.equal(lastStatus, 429);
        assert.equal(lastRes?.headers.get('cache-control'), 'no-store');
        assert.ok(lastRes?.headers.get('retry-after'));
        assert.equal(lastRes?.headers.get('ratelimit-limit'), '60');
        assert.equal(lastRes?.headers.get('ratelimit-remaining'), '0');
        assert.equal(lastRes?.headers.get('ratelimit-policy'), '60;w=60');
        assert.match(
          lastRes?.headers.get('access-control-expose-headers') ?? '',
          /(?:^|,)\s*RateLimit-Policy\s*(?:,|$)/
        );
      }
    );
  });

  it('answers 503 SERVICE_UNAVAILABLE on RateDataUnavailableError and PGRST000-PGRST003', async () => {
    const errors: unknown[] = [
      new RateDataUnavailableError('outage', null),
      Object.assign(new Error('pgrst000'), { code: 'PGRST000' }),
      Object.assign(new Error('pgrst001'), { code: 'PGRST001' }),
      Object.assign(new Error('pgrst002'), { code: 'PGRST002' }),
      Object.assign(new Error('pgrst003'), { code: 'PGRST003' }),
    ];
    for (const err of errors) {
      await withStubbedRoute(
        async () => {
          throw err;
        },
        async (route) => {
          const res = await route.GET(
            new NextRequest(`${BASE_URL}?slug=iphone-16-256gb`, {
              headers: { 'x-forwarded-for': '203.0.113.13' },
            })
          );
          assert.equal(res.status, 503);
          assert.equal(res.headers.get('cache-control'), 'no-store');
          const body = (await res.json()) as { ok: boolean; code: string };
          assert.equal(body.ok, false);
          assert.equal(body.code, 'SERVICE_UNAVAILABLE');
        }
      );
    }
  });

  it('answers 500 with 60/60/60/60;w=60 policy headers on outer GET catch (DOS/Rate#6779)', async () => {
    let rlCalls = 0;
    await withStubbedRoute(
      async () => {
        throw new Error('trigger inner catch');
      },
      async (route) => {
        const res = await route.GET(
          new NextRequest(`${BASE_URL}?slug=iphone-16-256gb`, {
            headers: { 'x-forwarded-for': '203.0.113.199' },
          })
        );
        assert.equal(
          rlCalls,
          1,
          'must escape inner catch into outer GET catch'
        );
        assert.equal(res.status, 500);
        assert.equal(res.headers.get('cache-control'), 'no-store');
        assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
        assert.equal(res.headers.get('x-rate-data-freshness'), 'unknown');
        assert.equal(res.headers.get('access-control-allow-origin'), '*');
        assert.equal(res.headers.get('ratelimit-limit'), '60');
        assert.equal(res.headers.get('ratelimit-remaining'), '60');
        assert.equal(res.headers.get('ratelimit-reset'), '60');
        assert.equal(res.headers.get('ratelimit-policy'), '60;w=60');
        assert.equal(res.headers.get('retry-after'), null);
        const body = (await res.json()) as {
          ok: boolean;
          error: string;
          code?: string;
        };
        assert.deepEqual(body, {
          ok: false,
          error: 'Failed to compute buy-or-wait advice',
          code: 'INTERNAL_ERROR',
        });
      },
      {
        buildRateLimitHeaders: () => {
          rlCalls += 1;
          throw new Error('escape inner catch');
        },
      }
    );
  });

  it('registers /api/v1/rate/buy-or-wait and schemas in OpenAPI 3.1.0 spec', () => {
    const spec = buildRateOpenApiSpec('https://rate.vn');
    assert.equal(spec.openapi, '3.1.0');
    const op = spec.paths['/api/v1/rate/buy-or-wait']?.get;
    assert.ok(op, 'OpenAPI must register GET /api/v1/rate/buy-or-wait');
    assert.equal(op.operationId, 'getBuyOrWaitAdvice');
    const slugParam = op.parameters?.find((p) => p.name === 'slug');
    assert.equal(slugParam?.schema?.maxLength, 120);
    for (const status of ['200', '400', '404', '429', '500', '503']) {
      assert.ok(op.responses[status], `Missing OpenAPI response ${status}`);
    }
    const resp200Headers = op.responses['200']?.headers;
    assert.equal(
      resp200Headers?.['X-Content-Type-Options']?.schema?.example,
      'nosniff'
    );
    assert.ok(resp200Headers?.['X-Rate-Data-Freshness']);
    assert.equal(resp200Headers?.['RateLimit-Limit']?.schema?.example, 60);
    assert.equal(resp200Headers?.['RateLimit-Remaining']?.schema?.example, 60);
    assert.equal(resp200Headers?.['RateLimit-Reset']?.schema?.example, 60);
    assert.equal(
      resp200Headers?.['RateLimit-Policy']?.schema?.example,
      '60;w=60'
    );
    const schemas = spec.components.schemas;
    assert.ok(schemas.BuyOrWaitResult, 'Missing BuyOrWaitResult schema');
    assert.ok(schemas.BuyOrWaitSignals, 'Missing BuyOrWaitSignals schema');

    const serialized = JSON.stringify({
      op,
      schemas: { a: schemas.BuyOrWaitResult, b: schemas.BuyOrWaitSignals },
    });
    assert.equal(EM_EN_DASH_RE.test(serialized), false);
    assert.equal(TEN_POINT_RE.test(serialized), false);
  });
});
