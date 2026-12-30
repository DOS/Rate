import assert from 'node:assert/strict';
import Module from 'node:module';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { NextRequest } from 'next/server';
import {
  checkBusinessListingMutationRateLimit,
  resetBusinessesRateLimitersForTests,
  resetBusinessesTestOverrides,
  type BusinessesClient,
} from '@/server/rate/businesses';
import type { AuthenticatedRateRequest } from '@/server/rate/request-auth';
import * as businessListingsRoute from '../business/listings/route';

const USER_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaa5557';
const BUSINESS_ID = '11111111-1111-4111-8111-111111115557';
const LISTING_ID = '22222222-2222-4222-8222-222222225557';
const ALLOWED_ORIGIN = 'https://rate.vn';
const DISALLOWED_ORIGIN = 'https://evil.example';
const EXPECTED_EXPOSED_MUTATION_HEADERS =
  'RateLimit-Limit, RateLimit-Remaining, RateLimit-Reset, RateLimit-Policy, Retry-After';

const DUMMY_ADMIN_CLIENT = {
  schema() {
    return { from() {} };
  },
} as unknown as BusinessesClient;

function makeAuthOk(userId = USER_ID): AuthenticatedRateRequest {
  return {
    ok: true,
    userId,
    email: 'owner@rate.vn',
    user: { id: userId } as unknown as AuthenticatedRateRequest['user'],
    rateClient: {} as AuthenticatedRateRequest['rateClient'],
  };
}

function makeSampleListing(
  overrides: Record<string, unknown> = {}
): Record<string, unknown> {
  return {
    id: LISTING_ID,
    business_id: BUSINESS_ID,
    listing_kind: 'product',
    relationship_role: 'brand_owner',
    title: 'Wave 162 Flagship Phone',
    status: 'draft',
    ...overrides,
  };
}

function assertSecurityHeaders(
  response: Response,
  label: string,
  options?: { readonly expectMutationExpose?: boolean }
): void {
  assert.equal(
    response.headers.get('cache-control'),
    'private, no-store',
    `${label}: expected Cache-Control: private, no-store`
  );
  assert.equal(
    response.headers.get('vary'),
    'Origin',
    `${label}: expected Vary: Origin`
  );
  assert.equal(
    response.headers.get('x-content-type-options'),
    'nosniff',
    `${label}: expected X-Content-Type-Options: nosniff`
  );
  if (options?.expectMutationExpose) {
    const exposed = response.headers.get('access-control-expose-headers') ?? '';
    assert.equal(
      exposed,
      EXPECTED_EXPOSED_MUTATION_HEADERS,
      `${label}: expected Access-Control-Expose-Headers to include Retry-After`
    );
  }
}

interface RouteModuleStubs {
  businesses?: Record<string, unknown>;
  apiHandler?: Record<string, unknown>;
  logger?: Record<string, unknown>;
}

async function withStubbedRouteDeps(
  stubs: RouteModuleStubs,
  fn: (route: typeof businessListingsRoute) => Promise<void>
): Promise<void> {
  const routePath = require.resolve('../business/listings/route');
  const realBusinesses = require('@/server/rate/businesses') as Record<
    string,
    unknown
  >;
  const realApiHandler = require('@/server/rate/api-handler') as Record<
    string,
    unknown
  >;
  const realLogger = require('@/lib/logger') as Record<string, unknown>;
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
  ) {
    if (req === '@/server/rate/businesses' && stubs.businesses) {
      return { ...realBusinesses, ...stubs.businesses };
    }
    if (req === '@/server/rate/api-handler' && stubs.apiHandler) {
      return { ...realApiHandler, ...stubs.apiHandler };
    }
    if (req === '@/lib/logger' && stubs.logger) {
      return { ...realLogger, ...stubs.logger };
    }
    return origLoad.call(this, req, parent, isMain);
  };

  try {
    const isolatedRoute =
      require('../business/listings/route') as typeof businessListingsRoute;
    await fn(isolatedRoute);
  } finally {
    modInternals._load = origLoad;
    delete require.cache[routePath];
    if (previousEntry) {
      require.cache[routePath] = previousEntry;
    }
  }
}

beforeEach(() => {
  resetBusinessesTestOverrides();
  resetBusinessesRateLimitersForTests();
});

afterEach(() => {
  resetBusinessesTestOverrides();
  resetBusinessesRateLimitersForTests();
});

describe('Wave 162: /api/v1/rate/business/listings hardening (DOS/Rate#5557)', () => {
  it('exports only valid Next.js HTTP method handlers', () => {
    assert.deepEqual(Object.keys(businessListingsRoute).sort(), [
      'GET',
      'OPTIONS',
      'PATCH',
      'POST',
    ]);
  });

  describe('1. GET Origin allowlist enforcement & null-origin preservation', () => {
    it('rejects disallowed Origin on GET with 403 ORIGIN_NOT_ALLOWED before auth or DB access', async () => {
      let authCalled = false;
      let listCalled = false;

      await withStubbedRouteDeps(
        {
          businesses: {
            authenticateBusinessUser: async () => {
              authCalled = true;
              return makeAuthOk();
            },
            getBusinessesAdminClient: () => DUMMY_ADMIN_CLIENT,
            listOwnerBusinessListings: async () => {
              listCalled = true;
              return { ok: true, listings: [] };
            },
          },
        },
        async (route) => {
          const res = await route.GET(
            new NextRequest(
              `https://rate.vn/api/v1/rate/business/listings?business_id=${BUSINESS_ID}`,
              {
                method: 'GET',
                headers: { origin: DISALLOWED_ORIGIN },
              }
            )
          );
          assert.equal(res.status, 403);
          assertSecurityHeaders(res, 'GET disallowed origin');
          assert.equal(res.headers.get('access-control-allow-origin'), null);
          assert.equal(
            res.headers.get('access-control-allow-credentials'),
            null
          );
          const body = (await res.json()) as Record<string, unknown>;
          assert.deepEqual(body, {
            ok: false,
            error: 'Origin not allowed',
            code: 'ORIGIN_NOT_ALLOWED',
          });
          assert.equal(authCalled, false);
          assert.equal(listCalled, false);
        }
      );
    });

    it('allows origin === null on GET and returns 200 with listings', async () => {
      let capturedOptions: Record<string, unknown> | null = null;

      await withStubbedRouteDeps(
        {
          businesses: {
            authenticateBusinessUser: async () => makeAuthOk(),
            getBusinessesAdminClient: () => DUMMY_ADMIN_CLIENT,
            listOwnerBusinessListings: async (
              _client: unknown,
              _userId: string,
              opts: Record<string, unknown>
            ) => {
              capturedOptions = opts;
              return { ok: true, listings: [makeSampleListing()] };
            },
          },
        },
        async (route) => {
          const res = await route.GET(
            new NextRequest(
              `https://rate.vn/api/v1/rate/business/listings?business_id=${BUSINESS_ID}&status=draft`,
              { method: 'GET' }
            )
          );
          assert.equal(res.status, 200);
          assertSecurityHeaders(res, 'GET null origin');
          assert.equal(res.headers.get('access-control-allow-origin'), null);
          const body = (await res.json()) as Record<string, unknown>;
          assert.deepEqual(body, {
            ok: true,
            data: { listings: [makeSampleListing()] },
          });
          assert.deepEqual(capturedOptions, {
            businessId: BUSINESS_ID,
            status: 'draft',
          });
        }
      );
    });

    it('echoes allowed Origin on GET and OPTIONS with security headers', async () => {
      await withStubbedRouteDeps(
        {
          businesses: {
            authenticateBusinessUser: async () => makeAuthOk(),
            getBusinessesAdminClient: () => DUMMY_ADMIN_CLIENT,
            listOwnerBusinessListings: async () => ({
              ok: true,
              listings: [],
            }),
          },
        },
        async (route) => {
          const optRes = await route.OPTIONS(
            new NextRequest('https://rate.vn/api/v1/rate/business/listings', {
              method: 'OPTIONS',
              headers: { origin: ALLOWED_ORIGIN },
            })
          );
          assert.equal(optRes.status, 204);
          assertSecurityHeaders(optRes, 'OPTIONS allowed origin');
          assert.equal(
            optRes.headers.get('access-control-allow-origin'),
            ALLOWED_ORIGIN
          );

          const getRes = await route.GET(
            new NextRequest(
              `https://rate.vn/api/v1/rate/business/listings?business_id=${BUSINESS_ID}`,
              {
                method: 'GET',
                headers: { origin: ALLOWED_ORIGIN },
              }
            )
          );
          assert.equal(getRes.status, 200);
          assertSecurityHeaders(getRes, 'GET allowed origin');
          assert.equal(
            getRes.headers.get('access-control-allow-origin'),
            ALLOWED_ORIGIN
          );
          assert.equal(
            getRes.headers.get('access-control-allow-credentials'),
            'true'
          );
        }
      );
    });
  });

  describe('2. GET searchParams bounds, throwing getters, and business_id/status validation', () => {
    it('rejects overlong URLs, excess query params, and malformed searchParams with 400 INVALID_QUERY before DB access', async () => {
      let listCalled = false;
      const manyParams = Array.from(
        { length: 33 },
        (_, idx) => `p${idx}=v${idx}`
      ).join('&');

      await withStubbedRouteDeps(
        {
          businesses: {
            authenticateBusinessUser: async () => makeAuthOk(),
            getBusinessesAdminClient: () => DUMMY_ADMIN_CLIENT,
            listOwnerBusinessListings: async () => {
              listCalled = true;
              return { ok: true, listings: [] };
            },
          },
        },
        async (route) => {
          // Excess query param count (> 32)
          const resMany = await route.GET(
            new NextRequest(
              `https://rate.vn/api/v1/rate/business/listings?business_id=${BUSINESS_ID}&${manyParams}`,
              { method: 'GET' }
            )
          );
          assert.equal(resMany.status, 400);
          assertSecurityHeaders(resMany, 'GET >32 query params');
          assert.deepEqual(await resMany.json(), {
            ok: false,
            error: 'Invalid query parameters',
            code: 'INVALID_QUERY',
          });

          // Overlong URL (> 2048 chars)
          const longPad = 'a'.repeat(2_100);
          const resLong = await route.GET(
            new NextRequest(
              `https://rate.vn/api/v1/rate/business/listings?business_id=${BUSINESS_ID}&pad=${longPad}`,
              { method: 'GET' }
            )
          );
          assert.equal(resLong.status, 400);
          assertSecurityHeaders(resLong, 'GET overlong URL');
          assert.deepEqual(await resLong.json(), {
            ok: false,
            error: 'Invalid query parameters',
            code: 'INVALID_QUERY',
          });

          // Non-object nextUrl / malformed searchParams
          const malformedReq = {
            method: 'GET',
            url: `https://rate.vn/api/v1/rate/business/listings?business_id=${BUSINESS_ID}`,
            headers: new Headers({ origin: ALLOWED_ORIGIN }),
            nextUrl: {
              href: `https://rate.vn/api/v1/rate/business/listings?business_id=${BUSINESS_ID}`,
              searchParams: 'not-url-search-params',
            },
          } as unknown as NextRequest;

          const resMalformed = await route.GET(malformedReq);
          assert.equal(resMalformed.status, 400);
          assertSecurityHeaders(resMalformed, 'GET malformed searchParams');
          assert.deepEqual(await resMalformed.json(), {
            ok: false,
            error: 'Invalid query parameters',
            code: 'INVALID_QUERY',
          });
        }
      );

      assert.equal(listCalled, false);
    });

    it('returns sanitized 500 when nextUrl.searchParams getter or entries() throws', async () => {
      await withStubbedRouteDeps(
        {
          businesses: {
            authenticateBusinessUser: async () => makeAuthOk(),
            getBusinessesAdminClient: () => DUMMY_ADMIN_CLIENT,
          },
        },
        async (route) => {
          const throwingSpReq = {
            method: 'GET',
            url: `https://rate.vn/api/v1/rate/business/listings?business_id=${BUSINESS_ID}`,
            headers: new Headers({ origin: ALLOWED_ORIGIN }),
            nextUrl: {
              href: `https://rate.vn/api/v1/rate/business/listings?business_id=${BUSINESS_ID}`,
              get searchParams() {
                throw new Error('searchParams getter secret-db-leak');
              },
            },
          } as unknown as NextRequest;

          const res1 = await route.GET(throwingSpReq);
          assert.equal(res1.status, 500);
          assertSecurityHeaders(res1, 'GET throwing searchParams getter');
          const text1 = await res1.text();
          assert.equal(text1.includes('secret-db-leak'), false);
          assert.deepEqual(JSON.parse(text1), {
            ok: false,
            error: 'Internal server error',
            code: 'INTERNAL_ERROR',
          });

          const throwingEntriesReq = {
            method: 'GET',
            url: `https://rate.vn/api/v1/rate/business/listings?business_id=${BUSINESS_ID}`,
            headers: new Headers({ origin: ALLOWED_ORIGIN }),
            nextUrl: {
              href: `https://rate.vn/api/v1/rate/business/listings?business_id=${BUSINESS_ID}`,
              searchParams: {
                entries() {
                  throw new Error('entries iterator secret-db-leak');
                },
              },
            },
          } as unknown as NextRequest;

          const res2 = await route.GET(throwingEntriesReq);
          assert.equal(res2.status, 500);
          assertSecurityHeaders(res2, 'GET throwing searchParams entries');
          const text2 = await res2.text();
          assert.equal(text2.includes('secret-db-leak'), false);
          assert.deepEqual(JSON.parse(text2), {
            ok: false,
            error: 'Internal server error',
            code: 'INTERNAL_ERROR',
          });
        }
      );
    });

    it('validates business_id (UUID, control chars, length, duplicates) and status before calling listOwnerBusinessListings', async () => {
      let listCalled = false;

      await withStubbedRouteDeps(
        {
          businesses: {
            authenticateBusinessUser: async () => makeAuthOk(),
            getBusinessesAdminClient: () => DUMMY_ADMIN_CLIENT,
            listOwnerBusinessListings: async () => {
              listCalled = true;
              return { ok: true, listings: [] };
            },
          },
        },
        async (route) => {
          const invalidBizUrls = [
            'https://rate.vn/api/v1/rate/business/listings',
            'https://rate.vn/api/v1/rate/business/listings?business_id=%20%20',
            'https://rate.vn/api/v1/rate/business/listings?business_id=not-a-uuid',
            `https://rate.vn/api/v1/rate/business/listings?business_id=${BUSINESS_ID}&business_id=${LISTING_ID}`,
            `https://rate.vn/api/v1/rate/business/listings?business_id=${'a'.repeat(80)}`,
            `https://rate.vn/api/v1/rate/business/listings?business_id=${BUSINESS_ID}%00`,
          ];

          for (const url of invalidBizUrls) {
            const res = await route.GET(
              new NextRequest(url, { method: 'GET' })
            );
            assert.equal(res.status, 400, `expected 400 for ${url}`);
            assertSecurityHeaders(res, `GET invalid business_id ${url}`);
            const body = (await res.json()) as { ok: boolean; code: string };
            assert.equal(body.ok, false);
            assert.equal(body.code, 'INVALID_BUSINESS_ID');
          }

          const invalidStatusUrls = [
            `https://rate.vn/api/v1/rate/business/listings?business_id=${BUSINESS_ID}&status=unknown_status`,
            `https://rate.vn/api/v1/rate/business/listings?business_id=${BUSINESS_ID}&status=draft&status=approved`,
            `https://rate.vn/api/v1/rate/business/listings?business_id=${BUSINESS_ID}&status=${'x'.repeat(70)}`,
            `https://rate.vn/api/v1/rate/business/listings?business_id=${BUSINESS_ID}&status=draft%0A`,
            `https://rate.vn/api/v1/rate/business/listings?business_id=${BUSINESS_ID}&status=__proto__`,
          ];

          for (const url of invalidStatusUrls) {
            const res = await route.GET(
              new NextRequest(url, { method: 'GET' })
            );
            assert.equal(res.status, 400, `expected 400 for ${url}`);
            assertSecurityHeaders(res, `GET invalid status ${url}`);
            const body = (await res.json()) as { ok: boolean; code: string };
            assert.equal(body.ok, false);
            assert.equal(body.code, 'INVALID_STATUS');
          }
        }
      );

      assert.equal(listCalled, false);
    });
  });

  describe('3. CORS sanitization, Retry-After exposure, RateLimit parity (30;w=600), and header failure guards', () => {
    it('exposes Retry-After and preserves RateLimit-Policy 30;w=600 on POST and PATCH across 201, 200, 403, 413, and 429', async () => {
      await withStubbedRouteDeps(
        {
          businesses: {
            authenticateBusinessUser: async () => makeAuthOk(),
            getBusinessesAdminClient: () => DUMMY_ADMIN_CLIENT,
            createOwnerBusinessListing: async () => ({
              ok: true,
              listing: makeSampleListing(),
            }),
            updateOwnerBusinessListing: async () => ({
              ok: true,
              listing: makeSampleListing({ title: 'Updated Phone' }),
            }),
          },
        },
        async (route) => {
          const postOk = await route.POST(
            new NextRequest('https://rate.vn/api/v1/rate/business/listings', {
              method: 'POST',
              headers: {
                origin: ALLOWED_ORIGIN,
                'content-type': 'application/json',
              },
              body: JSON.stringify({
                business_id: BUSINESS_ID,
                relationship_role: 'brand_owner',
                title: 'Wave 162 Flagship Phone',
              }),
            })
          );
          assert.equal(postOk.status, 201);
          assertSecurityHeaders(postOk, 'POST 201', {
            expectMutationExpose: true,
          });
          assert.equal(postOk.headers.get('ratelimit-limit'), '30');
          assert.equal(postOk.headers.get('ratelimit-policy'), '30;w=600');

          const patchOk = await route.PATCH(
            new NextRequest('https://rate.vn/api/v1/rate/business/listings', {
              method: 'PATCH',
              headers: {
                origin: ALLOWED_ORIGIN,
                'content-type': 'application/json',
              },
              body: JSON.stringify({
                listing_id: LISTING_ID,
                title: 'Updated Phone',
              }),
            })
          );
          assert.equal(patchOk.status, 200);
          assertSecurityHeaders(patchOk, 'PATCH 200', {
            expectMutationExpose: true,
          });
          assert.equal(patchOk.headers.get('ratelimit-limit'), '30');
          assert.equal(patchOk.headers.get('ratelimit-policy'), '30;w=600');

          for (const method of ['POST', 'PATCH'] as const) {
            const res403 = await route[method](
              new NextRequest('https://rate.vn/api/v1/rate/business/listings', {
                method,
                headers: { origin: DISALLOWED_ORIGIN },
              })
            );
            assert.equal(res403.status, 403);
            assertSecurityHeaders(res403, `${method} 403`, {
              expectMutationExpose: true,
            });
            assert.equal(res403.headers.get('ratelimit-policy'), '30;w=600');

            const res413 = await route[method](
              new NextRequest('https://rate.vn/api/v1/rate/business/listings', {
                method,
                headers: {
                  origin: ALLOWED_ORIGIN,
                  'content-type': 'application/json',
                  'content-length': '20000',
                },
                body: JSON.stringify({ title: 'x'.repeat(17_000) }),
              })
            );
            assert.equal(res413.status, 413);
            assertSecurityHeaders(res413, `${method} 413`, {
              expectMutationExpose: true,
            });
          }
        }
      );

      // 429 rate limited on POST & PATCH
      await withStubbedRouteDeps(
        {
          businesses: {
            authenticateBusinessUser: async () => makeAuthOk(),
            checkBusinessListingMutationRateLimit: () => ({
              allowed: false,
              limit: 30,
              remaining: 0,
              resetSeconds: 55,
              retryAfterSeconds: 55,
              windowSeconds: 600,
            }),
          },
        },
        async (route) => {
          for (const method of ['POST', 'PATCH'] as const) {
            const res429 = await route[method](
              new NextRequest('https://rate.vn/api/v1/rate/business/listings', {
                method,
                headers: {
                  origin: ALLOWED_ORIGIN,
                  'content-type': 'application/json',
                },
                body: JSON.stringify({ title: 'Throttled' }),
              })
            );
            assert.equal(res429.status, 429);
            assert.equal(res429.headers.get('ratelimit-limit'), '30');
            assert.equal(res429.headers.get('ratelimit-remaining'), '0');
            assert.equal(res429.headers.get('ratelimit-reset'), '55');
            assert.equal(res429.headers.get('retry-after'), '55');
            assert.equal(res429.headers.get('ratelimit-policy'), '30;w=600');
            assertSecurityHeaders(res429, `${method} 429`, {
              expectMutationExpose: true,
            });
          }
        }
      );

      // Real helper returns windowSeconds matching the 30;w=600 policy
      const helperResult = checkBusinessListingMutationRateLimit(USER_ID);
      assert.equal(helperResult.limit, 30);
      assert.equal(helperResult.windowSeconds, 600);
    });

    it('sanitizes wildcard origin, control chars, lone surrogates, mismatched origin echo, and fallback error headers', async () => {
      await withStubbedRouteDeps(
        {
          businesses: {
            buildBusinessApiResponseHeaders: () => ({
              origin: ALLOWED_ORIGIN,
              originAllowed: true,
              headers: {
                'Access-Control-Allow-Origin': '*',
                'X-Bad-Ctrl': 'abc\r\nInjected: yes',
                'X-Bad-Surrogate': 'abc\uD800def',
                'X-Bad-Overlong': 'a'.repeat(600),
                'Bad Header Name': 'value',
                'cache-control': 'public, max-age=3600',
                vary: 'Accept-Encoding',
                'X-Safe-Custom': 'clean-value',
              },
            }),
            authenticateBusinessUser: async () => makeAuthOk(),
            getBusinessesAdminClient: () => DUMMY_ADMIN_CLIENT,
            listOwnerBusinessListings: async () => ({
              ok: true,
              listings: [],
            }),
          },
        },
        async (route) => {
          const res = await route.GET(
            new NextRequest(
              `https://rate.vn/api/v1/rate/business/listings?business_id=${BUSINESS_ID}`,
              {
                method: 'GET',
                headers: { origin: ALLOWED_ORIGIN },
              }
            )
          );
          assert.equal(res.status, 200);
          assertSecurityHeaders(res, 'GET sanitized headers');
          assert.equal(res.headers.get('access-control-allow-origin'), null);
          assert.equal(res.headers.get('x-bad-ctrl'), null);
          assert.equal(res.headers.get('x-bad-surrogate'), null);
          assert.equal(res.headers.get('x-bad-overlong'), null);
          assert.equal(res.headers.get('x-safe-custom'), 'clean-value');
        }
      );

      // Mismatched origin echo stripped even if helper returns another origin
      await withStubbedRouteDeps(
        {
          businesses: {
            buildBusinessApiResponseHeaders: () => ({
              origin: ALLOWED_ORIGIN,
              originAllowed: true,
              headers: {
                'Access-Control-Allow-Origin': DISALLOWED_ORIGIN,
              },
            }),
            authenticateBusinessUser: async () => makeAuthOk(),
            getBusinessesAdminClient: () => DUMMY_ADMIN_CLIENT,
            listOwnerBusinessListings: async () => ({
              ok: true,
              listings: [],
            }),
          },
        },
        async (route) => {
          const res = await route.GET(
            new NextRequest(
              `https://rate.vn/api/v1/rate/business/listings?business_id=${BUSINESS_ID}`,
              {
                method: 'GET',
                headers: { origin: ALLOWED_ORIGIN },
              }
            )
          );
          assert.equal(res.status, 200);
          assertSecurityHeaders(res, 'GET mismatched ACAO stripped');
          assert.equal(res.headers.get('access-control-allow-origin'), null);
        }
      );
    });

    it('fails closed with sanitized 500 when buildBusinessApiResponseHeaders returns a malformed envelope', async () => {
      const malformedCorsEnvelopes: unknown[] = [
        null,
        'invalid',
        { origin: ALLOWED_ORIGIN, originAllowed: 'yes', headers: {} },
        { origin: 123, originAllowed: true, headers: {} },
        { origin: ALLOWED_ORIGIN, originAllowed: true, headers: null },
        Object.defineProperty({ originAllowed: true, headers: {} }, 'origin', {
          enumerable: true,
          get() {
            throw new Error('cors origin getter boom');
          },
        }),
      ];

      for (const badEnvelope of malformedCorsEnvelopes) {
        await withStubbedRouteDeps(
          {
            businesses: {
              buildBusinessApiResponseHeaders: () => badEnvelope,
            },
          },
          async (route) => {
            const res = await route.GET(
              new NextRequest(
                `https://rate.vn/api/v1/rate/business/listings?business_id=${BUSINESS_ID}`,
                { method: 'GET' }
              )
            );
            assert.equal(res.status, 500);
            assertSecurityHeaders(res, 'GET malformed CORS envelope');
            assert.deepEqual(await res.json(), {
              ok: false,
              error: 'Internal server error',
              code: 'INTERNAL_ERROR',
            });
          }
        );
      }
    });

    it('handles frozen/immutable auth rejection response headers without crashing', async () => {
      const immutableResponse = new Response(
        JSON.stringify({
          ok: false,
          error: 'Unauthorized',
          code: 'UNAUTHORIZED',
        }),
        {
          status: 401,
          headers: { 'content-type': 'application/json' },
        }
      );
      Object.defineProperty(immutableResponse.headers, 'set', {
        value() {
          throw new TypeError('Headers are immutable');
        },
      });

      await withStubbedRouteDeps(
        {
          businesses: {
            authenticateBusinessUser: async () => ({
              ok: false,
              response: immutableResponse,
            }),
          },
        },
        async (route) => {
          const res = await route.POST(
            new NextRequest('https://rate.vn/api/v1/rate/business/listings', {
              method: 'POST',
              headers: {
                origin: ALLOWED_ORIGIN,
                'content-type': 'application/json',
              },
              body: JSON.stringify({ title: 'Test' }),
            })
          );
          assert.equal(res.status, 401);
          assertSecurityHeaders(res, 'POST immutable auth headers', {
            expectMutationExpose: true,
          });
        }
      );
    });
  });

  describe('4. POST & PATCH body field guards (plain-record, Object.hasOwn, prototype keys, throwing getters)', () => {
    it('rejects non-plain records, own __proto__/constructor/prototype keys, and throwing getters with 400 INVALID_BODY', async () => {
      let createCalled = false;
      let updateCalled = false;

      class CustomListingPayload {
        business_id = BUSINESS_ID;
        listing_id = LISTING_ID;
        title = 'Class Listing';
      }

      const throwingGetterPayload: Record<string, unknown> = {
        business_id: BUSINESS_ID,
        listing_id: LISTING_ID,
      };
      Object.defineProperty(throwingGetterPayload, 'title', {
        enumerable: true,
        get() {
          throw new Error('getter explosion secret-token-5557');
        },
      });

      const writeOnlyPayload: Record<string, unknown> = {
        business_id: BUSINESS_ID,
        listing_id: LISTING_ID,
      };
      Object.defineProperty(writeOnlyPayload, 'title', {
        enumerable: true,
        set() {
          // write-only accessor
        },
      });

      const protoKeyPayload = JSON.parse(
        `{"__proto__":{"polluted":true},"business_id":"${BUSINESS_ID}","listing_id":"${LISTING_ID}","title":"Listing"}`
      ) as Record<string, unknown>;

      const constructorKeyPayload = {
        constructor: { prototype: { polluted: true } },
        business_id: BUSINESS_ID,
        listing_id: LISTING_ID,
        title: 'Listing',
      };

      const prototypeKeyPayload = {
        prototype: { polluted: true },
        business_id: BUSINESS_ID,
        listing_id: LISTING_ID,
        title: 'Listing',
      };

      const delegatedPayload = Object.create({
        business_id: BUSINESS_ID,
        listing_id: LISTING_ID,
        title: 'Inherited Listing',
      });

      const badPayloads: unknown[] = [
        null,
        undefined,
        'string-body',
        42,
        ['array'],
        new CustomListingPayload(),
        delegatedPayload,
        protoKeyPayload,
        constructorKeyPayload,
        prototypeKeyPayload,
        throwingGetterPayload,
        writeOnlyPayload,
      ];

      for (const badPayload of badPayloads) {
        resetBusinessesRateLimitersForTests();
        await withStubbedRouteDeps(
          {
            businesses: {
              authenticateBusinessUser: async () => makeAuthOk(),
              getBusinessesAdminClient: () => DUMMY_ADMIN_CLIENT,
              createOwnerBusinessListing: async () => {
                createCalled = true;
                return { ok: true, listing: makeSampleListing() };
              },
              updateOwnerBusinessListing: async () => {
                updateCalled = true;
                return { ok: true, listing: makeSampleListing() };
              },
            },
            apiHandler: {
              readBoundedJsonBody: async () => ({
                tooLarge: false,
                value: badPayload,
              }),
            },
          },
          async (route) => {
            for (const method of ['POST', 'PATCH'] as const) {
              const res = await route[method](
                new NextRequest(
                  'https://rate.vn/api/v1/rate/business/listings',
                  {
                    method,
                    headers: {
                      origin: ALLOWED_ORIGIN,
                      'content-type': 'application/json',
                    },
                    body: '{}',
                  }
                )
              );
              assert.equal(res.status, 400);
              assertSecurityHeaders(res, `${method} bad body`, {
                expectMutationExpose: true,
              });
              const text = await res.text();
              assert.equal(text.includes('secret-token-5557'), false);
              assert.deepEqual(JSON.parse(text), {
                ok: false,
                error: 'Invalid request body',
                code: 'INVALID_BODY',
              });
            }
          }
        );
      }

      assert.equal(createCalled, false);
      assert.equal(updateCalled, false);
    });

    it('never reads polluted Object.prototype fields on POST or PATCH', async () => {
      const proto = Object.prototype as Record<string, unknown>;
      const capturedInputs: Record<string, unknown>[] = [];

      await withStubbedRouteDeps(
        {
          businesses: {
            authenticateBusinessUser: async () => makeAuthOk(),
            getBusinessesAdminClient: () => DUMMY_ADMIN_CLIENT,
            createOwnerBusinessListing: async (
              _client: unknown,
              _userId: string,
              input: Record<string, unknown>
            ) => {
              capturedInputs.push({
                method: 'POST',
                business_id: input.business_id,
                title: input.title,
                submit_for_review: input.submit_for_review,
              });
              return {
                ok: false,
                status: 400,
                code: 'INVALID_BUSINESS_ID',
                error: 'Invalid business_id.',
              };
            },
            updateOwnerBusinessListing: async (
              _client: unknown,
              _userId: string,
              input: Record<string, unknown>
            ) => {
              capturedInputs.push({
                method: 'PATCH',
                listing_id: input.listing_id,
                action: input.action,
                title: input.title,
              });
              return {
                ok: false,
                status: 400,
                code: 'INVALID_LISTING_ID',
                error: 'Invalid listing_id.',
              };
            },
          },
        },
        async (route) => {
          proto.business_id = BUSINESS_ID;
          proto.listing_id = LISTING_ID;
          proto.title = 'Polluted Title';
          proto.action = 'submit';
          proto.submit_for_review = true;
          try {
            const postRes = await route.POST(
              new NextRequest('https://rate.vn/api/v1/rate/business/listings', {
                method: 'POST',
                headers: { 'content-type': 'application/json' },
                body: JSON.stringify({ relationship_role: 'brand_owner' }),
              })
            );
            assert.equal(postRes.status, 400);

            const patchRes = await route.PATCH(
              new NextRequest('https://rate.vn/api/v1/rate/business/listings', {
                method: 'PATCH',
                headers: { 'content-type': 'application/json' },
                body: JSON.stringify({}),
              })
            );
            assert.equal(patchRes.status, 400);
          } finally {
            delete proto.business_id;
            delete proto.listing_id;
            delete proto.title;
            delete proto.action;
            delete proto.submit_for_review;
          }
        }
      );

      assert.deepEqual(capturedInputs, [
        {
          method: 'POST',
          business_id: undefined,
          title: undefined,
          submit_for_review: undefined,
        },
        {
          method: 'PATCH',
          listing_id: undefined,
          action: undefined,
          title: undefined,
        },
      ]);
    });
  });

  describe('5. log.error exception guard', () => {
    it('returns sanitized 500 when both handler logic and log.error throw on OPTIONS, GET, POST, and PATCH', async () => {
      await withStubbedRouteDeps(
        {
          logger: {
            createLogger: () => ({
              error() {
                throw new Error('logger transport crashed');
              },
              warn() {},
              info() {},
              debug() {},
            }),
            serializeError: () => {
              throw new Error('serializeError crashed');
            },
          },
          businesses: {
            buildBusinessApiResponseHeaders: () => {
              throw new Error('boom secret-db-credential');
            },
          },
        },
        async (route) => {
          for (const method of ['OPTIONS', 'GET', 'POST', 'PATCH'] as const) {
            const res = await route[method](
              new NextRequest('https://rate.vn/api/v1/rate/business/listings', {
                method,
              })
            );
            assert.equal(res.status, 500);
            assertSecurityHeaders(res, `${method} throwing logger`);
            const text = await res.text();
            assert.equal(text.includes('secret-db-credential'), false);
            assert.equal(text.includes('logger transport crashed'), false);
            assert.deepEqual(JSON.parse(text), {
              ok: false,
              error: 'Internal server error',
              code: 'INTERNAL_ERROR',
            });
          }
        }
      );
    });
  });

  describe('6. Helper & service result envelope validation and HTTP status clamping', () => {
    it('fails closed with 500 on malformed auth envelopes across GET, POST, and PATCH', async () => {
      const badAuthEnvelopes: unknown[] = [
        null,
        'nope',
        { ok: 'true', userId: USER_ID },
        { ok: true, userId: '' },
        { ok: true, userId: '   ' },
        { ok: true, userId: 'bad\nuser' },
        { ok: true, userId: 'bad\uD800user' },
        { ok: true, userId: 'a'.repeat(200) },
        { ok: false, response: null },
        { ok: false, response: { status: 401 } },
        {
          ok: false,
          response: new Response(JSON.stringify({ ok: true }), { status: 200 }),
        },
        {
          ok: false,
          response: new Response(null, { status: 302 }),
        },
        Object.defineProperty({ ok: true }, 'userId', {
          enumerable: true,
          get() {
            throw new Error('auth userId getter boom');
          },
        }),
      ];

      for (const badAuth of badAuthEnvelopes) {
        await withStubbedRouteDeps(
          {
            businesses: {
              authenticateBusinessUser: async () => badAuth,
              getBusinessesAdminClient: () => DUMMY_ADMIN_CLIENT,
            },
          },
          async (route) => {
            for (const method of ['GET', 'POST', 'PATCH'] as const) {
              const res = await route[method](
                new NextRequest(
                  `https://rate.vn/api/v1/rate/business/listings?business_id=${BUSINESS_ID}`,
                  {
                    method,
                    headers: {
                      origin: ALLOWED_ORIGIN,
                      ...(method !== 'GET'
                        ? { 'content-type': 'application/json' }
                        : {}),
                    },
                    ...(method !== 'GET' ? { body: '{}' } : {}),
                  }
                )
              );
              assert.equal(res.status, 500);
              assertSecurityHeaders(res, `${method} malformed auth`, {
                expectMutationExpose: method !== 'GET',
              });
              assert.deepEqual(await res.json(), {
                ok: false,
                error: 'Internal server error',
                code: 'INTERNAL_ERROR',
              });
            }
          }
        );
      }
    });

    it('fails closed with 500 on malformed limit envelopes and clamps non-finite/negative/excess retryAfterSeconds on POST and PATCH', async () => {
      const badLimits: unknown[] = [
        null,
        { allowed: 'yes' },
        Object.defineProperty({ allowed: true }, 'retryAfterSeconds', {
          enumerable: true,
          get() {
            throw new Error('limit getter boom');
          },
        }),
        Object.defineProperty({ allowed: true }, 'windowSeconds', {
          enumerable: true,
          get() {
            throw new Error('windowSeconds getter boom');
          },
        }),
      ];

      for (const badLimit of badLimits) {
        await withStubbedRouteDeps(
          {
            businesses: {
              authenticateBusinessUser: async () => makeAuthOk(),
              checkBusinessListingMutationRateLimit: () => badLimit,
            },
          },
          async (route) => {
            for (const method of ['POST', 'PATCH'] as const) {
              const res = await route[method](
                new NextRequest(
                  'https://rate.vn/api/v1/rate/business/listings',
                  {
                    method,
                    headers: {
                      origin: ALLOWED_ORIGIN,
                      'content-type': 'application/json',
                    },
                    body: '{}',
                  }
                )
              );
              assert.equal(res.status, 500);
              assertSecurityHeaders(res, `${method} malformed limit`, {
                expectMutationExpose: true,
              });
            }
          }
        );
      }

      // Clamps extreme/Infinity retryAfterSeconds and windowSeconds to upper bound 86400
      await withStubbedRouteDeps(
        {
          businesses: {
            authenticateBusinessUser: async () => makeAuthOk(),
            checkBusinessListingMutationRateLimit: () => ({
              allowed: false,
              limit: Number.NaN,
              remaining: -5,
              resetSeconds: 999_999,
              retryAfterSeconds: Number.POSITIVE_INFINITY,
              windowSeconds: 999_999,
            }),
          },
        },
        async (route) => {
          const res = await route.POST(
            new NextRequest('https://rate.vn/api/v1/rate/business/listings', {
              method: 'POST',
              headers: {
                origin: ALLOWED_ORIGIN,
                'content-type': 'application/json',
              },
              body: '{}',
            })
          );
          assert.equal(res.status, 429);
          assert.equal(res.headers.get('ratelimit-limit'), '30');
          assert.equal(res.headers.get('ratelimit-policy'), '30;w=86400');
          assert.equal(res.headers.get('retry-after'), '86400');
          assertSecurityHeaders(res, 'POST clamped upper 429', {
            expectMutationExpose: true,
          });
        }
      );

      // Clamps non-positive / fractional retryAfterSeconds and invalid windowSeconds
      await withStubbedRouteDeps(
        {
          businesses: {
            authenticateBusinessUser: async () => makeAuthOk(),
            checkBusinessListingMutationRateLimit: () => ({
              allowed: false,
              limit: 30,
              remaining: 0,
              resetSeconds: 0.2,
              retryAfterSeconds: -10,
              windowSeconds: 0.2,
            }),
          },
        },
        async (route) => {
          const res = await route.PATCH(
            new NextRequest('https://rate.vn/api/v1/rate/business/listings', {
              method: 'PATCH',
              headers: {
                origin: ALLOWED_ORIGIN,
                'content-type': 'application/json',
              },
              body: '{}',
            })
          );
          assert.equal(res.status, 429);
          assert.equal(res.headers.get('retry-after'), '1');
          assert.equal(res.headers.get('ratelimit-reset'), '1');
          assert.equal(res.headers.get('ratelimit-policy'), '30;w=600');
          assertSecurityHeaders(res, 'PATCH clamped lower 429', {
            expectMutationExpose: true,
          });
        }
      );

      // Ignores prototype-polluted windowSeconds and falls back to 600
      const proto = Object.prototype as Record<string, unknown>;
      await withStubbedRouteDeps(
        {
          businesses: {
            authenticateBusinessUser: async () => makeAuthOk(),
            checkBusinessListingMutationRateLimit: () => ({
              allowed: false,
              limit: 30,
              remaining: 0,
              resetSeconds: 30,
              retryAfterSeconds: 30,
            }),
          },
        },
        async (route) => {
          proto.windowSeconds = 123;
          try {
            const res = await route.POST(
              new NextRequest('https://rate.vn/api/v1/rate/business/listings', {
                method: 'POST',
                headers: {
                  origin: ALLOWED_ORIGIN,
                  'content-type': 'application/json',
                },
                body: '{}',
              })
            );
            assert.equal(res.status, 429);
            assert.equal(res.headers.get('ratelimit-policy'), '30;w=600');
            assertSecurityHeaders(res, 'POST polluted windowSeconds 429', {
              expectMutationExpose: true,
            });
          } finally {
            delete proto.windowSeconds;
          }
        }
      );
    });

    it('fails closed with 500 on malformed bodyResult envelopes on POST and PATCH', async () => {
      const badBodyEnvelopes: unknown[] = [
        null,
        'bad',
        { tooLarge: 'false', value: {} },
        Object.defineProperty({ tooLarge: false }, 'value', {
          enumerable: true,
          get() {
            throw new Error('bodyResult value getter boom');
          },
        }),
      ];

      for (const badBody of badBodyEnvelopes) {
        await withStubbedRouteDeps(
          {
            businesses: {
              authenticateBusinessUser: async () => makeAuthOk(),
            },
            apiHandler: {
              readBoundedJsonBody: async () => badBody,
            },
          },
          async (route) => {
            for (const method of ['POST', 'PATCH'] as const) {
              const res = await route[method](
                new NextRequest(
                  'https://rate.vn/api/v1/rate/business/listings',
                  {
                    method,
                    headers: {
                      origin: ALLOWED_ORIGIN,
                      'content-type': 'application/json',
                    },
                    body: '{}',
                  }
                )
              );
              assert.equal(res.status, 500);
              assertSecurityHeaders(res, `${method} malformed bodyResult`, {
                expectMutationExpose: true,
              });
            }
          }
        );
      }
    });

    it('clamps out-of-range service error statuses into 400..599 and sanitizes error/code fields across GET, POST, and PATCH', async () => {
      const adversarialErrorResults: unknown[] = [
        {
          ok: false,
          status: 200,
          code: 'BAD\r\nCODE',
          error: 'err\uD800\nmsg',
        },
        { ok: false, status: 399, code: 'bad code!', error: '   ' },
        { ok: false, status: 600, code: 'VALID_CODE', error: 'Upstream fail' },
        { ok: false, status: 999, code: 'OVERFLOW', error: 'Too high' },
        { ok: false, status: Number.NaN, code: 'NAN_STATUS', error: 'NaN' },
        { ok: false, status: 404.5, code: 'FLOAT_STATUS', error: 'Float' },
        { ok: false, status: '403', code: 'STR_STATUS', error: 'String' },
      ];

      for (const errResult of adversarialErrorResults) {
        resetBusinessesRateLimitersForTests();
        await withStubbedRouteDeps(
          {
            businesses: {
              authenticateBusinessUser: async () => makeAuthOk(),
              getBusinessesAdminClient: () => DUMMY_ADMIN_CLIENT,
              listOwnerBusinessListings: async () => errResult,
              createOwnerBusinessListing: async () => errResult,
              updateOwnerBusinessListing: async () => errResult,
            },
          },
          async (route) => {
            for (const method of ['GET', 'POST', 'PATCH'] as const) {
              const res = await route[method](
                new NextRequest(
                  `https://rate.vn/api/v1/rate/business/listings?business_id=${BUSINESS_ID}`,
                  {
                    method,
                    headers: {
                      origin: ALLOWED_ORIGIN,
                      ...(method !== 'GET'
                        ? { 'content-type': 'application/json' }
                        : {}),
                    },
                    ...(method !== 'GET' ? { body: JSON.stringify({}) } : {}),
                  }
                )
              );
              assert.equal(res.status, 500);
              assertSecurityHeaders(res, `${method} clamped error`, {
                expectMutationExpose: method !== 'GET',
              });
              const body = (await res.json()) as {
                ok: boolean;
                error: string;
                code: string;
              };
              assert.equal(body.ok, false);
              assert.match(body.code, /^[A-Za-z0-9_]{1,64}$/);
              assert.ok(body.error.length > 0 && body.error.length <= 240);
              assert.equal(/[\r\n\uD800-\uDFFF]/.test(body.error), false);
            }
          }
        );
      }

      // Valid 4xx/5xx error statuses remain preserved
      await withStubbedRouteDeps(
        {
          businesses: {
            authenticateBusinessUser: async () => makeAuthOk(),
            getBusinessesAdminClient: () => DUMMY_ADMIN_CLIENT,
            createOwnerBusinessListing: async () => ({
              ok: false,
              status: 409,
              code: 'LISTING_ALREADY_EXISTS',
              error: 'Listing already exists.',
            }),
          },
        },
        async (route) => {
          const res = await route.POST(
            new NextRequest('https://rate.vn/api/v1/rate/business/listings', {
              method: 'POST',
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify({ business_id: BUSINESS_ID }),
            })
          );
          assert.equal(res.status, 409);
          assert.deepEqual(await res.json(), {
            ok: false,
            error: 'Listing already exists.',
            code: 'LISTING_ALREADY_EXISTS',
          });
        }
      );
    });

    it('rejects malformed GET listings success payloads (non-array, sparse, throwing getter, non-plain row, oversized) with 500', async () => {
      const sparseArray: unknown[] = [];
      sparseArray[1] = makeSampleListing();

      const throwingArray: unknown[] = [makeSampleListing()];
      Object.defineProperty(throwingArray, '1', {
        enumerable: true,
        get() {
          throw new Error('listing row getter boom');
        },
      });
      throwingArray.length = 2;

      const protoRow = JSON.parse('{"__proto__":{"x":1},"id":"1"}') as Record<
        string,
        unknown
      >;
      const oversized = Array.from({ length: 1_001 }, (_, idx) =>
        makeSampleListing({ id: `row-${idx}` })
      );

      const badListResults: unknown[] = [
        null,
        { ok: 'true', listings: [] },
        { ok: true, listings: 'not-array' },
        { ok: true, listings: null },
        { ok: true, listings: {} },
        { ok: true, listings: sparseArray },
        { ok: true, listings: throwingArray },
        { ok: true, listings: [protoRow] },
        { ok: true, listings: ['not-obj'] },
        { ok: true, listings: oversized },
      ];

      for (const badResult of badListResults) {
        await withStubbedRouteDeps(
          {
            businesses: {
              authenticateBusinessUser: async () => makeAuthOk(),
              getBusinessesAdminClient: () => DUMMY_ADMIN_CLIENT,
              listOwnerBusinessListings: async () => badResult,
            },
          },
          async (route) => {
            const res = await route.GET(
              new NextRequest(
                `https://rate.vn/api/v1/rate/business/listings?business_id=${BUSINESS_ID}`,
                { method: 'GET' }
              )
            );
            assert.equal(res.status, 500);
            assertSecurityHeaders(res, 'GET malformed listings payload');
            assert.deepEqual(await res.json(), {
              ok: false,
              error: 'Internal server error',
              code: 'INTERNAL_ERROR',
            });
          }
        );
      }
    });

    it('rejects malformed POST and PATCH listing success payloads (non-plain record, own __proto__, throwing getter) with 500', async () => {
      class ListingClass {
        id = LISTING_ID;
      }
      const protoListing = JSON.parse(
        '{"__proto__":{"x":1},"id":"1"}'
      ) as Record<string, unknown>;
      const badMutationResults: unknown[] = [
        null,
        { ok: true, listing: null },
        { ok: true, listing: ['not-record'] },
        { ok: true, listing: new ListingClass() },
        { ok: true, listing: protoListing },
        Object.defineProperty({ ok: true }, 'listing', {
          enumerable: true,
          get() {
            throw new Error('listing getter boom');
          },
        }),
      ];

      for (const badResult of badMutationResults) {
        await withStubbedRouteDeps(
          {
            businesses: {
              authenticateBusinessUser: async () => makeAuthOk(),
              getBusinessesAdminClient: () => DUMMY_ADMIN_CLIENT,
              createOwnerBusinessListing: async () => badResult,
              updateOwnerBusinessListing: async () => badResult,
            },
          },
          async (route) => {
            for (const method of ['POST', 'PATCH'] as const) {
              const res = await route[method](
                new NextRequest(
                  'https://rate.vn/api/v1/rate/business/listings',
                  {
                    method,
                    headers: {
                      origin: ALLOWED_ORIGIN,
                      'content-type': 'application/json',
                    },
                    body: JSON.stringify({ business_id: BUSINESS_ID }),
                  }
                )
              );
              assert.equal(res.status, 500);
              assertSecurityHeaders(res, `${method} malformed listing`, {
                expectMutationExpose: true,
              });
              assert.deepEqual(await res.json(), {
                ok: false,
                error: 'Internal server error',
                code: 'INTERNAL_ERROR',
              });
            }
          }
        );
      }
    });
  });
});
