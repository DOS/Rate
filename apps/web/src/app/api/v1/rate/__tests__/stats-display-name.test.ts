/**
 * Tests for localized recent review product titles across:
 * - `resolveRecentReviewProductTitle` helper (`vi`, `en`, `cs`, blank/missing, invalid locale)
 * - `getRatePlatformStats()` attaching `productDisplayNames` for clustered TV reviews
 *   and omitting it for unclustered listing reviews
 * - `GET /api/v1/rate/stats` returning additive `product_display_name` without mutating
 *   the cached stats payload (including 0-arg `GET()` compatibility)
 */
import assert from 'node:assert/strict';
import Module from 'node:module';
import { NextRequest } from 'next/server';
import { buildLocalizedDisplayNames } from '@/lib/product-display-title';
import {
  EMPTY_RATE_PLATFORM_STATS,
  getRatePlatformStats,
  resolveRecentReviewProductTitle,
  type RatePlatformStats,
} from '@/lib/rate-api';

process.env.NEXT_PUBLIC_SUPABASE_URL = 'https://stub.supabase.test';
process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY = 'anon-test-key';

const EXPECTED_TV_DISPLAY_NAMES = {
  vi: 'Tivi Samsung Neo QLED 4K 65 inch QA65QN70H',
  en: 'Samsung Neo QLED 4K 65" TV QA65QN70H',
  cs: 'Televize Samsung Neo QLED 4K 65" QA65QN70H',
} as const;

function testResolveRecentReviewProductTitle() {
  const clusteredReview = {
    productTitle: 'Smart Tivi Neo QLED 4K 65 inch Samsung QA65QN70H',
    productDisplayNames: EXPECTED_TV_DISPLAY_NAMES,
  };

  assert.equal(
    resolveRecentReviewProductTitle(clusteredReview, 'vi'),
    EXPECTED_TV_DISPLAY_NAMES.vi
  );
  assert.equal(
    resolveRecentReviewProductTitle(clusteredReview, 'en'),
    EXPECTED_TV_DISPLAY_NAMES.en
  );
  assert.equal(
    resolveRecentReviewProductTitle(clusteredReview, 'cs'),
    EXPECTED_TV_DISPLAY_NAMES.cs
  );
  assert.equal(
    resolveRecentReviewProductTitle(clusteredReview, 'en-US'),
    EXPECTED_TV_DISPLAY_NAMES.en
  );
  assert.equal(
    resolveRecentReviewProductTitle(clusteredReview, 'cs-CZ'),
    EXPECTED_TV_DISPLAY_NAMES.cs
  );

  // Invalid or missing locale falls back to vi.
  assert.equal(
    resolveRecentReviewProductTitle(clusteredReview, 'fr-FR'),
    EXPECTED_TV_DISPLAY_NAMES.vi
  );
  assert.equal(
    resolveRecentReviewProductTitle(clusteredReview, null),
    EXPECTED_TV_DISPLAY_NAMES.vi
  );
  assert.equal(
    resolveRecentReviewProductTitle(clusteredReview, undefined),
    EXPECTED_TV_DISPLAY_NAMES.vi
  );

  // Blank localized entry falls back to raw productTitle.
  assert.equal(
    resolveRecentReviewProductTitle(
      {
        productTitle: 'Raw Listing Title',
        productDisplayNames: {
          vi: '   ',
          en: 'Localized English Title',
          cs: '',
        },
      },
      'vi'
    ),
    'Raw Listing Title'
  );
  assert.equal(
    resolveRecentReviewProductTitle(
      {
        productTitle: 'Raw Listing Title',
        productDisplayNames: {
          vi: '   ',
          en: 'Localized English Title',
          cs: '',
        },
      },
      'cs'
    ),
    'Raw Listing Title'
  );
  assert.equal(
    resolveRecentReviewProductTitle(
      {
        productTitle: 'Raw Listing Title',
        productDisplayNames: {
          vi: '   ',
          en: 'Localized English Title',
          cs: '',
        },
      },
      'en'
    ),
    'Localized English Title'
  );

  // Missing or null productDisplayNames falls back to raw productTitle.
  assert.equal(
    resolveRecentReviewProductTitle({ productTitle: 'HDMI 2.1 Cable' }, 'en'),
    'HDMI 2.1 Cable'
  );
  assert.equal(
    resolveRecentReviewProductTitle(
      { productTitle: 'HDMI 2.1 Cable', productDisplayNames: null },
      'cs'
    ),
    'HDMI 2.1 Cable'
  );

  console.warn('  - resolveRecentReviewProductTitle cases passed');
}

async function testGetRatePlatformStatsDisplayNames() {
  const prevFetch = globalThis.fetch;
  const masterUrls: string[] = [];
  let masterPageReturned = false;

  const tvMaster = {
    id: 'mp-tv-2498',
    slug: 'samsung-qa65qn70h',
    name: 'Samsung QA65QN70H',
    brand: 'Samsung',
    model: 'QA65QN70H',
    category_id: 'cat-tvs',
    key_specs: { screen: '65 inch Neo QLED 4K' },
    metadata: { category_slug: 'tvs' },
    specifications: {
      category_slug: 'tvs',
      custom_fields: {
        panel_tech: 'Neo QLED',
        resolution: '4K',
        screen_size_inch: 65,
      },
    },
  };

  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url =
      typeof input === 'string'
        ? input
        : input instanceof URL
          ? input.toString()
          : input.url;
    const method = (init?.method ?? 'GET').toUpperCase();

    if (url.includes('/rest/v1/categories')) {
      return new Response(
        JSON.stringify([
          {
            id: 'cat-tvs',
            parent_id: null,
            name: 'Tivi',
            slug: 'tvs',
            icon: 'tv',
            display_order: 1,
          },
        ]),
        { status: 200, headers: { 'content-type': 'application/json' } }
      );
    }

    if (url.includes('/rest/v1/master_products')) {
      masterUrls.push(url);
      // Catalog entry helper checks item_id; fail gracefully so variant count fallback runs.
      if (url.includes('item_id')) {
        return new Response(
          JSON.stringify({ message: 'column item_id does not exist' }),
          { status: 400, headers: { 'content-type': 'application/json' } }
        );
      }
      if (masterPageReturned) {
        return new Response(JSON.stringify([]), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      masterPageReturned = true;
      return new Response(JSON.stringify([tvMaster]), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }

    if (url.includes('/rest/v1/products') && method === 'HEAD') {
      return new Response(null, {
        status: 200,
        headers: {
          'content-type': 'application/json',
          'content-range': '0-0/2',
        },
      });
    }
    if (url.includes('/rest/v1/merchants') && method === 'HEAD') {
      return new Response(null, {
        status: 200,
        headers: {
          'content-type': 'application/json',
          'content-range': '0-0/1',
        },
      });
    }
    if (url.includes('/rest/v1/price_history') && method === 'HEAD') {
      return new Response(null, {
        status: 200,
        headers: {
          'content-type': 'application/json',
          'content-range': '0-0/10',
        },
      });
    }
    if (url.includes('/rest/v1/reviews') && method === 'HEAD') {
      return new Response(null, {
        status: 200,
        headers: {
          'content-type': 'application/json',
          'content-range': '0-0/2',
        },
      });
    }
    if (url.includes('/rest/v1/review_flags') && method === 'HEAD') {
      return new Response(null, {
        status: 200,
        headers: {
          'content-type': 'application/json',
          'content-range': '0-0/0',
        },
      });
    }
    if (url.includes('/rest/v1/reviews') && method === 'GET') {
      return new Response(
        JSON.stringify([
          {
            id: 'rev-tv-2498',
            product_id: 'prod-tv-2498',
            author_name: 'Hung',
            rating_star: 5,
            comment: 'Bright Neo QLED screen and crisp HDR.',
            created_at: '2026-12-01T10:00:00.000Z',
            review_flags: [],
          },
          {
            id: 'rev-unclustered-2498',
            product_id: 'prod-unclustered-2498',
            author_name: 'Linh',
            rating_star: 4,
            comment: 'Braided HDMI cable works reliably at 4K120.',
            created_at: '2026-12-01T09:00:00.000Z',
            review_flags: [],
          },
        ]),
        { status: 200, headers: { 'content-type': 'application/json' } }
      );
    }
    if (
      url.includes('/rest/v1/products') &&
      method === 'GET' &&
      url.includes('id=in.')
    ) {
      return new Response(
        JSON.stringify([
          {
            id: 'prod-tv-2498',
            title: 'Smart Tivi Samsung Neo QLED 65 inch QA65QN70H Chinh Hang',
            cluster_id: 'mp-tv-2498',
          },
          {
            id: 'prod-unclustered-2498',
            title: 'Ugreen Braided HDMI 2.1 Cable 2m',
            cluster_id: null,
          },
        ]),
        { status: 200, headers: { 'content-type': 'application/json' } }
      );
    }

    return new Response(JSON.stringify([]), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
  }) as typeof fetch;

  try {
    const stats = await getRatePlatformStats();

    assert.ok(
      masterUrls.some((u) => u.includes('brand') && u.includes('key_specs')),
      'master_products select must include brand and key_specs'
    );

    const byId = new Map(stats.recentReviewsSample.map((r) => [r.id, r]));
    const tvReview = byId.get('rev-tv-2498');
    assert.ok(tvReview, 'Clustered TV review must be sampled');
    assert.equal(
      tvReview.productTitle,
      'Smart Tivi Samsung Neo QLED 65 inch QA65QN70H Chinh Hang'
    );
    assert.deepEqual(
      tvReview.productDisplayNames,
      buildLocalizedDisplayNames(tvMaster, { categorySlug: 'tvs' })
    );
    assert.deepEqual(tvReview.productDisplayNames, EXPECTED_TV_DISPLAY_NAMES);
    assert.equal(
      resolveRecentReviewProductTitle(tvReview, 'en'),
      EXPECTED_TV_DISPLAY_NAMES.en
    );

    const unclusteredReview = byId.get('rev-unclustered-2498');
    assert.ok(unclusteredReview, 'Unclustered listing review must be sampled');
    assert.equal(
      unclusteredReview.productTitle,
      'Ugreen Braided HDMI 2.1 Cable 2m'
    );
    assert.equal(unclusteredReview.productDisplayNames, undefined);
    assert.equal('productDisplayNames' in unclusteredReview, false);
    assert.equal(
      resolveRecentReviewProductTitle(unclusteredReview, 'en'),
      'Ugreen Braided HDMI 2.1 Cable 2m'
    );

    console.warn('  - getRatePlatformStats productDisplayNames cases passed');
  } finally {
    globalThis.fetch = prevFetch;
  }
}

async function testStatsRouteLocalizationAndNonMutation() {
  const cachedDisplayNames = Object.freeze({
    vi: EXPECTED_TV_DISPLAY_NAMES.vi,
    en: EXPECTED_TV_DISPLAY_NAMES.en,
    cs: EXPECTED_TV_DISPLAY_NAMES.cs,
  });

  const cachedTvReview = Object.freeze({
    id: 'rev-cached-tv',
    author_name: 'Minh',
    rating_star: 5,
    comment: 'Sharp panel and accurate color.',
    variation: null,
    created_at: '2026-12-01T10:00:00.000Z',
    reviewer_type: 'user' as const,
    upvotes: 2,
    downvotes: 0,
    report_count: 0,
    helpfulness_weight: 1,
    include_in_rating: true,
    criteria_ratings: Object.freeze({}),
    verdict: 'authentic',
    fake_probability: 0.02,
    flag_category: 'authentic' as const,
    reason: null,
    signals: null,
    productTitle: 'Smart Tivi Samsung Neo QLED 65 inch QA65QN70H Chinh Hang',
    productDisplayNames: cachedDisplayNames,
    masterSlug: 'samsung-qa65qn70h',
    masterId: 'mp-tv-2498',
    masterRouteHref: '/tvs/samsung-qa65qn70h',
  });

  const cachedUnclusteredReview = Object.freeze({
    id: 'rev-cached-unclustered',
    author_name: 'An',
    rating_star: 4,
    comment: 'Good everyday HDMI cable.',
    variation: null,
    created_at: '2026-12-01T08:00:00.000Z',
    reviewer_type: 'user' as const,
    upvotes: 0,
    downvotes: 0,
    report_count: 0,
    helpfulness_weight: 1,
    include_in_rating: true,
    criteria_ratings: Object.freeze({}),
    verdict: 'authentic',
    fake_probability: 0.05,
    flag_category: 'authentic' as const,
    reason: null,
    signals: null,
    productTitle: 'Ugreen Braided HDMI 2.1 Cable 2m',
    masterSlug: null,
    masterId: null,
    masterRouteHref: null,
  });

  const cachedStats: RatePlatformStats = Object.freeze({
    ...EMPTY_RATE_PLATFORM_STATS,
    masterProductsCount: 10,
    listingsCount: 20,
    totalReviewsCount: 2,
    recentReviewsSample: Object.freeze([
      cachedTvReview,
      cachedUnclusteredReview,
    ]) as unknown as RatePlatformStats['recentReviewsSample'],
  });

  let shouldThrow = false;
  const routePath = require.resolve('../stats/route');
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
        getCachedRatePlatformStats: async () => {
          if (shouldThrow) {
            throw new Error('Synthetic stats cache failure');
          }
          return cachedStats;
        },
      };
    }
    return origLoad.call(this, req, parent, isMain);
  };

  try {
    const isolatedRoute =
      require('../stats/route') as typeof import('../stats/route');

    interface StatsResponseBody {
      ok: boolean;
      error?: string;
      data: {
        recentReviewsSample: Array<{
          id: string;
          productTitle: string;
          productDisplayNames?: Record<string, string>;
          product_display_name: string;
        }>;
      };
    }

    const cases: Array<{
      label: string;
      call: () => Promise<Response>;
      expectedLoc: 'vi' | 'en' | 'cs';
    }> = [
      {
        label: 'locale=vi (NextRequest)',
        call: () =>
          isolatedRoute.GET(
            new NextRequest('http://localhost/api/v1/rate/stats?locale=vi')
          ),
        expectedLoc: 'vi',
      },
      {
        label: 'locale=en (NextRequest)',
        call: () =>
          isolatedRoute.GET(
            new NextRequest('http://localhost/api/v1/rate/stats?locale=en')
          ),
        expectedLoc: 'en',
      },
      {
        label: 'locale=cs (NextRequest)',
        call: () =>
          isolatedRoute.GET(
            new NextRequest('http://localhost/api/v1/rate/stats?locale=cs')
          ),
        expectedLoc: 'cs',
      },
      {
        label: 'omitted locale defaults to vi',
        call: () =>
          isolatedRoute.GET(
            new NextRequest('http://localhost/api/v1/rate/stats')
          ),
        expectedLoc: 'vi',
      },
      {
        label: 'invalid locale falls back to vi',
        call: () =>
          isolatedRoute.GET(
            new NextRequest('http://localhost/api/v1/rate/stats?locale=fr-FR')
          ),
        expectedLoc: 'vi',
      },
      {
        label: 'plain Request with locale=en',
        call: () =>
          isolatedRoute.GET(
            new Request('http://localhost/api/v1/rate/stats?locale=en')
          ),
        expectedLoc: 'en',
      },
      {
        label: '0-arg GET() defaults to vi',
        call: () => isolatedRoute.GET(),
        expectedLoc: 'vi',
      },
    ];

    for (const c of cases) {
      const res = await c.call();
      assert.equal(res.status, 200, `${c.label}: expected 200`);
      assert.equal(res.headers.get('access-control-allow-origin'), '*');
      assert.equal(
        res.headers.get('cache-control'),
        'public, s-maxage=60, stale-while-revalidate=300'
      );

      const body = (await res.json()) as StatsResponseBody;
      assert.equal(body.ok, true);
      assert.equal(body.data.recentReviewsSample.length, 2);

      const tvItem = body.data.recentReviewsSample[0]!;
      assert.equal(
        tvItem.productTitle,
        'Smart Tivi Samsung Neo QLED 65 inch QA65QN70H Chinh Hang',
        `${c.label}: raw productTitle preserved`
      );
      assert.deepEqual(tvItem.productDisplayNames, EXPECTED_TV_DISPLAY_NAMES);
      assert.equal(
        tvItem.product_display_name,
        EXPECTED_TV_DISPLAY_NAMES[c.expectedLoc],
        `${c.label}: localized product_display_name`
      );

      const unclusteredItem = body.data.recentReviewsSample[1]!;
      assert.equal(
        unclusteredItem.productTitle,
        'Ugreen Braided HDMI 2.1 Cable 2m'
      );
      assert.equal(unclusteredItem.productDisplayNames, undefined);
      assert.equal(
        unclusteredItem.product_display_name,
        'Ugreen Braided HDMI 2.1 Cable 2m'
      );
    }

    // Verify cached stats objects remained completely unmutated.
    assert.equal('product_display_name' in cachedTvReview, false);
    assert.equal('product_display_name' in cachedUnclusteredReview, false);
    assert.equal(
      cachedTvReview.productTitle,
      'Smart Tivi Samsung Neo QLED 65 inch QA65QN70H Chinh Hang'
    );
    assert.deepEqual(
      cachedTvReview.productDisplayNames,
      EXPECTED_TV_DISPLAY_NAMES
    );

    // Verify 500 error & CORS preservation on failure.
    shouldThrow = true;
    const origError = console.error;
    console.error = () => undefined;
    try {
      const errRes = await isolatedRoute.GET(
        new Request('http://localhost/api/v1/rate/stats?locale=en')
      );
      assert.equal(errRes.status, 500);
      assert.equal(errRes.headers.get('access-control-allow-origin'), '*');
      const errBody = (await errRes.json()) as { ok: boolean; error: string };
      assert.equal(errBody.ok, false);
      assert.equal(errBody.error, 'Failed to fetch platform stats');
    } finally {
      console.error = origError;
    }

    console.warn(
      '  - GET /api/v1/rate/stats localization and non-mutation cases passed'
    );
  } finally {
    modInternals._load = origLoad;
    delete require.cache[routePath];
  }
}

async function testGetRatePlatformStatsItemReviewDeduplication() {
  const prevFetch = globalThis.fetch;
  let fullMasterPageReturned = false;
  let linkMasterPageReturned = false;
  let itemsEndpointDown = false;

  const variantA = {
    id: 'mp-phone-256',
    slug: 'apple-iphone-16-pro-256gb',
    name: 'Apple iPhone 16 Pro 256GB',
    brand: 'Apple',
    model: 'iPhone 16 Pro',
    category_id: 'cat-phones',
    authentic_review_count: 10,
    metadata: { category_slug: 'smartphones' },
    specifications: { category_slug: 'smartphones' },
  };
  const variantB = {
    ...variantA,
    id: 'mp-phone-512',
    slug: 'apple-iphone-16-pro-512gb',
    name: 'Apple iPhone 16 Pro 512GB',
    authentic_review_count: 10,
  };
  const variantC = {
    ...variantA,
    id: 'mp-phone-1tb',
    slug: 'apple-iphone-16-pro-1024gb',
    name: 'Apple iPhone 16 Pro 1TB',
    authentic_review_count: 10,
  };
  const unlinkedPhone = {
    id: 'mp-phone-unlinked',
    slug: 'nothing-phone-2a',
    name: 'Nothing Phone (2a)',
    brand: 'Nothing',
    model: 'Phone (2a)',
    category_id: 'cat-phones',
    authentic_review_count: 4,
    metadata: { category_slug: 'smartphones' },
    specifications: { category_slug: 'smartphones' },
  };

  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url =
      typeof input === 'string'
        ? input
        : input instanceof URL
          ? input.toString()
          : input.url;
    const method = (init?.method ?? 'GET').toUpperCase();

    if (url.includes('/rest/v1/categories')) {
      return new Response(
        JSON.stringify([
          {
            id: 'cat-phones',
            parent_id: null,
            name: 'Dien thoai',
            slug: 'smartphones',
            icon: 'phone',
            display_order: 1,
          },
        ]),
        { status: 200, headers: { 'content-type': 'application/json' } }
      );
    }

    if (url.includes('/rest/v1/master_products')) {
      if (url.includes('item_id')) {
        if (linkMasterPageReturned) {
          return new Response(JSON.stringify([]), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          });
        }
        linkMasterPageReturned = true;
        return new Response(
          JSON.stringify([
            {
              id: 'mp-phone-256',
              item_id: '11111111-1111-4111-8111-111111111111',
            },
            {
              id: 'mp-phone-512',
              item_id: '11111111-1111-4111-8111-111111111111',
            },
            {
              id: 'mp-phone-1tb',
              item_id: '11111111-1111-4111-8111-111111111111',
            },
            { id: 'mp-phone-unlinked', item_id: null },
          ]),
          { status: 200, headers: { 'content-type': 'application/json' } }
        );
      }
      if (fullMasterPageReturned) {
        return new Response(JSON.stringify([]), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      fullMasterPageReturned = true;
      return new Response(
        JSON.stringify([variantA, variantB, variantC, unlinkedPhone]),
        { status: 200, headers: { 'content-type': 'application/json' } }
      );
    }

    if (url.includes('/rest/v1/items')) {
      if (itemsEndpointDown) {
        return new Response(
          JSON.stringify({ code: '57014', message: 'statement timeout' }),
          { status: 500, headers: { 'content-type': 'application/json' } }
        );
      }
      return new Response(
        JSON.stringify([
          {
            id: '11111111-1111-4111-8111-111111111111',
            authentic_review_count: 10,
          },
        ]),
        { status: 200, headers: { 'content-type': 'application/json' } }
      );
    }

    if (method === 'HEAD') {
      return new Response(null, {
        status: 200,
        headers: {
          'content-type': 'application/json',
          'content-range': '0-0/14',
        },
      });
    }

    return new Response(JSON.stringify([]), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
  }) as typeof fetch;

  try {
    const stats = await getRatePlatformStats();
    const phonesCat = stats.categoriesWithCounts.find(
      (c) => c.slug === 'smartphones'
    );
    assert.ok(phonesCat, 'smartphones category must exist in stats');
    assert.equal(
      phonesCat.productCount,
      2,
      '3 variants of 1 published Item + 1 unlinked master = 2 catalog entries'
    );
    assert.equal(
      phonesCat.authenticReviewCount,
      14,
      'Item review count (10) must be counted once across its 3 variants + unlinked master (4) = 14, never 34 (#4163)'
    );

    // When Item tables are unreadable, fallback must omit authenticReviewCount
    // rather than summing mirrored variant rows (which would overcount 34).
    fullMasterPageReturned = false;
    linkMasterPageReturned = false;
    itemsEndpointDown = true;
    const degradedStats = await getRatePlatformStats();
    const degradedPhones = degradedStats.categoriesWithCounts.find(
      (c) => c.slug === 'smartphones'
    );
    assert.ok(degradedPhones, 'smartphones category must exist on fallback');
    assert.equal(degradedPhones.productCount, 4);
    assert.equal(
      degradedPhones.authenticReviewCount,
      undefined,
      'Fallback must omit authenticReviewCount instead of double-counting sibling variants (#4163)'
    );
    assert.equal('authenticReviewCount' in degradedPhones, false);

    console.warn(
      '  - getRatePlatformStats Item authenticReviewCount deduplication passed'
    );
  } finally {
    globalThis.fetch = prevFetch;
  }
}

async function main() {
  console.warn('Stats & homepage review display_name test suite (#2498)');
  testResolveRecentReviewProductTitle();
  await testGetRatePlatformStatsDisplayNames();
  await testStatsRouteLocalizationAndNonMutation();
  await testGetRatePlatformStatsItemReviewDeduplication();
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
