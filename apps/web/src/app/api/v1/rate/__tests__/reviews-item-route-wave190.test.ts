/**
 * Wave 190 regression suite (DOS/Rate#5934):
 * Verifies API hardening parity for OPTIONS, PATCH, and DELETE
 * `/api/v1/rate/reviews/[id]`:
 * - Explicit REVIEW_ITEM_CORS_HEADERS (no PUBLIC_API_CORS_HEADERS spread,
 *   never 120;w=60), X-Content-Type-Options: nosniff,
 *   Cache-Control: private, no-store, RateLimit-Policy: 15;w=60, and
 *   Access-Control-Expose-Headers including Retry-After and RateLimit-*.
 * - Fail-fast request URL validation (non-string/throwing request.url,
 *   > 8,192 length, > 64 query params, control chars, lone surrogates)
 *   returning 400 INVALID_REQUEST_URL before params, body parsing, auth,
 *   or rate limiting.
 * - Live BoundedSlidingWindowRateLimiter.check() RateLimit-* headers on
 *   post-limiter 200/4xx/5xx responses and live resetSeconds/limit on 429.
 * - Outer catch 503 SERVICE_UNAVAILABLE classification (bounded cause chain
 *   depth 4, prototype/revoked-Proxy safe) preserving headers and live
 *   RateLimit-* state vs fail-closed 500.
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import Module from 'node:module';
import { dirname, join } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { NextRequest, NextResponse } from 'next/server';
import { RateDataUnavailableError } from '@/lib/rate-api';
import * as reviewItemRoute from '../reviews/[id]/route';

const REVIEW_ID = 'aaaaaaaa-bbbb-4ccc-8ddd-593400000001';
const MASTER_ID = '99999999-8888-4777-8666-593400000001';
const BASE_URL = `https://rate.vn/api/v1/rate/reviews/${REVIEW_ID}`;
const PARAMS_64 = Array.from({ length: 64 }, (_, i) => `k${i}=1`).join('&');
const PARAMS_65 = Array.from({ length: 65 }, (_, i) => `k${i}=1`).join('&');

const EXPECTED_EXPOSE_HEADERS =
  'Retry-After, RateLimit-Limit, RateLimit-Remaining, RateLimit-Reset, RateLimit-Policy';
const EXPECTED_EDIT_OUTAGE_ERROR =
  'Dịch vụ chỉnh sửa đánh giá tạm thời không khả dụng, vui lòng thử lại sau.';
const EXPECTED_DELETE_OUTAGE_ERROR =
  'Dịch vụ xóa đánh giá tạm thời không khả dụng, vui lòng thử lại sau.';

let userSeq = 0;
function nextUserId(): string {
  userSeq += 1;
  return `11111111-2222-4333-8444-5934${String(userSeq).padStart(8, '0')}`;
}

function makeRevokedProxy<T extends object>(target: T): T {
  const { proxy, revoke } = Proxy.revocable(target, {});
  revoke();
  return proxy;
}

function makeSizedUrl(baseUrl: string, targetLength: number): string {
  const prefix = `${baseUrl}?pad=`;
  const url = `${prefix}${'a'.repeat(targetLength - prefix.length)}`;
  assert.equal(url.length, targetLength);
  return url;
}

function routeContext(id = REVIEW_ID): { params: Promise<{ id: string }> } {
  return { params: Promise.resolve({ id }) };
}

function makeValidV1Body(
  overrides: Record<string, unknown> = {}
): Record<string, unknown> {
  return {
    ratingStar: 5,
    comment: 'Updated community review comment with plenty of detail.',
    criteriaRatings: {
      screen: 5,
      performance: 4,
      camera: 4,
      battery: 5,
      value: 4,
    },
    ...overrides,
  };
}

function makeValidV2Body(
  overrides: Record<string, unknown> = {}
): Record<string, unknown> {
  return {
    masterProductId: MASTER_ID,
    formVersion: 2,
    criteriaRatings: {
      performance: 4.5,
      camera: 4,
      battery: 5,
      display: 4,
      value: 4,
    },
    verdict: 'Very solid daily driver with reliable battery life.',
    pros: ['Long battery life across a full day of mixed usage'],
    cons: ['Price is slightly higher than direct peers'],
    ...overrides,
  };
}

function makeMutationRecord(
  overrides: Record<string, unknown> = {}
): Record<string, unknown> {
  return {
    id: REVIEW_ID,
    master_product_id: MASTER_ID,
    item_id: null,
    author_name: 'Tester',
    rating_star: 5,
    comment: 'Updated community review comment with plenty of detail.',
    reviewer_type: 'user',
    criteria_ratings: {
      screen: 5,
      performance: 4,
      camera: 4,
      battery: 5,
      value: 4,
    },
    verdict: 'unanalyzed',
    flag_verdict: 'unanalyzed',
    flag_category: null,
    include_in_rating: false,
    helpfulness_weight: 0,
    created_at: '2026-12-27T00:00:00Z',
    edited_at: '2026-12-28T00:00:00Z',
    ...overrides,
  };
}

function makePatchRequest(
  body: unknown = makeValidV1Body(),
  options: {
    readonly url?: string;
    readonly headers?: Record<string, string>;
  } = {}
): NextRequest {
  return new NextRequest(options.url ?? BASE_URL, {
    method: 'PATCH',
    headers: {
      'content-type': 'application/json',
      authorization: 'Bearer wave190-token',
      ...options.headers,
    },
    body: typeof body === 'string' ? body : JSON.stringify(body),
  });
}

function makeDeleteRequest(
  options: {
    readonly url?: string;
    readonly headers?: Record<string, string>;
  } = {}
): NextRequest {
  return new NextRequest(options.url ?? BASE_URL, {
    method: 'DELETE',
    headers: {
      authorization: 'Bearer wave190-token',
      ...options.headers,
    },
  });
}

function assertReviewItemSecurityHeaders(
  res: Response,
  expectedStatus: number,
  label: string,
  options: {
    readonly allowLongReset?: boolean;
    readonly expectedPolicy?: string;
  } = {}
): void {
  assert.equal(res.status, expectedStatus, `${label}: unexpected status`);
  assert.equal(
    res.headers.get('cache-control'),
    'private, no-store',
    `${label}: expected Cache-Control: private, no-store`
  );
  assert.equal(
    res.headers.get('x-content-type-options'),
    'nosniff',
    `${label}: expected X-Content-Type-Options: nosniff`
  );
  assert.equal(
    res.headers.get('access-control-allow-origin'),
    '*',
    `${label}: expected Access-Control-Allow-Origin: *`
  );
  assert.equal(
    res.headers.get('access-control-allow-methods'),
    'PATCH, DELETE, OPTIONS',
    `${label}: expected Access-Control-Allow-Methods: PATCH, DELETE, OPTIONS`
  );
  assert.equal(
    res.headers.get('access-control-allow-headers'),
    'Content-Type, Authorization, X-Rate-Extension-Version',
    `${label}: expected Access-Control-Allow-Headers`
  );
  const expose = res.headers.get('access-control-expose-headers') ?? '';
  for (const required of [
    'Retry-After',
    'RateLimit-Limit',
    'RateLimit-Remaining',
    'RateLimit-Reset',
    'RateLimit-Policy',
  ]) {
    assert.ok(
      expose.includes(required),
      `${label}: Access-Control-Expose-Headers ("${expose}") must include ${required}`
    );
  }
  assert.equal(
    res.headers.get('ratelimit-limit'),
    '15',
    `${label}: expected RateLimit-Limit: 15 (never 120)`
  );
  const expectedPolicy = options.expectedPolicy ?? '15;w=60';
  assert.equal(
    res.headers.get('ratelimit-policy'),
    expectedPolicy,
    `${label}: expected RateLimit-Policy: ${expectedPolicy} (never 120;w=60)`
  );
  const remaining = Number(res.headers.get('ratelimit-remaining'));
  assert.ok(
    Number.isInteger(remaining) && remaining >= 0 && remaining <= 15,
    `${label}: invalid RateLimit-Remaining (${res.headers.get('ratelimit-remaining')})`
  );
  const reset = Number(res.headers.get('ratelimit-reset'));
  const maxReset = options.allowLongReset ? 86_400 : 60;
  assert.ok(
    Number.isInteger(reset) && reset >= 1 && reset <= maxReset,
    `${label}: invalid RateLimit-Reset (${res.headers.get('ratelimit-reset')})`
  );
}

interface ReviewItemRouteStubs {
  userId?: string;
  rpcHandler?: (
    rpcName: string,
    args: unknown
  ) => Promise<{ data: unknown; error: unknown; status: number }>;
  requestAuth?: Record<string, unknown>;
  serverRate?: Record<string, unknown>;
  apiHandler?: Record<string, unknown>;
  isrGuards?: Record<string, unknown>;
  moderation?: Record<string, unknown>;
  revalidation?: Record<string, unknown>;
  nextServer?: Record<string, unknown>;
}

async function withStubbedReviewItemRoute(
  stubs: ReviewItemRouteStubs,
  fn: (route: typeof reviewItemRoute) => Promise<void>
): Promise<void> {
  const routePath = require.resolve('../reviews/[id]/route');
  const realRequestAuth = require('@/server/rate/request-auth') as Record<
    string,
    unknown
  >;
  const realServerRate = require('@/server/rate') as Record<string, unknown>;
  const realApiHandler = require('@/server/rate/api-handler') as Record<
    string,
    unknown
  >;
  const realIsrGuards = require('@/lib/isr-guards') as Record<string, unknown>;
  const realModeration =
    require('@/server/rate/community-review-moderation') as Record<
      string,
      unknown
    >;
  const realRevalidation =
    require('@/server/rate/review-revalidation') as Record<string, unknown>;
  const realNextServer = require('next/server') as Record<string, unknown>;

  const stubUserId = stubs.userId ?? nextUserId();
  const rpcHandler =
    stubs.rpcHandler ??
    (async (rpcName: string) => ({
      data:
        rpcName === 'delete_community_review'
          ? { id: REVIEW_ID, master_product_id: MASTER_ID, item_id: null }
          : makeMutationRecord(),
      error: null,
      status: 200,
    }));

  const defaultRequestAuth = {
    authenticateRateRequest: async () => ({
      ok: true,
      userId: stubUserId,
      email: 'wave190@rate.test',
      user: { id: stubUserId },
      rateClient: {
        rpc: (rpcName: string, args: unknown) => rpcHandler(rpcName, args),
      },
    }),
  };

  const defaultServerRate = {
    getCachedPublishedMasterProductCategory: async () => ({
      published: true,
      category: 'smartphones',
    }),
  };

  const defaultModeration = {
    autoModerateCommunityReview: async (input: {
      readonly review: unknown;
    }) => ({
      review: input.review,
      revalidated: true,
    }),
  };

  const defaultRevalidation = {
    revalidateSubmittedReview: async () => {},
  };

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
  ): unknown {
    if (req === '@/server/rate/request-auth') {
      return {
        ...realRequestAuth,
        ...defaultRequestAuth,
        ...stubs.requestAuth,
      };
    }
    if (req === '@/server/rate') {
      return { ...realServerRate, ...defaultServerRate, ...stubs.serverRate };
    }
    if (req === '@/server/rate/api-handler' && stubs.apiHandler) {
      return { ...realApiHandler, ...stubs.apiHandler };
    }
    if (req === '@/lib/isr-guards' && stubs.isrGuards) {
      return { ...realIsrGuards, ...stubs.isrGuards };
    }
    if (req === '@/server/rate/community-review-moderation') {
      return { ...realModeration, ...defaultModeration, ...stubs.moderation };
    }
    if (req === '@/server/rate/review-revalidation') {
      return {
        ...realRevalidation,
        ...defaultRevalidation,
        ...stubs.revalidation,
      };
    }
    if (req === 'next/server' && stubs.nextServer) {
      return { ...realNextServer, ...stubs.nextServer };
    }
    return origLoad.call(this, req, parent, isMain);
  };

  try {
    const isolated = require(routePath) as typeof reviewItemRoute;
    await fn(isolated);
  } finally {
    modInternals._load = origLoad;
    if (previousEntry) {
      require.cache[routePath] = previousEntry;
    } else {
      delete require.cache[routePath];
    }
  }
}

async function withPollutedObjectProto(
  entries: Record<string, PropertyDescriptor>,
  fn: () => Promise<void>
): Promise<void> {
  const proto = Object.prototype as Record<string, unknown>;
  const keys = Object.keys(entries);
  const saved = new Map<string, PropertyDescriptor | undefined>();
  for (const key of keys) {
    saved.set(key, Object.getOwnPropertyDescriptor(proto, key));
    Object.defineProperty(proto, key, entries[key]!);
  }
  try {
    await fn();
  } finally {
    for (const key of keys) {
      const prev = saved.get(key);
      if (prev) {
        Object.defineProperty(proto, key, prev);
      } else {
        delete proto[key];
      }
    }
  }
}

describe('Wave 190: /api/v1/rate/reviews/[id] rate-limit policy, URL bounds, nosniff, and 503 hardening (DOS/Rate#5934)', () => {
  it('preserves strict Next.js App Router export surface (DELETE, OPTIONS, PATCH only)', () => {
    assert.deepEqual(Object.keys(reviewItemRoute).sort(), [
      'DELETE',
      'OPTIONS',
      'PATCH',
    ]);
  });

  it('contains zero Unicode en-dash/em-dash characters and never spreads PUBLIC_API_CORS_HEADERS', () => {
    const here = dirname(fileURLToPath(import.meta.url));
    const routeSrc = readFileSync(
      join(here, '..', 'reviews', '[id]', 'route.ts'),
      'utf8'
    );
    const testSrc = readFileSync(
      join(here, 'reviews-item-route-wave190.test.ts'),
      'utf8'
    );
    assert.equal(/[\u2013\u2014]/.test(routeSrc), false);
    assert.equal(/[\u2013\u2014]/.test(testSrc), false);
    assert.equal(routeSrc.includes('PUBLIC_API_CORS_HEADERS'), false);
    assert.equal(routeSrc.includes('120;w=60'), false);
  });

  describe('1. OPTIONS 204 CORS preflight with nosniff, private no-store, 15;w=60 policy, and null-proto init', () => {
    it('returns 204 with explicit hardened headers and null-proto init/headers', async () => {
      const capturedInits: Array<{
        readonly initProto: unknown;
        readonly headersProto: unknown;
      }> = [];

      class CapturingNextResponse extends NextResponse {
        constructor(body?: BodyInit | null, init?: ResponseInit) {
          capturedInits.push({
            initProto: init ? Object.getPrototypeOf(init) : undefined,
            headersProto:
              init?.headers && typeof init.headers === 'object'
                ? Object.getPrototypeOf(init.headers)
                : undefined,
          });
          super(body, init);
        }
      }

      await withStubbedReviewItemRoute(
        { nextServer: { NextResponse: CapturingNextResponse } },
        async (route) => {
          const res = await route.OPTIONS();
          assertReviewItemSecurityHeaders(res, 204, 'OPTIONS 204');
          assert.equal(
            res.headers.get('access-control-expose-headers'),
            EXPECTED_EXPOSE_HEADERS
          );
          assert.equal(res.headers.get('ratelimit-remaining'), '15');
          assert.equal(res.headers.get('ratelimit-reset'), '60');
          assert.equal(capturedInits.length, 1);
          assert.equal(capturedInits[0]?.initProto, null);
          assert.equal(capturedInits[0]?.headersProto, null);
        }
      );
    });
  });

  describe('2. Fail-fast request URL validation on PATCH and DELETE before params, body parsing, or auth', () => {
    it('rejects non-string/throwing request.url, > 8,192 chars, > 64 params, control chars, lone surrogates, and hostile nextUrl with 400 INVALID_REQUEST_URL', async () => {
      let authCalls = 0;
      let bodyReadCalls = 0;

      const badRequests: Array<[string, () => unknown]> = [
        ['null request', () => null],
        ['undefined request', () => undefined],
        ['array request', () => []],
        ['missing url', () => ({})],
        ['numeric url', () => ({ url: 12345 })],
        ['null url', () => ({ url: null })],
        ['object url', () => ({ url: { href: BASE_URL } })],
        [
          'throwing request.url getter',
          () =>
            Object.defineProperty({}, 'url', {
              enumerable: true,
              get() {
                throw new Error('sensitive url getter explosion');
              },
            }),
        ],
        ['revoked Proxy request', () => makeRevokedProxy({ url: BASE_URL })],
        ['empty url', () => ({ url: '' })],
        ['whitespace url', () => ({ url: '   ' })],
        [
          'protocol-relative url',
          () => ({ url: `//evil.example/api/v1/rate/reviews/${REVIEW_ID}` }),
        ],
        [
          'backslash-prefixed url',
          () => ({ url: `/\\evil.example/api/v1/rate/reviews/${REVIEW_ID}` }),
        ],
        ['javascript scheme url', () => ({ url: 'javascript:alert(1)' })],
        [
          'ftp scheme url',
          () => ({ url: `ftp://rate.vn/api/v1/rate/reviews/${REVIEW_ID}` }),
        ],
        [
          'oversized url (8,193 chars)',
          () =>
            makePatchRequest(makeValidV1Body(), {
              url: makeSizedUrl(BASE_URL, 8_193),
            }),
        ],
        [
          '65 query params',
          () =>
            makePatchRequest(makeValidV1Body(), {
              url: `${BASE_URL}?${PARAMS_65}`,
            }),
        ],
        [
          'raw NUL control char in url',
          () => ({ url: `${BASE_URL}?a=1\u0000` }),
        ],
        [
          'raw CRLF control char in url',
          () => ({ url: `${BASE_URL}?a=1\r\n` }),
        ],
        ['raw TAB control char in url', () => ({ url: `${BASE_URL}?a=1\t2` })],
        [
          'percent-encoded NUL in query param',
          () =>
            makePatchRequest(makeValidV1Body(), {
              url: `${BASE_URL}?a=%00`,
            }),
        ],
        [
          'percent-encoded LF in query param',
          () =>
            makePatchRequest(makeValidV1Body(), {
              url: `${BASE_URL}?a=%0a`,
            }),
        ],
        ['lone high surrogate in url', () => ({ url: `${BASE_URL}?a=\uD800` })],
        ['lone low surrogate in url', () => ({ url: `${BASE_URL}?a=\uDC00` })],
        [
          'nextUrl with > 64 searchParams',
          () => ({
            url: BASE_URL,
            nextUrl: {
              href: BASE_URL,
              searchParams: new URLSearchParams(PARAMS_65),
            },
          }),
        ],
        [
          'nextUrl with lone surrogate searchParam',
          () => ({
            url: BASE_URL,
            nextUrl: {
              href: BASE_URL,
              searchParams: {
                entries: () => [['x', '\uD800']][Symbol.iterator](),
              },
            },
          }),
        ],
        [
          'nextUrl with oversized href',
          () => ({
            url: BASE_URL,
            nextUrl: {
              href: makeSizedUrl(BASE_URL, 8_193),
            },
          }),
        ],
        [
          'null nextUrl',
          () => ({
            url: BASE_URL,
            nextUrl: null,
          }),
        ],
      ];

      await withStubbedReviewItemRoute(
        {
          requestAuth: {
            authenticateRateRequest: async () => {
              authCalls += 1;
              throw new Error('auth must never run for invalid request URL');
            },
          },
          apiHandler: {
            readBoundedJsonBody: async () => {
              bodyReadCalls += 1;
              throw new Error(
                'body parsing must never run for invalid request URL'
              );
            },
          },
        },
        async (route) => {
          for (const [label, factory] of badRequests) {
            let paramsTouched = false;
            const guardCtx = Object.defineProperty({}, 'params', {
              get() {
                paramsTouched = true;
                return Promise.resolve({ id: REVIEW_ID });
              },
            }) as { params: Promise<{ id: string }> };

            const patchRes = await route.PATCH(
              factory() as NextRequest,
              guardCtx
            );
            assertReviewItemSecurityHeaders(patchRes, 400, `PATCH ${label}`);
            const patchBody = (await patchRes.json()) as {
              ok: boolean;
              code: string;
              error: string;
            };
            assert.equal(patchBody.ok, false);
            assert.equal(patchBody.code, 'INVALID_REQUEST_URL');
            assert.equal(
              patchBody.error.includes('sensitive'),
              false,
              `PATCH ${label}: must not leak internal getter error`
            );

            const delRes = await route.DELETE(
              factory() as NextRequest,
              guardCtx
            );
            assertReviewItemSecurityHeaders(delRes, 400, `DELETE ${label}`);
            const delBody = (await delRes.json()) as {
              ok: boolean;
              code: string;
              error: string;
            };
            assert.equal(delBody.ok, false);
            assert.equal(delBody.code, 'INVALID_REQUEST_URL');
            assert.equal(
              paramsTouched,
              false,
              `${label}: must fail before touching context.params`
            );
          }

          // Polluted Object.prototype.url must not satisfy missing request.url
          await withPollutedObjectProto(
            {
              url: {
                value: BASE_URL,
                writable: true,
                enumerable: true,
                configurable: true,
              },
            },
            async () => {
              const patchRes = await route.PATCH(
                {} as unknown as NextRequest,
                routeContext()
              );
              assertReviewItemSecurityHeaders(
                patchRes,
                400,
                'PATCH polluted Object.prototype.url'
              );
              assert.equal(
                ((await patchRes.json()) as { code: string }).code,
                'INVALID_REQUEST_URL'
              );

              const delRes = await route.DELETE(
                {} as unknown as NextRequest,
                routeContext()
              );
              assertReviewItemSecurityHeaders(
                delRes,
                400,
                'DELETE polluted Object.prototype.url'
              );
              assert.equal(
                ((await delRes.json()) as { code: string }).code,
                'INVALID_REQUEST_URL'
              );
            }
          );

          assert.equal(authCalls, 0);
          assert.equal(bodyReadCalls, 0);
        }
      );
    });

    it('accepts exact boundary URLs (8,192 chars and 64 query params) on PATCH and DELETE', async () => {
      await withStubbedReviewItemRoute({}, async (route) => {
        const resPatch8192 = await route.PATCH(
          makePatchRequest(makeValidV1Body(), {
            url: makeSizedUrl(BASE_URL, 8_192),
          }),
          routeContext()
        );
        assertReviewItemSecurityHeaders(resPatch8192, 200, 'PATCH 8,192 URL');
        assert.equal(resPatch8192.headers.get('ratelimit-remaining'), '14');

        const resPatch64 = await route.PATCH(
          makePatchRequest(makeValidV1Body(), {
            url: `${BASE_URL}?${PARAMS_64}`,
          }),
          routeContext()
        );
        assertReviewItemSecurityHeaders(resPatch64, 200, 'PATCH 64 params');
        assert.equal(resPatch64.headers.get('ratelimit-remaining'), '13');

        const resDel8192 = await route.DELETE(
          makeDeleteRequest({ url: makeSizedUrl(BASE_URL, 8_192) }),
          routeContext()
        );
        assertReviewItemSecurityHeaders(resDel8192, 200, 'DELETE 8,192 URL');
        assert.equal(resDel8192.headers.get('ratelimit-remaining'), '12');

        const resDel64 = await route.DELETE(
          makeDeleteRequest({ url: `${BASE_URL}?${PARAMS_64}` }),
          routeContext()
        );
        assertReviewItemSecurityHeaders(resDel64, 200, 'DELETE 64 params');
        assert.equal(resDel64.headers.get('ratelimit-remaining'), '11');
      });
    });
  });

  describe('3. Live .check() RateLimit-* headers on post-limiter 200/4xx/5xx and accurate 429 Retry-After', () => {
    it('decrements RateLimit-Remaining across PATCH and DELETE (200, 4xx, 5xx) and returns 429 with live resetSeconds on the 16th call', async () => {
      const originalNow = Date.now;
      let fakeNow = 1_770_000_000_000;
      Date.now = () => fakeNow;

      try {
        let nextRpc: () => Promise<{
          data: unknown;
          error: unknown;
          status: number;
        }> = async () => ({
          data: makeMutationRecord(),
          error: null,
          status: 200,
        });

        await withStubbedReviewItemRoute(
          {
            userId: nextUserId(),
            rpcHandler: () => nextRpc(),
          },
          async (route) => {
            // 1. Pre-limiter 400 INVALID_REVIEW_ID must not charge the limiter
            const preRes = await route.PATCH(
              makePatchRequest(makeValidV1Body()),
              routeContext('not-a-uuid')
            );
            assertReviewItemSecurityHeaders(
              preRes,
              400,
              'pre-limiter INVALID_REVIEW_ID'
            );
            assert.equal(preRes.headers.get('ratelimit-remaining'), '15');

            // 2. Call #1: PATCH 200 -> remaining 14
            const r1 = await route.PATCH(
              makePatchRequest(makeValidV1Body()),
              routeContext()
            );
            assertReviewItemSecurityHeaders(r1, 200, 'call 1 PATCH 200');
            assert.equal(r1.headers.get('ratelimit-remaining'), '14');
            assert.equal(r1.headers.get('ratelimit-reset'), '60');

            // Advance 10s so remaining window is 50s
            fakeNow += 10_000;

            // 3. Call #2: PATCH 400 INVALID_BODY (post-limiter Zod fail) -> remaining 13, reset 50
            const r2 = await route.PATCH(
              makePatchRequest({ ratingStar: 99 }),
              routeContext()
            );
            assertReviewItemSecurityHeaders(r2, 400, 'call 2 PATCH 400 Zod');
            assert.equal(r2.headers.get('ratelimit-remaining'), '13');
            assert.equal(r2.headers.get('ratelimit-reset'), '50');

            // 4. Call #3: PATCH 400 REJECTED (short v1 comment) -> remaining 12
            const r3 = await route.PATCH(
              makePatchRequest({ ratingStar: 4, comment: 'short' }),
              routeContext()
            );
            assertReviewItemSecurityHeaders(r3, 400, 'call 3 PATCH 400 short');
            assert.equal(r3.headers.get('ratelimit-remaining'), '12');

            // 5. Call #4: PATCH 403 FORBIDDEN (RPC 42501) -> remaining 11
            nextRpc = async () => ({
              data: null,
              error: { code: '42501', message: 'forbidden' },
              status: 400,
            });
            const r4 = await route.PATCH(
              makePatchRequest(makeValidV1Body()),
              routeContext()
            );
            assertReviewItemSecurityHeaders(r4, 403, 'call 4 PATCH 403');
            assert.equal(r4.headers.get('ratelimit-remaining'), '11');

            // 6. Call #5: PATCH 502 PERSIST_FAILED -> remaining 10
            nextRpc = async () => ({
              data: null,
              error: { code: 'XX000', message: 'unexpected db error' },
              status: 500,
            });
            const r5 = await route.PATCH(
              makePatchRequest(makeValidV1Body()),
              routeContext()
            );
            assertReviewItemSecurityHeaders(r5, 502, 'call 5 PATCH 502');
            assert.equal(r5.headers.get('ratelimit-remaining'), '10');

            // 7. Call #6: PATCH 503 REVIEWS_UNAVAILABLE (404 PGRST202) -> remaining 9
            nextRpc = async () => ({
              data: null,
              error: { code: 'PGRST202', message: 'missing function' },
              status: 404,
            });
            const r6 = await route.PATCH(
              makePatchRequest(makeValidV1Body()),
              routeContext()
            );
            assertReviewItemSecurityHeaders(
              r6,
              503,
              'call 6 PATCH 503 missing rpc'
            );
            assert.equal(r6.headers.get('ratelimit-remaining'), '9');

            // 8. Call #7: DELETE 200 -> remaining 8
            nextRpc = async () => ({
              data: {
                id: REVIEW_ID,
                master_product_id: MASTER_ID,
                item_id: null,
              },
              error: null,
              status: 200,
            });
            const r7 = await route.DELETE(makeDeleteRequest(), routeContext());
            assertReviewItemSecurityHeaders(r7, 200, 'call 7 DELETE 200');
            assert.equal(r7.headers.get('ratelimit-remaining'), '8');

            // 9. Call #8: DELETE 404 NOT_FOUND (P0002) -> remaining 7
            nextRpc = async () => ({
              data: null,
              error: { code: 'P0002', message: 'not found' },
              status: 400,
            });
            const r8 = await route.DELETE(makeDeleteRequest(), routeContext());
            assertReviewItemSecurityHeaders(r8, 404, 'call 8 DELETE 404');
            assert.equal(r8.headers.get('ratelimit-remaining'), '7');

            // 10. Call #9: DELETE 503 SERVICE_UNAVAILABLE (gateway outage) -> remaining 6
            nextRpc = async () => ({
              data: null,
              error: { code: 'PGRST002', message: 'schema cache outage' },
              status: 503,
            });
            const r9 = await route.DELETE(makeDeleteRequest(), routeContext());
            assertReviewItemSecurityHeaders(r9, 503, 'call 9 DELETE 503');
            assert.equal(r9.headers.get('ratelimit-remaining'), '6');

            // 11. Calls #10..#15: consume remaining 6 slots
            nextRpc = async () => ({
              data: makeMutationRecord(),
              error: null,
              status: 200,
            });
            for (let expectedRem = 5; expectedRem >= 0; expectedRem -= 1) {
              const res = await route.PATCH(
                makePatchRequest(makeValidV1Body()),
                routeContext()
              );
              assertReviewItemSecurityHeaders(
                res,
                200,
                `call remaining=${expectedRem}`
              );
              assert.equal(
                res.headers.get('ratelimit-remaining'),
                String(expectedRem)
              );
            }

            // Advance another 13s (23s elapsed total -> 37s remaining in 60s window)
            fakeNow += 13_000;

            // 12. Call #16 on PATCH -> 429 with live resetSeconds = 37
            const res429Patch = await route.PATCH(
              makePatchRequest(makeValidV1Body()),
              routeContext()
            );
            assertReviewItemSecurityHeaders(res429Patch, 429, 'PATCH 429');
            assert.equal(res429Patch.headers.get('ratelimit-remaining'), '0');
            assert.equal(res429Patch.headers.get('ratelimit-reset'), '37');
            assert.equal(res429Patch.headers.get('retry-after'), '37');
            assert.equal(
              res429Patch.headers.get('access-control-expose-headers'),
              EXPECTED_EXPOSE_HEADERS
            );
            const body429Patch = (await res429Patch.json()) as {
              ok: boolean;
              code: string;
            };
            assert.equal(body429Patch.ok, false);
            assert.equal(body429Patch.code, 'RATE_LIMIT_EXCEEDED');

            // 13. Call #17 on DELETE -> 429 with live resetSeconds = 37
            const res429Del = await route.DELETE(
              makeDeleteRequest(),
              routeContext()
            );
            assertReviewItemSecurityHeaders(res429Del, 429, 'DELETE 429');
            assert.equal(res429Del.headers.get('ratelimit-remaining'), '0');
            assert.equal(res429Del.headers.get('ratelimit-reset'), '37');
            assert.equal(res429Del.headers.get('retry-after'), '37');
            assert.equal(
              res429Del.headers.get('access-control-expose-headers'),
              EXPECTED_EXPOSE_HEADERS
            );
            const body429Del = (await res429Del.json()) as {
              ok: boolean;
              code: string;
            };
            assert.equal(body429Del.ok, false);
            assert.equal(body429Del.code, 'RATE_LIMIT_EXCEEDED');
          }
        );
      } finally {
        Date.now = originalNow;
      }
    });

    it('preserves 413, 401, and RPC 54000 (24h quota 429) hardened headers', async () => {
      // 413 PAYLOAD_TOO_LARGE
      await withStubbedReviewItemRoute({}, async (route) => {
        const res413 = await route.PATCH(
          makePatchRequest({
            ratingStar: 5,
            comment: 'x'.repeat(40_000),
          }),
          routeContext()
        );
        assertReviewItemSecurityHeaders(res413, 413, 'PATCH 413');
        assert.equal(
          ((await res413.json()) as { code: string }).code,
          'PAYLOAD_TOO_LARGE'
        );
      });

      // RPC SQLSTATE 54000 -> 429 with Retry-After: 86400 and no fabricated RateLimit-* headers
      await withStubbedReviewItemRoute(
        {
          rpcHandler: async () => ({
            data: null,
            error: { code: '54000', message: 'daily quota exceeded' },
            status: 400,
          }),
        },
        async (route) => {
          const patchRes = await route.PATCH(
            makePatchRequest(makeValidV1Body()),
            routeContext()
          );
          const delRes = await route.DELETE(
            makeDeleteRequest(),
            routeContext()
          );
          for (const [label, res] of [
            ['PATCH RPC 54000', patchRes],
            ['DELETE RPC 54000', delRes],
          ] as const) {
            assert.equal(res.status, 429, `${label}: unexpected status`);
            assert.equal(
              res.headers.get('cache-control'),
              'private, no-store',
              `${label}: expected Cache-Control: private, no-store`
            );
            assert.equal(
              res.headers.get('x-content-type-options'),
              'nosniff',
              `${label}: expected X-Content-Type-Options: nosniff`
            );
            assert.equal(
              res.headers.get('access-control-allow-origin'),
              '*',
              `${label}: expected Access-Control-Allow-Origin: *`
            );
            assert.equal(
              res.headers.get('retry-after'),
              '86400',
              `${label}: expected Retry-After: 86400`
            );
            assert.equal(
              res.headers.get('access-control-expose-headers'),
              'Retry-After',
              `${label}: expected Access-Control-Expose-Headers: Retry-After`
            );
            assert.equal(
              res.headers.get('ratelimit-limit'),
              null,
              `${label}: expected RateLimit-Limit to be omitted`
            );
            assert.equal(
              res.headers.get('ratelimit-remaining'),
              null,
              `${label}: expected RateLimit-Remaining to be omitted`
            );
            assert.equal(
              res.headers.get('ratelimit-reset'),
              null,
              `${label}: expected RateLimit-Reset to be omitted`
            );
            assert.equal(
              res.headers.get('ratelimit-policy'),
              null,
              `${label}: expected RateLimit-Policy to be omitted`
            );
            const body = (await res.json()) as { ok: boolean; code: string };
            assert.equal(body.ok, false, `${label}: expected ok: false`);
            assert.equal(
              body.code,
              'RATE_LIMIT_EXCEEDED',
              `${label}: expected code: RATE_LIMIT_EXCEEDED`
            );
          }
        }
      );
    });
  });

  describe('4. Outer catch 503 SERVICE_UNAVAILABLE classification vs fail-closed 500 on PATCH and DELETE', () => {
    it('classifies RateDataUnavailableError, PostgREST/Postgres, network/timeout, gateway 502/503/504, and depth<=3 cause chains as 503 while preserving live RateLimit-* headers', async () => {
      const cyclicTransient: Record<string, unknown> = {
        code: 'PGRST002',
        message: 'schema cache unavailable',
      };
      cyclicTransient.cause = cyclicTransient;

      const depth3Cause = new Error('layer 0', {
        cause: new Error('layer 1', {
          cause: new Error('layer 2', {
            cause: Object.assign(new Error('layer 3 socket drop'), {
              code: 'ECONNRESET',
            }),
          }),
        }),
      });

      const outageErrors: Array<[string, unknown]> = [
        [
          'RateDataUnavailableError instance',
          new RateDataUnavailableError('reviews', {
            message: 'PGRST002 schema cache unavailable',
          }),
        ],
        [
          'cross-realm plain RateDataUnavailableError',
          {
            name: 'RateDataUnavailableError',
            message: 'relation "rate.reviews" unavailable',
          },
        ],
        [
          'null-proto RateDataUnavailableError',
          Object.assign(Object.create(null) as Record<string, unknown>, {
            name: 'RateDataUnavailableError',
            message: 'statement timeout',
          }),
        ],
        [
          'PostgREST PGRST000 connection error',
          { code: 'PGRST000', message: 'Could not connect to database' },
        ],
        [
          'PostgREST PGRST001 internal DB connection error',
          { code: 'PGRST001', message: 'Database connection error' },
        ],
        [
          'PostgREST PGRST002',
          { code: 'PGRST002', message: 'Could not query schema cache' },
        ],
        [
          'PostgREST PGRST003 pool timeout with HTTP 504',
          {
            code: 'PGRST003',
            status: 504,
            message: 'Timed out acquiring connection from connection pool',
          },
        ],
        [
          'Postgres 57014 statement timeout',
          { code: '57014', message: 'canceling statement due to timeout' },
        ],
        [
          'Postgres 53300 too many connections',
          { code: '53300', message: 'too many clients already' },
        ],
        [
          'Postgres 57P01 admin shutdown',
          { code: '57P01', message: 'terminating connection' },
        ],
        [
          'Postgres 08006 connection failure',
          { code: '08006', message: 'connection failure' },
        ],
        [
          'Undici UND_ERR_CONNECT_TIMEOUT',
          Object.assign(new Error('connect timeout'), {
            code: 'UND_ERR_CONNECT_TIMEOUT',
          }),
        ],
        [
          'AbortError name',
          Object.assign(new Error('operation aborted'), { name: 'AbortError' }),
        ],
        [
          'TimeoutError name',
          Object.assign(new Error('deadline exceeded'), {
            name: 'TimeoutError',
          }),
        ],
        ['TypeError fetch failed', new TypeError('fetch failed')],
        [
          'unconfigured Supabase message',
          new Error('Supabase URL is not configured'),
        ],
        ['HTTP 502 gateway status', { status: 502, message: 'Bad Gateway' }],
        [
          'HTTP 503 string status',
          { status: '503', message: 'Service Unavailable' },
        ],
        [
          'HTTP 504 gateway status',
          { status: 504, message: 'Gateway Timeout' },
        ],
        [
          'status 0 with readable signal',
          { status: 0, message: 'network connection reset' },
        ],
        [
          'nested cause with HTTP 503 gateway status (#5970)',
          new Error('wrapper', { cause: { status: 503 } }),
        ],
        [
          'nested cause with string HTTP 502 gateway status (#5970)',
          new Error('wrapper', { cause: { status: '502' } }),
        ],
        [
          'nested cause with HTTP 504 + PGRST003 (#5970)',
          new Error('wrapper', {
            cause: {
              status: 504,
              code: 'PGRST003',
              message: 'pool timeout',
            },
          }),
        ],
        [
          'depth 3 nested cause with HTTP 503 gateway status (#5970)',
          new Error('layer 0', {
            cause: new Error('layer 1', {
              cause: new Error('layer 2', {
                cause: { status: 503 },
              }),
            }),
          }),
        ],
        [
          'nested cause with status 0 and readable signal (#5970)',
          new Error('wrapper', {
            cause: { status: 0, message: 'socket disconnected' },
          }),
        ],
        ['depth 3 cause chain (4th node within limit 4)', depth3Cause],
        ['cyclic transient cause chain', cyclicTransient],
      ];

      for (const [label, err] of outageErrors) {
        await withStubbedReviewItemRoute(
          {
            moderation: {
              autoModerateCommunityReview: async () => {
                throw err;
              },
            },
            revalidation: {
              revalidateSubmittedReview: async () => {
                throw err;
              },
            },
          },
          async (route) => {
            const patchRes = await route.PATCH(
              makePatchRequest(makeValidV1Body()),
              routeContext()
            );
            assertReviewItemSecurityHeaders(
              patchRes,
              503,
              `PATCH 503 (${label})`
            );
            assert.equal(patchRes.headers.get('ratelimit-remaining'), '14');
            assert.deepEqual(await patchRes.json(), {
              ok: false,
              code: 'SERVICE_UNAVAILABLE',
              error: EXPECTED_EDIT_OUTAGE_ERROR,
            });

            const delRes = await route.DELETE(
              makeDeleteRequest(),
              routeContext()
            );
            assertReviewItemSecurityHeaders(
              delRes,
              503,
              `DELETE 503 (${label})`
            );
            assert.equal(delRes.headers.get('ratelimit-remaining'), '13');
            assert.deepEqual(await delRes.json(), {
              ok: false,
              code: 'SERVICE_UNAVAILABLE',
              error: EXPECTED_DELETE_OUTAGE_ERROR,
            });
          }
        );
      }

      // Upstream auth outage thrown by authenticateRateRequest -> 503 with policy headers
      await withStubbedReviewItemRoute(
        {
          requestAuth: {
            authenticateRateRequest: async () => {
              throw new TypeError('fetch failed');
            },
          },
        },
        async (route) => {
          const patchRes = await route.PATCH(
            makePatchRequest(makeValidV1Body()),
            routeContext()
          );
          assertReviewItemSecurityHeaders(
            patchRes,
            503,
            'PATCH auth fetch failed'
          );
          assert.equal(patchRes.headers.get('ratelimit-remaining'), '15');

          const delRes = await route.DELETE(
            makeDeleteRequest(),
            routeContext()
          );
          assertReviewItemSecurityHeaders(
            delRes,
            503,
            'DELETE auth fetch failed'
          );
          assert.equal(delRes.headers.get('ratelimit-remaining'), '15');
        }
      );
    });

    it('fails closed to 500 for depth>3 cause chains, non-transient codes, 4xx statuses, hostile/revoked errors, polluted prototype, throwing guards, and pre-upstream throws', async () => {
      const depth4Cause = new Error('layer 0', {
        cause: new Error('layer 1', {
          cause: new Error('layer 2', {
            cause: new Error('layer 3', {
              cause: Object.assign(new Error('layer 4 beyond bound'), {
                code: 'ECONNRESET',
              }),
            }),
          }),
        }),
      });

      const ownProtoErr = Object.defineProperty(
        { code: 'PGRST002', message: 'fetch failed' },
        '__proto__',
        { value: { evil: true }, enumerable: true, configurable: true }
      );
      const throwingGetterErr = Object.defineProperty({}, 'code', {
        enumerable: true,
        get() {
          throw new Error('hostile code getter');
        },
      });
      const hostileCauseErr = new Error('fetch failed', {
        cause: makeRevokedProxy({ code: 'ECONNRESET' }),
      });
      const arrayCauseErr = new Error('fetch failed', {
        cause: ['ECONNRESET'],
      });
      const fnCauseErr = new Error('fetch failed', {
        cause: () => 'bad',
      });
      const cyclicNonTransient: Record<string, unknown> = {
        message: 'normal failure',
      };
      cyclicNonTransient.cause = cyclicNonTransient;

      const nonOutageErrors: Array<[string, unknown]> = [
        ['generic Error', new Error('unexpected internal failure')],
        ['depth 4 cause chain (beyond depth bound 4)', depth4Cause],
        [
          'depth 4 nested HTTP 503 gateway status (beyond depth bound 4, #5970)',
          new Error('layer 0', {
            cause: new Error('layer 1', {
              cause: new Error('layer 2', {
                cause: new Error('layer 3', {
                  cause: { status: 503 },
                }),
              }),
            }),
          }),
        ],
        [
          'root 400 status takes precedence over nested 503 cause (#5970)',
          Object.assign(new Error('bad request'), {
            status: 400,
            cause: { status: 503 },
          }),
        ],
        [
          'root 404 status takes precedence over nested 503 cause (#5970)',
          Object.assign(new Error('not found'), {
            status: 404,
            cause: { status: 503 },
          }),
        ],
        [
          'root 409 status takes precedence over nested 503 cause (#5970)',
          Object.assign(new Error('conflict'), {
            status: 409,
            cause: { status: 503 },
          }),
        ],
        [
          'root non-transient code 42501 suppresses nested 503 cause (#5970)',
          Object.assign(new Error('forbidden'), {
            code: '42501',
            cause: { status: 503 },
          }),
        ],
        [
          'nested 404 status with fetch failed text is not promoted to 503 (#5970)',
          new Error('wrapper', {
            cause: { status: 404, message: 'fetch failed' },
          }),
        ],
        [
          'nested 400 status with PGRST002 is not promoted to 503 (#5970)',
          new Error('wrapper', {
            cause: { status: 400, code: 'PGRST002' },
          }),
        ],
        [
          'nested invalid status 999 fails closed (#5970)',
          new Error('wrapper', {
            cause: { status: 999, message: 'fetch failed' },
          }),
        ],
        [
          'nested status 0 without readable signal fails closed (#5970)',
          new Error('wrapper', {
            cause: { status: 0 },
          }),
        ],
        [
          'non-transient Postgres 23505 with fetch failed text',
          { code: '23505', message: 'duplicate key fetch failed' },
        ],
        [
          'non-transient Postgres 42501 with 503 status',
          { code: '42501', status: 503, message: 'permission denied' },
        ],
        [
          'contradictory 400 status with PGRST002',
          { status: 400, code: 'PGRST002', message: 'bad request' },
        ],
        [
          'contradictory 404 status with fetch failed',
          { status: 404, message: 'fetch failed' },
        ],
        [
          'oversized code with fetch failed message',
          { code: 'X'.repeat(65), message: 'fetch failed' },
        ],
        ['invalid status -0', { status: -0, message: 'fetch failed' }],
        ['invalid status 999', { status: 999, message: 'fetch failed' }],
        ['own __proto__ error', ownProtoErr],
        ['throwing getter error', throwingGetterErr],
        [
          'revoked Proxy error',
          makeRevokedProxy({ name: 'RateDataUnavailableError' }),
        ],
        ['hostile revoked Proxy cause', hostileCauseErr],
        ['array cause behind transient root', arrayCauseErr],
        ['function cause behind transient root', fnCauseErr],
        ['cyclic non-transient cause chain', cyclicNonTransient],
        ['primitive string throw', 'fetch failed'],
        ['primitive number throw', 503],
        ['array throw', ['PGRST002']],
      ];

      for (const [label, err] of nonOutageErrors) {
        await withStubbedReviewItemRoute(
          {
            moderation: {
              autoModerateCommunityReview: async () => {
                throw err;
              },
            },
            revalidation: {
              revalidateSubmittedReview: async () => {
                throw err;
              },
            },
          },
          async (route) => {
            const patchRes = await route.PATCH(
              makePatchRequest(makeValidV1Body()),
              routeContext()
            );
            assertReviewItemSecurityHeaders(
              patchRes,
              500,
              `PATCH 500 (${label})`
            );
            assert.equal(patchRes.headers.get('ratelimit-remaining'), '14');
            assert.deepEqual(await patchRes.json(), {
              ok: false,
              error: 'Failed to edit review',
            });

            const delRes = await route.DELETE(
              makeDeleteRequest(),
              routeContext()
            );
            assertReviewItemSecurityHeaders(
              delRes,
              500,
              `DELETE 500 (${label})`
            );
            assert.equal(delRes.headers.get('ratelimit-remaining'), '13');
            assert.deepEqual(await delRes.json(), {
              ok: false,
              error: 'Failed to delete review',
            });
          }
        );
      }

      // Polluted Object.prototype.code / status must not promote a generic error to 503
      await withStubbedReviewItemRoute(
        {
          moderation: {
            autoModerateCommunityReview: async () => {
              throw new Error('ordinary bug');
            },
          },
          revalidation: {
            revalidateSubmittedReview: async () => {
              throw new Error('ordinary bug');
            },
          },
        },
        async (route) => {
          await withPollutedObjectProto(
            {
              code: {
                value: 'PGRST002',
                writable: true,
                enumerable: true,
                configurable: true,
              },
              status: {
                value: 503,
                writable: true,
                enumerable: true,
                configurable: true,
              },
            },
            async () => {
              const patchRes = await route.PATCH(
                makePatchRequest(makeValidV1Body()),
                routeContext()
              );
              assertReviewItemSecurityHeaders(
                patchRes,
                500,
                'PATCH polluted Object.prototype error'
              );
              const delRes = await route.DELETE(
                makeDeleteRequest(),
                routeContext()
              );
              assertReviewItemSecurityHeaders(
                delRes,
                500,
                'DELETE polluted Object.prototype error'
              );
            }
          );
        }
      );

      // Throwing isRateDataUnavailableError guard fails closed to 500
      await withStubbedReviewItemRoute(
        {
          moderation: {
            autoModerateCommunityReview: async () => {
              throw new RateDataUnavailableError('db', { message: 'down' });
            },
          },
          revalidation: {
            revalidateSubmittedReview: async () => {
              throw new RateDataUnavailableError('db', { message: 'down' });
            },
          },
          isrGuards: {
            isRateDataUnavailableError: () => {
              throw new Error('guard exploded');
            },
          },
        },
        async (route) => {
          const patchRes = await route.PATCH(
            makePatchRequest(makeValidV1Body()),
            routeContext()
          );
          assertReviewItemSecurityHeaders(
            patchRes,
            500,
            'PATCH throwing guard'
          );
          const delRes = await route.DELETE(
            makeDeleteRequest(),
            routeContext()
          );
          assertReviewItemSecurityHeaders(delRes, 500, 'DELETE throwing guard');
        }
      );

      // Pre-upstream readBoundedJsonBody throwing fetch failed stays 500, NOT 503
      await withStubbedReviewItemRoute(
        {
          apiHandler: {
            readBoundedJsonBody: async () => {
              throw new TypeError('fetch failed');
            },
          },
        },
        async (route) => {
          const patchRes = await route.PATCH(
            makePatchRequest(makeValidV1Body()),
            routeContext()
          );
          assertReviewItemSecurityHeaders(
            patchRes,
            500,
            'PATCH pre-upstream readBoundedJsonBody fetch failed'
          );
          assert.equal(patchRes.headers.get('ratelimit-remaining'), '15');
        }
      );
    });
  });

  describe('5. Preserves v1/v2 validation, category lookup, RPC rejection, and revalidation contracts', () => {
    it('emits hardened headers across v2 category 404, v2 category outage 503, v2 INVALID_REVIEW 400, SQLSTATE 22023, and valid v2 PATCH + DELETE', async () => {
      let categoryOutcome: () => Promise<unknown> = async () => ({
        published: false,
        category: null,
      });
      let rpcOutcome: () => Promise<{
        data: unknown;
        error: unknown;
        status: number;
      }> = async () => ({
        data: makeMutationRecord(),
        error: null,
        status: 200,
      });
      let revalidatedCount = 0;

      await withStubbedReviewItemRoute(
        {
          serverRate: {
            getCachedPublishedMasterProductCategory: () => categoryOutcome(),
          },
          rpcHandler: () => rpcOutcome(),
          moderation: {
            autoModerateCommunityReview: async (input: {
              readonly review: unknown;
            }) => ({
              review: input.review,
              revalidated: false,
            }),
          },
          revalidation: {
            revalidateSubmittedReview: async () => {
              revalidatedCount += 1;
            },
          },
        },
        async (route) => {
          // 1. Unpublished product -> 404 NOT_FOUND with live RateLimit-Remaining: 14
          const r404 = await route.PATCH(
            makePatchRequest(makeValidV2Body()),
            routeContext()
          );
          assertReviewItemSecurityHeaders(r404, 404, 'PATCH v2 unpublished');
          assert.equal(r404.headers.get('ratelimit-remaining'), '14');
          assert.equal(
            ((await r404.json()) as { code: string }).code,
            'NOT_FOUND'
          );

          // 2. Category lookup outage -> 503 SERVICE_UNAVAILABLE with live RateLimit-Remaining: 13
          categoryOutcome = async () => {
            throw new RateDataUnavailableError('master_products', {
              message: 'PGRST002',
            });
          };
          const r503 = await route.PATCH(
            makePatchRequest(makeValidV2Body()),
            routeContext()
          );
          assertReviewItemSecurityHeaders(
            r503,
            503,
            'PATCH v2 category outage'
          );
          assert.equal(r503.headers.get('ratelimit-remaining'), '13');
          assert.equal(
            ((await r503.json()) as { code: string }).code,
            'SERVICE_UNAVAILABLE'
          );

          // 3. Published smartphones + invalid v2 submission -> 400 INVALID_REVIEW with remaining 12
          categoryOutcome = async () => ({
            published: true,
            category: 'smartphones',
          });
          const r400V2 = await route.PATCH(
            makePatchRequest(
              makeValidV2Body({
                criteriaRatings: {
                  performance: null,
                  camera: null,
                  battery: null,
                  display: null,
                  value: null,
                },
                verdict: 'ok',
                pros: [],
                cons: [],
              })
            ),
            routeContext()
          );
          assertReviewItemSecurityHeaders(
            r400V2,
            400,
            'PATCH v2 invalid criteria'
          );
          assert.equal(r400V2.headers.get('ratelimit-remaining'), '12');
          assert.equal(
            ((await r400V2.json()) as { code: string }).code,
            'INVALID_REVIEW'
          );

          // 4. RPC SQLSTATE 22023 detail mapping -> 400 INVALID_REVIEW with remaining 11
          rpcOutcome = async () => ({
            data: null,
            error: { code: '22023', message: 'rejected', details: 'pros.0' },
            status: 400,
          });
          const r22023 = await route.PATCH(
            makePatchRequest(makeValidV2Body()),
            routeContext()
          );
          assertReviewItemSecurityHeaders(r22023, 400, 'PATCH v2 RPC 22023');
          assert.equal(r22023.headers.get('ratelimit-remaining'), '11');
          const body22023 = (await r22023.json()) as {
            code: string;
            fieldErrors: Array<{ field: string; key: string }>;
          };
          assert.equal(body22023.code, 'INVALID_REVIEW');
          assert.deepEqual(body22023.fieldErrors, [
            { field: 'pros.0', key: 'v2ErrRejected' },
          ]);

          // 5. Valid v2 PATCH -> 200 + revalidation called + remaining 10
          rpcOutcome = async () => ({
            data: makeMutationRecord(),
            error: null,
            status: 200,
          });
          const r200Patch = await route.PATCH(
            makePatchRequest(makeValidV2Body()),
            routeContext()
          );
          assertReviewItemSecurityHeaders(r200Patch, 200, 'PATCH v2 200');
          assert.equal(r200Patch.headers.get('ratelimit-remaining'), '10');
          assert.equal(revalidatedCount, 1);

          // 6. Valid DELETE -> 200 + revalidation called + remaining 9
          rpcOutcome = async () => ({
            data: {
              id: REVIEW_ID,
              master_product_id: MASTER_ID,
              item_id: null,
            },
            error: null,
            status: 200,
          });
          const r200Del = await route.DELETE(
            makeDeleteRequest(),
            routeContext()
          );
          assertReviewItemSecurityHeaders(r200Del, 200, 'DELETE 200');
          assert.equal(r200Del.headers.get('ratelimit-remaining'), '9');
          assert.equal(revalidatedCount, 2);
          assert.deepEqual(await r200Del.json(), {
            ok: true,
            mode: 'supabase_rpc',
            id: REVIEW_ID,
            masterProductId: MASTER_ID,
          });
        }
      );
    });
  });
});
