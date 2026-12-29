import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import Module from 'node:module';
import { dirname, join } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { NextRequest, NextResponse } from 'next/server';
import { HAS_LONE_SURROGATE_RE } from '@/lib/client-guards';
import { createHoleWatch } from '@/lib/__tests__/sparse-guard';
import { RateDataUnavailableError } from '@/lib/rate-api';
import * as extensionLookupRoute from '../extension/lookup/route';

const BASE_URL = 'https://rate.vn/api/v1/rate/extension/lookup';
const PUBLIC_CACHE_CONTROL = 'public, s-maxage=30, stale-while-revalidate=120';
const MASTER_ID = '22222222-2222-4222-8222-222222222180';

let ipSeq = 10;
function nextIp(): string {
  ipSeq += 1;
  return `198.51.100.${(ipSeq % 200) + 10}`;
}

function makeBaseLookupResult(
  overrides: Record<string, unknown> = {}
): Record<string, unknown> {
  return {
    found: true,
    entityType: 'product',
    categorySlug: 'smartphones',
    currency: 'VND',
    productDetailUrl: '/smartphones/apple-iphone-16-128gb',
    leaderboardUrl: '/leaderboard?cat=smartphones',
    masterProduct: {
      id: MASTER_ID,
      slug: 'apple-iphone-16-128gb',
      name: 'Apple iPhone 16 128GB',
      brand: 'Apple',
      model: 'iPhone 16',
      status: 'published',
      rating_score: 4.35,
      user_rating_weighted: 4.4,
      authentic_review_count: 18,
      total_reviews: 20,
      specifications: { category_slug: 'smartphones' },
    },
    item: {
      id: MASTER_ID,
      slug: 'apple-iphone-16-128gb',
      name: 'Apple iPhone 16 128GB',
      brand: 'Apple',
      model: 'iPhone 16',
      category_slug: 'smartphones',
    },
    matchedOffer: {
      id: 'offer-1',
      platform: 'cellphones',
      title: 'Apple iPhone 16 128GB',
      price_current: 21_990_000,
      merchant: {
        id: 'merchant-1',
        name: 'CellphoneS',
        review_risk_score: 15,
        review_risk_breakdown: { total_reviews: 0 },
        dosafe_risk_score: 0,
        dosafe_risk_known: false,
      },
    },
    allOffers: [
      {
        id: 'offer-1',
        platform: 'cellphones',
        title: 'Apple iPhone 16 128GB',
        price_current: 21_990_000,
        merchant: {
          id: 'merchant-1',
          name: 'CellphoneS',
          review_risk_score: 15,
          review_risk_breakdown: { total_reviews: 0 },
          dosafe_risk_score: 0,
          dosafe_risk_known: false,
        },
      },
    ],
    topCheaperOffers: [
      {
        id: 'offer-2',
        platform: 'fptshop',
        title: 'Apple iPhone 16 128GB',
        price_current: 21_490_000,
        merchant: {
          id: 'merchant-2',
          name: 'FPT Shop',
          review_risk_score: 12,
          review_risk_breakdown: { total_reviews: 12 },
          dosafe_risk_score: 5,
          dosafe_risk_known: true,
        },
      },
    ],
    merchantProfile: {
      id: 'merchant-1',
      name: 'CellphoneS',
      review_risk_score: 15,
      review_risk_breakdown: { total_reviews: 0 },
      dosafe_risk_score: 0,
      dosafe_risk_known: false,
    },
    ...overrides,
  };
}

function makeRevokedProxy<T extends object>(target: T): T {
  const { proxy, revoke } = Proxy.revocable(target, {});
  revoke();
  return proxy;
}

function assertErrorResponseInvariants(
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
  assert.ok(
    res.headers.get('ratelimit-limit'),
    `${label}: expected RateLimit-Limit header`
  );
  assert.ok(
    res.headers.get('ratelimit-remaining') !== null,
    `${label}: expected RateLimit-Remaining header`
  );
  assert.ok(
    res.headers.get('ratelimit-reset'),
    `${label}: expected RateLimit-Reset header`
  );
}

interface ExtensionLookupRouteStubs {
  serverRate?: Record<string, unknown>;
  apiHandler?: Record<string, unknown>;
  isrGuards?: Record<string, unknown>;
  nextServer?: Record<string, unknown>;
}

async function withStubbedExtensionLookupRoute(
  stubs: ExtensionLookupRouteStubs,
  fn: (route: typeof extensionLookupRoute) => Promise<void>
): Promise<void> {
  const routePath = require.resolve('../extension/lookup/route');
  const realServerRate = require('@/server/rate') as Record<string, unknown>;
  const realApiHandler = require('@/server/rate/api-handler') as Record<
    string,
    unknown
  >;
  const realIsrGuards = require('@/lib/isr-guards') as Record<string, unknown>;
  const realNextServer = require('next/server') as Record<string, unknown>;

  const defaultServerRate = {
    lookupExtensionProduct: async () => makeBaseLookupResult(),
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
    if (req === '@/server/rate/api-handler' && stubs.apiHandler) {
      return { ...realApiHandler, ...stubs.apiHandler };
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
    const isolated = require(routePath) as typeof extensionLookupRoute;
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

describe('Wave 180: /api/v1/rate/extension/lookup 503 outages, URL bounds, nosniff, and null-proto hardening (DOS/Rate#5795)', () => {
  it('preserves strict Next.js App Router export surface (GET and OPTIONS only)', () => {
    assert.deepEqual(Object.keys(extensionLookupRoute).sort(), [
      'GET',
      'OPTIONS',
    ]);
  });

  describe('1. X-Content-Type-Options: nosniff, CORS, RateLimit, and Cache-Control across OPTIONS, 200, 400, 429, 500, and 503', () => {
    it('enforces nosniff on OPTIONS 204 without Cache-Control or ERROR_HEADERS references', async () => {
      const routeFile = join(
        dirname(fileURLToPath(import.meta.url)),
        '..',
        'extension',
        'lookup',
        'route.ts'
      );
      const src = readFileSync(routeFile, 'utf8');
      const optionsStart = src.indexOf('export async function OPTIONS(');
      const getStart = src.indexOf('export async function GET(');
      assert.ok(optionsStart !== -1 && getStart > optionsStart);
      const optionsSrc = src.slice(optionsStart, getStart);
      assert.equal(optionsSrc.includes('ERROR_HEADERS'), false);
      assert.equal(optionsSrc.includes('Cache-Control'), false);

      const res = await extensionLookupRoute.OPTIONS();
      assert.equal(res.status, 204);
      assert.equal(res.headers.get('access-control-allow-origin'), '*');
      assert.equal(
        res.headers.get('access-control-allow-methods'),
        'GET, OPTIONS'
      );
      assert.equal(
        res.headers.get('access-control-allow-headers'),
        'Content-Type, X-Rate-Extension-Version'
      );
      assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
      assert.equal(res.headers.get('cache-control'), null);
      assert.equal(res.headers.get('ratelimit-limit'), '60');
      assert.equal(res.headers.get('ratelimit-policy'), '60;w=60');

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

      await withStubbedExtensionLookupRoute(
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

    it('emits public Cache-Control, RateLimit headers, and nosniff on 200 with null-prototype envelope', async () => {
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

      await withStubbedExtensionLookupRoute(
        { nextServer: { NextResponse: CapturingNextResponse } },
        async (route) => {
          const res = await route.GET(
            new NextRequest(
              `${BASE_URL}?title=Apple+iPhone+16+128GB&locale=en&mode=pill`,
              { headers: { 'x-forwarded-for': nextIp() } }
            )
          );
          assert.equal(res.status, 200);
          assert.equal(res.headers.get('cache-control'), PUBLIC_CACHE_CONTROL);
          assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
          assert.equal(res.headers.get('access-control-allow-origin'), '*');
          assert.equal(res.headers.get('ratelimit-limit'), '60');
          assert.equal(res.headers.get('ratelimit-policy'), '60;w=60');

          assert.equal(capturedBodies.length, 1);
          const captured = capturedBodies[0] as Record<string, unknown>;
          assert.equal(Object.getPrototypeOf(captured), null);
          assert.equal(Object.getPrototypeOf(captured.data), null);

          const rawText = await res.text();
          assert.equal(HAS_LONE_SURROGATE_RE.test(rawText), false);
          assert.equal(/\b\d+(?:\.\d+)?\/10\b/.test(rawText), false);

          const body = JSON.parse(rawText) as {
            ok: boolean;
            data: {
              masterProduct: {
                display_name?: string;
                rating_score?: number | null;
                rating_score_5?: number | null;
              } | null;
              item?: { display_name?: string };
              matchedOffer: {
                merchant?: {
                  review_risk_score: number | null;
                  dosafe_risk_score: number | null;
                };
              } | null;
              merchantProfile: {
                review_risk_score: number | null;
                dosafe_risk_score: number | null;
              } | null;
            };
          };
          assert.equal(body.ok, true);
          assert.equal(body.data.masterProduct?.rating_score, 4.35);
          assert.equal(body.data.masterProduct?.rating_score_5, 4.4);
          assert.equal(typeof body.data.masterProduct?.display_name, 'string');
          assert.equal(typeof body.data.item?.display_name, 'string');
          assert.equal(
            body.data.matchedOffer?.merchant?.review_risk_score,
            null
          );
          assert.equal(
            body.data.matchedOffer?.merchant?.dosafe_risk_score,
            null
          );
          assert.equal(body.data.merchantProfile?.review_risk_score, null);
          assert.equal(body.data.merchantProfile?.dosafe_risk_score, null);
        }
      );
    });

    it('preserves missing-param 400 shape with capabilities, nosniff, no-store, RateLimit headers, and null-proto body', async () => {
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

      await withStubbedExtensionLookupRoute(
        { nextServer: { NextResponse: CapturingNextResponse } },
        async (route) => {
          const res = await route.GET(
            new NextRequest(BASE_URL, {
              headers: { 'x-forwarded-for': nextIp() },
            })
          );
          assertErrorResponseInvariants(res, 400, 'missing params 400');
          assert.equal(capturedBodies.length, 1);
          const captured = capturedBodies[0] as Record<string, unknown>;
          assert.equal(Object.getPrototypeOf(captured), null);
          assert.equal(Object.getPrototypeOf(captured.capabilities), null);

          const body = (await res.json()) as {
            ok: boolean;
            error: string;
            capabilities: Record<string, unknown>;
          };
          assert.equal(body.ok, false);
          assert.equal(
            body.error,
            'At least one of ?url=, ?title=, or ?externalId= must be provided.'
          );
          assert.ok(body.capabilities && typeof body.capabilities === 'object');
          assert.ok(Object.hasOwn(body.capabilities, 'shopee'));
        }
      );
    });

    it('preserves 429 RATE_LIMIT_EXCEEDED with nosniff, no-store, Retry-After, and RateLimit headers', async () => {
      await withStubbedExtensionLookupRoute({}, async (route) => {
        const origNow = Date.now;
        const pinnedNow = origNow();
        Date.now = () => pinnedNow;
        try {
          const dedicatedIp = nextIp();
          let res429: Response | null = null;
          for (let i = 0; i < 61; i += 1) {
            const res = await route.GET(
              new NextRequest(`${BASE_URL}?title=Phone&mode=pill`, {
                headers: { 'x-forwarded-for': dedicatedIp },
              })
            );
            if (res.status === 429) {
              res429 = res;
              break;
            }
          }
          assert.ok(res429, 'expected 429 after 60 requests');
          assertErrorResponseInvariants(res429, 429, 'rate limit 429');
          assert.equal(res429.headers.get('retry-after'), '60');
          assert.equal(res429.headers.get('ratelimit-limit'), '60');
          assert.equal(res429.headers.get('ratelimit-remaining'), '0');
          assert.equal(res429.headers.get('ratelimit-policy'), '60;w=60');
          assert.ok(
            (res429.headers.get('access-control-expose-headers') ?? '')
              .split(',')
              .map((h) => h.trim())
              .includes('RateLimit-Policy')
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
      });
    });
  });

  describe('2. Upstream RateDataUnavailableError outage handling (HTTP 503) and 500 contracts', () => {
    it('maps RateDataUnavailableError instances and cross-realm/null-proto outage objects to 503 SERVICE_UNAVAILABLE', async () => {
      const outageErrors: Array<[string, unknown]> = [
        [
          'RateDataUnavailableError instance',
          new RateDataUnavailableError('extension_lookup', {
            message: 'PGRST002 schema cache unavailable',
          }),
        ],
        [
          'cross-realm plain RateDataUnavailableError object',
          {
            name: 'RateDataUnavailableError',
            message: 'relation "rate.master_products" unavailable',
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

        await withStubbedExtensionLookupRoute(
          {
            serverRate: {
              lookupExtensionProduct: async () => {
                throw outageErr;
              },
            },
            nextServer: { NextResponse: CapturingNextResponse },
          },
          async (route) => {
            const res = await route.GET(
              new NextRequest(`${BASE_URL}?title=Apple+iPhone+16`, {
                headers: { 'x-forwarded-for': nextIp() },
              })
            );
            assertErrorResponseInvariants(res, 503, label);
            assert.equal(res.headers.get('ratelimit-remaining'), '59');
            assert.equal(capturedBodies.length, 1);
            assert.equal(Object.getPrototypeOf(capturedBodies[0]), null);
            const body = (await res.json()) as {
              ok: boolean;
              error: string;
              code: string;
            };
            assert.deepEqual(body, {
              ok: false,
              error: 'Extension lookup is temporarily unavailable',
              code: 'SERVICE_UNAVAILABLE',
            });
            assert.equal(
              /PGRST|relation|schema|timeout/i.test(body.error),
              false
            );
          }
        );
      }
    });

    it('keeps plain { code: PGRST503, status: 503 }, non-outage errors, throwing guards, revoked Proxy, and throwing getters at 500 with null-proto body', async () => {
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

        await withStubbedExtensionLookupRoute(
          {
            serverRate: {
              lookupExtensionProduct: async () => {
                throw err;
              },
            },
            nextServer: { NextResponse: CapturingNextResponse },
          },
          async (route) => {
            const res = await route.GET(
              new NextRequest(`${BASE_URL}?title=Apple+iPhone+16`, {
                headers: { 'x-forwarded-for': nextIp() },
              })
            );
            assertErrorResponseInvariants(res, 500, label);
            assert.equal(capturedBodies.length, 1);
            assert.equal(Object.getPrototypeOf(capturedBodies[0]), null);
            assert.deepEqual(await res.json(), {
              ok: false,
              error: 'Failed to lookup extension product',
            });
          }
        );
      }

      // Throwing isRateDataUnavailableError guard falls safely to 500
      await withStubbedExtensionLookupRoute(
        {
          serverRate: {
            lookupExtensionProduct: async () => {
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
            new NextRequest(`${BASE_URL}?title=Apple+iPhone+16`, {
              headers: { 'x-forwarded-for': nextIp() },
            })
          );
          assertErrorResponseInvariants(res, 500, 'throwing outage guard');
          assert.deepEqual(await res.json(), {
            ok: false,
            error: 'Failed to lookup extension product',
          });
        }
      );

      // Revoked Proxy request, throwing headers getter, and throwing nextUrl getter -> 500
      await withStubbedExtensionLookupRoute({}, async (route) => {
        const revokedReq = makeRevokedProxy(
          new NextRequest(`${BASE_URL}?title=Apple+iPhone+16`)
        );
        const revokedRes = await route.GET(revokedReq);
        assertErrorResponseInvariants(revokedRes, 500, 'revoked Proxy request');
        assert.deepEqual(await revokedRes.json(), {
          ok: false,
          error: 'Failed to lookup extension product',
        });

        const throwingHeadersReq = {
          get headers() {
            throw new Error('hostile headers getter');
          },
          url: `${BASE_URL}?title=Apple+iPhone+16`,
        } as unknown as NextRequest;
        const throwingHeadersRes = await route.GET(throwingHeadersReq);
        assertErrorResponseInvariants(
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
        assertErrorResponseInvariants(
          throwingNextUrlRes,
          500,
          'throwing nextUrl getter'
        );
      });
    });
  });

  describe('3. Bounded URL and query validation (400 INVALID_QUERY), locale bounds, and prototype isolation', () => {
    it('accepts exact 64 params, 8192-char URL, relative URLs, percent-encoded %ED%A0%80, and bounded surrogate-straddling locale', async () => {
      await withStubbedExtensionLookupRoute({}, async (route) => {
        const params64 = [
          'title=Phone',
          ...Array.from({ length: 63 }, (_, i) => `k${i}=1`),
        ].join('&');
        const res64 = await route.GET(
          new NextRequest(`${BASE_URL}?${params64}`, {
            headers: { 'x-forwarded-for': nextIp() },
          })
        );
        assert.equal(res64.status, 200);
        assert.equal(res64.headers.get('x-content-type-options'), 'nosniff');

        const prefix = `${BASE_URL}?title=Phone&p=`;
        const exactUrl = prefix + 'a'.repeat(8_192 - prefix.length);
        assert.equal(exactUrl.length, 8_192);
        const res8192 = await route.GET({
          headers: new Headers({ 'x-forwarded-for': nextIp() }),
          url: exactUrl,
        } as unknown as NextRequest);
        assert.equal(res8192.status, 200);
        assert.equal(res8192.headers.get('x-content-type-options'), 'nosniff');

        const resRelative = await route.GET({
          headers: new Headers({ 'x-forwarded-for': nextIp() }),
          url: '/api/v1/rate/extension/lookup?title=Apple+iPhone+16&locale=en',
        } as unknown as NextRequest);
        assert.equal(resRelative.status, 200);
        assert.equal(
          resRelative.headers.get('x-content-type-options'),
          'nosniff'
        );

        // Percent-encoded invalid UTF-8 (%ED%A0%80) stays 200 (extension-routes-guards parity)
        const resPctSurrogate = await route.GET(
          new NextRequest(
            `${BASE_URL}?title=Apple%20iPhone%2016%20128GB%ED%A0%80&locale=en%ED%B0%80&mode=pill&price=-0`,
            { headers: { 'x-forwarded-for': nextIp() } }
          )
        );
        assert.equal(resPctSurrogate.status, 200);
        assert.equal(
          resPctSurrogate.headers.get('x-content-type-options'),
          'nosniff'
        );

        // Validated nextUrl.searchParams overrides query params when request.url is also valid
        let receivedTitle: string | null = null;
        await withStubbedExtensionLookupRoute(
          {
            serverRate: {
              lookupExtensionProduct: async (input: {
                title?: string | null;
              }) => {
                receivedTitle = input.title ?? null;
                return makeBaseLookupResult();
              },
            },
          },
          async (innerRoute) => {
            const overrideRes = await innerRoute.GET({
              headers: new Headers({ 'x-forwarded-for': nextIp() }),
              nextUrl: {
                href: `${BASE_URL}?title=FromHref`,
                searchParams: new URLSearchParams([
                  ['title', 'FromSearchParamsOverride'],
                ]),
              },
              url: `${BASE_URL}?title=FromRequestUrl`,
            } as unknown as NextRequest);
            assert.equal(overrideRes.status, 200);
            assert.equal(receivedTitle, 'FromSearchParamsOverride');
          }
        );

        // Surrogate pair straddling index 64 on localeParam does not throw URIError
        const longLocale = `${'a'.repeat(63)}\u{1F600}extra-tail`;
        const resLongLocale = await route.GET({
          headers: new Headers({ 'x-forwarded-for': nextIp() }),
          nextUrl: {
            href: `${BASE_URL}?title=Phone&locale=${encodeURIComponent(longLocale)}`,
            searchParams: new URLSearchParams([
              ['title', 'Phone'],
              ['locale', longLocale],
            ]),
          },
        } as unknown as NextRequest);
        assert.equal(resLongLocale.status, 200);

        const longEnLocale = `en-${'a'.repeat(60)}\u{1F600}extra-tail`;
        const resLongEnLocale = await route.GET({
          headers: new Headers({ 'x-forwarded-for': nextIp() }),
          nextUrl: {
            href: `${BASE_URL}?title=Phone&locale=${encodeURIComponent(longEnLocale)}`,
            searchParams: new URLSearchParams([
              ['title', 'Phone'],
              ['locale', longEnLocale],
            ]),
          },
        } as unknown as NextRequest);
        assert.equal(resLongEnLocale.status, 200);
      });
    });

    it('rejects >8192-char URLs, >64 params, protocol-relative, non-http(s), control chars, raw lone surrogates, non-string nextUrl.href, and bad request.url with 400 INVALID_QUERY', async () => {
      let lookupCalls = 0;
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
      const prefix = `${BASE_URL}?title=Phone&p=`;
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
          '65 params on nextUrl.href',
          {
            headers: mkHeaders(),
            nextUrl: { href: `${BASE_URL}?${params65}` },
          } as unknown as NextRequest,
        ],
        [
          '65 params on nextUrl.searchParams with valid url',
          {
            headers: mkHeaders(),
            nextUrl: {
              href: `${BASE_URL}?title=Phone`,
              searchParams: new URLSearchParams(params65),
            },
            url: `${BASE_URL}?title=Phone`,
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
              searchParams: new URLSearchParams('title=Phone'),
            },
          } as unknown as NextRequest,
        ],
        [
          'valid nextUrl.searchParams paired with 8193-char request.url',
          {
            headers: mkHeaders(),
            nextUrl: {
              href: `${BASE_URL}?title=Phone`,
              searchParams: new URLSearchParams('title=Phone'),
            },
            url: overUrl,
          } as unknown as NextRequest,
        ],
        [
          'valid nextUrl.searchParams paired with 65-param request.url',
          {
            headers: mkHeaders(),
            nextUrl: {
              href: `${BASE_URL}?title=Phone`,
              searchParams: new URLSearchParams('title=Phone'),
            },
            url: `${BASE_URL}?${params65}`,
          } as unknown as NextRequest,
        ],
        [
          'valid nextUrl.searchParams paired with protocol-relative request.url',
          {
            headers: mkHeaders(),
            nextUrl: {
              href: `${BASE_URL}?title=Phone`,
              searchParams: new URLSearchParams('title=Phone'),
            },
            url: '//evil.example/api/v1/rate/extension/lookup?title=Phone',
          } as unknown as NextRequest,
        ],
        [
          'non-string non-undefined nextUrl.href (number)',
          {
            headers: mkHeaders(),
            nextUrl: {
              href: 12345,
              searchParams: new URLSearchParams('title=Phone'),
            },
            url: `${BASE_URL}?title=Phone`,
          } as unknown as NextRequest,
        ],
        [
          'non-string non-undefined nextUrl.href (null)',
          {
            headers: mkHeaders(),
            nextUrl: {
              href: null,
              searchParams: new URLSearchParams('title=Phone'),
            },
            url: `${BASE_URL}?title=Phone`,
          } as unknown as NextRequest,
        ],
        [
          'non-string request.url',
          { headers: mkHeaders(), url: 99999 } as unknown as NextRequest,
        ],
        [
          'protocol-relative //',
          {
            headers: mkHeaders(),
            url: '//evil.example/api/v1/rate/extension/lookup?title=Phone',
          } as unknown as NextRequest,
        ],
        [
          'leading-space protocol-relative //',
          {
            headers: mkHeaders(),
            url: ' //evil.example/api/v1/rate/extension/lookup?title=Phone',
          } as unknown as NextRequest,
        ],
        [
          'backslash protocol-relative /\\',
          {
            headers: mkHeaders(),
            url: '/\\evil.example/api/v1/rate/extension/lookup?title=Phone',
          } as unknown as NextRequest,
        ],
        [
          'leading backslash \\',
          {
            headers: mkHeaders(),
            url: '\\evil.example/api/v1/rate/extension/lookup?title=Phone',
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
            url: 'ftp://example.com/file',
          } as unknown as NextRequest,
        ],
        [
          'CR/LF control char in URL',
          {
            headers: mkHeaders(),
            url: `${BASE_URL}?title=Phone\r\nX-Inject: 1`,
          } as unknown as NextRequest,
        ],
        [
          'NUL byte control char in URL',
          {
            headers: mkHeaders(),
            url: `${BASE_URL}?title=Phone\u0000`,
          } as unknown as NextRequest,
        ],
        [
          'raw lone high surrogate in request.url',
          {
            headers: mkHeaders(),
            url: `${BASE_URL}?title=Phone\uD800`,
          } as unknown as NextRequest,
        ],
        [
          'raw lone low surrogate in request.url',
          {
            headers: mkHeaders(),
            url: `${BASE_URL}?title=Phone\uDC00`,
          } as unknown as NextRequest,
        ],
        [
          'raw lone surrogate in nextUrl.href',
          {
            headers: mkHeaders(),
            nextUrl: { href: `${BASE_URL}?title=Phone\uD800` },
          } as unknown as NextRequest,
        ],
        [
          'raw lone surrogate in nextUrl.searchParams',
          {
            headers: mkHeaders(),
            nextUrl: {
              href: `${BASE_URL}?title=Phone`,
              searchParams: {
                entries: () => [['title', 'Phone\uD800']],
              },
            },
            url: `${BASE_URL}?title=Phone`,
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

      await withStubbedExtensionLookupRoute(
        {
          serverRate: {
            lookupExtensionProduct: async () => {
              lookupCalls += 1;
              return makeBaseLookupResult();
            },
          },
          nextServer: { NextResponse: CapturingNextResponse },
        },
        async (route) => {
          for (const [label, req] of invalidRequests) {
            const prevCount = capturedBodies.length;
            const res = await route.GET(req);
            assertErrorResponseInvariants(res, 400, label);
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
            lookupCalls,
            0,
            'rejected 400 INVALID_QUERY requests must never invoke lookupExtensionProduct'
          );
        }
      );
    });

    it('ignores polluted Object.prototype properties on request and nextUrl', async () => {
      await withStubbedExtensionLookupRoute({}, async (route) => {
        await withPollutedObjectProto(
          {
            nextUrl: {
              value: {
                href: '//evil.example/polluted',
                searchParams: new URLSearchParams('title=Polluted'),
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
              value: new URLSearchParams('title=Polluted'),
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
          },
          async () => {
            const res = await route.GET({
              headers: new Headers({ 'x-forwarded-for': nextIp() }),
              nextUrl: {},
              url: '/api/v1/rate/extension/lookup?title=Apple+iPhone+16&locale=en',
            } as unknown as NextRequest);
            assert.equal(res.status, 200);
            assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
            const body = (await res.json()) as { ok: boolean };
            assert.equal(body.ok, true);
          }
        );
      });
    });
  });

  describe('4. Null-prototype envelopes, cyclic-reference resilience, DAG preservation, sparse-array safety, and deep lone-surrogate sanitization', () => {
    it('sanitizes lone surrogates, breaks cycles, preserves DAG nodes, skips sparse holes, and emits null-prototype records across all lookup payload fields', async () => {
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

      const sharedDagMeta = {
        badge: 'verified\uD800',
        weight: -0,
        badNum: Number.NaN,
      };

      const cyclicBaseNode: Record<string, unknown> = {
        note: 'base\uD800cycle',
      };
      cyclicBaseNode.self = cyclicBaseNode;

      const cyclicMaster: Record<string, unknown> = {
        id: MASTER_ID,
        slug: 'apple-iphone-16-128gb',
        name: 'Apple iPhone 16\uD800 128GB',
        brand: 'Apple\uDC00',
        model: 'iPhone 16',
        rating_score: 4.35,
        sharedMeta: sharedDagMeta,
        Constructor: 'drop-me',
        zeroMetric: -0,
        infMetric: Number.POSITIVE_INFINITY,
      };
      cyclicMaster.self = cyclicMaster;

      const cyclicItem: Record<string, unknown> = {
        id: MASTER_ID,
        slug: 'apple-iphone-16-128gb',
        name: 'Item\uDC00 iPhone 16',
        sharedMeta: sharedDagMeta,
        PROTOTYPE: 'drop-me',
      };
      cyclicItem.self = cyclicItem;

      const cyclicMatchedOffer: Record<string, unknown> = {
        id: 'offer-matched-1',
        platform: 'cellphones',
        title: 'Matched\uD800 Offer',
        price_current: 21_990_000,
        sharedMeta: sharedDagMeta,
        merchant: {
          id: 'm-1',
          name: 'Shop\uDC00 Alpha',
          review_risk_score: 12,
          review_risk_breakdown: { total_reviews: 0, note: 'raw\uD800' },
          dosafe_risk_score: 0,
          dosafe_risk_known: false,
        },
      };
      cyclicMatchedOffer.self = cyclicMatchedOffer;

      const offerA: Record<string, unknown> = {
        id: 'offer-a',
        platform: 'cellphones',
        title: 'Offer\uD800 A',
        price_current: 21_990_000,
        sharedMeta: sharedDagMeta,
        merchant: {
          id: 'm-a',
          name: 'Merchant\uDC00 A',
          review_risk_score: 15,
          review_risk_breakdown: { total_reviews: 0 },
          dosafe_risk_score: 0,
          dosafe_risk_known: false,
        },
      };
      offerA.self = offerA;

      const offerB: Record<string, unknown> = {
        id: 'offer-b',
        platform: 'fptshop',
        title: 'Offer\uDC00 B',
        price_current: 21_490_000,
        sharedMeta: sharedDagMeta,
        merchant: {
          id: 'm-b',
          name: 'Merchant\uD800 B',
          review_risk_score: 10,
          review_risk_breakdown: { total_reviews: 5 },
          dosafe_risk_score: 4,
          dosafe_risk_known: true,
        },
      };

      const holeWatchAll = createHoleWatch();
      const sparseAllOffers = new Array<unknown>(1_000_000);
      sparseAllOffers[0] = offerA;
      sparseAllOffers[999_999] = offerB;
      const trackedAllOffers = holeWatchAll.track(sparseAllOffers);

      const holeWatchCheaper = createHoleWatch();
      const sparseCheaperOffers = new Array<unknown>(500_000);
      sparseCheaperOffers[0] = offerB;
      const trackedCheaperOffers = holeWatchCheaper.track(sparseCheaperOffers);

      const cyclicMerchantProfile: Record<string, unknown> = {
        id: 'm-profile',
        name: 'Profile\uD800 Store',
        review_risk_score: 20,
        review_risk_breakdown: { total_reviews: 0, tag: 'clean\uDC00' },
        dosafe_risk_score: 0,
        dosafe_risk_known: false,
        sharedMeta: sharedDagMeta,
      };
      cyclicMerchantProfile.self = cyclicMerchantProfile;

      const hostileResult: Record<string, unknown> = {
        found: true,
        entityType: 'product',
        categorySlug: 'smartphones\uD800',
        productDetailUrl: '/smartphones/apple-iphone-16\uDC00',
        dagFirst: sharedDagMeta,
        dagSecond: sharedDagMeta,
        cyclicBaseNode,
        Constructor: 'drop-base-constructor',
        'bad\uD800Key': 'val\uDC00',
        zeroVal: -0,
        nanVal: Number.NaN,
        masterProduct: cyclicMaster,
        item: cyclicItem,
        matchedOffer: cyclicMatchedOffer,
        allOffers: trackedAllOffers,
        topCheaperOffers: trackedCheaperOffers,
        merchantProfile: cyclicMerchantProfile,
      };
      Object.defineProperty(hostileResult, '__proto__', {
        value: { polluted: true },
        enumerable: true,
        configurable: true,
        writable: true,
      });
      Object.defineProperty(hostileResult, 'throwingProp', {
        enumerable: true,
        configurable: true,
        get() {
          throw new Error('throwing result getter');
        },
      });
      // Root back-references across payload sections
      hostileResult.self = hostileResult;
      cyclicMaster.rootRef = hostileResult;
      offerA.rootRef = hostileResult;
      offerA.listRef = trackedAllOffers;
      cyclicMerchantProfile.rootRef = hostileResult;

      await withStubbedExtensionLookupRoute(
        {
          serverRate: {
            lookupExtensionProduct: async () => hostileResult,
          },
          nextServer: { NextResponse: CapturingNextResponse },
        },
        async (route) => {
          const res = await route.GET(
            new NextRequest(`${BASE_URL}?title=Apple+iPhone+16&locale=en`, {
              headers: { 'x-forwarded-for': nextIp() },
            })
          );
          assert.equal(res.status, 200);
          assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
          holeWatchAll.assertNoHoleScan();
          holeWatchCheaper.assertNoHoleScan();

          const rawText = await res.text();
          assert.equal(
            HAS_LONE_SURROGATE_RE.test(rawText),
            false,
            'serialized response must contain zero lone UTF-16 surrogates'
          );

          assert.equal(capturedBodies.length, 1);
          const envelope = capturedBodies[0] as Record<string, unknown>;
          assert.equal(Object.getPrototypeOf(envelope), null);

          const data = envelope.data as Record<string, unknown>;
          assert.equal(Object.getPrototypeOf(data), null);

          // safeBase checks
          assert.equal(data.categorySlug, 'smartphones');
          assert.equal(data.productDetailUrl, '/smartphones/apple-iphone-16');
          assert.equal(data.badKey, 'val');
          assert.equal(Object.is(data.zeroVal, 0), true);
          assert.equal(data.nanVal, null);
          assert.equal(Object.hasOwn(data, '__proto__'), false);
          assert.equal(Object.hasOwn(data, 'Constructor'), false);
          assert.equal(Object.hasOwn(data, 'self'), false);
          assert.equal(Object.hasOwn(data, 'throwingProp'), false);

          const dagFirst = data.dagFirst as Record<string, unknown>;
          const dagSecond = data.dagSecond as Record<string, unknown>;
          assert.equal(Object.getPrototypeOf(dagFirst), null);
          assert.equal(Object.getPrototypeOf(dagSecond), null);
          assert.equal(dagFirst.badge, 'verified');
          assert.equal(dagSecond.badge, 'verified');
          assert.equal(Object.is(dagFirst.weight, 0), true);
          assert.equal(dagFirst.badNum, null);

          const cleanBaseCycle = data.cyclicBaseNode as Record<string, unknown>;
          assert.equal(Object.getPrototypeOf(cleanBaseCycle), null);
          assert.equal(cleanBaseCycle.note, 'basecycle');
          assert.equal(Object.hasOwn(cleanBaseCycle, 'self'), false);

          // masterProduct checks
          const mp = data.masterProduct as Record<string, unknown>;
          assert.equal(Object.getPrototypeOf(mp), null);
          assert.equal(mp.name, 'Apple iPhone 16 128GB');
          assert.equal(mp.brand, 'Apple');
          assert.equal(mp.rating_score, 4.35);
          assert.equal(mp.rating_score_5, 4.4);
          assert.equal(Object.is(mp.zeroMetric, 0), true);
          assert.equal(mp.infMetric, null);
          assert.equal(Object.hasOwn(mp, 'Constructor'), false);
          assert.equal(Object.hasOwn(mp, 'self'), false);
          assert.equal(Object.hasOwn(mp, 'rootRef'), false);
          assert.equal(
            (mp.sharedMeta as Record<string, unknown>).badge,
            'verified'
          );

          // item checks
          const item = data.item as Record<string, unknown>;
          assert.equal(Object.getPrototypeOf(item), null);
          assert.equal(item.name, 'Item iPhone 16');
          assert.equal(Object.hasOwn(item, 'PROTOTYPE'), false);
          assert.equal(Object.hasOwn(item, 'self'), false);

          // matchedOffer checks
          const matched = data.matchedOffer as Record<string, unknown>;
          assert.equal(Object.getPrototypeOf(matched), null);
          assert.equal(matched.title, 'Matched Offer');
          assert.equal(Object.hasOwn(matched, 'self'), false);
          const matchedMerchant = matched.merchant as Record<string, unknown>;
          assert.equal(Object.getPrototypeOf(matchedMerchant), null);
          assert.equal(matchedMerchant.name, 'Shop Alpha');
          assert.equal(matchedMerchant.review_risk_score, null);
          assert.equal(matchedMerchant.dosafe_risk_score, null);

          // allOffers & topCheaperOffers checks
          const allOffers = data.allOffers as Array<Record<string, unknown>>;
          assert.equal(allOffers.length, 2);
          assert.equal(Object.getPrototypeOf(allOffers[0]), null);
          assert.equal(Object.getPrototypeOf(allOffers[1]), null);
          assert.equal(allOffers[0]?.title, 'Offer A');
          assert.equal(Object.hasOwn(allOffers[0]!, 'self'), false);
          assert.equal(Object.hasOwn(allOffers[0]!, 'rootRef'), false);
          assert.equal(Object.hasOwn(allOffers[0]!, 'listRef'), false);
          assert.equal(
            Object.getPrototypeOf(allOffers[0]?.merchant),
            null,
            'nested offer merchant must be null-prototype'
          );
          assert.equal(
            (allOffers[0]?.merchant as Record<string, unknown>).name,
            'Merchant A'
          );

          const cheaper = data.topCheaperOffers as Array<
            Record<string, unknown>
          >;
          assert.equal(cheaper.length, 1);
          assert.equal(Object.getPrototypeOf(cheaper[0]), null);
          assert.equal(cheaper[0]?.title, 'Offer B');
          assert.equal(
            Object.getPrototypeOf(cheaper[0]?.merchant),
            null,
            'nested cheaper offer merchant must be null-prototype'
          );
          assert.equal(
            (cheaper[0]?.merchant as Record<string, unknown>).name,
            'Merchant B'
          );

          // merchantProfile checks
          const mpProfile = data.merchantProfile as Record<string, unknown>;
          assert.equal(Object.getPrototypeOf(mpProfile), null);
          assert.equal(mpProfile.name, 'Profile Store');
          assert.equal(mpProfile.review_risk_score, null);
          assert.equal(mpProfile.dosafe_risk_score, null);
          assert.equal(Object.hasOwn(mpProfile, 'self'), false);
          assert.equal(Object.hasOwn(mpProfile, 'rootRef'), false);
          assert.equal(
            (mpProfile.review_risk_breakdown as Record<string, unknown>).tag,
            'clean'
          );
        }
      );
    });

    it('isolates prototype pollution on payload fields and rejects non-plain lookupExtensionProduct results with 500', async () => {
      await withStubbedExtensionLookupRoute(
        {
          serverRate: {
            lookupExtensionProduct: async () =>
              ({
                found: false,
                masterProduct: null,
                matchedOffer: null,
                allOffers: [],
                topCheaperOffers: [],
                merchantProfile: null,
              }) as Record<string, unknown>,
          },
        },
        async (route) => {
          await withPollutedObjectProto(
            {
              masterProduct: {
                value: { id: 'polluted-mp' },
                writable: true,
                enumerable: true,
                configurable: true,
              },
              item: {
                value: { id: 'polluted-item' },
                writable: true,
                enumerable: true,
                configurable: true,
              },
              merchantProfile: {
                value: { id: 'polluted-merchant' },
                writable: true,
                enumerable: true,
                configurable: true,
              },
            },
            async () => {
              const res = await route.GET(
                new NextRequest(`${BASE_URL}?title=Unknown+Model`, {
                  headers: { 'x-forwarded-for': nextIp() },
                })
              );
              assert.equal(res.status, 200);
              const body = (await res.json()) as {
                ok: boolean;
                data: Record<string, unknown>;
              };
              assert.equal(body.ok, true);
              assert.equal(body.data.masterProduct, null);
              assert.equal(Object.hasOwn(body.data, 'item'), false);
              assert.equal(body.data.merchantProfile, null);
            }
          );
        }
      );

      await withStubbedExtensionLookupRoute(
        {
          serverRate: {
            lookupExtensionProduct: async () => null,
          },
        },
        async (route) => {
          const res = await route.GET(
            new NextRequest(`${BASE_URL}?title=Apple+iPhone+16`, {
              headers: { 'x-forwarded-for': nextIp() },
            })
          );
          assertErrorResponseInvariants(res, 500, 'non-plain result');
          assert.deepEqual(await res.json(), {
            ok: false,
            error: 'Failed to lookup extension product',
          });
        }
      );
    });
  });
});
