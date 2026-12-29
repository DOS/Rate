import assert from 'node:assert/strict';
import Module from 'node:module';
import { describe, it } from 'node:test';
import { NextRequest, NextResponse } from 'next/server';
import { RateDataUnavailableError, type MasterProduct } from '@/lib/rate-api';
import {
  DATA_FRESHNESS_HEADER,
  DATA_FRESHNESS_UNKNOWN,
} from '@/server/rate/agent-telemetry';
import * as productsRoute from '../products/route';

const BASE_URL = 'https://rate.vn/api/v1/rate/products';
const PUBLIC_CACHE_CONTROL = 'public, s-maxage=60, stale-while-revalidate=300';
const HAS_LONE_SURROGATE_RE =
  /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

const PHONE_1 = {
  id: '11111111-1111-4111-8111-111111115702',
  slug: 'iphone-16-wave173',
  name: 'iPhone 16 Wave173',
  brand: 'Apple',
  model: 'iPhone 16',
  status: 'published',
  entity_type: 'product',
  rating_score: 4.6,
  user_rating_weighted: 4.6,
  average_rating: 4.6,
  total_reviews: 25,
  min_price: 21_990_000,
  max_price: 24_990_000,
  merchant_count: 2,
  ram_gb: 8,
  storage_gb: 256,
  battery_mah: 3561,
  screen_size_inch: 6.1,
  has_5g: true,
  has_nfc: true,
  updated_at: '2026-12-27T10:00:00.000Z',
  specifications: {
    category_slug: 'smartphones',
    custom_fields: {},
  },
  key_specs: {},
} as unknown as MasterProduct;

const OFFER_1 = {
  id: '22222222-2222-4222-8222-222222225702',
  cluster_id: PHONE_1.id,
  master_product_id: PHONE_1.id,
  merchant_name: 'Shopee Mall',
  platform: 'shopee',
  price: 21_990_000,
  original_price: 24_990_000,
  in_stock: true,
  availability: 'in_stock',
  url: 'https://shopee.vn/iphone-16-wave173',
  observed_at: '2026-12-27T11:00:00.000Z',
  updated_at: '2026-12-27T11:00:00.000Z',
};

const ITEM_1 = {
  id: '33333333-3333-4333-8333-333333335702',
  slug: 'iphone-16-item-wave173',
  name: 'iPhone 16 Item Wave173',
  brand: 'Apple',
  category_slug: 'smartphones',
  updated_at: '2026-12-27T10:45:00.000Z',
};

let ipCounter = 10;
function nextIpHeader(): Record<string, string> {
  ipCounter += 1;
  return {
    'x-forwarded-for': `198.51.100.${(ipCounter % 200) + 10}`,
    'user-agent': 'ChatGPT-User/1.0',
  };
}

function makeProductsRequest(
  query = 'category=smartphones&limit=5',
  headers?: Record<string, string>
): NextRequest {
  const suffix = query ? `?${query}` : '';
  return new NextRequest(`${BASE_URL}${suffix}`, {
    headers: {
      ...nextIpHeader(),
      ...headers,
    },
  });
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
    res.headers.get(DATA_FRESHNESS_HEADER),
    DATA_FRESHNESS_UNKNOWN,
    `${label}: expected ${DATA_FRESHNESS_HEADER}: ${DATA_FRESHNESS_UNKNOWN}`
  );
  assert.equal(
    res.headers.get('access-control-allow-origin'),
    '*',
    `${label}: expected Access-Control-Allow-Origin: *`
  );
  assert.equal(
    res.headers.get('ratelimit-policy'),
    '120;w=60',
    `${label}: expected RateLimit-Policy: 120;w=60`
  );
}

interface ProductsRouteStubs {
  serverRate?: Record<string, unknown>;
  itemApi?: Record<string, unknown>;
  apiHandler?: Record<string, unknown>;
  agentTelemetry?: Record<string, unknown>;
  isrGuards?: Record<string, unknown>;
  nextServer?: Record<string, unknown>;
}

async function withStubbedProductsRoute(
  stubs: ProductsRouteStubs,
  fn: (route: typeof productsRoute) => Promise<void>
): Promise<void> {
  const routePath = require.resolve('../products/route');
  const realServerRate = require('@/server/rate') as Record<string, unknown>;
  const realItemApi = require('@/server/rate/item-api') as Record<
    string,
    unknown
  >;
  const realApiHandler = require('@/server/rate/api-handler') as Record<
    string,
    unknown
  >;
  const realAgentTelemetry = require('@/server/rate/agent-telemetry') as Record<
    string,
    unknown
  >;
  const realIsrGuards = require('@/lib/isr-guards') as Record<string, unknown>;
  const realNextServer = require('next/server') as Record<string, unknown>;

  const defaultServerRate = {
    getMasterProducts: async () => [PHONE_1],
    getMasterProductOffersBatch: async () => new Map([[PHONE_1.id, [OFFER_1]]]),
    getCachedVariantCategoryDirectoryFacets: async () => ({
      totalCount: 1,
      brands: [{ name: 'Apple', count: 1 }],
    }),
  };
  const defaultItemApi = {
    listApiItems: async () => null,
  };
  const defaultApiHandler = {
    resolveCatalogLocationSectorItemIds: async () => undefined,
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
    if (req === '@/server/rate/api-handler') {
      return {
        ...realApiHandler,
        ...defaultApiHandler,
        ...stubs.apiHandler,
      };
    }
    if (req === '@/server/rate/agent-telemetry' && stubs.agentTelemetry) {
      return { ...realAgentTelemetry, ...stubs.agentTelemetry };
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
    const isolated = require(routePath) as typeof productsRoute;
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

describe('Wave 173: /api/v1/rate/products 503 outages, URL bounds, nosniff, and telemetry isolation (DOS/Rate#5702)', () => {
  it('preserves pre-existing exports without adding new non-route named exports', () => {
    assert.deepEqual(Object.keys(productsRoute).sort(), [
      'GET',
      'OPTIONS',
      'SCOPED_ALL_MAX_OFFSET',
      'parseBooleanFlag',
    ]);
  });

  describe('1. X-Content-Type-Options: nosniff and Cache-Control across OPTIONS, 200, 400, 429, 500, and 503', () => {
    it('enforces nosniff on OPTIONS 204 without Cache-Control, even if headers.set throws', async () => {
      const res = await productsRoute.OPTIONS();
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

      await withStubbedProductsRoute(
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

    it('preserves 200 variant and group=item shapes, cache TTLs, freshness, and nosniff', async () => {
      await withStubbedProductsRoute(
        {
          itemApi: {
            listApiItems: async () => [ITEM_1],
          },
        },
        async (route) => {
          const variantRes = await route.GET(
            makeProductsRequest('category=smartphones&limit=5&locale=en')
          );
          assert.equal(variantRes.status, 200);
          assert.equal(
            variantRes.headers.get('cache-control'),
            PUBLIC_CACHE_CONTROL
          );
          assert.equal(
            variantRes.headers.get('x-content-type-options'),
            'nosniff'
          );
          assert.equal(
            variantRes.headers.get(DATA_FRESHNESS_HEADER),
            '2026-12-27T11:00:00.000Z'
          );
          assert.equal(
            variantRes.headers.get('access-control-allow-origin'),
            '*'
          );
          assert.equal(variantRes.headers.get('ratelimit-limit'), '120');
          assert.equal(variantRes.headers.get('ratelimit-policy'), '120;w=60');
          const rawText = await variantRes.text();
          assert.equal(HAS_LONE_SURROGATE_RE.test(rawText), false);
          const body = JSON.parse(rawText) as {
            ok: boolean;
            category: string;
            count: number;
            offset: number;
            data: Array<{
              slug: string;
              display_name: string;
              rating_score_5: number | null;
            }>;
          };
          assert.equal(body.ok, true);
          assert.equal(body.category, 'smartphones');
          assert.equal(body.count, 1);
          assert.equal(body.offset, 0);
          assert.equal(body.data[0]?.slug, PHONE_1.slug);
          assert.ok((body.data[0]?.rating_score_5 ?? 0) <= 5);

          const itemRes = await route.GET(
            makeProductsRequest('category=smartphones&group=item&locale=en')
          );
          assert.equal(itemRes.status, 200);
          assert.equal(
            itemRes.headers.get('cache-control'),
            PUBLIC_CACHE_CONTROL
          );
          assert.equal(
            itemRes.headers.get('x-content-type-options'),
            'nosniff'
          );
          assert.equal(
            itemRes.headers.get(DATA_FRESHNESS_HEADER),
            '2026-12-27T10:45:00.000Z'
          );
          assert.equal(itemRes.headers.get('ratelimit-limit'), '120');
          assert.equal(itemRes.headers.get('ratelimit-policy'), '120;w=60');
          const itemBody = (await itemRes.json()) as {
            ok: boolean;
            group: string;
            count: number;
          };
          assert.equal(itemBody.ok, true);
          assert.equal(itemBody.group, 'item');
          assert.equal(itemBody.count, 1);
        }
      );
    });

    it('enforces nosniff, no-store, and freshness unknown on 400 and 429 responses', async () => {
      await withStubbedProductsRoute({}, async (route) => {
        const res400 = await route.GET(
          makeProductsRequest('category=not-a-real-category')
        );
        assertErrorResponseInvariants(res400, 400, 'invalid category 400');
        const body400 = (await res400.json()) as { ok: boolean; error: string };
        assert.equal(body400.ok, false);
      });

      await withStubbedProductsRoute(
        {
          apiHandler: {
            productsCatalogRateLimiter: {
              check: () => ({
                allowed: false,
                limit: 120,
                remaining: 0,
                resetSeconds: 45,
              }),
            },
          },
        },
        async (route) => {
          const res429 = await route.GET(makeProductsRequest());
          assertErrorResponseInvariants(res429, 429, 'rate limit 429');
          assert.equal(res429.headers.get('retry-after'), '45');
          assert.equal(res429.headers.get('ratelimit-policy'), '120;w=60');
          assert.match(
            res429.headers.get('access-control-expose-headers') ?? '',
            /RateLimit-Policy/
          );
          assert.match(
            res429.headers.get('access-control-expose-headers') ?? '',
            /X-Rate-Data-Freshness/
          );
          const body429 = (await res429.json()) as {
            ok: boolean;
            code: string;
          };
          assert.equal(body429.ok, false);
          assert.equal(body429.code, 'RATE_LIMIT_EXCEEDED');
        }
      );
    });
  });

  describe('2. Upstream RateDataUnavailableError -> 503 SERVICE_UNAVAILABLE across all query surfaces', () => {
    const outageError = () =>
      new RateDataUnavailableError('products catalog', {
        message: 'PGRST002: schema cache unavailable',
      });

    it('returns 503 SERVICE_UNAVAILABLE when catalog query throws RateDataUnavailableError', async () => {
      const recorded: Array<Record<string, unknown>> = [];
      await withStubbedProductsRoute(
        {
          serverRate: {
            getMasterProducts: async () => {
              throw outageError();
            },
          },
          agentTelemetry: {
            recordPublicApiCallMetric: (metric: Record<string, unknown>) => {
              recorded.push(metric);
            },
          },
        },
        async (route) => {
          const res = await route.GET(makeProductsRequest());
          assertErrorResponseInvariants(res, 503, 'catalog outage 503');
          assert.ok(res.headers.get('ratelimit-limit'));
          const body = (await res.json()) as {
            ok: boolean;
            error: string;
            code: string;
          };
          assert.deepEqual(body, {
            ok: false,
            error: 'Products catalog is temporarily unavailable',
            code: 'SERVICE_UNAVAILABLE',
          });
          assert.equal(body.error.includes('PGRST002'), false);
          assert.equal(recorded.length, 1);
          assert.equal(recorded[0]?.endpoint, '/api/v1/rate/products');
          assert.equal(recorded[0]?.outcome, 'error');
        }
      );
    });

    it('returns 503 SERVICE_UNAVAILABLE when facets, location, item-group, or offers queries throw RateDataUnavailableError', async () => {
      // Facets outage
      await withStubbedProductsRoute(
        {
          serverRate: {
            getCachedVariantCategoryDirectoryFacets: async () => {
              throw outageError();
            },
          },
        },
        async (route) => {
          const res = await route.GET(
            makeProductsRequest('category=smartphones&facets=1')
          );
          assertErrorResponseInvariants(res, 503, 'facets outage 503');
          const body = (await res.json()) as { code: string };
          assert.equal(body.code, 'SERVICE_UNAVAILABLE');
        }
      );

      // Location/sector query outage
      await withStubbedProductsRoute(
        {
          apiHandler: {
            resolveCatalogLocationSectorItemIds: async () => {
              throw outageError();
            },
          },
        },
        async (route) => {
          const res = await route.GET(makeProductsRequest());
          assertErrorResponseInvariants(res, 503, 'location outage 503');
          const body = (await res.json()) as { code: string };
          assert.equal(body.code, 'SERVICE_UNAVAILABLE');
        }
      );

      // Item-group query outage
      await withStubbedProductsRoute(
        {
          itemApi: {
            listApiItems: async () => {
              throw {
                name: 'RateDataUnavailableError',
                message: 'Supabase unavailable',
              };
            },
          },
        },
        async (route) => {
          const res = await route.GET(
            makeProductsRequest('category=smartphones&group=item')
          );
          assertErrorResponseInvariants(res, 503, 'item-group outage 503');
          const body = (await res.json()) as { code: string };
          assert.equal(body.code, 'SERVICE_UNAVAILABLE');
        }
      );

      // Offers batch query outage
      await withStubbedProductsRoute(
        {
          serverRate: {
            getMasterProductOffersBatch: async () => {
              throw outageError();
            },
          },
        },
        async (route) => {
          const res = await route.GET(makeProductsRequest());
          assertErrorResponseInvariants(res, 503, 'offers outage 503');
          const body = (await res.json()) as { code: string };
          assert.equal(body.code, 'SERVICE_UNAVAILABLE');
        }
      );
    });

    it('falls back to sanitized 500 no-store with nosniff on generic errors or when isRateDataUnavailableError throws', async () => {
      await withStubbedProductsRoute(
        {
          serverRate: {
            getMasterProducts: async () => {
              throw new Error('sensitive relation "rate.master_products" boom');
            },
          },
        },
        async (route) => {
          const res = await route.GET(makeProductsRequest());
          assertErrorResponseInvariants(res, 500, 'generic error 500');
          const body = (await res.json()) as { ok: boolean; error: string };
          assert.deepEqual(body, {
            ok: false,
            error: 'Failed to fetch products catalog',
          });
        }
      );

      await withStubbedProductsRoute(
        {
          serverRate: {
            getMasterProducts: async () => {
              throw outageError();
            },
          },
          isrGuards: {
            isRateDataUnavailableError: () => {
              throw new Error('guard exploded');
            },
          },
        },
        async (route) => {
          const res = await route.GET(makeProductsRequest());
          assertErrorResponseInvariants(
            res,
            500,
            'throwing isRateDataUnavailableError'
          );
          const body = (await res.json()) as { ok: boolean; error: string };
          assert.deepEqual(body, {
            ok: false,
            error: 'Failed to fetch products catalog',
          });
        }
      );
    });
  });

  describe('3. Bounded URL parsing and relative request.url support in safeGetSearchParams', () => {
    it('parses relative request.url cleanly when nextUrl is absent or throws', async () => {
      const seenParams: Array<Record<string, unknown>> = [];
      await withStubbedProductsRoute(
        {
          serverRate: {
            getMasterProducts: async (params: Record<string, unknown>) => {
              seenParams.push(params);
              return [PHONE_1];
            },
          },
        },
        async (route) => {
          const relRes = await route.GET({
            url: '/api/v1/rate/products?category=laptops&limit=7&offset=2&q=macbook',
            headers: new Headers(nextIpHeader()),
          } as unknown as NextRequest);
          assert.equal(relRes.status, 200);
          assert.equal(relRes.headers.get('x-content-type-options'), 'nosniff');

          const fallbackRes = await route.GET({
            get nextUrl() {
              throw new Error('nextUrl getter failed');
            },
            url: '/api/v1/rate/products?category=tablets&limit=4',
            headers: new Headers(nextIpHeader()),
          } as unknown as NextRequest);
          assert.equal(fallbackRes.status, 200);
          assert.equal(
            fallbackRes.headers.get('x-content-type-options'),
            'nosniff'
          );
        }
      );

      assert.equal(seenParams.length, 2);
      assert.equal(seenParams[0]?.categorySlug, 'laptops');
      assert.equal(seenParams[0]?.limit, 7);
      assert.equal(seenParams[0]?.offset, 2);
      assert.equal(seenParams[0]?.search, 'macbook');
      assert.equal(seenParams[1]?.categorySlug, 'tablets');
      assert.equal(seenParams[1]?.limit, 4);
    });

    it('rejects oversized (> 8192), > 64-param, protocol-relative, and malformed URLs with 400 INVALID_QUERY without querying catalog', async () => {
      const seenParams: Array<Record<string, unknown>> = [];
      const assertInvalidQuery400 = async (res: Response, label: string) => {
        assertErrorResponseInvariants(res, 400, label);
        assert.ok(
          res.headers.get('ratelimit-limit'),
          `${label}: expected live RateLimit-Limit header`
        );
        const body = (await res.json()) as {
          ok: boolean;
          error: string;
          code: string;
        };
        assert.deepEqual(
          body,
          {
            ok: false,
            error: 'Invalid request URL or query parameters',
            code: 'INVALID_QUERY',
          },
          `${label}: unexpected error body`
        );
      };

      const makeParamQuery = (totalParams: number, category: string) => {
        const parts = [`category=${category}`];
        for (let i = 1; i < totalParams; i += 1) {
          parts.push(`p${i}=${i}`);
        }
        return parts.join('&');
      };

      await withStubbedProductsRoute(
        {
          serverRate: {
            getMasterProducts: async (params: Record<string, unknown>) => {
              seenParams.push(params);
              return [PHONE_1];
            },
          },
        },
        async (route) => {
          const oversized = 'a'.repeat(8_200);

          // Oversized relative request.url
          const oversizedRelRes = await route.GET({
            url: `/api/v1/rate/products?category=laptops&q=${oversized}`,
            headers: new Headers(nextIpHeader()),
          } as unknown as NextRequest);
          await assertInvalidQuery400(
            oversizedRelRes,
            'oversized relative request.url'
          );

          // Oversized NextRequest URL (nextUrl.href > 8192)
          const oversizedNextRes = await route.GET(
            new NextRequest(`${BASE_URL}?category=laptops&q=${oversized}`, {
              headers: nextIpHeader(),
            })
          );
          await assertInvalidQuery400(
            oversizedNextRes,
            'oversized nextUrl.href'
          );

          // Accumulated query param chars > 8192 without nextUrl.href
          const oversizedSearchParams = new URLSearchParams([
            ['category', 'laptops'],
            ['q', 'b'.repeat(8_190)],
          ]);
          const oversizedParamsRes = await route.GET({
            nextUrl: { searchParams: oversizedSearchParams },
            headers: new Headers(nextIpHeader()),
          } as unknown as NextRequest);
          await assertInvalidQuery400(
            oversizedParamsRes,
            'oversized accumulated searchParams'
          );

          // > 64 query params on NextRequest (nextUrl.searchParams)
          const tooManyNextRes = await route.GET(
            new NextRequest(`${BASE_URL}?${makeParamQuery(65, 'laptops')}`, {
              headers: nextIpHeader(),
            })
          );
          await assertInvalidQuery400(
            tooManyNextRes,
            '65 query params via NextRequest'
          );

          // > 64 query params on relative request.url
          const tooManyRelRes = await route.GET({
            url: `/api/v1/rate/products?${makeParamQuery(65, 'laptops')}`,
            headers: new Headers(nextIpHeader()),
          } as unknown as NextRequest);
          await assertInvalidQuery400(
            tooManyRelRes,
            '65 query params via relative request.url'
          );

          // Protocol-relative URL (direct, leading whitespace, and tab-split)
          const protoRelRes = await route.GET({
            url: '//evil.example/api/v1/rate/products?category=laptops',
            headers: new Headers(nextIpHeader()),
          } as unknown as NextRequest);
          await assertInvalidQuery400(protoRelRes, 'protocol-relative URL');

          const paddedProtoRelRes = await route.GET({
            url: ' //evil.example/api/v1/rate/products?category=laptops',
            headers: new Headers(nextIpHeader()),
          } as unknown as NextRequest);
          await assertInvalidQuery400(
            paddedProtoRelRes,
            'leading-whitespace protocol-relative URL'
          );

          const tabSplitProtoRelRes = await route.GET({
            url: '/\t/evil.example/api/v1/rate/products?category=laptops',
            headers: new Headers(nextIpHeader()),
          } as unknown as NextRequest);
          await assertInvalidQuery400(
            tabSplitProtoRelRes,
            'tab-split protocol-relative URL'
          );

          // Syntactically malformed and lone-surrogate-only request.url
          const malformedUrlRes = await route.GET({
            url: 'http://[invalid',
            headers: new Headers(nextIpHeader()),
          } as unknown as NextRequest);
          await assertInvalidQuery400(
            malformedUrlRes,
            'syntactically malformed request.url'
          );

          const loneSurrogateUrlRes = await route.GET({
            url: '\uD800',
            headers: new Headers(nextIpHeader()),
          } as unknown as NextRequest);
          await assertInvalidQuery400(
            loneSurrogateUrlRes,
            'lone-surrogate-only request.url'
          );

          // Zero catalog queries for all rejected invalid_query requests above
          assert.equal(
            seenParams.length,
            0,
            'invalid_query responses must not invoke getMasterProducts'
          );

          // Exactly 64 query params succeed with 200 (both NextRequest and relative request.url)
          const ok64NextRes = await route.GET(
            new NextRequest(`${BASE_URL}?${makeParamQuery(64, 'laptops')}`, {
              headers: nextIpHeader(),
            })
          );
          assert.equal(ok64NextRes.status, 200);
          assert.equal(
            ok64NextRes.headers.get('x-content-type-options'),
            'nosniff'
          );

          const ok64RelRes = await route.GET({
            url: `/api/v1/rate/products?${makeParamQuery(64, 'tablets')}`,
            headers: new Headers(nextIpHeader()),
          } as unknown as NextRequest);
          assert.equal(ok64RelRes.status, 200);
          assert.equal(
            ok64RelRes.headers.get('x-content-type-options'),
            'nosniff'
          );

          // Polluted Object.prototype.nextUrl and searchParams are ignored
          await withPollutedObjectProto(
            {
              nextUrl: {
                value: {
                  searchParams: new URLSearchParams('category=laptops'),
                },
                configurable: true,
                writable: true,
                enumerable: false,
              },
              searchParams: {
                value: new URLSearchParams('category=laptops'),
                configurable: true,
                writable: true,
                enumerable: false,
              },
            },
            async () => {
              const res = await route.GET({
                url: '/api/v1/rate/products?category=tablets&limit=3',
                headers: new Headers(nextIpHeader()),
              } as unknown as NextRequest);
              assert.equal(res.status, 200);

              const nextUrlWithoutSearchParamsRes = await route.GET({
                nextUrl: {},
                url: '/api/v1/rate/products?category=tablets&limit=5',
                headers: new Headers(nextIpHeader()),
              } as unknown as NextRequest);
              assert.equal(nextUrlWithoutSearchParamsRes.status, 200);
            }
          );

          // Null / revoked Proxy / throwing getter requests still fail safely with 200
          const nullRes = await route.GET(null as unknown as NextRequest);
          assert.equal(nullRes.status, 200);
          assert.equal(
            nullRes.headers.get('x-content-type-options'),
            'nosniff'
          );

          const revokedRes = await route.GET(
            makeRevokedProxy({}) as unknown as NextRequest
          );
          assert.equal(revokedRes.status, 200);

          const throwingGettersRes = await route.GET({
            get nextUrl() {
              throw new Error('nextUrl getter exploded');
            },
            get url() {
              throw new Error('url getter exploded');
            },
            headers: new Headers(nextIpHeader()),
          } as unknown as NextRequest);
          assert.equal(throwingGettersRes.status, 200);
        }
      );

      assert.equal(seenParams.length, 7);
      // 64-param requests passed cleanly with their requested categories
      assert.equal(seenParams[0]?.categorySlug, 'laptops');
      assert.equal(seenParams[1]?.categorySlug, 'tablets');
      // Polluted Object.prototype.nextUrl / searchParams did not override relative request.url
      assert.equal(seenParams[2]?.categorySlug, 'tablets');
      assert.equal(seenParams[2]?.limit, 3);
      assert.equal(seenParams[3]?.categorySlug, 'tablets');
      assert.equal(seenParams[3]?.limit, 5);
      // Null, revoked Proxy, and throwing-getter requests fell back safely to default category
      assert.equal(seenParams[4]?.categorySlug, 'smartphones');
      assert.equal(seenParams[5]?.categorySlug, 'smartphones');
      assert.equal(seenParams[6]?.categorySlug, 'smartphones');
    });
  });

  describe('4. Guarded buildRateLimitHeaders, extractRecordsFreshness, and outer GET telemetry/header isolation', () => {
    it('falls back to safe empty headers when buildRateLimitHeaders throws on 200, 400, 503, and 500', async () => {
      await withStubbedProductsRoute(
        {
          apiHandler: {
            buildRateLimitHeaders: () => {
              throw new Error('rate limit header builder exploded');
            },
          },
        },
        async (route) => {
          const okRes = await route.GET(makeProductsRequest());
          assert.equal(okRes.status, 200);
          assert.equal(okRes.headers.get('x-content-type-options'), 'nosniff');

          const badRes = await route.GET(
            makeProductsRequest('category=invalid-cat')
          );
          assertErrorResponseInvariants(
            badRes,
            400,
            '400 with throwing buildRateLimitHeaders'
          );

          const invalidQueryRes = await route.GET({
            url: '//evil.example/api/v1/rate/products?category=laptops',
            headers: new Headers(nextIpHeader()),
          } as unknown as NextRequest);
          assertErrorResponseInvariants(
            invalidQueryRes,
            400,
            '400 INVALID_QUERY with throwing buildRateLimitHeaders'
          );
          const invalidQueryBody = (await invalidQueryRes.json()) as {
            code: string;
          };
          assert.equal(invalidQueryBody.code, 'INVALID_QUERY');
        }
      );

      await withStubbedProductsRoute(
        {
          serverRate: {
            getMasterProducts: async () => {
              throw new RateDataUnavailableError('catalog', {
                message: '503',
              });
            },
          },
          apiHandler: {
            buildRateLimitHeaders: () => {
              throw new Error('rate limit header builder exploded');
            },
          },
        },
        async (route) => {
          const outageRes = await route.GET(makeProductsRequest());
          assertErrorResponseInvariants(
            outageRes,
            503,
            '503 with throwing buildRateLimitHeaders'
          );
          const body = (await outageRes.json()) as { code: string };
          assert.equal(body.code, 'SERVICE_UNAVAILABLE');
        }
      );
    });

    it('falls back to unknown when extractRecordsFreshness throws or returns unsafe header values', async () => {
      await withStubbedProductsRoute(
        {
          agentTelemetry: {
            extractRecordsFreshness: () => {
              throw new Error('freshness exploded');
            },
          },
          itemApi: {
            listApiItems: async () => [ITEM_1],
          },
        },
        async (route) => {
          const res = await route.GET(makeProductsRequest());
          assert.equal(res.status, 200);
          assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
          assert.equal(
            res.headers.get(DATA_FRESHNESS_HEADER),
            DATA_FRESHNESS_UNKNOWN
          );

          const itemRes = await route.GET(
            makeProductsRequest('category=smartphones&group=item')
          );
          assert.equal(itemRes.status, 200);
          assert.equal(
            itemRes.headers.get(DATA_FRESHNESS_HEADER),
            DATA_FRESHNESS_UNKNOWN
          );
        }
      );

      const unsafeFreshnessValues: unknown[] = [
        '2026-12-27T10:00:00.000Z\r\nX-Injected: evil',
        '2026-12-27\u0000T10:00:00.000Z',
        '2026-12-27\uD800Z',
        '   ',
        '',
        'non-ascii-\u00E9',
        'a'.repeat(300),
        null,
      ];

      for (const badFreshness of unsafeFreshnessValues) {
        await withStubbedProductsRoute(
          {
            agentTelemetry: {
              extractRecordsFreshness: () => badFreshness,
            },
          },
          async (route) => {
            const res = await route.GET(makeProductsRequest());
            assert.equal(res.status, 200);
            assert.equal(
              res.headers.get(DATA_FRESHNESS_HEADER),
              DATA_FRESHNESS_UNKNOWN
            );
          }
        );
      }
    });

    it('isolates extractRequestUserAgent, classifyHttpOutcome, recordPublicApiCallMetric, and outer header throws', async () => {
      await withStubbedProductsRoute(
        {
          agentTelemetry: {
            extractRequestUserAgent: () => {
              throw new Error('ua extraction failed');
            },
            classifyHttpOutcome: () => {
              throw new Error('outcome classifier failed');
            },
            recordPublicApiCallMetric: () => {
              throw new Error('telemetry sink exploded');
            },
          },
        },
        async (route) => {
          const res = await route.GET(makeProductsRequest());
          assert.equal(res.status, 200);
          assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
          assert.equal(
            res.headers.get(DATA_FRESHNESS_HEADER),
            '2026-12-27T11:00:00.000Z'
          );
          const body = (await res.json()) as { ok: boolean; count: number };
          assert.equal(body.ok, true);
          assert.equal(body.count, 1);
        }
      );

      // Outer GET fail-safe enforces nosniff and freshness even if an inner response omitted them
      await withStubbedProductsRoute(
        {
          apiHandler: {
            jsonApiError: () =>
              NextResponse.json(
                { ok: false, error: 'Invalid category' },
                { status: 400 }
              ),
          },
        },
        async (route) => {
          const res = await route.GET(
            makeProductsRequest('category=invalid-category')
          );
          assert.equal(res.status, 400);
          assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
          assert.equal(
            res.headers.get(DATA_FRESHNESS_HEADER),
            DATA_FRESHNESS_UNKNOWN
          );
        }
      );

      // Immutable response.headers in outer GET wrapper must not convert a 200 into a throw
      const origJson = NextResponse.json.bind(NextResponse);
      class ThrowingHeadersResponse extends NextResponse {
        static override json<JsonBody>(
          body: JsonBody,
          init?: ResponseInit
        ): NextResponse<JsonBody> {
          const inner = origJson(body, init);
          return new Proxy(inner, {
            get(target, prop) {
              if (prop === 'headers') {
                return new Proxy(target.headers, {
                  get(hTarget, hProp) {
                    if (hProp === 'set' || hProp === 'has') {
                      return () => {
                        throw new TypeError('Headers are immutable');
                      };
                    }
                    const val = Reflect.get(hTarget, hProp, hTarget);
                    return typeof val === 'function' ? val.bind(hTarget) : val;
                  },
                });
              }
              const val = Reflect.get(target, prop, target);
              return typeof val === 'function' ? val.bind(target) : val;
            },
          });
        }
      }

      await withStubbedProductsRoute(
        {
          nextServer: { NextResponse: ThrowingHeadersResponse },
        },
        async (route) => {
          const res = await route.GET(makeProductsRequest());
          assert.equal(res.status, 200);
          const body = (await res.json()) as { ok: boolean; count: number };
          assert.equal(body.ok, true);
          assert.equal(body.count, 1);
        }
      );
    });

    it('derives RateLimit-Policy from the active limiter on 200, 400, 500, and 503 responses (DOS/Rate#6533)', async () => {
      const customLimiter = {
        check: () => ({
          allowed: true,
          limit: 42,
          remaining: 41,
          resetSeconds: 55,
        }),
      };

      await withStubbedProductsRoute(
        {
          apiHandler: {
            productsCatalogRateLimiter: customLimiter,
          },
          itemApi: {
            listApiItems: async () => [ITEM_1],
          },
        },
        async (route) => {
          const variantRes = await route.GET(
            makeProductsRequest('category=smartphones&limit=5')
          );
          assert.equal(variantRes.status, 200);
          assert.equal(variantRes.headers.get('ratelimit-limit'), '42');
          assert.equal(variantRes.headers.get('ratelimit-remaining'), '42');
          assert.equal(variantRes.headers.get('ratelimit-reset'), '60');
          assert.equal(variantRes.headers.get('ratelimit-policy'), '42;w=60');

          const itemRes = await route.GET(
            makeProductsRequest('category=smartphones&group=item')
          );
          assert.equal(itemRes.status, 200);
          assert.equal(itemRes.headers.get('ratelimit-limit'), '42');
          assert.equal(itemRes.headers.get('ratelimit-policy'), '42;w=60');

          const item400LocationRes = await route.GET(
            makeProductsRequest(
              'category=smartphones&group=item&province=hanoi'
            )
          );
          assert.equal(item400LocationRes.status, 400);
          assert.equal(item400LocationRes.headers.get('ratelimit-limit'), '42');
          assert.equal(
            item400LocationRes.headers.get('ratelimit-remaining'),
            '41'
          );
          assert.equal(item400LocationRes.headers.get('ratelimit-reset'), '55');
          assert.equal(
            item400LocationRes.headers.get('ratelimit-policy'),
            '42;w=60'
          );

          const item400SpecRes = await route.GET(
            makeProductsRequest('category=smartphones&group=item&has5g=1')
          );
          assert.equal(item400SpecRes.status, 400);
          assert.equal(item400SpecRes.headers.get('ratelimit-limit'), '42');
          assert.equal(item400SpecRes.headers.get('ratelimit-remaining'), '41');
          assert.equal(
            item400SpecRes.headers.get('ratelimit-policy'),
            '42;w=60'
          );

          const invalidQueryRes = await route.GET({
            url: '//evil.example/api/v1/rate/products?category=laptops',
            headers: new Headers(nextIpHeader()),
          } as unknown as NextRequest);
          assert.equal(invalidQueryRes.status, 400);
          assert.equal(invalidQueryRes.headers.get('ratelimit-limit'), '42');
          assert.equal(
            invalidQueryRes.headers.get('ratelimit-remaining'),
            '41'
          );
          assert.equal(
            invalidQueryRes.headers.get('ratelimit-policy'),
            '42;w=60'
          );

          const invalidCatRes = await route.GET(
            makeProductsRequest('category=not-a-real-category')
          );
          assert.equal(invalidCatRes.status, 400);
          assert.equal(invalidCatRes.headers.get('ratelimit-limit'), '42');
          assert.equal(invalidCatRes.headers.get('ratelimit-remaining'), '41');
          assert.equal(
            invalidCatRes.headers.get('ratelimit-policy'),
            '42;w=60'
          );
        }
      );

      await withStubbedProductsRoute(
        {
          apiHandler: {
            productsCatalogRateLimiter: customLimiter,
          },
          serverRate: {
            getMasterProducts: async () => {
              throw new RateDataUnavailableError('products catalog', {
                message: '503',
              });
            },
          },
        },
        async (route) => {
          const res503 = await route.GET(makeProductsRequest());
          assert.equal(res503.status, 503);
          assert.equal(res503.headers.get('ratelimit-limit'), '42');
          assert.equal(res503.headers.get('ratelimit-remaining'), '41');
          assert.equal(res503.headers.get('ratelimit-reset'), '55');
          assert.equal(res503.headers.get('ratelimit-policy'), '42;w=60');
        }
      );

      await withStubbedProductsRoute(
        {
          apiHandler: {
            productsCatalogRateLimiter: customLimiter,
          },
          serverRate: {
            getMasterProducts: async () => {
              throw new Error('boom');
            },
          },
        },
        async (route) => {
          const res500 = await route.GET(makeProductsRequest());
          assert.equal(res500.status, 500);
          assert.equal(res500.headers.get('ratelimit-limit'), '42');
          assert.equal(res500.headers.get('ratelimit-remaining'), '41');
          assert.equal(res500.headers.get('ratelimit-reset'), '55');
          assert.equal(res500.headers.get('ratelimit-policy'), '42;w=60');
        }
      );
    });

    it('falls back to active limiter RateLimit-Policy when RateLimit-Limit is missing/invalid or buildRateLimitHeaders throws (DOS/Rate#6546)', async () => {
      const customLimiter = {
        check: () => ({
          allowed: true,
          limit: 42,
          remaining: 41,
          resetSeconds: 55,
        }),
      };

      const invalidHeaderCases: Array<{
        label: string;
        buildRateLimitHeaders: () => unknown;
      }> = [
        {
          label: 'missing RateLimit-Limit',
          buildRateLimitHeaders: () => ({
            'RateLimit-Remaining': '41',
            'RateLimit-Reset': '55',
          }),
        },
        {
          label: 'blank RateLimit-Limit',
          buildRateLimitHeaders: () => ({
            'RateLimit-Limit': '   ',
            'RateLimit-Remaining': '41',
            'RateLimit-Reset': '55',
          }),
        },
        {
          label: 'unsafe CRLF RateLimit-Limit',
          buildRateLimitHeaders: () => ({
            'RateLimit-Limit': '42\r\nX-Injected: 1',
            'RateLimit-Remaining': '41',
            'RateLimit-Reset': '55',
          }),
        },
        {
          label: 'non-positive RateLimit-Limit',
          buildRateLimitHeaders: () => ({
            'RateLimit-Limit': '0',
            'RateLimit-Remaining': '0',
            'RateLimit-Reset': '55',
          }),
        },
        {
          label: 'non-numeric RateLimit-Limit',
          buildRateLimitHeaders: () => ({
            'RateLimit-Limit': 'abc',
            'RateLimit-Remaining': '41',
            'RateLimit-Reset': '55',
          }),
        },
        {
          label: 'non-record headers return value',
          buildRateLimitHeaders: () => null,
        },
        {
          label: 'throwing buildRateLimitHeaders',
          buildRateLimitHeaders: () => {
            throw new Error('rate limit header builder exploded');
          },
        },
      ];

      for (const tc of invalidHeaderCases) {
        await withStubbedProductsRoute(
          {
            apiHandler: {
              productsCatalogRateLimiter: customLimiter,
              buildRateLimitHeaders: tc.buildRateLimitHeaders,
            },
          },
          async (route) => {
            const res400 = await route.GET(
              makeProductsRequest('category=not-a-real-category')
            );
            assert.equal(res400.status, 400, `${tc.label}: 400 status`);
            assert.equal(
              res400.headers.get('ratelimit-limit'),
              '42',
              `${tc.label}: 400 RateLimit-Limit`
            );
            assert.equal(
              res400.headers.get('ratelimit-remaining'),
              '42',
              `${tc.label}: 400 RateLimit-Remaining`
            );
            assert.equal(
              res400.headers.get('ratelimit-reset'),
              '60',
              `${tc.label}: 400 RateLimit-Reset`
            );
            assert.equal(
              res400.headers.get('ratelimit-policy'),
              '42;w=60',
              `${tc.label}: 400 RateLimit-Policy`
            );
          }
        );

        await withStubbedProductsRoute(
          {
            apiHandler: {
              productsCatalogRateLimiter: customLimiter,
              buildRateLimitHeaders: tc.buildRateLimitHeaders,
            },
            serverRate: {
              getMasterProducts: async () => {
                throw new RateDataUnavailableError('products catalog', {
                  message: '503',
                });
              },
            },
          },
          async (route) => {
            const res503 = await route.GET(makeProductsRequest());
            assert.equal(res503.status, 503, `${tc.label}: 503 status`);
            assert.equal(
              res503.headers.get('ratelimit-limit'),
              '42',
              `${tc.label}: 503 RateLimit-Limit`
            );
            assert.equal(
              res503.headers.get('ratelimit-policy'),
              '42;w=60',
              `${tc.label}: 503 RateLimit-Policy`
            );
          }
        );

        await withStubbedProductsRoute(
          {
            apiHandler: {
              productsCatalogRateLimiter: customLimiter,
              buildRateLimitHeaders: tc.buildRateLimitHeaders,
            },
            serverRate: {
              getMasterProducts: async () => {
                throw new Error('boom');
              },
            },
          },
          async (route) => {
            const res500 = await route.GET(makeProductsRequest());
            assert.equal(res500.status, 500, `${tc.label}: 500 status`);
            assert.equal(
              res500.headers.get('ratelimit-limit'),
              '42',
              `${tc.label}: 500 RateLimit-Limit`
            );
            assert.equal(
              res500.headers.get('ratelimit-policy'),
              '42;w=60',
              `${tc.label}: 500 RateLimit-Policy`
            );
          }
        );
      }
    });
  });
});
