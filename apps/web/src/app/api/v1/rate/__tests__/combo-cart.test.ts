import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { NextRequest } from 'next/server';
import { buildRateOpenApiSpec } from '@/server/rate/openapi';
import {
  deduplicateComboSlugs,
  executeComboCartOptimization,
  isSafeComboSlugToken,
  parseComboCartQuery,
} from '@/server/rate/combo-cart';
import * as comboCartRouteModule from '../combo-cart/route';
import { GET as ogGet } from '../og/route';
import { OG_TRUTH_CARD_CACHE_CONTROL } from '@/lib/og-truth-card';

process.env.NEXT_PUBLIC_SUPABASE_URL = 'https://stub.supabase.test';
process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY = 'anon-test-key';

const { GET, OPTIONS } = comboCartRouteModule;

let masterRows: Array<Record<string, unknown>> = [];
let itemRows: Array<Record<string, unknown>> = [];
const categoryRows: Array<Record<string, unknown>> = [
  { id: 'cat-phone', slug: 'smartphones' },
  { id: 'cat-earbud', slug: 'earbuds' },
  { id: 'cat-watch', slug: 'smartwatches' },
  { id: 'cat-tv', slug: 'tvs' },
];
let trustViewRows: Array<Record<string, unknown>> = [];
let productRows: Array<Record<string, unknown>> = [];
let merchantRows: Array<Record<string, unknown>> = [];
let priceHistoryRows: Array<Record<string, unknown>> = [];

const postgrestWantedValues = (filter: string | null): string[] | null =>
  filter?.startsWith('eq.')
    ? [filter.slice(3)]
    : filter?.startsWith('in.(')
      ? filter
          .slice(4, -1)
          .split(',')
          .map((s) => s.replace(/^"|"$/g, ''))
      : null;

const jsonResponse = (status: number, json: unknown) =>
  new Response(JSON.stringify(json), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });

function makeMaster(
  id: string,
  slug: string,
  name: string,
  categoryId: string,
  categorySlug: string,
  extra?: Partial<Record<string, unknown>>
) {
  return {
    id,
    slug,
    name,
    brand: 'Apple',
    model: name,
    category_id: categoryId,
    status: 'published',
    min_price: 5_000_000,
    max_price: 25_000_000,
    merchant_count: 3,
    metadata: { category_slug: categorySlug },
    specifications: { category_slug: categorySlug },
    ...extra,
  };
}

function makeTrustOfferRow(params: {
  id: string;
  clusterId: string;
  merchantId: string;
  merchantName: string;
  platform: string;
  priceCurrent: number;
  priceOriginal?: number | null;
  isOfficial?: boolean;
  dosafeRisk?: number | null;
  threatSource?: string | null;
  reviewRisk?: number | null;
  reviewBreakdown?: Record<string, unknown> | null;
  threatRisk?: number | null;
  availability?: 'in_stock' | 'out_of_stock' | 'discontinued';
}) {
  return {
    id: params.id,
    cluster_id: params.clusterId,
    merchant_id: params.merchantId,
    platform: params.platform,
    platform_item_id: `item-${params.id}`,
    title: `${params.merchantName} listing ${params.id}`,
    price_current: params.priceCurrent,
    price_original: params.priceOriginal ?? null,
    stock: 10,
    historical_sold: 50,
    rating_star: 4.9,
    rating_count: 100,
    url: `https://shopee.vn/product/100/${params.id}`,
    merchant_name: params.merchantName,
    merchant_is_official: params.isOfficial ?? false,
    merchant_location: 'TP.HCM',
    threat_risk_score:
      params.threatRisk === undefined
        ? (params.dosafeRisk ?? 0)
        : params.threatRisk,
    threat_source:
      params.threatSource === undefined ? 'dosafe' : params.threatSource,
    dosafe_risk_score: params.dosafeRisk === undefined ? 0 : params.dosafeRisk,
    review_risk_score: params.reviewRisk === undefined ? 0 : params.reviewRisk,
    review_risk_breakdown:
      params.reviewBreakdown === undefined
        ? { total_reviews: 25 }
        : params.reviewBreakdown,
    availability: params.availability ?? 'in_stock',
  };
}

function syncDerivedProductAndMerchantRows(
  specs: Array<{
    id: string;
    platform: string;
    name: string;
    isOfficial: boolean;
    dosafeRisk: number | null;
    reviewRisk: number | null;
    reviewBreakdown: Record<string, unknown> | null;
    followerCount: number;
  }>
) {
  productRows = trustViewRows.map((r) => ({
    id: r.id,
    cluster_id: r.cluster_id,
    merchant_id: r.merchant_id,
    platform: r.platform,
    platform_item_id: r.platform_item_id,
    title: r.title,
    price_current: r.price_current,
    price_original: r.price_original,
    stock: r.stock,
    historical_sold: r.historical_sold,
    rating_star: r.rating_star,
    rating_count: r.rating_count,
    url: r.url,
    availability: r.availability,
  }));
  merchantRows = specs.map((m) => ({
    id: m.id,
    platform: m.platform,
    platform_shop_id: `shop-${m.id}`,
    name: m.name,
    slug: null,
    url: `https://shopee.vn/shop/${m.id}`,
    is_official: m.isOfficial,
    rating_star: 4.9,
    follower_count: m.followerCount,
    location: 'TP.HCM',
    risk_score: m.dosafeRisk ?? 0,
    review_risk_score: m.reviewRisk ?? 0,
    review_risk_breakdown: m.reviewBreakdown,
    metadata:
      m.dosafeRisk !== null ? { dosafe_risk_score: m.dosafeRisk } : null,
    metadata_dosafe_risk_score: m.dosafeRisk,
    created_at: '2026-01-01T00:00:00Z',
    updated_at: '2026-01-01T00:00:00Z',
  }));
}

async function main() {
  console.warn('Testing GET /api/v1/rate/combo-cart (#1882)');

  // 1. Route module strictly exports GET and OPTIONS only (Next.js App Router clean)
  assert.deepEqual(Object.keys(comboCartRouteModule).sort(), [
    'GET',
    'OPTIONS',
  ]);

  // 2. Source-level hygiene: zero @repo/shared-data/server, zero SUPABASE_SECRET_KEY, zero em/en dashes
  for (const relPath of [
    '../../../../../lib/combo-cart-optimizer.ts',
    '../../../../../lib/merchant-trust-badge.ts',
    '../../../../../server/rate/combo-cart.ts',
    '../combo-cart/route.ts',
    '../../../../../server/rate/openapi.ts',
    '../../../../../lib/__tests__/combo-cart-optimizer.test.ts',
    './combo-cart.test.ts',
  ]) {
    const src = readFileSync(path.resolve(__dirname, relPath), 'utf8');
    assert.equal(
      src.includes('\u2014') || src.includes('\u2013'),
      false,
      `${relPath} must not contain em-dash or en-dash`
    );
  }
  const serverServiceSrc = readFileSync(
    path.resolve(__dirname, '../../../../../server/rate/combo-cart.ts'),
    'utf8'
  );
  assert.ok(serverServiceSrc.startsWith("import 'server-only';"));
  assert.equal(serverServiceSrc.includes('@repo/shared-data/server'), false);
  assert.equal(serverServiceSrc.includes('SUPABASE_SECRET_KEY'), false);
  const routeSrc = readFileSync(
    path.resolve(__dirname, '../combo-cart/route.ts'),
    'utf8'
  );
  assert.equal(routeSrc.includes('@repo/shared-data/server'), false);
  assert.equal(routeSrc.includes('SUPABASE_SECRET_KEY'), false);
  const ogRouteSrc = readFileSync(
    path.resolve(__dirname, '../og/route.ts'),
    'utf8'
  );
  assert.equal(ogRouteSrc.includes('@repo/shared-data/server'), false);
  assert.equal(ogRouteSrc.includes('SUPABASE_SECRET_KEY'), false);
  assert.ok(ogRouteSrc.includes('executeComboCartOptimization'));

  const origFetch = globalThis.fetch;
  const prevItemModelFlag = process.env.RATE_ITEM_MODEL;

  try {
    globalThis.fetch = (async (
      input: RequestInfo | URL,
      init?: RequestInit
    ) => {
      const url =
        typeof input === 'string'
          ? input
          : input instanceof URL
            ? input.href
            : input.url;
      if (url.startsWith('data:')) {
        return origFetch(input, init);
      }
      const { pathname, searchParams } = new URL(url);

      if (pathname === '/rest/v1/categories') {
        const wantedIds = postgrestWantedValues(searchParams.get('id'));
        const rows = wantedIds
          ? categoryRows.filter((c) => wantedIds.includes(String(c.id)))
          : categoryRows;
        return jsonResponse(200, rows);
      }
      if (pathname === '/rest/v1/items') {
        const from = Number(searchParams.get('offset') ?? 0);
        if (from > 0) return jsonResponse(200, []);
        // No stored Item lists a previous slug (`metadata` contains filter), DOS/Rate#2290.
        if (searchParams.get('metadata')) return jsonResponse(200, []);
        const wantedSlugs = postgrestWantedValues(searchParams.get('slug'));
        const wantedIds = postgrestWantedValues(searchParams.get('id'));
        const wantedStatuses = postgrestWantedValues(
          searchParams.get('status')
        );
        return jsonResponse(
          200,
          itemRows.filter((row) => {
            if (wantedSlugs && !wantedSlugs.includes(String(row.slug ?? ''))) {
              return false;
            }
            if (wantedIds && !wantedIds.includes(String(row.id ?? ''))) {
              return false;
            }
            if (
              wantedStatuses &&
              !wantedStatuses.includes(String(row.status ?? ''))
            ) {
              return false;
            }
            return true;
          })
        );
      }
      if (pathname === '/rest/v1/master_products') {
        const from = Number(searchParams.get('offset') ?? 0);
        if (from > 0) return jsonResponse(200, []);
        const wantedSlugs = postgrestWantedValues(searchParams.get('slug'));
        const wantedIds = postgrestWantedValues(searchParams.get('id'));
        const wantedItemIds = postgrestWantedValues(
          searchParams.get('item_id')
        );
        const wantedStatuses = postgrestWantedValues(
          searchParams.get('status')
        );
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
            if (
              wantedStatuses &&
              !wantedStatuses.includes(String(row.status ?? ''))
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
      if (pathname === '/rest/v1/products') {
        const wantedClusters = postgrestWantedValues(
          searchParams.get('cluster_id')
        );
        const wantedMerchants = postgrestWantedValues(
          searchParams.get('merchant_id')
        );
        const filtered = productRows.filter((row) => {
          if (
            wantedClusters &&
            !wantedClusters.includes(String(row.cluster_id ?? ''))
          ) {
            return false;
          }
          if (
            wantedMerchants &&
            !wantedMerchants.includes(String(row.merchant_id ?? ''))
          ) {
            return false;
          }
          return true;
        });
        const from = Number(searchParams.get('offset') ?? 0);
        const size = Number(searchParams.get('limit') ?? filtered.length);
        return jsonResponse(200, filtered.slice(from, from + size));
      }
      if (pathname === '/rest/v1/merchants') {
        const wantedIds = postgrestWantedValues(searchParams.get('id'));
        const filtered = wantedIds
          ? merchantRows.filter((m) => wantedIds.includes(String(m.id ?? '')))
          : merchantRows;
        return jsonResponse(200, filtered);
      }
      if (pathname === '/rest/v1/price_history') {
        const wantedProductIds = postgrestWantedValues(
          searchParams.get('product_id')
        );
        const filtered = wantedProductIds
          ? priceHistoryRows.filter((ph) =>
              wantedProductIds.includes(String(ph.product_id ?? ''))
            )
          : priceHistoryRows;
        return jsonResponse(200, filtered);
      }
      return jsonResponse(200, []);
    }) as typeof fetch;

    // 3. CORS OPTIONS preflight
    const optRes = await OPTIONS();
    assert.equal(optRes.status, 204);
    assert.equal(optRes.headers.get('access-control-allow-origin'), '*');
    assert.equal(
      optRes.headers.get('access-control-allow-methods'),
      'GET, OPTIONS'
    );

    // 4. Query validation: missing, 1 item, 6 items, prototype keys, invalid options -> 400 + no-store
    const badUrls = [
      'http://localhost/api/v1/rate/combo-cart',
      'http://localhost/api/v1/rate/combo-cart?items=',
      'http://localhost/api/v1/rate/combo-cart?items=only-one-slug',
      'http://localhost/api/v1/rate/combo-cart?items=dup-slug,DUP-SLUG',
      'http://localhost/api/v1/rate/combo-cart?items=s1,s2,s3,s4,s5,s6',
      'http://localhost/api/v1/rate/combo-cart?items=s1,__proto__',
      'http://localhost/api/v1/rate/combo-cart?items=s1,s2,constructor',
      'http://localhost/api/v1/rate/combo-cart?items=s1,toString',
      'http://localhost/api/v1/rate/combo-cart?items=s1,s2&officialOnly=2',
      'http://localhost/api/v1/rate/combo-cart?items=s1,s2&officialOnly=true',
      'http://localhost/api/v1/rate/combo-cart?items=s1,s2&minTrust=-1',
      'http://localhost/api/v1/rate/combo-cart?items=s1,s2&minTrust=101',
      'http://localhost/api/v1/rate/combo-cart?items=s1,s2&minTrust=0x50',
      'http://localhost/api/v1/rate/combo-cart?items=s1,s2&maxStores=0',
      'http://localhost/api/v1/rate/combo-cart?items=s1,s2&maxStores=6',
      'http://localhost/api/v1/rate/combo-cart?items=s1,s2&maxStores=1.5',
      'http://localhost/api/v1/rate/combo-cart?items=s1,s2&shippingVnd=-10',
      'http://localhost/api/v1/rate/combo-cart?items=s1,s2&shippingVnd=500001',
      'http://localhost/api/v1/rate/combo-cart?items=s1,s2&shippingVnd=10.5',
    ];
    for (let i = 0; i < badUrls.length; i++) {
      const res = await GET(
        new NextRequest(badUrls[i]!, {
          headers: { 'x-forwarded-for': `198.51.100.${10 + i}` },
        })
      );
      assert.equal(res.status, 400, `expected 400 for ${badUrls[i]}`);
      assert.equal(res.headers.get('cache-control'), 'no-store');
      assert.equal(res.headers.get('access-control-allow-origin'), '*');
      const body = (await res.json()) as { ok: boolean; code?: string };
      assert.equal(body.ok, false);
      assert.equal(body.code, 'INVALID_QUERY');
    }

    // 5. End-to-end master + Item slug resolution, bait/OOS filtering, merchant-wide audit, Plan A/B
    process.env.RATE_ITEM_MODEL = 'item';
    const ITEM_PHONE_ID = 'item-1111-1111-4111-8111-111111111111';
    const MASTER_PHONE_128_ID = '11111111-1111-4111-8111-111111111111';
    const MASTER_PHONE_256_RETIRED_PARENT =
      '11111111-1111-4111-8111-111111111112';
    const MASTER_EARBUD_ID = '22222222-2222-4222-8222-222222222222';
    const MASTER_WATCH_ID = '33333333-3333-4333-8333-333333333333';
    const MASTER_OUTSIDE_ID = '44444444-4444-4444-8444-444444444444';

    const MERCHANT_CELLPHONES = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1';
    const MERCHANT_SHOPEE_MALL = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa2';
    const MERCHANT_SHADY_TRAP = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa3';
    const MERCHANT_UNSCORED = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa4';
    const MERCHANT_OUTSIDE_TRAP = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa6';

    itemRows = [
      {
        id: ITEM_PHONE_ID,
        item_key: 'apple:iphone-16',
        slug: 'apple-iphone-16',
        name: 'Apple iPhone 16',
        brand: 'Apple',
        model: 'iPhone 16',
        category_id: 'cat-phone',
        default_variant_id: MASTER_PHONE_128_ID,
        status: 'published',
      },
    ];
    masterRows = [
      makeMaster(
        MASTER_PHONE_128_ID,
        'apple-iphone-16-128gb',
        'Apple iPhone 16 128GB',
        'cat-phone',
        'smartphones',
        { item_id: ITEM_PHONE_ID, variant_key: '128gb', storage_gb: 128 }
      ),
      makeMaster(
        MASTER_PHONE_256_RETIRED_PARENT,
        'apple-iphone-16-256gb',
        'Apple iPhone 16 256GB (Retired)',
        'cat-phone',
        'smartphones',
        {
          item_id: ITEM_PHONE_ID,
          variant_key: '256gb',
          storage_gb: 256,
          status: 'archived',
        }
      ),
      makeMaster(
        MASTER_EARBUD_ID,
        'apple-airpods-pro-2-usb-c',
        'Apple AirPods Pro 2 USB-C',
        'cat-earbud',
        'earbuds'
      ),
      makeMaster(
        MASTER_WATCH_ID,
        'apple-watch-series-10-42mm',
        'Apple Watch Series 10 42mm',
        'cat-watch',
        'smartwatches'
      ),
      makeMaster(
        MASTER_OUTSIDE_ID,
        'apple-ipad-pro-m4-256gb',
        'Apple iPad Pro M4 256GB',
        'cat-phone',
        'tablets'
      ),
    ];

    trustViewRows = [
      // Phone offers: CellphoneS 20M (official, safe), Shopee Mall 18.8M (official, safe), Unscored 15M (rejected at default minTrust=80), Bait 3M
      makeTrustOfferRow({
        id: 'off-p-cps',
        clusterId: MASTER_PHONE_128_ID,
        merchantId: MERCHANT_CELLPHONES,
        merchantName: 'CellphoneS',
        platform: 'cellphones',
        priceCurrent: 20_000_000,
        isOfficial: true,
        dosafeRisk: 5,
        reviewRisk: 8,
        threatRisk: 8,
      }),
      makeTrustOfferRow({
        id: 'off-p-mall',
        clusterId: MASTER_PHONE_128_ID,
        merchantId: MERCHANT_SHOPEE_MALL,
        merchantName: 'Apple Flagship Store',
        platform: 'shopee',
        priceCurrent: 18_800_000,
        isOfficial: true,
        dosafeRisk: 4,
        reviewRisk: 10,
        threatRisk: 10,
      }),
      makeTrustOfferRow({
        id: 'off-p-unscored',
        clusterId: MASTER_PHONE_128_ID,
        merchantId: MERCHANT_UNSCORED,
        merchantName: 'Unscored Seller',
        platform: 'shopee',
        priceCurrent: 15_000_000,
        isOfficial: false,
        dosafeRisk: 0,
        threatSource: null,
        reviewRisk: 0,
        reviewBreakdown: null,
        threatRisk: 0,
      }),
      makeTrustOfferRow({
        id: 'off-p-bait',
        clusterId: MASTER_PHONE_128_ID,
        merchantId: MERCHANT_SHADY_TRAP,
        merchantName: 'Shady Trap Shop',
        platform: 'lazada',
        priceCurrent: 3_000_000,
        isOfficial: false,
        dosafeRisk: 10,
        reviewRisk: 10,
        threatRisk: 10,
      }),

      // Earbud offers: CellphoneS 6M, Shady Trap 5.7M (inflated original price at median!), risky 5.5M (filtered by minTrust=80), Official Mall 5.2M (out of stock!)
      makeTrustOfferRow({
        id: 'off-e-cps',
        clusterId: MASTER_EARBUD_ID,
        merchantId: MERCHANT_CELLPHONES,
        merchantName: 'CellphoneS',
        platform: 'cellphones',
        priceCurrent: 6_000_000,
        isOfficial: true,
        dosafeRisk: 5,
        reviewRisk: 8,
        threatRisk: 8,
      }),
      makeTrustOfferRow({
        id: 'off-e-other-risky',
        clusterId: MASTER_EARBUD_ID,
        merchantId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa5',
        merchantName: 'Risky Shop',
        platform: 'tiktok',
        priceCurrent: 5_500_000,
        isOfficial: false,
        dosafeRisk: 30,
        reviewRisk: 25,
        threatRisk: 30,
      }),
      makeTrustOfferRow({
        id: 'off-e-trap',
        clusterId: MASTER_EARBUD_ID,
        merchantId: MERCHANT_SHADY_TRAP,
        merchantName: 'Shady Trap Shop',
        platform: 'lazada',
        priceCurrent: 5_700_000,
        priceOriginal: 9_000_000,
        isOfficial: false,
        dosafeRisk: 10,
        reviewRisk: 10,
        threatRisk: 10,
      }),
      makeTrustOfferRow({
        id: 'off-e-mall-oos',
        clusterId: MASTER_EARBUD_ID,
        merchantId: MERCHANT_SHOPEE_MALL,
        merchantName: 'Apple Flagship Store',
        platform: 'shopee',
        priceCurrent: 5_200_000,
        isOfficial: true,
        dosafeRisk: 4,
        reviewRisk: 10,
        threatRisk: 10,
        availability: 'out_of_stock',
      }),

      // Watch offers: CellphoneS 11M, Shopee Mall 10M
      makeTrustOfferRow({
        id: 'off-w-cps',
        clusterId: MASTER_WATCH_ID,
        merchantId: MERCHANT_CELLPHONES,
        merchantName: 'CellphoneS',
        platform: 'cellphones',
        priceCurrent: 11_000_000,
        isOfficial: true,
        dosafeRisk: 5,
        reviewRisk: 8,
        threatRisk: 8,
      }),
      makeTrustOfferRow({
        id: 'off-w-mall',
        clusterId: MASTER_WATCH_ID,
        merchantId: MERCHANT_SHOPEE_MALL,
        merchantName: 'Apple Flagship Store',
        platform: 'shopee',
        priceCurrent: 10_000_000,
        isOfficial: true,
        dosafeRisk: 4,
        reviewRisk: 10,
        threatRisk: 10,
      }),

      // Outside product where MERCHANT_OUTSIDE_TRAP has a fake discount (even though clean on cart items)
      makeTrustOfferRow({
        id: 'off-out-cps',
        clusterId: MASTER_OUTSIDE_ID,
        merchantId: MERCHANT_CELLPHONES,
        merchantName: 'CellphoneS',
        platform: 'cellphones',
        priceCurrent: 25_000_000,
        isOfficial: true,
        dosafeRisk: 5,
        reviewRisk: 8,
        threatRisk: 8,
      }),
      makeTrustOfferRow({
        id: 'off-out-trap',
        clusterId: MASTER_OUTSIDE_ID,
        merchantId: MERCHANT_OUTSIDE_TRAP,
        merchantName: 'CleanInCart FakeOutside',
        platform: 'lazada',
        priceCurrent: 25_000_000,
        priceOriginal: 36_000_000,
        isOfficial: true,
        dosafeRisk: 5,
        reviewRisk: 8,
        threatRisk: 8,
      }),
    ];
    syncDerivedProductAndMerchantRows([
      {
        id: MERCHANT_CELLPHONES,
        platform: 'cellphones',
        name: 'CellphoneS',
        isOfficial: true,
        dosafeRisk: 5,
        reviewRisk: 8,
        reviewBreakdown: { total_reviews: 25 },
        followerCount: 100000,
      },
      {
        id: MERCHANT_SHOPEE_MALL,
        platform: 'shopee',
        name: 'Apple Flagship Store',
        isOfficial: true,
        dosafeRisk: 4,
        reviewRisk: 10,
        reviewBreakdown: { total_reviews: 25 },
        followerCount: 200000,
      },
      {
        id: MERCHANT_SHADY_TRAP,
        platform: 'lazada',
        name: 'Shady Trap Shop',
        isOfficial: false,
        dosafeRisk: 10,
        reviewRisk: 10,
        reviewBreakdown: { total_reviews: 25 },
        followerCount: 5000,
      },
      {
        id: MERCHANT_UNSCORED,
        platform: 'shopee',
        name: 'Unscored Seller',
        isOfficial: false,
        dosafeRisk: null,
        reviewRisk: 0,
        reviewBreakdown: null,
        followerCount: 500,
      },
      {
        id: MERCHANT_OUTSIDE_TRAP,
        platform: 'lazada',
        name: 'CleanInCart FakeOutside',
        isOfficial: true,
        dosafeRisk: 5,
        reviewRisk: 8,
        reviewBreakdown: { total_reviews: 25 },
        followerCount: 50000,
      },
    ]);
    priceHistoryRows = [
      {
        id: 1,
        product_id: 'off-e-trap',
        price: 5_700_000,
        price_original: 9_000_000,
        recorded_at: '2026-11-20T00:00:00Z',
        source: 'crawler',
      },
      {
        id: 2,
        product_id: 'off-out-trap',
        price: 25_000_000,
        price_original: 36_000_000,
        recorded_at: '2026-11-20T00:00:00Z',
        source: 'crawler',
      },
    ];

    const res200 = await GET(
      new NextRequest(
        'http://localhost/api/v1/rate/combo-cart?items=apple-iphone-16,apple-airpods-pro-2-usb-c,apple-watch-series-10-42mm&minTrust=80&maxStores=3&shippingVnd=30000',
        { headers: { 'x-forwarded-for': '203.0.113.50' } }
      )
    );
    assert.equal(res200.status, 200);
    assert.equal(
      res200.headers.get('cache-control'),
      'public, s-maxage=60, stale-while-revalidate=300'
    );
    assert.equal(res200.headers.get('access-control-allow-origin'), '*');

    const payload = (await res200.json()) as {
      ok: boolean;
      data: {
        items: Array<{
          requestedSlug: string;
          resolvedSlug: string;
          itemSlug: string | null;
          productHref: string | null;
          found: boolean;
        }>;
        missingSlugs: string[];
        singleStoreBest: {
          totalVnd: number;
          distinctStoreCount: number;
          storeGroups: Array<{
            storeKey: string;
            trustBadge: {
              verifiedSafe: boolean;
              badgeCode: string | null;
              auditScope: string;
            };
          }>;
        } | null;
        multiStoreOptimal: {
          totalVnd: number;
          distinctStoreCount: number;
          shippingVnd: number;
          storeGroups: Array<{
            storeKey: string;
            trustBadge: {
              verifiedSafe: boolean;
              failedReasons: string[];
              auditScope: string;
            };
          }>;
        } | null;
        savingsVsSingleStoreVnd: number;
        uncoveredSlugs: string[];
        merchantBadges: Array<{
          storeKey: string;
          verifiedSafe: boolean;
          auditScope: string;
          cartOfferCount: number;
          cartFakeDiscountCount: number;
          failedReasons: string[];
        }>;
      };
    };

    assert.equal(payload.ok, true);
    assert.deepEqual(payload.data.missingSlugs, []);
    assert.deepEqual(payload.data.uncoveredSlugs, []);

    // Item slug 'apple-iphone-16' resolved to default variant 'apple-iphone-16-128gb'
    assert.equal(payload.data.items[0]!.requestedSlug, 'apple-iphone-16');
    assert.equal(payload.data.items[0]!.resolvedSlug, 'apple-iphone-16-128gb');
    assert.equal(payload.data.items[0]!.itemSlug, 'apple-iphone-16');
    assert.equal(
      payload.data.items[0]!.productHref,
      '/smartphones/apple-iphone-16'
    );

    // Plan A: CellphoneS covers all 3: 20M + 6M + 11M + 30k = 37,030,000, verified_safe via merchant_wide audit
    assert.ok(payload.data.singleStoreBest);
    assert.equal(payload.data.singleStoreBest.totalVnd, 37_030_000);
    assert.equal(
      payload.data.singleStoreBest.storeGroups[0]!.trustBadge.verifiedSafe,
      true
    );
    assert.equal(
      payload.data.singleStoreBest.storeGroups[0]!.trustBadge.auditScope,
      'merchant_wide'
    );

    // Plan B: Apple Flagship Store (phone 18.8M + watch 10M) + Shady Trap Shop (earbud 5.7M) = 34.5M + 2*30k = 34,560,000
    assert.ok(payload.data.multiStoreOptimal);
    assert.equal(payload.data.multiStoreOptimal.totalVnd, 34_560_000);
    assert.equal(payload.data.multiStoreOptimal.distinctStoreCount, 2);
    assert.equal(payload.data.multiStoreOptimal.shippingVnd, 60_000);
    assert.equal(payload.data.savingsVsSingleStoreVnd, 2_470_000);

    // Shady Trap Shop fails verifiedSafe due to active fake discount markup
    const shadyBadge = payload.data.merchantBadges.find(
      (b) => b.storeKey === MERCHANT_SHADY_TRAP
    );
    assert.ok(shadyBadge);
    assert.equal(shadyBadge.verifiedSafe, false);
    assert.equal(shadyBadge.auditScope, 'merchant_wide');
    assert.equal(shadyBadge.cartFakeDiscountCount, 1);
    assert.ok(
      shadyBadge.failedReasons.includes('active_fake_discounts_detected')
    );

    // 5b. officialOnly=1 excludes Shady Trap Shop (non-official) so Plan B switches to Apple Flagship + CellphoneS
    const resOfficialOnly = await GET(
      new NextRequest(
        'http://localhost/api/v1/rate/combo-cart?items=apple-iphone-16,apple-airpods-pro-2-usb-c,apple-watch-series-10-42mm&officialOnly=1&minTrust=80&maxStores=3&shippingVnd=0',
        { headers: { 'x-forwarded-for': '203.0.113.55' } }
      )
    );
    assert.equal(resOfficialOnly.status, 200);
    const officialPayload = (await resOfficialOnly.json()) as {
      ok: boolean;
      data: {
        multiStoreOptimal: {
          totalVnd: number;
          allOfficial: boolean;
        } | null;
      };
    };
    assert.ok(officialPayload.data.multiStoreOptimal);
    assert.equal(officialPayload.data.multiStoreOptimal.allOfficial, true);
    assert.equal(officialPayload.data.multiStoreOptimal.totalVnd, 34_800_000);

    // 5c. Merchant clean in cart but fake discount on OUTSIDE product -> merchant_wide audit denies verified_safe
    trustViewRows.push(
      makeTrustOfferRow({
        id: 'off-w-outside-trap',
        clusterId: MASTER_WATCH_ID,
        merchantId: MERCHANT_OUTSIDE_TRAP,
        merchantName: 'CleanInCart FakeOutside',
        platform: 'lazada',
        priceCurrent: 8_000_000,
        isOfficial: true,
        dosafeRisk: 5,
        reviewRisk: 8,
        threatRisk: 8,
      })
    );
    syncDerivedProductAndMerchantRows([
      {
        id: MERCHANT_CELLPHONES,
        platform: 'cellphones',
        name: 'CellphoneS',
        isOfficial: true,
        dosafeRisk: 5,
        reviewRisk: 8,
        reviewBreakdown: { total_reviews: 25 },
        followerCount: 100000,
      },
      {
        id: MERCHANT_SHOPEE_MALL,
        platform: 'shopee',
        name: 'Apple Flagship Store',
        isOfficial: true,
        dosafeRisk: 4,
        reviewRisk: 10,
        reviewBreakdown: { total_reviews: 25 },
        followerCount: 200000,
      },
      {
        id: MERCHANT_OUTSIDE_TRAP,
        platform: 'lazada',
        name: 'CleanInCart FakeOutside',
        isOfficial: true,
        dosafeRisk: 5,
        reviewRisk: 8,
        reviewBreakdown: { total_reviews: 25 },
        followerCount: 50000,
      },
    ]);
    const resOutsideTrap = await GET(
      new NextRequest(
        'http://localhost/api/v1/rate/combo-cart?items=apple-iphone-16,apple-watch-series-10-42mm&shippingVnd=0',
        { headers: { 'x-forwarded-for': '203.0.113.57' } }
      )
    );
    assert.equal(resOutsideTrap.status, 200);
    const outsideTrapBody = (await resOutsideTrap.json()) as {
      ok: boolean;
      data: {
        merchantBadges: Array<{
          storeKey: string;
          verifiedSafe: boolean;
          auditScope: string;
          cartFakeDiscountCount: number;
          failedReasons: string[];
        }>;
      };
    };
    const outsideTrapBadge = outsideTrapBody.data.merchantBadges.find(
      (b) => b.storeKey === MERCHANT_OUTSIDE_TRAP
    );
    assert.ok(outsideTrapBadge);
    assert.equal(outsideTrapBadge.auditScope, 'merchant_wide');
    assert.equal(outsideTrapBadge.cartFakeDiscountCount, 0);
    assert.equal(outsideTrapBadge.verifiedSafe, false);
    assert.ok(
      outsideTrapBadge.failedReasons.includes('active_fake_discounts_detected')
    );

    // 5d. Unavailable merchant-wide audit fails closed (missing_fake_discount_audit, cart_only_unverified)
    const MERCHANT_NO_PROFILE = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa9';
    trustViewRows.push(
      makeTrustOfferRow({
        id: 'off-e-noprof',
        clusterId: MASTER_EARBUD_ID,
        merchantId: MERCHANT_NO_PROFILE,
        merchantName: 'Unbacked Profile Store',
        platform: 'tiki',
        priceCurrent: 4_800_000,
        isOfficial: true,
        dosafeRisk: 5,
        reviewRisk: 8,
        threatRisk: 8,
      })
    );
    const resNoProfile = await GET(
      new NextRequest(
        'http://localhost/api/v1/rate/combo-cart?items=apple-airpods-pro-2-usb-c,apple-watch-series-10-42mm&shippingVnd=0',
        { headers: { 'x-forwarded-for': '203.0.113.58' } }
      )
    );
    assert.equal(resNoProfile.status, 200);
    const noProfBody = (await resNoProfile.json()) as {
      ok: boolean;
      data: {
        merchantBadges: Array<{
          storeKey: string;
          verifiedSafe: boolean;
          auditScope: string;
          failedReasons: string[];
        }>;
      };
    };
    const noProfBadge = noProfBody.data.merchantBadges.find(
      (b) => b.storeKey === MERCHANT_NO_PROFILE
    );
    assert.ok(noProfBadge);
    assert.equal(noProfBadge.auditScope, 'cart_only_unverified');
    assert.equal(noProfBadge.verifiedSafe, false);
    assert.ok(
      noProfBadge.failedReasons.includes('missing_fake_discount_audit')
    );

    // 5d-2. Merchant profile containing an unclustered/unaudited advertised discount fails closed
    const MERCHANT_UNCLUSTERED = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa7';
    trustViewRows.push(
      makeTrustOfferRow({
        id: 'off-w-unclustered-clean',
        clusterId: MASTER_WATCH_ID,
        merchantId: MERCHANT_UNCLUSTERED,
        merchantName: 'Unclustered Discount Mall',
        platform: 'lazada',
        priceCurrent: 7_500_000,
        isOfficial: true,
        dosafeRisk: 4,
        reviewRisk: 8,
        threatRisk: 8,
      })
    );
    productRows.push(
      {
        id: 'off-w-unclustered-clean',
        cluster_id: MASTER_WATCH_ID,
        merchant_id: MERCHANT_UNCLUSTERED,
        platform: 'lazada',
        platform_item_id: 'item-off-w-unclustered-clean',
        title: 'Clean watch offer',
        price_current: 7_500_000,
        price_original: null,
        stock: 10,
        historical_sold: 50,
        rating_star: 4.9,
        rating_count: 100,
        url: 'https://shopee.vn/product/100/clean',
        availability: 'in_stock',
      },
      {
        // Active listing with cluster_id = null -> no discount_analysis verdict,
        // yet advertises a strikethrough discount (price_original > price_current).
        id: 'off-unclustered-sale',
        cluster_id: null,
        merchant_id: MERCHANT_UNCLUSTERED,
        platform: 'lazada',
        platform_item_id: 'item-off-unclustered-sale',
        title: 'Unclustered discounted accessory',
        price_current: 500_000,
        price_original: 900_000,
        stock: 10,
        historical_sold: 10,
        rating_star: 4.8,
        rating_count: 20,
        url: 'https://shopee.vn/product/100/unclustered-sale',
        availability: 'in_stock',
      }
    );
    merchantRows.push({
      id: MERCHANT_UNCLUSTERED,
      platform: 'lazada',
      platform_shop_id: `shop-${MERCHANT_UNCLUSTERED}`,
      name: 'Unclustered Discount Mall',
      slug: null,
      url: `https://shopee.vn/shop/${MERCHANT_UNCLUSTERED}`,
      is_official: true,
      rating_star: 4.9,
      follower_count: 25_000,
      location: 'TP.HCM',
      risk_score: 4,
      review_risk_score: 8,
      review_risk_breakdown: { total_reviews: 40 },
      metadata: { dosafe_risk_score: 4 },
      metadata_dosafe_risk_score: 4,
      created_at: '2026-01-01T00:00:00Z',
      updated_at: '2026-01-01T00:00:00Z',
    });
    const resUnclustered = await GET(
      new NextRequest(
        'http://localhost/api/v1/rate/combo-cart?items=apple-airpods-pro-2-usb-c,apple-watch-series-10-42mm&shippingVnd=0',
        { headers: { 'x-forwarded-for': '203.0.113.62' } }
      )
    );
    assert.equal(resUnclustered.status, 200);
    const unclusteredBody = (await resUnclustered.json()) as {
      data: {
        merchantBadges: Array<{
          storeKey: string;
          verifiedSafe: boolean;
          auditScope: string;
          signals: { activeFakeDiscountCount: number | null };
          failedReasons: string[];
        }>;
      };
    };
    const unclusteredBadge = unclusteredBody.data.merchantBadges.find(
      (b) => b.storeKey === MERCHANT_UNCLUSTERED
    );
    assert.ok(unclusteredBadge);
    assert.equal(unclusteredBadge.auditScope, 'merchant_wide');
    assert.equal(unclusteredBadge.verifiedSafe, false);
    assert.equal(unclusteredBadge.signals.activeFakeDiscountCount, null);
    assert.ok(
      unclusteredBadge.failedReasons.includes('missing_fake_discount_audit')
    );

    // 5e. Order-invariant reviewRisk + breakdown pairing across cart items
    const MERCHANT_MIXED_REV = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa8';
    trustViewRows.push(
      makeTrustOfferRow({
        id: 'off-p-mix',
        clusterId: MASTER_PHONE_128_ID,
        merchantId: MERCHANT_MIXED_REV,
        merchantName: 'Mixed Evidence Store',
        platform: 'tiki',
        priceCurrent: 17_000_000,
        isOfficial: true,
        dosafeRisk: 5,
        reviewRisk: 0,
        reviewBreakdown: { total_reviews: 0 },
        threatRisk: 5,
      }),
      makeTrustOfferRow({
        id: 'off-w-mix',
        clusterId: MASTER_WATCH_ID,
        merchantId: MERCHANT_MIXED_REV,
        merchantName: 'Mixed Evidence Store',
        platform: 'tiki',
        priceCurrent: 7_000_000,
        isOfficial: true,
        dosafeRisk: 5,
        reviewRisk: 25,
        reviewBreakdown: { total_reviews: 12 },
        threatRisk: 15,
      })
    );
    const resOrderA = await GET(
      new NextRequest(
        'http://localhost/api/v1/rate/combo-cart?items=apple-iphone-16,apple-watch-series-10-42mm&shippingVnd=0',
        { headers: { 'x-forwarded-for': '203.0.113.59' } }
      )
    );
    const resOrderB = await GET(
      new NextRequest(
        'http://localhost/api/v1/rate/combo-cart?items=apple-watch-series-10-42mm,apple-iphone-16&shippingVnd=0',
        { headers: { 'x-forwarded-for': '203.0.113.60' } }
      )
    );
    const bodyOrderA = (await resOrderA.json()) as {
      data: {
        merchantBadges: Array<{
          storeKey: string;
          verifiedSafe: boolean;
          failedReasons: string[];
          signals: { reviewRiskScore: number | null };
        }>;
      };
    };
    const bodyOrderB = (await resOrderB.json()) as typeof bodyOrderA;
    const mixBadgeA = bodyOrderA.data.merchantBadges.find(
      (b) => b.storeKey === MERCHANT_MIXED_REV
    )!;
    const mixBadgeB = bodyOrderB.data.merchantBadges.find(
      (b) => b.storeKey === MERCHANT_MIXED_REV
    )!;
    assert.equal(mixBadgeA.signals.reviewRiskScore, 25);
    assert.equal(mixBadgeB.signals.reviewRiskScore, 25);
    assert.equal(mixBadgeA.verifiedSafe, false);
    assert.equal(mixBadgeB.verifiedSafe, false);
    assert.ok(mixBadgeA.failedReasons.includes('review_risk_too_high'));
    assert.ok(mixBadgeB.failedReasons.includes('review_risk_too_high'));

    // 5f. Retired variant slug must NOT substitute live sibling variant offers for pricing
    const retiredRes = await GET(
      new NextRequest(
        'http://localhost/api/v1/rate/combo-cart?items=apple-iphone-16-256gb,apple-watch-series-10-42mm',
        { headers: { 'x-forwarded-for': '203.0.113.61' } }
      )
    );
    assert.equal(retiredRes.status, 200);
    const retiredBody = (await retiredRes.json()) as {
      ok: boolean;
      data: {
        items: Array<{
          requestedSlug: string;
          resolvedSlug: string | null;
          itemSlug: string | null;
          productHref: string | null;
          sizeRequired: boolean;
          retiredVariant: boolean;
          found: boolean;
        }>;
        missingSlugs: string[];
        uncoveredSlugs: string[];
        singleStoreBest: unknown;
        multiStoreOptimal: unknown;
      };
    };
    assert.equal(retiredBody.ok, true);
    assert.equal(retiredBody.data.items[0]!.found, false);
    assert.equal(retiredBody.data.items[0]!.resolvedSlug, null);
    assert.equal(retiredBody.data.items[0]!.itemSlug, 'apple-iphone-16');
    assert.equal(
      retiredBody.data.items[0]!.productHref,
      '/smartphones/apple-iphone-16'
    );
    assert.equal(retiredBody.data.items[0]!.sizeRequired, true);
    assert.equal(retiredBody.data.items[0]!.retiredVariant, true);
    assert.deepEqual(retiredBody.data.missingSlugs, ['apple-iphone-16-256gb']);
    assert.deepEqual(retiredBody.data.uncoveredSlugs, [
      'apple-iphone-16-256gb',
    ]);
    assert.equal(retiredBody.data.singleStoreBest, null);
    assert.equal(retiredBody.data.multiStoreOptimal, null);

    // 5g. Unset RATE_ITEM_MODEL stays active and resolves both Item-backed variants and unlinked masters cleanly
    delete process.env.RATE_ITEM_MODEL;
    const resDefaultEnv = await GET(
      new NextRequest(
        'http://localhost/api/v1/rate/combo-cart?items=apple-iphone-16-128gb,apple-airpods-pro-2-usb-c',
        { headers: { 'x-forwarded-for': '203.0.113.56' } }
      )
    );
    assert.equal(resDefaultEnv.status, 200);
    const defaultEnvPayload = (await resDefaultEnv.json()) as {
      ok: boolean;
      data: {
        missingSlugs: string[];
        items: Array<{ itemSlug: string | null; resolvedSlug: string | null }>;
      };
    };
    assert.deepEqual(defaultEnvPayload.data.missingSlugs, []);
    assert.equal(defaultEnvPayload.data.items[0]!.itemSlug, 'apple-iphone-16');
    assert.equal(
      defaultEnvPayload.data.items[0]!.resolvedSlug,
      'apple-iphone-16-128gb'
    );
    process.env.RATE_ITEM_MODEL = 'item';

    // 6. Duplicate resolved product (Item slug + its default variant slug) -> 400 + INVALID_QUERY
    const dupResolvedRes = await GET(
      new NextRequest(
        'http://localhost/api/v1/rate/combo-cart?items=apple-iphone-16,apple-iphone-16-128gb',
        { headers: { 'x-forwarded-for': '203.0.113.51' } }
      )
    );
    assert.equal(dupResolvedRes.status, 400);
    assert.equal(dupResolvedRes.headers.get('cache-control'), 'no-store');
    assert.equal(
      ((await dupResolvedRes.json()) as { code?: string }).code,
      'INVALID_QUERY'
    );

    // 7. Missing slug reports missingSlugs + uncoveredSlugs cleanly
    const missingSlugRes = await GET(
      new NextRequest(
        'http://localhost/api/v1/rate/combo-cart?items=apple-iphone-16,missing-product-slug',
        { headers: { 'x-forwarded-for': '203.0.113.52' } }
      )
    );
    assert.equal(missingSlugRes.status, 200);
    const missingBody = (await missingSlugRes.json()) as {
      ok: boolean;
      data: {
        missingSlugs: string[];
        uncoveredSlugs: string[];
        singleStoreBest: unknown;
        multiStoreOptimal: unknown;
      };
    };
    assert.equal(missingBody.ok, true);
    assert.deepEqual(missingBody.data.missingSlugs, ['missing-product-slug']);
    assert.deepEqual(missingBody.data.uncoveredSlugs, ['missing-product-slug']);
    assert.equal(missingBody.data.singleStoreBest, null);
    assert.equal(missingBody.data.multiStoreOptimal, null);

    // 8. Rate limit 60 req/min per IP -> 61st returns 429 with Retry-After and no-store
    // Pin Date.now so parallel CI CPU load cannot tick resetSeconds from 60 down to 59.
    const rateLimitIp = '198.51.100.240';
    const originalNow = Date.now;
    let pinnedNow = originalNow();
    Date.now = () => pinnedNow;
    try {
      for (let i = 0; i < 60; i++) {
        const r = await GET(
          new NextRequest(
            'http://localhost/api/v1/rate/combo-cart?items=apple-iphone-16,apple-airpods-pro-2-usb-c',
            { headers: { 'x-forwarded-for': rateLimitIp } }
          )
        );
        assert.equal(r.status, 200, `request ${i + 1} should succeed`);
      }
      const limitedRes = await GET(
        new NextRequest(
          'http://localhost/api/v1/rate/combo-cart?items=apple-iphone-16,apple-airpods-pro-2-usb-c',
          { headers: { 'x-forwarded-for': rateLimitIp } }
        )
      );
      assert.equal(limitedRes.status, 429);
      assert.equal(limitedRes.headers.get('retry-after'), '60');
      assert.equal(limitedRes.headers.get('ratelimit-reset'), '60');
      assert.equal(limitedRes.headers.get('ratelimit-policy'), '60;w=60');
      assert.equal(limitedRes.headers.get('cache-control'), 'no-store');
      assert.match(
        limitedRes.headers.get('access-control-expose-headers') ?? '',
        /Retry-After/
      );
      assert.match(
        limitedRes.headers.get('access-control-expose-headers') ?? '',
        /RateLimit-Policy/
      );
      const limitedJson = (await limitedRes.json()) as {
        ok: boolean;
        code?: string;
      };
      assert.equal(limitedJson.ok, false);
      assert.equal(limitedJson.code, 'RATE_LIMIT_EXCEEDED');

      // Advancing the pinned clock ticks Retry-After and RateLimit-Reset down deterministically
      pinnedNow += 5_000;
      const tickedRes = await GET(
        new NextRequest(
          'http://localhost/api/v1/rate/combo-cart?items=apple-iphone-16,apple-airpods-pro-2-usb-c',
          { headers: { 'x-forwarded-for': rateLimitIp } }
        )
      );
      assert.equal(tickedRes.status, 429);
      assert.equal(tickedRes.headers.get('retry-after'), '55');
      assert.equal(tickedRes.headers.get('ratelimit-reset'), '55');
    } finally {
      Date.now = originalNow;
    }

    // 9. OpenAPI sync check
    const spec = buildRateOpenApiSpec('https://rate.vn');
    const comboOp = spec.paths['/api/v1/rate/combo-cart']?.get;
    assert.ok(
      comboOp,
      'OpenAPI spec must document GET /api/v1/rate/combo-cart'
    );
    assert.equal(comboOp.operationId, 'optimizeComboCart');
    const paramNames = (comboOp.parameters ?? []).map((p) => p.name);
    for (const pName of [
      'items',
      'officialOnly',
      'minTrust',
      'maxStores',
      'shippingVnd',
    ]) {
      assert.ok(
        paramNames.includes(pName),
        `OpenAPI /combo-cart must document parameter ${pName}`
      );
    }
    assert.ok(comboOp.responses['200']);
    assert.ok(comboOp.responses['400']);
    assert.ok(comboOp.responses['429']);
    const itemsSchemaProps = (
      comboOp.responses['200'] as {
        content?: {
          'application/json'?: {
            schema?: {
              properties?: {
                data?: {
                  properties?: {
                    items?: {
                      items?: {
                        properties?: Record<string, unknown>;
                      };
                    };
                  };
                };
              };
            };
          };
        };
      }
    )?.content?.['application/json']?.schema?.properties?.data?.properties
      ?.items?.items?.properties;
    assert.ok(itemsSchemaProps?.retiredVariant);
    assert.ok(spec.components.schemas.ComboCartPlan);
    assert.ok(spec.components.schemas.MerchantTrustBadge);

    // 10. Direct server/rate/combo-cart.ts unit tests: slug helpers, validation,
    //     retired-variant guard, and strictly bounded merchant profile fan-out
    assert.equal(isSafeComboSlugToken('apple-iphone-16-128gb'), true);
    assert.equal(isSafeComboSlugToken('__proto__'), false);
    assert.equal(isSafeComboSlugToken('constructor'), false);
    assert.equal(isSafeComboSlugToken('bad..slug'), false);
    assert.deepEqual(
      deduplicateComboSlugs([
        'apple-iphone-16',
        'APPLE-IPHONE-16',
        'apple-airpods-pro-2-usb-c',
      ]),
      ['apple-iphone-16', 'apple-airpods-pro-2-usb-c']
    );

    const invalidServiceRes = await executeComboCartOptimization(
      { items: ['only-one'] },
      {
        resolveWatchlistSlug: async () => null,
        getCachedMasterProductBySlug: async () => null,
        getMasterProductOffersBatch: async () => new Map(),
        getCachedMerchantProfileById: async () => null,
        getCachedCategorySlugById: async () => new Map(),
      }
    );
    assert.equal(invalidServiceRes.ok, false);
    if (!invalidServiceRes.ok) {
      assert.equal(invalidServiceRes.code, 'INVALID_QUERY');
    }

    const fanOutProfileLookups: string[] = [];
    const PLAN_A_MERCHANT = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb1';
    const PLAN_B_MERCHANT = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb2';
    const UNREFERENCED_EXPENSIVE_MERCHANT =
      'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb3';
    const fanOutPhone = makeMaster(
      '55555555-5555-4555-8555-555555555551',
      'fanout-phone',
      'Fanout Phone',
      'cat-phone',
      'smartphones'
    );
    const fanOutBuds = makeMaster(
      '55555555-5555-4555-8555-555555555552',
      'fanout-buds',
      'Fanout Buds',
      'cat-earbud',
      'earbuds'
    );

    const makeOfferForFanOut = (
      id: string,
      merchantId: string,
      merchantName: string,
      platform: string,
      price: number
    ) => ({
      id,
      platform,
      title: `${merchantName} ${id}`,
      price_current: price,
      price_original: null,
      stock: 5,
      rating_star: 4.9,
      rating_count: 40,
      url: `https://shopee.vn/product/1/${id}`,
      availability: 'in_stock' as const,
      merchant: {
        id: merchantId,
        name: merchantName,
        platform,
        is_official: true,
        rating_star: 4.9,
        follower_count: 50_000,
        location: 'TP.HCM',
        risk_score: 5,
        dosafe_risk_score: 5,
        review_risk_score: 5,
        review_risk_breakdown: { total_reviews: 30 },
      },
    });

    const fanOutRes = await executeComboCartOptimization(
      {
        items: ['fanout-phone', 'fanout-buds'],
        officialOnly: false,
        minTrust: 80,
        maxStores: 2,
        shippingVnd: 0,
      },
      {
        resolveWatchlistSlug: async () => null,
        getCachedMasterProductBySlug: async (slug) =>
          slug === 'fanout-phone'
            ? (fanOutPhone as never)
            : slug === 'fanout-buds'
              ? (fanOutBuds as never)
              : null,
        getMasterProductOffersBatch: async () =>
          new Map([
            [
              fanOutPhone.id,
              [
                makeOfferForFanOut(
                  'fo-p-a',
                  PLAN_A_MERCHANT,
                  'Plan A Store',
                  'cellphones',
                  20_000_000
                ),
                makeOfferForFanOut(
                  'fo-p-b',
                  PLAN_B_MERCHANT,
                  'Plan B Store',
                  'shopee',
                  18_000_000
                ),
                makeOfferForFanOut(
                  'fo-p-c',
                  UNREFERENCED_EXPENSIVE_MERCHANT,
                  'Expensive Unpicked Store',
                  'tiki',
                  25_000_000
                ),
              ],
            ],
            [
              fanOutBuds.id,
              [
                makeOfferForFanOut(
                  'fo-b-a',
                  PLAN_A_MERCHANT,
                  'Plan A Store',
                  'cellphones',
                  5_000_000
                ),
                makeOfferForFanOut(
                  'fo-b-c',
                  UNREFERENCED_EXPENSIVE_MERCHANT,
                  'Expensive Unpicked Store',
                  'tiki',
                  6_500_000
                ),
              ],
            ],
          ]),
        getCachedMerchantProfileById: async (merchantId) => {
          fanOutProfileLookups.push(merchantId);
          return {
            listings: [
              {
                id: `listing-${merchantId}`,
                platform: 'cellphones',
                title: 'Clean listing',
                price_current: 10_000_000,
                price_original: null,
                availability: 'in_stock',
                discount_analysis: null,
              },
            ],
          } as never;
        },
        getCachedCategorySlugById: async () =>
          new Map([
            ['cat-phone', 'smartphones'],
            ['cat-earbud', 'earbuds'],
          ]),
      }
    );
    assert.equal(fanOutRes.ok, true);
    if (fanOutRes.ok) {
      assert.equal(fanOutRes.data.singleStoreBest?.totalVnd, 25_000_000);
      assert.equal(fanOutRes.data.multiStoreOptimal?.totalVnd, 23_000_000);
      assert.equal(
        fanOutProfileLookups.includes(UNREFERENCED_EXPENSIVE_MERCHANT),
        false,
        'bounded fan-out must NOT query merchant profiles outside Plan A / Plan B'
      );
      assert.deepEqual(
        [...fanOutProfileLookups].sort(),
        [PLAN_A_MERCHANT, PLAN_B_MERCHANT].sort()
      );
    }

    // End-to-end GET /api/v1/rate/og?type=combo via shared combo-cart reader (#1898)
    const OG_PHONE_ID = '55555555-5555-4555-8555-555555555551';
    const OG_BUDS_ID = '55555555-5555-4555-8555-555555555552';
    const OG_MERCHANT_A = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb1';
    const OG_MERCHANT_B = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb2';
    itemRows = [];
    masterRows = [
      makeMaster(
        OG_PHONE_ID,
        'og-combo-phone-256gb',
        'OG Combo Phone 256GB',
        'cat-phone',
        'smartphones'
      ),
      makeMaster(
        OG_BUDS_ID,
        'og-combo-buds-pro',
        'OG Combo Buds Pro',
        'cat-earbud',
        'earbuds'
      ),
    ];
    trustViewRows = [
      makeTrustOfferRow({
        id: 'og-o1',
        clusterId: OG_PHONE_ID,
        merchantId: OG_MERCHANT_A,
        merchantName: 'CellphoneS',
        platform: 'cellphones',
        priceCurrent: 21_000_000,
        isOfficial: true,
        dosafeRisk: 5,
        reviewRisk: 5,
      }),
      makeTrustOfferRow({
        id: 'og-o2',
        clusterId: OG_BUDS_ID,
        merchantId: OG_MERCHANT_A,
        merchantName: 'CellphoneS',
        platform: 'cellphones',
        priceCurrent: 5_500_000,
        isOfficial: true,
        dosafeRisk: 5,
        reviewRisk: 5,
      }),
      makeTrustOfferRow({
        id: 'og-o3',
        clusterId: OG_PHONE_ID,
        merchantId: OG_MERCHANT_B,
        merchantName: 'Tiki Trading',
        platform: 'tiki',
        priceCurrent: 19_000_000,
        isOfficial: true,
        dosafeRisk: 5,
        reviewRisk: 5,
      }),
    ];
    syncDerivedProductAndMerchantRows([
      {
        id: OG_MERCHANT_A,
        platform: 'cellphones',
        name: 'CellphoneS',
        isOfficial: true,
        dosafeRisk: 5,
        reviewRisk: 5,
        reviewBreakdown: { total_reviews: 30 },
        followerCount: 100_000,
      },
      {
        id: OG_MERCHANT_B,
        platform: 'tiki',
        name: 'Tiki Trading',
        isOfficial: true,
        dosafeRisk: 5,
        reviewRisk: 5,
        reviewBreakdown: { total_reviews: 30 },
        followerCount: 100_000,
      },
    ]);

    const ogComboRes = await ogGet(
      new NextRequest(
        'https://rate.vn/api/v1/rate/og?type=combo&items=og-combo-phone-256gb,og-combo-buds-pro&officialOnly=0&minTrust=80&maxStores=3&shippingVnd=30000&locale=vi&format=social&download=1',
        { headers: { 'x-forwarded-for': '203.0.113.88' } }
      )
    );
    assert.equal(ogComboRes.status, 200);
    assert.equal(ogComboRes.headers.get('content-type'), 'image/png');
    assert.equal(
      ogComboRes.headers.get('cache-control'),
      OG_TRUTH_CARD_CACHE_CONTROL
    );
    const ogPngBytes = Buffer.from(await ogComboRes.arrayBuffer());
    assert.ok(
      ogPngBytes
        .subarray(0, 8)
        .equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))
    );

    const ogBadPresetRes = await ogGet(
      new NextRequest(
        'https://rate.vn/api/v1/rate/og?type=combo&items=og-combo-phone-256gb,og-combo-buds-pro&shippingVnd=12345',
        { headers: { 'x-forwarded-for': '203.0.113.89' } }
      )
    );
    assert.equal(ogBadPresetRes.status, 400);

    const ogMissingRes = await ogGet(
      new NextRequest(
        'https://rate.vn/api/v1/rate/og?type=combo&items=og-combo-phone-256gb,does-not-exist',
        { headers: { 'x-forwarded-for': '203.0.113.90' } }
      )
    );
    assert.equal(ogMissingRes.status, 404);

    // Non-retail (organization, place) and PCT (bank-savings) exclusion (#2142)
    categoryRows.push(
      { id: 'cat-bank', slug: 'bank-savings' },
      { id: 'cat-dev', slug: 'real-estate-developers' },
      { id: 'cat-chain', slug: 'chains' },
      { id: 'cat-hotel', slug: 'hotels' },
      { id: 'cat-rest', slug: 'restaurants' }
    );

    const RETAIL_2142_ID = '66666666-6666-4666-8666-666666666601';
    const BANK_INT_2142_ID = '66666666-6666-4666-8666-666666666602';
    const BANK_DEC_2142_ID = '66666666-6666-4666-8666-666666666603';
    const ORG_DEV_2142_ID = '66666666-6666-4666-8666-666666666604';
    const ORG_CHAIN_2142_ID = '66666666-6666-4666-8666-666666666605';
    const PLACE_HOTEL_2142_ID = '66666666-6666-4666-8666-666666666606';
    const PLACE_REST_2142_ID = '66666666-6666-4666-8666-666666666607';
    const MERCHANT_2142_A = 'cccccccc-cccc-4ccc-8ccc-ccccccccccc1';
    const MERCHANT_2142_BANK = 'cccccccc-cccc-4ccc-8ccc-ccccccccccc2';

    itemRows = [];
    masterRows = [
      makeMaster(
        RETAIL_2142_ID,
        'retail-phone-2142',
        'Retail Phone 2142',
        'cat-phone',
        'smartphones'
      ),
      makeMaster(
        BANK_INT_2142_ID,
        'vcb-12m-int-6',
        'VCB 12M Savings 6%',
        'cat-bank',
        'bank-savings',
        { min_price: 6, max_price: 6 }
      ),
      makeMaster(
        BANK_DEC_2142_ID,
        'acb-12m-dec-54',
        'ACB 12M Savings 5.4%',
        'cat-bank',
        'bank-savings',
        { min_price: 5.4, max_price: 5.4 }
      ),
      makeMaster(
        ORG_DEV_2142_ID,
        'vinhomes-dev-2142',
        'Vinhomes Developer',
        'cat-dev',
        'real-estate-developers',
        { entity_type: 'organization', min_price: 0, max_price: 0 }
      ),
      makeMaster(
        ORG_CHAIN_2142_ID,
        'highlands-chain-2142',
        'Highlands Coffee Chain',
        'cat-chain',
        'chains',
        { min_price: 0, max_price: 0 }
      ),
      makeMaster(
        PLACE_HOTEL_2142_ID,
        'intercon-hotel-2142',
        'InterContinental Saigon',
        'cat-hotel',
        'hotels',
        { entity_type: 'place', min_price: 5_000_000, max_price: 8_000_000 }
      ),
      makeMaster(
        PLACE_REST_2142_ID,
        'pizza-4ps-rest-2142',
        'Pizza 4Ps Le Thanh Ton',
        'cat-rest',
        'restaurants',
        { min_price: 300_000, max_price: 600_000 }
      ),
    ];
    trustViewRows = [
      makeTrustOfferRow({
        id: 'offer-2142-retail',
        clusterId: RETAIL_2142_ID,
        merchantId: MERCHANT_2142_A,
        merchantName: 'CellphoneS',
        platform: 'cellphones',
        priceCurrent: 20_000_000,
        isOfficial: true,
        dosafeRisk: 5,
        reviewRisk: 5,
      }),
      {
        ...makeTrustOfferRow({
          id: 'offer-2142-bank-int',
          clusterId: BANK_INT_2142_ID,
          merchantId: MERCHANT_2142_BANK,
          merchantName: 'Vietcombank',
          platform: 'bank',
          priceCurrent: 6,
          isOfficial: true,
          dosafeRisk: 0,
          reviewRisk: 0,
        }),
        currency: 'PCT',
      },
      {
        ...makeTrustOfferRow({
          id: 'offer-2142-bank-dec',
          clusterId: BANK_DEC_2142_ID,
          merchantId: MERCHANT_2142_BANK,
          merchantName: 'ACB',
          platform: 'bank',
          priceCurrent: 5.4,
          isOfficial: true,
          dosafeRisk: 0,
          reviewRisk: 0,
        }),
        currency: 'PCT',
      },
      makeTrustOfferRow({
        id: 'offer-2142-org-dev',
        clusterId: ORG_DEV_2142_ID,
        merchantId: MERCHANT_2142_A,
        merchantName: 'Direct',
        platform: 'direct',
        priceCurrent: 1_000_000,
        isOfficial: true,
        dosafeRisk: 0,
        reviewRisk: 0,
      }),
      makeTrustOfferRow({
        id: 'offer-2142-place-hotel',
        clusterId: PLACE_HOTEL_2142_ID,
        merchantId: MERCHANT_2142_A,
        merchantName: 'Booking',
        platform: 'booking',
        priceCurrent: 5_000_000,
        isOfficial: true,
        dosafeRisk: 0,
        reviewRisk: 0,
      }),
    ];
    syncDerivedProductAndMerchantRows([
      {
        id: MERCHANT_2142_A,
        platform: 'cellphones',
        name: 'CellphoneS',
        isOfficial: true,
        dosafeRisk: 5,
        reviewRisk: 5,
        reviewBreakdown: { total_reviews: 30 },
        followerCount: 100_000,
      },
      {
        id: MERCHANT_2142_BANK,
        platform: 'bank',
        name: 'Vietcombank',
        isOfficial: true,
        dosafeRisk: 0,
        reviewRisk: 0,
        reviewBreakdown: { total_reviews: 30 },
        followerCount: 100_000,
      },
    ]);

    const mixedRouteRes = await GET(
      new NextRequest(
        'https://rate.vn/api/v1/rate/combo-cart?items=retail-phone-2142,vcb-12m-int-6,acb-12m-dec-54,vinhomes-dev-2142,intercon-hotel-2142',
        { headers: { 'x-forwarded-for': '203.0.113.91' } }
      )
    );
    assert.equal(mixedRouteRes.status, 200);
    const mixedRouteJson = (await mixedRouteRes.json()) as {
      ok: boolean;
      data: {
        items: Array<{
          requestedSlug: string;
          found: boolean;
          offerCount: number;
          dealRadar: unknown;
        }>;
        missingSlugs: string[];
        uncoveredSlugs: string[];
        singleStoreBest: unknown;
        multiStoreOptimal: unknown;
        cheapestPerItemSubtotalVnd: unknown;
        merchantBadges: unknown[];
      };
    };
    assert.equal(mixedRouteJson.ok, true);
    assert.equal(mixedRouteJson.data.singleStoreBest, null);
    assert.equal(mixedRouteJson.data.multiStoreOptimal, null);
    assert.equal(mixedRouteJson.data.cheapestPerItemSubtotalVnd, null);
    assert.deepEqual(mixedRouteJson.data.merchantBadges, []);
    assert.deepEqual(mixedRouteJson.data.missingSlugs, [
      'vcb-12m-int-6',
      'acb-12m-dec-54',
      'vinhomes-dev-2142',
      'intercon-hotel-2142',
    ]);
    assert.deepEqual(mixedRouteJson.data.uncoveredSlugs, [
      'vcb-12m-int-6',
      'acb-12m-dec-54',
      'vinhomes-dev-2142',
      'intercon-hotel-2142',
    ]);
    const retailSummary2142 = mixedRouteJson.data.items.find(
      (i) => i.requestedSlug === 'retail-phone-2142'
    );
    assert.equal(retailSummary2142?.found, true);
    assert.equal(retailSummary2142?.offerCount, 1);
    for (const badSlug of [
      'vcb-12m-int-6',
      'acb-12m-dec-54',
      'vinhomes-dev-2142',
      'intercon-hotel-2142',
    ]) {
      const summary = mixedRouteJson.data.items.find(
        (i) => i.requestedSlug === badSlug
      );
      assert.equal(summary?.found, false, `${badSlug} must have found=false`);
      assert.equal(summary?.offerCount, 0, `${badSlug} must have offerCount=0`);
      assert.equal(
        summary?.dealRadar,
        null,
        `${badSlug} must have dealRadar=null`
      );
    }

    const catSlugRouteRes = await GET(
      new NextRequest(
        'https://rate.vn/api/v1/rate/combo-cart?items=vcb-12m-int-6,highlands-chain-2142,pizza-4ps-rest-2142',
        { headers: { 'x-forwarded-for': '203.0.113.92' } }
      )
    );
    assert.equal(catSlugRouteRes.status, 200);
    const catSlugRouteJson = (await catSlugRouteRes.json()) as {
      ok: boolean;
      data: {
        items: Array<{
          requestedSlug: string;
          found: boolean;
          offerCount: number;
          dealRadar: unknown;
        }>;
        missingSlugs: string[];
        singleStoreBest: unknown;
        multiStoreOptimal: unknown;
      };
    };
    assert.equal(catSlugRouteJson.ok, true);
    assert.equal(catSlugRouteJson.data.singleStoreBest, null);
    assert.equal(catSlugRouteJson.data.multiStoreOptimal, null);
    assert.deepEqual(catSlugRouteJson.data.missingSlugs, [
      'vcb-12m-int-6',
      'highlands-chain-2142',
      'pizza-4ps-rest-2142',
    ]);
    for (const item of catSlugRouteJson.data.items) {
      assert.equal(item.found, false);
      assert.equal(item.offerCount, 0);
      assert.equal(item.dealRadar, null);
    }

    const ogPctComboRes = await ogGet(
      new NextRequest(
        'https://rate.vn/api/v1/rate/og?type=combo&items=retail-phone-2142,vcb-12m-int-6',
        { headers: { 'x-forwarded-for': '203.0.113.93' } }
      )
    );
    assert.equal(
      ogPctComboRes.status,
      404,
      'OG combo route must reject PCT bank-savings items with 404'
    );

    const ogNonRetailComboRes = await ogGet(
      new NextRequest(
        'https://rate.vn/api/v1/rate/og?type=combo&items=vinhomes-dev-2142,intercon-hotel-2142',
        { headers: { 'x-forwarded-for': '203.0.113.94' } }
      )
    );
    assert.equal(
      ogNonRetailComboRes.status,
      404,
      'OG combo route must reject organization/place items with 404'
    );

    const directProfileLookups: string[] = [];
    const directMastersBySlug = new Map(
      masterRows.map((m) => [String(m.slug), m])
    );
    const directOffersByMasterId = new Map<string, unknown[]>([
      [
        BANK_INT_2142_ID,
        [
          {
            ...makeOfferForFanOut(
              'dir-bank-int',
              MERCHANT_2142_BANK,
              'Vietcombank',
              'bank',
              6
            ),
            currency: 'PCT',
          },
        ],
      ],
      [
        BANK_DEC_2142_ID,
        [
          {
            ...makeOfferForFanOut(
              'dir-bank-dec',
              MERCHANT_2142_BANK,
              'ACB',
              'bank',
              5.4
            ),
            currency: 'PCT',
          },
        ],
      ],
      [
        ORG_CHAIN_2142_ID,
        [
          makeOfferForFanOut(
            'dir-chain',
            MERCHANT_2142_A,
            'Direct',
            'direct',
            50_000
          ),
        ],
      ],
      [
        PLACE_REST_2142_ID,
        [
          makeOfferForFanOut(
            'dir-rest',
            MERCHANT_2142_A,
            'Direct',
            'direct',
            300_000
          ),
        ],
      ],
    ]);

    const directIneligibleRes = await executeComboCartOptimization(
      {
        items: [
          'vcb-12m-int-6',
          'acb-12m-dec-54',
          'vinhomes-dev-2142',
          'highlands-chain-2142',
          'pizza-4ps-rest-2142',
        ],
        officialOnly: false,
        minTrust: 0,
        maxStores: 2,
        shippingVnd: 30_000,
      },
      {
        resolveWatchlistSlug: async () => null,
        getCachedMasterProductBySlug: async (slug) =>
          (directMastersBySlug.get(slug) as never) ?? null,
        getMasterProductOffersBatch: async () =>
          directOffersByMasterId as never,
        getCachedMerchantProfileById: async (merchantId) => {
          directProfileLookups.push(merchantId);
          return null;
        },
        getCachedCategorySlugById: async () =>
          new Map([
            ['cat-bank', 'bank-savings'],
            ['cat-dev', 'real-estate-developers'],
            ['cat-chain', 'chains'],
            ['cat-hotel', 'hotels'],
            ['cat-rest', 'restaurants'],
          ]),
      }
    );
    assert.equal(directIneligibleRes.ok, true);
    if (directIneligibleRes.ok) {
      assert.equal(directIneligibleRes.data.singleStoreBest, null);
      assert.equal(directIneligibleRes.data.multiStoreOptimal, null);
      assert.deepEqual(directIneligibleRes.data.merchantBadges, []);
      assert.equal(directProfileLookups.length, 0);
      assert.deepEqual(directIneligibleRes.data.missingSlugs, [
        'vcb-12m-int-6',
        'acb-12m-dec-54',
        'vinhomes-dev-2142',
        'highlands-chain-2142',
        'pizza-4ps-rest-2142',
      ]);
      for (const item of directIneligibleRes.data.items) {
        assert.equal(item.found, false);
        assert.equal(item.offerCount, 0);
        assert.equal(item.dealRadar, null);
      }
      assert.equal(
        directIneligibleRes.data.items.find(
          (i) => i.requestedSlug === 'vcb-12m-int-6'
        )?.productHref,
        '/bank-savings/vcb-12m-int-6'
      );
      assert.equal(
        directIneligibleRes.data.items.find(
          (i) => i.requestedSlug === 'vinhomes-dev-2142'
        )?.productHref,
        '/real-estate-developers/vinhomes-dev-2142'
      );
    }

    // P1/P2 regression: VND-defaulted offer rows must not mask bank-savings / PCT
    // masters, and productHref fallback must use resolvedCategorySlugById + hyphenated slugs.
    const BANK_VND_OFFER_ID = '66666666-6666-4666-8666-666666666608';
    const BANK_CAT_ID_ONLY_ID = '66666666-6666-4666-8666-666666666609';
    itemRows = [];
    masterRows = [
      makeMaster(
        RETAIL_2142_ID,
        'retail-phone-2142',
        'Retail Phone 2142',
        'cat-phone',
        'smartphones'
      ),
      makeMaster(
        BANK_VND_OFFER_ID,
        'bidv-12m-vnd-offer-6',
        'BIDV 12M Savings 6%',
        'cat-bank',
        'bank-savings',
        { min_price: 6, max_price: 6 }
      ),
      {
        id: BANK_CAT_ID_ONLY_ID,
        slug: 'tcb-12m-catid-only-6',
        name: 'Techcombank 12M 6%',
        brand: 'Techcombank',
        model: '12M',
        category_id: 'cat-bank',
        status: 'published',
        min_price: 6,
        max_price: 6,
        merchant_count: 1,
        metadata: null,
        specifications: null,
      },
    ];
    trustViewRows = [
      makeTrustOfferRow({
        id: 'offer-2142-retail-2',
        clusterId: RETAIL_2142_ID,
        merchantId: MERCHANT_2142_A,
        merchantName: 'CellphoneS',
        platform: 'cellphones',
        priceCurrent: 20_000_000,
        isOfficial: true,
        dosafeRisk: 5,
        reviewRisk: 5,
      }),
      {
        ...makeTrustOfferRow({
          id: 'offer-2142-bank-vnd-default',
          clusterId: BANK_VND_OFFER_ID,
          merchantId: MERCHANT_2142_BANK,
          merchantName: 'BIDV',
          platform: 'bank',
          priceCurrent: 6,
          isOfficial: true,
          dosafeRisk: 0,
          reviewRisk: 0,
        }),
        currency: 'VND',
      },
      makeTrustOfferRow({
        id: 'offer-2142-bank-omitted-currency',
        clusterId: BANK_CAT_ID_ONLY_ID,
        merchantId: MERCHANT_2142_BANK,
        merchantName: 'Techcombank',
        platform: 'bank',
        priceCurrent: 6,
        isOfficial: true,
        dosafeRisk: 0,
        reviewRisk: 0,
      }),
    ];
    syncDerivedProductAndMerchantRows([
      {
        id: MERCHANT_2142_A,
        platform: 'cellphones',
        name: 'CellphoneS',
        isOfficial: true,
        dosafeRisk: 5,
        reviewRisk: 5,
        reviewBreakdown: { total_reviews: 30 },
        followerCount: 100_000,
      },
      {
        id: MERCHANT_2142_BANK,
        platform: 'bank',
        name: 'Vietcombank',
        isOfficial: true,
        dosafeRisk: 0,
        reviewRisk: 0,
        reviewBreakdown: { total_reviews: 30 },
        followerCount: 100_000,
      },
    ]);

    const maskedOfferRouteRes = await GET(
      new NextRequest(
        'https://rate.vn/api/v1/rate/combo-cart?items=retail-phone-2142,bidv-12m-vnd-offer-6,tcb-12m-catid-only-6',
        { headers: { 'x-forwarded-for': '203.0.113.95' } }
      )
    );
    assert.equal(maskedOfferRouteRes.status, 200);
    const maskedOfferRouteJson = (await maskedOfferRouteRes.json()) as {
      ok: boolean;
      data: {
        items: Array<{
          requestedSlug: string;
          categorySlug: string | null;
          productHref: string | null;
          found: boolean;
          offerCount: number;
          dealRadar: unknown;
        }>;
        missingSlugs: string[];
        singleStoreBest: unknown;
        multiStoreOptimal: unknown;
        merchantBadges: unknown[];
      };
    };
    assert.equal(maskedOfferRouteJson.ok, true);
    assert.equal(maskedOfferRouteJson.data.singleStoreBest, null);
    assert.equal(maskedOfferRouteJson.data.multiStoreOptimal, null);
    assert.deepEqual(maskedOfferRouteJson.data.merchantBadges, []);
    assert.deepEqual(maskedOfferRouteJson.data.missingSlugs, [
      'bidv-12m-vnd-offer-6',
      'tcb-12m-catid-only-6',
    ]);
    for (const badSlug of ['bidv-12m-vnd-offer-6', 'tcb-12m-catid-only-6']) {
      const summary = maskedOfferRouteJson.data.items.find(
        (i) => i.requestedSlug === badSlug
      );
      assert.equal(summary?.found, false);
      assert.equal(summary?.offerCount, 0);
      assert.equal(summary?.dealRadar, null);
      assert.equal(summary?.categorySlug, 'bank-savings');
      assert.equal(summary?.productHref, `/bank-savings/${badSlug}`);
    }

    // Verify resolveComboItemHref accepts hyphenated item categories when
    // resolved via an item row (e.g. itemCategoryId -> bank-savings).
    const itemLinkedRes = await executeComboCartOptimization(
      {
        items: ['retail-phone-2142', 'tcb-item-slug'],
      },
      {
        resolveWatchlistSlug: async (slug) =>
          slug === 'tcb-item-slug'
            ? {
                variantSlug: 'tcb-12m-catid-only-6',
                itemSlug: 'tcb-item-slug',
                itemCategoryId: 'cat-bank',
                sizeRequired: false,
              }
            : null,
        getCachedMasterProductBySlug: async (slug) =>
          (masterRows.find((m) => m.slug === slug) as never) ?? null,
        getMasterProductOffersBatch: async () => new Map(),
        getCachedMerchantProfileById: async () => null,
        getCachedCategorySlugById: async () =>
          new Map([
            ['cat-phone', 'smartphones'],
            ['cat-bank', 'bank-savings'],
          ]),
      }
    );
    assert.equal(itemLinkedRes.ok, true);
    if (itemLinkedRes.ok) {
      const linkedBank = itemLinkedRes.data.items.find(
        (i) => i.requestedSlug === 'tcb-item-slug'
      );
      assert.equal(linkedBank?.found, false);
      assert.equal(linkedBank?.productHref, '/bank-savings/tcb-item-slug');
    }

    // 14. DOS/Rate#2451: Additive localized display_name across vi, en, cs & fallback to 'vi'
    const parsedDefaultLocale = parseComboCartQuery(
      new URLSearchParams('items=samsung-qa65qn70h,lg-oled55c4psa')
    );
    assert.equal(parsedDefaultLocale.ok, true);
    if (parsedDefaultLocale.ok) {
      assert.equal(parsedDefaultLocale.value.locale, 'vi');
    }
    const parsedNormalizedLocale = parseComboCartQuery(
      new URLSearchParams(
        'items=samsung-qa65qn70h,lg-oled55c4psa&locale= EN-US '
      )
    );
    assert.equal(parsedNormalizedLocale.ok, true);
    if (parsedNormalizedLocale.ok) {
      assert.equal(parsedNormalizedLocale.value.locale, 'en');
    }
    const parsedInvalidLocale = parseComboCartQuery(
      new URLSearchParams('items=samsung-qa65qn70h,lg-oled55c4psa&locale=fr-FR')
    );
    assert.equal(parsedInvalidLocale.ok, true);
    if (parsedInvalidLocale.ok) {
      assert.equal(parsedInvalidLocale.value.locale, 'vi');
    }

    const MASTER_TV_SAMSUNG_ID = '55555555-5555-4555-8555-555555552451';
    const MASTER_TV_LG_ID = '55555555-5555-4555-8555-555555552452';
    const TV_MERCHANT_SINGLE_ID = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb1';
    const TV_MERCHANT_SPLIT_ID = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb2';

    masterRows.push(
      makeMaster(
        MASTER_TV_SAMSUNG_ID,
        'samsung-qa65qn70h',
        'Samsung QA65QN70H',
        'cat-tv',
        'tvs',
        {
          brand: 'Samsung',
          model: 'QA65QN70H',
          screen_size_inch: 65,
          specifications: {
            category_slug: 'tvs',
            custom_fields: {
              panel_tech: 'Neo QLED',
              resolution: '4K',
              screen_size_inch: 65,
            },
          },
        }
      ),
      makeMaster(
        MASTER_TV_LG_ID,
        'lg-oled55c4psa',
        'LG OLED55C4PSA',
        'cat-tv',
        'tvs',
        {
          brand: 'LG',
          model: 'OLED55C4PSA',
          screen_size_inch: 55,
          specifications: {
            category_slug: 'tvs',
            custom_fields: {
              panel_tech: 'OLED',
              resolution: '4K',
              screen_size_inch: 55,
            },
          },
        }
      )
    );
    trustViewRows.push(
      makeTrustOfferRow({
        id: 'off-tv-s-single',
        clusterId: MASTER_TV_SAMSUNG_ID,
        merchantId: TV_MERCHANT_SINGLE_ID,
        merchantName: 'Dien May Xanh',
        platform: 'dienmayxanh',
        priceCurrent: 26_000_000,
        isOfficial: true,
        dosafeRisk: 5,
        reviewRisk: 8,
        threatRisk: 8,
      }),
      makeTrustOfferRow({
        id: 'off-tv-l-single',
        clusterId: MASTER_TV_LG_ID,
        merchantId: TV_MERCHANT_SINGLE_ID,
        merchantName: 'Dien May Xanh',
        platform: 'dienmayxanh',
        priceCurrent: 30_000_000,
        isOfficial: true,
        dosafeRisk: 5,
        reviewRisk: 8,
        threatRisk: 8,
      }),
      makeTrustOfferRow({
        id: 'off-tv-s-split',
        clusterId: MASTER_TV_SAMSUNG_ID,
        merchantId: TV_MERCHANT_SPLIT_ID,
        merchantName: 'Nguyen Kim Official',
        platform: 'nguyenkim',
        priceCurrent: 24_500_000,
        isOfficial: true,
        dosafeRisk: 5,
        reviewRisk: 8,
        threatRisk: 8,
      })
    );
    syncDerivedProductAndMerchantRows([
      {
        id: TV_MERCHANT_SINGLE_ID,
        platform: 'dienmayxanh',
        name: 'Dien May Xanh',
        isOfficial: true,
        dosafeRisk: 5,
        reviewRisk: 8,
        reviewBreakdown: { total_reviews: 25 },
        followerCount: 150000,
      },
      {
        id: TV_MERCHANT_SPLIT_ID,
        platform: 'nguyenkim',
        name: 'Nguyen Kim Official',
        isOfficial: true,
        dosafeRisk: 5,
        reviewRisk: 8,
        reviewBreakdown: { total_reviews: 25 },
        followerCount: 120000,
      },
    ]);

    const expectedTvTitles = {
      vi: {
        samsung: 'Tivi Samsung Neo QLED 4K 65 inch QA65QN70H',
        lg: 'Tivi LG OLED 4K 55 inch OLED55C4PSA',
      },
      en: {
        samsung: 'Samsung Neo QLED 4K 65" TV QA65QN70H',
        lg: 'LG OLED 4K 55" TV OLED55C4PSA',
      },
    } as const;

    const localeCases: Array<{
      querySuffix: string;
      expectedLocale: 'vi' | 'en';
      ipSuffix: number;
    }> = [
      { querySuffix: '', expectedLocale: 'vi', ipSuffix: 1 },
      { querySuffix: '&locale=vi', expectedLocale: 'vi', ipSuffix: 2 },
      { querySuffix: '&locale=en', expectedLocale: 'en', ipSuffix: 3 },
      { querySuffix: '&locale=cs', expectedLocale: 'vi', ipSuffix: 4 },
      { querySuffix: '&locale=fr-FR', expectedLocale: 'vi', ipSuffix: 5 },
    ];

    for (const testCase of localeCases) {
      const res = await GET(
        new NextRequest(
          `http://localhost/api/v1/rate/combo-cart?items=samsung-qa65qn70h,lg-oled55c4psa&shippingVnd=0${testCase.querySuffix}`,
          { headers: { 'x-forwarded-for': `203.0.114.${testCase.ipSuffix}` } }
        )
      );
      assert.equal(res.status, 200);
      const body = (await res.json()) as {
        ok: boolean;
        data: {
          query: { locale: string };
          items: Array<{
            requestedSlug: string;
            name: string;
            display_name: string;
          }>;
          singleStoreBest: {
            allocations: Array<{
              itemSlug: string;
              itemName: string;
              display_name: string;
            }>;
            storeGroups: Array<{
              items: Array<{
                itemSlug: string;
                itemName: string;
                display_name: string;
              }>;
            }>;
          } | null;
          multiStoreOptimal: {
            allocations: Array<{
              itemSlug: string;
              itemName: string;
              display_name: string;
            }>;
            storeGroups: Array<{
              items: Array<{
                itemSlug: string;
                itemName: string;
                display_name: string;
              }>;
            }>;
          } | null;
        };
      };
      assert.equal(body.ok, true);
      assert.equal(body.data.query.locale, testCase.expectedLocale);

      const expectedSamsung = expectedTvTitles[testCase.expectedLocale].samsung;
      const expectedLg = expectedTvTitles[testCase.expectedLocale].lg;

      const samsungItem = body.data.items.find(
        (i) => i.requestedSlug === 'samsung-qa65qn70h'
      );
      const lgItem = body.data.items.find(
        (i) => i.requestedSlug === 'lg-oled55c4psa'
      );
      assert.equal(samsungItem?.name, 'Samsung QA65QN70H');
      assert.equal(samsungItem?.display_name, expectedSamsung);
      assert.equal(lgItem?.name, 'LG OLED55C4PSA');
      assert.equal(lgItem?.display_name, expectedLg);

      assert.ok(body.data.singleStoreBest);
      assert.ok(body.data.multiStoreOptimal);

      for (const plan of [
        body.data.singleStoreBest,
        body.data.multiStoreOptimal,
      ]) {
        const samsungAlloc = plan.allocations.find(
          (a) => a.itemSlug === 'samsung-qa65qn70h'
        );
        const lgAlloc = plan.allocations.find(
          (a) => a.itemSlug === 'lg-oled55c4psa'
        );
        assert.equal(samsungAlloc?.itemName, 'Samsung QA65QN70H');
        assert.equal(samsungAlloc?.display_name, expectedSamsung);
        assert.equal(lgAlloc?.itemName, 'LG OLED55C4PSA');
        assert.equal(lgAlloc?.display_name, expectedLg);

        const basketLines = plan.storeGroups.flatMap((g) => g.items);
        const samsungLine = basketLines.find(
          (l) => l.itemSlug === 'samsung-qa65qn70h'
        );
        const lgLine = basketLines.find((l) => l.itemSlug === 'lg-oled55c4psa');
        assert.equal(samsungLine?.itemName, 'Samsung QA65QN70H');
        assert.equal(samsungLine?.display_name, expectedSamsung);
        assert.equal(lgLine?.itemName, 'LG OLED55C4PSA');
        assert.equal(lgLine?.display_name, expectedLg);
      }
    }

    console.warn('All GET /api/v1/rate/combo-cart tests passed');
  } finally {
    globalThis.fetch = origFetch;
    if (prevItemModelFlag === undefined) delete process.env.RATE_ITEM_MODEL;
    else process.env.RATE_ITEM_MODEL = prevItemModelFlag;
  }
}

void main();
