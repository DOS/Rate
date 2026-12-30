import assert from 'node:assert/strict';
import fs from 'node:fs';
import Module from 'node:module';
import path from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { NextRequest, NextResponse } from 'next/server';
import {
  REVIEW_REQUEST_CREATE_RATE_LIMIT,
  REVIEW_REQUEST_CREATE_WINDOW_SECONDS,
  resetReviewRequestsRateLimitersForTests,
  resetReviewRequestsTestOverrides,
} from '@/server/rate/review-requests';
import * as requestsRoute from '../requests/route';

const testDir = path.dirname(fileURLToPath(import.meta.url));
const requestsRouteSourcePath = path.resolve(testDir, '../requests/route.ts');

const USER_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaa5609';
const REQUEST_ID = '44444444-4444-4444-8444-444444445609';
const EXPECTED_EXPOSED_PUBLIC_HEADERS =
  'RateLimit-Limit, RateLimit-Remaining, RateLimit-Reset, RateLimit-Policy, Retry-After, X-Rate-Data-Freshness';
const EXPECTED_EXPOSED_POST_HEADERS =
  'RateLimit-Limit, RateLimit-Remaining, RateLimit-Reset, RateLimit-Policy, Retry-After';
const EXPECTED_GET_PUBLIC_CACHE_CONTROL =
  'public, s-maxage=30, stale-while-revalidate=60';

function makeAuthOk(
  overrides: Record<string, unknown> = {}
): Record<string, unknown> {
  return {
    ok: true,
    userId: USER_ID,
    email: 'requester@example.com',
    user: {
      id: USER_ID,
      email: 'requester@example.com',
      app_metadata: {},
      user_metadata: { display_name: 'Requester' },
      aud: 'authenticated',
      is_anonymous: false,
      created_at: '2026-01-01T00:00:00.000Z',
    },
    rateClient: {},
    ...overrides,
  };
}

function makeAllowedLimit(
  overrides: Record<string, unknown> = {}
): Record<string, unknown> {
  return {
    allowed: true,
    limit: REVIEW_REQUEST_CREATE_RATE_LIMIT,
    remaining: REVIEW_REQUEST_CREATE_RATE_LIMIT - 1,
    resetSeconds: REVIEW_REQUEST_CREATE_WINDOW_SECONDS,
    retryAfterSeconds: REVIEW_REQUEST_CREATE_WINDOW_SECONDS,
    ...overrides,
  };
}

function makeSampleRequestItem(
  overrides: Record<string, unknown> = {}
): Record<string, unknown> {
  return {
    id: REQUEST_ID,
    requester_profile_id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbb5609',
    item_id: null,
    requested_title: 'Sony WH-1000XM6',
    source_url: 'https://shopee.vn/sony-wh-1000xm6',
    source_hostname: 'shopee.vn',
    category_slug: 'audio',
    question_note: 'How is ANC on flights?',
    bounty_rate: 0,
    watcher_count: 1,
    status: 'open',
    fulfilled_review_id: null,
    created_at: '2026-12-27T07:00:00.000Z',
    requester: null,
    ...overrides,
  };
}

function makeHealthyListResult(
  overrides: Record<string, unknown> = {}
): Record<string, unknown> {
  return {
    ok: true,
    sort: 'hot',
    schemaReady: true,
    degraded: false,
    primaryReadFailed: false,
    totalOpenCount: 1,
    requests: [makeSampleRequestItem()],
    topRespondents: [],
    ...overrides,
  };
}

function makeSuccessCreateResult(
  overrides: Record<string, unknown> = {}
): Record<string, unknown> {
  return {
    ok: true,
    request: makeSampleRequestItem(),
    watching: true,
    ...overrides,
  };
}

function makePostRequest(
  body: string | null = JSON.stringify({ requested_title: 'Sony WH-1000XM6' }),
  headers: Record<string, string> = { 'content-type': 'application/json' }
): NextRequest {
  return new NextRequest('https://rate.vn/api/v1/rate/requests', {
    method: 'POST',
    headers,
    ...(body !== null ? { body } : {}),
  });
}

function assertPublicSecurityHeaders(
  response: Response,
  expectedCacheControl: string | null,
  label: string
): void {
  assert.equal(
    response.headers.get('access-control-allow-origin'),
    '*',
    `${label}: expected Access-Control-Allow-Origin: *`
  );
  assert.equal(
    response.headers.get('access-control-allow-methods'),
    'GET, POST, OPTIONS',
    `${label}: expected Access-Control-Allow-Methods: GET, POST, OPTIONS`
  );
  assert.equal(
    response.headers.get('access-control-expose-headers'),
    EXPECTED_EXPOSED_PUBLIC_HEADERS,
    `${label}: expected public Access-Control-Expose-Headers`
  );
  assert.equal(
    response.headers.get('cache-control'),
    expectedCacheControl,
    `${label}: unexpected Cache-Control`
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

function assertPostSecurityHeaders(response: Response, label: string): void {
  assert.equal(
    response.headers.get('access-control-allow-origin'),
    '*',
    `${label}: expected Access-Control-Allow-Origin: *`
  );
  assert.equal(
    response.headers.get('access-control-allow-methods'),
    'GET, POST, OPTIONS',
    `${label}: expected Access-Control-Allow-Methods: GET, POST, OPTIONS`
  );
  assert.equal(
    response.headers.get('access-control-expose-headers'),
    EXPECTED_EXPOSED_POST_HEADERS,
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
  assert.equal(
    response.headers.get('access-control-allow-credentials'),
    null,
    `${label}: must never emit Access-Control-Allow-Credentials with wildcard origin`
  );
}

async function assertSanitizedPost500(
  response: Response,
  label: string,
  forbiddenTokens: readonly string[] = []
): Promise<void> {
  assert.equal(response.status, 500, `${label}: expected HTTP 500`);
  assertPostSecurityHeaders(response, label);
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

async function assertSanitizedGet500(
  response: Response,
  label: string,
  forbiddenTokens: readonly string[] = []
): Promise<void> {
  assert.equal(response.status, 500, `${label}: expected HTTP 500`);
  assertPublicSecurityHeaders(response, 'no-store', label);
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
    error: 'Failed to load review requests',
  });
}

interface RouteModuleStubs {
  reviewRequests?: Record<string, unknown>;
  apiHandler?: Record<string, unknown>;
  logger?: Record<string, unknown>;
}

async function withStubbedRouteDeps(
  stubs: RouteModuleStubs,
  fn: (route: typeof requestsRoute) => Promise<void>
): Promise<void> {
  const routePath = require.resolve('../requests/route');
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
    const isolatedRoute = require('../requests/route') as typeof requestsRoute;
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

describe('Wave 166: /api/v1/rate/requests hardening (DOS/Rate#5609)', () => {
  it('exports ONLY OPTIONS, GET, and POST handlers and preserves static hygiene', () => {
    assert.deepEqual(Object.keys(requestsRoute).sort(), [
      'GET',
      'OPTIONS',
      'POST',
    ]);
    const src = fs.readFileSync(requestsRouteSourcePath, 'utf8');
    assert.equal(src.includes('\u2014'), false, 'must not contain em-dash');
    assert.equal(src.includes('\u2013'), false, 'must not contain en-dash');
    assert.equal(src.includes('/10'), false, 'must not contain /10');
  });

  describe('1. OPTIONS try/catch, security headers, and base header sanitization', () => {
    it('OPTIONS stays synchronous, 0-arg/1-arg compatible, omits Cache-Control on 204, and emits Vary + nosniff', () => {
      const zeroArgRes = requestsRoute.OPTIONS();
      assert.ok(zeroArgRes instanceof Response);
      assert.equal(zeroArgRes.status, 204);
      assertPublicSecurityHeaders(zeroArgRes, null, 'OPTIONS 0-arg');
      assert.equal(zeroArgRes.headers.get('ratelimit-limit'), '120');
      assert.equal(zeroArgRes.headers.get('ratelimit-policy'), '120;w=60');

      const hostileReq = new Proxy(
        {},
        {
          get() {
            throw new Error('hostile options request getter');
          },
        }
      ) as unknown as Request;
      const oneArgRes = requestsRoute.OPTIONS(hostileReq);
      assert.equal(oneArgRes.status, 204);
      assertPublicSecurityHeaders(oneArgRes, null, 'OPTIONS hostile 1-arg');
    });

    it('OPTIONS catches unexpected throws and returns sanitized 500 no-store even if logger/serializer throw', async () => {
      await withStubbedRouteDeps(
        {
          apiHandler: {
            buildPublicPolicyRateLimitHeaders: () => {
              throw new Error('secret-requests-options-boom-5609');
            },
          },
          logger: {
            createLogger: () => ({
              warn() {},
              error() {
                throw new Error('logger boom 5609');
              },
              info() {},
              debug() {},
            }),
            serializeError: () => {
              throw new Error('serialize boom 5609');
            },
          },
        },
        async (route) => {
          const res = route.OPTIONS();
          assert.equal(res.status, 500);
          assertPublicSecurityHeaders(res, 'no-store', 'OPTIONS catch 500');
          const raw = await res.text();
          assert.equal(
            raw.includes('secret-requests-options-boom-5609'),
            false
          );
          assert.equal(raw.includes('logger boom 5609'), false);
          assert.equal(raw.includes('serialize boom 5609'), false);
          assert.deepEqual(JSON.parse(raw), {
            ok: false,
            error: 'Internal server error',
            code: 'INTERNAL_ERROR',
          });
        }
      );
    });

    it('sanitizes tampered PUBLIC_API_CORS_HEADERS and buildPublicPolicyRateLimitHeaders on OPTIONS and GET', async () => {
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
              'RateLimit-Policy': 'evil\r\nheader',
            }),
          },
          reviewRequests: {
            listReviewRequests: async () => makeHealthyListResult(),
          },
        },
        async (route) => {
          const optRes = route.OPTIONS();
          assert.equal(optRes.status, 204);
          assertPublicSecurityHeaders(optRes, null, 'OPTIONS tampered base');
          assert.equal(optRes.headers.get('set-cookie'), null);
          assert.equal(optRes.headers.get('x-bad-crlf'), null);
          assert.equal(optRes.headers.get('x-injected'), null);
          assert.equal(optRes.headers.get('x-safe-extra'), 'allowed-value');
          assert.equal(optRes.headers.get('ratelimit-limit'), '120');
          assert.equal(optRes.headers.get('ratelimit-policy'), '120;w=60');

          const getRes = await route.GET(
            new NextRequest('https://rate.vn/api/v1/rate/requests?sort=hot')
          );
          assert.equal(getRes.status, 200);
          assertPublicSecurityHeaders(
            getRes,
            EXPECTED_GET_PUBLIC_CACHE_CONTROL,
            'GET tampered base'
          );
          assert.equal(getRes.headers.get('set-cookie'), null);
          assert.equal(getRes.headers.get('x-bad-crlf'), null);
        }
      );
    });
  });

  describe('2. GET request/URL parsing guards, sort/limit sanitization, and jsonApiError fallback', () => {
    it('guards null, non-object, throwing url getter, overlong, control-char, lone-surrogate, and malformed URLs without calling listReviewRequests', async () => {
      let listCalls = 0;
      await withStubbedRouteDeps(
        {
          reviewRequests: {
            listReviewRequests: async () => {
              listCalls += 1;
              return makeHealthyListResult();
            },
          },
        },
        async (route) => {
          const throwingUrlReq = {};
          Object.defineProperty(throwingUrlReq, 'url', {
            enumerable: true,
            get() {
              throw new Error('secret-url-getter-5609');
            },
          });

          const badRequests: ReadonlyArray<readonly [string, unknown]> = [
            ['null request', null],
            ['undefined request', undefined],
            ['primitive request', 'https://rate.vn/api/v1/rate/requests'],
            ['array request', []],
            ['missing url', {}],
            ['empty url', { url: '' }],
            ['non-string url', { url: 12345 }],
            ['invalid url', { url: 'not-a-valid-url' }],
            [
              'overlong url',
              {
                url: `https://rate.vn/api/v1/rate/requests?pad=${'a'.repeat(9_000)}`,
              },
            ],
            [
              'control char in url',
              { url: 'https://rate.vn/api/v1/rate/requests?sort=hot\x00' },
            ],
            [
              'lone surrogate in url',
              { url: 'https://rate.vn/api/v1/rate/requests?sort=hot\uD800' },
            ],
            ['throwing url getter', throwingUrlReq],
          ];

          for (const [label, req] of badRequests) {
            const res = await route.GET(req as NextRequest);
            await assertSanitizedGet500(res, `GET bad req (${label})`, [
              'secret-url-getter-5609',
            ]);
          }
          assert.equal(listCalls, 0);
        }
      );
    });

    it('caps and sanitizes sort and limit query params before invoking listReviewRequests', async () => {
      const seenCalls: Array<{ sort: unknown; limit: unknown }> = [];
      await withStubbedRouteDeps(
        {
          reviewRequests: {
            listReviewRequests: async (opts: {
              sort?: unknown;
              limit?: unknown;
            }) => {
              seenCalls.push({ sort: opts.sort, limit: opts.limit });
              return makeHealthyListResult({
                sort: typeof opts.sort === 'string' ? opts.sort : 'hot',
              });
            },
          },
        },
        async (route) => {
          const cases: ReadonlyArray<{
            readonly label: string;
            readonly query: string;
            readonly expectedSort: string;
            readonly expectedLimit: number | undefined;
          }> = [
            {
              label: 'valid bounty + limit=10',
              query: '?sort=bounty&limit=10',
              expectedSort: 'bounty',
              expectedLimit: 10,
            },
            {
              label: 'uppercase NEWEST + padded limit',
              query: '?sort=%20NEWEST%20&limit=%2025%20',
              expectedSort: 'newest',
              expectedLimit: 25,
            },
            {
              label: 'limit=0 clamps to 1',
              query: '?sort=answered&limit=0',
              expectedSort: 'answered',
              expectedLimit: 1,
            },
            {
              label: 'limit=999 clamps to 50',
              query: '?sort=hot&limit=999',
              expectedSort: 'hot',
              expectedLimit: 50,
            },
            {
              label: 'leading-zero limit parses accurately',
              query: '?sort=hot&limit=000012',
              expectedSort: 'hot',
              expectedLimit: 12,
            },
            {
              label: 'huge numeric limit within 16 chars clamps to 50',
              query: '?sort=hot&limit=999999999999',
              expectedSort: 'hot',
              expectedLimit: 50,
            },
            {
              label: 'overlong sort and limit fall back cleanly',
              query: `?sort=${'b'.repeat(64)}&limit=${'9'.repeat(40)}`,
              expectedSort: 'hot',
              expectedLimit: undefined,
            },
            {
              label: 'negative/float/non-numeric limits become undefined',
              query: '?sort=unknown&limit=-5',
              expectedSort: 'hot',
              expectedLimit: undefined,
            },
            {
              label: 'float limit becomes undefined',
              query: '?sort=hot&limit=1.5',
              expectedSort: 'hot',
              expectedLimit: undefined,
            },
            {
              label: 'control chars in sort/limit fall back cleanly',
              query: '?sort=bounty%00&limit=10%0A',
              expectedSort: 'hot',
              expectedLimit: undefined,
            },
            {
              label: 'missing query params',
              query: '',
              expectedSort: 'hot',
              expectedLimit: undefined,
            },
          ];

          for (const tc of cases) {
            seenCalls.length = 0;
            const res = await route.GET(
              new NextRequest(`https://rate.vn/api/v1/rate/requests${tc.query}`)
            );
            assert.equal(res.status, 200, tc.label);
            assert.equal(seenCalls.length, 1, tc.label);
            assert.deepEqual(
              seenCalls[0],
              { sort: tc.expectedSort, limit: tc.expectedLimit },
              tc.label
            );
          }
        }
      );
    });

    it('falls back to hot when normalizeRequestSort throws or returns an invalid sort', async () => {
      const seenSorts: unknown[] = [];
      await withStubbedRouteDeps(
        {
          reviewRequests: {
            normalizeRequestSort: () => {
              throw new Error('normalize boom');
            },
            listReviewRequests: async (opts: { sort?: unknown }) => {
              seenSorts.push(opts.sort);
              return makeHealthyListResult();
            },
          },
        },
        async (route) => {
          const res = await route.GET(
            new NextRequest('https://rate.vn/api/v1/rate/requests?sort=bounty')
          );
          assert.equal(res.status, 200);
          assert.deepEqual(seenSorts, ['hot']);
        }
      );
    });

    it('falls back safely with 500 no-store when jsonApiError throws or returns invalid responses in GET', async () => {
      for (const badFactory of [
        () => {
          throw new Error('secret-jsonApiError-throw-5609');
        },
        () => null,
        () => NextResponse.json({ ok: true }, { status: 200 }),
      ]) {
        await withStubbedRouteDeps(
          {
            apiHandler: {
              jsonApiError: badFactory,
            },
            reviewRequests: {
              listReviewRequests: async () => {
                throw new Error('secret-list-boom-5609');
              },
            },
          },
          async (route) => {
            const res = await route.GET(
              new NextRequest('https://rate.vn/api/v1/rate/requests')
            );
            await assertSanitizedGet500(res, 'GET jsonApiError fallback', [
              'secret-jsonApiError-throw-5609',
              'secret-list-boom-5609',
            ]);
          }
        );
      }
    });
  });

  describe('3. GET CDN cache guard and listReviewRequests envelope validation', () => {
    it('emits GET_CACHE_HEADERS ONLY on healthy validated results and preserves exact GET response shape', async () => {
      for (const primaryReadFailed of [false, undefined] as const) {
        await withStubbedRouteDeps(
          {
            reviewRequests: {
              listReviewRequests: async () => {
                const payload = makeHealthyListResult({
                  totalOpenCount: 7,
                  sort: 'newest',
                });
                if (primaryReadFailed === undefined) {
                  delete payload.primaryReadFailed;
                } else {
                  payload.primaryReadFailed = primaryReadFailed;
                }
                return payload;
              },
            },
          },
          async (route) => {
            const res = await route.GET(
              new NextRequest(
                'https://rate.vn/api/v1/rate/requests?sort=newest'
              )
            );
            assert.equal(res.status, 200);
            assertPublicSecurityHeaders(
              res,
              EXPECTED_GET_PUBLIC_CACHE_CONTROL,
              `healthy GET primaryReadFailed=${String(primaryReadFailed)}`
            );
            const body = (await res.json()) as Record<string, unknown>;
            assert.deepEqual(Object.keys(body).sort(), [
              'degraded',
              'ok',
              'primary_read_failed',
              'requests',
              'schema_ready',
              'sort',
              'top_respondents',
              'total_open_count',
            ]);
            assert.equal(body.ok, true);
            assert.equal(body.sort, 'newest');
            assert.equal(body.schema_ready, true);
            assert.equal(body.degraded, false);
            assert.equal(body.primary_read_failed, false);
            assert.equal(body.total_open_count, 7);
            assert.ok(Array.isArray(body.requests));
            assert.ok(Array.isArray(body.top_respondents));
          }
        );
      }
    });

    it('emits Cache-Control: no-store when primaryReadFailed === true even if schemaReady === true and degraded === false', async () => {
      const nonCacheableFlags: ReadonlyArray<{
        readonly label: string;
        readonly overrides: Record<string, unknown>;
      }> = [
        {
          label:
            'primaryReadFailed=true despite schemaReady=true degraded=false',
          overrides: {
            schemaReady: true,
            degraded: false,
            primaryReadFailed: true,
          },
        },
        {
          label: 'schemaReady=false',
          overrides: {
            schemaReady: false,
            degraded: false,
            primaryReadFailed: false,
          },
        },
        {
          label: 'degraded=true',
          overrides: {
            schemaReady: true,
            degraded: true,
            primaryReadFailed: false,
          },
        },
      ];

      for (const tc of nonCacheableFlags) {
        await withStubbedRouteDeps(
          {
            reviewRequests: {
              listReviewRequests: async () =>
                makeHealthyListResult(tc.overrides),
            },
          },
          async (route) => {
            const res = await route.GET(
              new NextRequest('https://rate.vn/api/v1/rate/requests?sort=hot')
            );
            assert.equal(res.status, 200, tc.label);
            assertPublicSecurityHeaders(res, 'no-store', tc.label);
            const body = (await res.json()) as Record<string, unknown>;
            assert.equal(body.ok, true, tc.label);
            assert.equal(
              body.primary_read_failed,
              tc.overrides.primaryReadFailed === true,
              tc.label
            );
          }
        );
      }
    });

    it('fails closed with 500 no-store on malformed listReviewRequests envelopes, non-boolean flags, non-finite counts, or unsafe arrays', async () => {
      const revoked = Proxy.revocable(makeHealthyListResult(), {});
      revoked.revoke();

      const throwingGetterResult = makeHealthyListResult();
      Object.defineProperty(throwingGetterResult, 'schemaReady', {
        enumerable: true,
        get() {
          throw new Error('secret-list-getter-5609');
        },
      });

      const protoEnvelope = JSON.parse(
        JSON.stringify(makeHealthyListResult())
      ) as Record<string, unknown>;
      Object.defineProperty(protoEnvelope, '__proto__', {
        value: { polluted: true },
        enumerable: true,
        configurable: true,
      });

      const toJsonEnvelope = {
        ...makeHealthyListResult(),
        toJSON: () => ({ hijacked: true }),
      };

      const sparseRequests = new Array(2);
      const throwingItemRequests: unknown[] = [];
      Object.defineProperty(throwingItemRequests, 0, {
        enumerable: true,
        get() {
          throw new Error('secret-item-getter-5609');
        },
      });

      const poisonedItem = JSON.parse('{"id":"x","__proto__":{"p":1}}');

      const malformedEnvelopes: ReadonlyArray<readonly [string, unknown]> = [
        ['null', null],
        ['undefined', undefined],
        ['primitive string', 'ok'],
        ['array', []],
        ['class instance', new Date()],
        ['revoked proxy', revoked.proxy],
        ['throwing getter', throwingGetterResult],
        ['own __proto__', protoEnvelope],
        ['own toJSON', toJsonEnvelope],
        ['ok: false', makeHealthyListResult({ ok: false })],
        ['ok: "true"', makeHealthyListResult({ ok: 'true' })],
        [
          'non-boolean schemaReady string',
          makeHealthyListResult({ schemaReady: 'true' }),
        ],
        [
          'non-boolean schemaReady number',
          makeHealthyListResult({ schemaReady: 1 }),
        ],
        [
          'non-boolean degraded undefined',
          makeHealthyListResult({ degraded: undefined }),
        ],
        [
          'non-boolean degraded null',
          makeHealthyListResult({ degraded: null }),
        ],
        ['non-boolean degraded 0', makeHealthyListResult({ degraded: 0 })],
        [
          'non-boolean primaryReadFailed string',
          makeHealthyListResult({ primaryReadFailed: 'true' }),
        ],
        [
          'non-boolean primaryReadFailed number',
          makeHealthyListResult({ primaryReadFailed: 1 }),
        ],
        [
          'non-boolean primaryReadFailed null',
          makeHealthyListResult({ primaryReadFailed: null }),
        ],
        ['requests null', makeHealthyListResult({ requests: null })],
        ['requests object', makeHealthyListResult({ requests: {} })],
        [
          'requests sparse array',
          makeHealthyListResult({ requests: sparseRequests }),
        ],
        [
          'requests throwing element getter',
          makeHealthyListResult({ requests: throwingItemRequests }),
        ],
        [
          'requests item with own __proto__',
          makeHealthyListResult({ requests: [poisonedItem] }),
        ],
        [
          'requests item with own toJSON',
          makeHealthyListResult({
            requests: [{ id: '1', toJSON: () => 'pwn' }],
          }),
        ],
        [
          'topRespondents null',
          makeHealthyListResult({ topRespondents: null }),
        ],
        [
          'topRespondents string',
          makeHealthyListResult({ topRespondents: '[]' }),
        ],
        [
          'totalOpenCount NaN',
          makeHealthyListResult({ totalOpenCount: Number.NaN }),
        ],
        [
          'totalOpenCount Infinity',
          makeHealthyListResult({ totalOpenCount: Number.POSITIVE_INFINITY }),
        ],
        [
          'totalOpenCount negative',
          makeHealthyListResult({ totalOpenCount: -1 }),
        ],
        ['totalOpenCount -0', makeHealthyListResult({ totalOpenCount: -0 })],
        [
          'totalOpenCount float',
          makeHealthyListResult({ totalOpenCount: 1.5 }),
        ],
        [
          'totalOpenCount string',
          makeHealthyListResult({ totalOpenCount: '5' }),
        ],
        ['invalid sort', makeHealthyListResult({ sort: 'evil' })],
      ];

      for (const [label, envelope] of malformedEnvelopes) {
        await withStubbedRouteDeps(
          {
            reviewRequests: {
              listReviewRequests: async () => envelope,
            },
          },
          async (route) => {
            const res = await route.GET(
              new NextRequest('https://rate.vn/api/v1/rate/requests?sort=hot')
            );
            await assertSanitizedGet500(res, `malformed GET (${label})`, [
              'secret-list-getter-5609',
              'secret-item-getter-5609',
            ]);
          }
        );
      }
    });
  });

  describe('4. POST body rejection (arrays, primitives, non-plain, prototype-polluting) and parsedBody envelope', () => {
    it('rejects JSON arrays, primitives, prototype-polluting JSON, and deeply nested payloads with 400 BEFORE calling createReviewRequest', async () => {
      let createCalls = 0;
      await withStubbedRouteDeps(
        {
          reviewRequests: {
            authenticateReviewRequestUser: async () => makeAuthOk(),
            checkReviewRequestCreateRateLimit: () => makeAllowedLimit(),
            createReviewRequest: async () => {
              createCalls += 1;
              return makeSuccessCreateResult();
            },
          },
        },
        async (route) => {
          const deeplyNested = Array.from({ length: 12 }).reduce<unknown>(
            (acc) => ({ nested: acc }),
            { requested_title: 'Deep' }
          );

          const rejectedBodies: ReadonlyArray<readonly [string, string]> = [
            ['empty array', '[]'],
            ['object array', '[{"requested_title":"Sony"}]'],
            ['string primitive', '"hello"'],
            ['number primitive', '42'],
            ['boolean true', 'true'],
            ['boolean false', 'false'],
            ['null literal', 'null'],
            [
              'top-level __proto__',
              '{"requested_title":"Sony","__proto__":{"admin":true}}',
            ],
            [
              'top-level constructor',
              '{"requested_title":"Sony","constructor":{"prototype":{"admin":true}}}',
            ],
            [
              'top-level prototype',
              '{"requested_title":"Sony","prototype":{"admin":true}}',
            ],
            [
              'nested __proto__',
              '{"requested_title":"Sony","meta":{"__proto__":{"admin":true}}}',
            ],
            [
              'nested array with __proto__',
              '{"requested_title":"Sony","items":[{"__proto__":{"admin":true}}]}',
            ],
            ['own toJSON key', '{"requested_title":"Sony","toJSON":"hijack"}'],
            ['excessive nesting depth', JSON.stringify(deeplyNested)],
          ];

          for (const [label, bodyText] of rejectedBodies) {
            const res = await route.POST(makePostRequest(bodyText));
            assert.equal(res.status, 400, `${label}: expected HTTP 400`);
            assertPostSecurityHeaders(res, `POST rejected body (${label})`);
            const json = (await res.json()) as { ok?: boolean; error?: string };
            assert.equal(json.ok, false, label);
            assert.equal(json.error, 'Invalid JSON body.', label);
          }

          assert.equal(
            createCalls,
            0,
            'createReviewRequest must never be invoked for rejected bodies'
          );
        }
      );
    });

    it('rejects non-plain parsedBody.value instances (Date, Map, custom class) with 400 before createReviewRequest', async () => {
      class CustomPayload {
        requested_title = 'Sony';
      }
      let createCalls = 0;

      for (const [label, nonPlainValue] of [
        ['Date instance', new Date()],
        ['Map instance', new Map()],
        ['Set instance', new Set()],
        ['RegExp instance', /abc/],
        ['custom class instance', new CustomPayload()],
        ['array value', ['Sony']],
        ['primitive value', 123],
      ] as const) {
        await withStubbedRouteDeps(
          {
            apiHandler: {
              readBoundedJsonBody: async () => ({
                tooLarge: false,
                value: nonPlainValue,
              }),
            },
            reviewRequests: {
              authenticateReviewRequestUser: async () => makeAuthOk(),
              checkReviewRequestCreateRateLimit: () => makeAllowedLimit(),
              createReviewRequest: async () => {
                createCalls += 1;
                return makeSuccessCreateResult();
              },
            },
          },
          async (route) => {
            const res = await route.POST(makePostRequest());
            assert.equal(res.status, 400, `${label}: expected 400`);
            assertPostSecurityHeaders(res, `POST non-plain (${label})`);
          }
        );
      }
      assert.equal(createCalls, 0);
    });

    it('validates readBoundedJsonBody envelope shape and fails closed with 500 on malformed envelopes', async () => {
      let createCalls = 0;
      const throwingTooLarge = {};
      Object.defineProperty(throwingTooLarge, 'tooLarge', {
        enumerable: true,
        get() {
          throw new Error('secret-tooLarge-getter-5609');
        },
      });
      const throwingValue = { tooLarge: false };
      Object.defineProperty(throwingValue, 'value', {
        enumerable: true,
        get() {
          throw new Error('secret-value-getter-5609');
        },
      });

      const malformedParsedBodies: ReadonlyArray<readonly [string, unknown]> = [
        ['null', null],
        ['array', []],
        ['primitive', 'bad'],
        ['missing tooLarge', { value: { requested_title: 'Test' } }],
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
              checkReviewRequestCreateRateLimit: () => makeAllowedLimit(),
              createReviewRequest: async () => {
                createCalls += 1;
                return makeSuccessCreateResult();
              },
            },
          },
          async (route) => {
            const res = await route.POST(makePostRequest());
            await assertSanitizedPost500(res, `POST parsedBody (${label})`, [
              'secret-tooLarge-getter-5609',
              'secret-value-getter-5609',
            ]);
          }
        );
      }
      assert.equal(createCalls, 0);
    });

    it('falls back safely with 400 private no-store when jsonApiError throws on POST invalid body', async () => {
      await withStubbedRouteDeps(
        {
          apiHandler: {
            jsonApiError: () => {
              throw new Error('secret-post-jsonApiError-5609');
            },
          },
          reviewRequests: {
            authenticateReviewRequestUser: async () => makeAuthOk(),
            checkReviewRequestCreateRateLimit: () => makeAllowedLimit(),
          },
        },
        async (route) => {
          const res = await route.POST(makePostRequest('["not-an-object"]'));
          assert.equal(res.status, 400);
          assertPostSecurityHeaders(res, 'POST jsonApiError fallback 400');
          const raw = await res.text();
          assert.equal(raw.includes('secret-post-jsonApiError-5609'), false);
          assert.deepEqual(JSON.parse(raw), {
            ok: false,
            error: 'Invalid JSON body.',
          });
        }
      );
    });
  });

  describe('5. POST auth, rate-limit Retry-After clamping, createReviewRequest envelopes, ensurePrivateNoStore, and catch hygiene', () => {
    it('fails closed with 500 on malformed auth envelopes and hardens rejected auth responses via ensurePrivateNoStore', async () => {
      const malformedAuths: ReadonlyArray<readonly [string, unknown]> = [
        ['null auth', null],
        ['array auth', []],
        ['missing ok', { userId: USER_ID }],
        ['non-boolean ok', { ok: 'true', userId: USER_ID }],
        ['ok:false missing response', { ok: false }],
        ['ok:false non-Response', { ok: false, response: { status: 401 } }],
        [
          'ok:false 200 status',
          {
            ok: false,
            response: NextResponse.json({ ok: true }, { status: 200 }),
          },
        ],
        ['ok:true empty userId', makeAuthOk({ userId: '   ' })],
        ['ok:true overlong userId', makeAuthOk({ userId: 'u'.repeat(200) })],
        ['ok:true control char userId', makeAuthOk({ userId: `${USER_ID}\n` })],
        ['ok:true invalid email', makeAuthOk({ email: 'bad\r\n@example.com' })],
        ['ok:true missing user', { ok: true, userId: USER_ID, email: null }],
        ['ok:true non-plain user', makeAuthOk({ user: new Date() })],
      ];

      for (const [label, authVal] of malformedAuths) {
        await withStubbedRouteDeps(
          {
            reviewRequests: {
              authenticateReviewRequestUser: async () => authVal,
            },
          },
          async (route) => {
            const res = await route.POST(makePostRequest());
            await assertSanitizedPost500(res, `POST malformed auth (${label})`);
          }
        );
      }

      // Valid 401 response with poisoned headers AND immutable headers fallback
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
          assertPostSecurityHeaders(res, 'POST immutable auth 401 clone');
        }
      );

      // Completely broken headers getter falls back to sanitized 500
      const brokenHeadersRes = new Response(null, { status: 401 });
      Object.defineProperty(brokenHeadersRes, 'headers', {
        get() {
          throw new Error('secret-broken-headers-5609');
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
          await assertSanitizedPost500(res, 'POST broken auth headers 500', [
            'secret-broken-headers-5609',
          ]);
        }
      );
    });

    it('validates rate-limit envelopes, clamps Retry-After (1..86400), and enforces security headers on 429 and 201', async () => {
      const malformedLimits: ReadonlyArray<readonly [string, unknown]> = [
        ['null limit', null],
        ['array limit', []],
        ['missing allowed', { limit: 10, remaining: 9 }],
        ['non-boolean allowed', { allowed: 'true', limit: 10, remaining: 9 }],
        [
          'own __proto__ limit',
          JSON.parse('{"allowed":true,"__proto__":{"a":1}}'),
        ],
      ];

      for (const [label, limitVal] of malformedLimits) {
        await withStubbedRouteDeps(
          {
            reviewRequests: {
              authenticateReviewRequestUser: async () => makeAuthOk(),
              checkReviewRequestCreateRateLimit: () => limitVal,
            },
          },
          async (route) => {
            const res = await route.POST(makePostRequest());
            await assertSanitizedPost500(
              res,
              `POST malformed limit (${label})`
            );
          }
        );
      }

      const clampCases: ReadonlyArray<{
        readonly label: string;
        readonly limitEnvelope: Record<string, unknown>;
        readonly expectedRetryAfter: string;
      }> = [
        {
          label: 'huge retryAfterSeconds clamps to 86400',
          limitEnvelope: {
            allowed: false,
            limit: 10,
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
            limit: 10,
            remaining: 0,
            resetSeconds: 0.2,
            retryAfterSeconds: 0.2,
          },
          expectedRetryAfter: '1',
        },
        {
          label:
            'negative/NaN retryAfterSeconds falls back to default window 600',
          limitEnvelope: {
            allowed: false,
            limit: 10,
            remaining: 0,
            resetSeconds: -50,
            retryAfterSeconds: Number.NaN,
          },
          expectedRetryAfter: String(REVIEW_REQUEST_CREATE_WINDOW_SECONDS),
        },
        {
          label: 'Infinity retryAfterSeconds falls back to resetSeconds',
          limitEnvelope: {
            allowed: false,
            limit: 10,
            remaining: 0,
            resetSeconds: 45,
            retryAfterSeconds: Number.POSITIVE_INFINITY,
          },
          expectedRetryAfter: '45',
        },
      ];

      for (const tc of clampCases) {
        await withStubbedRouteDeps(
          {
            reviewRequests: {
              authenticateReviewRequestUser: async () => makeAuthOk(),
              checkReviewRequestCreateRateLimit: () => tc.limitEnvelope,
            },
          },
          async (route) => {
            const res = await route.POST(makePostRequest());
            assert.equal(res.status, 429, tc.label);
            assertPostSecurityHeaders(res, tc.label);
            assert.equal(
              res.headers.get('retry-after'),
              tc.expectedRetryAfter,
              tc.label
            );
            assert.equal(
              res.headers.get('ratelimit-policy'),
              '10;w=600',
              `${tc.label}: 429 must emit canonical RateLimit-Policy`
            );
          }
        );
      }

      // Allowed path sanitizes poisoned buildRateLimitHeaders
      await withStubbedRouteDeps(
        {
          apiHandler: {
            buildRateLimitHeaders: () => ({
              'Cache-Control': 'public, max-age=3600',
              'Set-Cookie': 'hijack=1',
              'RateLimit-Remaining': 'not-a-number',
            }),
          },
          reviewRequests: {
            authenticateReviewRequestUser: async () => makeAuthOk(),
            checkReviewRequestCreateRateLimit: () =>
              makeAllowedLimit({ remaining: 7 }),
            createReviewRequest: async () => makeSuccessCreateResult(),
          },
        },
        async (route) => {
          const res = await route.POST(makePostRequest());
          assert.equal(res.status, 201);
          assertPostSecurityHeaders(res, 'POST 201 poisoned rateLimit headers');
          assert.equal(res.headers.get('set-cookie'), null);
          assert.equal(res.headers.get('ratelimit-remaining'), '7');
        }
      );
    });

    it('validates createReviewRequest result envelopes and clamps error status to 400..599', async () => {
      const malformedResults: ReadonlyArray<readonly [string, unknown]> = [
        ['null result', null],
        ['array result', []],
        ['non-plain Date', new Date()],
        ['missing ok', { request: makeSampleRequestItem(), watching: true }],
        [
          'non-boolean ok',
          { ok: 'true', request: makeSampleRequestItem(), watching: true },
        ],
        ['own __proto__ result', JSON.parse('{"ok":true,"__proto__":{"p":1}}')],
        [
          'own toJSON result',
          {
            ok: true,
            request: makeSampleRequestItem(),
            watching: true,
            toJSON: () => ({}),
          },
        ],
        [
          'ok:true non-plain request',
          { ok: true, request: null, watching: true },
        ],
        [
          'ok:true missing request.id',
          { ok: true, request: { requested_title: 'X' }, watching: true },
        ],
        [
          'ok:true empty request.id',
          { ok: true, request: { id: '   ' }, watching: true },
        ],
        [
          'ok:true non-boolean watching',
          { ok: true, request: makeSampleRequestItem(), watching: 'yes' },
        ],
        [
          'ok:true poisoned request __proto__',
          {
            ok: true,
            request: JSON.parse(`{"id":"${REQUEST_ID}","__proto__":{"x":1}}`),
            watching: true,
          },
        ],
      ];

      for (const [label, resVal] of malformedResults) {
        await withStubbedRouteDeps(
          {
            reviewRequests: {
              authenticateReviewRequestUser: async () => makeAuthOk(),
              checkReviewRequestCreateRateLimit: () => makeAllowedLimit(),
              createReviewRequest: async () => resVal,
            },
          },
          async (route) => {
            const res = await route.POST(makePostRequest());
            await assertSanitizedPost500(
              res,
              `POST malformed result (${label})`
            );
          }
        );
      }

      const errorResultCases: ReadonlyArray<{
        readonly label: string;
        readonly raw: Record<string, unknown>;
        readonly expectedStatus: number;
        readonly expectedCode: string;
        readonly expectedError: string;
      }> = [
        {
          label: 'valid 400 preserved',
          raw: {
            ok: false,
            status: 400,
            code: 'INVALID_INPUT',
            error: 'Title is too short.',
          },
          expectedStatus: 400,
          expectedCode: 'INVALID_INPUT',
          expectedError: 'Title is too short.',
        },
        {
          label: 'valid 503 preserved',
          raw: {
            ok: false,
            status: 503,
            code: 'WRITE_UNAVAILABLE',
            error: 'Temporarily unavailable.',
          },
          expectedStatus: 503,
          expectedCode: 'WRITE_UNAVAILABLE',
          expectedError: 'Temporarily unavailable.',
        },
        {
          label: '200 error status clamped to 500',
          raw: { ok: false, status: 200, code: 'WEIRD_OK', error: 'Bad' },
          expectedStatus: 500,
          expectedCode: 'WEIRD_OK',
          expectedError: 'Bad',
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
          expectedError: 'Unable to submit review request right now.',
        },
        {
          label: 'NaN/-0/0 error status clamped to 500',
          raw: { ok: false, status: Number.NaN, code: '', error: 123 },
          expectedStatus: 500,
          expectedCode: 'INTERNAL_ERROR',
          expectedError: 'Unable to submit review request right now.',
        },
      ];

      for (const tc of errorResultCases) {
        await withStubbedRouteDeps(
          {
            reviewRequests: {
              authenticateReviewRequestUser: async () => makeAuthOk(),
              checkReviewRequestCreateRateLimit: () => makeAllowedLimit(),
              createReviewRequest: async () => tc.raw,
            },
          },
          async (route) => {
            const res = await route.POST(makePostRequest());
            assert.equal(res.status, tc.expectedStatus, tc.label);
            assertPostSecurityHeaders(res, tc.label);
            assert.deepEqual(await res.json(), {
              ok: false,
              code: tc.expectedCode,
              error: tc.expectedError,
            });
          }
        );
      }
    });

    it('uses fresh sanitized headers in POST catch even when upstream mutates passed headers and logger/serializer throw', async () => {
      await withStubbedRouteDeps(
        {
          reviewRequests: {
            authenticateReviewRequestUser: async (
              _req: unknown,
              _action: unknown,
              headers?: Record<string, string>
            ) => {
              if (headers) {
                headers['Cache-Control'] = 'public, max-age=99999';
                headers['Set-Cookie'] = 'pwned=1';
              }
              throw new Error('secret-mutating-auth-throw-5609');
            },
          },
          logger: {
            createLogger: () => ({
              warn() {},
              error() {
                throw new Error('secret-logger-throw-5609');
              },
              info() {},
              debug() {},
            }),
            serializeError: () => {
              throw new Error('secret-serializer-throw-5609');
            },
          },
        },
        async (route) => {
          const res = await route.POST(makePostRequest());
          await assertSanitizedPost500(res, 'POST catch fresh headers', [
            'secret-mutating-auth-throw-5609',
            'secret-logger-throw-5609',
            'secret-serializer-throw-5609',
          ]);
          assert.equal(res.headers.get('set-cookie'), null);
        }
      );
    });
  });
});
