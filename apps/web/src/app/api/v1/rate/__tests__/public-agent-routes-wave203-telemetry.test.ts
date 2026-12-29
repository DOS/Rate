import assert from 'node:assert/strict';
import Module from 'node:module';
import { afterEach, describe, it } from 'node:test';
import { NextRequest } from 'next/server';
import { RateDataUnavailableError } from '@/lib/rate-api';
import { withQuietConsole } from '@/lib/__tests__/quiet-console';
import * as realServerRate from '@/server/rate';
import * as realAgentTelemetry from '@/server/rate/agent-telemetry';
import {
  DATA_FRESHNESS_HEADER,
  DATA_FRESHNESS_UNKNOWN,
  PUBLIC_API_CALLS_METRIC,
  PUBLIC_API_DURATION_METRIC,
  PUBLIC_API_ENDPOINTS,
  classifyHttpOutcome,
  recordPublicApiCallMetric,
  setTelemetryMetricSinkForTests,
  type MetricAttributes,
} from '@/server/rate/agent-telemetry';
import * as realBusinesses from '@/server/rate/businesses';
import * as realComboCart from '@/server/rate/combo-cart';
import type * as BusinessesRouteModule from '../businesses/route';
import type * as ComboCartRouteModule from '../combo-cart/route';
import type * as LeaderboardRouteModule from '../leaderboard/route';
import type * as MarkdownRouteModule from '../markdown/route';

interface CapturedMetric {
  name: string;
  value: number;
  attributes?: MetricAttributes;
}

const MARKDOWN_ENDPOINT = '/api/v1/rate/markdown';
const COMBO_CART_ENDPOINT = '/api/v1/rate/combo-cart';
const LEADERBOARD_ENDPOINT = '/api/v1/rate/leaderboard';
const BUSINESSES_ENDPOINT = '/api/v1/rate/businesses';

const PII_UA_CHATGPT =
  'ChatGPT-User/1.0 user=joy@rate.vn ip=203.0.113.203 query="iphone-16-secret" token=secret_wave203';
const FRESH_OFFER_ISO = '2026-12-27T11:30:00.000Z';
const FRESH_MASTER_ISO = '2026-12-26T09:15:00.000Z';
const FRESH_BUSINESS_ISO = '2026-12-27T08:45:00.000Z';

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
  assert.equal(Object.is(captured[1]!.value, -0), false);
  assert.ok(
    Number.isFinite(captured[1]!.value) && captured[1]!.value >= 0,
    'duration metric must be finite and non-negative'
  );
  assert.deepEqual(captured[1]!.attributes, expected);

  const serialized = JSON.stringify(captured);
  for (const forbidden of [
    'joy@rate.vn',
    '203.0.113.203',
    'iphone-16-secret',
    'secret_wave203',
    'ChatGPT-User',
    'alpha-phone',
    'beta-buds',
    'fptshop',
  ]) {
    assert.equal(
      serialized.includes(forbidden),
      false,
      `metric payload leaked forbidden value: ${forbidden}`
    );
  }
}

function makeThrowingUserAgentRequest(base: NextRequest): NextRequest {
  return new Proxy(base, {
    get(target, prop) {
      if (prop === 'headers') {
        const realHeaders = Reflect.get(target, 'headers', target) as Headers;
        return new Proxy(realHeaders, {
          get(hTarget, hProp) {
            if (hProp === 'get') {
              return (name: string) => {
                if (name.toLowerCase() === 'user-agent') {
                  throw new Error('throwing User-Agent getter');
                }
                return hTarget.get(name);
              };
            }
            const hVal = Reflect.get(hTarget, hProp, hTarget);
            return typeof hVal === 'function' ? hVal.bind(hTarget) : hVal;
          },
        });
      }
      const value = Reflect.get(target, prop, target);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
}

function makeComboResult(
  overrides: Record<string, unknown> = {}
): Record<string, unknown> {
  return {
    ok: true,
    degraded: false,
    offerObservedAtByAllocationKey: {
      'alpha-phone::offer-1': FRESH_OFFER_ISO,
      // Newer rejected bait offer timestamp must not spoof freshness header.
      'alpha-phone::bait-offer': '2026-12-28T12:00:00.000Z',
    },
    itemOfferPriceObservedAtBySlug: {
      'alpha-phone': FRESH_OFFER_ISO,
    },
    masterUpdatedAtById: {
      '11111111-1111-4111-8111-111111116172': FRESH_MASTER_ISO,
    },
    data: {
      items: [
        {
          requestedSlug: 'alpha-phone',
          resolvedSlug: 'alpha-phone-128gb',
          itemSlug: 'alpha-phone',
          productHref: '/smartphones/alpha-phone',
          found: true,
        },
        {
          requestedSlug: 'beta-buds',
          resolvedSlug: 'beta-buds-pro',
          itemSlug: 'beta-buds',
          productHref: '/earbuds/beta-buds',
          found: true,
        },
      ],
      missingSlugs: [],
      uncoveredSlugs: [],
      singleStoreBest: {
        allocations: [{ itemSlug: 'alpha-phone', offerId: 'offer-1' }],
      },
      multiStoreOptimal: null,
      savingsVsSingleStoreVnd: 0,
      merchantBadges: [],
    },
    ...overrides,
  };
}

function makeLeaderboardProduct(
  overrides: Record<string, unknown> = {}
): Record<string, unknown> {
  return {
    id: '22222222-2222-4222-8222-222222226172',
    slug: 'alpha-phone-128gb',
    name: 'Alpha Phone 128GB',
    brand: 'Alpha',
    model: 'Alpha Phone',
    status: 'published',
    rating_score: 4.7,
    user_rating_weighted: 4.7,
    average_rating: 4.7,
    expert_rating: 9.0,
    total_reviews: 20,
    authentic_review_count: 20,
    min_price: 15_000_000,
    max_price: 16_000_000,
    merchant_count: 2,
    updated_at: FRESH_MASTER_ISO,
    metadata: { category_slug: 'smartphones' },
    specifications: { category_slug: 'smartphones' },
    key_specs: {},
    images: [],
    ...overrides,
  };
}

function makeValidBusiness(
  overrides: Record<string, unknown> = {}
): Record<string, unknown> {
  return {
    id: '33333333-3333-4333-8333-333333336172',
    slug: 'fptshop-com-vn',
    name: 'FPT Shop',
    legal_name: 'FPT Retail JSC',
    primary_type: 'seller',
    business_roles: ['seller'],
    country_code: 'VN',
    website_url: 'https://fptshop.com.vn',
    primary_domain: 'fptshop.com.vn',
    additional_domains: [],
    logo_url: null,
    description: 'Verified electronics retailer.',
    verification_status: 'verified',
    domain_verified_at: FRESH_BUSINESS_ISO,
    verified_at: FRESH_BUSINESS_ISO,
    approved_listing_count: 10,
    created_at: FRESH_MASTER_ISO,
    updated_at: FRESH_BUSINESS_ISO,
    ...overrides,
  };
}

async function withBackwardMonotonicClock(
  fn: () => Promise<void>
): Promise<void> {
  const perf = globalThis.performance;
  const origPerfNow = perf.now;
  let tick = 0;
  perf.now = () => {
    tick += 1;
    // Step backward between start and end to verify clamping >= 0.
    return tick === 1 ? 5000 : 4900;
  };
  try {
    await fn();
  } finally {
    perf.now = origPerfNow;
  }
}

afterEach(() => {
  setTelemetryMetricSinkForTests(null);
});

describe('Wave 203 public agent routes telemetry (DOS/Rate#6172)', () => {
  it('registers all 4 endpoints in PUBLIC_API_ENDPOINTS (total >= 17) and maps rate_limited outcome', () => {
    assert.ok(PUBLIC_API_ENDPOINTS.length >= 17);
    assert.equal(classifyHttpOutcome(429), 'rate_limited');
    const captured = installCaptureSink();
    for (const endpoint of [
      MARKDOWN_ENDPOINT,
      COMBO_CART_ENDPOINT,
      LEADERBOARD_ENDPOINT,
      BUSINESSES_ENDPOINT,
    ] as const) {
      assert.ok(PUBLIC_API_ENDPOINTS.includes(endpoint));
      captured.length = 0;
      recordPublicApiCallMetric({
        endpoint,
        userAgent: PII_UA_CHATGPT,
        outcome: 'rate_limited',
        durationMs: -12.5,
      });
      assertBoundedTwoMetrics(captured, {
        endpoint,
        client_group: 'chatgpt',
        outcome: 'rate_limited',
      });
      assert.equal(captured[1]!.value, 0);
    }
  });

  it('markdown route emits bounded zero-PII metrics and X-Rate-Data-Freshness across 200, 400, 429, 500, 503, backward clock, and throwing sink', async () => {
    let businessImpl: () => Promise<unknown> = async () => ({
      businesses: [],
      total: 0,
      degraded: false,
    });

    await withPatchedModules<typeof MarkdownRouteModule>(
      '../markdown/route',
      {
        '@/server/rate/businesses': {
          ...realBusinesses,
          listPublicBusinesses: () => businessImpl(),
        },
      },
      async (route) => {
        const captured = installCaptureSink();

        // 200 OK (static path)
        const res200 = await route.GET(
          new NextRequest(
            'https://rate.vn/api/v1/rate/markdown?path=/developers&locale=en',
            {
              headers: {
                'User-Agent': PII_UA_CHATGPT,
                'x-forwarded-for': '198.51.203.10',
              },
            }
          )
        );
        assert.equal(res200.status, 200);
        assert.equal(
          res200.headers.get(DATA_FRESHNESS_HEADER),
          DATA_FRESHNESS_UNKNOWN
        );
        assert.equal(res200.headers.get('x-content-type-options'), 'nosniff');
        assertBoundedTwoMetrics(captured, {
          endpoint: MARKDOWN_ENDPOINT,
          client_group: 'chatgpt',
          outcome: 'success',
        });

        // 400 invalid path
        captured.length = 0;
        const res400 = await route.GET(
          new NextRequest(
            'https://rate.vn/api/v1/rate/markdown?path=http://evil.example/iphone-16-secret',
            {
              headers: {
                'User-Agent': 'ClaudeBot/1.0',
                'x-forwarded-for': '198.51.203.11',
              },
            }
          )
        );
        assert.equal(res400.status, 400);
        assert.equal(
          res400.headers.get(DATA_FRESHNESS_HEADER),
          DATA_FRESHNESS_UNKNOWN
        );
        assert.equal(res400.headers.get('cache-control'), 'no-store');
        assertBoundedTwoMetrics(captured, {
          endpoint: MARKDOWN_ENDPOINT,
          client_group: 'claude',
          outcome: 'client_error',
        });

        // 500 unexpected error on /businesses
        captured.length = 0;
        businessImpl = async () => {
          throw new Error('markdown businesses boom');
        };
        const res500 = await route.GET(
          new NextRequest(
            'https://rate.vn/api/v1/rate/markdown?path=/businesses',
            {
              headers: {
                'User-Agent': 'Cursor/0.49.6',
                'x-forwarded-for': '198.51.203.12',
              },
            }
          )
        );
        assert.equal(res500.status, 500);
        assert.equal(
          res500.headers.get(DATA_FRESHNESS_HEADER),
          DATA_FRESHNESS_UNKNOWN
        );
        assertBoundedTwoMetrics(captured, {
          endpoint: MARKDOWN_ENDPOINT,
          client_group: 'mcp-client',
          outcome: 'error',
        });

        // 503 RateDataUnavailableError on /businesses
        captured.length = 0;
        businessImpl = async () => {
          throw new RateDataUnavailableError('directory down', null);
        };
        const res503 = await route.GET(
          new NextRequest(
            'https://rate.vn/api/v1/rate/markdown?path=/businesses',
            {
              headers: {
                'User-Agent': 'Google-Extended/1.0',
                'x-forwarded-for': '198.51.203.13',
              },
            }
          )
        );
        assert.equal(res503.status, 503);
        assert.equal(
          res503.headers.get(DATA_FRESHNESS_HEADER),
          DATA_FRESHNESS_UNKNOWN
        );
        assertBoundedTwoMetrics(captured, {
          endpoint: MARKDOWN_ENDPOINT,
          client_group: 'gemini',
          outcome: 'error',
        });

        // 429 direct rate limit (121st request on dedicated IP)
        let res429: Response | null = null;
        for (let i = 0; i < 121; i += 1) {
          captured.length = 0;
          const res = await route.GET(
            new NextRequest(
              'https://rate.vn/api/v1/rate/markdown?path=/compare&locale=en',
              {
                headers: {
                  'User-Agent': 'PerplexityBot/1.0',
                  'x-forwarded-for': '198.51.203.42',
                },
              }
            )
          );
          if (res.status === 429) {
            res429 = res;
            break;
          }
          assert.equal(res.status, 200);
        }
        assert.ok(res429, 'expected 429 on direct markdown limiter');
        assert.equal(
          res429.headers.get(DATA_FRESHNESS_HEADER),
          DATA_FRESHNESS_UNKNOWN
        );
        assert.equal(res429.headers.get('ratelimit-remaining'), '0');
        assertBoundedTwoMetrics(captured, {
          endpoint: MARKDOWN_ENDPOINT,
          client_group: 'perplexity',
          outcome: 'rate_limited',
        });

        // Throwing metric sink never breaks response
        setTelemetryMetricSinkForTests(() => {
          throw new Error('sink offline');
        });
        const resSink = await route.GET(
          new NextRequest(
            'https://rate.vn/api/v1/rate/markdown?path=/developers&locale=en',
            {
              headers: {
                'User-Agent': 'curl/8.7.1',
                'x-forwarded-for': '198.51.203.14',
              },
            }
          )
        );
        assert.equal(resSink.status, 200);
        assert.equal(
          resSink.headers.get(DATA_FRESHNESS_HEADER),
          DATA_FRESHNESS_UNKNOWN
        );

        // Throwing User-Agent getter falls back to client_group: 'other'
        // and backward monotonic clock clamps durationMs to 0
        setTelemetryMetricSinkForTests((name, value, attributes) => {
          captured.push({ name, value, attributes });
        });
        captured.length = 0;
        await withBackwardMonotonicClock(async () => {
          const resUaThrow = await route.GET(
            makeThrowingUserAgentRequest(
              new NextRequest(
                'https://rate.vn/api/v1/rate/markdown?path=/developers&locale=en',
                { headers: { 'x-forwarded-for': '198.51.203.15' } }
              )
            )
          );
          assert.equal(resUaThrow.status, 200);
        });
        assertBoundedTwoMetrics(captured, {
          endpoint: MARKDOWN_ENDPOINT,
          client_group: 'other',
          outcome: 'success',
        });
        assert.equal(captured[1]!.value, 0);
      }
    );
  });

  it('combo-cart route emits bounded zero-PII metrics and X-Rate-Data-Freshness across 200, 400, 429, 500, 503, backward clock, and throwing sink', async () => {
    let comboImpl: () => Promise<unknown> = async () => makeComboResult();

    await withPatchedModules<typeof ComboCartRouteModule>(
      '../combo-cart/route',
      {
        '@/server/rate/combo-cart': {
          ...realComboCart,
          executeComboCartOptimization: () => comboImpl(),
        },
      },
      async (route) => {
        const captured = installCaptureSink();

        // 200 OK with real offer freshness
        const res200 = await route.GET(
          new NextRequest(
            'https://rate.vn/api/v1/rate/combo-cart?items=alpha-phone,beta-buds',
            {
              headers: {
                'User-Agent': PII_UA_CHATGPT,
                'x-forwarded-for': '198.51.203.20',
              },
            }
          )
        );
        assert.equal(res200.status, 200);
        assert.equal(
          res200.headers.get(DATA_FRESHNESS_HEADER),
          FRESH_OFFER_ISO
        );
        assert.equal(res200.headers.get('x-content-type-options'), 'nosniff');
        assert.equal(res200.headers.get('ratelimit-policy'), '60;w=60');
        assertBoundedTwoMetrics(captured, {
          endpoint: COMBO_CART_ENDPOINT,
          client_group: 'chatgpt',
          outcome: 'success',
        });

        // 400 invalid query (missing items)
        captured.length = 0;
        const res400 = await route.GET(
          new NextRequest('https://rate.vn/api/v1/rate/combo-cart', {
            headers: {
              'User-Agent': 'Claude-User/1.0',
              'x-forwarded-for': '198.51.203.21',
            },
          })
        );
        assert.equal(res400.status, 400);
        assert.equal(
          res400.headers.get(DATA_FRESHNESS_HEADER),
          DATA_FRESHNESS_UNKNOWN
        );
        assert.equal(res400.headers.get('cache-control'), 'no-store');
        assertBoundedTwoMetrics(captured, {
          endpoint: COMBO_CART_ENDPOINT,
          client_group: 'claude',
          outcome: 'client_error',
        });

        // 500 unexpected error
        captured.length = 0;
        comboImpl = async () => {
          throw new Error('combo cart boom');
        };
        const res500 = await route.GET(
          new NextRequest(
            'https://rate.vn/api/v1/rate/combo-cart?items=alpha-phone,beta-buds',
            {
              headers: {
                'User-Agent': 'DOSClaw/2.4.0',
                'x-forwarded-for': '198.51.203.22',
              },
            }
          )
        );
        assert.equal(res500.status, 500);
        assert.equal(
          res500.headers.get(DATA_FRESHNESS_HEADER),
          DATA_FRESHNESS_UNKNOWN
        );
        assertBoundedTwoMetrics(captured, {
          endpoint: COMBO_CART_ENDPOINT,
          client_group: 'mcp-client',
          outcome: 'error',
        });

        // 503 RateDataUnavailableError
        captured.length = 0;
        comboImpl = async () => {
          throw new RateDataUnavailableError('combo outage', null);
        };
        const res503 = await route.GET(
          new NextRequest(
            'https://rate.vn/api/v1/rate/combo-cart?items=alpha-phone,beta-buds',
            {
              headers: {
                'User-Agent': 'Gemini-Deep-Research/1.0',
                'x-forwarded-for': '198.51.203.23',
              },
            }
          )
        );
        assert.equal(res503.status, 503);
        assert.equal(
          res503.headers.get(DATA_FRESHNESS_HEADER),
          DATA_FRESHNESS_UNKNOWN
        );
        assertBoundedTwoMetrics(captured, {
          endpoint: COMBO_CART_ENDPOINT,
          client_group: 'gemini',
          outcome: 'error',
        });

        // 429 rate limited (61st request on dedicated IP)
        comboImpl = async () => makeComboResult();
        let res429: Response | null = null;
        for (let i = 0; i < 61; i += 1) {
          captured.length = 0;
          const res = await route.GET(
            new NextRequest(
              'https://rate.vn/api/v1/rate/combo-cart?items=alpha-phone,beta-buds',
              {
                headers: {
                  'User-Agent': 'Perplexity-User/1.0',
                  'x-forwarded-for': '198.51.203.99',
                },
              }
            )
          );
          if (res.status === 429) {
            res429 = res;
            break;
          }
          assert.equal(res.status, 200);
        }
        assert.ok(res429, 'expected 429 on combo-cart limiter');
        assert.equal(
          res429.headers.get(DATA_FRESHNESS_HEADER),
          DATA_FRESHNESS_UNKNOWN
        );
        assert.equal(res429.headers.get('ratelimit-policy'), '60;w=60');
        // Expose rate-limit headers and X-Rate-Data-Freshness on 429 responses.
        assert.equal(
          res429.headers.get('access-control-expose-headers'),
          'Retry-After, RateLimit-Limit, RateLimit-Remaining, RateLimit-Reset, RateLimit-Policy, X-Rate-Data-Freshness'
        );
        assertBoundedTwoMetrics(captured, {
          endpoint: COMBO_CART_ENDPOINT,
          client_group: 'perplexity',
          outcome: 'rate_limited',
        });

        // Throwing metric sink never breaks response
        setTelemetryMetricSinkForTests(() => {
          throw new Error('sink offline');
        });
        const resSink = await route.GET(
          new NextRequest(
            'https://rate.vn/api/v1/rate/combo-cart?items=alpha-phone,beta-buds',
            {
              headers: {
                'User-Agent': 'curl/8.7.1',
                'x-forwarded-for': '198.51.203.24',
              },
            }
          )
        );
        assert.equal(resSink.status, 200);
        assert.equal(
          resSink.headers.get(DATA_FRESHNESS_HEADER),
          FRESH_OFFER_ISO
        );

        // Throwing User-Agent getter + backward clock
        setTelemetryMetricSinkForTests((name, value, attributes) => {
          captured.push({ name, value, attributes });
        });
        captured.length = 0;
        await withBackwardMonotonicClock(async () => {
          const resUaThrow = await route.GET(
            makeThrowingUserAgentRequest(
              new NextRequest(
                'https://rate.vn/api/v1/rate/combo-cart?items=alpha-phone,beta-buds',
                { headers: { 'x-forwarded-for': '198.51.203.25' } }
              )
            )
          );
          assert.equal(resUaThrow.status, 200);
        });
        assertBoundedTwoMetrics(captured, {
          endpoint: COMBO_CART_ENDPOINT,
          client_group: 'other',
          outcome: 'success',
        });
        assert.equal(captured[1]!.value, 0);
      }
    );
  });

  it('leaderboard route emits bounded zero-PII metrics and X-Rate-Data-Freshness across 200, 400, 500, 503, backward clock, and throwing sink', async () => {
    let productsImpl: () => Promise<unknown> = async () => [
      makeLeaderboardProduct(),
    ];
    let offersImpl: () => Promise<unknown> = async () =>
      new Map([
        [
          '22222222-2222-4222-8222-222222226172',
          [
            {
              id: 'off-1',
              platform: 'shopee',
              url: 'https://shopee.vn/product/1/1',
              price_current: 15_000_000,
              price_original: 16_000_000,
              availability: 'in_stock',
              observed_at: FRESH_OFFER_ISO,
              merchant: {
                id: 'm-1',
                name: 'Alpha Mall',
                platform: 'shopee',
                is_official: true,
                risk_score: 5,
              },
            },
          ],
        ],
      ]);

    await withPatchedModules<typeof LeaderboardRouteModule>(
      '../leaderboard/route',
      {
        '@/server/rate': {
          ...realServerRate,
          getCachedMasterProducts: () => productsImpl(),
          getCachedFilteredReviewCountsByMaster: async () => ({}),
          getMasterProductOffersBatch: () => offersImpl(),
        },
      },
      async (route) => {
        const captured = installCaptureSink();

        // 200 OK with offer freshness winning over master updated_at
        const res200 = await route.GET(
          new NextRequest(
            'https://rate.vn/api/v1/rate/leaderboard?category=smartphones&limit=5',
            { headers: { 'User-Agent': PII_UA_CHATGPT } }
          )
        );
        assert.equal(res200.status, 200);
        assert.equal(
          res200.headers.get(DATA_FRESHNESS_HEADER),
          FRESH_OFFER_ISO
        );
        assert.equal(res200.headers.get('x-content-type-options'), 'nosniff');
        assertBoundedTwoMetrics(captured, {
          endpoint: LEADERBOARD_ENDPOINT,
          client_group: 'chatgpt',
          outcome: 'success',
        });

        // 400 invalid URL
        captured.length = 0;
        const res400 = await route.GET({
          url: '//evil.example/api/v1/rate/leaderboard',
          headers: new Headers({ 'User-Agent': 'ClaudeBot/1.0' }),
        } as unknown as NextRequest);
        assert.equal(res400.status, 400);
        assert.equal(
          res400.headers.get(DATA_FRESHNESS_HEADER),
          DATA_FRESHNESS_UNKNOWN
        );
        assert.equal(res400.headers.get('cache-control'), 'no-store');
        assertBoundedTwoMetrics(captured, {
          endpoint: LEADERBOARD_ENDPOINT,
          client_group: 'claude',
          outcome: 'client_error',
        });

        // 500 unexpected error
        captured.length = 0;
        productsImpl = async () => {
          throw new Error('leaderboard boom');
        };
        const res500 = await route.GET(
          new NextRequest(
            'https://rate.vn/api/v1/rate/leaderboard?category=smartphones',
            { headers: { 'User-Agent': 'Cursor/0.49.6' } }
          )
        );
        assert.equal(res500.status, 500);
        assert.equal(
          res500.headers.get(DATA_FRESHNESS_HEADER),
          DATA_FRESHNESS_UNKNOWN
        );
        assertBoundedTwoMetrics(captured, {
          endpoint: LEADERBOARD_ENDPOINT,
          client_group: 'mcp-client',
          outcome: 'error',
        });

        // 503 RateDataUnavailableError
        captured.length = 0;
        productsImpl = async () => {
          throw new RateDataUnavailableError('leaderboard outage', null);
        };
        const res503 = await route.GET(
          new NextRequest(
            'https://rate.vn/api/v1/rate/leaderboard?category=smartphones',
            { headers: { 'User-Agent': 'Google-Extended/1.0' } }
          )
        );
        assert.equal(res503.status, 503);
        assert.equal(
          res503.headers.get(DATA_FRESHNESS_HEADER),
          DATA_FRESHNESS_UNKNOWN
        );
        assertBoundedTwoMetrics(captured, {
          endpoint: LEADERBOARD_ENDPOINT,
          client_group: 'gemini',
          outcome: 'error',
        });

        // Throwing metric sink never breaks response
        productsImpl = async () => [makeLeaderboardProduct()];
        offersImpl = async () => new Map();
        setTelemetryMetricSinkForTests(() => {
          throw new Error('sink offline');
        });
        const resSink = await route.GET(
          new NextRequest(
            'https://rate.vn/api/v1/rate/leaderboard?category=smartphones',
            { headers: { 'User-Agent': 'curl/8.7.1' } }
          )
        );
        assert.equal(resSink.status, 200);
        assert.equal(
          resSink.headers.get(DATA_FRESHNESS_HEADER),
          FRESH_MASTER_ISO
        );

        // Throwing User-Agent getter + backward clock
        setTelemetryMetricSinkForTests((name, value, attributes) => {
          captured.push({ name, value, attributes });
        });
        captured.length = 0;
        await withBackwardMonotonicClock(async () => {
          const resUaThrow = await route.GET(
            makeThrowingUserAgentRequest(
              new NextRequest(
                'https://rate.vn/api/v1/rate/leaderboard?category=smartphones'
              )
            )
          );
          assert.equal(resUaThrow.status, 200);
        });
        assertBoundedTwoMetrics(captured, {
          endpoint: LEADERBOARD_ENDPOINT,
          client_group: 'other',
          outcome: 'success',
        });
        assert.equal(captured[1]!.value, 0);
      }
    );
  });

  it('businesses route emits bounded zero-PII metrics and X-Rate-Data-Freshness across 200, 400, 500, backward clock, and throwing sink', async () => {
    let businessImpl: () => Promise<unknown> = async () => ({
      businesses: [makeValidBusiness()],
      total: 1,
      degraded: false,
    });

    await withQuietConsole(async () => {
      await withPatchedModules<typeof BusinessesRouteModule>(
        '../businesses/route',
        {
          '@/server/rate/businesses': {
            ...realBusinesses,
            listPublicBusinesses: () => businessImpl(),
          },
        },
        async (route) => {
          assert.deepEqual(Object.keys(route).sort(), ['GET', 'OPTIONS']);
          const captured = installCaptureSink();

          // 200 OK with real updated_at freshness
          const res200 = await route.GET(
            new NextRequest(
              'https://rate.vn/api/v1/rate/businesses?q=fptshop&limit=5',
              { headers: { 'User-Agent': PII_UA_CHATGPT } }
            )
          );
          assert.equal(res200.status, 200);
          assert.equal(
            res200.headers.get(DATA_FRESHNESS_HEADER),
            FRESH_BUSINESS_ISO
          );
          assert.match(
            res200.headers.get('access-control-expose-headers') ?? '',
            /X-Rate-Data-Freshness/
          );
          assert.equal(res200.headers.get('x-content-type-options'), 'nosniff');
          assert.equal(res200.headers.get('vary'), 'Origin');
          assertBoundedTwoMetrics(captured, {
            endpoint: BUSINESSES_ENDPOINT,
            client_group: 'chatgpt',
            outcome: 'success',
          });

          // 400 invalid type filter
          captured.length = 0;
          const res400 = await route.GET(
            new NextRequest(
              'https://rate.vn/api/v1/rate/businesses?type=not_a_real_type',
              { headers: { 'User-Agent': 'ClaudeBot/1.0' } }
            )
          );
          assert.equal(res400.status, 400);
          assert.equal(
            res400.headers.get(DATA_FRESHNESS_HEADER),
            DATA_FRESHNESS_UNKNOWN
          );
          assert.match(
            res400.headers.get('access-control-expose-headers') ?? '',
            /X-Rate-Data-Freshness/
          );
          assert.equal(res400.headers.get('cache-control'), 'no-store');
          assertBoundedTwoMetrics(captured, {
            endpoint: BUSINESSES_ENDPOINT,
            client_group: 'claude',
            outcome: 'client_error',
          });

          // 500 unexpected error
          captured.length = 0;
          businessImpl = async () => {
            throw new Error('businesses boom');
          };
          const res500 = await route.GET(
            new NextRequest('https://rate.vn/api/v1/rate/businesses', {
              headers: { 'User-Agent': 'PerplexityBot/1.0' },
            })
          );
          assert.equal(res500.status, 500);
          assert.equal(
            res500.headers.get(DATA_FRESHNESS_HEADER),
            DATA_FRESHNESS_UNKNOWN
          );
          assertBoundedTwoMetrics(captured, {
            endpoint: BUSINESSES_ENDPOINT,
            client_group: 'perplexity',
            outcome: 'error',
          });

          // Throwing metric sink never breaks response
          businessImpl = async () => ({
            businesses: [makeValidBusiness()],
            total: 1,
            degraded: false,
          });
          setTelemetryMetricSinkForTests(() => {
            throw new Error('sink offline');
          });
          const resSink = await route.GET(
            new NextRequest('https://rate.vn/api/v1/rate/businesses', {
              headers: { 'User-Agent': 'curl/8.7.1' },
            })
          );
          assert.equal(resSink.status, 200);
          assert.equal(
            resSink.headers.get(DATA_FRESHNESS_HEADER),
            FRESH_BUSINESS_ISO
          );

          // Throwing User-Agent getter + backward clock
          setTelemetryMetricSinkForTests((name, value, attributes) => {
            captured.push({ name, value, attributes });
          });
          captured.length = 0;
          await withBackwardMonotonicClock(async () => {
            const resUaThrow = await route.GET(
              makeThrowingUserAgentRequest(
                new NextRequest('https://rate.vn/api/v1/rate/businesses')
              )
            );
            assert.equal(resUaThrow.status, 200);
          });
          assertBoundedTwoMetrics(captured, {
            endpoint: BUSINESSES_ENDPOINT,
            client_group: 'other',
            outcome: 'success',
          });
          assert.equal(captured[1]!.value, 0);
        }
      );
    });
  });

  it('survives throwing extractRequestUserAgent, classifyHttpOutcome, and recordPublicApiCallMetric stubs across all 4 routes', async () => {
    const throwingTelemetry = {
      ...realAgentTelemetry,
      extractRequestUserAgent: () => {
        throw new Error('extractRequestUserAgent boom');
      },
      classifyHttpOutcome: () => {
        throw new Error('classifyHttpOutcome boom');
      },
      recordPublicApiCallMetric: () => {
        throw new Error('recordPublicApiCallMetric boom');
      },
    };

    await withPatchedModules<typeof MarkdownRouteModule>(
      '../markdown/route',
      { '@/server/rate/agent-telemetry': throwingTelemetry },
      async (route) => {
        const res = await route.GET(
          new NextRequest(
            'https://rate.vn/api/v1/rate/markdown?path=/developers&locale=en',
            { headers: { 'x-forwarded-for': '198.51.203.70' } }
          )
        );
        assert.equal(res.status, 200);
        assert.equal(
          res.headers.get(DATA_FRESHNESS_HEADER),
          DATA_FRESHNESS_UNKNOWN
        );
      }
    );

    await withPatchedModules<typeof ComboCartRouteModule>(
      '../combo-cart/route',
      {
        '@/server/rate/agent-telemetry': throwingTelemetry,
        '@/server/rate/combo-cart': {
          ...realComboCart,
          executeComboCartOptimization: async () => makeComboResult(),
        },
      },
      async (route) => {
        const res = await route.GET(
          new NextRequest(
            'https://rate.vn/api/v1/rate/combo-cart?items=alpha-phone,beta-buds',
            { headers: { 'x-forwarded-for': '198.51.203.71' } }
          )
        );
        assert.equal(res.status, 200);
        assert.equal(res.headers.get(DATA_FRESHNESS_HEADER), FRESH_OFFER_ISO);
      }
    );

    await withPatchedModules<typeof LeaderboardRouteModule>(
      '../leaderboard/route',
      {
        '@/server/rate/agent-telemetry': throwingTelemetry,
        '@/server/rate': {
          ...realServerRate,
          getCachedMasterProducts: async () => [makeLeaderboardProduct()],
          getCachedFilteredReviewCountsByMaster: async () => ({}),
          getMasterProductOffersBatch: async () => new Map(),
        },
      },
      async (route) => {
        const res = await route.GET(
          new NextRequest(
            'https://rate.vn/api/v1/rate/leaderboard?category=smartphones'
          )
        );
        assert.equal(res.status, 200);
        assert.equal(res.headers.get(DATA_FRESHNESS_HEADER), FRESH_MASTER_ISO);
      }
    );

    await withPatchedModules<typeof BusinessesRouteModule>(
      '../businesses/route',
      {
        '@/server/rate/agent-telemetry': throwingTelemetry,
        '@/server/rate/businesses': {
          ...realBusinesses,
          listPublicBusinesses: async () => ({
            businesses: [makeValidBusiness()],
            total: 1,
            degraded: false,
          }),
        },
      },
      async (route) => {
        const res = await route.GET(
          new NextRequest('https://rate.vn/api/v1/rate/businesses')
        );
        assert.equal(res.status, 200);
        assert.equal(
          res.headers.get(DATA_FRESHNESS_HEADER),
          FRESH_BUSINESS_ISO
        );
      }
    );
  });
});
