import assert from 'node:assert/strict';
import Module from 'node:module';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { NextRequest } from 'next/server';
import { RateDataUnavailableError } from '@/lib/rate-api';
import {
  EXPERT_CLAIM_RATE_LIMIT,
  EXPERT_CLAIM_WINDOW_SECONDS,
  resetReviewerProfilesRateLimitersForTests,
  resetReviewerProfilesTestOverrides,
} from '@/server/rate/reviewer-profiles';
import type { AuthenticatedRateRequest } from '@/server/rate/request-auth';
import * as reviewerClaimRoute from '../reviewers/[slug]/claim/route';

const USER_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaa5583';
const SAMPLE_SLUG = 'rtings';
const EXPECTED_EXPOSED_CLAIM_HEADERS =
  'RateLimit-Limit, RateLimit-Remaining, RateLimit-Reset, RateLimit-Policy, Retry-After';

function makeAuthOk(userId = USER_ID): AuthenticatedRateRequest {
  return {
    ok: true,
    userId,
    email: 'editor@rtings.com',
    user: { id: userId } as unknown as AuthenticatedRateRequest['user'],
    rateClient: {} as AuthenticatedRateRequest['rateClient'],
  };
}

function makeSampleClaimResult(
  overrides: Record<string, unknown> = {}
): Record<string, unknown> {
  return {
    ok: true,
    status: 200,
    code: 'CLAIM_SUBMITTED',
    claim: {
      id: 'claim-5583',
      slug: SAMPLE_SLUG,
      method: 'email_domain',
      status: 'pending',
      verificationTarget: 'editor@rtings.com',
      createdAt: '2026-12-27T06:30:00.000Z',
    },
    ...overrides,
  };
}

function makePostRequest(
  body: string | null = JSON.stringify({
    method: 'email_domain',
    contactEmail: 'editor@rtings.com',
  }),
  headers: Record<string, string> = {
    origin: 'https://rate.vn',
    'content-type': 'application/json',
  }
): NextRequest {
  return new NextRequest(
    `https://rate.vn/api/v1/rate/reviewers/${SAMPLE_SLUG}/claim`,
    {
      method: 'POST',
      headers,
      ...(body !== null ? { body } : {}),
    }
  );
}

function makeContext(slug: string = SAMPLE_SLUG): {
  params: Promise<{ slug: string }>;
} {
  return { params: Promise.resolve({ slug }) };
}

function assertClaimSecurityHeaders(response: Response, label: string): void {
  assert.equal(
    response.headers.get('access-control-allow-origin'),
    '*',
    `${label}: expected Access-Control-Allow-Origin: *`
  );
  assert.equal(
    response.headers.get('access-control-expose-headers'),
    EXPECTED_EXPOSED_CLAIM_HEADERS,
    `${label}: expected Access-Control-Expose-Headers to expose RateLimit-* and Retry-After`
  );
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
}

interface RouteModuleStubs {
  reviewerProfiles?: Record<string, unknown>;
  apiHandler?: Record<string, unknown>;
  isrGuards?: Record<string, unknown>;
  logger?: Record<string, unknown>;
}

async function withStubbedRouteDeps(
  stubs: RouteModuleStubs,
  fn: (route: typeof reviewerClaimRoute) => Promise<void>
): Promise<void> {
  const routePath = require.resolve('../reviewers/[slug]/claim/route');
  const realReviewerProfiles =
    require('@/server/rate/reviewer-profiles') as Record<string, unknown>;
  const realApiHandler = require('@/server/rate/api-handler') as Record<
    string,
    unknown
  >;
  const realIsrGuards = require('@/lib/isr-guards') as Record<string, unknown>;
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
    if (req === '@/server/rate/reviewer-profiles' && stubs.reviewerProfiles) {
      return { ...realReviewerProfiles, ...stubs.reviewerProfiles };
    }
    if (req === '@/server/rate/api-handler' && stubs.apiHandler) {
      return { ...realApiHandler, ...stubs.apiHandler };
    }
    if (req === '@/lib/isr-guards' && stubs.isrGuards) {
      return { ...realIsrGuards, ...stubs.isrGuards };
    }
    if (req === '@/lib/logger' && stubs.logger) {
      return { ...realLogger, ...stubs.logger };
    }
    return origLoad.call(this, req, parent, isMain);
  };

  try {
    const isolatedRoute =
      require('../reviewers/[slug]/claim/route') as typeof reviewerClaimRoute;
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
  resetReviewerProfilesTestOverrides();
  resetReviewerProfilesRateLimitersForTests();
});

afterEach(() => {
  resetReviewerProfilesTestOverrides();
  resetReviewerProfilesRateLimitersForTests();
});

describe('Wave 164: /api/v1/rate/reviewers/[slug]/claim hardening (DOS/Rate#5583)', () => {
  it('exports ONLY OPTIONS and POST handlers', () => {
    assert.deepEqual(Object.keys(reviewerClaimRoute).sort(), [
      'OPTIONS',
      'POST',
    ]);
  });

  describe('1. Security headers, wildcard CORS preservation, and OPTIONS try/catch', () => {
    it('OPTIONS stays synchronous and 0-arg/1-arg compatible with full security and CORS headers', () => {
      const zeroArgRes = reviewerClaimRoute.OPTIONS();
      assert.ok(zeroArgRes instanceof Response);
      assert.equal(zeroArgRes.status, 204);
      assertClaimSecurityHeaders(zeroArgRes, 'OPTIONS 0-arg');
      assert.equal(
        zeroArgRes.headers.get('access-control-allow-methods'),
        'POST, OPTIONS'
      );
      assert.equal(
        zeroArgRes.headers.get('ratelimit-limit'),
        String(EXPERT_CLAIM_RATE_LIMIT)
      );
      assert.equal(
        zeroArgRes.headers.get('ratelimit-policy'),
        `${EXPERT_CLAIM_RATE_LIMIT};w=${EXPERT_CLAIM_WINDOW_SECONDS}`
      );

      const hostileReq = new Proxy(
        {},
        {
          get() {
            throw new Error('hostile options request getter');
          },
        }
      ) as unknown as Request;
      const oneArgRes = reviewerClaimRoute.OPTIONS(hostileReq);
      assert.equal(oneArgRes.status, 204);
      assertClaimSecurityHeaders(oneArgRes, 'OPTIONS hostile 1-arg');
    });

    it('OPTIONS catches unexpected throws and returns sanitized 500 even if log.error/serializeError throw', async () => {
      await withStubbedRouteDeps(
        {
          apiHandler: {
            buildPublicPolicyRateLimitHeaders: () => {
              throw new Error('secret-options-policy-boom-5583');
            },
          },
          logger: {
            createLogger: () => ({
              warn() {},
              error() {
                throw new Error('logger boom');
              },
              info() {},
              debug() {},
            }),
            serializeError: () => {
              throw new Error('serialize boom');
            },
          },
        },
        async (route) => {
          const res = route.OPTIONS();
          assert.equal(res.status, 500);
          assertClaimSecurityHeaders(res, 'OPTIONS caught throw');
          assert.equal(
            res.headers.get('ratelimit-limit'),
            String(EXPERT_CLAIM_RATE_LIMIT)
          );
          const raw = await res.text();
          assert.equal(raw.includes('secret-options-policy-boom-5583'), false);
          assert.equal(raw.includes('logger boom'), false);
          assert.deepEqual(JSON.parse(raw), {
            ok: false,
            error: 'Internal server error',
            code: 'INTERNAL_ERROR',
          });
        }
      );
    });

    it('sanitizes poisoned PUBLIC_API_CORS_HEADERS and buildPublicPolicyRateLimitHeaders entries without allowing overrides', async () => {
      const poisonedCors: Record<string, unknown> = {
        'Access-Control-Allow-Origin': 'https://evil.example',
        'Access-Control-Allow-Methods': 'DELETE',
        'Access-Control-Expose-Headers': 'X-Only-Evil',
        'cache-control': 'public, max-age=86400',
        VARY: 'Accept-Encoding',
        'x-content-type-options': 'invalid',
        'Set-Cookie': 'sid=poisoned',
        Location: 'https://evil.example/redirect',
        'Content-Type': 'text/html',
        'Bad Header': 'nope',
        'X-Bad-CRLF': 'ok\r\nX-Injected: 1',
        'X-Bad-NonAscii': 'caf\u00E9',
        'X-Bad-Surrogate': 'bad\uD800val',
        'X-Bad-Overlong': 'v'.repeat(600),
        [`X-${'k'.repeat(140)}`]: 'overlong-name',
        'RateLimit-Limit': '9999',
        'X-Safe-Cors': 'allowed-custom',
      };
      Object.defineProperty(poisonedCors, 'X-Throwing', {
        enumerable: true,
        get() {
          throw new Error('cors getter boom');
        },
      });

      const poisonedPolicy: Record<string, unknown> = {
        'RateLimit-Limit': '5',
        'RateLimit-Remaining': '5',
        'RateLimit-Reset': '600',
        'RateLimit-Policy': '5;w=600',
        'Cache-Control': 'public, max-age=9999',
        Vary: 'Cookie',
        'X-Content-Type-Options': 'sniff',
        'Access-Control-Allow-Origin': 'https://evil.example',
        'Access-Control-Expose-Headers': 'X-None',
        'Set-Cookie': 'policy=evil',
      };

      await withStubbedRouteDeps(
        {
          apiHandler: {
            PUBLIC_API_CORS_HEADERS: poisonedCors,
            buildPublicPolicyRateLimitHeaders: () => poisonedPolicy,
          },
          reviewerProfiles: {
            authenticateReviewerClaimUser: async () => makeAuthOk(),
            initiateExpertClaim: async () => makeSampleClaimResult(),
          },
        },
        async (route) => {
          const optRes = route.OPTIONS();
          assert.equal(optRes.status, 204);
          assertClaimSecurityHeaders(optRes, 'OPTIONS sanitized poisoned');
          assert.equal(optRes.headers.get('set-cookie'), null);
          assert.equal(optRes.headers.get('location'), null);
          assert.equal(optRes.headers.get('x-bad-crlf'), null);
          assert.equal(optRes.headers.get('x-bad-nonascii'), null);
          assert.equal(optRes.headers.get('x-bad-surrogate'), null);
          assert.equal(optRes.headers.get('x-bad-overlong'), null);
          assert.equal(optRes.headers.get('x-throwing'), null);
          assert.equal(optRes.headers.get('x-safe-cors'), 'allowed-custom');
          assert.equal(optRes.headers.get('ratelimit-limit'), '5');

          const postRes = await route.POST(makePostRequest(), makeContext());
          assert.equal(postRes.status, 200);
          assertClaimSecurityHeaders(postRes, 'POST sanitized poisoned');
          assert.equal(postRes.headers.get('set-cookie'), null);
          assert.equal(postRes.headers.get('location'), null);
          assert.equal(postRes.headers.get('ratelimit-limit'), '5');
          assert.equal(postRes.headers.get('ratelimit-remaining'), '4');
        }
      );
    });
  });

  describe('2. resolveReviewerSlugParam hardening', () => {
    it('rejects throwing context proxies/getters, non-plain params, control chars, lone surrogates, and overlong slugs before isValidReviewerSlug', async () => {
      let validatorCalls = 0;
      let authCalls = 0;

      const revokedContext = Proxy.revocable(
        { params: Promise.resolve({ slug: SAMPLE_SLUG }) },
        {}
      );
      revokedContext.revoke();

      const throwingContextProxy = new Proxy(
        {},
        {
          getPrototypeOf() {
            throw new Error('proxy getPrototypeOf boom-5583');
          },
        }
      );

      const throwingParamsContext: Record<string, unknown> = {};
      Object.defineProperty(throwingParamsContext, 'params', {
        enumerable: true,
        get() {
          throw new Error('context.params getter secret-5583');
        },
      });

      const writeOnlyParamsContext: Record<string, unknown> = {};
      Object.defineProperty(writeOnlyParamsContext, 'params', {
        enumerable: true,
        set() {},
      });

      const revokedParams = Proxy.revocable({ slug: SAMPLE_SLUG }, {});
      revokedParams.revoke();

      class CustomParams {
        slug = SAMPLE_SLUG;
      }

      const throwingSlugParams: Record<string, unknown> = {};
      Object.defineProperty(throwingSlugParams, 'slug', {
        enumerable: true,
        get() {
          throw new Error('slug getter secret-5583');
        },
      });

      const writeOnlySlugParams: Record<string, unknown> = {};
      Object.defineProperty(writeOnlySlugParams, 'slug', {
        enumerable: true,
        set() {},
      });

      const protoParams = JSON.parse(
        `{"__proto__":{"polluted":true},"slug":"${SAMPLE_SLUG}"}`
      ) as Record<string, unknown>;

      const throwingThenable = {
        then() {
          throw new Error('thenable secret-5583');
        },
      };

      const preCheckRejectedContexts: unknown[] = [
        undefined,
        null,
        'not-an-object',
        42,
        [],
        revokedContext.proxy,
        throwingContextProxy,
        throwingParamsContext,
        writeOnlyParamsContext,
        Object.create({ params: Promise.resolve({ slug: SAMPLE_SLUG }) }),
        { params: null },
        { params: throwingThenable },
        { params: Promise.reject(new Error('rejected secret-5583')) },
        { params: Promise.resolve(null) },
        { params: Promise.resolve([]) },
        { params: Promise.resolve(revokedParams.proxy) },
        { params: Promise.resolve(new CustomParams()) },
        { params: Promise.resolve(new Map([['slug', SAMPLE_SLUG]])) },
        { params: Promise.resolve(Object.create({ slug: SAMPLE_SLUG })) },
        { params: Promise.resolve(protoParams) },
        { params: Promise.resolve(throwingSlugParams) },
        { params: Promise.resolve(writeOnlySlugParams) },
        { params: Promise.resolve({ slug: 123 }) },
        { params: Promise.resolve({ slug: '' }) },
        { params: Promise.resolve({ slug: `\n${SAMPLE_SLUG}\r` }) },
        { params: Promise.resolve({ slug: `${SAMPLE_SLUG}\t` }) },
        { params: Promise.resolve({ slug: `${SAMPLE_SLUG}\u0000` }) },
        { params: Promise.resolve({ slug: `\uD800${SAMPLE_SLUG}` }) },
        { params: Promise.resolve({ slug: `${SAMPLE_SLUG}\uDC00` }) },
        {
          params: Promise.resolve({ slug: `${' '.repeat(130)}${SAMPLE_SLUG}` }),
        },
      ];

      await withStubbedRouteDeps(
        {
          reviewerProfiles: {
            isValidReviewerSlug: (slug: unknown) => {
              validatorCalls += 1;
              return slug === SAMPLE_SLUG;
            },
            authenticateReviewerClaimUser: async () => {
              authCalls += 1;
              return makeAuthOk();
            },
          },
        },
        async (route) => {
          for (const badCtx of preCheckRejectedContexts) {
            const res = await route.POST(
              makePostRequest(),
              badCtx as { params: Promise<{ slug: string }> }
            );
            assert.equal(res.status, 400);
            assertClaimSecurityHeaders(res, 'POST pre-check bad slug');
            const raw = await res.text();
            assert.equal(raw.includes('secret-5583'), false);
            assert.equal(raw.includes('boom-5583'), false);
            assert.deepEqual(JSON.parse(raw), {
              ok: false,
              code: 'INVALID_SLUG',
              error: 'Invalid reviewer profile slug',
            });
          }
        }
      );

      assert.equal(
        validatorCalls,
        0,
        'isValidReviewerSlug must not be invoked for pre-check rejected params/control chars/lone surrogates'
      );
      assert.equal(authCalls, 0);
    });

    it('accepts valid slug with benign surrounding spaces and trims before downstream calls', async () => {
      let receivedSlug = '';

      await withStubbedRouteDeps(
        {
          reviewerProfiles: {
            authenticateReviewerClaimUser: async () => makeAuthOk(),
            initiateExpertClaim: async (_caller: unknown, slug: string) => {
              receivedSlug = slug;
              return makeSampleClaimResult();
            },
          },
        },
        async (route) => {
          const res = await route.POST(
            makePostRequest(),
            makeContext(`  ${SAMPLE_SLUG}  `)
          );
          assert.equal(res.status, 200);
          assertClaimSecurityHeaders(res, 'POST trimmed slug');
          assert.equal(receivedSlug, SAMPLE_SLUG);
        }
      );
    });
  });

  describe('3. auth, limit, and readBoundedJsonBody envelope validation + header sanitization', () => {
    it('fails closed with 500 on malformed auth envelopes and shields against mutated headers arg', async () => {
      const revokedAuth = Proxy.revocable(makeAuthOk(), {});
      revokedAuth.revoke();

      const protoAuth = JSON.parse(
        `{"__proto__":{"x":1},"ok":true,"userId":"${USER_ID}"}`
      ) as Record<string, unknown>;

      const badAuthEnvelopes: unknown[] = [
        null,
        'nope',
        [],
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
            throw new Error('auth userId getter boom');
          },
        }),
      ];

      for (const badAuth of badAuthEnvelopes) {
        await withStubbedRouteDeps(
          {
            reviewerProfiles: {
              authenticateReviewerClaimUser: async () => badAuth,
            },
          },
          async (route) => {
            const res = await route.POST(makePostRequest(), makeContext());
            assert.equal(res.status, 500);
            assertClaimSecurityHeaders(res, 'POST malformed auth');
            assert.deepEqual(await res.json(), {
              ok: false,
              error: 'Internal server error',
              code: 'INTERNAL_ERROR',
            });
          }
        );
      }

      // Mutating the headers object passed into authenticateReviewerClaimUser cannot poison response headers
      await withStubbedRouteDeps(
        {
          reviewerProfiles: {
            authenticateReviewerClaimUser: async (
              _req: Request,
              _action: string,
              headers?: Record<string, string>
            ) => {
              if (headers) {
                headers['Cache-Control'] = 'public, max-age=86400';
                headers['Set-Cookie'] = 'mutated=1';
              }
              return makeAuthOk();
            },
            initiateExpertClaim: async () => makeSampleClaimResult(),
          },
        },
        async (route) => {
          const res = await route.POST(makePostRequest(), makeContext());
          assert.equal(res.status, 200);
          assertClaimSecurityHeaders(res, 'POST auth mutated headers arg');
          assert.equal(res.headers.get('set-cookie'), null);
        }
      );
    });

    it('makes ensurePrivateNoStore safe against immutable/throwing auth response headers and bad 429/413 helpers', async () => {
      const immutableAuthRes = new Response(
        JSON.stringify({ ok: false, error: 'Unauthorized' }),
        {
          status: 401,
          headers: {
            'content-type': 'application/json',
            'cache-control': 'public, max-age=3600',
            vary: 'Accept-Encoding',
          },
        }
      );
      Object.defineProperty(immutableAuthRes.headers, 'set', {
        value() {
          throw new TypeError('Headers are immutable');
        },
      });

      await withStubbedRouteDeps(
        {
          reviewerProfiles: {
            authenticateReviewerClaimUser: async () => ({
              ok: false,
              response: immutableAuthRes,
            }),
          },
        },
        async (route) => {
          const res = await route.POST(makePostRequest(), makeContext());
          assert.equal(res.status, 401);
          assertClaimSecurityHeaders(res, 'POST immutable auth headers');
        }
      );

      const brokenHeadersRes = new Response(null, { status: 401 });
      Object.defineProperty(brokenHeadersRes, 'headers', {
        get() {
          throw new Error('headers getter exploded');
        },
      });

      await withStubbedRouteDeps(
        {
          reviewerProfiles: {
            authenticateReviewerClaimUser: async () => ({
              ok: false,
              response: brokenHeadersRes,
            }),
          },
        },
        async (route) => {
          const res = await route.POST(makePostRequest(), makeContext());
          assert.equal(res.status, 500);
          assertClaimSecurityHeaders(res, 'POST broken auth headers fallback');
        }
      );

      // Bad 429 helper returning 200 -> fail closed 500
      await withStubbedRouteDeps(
        {
          reviewerProfiles: {
            authenticateReviewerClaimUser: async () => makeAuthOk(),
            checkExpertClaimRateLimit: () => ({
              allowed: false,
              limit: 5,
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
          assertClaimSecurityHeaders(res, 'POST bad 429 helper');
        }
      );

      // Bad 413 helper returning non-Response -> fail closed 500
      await withStubbedRouteDeps(
        {
          reviewerProfiles: {
            authenticateReviewerClaimUser: async () => makeAuthOk(),
          },
          apiHandler: {
            readBoundedJsonBody: async () => ({ tooLarge: true }),
            payloadTooLargeResponse: () => ({ status: 413 }),
          },
        },
        async (route) => {
          const res = await route.POST(makePostRequest(), makeContext());
          assert.equal(res.status, 500);
          assertClaimSecurityHeaders(res, 'POST bad 413 helper');
        }
      );
    });

    it('fails closed on malformed limit envelopes, clamps retryAfterSeconds, and sanitizes buildRateLimitHeaders', async () => {
      const revokedLimit = Proxy.revocable({ allowed: true }, {});
      revokedLimit.revoke();

      const badLimits: unknown[] = [
        null,
        'invalid',
        [],
        revokedLimit.proxy,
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
      ];

      for (const badLimit of badLimits) {
        await withStubbedRouteDeps(
          {
            reviewerProfiles: {
              authenticateReviewerClaimUser: async () => makeAuthOk(),
              checkExpertClaimRateLimit: () => badLimit,
            },
          },
          async (route) => {
            const res = await route.POST(makePostRequest(), makeContext());
            assert.equal(res.status, 500);
            assertClaimSecurityHeaders(res, 'POST malformed limit');
          }
        );
      }

      // Clamps excessive / Infinity / NaN retryAfterSeconds on upper bound
      await withStubbedRouteDeps(
        {
          reviewerProfiles: {
            authenticateReviewerClaimUser: async () => makeAuthOk(),
            checkExpertClaimRateLimit: () => ({
              allowed: false,
              limit: Number.NaN,
              remaining: -9,
              resetSeconds: 45,
              retryAfterSeconds: 999_999,
            }),
          },
        },
        async (route) => {
          const res = await route.POST(makePostRequest(), makeContext());
          assert.equal(res.status, 429);
          assertClaimSecurityHeaders(
            res,
            'POST clamped upper retryAfterSeconds'
          );
          assert.equal(res.headers.get('ratelimit-limit'), '5');
          assert.equal(res.headers.get('ratelimit-remaining'), '0');
          assert.equal(res.headers.get('ratelimit-reset'), '45');
          assert.equal(res.headers.get('retry-after'), '86400');
          assert.equal(res.headers.get('ratelimit-policy'), '5;w=600');
        }
      );

      // Clamps fractional / non-positive retryAfterSeconds on lower bound
      await withStubbedRouteDeps(
        {
          reviewerProfiles: {
            authenticateReviewerClaimUser: async () => makeAuthOk(),
            checkExpertClaimRateLimit: () => ({
              allowed: false,
              limit: 5,
              remaining: 0,
              resetSeconds: 0.2,
              retryAfterSeconds: -10,
            }),
          },
        },
        async (route) => {
          const res = await route.POST(makePostRequest(), makeContext());
          assert.equal(res.status, 429);
          assertClaimSecurityHeaders(
            res,
            'POST clamped lower retryAfterSeconds'
          );
          assert.equal(res.headers.get('retry-after'), '1');
          assert.equal(res.headers.get('ratelimit-reset'), '1');
        }
      );

      // Derives bounded reset from future resetAt when resetSeconds/retryAfterSeconds omitted
      await withStubbedRouteDeps(
        {
          reviewerProfiles: {
            authenticateReviewerClaimUser: async () => makeAuthOk(),
            checkExpertClaimRateLimit: () => ({
              allowed: false,
              limit: 5,
              remaining: 0,
              resetAt: Date.now() + 90_000,
            }),
          },
        },
        async (route) => {
          const res = await route.POST(makePostRequest(), makeContext());
          assert.equal(res.status, 429);
          assertClaimSecurityHeaders(res, 'POST resetAt-derived 429');
          const retryAfter = Number(res.headers.get('retry-after'));
          assert.ok(
            Number.isSafeInteger(retryAfter) &&
              retryAfter >= 85 &&
              retryAfter <= 95,
            `expected retry-after near 90s, got ${retryAfter}`
          );
        }
      );

      // Sanitizes buildRateLimitHeaders(limit): blocks Cache-Control, Vary, X-Content-Type-Options, CORS, Set-Cookie, CRLF overrides
      const hostileRateLimitHeaders: Record<string, unknown> = {
        'RateLimit-Limit': '5',
        'RateLimit-Remaining': '3',
        'RateLimit-Reset': '540',
        'cache-control': 'public, max-age=86400',
        VARY: 'Accept-Encoding',
        'x-content-type-options': 'invalid',
        'Access-Control-Allow-Origin': 'https://evil.example',
        'Access-Control-Expose-Headers': 'X-Only-Evil',
        'Set-Cookie': 'rl=injected',
        Location: 'https://evil.example',
        'Content-Type': 'text/plain',
        'X-Bad-CRLF': '1\r\nX-Injected: yes',
        'X-Bad-Surrogate': 'a\uD800b',
        'X-Safe-RL': 'ok',
      };
      Object.defineProperty(hostileRateLimitHeaders, 'X-Boom', {
        enumerable: true,
        get() {
          throw new Error('rl header getter boom');
        },
      });

      await withStubbedRouteDeps(
        {
          reviewerProfiles: {
            authenticateReviewerClaimUser: async () => makeAuthOk(),
            checkExpertClaimRateLimit: () => ({
              allowed: true,
              limit: 5,
              remaining: 3,
              resetSeconds: 540,
              retryAfterSeconds: 540,
            }),
            initiateExpertClaim: async () => makeSampleClaimResult(),
          },
          apiHandler: {
            buildRateLimitHeaders: () => hostileRateLimitHeaders,
          },
        },
        async (route) => {
          const res = await route.POST(makePostRequest(), makeContext());
          assert.equal(res.status, 200);
          assertClaimSecurityHeaders(
            res,
            'POST sanitized buildRateLimitHeaders'
          );
          assert.equal(res.headers.get('ratelimit-limit'), '5');
          assert.equal(res.headers.get('ratelimit-remaining'), '3');
          assert.equal(res.headers.get('ratelimit-reset'), '540');
          assert.equal(res.headers.get('set-cookie'), null);
          assert.equal(res.headers.get('location'), null);
          assert.equal(res.headers.get('x-bad-crlf'), null);
          assert.equal(res.headers.get('x-bad-surrogate'), null);
          assert.equal(res.headers.get('x-boom'), null);
          assert.equal(res.headers.get('x-safe-rl'), 'ok');
          assert.ok(
            (res.headers.get('content-type') ?? '').includes('application/json')
          );
        }
      );
    });

    it('fails closed on malformed readBoundedJsonBody envelopes and preserves 413 on tooLarge', async () => {
      const revokedBody = Proxy.revocable({ tooLarge: false, value: {} }, {});
      revokedBody.revoke();

      const badBodyEnvelopes: unknown[] = [
        null,
        'invalid',
        [],
        revokedBody.proxy,
        { tooLarge: 'false', value: {} },
        { tooLarge: false },
        JSON.parse('{"__proto__":{"x":1},"tooLarge":false,"value":{}}'),
        Object.defineProperty({ tooLarge: false }, 'value', {
          enumerable: true,
          get() {
            throw new Error('body value getter boom');
          },
        }),
      ];

      for (const badBody of badBodyEnvelopes) {
        resetReviewerProfilesRateLimitersForTests();
        await withStubbedRouteDeps(
          {
            reviewerProfiles: {
              authenticateReviewerClaimUser: async () => makeAuthOk(),
            },
            apiHandler: {
              readBoundedJsonBody: async () => badBody,
            },
          },
          async (route) => {
            const res = await route.POST(makePostRequest(), makeContext());
            assert.equal(res.status, 500);
            assertClaimSecurityHeaders(res, 'POST malformed body envelope');
            assert.deepEqual(await res.json(), {
              ok: false,
              error: 'Internal server error',
              code: 'INTERNAL_ERROR',
            });
          }
        );
      }

      // Valid tooLarge: true -> 413 with security headers
      resetReviewerProfilesRateLimitersForTests();
      await withStubbedRouteDeps(
        {
          reviewerProfiles: {
            authenticateReviewerClaimUser: async () => makeAuthOk(),
          },
          apiHandler: {
            readBoundedJsonBody: async () => ({ tooLarge: true }),
          },
        },
        async (route) => {
          const res = await route.POST(makePostRequest(), makeContext());
          assert.equal(res.status, 413);
          assertClaimSecurityHeaders(res, 'POST 413 tooLarge');
          const json = (await res.json()) as { ok: boolean; code: string };
          assert.equal(json.ok, false);
          assert.equal(json.code, 'PAYLOAD_TOO_LARGE');
        }
      );
    });
  });

  describe('4. initiateExpertClaim result envelope validation', () => {
    it('fails closed with 500 instead of RangeError/TypeError on invalid envelopes or statuses', async () => {
      class ResultClass {
        ok = true;
        status = 200;
      }

      const revokedResult = Proxy.revocable(makeSampleClaimResult(), {});
      revokedResult.revoke();

      const protoResult = JSON.parse(
        '{"__proto__":{"polluted":true},"ok":true,"status":200}'
      ) as Record<string, unknown>;

      const toJsonResult = {
        ok: true,
        status: 200,
        toJSON() {
          return { hijacked: true };
        },
      };

      const throwingCodeResult: Record<string, unknown> = {
        ok: false,
        status: 503,
      };
      Object.defineProperty(throwingCodeResult, 'code', {
        enumerable: true,
        get() {
          throw new Error('code getter secret-5583');
        },
      });

      const throwingClaimResult: Record<string, unknown> = {
        ok: true,
        status: 200,
      };
      Object.defineProperty(throwingClaimResult, 'claim', {
        enumerable: true,
        get() {
          throw new Error('claim getter secret-5583');
        },
      });

      const writeOnlyFieldResult: Record<string, unknown> = {
        ok: true,
        status: 200,
      };
      Object.defineProperty(writeOnlyFieldResult, 'claim', {
        enumerable: true,
        set() {},
      });

      const circularResult: Record<string, unknown> = {
        ok: true,
        status: 200,
      };
      circularResult.self = circularResult;

      const badResults: unknown[] = [
        null,
        undefined,
        'invalid',
        123,
        [],
        new ResultClass(),
        Object.create({ ok: true, status: 200 }),
        revokedResult.proxy,
        protoResult,
        toJsonResult,
        { ok: 'true', status: 200 },
        { status: 200 },
        { ok: true },
        { ok: true, status: 0 },
        { ok: true, status: 199 },
        { ok: true, status: 204 },
        { ok: true, status: 205 },
        { ok: true, status: 304 },
        { ok: true, status: 600 },
        { ok: true, status: 999 },
        { ok: false, status: -1 },
        { ok: false, status: -0 },
        { ok: true, status: Number.NaN },
        { ok: true, status: Number.POSITIVE_INFINITY },
        { ok: true, status: 200.5 },
        { ok: true, status: '200' },
        throwingCodeResult,
        throwingClaimResult,
        writeOnlyFieldResult,
        circularResult,
      ];

      for (const badResult of badResults) {
        resetReviewerProfilesRateLimitersForTests();
        await withStubbedRouteDeps(
          {
            reviewerProfiles: {
              authenticateReviewerClaimUser: async () => makeAuthOk(),
              initiateExpertClaim: async () => badResult,
            },
          },
          async (route) => {
            const res = await route.POST(makePostRequest(), makeContext());
            assert.equal(res.status, 500);
            assertClaimSecurityHeaders(res, 'POST invalid claim result');
            const raw = await res.text();
            assert.equal(raw.includes('secret-5583'), false);
            assert.deepEqual(JSON.parse(raw), {
              ok: false,
              error: 'Internal server error',
              code: 'INTERNAL_ERROR',
            });
          }
        );
      }
    });

    it('preserves valid 200..599 claim envelopes and guards against TOCTOU getters', async () => {
      let okReads = 0;
      let statusReads = 0;
      const toctouResult: Record<string, unknown> = {
        code: 'CLAIM_SUBMITTED',
        claim: { id: 'claim-toctou' },
      };
      Object.defineProperty(toctouResult, 'ok', {
        enumerable: true,
        get() {
          okReads += 1;
          return okReads === 1 ? true : 'mutated';
        },
      });
      Object.defineProperty(toctouResult, 'status', {
        enumerable: true,
        get() {
          statusReads += 1;
          return statusReads === 1 ? 201 : 999;
        },
      });

      await withStubbedRouteDeps(
        {
          reviewerProfiles: {
            authenticateReviewerClaimUser: async () => makeAuthOk(),
            initiateExpertClaim: async () => toctouResult,
          },
        },
        async (route) => {
          const res = await route.POST(makePostRequest(), makeContext());
          assert.equal(res.status, 201);
          assertClaimSecurityHeaders(res, 'POST valid TOCTOU-shielded result');
          const json = (await res.json()) as Record<string, unknown>;
          assert.equal(json.ok, true);
          assert.equal(json.status, 201);
          assert.equal(okReads, 1);
          assert.equal(statusReads, 1);
        }
      );
    });
  });

  describe('5. Guarded log.warn/log.error and fresh sanitized catch-block fallback headers', () => {
    it('shields log.warn throws on SERVICE_UNAVAILABLE/CLAIM_INSERT_FAILED results and preserves upstream status', async () => {
      for (const tc of [
        { status: 503, code: 'SERVICE_UNAVAILABLE', error: 'Service busy' },
        { status: 500, code: 'CLAIM_INSERT_FAILED', error: 'Insert failed' },
      ]) {
        resetReviewerProfilesRateLimitersForTests();
        await withStubbedRouteDeps(
          {
            logger: {
              createLogger: () => ({
                warn() {
                  throw new Error('log.warn transport exploded');
                },
                error() {
                  throw new Error('log.error transport exploded');
                },
                info() {},
                debug() {},
              }),
            },
            reviewerProfiles: {
              authenticateReviewerClaimUser: async () => makeAuthOk(),
              initiateExpertClaim: async () => ({
                ok: false,
                status: tc.status,
                code: tc.code,
                error: tc.error,
              }),
            },
          },
          async (route) => {
            const res = await route.POST(makePostRequest(), makeContext());
            assert.equal(res.status, tc.status);
            assertClaimSecurityHeaders(
              res,
              `POST throwing log.warn ${tc.code}`
            );
            const json = (await res.json()) as {
              ok: boolean;
              code: string;
              error: string;
            };
            assert.equal(json.ok, false);
            assert.equal(json.code, tc.code);
            assert.equal(json.error, tc.error);
          }
        );
      }
    });

    it('returns sanitized 503 and 500 with fresh headers when catch-block log.warn/log.error/serializeError or isRateDataUnavailableError throw', async () => {
      // RateDataUnavailableError + throwing log.warn & serializeError -> sanitized 503
      await withStubbedRouteDeps(
        {
          logger: {
            createLogger: () => ({
              warn() {
                throw new Error('catch log.warn exploded');
              },
              error() {
                throw new Error('catch log.error exploded');
              },
              info() {},
              debug() {},
            }),
            serializeError: () => {
              throw new Error('catch serializeError exploded');
            },
          },
          reviewerProfiles: {
            authenticateReviewerClaimUser: async () => makeAuthOk(),
            initiateExpertClaim: async () => {
              throw new RateDataUnavailableError('expert claim', {
                message: 'secret-upstream-outage-5583',
              });
            },
          },
        },
        async (route) => {
          const res = await route.POST(makePostRequest(), makeContext());
          assert.equal(res.status, 503);
          assertClaimSecurityHeaders(res, 'POST catch 503 throwing logger');
          const raw = await res.text();
          assert.equal(raw.includes('secret-upstream-outage-5583'), false);
          assert.equal(raw.includes('catch log.warn exploded'), false);
          assert.deepEqual(JSON.parse(raw), {
            ok: false,
            code: 'SERVICE_UNAVAILABLE',
            error:
              'Expert claim service is temporarily unavailable. Please try again shortly.',
          });
        }
      );

      // Unexpected Error + throwing log.error & serializeError -> sanitized 500
      resetReviewerProfilesRateLimitersForTests();
      await withStubbedRouteDeps(
        {
          logger: {
            createLogger: () => ({
              warn() {
                throw new Error('catch log.warn exploded');
              },
              error() {
                throw new Error('catch log.error exploded');
              },
              info() {},
              debug() {},
            }),
            serializeError: () => {
              throw new Error('catch serializeError exploded');
            },
          },
          reviewerProfiles: {
            authenticateReviewerClaimUser: async () => makeAuthOk(),
            initiateExpertClaim: async () => {
              throw new Error('secret-unexpected-5583');
            },
          },
        },
        async (route) => {
          const res = await route.POST(makePostRequest(), makeContext());
          assert.equal(res.status, 500);
          assertClaimSecurityHeaders(res, 'POST catch 500 throwing logger');
          const raw = await res.text();
          assert.equal(raw.includes('secret-unexpected-5583'), false);
          assert.equal(raw.includes('catch log.error exploded'), false);
          assert.deepEqual(JSON.parse(raw), {
            ok: false,
            error: 'Internal server error',
            code: 'INTERNAL_ERROR',
          });
        }
      );

      // Throwing isRateDataUnavailableError inside catch block -> still returns sanitized 500
      resetReviewerProfilesRateLimitersForTests();
      await withStubbedRouteDeps(
        {
          isrGuards: {
            isRateDataUnavailableError: () => {
              throw new Error('isRateDataUnavailableError exploded');
            },
          },
          reviewerProfiles: {
            authenticateReviewerClaimUser: async () => makeAuthOk(),
            initiateExpertClaim: async () => {
              throw new Error('secret-trigger-5583');
            },
          },
        },
        async (route) => {
          const res = await route.POST(makePostRequest(), makeContext());
          assert.equal(res.status, 500);
          assertClaimSecurityHeaders(
            res,
            'POST catch throwing isRateDataUnavailableError'
          );
          const raw = await res.text();
          assert.equal(raw.includes('secret-trigger-5583'), false);
          assert.equal(
            raw.includes('isRateDataUnavailableError exploded'),
            false
          );
          assert.deepEqual(JSON.parse(raw), {
            ok: false,
            error: 'Internal server error',
            code: 'INTERNAL_ERROR',
          });
        }
      );
    });
  });
});
