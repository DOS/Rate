import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import type { MasterProduct } from '@repo/shared-data';
import {
  buildRadarIndex,
  getRadarSignal,
  type CrossPlatformDealRadarResponse,
} from '@/lib/deal-radar-client';
import { slimDealRadarForDealsPage, withDealRow } from '@/lib/hero-products';
import {
  slimDealsProductForClient,
  slimDealsRadarForClient,
} from '../deals-client-payload';
import {
  countSeasonalSaleCampaignDeals,
  matchesSeasonalSaleFilter,
  rankProductsForDealFinder,
  resolveRadarProductHref,
  sanitizeDealRadarPayload,
  scoreDealRow,
  type PersonaKey,
} from '../deals-scoring';

const here = path.dirname(fileURLToPath(import.meta.url));
const webSrcDir = path.resolve(here, '..', '..', '..');

function makeBloatedProduct(over: Record<string, unknown> = {}): MasterProduct {
  return {
    id: 'c402b2ba-80ca-48a8-bcfd-def45f608671',
    category_id: '8c91afbd-16d6-48f1-9ef1-3c211b61ca24',
    brand: 'Apple',
    model: 'iPhone 16 Pro',
    variant_name: '256GB',
    model_key: 'apple:iphone-16-pro:256gb',
    name: 'Apple iPhone 16 Pro 256GB',
    slug: 'apple-iphone-16-pro-256gb',
    item_slug: 'apple-iphone-16-pro',
    description: 'Long marketing description text. '.repeat(30),
    specifications: {
      category_slug: 'smartphones',
      camera: { main_mp: 48, ultra_wide_mp: 48, tele_mp: 12 },
      display: { size_inch: 6.3, refresh_hz: 120, panel: 'LTPO OLED' },
      battery: { capacity_mah: 3582, charging_w: 25 },
      notes: { summary: 'Verbose spec sheet blob. '.repeat(40) },
    },
    key_specs: {
      chip: 'Apple A18 Pro',
      screen: '6.3 inch OLED 120Hz',
      camera: '48MP Triple',
      battery: '3582 mAh',
      price_spread_audit: { checked_at: '2026-12-20', notes: 'x'.repeat(300) },
    },
    images: [
      'https://cdn.rate.vn/phones/iphone-16-pro-1.webp',
      'https://cdn.rate.vn/phones/iphone-16-pro-2.webp',
      'https://cdn.rate.vn/phones/iphone-16-pro-3.webp',
    ],
    thumbnail: 'https://cdn.rate.vn/phones/iphone-16-pro-1.webp',
    colors: ['Black Titanium', 'White Titanium', 'Desert Titanium'],
    min_price: 26_990_000,
    max_price: 29_990_000,
    merchant_count: 12,
    total_reviews: 420,
    average_rating: 4.82,
    rating_score: 4.74,
    user_rating_weighted: 4.68,
    authentic_review_count: 145,
    expert_rating: 9.1,
    expert_score_origin: 'external_expert',
    expert_review_summary: 'Detailed expert review summary. '.repeat(25),
    expert_criteria_scores: { camera: 9.4, battery: 8.6, performance: 9.5 },
    criteria_scores: { value: { score: 4.2, writers: 9 } },
    spec_provenance: { camera: 'gsmarena', display: 'notebookcheck' },
    metadata: {
      category_slug: 'smartphones',
      wave: 'e2',
      import_batch: '2026-12-20',
      extra_blob: 'metadata-bloat-'.repeat(40),
    },
    created_at: '2026-01-01T00:00:00Z',
    updated_at: '2026-12-20T00:00:00Z',
    entity_type: 'product',
    item_variants: [
      {
        id: 'v1',
        variant_key: '256gb',
        storage_gb: 256,
        min_price: 26_990_000,
      },
      {
        id: 'v2',
        variant_key: '512gb',
        storage_gb: 512,
        min_price: 32_990_000,
      },
    ],
    ...over,
  } as unknown as MasterProduct;
}

function makeSampleRadar(): CrossPlatformDealRadarResponse {
  return {
    generatedAt: '2026-12-22T00:00:00Z',
    categoryFilter: 'all',
    platformFilter: 'all',
    totalClustersAnalyzed: 420,
    totalOffersAnalyzed: 3850,
    totalMerchantsAnalyzed: 22,
    genuineDeals: [
      {
        id: 'deal-iphone-16-pro-256gb-cellphones',
        verdict: 'genuine_all_time_low',
        verdictBadgeVi: 'Giá đáy lịch sử',
        productSlug: 'apple-iphone-16-pro-256gb',
        itemSlug: 'apple-iphone-16-pro',
        variantKey: null,
        productName: 'Apple iPhone 16 Pro 256GB',
        displayNames: {
          vi: 'iPhone 16 Pro 256GB Chính hãng VN/A',
          en: 'Apple iPhone 16 Pro 256GB',
        },
        brand: 'Apple',
        categorySlug: 'smartphones',
        productHref: '/smartphones/apple-iphone-16-pro',
        imageUrl: 'https://cdn.rate.vn/phones/iphone-16-pro-1.webp',
        platform: 'cellphones',
        merchantId: 'm-cellphones',
        merchantName: 'CellphoneS',
        isOfficialMall: true,
        merchantRiskScore: 5,
        offerUrl: 'https://cellphones.com.vn/iphone-16-pro-256gb.html',
        currency: 'VND',
        priceCurrent: 26_990_000,
        priceOriginal: null,
        marketMedianPrice: 29_990_000,
        marketMinPrice: 26_990_000,
        marketMaxPrice: 31_490_000,
        savingsVsMedianVnd: 3_000_000,
        savingsVsMedianPct: 10,
        marketOfferCount: 12,
        claimedDiscountPct: 0,
        fakeMarkupPct: 0,
        jreviewsScore10: 9.1,
        explanationVi: 'Giảm thật 10% so với trung vị thị trường 30 ngày.',
      },
      {
        id: 'deal-watch-ultra-variant',
        verdict: 'best_market_deal',
        verdictBadgeVi: 'Giá tốt nhất',
        productSlug: 'samsung-galaxy-watch-ultra',
        itemSlug: 'samsung-galaxy-watch-ultra',
        variantKey: '47mm-lte',
        productName: 'Samsung Galaxy Watch Ultra',
        brand: 'Samsung',
        categorySlug: 'smartwatches',
        productHref: '/smartwatches/samsung-galaxy-watch-ultra?v=47mm-lte',
        imageUrl: null,
        platform: 'viettelstore',
        merchantId: 'm-viettel',
        merchantName: 'Viettel Store',
        isOfficialMall: false,
        merchantRiskScore: 10,
        offerUrl: 'https://viettelstore.vn/watch-ultra',
        currency: 'VND',
        priceCurrent: 7_990_000,
        priceOriginal: 9_990_000,
        marketMedianPrice: 11_490_000,
        marketMinPrice: 7_990_000,
        marketMaxPrice: 12_990_000,
        savingsVsMedianVnd: 3_500_000,
        savingsVsMedianPct: 30,
        marketOfferCount: 8,
        claimedDiscountPct: 20,
        fakeMarkupPct: 0,
        jreviewsScore10: null,
        explanationVi: 'Thấp hơn 30% so với mặt bằng chung.',
      },
    ],
    fakeSaleTraps: [
      {
        id: 'trap-earbuds-pro-shopee',
        verdict: 'inflated_fake_sale',
        verdictBadgeVi: 'Cảnh báo giá ảo',
        productSlug: 'airpods-pro-2',
        itemSlug: 'airpods-pro-2',
        variantKey: null,
        productName: 'AirPods Pro 2',
        brand: 'Apple',
        categorySlug: 'earbuds',
        productHref: '/earbuds/airpods-pro-2',
        imageUrl: 'https://cdn.rate.vn/earbuds/airpods-pro-2.webp',
        platform: 'shopee',
        merchantId: 'm-shopee-1',
        merchantName: 'Shop ABC',
        isOfficialMall: false,
        merchantRiskScore: 68,
        offerUrl: 'https://shopee.vn/airpods-pro-2',
        currency: 'VND',
        priceCurrent: 5_990_000,
        priceOriginal: 7_990_000,
        marketMedianPrice: 5_490_000,
        marketMinPrice: 5_290_000,
        marketMaxPrice: 6_290_000,
        savingsVsMedianVnd: 0,
        savingsVsMedianPct: 0,
        marketOfferCount: 15,
        claimedDiscountPct: 25,
        fakeMarkupPct: 45.5,
        jreviewsScore10: null,
        explanationVi: 'Giá niêm yết bị đẩy cao hơn 45.5% trước khi giảm.',
      },
    ],
    priceSpreadLeaders: [
      {
        id: 'spread-iphone-16-pro-256gb',
        productSlug: 'apple-iphone-16-pro-256gb',
        itemSlug: 'apple-iphone-16-pro',
        variantKey: null,
        productName: 'Apple iPhone 16 Pro 256GB',
        brand: 'Apple',
        categorySlug: 'smartphones',
        productHref: '/smartphones/apple-iphone-16-pro',
        imageUrl: 'https://cdn.rate.vn/phones/iphone-16-pro-1.webp',
        currency: 'VND',
        platformCount: 6,
        offerCount: 12,
        minPrice: 26_990_000,
        maxPrice: 31_490_000,
        medianPrice: 29_990_000,
        spreadVnd: 4_500_000,
        spreadPct: 16.7,
        cheapestPlatform: 'cellphones',
        cheapestMerchantName: 'CellphoneS',
        cheapestOfferUrl: 'https://cellphones.com.vn/iphone-16-pro-256gb.html',
        priciestPlatform: 'fptshop',
        priciestMerchantName: 'FPT Shop',
        explanationVi: 'Chênh lệch 4.5 triệu giữa các đại lý.',
      },
    ],
  };
}

function stripScoringNonClientFields(
  scored: ReturnType<typeof scoreDealRow>
): Record<string, unknown> {
  const { product: _product, model: _model, ...rest } = scored;
  return rest;
}

describe('/deals RSC client payload slimming (DOS/Rate#4597)', () => {
  test('slimDealsProductForClient strips unused heavy and redundant fields while keeping model_key', () => {
    const raw = makeBloatedProduct();
    const slim = slimDealsProductForClient(
      withDealRow(raw)
    ) as unknown as Record<string, unknown>;

    const disallowedFields = [
      'id',
      'category_id',
      'model',
      'description',
      'specifications',
      'key_specs',
      'images',
      'colors',
      'item_variants',
      'spec_provenance',
      'expert_review_summary',
      'created_at',
      'updated_at',
      'variant_name',
      'user_rating_weighted',
      'average_rating',
      'total_reviews',
      'entity_type',
    ] as const;

    for (const key of disallowedFields) {
      assert.equal(
        Object.prototype.hasOwnProperty.call(slim, key),
        false,
        `slimDealsProductForClient must omit "${key}"`
      );
    }

    assert.equal(slim.model_key, 'apple:iphone-16-pro:256gb');
    assert.equal(slim.slug, 'apple-iphone-16-pro-256gb');
    assert.equal(slim.item_slug, 'apple-iphone-16-pro');
    assert.equal(slim.name, 'Apple iPhone 16 Pro 256GB');
    assert.equal(slim.brand, 'Apple');
    assert.equal(slim.min_price, 26_990_000);
    assert.equal(slim.max_price, 29_990_000);
    assert.equal(slim.rating_score, 4.74);
    assert.equal(slim.authentic_review_count, 145);
    assert.equal(slim.expert_rating, 9.1);
    assert.equal(slim.expert_score_origin, 'external_expert');
    assert.deepEqual(slim.metadata, { category_slug: 'smartphones' });
  });

  test('slimDealsProductForClient preserves exact scoring and ranking parity across all edge cases', () => {
    const samples: MasterProduct[] = [
      makeBloatedProduct(),
      // Equal min_price and max_price, item_slug === slug
      makeBloatedProduct({
        slug: 'galaxy-s25-256gb',
        item_slug: 'galaxy-s25-256gb',
        model_key: 'samsung:galaxy-s25:256gb',
        name: 'Samsung Galaxy S25 256GB',
        brand: 'Samsung',
        min_price: 19_990_000,
        max_price: 19_990_000,
        rating_score: null,
        user_rating_weighted: 4.35,
        expert_rating: null,
        expert_score_origin: 'external_expert',
        expert_criteria_scores: {},
        criteria_scores: {},
      }),
      // Fallback to average_rating when rating_score and user_rating_weighted are absent
      makeBloatedProduct({
        slug: 'pixel-9-pro-128gb',
        item_slug: 'pixel-9-pro',
        model_key: 'google:pixel-9-pro:128gb',
        name: 'Google Pixel 9 Pro',
        brand: 'Google',
        rating_score: null,
        user_rating_weighted: null,
        average_rating: 4.6,
        total_reviews: 45,
        authentic_review_count: 12,
        thumbnail: null,
        images: [
          'https://cdn.rate.vn/phones/pixel-9-pro.webp',
          'https://cdn.rate.vn/phones/pixel-9-pro-2.webp',
        ],
      }),
      // Unfiltered marketplace-only listing (authentic_review_count === 0 must stay unrated)
      makeBloatedProduct({
        slug: 'unfiltered-phone-64gb',
        item_slug: undefined,
        model_key: 'acme:unfiltered:64gb',
        name: 'Unfiltered Listing',
        brand: 'Acme',
        rating_score: null,
        user_rating_weighted: null,
        average_rating: 5.0,
        total_reviews: 34,
        authentic_review_count: 0,
        expert_rating: null,
        expert_criteria_scores: {},
        criteria_scores: {},
      }),
      // Automated benchmark expert origin filtering
      makeBloatedProduct({
        slug: 'bench-phone-256gb',
        item_slug: 'bench-phone',
        model_key: 'brand:bench-phone:256gb',
        name: 'Benchmark Phone',
        brand: 'Brand',
        expert_rating: 8.2,
        expert_score_origin: 'automated_benchmark',
        expert_criteria_scores: { camera: 8.5, battery: 9.0, design: 7.5 },
      }),
      // PCT currency bank-savings row
      makeBloatedProduct({
        slug: 'vcb-12m-online',
        item_slug: undefined,
        model_key: 'vcb:12m-online',
        name: 'Vietcombank 12M Online',
        brand: 'Vietcombank',
        metadata: { category_slug: 'bank-savings', currency: 'PCT' },
        min_price: 4.7,
        max_price: 5.2,
      }),
      // Explicit VND override on a PCT-default category (bank-savings)
      makeBloatedProduct({
        slug: 'vcb-vnd-fee-plan',
        item_slug: undefined,
        model_key: 'vcb:vnd-fee',
        name: 'Vietcombank VND Plan',
        brand: 'Vietcombank',
        metadata: { category_slug: 'bank-savings', currency: 'VND' },
        min_price: 500_000,
        max_price: 750_000,
      }),
      // 10-point weighted rating scale (9.2 -> 4.6 stars)
      makeBloatedProduct({
        slug: 'ten-point-weighted-phone',
        item_slug: undefined,
        model_key: 'brand:ten-point:256gb',
        name: 'Ten Point Weighted Phone',
        brand: 'Brand',
        rating_score: null,
        user_rating_weighted: 9.2,
        average_rating: null,
        expert_rating: null,
        expert_criteria_scores: {},
        criteria_scores: {},
      }),
      // 100-point marketplace average scale (90 -> 4.5 stars)
      makeBloatedProduct({
        slug: 'hundred-point-avg-phone',
        item_slug: undefined,
        model_key: 'brand:hundred-point:256gb',
        name: 'Hundred Point Average Phone',
        brand: 'Brand',
        rating_score: null,
        user_rating_weighted: null,
        average_rating: 90,
        total_reviews: 15,
        authentic_review_count: 15,
        expert_rating: null,
        expert_criteria_scores: {},
        criteria_scores: {},
      }),
      // Automated benchmark criteria without aggregate expert_rating
      makeBloatedProduct({
        slug: 'bench-criteria-only-phone',
        item_slug: undefined,
        model_key: 'brand:bench-only:256gb',
        name: 'Bench Criteria Only Phone',
        brand: 'Brand',
        expert_rating: null,
        expert_score_origin: 'automated_benchmark',
        expert_criteria_scores: { performance: 4, battery: 4.2 },
        criteria_scores: {},
      }),
    ];

    const slimSamples = samples.map((p) =>
      slimDealsProductForClient(withDealRow(p))
    );

    for (let i = 0; i < samples.length; i += 1) {
      assert.deepEqual(
        stripScoringNonClientFields(scoreDealRow(slimSamples[i]!)),
        stripScoringNonClientFields(scoreDealRow(samples[i]!)),
        `scoreDealRow parity failed for ${samples[i]!.slug}`
      );
    }

    const personas: readonly PersonaKey[] = [
      'default',
      'value_hunter',
      'photography',
      'gaming',
      'endurance',
    ];
    for (const persona of personas) {
      const expected = rankProductsForDealFinder(samples, {
        categoryFilter: 'all',
        persona,
        maxBudgetVnd: 65_000_000,
        searchQuery: '',
      }).map(stripScoringNonClientFields);
      const actual = rankProductsForDealFinder(slimSamples, {
        categoryFilter: 'all',
        persona,
        maxBudgetVnd: 65_000_000,
        searchQuery: '',
      }).map(stripScoringNonClientFields);
      assert.deepEqual(
        actual,
        expected,
        `rankProductsForDealFinder parity failed for persona=${persona}`
      );
    }

    // Verify fallback image kept when thumbnail is null
    const pixelSlim = slimSamples[2] as unknown as Record<string, unknown>;
    assert.equal(
      Object.prototype.hasOwnProperty.call(pixelSlim, 'thumbnail'),
      false
    );
    assert.deepEqual(pixelSlim.images, [
      'https://cdn.rate.vn/phones/pixel-9-pro.webp',
    ]);

    // Verify equal max_price omitted
    const s25Slim = slimSamples[1] as unknown as Record<string, unknown>;
    assert.equal(
      Object.prototype.hasOwnProperty.call(s25Slim, 'max_price'),
      false
    );
    assert.equal(
      Object.prototype.hasOwnProperty.call(s25Slim, 'item_slug'),
      false
    );
  });

  test('slimDealsProductForClient survives null and hostile getters safely', () => {
    const hostile = Object.defineProperty(
      { slug: 'safe-slug', name: 'Safe Name', model_key: 'm:k' },
      'metadata',
      {
        enumerable: true,
        get() {
          throw new Error('hostile getter');
        },
      }
    ) as unknown as MasterProduct;

    const slim = slimDealsProductForClient(hostile);
    assert.equal(slim.slug, 'safe-slug');
    assert.equal(slim.model_key, 'm:k');
  });

  test('slimDealsRadarForClient omits default/null/zero/derivable fields with full sanitize and index parity', () => {
    const fullRadar = makeSampleRadar();
    const preSlim = slimDealRadarForDealsPage(fullRadar, 'vi');
    const clientSlim = slimDealsRadarForClient(preSlim, 'vi');

    assert.ok(clientSlim, 'slimDealsRadarForClient must return a payload');

    const deal0 = clientSlim.genuineDeals[0] as unknown as Record<
      string,
      unknown
    >;
    assert.equal(
      Object.prototype.hasOwnProperty.call(deal0, 'variantKey'),
      false
    );
    assert.equal(
      Object.prototype.hasOwnProperty.call(deal0, 'priceOriginal'),
      false
    );
    assert.equal(
      Object.prototype.hasOwnProperty.call(deal0, 'claimedDiscountPct'),
      false
    );
    assert.equal(
      Object.prototype.hasOwnProperty.call(deal0, 'fakeMarkupPct'),
      false
    );
    assert.equal(
      Object.prototype.hasOwnProperty.call(deal0, 'currency'),
      false
    );
    assert.equal(
      Object.prototype.hasOwnProperty.call(deal0, 'productHref'),
      false
    );
    assert.equal(deal0.isOfficialMall, true);
    assert.equal(deal0.productName, 'iPhone 16 Pro 256GB Chính hãng VN/A');

    const deal1 = clientSlim.genuineDeals[1] as unknown as Record<
      string,
      unknown
    >;
    assert.equal(deal1.itemSlug, 'samsung-galaxy-watch-ultra');
    assert.equal(
      Object.prototype.hasOwnProperty.call(deal1, 'imageUrl'),
      false
    );
    assert.equal(
      Object.prototype.hasOwnProperty.call(deal1, 'isOfficialMall'),
      false
    );
    assert.equal(
      Object.prototype.hasOwnProperty.call(deal1, 'jreviewsScore10'),
      false
    );
    assert.equal(deal1.variantKey, '47mm-lte');
    assert.equal(
      resolveRadarProductHref(deal1),
      '/smartwatches/samsung-galaxy-watch-ultra?v=47mm-lte'
    );

    const trap0 = clientSlim.fakeSaleTraps[0] as unknown as Record<
      string,
      unknown
    >;
    assert.equal(
      Object.prototype.hasOwnProperty.call(trap0, 'itemSlug'),
      false
    );
    assert.equal(
      Object.prototype.hasOwnProperty.call(trap0, 'productHref'),
      false
    );
    assert.equal(resolveRadarProductHref(trap0), '/earbuds/airpods-pro-2');

    // Parity after sanitizeDealRadarPayload (used by DealFinderWorkspace & DealFinderSsrFacade)
    const normalizeRadarEntry = <T extends Record<string, unknown>>(
      entry: T
    ) => {
      const { variantKey, itemSlug, ...rest } = entry;
      return {
        ...rest,
        variantKey: variantKey ?? null,
        itemSlug: itemSlug ?? entry.productSlug,
      };
    };
    const sanitizedFromPreSlim = sanitizeDealRadarPayload(preSlim);
    const sanitizedFromClientSlim = sanitizeDealRadarPayload(clientSlim);
    assert.ok(sanitizedFromPreSlim && sanitizedFromClientSlim);
    assert.equal(
      sanitizedFromClientSlim.totalClustersAnalyzed,
      sanitizedFromPreSlim.totalClustersAnalyzed
    );
    assert.equal(
      sanitizedFromClientSlim.totalOffersAnalyzed,
      sanitizedFromPreSlim.totalOffersAnalyzed
    );
    assert.deepEqual(
      sanitizedFromClientSlim.genuineDeals.map((e) =>
        normalizeRadarEntry(e as unknown as Record<string, unknown>)
      ),
      sanitizedFromPreSlim.genuineDeals.map((e) =>
        normalizeRadarEntry(e as unknown as Record<string, unknown>)
      )
    );
    assert.deepEqual(
      sanitizedFromClientSlim.fakeSaleTraps.map((e) =>
        normalizeRadarEntry(e as unknown as Record<string, unknown>)
      ),
      sanitizedFromPreSlim.fakeSaleTraps.map((e) =>
        normalizeRadarEntry(e as unknown as Record<string, unknown>)
      )
    );
    assert.deepEqual(
      sanitizedFromClientSlim.priceSpreadLeaders.map((e) =>
        normalizeRadarEntry(e as unknown as Record<string, unknown>)
      ),
      sanitizedFromPreSlim.priceSpreadLeaders.map((e) =>
        normalizeRadarEntry(e as unknown as Record<string, unknown>)
      )
    );

    // Radar index signal lookup parity
    const indexFull = buildRadarIndex(preSlim);
    const indexSlim = buildRadarIndex(clientSlim);
    const sigFull = getRadarSignal(indexFull, 'apple-iphone-16-pro-256gb');
    const sigSlim = getRadarSignal(indexSlim, 'apple-iphone-16-pro-256gb');
    assert.equal(sigSlim?.verdict, sigFull?.verdict);
    assert.equal(sigSlim?.savingsPct, sigFull?.savingsPct);
    assert.equal(sigSlim?.spreadPct, sigFull?.spreadPct);

    assert.equal(slimDealsRadarForClient(null, 'vi'), null);
    assert.equal(slimDealsRadarForClient(undefined, 'en'), null);
  });

  test('slimDealsRadarForClient preserves sizeless null variantKey, >160-char slugs, and explicit VND overrides on PCT categories', () => {
    const longSlug = `ultra-long-master-slug-${'a'.repeat(150)}`;
    const edgeRadar: CrossPlatformDealRadarResponse = {
      ...makeSampleRadar(),
      genuineDeals: [
        // Sizeless item with explicit variantKey: null and stale ?v= in productHref
        {
          ...makeSampleRadar().genuineDeals[0]!,
          id: 'deal-macbook-sizeless',
          productSlug: 'macbook-air-m4-16gb',
          itemSlug: 'macbook-air-m4',
          variantKey: null,
          categorySlug: 'laptops',
          productHref: '/laptops/macbook-air-m4?v=16gb',
        },
        // Valid >160-char slug whose canonical href must not be truncated
        {
          ...makeSampleRadar().genuineDeals[0]!,
          id: 'deal-long-slug',
          productSlug: longSlug,
          itemSlug: undefined,
          variantKey: null,
          categorySlug: 'smartphones',
          productHref: `/smartphones/${longSlug}`,
        },
        // Explicit VND override on a PCT-default category (bank-savings)
        {
          ...makeSampleRadar().genuineDeals[0]!,
          id: 'deal-bank-vnd',
          productSlug: 'vcb-vnd-deposit',
          itemSlug: undefined,
          variantKey: null,
          categorySlug: 'bank-savings',
          productHref: '/bank-savings/vcb-vnd-deposit',
          currency: 'VND',
          priceCurrent: 500_000,
          marketMedianPrice: 650_000,
        },
      ],
      fakeSaleTraps: [],
      priceSpreadLeaders: [
        {
          ...makeSampleRadar().priceSpreadLeaders[0]!,
          id: 'spread-macbook-sizeless',
          productSlug: 'macbook-air-m4-16gb',
          itemSlug: 'macbook-air-m4',
          variantKey: null,
          categorySlug: 'laptops',
          productHref: '/laptops/macbook-air-m4?v=16gb',
        },
      ],
    };

    const preSlim = slimDealRadarForDealsPage(edgeRadar, 'vi');
    const clientSlim = slimDealsRadarForClient(preSlim, 'vi');
    assert.ok(preSlim && clientSlim);

    // Sizeless MacBook: variantKey: null preserved so ?v=16gb stays stripped
    assert.equal(
      resolveRadarProductHref(clientSlim.genuineDeals[0]),
      resolveRadarProductHref(preSlim.genuineDeals[0])
    );
    assert.equal(
      resolveRadarProductHref(clientSlim.genuineDeals[0]),
      '/laptops/macbook-air-m4'
    );
    assert.equal(
      resolveRadarProductHref(clientSlim.priceSpreadLeaders[0]),
      '/laptops/macbook-air-m4'
    );

    // >160-char slug: productHref retained verbatim without truncation
    assert.equal(
      clientSlim.genuineDeals[1]?.productHref,
      `/smartphones/${longSlug}`
    );

    // Explicit VND override on bank-savings preserved
    assert.equal(clientSlim.genuineDeals[2]?.currency, 'VND');
    const sanitized = sanitizeDealRadarPayload(clientSlim);
    assert.equal(sanitized?.genuineDeals[2]?.currency, 'VND');

    // Bank-savings PCT genuine deal & trap with sub-0.5 deltas must preserve
    // signal.currency, matchesSeasonalSaleFilter, and countSeasonalSaleCampaignDeals
    const pctRadar: CrossPlatformDealRadarResponse = {
      ...makeSampleRadar(),
      genuineDeals: [
        {
          ...makeSampleRadar().genuineDeals[0]!,
          id: 'deal-bank-pct-genuine',
          productSlug: 'vcb-pct-12m',
          itemSlug: 'vcb-pct-12m',
          variantKey: null,
          categorySlug: 'bank-savings',
          productHref: '/bank-savings/vcb-pct-12m?v=stale',
          currency: 'PCT',
          priceCurrent: 5.2,
          priceOriginal: null,
          marketMedianPrice: 5.5,
          savingsVsMedianVnd: 0.3,
          savingsVsMedianPct: 5.5,
          fakeMarkupPct: 0,
        },
      ],
      fakeSaleTraps: [
        {
          ...makeSampleRadar().fakeSaleTraps[0]!,
          id: 'trap-bank-pct-fake',
          productSlug: 'acb-pct-12m',
          itemSlug: 'acb-pct-12m',
          variantKey: null,
          categorySlug: 'bank-savings',
          productHref: '/bank-savings/acb-pct-12m',
          currency: 'PCT',
          priceCurrent: 4.7,
          priceOriginal: 5.3,
          marketMedianPrice: 4.5,
          savingsVsMedianVnd: 0,
          savingsVsMedianPct: 0,
          fakeMarkupPct: 12.8,
        },
      ],
      priceSpreadLeaders: [],
    };
    const prePct = slimDealRadarForDealsPage(pctRadar, 'vi');
    const clientPct = slimDealsRadarForClient(prePct, 'vi');
    assert.ok(prePct && clientPct);
    // itemSlug === productSlug with variantKey: null and stale ?v= must still strip ?v=
    assert.equal(
      resolveRadarProductHref(clientPct.genuineDeals[0]),
      '/bank-savings/vcb-pct-12m'
    );
    const idxPrePct = buildRadarIndex(prePct);
    const idxClientPct = buildRadarIndex(clientPct);
    for (const slug of ['vcb-pct-12m', 'acb-pct-12m'] as const) {
      const sigPre = getRadarSignal(idxPrePct, slug);
      const sigClient = getRadarSignal(idxClientPct, slug);
      assert.equal(sigClient?.currency, 'PCT');
      assert.equal(sigClient?.currency, sigPre?.currency);
      for (const mode of [
        'all',
        'genuine_sale_drops',
        'inflated_presale_warnings',
      ] as const) {
        assert.equal(
          matchesSeasonalSaleFilter(sigClient, mode),
          matchesSeasonalSaleFilter(sigPre, mode)
        );
      }
    }
    const pctRows = [{ slug: 'vcb-pct-12m' }, { slug: 'acb-pct-12m' }];
    assert.deepEqual(
      countSeasonalSaleCampaignDeals(pctRows, (s) =>
        getRadarSignal(idxClientPct, s)
      ),
      countSeasonalSaleCampaignDeals(pctRows, (s) =>
        getRadarSignal(idxPrePct, s)
      )
    );
  });

  test('achieves measurable JSON byte reduction vs raw MasterProduct and vs withDealRow/slimDealRadarForDealsPage', () => {
    const rawProducts = Array.from({ length: 40 }, (_, i) =>
      makeBloatedProduct({
        id: `00000000-0000-4000-8000-${String(i).padStart(12, '0')}`,
        slug: `apple-iphone-16-pro-${i}-256gb`,
        item_slug: `apple-iphone-16-pro-${i}`,
        model_key: `apple:iphone-16-pro-${i}:256gb`,
        name: `Apple iPhone 16 Pro ${i} 256GB`,
      })
    );
    const rawRadar = makeSampleRadar();

    const preSlimProducts = rawProducts.map((p) => withDealRow(p));
    const preSlimRadar = slimDealRadarForDealsPage(rawRadar, 'vi');

    const clientProducts = preSlimProducts.map((p) =>
      slimDealsProductForClient(p)
    );
    const clientRadar = slimDealsRadarForClient(preSlimRadar, 'vi');

    const rawBytes = Buffer.byteLength(
      JSON.stringify({ products: rawProducts, dealRadar: rawRadar })
    );
    const preSlimProductBytes = Buffer.byteLength(
      JSON.stringify(preSlimProducts)
    );
    const clientProductBytes = Buffer.byteLength(
      JSON.stringify(clientProducts)
    );
    const preSlimTotalBytes = Buffer.byteLength(
      JSON.stringify({ products: preSlimProducts, dealRadar: preSlimRadar })
    );
    const clientTotalBytes = Buffer.byteLength(
      JSON.stringify({ products: clientProducts, dealRadar: clientRadar })
    );

    const vsRawReductionPct = ((rawBytes - clientTotalBytes) / rawBytes) * 100;
    const vsPreSlimProductsReductionPct =
      ((preSlimProductBytes - clientProductBytes) / preSlimProductBytes) * 100;
    const vsPreSlimTotalReductionPct =
      ((preSlimTotalBytes - clientTotalBytes) / preSlimTotalBytes) * 100;

    assert.ok(
      vsRawReductionPct > 70,
      `Expected >70% reduction vs raw MasterProduct payload, got ${vsRawReductionPct.toFixed(1)}%`
    );
    assert.ok(
      vsPreSlimProductsReductionPct > 25,
      `Expected >25% product byte reduction vs withDealRow, got ${vsPreSlimProductsReductionPct.toFixed(1)}%`
    );
    assert.ok(
      vsPreSlimTotalReductionPct > 20,
      `Expected >20% combined byte reduction vs previous slim payload, got ${vsPreSlimTotalReductionPct.toFixed(1)}%`
    );
  });

  test('deals/page.tsx wires client slimming while preserving force-dynamic, noindex, JSON-LD, and Suspense streaming', () => {
    const pageSrc = readFileSync(
      path.join(webSrcDir, 'app/[locale]/deals/page.tsx'),
      'utf8'
    );
    const helperSrc = readFileSync(
      path.join(webSrcDir, 'components/deals/deals-client-payload.ts'),
      'utf8'
    );

    assert.match(pageSrc, /export const dynamic = 'force-dynamic';/);
    assert.match(pageSrc, /catalogRobotsMetadata\(resolvedSearch,\s*\[\]\)/);
    assert.match(pageSrc, /<Suspense fallback=\{<LiveCouponsSkeleton \/>\}>/);
    assert.match(pageSrc, /<JsonLd data=\{dealsStructuredData\} \/>/);
    assert.match(pageSrc, /slimDealsProductForClient\(/);
    assert.match(pageSrc, /slimDealsRadarForClient\(/);

    // JSON-LD must be constructed from full products & dealRadar BEFORE slimming
    const jsonLdPos = pageSrc.indexOf('dealsStructuredData = {');
    const slimPos = pageSrc.indexOf('slimDealsProductForClient(');
    assert.ok(
      jsonLdPos > 0 && slimPos > jsonLdPos,
      'dealsStructuredData must be built from full server data before slimDealsProductForClient'
    );

    for (const [label, src] of [
      ['deals/page.tsx', pageSrc],
      ['deals-client-payload.ts', helperSrc],
    ] as const) {
      assert.doesNotMatch(
        src,
        /[\u2013\u2014]|&[mn]dash;/i,
        `${label} must contain zero em-dashes or en-dashes`
      );
    }
  });
});
