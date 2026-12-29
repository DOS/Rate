import assert from 'node:assert/strict';
import { NextRequest } from 'next/server';
import { createMarkdownNegotiationProof } from '@/lib/markdown-view';

process.env.NEXT_PUBLIC_SUPABASE_URL = 'https://stub.supabase.test';
process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY = 'anon-test-key';

const EM_EN_DASH_RE = /[\u2013\u2014]/;
const TEN_POINT_RE = /\d+(?:[.,]\d+)?\s*\/\s*10\b|thang\s+10/i;
const LONE_SURROGATE_RE =
  /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

const CAT_SMARTPHONES_ID = '11111111-1111-4111-8111-000000000101';
const CAT_EARBUDS_ID = '11111111-1111-4111-8111-000000000102';
const MASTER_PHONE_ID = '22222222-2222-4222-8222-000000000201';
const MASTER_BUDS_ID = '22222222-2222-4222-8222-000000000202';
const MERCHANT_CPS_ID = '33333333-3333-4333-8333-000000000301';
const MERCHANT_TGDD_ID = '33333333-3333-4333-8333-000000000302';
const MERCHANT_SHOPEE_ID = '33333333-3333-4333-8333-000000000303';
const NOW_ISO = new Date().toISOString();

const CATEGORIES = [
  { id: CAT_SMARTPHONES_ID, slug: 'smartphones', name: 'Smartphones' },
  { id: CAT_EARBUDS_ID, slug: 'earbuds', name: 'Earbuds' },
];

const MERCHANTS = [
  {
    id: MERCHANT_CPS_ID,
    name: 'CellphoneS Official',
    slug: 'cellphones-official',
    platform: 'cellphones',
    is_official: true,
    dosafe_risk_score: 5,
    review_risk_score: 5,
    risk_score: 5,
    rating_star: 4.9,
  },
  {
    id: MERCHANT_TGDD_ID,
    name: 'The Gioi Di Dong',
    slug: 'tgdd-official',
    platform: 'tgdd',
    is_official: true,
    dosafe_risk_score: 6,
    review_risk_score: 6,
    risk_score: 6,
    rating_star: 4.8,
  },
  {
    id: MERCHANT_SHOPEE_ID,
    name: 'Inflated Deals Mall',
    slug: 'inflated-deals',
    platform: 'shopee',
    is_official: false,
    dosafe_risk_score: 40,
    review_risk_score: 35,
    risk_score: 40,
    rating_star: 4.2,
  },
];

const MASTERS = [
  {
    id: MASTER_PHONE_ID,
    slug: 'apple-iphone-16-128gb',
    name: 'Apple iPhone 16 128GB',
    brand: 'Apple',
    model: 'iPhone 16 128GB',
    category_id: CAT_SMARTPHONES_ID,
    status: 'published',
    rating_score: 4.7,
    user_rating_weighted: 4.7,
    average_rating: 4.7,
    expert_rating: 8.8,
    total_reviews: 120,
    authentic_review_count: 115,
    min_price: 19_990_000,
    max_price: 26_990_000,
    merchant_count: 3,
    metadata: { category_slug: 'smartphones' },
    specifications: {},
    key_specs: {},
  },
  {
    id: MASTER_BUDS_ID,
    slug: 'apple-airpods-pro-2-usb-c',
    name: 'Apple AirPods Pro 2 USB-C',
    brand: 'Apple',
    model: 'AirPods Pro 2 USB-C',
    category_id: CAT_EARBUDS_ID,
    status: 'published',
    rating_score: 4.8,
    user_rating_weighted: 4.8,
    average_rating: 4.8,
    expert_rating: 9.0,
    total_reviews: 95,
    authentic_review_count: 90,
    min_price: 5_290_000,
    max_price: 6_190_000,
    merchant_count: 2,
    metadata: { category_slug: 'earbuds' },
    specifications: {},
    key_specs: {},
  },
];

const OFFERS = [
  {
    id: 'offer-phone-cps',
    cluster_id: MASTER_PHONE_ID,
    master_product_id: MASTER_PHONE_ID,
    merchant_id: MERCHANT_CPS_ID,
    merchant_name: 'CellphoneS Official',
    merchant_is_official: true,
    merchant_location: 'Ho Chi Minh City',
    threat_risk_score: 5,
    dosafe_risk_score: 5,
    review_risk_score: 5,
    platform: 'cellphones',
    currency: 'VND',
    title: 'iPhone 16 128GB VN/A',
    price_current: 19_990_000,
    price_original: 22_990_000,
    url: 'https://cellphones.com.vn/iphone-16-128gb.html',
    stock: 20,
    availability: 'in_stock',
    rating_star: 4.9,
    rating_count: 85,
    observed_at: NOW_ISO,
    updated_at: NOW_ISO,
    merchant: MERCHANTS[0],
  },
  {
    id: 'offer-phone-tgdd',
    cluster_id: MASTER_PHONE_ID,
    master_product_id: MASTER_PHONE_ID,
    merchant_id: MERCHANT_TGDD_ID,
    merchant_name: 'The Gioi Di Dong',
    merchant_is_official: true,
    merchant_location: 'Ho Chi Minh City',
    threat_risk_score: 6,
    dosafe_risk_score: 6,
    review_risk_score: 6,
    platform: 'tgdd',
    currency: 'VND',
    title: 'iPhone 16 128GB',
    price_current: 22_490_000,
    price_original: 22_990_000,
    url: 'https://thegioididong.com/dtdd/iphone-16',
    stock: 15,
    availability: 'in_stock',
    rating_star: 4.8,
    rating_count: 60,
    observed_at: NOW_ISO,
    updated_at: NOW_ISO,
    merchant: MERCHANTS[1],
  },
  {
    id: 'offer-phone-shopee',
    cluster_id: MASTER_PHONE_ID,
    master_product_id: MASTER_PHONE_ID,
    merchant_id: MERCHANT_SHOPEE_ID,
    merchant_name: 'Inflated Deals Mall',
    merchant_is_official: false,
    merchant_location: 'Hanoi',
    threat_risk_score: 40,
    dosafe_risk_score: 40,
    review_risk_score: 35,
    platform: 'shopee',
    currency: 'VND',
    title: 'iPhone 16 128GB Flash Sale',
    price_current: 26_990_000,
    price_original: 39_990_000,
    url: 'https://shopee.vn/iphone-16-128gb',
    stock: 8,
    availability: 'in_stock',
    rating_star: 4.2,
    rating_count: 18,
    observed_at: NOW_ISO,
    updated_at: NOW_ISO,
    merchant: MERCHANTS[2],
  },
  {
    id: 'offer-buds-cps',
    cluster_id: MASTER_BUDS_ID,
    master_product_id: MASTER_BUDS_ID,
    merchant_id: MERCHANT_CPS_ID,
    merchant_name: 'CellphoneS Official',
    merchant_is_official: true,
    merchant_location: 'Ho Chi Minh City',
    threat_risk_score: 5,
    dosafe_risk_score: 5,
    review_risk_score: 5,
    platform: 'cellphones',
    currency: 'VND',
    title: 'AirPods Pro 2 USB-C',
    price_current: 5_590_000,
    price_original: 6_190_000,
    url: 'https://cellphones.com.vn/airpods-pro-2.html',
    stock: 25,
    availability: 'in_stock',
    rating_star: 4.9,
    rating_count: 40,
    observed_at: NOW_ISO,
    updated_at: NOW_ISO,
    merchant: MERCHANTS[0],
  },
  {
    id: 'offer-buds-tgdd',
    cluster_id: MASTER_BUDS_ID,
    master_product_id: MASTER_BUDS_ID,
    merchant_id: MERCHANT_TGDD_ID,
    merchant_name: 'The Gioi Di Dong',
    merchant_is_official: true,
    merchant_location: 'Ho Chi Minh City',
    threat_risk_score: 6,
    dosafe_risk_score: 6,
    review_risk_score: 6,
    platform: 'tgdd',
    currency: 'VND',
    title: 'AirPods Pro 2 USB-C',
    price_current: 5_290_000,
    price_original: 6_190_000,
    url: 'https://thegioididong.com/tai-nghe/airpods-pro-2',
    stock: 19,
    availability: 'in_stock',
    rating_star: 4.8,
    rating_count: 30,
    observed_at: NOW_ISO,
    updated_at: NOW_ISO,
    merchant: MERCHANTS[1],
  },
];

function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

function filterByPostgrestEqOrIn<T extends Record<string, unknown>>(
  rows: readonly T[],
  key: string,
  filterVal: string | null
): T[] {
  if (!filterVal) return [...rows];
  if (filterVal.startsWith('eq.')) {
    const expected = filterVal.slice(3);
    return rows.filter((r) => String(r[key] ?? '') === expected);
  }
  if (filterVal.startsWith('in.(') && filterVal.endsWith(')')) {
    const allowed = new Set(
      filterVal
        .slice(4, -1)
        .split(',')
        .map((v) => v.replace(/^"|"$/g, ''))
    );
    return rows.filter((r) => allowed.has(String(r[key] ?? '')));
  }
  return [...rows];
}

const originalFetch = globalThis.fetch;
let failMasterProductLookup = false;

globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
  const urlStr =
    typeof input === 'string'
      ? input
      : input instanceof URL
        ? input.href
        : input.url;
  const parsed = new URL(urlStr);
  if (parsed.origin !== 'https://stub.supabase.test') {
    return originalFetch(input, init);
  }

  const headers = new Headers(init?.headers);
  const isSingle = (headers.get('accept') ?? '').includes(
    'application/vnd.pgrst.object+json'
  );

  const isPagedBeyondFirst =
    Number(parsed.searchParams.get('offset') ?? '0') > 0 ||
    Boolean(
      (headers.get('range') ?? '') &&
      !(headers.get('range') ?? '').startsWith('0-')
    );

  if (parsed.pathname === '/rest/v1/categories') {
    let rows = filterByPostgrestEqOrIn(
      CATEGORIES,
      'slug',
      parsed.searchParams.get('slug')
    );
    rows = filterByPostgrestEqOrIn(rows, 'id', parsed.searchParams.get('id'));
    return jsonResponse(200, isSingle ? (rows[0] ?? null) : rows);
  }

  if (parsed.pathname === '/rest/v1/master_products') {
    if (failMasterProductLookup) {
      return jsonResponse(500, { message: 'Synthetic master lookup failure' });
    }
    if (isPagedBeyondFirst) return jsonResponse(200, []);
    let rows = filterByPostgrestEqOrIn(
      MASTERS,
      'slug',
      parsed.searchParams.get('slug')
    );
    rows = filterByPostgrestEqOrIn(
      rows,
      'category_id',
      parsed.searchParams.get('category_id')
    );
    rows = filterByPostgrestEqOrIn(rows, 'id', parsed.searchParams.get('id'));
    return jsonResponse(200, isSingle ? (rows[0] ?? null) : rows);
  }

  if (parsed.pathname === '/rest/v1/rpc/search_master_products') {
    let bodyObj: { p_category_id?: string | null; p_offset?: number } = {};
    if (typeof init?.body === 'string') {
      try {
        bodyObj = JSON.parse(init.body) as typeof bodyObj;
      } catch {
        bodyObj = {};
      }
    }
    if (Number(bodyObj.p_offset ?? 0) > 0) {
      return jsonResponse(200, []);
    }
    const rows = bodyObj.p_category_id
      ? MASTERS.filter((m) => m.category_id === bodyObj.p_category_id)
      : MASTERS;
    return jsonResponse(200, rows);
  }

  if (parsed.pathname === '/rest/v1/v_products_with_merchant_trust') {
    if (isPagedBeyondFirst) {
      return jsonResponse(200, []);
    }
    let rows = filterByPostgrestEqOrIn(
      OFFERS,
      'cluster_id',
      parsed.searchParams.get('cluster_id')
    );
    rows = filterByPostgrestEqOrIn(
      rows,
      'merchant_id',
      parsed.searchParams.get('merchant_id')
    );
    return jsonResponse(200, isSingle ? (rows[0] ?? null) : rows);
  }

  if (parsed.pathname === '/rest/v1/products') {
    if (isPagedBeyondFirst) {
      return jsonResponse(200, []);
    }
    let rows = filterByPostgrestEqOrIn(
      OFFERS,
      'cluster_id',
      parsed.searchParams.get('cluster_id')
    );
    rows = filterByPostgrestEqOrIn(
      rows,
      'master_product_id',
      parsed.searchParams.get('master_product_id')
    );
    rows = filterByPostgrestEqOrIn(
      rows,
      'merchant_id',
      parsed.searchParams.get('merchant_id')
    );
    return jsonResponse(200, isSingle ? (rows[0] ?? null) : rows);
  }

  if (parsed.pathname === '/rest/v1/merchants') {
    let rows = filterByPostgrestEqOrIn(
      MERCHANTS,
      'id',
      parsed.searchParams.get('id')
    );
    rows = filterByPostgrestEqOrIn(
      rows,
      'slug',
      parsed.searchParams.get('slug')
    );
    return jsonResponse(200, isSingle ? (rows[0] ?? null) : rows);
  }

  return jsonResponse(200, isSingle ? null : []);
}) as typeof fetch;

async function main(): Promise<void> {
  try {
    const markdownRoute = await import('../markdown/route');
    const openapiJsonRoute = await import('../openapi.json/route');

    // 1. /api/v1/rate/markdown?path=/deals with category alias, limit, spread, fake trap, User-before-Expert
    {
      const dealsRes = await markdownRoute.GET(
        new NextRequest(
          'https://rate.vn/api/v1/rate/markdown?path=/deals&category=smartphones&limit=5&locale=en'
        )
      );
      assert.equal(dealsRes.status, 200);
      assert.equal(
        dealsRes.headers.get('content-type'),
        'text/markdown; charset=utf-8'
      );
      assert.equal(dealsRes.headers.get('x-robots-tag'), 'noindex');
      assert.equal(dealsRes.headers.get('vary'), 'Accept, Accept-Language');
      assert.ok(dealsRes.headers.get('x-markdown-tokens'));

      const body = await dealsRes.text();
      assert.equal(EM_EN_DASH_RE.test(body), false);
      assert.equal(TEN_POINT_RE.test(body), false);
      assert.equal(LONE_SURROGATE_RE.test(body), false);
      assert.ok(body.includes('- Category Filter: smartphones'));
      assert.ok(body.includes('- Platform Filter: all'));
      assert.ok(body.includes('## Genuine Deals'));
      assert.ok(body.includes('## Fake Sale Traps Flagged'));
      assert.ok(body.includes('## Cross-Platform Price Spread Leaders'));
      const iphoneRow = body
        .split('\n')
        .find(
          (line) =>
            line.includes('apple-iphone-16-128gb') &&
            line.includes('All-Time Floor')
        );
      assert.ok(iphoneRow, 'Deals markdown must include All-Time Floor row');
      assert.ok(
        iphoneRow.includes('★ 4.7/5') && iphoneRow.includes('★ 4.4/5'),
        `Expected 5-star User and Expert ratings in row: ${iphoneRow}`
      );
      assert.ok(
        iphoneRow.indexOf('★ 4.7/5') < iphoneRow.indexOf('★ 4.4/5'),
        'User rating must appear strictly before Expert rating'
      );

      // Empty cat= falls back to category= and limit=1000 clamps cleanly
      const aliasRes = await markdownRoute.GET(
        new NextRequest(
          'https://rate.vn/api/v1/rate/markdown?path=/deals&cat=&category=smartphones&limit=1000&locale=en'
        )
      );
      assert.equal(aliasRes.status, 200);
      const aliasBody = await aliasRes.text();
      assert.ok(aliasBody.includes('- Category Filter: smartphones'));

      // Degraded master lookup for user ratings emits Cache-Control: no-store
      failMasterProductLookup = true;
      try {
        const degradedRes = await markdownRoute.GET(
          new NextRequest(
            'https://rate.vn/api/v1/rate/markdown?path=/deals&category=smartphones&locale=en'
          )
        );
        assert.equal(degradedRes.status, 200);
        assert.equal(
          degradedRes.headers.get('cache-control'),
          'no-store',
          'Degraded user-rating enrichment must emit Cache-Control: no-store'
        );
      } finally {
        failMasterProductLookup = false;
      }
    }

    // 2. /api/v1/rate/markdown?path=/combo-cart guide mode + forged proof guard
    {
      const forgedProof = createMarkdownNegotiationProof(
        '/combo-cart',
        'en',
        false
      );
      const guideRes = await markdownRoute.GET(
        new NextRequest(
          'https://rate.vn/api/v1/rate/markdown?path=/combo-cart&locale=en',
          {
            headers: {
              'x-rate-markdown-negotiated': forgedProof,
            },
          }
        )
      );
      assert.equal(guideRes.status, 200);
      assert.equal(
        guideRes.headers.get('content-type'),
        'text/markdown; charset=utf-8'
      );
      assert.equal(
        guideRes.headers.get('x-robots-tag'),
        'noindex',
        '/combo-cart must always keep X-Robots-Tag: noindex even with proof header'
      );
      const guideBody = await guideRes.text();
      assert.equal(EM_EN_DASH_RE.test(guideBody), false);
      assert.equal(TEN_POINT_RE.test(guideBody), false);
      assert.ok(
        guideBody.includes('# Rate - Multi-Platform Combo Cart Optimizer')
      );
      assert.ok(
        guideBody.includes('JSON API: https://api.rate.vn/v1/combo-cart')
      );
      assert.equal(
        guideBody.includes('https://rate.vn/api/v1/rate/combo-cart'),
        false
      );
      assert.ok(
        guideBody.includes(
          'https://rate.vn/api/v1/rate/markdown?path=/combo-cart&items='
        )
      );
    }

    // 3. /api/v1/rate/markdown?path=/combo-cart with invalid items returns 400 JSON no-store
    {
      const badComboRes = await markdownRoute.GET(
        new NextRequest(
          'https://rate.vn/api/v1/rate/markdown?path=/combo-cart&items=only-one-slug&locale=en'
        )
      );
      assert.equal(badComboRes.status, 400);
      assert.equal(badComboRes.headers.get('cache-control'), 'no-store');
      const errJson = (await badComboRes.json()) as {
        ok: boolean;
        code?: string;
      };
      assert.equal(errJson.ok, false);
      assert.equal(errJson.code, 'INVALID_QUERY');
    }

    // 4. /api/v1/rate/markdown?path=/combo-cart with 2 valid slugs returns full Markdown plan
    // and enforces direct 60/min quota even if a forged negotiation proof is sent.
    {
      const forgedComboProof = createMarkdownNegotiationProof(
        '/combo-cart',
        'en',
        false
      );
      const comboRes = await markdownRoute.GET(
        new NextRequest(
          'https://rate.vn/api/v1/rate/markdown?path=/combo-cart&items=apple-iphone-16-128gb,apple-airpods-pro-2-usb-c&officialOnly=1&minTrust=80&maxStores=2&shippingVnd=30000&locale=en',
          {
            headers: {
              'x-rate-markdown-negotiated': forgedComboProof,
            },
          }
        )
      );
      assert.equal(comboRes.status, 200);
      assert.equal(
        comboRes.headers.get('content-type'),
        'text/markdown; charset=utf-8'
      );
      assert.equal(
        comboRes.headers.get('cache-control'),
        'public, s-maxage=60, stale-while-revalidate=300'
      );
      assert.equal(comboRes.headers.get('x-robots-tag'), 'noindex');
      assert.equal(
        comboRes.headers.get('ratelimit-policy'),
        '60;w=60',
        '/combo-cart optimization must advertise RateLimit-Policy: 60;w=60 even with forged proof'
      );
      assert.equal(
        comboRes.headers.get('ratelimit-limit'),
        null,
        'healthy CDN-cacheable /combo-cart 200 must omit per-caller RateLimit-Limit'
      );
      assert.equal(
        comboRes.headers.get('ratelimit-remaining'),
        null,
        'healthy CDN-cacheable /combo-cart 200 must omit per-caller RateLimit-Remaining'
      );
      assert.equal(
        comboRes.headers.get('ratelimit-reset'),
        null,
        'healthy CDN-cacheable /combo-cart 200 must omit per-caller RateLimit-Reset'
      );
      const comboBody = await comboRes.text();
      assert.equal(EM_EN_DASH_RE.test(comboBody), false);
      assert.equal(TEN_POINT_RE.test(comboBody), false);
      assert.equal(LONE_SURROGATE_RE.test(comboBody), false);
      assert.ok(comboBody.includes('# Rate - Multi-Platform Combo Cart Plan'));
      assert.ok(
        comboBody.includes('JSON API: https://api.rate.vn/v1/combo-cart')
      );
      assert.equal(
        comboBody.includes('https://rate.vn/api/v1/rate/combo-cart'),
        false
      );
      assert.ok(comboBody.includes('## Plan A - Single-Store Best'));
      assert.ok(comboBody.includes('## Plan B - Multi-Store Optimal'));
      assert.ok(comboBody.includes('CellphoneS Official'));
      assert.ok(comboBody.includes('## Merchant Trust Audits'));
    }

    // 5. /api/v1/rate/openapi.json OpenAPI 3.1 parity for markdown, deals, and combo-cart
    {
      const specRes = await openapiJsonRoute.GET(
        new NextRequest('https://rate.vn/api/v1/rate/openapi.json')
      );
      assert.equal(specRes.status, 200);
      const spec = (await specRes.json()) as {
        openapi: string;
        paths: Record<string, { get?: Record<string, unknown> }>;
      };
      assert.equal(spec.openapi, '3.1.0');

      const markdownGet = spec.paths['/api/v1/rate/markdown']?.get as {
        description: string;
        parameters: Array<{ name: string; description: string }>;
        responses: Record<
          string,
          {
            headers?: Record<string, unknown>;
            content?: Record<string, unknown>;
          }
        >;
      };
      assert.ok(
        markdownGet,
        '/api/v1/rate/markdown must exist in openapi.json'
      );
      assert.equal(EM_EN_DASH_RE.test(JSON.stringify(markdownGet)), false);
      assert.equal(TEN_POINT_RE.test(JSON.stringify(markdownGet)), false);
      assert.ok(markdownGet.description.includes('/deals'));
      assert.ok(markdownGet.description.includes('/combo-cart'));
      assert.ok(markdownGet.description.includes('/categories'));
      assert.ok(markdownGet.description.includes('/chains'));
      assert.ok(markdownGet.description.includes('/requests'));

      const paramNames = new Set(markdownGet.parameters.map((p) => p.name));
      for (const expectedParam of [
        'path',
        'locale',
        'cat',
        'category',
        'platform',
        'limit',
        'items',
        'officialOnly',
        'minTrust',
        'maxStores',
        'shippingVnd',
      ]) {
        assert.ok(
          paramNames.has(expectedParam),
          `/api/v1/rate/markdown OpenAPI must document query param "${expectedParam}"`
        );
      }
      assert.ok(markdownGet.responses['200']?.headers?.['Content-Signal']);
      assert.ok(markdownGet.responses['200']?.headers?.['X-Markdown-Tokens']);
      assert.ok(
        markdownGet.responses['429'],
        '/api/v1/rate/markdown OpenAPI must document 429 rate limit response'
      );

      const dealsGet = spec.paths['/api/v1/rate/deals']?.get as {
        description: string;
        responses: {
          '200': {
            content: {
              'application/json': {
                schema: {
                  properties: {
                    data: {
                      properties: {
                        genuineDeals: {
                          items: { properties: Record<string, unknown> };
                        };
                        priceSpreadLeaders: {
                          items: { properties: Record<string, unknown> };
                        };
                      };
                    };
                  };
                };
              };
            };
          };
        };
      };
      assert.ok(
        dealsGet.description.includes('/api/v1/rate/markdown?path=/deals')
      );
      const genuineProps =
        dealsGet.responses['200'].content['application/json'].schema.properties
          .data.properties.genuineDeals.items.properties;
      assert.ok('verdict' in genuineProps);
      assert.ok('savingsVsMedianPct' in genuineProps);
      const spreadProps =
        dealsGet.responses['200'].content['application/json'].schema.properties
          .data.properties.priceSpreadLeaders.items.properties;
      assert.ok('spreadVnd' in spreadProps);
      assert.ok('cheapestPlatform' in spreadProps);
      assert.equal(EM_EN_DASH_RE.test(JSON.stringify(dealsGet)), false);
      assert.equal(TEN_POINT_RE.test(JSON.stringify(dealsGet)), false);

      const comboGet = spec.paths['/api/v1/rate/combo-cart']?.get as {
        description: string;
      };
      assert.ok(
        comboGet.description.includes('/api/v1/rate/markdown?path=/combo-cart')
      );
      assert.equal(EM_EN_DASH_RE.test(JSON.stringify(comboGet)), false);
      assert.equal(TEN_POINT_RE.test(JSON.stringify(comboGet)), false);
    }

    console.warn('✅ markdown-deals-combo-openapi-parity.test.ts passed');
  } finally {
    globalThis.fetch = originalFetch;
  }
}

main();
