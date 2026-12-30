import assert from 'node:assert/strict';
import fs from 'node:fs';
import Module from 'node:module';
import path from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { NextRequest, NextResponse } from 'next/server';
import {
  REVIEW_REQUEST_MY_WATCHES_RATE_LIMIT,
  REVIEW_REQUEST_MY_WATCHES_WINDOW_SECONDS,
  resetReviewRequestsRateLimitersForTests,
  resetReviewRequestsTestOverrides,
} from '@/server/rate/review-requests';
import * as myWatchesRoute from '../requests/my-watches/route';

const testDir = path.dirname(fileURLToPath(import.meta.url));
const routeSourcePath = path.resolve(
  testDir,
  '../requests/my-watches/route.ts'
);

const USER_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaa5624';
const REQUEST_ID_A = '44444444-4444-4444-8444-444444445624';
const REQUEST_ID_B = '55555555-5555-4555-8555-555555555624';
const EXPECTED_EXPOSED_HEADERS =
  'RateLimit-Limit, RateLimit-Remaining, RateLimit-Reset, RateLimit-Policy, Retry-After';

function makeAuthOk(
  overrides: Record<string, unknown> = {}
): Record<string, unknown> {
  return {
    ok: true,
    userId: USER_ID,
    ...overrides,
  };
}

function makeAllowedLimit(
  overrides: Record<string, unknown> = {}
): Record<string, unknown> {
  return {
    allowed: true,
    limit: REVIEW_REQUEST_MY_WATCHES_RATE_LIMIT,
    remaining: REVIEW_REQUEST_MY_WATCHES_RATE_LIMIT - 1,
    resetSeconds: REVIEW_REQUEST_MY_WATCHES_WINDOW_SECONDS,
    retryAfterSeconds: REVIEW_REQUEST_MY_WATCHES_WINDOW_SECONDS,
    ...overrides,
  };
}

function makePostRequest(
  body: string | null = JSON.stringify({ ids: [REQUEST_ID_A] }),
  headers: Record<string, string> = { 'content-type': 'application/json' }
): NextRequest {
  return new NextRequest('https://rate.vn/api/v1/rate/requests/my-watches', {
    method: 'POST',
    headers,
    ...(body !== null ? { body } : {}),
  });
}

function assertSecurityHeaders(response: Response, label: string): void {
  assert.equal(
    response.headers.get('access-control-allow-origin'),
    '*',
    `${label}: expected Access-Control-Allow-Origin: *`
  );
  assert.equal(
    response.headers.get('access-control-allow-methods'),
    'POST, OPTIONS',
    `${label}: expected Access-Control-Allow-Methods: POST, OPTIONS`
  );
  assert.equal(
    response.headers.get('access-control-expose-headers'),
    EXPECTED_EXPOSED_HEADERS,
    `${label}: expected Access-Control-Expose-Headers`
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
  assert.equal(
    response.headers.get('access-control-allow-credentials'),
    null,
    `${label}: must never emit Access-Control-Allow-Credentials with wildcard origin`
  );
}

async function assertSanitized500(
  response: Response,
  label: string,
  forbiddenTokens: readonly string[] = []
): Promise<void> {
  assert.equal(response.status, 500, `${label}: expected HTTP 500`);
  assertSecurityHeaders(response, label);
  const raw = await response.text();
  for (const token of forbiddenTokens) {
    assert.equal(
      raw.includes(token),
      false,
      `${label}: response leaked "${token}"`
    );
  }
  assert.deepEqual(JSON.parse(raw), {
    ok: false,
    error: 'Internal server error',
    code: 'INTERNAL_ERROR',
  });
}

interface RouteModuleStubs {
  reviewRequests?: Record<string, unknown>;
  apiHandler?: Record<string, unknown>;
  logger?: Record<string, unknown>;
}

async function withStubbedRouteDeps(
  stubs: RouteModuleStubs,
  fn: (route: typeof myWatchesRoute) => Promise<void>
): Promise<void> {
  const routePath = require.resolve('../requests/my-watches/route');
  const realReviewRequests = require('@/server/rate/review-requests') as Record<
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
    if (req === '@/server/rate/review-requests' && stubs.reviewRequests) {
      return { ...realReviewRequests, ...stubs.reviewRequests };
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
      require('../requests/my-watches/route') as typeof myWatchesRoute;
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
  resetReviewRequestsTestOverrides();
  resetReviewRequestsRateLimitersForTests();
});

afterEach(() => {
  resetReviewRequestsTestOverrides();
  resetReviewRequestsRateLimitersForTests();
});

describe('Wave 167: /api/v1/rate/requests/my-watches hardening (DOS/Rate#5624)', () => {
  it('exports ONLY OPTIONS and POST handlers and preserves static hygiene', () => {
    assert.deepEqual(Object.keys(myWatchesRoute).sort(), ['OPTIONS', 'POST']);
    const src = fs.readFileSync(routeSourcePath, 'utf8');
    assert.equal(src.includes('\u2014'), false, 'must not contain em-dash');
    assert.equal(src.includes('\u2013'), false, 'must not contain en-dash');
    assert.equal(src.includes('/10'), false, 'must not contain /10');
  });

  describe('1. OPTIONS preflight, security headers, and base header sanitization', () => {
    it('OPTIONS stays synchronous, 0-arg/1-arg compatible, and emits security and policy headers', () => {
      const zeroArgRes = myWatchesRoute.OPTIONS();
      assert.ok(zeroArgRes instanceof Response);
      assert.equal(zeroArgRes.status, 204);
      assertSecurityHeaders(zeroArgRes, 'OPTIONS 0-arg');
      assert.equal(
        zeroArgRes.headers.get('ratelimit-limit'),
        String(REVIEW_REQUEST_MY_WATCHES_RATE_LIMIT)
      );
      assert.equal(
        zeroArgRes.headers.get('ratelimit-policy'),
        `${REVIEW_REQUEST_MY_WATCHES_RATE_LIMIT};w=${REVIEW_REQUEST_MY_WATCHES_WINDOW_SECONDS}`
      );

      const hostileReq = new Proxy(
        {},
        {
          get() {
            throw new Error('hostile options request getter');
          },
        }
      ) as unknown as Request;
      const oneArgRes = myWatchesRoute.OPTIONS(hostileReq);
      assert.equal(oneArgRes.status, 204);
      assertSecurityHeaders(oneArgRes, 'OPTIONS hostile 1-arg');
    });

    it('OPTIONS catches unexpected throws and isolates throwing logger/serializer', async () => {
      await withStubbedRouteDeps(
        {
          apiHandler: {
            buildPublicPolicyRateLimitHeaders: () => {
              throw new Error('secret-my-watches-options-boom-5624');
            },
          },
          logger: {
            createLogger: () => ({
              warn() {},
              error() {
                throw new Error('secret-logger-boom-5624');
              },
              info() {},
              debug() {},
            }),
            serializeError: () => {
              throw new Error('secret-serializer-boom-5624');
            },
          },
        },
        async (route) => {
          const res = route.OPTIONS();
          await assertSanitized500(res, 'OPTIONS catch 500', [
            'secret-my-watches-options-boom-5624',
            'secret-logger-boom-5624',
            'secret-serializer-boom-5624',
          ]);
        }
      );
    });

    it('sanitizes tampered PUBLIC_API_CORS_HEADERS and buildPublicPolicyRateLimitHeaders on OPTIONS and POST', async () => {
      await withStubbedRouteDeps(
        {
          apiHandler: {
            PUBLIC_API_CORS_HEADERS: {
              'Access-Control-Allow-Origin': 'https://evil.example',
              'Access-Control-Allow-Credentials': 'true',
              'Cache-Control': 'public, max-age=99999',
              'Set-Cookie': 'session=hijacked',
              'X-Bad-Crlf': 'ok\r\nX-Injected: 1',
              'X-Safe-Extra': 'allowed-value',
            },
            buildPublicPolicyRateLimitHeaders: () => ({
              'Cache-Control': 'public',
              'Set-Cookie': 'pwn=1',
              'RateLimit-Limit': 'not-a-number',
              'RateLimit-Policy': '0;w=0',
            }),
          },
          reviewRequests: {
            authenticateReviewRequestUser: async () => makeAuthOk(),
            checkReviewRequestMyWatchesRateLimit: () => makeAllowedLimit(),
            listCallerWatchedRequestIds: async () => ({
              ok: true,
              watchedIds: [REQUEST_ID_A],
            }),
          },
        },
        async (route) => {
          const optRes = route.OPTIONS();
          assert.equal(optRes.status, 204);
          assertSecurityHeaders(optRes, 'OPTIONS tampered base');
          assert.equal(optRes.headers.get('set-cookie'), null);
          assert.equal(optRes.headers.get('x-bad-crlf'), null);
          assert.equal(optRes.headers.get('x-injected'), null);
          assert.equal(optRes.headers.get('x-safe-extra'), 'allowed-value');
          assert.equal(optRes.headers.get('ratelimit-limit'), '60');
          assert.equal(optRes.headers.get('ratelimit-policy'), '60;w=60');

          const postRes = await route.POST(makePostRequest());
          assert.equal(postRes.status, 200);
          assertSecurityHeaders(postRes, 'POST tampered base');
          assert.equal(postRes.headers.get('set-cookie'), null);
          assert.equal(postRes.headers.get('x-bad-crlf'), null);
          assert.equal(postRes.headers.get('ratelimit-limit'), '60');
          assert.equal(postRes.headers.get('ratelimit-policy'), '60;w=60');
        }
      );
    });

    it('never mutates shared header objects across calls when upstream tampers with passed headers', async () => {
      let authCall = 0;
      await withStubbedRouteDeps(
        {
          reviewRequests: {
            authenticateReviewRequestUser: async (
              _req: unknown,
              _action: unknown,
              headers?: Record<string, string>
            ) => {
              authCall += 1;
              if (headers && authCall === 1) {
                headers['Cache-Control'] = 'public, max-age=86400';
                headers['Set-Cookie'] = 'leaked=1';
                headers['X-Tampered'] = 'mutated';
              }
              return makeAuthOk();
            },
            checkReviewRequestMyWatchesRateLimit: () => makeAllowedLimit(),
            listCallerWatchedRequestIds: async () => ({
              ok: true,
              watchedIds: [REQUEST_ID_A],
            }),
          },
        },
        async (route) => {
          const first = await route.POST(makePostRequest());
          assert.equal(first.status, 200);
          assertSecurityHeaders(first, 'POST first call after header tamper');
          assert.equal(first.headers.get('set-cookie'), null);
          assert.equal(first.headers.get('x-tampered'), null);

          const second = await route.POST(makePostRequest());
          assert.equal(second.status, 200);
          assertSecurityHeaders(second, 'POST second call clean');
          assert.equal(second.headers.get('set-cookie'), null);
          assert.equal(second.headers.get('x-tampered'), null);
        }
      );
    });
  });

  describe('2. Auth envelope validation and ensurePrivateNoStore guards', () => {
    it('fails closed with 500 on malformed auth envelopes before rate-limiting or body reads', async () => {
      let rateLimitCalls = 0;
      let listCalls = 0;

      const throwingUserId = { ok: true };
      Object.defineProperty(throwingUserId, 'userId', {
        enumerable: true,
        get() {
          throw new Error('secret-userid-getter-5624');
        },
      });

      const throwingStatusResponse = new Response(null, { status: 401 });
      Object.defineProperty(throwingStatusResponse, 'status', {
        get() {
          throw new Error('secret-status-getter-5624');
        },
      });

      const revoked = Proxy.revocable(makeAuthOk(), {});
      revoked.revoke();

      const malformedAuths: ReadonlyArray<readonly [string, unknown]> = [
        ['null auth', null],
        ['undefined auth', undefined],
        ['array auth', []],
        ['Date auth', new Date()],
        ['revoked proxy auth', revoked.proxy],
        ['missing ok', { userId: USER_ID }],
        ['non-boolean ok', { ok: 'true', userId: USER_ID }],
        [
          'own __proto__ auth',
          JSON.parse(`{"ok":true,"userId":"${USER_ID}","__proto__":{"p":1}}`),
        ],
        ['own toJSON auth', { ...makeAuthOk(), toJSON: () => ({}) }],
        ['ok:false missing response', { ok: false }],
        ['ok:false null response', { ok: false, response: null }],
        ['ok:false non-Response', { ok: false, response: { status: 401 } }],
        [
          'ok:false 200 status response',
          {
            ok: false,
            response: NextResponse.json({ ok: true }, { status: 200 }),
          },
        ],
        [
          'ok:false throwing status getter',
          { ok: false, response: throwingStatusResponse },
        ],
        ['ok:true missing userId', { ok: true }],
        ['ok:true non-string userId', { ok: true, userId: 42 }],
        ['ok:true empty userId', { ok: true, userId: '' }],
        ['ok:true whitespace userId', { ok: true, userId: '   ' }],
        ['ok:true overlong userId', { ok: true, userId: 'u'.repeat(200) }],
        ['ok:true control char userId', { ok: true, userId: `${USER_ID}\r\n` }],
        [
          'ok:true lone surrogate userId',
          { ok: true, userId: `${USER_ID}\uD800` },
        ],
        ['ok:true throwing userId getter', throwingUserId],
      ];

      for (const [label, authVal] of malformedAuths) {
        await withStubbedRouteDeps(
          {
            reviewRequests: {
              authenticateReviewRequestUser: async () => authVal,
              checkReviewRequestMyWatchesRateLimit: () => {
                rateLimitCalls += 1;
                return makeAllowedLimit();
              },
              listCallerWatchedRequestIds: async () => {
                listCalls += 1;
                return { ok: true, watchedIds: [] };
              },
            },
          },
          async (route) => {
            const res = await route.POST(makePostRequest());
            await assertSanitized500(res, `malformed auth (${label})`, [
              'secret-userid-getter-5624',
              'secret-status-getter-5624',
            ]);
          }
        );
      }
      assert.equal(rateLimitCalls, 0);
      assert.equal(listCalls, 0);
    });

    it('hardens rejected auth responses via ensurePrivateNoStore including immutable and broken headers', async () => {
      const immutableHeaders = new Headers({
        'Cache-Control': 'public, max-age=3600',
        'Access-Control-Allow-Credentials': 'true',
        'Content-Type': 'application/json',
      });
      const immutableRes = new Response(
        JSON.stringify({ ok: false, error: 'Unauthorized' }),
        { status: 401, headers: immutableHeaders }
      );
      Object.defineProperty(immutableRes, 'headers', {
        get() {
          return new Proxy(immutableHeaders, {
            get(target, prop) {
              if (prop === 'set' || prop === 'delete') {
                return () => {
                  throw new TypeError('Headers are immutable');
                };
              }
              const val = Reflect.get(target, prop, target);
              return typeof val === 'function' ? val.bind(target) : val;
            },
          });
        },
      });

      await withStubbedRouteDeps(
        {
          reviewRequests: {
            authenticateReviewRequestUser: async () => ({
              ok: false,
              response: immutableRes,
            }),
          },
        },
        async (route) => {
          const res = await route.POST(makePostRequest());
          assert.equal(res.status, 401);
          assertSecurityHeaders(res, 'immutable auth 401 clone');
        }
      );

      const brokenHeadersRes = new Response(null, { status: 401 });
      Object.defineProperty(brokenHeadersRes, 'headers', {
        get() {
          throw new Error('secret-broken-auth-headers-5624');
        },
      });
      await withStubbedRouteDeps(
        {
          reviewRequests: {
            authenticateReviewRequestUser: async () => ({
              ok: false,
              response: brokenHeadersRes,
            }),
          },
        },
        async (route) => {
          const res = await route.POST(makePostRequest());
          await assertSanitized500(res, 'broken auth headers 500', [
            'secret-broken-auth-headers-5624',
          ]);
        }
      );
    });
  });

  describe('3. Rate-limit envelope validation, Retry-After clamping, and guarded buildRateLimitHeaders', () => {
    it('fails closed with 500 on malformed rate-limit envelopes', async () => {
      const throwingAllowed = {};
      Object.defineProperty(throwingAllowed, 'allowed', {
        enumerable: true,
        get() {
          throw new Error('secret-allowed-getter-5624');
        },
      });

      const malformedLimits: ReadonlyArray<readonly [string, unknown]> = [
        ['null limit', null],
        ['array limit', []],
        ['Date limit', new Date()],
        ['missing allowed', { limit: 60, remaining: 59 }],
        ['non-boolean allowed', { allowed: 'true', limit: 60, remaining: 59 }],
        [
          'own __proto__ limit',
          JSON.parse('{"allowed":true,"__proto__":{"a":1}}'),
        ],
        ['own toJSON limit', { ...makeAllowedLimit(), toJSON: () => ({}) }],
        ['throwing allowed getter', throwingAllowed],
      ];

      for (const [label, limitVal] of malformedLimits) {
        await withStubbedRouteDeps(
          {
            reviewRequests: {
              authenticateReviewRequestUser: async () => makeAuthOk(),
              checkReviewRequestMyWatchesRateLimit: () => limitVal,
            },
          },
          async (route) => {
            const res = await route.POST(makePostRequest());
            await assertSanitized500(res, `malformed limit (${label})`, [
              'secret-allowed-getter-5624',
            ]);
          }
        );
      }
    });

    it('clamps finite Retry-After to 1..86400 and emits canonical RateLimit-Policy on 429', async () => {
      const originalNow = Date.now;
      const pinnedNow = 1_767_000_000_000;
      Date.now = () => pinnedNow;
      try {
        const clampCases: ReadonlyArray<{
          readonly label: string;
          readonly limitEnvelope: Record<string, unknown>;
          readonly expectedRetryAfter: string;
        }> = [
          {
            label: 'huge retryAfterSeconds clamps to 86400',
            limitEnvelope: {
              allowed: false,
              limit: 60,
              remaining: 0,
              resetSeconds: 999_999,
              retryAfterSeconds: 999_999,
            },
            expectedRetryAfter: '86400',
          },
          {
            label: 'fractional retryAfterSeconds rounds up to 1',
            limitEnvelope: {
              allowed: false,
              limit: 60,
              remaining: 0,
              resetSeconds: 0.2,
              retryAfterSeconds: 0.2,
            },
            expectedRetryAfter: '1',
          },
          {
            label:
              'negative/NaN retryAfterSeconds falls back to default window 60',
            limitEnvelope: {
              allowed: false,
              limit: 60,
              remaining: 0,
              resetSeconds: -50,
              retryAfterSeconds: Number.NaN,
            },
            expectedRetryAfter: String(
              REVIEW_REQUEST_MY_WATCHES_WINDOW_SECONDS
            ),
          },
          {
            label: 'Infinity retryAfterSeconds falls back to resetSeconds',
            limitEnvelope: {
              allowed: false,
              limit: 60,
              remaining: 0,
              resetSeconds: 45,
              retryAfterSeconds: Number.POSITIVE_INFINITY,
            },
            expectedRetryAfter: '45',
          },
          {
            label: 'resetAt epoch ms derives positive Retry-After',
            limitEnvelope: {
              allowed: false,
              limit: 60,
              remaining: 0,
              resetAt: pinnedNow + 25_000,
            },
            expectedRetryAfter: '25',
          },
        ];

        for (const tc of clampCases) {
          await withStubbedRouteDeps(
            {
              reviewRequests: {
                authenticateReviewRequestUser: async () => makeAuthOk(),
                checkReviewRequestMyWatchesRateLimit: () => tc.limitEnvelope,
              },
            },
            async (route) => {
              const res = await route.POST(makePostRequest());
              assert.equal(res.status, 429, tc.label);
              assertSecurityHeaders(res, tc.label);
              assert.equal(
                res.headers.get('retry-after'),
                tc.expectedRetryAfter,
                tc.label
              );
              assert.equal(
                res.headers.get('ratelimit-policy'),
                '60;w=60',
                `${tc.label}: 429 must emit canonical RateLimit-Policy`
              );
            }
          );
        }
      } finally {
        Date.now = originalNow;
      }

      // Guard rateLimitExceededResponse throwing or returning non-429 / null
      for (const badFactory of [
        () => {
          throw new Error('secret-rl-429-throw-5624');
        },
        () => null,
        () => NextResponse.json({ ok: true }, { status: 200 }),
      ]) {
        await withStubbedRouteDeps(
          {
            apiHandler: {
              rateLimitExceededResponse: badFactory,
            },
            reviewRequests: {
              authenticateReviewRequestUser: async () => makeAuthOk(),
              checkReviewRequestMyWatchesRateLimit: () => ({
                allowed: false,
                limit: 60,
                remaining: 0,
                resetSeconds: 30,
                retryAfterSeconds: 30,
              }),
            },
          },
          async (route) => {
            const res = await route.POST(makePostRequest());
            assert.equal(res.status, 429);
            assertSecurityHeaders(res, 'rateLimitExceededResponse fallback');
            assert.equal(res.headers.get('retry-after'), '30');
            assert.equal(res.headers.get('ratelimit-policy'), '60;w=60');
            const raw = await res.text();
            assert.equal(raw.includes('secret-rl-429-throw-5624'), false);
            const body = JSON.parse(raw) as { ok?: boolean; code?: string };
            assert.equal(body.ok, false);
            assert.equal(body.code, 'RATE_LIMIT_EXCEEDED');
          }
        );
      }

      // Overwrite hostile RateLimit-Policy returned by a 429 helper response
      await withStubbedRouteDeps(
        {
          apiHandler: {
            rateLimitExceededResponse: () =>
              NextResponse.json(
                { ok: false, error: 'Too many', code: 'RATE_LIMIT_EXCEEDED' },
                {
                  status: 429,
                  headers: { 'RateLimit-Policy': '9999;w=1' },
                }
              ),
          },
          reviewRequests: {
            authenticateReviewRequestUser: async () => makeAuthOk(),
            checkReviewRequestMyWatchesRateLimit: () => ({
              allowed: false,
              limit: 60,
              remaining: 0,
              resetSeconds: 30,
              retryAfterSeconds: 30,
            }),
          },
        },
        async (route) => {
          const res = await route.POST(makePostRequest());
          assert.equal(res.status, 429);
          assertSecurityHeaders(res, 'rateLimitExceededResponse hostile');
          assert.equal(res.headers.get('retry-after'), '30');
          assert.equal(res.headers.get('ratelimit-policy'), '60;w=60');
        }
      );
    });

    it('guards poisoned, non-object, and throwing buildRateLimitHeaders on allowed requests', async () => {
      const factories: ReadonlyArray<readonly [string, () => unknown]> = [
        [
          'poisoned headers',
          () => ({
            'Cache-Control': 'public, max-age=3600',
            'Set-Cookie': 'hijack=1',
            'RateLimit-Remaining': 'not-a-number',
            'RateLimit-Policy': 'evil\r\nheader',
          }),
        ],
        ['null return', () => null],
        [
          'throwing builder',
          () => {
            throw new Error('secret-buildRateLimitHeaders-5624');
          },
        ],
      ];

      for (const [label, factory] of factories) {
        await withStubbedRouteDeps(
          {
            apiHandler: {
              buildRateLimitHeaders: factory,
            },
            reviewRequests: {
              authenticateReviewRequestUser: async () => makeAuthOk(),
              checkReviewRequestMyWatchesRateLimit: () =>
                makeAllowedLimit({ remaining: 17 }),
              listCallerWatchedRequestIds: async () => ({
                ok: true,
                watchedIds: [REQUEST_ID_A],
              }),
            },
          },
          async (route) => {
            const res = await route.POST(makePostRequest());
            assert.equal(res.status, 200, label);
            assertSecurityHeaders(res, `buildRateLimitHeaders (${label})`);
            assert.equal(res.headers.get('set-cookie'), null, label);
            assert.equal(res.headers.get('ratelimit-limit'), '60', label);
            assert.equal(res.headers.get('ratelimit-remaining'), '17', label);
            assert.equal(res.headers.get('ratelimit-reset'), '60', label);
          }
        );
      }
    });
  });

  describe('4. readBoundedJsonBody envelope and hostile body/ids validation', () => {
    it('fails closed with 500 on malformed readBoundedJsonBody envelopes before listCallerWatchedRequestIds', async () => {
      let listCalls = 0;

      const throwingTooLarge = {};
      Object.defineProperty(throwingTooLarge, 'tooLarge', {
        enumerable: true,
        get() {
          throw new Error('secret-tooLarge-getter-5624');
        },
      });

      const throwingValue = { tooLarge: false };
      Object.defineProperty(throwingValue, 'value', {
        enumerable: true,
        get() {
          throw new Error('secret-value-getter-5624');
        },
      });

      const malformedParsedBodies: ReadonlyArray<readonly [string, unknown]> = [
        ['null', null],
        ['array', []],
        ['primitive', 'bad'],
        ['Date', new Date()],
        ['missing tooLarge', { value: { ids: [REQUEST_ID_A] } }],
        ['non-boolean tooLarge', { tooLarge: 'false', value: {} }],
        ['missing value when tooLarge=false', { tooLarge: false }],
        ['throwing tooLarge getter', throwingTooLarge],
        ['throwing value getter', throwingValue],
        [
          'own __proto__ envelope',
          JSON.parse('{"tooLarge":false,"value":{},"__proto__":{"x":1}}'),
        ],
        [
          'own toJSON envelope',
          { tooLarge: false, value: {}, toJSON: () => ({}) },
        ],
      ];

      for (const [label, envelope] of malformedParsedBodies) {
        await withStubbedRouteDeps(
          {
            apiHandler: {
              readBoundedJsonBody: async () => envelope,
            },
            reviewRequests: {
              authenticateReviewRequestUser: async () => makeAuthOk(),
              checkReviewRequestMyWatchesRateLimit: () => makeAllowedLimit(),
              listCallerWatchedRequestIds: async () => {
                listCalls += 1;
                return { ok: true, watchedIds: [] };
              },
            },
          },
          async (route) => {
            const res = await route.POST(makePostRequest());
            await assertSanitized500(res, `malformed parsedBody (${label})`, [
              'secret-tooLarge-getter-5624',
              'secret-value-getter-5624',
            ]);
          }
        );
      }
      assert.equal(listCalls, 0);
    });

    it('returns 413 with security headers when body is too large and guards payloadTooLargeResponse', async () => {
      for (const factory of [
        undefined,
        () => null,
        () => {
          throw new Error('secret-413-boom-5624');
        },
      ]) {
        await withStubbedRouteDeps(
          {
            apiHandler: {
              readBoundedJsonBody: async () => ({ tooLarge: true }),
              ...(factory ? { payloadTooLargeResponse: factory } : {}),
            },
            reviewRequests: {
              authenticateReviewRequestUser: async () => makeAuthOk(),
              checkReviewRequestMyWatchesRateLimit: () => makeAllowedLimit(),
            },
          },
          async (route) => {
            const res = await route.POST(makePostRequest());
            assert.equal(res.status, 413);
            assertSecurityHeaders(res, 'POST 413 tooLarge');
            const raw = await res.text();
            assert.equal(raw.includes('secret-413-boom-5624'), false);
            const body = JSON.parse(raw) as { ok?: boolean; code?: string };
            assert.equal(body.ok, false);
            assert.equal(body.code, 'PAYLOAD_TOO_LARGE');
          }
        );
      }
    });

    it('rejects non-plain body objects (Date, Map, custom prototypes) and unsafe JSON keys with 400 before listCallerWatchedRequestIds', async () => {
      class CustomBody {
        ids = [REQUEST_ID_A];
      }
      const revoked = Proxy.revocable({ ids: [REQUEST_ID_A] }, {});
      revoked.revoke();

      let listCalls = 0;

      const badBodyValues: ReadonlyArray<readonly [string, unknown]> = [
        ['null', null],
        ['primitive string', 'ids'],
        ['primitive number', 42],
        ['boolean', true],
        ['array', [REQUEST_ID_A]],
        ['Date instance', new Date()],
        ['Map instance', new Map([['ids', [REQUEST_ID_A]]])],
        ['Set instance', new Set([REQUEST_ID_A])],
        ['RegExp instance', /abc/],
        ['custom class instance', new CustomBody()],
        ['custom prototype object', Object.create({ ids: [REQUEST_ID_A] })],
        ['revoked proxy', revoked.proxy],
        [
          'own __proto__ key',
          JSON.parse(`{"ids":["${REQUEST_ID_A}"],"__proto__":{"admin":true}}`),
        ],
        [
          'own constructor key',
          { ids: [REQUEST_ID_A], constructor: { prototype: {} } },
        ],
        ['own prototype key', { ids: [REQUEST_ID_A], prototype: {} }],
        ['own toJSON key', { ids: [REQUEST_ID_A], toJSON: () => ({}) }],
      ];

      for (const [label, badValue] of badBodyValues) {
        await withStubbedRouteDeps(
          {
            apiHandler: {
              readBoundedJsonBody: async () => ({
                tooLarge: false,
                value: badValue,
              }),
            },
            reviewRequests: {
              authenticateReviewRequestUser: async () => makeAuthOk(),
              checkReviewRequestMyWatchesRateLimit: () => makeAllowedLimit(),
              listCallerWatchedRequestIds: async () => {
                listCalls += 1;
                return { ok: true, watchedIds: [] };
              },
            },
          },
          async (route) => {
            const res = await route.POST(makePostRequest());
            assert.equal(res.status, 400, `${label}: expected HTTP 400`);
            assertSecurityHeaders(res, `bad body (${label})`);
            const body = (await res.json()) as { ok?: boolean; error?: string };
            assert.equal(body.ok, false, label);
            assert.equal(body.error, 'Invalid JSON body.', label);
          }
        );
      }
      assert.equal(listCalls, 0);

      // Guard jsonApiError throwing on invalid JSON body
      await withStubbedRouteDeps(
        {
          apiHandler: {
            jsonApiError: () => {
              throw new Error('secret-jsonApiError-5624');
            },
          },
          reviewRequests: {
            authenticateReviewRequestUser: async () => makeAuthOk(),
            checkReviewRequestMyWatchesRateLimit: () => makeAllowedLimit(),
          },
        },
        async (route) => {
          const res = await route.POST(makePostRequest('[]'));
          assert.equal(res.status, 400);
          assertSecurityHeaders(res, 'jsonApiError fallback 400');
          const raw = await res.text();
          assert.equal(raw.includes('secret-jsonApiError-5624'), false);
          assert.deepEqual(JSON.parse(raw), {
            ok: false,
            error: 'Invalid JSON body.',
          });
        }
      );
    });

    it('rejects throwing .ids getters, sparse arrays, throwing index getters, non-string IDs, lone surrogates, and oversized arrays before listCallerWatchedRequestIds', async () => {
      let listCalls = 0;

      const throwingIdsBody: Record<string, unknown> = {};
      Object.defineProperty(throwingIdsBody, 'ids', {
        enumerable: true,
        get() {
          throw new Error('secret-ids-getter-5624');
        },
      });

      const writeOnlyIdsBody: Record<string, unknown> = {};
      Object.defineProperty(writeOnlyIdsBody, 'ids', {
        enumerable: true,
        set() {},
      });

      const sparseHole = new Array<unknown>(2);
      sparseHole[0] = REQUEST_ID_A;

      const throwingIndexArr: unknown[] = [REQUEST_ID_A];
      Object.defineProperty(throwingIndexArr, 1, {
        enumerable: true,
        get() {
          throw new Error('secret-index-getter-5624');
        },
      });

      const writeOnlyIndexArr: unknown[] = [REQUEST_ID_A];
      Object.defineProperty(writeOnlyIndexArr, 1, {
        enumerable: true,
        set() {},
      });

      const protoArray: unknown[] = [REQUEST_ID_A];
      Object.defineProperty(protoArray, '__proto__', {
        value: { polluted: true },
        enumerable: true,
        configurable: true,
      });

      const toJsonArray: unknown[] = [REQUEST_ID_A];
      Object.defineProperty(toJsonArray, 'toJSON', {
        value: () => ['hijacked'],
        enumerable: true,
        configurable: true,
      });

      const oversizedIds = Array.from({ length: 101 }, () => REQUEST_ID_A);

      const hostileBodies: ReadonlyArray<readonly [string, unknown]> = [
        ['missing ids', {}],
        ['null ids', { ids: null }],
        ['string ids', { ids: REQUEST_ID_A }],
        ['object ids', { ids: { 0: REQUEST_ID_A, length: 1 } }],
        ['throwing .ids getter', throwingIdsBody],
        ['write-only .ids setter', writeOnlyIdsBody],
        ['sparse array (hole)', { ids: sparseHole }],
        ['completely sparse new Array(3)', { ids: new Array(3) }],
        ['throwing index getter', { ids: throwingIndexArr }],
        ['write-only index setter', { ids: writeOnlyIndexArr }],
        ['array with own __proto__', { ids: protoArray }],
        ['array with own toJSON', { ids: toJsonArray }],
        ['oversized array (101 items)', { ids: oversizedIds }],
        ['huge sparse array', { ids: new Array(10_000) }],
        ['non-string number ID', { ids: [12345] }],
        ['non-string null ID', { ids: [null] }],
        ['non-string object ID', { ids: [{ id: REQUEST_ID_A }] }],
        ['empty string ID', { ids: [''] }],
        ['whitespace string ID', { ids: ['   '] }],
        ['overlong string ID', { ids: ['a'.repeat(65)] }],
        ['control char in ID', { ids: [`${REQUEST_ID_A}\x00`] }],
        ['CRLF in ID', { ids: [`${REQUEST_ID_A}\r\n`] }],
        ['high lone surrogate in ID', { ids: [`${REQUEST_ID_A}\uD800`] }],
        ['low lone surrogate in ID', { ids: [`${REQUEST_ID_A}\uDC00`] }],
      ];

      for (const [label, bodyValue] of hostileBodies) {
        await withStubbedRouteDeps(
          {
            apiHandler: {
              readBoundedJsonBody: async () => ({
                tooLarge: false,
                value: bodyValue,
              }),
            },
            reviewRequests: {
              authenticateReviewRequestUser: async () => makeAuthOk(),
              checkReviewRequestMyWatchesRateLimit: () => makeAllowedLimit(),
              listCallerWatchedRequestIds: async () => {
                listCalls += 1;
                return { ok: true, watchedIds: [] };
              },
            },
          },
          async (route) => {
            const res = await route.POST(makePostRequest());
            assert.equal(res.status, 400, `${label}: expected HTTP 400`);
            assertSecurityHeaders(res, `hostile ids (${label})`);
            const raw = await res.text();
            assert.equal(raw.includes('secret-ids-getter-5624'), false);
            assert.equal(raw.includes('secret-index-getter-5624'), false);
            const json = JSON.parse(raw) as { ok?: boolean; code?: string };
            assert.equal(json.ok, false, label);
            assert.equal(json.code, 'INVALID_IDS', label);
          }
        );
      }
      assert.equal(
        listCalls,
        0,
        'listCallerWatchedRequestIds must never be called for hostile ids'
      );
    });
  });

  describe('5. listCallerWatchedRequestIds result envelope validation and catch-block isolation', () => {
    it('fails closed with 500 on malformed listCallerWatchedRequestIds result envelopes', async () => {
      const revoked = Proxy.revocable(
        { ok: true, watchedIds: [REQUEST_ID_A] },
        {}
      );
      revoked.revoke();

      const throwingWatchedIds = { ok: true };
      Object.defineProperty(throwingWatchedIds, 'watchedIds', {
        enumerable: true,
        get() {
          throw new Error('secret-result-getter-5624');
        },
      });

      const sparseWatchedIds = new Array<unknown>(2);
      sparseWatchedIds[0] = REQUEST_ID_A;

      const throwingIndexWatchedIds: unknown[] = [REQUEST_ID_A];
      Object.defineProperty(throwingIndexWatchedIds, 1, {
        enumerable: true,
        get() {
          throw new Error('secret-result-index-5624');
        },
      });

      const malformedResults: ReadonlyArray<readonly [string, unknown]> = [
        ['null result', null],
        ['array result', []],
        ['Date result', new Date()],
        ['revoked proxy result', revoked.proxy],
        ['missing ok', { watchedIds: [REQUEST_ID_A] }],
        ['non-boolean ok', { ok: 'true', watchedIds: [REQUEST_ID_A] }],
        [
          'own __proto__ result',
          JSON.parse('{"ok":true,"watchedIds":[],"__proto__":{"x":1}}'),
        ],
        ['own toJSON result', { ok: true, watchedIds: [], toJSON: () => ({}) }],
        ['ok:true missing watchedIds', { ok: true }],
        ['ok:true null watchedIds', { ok: true, watchedIds: null }],
        ['ok:true object watchedIds', { ok: true, watchedIds: {} }],
        ['ok:true throwing watchedIds getter', throwingWatchedIds],
        [
          'ok:true sparse watchedIds',
          { ok: true, watchedIds: sparseWatchedIds },
        ],
        [
          'ok:true throwing index in watchedIds',
          { ok: true, watchedIds: throwingIndexWatchedIds },
        ],
        ['ok:true non-string item', { ok: true, watchedIds: [123] }],
        ['ok:true empty string item', { ok: true, watchedIds: [''] }],
        [
          'ok:true lone surrogate item',
          { ok: true, watchedIds: [`${REQUEST_ID_A}\uD800`] },
        ],
        [
          'ok:true control char item',
          { ok: true, watchedIds: [`${REQUEST_ID_A}\n`] },
        ],
        [
          'ok:true oversized watchedIds (101 items)',
          {
            ok: true,
            watchedIds: Array.from({ length: 101 }, () => REQUEST_ID_A),
          },
        ],
      ];

      for (const [label, resVal] of malformedResults) {
        await withStubbedRouteDeps(
          {
            reviewRequests: {
              authenticateReviewRequestUser: async () => makeAuthOk(),
              checkReviewRequestMyWatchesRateLimit: () => makeAllowedLimit(),
              listCallerWatchedRequestIds: async () => resVal,
            },
          },
          async (route) => {
            const res = await route.POST(makePostRequest());
            await assertSanitized500(res, `malformed result (${label})`, [
              'secret-result-getter-5624',
              'secret-result-index-5624',
            ]);
          }
        );
      }
    });

    it('clamps HTTP error statuses to 400..599 and sanitizes code/error on !result.ok', async () => {
      const errorCases: ReadonlyArray<{
        readonly label: string;
        readonly raw: Record<string, unknown>;
        readonly expectedStatus: number;
        readonly expectedCode: string;
        readonly expectedError: string;
      }> = [
        {
          label: 'valid 400 INVALID_IDS preserved',
          raw: {
            ok: false,
            status: 400,
            code: 'INVALID_IDS',
            error: 'Every entry in ids must be a valid review request UUID.',
          },
          expectedStatus: 400,
          expectedCode: 'INVALID_IDS',
          expectedError:
            'Every entry in ids must be a valid review request UUID.',
        },
        {
          label: 'valid 503 WATCH_LOOKUP_UNAVAILABLE preserved',
          raw: {
            ok: false,
            status: 503,
            code: 'WATCH_LOOKUP_UNAVAILABLE',
            error: 'Unable to read watch status right now.',
          },
          expectedStatus: 503,
          expectedCode: 'WATCH_LOOKUP_UNAVAILABLE',
          expectedError: 'Unable to read watch status right now.',
        },
        {
          label: '200 error status clamped to 500',
          raw: { ok: false, status: 200, code: 'WEIRD_OK', error: 'Bad' },
          expectedStatus: 500,
          expectedCode: 'WEIRD_OK',
          expectedError: 'Bad',
        },
        {
          label: '302 error status clamped to 500',
          raw: { ok: false, status: 302, code: 'REDIRECT', error: 'Redirect' },
          expectedStatus: 500,
          expectedCode: 'REDIRECT',
          expectedError: 'Redirect',
        },
        {
          label: '999 error status clamped to 500 and bad code sanitized',
          raw: {
            ok: false,
            status: 999,
            code: 'BAD\r\nCODE!',
            error: '   ',
          },
          expectedStatus: 500,
          expectedCode: 'INTERNAL_ERROR',
          expectedError: 'Unable to read watch status right now.',
        },
        {
          label: 'NaN/-0/float error status clamped to 500 and error cleaned',
          raw: {
            ok: false,
            status: Number.NaN,
            code: '',
            error: 'Line 1\r\n\x00Line 2\uD800',
          },
          expectedStatus: 500,
          expectedCode: 'INTERNAL_ERROR',
          expectedError: 'Line 1 Line 2',
        },
        {
          label: '-0 status clamped to 500',
          raw: {
            ok: false,
            status: -0,
            code: 'OK_CODE',
            error: 123,
          },
          expectedStatus: 500,
          expectedCode: 'OK_CODE',
          expectedError: 'Unable to read watch status right now.',
        },
      ];

      for (const tc of errorCases) {
        await withStubbedRouteDeps(
          {
            reviewRequests: {
              authenticateReviewRequestUser: async () => makeAuthOk(),
              checkReviewRequestMyWatchesRateLimit: () => makeAllowedLimit(),
              listCallerWatchedRequestIds: async () => tc.raw,
            },
          },
          async (route) => {
            const res = await route.POST(makePostRequest());
            assert.equal(res.status, tc.expectedStatus, tc.label);
            assertSecurityHeaders(res, tc.label);
            assert.deepEqual(await res.json(), {
              ok: false,
              code: tc.expectedCode,
              error: tc.expectedError,
            });
          }
        );
      }
    });

    it('returns clean 200 watched_ids array on valid input and preserves headers', async () => {
      let seenCaller: unknown;
      let seenIds: unknown;

      await withStubbedRouteDeps(
        {
          reviewRequests: {
            authenticateReviewRequestUser: async () =>
              makeAuthOk({ userId: `  ${USER_ID}  ` }),
            checkReviewRequestMyWatchesRateLimit: () =>
              makeAllowedLimit({ remaining: 42 }),
            listCallerWatchedRequestIds: async (
              caller: unknown,
              ids: unknown
            ) => {
              seenCaller = caller;
              seenIds = ids;
              return { ok: true, watchedIds: [REQUEST_ID_A, REQUEST_ID_B] };
            },
          },
        },
        async (route) => {
          const res = await route.POST(
            makePostRequest(
              JSON.stringify({ ids: [REQUEST_ID_A, REQUEST_ID_B] })
            )
          );
          assert.equal(res.status, 200);
          assertSecurityHeaders(res, 'POST 200 clean watched_ids');
          assert.equal(res.headers.get('ratelimit-remaining'), '42');
          assert.deepEqual(seenCaller, { userId: USER_ID });
          assert.deepEqual(seenIds, [REQUEST_ID_A, REQUEST_ID_B]);
          assert.deepEqual(await res.json(), {
            ok: true,
            watched_ids: [REQUEST_ID_A, REQUEST_ID_B],
          });
        }
      );
    });

    it('isolates throwing log.error and serializeError in POST catch block even on hostile errors', async () => {
      const hostileError = {};
      Object.defineProperty(hostileError, 'message', {
        enumerable: true,
        get() {
          throw new Error('secret-hostile-error-message-5624');
        },
      });
      Object.defineProperty(hostileError, 'toString', {
        value() {
          throw new Error('secret-hostile-error-tostring-5624');
        },
      });

      const throwPoints: ReadonlyArray<{
        readonly label: string;
        readonly stubs: RouteModuleStubs;
      }> = [
        {
          label: 'authenticateReviewRequestUser throws',
          stubs: {
            reviewRequests: {
              authenticateReviewRequestUser: async () => {
                throw hostileError;
              },
            },
          },
        },
        {
          label: 'checkReviewRequestMyWatchesRateLimit throws',
          stubs: {
            reviewRequests: {
              authenticateReviewRequestUser: async () => makeAuthOk(),
              checkReviewRequestMyWatchesRateLimit: () => {
                throw hostileError;
              },
            },
          },
        },
        {
          label: 'readBoundedJsonBody throws',
          stubs: {
            apiHandler: {
              readBoundedJsonBody: async () => {
                throw hostileError;
              },
            },
            reviewRequests: {
              authenticateReviewRequestUser: async () => makeAuthOk(),
              checkReviewRequestMyWatchesRateLimit: () => makeAllowedLimit(),
            },
          },
        },
        {
          label: 'listCallerWatchedRequestIds throws',
          stubs: {
            reviewRequests: {
              authenticateReviewRequestUser: async () => makeAuthOk(),
              checkReviewRequestMyWatchesRateLimit: () => makeAllowedLimit(),
              listCallerWatchedRequestIds: async () => {
                throw hostileError;
              },
            },
          },
        },
      ];

      for (const tc of throwPoints) {
        await withStubbedRouteDeps(
          {
            ...tc.stubs,
            logger: {
              createLogger: () => ({
                warn() {},
                error() {
                  throw new Error('secret-logger-throw-5624');
                },
                info() {},
                debug() {},
              }),
              serializeError: () => {
                throw new Error('secret-serializer-throw-5624');
              },
            },
          },
          async (route) => {
            const res = await route.POST(makePostRequest());
            await assertSanitized500(res, `POST catch (${tc.label})`, [
              'secret-hostile-error-message-5624',
              'secret-hostile-error-tostring-5624',
              'secret-logger-throw-5624',
              'secret-serializer-throw-5624',
            ]);
          }
        );
      }
    });
  });
});
