import assert from 'node:assert/strict';
import Module from 'node:module';
import { describe, it } from 'node:test';
import { NextRequest, NextResponse } from 'next/server';
import {
  RateDataUnavailableError,
  type MasterProduct,
  type MasterProductPriceHistorySummary,
  type MerchantOffer,
} from '@/lib/rate-api';
import * as productsSlugRoute from '../products/[slug]/route';

const BASE_URL = 'https://rate.vn/api/v1/rate/products';
const PUBLIC_CACHE_CONTROL = 'public, s-maxage=60, stale-while-revalidate=300';
const HAS_LONE_SURROGATE_RE =
  /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

const PHONE_PRODUCT = {
  id: '11111111-1111-4111-8111-111111115713',
  slug: 'iphone-16-wave174',
  name: 'iPhone 16 Wave174',
  brand: 'Apple',
  model: 'iPhone 16',
  status: 'published',
  entity_type: 'product',
  rating_score: 4.7,
  user_rating_weighted: 4.7,
  average_rating: 4.7,
  total_reviews: 32,
  min_price: 21_990_000,
  max_price: 24_990_000,
  merchant_count: 2,
  ram_gb: 8,
  storage_gb: 256,
  battery_mah: 3561,
  screen_size_inch: 6.1,
  has_5g: true,
  has_nfc: true,
  specifications: {
    category_slug: 'smartphones',
    custom_fields: {},
  },
  key_specs: {},
} as unknown as MasterProduct;

const OFFER_GOOD = {
  id: '22222222-2222-4222-8222-222222225713',
  cluster_id: PHONE_PRODUCT.id,
  master_product_id: PHONE_PRODUCT.id,
  platform: 'shopee',
  title: 'iPhone 16 256GB',
  price_current: 21_990_000,
  price_original: 24_990_000,
  stock: 5,
  in_stock: true,
  availability: 'in_stock',
  rating_star: 4.9,
  rating_count: 20,
  url: 'https://shopee.vn/iphone-16-wave174',
  merchant: {
    id: '33333333-3333-4333-8333-333333335713',
    name: 'Shopee Mall',
    platform: 'shopee',
    is_official: true,
    review_risk_score: 14,
    review_risk_breakdown: { total_reviews: 0 },
    dosafe_risk_score: 0,
    dosafe_risk_known: false,
  },
} as unknown as MerchantOffer;

const OFFER_GOOD_SECOND = {
  ...OFFER_GOOD,
  id: '22222222-2222-4222-8222-222222225714',
  platform: 'lazada',
  url: 'https://lazada.vn/iphone-16-wave174',
  merchant: {
    id: '33333333-3333-4333-8333-333333335714',
    name: 'Lazada Mall',
    platform: 'lazada',
    is_official: true,
    review_risk_score: 18,
    review_risk_breakdown: { total_reviews: 25 },
    dosafe_risk_score: 5,
    dosafe_risk_known: true,
  },
} as unknown as MerchantOffer;

const CITATION_GOOD = {
  id: '44444444-4444-4444-8444-444444445713',
  sourceSlug: 'gsmarena',
  sourceName: 'GSMArena',
  sourceDomain: 'gsmarena.com',
  sourceKind: 'editorial_publication',
  sourceUrl: 'https://www.gsmarena.com/apple_iphone_16-review-2745.php',
  rawScore: 4.5,
  rawScaleMax: 5,
  normalizedScore5: 4.5,
  normalizedScore10: 9.0,
  testedVariantNote: '256GB',
  publishedAt: '2026-10-01T00:00:00.000Z',
};

const EMPTY_PRICE_HISTORY: MasterProductPriceHistorySummary = {
  points: [],
  byOffer: {},
  lowestEverPrice: null,
  lowestEverDate: null,
  lowestEverMerchant: null,
  highestEverPrice: null,
  currentMinPrice: null,
  fakeDiscountCount: 0,
  genuineDealCount: 0,
};

function makeContext(slug: string) {
  return { params: Promise.resolve({ slug }) };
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

interface ProductsSlugRouteStubs {
  serverRate?: Record<string, unknown>;
  itemApi?: Record<string, unknown>;
  apiHandler?: Record<string, unknown>;
  expertCitations?: Record<string, unknown>;
  isrGuards?: Record<string, unknown>;
  nextServer?: Record<string, unknown>;
}

async function withStubbedProductsSlugRoute(
  stubs: ProductsSlugRouteStubs,
  fn: (route: typeof productsSlugRoute) => Promise<void>
): Promise<void> {
  const routePath = require.resolve('../products/[slug]/route');
  const realServerRate = require('@/server/rate') as Record<string, unknown>;
  const realItemApi = require('@/server/rate/item-api') as Record<
    string,
    unknown
  >;
  const realApiHandler = require('@/server/rate/api-handler') as Record<
    string,
    unknown
  >;
  const realExpertCitations = require('@/lib/expert-citations') as Record<
    string,
    unknown
  >;
  const realIsrGuards = require('@/lib/isr-guards') as Record<string, unknown>;
  const realNextServer = require('next/server') as Record<string, unknown>;

  const defaultServerRate = {
    getCachedMasterProductBySlug: async () => PHONE_PRODUCT,
    getCachedMasterProductOffers: async () => [OFFER_GOOD],
    getCachedMasterProductReviews: async () => [],
    getCachedMasterProductExpertCitations: async () => [CITATION_GOOD],
    getCachedMasterProductReviewSummary: async () => ({
      totalReviews: 0,
      averageStar: 0,
      weightedStar: 0,
      distribution: { 1: 0, 2: 0, 3: 0, 4: 0, 5: 0 },
      verifiedCount: 0,
      aiSummary: null,
    }),
    getCachedMasterProductPriceHistory: async () => EMPTY_PRICE_HISTORY,
  };
  const defaultItemApi = {
    resolveApiItemContext: async () => null,
    buildApiItemFields: async () => null,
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
    if (req === '@/server/rate/api-handler' && stubs.apiHandler) {
      return { ...realApiHandler, ...stubs.apiHandler };
    }
    if (req === '@/lib/expert-citations' && stubs.expertCitations) {
      return { ...realExpertCitations, ...stubs.expertCitations };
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
    const isolated = require(routePath) as typeof productsSlugRoute;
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

describe('Wave 174: /api/v1/rate/products/[slug] 503 outages, URL bounds, nosniff, and offer/citation isolation (DOS/Rate#5713)', () => {
  it('preserves strict Next.js App Router export surface (GET and OPTIONS only)', () => {
    assert.deepEqual(Object.keys(productsSlugRoute).sort(), ['GET', 'OPTIONS']);
  });

  describe('1. X-Content-Type-Options: nosniff and Cache-Control across OPTIONS, 200, 400, 404, 500, and 503', () => {
    it('enforces nosniff on OPTIONS 204 without Cache-Control, even if headers.set throws', async () => {
      const res = await productsSlugRoute.OPTIONS();
      assert.equal(res.status, 204);
      assert.equal(res.headers.get('access-control-allow-origin'), '*');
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

      await withStubbedProductsSlugRoute(
        { nextServer: { NextResponse: ImmutableOptionsResponse } },
        async (route) => {
          const immutableRes = await route.OPTIONS();
          assert.equal(immutableRes.status, 204);
          assert.equal(
            immutableRes.headers.get('x-content-type-options'),
            'nosniff'
          );
        }
      );
    });

    it('deduplicates case-insensitive X-Content-Type-Options from CORS headers and enforces nosniff', async () => {
      await withStubbedProductsSlugRoute(
        {
          apiHandler: {
            PUBLIC_API_CORS_HEADERS: {
              'Access-Control-Allow-Origin': '*',
              'x-content-type-options': 'sniff',
            },
          },
        },
        async (route) => {
          const optRes = await route.OPTIONS();
          assert.equal(optRes.status, 204);
          assert.equal(optRes.headers.get('x-content-type-options'), 'nosniff');

          const getRes = await route.GET(
            new NextRequest(`${BASE_URL}/${PHONE_PRODUCT.slug}`),
            makeContext(PHONE_PRODUCT.slug)
          );
          assert.equal(getRes.status, 200);
          assert.equal(getRes.headers.get('x-content-type-options'), 'nosniff');
          assert.equal(
            getRes.headers.get('cache-control'),
            PUBLIC_CACHE_CONTROL
          );
          const rawText = await getRes.text();
          assert.equal(HAS_LONE_SURROGATE_RE.test(rawText), false);
          const body = JSON.parse(rawText) as {
            ok: boolean;
            data: {
              product: { slug: string; rating_score_5: number | null };
            };
          };
          assert.equal(body.ok, true);
          assert.equal(body.data.product.slug, PHONE_PRODUCT.slug);
          assert.ok((body.data.product.rating_score_5 ?? 0) <= 5);
        }
      );
    });

    it('emits Cache-Control: no-store and X-Content-Type-Options: nosniff on 400 invalid slug and 404 NOT_FOUND', async () => {
      await withStubbedProductsSlugRoute(
        {
          serverRate: {
            getCachedMasterProductBySlug: async () => null,
          },
        },
        async (route) => {
          const badSlugRes = await route.GET(
            new NextRequest(`${BASE_URL}/INVALID%20SLUG!`),
            makeContext('INVALID SLUG!')
          );
          assertErrorResponseInvariants(badSlugRes, 400, 'invalid slug');
          assert.deepEqual(await badSlugRes.json(), {
            ok: false,
            error: 'Invalid product slug',
          });

          const notFoundRes = await route.GET(
            new NextRequest(`${BASE_URL}/missing-wave174`),
            makeContext('missing-wave174')
          );
          assertErrorResponseInvariants(notFoundRes, 404, 'not found');
          assert.deepEqual(await notFoundRes.json(), {
            ok: false,
            error: 'Product not found',
            code: 'NOT_FOUND',
          });
        }
      );
    });
  });

  describe('2. Upstream RateDataUnavailableError outage handling (HTTP 503)', () => {
    const outageReadCases: Array<{
      name: string;
      stubs: ProductsSlugRouteStubs;
    }> = [
      {
        name: 'resolveApiItemContext',
        stubs: {
          itemApi: {
            resolveApiItemContext: async () => {
              throw new RateDataUnavailableError('items', {
                message: 'PGRST002 schema cache unavailable',
              });
            },
          },
        },
      },
      {
        name: 'buildApiItemFields',
        stubs: {
          itemApi: {
            resolveApiItemContext: async () => ({
              item: { id: 'item-1', slug: PHONE_PRODUCT.slug },
              selected: { slug: PHONE_PRODUCT.slug },
            }),
            buildApiItemFields: async () => {
              throw new RateDataUnavailableError('item_fields', {
                message: 'upstream timeout',
              });
            },
          },
        },
      },
      {
        name: 'getCachedMasterProductBySlug',
        stubs: {
          serverRate: {
            getCachedMasterProductBySlug: async () => {
              throw new RateDataUnavailableError('master_products', {
                message: 'relation "rate.master_products" unavailable',
              });
            },
          },
        },
      },
      {
        name: 'getCachedMasterProductOffers',
        stubs: {
          serverRate: {
            getCachedMasterProductOffers: async () => {
              throw new RateDataUnavailableError('offers', {
                message: 'HTTP 503',
              });
            },
          },
        },
      },
      {
        name: 'getCachedMasterProductReviews',
        stubs: {
          serverRate: {
            getCachedMasterProductReviews: async () => {
              throw new RateDataUnavailableError('reviews', {
                message: 'HTTP 503',
              });
            },
          },
        },
      },
      {
        name: 'getCachedMasterProductExpertCitations',
        stubs: {
          serverRate: {
            getCachedMasterProductExpertCitations: async () => {
              throw new RateDataUnavailableError('expert_citations', {
                message: 'HTTP 503',
              });
            },
          },
        },
      },
      {
        name: 'getCachedMasterProductReviewSummary',
        stubs: {
          serverRate: {
            getCachedMasterProductReviewSummary: async () => {
              throw new RateDataUnavailableError('review_summary', {
                message: 'HTTP 503',
              });
            },
          },
        },
      },
      {
        name: 'getCachedMasterProductPriceHistory',
        stubs: {
          serverRate: {
            getCachedMasterProductPriceHistory: async () => {
              throw new RateDataUnavailableError('price_history', {
                message: 'HTTP 503',
              });
            },
          },
        },
      },
      {
        name: 'cross-realm plain RateDataUnavailableError object',
        stubs: {
          serverRate: {
            getCachedMasterProductBySlug: async () => {
              throw {
                name: 'RateDataUnavailableError',
                message: 'PGRST002 cross-realm',
              };
            },
          },
        },
      },
    ];

    for (const testCase of outageReadCases) {
      it(`maps ${testCase.name} RateDataUnavailableError to 503 SERVICE_UNAVAILABLE`, async () => {
        await withStubbedProductsSlugRoute(testCase.stubs, async (route) => {
          const res = await route.GET(
            new NextRequest(`${BASE_URL}/${PHONE_PRODUCT.slug}`),
            makeContext(PHONE_PRODUCT.slug)
          );
          assertErrorResponseInvariants(res, 503, testCase.name);
          const body = (await res.json()) as {
            ok: boolean;
            code: string;
            error: string;
          };
          assert.equal(body.ok, false);
          assert.equal(body.code, 'SERVICE_UNAVAILABLE');
          assert.equal(body.error, 'Product detail is temporarily unavailable');
          assert.equal(/PGRST|relation|schema/i.test(body.error), false);
        });
      });
    }

    it('keeps non-outage errors at 500 with no-store/nosniff and survives a throwing isRateDataUnavailableError guard', async () => {
      await withStubbedProductsSlugRoute(
        {
          serverRate: {
            getCachedMasterProductBySlug: async () => {
              throw new Error('PGRST999 internal syntax error');
            },
          },
        },
        async (route) => {
          const res = await route.GET(
            new NextRequest(`${BASE_URL}/${PHONE_PRODUCT.slug}`),
            makeContext(PHONE_PRODUCT.slug)
          );
          assertErrorResponseInvariants(res, 500, 'generic 500');
          const body = (await res.json()) as { ok: boolean; error: string };
          assert.equal(body.ok, false);
          assert.equal(body.error, 'Failed to fetch product detail');
        }
      );

      await withStubbedProductsSlugRoute(
        {
          serverRate: {
            getCachedMasterProductBySlug: async () => {
              throw new RateDataUnavailableError('db', { message: 'boom' });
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
            new NextRequest(`${BASE_URL}/${PHONE_PRODUCT.slug}`),
            makeContext(PHONE_PRODUCT.slug)
          );
          assertErrorResponseInvariants(res, 500, 'throwing outage guard');
          const body = (await res.json()) as { ok: boolean; error: string };
          assert.equal(body.ok, false);
          assert.equal(body.error, 'Failed to fetch product detail');
        }
      );
    });
  });

  describe('3. Hardened safeGetSearchParams URL bounds, relative paths, and prototype isolation', () => {
    it('resolves relative /api/... request.url with https://rate.vn base and forwards v and locale', async () => {
      let seenVariant: string | null = null;
      await withStubbedProductsSlugRoute(
        {
          itemApi: {
            resolveApiItemContext: async (
              _slug: string,
              variantParam: string | null
            ) => {
              seenVariant = variantParam;
              return null;
            },
          },
        },
        async (route) => {
          const req = {
            url: `/api/v1/rate/products/${PHONE_PRODUCT.slug}?locale=en&v=256gb`,
          } as unknown as NextRequest;
          const res = await route.GET(req, makeContext(PHONE_PRODUCT.slug));
          assert.equal(res.status, 200);
          assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
          assert.equal(seenVariant, '256gb');
          const body = (await res.json()) as {
            ok: boolean;
            data: { product: { display_name: string } };
          };
          assert.equal(body.ok, true);
          assert.equal(typeof body.data.product.display_name, 'string');
        }
      );
    });

    it('accepts exact 64 query params and 8192-char request.url, and rejects 65 params or 8193-char URL with 400 INVALID_QUERY', async () => {
      await withStubbedProductsSlugRoute({}, async (route) => {
        const params64 = Array.from({ length: 64 }, (_, i) => `k${i}=1`).join(
          '&'
        );
        const res64 = await route.GET(
          new NextRequest(`${BASE_URL}/${PHONE_PRODUCT.slug}?${params64}`),
          makeContext(PHONE_PRODUCT.slug)
        );
        assert.equal(res64.status, 200);

        const params65 = Array.from({ length: 65 }, (_, i) => `k${i}=1`).join(
          '&'
        );
        const res65Next = await route.GET(
          new NextRequest(`${BASE_URL}/${PHONE_PRODUCT.slug}?${params65}`),
          makeContext(PHONE_PRODUCT.slug)
        );
        assertErrorResponseInvariants(
          res65Next,
          400,
          '65 query params on NextRequest'
        );
        assert.deepEqual(await res65Next.json(), {
          ok: false,
          error: 'Invalid request query',
          code: 'INVALID_QUERY',
        });

        const res65Url = await route.GET(
          {
            url: `${BASE_URL}/${PHONE_PRODUCT.slug}?${params65}`,
          } as unknown as NextRequest,
          makeContext(PHONE_PRODUCT.slug)
        );
        assertErrorResponseInvariants(
          res65Url,
          400,
          '65 query params on request.url'
        );
        assert.equal(
          ((await res65Url.json()) as { code: string }).code,
          'INVALID_QUERY'
        );

        const prefix = `${BASE_URL}/${PHONE_PRODUCT.slug}?p=`;
        const exactUrl = prefix + 'a'.repeat(8192 - prefix.length);
        assert.equal(exactUrl.length, 8192);
        const res8192 = await route.GET(
          { url: exactUrl } as unknown as NextRequest,
          makeContext(PHONE_PRODUCT.slug)
        );
        assert.equal(res8192.status, 200);

        const overUrl = exactUrl + 'a';
        assert.equal(overUrl.length, 8193);
        const res8193 = await route.GET(
          { url: overUrl } as unknown as NextRequest,
          makeContext(PHONE_PRODUCT.slug)
        );
        assertErrorResponseInvariants(res8193, 400, '8193-char request.url');
        assert.equal(
          ((await res8193.json()) as { code: string }).code,
          'INVALID_QUERY'
        );

        const res8193NextUrl = await route.GET(
          {
            nextUrl: {
              href: overUrl,
              searchParams: new URLSearchParams('v=256gb'),
            },
          } as unknown as NextRequest,
          makeContext(PHONE_PRODUCT.slug)
        );
        assertErrorResponseInvariants(
          res8193NextUrl,
          400,
          '8193-char nextUrl.href'
        );
        assert.equal(
          ((await res8193NextUrl.json()) as { code: string }).code,
          'INVALID_QUERY'
        );
      });
    });

    it('rejects protocol-relative, malformed, non-HTTP, control-char, and lone-surrogate URLs with 400 INVALID_QUERY', async () => {
      const badUrls: Array<[string, string]> = [
        ['protocol-relative //', '//evil.example/api/v1/rate/products/x'],
        ['backslash protocol-relative /\\', '/\\evil.example/products/x'],
        ['malformed bare string', 'not-a-valid-url'],
        ['whitespace only', '   '],
        ['javascript scheme', 'javascript:alert(1)'],
        [
          'control char CR/LF',
          `${BASE_URL}/${PHONE_PRODUCT.slug}?v=256gb\r\nX-Inject: 1`,
        ],
        ['NUL byte', `${BASE_URL}/${PHONE_PRODUCT.slug}?v=256gb\u0000`],
        [
          'lone high surrogate',
          `${BASE_URL}/${PHONE_PRODUCT.slug}?locale=en\uD800`,
        ],
        [
          'lone low surrogate',
          `${BASE_URL}/${PHONE_PRODUCT.slug}?locale=en\uDC00`,
        ],
      ];

      await withStubbedProductsSlugRoute({}, async (route) => {
        for (const [label, badUrl] of badUrls) {
          const res = await route.GET(
            { url: badUrl } as unknown as NextRequest,
            makeContext(PHONE_PRODUCT.slug)
          );
          assertErrorResponseInvariants(res, 400, label);
          const body = (await res.json()) as {
            ok: boolean;
            code: string;
            error: string;
          };
          assert.equal(body.ok, false);
          assert.equal(body.code, 'INVALID_QUERY');
        }
      });
    });

    it('ignores polluted Object.prototype properties on request and nextUrl and survives revoked Proxy request', async () => {
      let seenVariant: string | null = 'unset';
      await withStubbedProductsSlugRoute(
        {
          itemApi: {
            resolveApiItemContext: async (
              _slug: string,
              variantParam: string | null
            ) => {
              seenVariant = variantParam;
              return null;
            },
          },
        },
        async (route) => {
          await withPollutedObjectProto(
            {
              nextUrl: {
                value: {
                  href: '//evil.example/polluted',
                  searchParams: new URLSearchParams('v=polluted&locale=en'),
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
                value: new URLSearchParams('v=polluted-sp&locale=en'),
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
            },
            async () => {
              // Empty request object ignores Object.prototype.nextUrl and Object.prototype.url
              const emptyReqRes = await route.GET(
                {} as unknown as NextRequest,
                makeContext(PHONE_PRODUCT.slug)
              );
              assert.equal(emptyReqRes.status, 200);
              assert.equal(seenVariant, null);

              // Request with own nextUrl: {} ignores Object.prototype.searchParams and Object.prototype.href
              const emptyNextUrlRes = await route.GET(
                {
                  nextUrl: {},
                  url: `/api/v1/rate/products/${PHONE_PRODUCT.slug}?v=512gb`,
                } as unknown as NextRequest,
                makeContext(PHONE_PRODUCT.slug)
              );
              assert.equal(emptyNextUrlRes.status, 200);
              assert.equal(seenVariant, '512gb');
            }
          );

          // Revoked Proxy request degrades safely to empty params and 200
          const revokedReq = makeRevokedProxy(
            new NextRequest(`${BASE_URL}/${PHONE_PRODUCT.slug}`)
          );
          const revokedRes = await route.GET(
            revokedReq,
            makeContext(PHONE_PRODUCT.slug)
          );
          assert.equal(revokedRes.status, 200);
          assert.equal(
            revokedRes.headers.get('x-content-type-options'),
            'nosniff'
          );
        }
      );
    });
  });

  describe('4. Per-item isolation for offers, unknown_variant_offers, and expert_citations', () => {
    it('skips a single offer with a throwing getter without crashing GET to 500', async () => {
      const throwingOffer = {
        id: 'bad-offer-getter',
        platform: 'shopee',
        price_current: 19_000_000,
      };
      Object.defineProperty(throwingOffer, 'merchant', {
        enumerable: true,
        configurable: true,
        get() {
          throw new Error('merchant getter boom');
        },
      });

      await withStubbedProductsSlugRoute(
        {
          serverRate: {
            getCachedMasterProductOffers: async () => [
              OFFER_GOOD,
              throwingOffer,
              OFFER_GOOD_SECOND,
            ],
          },
        },
        async (route) => {
          const res = await route.GET(
            new NextRequest(`${BASE_URL}/${PHONE_PRODUCT.slug}`),
            makeContext(PHONE_PRODUCT.slug)
          );
          assert.equal(res.status, 200);
          assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
          const body = (await res.json()) as {
            ok: boolean;
            data: {
              offers: Array<{
                id: string;
                merchant: { review_risk_score: number | null };
              }>;
            };
          };
          assert.equal(body.ok, true);
          assert.deepEqual(
            body.data.offers.map((o) => o.id),
            [OFFER_GOOD.id, OFFER_GOOD_SECOND.id]
          );
          assert.equal(body.data.offers[0]?.merchant.review_risk_score, null);
          assert.equal(body.data.offers[1]?.merchant.review_risk_score, 18);
        }
      );
    });

    it('isolates per-offer withPublicOfferReviewRisk failures for both offers and unknown_variant_offers', async () => {
      const realApiHandler =
        require('@/server/rate/api-handler') as typeof import('@/server/rate/api-handler');
      const poisonOffer = {
        ...OFFER_GOOD,
        id: 'poison-offer-id',
      } as unknown as MerchantOffer;
      const poisonUnknownOffer = {
        ...OFFER_GOOD,
        id: 'poison-unknown-offer-id',
      } as unknown as MerchantOffer;
      const throwingUnknownOffer = {
        id: 'throwing-unknown-offer-getter',
        platform: 'tiki',
      };
      Object.defineProperty(throwingUnknownOffer, 'price_current', {
        enumerable: true,
        configurable: true,
        get() {
          throw new Error('unknown offer price getter boom');
        },
      });

      await withStubbedProductsSlugRoute(
        {
          serverRate: {
            getCachedMasterProductOffers: async () => [
              OFFER_GOOD,
              poisonOffer,
              OFFER_GOOD_SECOND,
            ],
          },
          itemApi: {
            resolveApiItemContext: async () => ({
              item: { id: 'item-wave174', slug: 'iphone-16' },
              selected: { slug: PHONE_PRODUCT.slug },
            }),
            buildApiItemFields: async () => ({
              item: {
                id: 'item-wave174',
                slug: 'iphone-16',
                name: 'iPhone 16',
              },
              variants: [],
              selected_variant: PHONE_PRODUCT.slug,
              unknown_variant_offers: [
                OFFER_GOOD,
                poisonUnknownOffer,
                throwingUnknownOffer,
                OFFER_GOOD_SECOND,
              ],
            }),
          },
          apiHandler: {
            withPublicOfferReviewRisk: <T extends { id?: string }>(
              offer: T
            ) => {
              if (
                offer.id === 'poison-offer-id' ||
                offer.id === 'poison-unknown-offer-id'
              ) {
                throw new Error('withPublicOfferReviewRisk boom');
              }
              return realApiHandler.withPublicOfferReviewRisk(offer as never);
            },
          },
        },
        async (route) => {
          const res = await route.GET(
            new NextRequest(`${BASE_URL}/${PHONE_PRODUCT.slug}`),
            makeContext(PHONE_PRODUCT.slug)
          );
          assert.equal(res.status, 200);
          assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
          const body = (await res.json()) as {
            ok: boolean;
            data: {
              offers: Array<{ id: string }>;
              unknown_variant_offers: Array<{ id: string }>;
            };
          };
          assert.equal(body.ok, true);
          assert.deepEqual(
            body.data.offers.map((o) => o.id),
            [OFFER_GOOD.id, OFFER_GOOD_SECOND.id]
          );
          assert.deepEqual(
            body.data.unknown_variant_offers.map((o) => o.id),
            [OFFER_GOOD.id, OFFER_GOOD_SECOND.id]
          );
        }
      );
    });

    it('skips a single malformed or throwing-getter expert citation without failing the response', async () => {
      const realExpertCitations =
        require('@/lib/expert-citations') as typeof import('@/lib/expert-citations');
      const throwingCitation = {
        id: 'bad-citation-getter',
        sourceSlug: 'bad',
      };
      Object.defineProperty(throwingCitation, 'sourceName', {
        enumerable: true,
        configurable: true,
        get() {
          throw new Error('citation getter boom');
        },
      });
      const poisonCitation = {
        ...CITATION_GOOD,
        id: 'poison-citation-id',
      };

      await withStubbedProductsSlugRoute(
        {
          serverRate: {
            getCachedMasterProductExpertCitations: async () => [
              CITATION_GOOD,
              throwingCitation,
              poisonCitation,
            ],
          },
          expertCitations: {
            toApiExpertCitation: (citation: { id?: string }) => {
              if (citation.id === 'poison-citation-id') {
                throw new Error('toApiExpertCitation boom');
              }
              return realExpertCitations.toApiExpertCitation(citation as never);
            },
          },
        },
        async (route) => {
          const res = await route.GET(
            new NextRequest(`${BASE_URL}/${PHONE_PRODUCT.slug}`),
            makeContext(PHONE_PRODUCT.slug)
          );
          assert.equal(res.status, 200);
          assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
          const body = (await res.json()) as {
            ok: boolean;
            data: {
              expert_citations: Array<{ id: string; source_slug: string }>;
            };
          };
          assert.equal(body.ok, true);
          assert.equal(body.data.expert_citations.length, 1);
          assert.equal(body.data.expert_citations[0]?.id, CITATION_GOOD.id);
          assert.equal(body.data.expert_citations[0]?.source_slug, 'gsmarena');
        }
      );
    });
  });
});
