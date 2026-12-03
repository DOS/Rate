/**
 * Tests for additive localized `display_name` on public REST API v1 routes:
 * - `GET /api/v1/rate/lookup` (`masterProduct` and `suggestions`)
 * - `GET /api/v1/rate/products` (variant rows and `group=item` rows)
 * - `GET /api/v1/rate/products/[slug]` (`data.product`)
 *
 * Verifies canonical `display_name` across `vi`, `en`, and `cs`, safe fallback
 * to `'vi'` for missing or invalid `?locale=`, preservation of raw `name`,
 * and preservation of `null` `masterProduct`.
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
  assert.equal(itemBody.data[0]?.display_name, 'Samsung 65" TV QA65QN70H');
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
    return jsonResponse(200, []);
  }) as typeof fetch;

  try {
    console.warn('🧪 API v1 display_name test suite (#2419)');
    await testHelpers();
    await testLookupRoute();
    await testProductsListRoute();
    await testProductDetailRoute();
  } finally {
    globalThis.fetch = prevFetch;
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
