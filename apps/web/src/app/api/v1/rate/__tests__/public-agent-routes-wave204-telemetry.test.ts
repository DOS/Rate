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
  setTelemetryMetricSinkForTests,
  type MetricAttributes,
} from '@/server/rate/agent-telemetry';
import * as realBusinesses from '@/server/rate/businesses';
import * as realItemApi from '@/server/rate/item-api';
import type * as BusinessSlugRouteModule from '../businesses/[slug]/route';
import type * as MerchantIdRouteModule from '../merchants/[id]/route';
import type * as MerchantsDirectoryRouteModule from '../merchants/directory/route';
import type * as ProductSlugRouteModule from '../products/[slug]/route';

interface CapturedMetric {
  name: string;
  value: number;
  attributes?: MetricAttributes;
}

const MERCHANTS_DIRECTORY_ENDPOINT = '/api/v1/rate/merchants/directory';
const BUSINESS_SLUG_ENDPOINT = '/api/v1/rate/businesses/[slug]';
const PRODUCT_SLUG_ENDPOINT = '/api/v1/rate/products/[slug]';
const MERCHANT_ID_ENDPOINT = '/api/v1/rate/merchants/[id]';

const PII_UA_CHATGPT =
  'ChatGPT-User/1.0 user=joy@rate.vn ip=203.0.113.204 query="iphone-16-secret" token=secret_wave204';
const OLDER_ISO = '2026-12-26T08:00:00.000Z';
const NEWER_ISO = '2026-12-28T06:30:00.000Z';
const NEWEST_ISO = '2026-12-28T11:45:00.000Z';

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
    '203.0.113.204',
    'iphone-16-secret',
    'secret_wave204',
    'ChatGPT-User',
    'fptshop-com-vn',
    'iphone-16-wave204',
    '11111111-1111-4111-8111-111111116186',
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

function makeDirectoryMerchant(
  index: number,
  overrides: Record<string, unknown> = {}
): Record<string, unknown> {
  return {
    id: `11111111-1111-4111-8111-${String(6186000 + index).padStart(12, '0')}`,
    name: `Wave204 Store ${index}`,
    slug: `wave204-store-${index}`,
    platform: 'shopee',
    shop_url: `https://shopee.vn/wave204-store-${index}`,
    is_official: true,
    trust_score: 90,
    dosafe_risk_score: 5,
    dosafe_risk_known: true,
    review_risk_score: 8,
    review_risk_breakdown: { total_reviews: 20 },
    seeding_risk_score: 4,
    review_count: 20,
    rating_star: 4.8,
    follower_count: 5000,
    product_count: 10,
    ...overrides,
  };
}

function makeBusinessDetail(
  overrides: {
    business?: Record<string, unknown>;
    listings?: Array<Record<string, unknown>>;
    degraded?: boolean;
  } = {}
): Record<string, unknown> {
  return {
    status: 'ok',
    degraded: overrides.degraded ?? false,
    detail: {
      business: {
        id: '11111111-1111-4111-8111-111111116186',
        slug: 'fptshop-com-vn',
        name: 'FPT Shop',
        primary_type: 'seller',
        business_roles: ['seller'],
        verification_status: 'verified',
        ...(overrides.business ?? {}),
      },
      listings: overrides.listings ?? [
        {
          id: '22222222-2222-4222-8222-222222226186',
          title: 'iPhone 16 Pro',
          listing_kind: 'product',
          status: 'approved',
        },
      ],
    },
  };
}

function makeProductFixture(overrides: Record<string, unknown> = {}) {
  return {
    id: '11111111-1111-4111-8111-111111116186',
    slug: 'iphone-16-wave204',
    name: 'iPhone 16 Wave204',
    brand: 'Apple',
    model: 'iPhone 16',
    status: 'published',
    entity_type: 'product',
    rating_score: 4.7,
    user_rating_weighted: 4.7,
    average_rating: 4.7,
    total_reviews: 12,
    min_price: 20_000_000,
    max_price: 22_000_000,
    merchant_count: 1,
    specifications: { category_slug: 'smartphones', custom_fields: {} },
    key_specs: {},
    ...overrides,
  };
}

function makeOfferFixture(overrides: Record<string, unknown> = {}) {
  return {
    id: '22222222-2222-4222-8222-222222226186',
    cluster_id: '11111111-1111-4111-8111-111111116186',
    master_product_id: '11111111-1111-4111-8111-111111116186',
    platform: 'shopee',
    title: 'iPhone 16 Official',
    price_current: 20_000_000,
    price_original: 22_000_000,
    stock: 5,
    in_stock: true,
    availability: 'in_stock',
    rating_star: 4.9,
    rating_count: 10,
    url: 'https://shopee.vn/iphone-16-wave204',
    merchant: {
      id: '33333333-3333-4333-8333-333333336186',
      name: 'Official Mall',
      platform: 'shopee',
      is_official: true,
      review_risk_score: 5,
      review_risk_breakdown: { total_reviews: 10 },
      dosafe_risk_score: 5,
      dosafe_risk_known: true,
    },
    ...overrides,
  };
}

function makeMerchantProfileFixture(
  overrides: Record<string, unknown> = {}
): Record<string, unknown> {
  return {
    id: '11111111-1111-4111-8111-111111116186',
    platform: 'shopee',
    platform_shop_id: 'shop-6186',
    name: 'Wave204 Official Store',
    slug: 'wave204-official-store',
    url: 'https://shopee.vn/wave204-official-store',
    is_official: true,
    rating_star: 4.9,
    follower_count: 8000,
    location: 'Ho Chi Minh',
    dosafe_risk_score: 5,
    dosafe_risk_known: true,
    review_risk_score: 6,
    review_risk_breakdown: { total_reviews: 15 },
    listings: [],
    recent_reviews: [],
    ...overrides,
  };
}

afterEach(() => {
  setTelemetryMetricSinkForTests(null);
});

describe('Wave 204 public agent routes telemetry (DOS/Rate#6186)', () => {
  it('registers all 4 endpoints in PUBLIC_API_ENDPOINTS (total >= 21)', () => {
    assert.ok(PUBLIC_API_ENDPOINTS.length >= 21);
    for (const endpoint of [
      MERCHANTS_DIRECTORY_ENDPOINT,
      BUSINESS_SLUG_ENDPOINT,
      PRODUCT_SLUG_ENDPOINT,
      MERCHANT_ID_ENDPOINT,
    ] as const) {
      assert.ok(PUBLIC_API_ENDPOINTS.includes(endpoint));
    }
  });

  it('merchants/directory emits metrics, chunked freshness, error headers, and isolates sink/UA errors', async () => {
    const captured = installCaptureSink();
    const list205 = Array.from({ length: 205 }, (_, i) =>
      makeDirectoryMerchant(i, {
        updated_at: i === 204 ? NEWEST_ISO : i === 0 ? OLDER_ISO : undefined,
      })
    );

    await withQuietConsole(() =>
      withPatchedModules<typeof MerchantsDirectoryRouteModule>(
        '../merchants/directory/route',
        {
          '@/server/rate': {
            ...realServerRate,
            getCachedMerchantsList: async () => list205,
          },
        },
        async (route) => {
          captured.length = 0;
          const res = await route.GET(
            new NextRequest(
              'https://rate.vn/api/v1/rate/merchants/directory?limit=250',
              { headers: { 'User-Agent': PII_UA_CHATGPT } }
            )
          );
          assert.equal(res.status, 200);
          assert.equal(res.headers.get(DATA_FRESHNESS_HEADER), NEWEST_ISO);
          assert.match(
            res.headers.get('access-control-expose-headers') ?? '',
            /X-Rate-Data-Freshness/
          );
          assert.equal(
            res.headers.get('cache-control'),
            'public, s-maxage=60, stale-while-revalidate=300'
          );
          assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
          assertBoundedTwoMetrics(captured, {
            endpoint: MERCHANTS_DIRECTORY_ENDPOINT,
            client_group: 'chatgpt',
            outcome: 'success',
          });

          // Invalid URL -> 400 client_error + unknown freshness
          captured.length = 0;
          const badReq = {
            url: '//evil.example/merchants',
            headers: new Headers({ 'User-Agent': 'curl/8.7.1' }),
          } as unknown as NextRequest;
          const res400 = await route.GET(badReq);
          assert.equal(res400.status, 400);
          assert.equal(
            res400.headers.get(DATA_FRESHNESS_HEADER),
            DATA_FRESHNESS_UNKNOWN
          );
          assert.equal(res400.headers.get('cache-control'), 'no-store');
          assertBoundedTwoMetrics(captured, {
            endpoint: MERCHANTS_DIRECTORY_ENDPOINT,
            client_group: 'bot',
            outcome: 'client_error',
          });
        }
      )
    );

    // Missing timestamps -> unknown; throwing sink + throwing UA header Proxy -> 200 preserved
    await withPatchedModules<typeof MerchantsDirectoryRouteModule>(
      '../merchants/directory/route',
      {
        '@/server/rate': {
          ...realServerRate,
          getCachedMerchantsList: async () => [makeDirectoryMerchant(1)],
        },
      },
      async (route) => {
        captured.length = 0;
        const resUnknown = await route.GET(
          new NextRequest('https://rate.vn/api/v1/rate/merchants/directory', {
            headers: { 'User-Agent': 'ClaudeBot/1.0' },
          })
        );
        assert.equal(resUnknown.status, 200);
        assert.equal(
          resUnknown.headers.get(DATA_FRESHNESS_HEADER),
          DATA_FRESHNESS_UNKNOWN
        );
        assertBoundedTwoMetrics(captured, {
          endpoint: MERCHANTS_DIRECTORY_ENDPOINT,
          client_group: 'claude',
          outcome: 'success',
        });

        setTelemetryMetricSinkForTests(() => {
          throw new Error('synthetic sink failure');
        });
        const throwingReq = makeThrowingUserAgentRequest(
          new NextRequest('https://rate.vn/api/v1/rate/merchants/directory')
        );
        const resIsolated = await route.GET(throwingReq);
        assert.equal(resIsolated.status, 200);
        assert.equal(
          resIsolated.headers.get(DATA_FRESHNESS_HEADER),
          DATA_FRESHNESS_UNKNOWN
        );
      }
    );

    // 503 outage & 500 unexpected throw
    for (const [err, label] of [
      [new RateDataUnavailableError('db down', null), 503],
      [new Error('boom'), 500],
    ] as const) {
      await withQuietConsole(() =>
        withPatchedModules<typeof MerchantsDirectoryRouteModule>(
          '../merchants/directory/route',
          {
            '@/server/rate': {
              ...realServerRate,
              getCachedMerchantsList: async () => {
                throw err;
              },
            },
          },
          async (route) => {
            const cap = installCaptureSink();
            const res = await route.GET(
              new NextRequest(
                'https://rate.vn/api/v1/rate/merchants/directory',
                { headers: { 'User-Agent': 'PerplexityBot/1.0' } }
              )
            );
            assert.equal(res.status, label);
            assert.equal(
              res.headers.get(DATA_FRESHNESS_HEADER),
              DATA_FRESHNESS_UNKNOWN
            );
            assert.equal(res.headers.get('cache-control'), 'no-store');
            assertBoundedTwoMetrics(cap, {
              endpoint: MERCHANTS_DIRECTORY_ENDPOINT,
              client_group: 'perplexity',
              outcome: 'error',
            });
          }
        )
      );
    }
  });

  it('businesses/[slug] emits metrics, freshness from business/listings, exposes header, and handles errors', async () => {
    let mockResult: unknown = makeBusinessDetail({
      business: { updated_at: OLDER_ISO },
      listings: [
        {
          id: '22222222-2222-4222-8222-222222226186',
          title: 'iPhone 16 Pro',
          listing_kind: 'product',
          status: 'approved',
          updated_at: NEWER_ISO,
        },
      ],
    });
    let shouldThrow = false;

    await withQuietConsole(() =>
      withPatchedModules<typeof BusinessSlugRouteModule>(
        '../businesses/[slug]/route',
        {
          '@/server/rate/businesses': {
            ...realBusinesses,
            getPublicBusinessDetailResult: async () => {
              if (shouldThrow) throw new Error('unexpected business error');
              return mockResult;
            },
          },
        },
        async (route) => {
          const captured = installCaptureSink();
          const ctx = { params: Promise.resolve({ slug: 'fptshop-com-vn' }) };

          // 200 fresh (listing newer than business) + preserves RateLimit expose tokens
          const res200 = await route.GET(
            new NextRequest(
              'https://rate.vn/api/v1/rate/businesses/fptshop-com-vn',
              { headers: { 'User-Agent': PII_UA_CHATGPT } }
            ),
            ctx
          );
          assert.equal(res200.status, 200);
          assert.equal(res200.headers.get(DATA_FRESHNESS_HEADER), NEWER_ISO);
          assert.equal(
            res200.headers.get('cache-control'),
            'public, s-maxage=120, stale-while-revalidate=300'
          );
          assert.equal(res200.headers.get('x-content-type-options'), 'nosniff');
          const expose =
            res200.headers.get('access-control-expose-headers') ?? '';
          assert.match(expose, /RateLimit-Limit/);
          assert.match(expose, /X-Rate-Data-Freshness/);
          assertBoundedTwoMetrics(captured, {
            endpoint: BUSINESS_SLUG_ENDPOINT,
            client_group: 'chatgpt',
            outcome: 'success',
          });

          // 200 missing timestamps -> unknown
          captured.length = 0;
          mockResult = makeBusinessDetail({ degraded: true });
          const resDegraded200 = await route.GET(
            new NextRequest(
              'https://rate.vn/api/v1/rate/businesses/fptshop-com-vn',
              { headers: { 'User-Agent': 'Google-Extended/1.0' } }
            ),
            ctx
          );
          assert.equal(resDegraded200.status, 200);
          assert.equal(resDegraded200.headers.get('cache-control'), 'no-store');
          assert.equal(
            resDegraded200.headers.get(DATA_FRESHNESS_HEADER),
            DATA_FRESHNESS_UNKNOWN
          );
          assert.match(
            resDegraded200.headers.get('access-control-expose-headers') ?? '',
            /X-Rate-Data-Freshness/
          );
          assertBoundedTwoMetrics(captured, {
            endpoint: BUSINESS_SLUG_ENDPOINT,
            client_group: 'gemini',
            outcome: 'success',
          });

          // 400 / 404 / 503
          for (const [statusPayload, httpStatus, outcome] of [
            [{ status: 'invalid_slug' }, 400, 'client_error'],
            [{ status: 'not_found' }, 404, 'client_error'],
            [{ status: 'degraded' }, 503, 'error'],
          ] as const) {
            captured.length = 0;
            mockResult = statusPayload;
            const res = await route.GET(
              new NextRequest(
                'https://rate.vn/api/v1/rate/businesses/fptshop-com-vn',
                { headers: { 'User-Agent': 'curl/8.7.1' } }
              ),
              ctx
            );
            assert.equal(res.status, httpStatus);
            assert.equal(
              res.headers.get(DATA_FRESHNESS_HEADER),
              DATA_FRESHNESS_UNKNOWN
            );
            assert.equal(res.headers.get('cache-control'), 'no-store');
            assertBoundedTwoMetrics(captured, {
              endpoint: BUSINESS_SLUG_ENDPOINT,
              client_group: 'bot',
              outcome,
            });
          }

          // 500 unexpected throw + throwing sink + throwing UA header Proxy
          captured.length = 0;
          shouldThrow = true;
          const res500 = await route.GET(
            new NextRequest(
              'https://rate.vn/api/v1/rate/businesses/fptshop-com-vn',
              { headers: { 'User-Agent': 'ClaudeBot/1.0' } }
            ),
            ctx
          );
          assert.equal(res500.status, 500);
          assert.equal(
            res500.headers.get(DATA_FRESHNESS_HEADER),
            DATA_FRESHNESS_UNKNOWN
          );
          assertBoundedTwoMetrics(captured, {
            endpoint: BUSINESS_SLUG_ENDPOINT,
            client_group: 'claude',
            outcome: 'error',
          });

          shouldThrow = false;
          mockResult = makeBusinessDetail({
            business: { updated_at: NEWER_ISO },
          });
          setTelemetryMetricSinkForTests(() => {
            throw new Error('synthetic sink failure');
          });
          const resIsolated = await route.GET(
            makeThrowingUserAgentRequest(
              new NextRequest(
                'https://rate.vn/api/v1/rate/businesses/fptshop-com-vn'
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

  it('products/[slug] emits metrics, freshness across product/offers/unknownOffers, and isolates failures', async () => {
    let productMock: unknown = makeProductFixture({ updated_at: OLDER_ISO });
    let offersMock: unknown = [makeOfferFixture({ observed_at: NEWER_ISO })];
    let unknownOffersMock: unknown[] = [];
    let throwErr: unknown = null;

    await withQuietConsole(() =>
      withPatchedModules<typeof ProductSlugRouteModule>(
        '../products/[slug]/route',
        {
          '@/server/rate': {
            ...realServerRate,
            getCachedMasterProductBySlug: async () => {
              if (throwErr) throw throwErr;
              return productMock;
            },
            getCachedMasterProductOffers: async () => offersMock,
            getCachedMasterProductReviews: async () => [],
            getCachedMasterProductExpertCitations: async () => [],
            getCachedMasterProductReviewSummary: async () => null,
            getCachedMasterProductPriceHistory: async () => ({
              points: [],
              byOffer: {},
              lowestEverPrice: null,
              lowestEverDate: null,
              lowestEverMerchant: null,
              highestEverPrice: null,
              currentMinPrice: null,
              fakeDiscountCount: 0,
              genuineDealCount: 0,
            }),
          },
          '@/server/rate/item-api': {
            ...realItemApi,
            resolveApiItemContext: async () =>
              unknownOffersMock.length > 0
                ? {
                    selected: { slug: 'iphone-16-wave204' },
                    item: { id: 'it-1' },
                  }
                : null,
            buildApiItemFields: async () =>
              unknownOffersMock.length > 0
                ? { unknown_variant_offers: unknownOffersMock }
                : null,
          },
        },
        async (route) => {
          const captured = installCaptureSink();
          const ctx = {
            params: Promise.resolve({ slug: 'iphone-16-wave204' }),
          };

          // 200 picks offer observed_at over older product updated_at
          const res200 = await route.GET(
            new NextRequest(
              'https://rate.vn/api/v1/rate/products/iphone-16-wave204',
              { headers: { 'User-Agent': PII_UA_CHATGPT } }
            ),
            ctx
          );
          assert.equal(res200.status, 200);
          assert.equal(res200.headers.get(DATA_FRESHNESS_HEADER), NEWER_ISO);
          assert.equal(
            res200.headers.get('cache-control'),
            'public, s-maxage=60, stale-while-revalidate=300'
          );
          assert.equal(res200.headers.get('x-content-type-options'), 'nosniff');
          assert.match(
            res200.headers.get('access-control-expose-headers') ?? '',
            /X-Rate-Data-Freshness/
          );
          assertBoundedTwoMetrics(captured, {
            endpoint: PRODUCT_SLUG_ENDPOINT,
            client_group: 'chatgpt',
            outcome: 'success',
          });

          // 200 includes unknown_variant_offers freshness when present
          captured.length = 0;
          unknownOffersMock = [
            makeOfferFixture({
              id: '44444444-4444-4444-8444-444444446186',
              last_crawled_at: NEWEST_ISO,
            }),
          ];
          const resUnknownOffers = await route.GET(
            new NextRequest(
              'https://rate.vn/api/v1/rate/products/iphone-16-wave204',
              { headers: { 'User-Agent': 'Cursor/0.49.6' } }
            ),
            ctx
          );
          assert.equal(resUnknownOffers.status, 200);
          assert.equal(
            resUnknownOffers.headers.get(DATA_FRESHNESS_HEADER),
            NEWEST_ISO
          );
          assertBoundedTwoMetrics(captured, {
            endpoint: PRODUCT_SLUG_ENDPOINT,
            client_group: 'mcp-client',
            outcome: 'success',
          });

          // 200 missing timestamps -> unknown
          captured.length = 0;
          unknownOffersMock = [];
          productMock = makeProductFixture();
          offersMock = [makeOfferFixture()];
          const resNoTs = await route.GET(
            new NextRequest(
              'https://rate.vn/api/v1/rate/products/iphone-16-wave204',
              { headers: { 'User-Agent': 'Claude-User/1.0' } }
            ),
            ctx
          );
          assert.equal(resNoTs.status, 200);
          assert.equal(
            resNoTs.headers.get(DATA_FRESHNESS_HEADER),
            DATA_FRESHNESS_UNKNOWN
          );
          assertBoundedTwoMetrics(captured, {
            endpoint: PRODUCT_SLUG_ENDPOINT,
            client_group: 'claude',
            outcome: 'success',
          });

          // 400 invalid slug
          captured.length = 0;
          const res400 = await route.GET(
            new NextRequest('https://rate.vn/api/v1/rate/products/bad', {
              headers: { 'User-Agent': 'curl/8.7.1' },
            }),
            { params: Promise.resolve({ slug: 'bad slug!' }) }
          );
          assert.equal(res400.status, 400);
          assert.equal(
            res400.headers.get(DATA_FRESHNESS_HEADER),
            DATA_FRESHNESS_UNKNOWN
          );
          assertBoundedTwoMetrics(captured, {
            endpoint: PRODUCT_SLUG_ENDPOINT,
            client_group: 'bot',
            outcome: 'client_error',
          });

          // 404 not found
          captured.length = 0;
          productMock = null;
          const res404 = await route.GET(
            new NextRequest(
              'https://rate.vn/api/v1/rate/products/missing-product',
              { headers: { 'User-Agent': 'curl/8.7.1' } }
            ),
            { params: Promise.resolve({ slug: 'missing-product' }) }
          );
          assert.equal(res404.status, 404);
          assert.equal(
            res404.headers.get(DATA_FRESHNESS_HEADER),
            DATA_FRESHNESS_UNKNOWN
          );
          assertBoundedTwoMetrics(captured, {
            endpoint: PRODUCT_SLUG_ENDPOINT,
            client_group: 'bot',
            outcome: 'client_error',
          });

          // 503 outage & 500 error
          for (const [err, code] of [
            [new RateDataUnavailableError('db down', null), 503],
            [new Error('product boom'), 500],
          ] as const) {
            captured.length = 0;
            throwErr = err;
            const resErr = await route.GET(
              new NextRequest(
                'https://rate.vn/api/v1/rate/products/iphone-16-wave204',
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
              endpoint: PRODUCT_SLUG_ENDPOINT,
              client_group: 'perplexity',
              outcome: 'error',
            });
          }

          // Throwing sink + throwing UA header Proxy
          throwErr = null;
          productMock = makeProductFixture({ updated_at: NEWER_ISO });
          offersMock = [];
          setTelemetryMetricSinkForTests(() => {
            throw new Error('synthetic sink failure');
          });
          const resIsolated = await route.GET(
            makeThrowingUserAgentRequest(
              new NextRequest(
                'https://rate.vn/api/v1/rate/products/iphone-16-wave204'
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

  it('merchants/[id] emits metrics, freshness across profile/listings, and isolates failures', async () => {
    const merchantId = '11111111-1111-4111-8111-111111116186';
    let profileMock: unknown = makeMerchantProfileFixture({
      updated_at: OLDER_ISO,
      listings: [
        {
          id: 'listing-1',
          title: 'Phone 1',
          last_crawled_at: NEWER_ISO,
        },
      ],
    });
    let throwErr: unknown = null;

    await withQuietConsole(() =>
      withPatchedModules<typeof MerchantIdRouteModule>(
        '../merchants/[id]/route',
        {
          '@/server/rate': {
            ...realServerRate,
            getCachedMerchantProfileById: async () => {
              if (throwErr) throw throwErr;
              return profileMock;
            },
          },
          '@/server/rate/agent-telemetry': realAgentTelemetry,
        },
        async (route) => {
          const captured = installCaptureSink();
          const ctx = { params: Promise.resolve({ id: merchantId }) };

          // 200 fresh (listing newer than profile)
          const res200 = await route.GET(
            new NextRequest(
              `https://rate.vn/api/v1/rate/merchants/${merchantId}`,
              { headers: { 'User-Agent': PII_UA_CHATGPT } }
            ),
            ctx
          );
          assert.equal(res200.status, 200);
          assert.equal(res200.headers.get(DATA_FRESHNESS_HEADER), NEWER_ISO);
          assert.equal(
            res200.headers.get('cache-control'),
            'public, s-maxage=60, stale-while-revalidate=300'
          );
          assert.equal(res200.headers.get('x-content-type-options'), 'nosniff');
          assert.match(
            res200.headers.get('access-control-expose-headers') ?? '',
            /X-Rate-Data-Freshness/
          );
          assertBoundedTwoMetrics(captured, {
            endpoint: MERCHANT_ID_ENDPOINT,
            client_group: 'chatgpt',
            outcome: 'success',
          });

          // 200 missing timestamps -> unknown
          captured.length = 0;
          profileMock = makeMerchantProfileFixture();
          const resNoTs = await route.GET(
            new NextRequest(
              `https://rate.vn/api/v1/rate/merchants/${merchantId}`,
              { headers: { 'User-Agent': 'ClaudeBot/1.0' } }
            ),
            ctx
          );
          assert.equal(resNoTs.status, 200);
          assert.equal(
            resNoTs.headers.get(DATA_FRESHNESS_HEADER),
            DATA_FRESHNESS_UNKNOWN
          );
          assertBoundedTwoMetrics(captured, {
            endpoint: MERCHANT_ID_ENDPOINT,
            client_group: 'claude',
            outcome: 'success',
          });

          // 400 invalid id
          captured.length = 0;
          const res400 = await route.GET(
            new NextRequest('https://rate.vn/api/v1/rate/merchants/bad', {
              headers: { 'User-Agent': 'curl/8.7.1' },
            }),
            { params: Promise.resolve({ id: '../evil' }) }
          );
          assert.equal(res400.status, 400);
          assert.equal(
            res400.headers.get(DATA_FRESHNESS_HEADER),
            DATA_FRESHNESS_UNKNOWN
          );
          assertBoundedTwoMetrics(captured, {
            endpoint: MERCHANT_ID_ENDPOINT,
            client_group: 'bot',
            outcome: 'client_error',
          });

          // 404 not found
          captured.length = 0;
          profileMock = null;
          const res404 = await route.GET(
            new NextRequest(
              `https://rate.vn/api/v1/rate/merchants/${merchantId}`,
              { headers: { 'User-Agent': 'curl/8.7.1' } }
            ),
            ctx
          );
          assert.equal(res404.status, 404);
          assert.equal(
            res404.headers.get(DATA_FRESHNESS_HEADER),
            DATA_FRESHNESS_UNKNOWN
          );
          assertBoundedTwoMetrics(captured, {
            endpoint: MERCHANT_ID_ENDPOINT,
            client_group: 'bot',
            outcome: 'client_error',
          });

          // 503 outage & 500 error
          for (const [err, code] of [
            [new RateDataUnavailableError('db down', null), 503],
            [new Error('merchant boom'), 500],
          ] as const) {
            captured.length = 0;
            throwErr = err;
            const resErr = await route.GET(
              new NextRequest(
                `https://rate.vn/api/v1/rate/merchants/${merchantId}`,
                { headers: { 'User-Agent': 'Gemini-Deep-Research/1.0' } }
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
              endpoint: MERCHANT_ID_ENDPOINT,
              client_group: 'gemini',
              outcome: 'error',
            });
          }

          // Throwing sink + throwing UA header Proxy
          throwErr = null;
          profileMock = makeMerchantProfileFixture({
            updated_at: NEWEST_ISO,
          });
          setTelemetryMetricSinkForTests(() => {
            throw new Error('synthetic sink failure');
          });
          const resIsolated = await route.GET(
            makeThrowingUserAgentRequest(
              new NextRequest(
                `https://rate.vn/api/v1/rate/merchants/${merchantId}`
              )
            ),
            ctx
          );
          assert.equal(resIsolated.status, 200);
          assert.equal(
            resIsolated.headers.get(DATA_FRESHNESS_HEADER),
            NEWEST_ISO
          );
        }
      )
    );
  });
});
