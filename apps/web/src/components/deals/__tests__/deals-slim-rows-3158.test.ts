import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { NextIntlClientProvider } from 'next-intl';
import type { MasterProduct } from '@repo/shared-data';
import csMessages from '../../../../locales/cs.json';
import enMessages from '../../../../locales/en.json';
import viMessages from '../../../../locales/vi.json';
import { pickClientMessages } from '../../../lib/client-messages';
import {
  buildRadarIndex,
  getRadarSignal,
  radarCsvCells,
  radarExportFields,
  radarMarkdownCell,
  type CrossPlatformDealRadarItem,
  type CrossPlatformDealRadarResponse,
  type CrossPlatformPriceSpreadItem,
} from '../../../lib/deal-radar-client';
import {
  filterRadarItemsByStore,
  filterRadarSpreadsByStore,
  summarizeRadarStores,
} from '../../../lib/deal-radar-store-filter';
import {
  slimDealRadarForDealsPage,
  withDealRow,
} from '../../../lib/hero-products';
import { localizedDealProductName } from '../../../lib/product-display-title';
import DealFinderSsrFacade from '../DealFinderSsrFacade';
import DealFinderWorkspace, {
  availableDealPersonas,
  rankProductsForDealFinder,
} from '../DealFinderWorkspace';
import {
  buildDealCsvRow,
  buildDealJsonItem,
  buildDealRadarCsvRows,
  buildDealRadarMarkdown,
  buildDealsMarkdown,
  type DealsMarkdownTranslateKey,
  type RadarMarkdownTranslateKey,
} from '../deals-export';
import {
  countSeasonalSaleCampaignDeals,
  resolveRadarProductHref,
  sanitizeDealRadarPayload,
  scoreDealRow,
} from '../deals-scoring';

// DOS/Rate#3158, DOS/Rate#4017: /deals trims MasterProduct rows via ultra-slim
// withDealRow and trims dealRadar via slimDealRadarForDealsPage so only fields
// read at runtime enter the Flight payload. Ranking, SSR/Workspace markup, and
// exports must stay in parity across locales.
console.warn('🧪 deals slim rows suite (DOS/Rate#3158, DOS/Rate#4017)');

const IntlProvider = NextIntlClientProvider as React.ComponentType<{
  locale: string;
  messages: Record<string, unknown>;
  timeZone: string;
  children?: React.ReactNode;
}>;

function row(over: Record<string, unknown>): MasterProduct {
  return {
    id: 'id-1',
    category_id: 'c28b70ea-3dd2-4932-a57f-57b5bc4411cd',
    brand: 'Apple',
    model: 'iPhone 16',
    variant_name: '128GB',
    model_key: 'apple:iphone-16:128gb',
    name: 'Apple iPhone 16',
    slug: 'apple-iphone-16-128gb',
    description: 'a long description '.repeat(20),
    ram_gb: 8,
    storage_gb: 128,
    screen_size_inch: 6.1,
    battery_mah: 3561,
    has_5g: true,
    specifications: {
      category_slug: 'smartphones',
      camera: { main_mp: 48 },
      display: { size_inch: 6.1, refresh_hz: 60 },
      battery: { capacity_mah: 3561 },
      performance: { chip: 'A18' },
      notes: { text: 'not read by any score '.repeat(30) },
    },
    key_specs: {
      chip: 'A18',
      camera: '48MP',
      battery: '3561 mAh',
      screen: '6.1 inch OLED',
    },
    images: ['a.jpg', 'b.jpg', 'c.jpg'],
    thumbnail: 'a.jpg',
    colors: ['Black', 'White'],
    min_price: 21990000,
    max_price: 25990000,
    merchant_count: 8,
    total_reviews: 236,
    average_rating: 4.5,
    status: 'published',
    metadata: {
      category_slug: 'smartphones',
      wave: 'e1',
      extra: 'x'.repeat(80),
    },
    created_at: '2026-01-01',
    updated_at: '2026-02-01',
    entity_type: 'product',
    expert_rating: 8.6,
    expert_review_summary: 'summary '.repeat(20),
    expert_criteria_scores: { camera: 9, battery: 8, performance: 9 },
    user_rating_weighted: 4.1,
    authentic_review_count: 34,
    spec_provenance: { camera: 'gsmarena' },
    rating_score: 4.2,
    rating_weight_sum: 18.25,
    criteria_scores: { value: 4 },
    item_id: 'item-1',
    variant_key: '128gb',
    sort_order: null,
    expert_source_count: 3,
    item_slug: 'apple-iphone-16',
    item_variants: [
      {
        id: 'id-1',
        variant_key: '128gb',
        variant_name: '128GB',
        storage_gb: 128,
        min_price: 21990000,
      },
      {
        id: 'id-2',
        variant_key: '256gb',
        variant_name: '256GB',
        storage_gb: 256,
        min_price: 24990000,
      },
    ],
    ...over,
  } as unknown as MasterProduct;
}

const products: MasterProduct[] = [
  row({}),
  row({
    id: 'id-3',
    slug: 'samsung-galaxy-s25-256gb',
    item_slug: 'samsung-galaxy-s25',
    name: 'Samsung Galaxy S25',
    brand: 'Samsung',
    model: 'Galaxy S25',
    min_price: 18990000,
    max_price: 22990000,
    rating_score: null,
    user_rating_weighted: 3.9,
    expert_rating: null,
    expert_criteria_scores: {},
    item_variants: undefined,
  }),
  row({
    id: 'id-4',
    slug: 'macbook-air-m4-16gb',
    item_slug: 'macbook-air-m4',
    name: 'MacBook Air M4',
    brand: 'Apple',
    model: 'MacBook Air M4',
    category_id: 'laptops-id',
    metadata: { category_slug: 'laptops' },
    specifications: { category_slug: 'laptops', display: { size_inch: 13.6 } },
    min_price: 28990000,
    max_price: 31990000,
    thumbnail: null,
    images: [],
  }),
  row({
    id: 'id-6',
    slug: 'bank-savings-pcb-12m',
    item_slug: undefined,
    name: 'PCB savings 12 months',
    brand: 'PCB',
    model: 'Savings 12m',
    category_id: 'bank-savings-id',
    metadata: { category_slug: 'smartphones', currency: 'PCT', wave: 'e2' },
    min_price: 5.5,
    max_price: 6.2,
  }),
  row({
    id: 'id-5',
    slug: 'budget-phone-64gb',
    item_slug: undefined,
    name: 'Budget Phone',
    brand: 'Brand X',
    model: 'Budget',
    min_price: 2990000,
    max_price: 2990000,
    rating_score: null,
    user_rating_weighted: null,
    total_reviews: 0,
    average_rating: 0,
    authentic_review_count: 0,
    expert_rating: null,
    expert_criteria_scores: {},
    item_variants: [],
  }),
];

// The ranked item embeds its source row (`product`); the Deal Finder never
// reads it, so it is the one key allowed to differ.
function ranked(
  rows: readonly MasterProduct[],
  options: Parameters<typeof rankProductsForDealFinder>[1]
) {
  return rankProductsForDealFinder(rows, options).map((item) => {
    const { product: _product, ...rest } = item as unknown as Record<
      string,
      unknown
    >;
    return rest;
  });
}

function createTranslator<K extends string>(
  catalog: Record<string, unknown>
): (key: K, values?: Record<string, string | number>) => string {
  const deals = (catalog.deals ?? {}) as Record<string, string>;
  return (key, values) => {
    let text = deals[key] ?? String(key);
    if (values) {
      for (const [k, v] of Object.entries(values)) {
        text = text.replaceAll(`{${k}}`, String(v));
      }
    }
    return text;
  };
}

function sampleDealRadar(): CrossPlatformDealRadarResponse {
  return {
    generatedAt: '2026-12-15T00:00:00Z',
    categoryFilter: 'all',
    platformFilter: 'all',
    totalClustersAnalyzed: 420,
    totalOffersAnalyzed: 3850,
    totalMerchantsAnalyzed: 22,
    genuineDeals: [
      {
        id: 'deal-iphone-16',
        verdict: 'genuine_all_time_low',
        verdictBadgeVi: 'Giam that duoi trung vi 22 san',
        productSlug: 'apple-iphone-16-128gb',
        itemSlug: 'apple-iphone-16',
        variantKey: '128gb',
        productName: 'Apple iPhone 16',
        displayNames: {
          vi: 'Apple iPhone 16 128GB Chinh Hang',
          en: 'Apple iPhone 16 128GB',
          cs: 'Apple iPhone 16 128 GB',
        },
        brand: 'Apple',
        categorySlug: 'smartphones',
        productHref: '/smartphones/apple-iphone-16?v=128gb',
        imageUrl: 'https://cdn.rate.vn/img/iphone-16.webp',
        platform: 'shopee',
        merchantId: 'merchant-shopee-apple',
        merchantName: 'Apple Flagship Store',
        isOfficialMall: true,
        merchantRiskScore: 4,
        offerUrl: 'https://shopee.vn/apple-iphone-16-128gb-i.123.456',
        currency: 'VND',
        priceCurrent: 21_490_000,
        priceOriginal: 24_990_000,
        marketMedianPrice: 23_990_000,
        marketMinPrice: 21_490_000,
        marketMaxPrice: 25_990_000,
        savingsVsMedianVnd: 2_500_000,
        savingsVsMedianPct: 10.4,
        marketOfferCount: 14,
        claimedDiscountPct: 14,
        fakeMarkupPct: 0,
        jreviewsScore10: 8.6,
        explanationVi: 'Gia thap hon trung vi 22 san hon 2.5 trieu dong.',
      },
      {
        id: 'deal-macbook-air-m4',
        verdict: 'best_market_deal',
        verdictBadgeVi: 'Tot nhat thi truong',
        productSlug: 'macbook-air-m4-16gb',
        itemSlug: 'macbook-air-m4',
        variantKey: null,
        productName: 'MacBook Air M4 16GB',
        displayNames: {
          vi: 'MacBook Air M4 13.6 inch 16GB',
          en: 'MacBook Air M4 13.6-inch 16GB',
          cs: 'MacBook Air M4 13,6" 16 GB',
        },
        brand: 'Apple',
        categorySlug: 'laptops',
        productHref: '/laptops/macbook-air-m4?v=16gb',
        imageUrl: null,
        platform: 'tiki',
        merchantId: 'merchant-tiki-trading',
        merchantName: 'Tiki Trading',
        isOfficialMall: true,
        merchantRiskScore: 8,
        offerUrl: 'https://tiki.vn/macbook-air-m4-p999.html',
        currency: 'VND',
        priceCurrent: 28_490_000,
        priceOriginal: null,
        marketMedianPrice: 30_490_000,
        marketMinPrice: 28_490_000,
        marketMaxPrice: 31_990_000,
        savingsVsMedianVnd: 2_000_000,
        savingsVsMedianPct: 6.6,
        marketOfferCount: 9,
        claimedDiscountPct: 0,
        fakeMarkupPct: 0,
        jreviewsScore10: null,
        explanationVi: 'Giam sau tai Tiki Trading so voi mat bang chung.',
      },
    ],
    fakeSaleTraps: [
      {
        id: 'trap-galaxy-s25',
        verdict: 'inflated_fake_sale',
        verdictBadgeVi: 'Nang gia goc truoc khi giam',
        productSlug: 'samsung-galaxy-s25-256gb',
        itemSlug: 'samsung-galaxy-s25',
        variantKey: '256gb',
        productName: 'Samsung Galaxy S25',
        displayNames: {
          vi: 'Samsung Galaxy S25 256GB (VN)',
          en: 'Samsung Galaxy S25 256GB',
          cs: 'Samsung Galaxy S25 256 GB',
        },
        brand: 'Samsung',
        categorySlug: 'smartphones',
        productHref: '/smartphones/samsung-galaxy-s25?v=256gb',
        imageUrl: 'https://cdn.rate.vn/img/galaxy-s25.webp',
        platform: 'lazada',
        merchantId: 'merchant-laz-unofficial',
        merchantName: 'Mobile Mega Shop',
        isOfficialMall: false,
        merchantRiskScore: 52,
        offerUrl: 'https://lazada.vn/products/galaxy-s25-i888.html',
        currency: 'VND',
        priceCurrent: 20_490_000,
        priceOriginal: 27_990_000,
        marketMedianPrice: 19_990_000,
        marketMinPrice: 18_990_000,
        marketMaxPrice: 22_990_000,
        savingsVsMedianVnd: 0,
        savingsVsMedianPct: 0,
        marketOfferCount: 11,
        claimedDiscountPct: 26.8,
        fakeMarkupPct: 40.0,
        jreviewsScore10: 8.2,
        explanationVi: 'Gia niem yet cao hon trung vi thi truong 40%.',
      },
    ],
    priceSpreadLeaders: [
      {
        id: 'spread-iphone-16',
        productSlug: 'apple-iphone-16-128gb',
        itemSlug: 'apple-iphone-16',
        variantKey: '128gb',
        productName: 'Apple iPhone 16',
        displayNames: {
          vi: 'Apple iPhone 16 128GB Chinh Hang',
          en: 'Apple iPhone 16 128GB',
          cs: 'Apple iPhone 16 128 GB',
        },
        brand: 'Apple',
        categorySlug: 'smartphones',
        productHref: '/smartphones/apple-iphone-16?v=128gb',
        imageUrl: 'https://cdn.rate.vn/img/iphone-16.webp',
        currency: 'VND',
        platformCount: 6,
        offerCount: 14,
        minPrice: 21_490_000,
        maxPrice: 25_990_000,
        medianPrice: 23_990_000,
        spreadVnd: 4_500_000,
        spreadPct: 20.9,
        cheapestPlatform: 'shopee',
        cheapestMerchantName: 'Apple Flagship Store',
        cheapestOfferUrl: 'https://shopee.vn/apple-iphone-16-128gb-i.123.456',
        priciestPlatform: 'fptshop',
        priciestMerchantName: 'FPT Shop',
        explanationVi:
          'Chenh lech gia giua Shopee va FPT Shop len toi 4.5 trieu.',
      },
    ],
  };
}

function main() {
  const slim = products.map(withDealRow);
  assert.ok(
    JSON.stringify(slim).length < JSON.stringify(products).length / 1.5,
    'slim rows are a fraction of the full ones'
  );
  assert.doesNotMatch(
    JSON.stringify(slim),
    /a long description|not read by any score|summary summary/,
    'description, notes and the review summary stay out'
  );

  // DOS/Rate#4017: verify ultra-slim withDealRow strips unused fields while
  // preserving model_key, valid thumbnails / fallback image, authentic counts,
  // non-empty criteria stores, non-retail entity_type, and metadata currency.
  const droppedDealRowFields = [
    'key_specs',
    'colors',
    'item_variants',
    'item_id',
    'ram_gb',
    'storage_gb',
    'screen_size_inch',
    'battery_mah',
    'has_5g',
    'variant_name',
    'spec_provenance',
    'created_at',
    'updated_at',
    'description',
    'expert_review_summary',
    'status',
    'rating_weight_sum',
    'expert_source_count',
    'sort_order',
    'variant_key',
  ] as const;
  for (const s of slim) {
    const rec = s as unknown as Record<string, unknown>;
    for (const key of droppedDealRowFields) {
      assert.equal(
        Object.prototype.hasOwnProperty.call(rec, key),
        false,
        `withDealRow must drop unused field "${key}"`
      );
    }
    assert.equal(
      typeof rec.model_key,
      'string',
      'withDealRow must preserve model_key for perf budget row counter'
    );
    assert.deepEqual(
      Object.keys((rec.specifications ?? {}) as Record<string, unknown>).filter(
        (k) => k !== 'category_slug'
      ),
      [],
      'withDealRow specifications must keep only category_slug'
    );
  }

  // Thumbnail & images dedupe: valid thumbnail drops redundant images;
  // invalid/missing thumbnail keeps only the first usable image URL.
  const validThumbSlim = withDealRow(
    row({
      thumbnail: 'https://cdn.rate.vn/img/thumb.webp',
      images: [
        'https://cdn.rate.vn/img/thumb.webp',
        'https://cdn.rate.vn/img/second.webp',
      ],
    })
  );
  assert.equal(validThumbSlim.thumbnail, 'https://cdn.rate.vn/img/thumb.webp');
  assert.deepEqual(validThumbSlim.images, []);

  const fallbackImgSlim = withDealRow(
    row({
      thumbnail: null,
      images: [
        '[object Object]',
        'https://cdn.rate.vn/img/first-usable.webp',
        'https://cdn.rate.vn/img/second-usable.webp',
      ],
    })
  );
  assert.equal(fallbackImgSlim.thumbnail, null);
  assert.deepEqual(fallbackImgSlim.images, [
    'https://cdn.rate.vn/img/first-usable.webp',
  ]);

  // Empty criteria stores are omitted; non-empty ones are preserved.
  const firstSlim = slim[0] as unknown as Record<string, unknown>;
  assert.deepEqual(firstSlim.expert_criteria_scores, {
    camera: 9,
    battery: 8,
    performance: 9,
  });
  assert.deepEqual(firstSlim.criteria_scores, { value: 4 });
  const emptyCriteriaSlim = slim.find(
    (p) => p.slug === 'samsung-galaxy-s25-256gb'
  ) as unknown as Record<string, unknown>;
  assert.equal(
    Object.prototype.hasOwnProperty.call(
      emptyCriteriaSlim,
      'expert_criteria_scores'
    ),
    false,
    'empty expert_criteria_scores should be omitted'
  );

  // authentic_review_count=0 must be preserved (DOS/Rate#3518), while
  // non-retail entity_type ('place') stays and default 'product' is omitted.
  const zeroAuthentic = slim.find((p) => p.slug === 'budget-phone-64gb');
  assert.equal(zeroAuthentic?.authentic_review_count, 0);
  assert.equal(
    Object.prototype.hasOwnProperty.call(firstSlim, 'entity_type'),
    false,
    'default product entity_type should be omitted'
  );
  const placeSlim = withDealRow(row({ entity_type: 'place' }));
  assert.equal(placeSlim.entity_type, 'place');

  // Direct scoreDealRow parity for every fixture row (ignoring raw `product`).
  for (let i = 0; i < products.length; i += 1) {
    const { product: _a, ...slimScore } = scoreDealRow(
      slim[i]!
    ) as unknown as Record<string, unknown>;
    const { product: _b, ...fullScore } = scoreDealRow(
      products[i]!
    ) as unknown as Record<string, unknown>;
    assert.deepEqual(
      slimScore,
      fullScore,
      `scoreDealRow parity for ${products[i]!.slug}`
    );
  }

  const pct = slim.find((p) => p.slug === 'bank-savings-pcb-12m');
  assert.equal(
    (pct?.metadata as { currency?: string } | undefined)?.currency,
    'PCT',
    'the metadata currency survives'
  );
  assert.ok(
    rankProductsForDealFinder(slim, {
      categoryFilter: 'all',
      persona: 'default',
      maxBudgetVnd: 1e12,
      searchQuery: '',
    }).some((d) => d.slug === 'bank-savings-pcb-12m' && d.currency === 'PCT'),
    'a PCT row ranks as PCT'
  );

  // 1. Ranking and personas: every persona, category and filter.
  const personas = [
    'default',
    'value_hunter',
    'photography',
    'gaming',
    'endurance',
  ] as const;
  for (const categoryFilter of ['all', 'smartphones', 'laptops'] as const) {
    assert.deepEqual(
      availableDealPersonas(slim, categoryFilter),
      availableDealPersonas(products, categoryFilter),
      `${categoryFilter}: personas`
    );
    for (const persona of personas) {
      for (const [maxBudgetVnd, searchQuery] of [
        [1e12, ''],
        [20_000_000, ''],
        [1e12, 'iphone'],
      ] as const) {
        const options = { categoryFilter, persona, maxBudgetVnd, searchQuery };
        const a = ranked(slim, options);
        const b = ranked(products, options);
        assert.deepEqual(
          a,
          b,
          `${categoryFilter} ${persona} ${maxBudgetVnd} "${searchQuery}"`
        );
      }
    }
  }
  assert.ok(
    ranked(products, {
      categoryFilter: 'all',
      persona: 'default',
      maxBudgetVnd: 1e12,
      searchQuery: '',
    }).length >= 3,
    'the fixture ranks several products'
  );

  // 2. slimDealRadarForDealsPage: null/hostile safety, stripped fields, locale
  // pre-resolution, variantKey: null preservation, SSR/Workspace render parity,
  // radar indexing, store filtering, and MD/CSV/JSON export parity across
  // vi/en/cs (DOS/Rate#4017).
  assert.equal(slimDealRadarForDealsPage(null, 'vi'), null);
  assert.equal(slimDealRadarForDealsPage(undefined, 'en'), null);
  assert.equal(
    slimDealRadarForDealsPage(
      new Date() as unknown as CrossPlatformDealRadarResponse,
      'vi'
    ),
    null,
    'non-plain objects (Date) return null'
  );
  const throwingGetterProduct = Object.defineProperty(
    { ...row({}) },
    'criteria_scores',
    {
      enumerable: true,
      get() {
        throw new Error('boom');
      },
    }
  ) as MasterProduct;
  assert.equal(
    withDealRow(throwingGetterProduct).slug,
    'apple-iphone-16-128gb',
    'withDealRow survives throwing getters'
  );

  const fullRadar = sampleDealRadar();
  const droppedTopRadarKeys = [
    'generatedAt',
    'categoryFilter',
    'platformFilter',
    'totalMerchantsAnalyzed',
  ] as const;
  const droppedDealRadarItemKeys = [
    'displayNames',
    'explanationVi',
    'offerUrl',
    'merchantId',
    'verdictBadgeVi',
    'marketMinPrice',
    'marketMaxPrice',
    'merchantRiskScore',
    'marketOfferCount',
  ] as const;
  const droppedSpreadRadarKeys = [
    'displayNames',
    'explanationVi',
    'cheapestOfferUrl',
    'platformCount',
    'offerCount',
  ] as const;

  for (const [locale, catalog] of [
    ['vi', viMessages],
    ['en', enMessages],
    ['cs', csMessages],
  ] as const) {
    const slimRadar = slimDealRadarForDealsPage(fullRadar, locale);
    if (!slimRadar) {
      throw new Error(`${locale}: slimDealRadarForDealsPage returned null`);
    }

    assert.ok(
      JSON.stringify(slimRadar).length < JSON.stringify(fullRadar).length * 0.7,
      `${locale}: slim radar shrinks serialized payload`
    );

    const slimRadarRec = slimRadar as unknown as Record<string, unknown>;
    for (const key of droppedTopRadarKeys) {
      assert.equal(
        Object.prototype.hasOwnProperty.call(slimRadarRec, key),
        false,
        `${locale}: radar drops top-level "${key}"`
      );
    }

    for (let i = 0; i < fullRadar.genuineDeals.length; i += 1) {
      const fullItem: CrossPlatformDealRadarItem = fullRadar.genuineDeals[i]!;
      const slimItem: CrossPlatformDealRadarItem = slimRadar.genuineDeals[i]!;
      assert.equal(
        slimItem.productName,
        localizedDealProductName(fullItem, locale),
        `${locale}: genuineDeal[${i}] productName pre-resolved`
      );
      assert.equal(
        resolveRadarProductHref(slimItem),
        resolveRadarProductHref(fullItem),
        `${locale}: genuineDeal[${i}] resolveRadarProductHref parity`
      );
      const rec = slimItem as unknown as Record<string, unknown>;
      for (const key of droppedDealRadarItemKeys) {
        assert.equal(
          Object.prototype.hasOwnProperty.call(rec, key),
          false,
          `${locale}: genuineDeal drops "${key}"`
        );
      }
    }
    // Explicitly verify sizeless variantKey: null stays null and strips ?v=...
    const sizelessFull: CrossPlatformDealRadarItem = fullRadar.genuineDeals[1]!;
    const sizelessSlim: CrossPlatformDealRadarItem = slimRadar.genuineDeals[1]!;
    assert.equal(
      sizelessSlim.variantKey,
      null,
      `${locale}: sizeless variantKey stays null (not coerced to undefined)`
    );
    assert.equal(
      resolveRadarProductHref(sizelessSlim),
      '/laptops/macbook-air-m4',
      `${locale}: sizeless variantKey: null strips ?v=... from productHref`
    );
    assert.equal(
      resolveRadarProductHref(sizelessSlim),
      resolveRadarProductHref(sizelessFull),
      `${locale}: sizeless href parity`
    );

    for (let i = 0; i < fullRadar.fakeSaleTraps.length; i += 1) {
      const fullItem: CrossPlatformDealRadarItem = fullRadar.fakeSaleTraps[i]!;
      const slimItem: CrossPlatformDealRadarItem = slimRadar.fakeSaleTraps[i]!;
      assert.equal(
        slimItem.productName,
        localizedDealProductName(fullItem, locale),
        `${locale}: fakeSaleTrap[${i}] productName pre-resolved`
      );
      assert.equal(
        resolveRadarProductHref(slimItem),
        resolveRadarProductHref(fullItem),
        `${locale}: fakeSaleTrap[${i}] resolveRadarProductHref parity`
      );
      const rec = slimItem as unknown as Record<string, unknown>;
      for (const key of droppedDealRadarItemKeys) {
        assert.equal(
          Object.prototype.hasOwnProperty.call(rec, key),
          false,
          `${locale}: fakeSaleTrap drops "${key}"`
        );
      }
    }

    for (let i = 0; i < fullRadar.priceSpreadLeaders.length; i += 1) {
      const fullItem: CrossPlatformPriceSpreadItem =
        fullRadar.priceSpreadLeaders[i]!;
      const slimItem: CrossPlatformPriceSpreadItem =
        slimRadar.priceSpreadLeaders[i]!;
      assert.equal(
        slimItem.productName,
        localizedDealProductName(fullItem, locale),
        `${locale}: priceSpreadLeader[${i}] productName pre-resolved`
      );
      assert.equal(
        slimItem.medianPrice,
        fullItem.medianPrice,
        `${locale}: priceSpreadLeader keeps medianPrice for CSV parity`
      );
      assert.equal(
        resolveRadarProductHref(slimItem),
        resolveRadarProductHref(fullItem),
        `${locale}: priceSpreadLeader[${i}] resolveRadarProductHref parity`
      );
      const rec = slimItem as unknown as Record<string, unknown>;
      for (const key of droppedSpreadRadarKeys) {
        assert.equal(
          Object.prototype.hasOwnProperty.call(rec, key),
          false,
          `${locale}: priceSpreadLeader drops "${key}"`
        );
      }
    }

    // 2a. Render parity for both DealFinderWorkspace and DealFinderSsrFacade
    // with populated dealRadar across vi, en, and cs.
    const messages = pickClientMessages(
      catalog as unknown as Record<string, unknown>,
      'deals'
    );
    const renderWorkspace = (
      rows: MasterProduct[],
      radar: CrossPlatformDealRadarResponse | null
    ) =>
      renderToStaticMarkup(
        React.createElement(
          IntlProvider,
          { locale, messages, timeZone: 'Asia/Ho_Chi_Minh' },
          React.createElement(DealFinderWorkspace, {
            products: rows,
            dealRadar: radar,
          })
        )
      );
    const renderFacade = (
      rows: MasterProduct[],
      radar: CrossPlatformDealRadarResponse | null
    ) =>
      renderToStaticMarkup(
        React.createElement(
          IntlProvider,
          { locale, messages, timeZone: 'Asia/Ho_Chi_Minh' },
          React.createElement(DealFinderSsrFacade, {
            products: rows,
            dealRadar: radar,
          })
        )
      );

    assert.equal(
      renderWorkspace(slim, null),
      renderWorkspace(products, null),
      `${locale}: DealFinderWorkspace markup parity (null radar)`
    );
    assert.equal(
      renderWorkspace(slim, slimRadar),
      renderWorkspace(products, fullRadar),
      `${locale}: DealFinderWorkspace markup parity (with radar)`
    );
    assert.equal(
      renderFacade(slim, slimRadar),
      renderFacade(products, fullRadar),
      `${locale}: DealFinderSsrFacade markup parity (with radar)`
    );

    // 2b. Radar index and store filter parity.
    const slimSafeRadar = sanitizeDealRadarPayload(slimRadar);
    const fullSafeRadar = sanitizeDealRadarPayload(fullRadar);
    assert.ok(slimSafeRadar && fullSafeRadar);

    const slimIndex = buildRadarIndex(slimRadar);
    const fullIndex = buildRadarIndex(fullRadar);
    for (const p of products) {
      const slimSig = getRadarSignal(slimIndex, p.slug);
      const fullSig = getRadarSignal(fullIndex, p.slug);
      assert.equal(
        slimSig.verdict,
        fullSig.verdict,
        `${locale}: verdict ${p.slug}`
      );
      assert.equal(
        slimSig.savingsPct,
        fullSig.savingsPct,
        `${locale}: savingsPct ${p.slug}`
      );
      assert.equal(
        slimSig.fakeMarkupPct,
        fullSig.fakeMarkupPct,
        `${locale}: fakeMarkupPct ${p.slug}`
      );
      assert.equal(
        slimSig.spreadPct,
        fullSig.spreadPct,
        `${locale}: spreadPct ${p.slug}`
      );
      assert.equal(
        slimSig.currency,
        fullSig.currency,
        `${locale}: currency ${p.slug}`
      );
      assert.deepEqual(
        radarCsvCells(slimSig),
        radarCsvCells(fullSig),
        `${locale}: radarCsvCells ${p.slug}`
      );
      assert.deepEqual(
        radarExportFields(slimSig),
        radarExportFields(fullSig),
        `${locale}: radarExportFields ${p.slug}`
      );
      assert.equal(
        radarMarkdownCell(slimSig, locale),
        radarMarkdownCell(fullSig, locale),
        `${locale}: radarMarkdownCell ${p.slug}`
      );
    }
    assert.deepEqual(
      countSeasonalSaleCampaignDeals(products, (slug) =>
        getRadarSignal(slimIndex, slug)
      ),
      countSeasonalSaleCampaignDeals(products, (slug) =>
        getRadarSignal(fullIndex, slug)
      ),
      `${locale}: countSeasonalSaleCampaignDeals parity`
    );
    assert.deepEqual(
      summarizeRadarStores(
        slimSafeRadar.genuineDeals,
        slimSafeRadar.fakeSaleTraps,
        slimSafeRadar.priceSpreadLeaders
      ),
      summarizeRadarStores(
        fullSafeRadar.genuineDeals,
        fullSafeRadar.fakeSaleTraps,
        fullSafeRadar.priceSpreadLeaders
      ),
      `${locale}: summarizeRadarStores parity`
    );
    assert.equal(
      filterRadarItemsByStore(slimSafeRadar.genuineDeals, 'shopee').length,
      filterRadarItemsByStore(fullSafeRadar.genuineDeals, 'shopee').length,
      `${locale}: filterRadarItemsByStore parity`
    );
    assert.equal(
      filterRadarSpreadsByStore(slimSafeRadar.priceSpreadLeaders, 'shopee')
        .length,
      filterRadarSpreadsByStore(fullSafeRadar.priceSpreadLeaders, 'shopee')
        .length,
      `${locale}: filterRadarSpreadsByStore parity`
    );

    // 2c. Export parity: Deal Radar Markdown, Deal Radar CSV, Ranked Deals
    // Markdown, Ranked Deals CSV, and Ranked Deals JSON.
    const tRadar = createTranslator<RadarMarkdownTranslateKey>(
      catalog as unknown as Record<string, unknown>
    );
    const slimRadarMd = buildDealRadarMarkdown({
      t: tRadar,
      locale,
      categoryLabel: 'All',
      totalClustersAnalyzed: slimSafeRadar.totalClustersAnalyzed,
      totalOffersAnalyzed: slimSafeRadar.totalOffersAnalyzed,
      genuineDeals: slimSafeRadar.genuineDeals,
      fakeSaleTraps: slimSafeRadar.fakeSaleTraps,
      priceSpreadLeaders: slimSafeRadar.priceSpreadLeaders,
    });
    const fullRadarMd = buildDealRadarMarkdown({
      t: tRadar,
      locale,
      categoryLabel: 'All',
      totalClustersAnalyzed: fullSafeRadar.totalClustersAnalyzed,
      totalOffersAnalyzed: fullSafeRadar.totalOffersAnalyzed,
      genuineDeals: fullSafeRadar.genuineDeals,
      fakeSaleTraps: fullSafeRadar.fakeSaleTraps,
      priceSpreadLeaders: fullSafeRadar.priceSpreadLeaders,
    });
    assert.equal(slimRadarMd, fullRadarMd, `${locale}: radar Markdown parity`);
    assert.ok(
      slimRadarMd.includes(
        localizedDealProductName(fullRadar.genuineDeals[0]!, locale)
      ),
      `${locale}: radar Markdown uses localized productName`
    );

    assert.deepEqual(
      buildDealRadarCsvRows(
        slimSafeRadar.genuineDeals,
        slimSafeRadar.fakeSaleTraps,
        slimSafeRadar.priceSpreadLeaders,
        locale
      ),
      buildDealRadarCsvRows(
        fullSafeRadar.genuineDeals,
        fullSafeRadar.fakeSaleTraps,
        fullSafeRadar.priceSpreadLeaders,
        locale
      ),
      `${locale}: radar CSV rows parity (including price spread medianPrice)`
    );

    const tDeals = createTranslator<DealsMarkdownTranslateKey>(
      catalog as unknown as Record<string, unknown>
    );
    const slimRanked = rankProductsForDealFinder(slim, {
      categoryFilter: 'all',
      persona: 'default',
      maxBudgetVnd: 1e12,
      searchQuery: '',
    });
    const fullRanked = rankProductsForDealFinder(products, {
      categoryFilter: 'all',
      persona: 'default',
      maxBudgetVnd: 1e12,
      searchQuery: '',
    });
    assert.equal(
      buildDealsMarkdown({
        t: tDeals,
        locale,
        persona: 'default',
        personaLabel: 'Overall',
        maxBudgetVnd: 1e12,
        url: 'https://rate.vn/deals',
        rankedDeals: slimRanked,
        radarIndex: slimIndex,
      }),
      buildDealsMarkdown({
        t: tDeals,
        locale,
        persona: 'default',
        personaLabel: 'Overall',
        maxBudgetVnd: 1e12,
        url: 'https://rate.vn/deals',
        rankedDeals: fullRanked,
        radarIndex: fullIndex,
      }),
      `${locale}: ranked deals Markdown parity`
    );

    assert.deepEqual(
      slimRanked.map((d) =>
        buildDealCsvRow(
          d,
          'default',
          'https://rate.vn',
          getRadarSignal(slimIndex, d.slug)
        )
      ),
      fullRanked.map((d) =>
        buildDealCsvRow(
          d,
          'default',
          'https://rate.vn',
          getRadarSignal(fullIndex, d.slug)
        )
      ),
      `${locale}: ranked deals CSV parity`
    );

    assert.deepEqual(
      slimRanked.map((d) =>
        buildDealJsonItem(d, getRadarSignal(slimIndex, d.slug))
      ),
      fullRanked.map((d) =>
        buildDealJsonItem(d, getRadarSignal(fullIndex, d.slug))
      ),
      `${locale}: ranked deals JSON parity`
    );

    // Sanitized radar payload serializes cleanly for Deal Radar JSON downloads.
    const parsedRadarJson = JSON.parse(JSON.stringify(slimSafeRadar)) as {
      totalClustersAnalyzed: number;
      totalOffersAnalyzed: number;
      genuineDeals: Array<Record<string, unknown>>;
      fakeSaleTraps: Array<Record<string, unknown>>;
      priceSpreadLeaders: Array<Record<string, unknown>>;
    };
    assert.equal(
      parsedRadarJson.totalClustersAnalyzed,
      fullSafeRadar.totalClustersAnalyzed
    );
    assert.equal(
      parsedRadarJson.totalOffersAnalyzed,
      fullSafeRadar.totalOffersAnalyzed
    );
    assert.equal(
      parsedRadarJson.genuineDeals.length,
      fullSafeRadar.genuineDeals.length
    );
    assert.equal(
      parsedRadarJson.fakeSaleTraps.length,
      fullSafeRadar.fakeSaleTraps.length
    );
    assert.equal(
      parsedRadarJson.priceSpreadLeaders.length,
      fullSafeRadar.priceSpreadLeaders.length
    );
  }

  // 3. The pages' secondary links prefetch on intent: a breadcrumb Home link
  // prefetched the whole home page (35 KB, twice) on load, and the deals
  // Leaderboard button the leaderboard (37 KB, twice).
  const here = path.dirname(fileURLToPath(import.meta.url));
  const page = (rel: string) =>
    readFileSync(path.join(here, '../../../app/[locale]', rel), 'utf8');
  for (const rel of [
    'leaderboard/page.tsx',
    'merchants/page.tsx',
    'merchants/[id]/page.tsx',
    'compare/page.tsx',
    'smartphones/[slug]/page.tsx',
  ]) {
    const src = page(rel);
    const start = src.indexOf('data-testid="breadcrumb"');
    assert.ok(start > 0, `${rel}: has a breadcrumb`);
    const crumb = src.slice(start, src.indexOf('</nav>', start));
    assert.doesNotMatch(
      crumb,
      /<Link[\s>]/,
      `${rel}: breadcrumb is intent-prefetched`
    );
    assert.match(crumb, /<IntentLink[\s>]/, `${rel}: breadcrumb IntentLink`);
  }
  const dealsPageSrc = page('deals/page.tsx');
  assert.match(
    dealsPageSrc,
    /<IntentLink href="\/leaderboard">/,
    'deals page: Leaderboard button prefetches on intent'
  );
  assert.match(
    dealsPageSrc,
    /slimDealRadarForDealsPage\(dealRadar,\s*lang\)/,
    'deals page: trims dealRadar with slimDealRadarForDealsPage'
  );

  console.warn(
    '✅ deals slim rows suite passed (DOS/Rate#3158, DOS/Rate#4017)'
  );
}

main();
