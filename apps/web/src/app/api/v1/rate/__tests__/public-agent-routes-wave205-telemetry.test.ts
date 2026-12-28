import assert from 'node:assert/strict';
import Module from 'node:module';
import { afterEach, describe, it } from 'node:test';
import { NextRequest } from 'next/server';
import {
  EMPTY_RATE_PLATFORM_STATS,
  RateDataUnavailableError,
} from '@/lib/rate-api';
import { withQuietConsole } from '@/lib/__tests__/quiet-console';
import * as realServerRate from '@/server/rate';
import * as realApiHandler from '@/server/rate/api-handler';
import * as realChainBranches from '@/lib/chain-branches';
import * as realItemPage from '@/server/rate/item-page';
import {
  DATA_FRESHNESS_HEADER,
  DATA_FRESHNESS_UNKNOWN,
  PUBLIC_API_CALLS_METRIC,
  PUBLIC_API_DURATION_METRIC,
  PUBLIC_API_ENDPOINTS,
  setTelemetryMetricSinkForTests,
  type MetricAttributes,
} from '@/server/rate/agent-telemetry';
import type * as StatsRouteModule from '../stats/route';
import type * as ChainBranchesRouteModule from '../chains/[slug]/branches/route';
import type * as ItemSizeRouteModule from '../item-size/[slug]/route';
import type * as LookupRouteModule from '../lookup/route';

interface CapturedMetric {
  name: string;
  value: number;
  attributes?: MetricAttributes;
}

const STATS_ENDPOINT = '/api/v1/rate/stats';
const CHAIN_BRANCHES_ENDPOINT = '/api/v1/rate/chains/[slug]/branches';
const ITEM_SIZE_ENDPOINT = '/api/v1/rate/item-size/[slug]';
const LOOKUP_ENDPOINT = '/api/v1/rate/lookup';

const PII_UA_CHATGPT =
  'ChatGPT-User/1.0 user=joy@rate.vn ip=203.0.113.205 query="iphone-16-secret" token=secret_wave205';
const OLDER_ISO = '2026-12-26T08:00:00.000Z';
const NEWER_ISO = '2026-12-28T06:30:00.000Z';
const NEWEST_ISO = '2026-12-28T11:45:00.000Z';

let ipCounter = 1;
function nextTestIp(): string {
  ipCounter += 1;
  return `198.51.205.${(ipCounter % 240) + 1}`;
}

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

  // Clear cached chain-branches-api when mocking @/lib/chain-branches so it
  // picks up the patched loader for the duration of the callback.
  const chainApiPath = require.resolve('@/server/rate/chain-branches-api');
  const prevChainApiEntry = require.cache[chainApiPath];
  if (Object.hasOwn(mocks, '@/lib/chain-branches')) {
    delete require.cache[chainApiPath];
  }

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
      if (Object.hasOwn(mocks, '@/lib/chain-branches')) {
        if (prevChainApiEntry) {
          require.cache[chainApiPath] = prevChainApiEntry;
        } else {
          delete require.cache[chainApiPath];
        }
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
    '203.0.113.205',
    'iphone-16-secret',
    'secret_wave205',
    'ChatGPT-User',
    'highlands-coffee',
    'iphone-16-256gb',
    'samsung-qa65qn70h',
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

function makeStatsFixture(overrides: Record<string, unknown> = {}) {
  return {
    ...EMPTY_RATE_PLATFORM_STATS,
    masterProductsCount: 42,
    listingsCount: 120,
    merchantsCount: 15,
    totalReviewsCount: 300,
    recentReviewsSample: [
      {
        id: 'rev-wave205-1',
        author_name: 'Minh',
        rating_star: 5,
        comment: 'Great product.',
        variation: null,
        created_at: OLDER_ISO,
        reviewer_type: 'user',
        upvotes: 1,
        downvotes: 0,
        report_count: 0,
        helpfulness_weight: 1,
        include_in_rating: true,
        criteria_ratings: {},
        verdict: 'authentic',
        fake_probability: 0.01,
        flag_category: 'authentic',
        reason: null,
        signals: null,
        productTitle: 'iPhone 16 Pro',
        productDisplayNames: { vi: 'iPhone 16 Pro', en: 'iPhone 16 Pro' },
        masterSlug: 'iphone-16-pro',
        masterId: 'mp-1',
        masterRouteHref: '/smartphones/iphone-16-pro',
      },
      {
        id: 'rev-wave205-2',
        author_name: 'Linh',
        rating_star: 4,
        comment: 'Solid value.',
        variation: null,
        created_at: NEWER_ISO,
        reviewer_type: 'user',
        upvotes: 2,
        downvotes: 0,
        report_count: 0,
        helpfulness_weight: 1,
        include_in_rating: true,
        criteria_ratings: {},
        verdict: 'authentic',
        fake_probability: 0.02,
        flag_category: 'authentic',
        reason: null,
        signals: null,
        productTitle: 'Galaxy S25',
        productDisplayNames: { vi: 'Galaxy S25', en: 'Galaxy S25' },
        masterSlug: 'galaxy-s25',
        masterId: 'mp-2',
        masterRouteHref: '/smartphones/galaxy-s25',
      },
    ],
    ...overrides,
  };
}

function makeChainBranch(
  index: number,
  overrides: Record<string, unknown> = {}
) {
  return {
    item_id: `bbbbbbbb-bbbb-4bbb-8bbb-${String(index).padStart(12, '0')}`,
    slug: `highlands-branch-${index}`,
    name: `Highlands Branch ${index}`,
    category_slug: 'cafes',
    thumbnail_url: null,
    rating_score: 4.5,
    user_rating_weighted: 4.4,
    authentic_review_count: 10,
    expert_rating: 8.2,
    expert_source_count: 1,
    address: `${index} Dong Khoi`,
    province_code: 'ho-chi-minh',
    district_code: 'quan-1',
    price_min: 45000,
    price_max: 75000,
    price_tier: '$$',
    price_unit: 'VND',
    opening_hours: '07:00-22:30',
    phone: '02812345678',
    star_rating: 4.5,
    ...overrides,
  };
}

function makeOffer(index: number, overrides: Record<string, unknown> = {}) {
  const padded = String(index).padStart(4, '0');
  return {
    id: `offer-${padded}`,
    cluster_id: '11111111-1111-4111-8111-111111116196',
    platform: 'shopee',
    title: `iPhone 16 256GB Offer ${padded}`,
    price_current: 21_000_000 + index * 1_000,
    price_original: 24_990_000,
    currency: 'VND',
    stock: 5,
    in_stock: true,
    rating_star: 4.9,
    rating_count: 20,
    url: `https://shopee.vn/iphone-16-256gb-${padded}`,
    availability: 'in_stock',
    merchant: {
      id: `merchant-${padded}`,
      name: `Shop ${padded}`,
      platform: 'shopee',
      is_official: true,
      rating_star: 4.9,
      follower_count: 1_000,
      location: 'Ho Chi Minh',
      risk_score: 5,
      dosafe_risk_score: 0,
      dosafe_risk_known: true,
      review_risk_score: 10,
      review_risk_breakdown: { total_reviews: 12 },
    },
    ...overrides,
  };
}

afterEach(() => {
  setTelemetryMetricSinkForTests(null);
});

describe('Wave 205 public agent routes telemetry (DOS/Rate#6196)', () => {
  it('registers all 4 endpoints in PUBLIC_API_ENDPOINTS (total === 25)', () => {
    assert.equal(PUBLIC_API_ENDPOINTS.length, 25);
    for (const endpoint of [
      STATS_ENDPOINT,
      CHAIN_BRANCHES_ENDPOINT,
      ITEM_SIZE_ENDPOINT,
      LOOKUP_ENDPOINT,
    ] as const) {
      assert.ok(PUBLIC_API_ENDPOINTS.includes(endpoint));
    }
  });

  it('stats emits metrics, extracts freshness from recentReviewsSample.created_at and updated_at, and preserves error headers', async () => {
    let statsMock: unknown = makeStatsFixture();
    let throwErr: unknown = null;

    await withQuietConsole(() =>
      withPatchedModules<typeof StatsRouteModule>(
        '../stats/route',
        {
          '@/server/rate': {
            ...realServerRate,
            getCachedRatePlatformStats: async () => {
              if (throwErr) throw throwErr;
              return statsMock;
            },
          },
        },
        async (route) => {
          const captured = installCaptureSink();

          // 200 derives freshness from newest recentReviewsSample.created_at
          const res200 = await route.GET(
            new Request('https://rate.vn/api/v1/rate/stats?locale=en', {
              headers: { 'User-Agent': PII_UA_CHATGPT },
            })
          );
          assert.equal(res200.status, 200);
          assert.equal(res200.headers.get(DATA_FRESHNESS_HEADER), NEWER_ISO);
          assert.match(
            res200.headers.get('access-control-expose-headers') ?? '',
            /X-Rate-Data-Freshness/
          );
          assert.equal(
            res200.headers.get('cache-control'),
            'public, s-maxage=60, stale-while-revalidate=300'
          );
          assert.equal(res200.headers.get('x-content-type-options'), 'nosniff');
          assertBoundedTwoMetrics(captured, {
            endpoint: STATS_ENDPOINT,
            client_group: 'chatgpt',
            outcome: 'success',
          });

          // 200 prefers newer updated_at on stats root over review created_at
          captured.length = 0;
          statsMock = makeStatsFixture({ updated_at: NEWEST_ISO });
          const resUpdated = await route.GET(
            new Request('https://rate.vn/api/v1/rate/stats', {
              headers: { 'User-Agent': 'ClaudeBot/1.0' },
            })
          );
          assert.equal(resUpdated.status, 200);
          assert.equal(
            resUpdated.headers.get(DATA_FRESHNESS_HEADER),
            NEWEST_ISO
          );
          assertBoundedTwoMetrics(captured, {
            endpoint: STATS_ENDPOINT,
            client_group: 'claude',
            outcome: 'success',
          });

          // 200 with no timestamps -> unknown
          captured.length = 0;
          statsMock = { ...EMPTY_RATE_PLATFORM_STATS, recentReviewsSample: [] };
          const resUnknown = await route.GET(
            new Request('https://rate.vn/api/v1/rate/stats', {
              headers: { 'User-Agent': 'Google-Extended/1.0' },
            })
          );
          assert.equal(resUnknown.status, 200);
          assert.equal(
            resUnknown.headers.get(DATA_FRESHNESS_HEADER),
            DATA_FRESHNESS_UNKNOWN
          );
          assertBoundedTwoMetrics(captured, {
            endpoint: STATS_ENDPOINT,
            client_group: 'gemini',
            outcome: 'success',
          });

          // 400 invalid URL
          captured.length = 0;
          const res400 = await route.GET({
            url: '//evil.example/stats',
            headers: new Headers({ 'User-Agent': 'curl/8.7.1' }),
          } as unknown as Request);
          assert.equal(res400.status, 400);
          assert.equal(
            res400.headers.get(DATA_FRESHNESS_HEADER),
            DATA_FRESHNESS_UNKNOWN
          );
          assert.equal(res400.headers.get('cache-control'), 'no-store');
          assertBoundedTwoMetrics(captured, {
            endpoint: STATS_ENDPOINT,
            client_group: 'bot',
            outcome: 'client_error',
          });

          // 503 outage & 500 error
          for (const [err, code] of [
            [new RateDataUnavailableError('db down', null), 503],
            [new Error('stats boom'), 500],
          ] as const) {
            captured.length = 0;
            throwErr = err;
            const resErr = await route.GET(
              new Request('https://rate.vn/api/v1/rate/stats', {
                headers: { 'User-Agent': 'PerplexityBot/1.0' },
              })
            );
            assert.equal(resErr.status, code);
            assert.equal(
              resErr.headers.get(DATA_FRESHNESS_HEADER),
              DATA_FRESHNESS_UNKNOWN
            );
            assert.equal(resErr.headers.get('cache-control'), 'no-store');
            assertBoundedTwoMetrics(captured, {
              endpoint: STATS_ENDPOINT,
              client_group: 'perplexity',
              outcome: 'error',
            });
          }

          // Throwing sink + throwing UA header Proxy preserves 200 & freshness
          throwErr = null;
          statsMock = makeStatsFixture();
          setTelemetryMetricSinkForTests(() => {
            throw new Error('synthetic sink failure');
          });
          const resIsolated = await route.GET(
            makeThrowingUserAgentRequest(
              new NextRequest('https://rate.vn/api/v1/rate/stats')
            )
          );
          assert.equal(resIsolated.status, 200);
          assert.equal(
            resIsolated.headers.get(DATA_FRESHNESS_HEADER),
            NEWER_ISO
          );
        }
      )
    );
  });

  it('chains/[slug]/branches emits metrics, chunked freshness across branches/chain, and preserves error headers', async () => {
    let chainMock: unknown = {
      id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
      slug: 'highlands-coffee',
      name: 'Highlands Coffee',
      categorySlug: 'chains',
    };
    let branchesMock: unknown[] = Array.from({ length: 205 }, (_, i) =>
      makeChainBranch(i, {
        updated_at: i === 204 ? NEWER_ISO : i === 0 ? OLDER_ISO : undefined,
      })
    );
    let throwErr: unknown = null;

    await withQuietConsole(() =>
      withPatchedModules<typeof ChainBranchesRouteModule>(
        '../chains/[slug]/branches/route',
        {
          '@/lib/chain-branches': {
            ...realChainBranches,
            resolvePublishedChainItemBySlug: async () => {
              if (throwErr) throw throwErr;
              return chainMock;
            },
            getCachedChainBranches: async () => ({
              total: branchesMock.length,
              filtered_total: branchesMock.length,
              limit: 100,
              offset: 0,
              provinces: [{ code: 'ho-chi-minh', count: branchesMock.length }],
              districts: [],
              branches: branchesMock,
            }),
          },
        },
        async (route) => {
          const captured = installCaptureSink();
          const ctx = { params: Promise.resolve({ slug: 'highlands-coffee' }) };

          // 200 chunked scan picks branch #204 updated_at
          const res200 = await route.GET(
            new NextRequest(
              'https://rate.vn/api/v1/rate/chains/highlands-coffee/branches?limit=100',
              { headers: { 'User-Agent': PII_UA_CHATGPT } }
            ),
            ctx
          );
          assert.equal(res200.status, 200);
          assert.equal(res200.headers.get(DATA_FRESHNESS_HEADER), NEWER_ISO);
          assert.match(
            res200.headers.get('access-control-expose-headers') ?? '',
            /X-Rate-Data-Freshness/
          );
          assert.equal(
            res200.headers.get('cache-control'),
            'public, s-maxage=300, stale-while-revalidate=600'
          );
          assert.equal(res200.headers.get('x-content-type-options'), 'nosniff');
          assertBoundedTwoMetrics(captured, {
            endpoint: CHAIN_BRANCHES_ENDPOINT,
            client_group: 'chatgpt',
            outcome: 'success',
          });

          // 200 picks newer chain updated_at over branch updated_at
          captured.length = 0;
          chainMock = {
            id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
            slug: 'highlands-coffee',
            name: 'Highlands Coffee',
            categorySlug: 'chains',
            updated_at: NEWEST_ISO,
          };
          const resChainTs = await route.GET(
            new NextRequest(
              'https://rate.vn/api/v1/rate/chains/highlands-coffee/branches',
              { headers: { 'User-Agent': 'ClaudeBot/1.0' } }
            ),
            ctx
          );
          assert.equal(resChainTs.status, 200);
          assert.equal(
            resChainTs.headers.get(DATA_FRESHNESS_HEADER),
            NEWEST_ISO
          );
          assertBoundedTwoMetrics(captured, {
            endpoint: CHAIN_BRANCHES_ENDPOINT,
            client_group: 'claude',
            outcome: 'success',
          });

          // 200 with no timestamps -> unknown
          captured.length = 0;
          chainMock = {
            id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
            slug: 'highlands-coffee',
            name: 'Highlands Coffee',
            categorySlug: 'chains',
          };
          branchesMock = [makeChainBranch(0)];
          const resUnknown = await route.GET(
            new NextRequest(
              'https://rate.vn/api/v1/rate/chains/highlands-coffee/branches',
              { headers: { 'User-Agent': 'Cursor/0.49.6' } }
            ),
            ctx
          );
          assert.equal(resUnknown.status, 200);
          assert.equal(
            resUnknown.headers.get(DATA_FRESHNESS_HEADER),
            DATA_FRESHNESS_UNKNOWN
          );
          assertBoundedTwoMetrics(captured, {
            endpoint: CHAIN_BRANCHES_ENDPOINT,
            client_group: 'mcp-client',
            outcome: 'success',
          });

          // 400 invalid slug
          captured.length = 0;
          const res400 = await route.GET(
            new NextRequest('https://rate.vn/api/v1/rate/chains/bad/branches', {
              headers: { 'User-Agent': 'curl/8.7.1' },
            }),
            { params: Promise.resolve({ slug: 'bad slug!' }) }
          );
          assert.equal(res400.status, 400);
          assert.equal(
            res400.headers.get(DATA_FRESHNESS_HEADER),
            DATA_FRESHNESS_UNKNOWN
          );
          assert.equal(res400.headers.get('cache-control'), 'no-store');
          assertBoundedTwoMetrics(captured, {
            endpoint: CHAIN_BRANCHES_ENDPOINT,
            client_group: 'bot',
            outcome: 'client_error',
          });

          // 404 not found
          captured.length = 0;
          chainMock = null;
          const res404 = await route.GET(
            new NextRequest(
              'https://rate.vn/api/v1/rate/chains/missing-chain/branches',
              { headers: { 'User-Agent': 'curl/8.7.1' } }
            ),
            { params: Promise.resolve({ slug: 'missing-chain' }) }
          );
          assert.equal(res404.status, 404);
          assert.equal(
            res404.headers.get(DATA_FRESHNESS_HEADER),
            DATA_FRESHNESS_UNKNOWN
          );
          assert.equal(res404.headers.get('cache-control'), 'no-store');
          assertBoundedTwoMetrics(captured, {
            endpoint: CHAIN_BRANCHES_ENDPOINT,
            client_group: 'bot',
            outcome: 'client_error',
          });

          // 503 & 500
          for (const [err, code] of [
            [new RateDataUnavailableError('db down', null), 503],
            [new Error('chain boom'), 500],
          ] as const) {
            captured.length = 0;
            throwErr = err;
            const resErr = await route.GET(
              new NextRequest(
                'https://rate.vn/api/v1/rate/chains/highlands-coffee/branches',
                { headers: { 'User-Agent': 'Perplexity-User/1.0' } }
              ),
              ctx
            );
            assert.equal(resErr.status, code);
            assert.equal(
              resErr.headers.get(DATA_FRESHNESS_HEADER),
              DATA_FRESHNESS_UNKNOWN
            );
            assert.equal(resErr.headers.get('cache-control'), 'no-store');
            assertBoundedTwoMetrics(captured, {
              endpoint: CHAIN_BRANCHES_ENDPOINT,
              client_group: 'perplexity',
              outcome: 'error',
            });
          }

          // Throwing sink + throwing UA header Proxy preserves 200
          throwErr = null;
          chainMock = {
            id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
            slug: 'highlands-coffee',
            name: 'Highlands Coffee',
            categorySlug: 'chains',
            updated_at: NEWER_ISO,
          };
          setTelemetryMetricSinkForTests(() => {
            throw new Error('synthetic sink failure');
          });
          const resIsolated = await route.GET(
            makeThrowingUserAgentRequest(
              new NextRequest(
                'https://rate.vn/api/v1/rate/chains/highlands-coffee/branches'
              )
            ),
            ctx
          );
          assert.equal(resIsolated.status, 200);
          assert.equal(
            resIsolated.headers.get(DATA_FRESHNESS_HEADER),
            NEWER_ISO
          );
        }
      )
    );
  });

  it('item-size/[slug] emits metrics, chunked freshness across 205 offers, and preserves error headers', async () => {
    let panelMock: unknown = {
      product: {
        id: '11111111-1111-4111-8111-111111116196',
        slug: 'iphone-16-256gb',
        name: 'Apple iPhone 16 256GB',
        display_names: {
          vi: 'Apple iPhone 16 256GB',
          en: 'Apple iPhone 16 256GB',
        },
        brand: 'Apple',
        model_key: 'iphone-16',
        image: null,
        updated_at: OLDER_ISO,
      },
      offers: Array.from({ length: 205 }, (_, i) =>
        makeOffer(i, {
          observed_at: i === 204 ? NEWEST_ISO : i === 0 ? NEWER_ISO : undefined,
        })
      ),
      priceHistory: {
        points: [],
        byOffer: {},
        lowestEverPrice: null,
        lowestEverDate: null,
        lowestEverMerchant: null,
        highestEverPrice: null,
        currentMinPrice: null,
        fakeDiscountCount: 0,
        genuineDealCount: 0,
      },
      radarSignal: {
        verdict: 'genuine_deal',
        savingsPct: 10,
      },
      stats: { minPrice: 21_000_000, maxPrice: 22_000_000, sellerCount: 205 },
      saleState: 'on_sale',
      saleStateKey: null,
    };
    let throwErr: unknown = null;

    await withQuietConsole(() =>
      withPatchedModules<typeof ItemSizeRouteModule>(
        '../item-size/[slug]/route',
        {
          '@/server/rate/item-page': {
            ...realItemPage,
            loadItemSizePanel: async () => {
              if (throwErr) throw throwErr;
              return panelMock;
            },
          },
        },
        async (route) => {
          const captured = installCaptureSink();
          const ctx = { params: Promise.resolve({ slug: 'iphone-16-256gb' }) };

          // 200 chunked scan finds offer #204 observed_at
          const res200 = await route.GET(
            new Request(
              'https://rate.vn/api/v1/rate/item-size/iphone-16-256gb?locale=en',
              { headers: { 'User-Agent': PII_UA_CHATGPT } }
            ),
            ctx
          );
          assert.equal(res200.status, 200);
          assert.equal(res200.headers.get(DATA_FRESHNESS_HEADER), NEWEST_ISO);
          assert.match(
            res200.headers.get('access-control-expose-headers') ?? '',
            /X-Rate-Data-Freshness/
          );
          assert.equal(
            res200.headers.get('cache-control'),
            'public, s-maxage=300, stale-while-revalidate=600'
          );
          assert.equal(res200.headers.get('x-content-type-options'), 'nosniff');
          assertBoundedTwoMetrics(captured, {
            endpoint: ITEM_SIZE_ENDPOINT,
            client_group: 'chatgpt',
            outcome: 'success',
          });

          // 200 no timestamps -> unknown
          captured.length = 0;
          panelMock = {
            ...(panelMock as Record<string, unknown>),
            product: {
              ...(panelMock as { product: Record<string, unknown> }).product,
              updated_at: undefined,
            },
            offers: [makeOffer(0)],
          };
          const resUnknown = await route.GET(
            new Request(
              'https://rate.vn/api/v1/rate/item-size/iphone-16-256gb',
              {
                headers: { 'User-Agent': 'Claude-User/1.0' },
              }
            ),
            ctx
          );
          assert.equal(resUnknown.status, 200);
          assert.equal(
            resUnknown.headers.get(DATA_FRESHNESS_HEADER),
            DATA_FRESHNESS_UNKNOWN
          );
          assertBoundedTwoMetrics(captured, {
            endpoint: ITEM_SIZE_ENDPOINT,
            client_group: 'claude',
            outcome: 'success',
          });

          // 400 invalid slug
          captured.length = 0;
          const res400 = await route.GET(
            new Request('https://rate.vn/api/v1/rate/item-size/bad', {
              headers: { 'User-Agent': 'curl/8.7.1' },
            }),
            { params: Promise.resolve({ slug: 'bad slug!' }) }
          );
          assert.equal(res400.status, 400);
          assert.equal(
            res400.headers.get(DATA_FRESHNESS_HEADER),
            DATA_FRESHNESS_UNKNOWN
          );
          assert.equal(res400.headers.get('cache-control'), 'no-store');
          assertBoundedTwoMetrics(captured, {
            endpoint: ITEM_SIZE_ENDPOINT,
            client_group: 'bot',
            outcome: 'client_error',
          });

          // 404 not found
          captured.length = 0;
          panelMock = null;
          const res404 = await route.GET(
            new Request('https://rate.vn/api/v1/rate/item-size/missing-size', {
              headers: { 'User-Agent': 'curl/8.7.1' },
            }),
            { params: Promise.resolve({ slug: 'missing-size' }) }
          );
          assert.equal(res404.status, 404);
          assert.equal(
            res404.headers.get(DATA_FRESHNESS_HEADER),
            DATA_FRESHNESS_UNKNOWN
          );
          assert.equal(res404.headers.get('cache-control'), 'no-store');
          assertBoundedTwoMetrics(captured, {
            endpoint: ITEM_SIZE_ENDPOINT,
            client_group: 'bot',
            outcome: 'client_error',
          });

          // 503 & 500
          for (const [err, code] of [
            [new RateDataUnavailableError('db down', null), 503],
            [new Error('size boom'), 500],
          ] as const) {
            captured.length = 0;
            throwErr = err;
            const resErr = await route.GET(
              new Request(
                'https://rate.vn/api/v1/rate/item-size/iphone-16-256gb',
                { headers: { 'User-Agent': 'PerplexityBot/1.0' } }
              ),
              ctx
            );
            assert.equal(resErr.status, code);
            assert.equal(
              resErr.headers.get(DATA_FRESHNESS_HEADER),
              DATA_FRESHNESS_UNKNOWN
            );
            assert.equal(resErr.headers.get('cache-control'), 'no-store');
            assertBoundedTwoMetrics(captured, {
              endpoint: ITEM_SIZE_ENDPOINT,
              client_group: 'perplexity',
              outcome: 'error',
            });
          }

          // Throwing sink + throwing UA header Proxy preserves 200
          throwErr = null;
          panelMock = {
            product: {
              id: '11111111-1111-4111-8111-111111116196',
              slug: 'iphone-16-256gb',
              name: 'Apple iPhone 16 256GB',
              display_names: {
                vi: 'Apple iPhone 16 256GB',
                en: 'Apple iPhone 16 256GB',
              },
              brand: 'Apple',
              model_key: 'iphone-16',
              image: null,
            },
            offers: [makeOffer(0, { observed_at: NEWER_ISO })],
            priceHistory: {
              points: [],
              byOffer: {},
              lowestEverPrice: null,
              lowestEverDate: null,
              lowestEverMerchant: null,
              highestEverPrice: null,
              currentMinPrice: null,
              fakeDiscountCount: 0,
              genuineDealCount: 0,
            },
            radarSignal: { verdict: 'fair_price', savingsPct: 0 },
            stats: {
              minPrice: 21_000_000,
              maxPrice: 21_000_000,
              sellerCount: 1,
            },
            saleState: 'on_sale',
            saleStateKey: null,
          };
          setTelemetryMetricSinkForTests(() => {
            throw new Error('synthetic sink failure');
          });
          const resIsolated = await route.GET(
            makeThrowingUserAgentRequest(
              new NextRequest(
                'https://rate.vn/api/v1/rate/item-size/iphone-16-256gb'
              )
            ),
            ctx
          );
          assert.equal(resIsolated.status, 200);
          assert.equal(
            resIsolated.headers.get(DATA_FRESHNESS_HEADER),
            NEWER_ISO
          );
        }
      )
    );
  });

  it('lookup emits metrics, chunked freshness across JSON and OpenSearch modes, rate_limited outcome, and preserves error headers', async () => {
    let lookupResult: unknown = {
      matchedType: 'product',
      masterProduct: {
        id: '11111111-1111-4111-8111-111111116196',
        slug: 'samsung-qa65qn70h',
        name: 'Samsung QA65QN70H',
        brand: 'Samsung',
        model: 'QA65QN70H',
        status: 'published',
        min_price: 22_000_000,
        max_price: 32_000_000,
        merchant_count: 205,
        rating_score: 4.7,
        authentic_review_count: 24,
        updated_at: OLDER_ISO,
        specifications: { category_slug: 'tvs', custom_fields: {} },
        key_specs: {},
      },
      suggestions: [],
      matchedOffer: makeOffer(0, { observed_at: NEWER_ISO }),
      allOffers: Array.from({ length: 205 }, (_, i) =>
        makeOffer(i, {
          observed_at: i === 204 ? NEWEST_ISO : i === 0 ? NEWER_ISO : undefined,
        })
      ),
      merchantProfile: null,
    };
    let allowRateLimit = true;
    let throwErr: unknown = null;

    await withQuietConsole(() =>
      withPatchedModules<typeof LookupRouteModule>(
        '../lookup/route',
        {
          '@/server/rate': {
            ...realServerRate,
            getCachedInspectProductOrShopUrl: async () => {
              if (throwErr) throw throwErr;
              return lookupResult;
            },
          },
          '@/server/rate/api-handler': {
            ...realApiHandler,
            inspectRateLimiter: {
              check: () => ({
                allowed: allowRateLimit,
                limit: 30,
                remaining: allowRateLimit ? 29 : 0,
                resetSeconds: 60,
              }),
            },
          },
        },
        async (route) => {
          const captured = installCaptureSink();

          // 200 JSON chunked scan picks offer #204 observed_at
          const res200 = await route.GET(
            new NextRequest(
              'https://rate.vn/api/v1/rate/lookup?q=samsung-qa65qn70h&locale=en',
              {
                headers: {
                  'User-Agent': PII_UA_CHATGPT,
                  'x-forwarded-for': nextTestIp(),
                },
              }
            )
          );
          assert.equal(res200.status, 200);
          assert.equal(res200.headers.get(DATA_FRESHNESS_HEADER), NEWEST_ISO);
          assert.match(
            res200.headers.get('access-control-expose-headers') ?? '',
            /X-Rate-Data-Freshness/
          );
          assert.equal(
            res200.headers.get('cache-control'),
            'public, s-maxage=30, stale-while-revalidate=120'
          );
          assert.equal(res200.headers.get('x-content-type-options'), 'nosniff');
          assertBoundedTwoMetrics(captured, {
            endpoint: LOOKUP_ENDPOINT,
            client_group: 'chatgpt',
            outcome: 'success',
          });

          // 200 OpenSearch with query carries real freshness
          captured.length = 0;
          const resOpenSearch = await route.GET(
            new NextRequest(
              'https://rate.vn/api/v1/rate/lookup?q=samsung-qa65qn70h&format=opensearch',
              {
                headers: {
                  'User-Agent': 'ClaudeBot/1.0',
                  'x-forwarded-for': nextTestIp(),
                },
              }
            )
          );
          assert.equal(resOpenSearch.status, 200);
          assert.equal(
            resOpenSearch.headers.get(DATA_FRESHNESS_HEADER),
            NEWEST_ISO
          );
          assertBoundedTwoMetrics(captured, {
            endpoint: LOOKUP_ENDPOINT,
            client_group: 'claude',
            outcome: 'success',
          });

          // 200 OpenSearch empty query -> unknown
          captured.length = 0;
          const resOpenSearchEmpty = await route.GET(
            new NextRequest(
              'https://rate.vn/api/v1/rate/lookup?format=opensearch',
              {
                headers: {
                  'User-Agent': 'Google-Extended/1.0',
                  'x-forwarded-for': nextTestIp(),
                },
              }
            )
          );
          assert.equal(resOpenSearchEmpty.status, 200);
          assert.equal(
            resOpenSearchEmpty.headers.get(DATA_FRESHNESS_HEADER),
            DATA_FRESHNESS_UNKNOWN
          );
          assertBoundedTwoMetrics(captured, {
            endpoint: LOOKUP_ENDPOINT,
            client_group: 'gemini',
            outcome: 'success',
          });

          // 200 missing timestamps -> unknown
          captured.length = 0;
          lookupResult = {
            matchedType: 'none',
            masterProduct: null,
            suggestions: [],
            matchedOffer: null,
            allOffers: [],
            merchantProfile: null,
          };
          const resUnknown = await route.GET(
            new NextRequest('https://rate.vn/api/v1/rate/lookup?q=unknown', {
              headers: {
                'User-Agent': 'Cursor/0.49.6',
                'x-forwarded-for': nextTestIp(),
              },
            })
          );
          assert.equal(resUnknown.status, 200);
          assert.equal(
            resUnknown.headers.get(DATA_FRESHNESS_HEADER),
            DATA_FRESHNESS_UNKNOWN
          );
          assertBoundedTwoMetrics(captured, {
            endpoint: LOOKUP_ENDPOINT,
            client_group: 'mcp-client',
            outcome: 'success',
          });

          // 200 not_found with timestamped fallback suggestions -> unknown
          captured.length = 0;
          lookupResult = {
            matchedType: 'not_found',
            masterProduct: null,
            suggestions: [
              {
                id: '22222222-2222-4222-8222-222222226196',
                slug: 'unrelated-phone',
                name: 'Unrelated Phone',
                brand: 'Other',
                updated_at: NEWEST_ISO,
                specifications: { category_slug: 'smartphones' },
              },
            ],
            matchedOffer: null,
            allOffers: [],
            merchantProfile: null,
          };
          const resNotFound = await route.GET(
            new NextRequest('https://rate.vn/api/v1/rate/lookup?q=no-match', {
              headers: {
                'User-Agent': 'Cursor/0.49.6',
                'x-forwarded-for': nextTestIp(),
              },
            })
          );
          assert.equal(resNotFound.status, 200);
          assert.equal(
            resNotFound.headers.get(DATA_FRESHNESS_HEADER),
            DATA_FRESHNESS_UNKNOWN
          );
          assertBoundedTwoMetrics(captured, {
            endpoint: LOOKUP_ENDPOINT,
            client_group: 'mcp-client',
            outcome: 'success',
          });

          // 200 search_suggestions with no primary/offer timestamps -> uses suggestion timestamp
          captured.length = 0;
          lookupResult = {
            matchedType: 'search_suggestions',
            masterProduct: null,
            suggestions: [
              {
                id: '22222222-2222-4222-8222-222222226196',
                slug: 'suggested-phone',
                name: 'Suggested Phone',
                brand: 'Other',
                updated_at: NEWER_ISO,
                specifications: { category_slug: 'smartphones' },
              },
            ],
            matchedOffer: null,
            allOffers: [],
            merchantProfile: null,
          };
          const resSuggestions = await route.GET(
            new NextRequest('https://rate.vn/api/v1/rate/lookup?q=suggested', {
              headers: {
                'User-Agent': 'Cursor/0.49.6',
                'x-forwarded-for': nextTestIp(),
              },
            })
          );
          assert.equal(resSuggestions.status, 200);
          assert.equal(
            resSuggestions.headers.get(DATA_FRESHNESS_HEADER),
            NEWER_ISO
          );
          assertBoundedTwoMetrics(captured, {
            endpoint: LOOKUP_ENDPOINT,
            client_group: 'mcp-client',
            outcome: 'success',
          });

          // 200 search_suggestions with older masterProduct -> keeps masterProduct timestamp
          captured.length = 0;
          lookupResult = {
            matchedType: 'search_suggestions',
            masterProduct: {
              id: '11111111-1111-4111-8111-111111116196',
              slug: 'samsung-qa65qn70h',
              name: 'Samsung QA65QN70H',
              brand: 'Samsung',
              model: 'QA65QN70H',
              status: 'published',
              min_price: 22_000_000,
              max_price: 32_000_000,
              merchant_count: 1,
              updated_at: OLDER_ISO,
              specifications: { category_slug: 'tvs', custom_fields: {} },
              key_specs: {},
            },
            suggestions: [
              {
                id: '22222222-2222-4222-8222-222222226196',
                slug: 'newer-sibling',
                name: 'Newer Sibling',
                brand: 'Samsung',
                updated_at: NEWEST_ISO,
                specifications: { category_slug: 'tvs' },
              },
            ],
            matchedOffer: null,
            allOffers: [],
            merchantProfile: null,
          };
          const resMasterWins = await route.GET(
            new NextRequest('https://rate.vn/api/v1/rate/lookup?q=samsung', {
              headers: {
                'User-Agent': 'Cursor/0.49.6',
                'x-forwarded-for': nextTestIp(),
              },
            })
          );
          assert.equal(resMasterWins.status, 200);
          assert.equal(
            resMasterWins.headers.get(DATA_FRESHNESS_HEADER),
            OLDER_ISO
          );
          assertBoundedTwoMetrics(captured, {
            endpoint: LOOKUP_ENDPOINT,
            client_group: 'mcp-client',
            outcome: 'success',
          });

          // 400 missing query
          captured.length = 0;
          const res400 = await route.GET(
            new NextRequest('https://rate.vn/api/v1/rate/lookup', {
              headers: {
                'User-Agent': 'curl/8.7.1',
                'x-forwarded-for': nextTestIp(),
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
            endpoint: LOOKUP_ENDPOINT,
            client_group: 'bot',
            outcome: 'client_error',
          });

          // 429 rate limited -> rate_limited outcome
          captured.length = 0;
          allowRateLimit = false;
          const res429 = await route.GET(
            new NextRequest('https://rate.vn/api/v1/rate/lookup?q=iphone', {
              headers: {
                'User-Agent': 'curl/8.7.1',
                'x-forwarded-for': nextTestIp(),
              },
            })
          );
          assert.equal(res429.status, 429);
          assert.equal(
            res429.headers.get(DATA_FRESHNESS_HEADER),
            DATA_FRESHNESS_UNKNOWN
          );
          assert.equal(res429.headers.get('cache-control'), 'no-store');
          assertBoundedTwoMetrics(captured, {
            endpoint: LOOKUP_ENDPOINT,
            client_group: 'bot',
            outcome: 'rate_limited',
          });
          allowRateLimit = true;

          // 503 & 500
          for (const [err, code] of [
            [new RateDataUnavailableError('db down', null), 503],
            [new Error('lookup boom'), 500],
          ] as const) {
            captured.length = 0;
            throwErr = err;
            const resErr = await route.GET(
              new NextRequest('https://rate.vn/api/v1/rate/lookup?q=iphone', {
                headers: {
                  'User-Agent': 'PerplexityBot/1.0',
                  'x-forwarded-for': nextTestIp(),
                },
              })
            );
            assert.equal(resErr.status, code);
            assert.equal(
              resErr.headers.get(DATA_FRESHNESS_HEADER),
              DATA_FRESHNESS_UNKNOWN
            );
            assert.equal(resErr.headers.get('cache-control'), 'no-store');
            assertBoundedTwoMetrics(captured, {
              endpoint: LOOKUP_ENDPOINT,
              client_group: 'perplexity',
              outcome: 'error',
            });
          }

          // Throwing sink + throwing UA header Proxy preserves 200
          throwErr = null;
          lookupResult = {
            matchedType: 'product',
            masterProduct: {
              id: '11111111-1111-4111-8111-111111116196',
              slug: 'samsung-qa65qn70h',
              name: 'Samsung QA65QN70H',
              brand: 'Samsung',
              model: 'QA65QN70H',
              status: 'published',
              min_price: 22_000_000,
              max_price: 32_000_000,
              merchant_count: 1,
              updated_at: NEWER_ISO,
              specifications: { category_slug: 'tvs', custom_fields: {} },
              key_specs: {},
            },
            suggestions: [],
            matchedOffer: null,
            allOffers: [],
            merchantProfile: null,
          };
          setTelemetryMetricSinkForTests(() => {
            throw new Error('synthetic sink failure');
          });
          const resIsolated = await route.GET(
            makeThrowingUserAgentRequest(
              new NextRequest(
                'https://rate.vn/api/v1/rate/lookup?q=samsung-qa65qn70h',
                { headers: { 'x-forwarded-for': nextTestIp() } }
              )
            )
          );
          assert.equal(resIsolated.status, 200);
          assert.equal(
            resIsolated.headers.get(DATA_FRESHNESS_HEADER),
            NEWER_ISO
          );
        }
      )
    );
  });

  it('resolvePublishedChainItemBySlug selects and returns items.updated_at when present', async () => {
    const selectedColumns: string[] = [];
    const chainId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
    const catId = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
    const stubClient = {
      from(table: string) {
        const filters = new Map<string, string>();
        const builder = {
          select(cols: string) {
            if (table === 'items') {
              selectedColumns.push(cols);
            }
            return builder;
          },
          eq(col: string, val: string) {
            filters.set(col, val);
            return builder;
          },
          in() {
            return Promise.resolve({
              data: [{ id: catId, slug: 'chains' }],
              error: null,
            });
          },
          maybeSingle() {
            return Promise.resolve({
              data:
                table === 'items' && filters.get('slug') === 'highlands-coffee'
                  ? {
                      id: chainId,
                      slug: 'highlands-coffee',
                      name: 'Highlands Coffee',
                      category_id: catId,
                      updated_at: NEWER_ISO,
                    }
                  : null,
              error: null,
            });
          },
        };
        return builder;
      },
    } as unknown as realChainBranches.ChainBranchesClient;

    const resolved = await realChainBranches.resolvePublishedChainItemBySlug(
      'highlands-coffee',
      { client: stubClient }
    );
    assert.ok(selectedColumns.some((c) => c.includes('updated_at')));
    assert.deepEqual(resolved, {
      id: chainId,
      slug: 'highlands-coffee',
      name: 'Highlands Coffee',
      categorySlug: 'chains',
      updated_at: NEWER_ISO,
    });
  });
});
