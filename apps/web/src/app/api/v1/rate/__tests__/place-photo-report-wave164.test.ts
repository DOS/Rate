import assert from 'node:assert/strict';
import Module from 'node:module';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { NextRequest, NextResponse } from 'next/server';
import {
  PLACE_PHOTO_REPORT_WINDOW_SECONDS,
  checkPlacePhotoReportRateLimit,
  resetPlacePhotoRateLimitersForTests,
  resetPlacePhotosTestOverrides,
  type PlacePhotosAdminClient,
} from '@/server/rate/place-photos';
import type { AuthenticatedRateRequest } from '@/server/rate/request-auth';
import * as reportRoute from '../places/[id]/photos/[photoId]/report/route';

const PLACE_ID = '11111111-1111-4111-8111-111111115582';
const OTHER_PLACE_ID = '33333333-3333-4333-8333-333333335582';
const PHOTO_ID = '22222222-2222-4222-8222-222222225582';
const OTHER_PHOTO_ID = '44444444-4444-4444-8444-444444445582';
const USER_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaa5582';
const ALLOWED_ORIGIN = 'https://rate.vn';
const DISALLOWED_ORIGIN = 'https://evil.example';
const EXPECTED_EXPOSED_HEADERS =
  'RateLimit-Limit, RateLimit-Remaining, RateLimit-Reset, RateLimit-Policy, Retry-After';

function makeAuthOk(userId = USER_ID): AuthenticatedRateRequest {
  return {
    ok: true,
    userId,
    email: 'reporter@rate.vn',
    user: { id: userId } as unknown as AuthenticatedRateRequest['user'],
    rateClient: {} as AuthenticatedRateRequest['rateClient'],
  };
}

function makeApprovedPhotoRow(
  overrides: Record<string, unknown> = {}
): Record<string, unknown> {
  return {
    id: PHOTO_ID,
    place_id: PLACE_ID,
    status: 'approved',
    report_count: 2,
    ...overrides,
  };
}

interface MockDbOptions {
  readonly photoEnvelope?: unknown;
  readonly insertEnvelope?: unknown;
  readonly updateEnvelope?: unknown;
  readonly throwOnFetch?: Error;
  readonly throwOnInsert?: Error;
  readonly throwOnUpdate?: Error;
  readonly onInsert?: (payload: Record<string, unknown>) => void;
  readonly onUpdate?: (payload: Record<string, unknown>) => void;
}

function makeMockAdminClient(opts: MockDbOptions = {}): PlacePhotosAdminClient {
  return {
    schema() {
      return {
        from(table: string) {
          if (table === 'place_photos') {
            return {
              select() {
                return {
                  eq() {
                    return {
                      eq() {
                        return {
                          async maybeSingle() {
                            if (opts.throwOnFetch) throw opts.throwOnFetch;
                            return (
                              opts.photoEnvelope ?? {
                                data: makeApprovedPhotoRow(),
                                error: null,
                                status: 200,
                              }
                            );
                          },
                        };
                      },
                    };
                  },
                };
              },
              update(payload: Record<string, unknown>) {
                opts.onUpdate?.(payload);
                return {
                  eq() {
                    return {
                      async eq() {
                        if (opts.throwOnUpdate) throw opts.throwOnUpdate;
                        return (
                          opts.updateEnvelope ?? {
                            data: null,
                            error: null,
                            status: 204,
                          }
                        );
                      },
                    };
                  },
                };
              },
            };
          }

          if (table === 'place_photo_reports') {
            return {
              async insert(payload: Record<string, unknown>) {
                opts.onInsert?.(payload);
                if (opts.throwOnInsert) throw opts.throwOnInsert;
                return (
                  opts.insertEnvelope ?? {
                    data: null,
                    error: null,
                    status: 204,
                  }
                );
              },
            };
          }

          throw new Error(`Unexpected table: ${table}`);
        },
      };
    },
  } as unknown as PlacePhotosAdminClient;
}

function makePostRequest(
  body: string | null = JSON.stringify({
    reason: 'wrong_place',
    note: 'Different storefront.',
  }),
  headers: Record<string, string> = {
    origin: ALLOWED_ORIGIN,
    'content-type': 'application/json',
  },
  placeId: string = PLACE_ID,
  photoId: string = PHOTO_ID
): NextRequest {
  return new NextRequest(
    `https://rate.vn/api/v1/rate/places/${placeId}/photos/${photoId}/report`,
    {
      method: 'POST',
      headers,
      ...(body !== null ? { body } : {}),
    }
  );
}

function makeOptionsRequest(
  headers: Record<string, string> = { origin: ALLOWED_ORIGIN }
): NextRequest {
  return new NextRequest(
    `https://rate.vn/api/v1/rate/places/${PLACE_ID}/photos/${PHOTO_ID}/report`,
    {
      method: 'OPTIONS',
      headers,
    }
  );
}

function makeContext(
  placeId: string = PLACE_ID,
  photoId: string = PHOTO_ID
): { params: Promise<{ id: string; photoId: string }> } {
  return { params: Promise.resolve({ id: placeId, photoId }) };
}

function assertSecurityHeaders(
  response: Response,
  label: string,
  options?: {
    readonly expectRateLimit?: boolean;
    readonly expectAllowOrigin?: string | null;
  }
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
  assert.equal(
    response.headers.get('access-control-expose-headers'),
    EXPECTED_EXPOSED_HEADERS,
    `${label}: expected sanitized Access-Control-Expose-Headers`
  );
  if (options?.expectAllowOrigin !== undefined) {
    assert.equal(
      response.headers.get('access-control-allow-origin'),
      options.expectAllowOrigin,
      `${label}: unexpected Access-Control-Allow-Origin`
    );
  }
  if (options?.expectRateLimit) {
    assert.match(
      response.headers.get('ratelimit-limit') ?? '',
      /^[1-9]\d*$/,
      `${label}: expected positive integer RateLimit-Limit`
    );
    assert.match(
      response.headers.get('ratelimit-remaining') ?? '',
      /^\d+$/,
      `${label}: expected non-negative integer RateLimit-Remaining`
    );
    assert.match(
      response.headers.get('ratelimit-reset') ?? '',
      /^[1-9]\d*$/,
      `${label}: expected positive integer RateLimit-Reset`
    );
    assert.match(
      response.headers.get('ratelimit-policy') ?? '',
      /^[1-9]\d*;w=[1-9]\d*$/,
      `${label}: expected RateLimit-Policy`
    );
  }
}

interface RouteModuleStubs {
  placePhotos?: Record<string, unknown>;
  apiHandler?: Record<string, unknown>;
  logger?: Record<string, unknown>;
}

async function withStubbedRouteDeps(
  stubs: RouteModuleStubs,
  fn: (route: typeof reportRoute) => Promise<void>
): Promise<void> {
  const routePath =
    require.resolve('../places/[id]/photos/[photoId]/report/route');
  const realPlacePhotos = require('@/server/rate/place-photos') as Record<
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
    if (req === '@/server/rate/place-photos' && stubs.placePhotos) {
      return { ...realPlacePhotos, ...stubs.placePhotos };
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
      require('../places/[id]/photos/[photoId]/report/route') as typeof reportRoute;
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
  resetPlacePhotosTestOverrides();
  resetPlacePhotoRateLimitersForTests();
});

afterEach(() => {
  resetPlacePhotosTestOverrides();
  resetPlacePhotoRateLimitersForTests();
});

describe('Wave 164: /api/v1/rate/places/[id]/photos/[photoId]/report hardening (DOS/Rate#5582)', () => {
  it('exports ONLY OPTIONS and POST handlers', () => {
    assert.deepEqual(Object.keys(reportRoute).sort(), ['OPTIONS', 'POST']);
  });

  describe('1. CORS, nosniff, private no-store, Vary, and Access-Control-Expose-Headers invariants', () => {
    it('enforces full security headers on OPTIONS 204 (allowed & null origin) and 403 (disallowed origin)', async () => {
      const allowedOpt = await reportRoute.OPTIONS(makeOptionsRequest());
      assert.equal(allowedOpt.status, 204);
      assertSecurityHeaders(allowedOpt, 'OPTIONS allowed origin', {
        expectAllowOrigin: ALLOWED_ORIGIN,
      });
      assert.equal(
        allowedOpt.headers.get('access-control-allow-credentials'),
        'true'
      );

      const nullOriginOpt = await reportRoute.OPTIONS(makeOptionsRequest({}));
      assert.equal(nullOriginOpt.status, 204);
      assertSecurityHeaders(nullOriginOpt, 'OPTIONS null origin', {
        expectAllowOrigin: null,
      });
      assert.equal(
        nullOriginOpt.headers.get('access-control-allow-credentials'),
        null
      );

      const blockedOpt = await reportRoute.OPTIONS(
        makeOptionsRequest({ origin: DISALLOWED_ORIGIN })
      );
      assert.equal(blockedOpt.status, 403);
      assertSecurityHeaders(blockedOpt, 'OPTIONS disallowed origin', {
        expectAllowOrigin: null,
      });
      assert.equal(
        blockedOpt.headers.get('access-control-allow-credentials'),
        null
      );
      assert.deepEqual(await blockedOpt.json(), {
        ok: false,
        error: 'Origin not allowed',
        code: 'ORIGIN_NOT_ALLOWED',
      });
    });

    it('rejects disallowed Origin on POST with 403 before auth or DB access', async () => {
      let authCalled = false;
      let dbCalled = false;

      await withStubbedRouteDeps(
        {
          placePhotos: {
            authenticatePlacePhotoUser: async () => {
              authCalled = true;
              return makeAuthOk();
            },
            getPlacePhotosAdminClient: () => {
              dbCalled = true;
              return makeMockAdminClient();
            },
          },
        },
        async (route) => {
          const res = await route.POST(
            makePostRequest(undefined, {
              origin: DISALLOWED_ORIGIN,
              'content-type': 'application/json',
            }),
            makeContext()
          );
          assert.equal(res.status, 403);
          assertSecurityHeaders(res, 'POST disallowed origin', {
            expectAllowOrigin: null,
          });
          assert.deepEqual(await res.json(), {
            ok: false,
            error: 'Origin not allowed',
            code: 'ORIGIN_NOT_ALLOWED',
          });
        }
      );

      assert.equal(authCalled, false);
      assert.equal(dbCalled, false);
    });

    it('strips forbidden overrides, wildcards, mismatched origins, and bad header values from buildPlacePhotosResponseHeaders', async () => {
      await withStubbedRouteDeps(
        {
          placePhotos: {
            buildPlacePhotosResponseHeaders: () => ({
              origin: ALLOWED_ORIGIN,
              originAllowed: true,
              headers: {
                'Cache-Control': 'public, max-age=3600',
                Vary: '*',
                'X-Content-Type-Options': 'invalid',
                'Access-Control-Expose-Headers': 'X-Only-Evil',
                'Access-Control-Allow-Origin': '*',
                'Access-Control-Allow-Credentials': 'true',
                'Set-Cookie': 'session=hijack',
                Location: 'https://evil.example',
                'Content-Type': 'text/html',
                'RateLimit-Limit': '9999',
                'Retry-After': '1',
                'X-Bad-Ctrl': 'ok\r\nX-Injected: 1',
                'X-Bad-Surrogate': 'bad\uD800val',
                'X-Safe-Custom': 'kept',
              },
            }),
            authenticatePlacePhotoUser: async () => makeAuthOk(),
            getPlacePhotosAdminClient: () => makeMockAdminClient(),
          },
        },
        async (route) => {
          const optRes = await route.OPTIONS(makeOptionsRequest());
          assert.equal(optRes.status, 204);
          assertSecurityHeaders(optRes, 'OPTIONS stripped poisoned headers', {
            expectAllowOrigin: null,
          });
          assert.equal(optRes.headers.get('set-cookie'), null);
          assert.equal(optRes.headers.get('location'), null);
          assert.equal(optRes.headers.get('x-bad-ctrl'), null);
          assert.equal(optRes.headers.get('x-bad-surrogate'), null);
          assert.equal(optRes.headers.get('x-safe-custom'), 'kept');

          const postRes = await route.POST(makePostRequest(), makeContext());
          assert.equal(postRes.status, 201);
          assertSecurityHeaders(postRes, 'POST stripped poisoned headers', {
            expectRateLimit: true,
            expectAllowOrigin: null,
          });
          assert.equal(postRes.headers.get('set-cookie'), null);
          assert.equal(postRes.headers.get('location'), null);
          assert.equal(postRes.headers.get('ratelimit-limit'), '15');
        }
      );

      // Wildcard or unsafe origin string even with originAllowed=true -> 403
      for (const badOrigin of [
        '*',
        'https://*.rate.vn',
        'https://rate.vn\r\nX-Evil: 1',
        'https://rate.vn\uD800',
      ]) {
        await withStubbedRouteDeps(
          {
            placePhotos: {
              buildPlacePhotosResponseHeaders: () => ({
                origin: badOrigin,
                originAllowed: true,
                headers: {
                  'Access-Control-Allow-Origin': badOrigin,
                  'Access-Control-Allow-Credentials': 'true',
                },
              }),
            },
          },
          async (route) => {
            const optRes = await route.OPTIONS(makeOptionsRequest());
            assert.equal(optRes.status, 403);
            assertSecurityHeaders(
              optRes,
              `OPTIONS unsafe origin ${badOrigin}`,
              {
                expectAllowOrigin: null,
              }
            );
            assert.equal(
              optRes.headers.get('access-control-allow-credentials'),
              null
            );

            const postRes = await route.POST(makePostRequest(), makeContext());
            assert.equal(postRes.status, 403);
            assertSecurityHeaders(postRes, `POST unsafe origin ${badOrigin}`, {
              expectAllowOrigin: null,
            });
          }
        );
      }
    });

    it('fails closed with 500 and fresh sanitized fallback headers on malformed buildPlacePhotosResponseHeaders envelopes', async () => {
      const revokedCors = Proxy.revocable(
        { origin: null, originAllowed: true, headers: {} },
        {}
      );
      revokedCors.revoke();

      class CustomCors {
        origin = null;
        originAllowed = true;
        headers = {};
      }

      const badCorsEnvelopes: unknown[] = [
        null,
        undefined,
        'bad',
        [],
        new CustomCors(),
        revokedCors.proxy,
        JSON.parse(
          '{"__proto__":{"p":1},"origin":null,"originAllowed":true,"headers":{}}'
        ),
        { origin: 123, originAllowed: true, headers: {} },
        { origin: null, originAllowed: 'yes', headers: {} },
        { origin: null, originAllowed: true, headers: null },
        { origin: null, originAllowed: true, headers: [] },
        Object.defineProperty({ originAllowed: true, headers: {} }, 'origin', {
          enumerable: true,
          get() {
            throw new Error('origin getter boom');
          },
        }),
      ];

      for (const badCors of badCorsEnvelopes) {
        await withStubbedRouteDeps(
          {
            placePhotos: {
              buildPlacePhotosResponseHeaders: () => badCors,
            },
          },
          async (route) => {
            const optRes = await route.OPTIONS(makeOptionsRequest());
            assert.equal(optRes.status, 500);
            assertSecurityHeaders(optRes, 'OPTIONS malformed cors', {
              expectAllowOrigin: null,
            });
            assert.deepEqual(await optRes.json(), {
              ok: false,
              error: 'Internal server error',
              code: 'INTERNAL_ERROR',
            });

            const postRes = await route.POST(makePostRequest(), makeContext());
            assert.equal(postRes.status, 500);
            assertSecurityHeaders(postRes, 'POST malformed cors', {
              expectAllowOrigin: null,
            });
            assert.deepEqual(await postRes.json(), {
              ok: false,
              error: 'Internal server error',
              code: 'INTERNAL_ERROR',
            });
          }
        );
      }
    });

    it('emits full security headers across 201, 400, 401, 404, 409, 413, 429, 500, and 503 POST responses', async () => {
      // 400 INVALID_ID
      const invalidIdRes = await reportRoute.POST(
        makePostRequest(),
        makeContext('not-a-uuid', PHOTO_ID)
      );
      assert.equal(invalidIdRes.status, 400);
      assertSecurityHeaders(invalidIdRes, 'POST 400 INVALID_ID', {
        expectAllowOrigin: ALLOWED_ORIGIN,
      });
      assert.equal(
        ((await invalidIdRes.json()) as { code: string }).code,
        'INVALID_ID'
      );

      // 401 auth rejection
      await withStubbedRouteDeps(
        {
          placePhotos: {
            authenticatePlacePhotoUser: async () => ({
              ok: false,
              response: NextResponse.json(
                { ok: false, error: 'Unauthorized', code: 'AUTH_REQUIRED' },
                { status: 401 }
              ),
            }),
          },
        },
        async (route) => {
          const res401 = await route.POST(makePostRequest(), makeContext());
          assert.equal(res401.status, 401);
          assertSecurityHeaders(res401, 'POST 401');
        }
      );

      // 201 success with RateLimit-* headers
      await withStubbedRouteDeps(
        {
          placePhotos: {
            authenticatePlacePhotoUser: async () => makeAuthOk(),
            getPlacePhotosAdminClient: () => makeMockAdminClient(),
          },
        },
        async (route) => {
          const res201 = await route.POST(makePostRequest(), makeContext());
          assert.equal(res201.status, 201);
          assertSecurityHeaders(res201, 'POST 201', {
            expectRateLimit: true,
            expectAllowOrigin: ALLOWED_ORIGIN,
          });
          assert.deepEqual(await res201.json(), {
            ok: true,
            data: {
              reported: true,
              photo_id: PHOTO_ID,
              reason: 'wrong_place',
              report_count: 3,
            },
          });
        }
      );

      // 404 NOT_FOUND
      await withStubbedRouteDeps(
        {
          placePhotos: {
            authenticatePlacePhotoUser: async () => makeAuthOk(),
            getPlacePhotosAdminClient: () =>
              makeMockAdminClient({
                photoEnvelope: { data: null, error: null, status: 200 },
              }),
          },
        },
        async (route) => {
          const res404 = await route.POST(makePostRequest(), makeContext());
          assert.equal(res404.status, 404);
          assertSecurityHeaders(res404, 'POST 404', {
            expectRateLimit: true,
            expectAllowOrigin: ALLOWED_ORIGIN,
          });
          assert.equal(
            ((await res404.json()) as { code: string }).code,
            'NOT_FOUND'
          );
        }
      );

      // 409 ALREADY_REPORTED
      await withStubbedRouteDeps(
        {
          placePhotos: {
            authenticatePlacePhotoUser: async () => makeAuthOk(),
            getPlacePhotosAdminClient: () =>
              makeMockAdminClient({
                insertEnvelope: {
                  data: null,
                  error: { code: '23505', message: 'duplicate key' },
                  status: 409,
                },
              }),
          },
        },
        async (route) => {
          const res409 = await route.POST(makePostRequest(), makeContext());
          assert.equal(res409.status, 409);
          assertSecurityHeaders(res409, 'POST 409', {
            expectRateLimit: true,
            expectAllowOrigin: ALLOWED_ORIGIN,
          });
          assert.equal(
            ((await res409.json()) as { code: string }).code,
            'ALREADY_REPORTED'
          );
        }
      );

      // 503 schema_unavailable (null admin client)
      await withStubbedRouteDeps(
        {
          placePhotos: {
            authenticatePlacePhotoUser: async () => makeAuthOk(),
            getPlacePhotosAdminClient: () => null,
          },
        },
        async (route) => {
          const res503 = await route.POST(makePostRequest(), makeContext());
          assert.equal(res503.status, 503);
          assertSecurityHeaders(res503, 'POST 503 schema_unavailable', {
            expectRateLimit: true,
            expectAllowOrigin: ALLOWED_ORIGIN,
          });
          assert.equal(
            ((await res503.json()) as { code: string }).code,
            'schema_unavailable'
          );
        }
      );
    });
  });

  describe('2. Auth, rate-limit, and readBoundedJsonBody envelope hardening', () => {
    it('fails closed with 500 on malformed auth envelopes and sanitizes rejected auth responses', async () => {
      const badAuthEnvelopes: unknown[] = [
        null,
        'ok',
        [],
        JSON.parse(`{"__proto__":{"x":1},"ok":true,"userId":"${USER_ID}"}`),
        { ok: 'true', userId: USER_ID },
        { ok: false, response: null },
        { ok: false, response: new Response('ok', { status: 200 }) },
        { ok: true, userId: '' },
        { ok: true, userId: '   ' },
        { ok: true, userId: 'a'.repeat(129) },
        { ok: true, userId: `${USER_ID}\u0000` },
        { ok: true, userId: `${USER_ID}\uD800` },
        Object.defineProperty({ ok: true }, 'userId', {
          enumerable: true,
          get() {
            throw new Error('userId getter boom');
          },
        }),
      ];

      for (const badAuth of badAuthEnvelopes) {
        await withStubbedRouteDeps(
          {
            placePhotos: {
              authenticatePlacePhotoUser: async () => badAuth,
            },
          },
          async (route) => {
            const res = await route.POST(makePostRequest(), makeContext());
            assert.equal(res.status, 500);
            assertSecurityHeaders(res, 'POST malformed auth');
            assert.deepEqual(await res.json(), {
              ok: false,
              error: 'Internal server error',
              code: 'INTERNAL_ERROR',
            });
          }
        );
      }

      // Plain Response with wildcard ACAO and public Cache-Control -> sanitized NextResponse
      await withStubbedRouteDeps(
        {
          placePhotos: {
            authenticatePlacePhotoUser: async () => ({
              ok: false,
              response: new Response(
                JSON.stringify({
                  ok: false,
                  error: 'Auth required',
                  code: 'AUTH_REQUIRED',
                }),
                {
                  status: 401,
                  headers: {
                    'Content-Type': 'application/json',
                    'Cache-Control': 'public, max-age=300',
                    'Access-Control-Allow-Origin': '*',
                    'Access-Control-Expose-Headers': 'X-Evil',
                  },
                }
              ),
            }),
          },
        },
        async (route) => {
          const res = await route.POST(makePostRequest(), makeContext());
          assert.equal(res.status, 401);
          assertSecurityHeaders(res, 'POST sanitized plain auth Response', {
            expectAllowOrigin: null,
          });
        }
      );
    });

    it('fails closed on malformed limit envelopes, clamps retryAfterSeconds/resetSeconds, and sanitizes allowed RateLimit-* headers', async () => {
      const badLimits: unknown[] = [
        null,
        'invalid',
        [],
        { allowed: 'yes' },
        JSON.parse('{"__proto__":{"x":1},"allowed":true}'),
        Object.defineProperty({ allowed: true }, 'retryAfterSeconds', {
          enumerable: true,
          get() {
            throw new Error('retryAfterSeconds getter boom');
          },
        }),
        Object.defineProperty({ allowed: true }, 'resetSeconds', {
          enumerable: true,
          get() {
            throw new Error('resetSeconds getter boom');
          },
        }),
      ];

      for (const badLimit of badLimits) {
        await withStubbedRouteDeps(
          {
            placePhotos: {
              authenticatePlacePhotoUser: async () => makeAuthOk(),
              checkPlacePhotoReportRateLimit: () => badLimit,
            },
          },
          async (route) => {
            const res = await route.POST(makePostRequest(), makeContext());
            assert.equal(res.status, 500);
            assertSecurityHeaders(res, 'POST malformed limit');
          }
        );
      }

      // Upper bound clamping
      await withStubbedRouteDeps(
        {
          placePhotos: {
            authenticatePlacePhotoUser: async () => makeAuthOk(),
            checkPlacePhotoReportRateLimit: () => ({
              allowed: false,
              limit: Number.NaN,
              remaining: -5,
              resetSeconds: 999_999,
              retryAfterSeconds: Number.POSITIVE_INFINITY,
            }),
          },
        },
        async (route) => {
          const res = await route.POST(makePostRequest(), makeContext());
          assert.equal(res.status, 429);
          assert.equal(res.headers.get('ratelimit-limit'), '15');
          assert.equal(res.headers.get('ratelimit-remaining'), '0');
          assert.equal(res.headers.get('ratelimit-reset'), '86400');
          assert.equal(res.headers.get('retry-after'), '86400');
          assert.equal(res.headers.get('ratelimit-policy'), '15;w=600');
          assertSecurityHeaders(res, 'POST 429 upper clamp');
        }
      );

      // Lower bound fractional / negative clamping
      await withStubbedRouteDeps(
        {
          placePhotos: {
            authenticatePlacePhotoUser: async () => makeAuthOk(),
            checkPlacePhotoReportRateLimit: () => ({
              allowed: false,
              limit: 15,
              remaining: 0,
              resetSeconds: 0.25,
              retryAfterSeconds: -10,
            }),
          },
        },
        async (route) => {
          const res = await route.POST(makePostRequest(), makeContext());
          assert.equal(res.status, 429);
          assert.equal(res.headers.get('retry-after'), '1');
          assert.equal(res.headers.get('ratelimit-reset'), '1');
          assert.equal(res.headers.get('ratelimit-policy'), '15;w=600');
          assertSecurityHeaders(res, 'POST 429 lower clamp');
        }
      );

      // Explicit retryAfterSeconds clamped independently of resetSeconds
      assert.equal(
        checkPlacePhotoReportRateLimit('policy-window-user').windowSeconds,
        PLACE_PHOTO_REPORT_WINDOW_SECONDS
      );
      await withStubbedRouteDeps(
        {
          placePhotos: {
            authenticatePlacePhotoUser: async () => makeAuthOk(),
            buildPlacePhotosResponseHeaders: () => ({
              origin: ALLOWED_ORIGIN,
              originAllowed: true,
              headers: {
                'Access-Control-Allow-Origin': ALLOWED_ORIGIN,
                'RateLimit-Policy': '999;w=1',
              },
            }),
            checkPlacePhotoReportRateLimit: () => ({
              allowed: false,
              limit: 15,
              remaining: 0,
              resetSeconds: 600,
              retryAfterSeconds: 45.2,
              windowSeconds: PLACE_PHOTO_REPORT_WINDOW_SECONDS,
            }),
          },
        },
        async (route) => {
          const res = await route.POST(makePostRequest(), makeContext());
          assert.equal(res.status, 429);
          assert.equal(res.headers.get('retry-after'), '46');
          assert.equal(res.headers.get('ratelimit-reset'), '600');
          assert.equal(res.headers.get('ratelimit-policy'), '15;w=600');
          assertSecurityHeaders(res, 'POST 429 explicit retryAfterSeconds');
        }
      );

      // Non-Response or 200 Response from rateLimitExceededResponse -> fails closed 500
      await withStubbedRouteDeps(
        {
          placePhotos: {
            authenticatePlacePhotoUser: async () => makeAuthOk(),
            checkPlacePhotoReportRateLimit: () => ({
              allowed: false,
              limit: 15,
              remaining: 0,
              resetSeconds: 60,
              retryAfterSeconds: 60,
            }),
          },
          apiHandler: {
            rateLimitExceededResponse: () =>
              new Response(JSON.stringify({ ok: true }), { status: 200 }),
          },
        },
        async (route) => {
          const res = await route.POST(makePostRequest(), makeContext());
          assert.equal(res.status, 500);
          assertSecurityHeaders(res, 'POST bad 429 helper status');
        }
      );

      // Poisoned buildRateLimitHeaders on allowed response -> sanitized & clamped fallback
      await withStubbedRouteDeps(
        {
          placePhotos: {
            authenticatePlacePhotoUser: async () => makeAuthOk(),
            checkPlacePhotoReportRateLimit: () => ({
              allowed: true,
              limit: 15,
              remaining: 14,
              resetSeconds: 599,
              retryAfterSeconds: 599,
            }),
            getPlacePhotosAdminClient: () => makeMockAdminClient(),
          },
          apiHandler: {
            buildRateLimitHeaders: () => ({
              'RateLimit-Limit': 'bad\r\nX-Injected: 1',
              'RateLimit-Remaining': '-1',
              'RateLimit-Reset': '0',
              'Cache-Control': 'public, max-age=9999',
              'Set-Cookie': 'evil=1',
              'Access-Control-Allow-Origin': '*',
            }),
          },
        },
        async (route) => {
          const res = await route.POST(makePostRequest(), makeContext());
          assert.equal(res.status, 201);
          assertSecurityHeaders(res, 'POST allowed poisoned rl headers', {
            expectRateLimit: true,
            expectAllowOrigin: ALLOWED_ORIGIN,
          });
          assert.equal(res.headers.get('ratelimit-limit'), '15');
          assert.equal(res.headers.get('ratelimit-remaining'), '14');
          assert.equal(res.headers.get('ratelimit-reset'), '599');
          assert.equal(res.headers.get('ratelimit-policy'), '15;w=600');
          assert.equal(res.headers.get('set-cookie'), null);
        }
      );
    });

    it('fails closed on malformed readBoundedJsonBody envelopes and preserves 413 PAYLOAD_TOO_LARGE', async () => {
      const revokedBody = Proxy.revocable({ tooLarge: false, value: {} }, {});
      revokedBody.revoke();

      const badBodyEnvelopes: unknown[] = [
        null,
        'bad',
        [],
        revokedBody.proxy,
        JSON.parse('{"__proto__":{"x":1},"tooLarge":false,"value":{}}'),
        { tooLarge: 'yes', value: {} },
        Object.defineProperty({ tooLarge: false }, 'value', {
          enumerable: true,
          get() {
            throw new Error('body value getter boom');
          },
        }),
      ];

      for (const badBody of badBodyEnvelopes) {
        await withStubbedRouteDeps(
          {
            placePhotos: {
              authenticatePlacePhotoUser: async () => makeAuthOk(),
            },
            apiHandler: {
              readBoundedJsonBody: async () => badBody,
            },
          },
          async (route) => {
            const res = await route.POST(makePostRequest(), makeContext());
            assert.equal(res.status, 500);
            assertSecurityHeaders(res, 'POST malformed body envelope');
          }
        );
      }

      // 413 PAYLOAD_TOO_LARGE
      await withStubbedRouteDeps(
        {
          placePhotos: {
            authenticatePlacePhotoUser: async () => makeAuthOk(),
          },
        },
        async (route) => {
          const res = await route.POST(
            makePostRequest(
              JSON.stringify({ reason: 'spam', note: 'x'.repeat(10_000) })
            ),
            makeContext()
          );
          assert.equal(res.status, 413);
          assertSecurityHeaders(res, 'POST 413', { expectRateLimit: true });
          assert.equal(
            ((await res.json()) as { code: string }).code,
            'PAYLOAD_TOO_LARGE'
          );
        }
      );

      // Broken payloadTooLargeResponse fails closed 500
      await withStubbedRouteDeps(
        {
          placePhotos: {
            authenticatePlacePhotoUser: async () => makeAuthOk(),
          },
          apiHandler: {
            readBoundedJsonBody: async () => ({ tooLarge: true }),
            payloadTooLargeResponse: () => new Response('ok', { status: 200 }),
          },
        },
        async (route) => {
          const res = await route.POST(makePostRequest(), makeContext());
          assert.equal(res.status, 500);
          assertSecurityHeaders(res, 'POST bad 413 helper status');
        }
      );
    });
  });

  describe('3. Plain-object body validation, prototype-polluting keys, and reason/note guards', () => {
    it('rejects non-plain JSON body objects and prototype-polluting keys with 400 INVALID_BODY', async () => {
      class CustomPayload {
        reason = 'spam';
      }
      const revokedPayload = Proxy.revocable({ reason: 'spam' }, {});
      revokedPayload.revoke();

      const badPayloads: unknown[] = [
        null,
        undefined,
        'spam',
        42,
        ['spam'],
        new Date(),
        new Map([['reason', 'spam']]),
        new CustomPayload(),
        revokedPayload.proxy,
        JSON.parse('{"__proto__":{"polluted":true},"reason":"spam"}'),
        JSON.parse('{"constructor":{"prototype":{"x":1}},"reason":"spam"}'),
        JSON.parse('{"prototype":{"x":1},"reason":"spam"}'),
      ];

      for (const badPayload of badPayloads) {
        await withStubbedRouteDeps(
          {
            placePhotos: {
              authenticatePlacePhotoUser: async () => makeAuthOk(),
              getPlacePhotosAdminClient: () => makeMockAdminClient(),
            },
            apiHandler: {
              readBoundedJsonBody: async () => ({
                tooLarge: false,
                value: badPayload,
              }),
            },
          },
          async (route) => {
            const res = await route.POST(makePostRequest(), makeContext());
            assert.equal(res.status, 400);
            assertSecurityHeaders(res, 'POST invalid body', {
              expectRateLimit: true,
            });
            assert.equal(
              ((await res.json()) as { code: string }).code,
              'INVALID_BODY'
            );
          }
        );
      }

      // Raw HTTP JSON with __proto__ key -> 400 INVALID_BODY
      await withStubbedRouteDeps(
        {
          placePhotos: {
            authenticatePlacePhotoUser: async () => makeAuthOk(),
            getPlacePhotosAdminClient: () => makeMockAdminClient(),
          },
        },
        async (route) => {
          const res = await route.POST(
            makePostRequest('{"__proto__":{"polluted":true},"reason":"spam"}'),
            makeContext()
          );
          assert.equal(res.status, 400);
          assertSecurityHeaders(res, 'POST raw __proto__ JSON', {
            expectRateLimit: true,
          });
          assert.equal(
            ((await res.json()) as { code: string }).code,
            'INVALID_BODY'
          );
        }
      );
    });

    it('rejects throwing getters and write-only accessors on reason and note with 400 INVALID_BODY', async () => {
      const hostilePayloads: Record<string, unknown>[] = [
        Object.defineProperty({}, 'reason', {
          enumerable: true,
          get() {
            throw new Error('reason getter boom');
          },
        }),
        Object.defineProperty({}, 'reason', {
          enumerable: true,
          set() {},
        }),
        Object.defineProperty({ reason: 'spam' }, 'note', {
          enumerable: true,
          get() {
            throw new Error('note getter boom');
          },
        }),
        Object.defineProperty({ reason: 'spam' }, 'note', {
          enumerable: true,
          set() {},
        }),
      ];

      for (const payload of hostilePayloads) {
        await withStubbedRouteDeps(
          {
            placePhotos: {
              authenticatePlacePhotoUser: async () => makeAuthOk(),
              getPlacePhotosAdminClient: () => makeMockAdminClient(),
            },
            apiHandler: {
              readBoundedJsonBody: async () => ({
                tooLarge: false,
                value: payload,
              }),
            },
          },
          async (route) => {
            const res = await route.POST(makePostRequest(), makeContext());
            assert.equal(res.status, 400);
            assertSecurityHeaders(res, 'POST hostile reason/note accessor', {
              expectRateLimit: true,
            });
            assert.equal(
              ((await res.json()) as { code: string }).code,
              'INVALID_BODY'
            );
          }
        );
      }
    });

    it('rejects control chars and lone surrogates in reason and note while allowing safe multiline notes', async () => {
      let insertedNote: string | null | undefined;

      await withStubbedRouteDeps(
        {
          placePhotos: {
            authenticatePlacePhotoUser: async () => makeAuthOk(),
            checkPlacePhotoReportRateLimit: () => ({
              allowed: true,
              limit: 15,
              remaining: 14,
              resetSeconds: 600,
              retryAfterSeconds: 600,
            }),
            getPlacePhotosAdminClient: () =>
              makeMockAdminClient({
                onInsert: (payload) => {
                  insertedNote = payload.note as string | null;
                },
              }),
          },
        },
        async (route) => {
          // Control chars and lone surrogates in reason -> 400 INVALID_REASON
          for (const badReason of [
            'spam\u0000',
            'spam\n',
            'spam\r',
            'spam\uD800',
            'spam\uDC00',
            'x'.repeat(100),
          ]) {
            const res = await route.POST(
              makePostRequest(JSON.stringify({ reason: badReason })),
              makeContext()
            );
            assert.equal(res.status, 400);
            assertSecurityHeaders(res, 'POST bad reason', {
              expectRateLimit: true,
            });
            assert.equal(
              ((await res.json()) as { code: string }).code,
              'INVALID_REASON'
            );
          }

          // Non-string, lone surrogates, and disallowed C0/C1 controls in note -> 400 INVALID_NOTE
          for (const badNote of [
            123,
            ['bad'],
            { text: 'bad' },
            'bad\u0000note',
            'bad\u0007note',
            'bad\u001b[31mnote',
            'bad\u007fnote',
            'bad\u0085note',
            'bad\uD800note',
            'bad\uDC00note',
          ]) {
            const res = await route.POST(
              makePostRequest(
                JSON.stringify({ reason: 'spam', note: badNote })
              ),
              makeContext()
            );
            assert.equal(res.status, 400);
            assertSecurityHeaders(res, 'POST bad note', {
              expectRateLimit: true,
            });
            assert.equal(
              ((await res.json()) as { code: string }).code,
              'INVALID_NOTE'
            );
          }

          // Overlong note (trimmed > 280 or raw > 1120) -> 400 NOTE_TOO_LONG
          for (const longNote of ['a'.repeat(281), ' '.repeat(1_200)]) {
            const res = await route.POST(
              makePostRequest(
                JSON.stringify({ reason: 'spam', note: longNote })
              ),
              makeContext()
            );
            assert.equal(res.status, 400);
            assertSecurityHeaders(res, 'POST long note', {
              expectRateLimit: true,
            });
            assert.equal(
              ((await res.json()) as { code: string }).code,
              'NOTE_TOO_LONG'
            );
          }

          // Multiline textarea note (\n and \t) is accepted and normalized cleanly
          const okRes = await route.POST(
            makePostRequest(
              JSON.stringify({
                reason: 'wrong_place',
                note: 'Line 1\nLine 2\tinfo',
              })
            ),
            makeContext()
          );
          assert.equal(okRes.status, 201);
          assertSecurityHeaders(okRes, 'POST multiline note', {
            expectRateLimit: true,
          });
          assert.equal(insertedNote, 'Line 1 Line 2 info');
        }
      );
    });
  });

  describe('4. Photo row verification, own-property error.code, and nextReportCount clamping', () => {
    it('fails closed with 503 QUERY_FAILED when photo row is non-plain or has throwing/write-only field accessors', async () => {
      class CustomPhotoRow {
        id = PHOTO_ID;
        place_id = PLACE_ID;
        status = 'approved';
        report_count = 0;
      }

      const malformedPhotos: unknown[] = [
        new CustomPhotoRow(),
        JSON.parse(
          `{"__proto__":{"x":1},"id":"${PHOTO_ID}","place_id":"${PLACE_ID}","status":"approved","report_count":0}`
        ),
        Object.defineProperty(makeApprovedPhotoRow(), 'status', {
          enumerable: true,
          get() {
            throw new Error('status getter boom');
          },
        }),
        Object.defineProperty(makeApprovedPhotoRow(), 'report_count', {
          enumerable: true,
          get() {
            throw new Error('report_count getter boom');
          },
        }),
        Object.defineProperty(makeApprovedPhotoRow(), 'id', {
          enumerable: true,
          set() {},
        }),
        Object.defineProperty(makeApprovedPhotoRow(), 'place_id', {
          enumerable: true,
          get() {
            throw new Error('place_id getter boom');
          },
        }),
      ];

      for (const badPhoto of malformedPhotos) {
        let insertCalled = false;
        await withStubbedRouteDeps(
          {
            placePhotos: {
              authenticatePlacePhotoUser: async () => makeAuthOk(),
              getPlacePhotosAdminClient: () =>
                makeMockAdminClient({
                  onInsert: () => {
                    insertCalled = true;
                  },
                }),
              validatePlacePhotoPostgrestEnvelope: () => ({
                ok: true,
                data: badPhoto,
                count: null,
                status: 200,
              }),
            },
          },
          async (route) => {
            const res = await route.POST(makePostRequest(), makeContext());
            assert.equal(res.status, 503);
            assertSecurityHeaders(res, 'POST malformed photo row', {
              expectRateLimit: true,
            });
            assert.equal(
              ((await res.json()) as { code: string }).code,
              'QUERY_FAILED'
            );
          }
        );
        assert.equal(insertCalled, false);
      }
    });

    it('enforces photo.id === cleanPhotoId && photo.place_id === placeId and own-property photo.status', async () => {
      const mismatchRows: Array<{
        readonly label: string;
        readonly row: Record<string, unknown>;
      }> = [
        {
          label: 'mismatched photo.id',
          row: makeApprovedPhotoRow({ id: OTHER_PHOTO_ID }),
        },
        {
          label: 'mismatched photo.place_id',
          row: makeApprovedPhotoRow({ place_id: OTHER_PLACE_ID }),
        },
        {
          label: 'whitespace-padded photo.id',
          row: makeApprovedPhotoRow({ id: ` ${PHOTO_ID} ` }),
        },
        {
          label: 'missing own id',
          row: { place_id: PLACE_ID, status: 'approved', report_count: 0 },
        },
        {
          label: 'missing own place_id',
          row: { id: PHOTO_ID, status: 'approved', report_count: 0 },
        },
        {
          label: 'non-approved pending status',
          row: makeApprovedPhotoRow({ status: 'pending' }),
        },
        {
          label: 'non-approved rejected status',
          row: makeApprovedPhotoRow({ status: 'rejected' }),
        },
      ];

      for (const tc of mismatchRows) {
        let insertCalled = false;
        await withStubbedRouteDeps(
          {
            placePhotos: {
              authenticatePlacePhotoUser: async () => makeAuthOk(),
              getPlacePhotosAdminClient: () =>
                makeMockAdminClient({
                  photoEnvelope: { data: tc.row, error: null, status: 200 },
                  onInsert: () => {
                    insertCalled = true;
                  },
                }),
            },
          },
          async (route) => {
            const res = await route.POST(makePostRequest(), makeContext());
            assert.equal(res.status, 404, tc.label);
            assertSecurityHeaders(res, `POST 404 (${tc.label})`, {
              expectRateLimit: true,
            });
            assert.equal(
              ((await res.json()) as { code: string }).code,
              'NOT_FOUND'
            );
          }
        );
        assert.equal(insertCalled, false, `${tc.label} must not insert`);
      }

      // Prototype-inherited photo.status, photo.id, photo.place_id must be ignored -> 404
      await withStubbedRouteDeps(
        {
          placePhotos: {
            authenticatePlacePhotoUser: async () => makeAuthOk(),
            getPlacePhotosAdminClient: () =>
              makeMockAdminClient({
                photoEnvelope: {
                  data: { id: PHOTO_ID, place_id: PLACE_ID, report_count: 0 },
                  error: null,
                  status: 200,
                },
              }),
          },
        },
        async (route) => {
          const proto = Object.prototype as Record<string, unknown>;
          proto.status = 'approved';
          try {
            const res = await route.POST(makePostRequest(), makeContext());
            assert.equal(res.status, 404);
            assertSecurityHeaders(res, 'POST inherited photo.status', {
              expectRateLimit: true,
            });
          } finally {
            delete proto.status;
          }
        }
      );

      // Uppercase valid UUID params match lowercase DB UUIDs cleanly
      await withStubbedRouteDeps(
        {
          placePhotos: {
            authenticatePlacePhotoUser: async () => makeAuthOk(),
            getPlacePhotosAdminClient: () => makeMockAdminClient(),
          },
        },
        async (route) => {
          const upperPlace = PLACE_ID.toUpperCase();
          const upperPhoto = PHOTO_ID.toUpperCase();
          const res = await route.POST(
            makePostRequest(undefined, undefined, upperPlace, upperPhoto),
            makeContext(upperPlace, upperPhoto)
          );
          assert.equal(res.status, 201);
          assertSecurityHeaders(res, 'POST uppercase UUID params', {
            expectRateLimit: true,
          });
        }
      );
    });

    it('reads insertEnvelope.error.code strictly via Object.hasOwn without prototype walking', async () => {
      // Prototype-inherited code='23505' must NOT trigger 409 ALREADY_REPORTED
      const inheritedCodeError = Object.create({ code: '23505' }) as Record<
        string,
        unknown
      >;
      inheritedCodeError.message = 'generic db failure';

      await withStubbedRouteDeps(
        {
          placePhotos: {
            authenticatePlacePhotoUser: async () => makeAuthOk(),
            getPlacePhotosAdminClient: () =>
              makeMockAdminClient({
                insertEnvelope: {
                  data: null,
                  error: inheritedCodeError,
                  status: 400,
                },
              }),
          },
        },
        async (route) => {
          const res = await route.POST(makePostRequest(), makeContext());
          assert.equal(res.status, 500);
          assertSecurityHeaders(res, 'POST inherited error.code', {
            expectRateLimit: true,
          });
          assert.equal(
            ((await res.json()) as { code: string }).code,
            'REPORT_FAILED'
          );
        }
      );

      // Object.prototype.code = '23505' must NOT trigger 409 ALREADY_REPORTED
      await withStubbedRouteDeps(
        {
          placePhotos: {
            authenticatePlacePhotoUser: async () => makeAuthOk(),
            getPlacePhotosAdminClient: () =>
              makeMockAdminClient({
                insertEnvelope: {
                  data: null,
                  error: { message: 'constraint error without own code' },
                  status: 400,
                },
              }),
          },
        },
        async (route) => {
          const proto = Object.prototype as Record<string, unknown>;
          proto.code = '23505';
          try {
            const res = await route.POST(makePostRequest(), makeContext());
            assert.equal(res.status, 500);
            assert.equal(
              ((await res.json()) as { code: string }).code,
              'REPORT_FAILED'
            );
          } finally {
            delete proto.code;
          }
        }
      );

      // Throwing error.code getter must not crash -> 500 REPORT_FAILED
      const throwingCodeError = Object.defineProperty(
        { message: 'error with throwing code' },
        'code',
        {
          enumerable: true,
          get() {
            throw new Error('code getter boom');
          },
        }
      );
      await withStubbedRouteDeps(
        {
          placePhotos: {
            authenticatePlacePhotoUser: async () => makeAuthOk(),
            getPlacePhotosAdminClient: () =>
              makeMockAdminClient({
                insertEnvelope: {
                  data: null,
                  error: throwingCodeError,
                  status: 400,
                },
              }),
          },
        },
        async (route) => {
          const res = await route.POST(makePostRequest(), makeContext());
          assert.equal(res.status, 500);
          assert.equal(
            ((await res.json()) as { code: string }).code,
            'REPORT_FAILED'
          );
        }
      );
    });

    it('clamps nextReportCount safely within 0..MAX_SAFE_INTEGER and ignores inherited report_count', async () => {
      const cases: ReadonlyArray<{
        readonly label: string;
        readonly rawCount: unknown;
        readonly expectedNext: number;
      }> = [
        { label: 'zero', rawCount: 0, expectedNext: 1 },
        { label: 'negative zero', rawCount: -0, expectedNext: 1 },
        { label: 'negative int', rawCount: -42, expectedNext: 1 },
        { label: 'NaN', rawCount: Number.NaN, expectedNext: 1 },
        {
          label: 'Infinity',
          rawCount: Number.POSITIVE_INFINITY,
          expectedNext: 1,
        },
        { label: 'string', rawCount: '99', expectedNext: 1 },
        { label: 'null', rawCount: null, expectedNext: 1 },
        { label: 'fractional positive', rawCount: 4.9, expectedNext: 5 },
        {
          label: 'MAX_SAFE_INTEGER - 1',
          rawCount: Number.MAX_SAFE_INTEGER - 1,
          expectedNext: Number.MAX_SAFE_INTEGER,
        },
        {
          label: 'MAX_SAFE_INTEGER saturated',
          rawCount: Number.MAX_SAFE_INTEGER,
          expectedNext: Number.MAX_SAFE_INTEGER,
        },
        {
          label: 'huge float 1e308 saturated',
          rawCount: 1e308,
          expectedNext: Number.MAX_SAFE_INTEGER,
        },
      ];

      for (const tc of cases) {
        let updatedCount: unknown;
        await withStubbedRouteDeps(
          {
            placePhotos: {
              authenticatePlacePhotoUser: async () => makeAuthOk(),
              getPlacePhotosAdminClient: () =>
                makeMockAdminClient({
                  photoEnvelope: {
                    data: makeApprovedPhotoRow({ report_count: tc.rawCount }),
                    error: null,
                    status: 200,
                  },
                  onUpdate: (payload) => {
                    updatedCount = payload.report_count;
                  },
                }),
            },
          },
          async (route) => {
            const res = await route.POST(makePostRequest(), makeContext());
            assert.equal(res.status, 201, tc.label);
            assertSecurityHeaders(res, `POST report_count (${tc.label})`, {
              expectRateLimit: true,
            });
            const json = (await res.json()) as {
              ok: boolean;
              data: { report_count: number };
            };
            assert.equal(json.data.report_count, tc.expectedNext, tc.label);
            assert.equal(updatedCount, tc.expectedNext, tc.label);
            assert.ok(
              Number.isSafeInteger(json.data.report_count) &&
                json.data.report_count >= 0 &&
                json.data.report_count <= Number.MAX_SAFE_INTEGER,
              tc.label
            );
          }
        );
      }

      // Inherited Object.prototype.report_count must be ignored -> 1
      await withStubbedRouteDeps(
        {
          placePhotos: {
            authenticatePlacePhotoUser: async () => makeAuthOk(),
            getPlacePhotosAdminClient: () =>
              makeMockAdminClient({
                photoEnvelope: {
                  data: {
                    id: PHOTO_ID,
                    place_id: PLACE_ID,
                    status: 'approved',
                  },
                  error: null,
                  status: 200,
                },
              }),
          },
        },
        async (route) => {
          const proto = Object.prototype as Record<string, unknown>;
          proto.report_count = 999;
          try {
            const res = await route.POST(makePostRequest(), makeContext());
            assert.equal(res.status, 201);
            const json = (await res.json()) as {
              data: { report_count: number };
            };
            assert.equal(json.data.report_count, 1);
          } finally {
            delete proto.report_count;
          }
        }
      );
    });
  });

  describe('5. Logger fault tolerance, route param hardening, and fresh fallback headers', () => {
    it('returns sanitized 500/201 even when log.error, log.warn, and serializeError throw', async () => {
      const throwingLogger = {
        createLogger: () => ({
          error() {
            throw new Error('logger.error crashed');
          },
          warn() {
            throw new Error('logger.warn crashed');
          },
          info() {},
        }),
        serializeError() {
          throw new Error('serializeError crashed');
        },
      };

      // OPTIONS catch block with throwing logger -> sanitized 500
      await withStubbedRouteDeps(
        {
          logger: throwingLogger,
          placePhotos: {
            buildPlacePhotosResponseHeaders: () => {
              throw new Error('cors boom');
            },
          },
        },
        async (route) => {
          const optRes = await route.OPTIONS(makeOptionsRequest());
          assert.equal(optRes.status, 500);
          assertSecurityHeaders(optRes, 'OPTIONS throwing logger', {
            expectAllowOrigin: null,
          });
          assert.deepEqual(await optRes.json(), {
            ok: false,
            error: 'Internal server error',
            code: 'INTERNAL_ERROR',
          });
        }
      );

      // POST catch block with throwing logger -> sanitized 500 with fresh headers
      await withStubbedRouteDeps(
        {
          logger: throwingLogger,
          placePhotos: {
            authenticatePlacePhotoUser: async () => makeAuthOk(),
            getPlacePhotosAdminClient: () =>
              makeMockAdminClient({
                throwOnFetch: new Error('db socket exploded'),
              }),
          },
        },
        async (route) => {
          const postRes = await route.POST(makePostRequest(), makeContext());
          assert.equal(postRes.status, 500);
          assertSecurityHeaders(postRes, 'POST catch throwing logger', {
            expectAllowOrigin: ALLOWED_ORIGIN,
          });
          assert.deepEqual(await postRes.json(), {
            ok: false,
            error: 'Internal server error',
            code: 'INTERNAL_ERROR',
          });
        }
      );

      // POST post-insert counter update failure with throwing log.warn -> still 201
      await withStubbedRouteDeps(
        {
          logger: throwingLogger,
          placePhotos: {
            authenticatePlacePhotoUser: async () => makeAuthOk(),
            getPlacePhotosAdminClient: () =>
              makeMockAdminClient({
                throwOnUpdate: new Error('counter update failed'),
              }),
          },
        },
        async (route) => {
          const postRes = await route.POST(makePostRequest(), makeContext());
          assert.equal(postRes.status, 201);
          assertSecurityHeaders(postRes, 'POST counter throw + throwing warn', {
            expectRateLimit: true,
          });
        }
      );
    });

    it('rejects control chars, lone surrogates, overlong UUIDs, and prototype-polluting params with 400 INVALID_ID', async () => {
      const badContexts: unknown[] = [
        {
          params: Promise.resolve({
            id: `${PLACE_ID}\u0000`,
            photoId: PHOTO_ID,
          }),
        },
        {
          params: Promise.resolve({
            id: PLACE_ID,
            photoId: `${PHOTO_ID}\uD800`,
          }),
        },
        {
          params: Promise.resolve({
            id: ' '.repeat(70) + PLACE_ID,
            photoId: PHOTO_ID,
          }),
        },
        {
          params: Promise.resolve(
            JSON.parse(
              `{"__proto__":{"x":1},"id":"${PLACE_ID}","photoId":"${PHOTO_ID}"}`
            )
          ),
        },
        Object.defineProperty(
          { params: Promise.resolve({ id: PLACE_ID, photoId: PHOTO_ID }) },
          '__proto__',
          { value: {}, enumerable: true, configurable: true, writable: true }
        ),
      ];

      for (const badCtx of badContexts) {
        const res = await reportRoute.POST(
          makePostRequest(),
          badCtx as { params: Promise<{ id: string; photoId: string }> }
        );
        assert.equal(res.status, 400);
        assertSecurityHeaders(res, 'POST bad params', {
          expectAllowOrigin: ALLOWED_ORIGIN,
        });
        assert.equal(
          ((await res.json()) as { code: string }).code,
          'INVALID_ID'
        );
      }
    });
  });
});
