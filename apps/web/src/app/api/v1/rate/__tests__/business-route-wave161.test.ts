import assert from 'node:assert/strict';
import Module from 'node:module';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { NextRequest } from 'next/server';
import {
  checkBusinessMutationRateLimit,
  resetBusinessesRateLimitersForTests,
  resetBusinessesTestOverrides,
  type BusinessesClient,
} from '@/server/rate/businesses';
import type { AuthenticatedRateRequest } from '@/server/rate/request-auth';
import * as businessRoute from '../business/route';

const USER_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaa5545';
const BUSINESS_ID = '11111111-1111-4111-8111-111111115545';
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

function makeSampleBusiness(
  overrides: Record<string, unknown> = {}
): Record<string, unknown> {
  return {
    id: BUSINESS_ID,
    slug: 'wave161-store-vn',
    name: 'Wave 161 Store',
    primary_type: 'seller',
    business_roles: ['seller'],
    verification_status: 'pending',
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
  fn: (route: typeof businessRoute) => Promise<void>
): Promise<void> {
  const routePath = require.resolve('../business/route');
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
    const isolatedRoute = require('../business/route') as typeof businessRoute;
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

describe('Wave 161: /api/v1/rate/business hardening (DOS/Rate#5545)', () => {
  it('exports only valid Next.js HTTP method handlers', () => {
    assert.deepEqual(Object.keys(businessRoute).sort(), [
      'GET',
      'OPTIONS',
      'PATCH',
      'POST',
    ]);
  });

  describe('1. GET Origin allowlist enforcement & null-origin preservation', () => {
    it('rejects disallowed Origin on GET with 403 ORIGIN_NOT_ALLOWED before auth or DB access', async () => {
      let authCalled = false;
      let workspaceCalled = false;
      await withStubbedRouteDeps(
        {
          businesses: {
            authenticateBusinessUser: async () => {
              authCalled = true;
              return makeAuthOk();
            },
            getBusinessesAdminClient: () => DUMMY_ADMIN_CLIENT,
            getOwnerBusinessWorkspace: async () => {
              workspaceCalled = true;
              return {
                ok: true,
                businesses: [],
                legacy_claims: [],
                reviews: [],
              };
            },
          },
        },
        async (route) => {
          const res = await route.GET(
            new NextRequest('https://rate.vn/api/v1/rate/business', {
              method: 'GET',
              headers: { origin: DISALLOWED_ORIGIN },
            })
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
          assert.equal(workspaceCalled, false);
        }
      );
    });

    it('allows origin === null on GET and returns 200 with businesses, legacy_claims, reviews, and optional reviews_degraded', async () => {
      await withStubbedRouteDeps(
        {
          businesses: {
            authenticateBusinessUser: async () => makeAuthOk(),
            getBusinessesAdminClient: () => DUMMY_ADMIN_CLIENT,
            getOwnerBusinessWorkspace: async () => ({
              ok: true,
              businesses: [makeSampleBusiness()],
              legacy_claims: [{ id: 'claim-1', status: 'pending' }],
              reviews: [{ id: 'rev-1', rating_star: 5 }],
              reviews_degraded: true,
            }),
          },
        },
        async (route) => {
          const res = await route.GET(
            new NextRequest('https://rate.vn/api/v1/rate/business', {
              method: 'GET',
            })
          );
          assert.equal(res.status, 200);
          assertSecurityHeaders(res, 'GET null origin');
          assert.equal(res.headers.get('access-control-allow-origin'), null);
          const body = (await res.json()) as Record<string, unknown>;
          assert.deepEqual(body, {
            ok: true,
            data: {
              businesses: [makeSampleBusiness()],
              legacy_claims: [{ id: 'claim-1', status: 'pending' }],
              reviews: [{ id: 'rev-1', rating_star: 5 }],
              reviews_degraded: true,
            },
          });
        }
      );
    });

    it('omits reviews_degraded when false or undefined and echoes allowed Origin on GET', async () => {
      await withStubbedRouteDeps(
        {
          businesses: {
            authenticateBusinessUser: async () => makeAuthOk(),
            getBusinessesAdminClient: () => DUMMY_ADMIN_CLIENT,
            getOwnerBusinessWorkspace: async () => ({
              ok: true,
              businesses: [],
              legacy_claims: [],
              reviews: [],
              reviews_degraded: false,
            }),
          },
        },
        async (route) => {
          const res = await route.GET(
            new NextRequest('https://rate.vn/api/v1/rate/business', {
              method: 'GET',
              headers: { origin: ALLOWED_ORIGIN },
            })
          );
          assert.equal(res.status, 200);
          assertSecurityHeaders(res, 'GET allowed origin');
          assert.equal(
            res.headers.get('access-control-allow-origin'),
            ALLOWED_ORIGIN
          );
          assert.equal(
            res.headers.get('access-control-allow-credentials'),
            'true'
          );
          const body = (await res.json()) as {
            ok: boolean;
            data: Record<string, unknown>;
          };
          assert.equal(body.ok, true);
          assert.equal(Object.hasOwn(body.data, 'reviews_degraded'), false);
        }
      );
    });
  });

  describe('2. CORS sanitization, Retry-After header exposure, and header failure guards', () => {
    it('exposes Retry-After in Access-Control-Expose-Headers on POST and PATCH across success, 400, 401, 403, 413, 429, and 503', async () => {
      await withStubbedRouteDeps(
        {
          businesses: {
            authenticateBusinessUser: async () => makeAuthOk(),
            getBusinessesAdminClient: () => DUMMY_ADMIN_CLIENT,
            createOwnerBusiness: async () => ({
              ok: true,
              business: makeSampleBusiness(),
            }),
            updateOwnerBusiness: async () => ({
              ok: true,
              business: makeSampleBusiness({ name: 'Updated Store' }),
            }),
          },
        },
        async (route) => {
          // 201 POST
          const postOk = await route.POST(
            new NextRequest('https://rate.vn/api/v1/rate/business', {
              method: 'POST',
              headers: {
                origin: ALLOWED_ORIGIN,
                'content-type': 'application/json',
              },
              body: JSON.stringify({
                name: 'Wave 161 Store',
                primary_type: 'seller',
                website_url: 'https://wave161.vn',
              }),
            })
          );
          assert.equal(postOk.status, 201);
          assertSecurityHeaders(postOk, 'POST 201', {
            expectMutationExpose: true,
          });

          // 200 PATCH
          const patchOk = await route.PATCH(
            new NextRequest('https://rate.vn/api/v1/rate/business', {
              method: 'PATCH',
              headers: {
                origin: ALLOWED_ORIGIN,
                'content-type': 'application/json',
              },
              body: JSON.stringify({
                business_id: BUSINESS_ID,
                name: 'Updated Store',
              }),
            })
          );
          assert.equal(patchOk.status, 200);
          assertSecurityHeaders(patchOk, 'PATCH 200', {
            expectMutationExpose: true,
          });

          // 403 disallowed origin on POST & PATCH
          for (const method of ['POST', 'PATCH'] as const) {
            const res403 = await route[method](
              new NextRequest('https://rate.vn/api/v1/rate/business', {
                method,
                headers: { origin: DISALLOWED_ORIGIN },
              })
            );
            assert.equal(res403.status, 403);
            assertSecurityHeaders(res403, `${method} 403`, {
              expectMutationExpose: true,
            });
          }

          // 413 payload too large on POST & PATCH
          for (const method of ['POST', 'PATCH'] as const) {
            const res413 = await route[method](
              new NextRequest('https://rate.vn/api/v1/rate/business', {
                method,
                headers: {
                  origin: ALLOWED_ORIGIN,
                  'content-type': 'application/json',
                  'content-length': '20000',
                },
                body: JSON.stringify({ name: 'x'.repeat(17_000) }),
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
            checkBusinessMutationRateLimit: () => ({
              allowed: false,
              limit: 15,
              remaining: 0,
              resetSeconds: 42,
              retryAfterSeconds: 42,
              windowSeconds: 600,
            }),
          },
        },
        async (route) => {
          for (const method of ['POST', 'PATCH'] as const) {
            const res429 = await route[method](
              new NextRequest('https://rate.vn/api/v1/rate/business', {
                method,
                headers: {
                  origin: ALLOWED_ORIGIN,
                  'content-type': 'application/json',
                },
                body: JSON.stringify({ name: 'Rate Limited' }),
              })
            );
            assert.equal(res429.status, 429);
            assert.equal(res429.headers.get('ratelimit-limit'), '15');
            assert.equal(res429.headers.get('ratelimit-remaining'), '0');
            assert.equal(res429.headers.get('ratelimit-reset'), '42');
            assert.equal(res429.headers.get('ratelimit-policy'), '15;w=600');
            assert.equal(res429.headers.get('retry-after'), '42');
            assertSecurityHeaders(res429, `${method} 429`, {
              expectMutationExpose: true,
            });
          }
        }
      );

      // Real helper returns windowSeconds matching the 15;w=600 policy
      const helperResult = checkBusinessMutationRateLimit(USER_ID);
      assert.equal(helperResult.limit, 15);
      assert.equal(helperResult.windowSeconds, 600);
    });

    it('sanitizes control chars, lone surrogates, wildcard origin, and disallowed origin echoes from CORS headers', async () => {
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
            getOwnerBusinessWorkspace: async () => ({
              ok: true,
              businesses: [],
              legacy_claims: [],
              reviews: [],
            }),
          },
        },
        async (route) => {
          const res = await route.GET(
            new NextRequest('https://rate.vn/api/v1/rate/business', {
              method: 'GET',
              headers: { origin: ALLOWED_ORIGIN },
            })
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

      // Disallowed origin must never echo ACAO/ACAC even if helper returned them
      await withStubbedRouteDeps(
        {
          businesses: {
            buildBusinessApiResponseHeaders: () => ({
              origin: DISALLOWED_ORIGIN,
              originAllowed: false,
              headers: {
                'Access-Control-Allow-Origin': DISALLOWED_ORIGIN,
                'Access-Control-Allow-Credentials': 'true',
              },
            }),
          },
        },
        async (route) => {
          const res = await route.OPTIONS(
            new NextRequest('https://rate.vn/api/v1/rate/business', {
              method: 'OPTIONS',
              headers: { origin: DISALLOWED_ORIGIN },
            })
          );
          assert.equal(res.status, 403);
          assertSecurityHeaders(res, 'OPTIONS stripped disallowed ACAO');
          assert.equal(res.headers.get('access-control-allow-origin'), null);
          assert.equal(
            res.headers.get('access-control-allow-credentials'),
            null
          );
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
              new NextRequest('https://rate.vn/api/v1/rate/business', {
                method: 'GET',
              })
            );
            assert.equal(res.status, 500);
            assertSecurityHeaders(res, 'GET malformed CORS envelope');
            const body = (await res.json()) as Record<string, unknown>;
            assert.deepEqual(body, {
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
            new NextRequest('https://rate.vn/api/v1/rate/business', {
              method: 'POST',
              headers: {
                origin: ALLOWED_ORIGIN,
                'content-type': 'application/json',
              },
              body: JSON.stringify({ name: 'Test' }),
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

  describe('3. POST & PATCH body field guards (isPlainRecord, Object.hasOwn, throwing getters, prototype pollution)', () => {
    it('rejects non-plain records, own __proto__/constructor/prototype keys, and throwing getters with 400 INVALID_BODY', async () => {
      let createCalled = false;
      let updateCalled = false;

      class CustomPayload {
        name = 'Class Biz';
        business_id = BUSINESS_ID;
      }

      const throwingGetterPayload: Record<string, unknown> = {
        business_id: BUSINESS_ID,
      };
      Object.defineProperty(throwingGetterPayload, 'name', {
        enumerable: true,
        get() {
          throw new Error('getter explosion secret-token-123');
        },
      });

      const writeOnlyPayload: Record<string, unknown> = {
        business_id: BUSINESS_ID,
      };
      Object.defineProperty(writeOnlyPayload, 'name', {
        enumerable: true,
        set() {
          // write-only setter
        },
      });

      const protoKeyPayload = JSON.parse(
        '{"__proto__":{"polluted":true},"name":"Biz","business_id":"11111111-1111-4111-8111-111111115545"}'
      ) as Record<string, unknown>;

      const constructorKeyPayload = {
        constructor: { prototype: { polluted: true } },
        name: 'Biz',
        business_id: BUSINESS_ID,
      };

      const delegatedPayload = Object.create({
        name: 'Inherited Biz',
        business_id: BUSINESS_ID,
      });

      const sparseRoles: unknown[] = [];
      sparseRoles[2] = 'seller';

      const throwingRoles: unknown[] = ['seller'];
      Object.defineProperty(throwingRoles, '1', {
        enumerable: true,
        get() {
          throw new Error('role getter boom');
        },
      });
      throwingRoles.length = 2;

      const badPayloads: unknown[] = [
        null,
        undefined,
        'string-body',
        42,
        ['array'],
        new CustomPayload(),
        delegatedPayload,
        protoKeyPayload,
        constructorKeyPayload,
        throwingGetterPayload,
        writeOnlyPayload,
        { business_id: BUSINESS_ID, name: 'Biz', business_roles: sparseRoles },
        {
          business_id: BUSINESS_ID,
          name: 'Biz',
          business_roles: throwingRoles,
        },
        {
          business_id: BUSINESS_ID,
          name: 'Biz',
          business_roles: Array.from({ length: 65 }, () => 'seller'),
        },
      ];

      for (const badPayload of badPayloads) {
        resetBusinessesRateLimitersForTests();
        await withStubbedRouteDeps(
          {
            businesses: {
              authenticateBusinessUser: async () => makeAuthOk(),
              getBusinessesAdminClient: () => DUMMY_ADMIN_CLIENT,
              createOwnerBusiness: async () => {
                createCalled = true;
                return { ok: true, business: makeSampleBusiness() };
              },
              updateOwnerBusiness: async () => {
                updateCalled = true;
                return { ok: true, business: makeSampleBusiness() };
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
                new NextRequest('https://rate.vn/api/v1/rate/business', {
                  method,
                  headers: {
                    origin: ALLOWED_ORIGIN,
                    'content-type': 'application/json',
                  },
                  body: '{}',
                })
              );
              assert.equal(res.status, 400);
              assertSecurityHeaders(res, `${method} bad body`, {
                expectMutationExpose: true,
              });
              const text = await res.text();
              assert.equal(text.includes('secret-token-123'), false);
              const body = JSON.parse(text) as Record<string, unknown>;
              assert.deepEqual(body, {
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
            createOwnerBusiness: async (
              _client: unknown,
              _userId: string,
              input: Record<string, unknown>
            ) => {
              capturedInputs.push({
                method: 'POST',
                name: input.name,
                website_url: input.website_url,
              });
              return {
                ok: false,
                status: 400,
                code: 'INVALID_BUSINESS_NAME',
                error: 'Business name is required.',
              };
            },
            updateOwnerBusiness: async (
              _client: unknown,
              _userId: string,
              input: Record<string, unknown>
            ) => {
              capturedInputs.push({
                method: 'PATCH',
                business_id: input.business_id,
                name: input.name,
              });
              return {
                ok: false,
                status: 400,
                code: 'INVALID_BUSINESS_ID',
                error: 'Invalid business_id.',
              };
            },
          },
        },
        async (route) => {
          proto.name = 'Polluted Name';
          proto.website_url = 'https://polluted.example';
          proto.business_id = BUSINESS_ID;
          try {
            const postRes = await route.POST(
              new NextRequest('https://rate.vn/api/v1/rate/business', {
                method: 'POST',
                headers: { 'content-type': 'application/json' },
                body: JSON.stringify({ primary_type: 'seller' }),
              })
            );
            assert.equal(postRes.status, 400);

            const patchRes = await route.PATCH(
              new NextRequest('https://rate.vn/api/v1/rate/business', {
                method: 'PATCH',
                headers: { 'content-type': 'application/json' },
                body: JSON.stringify({}),
              })
            );
            assert.equal(patchRes.status, 400);
          } finally {
            delete proto.name;
            delete proto.website_url;
            delete proto.business_id;
          }
        }
      );

      assert.deepEqual(capturedInputs, [
        { method: 'POST', name: undefined, website_url: undefined },
        { method: 'PATCH', business_id: undefined, name: undefined },
      ]);
    });
  });

  describe('4. log.error exception guard', () => {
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
              new NextRequest('https://rate.vn/api/v1/rate/business', {
                method,
              })
            );
            assert.equal(res.status, 500);
            assertSecurityHeaders(res, `${method} throwing logger`);
            const text = await res.text();
            assert.equal(text.includes('secret-db-credential'), false);
            assert.equal(text.includes('logger transport crashed'), false);
            const body = JSON.parse(text) as Record<string, unknown>;
            assert.deepEqual(body, {
              ok: false,
              error: 'Internal server error',
              code: 'INTERNAL_ERROR',
            });
          }
        }
      );
    });
  });

  describe('5. Helper envelope validation (auth, limit, bodyResult, result) & HTTP status clamping', () => {
    it('fails closed with 500 on malformed auth envelopes including non-4xx/5xx rejection responses', async () => {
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
                new NextRequest('https://rate.vn/api/v1/rate/business', {
                  method,
                  headers: {
                    origin: ALLOWED_ORIGIN,
                    ...(method !== 'GET'
                      ? { 'content-type': 'application/json' }
                      : {}),
                  },
                  ...(method !== 'GET' ? { body: '{}' } : {}),
                })
              );
              assert.equal(res.status, 500);
              assertSecurityHeaders(res, `${method} malformed auth`, {
                expectMutationExpose: method !== 'GET',
              });
              const body = (await res.json()) as Record<string, unknown>;
              assert.deepEqual(body, {
                ok: false,
                error: 'Internal server error',
                code: 'INTERNAL_ERROR',
              });
            }
          }
        );
      }
    });

    it('fails closed with 500 on malformed limit envelopes and clamps non-finite limit metrics on POST and PATCH', async () => {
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
              checkBusinessMutationRateLimit: () => badLimit,
            },
          },
          async (route) => {
            for (const method of ['POST', 'PATCH'] as const) {
              const res = await route[method](
                new NextRequest('https://rate.vn/api/v1/rate/business', {
                  method,
                  headers: {
                    origin: ALLOWED_ORIGIN,
                    'content-type': 'application/json',
                  },
                  body: '{}',
                })
              );
              assert.equal(res.status, 500);
              assertSecurityHeaders(res, `${method} malformed limit`, {
                expectMutationExpose: true,
              });
            }
          }
        );
      }

      // Clamps extreme/NaN retryAfterSeconds and windowSeconds on 429
      await withStubbedRouteDeps(
        {
          businesses: {
            authenticateBusinessUser: async () => makeAuthOk(),
            checkBusinessMutationRateLimit: () => ({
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
            new NextRequest('https://rate.vn/api/v1/rate/business', {
              method: 'POST',
              headers: {
                origin: ALLOWED_ORIGIN,
                'content-type': 'application/json',
              },
              body: '{}',
            })
          );
          assert.equal(res.status, 429);
          assert.equal(res.headers.get('ratelimit-limit'), '15');
          assert.equal(res.headers.get('ratelimit-policy'), '15;w=86400');
          assert.equal(res.headers.get('retry-after'), '86400');
          assertSecurityHeaders(res, 'POST clamped 429', {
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
            checkBusinessMutationRateLimit: () => ({
              allowed: false,
              limit: 15,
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
              new NextRequest('https://rate.vn/api/v1/rate/business', {
                method: 'POST',
                headers: {
                  origin: ALLOWED_ORIGIN,
                  'content-type': 'application/json',
                },
                body: '{}',
              })
            );
            assert.equal(res.status, 429);
            assert.equal(res.headers.get('ratelimit-policy'), '15;w=600');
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
                new NextRequest('https://rate.vn/api/v1/rate/business', {
                  method,
                  headers: {
                    origin: ALLOWED_ORIGIN,
                    'content-type': 'application/json',
                  },
                  body: '{}',
                })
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
              getOwnerBusinessWorkspace: async () => errResult,
              createOwnerBusiness: async () => errResult,
              updateOwnerBusiness: async () => errResult,
            },
          },
          async (route) => {
            for (const method of ['GET', 'POST', 'PATCH'] as const) {
              const res = await route[method](
                new NextRequest('https://rate.vn/api/v1/rate/business', {
                  method,
                  headers: {
                    origin: ALLOWED_ORIGIN,
                    ...(method !== 'GET'
                      ? { 'content-type': 'application/json' }
                      : {}),
                  },
                  ...(method !== 'GET' ? { body: JSON.stringify({}) } : {}),
                })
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
            createOwnerBusiness: async () => ({
              ok: false,
              status: 409,
              code: 'DOMAIN_CONFLICT',
              error: 'Domain already verified.',
            }),
          },
        },
        async (route) => {
          const res = await route.POST(
            new NextRequest('https://rate.vn/api/v1/rate/business', {
              method: 'POST',
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify({ name: 'Test' }),
            })
          );
          assert.equal(res.status, 409);
          const body = (await res.json()) as Record<string, unknown>;
          assert.deepEqual(body, {
            ok: false,
            error: 'Domain already verified.',
            code: 'DOMAIN_CONFLICT',
          });
        }
      );
    });

    it('rejects malformed GET workspace success payloads (non-arrays, sparse arrays, non-plain rows, invalid reviews_degraded) with 500', async () => {
      const sparseArray: unknown[] = [];
      sparseArray[1] = makeSampleBusiness();

      const throwingArray: unknown[] = [makeSampleBusiness()];
      Object.defineProperty(throwingArray, '1', {
        enumerable: true,
        get() {
          throw new Error('row getter boom');
        },
      });
      throwingArray.length = 2;

      const protoRow = JSON.parse('{"__proto__":{"x":1},"id":"1"}') as Record<
        string,
        unknown
      >;

      const badWorkspaceResults: unknown[] = [
        null,
        { ok: 'true', businesses: [], legacy_claims: [], reviews: [] },
        { ok: true, businesses: 'not-array', legacy_claims: [], reviews: [] },
        { ok: true, businesses: [], legacy_claims: null, reviews: [] },
        { ok: true, businesses: [], legacy_claims: [], reviews: {} },
        { ok: true, businesses: sparseArray, legacy_claims: [], reviews: [] },
        { ok: true, businesses: throwingArray, legacy_claims: [], reviews: [] },
        { ok: true, businesses: [protoRow], legacy_claims: [], reviews: [] },
        { ok: true, businesses: ['not-obj'], legacy_claims: [], reviews: [] },
        {
          ok: true,
          businesses: [],
          legacy_claims: [],
          reviews: [],
          reviews_degraded: 'true',
        },
      ];

      for (const badResult of badWorkspaceResults) {
        await withStubbedRouteDeps(
          {
            businesses: {
              authenticateBusinessUser: async () => makeAuthOk(),
              getBusinessesAdminClient: () => DUMMY_ADMIN_CLIENT,
              getOwnerBusinessWorkspace: async () => badResult,
            },
          },
          async (route) => {
            const res = await route.GET(
              new NextRequest('https://rate.vn/api/v1/rate/business', {
                method: 'GET',
              })
            );
            assert.equal(res.status, 500);
            assertSecurityHeaders(res, 'GET malformed workspace payload');
            const body = (await res.json()) as Record<string, unknown>;
            assert.deepEqual(body, {
              ok: false,
              error: 'Internal server error',
              code: 'INTERNAL_ERROR',
            });
          }
        );
      }
    });

    it('rejects malformed POST and PATCH business success payloads (non-plain record, own __proto__, throwing getter) with 500', async () => {
      class BizClass {
        id = BUSINESS_ID;
      }
      const protoBiz = JSON.parse('{"__proto__":{"x":1},"id":"1"}') as Record<
        string,
        unknown
      >;
      const badMutationResults: unknown[] = [
        null,
        { ok: true, business: null },
        { ok: true, business: ['not-record'] },
        { ok: true, business: new BizClass() },
        { ok: true, business: protoBiz },
        Object.defineProperty({ ok: true }, 'business', {
          enumerable: true,
          get() {
            throw new Error('business getter boom');
          },
        }),
      ];

      for (const badResult of badMutationResults) {
        await withStubbedRouteDeps(
          {
            businesses: {
              authenticateBusinessUser: async () => makeAuthOk(),
              getBusinessesAdminClient: () => DUMMY_ADMIN_CLIENT,
              createOwnerBusiness: async () => badResult,
              updateOwnerBusiness: async () => badResult,
            },
          },
          async (route) => {
            for (const method of ['POST', 'PATCH'] as const) {
              const res = await route[method](
                new NextRequest('https://rate.vn/api/v1/rate/business', {
                  method,
                  headers: {
                    origin: ALLOWED_ORIGIN,
                    'content-type': 'application/json',
                  },
                  body: JSON.stringify({ name: 'Test Biz' }),
                })
              );
              assert.equal(res.status, 500);
              assertSecurityHeaders(res, `${method} malformed business`, {
                expectMutationExpose: true,
              });
              const body = (await res.json()) as Record<string, unknown>;
              assert.deepEqual(body, {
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
