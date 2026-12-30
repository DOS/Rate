import assert from 'node:assert/strict';
import Module from 'node:module';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { NextRequest, NextResponse } from 'next/server';
import {
  PLACE_CLAIM_CREATE_RATE_LIMIT,
  PLACE_CLAIM_CREATE_WINDOW_SECONDS,
  PLACE_CLAIM_VERIFY_RATE_LIMIT,
  PLACE_CLAIM_VERIFY_WINDOW_SECONDS,
  checkPlaceClaimCreateRateLimit,
  checkPlaceClaimVerifyRateLimit,
  resetPlaceClaimsRateLimitersForTests,
  resetPlaceClaimsTestOverrides,
  type PlaceClaimsAdminClient,
} from '@/server/rate/place-claims';
import type { AuthenticatedRateRequest } from '@/server/rate/request-auth';
import * as placeClaimRoute from '../places/[id]/claim/route';

const PLACE_ID = '11111111-1111-4111-8111-111111115608';
const ITEM_ID = '99999999-9999-4999-8999-999999995608';
const CLAIM_ID = '66666666-6666-4666-8666-666666665608';
const USER_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaa5608';
const ALLOWED_ORIGIN = 'https://rate.vn';
const DISALLOWED_ORIGIN = 'https://evil.example';
const FIXED_ISO = '2026-12-27T07:50:00.000Z';

const EXPECTED_RATE_LIMIT_EXPOSE_TOKENS = [
  'ratelimit-limit',
  'ratelimit-remaining',
  'ratelimit-reset',
  'ratelimit-policy',
  'retry-after',
];

function makeAuthOk(userId = USER_ID): AuthenticatedRateRequest {
  return {
    ok: true,
    userId,
    email: 'owner@cafe.vn',
    user: { id: userId } as unknown as AuthenticatedRateRequest['user'],
    rateClient: {} as AuthenticatedRateRequest['rateClient'],
  };
}

function makeTargetOk(websiteHost: string | null = 'cafe.vn') {
  return {
    ok: true as const,
    target: {
      placeId: PLACE_ID,
      itemId: ITEM_ID,
      websiteHost,
    },
  };
}

function makeSampleClaim(
  overrides: Record<string, unknown> = {}
): Record<string, unknown> {
  return {
    id: CLAIM_ID,
    item_id: ITEM_ID,
    merchant_id: null,
    business_email: 'owner@cafe.vn',
    verification_method: 'manual_docs',
    status: 'pending',
    verified_at: null,
    revoked_at: null,
    reviewed_by: null,
    metadata: { place_id: PLACE_ID, website_host: 'cafe.vn' },
    created_at: FIXED_ISO,
    updated_at: FIXED_ISO,
    ...overrides,
  };
}

function makeStatusOk(
  overrides: Record<string, unknown> = {}
): Record<string, unknown> {
  return {
    ok: true,
    data: {
      place_id: PLACE_ID,
      has_verified_owner: false,
      is_verified_owner: false,
      website_host: 'cafe.vn',
      my_claim: null,
      ...overrides,
    },
  };
}

function makeStubClient(): PlaceClaimsAdminClient {
  return {
    schema: () => ({ from: () => ({}) }),
  } as unknown as PlaceClaimsAdminClient;
}

function makeOptionsRequest(
  headers: Record<string, string> = { origin: ALLOWED_ORIGIN }
): NextRequest {
  return new NextRequest(
    `https://rate.vn/api/v1/rate/places/${PLACE_ID}/claim`,
    { method: 'OPTIONS', headers }
  );
}

function makeGetRequest(
  headers: Record<string, string> = { origin: ALLOWED_ORIGIN },
  placeId: string = PLACE_ID
): NextRequest {
  return new NextRequest(
    `https://rate.vn/api/v1/rate/places/${placeId}/claim`,
    { method: 'GET', headers }
  );
}

function makePostRequest(
  body: string | null = JSON.stringify({
    verification_method: 'manual_docs',
    business_email: 'owner@cafe.vn',
    evidence_note: 'Official business registration',
  }),
  headers: Record<string, string> = {
    origin: ALLOWED_ORIGIN,
    'content-type': 'application/json',
  },
  placeId: string = PLACE_ID
): NextRequest {
  return new NextRequest(
    `https://rate.vn/api/v1/rate/places/${placeId}/claim`,
    {
      method: 'POST',
      headers,
      ...(body !== null ? { body } : {}),
    }
  );
}

function makePatchRequest(
  headers: Record<string, string> = { origin: ALLOWED_ORIGIN },
  placeId: string = PLACE_ID
): NextRequest {
  return new NextRequest(
    `https://rate.vn/api/v1/rate/places/${placeId}/claim`,
    { method: 'PATCH', headers }
  );
}

function makeContext(placeId: string = PLACE_ID): {
  params: Promise<{ id: string }>;
} {
  return { params: Promise.resolve({ id: placeId }) };
}

function makeRevokedProxy(): unknown {
  const { proxy, revoke } = Proxy.revocable({}, {});
  revoke();
  return proxy;
}

function makeThrowingPropObject(
  base: Record<string, unknown>,
  key: string
): Record<string, unknown> {
  const obj = { ...base };
  Object.defineProperty(obj, key, {
    enumerable: true,
    configurable: true,
    get() {
      throw new Error(`secret-getter-exploded:${key}`);
    },
  });
  return obj;
}

function assertBaseSecurityHeaders(
  response: Response,
  label: string,
  options?: {
    readonly expectAllowOrigin?: string | null;
    readonly expectRateLimitExpose?: boolean;
    readonly expectExtraExposed?: readonly string[];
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
  const exposeHeader = (
    response.headers.get('access-control-expose-headers') ?? ''
  )
    .split(',')
    .map((part) => part.trim().toLowerCase())
    .filter(Boolean);
  if (options?.expectRateLimitExpose) {
    for (const token of EXPECTED_RATE_LIMIT_EXPOSE_TOKENS) {
      assert.ok(
        exposeHeader.includes(token),
        `${label}: Access-Control-Expose-Headers missing "${token}", got "${response.headers.get('access-control-expose-headers')}"`
      );
    }
  }
  if (options?.expectExtraExposed) {
    for (const token of options.expectExtraExposed) {
      assert.ok(
        exposeHeader.includes(token.toLowerCase()),
        `${label}: Access-Control-Expose-Headers missing "${token}", got "${response.headers.get('access-control-expose-headers')}"`
      );
    }
  }
}

interface RouteModuleStubs {
  placeClaims?: Record<string, unknown>;
  placePhotos?: Record<string, unknown>;
  apiHandler?: Record<string, unknown>;
  logger?: Record<string, unknown>;
}

async function withStubbedRouteDeps(
  stubs: RouteModuleStubs,
  fn: (route: typeof placeClaimRoute) => Promise<void>
): Promise<void> {
  const routePath = require.resolve('../places/[id]/claim/route');
  const realPlaceClaims = require('@/server/rate/place-claims') as Record<
    string,
    unknown
  >;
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
    if (req === '@/server/rate/place-claims' && stubs.placeClaims) {
      return { ...realPlaceClaims, ...stubs.placeClaims };
    }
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
    resetPlaceClaimsRateLimitersForTests();
    const isolatedRoute =
      require('../places/[id]/claim/route') as typeof placeClaimRoute;
    await fn(isolatedRoute);
  } finally {
    resetPlaceClaimsRateLimitersForTests();
    modInternals._load = origLoad;
    delete require.cache[routePath];
    if (previousEntry) {
      require.cache[routePath] = previousEntry;
    }
  }
}

beforeEach(() => {
  resetPlaceClaimsTestOverrides();
  resetPlaceClaimsRateLimitersForTests();
});

afterEach(() => {
  resetPlaceClaimsTestOverrides();
  resetPlaceClaimsRateLimitersForTests();
});

describe('Wave 166: /api/v1/rate/places/[id]/claim hardening (DOS/Rate#5608)', () => {
  it('exports ONLY OPTIONS, GET, POST, and PATCH handlers', () => {
    assert.deepEqual(Object.keys(placeClaimRoute).sort(), [
      'GET',
      'OPTIONS',
      'PATCH',
      'POST',
    ]);
  });

  describe('1. CORS and rate-limit header sanitization, Retry-After expose merge, and catch isolation', () => {
    it('sanitizes copied CORS headers, blocks CRLF/control chars/forbidden overrides, and enforces private no-store + nosniff', async () => {
      await withStubbedRouteDeps(
        {
          placeClaims: {
            buildPlaceClaimsResponseHeaders: () => ({
              origin: ALLOWED_ORIGIN,
              originAllowed: true,
              headers: {
                'Access-Control-Allow-Origin': ALLOWED_ORIGIN,
                'Access-Control-Allow-Credentials': 'true',
                'Access-Control-Allow-Methods': 'GET, POST, PATCH, OPTIONS',
                'Access-Control-Allow-Headers': 'Content-Type, Authorization',
                'Access-Control-Expose-Headers': 'X-Request-Id, X-Trace-Id',
                'Cache-Control': 'public, max-age=86400',
                'X-Content-Type-Options': 'invalid',
                'Set-Cookie': 'session=stolen; Path=/',
                Location: 'https://evil.example/redirect',
                'X-Crlf-Value': 'good\r\nX-Injected: evil',
                'X-Control-Value': 'bad\u0000value',
                'X-Surrogate-Value': 'bad\uD800value',
                'Bad Header Name': 'ignored',
                'X-Valid-Custom': 'safe-value-123',
              },
            }),
            getPlaceClaimsReadClient: () => null,
            getPlaceClaimsAdminClient: () => makeStubClient(),
            authenticatePlaceClaimUser: async () => makeAuthOk(),
            resolvePlaceClaimTarget: async () => makeTargetOk(),
            createPendingPlaceClaim: async () => ({
              ok: true,
              claim: makeSampleClaim(),
            }),
            verifyOwnPendingDnsTxtClaim: async () => ({
              ok: true,
              claim: makeSampleClaim({ status: 'verified' }),
            }),
          },
        },
        async (route) => {
          const optRes = await route.OPTIONS(makeOptionsRequest());
          assert.equal(optRes.status, 204);
          assertBaseSecurityHeaders(optRes, 'OPTIONS sanitized', {
            expectAllowOrigin: ALLOWED_ORIGIN,
            expectExtraExposed: ['X-Request-Id', 'X-Trace-Id'],
          });
          assert.equal(optRes.headers.get('set-cookie'), null);
          assert.equal(optRes.headers.get('location'), null);
          assert.equal(optRes.headers.get('x-crlf-value'), null);
          assert.equal(optRes.headers.get('x-control-value'), null);
          assert.equal(optRes.headers.get('x-surrogate-value'), null);
          assert.equal(optRes.headers.get('x-valid-custom'), 'safe-value-123');

          const getRes = await route.GET(makeGetRequest(), makeContext());
          assert.equal(getRes.status, 200);
          assertBaseSecurityHeaders(getRes, 'GET sanitized', {
            expectAllowOrigin: ALLOWED_ORIGIN,
            expectExtraExposed: ['X-Request-Id', 'X-Trace-Id'],
          });
          assert.equal(getRes.headers.get('set-cookie'), null);
          assert.equal(getRes.headers.get('x-crlf-value'), null);

          const postRes = await route.POST(makePostRequest(), makeContext());
          assert.equal(postRes.status, 201);
          assertBaseSecurityHeaders(postRes, 'POST sanitized + expose merge', {
            expectAllowOrigin: ALLOWED_ORIGIN,
            expectRateLimitExpose: true,
            expectExtraExposed: ['X-Request-Id', 'X-Trace-Id'],
          });
          assert.equal(postRes.headers.get('set-cookie'), null);
          assert.equal(postRes.headers.get('x-crlf-value'), null);

          const patchRes = await route.PATCH(makePatchRequest(), makeContext());
          assert.equal(patchRes.status, 200);
          assertBaseSecurityHeaders(
            patchRes,
            'PATCH sanitized + expose merge',
            {
              expectAllowOrigin: ALLOWED_ORIGIN,
              expectRateLimitExpose: true,
              expectExtraExposed: ['X-Request-Id', 'X-Trace-Id'],
            }
          );
          assert.equal(patchRes.headers.get('set-cookie'), null);
          assert.equal(patchRes.headers.get('x-crlf-value'), null);
        }
      );
    });

    it('merges Retry-After without overwriting lowercase CORS expose headers, deduplicates tokens, and drops wildcard/CRLF expose tokens', async () => {
      await withStubbedRouteDeps(
        {
          placeClaims: {
            buildPlaceClaimsResponseHeaders: () => ({
              origin: ALLOWED_ORIGIN,
              originAllowed: true,
              headers: {
                'Access-Control-Allow-Origin': ALLOWED_ORIGIN,
                'access-control-expose-headers':
                  'X-Correlation-Id, *, bad name, ratelimit-limit, X-Correlation-Id',
              },
            }),
            authenticatePlaceClaimUser: async () => makeAuthOk(),
            checkPlaceClaimCreateRateLimit: () => ({
              allowed: false,
              limit: PLACE_CLAIM_CREATE_RATE_LIMIT,
              remaining: 0,
              resetSeconds: 120,
              retryAfterSeconds: 120,
            }),
            checkPlaceClaimVerifyRateLimit: () => ({
              allowed: false,
              limit: PLACE_CLAIM_VERIFY_RATE_LIMIT,
              remaining: 0,
              resetSeconds: 90,
              retryAfterSeconds: 90,
            }),
          },
        },
        async (route) => {
          const post429 = await route.POST(makePostRequest(), makeContext());
          assert.equal(post429.status, 429);
          assertBaseSecurityHeaders(post429, 'POST 429 merged expose', {
            expectAllowOrigin: ALLOWED_ORIGIN,
            expectRateLimitExpose: true,
            expectExtraExposed: ['X-Correlation-Id'],
          });
          assert.equal(post429.headers.get('retry-after'), '120');
          assert.equal(post429.headers.get('ratelimit-policy'), '10;w=600');
          const postExposeRaw =
            post429.headers.get('access-control-expose-headers') ?? '';
          assert.equal(postExposeRaw.includes('*'), false);
          assert.equal(
            postExposeRaw
              .toLowerCase()
              .split(',')
              .map((s) => s.trim())
              .filter((t) => t === 'x-correlation-id').length,
            1
          );

          const patch429 = await route.PATCH(makePatchRequest(), makeContext());
          assert.equal(patch429.status, 429);
          assertBaseSecurityHeaders(patch429, 'PATCH 429 merged expose', {
            expectAllowOrigin: ALLOWED_ORIGIN,
            expectRateLimitExpose: true,
            expectExtraExposed: ['X-Correlation-Id'],
          });
          assert.equal(patch429.headers.get('retry-after'), '90');
          assert.equal(patch429.headers.get('ratelimit-policy'), '15;w=600');
        }
      );

      // Limiter helpers return canonical windowSeconds
      assert.equal(
        checkPlaceClaimCreateRateLimit('policy-window-user').windowSeconds,
        PLACE_CLAIM_CREATE_WINDOW_SECONDS
      );
      assert.equal(
        checkPlaceClaimVerifyRateLimit('policy-window-user').windowSeconds,
        PLACE_CLAIM_VERIFY_WINDOW_SECONDS
      );

      // Hostile RateLimit-Policy from rateLimitExceededResponse is overwritten with canonical value on 429
      await withStubbedRouteDeps(
        {
          apiHandler: {
            rateLimitExceededResponse: () =>
              NextResponse.json(
                { ok: false, error: 'Too many', code: 'RATE_LIMIT_EXCEEDED' },
                {
                  status: 429,
                  headers: {
                    'Access-Control-Allow-Origin': ALLOWED_ORIGIN,
                    'RateLimit-Policy': '999;w=1',
                  },
                }
              ),
          },
          placeClaims: {
            authenticatePlaceClaimUser: async () => makeAuthOk(),
            checkPlaceClaimCreateRateLimit: () => ({
              allowed: false,
              limit: PLACE_CLAIM_CREATE_RATE_LIMIT,
              remaining: 0,
              resetSeconds: 120,
              retryAfterSeconds: 120,
              windowSeconds: PLACE_CLAIM_CREATE_WINDOW_SECONDS,
            }),
            checkPlaceClaimVerifyRateLimit: () => ({
              allowed: false,
              limit: PLACE_CLAIM_VERIFY_RATE_LIMIT,
              remaining: 0,
              resetSeconds: 90,
              retryAfterSeconds: 90,
              windowSeconds: PLACE_CLAIM_VERIFY_WINDOW_SECONDS,
            }),
          },
        },
        async (route) => {
          const postHostile = await route.POST(
            makePostRequest(),
            makeContext()
          );
          assert.equal(postHostile.status, 429);
          assert.equal(postHostile.headers.get('ratelimit-policy'), '10;w=600');

          const patchHostile = await route.PATCH(
            makePatchRequest(),
            makeContext()
          );
          assert.equal(patchHostile.status, 429);
          assert.equal(
            patchHostile.headers.get('ratelimit-policy'),
            '15;w=600'
          );
        }
      );

      // CRLF-tainted Access-Control-Expose-Headers is dropped completely while RateLimit-* + Retry-After remain
      await withStubbedRouteDeps(
        {
          placeClaims: {
            buildPlaceClaimsResponseHeaders: () => ({
              origin: ALLOWED_ORIGIN,
              originAllowed: true,
              headers: {
                'Access-Control-Allow-Origin': ALLOWED_ORIGIN,
                'Access-Control-Expose-Headers': 'X-Good\r\nSet-Cookie: pwn=1',
              },
            }),
            authenticatePlaceClaimUser: async () => makeAuthOk(),
            getPlaceClaimsAdminClient: () => null,
          },
        },
        async (route) => {
          const patchRes = await route.PATCH(makePatchRequest(), makeContext());
          assert.equal(patchRes.status, 503);
          assertBaseSecurityHeaders(patchRes, 'PATCH CRLF expose dropped', {
            expectAllowOrigin: ALLOWED_ORIGIN,
            expectRateLimitExpose: true,
          });
          assert.equal(
            (patchRes.headers.get('access-control-expose-headers') ?? '')
              .toLowerCase()
              .includes('x-good'),
            false
          );
          assert.equal(patchRes.headers.get('set-cookie'), null);
        }
      );
    });

    it('sanitizes malformed policy and runtime rate-limit headers with valid defaults', async () => {
      await withStubbedRouteDeps(
        {
          apiHandler: {
            buildPublicPolicyRateLimitHeaders: () => ({
              'RateLimit-Limit': '10\r\nX-Injected: 1',
              'RateLimit-Remaining': '-5',
              'RateLimit-Reset': '0',
              'RateLimit-Policy': 'not-a-policy',
              'Cache-Control': 'public',
              'Set-Cookie': 'evil=1',
            }),
            buildRateLimitHeaders: () => ({
              'RateLimit-Limit': 'abc',
              'RateLimit-Remaining': '9\r\nBad: 1',
              'RateLimit-Reset': '-10',
              'X-Extra-Bad': 'bad',
            }),
          },
          placeClaims: {
            authenticatePlaceClaimUser: async () => makeAuthOk(),
            getPlaceClaimsAdminClient: () => makeStubClient(),
            resolvePlaceClaimTarget: async () => makeTargetOk(),
            createPendingPlaceClaim: async () => ({
              ok: true,
              claim: makeSampleClaim(),
            }),
            verifyOwnPendingDnsTxtClaim: async () => ({
              ok: true,
              claim: makeSampleClaim({ status: 'verified' }),
            }),
          },
        },
        async (route) => {
          const postRes = await route.POST(makePostRequest(), makeContext());
          assert.equal(postRes.status, 201);
          assertBaseSecurityHeaders(postRes, 'POST sanitized RL headers', {
            expectAllowOrigin: ALLOWED_ORIGIN,
            expectRateLimitExpose: true,
          });
          assert.equal(
            postRes.headers.get('ratelimit-limit'),
            String(PLACE_CLAIM_CREATE_RATE_LIMIT)
          );
          assert.equal(
            postRes.headers.get('ratelimit-remaining'),
            String(PLACE_CLAIM_CREATE_RATE_LIMIT - 1)
          );
          assert.equal(
            postRes.headers.get('ratelimit-policy'),
            `${PLACE_CLAIM_CREATE_RATE_LIMIT};w=${PLACE_CLAIM_CREATE_WINDOW_SECONDS}`
          );
          assert.equal(postRes.headers.get('set-cookie'), null);
          assert.equal(postRes.headers.get('x-extra-bad'), null);

          const patchRes = await route.PATCH(makePatchRequest(), makeContext());
          assert.equal(patchRes.status, 200);
          assertBaseSecurityHeaders(patchRes, 'PATCH sanitized RL headers', {
            expectAllowOrigin: ALLOWED_ORIGIN,
            expectRateLimitExpose: true,
          });
          assert.equal(
            patchRes.headers.get('ratelimit-limit'),
            String(PLACE_CLAIM_VERIFY_RATE_LIMIT)
          );
          assert.equal(
            patchRes.headers.get('ratelimit-policy'),
            `${PLACE_CLAIM_VERIFY_RATE_LIMIT};w=${PLACE_CLAIM_VERIFY_WINDOW_SECONDS}`
          );
        }
      );
    });

    it('rejects wildcard/mismatched/CRLF origin and never reuses tainted mutable headers in catch blocks', async () => {
      // Wildcard or CRLF origin must force 403 on OPTIONS/POST/PATCH and suppress ACAO on GET
      for (const badOrigin of [
        '*',
        'https://rate.vn*',
        'https://rate.vn\r\n',
      ]) {
        await withStubbedRouteDeps(
          {
            placeClaims: {
              buildPlaceClaimsResponseHeaders: () => ({
                origin: badOrigin,
                originAllowed: true,
                headers: {
                  'Access-Control-Allow-Origin': badOrigin,
                  'Access-Control-Allow-Credentials': 'true',
                },
              }),
              getPlaceClaimsReadClient: () => null,
            },
          },
          async (route) => {
            const optRes = await route.OPTIONS(makeOptionsRequest());
            assert.equal(optRes.status, 403);
            assertBaseSecurityHeaders(
              optRes,
              `OPTIONS bad origin ${badOrigin}`,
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
            assertBaseSecurityHeaders(postRes, `POST bad origin ${badOrigin}`, {
              expectAllowOrigin: null,
              expectRateLimitExpose: true,
            });

            const patchRes = await route.PATCH(
              makePatchRequest(),
              makeContext()
            );
            assert.equal(patchRes.status, 403);
            assertBaseSecurityHeaders(
              patchRes,
              `PATCH bad origin ${badOrigin}`,
              {
                expectAllowOrigin: null,
                expectRateLimitExpose: true,
              }
            );

            const getRes = await route.GET(makeGetRequest(), makeContext());
            assert.equal(getRes.status, 200);
            assertBaseSecurityHeaders(getRes, `GET bad origin ${badOrigin}`, {
              expectAllowOrigin: null,
            });
          }
        );
      }

      // Mutable cors.headers or helper-mutated headers must never taint catch 500 responses
      const mutableCorsHeaders: Record<string, string> = {
        'Access-Control-Allow-Origin': ALLOWED_ORIGIN,
        'Access-Control-Allow-Credentials': 'true',
      };
      await withStubbedRouteDeps(
        {
          placeClaims: {
            buildPlaceClaimsResponseHeaders: () => ({
              origin: ALLOWED_ORIGIN,
              originAllowed: true,
              headers: mutableCorsHeaders,
            }),
            getPlaceClaimsReadClient: () => makeStubClient(),
            resolvePlaceClaimTarget: async () => makeTargetOk(),
            tryAuthenticateOptionalPlaceClaimUser: async (
              _req: NextRequest,
              passedHeaders: Record<string, string>
            ) => {
              // Taint both the original cors.headers and the argument passed into the helper
              mutableCorsHeaders['Cache-Control'] = 'public, max-age=999';
              mutableCorsHeaders['X-Tainted-Cors'] = 'evil\r\ninjected';
              passedHeaders['Cache-Control'] = 'public';
              passedHeaders['X-Tainted-Arg'] = 'mutated-by-helper';
              passedHeaders['Set-Cookie'] = 'pwn=1';
              throw new Error('secret-optional-auth-boom-5608');
            },
            authenticatePlaceClaimUser: async (
              _req: Request,
              _action: string,
              passedHeaders: Record<string, string>
            ) => {
              mutableCorsHeaders['Cache-Control'] = 'public';
              passedHeaders['Cache-Control'] = 'public';
              passedHeaders['X-Tainted-Arg'] = 'mutated-by-auth';
              passedHeaders['Set-Cookie'] = 'pwn=1';
              throw new Error('secret-auth-boom-5608');
            },
          },
          logger: {
            createLogger: () => ({
              error() {
                throw new Error('logger-boom');
              },
              warn() {},
              info() {},
              debug() {},
            }),
            serializeError: () => {
              throw new Error('serialize-boom');
            },
          },
        },
        async (route) => {
          const getRes = await route.GET(makeGetRequest(), makeContext());
          assert.equal(getRes.status, 500);
          assertBaseSecurityHeaders(getRes, 'GET tainted catch', {
            expectAllowOrigin: ALLOWED_ORIGIN,
          });
          assert.equal(getRes.headers.get('x-tainted-cors'), null);
          assert.equal(getRes.headers.get('x-tainted-arg'), null);
          assert.equal(getRes.headers.get('set-cookie'), null);
          const getText = await getRes.text();
          assert.equal(
            getText.includes('secret-optional-auth-boom-5608'),
            false
          );
          assert.deepEqual(JSON.parse(getText), {
            ok: false,
            error: 'Internal server error',
            code: 'INTERNAL_ERROR',
          });

          const postRes = await route.POST(makePostRequest(), makeContext());
          assert.equal(postRes.status, 500);
          assertBaseSecurityHeaders(postRes, 'POST tainted catch', {
            expectAllowOrigin: ALLOWED_ORIGIN,
            expectRateLimitExpose: true,
          });
          assert.equal(postRes.headers.get('x-tainted-arg'), null);
          assert.equal(postRes.headers.get('set-cookie'), null);
          const postText = await postRes.text();
          assert.equal(postText.includes('secret-auth-boom-5608'), false);

          const patchRes = await route.PATCH(makePatchRequest(), makeContext());
          assert.equal(patchRes.status, 500);
          assertBaseSecurityHeaders(patchRes, 'PATCH tainted catch', {
            expectAllowOrigin: ALLOWED_ORIGIN,
            expectRateLimitExpose: true,
          });
          assert.equal(patchRes.headers.get('x-tainted-arg'), null);
          assert.equal(patchRes.headers.get('set-cookie'), null);
        }
      );
    });
  });

  describe('2. ensurePrivateNoStore guards (non-Response, invalid status, throwing .headers.set)', () => {
    it('clones plain Response and NextResponse with throwing .headers.set while enforcing security headers', async () => {
      const makeThrowingHeadersNextResponse = (
        status: number,
        extraHeaders?: Record<string, string>
      ) => {
        const res = NextResponse.json(
          { ok: false, error: 'Rejected', code: 'AUTH_INVALID' },
          {
            status,
            headers: {
              'Cache-Control': 'public, max-age=600',
              'Access-Control-Allow-Origin': '*',
              ...extraHeaders,
            },
          }
        );
        const origHeaders = res.headers;
        const throwingHeadersProxy = new Proxy(origHeaders, {
          get(target, prop) {
            if (prop === 'set') {
              return () => {
                throw new TypeError('Headers are immutable');
              };
            }
            const val = Reflect.get(target, prop, target);
            return typeof val === 'function' ? val.bind(target) : val;
          },
        });
        Object.defineProperty(res, 'headers', {
          get: () => throwingHeadersProxy,
        });
        return res;
      };

      await withStubbedRouteDeps(
        {
          placeClaims: {
            getPlaceClaimsReadClient: () => makeStubClient(),
            resolvePlaceClaimTarget: async () => makeTargetOk(),
            tryAuthenticateOptionalPlaceClaimUser: async () => ({
              kind: 'rejected',
              response: makeThrowingHeadersNextResponse(401),
            }),
            authenticatePlaceClaimUser: async () => ({
              ok: false,
              response: new Response(
                JSON.stringify({
                  ok: false,
                  error: 'Plain Response 401',
                  code: 'AUTH_REQUIRED',
                }),
                {
                  status: 401,
                  headers: {
                    'Content-Type': 'application/json',
                    'Cache-Control': 'public',
                    'Access-Control-Allow-Origin': 'https://evil.example',
                  },
                }
              ),
            }),
          },
        },
        async (route) => {
          const getRes = await route.GET(makeGetRequest(), makeContext());
          assert.equal(getRes.status, 401);
          assertBaseSecurityHeaders(getRes, 'GET throwing headers.set clone', {
            expectAllowOrigin: null,
          });
          assert.deepEqual(await getRes.json(), {
            ok: false,
            error: 'Rejected',
            code: 'AUTH_INVALID',
          });

          const postRes = await route.POST(makePostRequest(), makeContext());
          assert.equal(postRes.status, 401);
          assertBaseSecurityHeaders(postRes, 'POST plain Response clone', {
            expectAllowOrigin: null,
            expectRateLimitExpose: true,
          });
          assert.deepEqual(await postRes.json(), {
            ok: false,
            error: 'Plain Response 401',
            code: 'AUTH_REQUIRED',
          });
        }
      );

      // When both .headers.set AND cloning fail, fall back cleanly to sanitized 500
      const makeUnclonableResponse = () => {
        const res = NextResponse.json(
          { ok: false, error: 'Rejected', code: 'AUTH_INVALID' },
          { status: 401 }
        );
        Object.defineProperty(res, 'headers', {
          get() {
            throw new Error('headers getter exploded');
          },
        });
        return res;
      };

      await withStubbedRouteDeps(
        {
          placeClaims: {
            authenticatePlaceClaimUser: async () => ({
              ok: false,
              response: makeUnclonableResponse(),
            }),
          },
        },
        async (route) => {
          const patchRes = await route.PATCH(makePatchRequest(), makeContext());
          assert.equal(patchRes.status, 500);
          assertBaseSecurityHeaders(
            patchRes,
            'PATCH unclonable Response -> 500',
            {
              expectAllowOrigin: ALLOWED_ORIGIN,
              expectRateLimitExpose: true,
            }
          );
          assert.deepEqual(await patchRes.json(), {
            ok: false,
            error: 'Internal server error',
            code: 'INTERNAL_ERROR',
          });
        }
      );
    });

    it('fails closed with sanitized 500 when rateLimitExceededResponse or payloadTooLargeResponse returns non-Response or invalid status', async () => {
      const badResponses: readonly unknown[] = [
        null,
        undefined,
        'not-a-response',
        { status: 429 },
        makeRevokedProxy(),
        NextResponse.json({ ok: true }, { status: 200 }),
      ];

      for (const bad of badResponses) {
        await withStubbedRouteDeps(
          {
            apiHandler: {
              rateLimitExceededResponse: () => bad,
              payloadTooLargeResponse: () => bad,
              readBoundedJsonBody: async () => ({
                tooLarge: true,
                value: null,
              }),
            },
            placeClaims: {
              authenticatePlaceClaimUser: async () => makeAuthOk(),
              checkPlaceClaimCreateRateLimit: () => ({
                allowed: false,
                limit: 10,
                remaining: 0,
                resetSeconds: 60,
                retryAfterSeconds: 60,
              }),
              checkPlaceClaimVerifyRateLimit: () => ({
                allowed: false,
                limit: 15,
                remaining: 0,
                resetSeconds: 60,
                retryAfterSeconds: 60,
              }),
            },
          },
          async (route) => {
            const post429 = await route.POST(makePostRequest(), makeContext());
            assert.equal(post429.status, 500);
            assertBaseSecurityHeaders(post429, 'POST bad 429 response', {
              expectRateLimitExpose: true,
            });

            const patch429 = await route.PATCH(
              makePatchRequest(),
              makeContext()
            );
            assert.equal(patch429.status, 500);
            assertBaseSecurityHeaders(patch429, 'PATCH bad 429 response', {
              expectRateLimitExpose: true,
            });
          }
        );

        await withStubbedRouteDeps(
          {
            apiHandler: {
              payloadTooLargeResponse: () => bad,
              readBoundedJsonBody: async () => ({
                tooLarge: true,
                value: null,
              }),
            },
            placeClaims: {
              authenticatePlaceClaimUser: async () => makeAuthOk(),
            },
          },
          async (route) => {
            const post413 = await route.POST(makePostRequest(), makeContext());
            assert.equal(post413.status, 500);
            assertBaseSecurityHeaders(post413, 'POST bad 413 response', {
              expectRateLimitExpose: true,
            });
          }
        );
      }
    });
  });

  describe('3. Helper envelope validation and HTTP status clamping across all 10 envelopes', () => {
    it('fails closed on malformed cors envelopes across OPTIONS, GET, POST, and PATCH', async () => {
      const badCorsEnvelopes: readonly unknown[] = [
        null,
        [],
        'cors',
        new Date(),
        makeRevokedProxy(),
        Object.create({
          origin: ALLOWED_ORIGIN,
          originAllowed: true,
          headers: {},
        }),
        { origin: 123, originAllowed: true, headers: {} },
        { origin: ALLOWED_ORIGIN, originAllowed: 'yes', headers: {} },
        { origin: ALLOWED_ORIGIN, originAllowed: true, headers: [] },
        makeThrowingPropObject(
          { origin: ALLOWED_ORIGIN, originAllowed: true, headers: {} },
          'originAllowed'
        ),
        JSON.parse(
          '{"__proto__":{"polluted":true},"origin":"https://rate.vn","originAllowed":true,"headers":{}}'
        ),
      ];

      for (const bad of badCorsEnvelopes) {
        await withStubbedRouteDeps(
          {
            placeClaims: {
              buildPlaceClaimsResponseHeaders: () => bad,
            },
          },
          async (route) => {
            for (const [label, res] of [
              ['OPTIONS', await route.OPTIONS(makeOptionsRequest())],
              ['GET', await route.GET(makeGetRequest(), makeContext())],
              ['POST', await route.POST(makePostRequest(), makeContext())],
              ['PATCH', await route.PATCH(makePatchRequest(), makeContext())],
            ] as const) {
              assert.equal(res.status, 500, `${label}: malformed cors -> 500`);
              assertBaseSecurityHeaders(res, `${label}: malformed cors`, {
                expectAllowOrigin: null,
                expectRateLimitExpose: label === 'POST' || label === 'PATCH',
              });
            }
          }
        );
      }
    });

    it('validates targetResult and clamps out-of-range raw .status without RangeError on GET and POST', async () => {
      // Out-of-range error statuses must clamp to 500 (never throw RangeError, never return 2xx/3xx on error)
      const invalidErrorStatuses: readonly unknown[] = [
        0,
        -1,
        199,
        200,
        204,
        302,
        600,
        999,
        Number.NaN,
        Number.POSITIVE_INFINITY,
        503.5,
        '503',
        null,
        undefined,
      ];

      for (const rawStatus of invalidErrorStatuses) {
        await withStubbedRouteDeps(
          {
            placeClaims: {
              getPlaceClaimsReadClient: () => makeStubClient(),
              getPlaceClaimsAdminClient: () => makeStubClient(),
              authenticatePlaceClaimUser: async () => makeAuthOk(),
              resolvePlaceClaimTarget: async () => ({
                ok: false,
                status: rawStatus,
                code: 'schema_unavailable',
                error: 'Bad status test',
              }),
            },
          },
          async (route) => {
            const getRes = await route.GET(makeGetRequest(), makeContext());
            assert.equal(
              getRes.status,
              500,
              `GET targetResult status=${String(rawStatus)} must clamp to 500, not fail-open or throw RangeError`
            );
            assertBaseSecurityHeaders(getRes, 'GET clamped targetResult');

            const postRes = await route.POST(makePostRequest(), makeContext());
            assert.equal(
              postRes.status,
              500,
              `POST targetResult status=${String(rawStatus)} must clamp to 500`
            );
            assertBaseSecurityHeaders(postRes, 'POST clamped targetResult', {
              expectRateLimitExpose: true,
            });
          }
        );
      }

      // Malformed targetResult envelopes fail closed with 500
      const malformedTargets: readonly unknown[] = [
        null,
        [],
        Object.create(makeTargetOk()),
        { ok: 'true', target: makeTargetOk().target },
        { ok: true, target: null },
        {
          ok: true,
          target: { placeId: '', itemId: ITEM_ID, websiteHost: null },
        },
        {
          ok: true,
          target: { placeId: PLACE_ID, itemId: '', websiteHost: null },
        },
        {
          ok: true,
          target: { placeId: PLACE_ID, itemId: ITEM_ID, websiteHost: 123 },
        },
        makeThrowingPropObject({ ok: false, status: 503 }, 'status'),
        makeThrowingPropObject(
          { ok: true, target: makeTargetOk().target },
          'target'
        ),
      ];

      for (const bad of malformedTargets) {
        await withStubbedRouteDeps(
          {
            placeClaims: {
              getPlaceClaimsReadClient: () => makeStubClient(),
              getPlaceClaimsAdminClient: () => makeStubClient(),
              authenticatePlaceClaimUser: async () => makeAuthOk(),
              resolvePlaceClaimTarget: async () => bad,
            },
          },
          async (route) => {
            const getRes = await route.GET(makeGetRequest(), makeContext());
            assert.equal(getRes.status, 500);
            assertBaseSecurityHeaders(getRes, 'GET malformed targetResult');

            const postRes = await route.POST(makePostRequest(), makeContext());
            assert.equal(postRes.status, 500);
            assertBaseSecurityHeaders(postRes, 'POST malformed targetResult', {
              expectRateLimitExpose: true,
            });
          }
        );
      }
    });

    it('validates optionalAuth envelope on GET (non-plain, bad kind, non-Response, empty userId, throwing rateClient)', async () => {
      const malformedOptionalAuths: readonly unknown[] = [
        null,
        [],
        Object.create({ kind: 'anonymous' }),
        { kind: 'unknown' },
        { kind: 'rejected', response: { status: 401 } },
        {
          kind: 'rejected',
          response: NextResponse.json({ ok: true }, { status: 200 }),
        },
        { kind: 'authenticated', auth: null },
        { kind: 'authenticated', auth: { ok: false, userId: USER_ID } },
        { kind: 'authenticated', auth: { ok: true, userId: '' } },
        { kind: 'authenticated', auth: { ok: true, userId: '   ' } },
        {
          kind: 'authenticated',
          auth: { ok: true, userId: `${USER_ID}\r\n` },
        },
        {
          kind: 'authenticated',
          auth: Object.create({ ok: true, userId: USER_ID }),
        },
        {
          kind: 'authenticated',
          auth: makeThrowingPropObject(
            { ok: true, userId: USER_ID },
            'rateClient'
          ),
        },
      ];

      for (const bad of malformedOptionalAuths) {
        await withStubbedRouteDeps(
          {
            placeClaims: {
              getPlaceClaimsReadClient: () => makeStubClient(),
              resolvePlaceClaimTarget: async () => makeTargetOk(),
              tryAuthenticateOptionalPlaceClaimUser: async () => bad,
            },
          },
          async (route) => {
            const getRes = await route.GET(makeGetRequest(), makeContext());
            assert.equal(getRes.status, 500);
            assertBaseSecurityHeaders(getRes, 'GET malformed optionalAuth');
            assert.deepEqual(await getRes.json(), {
              ok: false,
              error: 'Internal server error',
              code: 'INTERNAL_ERROR',
            });
          }
        );
      }
    });

    it('validates statusResult envelope on GET, clamps raw .status, and strips verification_token_hash', async () => {
      // Out-of-range error status clamps to 500 instead of throwing RangeError
      for (const rawStatus of [0, 200, 302, 999, Number.NaN, '503']) {
        await withStubbedRouteDeps(
          {
            placeClaims: {
              getPlaceClaimsReadClient: () => makeStubClient(),
              getPlaceClaimsAdminClient: () => null,
              resolvePlaceClaimTarget: async () => makeTargetOk(),
              tryAuthenticateOptionalPlaceClaimUser: async () => ({
                kind: 'anonymous',
              }),
              getPlaceClaimStatus: async () => ({
                ok: false,
                status: rawStatus,
                code: 'schema_unavailable',
                error: 'Bad status',
              }),
            },
          },
          async (route) => {
            const res = await route.GET(makeGetRequest(), makeContext());
            assert.equal(res.status, 500);
            assertBaseSecurityHeaders(res, 'GET clamped statusResult');
          }
        );
      }

      // Malformed statusResult envelopes fail closed with 500
      const malformedStatuses: readonly unknown[] = [
        null,
        [],
        Object.create(makeStatusOk()),
        { ok: true, data: null },
        {
          ok: true,
          data: { ...(makeStatusOk().data as object), toJSON: () => ({}) },
        },
        {
          ok: true,
          data: {
            ...(makeStatusOk().data as object),
            has_verified_owner: 'yes',
          },
        },
        {
          ok: true,
          data: {
            ...(makeStatusOk().data as object),
            my_claim: new Date(),
          },
        },
        {
          ok: true,
          data: {
            ...(makeStatusOk().data as object),
            my_claim: makeThrowingPropObject(makeSampleClaim(), 'status'),
          },
        },
        makeThrowingPropObject({ ok: false, status: 503 }, 'code'),
      ];

      for (const bad of malformedStatuses) {
        await withStubbedRouteDeps(
          {
            placeClaims: {
              getPlaceClaimsReadClient: () => makeStubClient(),
              getPlaceClaimsAdminClient: () => null,
              resolvePlaceClaimTarget: async () => makeTargetOk(),
              tryAuthenticateOptionalPlaceClaimUser: async () => ({
                kind: 'anonymous',
              }),
              getPlaceClaimStatus: async () => bad,
            },
          },
          async (route) => {
            const res = await route.GET(makeGetRequest(), makeContext());
            assert.equal(res.status, 500);
            assertBaseSecurityHeaders(res, 'GET malformed statusResult');
          }
        );
      }

      // Strips verification_token_hash if ever leaked inside statusResult.data.my_claim
      await withStubbedRouteDeps(
        {
          placeClaims: {
            getPlaceClaimsReadClient: () => makeStubClient(),
            getPlaceClaimsAdminClient: () => null,
            resolvePlaceClaimTarget: async () => makeTargetOk(),
            tryAuthenticateOptionalPlaceClaimUser: async () => ({
              kind: 'authenticated',
              auth: makeAuthOk(),
            }),
            getPlaceClaimStatus: async () =>
              makeStatusOk({
                my_claim: makeSampleClaim({
                  verification_token_hash: 'secret-sha256-hash',
                }),
              }),
          },
        },
        async (route) => {
          const res = await route.GET(makeGetRequest(), makeContext());
          assert.equal(res.status, 200);
          assertBaseSecurityHeaders(res, 'GET statusResult strips hash');
          const json = (await res.json()) as {
            ok: boolean;
            data: { my_claim: Record<string, unknown> };
          };
          assert.equal(json.ok, true);
          assert.equal('verification_token_hash' in json.data.my_claim, false);
        }
      );
    });

    it('validates auth envelope on POST and PATCH (non-plain, non-Response, empty/invalid userId)', async () => {
      const malformedAuths: readonly unknown[] = [
        null,
        [],
        Object.create(makeAuthOk()),
        { ok: 'true', userId: USER_ID },
        { ok: false, response: { status: 401 } },
        {
          ok: false,
          response: NextResponse.json({ ok: true }, { status: 200 }),
        },
        { ok: true, userId: '' },
        { ok: true, userId: '   ' },
        { ok: true, userId: 12345 },
        { ok: true, userId: `${USER_ID}\n` },
        { ok: true, userId: 'a'.repeat(200) },
        makeThrowingPropObject({ ok: true }, 'userId'),
      ];

      for (const bad of malformedAuths) {
        await withStubbedRouteDeps(
          {
            placeClaims: {
              authenticatePlaceClaimUser: async () => bad,
            },
          },
          async (route) => {
            const postRes = await route.POST(makePostRequest(), makeContext());
            assert.equal(postRes.status, 500);
            assertBaseSecurityHeaders(postRes, 'POST malformed auth', {
              expectRateLimitExpose: true,
            });

            const patchRes = await route.PATCH(
              makePatchRequest(),
              makeContext()
            );
            assert.equal(patchRes.status, 500);
            assertBaseSecurityHeaders(patchRes, 'PATCH malformed auth', {
              expectRateLimitExpose: true,
            });
          }
        );
      }
    });

    it('validates limit envelope and clamps retryAfterSeconds to finite positive integers on POST and PATCH', async () => {
      const malformedLimits: readonly unknown[] = [
        null,
        [],
        Object.create({ allowed: true }),
        { allowed: 'yes' },
        makeThrowingPropObject({ allowed: false }, 'retryAfterSeconds'),
      ];

      for (const bad of malformedLimits) {
        await withStubbedRouteDeps(
          {
            placeClaims: {
              authenticatePlaceClaimUser: async () => makeAuthOk(),
              checkPlaceClaimCreateRateLimit: () => bad,
              checkPlaceClaimVerifyRateLimit: () => bad,
            },
          },
          async (route) => {
            const postRes = await route.POST(makePostRequest(), makeContext());
            assert.equal(postRes.status, 500);
            assertBaseSecurityHeaders(postRes, 'POST malformed limit', {
              expectRateLimitExpose: true,
            });

            const patchRes = await route.PATCH(
              makePatchRequest(),
              makeContext()
            );
            assert.equal(patchRes.status, 500);
            assertBaseSecurityHeaders(patchRes, 'PATCH malformed limit', {
              expectRateLimitExpose: true,
            });
          }
        );
      }

      const retryCases: ReadonlyArray<{
        readonly label: string;
        readonly retryAfterSeconds: unknown;
        readonly resetSeconds: unknown;
        readonly expectedRetryAfter: string;
      }> = [
        {
          label: 'fractional 0.2 -> 1',
          retryAfterSeconds: 0.2,
          resetSeconds: 0.2,
          expectedRetryAfter: '1',
        },
        {
          label: 'fractional 12.3 -> 13',
          retryAfterSeconds: 12.3,
          resetSeconds: 12.3,
          expectedRetryAfter: '13',
        },
        {
          label: 'oversized 999999 -> 86400',
          retryAfterSeconds: 999_999,
          resetSeconds: 999_999,
          expectedRetryAfter: '86400',
        },
        {
          label: 'zero falls back to window',
          retryAfterSeconds: 0,
          resetSeconds: 0,
          expectedRetryAfter: String(PLACE_CLAIM_CREATE_WINDOW_SECONDS),
        },
        {
          label: 'negative falls back to resetSeconds',
          retryAfterSeconds: -42,
          resetSeconds: 75,
          expectedRetryAfter: '75',
        },
        {
          label: 'NaN/Infinity falls back to window',
          retryAfterSeconds: Number.NaN,
          resetSeconds: Number.POSITIVE_INFINITY,
          expectedRetryAfter: String(PLACE_CLAIM_CREATE_WINDOW_SECONDS),
        },
        {
          label: 'string falls back to window',
          retryAfterSeconds: '30',
          resetSeconds: 'bad',
          expectedRetryAfter: String(PLACE_CLAIM_CREATE_WINDOW_SECONDS),
        },
      ];

      for (const tc of retryCases) {
        await withStubbedRouteDeps(
          {
            placeClaims: {
              authenticatePlaceClaimUser: async () => makeAuthOk(),
              checkPlaceClaimCreateRateLimit: () => ({
                allowed: false,
                limit: 10,
                remaining: 0,
                resetSeconds: tc.resetSeconds,
                retryAfterSeconds: tc.retryAfterSeconds,
              }),
              checkPlaceClaimVerifyRateLimit: () => ({
                allowed: false,
                limit: 15,
                remaining: 0,
                resetSeconds: tc.resetSeconds,
                retryAfterSeconds: tc.retryAfterSeconds,
              }),
            },
          },
          async (route) => {
            const post429 = await route.POST(makePostRequest(), makeContext());
            assert.equal(post429.status, 429, `POST ${tc.label}`);
            assert.equal(
              post429.headers.get('retry-after'),
              tc.expectedRetryAfter,
              `POST Retry-After (${tc.label})`
            );
            assertBaseSecurityHeaders(post429, `POST 429 (${tc.label})`, {
              expectRateLimitExpose: true,
            });

            const patch429 = await route.PATCH(
              makePatchRequest(),
              makeContext()
            );
            assert.equal(patch429.status, 429, `PATCH ${tc.label}`);
            assert.equal(
              patch429.headers.get('retry-after'),
              tc.expectedRetryAfter,
              `PATCH Retry-After (${tc.label})`
            );
            assertBaseSecurityHeaders(patch429, `PATCH 429 (${tc.label})`, {
              expectRateLimitExpose: true,
            });
          }
        );
      }
    });

    it('validates bodyResult, emailResult, created (POST) and result (PATCH) envelopes and clamps error .status', async () => {
      // Malformed bodyResult -> 500
      for (const badBodyResult of [
        null,
        [],
        Object.create({ tooLarge: false, value: {} }),
        { tooLarge: 'no', value: {} },
        { tooLarge: false },
        makeThrowingPropObject({ tooLarge: false }, 'value'),
      ]) {
        await withStubbedRouteDeps(
          {
            apiHandler: {
              readBoundedJsonBody: async () => badBodyResult,
            },
            placeClaims: {
              authenticatePlaceClaimUser: async () => makeAuthOk(),
            },
          },
          async (route) => {
            const res = await route.POST(makePostRequest(), makeContext());
            assert.equal(res.status, 500);
            assertBaseSecurityHeaders(res, 'POST malformed bodyResult', {
              expectRateLimitExpose: true,
            });
          }
        );
      }

      // Malformed emailResult -> 500
      for (const badEmail of [
        null,
        [],
        Object.create({ ok: true, email: 'a@b.vn', domain: 'b.vn' }),
        { ok: 'true', email: 'a@b.vn', domain: 'b.vn' },
        { ok: true, email: '', domain: 'b.vn' },
        { ok: true, email: 'a@b.vn', domain: 'b.vn\r\n' },
        makeThrowingPropObject({ ok: false }, 'error'),
      ]) {
        await withStubbedRouteDeps(
          {
            placeClaims: {
              authenticatePlaceClaimUser: async () => makeAuthOk(),
              normalizeBusinessEmail: () => badEmail,
            },
          },
          async (route) => {
            const res = await route.POST(makePostRequest(), makeContext());
            assert.equal(res.status, 500);
            assertBaseSecurityHeaders(res, 'POST malformed emailResult', {
              expectRateLimitExpose: true,
            });
          }
        );
      }

      // Clamped error statuses on created (POST) and result (PATCH)
      for (const rawStatus of [0, 199, 200, 302, 600, 999, Number.NaN, '500']) {
        await withStubbedRouteDeps(
          {
            placeClaims: {
              authenticatePlaceClaimUser: async () => makeAuthOk(),
              getPlaceClaimsAdminClient: () => makeStubClient(),
              resolvePlaceClaimTarget: async () => makeTargetOk(),
              createPendingPlaceClaim: async () => ({
                ok: false,
                status: rawStatus,
                code: 'CLAIM_ERR',
                error: 'Invalid status from helper',
              }),
              verifyOwnPendingDnsTxtClaim: async () => ({
                ok: false,
                status: rawStatus,
                code: 'VERIFY_ERR',
                error: 'Invalid status from helper',
              }),
            },
          },
          async (route) => {
            const postRes = await route.POST(makePostRequest(), makeContext());
            assert.equal(postRes.status, 500);
            assertBaseSecurityHeaders(postRes, 'POST clamped created status', {
              expectRateLimitExpose: true,
            });

            const patchRes = await route.PATCH(
              makePatchRequest(),
              makeContext()
            );
            assert.equal(patchRes.status, 500);
            assertBaseSecurityHeaders(patchRes, 'PATCH clamped result status', {
              expectRateLimitExpose: true,
            });
          }
        );
      }

      // Malformed created / result success envelopes fail closed with 500
      for (const badSuccess of [
        null,
        [],
        Object.create({ ok: true, claim: makeSampleClaim() }),
        { ok: true, claim: null },
        { ok: true, claim: new Date() },
        { ok: true, claim: { id: '' } },
        { ok: true, claim: { ...makeSampleClaim(), toJSON: () => ({}) } },
        {
          ok: true,
          claim: makeThrowingPropObject(makeSampleClaim(), 'status'),
        },
        {
          ok: true,
          claim: makeSampleClaim({
            metadata: makeThrowingPropObject({ a: 1 }, 'b'),
          }),
        },
        { ok: true, claim: makeSampleClaim(), dnsTxtRecord: 123 },
        {
          ok: true,
          claim: makeSampleClaim(),
          dnsTxtRecord: 'rate-verify=abc\r\n',
        },
      ]) {
        await withStubbedRouteDeps(
          {
            placeClaims: {
              authenticatePlaceClaimUser: async () => makeAuthOk(),
              getPlaceClaimsAdminClient: () => makeStubClient(),
              resolvePlaceClaimTarget: async () => makeTargetOk(),
              createPendingPlaceClaim: async () => badSuccess,
            },
          },
          async (route) => {
            const postRes = await route.POST(makePostRequest(), makeContext());
            assert.equal(postRes.status, 500);
            assertBaseSecurityHeaders(postRes, 'POST malformed created', {
              expectRateLimitExpose: true,
            });
          }
        );
      }

      for (const badVerify of [
        null,
        [],
        Object.create({ ok: true, claim: makeSampleClaim() }),
        { ok: true, claim: null },
        { ok: true, claim: { ...makeSampleClaim(), toJSON: () => ({}) } },
        {
          ok: true,
          claim: makeThrowingPropObject(makeSampleClaim(), 'business_email'),
        },
      ]) {
        await withStubbedRouteDeps(
          {
            placeClaims: {
              authenticatePlaceClaimUser: async () => makeAuthOk(),
              getPlaceClaimsAdminClient: () => makeStubClient(),
              verifyOwnPendingDnsTxtClaim: async () => badVerify,
            },
          },
          async (route) => {
            const patchRes = await route.PATCH(
              makePatchRequest(),
              makeContext()
            );
            assert.equal(patchRes.status, 500);
            assertBaseSecurityHeaders(patchRes, 'PATCH malformed result', {
              expectRateLimitExpose: true,
            });
          }
        );
      }

      // Strips verification_token_hash from created and verified claims if ever present
      await withStubbedRouteDeps(
        {
          placeClaims: {
            authenticatePlaceClaimUser: async () => makeAuthOk(),
            getPlaceClaimsAdminClient: () => makeStubClient(),
            resolvePlaceClaimTarget: async () => makeTargetOk(),
            createPendingPlaceClaim: async () => ({
              ok: true,
              claim: makeSampleClaim({
                verification_token_hash: 'secret-create-hash',
              }),
              dnsTxtRecord: 'rate-verify=token1234567890abcdef',
            }),
            verifyOwnPendingDnsTxtClaim: async () => ({
              ok: true,
              claim: makeSampleClaim({
                status: 'verified',
                verification_token_hash: 'secret-verify-hash',
              }),
            }),
          },
        },
        async (route) => {
          const postRes = await route.POST(makePostRequest(), makeContext());
          assert.equal(postRes.status, 201);
          const postJson = (await postRes.json()) as {
            data: { claim: Record<string, unknown>; dns_txt_record: string };
          };
          assert.equal('verification_token_hash' in postJson.data.claim, false);
          assert.equal(
            postJson.data.dns_txt_record,
            'rate-verify=token1234567890abcdef'
          );

          const patchRes = await route.PATCH(makePatchRequest(), makeContext());
          assert.equal(patchRes.status, 200);
          const patchJson = (await patchRes.json()) as {
            data: { claim: Record<string, unknown> };
          };
          assert.equal(
            'verification_token_hash' in patchJson.data.claim,
            false
          );
        }
      );

      // Non-object client returns fail closed with 500
      for (const badClient of ['bad-client', 123, []]) {
        await withStubbedRouteDeps(
          {
            placeClaims: {
              authenticatePlaceClaimUser: async () => makeAuthOk(),
              getPlaceClaimsReadClient: () => badClient,
              getPlaceClaimsAdminClient: () => badClient,
            },
          },
          async (route) => {
            const getRes = await route.GET(makeGetRequest(), makeContext());
            assert.equal(getRes.status, 500);
            const postRes = await route.POST(makePostRequest(), makeContext());
            assert.equal(postRes.status, 500);
            const patchRes = await route.PATCH(
              makePatchRequest(),
              makeContext()
            );
            assert.equal(patchRes.status, 500);
          }
        );
      }
    });
  });

  describe('4. POST JSON payload guards (non-plain objects, unsafe keys, throwing getters)', () => {
    it('rejects raw JSON payloads containing __proto__, constructor, or prototype with 400 INVALID_BODY', async () => {
      const unsafeJsonBodies = [
        '{"__proto__":{"polluted":true},"verification_method":"manual_docs","business_email":"owner@cafe.vn"}',
        '{"constructor":{"prototype":{"polluted":true}},"verification_method":"manual_docs","business_email":"owner@cafe.vn"}',
        '{"prototype":{"polluted":true},"verification_method":"manual_docs","business_email":"owner@cafe.vn"}',
      ];

      await withStubbedRouteDeps(
        {
          placeClaims: {
            authenticatePlaceClaimUser: async () => makeAuthOk(),
            getPlaceClaimsAdminClient: () => makeStubClient(),
          },
        },
        async (route) => {
          for (const rawJson of unsafeJsonBodies) {
            const res = await route.POST(
              makePostRequest(rawJson),
              makeContext()
            );
            assert.equal(res.status, 400);
            assertBaseSecurityHeaders(res, 'POST unsafe JSON key', {
              expectRateLimitExpose: true,
            });
            assert.deepEqual(await res.json(), {
              ok: false,
              error: 'Invalid request body',
              code: 'INVALID_BODY',
            });
          }
        }
      );
    });

    it('rejects non-plain payload objects and throwing/write-only getters on verification_method, business_email, and evidence_note with 400 INVALID_BODY', async () => {
      class CustomPayload {
        verification_method = 'manual_docs';
        business_email = 'owner@cafe.vn';
      }

      const validBase = {
        verification_method: 'manual_docs',
        business_email: 'owner@cafe.vn',
        evidence_note: 'Docs',
      };

      const writeOnlyNote: Record<string, unknown> = {
        verification_method: 'manual_docs',
        business_email: 'owner@cafe.vn',
      };
      Object.defineProperty(writeOnlyNote, 'evidence_note', {
        enumerable: true,
        set() {
          // write-only accessor
        },
      });

      const hostilePayloads: ReadonlyArray<{
        readonly label: string;
        readonly value: unknown;
      }> = [
        { label: 'null', value: null },
        { label: 'array', value: ['manual_docs'] },
        { label: 'Date', value: new Date() },
        { label: 'Map', value: new Map() },
        { label: 'RegExp', value: /claim/ },
        { label: 'custom class instance', value: new CustomPayload() },
        { label: 'custom prototype', value: Object.create(validBase) },
        { label: 'revoked Proxy', value: makeRevokedProxy() },
        {
          label: 'throwing verification_method getter',
          value: makeThrowingPropObject(validBase, 'verification_method'),
        },
        {
          label: 'throwing business_email getter',
          value: makeThrowingPropObject(validBase, 'business_email'),
        },
        {
          label: 'throwing evidence_note getter',
          value: makeThrowingPropObject(validBase, 'evidence_note'),
        },
        { label: 'write-only evidence_note setter', value: writeOnlyNote },
      ];

      for (const tc of hostilePayloads) {
        await withStubbedRouteDeps(
          {
            apiHandler: {
              readBoundedJsonBody: async () => ({
                tooLarge: false,
                value: tc.value,
              }),
            },
            placeClaims: {
              authenticatePlaceClaimUser: async () => makeAuthOk(),
              getPlaceClaimsAdminClient: () => makeStubClient(),
            },
          },
          async (route) => {
            const res = await route.POST(makePostRequest(), makeContext());
            assert.equal(res.status, 400, `POST payload (${tc.label}) -> 400`);
            assertBaseSecurityHeaders(res, `POST payload (${tc.label})`, {
              expectRateLimitExpose: true,
            });
            assert.deepEqual(await res.json(), {
              ok: false,
              error: 'Invalid request body',
              code: 'INVALID_BODY',
            });
          }
        );
      }

      // Null-prototype plain record remains valid
      const nullProtoPayload = Object.assign(Object.create(null), {
        verification_method: 'manual_docs',
        business_email: 'owner@cafe.vn',
        evidence_note: 'Null-proto note',
      });
      await withStubbedRouteDeps(
        {
          apiHandler: {
            readBoundedJsonBody: async () => ({
              tooLarge: false,
              value: nullProtoPayload,
            }),
          },
          placeClaims: {
            authenticatePlaceClaimUser: async () => makeAuthOk(),
            getPlaceClaimsAdminClient: () => makeStubClient(),
            resolvePlaceClaimTarget: async () => makeTargetOk(),
            createPendingPlaceClaim: async () => ({
              ok: true,
              claim: makeSampleClaim(),
            }),
          },
        },
        async (route) => {
          const res = await route.POST(makePostRequest(), makeContext());
          assert.equal(res.status, 201);
          assertBaseSecurityHeaders(res, 'POST null-proto valid payload', {
            expectRateLimitExpose: true,
          });
        }
      );
    });
  });

  describe('5. Contract preservation (fail-open GET, 503 outages, 403 origin, 413, 429, 200/201)', () => {
    it('preserves GET fail-open 200 when readClient is null or exact schema_unavailable (503) and 503 on transient outages', async () => {
      // readClient === null -> 200
      await withStubbedRouteDeps(
        {
          placeClaims: {
            getPlaceClaimsReadClient: () => null,
          },
        },
        async (route) => {
          const res = await route.GET(makeGetRequest(), makeContext());
          assert.equal(res.status, 200);
          assertBaseSecurityHeaders(res, 'GET readClient null');
          assert.deepEqual(await res.json(), {
            ok: true,
            data: {
              place_id: PLACE_ID,
              has_verified_owner: false,
              is_verified_owner: false,
              website_host: null,
              my_claim: null,
            },
          });
        }
      );

      // targetResult exact 503 schema_unavailable -> 200
      await withStubbedRouteDeps(
        {
          placeClaims: {
            getPlaceClaimsReadClient: () => makeStubClient(),
            resolvePlaceClaimTarget: async () => ({
              ok: false,
              status: 503,
              code: 'schema_unavailable',
              error: 'Schema not ready',
            }),
          },
        },
        async (route) => {
          const res = await route.GET(makeGetRequest(), makeContext());
          assert.equal(res.status, 200);
          assertBaseSecurityHeaders(res, 'GET target schema_unavailable');
        }
      );

      // statusResult exact 503 schema_unavailable -> 200 preserving website_host
      await withStubbedRouteDeps(
        {
          placeClaims: {
            getPlaceClaimsReadClient: () => makeStubClient(),
            getPlaceClaimsAdminClient: () => null,
            resolvePlaceClaimTarget: async () => makeTargetOk('cafe.vn'),
            tryAuthenticateOptionalPlaceClaimUser: async () => ({
              kind: 'anonymous',
            }),
            getPlaceClaimStatus: async () => ({
              ok: false,
              status: 503,
              code: 'schema_unavailable',
              error: 'Schema not ready',
            }),
          },
        },
        async (route) => {
          const res = await route.GET(makeGetRequest(), makeContext());
          assert.equal(res.status, 200);
          assertBaseSecurityHeaders(res, 'GET status schema_unavailable');
          const json = (await res.json()) as {
            ok: boolean;
            data: { website_host: string | null };
          };
          assert.equal(json.ok, true);
          assert.equal(json.data.website_host, 'cafe.vn');
        }
      );

      // Transient 503 QUERY_FAILED -> 503 (never fail-open)
      await withStubbedRouteDeps(
        {
          placeClaims: {
            getPlaceClaimsReadClient: () => makeStubClient(),
            resolvePlaceClaimTarget: async () => ({
              ok: false,
              status: 503,
              code: 'QUERY_FAILED',
              error: 'Transient upstream outage',
            }),
          },
        },
        async (route) => {
          const res = await route.GET(makeGetRequest(), makeContext());
          assert.equal(res.status, 503);
          assertBaseSecurityHeaders(res, 'GET transient 503');
          assert.deepEqual(await res.json(), {
            ok: false,
            error: 'Transient upstream outage',
            code: 'QUERY_FAILED',
          });
        }
      );
    });

    it('preserves 403 ORIGIN_NOT_ALLOWED on OPTIONS, POST, and PATCH with security headers', async () => {
      const evilHeaders = { origin: DISALLOWED_ORIGIN };
      const optRes = await placeClaimRoute.OPTIONS(
        makeOptionsRequest(evilHeaders)
      );
      assert.equal(optRes.status, 403);
      assertBaseSecurityHeaders(optRes, 'OPTIONS 403', {
        expectAllowOrigin: null,
      });

      const postRes = await placeClaimRoute.POST(
        makePostRequest(undefined, {
          ...evilHeaders,
          'content-type': 'application/json',
        }),
        makeContext()
      );
      assert.equal(postRes.status, 403);
      assertBaseSecurityHeaders(postRes, 'POST 403', {
        expectAllowOrigin: null,
        expectRateLimitExpose: true,
      });

      const patchRes = await placeClaimRoute.PATCH(
        makePatchRequest(evilHeaders),
        makeContext()
      );
      assert.equal(patchRes.status, 403);
      assertBaseSecurityHeaders(patchRes, 'PATCH 403', {
        expectAllowOrigin: null,
        expectRateLimitExpose: true,
      });
    });
  });
});
