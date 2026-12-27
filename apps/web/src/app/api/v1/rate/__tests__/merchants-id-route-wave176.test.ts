import assert from 'node:assert/strict';
import Module from 'node:module';
import { describe, it } from 'node:test';
import { NextRequest, NextResponse } from 'next/server';
import { RateDataUnavailableError } from '@/lib/rate-api';
import * as merchantsByIdRoute from '../merchants/[id]/route';

const BASE_URL = 'https://rate.vn/api/v1/rate/merchants';
const MERCHANT_ID = '11111111-1111-4111-8111-111111115737';
const PUBLIC_CACHE_CONTROL = 'public, s-maxage=60, stale-while-revalidate=300';
const HAS_LONE_SURROGATE_RE =
  /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

function makeListing(
  index: number,
  overrides: Record<string, unknown> = {}
): Record<string, unknown> {
  return {
    id: `listing-wave176-${index}`,
    platform: 'shopee',
    platform_item_id: `item-${index}`,
    title: `Wave176 Phone ${index}`,
    price_current: 10_000_000 + index * 100_000,
    price_original: 12_000_000 + index * 100_000,
    currency: 'VND',
    stock: 10,
    rating_star: 4.8,
    rating_count: 20,
    url: `https://shopee.vn/product/1/${index}`,
    availability: 'in_stock',
    master_product: {
      id: `master-wave176-${index}`,
      slug: `wave176-phone-${index}`,
      name: `Wave176 Phone ${index}`,
      brand: 'WaveBrand',
      category_slug: 'smartphones',
      display_names: {
        vi: `Dien thoai Wave176 Phone ${index}`,
        en: `WaveBrand Wave176 Phone ${index}`,
      },
    },
    ...overrides,
  };
}

function makeReview(
  index: number,
  overrides: Record<string, unknown> = {}
): Record<string, unknown> {
  return {
    id: `review-wave176-${index}`,
    product_id: `listing-wave176-${index}`,
    product_title: `Wave176 Phone ${index}`,
    product_display_names: {
      vi: `Dien thoai Wave176 Phone ${index}`,
      en: `WaveBrand Wave176 Phone ${index}`,
    },
    author_name: `Buyer ${index}`,
    rating_star: 5,
    comment: `Great merchant experience ${index}.`,
    created_at: '2026-12-27T08:00:00.000Z',
    ...overrides,
  };
}

function makeDefaultProfile(
  overrides: Record<string, unknown> = {}
): Record<string, unknown> {
  return {
    id: MERCHANT_ID,
    platform: 'shopee',
    platform_shop_id: 'shop-5737',
    name: 'Wave176 Official Store',
    slug: 'wave176-official-store',
    url: 'https://shopee.vn/wave176-official-store',
    is_official: true,
    rating_star: 4.9,
    follower_count: 12_000,
    location: 'Ho Chi Minh',
    dosafe_risk_score: 5,
    dosafe_risk_known: true,
    review_risk_score: 8,
    risk_score: 6,
    trust_score: 94,
    product_count: 25,
    min_price: 10_000_000,
    max_price: 15_000_000,
    review_risk_breakdown: { total_reviews: 40 },
    updated_at: '2026-12-27T09:00:00.000Z',
    listings: Array.from({ length: 25 }, (_, i) => makeListing(i)),
    recent_reviews: [makeReview(0), makeReview(1)],
    ...overrides,
  };
}

function makeContext(id: string) {
  return { params: Promise.resolve({ id }) };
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
}

interface MerchantsByIdRouteStubs {
  serverRate?: Record<string, unknown>;
  apiHandler?: Record<string, unknown>;
  isrGuards?: Record<string, unknown>;
  productDisplayTitle?: Record<string, unknown>;
  rateApi?: Record<string, unknown>;
  nextServer?: Record<string, unknown>;
}

async function withStubbedMerchantsByIdRoute(
  stubs: MerchantsByIdRouteStubs,
  fn: (route: typeof merchantsByIdRoute) => Promise<void>
): Promise<void> {
  const routePath = require.resolve('../merchants/[id]/route');
  const realServerRate = require('@/server/rate') as Record<string, unknown>;
  const realApiHandler = require('@/server/rate/api-handler') as Record<
    string,
    unknown
  >;
  const realIsrGuards = require('@/lib/isr-guards') as Record<string, unknown>;
  const realProductDisplayTitle =
    require('@/lib/product-display-title') as Record<string, unknown>;
  const realRateApi = require('@/lib/rate-api') as Record<string, unknown>;
  const realNextServer = require('next/server') as Record<string, unknown>;

  const defaultServerRate = {
    getCachedMerchantProfileById: async () => makeDefaultProfile(),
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
    if (req === '@/lib/product-display-title' && stubs.productDisplayTitle) {
      return { ...realProductDisplayTitle, ...stubs.productDisplayTitle };
    }
    if (req === '@/lib/rate-api' && stubs.rateApi) {
      return { ...realRateApi, ...stubs.rateApi };
    }
    if (req === 'next/server' && stubs.nextServer) {
      return { ...realNextServer, ...stubs.nextServer };
    }
    return origLoad.call(this, req, parent, isMain);
  };

  try {
    const isolated = require(routePath) as typeof merchantsByIdRoute;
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
    saved.set(key, Object.getOwnPropertyDescriptor(Object.prototype, key));
    Object.defineProperty(Object.prototype, key, entries[key]!);
  }
  try {
    await fn();
  } finally {
    for (const key of keys) {
      const prev = saved.get(key);
      if (prev) {
        Object.defineProperty(Object.prototype, key, prev);
      } else {
        delete proto[key];
      }
    }
  }
}

describe('GET/OPTIONS /api/v1/rate/merchants/[id] Wave 176 hardening (#5737)', () => {
  describe('1. Export surface, OPTIONS, and nosniff header invariants', () => {
    it('exports only OPTIONS and GET and sets nosniff on OPTIONS 204 without Cache-Control', async () => {
      const exportedKeys = Object.keys(merchantsByIdRoute)
        .filter((k) => k !== 'default')
        .sort();
      assert.deepEqual(exportedKeys, ['GET', 'OPTIONS']);

      const res = await merchantsByIdRoute.OPTIONS();
      assert.equal(res.status, 204);
      assert.equal(res.headers.get('access-control-allow-origin'), '*');
      assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
      assert.equal(res.headers.get('cache-control'), null);
    });

    it('preserves OPTIONS 204 if headers.set throws during nosniff check', async () => {
      class ThrowingHeadersNextResponse extends NextResponse {
        override get headers(): Headers {
          return {
            get: () => null,
            set: () => {
              throw new Error('readonly headers');
            },
          } as unknown as Headers;
        }
      }

      await withStubbedMerchantsByIdRoute(
        {
          nextServer: {
            NextResponse: ThrowingHeadersNextResponse,
          },
        },
        async (route) => {
          const res = await route.OPTIONS();
          assert.equal(res.status, 204);
        }
      );
    });

    it('emits nosniff on 200, 400, and 404 responses while preserving Cache-Control and CORS', async () => {
      await withStubbedMerchantsByIdRoute({}, async (route) => {
        const res200 = await route.GET(
          new NextRequest(`${BASE_URL}/${MERCHANT_ID}`),
          makeContext(MERCHANT_ID)
        );
        assert.equal(res200.status, 200);
        assert.equal(res200.headers.get('cache-control'), PUBLIC_CACHE_CONTROL);
        assert.equal(res200.headers.get('x-content-type-options'), 'nosniff');
        assert.equal(res200.headers.get('access-control-allow-origin'), '*');

        const res400Id = await route.GET(
          new NextRequest(`${BASE_URL}/bad`),
          makeContext('bad/id')
        );
        assertErrorResponseInvariants(res400Id, 400, '400 invalid id');

        const res400Query = await route.GET(
          { url: '//evil.example/api' } as unknown as Request,
          makeContext(MERCHANT_ID)
        );
        assertErrorResponseInvariants(res400Query, 400, '400 invalid query');
      });

      await withStubbedMerchantsByIdRoute(
        {
          serverRate: {
            getCachedMerchantProfileById: async () => null,
          },
        },
        async (route) => {
          const res404 = await route.GET(
            new NextRequest(`${BASE_URL}/${MERCHANT_ID}`),
            makeContext(MERCHANT_ID)
          );
          assertErrorResponseInvariants(res404, 404, '404 not found');
          assert.deepEqual(await res404.json(), {
            ok: false,
            error: 'Merchant not found',
            code: 'NOT_FOUND',
          });
        }
      );
    });
  });

  describe('2. 503 SERVICE_UNAVAILABLE outage handling vs 500 fallback', () => {
    it('returns 503 SERVICE_UNAVAILABLE for RateDataUnavailableError and cross-realm duck-typed outage errors', async () => {
      const outageCases: Array<{ name: string; err: unknown }> = [
        {
          name: 'RateDataUnavailableError instance',
          err: new RateDataUnavailableError('merchant_profile', {
            message:
              'PGRST002 schema cache unavailable on relation rate.merchants',
          }),
        },
        {
          name: 'cross-realm duck-typed outage object',
          err: {
            name: 'RateDataUnavailableError',
            message: 'PGRST002 upstream timeout',
          },
        },
      ];

      for (const testCase of outageCases) {
        await withStubbedMerchantsByIdRoute(
          {
            serverRate: {
              getCachedMerchantProfileById: async () => {
                throw testCase.err;
              },
            },
          },
          async (route) => {
            const res = await route.GET(
              new NextRequest(`${BASE_URL}/${MERCHANT_ID}`),
              makeContext(MERCHANT_ID)
            );
            assertErrorResponseInvariants(res, 503, testCase.name);
            const body = (await res.json()) as {
              ok: boolean;
              error: string;
              code: string;
            };
            assert.deepEqual(body, {
              ok: false,
              error: 'Merchant profile is temporarily unavailable',
              code: 'SERVICE_UNAVAILABLE',
            });
            assert.equal(/PGRST|relation|schema/i.test(body.error), false);
          }
        );
      }
    });

    it('keeps non-outage errors at 500, survives throwing outage guard, and ignores Object.prototype.name pollution', async () => {
      const origError = console.error;
      console.error = () => undefined;
      try {
        await withStubbedMerchantsByIdRoute(
          {
            serverRate: {
              getCachedMerchantProfileById: async () => {
                throw new Error('PGRST999 internal failure');
              },
            },
          },
          async (route) => {
            const res = await route.GET(
              new NextRequest(`${BASE_URL}/${MERCHANT_ID}`),
              makeContext(MERCHANT_ID)
            );
            assertErrorResponseInvariants(res, 500, 'generic 500');
            assert.deepEqual(await res.json(), {
              ok: false,
              error: 'Failed to fetch merchant profile',
            });
          }
        );

        await withStubbedMerchantsByIdRoute(
          {
            serverRate: {
              getCachedMerchantProfileById: async () => {
                throw new RateDataUnavailableError('merchant_profile', {
                  message: 'boom',
                });
              },
            },
            isrGuards: {
              isRateDataUnavailableError: () => {
                throw new Error('guard exploded');
              },
            },
          },
          async (route) => {
            const res = await route.GET(
              new NextRequest(`${BASE_URL}/${MERCHANT_ID}`),
              makeContext(MERCHANT_ID)
            );
            assertErrorResponseInvariants(res, 500, 'throwing outage guard');
            assert.deepEqual(await res.json(), {
              ok: false,
              error: 'Failed to fetch merchant profile',
            });
          }
        );

        await withStubbedMerchantsByIdRoute(
          {
            serverRate: {
              getCachedMerchantProfileById: async () => {
                throw { message: 'ordinary object failure' };
              },
            },
          },
          async (route) => {
            await withPollutedObjectProto(
              {
                name: {
                  value: 'RateDataUnavailableError',
                  writable: true,
                  enumerable: true,
                  configurable: true,
                },
              },
              async () => {
                const res = await route.GET(
                  new NextRequest(`${BASE_URL}/${MERCHANT_ID}`),
                  makeContext(MERCHANT_ID)
                );
                assertErrorResponseInvariants(
                  res,
                  500,
                  'polluted Object.prototype.name stays 500'
                );
              }
            );
          }
        );
      } finally {
        console.error = origError;
      }
    });
  });

  describe('3. Bounded URL/query validation, single-pass locale parsing, and prototype isolation', () => {
    it('resolves relative /api/... request.url once without re-reading request for locale or pagination', async () => {
      let seenWindow: unknown = 'unset';
      await withStubbedMerchantsByIdRoute(
        {
          serverRate: {
            getCachedMerchantProfileById: async (
              _id: string,
              opts?: { window?: { offset: number; limit: number } }
            ) => {
              seenWindow = opts?.window;
              return makeDefaultProfile();
            },
          },
        },
        async (route) => {
          let urlReads = 0;
          const req = {};
          Object.defineProperty(req, 'url', {
            enumerable: true,
            configurable: true,
            get() {
              urlReads += 1;
              return `/api/v1/rate/merchants/${MERCHANT_ID}?locale=en&offset=2&limit=3`;
            },
          });

          const res = await route.GET(
            req as unknown as Request,
            makeContext(MERCHANT_ID)
          );
          assert.equal(res.status, 200);
          assert.equal(urlReads, 1, 'request.url must be read at most once');
          assert.deepEqual(seenWindow, { offset: 2, limit: 3 });
          const body = (await res.json()) as {
            ok: boolean;
            data: {
              listings: Array<{
                id: string;
                master_product: { display_name: string };
              }>;
              recent_reviews: Array<{ product_display_name: string }>;
            };
          };
          assert.equal(body.ok, true);
          assert.equal(body.data.listings.length, 3);
          assert.equal(body.data.listings[0]?.id, 'listing-wave176-2');
          assert.equal(
            body.data.listings[0]?.master_product.display_name,
            'WaveBrand Wave176 Phone 2'
          );
          assert.equal(
            body.data.recent_reviews[0]?.product_display_name,
            'WaveBrand Wave176 Phone 0'
          );
        }
      );
    });

    it('accepts exact 64 query params and 8192-char URL, and rejects 65 params or 8193-char URL with 400 INVALID_QUERY', async () => {
      await withStubbedMerchantsByIdRoute({}, async (route) => {
        const params64 = Array.from({ length: 64 }, (_, i) => `k${i}=1`).join(
          '&'
        );
        const res64 = await route.GET(
          new NextRequest(`${BASE_URL}/${MERCHANT_ID}?${params64}`),
          makeContext(MERCHANT_ID)
        );
        assert.equal(res64.status, 200);

        const params65 = Array.from({ length: 65 }, (_, i) => `k${i}=1`).join(
          '&'
        );
        const res65Next = await route.GET(
          new NextRequest(`${BASE_URL}/${MERCHANT_ID}?${params65}`),
          makeContext(MERCHANT_ID)
        );
        assertErrorResponseInvariants(res65Next, 400, '65 params NextRequest');
        assert.deepEqual(await res65Next.json(), {
          ok: false,
          error: 'Invalid request query',
          code: 'INVALID_QUERY',
        });

        const res65Url = await route.GET(
          {
            url: `${BASE_URL}/${MERCHANT_ID}?${params65}`,
          } as unknown as Request,
          makeContext(MERCHANT_ID)
        );
        assertErrorResponseInvariants(res65Url, 400, '65 params request.url');
        assert.equal(
          ((await res65Url.json()) as { code: string }).code,
          'INVALID_QUERY'
        );

        const prefix = `${BASE_URL}/${MERCHANT_ID}?p=`;
        const exactUrl = prefix + 'a'.repeat(8192 - prefix.length);
        assert.equal(exactUrl.length, 8192);
        const res8192 = await route.GET(
          { url: exactUrl } as unknown as Request,
          makeContext(MERCHANT_ID)
        );
        assert.equal(res8192.status, 200);

        const overUrl = exactUrl + 'a';
        assert.equal(overUrl.length, 8193);
        const res8193 = await route.GET(
          { url: overUrl } as unknown as Request,
          makeContext(MERCHANT_ID)
        );
        assertErrorResponseInvariants(res8193, 400, '8193-char request.url');
        assert.equal(
          ((await res8193.json()) as { code: string }).code,
          'INVALID_QUERY'
        );

        const res8193Href = await route.GET(
          {
            nextUrl: {
              href: overUrl,
              searchParams: new URLSearchParams('locale=en'),
            },
          } as unknown as Request,
          makeContext(MERCHANT_ID)
        );
        assertErrorResponseInvariants(
          res8193Href,
          400,
          '8193-char nextUrl.href'
        );

        const resOverParamsChars = await route.GET(
          {
            nextUrl: {
              searchParams: new URLSearchParams(`p=${'a'.repeat(8192)}`),
            },
          } as unknown as Request,
          makeContext(MERCHANT_ID)
        );
        assertErrorResponseInvariants(
          resOverParamsChars,
          400,
          'over-cap nextUrl.searchParams chars'
        );
      });
    });

    it('rejects malformed, protocol-relative, non-HTTP, control-char, and lone-surrogate URLs with 400 INVALID_QUERY', async () => {
      const badUrls: Array<[string, string]> = [
        ['protocol-relative //', '//evil.example/api/v1/rate/merchants/x'],
        ['backslash protocol-relative /\\', '/\\evil.example/merchants/x'],
        ['malformed bare string', 'not-a-valid-url'],
        ['whitespace only', '   '],
        ['javascript scheme', 'javascript:alert(1)'],
        ['file scheme', 'file:///etc/passwd'],
        [
          'control char CR/LF',
          `${BASE_URL}/${MERCHANT_ID}?locale=en\r\nX-Inject: 1`,
        ],
        ['NUL byte', `${BASE_URL}/${MERCHANT_ID}?locale=en\u0000`],
        ['lone high surrogate', `${BASE_URL}/${MERCHANT_ID}?locale=en\uD800`],
        ['lone low surrogate', `${BASE_URL}/${MERCHANT_ID}?locale=en\uDC00`],
      ];

      await withStubbedMerchantsByIdRoute({}, async (route) => {
        for (const [label, badUrl] of badUrls) {
          const res = await route.GET(
            { url: badUrl } as unknown as Request,
            makeContext(MERCHANT_ID)
          );
          assertErrorResponseInvariants(res, 400, label);
          assert.deepEqual(await res.json(), {
            ok: false,
            error: 'Invalid request query',
            code: 'INVALID_QUERY',
          });
        }

        const badNextUrlHref = await route.GET(
          {
            nextUrl: {
              href: 'javascript:alert(1)',
              searchParams: new URLSearchParams('locale=en'),
            },
          } as unknown as Request,
          makeContext(MERCHANT_ID)
        );
        assertErrorResponseInvariants(
          badNextUrlHref,
          400,
          'javascript nextUrl.href'
        );
      });
    });

    it('bounds oversized locale query values to 64 chars and isolates Object.prototype pollution and revoked Proxy request', async () => {
      await withStubbedMerchantsByIdRoute({}, async (route) => {
        const longLocaleRes = await route.GET(
          new NextRequest(
            `${BASE_URL}/${MERCHANT_ID}?locale=${'e'.repeat(500)}`
          ),
          makeContext(MERCHANT_ID)
        );
        assert.equal(longLocaleRes.status, 200);
        const longLocaleBody = (await longLocaleRes.json()) as {
          ok: boolean;
          data: {
            listings: Array<{ master_product: { display_name: string } }>;
          };
        };
        assert.equal(longLocaleBody.ok, true);
        assert.equal(
          longLocaleBody.data.listings[0]?.master_product.display_name,
          'Dien thoai Wave176 Phone 0'
        );

        await withPollutedObjectProto(
          {
            nextUrl: {
              value: {
                href: '//evil.example/polluted',
                searchParams: new URLSearchParams('locale=en&limit=1'),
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
            searchParams: {
              value: new URLSearchParams('locale=en&limit=1'),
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
            entries: {
              value: () => [['locale', 'en']],
              writable: true,
              enumerable: true,
              configurable: true,
            },
          },
          async () => {
            const emptyReqRes = await route.GET(
              {} as unknown as Request,
              makeContext(MERCHANT_ID)
            );
            assert.equal(emptyReqRes.status, 200);
            const emptyBody = (await emptyReqRes.json()) as {
              ok: boolean;
              data: { listings: unknown[] };
            };
            assert.equal(emptyBody.ok, true);
            assert.equal(emptyBody.data.listings.length, 25);

            const emptyNextUrlRes = await route.GET(
              {
                nextUrl: {},
                url: `/api/v1/rate/merchants/${MERCHANT_ID}?locale=en&limit=2`,
              } as unknown as Request,
              makeContext(MERCHANT_ID)
            );
            assert.equal(emptyNextUrlRes.status, 200);
            const emptyNextBody = (await emptyNextUrlRes.json()) as {
              ok: boolean;
              data: {
                listings: Array<{ master_product: { display_name: string } }>;
              };
            };
            assert.equal(emptyNextBody.data.listings.length, 2);
            assert.equal(
              emptyNextBody.data.listings[0]?.master_product.display_name,
              'WaveBrand Wave176 Phone 0'
            );
          }
        );

        const revokedReq = makeRevokedProxy(
          new NextRequest(`${BASE_URL}/${MERCHANT_ID}`)
        );
        const revokedRes = await route.GET(
          revokedReq,
          makeContext(MERCHANT_ID)
        );
        assert.equal(revokedRes.status, 200);
        assert.equal(
          revokedRes.headers.get('x-content-type-options'),
          'nosniff'
        );
      });
    });
  });

  describe('4. Signed radix pagination fallback and context.params contract preservation', () => {
    it('falls back to defaults for signed radix pagination (+0x10, -0x10, +0b10, -0b10, +0o10)', async () => {
      const seenWindows: Array<{ offset: number; limit: number } | undefined> =
        [];
      await withStubbedMerchantsByIdRoute(
        {
          serverRate: {
            getCachedMerchantProfileById: async (
              _id: string,
              opts?: { window?: { offset: number; limit: number } }
            ) => {
              seenWindows.push(opts?.window);
              return makeDefaultProfile();
            },
          },
        },
        async (route) => {
          const queries = [
            'offset=+0x10&limit=+0x10',
            'offset=-0x10&limit=-0x10',
            'offset=+0b10&limit=+0b10',
            'offset=-0b10&limit=-0B10',
            'offset=+0o10&limit=-0O10',
          ];

          for (const qs of queries) {
            const res = await route.GET(
              new NextRequest(`${BASE_URL}/${MERCHANT_ID}?${qs}`),
              makeContext(MERCHANT_ID)
            );
            assert.equal(res.status, 200, qs);
            const body = (await res.json()) as {
              ok: boolean;
              data: { listings: Array<{ id: string }> };
            };
            assert.equal(body.ok, true);
            assert.equal(
              body.data.listings.length,
              10,
              `${qs}: expected default limit 10`
            );
            assert.equal(
              body.data.listings[0]?.id,
              'listing-wave176-0',
              `${qs}: expected default offset 0`
            );
          }

          for (const win of seenWindows) {
            assert.deepEqual(win, { offset: 0, limit: 10 });
            assert.equal(Object.is(win?.offset, -0), false);
          }
        }
      );
    });

    it('preserves 500 on rejected context.params and 400 on revoked Proxy context or throwing params.id getter', async () => {
      const origError = console.error;
      console.error = () => undefined;
      try {
        await withStubbedMerchantsByIdRoute({}, async (route) => {
          const rejectedRes = await route.GET(
            new Request(`${BASE_URL}/${MERCHANT_ID}`),
            { params: Promise.reject(new Error('synthetic params failure')) }
          );
          assertErrorResponseInvariants(rejectedRes, 500, 'rejected params');

          const revokedCtx = makeRevokedProxy({});
          const revokedRes = await route.GET(
            new Request(`${BASE_URL}/${MERCHANT_ID}`),
            revokedCtx as unknown as { params: Promise<{ id: string }> }
          );
          assertErrorResponseInvariants(revokedRes, 400, 'revoked context');

          const throwingParams = {};
          Object.defineProperty(throwingParams, 'id', {
            enumerable: true,
            configurable: true,
            get() {
              throw new Error('id getter boom');
            },
          });
          const throwingIdRes = await route.GET(
            new Request(`${BASE_URL}/${MERCHANT_ID}`),
            { params: Promise.resolve(throwingParams as { id: string }) }
          );
          assertErrorResponseInvariants(
            throwingIdRes,
            400,
            'throwing params.id'
          );
        });
      } finally {
        console.error = origError;
      }
    });
  });

  describe('5. Guarded helpers and throwing listing/review row isolation', () => {
    it('recovers safely when withPublicReviewRisk throws without leaking dosafe_risk_known, pricing risk, or legacy breakdown dosafe_risk_score', async () => {
      await withStubbedMerchantsByIdRoute(
        {
          serverRate: {
            getCachedMerchantProfileById: async () =>
              makeDefaultProfile({
                pricing_risk_score: 42,
                pricing_risk: { level: 'high' },
                review_risk_breakdown: {
                  total_reviews: 40,
                  dosafe_risk_score: 77,
                },
                ['__pro\uD800to__']: { polluted: true },
                ['constru\uDC00ctor']: 'smuggled',
              }),
          },
          apiHandler: {
            withPublicReviewRisk: () => {
              throw new Error('risk helper boom');
            },
          },
        },
        async (route) => {
          const res = await route.GET(
            new NextRequest(`${BASE_URL}/${MERCHANT_ID}?locale=en`),
            makeContext(MERCHANT_ID)
          );
          assert.equal(res.status, 200);
          assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
          const rawJson = await res.text();
          assert.equal(rawJson.includes('"__proto__"'), false);
          assert.equal(rawJson.includes('"constructor"'), false);
          const body = JSON.parse(rawJson) as {
            ok: boolean;
            data: Record<string, unknown> & {
              review_risk_breakdown?: Record<string, unknown>;
              listings: unknown[];
              recent_reviews: unknown[];
            };
          };
          assert.equal(body.ok, true);
          assert.equal('dosafe_risk_known' in body.data, false);
          assert.equal('pricing_risk_score' in body.data, false);
          assert.equal('pricing_risk' in body.data, false);
          assert.equal(body.data.dosafe_risk_score, null);
          assert.equal(body.data.review_risk_score, null);
          assert.equal(body.data.review_risk_breakdown?.total_reviews, 40);
          assert.equal(
            'dosafe_risk_score' in (body.data.review_risk_breakdown ?? {}),
            false
          );
          assert.equal(body.data.listings.length, 25);
          assert.equal(body.data.recent_reviews.length, 2);
        }
      );
    });

    it('falls back cleanly when formatProductDisplayTitle or resolveMerchantReviewProductTitle throws', async () => {
      const profileWithoutDisplayNames = makeDefaultProfile({
        listings: [
          makeListing(0, {
            master_product: {
              id: 'master-no-dn-0',
              slug: 'wave176-fallback-0',
              name: 'Raw\uD800 Fallback Phone',
              brand: 'WaveBrand',
              category_slug: 'smartphones',
            },
          }),
        ],
        recent_reviews: [
          makeReview(0, {
            product_title: 'Raw\uDC00 Review Product',
          }),
        ],
      });

      await withStubbedMerchantsByIdRoute(
        {
          serverRate: {
            getCachedMerchantProfileById: async () =>
              profileWithoutDisplayNames,
          },
          productDisplayTitle: {
            formatProductDisplayTitle: () => {
              throw new Error('formatter boom');
            },
          },
          rateApi: {
            resolveMerchantReviewProductTitle: () => {
              throw new Error('review title resolver boom');
            },
          },
        },
        async (route) => {
          const res = await route.GET(
            new NextRequest(`${BASE_URL}/${MERCHANT_ID}?locale=en`),
            makeContext(MERCHANT_ID)
          );
          assert.equal(res.status, 200);
          const body = (await res.json()) as {
            ok: boolean;
            data: {
              listings: Array<{ master_product: { display_name: string } }>;
              recent_reviews: Array<{ product_display_name: string }>;
            };
          };
          assert.equal(body.ok, true);
          assert.equal(
            body.data.listings[0]?.master_product.display_name,
            'Raw Fallback Phone'
          );
          assert.equal(
            body.data.recent_reviews[0]?.product_display_name,
            'Raw Review Product'
          );
          assert.equal(HAS_LONE_SURROGATE_RE.test(JSON.stringify(body)), false);
        }
      );
    });

    it('isolates throwing listing rows and throwing review rows so sibling rows serialize cleanly', async () => {
      const throwingListing = {
        id: 'bad-listing-getter',
        platform: 'shopee',
      };
      Object.defineProperty(throwingListing, 'master_product', {
        enumerable: true,
        configurable: true,
        get() {
          throw new Error('listing master_product getter boom');
        },
      });

      const throwingMasterProduct = {
        id: 'bad-mp-getter',
        slug: 'bad-mp',
      };
      Object.defineProperty(throwingMasterProduct, 'name', {
        enumerable: true,
        configurable: true,
        get() {
          throw new Error('master_product.name getter boom');
        },
      });
      const listingWithThrowingMp = makeListing(99, {
        id: 'listing-bad-mp',
        master_product: throwingMasterProduct,
      });

      const throwingReview = {
        id: 'bad-review-getter',
        product_id: 'listing-wave176-0',
      };
      Object.defineProperty(throwingReview, 'product_title', {
        enumerable: true,
        configurable: true,
        get() {
          throw new Error('review product_title getter boom');
        },
      });

      const revokedListing = makeRevokedProxy({ id: 'revoked-listing' });
      const revokedReview = makeRevokedProxy({ id: 'revoked-review' });

      const mixedProfile = makeDefaultProfile({
        listings: [
          makeListing(0),
          throwingListing,
          listingWithThrowingMp,
          revokedListing,
          makeListing(1),
        ],
        recent_reviews: [
          makeReview(0),
          throwingReview,
          revokedReview,
          makeReview(1),
        ],
      });

      await withStubbedMerchantsByIdRoute(
        {
          serverRate: {
            getCachedMerchantProfileById: async () => mixedProfile,
          },
        },
        async (route) => {
          const res = await route.GET(
            new NextRequest(`${BASE_URL}/${MERCHANT_ID}?locale=en`),
            makeContext(MERCHANT_ID)
          );
          assert.equal(res.status, 200);
          assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
          const body = (await res.json()) as {
            ok: boolean;
            data: {
              listings: Array<{ id: string }>;
              recent_reviews: Array<{ id: string }>;
            };
          };
          assert.equal(body.ok, true);
          assert.deepEqual(
            body.data.listings.map((l) => l.id),
            ['listing-wave176-0', 'listing-wave176-1']
          );
          assert.deepEqual(
            body.data.recent_reviews.map((r) => r.id),
            ['review-wave176-0', 'review-wave176-1']
          );
          assert.equal(JSON.stringify(body).includes('/10'), false);
        }
      );
    });
  });
});
