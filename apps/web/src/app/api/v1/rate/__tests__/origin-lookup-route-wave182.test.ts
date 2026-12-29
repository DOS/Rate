import assert from 'node:assert/strict';
import Module from 'node:module';
import { describe, it } from 'node:test';
import { NextRequest, NextResponse } from 'next/server';
import { HAS_LONE_SURROGATE_RE } from '@/lib/client-guards';
import { createHoleWatch } from '@/lib/__tests__/sparse-guard';
import { RateDataUnavailableError } from '@/lib/rate-api';
import * as originLookupRoute from '../origin-lookup/route';

const BASE_URL = 'https://rate.vn/api/v1/rate/origin-lookup';
const VALID_GTIN = '8934563138165';

let ipSeq = 10;
function nextIp(): string {
  ipSeq += 1;
  return `198.51.182.${(ipSeq % 200) + 10}`;
}

function makeRevokedProxy<T extends object>(target: T): T {
  const { proxy, revoke } = Proxy.revocable(target, {});
  revoke();
  return proxy;
}

function makeBaseLookupResult(
  overrides: Record<string, unknown> = {}
): Record<string, unknown> {
  return {
    matched: true,
    schemaReady: true,
    gtin: VALID_GTIN,
    gtinKind: 'ean13',
    match: {
      masterProductId: '22222222-2222-4222-8222-222222225821',
      slug: 'apple-iphone-16-pro-wave182',
      name: 'Apple iPhone 16 Pro 256GB',
      brand: 'Apple',
      categorySlug: 'smartphones',
      href: '/smartphones/apple-iphone-16-pro-wave182',
      thumbnailUrl: 'https://cdn.rate.vn/products/iphone-16-pro.webp',
      minPriceVnd: 27_990_000,
      merchantCount: 4,
      userRating5: 4.8,
      expertRating5: 4.5,
      matchedIdentifier: {
        id: '10000000-0000-4000-8000-000000005821',
        masterProductId: '22222222-2222-4222-8222-222222225821',
        itemId: null,
        identifierType: 'ean13',
        identifierValue: VALID_GTIN,
        normalizedValue: VALID_GTIN,
        marketCode: 'VN/A',
        gs1PrefixCountry: 'VN',
        countryOfOrigin: 'CN',
        authorizedDistributor: 'Apple Vietnam LLC',
        provenance: 'brand_official',
        sourceUrl: 'https://www.apple.com/vn/',
        verifiedAt: '2026-12-20T00:00:00Z',
      },
      certifications: [],
      attestation: null,
      originProfile: {
        masterProductId: '22222222-2222-4222-8222-222222225821',
        countryOfOrigin: 'CN',
        originStatus: 'resolved',
        conflictingCountries: [],
        provenance: 'brand_official',
        sourceUrl: 'https://www.apple.com/vn/',
        sourceListingCount: 3,
        verifiedAt: '2026-12-20T00:00:00Z',
      },
      displayOrigin: {
        status: 'resolved',
        countryOfOrigin: 'CN',
        provenance: 'brand_official',
        source: 'identifier',
        sourceUrl: 'https://www.apple.com/vn/',
        sourceListingCount: null,
        verifiedAt: '2026-12-20T00:00:00Z',
        conflictingCountries: [],
      },
    },
    ...overrides,
  };
}

function assertErrorInvariants(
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
    'GET, OPTIONS',
    `${label}: expected Access-Control-Allow-Methods`
  );
}

interface OriginRouteStubs {
  originProfile?: Record<string, unknown>;
  isrGuards?: Record<string, unknown>;
  nextServer?: Record<string, unknown>;
}

async function withStubbedOriginLookupRoute(
  stubs: OriginRouteStubs,
  fn: (route: typeof originLookupRoute) => Promise<void>
): Promise<void> {
  const routePath = require.resolve('../origin-lookup/route');
  const realOriginProfile = require('@/lib/product-origin-profile') as Record<
    string,
    unknown
  >;
  const realIsrGuards = require('@/lib/isr-guards') as Record<string, unknown>;
  const realNextServer = require('next/server') as Record<string, unknown>;

  const defaultOriginProfile = {
    lookupMasterProductByGtin: async () => makeBaseLookupResult(),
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
    if (req === '@/lib/product-origin-profile') {
      return {
        ...realOriginProfile,
        ...defaultOriginProfile,
        ...stubs.originProfile,
      };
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
    const isolated = require(routePath) as typeof originLookupRoute;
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

describe('Wave 182: GET /api/v1/rate/origin-lookup 503 outages, URL bounds, nosniff, and null-proto hardening (DOS/Rate#5821)', () => {
  it('preserves exact existing export surface (GET, OPTIONS)', () => {
    assert.deepEqual(Object.keys(originLookupRoute).sort(), ['GET', 'OPTIONS']);
  });

  describe('1. OPTIONS immutable-headers-safe nosniff and null-prototype envelopes across 200, 400, 429, 500, 503', () => {
    it('emits nosniff and RateLimit-Policy: 30;w=60 on OPTIONS 204 without Cache-Control and handles immutable headers', async () => {
      const res = await originLookupRoute.OPTIONS();
      assert.equal(res.status, 204);
      assert.equal(res.headers.get('access-control-allow-origin'), '*');
      assert.equal(
        res.headers.get('access-control-allow-methods'),
        'GET, OPTIONS'
      );
      assert.equal(res.headers.get('ratelimit-limit'), '30');
      assert.equal(res.headers.get('ratelimit-remaining'), '30');
      assert.equal(res.headers.get('ratelimit-reset'), '60');
      assert.equal(res.headers.get('ratelimit-policy'), '30;w=60');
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

      await withStubbedOriginLookupRoute(
        { nextServer: { NextResponse: ImmutableOptionsResponse } },
        async (route) => {
          const immutableRes = await route.OPTIONS();
          assert.equal(immutableRes.status, 204);
          assert.equal(immutableRes.headers.get('ratelimit-limit'), '30');
          assert.equal(immutableRes.headers.get('ratelimit-remaining'), '30');
          assert.equal(immutableRes.headers.get('ratelimit-reset'), '60');
          assert.equal(
            immutableRes.headers.get('ratelimit-policy'),
            '30;w=60'
          );
          assert.equal(
            immutableRes.headers.get('x-content-type-options'),
            'nosniff'
          );
          assert.equal(immutableRes.headers.get('cache-control'), null);
        }
      );
    });

    it('emits null-prototype envelopes on 200, 400 (INVALID_QUERY, INVALID_GTIN, IMEI_NOT_ALLOWED, null lookup), and 429 (inspect + fresh)', async () => {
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

      await withStubbedOriginLookupRoute(
        { nextServer: { NextResponse: CapturingNextResponse } },
        async (route) => {
          // 200 OK
          const res200 = await route.GET(
            new NextRequest(`${BASE_URL}?code=${VALID_GTIN}`, {
              headers: { 'x-forwarded-for': nextIp() },
            })
          );
          assert.equal(res200.status, 200);
          assert.equal(
            res200.headers.get('cache-control'),
            'public, s-maxage=300, stale-while-revalidate=900'
          );
          assert.equal(res200.headers.get('x-content-type-options'), 'nosniff');
          const env200 = capturedBodies.at(-1) as Record<string, unknown>;
          assert.equal(Object.getPrototypeOf(env200), null);
          assert.equal(Object.getPrototypeOf(env200.data), null);
          const dataObj = env200.data as Record<string, unknown>;
          const matchObj = dataObj.match as Record<string, unknown>;
          assert.equal(Object.getPrototypeOf(matchObj), null);
          assert.equal(Object.getPrototypeOf(matchObj.matchedIdentifier), null);
          assert.equal(Object.getPrototypeOf(matchObj.originProfile), null);
          assert.equal(Object.getPrototypeOf(matchObj.displayOrigin), null);

          const raw200 = await res200.text();
          assert.equal(HAS_LONE_SURROGATE_RE.test(raw200), false);
          assert.equal(/\b\d+(?:\.\d+)?\/10\b/.test(raw200), false);
          assert.equal(raw200.includes('expert_score_10'), false);

          // 400 INVALID_QUERY
          const res400Query = await route.GET({
            headers: new Headers({ 'x-forwarded-for': nextIp() }),
            url: '//evil.example/api/v1/rate/origin-lookup',
          } as unknown as NextRequest);
          assertErrorInvariants(res400Query, 400, '400 INVALID_QUERY');
          assert.equal(Object.getPrototypeOf(capturedBodies.at(-1)), null);
          assert.deepEqual(await res400Query.json(), {
            ok: false,
            code: 'INVALID_QUERY',
            error: 'Invalid request query',
          });

          // 400 INVALID_GTIN
          const res400Gtin = await route.GET(
            new NextRequest(`${BASE_URL}?code=8934563138164`, {
              headers: { 'x-forwarded-for': nextIp() },
            })
          );
          assertErrorInvariants(res400Gtin, 400, '400 INVALID_GTIN');
          assert.equal(Object.getPrototypeOf(capturedBodies.at(-1)), null);
          const gtinBody = (await res400Gtin.json()) as {
            ok: boolean;
            code: string;
            reason: string;
          };
          assert.equal(gtinBody.ok, false);
          assert.equal(gtinBody.code, 'INVALID_GTIN');

          // 400 IMEI_NOT_ALLOWED
          const res400Imei = await route.GET(
            new NextRequest(`${BASE_URL}?code=356938035643809`, {
              headers: { 'x-forwarded-for': nextIp() },
            })
          );
          assertErrorInvariants(res400Imei, 400, '400 IMEI_NOT_ALLOWED');
          assert.equal(Object.getPrototypeOf(capturedBodies.at(-1)), null);
          const imeiBody = (await res400Imei.json()) as {
            ok: boolean;
            code: string;
          };
          assert.equal(imeiBody.ok, false);
          assert.equal(imeiBody.code, 'IMEI_NOT_ALLOWED');

          // 429 RATE_LIMIT_EXCEEDED on fresh limiter (10/min)
          const origNow = Date.now;
          let currentNow = origNow();
          Date.now = () => currentNow;
          try {
            const freshIp = nextIp();
            let res429Fresh: Response | null = null;
            for (let i = 0; i < 11; i += 1) {
              const r = await route.GET(
                new NextRequest(`${BASE_URL}?code=${VALID_GTIN}&fresh=1`, {
                  headers: { 'x-forwarded-for': freshIp },
                })
              );
              if (r.status === 429) {
                res429Fresh = r;
                break;
              }
            }
            assert.ok(res429Fresh, 'expected 429 after 10 fresh requests');
            assertErrorInvariants(res429Fresh, 429, '429 fresh limiter');
            assert.equal(Object.getPrototypeOf(capturedBodies.at(-1)), null);
            assert.equal(res429Fresh.headers.get('ratelimit-limit'), '10');
            assert.equal(res429Fresh.headers.get('ratelimit-remaining'), '0');
            assert.equal(
              res429Fresh.headers.get('ratelimit-policy'),
              '10;w=60'
            );
            const freshExposed = (
              res429Fresh.headers.get('access-control-expose-headers') ?? ''
            )
              .split(',')
              .map((token) => token.trim());
            assert.ok(freshExposed.includes('Retry-After'));
            assert.ok(freshExposed.includes('RateLimit-Policy'));
            assert.deepEqual(await res429Fresh.json(), {
              ok: false,
              code: 'RATE_LIMIT_EXCEEDED',
              error:
                'Rate limit exceeded. Maximum 10 live origin lookups per minute.',
            });

            // Mid-window check: Retry-After shrinks (< 60) while RateLimit-Policy stays 10;w=60
            currentNow += 25_000;
            const res429FreshMid = await route.GET(
              new NextRequest(`${BASE_URL}?code=${VALID_GTIN}&fresh=1`, {
                headers: { 'x-forwarded-for': freshIp },
              })
            );
            assertErrorInvariants(res429FreshMid, 429, '429 fresh mid-window');
            const freshRetryAfterMid = Number(
              res429FreshMid.headers.get('retry-after')
            );
            assert.ok(
              freshRetryAfterMid >= 1 && freshRetryAfterMid < 60,
              `expected mid-window fresh Retry-After in [1, 59], got ${freshRetryAfterMid}`
            );
            assert.equal(
              res429FreshMid.headers.get('ratelimit-policy'),
              '10;w=60'
            );
            assert.equal(
              res429FreshMid.headers.get('ratelimit-reset'),
              String(freshRetryAfterMid)
            );

            // 429 RATE_LIMIT_EXCEEDED on inspect limiter (30/min)
            const inspectIp = nextIp();
            let res429Inspect: Response | null = null;
            for (let i = 0; i < 31; i += 1) {
              const r = await route.GET(
                new NextRequest(`${BASE_URL}?code=${VALID_GTIN}`, {
                  headers: { 'x-forwarded-for': inspectIp },
                })
              );
              if (r.status === 429) {
                res429Inspect = r;
                break;
              }
            }
            assert.ok(res429Inspect, 'expected 429 after 30 inspect requests');
            assertErrorInvariants(res429Inspect, 429, '429 inspect limiter');
            assert.equal(Object.getPrototypeOf(capturedBodies.at(-1)), null);
            assert.equal(res429Inspect.headers.get('ratelimit-limit'), '30');
            assert.equal(res429Inspect.headers.get('ratelimit-remaining'), '0');
            assert.equal(
              res429Inspect.headers.get('ratelimit-policy'),
              '30;w=60'
            );
            const inspectExposed = (
              res429Inspect.headers.get('access-control-expose-headers') ?? ''
            )
              .split(',')
              .map((token) => token.trim());
            assert.ok(inspectExposed.includes('Retry-After'));
            assert.ok(inspectExposed.includes('RateLimit-Policy'));
            assert.deepEqual(await res429Inspect.json(), {
              ok: false,
              code: 'RATE_LIMIT_EXCEEDED',
              error: 'Rate limit exceeded. Maximum 30 inspections per minute.',
            });

            // Mid-window check: Retry-After shrinks (< 60) while RateLimit-Policy stays 30;w=60
            currentNow += 25_000;
            const res429InspectMid = await route.GET(
              new NextRequest(`${BASE_URL}?code=${VALID_GTIN}`, {
                headers: { 'x-forwarded-for': inspectIp },
              })
            );
            assertErrorInvariants(
              res429InspectMid,
              429,
              '429 inspect mid-window'
            );
            const inspectRetryAfterMid = Number(
              res429InspectMid.headers.get('retry-after')
            );
            assert.ok(
              inspectRetryAfterMid >= 1 && inspectRetryAfterMid < 60,
              `expected mid-window inspect Retry-After in [1, 59], got ${inspectRetryAfterMid}`
            );
            assert.equal(
              res429InspectMid.headers.get('ratelimit-policy'),
              '30;w=60'
            );
            assert.equal(
              res429InspectMid.headers.get('ratelimit-reset'),
              String(inspectRetryAfterMid)
            );
          } finally {
            Date.now = origNow;
          }
        }
      );

      // 400 INVALID_GTIN when lookupMasterProductByGtin returns null
      const nullLookupBodies: unknown[] = [];
      class NullLookupCapture extends NextResponse {
        static override json<JsonBody>(
          body: JsonBody,
          init?: ResponseInit
        ): NextResponse<JsonBody> {
          nullLookupBodies.push(body);
          return NextResponse.json(body, init);
        }
      }
      await withStubbedOriginLookupRoute(
        {
          originProfile: {
            lookupMasterProductByGtin: async () => null,
          },
          nextServer: { NextResponse: NullLookupCapture },
        },
        async (route) => {
          const res = await route.GET(
            new NextRequest(`${BASE_URL}?code=${VALID_GTIN}`, {
              headers: { 'x-forwarded-for': nextIp() },
            })
          );
          assertErrorInvariants(res, 400, '400 null lookup result');
          assert.equal(nullLookupBodies.length, 1);
          assert.equal(Object.getPrototypeOf(nullLookupBodies[0]), null);
          const body = (await res.json()) as {
            ok: boolean;
            code: string;
            reason: string;
          };
          assert.equal(body.ok, false);
          assert.equal(body.code, 'INVALID_GTIN');
          assert.equal(body.reason, 'invalid_checksum');
        }
      );
    });
  });

  describe('2. Guarded 503 SERVICE_UNAVAILABLE vs 500 error handling and hostile request failures', () => {
    it('maps RateDataUnavailableError instances, cross-realm, and null-proto objects to 503 SERVICE_UNAVAILABLE with null-proto body', async () => {
      const outageErrors: Array<[string, unknown]> = [
        [
          'RateDataUnavailableError instance',
          new RateDataUnavailableError('origin_lookup', {
            message: 'PGRST002 schema cache unavailable',
          }),
        ],
        [
          'cross-realm plain RateDataUnavailableError object',
          {
            name: 'RateDataUnavailableError',
            message: 'relation "rate.product_identifiers" unavailable',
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

        await withStubbedOriginLookupRoute(
          {
            originProfile: {
              lookupMasterProductByGtin: async () => {
                throw outageErr;
              },
            },
            nextServer: { NextResponse: CapturingNextResponse },
          },
          async (route) => {
            const res = await route.GET(
              new NextRequest(`${BASE_URL}?code=${VALID_GTIN}`, {
                headers: { 'x-forwarded-for': nextIp() },
              })
            );
            assertErrorInvariants(res, 503, label);
            assert.equal(capturedBodies.length, 1);
            assert.equal(Object.getPrototypeOf(capturedBodies[0]), null);
            const body = (await res.json()) as {
              ok: boolean;
              code: string;
              error: string;
            };
            assert.deepEqual(body, {
              ok: false,
              code: 'SERVICE_UNAVAILABLE',
              error: 'Product origin lookup is temporarily unavailable',
            });
            assert.equal(
              /PGRST|relation|schema|timeout/i.test(body.error),
              false
            );
          }
        );
      }
    });

    it('keeps non-outage errors, hostile/revoked Proxy errors, throwing isRateDataUnavailableError guard, and throwing request/headers getters at 500 with null-proto body', async () => {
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

        await withStubbedOriginLookupRoute(
          {
            originProfile: {
              lookupMasterProductByGtin: async () => {
                throw err;
              },
            },
            nextServer: { NextResponse: CapturingNextResponse },
          },
          async (route) => {
            const res = await route.GET(
              new NextRequest(`${BASE_URL}?code=${VALID_GTIN}`, {
                headers: { 'x-forwarded-for': nextIp() },
              })
            );
            assertErrorInvariants(res, 500, label);
            assert.equal(capturedBodies.length, 1);
            assert.equal(Object.getPrototypeOf(capturedBodies[0]), null);
            assert.deepEqual(await res.json(), {
              ok: false,
              error: 'Failed to look up product origin identifier',
            });
          }
        );
      }

      // Throwing isRateDataUnavailableError guard falls safely to 500
      await withStubbedOriginLookupRoute(
        {
          originProfile: {
            lookupMasterProductByGtin: async () => {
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
            new NextRequest(`${BASE_URL}?code=${VALID_GTIN}`, {
              headers: { 'x-forwarded-for': nextIp() },
            })
          );
          assertErrorInvariants(res, 500, 'throwing outage guard');
          assert.deepEqual(await res.json(), {
            ok: false,
            error: 'Failed to look up product origin identifier',
          });
        }
      );

      // Non-plain lookup result -> 500
      await withStubbedOriginLookupRoute(
        {
          originProfile: {
            lookupMasterProductByGtin: async () => ['not-a-plain-record'],
          },
        },
        async (route) => {
          const res = await route.GET(
            new NextRequest(`${BASE_URL}?code=${VALID_GTIN}`, {
              headers: { 'x-forwarded-for': nextIp() },
            })
          );
          assertErrorInvariants(res, 500, 'non-plain lookup result');
          assert.deepEqual(await res.json(), {
            ok: false,
            error: 'Failed to look up product origin identifier',
          });
        }
      );

      // Hostile request / headers / nextUrl / url errors must NOT be swallowed -> 500
      const hostileCaptured: unknown[] = [];
      class HostileCapture extends NextResponse {
        static override json<JsonBody>(
          body: JsonBody,
          init?: ResponseInit
        ): NextResponse<JsonBody> {
          hostileCaptured.push(body);
          return NextResponse.json(body, init);
        }
      }

      await withStubbedOriginLookupRoute(
        { nextServer: { NextResponse: HostileCapture } },
        async (route) => {
          const hostileRequests: Array<[string, NextRequest]> = [
            [
              'revoked Proxy request',
              makeRevokedProxy(
                new NextRequest(`${BASE_URL}?code=${VALID_GTIN}`)
              ),
            ],
            [
              'throwing request.headers getter',
              {
                get headers() {
                  throw new Error('hostile headers getter');
                },
                url: `${BASE_URL}?code=${VALID_GTIN}`,
              } as unknown as NextRequest,
            ],
            [
              'revoked Proxy request.headers',
              {
                headers: makeRevokedProxy(
                  new Headers({ 'x-forwarded-for': nextIp() })
                ),
                url: `${BASE_URL}?code=${VALID_GTIN}`,
              } as unknown as NextRequest,
            ],
            [
              'throwing request.headers.get getter',
              {
                headers: {
                  get get() {
                    throw new Error('hostile headers.get getter');
                  },
                },
                url: `${BASE_URL}?code=${VALID_GTIN}`,
              } as unknown as NextRequest,
            ],
            [
              'throwing request.nextUrl getter',
              {
                headers: new Headers({ 'x-forwarded-for': nextIp() }),
                get nextUrl() {
                  throw new Error('hostile nextUrl getter');
                },
              } as unknown as NextRequest,
            ],
            [
              'throwing request.url getter',
              {
                headers: new Headers({ 'x-forwarded-for': nextIp() }),
                nextUrl: {
                  searchParams: new URLSearchParams(`code=${VALID_GTIN}`),
                },
                get url() {
                  throw new Error('hostile request.url getter');
                },
              } as unknown as NextRequest,
            ],
            ['null request', null as unknown as NextRequest],
            ['array request', [] as unknown as NextRequest],
          ];

          for (const [label, req] of hostileRequests) {
            const res = await route.GET(req);
            assertErrorInvariants(res, 500, label);
            assert.equal(
              Object.getPrototypeOf(hostileCaptured.at(-1)),
              null,
              `${label}: expected null-prototype 500 body`
            );
            assert.deepEqual(await res.json(), {
              ok: false,
              error: 'Failed to look up product origin identifier',
            });
          }
        }
      );
    });
  });

  describe('3. Bounded URL and query validation (400 INVALID_QUERY) before charging rate limiters', () => {
    it('accepts exact 64 params, 8192-char URL, standard Request, relative URL, percent-encoded %ED%A0%80, and nextUrl.searchParams override priority', async () => {
      await withStubbedOriginLookupRoute({}, async (route) => {
        // Exact 64 query params
        const params64 = [
          `code=${VALID_GTIN}`,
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
        const prefix = `${BASE_URL}?code=${VALID_GTIN}&p=`;
        const exactUrl = prefix + 'a'.repeat(8_192 - prefix.length);
        assert.equal(exactUrl.length, 8_192);
        const res8192 = await route.GET({
          headers: new Headers({ 'x-forwarded-for': nextIp() }),
          url: exactUrl,
        } as unknown as NextRequest);
        assert.equal(res8192.status, 200);
        assert.equal(res8192.headers.get('x-content-type-options'), 'nosniff');

        // Standard Web Request fallback (no nextUrl)
        const stdReq = new Request(`${BASE_URL}?code=${VALID_GTIN}`, {
          headers: { 'x-forwarded-for': nextIp() },
        });
        const resStd = await route.GET(stdReq);
        assert.equal(resStd.status, 200);
        assert.equal(resStd.headers.get('x-content-type-options'), 'nosniff');
        assert.equal(((await resStd.json()) as { ok: boolean }).ok, true);

        // Relative URL
        const resRelative = await route.GET({
          headers: new Headers({ 'x-forwarded-for': nextIp() }),
          url: `/api/v1/rate/origin-lookup?code=${VALID_GTIN}`,
        } as unknown as NextRequest);
        assert.equal(resRelative.status, 200);
        assert.equal(
          resRelative.headers.get('x-content-type-options'),
          'nosniff'
        );

        // Percent-encoded invalid UTF-8 (%ED%A0%80) returns clean 400 INVALID_GTIN
        const resPctSurrogate = await route.GET(
          new NextRequest(`${BASE_URL}?code=8934%ED%A0%80165`, {
            headers: { 'x-forwarded-for': nextIp() },
          })
        );
        assertErrorInvariants(resPctSurrogate, 400, '%ED%A0%80 code param');
        const pctBody = (await resPctSurrogate.json()) as {
          ok: boolean;
          code: string;
        };
        assert.equal(pctBody.ok, false);
        assert.equal(pctBody.code, 'INVALID_GTIN');
      });

      // Validated nextUrl.searchParams override priority
      const seenGtins: string[] = [];
      await withStubbedOriginLookupRoute(
        {
          originProfile: {
            lookupMasterProductByGtin: async (gtin: string) => {
              seenGtins.push(gtin);
              return makeBaseLookupResult({ gtin });
            },
          },
        },
        async (route) => {
          // Different valid request.url + nextUrl.searchParams override
          const overrideRes = await route.GET({
            headers: new Headers({ 'x-forwarded-for': nextIp() }),
            nextUrl: {
              href: `${BASE_URL}?code=00000000`,
              searchParams: new URLSearchParams(`code=${VALID_GTIN}`),
            },
            url: `${BASE_URL}?code=12345670`,
          } as unknown as NextRequest);
          assert.equal(overrideRes.status, 200);
          assert.equal(seenGtins[0], VALID_GTIN);

          // Matching validatedHref fast-path still honors nextUrl.searchParams override
          const fastPathRes = await route.GET({
            headers: new Headers({ 'x-forwarded-for': nextIp() }),
            nextUrl: {
              href: `${BASE_URL}?code=00000000`,
              searchParams: new URLSearchParams(`code=${VALID_GTIN}`),
            },
            url: `${BASE_URL}?code=00000000`,
          } as unknown as NextRequest);
          assert.equal(fastPathRes.status, 200);
          assert.equal(seenGtins[1], VALID_GTIN);

          // Valid nextUrl.href without searchParams or request.url falls back to parsedHref params
          const hrefOnlyRes = await route.GET({
            headers: new Headers({ 'x-forwarded-for': nextIp() }),
            nextUrl: {
              href: `${BASE_URL}?code=${VALID_GTIN}`,
            },
          } as unknown as NextRequest);
          assert.equal(hrefOnlyRes.status, 200);
          assert.equal(seenGtins[2], VALID_GTIN);

          // Explicit undefined nextUrl.href stays valid
          const undefHrefRes = await route.GET({
            headers: new Headers({ 'x-forwarded-for': nextIp() }),
            nextUrl: {
              href: undefined,
              searchParams: new URLSearchParams(`code=${VALID_GTIN}`),
            },
            url: `${BASE_URL}?code=00000000`,
          } as unknown as NextRequest);
          assert.equal(undefHrefRes.status, 200);
          assert.equal(seenGtins[3], VALID_GTIN);
        }
      );
    });

    it('rejects >8192-char URLs, >64 params, non-string nextUrl.href, protocol-relative, non-http(s), control chars, and raw lone surrogates with 400 INVALID_QUERY WITHOUT charging inspectRateLimiter or freshOriginLookupRateLimiter', async () => {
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

      const sharedIp = nextIp();
      const mkHeaders = () => new Headers({ 'x-forwarded-for': sharedIp });

      const params65 = Array.from({ length: 65 }, (_, i) => `k${i}=1`).join(
        '&'
      );
      const prefix = `${BASE_URL}?code=${VALID_GTIN}&fresh=1&p=`;
      const overUrl = prefix + 'a'.repeat(8_193 - prefix.length);
      assert.equal(overUrl.length, 8_193);

      const invalidRequests: Array<[string, NextRequest]> = [
        [
          '65 params on NextRequest',
          new NextRequest(`${BASE_URL}?${params65}`, { headers: mkHeaders() }),
        ],
        [
          '65 params on request.url with fresh=1',
          {
            headers: mkHeaders(),
            url: `${BASE_URL}?fresh=1&${params65}`,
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
              href: `${BASE_URL}?code=${VALID_GTIN}`,
              searchParams: new URLSearchParams(params65),
            },
            url: `${BASE_URL}?code=${VALID_GTIN}`,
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
              searchParams: new URLSearchParams(`code=${VALID_GTIN}`),
            },
          } as unknown as NextRequest,
        ],
        [
          'valid nextUrl.searchParams paired with 8193-char request.url',
          {
            headers: mkHeaders(),
            nextUrl: {
              href: `${BASE_URL}?code=${VALID_GTIN}`,
              searchParams: new URLSearchParams(`code=${VALID_GTIN}`),
            },
            url: overUrl,
          } as unknown as NextRequest,
        ],
        [
          'valid nextUrl.searchParams paired with 65-param request.url',
          {
            headers: mkHeaders(),
            nextUrl: {
              href: `${BASE_URL}?code=${VALID_GTIN}`,
              searchParams: new URLSearchParams(`code=${VALID_GTIN}`),
            },
            url: `${BASE_URL}?${params65}`,
          } as unknown as NextRequest,
        ],
        [
          'valid nextUrl.searchParams paired with protocol-relative request.url',
          {
            headers: mkHeaders(),
            nextUrl: {
              href: `${BASE_URL}?code=${VALID_GTIN}`,
              searchParams: new URLSearchParams(`code=${VALID_GTIN}`),
            },
            url: `//evil.example/api/v1/rate/origin-lookup?code=${VALID_GTIN}`,
          } as unknown as NextRequest,
        ],
        [
          'non-string non-undefined nextUrl.href (number)',
          {
            headers: mkHeaders(),
            nextUrl: {
              href: 12345,
              searchParams: new URLSearchParams(`code=${VALID_GTIN}`),
            },
            url: `${BASE_URL}?code=${VALID_GTIN}`,
          } as unknown as NextRequest,
        ],
        [
          'non-string non-undefined nextUrl.href (null)',
          {
            headers: mkHeaders(),
            nextUrl: {
              href: null,
              searchParams: new URLSearchParams(`code=${VALID_GTIN}`),
            },
            url: `${BASE_URL}?code=${VALID_GTIN}`,
          } as unknown as NextRequest,
        ],
        [
          'non-string non-undefined nextUrl.href (object)',
          {
            headers: mkHeaders(),
            nextUrl: {
              href: {},
              searchParams: new URLSearchParams(`code=${VALID_GTIN}`),
            },
            url: `${BASE_URL}?code=${VALID_GTIN}`,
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
            url: `${BASE_URL}?code=${VALID_GTIN}`,
          } as unknown as NextRequest,
        ],
        [
          'protocol-relative //',
          {
            headers: mkHeaders(),
            url: `//evil.example/api/v1/rate/origin-lookup?code=${VALID_GTIN}`,
          } as unknown as NextRequest,
        ],
        [
          'leading-space protocol-relative //',
          {
            headers: mkHeaders(),
            url: `  //evil.example/api/v1/rate/origin-lookup?code=${VALID_GTIN}`,
          } as unknown as NextRequest,
        ],
        [
          'backslash protocol-relative /\\',
          {
            headers: mkHeaders(),
            url: `/\\evil.example/api/v1/rate/origin-lookup?code=${VALID_GTIN}`,
          } as unknown as NextRequest,
        ],
        [
          'leading backslash \\',
          {
            headers: mkHeaders(),
            url: `\\evil.example/api/v1/rate/origin-lookup?code=${VALID_GTIN}`,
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
            url: 'ftp://example.com/origin-lookup',
          } as unknown as NextRequest,
        ],
        [
          'data scheme',
          {
            headers: mkHeaders(),
            url: 'data:text/plain,hello',
          } as unknown as NextRequest,
        ],
        [
          'CRLF control char in URL',
          {
            headers: mkHeaders(),
            url: `${BASE_URL}?code=${VALID_GTIN}\r\nX-Inject: 1`,
          } as unknown as NextRequest,
        ],
        [
          'NUL byte control char in URL',
          {
            headers: mkHeaders(),
            url: `${BASE_URL}?code=${VALID_GTIN}\u0000`,
          } as unknown as NextRequest,
        ],
        [
          'TAB control char in URL',
          {
            headers: mkHeaders(),
            url: `${BASE_URL}?code=${VALID_GTIN}\t1`,
          } as unknown as NextRequest,
        ],
        [
          'raw lone high surrogate in request.url',
          {
            headers: mkHeaders(),
            url: `${BASE_URL}?code=${VALID_GTIN}\uD800`,
          } as unknown as NextRequest,
        ],
        [
          'raw lone low surrogate in request.url',
          {
            headers: mkHeaders(),
            url: `${BASE_URL}?code=${VALID_GTIN}\uDC00`,
          } as unknown as NextRequest,
        ],
        [
          'raw lone surrogate in nextUrl.href',
          {
            headers: mkHeaders(),
            nextUrl: { href: `${BASE_URL}?code=${VALID_GTIN}\uD800` },
          } as unknown as NextRequest,
        ],
        [
          'raw lone surrogate in nextUrl.searchParams',
          {
            headers: mkHeaders(),
            nextUrl: {
              href: `${BASE_URL}?code=${VALID_GTIN}`,
              searchParams: {
                entries: () => [['code', `${VALID_GTIN}\uD800`]],
              },
            },
            url: `${BASE_URL}?code=${VALID_GTIN}`,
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

      // Assert > 30 invalid requests so we prove inspectRateLimiter (30/min)
      // would have triggered 429 if it were charged before URL validation.
      assert.ok(invalidRequests.length > 30);

      await withStubbedOriginLookupRoute(
        {
          originProfile: {
            lookupMasterProductByGtin: async () => {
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
            assertErrorInvariants(res, 400, label);
            assert.equal(capturedBodies.length, prevCount + 1);
            assert.equal(
              Object.getPrototypeOf(capturedBodies[capturedBodies.length - 1]),
              null,
              `${label}: expected null-prototype 400 body`
            );
            assert.deepEqual(await res.json(), {
              ok: false,
              code: 'INVALID_QUERY',
              error: 'Invalid request query',
            });
          }
          assert.equal(
            lookupCalls,
            0,
            'rejected 400 INVALID_QUERY requests must never hit lookupMasterProductByGtin'
          );

          // Same IP must still have full untouched fresh (10/10 -> 9 remaining)
          // and inspect (30/30 -> 29 remaining) quota!
          const freshAfterInvalid = await route.GET(
            new NextRequest(`${BASE_URL}?code=${VALID_GTIN}&fresh=1`, {
              headers: mkHeaders(),
            })
          );
          assert.equal(freshAfterInvalid.status, 200);
          assert.equal(
            freshAfterInvalid.headers.get('ratelimit-limit'),
            '10',
            'fresh quota must remain untouched after >30 INVALID_QUERY rejections'
          );
          assert.equal(
            freshAfterInvalid.headers.get('ratelimit-remaining'),
            '9',
            'fresh remaining must be 9 after first valid fresh request'
          );
          assert.equal(lookupCalls, 1);
        }
      );
    });
  });

  describe('4. Deep 200 sanitization: cycles, DAG preservation, sparse arrays, unsafe keys, -0/non-finite, and lone surrogates', () => {
    it('deep-sanitizes 200 lookup payload without hole scans, crashes, unsafe keys, -0, NaN/Infinity, or lone surrogates', async () => {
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
        authority: 'MOH\uD800 Vietnam',
        score: -0,
        badNum: Number.NaN,
        infNum: Number.POSITIVE_INFINITY,
        emoji: '\uD83D\uDEE1\uFE0F',
      };

      const certA: Record<string, unknown> = {
        id: 'cert-1',
        certNumber: '123/CBMP\uD800',
        holderName: 'RateBrand\uDC00 VN',
        meta: sharedDagMeta,
        Constructor: 'drop-constructor',
        PROTOTYPE: 'drop-prototype',
        '__pro\uD800to__': { polluted: true },
        'clean\uD800Key': 'val\uDC00',
      };
      Object.defineProperty(certA, '__proto__', {
        value: { polluted: true },
        enumerable: true,
        configurable: true,
        writable: true,
      });
      Object.defineProperty(certA, 'throwingProp', {
        enumerable: true,
        configurable: true,
        get() {
          throw new Error('throwing cert getter');
        },
      });
      certA.self = certA;

      const certB: Record<string, unknown> = {
        id: 'cert-2',
        certNumber: '456/CBMP',
        meta: sharedDagMeta,
      };

      const holeWatchCerts = createHoleWatch();
      const sparseCerts = new Array<unknown>(1_000_000);
      sparseCerts[0] = certA;
      sparseCerts[999_999] = certB;
      const trackedCerts = holeWatchCerts.track(sparseCerts);

      const hostileMatch: Record<string, unknown> = {
        masterProductId: '22222222-2222-4222-8222-222222225821',
        slug: 'sanitized-product',
        name: 'Product\uD800 Name\uDC00 \uD83D\uDD12',
        merchantCount: -0,
        userRating5: 4.8,
        expertRating5: Number.NaN,
        certifications: trackedCerts,
        attestation: null,
        sharedMeta: sharedDagMeta,
        Constructor: 'drop-match-constructor',
      };
      hostileMatch.self = hostileMatch;

      const hostileResult: Record<string, unknown> = {
        matched: true,
        schemaReady: true,
        gtin: VALID_GTIN,
        gtinKind: 'ean13',
        match: hostileMatch,
        zeroVal: -0,
        negInf: Number.NEGATIVE_INFINITY,
      };
      hostileResult.self = hostileResult;
      hostileMatch.parent = hostileResult;

      await withStubbedOriginLookupRoute(
        {
          originProfile: {
            lookupMasterProductByGtin: async () => hostileResult,
          },
          nextServer: { NextResponse: CapturingNextResponse },
        },
        async (route) => {
          const res = await route.GET(
            new NextRequest(`${BASE_URL}?code=${VALID_GTIN}`, {
              headers: { 'x-forwarded-for': nextIp() },
            })
          );
          assert.equal(res.status, 200);
          // Certifications present -> 60s cache tier
          assert.equal(
            res.headers.get('cache-control'),
            'public, s-maxage=60, stale-while-revalidate=60'
          );
          assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
          holeWatchCerts.assertNoHoleScan();

          const rawText = await res.text();
          assert.equal(
            HAS_LONE_SURROGATE_RE.test(rawText),
            false,
            'serialized 200 response must contain zero lone UTF-16 surrogates'
          );

          assert.equal(capturedBodies.length, 1);
          const envelope = capturedBodies[0] as Record<string, unknown>;
          assert.equal(Object.getPrototypeOf(envelope), null);
          assert.equal(envelope.ok, true);

          const data = envelope.data as Record<string, unknown>;
          assert.equal(Object.getPrototypeOf(data), null);
          assert.equal(Object.is(data.zeroVal, 0), true);
          assert.equal(data.negInf, null);
          assert.equal(Object.hasOwn(data, 'self'), false);

          const match = data.match as Record<string, unknown>;
          assert.equal(Object.getPrototypeOf(match), null);
          assert.equal(match.name, 'Product Name \uD83D\uDD12');
          assert.equal(Object.is(match.merchantCount, 0), true);
          assert.equal(match.expertRating5, null);
          assert.equal(Object.hasOwn(match, 'self'), false);
          assert.equal(Object.hasOwn(match, 'parent'), false);
          assert.equal(Object.hasOwn(match, 'Constructor'), false);

          const certs = match.certifications as Array<Record<string, unknown>>;
          assert.equal(certs.length, 2);
          const cleanA = certs[0]!;
          const cleanB = certs[1]!;
          assert.equal(Object.getPrototypeOf(cleanA), null);
          assert.equal(Object.getPrototypeOf(cleanB), null);
          assert.equal(cleanA.certNumber, '123/CBMP');
          assert.equal(cleanA.holderName, 'RateBrand VN');
          assert.equal(cleanA.cleanKey, 'val');
          assert.equal(Object.hasOwn(cleanA, '__proto__'), false);
          assert.equal(Object.hasOwn(cleanA, 'Constructor'), false);
          assert.equal(Object.hasOwn(cleanA, 'PROTOTYPE'), false);
          assert.equal(Object.hasOwn(cleanA, 'self'), false);
          assert.equal(Object.hasOwn(cleanA, 'throwingProp'), false);

          // Shared DAG node preserved across certA, certB, and match.sharedMeta
          const metaA = cleanA.meta as Record<string, unknown>;
          const metaB = cleanB.meta as Record<string, unknown>;
          const metaMatch = match.sharedMeta as Record<string, unknown>;
          assert.equal(Object.getPrototypeOf(metaA), null);
          assert.equal(Object.getPrototypeOf(metaB), null);
          assert.equal(Object.getPrototypeOf(metaMatch), null);
          assert.equal(metaA.authority, 'MOH Vietnam');
          assert.equal(metaB.authority, 'MOH Vietnam');
          assert.equal(metaMatch.authority, 'MOH Vietnam');
          assert.equal(metaA.emoji, '\uD83D\uDEE1\uFE0F');
          assert.equal(Object.is(metaA.score, 0), true);
          assert.equal(metaA.badNum, null);
          assert.equal(metaA.infNum, null);
        }
      );
    });
  });

  describe('5. Object.prototype pollution isolation', () => {
    it('ignores polluted Object.prototype properties on request, nextUrl, and lookup result', async () => {
      await withStubbedOriginLookupRoute(
        {
          originProfile: {
            lookupMasterProductByGtin: async () => ({
              matched: false,
              schemaReady: true,
              gtin: VALID_GTIN,
              gtinKind: 'ean13',
              match: null,
            }),
          },
        },
        async (route) => {
          await withPollutedObjectProto(
            {
              nextUrl: {
                value: {
                  href: '//evil.example/polluted',
                  searchParams: new URLSearchParams('code=BAD'),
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
                value: new URLSearchParams('code=BAD'),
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
              matched: {
                value: true,
                writable: true,
                enumerable: true,
                configurable: true,
              },
              certifications: {
                value: [{ id: 'polluted-cert' }],
                writable: true,
                enumerable: true,
                configurable: true,
              },
              attestation: {
                value: { attestationUid: '0xpolluted' },
                writable: true,
                enumerable: true,
                configurable: true,
              },
            },
            async () => {
              const res = await route.GET({
                headers: new Headers({ 'x-forwarded-for': nextIp() }),
                nextUrl: {},
                url: `/api/v1/rate/origin-lookup?code=${VALID_GTIN}`,
              } as unknown as NextRequest);
              assert.equal(res.status, 200);
              assert.equal(
                res.headers.get('cache-control'),
                'public, s-maxage=300, stale-while-revalidate=900'
              );
              assert.equal(
                res.headers.get('x-content-type-options'),
                'nosniff'
              );
              const body = (await res.json()) as {
                ok: boolean;
                data: { matched: boolean; schemaReady: boolean; gtin: string };
              };
              assert.equal(body.ok, true);
              assert.equal(body.data.matched, false);
              assert.equal(body.data.schemaReady, true);
              assert.equal(body.data.gtin, VALID_GTIN);
            }
          );
        }
      );
    });
  });
});
