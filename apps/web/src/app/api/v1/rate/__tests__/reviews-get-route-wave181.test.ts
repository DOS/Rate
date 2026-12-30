import assert from 'node:assert/strict';
import Module from 'node:module';
import { describe, it } from 'node:test';
import { NextRequest, NextResponse } from 'next/server';
import { HAS_LONE_SURROGATE_RE } from '@/lib/client-guards';
import { createHoleWatch } from '@/lib/__tests__/sparse-guard';
import { RateDataUnavailableError } from '@/lib/rate-api';
import * as reviewsRoute from '../reviews/route';

const BASE_URL = 'https://rate.vn/api/v1/rate/reviews';
const PUBLIC_CACHE_CONTROL = 'public, s-maxage=60, stale-while-revalidate=300';
const MASTER_ID = '33333333-3333-4333-8333-333333335808';
const MASTER_SLUG = 'apple-iphone-16-wave181';
const REVIEW_ID = '44444444-4444-4444-8444-444444445808';

let ipSeq = 10;
function nextIp(): string {
  ipSeq += 1;
  return `198.51.181.${(ipSeq % 200) + 10}`;
}

function makeBaseReview(
  overrides: Record<string, unknown> = {}
): Record<string, unknown> {
  return {
    id: REVIEW_ID,
    author_name: 'Buyer One',
    rating_star: 5,
    comment: 'Solid battery life and sharp OLED screen.',
    variation: '256GB Black',
    images: ['https://salt.tikicdn.com/pic-1.jpg'],
    created_at: '2026-12-20T10:00:00Z',
    reviewer_type: 'user',
    upvotes: 4,
    downvotes: 0,
    report_count: 0,
    helpfulness_weight: 1.25,
    criteria_ratings: { display: 5, battery: 5, camera: 4 },
    verdict: 'authentic',
    flag_category: 'authentic',
    include_in_rating: true,
    ...overrides,
  };
}

function makeBaseSummary(
  overrides: Record<string, unknown> = {}
): Record<string, unknown> {
  return {
    total_analyzed: 12,
    authentic_pct: 91.7,
    suspicious_pct: 8.3,
    fake_pct: 0,
    pros: ['Long battery life'],
    cons: ['High launch price'],
    ai_summary: 'Most verified buyers praise battery endurance.',
    ...overrides,
  };
}

function makeBasePage(
  overrides: Record<string, unknown> = {}
): Record<string, unknown> {
  return {
    reviews: [makeBaseReview()],
    totalCount: 1,
    nextCursor: null,
    hasMore: false,
    ...overrides,
  };
}

function makeRevokedProxy<T extends object>(target: T): T {
  const { proxy, revoke } = Proxy.revocable(target, {});
  revoke();
  return proxy;
}

function assertGetErrorInvariants(
  res: Response,
  expectedStatus: number,
  label: string
): void {
  assert.equal(res.status, expectedStatus, `${label}: unexpected status`);
  assert.equal(
    res.headers.get('cache-control'),
    'no-store',
    `${label}: expected Cache-Control: no-store`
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
    'GET, POST, OPTIONS',
    `${label}: expected Access-Control-Allow-Methods`
  );
}

interface ReviewsRouteStubs {
  serverRate?: Record<string, unknown>;
  itemApi?: Record<string, unknown>;
  isrGuards?: Record<string, unknown>;
  nextServer?: Record<string, unknown>;
}

async function withStubbedReviewsRoute(
  stubs: ReviewsRouteStubs,
  fn: (route: typeof reviewsRoute) => Promise<void>
): Promise<void> {
  const routePath = require.resolve('../reviews/route');
  const realServerRate = require('@/server/rate') as Record<string, unknown>;
  const realItemApi = require('@/server/rate/item-api') as Record<
    string,
    unknown
  >;
  const realIsrGuards = require('@/lib/isr-guards') as Record<string, unknown>;
  const realNextServer = require('next/server') as Record<string, unknown>;

  const defaultServerRate = {
    isCachedPublishedMasterProduct: async (id: string) => id === MASTER_ID,
    getCachedMasterProductBySlug: async (slug: string) =>
      slug === MASTER_SLUG ? { id: MASTER_ID, slug: MASTER_SLUG } : null,
    getCachedMasterProductReviewsPage: async () => makeBasePage(),
    getCachedMasterProductReviewSummary: async () => makeBaseSummary(),
  };

  const defaultItemApi = {
    resolveApiItemContext: async () => null,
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
    if (req === '@/server/rate') {
      return { ...realServerRate, ...defaultServerRate, ...stubs.serverRate };
    }
    if (req === '@/server/rate/item-api') {
      return { ...realItemApi, ...defaultItemApi, ...stubs.itemApi };
    }
    if (req === '@/lib/isr-guards' && stubs.isrGuards) {
      return { ...realIsrGuards, ...stubs.isrGuards };
    }
    if (req === 'next/server' && stubs.nextServer) {
      return { ...realNextServer, ...stubs.nextServer };
    }
    return origLoad.call(this, req, parent, isMain);
  };

  try {
    const isolated = require(routePath) as typeof reviewsRoute;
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

describe('Wave 181: GET /api/v1/rate/reviews 503 outages, URL bounds, nosniff, and null-proto hardening (DOS/Rate#5808)', () => {
  it('preserves exact existing export surface (GET, OPTIONS, POST, toReviewItem)', () => {
    assert.deepEqual(Object.keys(reviewsRoute).sort(), [
      'GET',
      'OPTIONS',
      'POST',
      'toReviewItem',
    ]);
  });

  describe('1. X-Content-Type-Options: nosniff, CORS, and Cache-Control across OPTIONS, GET 200/400/404/429/500/503, and POST', () => {
    it('emits nosniff on OPTIONS 204 without Cache-Control and handles immutable headers', async () => {
      const res = await reviewsRoute.OPTIONS();
      assert.equal(res.status, 204);
      assert.equal(res.headers.get('access-control-allow-origin'), '*');
      assert.equal(
        res.headers.get('access-control-allow-methods'),
        'GET, POST, OPTIONS'
      );
      assert.equal(
        res.headers.get('access-control-allow-headers'),
        'Content-Type, Authorization, X-Rate-Extension-Version'
      );
      assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
      assert.equal(res.headers.get('cache-control'), null);

      class ImmutableOptionsResponse extends NextResponse {
        override get headers(): Headers {
          const base = super.headers;
          return new Proxy(base, {
            get(target, prop) {
              if (prop === 'set') {
                return () => {
                  throw new TypeError('Headers are immutable');
                };
              }
              const value = Reflect.get(target, prop, target);
              return typeof value === 'function' ? value.bind(target) : value;
            },
          });
        }
      }

      await withStubbedReviewsRoute(
        { nextServer: { NextResponse: ImmutableOptionsResponse } },
        async (route) => {
          const immutableRes = await route.OPTIONS();
          assert.equal(immutableRes.status, 204);
          assert.equal(
            immutableRes.headers.get('x-content-type-options'),
            'nosniff'
          );
          assert.equal(immutableRes.headers.get('cache-control'), null);
        }
      );
    });

    it('emits public Cache-Control, CORS, nosniff, and null-prototype JSON envelope on GET 200', async () => {
      const capturedBodies: unknown[] = [];
      class CapturingNextResponse extends NextResponse {
        static override json<JsonBody>(
          body: JsonBody,
          init?: ResponseInit
        ): NextResponse<JsonBody> {
          capturedBodies.push(body);
          return NextResponse.json(body, init);
        }
      }

      await withStubbedReviewsRoute(
        { nextServer: { NextResponse: CapturingNextResponse } },
        async (route) => {
          const res = await route.GET(
            new NextRequest(`${BASE_URL}?slug=${MASTER_SLUG}`, {
              headers: { 'x-forwarded-for': nextIp() },
            })
          );
          assert.equal(res.status, 200);
          assert.equal(res.headers.get('cache-control'), PUBLIC_CACHE_CONTROL);
          assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
          assert.equal(res.headers.get('access-control-allow-origin'), '*');
          assert.equal(
            res.headers.get('access-control-allow-methods'),
            'GET, POST, OPTIONS'
          );

          assert.equal(capturedBodies.length, 1);
          const captured = capturedBodies[0] as Record<string, unknown>;
          assert.equal(Object.getPrototypeOf(captured), null);
          assert.equal(Object.getPrototypeOf(captured.summary), null);
          const dataArr = captured.data as Array<Record<string, unknown>>;
          assert.equal(dataArr.length, 1);
          assert.equal(Object.getPrototypeOf(dataArr[0]), null);
          assert.equal(
            Object.getPrototypeOf(dataArr[0]?.criteria_ratings),
            null
          );

          const rawText = await res.text();
          assert.equal(HAS_LONE_SURROGATE_RE.test(rawText), false);
          assert.equal(/\b\d+(?:\.\d+)?\/10\b/.test(rawText), false);

          const body = JSON.parse(rawText) as {
            ok: boolean;
            masterProductId: string;
            count: number;
            totalCount: number;
            nextCursor: string | null;
            hasMore: boolean;
            summary: { total_analyzed: number };
            data: Array<{ id: string }>;
          };
          assert.equal(body.ok, true);
          assert.equal(body.masterProductId, MASTER_ID);
          assert.equal(body.count, 1);
          assert.equal(body.totalCount, 1);
          assert.equal(body.nextCursor, null);
          assert.equal(body.hasMore, false);
          assert.equal(body.summary.total_analyzed, 12);
          assert.equal(body.data[0]?.id, REVIEW_ID);
        }
      );
    });

    it('emits nosniff, no-store, and null-prototype bodies on GET 400, 404, 429, and emits nosniff + private, no-store on POST', async () => {
      const capturedBodies: unknown[] = [];
      class CapturingNextResponse extends NextResponse {
        static override json<JsonBody>(
          body: JsonBody,
          init?: ResponseInit
        ): NextResponse<JsonBody> {
          capturedBodies.push(body);
          return NextResponse.json(body, init);
        }
      }

      await withStubbedReviewsRoute(
        { nextServer: { NextResponse: CapturingNextResponse } },
        async (route) => {
          // GET 400 (missing query params)
          const res400 = await route.GET(
            new NextRequest(BASE_URL, {
              headers: { 'x-forwarded-for': nextIp() },
            })
          );
          assertGetErrorInvariants(res400, 400, 'GET 400 missing params');
          assert.equal(Object.getPrototypeOf(capturedBodies.at(-1)), null);
          const body400 = (await res400.json()) as {
            ok: boolean;
            error: string;
          };
          assert.equal(body400.ok, false);
          assert.ok(body400.error.includes('?slug='));

          // GET 404 by slug
          const res404Slug = await route.GET(
            new NextRequest(`${BASE_URL}?slug=missing-slug-5808`, {
              headers: { 'x-forwarded-for': nextIp() },
            })
          );
          assertGetErrorInvariants(res404Slug, 404, 'GET 404 by slug');
          assert.equal(Object.getPrototypeOf(capturedBodies.at(-1)), null);
          assert.deepEqual(await res404Slug.json(), {
            ok: false,
            error: 'Product not found',
            code: 'NOT_FOUND',
          });

          // GET 404 by masterProductId
          const res404Id = await route.GET(
            new NextRequest(
              `${BASE_URL}?masterProductId=99999999-9999-4999-8999-999999995808`,
              { headers: { 'x-forwarded-for': nextIp() } }
            )
          );
          assertGetErrorInvariants(res404Id, 404, 'GET 404 by masterProductId');
          assert.equal(Object.getPrototypeOf(capturedBodies.at(-1)), null);
          assert.deepEqual(await res404Id.json(), {
            ok: false,
            error: 'Product not found',
            code: 'NOT_FOUND',
          });

          // GET 429 rate limit
          const origNow = Date.now;
          const pinnedNow = origNow();
          Date.now = () => pinnedNow;
          try {
            const limitedIp = nextIp();
            let res429: Response | null = null;
            for (let i = 0; i < 61; i += 1) {
              const r = await route.GET(
                new NextRequest(`${BASE_URL}?slug=${MASTER_SLUG}`, {
                  headers: { 'x-forwarded-for': limitedIp },
                })
              );
              if (r.status === 429) {
                res429 = r;
                break;
              }
            }
            assert.ok(res429, 'expected 429 after 60 GET requests');
            assertGetErrorInvariants(res429, 429, 'GET 429');
            assert.equal(res429.headers.get('retry-after'), '60');
            assert.equal(res429.headers.get('ratelimit-limit'), '60');
            assert.equal(res429.headers.get('ratelimit-remaining'), '0');
            assert.equal(res429.headers.get('ratelimit-reset'), '60');
            assert.equal(res429.headers.get('ratelimit-policy'), '60;w=60');
            const exposed429 = (
              res429.headers.get('access-control-expose-headers') ?? ''
            )
              .split(',')
              .map((h) => h.trim().toLowerCase());
            assert.ok(
              exposed429.includes('ratelimit-policy'),
              'GET 429 must expose RateLimit-Policy in Access-Control-Expose-Headers'
            );
            const body429 = (await res429.json()) as {
              ok: boolean;
              code: string;
            };
            assert.equal(body429.ok, false);
            assert.equal(body429.code, 'RATE_LIMIT_EXCEEDED');
          } finally {
            Date.now = origNow;
          }

          // GET 429 cursor limits (per-client 20/min and global 300/min, DOS/Rate#6687)
          // Pin clock 10 minutes in the past so global bucket expires once Date.now is restored.
          const cursorPinnedNow = origNow() - 600_000;
          Date.now = () => cursorPinnedNow;
          try {
            const cursorClientIp = nextIp();
            let cursorClient429: Response | null = null;
            for (let i = 0; i < 21; i += 1) {
              const r = await route.GET(
                new NextRequest(
                  `${BASE_URL}?slug=${MASTER_SLUG}&cursor=cursor-page-token`,
                  { headers: { 'x-forwarded-for': cursorClientIp } }
                )
              );
              if (r.status === 429) {
                cursorClient429 = r;
                break;
              }
            }
            assert.ok(
              cursorClient429,
              'expected 429 after 20 per-client cursor GET requests'
            );
            assertGetErrorInvariants(
              cursorClient429,
              429,
              'GET cursor per-client 429'
            );
            assert.equal(cursorClient429.headers.get('retry-after'), '60');
            assert.equal(cursorClient429.headers.get('ratelimit-limit'), '20');
            assert.equal(
              cursorClient429.headers.get('ratelimit-remaining'),
              '0'
            );
            assert.equal(cursorClient429.headers.get('ratelimit-reset'), '60');
            assert.equal(
              cursorClient429.headers.get('ratelimit-policy'),
              '20;w=60'
            );
            const exposedCursorClient429 = (
              cursorClient429.headers.get('access-control-expose-headers') ?? ''
            )
              .split(',')
              .map((h) => h.trim().toLowerCase());
            assert.ok(
              exposedCursorClient429.includes('ratelimit-policy'),
              'GET cursor per-client 429 must expose RateLimit-Policy'
            );

            // Rotate client keys until the global 300/min cursor ceiling trips.
            let cursorGlobal429: Response | null = null;
            for (let i = 0; i < 320; i += 1) {
              const r = await route.GET(
                new NextRequest(
                  `${BASE_URL}?slug=${MASTER_SLUG}&cursor=cursor-page-token`,
                  {
                    headers: {
                      'x-forwarded-for': `198.51.${182 + Math.floor(i / 250)}.${(i % 250) + 1}`,
                    },
                  }
                )
              );
              if (r.status === 429) {
                cursorGlobal429 = r;
                break;
              }
            }
            assert.ok(
              cursorGlobal429,
              'expected 429 after 300 global cursor GET requests'
            );
            assertGetErrorInvariants(
              cursorGlobal429,
              429,
              'GET cursor global 429'
            );
            assert.equal(cursorGlobal429.headers.get('retry-after'), '60');
            assert.equal(cursorGlobal429.headers.get('ratelimit-limit'), '300');
            assert.equal(
              cursorGlobal429.headers.get('ratelimit-remaining'),
              '0'
            );
            assert.equal(cursorGlobal429.headers.get('ratelimit-reset'), '60');
            assert.equal(
              cursorGlobal429.headers.get('ratelimit-policy'),
              '300;w=60'
            );
            const exposedCursorGlobal429 = (
              cursorGlobal429.headers.get('access-control-expose-headers') ?? ''
            )
              .split(',')
              .map((h) => h.trim().toLowerCase());
            assert.ok(
              exposedCursorGlobal429.includes('ratelimit-policy'),
              'GET cursor global 429 must expose RateLimit-Policy'
            );
            const bodyCursorGlobal429 = (await cursorGlobal429.json()) as {
              ok: boolean;
              code: string;
              error: string;
            };
            assert.equal(bodyCursorGlobal429.ok, false);
            assert.equal(bodyCursorGlobal429.code, 'RATE_LIMIT_EXCEEDED');
            assert.match(bodyCursorGlobal429.error, /busy/i);
          } finally {
            Date.now = origNow;
          }

          // POST 401 unauthenticated and 413 payload-too-large preserve private, no-store and emit nosniff
          const origSupabaseUrl = process.env.NEXT_PUBLIC_SUPABASE_URL;
          const origSupabaseAnonKey = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY;
          process.env.NEXT_PUBLIC_SUPABASE_URL = 'https://stub.supabase.test';
          process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY = 'anon-test-key';
          try {
            const resPost401 = await route.POST(
              new NextRequest(BASE_URL, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({}),
              })
            );
            assert.equal(resPost401.status, 401);
            assert.equal(
              resPost401.headers.get('cache-control'),
              'private, no-store'
            );
            assert.equal(
              resPost401.headers.get('x-content-type-options'),
              'nosniff'
            );

            const resPost413 = await route.POST(
              new NextRequest(BASE_URL, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ comment: 'a'.repeat(40_000) }),
              })
            );
            assert.equal(resPost413.status, 413);
            assert.equal(
              resPost413.headers.get('cache-control'),
              'private, no-store'
            );
            assert.equal(
              resPost413.headers.get('x-content-type-options'),
              'nosniff'
            );
          } finally {
            if (origSupabaseUrl === undefined) {
              delete process.env.NEXT_PUBLIC_SUPABASE_URL;
            } else {
              process.env.NEXT_PUBLIC_SUPABASE_URL = origSupabaseUrl;
            }
            if (origSupabaseAnonKey === undefined) {
              delete process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY;
            } else {
              process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY = origSupabaseAnonKey;
            }
          }
        }
      );
    });
  });

  describe('2. Outage mapping (503 SERVICE_UNAVAILABLE) vs non-outage 500 handling', () => {
    it('maps RateDataUnavailableError instances, cross-realm, and null-proto objects to 503 SERVICE_UNAVAILABLE with null-proto body', async () => {
      const outageErrors: Array<[string, unknown]> = [
        [
          'RateDataUnavailableError instance',
          new RateDataUnavailableError('reviews_page', {
            message: 'PGRST002 schema cache unavailable',
          }),
        ],
        [
          'cross-realm plain RateDataUnavailableError object',
          {
            name: 'RateDataUnavailableError',
            message: 'relation "rate.reviews" unavailable',
          },
        ],
        [
          'null-proto cross-realm RateDataUnavailableError object',
          Object.assign(Object.create(null) as Record<string, unknown>, {
            name: 'RateDataUnavailableError',
            message: 'statement timeout',
          }),
        ],
      ];

      for (const [label, outageErr] of outageErrors) {
        const capturedBodies: unknown[] = [];
        class CapturingNextResponse extends NextResponse {
          static override json<JsonBody>(
            body: JsonBody,
            init?: ResponseInit
          ): NextResponse<JsonBody> {
            capturedBodies.push(body);
            return NextResponse.json(body, init);
          }
        }

        // Outage from getCachedMasterProductReviewsPage
        await withStubbedReviewsRoute(
          {
            serverRate: {
              getCachedMasterProductReviewsPage: async () => {
                throw outageErr;
              },
            },
            nextServer: { NextResponse: CapturingNextResponse },
          },
          async (route) => {
            const res = await route.GET(
              new NextRequest(`${BASE_URL}?slug=${MASTER_SLUG}`, {
                headers: { 'x-forwarded-for': nextIp() },
              })
            );
            assertGetErrorInvariants(res, 503, `reviewsPage ${label}`);
            assert.equal(capturedBodies.length, 1);
            assert.equal(Object.getPrototypeOf(capturedBodies[0]), null);
            const body = (await res.json()) as {
              ok: boolean;
              error: string;
              code: string;
            };
            assert.deepEqual(body, {
              ok: false,
              error: 'Reviews are temporarily unavailable',
              code: 'SERVICE_UNAVAILABLE',
            });
            assert.equal(
              /PGRST|relation|schema|timeout/i.test(body.error),
              false
            );
          }
        );
      }

      // Also verify outages thrown from masterProductId check, slug lookup, and summary lookup
      const outage = new RateDataUnavailableError('db_down', {
        message: 'PGRST002 down',
      });

      await withStubbedReviewsRoute(
        {
          serverRate: {
            isCachedPublishedMasterProduct: async () => {
              throw outage;
            },
          },
        },
        async (route) => {
          const res = await route.GET(
            new NextRequest(`${BASE_URL}?masterProductId=${MASTER_ID}`, {
              headers: { 'x-forwarded-for': nextIp() },
            })
          );
          assertGetErrorInvariants(res, 503, 'isCachedPublishedMasterProduct');
          assert.deepEqual(await res.json(), {
            ok: false,
            error: 'Reviews are temporarily unavailable',
            code: 'SERVICE_UNAVAILABLE',
          });
        }
      );

      await withStubbedReviewsRoute(
        {
          serverRate: {
            getCachedMasterProductBySlug: async () => {
              throw outage;
            },
          },
        },
        async (route) => {
          const res = await route.GET(
            new NextRequest(`${BASE_URL}?slug=${MASTER_SLUG}`, {
              headers: { 'x-forwarded-for': nextIp() },
            })
          );
          assertGetErrorInvariants(res, 503, 'getCachedMasterProductBySlug');
          assert.equal(
            ((await res.json()) as { code: string }).code,
            'SERVICE_UNAVAILABLE'
          );
        }
      );

      await withStubbedReviewsRoute(
        {
          serverRate: {
            getCachedMasterProductReviewSummary: async () => {
              throw outage;
            },
          },
        },
        async (route) => {
          const res = await route.GET(
            new NextRequest(`${BASE_URL}?slug=${MASTER_SLUG}`, {
              headers: { 'x-forwarded-for': nextIp() },
            })
          );
          assertGetErrorInvariants(
            res,
            503,
            'getCachedMasterProductReviewSummary'
          );
          assert.equal(
            ((await res.json()) as { code: string }).code,
            'SERVICE_UNAVAILABLE'
          );
        }
      );
    });

    it('keeps plain { code: PGRST503, status: 503 }, non-outage errors, throwing guards, revoked Proxy, and throwing request getters at 500 with null-proto body', async () => {
      const throwingNameObj = Object.defineProperty({}, 'name', {
        enumerable: true,
        get() {
          throw new Error('hostile name getter');
        },
      });
      const revokedErr = makeRevokedProxy({
        name: 'RateDataUnavailableError',
      });

      const nonOutageErrors: Array<[string, unknown]> = [
        [
          'plain PGRST503 object without RateDataUnavailableError name',
          { code: 'PGRST503', status: 503, message: 'Upstream timeout' },
        ],
        ['generic Error', new Error('PGRST999 unexpected query failure')],
        ['throwing name getter object', throwingNameObj],
        ['revoked Proxy error', revokedErr],
      ];

      for (const [label, err] of nonOutageErrors) {
        const capturedBodies: unknown[] = [];
        class CapturingNextResponse extends NextResponse {
          static override json<JsonBody>(
            body: JsonBody,
            init?: ResponseInit
          ): NextResponse<JsonBody> {
            capturedBodies.push(body);
            return NextResponse.json(body, init);
          }
        }

        await withStubbedReviewsRoute(
          {
            serverRate: {
              getCachedMasterProductReviewsPage: async () => {
                throw err;
              },
            },
            nextServer: { NextResponse: CapturingNextResponse },
          },
          async (route) => {
            const res = await route.GET(
              new NextRequest(`${BASE_URL}?slug=${MASTER_SLUG}`, {
                headers: { 'x-forwarded-for': nextIp() },
              })
            );
            assertGetErrorInvariants(res, 500, label);
            assert.equal(capturedBodies.length, 1);
            assert.equal(Object.getPrototypeOf(capturedBodies[0]), null);
            assert.deepEqual(await res.json(), {
              ok: false,
              error: 'Failed to fetch product reviews',
            });
          }
        );
      }

      // Throwing isRateDataUnavailableError guard falls safely to 500
      await withStubbedReviewsRoute(
        {
          serverRate: {
            getCachedMasterProductReviewsPage: async () => {
              throw new RateDataUnavailableError('db', { message: 'down' });
            },
          },
          isrGuards: {
            isRateDataUnavailableError: () => {
              throw new Error('outage guard exploded');
            },
          },
        },
        async (route) => {
          const res = await route.GET(
            new NextRequest(`${BASE_URL}?slug=${MASTER_SLUG}`, {
              headers: { 'x-forwarded-for': nextIp() },
            })
          );
          assertGetErrorInvariants(res, 500, 'throwing outage guard');
          assert.deepEqual(await res.json(), {
            ok: false,
            error: 'Failed to fetch product reviews',
          });
        }
      );

      // Non-plain page result -> 500
      await withStubbedReviewsRoute(
        {
          serverRate: {
            getCachedMasterProductReviewsPage: async () => null,
          },
        },
        async (route) => {
          const res = await route.GET(
            new NextRequest(`${BASE_URL}?slug=${MASTER_SLUG}`, {
              headers: { 'x-forwarded-for': nextIp() },
            })
          );
          assertGetErrorInvariants(res, 500, 'non-plain page result');
          assert.deepEqual(await res.json(), {
            ok: false,
            error: 'Failed to fetch product reviews',
          });
        }
      );

      // Revoked Proxy request, throwing headers getter, throwing nextUrl getter, throwing url getter -> 500
      await withStubbedReviewsRoute({}, async (route) => {
        const revokedReq = makeRevokedProxy(
          new NextRequest(`${BASE_URL}?slug=${MASTER_SLUG}`)
        );
        const revokedRes = await route.GET(revokedReq);
        assertGetErrorInvariants(revokedRes, 500, 'revoked Proxy request');
        assert.deepEqual(await revokedRes.json(), {
          ok: false,
          error: 'Failed to fetch product reviews',
        });

        const throwingHeadersReq = {
          get headers() {
            throw new Error('hostile headers getter');
          },
          url: `${BASE_URL}?slug=${MASTER_SLUG}`,
        } as unknown as NextRequest;
        const throwingHeadersRes = await route.GET(throwingHeadersReq);
        assertGetErrorInvariants(
          throwingHeadersRes,
          500,
          'throwing headers getter'
        );

        const throwingNextUrlReq = {
          headers: new Headers({ 'x-forwarded-for': nextIp() }),
          get nextUrl() {
            throw new Error('hostile nextUrl getter');
          },
        } as unknown as NextRequest;
        const throwingNextUrlRes = await route.GET(throwingNextUrlReq);
        assertGetErrorInvariants(
          throwingNextUrlRes,
          500,
          'throwing nextUrl getter'
        );

        const throwingUrlReq = {
          headers: new Headers({ 'x-forwarded-for': nextIp() }),
          nextUrl: {
            searchParams: new URLSearchParams(`slug=${MASTER_SLUG}`),
          },
          get url() {
            throw new Error('hostile request.url getter');
          },
        } as unknown as NextRequest;
        const throwingUrlRes = await route.GET(throwingUrlReq);
        assertGetErrorInvariants(throwingUrlRes, 500, 'throwing url getter');
      });
    });
  });

  describe('3. Bounded URL and query validation (400 INVALID_QUERY), standard Request fallback, and override priority', () => {
    it('accepts exact 64 params, 8192-char URL, standard Request, relative URL, percent-encoded %ED%A0%80, and nextUrl.searchParams override priority', async () => {
      await withStubbedReviewsRoute({}, async (route) => {
        // Exact 64 query params
        const params64 = [
          `slug=${MASTER_SLUG}`,
          ...Array.from({ length: 63 }, (_, i) => `k${i}=1`),
        ].join('&');
        const res64 = await route.GET(
          new NextRequest(`${BASE_URL}?${params64}`, {
            headers: { 'x-forwarded-for': nextIp() },
          })
        );
        assert.equal(res64.status, 200);
        assert.equal(res64.headers.get('x-content-type-options'), 'nosniff');

        // Exact 8,192-char URL
        const prefix = `${BASE_URL}?slug=${MASTER_SLUG}&p=`;
        const exactUrl = prefix + 'a'.repeat(8_192 - prefix.length);
        assert.equal(exactUrl.length, 8_192);
        const res8192 = await route.GET({
          headers: new Headers({ 'x-forwarded-for': nextIp() }),
          url: exactUrl,
        } as unknown as NextRequest);
        assert.equal(res8192.status, 200);
        assert.equal(res8192.headers.get('x-content-type-options'), 'nosniff');

        // Standard Web Request fallback (no nextUrl property)
        const stdRequest = new Request(`${BASE_URL}?slug=${MASTER_SLUG}`, {
          headers: { 'x-forwarded-for': nextIp() },
        });
        const resStd = await route.GET(stdRequest as unknown as NextRequest);
        assert.equal(resStd.status, 200);
        assert.equal(resStd.headers.get('x-content-type-options'), 'nosniff');
        assert.equal(((await resStd.json()) as { ok: boolean }).ok, true);

        // Relative URL
        const resRelative = await route.GET({
          headers: new Headers({ 'x-forwarded-for': nextIp() }),
          url: `/api/v1/rate/reviews?slug=${MASTER_SLUG}`,
        } as unknown as NextRequest);
        assert.equal(resRelative.status, 200);
        assert.equal(
          resRelative.headers.get('x-content-type-options'),
          'nosniff'
        );

        // Percent-encoded invalid UTF-8 (%ED%A0%80) returns clean 400/404 with no-store + nosniff
        const resPctSurrogate = await route.GET(
          new NextRequest(`${BASE_URL}?slug=bad%ED%A0%80slug&v=%ED%B0%80`, {
            headers: { 'x-forwarded-for': nextIp() },
          })
        );
        assert.ok(
          resPctSurrogate.status === 400 || resPctSurrogate.status === 404,
          `expected 400 or 404 on %ED%A0%80, got ${resPctSurrogate.status}`
        );
        assert.equal(resPctSurrogate.headers.get('cache-control'), 'no-store');
        assert.equal(
          resPctSurrogate.headers.get('x-content-type-options'),
          'nosniff'
        );
      });

      // Validated nextUrl.searchParams override priority (both distinct valid request.url and validatedHref fast-path)
      const seenSlugs: string[] = [];
      await withStubbedReviewsRoute(
        {
          serverRate: {
            getCachedMasterProductBySlug: async (slug: string) => {
              seenSlugs.push(slug);
              return { id: MASTER_ID, slug };
            },
          },
        },
        async (route) => {
          // Different valid request.url + nextUrl.searchParams override
          const overrideRes = await route.GET({
            headers: new Headers({ 'x-forwarded-for': nextIp() }),
            nextUrl: {
              href: `${BASE_URL}?slug=from-href`,
              searchParams: new URLSearchParams('slug=from-search-params'),
            },
            url: `${BASE_URL}?slug=from-request-url`,
          } as unknown as NextRequest);
          assert.equal(overrideRes.status, 200);
          assert.equal(seenSlugs[0], 'from-search-params');

          // Matching validatedHref fast-path still honors nextUrl.searchParams override
          const fastPathRes = await route.GET({
            headers: new Headers({ 'x-forwarded-for': nextIp() }),
            nextUrl: {
              href: `${BASE_URL}?slug=same-href`,
              searchParams: new URLSearchParams('slug=fast-path-override'),
            },
            url: `${BASE_URL}?slug=same-href`,
          } as unknown as NextRequest);
          assert.equal(fastPathRes.status, 200);
          assert.equal(seenSlugs[1], 'fast-path-override');

          // Valid nextUrl.href without searchParams or request.url falls back to parsedHref params
          const hrefOnlyRes = await route.GET({
            headers: new Headers({ 'x-forwarded-for': nextIp() }),
            nextUrl: {
              href: `${BASE_URL}?slug=href-only-slug`,
            },
          } as unknown as NextRequest);
          assert.equal(hrefOnlyRes.status, 200);
          assert.equal(seenSlugs[2], 'href-only-slug');

          // Explicit undefined nextUrl.href stays valid
          const undefHrefRes = await route.GET({
            headers: new Headers({ 'x-forwarded-for': nextIp() }),
            nextUrl: {
              href: undefined,
              searchParams: new URLSearchParams('slug=undef-href-slug'),
            },
            url: `${BASE_URL}?slug=ignored-url-slug`,
          } as unknown as NextRequest);
          assert.equal(undefHrefRes.status, 200);
          assert.equal(seenSlugs[3], 'undef-href-slug');
        }
      );
    });

    it('rejects >8192-char URLs, >64 params, non-string nextUrl.href, protocol-relative, non-http(s), control chars, and raw lone surrogates with 400 INVALID_QUERY', async () => {
      let backendCalls = 0;
      const capturedBodies: unknown[] = [];
      class CapturingNextResponse extends NextResponse {
        static override json<JsonBody>(
          body: JsonBody,
          init?: ResponseInit
        ): NextResponse<JsonBody> {
          capturedBodies.push(body);
          return NextResponse.json(body, init);
        }
      }

      const params65 = Array.from({ length: 65 }, (_, i) => `k${i}=1`).join(
        '&'
      );
      const prefix = `${BASE_URL}?slug=${MASTER_SLUG}&p=`;
      const overUrl = prefix + 'a'.repeat(8_193 - prefix.length);
      assert.equal(overUrl.length, 8_193);

      const mkHeaders = () => new Headers({ 'x-forwarded-for': nextIp() });

      const invalidRequests: Array<[string, NextRequest]> = [
        [
          '65 params on NextRequest',
          new NextRequest(`${BASE_URL}?${params65}`, { headers: mkHeaders() }),
        ],
        [
          '65 params on request.url',
          {
            headers: mkHeaders(),
            url: `${BASE_URL}?${params65}`,
          } as unknown as NextRequest,
        ],
        [
          '65 params on nextUrl.href with empty searchParams',
          {
            headers: mkHeaders(),
            nextUrl: {
              href: `${BASE_URL}?${params65}`,
              searchParams: new URLSearchParams(),
            },
          } as unknown as NextRequest,
        ],
        [
          '65 params on nextUrl.searchParams with valid url',
          {
            headers: mkHeaders(),
            nextUrl: {
              href: `${BASE_URL}?slug=${MASTER_SLUG}`,
              searchParams: new URLSearchParams(params65),
            },
            url: `${BASE_URL}?slug=${MASTER_SLUG}`,
          } as unknown as NextRequest,
        ],
        [
          '8193-char NextRequest',
          new NextRequest(overUrl, { headers: mkHeaders() }),
        ],
        [
          '8193-char request.url',
          { headers: mkHeaders(), url: overUrl } as unknown as NextRequest,
        ],
        [
          '8193-char nextUrl.href with valid searchParams',
          {
            headers: mkHeaders(),
            nextUrl: {
              href: overUrl,
              searchParams: new URLSearchParams(`slug=${MASTER_SLUG}`),
            },
          } as unknown as NextRequest,
        ],
        [
          'valid nextUrl.searchParams paired with 8193-char request.url',
          {
            headers: mkHeaders(),
            nextUrl: {
              href: `${BASE_URL}?slug=${MASTER_SLUG}`,
              searchParams: new URLSearchParams(`slug=${MASTER_SLUG}`),
            },
            url: overUrl,
          } as unknown as NextRequest,
        ],
        [
          'valid nextUrl.searchParams paired with 65-param request.url',
          {
            headers: mkHeaders(),
            nextUrl: {
              href: `${BASE_URL}?slug=${MASTER_SLUG}`,
              searchParams: new URLSearchParams(`slug=${MASTER_SLUG}`),
            },
            url: `${BASE_URL}?${params65}`,
          } as unknown as NextRequest,
        ],
        [
          'valid nextUrl.searchParams paired with protocol-relative request.url',
          {
            headers: mkHeaders(),
            nextUrl: {
              href: `${BASE_URL}?slug=${MASTER_SLUG}`,
              searchParams: new URLSearchParams(`slug=${MASTER_SLUG}`),
            },
            url: `//evil.example/api/v1/rate/reviews?slug=${MASTER_SLUG}`,
          } as unknown as NextRequest,
        ],
        [
          'non-string non-undefined nextUrl.href (number)',
          {
            headers: mkHeaders(),
            nextUrl: {
              href: 12345,
              searchParams: new URLSearchParams(`slug=${MASTER_SLUG}`),
            },
            url: `${BASE_URL}?slug=${MASTER_SLUG}`,
          } as unknown as NextRequest,
        ],
        [
          'non-string non-undefined nextUrl.href (null)',
          {
            headers: mkHeaders(),
            nextUrl: {
              href: null,
              searchParams: new URLSearchParams(`slug=${MASTER_SLUG}`),
            },
            url: `${BASE_URL}?slug=${MASTER_SLUG}`,
          } as unknown as NextRequest,
        ],
        [
          'non-string non-undefined nextUrl.href (object)',
          {
            headers: mkHeaders(),
            nextUrl: {
              href: {},
              searchParams: new URLSearchParams(`slug=${MASTER_SLUG}`),
            },
            url: `${BASE_URL}?slug=${MASTER_SLUG}`,
          } as unknown as NextRequest,
        ],
        [
          'non-string request.url',
          { headers: mkHeaders(), url: 99999 } as unknown as NextRequest,
        ],
        [
          'null nextUrl',
          {
            headers: mkHeaders(),
            nextUrl: null,
            url: `${BASE_URL}?slug=${MASTER_SLUG}`,
          } as unknown as NextRequest,
        ],
        [
          'protocol-relative //',
          {
            headers: mkHeaders(),
            url: `//evil.example/api/v1/rate/reviews?slug=${MASTER_SLUG}`,
          } as unknown as NextRequest,
        ],
        [
          'leading-space protocol-relative //',
          {
            headers: mkHeaders(),
            url: `  //evil.example/api/v1/rate/reviews?slug=${MASTER_SLUG}`,
          } as unknown as NextRequest,
        ],
        [
          'backslash protocol-relative /\\',
          {
            headers: mkHeaders(),
            url: `/\\evil.example/api/v1/rate/reviews?slug=${MASTER_SLUG}`,
          } as unknown as NextRequest,
        ],
        [
          'leading backslash \\',
          {
            headers: mkHeaders(),
            url: `\\evil.example/api/v1/rate/reviews?slug=${MASTER_SLUG}`,
          } as unknown as NextRequest,
        ],
        [
          'javascript scheme',
          {
            headers: mkHeaders(),
            url: 'javascript:alert(1)',
          } as unknown as NextRequest,
        ],
        [
          'file scheme',
          {
            headers: mkHeaders(),
            url: 'file:///etc/passwd',
          } as unknown as NextRequest,
        ],
        [
          'ftp scheme',
          {
            headers: mkHeaders(),
            url: 'ftp://example.com/reviews',
          } as unknown as NextRequest,
        ],
        [
          'CRLF control char in URL',
          {
            headers: mkHeaders(),
            url: `${BASE_URL}?slug=${MASTER_SLUG}\r\nX-Inject: 1`,
          } as unknown as NextRequest,
        ],
        [
          'NUL byte control char in URL',
          {
            headers: mkHeaders(),
            url: `${BASE_URL}?slug=${MASTER_SLUG}\u0000`,
          } as unknown as NextRequest,
        ],
        [
          'TAB control char in URL',
          {
            headers: mkHeaders(),
            url: `${BASE_URL}?slug=${MASTER_SLUG}\t1`,
          } as unknown as NextRequest,
        ],
        [
          'raw lone high surrogate in request.url',
          {
            headers: mkHeaders(),
            url: `${BASE_URL}?slug=${MASTER_SLUG}\uD800`,
          } as unknown as NextRequest,
        ],
        [
          'raw lone low surrogate in request.url',
          {
            headers: mkHeaders(),
            url: `${BASE_URL}?slug=${MASTER_SLUG}\uDC00`,
          } as unknown as NextRequest,
        ],
        [
          'raw lone surrogate in nextUrl.href',
          {
            headers: mkHeaders(),
            nextUrl: { href: `${BASE_URL}?slug=${MASTER_SLUG}\uD800` },
          } as unknown as NextRequest,
        ],
        [
          'raw lone surrogate in nextUrl.searchParams',
          {
            headers: mkHeaders(),
            nextUrl: {
              href: `${BASE_URL}?slug=${MASTER_SLUG}`,
              searchParams: {
                entries: () => [['slug', `${MASTER_SLUG}\uD800`]],
              },
            },
            url: `${BASE_URL}?slug=${MASTER_SLUG}`,
          } as unknown as NextRequest,
        ],
        [
          'empty URL',
          { headers: mkHeaders(), url: '' } as unknown as NextRequest,
        ],
        [
          'whitespace-only URL',
          { headers: mkHeaders(), url: '   ' } as unknown as NextRequest,
        ],
        [
          'missing url and nextUrl',
          { headers: mkHeaders() } as unknown as NextRequest,
        ],
      ];

      await withStubbedReviewsRoute(
        {
          serverRate: {
            getCachedMasterProductBySlug: async () => {
              backendCalls += 1;
              return { id: MASTER_ID, slug: MASTER_SLUG };
            },
            isCachedPublishedMasterProduct: async () => {
              backendCalls += 1;
              return true;
            },
            getCachedMasterProductReviewsPage: async () => {
              backendCalls += 1;
              return makeBasePage();
            },
          },
          nextServer: { NextResponse: CapturingNextResponse },
        },
        async (route) => {
          for (const [label, req] of invalidRequests) {
            const prevCount = capturedBodies.length;
            const res = await route.GET(req);
            assertGetErrorInvariants(res, 400, label);
            assert.equal(capturedBodies.length, prevCount + 1);
            assert.equal(
              Object.getPrototypeOf(capturedBodies[capturedBodies.length - 1]),
              null,
              `${label}: expected null-prototype 400 body`
            );
            assert.deepEqual(await res.json(), {
              ok: false,
              error: 'Invalid request query',
              code: 'INVALID_QUERY',
            });
          }
          assert.equal(
            backendCalls,
            0,
            'rejected 400 INVALID_QUERY requests must never hit backend lookups'
          );
        }
      );
    });
  });

  describe('4. Null-prototype, cycle-safe, DAG-preserving, sparse-array-safe, and lone-surrogate-safe serialization', () => {
    it('deep-sanitizes reviews and summary with cycles, DAG nodes, sparse arrays, unsafe keys, -0, NaN, and lone surrogates', async () => {
      const capturedBodies: unknown[] = [];
      class CapturingNextResponse extends NextResponse {
        static override json<JsonBody>(
          body: JsonBody,
          init?: ResponseInit
        ): NextResponse<JsonBody> {
          capturedBodies.push(body);
          return NextResponse.json(body, init);
        }
      }

      const sharedDagCriteria = {
        display: 5,
        battery: -0,
        note: 'verified\uD800badge',
        badNum: Number.NaN,
      };

      const reviewA: Record<string, unknown> = makeBaseReview({
        id: '44444444-4444-4444-8444-444444440001',
        author_name: 'Alice\uD800',
        comment: 'Great screen\uDC00 and fast charging.',
        criteria_ratings: sharedDagCriteria,
        sharedMeta: sharedDagCriteria,
        zeroVal: -0,
        infVal: Number.POSITIVE_INFINITY,
        Constructor: 'drop-constructor',
        PROTOTYPE: 'drop-prototype',
        'bad\uD800Key': 'val\uDC00',
      });
      Object.defineProperty(reviewA, '__proto__', {
        value: { polluted: true },
        enumerable: true,
        configurable: true,
        writable: true,
      });
      Object.defineProperty(reviewA, 'throwingProp', {
        enumerable: true,
        configurable: true,
        get() {
          throw new Error('throwing review getter');
        },
      });
      reviewA.self = reviewA;

      const reviewB: Record<string, unknown> = makeBaseReview({
        id: '44444444-4444-4444-8444-444444440002',
        author_name: 'Bob\uDC00',
        criteria_ratings: sharedDagCriteria,
      });

      const holeWatchReviews = createHoleWatch();
      const sparseReviews = new Array<unknown>(1_000_000);
      sparseReviews[0] = reviewA;
      sparseReviews[999_999] = reviewB;
      const trackedReviews = holeWatchReviews.track(sparseReviews);

      const hostilePage: Record<string, unknown> = {
        reviews: trackedReviews,
        totalCount: -0,
        nextCursor: 'cursor\uD800token',
        hasMore: true,
      };
      reviewA.pageRef = hostilePage;
      reviewA.listRef = trackedReviews;

      const holeWatchPros = createHoleWatch();
      const sparsePros = new Array<unknown>(500_000);
      sparsePros[0] = 'Fast\uD800 charging';
      sparsePros[499_999] = 'Bright\uDC00 display';
      const trackedPros = holeWatchPros.track(sparsePros);

      const hostileSummary: Record<string, unknown> = makeBaseSummary({
        total_analyzed: -0,
        authentic_pct: Number.NaN,
        pros: trackedPros,
        ai_summary: 'Summary\uD800 text\uDC00',
        sharedMeta: sharedDagCriteria,
        Constructor: 'drop-summary-constructor',
      });
      hostileSummary.self = hostileSummary;

      await withStubbedReviewsRoute(
        {
          serverRate: {
            getCachedMasterProductReviewsPage: async () => hostilePage,
            getCachedMasterProductReviewSummary: async () => hostileSummary,
          },
          nextServer: { NextResponse: CapturingNextResponse },
        },
        async (route) => {
          const res = await route.GET(
            new NextRequest(`${BASE_URL}?slug=${MASTER_SLUG}`, {
              headers: { 'x-forwarded-for': nextIp() },
            })
          );
          assert.equal(res.status, 200);
          assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
          holeWatchReviews.assertNoHoleScan();
          holeWatchPros.assertNoHoleScan();

          const rawText = await res.text();
          assert.equal(
            HAS_LONE_SURROGATE_RE.test(rawText),
            false,
            'serialized GET 200 response must contain zero lone UTF-16 surrogates'
          );

          assert.equal(capturedBodies.length, 1);
          const envelope = capturedBodies[0] as Record<string, unknown>;
          assert.equal(Object.getPrototypeOf(envelope), null);
          assert.equal(envelope.ok, true);
          assert.equal(envelope.count, 2);
          assert.equal(Object.is(envelope.totalCount, 0), true);
          assert.equal(envelope.nextCursor, 'cursortoken');
          assert.equal(envelope.hasMore, true);

          const data = envelope.data as Array<Record<string, unknown>>;
          assert.equal(data.length, 2);
          const cleanA = data[0]!;
          const cleanB = data[1]!;
          assert.equal(Object.getPrototypeOf(cleanA), null);
          assert.equal(Object.getPrototypeOf(cleanB), null);
          assert.equal(cleanA.author_name, 'Alice');
          assert.equal(cleanA.comment, 'Great screen and fast charging.');
          assert.equal(cleanA.badKey, 'val');
          assert.equal(Object.is(cleanA.zeroVal, 0), true);
          assert.equal(cleanA.infVal, null);
          assert.equal(Object.hasOwn(cleanA, '__proto__'), false);
          assert.equal(Object.hasOwn(cleanA, 'Constructor'), false);
          assert.equal(Object.hasOwn(cleanA, 'PROTOTYPE'), false);
          assert.equal(Object.hasOwn(cleanA, 'self'), false);
          assert.equal(Object.hasOwn(cleanA, 'pageRef'), false);
          assert.equal(Object.hasOwn(cleanA, 'listRef'), false);
          assert.equal(Object.hasOwn(cleanA, 'throwingProp'), false);

          // Shared DAG object preserved across reviewA, reviewB, and summary
          const critA = cleanA.criteria_ratings as Record<string, unknown>;
          const metaA = cleanA.sharedMeta as Record<string, unknown>;
          const critB = cleanB.criteria_ratings as Record<string, unknown>;
          assert.equal(Object.getPrototypeOf(critA), null);
          assert.equal(Object.getPrototypeOf(metaA), null);
          assert.equal(Object.getPrototypeOf(critB), null);
          assert.equal(critA.note, 'verifiedbadge');
          assert.equal(metaA.note, 'verifiedbadge');
          assert.equal(critB.note, 'verifiedbadge');
          assert.equal(Object.is(critA.battery, 0), true);
          assert.equal(critA.badNum, null);

          const cleanSummary = envelope.summary as Record<string, unknown>;
          assert.equal(Object.getPrototypeOf(cleanSummary), null);
          assert.equal(Object.is(cleanSummary.total_analyzed, 0), true);
          assert.equal(cleanSummary.authentic_pct, null);
          assert.equal(cleanSummary.ai_summary, 'Summary text');
          assert.deepEqual(cleanSummary.pros, [
            'Fast charging',
            'Bright display',
          ]);
          assert.equal(Object.hasOwn(cleanSummary, 'self'), false);
          assert.equal(Object.hasOwn(cleanSummary, 'Constructor'), false);
          const summaryMeta = cleanSummary.sharedMeta as Record<
            string,
            unknown
          >;
          assert.equal(Object.getPrototypeOf(summaryMeta), null);
          assert.equal(summaryMeta.note, 'verifiedbadge');
        }
      );
    });
  });

  describe('5. Object.prototype pollution isolation', () => {
    it('ignores polluted Object.prototype properties on request, nextUrl, itemContext, product, and page', async () => {
      await withStubbedReviewsRoute(
        {
          serverRate: {
            getCachedMasterProductBySlug: async (slug: string) =>
              slug === MASTER_SLUG ? { id: MASTER_ID, slug: MASTER_SLUG } : {},
            getCachedMasterProductReviewsPage: async () => ({
              reviews: [],
            }),
          },
          itemApi: {
            resolveApiItemContext: async () => ({}),
          },
        },
        async (route) => {
          await withPollutedObjectProto(
            {
              nextUrl: {
                value: {
                  href: '//evil.example/polluted',
                  searchParams: new URLSearchParams('slug=polluted'),
                },
                writable: true,
                enumerable: true,
                configurable: true,
              },
              url: {
                value: '//evil.example/polluted-url',
                writable: true,
                enumerable: true,
                configurable: true,
              },
              href: {
                value: '//evil.example/polluted-href',
                writable: true,
                enumerable: true,
                configurable: true,
              },
              searchParams: {
                value: new URLSearchParams('slug=polluted'),
                writable: true,
                enumerable: true,
                configurable: true,
              },
              headers: {
                value: new Headers({ 'x-forwarded-for': '203.0.113.99' }),
                writable: true,
                enumerable: true,
                configurable: true,
              },
              selected: {
                value: { slug: 'polluted-slug' },
                writable: true,
                enumerable: true,
                configurable: true,
              },
              id: {
                value: 'polluted-id',
                writable: true,
                enumerable: true,
                configurable: true,
              },
              totalCount: {
                value: 999,
                writable: true,
                enumerable: true,
                configurable: true,
              },
              nextCursor: {
                value: 'polluted-cursor',
                writable: true,
                enumerable: true,
                configurable: true,
              },
              hasMore: {
                value: true,
                writable: true,
                enumerable: true,
                configurable: true,
              },
            },
            async () => {
              // Valid request ignores polluted Object.prototype fields
              const okRes = await route.GET({
                headers: new Headers({ 'x-forwarded-for': nextIp() }),
                nextUrl: {},
                url: `/api/v1/rate/reviews?slug=${MASTER_SLUG}`,
              } as unknown as NextRequest);
              assert.equal(okRes.status, 200);
              assert.equal(
                okRes.headers.get('x-content-type-options'),
                'nosniff'
              );
              const okBody = (await okRes.json()) as {
                ok: boolean;
                masterProductId: string;
                totalCount: number;
                nextCursor: string | null;
                hasMore: boolean;
              };
              assert.equal(okBody.ok, true);
              assert.equal(okBody.masterProductId, MASTER_ID);
              assert.equal(okBody.totalCount, 0);
              assert.equal(okBody.nextCursor, null);
              assert.equal(okBody.hasMore, false);

              // Missing product id does not inherit Object.prototype.id -> 404
              const missingRes = await route.GET({
                headers: new Headers({ 'x-forwarded-for': nextIp() }),
                url: '/api/v1/rate/reviews?slug=unknown-product',
              } as unknown as NextRequest);
              assertGetErrorInvariants(
                missingRes,
                404,
                'polluted product.id must still 404'
              );
            }
          );
        }
      );
    });
  });
});
