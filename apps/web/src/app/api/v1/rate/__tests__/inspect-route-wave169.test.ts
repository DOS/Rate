import assert from 'node:assert/strict';
import Module from 'node:module';
import { describe, it } from 'node:test';
import { NextRequest, NextResponse } from 'next/server';
import { RateDataUnavailableError } from '@/lib/rate-api';
import {
  DATA_FRESHNESS_HEADER,
  DATA_FRESHNESS_UNKNOWN,
} from '@/server/rate/agent-telemetry';
import * as inspectRoute from '../inspect/route';

const BASE_URL = 'https://rate.vn/api/v1/rate/inspect';
const PUBLIC_CACHE_CONTROL = 'public, s-maxage=30, stale-while-revalidate=120';

let ipCounter = 1;
function nextTestIp(): string {
  ipCounter += 1;
  const third = Math.floor(ipCounter / 250) + 1;
  const fourth = (ipCounter % 250) + 1;
  return `198.51.${third}.${fourth}`;
}

function makeMasterProduct(
  overrides: Record<string, unknown> = {}
): Record<string, unknown> {
  return {
    id: '11111111-1111-4111-8111-111111115648',
    slug: 'samsung-qa65qn70h',
    name: 'Samsung QA65QN70H',
    brand: 'Samsung',
    model: 'QA65QN70H',
    status: 'published',
    min_price: 25_990_000,
    max_price: 28_990_000,
    merchant_count: 2,
    rating_score: 4.7,
    authentic_review_count: 18,
    updated_at: '2026-12-26T10:00:00.000Z',
    specifications: {
      category_slug: 'tvs',
      custom_fields: {
        panel_tech: 'Neo QLED',
        resolution: '4K',
        screen_size_inch: 65,
      },
    },
    key_specs: {},
    ...overrides,
  };
}

function makeOffer(
  overrides: Record<string, unknown> = {}
): Record<string, unknown> {
  return {
    id: 'offer-5648-1',
    cluster_id: '11111111-1111-4111-8111-111111115648',
    platform: 'shopee',
    title: 'Samsung QA65QN70H Official',
    price_current: 25_990_000,
    price_original: 28_990_000,
    currency: 'VND',
    in_stock: true,
    availability: 'in_stock',
    url: 'https://shopee.vn/product/8821/564801',
    observed_at: '2026-12-27T08:30:00.000Z',
    merchant: {
      id: 'merchant-5648-1',
      name: 'Official Flagship',
      platform: 'shopee',
      is_official: true,
      dosafe_risk_score: 0,
      dosafe_risk_known: false,
      review_risk_score: 12,
      review_risk_breakdown: { total_reviews: 0 },
    },
    ...overrides,
  };
}

function makeMerchantProfile(
  overrides: Record<string, unknown> = {}
): Record<string, unknown> {
  return {
    id: 'merchant-5648-1',
    name: 'Official Flagship',
    platform: 'shopee',
    is_official: true,
    dosafe_risk_score: 0,
    dosafe_risk_known: false,
    review_risk_score: 15,
    review_risk_breakdown: { total_reviews: 0 },
    updated_at: '2026-12-27T07:00:00.000Z',
    ...overrides,
  };
}

function makeInspection(
  overrides: Record<string, unknown> = {}
): Record<string, unknown> {
  const offer = makeOffer();
  return {
    matchedType: 'product',
    masterProduct: makeMasterProduct(),
    matchedOffer: offer,
    merchantProfile: makeMerchantProfile(),
    allOffers: [offer],
    suggestions: [makeMasterProduct()],
    priceHistory: null,
    ...overrides,
  };
}

interface RouteModuleStubs {
  rate?: Record<string, unknown>;
  apiHandler?: Record<string, unknown>;
  agentTelemetry?: Record<string, unknown>;
  isrGuards?: Record<string, unknown>;
  nextServer?: Record<string, unknown>;
}

async function withStubbedRouteDeps(
  stubs: RouteModuleStubs,
  fn: (route: typeof inspectRoute) => Promise<void>
): Promise<void> {
  const routePath = require.resolve('../inspect/route');
  const realRate = require('@/server/rate') as Record<string, unknown>;
  const realApiHandler = require('@/server/rate/api-handler') as Record<
    string,
    unknown
  >;
  const realAgentTelemetry = require('@/server/rate/agent-telemetry') as Record<
    string,
    unknown
  >;
  const realIsrGuards = require('@/lib/isr-guards') as Record<string, unknown>;
  const realNextServer = require('next/server') as Record<string, unknown>;
  const previousEntry = require.cache[routePath];
  delete require.cache[routePath];

  const modInternals = Module as unknown as {
    _load: (request: string, parent: unknown, isMain: boolean) => unknown;
  };
  const origLoad = modInternals._load;
  modInternals._load = function patchedLoad(
    req: string,
    parent: unknown,
    isMain: boolean
  ): unknown {
    if (req === '@/server/rate' && stubs.rate) {
      return { ...realRate, ...stubs.rate };
    }
    if (req === '@/server/rate/api-handler' && stubs.apiHandler) {
      return { ...realApiHandler, ...stubs.apiHandler };
    }
    if (req === '@/server/rate/agent-telemetry' && stubs.agentTelemetry) {
      return { ...realAgentTelemetry, ...stubs.agentTelemetry };
    }
    if (req === '@/lib/isr-guards' && stubs.isrGuards) {
      return { ...realIsrGuards, ...stubs.isrGuards };
    }
    if (req === 'next/server' && stubs.nextServer) {
      return { ...realNextServer, ...stubs.nextServer };
    }
    return origLoad.call(this, req, parent, isMain);
  };

  try {
    const freshRoute = require(routePath) as typeof inspectRoute;
    await fn(freshRoute);
  } finally {
    modInternals._load = origLoad;
    if (previousEntry) {
      require.cache[routePath] = previousEntry;
    } else {
      delete require.cache[routePath];
    }
  }
}

async function withPollutedObjectProto(
  entries: Record<string, PropertyDescriptor>,
  fn: () => Promise<void>
): Promise<void> {
  const proto = Object.prototype as Record<string, unknown>;
  const keys = Object.keys(entries);
  const saved = new Map<string, PropertyDescriptor | undefined>();
  for (const key of keys) {
    saved.set(key, Object.getOwnPropertyDescriptor(proto, key));
    Object.defineProperty(proto, key, entries[key]!);
  }
  try {
    await fn();
  } finally {
    for (const key of keys) {
      const prev = saved.get(key);
      if (prev) {
        Object.defineProperty(proto, key, prev);
      } else {
        delete proto[key];
      }
    }
  }
}

describe('GET / OPTIONS /api/v1/rate/inspect hardening (DOS/Rate#5648)', () => {
  it('exports strictly OPTIONS and GET with zero exported helper functions', () => {
    assert.deepEqual(Object.keys(inspectRoute).sort(), ['GET', 'OPTIONS']);
    assert.equal(typeof inspectRoute.OPTIONS, 'function');
    assert.equal(typeof inspectRoute.GET, 'function');
  });

  it('sets X-Content-Type-Options: nosniff and RateLimit-Policy: 30;w=60 on OPTIONS 204 without Cache-Control', async () => {
    const res = await inspectRoute.OPTIONS();
    assert.equal(res.status, 204);
    assert.equal(res.headers.get('access-control-allow-origin'), '*');
    assert.equal(res.headers.get('ratelimit-limit'), '30');
    assert.equal(res.headers.get('ratelimit-remaining'), '30');
    assert.equal(res.headers.get('ratelimit-reset'), '60');
    assert.equal(res.headers.get('ratelimit-policy'), '30;w=60');
    assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
    assert.equal(res.headers.get('cache-control'), null);
  });

  it('supports standard Fetch Request and request.url fallback when nextUrl or nextUrl.searchParams is missing or throws', async () => {
    const queries: string[] = [];
    await withStubbedRouteDeps(
      {
        rate: {
          getCachedInspectProductOrShopUrl: async (q: string) => {
            queries.push(q);
            return makeInspection();
          },
        },
      },
      async (route) => {
        // 1. Standard Fetch Request (no nextUrl property)
        const stdRes = await route.GET(
          new Request(
            `${BASE_URL}?q=samsung-qa65qn70h&locale=en&price=25990000`,
            {
              headers: { 'x-forwarded-for': nextTestIp() },
            }
          )
        );
        assert.equal(stdRes.status, 200);
        assert.equal(stdRes.headers.get('cache-control'), PUBLIC_CACHE_CONTROL);
        assert.equal(stdRes.headers.get('x-content-type-options'), 'nosniff');
        assert.equal(
          stdRes.headers.get(DATA_FRESHNESS_HEADER),
          '2026-12-27T08:30:00.000Z'
        );
        const stdBody = (await stdRes.json()) as {
          ok: boolean;
          data: {
            masterProduct: { display_name?: string } | null;
            matchedOffer: {
              merchant?: {
                review_risk_score: number | null;
                dosafe_risk_score: number | null;
              };
            } | null;
          };
        };
        assert.equal(stdBody.ok, true);
        assert.equal(
          stdBody.data.masterProduct?.display_name,
          'Samsung Neo QLED 4K 65" TV QA65QN70H'
        );
        assert.equal(
          stdBody.data.matchedOffer?.merchant?.review_risk_score,
          null
        );
        assert.equal(
          stdBody.data.matchedOffer?.merchant?.dosafe_risk_score,
          null
        );

        // 2. Relative request.url on minimal Request-like object
        const relRes = await route.GET({
          url: '/api/v1/rate/inspect?url=https%3A%2F%2Fshopee.vn%2Fproduct%2F8821%2F564801&locale=en',
          headers: new Headers({ 'x-forwarded-for': nextTestIp() }),
        } as unknown as Request);
        assert.equal(relRes.status, 200);
        assert.equal(relRes.headers.get('x-content-type-options'), 'nosniff');
        const relBody = (await relRes.json()) as {
          ok: boolean;
          data: { masterProduct: { display_name?: string } | null };
        };
        assert.equal(relBody.ok, true);
        assert.equal(
          relBody.data.masterProduct?.display_name,
          'Samsung Neo QLED 4K 65" TV QA65QN70H'
        );

        // 3. nextUrl present as null / missing searchParams falls back to request.url
        const nullNextUrlRes = await route.GET({
          nextUrl: null,
          url: `${BASE_URL}?q=null-next-url-fallback`,
          headers: new Headers({ 'x-forwarded-for': nextTestIp() }),
        } as unknown as NextRequest);
        assert.equal(nullNextUrlRes.status, 200);
        assert.equal(
          nullNextUrlRes.headers.get('x-content-type-options'),
          'nosniff'
        );

        // 4. nextUrl.searchParams getter throws -> falls back cleanly to request.url
        const throwingSpNextUrl = {};
        Object.defineProperty(throwingSpNextUrl, 'searchParams', {
          get() {
            throw new Error('synthetic searchParams getter failure');
          },
          configurable: true,
        });
        const throwingSpRes = await route.GET({
          nextUrl: throwingSpNextUrl,
          url: `${BASE_URL}?q=throwing-sp-fallback`,
          headers: new Headers({ 'x-forwarded-for': nextTestIp() }),
        } as unknown as NextRequest);
        assert.equal(throwingSpRes.status, 200);
        assert.equal(
          throwingSpRes.headers.get('x-content-type-options'),
          'nosniff'
        );

        // 5. nextUrl.searchParams.entries() throws -> falls back cleanly to request.url
        const throwingEntriesRes = await route.GET({
          nextUrl: {
            searchParams: {
              entries() {
                throw new Error('synthetic entries failure');
              },
            },
          },
          url: `${BASE_URL}?q=throwing-entries-fallback`,
          headers: new Headers({ 'x-forwarded-for': nextTestIp() }),
        } as unknown as NextRequest);
        assert.equal(throwingEntriesRes.status, 200);

        // 6. Polluted Object.prototype.nextUrl / searchParams / url cannot hijack standard Request
        await withPollutedObjectProto(
          {
            nextUrl: {
              value: {
                searchParams: new URLSearchParams('q=hijacked-from-proto'),
              },
              configurable: true,
              writable: true,
            },
            searchParams: {
              value: new URLSearchParams('q=hijacked-sp-from-proto'),
              configurable: true,
              writable: true,
            },
            url: {
              value: `${BASE_URL}?q=hijacked-url-from-proto`,
              configurable: true,
              writable: true,
            },
          },
          async () => {
            const protoSafeRes = await route.GET(
              new Request(`${BASE_URL}?q=real-request-query`, {
                headers: { 'x-forwarded-for': nextTestIp() },
              })
            );
            assert.equal(protoSafeRes.status, 200);
          }
        );

        assert.deepEqual(queries, [
          'samsung-qa65qn70h',
          'https://shopee.vn/product/8821/564801',
          'null-next-url-fallback',
          'throwing-sp-fallback',
          'throwing-entries-fallback',
          'real-request-query',
        ]);

        // 7. Malformed or throwing request.url returns 400 no-store + nosniff (never 500)
        const badUrlRes = await route.GET({
          url: 'http://[::1',
          headers: new Headers({ 'x-forwarded-for': nextTestIp() }),
        } as unknown as Request);
        assert.equal(badUrlRes.status, 400);
        assert.equal(badUrlRes.headers.get('cache-control'), 'no-store');
        assert.equal(
          badUrlRes.headers.get('x-content-type-options'),
          'nosniff'
        );
        assert.deepEqual(await badUrlRes.json(), {
          ok: false,
          error: 'Missing query parameter ?q= or ?url=',
          code: 'INVALID_QUERY',
        });

        const throwingUrlReq = {
          headers: new Headers({ 'x-forwarded-for': nextTestIp() }),
        };
        Object.defineProperty(throwingUrlReq, 'url', {
          get() {
            throw new Error('synthetic url failure');
          },
          configurable: true,
        });
        const throwingUrlRes = await route.GET(
          throwingUrlReq as unknown as Request
        );
        assert.equal(throwingUrlRes.status, 400);
        assert.equal(throwingUrlRes.headers.get('cache-control'), 'no-store');
        assert.equal(
          throwingUrlRes.headers.get('x-content-type-options'),
          'nosniff'
        );

        // 8. Throwing request.nextUrl getter still produces 500 no-store + nosniff
        const throwingNextUrlReq = new NextRequest(
          `${BASE_URL}?q=throwing-next-url`,
          {
            headers: { 'x-forwarded-for': nextTestIp() },
          }
        );
        Object.defineProperty(throwingNextUrlReq, 'nextUrl', {
          get() {
            throw new Error('synthetic nextUrl failure');
          },
          configurable: true,
        });
        const throwingNextUrlRes = await route.GET(throwingNextUrlReq);
        assert.equal(throwingNextUrlRes.status, 500);
        assert.equal(
          throwingNextUrlRes.headers.get('cache-control'),
          'no-store'
        );
        assert.equal(
          throwingNextUrlRes.headers.get('x-content-type-options'),
          'nosniff'
        );
      }
    );
  });

  it('uses prototype-safe own-property reads on inspection envelopes and handles throwing getters cleanly', async () => {
    // 1. Inherited Object.prototype fields must never leak when inspection omits own keys.
    await withStubbedRouteDeps(
      {
        rate: {
          getCachedInspectProductOrShopUrl: async () => ({
            matchedType: 'none',
          }),
        },
      },
      async (route) => {
        await withPollutedObjectProto(
          {
            masterProduct: {
              value: makeMasterProduct({ name: 'Polluted Master' }),
              configurable: true,
              writable: true,
            },
            matchedOffer: {
              value: makeOffer({ title: 'Polluted Offer' }),
              configurable: true,
              writable: true,
            },
            merchantProfile: {
              value: makeMerchantProfile({ name: 'Polluted Merchant' }),
              configurable: true,
              writable: true,
            },
            allOffers: {
              value: [makeOffer({ title: 'Polluted List Offer' })],
              configurable: true,
              writable: true,
            },
            suggestions: {
              value: [makeMasterProduct({ name: 'Polluted Suggestion' })],
              configurable: true,
              writable: true,
            },
          },
          async () => {
            const res = await route.GET(
              new NextRequest(`${BASE_URL}?q=empty-inspection`, {
                headers: { 'x-forwarded-for': nextTestIp() },
              })
            );
            assert.equal(res.status, 200);
            assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
            const body = (await res.json()) as {
              ok: boolean;
              data: {
                masterProduct: unknown;
                matchedOffer: unknown;
                merchantProfile: unknown;
                allOffers: unknown[];
                suggestions: unknown[];
              };
            };
            assert.equal(body.ok, true);
            assert.equal(body.data.masterProduct, null);
            assert.equal(body.data.matchedOffer, null);
            assert.equal(body.data.merchantProfile, null);
            assert.deepEqual(body.data.allOffers, []);
            assert.deepEqual(body.data.suggestions, []);
          }
        );
      }
    );

    // 2. Throwing getters on inspection own properties fail cleanly without crashing with 500.
    const readCounts: Record<string, number> = {
      masterProduct: 0,
      matchedOffer: 0,
      merchantProfile: 0,
      allOffers: 0,
      suggestions: 0,
    };
    const throwingInspection: Record<string, unknown> = {
      matchedType: 'none',
      extraSafeField: 'kept',
    };
    for (const key of Object.keys(readCounts)) {
      Object.defineProperty(throwingInspection, key, {
        enumerable: true,
        configurable: true,
        get() {
          readCounts[key] = (readCounts[key] ?? 0) + 1;
          throw new Error(`getter boom on ${key}`);
        },
      });
    }
    Object.defineProperty(throwingInspection, 'throwingExtra', {
      enumerable: true,
      configurable: true,
      get() {
        throw new Error('extra getter boom');
      },
    });

    await withStubbedRouteDeps(
      {
        rate: {
          getCachedInspectProductOrShopUrl: async () => throwingInspection,
        },
      },
      async (route) => {
        const res = await route.GET(
          new NextRequest(`${BASE_URL}?q=throwing-getters`, {
            headers: { 'x-forwarded-for': nextTestIp() },
          })
        );
        assert.equal(res.status, 200);
        assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
        const body = (await res.json()) as {
          ok: boolean;
          data: Record<string, unknown>;
        };
        assert.equal(body.ok, true);
        assert.equal(body.data.masterProduct, null);
        assert.equal(body.data.matchedOffer, null);
        assert.equal(body.data.merchantProfile, null);
        assert.deepEqual(body.data.allOffers, []);
        assert.deepEqual(body.data.suggestions, []);
        assert.equal(body.data.extraSafeField, 'kept');
        for (const [key, count] of Object.entries(readCounts)) {
          assert.equal(
            count,
            1,
            `inspection.${key} getter should be read at most once, got ${count}`
          );
        }
      }
    );

    // 3. Non-plain-record inspection envelope returns 500 with no-store + nosniff.
    await withStubbedRouteDeps(
      {
        rate: {
          getCachedInspectProductOrShopUrl: async () => null,
        },
      },
      async (route) => {
        const res = await route.GET(
          new NextRequest(`${BASE_URL}?q=null-inspection`, {
            headers: { 'x-forwarded-for': nextTestIp() },
          })
        );
        assert.equal(res.status, 500);
        assert.equal(res.headers.get('cache-control'), 'no-store');
        assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
        assert.deepEqual(await res.json(), {
          ok: false,
          error: 'Failed to inspect URL or query',
          code: 'INTERNAL_ERROR',
        });
      }
    );
  });

  it('returns 503 Service Unavailable with Cache-Control: no-store and nosniff on RateDataUnavailableError outages', async () => {
    // 1. Real RateDataUnavailableError instance -> 503 with sanitized body & no-store
    await withStubbedRouteDeps(
      {
        rate: {
          getCachedInspectProductOrShopUrl: async () => {
            throw new RateDataUnavailableError('inspectProductOrShopUrl', {
              message: 'PGRST002 schema cache unavailable on internal replica',
            });
          },
        },
      },
      async (route) => {
        const res = await route.GET(
          new NextRequest(`${BASE_URL}?q=outage-instance`, {
            headers: { 'x-forwarded-for': nextTestIp() },
          })
        );
        assert.equal(res.status, 503);
        assert.equal(res.headers.get('cache-control'), 'no-store');
        assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
        assert.equal(
          res.headers.get(DATA_FRESHNESS_HEADER),
          DATA_FRESHNESS_UNKNOWN
        );
        assert.equal(res.headers.get('access-control-allow-origin'), '*');
        const raw = await res.text();
        assert.equal(raw.includes('PGRST002'), false);
        const body = JSON.parse(raw) as {
          ok: boolean;
          error: string;
          code?: string;
        };
        assert.deepEqual(body, {
          ok: false,
          error: 'Rate inspection service is temporarily unavailable',
          code: 'SERVICE_UNAVAILABLE',
        });
      }
    );

    // 2. Cross-realm plain RateDataUnavailableError shape -> 503
    await withStubbedRouteDeps(
      {
        rate: {
          getCachedInspectProductOrShopUrl: async () => {
            throw {
              name: 'RateDataUnavailableError',
              message: 'relation "rate.master_products" connection refused',
            };
          },
        },
      },
      async (route) => {
        const res = await route.GET(
          new NextRequest(`${BASE_URL}?q=outage-cross-realm`, {
            headers: { 'x-forwarded-for': nextTestIp() },
          })
        );
        assert.equal(res.status, 503);
        assert.equal(res.headers.get('cache-control'), 'no-store');
        assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
        const raw = await res.text();
        assert.equal(raw.includes('master_products'), false);
      }
    );

    // 3. Throwing isRateDataUnavailableError inside catch -> sanitized 500 no-store + nosniff
    await withStubbedRouteDeps(
      {
        rate: {
          getCachedInspectProductOrShopUrl: async () => {
            throw new Error('upstream boom');
          },
        },
        isrGuards: {
          isRateDataUnavailableError: () => {
            throw new Error('isRateDataUnavailableError exploded');
          },
        },
      },
      async (route) => {
        const res = await route.GET(
          new NextRequest(`${BASE_URL}?q=guard-throw`, {
            headers: { 'x-forwarded-for': nextTestIp() },
          })
        );
        assert.equal(res.status, 500);
        assert.equal(res.headers.get('cache-control'), 'no-store');
        assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
        const raw = await res.text();
        assert.equal(raw.includes('exploded'), false);
        assert.equal(raw.includes('upstream boom'), false);
        assert.deepEqual(JSON.parse(raw), {
          ok: false,
          error: 'Failed to inspect URL or query',
          code: 'INTERNAL_ERROR',
        });
      }
    );
  });

  it('isolates outer GET wrapper failures in extractRequestUserAgent, response.headers.set, and recordPublicApiCallMetric', async () => {
    // 1. Throwing extractRequestUserAgent does not reject GET and still emits telemetry with null userAgent.
    const recordedCalls: Array<Record<string, unknown>> = [];
    await withStubbedRouteDeps(
      {
        rate: {
          getCachedInspectProductOrShopUrl: async () => makeInspection(),
        },
        agentTelemetry: {
          extractRequestUserAgent: () => {
            throw new Error('UA extractor exploded');
          },
          recordPublicApiCallMetric: (input: Record<string, unknown>) => {
            recordedCalls.push(input);
          },
        },
      },
      async (route) => {
        const res = await route.GET(
          new NextRequest(`${BASE_URL}?q=ua-throw`, {
            headers: { 'x-forwarded-for': nextTestIp() },
          })
        );
        assert.equal(res.status, 200);
        assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
        assert.equal(recordedCalls.length, 1);
        assert.equal(recordedCalls[0]?.userAgent, null);
        assert.equal(recordedCalls[0]?.outcome, 'success');
      }
    );

    // 2. Throwing recordPublicApiCallMetric and classifyHttpOutcome never reject GET.
    await withStubbedRouteDeps(
      {
        rate: {
          getCachedInspectProductOrShopUrl: async () => makeInspection(),
        },
        agentTelemetry: {
          classifyHttpOutcome: () => {
            throw new Error('classifyHttpOutcome exploded');
          },
          recordPublicApiCallMetric: () => {
            throw new Error('metric emitter exploded');
          },
        },
      },
      async (route) => {
        const res = await route.GET(
          new NextRequest(`${BASE_URL}?q=metric-throw`, {
            headers: { 'x-forwarded-for': nextTestIp() },
          })
        );
        assert.equal(res.status, 200);
        assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
        const body = (await res.json()) as { ok: boolean };
        assert.equal(body.ok, true);
      }
    );

    // 3. Throwing response.headers.has / response.headers.set never rejects GET and still emits telemetry.
    const headerThrowMetrics: Array<Record<string, unknown>> = [];
    const ThrowingNextResponse = class extends NextResponse {
      static override json<JsonBody>(
        body: JsonBody,
        init?: ResponseInit
      ): NextResponse<JsonBody> {
        const res = NextResponse.json(body, init);
        Object.defineProperty(res, 'headers', {
          configurable: true,
          value: {
            has() {
              return false;
            },
            set() {
              throw new Error('immutable headers cannot be mutated');
            },
            get(name: string) {
              return res.headers ? null : name;
            },
          },
        });
        return res;
      }
    };
    await withStubbedRouteDeps(
      {
        rate: {
          getCachedInspectProductOrShopUrl: async () => makeInspection(),
        },
        nextServer: {
          NextResponse: ThrowingNextResponse,
        },
        agentTelemetry: {
          recordPublicApiCallMetric: (input: Record<string, unknown>) => {
            headerThrowMetrics.push(input);
          },
        },
      },
      async (route) => {
        const res = await route.GET(
          new NextRequest(`${BASE_URL}?q=headers-set-throw`, {
            headers: { 'x-forwarded-for': nextTestIp() },
          })
        );
        assert.equal(res.status, 200);
        assert.equal(headerThrowMetrics.length, 1);
        assert.equal(headerThrowMetrics[0]?.outcome, 'success');
      }
    );

    // 4. Throwing extractRecordsFreshness falls back cleanly to DATA_FRESHNESS_UNKNOWN.
    await withStubbedRouteDeps(
      {
        rate: {
          getCachedInspectProductOrShopUrl: async () => makeInspection(),
        },
        agentTelemetry: {
          extractRecordsFreshness: () => {
            throw new Error('freshness extraction exploded');
          },
        },
      },
      async (route) => {
        const res = await route.GET(
          new NextRequest(`${BASE_URL}?q=freshness-throw`, {
            headers: { 'x-forwarded-for': nextTestIp() },
          })
        );
        assert.equal(res.status, 200);
        assert.equal(
          res.headers.get(DATA_FRESHNESS_HEADER),
          DATA_FRESHNESS_UNKNOWN
        );
        assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
      }
    );
  });

  it('guards withPublicOfferReviewRisk and withPublicReviewRisk against throwing or malformed records', async () => {
    const goodOffer = makeOffer({ id: 'offer-good' });
    const badOffer = makeOffer({ id: 'offer-bad' });
    const malformedReturnOffer = makeOffer({ id: 'offer-malformed-return' });

    const realApiHandler = require('@/server/rate/api-handler') as {
      withPublicOfferReviewRisk: (offer: Record<string, unknown>) => unknown;
    };

    // 1. Throwing/malformed offer risk calls drop only bad offers; throwing matchedOffer & merchantProfile coerce to null.
    await withStubbedRouteDeps(
      {
        rate: {
          getCachedInspectProductOrShopUrl: async () =>
            makeInspection({
              matchedOffer: badOffer,
              allOffers: [
                goodOffer,
                badOffer,
                malformedReturnOffer,
                'not-an-offer',
              ],
              merchantProfile: makeMerchantProfile(),
            }),
        },
        apiHandler: {
          withPublicOfferReviewRisk: (offer: Record<string, unknown>) => {
            if (offer.id === 'offer-bad') {
              throw new Error('offer risk sanitizer exploded');
            }
            if (offer.id === 'offer-malformed-return') {
              return 'not-a-plain-record';
            }
            return realApiHandler.withPublicOfferReviewRisk(offer);
          },
          withPublicReviewRisk: () => {
            throw new Error('merchant risk sanitizer exploded');
          },
        },
      },
      async (route) => {
        const res = await route.GET(
          new NextRequest(`${BASE_URL}?q=risk-guards`, {
            headers: { 'x-forwarded-for': nextTestIp() },
          })
        );
        assert.equal(res.status, 200);
        assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
        const body = (await res.json()) as {
          ok: boolean;
          data: {
            matchedOffer: unknown;
            merchantProfile: unknown;
            allOffers: Array<{
              id: string;
              merchant?: {
                review_risk_score: number | null;
                dosafe_risk_score: number | null;
                dosafe_risk_known?: unknown;
              };
            }>;
          };
        };
        assert.equal(body.ok, true);
        assert.equal(body.data.matchedOffer, null);
        assert.equal(body.data.merchantProfile, null);
        assert.equal(body.data.allOffers.length, 1);
        assert.equal(body.data.allOffers[0]?.id, 'offer-good');
        assert.equal(body.data.allOffers[0]?.merchant?.review_risk_score, null);
        assert.equal(body.data.allOffers[0]?.merchant?.dosafe_risk_score, null);
        assert.equal(
          'dosafe_risk_known' in (body.data.allOffers[0]?.merchant ?? {}),
          false
        );
      }
    );

    // 2. Non-plain-record return from withPublicReviewRisk coerces merchantProfile to null (never leaks raw).
    await withStubbedRouteDeps(
      {
        rate: {
          getCachedInspectProductOrShopUrl: async () =>
            makeInspection({
              merchantProfile: makeMerchantProfile({
                dosafe_risk_known: false,
              }),
            }),
        },
        apiHandler: {
          withPublicReviewRisk: () => ['not', 'a', 'record'],
        },
      },
      async (route) => {
        const res = await route.GET(
          new NextRequest(`${BASE_URL}?q=merchant-non-record`, {
            headers: { 'x-forwarded-for': nextTestIp() },
          })
        );
        assert.equal(res.status, 200);
        const body = (await res.json()) as {
          ok: boolean;
          data: { merchantProfile: unknown };
        };
        assert.equal(body.ok, true);
        assert.equal(body.data.merchantProfile, null);
      }
    );
  });

  it('enforces X-Content-Type-Options: nosniff on 429 rate-limited responses', async () => {
    const ip = nextTestIp();
    const originalNow = Date.now;
    const pinnedNow = originalNow();
    Date.now = () => pinnedNow;
    try {
      for (let i = 0; i < 30; i += 1) {
        const res = await inspectRoute.GET(
          new NextRequest(BASE_URL, {
            headers: { 'x-forwarded-for': ip },
          })
        );
        assert.equal(res.status, 400);
        assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
        assert.equal(res.headers.get('cache-control'), 'no-store');
      }
      const limited = await inspectRoute.GET(
        new NextRequest(BASE_URL, {
          headers: { 'x-forwarded-for': ip },
        })
      );
      assert.equal(limited.status, 429);
      assert.equal(limited.headers.get('cache-control'), 'no-store');
      assert.equal(limited.headers.get('x-content-type-options'), 'nosniff');
      assert.equal(limited.headers.get('retry-after'), '60');
      assert.equal(limited.headers.get('ratelimit-policy'), '30;w=60');
      assert.equal(
        limited.headers.get('access-control-expose-headers'),
        'Retry-After, RateLimit-Limit, RateLimit-Remaining, RateLimit-Reset, RateLimit-Policy, X-Rate-Data-Freshness'
      );
    } finally {
      Date.now = originalNow;
    }
  });
});
