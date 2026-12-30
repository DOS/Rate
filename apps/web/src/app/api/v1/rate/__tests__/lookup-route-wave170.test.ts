import assert from 'node:assert/strict';
import Module from 'node:module';
import { describe, it } from 'node:test';
import { NextRequest } from 'next/server';
import { RateDataUnavailableError } from '@/lib/rate-api';
import * as lookupRoute from '../lookup/route';

const BASE_URL = 'https://rate.vn/api/v1/rate/lookup';
const PUBLIC_CACHE_CONTROL = 'public, s-maxage=30, stale-while-revalidate=120';
const OPENSEARCH_CONTENT_TYPE = 'application/x-suggestions+json; charset=utf-8';

let ipCounter = 1;
function nextTestIp(): string {
  ipCounter += 1;
  const third = Math.floor(ipCounter / 250) + 10;
  const fourth = (ipCounter % 250) + 1;
  return `198.51.${third}.${fourth}`;
}

function makeMasterProduct(
  overrides: Record<string, unknown> = {}
): Record<string, unknown> {
  return {
    id: '11111111-1111-4111-8111-111111115662',
    slug: 'samsung-qa65qn70h',
    name: 'Samsung QA65QN70H',
    brand: 'Samsung',
    model: 'QA65QN70H',
    status: 'published',
    min_price: 25_990_000,
    max_price: 28_990_000,
    merchant_count: 2,
    rating_score: 4.7,
    authentic_review_count: 18,
    updated_at: '2026-12-26T10:00:00.000Z',
    specifications: {
      category_slug: 'tvs',
      custom_fields: {
        panel_tech: 'Neo QLED',
        resolution: '4K',
        screen_size_inch: 65,
      },
    },
    key_specs: {},
    ...overrides,
  };
}

function makeOffer(
  overrides: Record<string, unknown> = {}
): Record<string, unknown> {
  return {
    id: 'offer-5662-1',
    cluster_id: '11111111-1111-4111-8111-111111115662',
    platform: 'shopee',
    title: 'Samsung QA65QN70H Official',
    price_current: 25_990_000,
    price_original: 28_990_000,
    currency: 'VND',
    in_stock: true,
    availability: 'in_stock',
    url: 'https://shopee.vn/product/8821/566201',
    observed_at: '2026-12-27T08:30:00.000Z',
    merchant: {
      id: 'merchant-5662-1',
      name: 'Official Flagship',
      platform: 'shopee',
      is_official: true,
      dosafe_risk_score: 0,
      dosafe_risk_known: false,
      review_risk_score: 12,
      review_risk_breakdown: { total_reviews: 0 },
    },
    ...overrides,
  };
}

function makeMerchantProfile(
  overrides: Record<string, unknown> = {}
): Record<string, unknown> {
  return {
    id: 'merchant-5662-1',
    name: 'Official Flagship',
    platform: 'shopee',
    is_official: true,
    rating_star: 4.8,
    dosafe_risk_score: 0,
    dosafe_risk_known: false,
    review_risk_score: 15,
    review_risk_breakdown: { total_reviews: 0 },
    updated_at: '2026-12-27T07:00:00.000Z',
    ...overrides,
  };
}

function makeLookupResult(
  overrides: Record<string, unknown> = {}
): Record<string, unknown> {
  const offer = makeOffer();
  return {
    matchedType: 'product',
    masterProduct: makeMasterProduct(),
    matchedOffer: offer,
    merchantProfile: makeMerchantProfile(),
    allOffers: [offer],
    suggestions: [makeMasterProduct()],
    canonicalHrefs: {
      '11111111-1111-4111-8111-111111115662': '/tvs/samsung-qa65qn70h',
    },
    ...overrides,
  };
}

interface RouteModuleStubs {
  rate?: Record<string, unknown>;
  apiHandler?: Record<string, unknown>;
  isrGuards?: Record<string, unknown>;
}

async function withStubbedRouteDeps(
  stubs: RouteModuleStubs,
  fn: (route: typeof lookupRoute) => Promise<void>
): Promise<void> {
  const routePath = require.resolve('../lookup/route');
  const realRate = require('@/server/rate') as Record<string, unknown>;
  const realApiHandler = require('@/server/rate/api-handler') as Record<
    string,
    unknown
  >;
  const realIsrGuards = require('@/lib/isr-guards') as Record<string, unknown>;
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
    if (req === '@/server/rate' && stubs.rate) {
      return { ...realRate, ...stubs.rate };
    }
    if (req === '@/server/rate/api-handler' && stubs.apiHandler) {
      return { ...realApiHandler, ...stubs.apiHandler };
    }
    if (req === '@/lib/isr-guards' && stubs.isrGuards) {
      return { ...realIsrGuards, ...stubs.isrGuards };
    }
    return origLoad.call(this, req, parent, isMain);
  };

  try {
    const freshRoute = require(routePath) as typeof lookupRoute;
    await fn(freshRoute);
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

describe('GET / OPTIONS /api/v1/rate/lookup hardening (DOS/Rate#5662)', () => {
  it('exports strictly OPTIONS and GET with zero exported helper functions', () => {
    assert.deepEqual(Object.keys(lookupRoute).sort(), ['GET', 'OPTIONS']);
    assert.equal(typeof lookupRoute.OPTIONS, 'function');
    assert.equal(typeof lookupRoute.GET, 'function');
  });

  it('sets X-Content-Type-Options: nosniff and RateLimit-Policy: 30;w=60 on OPTIONS 204 without Cache-Control', async () => {
    const res = await lookupRoute.OPTIONS();
    assert.equal(res.status, 204);
    assert.equal(res.headers.get('access-control-allow-origin'), '*');
    assert.equal(res.headers.get('ratelimit-limit'), '30');
    assert.equal(res.headers.get('ratelimit-remaining'), '30');
    assert.equal(res.headers.get('ratelimit-reset'), '60');
    assert.equal(res.headers.get('ratelimit-policy'), '30;w=60');
    assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
    assert.equal(res.headers.get('cache-control'), null);
  });

  it('supports standard Request and prototype-safe request.url fallback with locale and URL length cap', async () => {
    const queries: string[] = [];
    await withStubbedRouteDeps(
      {
        rate: {
          getCachedInspectProductOrShopUrl: async (q: string) => {
            queries.push(q);
            return makeLookupResult();
          },
        },
      },
      async (route) => {
        // 1. Standard Fetch Request (no nextUrl) -> JSON 200 with nosniff and localized display_name
        const stdRes = await route.GET(
          new Request(`${BASE_URL}?q=samsung-qa65qn70h&locale=en`, {
            headers: { 'x-forwarded-for': nextTestIp() },
          })
        );
        assert.equal(stdRes.status, 200);
        assert.equal(stdRes.headers.get('cache-control'), PUBLIC_CACHE_CONTROL);
        assert.equal(stdRes.headers.get('x-content-type-options'), 'nosniff');
        assert.equal(stdRes.headers.get('access-control-allow-origin'), '*');
        const stdBody = (await stdRes.json()) as {
          ok: boolean;
          data: {
            masterProduct: { display_name?: string } | null;
            matchedOffer: {
              merchant?: {
                review_risk_score: number | null;
                dosafe_risk_score: number | null;
              };
            } | null;
          };
        };
        assert.equal(stdBody.ok, true);
        assert.equal(
          stdBody.data.masterProduct?.display_name,
          'Samsung Neo QLED 4K 65" TV QA65QN70H'
        );
        assert.equal(
          stdBody.data.matchedOffer?.merchant?.review_risk_score,
          null
        );
        assert.equal(
          stdBody.data.matchedOffer?.merchant?.dosafe_risk_score,
          null
        );

        // 2. Standard Fetch Request with format=opensearch & locale=en
        const osStdRes = await route.GET(
          new Request(
            `${BASE_URL}?q=samsung-qa65qn70h&format=opensearch&locale=en`,
            {
              headers: { 'x-forwarded-for': nextTestIp() },
            }
          )
        );
        assert.equal(osStdRes.status, 200);
        assert.equal(
          osStdRes.headers.get('content-type'),
          OPENSEARCH_CONTENT_TYPE
        );
        assert.equal(osStdRes.headers.get('x-content-type-options'), 'nosniff');
        assert.equal(
          osStdRes.headers.get('cache-control'),
          PUBLIC_CACHE_CONTROL
        );
        const osTuple = (await osStdRes.json()) as [
          string,
          string[],
          string[],
          string[],
        ];
        assert.equal(osTuple[0], 'samsung-qa65qn70h');
        assert.equal(osTuple[1][0], 'Samsung Neo QLED 4K 65" TV QA65QN70H');

        // 3. Relative request.url on minimal Request-like object
        const relRes = await route.GET({
          url: '/api/v1/rate/lookup?url=https%3A%2F%2Fshopee.vn%2Fproduct%2F8821%2F566201&locale=en',
          headers: new Headers({ 'x-forwarded-for': nextTestIp() }),
        } as unknown as Request);
        assert.equal(relRes.status, 200);
        assert.equal(relRes.headers.get('x-content-type-options'), 'nosniff');
        const relBody = (await relRes.json()) as {
          ok: boolean;
          data: { masterProduct: { display_name?: string } | null };
        };
        assert.equal(relBody.ok, true);
        assert.equal(
          relBody.data.masterProduct?.display_name,
          'Samsung Neo QLED 4K 65" TV QA65QN70H'
        );

        // 4. nextUrl present as null falls back to request.url and reads locale from fallback sp
        const nullNextUrlRes = await route.GET({
          nextUrl: null,
          url: `${BASE_URL}?q=null-next-url-fallback&locale=en`,
          headers: new Headers({ 'x-forwarded-for': nextTestIp() }),
        } as unknown as NextRequest);
        assert.equal(nullNextUrlRes.status, 200);
        assert.equal(
          nullNextUrlRes.headers.get('x-content-type-options'),
          'nosniff'
        );
        const nullNextUrlBody = (await nullNextUrlRes.json()) as {
          data: { masterProduct: { display_name?: string } | null };
        };
        assert.equal(
          nullNextUrlBody.data.masterProduct?.display_name,
          'Samsung Neo QLED 4K 65" TV QA65QN70H'
        );

        // 5. nextUrl.searchParams getter throws -> falls back cleanly to request.url and reads locale from fallback sp
        const throwingSpNextUrl = {};
        Object.defineProperty(throwingSpNextUrl, 'searchParams', {
          get() {
            throw new Error('synthetic searchParams getter failure');
          },
          configurable: true,
        });
        const throwingSpRes = await route.GET({
          nextUrl: throwingSpNextUrl,
          url: `${BASE_URL}?q=throwing-sp-fallback&locale=en`,
          headers: new Headers({ 'x-forwarded-for': nextTestIp() }),
        } as unknown as NextRequest);
        assert.equal(throwingSpRes.status, 200);
        assert.equal(
          throwingSpRes.headers.get('x-content-type-options'),
          'nosniff'
        );
        const throwingSpBody = (await throwingSpRes.json()) as {
          data: { masterProduct: { display_name?: string } | null };
        };
        assert.equal(
          throwingSpBody.data.masterProduct?.display_name,
          'Samsung Neo QLED 4K 65" TV QA65QN70H'
        );

        // 6. nextUrl.searchParams.entries() throws -> falls back cleanly to request.url with locale
        const throwingEntriesRes = await route.GET({
          nextUrl: {
            searchParams: {
              entries() {
                throw new Error('synthetic entries failure');
              },
            },
          },
          url: `${BASE_URL}?q=throwing-entries-fallback&locale=en`,
          headers: new Headers({ 'x-forwarded-for': nextTestIp() }),
        } as unknown as NextRequest);
        assert.equal(throwingEntriesRes.status, 200);
        const throwingEntriesBody = (await throwingEntriesRes.json()) as {
          data: { masterProduct: { display_name?: string } | null };
        };
        assert.equal(
          throwingEntriesBody.data.masterProduct?.display_name,
          'Samsung Neo QLED 4K 65" TV QA65QN70H'
        );

        // 7. Polluted Object.prototype.nextUrl / searchParams / url cannot hijack standard Request query or locale
        await withPollutedObjectProto(
          {
            nextUrl: {
              value: {
                searchParams: new URLSearchParams(
                  'q=hijacked-from-proto&locale=en'
                ),
              },
              configurable: true,
              writable: true,
            },
            searchParams: {
              value: new URLSearchParams('q=hijacked-sp-from-proto&locale=en'),
              configurable: true,
              writable: true,
            },
            url: {
              value: `${BASE_URL}?q=hijacked-url-from-proto&locale=en`,
              configurable: true,
              writable: true,
            },
          },
          async () => {
            const protoSafeViRes = await route.GET(
              new Request(`${BASE_URL}?q=real-request-vi`, {
                headers: { 'x-forwarded-for': nextTestIp() },
              })
            );
            assert.equal(protoSafeViRes.status, 200);
            const protoSafeViBody = (await protoSafeViRes.json()) as {
              data: { masterProduct: { display_name?: string } | null };
            };
            assert.equal(
              protoSafeViBody.data.masterProduct?.display_name,
              'Tivi Samsung Neo QLED 4K 65 inch QA65QN70H'
            );

            const protoSafeEnRes = await route.GET(
              new Request(`${BASE_URL}?q=real-request-en&locale=en`, {
                headers: { 'x-forwarded-for': nextTestIp() },
              })
            );
            assert.equal(protoSafeEnRes.status, 200);
            const protoSafeEnBody = (await protoSafeEnRes.json()) as {
              data: { masterProduct: { display_name?: string } | null };
            };
            assert.equal(
              protoSafeEnBody.data.masterProduct?.display_name,
              'Samsung Neo QLED 4K 65" TV QA65QN70H'
            );
          }
        );

        assert.deepEqual(queries, [
          'samsung-qa65qn70h',
          'samsung-qa65qn70h',
          'https://shopee.vn/product/8821/566201',
          'null-next-url-fallback',
          'throwing-sp-fallback',
          'throwing-entries-fallback',
          'real-request-vi',
          'real-request-en',
        ]);

        // 8. Oversized request.url (> MAX_REQUEST_URL_LENGTH) fails cleanly with 400 no-store + nosniff
        const queryCountBeforeCap = queries.length;
        const oversizedUrl = `${BASE_URL}?q=iphone&pad=${'a'.repeat(8_200)}`;
        const oversizedRes = await route.GET({
          url: oversizedUrl,
          headers: new Headers({ 'x-forwarded-for': nextTestIp() }),
        } as unknown as Request);
        assert.equal(oversizedRes.status, 400);
        assert.equal(oversizedRes.headers.get('cache-control'), 'no-store');
        assert.equal(
          oversizedRes.headers.get('x-content-type-options'),
          'nosniff'
        );
        assert.equal(
          ((await oversizedRes.json()) as { code?: string }).code,
          'INVALID_QUERY'
        );
        assert.equal(queries.length, queryCountBeforeCap);

        // 9. Malformed or throwing request.url returns 400 no-store + nosniff
        const badUrlRes = await route.GET({
          url: 'http://[::1',
          headers: new Headers({ 'x-forwarded-for': nextTestIp() }),
        } as unknown as Request);
        assert.equal(badUrlRes.status, 400);
        assert.equal(badUrlRes.headers.get('cache-control'), 'no-store');
        assert.equal(
          badUrlRes.headers.get('x-content-type-options'),
          'nosniff'
        );
        assert.equal(
          ((await badUrlRes.json()) as { code?: string }).code,
          'INVALID_QUERY'
        );

        const throwingUrlReq = {
          headers: new Headers({ 'x-forwarded-for': nextTestIp() }),
        };
        Object.defineProperty(throwingUrlReq, 'url', {
          get() {
            throw new Error('synthetic url failure');
          },
          configurable: true,
        });
        const throwingUrlRes = await route.GET(
          throwingUrlReq as unknown as Request
        );
        assert.equal(throwingUrlRes.status, 400);
        assert.equal(throwingUrlRes.headers.get('cache-control'), 'no-store');
        assert.equal(
          throwingUrlRes.headers.get('x-content-type-options'),
          'nosniff'
        );
        assert.equal(
          ((await throwingUrlRes.json()) as { code?: string }).code,
          'INVALID_QUERY'
        );

        // 10. Throwing request.nextUrl getter propagates to 500 no-store + nosniff
        const throwingNextUrlReq = new NextRequest(
          `${BASE_URL}?q=throwing-next-url`,
          {
            headers: { 'x-forwarded-for': nextTestIp() },
          }
        );
        Object.defineProperty(throwingNextUrlReq, 'nextUrl', {
          get() {
            throw new Error('synthetic nextUrl failure');
          },
          configurable: true,
        });
        const throwingNextUrlRes = await route.GET(throwingNextUrlReq);
        assert.equal(throwingNextUrlRes.status, 500);
        assert.equal(
          throwingNextUrlRes.headers.get('cache-control'),
          'no-store'
        );
        assert.equal(
          throwingNextUrlRes.headers.get('x-content-type-options'),
          'nosniff'
        );
        assert.equal(
          ((await throwingNextUrlRes.json()) as { code?: string }).code,
          'INTERNAL_ERROR'
        );
      }
    );
  });

  it('returns 503 Service Unavailable with Cache-Control: no-store and nosniff on RateDataUnavailableError outages', async () => {
    // 1. Real RateDataUnavailableError instance -> 503 with sanitized body, no-store, nosniff
    await withStubbedRouteDeps(
      {
        rate: {
          getCachedInspectProductOrShopUrl: async () => {
            throw new RateDataUnavailableError('inspectProductOrShopUrl', {
              message: 'PGRST002 schema cache unavailable on internal replica',
            });
          },
        },
      },
      async (route) => {
        const res = await route.GET(
          new NextRequest(`${BASE_URL}?q=outage-instance`, {
            headers: { 'x-forwarded-for': nextTestIp() },
          })
        );
        assert.equal(res.status, 503);
        assert.equal(res.headers.get('cache-control'), 'no-store');
        assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
        assert.equal(res.headers.get('access-control-allow-origin'), '*');
        const raw = await res.text();
        assert.equal(raw.includes('PGRST002'), false);
        const body = JSON.parse(raw) as {
          ok: boolean;
          error: string;
          code: string;
        };
        assert.equal(body.ok, false);
        assert.equal(
          body.error,
          'Rate lookup service is temporarily unavailable'
        );
        assert.equal(body.code, 'SERVICE_UNAVAILABLE');
      }
    );

    // 2. Cross-realm plain RateDataUnavailableError shape -> 503
    await withStubbedRouteDeps(
      {
        rate: {
          getCachedInspectProductOrShopUrl: async () => {
            throw {
              name: 'RateDataUnavailableError',
              message: 'relation "rate.master_products" connection refused',
            };
          },
        },
      },
      async (route) => {
        const res = await route.GET(
          new NextRequest(`${BASE_URL}?q=outage-cross-realm`, {
            headers: { 'x-forwarded-for': nextTestIp() },
          })
        );
        assert.equal(res.status, 503);
        assert.equal(res.headers.get('cache-control'), 'no-store');
        assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
        const raw = await res.text();
        assert.equal(raw.includes('master_products'), false);
      }
    );

    // 3. Throwing isRateDataUnavailableError and buildRateLimitHeaders inside catch -> sanitized 500 no-store + nosniff
    await withStubbedRouteDeps(
      {
        rate: {
          getCachedInspectProductOrShopUrl: async () => {
            throw new Error('upstream boom');
          },
        },
        isrGuards: {
          isRateDataUnavailableError: () => {
            throw new Error('isRateDataUnavailableError exploded');
          },
        },
        apiHandler: {
          buildRateLimitHeaders: () => {
            throw new Error('buildRateLimitHeaders exploded');
          },
        },
      },
      async (route) => {
        const res = await route.GET(
          new NextRequest(`${BASE_URL}?q=guard-throw`, {
            headers: { 'x-forwarded-for': nextTestIp() },
          })
        );
        assert.equal(res.status, 500);
        assert.equal(res.headers.get('cache-control'), 'no-store');
        assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
        assert.equal(res.headers.get('ratelimit-limit'), '30');
        const raw = await res.text();
        assert.equal(raw.includes('exploded'), false);
        assert.equal(raw.includes('upstream boom'), false);
        assert.equal(
          (JSON.parse(raw) as { code?: string }).code,
          'INTERNAL_ERROR'
        );
      }
    );
  });

  it('guards withPublicOfferReviewRisk and withPublicReviewRisk against throwing or malformed records', async () => {
    const goodOffer = makeOffer({ id: 'offer-good' });
    const badOffer = makeOffer({ id: 'offer-bad' });
    const malformedReturnOffer = makeOffer({ id: 'offer-malformed-return' });

    const realApiHandler = require('@/server/rate/api-handler') as {
      withPublicOfferReviewRisk: (offer: Record<string, unknown>) => unknown;
    };

    // 1. Throwing/malformed offer risk drops only bad offers; throwing matchedOffer & merchantProfile coerce to null
    await withStubbedRouteDeps(
      {
        rate: {
          getCachedInspectProductOrShopUrl: async () =>
            makeLookupResult({
              matchedOffer: badOffer,
              allOffers: [
                goodOffer,
                badOffer,
                malformedReturnOffer,
                'not-an-offer',
              ],
              merchantProfile: makeMerchantProfile(),
            }),
        },
        apiHandler: {
          withPublicOfferReviewRisk: (offer: Record<string, unknown>) => {
            if (offer.id === 'offer-bad') {
              throw new Error('offer risk sanitizer exploded');
            }
            if (offer.id === 'offer-malformed-return') {
              return 'not-a-plain-record';
            }
            return realApiHandler.withPublicOfferReviewRisk(offer);
          },
          withPublicReviewRisk: () => {
            throw new Error('merchant risk sanitizer exploded');
          },
        },
      },
      async (route) => {
        const res = await route.GET(
          new NextRequest(`${BASE_URL}?q=risk-guards`, {
            headers: { 'x-forwarded-for': nextTestIp() },
          })
        );
        assert.equal(res.status, 200);
        assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
        const body = (await res.json()) as {
          ok: boolean;
          data: {
            matchedOffer: unknown;
            merchantProfile: unknown;
            allOffers: Array<{
              id: string;
              merchant?: {
                review_risk_score: number | null;
                dosafe_risk_score: number | null;
                dosafe_risk_known?: unknown;
              };
            }>;
          };
        };
        assert.equal(body.ok, true);
        assert.equal(body.data.matchedOffer, null);
        assert.equal(body.data.merchantProfile, null);
        assert.equal(body.data.allOffers.length, 1);
        assert.equal(body.data.allOffers[0]?.id, 'offer-good');
        assert.equal(body.data.allOffers[0]?.merchant?.review_risk_score, null);
        assert.equal(body.data.allOffers[0]?.merchant?.dosafe_risk_score, null);
        assert.equal(
          'dosafe_risk_known' in (body.data.allOffers[0]?.merchant ?? {}),
          false
        );

        // OpenSearch branch also isolates throwing withPublicReviewRisk without crashing
        const osRes = await route.GET(
          new NextRequest(`${BASE_URL}?q=risk-guards&format=opensearch`, {
            headers: { 'x-forwarded-for': nextTestIp() },
          })
        );
        assert.equal(osRes.status, 200);
        assert.equal(osRes.headers.get('x-content-type-options'), 'nosniff');
        const tuple = (await osRes.json()) as [
          string,
          string[],
          string[],
          string[],
        ];
        assert.equal(
          tuple[3].some((u) => u.includes('/merchants/')),
          false
        );
      }
    );

    // 2. Non-plain-record return from withPublicReviewRisk coerces merchantProfile to null
    await withStubbedRouteDeps(
      {
        rate: {
          getCachedInspectProductOrShopUrl: async () =>
            makeLookupResult({
              merchantProfile: makeMerchantProfile({
                dosafe_risk_known: false,
              }),
            }),
        },
        apiHandler: {
          withPublicReviewRisk: () => ['not', 'a', 'record'],
        },
      },
      async (route) => {
        const res = await route.GET(
          new NextRequest(`${BASE_URL}?q=merchant-non-record`, {
            headers: { 'x-forwarded-for': nextTestIp() },
          })
        );
        assert.equal(res.status, 200);
        assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
        const body = (await res.json()) as {
          ok: boolean;
          data: { merchantProfile: unknown };
        };
        assert.equal(body.ok, true);
        assert.equal(body.data.merchantProfile, null);
      }
    );
  });

  it('skips overridden keys in the result copy loop and prevents prototype leakage', async () => {
    // 1. Inherited Object.prototype fields never leak when result omits own keys
    await withStubbedRouteDeps(
      {
        rate: {
          getCachedInspectProductOrShopUrl: async () => ({
            matchedType: 'none',
          }),
        },
      },
      async (route) => {
        await withPollutedObjectProto(
          {
            masterProduct: {
              value: makeMasterProduct({ name: 'Polluted Master' }),
              configurable: true,
              writable: true,
            },
            matchedOffer: {
              value: makeOffer({ title: 'Polluted Offer' }),
              configurable: true,
              writable: true,
            },
            merchantProfile: {
              value: makeMerchantProfile({ name: 'Polluted Merchant' }),
              configurable: true,
              writable: true,
            },
            allOffers: {
              value: [makeOffer({ title: 'Polluted List Offer' })],
              configurable: true,
              writable: true,
            },
            suggestions: {
              value: [makeMasterProduct({ name: 'Polluted Suggestion' })],
              configurable: true,
              writable: true,
            },
          },
          async () => {
            const res = await route.GET(
              new NextRequest(`${BASE_URL}?q=empty-result`, {
                headers: { 'x-forwarded-for': nextTestIp() },
              })
            );
            assert.equal(res.status, 200);
            assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
            const body = (await res.json()) as {
              ok: boolean;
              data: {
                masterProduct: unknown;
                matchedOffer: unknown;
                merchantProfile: unknown;
                allOffers: unknown[];
                suggestions: unknown[];
              };
            };
            assert.equal(body.ok, true);
            assert.equal(body.data.masterProduct, null);
            assert.equal(body.data.matchedOffer, null);
            assert.equal(body.data.merchantProfile, null);
            assert.deepEqual(body.data.allOffers, []);
            assert.deepEqual(body.data.suggestions, []);
          }
        );
      }
    );

    // 2. Throwing getters on overridden result keys are read at most once (radarSignal read 0 times)
    const readCounts: Record<string, number> = {
      masterProduct: 0,
      matchedOffer: 0,
      merchantProfile: 0,
      allOffers: 0,
      suggestions: 0,
      radarSignal: 0,
    };
    const throwingResult: Record<string, unknown> = {
      matchedType: 'none',
      extraSafeField: 'kept',
    };
    for (const key of Object.keys(readCounts)) {
      Object.defineProperty(throwingResult, key, {
        enumerable: true,
        configurable: true,
        get() {
          readCounts[key] = (readCounts[key] ?? 0) + 1;
          throw new Error(`getter boom on ${key}`);
        },
      });
    }
    Object.defineProperty(throwingResult, 'throwingExtra', {
      enumerable: true,
      configurable: true,
      get() {
        throw new Error('extra getter boom');
      },
    });

    await withStubbedRouteDeps(
      {
        rate: {
          getCachedInspectProductOrShopUrl: async () => throwingResult,
        },
      },
      async (route) => {
        const res = await route.GET(
          new NextRequest(`${BASE_URL}?q=throwing-getters`, {
            headers: { 'x-forwarded-for': nextTestIp() },
          })
        );
        assert.equal(res.status, 200);
        assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
        const body = (await res.json()) as {
          ok: boolean;
          data: Record<string, unknown>;
        };
        assert.equal(body.ok, true);
        assert.equal(body.data.masterProduct, null);
        assert.equal(body.data.matchedOffer, null);
        assert.equal(body.data.merchantProfile, null);
        assert.deepEqual(body.data.allOffers, []);
        assert.deepEqual(body.data.suggestions, []);
        assert.equal(body.data.radarSignal, null);
        assert.equal(body.data.extraSafeField, 'kept');
        assert.equal(readCounts.masterProduct, 1);
        assert.equal(readCounts.matchedOffer, 1);
        assert.equal(readCounts.merchantProfile, 1);
        assert.equal(readCounts.allOffers, 1);
        assert.equal(readCounts.suggestions, 1);
        assert.equal(readCounts.radarSignal, 0);
      }
    );

    // 3. Non-plain-record lookup result returns 500 with no-store + nosniff
    await withStubbedRouteDeps(
      {
        rate: {
          getCachedInspectProductOrShopUrl: async () => null,
        },
      },
      async (route) => {
        const res = await route.GET(
          new NextRequest(`${BASE_URL}?q=null-result`, {
            headers: { 'x-forwarded-for': nextTestIp() },
          })
        );
        assert.equal(res.status, 500);
        assert.equal(res.headers.get('cache-control'), 'no-store');
        assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
      }
    );
  });

  it('fails closed with 500 no-store + nosniff on malformed rateLimitCheck envelopes without calling upstream lookup', async () => {
    const throwingAllowed = {};
    Object.defineProperty(throwingAllowed, 'allowed', {
      enumerable: true,
      configurable: true,
      get() {
        throw new Error('allowed getter boom');
      },
    });
    const throwingLimit: Record<string, unknown> = { allowed: true };
    Object.defineProperty(throwingLimit, 'limit', {
      enumerable: true,
      configurable: true,
      get() {
        throw new Error('limit getter boom');
      },
    });
    const throwingRemaining: Record<string, unknown> = {
      allowed: true,
      limit: 30,
    };
    Object.defineProperty(throwingRemaining, 'remaining', {
      enumerable: true,
      configurable: true,
      get() {
        throw new Error('remaining getter boom');
      },
    });
    const throwingReset: Record<string, unknown> = {
      allowed: true,
      limit: 30,
      remaining: 29,
    };
    Object.defineProperty(throwingReset, 'resetSeconds', {
      enumerable: true,
      configurable: true,
      get() {
        throw new Error('resetSeconds getter boom');
      },
    });
    const unsafeOwnKey: Record<string, unknown> = {
      allowed: true,
      limit: 30,
      remaining: 29,
      resetSeconds: 60,
    };
    Object.defineProperty(unsafeOwnKey, 'constructor', {
      value: 'polluted',
      enumerable: true,
      configurable: true,
    });
    const { proxy: revokedEnvelope, revoke: revokeEnvelope } = Proxy.revocable(
      { allowed: true, limit: 30, remaining: 29, resetSeconds: 60 },
      {}
    );
    revokeEnvelope();

    const malformedCases: Array<{ label: string; value: unknown }> = [
      { label: 'null', value: null },
      { label: 'undefined', value: undefined },
      { label: 'primitive string', value: 'allowed' },
      { label: 'array', value: [true, 30] },
      { label: 'empty object', value: {} },
      { label: 'non-boolean allowed', value: { allowed: 'true', limit: 30 } },
      { label: 'missing limit', value: { allowed: true } },
      { label: 'NaN limit', value: { allowed: true, limit: Number.NaN } },
      {
        label: 'Infinity limit',
        value: { allowed: true, limit: Number.POSITIVE_INFINITY },
      },
      { label: 'zero limit', value: { allowed: true, limit: 0 } },
      { label: 'negative limit', value: { allowed: true, limit: -5 } },
      { label: 'string limit', value: { allowed: true, limit: '30' } },
      { label: 'throwing allowed getter', value: throwingAllowed },
      { label: 'throwing limit getter', value: throwingLimit },
      { label: 'throwing remaining getter', value: throwingRemaining },
      { label: 'throwing resetSeconds getter', value: throwingReset },
      { label: 'unsafe own constructor key', value: unsafeOwnKey },
      { label: 'revoked Proxy', value: revokedEnvelope },
    ];

    for (const testCase of malformedCases) {
      let lookupCalled = false;
      await withStubbedRouteDeps(
        {
          rate: {
            getCachedInspectProductOrShopUrl: async () => {
              lookupCalled = true;
              return makeLookupResult();
            },
          },
          apiHandler: {
            inspectRateLimiter: {
              check: () => testCase.value,
            },
          },
        },
        async (route) => {
          const res = await route.GET(
            new NextRequest(`${BASE_URL}?q=iphone`, {
              headers: { 'x-forwarded-for': nextTestIp() },
            })
          );
          assert.equal(
            res.status,
            500,
            `${testCase.label}: malformed rateLimitCheck must fail closed with 500`
          );
          assert.equal(
            res.headers.get('cache-control'),
            'no-store',
            `${testCase.label}: expected Cache-Control: no-store`
          );
          assert.equal(
            res.headers.get('x-content-type-options'),
            'nosniff',
            `${testCase.label}: expected X-Content-Type-Options: nosniff`
          );
          assert.equal(
            res.headers.get('access-control-allow-origin'),
            '*',
            `${testCase.label}: expected CORS Allow-Origin *`
          );
          assert.equal(
            lookupCalled,
            false,
            `${testCase.label}: lookup must never run on malformed rateLimitCheck`
          );
        }
      );
    }

    // Inherited Object.prototype.allowed / limit must NOT satisfy own-property validation
    let protoLookupCalled = false;
    await withStubbedRouteDeps(
      {
        rate: {
          getCachedInspectProductOrShopUrl: async () => {
            protoLookupCalled = true;
            return makeLookupResult();
          },
        },
        apiHandler: {
          inspectRateLimiter: {
            check: () => ({}),
          },
        },
      },
      async (route) => {
        await withPollutedObjectProto(
          {
            allowed: {
              value: true,
              configurable: true,
              writable: true,
            },
            limit: {
              value: 30,
              configurable: true,
              writable: true,
            },
          },
          async () => {
            const res = await route.GET(
              new NextRequest(`${BASE_URL}?q=iphone`, {
                headers: { 'x-forwarded-for': nextTestIp() },
              })
            );
            assert.equal(res.status, 500);
            assert.equal(res.headers.get('cache-control'), 'no-store');
            assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
            assert.equal(protoLookupCalled, false);
          }
        );
      }
    );
  });

  it('enforces X-Content-Type-Options: nosniff on 429 rate-limited and empty OpenSearch responses', async () => {
    const emptyOsRes = await lookupRoute.GET(
      new Request(`${BASE_URL}?format=opensearch`, {
        headers: { 'x-forwarded-for': nextTestIp() },
      })
    );
    assert.equal(emptyOsRes.status, 200);
    assert.equal(
      emptyOsRes.headers.get('content-type'),
      OPENSEARCH_CONTENT_TYPE
    );
    assert.equal(emptyOsRes.headers.get('x-content-type-options'), 'nosniff');
    assert.deepEqual(await emptyOsRes.json(), ['', [], [], []]);

    const ip = nextTestIp();
    const originalNow = Date.now;
    const pinnedNow = originalNow();
    Date.now = () => pinnedNow;
    try {
      for (let i = 0; i < 30; i += 1) {
        const res = await lookupRoute.GET(
          new NextRequest(BASE_URL, {
            headers: { 'x-forwarded-for': ip },
          })
        );
        assert.equal(res.status, 400);
        assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
        assert.equal(res.headers.get('cache-control'), 'no-store');
      }
      const limited = await lookupRoute.GET(
        new NextRequest(BASE_URL, {
          headers: { 'x-forwarded-for': ip },
        })
      );
      assert.equal(limited.status, 429);
      assert.equal(limited.headers.get('cache-control'), 'no-store');
      assert.equal(limited.headers.get('x-content-type-options'), 'nosniff');
      assert.equal(limited.headers.get('retry-after'), '60');
      assert.equal(limited.headers.get('ratelimit-policy'), '30;w=60');
      assert.equal(
        limited.headers.get('access-control-expose-headers'),
        'Retry-After, RateLimit-Limit, RateLimit-Remaining, RateLimit-Reset, RateLimit-Policy, X-Rate-Data-Freshness'
      );
    } finally {
      Date.now = originalNow;
    }
  });
});
