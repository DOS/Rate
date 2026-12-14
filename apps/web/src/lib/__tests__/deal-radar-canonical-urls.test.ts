import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { NextIntlClientProvider, useTranslations } from 'next-intl';
import { AppRouterContext } from 'next/dist/shared/lib/app-router-context.shared-runtime';
import type { MasterProduct } from '@repo/shared-data';
import {
  resolveCanonicalItemHref,
  resolveCanonicalItemTarget,
} from '../item-page';
import {
  buildRadarIndex,
  getRadarSignal,
  isMultiPlatformFloor,
  radarCsvCells,
  radarExportFields,
  radarLabel,
  resolveRadarProductHref,
  selectMerchantRadar,
  unwrapRadarPayload,
} from '../deal-radar';
import { pickClientMessages } from '../client-messages';
import DealFinderWorkspace, {
  availableDealPersonas,
  filterValidRadarDeals,
  filterValidRadarSpreads,
  formatDealRadarPriceVnd,
  rankProductsForDealFinder,
} from '../../components/deals/DealFinderWorkspace';
import {
  buildDealRadarCsvRows,
  buildDealRadarMarkdown,
} from '../../components/deals/deals-export';
import type { MasterItemLink, MerchantOffer } from '../rate-api';
import type {
  CrossPlatformDealRadarItem,
  CrossPlatformDealRadarResponse,
  CrossPlatformPriceSpreadItem,
} from '../../server/rate/deals';

process.env.NEXT_PUBLIC_SUPABASE_URL = 'https://stub.supabase.test';
process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY = 'anon-test-key';

const testDir = dirname(fileURLToPath(import.meta.url));

function readLocaleMessages(locale: 'vi' | 'en' | 'cs') {
  return JSON.parse(
    readFileSync(join(testDir, `../../../locales/${locale}.json`), 'utf8')
  ) as Record<string, unknown>;
}

const mockRouter = {
  back: () => {},
  forward: () => {},
  refresh: () => {},
  push: () => {},
  replace: () => {},
  prefetch: () => {},
  bfcacheId: 'test',
};

const CATEGORY_SMARTPHONES = 'c0000000-0000-4000-8000-000000000001';
const CATEGORY_EARBUDS = 'c0000000-0000-4000-8000-000000000002';
const CATEGORY_TABLETS = 'c0000000-0000-4000-8000-000000000003';

const ITEM_IPHONE = '11111111-1111-4111-8111-111111112040';
const ITEM_AIRPODS = '11111111-1111-4111-8111-111111112041';
const ITEM_TABLET = '11111111-1111-4111-8111-111111112042';

const VARIANT_IPHONE_256 = '22222222-2222-4222-8222-222222222256';
const VARIANT_IPHONE_512 = '22222222-2222-4222-8222-222222222512';
const VARIANT_AIRPODS = '22222222-2222-4222-8222-222222223001';
const VARIANT_TABLET_128 = '22222222-2222-4222-8222-222222224128';
const VARIANT_TABLET_256 = '22222222-2222-4222-8222-222222224256';
const UNLINKED_MASTER = '22222222-2222-4222-8222-222222229999';

function makeMaster(
  id: string,
  slug: string,
  name: string,
  brand: string,
  categoryId: string,
  categorySlug: string
): MasterProduct {
  return {
    id,
    slug,
    name,
    brand,
    model: name,
    model_key: `${brand.toLowerCase()}:${slug}`,
    category_id: categoryId,
    status: 'published',
    min_price: 15_000_000,
    max_price: 22_000_000,
    merchant_count: 3,
    rating_score: 4.7,
    user_rating_weighted: 4.7,
    average_rating: 4.7,
    expert_rating: 9.0,
    images: [],
    thumbnail: null,
    metadata: { category_slug: categorySlug },
    specifications: { category_slug: categorySlug },
  } as unknown as MasterProduct;
}

function makeOffer(
  id: string,
  platform: 'shopee' | 'lazada' | 'tiki',
  priceCurrent: number,
  priceOriginal: number | null,
  riskScore: number
): MerchantOffer {
  return {
    id,
    platform,
    url: `https://example.test/${platform}/${id}`,
    price_current: priceCurrent,
    price_original: priceOriginal,
    availability: 'in_stock',
    merchant: {
      id: `merchant-${platform}-${id}`,
      name: `${platform.toUpperCase()} Store ${id}`,
      platform,
      is_official: riskScore <= 10,
      risk_score: riskScore,
    },
  } as unknown as MerchantOffer;
}

async function main() {
  console.warn('Running Deal Radar canonical Item URL tests (DOS/Rate#2040)');

  // 1. resolveCanonicalItemTarget / resolveCanonicalItemHref helper
  assert.deepEqual(
    resolveCanonicalItemTarget({
      slug: 'apple-iphone-18-pro-max-256gb',
      categorySlug: 'smartphones',
      itemSlug: 'apple-iphone-18-pro-max',
      variantKey: '256gb',
      variantCount: 2,
    }),
    {
      href: '/smartphones/apple-iphone-18-pro-max?v=256gb',
      categorySlug: 'smartphones',
      itemSlug: 'apple-iphone-18-pro-max',
      variantKey: '256gb',
    }
  );
  assert.equal(
    resolveCanonicalItemHref({
      slug: 'airpods-pro-2-standard',
      categorySlug: 'earbuds',
      itemSlug: 'airpods-pro-2',
      variantKey: 'standard',
      variantCount: 1,
    }),
    '/earbuds/airpods-pro-2',
    'single-variant Item with -standard suffix must omit ?v= and link to Item slug'
  );
  assert.equal(
    resolveCanonicalItemHref({
      slug: 'airpods-pro-2',
      categorySlug: 'earbuds',
      itemSlug: 'airpods-pro-2',
      variantKey: 'unknown',
      variantCount: 1,
    }),
    '/earbuds/airpods-pro-2',
    'sizeless Item sharing slug with master must omit ?v=unknown'
  );
  assert.equal(
    resolveCanonicalItemHref({
      slug: 'apple-iphone-18-pro-max-unknown',
      categorySlug: 'smartphones',
      itemSlug: 'apple-iphone-18-pro-max',
      variantKey: 'unknown',
      variantCount: 3,
    }),
    '/smartphones/apple-iphone-18-pro-max',
    'multi-variant Item with unknown variantKey must omit ?v=unknown'
  );
  assert.equal(
    resolveCanonicalItemHref({
      slug: 'ipad-pro-m4-128gb',
      categorySlug: 'smartphones',
      itemSlug: 'ipad-pro-m4',
      itemCategorySlug: 'tablets',
      variantKey: '128gb',
      variantCount: 2,
    }),
    '/tablets/ipad-pro-m4?v=128gb',
    'Item category overrides stale master category to avoid cross-category 308'
  );
  assert.equal(
    resolveCanonicalItemHref({
      slug: 'legacy-phone-128gb',
      categorySlug: 'smartphones',
      itemSlug: null,
      variantKey: null,
      variantCount: null,
    }),
    '/smartphones/legacy-phone-128gb',
    'unlinked master falls back to its own canonical category + master slug'
  );

  // 2. computeCrossPlatformDealRadarFromData with itemLinks & categorySlugById
  const { computeCrossPlatformDealRadarFromData } =
    await import('../../server/rate/deals');
  const categorySlugById = new Map<string, string>([
    [CATEGORY_SMARTPHONES, 'smartphones'],
    [CATEGORY_EARBUDS, 'earbuds'],
    [CATEGORY_TABLETS, 'tablets'],
  ]);
  const itemLinks = new Map<string, MasterItemLink>([
    [
      VARIANT_IPHONE_256,
      {
        item: {
          id: ITEM_IPHONE,
          item_key: 'apple:iphone-18-pro-max',
          slug: 'apple-iphone-18-pro-max',
          name: 'Apple iPhone 18 Pro Max',
          brand: 'Apple',
          model: 'iPhone 18 Pro Max',
          category_id: CATEGORY_SMARTPHONES,
          default_variant_id: VARIANT_IPHONE_256,
          min_price: 29_990_000,
          max_price: 38_990_000,
          price_variant_count: 2,
          merchant_count: 6,
          listing_count: 8,
          unknown_variant_listing_count: 0,
          updated_at: null,
        },
        variants: [
          {
            id: VARIANT_IPHONE_256,
            item_id: ITEM_IPHONE,
            slug: 'apple-iphone-18-pro-max-256gb',
            name: 'Apple iPhone 18 Pro Max 256GB',
            variant_key: '256gb',
            variant_name: '256GB',
            sort_order: 1,
            storage_gb: 256,
            min_price: 29_990_000,
            max_price: 34_990_000,
            merchant_count: 3,
          },
          {
            id: VARIANT_IPHONE_512,
            item_id: ITEM_IPHONE,
            slug: 'apple-iphone-18-pro-max-512gb',
            name: 'Apple iPhone 18 Pro Max 512GB',
            variant_key: '512gb',
            variant_name: '512GB',
            sort_order: 2,
            storage_gb: 512,
            min_price: 35_990_000,
            max_price: 38_990_000,
            merchant_count: 3,
          },
        ],
      },
    ],
    [
      VARIANT_AIRPODS,
      {
        item: {
          id: ITEM_AIRPODS,
          item_key: 'apple:airpods-pro-2',
          slug: 'airpods-pro-2',
          name: 'Apple AirPods Pro 2',
          brand: 'Apple',
          model: 'AirPods Pro 2',
          category_id: CATEGORY_EARBUDS,
          default_variant_id: VARIANT_AIRPODS,
          min_price: 4_490_000,
          max_price: 6_290_000,
          price_variant_count: 1,
          merchant_count: 4,
          listing_count: 4,
          unknown_variant_listing_count: 0,
          updated_at: null,
        },
        variants: [
          {
            id: VARIANT_AIRPODS,
            item_id: ITEM_AIRPODS,
            slug: 'airpods-pro-2-standard',
            name: 'Apple AirPods Pro 2 Standard',
            variant_key: 'standard',
            variant_name: 'Standard',
            sort_order: 1,
            storage_gb: null,
            min_price: 4_490_000,
            max_price: 6_290_000,
            merchant_count: 4,
          },
        ],
      },
    ],
  ]);

  const clusters = [
    {
      master: makeMaster(
        VARIANT_IPHONE_256,
        'apple-iphone-18-pro-max-256gb',
        'Apple iPhone 18 Pro Max 256GB',
        'Apple',
        CATEGORY_SMARTPHONES,
        'smartphones'
      ),
      offers: [
        makeOffer('i1', 'shopee', 29_990_000, 32_990_000, 5),
        makeOffer('i2', 'lazada', 33_990_000, null, 15),
        makeOffer('i3', 'tiki', 34_990_000, 46_000_000, 50),
      ],
    },
    {
      master: makeMaster(
        VARIANT_AIRPODS,
        'airpods-pro-2-standard',
        'Apple AirPods Pro 2',
        'Apple',
        CATEGORY_EARBUDS,
        'earbuds'
      ),
      offers: [
        makeOffer('a1', 'shopee', 4_490_000, 5_490_000, 8),
        makeOffer('a2', 'lazada', 5_490_000, null, 20),
        makeOffer('a3', 'tiki', 5_990_000, 7_290_000, 55),
      ],
    },
    {
      master: makeMaster(
        UNLINKED_MASTER,
        'legacy-phone-128gb',
        'Legacy Phone 128GB',
        'Legacy',
        CATEGORY_SMARTPHONES,
        'smartphones'
      ),
      offers: [
        makeOffer('l1', 'shopee', 9_000_000, null, 10),
        makeOffer('l2', 'lazada', 11_000_000, 14_000_000, 45),
      ],
    },
  ];

  const radar = computeCrossPlatformDealRadarFromData(clusters, {
    categorySlug: 'all',
    limit: 12,
    itemLinks,
    categorySlugById,
  });

  const iphoneDeal = radar.genuineDeals.find(
    (d) => d.productSlug === 'apple-iphone-18-pro-max-256gb'
  );
  const airpodsDeal = radar.genuineDeals.find(
    (d) => d.productSlug === 'airpods-pro-2-standard'
  );
  const legacyDeal = radar.genuineDeals.find(
    (d) => d.productSlug === 'legacy-phone-128gb'
  );
  assert.ok(iphoneDeal && airpodsDeal && legacyDeal);
  assert.equal(
    iphoneDeal.productHref,
    '/smartphones/apple-iphone-18-pro-max?v=256gb'
  );
  assert.equal(iphoneDeal.itemSlug, 'apple-iphone-18-pro-max');
  assert.equal(iphoneDeal.variantKey, '256gb');

  assert.equal(airpodsDeal.productHref, '/earbuds/airpods-pro-2');
  assert.equal(airpodsDeal.itemSlug, 'airpods-pro-2');
  assert.equal(airpodsDeal.variantKey, null);

  assert.equal(legacyDeal.productHref, '/smartphones/legacy-phone-128gb');
  assert.equal(legacyDeal.itemSlug, undefined);

  const iphoneTrap = radar.fakeSaleTraps.find(
    (t) => t.productSlug === 'apple-iphone-18-pro-max-256gb'
  );
  const airpodsTrap = radar.fakeSaleTraps.find(
    (t) => t.productSlug === 'airpods-pro-2-standard'
  );
  assert.equal(
    iphoneTrap?.productHref,
    '/smartphones/apple-iphone-18-pro-max?v=256gb'
  );
  assert.equal(airpodsTrap?.productHref, '/earbuds/airpods-pro-2');

  const iphoneSpread = radar.priceSpreadLeaders.find(
    (s) => s.productSlug === 'apple-iphone-18-pro-max-256gb'
  );
  const airpodsSpread = radar.priceSpreadLeaders.find(
    (s) => s.productSlug === 'airpods-pro-2-standard'
  );
  assert.equal(
    iphoneSpread?.productHref,
    '/smartphones/apple-iphone-18-pro-max?v=256gb'
  );
  assert.equal(airpodsSpread?.productHref, '/earbuds/airpods-pro-2');

  // Index lookups remain keyed by productSlug (backward compatible)
  const index = buildRadarIndex(radar);
  assert.equal(
    getRadarSignal(index, 'apple-iphone-18-pro-max-256gb').verdict,
    'genuine_deal'
  );
  assert.equal(
    getRadarSignal(index, 'airpods-pro-2-standard').verdict,
    'genuine_deal'
  );
  assert.equal(
    getRadarSignal(index, 'legacy-phone-128gb').verdict,
    'genuine_deal'
  );

  // 3. resolveRadarProductHref client/shared helper
  assert.equal(
    resolveRadarProductHref(iphoneDeal),
    '/smartphones/apple-iphone-18-pro-max?v=256gb'
  );
  assert.equal(resolveRadarProductHref(airpodsDeal), '/earbuds/airpods-pro-2');
  assert.equal(
    resolveRadarProductHref({
      productSlug: 'apple-iphone-18-pro-max-256gb',
      categorySlug: 'smartphones',
      itemSlug: 'apple-iphone-18-pro-max',
      variantKey: '256gb',
      productHref: '/smartphones/apple-iphone-18-pro-max-256gb',
    }),
    '/smartphones/apple-iphone-18-pro-max?v=256gb',
    'resolveRadarProductHref must upgrade legacy productHref when itemSlug/variantKey are present'
  );
  assert.equal(
    resolveRadarProductHref({
      productSlug: 'airpods-pro-2-standard',
      categorySlug: 'earbuds',
      itemSlug: 'airpods-pro-2',
      variantKey: null,
      productHref: '/earbuds/airpods-pro-2-standard',
    }),
    '/earbuds/airpods-pro-2',
    'resolveRadarProductHref must upgrade legacy sizeless productHref when itemSlug is present'
  );
  assert.equal(
    resolveRadarProductHref({
      productSlug: 'airpods-pro-2-standard',
      categorySlug: 'earbuds',
      itemSlug: 'airpods-pro-2',
      variantKey: 'standard',
      productHref: '/earbuds/airpods-pro-2-standard',
    }),
    '/earbuds/airpods-pro-2',
    'resolveRadarProductHref must omit ?v=standard sentinel'
  );
  assert.equal(
    resolveRadarProductHref({
      productSlug: 'airpods-pro-2-default',
      categorySlug: 'earbuds',
      itemSlug: 'airpods-pro-2',
      variantKey: 'default',
      productHref: '/earbuds/airpods-pro-2?v=default',
    }),
    '/earbuds/airpods-pro-2',
    'resolveRadarProductHref must omit ?v=default sentinel'
  );
  assert.equal(
    resolveRadarProductHref({
      productSlug: 'airpods-pro-2-unknown',
      categorySlug: 'earbuds',
      itemSlug: 'airpods-pro-2',
      variantKey: 'unknown',
      productHref: '/earbuds/airpods-pro-2?v=unknown',
    }),
    '/earbuds/airpods-pro-2',
    'resolveRadarProductHref must omit ?v=unknown sentinel'
  );
  assert.equal(
    resolveRadarProductHref({
      productSlug: 'ipad-pro-m4-128gb',
      categorySlug: 'smartphones',
      itemSlug: 'ipad-pro-m4',
      variantKey: '128gb',
      productHref: '/tablets/ipad-pro-m4?v=128gb',
    }),
    '/tablets/ipad-pro-m4?v=128gb',
    'resolveRadarProductHref must preserve cross-category canonical Item URL'
  );
  assert.equal(
    resolveRadarProductHref({
      productSlug: 'safe-phone',
      categorySlug: 'smartphones',
      productHref: '//evil.example/hijack',
    }),
    '/smartphones/safe-phone',
    'resolveRadarProductHref must reject hostile protocol-relative hrefs'
  );

  // 4. getCrossPlatformDealRadar end-to-end with stubbed Supabase REST fetch
  const jsonRes = (body: unknown, status = 200) =>
    new Response(JSON.stringify(body), {
      status,
      headers: { 'content-type': 'application/json' },
    });
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = new URL(typeof input === 'string' ? input : input.toString());
    const offset = Number(url.searchParams.get('offset') ?? '0');
    if (offset > 0) {
      return jsonRes([]);
    }
    if (url.pathname === '/rest/v1/rpc/search_master_products') {
      return jsonRes([
        makeMaster(
          VARIANT_TABLET_128,
          'ipad-pro-m4-128gb',
          'iPad Pro M4 128GB',
          'Apple',
          CATEGORY_SMARTPHONES,
          'smartphones'
        ),
        makeMaster(
          VARIANT_AIRPODS,
          'airpods-pro-2-standard',
          'Apple AirPods Pro 2',
          'Apple',
          CATEGORY_EARBUDS,
          'earbuds'
        ),
      ]);
    }
    if (url.pathname === '/rest/v1/categories') {
      return jsonRes([
        { id: CATEGORY_SMARTPHONES, slug: 'smartphones' },
        { id: CATEGORY_EARBUDS, slug: 'earbuds' },
        { id: CATEGORY_TABLETS, slug: 'tablets' },
      ]);
    }
    if (url.pathname === '/rest/v1/v_products_with_merchant_trust') {
      return jsonRes([
        {
          id: 'o-t1',
          cluster_id: VARIANT_TABLET_128,
          merchant_id: 'm-1',
          merchant_name: 'Apple Store',
          merchant_is_official: true,
          threat_risk_score: 5,
          dosafe_risk_score: 5,
          review_risk_score: 5,
          platform: 'shopee',
          price_current: 24_000_000,
          price_original: 27_000_000,
          url: 'https://shopee.vn/ipad',
          stock: 5,
        },
        {
          id: 'o-t2',
          cluster_id: VARIANT_TABLET_128,
          merchant_id: 'm-2',
          merchant_name: 'Shop B',
          merchant_is_official: false,
          threat_risk_score: 40,
          dosafe_risk_score: 40,
          review_risk_score: 40,
          platform: 'lazada',
          price_current: 28_000_000,
          price_original: 36_000_000,
          url: 'https://lazada.vn/ipad',
          stock: 5,
        },
        {
          id: 'o-a1',
          cluster_id: VARIANT_AIRPODS,
          merchant_id: 'm-1',
          merchant_name: 'Apple Store',
          merchant_is_official: true,
          threat_risk_score: 5,
          dosafe_risk_score: 5,
          review_risk_score: 5,
          platform: 'shopee',
          price_current: 4_500_000,
          price_original: 5_500_000,
          url: 'https://shopee.vn/airpods',
          stock: 5,
        },
        {
          id: 'o-a2',
          cluster_id: VARIANT_AIRPODS,
          merchant_id: 'm-2',
          merchant_name: 'Shop B',
          merchant_is_official: false,
          threat_risk_score: 45,
          dosafe_risk_score: 45,
          review_risk_score: 45,
          platform: 'tiki',
          price_current: 5_900_000,
          price_original: 7_500_000,
          url: 'https://tiki.vn/airpods',
          stock: 5,
        },
      ]);
    }
    if (url.pathname === '/rest/v1/master_products') {
      const sel = url.searchParams.get('select') ?? '';
      if (sel.replace(/\s+/g, '') === 'id,item_id') {
        return jsonRes([
          { id: VARIANT_TABLET_128, item_id: ITEM_TABLET },
          { id: VARIANT_AIRPODS, item_id: ITEM_AIRPODS },
        ]);
      }
      return jsonRes([
        {
          id: VARIANT_TABLET_128,
          item_id: ITEM_TABLET,
          slug: 'ipad-pro-m4-128gb',
          name: 'iPad Pro M4 128GB',
          variant_key: '128gb',
          variant_name: '128GB',
          sort_order: 1,
          storage_gb: 128,
          min_price: 24_000_000,
          max_price: 28_000_000,
          merchant_count: 2,
        },
        {
          id: VARIANT_TABLET_256,
          item_id: ITEM_TABLET,
          slug: 'ipad-pro-m4-256gb',
          name: 'iPad Pro M4 256GB',
          variant_key: '256gb',
          variant_name: '256GB',
          sort_order: 2,
          storage_gb: 256,
          min_price: 27_000_000,
          max_price: 30_000_000,
          merchant_count: 2,
        },
        {
          id: VARIANT_AIRPODS,
          item_id: ITEM_AIRPODS,
          slug: 'airpods-pro-2-standard',
          name: 'Apple AirPods Pro 2 Standard',
          variant_key: 'standard',
          variant_name: 'Standard',
          sort_order: 1,
          storage_gb: null,
          min_price: 4_500_000,
          max_price: 5_900_000,
          merchant_count: 2,
        },
      ]);
    }
    if (url.pathname === '/rest/v1/items') {
      return jsonRes([
        {
          id: ITEM_TABLET,
          item_key: 'apple:ipad-pro-m4',
          slug: 'ipad-pro-m4',
          name: 'Apple iPad Pro M4',
          brand: 'Apple',
          model: 'iPad Pro M4',
          category_id: CATEGORY_TABLETS,
          default_variant_id: VARIANT_TABLET_128,
          min_price: 24_000_000,
          max_price: 30_000_000,
          price_variant_count: 2,
          merchant_count: 4,
          listing_count: 4,
          unknown_variant_listing_count: 0,
          updated_at: null,
        },
        {
          id: ITEM_AIRPODS,
          item_key: 'apple:airpods-pro-2',
          slug: 'airpods-pro-2',
          name: 'Apple AirPods Pro 2',
          brand: 'Apple',
          model: 'AirPods Pro 2',
          category_id: CATEGORY_EARBUDS,
          default_variant_id: VARIANT_AIRPODS,
          min_price: 4_500_000,
          max_price: 5_900_000,
          price_variant_count: 1,
          merchant_count: 2,
          listing_count: 2,
          unknown_variant_listing_count: 0,
          updated_at: null,
        },
      ]);
    }
    return jsonRes([]);
  }) as typeof fetch;

  try {
    const { getCrossPlatformDealRadar } =
      await import('../../server/rate/deals');
    const fetchedRadar = await getCrossPlatformDealRadar({
      categorySlug: 'all',
      limit: 12,
    });
    const tabletDeal = fetchedRadar.genuineDeals.find(
      (d) => d.productSlug === 'ipad-pro-m4-128gb'
    );
    const fetchedAirpodsDeal = fetchedRadar.genuineDeals.find(
      (d) => d.productSlug === 'airpods-pro-2-standard'
    );
    assert.equal(
      tabletDeal?.productHref,
      '/tablets/ipad-pro-m4?v=128gb',
      'getCrossPlatformDealRadar must resolve Item category + ?v= canonical URL'
    );
    assert.equal(
      fetchedAirpodsDeal?.productHref,
      '/earbuds/airpods-pro-2',
      'getCrossPlatformDealRadar must resolve sizeless Item URL without ?v='
    );
  } finally {
    globalThis.fetch = originalFetch;
  }

  // 5. SSR checks across HomeDealRadarBlock, DealFinderWorkspace, and resolveMerchantProductHref
  const nodeModule = await import('node:module');
  const extMap = (
    nodeModule.default as unknown as {
      _extensions?: Record<string, (mod: { exports: unknown }) => void>;
    }
  )._extensions;
  if (extMap && !extMap['.css']) {
    extMap['.css'] = (mod) => {
      mod.exports = {};
    };
  }
  const { HomeDealRadarBlock } = await import('../../app/[locale]/page');
  const { resolveMerchantProductHref } =
    await import('../../app/[locale]/merchants/[id]/page');

  const ssrRadarPayload: CrossPlatformDealRadarResponse = {
    generatedAt: '2026-11-29T00:00:00Z',
    categoryFilter: 'all',
    totalClustersAnalyzed: 2,
    totalOffersAnalyzed: 6,
    totalMerchantsAnalyzed: 4,
    genuineDeals: [iphoneDeal, airpodsDeal],
    fakeSaleTraps: [iphoneTrap!, airpodsTrap!],
    priceSpreadLeaders: [iphoneSpread!, airpodsSpread!],
  };

  for (const locale of ['vi', 'en', 'cs'] as const) {
    const allMessages = readLocaleMessages(locale);
    function HomeRadarHarness() {
      const tHome = useTranslations('homePage');
      return React.createElement(HomeDealRadarBlock, {
        dealRadar: ssrRadarPayload,
        locale,
        tHome: (k, v) => tHome(k, v),
      });
    }
    const homeHtml = renderToStaticMarkup(
      React.createElement(
        AppRouterContext.Provider,
        { value: mockRouter as never },
        React.createElement(
          NextIntlClientProvider as unknown as React.ComponentType<
            Record<string, unknown>
          >,
          {
            locale,
            messages: allMessages,
            timeZone: 'Asia/Ho_Chi_Minh',
          },
          React.createElement(HomeRadarHarness)
        )
      )
    );
    assert.ok(
      homeHtml.includes('href="/smartphones/apple-iphone-18-pro-max?v=256gb"'),
      `${locale}: HomeDealRadarBlock must emit canonical variant Item href`
    );
    assert.ok(
      homeHtml.includes('href="/earbuds/airpods-pro-2"'),
      `${locale}: HomeDealRadarBlock must emit canonical sizeless Item href`
    );
    assert.ok(
      !/href="[^"]*apple-iphone-18-pro-max-256gb/.test(homeHtml) &&
        !/href="[^"]*airpods-pro-2-standard/.test(homeHtml),
      `${locale}: HomeDealRadarBlock must emit zero legacy variant slugs`
    );

    const dealsMessages = pickClientMessages(allMessages, 'deals');
    const dealsHtml = renderToStaticMarkup(
      React.createElement(
        AppRouterContext.Provider,
        { value: mockRouter as never },
        React.createElement(
          NextIntlClientProvider as unknown as React.ComponentType<
            Record<string, unknown>
          >,
          {
            locale,
            messages: dealsMessages,
            timeZone: 'Asia/Ho_Chi_Minh',
          },
          React.createElement(DealFinderWorkspace, {
            products: [],
            dealRadar: ssrRadarPayload,
          })
        )
      )
    );
    assert.ok(
      dealsHtml.includes('href="/smartphones/apple-iphone-18-pro-max?v=256gb"'),
      `${locale}: DealFinderWorkspace must emit canonical variant Item href`
    );
    assert.ok(
      dealsHtml.includes('href="/earbuds/airpods-pro-2"'),
      `${locale}: DealFinderWorkspace must emit canonical sizeless Item href`
    );
    // Strip React 19 image-preload <link rel="preload" as="image"> tags so the
    // eager spotlight thumbnail's asset URL does not false-positive as a legacy
    // navigation href (DOS/Rate#3932); <a href> and <link rel="canonical"> stay checked.
    const dealsNavigationHtml = dealsHtml.replace(
      /<link\b(?=[^>]*\brel="preload")(?=[^>]*\bas="image")[^>]*>/gi,
      ''
    );
    assert.ok(
      !/href="[^"]*apple-iphone-18-pro-max-256gb/.test(dealsNavigationHtml) &&
        !/href="[^"]*airpods-pro-2-standard/.test(dealsNavigationHtml),
      `${locale}: DealFinderWorkspace must emit zero legacy variant hrefs`
    );
  }

  // resolveMerchantProductHref preserves canonical ?v= on variant Deal Radar items
  // and omits ?v= on sizeless/single-variant Deal Radar items even if itemSlugBySlug is null.
  assert.equal(
    resolveMerchantProductHref({
      categorySlug: iphoneDeal.categorySlug,
      productSlug: iphoneDeal.productSlug,
      itemSlug: iphoneDeal.itemSlug,
      variantKey: iphoneDeal.variantKey,
      fallbackHref: iphoneDeal.productHref,
      itemSlugBySlug: null,
    }),
    '/smartphones/apple-iphone-18-pro-max?v=256gb'
  );
  assert.equal(
    resolveMerchantProductHref({
      categorySlug: airpodsDeal.categorySlug,
      productSlug: airpodsDeal.productSlug,
      itemSlug: airpodsDeal.itemSlug,
      variantKey: airpodsDeal.variantKey,
      fallbackHref: airpodsDeal.productHref,
      itemSlugBySlug: null,
    }),
    '/earbuds/airpods-pro-2'
  );
  assert.equal(
    resolveMerchantProductHref({
      categorySlug: 'smartphones',
      productSlug: 'apple-iphone-18-pro-max-256gb',
      fallbackHref: '/smartphones/apple-iphone-18-pro-max?v=256gb',
      itemSlugBySlug: {
        'apple-iphone-18-pro-max-256gb': 'apple-iphone-18-pro-max',
      },
    }),
    '/smartphones/apple-iphone-18-pro-max?v=256gb'
  );
  assert.equal(
    resolveMerchantProductHref({
      categorySlug: 'smartphones',
      productSlug: 'ipad-pro-m4-128gb',
      itemSlug: 'ipad-pro-m4',
      variantKey: '128gb',
      fallbackHref: '/tablets/ipad-pro-m4?v=128gb',
      itemSlugBySlug: null,
    }),
    '/tablets/ipad-pro-m4?v=128gb',
    'resolveMerchantProductHref must prefer canonical Item category from fallbackHref over stale master category'
  );
  assert.equal(
    resolveMerchantProductHref({
      categorySlug: 'smartphones',
      productSlug: 'ipad-pro-m4-128gb',
      fallbackHref: '/tablets/ipad-pro-m4?v=128gb',
      itemSlugBySlug: {
        'ipad-pro-m4-128gb': 'ipad-pro-m4',
        'ipad-pro-m4': 'ipad-pro-m4',
      },
    }),
    '/tablets/ipad-pro-m4?v=128gb',
    'resolveMerchantProductHref must preserve cross-category Item category when resolved via itemSlugBySlug'
  );
  assert.equal(
    resolveMerchantProductHref({
      categorySlug: 'earbuds',
      productSlug: 'airpods-pro-2-standard',
      itemSlug: 'airpods-pro-2',
      variantKey: null,
      fallbackHref: '/earbuds/airpods-pro-2?v=standard',
      itemSlugBySlug: null,
    }),
    '/earbuds/airpods-pro-2',
    'resolveMerchantProductHref must respect explicit variantKey: null'
  );

  // 6. Source contracts on CategoryCatalogContent (/smartphones, /tablets, etc.) and merchants/[id]
  const merchantPageSrc = readFileSync(
    join(testDir, '../../app/[locale]/merchants/[id]/page.tsx'),
    'utf8'
  );
  assert.ok(
    merchantPageSrc.includes('resolveRadarProductHref(g)') &&
      merchantPageSrc.includes('resolveRadarProductHref(tItem)'),
    'merchants/[id]/page.tsx must route Deal Radar links through resolveRadarProductHref'
  );
  const categoryPageSrc = readFileSync(
    join(testDir, '../../app/[locale]/smartphones/page.tsx'),
    'utf8'
  );
  assert.ok(
    categoryPageSrc.includes('resolveRadarProductHref(g)') &&
      categoryPageSrc.includes('resolveRadarProductHref(trap)') &&
      categoryPageSrc.includes('resolveRadarProductHref(sp)') &&
      !categoryPageSrc.includes('href={g.productHref}') &&
      !categoryPageSrc.includes('href={trap.productHref}') &&
      !categoryPageSrc.includes('href={sp.productHref}'),
    'CategoryCatalogContent must route Deal Radar links through resolveRadarProductHref'
  );

  // 7. Non-retail entity exclusion in DealFinderWorkspace (DOS/Rate#2133)
  const nonRetailCategories = [
    'chains',
    'banks',
    'real-estate-developers',
    'real-estate-contractors',
    'property-management',
    'restaurants',
  ] as const;

  const retailPhone = {
    ...makeMaster(
      '33333333-3333-4333-8333-333333330001',
      'retail-phone-a',
      'Retail Phone A',
      'BrandA',
      CATEGORY_SMARTPHONES,
      'smartphones'
    ),
    min_price: 12_000_000,
    max_price: 14_000_000,
  } as unknown as MasterProduct;

  const nonRetailMasters: MasterProduct[] = [
    ...nonRetailCategories.map(
      (cat, idx) =>
        ({
          ...makeMaster(
            `33333333-3333-4333-8333-33333333010${idx}`,
            `excluded-${cat}`,
            `Excluded ${cat}`,
            'OrgBrand',
            `c0000000-0000-4000-8000-00000000010${idx}`,
            cat
          ),
          entity_type: cat === 'restaurants' ? 'place' : 'organization',
          min_price: 5_000_000,
          max_price: 8_000_000,
          metadata: {
            category_slug: cat,
            criteria_scores: {
              value: 9.2,
              camera: 9.4,
              performance: 9.5,
              battery: 9.3,
            },
          },
          specifications: { category_slug: cat },
        }) as unknown as MasterProduct
    ),
    {
      ...makeMaster(
        '33333333-3333-4333-8333-333333330201',
        'org-entity-monitors',
        'Org Entity NonCore M',
        'OrgBrand',
        'c0000000-0000-4000-8000-000000000201',
        'monitors'
      ),
      entity_type: 'organization',
      min_price: 6_000_000,
      max_price: 7_000_000,
      metadata: {
        category_slug: 'monitors',
        criteria_scores: { camera: 9.5, performance: 9.5 },
      },
      specifications: { category_slug: 'monitors' },
    } as unknown as MasterProduct,
    {
      ...makeMaster(
        '33333333-3333-4333-8333-333333330202',
        'place-entity-cameras',
        'Place Entity NonCore C',
        'PlaceBrand',
        'c0000000-0000-4000-8000-000000000202',
        'cameras'
      ),
      entity_type: 'place',
      min_price: 6_000_000,
      max_price: 7_000_000,
      metadata: {
        category_slug: 'cameras',
        criteria_scores: { battery: 9.5 },
      },
      specifications: { category_slug: 'cameras' },
    } as unknown as MasterProduct,
  ];

  const mixedMasters = [retailPhone, ...nonRetailMasters];

  assert.deepEqual(
    availableDealPersonas(mixedMasters, 'all'),
    ['default'],
    'availableDealPersonas must ignore criteria scores on organization and place items'
  );
  for (const cat of nonRetailCategories) {
    assert.deepEqual(
      availableDealPersonas(mixedMasters, cat),
      ['default'],
      `availableDealPersonas must short-circuit to default for ${cat}`
    );
  }

  const rankedRetailOnly = rankProductsForDealFinder(mixedMasters, {
    categoryFilter: 'all',
    persona: 'default',
    maxBudgetVnd: 65_000_000,
    searchQuery: '',
  });
  assert.deepEqual(
    rankedRetailOnly.map((d) => d.slug),
    ['retail-phone-a'],
    'rankProductsForDealFinder must exclude all organization and place entities/categories'
  );
  for (const cat of nonRetailCategories) {
    assert.deepEqual(
      rankProductsForDealFinder(mixedMasters, {
        categoryFilter: cat,
        persona: 'default',
        maxBudgetVnd: 65_000_000,
        searchQuery: '',
      }),
      [],
      `rankProductsForDealFinder must return [] for non-retail categoryFilter ${cat}`
    );
  }

  const nonRetailGenuineItems: CrossPlatformDealRadarItem[] =
    nonRetailCategories.map((cat, idx) => ({
      ...iphoneDeal,
      id: `non-retail-deal-${cat}`,
      productSlug: `excluded-deal-${cat}`,
      itemSlug: undefined,
      variantKey: null,
      productName: `Excluded Deal ${cat}`,
      displayNames: undefined,
      brand: `ExcludedBrand${idx}`,
      categorySlug: cat,
      productHref: `/${cat}/excluded-deal-${cat}`,
    }));
  const nonRetailTrapItems: CrossPlatformDealRadarItem[] =
    nonRetailCategories.map((cat, idx) => ({
      ...iphoneTrap!,
      id: `non-retail-trap-${cat}`,
      productSlug: `excluded-trap-${cat}`,
      itemSlug: undefined,
      variantKey: null,
      productName: `Excluded Trap ${cat}`,
      displayNames: undefined,
      brand: `ExcludedTrapBrand${idx}`,
      categorySlug: cat,
      productHref: `/${cat}/excluded-trap-${cat}`,
    }));
  const vpsSpreadItem: CrossPlatformPriceSpreadItem = {
    ...iphoneSpread!,
    id: 'vps-spread-item',
    productSlug: 'cloud-vps-starter',
    itemSlug: undefined,
    variantKey: null,
    productName: 'Cloud VPS Starter',
    displayNames: undefined,
    brand: 'CloudBrand',
    categorySlug: 'vps-hosting',
    productHref: '/vps-hosting/cloud-vps-starter',
    currency: 'VND',
    minPrice: 150_000,
    maxPrice: 250_000,
    medianPrice: 200_000,
    spreadVnd: 100_000,
    spreadPct: 40,
  };
  const nonRetailSpreadItems: CrossPlatformPriceSpreadItem[] =
    nonRetailCategories.map((cat, idx) => ({
      ...iphoneSpread!,
      id: `non-retail-spread-${cat}`,
      productSlug: `excluded-spread-${cat}`,
      itemSlug: undefined,
      variantKey: null,
      productName: `Excluded Spread ${cat}`,
      displayNames: undefined,
      brand: `ExcludedSpreadBrand${idx}`,
      categorySlug: cat,
      productHref: `/${cat}/excluded-spread-${cat}`,
    }));

  const validDealsAll = filterValidRadarDeals(
    [iphoneDeal, ...nonRetailGenuineItems],
    'all'
  );
  assert.deepEqual(
    validDealsAll.map((d) => d.productSlug),
    [iphoneDeal.productSlug],
    'filterValidRadarDeals must exclude organization and place categories'
  );
  const validSpreadsAll = filterValidRadarSpreads(
    [iphoneSpread!, vpsSpreadItem, ...nonRetailSpreadItems],
    'all'
  );
  assert.deepEqual(
    validSpreadsAll.map((s) => s.productSlug),
    [iphoneSpread!.productSlug, 'cloud-vps-starter'],
    'filterValidRadarSpreads must exclude organization and place categories'
  );
  for (const cat of nonRetailCategories) {
    assert.deepEqual(
      filterValidRadarDeals([iphoneDeal, ...nonRetailGenuineItems], cat),
      [],
      `filterValidRadarDeals must return [] for ${cat}`
    );
    assert.deepEqual(
      filterValidRadarSpreads([iphoneSpread!, ...nonRetailSpreadItems], cat),
      [],
      `filterValidRadarSpreads must return [] for ${cat}`
    );
  }

  assert.equal(
    formatDealRadarPriceVnd(150_000, 'en', 'VND', 'vps-hosting'),
    '150,000 ₫/mo',
    'formatDealRadarPriceVnd must append category unit suffix when categorySlug is passed'
  );
  assert.equal(
    formatDealRadarPriceVnd(1.5, 'en', 'PCT', 'credit-cards'),
    '1.5%/yr',
    'formatDealRadarPriceVnd must append yearly PCT suffix when categorySlug is passed'
  );

  const creditCardSpreadItem: CrossPlatformPriceSpreadItem = {
    ...iphoneSpread!,
    id: 'credit-card-spread-item',
    productSlug: 'visa-cashback-card',
    itemSlug: undefined,
    variantKey: null,
    productName: 'Visa Cashback Card',
    displayNames: undefined,
    brand: 'BankBrand',
    categorySlug: 'credit-cards',
    productHref: '/credit-cards/visa-cashback-card',
    currency: 'PCT',
    minPrice: 1.5,
    maxPrice: 3.0,
    medianPrice: 2.25,
    spreadVnd: 1.5,
    spreadPct: 50,
  };

  const mixedRadarPayload: CrossPlatformDealRadarResponse = {
    generatedAt: '2026-12-01T00:00:00Z',
    categoryFilter: 'all',
    totalClustersAnalyzed: 3,
    totalOffersAnalyzed: 8,
    totalMerchantsAnalyzed: 5,
    genuineDeals: [iphoneDeal, ...nonRetailGenuineItems],
    fakeSaleTraps: [iphoneTrap!, ...nonRetailTrapItems],
    priceSpreadLeaders: [
      iphoneSpread!,
      vpsSpreadItem,
      creditCardSpreadItem,
      ...nonRetailSpreadItems,
    ],
  };

  const enMessages = readLocaleMessages('en');
  const enDealsMessages = pickClientMessages(enMessages, 'deals');
  const mixedDealsHtml = renderToStaticMarkup(
    React.createElement(
      AppRouterContext.Provider,
      { value: mockRouter as never },
      React.createElement(
        NextIntlClientProvider as unknown as React.ComponentType<
          Record<string, unknown>
        >,
        {
          locale: 'en',
          messages: enDealsMessages,
          timeZone: 'Asia/Ho_Chi_Minh',
        },
        React.createElement(DealFinderWorkspace, {
          products: mixedMasters,
          dealRadar: mixedRadarPayload,
        })
      )
    )
  );
  assert.ok(
    mixedDealsHtml.includes('Retail Phone A') &&
      mixedDealsHtml.includes('href="/smartphones/retail-phone-a"'),
    'DealFinderWorkspace SSR must render retail product'
  );
  assert.ok(
    mixedDealsHtml.includes('150,000 ₫/mo') &&
      mixedDealsHtml.includes('-100,000 ₫/mo') &&
      mixedDealsHtml.includes('1.5%/yr') &&
      mixedDealsHtml.includes('-1.5%/yr'),
    'DealFinderWorkspace priceSpreadLeaders must pass categorySlug to formatDealRadarPriceVnd'
  );
  for (const cat of nonRetailCategories) {
    assert.ok(
      !mixedDealsHtml.includes(`Excluded ${cat}`) &&
        !mixedDealsHtml.includes(`excluded-${cat}`) &&
        !mixedDealsHtml.includes(`Excluded Deal ${cat}`) &&
        !mixedDealsHtml.includes(`Excluded Trap ${cat}`) &&
        !mixedDealsHtml.includes(`Excluded Spread ${cat}`),
      `DealFinderWorkspace SSR must exclude non-retail category ${cat}`
    );
  }
  assert.ok(
    !mixedDealsHtml.includes('Org Entity NonCore M') &&
      !mixedDealsHtml.includes('Place Entity NonCore C') &&
      !mixedDealsHtml.includes('Monitors') &&
      !mixedDealsHtml.includes('Cameras') &&
      !mixedDealsHtml.includes('id="rate-deal-personas"'),
    'DealFinderWorkspace SSR must exclude entity_type organization/place items, non-core category pills from categoryProductCounts, and persona pills'
  );

  const validTrapsAll = filterValidRadarDeals(
    mixedRadarPayload.fakeSaleTraps,
    'all'
  );
  assert.equal(
    validTrapsAll.length,
    1,
    'filterValidRadarDeals must retain the retail fakeSaleTrap and exclude non-retail traps'
  );

  const radarMd = buildDealRadarMarkdown({
    t: (k) => k,
    locale: 'en',
    categoryLabel: 'All',
    totalClustersAnalyzed: 1,
    totalOffersAnalyzed: 3,
    genuineDeals: validDealsAll,
    fakeSaleTraps: validTrapsAll,
    priceSpreadLeaders: validSpreadsAll,
  });
  const radarCsv = buildDealRadarCsvRows(
    validDealsAll,
    validTrapsAll,
    validSpreadsAll,
    'en'
  );
  assert.ok(
    !radarMd.includes('Excluded Deal') &&
      !radarMd.includes('Excluded Trap') &&
      !radarMd.includes('Excluded Spread'),
    'Deal Radar Markdown export must exclude organization and place display names'
  );
  assert.ok(
    radarMd.includes('Apple iPhone 18 Pro Max') &&
      radarMd.includes(iphoneDeal.merchantName) &&
      radarMd.includes(iphoneTrap!.merchantName) &&
      radarMd.includes('Cloud VPS Starter'),
    'Deal Radar Markdown export must retain retail genuineDeals, fakeSaleTraps, and priceSpreadLeaders'
  );
  assert.equal(
    radarCsv.length,
    4,
    'Deal Radar CSV export must contain 1 genuineDeal + 1 fakeSaleTrap + 2 priceSpreadLeaders'
  );
  assert.ok(
    radarCsv.some(
      (row) =>
        row[0] === iphoneDeal.verdict &&
        String(row[1]).includes('Apple iPhone 18 Pro Max')
    ) &&
      radarCsv.some(
        (row) =>
          row[0] === iphoneTrap!.verdict &&
          String(row[1]).includes('Apple iPhone 18 Pro Max')
      ) &&
      radarCsv.some(
        (row) =>
          row[0] === 'price_spread_leader' && row[1] === 'Cloud VPS Starter'
      ) &&
      radarCsv.every((row) => !nonRetailCategories.includes(row[3] as never)),
    'Deal Radar CSV export fed by filterValidRadar* must retain retail rows and exclude organization and place rows'
  );

  // 8. Plain-record & own-property guards in lib/deal-radar.ts (DOS/Rate#2751)
  // 8a. Array-shaped inputs rejected or ignored across all helpers
  assert.equal(unwrapRadarPayload([]), null);
  assert.equal(unwrapRadarPayload(['genuineDeals']), null);
  assert.equal(unwrapRadarPayload({ data: [] }), null);
  assert.equal(
    unwrapRadarPayload(Object.assign([], { genuineDeals: [iphoneDeal] })),
    null,
    'unwrapRadarPayload must reject arrays even with expando properties'
  );
  assert.equal(
    unwrapRadarPayload({ genuineDeals: [], fakeSaleTraps: 'not-an-array' }),
    null
  );
  assert.equal(
    unwrapRadarPayload({ genuineDeals: [], priceSpreadLeaders: {} }),
    null
  );

  assert.equal(
    buildRadarIndex([] as unknown as CrossPlatformDealRadarResponse).size,
    0
  );
  assert.equal(
    buildRadarIndex(
      Object.assign([], {
        genuineDeals: [iphoneDeal],
      }) as unknown as CrossPlatformDealRadarResponse
    ).size,
    0
  );
  assert.equal(
    buildRadarIndex({
      ...ssrRadarPayload,
      genuineDeals: [
        Object.assign([], {
          productSlug: 'array-deal',
          savingsVsMedianPct: 25,
        }) as unknown as CrossPlatformDealRadarItem,
      ],
      fakeSaleTraps: [
        Object.assign([], {
          productSlug: 'array-trap',
          fakeMarkupPct: 30,
        }) as unknown as CrossPlatformDealRadarItem,
      ],
      priceSpreadLeaders: [
        Object.assign([], {
          productSlug: 'array-spread',
          spreadPct: 35,
        }) as unknown as CrossPlatformPriceSpreadItem,
      ],
    }).size,
    0,
    'buildRadarIndex must ignore array-shaped entries inside payload lists'
  );

  assert.equal(
    resolveRadarProductHref([] as unknown as CrossPlatformDealRadarItem),
    '/deals'
  );
  assert.equal(
    resolveRadarProductHref(
      Object.assign([], {
        productHref: '/smartphones/apple-iphone-18-pro-max?v=256gb',
        productSlug: 'array-phone',
        categorySlug: 'smartphones',
      }) as unknown as CrossPlatformDealRadarItem
    ),
    '/deals'
  );

  assert.equal(isMultiPlatformFloor([] as never), false);
  assert.equal(
    isMultiPlatformFloor(
      Object.assign([], { verdict: 'genuine_all_time_low' }) as never
    ),
    false
  );

  assert.equal(radarLabel([] as never, 0, 'en'), '');
  assert.equal(
    radarLabel(
      Object.assign([], {
        verdict: 'genuine_deal',
        savingsPct: 25,
      }) as never,
      0,
      'en'
    ),
    ''
  );
  assert.equal(
    radarLabel(
      {
        verdict: 'genuine_deal',
        savingsPct: 25,
        fakeMarkupPct: 0,
        spreadPct: 0,
        genuineDeal: Object.assign([], {
          verdict: 'genuine_all_time_low',
        }) as never,
        fakeSaleTrap: null,
        priceSpread: null,
      },
      0,
      'en'
    ),
    '✅ Below median (-25.0%)',
    'radarLabel must ignore array-shaped genuineDeal when checking floor badge'
  );

  assert.deepEqual(
    radarExportFields(
      Object.assign([], {
        verdict: 'genuine_deal',
        savingsPct: 25,
        fakeMarkupPct: 10,
        spreadPct: 5,
      }) as never
    ),
    { verdict: 'none', savingsPct: 0, fakeMarkupPct: 0, spreadPct: 0 }
  );
  assert.deepEqual(
    radarCsvCells(
      Object.assign([], {
        verdict: 'fake_sale_trap',
        savingsPct: 0,
        fakeMarkupPct: 30,
        spreadPct: 0,
      }) as never
    ),
    ['none', '0.0', '0.0', '0.0']
  );

  assert.deepEqual(
    selectMerchantRadar([] as never, {
      id: iphoneDeal.merchantId,
      name: iphoneDeal.merchantName,
    }),
    {
      genuineDeals: [],
      fakeSaleTraps: [],
      genuineDealCount: 0,
      fakeTrapCount: 0,
      bestSavingsPct: 0,
    }
  );
  assert.deepEqual(
    selectMerchantRadar(
      ssrRadarPayload,
      Object.assign([], {
        id: iphoneDeal.merchantId,
        name: iphoneDeal.merchantName,
      }) as unknown as { id: string; name: string }
    ),
    {
      genuineDeals: [],
      fakeSaleTraps: [],
      genuineDealCount: 0,
      fakeTrapCount: 0,
      bestSavingsPct: 0,
    }
  );
  assert.deepEqual(
    selectMerchantRadar(
      {
        ...ssrRadarPayload,
        genuineDeals: [
          Object.assign([], {
            merchantId: iphoneDeal.merchantId,
            merchantName: iphoneDeal.merchantName,
            savingsVsMedianPct: 30,
          }) as unknown as CrossPlatformDealRadarItem,
        ],
        fakeSaleTraps: [
          Object.assign([], {
            merchantId: iphoneDeal.merchantId,
            merchantName: iphoneDeal.merchantName,
          }) as unknown as CrossPlatformDealRadarItem,
        ],
      },
      { id: iphoneDeal.merchantId, name: iphoneDeal.merchantName }
    ),
    {
      genuineDeals: [],
      fakeSaleTraps: [],
      genuineDealCount: 0,
      fakeTrapCount: 0,
      bestSavingsPct: 0,
    }
  );

  // 8b. Inherited prototype properties ignored across all helpers
  assert.equal(
    isMultiPlatformFloor(Object.create({ verdict: 'genuine_all_time_low' })),
    false
  );

  assert.equal(
    unwrapRadarPayload(Object.create({ genuineDeals: [iphoneDeal] })),
    null
  );
  assert.equal(
    unwrapRadarPayload(Object.create({ data: { genuineDeals: [iphoneDeal] } })),
    null
  );
  assert.equal(
    unwrapRadarPayload({ data: Object.create({ genuineDeals: [iphoneDeal] }) }),
    null
  );
  const payloadWithInheritedInvalidTrap = Object.assign(
    Object.create({ fakeSaleTraps: 'not-an-array', priceSpreadLeaders: 123 }),
    { genuineDeals: [] }
  );
  assert.equal(
    unwrapRadarPayload(payloadWithInheritedInvalidTrap),
    payloadWithInheritedInvalidTrap,
    'unwrapRadarPayload must ignore inherited optional array fields'
  );

  assert.equal(
    buildRadarIndex(
      Object.create({
        genuineDeals: [iphoneDeal],
        fakeSaleTraps: [iphoneTrap!],
        priceSpreadLeaders: [iphoneSpread!],
      })
    ).size,
    0
  );
  assert.equal(
    buildRadarIndex({
      ...ssrRadarPayload,
      genuineDeals: [
        Object.create({
          productSlug: 'proto-deal',
          savingsVsMedianPct: 40,
          priceCurrent: 1_000_000,
          currency: 'PCT',
          verdict: 'genuine_all_time_low',
        }),
      ],
      fakeSaleTraps: [
        Object.create({
          productSlug: 'proto-trap',
          fakeMarkupPct: 50,
          claimedDiscountPct: 60,
          currency: 'PCT',
        }),
      ],
      priceSpreadLeaders: [
        Object.create({
          productSlug: 'proto-spread',
          spreadPct: 70,
          currency: 'PCT',
        }),
      ],
    }).size,
    0,
    'buildRadarIndex must ignore items whose productSlug is only on prototype'
  );
  const partialProtoDeal = Object.assign(
    Object.create({
      savingsVsMedianPct: 45,
      priceCurrent: 100,
      currency: 'PCT',
      verdict: 'genuine_all_time_low',
    }),
    { productSlug: 'own-slug-deal' }
  );
  const partialProtoTrap = Object.assign(
    Object.create({
      fakeMarkupPct: 55,
      claimedDiscountPct: 80,
      currency: 'PCT',
    }),
    { productSlug: 'own-slug-trap' }
  );
  const partialProtoSpread = Object.assign(
    Object.create({
      spreadPct: 65,
      currency: 'PCT',
    }),
    { productSlug: 'own-slug-spread' }
  );
  const partialProtoIndex = buildRadarIndex({
    ...ssrRadarPayload,
    genuineDeals: [partialProtoDeal],
    fakeSaleTraps: [partialProtoTrap],
    priceSpreadLeaders: [partialProtoSpread],
  });
  const ownSlugDealSig = getRadarSignal(partialProtoIndex, 'own-slug-deal');
  assert.equal(ownSlugDealSig.verdict, 'genuine_deal');
  assert.equal(ownSlugDealSig.savingsPct, 0);
  assert.equal(ownSlugDealSig.currency, undefined);
  assert.equal(isMultiPlatformFloor(ownSlugDealSig.genuineDeal), false);

  const ownSlugTrapSig = getRadarSignal(partialProtoIndex, 'own-slug-trap');
  assert.equal(ownSlugTrapSig.verdict, 'fake_sale_trap');
  assert.equal(ownSlugTrapSig.fakeMarkupPct, 0);
  assert.equal(ownSlugTrapSig.currency, undefined);

  const ownSlugSpreadSig = getRadarSignal(partialProtoIndex, 'own-slug-spread');
  assert.equal(ownSlugSpreadSig.verdict, 'none');
  assert.equal(ownSlugSpreadSig.spreadPct, 0);
  assert.equal(ownSlugSpreadSig.currency, undefined);

  assert.equal(
    resolveRadarProductHref(
      Object.create({
        productHref: '/tablets/ipad-pro-m4?v=128gb',
        itemSlug: 'ipad-pro-m4',
        variantKey: '128gb',
        productSlug: 'ipad-pro-m4-128gb',
        categorySlug: 'tablets',
      })
    ),
    '/smartphones',
    'resolveRadarProductHref must ignore all inherited prototype fields'
  );
  assert.equal(
    resolveRadarProductHref(
      Object.assign(Object.create({ variantKey: null }), {
        productSlug: 'apple-iphone-18-pro-max-256gb',
        categorySlug: 'smartphones',
        itemSlug: 'apple-iphone-18-pro-max',
        productHref: '/smartphones/apple-iphone-18-pro-max?v=256gb',
      })
    ),
    '/smartphones/apple-iphone-18-pro-max?v=256gb',
    'resolveRadarProductHref must ignore inherited variantKey: null'
  );

  assert.equal(
    radarLabel(
      Object.create({
        verdict: 'genuine_deal',
        savingsPct: 40,
        genuineDeal: { verdict: 'genuine_all_time_low' },
      }),
      0,
      'en'
    ),
    ''
  );
  assert.equal(
    radarLabel(
      {
        verdict: 'genuine_deal',
        savingsPct: 18,
        fakeMarkupPct: 0,
        spreadPct: 0,
        genuineDeal: Object.create({ verdict: 'genuine_all_time_low' }),
        fakeSaleTrap: null,
        priceSpread: null,
      },
      0,
      'en'
    ),
    '✅ Below median (-18.0%)',
    'radarLabel must ignore inherited verdict on genuineDeal'
  );

  assert.deepEqual(
    radarExportFields(
      Object.create({
        verdict: 'genuine_deal',
        savingsPct: 40,
        fakeMarkupPct: 25,
        spreadPct: 15,
      })
    ),
    { verdict: 'none', savingsPct: 0, fakeMarkupPct: 0, spreadPct: 0 }
  );
  assert.deepEqual(
    radarCsvCells(
      Object.create({
        verdict: 'fake_sale_trap',
        savingsPct: 10,
        fakeMarkupPct: 40,
        spreadPct: 15,
      })
    ),
    ['none', '0.0', '0.0', '0.0']
  );

  assert.deepEqual(
    selectMerchantRadar(
      ssrRadarPayload,
      Object.create({
        id: iphoneDeal.merchantId,
        name: iphoneDeal.merchantName,
      })
    ),
    {
      genuineDeals: [],
      fakeSaleTraps: [],
      genuineDealCount: 0,
      fakeTrapCount: 0,
      bestSavingsPct: 0,
    }
  );
  assert.deepEqual(
    selectMerchantRadar(
      Object.create({
        genuineDeals: [iphoneDeal],
        fakeSaleTraps: [iphoneTrap!],
      }),
      { id: iphoneDeal.merchantId, name: iphoneDeal.merchantName }
    ),
    {
      genuineDeals: [],
      fakeSaleTraps: [],
      genuineDealCount: 0,
      fakeTrapCount: 0,
      bestSavingsPct: 0,
    }
  );
  const merchantResWithProto = selectMerchantRadar(
    {
      ...ssrRadarPayload,
      genuineDeals: [
        Object.create({
          merchantId: iphoneDeal.merchantId,
          merchantName: iphoneDeal.merchantName,
          savingsVsMedianPct: 40,
        }),
        Object.assign(Object.create({ savingsVsMedianPct: 55 }), {
          merchantId: iphoneDeal.merchantId,
          merchantName: iphoneDeal.merchantName,
        }) as unknown as CrossPlatformDealRadarItem,
      ],
      fakeSaleTraps: [
        Object.create({
          merchantId: iphoneDeal.merchantId,
          merchantName: iphoneDeal.merchantName,
        }),
      ],
    },
    { id: iphoneDeal.merchantId, name: iphoneDeal.merchantName }
  );
  assert.equal(merchantResWithProto.genuineDealCount, 1);
  assert.equal(merchantResWithProto.fakeTrapCount, 0);
  assert.equal(merchantResWithProto.bestSavingsPct, 0);

  // 8c. Object.create(null) records work accurately across all helpers
  const nullFloor = Object.assign(Object.create(null), {
    verdict: 'genuine_all_time_low',
  });
  assert.equal(isMultiPlatformFloor(nullFloor), true);

  const nullDeal = Object.assign(Object.create(null), {
    ...iphoneDeal,
    productSlug: 'null-proto-phone-256gb',
    itemSlug: 'null-proto-phone',
    variantKey: '256gb',
    categorySlug: 'smartphones',
    productHref: '/smartphones/null-proto-phone-256gb',
    merchantId: 'm-null-shop',
    merchantName: 'Null Proto Shop',
    verdict: 'genuine_all_time_low',
    currency: 'PCT',
    savingsVsMedianPct: 22.5,
    priceCurrent: 12_000_000,
  });
  const nullTrap = Object.assign(Object.create(null), {
    ...iphoneTrap!,
    productSlug: 'null-proto-phone-256gb',
    merchantId: 'm-null-shop',
    merchantName: 'Null Proto Shop',
    fakeMarkupPct: 33.3,
    claimedDiscountPct: 50,
  });
  const nullSpread = Object.assign(Object.create(null), {
    ...iphoneSpread!,
    productSlug: 'null-proto-phone-256gb',
    currency: 'PCT',
    spreadPct: 44.4,
  });
  const nullPayload = Object.assign(Object.create(null), {
    generatedAt: '2026-12-04T00:00:00Z',
    categoryFilter: 'all',
    totalClustersAnalyzed: 1,
    totalOffersAnalyzed: 3,
    totalMerchantsAnalyzed: 2,
    genuineDeals: [nullDeal],
    fakeSaleTraps: [nullTrap],
    priceSpreadLeaders: [nullSpread],
  }) as CrossPlatformDealRadarResponse;
  const nullEnvelope = Object.assign(Object.create(null), {
    data: nullPayload,
  });
  assert.equal(unwrapRadarPayload(nullEnvelope), nullPayload);

  const nullIndex = buildRadarIndex(nullPayload);
  const nullIndexedSignal = getRadarSignal(nullIndex, 'null-proto-phone-256gb');
  assert.equal(nullIndexedSignal.verdict, 'genuine_deal');
  assert.equal(nullIndexedSignal.savingsPct, 22.5);
  assert.equal(nullIndexedSignal.fakeMarkupPct, 33.3);
  assert.equal(nullIndexedSignal.spreadPct, 44.4);
  assert.equal(nullIndexedSignal.currency, 'PCT');
  assert.equal(isMultiPlatformFloor(nullIndexedSignal.genuineDeal), true);

  assert.equal(
    resolveRadarProductHref(nullDeal),
    '/smartphones/null-proto-phone?v=256gb'
  );
  const nullSizelessEntry = Object.assign(Object.create(null), {
    productSlug: 'null-proto-airpods-standard',
    categorySlug: 'earbuds',
    itemSlug: 'null-proto-airpods',
    variantKey: null,
    productHref: '/earbuds/null-proto-airpods-standard',
  });
  assert.equal(
    resolveRadarProductHref(nullSizelessEntry),
    '/earbuds/null-proto-airpods'
  );

  const nullSignal = Object.assign(Object.create(null), {
    verdict: 'genuine_deal',
    savingsPct: 22.5,
    fakeMarkupPct: 33.3,
    spreadPct: 44.4,
    genuineDeal: nullFloor,
    fakeSaleTrap: null,
    priceSpread: null,
  });
  assert.equal(
    radarLabel(nullSignal, 0, 'en'),
    '🔥 Cross-platform low (-22.5%)'
  );
  assert.deepEqual(radarExportFields(nullSignal), {
    verdict: 'genuine_deal',
    savingsPct: 22.5,
    fakeMarkupPct: 33.3,
    spreadPct: 44.4,
  });
  assert.deepEqual(radarCsvCells(nullSignal), [
    'genuine_deal',
    '22.5',
    '33.3',
    '44.4',
  ]);

  const nullMerchant = Object.assign(Object.create(null), {
    id: 'm-null-shop',
    name: 'Null Proto Shop',
  });
  const nullMerchantSummary = selectMerchantRadar(nullPayload, nullMerchant);
  assert.equal(nullMerchantSummary.genuineDealCount, 1);
  assert.equal(nullMerchantSummary.fakeTrapCount, 1);
  assert.equal(nullMerchantSummary.bestSavingsPct, 22.5);

  console.warn('  deal-radar-canonical-urls.test.ts passed');
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
