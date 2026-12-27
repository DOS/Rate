import assert from 'node:assert/strict';
import Module from 'node:module';
import { describe, it } from 'node:test';
import { NextRequest, NextResponse } from 'next/server';
import { createHoleWatch } from '@/lib/__tests__/sparse-guard';
import { RateDataUnavailableError } from '@/lib/rate-api';
import {
  DATA_FRESHNESS_HEADER,
  DATA_FRESHNESS_UNKNOWN,
} from '@/server/rate/agent-telemetry';
import * as merchantsRoute from '../merchants/route';

const BASE_URL = 'https://rate.vn/api/v1/rate/merchants';
const PUBLIC_CACHE_CONTROL = 'public, s-maxage=60, stale-while-revalidate=300';
const HAS_LONE_SURROGATE_RE =
  /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

function makeMerchant(
  overrides: Record<string, unknown> = {}
): Record<string, unknown> {
  return {
    id: '22222222-2222-4222-8222-222222225663',
    name: 'Wave170 Flagship Store',
    slug: 'wave170-flagship-store',
    platform: 'shopee',
    shop_url: 'https://shopee.vn/wave170-flagship-store',
    is_official: true,
    trust_score: 91,
    seeding_risk_score: 8,
    dosafe_risk_score: 0,
    dosafe_risk_known: false,
    review_risk_score: 14,
    review_risk_breakdown: { total_reviews: 0 },
    review_count: 140,
    rating_star: 4.8,
    follower_count: 12_500,
    product_count: 42,
    updated_at: '2026-12-27T09:15:00.000Z',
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
}

interface RouteModuleStubs {
  serverRate?: Record<string, unknown>;
  apiHandler?: Record<string, unknown>;
  agentTelemetry?: Record<string, unknown>;
  isrGuards?: Record<string, unknown>;
  nextServer?: Record<string, unknown>;
}

async function withStubbedMerchantsRoute(
  stubs: RouteModuleStubs,
  fn: (route: typeof merchantsRoute) => Promise<void>
): Promise<void> {
  const routePath = require.resolve('../merchants/route');
  const realServerRate = require('@/server/rate') as Record<string, unknown>;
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

  const defaultServerRate = {
    getCachedMerchantsList: async () => [makeMerchant()],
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
    if (req === '@/server/rate') {
      return { ...realServerRate, ...defaultServerRate, ...stubs.serverRate };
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
    const isolated = require(routePath) as typeof merchantsRoute;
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

describe('Wave 170: /api/v1/rate/merchants cache guard, telemetry isolation, and 503 outages (DOS/Rate#5663)', () => {
  it('exports strictly OPTIONS and GET with zero exported helper functions', () => {
    assert.deepEqual(Object.keys(merchantsRoute).sort(), ['GET', 'OPTIONS']);
    assert.equal(typeof merchantsRoute.OPTIONS, 'function');
    assert.equal(typeof merchantsRoute.GET, 'function');
  });

  describe('1. nosniff and Cache-Control invariants across OPTIONS, 200, 400, 500, and 503', () => {
    it('enforces X-Content-Type-Options: nosniff on OPTIONS 204 without Cache-Control', async () => {
      const res = await merchantsRoute.OPTIONS();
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

      await withStubbedMerchantsRoute(
        { nextServer: { NextResponse: ImmutableOptionsResponse } },
        async (route) => {
          const res = await route.OPTIONS();
          assert.equal(res.status, 204);
          assert.equal(res.headers.get('access-control-allow-origin'), '*');
        }
      );
    });

    it('returns 200 with public CDN cache headers, nosniff, freshness, and public risk redaction', async () => {
      const receivedParams: unknown[] = [];
      await withStubbedMerchantsRoute(
        {
          serverRate: {
            getCachedMerchantsList: async (params: unknown) => {
              receivedParams.push(params);
              return [makeMerchant()];
            },
          },
        },
        async (route) => {
          const res = await route.GET(
            new NextRequest(
              `${BASE_URL}?platform=shopee&officialOnly=true&min_trust=75&sort=trust_desc&limit=20&q=Wave170`
            )
          );
          assert.equal(res.status, 200);
          assert.equal(res.headers.get('cache-control'), PUBLIC_CACHE_CONTROL);
          assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
          assert.equal(
            res.headers.get(DATA_FRESHNESS_HEADER),
            '2026-12-27T09:15:00.000Z'
          );
          assert.equal(res.headers.get('access-control-allow-origin'), '*');

          const body = (await res.json()) as {
            ok: boolean;
            count: number;
            data: Array<Record<string, unknown>>;
          };
          assert.equal(body.ok, true);
          assert.equal(body.count, 1);
          assert.equal(body.data.length, 1);
          assert.equal(body.data[0]?.dosafe_risk_score, null);
          assert.equal(body.data[0]?.review_risk_score, null);
          assert.equal(
            Object.hasOwn(body.data[0] ?? {}, 'dosafe_risk_known'),
            false
          );
          assert.equal(JSON.stringify(body).includes(`/${'10'}`), false);

          assert.deepEqual(receivedParams[0], {
            q: 'Wave170',
            platform: 'shopee',
            officialOnly: true,
            minTrust: 75,
            sort: 'trust_desc',
            limit: 20,
          });
        }
      );
    });

    it('preserves legitimate empty array results as 200 with public cache and nosniff', async () => {
      await withStubbedMerchantsRoute(
        {
          serverRate: {
            getCachedMerchantsList: async () => [],
          },
        },
        async (route) => {
          const res = await route.GET(
            new NextRequest(`${BASE_URL}?q=no-matching-store`)
          );
          assert.equal(res.status, 200);
          assert.equal(res.headers.get('cache-control'), PUBLIC_CACHE_CONTROL);
          assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
          assert.equal(
            res.headers.get(DATA_FRESHNESS_HEADER),
            DATA_FRESHNESS_UNKNOWN
          );
          const body = (await res.json()) as {
            ok: boolean;
            count: number;
            data: unknown[];
          };
          assert.deepEqual(body, { ok: true, count: 0, data: [] });
        }
      );
    });

    it('returns 400 with no-store and nosniff for unknown or unsafe platforms', async () => {
      await withStubbedMerchantsRoute({}, async (route) => {
        for (const badPlatform of [
          'unknown-mall',
          '__proto__',
          'constructor',
          'prototype',
        ]) {
          const res = await route.GET(
            new NextRequest(
              `${BASE_URL}?platform=${encodeURIComponent(badPlatform)}`
            )
          );
          assertErrorResponseInvariants(
            res,
            400,
            `bad platform ${badPlatform}`
          );
          const body = (await res.json()) as { ok: boolean; error: string };
          assert.equal(body.ok, false);
          assert.equal(body.error, 'Unknown platform');
        }
      });
    });
  });

  describe('2. CDN cache poisoning fail-closed on malformed upstream results', () => {
    it('fails closed with 500 no-store when getCachedMerchantsList returns non-array values', async () => {
      const malformedEnvelopes: Array<{ label: string; value: unknown }> = [
        { label: 'null', value: null },
        { label: 'undefined', value: undefined },
        { label: 'empty plain object', value: {} },
        { label: 'wrapped object envelope', value: { data: [makeMerchant()] } },
        { label: 'error object', value: { error: 'upstream degraded' } },
        { label: 'string', value: 'not-an-array' },
        { label: 'number', value: 42 },
        { label: 'boolean', value: true },
        { label: 'Map', value: new Map() },
        { label: 'array-like object', value: { length: 1, 0: makeMerchant() } },
        {
          label: 'revoked Proxy array',
          value: makeRevokedProxy([makeMerchant()]),
        },
      ];

      for (const testCase of malformedEnvelopes) {
        await withStubbedMerchantsRoute(
          {
            serverRate: {
              getCachedMerchantsList: async () => testCase.value,
            },
          },
          async (route) => {
            const res = await route.GET(new NextRequest(BASE_URL));
            assertErrorResponseInvariants(
              res,
              500,
              `malformed envelope (${testCase.label})`
            );
            const body = (await res.json()) as { ok: boolean; error: string };
            assert.equal(body.ok, false);
            assert.equal(body.error, 'Failed to fetch merchants list');
          }
        );
      }
    });

    it('fails closed with 500 no-store on subclassed arrays, unsafe own keys, or own toJSON arrays', async () => {
      class SubclassedArray extends Array<unknown> {}
      const subclassed = new SubclassedArray();
      subclassed.push(makeMerchant());

      const withOwnProto = [makeMerchant()];
      Object.defineProperty(withOwnProto, '__proto__', {
        value: { polluted: true },
        enumerable: false,
        configurable: true,
      });

      const withOwnToJson = [makeMerchant()];
      Object.defineProperty(withOwnToJson, 'toJSON', {
        value: () => ({ poisoned: true }),
        enumerable: false,
        configurable: true,
      });

      const nonEnumerableSlot: unknown[] = [];
      Object.defineProperty(nonEnumerableSlot, '0', {
        value: makeMerchant(),
        enumerable: false,
        configurable: true,
      });
      nonEnumerableSlot.length = 1;

      for (const [label, candidate] of [
        ['subclassed array', subclassed],
        ['array with own __proto__', withOwnProto],
        ['array with own toJSON', withOwnToJson],
        ['array with non-enumerable index', nonEnumerableSlot],
      ] as const) {
        await withStubbedMerchantsRoute(
          {
            serverRate: {
              getCachedMerchantsList: async () => candidate,
            },
          },
          async (route) => {
            const res = await route.GET(new NextRequest(BASE_URL));
            assertErrorResponseInvariants(res, 500, label);
          }
        );
      }
    });

    it('fails closed on sparse arrays without scanning prototype holes', async () => {
      const holeWatch = createHoleWatch();
      const sparse = new Array<unknown>(10_000_000);
      sparse[0] = makeMerchant();
      const tracked = holeWatch.track(sparse);

      await withStubbedMerchantsRoute(
        {
          serverRate: {
            getCachedMerchantsList: async () => tracked,
          },
        },
        async (route) => {
          const res = await route.GET(new NextRequest(BASE_URL));
          assertErrorResponseInvariants(res, 500, 'sparse merchants array');
        }
      );

      holeWatch.assertNoHoleScan();
    });

    it('fails closed with 500 no-store on corrupt array entries, throwing index getters, or own toJSON entries', async () => {
      const throwingIndexArray: unknown[] = [];
      Object.defineProperty(throwingIndexArray, '0', {
        enumerable: true,
        configurable: true,
        get() {
          throw new Error('slot explosion');
        },
      });
      throwingIndexArray.length = 1;

      const entryWithToJson = makeMerchant();
      Object.defineProperty(entryWithToJson, 'toJSON', {
        value: () => 'hijacked',
        enumerable: false,
        configurable: true,
      });

      const entryWithOwnProto = makeMerchant();
      Object.defineProperty(entryWithOwnProto, '__proto__', {
        value: { injected: true },
        enumerable: false,
        configurable: true,
      });

      const throwingOwnKeysProxy = new Proxy(makeMerchant(), {
        ownKeys() {
          throw new Error('ownKeys exploded');
        },
      });

      const corruptArrays: Array<{ label: string; value: unknown[] }> = [
        { label: 'null item', value: [null] },
        { label: 'string item', value: ['corrupt'] },
        { label: 'Date item', value: [new Date()] },
        { label: 'throwing index getter', value: throwingIndexArray },
        { label: 'entry with own toJSON', value: [entryWithToJson] },
        { label: 'entry with own __proto__', value: [entryWithOwnProto] },
        {
          label: 'ownKeys-throwing Proxy entry',
          value: [throwingOwnKeysProxy],
        },
      ];

      for (const testCase of corruptArrays) {
        await withStubbedMerchantsRoute(
          {
            serverRate: {
              getCachedMerchantsList: async () => testCase.value,
            },
          },
          async (route) => {
            const res = await route.GET(new NextRequest(BASE_URL));
            assertErrorResponseInvariants(res, 500, testCase.label);
          }
        );
      }
    });

    it('fails closed with 500 no-store when withPublicReviewRisk throws or returns a non-record', async () => {
      await withStubbedMerchantsRoute(
        {
          apiHandler: {
            withPublicReviewRisk: () => {
              throw new Error('risk sanitizer exploded');
            },
          },
        },
        async (route) => {
          const res = await route.GET(new NextRequest(BASE_URL));
          assertErrorResponseInvariants(res, 500, 'withPublicReviewRisk threw');
        }
      );

      await withStubbedMerchantsRoute(
        {
          apiHandler: {
            withPublicReviewRisk: () => null,
          },
        },
        async (route) => {
          const res = await route.GET(new NextRequest(BASE_URL));
          assertErrorResponseInvariants(
            res,
            500,
            'withPublicReviewRisk returned null'
          );
        }
      );
    });
  });

  describe('3. 503 Service Unavailable for Supabase / Rate data outages', () => {
    it('returns 503 with Cache-Control: no-store and nosniff on RateDataUnavailableError', async () => {
      const recorded: Array<Record<string, unknown>> = [];
      await withStubbedMerchantsRoute(
        {
          serverRate: {
            getCachedMerchantsList: async () => {
              throw new RateDataUnavailableError('merchants', {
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
          const body = (await res.json()) as { ok: boolean; error: string };
          assert.equal(body.ok, false);
          assert.equal(body.error, 'Merchants list is temporarily unavailable');
          assert.equal(body.error.includes('PGRST002'), false);
          assert.equal(recorded.length, 1);
          assert.equal(recorded[0]?.endpoint, '/api/v1/rate/merchants');
          assert.equal(recorded[0]?.outcome, 'error');
        }
      );
    });

    it('returns 503 for cross-realm RateDataUnavailableError shapes', async () => {
      await withStubbedMerchantsRoute(
        {
          serverRate: {
            getCachedMerchantsList: async () => {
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
        }
      );
    });

    it('falls back to 500 no-store when isRateDataUnavailableError throws', async () => {
      await withStubbedMerchantsRoute(
        {
          serverRate: {
            getCachedMerchantsList: async () => {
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
          const body = (await res.json()) as { ok: boolean; error: string };
          assert.equal(body.ok, false);
          assert.equal(body.error, 'Failed to fetch merchants list');
        }
      );
    });
  });

  describe('4. Outer GET wrapper telemetry and header isolation', () => {
    it('isolates throwing extractRequestUserAgent, classifyHttpOutcome, and recordPublicApiCallMetric', async () => {
      await withStubbedMerchantsRoute(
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
          const res = await route.GET(new NextRequest(BASE_URL));
          assert.equal(res.status, 200);
          assert.equal(res.headers.get('cache-control'), PUBLIC_CACHE_CONTROL);
          assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
          const body = (await res.json()) as { ok: boolean; count: number };
          assert.equal(body.ok, true);
          assert.equal(body.count, 1);
        }
      );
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

      await withStubbedMerchantsRoute(
        {
          nextServer: {
            NextResponse: StubNextResponse,
          },
        },
        async (route) => {
          const res = await route.GET(new NextRequest(BASE_URL));
          assert.equal(res.status, 200);
          const body = (await res.json()) as { ok: boolean; count: number };
          assert.equal(body.ok, true);
          assert.equal(body.count, 1);
        }
      );
    });

    it('isolates throwing Date.now in outer GET wrapper', async () => {
      const origNow = Date.now;
      const recorded: Array<Record<string, unknown>> = [];
      await withStubbedMerchantsRoute(
        {
          agentTelemetry: {
            recordPublicApiCallMetric: (input: Record<string, unknown>) => {
              recorded.push(input);
            },
          },
        },
        async (route) => {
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
        }
      );
    });
  });

  describe('5. Hardened extractSearchParams (prototype safety, try/catch, base URL, MAX_REQUEST_URL_LENGTH)', () => {
    it('ignores polluted Object.prototype.nextUrl, url, and searchParams on standard Request objects', async () => {
      const receivedParams: unknown[] = [];
      await withStubbedMerchantsRoute(
        {
          serverRate: {
            getCachedMerchantsList: async (params: unknown) => {
              receivedParams.push(params);
              return [makeMerchant()];
            },
          },
        },
        async (route) => {
          await withPollutedObjectProto(
            {
              nextUrl: {
                value: {
                  searchParams: new URLSearchParams('platform=poisoned-mall'),
                },
                configurable: true,
                writable: true,
                enumerable: false,
              },
              searchParams: {
                value: new URLSearchParams('platform=poisoned-mall'),
                configurable: true,
                writable: true,
                enumerable: false,
              },
            },
            async () => {
              const res = await route.GET(
                new Request(`${BASE_URL}?platform=shopee&limit=10`)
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
                value: `${BASE_URL}?platform=poisoned-mall`,
                configurable: true,
                writable: true,
                enumerable: false,
              },
            },
            async () => {
              const stdRes = await route.GET(
                new Request(`${BASE_URL}?platform=lazada&limit=7`)
              );
              assert.equal(stdRes.status, 200);

              const bareRes = await route.GET({} as unknown as Request);
              assert.equal(bareRes.status, 200);
            }
          );
        }
      );

      assert.equal(receivedParams.length, 3);
      assert.equal(
        (receivedParams[0] as { platform?: string }).platform,
        'shopee'
      );
      assert.equal(
        (receivedParams[1] as { platform?: string }).platform,
        'lazada'
      );
      assert.equal(
        (receivedParams[2] as { platform?: string }).platform,
        undefined
      );
    });

    it('parses relative request.url with safe base URL and falls back when nextUrl.searchParams throws', async () => {
      const receivedParams: unknown[] = [];
      await withStubbedMerchantsRoute(
        {
          serverRate: {
            getCachedMerchantsList: async (params: unknown) => {
              receivedParams.push(params);
              return [makeMerchant()];
            },
          },
        },
        async (route) => {
          const relRes = await route.GET({
            url: '/api/v1/rate/merchants?platform=tiki&official=1&minTrust=82&sort=followers_desc&limit=12',
            headers: new Headers(),
          } as unknown as Request);
          assert.equal(relRes.status, 200);
          assert.equal(relRes.headers.get('x-content-type-options'), 'nosniff');

          const fallbackRes = await route.GET({
            nextUrl: {
              get searchParams() {
                throw new Error('searchParams exploded');
              },
            },
            url: '/api/v1/rate/merchants?platform=shopee&limit=5',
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
        q: undefined,
        platform: 'tiki',
        officialOnly: true,
        minTrust: 82,
        sort: 'followers_desc',
        limit: 12,
      });
      assert.deepEqual(receivedParams[1], {
        q: undefined,
        platform: 'shopee',
        officialOnly: false,
        minTrust: undefined,
        sort: undefined,
        limit: 5,
      });
    });

    it('returns 400 no-store when URL exceeds MAX_REQUEST_URL_LENGTH, is malformed, or has excessive query params', async () => {
      await withStubbedMerchantsRoute({}, async (route) => {
        const oversizedSuffix = 'a'.repeat(8_200);
        const oversizedNextRes = await route.GET(
          new NextRequest(`${BASE_URL}?q=${oversizedSuffix}`)
        );
        assertErrorResponseInvariants(
          oversizedNextRes,
          400,
          'oversized NextRequest URL'
        );

        const oversizedStdRes = await route.GET(
          new Request(`${BASE_URL}?q=${oversizedSuffix}`)
        );
        assertErrorResponseInvariants(
          oversizedStdRes,
          400,
          'oversized Request URL'
        );

        const malformedUrlRes = await route.GET({
          url: 'http://[::1',
          headers: new Headers(),
        } as unknown as Request);
        assertErrorResponseInvariants(
          malformedUrlRes,
          400,
          'malformed request.url'
        );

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
      });
    });

    it('returns 500 no-store for throwing nextUrl/url getters and revoked Proxy requests', async () => {
      await withStubbedMerchantsRoute({}, async (route) => {
        const throwingNextUrlReq = new NextRequest(BASE_URL);
        Object.defineProperty(throwingNextUrlReq, 'nextUrl', {
          get() {
            throw new Error('nextUrl getter failed');
          },
        });
        const nextUrlErrRes = await route.GET(throwingNextUrlReq);
        assertErrorResponseInvariants(
          nextUrlErrRes,
          500,
          'throwing nextUrl getter'
        );

        const throwingUrlReq = {};
        Object.defineProperty(throwingUrlReq, 'url', {
          get() {
            throw new Error('url getter failed');
          },
        });
        const urlErrRes = await route.GET(throwingUrlReq as unknown as Request);
        assertErrorResponseInvariants(urlErrRes, 500, 'throwing url getter');

        const revokedRes = await route.GET(
          makeRevokedProxy({}) as unknown as NextRequest
        );
        assertErrorResponseInvariants(revokedRes, 500, 'revoked Proxy request');
      });
    });
  });

  describe('6. Guarded extractRecordsFreshness and cyclic/surrogate payload sanitization', () => {
    it('guards extractRecordsFreshness against throwing getters on merchant records', async () => {
      const merchantWithThrowingGetter = makeMerchant();
      delete merchantWithThrowingGetter.updated_at;
      Object.defineProperty(merchantWithThrowingGetter, 'updated_at', {
        enumerable: true,
        configurable: true,
        get() {
          throw new Error('updated_at getter exploded');
        },
      });

      await withStubbedMerchantsRoute(
        {
          serverRate: {
            getCachedMerchantsList: async () => [merchantWithThrowingGetter],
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
          const body = (await res.json()) as { ok: boolean; count: number };
          assert.equal(body.ok, true);
          assert.equal(body.count, 1);
        }
      );
    });

    it('falls back to unknown when extractRecordsFreshness throws or returns CRLF/invalid header strings', async () => {
      await withStubbedMerchantsRoute(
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
        '2026-12-27T09:00:00.000Z\r\nX-Injected: evil',
        '2026-12-27T09:00:00.000Z\nSet-Cookie: sid=1',
        '2026-12-27\u0000T09:00:00.000Z',
        '   ',
        '',
        '2026-12-27\uD800Z',
        'non-ascii-\u00E9',
        'a'.repeat(300),
        null,
        12345,
      ];

      for (const badFreshness of invalidFreshnessValues) {
        await withStubbedMerchantsRoute(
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

    it('handles cyclic nested metadata, -0, non-finite numbers, and lone surrogates safely', async () => {
      const nested: Record<string, unknown> = {
        label: 'Meta\uD800Value',
        negZero: -0,
        infinite: Number.POSITIVE_INFINITY,
      };
      nested.self = nested;

      const cyclicMerchant = makeMerchant({
        name: 'Safe\uDC00Store',
        metadata: nested,
      });

      await withStubbedMerchantsRoute(
        {
          serverRate: {
            getCachedMerchantsList: async () => [cyclicMerchant],
          },
        },
        async (route) => {
          const res = await route.GET(new NextRequest(BASE_URL));
          assert.equal(res.status, 200);
          assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
          const rawText = await res.text();
          assert.equal(HAS_LONE_SURROGATE_RE.test(rawText), false);
          assert.equal(rawText.includes(`/${'10'}`), false);
          const body = JSON.parse(rawText) as {
            ok: boolean;
            count: number;
            data: Array<{
              metadata: { negZero: number; infinite: null; self?: unknown };
            }>;
          };
          assert.equal(body.ok, true);
          assert.equal(body.count, 1);
          assert.equal(Object.is(body.data[0]?.metadata.negZero, -0), false);
          assert.equal(body.data[0]?.metadata.infinite, null);
          assert.equal(body.data[0]?.metadata.self, undefined);
        }
      );
    });
  });
});
