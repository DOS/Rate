/**
 * Tests for additive localized `display_name` on public REST API v1 routes:
 * - `GET /api/v1/rate/lookup` (`masterProduct` and `suggestions`)
 * - `GET /api/v1/rate/products` (variant rows and `group=item` rows)
 * - `GET /api/v1/rate/products/[slug]` (`data.product`)
 * - `GET /api/v1/rate/item-size/[slug]` (`data.product`)
 * - `GET /api/v1/rate/compare` (`data[]`)
 * - `GET /api/v1/rate/deals` (`genuineDeals`, `fakeSaleTraps`, `priceSpreadLeaders`)
 * - `GET /api/v1/rate/leaderboard` (`items`, `podium_top_3`, `data.items`, `data.podium_top_3`)
 * - `GET /api/v1/rate/versus` (`overall_winner`, `product_a`, `product_b`)
 * - `GET /api/v1/rate/watchlist` (`items[slug]`)
 * - `GET /api/v1/rate/inspect` (`masterProduct` and `suggestions`)
 * - `GET /api/v1/rate/extension/lookup` (`masterProduct`)
 *
 * Verifies canonical `display_name` across `vi`, `en`, and `cs`, safe fallback
 * to `'vi'` for missing or invalid `?locale=`, preservation of raw `name`
 * (`productName` on `/deals`), and preservation of `null` `masterProduct`.
 */
import assert from 'node:assert/strict';
import { NextRequest } from 'next/server';
import { parseApiDisplayLocale, withApiDisplayName } from '../display-name';

process.env.NEXT_PUBLIC_SUPABASE_URL = 'https://stub.supabase.test';
process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY = 'anon-test-key';

const TV_FIXTURE = {
  id: '11111111-1111-4111-8111-111111112419',
  slug: 'samsung-qa65qn70h',
  name: 'Samsung QA65QN70H',
  brand: 'Samsung',
  model: 'QA65QN70H',
  status: 'published',
  rating_score: 4.7,
  user_rating_weighted: 4.7,
  average_rating: 4.7,
  total_reviews: 30,
  min_price: 25_990_000,
  max_price: 28_990_000,
  merchant_count: 3,
  screen_size_inch: 65,
  specifications: {
    category_slug: 'tvs',
    custom_fields: {
      panel_tech: 'Neo QLED',
      resolution: '4K',
      screen_size_inch: 65,
    },
  },
  key_specs: {},
};

const TV_FIXTURE_2 = {
  id: '55555555-5555-4555-8555-555555552444',
  slug: 'lg-oled55c4psa',
  name: 'LG OLED55C4PSA',
  brand: 'LG',
  model: 'OLED55C4PSA',
  status: 'published',
  rating_score: 4.3,
  user_rating_weighted: 4.3,
  average_rating: 4.3,
  total_reviews: 20,
  min_price: 29_990_000,
  max_price: 32_990_000,
  merchant_count: 3,
  screen_size_inch: 55,
  specifications: {
    category_slug: 'tvs',
    custom_fields: {
      panel_tech: 'OLED',
      resolution: '4K',
      screen_size_inch: 55,
    },
  },
  key_specs: {},
};

const COSMETICS_FIXTURE = {
  id: '22222222-2222-4222-8222-222222222419',
  slug: 'la-roche-posay-anthelios-uvmune-400',
  name: 'La Roche-Posay Anthelios UVMune 400',
  brand: 'La Roche-Posay',
  model: 'Anthelios UVMune 400',
  status: 'published',
  min_price: 420_000,
  max_price: 520_000,
  merchant_count: 4,
  specifications: {
    category_slug: 'cosmetics',
    custom_fields: {
      product_form: 'sunscreen',
      spf_pa: 'SPF 50+ PA++++',
      volume_ml_g: '50ml',
      skin_type: 'da_dau_mun',
    },
  },
  key_specs: {},
};

const SAVINGS_FIXTURE = {
  id: '33333333-3333-4333-8333-333333332419',
  slug: 'vietcombank-tiet-kiem-phat-loc',
  name: 'Vietcombank Tiết kiệm Phát Lộc',
  brand: 'Vietcombank',
  model: 'Phát Lộc',
  status: 'published',
  entity_type: 'service',
  min_price: 4.7,
  max_price: 4.7,
  merchant_count: 1,
  specifications: {
    category_slug: 'bank-savings',
    custom_fields: {
      tenor_months: 12,
      account_type: 'online',
    },
  },
  key_specs: {},
};

const EXPECTED_DISPLAY_NAMES = {
  tv: {
    vi: 'Tivi Samsung Neo QLED 4K 65 inch QA65QN70H',
    en: 'Samsung Neo QLED 4K 65" TV QA65QN70H',
    cs: 'Televize Samsung Neo QLED 4K 65" QA65QN70H',
  },
  tv2: {
    vi: 'Tivi LG OLED 4K 55 inch OLED55C4PSA',
    en: 'LG OLED 4K 55" TV OLED55C4PSA',
    cs: 'Televize LG OLED 4K 55" OLED55C4PSA',
  },
  cosmetics: {
    vi: 'Kem chống nắng La Roche-Posay Anthelios UVMune 400 SPF 50+ PA++++ 50ml',
    en: 'La Roche-Posay Anthelios UVMune 400 Sunscreen SPF 50+ PA++++ 50ml',
    cs: 'Opalovací krém La Roche-Posay Anthelios UVMune 400 SPF 50+ PA++++ 50ml',
  },
  savings: {
    vi: 'Vietcombank Tiết kiệm Phát Lộc 12 tháng Online',
    en: 'Vietcombank Tiết kiệm Phát Lộc 12 months Online',
    cs: 'Vietcombank Tiết kiệm Phát Lộc 12 měsíců Online',
  },
} as const;

let catalogRows: Array<Record<string, unknown>> = [];
let masterRows: Array<Record<string, unknown>> = [];
let itemRows: Array<Record<string, unknown>> = [];
let trustViewRows: Array<Record<string, unknown>> = [];

const postgrestWantedValues = (filter: string | null): string[] | null =>
  filter?.startsWith('eq.')
    ? [filter.slice(3)]
    : filter?.startsWith('in.(')
      ? filter
          .slice(4, -1)
          .split(',')
          .map((s) => s.replace(/^"|"$/g, ''))
      : null;

const jsonResponse = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json', 'content-range': '0-0/*' },
  });

async function testHelpers() {
  assert.equal(
    parseApiDisplayLocale(
      new NextRequest('http://localhost/api/v1/rate/lookup')
    ),
    'vi'
  );
  assert.equal(
    parseApiDisplayLocale(
      new NextRequest('http://localhost/api/v1/rate/lookup?locale=')
    ),
    'vi'
  );
  assert.equal(
    parseApiDisplayLocale(
      new NextRequest('http://localhost/api/v1/rate/lookup?locale=fr-FR')
    ),
    'vi'
  );
  assert.equal(
    parseApiDisplayLocale(
      new NextRequest('http://localhost/api/v1/rate/lookup?locale=en-US')
    ),
    'en'
  );
  assert.equal(
    parseApiDisplayLocale(
      new NextRequest('http://localhost/api/v1/rate/lookup?locale=CS')
    ),
    'cs'
  );

  // Plain Request and malformed URL objects are accepted directly without casting.
  assert.equal(
    parseApiDisplayLocale(new Request('http://localhost/api/v1/rate/deals')),
    'vi'
  );
  assert.equal(
    parseApiDisplayLocale(
      new Request('http://localhost/api/v1/rate/deals?locale=fr-FR')
    ),
    'vi'
  );
  assert.equal(
    parseApiDisplayLocale(
      new Request('http://localhost/api/v1/rate/deals?locale=vi')
    ),
    'vi'
  );
  assert.equal(
    parseApiDisplayLocale(
      new Request('http://localhost/api/v1/rate/deals?locale=en')
    ),
    'en'
  );
  assert.equal(
    parseApiDisplayLocale(
      new Request('http://localhost/api/v1/rate/deals?locale=cs')
    ),
    'cs'
  );
  assert.equal(
    parseApiDisplayLocale({ url: 'not a valid url' } as unknown as Request),
    'vi'
  );

  const rawTv = { ...TV_FIXTURE };
  const decorated = withApiDisplayName(rawTv, 'en');
  assert.equal(decorated.name, TV_FIXTURE.name);
  assert.equal(rawTv.name, TV_FIXTURE.name);
  assert.equal(decorated.display_name, EXPECTED_DISPLAY_NAMES.tv.en);
  console.warn(
    '  ✅ Display name helpers parse locales and keep raw name intact'
  );
}

async function testLookupRoute() {
  const lookupRoute = await import('../lookup/route');
  let ipCounter = 10;
  const callLookup = async (q: string, localeParam?: string) => {
    const query =
      localeParam === undefined
        ? `q=${encodeURIComponent(q)}`
        : `q=${encodeURIComponent(q)}&locale=${encodeURIComponent(localeParam)}`;
    ipCounter += 1;
    const res = await lookupRoute.GET(
      new NextRequest(`http://localhost/api/v1/rate/lookup?${query}`, {
        headers: { 'x-forwarded-for': `198.51.100.${ipCounter}` },
      })
    );
    assert.equal(res.status, 200);
    return (await res.json()) as {
      ok: boolean;
      data: {
        masterProduct:
          | (Record<string, unknown> & { name: string; display_name: string })
          | null;
        suggestions: Array<
          Record<string, unknown> & { name: string; display_name: string }
        >;
      };
    };
  };

  // TV masterProduct + cosmetics & savings suggestions across vi, en, cs
  masterRows = [TV_FIXTURE, COSMETICS_FIXTURE, SAVINGS_FIXTURE];
  catalogRows = [TV_FIXTURE, COSMETICS_FIXTURE, SAVINGS_FIXTURE];

  for (const loc of ['vi', 'en', 'cs'] as const) {
    // Keyword query populates both masterProduct (top match) and suggestions
    const body = await callLookup('Samsung QA65QN70H', loc);
    assert.ok(body.data.masterProduct);
    assert.equal(body.data.masterProduct.name, TV_FIXTURE.name);
    assert.equal(
      body.data.masterProduct.display_name,
      EXPECTED_DISPLAY_NAMES.tv[loc]
    );

    const bySlug = new Map(
      body.data.suggestions.map((s) => [String(s.slug), s])
    );
    const sugTv = bySlug.get(TV_FIXTURE.slug);
    const sugCosmetics = bySlug.get(COSMETICS_FIXTURE.slug);
    const sugSavings = bySlug.get(SAVINGS_FIXTURE.slug);
    assert.ok(sugTv && sugCosmetics && sugSavings);
    assert.equal(sugTv.name, TV_FIXTURE.name);
    assert.equal(sugTv.display_name, EXPECTED_DISPLAY_NAMES.tv[loc]);
    assert.equal(sugCosmetics.name, COSMETICS_FIXTURE.name);
    assert.equal(
      sugCosmetics.display_name,
      EXPECTED_DISPLAY_NAMES.cosmetics[loc]
    );
    assert.equal(sugSavings.name, SAVINGS_FIXTURE.name);
    assert.equal(sugSavings.display_name, EXPECTED_DISPLAY_NAMES.savings[loc]);
  }

  // Missing and invalid ?locale= default to 'vi'
  const missingLocale = await callLookup(COSMETICS_FIXTURE.slug);
  assert.equal(missingLocale.data.masterProduct?.name, COSMETICS_FIXTURE.name);
  assert.equal(
    missingLocale.data.masterProduct?.display_name,
    EXPECTED_DISPLAY_NAMES.cosmetics.vi
  );

  const invalidLocale = await callLookup(SAVINGS_FIXTURE.slug, 'de-DE');
  assert.equal(invalidLocale.data.masterProduct?.name, SAVINGS_FIXTURE.name);
  assert.equal(
    invalidLocale.data.masterProduct?.display_name,
    EXPECTED_DISPLAY_NAMES.savings.vi
  );

  // Null masterProduct stays null
  masterRows = [];
  catalogRows = [];
  const notFound = await callLookup('nonexistent-product-2419', 'en');
  assert.equal(notFound.data.masterProduct, null);
  assert.deepEqual(notFound.data.suggestions, []);

  console.warn('  ✅ GET /api/v1/rate/lookup exposes additive display_name');
}

async function testProductsListRoute() {
  const productsRoute = await import('../products/route');
  catalogRows = [TV_FIXTURE, COSMETICS_FIXTURE, SAVINGS_FIXTURE];
  masterRows = [TV_FIXTURE, COSMETICS_FIXTURE, SAVINGS_FIXTURE];

  for (const [queryLocale, expectedLoc] of [
    [undefined, 'vi'],
    ['invalid', 'vi'],
    ['vi', 'vi'],
    ['en', 'en'],
    ['cs', 'cs'],
  ] as const) {
    const qs = queryLocale
      ? `category=all&locale=${encodeURIComponent(queryLocale)}`
      : 'category=all';
    const res = await productsRoute.GET(
      new NextRequest(`http://localhost/api/v1/rate/products?${qs}`)
    );
    assert.equal(res.status, 200);
    const body = (await res.json()) as {
      ok: boolean;
      data: Array<{ slug: string; name: string; display_name: string }>;
    };
    assert.equal(body.ok, true);
    assert.equal(body.data.length, 3);
    const bySlug = new Map(body.data.map((p) => [p.slug, p]));

    const tv = bySlug.get(TV_FIXTURE.slug)!;
    assert.equal(tv.name, TV_FIXTURE.name);
    assert.equal(tv.display_name, EXPECTED_DISPLAY_NAMES.tv[expectedLoc]);

    const cosmetics = bySlug.get(COSMETICS_FIXTURE.slug)!;
    assert.equal(cosmetics.name, COSMETICS_FIXTURE.name);
    assert.equal(
      cosmetics.display_name,
      EXPECTED_DISPLAY_NAMES.cosmetics[expectedLoc]
    );

    const savings = bySlug.get(SAVINGS_FIXTURE.slug)!;
    assert.equal(savings.name, SAVINGS_FIXTURE.name);
    assert.equal(
      savings.display_name,
      EXPECTED_DISPLAY_NAMES.savings[expectedLoc]
    );
  }

  // group=item also receives additive display_name while preserving raw name
  itemRows = [
    {
      id: '44444444-4444-4444-8444-444444442419',
      item_key: 'samsung:qa65qn70h',
      slug: 'samsung-qa65qn70h',
      name: 'Samsung QA65QN70H',
      brand: 'Samsung',
      model: 'QA65QN70H',
      category_id: 'cat-tvs',
      default_variant_id: TV_FIXTURE.id,
      min_price: 25_990_000,
      max_price: 28_990_000,
      price_variant_count: 1,
      merchant_count: 3,
      listing_count: 3,
      unknown_variant_listing_count: 0,
      updated_at: '2026-12-01T00:00:00Z',
    },
  ];
  const itemRes = await productsRoute.GET(
    new NextRequest(
      'http://localhost/api/v1/rate/products?category=tvs&group=item&locale=en'
    )
  );
  assert.equal(itemRes.status, 200);
  const itemBody = (await itemRes.json()) as {
    ok: boolean;
    group: string;
    data: Array<{ slug: string; name: string; display_name: string }>;
  };
  assert.equal(itemBody.group, 'item');
  assert.equal(itemBody.data[0]?.name, 'Samsung QA65QN70H');
  assert.equal(
    itemBody.data[0]?.display_name,
    'Samsung Neo QLED 65" TV QA65QN70H'
  );
  itemRows = [];

  console.warn('  ✅ GET /api/v1/rate/products exposes additive display_name');
}

async function testProductDetailRoute() {
  const detailRoute = await import('../products/[slug]/route');
  masterRows = [TV_FIXTURE, COSMETICS_FIXTURE, SAVINGS_FIXTURE];

  const fixtures = [
    { row: TV_FIXTURE, expected: EXPECTED_DISPLAY_NAMES.tv },
    { row: COSMETICS_FIXTURE, expected: EXPECTED_DISPLAY_NAMES.cosmetics },
    { row: SAVINGS_FIXTURE, expected: EXPECTED_DISPLAY_NAMES.savings },
  ] as const;

  for (const { row, expected } of fixtures) {
    for (const [queryLocale, expectedLoc] of [
      [undefined, 'vi'],
      ['xx', 'vi'],
      ['vi', 'vi'],
      ['en', 'en'],
      ['cs', 'cs'],
    ] as const) {
      const qs = queryLocale
        ? `?locale=${encodeURIComponent(queryLocale)}`
        : '';
      const res = await detailRoute.GET(
        new NextRequest(
          `http://localhost/api/v1/rate/products/${row.slug}${qs}`
        ),
        { params: Promise.resolve({ slug: row.slug }) } as never
      );
      assert.equal(res.status, 200);
      const body = (await res.json()) as {
        ok: boolean;
        data: { product: { name: string; display_name: string } };
      };
      assert.equal(body.ok, true);
      assert.equal(body.data.product.name, row.name);
      assert.equal(body.data.product.display_name, expected[expectedLoc]);
    }
  }

  console.warn(
    '  ✅ GET /api/v1/rate/products/[slug] exposes additive display_name'
  );
}

async function testCompareRoute() {
  const compareRoute = await import('../compare/route');
  masterRows = [TV_FIXTURE, TV_FIXTURE_2, COSMETICS_FIXTURE, SAVINGS_FIXTURE];

  for (const [queryLocale, expectedLoc] of [
    [undefined, 'vi'],
    ['xx', 'vi'],
    ['vi', 'vi'],
    ['en', 'en'],
    ['cs', 'cs'],
  ] as const) {
    const qs = queryLocale
      ? `slugs=${TV_FIXTURE.slug},${TV_FIXTURE_2.slug}&locale=${encodeURIComponent(queryLocale)}`
      : `slugs=${TV_FIXTURE.slug},${TV_FIXTURE_2.slug}`;
    const res = await compareRoute.GET(
      new NextRequest(`http://localhost/api/v1/rate/compare?${qs}`)
    );
    assert.equal(res.status, 200);
    const body = (await res.json()) as {
      ok: boolean;
      data: Array<{ slug: string; name: string; display_name: string }>;
    };
    assert.equal(body.ok, true);
    assert.equal(body.data.length, 2);
    const bySlug = new Map(body.data.map((p) => [p.slug, p]));
    assert.equal(bySlug.get(TV_FIXTURE.slug)?.name, TV_FIXTURE.name);
    assert.equal(
      bySlug.get(TV_FIXTURE.slug)?.display_name,
      EXPECTED_DISPLAY_NAMES.tv[expectedLoc]
    );
    assert.equal(bySlug.get(TV_FIXTURE_2.slug)?.name, TV_FIXTURE_2.name);
    assert.equal(
      bySlug.get(TV_FIXTURE_2.slug)?.display_name,
      EXPECTED_DISPLAY_NAMES.tv2[expectedLoc]
    );
  }

  for (const { row, expected } of [
    { row: COSMETICS_FIXTURE, expected: EXPECTED_DISPLAY_NAMES.cosmetics },
    { row: SAVINGS_FIXTURE, expected: EXPECTED_DISPLAY_NAMES.savings },
  ] as const) {
    const res = await compareRoute.GET(
      new NextRequest(
        `http://localhost/api/v1/rate/compare?slugs=${row.slug}&locale=en`
      )
    );
    assert.equal(res.status, 200);
    const body = (await res.json()) as {
      data: Array<{ name: string; display_name: string }>;
    };
    assert.equal(body.data[0]?.name, row.name);
    assert.equal(body.data[0]?.display_name, expected.en);
  }

  console.warn('  ✅ GET /api/v1/rate/compare exposes additive display_name');
}

async function testDealsRoute() {
  const dealsRoute = await import('../deals/route');
  catalogRows = [TV_FIXTURE];
  masterRows = [TV_FIXTURE];
  trustViewRows = [
    {
      id: 'deal-offer-1',
      cluster_id: TV_FIXTURE.id,
      merchant_id: 'm-1',
      platform: 'shopee',
      title: TV_FIXTURE.name,
      price_current: 23_000_000,
      price_original: 25_000_000,
      currency: 'VND',
      stock: 10,
      rating_star: 4.8,
      rating_count: 50,
      url: 'https://shopee.vn/product/1/101',
      merchant_name: 'Shopee Mall',
      merchant_is_official: true,
      threat_risk_score: 5,
      dosafe_risk_score: 5,
      review_risk_score: 5,
    },
    {
      id: 'deal-offer-2',
      cluster_id: TV_FIXTURE.id,
      merchant_id: 'm-2',
      platform: 'lazada',
      title: TV_FIXTURE.name,
      price_current: 26_000_000,
      price_original: null,
      currency: 'VND',
      stock: 8,
      rating_star: 4.7,
      rating_count: 40,
      url: 'https://lazada.vn/products/p-102.html',
      merchant_name: 'Lazada Mall',
      merchant_is_official: true,
      threat_risk_score: 5,
      dosafe_risk_score: 5,
      review_risk_score: 5,
    },
    {
      id: 'deal-offer-3',
      cluster_id: TV_FIXTURE.id,
      merchant_id: 'm-3',
      platform: 'tiki',
      title: TV_FIXTURE.name,
      price_current: 27_000_000,
      price_original: 32_000_000,
      currency: 'VND',
      stock: 5,
      rating_star: 4.5,
      rating_count: 30,
      url: 'https://tiki.vn/product-p103.html',
      merchant_name: 'Tiki Store',
      merchant_is_official: false,
      threat_risk_score: 5,
      dosafe_risk_score: 5,
      review_risk_score: 5,
    },
  ];

  try {
    for (const [queryLocale, expectedLoc] of [
      [undefined, 'vi'],
      ['invalid', 'vi'],
      ['vi', 'vi'],
      ['en', 'en'],
      ['cs', 'cs'],
    ] as const) {
      const qs = queryLocale
        ? `category=tvs&locale=${encodeURIComponent(queryLocale)}`
        : 'category=tvs';
      const res = await dealsRoute.GET(
        new NextRequest(`http://localhost/api/v1/rate/deals?${qs}`)
      );
      assert.equal(res.status, 200);
      const body = (await res.json()) as {
        ok: boolean;
        data: {
          genuineDeals: Array<{ productName: string; display_name: string }>;
          fakeSaleTraps: Array<{ productName: string; display_name: string }>;
          priceSpreadLeaders: Array<{
            productName: string;
            display_name: string;
          }>;
        };
      };
      assert.equal(body.ok, true);
      assert.equal(body.data.genuineDeals.length, 1);
      assert.equal(body.data.fakeSaleTraps.length, 1);
      assert.equal(body.data.priceSpreadLeaders.length, 1);
      for (const item of [
        body.data.genuineDeals[0]!,
        body.data.fakeSaleTraps[0]!,
        body.data.priceSpreadLeaders[0]!,
      ]) {
        assert.equal(item.productName, TV_FIXTURE.name);
        assert.equal(item.display_name, EXPECTED_DISPLAY_NAMES.tv[expectedLoc]);
      }
    }
  } finally {
    trustViewRows = [];
  }

  console.warn('  ✅ GET /api/v1/rate/deals exposes additive display_name');
}

async function testLeaderboardRoute() {
  const leaderboardRoute = await import('../leaderboard/route');
  const ratedCosmetics = {
    ...COSMETICS_FIXTURE,
    rating_score: 4.5,
    user_rating_weighted: 4.5,
    average_rating: 4.5,
    total_reviews: 20,
  };
  const ratedSavings = {
    ...SAVINGS_FIXTURE,
    rating_score: 4.4,
    user_rating_weighted: 4.4,
    average_rating: 4.4,
    total_reviews: 15,
  };
  catalogRows = [TV_FIXTURE, ratedCosmetics, ratedSavings];
  masterRows = [TV_FIXTURE, ratedCosmetics, ratedSavings];

  for (const [queryLocale, expectedLoc] of [
    [undefined, 'vi'],
    ['bad-loc', 'vi'],
    ['vi', 'vi'],
    ['en', 'en'],
    ['cs', 'cs'],
  ] as const) {
    const qs = queryLocale
      ? `category=all&locale=${encodeURIComponent(queryLocale)}`
      : 'category=all';
    const res = await leaderboardRoute.GET(
      new NextRequest(`http://localhost/api/v1/rate/leaderboard?${qs}`)
    );
    assert.equal(res.status, 200);
    const body = (await res.json()) as {
      ok: boolean;
      items: Array<{ slug: string; name: string; display_name: string }>;
      podium_top_3: Array<{ slug: string; name: string; display_name: string }>;
      data: {
        items: Array<{ slug: string; name: string; display_name: string }>;
        podium_top_3: Array<{
          slug: string;
          name: string;
          display_name: string;
        }>;
      };
    };
    assert.equal(body.ok, true);
    assert.equal(body.items.length, 3);
    assert.equal(body.podium_top_3.length, 3);
    for (const list of [
      body.items,
      body.podium_top_3,
      body.data.items,
      body.data.podium_top_3,
    ]) {
      const bySlug = new Map(list.map((entry) => [entry.slug, entry]));
      assert.equal(bySlug.get(TV_FIXTURE.slug)?.name, TV_FIXTURE.name);
      assert.equal(
        bySlug.get(TV_FIXTURE.slug)?.display_name,
        EXPECTED_DISPLAY_NAMES.tv[expectedLoc]
      );
      assert.equal(
        bySlug.get(COSMETICS_FIXTURE.slug)?.name,
        COSMETICS_FIXTURE.name
      );
      assert.equal(
        bySlug.get(COSMETICS_FIXTURE.slug)?.display_name,
        EXPECTED_DISPLAY_NAMES.cosmetics[expectedLoc]
      );
      assert.equal(
        bySlug.get(SAVINGS_FIXTURE.slug)?.name,
        SAVINGS_FIXTURE.name
      );
      assert.equal(
        bySlug.get(SAVINGS_FIXTURE.slug)?.display_name,
        EXPECTED_DISPLAY_NAMES.savings[expectedLoc]
      );
    }
  }

  console.warn(
    '  ✅ GET /api/v1/rate/leaderboard exposes additive display_name'
  );
}

async function testVersusRoute() {
  const versusRoute = await import('../versus/route');
  masterRows = [TV_FIXTURE, TV_FIXTURE_2];

  for (const [queryLocale, expectedLoc] of [
    [undefined, 'vi'],
    ['pt-BR', 'vi'],
    ['vi', 'vi'],
    ['en', 'en'],
    ['cs', 'cs'],
  ] as const) {
    const qs = queryLocale
      ? `pair=${TV_FIXTURE.slug}-vs-${TV_FIXTURE_2.slug}&locale=${encodeURIComponent(queryLocale)}`
      : `pair=${TV_FIXTURE.slug}-vs-${TV_FIXTURE_2.slug}`;
    const res = await versusRoute.GET(
      new NextRequest(`http://localhost/api/v1/rate/versus?${qs}`)
    );
    assert.equal(res.status, 200);
    const body = (await res.json()) as {
      ok: boolean;
      overall_winner: { slug: string; name: string; display_name: string };
      product_a: { slug: string; name: string; display_name: string };
      product_b: { slug: string; name: string; display_name: string };
    };
    assert.equal(body.ok, true);
    const sideBySlug = new Map([
      [body.product_a.slug, body.product_a],
      [body.product_b.slug, body.product_b],
    ]);
    assert.equal(sideBySlug.get(TV_FIXTURE.slug)?.name, TV_FIXTURE.name);
    assert.equal(
      sideBySlug.get(TV_FIXTURE.slug)?.display_name,
      EXPECTED_DISPLAY_NAMES.tv[expectedLoc]
    );
    assert.equal(sideBySlug.get(TV_FIXTURE_2.slug)?.name, TV_FIXTURE_2.name);
    assert.equal(
      sideBySlug.get(TV_FIXTURE_2.slug)?.display_name,
      EXPECTED_DISPLAY_NAMES.tv2[expectedLoc]
    );
    assert.equal(body.overall_winner.slug, TV_FIXTURE.slug);
    assert.equal(body.overall_winner.name, TV_FIXTURE.name);
    assert.equal(
      body.overall_winner.display_name,
      EXPECTED_DISPLAY_NAMES.tv[expectedLoc]
    );
  }

  console.warn('  ✅ GET /api/v1/rate/versus exposes additive display_name');
}

async function testWatchlistRoute() {
  const watchlistRoute = await import('../watchlist/route');
  masterRows = [TV_FIXTURE, COSMETICS_FIXTURE, SAVINGS_FIXTURE];

  for (const [queryLocale, expectedLoc] of [
    [undefined, 'vi'],
    ['es-ES', 'vi'],
    ['vi', 'vi'],
    ['en', 'en'],
    ['cs', 'cs'],
  ] as const) {
    const slugs = `${TV_FIXTURE.slug},${COSMETICS_FIXTURE.slug},${SAVINGS_FIXTURE.slug}`;
    const qs = queryLocale
      ? `slugs=${slugs}&locale=${encodeURIComponent(queryLocale)}`
      : `slugs=${slugs}`;
    const res = await watchlistRoute.GET(
      new NextRequest(`http://localhost/api/v1/rate/watchlist?${qs}`)
    );
    assert.equal(res.status, 200);
    const body = (await res.json()) as {
      ok: boolean;
      items: Record<
        string,
        {
          name: string;
          display_name: string;
          display_names?: Record<string, string>;
        }
      >;
    };
    assert.equal(body.ok, true);
    assert.equal(body.items[TV_FIXTURE.slug]?.name, TV_FIXTURE.name);
    assert.equal(
      body.items[TV_FIXTURE.slug]?.display_name,
      EXPECTED_DISPLAY_NAMES.tv[expectedLoc]
    );
    assert.equal(
      body.items[TV_FIXTURE.slug]?.display_names?.en,
      EXPECTED_DISPLAY_NAMES.tv.en
    );
    assert.equal(
      body.items[COSMETICS_FIXTURE.slug]?.name,
      COSMETICS_FIXTURE.name
    );
    assert.equal(
      body.items[COSMETICS_FIXTURE.slug]?.display_name,
      EXPECTED_DISPLAY_NAMES.cosmetics[expectedLoc]
    );
    assert.equal(body.items[SAVINGS_FIXTURE.slug]?.name, SAVINGS_FIXTURE.name);
    assert.equal(
      body.items[SAVINGS_FIXTURE.slug]?.display_name,
      EXPECTED_DISPLAY_NAMES.savings[expectedLoc]
    );
  }

  console.warn('  ✅ GET /api/v1/rate/watchlist exposes additive display_name');
}

async function testInspectRoute() {
  const inspectRoute = await import('../inspect/route');
  let ipCounter = 110;
  const callInspect = async (q: string, localeParam?: string) => {
    const qs =
      localeParam === undefined
        ? `q=${encodeURIComponent(q)}`
        : `q=${encodeURIComponent(q)}&locale=${encodeURIComponent(localeParam)}`;
    ipCounter += 1;
    const res = await inspectRoute.GET(
      new NextRequest(`http://localhost/api/v1/rate/inspect?${qs}`, {
        headers: { 'x-forwarded-for': `198.51.100.${ipCounter}` },
      })
    );
    assert.equal(res.status, 200);
    return (await res.json()) as {
      ok: boolean;
      data: {
        masterProduct:
          | (Record<string, unknown> & { name: string; display_name: string })
          | null;
        suggestions: Array<
          Record<string, unknown> & { name: string; display_name: string }
        >;
      };
    };
  };

  masterRows = [TV_FIXTURE, COSMETICS_FIXTURE, SAVINGS_FIXTURE];
  catalogRows = [TV_FIXTURE, COSMETICS_FIXTURE, SAVINGS_FIXTURE];

  for (const [queryLocale, expectedLoc] of [
    [undefined, 'vi'],
    ['ja-JP', 'vi'],
    ['vi', 'vi'],
    ['en', 'en'],
    ['cs', 'cs'],
  ] as const) {
    const body = await callInspect('Samsung QA65QN70H', queryLocale);
    assert.ok(body.data.masterProduct);
    assert.equal(body.data.masterProduct.name, TV_FIXTURE.name);
    assert.equal(
      body.data.masterProduct.display_name,
      EXPECTED_DISPLAY_NAMES.tv[expectedLoc]
    );

    const bySlug = new Map(
      body.data.suggestions.map((s) => [String(s.slug), s])
    );
    assert.equal(bySlug.get(TV_FIXTURE.slug)?.name, TV_FIXTURE.name);
    assert.equal(
      bySlug.get(TV_FIXTURE.slug)?.display_name,
      EXPECTED_DISPLAY_NAMES.tv[expectedLoc]
    );
    assert.equal(
      bySlug.get(COSMETICS_FIXTURE.slug)?.name,
      COSMETICS_FIXTURE.name
    );
    assert.equal(
      bySlug.get(COSMETICS_FIXTURE.slug)?.display_name,
      EXPECTED_DISPLAY_NAMES.cosmetics[expectedLoc]
    );
    assert.equal(bySlug.get(SAVINGS_FIXTURE.slug)?.name, SAVINGS_FIXTURE.name);
    assert.equal(
      bySlug.get(SAVINGS_FIXTURE.slug)?.display_name,
      EXPECTED_DISPLAY_NAMES.savings[expectedLoc]
    );
  }

  masterRows = [];
  catalogRows = [];
  const notFound = await callInspect('nonexistent-product-2444', 'en');
  assert.equal(notFound.data.masterProduct, null);
  assert.deepEqual(notFound.data.suggestions, []);

  console.warn('  ✅ GET /api/v1/rate/inspect exposes additive display_name');
}

async function testExtensionLookupRoute() {
  const extLookupRoute = await import('../extension/lookup/route');
  let ipCounter = 150;
  const callExtLookup = async (title: string, localeParam?: string) => {
    const qs =
      localeParam === undefined
        ? `title=${encodeURIComponent(title)}&mode=pill`
        : `title=${encodeURIComponent(title)}&mode=pill&locale=${encodeURIComponent(localeParam)}`;
    ipCounter += 1;
    const res = await extLookupRoute.GET(
      new NextRequest(`http://localhost/api/v1/rate/extension/lookup?${qs}`, {
        headers: { 'x-forwarded-for': `198.51.100.${ipCounter}` },
      })
    );
    assert.equal(res.status, 200);
    return (await res.json()) as {
      ok: boolean;
      data: {
        masterProduct:
          | (Record<string, unknown> & { name: string; display_name: string })
          | null;
      };
    };
  };

  for (const { fixture, expected } of [
    { fixture: TV_FIXTURE, expected: EXPECTED_DISPLAY_NAMES.tv },
    { fixture: COSMETICS_FIXTURE, expected: EXPECTED_DISPLAY_NAMES.cosmetics },
    { fixture: SAVINGS_FIXTURE, expected: EXPECTED_DISPLAY_NAMES.savings },
  ] as const) {
    catalogRows = [fixture];
    masterRows = [fixture];
    for (const [queryLocale, expectedLoc] of [
      [undefined, 'vi'],
      ['invalid', 'vi'],
      ['vi', 'vi'],
      ['en', 'en'],
      ['cs', 'cs'],
    ] as const) {
      const body = await callExtLookup(fixture.name, queryLocale);
      assert.ok(body.data.masterProduct);
      assert.equal(body.data.masterProduct.name, fixture.name);
      assert.equal(body.data.masterProduct.display_name, expected[expectedLoc]);
    }
  }

  catalogRows = [];
  masterRows = [];
  const missing = await callExtLookup('Unknown Model XYZ 2444', 'en');
  assert.equal(missing.data.masterProduct, null);

  console.warn(
    '  ✅ GET /api/v1/rate/extension/lookup exposes additive display_name'
  );
}

async function testItemSizeRoute() {
  const itemSizeRoute = await import('../item-size/[slug]/route');
  const prevFlag = process.env.RATE_ITEM_MODEL;
  process.env.RATE_ITEM_MODEL = '1';

  const TV_ITEM_ID = '66666666-6666-4666-8666-666666662456';
  const PHONE_ITEM_ID = '77777777-7777-4777-8777-777777772456';
  const TV_VARIANT = {
    ...TV_FIXTURE,
    id: '88888888-8888-4888-8888-888888882456',
    slug: 'samsung-qa65qn70h-65inch',
    item_id: TV_ITEM_ID,
    variant_key: '65inch',
    variant_name: '65 inch',
    model_key: 'qa65qn70h',
    display_order: 1,
  };
  const PHONE_VARIANT = {
    id: '99999999-9999-4999-8999-999999992456',
    slug: 'apple-iphone-16-128gb',
    name: 'Apple iPhone 16 128GB',
    brand: 'Apple',
    model: 'iPhone 16',
    model_key: 'iphone-16',
    status: 'published',
    item_id: PHONE_ITEM_ID,
    variant_key: '128gb',
    variant_name: '128GB',
    storage_gb: 128,
    min_price: 20_990_000,
    max_price: 22_990_000,
    merchant_count: 2,
    display_order: 1,
    specifications: { category_slug: 'smartphones' },
    key_specs: {},
  };

  itemRows = [
    {
      id: TV_ITEM_ID,
      item_key: 'samsung:qa65qn70h',
      slug: 'samsung-qa65qn70h',
      name: 'Samsung QA65QN70H',
      brand: 'Samsung',
      model: 'QA65QN70H',
      category_id: 'cat-tvs',
      default_variant_id: TV_VARIANT.id,
      status: 'published',
    },
    {
      id: PHONE_ITEM_ID,
      item_key: 'apple:iphone-16',
      slug: 'apple-iphone-16',
      name: 'Apple iPhone 16',
      brand: 'Apple',
      model: 'iPhone 16',
      category_id: 'cat-phones',
      default_variant_id: PHONE_VARIANT.id,
      status: 'published',
    },
  ];
  masterRows = [TV_VARIANT, PHONE_VARIANT];

  try {
    for (const [queryLocale, expectedLoc] of [
      [undefined, 'vi'],
      ['fr-FR', 'vi'],
      ['vi', 'vi'],
      ['en', 'en'],
      ['cs', 'cs'],
    ] as const) {
      const qs = queryLocale
        ? `?locale=${encodeURIComponent(queryLocale)}`
        : '';
      const res = await itemSizeRoute.GET(
        new Request(
          `http://localhost/api/v1/rate/item-size/${TV_VARIANT.slug}${qs}`
        ),
        { params: Promise.resolve({ slug: TV_VARIANT.slug }) }
      );
      assert.equal(res.status, 200);
      const body = (await res.json()) as {
        ok: boolean;
        data: {
          product: {
            name: string;
            display_name: string;
            display_names?: Record<string, string>;
          };
        };
      };
      assert.equal(body.ok, true);
      assert.equal(body.data.product.name, TV_VARIANT.name);
      assert.equal(
        body.data.product.display_name,
        EXPECTED_DISPLAY_NAMES.tv[expectedLoc]
      );
      assert.equal(
        body.data.product.display_names?.en,
        EXPECTED_DISPLAY_NAMES.tv.en
      );
    }

    // Unsupported display categories safely fall back to raw product.name.
    const phoneRes = await itemSizeRoute.GET(
      new Request(
        `http://localhost/api/v1/rate/item-size/${PHONE_VARIANT.slug}?locale=en`
      ),
      { params: Promise.resolve({ slug: PHONE_VARIANT.slug }) }
    );
    assert.equal(phoneRes.status, 200);
    const phoneBody = (await phoneRes.json()) as {
      ok: boolean;
      data: { product: { name: string; display_name: string } };
    };
    assert.equal(phoneBody.data.product.name, PHONE_VARIANT.name);
    assert.equal(phoneBody.data.product.display_name, PHONE_VARIANT.name);
  } finally {
    itemRows = [];
    masterRows = [];
    if (prevFlag === undefined) delete process.env.RATE_ITEM_MODEL;
    else process.env.RATE_ITEM_MODEL = prevFlag;
  }

  console.warn(
    '  ✅ GET /api/v1/rate/item-size/[slug] exposes additive display_name'
  );
}

async function main() {
  const prevFetch = globalThis.fetch;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(
      typeof input === 'string'
        ? input
        : input instanceof URL
          ? input.href
          : input.url
    );
    const { pathname, searchParams } = url;
    if (pathname === '/rest/v1/categories') {
      return jsonResponse(200, [{ id: 'cat-tvs' }]);
    }
    if (pathname === '/rest/v1/rpc/search_master_products') {
      const args = typeof init?.body === 'string' ? JSON.parse(init.body) : {};
      const from = Number(args.p_offset ?? 0);
      const limit = Number(args.p_limit ?? 200);
      return jsonResponse(200, catalogRows.slice(from, from + limit));
    }
    if (pathname === '/rest/v1/items') {
      if (Number(searchParams.get('offset') ?? 0) > 0) {
        return jsonResponse(200, []);
      }
      if (searchParams.get('metadata')) {
        return jsonResponse(200, []);
      }
      const wantedSlugs = postgrestWantedValues(searchParams.get('slug'));
      const wantedIds = postgrestWantedValues(searchParams.get('id'));
      return jsonResponse(
        200,
        itemRows.filter((row) => {
          if (wantedSlugs && !wantedSlugs.includes(String(row.slug ?? ''))) {
            return false;
          }
          if (wantedIds && !wantedIds.includes(String(row.id ?? ''))) {
            return false;
          }
          return true;
        })
      );
    }
    if (pathname === '/rest/v1/master_products') {
      if (Number(searchParams.get('offset') ?? 0) > 0) {
        return jsonResponse(200, []);
      }
      const wantedSlugs = postgrestWantedValues(searchParams.get('slug'));
      const wantedIds = postgrestWantedValues(searchParams.get('id'));
      const wantedItemIds = postgrestWantedValues(searchParams.get('item_id'));
      return jsonResponse(
        200,
        masterRows.filter((row) => {
          if (wantedSlugs && !wantedSlugs.includes(String(row.slug ?? ''))) {
            return false;
          }
          if (wantedIds && !wantedIds.includes(String(row.id ?? ''))) {
            return false;
          }
          if (
            wantedItemIds &&
            !wantedItemIds.includes(String(row.item_id ?? ''))
          ) {
            return false;
          }
          return true;
        })
      );
    }
    if (pathname === '/rest/v1/v_products_with_merchant_trust') {
      const wantedClusters = postgrestWantedValues(
        searchParams.get('cluster_id')
      );
      const filtered = wantedClusters
        ? trustViewRows.filter((row) =>
            wantedClusters.includes(String(row.cluster_id ?? ''))
          )
        : trustViewRows;
      const from = Number(searchParams.get('offset') ?? 0);
      const size = Number(searchParams.get('limit') ?? filtered.length);
      return jsonResponse(200, filtered.slice(from, from + size));
    }
    return jsonResponse(200, []);
  }) as typeof fetch;

  try {
    console.warn('🧪 API v1 display_name test suite (#2419, #2444)');
    await testHelpers();
    await testLookupRoute();
    await testProductsListRoute();
    await testProductDetailRoute();
    await testCompareRoute();
    await testDealsRoute();
    await testLeaderboardRoute();
    await testVersusRoute();
    await testWatchlistRoute();
    await testInspectRoute();
    await testExtensionLookupRoute();
    await testItemSizeRoute();
  } finally {
    globalThis.fetch = prevFetch;
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
