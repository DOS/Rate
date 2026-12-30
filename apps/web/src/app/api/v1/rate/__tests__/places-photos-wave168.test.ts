import assert from 'node:assert/strict';
import Module from 'node:module';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { NextRequest, NextResponse } from 'next/server';
import sharp from 'sharp';
import {
  PLACE_PHOTO_MAX_BYTES,
  PlacePhotoValidationError,
} from '@/server/rate/place-photo-processor';
import {
  PLACE_PHOTO_UPLOAD_WINDOW_SECONDS,
  checkPlacePhotoUploadRateLimit,
  resetPlacePhotoRateLimitersForTests,
  resetPlacePhotosTestOverrides,
  type PlacePhotosAdminClient,
} from '@/server/rate/place-photos';
import type { AuthenticatedRateRequest } from '@/server/rate/request-auth';
import * as placesPhotosRoute from '../places/[id]/photos/route';

const PLACE_ID = '11111111-1111-4111-8111-111111115635';
const PHOTO_ID = '22222222-2222-4222-8222-222222225635';
const REVIEW_ID = '33333333-3333-4333-8333-333333335635';
const USER_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaa5635';
const ALLOWED_ORIGIN = 'https://rate.vn';
const DISALLOWED_ORIGIN = 'https://evil.example';

function makeAuthOk(userId = USER_ID): AuthenticatedRateRequest {
  return {
    ok: true,
    userId,
    email: 'uploader@rate.vn',
    user: {
      id: userId,
      email: 'uploader@rate.vn',
      user_metadata: { display_name: 'Wave 168 Uploader' },
    } as unknown as AuthenticatedRateRequest['user'],
    rateClient: {} as AuthenticatedRateRequest['rateClient'],
  };
}

function makePhotoRow(
  overrides: Record<string, unknown> = {}
): Record<string, unknown> {
  return {
    id: PHOTO_ID,
    place_id: PLACE_ID,
    uploader_id: USER_ID,
    uploader_display_name: 'Wave 168 Uploader',
    source: 'review',
    review_id: null,
    storage_path: `${PLACE_ID}/${PHOTO_ID}.webp`,
    thumb_storage_path: `${PLACE_ID}/${PHOTO_ID}_thumb.webp`,
    width: 240,
    height: 180,
    status: 'approved',
    is_primary: false,
    moderation_reason: null,
    created_at: '2026-12-27T08:00:00.000Z',
    ...overrides,
  };
}

let cachedJpeg: Buffer | null = null;
async function getSampleJpeg(): Promise<Buffer> {
  if (!cachedJpeg) {
    cachedJpeg = await sharp({
      create: {
        width: 120,
        height: 90,
        channels: 3,
        background: { r: 24, g: 130, b: 96 },
      },
    })
      .jpeg({ quality: 80 })
      .toBuffer();
  }
  return cachedJpeg;
}

function makeRevokedProxy(): unknown {
  const { proxy, revoke } = Proxy.revocable({ ok: true }, {});
  revoke();
  return proxy;
}

function makeThrowingEnvelopeProxy(): unknown {
  return new Proxy(
    { ok: true },
    {
      get(_target, prop) {
        if (prop === 'then') return undefined;
        throw new Error(`proxy get(${String(prop)}) boom`);
      },
      getPrototypeOf() {
        throw new Error('proxy getPrototypeOf boom');
      },
      getOwnPropertyDescriptor() {
        throw new Error('proxy getOwnPropertyDescriptor boom');
      },
    }
  );
}

function makeContext(placeId: string = PLACE_ID): {
  params: Promise<{ id: string }>;
} {
  return { params: Promise.resolve({ id: placeId }) };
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

interface MockAdminOptions {
  readonly approvedEnvelope?: unknown;
  readonly ownEnvelope?: unknown;
  readonly countEnvelope?: unknown;
  readonly insertEnvelope?: unknown;
  readonly storageOverride?: unknown;
  readonly hasStorageOverride?: boolean;
  readonly uploadResponses?: unknown[];
  readonly removeResult?: unknown;
  readonly removeThrow?: unknown;
  readonly onRemove?: (paths: string[]) => void;
  readonly onUpload?: (path: string) => void;
  readonly throwOnInsert?: Error;
}

function makeMockAdminClient(
  opts: MockAdminOptions = {}
): PlacePhotosAdminClient {
  let uploadCall = 0;
  const defaultStorage = {
    from() {
      return {
        async upload(path: string) {
          opts.onUpload?.(path);
          const idx = uploadCall;
          uploadCall += 1;
          if (opts.uploadResponses && idx < opts.uploadResponses.length) {
            return opts.uploadResponses[idx];
          }
          return { data: { path }, error: null };
        },
        async remove(paths: string[]) {
          opts.onRemove?.([...paths]);
          if (opts.removeThrow !== undefined) {
            throw opts.removeThrow;
          }
          if ('removeResult' in opts) {
            return opts.removeResult;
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
          let isInsert = false;
          let isDelete = false;
          let isHead = false;
          let isOwnQuery = false;
          const builder: Record<string, unknown> = {
            select(_cols: string, selectOpts?: { head?: boolean }) {
              if (selectOpts?.head) isHead = true;
              return builder;
            },
            insert() {
              isInsert = true;
              return builder;
            },
            delete() {
              isDelete = true;
              return builder;
            },
            eq(col: string) {
              if (col === 'uploader_id') isOwnQuery = true;
              return builder;
            },
            in() {
              return builder;
            },
            order() {
              return builder;
            },
            limit() {
              return builder;
            },
            async single() {
              if (table === 'place_photos' && isInsert) {
                if (opts.throwOnInsert) throw opts.throwOnInsert;
                return (
                  opts.insertEnvelope ?? {
                    data: makePhotoRow({ status: 'pending' }),
                    error: null,
                    status: 201,
                  }
                );
              }
              return { data: null, error: null, status: 200 };
            },
            async maybeSingle() {
              if (table === 'place_details') {
                return {
                  data: { master_id: PLACE_ID },
                  error: null,
                  status: 200,
                };
              }
              return { data: null, error: null, status: 200 };
            },
            then(
              resolve: (val: unknown) => unknown,
              reject?: (err: unknown) => unknown
            ) {
              const run = async () => {
                if (table === 'place_photos' && isDelete) {
                  return { data: null, error: null, status: 200 };
                }
                if (table === 'place_photos' && isHead) {
                  return (
                    opts.countEnvelope ?? {
                      data: null,
                      count: 0,
                      error: null,
                      status: 200,
                    }
                  );
                }
                if (table === 'place_photos' && isOwnQuery) {
                  return (
                    opts.ownEnvelope ?? {
                      data: [],
                      error: null,
                      status: 200,
                    }
                  );
                }
                if (table === 'place_photos') {
                  return (
                    opts.approvedEnvelope ?? {
                      data: [makePhotoRow()],
                      error: null,
                      status: 200,
                    }
                  );
                }
                return { data: [], error: null, status: 200 };
              };
              return run().then(resolve, reject);
            },
          };
          return builder;
        },
      };
    },
  };

  client.storage = opts.hasStorageOverride
    ? opts.storageOverride
    : defaultStorage;
  return client as unknown as PlacePhotosAdminClient;
}

async function makeValidUploadRequest(options?: {
  readonly headers?: Record<string, string>;
  readonly source?: string | File | null;
  readonly reviewId?: string | File | null;
  readonly rightsGranted?: string | File | null;
  readonly fileBytes?: Uint8Array;
}): Promise<NextRequest> {
  const bytes = options?.fileBytes ?? new Uint8Array(await getSampleJpeg());
  const fd = new FormData();
  if (options?.rightsGranted === undefined) {
    fd.set('rights_granted', 'true');
  } else if (options.rightsGranted !== null) {
    fd.set('rights_granted', options.rightsGranted);
  }
  if (options?.source !== undefined && options.source !== null) {
    fd.set('source', options.source);
  }
  if (options?.reviewId !== undefined && options.reviewId !== null) {
    fd.set('review_id', options.reviewId);
  }
  fd.set(
    'file',
    new File([bytes as unknown as BlobPart], 'cafe.jpg', {
      type: 'image/jpeg',
    })
  );
  return new NextRequest(
    `https://rate.vn/api/v1/rate/places/${PLACE_ID}/photos`,
    {
      method: 'POST',
      headers: {
        origin: ALLOWED_ORIGIN,
        authorization: 'Bearer token-wave168',
        ...options?.headers,
      },
      body: fd,
    }
  );
}

interface RouteModuleStubs {
  placePhotos?: Record<string, unknown>;
  photoProcessor?: Record<string, unknown>;
  apiHandler?: Record<string, unknown>;
  logger?: Record<string, unknown>;
}

async function withStubbedRouteDeps(
  stubs: RouteModuleStubs,
  fn: (route: typeof placesPhotosRoute) => Promise<void>
): Promise<void> {
  const routePath = require.resolve('../places/[id]/photos/route');
  const realPlacePhotos = require('@/server/rate/place-photos') as Record<
    string,
    unknown
  >;
  const realPhotoProcessor =
    require('@/server/rate/place-photo-processor') as Record<string, unknown>;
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
    if (req === '@/server/rate/place-photo-processor' && stubs.photoProcessor) {
      return { ...realPhotoProcessor, ...stubs.photoProcessor };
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
      require('../places/[id]/photos/route') as typeof placesPhotosRoute;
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

describe('Wave 168: /api/v1/rate/places/[id]/photos hardening (DOS/Rate#5635)', () => {
  it('exports ONLY GET, OPTIONS, and POST handlers', () => {
    assert.deepEqual(Object.keys(placesPhotosRoute).sort(), [
      'GET',
      'OPTIONS',
      'POST',
    ]);
  });

  describe('1. CORS, security headers, non-mutation, and ensurePrivateNoStore', () => {
    it('enforces nosniff, private no-store, and Vary: Origin across OPTIONS, GET, and POST without mutating returned header objects', async () => {
      const frozenHeaders = Object.freeze({
        'Access-Control-Allow-Origin': ALLOWED_ORIGIN,
        'Access-Control-Allow-Credentials': 'true',
        'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
        'X-Trace': 'wave-168',
      });

      await withStubbedRouteDeps(
        {
          placePhotos: {
            buildPlacePhotosResponseHeaders: () =>
              Object.freeze({
                origin: ALLOWED_ORIGIN,
                originAllowed: true,
                headers: frozenHeaders,
              }),
            getPlacePhotosReadClient: () => makeMockAdminClient(),
            tryAuthenticateOptionalPlacePhotoUser: async () => null,
          },
        },
        async (route) => {
          const optRes = await route.OPTIONS(
            new NextRequest(
              `https://rate.vn/api/v1/rate/places/${PLACE_ID}/photos`,
              { method: 'OPTIONS', headers: { origin: ALLOWED_ORIGIN } }
            )
          );
          assert.equal(optRes.status, 204);
          assertSecurityHeaders(optRes, 'OPTIONS allowed', {
            expectAllowOrigin: ALLOWED_ORIGIN,
          });
          assert.equal(optRes.headers.get('x-trace'), 'wave-168');

          const getRes = await route.GET(
            new NextRequest(
              `https://rate.vn/api/v1/rate/places/${PLACE_ID}/photos`,
              { headers: { origin: ALLOWED_ORIGIN } }
            ),
            makeContext()
          );
          assert.equal(getRes.status, 200);
          assertSecurityHeaders(getRes, 'GET 200', {
            expectAllowOrigin: ALLOWED_ORIGIN,
          });
        }
      );

      assert.equal(
        Object.prototype.hasOwnProperty.call(
          frozenHeaders,
          'X-Content-Type-Options'
        ),
        false,
        'must not mutate returned header object'
      );
    });

    it('filters forbidden, CRLF, control, lone-surrogate, non-ASCII, wildcard, and throwing headers from buildPlacePhotosResponseHeaders', async () => {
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
                'X-CRLF': 'good\r\nX-Injected: 1',
                'X-Ctrl': 'bad\u0000val',
                'X-Surrogate': 'bad\uD800val',
                'X-Non-Ascii': 'tieng viet \u00e9',
                'X-Safe-Trace': 'ok-168',
              };
              Object.defineProperty(rawHeaders, 'X-Boom', {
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
          const res = await route.OPTIONS(
            new NextRequest(
              `https://rate.vn/api/v1/rate/places/${PLACE_ID}/photos`,
              { method: 'OPTIONS', headers: { origin: ALLOWED_ORIGIN } }
            )
          );
          assert.equal(res.status, 204);
          assertSecurityHeaders(res, 'OPTIONS sanitized', {
            expectAllowOrigin: null,
          });
          assert.equal(res.headers.get('set-cookie'), null);
          assert.equal(res.headers.get('location'), null);
          assert.equal(
            res.headers.get('access-control-allow-credentials'),
            null
          );
          assert.equal(res.headers.get('x-crlf'), null);
          assert.equal(res.headers.get('x-ctrl'), null);
          assert.equal(res.headers.get('x-surrogate'), null);
          assert.equal(res.headers.get('x-non-ascii'), null);
          assert.equal(res.headers.get('x-safe-trace'), 'ok-168');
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
                  'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
                },
              }),
            },
          },
          async (route) => {
            const optRes = await route.OPTIONS(
              new NextRequest(
                `https://rate.vn/api/v1/rate/places/${PLACE_ID}/photos`,
                { method: 'OPTIONS' }
              )
            );
            assert.equal(optRes.status, 403);
            assertSecurityHeaders(optRes, `OPTIONS badOrigin=${badOrigin}`, {
              expectAllowOrigin: null,
            });
            assert.equal(
              optRes.headers.get('access-control-allow-credentials'),
              null
            );

            const postRes = await route.POST(
              await makeValidUploadRequest({
                headers: { origin: DISALLOWED_ORIGIN },
              }),
              makeContext()
            );
            assert.equal(postRes.status, 403);
            assertSecurityHeaders(postRes, `POST badOrigin=${badOrigin}`, {
              expectAllowOrigin: null,
            });
          }
        );
      }
    });

    it('fails closed with sanitized 500 and canonical headers when buildPlacePhotosResponseHeaders returns malformed envelopes', async () => {
      const malformedCors: unknown[] = [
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

      for (const badEnvelope of malformedCors) {
        await withStubbedRouteDeps(
          {
            placePhotos: {
              buildPlacePhotosResponseHeaders: () => badEnvelope,
            },
          },
          async (route) => {
            const res = await route.GET(
              new NextRequest(
                `https://rate.vn/api/v1/rate/places/${PLACE_ID}/photos`
              ),
              makeContext()
            );
            assert.equal(res.status, 500);
            assertSecurityHeaders(res, 'GET malformed CORS', {
              expectAllowOrigin: null,
            });
            assert.deepEqual(await res.json(), {
              ok: false,
              error: 'Internal server error',
              code: 'INTERNAL_ERROR',
            });
          }
        );
      }
    });

    it('guards ensurePrivateNoStore on auth rejection and rate limit responses', async () => {
      // 1. Plain Response with public Cache-Control and wildcard ACAO -> cloned with canonical security headers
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
                  },
                }
              ),
            }),
          },
        },
        async (route) => {
          const res = await route.POST(
            await makeValidUploadRequest(),
            makeContext()
          );
          assert.equal(res.status, 401);
          assertSecurityHeaders(res, 'plain Response auth rejection', {
            expectAllowOrigin: null,
          });
        }
      );

      // 2. NextResponse with throwing headers.set -> cloned cleanly
      await withStubbedRouteDeps(
        {
          placePhotos: {
            authenticatePlacePhotoUser: async () => {
              const resp = NextResponse.json(
                { ok: false, error: 'Auth required', code: 'AUTH_REQUIRED' },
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
          const res = await route.POST(
            await makeValidUploadRequest(),
            makeContext()
          );
          assert.equal(res.status, 401);
          assertSecurityHeaders(res, 'throwing headers.set cloned', {
            expectAllowOrigin: null,
          });
        }
      );

      // 3. rateLimitExceededResponse returning non-Response or 200 -> 500 INTERNAL_ERROR
      for (const bad429 of [
        null,
        { status: 429 },
        NextResponse.json({ ok: true }, { status: 200 }),
      ]) {
        await withStubbedRouteDeps(
          {
            placePhotos: {
              authenticatePlacePhotoUser: async () => makeAuthOk(),
              checkPlacePhotoUploadRateLimit: () => ({
                allowed: false,
                limit: 20,
                remaining: 0,
                resetSeconds: 60,
                retryAfterSeconds: 60,
              }),
            },
            apiHandler: {
              rateLimitExceededResponse: () => bad429,
            },
          },
          async (route) => {
            const res = await route.POST(
              await makeValidUploadRequest(),
              makeContext()
            );
            assert.equal(res.status, 500);
            assertSecurityHeaders(res, 'malformed 429 response', {
              expectAllowOrigin: ALLOWED_ORIGIN,
            });
            assert.deepEqual(await res.json(), {
              ok: false,
              error: 'Internal server error',
              code: 'INTERNAL_ERROR',
            });
          }
        );
      }
      // 4. POST 429 emits and exposes canonical RateLimit-Policy
      assert.equal(
        checkPlacePhotoUploadRateLimit('policy-window-user').windowSeconds,
        PLACE_PHOTO_UPLOAD_WINDOW_SECONDS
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
            checkPlacePhotoUploadRateLimit: () => ({
              allowed: false,
              limit: 20,
              remaining: 0,
              resetSeconds: 120,
              retryAfterSeconds: 120,
              windowSeconds: 600,
            }),
          },
        },
        async (route) => {
          const res = await route.POST(
            await makeValidUploadRequest(),
            makeContext()
          );
          assert.equal(res.status, 429);
          assertSecurityHeaders(res, 'POST 429 RateLimit-Policy', {
            expectAllowOrigin: ALLOWED_ORIGIN,
          });
          assert.equal(res.headers.get('ratelimit-limit'), '20');
          assert.equal(res.headers.get('ratelimit-remaining'), '0');
          assert.equal(res.headers.get('ratelimit-reset'), '120');
          assert.equal(res.headers.get('retry-after'), '120');
          assert.equal(res.headers.get('ratelimit-policy'), '20;w=600');
          const exposeTokens = (
            res.headers.get('access-control-expose-headers') ?? ''
          )
            .toLowerCase()
            .split(',')
            .map((s) => s.trim());
          assert.equal(exposeTokens.includes('ratelimit-policy'), true);
        }
      );
    });
  });

  describe('2. POST upload bounds: Content-Length, Content-Type, and post-read rawBuffer.byteLength', () => {
    it('strictly rejects malformed, negative, partial-junk, and overlong Content-Length before formData()', async () => {
      const invalidLengths = [
        '100abc',
        '-1',
        '-0',
        '+100',
        '100.5',
        '1e5',
        '0x10',
        '100, 200',
        '100 200',
        'NaN',
        'Infinity',
        '',
        '   ',
        '0'.repeat(40),
        '123\u0000',
        '123\uD800',
      ];

      await withStubbedRouteDeps(
        {
          placePhotos: {
            authenticatePlacePhotoUser: async () => makeAuthOk(),
            checkPlacePhotoUploadRateLimit: () => ({
              allowed: true,
              limit: 20,
              remaining: 19,
              resetSeconds: 600,
              retryAfterSeconds: 600,
            }),
            getPlacePhotosAdminClient: () => makeMockAdminClient(),
          },
        },
        async (route) => {
          for (const badLen of invalidLengths) {
            let formDataCalled = false;
            const req = {
              headers: {
                get(name: string) {
                  const lower = name.toLowerCase();
                  if (lower === 'origin') return ALLOWED_ORIGIN;
                  if (lower === 'content-length') return badLen;
                  if (lower === 'content-type') {
                    return 'multipart/form-data; boundary=abc';
                  }
                  return null;
                },
              },
              async formData() {
                formDataCalled = true;
                return new FormData();
              },
            } as unknown as NextRequest;

            const res = await route.POST(req, makeContext());
            assert.equal(
              res.status,
              400,
              `Content-Length=${JSON.stringify(badLen)} must return 400`
            );
            assert.equal(
              formDataCalled,
              false,
              `formData must not be called for Content-Length=${JSON.stringify(badLen)}`
            );
            assertSecurityHeaders(res, `Content-Length=${badLen}`, {
              expectAllowOrigin: ALLOWED_ORIGIN,
            });
            const json = (await res.json()) as { code: string };
            assert.equal(json.code, 'INVALID_CONTENT_LENGTH');
          }

          // Huge numeric Content-Length (beyond safe integer) -> 413 FILE_TOO_LARGE
          let hugeFormDataCalled = false;
          const hugeReq = {
            headers: new Headers({
              origin: ALLOWED_ORIGIN,
              'content-length': '99999999999999999999',
              'content-type': 'multipart/form-data; boundary=abc',
            }),
            async formData() {
              hugeFormDataCalled = true;
              return new FormData();
            },
          } as unknown as NextRequest;
          const hugeRes = await route.POST(hugeReq, makeContext());
          assert.equal(hugeRes.status, 413);
          assert.equal(hugeFormDataCalled, false);
          assert.equal(
            ((await hugeRes.json()) as { code: string }).code,
            'FILE_TOO_LARGE'
          );
        }
      );
    });

    it('verifies multipart/form-data Content-Type before invoking request.formData()', async () => {
      const badContentTypes = [
        'application/x-www-form-urlencoded',
        'application/json',
        'text/plain; charset=utf-8',
        'multipart/mixed; boundary=abc',
        'multipart/form-data-spoof; boundary=abc',
        '',
        '   ',
        'multipart/form-data\r\nX-Injected: 1',
        'multipart/form-data;\u0000boundary=abc',
        'multipart/form-data;\uD800boundary=abc',
      ];

      await withStubbedRouteDeps(
        {
          placePhotos: {
            authenticatePlacePhotoUser: async () => makeAuthOk(),
            checkPlacePhotoUploadRateLimit: () => ({
              allowed: true,
              limit: 20,
              remaining: 19,
              resetSeconds: 600,
              retryAfterSeconds: 600,
            }),
            getPlacePhotosAdminClient: () => makeMockAdminClient(),
          },
        },
        async (route) => {
          for (const badCt of badContentTypes) {
            let formDataCalled = false;
            const req = {
              headers: {
                get(name: string) {
                  const lower = name.toLowerCase();
                  if (lower === 'origin') return ALLOWED_ORIGIN;
                  if (lower === 'content-type') return badCt;
                  return null;
                },
              },
              async formData() {
                formDataCalled = true;
                return new FormData();
              },
            } as unknown as NextRequest;

            const res = await route.POST(req, makeContext());
            assert.equal(
              res.status,
              400,
              `Content-Type=${JSON.stringify(badCt)} must return 400`
            );
            assert.equal(
              formDataCalled,
              false,
              `formData must not be invoked for Content-Type=${JSON.stringify(badCt)}`
            );
            assertSecurityHeaders(res, `Content-Type=${badCt}`, {
              expectAllowOrigin: ALLOWED_ORIGIN,
            });
            assert.equal(
              ((await res.json()) as { code: string }).code,
              'INVALID_FORM_DATA'
            );
          }

          // Real NextRequest with missing Content-Type -> rejected before formData
          const noCtReq = new NextRequest(
            `https://rate.vn/api/v1/rate/places/${PLACE_ID}/photos`,
            {
              method: 'POST',
              headers: { origin: ALLOWED_ORIGIN },
            }
          );
          let realFormDataCalled = false;
          noCtReq.formData = async () => {
            realFormDataCalled = true;
            return new FormData();
          };
          const noCtRes = await route.POST(noCtReq, makeContext());
          assert.equal(noCtRes.status, 400);
          assert.equal(realFormDataCalled, false);
          assert.equal(
            ((await noCtRes.json()) as { code: string }).code,
            'INVALID_FORM_DATA'
          );
        }
      );
    });

    it('enforces post-read rawBuffer.byteLength bounds even when fileEntry.size is NaN, missing, throwing, or understated', async () => {
      let processorCalled = false;

      await withStubbedRouteDeps(
        {
          placePhotos: {
            authenticatePlacePhotoUser: async () => makeAuthOk(),
            checkPlacePhotoUploadRateLimit: () => ({
              allowed: true,
              limit: 20,
              remaining: 19,
              resetSeconds: 600,
              retryAfterSeconds: 600,
            }),
            getPlacePhotosAdminClient: () => makeMockAdminClient(),
            checkPlaceExists: async () => ({
              exists: true,
              schemaUnavailable: false,
            }),
          },
          photoProcessor: {
            processPlacePhoto: async () => {
              processorCalled = true;
              throw new Error('should not be called');
            },
          },
        },
        async (route) => {
          const oversizedBuf = new ArrayBuffer(PLACE_PHOTO_MAX_BYTES + 1);
          const bypassEntries: ReadonlyArray<{
            readonly label: string;
            readonly entry: Record<string, unknown>;
            readonly expectedStatus: number;
            readonly expectedCode: string;
          }> = [
            {
              label: 'NaN size with oversized buffer',
              entry: {
                size: Number.NaN,
                async arrayBuffer() {
                  return oversizedBuf;
                },
              },
              expectedStatus: 413,
              expectedCode: 'FILE_TOO_LARGE',
            },
            {
              label: 'missing size with oversized buffer',
              entry: {
                async arrayBuffer() {
                  return oversizedBuf;
                },
              },
              expectedStatus: 413,
              expectedCode: 'FILE_TOO_LARGE',
            },
            {
              label: 'understated size=100 with oversized buffer',
              entry: {
                size: 100,
                async arrayBuffer() {
                  return oversizedBuf;
                },
              },
              expectedStatus: 413,
              expectedCode: 'FILE_TOO_LARGE',
            },
            {
              label: 'throwing size getter with oversized buffer',
              entry: Object.defineProperty(
                {
                  async arrayBuffer() {
                    return oversizedBuf;
                  },
                },
                'size',
                {
                  enumerable: true,
                  get() {
                    throw new Error('size getter boom');
                  },
                }
              ),
              expectedStatus: 413,
              expectedCode: 'FILE_TOO_LARGE',
            },
            {
              label: 'Infinity size fast-fails 413',
              entry: {
                size: Number.POSITIVE_INFINITY,
                async arrayBuffer() {
                  return new ArrayBuffer(10);
                },
              },
              expectedStatus: 413,
              expectedCode: 'FILE_TOO_LARGE',
            },
            {
              label:
                'empty post-read ArrayBuffer despite positive fileEntry.size',
              entry: {
                size: 1024,
                async arrayBuffer() {
                  return new ArrayBuffer(0);
                },
              },
              expectedStatus: 400,
              expectedCode: 'EMPTY_FILE',
            },
            {
              label: 'non-ArrayBuffer returned by arrayBuffer()',
              entry: {
                size: 100,
                async arrayBuffer() {
                  return { byteLength: 100 };
                },
              },
              expectedStatus: 400,
              expectedCode: 'INVALID_IMAGE',
            },
            {
              label: 'throwing proxy returned by arrayBuffer()',
              entry: {
                size: 100,
                async arrayBuffer() {
                  return makeThrowingEnvelopeProxy();
                },
              },
              expectedStatus: 400,
              expectedCode: 'INVALID_IMAGE',
            },
            {
              label: 'revoked proxy rejects arrayBuffer() promise',
              entry: {
                size: 100,
                async arrayBuffer() {
                  return makeRevokedProxy();
                },
              },
              expectedStatus: 400,
              expectedCode: 'PROCESSING_FAILED',
            },
          ];

          for (const tc of bypassEntries) {
            processorCalled = false;
            const req = {
              headers: new Headers({
                origin: ALLOWED_ORIGIN,
                'content-type': 'multipart/form-data; boundary=test',
              }),
              async formData() {
                return {
                  get(key: string) {
                    if (key === 'rights_granted') return 'true';
                    if (key === 'source') return 'review';
                    if (key === 'review_id') return null;
                    if (key === 'file') return tc.entry;
                    return null;
                  },
                };
              },
            } as unknown as NextRequest;

            const res = await route.POST(req, makeContext());
            assert.equal(
              res.status,
              tc.expectedStatus,
              `${tc.label}: expected ${tc.expectedStatus}`
            );
            assert.equal(
              processorCalled,
              false,
              `${tc.label}: processPlacePhoto must not be called`
            );
            assertSecurityHeaders(res, tc.label, {
              expectAllowOrigin: ALLOWED_ORIGIN,
            });
            assert.equal(
              ((await res.json()) as { code: string }).code,
              tc.expectedCode,
              tc.label
            );
          }
        }
      );
    });
  });

  describe('3. FormData non-string rejection and control char / lone surrogate guards', () => {
    it('rejects File entries, control chars, and lone UTF-16 surrogates for source, review_id, and rights_granted', async () => {
      await withStubbedRouteDeps(
        {
          placePhotos: {
            authenticatePlacePhotoUser: async () => makeAuthOk(),
            checkPlacePhotoUploadRateLimit: () => ({
              allowed: true,
              limit: 20,
              remaining: 19,
              resetSeconds: 600,
              retryAfterSeconds: 600,
            }),
            getPlacePhotosAdminClient: () => makeMockAdminClient(),
          },
        },
        async (route) => {
          const fakeFile = new File([new Uint8Array([1, 2, 3])], 'evil.txt', {
            type: 'text/plain',
          });

          // File entry for rights_granted -> 400 RIGHTS_REQUIRED
          const rightsFileRes = await route.POST(
            await makeValidUploadRequest({ rightsGranted: fakeFile }),
            makeContext()
          );
          assert.equal(rightsFileRes.status, 400);
          assert.equal(
            ((await rightsFileRes.json()) as { code: string }).code,
            'RIGHTS_REQUIRED'
          );

          // File entry, control chars, and lone surrogates for source -> 400 INVALID_SOURCE
          for (const badSource of [
            fakeFile,
            'review\u0000',
            'owner\n',
            'review\uD800',
            'owner\uDC00',
            'r'.repeat(65),
          ]) {
            const res = await route.POST(
              await makeValidUploadRequest({ source: badSource }),
              makeContext()
            );
            assert.equal(res.status, 400);
            assertSecurityHeaders(res, 'bad source', {
              expectAllowOrigin: ALLOWED_ORIGIN,
            });
            assert.equal(
              ((await res.json()) as { code: string }).code,
              'INVALID_SOURCE'
            );
          }

          // File entry, control chars, and lone surrogates for review_id -> 400 INVALID_REVIEW_ID
          for (const badReviewId of [
            fakeFile,
            `${REVIEW_ID}\n`,
            `${REVIEW_ID}\u0000`,
            `${REVIEW_ID}\uD800`,
            `${REVIEW_ID}\uDC00`,
            `${' '.repeat(40)}${REVIEW_ID}`,
          ]) {
            const res = await route.POST(
              await makeValidUploadRequest({ reviewId: badReviewId }),
              makeContext()
            );
            assert.equal(res.status, 400);
            assertSecurityHeaders(res, 'bad review_id', {
              expectAllowOrigin: ALLOWED_ORIGIN,
            });
            assert.equal(
              ((await res.json()) as { code: string }).code,
              'INVALID_REVIEW_ID'
            );
          }

          // Control chars, lone surrogates, and prototype pollution in context.params -> 400 INVALID_PLACE_ID
          for (const badCtx of [
            JSON.parse(`{"__proto__":{"x":1},"params":{"id":"${PLACE_ID}"}}`),
            {
              params: Promise.resolve(
                JSON.parse(`{"__proto__":{"x":1},"id":"${PLACE_ID}"}`)
              ),
            },
            { params: Promise.resolve({ id: `${PLACE_ID}\n` }) },
            { params: Promise.resolve({ id: `${PLACE_ID}\u0000` }) },
            { params: Promise.resolve({ id: `${PLACE_ID}\uD800` }) },
            { params: Promise.resolve({ id: `${' '.repeat(40)}${PLACE_ID}` }) },
          ]) {
            const res = await route.GET(
              new NextRequest(
                `https://rate.vn/api/v1/rate/places/${PLACE_ID}/photos`,
                { headers: { origin: ALLOWED_ORIGIN } }
              ),
              badCtx as { params: Promise<{ id: string }> }
            );
            assert.equal(res.status, 400);
            assertSecurityHeaders(res, 'bad params', {
              expectAllowOrigin: ALLOWED_ORIGIN,
            });
            assert.equal(
              ((await res.json()) as { code: string }).code,
              'INVALID_PLACE_ID'
            );
          }
        }
      );
    });
  });

  describe('4. Helper return envelope validation and clamped HTTP error statuses', () => {
    it('degrades malformed tryAuthenticateOptionalPlacePhotoUser envelopes safely to anonymous on GET', async () => {
      const badOptionalAuths: unknown[] = [
        'bad-string',
        123,
        [],
        makeThrowingEnvelopeProxy(),
        makeRevokedProxy(),
        JSON.parse(`{"__proto__":{"x":1},"ok":true,"userId":"${USER_ID}"}`),
        { ok: false, userId: USER_ID },
        { ok: true, userId: 'not-a-uuid' },
        { ok: true, userId: `${USER_ID}\u0000` },
        { ok: true, userId: `${USER_ID}\uD800` },
        Object.defineProperty({ ok: true }, 'userId', {
          enumerable: true,
          get() {
            throw new Error('userId getter boom');
          },
        }),
      ];

      for (const badOpt of badOptionalAuths) {
        let adminCalled = false;
        await withStubbedRouteDeps(
          {
            placePhotos: {
              getPlacePhotosReadClient: () => makeMockAdminClient(),
              getPlacePhotosAdminClient: () => {
                adminCalled = true;
                return makeMockAdminClient();
              },
              tryAuthenticateOptionalPlacePhotoUser: async () => badOpt,
            },
          },
          async (route) => {
            const res = await route.GET(
              new NextRequest(
                `https://rate.vn/api/v1/rate/places/${PLACE_ID}/photos`,
                { headers: { origin: ALLOWED_ORIGIN } }
              ),
              makeContext()
            );
            assert.equal(res.status, 200);
            assert.equal(adminCalled, false);
            assertSecurityHeaders(res, 'GET degraded optional auth', {
              expectAllowOrigin: ALLOWED_ORIGIN,
            });
            const json = (await res.json()) as {
              ok: boolean;
              data: { photos: unknown[]; my_photos: unknown[] };
            };
            assert.equal(json.ok, true);
            assert.equal(json.data.photos.length, 1);
            assert.deepEqual(json.data.my_photos, []);
          }
        );
      }
    });

    it('rejects malformed authenticatePlacePhotoUser, checkPlacePhotoUploadRateLimit, and checkPlaceExists envelopes with 500', async () => {
      const badAuths: unknown[] = [
        null,
        [],
        makeRevokedProxy(),
        JSON.parse(`{"__proto__":{"x":1},"ok":true,"userId":"${USER_ID}"}`),
        { ok: 'yes', userId: USER_ID },
        { ok: true, userId: 'not-a-uuid' },
        { ok: true, userId: `${USER_ID}\u0000` },
        { ok: false, response: null },
        {
          ok: false,
          response: NextResponse.json({ ok: true }, { status: 200 }),
        },
      ];

      for (const badAuth of badAuths) {
        await withStubbedRouteDeps(
          {
            placePhotos: {
              authenticatePlacePhotoUser: async () => badAuth,
            },
          },
          async (route) => {
            const res = await route.POST(
              await makeValidUploadRequest(),
              makeContext()
            );
            assert.equal(res.status, 500);
            assertSecurityHeaders(res, 'malformed auth', {
              expectAllowOrigin: ALLOWED_ORIGIN,
            });
            assert.equal(
              ((await res.json()) as { code: string }).code,
              'INTERNAL_ERROR'
            );
          }
        );
      }

      const badRateLimits: unknown[] = [
        null,
        [],
        makeRevokedProxy(),
        { allowed: 'yes' },
        Object.defineProperty({}, 'allowed', {
          enumerable: true,
          get() {
            throw new Error('allowed getter boom');
          },
        }),
      ];

      for (const badLimit of badRateLimits) {
        await withStubbedRouteDeps(
          {
            placePhotos: {
              authenticatePlacePhotoUser: async () => makeAuthOk(),
              checkPlacePhotoUploadRateLimit: () => badLimit,
            },
          },
          async (route) => {
            const res = await route.POST(
              await makeValidUploadRequest(),
              makeContext()
            );
            assert.equal(res.status, 500);
            assert.equal(
              ((await res.json()) as { code: string }).code,
              'INTERNAL_ERROR'
            );
          }
        );
      }

      const badPlaceChecks: unknown[] = [
        null,
        [],
        makeRevokedProxy(),
        { exists: 'true', schemaUnavailable: false },
        { exists: true, schemaUnavailable: 'false' },
        { exists: true, schemaUnavailable: false, lookupFailed: 'no' },
      ];

      for (const badPlace of badPlaceChecks) {
        await withStubbedRouteDeps(
          {
            placePhotos: {
              authenticatePlacePhotoUser: async () => makeAuthOk(),
              checkPlacePhotoUploadRateLimit: () => ({
                allowed: true,
                limit: 20,
                remaining: 19,
                resetSeconds: 600,
                retryAfterSeconds: 600,
              }),
              getPlacePhotosAdminClient: () => makeMockAdminClient(),
              checkPlaceExists: async () => badPlace,
            },
          },
          async (route) => {
            const res = await route.POST(
              await makeValidUploadRequest(),
              makeContext()
            );
            assert.equal(res.status, 500);
            assert.equal(
              ((await res.json()) as { code: string }).code,
              'INTERNAL_ERROR'
            );
          }
        );
      }
    });

    it('clamps forwarded HTTP statuses and sanitizes error/code from verifyVerifiedPlaceOwner and verifyReviewForPlaceAndAuthor', async () => {
      // 1. verifyVerifiedPlaceOwner clamping + sanitization + malformed rejection
      for (const tc of [
        {
          label:
            'out-of-range status 200 clamped to 500 + dirty code/error sanitized',
          ownerResult: {
            ok: false,
            status: 200,
            code: 'BAD CODE\r\n<script>',
            error: `Owner\u0000check \uD800failed ${'x'.repeat(350)}`,
          },
          expectedStatus: 500,
          expectedCode: 'QUERY_FAILED',
        },
        {
          label:
            'status 999 clamped to 500 and schema_unavailable code preserved',
          ownerResult: {
            ok: false,
            status: 999,
            code: 'schema_unavailable',
            error: 'Schema pending',
          },
          expectedStatus: 500,
          expectedCode: 'schema_unavailable',
        },
        {
          label: 'status -0 clamped to 500',
          ownerResult: {
            ok: false,
            status: -0,
            code: 'QUERY_FAILED',
            error: 'Db failure',
          },
          expectedStatus: 500,
          expectedCode: 'QUERY_FAILED',
        },
        {
          label: 'valid 503 preserved',
          ownerResult: {
            ok: false,
            status: 503,
            code: 'QUERY_FAILED',
            error: 'Upstream busy',
          },
          expectedStatus: 503,
          expectedCode: 'QUERY_FAILED',
        },
        {
          label: 'malformed owner check envelope -> 500 INTERNAL_ERROR',
          ownerResult: makeRevokedProxy(),
          expectedStatus: 500,
          expectedCode: 'INTERNAL_ERROR',
        },
      ]) {
        await withStubbedRouteDeps(
          {
            placePhotos: {
              authenticatePlacePhotoUser: async () => makeAuthOk(),
              checkPlacePhotoUploadRateLimit: () => ({
                allowed: true,
                limit: 20,
                remaining: 19,
                resetSeconds: 600,
                retryAfterSeconds: 600,
              }),
              getPlacePhotosAdminClient: () => makeMockAdminClient(),
              checkPlaceExists: async () => ({
                exists: true,
                schemaUnavailable: false,
              }),
              verifyVerifiedPlaceOwner: async () => tc.ownerResult,
            },
          },
          async (route) => {
            const res = await route.POST(
              await makeValidUploadRequest({ source: 'owner' }),
              makeContext()
            );
            assert.equal(res.status, tc.expectedStatus, tc.label);
            assertSecurityHeaders(res, tc.label, {
              expectAllowOrigin: ALLOWED_ORIGIN,
            });
            const json = (await res.json()) as { error: string; code: string };
            assert.equal(json.code, tc.expectedCode, tc.label);
            assert.ok(json.error.length > 0 && json.error.length <= 300);
            assert.equal(/\p{Cc}/u.test(json.error), false);
            assert.equal(
              /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(
                json.error
              ),
              false
            );
          }
        );
      }

      // 2. verifyReviewForPlaceAndAuthor clamping + sanitization + malformed rejection
      for (const tc of [
        {
          label:
            'reviewCheck status 201 clamped to 500 + dirty code/error sanitized',
          reviewResult: {
            ok: false,
            status: 201,
            code: 'INVALID CODE!',
            error: `Review\u0007\uD800 error ${'y'.repeat(340)}`,
          },
          expectedStatus: 500,
          expectedCode: 'REVIEW_VERIFICATION_FAILED',
        },
        {
          label: 'reviewCheck transientOutage true forces 503',
          reviewResult: {
            ok: false,
            status: 200,
            transientOutage: true,
            code: 'REVIEW_VERIFICATION_FAILED',
            error: 'Transient outage',
          },
          expectedStatus: 503,
          expectedCode: 'REVIEW_VERIFICATION_FAILED',
        },
        {
          label: 'reviewCheck valid 403 preserved',
          reviewResult: {
            ok: false,
            status: 403,
            code: 'REVIEW_AUTHOR_FORBIDDEN',
            error: 'Not your review',
          },
          expectedStatus: 403,
          expectedCode: 'REVIEW_AUTHOR_FORBIDDEN',
        },
        {
          label: 'reviewCheck malformed envelope -> 500 INTERNAL_ERROR',
          reviewResult: { ok: false, transientOutage: 'yes' },
          expectedStatus: 500,
          expectedCode: 'INTERNAL_ERROR',
        },
      ]) {
        await withStubbedRouteDeps(
          {
            placePhotos: {
              authenticatePlacePhotoUser: async () => makeAuthOk(),
              checkPlacePhotoUploadRateLimit: () => ({
                allowed: true,
                limit: 20,
                remaining: 19,
                resetSeconds: 600,
                retryAfterSeconds: 600,
              }),
              getPlacePhotosAdminClient: () => makeMockAdminClient(),
              checkPlaceExists: async () => ({
                exists: true,
                schemaUnavailable: false,
              }),
              verifyReviewForPlaceAndAuthor: async () => tc.reviewResult,
            },
          },
          async (route) => {
            const res = await route.POST(
              await makeValidUploadRequest({
                source: 'review',
                reviewId: REVIEW_ID,
              }),
              makeContext()
            );
            assert.equal(res.status, tc.expectedStatus, tc.label);
            assertSecurityHeaders(res, tc.label, {
              expectAllowOrigin: ALLOWED_ORIGIN,
            });
            const json = (await res.json()) as { error: string; code: string };
            assert.equal(json.code, tc.expectedCode, tc.label);
            assert.ok(json.error.length > 0 && json.error.length <= 300);
            assert.equal(/\p{Cc}/u.test(json.error), false);
          }
        );
      }
    });

    it('rejects malformed processPlacePhoto and adminClient.storage upload envelopes cleanly', async () => {
      const validBuf = Buffer.from([
        0x52, 0x49, 0x46, 0x46, 0x10, 0x00, 0x00, 0x00, 0x57, 0x45, 0x42, 0x50,
        0x56, 0x50, 0x38, 0x20,
      ]);

      // 1. Malformed processPlacePhoto envelopes -> 500 INTERNAL_ERROR without storage upload
      const badProcessedEnvelopes: unknown[] = [
        null,
        [],
        makeThrowingEnvelopeProxy(),
        {
          buffer: makeRevokedProxy(),
          thumbBuffer: validBuf,
          width: 100,
          height: 100,
          sizeBytes: 16,
          mimeType: 'image/webp',
        },
        {
          buffer: Buffer.alloc(0),
          thumbBuffer: validBuf,
          width: 100,
          height: 100,
          sizeBytes: 16,
          mimeType: 'image/webp',
        },
        {
          buffer: validBuf,
          thumbBuffer: validBuf,
          width: -1,
          height: 100,
          sizeBytes: 16,
          mimeType: 'image/webp',
        },
        {
          buffer: validBuf,
          thumbBuffer: validBuf,
          width: 100,
          height: 100,
          sizeBytes: 16,
          mimeType: 'text/html',
        },
      ];

      for (const badProcessed of badProcessedEnvelopes) {
        let uploaded = false;
        await withStubbedRouteDeps(
          {
            placePhotos: {
              authenticatePlacePhotoUser: async () => makeAuthOk(),
              checkPlacePhotoUploadRateLimit: () => ({
                allowed: true,
                limit: 20,
                remaining: 19,
                resetSeconds: 600,
                retryAfterSeconds: 600,
              }),
              getPlacePhotosAdminClient: () =>
                makeMockAdminClient({
                  onUpload: () => {
                    uploaded = true;
                  },
                }),
              checkPlaceExists: async () => ({
                exists: true,
                schemaUnavailable: false,
              }),
            },
            photoProcessor: {
              processPlacePhoto: async () => badProcessed,
            },
          },
          async (route) => {
            const res = await route.POST(
              await makeValidUploadRequest(),
              makeContext()
            );
            assert.equal(res.status, 500);
            assert.equal(uploaded, false);
            assert.equal(
              ((await res.json()) as { code: string }).code,
              'INTERNAL_ERROR'
            );
          }
        );
      }

      // 2. Missing/malformed adminClient.storage -> 502 STORAGE_UPLOAD_FAILED
      for (const badStorage of [
        null,
        undefined,
        [],
        {},
        { from: () => null },
        { from: () => ({}) },
      ]) {
        await withStubbedRouteDeps(
          {
            placePhotos: {
              authenticatePlacePhotoUser: async () => makeAuthOk(),
              checkPlacePhotoUploadRateLimit: () => ({
                allowed: true,
                limit: 20,
                remaining: 19,
                resetSeconds: 600,
                retryAfterSeconds: 600,
              }),
              getPlacePhotosAdminClient: () =>
                makeMockAdminClient({
                  hasStorageOverride: true,
                  storageOverride: badStorage,
                }),
              checkPlaceExists: async () => ({
                exists: true,
                schemaUnavailable: false,
              }),
            },
          },
          async (route) => {
            const res = await route.POST(
              await makeValidUploadRequest(),
              makeContext()
            );
            assert.equal(res.status, 502);
            assertSecurityHeaders(res, 'bad storage client', {
              expectAllowOrigin: ALLOWED_ORIGIN,
            });
            assert.equal(
              ((await res.json()) as { code: string }).code,
              'STORAGE_UPLOAD_FAILED'
            );
          }
        );
      }

      // 3. Malformed mainUpload / thumbUpload envelopes -> 502 STORAGE_UPLOAD_FAILED (thumb failure cleans up main)
      const malformedUploadResults: unknown[] = [
        null,
        {},
        [],
        makeThrowingEnvelopeProxy(),
        JSON.parse('{"__proto__":{"x":1},"data":{"path":"a"},"error":null}'),
        Object.defineProperty({ data: { path: 'a' } }, 'error', {
          enumerable: true,
          get() {
            throw new Error('error getter boom');
          },
        }),
      ];

      for (const badUpload of malformedUploadResults) {
        const removed: string[][] = [];
        await withStubbedRouteDeps(
          {
            placePhotos: {
              authenticatePlacePhotoUser: async () => makeAuthOk(),
              checkPlacePhotoUploadRateLimit: () => ({
                allowed: true,
                limit: 20,
                remaining: 19,
                resetSeconds: 600,
                retryAfterSeconds: 600,
              }),
              getPlacePhotosAdminClient: () =>
                makeMockAdminClient({
                  uploadResponses: [
                    { data: { path: 'ok' }, error: null },
                    badUpload,
                  ],
                  onRemove: (paths) => removed.push(paths),
                }),
              checkPlaceExists: async () => ({
                exists: true,
                schemaUnavailable: false,
              }),
            },
          },
          async (route) => {
            const res = await route.POST(
              await makeValidUploadRequest(),
              makeContext()
            );
            assert.equal(res.status, 502);
            assertSecurityHeaders(res, 'malformed thumb upload', {
              expectAllowOrigin: ALLOWED_ORIGIN,
            });
            assert.equal(
              ((await res.json()) as { code: string }).code,
              'STORAGE_UPLOAD_FAILED'
            );
            assert.equal(
              removed.length,
              1,
              'must clean up main and thumbnail paths when thumb upload is malformed'
            );
            assert.equal(removed[0]?.length, 2);
          }
        );
      }
    });
  });

  describe('5. Sparse arrays, non-plain rows, and logger isolation in cleanup and catch blocks', () => {
    it('safely filters sparse arrays, non-plain items, and throwing getters in approvedEnvelope.data and ownEnvelope.data', async () => {
      const sparseApproved: unknown[] = [];
      sparseApproved.length = 5;
      sparseApproved[1] = makePhotoRow({ id: PHOTO_ID, status: 'approved' });
      sparseApproved[2] = new Date();
      sparseApproved[3] = JSON.parse(
        `{"__proto__":{"x":1},"id":"${PHOTO_ID}","place_id":"${PLACE_ID}","status":"approved"}`
      );
      Object.defineProperty(sparseApproved, 4, {
        enumerable: true,
        get() {
          throw new Error('row index 4 exploded');
        },
      });

      const sparseOwn: unknown[] = [];
      sparseOwn.length = 4;
      sparseOwn[0] = 'not-an-object';
      sparseOwn[2] = makePhotoRow({
        id: '44444444-4444-4444-8444-444444445635',
        status: 'pending',
      });
      sparseOwn[3] = [];

      let envelopeCall = 0;
      await withStubbedRouteDeps(
        {
          placePhotos: {
            getPlacePhotosReadClient: () => makeMockAdminClient(),
            getPlacePhotosAdminClient: () => makeMockAdminClient(),
            tryAuthenticateOptionalPlacePhotoUser: async () => makeAuthOk(),
            validatePlacePhotoPostgrestEnvelope: () => {
              envelopeCall += 1;
              if (envelopeCall === 1) {
                return {
                  ok: true,
                  data: sparseApproved,
                  count: null,
                  status: 200,
                };
              }
              return {
                ok: true,
                data: sparseOwn,
                count: null,
                status: 200,
              };
            },
          },
        },
        async (route) => {
          const res = await route.GET(
            new NextRequest(
              `https://rate.vn/api/v1/rate/places/${PLACE_ID}/photos`,
              {
                headers: {
                  origin: ALLOWED_ORIGIN,
                  authorization: 'Bearer token-wave168',
                },
              }
            ),
            makeContext()
          );
          assert.equal(res.status, 200);
          assertSecurityHeaders(res, 'GET sparse/non-plain rows', {
            expectAllowOrigin: ALLOWED_ORIGIN,
          });
          const json = (await res.json()) as {
            ok: boolean;
            data: {
              photos: Array<{ id: string }>;
              own_photo_count: number;
              my_photos: Array<{ id: string; status: string }>;
            };
          };
          assert.equal(json.ok, true);
          assert.equal(json.data.photos.length, 1);
          assert.equal(json.data.photos[0]?.id, PHOTO_ID);
          assert.equal(json.data.own_photo_count, 1);
          assert.equal(json.data.my_photos.length, 1);
          assert.equal(
            json.data.my_photos[0]?.id,
            '44444444-4444-4444-8444-444444445635'
          );
          assert.equal(json.data.my_photos[0]?.status, 'pending');
        }
      );

      // Non-array approvedEnvelope.data fails closed with 503 QUERY_FAILED
      await withStubbedRouteDeps(
        {
          placePhotos: {
            getPlacePhotosReadClient: () => makeMockAdminClient(),
            tryAuthenticateOptionalPlacePhotoUser: async () => null,
            validatePlacePhotoPostgrestEnvelope: () => ({
              ok: true,
              data: 'not-an-array',
              count: null,
              status: 200,
            }),
          },
        },
        async (route) => {
          const res = await route.GET(
            new NextRequest(
              `https://rate.vn/api/v1/rate/places/${PLACE_ID}/photos`,
              { headers: { origin: ALLOWED_ORIGIN } }
            ),
            makeContext()
          );
          assert.equal(res.status, 503);
          assert.equal(
            ((await res.json()) as { code: string }).code,
            'QUERY_FAILED'
          );
        }
      );
    });

    it('isolates throwing log.warn, log.error, and serializeError inside cleanup and catch blocks', async () => {
      const throwingLogger = {
        createLogger: () => ({
          warn() {
            throw new Error('log.warn exploded');
          },
          error() {
            throw new Error('log.error exploded');
          },
          info() {
            throw new Error('log.info exploded');
          },
          debug() {
            throw new Error('log.debug exploded');
          },
        }),
        serializeError() {
          throw new Error('serializeError exploded');
        },
      };

      // 1. OPTIONS catch block with throwing logger -> sanitized 500
      await withStubbedRouteDeps(
        {
          placePhotos: {
            buildPlacePhotosResponseHeaders: () => {
              throw new Error('cors exploded');
            },
          },
          logger: throwingLogger,
        },
        async (route) => {
          const res = await route.OPTIONS(
            new NextRequest(
              `https://rate.vn/api/v1/rate/places/${PLACE_ID}/photos`,
              { method: 'OPTIONS' }
            )
          );
          assert.equal(res.status, 500);
          assertSecurityHeaders(res, 'OPTIONS throwing logger', {
            expectAllowOrigin: null,
          });
          assert.deepEqual(await res.json(), {
            ok: false,
            error: 'Internal server error',
            code: 'INTERNAL_ERROR',
          });
        }
      );

      // 2. GET my_photos degraded catch + outer catch with throwing logger
      await withStubbedRouteDeps(
        {
          placePhotos: {
            getPlacePhotosReadClient: () => makeMockAdminClient(),
            getPlacePhotosAdminClient: () => ({
              schema() {
                throw new Error('admin query boom');
              },
            }),
            tryAuthenticateOptionalPlacePhotoUser: async () => makeAuthOk(),
          },
          logger: throwingLogger,
        },
        async (route) => {
          const res = await route.GET(
            new NextRequest(
              `https://rate.vn/api/v1/rate/places/${PLACE_ID}/photos`,
              { headers: { origin: ALLOWED_ORIGIN } }
            ),
            makeContext()
          );
          assert.equal(res.status, 200);
          assertSecurityHeaders(res, 'GET my_photos throwing logger', {
            expectAllowOrigin: ALLOWED_ORIGIN,
          });
          const json = (await res.json()) as {
            ok: boolean;
            data: { photos: unknown[]; my_photos: unknown[] };
          };
          assert.equal(json.ok, true);
          assert.equal(json.data.photos.length, 1);
          assert.deepEqual(json.data.my_photos, []);
        }
      );

      // 3. POST DB insert throw + storage cleanup throw + throwing logger -> sanitized 500
      const removedCalls: string[][] = [];
      await withStubbedRouteDeps(
        {
          placePhotos: {
            authenticatePlacePhotoUser: async () => makeAuthOk(),
            checkPlacePhotoUploadRateLimit: () => ({
              allowed: true,
              limit: 20,
              remaining: 19,
              resetSeconds: 600,
              retryAfterSeconds: 600,
            }),
            getPlacePhotosAdminClient: () =>
              makeMockAdminClient({
                throwOnInsert: new Error('db insert boom'),
                removeThrow: new Error('storage remove boom'),
                onRemove: (paths) => removedCalls.push(paths),
              }),
            checkPlaceExists: async () => ({
              exists: true,
              schemaUnavailable: false,
            }),
          },
          logger: throwingLogger,
        },
        async (route) => {
          const res = await route.POST(
            await makeValidUploadRequest(),
            makeContext()
          );
          assert.equal(res.status, 500);
          assertSecurityHeaders(res, 'POST cleanup + logger throw', {
            expectAllowOrigin: ALLOWED_ORIGIN,
          });
          assert.deepEqual(await res.json(), {
            ok: false,
            error: 'Internal server error',
            code: 'INTERNAL_ERROR',
          });
          assert.equal(removedCalls.length, 1);
          assert.equal(removedCalls[0]?.length, 2);
        }
      );

      // 4. POST PlacePhotoValidationError with out-of-range status + dirty code -> sanitized 400
      await withStubbedRouteDeps(
        {
          placePhotos: {
            authenticatePlacePhotoUser: async () => makeAuthOk(),
            checkPlacePhotoUploadRateLimit: () => ({
              allowed: true,
              limit: 20,
              remaining: 19,
              resetSeconds: 600,
              retryAfterSeconds: 600,
            }),
            getPlacePhotosAdminClient: () => makeMockAdminClient(),
            checkPlaceExists: async () => ({
              exists: true,
              schemaUnavailable: false,
            }),
          },
          photoProcessor: {
            processPlacePhoto: async () => {
              throw new PlacePhotoValidationError(
                'bad code\n' as never,
                200,
                'Bad\u0000image\uD800'
              );
            },
          },
          logger: throwingLogger,
        },
        async (route) => {
          const res = await route.POST(
            await makeValidUploadRequest(),
            makeContext()
          );
          assert.equal(res.status, 400);
          assertSecurityHeaders(res, 'POST clamped validation error', {
            expectAllowOrigin: ALLOWED_ORIGIN,
          });
          const json = (await res.json()) as {
            ok: boolean;
            code: string;
            error: string;
          };
          assert.equal(json.ok, false);
          assert.equal(json.code, 'INVALID_IMAGE');
          assert.equal(json.error, 'Bad image');
        }
      );
    });
  });
});
