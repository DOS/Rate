/**
 * Adversarial guard tests for:
 * - apps/web/src/app/api/v1/rate/deals/route.ts
 * - apps/web/src/app/api/v1/rate/lookup/route.ts
 * - apps/web/src/app/api/v1/rate/combo-cart/route.ts
 * - apps/web/src/app/api/v1/rate/item-size/[slug]/route.ts
 * - apps/web/src/app/api/v1/rate/display-name.ts
 *
 * Verifies Next.js App Router export surface, prototype pollution immunity,
 * revoked Proxy safety, sparse array dense own-index scanning (createHoleWatch),
 * -0/non-finite number normalization, lone UTF-16 surrogate sanitization,
 * CORS/Cache-Control preservation, and strict 5-star display compliance.
 */
import assert from 'node:assert/strict';
import { NextRequest } from 'next/server';
import { createHoleWatch } from '@/lib/__tests__/sparse-guard';
import { parseApiDisplayLocale, withApiDisplayName } from '../display-name';

process.env.NEXT_PUBLIC_SUPABASE_URL = 'https://stub.supabase.test';
process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY = 'anon-test-key';

const HAS_LONE_SURROGATE_RE =
  /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;
const VALID_NEXT_ROUTE_EXPORTS = new Set([
  'GET',
  'POST',
  'PUT',
  'PATCH',
  'DELETE',
  'HEAD',
  'OPTIONS',
  'runtime',
  'dynamic',
  'dynamicParams',
  'revalidate',
  'fetchCache',
  'preferredRegion',
  'maxDuration',
  'config',
]);

const TV_CATEGORY_ID = '77777777-8888-4777-8666-555555553200';
const TV_1_ID = '11111111-1111-4111-8111-111111113200';
const TV_2_ID = '22222222-2222-4222-8222-222222223200';
const ITEM_1_ID = '33333333-3333-4333-8333-333333333200';
const MERCHANT_1_ID = '44444444-4444-4444-8444-444444443200';
const MERCHANT_2_ID = '55555555-5555-4555-8555-555555553200';

type Row = Record<string, unknown>;

let masterRows: Row[] = [];
let itemRows: Row[] = [];
let itemVariantRows: Row[] = [];
let offerRows: Row[] = [];
let trustViewRows: Row[] = [];
let merchantRows: Row[] = [];

function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json', 'content-range': '0-0/*' },
  });
}

function postgrestWantedValues(filter: string | null): string[] | null {
  if (!filter) return null;
  if (filter.startsWith('eq.')) return [filter.slice(3)];
  if (filter.startsWith('in.(') && filter.endsWith(')')) {
    return filter
      .slice(4, -1)
      .split(',')
      .map((s) => s.replace(/^"|"$/g, ''));
  }
  return null;
}

const originalFetch = globalThis.fetch;

globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
  const urlStr =
    typeof input === 'string'
      ? input
      : input instanceof URL
        ? input.href
        : input.url;
  const url = new URL(urlStr);
  if (url.origin !== 'https://stub.supabase.test') {
    return originalFetch(input, init);
  }

  if (url.pathname.endsWith('/rest/v1/rpc/search_master_products')) {
    let parsedBody: { p_offset?: number } = {};
    if (typeof init?.body === 'string') {
      try {
        parsedBody = JSON.parse(init.body) as { p_offset?: number };
      } catch {
        parsedBody = {};
      }
    }
    return jsonResponse(
      200,
      Number(parsedBody.p_offset ?? 0) > 0 ? [] : masterRows
    );
  }

  if (url.pathname.endsWith('/rest/v1/categories')) {
    return jsonResponse(200, [
      { id: TV_CATEGORY_ID, slug: 'tvs', name: 'TVs' },
    ]);
  }

  if (url.pathname.endsWith('/rest/v1/master_products')) {
    const slugFilter = postgrestWantedValues(url.searchParams.get('slug'));
    if (slugFilter) {
      return jsonResponse(
        200,
        masterRows.filter((row) => slugFilter.includes(String(row.slug ?? '')))
      );
    }
    const idFilter = postgrestWantedValues(url.searchParams.get('id'));
    if (idFilter) {
      return jsonResponse(
        200,
        masterRows.filter((row) => idFilter.includes(String(row.id ?? '')))
      );
    }
    return jsonResponse(200, masterRows);
  }

  if (url.pathname.endsWith('/rest/v1/items')) {
    const slugFilter = postgrestWantedValues(url.searchParams.get('slug'));
    if (slugFilter) {
      return jsonResponse(
        200,
        itemRows.filter((row) => slugFilter.includes(String(row.slug ?? '')))
      );
    }
    const idFilter = postgrestWantedValues(url.searchParams.get('id'));
    if (idFilter) {
      return jsonResponse(
        200,
        itemRows.filter((row) => idFilter.includes(String(row.id ?? '')))
      );
    }
    return jsonResponse(200, itemRows);
  }

  if (url.pathname.endsWith('/rest/v1/item_variants')) {
    const itemIdFilter = postgrestWantedValues(url.searchParams.get('item_id'));
    if (itemIdFilter) {
      return jsonResponse(
        200,
        itemVariantRows.filter((row) =>
          itemIdFilter.includes(String(row.item_id ?? ''))
        )
      );
    }
    const mpIdFilter = postgrestWantedValues(
      url.searchParams.get('master_product_id')
    );
    if (mpIdFilter) {
      return jsonResponse(
        200,
        itemVariantRows.filter((row) =>
          mpIdFilter.includes(String(row.master_product_id ?? ''))
        )
      );
    }
    return jsonResponse(200, itemVariantRows);
  }

  if (url.pathname.endsWith('/rest/v1/v_products_with_merchant_trust')) {
    const reqHeaders = new Headers(init?.headers);
    const range = reqHeaders.get('range') ?? '';
    const offset = Number(url.searchParams.get('offset') ?? '0');
    if (offset > 0 || (range && !range.startsWith('0-'))) {
      return jsonResponse(200, []);
    }
    return jsonResponse(200, trustViewRows);
  }

  if (url.pathname.endsWith('/rest/v1/products')) {
    const reqHeaders = new Headers(init?.headers);
    const range = reqHeaders.get('range') ?? '';
    const offset = Number(url.searchParams.get('offset') ?? '0');
    if (offset > 0 || (range && !range.startsWith('0-'))) {
      return jsonResponse(200, []);
    }
    const clusterFilter = postgrestWantedValues(
      url.searchParams.get('cluster_id')
    );
    if (clusterFilter) {
      return jsonResponse(
        200,
        offerRows.filter((row) =>
          clusterFilter.includes(String(row.cluster_id ?? ''))
        )
      );
    }
    return jsonResponse(200, offerRows);
  }

  if (url.pathname.endsWith('/rest/v1/merchants')) {
    const idFilter = postgrestWantedValues(url.searchParams.get('id'));
    if (idFilter) {
      return jsonResponse(
        200,
        merchantRows.filter((row) => idFilter.includes(String(row.id ?? '')))
      );
    }
    return jsonResponse(200, merchantRows);
  }

  return jsonResponse(200, []);
}) as typeof fetch;

function makeTv(
  id: string,
  slug: string,
  name: string,
  screenSizeInch: number,
  overrides: Partial<Row> = {}
): Row {
  return {
    id,
    slug,
    name,
    brand: 'Samsung',
    model: name,
    category_id: TV_CATEGORY_ID,
    category: 'tvs',
    category_slug: 'tvs',
    entity_type: 'product',
    status: 'published',
    rating_score: 4.7,
    user_rating_weighted: 4.7,
    average_rating: 4.7,
    total_reviews: 32,
    min_price: 23_000_000,
    max_price: 27_000_000,
    merchant_count: 2,
    screen_size_inch: screenSizeInch,
    specifications: {
      category_slug: 'tvs',
      custom_fields: {
        panel_tech: 'Neo QLED',
        resolution: '4K',
        screen_size_inch: screenSizeInch,
      },
    },
    key_specs: {},
    ...overrides,
  };
}

function makeDescriptor(value: unknown): PropertyDescriptor {
  const desc = Object.create(null) as PropertyDescriptor;
  desc.value = value;
  desc.configurable = true;
  desc.writable = true;
  desc.enumerable = true;
  return desc;
}

function pollutedGetter(): never {
  throw new Error('polluted getter');
}

function pollutedSetter(): never {
  throw new Error('polluted setter');
}

async function withPollutedObjectPrototype(
  fn: () => Promise<void> | void,
  includeAccessors = false
): Promise<void> {
  const proto = Object.prototype as Record<string, unknown>;
  const keys = [
    'slug',
    'locale',
    'vi',
    'en',
    'cs',
    'display_name',
    'categorySlug',
    'polluted',
    ...(includeAccessors ? ['get', 'set'] : []),
  ];
  const saved = new Map<string, PropertyDescriptor | undefined>();
  for (const key of keys) {
    saved.set(key, Object.getOwnPropertyDescriptor(proto, key));
  }
  try {
    Object.defineProperty(proto, 'slug', makeDescriptor('polluted-slug'));
    Object.defineProperty(proto, 'locale', makeDescriptor('cs'));
    Object.defineProperty(proto, 'vi', makeDescriptor('POLLUTED_VI'));
    Object.defineProperty(proto, 'en', makeDescriptor('POLLUTED_EN'));
    Object.defineProperty(proto, 'cs', makeDescriptor('POLLUTED_CS'));
    Object.defineProperty(
      proto,
      'display_name',
      makeDescriptor('POLLUTED_DISPLAY_NAME')
    );
    Object.defineProperty(proto, 'categorySlug', makeDescriptor('cosmetics'));
    Object.defineProperty(proto, 'polluted', makeDescriptor('yes'));
    if (includeAccessors) {
      Object.defineProperty(proto, 'get', makeDescriptor(pollutedGetter));
      Object.defineProperty(proto, 'set', makeDescriptor(pollutedSetter));
    }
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

async function runTests(): Promise<void> {
  const dealsRoute = await import('../deals/route');
  const lookupRoute = await import('../lookup/route');
  const comboCartRoute = await import('../combo-cart/route');
  const itemSizeRoute = await import('../item-size/[slug]/route');

  // 1. Verify Next.js 16 App Router route.ts export surface (zero non-route named exports).
  {
    const routeModules = [
      { name: 'deals/route.ts', mod: dealsRoute },
      { name: 'lookup/route.ts', mod: lookupRoute },
      { name: 'combo-cart/route.ts', mod: comboCartRoute },
      { name: 'item-size/[slug]/route.ts', mod: itemSizeRoute },
    ];
    for (const { name, mod } of routeModules) {
      const exportedKeys = Object.keys(mod);
      assert.ok(
        exportedKeys.includes('GET') && exportedKeys.includes('OPTIONS'),
        `${name} must export GET and OPTIONS`
      );
      for (const key of exportedKeys) {
        assert.ok(
          VALID_NEXT_ROUTE_EXPORTS.has(key),
          `${name} exported non-route symbol: ${key}`
        );
      }
    }
  }

  // 2. display-name.ts hardening: revoked Proxies, throwing getters, lone surrogates, prototype pollution, sparse arrays.
  {
    assert.equal(
      parseApiDisplayLocale(null as unknown as Request),
      'vi',
      'null request must default to vi'
    );
    assert.equal(
      parseApiDisplayLocale(undefined as unknown as Request),
      'vi',
      'undefined request must default to vi'
    );
    assert.equal(
      parseApiDisplayLocale('invalid' as unknown as Request),
      'vi',
      'primitive request must default to vi'
    );
    assert.equal(
      parseApiDisplayLocale(
        new NextRequest(
          'http://localhost/api/v1/rate/lookup?locale=en%ED%A0%80'
        )
      ),
      'vi',
      'invalid percent-encoded UTF-8 surrogate sequence must default safely to vi'
    );
    assert.equal(
      parseApiDisplayLocale({
        nextUrl: {
          searchParams: {
            get: (key: string) => (key === 'locale' ? 'en\uD800' : null),
          },
        },
      } as unknown as NextRequest),
      'en',
      'lone surrogate in nextUrl.searchParams locale must be stripped before normalization'
    );
    assert.equal(
      parseApiDisplayLocale({
        url: 'http://localhost/api/v1/rate/deals?locale=en\uD800',
      } as unknown as Request),
      'en',
      'lone surrogate in request.url locale must be stripped before normalization'
    );

    const { proxy: revokedLocaleReq, revoke: revokeLocaleReq } =
      Proxy.revocable(
        new NextRequest('http://localhost/api/v1/rate/lookup?locale=en'),
        {}
      );
    revokeLocaleReq();
    assert.equal(
      parseApiDisplayLocale(revokedLocaleReq),
      'vi',
      'revoked Proxy request must default safely to vi'
    );

    const { proxy: revokedNextUrl, revoke: revokeNextUrl } = Proxy.revocable(
      { searchParams: new URLSearchParams([['locale', 'en']]) },
      {}
    );
    revokeNextUrl();
    assert.equal(
      parseApiDisplayLocale({
        nextUrl: revokedNextUrl,
        get url(): never {
          throw new Error('boom url');
        },
      } as unknown as NextRequest),
      'vi',
      'revoked nextUrl and throwing url getter must default safely to vi'
    );

    // withApiDisplayName: revoked Proxy product & options, throwing getters, __proto__ key, lone surrogates.
    const { proxy: revokedProduct, revoke: revokeProduct } = Proxy.revocable(
      { name: 'Samsung TV' },
      {}
    );
    revokeProduct();
    const { proxy: revokedOptions, revoke: revokeOptions } = Proxy.revocable(
      { categorySlug: 'tvs' },
      {}
    );
    revokeOptions();
    const fromRevoked = withApiDisplayName(
      revokedProduct,
      'en',
      revokedOptions
    );
    assert.equal(typeof fromRevoked.display_name, 'string');
    assert.equal(HAS_LONE_SURROGATE_RE.test(fromRevoked.display_name), false);

    const hostileProduct: Record<string, unknown> = {
      name: 'Samsung\uD800 QA65QN70H\uDC00',
      brand: 'Samsung',
    };
    Object.defineProperty(
      hostileProduct,
      '__proto__',
      makeDescriptor({ x: 1 })
    );
    Object.defineProperty(hostileProduct, 'constructor', makeDescriptor('bad'));
    Object.defineProperty(hostileProduct, 'prototype', makeDescriptor('bad'));
    Object.defineProperty(hostileProduct, 'throwingField', {
      enumerable: true,
      get() {
        throw new Error('getter explosion');
      },
    });
    const decoratedHostile = withApiDisplayName(hostileProduct, 'en');
    assert.equal(
      HAS_LONE_SURROGATE_RE.test(decoratedHostile.display_name),
      false,
      'withApiDisplayName must strip lone UTF-16 surrogates from display_name'
    );
    assert.equal(
      Object.hasOwn(decoratedHostile, '__proto__'),
      false,
      'unsafe __proto__ key must not be copied'
    );
    assert.equal(
      Object.hasOwn(decoratedHostile, 'constructor'),
      false,
      'unsafe constructor key must not be copied'
    );
    assert.equal(
      Object.hasOwn(decoratedHostile, 'prototype'),
      false,
      'unsafe prototype key must not be copied'
    );

    // Sparse array + accessor-polluted Object.prototype check with createHoleWatch.
    const watch = createHoleWatch();
    const sparseTags = new Array<unknown>(1_000_000);
    sparseTags[999_999] = '4K';
    const trackedTags = watch.track(sparseTags);
    await withPollutedObjectPrototype(() => {
      const decorated = withApiDisplayName(
        {
          name: 'Samsung QA65QN70H',
          brand: 'Samsung',
          model: 'QA65QN70H',
          specifications: {
            category_slug: 'tvs',
            tags: trackedTags,
          },
        },
        'en'
      );
      assert.ok(decorated.display_name.includes('Samsung'));
      assert.notEqual(decorated.display_name, 'POLLUTED_DISPLAY_NAME');
    }, true);
    watch.assertNoHoleScan();
  }

  // Prepare shared fixtures for route handler tests.
  const tv1 = makeTv(TV_1_ID, 'samsung-qa65qn70h', 'Samsung QA65QN70H', 65);
  const tv2 = makeTv(TV_2_ID, 'samsung-qa55qn70h', 'Samsung QA55QN70H', 55, {
    min_price: 19_000_000,
    max_price: 22_000_000,
  });
  masterRows = [tv1, tv2];
  merchantRows = [
    {
      id: MERCHANT_1_ID,
      name: 'Shopee Mall',
      slug: 'shopee-mall',
      platform: 'shopee',
      is_official: true,
      shop_url: 'https://shopee.vn/shopee-mall',
      rating_star: 4.9,
      review_count: 150,
      dosafe_risk_score: 5,
      review_risk_score: 5,
    },
    {
      id: MERCHANT_2_ID,
      name: 'Lazada Mall',
      slug: 'lazada-mall',
      platform: 'lazada',
      is_official: true,
      shop_url: 'https://lazada.vn/lazada-mall',
      rating_star: 4.8,
      review_count: 100,
      dosafe_risk_score: 5,
      review_risk_score: 5,
    },
  ];
  offerRows = [
    {
      id: 'offer-1',
      cluster_id: TV_1_ID,
      master_product_id: TV_1_ID,
      merchant_id: MERCHANT_1_ID,
      merchant_name: 'Shopee Mall',
      merchant_is_official: true,
      platform: 'shopee',
      title: tv1.name,
      url: 'https://shopee.vn/product/1/101',
      price_current: 23_000_000,
      price_original: 26_000_000,
      currency: 'VND',
      stock: 10,
      in_stock: true,
      rating_star: 4.8,
      rating_count: 50,
      review_count: 50,
      dosafe_risk_score: 5,
      review_risk_score: 5,
    },
    {
      id: 'offer-2',
      cluster_id: TV_2_ID,
      master_product_id: TV_2_ID,
      merchant_id: MERCHANT_1_ID,
      merchant_name: 'Shopee Mall',
      merchant_is_official: true,
      platform: 'shopee',
      title: tv2.name,
      url: 'https://shopee.vn/product/1/102',
      price_current: 19_000_000,
      price_original: 22_000_000,
      currency: 'VND',
      stock: 8,
      in_stock: true,
      rating_star: 4.8,
      rating_count: 40,
      review_count: 40,
      dosafe_risk_score: 5,
      review_risk_score: 5,
    },
  ];
  trustViewRows = [
    {
      id: 'deal-offer-1',
      cluster_id: TV_1_ID,
      merchant_id: MERCHANT_1_ID,
      platform: 'shopee',
      title: tv1.name,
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
      cluster_id: TV_1_ID,
      merchant_id: MERCHANT_2_ID,
      platform: 'lazada',
      title: tv1.name,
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
  ];

  // 3. deals/route.ts: OPTIONS, lone surrogates, -0 limit, prototype pollution, revoked Proxy.
  {
    const optRes = await dealsRoute.OPTIONS();
    assert.equal(optRes.status, 204);
    assert.equal(optRes.headers.get('access-control-allow-origin'), '*');

    const okRes = await dealsRoute.GET(
      new Request(
        'http://localhost/api/v1/rate/deals?category=tvs&platform=all&limit=-0&locale=en'
      )
    );
    assert.equal(okRes.status, 200);
    assert.equal(
      okRes.headers.get('cache-control'),
      'public, s-maxage=120, stale-while-revalidate=300'
    );
    assert.equal(okRes.headers.get('access-control-allow-origin'), '*');
    const okText = await okRes.text();
    assert.equal(HAS_LONE_SURROGATE_RE.test(okText), false);
    assert.equal(/\b\d+(?:\.\d+)?\/10\b/.test(okText), false);
    const okBody = JSON.parse(okText) as {
      ok: boolean;
      data: { genuineDeals: Array<{ display_name?: string }> };
    };
    assert.equal(okBody.ok, true);
    assert.ok(Array.isArray(okBody.data.genuineDeals));

    await withPollutedObjectPrototype(async () => {
      const pollutedRes = await dealsRoute.GET(
        new Request('http://localhost/api/v1/rate/deals?category=tvs&locale=en')
      );
      assert.equal(pollutedRes.status, 200);
      const pollutedBody = (await pollutedRes.json()) as { ok: boolean };
      assert.equal(pollutedBody.ok, true);
    });

    const { proxy: revokedDealsReq, revoke: revokeDeals } = Proxy.revocable(
      new Request('http://localhost/api/v1/rate/deals'),
      {}
    );
    revokeDeals();
    const revokedRes = await dealsRoute.GET(revokedDealsReq);
    assert.equal(revokedRes.status, 500);
    assert.equal(revokedRes.headers.get('cache-control'), 'no-store');
    assert.equal(revokedRes.headers.get('access-control-allow-origin'), '*');
  }

  // 4. lookup/route.ts: OPTIONS, missing query, lone surrogates, prototype pollution, revoked Proxy.
  {
    const optRes = await lookupRoute.OPTIONS();
    assert.equal(optRes.status, 204);
    assert.equal(optRes.headers.get('access-control-allow-origin'), '*');

    const missingRes = await lookupRoute.GET(
      new NextRequest('http://localhost/api/v1/rate/lookup', {
        headers: { 'x-forwarded-for': '203.0.113.101' },
      })
    );
    assert.equal(missingRes.status, 400);
    assert.equal(missingRes.headers.get('cache-control'), 'no-store');
    assert.equal(missingRes.headers.get('access-control-allow-origin'), '*');

    const okRes = await lookupRoute.GET(
      new NextRequest(
        'http://localhost/api/v1/rate/lookup?q=samsung-qa65qn70h&locale=en',
        { headers: { 'x-forwarded-for': '203.0.113.102' } }
      )
    );
    assert.equal(okRes.status, 200);
    assert.equal(
      okRes.headers.get('cache-control'),
      'public, s-maxage=30, stale-while-revalidate=120'
    );
    const okText = await okRes.text();
    assert.equal(HAS_LONE_SURROGATE_RE.test(okText), false);
    assert.equal(/\b\d+(?:\.\d+)?\/10\b/.test(okText), false);
    const okBody = JSON.parse(okText) as {
      ok: boolean;
      data: { masterProduct: { display_name?: string } | null };
    };
    assert.equal(okBody.ok, true);
    assert.ok(typeof okBody.data.masterProduct?.display_name === 'string');

    await withPollutedObjectPrototype(async () => {
      const pollutedRes = await lookupRoute.GET(
        new NextRequest(
          'http://localhost/api/v1/rate/lookup?q=samsung-qa65qn70h&locale=en',
          { headers: { 'x-forwarded-for': '203.0.113.103' } }
        )
      );
      assert.equal(pollutedRes.status, 200);
      const pollutedBody = (await pollutedRes.json()) as { ok: boolean };
      assert.equal(pollutedBody.ok, true);
    });

    const { proxy: revokedLookupReq, revoke: revokeLookup } = Proxy.revocable(
      new NextRequest(
        'http://localhost/api/v1/rate/lookup?q=samsung-qa65qn70h'
      ),
      {}
    );
    revokeLookup();
    const revokedRes = await lookupRoute.GET(revokedLookupReq);
    assert.ok(
      revokedRes.status === 400 || revokedRes.status === 500,
      `expected 400 or 500 for revoked Proxy, got ${revokedRes.status}`
    );
    assert.equal(revokedRes.headers.get('cache-control'), 'no-store');
    assert.equal(revokedRes.headers.get('access-control-allow-origin'), '*');
  }

  // 5. combo-cart/route.ts: OPTIONS, invalid query, valid query, prototype pollution, revoked Proxy.
  {
    const optRes = await comboCartRoute.OPTIONS();
    assert.equal(optRes.status, 204);
    assert.equal(optRes.headers.get('access-control-allow-origin'), '*');

    const invalidRes = await comboCartRoute.GET(
      new NextRequest(
        'http://localhost/api/v1/rate/combo-cart?items=only-one',
        {
          headers: { 'x-forwarded-for': '203.0.113.111' },
        }
      )
    );
    assert.equal(invalidRes.status, 400);
    assert.equal(invalidRes.headers.get('cache-control'), 'no-store');
    assert.equal(invalidRes.headers.get('access-control-allow-origin'), '*');

    const okRes = await comboCartRoute.GET(
      new NextRequest(
        'http://localhost/api/v1/rate/combo-cart?items=samsung-qa65qn70h,samsung-qa55qn70h&minTrust=-0&shippingVnd=-0&locale=en',
        { headers: { 'x-forwarded-for': '203.0.113.112' } }
      )
    );
    assert.equal(okRes.status, 200);
    assert.equal(
      okRes.headers.get('cache-control'),
      'public, s-maxage=60, stale-while-revalidate=300'
    );
    const okText = await okRes.text();
    assert.equal(HAS_LONE_SURROGATE_RE.test(okText), false);
    assert.equal(/\b\d+(?:\.\d+)?\/10\b/.test(okText), false);
    const okBody = JSON.parse(okText) as { ok: boolean; data: unknown };
    assert.equal(okBody.ok, true);
    assert.ok(okBody.data !== null && typeof okBody.data === 'object');

    await withPollutedObjectPrototype(async () => {
      const pollutedRes = await comboCartRoute.GET(
        new NextRequest(
          'http://localhost/api/v1/rate/combo-cart?items=samsung-qa65qn70h,samsung-qa55qn70h&locale=en',
          { headers: { 'x-forwarded-for': '203.0.113.113' } }
        )
      );
      assert.equal(pollutedRes.status, 200);
      const pollutedBody = (await pollutedRes.json()) as { ok: boolean };
      assert.equal(pollutedBody.ok, true);
    });

    const { proxy: revokedComboReq, revoke: revokeCombo } = Proxy.revocable(
      new NextRequest(
        'http://localhost/api/v1/rate/combo-cart?items=samsung-qa65qn70h,samsung-qa55qn70h'
      ),
      {}
    );
    revokeCombo();
    const revokedRes = await comboCartRoute.GET(revokedComboReq);
    assert.equal(revokedRes.status, 500);
    assert.equal(revokedRes.headers.get('cache-control'), 'no-store');
    assert.equal(revokedRes.headers.get('access-control-allow-origin'), '*');
  }

  // 6. item-size/[slug]/route.ts: OPTIONS, invalid/unsafe slugs, prototype pollution, 404, 200, revoked Proxy.
  {
    const optRes = await itemSizeRoute.OPTIONS();
    assert.equal(optRes.status, 204);
    assert.equal(optRes.headers.get('access-control-allow-origin'), '*');

    for (const badSlug of [
      '',
      '../etc/passwd',
      '__proto__',
      'constructor',
      'prototype',
      'a'.repeat(121),
    ]) {
      const badRes = await itemSizeRoute.GET(
        new Request(`http://localhost/api/v1/rate/item-size/test`),
        { params: Promise.resolve({ slug: badSlug }) }
      );
      assert.equal(
        badRes.status,
        400,
        `expected 400 for invalid slug "${badSlug}", got ${badRes.status}`
      );
      assert.equal(badRes.headers.get('cache-control'), 'no-store');
      assert.equal(badRes.headers.get('access-control-allow-origin'), '*');
    }

    // Prototype-polluted Object.prototype.slug must NOT be accepted when params lacks own slug.
    await withPollutedObjectPrototype(async () => {
      const missingSlugRes = await itemSizeRoute.GET(
        new Request('http://localhost/api/v1/rate/item-size/polluted'),
        { params: Promise.resolve({} as { slug: string }) }
      );
      assert.equal(missingSlugRes.status, 400);
    });

    // Not found returns 404 with no-store & CORS.
    const prevItemModel = process.env.RATE_ITEM_MODEL;
    try {
      process.env.RATE_ITEM_MODEL = '1';
      const notFoundRes = await itemSizeRoute.GET(
        new Request('http://localhost/api/v1/rate/item-size/missing-slug'),
        { params: Promise.resolve({ slug: 'missing-slug' }) }
      );
      assert.equal(notFoundRes.status, 404);
      assert.equal(notFoundRes.headers.get('cache-control'), 'no-store');
      assert.equal(notFoundRes.headers.get('access-control-allow-origin'), '*');

      // Valid item-size lookup returns 200 with display_name and ignores polluted Object.prototype.en.
      const tvVariant = makeTv(
        TV_1_ID,
        'samsung-qa65qn70h-65inch',
        'Samsung QA65QN70H',
        65,
        {
          item_id: ITEM_1_ID,
          variant_key: '65inch',
          variant_name: '65 inch',
          model_key: 'qa65qn70h',
          display_order: 1,
        }
      );
      masterRows = [tvVariant, tv2];
      itemRows = [
        {
          id: ITEM_1_ID,
          item_key: 'samsung:qa65qn70h',
          slug: 'samsung-qa65qn70h',
          name: 'Samsung QA65QN70H',
          brand: 'Samsung',
          model: 'QA65QN70H',
          category_id: TV_CATEGORY_ID,
          default_variant_id: TV_1_ID,
          status: 'published',
        },
      ];
      await withPollutedObjectPrototype(async () => {
        const okRes = await itemSizeRoute.GET(
          new Request(
            'http://localhost/api/v1/rate/item-size/samsung-qa65qn70h-65inch?locale=en'
          ),
          { params: Promise.resolve({ slug: 'samsung-qa65qn70h-65inch' }) }
        );
        assert.equal(okRes.status, 200);
        assert.equal(
          okRes.headers.get('cache-control'),
          'public, s-maxage=300, stale-while-revalidate=600'
        );
        const okText = await okRes.text();
        assert.equal(HAS_LONE_SURROGATE_RE.test(okText), false);
        assert.equal(/\b\d+(?:\.\d+)?\/10\b/.test(okText), false);
        const okBody = JSON.parse(okText) as {
          ok: boolean;
          data: { product: { display_name?: string } };
        };
        assert.equal(okBody.ok, true);
        assert.notEqual(okBody.data.product.display_name, 'POLLUTED_EN');
        assert.ok(typeof okBody.data.product.display_name === 'string');
      });
    } finally {
      if (prevItemModel === undefined) {
        delete process.env.RATE_ITEM_MODEL;
      } else {
        process.env.RATE_ITEM_MODEL = prevItemModel;
      }
      itemRows = [];
      itemVariantRows = [];
    }

    // Revoked Proxy context returns 500 cleanly with no-store & CORS.
    const { proxy: revokedCtx, revoke: revokeCtx } = Proxy.revocable(
      { params: Promise.resolve({ slug: 'samsung-qa65qn70h' }) },
      {}
    );
    revokeCtx();
    const revokedCtxRes = await itemSizeRoute.GET(
      new Request('http://localhost/api/v1/rate/item-size/samsung-qa65qn70h'),
      revokedCtx
    );
    assert.equal(revokedCtxRes.status, 500);
    assert.equal(revokedCtxRes.headers.get('cache-control'), 'no-store');
    assert.equal(revokedCtxRes.headers.get('access-control-allow-origin'), '*');
  }

  console.log('✅ deals-lookup-combo-itemsize-guards suite passed');
}

runTests()
  .catch((err) => {
    console.error(err);
    process.exitCode = 1;
  })
  .finally(() => {
    globalThis.fetch = originalFetch;
  });
