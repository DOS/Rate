import assert from 'node:assert/strict';
import Module from 'node:module';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { NextRequest, NextResponse } from 'next/server';
import {
  resetPlacePhotoRateLimitersForTests,
  resetPlacePhotosTestOverrides,
  type PlacePhotosAdminClient,
} from '@/server/rate/place-photos';
import type { AuthenticatedRateRequest } from '@/server/rate/request-auth';
import * as photoItemRoute from '../places/[id]/photos/[photoId]/route';

const PLACE_ID = '11111111-1111-4111-8111-111111115595';
const OTHER_PLACE_ID = '33333333-3333-4333-8333-333333335595';
const PHOTO_ID = '22222222-2222-4222-8222-222222225595';
const OTHER_PHOTO_ID = '44444444-4444-4444-8444-444444445595';
const USER_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaa5595';
const OTHER_USER_ID = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbb5595';
const ALLOWED_ORIGIN = 'https://rate.vn';
const DISALLOWED_ORIGIN = 'https://evil.example';

function makeAuthOk(userId = USER_ID): AuthenticatedRateRequest {
  return {
    ok: true,
    userId,
    email: 'owner@rate.vn',
    user: { id: userId } as unknown as AuthenticatedRateRequest['user'],
    rateClient: {} as AuthenticatedRateRequest['rateClient'],
  };
}

function makeExistingPhotoRow(
  overrides: Record<string, unknown> = {}
): Record<string, unknown> {
  return {
    id: PHOTO_ID,
    place_id: PLACE_ID,
    uploader_id: USER_ID,
    uploader_display_name: 'Cafe Owner',
    source: 'owner',
    review_id: null,
    storage_path: `${PLACE_ID}/${PHOTO_ID}.webp`,
    thumb_storage_path: `${PLACE_ID}/${PHOTO_ID}_thumb.webp`,
    width: 1200,
    height: 900,
    status: 'approved',
    is_primary: false,
    created_at: '2026-12-27T00:00:00.000Z',
    ...overrides,
  };
}

interface MockDbOptions {
  readonly fetchEnvelope?: unknown;
  readonly clearEnvelope?: unknown;
  readonly updateEnvelope?: unknown;
  readonly deleteEnvelope?: unknown;
  readonly storageRemoveResult?: unknown;
  readonly storageRemoveThrow?: unknown;
  readonly storageOverride?: unknown;
  readonly hasStorageOverride?: boolean;
  readonly throwOnFetch?: Error;
  readonly throwOnClear?: Error;
  readonly throwOnUpdate?: Error;
  readonly throwOnDelete?: Error;
  readonly onUpdate?: () => void;
  readonly onDelete?: () => void;
  readonly onStorageRemove?: (paths: string[]) => void;
}

function makeMockAdminClient(opts: MockDbOptions = {}): PlacePhotosAdminClient {
  const defaultStorage = {
    from() {
      return {
        async remove(paths: string[]) {
          opts.onStorageRemove?.(paths);
          if (opts.storageRemoveThrow !== undefined) {
            throw opts.storageRemoveThrow;
          }
          if ('storageRemoveResult' in opts) {
            return opts.storageRemoveResult;
          }
          return { data: paths.map((name) => ({ name })), error: null };
        },
      };
    },
  };

  const client: Record<string, unknown> = {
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
                              opts.fetchEnvelope ?? {
                                data: makeExistingPhotoRow(),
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
              update() {
                opts.onUpdate?.();
                return {
                  eq() {
                    return {
                      eq() {
                        const builder = {
                          select() {
                            return {
                              async single() {
                                if (opts.throwOnUpdate) {
                                  throw opts.throwOnUpdate;
                                }
                                return (
                                  opts.updateEnvelope ?? {
                                    data: makeExistingPhotoRow({
                                      is_primary: true,
                                    }),
                                    error: null,
                                    status: 200,
                                  }
                                );
                              },
                            };
                          },
                          then(
                            resolve: (value: unknown) => unknown,
                            reject?: (err: unknown) => unknown
                          ) {
                            const run = async () => {
                              if (opts.throwOnClear) throw opts.throwOnClear;
                              return (
                                opts.clearEnvelope ?? {
                                  data: null,
                                  error: null,
                                  status: 204,
                                }
                              );
                            };
                            return run().then(resolve, reject);
                          },
                        };
                        return builder;
                      },
                    };
                  },
                };
              },
              delete() {
                opts.onDelete?.();
                return {
                  eq() {
                    return {
                      async eq() {
                        if (opts.throwOnDelete) throw opts.throwOnDelete;
                        return (
                          opts.deleteEnvelope ?? {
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
          throw new Error(`Unexpected table: ${table}`);
        },
      };
    },
  };

  if (opts.hasStorageOverride) {
    client.storage = opts.storageOverride;
  } else {
    client.storage = defaultStorage;
  }

  return client as unknown as PlacePhotosAdminClient;
}

function makeOptionsRequest(
  headers: Record<string, string> = { origin: ALLOWED_ORIGIN }
): NextRequest {
  return new NextRequest(
    `https://rate.vn/api/v1/rate/places/${PLACE_ID}/photos/${PHOTO_ID}`,
    { method: 'OPTIONS', headers }
  );
}

function makePatchRequest(
  body: string | null = JSON.stringify({ is_primary: true }),
  headers: Record<string, string> = {
    origin: ALLOWED_ORIGIN,
    'content-type': 'application/json',
  },
  placeId: string = PLACE_ID,
  photoId: string = PHOTO_ID
): NextRequest {
  return new NextRequest(
    `https://rate.vn/api/v1/rate/places/${placeId}/photos/${photoId}`,
    {
      method: 'PATCH',
      headers,
      ...(body !== null ? { body } : {}),
    }
  );
}

function makeDeleteRequest(
  headers: Record<string, string> = { origin: ALLOWED_ORIGIN },
  placeId: string = PLACE_ID,
  photoId: string = PHOTO_ID
): NextRequest {
  return new NextRequest(
    `https://rate.vn/api/v1/rate/places/${placeId}/photos/${photoId}`,
    { method: 'DELETE', headers }
  );
}

function makeContext(
  placeId: string = PLACE_ID,
  photoId: string = PHOTO_ID
): { params: Promise<{ id: string; photoId: string }> } {
  return { params: Promise.resolve({ id: placeId, photoId }) };
}

function makeRevokedProxy(): unknown {
  const { proxy, revoke } = Proxy.revocable({ ok: true }, {});
  revoke();
  return proxy;
}

function assertSecurityHeaders(
  response: Response,
  label: string,
  options?: {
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
  if (options?.expectAllowOrigin !== undefined) {
    assert.equal(
      response.headers.get('access-control-allow-origin'),
      options.expectAllowOrigin,
      `${label}: unexpected Access-Control-Allow-Origin`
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
  fn: (route: typeof photoItemRoute) => Promise<void>
): Promise<void> {
  const routePath = require.resolve('../places/[id]/photos/[photoId]/route');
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
      require('../places/[id]/photos/[photoId]/route') as typeof photoItemRoute;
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
  process.env.NEXT_PUBLIC_SUPABASE_URL =
    'https://gulptwduchsjcsbndmua.supabase.co';
  resetPlacePhotosTestOverrides();
  resetPlacePhotoRateLimitersForTests();
});

afterEach(() => {
  resetPlacePhotosTestOverrides();
  resetPlacePhotoRateLimitersForTests();
});

describe('Wave 165: /api/v1/rate/places/[id]/photos/[photoId] hardening (DOS/Rate#5595)', () => {
  it('exports ONLY OPTIONS, PATCH, and DELETE handlers', () => {
    assert.deepEqual(Object.keys(photoItemRoute).sort(), [
      'DELETE',
      'OPTIONS',
      'PATCH',
    ]);
  });

  describe('1. Security headers, buildPlacePhotosResponseHeaders sanitization, and ensurePrivateNoStore', () => {
    it('enforces nosniff, private no-store, and Vary: Origin on OPTIONS 204 and 403', async () => {
      const allowedOpt = await photoItemRoute.OPTIONS(makeOptionsRequest());
      assert.equal(allowedOpt.status, 204);
      assertSecurityHeaders(allowedOpt, 'OPTIONS allowed origin', {
        expectAllowOrigin: ALLOWED_ORIGIN,
      });
      assert.equal(
        allowedOpt.headers.get('access-control-allow-credentials'),
        'true'
      );

      const nullOriginOpt = await photoItemRoute.OPTIONS(
        makeOptionsRequest({})
      );
      assert.equal(nullOriginOpt.status, 204);
      assertSecurityHeaders(nullOriginOpt, 'OPTIONS null origin', {
        expectAllowOrigin: null,
      });
      assert.equal(
        nullOriginOpt.headers.get('access-control-allow-credentials'),
        null
      );

      const blockedOpt = await photoItemRoute.OPTIONS(
        makeOptionsRequest({ origin: DISALLOWED_ORIGIN })
      );
      assert.equal(blockedOpt.status, 403);
      assertSecurityHeaders(blockedOpt, 'OPTIONS disallowed origin', {
        expectAllowOrigin: null,
      });
      assert.deepEqual(await blockedOpt.json(), {
        ok: false,
        error: 'Origin not allowed',
        code: 'ORIGIN_NOT_ALLOWED',
      });
    });

    it('rejects disallowed Origin on PATCH and DELETE with 403 before auth or DB access', async () => {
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
          const patchRes = await route.PATCH(
            makePatchRequest(undefined, {
              origin: DISALLOWED_ORIGIN,
              'content-type': 'application/json',
            }),
            makeContext()
          );
          assert.equal(patchRes.status, 403);
          assertSecurityHeaders(patchRes, 'PATCH disallowed origin', {
            expectAllowOrigin: null,
          });
          assert.deepEqual(await patchRes.json(), {
            ok: false,
            error: 'Origin not allowed',
            code: 'ORIGIN_NOT_ALLOWED',
          });

          const delRes = await route.DELETE(
            makeDeleteRequest({ origin: DISALLOWED_ORIGIN }),
            makeContext()
          );
          assert.equal(delRes.status, 403);
          assertSecurityHeaders(delRes, 'DELETE disallowed origin', {
            expectAllowOrigin: null,
          });
          assert.deepEqual(await delRes.json(), {
            ok: false,
            error: 'Origin not allowed',
            code: 'ORIGIN_NOT_ALLOWED',
          });
        }
      );

      assert.equal(authCalled, false);
      assert.equal(dbCalled, false);
    });

    it('sanitizes buildPlacePhotosResponseHeaders output and filters forbidden/CRLF/control/surrogate headers', async () => {
      await withStubbedRouteDeps(
        {
          placePhotos: {
            buildPlacePhotosResponseHeaders: () => {
              const rawHeaders: Record<string, unknown> = {
                'Cache-Control': 'public, max-age=86400',
                Vary: '*',
                'X-Content-Type-Options': 'sniff',
                'Set-Cookie': 'sid=evil',
                Location: 'https://evil.example',
                'Content-Type': 'text/html',
                'Content-Length': '999',
                'Transfer-Encoding': 'chunked',
                'Access-Control-Allow-Origin': '*',
                'Access-Control-Allow-Credentials': 'false',
                'X-Bad Name': 'ok',
                'X-CRLF-Header': 'good\r\nX-Injected: 1',
                'X-Ctrl-Header': 'bad\u0000value',
                'X-Surrogate-Header': 'bad\uD800value',
                'X-Non-Ascii': 'tiếng việt',
                'X-Safe-Trace': 'trace-165',
              };
              Object.defineProperty(rawHeaders, 'X-Throwing-Header', {
                enumerable: true,
                get() {
                  throw new Error('header getter boom');
                },
              });
              return {
                origin: ALLOWED_ORIGIN,
                originAllowed: true,
                headers: rawHeaders,
              };
            },
          },
        },
        async (route) => {
          const res = await route.OPTIONS(makeOptionsRequest());
          assert.equal(res.status, 204);
          assertSecurityHeaders(res, 'OPTIONS sanitized headers', {
            expectAllowOrigin: null,
          });
          assert.equal(res.headers.get('set-cookie'), null);
          assert.equal(res.headers.get('location'), null);
          assert.equal(
            res.headers.get('access-control-allow-credentials'),
            null
          );
          assert.equal(res.headers.get('x-crlf-header'), null);
          assert.equal(res.headers.get('x-ctrl-header'), null);
          assert.equal(res.headers.get('x-surrogate-header'), null);
          assert.equal(res.headers.get('x-non-ascii'), null);
          assert.equal(res.headers.get('x-safe-trace'), 'trace-165');
        }
      );
    });

    it('rejects wildcard, CRLF, or lone-surrogate origin from buildPlacePhotosResponseHeaders and strips CORS allow headers', async () => {
      for (const badOrigin of [
        '*',
        'https://*.rate.vn',
        'https://rate.vn\r\nX-Injected: 1',
        'https://rate.vn/\uD800',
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
                  'Access-Control-Allow-Methods': 'PATCH, DELETE, OPTIONS',
                },
              }),
            },
          },
          async (route) => {
            const res = await route.OPTIONS(makeOptionsRequest());
            assert.equal(
              res.status,
              403,
              `badOrigin=${JSON.stringify(badOrigin)}`
            );
            assertSecurityHeaders(
              res,
              `badOrigin=${JSON.stringify(badOrigin)}`,
              {
                expectAllowOrigin: null,
              }
            );
            assert.equal(
              res.headers.get('access-control-allow-credentials'),
              null
            );
            assert.equal(res.headers.get('access-control-allow-methods'), null);
          }
        );
      }
    });

    it('returns sanitized 500 with FALLBACK_NO_STORE_HEADERS when buildPlacePhotosResponseHeaders is malformed or throws', async () => {
      const malformedEnvelopes: unknown[] = [
        null,
        'invalid',
        [],
        makeRevokedProxy(),
        JSON.parse(
          '{"__proto__":{"x":1},"origin":null,"originAllowed":true,"headers":{}}'
        ),
        { origin: null, originAllowed: 'true', headers: {} },
        { origin: 123, originAllowed: true, headers: {} },
        { origin: null, originAllowed: true, headers: null },
        {
          origin: null,
          originAllowed: true,
          headers: JSON.parse('{"__proto__":{"x":1}}'),
        },
      ];

      for (const envelope of malformedEnvelopes) {
        await withStubbedRouteDeps(
          {
            placePhotos: {
              buildPlacePhotosResponseHeaders: () => envelope,
            },
          },
          async (route) => {
            const optRes = await route.OPTIONS(makeOptionsRequest());
            assert.equal(optRes.status, 500);
            assertSecurityHeaders(optRes, 'OPTIONS malformed CORS', {
              expectAllowOrigin: null,
            });
            assert.deepEqual(await optRes.json(), {
              ok: false,
              error: 'Internal server error',
              code: 'INTERNAL_ERROR',
            });
          }
        );
      }
    });

    it('guards ensurePrivateNoStore against non-Response, out-of-range status, plain Response, and throwing headers.set', async () => {
      // 1. Plain Response with unsafe Cache-Control and wildcard ACAO -> cloned with safe headers
      await withStubbedRouteDeps(
        {
          placePhotos: {
            authenticatePlacePhotoUser: async () => ({
              ok: false,
              response: new Response(
                JSON.stringify({
                  ok: false,
                  error: 'Unauthorized',
                  code: 'AUTH_REQUIRED',
                }),
                {
                  status: 401,
                  headers: {
                    'Content-Type': 'application/json',
                    'Cache-Control': 'public, max-age=600',
                    'Access-Control-Allow-Origin': '*',
                  },
                }
              ),
            }),
          },
        },
        async (route) => {
          const res = await route.PATCH(makePatchRequest(), makeContext());
          assert.equal(res.status, 401);
          assertSecurityHeaders(res, 'plain Response auth rejection', {
            expectAllowOrigin: null,
          });
          assert.deepEqual(await res.json(), {
            ok: false,
            error: 'Unauthorized',
            code: 'AUTH_REQUIRED',
          });
        }
      );

      // 2. NextResponse whose headers.set throws -> clones into fresh NextResponse
      await withStubbedRouteDeps(
        {
          placePhotos: {
            authenticatePlacePhotoUser: async () => {
              const resp = NextResponse.json(
                { ok: false, error: 'Unauthorized', code: 'AUTH_REQUIRED' },
                { status: 401, headers: { 'Cache-Control': 'public' } }
              );
              resp.headers.set = () => {
                throw new Error('headers.set boom');
              };
              return { ok: false, response: resp };
            },
          },
        },
        async (route) => {
          const res = await route.DELETE(makeDeleteRequest(), makeContext());
          assert.equal(res.status, 401);
          assertSecurityHeaders(res, 'throwing headers.set cloned', {
            expectAllowOrigin: null,
          });
        }
      );

      // 3. NextResponse whose headers getter throws completely -> 500 INTERNAL_ERROR
      await withStubbedRouteDeps(
        {
          placePhotos: {
            authenticatePlacePhotoUser: async () => {
              const resp = NextResponse.json(
                { ok: false, error: 'Unauthorized', code: 'AUTH_REQUIRED' },
                { status: 401 }
              );
              Object.defineProperty(resp, 'headers', {
                get() {
                  throw new Error('headers getter boom');
                },
              });
              return { ok: false, response: resp };
            },
          },
        },
        async (route) => {
          const res = await route.PATCH(makePatchRequest(), makeContext());
          assert.equal(res.status, 500);
          assertSecurityHeaders(res, 'throwing headers getter fallback', {
            expectAllowOrigin: ALLOWED_ORIGIN,
          });
          assert.deepEqual(await res.json(), {
            ok: false,
            error: 'Internal server error',
            code: 'INTERNAL_ERROR',
          });
        }
      );

      // 4. payloadTooLargeResponse returning non-Response or 200 status -> 500 INTERNAL_ERROR
      for (const bad413 of [
        null,
        { status: 413 },
        NextResponse.json({ ok: true }, { status: 200 }),
      ]) {
        await withStubbedRouteDeps(
          {
            placePhotos: {
              authenticatePlacePhotoUser: async () => makeAuthOk(),
              getPlacePhotosAdminClient: () => makeMockAdminClient(),
              verifyVerifiedPlaceOwner: async () => ({
                ok: true,
                isOwner: true,
              }),
            },
            apiHandler: {
              readBoundedJsonBody: async () => ({
                tooLarge: true,
                value: null,
              }),
              payloadTooLargeResponse: () => bad413,
            },
          },
          async (route) => {
            const res = await route.PATCH(makePatchRequest(), makeContext());
            assert.equal(res.status, 500);
            assertSecurityHeaders(res, 'malformed 413 response');
            assert.deepEqual(await res.json(), {
              ok: false,
              error: 'Internal server error',
              code: 'INTERNAL_ERROR',
            });
          }
        );
      }
    });
  });

  describe('2. Param, auth, owner, admin secret, and bounded JSON body envelope validation', () => {
    it('rejects non-plain contexts, prototype-polluted params, control chars, and lone surrogates with 400 INVALID_ID', async () => {
      const badContexts: unknown[] = [
        JSON.parse(
          `{"__proto__":{"x":1},"params":{"id":"${PLACE_ID}","photoId":"${PHOTO_ID}"}}`
        ),
        {
          params: Promise.resolve(
            JSON.parse(
              `{"__proto__":{"x":1},"id":"${PLACE_ID}","photoId":"${PHOTO_ID}"}`
            )
          ),
        },
        {
          params: Promise.resolve(
            JSON.parse(
              `{"constructor":{"x":1},"id":"${PLACE_ID}","photoId":"${PHOTO_ID}"}`
            )
          ),
        },
        {
          params: Promise.resolve(
            JSON.parse(
              `{"prototype":{"x":1},"id":"${PLACE_ID}","photoId":"${PHOTO_ID}"}`
            )
          ),
        },
        {
          params: Promise.resolve({
            id: `${PLACE_ID}\n`,
            photoId: PHOTO_ID,
          }),
        },
        {
          params: Promise.resolve({
            id: PLACE_ID,
            photoId: `${PHOTO_ID}\u0000`,
          }),
        },
        {
          params: Promise.resolve({
            id: `${PLACE_ID}\uD800`,
            photoId: PHOTO_ID,
          }),
        },
        {
          params: Promise.resolve({
            id: PLACE_ID,
            photoId: `${PHOTO_ID}\uDC00`,
          }),
        },
        {
          params: Promise.resolve({
            id: `${' '.repeat(40)}${PLACE_ID}`,
            photoId: PHOTO_ID,
          }),
        },
      ];

      for (const badCtx of badContexts) {
        const patchRes = await photoItemRoute.PATCH(
          makePatchRequest(),
          badCtx as { params: Promise<{ id: string; photoId: string }> }
        );
        assert.equal(patchRes.status, 400);
        assertSecurityHeaders(patchRes, 'PATCH bad params');
        assert.equal(
          ((await patchRes.json()) as { code: string }).code,
          'INVALID_ID'
        );

        const delRes = await photoItemRoute.DELETE(
          makeDeleteRequest(),
          badCtx as { params: Promise<{ id: string; photoId: string }> }
        );
        assert.equal(delRes.status, 400);
        assertSecurityHeaders(delRes, 'DELETE bad params');
        assert.equal(
          ((await delRes.json()) as { code: string }).code,
          'INVALID_ID'
        );
      }
    });

    it('rejects malformed authenticatePlacePhotoUser envelopes and non-UUID userId with 500 INTERNAL_ERROR', async () => {
      const badAuthEnvelopes: unknown[] = [
        null,
        [],
        makeRevokedProxy(),
        JSON.parse(`{"__proto__":{"x":1},"ok":true,"userId":"${USER_ID}"}`),
        { ok: 'true', userId: USER_ID },
        { ok: true, userId: '' },
        { ok: true, userId: '   ' },
        { ok: true, userId: 'not-a-uuid' },
        { ok: true, userId: `${USER_ID}\n` },
        { ok: true, userId: `${USER_ID}\uD800` },
        { ok: true, userId: 12345 },
        { ok: false, response: null },
        { ok: false, response: { status: 401 } },
        {
          ok: false,
          response: NextResponse.json({ ok: true }, { status: 200 }),
        },
      ];

      for (const badAuth of badAuthEnvelopes) {
        await withStubbedRouteDeps(
          {
            placePhotos: {
              authenticatePlacePhotoUser: async () => badAuth,
              getPlacePhotosAdminClient: () => makeMockAdminClient(),
            },
          },
          async (route) => {
            const patchRes = await route.PATCH(
              makePatchRequest(),
              makeContext()
            );
            assert.equal(patchRes.status, 500);
            assertSecurityHeaders(patchRes, 'PATCH bad auth envelope');
            assert.equal(
              ((await patchRes.json()) as { code: string }).code,
              'INTERNAL_ERROR'
            );

            const delRes = await route.DELETE(
              makeDeleteRequest(),
              makeContext()
            );
            assert.equal(delRes.status, 500);
            assertSecurityHeaders(delRes, 'DELETE bad auth envelope');
            assert.equal(
              ((await delRes.json()) as { code: string }).code,
              'INTERNAL_ERROR'
            );
          }
        );
      }
    });

    it('validates verifyVerifiedPlaceOwner envelopes and clamps error statuses to 400..599', async () => {
      const malformedOwnerResults: unknown[] = [
        null,
        [],
        makeRevokedProxy(),
        JSON.parse('{"__proto__":{"x":1},"ok":true,"isOwner":true}'),
        { ok: 'true', isOwner: true },
        { ok: true, isOwner: 'true' },
        { ok: true, isOwner: 1 },
        { ok: true },
      ];

      for (const badOwner of malformedOwnerResults) {
        await withStubbedRouteDeps(
          {
            placePhotos: {
              authenticatePlacePhotoUser: async () => makeAuthOk(),
              getPlacePhotosAdminClient: () => makeMockAdminClient(),
              verifyVerifiedPlaceOwner: async () => badOwner,
            },
          },
          async (route) => {
            const res = await route.PATCH(makePatchRequest(), makeContext());
            assert.equal(res.status, 500);
            assertSecurityHeaders(res, 'PATCH malformed owner check');
            assert.deepEqual(await res.json(), {
              ok: false,
              error: 'Internal server error',
              code: 'INTERNAL_ERROR',
            });
          }
        );
      }

      // Out-of-range statuses clamp/fallback to 500; unsafe error/code sanitize
      for (const badStatus of [0, -0, 200, 302, 399, 600, 999, NaN, '503']) {
        await withStubbedRouteDeps(
          {
            placePhotos: {
              authenticatePlacePhotoUser: async () => makeAuthOk(),
              getPlacePhotosAdminClient: () => makeMockAdminClient(),
              verifyVerifiedPlaceOwner: async () => ({
                ok: false,
                status: badStatus,
                error: 'Owner\r\ncheck\u0000failed',
                code: 'BAD CODE\n!',
              }),
            },
          },
          async (route) => {
            const res = await route.PATCH(makePatchRequest(), makeContext());
            assert.equal(res.status, 500, `status=${String(badStatus)}`);
            assertSecurityHeaders(res, 'PATCH clamped owner status');
            assert.deepEqual(await res.json(), {
              ok: false,
              error: 'Owner checkfailed',
              code: 'QUERY_FAILED',
            });
          }
        );
      }

      // Valid 400..599 status preserved
      for (const validStatus of [400, 403, 503, 599]) {
        await withStubbedRouteDeps(
          {
            placePhotos: {
              authenticatePlacePhotoUser: async () => makeAuthOk(),
              getPlacePhotosAdminClient: () => makeMockAdminClient(),
              verifyVerifiedPlaceOwner: async () => ({
                ok: false,
                status: validStatus,
                error: 'Service unavailable',
                code: 'schema_unavailable',
              }),
            },
          },
          async (route) => {
            const res = await route.PATCH(makePatchRequest(), makeContext());
            assert.equal(res.status, validStatus);
            assertSecurityHeaders(
              res,
              `PATCH valid owner status ${validStatus}`
            );
            assert.deepEqual(await res.json(), {
              ok: false,
              error: 'Service unavailable',
              code: 'schema_unavailable',
            });
          }
        );
      }
    });

    it('enforces strict === true plain-record check on verifyPlacePhotoAdminSecret in DELETE', async () => {
      const forgedAdminSecrets: unknown[] = [
        null,
        undefined,
        true,
        [],
        makeRevokedProxy(),
        { configured: true, authorized: 'true' },
        { configured: true, authorized: 1 },
        { configured: false, authorized: true },
        Object.create({ configured: true, authorized: true }),
        JSON.parse('{"__proto__":{"x":1},"configured":true,"authorized":true}'),
        JSON.parse(
          '{"constructor":{"x":1},"configured":true,"authorized":true}'
        ),
        {
          configured: true,
          get authorized() {
            throw new Error('admin getter boom');
          },
        },
        {
          authorized: true,
          get configured() {
            throw new Error('configured getter boom');
          },
        },
      ];

      for (const forged of forgedAdminSecrets) {
        let authFallbackCalled = false;
        await withStubbedRouteDeps(
          {
            placePhotos: {
              verifyPlacePhotoAdminSecret: () => forged,
              authenticatePlacePhotoUser: async () => {
                authFallbackCalled = true;
                return {
                  ok: false,
                  response: NextResponse.json(
                    { ok: false, error: 'Unauthorized', code: 'AUTH_REQUIRED' },
                    { status: 401 }
                  ),
                };
              },
              getPlacePhotosAdminClient: () => makeMockAdminClient(),
            },
          },
          async (route) => {
            const res = await route.DELETE(makeDeleteRequest(), makeContext());
            assert.equal(res.status, 401);
            assertSecurityHeaders(res, 'DELETE forged admin fallback');
          }
        );
        assert.equal(
          authFallbackCalled,
          true,
          'forged admin secret must fall through to user auth'
        );
      }

      // Genuine { configured: true, authorized: true } deletes another user's photo without user auth
      let userAuthCalled = false;
      await withStubbedRouteDeps(
        {
          placePhotos: {
            verifyPlacePhotoAdminSecret: () => ({
              configured: true,
              authorized: true,
            }),
            authenticatePlacePhotoUser: async () => {
              userAuthCalled = true;
              return makeAuthOk();
            },
            getPlacePhotosAdminClient: () =>
              makeMockAdminClient({
                fetchEnvelope: {
                  data: makeExistingPhotoRow({ uploader_id: OTHER_USER_ID }),
                  error: null,
                  status: 200,
                },
              }),
          },
        },
        async (route) => {
          const res = await route.DELETE(makeDeleteRequest(), makeContext());
          assert.equal(res.status, 200);
          assertSecurityHeaders(res, 'DELETE valid admin secret');
          assert.deepEqual(await res.json(), {
            ok: true,
            data: { deleted: true, id: PHOTO_ID },
          });
        }
      );
      assert.equal(userAuthCalled, false);
    });

    it('validates readBoundedJsonBody envelope and rejects own __proto__/constructor/prototype keys', async () => {
      // 1. Malformed body envelopes -> 500 INTERNAL_ERROR
      for (const badEnvelope of [
        null,
        [],
        makeRevokedProxy(),
        JSON.parse('{"__proto__":{"x":1},"tooLarge":false,"value":{}}'),
        { tooLarge: 'false', value: { is_primary: true } },
        {
          tooLarge: false,
          get value() {
            throw new Error('value getter boom');
          },
        },
      ]) {
        await withStubbedRouteDeps(
          {
            placePhotos: {
              authenticatePlacePhotoUser: async () => makeAuthOk(),
              getPlacePhotosAdminClient: () => makeMockAdminClient(),
              verifyVerifiedPlaceOwner: async () => ({
                ok: true,
                isOwner: true,
              }),
            },
            apiHandler: {
              readBoundedJsonBody: async () => badEnvelope,
            },
          },
          async (route) => {
            const res = await route.PATCH(makePatchRequest(), makeContext());
            assert.equal(res.status, 500);
            assertSecurityHeaders(res, 'PATCH malformed body envelope');
            assert.deepEqual(await res.json(), {
              ok: false,
              error: 'Internal server error',
              code: 'INTERNAL_ERROR',
            });
          }
        );
      }

      // 2. Own __proto__ / constructor / prototype keys in JSON body -> 400 INVALID_BODY
      for (const pollutedBody of [
        '{"__proto__":{"polluted":true},"is_primary":true}',
        '{"constructor":{"polluted":true},"is_primary":true}',
        '{"prototype":{"polluted":true},"is_primary":true}',
      ]) {
        let dbTouched = false;
        await withStubbedRouteDeps(
          {
            placePhotos: {
              authenticatePlacePhotoUser: async () => makeAuthOk(),
              getPlacePhotosAdminClient: () =>
                makeMockAdminClient({
                  onUpdate: () => {
                    dbTouched = true;
                  },
                }),
              verifyVerifiedPlaceOwner: async () => ({
                ok: true,
                isOwner: true,
              }),
            },
          },
          async (route) => {
            const res = await route.PATCH(
              makePatchRequest(pollutedBody),
              makeContext()
            );
            assert.equal(res.status, 400, `body=${pollutedBody}`);
            assertSecurityHeaders(res, `PATCH polluted body ${pollutedBody}`);
            assert.equal(
              ((await res.json()) as { code: string }).code,
              'INVALID_BODY'
            );
          }
        );
        assert.equal(dbTouched, false);
      }
    });
  });

  describe('3. PATCH row validation and PostgREST status clamping', () => {
    it('rejects non-plain or unreadable existing rows with 503 QUERY_FAILED and mismatched id/place_id with 404 NOT_FOUND', async () => {
      // Non-plain or unreadable existing row -> 503 QUERY_FAILED
      const badExistingRows: unknown[] = [
        JSON.parse(
          `{"__proto__":{"x":1},"id":"${PHOTO_ID}","place_id":"${PLACE_ID}","status":"approved"}`
        ),
        new Date(),
        {
          id: PHOTO_ID,
          place_id: PLACE_ID,
          get status() {
            throw new Error('status getter boom');
          },
        },
      ];

      for (const badRow of badExistingRows) {
        await withStubbedRouteDeps(
          {
            placePhotos: {
              authenticatePlacePhotoUser: async () => makeAuthOk(),
              getPlacePhotosAdminClient: () => makeMockAdminClient(),
              verifyVerifiedPlaceOwner: async () => ({
                ok: true,
                isOwner: true,
              }),
              validatePlacePhotoPostgrestEnvelope: () => ({
                ok: true,
                data: badRow,
                count: null,
                status: 200,
              }),
            },
          },
          async (route) => {
            const res = await route.PATCH(makePatchRequest(), makeContext());
            assert.equal(res.status, 503);
            assertSecurityHeaders(res, 'PATCH bad existing row');
            assert.equal(
              ((await res.json()) as { code: string }).code,
              'QUERY_FAILED'
            );
          }
        );
      }

      // Mismatched existing.id or existing.place_id -> 404 NOT_FOUND without mutating DB
      const mismatchedRows = [
        makeExistingPhotoRow({ id: OTHER_PHOTO_ID }),
        makeExistingPhotoRow({ place_id: OTHER_PLACE_ID }),
        makeExistingPhotoRow({ id: `${PHOTO_ID}\n` }),
        makeExistingPhotoRow({ place_id: `${PLACE_ID}\uD800` }),
        makeExistingPhotoRow({ id: 123 }),
      ];

      for (const mismatchedRow of mismatchedRows) {
        let updateCalled = false;
        await withStubbedRouteDeps(
          {
            placePhotos: {
              authenticatePlacePhotoUser: async () => makeAuthOk(),
              getPlacePhotosAdminClient: () =>
                makeMockAdminClient({
                  fetchEnvelope: {
                    data: mismatchedRow,
                    error: null,
                    status: 200,
                  },
                  onUpdate: () => {
                    updateCalled = true;
                  },
                }),
              verifyVerifiedPlaceOwner: async () => ({
                ok: true,
                isOwner: true,
              }),
            },
          },
          async (route) => {
            const res = await route.PATCH(makePatchRequest(), makeContext());
            assert.equal(res.status, 404);
            assertSecurityHeaders(res, 'PATCH mismatched row ids');
            assert.equal(
              ((await res.json()) as { code: string }).code,
              'NOT_FOUND'
            );
          }
        );
        assert.equal(updateCalled, false);
      }
    });

    it('rejects updated row with mismatched id/place_id or non-plain toPlacePhotoApiItem output with 500 UPDATE_FAILED', async () => {
      await withStubbedRouteDeps(
        {
          placePhotos: {
            authenticatePlacePhotoUser: async () => makeAuthOk(),
            getPlacePhotosAdminClient: () =>
              makeMockAdminClient({
                updateEnvelope: {
                  data: makeExistingPhotoRow({ id: OTHER_PHOTO_ID }),
                  error: null,
                  status: 200,
                },
              }),
            verifyVerifiedPlaceOwner: async () => ({
              ok: true,
              isOwner: true,
            }),
          },
        },
        async (route) => {
          const res = await route.PATCH(makePatchRequest(), makeContext());
          assert.equal(res.status, 500);
          assertSecurityHeaders(res, 'PATCH mismatched updated row');
          assert.equal(
            ((await res.json()) as { code: string }).code,
            'UPDATE_FAILED'
          );
        }
      );
    });

    it('clamps out-of-range placePhotoPostgrestFailureStatus to 500 on PATCH and DELETE failures', async () => {
      for (const badStatus of [0, -0, 200, 302, 600, NaN, '503']) {
        await withStubbedRouteDeps(
          {
            placePhotos: {
              authenticatePlacePhotoUser: async () => makeAuthOk(),
              getPlacePhotosAdminClient: () =>
                makeMockAdminClient({
                  fetchEnvelope: {
                    data: null,
                    error: { message: 'db error' },
                    status: 500,
                  },
                }),
              verifyVerifiedPlaceOwner: async () => ({
                ok: true,
                isOwner: true,
              }),
              placePhotoPostgrestFailureStatus: () => badStatus,
            },
          },
          async (route) => {
            const patchRes = await route.PATCH(
              makePatchRequest(),
              makeContext()
            );
            assert.equal(patchRes.status, 500);
            assertSecurityHeaders(patchRes, 'PATCH clamped PostgREST status');

            const delRes = await route.DELETE(
              makeDeleteRequest(),
              makeContext()
            );
            assert.equal(delRes.status, 500);
            assertSecurityHeaders(delRes, 'DELETE clamped PostgREST status');
          }
        );
      }
    });
  });

  describe('4. DELETE uploader_id validation, storage path sanitization/dedup, and storage client guards', () => {
    it('forbids DELETE when existing.uploader_id is non-string, empty, control-char, lone-surrogate, or mismatched', async () => {
      const badUploaders: unknown[] = [
        null,
        undefined,
        '',
        12345,
        OTHER_USER_ID,
        `${USER_ID}\n`,
        `${USER_ID}\uD800`,
        { toString: () => USER_ID },
      ];

      for (const badUploader of badUploaders) {
        let deleteCalled = false;
        let storageCalled = false;
        await withStubbedRouteDeps(
          {
            placePhotos: {
              authenticatePlacePhotoUser: async () => makeAuthOk(),
              getPlacePhotosAdminClient: () =>
                makeMockAdminClient({
                  fetchEnvelope: {
                    data: makeExistingPhotoRow({ uploader_id: badUploader }),
                    error: null,
                    status: 200,
                  },
                  onDelete: () => {
                    deleteCalled = true;
                  },
                  onStorageRemove: () => {
                    storageCalled = true;
                  },
                }),
            },
          },
          async (route) => {
            const res = await route.DELETE(makeDeleteRequest(), makeContext());
            assert.equal(res.status, 403);
            assertSecurityHeaders(res, 'DELETE bad uploader_id');
            assert.equal(
              ((await res.json()) as { code: string }).code,
              'FORBIDDEN'
            );
          }
        );
        assert.equal(deleteCalled, false);
        assert.equal(storageCalled, false);
      }
    });

    it('rejects mismatched existing.id/place_id on DELETE with 404 before deleting row or storage', async () => {
      let deleteCalled = false;
      let storageCalled = false;

      await withStubbedRouteDeps(
        {
          placePhotos: {
            authenticatePlacePhotoUser: async () => makeAuthOk(),
            getPlacePhotosAdminClient: () =>
              makeMockAdminClient({
                fetchEnvelope: {
                  data: makeExistingPhotoRow({ place_id: OTHER_PLACE_ID }),
                  error: null,
                  status: 200,
                },
                onDelete: () => {
                  deleteCalled = true;
                },
                onStorageRemove: () => {
                  storageCalled = true;
                },
              }),
          },
        },
        async (route) => {
          const res = await route.DELETE(makeDeleteRequest(), makeContext());
          assert.equal(res.status, 404);
          assertSecurityHeaders(res, 'DELETE mismatched place_id');
          assert.equal(
            ((await res.json()) as { code: string }).code,
            'NOT_FOUND'
          );
        }
      );

      assert.equal(deleteCalled, false);
      assert.equal(storageCalled, false);
    });

    it('filters traversal, control-char, lone-surrogate, and overlong storage paths and deduplicates identical paths', async () => {
      const unsafePaths = [
        '../etc/passwd',
        `${PLACE_ID}/../other.webp`,
        `${PLACE_ID}/./photo.webp`,
        `${PLACE_ID}/.`,
        `/${PLACE_ID}/${PHOTO_ID}.webp`,
        `${PLACE_ID}/${PHOTO_ID}.webp/`,
        `${PLACE_ID}//${PHOTO_ID}.webp`,
        `${PLACE_ID}\\${PHOTO_ID}.webp`,
        `${PLACE_ID}/${PHOTO_ID}\n.webp`,
        `${PLACE_ID}/${PHOTO_ID}\u0000.webp`,
        `${PLACE_ID}/${PHOTO_ID}\uD800.webp`,
        `${PLACE_ID}/${PHOTO_ID}\uDC00.webp`,
        `${PLACE_ID}/%2e%2e/secret.webp`,
        `${PLACE_ID}/${'a'.repeat(520)}.webp`,
      ];

      // 1. Unsafe storage_path + valid thumb_storage_path -> only valid thumb removed
      const validThumb = `${PLACE_ID}/${PHOTO_ID}_thumb.webp`;
      for (const unsafePath of unsafePaths) {
        const removedBatches: string[][] = [];
        await withStubbedRouteDeps(
          {
            placePhotos: {
              authenticatePlacePhotoUser: async () => makeAuthOk(),
              getPlacePhotosAdminClient: () =>
                makeMockAdminClient({
                  fetchEnvelope: {
                    data: makeExistingPhotoRow({
                      storage_path: unsafePath,
                      thumb_storage_path: validThumb,
                    }),
                    error: null,
                    status: 200,
                  },
                  onStorageRemove: (paths) => removedBatches.push(paths),
                }),
            },
          },
          async (route) => {
            const res = await route.DELETE(makeDeleteRequest(), makeContext());
            assert.equal(res.status, 200, `unsafePath=${unsafePath}`);
            assertSecurityHeaders(res, 'DELETE partial safe storage path');
          }
        );
        assert.deepEqual(
          removedBatches,
          [[validThumb]],
          `unsafePath=${unsafePath} must be filtered out`
        );
      }

      // 2. Both paths unsafe -> storage.remove is not called, still returns 200
      const noCallBatches: string[][] = [];
      await withStubbedRouteDeps(
        {
          placePhotos: {
            authenticatePlacePhotoUser: async () => makeAuthOk(),
            getPlacePhotosAdminClient: () =>
              makeMockAdminClient({
                fetchEnvelope: {
                  data: makeExistingPhotoRow({
                    storage_path: '../escape.webp',
                    thumb_storage_path: `${PLACE_ID}/bad\uD800.webp`,
                  }),
                  error: null,
                  status: 200,
                },
                onStorageRemove: (paths) => noCallBatches.push(paths),
              }),
          },
        },
        async (route) => {
          const res = await route.DELETE(makeDeleteRequest(), makeContext());
          assert.equal(res.status, 200);
          assertSecurityHeaders(res, 'DELETE all unsafe storage paths');
        }
      );
      assert.deepEqual(noCallBatches, []);

      // 3. Duplicate valid paths -> deduplicated to 1 entry
      const dupPath = `${PLACE_ID}/${PHOTO_ID}.webp`;
      const dedupBatches: string[][] = [];
      await withStubbedRouteDeps(
        {
          placePhotos: {
            authenticatePlacePhotoUser: async () => makeAuthOk(),
            getPlacePhotosAdminClient: () =>
              makeMockAdminClient({
                fetchEnvelope: {
                  data: makeExistingPhotoRow({
                    storage_path: dupPath,
                    thumb_storage_path: dupPath,
                  }),
                  error: null,
                  status: 200,
                },
                onStorageRemove: (paths) => dedupBatches.push(paths),
              }),
          },
        },
        async (route) => {
          const res = await route.DELETE(makeDeleteRequest(), makeContext());
          assert.equal(res.status, 200);
          assertSecurityHeaders(res, 'DELETE deduplicated storage paths');
        }
      );
      assert.deepEqual(dedupBatches, [[dupPath]]);
    });

    it('guards adminClient.storage.from().remove and destructuring while preserving DELETE 200', async () => {
      const brokenStorageVariants: unknown[] = [
        undefined,
        null,
        [],
        {},
        { from: 'not-a-fn' },
        { from: () => null },
        { from: () => ({ remove: 'not-a-fn' }) },
        {
          from: () => {
            throw new Error('storage.from sync boom');
          },
        },
        {
          from: () => ({
            remove: () => {
              throw new Error('storage.remove sync boom');
            },
          }),
        },
        {
          from: () => ({
            remove: async () => {
              throw new Error('storage.remove async boom');
            },
          }),
        },
        {
          from: () => ({
            remove: async () => null,
          }),
        },
        {
          from: () => ({
            remove: async () => 'unexpected-string',
          }),
        },
        {
          from: () => ({
            remove: async () => ({
              get error() {
                throw new Error('error getter boom');
              },
            }),
          }),
        },
        {
          from: () => ({
            remove: async () => ({ error: new Error('bucket denied') }),
          }),
        },
      ];

      for (const storageOverride of brokenStorageVariants) {
        await withStubbedRouteDeps(
          {
            placePhotos: {
              authenticatePlacePhotoUser: async () => makeAuthOk(),
              getPlacePhotosAdminClient: () =>
                makeMockAdminClient({
                  hasStorageOverride: true,
                  storageOverride,
                }),
            },
          },
          async (route) => {
            const res = await route.DELETE(makeDeleteRequest(), makeContext());
            assert.equal(res.status, 200);
            assertSecurityHeaders(res, 'DELETE guarded storage cleanup', {
              expectAllowOrigin: ALLOWED_ORIGIN,
            });
            assert.deepEqual(await res.json(), {
              ok: true,
              data: { deleted: true, id: PHOTO_ID },
            });
          }
        );
      }
    });
  });

  describe('5. Catch-block logging safety when log.error, log.warn, or serializeError throws', () => {
    it('returns sanitized 500 across OPTIONS, PATCH, and DELETE even when log.error and serializeError throw', async () => {
      await withStubbedRouteDeps(
        {
          logger: {
            createLogger: () => ({
              error: () => {
                throw new Error('logger.error exploded');
              },
              warn: () => {
                throw new Error('logger.warn exploded');
              },
              info: () => {},
            }),
            serializeError: () => {
              throw new Error('serializeError exploded');
            },
          },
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

          const patchRes = await route.PATCH(makePatchRequest(), makeContext());
          assert.equal(patchRes.status, 500);
          assertSecurityHeaders(patchRes, 'PATCH throwing logger', {
            expectAllowOrigin: null,
          });
          assert.deepEqual(await patchRes.json(), {
            ok: false,
            error: 'Internal server error',
            code: 'INTERNAL_ERROR',
          });

          const delRes = await route.DELETE(makeDeleteRequest(), makeContext());
          assert.equal(delRes.status, 500);
          assertSecurityHeaders(delRes, 'DELETE throwing logger', {
            expectAllowOrigin: null,
          });
          assert.deepEqual(await delRes.json(), {
            ok: false,
            error: 'Internal server error',
            code: 'INTERNAL_ERROR',
          });
        }
      );

      // DELETE storage cleanup still returns 200 when both storage cleanup and log.warn/serializeError throw
      await withStubbedRouteDeps(
        {
          logger: {
            createLogger: () => ({
              error: () => {
                throw new Error('logger.error exploded');
              },
              warn: () => {
                throw new Error('logger.warn exploded');
              },
              info: () => {},
            }),
            serializeError: () => {
              throw new Error('serializeError exploded');
            },
          },
          placePhotos: {
            authenticatePlacePhotoUser: async () => makeAuthOk(),
            getPlacePhotosAdminClient: () =>
              makeMockAdminClient({
                storageRemoveThrow: new Error('storage boom'),
              }),
          },
        },
        async (route) => {
          const res = await route.DELETE(makeDeleteRequest(), makeContext());
          assert.equal(res.status, 200);
          assertSecurityHeaders(res, 'DELETE throwing log.warn', {
            expectAllowOrigin: ALLOWED_ORIGIN,
          });
          assert.deepEqual(await res.json(), {
            ok: true,
            data: { deleted: true, id: PHOTO_ID },
          });
        }
      );
    });
  });
});
