import assert from 'node:assert/strict';
import Module from 'node:module';
import { describe, it } from 'node:test';
import { NextRequest, NextResponse } from 'next/server';
import { RateDataUnavailableError } from '@/lib/rate-api';
import {
  DATA_FRESHNESS_HEADER,
  DATA_FRESHNESS_UNKNOWN,
} from '@/server/rate/agent-telemetry';
import * as dealsRoute from '../deals/route';

const BASE_URL = 'https://rate.vn/api/v1/rate/deals';
const PUBLIC_CACHE_CONTROL = 'public, s-maxage=120, stale-while-revalidate=300';
const HAS_LONE_SURROGATE_RE =
  /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

function makeRadarPayload(
  overrides: Record<string, unknown> = {}
): Record<string, unknown> {
  let nowMs: number;
  try {
    nowMs = Date.now();
  } catch {
    nowMs = new Date().getTime();
  }
  return {
    generatedAt: new Date(nowMs).toISOString(),
    categoryFilter: 'smartphones',
    platformFilter: 'all',
    genuineDeals: [
      {
        id: 'deal-wave172-1',
        verdict: 'genuine_all_time_low',
        productSlug: 'wave172-flagship-phone',
        productName: 'Wave172 Flagship Phone',
        displayNames: {
          vi: 'Dien thoai Wave172 Flagship',
          en: 'Wave172 Flagship Phone EN',
        },
        brand: 'WaveBrand',
        categorySlug: 'smartphones',
        productHref: '/smartphones/wave172-flagship-phone',
        platform: 'shopee',
        merchantId: 'merchant-wave172-1',
        merchantName: 'Wave172 Official Store',
        isOfficialMall: true,
        priceCurrent: 14_990_000,
        priceOriginal: 18_990_000,
        marketMedianPrice: 17_490_000,
        observed_at: new Date(nowMs - 30 * 60_000).toISOString(),
      },
    ],
    fakeSaleTraps: [
      {
        id: 'trap-wave172-1',
        verdict: 'inflated_fake_sale',
        productSlug: 'wave172-trap-phone',
        productName: 'Wave172 Trap Phone',
        displayNames: {
          vi: 'Dien thoai Wave172 Trap',
          en: 'Wave172 Trap Phone EN',
        },
        brand: 'WaveBrand',
        categorySlug: 'smartphones',
        productHref: '/smartphones/wave172-trap-phone',
        platform: 'lazada',
        merchantId: 'merchant-wave172-2',
        merchantName: 'Trap Store',
        isOfficialMall: false,
        priceCurrent: 19_990_000,
        priceOriginal: 29_990_000,
        marketMedianPrice: 16_500_000,
        observed_at: new Date(nowMs - 45 * 60_000).toISOString(),
      },
    ],
    priceSpreadLeaders: [
      {
        id: 'spread-wave172-1',
        productSlug: 'wave172-spread-phone',
        productName: 'Wave172 Spread Phone',
        displayNames: {
          vi: 'Dien thoai Wave172 Spread',
          en: 'Wave172 Spread Phone EN',
        },
        brand: 'WaveBrand',
        categorySlug: 'smartphones',
        productHref: '/smartphones/wave172-spread-phone',
        minPrice: 14_990_000,
        maxPrice: 19_990_000,
        medianPrice: 17_000_000,
        spreadVnd: 5_000_000,
        spreadPct: 33,
        platformCount: 3,
        offerCount: 5,
        observed_at: new Date(nowMs - 60 * 60_000).toISOString(),
      },
    ],
    ...overrides,
  };
}

function makeRadarStatusResult(
  overrides: Record<string, unknown> = {}
): Record<string, unknown> {
  return {
    radar: makeRadarPayload(),
    categoryMapDegraded: false,
    itemLinksDegraded: false,
    degraded: false,
    ...overrides,
  };
}

function makeRevokedProxy<T extends object>(target: T): T {
  const { proxy, revoke } = Proxy.revocable(target, {});
  revoke();
  return proxy;
}

function assertErrorResponseInvariants(
  res: Response,
  expectedStatus: number,
  label: string
): void {
  assert.equal(res.status, expectedStatus, `${label}: unexpected status`);
  assert.equal(
    res.headers.get('cache-control'),
    'no-store',
    `${label}: expected Cache-Control: no-store`
  );
  assert.equal(
    res.headers.get('x-content-type-options'),
    'nosniff',
    `${label}: expected X-Content-Type-Options: nosniff`
  );
  assert.equal(
    res.headers.get(DATA_FRESHNESS_HEADER),
    DATA_FRESHNESS_UNKNOWN,
    `${label}: expected ${DATA_FRESHNESS_HEADER}: ${DATA_FRESHNESS_UNKNOWN}`
  );
  assert.equal(
    res.headers.get('access-control-allow-origin'),
    '*',
    `${label}: expected Access-Control-Allow-Origin: *`
  );
  assert.equal(
    res.headers.get('ratelimit-policy'),
    '120;w=60',
    `${label}: expected RateLimit-Policy: 120;w=60`
  );
}

interface RouteModuleStubs {
  serverDeals?: Record<string, unknown>;
  agentTelemetry?: Record<string, unknown>;
  isrGuards?: Record<string, unknown>;
  nextServer?: Record<string, unknown>;
}

async function withStubbedDealsRoute(
  stubs: RouteModuleStubs,
  fn: (route: typeof dealsRoute) => Promise<void>
): Promise<void> {
  const routePath = require.resolve('../deals/route');
  const realServerDeals = require('../../../../../server/rate/deals') as Record<
    string,
    unknown
  >;
  const realAgentTelemetry = require('@/server/rate/agent-telemetry') as Record<
    string,
    unknown
  >;
  const realIsrGuards = require('@/lib/isr-guards') as Record<string, unknown>;
  const realNextServer = require('next/server') as Record<string, unknown>;

  const defaultServerDeals = {
    getCrossPlatformDealRadarWithStatus: async () => makeRadarStatusResult(),
  };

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
    if (req === '../../../../../server/rate/deals') {
      return {
        ...realServerDeals,
        ...defaultServerDeals,
        ...stubs.serverDeals,
      };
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
    const isolated = require(routePath) as typeof dealsRoute;
    await fn(isolated);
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

describe('Wave 172: /api/v1/rate/deals 503 outage handling, URL fallback, nosniff, and telemetry isolation (DOS/Rate#5690)', () => {
  it('exports strictly OPTIONS and GET with zero exported helper functions', () => {
    assert.deepEqual(Object.keys(dealsRoute).sort(), ['GET', 'OPTIONS']);
    assert.equal(typeof dealsRoute.OPTIONS, 'function');
    assert.equal(typeof dealsRoute.GET, 'function');
  });

  describe('1. nosniff and Cache-Control invariants across OPTIONS, 200 healthy, 200 degraded, and 500', () => {
    it('sets X-Content-Type-Options: nosniff on OPTIONS 204 without Cache-Control', async () => {
      const res = await dealsRoute.OPTIONS();
      assert.equal(res.status, 204);
      assert.equal(res.headers.get('access-control-allow-origin'), '*');
      assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
      assert.equal(res.headers.get('cache-control'), null);
    });

    it('preserves OPTIONS 204 if response.headers.set throws', async () => {
      class ImmutableOptionsResponse extends NextResponse {
        override get headers(): Headers {
          const base = super.headers;
          return new Proxy(base, {
            get(target, prop) {
              if (prop === 'set') {
                return () => {
                  throw new TypeError('Headers are immutable');
                };
              }
              const value = Reflect.get(target, prop, target);
              return typeof value === 'function' ? value.bind(target) : value;
            },
          });
        }
      }

      await withStubbedDealsRoute(
        { nextServer: { NextResponse: ImmutableOptionsResponse } },
        async (route) => {
          const res = await route.OPTIONS();
          assert.equal(res.status, 204);
          assert.equal(res.headers.get('access-control-allow-origin'), '*');
        }
      );
    });

    it('returns 200 with public cache headers, nosniff, freshness, and localized display_name', async () => {
      const receivedParams: unknown[] = [];
      const radarResult = makeRadarStatusResult();
      const expectedFreshness = (
        radarResult.radar as { genuineDeals: Array<{ observed_at: string }> }
      ).genuineDeals[0]?.observed_at;
      await withStubbedDealsRoute(
        {
          serverDeals: {
            getCrossPlatformDealRadarWithStatus: async (params: unknown) => {
              receivedParams.push(params);
              return radarResult;
            },
          },
        },
        async (route) => {
          const res = await route.GET(
            new NextRequest(
              `${BASE_URL}?category=smartphones&platform=shopee&limit=8&locale=en`
            )
          );
          assert.equal(res.status, 200);
          assert.equal(res.headers.get('cache-control'), PUBLIC_CACHE_CONTROL);
          assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
          assert.equal(
            res.headers.get(DATA_FRESHNESS_HEADER),
            expectedFreshness
          );
          assert.equal(res.headers.get('access-control-allow-origin'), '*');
          assert.equal(res.headers.get('ratelimit-policy'), '120;w=60');

          const rawText = await res.text();
          assert.equal(HAS_LONE_SURROGATE_RE.test(rawText), false);
          assert.equal(rawText.includes(`/${'10'}`), false);
          const body = JSON.parse(rawText) as {
            ok: boolean;
            data: {
              genuineDeals: Array<{ display_name: string }>;
              fakeSaleTraps: Array<{ display_name: string }>;
              priceSpreadLeaders: Array<{ display_name: string }>;
            };
          };
          assert.equal(body.ok, true);
          assert.equal(
            body.data.genuineDeals[0]?.display_name,
            'Wave172 Flagship Phone EN'
          );
          assert.equal(
            body.data.fakeSaleTraps[0]?.display_name,
            'Wave172 Trap Phone EN'
          );
          assert.equal(
            body.data.priceSpreadLeaders[0]?.display_name,
            'Wave172 Spread Phone EN'
          );
          assert.deepEqual(receivedParams[0], {
            categorySlug: 'smartphones',
            platform: 'shopee',
            limit: 8,
          });
        }
      );
    });

    it('sets Cache-Control: no-store and nosniff on degraded 200 radar responses', async () => {
      for (const degradedOverride of [
        { categoryMapDegraded: true },
        { itemLinksDegraded: true },
        { degraded: true },
      ]) {
        await withStubbedDealsRoute(
          {
            serverDeals: {
              getCrossPlatformDealRadarWithStatus: async () =>
                makeRadarStatusResult(degradedOverride),
            },
          },
          async (route) => {
            const res = await route.GET(new NextRequest(BASE_URL));
            assert.equal(res.status, 200);
            assert.equal(res.headers.get('cache-control'), 'no-store');
            assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
            assert.equal(res.headers.get('access-control-allow-origin'), '*');
            assert.equal(res.headers.get('ratelimit-policy'), '120;w=60');
          }
        );
      }
    });

    it('fails closed with 500 no-store and nosniff when radar envelope is malformed', async () => {
      for (const badResult of [null, undefined, {}, { radar: null }, []]) {
        await withStubbedDealsRoute(
          {
            serverDeals: {
              getCrossPlatformDealRadarWithStatus: async () => badResult,
            },
          },
          async (route) => {
            const res = await route.GET(new NextRequest(BASE_URL));
            assertErrorResponseInvariants(res, 500, 'malformed radar envelope');
            const body = (await res.json()) as {
              ok: boolean;
              error: string;
              code?: string;
            };
            assert.deepEqual(body, {
              ok: false,
              error: 'Failed to load Cross-Platform Deal Radar',
              code: 'INTERNAL_ERROR',
            });
          }
        );
      }
    });
  });

  describe('2. 503 Service Unavailable fail-closed outage handling', () => {
    it('returns 503 with no-store, nosniff, and freshness unknown on RateDataUnavailableError', async () => {
      const recorded: Array<Record<string, unknown>> = [];
      await withStubbedDealsRoute(
        {
          serverDeals: {
            getCrossPlatformDealRadarWithStatus: async () => {
              throw new RateDataUnavailableError('deal radar', {
                message:
                  'PGRST002: Could not query the database for the schema cache',
              });
            },
          },
          agentTelemetry: {
            recordPublicApiCallMetric: (input: Record<string, unknown>) => {
              recorded.push(input);
            },
          },
        },
        async (route) => {
          const res = await route.GET(new NextRequest(BASE_URL));
          assertErrorResponseInvariants(res, 503, 'RateDataUnavailableError');
          const body = (await res.json()) as {
            ok: boolean;
            error: string;
            code?: string;
          };
          assert.deepEqual(body, {
            ok: false,
            error: 'Deal radar is temporarily unavailable',
            code: 'SERVICE_UNAVAILABLE',
          });
          assert.equal(body.error.includes('PGRST002'), false);
          assert.equal(recorded.length, 1);
          assert.equal(recorded[0]?.endpoint, '/api/v1/rate/deals');
          assert.equal(recorded[0]?.outcome, 'error');
        }
      );
    });

    it('returns 503 for cross-realm RateDataUnavailableError shapes', async () => {
      await withStubbedDealsRoute(
        {
          serverDeals: {
            getCrossPlatformDealRadarWithStatus: async () => {
              throw {
                name: 'RateDataUnavailableError',
                message: 'Supabase unavailable',
              };
            },
          },
        },
        async (route) => {
          const res = await route.GET(new NextRequest(BASE_URL));
          assertErrorResponseInvariants(
            res,
            503,
            'cross-realm RateDataUnavailableError'
          );
          const body = (await res.json()) as {
            ok: boolean;
            error: string;
            code?: string;
          };
          assert.equal(body.ok, false);
          assert.equal(body.error, 'Deal radar is temporarily unavailable');
          assert.equal(body.code, 'SERVICE_UNAVAILABLE');
        }
      );
    });

    it('falls back to 500 no-store when isRateDataUnavailableError throws', async () => {
      await withStubbedDealsRoute(
        {
          serverDeals: {
            getCrossPlatformDealRadarWithStatus: async () => {
              throw new Error('permission denied for schema "rate"');
            },
          },
          isrGuards: {
            isRateDataUnavailableError: () => {
              throw new Error('guard check failed');
            },
          },
        },
        async (route) => {
          const res = await route.GET(new NextRequest(BASE_URL));
          assertErrorResponseInvariants(
            res,
            500,
            'isRateDataUnavailableError threw'
          );
          const body = (await res.json()) as {
            ok: boolean;
            error: string;
            code?: string;
          };
          assert.deepEqual(body, {
            ok: false,
            error: 'Failed to load Cross-Platform Deal Radar',
            code: 'INTERNAL_ERROR',
          });
        }
      );
    });

    it('returns 500 no-store on generic unexpected errors without leaking details', async () => {
      await withStubbedDealsRoute(
        {
          serverDeals: {
            getCrossPlatformDealRadarWithStatus: async () => {
              throw new Error('internal SQL stack trace');
            },
          },
        },
        async (route) => {
          const res = await route.GET(new NextRequest(BASE_URL));
          assertErrorResponseInvariants(res, 500, 'generic error');
          const body = (await res.json()) as {
            ok: boolean;
            error: string;
            code?: string;
          };
          assert.deepEqual(body, {
            ok: false,
            error: 'Failed to load Cross-Platform Deal Radar',
            code: 'INTERNAL_ERROR',
          });
          assert.equal(body.error.includes('SQL'), false);
        }
      );
    });
  });

  describe('3. Bounded URL validation, nextUrl fallback, and 400 Invalid request URL', () => {
    it('supports nextUrl.searchParams, relative request.url, and fallback when nextUrl.searchParams throws', async () => {
      const receivedParams: unknown[] = [];
      await withStubbedDealsRoute(
        {
          serverDeals: {
            getCrossPlatformDealRadarWithStatus: async (params: unknown) => {
              receivedParams.push(params);
              return makeRadarStatusResult();
            },
          },
        },
        async (route) => {
          const nextUrlOnlyRes = await route.GET({
            nextUrl: {
              searchParams: new URLSearchParams(
                'category=laptops&platform=tiki&limit=7&locale=en'
              ),
            },
            headers: new Headers(),
          } as unknown as NextRequest);
          assert.equal(nextUrlOnlyRes.status, 200);
          assert.equal(
            nextUrlOnlyRes.headers.get('x-content-type-options'),
            'nosniff'
          );
          const nextUrlBody = (await nextUrlOnlyRes.json()) as {
            ok: boolean;
            data: { genuineDeals: Array<{ display_name: string }> };
          };
          assert.equal(
            nextUrlBody.data.genuineDeals[0]?.display_name,
            'Wave172 Flagship Phone EN'
          );

          const relRes = await route.GET({
            url: '/api/v1/rate/deals?cat=tablets&platform=lazada&limit=5&locale=en',
            headers: new Headers(),
          } as unknown as Request);
          assert.equal(relRes.status, 200);
          assert.equal(relRes.headers.get('x-content-type-options'), 'nosniff');

          const fallbackRes = await route.GET({
            nextUrl: {
              get searchParams() {
                throw new Error('searchParams getter exploded');
              },
            },
            url: '/api/v1/rate/deals?category=smartphones&platform=shopee&limit=4',
            headers: new Headers(),
          } as unknown as NextRequest);
          assert.equal(fallbackRes.status, 200);
          assert.equal(
            fallbackRes.headers.get('x-content-type-options'),
            'nosniff'
          );
        }
      );

      assert.deepEqual(receivedParams[0], {
        categorySlug: 'laptops',
        platform: 'tiki',
        limit: 7,
      });
      assert.deepEqual(receivedParams[1], {
        categorySlug: 'tablets',
        platform: 'lazada',
        limit: 5,
      });
      assert.deepEqual(receivedParams[2], {
        categorySlug: 'smartphones',
        platform: 'shopee',
        limit: 4,
      });
    });

    it('returns 400 Invalid request URL with no-store and nosniff on malformed, oversized, or param-flood URLs', async () => {
      await withStubbedDealsRoute({}, async (route) => {
        for (const badUrl of [
          'not-a-valid-url',
          'http://[::1',
          '//evil.example/api/v1/rate/deals?category=smartphones',
        ]) {
          const res = await route.GET({
            url: badUrl,
            headers: new Headers(),
          } as unknown as Request);
          assertErrorResponseInvariants(res, 400, `malformed url (${badUrl})`);
          const body = (await res.json()) as {
            ok: boolean;
            error: string;
            code?: string;
          };
          assert.deepEqual(body, {
            ok: false,
            error: 'Invalid request URL',
            code: 'INVALID_QUERY',
          });
        }

        const oversizedSuffix = 'a'.repeat(8_200);
        const oversizedNextRes = await route.GET(
          new NextRequest(`${BASE_URL}?category=${oversizedSuffix}`)
        );
        assertErrorResponseInvariants(
          oversizedNextRes,
          400,
          'oversized NextRequest URL'
        );
        assert.deepEqual(await oversizedNextRes.json(), {
          ok: false,
          error: 'Invalid request URL',
          code: 'INVALID_QUERY',
        });

        const oversizedStdRes = await route.GET(
          new Request(`${BASE_URL}?category=${oversizedSuffix}`)
        );
        assertErrorResponseInvariants(
          oversizedStdRes,
          400,
          'oversized Request URL'
        );
        assert.deepEqual(await oversizedStdRes.json(), {
          ok: false,
          error: 'Invalid request URL',
          code: 'INVALID_QUERY',
        });

        const tooManyParams = Array.from(
          { length: 70 },
          (_, idx) => `p${idx}=1`
        ).join('&');
        const paramFloodRes = await route.GET(
          new NextRequest(`${BASE_URL}?${tooManyParams}`)
        );
        assertErrorResponseInvariants(
          paramFloodRes,
          400,
          'query parameter flood'
        );
        assert.deepEqual(await paramFloodRes.json(), {
          ok: false,
          error: 'Invalid request URL',
          code: 'INVALID_QUERY',
        });
      });
    });

    it('ignores polluted Object.prototype.nextUrl, url, and searchParams on standard Request objects', async () => {
      const receivedParams: unknown[] = [];
      await withStubbedDealsRoute(
        {
          serverDeals: {
            getCrossPlatformDealRadarWithStatus: async (params: unknown) => {
              receivedParams.push(params);
              return makeRadarStatusResult();
            },
          },
        },
        async (route) => {
          await withPollutedObjectProto(
            {
              nextUrl: {
                value: {
                  searchParams: new URLSearchParams(
                    'category=laptops&platform=tiki'
                  ),
                },
                configurable: true,
                writable: true,
                enumerable: false,
              },
              searchParams: {
                value: new URLSearchParams('category=laptops&platform=tiki'),
                configurable: true,
                writable: true,
                enumerable: false,
              },
            },
            async () => {
              const res = await route.GET(
                new Request(`${BASE_URL}?category=smartphones&platform=shopee`)
              );
              assert.equal(res.status, 200);
              assert.equal(
                res.headers.get('x-content-type-options'),
                'nosniff'
              );
            }
          );

          await withPollutedObjectProto(
            {
              nextUrl: {
                get() {
                  throw new Error('polluted Object.prototype.nextUrl getter');
                },
                configurable: true,
                enumerable: false,
              },
              url: {
                value: 'not-a-valid-url',
                configurable: true,
                writable: true,
                enumerable: false,
              },
            },
            async () => {
              const stdRes = await route.GET(
                new Request(`${BASE_URL}?category=tablets&platform=lazada`)
              );
              assert.equal(stdRes.status, 200);

              const bareRes = await route.GET({} as unknown as Request);
              assert.equal(bareRes.status, 200);
            }
          );
        }
      );

      assert.equal(receivedParams.length, 3);
      assert.deepEqual(receivedParams[0], {
        categorySlug: 'smartphones',
        platform: 'shopee',
        limit: 12,
      });
      assert.deepEqual(receivedParams[1], {
        categorySlug: 'tablets',
        platform: 'lazada',
        limit: 12,
      });
      assert.deepEqual(receivedParams[2], {
        categorySlug: 'all',
        platform: 'all',
        limit: 12,
      });
    });

    it('returns 500 no-store for throwing nextUrl/url getters, null requests, and revoked Proxy requests', async () => {
      await withStubbedDealsRoute({}, async (route) => {
        const throwingNextUrlReq = new NextRequest(BASE_URL);
        Object.defineProperty(throwingNextUrlReq, 'nextUrl', {
          get() {
            throw new Error('nextUrl getter failed');
          },
        });
        assertErrorResponseInvariants(
          await route.GET(throwingNextUrlReq),
          500,
          'throwing nextUrl getter'
        );

        const throwingUrlReq = {};
        Object.defineProperty(throwingUrlReq, 'url', {
          get() {
            throw new Error('url getter failed');
          },
        });
        assertErrorResponseInvariants(
          await route.GET(throwingUrlReq as unknown as Request),
          500,
          'throwing url getter'
        );

        assertErrorResponseInvariants(
          await route.GET(null as unknown as Request),
          500,
          'null request'
        );

        assertErrorResponseInvariants(
          await route.GET(makeRevokedProxy({}) as unknown as NextRequest),
          500,
          'revoked Proxy request'
        );
      });
    });
  });

  describe('4. Safe freshness extraction and outer GET telemetry/header isolation', () => {
    it('falls back to unknown when extractRecordsFreshness throws or returns invalid header values', async () => {
      await withStubbedDealsRoute(
        {
          agentTelemetry: {
            extractRecordsFreshness: () => {
              throw new Error('freshness computation exploded');
            },
          },
        },
        async (route) => {
          const res = await route.GET(new NextRequest(BASE_URL));
          assert.equal(res.status, 200);
          assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
          assert.equal(
            res.headers.get(DATA_FRESHNESS_HEADER),
            DATA_FRESHNESS_UNKNOWN
          );
        }
      );

      const invalidFreshnessValues: unknown[] = [
        '2026-12-27T10:00:00.000Z\r\nX-Injected: evil',
        '2026-12-27T10:00:00.000Z\nSet-Cookie: sid=1',
        '2026-12-27\u0000T10:00:00.000Z',
        '   ',
        '',
        '2026-12-27\uD800Z',
        'non-ascii-\u00E9',
        'a'.repeat(300),
        null,
        12345,
      ];

      for (const badFreshness of invalidFreshnessValues) {
        await withStubbedDealsRoute(
          {
            agentTelemetry: {
              extractRecordsFreshness: () => badFreshness,
            },
          },
          async (route) => {
            const res = await route.GET(new NextRequest(BASE_URL));
            assert.equal(res.status, 200);
            assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
            assert.equal(
              res.headers.get(DATA_FRESHNESS_HEADER),
              DATA_FRESHNESS_UNKNOWN
            );
          }
        );
      }
    });

    it('isolates throwing User-Agent getters, extractRequestUserAgent, classifyHttpOutcome, and recordPublicApiCallMetric', async () => {
      await withStubbedDealsRoute(
        {
          agentTelemetry: {
            extractRequestUserAgent: () => {
              throw new Error('ua extractor threw');
            },
            classifyHttpOutcome: () => {
              throw new Error('outcome classifier threw');
            },
            recordPublicApiCallMetric: () => {
              throw new Error('metric emitter threw');
            },
          },
        },
        async (route) => {
          const throwingUaReq = {
            url: `${BASE_URL}?category=smartphones`,
            get headers() {
              throw new Error('headers getter exploded');
            },
          } as unknown as Request;
          const res = await route.GET(throwingUaReq);
          assert.equal(res.status, 200);
          assert.equal(res.headers.get('cache-control'), PUBLIC_CACHE_CONTROL);
          assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
          const body = (await res.json()) as { ok: boolean };
          assert.equal(body.ok, true);
        }
      );
    });

    it('isolates throwing Date.now in outer GET wrapper', async () => {
      const origNow = Date.now;
      await withStubbedDealsRoute({}, async (route) => {
        Date.now = () => {
          throw new Error('clock unavailable');
        };
        try {
          const res = await route.GET(new NextRequest(BASE_URL));
          assert.equal(res.status, 200);
          assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
        } finally {
          Date.now = origNow;
        }
      });
    });

    it('isolates throwing response.headers.has/get/set in outer GET wrapper', async () => {
      class ThrowingHeadersResponse extends NextResponse {
        override get headers(): Headers {
          const base = super.headers;
          return new Proxy(base, {
            get(target, prop) {
              if (prop === 'has' || prop === 'get' || prop === 'set') {
                return () => {
                  throw new TypeError('immutable headers');
                };
              }
              const value = Reflect.get(target, prop, target);
              return typeof value === 'function' ? value.bind(target) : value;
            },
          });
        }
      }

      const StubNextResponse = Object.assign(
        function StubNextResponseCtor(
          body?: BodyInit | null,
          init?: ResponseInit
        ) {
          return new ThrowingHeadersResponse(body, init);
        },
        {
          json(body: unknown, init?: ResponseInit) {
            const base = NextResponse.json(body, init);
            return new ThrowingHeadersResponse(base.body, {
              status: base.status,
              headers: base.headers,
            });
          },
        }
      );

      await withStubbedDealsRoute(
        { nextServer: { NextResponse: StubNextResponse } },
        async (route) => {
          const res = await route.GET(new NextRequest(BASE_URL));
          assert.equal(res.status, 200);
          const body = (await res.json()) as { ok: boolean };
          assert.equal(body.ok, true);
        }
      );
    });

    it('strips internal rawRating5 from genuineDeals, fakeSaleTraps, and priceSpreadLeaders (DOS/Rate#6906)', async () => {
      const baseRadar = makeRadarPayload();
      const radar = {
        ...baseRadar,
        genuineDeals: [
          {
            ...(baseRadar.genuineDeals as Record<string, unknown>[])[0],
            jreviewsScore10: 9.2,
            rawRating5: 4.612,
          },
          {
            ...(baseRadar.genuineDeals as Record<string, unknown>[])[0],
            id: 'deal-raw-null',
            jreviewsScore10: 8.5,
            rawRating5: null,
          },
        ],
        fakeSaleTraps: [
          {
            ...(baseRadar.fakeSaleTraps as Record<string, unknown>[])[0],
            jreviewsScore10: 7.5,
            rawRating5: 3.74,
          },
        ],
        priceSpreadLeaders: [
          {
            ...(baseRadar.priceSpreadLeaders as Record<string, unknown>[])[0],
            rawRating5: 4.11,
          },
        ],
      };

      await withStubbedDealsRoute(
        {
          serverDeals: {
            getCrossPlatformDealRadarWithStatus: async () =>
              makeRadarStatusResult({ radar }),
          },
        },
        async (route) => {
          const res = await route.GET(new NextRequest(`${BASE_URL}?locale=en`));
          assert.equal(res.status, 200);
          const body = (await res.json()) as {
            ok: boolean;
            data: {
              genuineDeals: Record<string, unknown>[];
              fakeSaleTraps: Record<string, unknown>[];
              priceSpreadLeaders: Record<string, unknown>[];
            };
          };
          assert.equal(body.ok, true);
          for (const bucket of [
            body.data.genuineDeals,
            body.data.fakeSaleTraps,
            body.data.priceSpreadLeaders,
          ]) {
            assert.ok(bucket.length > 0);
            for (const item of bucket) {
              assert.equal(Object.hasOwn(item, 'rawRating5'), false);
              assert.equal(typeof item.display_name, 'string');
            }
          }
          assert.equal(body.data.genuineDeals[0]?.jreviewsScore10, 9.2);
          assert.equal(body.data.genuineDeals[1]?.jreviewsScore10, 8.5);
          assert.equal(body.data.fakeSaleTraps[0]?.jreviewsScore10, 7.5);
        }
      );
    });
  });
});
