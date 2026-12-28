import assert from 'node:assert/strict';
import Module from 'node:module';
import { afterEach, describe, it } from 'node:test';
import { NextRequest } from 'next/server';
import { RateDataUnavailableError } from '@/lib/rate-api';
import {
  DATA_FRESHNESS_HEADER,
  DATA_FRESHNESS_UNKNOWN,
  PUBLIC_API_CALLS_METRIC,
  PUBLIC_API_DURATION_METRIC,
  setTelemetryMetricSinkForTests,
  type MetricAttributes,
} from '@/server/rate/agent-telemetry';
import * as realBuyOrWaitService from '@/server/rate/buy-or-wait';
import * as realShoppingIntentService from '@/server/rate/shopping-intent';
import type {
  CrossPlatformDealRadarResponse,
  CrossPlatformDealRadarWithStatusResult,
} from '@/server/rate/deals';
import type * as AiDigestRouteModule from '../ai-digest/route';
import type * as BuyOrWaitRouteModule from '../buy-or-wait/route';
import type * as IntentParseRouteModule from '../watchlist/intent-parse/route';
import type * as IntentMatchRouteModule from '../watchlist/intent-match/route';

interface CapturedMetric {
  name: string;
  value: number;
  attributes?: MetricAttributes;
}

const PII_UA_CHATGPT =
  'ChatGPT-User/1.0 user=joy@rate.vn ip=203.0.113.99 token=secret_wave197';

const MOCK_RADAR: CrossPlatformDealRadarResponse = {
  generatedAt: '2026-12-28T04:00:00.000Z',
  categoryFilter: 'all',
  platformFilter: 'all',
  totalClustersAnalyzed: 4,
  totalOffersAnalyzed: 12,
  totalMerchantsAnalyzed: 3,
  genuineDeals: [
    {
      id: 'deal-1',
      verdict: 'genuine_all_time_low',
      verdictBadgeVi: 'Gia tot',
      productSlug: 'iphone-16-256gb',
      productName: 'iPhone 16 256GB',
      brand: 'Apple',
      categorySlug: 'smartphones',
      productHref: '/smartphones/iphone-16-256gb',
      imageUrl: null,
      platform: 'cellphones',
      merchantId: 'm-1',
      merchantName: 'CellphoneS',
      isOfficialMall: true,
      merchantRiskScore: 10,
      offerUrl: 'https://cellphones.com.vn/iphone-16-256gb',
      currency: 'VND',
      priceCurrent: 19_500_000,
      priceOriginal: 22_990_000,
      marketMedianPrice: 22_000_000,
      marketMinPrice: 19_500_000,
      marketMaxPrice: 23_000_000,
      savingsVsMedianVnd: 2_500_000,
      savingsVsMedianPct: 11.4,
      marketOfferCount: 4,
      claimedDiscountPct: 15.2,
      fakeMarkupPct: 0,
      jreviewsScore10: 8.4,
      ratingSource: 'expert',
      explanationVi: 'Verified drop',
      observed_at: '2026-12-28T03:30:00.000Z',
    },
  ],
  fakeSaleTraps: [],
  priceSpreadLeaders: [],
};

const HEALTHY_RADAR_RESULT: CrossPlatformDealRadarWithStatusResult = {
  radar: MOCK_RADAR,
  categoryMapDegraded: false,
  itemLinksDegraded: false,
  degraded: false,
};

const MOCK_BUY_OR_WAIT_DATA = {
  slug: 'iphone-16-256gb',
  locale: 'en' as const,
  currency: 'VND' as const,
  verdict: 'buy_now' as const,
  dataStatus: 'ok' as const,
  insufficientData: false,
  confidence: 88,
  confidenceBand: 'high' as const,
  suggestedTargetPriceVnd: 19_500_000,
  reasons: ['Current price is below prior 30-day floor.'],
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
  observedAt: '2026-12-28T03:45:00+00:00',
  canonicalUrl: 'https://rate.vn/smartphones/iphone-16-256gb',
};

function withPatchedModules<T>(
  routeRelPath: string,
  mocks: Record<string, unknown>,
  fn: (route: T) => Promise<void>
): Promise<void> {
  const modInternals = Module as unknown as {
    _load: (
      request: string,
      parent: NodeModule | null,
      isMain: boolean
    ) => unknown;
  };
  const origLoad = modInternals._load;
  const routePath = require.resolve(routeRelPath);
  const prevEntry = require.cache[routePath];
  delete require.cache[routePath];

  modInternals._load = function patchedLoad(
    req: string,
    parent: NodeModule | null,
    isMain: boolean
  ): unknown {
    if (Object.hasOwn(mocks, req)) {
      return mocks[req];
    }
    return origLoad.call(this, req, parent, isMain);
  };

  return (async () => {
    try {
      const isolated = require(routePath) as T;
      await fn(isolated);
    } finally {
      modInternals._load = origLoad;
      if (prevEntry) {
        require.cache[routePath] = prevEntry;
      } else {
        delete require.cache[routePath];
      }
    }
  })();
}

function installCaptureSink(): CapturedMetric[] {
  const captured: CapturedMetric[] = [];
  setTelemetryMetricSinkForTests((name, value, attributes) => {
    captured.push({ name, value, attributes });
  });
  return captured;
}

function assertBoundedTwoMetrics(
  captured: CapturedMetric[],
  expected: { endpoint: string; client_group: string; outcome: string }
): void {
  assert.equal(captured.length, 2, 'must emit exactly 2 metrics per request');
  assert.equal(captured[0]!.name, PUBLIC_API_CALLS_METRIC);
  assert.equal(captured[0]!.value, 1);
  assert.deepEqual(captured[0]!.attributes, expected);
  assert.equal(captured[1]!.name, PUBLIC_API_DURATION_METRIC);
  assert.ok(
    Number.isFinite(captured[1]!.value) && captured[1]!.value >= 0,
    'duration metric must be finite and non-negative'
  );
  assert.deepEqual(captured[1]!.attributes, expected);

  const serialized = JSON.stringify(captured);
  for (const forbidden of [
    'joy@rate.vn',
    '203.0.113.99',
    'secret_wave197',
    'ChatGPT-User',
  ]) {
    assert.equal(
      serialized.includes(forbidden),
      false,
      `metric payload leaked forbidden token: ${forbidden}`
    );
  }
}

afterEach(() => {
  setTelemetryMetricSinkForTests(null);
});

describe('Wave 197 AI REST route telemetry and freshness parity (DOS/Rate#6072)', () => {
  it('ai-digest emits bounded non-PII metrics for 200, 400, 429, 500, 503 and isolates throwing sink', async () => {
    let radarBehavior: () => Promise<CrossPlatformDealRadarWithStatusResult> =
      async () => HEALTHY_RADAR_RESULT;

    await withPatchedModules<typeof AiDigestRouteModule>(
      '../ai-digest/route',
      {
        '@/server/rate/deals': {
          getCrossPlatformDealRadarWithStatus: () => radarBehavior(),
        },
      },
      async (route) => {
        const captured = installCaptureSink();

        // 200 OK JSON
        const res200 = await route.GET(
          new NextRequest('https://rate.vn/api/v1/rate/ai-digest?format=json', {
            headers: {
              'User-Agent': PII_UA_CHATGPT,
              'x-forwarded-for': '198.51.100.10',
            },
          })
        );
        assert.equal(res200.status, 200);
        assert.equal(
          res200.headers.get(DATA_FRESHNESS_HEADER),
          '2026-12-28T03:30:00.000Z'
        );
        assertBoundedTwoMetrics(captured, {
          endpoint: '/api/v1/rate/ai-digest',
          client_group: 'chatgpt',
          outcome: 'success',
        });

        // 400 invalid query
        captured.length = 0;
        const res400 = await route.GET(
          new NextRequest('https://rate.vn/api/v1/rate/ai-digest?format=xml', {
            headers: {
              'User-Agent': 'ClaudeBot/1.0',
              'x-forwarded-for': '198.51.100.11',
            },
          })
        );
        assert.equal(res400.status, 400);
        assert.equal(
          res400.headers.get(DATA_FRESHNESS_HEADER),
          DATA_FRESHNESS_UNKNOWN
        );
        assertBoundedTwoMetrics(captured, {
          endpoint: '/api/v1/rate/ai-digest',
          client_group: 'claude',
          outcome: 'client_error',
        });

        // 503 transient outage
        captured.length = 0;
        radarBehavior = async () => {
          throw new RateDataUnavailableError('db unavailable', null);
        };
        const res503 = await route.GET(
          new NextRequest('https://rate.vn/api/v1/rate/ai-digest', {
            headers: {
              'User-Agent': 'PerplexityBot/1.0',
              'x-forwarded-for': '198.51.100.12',
            },
          })
        );
        assert.equal(res503.status, 503);
        assertBoundedTwoMetrics(captured, {
          endpoint: '/api/v1/rate/ai-digest',
          client_group: 'perplexity',
          outcome: 'error',
        });

        // 500 unexpected error
        captured.length = 0;
        radarBehavior = async () => {
          throw new Error('boom');
        };
        const res500 = await route.GET(
          new NextRequest('https://rate.vn/api/v1/rate/ai-digest', {
            headers: {
              'User-Agent': 'Google-Extended/1.0',
              'x-forwarded-for': '198.51.100.13',
            },
          })
        );
        assert.equal(res500.status, 500);
        assertBoundedTwoMetrics(captured, {
          endpoint: '/api/v1/rate/ai-digest',
          client_group: 'gemini',
          outcome: 'error',
        });

        // 429 rate limited (exhaust 60/min bucket for dedicated IP)
        radarBehavior = async () => HEALTHY_RADAR_RESULT;
        for (let i = 0; i < 60; i += 1) {
          const okRes = await route.GET(
            new NextRequest('https://rate.vn/api/v1/rate/ai-digest', {
              headers: {
                'User-Agent': 'curl/8.7.1',
                'x-forwarded-for': '198.51.100.99',
              },
            })
          );
          assert.equal(okRes.status, 200);
        }
        captured.length = 0;
        const res429 = await route.GET(
          new NextRequest('https://rate.vn/api/v1/rate/ai-digest', {
            headers: {
              'User-Agent': 'curl/8.7.1',
              'x-forwarded-for': '198.51.100.99',
            },
          })
        );
        assert.equal(res429.status, 429);
        assertBoundedTwoMetrics(captured, {
          endpoint: '/api/v1/rate/ai-digest',
          client_group: 'bot',
          outcome: 'rate_limited',
        });

        // Throwing metric sink never fails the HTTP response
        setTelemetryMetricSinkForTests(() => {
          throw new Error('sink offline');
        });
        const resIsolated = await route.GET(
          new NextRequest('https://rate.vn/api/v1/rate/ai-digest', {
            headers: {
              'User-Agent': 'Cursor/0.49.6',
              'x-forwarded-for': '198.51.100.14',
            },
          })
        );
        assert.equal(resIsolated.status, 200);
        const body = (await resIsolated.json()) as { ok: boolean };
        assert.equal(body.ok, true);
      }
    );
  });

  it('buy-or-wait emits X-Rate-Data-Freshness, bounded non-PII metrics for 200/400/404/429/500/503, and isolates throwing sink', async () => {
    let adviseBehavior: typeof realBuyOrWaitService.executeBuyOrWaitAdvice =
      async () => ({
        ok: true,
        degraded: false,
        data: MOCK_BUY_OR_WAIT_DATA,
      });

    await withPatchedModules<typeof BuyOrWaitRouteModule>(
      '../buy-or-wait/route',
      {
        '@/server/rate/buy-or-wait': {
          ...realBuyOrWaitService,
          executeBuyOrWaitAdvice: (input: {
            slug: string;
            locale: 'vi' | 'en';
          }) => adviseBehavior(input),
        },
      },
      async (route) => {
        const captured = installCaptureSink();

        // 200 OK emits normalized UTC X-Rate-Data-Freshness and exposes it via CORS
        const res200 = await route.GET(
          new NextRequest(
            'https://rate.vn/api/v1/rate/buy-or-wait?slug=iphone-16-256gb&locale=en',
            {
              headers: {
                'User-Agent': PII_UA_CHATGPT,
                'x-forwarded-for': '198.51.100.20',
              },
            }
          )
        );
        assert.equal(res200.status, 200);
        assert.equal(
          res200.headers.get(DATA_FRESHNESS_HEADER),
          '2026-12-28T03:45:00.000Z'
        );
        assert.match(
          res200.headers.get('access-control-expose-headers') ?? '',
          /X-Rate-Data-Freshness/
        );
        assertBoundedTwoMetrics(captured, {
          endpoint: '/api/v1/rate/buy-or-wait',
          client_group: 'chatgpt',
          outcome: 'success',
        });

        // 200 OK with invalid observedAt falls back to unknown
        captured.length = 0;
        adviseBehavior = async () => ({
          ok: true,
          degraded: false,
          data: { ...MOCK_BUY_OR_WAIT_DATA, observedAt: 'not-a-timestamp' },
        });
        const resUnknownFresh = await route.GET(
          new NextRequest(
            'https://rate.vn/api/v1/rate/buy-or-wait?slug=iphone-16-256gb',
            {
              headers: {
                'User-Agent': 'Claude-User/1.0',
                'x-forwarded-for': '198.51.100.21',
              },
            }
          )
        );
        assert.equal(resUnknownFresh.status, 200);
        assert.equal(
          resUnknownFresh.headers.get(DATA_FRESHNESS_HEADER),
          DATA_FRESHNESS_UNKNOWN
        );
        assertBoundedTwoMetrics(captured, {
          endpoint: '/api/v1/rate/buy-or-wait',
          client_group: 'claude',
          outcome: 'success',
        });

        // 400 invalid slug
        captured.length = 0;
        const res400 = await route.GET(
          new NextRequest('https://rate.vn/api/v1/rate/buy-or-wait', {
            headers: {
              'User-Agent': 'curl/8.7.1',
              'x-forwarded-for': '198.51.100.22',
            },
          })
        );
        assert.equal(res400.status, 400);
        assert.equal(
          res400.headers.get(DATA_FRESHNESS_HEADER),
          DATA_FRESHNESS_UNKNOWN
        );
        assertBoundedTwoMetrics(captured, {
          endpoint: '/api/v1/rate/buy-or-wait',
          client_group: 'bot',
          outcome: 'client_error',
        });

        // 404 not found
        captured.length = 0;
        adviseBehavior = async () => ({
          ok: false,
          code: 'NOT_FOUND',
          error: 'Product not found',
        });
        const res404 = await route.GET(
          new NextRequest(
            'https://rate.vn/api/v1/rate/buy-or-wait?slug=missing-phone',
            {
              headers: {
                'User-Agent': 'Perplexity-User/1.0',
                'x-forwarded-for': '198.51.100.23',
              },
            }
          )
        );
        assert.equal(res404.status, 404);
        assert.equal(
          res404.headers.get(DATA_FRESHNESS_HEADER),
          DATA_FRESHNESS_UNKNOWN
        );
        assertBoundedTwoMetrics(captured, {
          endpoint: '/api/v1/rate/buy-or-wait',
          client_group: 'perplexity',
          outcome: 'client_error',
        });

        // 503 transient outage
        captured.length = 0;
        adviseBehavior = async () => {
          throw new RateDataUnavailableError('db timeout', null);
        };
        const res503 = await route.GET(
          new NextRequest(
            'https://rate.vn/api/v1/rate/buy-or-wait?slug=iphone-16-256gb',
            {
              headers: {
                'User-Agent': 'Gemini-Deep-Research/1.0',
                'x-forwarded-for': '198.51.100.24',
              },
            }
          )
        );
        assert.equal(res503.status, 503);
        assertBoundedTwoMetrics(captured, {
          endpoint: '/api/v1/rate/buy-or-wait',
          client_group: 'gemini',
          outcome: 'error',
        });

        // 500 unexpected error
        captured.length = 0;
        adviseBehavior = async () => {
          throw new Error('unexpected error');
        };
        const res500 = await route.GET(
          new NextRequest(
            'https://rate.vn/api/v1/rate/buy-or-wait?slug=iphone-16-256gb',
            {
              headers: {
                'User-Agent': 'DOSClaw/2.0',
                'x-forwarded-for': '198.51.100.25',
              },
            }
          )
        );
        assert.equal(res500.status, 500);
        assertBoundedTwoMetrics(captured, {
          endpoint: '/api/v1/rate/buy-or-wait',
          client_group: 'mcp-client',
          outcome: 'error',
        });

        // 429 rate limited
        adviseBehavior = async () => ({
          ok: true,
          degraded: false,
          data: MOCK_BUY_OR_WAIT_DATA,
        });
        for (let i = 0; i < 60; i += 1) {
          const okRes = await route.GET(
            new NextRequest(
              'https://rate.vn/api/v1/rate/buy-or-wait?slug=iphone-16-256gb',
              {
                headers: {
                  'User-Agent': 'curl/8.7.1',
                  'x-forwarded-for': '198.51.100.98',
                },
              }
            )
          );
          assert.equal(okRes.status, 200);
        }
        captured.length = 0;
        const res429 = await route.GET(
          new NextRequest(
            'https://rate.vn/api/v1/rate/buy-or-wait?slug=iphone-16-256gb',
            {
              headers: {
                'User-Agent': 'curl/8.7.1',
                'x-forwarded-for': '198.51.100.98',
              },
            }
          )
        );
        assert.equal(res429.status, 429);
        assertBoundedTwoMetrics(captured, {
          endpoint: '/api/v1/rate/buy-or-wait',
          client_group: 'bot',
          outcome: 'rate_limited',
        });

        // Throwing metric sink never breaks response
        setTelemetryMetricSinkForTests(() => {
          throw new Error('sink offline');
        });
        const resIsolated = await route.GET(
          new NextRequest(
            'https://rate.vn/api/v1/rate/buy-or-wait?slug=iphone-16-256gb',
            {
              headers: {
                'User-Agent': 'curl/8.7.1',
                'x-forwarded-for': '198.51.100.26',
              },
            }
          )
        );
        assert.equal(resIsolated.status, 200);
        assert.equal(
          resIsolated.headers.get(DATA_FRESHNESS_HEADER),
          '2026-12-28T03:45:00.000Z'
        );
      }
    );
  });

  it('watchlist/intent-parse emits bounded non-PII metrics for 200/400/403/429/500 and isolates throwing sink', async () => {
    let parseBehavior: typeof realShoppingIntentService.parseShoppingIntent = (
      query,
      locale
    ) => realShoppingIntentService.parseShoppingIntent(query, locale);

    await withPatchedModules<typeof IntentParseRouteModule>(
      '../watchlist/intent-parse/route',
      {
        '@/server/rate/shopping-intent': {
          ...realShoppingIntentService,
          parseShoppingIntent: (query: unknown, locale?: unknown) =>
            parseBehavior(query as string, locale as 'vi' | 'en'),
        },
      },
      async (route) => {
        const captured = installCaptureSink();

        // 200 OK
        const res200 = await route.POST(
          new NextRequest(
            'https://rate.vn/api/v1/rate/watchlist/intent-parse',
            {
              method: 'POST',
              headers: {
                'Content-Type': 'application/json',
                Origin: 'https://rate.vn',
                'User-Agent': PII_UA_CHATGPT,
                'x-forwarded-for': '198.51.100.30',
              },
              body: JSON.stringify({
                query: 'iphone duoi 20 trieu',
                locale: 'vi',
              }),
            }
          )
        );
        assert.equal(res200.status, 200);
        assertBoundedTwoMetrics(captured, {
          endpoint: '/api/v1/rate/watchlist/intent-parse',
          client_group: 'chatgpt',
          outcome: 'success',
        });

        // 400 invalid JSON
        captured.length = 0;
        const res400 = await route.POST(
          new NextRequest(
            'https://rate.vn/api/v1/rate/watchlist/intent-parse',
            {
              method: 'POST',
              headers: {
                'Content-Type': 'application/json',
                Origin: 'https://rate.vn',
                'User-Agent': 'ClaudeBot/1.0',
                'x-forwarded-for': '198.51.100.31',
              },
              body: '{invalid',
            }
          )
        );
        assert.equal(res400.status, 400);
        assertBoundedTwoMetrics(captured, {
          endpoint: '/api/v1/rate/watchlist/intent-parse',
          client_group: 'claude',
          outcome: 'client_error',
        });

        // 403 disallowed origin
        captured.length = 0;
        const res403 = await route.POST(
          new NextRequest(
            'https://rate.vn/api/v1/rate/watchlist/intent-parse',
            {
              method: 'POST',
              headers: {
                'Content-Type': 'application/json',
                Origin: 'https://evil.example',
                'User-Agent': 'PerplexityBot/1.0',
                'x-forwarded-for': '198.51.100.32',
              },
              body: JSON.stringify({ query: 'iphone', locale: 'vi' }),
            }
          )
        );
        assert.equal(res403.status, 403);
        assertBoundedTwoMetrics(captured, {
          endpoint: '/api/v1/rate/watchlist/intent-parse',
          client_group: 'perplexity',
          outcome: 'client_error',
        });

        // 500 internal error
        captured.length = 0;
        parseBehavior = () => {
          throw new Error('parser crash');
        };
        const res500 = await route.POST(
          new NextRequest(
            'https://rate.vn/api/v1/rate/watchlist/intent-parse',
            {
              method: 'POST',
              headers: {
                'Content-Type': 'application/json',
                Origin: 'https://rate.vn',
                'User-Agent': 'Google-Extended/1.0',
                'x-forwarded-for': '198.51.100.33',
              },
              body: JSON.stringify({ query: 'iphone', locale: 'vi' }),
            }
          )
        );
        assert.equal(res500.status, 500);
        assertBoundedTwoMetrics(captured, {
          endpoint: '/api/v1/rate/watchlist/intent-parse',
          client_group: 'gemini',
          outcome: 'error',
        });

        // 429 rate limited
        parseBehavior = (query, locale) =>
          realShoppingIntentService.parseShoppingIntent(query, locale);
        for (let i = 0; i < 60; i += 1) {
          const okRes = await route.POST(
            new NextRequest(
              'https://rate.vn/api/v1/rate/watchlist/intent-parse',
              {
                method: 'POST',
                headers: {
                  'Content-Type': 'application/json',
                  Origin: 'https://rate.vn',
                  'User-Agent': 'curl/8.7.1',
                  'x-forwarded-for': '198.51.100.97',
                },
                body: JSON.stringify({ query: 'iphone', locale: 'vi' }),
              }
            )
          );
          assert.equal(okRes.status, 200);
        }
        captured.length = 0;
        const res429 = await route.POST(
          new NextRequest(
            'https://rate.vn/api/v1/rate/watchlist/intent-parse',
            {
              method: 'POST',
              headers: {
                'Content-Type': 'application/json',
                Origin: 'https://rate.vn',
                'User-Agent': 'curl/8.7.1',
                'x-forwarded-for': '198.51.100.97',
              },
              body: JSON.stringify({ query: 'iphone', locale: 'vi' }),
            }
          )
        );
        assert.equal(res429.status, 429);
        assertBoundedTwoMetrics(captured, {
          endpoint: '/api/v1/rate/watchlist/intent-parse',
          client_group: 'bot',
          outcome: 'rate_limited',
        });

        // Throwing metric sink never breaks response
        setTelemetryMetricSinkForTests(() => {
          throw new Error('sink offline');
        });
        const resIsolated = await route.POST(
          new NextRequest(
            'https://rate.vn/api/v1/rate/watchlist/intent-parse',
            {
              method: 'POST',
              headers: {
                'Content-Type': 'application/json',
                Origin: 'https://rate.vn',
                'User-Agent': 'Cursor/0.49.6',
                'x-forwarded-for': '198.51.100.34',
              },
              body: JSON.stringify({ query: 'laptop', locale: 'en' }),
            }
          )
        );
        assert.equal(resIsolated.status, 200);
      }
    );
  });

  it('watchlist/intent-match emits bounded non-PII metrics for 200/400/403/429/500/503 and isolates throwing sink', async () => {
    let quotaBehavior = async () => ({
      allowed: true,
      limit: 20,
      remaining: 19,
      resetSeconds: 60,
      quotaStoreUnavailable: false,
    });
    let matchBehavior = async () => ({
      criteria: {
        categorySlug: 'smartphones',
        minPriceVnd: null,
        maxPriceVnd: 20_000_000,
        minRamGb: null,
        minStorageGb: null,
        brands: ['apple'],
        trustedMerchantsOnly: false,
        genuineDealsOnly: false,
        minStars5: null,
        keywords: [],
      },
      matches: [],
      totalEvaluated: 0,
      freshness: '2026-12-28T03:50:00.000Z',
    });

    await withPatchedModules<typeof IntentMatchRouteModule>(
      '../watchlist/intent-match/route',
      {
        '@/server/rate/shopping-intent': {
          ...realShoppingIntentService,
          checkIntentMatchDeploymentQuota: () => quotaBehavior(),
          matchShoppingIntent: () => matchBehavior(),
        },
      },
      async (route) => {
        const captured = installCaptureSink();
        const validPayload = JSON.stringify({
          locale: 'vi',
          criteria: {
            categorySlug: 'smartphones',
            minPriceVnd: null,
            maxPriceVnd: 20_000_000,
            minRamGb: null,
            minStorageGb: null,
            brands: ['apple'],
            trustedMerchantsOnly: false,
            genuineDealsOnly: false,
            minStars5: null,
            keywords: [],
          },
        });

        // 200 OK
        const res200 = await route.POST(
          new NextRequest(
            'https://rate.vn/api/v1/rate/watchlist/intent-match',
            {
              method: 'POST',
              headers: {
                'Content-Type': 'application/json',
                Origin: 'https://rate.vn',
                'User-Agent': PII_UA_CHATGPT,
              },
              body: validPayload,
            }
          )
        );
        assert.equal(res200.status, 200);
        assert.equal(
          res200.headers.get(DATA_FRESHNESS_HEADER),
          '2026-12-28T03:50:00.000Z'
        );
        assertBoundedTwoMetrics(captured, {
          endpoint: '/api/v1/rate/watchlist/intent-match',
          client_group: 'chatgpt',
          outcome: 'success',
        });

        // 400 invalid JSON
        captured.length = 0;
        const res400 = await route.POST(
          new NextRequest(
            'https://rate.vn/api/v1/rate/watchlist/intent-match',
            {
              method: 'POST',
              headers: {
                'Content-Type': 'application/json',
                Origin: 'https://rate.vn',
                'User-Agent': 'ClaudeBot/1.0',
              },
              body: '{bad',
            }
          )
        );
        assert.equal(res400.status, 400);
        assertBoundedTwoMetrics(captured, {
          endpoint: '/api/v1/rate/watchlist/intent-match',
          client_group: 'claude',
          outcome: 'client_error',
        });

        // 403 disallowed origin
        captured.length = 0;
        const res403 = await route.POST(
          new NextRequest(
            'https://rate.vn/api/v1/rate/watchlist/intent-match',
            {
              method: 'POST',
              headers: {
                'Content-Type': 'application/json',
                Origin: 'https://evil.example',
                'User-Agent': 'PerplexityBot/1.0',
              },
              body: validPayload,
            }
          )
        );
        assert.equal(res403.status, 403);
        assertBoundedTwoMetrics(captured, {
          endpoint: '/api/v1/rate/watchlist/intent-match',
          client_group: 'perplexity',
          outcome: 'client_error',
        });

        // 429 rate limited
        captured.length = 0;
        quotaBehavior = async () => ({
          allowed: false,
          limit: 20,
          remaining: 0,
          resetSeconds: 45,
          quotaStoreUnavailable: false,
        });
        const res429 = await route.POST(
          new NextRequest(
            'https://rate.vn/api/v1/rate/watchlist/intent-match',
            {
              method: 'POST',
              headers: {
                'Content-Type': 'application/json',
                Origin: 'https://rate.vn',
                'User-Agent': 'curl/8.7.1',
              },
              body: validPayload,
            }
          )
        );
        assert.equal(res429.status, 429);
        assertBoundedTwoMetrics(captured, {
          endpoint: '/api/v1/rate/watchlist/intent-match',
          client_group: 'bot',
          outcome: 'rate_limited',
        });

        // 503 quota store unavailable
        captured.length = 0;
        quotaBehavior = async () => ({
          allowed: false,
          limit: 20,
          remaining: 0,
          resetSeconds: 10,
          quotaStoreUnavailable: true,
        });
        const res503 = await route.POST(
          new NextRequest(
            'https://rate.vn/api/v1/rate/watchlist/intent-match',
            {
              method: 'POST',
              headers: {
                'Content-Type': 'application/json',
                Origin: 'https://rate.vn',
                'User-Agent': 'Google-Extended/1.0',
              },
              body: validPayload,
            }
          )
        );
        assert.equal(res503.status, 503);
        assertBoundedTwoMetrics(captured, {
          endpoint: '/api/v1/rate/watchlist/intent-match',
          client_group: 'gemini',
          outcome: 'error',
        });

        // 500 unexpected match error
        captured.length = 0;
        quotaBehavior = async () => ({
          allowed: true,
          limit: 20,
          remaining: 18,
          resetSeconds: 60,
          quotaStoreUnavailable: false,
        });
        matchBehavior = async () => {
          throw new Error('matcher boom');
        };
        const res500 = await route.POST(
          new NextRequest(
            'https://rate.vn/api/v1/rate/watchlist/intent-match',
            {
              method: 'POST',
              headers: {
                'Content-Type': 'application/json',
                Origin: 'https://rate.vn',
                'User-Agent': 'DOSClaw/2.4.0',
              },
              body: validPayload,
            }
          )
        );
        assert.equal(res500.status, 500);
        assertBoundedTwoMetrics(captured, {
          endpoint: '/api/v1/rate/watchlist/intent-match',
          client_group: 'mcp-client',
          outcome: 'error',
        });

        // Throwing metric sink never fails HTTP response
        matchBehavior = async () => ({
          criteria: {
            categorySlug: 'smartphones',
            minPriceVnd: null,
            maxPriceVnd: 20_000_000,
            minRamGb: null,
            minStorageGb: null,
            brands: ['apple'],
            trustedMerchantsOnly: false,
            genuineDealsOnly: false,
            minStars5: null,
            keywords: [],
          },
          matches: [],
          totalEvaluated: 0,
          freshness: '2026-12-28T03:50:00.000Z',
        });
        setTelemetryMetricSinkForTests(() => {
          throw new Error('sink offline');
        });
        const resIsolated = await route.POST(
          new NextRequest(
            'https://rate.vn/api/v1/rate/watchlist/intent-match',
            {
              method: 'POST',
              headers: {
                'Content-Type': 'application/json',
                Origin: 'https://rate.vn',
                'User-Agent': 'curl/8.7.1',
              },
              body: validPayload,
            }
          )
        );
        assert.equal(resIsolated.status, 200);
      }
    );
  });
});
