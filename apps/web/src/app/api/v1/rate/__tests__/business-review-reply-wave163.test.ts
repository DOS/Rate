import assert from 'node:assert/strict';
import Module from 'node:module';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { NextRequest } from 'next/server';
import {
  checkBusinessReviewReplyRateLimit,
  resetBusinessesRateLimitersForTests,
  resetBusinessesTestOverrides,
  type BusinessesClient,
} from '@/server/rate/businesses';
import type { AuthenticatedRateRequest } from '@/server/rate/request-auth';
import * as reviewReplyRoute from '../business/reviews/[reviewId]/reply/route';

const USER_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaa5570';
const REVIEW_ID = '11111111-1111-4111-8111-111111115570';
const BUSINESS_ID = '22222222-2222-4222-8222-222222225570';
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

function makeSampleReview(
  overrides: Record<string, unknown> = {}
): Record<string, unknown> {
  return {
    id: REVIEW_ID,
    seller_reply: 'Thank you for your detailed review!',
    seller_reply_at: '2026-12-27T06:00:00.000Z',
    ...overrides,
  };
}

function makePostRequest(
  body: string | null = JSON.stringify({
    business_id: BUSINESS_ID,
    seller_reply: 'Thank you for your feedback!',
  }),
  headers: Record<string, string> = {
    origin: ALLOWED_ORIGIN,
    'content-type': 'application/json',
  }
): NextRequest {
  return new NextRequest(
    `https://rate.vn/api/v1/rate/business/reviews/${REVIEW_ID}/reply`,
    {
      method: 'POST',
      headers,
      ...(body !== null ? { body } : {}),
    }
  );
}

function makeContext(reviewId: string = REVIEW_ID): {
  params: Promise<{ reviewId: string }>;
} {
  return { params: Promise.resolve({ reviewId }) };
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
    assert.equal(
      response.headers.get('access-control-expose-headers'),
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
  fn: (route: typeof reviewReplyRoute) => Promise<void>
): Promise<void> {
  const routePath =
    require.resolve('../business/reviews/[reviewId]/reply/route');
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
      require('../business/reviews/[reviewId]/reply/route') as typeof reviewReplyRoute;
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

describe('Wave 163: /api/v1/rate/business/reviews/[reviewId]/reply hardening (DOS/Rate#5570)', () => {
  it('exports ONLY OPTIONS and POST handlers', () => {
    assert.deepEqual(Object.keys(reviewReplyRoute).sort(), ['OPTIONS', 'POST']);
  });

  describe('1. CORS header sanitization, forbidden overrides, and Retry-After exposure', () => {
    it('rejects disallowed Origin on OPTIONS and POST with 403 before auth or DB access', async () => {
      let authCalled = false;
      let replyCalled = false;

      await withStubbedRouteDeps(
        {
          businesses: {
            authenticateBusinessUser: async () => {
              authCalled = true;
              return makeAuthOk();
            },
            getBusinessesAdminClient: () => DUMMY_ADMIN_CLIENT,
            replyToBusinessReview: async () => {
              replyCalled = true;
              return { ok: true, review: makeSampleReview() };
            },
          },
        },
        async (route) => {
          const optRes = await route.OPTIONS(
            new NextRequest(
              `https://rate.vn/api/v1/rate/business/reviews/${REVIEW_ID}/reply`,
              { method: 'OPTIONS', headers: { origin: DISALLOWED_ORIGIN } }
            )
          );
          assert.equal(optRes.status, 403);
          assertSecurityHeaders(optRes, 'OPTIONS disallowed origin');
          assert.equal(optRes.headers.get('access-control-allow-origin'), null);
          assert.equal(
            optRes.headers.get('access-control-allow-credentials'),
            null
          );
          assert.deepEqual(await optRes.json(), {
            ok: false,
            error: 'Origin not allowed',
            code: 'ORIGIN_NOT_ALLOWED',
          });

          const postRes = await route.POST(
            makePostRequest(undefined, {
              origin: DISALLOWED_ORIGIN,
              'content-type': 'application/json',
            }),
            makeContext()
          );
          assert.equal(postRes.status, 403);
          assertSecurityHeaders(postRes, 'POST disallowed origin', {
            expectMutationExpose: true,
          });
          assert.equal(
            postRes.headers.get('access-control-allow-origin'),
            null
          );
          assert.equal(postRes.headers.get('ratelimit-policy'), '30;w=600');
          assert.deepEqual(await postRes.json(), {
            ok: false,
            error: 'Origin not allowed',
            code: 'ORIGIN_NOT_ALLOWED',
          });
        }
      );

      assert.equal(authCalled, false);
      assert.equal(replyCalled, false);
    });

    it('preserves null-origin calls and exposes Retry-After across 200, 400, 413, 429, and 503', async () => {
      await withStubbedRouteDeps(
        {
          businesses: {
            authenticateBusinessUser: async () => makeAuthOk(),
            getBusinessesAdminClient: () => DUMMY_ADMIN_CLIENT,
            replyToBusinessReview: async () => ({
              ok: true,
              review: makeSampleReview(),
            }),
          },
        },
        async (route) => {
          const optRes = await route.OPTIONS(
            new NextRequest(
              `https://rate.vn/api/v1/rate/business/reviews/${REVIEW_ID}/reply`,
              { method: 'OPTIONS', headers: { origin: ALLOWED_ORIGIN } }
            )
          );
          assert.equal(optRes.status, 204);
          assertSecurityHeaders(optRes, 'OPTIONS allowed origin');
          assert.equal(
            optRes.headers.get('access-control-allow-origin'),
            ALLOWED_ORIGIN
          );

          const okRes = await route.POST(
            makePostRequest(undefined, { 'content-type': 'application/json' }),
            makeContext()
          );
          assert.equal(okRes.status, 200);
          assertSecurityHeaders(okRes, 'POST null origin 200', {
            expectMutationExpose: true,
          });
          assert.equal(okRes.headers.get('access-control-allow-origin'), null);
          assert.equal(okRes.headers.get('ratelimit-limit'), '30');
          assert.equal(okRes.headers.get('ratelimit-policy'), '30;w=600');
          assert.deepEqual(await okRes.json(), {
            ok: true,
            data: { review: makeSampleReview() },
          });

          const tooLargeRes = await route.POST(
            makePostRequest(
              JSON.stringify({ seller_reply: 'x'.repeat(13_000) }),
              {
                origin: ALLOWED_ORIGIN,
                'content-type': 'application/json',
                'content-length': '15000',
              }
            ),
            makeContext()
          );
          assert.equal(tooLargeRes.status, 413);
          assertSecurityHeaders(tooLargeRes, 'POST 413', {
            expectMutationExpose: true,
          });
        }
      );

      // 429 rate limited
      await withStubbedRouteDeps(
        {
          businesses: {
            authenticateBusinessUser: async () => makeAuthOk(),
            checkBusinessReviewReplyRateLimit: () => ({
              allowed: false,
              limit: 30,
              remaining: 0,
              resetSeconds: 42,
              retryAfterSeconds: 42,
              windowSeconds: 600,
            }),
          },
        },
        async (route) => {
          const res429 = await route.POST(makePostRequest(), makeContext());
          assert.equal(res429.status, 429);
          assert.equal(res429.headers.get('retry-after'), '42');
          assert.equal(res429.headers.get('ratelimit-limit'), '30');
          assert.equal(res429.headers.get('ratelimit-remaining'), '0');
          assert.equal(res429.headers.get('ratelimit-reset'), '42');
          assert.equal(res429.headers.get('ratelimit-policy'), '30;w=600');
          assertSecurityHeaders(res429, 'POST 429', {
            expectMutationExpose: true,
          });
        }
      );

      // Real helper returns windowSeconds matching the 30;w=600 policy
      const helperResult = checkBusinessReviewReplyRateLimit(USER_ID);
      assert.equal(helperResult.limit, 30);
      assert.equal(helperResult.windowSeconds, 600);

      // 503 schema unavailable
      await withStubbedRouteDeps(
        {
          businesses: {
            authenticateBusinessUser: async () => makeAuthOk(),
            getBusinessesAdminClient: () => null,
          },
        },
        async (route) => {
          const res503 = await route.POST(makePostRequest(), makeContext());
          assert.equal(res503.status, 503);
          assertSecurityHeaders(res503, 'POST 503', {
            expectMutationExpose: true,
          });
          assert.deepEqual(await res503.json(), {
            ok: false,
            error: 'Business review reply service is not configured yet.',
            code: 'schema_unavailable',
          });
        }
      );
    });

    it('filters invalid header names, CRLF/non-ASCII/lone-surrogate/overlong values, wildcard/mismatched origin, and forbidden overrides', async () => {
      const hostileCorsHeaders: Record<string, unknown> = {
        'Access-Control-Allow-Origin': '*',
        'Access-Control-Allow-Methods': 'POST, OPTIONS',
        'Access-Control-Expose-Headers': 'X-Only-This',
        'Cache-Control': 'public, max-age=86400',
        Vary: 'Accept-Encoding',
        'X-Content-Type-Options': 'invalid',
        'Set-Cookie': 'sid=injected; Path=/',
        'Content-Type': 'text/html',
        'Content-Length': '999',
        'Transfer-Encoding': 'chunked',
        Location: 'https://evil.example',
        'Bad Header': 'nope',
        'X-Colon:Bad': 'nope',
        [`X-${'a'.repeat(140)}`]: 'overlong-name',
        'X-Bad-CRLF': 'ok\r\nX-Injected: true',
        'X-Bad-NonAscii': 'caf\u00E9',
        'X-Bad-Surrogate': 'abc\uD800def',
        'X-Bad-Overlong': 'v'.repeat(600),
        'X-Safe-Custom': 'clean-header',
      };
      Object.defineProperty(hostileCorsHeaders, 'X-Throwing-Header', {
        enumerable: true,
        get() {
          throw new Error('header getter boom');
        },
      });

      await withStubbedRouteDeps(
        {
          businesses: {
            buildBusinessApiResponseHeaders: () => ({
              origin: ALLOWED_ORIGIN,
              originAllowed: true,
              headers: hostileCorsHeaders,
            }),
            authenticateBusinessUser: async () => makeAuthOk(),
            getBusinessesAdminClient: () => DUMMY_ADMIN_CLIENT,
            replyToBusinessReview: async () => ({
              ok: true,
              review: makeSampleReview(),
            }),
          },
        },
        async (route) => {
          const res = await route.POST(makePostRequest(), makeContext());
          assert.equal(res.status, 200);
          assertSecurityHeaders(res, 'POST sanitized CORS headers', {
            expectMutationExpose: true,
          });
          assert.equal(res.headers.get('access-control-allow-origin'), null);
          assert.equal(res.headers.get('set-cookie'), null);
          assert.equal(res.headers.get('location'), null);
          assert.equal(res.headers.get('x-bad-crlf'), null);
          assert.equal(res.headers.get('x-bad-nonascii'), null);
          assert.equal(res.headers.get('x-bad-surrogate'), null);
          assert.equal(res.headers.get('x-bad-overlong'), null);
          assert.equal(res.headers.get('x-throwing-header'), null);
          assert.equal(res.headers.get('x-safe-custom'), 'clean-header');
          assert.ok(
            (res.headers.get('content-type') ?? '').includes('application/json')
          );
        }
      );

      // Mismatched origin echo stripped even when originAllowed is true
      await withStubbedRouteDeps(
        {
          businesses: {
            buildBusinessApiResponseHeaders: () => ({
              origin: ALLOWED_ORIGIN,
              originAllowed: true,
              headers: {
                'Access-Control-Allow-Origin': DISALLOWED_ORIGIN,
                'Access-Control-Allow-Credentials': 'true',
              },
            }),
            authenticateBusinessUser: async () => makeAuthOk(),
            getBusinessesAdminClient: () => DUMMY_ADMIN_CLIENT,
            replyToBusinessReview: async () => ({
              ok: true,
              review: makeSampleReview(),
            }),
          },
        },
        async (route) => {
          const res = await route.POST(makePostRequest(), makeContext());
          assert.equal(res.status, 200);
          assert.equal(res.headers.get('access-control-allow-origin'), null);
        }
      );

      // Credentials header stripped when origin is null
      await withStubbedRouteDeps(
        {
          businesses: {
            buildBusinessApiResponseHeaders: () => ({
              origin: null,
              originAllowed: true,
              headers: {
                'Access-Control-Allow-Origin': ALLOWED_ORIGIN,
                'Access-Control-Allow-Credentials': 'true',
              },
            }),
          },
        },
        async (route) => {
          const res = await route.OPTIONS(
            new NextRequest(
              `https://rate.vn/api/v1/rate/business/reviews/${REVIEW_ID}/reply`,
              { method: 'OPTIONS' }
            )
          );
          assert.equal(res.status, 204);
          assertSecurityHeaders(res, 'OPTIONS null origin strips ACAO/ACAC');
          assert.equal(res.headers.get('access-control-allow-origin'), null);
          assert.equal(
            res.headers.get('access-control-allow-credentials'),
            null
          );
        }
      );
    });

    it('fails closed with sanitized 500 when buildBusinessApiResponseHeaders returns a malformed envelope', async () => {
      const revoked = Proxy.revocable(
        { origin: ALLOWED_ORIGIN, originAllowed: true, headers: {} },
        {}
      );
      revoked.revoke();

      const protoEnvelope = JSON.parse(
        '{"__proto__":{"polluted":true},"origin":null,"originAllowed":true,"headers":{}}'
      ) as Record<string, unknown>;

      const badEnvelopes: unknown[] = [
        null,
        'invalid',
        revoked.proxy,
        protoEnvelope,
        { origin: 123, originAllowed: true, headers: {} },
        { origin: ALLOWED_ORIGIN, originAllowed: 'yes', headers: {} },
        { origin: ALLOWED_ORIGIN, originAllowed: true, headers: null },
        Object.defineProperty({ originAllowed: true, headers: {} }, 'origin', {
          enumerable: true,
          get() {
            throw new Error('cors origin getter leak-5570');
          },
        }),
      ];

      for (const badEnvelope of badEnvelopes) {
        await withStubbedRouteDeps(
          {
            businesses: {
              buildBusinessApiResponseHeaders: () => badEnvelope,
            },
          },
          async (route) => {
            const optRes = await route.OPTIONS(
              new NextRequest(
                `https://rate.vn/api/v1/rate/business/reviews/${REVIEW_ID}/reply`,
                { method: 'OPTIONS' }
              )
            );
            assert.equal(optRes.status, 500);
            assertSecurityHeaders(optRes, 'OPTIONS malformed CORS');
            const optText = await optRes.text();
            assert.equal(optText.includes('leak-5570'), false);
            assert.deepEqual(JSON.parse(optText), {
              ok: false,
              error: 'Internal server error',
              code: 'INTERNAL_ERROR',
            });

            const postRes = await route.POST(makePostRequest(), makeContext());
            assert.equal(postRes.status, 500);
            assertSecurityHeaders(postRes, 'POST malformed CORS');
            assert.deepEqual(await postRes.json(), {
              ok: false,
              error: 'Internal server error',
              code: 'INTERNAL_ERROR',
            });
          }
        );
      }
    });
  });

  describe('2. resolveReviewIdParam hardening', () => {
    it('rejects revoked Proxies, non-plain records, throwing getters, control chars, lone surrogates, and overlong reviewId with 400', async () => {
      let authCalled = false;

      const revokedContext = Proxy.revocable(
        { params: Promise.resolve({ reviewId: REVIEW_ID }) },
        {}
      );
      revokedContext.revoke();

      const revokedParams = Proxy.revocable({ reviewId: REVIEW_ID }, {});
      revokedParams.revoke();

      class ParamClass {
        reviewId = REVIEW_ID;
      }

      const throwingReviewIdParams: Record<string, unknown> = {};
      Object.defineProperty(throwingReviewIdParams, 'reviewId', {
        enumerable: true,
        get() {
          throw new Error('reviewId getter secret-5570');
        },
      });

      const writeOnlyParams: Record<string, unknown> = {};
      Object.defineProperty(writeOnlyParams, 'reviewId', {
        enumerable: true,
        set() {
          // write-only
        },
      });

      const throwingContextParams: Record<string, unknown> = {};
      Object.defineProperty(throwingContextParams, 'params', {
        enumerable: true,
        get() {
          throw new Error('context params getter secret-5570');
        },
      });

      const protoParams = JSON.parse(
        `{"__proto__":{"polluted":true},"reviewId":"${REVIEW_ID}"}`
      ) as Record<string, unknown>;

      const badContexts: unknown[] = [
        undefined,
        null,
        'not-an-object',
        [],
        revokedContext.proxy,
        throwingContextParams,
        { params: null },
        { params: Promise.resolve(revokedParams.proxy) },
        { params: Promise.resolve(new ParamClass()) },
        { params: Promise.resolve(new Map([['reviewId', REVIEW_ID]])) },
        { params: Promise.resolve(Object.create({ reviewId: REVIEW_ID })) },
        { params: Promise.resolve(protoParams) },
        { params: Promise.resolve(throwingReviewIdParams) },
        { params: Promise.resolve(writeOnlyParams) },
        { params: Promise.resolve({ reviewId: `\n${REVIEW_ID}\r` }) },
        { params: Promise.resolve({ reviewId: `${REVIEW_ID}\u0000` }) },
        { params: Promise.resolve({ reviewId: `${REVIEW_ID}\t` }) },
        { params: Promise.resolve({ reviewId: `\uD800${REVIEW_ID}` }) },
        { params: Promise.resolve({ reviewId: `${REVIEW_ID}\uDC00` }) },
        {
          params: Promise.resolve({
            reviewId: `${' '.repeat(40)}${REVIEW_ID}`,
          }),
        },
        { params: Promise.resolve({ reviewId: 12345 }) },
        { params: Promise.resolve({ reviewId: 'not-a-uuid' }) },
      ];

      await withStubbedRouteDeps(
        {
          businesses: {
            authenticateBusinessUser: async () => {
              authCalled = true;
              return makeAuthOk();
            },
          },
        },
        async (route) => {
          for (const badCtx of badContexts) {
            const res = await route.POST(
              makePostRequest(),
              badCtx as { params: Promise<{ reviewId: string }> }
            );
            assert.equal(res.status, 400);
            assertSecurityHeaders(res, 'POST bad reviewId context', {
              expectMutationExpose: true,
            });
            const text = await res.text();
            assert.equal(text.includes('secret-5570'), false);
            assert.deepEqual(JSON.parse(text), {
              ok: false,
              error: 'Invalid reviewId.',
              code: 'INVALID_REVIEW_ID',
            });
          }
        }
      );

      assert.equal(authCalled, false);
    });

    it('accepts valid UUID with benign surrounding spaces', async () => {
      let receivedReviewId = '';

      await withStubbedRouteDeps(
        {
          businesses: {
            authenticateBusinessUser: async () => makeAuthOk(),
            getBusinessesAdminClient: () => DUMMY_ADMIN_CLIENT,
            replyToBusinessReview: async (
              _client: unknown,
              _userId: string,
              reviewId: string
            ) => {
              receivedReviewId = reviewId;
              return { ok: true, review: makeSampleReview() };
            },
          },
        },
        async (route) => {
          const res = await route.POST(
            makePostRequest(),
            makeContext(`  ${REVIEW_ID}  `)
          );
          assert.equal(res.status, 200);
          assert.equal(receivedReviewId, REVIEW_ID);
        }
      );
    });
  });

  describe('3. Auth/rate-limit envelope validation and ensurePrivateNoStore safety', () => {
    it('fails closed with 500 on malformed auth envelopes', async () => {
      const revokedAuth = Proxy.revocable(makeAuthOk(), {});
      revokedAuth.revoke();

      const protoAuth = JSON.parse(
        `{"__proto__":{"x":1},"ok":true,"userId":"${USER_ID}"}`
      ) as Record<string, unknown>;

      const badAuthEnvelopes: unknown[] = [
        null,
        'nope',
        revokedAuth.proxy,
        protoAuth,
        { ok: 'true', userId: USER_ID },
        { ok: true, userId: '' },
        { ok: true, userId: '   ' },
        { ok: true, userId: 'bad\nuser' },
        { ok: true, userId: 'bad\uD800user' },
        { ok: true, userId: 'u'.repeat(200) },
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
            throw new Error('auth getter boom');
          },
        }),
      ];

      for (const badAuth of badAuthEnvelopes) {
        await withStubbedRouteDeps(
          {
            businesses: {
              authenticateBusinessUser: async () => badAuth,
            },
          },
          async (route) => {
            const res = await route.POST(makePostRequest(), makeContext());
            assert.equal(res.status, 500);
            assertSecurityHeaders(res, 'POST malformed auth', {
              expectMutationExpose: true,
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

    it('makes ensurePrivateNoStore safe against immutable/throwing response headers while enforcing security headers', async () => {
      // Scenario A: immutable headers.set throws, cloning succeeds and enforces security headers
      const immutableResponse = new Response(
        JSON.stringify({
          ok: false,
          error: 'Unauthorized',
          code: 'UNAUTHORIZED',
        }),
        {
          status: 401,
          headers: {
            'content-type': 'application/json',
            'cache-control': 'public, max-age=3600',
            vary: 'Accept-Encoding',
            'access-control-allow-origin': '*',
          },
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
          const res = await route.POST(makePostRequest(), makeContext());
          assert.equal(res.status, 401);
          assertSecurityHeaders(res, 'POST immutable auth headers', {
            expectMutationExpose: true,
          });
          assert.equal(res.headers.get('access-control-allow-origin'), null);
        }
      );

      // Scenario B: headers getter itself throws on both direct set and clone -> falls back to 500
      const brokenHeadersResponse = new Response(null, { status: 401 });
      Object.defineProperty(brokenHeadersResponse, 'headers', {
        get() {
          throw new Error('headers getter exploded');
        },
      });

      await withStubbedRouteDeps(
        {
          businesses: {
            authenticateBusinessUser: async () => ({
              ok: false,
              response: brokenHeadersResponse,
            }),
          },
        },
        async (route) => {
          const res = await route.POST(makePostRequest(), makeContext());
          assert.equal(res.status, 500);
          assertSecurityHeaders(res, 'POST broken auth headers fallback', {
            expectMutationExpose: true,
          });
          assert.deepEqual(await res.json(), {
            ok: false,
            error: 'Internal server error',
            code: 'INTERNAL_ERROR',
          });
        }
      );

      // Scenario C: non-Response or 200 Response from rateLimitExceededResponse -> fails closed 500
      await withStubbedRouteDeps(
        {
          businesses: {
            authenticateBusinessUser: async () => makeAuthOk(),
            checkBusinessReviewReplyRateLimit: () => ({
              allowed: false,
              limit: 30,
              remaining: 0,
              resetSeconds: 30,
              retryAfterSeconds: 30,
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
          assertSecurityHeaders(res, 'POST bad 429 helper status', {
            expectMutationExpose: true,
          });
        }
      );
    });

    it('fails closed on malformed limit envelopes and clamps retryAfterSeconds, limit, remaining, and resetAt', async () => {
      const badLimits: unknown[] = [
        null,
        'invalid',
        { allowed: 'yes' },
        JSON.parse('{"__proto__":{"x":1},"allowed":true}'),
        Object.defineProperty({ allowed: true }, 'retryAfterSeconds', {
          enumerable: true,
          get() {
            throw new Error('retryAfterSeconds getter boom');
          },
        }),
        Object.defineProperty({ allowed: true }, 'resetAt', {
          enumerable: true,
          get() {
            throw new Error('resetAt getter boom');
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
              checkBusinessReviewReplyRateLimit: () => badLimit,
            },
          },
          async (route) => {
            const res = await route.POST(makePostRequest(), makeContext());
            assert.equal(res.status, 500);
            assertSecurityHeaders(res, 'POST malformed limit', {
              expectMutationExpose: true,
            });
          }
        );
      }

      // Clamps Infinity/excess/NaN/negative values cleanly
      await withStubbedRouteDeps(
        {
          businesses: {
            authenticateBusinessUser: async () => makeAuthOk(),
            checkBusinessReviewReplyRateLimit: () => ({
              allowed: false,
              limit: Number.NaN,
              remaining: -12,
              resetSeconds: 999_999,
              retryAfterSeconds: Number.POSITIVE_INFINITY,
              windowSeconds: 999_999,
            }),
          },
        },
        async (route) => {
          const res = await route.POST(makePostRequest(), makeContext());
          assert.equal(res.status, 429);
          assert.equal(res.headers.get('ratelimit-limit'), '30');
          assert.equal(res.headers.get('ratelimit-remaining'), '0');
          assert.equal(res.headers.get('ratelimit-policy'), '30;w=86400');
          assert.equal(res.headers.get('retry-after'), '86400');
          assertSecurityHeaders(res, 'POST clamped upper 429', {
            expectMutationExpose: true,
          });
        }
      );

      // Derives bounded reset from future resetAt when resetSeconds is missing
      await withStubbedRouteDeps(
        {
          businesses: {
            authenticateBusinessUser: async () => makeAuthOk(),
            checkBusinessReviewReplyRateLimit: () => ({
              allowed: false,
              limit: 30,
              remaining: 0,
              resetAt: Date.now() + 90_000,
            }),
          },
        },
        async (route) => {
          const res = await route.POST(makePostRequest(), makeContext());
          assert.equal(res.status, 429);
          const retryAfter = Number(res.headers.get('retry-after'));
          assert.ok(
            Number.isSafeInteger(retryAfter) &&
              retryAfter >= 85 &&
              retryAfter <= 95,
            `expected retry-after near 90s from resetAt, got ${retryAfter}`
          );
          assert.equal(res.headers.get('ratelimit-policy'), '30;w=600');
          assertSecurityHeaders(res, 'POST resetAt-derived 429', {
            expectMutationExpose: true,
          });
        }
      );

      // Clamps fractional/non-positive values on lower bound
      await withStubbedRouteDeps(
        {
          businesses: {
            authenticateBusinessUser: async () => makeAuthOk(),
            checkBusinessReviewReplyRateLimit: () => ({
              allowed: false,
              limit: 30,
              remaining: 0,
              resetSeconds: 0.25,
              retryAfterSeconds: -5,
              windowSeconds: -5,
            }),
          },
        },
        async (route) => {
          const res = await route.POST(makePostRequest(), makeContext());
          assert.equal(res.status, 429);
          assert.equal(res.headers.get('retry-after'), '1');
          assert.equal(res.headers.get('ratelimit-reset'), '1');
          assert.equal(res.headers.get('ratelimit-policy'), '30;w=600');
          assertSecurityHeaders(res, 'POST clamped lower 429', {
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
            checkBusinessReviewReplyRateLimit: () => ({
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
            const res = await route.POST(makePostRequest(), makeContext());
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
  });

  describe('4. Body envelope & prototype-safe business_id / seller_reply parsing', () => {
    it('fails closed with 500 on malformed readBoundedJsonBody envelopes', async () => {
      const revokedBody = Proxy.revocable({ tooLarge: false, value: {} }, {});
      revokedBody.revoke();

      const badBodyResults: unknown[] = [
        null,
        'invalid',
        revokedBody.proxy,
        { tooLarge: 'false', value: {} },
        JSON.parse('{"__proto__":{"x":1},"tooLarge":false,"value":{}}'),
        Object.defineProperty({ tooLarge: false }, 'value', {
          enumerable: true,
          get() {
            throw new Error('bodyResult value getter boom');
          },
        }),
      ];

      for (const badBodyResult of badBodyResults) {
        await withStubbedRouteDeps(
          {
            businesses: {
              authenticateBusinessUser: async () => makeAuthOk(),
            },
            apiHandler: {
              readBoundedJsonBody: async () => badBodyResult,
            },
          },
          async (route) => {
            const res = await route.POST(makePostRequest(), makeContext());
            assert.equal(res.status, 500);
            assertSecurityHeaders(res, 'POST malformed bodyResult', {
              expectMutationExpose: true,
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

    it('rejects non-plain objects, own __proto__/constructor/prototype keys, and throwing getters with 400 INVALID_BODY', async () => {
      let replyCalled = false;

      class CustomReplyPayload {
        business_id = BUSINESS_ID;
        seller_reply = 'Class reply body';
      }

      const revokedPayload = Proxy.revocable(
        { business_id: BUSINESS_ID, seller_reply: 'Revoked' },
        {}
      );
      revokedPayload.revoke();

      const throwingBusinessId: Record<string, unknown> = {
        seller_reply: 'Valid reply text',
      };
      Object.defineProperty(throwingBusinessId, 'business_id', {
        enumerable: true,
        get() {
          throw new Error('business_id getter secret-body-5570');
        },
      });

      const throwingSellerReply: Record<string, unknown> = {
        business_id: BUSINESS_ID,
      };
      Object.defineProperty(throwingSellerReply, 'seller_reply', {
        enumerable: true,
        get() {
          throw new Error('seller_reply getter secret-body-5570');
        },
      });

      const writeOnlyReply: Record<string, unknown> = {
        business_id: BUSINESS_ID,
      };
      Object.defineProperty(writeOnlyReply, 'seller_reply', {
        enumerable: true,
        set() {
          // write-only
        },
      });

      const protoPayload = JSON.parse(
        `{"__proto__":{"polluted":true},"business_id":"${BUSINESS_ID}","seller_reply":"Hi"}`
      ) as Record<string, unknown>;

      const badPayloads: unknown[] = [
        null,
        undefined,
        'string-body',
        42,
        ['array'],
        new CustomReplyPayload(),
        new Map(),
        Object.create({
          business_id: BUSINESS_ID,
          seller_reply: 'Inherited reply',
        }),
        revokedPayload.proxy,
        protoPayload,
        { constructor: {}, seller_reply: 'Hi' },
        { prototype: {}, seller_reply: 'Hi' },
        throwingBusinessId,
        throwingSellerReply,
        writeOnlyReply,
      ];

      for (const badPayload of badPayloads) {
        resetBusinessesRateLimitersForTests();
        await withStubbedRouteDeps(
          {
            businesses: {
              authenticateBusinessUser: async () => makeAuthOk(),
              getBusinessesAdminClient: () => DUMMY_ADMIN_CLIENT,
              replyToBusinessReview: async () => {
                replyCalled = true;
                return { ok: true, review: makeSampleReview() };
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
            const res = await route.POST(makePostRequest('{}'), makeContext());
            assert.equal(res.status, 400);
            assertSecurityHeaders(res, 'POST invalid body payload', {
              expectMutationExpose: true,
            });
            const text = await res.text();
            assert.equal(text.includes('secret-body-5570'), false);
            assert.deepEqual(JSON.parse(text), {
              ok: false,
              error: 'Invalid request body',
              code: 'INVALID_BODY',
            });
          }
        );
      }

      assert.equal(replyCalled, false);
    });

    it('never reads polluted Object.prototype business_id or seller_reply properties', async () => {
      const proto = Object.prototype as Record<string, unknown>;
      let capturedInput: Record<string, unknown> | null = null;

      await withStubbedRouteDeps(
        {
          businesses: {
            authenticateBusinessUser: async () => makeAuthOk(),
            getBusinessesAdminClient: () => DUMMY_ADMIN_CLIENT,
            replyToBusinessReview: async (
              _client: unknown,
              _userId: string,
              _reviewId: string,
              input: Record<string, unknown>
            ) => {
              capturedInput = {
                business_id: input.business_id,
                seller_reply: input.seller_reply,
              };
              return {
                ok: false,
                status: 400,
                code: 'INVALID_SELLER_REPLY',
                error: 'seller_reply is required.',
              };
            },
          },
        },
        async (route) => {
          proto.business_id = BUSINESS_ID;
          proto.seller_reply = 'Polluted seller reply';
          try {
            const res = await route.POST(makePostRequest('{}'), makeContext());
            assert.equal(res.status, 400);
          } finally {
            delete proto.business_id;
            delete proto.seller_reply;
          }
        }
      );

      assert.deepEqual(capturedInput, {
        business_id: undefined,
        seller_reply: undefined,
      });
    });
  });

  describe('5. replyToBusinessReview envelope validation and log.error shielding', () => {
    it('clamps out-of-range service error statuses to 500, sanitizes error/code, and preserves valid 400..599 statuses', async () => {
      const adversarialErrors: unknown[] = [
        {
          ok: false,
          status: 200,
          code: 'BAD\r\nCODE',
          error: 'err\uD800\nmessage',
        },
        { ok: false, status: 302, code: 'bad code!', error: '   ' },
        { ok: false, status: 399, code: 'TOO_LOW', error: 'Low status' },
        { ok: false, status: 600, code: 'TOO_HIGH', error: 'High status' },
        { ok: false, status: 999, code: 'OVERFLOW', error: 'Overflow' },
        { ok: false, status: Number.NaN, code: 'NAN_STATUS', error: 'NaN' },
        { ok: false, status: -0, code: 'NEG_ZERO', error: 'Neg zero' },
        { ok: false, status: 404.5, code: 'FLOAT_STATUS', error: 'Float' },
        { ok: false, status: '403', code: 'STR_STATUS', error: 'String' },
        Object.defineProperty({ ok: false }, 'status', {
          enumerable: true,
          get() {
            throw new Error('status getter boom');
          },
        }),
      ];

      for (const errResult of adversarialErrors) {
        resetBusinessesRateLimitersForTests();
        await withStubbedRouteDeps(
          {
            businesses: {
              authenticateBusinessUser: async () => makeAuthOk(),
              getBusinessesAdminClient: () => DUMMY_ADMIN_CLIENT,
              replyToBusinessReview: async () => errResult,
            },
          },
          async (route) => {
            const res = await route.POST(makePostRequest(), makeContext());
            assert.equal(res.status, 500);
            assertSecurityHeaders(res, 'POST clamped service error', {
              expectMutationExpose: true,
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
        );
      }

      // Preserves valid 400..599 service error
      await withStubbedRouteDeps(
        {
          businesses: {
            authenticateBusinessUser: async () => makeAuthOk(),
            getBusinessesAdminClient: () => DUMMY_ADMIN_CLIENT,
            replyToBusinessReview: async () => ({
              ok: false,
              status: 403,
              code: 'BUSINESS_NOT_VERIFIED',
              error: 'Only verified businesses can reply.',
            }),
          },
        },
        async (route) => {
          const res = await route.POST(makePostRequest(), makeContext());
          assert.equal(res.status, 403);
          assertSecurityHeaders(res, 'POST preserved 403', {
            expectMutationExpose: true,
          });
          assert.deepEqual(await res.json(), {
            ok: false,
            error: 'Only verified businesses can reply.',
            code: 'BUSINESS_NOT_VERIFIED',
          });
        }
      );
    });

    it('rejects malformed replyToBusinessReview envelopes and invalid review payloads with 500', async () => {
      class ReviewClass {
        id = REVIEW_ID;
        seller_reply = 'hi';
        seller_reply_at = '2026-12-27T06:00:00.000Z';
      }

      const revokedReview = Proxy.revocable(makeSampleReview(), {});
      revokedReview.revoke();

      const protoReview = JSON.parse(
        `{"__proto__":{"x":1},"id":"${REVIEW_ID}","seller_reply":"Hi","seller_reply_at":"2026-12-27T06:00:00.000Z"}`
      ) as Record<string, unknown>;

      const throwingReviewField: Record<string, unknown> = {
        id: REVIEW_ID,
        seller_reply_at: '2026-12-27T06:00:00.000Z',
      };
      Object.defineProperty(throwingReviewField, 'seller_reply', {
        enumerable: true,
        get() {
          throw new Error('review field getter boom');
        },
      });

      const badResults: unknown[] = [
        null,
        'bad',
        { ok: 'true', review: makeSampleReview() },
        { ok: true, review: null },
        { ok: true, review: ['array'] },
        { ok: true, review: new ReviewClass() },
        { ok: true, review: revokedReview.proxy },
        { ok: true, review: protoReview },
        { ok: true, review: throwingReviewField },
        { ok: true, review: { id: REVIEW_ID, seller_reply: 'missing at' } },
        {
          ok: true,
          review: makeSampleReview({ seller_reply: 'bad\uD800reply' }),
        },
        {
          ok: true,
          review: makeSampleReview({ id: `${REVIEW_ID}\n` }),
        },
        Object.defineProperty({ ok: true }, 'review', {
          enumerable: true,
          get() {
            throw new Error('review getter boom');
          },
        }),
      ];

      for (const badResult of badResults) {
        resetBusinessesRateLimitersForTests();
        await withStubbedRouteDeps(
          {
            businesses: {
              authenticateBusinessUser: async () => makeAuthOk(),
              getBusinessesAdminClient: () => DUMMY_ADMIN_CLIENT,
              replyToBusinessReview: async () => badResult,
            },
          },
          async (route) => {
            const res = await route.POST(makePostRequest(), makeContext());
            assert.equal(res.status, 500);
            assertSecurityHeaders(res, 'POST malformed review result', {
              expectMutationExpose: true,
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

    it('returns sanitized 500 when both handler logic and log.error/serializeError throw on OPTIONS and POST', async () => {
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
              throw new Error('secret-db-credential-5570');
            },
          },
        },
        async (route) => {
          const optRes = await route.OPTIONS(
            new NextRequest(
              `https://rate.vn/api/v1/rate/business/reviews/${REVIEW_ID}/reply`,
              { method: 'OPTIONS' }
            )
          );
          assert.equal(optRes.status, 500);
          assertSecurityHeaders(optRes, 'OPTIONS throwing logger');
          const optText = await optRes.text();
          assert.equal(optText.includes('secret-db-credential-5570'), false);
          assert.equal(optText.includes('logger transport crashed'), false);
          assert.deepEqual(JSON.parse(optText), {
            ok: false,
            error: 'Internal server error',
            code: 'INTERNAL_ERROR',
          });

          const postRes = await route.POST(makePostRequest(), makeContext());
          assert.equal(postRes.status, 500);
          assertSecurityHeaders(postRes, 'POST throwing logger');
          const postText = await postRes.text();
          assert.equal(postText.includes('secret-db-credential-5570'), false);
          assert.equal(postText.includes('logger transport crashed'), false);
          assert.deepEqual(JSON.parse(postText), {
            ok: false,
            error: 'Internal server error',
            code: 'INTERNAL_ERROR',
          });
        }
      );
    });
  });
});
