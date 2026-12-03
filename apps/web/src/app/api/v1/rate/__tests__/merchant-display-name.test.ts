/**
 * Tests for optional `?locale=` and additive `display_name` on
 * `GET /api/v1/rate/merchants/[id]` (DOS/Rate#2467):
 * - `?locale=vi|en|cs`, omitted locale, and invalid locale fallback to `vi`
 * - Plain `Request` without `nextUrl` falling back cleanly to `request.url`
 * - Listing `master_product` using existing `display_names[locale]`
 * - Listing `master_product` without `display_names` falling back to `formatProductDisplayTitle`
 * - Unclustered listing with `master_product: null` preserved as `null`
 * - Preservation of raw `name` and existing `display_names`
 * - Non-mutation of cached `profile` and `listing.master_product` across calls
 * - Preservation of 400/404/500 error responses, CORS headers, and Cache-Control
 */
import assert from 'node:assert/strict';
import Module from 'node:module';
import { NextRequest } from 'next/server';

process.env.NEXT_PUBLIC_SUPABASE_URL = 'https://stub.supabase.test';
process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY = 'anon-test-key';

const MERCHANT_ID = '11111111-1111-4111-8111-111111112467';
const TV_MASTER_ID = '22222222-2222-4222-8222-222222222467';
const PHONE_MASTER_ID = '33333333-3333-4333-8333-333333332467';

const EXPECTED_TV_DISPLAY_NAMES = {
  vi: 'Tivi Samsung Neo QLED 4K 65 inch QA65QN70H',
  en: 'Samsung Neo QLED 4K 65" TV QA65QN70H',
  cs: 'Televize Samsung Neo QLED 4K 65" QA65QN70H',
} as const;

const TV_FALLBACK_DISPLAY_NAMES = {
  vi: 'Tivi LG 55 inch OLED55C4PSA',
  en: 'LG 55" TV OLED55C4PSA',
  cs: 'Televize LG 55" OLED55C4PSA',
} as const;

const jsonResponse = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json', 'content-range': '0-0/*' },
  });

const postgrestWantedValues = (filter: string | null): string[] | null =>
  filter?.startsWith('eq.')
    ? [filter.slice(3)]
    : filter?.startsWith('in.(')
      ? filter
          .slice(4, -1)
          .split(',')
          .map((s) => s.replace(/^"|"$/g, ''))
      : null;

interface ListingResponseItem {
  id: string;
  master_product: {
    id: string;
    slug: string;
    name: string;
    display_name?: string;
    display_names?: Record<string, string>;
    brand: string;
    category_slug: string;
  } | null;
}

interface MerchantResponseBody {
  ok: boolean;
  error?: string;
  code?: string;
  data: {
    id: string;
    listings: ListingResponseItem[];
  };
}

async function testEndToEndRouteWithFetchStub() {
  const merchantRow = {
    id: MERCHANT_ID,
    platform: 'shopee',
    platform_shop_id: 'shop-2467',
    name: 'Rate Electronics Official',
    slug: 'rate-electronics-official',
    url: 'https://shopee.vn/rate-electronics-official',
    is_official: true,
    rating_star: 4.9,
    follower_count: 15000,
    location: 'Ho Chi Minh',
    risk_score: 8,
    review_risk_score: 6,
    review_risk_breakdown: { total_reviews: 42 },
    metadata: {},
    created_at: '2026-01-01T00:00:00Z',
    updated_at: '2026-12-01T00:00:00Z',
  };

  const productRows = [
    {
      id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaa0001',
      merchant_id: MERCHANT_ID,
      platform: 'shopee',
      platform_item_id: '1001',
      title: 'Smart Tivi Neo QLED 4K 65 inch Samsung QA65QN70H',
      price_current: 25_990_000,
      price_original: 28_990_000,
      currency: 'VND',
      stock: 10,
      historical_sold: 25,
      historical_sold_display: null,
      rating_star: 4.9,
      rating_count: 20,
      images: [],
      url: 'https://shopee.vn/product/1001/1001',
      cluster_id: TV_MASTER_ID,
      availability: 'in_stock',
    },
    {
      id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaa0002',
      merchant_id: MERCHANT_ID,
      platform: 'shopee',
      platform_item_id: '1002',
      title: 'Apple iPhone 16 128GB VN/A',
      price_current: 21_990_000,
      price_original: null,
      currency: 'VND',
      stock: 5,
      historical_sold: 12,
      historical_sold_display: null,
      rating_star: 4.8,
      rating_count: 15,
      images: [],
      url: 'https://shopee.vn/product/1001/1002',
      cluster_id: PHONE_MASTER_ID,
      availability: 'in_stock',
    },
    {
      id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaa0003',
      merchant_id: MERCHANT_ID,
      platform: 'shopee',
      platform_item_id: '1003',
      title: 'Unclustered HDMI 2.1 Cable',
      price_current: 250_000,
      price_original: null,
      currency: 'VND',
      stock: 30,
      historical_sold: 50,
      historical_sold_display: null,
      rating_star: 4.7,
      rating_count: 10,
      images: [],
      url: 'https://shopee.vn/product/1001/1003',
      cluster_id: null,
      availability: 'in_stock',
    },
  ];

  const masterRows = [
    {
      id: TV_MASTER_ID,
      slug: 'samsung-qa65qn70h',
      name: 'Samsung QA65QN70H',
      model: 'QA65QN70H',
      brand: 'Samsung',
      category_id: 'cat-tvs',
      metadata: { category_slug: 'tvs' },
      specifications: {
        category_slug: 'tvs',
        custom_fields: {
          panel_tech: 'Neo QLED',
          resolution: '4K',
          screen_size_inch: 65,
        },
      },
      min_price: 25_990_000,
      max_price: 28_990_000,
      merchant_count: 3,
    },
    {
      id: PHONE_MASTER_ID,
      slug: 'apple-iphone-16-128gb',
      name: 'Apple iPhone 16 128GB',
      model: 'iPhone 16',
      brand: 'Apple',
      category_id: 'cat-phones',
      metadata: { category_slug: 'smartphones' },
      specifications: { category_slug: 'smartphones' },
      min_price: 20_990_000,
      max_price: 22_990_000,
      merchant_count: 4,
    },
  ];

  let foundMerchant = true;
  const prevFetch = globalThis.fetch;
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = new URL(
      typeof input === 'string'
        ? input
        : input instanceof URL
          ? input.href
          : input.url
    );
    const { pathname, searchParams } = url;
    if (pathname === '/rest/v1/merchants') {
      return jsonResponse(200, foundMerchant ? [merchantRow] : []);
    }
    if (pathname === '/rest/v1/products') {
      if (Number(searchParams.get('offset') ?? 0) > 0) {
        return jsonResponse(200, []);
      }
      return jsonResponse(200, productRows);
    }
    if (pathname === '/rest/v1/master_products') {
      const wantedIds = postgrestWantedValues(searchParams.get('id'));
      const filtered = wantedIds
        ? masterRows.filter((m) => wantedIds.includes(m.id))
        : masterRows;
      return jsonResponse(200, filtered);
    }
    if (pathname === '/rest/v1/categories') {
      return jsonResponse(200, [
        { id: 'cat-tvs', slug: 'tvs' },
        { id: 'cat-phones', slug: 'smartphones' },
      ]);
    }
    return jsonResponse(200, []);
  }) as typeof fetch;

  try {
    const route = await import('../merchants/[id]/route');

    // Supported locales, omitted locale, invalid locale, and plain Request without nextUrl.
    for (const [queryLocale, expectedLoc, usePlainRequest] of [
      ['vi', 'vi', false],
      ['en', 'en', false],
      ['cs', 'cs', false],
      [undefined, 'vi', false],
      ['fr-FR', 'vi', false],
      ['en', 'en', true],
    ] as const) {
      const qs = queryLocale
        ? `?locale=${encodeURIComponent(queryLocale)}`
        : '';
      const targetUrl = `http://localhost/api/v1/rate/merchants/${MERCHANT_ID}${qs}`;
      const req = usePlainRequest
        ? new Request(targetUrl)
        : new NextRequest(targetUrl);

      const res = await route.GET(req, {
        params: Promise.resolve({ id: MERCHANT_ID }),
      });
      assert.equal(res.status, 200);
      assert.equal(res.headers.get('access-control-allow-origin'), '*');
      assert.equal(
        res.headers.get('cache-control'),
        'public, s-maxage=60, stale-while-revalidate=300'
      );

      const body = (await res.json()) as MerchantResponseBody;
      assert.equal(body.ok, true);
      assert.equal(body.data.listings.length, 3);

      const byId = new Map(body.data.listings.map((l) => [l.id, l]));
      const tvListing = byId.get('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaa0001')!;
      assert.ok(tvListing.master_product);
      assert.equal(tvListing.master_product.name, 'Samsung QA65QN70H');
      assert.equal(
        tvListing.master_product.display_name,
        EXPECTED_TV_DISPLAY_NAMES[expectedLoc]
      );
      assert.deepEqual(
        tvListing.master_product.display_names,
        EXPECTED_TV_DISPLAY_NAMES
      );

      const phoneListing = byId.get('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaa0002')!;
      assert.ok(phoneListing.master_product);
      assert.equal(phoneListing.master_product.name, 'Apple iPhone 16 128GB');
      assert.equal(
        phoneListing.master_product.display_name,
        'Apple iPhone 16 128GB'
      );
      assert.equal(phoneListing.master_product.display_names, undefined);

      const unclustered = byId.get('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaa0003')!;
      assert.equal(unclustered.master_product, null);
    }

    // 400 invalid id preserves error payload & CORS headers.
    const badRes = await route.GET(
      new NextRequest(
        'http://localhost/api/v1/rate/merchants/bad$id?locale=en'
      ),
      { params: Promise.resolve({ id: 'bad$id' }) }
    );
    assert.equal(badRes.status, 400);
    assert.equal(badRes.headers.get('access-control-allow-origin'), '*');
    const badBody = (await badRes.json()) as { ok: boolean; error: string };
    assert.equal(badBody.ok, false);

    // 404 not found preserves error payload, code, and CORS headers.
    foundMerchant = false;
    const missingRes = await route.GET(
      new NextRequest(
        'http://localhost/api/v1/rate/merchants/missing-shop?locale=en'
      ),
      { params: Promise.resolve({ id: 'missing-shop' }) }
    );
    assert.equal(missingRes.status, 404);
    assert.equal(missingRes.headers.get('access-control-allow-origin'), '*');
    const missingBody = (await missingRes.json()) as {
      ok: boolean;
      code: string;
    };
    assert.equal(missingBody.ok, false);
    assert.equal(missingBody.code, 'NOT_FOUND');

    console.warn(
      '  ✅ GET /api/v1/rate/merchants/[id] end-to-end locale & error handling passed'
    );
  } finally {
    globalThis.fetch = prevFetch;
  }
}

async function testCachedProfileNonMutationAndFallback() {
  const cachedDisplayNames = Object.freeze({
    vi: EXPECTED_TV_DISPLAY_NAMES.vi,
    en: EXPECTED_TV_DISPLAY_NAMES.en,
    cs: EXPECTED_TV_DISPLAY_NAMES.cs,
  });
  const cachedTvMasterWithNames = Object.freeze({
    id: TV_MASTER_ID,
    slug: 'samsung-qa65qn70h',
    name: 'Samsung QA65QN70H',
    display_names: cachedDisplayNames,
    brand: 'Samsung',
    category_slug: 'tvs',
    market_min_price: 25_990_000,
    market_max_price: 28_990_000,
    merchant_count: 3,
  });
  const cachedTvMasterWithoutNames = Object.freeze({
    id: '44444444-4444-4444-8444-444444442467',
    slug: 'lg-oled55c4psa',
    name: 'LG OLED55C4PSA',
    brand: 'LG',
    category_slug: 'tvs',
    market_min_price: 29_990_000,
    market_max_price: 32_990_000,
    merchant_count: 2,
  });

  const cachedListings = Object.freeze([
    Object.freeze({
      id: 'listing-with-names',
      platform: 'shopee',
      platform_item_id: '101',
      title: 'Samsung QA65QN70H',
      price_current: 25_990_000,
      price_original: null,
      currency: 'VND' as const,
      stock: 5,
      historical_sold: 10,
      historical_sold_display: null,
      rating_star: 4.9,
      rating_count: 10,
      url: 'https://shopee.vn/product/1/101',
      image: null,
      availability: 'in_stock' as const,
      master_product: cachedTvMasterWithNames,
      discount_analysis: null,
    }),
    Object.freeze({
      id: 'listing-fallback',
      platform: 'shopee',
      platform_item_id: '102',
      title: 'LG OLED55C4PSA',
      price_current: 29_990_000,
      price_original: null,
      currency: 'VND' as const,
      stock: 3,
      historical_sold: 4,
      historical_sold_display: null,
      rating_star: 4.8,
      rating_count: 8,
      url: 'https://shopee.vn/product/1/102',
      image: null,
      availability: 'in_stock' as const,
      master_product: cachedTvMasterWithoutNames,
      discount_analysis: null,
    }),
    Object.freeze({
      id: 'listing-null-master',
      platform: 'shopee',
      platform_item_id: '103',
      title: 'HDMI Cable',
      price_current: 150_000,
      price_original: null,
      currency: 'VND' as const,
      stock: 20,
      historical_sold: 30,
      historical_sold_display: null,
      rating_star: 4.5,
      rating_count: 5,
      url: 'https://shopee.vn/product/1/103',
      image: null,
      availability: 'in_stock' as const,
      master_product: null,
      discount_analysis: null,
    }),
  ]);

  const cachedProfile = Object.freeze({
    id: MERCHANT_ID,
    platform: 'shopee',
    platform_shop_id: 'shop-2467',
    name: 'Frozen Cached Merchant',
    slug: 'frozen-cached-merchant',
    url: 'https://shopee.vn/frozen',
    is_official: true,
    rating_star: 4.9,
    follower_count: 1000,
    location: 'Ho Chi Minh',
    dosafe_risk_score: 5,
    review_risk_score: 5,
    risk_score: 5,
    trust_score: 95,
    product_count: 3,
    min_price: 150_000,
    max_price: 29_990_000,
    review_risk_breakdown: { total_reviews: 15 },
    updated_at: '2026-12-01T00:00:00Z',
    listings: cachedListings,
    recent_reviews: Object.freeze([]),
  });

  let shouldThrow = false;
  const routePath = require.resolve('../merchants/[id]/route');
  delete require.cache[routePath];

  const modInternals = Module as unknown as {
    _load: (request: string, parent: unknown, isMain: boolean) => unknown;
  };
  const origLoad = modInternals._load;
  modInternals._load = function (
    req: string,
    parent: unknown,
    isMain: boolean
  ) {
    if (req === '@/server/rate') {
      return {
        getCachedMerchantProfileById: async () => {
          if (shouldThrow) {
            throw new Error('Synthetic cache read failure');
          }
          return cachedProfile;
        },
      };
    }
    return origLoad.call(this, req, parent, isMain);
  };

  try {
    const isolatedRoute =
      require('../merchants/[id]/route') as typeof import('../merchants/[id]/route');

    for (const loc of ['vi', 'en', 'cs'] as const) {
      const res = await isolatedRoute.GET(
        new Request(
          `http://localhost/api/v1/rate/merchants/${MERCHANT_ID}?locale=${loc}`
        ),
        { params: Promise.resolve({ id: MERCHANT_ID }) }
      );
      assert.equal(res.status, 200);
      const body = (await res.json()) as MerchantResponseBody;
      assert.equal(body.ok, true);
      assert.equal(body.data.listings.length, 3);

      const withNames = body.data.listings[0]!;
      assert.equal(withNames.master_product?.name, 'Samsung QA65QN70H');
      assert.equal(
        withNames.master_product?.display_name,
        EXPECTED_TV_DISPLAY_NAMES[loc]
      );
      assert.deepEqual(
        withNames.master_product?.display_names,
        EXPECTED_TV_DISPLAY_NAMES
      );

      const fallback = body.data.listings[1]!;
      assert.equal(fallback.master_product?.name, 'LG OLED55C4PSA');
      assert.equal(
        fallback.master_product?.display_name,
        TV_FALLBACK_DISPLAY_NAMES[loc]
      );
      assert.equal(fallback.master_product?.display_names, undefined);

      const nullMaster = body.data.listings[2]!;
      assert.equal(nullMaster.master_product, null);
    }

    // Verify cached objects stayed unmutated across all locale calls.
    assert.equal('display_name' in cachedTvMasterWithNames, false);
    assert.equal('display_name' in cachedTvMasterWithoutNames, false);
    assert.equal(cachedTvMasterWithNames.name, 'Samsung QA65QN70H');
    assert.equal(cachedTvMasterWithoutNames.name, 'LG OLED55C4PSA');
    assert.deepEqual(cachedTvMasterWithNames.display_names, {
      vi: EXPECTED_TV_DISPLAY_NAMES.vi,
      en: EXPECTED_TV_DISPLAY_NAMES.en,
      cs: EXPECTED_TV_DISPLAY_NAMES.cs,
    });

    // 500 error status & CORS preserved when loader rejects.
    shouldThrow = true;
    const origError = console.error;
    console.error = () => undefined;
    try {
      const errRes = await isolatedRoute.GET(
        new Request(
          `http://localhost/api/v1/rate/merchants/${MERCHANT_ID}?locale=en`
        ),
        { params: Promise.resolve({ id: MERCHANT_ID }) }
      );
      assert.equal(errRes.status, 500);
      assert.equal(errRes.headers.get('access-control-allow-origin'), '*');
      const errBody = (await errRes.json()) as { ok: boolean; error: string };
      assert.equal(errBody.ok, false);
      assert.equal(errBody.error, 'Failed to fetch merchant profile');
    } finally {
      console.error = origError;
    }

    console.warn(
      '  ✅ GET /api/v1/rate/merchants/[id] preserves cached objects and formats fallback titles'
    );
  } finally {
    modInternals._load = origLoad;
    delete require.cache[routePath];
  }
}

async function main() {
  console.warn('🧪 Merchant API display_name test suite (#2467)');
  await testEndToEndRouteWithFetchStub();
  await testCachedProfileNonMutationAndFallback();
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
