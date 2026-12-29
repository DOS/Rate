import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import Module from 'node:module';
import { dirname, join } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { NextRequest, NextResponse } from 'next/server';
import type { ChainBranchesPayload } from '@repo/shared-data/rules';
import type { PublishedChainItemRecord } from '@/lib/chain-branches';
import { HAS_LONE_SURROGATE_RE } from '@/lib/client-guards';
import { createHoleWatch } from '@/lib/__tests__/sparse-guard';
import { RateDataUnavailableError } from '@/lib/rate-api';
import * as chainBranchesRoute from '../chains/[slug]/branches/route';
import * as chainBranchesApi from '@/server/rate/chain-branches-api';

const BASE_URL = 'https://rate.vn/api/v1/rate/chains/highlands-coffee/branches';
const PUBLIC_CACHE_CONTROL = 'public, s-maxage=300, stale-while-revalidate=600';
const CHAIN_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const BRANCH_ID = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb1';

function makeBranch(overrides: Record<string, unknown> = {}) {
  return {
    item_id: BRANCH_ID,
    slug: 'highlands-dong-khoi',
    name: 'Highlands Coffee Dong Khoi',
    category_slug: 'cafes',
    thumbnail_url: null,
    rating_score: 4.5,
    user_rating_weighted: 4.4,
    authentic_review_count: 18,
    expert_rating: 8.4,
    expert_source_count: 1,
    address: '100 Dong Khoi, Quan 1',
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

function makePayload(
  overrides: Record<string, unknown> = {}
): ChainBranchesPayload {
  return {
    total: 1,
    filtered_total: 1,
    limit: 24,
    offset: 0,
    provinces: [{ code: 'ho-chi-minh', count: 1 }],
    districts: [{ code: 'quan-1', province_code: 'ho-chi-minh', count: 1 }],
    branches: [makeBranch()],
    ...overrides,
  } as ChainBranchesPayload;
}

function makeChain(
  overrides: Record<string, unknown> = {}
): PublishedChainItemRecord {
  return {
    id: CHAIN_ID,
    slug: 'highlands-coffee',
    name: 'Highlands Coffee',
    categorySlug: 'chains',
    ...overrides,
  } as PublishedChainItemRecord;
}

function makeContext(slug = 'highlands-coffee') {
  return { params: Promise.resolve({ slug }) };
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
  assert.equal(
    res.headers.get('ratelimit-policy'),
    '120;w=60',
    `${label}: expected RateLimit-Policy: 120;w=60`
  );
}

interface RouteStubs {
  chainBranchesApi?: Record<string, unknown>;
  apiHandler?: Record<string, unknown>;
  isrGuards?: Record<string, unknown>;
  nextServer?: Record<string, unknown>;
}

async function withStubbedRoute(
  stubs: RouteStubs,
  fn: (route: typeof chainBranchesRoute) => Promise<void>
): Promise<void> {
  const routePath = require.resolve('../chains/[slug]/branches/route');
  const realApi = require('@/server/rate/chain-branches-api') as Record<
    string,
    unknown
  >;
  const realApiHandler = require('@/server/rate/api-handler') as Record<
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
    if (req === '@/server/rate/chain-branches-api' && stubs.chainBranchesApi) {
      return { ...realApi, ...stubs.chainBranchesApi };
    }
    if (req === '@/server/rate/api-handler' && stubs.apiHandler) {
      return { ...realApiHandler, ...stubs.apiHandler };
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
    const isolated = require(routePath) as typeof chainBranchesRoute;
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

interface ApiModuleStubs {
  isrGuards?: Record<string, unknown>;
  nextServer?: Record<string, unknown>;
}

async function withStubbedApiModule(
  stubs: ApiModuleStubs,
  fn: (api: typeof chainBranchesApi) => Promise<void>
): Promise<void> {
  const apiPath = require.resolve('@/server/rate/chain-branches-api');
  const realIsrGuards = require('@/lib/isr-guards') as Record<string, unknown>;
  const realNextServer = require('next/server') as Record<string, unknown>;

  const previousEntry = require.cache[apiPath];
  delete require.cache[apiPath];

  const modInternals = Module as unknown as {
    _load: (request: string, parent: unknown, isMain: boolean) => unknown;
  };
  const origLoad = modInternals._load;
  modInternals._load = function patchedLoad(
    req: string,
    parent: unknown,
    isMain: boolean
  ): unknown {
    if (req === '@/lib/isr-guards' && stubs.isrGuards) {
      return { ...realIsrGuards, ...stubs.isrGuards };
    }
    if (req === 'next/server' && stubs.nextServer) {
      return { ...realNextServer, ...stubs.nextServer };
    }
    return origLoad.call(this, req, parent, isMain);
  };

  try {
    const isolated = require(apiPath) as typeof chainBranchesApi;
    await fn(isolated);
  } finally {
    modInternals._load = origLoad;
    if (previousEntry) {
      require.cache[apiPath] = previousEntry;
    } else {
      delete require.cache[apiPath];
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

describe('Wave 179: /api/v1/rate/chains/[slug]/branches 503 outages, URL bounds, nosniff, and null-proto hardening (DOS/Rate#5783)', () => {
  it('preserves strict Next.js App Router export surface (GET and OPTIONS only)', () => {
    assert.deepEqual(Object.keys(chainBranchesRoute).sort(), [
      'GET',
      'OPTIONS',
    ]);
  });

  describe('1. X-Content-Type-Options: nosniff and Cache-Control across OPTIONS, 200, 400, 404, 500, and 503', () => {
    it('enforces nosniff on OPTIONS 204 without Cache-Control or ERROR_HEADERS references', async () => {
      const routeFile = join(
        dirname(fileURLToPath(import.meta.url)),
        '..',
        'chains',
        '[slug]',
        'branches',
        'route.ts'
      );
      const src = readFileSync(routeFile, 'utf8');
      const optionsStart = src.indexOf('export async function OPTIONS(');
      const getStart = src.indexOf('export async function GET(');
      assert.ok(optionsStart !== -1 && getStart > optionsStart);
      const optionsSrc = src.slice(optionsStart, getStart);
      assert.equal(optionsSrc.includes('ERROR_HEADERS'), false);
      assert.equal(optionsSrc.includes('Cache-Control'), false);

      const res = await chainBranchesRoute.OPTIONS();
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

      await withStubbedRoute(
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

      await withStubbedRoute(
        {
          apiHandler: {
            PUBLIC_API_CORS_HEADERS: {
              'Access-Control-Allow-Origin': '*',
              'x-content-type-options': 'sniff',
            },
          },
        },
        async (route) => {
          const overrideRes = await route.OPTIONS();
          assert.equal(overrideRes.status, 204);
          assert.equal(
            overrideRes.headers.get('x-content-type-options'),
            'nosniff'
          );
          assert.equal(overrideRes.headers.get('cache-control'), null);
        }
      );
    });

    it('emits public Cache-Control and nosniff on 200 and no-store + nosniff on 400 and 404', async () => {
      const okRes = await chainBranchesApi.handleChainBranchesGet(
        new Request(`${BASE_URL}?locale=en`),
        makeContext(),
        {
          resolveChain: async () => makeChain(),
          readBranches: async () => makePayload(),
        }
      );
      assert.equal(okRes.status, 200);
      assert.equal(okRes.headers.get('cache-control'), PUBLIC_CACHE_CONTROL);
      assert.equal(okRes.headers.get('x-content-type-options'), 'nosniff');
      assert.equal(okRes.headers.get('access-control-allow-origin'), '*');
      assert.equal(okRes.headers.get('ratelimit-policy'), '120;w=60');
      const okRaw = await okRes.text();
      assert.equal(HAS_LONE_SURROGATE_RE.test(okRaw), false);
      assert.equal(/\b\d+(?:\.\d+)?\/10\b/.test(okRaw), false);

      const notFoundRes = await chainBranchesApi.handleChainBranchesGet(
        new Request(BASE_URL),
        makeContext(),
        {
          resolveChain: async () => null,
        }
      );
      assertErrorResponseInvariants(notFoundRes, 404, 'handler 404');
      assert.deepEqual(await notFoundRes.json(), {
        ok: false,
        error: 'Chain not found',
        code: 'NOT_FOUND',
      });

      const badSlugHandlerRes = await chainBranchesApi.handleChainBranchesGet(
        new Request(BASE_URL),
        makeContext('..bad')
      );
      assertErrorResponseInvariants(
        badSlugHandlerRes,
        400,
        'handler 400 bad slug'
      );
      const badSlugHandlerBody = (await badSlugHandlerRes.json()) as {
        ok: boolean;
        code: string;
      };
      assert.equal(badSlugHandlerBody.ok, false);
      assert.equal(badSlugHandlerBody.code, 'INVALID_QUERY');

      const badSlugRouteRes = await chainBranchesRoute.GET(
        new NextRequest(BASE_URL),
        makeContext('__proto__')
      );
      assertErrorResponseInvariants(badSlugRouteRes, 400, 'route 400 bad slug');
      const badSlugRouteBody = (await badSlugRouteRes.json()) as {
        ok: boolean;
        code: string;
      };
      assert.equal(badSlugRouteBody.ok, false);
      assert.equal(badSlugRouteBody.code, 'INVALID_QUERY');
    });
  });

  describe('2. Upstream RateDataUnavailableError outage handling (HTTP 503) and 500 isolation', () => {
    it('maps RateDataUnavailableError instance and cross-realm outage errors to 503 SERVICE_UNAVAILABLE with null-proto body in handleChainBranchesGet', async () => {
      const outageErrors: Array<[string, unknown]> = [
        [
          'RateDataUnavailableError instance from resolveChain',
          new RateDataUnavailableError('chain_resolve', {
            message: 'PGRST002 schema cache unavailable',
          }),
        ],
        [
          'cross-realm plain RateDataUnavailableError object',
          {
            name: 'RateDataUnavailableError',
            message: 'relation "rate.master_products" unavailable',
          },
        ],
        [
          'null-proto cross-realm RateDataUnavailableError object',
          Object.assign(Object.create(null) as Record<string, unknown>, {
            name: 'RateDataUnavailableError',
            message: 'statement timeout',
          }),
        ],
      ];

      for (const [label, outageErr] of outageErrors) {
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

        await withStubbedApiModule(
          { nextServer: { NextResponse: CapturingNextResponse } },
          async (api) => {
            const resFromResolve = await api.handleChainBranchesGet(
              new Request(BASE_URL),
              makeContext(),
              {
                resolveChain: async () => {
                  throw outageErr;
                },
              }
            );
            assertErrorResponseInvariants(
              resFromResolve,
              503,
              `${label} (resolveChain)`
            );
            assert.equal(capturedBodies.length, 1);
            assert.equal(Object.getPrototypeOf(capturedBodies[0]), null);
            const resolveBody = (await resFromResolve.json()) as {
              ok: boolean;
              error: string;
              code: string;
            };
            assert.deepEqual(resolveBody, {
              ok: false,
              error: 'Chain branches are temporarily unavailable',
              code: 'SERVICE_UNAVAILABLE',
            });
            assert.equal(
              /PGRST|relation|schema|timeout/i.test(resolveBody.error),
              false
            );

            capturedBodies.length = 0;
            const resFromBranches = await api.handleChainBranchesGet(
              new Request(BASE_URL),
              makeContext(),
              {
                resolveChain: async () => makeChain(),
                readBranches: async () => {
                  throw outageErr;
                },
              }
            );
            assertErrorResponseInvariants(
              resFromBranches,
              503,
              `${label} (readBranches)`
            );
            assert.equal(capturedBodies.length, 1);
            assert.equal(Object.getPrototypeOf(capturedBodies[0]), null);
            assert.deepEqual(await resFromBranches.json(), {
              ok: false,
              error: 'Chain branches are temporarily unavailable',
              code: 'SERVICE_UNAVAILABLE',
            });
          }
        );
      }
    });

    it('maps RateDataUnavailableError thrown from handleChainBranchesGet to 503 SERVICE_UNAVAILABLE with null-proto body in route.ts', async () => {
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

      await withStubbedRoute(
        {
          chainBranchesApi: {
            handleChainBranchesGet: async () => {
              throw new RateDataUnavailableError('route_outage', {
                message: 'PGRST002 outage',
              });
            },
          },
          nextServer: { NextResponse: CapturingNextResponse },
        },
        async (route) => {
          const res = await route.GET(new NextRequest(BASE_URL), makeContext());
          assertErrorResponseInvariants(res, 503, 'route.ts 503 instance');
          assert.equal(capturedBodies.length, 1);
          assert.equal(Object.getPrototypeOf(capturedBodies[0]), null);
          assert.deepEqual(await res.json(), {
            ok: false,
            error: 'Chain branches are temporarily unavailable',
            code: 'SERVICE_UNAVAILABLE',
          });
        }
      );

      capturedBodies.length = 0;
      await withStubbedRoute(
        {
          chainBranchesApi: {
            handleChainBranchesGet: async () => {
              throw {
                name: 'RateDataUnavailableError',
                message: 'cross-realm outage',
              };
            },
          },
          nextServer: { NextResponse: CapturingNextResponse },
        },
        async (route) => {
          const res = await route.GET(new NextRequest(BASE_URL), makeContext());
          assertErrorResponseInvariants(res, 503, 'route.ts 503 cross-realm');
          assert.equal(capturedBodies.length, 1);
          assert.equal(Object.getPrototypeOf(capturedBodies[0]), null);
          assert.deepEqual(await res.json(), {
            ok: false,
            error: 'Chain branches are temporarily unavailable',
            code: 'SERVICE_UNAVAILABLE',
          });
        }
      );
    });

    it('keeps plain { code: PGRST503, status: 503 }, throwing getters, revoked Proxies, and throwing outage guards at 500 with nosniff', async () => {
      const origConsoleError = console.error;
      console.error = () => undefined;
      try {
        const throwingNameObj = Object.defineProperty({}, 'name', {
          enumerable: true,
          get() {
            throw new Error('hostile name getter');
          },
        });
        const revokedErr = makeRevokedProxy({
          name: 'RateDataUnavailableError',
        });

        const nonOutageErrors: Array<[string, unknown]> = [
          [
            'plain PGRST503 object without RateDataUnavailableError name',
            { code: 'PGRST503', message: 'Upstream timeout', status: 503 },
          ],
          ['generic Error', new Error('Unexpected database failure')],
          ['throwing name getter object', throwingNameObj],
          ['revoked Proxy error', revokedErr],
        ];

        for (const [label, err] of nonOutageErrors) {
          const handlerRes = await chainBranchesApi.handleChainBranchesGet(
            new Request(BASE_URL),
            makeContext(),
            {
              resolveChain: async () => {
                throw err;
              },
            }
          );
          assertErrorResponseInvariants(handlerRes, 500, `handler: ${label}`);
          assert.deepEqual(await handlerRes.json(), {
            ok: false,
            error: 'Failed to load chain branches',
          });

          await withStubbedRoute(
            {
              chainBranchesApi: {
                handleChainBranchesGet: async () => {
                  throw err;
                },
              },
            },
            async (route) => {
              const routeRes = await route.GET(
                new NextRequest(BASE_URL),
                makeContext()
              );
              assertErrorResponseInvariants(routeRes, 500, `route: ${label}`);
              assert.deepEqual(await routeRes.json(), {
                ok: false,
                error: 'Failed to load chain branches',
              });
            }
          );
        }

        // Throwing isRateDataUnavailableError guard falls safely to 500 in both modules.
        await withStubbedApiModule(
          {
            isrGuards: {
              isRateDataUnavailableError: () => {
                throw new Error('guard exploded');
              },
            },
          },
          async (api) => {
            const res = await api.handleChainBranchesGet(
              new Request(BASE_URL),
              makeContext(),
              {
                resolveChain: async () => {
                  throw new RateDataUnavailableError('db', { message: 'down' });
                },
              }
            );
            assertErrorResponseInvariants(
              res,
              500,
              'handler throwing outage guard'
            );
            assert.deepEqual(await res.json(), {
              ok: false,
              error: 'Failed to load chain branches',
            });
          }
        );

        await withStubbedRoute(
          {
            chainBranchesApi: {
              handleChainBranchesGet: async () => {
                throw new RateDataUnavailableError('db', { message: 'down' });
              },
            },
            isrGuards: {
              isRateDataUnavailableError: () => {
                throw new Error('guard exploded');
              },
            },
          },
          async (route) => {
            const res = await route.GET(
              new NextRequest(BASE_URL),
              makeContext()
            );
            assertErrorResponseInvariants(
              res,
              500,
              'route throwing outage guard'
            );
            assert.deepEqual(await res.json(), {
              ok: false,
              error: 'Failed to load chain branches',
            });
          }
        );
      } finally {
        console.error = origConsoleError;
      }
    });
  });

  describe('3. Bounded URL and query validation (400 INVALID_QUERY) in both route.ts and chain-branches-api.ts', () => {
    it('accepts exact 64 query params, 8192-char URLs, and relative /api/... URLs while rejecting 65 params and 8193-char URLs', async () => {
      const params64 = Array.from({ length: 64 }, (_, i) => `k${i}=1`).join(
        '&'
      );
      const params65 = Array.from({ length: 65 }, (_, i) => `k${i}=1`).join(
        '&'
      );
      const prefix = `${BASE_URL}?p=`;
      const exactUrl = prefix + 'a'.repeat(8_192 - prefix.length);
      assert.equal(exactUrl.length, 8_192);
      const overUrl = `${exactUrl}a`;
      assert.equal(overUrl.length, 8_193);

      // Direct handleChainBranchesGet checks
      let resolveCalls = 0;
      const deps = {
        resolveChain: async () => {
          resolveCalls += 1;
          return makeChain();
        },
        readBranches: async () => makePayload(),
      };

      const res64 = await chainBranchesApi.handleChainBranchesGet(
        new NextRequest(`${BASE_URL}?${params64}`),
        makeContext(),
        deps
      );
      assert.equal(res64.status, 200);
      assert.equal(res64.headers.get('x-content-type-options'), 'nosniff');

      const res8192 = await chainBranchesApi.handleChainBranchesGet(
        { url: exactUrl } as unknown as Request,
        makeContext(),
        deps
      );
      assert.equal(res8192.status, 200);
      assert.equal(res8192.headers.get('x-content-type-options'), 'nosniff');

      const resRelative = await chainBranchesApi.handleChainBranchesGet(
        {
          url: '/api/v1/rate/chains/highlands-coffee/branches?locale=en',
        } as unknown as Request,
        makeContext(),
        deps
      );
      assert.equal(resRelative.status, 200);
      assert.equal(resolveCalls, 3);

      const invalidReqs: Array<[string, Request]> = [
        ['65 params NextRequest', new NextRequest(`${BASE_URL}?${params65}`)],
        [
          '65 params plain url',
          { url: `${BASE_URL}?${params65}` } as unknown as Request,
        ],
        [
          '65 params nextUrl.href',
          {
            nextUrl: { href: `${BASE_URL}?${params65}` },
          } as unknown as Request,
        ],
        [
          '65 params nextUrl.searchParams with valid url',
          {
            nextUrl: {
              href: BASE_URL,
              searchParams: new URLSearchParams(params65),
            },
            url: BASE_URL,
          } as unknown as Request,
        ],
        ['8193-char NextRequest', new NextRequest(overUrl)],
        ['8193-char plain url', { url: overUrl } as unknown as Request],
        [
          '8193-char nextUrl.href with valid searchParams',
          {
            nextUrl: {
              href: overUrl,
              searchParams: new URLSearchParams('locale=en'),
            },
          } as unknown as Request,
        ],
        [
          'valid nextUrl paired with 8193-char url',
          {
            nextUrl: {
              href: `${BASE_URL}?locale=en`,
              searchParams: new URLSearchParams('locale=en'),
            },
            url: overUrl,
          } as unknown as Request,
        ],
        [
          'valid nextUrl paired with 65-param url',
          {
            nextUrl: {
              href: `${BASE_URL}?locale=en`,
              searchParams: new URLSearchParams('locale=en'),
            },
            url: `${BASE_URL}?${params65}`,
          } as unknown as Request,
        ],
        [
          'valid nextUrl paired with protocol-relative url',
          {
            nextUrl: {
              href: `${BASE_URL}?locale=en`,
              searchParams: new URLSearchParams('locale=en'),
            },
            url: '//evil.example/api/v1/rate/chains/highlands-coffee/branches',
          } as unknown as Request,
        ],
      ];

      for (const [label, req] of invalidReqs) {
        const res = await chainBranchesApi.handleChainBranchesGet(
          req,
          makeContext(),
          deps
        );
        assertErrorResponseInvariants(res, 400, `handler: ${label}`);
        assert.deepEqual(await res.json(), {
          ok: false,
          error: 'Invalid request URL',
          code: 'INVALID_QUERY',
        });
      }
      assert.equal(
        resolveCalls,
        3,
        'rejected 400 requests must never invoke resolveChain'
      );

      // Route entrypoint checks
      let delegateCalls = 0;
      await withStubbedRoute(
        {
          chainBranchesApi: {
            handleChainBranchesGet: async () => {
              delegateCalls += 1;
              return NextResponse.json(
                { ok: true },
                {
                  status: 200,
                  headers: { 'X-Content-Type-Options': 'nosniff' },
                }
              );
            },
          },
        },
        async (route) => {
          const route64 = await route.GET(
            new NextRequest(`${BASE_URL}?${params64}`),
            makeContext()
          );
          assert.equal(route64.status, 200);

          const route8192 = await route.GET(
            { url: exactUrl } as unknown as NextRequest,
            makeContext()
          );
          assert.equal(route8192.status, 200);

          const routeRel = await route.GET(
            {
              url: '/api/v1/rate/chains/highlands-coffee/branches?locale=en',
            } as unknown as NextRequest,
            makeContext()
          );
          assert.equal(routeRel.status, 200);
          assert.equal(delegateCalls, 3);

          for (const [label, req] of invalidReqs) {
            const res = await route.GET(
              req as unknown as NextRequest,
              makeContext()
            );
            assertErrorResponseInvariants(res, 400, `route: ${label}`);
            assert.deepEqual(await res.json(), {
              ok: false,
              error: 'Invalid request URL',
              code: 'INVALID_QUERY',
            });
          }
          assert.equal(
            delegateCalls,
            3,
            'route.ts must reject bounded/malformed URLs before delegating'
          );
        }
      );
    });

    it('rejects protocol-relative, non-HTTP schemes, control chars, and lone surrogates with 400 INVALID_QUERY in both route.ts and handleChainBranchesGet', async () => {
      const badUrls: Array<[string, unknown]> = [
        [
          'protocol-relative //',
          '//evil.example/api/v1/rate/chains/a/branches',
        ],
        [
          'leading-space protocol-relative',
          ' //evil.example/api/v1/rate/chains/a/branches',
        ],
        [
          'backslash protocol-relative /\\',
          '/\\evil.example/api/v1/rate/chains/a/branches',
        ],
        [
          'leading backslash \\',
          '\\evil.example/api/v1/rate/chains/a/branches',
        ],
        ['empty string', ''],
        ['whitespace only', '   '],
        ['non-string url', 12345],
        ['malformed string', 'not-a-valid-url'],
        ['javascript scheme', 'javascript:alert(1)'],
        ['file scheme', 'file:///etc/passwd'],
        ['ftp scheme', 'ftp://rate.vn/api/v1/rate/chains/a/branches'],
        ['CRLF control chars', `${BASE_URL}?locale=en\r\nX-Test: 1`],
        ['NUL byte', `${BASE_URL}?locale=en\u0000`],
        ['lone high surrogate', `${BASE_URL}?locale=en\uD800`],
        ['lone low surrogate', `${BASE_URL}?locale=en\uDC00`],
      ];

      let resolveCalls = 0;
      for (const [label, badUrl] of badUrls) {
        const handlerRes = await chainBranchesApi.handleChainBranchesGet(
          { url: badUrl } as unknown as Request,
          makeContext(),
          {
            resolveChain: async () => {
              resolveCalls += 1;
              return makeChain();
            },
          }
        );
        assertErrorResponseInvariants(handlerRes, 400, `handler: ${label}`);
        assert.deepEqual(await handlerRes.json(), {
          ok: false,
          error: 'Invalid request URL',
          code: 'INVALID_QUERY',
        });

        const routeRes = await chainBranchesRoute.GET(
          { url: badUrl } as unknown as NextRequest,
          makeContext()
        );
        assertErrorResponseInvariants(routeRes, 400, `route: ${label}`);
        assert.deepEqual(await routeRes.json(), {
          ok: false,
          error: 'Invalid request URL',
          code: 'INVALID_QUERY',
        });
      }
      assert.equal(resolveCalls, 0);
    });

    it('honors nextUrl.searchParams overrides on NextRequest/mock requests, rejects invalid nextUrl params, and bounds oversized relative locale URLs', async () => {
      // 1. Mutated NextRequest.nextUrl.searchParams takes precedence over stale req.url
      const mutatedReq = new NextRequest(BASE_URL);
      mutatedReq.nextUrl.searchParams.set('limit', '5');

      const seenLimits: number[] = [];
      const handlerMutatedRes = await chainBranchesApi.handleChainBranchesGet(
        mutatedReq,
        makeContext(),
        {
          resolveChain: async () => makeChain(),
          readBranches: async (_id, opts) => {
            seenLimits.push(opts.limit ?? -1);
            return makePayload({ limit: opts.limit });
          },
        }
      );
      assert.equal(handlerMutatedRes.status, 200);
      assert.deepEqual(seenLimits, [5]);

      let forwardedUrl = '';
      await withStubbedRoute(
        {
          chainBranchesApi: {
            handleChainBranchesGet: async (req: Request) => {
              forwardedUrl = req.url;
              return NextResponse.json(
                { ok: true },
                {
                  status: 200,
                  headers: { 'X-Content-Type-Options': 'nosniff' },
                }
              );
            },
          },
        },
        async (route) => {
          const routeMutatedRes = await route.GET(mutatedReq, makeContext());
          assert.equal(routeMutatedRes.status, 200);
          assert.equal(new URL(forwardedUrl).searchParams.get('limit'), '5');

          // 2. Mock request with valid url + nextUrl.searchParams override
          const overrideReq = {
            url: BASE_URL,
            nextUrl: {
              href: BASE_URL,
              searchParams: new URLSearchParams('locale=en&limit=7'),
            },
          } as unknown as NextRequest;
          const routeOverrideRes = await route.GET(overrideReq, makeContext());
          assert.equal(routeOverrideRes.status, 200);
          assert.equal(new URL(forwardedUrl).searchParams.get('limit'), '7');
          assert.equal(new URL(forwardedUrl).searchParams.get('locale'), 'en');

          // 3. Exact 8,192-char relative URL with oversized locale stays within 8,192 chars after route sanitization
          const relPrefix =
            '/api/v1/rate/chains/highlands-coffee/branches?locale=en-';
          const exactRelUrl = relPrefix + 'a'.repeat(8_192 - relPrefix.length);
          assert.equal(exactRelUrl.length, 8_192);
          const relRes = await route.GET(
            { url: exactRelUrl } as unknown as NextRequest,
            makeContext()
          );
          assert.equal(relRes.status, 200);
          assert.ok(forwardedUrl.length <= 8_192);
          assert.equal(
            new URL(forwardedUrl).searchParams.get('locale')?.length,
            64
          );
        }
      );

      // 4. Invalid nextUrl.searchParams (e.g. limit=0) is rejected with 400 INVALID_QUERY
      const badOverrideReq = {
        url: BASE_URL,
        nextUrl: {
          href: BASE_URL,
          searchParams: new URLSearchParams('limit=0'),
        },
      } as unknown as Request;
      const badOverrideHandlerRes =
        await chainBranchesApi.handleChainBranchesGet(
          badOverrideReq,
          makeContext()
        );
      assertErrorResponseInvariants(
        badOverrideHandlerRes,
        400,
        'handler invalid nextUrl.searchParams limit=0'
      );
      const badOverrideHandlerBody = (await badOverrideHandlerRes.json()) as {
        ok: boolean;
        code: string;
      };
      assert.equal(badOverrideHandlerBody.ok, false);
      assert.equal(badOverrideHandlerBody.code, 'INVALID_QUERY');

      const badOverrideRouteRes = await chainBranchesRoute.GET(
        badOverrideReq as unknown as NextRequest,
        makeContext()
      );
      assertErrorResponseInvariants(
        badOverrideRouteRes,
        400,
        'route invalid nextUrl.searchParams limit=0'
      );
      const badOverrideRouteBody = (await badOverrideRouteRes.json()) as {
        ok: boolean;
        code: string;
      };
      assert.equal(badOverrideRouteBody.ok, false);
      assert.equal(badOverrideRouteBody.code, 'INVALID_QUERY');

      // 5. Valid nextUrl.searchParams paired with malformed request.url still returns 400 INVALID_QUERY
      const poisonedPairReq = {
        url: '//evil.example/api/v1/rate/chains/highlands-coffee/branches',
        nextUrl: {
          href: BASE_URL,
          searchParams: new URLSearchParams('limit=5'),
        },
      } as unknown as Request;
      const poisonedHandlerRes = await chainBranchesApi.handleChainBranchesGet(
        poisonedPairReq,
        makeContext()
      );
      assertErrorResponseInvariants(
        poisonedHandlerRes,
        400,
        'handler valid nextUrl.searchParams + poisoned url'
      );
      const poisonedRouteRes = await chainBranchesRoute.GET(
        poisonedPairReq as unknown as NextRequest,
        makeContext()
      );
      assertErrorResponseInvariants(
        poisonedRouteRes,
        400,
        'route valid nextUrl.searchParams + poisoned url'
      );
    });
  });

  describe('4. Surrogate sanitization of chain metadata, null-prototype envelopes, prototype pollution, cycles, and sparse arrays', () => {
    it('sanitizes lone UTF-16 surrogates in chain metadata and emits null-prototype JSON response envelopes', async () => {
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

      const cyclicMeta: Record<string, unknown> = { label: 'meta\uD800' };
      cyclicMeta.self = cyclicMeta;

      await withStubbedApiModule(
        { nextServer: { NextResponse: CapturingNextResponse } },
        async (api) => {
          await withPollutedObjectProto(
            {
              leakedProtoKey: {
                value: 'should-never-appear',
                writable: true,
                enumerable: true,
                configurable: true,
              },
              url: {
                value: '//evil.example/polluted',
                writable: true,
                enumerable: true,
                configurable: true,
              },
              nextUrl: {
                value: { href: '//evil.example/polluted' },
                writable: true,
                enumerable: true,
                configurable: true,
              },
            },
            async () => {
              const res = await api.handleChainBranchesGet(
                new Request(`${BASE_URL}?locale=en`),
                makeContext(),
                {
                  resolveChain: async () =>
                    makeChain({
                      id: `${CHAIN_ID}\uD800`,
                      slug: 'highlands\uDC00-coffee',
                      name: 'Highlands\uD800 Coffee\uDC00',
                      categorySlug: 'coffee\uD800-chains',
                    }),
                  readBranches: async () =>
                    makePayload({
                      extra_cycle: cyclicMeta,
                      branches: [
                        makeBranch({
                          name: 'Branch\uD800 One\uDC00',
                          address: '100 Dong Khoi\uD800',
                        }),
                      ],
                    }),
                }
              );

              assert.equal(res.status, 200);
              assert.equal(
                res.headers.get('cache-control'),
                PUBLIC_CACHE_CONTROL
              );
              assert.equal(
                res.headers.get('x-content-type-options'),
                'nosniff'
              );
              assert.equal(capturedBodies.length, 1);

              const envelope = capturedBodies[0] as Record<string, unknown>;
              assert.equal(Object.getPrototypeOf(envelope), null);
              assert.equal(Object.getPrototypeOf(envelope.chain), null);
              assert.equal(Object.getPrototypeOf(envelope.data), null);
              const dataRecord = envelope.data as {
                branches: unknown[];
                provinces: unknown[];
                districts: unknown[];
              };
              assert.equal(Object.getPrototypeOf(dataRecord.branches[0]), null);
              assert.equal(
                Object.getPrototypeOf(dataRecord.provinces[0]),
                null
              );
              assert.equal(
                Object.getPrototypeOf(dataRecord.districts[0]),
                null
              );

              const rawText = await res.text();
              assert.equal(HAS_LONE_SURROGATE_RE.test(rawText), false);
              assert.equal(rawText.includes('leakedProtoKey'), false);

              const body = JSON.parse(rawText) as {
                ok: boolean;
                chain: {
                  id: string;
                  slug: string;
                  name: string;
                  display_name: string;
                  category_slug: string;
                };
                data: {
                  branches: Array<{ name: string; display_name: string }>;
                };
              };
              assert.equal(body.ok, true);
              assert.equal(body.chain.id, CHAIN_ID);
              assert.equal(body.chain.slug, 'highlands-coffee');
              assert.equal(body.chain.name, 'Highlands Coffee');
              assert.equal(body.chain.display_name, 'Highlands Coffee');
              assert.equal(body.chain.category_slug, 'coffee-chains');
              assert.equal(body.data.branches[0]?.name, 'Branch One');
              assert.equal(body.data.branches[0]?.display_name, 'Branch One');

              // Surrogate-only chain metadata rejects as 404 NOT_FOUND with null-proto body.
              capturedBodies.length = 0;
              const emptyChainRes = await api.handleChainBranchesGet(
                new Request(BASE_URL),
                makeContext(),
                {
                  resolveChain: async () =>
                    makeChain({
                      id: '\uD800',
                      slug: 'highlands-coffee',
                      name: 'Highlands Coffee',
                    }),
                }
              );
              assertErrorResponseInvariants(
                emptyChainRes,
                404,
                'surrogate-only chain id'
              );
              assert.equal(capturedBodies.length, 1);
              assert.equal(Object.getPrototypeOf(capturedBodies[0]), null);

              // Empty request object under Object.prototype.url pollution still returns 400 with null-proto body.
              capturedBodies.length = 0;
              const pollutedReqRes = await api.handleChainBranchesGet(
                {} as unknown as Request,
                makeContext()
              );
              assertErrorResponseInvariants(
                pollutedReqRes,
                400,
                'polluted Object.prototype url'
              );
              assert.equal(capturedBodies.length, 1);
              assert.equal(Object.getPrototypeOf(capturedBodies[0]), null);
            }
          );
        }
      );
    });

    it('never probes holes on sparse branch/facet arrays', async () => {
      const holeWatch = createHoleWatch();
      const sparseBranches = new Array<unknown>(10_000_000);
      sparseBranches[9_999_999] = makeBranch({ slug: 'tail-branch' });

      const res = await chainBranchesApi.handleChainBranchesGet(
        new Request(BASE_URL),
        makeContext(),
        {
          resolveChain: async () => makeChain(),
          readBranches: async () =>
            ({
              total: 1,
              filtered_total: 1,
              limit: 24,
              offset: 0,
              provinces: [],
              districts: [],
              branches: holeWatch.track(sparseBranches),
            }) as unknown as ChainBranchesPayload,
        }
      );
      assert.equal(res.status, 200);
      assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
      const body = (await res.json()) as {
        data: { branches: Array<{ slug: string }> };
      };
      assert.deepEqual(
        body.data.branches.map((b) => b.slug),
        ['tail-branch']
      );
      holeWatch.assertNoHoleScan();
    });
  });
});
