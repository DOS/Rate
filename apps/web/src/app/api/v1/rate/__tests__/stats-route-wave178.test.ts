import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import Module from 'node:module';
import { dirname, join } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { NextRequest, NextResponse } from 'next/server';
import { HAS_LONE_SURROGATE_RE } from '@/lib/client-guards';
import { createHoleWatch } from '@/lib/__tests__/sparse-guard';
import {
  EMPTY_RATE_PLATFORM_STATS,
  RateDataUnavailableError,
  type RatePlatformStats,
} from '@/lib/rate-api';
import * as statsRoute from '../stats/route';

const BASE_URL = 'https://rate.vn/api/v1/rate/stats';
const PUBLIC_CACHE_CONTROL = 'public, s-maxage=60, stale-while-revalidate=300';

const EXPECTED_DISPLAY_NAMES = {
  vi: 'Dien thoai Apple iPhone 16 Pro 256GB',
  en: 'Apple iPhone 16 Pro 256GB Smartphone',
} as const;

function makeBaseStats(
  overrides: Record<string, unknown> = {}
): RatePlatformStats {
  return {
    ...EMPTY_RATE_PLATFORM_STATS,
    masterProductsCount: 42,
    listingsCount: 120,
    merchantsCount: 15,
    totalReviewsCount: 300,
    recentReviewsSample: [
      {
        id: 'rev-wave178-1',
        author_name: 'Minh',
        rating_star: 5,
        comment: 'Solid battery life and fast charging.',
        variation: null,
        created_at: '2026-12-01T10:00:00.000Z',
        reviewer_type: 'user',
        upvotes: 3,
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
        productTitle: 'Apple iPhone 16 Pro 256GB Chinh Hang',
        productDisplayNames: EXPECTED_DISPLAY_NAMES,
        masterSlug: 'apple-iphone-16-pro-256gb',
        masterId: 'mp-1',
        masterRouteHref: '/smartphones/apple-iphone-16-pro-256gb',
      },
    ] as unknown as RatePlatformStats['recentReviewsSample'],
    ...overrides,
  } as RatePlatformStats;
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
    res.headers.get('access-control-allow-origin'),
    '*',
    `${label}: expected Access-Control-Allow-Origin: *`
  );
}

interface StatsRouteStubs {
  serverRate?: Record<string, unknown>;
  apiHandler?: Record<string, unknown>;
  isrGuards?: Record<string, unknown>;
  rateApi?: Record<string, unknown>;
  nextServer?: Record<string, unknown>;
}

async function withStubbedStatsRoute(
  stubs: StatsRouteStubs,
  fn: (route: typeof statsRoute) => Promise<void>
): Promise<void> {
  const routePath = require.resolve('../stats/route');
  const realServerRate = require('@/server/rate') as Record<string, unknown>;
  const realApiHandler = require('@/server/rate/api-handler') as Record<
    string,
    unknown
  >;
  const realIsrGuards = require('@/lib/isr-guards') as Record<string, unknown>;
  const realRateApi = require('@/lib/rate-api') as Record<string, unknown>;
  const realNextServer = require('next/server') as Record<string, unknown>;

  const defaultServerRate = {
    getCachedRatePlatformStats: async () => makeBaseStats(),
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
    if (req === '@/lib/isr-guards' && stubs.isrGuards) {
      return { ...realIsrGuards, ...stubs.isrGuards };
    }
    if (req === '@/lib/rate-api' && stubs.rateApi) {
      return { ...realRateApi, ...stubs.rateApi };
    }
    if (req === 'next/server' && stubs.nextServer) {
      return { ...realNextServer, ...stubs.nextServer };
    }
    return origLoad.call(this, req, parent, isMain);
  };

  try {
    const isolated = require(routePath) as typeof statsRoute;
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

describe('Wave 178: /api/v1/rate/stats 503 outages, URL bounds, nosniff, and cycle-safe null-proto hardening (DOS/Rate#5770)', () => {
  it('preserves strict Next.js App Router export surface (GET and OPTIONS only)', () => {
    assert.deepEqual(Object.keys(statsRoute).sort(), ['GET', 'OPTIONS']);
  });

  describe('1. X-Content-Type-Options: nosniff and Cache-Control across OPTIONS, 200, 400, 500, and 503', () => {
    it('enforces nosniff on OPTIONS 204 without Cache-Control or ERROR_HEADERS references', async () => {
      const routeFile = join(
        dirname(fileURLToPath(import.meta.url)),
        '..',
        'stats',
        'route.ts'
      );
      const src = readFileSync(routeFile, 'utf8');
      const optionsStart = src.indexOf('export async function OPTIONS(');
      const getStart = src.indexOf('export async function GET(');
      assert.ok(optionsStart !== -1 && getStart > optionsStart);
      const optionsSrc = src.slice(optionsStart, getStart);
      assert.equal(optionsSrc.includes('ERROR_HEADERS'), false);
      assert.equal(optionsSrc.includes('Cache-Control'), false);

      const res = await statsRoute.OPTIONS();
      assert.equal(res.status, 204);
      assert.equal(res.headers.get('access-control-allow-origin'), '*');
      assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
      assert.equal(res.headers.get('cache-control'), null);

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

      await withStubbedStatsRoute(
        { nextServer: { NextResponse: ImmutableOptionsResponse } },
        async (route) => {
          const immutableRes = await route.OPTIONS();
          assert.equal(immutableRes.status, 204);
          assert.equal(
            immutableRes.headers.get('x-content-type-options'),
            'nosniff'
          );
          assert.equal(immutableRes.headers.get('cache-control'), null);
        }
      );

      await withStubbedStatsRoute(
        {
          apiHandler: {
            PUBLIC_API_CORS_HEADERS: {
              'Access-Control-Allow-Origin': '*',
              'x-content-type-options': 'sniff',
            },
          },
        },
        async (route) => {
          const optRes = await route.OPTIONS();
          assert.equal(optRes.status, 204);
          assert.equal(optRes.headers.get('x-content-type-options'), 'nosniff');
          assert.equal(optRes.headers.get('cache-control'), null);
        }
      );
    });

    it('emits public Cache-Control and nosniff on 200 with localized product_display_name', async () => {
      await withStubbedStatsRoute({}, async (route) => {
        const res = await route.GET(new Request(`${BASE_URL}?locale=en`));
        assert.equal(res.status, 200);
        assert.equal(res.headers.get('cache-control'), PUBLIC_CACHE_CONTROL);
        assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
        assert.equal(res.headers.get('access-control-allow-origin'), '*');

        const rawText = await res.text();
        assert.equal(HAS_LONE_SURROGATE_RE.test(rawText), false);
        assert.equal(/\b\d+(?:\.\d+)?\/10\b/.test(rawText), false);

        const body = JSON.parse(rawText) as {
          ok: boolean;
          data: {
            masterProductsCount: number;
            recentReviewsSample: Array<{ product_display_name: string }>;
          };
        };
        assert.equal(body.ok, true);
        assert.equal(body.data.masterProductsCount, 42);
        assert.equal(
          body.data.recentReviewsSample[0]?.product_display_name,
          EXPECTED_DISPLAY_NAMES.en
        );
      });
    });
  });

  describe('2. Upstream RateDataUnavailableError outage handling (HTTP 503) and 500 contracts', () => {
    it('maps RateDataUnavailableError and cross-realm outage errors to 503 SERVICE_UNAVAILABLE with null-proto body', async () => {
      const outageCases: Array<[string, () => Promise<never>]> = [
        [
          'RateDataUnavailableError instance',
          async () => {
            throw new RateDataUnavailableError('platform_stats', {
              message: 'PGRST002 schema cache unavailable',
            });
          },
        ],
        [
          'cross-realm plain RateDataUnavailableError object',
          async () => {
            throw {
              name: 'RateDataUnavailableError',
              message: 'relation "rate.master_products" unavailable',
            };
          },
        ],
      ];

      for (const [label, loader] of outageCases) {
        const capturedBodies: unknown[] = [];
        class CapturingNextResponse extends NextResponse {
          static override json<JsonBody>(
            body: JsonBody,
            init?: ResponseInit
          ): NextResponse<JsonBody> {
            capturedBodies.push(body);
            return NextResponse.json(body, init);
          }
        }

        await withStubbedStatsRoute(
          {
            serverRate: { getCachedRatePlatformStats: loader },
            nextServer: { NextResponse: CapturingNextResponse },
          },
          async (route) => {
            const res = await route.GET(new Request(BASE_URL));
            assertErrorResponseInvariants(res, 503, label);
            assert.equal(capturedBodies.length, 1);
            assert.equal(Object.getPrototypeOf(capturedBodies[0]), null);
            const body = (await res.json()) as {
              ok: boolean;
              error: string;
              code: string;
            };
            assert.deepEqual(body, {
              ok: false,
              error: 'Platform stats are temporarily unavailable',
              code: 'SERVICE_UNAVAILABLE',
            });
            assert.equal(/PGRST|relation|schema/i.test(body.error), false);
          }
        );
      }
    });

    it('keeps non-outage errors, throwing outage guards, and throwing nextUrl getters at 500 with no-store and nosniff', async () => {
      const origError = console.error;
      console.error = () => undefined;
      try {
        await withStubbedStatsRoute(
          {
            serverRate: {
              getCachedRatePlatformStats: async () => {
                throw new Error('PGRST999 unexpected query failure');
              },
            },
          },
          async (route) => {
            const res = await route.GET(new Request(BASE_URL));
            assertErrorResponseInvariants(res, 500, 'generic 500');
            assert.deepEqual(await res.json(), {
              ok: false,
              error: 'Failed to fetch platform stats',
              code: 'INTERNAL_ERROR',
            });
          }
        );

        await withStubbedStatsRoute(
          {
            serverRate: {
              getCachedRatePlatformStats: async () => {
                throw new RateDataUnavailableError('db', { message: 'boom' });
              },
            },
            isrGuards: {
              isRateDataUnavailableError: () => {
                throw new Error('outage guard exploded');
              },
            },
          },
          async (route) => {
            const res = await route.GET(new Request(BASE_URL));
            assertErrorResponseInvariants(res, 500, 'throwing outage guard');
            assert.deepEqual(await res.json(), {
              ok: false,
              error: 'Failed to fetch platform stats',
              code: 'INTERNAL_ERROR',
            });
          }
        );

        await withStubbedStatsRoute({}, async (route) => {
          const throwingNextUrlReq = Object.defineProperty({}, 'nextUrl', {
            enumerable: true,
            get() {
              throw new Error('simulated nextUrl getter failure');
            },
          }) as unknown as Request;
          const res = await route.GET(throwingNextUrlReq);
          assertErrorResponseInvariants(res, 500, 'throwing nextUrl getter');
          assert.deepEqual(await res.json(), {
            ok: false,
            error: 'Failed to fetch platform stats',
            code: 'INTERNAL_ERROR',
          });
        });
      } finally {
        console.error = origError;
      }
    });
  });

  describe('3. Bounded URL and query validation (400 INVALID_QUERY), locale bounds, and prototype/Proxy isolation', () => {
    it('supports 0-arg GET(), relative /api/... URLs, and bounds oversized locale via sliceUtf16Safe', async () => {
      await withStubbedStatsRoute({}, async (route) => {
        const resNoArg = await route.GET();
        assert.equal(resNoArg.status, 200);
        assert.equal(resNoArg.headers.get('x-content-type-options'), 'nosniff');
        const noArgBody = (await resNoArg.json()) as {
          ok: boolean;
          data: {
            recentReviewsSample: Array<{ product_display_name: string }>;
          };
        };
        assert.equal(
          noArgBody.data.recentReviewsSample[0]?.product_display_name,
          EXPECTED_DISPLAY_NAMES.vi
        );

        const resRelEn = await route.GET({
          url: '/api/v1/rate/stats?locale=en-US',
        } as unknown as Request);
        assert.equal(resRelEn.status, 200);
        assert.equal(resRelEn.headers.get('x-content-type-options'), 'nosniff');
        const relEnBody = (await resRelEn.json()) as {
          data: {
            recentReviewsSample: Array<{ product_display_name: string }>;
          };
        };
        assert.equal(
          relEnBody.data.recentReviewsSample[0]?.product_display_name,
          EXPECTED_DISPLAY_NAMES.en
        );

        // Surrogate pair straddling index 64 must not produce a lone surrogate
        // or throw when encoded.
        const longLocale = `${'a'.repeat(63)}\u{1F600}extra-tail`;
        const resLongLocale = await route.GET({
          nextUrl: {
            href: `${BASE_URL}?locale=${encodeURIComponent(longLocale)}`,
            searchParams: new URLSearchParams([['locale', longLocale]]),
          },
        } as unknown as Request);
        assert.equal(resLongLocale.status, 200);
        assert.equal(
          resLongLocale.headers.get('x-content-type-options'),
          'nosniff'
        );
        const longLocaleBody = (await resLongLocale.json()) as {
          ok: boolean;
          data: {
            recentReviewsSample: Array<{ product_display_name: string }>;
          };
        };
        assert.equal(longLocaleBody.ok, true);
        assert.equal(
          longLocaleBody.data.recentReviewsSample[0]?.product_display_name,
          EXPECTED_DISPLAY_NAMES.vi
        );

        // Surrogate pair straddling index 64 on a valid 'en' prefix still resolves 'en'.
        const longEnLocale = `en-${'a'.repeat(60)}\u{1F600}extra-tail`;
        const resLongEnLocale = await route.GET({
          nextUrl: {
            href: `${BASE_URL}?locale=${encodeURIComponent(longEnLocale)}`,
            searchParams: new URLSearchParams([['locale', longEnLocale]]),
          },
        } as unknown as Request);
        assert.equal(resLongEnLocale.status, 200);
        const longEnBody = (await resLongEnLocale.json()) as {
          ok: boolean;
          data: {
            recentReviewsSample: Array<{ product_display_name: string }>;
          };
        };
        assert.equal(longEnBody.ok, true);
        assert.equal(
          longEnBody.data.recentReviewsSample[0]?.product_display_name,
          EXPECTED_DISPLAY_NAMES.en
        );
      });
    });

    it('accepts exact 64 params and 8192-char URL, and rejects 65 params or 8193-char URL with 400 INVALID_QUERY and null-proto body', async () => {
      let loaderCalls = 0;
      const capturedBodies: unknown[] = [];

      class CapturingNextResponse extends NextResponse {
        static override json<JsonBody>(
          body: JsonBody,
          init?: ResponseInit
        ): NextResponse<JsonBody> {
          capturedBodies.push(body);
          return NextResponse.json(body, init);
        }
      }

      await withStubbedStatsRoute(
        {
          serverRate: {
            getCachedRatePlatformStats: async () => {
              loaderCalls += 1;
              return makeBaseStats();
            },
          },
          nextServer: { NextResponse: CapturingNextResponse },
        },
        async (route) => {
          const params64 = Array.from({ length: 64 }, (_, i) => `k${i}=1`).join(
            '&'
          );
          const res64 = await route.GET(
            new NextRequest(`${BASE_URL}?${params64}`)
          );
          assert.equal(res64.status, 200);
          assert.equal(loaderCalls, 1);

          const prefix = `${BASE_URL}?p=`;
          const exactUrl = prefix + 'a'.repeat(8192 - prefix.length);
          assert.equal(exactUrl.length, 8192);
          const res8192 = await route.GET({
            url: exactUrl,
          } as unknown as Request);
          assert.equal(res8192.status, 200);
          assert.equal(loaderCalls, 2);

          capturedBodies.length = 0;
          const params65 = Array.from({ length: 65 }, (_, i) => `k${i}=1`).join(
            '&'
          );
          const overUrl = `${exactUrl}a`;
          assert.equal(overUrl.length, 8193);

          const invalidRequests: Array<[string, Request]> = [
            [
              '65 params on NextRequest',
              new NextRequest(`${BASE_URL}?${params65}`),
            ],
            [
              '65 params on request.url',
              { url: `${BASE_URL}?${params65}` } as unknown as Request,
            ],
            [
              '65 params on nextUrl.href only',
              {
                nextUrl: { href: `${BASE_URL}?${params65}` },
              } as unknown as Request,
            ],
            ['8193-char request.url', { url: overUrl } as unknown as Request],
            ['8193-char NextRequest', new NextRequest(overUrl)],
            [
              '8193-char nextUrl.href',
              {
                nextUrl: {
                  href: overUrl,
                  searchParams: new URLSearchParams('locale=en'),
                },
              } as unknown as Request,
            ],
            [
              '65 params on nextUrl.href with valid nextUrl.searchParams',
              {
                nextUrl: {
                  href: `${BASE_URL}?${params65}`,
                  searchParams: new URLSearchParams('locale=en'),
                },
              } as unknown as Request,
            ],
            [
              'valid nextUrl paired with protocol-relative request.url',
              {
                nextUrl: {
                  href: `${BASE_URL}?locale=en`,
                  searchParams: new URLSearchParams('locale=en'),
                },
                url: '//evil.example/api/v1/rate/stats',
              } as unknown as Request,
            ],
            [
              'valid nextUrl paired with 8193-char request.url',
              {
                nextUrl: {
                  href: `${BASE_URL}?locale=en`,
                  searchParams: new URLSearchParams('locale=en'),
                },
                url: overUrl,
              } as unknown as Request,
            ],
            [
              'valid nextUrl paired with 65-param request.url',
              {
                nextUrl: {
                  href: `${BASE_URL}?locale=en`,
                  searchParams: new URLSearchParams('locale=en'),
                },
                url: `${BASE_URL}?${params65}`,
              } as unknown as Request,
            ],
          ];

          for (const [label, req] of invalidRequests) {
            const prevCount = capturedBodies.length;
            const res = await route.GET(req);
            assertErrorResponseInvariants(res, 400, label);
            assert.equal(capturedBodies.length, prevCount + 1);
            assert.equal(
              Object.getPrototypeOf(capturedBodies[capturedBodies.length - 1]),
              null
            );
            assert.deepEqual(await res.json(), {
              ok: false,
              error: 'Invalid request query',
              code: 'INVALID_QUERY',
            });
          }

          assert.equal(
            loaderCalls,
            2,
            'rejected 400 requests must never invoke getCachedRatePlatformStats'
          );
        }
      );
    });

    it('rejects protocol-relative, malformed, non-HTTP, control-char, and lone-surrogate URLs with 400 INVALID_QUERY', async () => {
      const badUrls: Array<[string, unknown]> = [
        ['protocol-relative //', '//evil.example/api/v1/rate/stats'],
        [
          'leading space protocol-relative',
          ' //evil.example/api/v1/rate/stats',
        ],
        [
          'backslash protocol-relative /\\',
          '/\\evil.example/api/v1/rate/stats',
        ],
        ['leading backslash \\', '\\evil.example/api/v1/rate/stats'],
        ['malformed bare string', 'not-a-valid-url'],
        ['empty string', ''],
        ['whitespace only', '   '],
        ['non-string url', 12345],
        ['javascript scheme', 'javascript:alert(1)'],
        ['file scheme', 'file:///etc/passwd'],
        ['control char CR/LF', `${BASE_URL}?locale=en\r\nX-Inject: 1`],
        ['NUL byte', `${BASE_URL}?locale=en\u0000`],
        ['lone high surrogate', `${BASE_URL}?locale=en\uD800`],
        ['lone low surrogate', `${BASE_URL}?locale=en\uDC00`],
      ];

      let loaderCalls = 0;
      await withStubbedStatsRoute(
        {
          serverRate: {
            getCachedRatePlatformStats: async () => {
              loaderCalls += 1;
              return makeBaseStats();
            },
          },
        },
        async (route) => {
          for (const [label, badUrl] of badUrls) {
            const res = await route.GET({
              url: badUrl,
            } as unknown as Request);
            assertErrorResponseInvariants(res, 400, label);
            assert.deepEqual(await res.json(), {
              ok: false,
              error: 'Invalid request query',
              code: 'INVALID_QUERY',
            });
          }
          assert.equal(loaderCalls, 0);
        }
      );
    });

    it('ignores polluted Object.prototype properties on request/nextUrl and falls back to vi on revoked Proxy request', async () => {
      await withStubbedStatsRoute({}, async (route) => {
        await withPollutedObjectProto(
          {
            nextUrl: {
              value: {
                href: '//evil.example/polluted',
                searchParams: new URLSearchParams('locale=en'),
              },
              writable: true,
              enumerable: true,
              configurable: true,
            },
            url: {
              value: '//evil.example/polluted-url',
              writable: true,
              enumerable: true,
              configurable: true,
            },
            searchParams: {
              value: new URLSearchParams('locale=en'),
              writable: true,
              enumerable: true,
              configurable: true,
            },
            href: {
              value: '//evil.example/polluted-href',
              writable: true,
              enumerable: true,
              configurable: true,
            },
          },
          async () => {
            const emptyReqRes = await route.GET({} as unknown as Request);
            assert.equal(emptyReqRes.status, 200);
            assert.equal(
              emptyReqRes.headers.get('x-content-type-options'),
              'nosniff'
            );
            const emptyBody = (await emptyReqRes.json()) as {
              data: {
                recentReviewsSample: Array<{ product_display_name: string }>;
              };
            };
            assert.equal(
              emptyBody.data.recentReviewsSample[0]?.product_display_name,
              EXPECTED_DISPLAY_NAMES.vi
            );

            const emptyNextUrlRes = await route.GET({
              nextUrl: {},
              url: '/api/v1/rate/stats?locale=en',
            } as unknown as Request);
            assert.equal(emptyNextUrlRes.status, 200);
            const nextUrlBody = (await emptyNextUrlRes.json()) as {
              data: {
                recentReviewsSample: Array<{ product_display_name: string }>;
              };
            };
            assert.equal(
              nextUrlBody.data.recentReviewsSample[0]?.product_display_name,
              EXPECTED_DISPLAY_NAMES.en
            );
          }
        );

        const revokedReq = makeRevokedProxy(
          new NextRequest(`${BASE_URL}?locale=en`)
        );
        const revokedRes = await route.GET(revokedReq);
        assert.equal(revokedRes.status, 200);
        assert.equal(
          revokedRes.headers.get('x-content-type-options'),
          'nosniff'
        );
        const revokedBody = (await revokedRes.json()) as {
          ok: boolean;
          data: {
            recentReviewsSample: Array<{ product_display_name: string }>;
          };
        };
        assert.equal(revokedBody.ok, true);
        assert.equal(
          revokedBody.data.recentReviewsSample[0]?.product_display_name,
          EXPECTED_DISPLAY_NAMES.vi
        );
      });
    });
  });

  describe('4. Cycle-safe sanitization, DAG preservation, sparse array safety, and null-prototype payload objects', () => {
    it('breaks cycles, preserves shared non-cyclic DAG references, sanitizes hostile values, and emits null-prototype records', async () => {
      const capturedBodies: unknown[] = [];

      class CapturingNextResponse extends NextResponse {
        static override json<JsonBody>(
          body: JsonBody,
          init?: ResponseInit
        ): NextResponse<JsonBody> {
          capturedBodies.push(body);
          return NextResponse.json(body, init);
        }
      }

      // Shared non-cyclic DAG node reused across top-level fields and reviews
      const sharedDagMeta = {
        badge: 'verified\uD800',
        weight: -0,
        badNum: Number.NaN,
      };

      // Nested > 8 depth object
      let deepNode: Record<string, unknown> = { leaf: 'too-deep' };
      for (let i = 0; i < 12; i += 1) {
        deepNode = { nested: deepNode };
      }

      // Cyclic object and cyclic array
      const cyclicObj: Record<string, unknown> = { label: 'cycle\uD800root' };
      cyclicObj.self = cyclicObj;

      const cyclicArr: unknown[] = ['item\uDC00'];
      cyclicArr.push(cyclicArr);

      // Over-cap keys object (> 128 keys)
      const manyKeys: Record<string, unknown> = {};
      for (let i = 0; i < 200; i += 1) {
        manyKeys[`k${i}`] = i;
      }

      // Sparse array with hole watch
      const watch = createHoleWatch();
      const sparseReviews = new Array<unknown>(1_000_000);

      const hostileReviewA: Record<string, unknown> = {
        id: 'rev-dag-1',
        author_name: 'Buyer\uD800 One',
        rating_star: 5,
        comment: 'Great\uDC00 build quality',
        productTitle: 'Phone\uD800 Alpha',
        productDisplayNames: {
          vi: 'Dien thoai\uD800 Alpha VI',
          en: 'Phone\uDC00 Alpha EN',
        },
        sharedMeta: sharedDagMeta,
        Constructor: 'drop-review-constructor',
        zeroCount: -0,
        infCount: Number.POSITIVE_INFINITY,
      };
      hostileReviewA.self = hostileReviewA;

      const hostileReviewB: Record<string, unknown> = {
        id: 'rev-dag-2',
        author_name: 'Buyer Two',
        rating_star: 4,
        comment: 'Nice display',
        productTitle: 'Phone Beta',
        sharedMeta: sharedDagMeta,
      };

      sparseReviews[0] = hostileReviewA;
      sparseReviews[999_999] = hostileReviewB;
      const trackedReviews = watch.track(sparseReviews);

      const hostileStats = makeBaseStats({
        masterProductsCount: -0,
        listingsCount: Number.NaN,
        merchantsCount: Number.NEGATIVE_INFINITY,
        dagFirst: sharedDagMeta,
        dagSecond: sharedDagMeta,
        deep: deepNode,
        cyclicObj,
        cyclicArr,
        manyKeys,
        Constructor: 'polluted-upper',
        PROTOTYPE: 'polluted-proto',
        'bad\uD800Key': 'val\uDC00',
        recentReviewsSample: trackedReviews,
      }) as unknown as Record<string, unknown>;

      Object.defineProperty(hostileStats, '__proto__', {
        value: { polluted: true },
        enumerable: true,
        configurable: true,
        writable: true,
      });
      Object.defineProperty(hostileStats, 'throwingProp', {
        enumerable: true,
        configurable: true,
        get() {
          throw new Error('throwing stats getter');
        },
      });
      // Root self-cycle and review back-reference to root and reviews array
      hostileStats.self = hostileStats;
      hostileReviewA.rootRef = hostileStats;
      hostileReviewA.listRef = trackedReviews;

      await withStubbedStatsRoute(
        {
          serverRate: { getCachedRatePlatformStats: async () => hostileStats },
          nextServer: { NextResponse: CapturingNextResponse },
        },
        async (route) => {
          const res = await route.GET(new Request(`${BASE_URL}?locale=en`));
          assert.equal(res.status, 200);
          assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
          watch.assertNoHoleScan();

          const rawText = await res.text();
          assert.equal(
            HAS_LONE_SURROGATE_RE.test(rawText),
            false,
            'serialized response must contain zero lone UTF-16 surrogates'
          );

          assert.equal(capturedBodies.length, 1);
          const captured = capturedBodies[0] as Record<string, unknown>;
          assert.equal(Object.getPrototypeOf(captured), null);

          const capturedData = captured.data as Record<string, unknown>;
          assert.equal(Object.getPrototypeOf(capturedData), null);

          // Numbers normalized & unsafe keys / root self-cycle stripped
          assert.equal(Object.is(capturedData.masterProductsCount, 0), true);
          assert.equal(capturedData.listingsCount, null);
          assert.equal(capturedData.merchantsCount, null);
          assert.equal(Object.hasOwn(capturedData, '__proto__'), false);
          assert.equal(Object.hasOwn(capturedData, 'Constructor'), false);
          assert.equal(Object.hasOwn(capturedData, 'PROTOTYPE'), false);
          assert.equal(Object.hasOwn(capturedData, 'self'), false);
          assert.equal(Object.hasOwn(capturedData, 'throwingProp'), false);
          assert.equal(capturedData.badKey, 'val');

          // Shared non-cyclic DAG references preserved in both top-level keys
          const dagFirst = capturedData.dagFirst as Record<string, unknown>;
          const dagSecond = capturedData.dagSecond as Record<string, unknown>;
          assert.equal(Object.getPrototypeOf(dagFirst), null);
          assert.equal(Object.getPrototypeOf(dagSecond), null);
          assert.equal(dagFirst.badge, 'verified');
          assert.equal(Object.is(dagFirst.weight, 0), true);
          assert.equal(dagFirst.badNum, null);
          assert.equal(dagSecond.badge, 'verified');
          assert.equal(Object.is(dagSecond.weight, 0), true);
          assert.equal(dagSecond.badNum, null);

          // Cycles broken cleanly
          const capturedCyclicObj = capturedData.cyclicObj as Record<
            string,
            unknown
          >;
          assert.equal(Object.getPrototypeOf(capturedCyclicObj), null);
          assert.equal(capturedCyclicObj.label, 'cycleroot');
          assert.equal(Object.hasOwn(capturedCyclicObj, 'self'), false);

          const capturedCyclicArr = capturedData.cyclicArr as unknown[];
          assert.deepEqual(capturedCyclicArr, ['item']);

          // Key cap enforced (<= 128)
          const capturedManyKeys = capturedData.manyKeys as Record<
            string,
            unknown
          >;
          assert.equal(Object.getPrototypeOf(capturedManyKeys), null);
          assert.ok(Object.keys(capturedManyKeys).length <= 128);

          // Depth cap enforced (<= 8)
          let cur: unknown = capturedData.deep;
          let depthReached = 0;
          while (
            cur &&
            typeof cur === 'object' &&
            Object.hasOwn(cur, 'nested')
          ) {
            cur = (cur as Record<string, unknown>).nested;
            depthReached += 1;
          }
          assert.ok(depthReached <= 8, `depth cap exceeded: ${depthReached}`);

          // Reviews sanitized, null-proto, cycles broken, and DAG sharedMeta preserved in both
          const reviews = capturedData.recentReviewsSample as Array<
            Record<string, unknown>
          >;
          assert.equal(reviews.length, 2);
          const revA = reviews[0]!;
          const revB = reviews[1]!;
          assert.equal(Object.getPrototypeOf(revA), null);
          assert.equal(Object.getPrototypeOf(revB), null);
          assert.equal(revA.author_name, 'Buyer One');
          assert.equal(revA.product_display_name, 'Phone Alpha EN');
          assert.equal(Object.is(revA.zeroCount, 0), true);
          assert.equal(revA.infCount, null);
          assert.equal(Object.hasOwn(revA, 'Constructor'), false);
          assert.equal(Object.hasOwn(revA, 'self'), false);
          assert.equal(Object.hasOwn(revA, 'rootRef'), false);
          assert.equal(Object.hasOwn(revA, 'listRef'), false);
          assert.equal(
            (revA.sharedMeta as Record<string, unknown>).badge,
            'verified'
          );
          assert.equal(
            (revB.sharedMeta as Record<string, unknown>).badge,
            'verified'
          );
          assert.equal(revB.product_display_name, 'Phone Beta');
        }
      );
    });

    it('isolates non-plain stats payloads and throwing resolveRecentReviewProductTitle calls without 500ing', async () => {
      await withStubbedStatsRoute(
        {
          serverRate: { getCachedRatePlatformStats: async () => null },
        },
        async (route) => {
          const res = await route.GET(new Request(BASE_URL));
          assert.equal(res.status, 200);
          assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
          assert.deepEqual(await res.json(), {
            ok: true,
            data: { recentReviewsSample: [] },
          });
        }
      );

      await withStubbedStatsRoute(
        {
          rateApi: {
            resolveRecentReviewProductTitle: () => {
              throw new Error('title resolver exploded');
            },
          },
        },
        async (route) => {
          const res = await route.GET(new Request(`${BASE_URL}?locale=en`));
          assert.equal(res.status, 200);
          assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
          const body = (await res.json()) as {
            ok: boolean;
            data: {
              recentReviewsSample: Array<{ product_display_name: string }>;
            };
          };
          assert.equal(body.ok, true);
          assert.equal(
            body.data.recentReviewsSample[0]?.product_display_name,
            ''
          );
        }
      );

      await withStubbedStatsRoute(
        {
          rateApi: {
            resolveRecentReviewProductTitle: () => null,
          },
        },
        async (route) => {
          const res = await route.GET(new Request(`${BASE_URL}?locale=en`));
          assert.equal(res.status, 200);
          assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
          const body = (await res.json()) as {
            ok: boolean;
            data: {
              recentReviewsSample: Array<{ product_display_name: string }>;
            };
          };
          assert.equal(body.ok, true);
          assert.equal(
            body.data.recentReviewsSample[0]?.product_display_name,
            ''
          );
        }
      );
    });
  });
});
