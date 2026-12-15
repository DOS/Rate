/**
 * Guard unit tests for:
 * - apps/web/src/app/api/v1/rate/products/route.ts
 * - apps/web/src/app/api/v1/rate/products/[slug]/route.ts
 * - apps/web/src/app/api/v1/rate/compare/route.ts
 *
 * Covers Next.js App Router export surface, prototype pollution, revoked
 * Proxies, sparse arrays (with createHoleWatch, zero tight wall-clock
 * assertions), throwing getters, -0/non-finite numbers, lone UTF-16
 * surrogates, CORS/Cache-Control headers, display_name additive fields,
 * and 5-star rating policy preservation.
 */
import assert from 'node:assert/strict';
import { NextRequest } from 'next/server';
import { createHoleWatch } from '@/lib/__tests__/sparse-guard';

const SUPABASE_URL = 'https://stub.supabase.test';
const ANON_KEY = 'anon-test-key';

const PHONE_1 = {
  id: '11111111-1111-4111-8111-111111113194',
  slug: 'iphone-16-guard',
  name: 'iPhone 16 Guard',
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
  specifications: {
    category_slug: 'smartphones',
    custom_fields: {},
  },
  key_specs: {},
};

const PHONE_2 = {
  id: '22222222-2222-4222-8222-222222223194',
  slug: 'galaxy-s25-guard',
  name: 'Samsung Galaxy S25 Guard',
  brand: 'Samsung',
  model: 'Galaxy S25',
  status: 'published',
  entity_type: 'product',
  rating_score: 4.4,
  user_rating_weighted: 4.4,
  average_rating: 4.4,
  total_reviews: 18,
  min_price: 19_990_000,
  max_price: 22_990_000,
  merchant_count: 2,
  ram_gb: 12,
  storage_gb: 256,
  battery_mah: 4000,
  screen_size_inch: 6.2,
  has_5g: true,
  has_nfc: true,
  specifications: {
    category_slug: 'smartphones',
    custom_fields: {},
  },
  key_specs: {},
};

const OFFER_1 = {
  id: '33333333-3333-4333-8333-333333333194',
  cluster_id: PHONE_1.id,
  master_product_id: PHONE_1.id,
  merchant_name: 'Shopee Mall',
  platform: 'shopee',
  price: 21_990_000,
  original_price: 24_990_000,
  in_stock: true,
  availability: 'in_stock',
  url: 'https://shopee.vn/iphone-16-guard',
  scraped_at: '2026-12-06T00:00:00Z',
  updated_at: '2026-12-06T00:00:00Z',
};

function jsonResponse(
  status: number,
  body: unknown,
  extraHeaders?: Record<string, string>
): Response {
  return new Response(body === null ? null : JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json', ...extraHeaders },
  });
}

function createStubFetch(): typeof fetch {
  return (async (input: RequestInfo | URL) => {
    try {
      const urlStr =
        typeof input === 'string'
          ? input
          : input instanceof URL
            ? input.toString()
            : input.url;
      const url = new URL(urlStr);

      if (url.pathname.endsWith('/rest/v1/rpc/search_master_products')) {
        return jsonResponse(200, [PHONE_1, PHONE_2]);
      }

      if (url.pathname.endsWith('/rest/v1/master_products')) {
        const slugParam = url.searchParams.get('slug') ?? '';
        const idParam = url.searchParams.get('id') ?? '';
        if (slugParam.includes('missing-guard-slug')) {
          return jsonResponse(200, []);
        }
        if (
          slugParam.startsWith('eq.iphone-16-guard') ||
          idParam === `eq.${PHONE_1.id}`
        ) {
          return jsonResponse(200, [PHONE_1]);
        }
        if (
          slugParam.startsWith('eq.galaxy-s25-guard') ||
          idParam === `eq.${PHONE_2.id}`
        ) {
          return jsonResponse(200, [PHONE_2]);
        }
        if (slugParam.startsWith('in.(')) {
          const matched = [PHONE_1, PHONE_2].filter((p) =>
            slugParam.toLowerCase().includes(p.slug)
          );
          return jsonResponse(200, matched);
        }
        return jsonResponse(200, [PHONE_1, PHONE_2]);
      }

      if (
        url.pathname.endsWith('/rest/v1/products') ||
        url.pathname.endsWith('/rest/v1/v_products_with_merchant_trust')
      ) {
        const from = Number(url.searchParams.get('offset') ?? 0);
        return jsonResponse(
          200,
          from > 0 ? [] : [OFFER_1],
          from > 0 ? { 'Content-Range': '*/1' } : { 'Content-Range': '0-0/1' }
        );
      }

      if (url.pathname.endsWith('/rest/v1/reviews')) {
        return jsonResponse(200, []);
      }

      if (url.pathname.endsWith('/rest/v1/price_history')) {
        return jsonResponse(200, []);
      }

      if (url.pathname.endsWith('/rest/v1/expert_citations')) {
        return jsonResponse(200, []);
      }

      if (url.pathname.endsWith('/rest/v1/categories')) {
        return jsonResponse(200, [
          { id: '77777777-7777-4777-8777-777777773194', slug: 'smartphones' },
        ]);
      }

      return jsonResponse(200, []);
    } catch (e) {
      console.error('STUB_ERR:', e);
      throw e;
    }
  }) as typeof fetch;
}

async function withPollutedPrototype<T>(
  props: Record<string, unknown>,
  fn: () => Promise<T> | T
): Promise<T> {
  const keys = Object.keys(props);
  for (const key of keys) {
    const desc = Object.create(null) as PropertyDescriptor;
    desc.value = props[key];
    desc.writable = true;
    desc.enumerable = true;
    desc.configurable = true;
    Object.defineProperty(Object.prototype, key, desc);
  }
  try {
    return await fn();
  } finally {
    for (const key of keys) {
      delete (Object.prototype as Record<string, unknown>)[key];
    }
  }
}

async function main() {
  const origFetch = globalThis.fetch;
  const origUrl = process.env.NEXT_PUBLIC_SUPABASE_URL;
  const origAnon = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY;
  const origItemModel = process.env.RATE_ITEM_MODEL;

  process.env.NEXT_PUBLIC_SUPABASE_URL = SUPABASE_URL;
  process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY = ANON_KEY;
  delete process.env.RATE_ITEM_MODEL;
  globalThis.fetch = createStubFetch();

  try {
    const productsRoute = await import('../products/route');
    const productDetailRoute = await import('../products/[slug]/route');
    const compareRoute = await import('../compare/route');

    // 1. Verify Next.js App Router export surface (zero new non-route named exports)
    assert.deepEqual(
      Object.keys(productsRoute).sort(),
      ['GET', 'OPTIONS', 'SCOPED_ALL_MAX_OFFSET', 'parseBooleanFlag'],
      'products/route.ts must only export pre-existing and valid Next.js route exports'
    );
    assert.deepEqual(
      Object.keys(productDetailRoute).sort(),
      ['GET', 'OPTIONS'],
      'products/[slug]/route.ts must only export GET and OPTIONS'
    );
    assert.deepEqual(
      Object.keys(compareRoute).sort(),
      ['GET', 'OPTIONS'],
      'compare/route.ts must only export GET and OPTIONS'
    );

    // 2. OPTIONS handlers preserve 204 + CORS headers under prototype pollution
    await withPollutedPrototype(
      {
        polluted: true,
        'X-Polluted-Header': 'evil',
      },
      async () => {
        for (const mod of [productsRoute, productDetailRoute, compareRoute]) {
          const res = await mod.OPTIONS();
          assert.equal(res.status, 204);
          assert.equal(res.headers.get('access-control-allow-origin'), '*');
          assert.equal(res.headers.get('x-polluted-header'), null);
        }
      }
    );

    // 3. parseBooleanFlag handles lone surrogates, controls, and non-strings
    assert.equal(productsRoute.parseBooleanFlag('true\uD800'), true);
    assert.equal(productsRoute.parseBooleanFlag('\u0007 1\uDC00 '), true);
    assert.equal(productsRoute.parseBooleanFlag('false\uD800'), undefined);
    assert.equal(productsRoute.parseBooleanFlag(null), undefined);

    // 4. GET /api/v1/rate/products: revoked Proxy & throwing-getter requests
    {
      const { proxy: revokedReq, revoke } = Proxy.revocable(
        new NextRequest('https://rate.vn/api/v1/rate/products'),
        {}
      );
      revoke();
      const res = await productsRoute.GET(revokedReq);
      assert.equal(res.status, 200);
      assert.equal(res.headers.get('access-control-allow-origin'), '*');

      const throwingReq = {
        get nextUrl() {
          throw new Error('nextUrl getter exploded');
        },
        get url() {
          throw new Error('url getter exploded');
        },
      } as unknown as NextRequest;
      const throwRes = await productsRoute.GET(throwingReq);
      assert.equal(throwRes.status, 200);
      assert.equal(throwRes.headers.get('access-control-allow-origin'), '*');
    }

    // 5. GET /api/v1/rate/products: lone surrogates, -0/non-finite params, display_name, 5-star policy
    {
      const surrogateParams = new Map<string, string>([
        ['category', 'smartphones\uD800'],
        ['locale', 'en\uDC00'],
        ['q', 'iphone\uD800'],
        ['sort', 'price_asc\uD800'],
        ['offset', '-0'],
        ['minRating', '-0'],
        ['limit', 'NaN'],
        ['has5g', 'true\uD800'],
        ['__proto__', 'polluted'],
      ]);
      const req = {
        nextUrl: { searchParams: surrogateParams },
        url: 'https://rate.vn/api/v1/rate/products',
      } as unknown as NextRequest;
      const res = await productsRoute.GET(req);
      assert.equal(res.status, 200);
      assert.equal(res.headers.get('access-control-allow-origin'), '*');
      assert.equal(
        res.headers.get('cache-control'),
        'public, s-maxage=60, stale-while-revalidate=300'
      );
      const body = (await res.json()) as {
        ok: boolean;
        category: string;
        offset: number;
        count: number;
        data: Array<{
          slug: string;
          display_name: string;
          rating_score_5: number | null;
        }>;
      };
      assert.equal(body.ok, true);
      assert.equal(body.category, 'smartphones');
      assert.equal(Object.is(body.offset, 0), true);
      assert.ok(body.count >= 1);
      assert.equal(typeof body.data[0]?.display_name, 'string');
      assert.ok((body.data[0]?.display_name.length ?? 0) > 0);
      assert.equal(typeof body.data[0]?.rating_score_5, 'number');
      assert.ok((body.data[0]?.rating_score_5 ?? 0) <= 5);
    }

    // 6. GET /api/v1/rate/products: prototype pollution & sparse offers array (no hole scanning)
    {
      const holeWatch = createHoleWatch();
      const sparseOffers = new Array<typeof OFFER_1>(10_000_000);
      sparseOffers[0] = OFFER_1;
      const trackedOffers = holeWatch.track(sparseOffers);

      const origMapGet = Map.prototype.get;
      Map.prototype.get = function (key: unknown) {
        if (key === PHONE_1.id) return trackedOffers;
        return origMapGet.call(this, key);
      };

      try {
        await withPollutedPrototype(
          {
            polluted: true,
            facets: { leaked: true },
          },
          async () => {
            const req = new NextRequest(
              'https://rate.vn/api/v1/rate/products?category=smartphones'
            );
            const res = await productsRoute.GET(req);
            assert.equal(res.status, 200, await res.clone().text());
            const body = (await res.json()) as Record<string, unknown>;
            assert.equal(body.ok, true);
            assert.equal(Object.hasOwn(body, 'facets'), false);
            holeWatch.assertNoHoleScan();
          }
        );
      } finally {
        Map.prototype.get = origMapGet;
      }
    }

    // 7. GET /api/v1/rate/products/[slug]: adversarial context & params fail closed with 400
    {
      const req = new NextRequest(
        'https://rate.vn/api/v1/rate/products/iphone-16-guard'
      );

      // Revoked Proxy context
      const { proxy: revokedCtx, revoke } = Proxy.revocable(
        { params: Promise.resolve({ slug: 'iphone-16-guard' }) },
        {}
      );
      revoke();
      const revokedRes = await productDetailRoute.GET(req, revokedCtx);
      assert.equal(revokedRes.status, 400);

      // Rejecting params promise
      const rejectRes = await productDetailRoute.GET(req, {
        params: Promise.reject(new Error('params rejected')),
      });
      assert.equal(rejectRes.status, 400);

      // Throwing getter on slug
      const throwingParams = Object.defineProperty({}, 'slug', {
        get() {
          throw new Error('slug getter exploded');
        },
        enumerable: true,
        configurable: true,
      }) as { slug: string };
      const throwSlugRes = await productDetailRoute.GET(req, {
        params: Promise.resolve(throwingParams),
      });
      assert.equal(throwSlugRes.status, 400);

      // Polluted Object.prototype.slug must not pass empty params
      await withPollutedPrototype({ slug: 'iphone-16-guard' }, async () => {
        const res = await productDetailRoute.GET(req, {
          params: Promise.resolve({} as { slug: string }),
        });
        assert.equal(res.status, 400);
      });
    }

    // 8. GET /api/v1/rate/products/[slug]: lone surrogates, revoked request, 404, sparse arrays
    {
      // Lone surrogate in route param slug + locale query
      const req = new NextRequest(
        'https://rate.vn/api/v1/rate/products/iphone-16-guard?locale=en%ED%A0%80&v=256gb%ED%B0%80'
      );
      const res = await productDetailRoute.GET(req, {
        params: Promise.resolve({ slug: 'iphone-16-guard\uD800' }),
      });
      assert.equal(res.status, 200);
      assert.equal(res.headers.get('access-control-allow-origin'), '*');
      assert.equal(
        res.headers.get('cache-control'),
        'public, s-maxage=60, stale-while-revalidate=300'
      );
      const body = (await res.json()) as {
        ok: boolean;
        data: {
          product: {
            slug: string;
            display_name: string;
            rating_score_5: number | null;
          };
        };
      };
      assert.equal(body.ok, true);
      assert.equal(body.data.product.slug, 'iphone-16-guard');
      assert.equal(typeof body.data.product.display_name, 'string');
      assert.equal(typeof body.data.product.rating_score_5, 'number');
      assert.ok((body.data.product.rating_score_5 ?? 0) <= 5);

      // Revoked Proxy request with valid context still resolves cleanly
      const { proxy: revokedReq, revoke } = Proxy.revocable(
        new NextRequest('https://rate.vn/api/v1/rate/products/iphone-16-guard'),
        {}
      );
      revoke();
      const revokedReqRes = await productDetailRoute.GET(revokedReq, {
        params: Promise.resolve({ slug: 'iphone-16-guard' }),
      });
      assert.equal(revokedReqRes.status, 200);

      // 404 for unknown product preserves code, CORS headers, and Cache-Control: no-store (DOS/Rate#4063)
      const notFoundRes = await productDetailRoute.GET(req, {
        params: Promise.resolve({ slug: 'missing-guard-slug' }),
      });
      assert.equal(notFoundRes.status, 404);
      assert.equal(notFoundRes.headers.get('access-control-allow-origin'), '*');
      assert.equal(notFoundRes.headers.get('cache-control'), 'no-store');
      const notFoundBody = (await notFoundRes.json()) as {
        ok: boolean;
        code: string;
      };
      assert.equal(notFoundBody.ok, false);
      assert.equal(notFoundBody.code, 'NOT_FOUND');

      // Sparse offers array with createHoleWatch (zero hole scanning)
      const holeWatch = createHoleWatch();
      const sparseOffers = new Array<typeof OFFER_1>(10_000_000);
      sparseOffers[0] = OFFER_1;
      const trackedOffers = holeWatch.track(sparseOffers);

      const origPromiseAll = Promise.all.bind(Promise);
      let intercepted = false;
      Promise.all = (async (values: Iterable<unknown>) => {
        const res = await origPromiseAll(
          values as Iterable<PromiseLike<unknown>>
        );
        if (
          !intercepted &&
          Array.isArray(res) &&
          res.length === 3 &&
          Array.isArray(res[0]) &&
          Array.isArray(res[1]) &&
          Array.isArray(res[2])
        ) {
          intercepted = true;
          return [trackedOffers, res[1], res[2]];
        }
        return res;
      }) as typeof Promise.all;
      try {
        const sparseRes = await productDetailRoute.GET(req, {
          params: Promise.resolve({ slug: 'iphone-16-guard' }),
        });
        assert.equal(sparseRes.status, 200);
        assert.equal(intercepted, true);
        holeWatch.assertNoHoleScan();
      } finally {
        Promise.all = origPromiseAll;
      }
    }

    // 9. GET /api/v1/rate/compare: revoked Proxy, throwing getters, missing slugs -> 400
    {
      const { proxy: revokedReq, revoke } = Proxy.revocable(
        new NextRequest(
          'https://rate.vn/api/v1/rate/compare?slugs=iphone-16-guard,galaxy-s25-guard'
        ),
        {}
      );
      revoke();
      const revokedRes = await compareRoute.GET(revokedReq);
      assert.equal(revokedRes.status, 400);
      assert.equal(revokedRes.headers.get('access-control-allow-origin'), '*');

      const throwingReq = {
        get nextUrl() {
          throw new Error('nextUrl exploded');
        },
        get url() {
          throw new Error('url exploded');
        },
      } as unknown as NextRequest;
      const throwRes = await compareRoute.GET(throwingReq);
      assert.equal(throwRes.status, 400);
    }

    // 10. GET /api/v1/rate/compare: lone surrogates, prototype pollution, sparse arrays
    {
      const holeWatch = createHoleWatch();
      const sparseOffers = new Array<typeof OFFER_1>(10_000_000);
      sparseOffers[0] = OFFER_1;
      const trackedOffers = holeWatch.track(sparseOffers);

      const origMapGet = Map.prototype.get;
      Map.prototype.get = function (key: unknown) {
        if (key === PHONE_1.id) return trackedOffers;
        return origMapGet.call(this, key);
      };

      try {
        await withPollutedPrototype(
          {
            polluted: true,
            slug: 'polluted-slug',
          },
          async () => {
            const surrogateParams = new Map<string, string>([
              ['slugs', 'iphone-16-guard\uD800,galaxy-s25-guard\uDC00'],
              ['locale', 'en\uD800'],
              ['__proto__', 'bad'],
            ]);
            const req = {
              nextUrl: { searchParams: surrogateParams },
              url: 'https://rate.vn/api/v1/rate/compare',
            } as unknown as NextRequest;
            const res = await compareRoute.GET(req);
            assert.equal(res.status, 200);
            assert.equal(res.headers.get('access-control-allow-origin'), '*');
            assert.match(
              res.headers.get('cache-control') ?? '',
              /public, s-maxage=60/
            );
            const body = (await res.json()) as {
              ok: boolean;
              count: number;
              locked_category: string | null;
              requested_slugs: string[];
              data: Array<{
                slug: string;
                display_name: string;
                rating_score_5: number | null;
              }>;
            };
            assert.equal(body.ok, true);
            assert.equal(body.count, 2);
            assert.equal(body.locked_category, 'smartphones');
            assert.deepEqual(body.requested_slugs, [
              'iphone-16-guard',
              'galaxy-s25-guard',
            ]);
            assert.equal(typeof body.data[0]?.display_name, 'string');
            assert.equal(typeof body.data[0]?.rating_score_5, 'number');
            assert.ok((body.data[0]?.rating_score_5 ?? 0) <= 5);
            holeWatch.assertNoHoleScan();
          }
        );
      } finally {
        Map.prototype.get = origMapGet;
      }
    }

    console.log(
      'products-compare-routes-guards.test.ts: all assertions passed'
    );
  } finally {
    globalThis.fetch = origFetch;
    if (origUrl === undefined) delete process.env.NEXT_PUBLIC_SUPABASE_URL;
    else process.env.NEXT_PUBLIC_SUPABASE_URL = origUrl;
    if (origAnon === undefined)
      delete process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY;
    else process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY = origAnon;
    if (origItemModel === undefined) delete process.env.RATE_ITEM_MODEL;
    else process.env.RATE_ITEM_MODEL = origItemModel;
  }
}

main().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
