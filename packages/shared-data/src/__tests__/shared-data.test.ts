import assert from 'node:assert/strict';
import * as sharedDataRoot from '../index.js';
import { assertLinearTime } from './timing.js';
import {
  SHARED_DATA_VERSION,
  ProductSpecificationsSchema,
  KeySpecsSchema,
  MasterProductSchema,
  ScrapedProductSchema,
  EntityTypeSchema,
  PlacePriceTierSchema,
  PlacePriceUnitSchema,
  PlaceDetailSchema,
  SupportedEcommercePlatformSchema,
  SupportedServicePlatformSchema,
  SupportedIngestionPlatformSchema,
  PaginationSchema,
  ApiResponseSchema,
  RATE_ROUTES,
  RATE_API_V1_ENDPOINTS,
  ROUTES,
  STATUS_CODES,
  SEEDING_RISK_MAX_PENALTY,
  seedingRiskPenalty,
  BANK_BRANCH_TYPE_CODES,
  BANK_BRANCH_SERVICE_CODES,
  BANK_BRANCHES_CUSTOM_FIELD_KEYS,
  HOSTING_PROVIDER_TYPE_CODES,
  HOSTING_PROVIDERS_CUSTOM_FIELD_KEYS,
  TELECOM_PROVIDER_TYPE_CODES,
  TELECOM_PROVIDERS_CUSTOM_FIELD_KEYS,
  type BankBranchServiceCode,
  type BankBranchTypeCode,
  type HostingProviderTypeCode,
  type TelecomProviderTypeCode,
  getPublicClient,
  z,
} from '../index.js';
import { getAdminClient, getRateClient, getDosafeClient } from '../server.js';
import {
  LLM_REVIEW_SUMMARY_PREFIX,
  hasReviewScoreClaim,
  isScopedLlmReviewSummary,
  scopeLlmReviewSummary,
} from '../rules/index.js';
import * as rules from '../rules/index.js';
import { readdirSync, readFileSync } from 'node:fs';

function testVersionAndZeroStrapiExports(): void {
  assert.equal(SHARED_DATA_VERSION, '2.0.0');

  // Legacy Strapi constants must not be exported
  assert.equal('API_ENDPOINTS' in sharedDataRoot, false);
  assert.equal('ADMIN_ROUTES' in sharedDataRoot, false);

  // Service-role clients must never leak into the public root export
  assert.equal('getAdminClient' in sharedDataRoot, false);
  assert.equal('getRateClient' in sharedDataRoot, false);
  assert.equal('getDosafeClient' in sharedDataRoot, false);
}

function testRouteConstants(): void {
  assert.equal(RATE_ROUTES.HOME, '/');
  assert.equal(RATE_ROUTES.SMARTPHONES, '/smartphones');
  assert.equal(RATE_ROUTES.LAPTOPS, '/laptops');
  assert.equal(RATE_ROUTES.TABLETS, '/tablets');
  assert.equal(RATE_ROUTES.SMARTWATCHES, '/smartwatches');
  assert.equal(RATE_ROUTES.EARBUDS, '/earbuds');
  assert.equal(RATE_ROUTES.DEALS, '/deals');
  assert.equal(RATE_ROUTES.LEADERBOARD, '/leaderboard');
  assert.equal(RATE_ROUTES.MERCHANTS, '/merchants');
  assert.equal(RATE_ROUTES.COMPARE, '/compare');
  assert.equal(RATE_ROUTES.WATCHLIST, '/watchlist');
  assert.equal(RATE_ROUTES.INSPECT, '/inspect');
  assert.equal(RATE_ROUTES.DEVELOPERS, '/developers');

  assert.equal(RATE_API_V1_ENDPOINTS.PRODUCTS, '/api/v1/rate/products');
  assert.equal(
    RATE_API_V1_ENDPOINTS.PRODUCT_DETAIL('iphone-16-pro-max'),
    '/api/v1/rate/products/iphone-16-pro-max'
  );
  assert.equal(
    RATE_API_V1_ENDPOINTS.PRODUCT_DETAIL('slug with spaces'),
    '/api/v1/rate/products/slug%20with%20spaces'
  );
  assert.equal(RATE_API_V1_ENDPOINTS.COMPARE, '/api/v1/rate/compare');
  assert.equal(RATE_API_V1_ENDPOINTS.VERSUS, '/api/v1/rate/versus');
  assert.equal(RATE_API_V1_ENDPOINTS.DEALS, '/api/v1/rate/deals');
  assert.equal(RATE_API_V1_ENDPOINTS.LEADERBOARD, '/api/v1/rate/leaderboard');
  assert.equal(RATE_API_V1_ENDPOINTS.MERCHANTS, '/api/v1/rate/merchants');
  assert.equal(
    RATE_API_V1_ENDPOINTS.MERCHANT_DETAIL('shopee-123'),
    '/api/v1/rate/merchants/shopee-123'
  );
  assert.equal(RATE_API_V1_ENDPOINTS.LOOKUP, '/api/v1/rate/lookup');
  assert.equal(RATE_API_V1_ENDPOINTS.INSPECT, '/api/v1/rate/inspect');
  assert.equal(RATE_API_V1_ENDPOINTS.WATCHLIST, '/api/v1/rate/watchlist');
  assert.equal(RATE_API_V1_ENDPOINTS.STATS, '/api/v1/rate/stats');
  assert.equal(RATE_API_V1_ENDPOINTS.REVIEWS, '/api/v1/rate/reviews');
  assert.equal(RATE_API_V1_ENDPOINTS.OPENAPI, '/api/v1/rate/openapi');
  assert.equal(RATE_API_V1_ENDPOINTS.OPENAPI_JSON, '/api/v1/rate/openapi.json');
  assert.equal(RATE_API_V1_ENDPOINTS.REVALIDATE, '/api/v1/rate/revalidate');
  assert.equal(
    RATE_API_V1_ENDPOINTS.EXTENSION_LOOKUP,
    '/api/v1/rate/extension/lookup'
  );
  assert.equal(
    RATE_API_V1_ENDPOINTS.EXTENSION_INGEST,
    '/api/v1/rate/extension/ingest'
  );
  assert.equal(
    RATE_API_V1_ENDPOINTS.REVIEW_VOTE('rev-42'),
    '/api/reviews/rev-42/vote'
  );
  assert.equal(
    RATE_API_V1_ENDPOINTS.PRODUCT_DETAIL('..'),
    '/api/v1/rate/products/'
  );
  assert.equal(
    RATE_API_V1_ENDPOINTS.MERCHANT_DETAIL('.'),
    '/api/v1/rate/merchants/'
  );
  assert.equal(RATE_API_V1_ENDPOINTS.REVIEW_VOTE('..'), '/api/reviews//vote');
  // Lone UTF-16 surrogates and astral pairs straddling maxLen must never throw URIError (#1813).
  assert.equal(
    RATE_API_V1_ENDPOINTS.PRODUCT_DETAIL('iphone-\ud83d-16'),
    '/api/v1/rate/products/iphone--16'
  );
  assert.equal(
    RATE_API_V1_ENDPOINTS.PRODUCT_DETAIL('\ud800'),
    '/api/v1/rate/products/'
  );
  assert.equal(
    RATE_API_V1_ENDPOINTS.PRODUCT_DETAIL('\udc00\ud800'),
    '/api/v1/rate/products/'
  );
  assert.equal(
    RATE_API_V1_ENDPOINTS.PRODUCT_DETAIL('\ud83d\u0000\ude00'),
    '/api/v1/rate/products/'
  );
  assert.equal(
    RATE_API_V1_ENDPOINTS.MERCHANT_DETAIL('shop-\ude00'),
    '/api/v1/rate/merchants/shop-'
  );
  assert.equal(
    RATE_API_V1_ENDPOINTS.REVIEW_VOTE('\udc00rev\ud800'),
    '/api/reviews/rev/vote'
  );
  assert.equal(
    RATE_API_V1_ENDPOINTS.PRODUCT_DETAIL(`${'a'.repeat(179)}😀`),
    `/api/v1/rate/products/${'a'.repeat(179)}`
  );
  assert.equal(
    RATE_API_V1_ENDPOINTS.PRODUCT_DETAIL(`${'a'.repeat(178)}😀`),
    `/api/v1/rate/products/${'a'.repeat(178)}${encodeURIComponent('😀')}`
  );
  assert.equal(
    RATE_API_V1_ENDPOINTS.MERCHANT_DETAIL(`${'a'.repeat(127)}😀`),
    `/api/v1/rate/merchants/${'a'.repeat(127)}`
  );
  assert.equal(
    RATE_API_V1_ENDPOINTS.MERCHANT_DETAIL(`${'a'.repeat(126)}😀`),
    `/api/v1/rate/merchants/${'a'.repeat(126)}${encodeURIComponent('😀')}`
  );
  assert.equal(
    RATE_API_V1_ENDPOINTS.REVIEW_VOTE(`${'a'.repeat(127)}😀`),
    `/api/reviews/${'a'.repeat(127)}/vote`
  );
  assert.equal(
    RATE_API_V1_ENDPOINTS.REVIEW_VOTE(`${'a'.repeat(126)}😀`),
    `/api/reviews/${'a'.repeat(126)}${encodeURIComponent('😀')}/vote`
  );
  // Post-truncation dot segments (. and ..) must still be rejected (#1813).
  assert.equal(
    RATE_API_V1_ENDPOINTS.PRODUCT_DETAIL(`.${' '.repeat(179)}x`),
    '/api/v1/rate/products/'
  );
  assert.equal(
    RATE_API_V1_ENDPOINTS.PRODUCT_DETAIL(`..${' '.repeat(178)}x`),
    '/api/v1/rate/products/'
  );
  assert.equal(
    RATE_API_V1_ENDPOINTS.PRODUCT_DETAIL(`..${' '.repeat(177)}😀`),
    '/api/v1/rate/products/'
  );
  assert.equal(
    RATE_API_V1_ENDPOINTS.MERCHANT_DETAIL(`.${' '.repeat(127)}x`),
    '/api/v1/rate/merchants/'
  );
  assert.equal(
    RATE_API_V1_ENDPOINTS.MERCHANT_DETAIL(`..${' '.repeat(126)}x`),
    '/api/v1/rate/merchants/'
  );
  assert.equal(
    RATE_API_V1_ENDPOINTS.REVIEW_VOTE(`..${' '.repeat(126)}x`),
    '/api/reviews//vote'
  );
  assert.equal(
    RATE_API_V1_ENDPOINTS.REVIEW_VOTE(`.${' '.repeat(126)}😀`),
    '/api/reviews//vote'
  );
  assert.equal(
    RATE_API_V1_ENDPOINTS.PRODUCT_DETAIL(`..${'\u00a0'.repeat(178)}x`),
    '/api/v1/rate/products/'
  );
  assert.equal(
    RATE_API_V1_ENDPOINTS.REVIEW_VOTE(`.${'\ufeff'.repeat(127)}x`),
    '/api/reviews//vote'
  );
  assert.equal(
    RATE_API_V1_ENDPOINTS.PRODUCT_DETAIL(null as never),
    '/api/v1/rate/products/'
  );
  assert.equal(
    RATE_API_V1_ENDPOINTS.MERCHANT_DETAIL(undefined as never),
    '/api/v1/rate/merchants/'
  );
  assert.equal(
    RATE_API_V1_ENDPOINTS.REVIEW_VOTE(123 as never),
    '/api/reviews//vote'
  );
  assert.equal(RATE_API_V1_ENDPOINTS.HEALTH, '/api/health');
  assert.equal(ROUTES.API.LISTINGS, '/api/v1/rate/products');
  assert.equal(STATUS_CODES.OK, 200);
}

function testTenFieldGroupsSpecificationsSchema(): void {
  const fullSpecs = {
    availability: {
      announced: '2026, September',
      status: 'Available',
      prices_msrp: '34,990,000 VND',
    },
    design: {
      dimensions: '163 x 77.6 x 8.25 mm',
      weight_g: 227,
      materials: 'Titanium frame, Gorilla Glass Armor',
      resistance: 'IP68',
      biometrics: 'Face ID',
      colors: ['Natural Titanium', 'Desert Titanium'],
    },
    display: {
      size_inch: 6.9,
      type: 'LTPO Super Retina XDR OLED',
      resolution: '1320 x 2868 pixels',
      refresh_rate_hz: 120,
      ppi: 460,
      protection: 'Ceramic Shield',
    },
    hardware: {
      chipset: 'Apple A18 Pro (3 nm)',
      cpu: 'Hexa-core',
      gpu: 'Apple GPU (6-core graphics)',
      ram_gb: 8,
      storage_gb: 256,
      os: 'iOS 18',
    },
    battery: {
      capacity_mah: 4685,
      type: 'Li-Ion',
      charging: 'Wired PD2.0, 25W MagSafe',
      fast_charging_w: 30,
      reverse_charging: true,
    },
    camera: {
      rear_setup: 'Triple',
      main_camera: '48 MP, f/1.8, 24mm (wide), OIS',
      second_camera:
        '12 MP, f/2.8, 120mm (periscope telephoto), 5x optical zoom',
      third_camera: '48 MP, f/2.2, 13mm (ultrawide)',
      video_recording: '4K@24/25/30/60/100/120fps',
      front_camera: '12 MP, f/1.9, 23mm (wide)',
    },
    connectivity: {
      bluetooth: '5.3, A2DP, LE',
      wlan: 'Wi-Fi 802.11 a/b/g/n/ac/6e/7',
      usb: 'USB Type-C 3.2 Gen 2',
      nfc: true,
    },
    cellular: {
      has_5g: true,
      sim_type: 'Nano-SIM and eSIM',
      volte: true,
      vowifi: true,
    },
    multimedia: {
      loudspeaker: 'Yes, with stereo speakers',
      headphone_jack_35mm: false,
      audio_features: 'Spatial Audio',
    },
    regulatory: {
      certifications: 'CE, FCC, RoHS',
    },
  };

  const parsed = ProductSpecificationsSchema.safeParse(fullSpecs);
  assert.equal(parsed.success, true);

  // Reject out-of-bounds values
  assert.equal(
    ProductSpecificationsSchema.safeParse({
      display: { size_inch: 150 },
    }).success,
    false
  );
  assert.equal(
    ProductSpecificationsSchema.safeParse({
      hardware: { ram_gb: -4 },
    }).success,
    false
  );
  assert.equal(
    ProductSpecificationsSchema.safeParse({
      battery: { fast_charging_w: 2500 },
    }).success,
    false
  );
}

function testMasterProductAndScrapedProductSchemas(): void {
  const master = MasterProductSchema.parse({
    id: '01929000-0000-7000-8000-000000000001',
    brand: 'Apple',
    model: 'iPhone 16 Pro Max',
    model_key: 'apple-iphone-16-pro-max-8gb-256gb',
    name: 'Apple iPhone 16 Pro Max 256GB',
    slug: 'apple-iphone-16-pro-max-256gb',
  });
  assert.equal(master.has_5g, false);
  assert.equal(master.status, 'draft');
  assert.deepEqual(master.images, []);
  assert.deepEqual(master.metadata, {});

  const all22Platforms = [
    'shopee',
    'lazada',
    'tiki',
    'tiktok',
    'cellphones',
    'tgdd',
    'fptshop',
    'hoangha',
    'didongviet',
    'phongvu',
    'dienmayxanh',
    'topzone',
    'gearvn',
    'nguyenkim',
    'shopdunk',
    'hacom',
    'clickbuy',
    'viettelstore',
    'pico',
    'mediamart',
    'memoryzone',
    'anphatpc',
  ];
  assert.deepEqual(SupportedEcommercePlatformSchema.options, all22Platforms);
  for (const platform of all22Platforms) {
    assert.equal(
      SupportedEcommercePlatformSchema.safeParse(platform).success,
      true
    );
  }
  for (const unsupported of ['amazon', 'ebay', 'GEARVN', 'anphat', '']) {
    assert.equal(
      SupportedEcommercePlatformSchema.safeParse(unsupported).success,
      false
    );
  }

  const scraped = ScrapedProductSchema.parse({
    platform: 'shopee',
    itemId: '123456',
    shopId: '654321',
    url: 'https://shopee.vn/product/654321/123456',
    title: 'iPhone 16 Pro Max 256GB Chính hãng VN/A',
    priceMin: 31990000,
    priceMax: 33990000,
    shop: {
      shopId: '654321',
      name: 'Apple Flagship Store',
      isMall: true,
    },
  });
  assert.equal(scraped.currency, 'VND');
  assert.equal(scraped.historicalSold, 0);
  assert.equal(scraped.brand, undefined);
  assert.deepEqual(scraped.reviews, []);

  assert.equal(
    ScrapedProductSchema.parse({
      platform: 'tiki',
      itemId: '123457',
      shopId: '654322',
      url: 'https://tiki.vn/product-p123457.html',
      title: 'Dau cham soc da Bio-Oil 60ml',
      brand: 'Bio-Oil',
      priceMin: 215000,
      priceMax: 215000,
      shop: { shopId: '654322', name: 'Tiki Trading', isMall: true },
    }).brand,
    'Bio-Oil',
    'ScrapedProductSchema must preserve optional brand within max length'
  );
  assert.equal(
    ScrapedProductSchema.safeParse({
      platform: 'shopee',
      itemId: '123458',
      shopId: '654323',
      url: 'https://shopee.vn/product/654323/123458',
      title: 'Serum duong da 50ml',
      brand: 'B'.repeat(120),
      priceMin: 150000,
      priceMax: 150000,
      shop: { shopId: '654323', name: 'Official Store', isMall: true },
    }).success,
    true,
    'ScrapedProductSchema must allow brand at exact 120-char bound'
  );
  assert.equal(
    ScrapedProductSchema.safeParse({
      platform: 'shopee',
      itemId: '123459',
      shopId: '654323',
      url: 'https://shopee.vn/product/654323/123459',
      title: 'Serum duong da 50ml',
      brand: 'B'.repeat(121),
      priceMin: 150000,
      priceMax: 150000,
      shop: { shopId: '654323', name: 'Official Store', isMall: true },
    }).success,
    false,
    'ScrapedProductSchema must reject brand exceeding 120 characters'
  );
  assert.equal(
    ScrapedProductSchema.safeParse({
      platform: 'shopee',
      itemId: '123460',
      shopId: '654323',
      url: 'https://shopee.vn/product/654323/123460',
      title: 'Serum duong da 50ml',
      brand: null,
      priceMin: 150000,
      priceMax: 150000,
      shop: { shopId: '654323', name: 'Official Store', isMall: true },
    }).success,
    false,
    'ScrapedProductSchema must reject non-string brand'
  );

  assert.equal(
    ScrapedProductSchema.parse({
      platform: 'shopee',
      itemId: '123456',
      shopId: '654321',
      url: 'https://shopee.vn/product/654321/123456',
      title: 'iPhone 16 Pro Max 256GB',
      priceMin: 31990000,
      priceMax: 33990000,
      priceBeforeDiscount: 2_000_000_000,
      shop: { shopId: '654321', name: 'Apple Flagship Store', isMall: true },
    }).priceBeforeDiscount,
    undefined,
    'ScrapedProductSchema must drop priceBeforeDiscount exceeding MAX_VALID_VND_PRICE to undefined'
  );
  assert.equal(
    ScrapedProductSchema.safeParse({
      platform: 'shopee',
      itemId: '123456',
      shopId: '654321',
      url: 'https://shopee.vn/product/654321/123456',
      title: 'iPhone 16 Pro Max 256GB',
      priceMin: 31990000,
      priceMax: 33990000,
      priceBeforeDiscount: -1,
      shop: { shopId: '654321', name: 'Apple Flagship Store', isMall: true },
    }).success,
    false,
    'ScrapedProductSchema must reject negative priceBeforeDiscount'
  );
  assert.deepEqual(
    ScrapedProductSchema.parse({
      platform: 'shopee',
      itemId: '123456',
      shopId: '654321',
      url: 'https://shopee.vn/product/654321/123456',
      title: 'iPhone 16 Pro Max 256GB',
      priceMin: 31990000,
      priceMax: 33990000,
      models: [
        { modelId: 'm1', name: '256GB', price: 31990000 },
        { modelId: 'm2', name: 'Oversized', price: 2_000_000_000 },
      ],
      shop: { shopId: '654321', name: 'Apple Flagship Store', isMall: true },
    }).models,
    [{ modelId: 'm1', name: '256GB', price: 31990000 }],
    'ScrapedProductSchema must filter out models with price exceeding MAX_VALID_VND_PRICE'
  );
  assert.equal(
    ScrapedProductSchema.safeParse({
      platform: 'shopee',
      itemId: '123456',
      shopId: '654321',
      url: 'https://shopee.vn/product/654321/123456',
      title: 'iPhone 16 Pro Max 256GB',
      priceMin: 31990000,
      priceMax: 33990000,
      reviews: [
        {
          reviewId: 'r1',
          author: 'Buyer',
          ratingStar: 5,
          comment: 'Good',
          images: ['javascript:alert(1)'],
        },
      ],
      shop: { shopId: '654321', name: 'Apple Flagship Store', isMall: true },
    }).success,
    false,
    'ScrapedProductSchema must reject non-http reviews[].images'
  );
  assert.equal(
    ScrapedProductSchema.safeParse({
      platform: 'shopee',
      itemId: '123456',
      shopId: '654321',
      url: 'https://shopee.vn/product/654321/123456',
      title: 'iPhone 16 Pro Max 256GB',
      priceMin: 31990000,
      priceMax: 33990000,
      reviews: [
        {
          reviewId: 'r1',
          author: 'Buyer',
          ratingStar: 5,
          comment: 'Good',
          videos: ['javascript:alert(1)'],
        },
      ],
      shop: { shopId: '654321', name: 'Apple Flagship Store', isMall: true },
    }).success,
    false,
    'ScrapedProductSchema must reject non-http reviews[].videos'
  );
  assert.equal(
    ScrapedProductSchema.safeParse({
      platform: 'shopee',
      itemId: '123456',
      shopId: '654321',
      url: 'https://shopee.vn/product/654321/123456',
      title: 'iPhone 16 Pro Max 256GB',
      priceMin: 31990000,
      priceMax: 33990000,
      reviews: [
        {
          reviewId: 'r1',
          author: 'Buyer',
          authorAvatar: 'javascript:alert(1)',
          ratingStar: 5,
          comment: 'Good',
        },
      ],
      shop: { shopId: '654321', name: 'Apple Flagship Store', isMall: true },
    }).success,
    false,
    'ScrapedProductSchema must reject non-http reviews[].authorAvatar'
  );
  for (const [key, ok] of [
    ['a'.repeat(64), true],
    ['Ab_-0123456789xyz', true],
    ['short', false],
    ['a'.repeat(129), false],
    ['has space in the key!', false],
  ] as const) {
    const parsed = ScrapedProductSchema.safeParse({
      platform: 'shopee',
      itemId: '123456',
      shopId: '654321',
      url: 'https://shopee.vn/product/654321/123456',
      title: 'iPhone 16 Pro Max 256GB',
      priceMin: 31990000,
      priceMax: 33990000,
      reviews: [
        {
          reviewId: 'r1',
          author: 'B***r',
          authorKey: key,
          ratingStar: 5,
          comment: 'Good',
        },
      ],
      shop: { shopId: '654321', name: 'Apple Flagship Store', isMall: true },
    });
    assert.equal(
      parsed.success,
      true,
      'a malformed authorKey must not reject the listing'
    );

    assert.equal(
      parsed.success ? parsed.data.reviews[0]?.authorKey : 'x',
      ok ? key : undefined,
      `authorKey ${key.slice(0, 12)} is ${ok ? 'kept' : 'dropped'}`
    );
  }
  assert.equal(
    ScrapedProductSchema.safeParse({
      platform: 'shopee',
      itemId: '123456',
      shopId: '654321',
      url: 'https://shopee.vn/product/654321/123456',
      title: 'iPhone 16 Pro Max 256GB',
      priceMin: 31990000,
      priceMax: 33990000,
      reviews: [
        {
          reviewId: 'r1',
          author: 'Buyer',
          ratingStar: 5,
          comment: 'Good',
          reviewer: { profileUrl: 'javascript:alert(1)' },
        },
      ],
      shop: { shopId: '654321', name: 'Apple Flagship Store', isMall: true },
    }).success,
    false,
    'ScrapedProductSchema must reject non-http reviews[].reviewer.profileUrl'
  );
  assert.equal(
    ScrapedProductSchema.safeParse({
      platform: 'shopee',
      itemId: '123456',
      shopId: '654321',
      url: 'https://shopee.vn/product/654321/123456',
      title: 'iPhone 16 Pro Max 256GB',
      priceMin: 31990000,
      priceMax: 33990000,
      images: ['javascript:alert(1)'],
      shop: { shopId: '654321', name: 'Apple Flagship Store', isMall: true },
    }).success,
    false,
    'ScrapedProductSchema must reject non-http images'
  );
  assert.equal(
    ScrapedProductSchema.safeParse({
      platform: 'shopee',
      itemId: '123456',
      shopId: '654321',
      url: 'https://shopee.vn/product/654321/123456',
      title: 'iPhone 16 Pro Max 256GB',
      priceMin: 31990000,
      priceMax: 33990000,
      shop: {
        shopId: '654321',
        name: 'Apple Flagship Store',
        isMall: true,
        url: 'javascript:alert(1)',
      },
    }).success,
    false,
    'ScrapedProductSchema must reject non-http shop.url'
  );

  const paged = PaginationSchema.parse({});
  assert.equal(paged.page, 1);
  assert.equal(paged.pageSize, 25);
  assert.equal(PaginationSchema.safeParse({ page: 1.5 }).success, false);
  assert.equal(PaginationSchema.safeParse({ total: -1 }).success, false);

  assert.equal(
    MasterProductSchema.safeParse({
      id: '01929000-0000-7000-8000-000000000001',
      brand: 'Apple',
      model: 'iPhone 16 Pro Max',
      model_key: 'apple-iphone-16-pro-max-8gb-256gb',
      name: 'Apple iPhone 16 Pro Max 256GB',
      slug: 'apple-iphone-16-pro-max-256gb',
      ram_gb: 99999,
    }).success,
    false
  );
  assert.equal(
    MasterProductSchema.safeParse({
      id: '01929000-0000-7000-8000-000000000001',
      brand: 'Apple',
      model: 'iPhone 16 Pro Max',
      model_key: 'apple-iphone-16-pro-max-8gb-256gb',
      name: 'Apple iPhone 16 Pro Max 256GB',
      slug: 'apple-iphone-16-pro-max-256gb',
      images: ['javascript:alert(1)'],
    }).success,
    false
  );
  assert.equal(
    sharedDataRoot.HttpUrlSchema.safeParse('javascript:alert(1)').success,
    false
  );
  assert.equal(
    sharedDataRoot.HttpUrlSchema.safeParse('https://rate.vn/smartphones')
      .success,
    true
  );
  assert.equal(
    sharedDataRoot.HttpUrlSchema.safeParse('https://.rate.vn/smartphones')
      .success,
    false,
    'HttpUrlSchema must reject leading-dot hostnames'
  );
  assert.equal(
    sharedDataRoot.HttpUrlSchema.safeParse('https://rate..vn/smartphones')
      .success,
    false,
    'HttpUrlSchema must reject consecutive-dot hostnames'
  );
  assert.equal(
    sharedDataRoot.HttpUrlSchema.safeParse('https://rate.vn:8443/smartphones')
      .success,
    false,
    'HttpUrlSchema must reject non-standard ports on public hosts'
  );
  assert.equal(
    sharedDataRoot.isValidSupabaseHttpUrl('https://.supabase.co'),
    false,
    'isValidSupabaseHttpUrl must reject leading-dot hostnames'
  );
  assert.equal(
    sharedDataRoot.isValidSupabaseHttpUrl('https://example..supabase.co'),
    false,
    'isValidSupabaseHttpUrl must reject consecutive-dot hostnames'
  );
  assert.equal(
    sharedDataRoot.isValidSupabaseHttpUrl('https://example.supabase.co.'),
    false,
    'isValidSupabaseHttpUrl must reject trailing-dot hostnames'
  );
  assert.equal(
    sharedDataRoot.HttpUrlSchema.safeParse('https://rate.vn./smartphones')
      .success,
    false,
    'HttpUrlSchema must reject trailing-dot hostnames'
  );
  assert.equal(
    sharedDataRoot.HttpUrlSchema.safeParse('http://localhost:3000/smartphones')
      .success,
    true,
    'HttpUrlSchema must allow custom ports on loopback hosts'
  );

  const responseSchema = ApiResponseSchema(z.object({ ok: z.boolean() }));
  const parsedResponse = responseSchema.parse({
    data: { ok: true },
    error: {
      status: 400,
      name: 'BadRequestError',
      message: 'Invalid query',
      details: { field: 'slug' },
    },
  });
  assert.equal(parsedResponse.data.ok, true);

  assert.equal(
    sharedDataRoot.ListingSchema.safeParse({
      id: '01929000-0000-7000-8000-000000000001',
      title: '   ',
      slug: 'valid-slug',
      type: 'product',
      category: 'technology',
      status: 'published',
      locale: 'vi',
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
    }).success,
    false,
    'ListingSchema must reject whitespace-only title'
  );
  assert.equal(
    sharedDataRoot.ListingSchema.safeParse({
      id: '01929000-0000-7000-8000-000000000001',
      title: 'Valid Title',
      slug: '../admin',
      type: 'product',
      category: 'technology',
      status: 'published',
      locale: 'vi',
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
    }).success,
    false,
    'ListingSchema must reject path separators in slug'
  );
  assert.equal(
    sharedDataRoot.ReviewFilterSchema.safeParse({
      minRating: 5,
      maxRating: 2,
    }).success,
    false,
    'ReviewFilterSchema must reject minRating > maxRating'
  );
  assert.equal(
    sharedDataRoot.ReviewReactionSchema.safeParse({
      reviewId: '01929000-0000-7000-8000-000000000001',
      userId: '01929000-0000-7000-8000-000000000002',
      type: 'report',
      reason: '   ',
    }).success,
    false,
    'ReviewReactionSchema must reject whitespace-only reason'
  );
  assert.equal(
    sharedDataRoot.UserSchema.safeParse({
      id: '01929000-0000-7000-8000-000000000001',
      username: '   ',
      email: 'user@example.com',
      role: 'user',
      isActive: true,
      emailConfirmed: true,
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
    }).success,
    false,
    'UserSchema must reject whitespace-only username'
  );
}

function testSupabaseClientGuards(): void {
  const prevUrl = process.env.NEXT_PUBLIC_SUPABASE_URL;
  const prevFallbackUrl = process.env.SUPABASE_URL;
  const prevAnon = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY;
  const prevFallbackAnon = process.env.SUPABASE_ANON_KEY;
  const prevService = process.env.SUPABASE_SECRET_KEY;

  try {
    delete process.env.NEXT_PUBLIC_SUPABASE_URL;
    delete process.env.SUPABASE_URL;
    delete process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY;
    delete process.env.SUPABASE_ANON_KEY;
    delete process.env.SUPABASE_SECRET_KEY;

    assert.throws(() => getPublicClient(), /Missing NEXT_PUBLIC_SUPABASE_URL/);
    assert.throws(() => getAdminClient(), /Missing SUPABASE_URL/);
    assert.throws(() => getRateClient(), /Missing SUPABASE_URL/);
    assert.throws(() => getDosafeClient(), /Missing SUPABASE_URL/);

    process.env.NEXT_PUBLIC_SUPABASE_URL = 'javascript:alert(1)';
    process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY = 'anon-test-key';
    process.env.SUPABASE_SECRET_KEY = 'service-role-test-key';
    assert.throws(() => getPublicClient(), /Invalid NEXT_PUBLIC_SUPABASE_URL/);
    assert.throws(() => getAdminClient(), /Invalid SUPABASE_URL/);

    process.env.NEXT_PUBLIC_SUPABASE_URL = 'https://example.supabase.co';
    process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY = 'anon-test-key';
    process.env.SUPABASE_SECRET_KEY = 'service-role-test-key';

    const pub = getPublicClient();
    assert.equal(typeof pub.from, 'function');

    const rateClient = getRateClient();
    assert.equal(typeof rateClient.from, 'function');

    const dosafeClient = getDosafeClient();
    assert.equal(typeof dosafeClient.from, 'function');
  } finally {
    if (prevUrl === undefined) delete process.env.NEXT_PUBLIC_SUPABASE_URL;
    else process.env.NEXT_PUBLIC_SUPABASE_URL = prevUrl;

    if (prevFallbackUrl === undefined) delete process.env.SUPABASE_URL;
    else process.env.SUPABASE_URL = prevFallbackUrl;

    if (prevAnon === undefined)
      delete process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY;
    else process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY = prevAnon;

    if (prevFallbackAnon === undefined) delete process.env.SUPABASE_ANON_KEY;
    else process.env.SUPABASE_ANON_KEY = prevFallbackAnon;

    if (prevService === undefined) delete process.env.SUPABASE_SECRET_KEY;
    else process.env.SUPABASE_SECRET_KEY = prevService;
  }
}

function testSeedingRiskPenalty(): void {
  // Importer and web share this term of the review risk (DOS/Rate#671).
  assert.equal(seedingRiskPenalty(0, 10), 0);
  assert.equal(seedingRiskPenalty(1, 4), 19);
  assert.equal(seedingRiskPenalty(1, 2), 38);
  assert.equal(seedingRiskPenalty(3, 5), SEEDING_RISK_MAX_PENALTY);
  assert.equal(seedingRiskPenalty(10, 10), 45);
  // Ratio rounded to three decimals first: 1/3 -> 0.333 -> 24.975 -> 25.
  assert.equal(seedingRiskPenalty(1, 3), 25);
  for (const bad of [NaN, Infinity, -1]) {
    assert.equal(seedingRiskPenalty(bad, 10), 0);
    assert.equal(seedingRiskPenalty(1, bad), 0);
  }
  assert.equal(seedingRiskPenalty(1, 0), 0);
  assert.equal(
    seedingRiskPenalty(20, 10),
    45,
    'more seeding than reviews is capped'
  );
}

function testPriceRules(): void {
  // One 1B VND ceiling for the schemas and the bait-price rule.
  assert.equal(rules.MAX_VALID_VND_PRICE, sharedDataRoot.MAX_VALID_VND_PRICE);
  assert.equal(
    rules.MAX_PLAUSIBLE_VND_PRICE,
    sharedDataRoot.MAX_VALID_VND_PRICE
  );
  // The rules ship on their own subpath, not the root export.
  assert.equal('plausibleOffers' in sharedDataRoot, false);

  assert.equal(
    rules.minimumListingPriceVnd(['iphone 16 pro max 256gb']),
    1_200_000
  );
  assert.equal(
    rules.minimumListingPriceVnd(['galaxy buds pro', 'https://shop.vn/x']),
    400_000
  );
  // A model number right after the name is still earbuds (DOS/Rate#1092).
  for (const title of [
    'galaxy buds3 pro',
    'Samsung Galaxy Buds2',
    'Huawei FreeBuds5i',
    'Huawei FreeBuds 5i',
    'Apple AirPods4',
    'https://shop.vn/samsung-galaxy-buds3-pro',
    'Samsung Galaxy Buds2Pro',
    'https://shop.vn/galaxy-buds3pro',
    'Apple AirPodsPro 2',
    'Sony WF1000XM5',
  ]) {
    assert.equal(rules.minimumListingPriceVnd([title]), 400_000, title);
  }
  // Glued tiers and a glued brand are earbuds; over-ear WH- headphones and
  // other devices keep the device floor (DOS/Rate#1116).
  for (const title of [
    'Samsung Galaxy BudsPro3',
    'Samsung Galaxy Buds Pro 3',
    'Huawei FreeBudsPro4',
    'Huawei FreeBuds5i',
    'Huawei FreeBuds 5i',
    'SamsungGalaxyBuds3',
    'Galaxy Buds3 Pro',
    'Galaxy Buds2Pro',
    'Sony WF-1000XM5',
    'Apple AirPods Pro 2',
    'AirPodsPro',
    'samsung:galaxy-buds3-pro:unknown',
  ]) {
    assert.equal(rules.minimumListingPriceVnd([title]), 400_000, title);
  }
  for (const title of [
    'Sony WH-1000XM5',
    'Sony WH-CH720N',
    'Samsung Galaxy S24',
    'Galaxy Watch7',
    'Samsung Galaxy Z Flip',
    'Buddha statue',
    'sony:wh-1000xm5:unknown',
  ]) {
    assert.equal(rules.minimumListingPriceVnd([title]), 1_200_000, title);
  }
  // Any brand glued to the name, two glued tiers and a digit after "Pro" are
  // earbuds; an over-ear title stays a device even with "tai nghe" in it
  // (DOS/Rate#1125).
  for (const title of [
    'PixelBudsPro2',
    'Google PixelBudsPro2',
    'HuaweiFreeBudsPro4',
    'HuaweiFreeBuds5i',
    'SonyWF1000XM5',
    'SonyWF-1000XM5',
    'AirPodsPro2',
    'Apple AirPodsPro2',
    'Buds3ProFE',
    'Samsung Galaxy Buds3ProFE',
    'XiaomiRedmiBuds5Pro',
    'SamsungBuds3',
    'OppoEncoBuds2',
    'pin 0.5Wh tai nghe',
  ]) {
    assert.equal(rules.minimumListingPriceVnd([title]), 400_000, title);
  }
  for (const title of [
    'Tai nghe Sony WH-1000XM5',
    'Tai nghe chụp tai Sony WH1000XM4',
    'Tai nghe Bluetooth Sony WH-CH720N',
    'SonyWH-XB910N tai nghe',
    'Tai nghe Sony WH 1000XM5',
    'Sony_WH-1000XM5 tai nghe',
    'Tai nghe Sony WH-L600',
    'Tai nghe Sony WH-RF400',
    'https://repairpods.vn/iphone-16',
    'https://shop.vn/tai-nghe-sony-wh-1000xm5',
    'Which phone',
  ]) {
    assert.equal(rules.minimumListingPriceVnd([title]), 1_200_000, title);
  }
  assert.equal(
    rules.minimumListingPriceVnd([
      'Tai nghe Sony WH-1000XM5',
      'https://shop.vn/tai-nghe-sony',
    ]),
    1_200_000,
    'an over-ear title wins over "tai-nghe" in the URL'
  );
  assert.equal(
    rules.minimumListingPriceVnd(['galaxy buds+']),
    400_000,
    'a "+" after the name is no word character'
  );
  assert.equal(
    rules.minimumListingPriceVnd(['sony', 'https://shop.vn/tai-nghe-sony']),
    400_000,
    'the URL alone can name earbuds'
  );
  assert.equal(
    rules.minimumListingPriceVnd(['budsy phone stand']),
    1_200_000,
    'whole words only'
  );

  // 500k is below 40% of the median of the other three (3.1M): flagged.
  const offers = [
    { id: 'a', price_current: 500_000 },
    { id: 'b', price_current: 3_000_000 },
    { id: 'c', price_current: 3_100_000 },
    { id: 'd', price_current: 9_000_000 },
  ];
  assert.deepEqual([...rules.implausiblyLowOfferIds(offers)], ['a']);
  assert.equal(rules.plausibleMinPrice(0, offers), 3_000_000);

  // Canonical offer-ID & unavailable bait helpers (DOS/Rate#1697).
  assert.equal(rules.normalizeOfferId('  bait-1\u0000  '), 'bait-1');
  assert.equal(rules.normalizeOfferId('shopee:12345.678'), 'shopee:12345.678');
  assert.equal(rules.normalizeOfferId('000'), '');
  assert.equal(rules.normalizeOfferId('..bad..'), '');
  assert.equal(rules.normalizeOfferId(':bad'), '');
  assert.equal(rules.normalizeOfferId('a::b'), '');
  const canonicalOffers = [
    { id: '  padded-bait\u0007 ', price_current: 500_000 },
    { id: 'shopee:99.1', price_current: 550_000 },
    { id: 'fpt', price_current: 3_032_000 },
    { id: 'tgdd', price_current: 3_140_000 },
  ];
  const canonicalBaitIds = rules.implausiblyLowOfferIds(canonicalOffers);
  assert.deepEqual([...canonicalBaitIds], ['padded-bait', 'shopee:99.1']);
  assert.equal(
    rules.hasImplausiblyLowOfferId(canonicalBaitIds, '  padded-bait\u0007 '),
    true
  );
  assert.equal(
    rules.isOfferImplausiblyLowAgainstInStock(
      {
        id: 'sold-out-bait',
        price_current: 500_000,
        availability: 'out_of_stock',
      },
      canonicalOffers,
      canonicalBaitIds
    ),
    true
  );
  assert.equal(
    rules.isOfferImplausiblyLowAgainstInStock(
      {
        id: 'sold-out-normal',
        price_current: 2_900_000,
        availability: 'out_of_stock',
      },
      canonicalOffers,
      canonicalBaitIds
    ),
    false
  );
  const uncanonicalInStock = [
    { id: '..bad..', price_current: 500_000 },
    { id: 'fpt', price_current: 3_032_000 },
    { id: 'tgdd', price_current: 3_140_000 },
  ];
  assert.equal(
    rules.isOfferImplausiblyLowAgainstInStock(
      uncanonicalInStock[0],
      uncanonicalInStock,
      rules.implausiblyLowOfferIds(uncanonicalInStock)
    ),
    true
  );
  for (const protoKey of [
    'constructor',
    'prototype',
    '__proto__',
    'toString',
    'valueOf',
  ]) {
    assert.equal(rules.normalizeOfferId(protoKey), '');
  }
  const perfInStock = Array.from({ length: 1500 }, (_, i) => ({
    id: `in-${i}`,
    price_current: 3_000_000 + i * 1_000,
    availability: 'in_stock',
  }));
  const perfBaitIds = rules.implausiblyLowOfferIds(perfInStock);
  const perfStart = Date.now();
  for (let i = 0; i < 1500; i++) {
    assert.equal(
      rules.isOfferImplausiblyLowAgainstInStock(
        perfInStock[i],
        perfInStock,
        perfBaitIds
      ),
      false
    );
    assert.equal(
      rules.isOfferImplausiblyLowAgainstInStock(
        {
          id: `out-${i}`,
          price_current: i === 0 ? 500_000 : 3_200_000,
          availability: 'out_of_stock',
        },
        perfInStock,
        perfBaitIds
      ),
      i === 0
    );
  }
  assert.ok(Date.now() - perfStart < 100);

  // One definition of the ceiling: the schemas re-export it, never redefine it.
  assert.doesNotMatch(
    readFileSync(
      new URL('../schemas/specs.schema.js', import.meta.url),
      'utf8'
    ),
    /MAX_VALID_VND_PRICE\s*=/
  );

  // Browser-safe: the compiled rules import only each other, so neither zod
  // nor Supabase can reach a client bundle through them.
  const dir = new URL('../rules/', import.meta.url);
  for (const file of readdirSync(dir).filter((f) => f.endsWith('.js'))) {
    const source = readFileSync(new URL(file, dir), 'utf8');
    // Static import/export statements (tsc emits them at column 0) and
    // dynamic import() calls; comments are not matched.
    const specifiers = [
      ...source.matchAll(/^(?:import|export)\b[^;]*?['"]([^'"]+)['"]/gm),
      ...source.matchAll(/\bimport\(\s*['"]([^'"]+)['"]/g),
    ].map((m) => m[1]);
    for (const specifier of specifiers) {
      assert.match(
        specifier ?? '',
        /^\.\/[\w-]+\.js$/,
        `rules/${file} imports ${specifier}`
      );
    }
  }
}

function testCategorySpecTemplates(): void {
  const phoneShaped = {
    ram_gb: 1,
    storage_gb: 64,
    screen_size_inch: 1,
    has_5g: true,
    specifications: {
      category_slug: 'x',
      display: { size_inch: 1, refresh_rate_hz: 60, ppi: 300 },
      hardware: { ram_gb: 1, storage_gb: 64, gpu: 'g', chipset: 'c' },
      camera: { main_camera: 'mic' },
      cellular: { has_5g: true, bands_5g: 'n78', bands_4g: 'LTE' },
      design: { biometrics: 'b', weight_g: 5 },
      connectivity: { bluetooth: '5.4', wlan: 'w', nfc: false },
      multimedia: { audio_features: 'ANC', headphone_jack_35mm: false },
      battery: { capacity_mah: 500 },
    },
    key_specs: {
      screen: 's',
      chip: 'c',
      camera: 'm',
      battery: 'b',
      storage: '64GB',
      ram: '1GB',
    },
  };

  // Phones and tablets, and any unknown slug, keep everything untouched.
  for (const slug of [
    'smartphones',
    'tablets',
    'laptops',
    undefined,
    null,
    'nope',
  ]) {
    assert.equal(
      rules.applyCategorySpecTemplate(slug, phoneShaped),
      phoneShaped
    );
    assert.equal(rules.getCategorySpecTemplate(slug).groups.length, 10);
  }

  // Earbuds: audio groups only, no screen, RAM, ROM, camera or cellular.
  const buds = rules.applyCategorySpecTemplate(' Earbuds ', phoneShaped);
  const budsSpecs = buds.specifications as unknown as Record<
    string,
    Record<string, unknown>
  >;
  assert.deepEqual(rules.getCategorySpecTemplate('earbuds').groups, [
    'multimedia',
    'battery',
    'connectivity',
    'hardware',
    'design',
    'availability',
    'regulatory',
  ]);
  assert.equal(buds.ram_gb, null);
  assert.equal(buds.storage_gb, null);
  assert.equal(buds.screen_size_inch, null);
  assert.equal(buds.has_5g, false);
  for (const group of ['display', 'camera', 'cellular']) {
    assert.equal(budsSpecs[group], undefined, `earbuds drop ${group}`);
  }
  assert.equal(budsSpecs.category_slug, 'x', 'non-group keys are kept');
  assert.deepEqual(budsSpecs.connectivity, { bluetooth: '5.4' });
  assert.deepEqual(budsSpecs.multimedia, { audio_features: 'ANC' });
  assert.deepEqual(budsSpecs.design, { weight_g: 5 });
  // The audio chip is the one hardware fact earbuds keep.
  assert.deepEqual(budsSpecs.hardware, { chipset: 'c' });
  const budsStored = rules.applyCategorySpecTemplate('earbuds', phoneShaped, {
    forStorage: true,
  });
  assert.deepEqual(budsStored, buds, 'earbuds store what they show');
  assert.deepEqual(buds.key_specs, { chip: 'c', battery: 'b' });

  // Smartwatches: the page shows no camera and no 5G; screen, storage and
  // LTE stay.
  const watch = rules.applyCategorySpecTemplate('smartwatches', phoneShaped);
  const watchSpecs = watch.specifications as unknown as Record<
    string,
    Record<string, unknown>
  >;
  assert.equal(watch.has_5g, false);
  assert.equal(watch.storage_gb, 64);
  assert.equal(watch.screen_size_inch, 1);
  assert.equal(watchSpecs.camera, undefined);
  assert.deepEqual(watchSpecs.cellular, { bands_4g: 'LTE' });
  assert.deepEqual(watchSpecs.hardware, {
    ram_gb: 1,
    storage_gb: 64,
    chipset: 'c',
  });
  assert.deepEqual(watch.key_specs, {
    screen: 's',
    chip: 'c',
    battery: 'b',
    storage: '64GB',
    ram: '1GB',
  });
  // Stored, a watch keeps its 5G facts: a few models (RedCap) do have 5G.
  const watchStored = rules.applyCategorySpecTemplate(
    'smartwatches',
    phoneShaped,
    { forStorage: true }
  );
  const watchStoredSpecs = watchStored.specifications as unknown as Record<
    string,
    Record<string, unknown>
  >;
  assert.equal(watchStored.has_5g, true);
  assert.deepEqual(
    watchStoredSpecs.cellular,
    phoneShaped.specifications.cellular
  );
  assert.equal(watchStoredSpecs.hardware?.gpu, 'g');
  assert.equal(watchStoredSpecs.camera, undefined);

  // The free-text network fields lose their 5G parts on the page only
  // (DOS/Rate#1166); a 5GHz Wi-Fi mention is not 5G.
  const lteWatch = {
    specifications: {
      cellular: {
        technology: 'LTE / 5G',
        data_speed: 'LTE Cat 4, 5G NR',
        sim_type: 'eSIM',
      },
      connectivity: { wlan: 'Wi-Fi 802.11 b/g/n, 5GHz' },
    },
  };
  const lteWatchShown = rules.applyCategorySpecTemplate(
    'smartwatches',
    lteWatch
  ).specifications as unknown as Record<string, Record<string, unknown>>;
  assert.deepEqual(lteWatchShown.cellular, {
    technology: 'LTE',
    data_speed: 'LTE Cat 4',
    sim_type: 'eSIM',
  });
  assert.deepEqual(
    lteWatchShown.connectivity,
    lteWatch.specifications.connectivity
  );
  assert.deepEqual(
    rules.applyCategorySpecTemplate('smartwatches', {
      specifications: { cellular: { technology: '5G' } },
    }).specifications,
    { cellular: {} }
  );
  assert.deepEqual(
    rules.applyCategorySpecTemplate('smartwatches', lteWatch, {
      forStorage: true,
    }).specifications,
    lteWatch.specifications
  );
  assert.equal(lteWatch.specifications.cellular.technology, 'LTE / 5G');
  // 5G qualifiers and bracketed notes go with it; other text stays.
  const shownTech = (technology: string) =>
    (
      rules.applyCategorySpecTemplate('smartwatches', {
        specifications: { cellular: { technology } },
      }).specifications as { cellular: { technology?: string } }
    ).cellular.technology;
  assert.equal(shownTech('HSPA, LTE-A, 5G SA/NSA/Sub6'), 'HSPA, LTE-A');
  assert.equal(shownTech('LTE / 5G NR Sub-6'), 'LTE');
  assert.equal(shownTech('LTE (5G RedCap)'), 'LTE');
  assert.equal(shownTech('5G-ready LTE'), 'LTE');
  assert.equal(shownTech('LTE (Cat 4) / 5G'), 'LTE (Cat 4)');
  assert.equal(shownTech('GSM / LTE'), 'GSM / LTE');
  assert.equal(
    shownTech(shownTech('HSPA, LTE-A, 5G SA/NSA/Sub6') ?? ''),
    'HSPA, LTE-A'
  );
  assert.equal(
    (
      rules.applyCategorySpecTemplate('smartwatches', {
        specifications: { cellular: { sim_type: 'eSIM (5G)' } },
      }).specifications as { cellular: { sim_type?: string } }
    ).cellular.sim_type,
    'eSIM'
  );

  // Idempotent, never mutates the input, and leaves absent columns absent.
  assert.deepEqual(rules.applyCategorySpecTemplate('earbuds', buds), buds);
  assert.equal(phoneShaped.ram_gb, 1);
  assert.equal(phoneShaped.specifications.display.size_inch, 1);
  assert.equal(
    'ram_gb' in rules.applyCategorySpecTemplate('earbuds', { has_5g: true }),
    false
  );

  const watchTemplate = rules.getCategorySpecTemplate('smartwatches');
  assert.equal(
    rules.specFieldApplies(watchTemplate, 'cellular', 'has_5g'),
    false
  );
  assert.equal(
    rules.specFieldApplies(watchTemplate, 'cellular', 'technology'),
    true
  );
  assert.equal(
    rules.specFieldApplies(watchTemplate, 'camera', 'main_camera'),
    false
  );

  // Prototype keys fall back to PHONE_TEMPLATE without throwing (#1813).
  const phoneTemplate = rules.getCategorySpecTemplate('smartphones');
  for (const protoSlug of [
    '__proto__',
    'constructor',
    'toString',
    'valueOf',
    'hasOwnProperty',
    '  __PROTO__  ',
    'Constructor',
  ]) {
    assert.equal(rules.getCategorySpecTemplate(protoSlug), phoneTemplate);
    assert.equal(
      rules.applyCategorySpecTemplate(protoSlug, phoneShaped),
      phoneShaped
    );
    assert.equal(
      rules.applyCategorySpecTemplate(protoSlug, phoneShaped, {
        forStorage: true,
      }),
      phoneShaped
    );
    assert.equal(
      rules.specFieldApplies(
        rules.getCategorySpecTemplate(protoSlug),
        'camera',
        'main_camera'
      ),
      true
    );
  }
  assert.equal(
    rules.specFieldApplies(
      watchTemplate,
      '__proto__' as rules.SpecGroupKey,
      'toString'
    ),
    false
  );
  assert.equal(
    rules.specFieldApplies(
      watchTemplate,
      'constructor' as rules.SpecGroupKey,
      'name'
    ),
    false
  );
  const protoSpecsPayload = JSON.parse(
    '{"__proto__":{"cellular":{"technology":"5G"}},"multimedia":{"audio_features":"ANC"}}'
  ) as Record<string, unknown>;
  const protoBuds = rules.applyCategorySpecTemplate('earbuds', {
    specifications: protoSpecsPayload,
  });
  assert.equal(
    Object.getPrototypeOf(protoBuds.specifications),
    Object.prototype
  );
  assert.equal(
    Object.prototype.hasOwnProperty.call(protoBuds.specifications, 'cellular'),
    false
  );
  const shadowedSpecs = {
    hasOwnProperty: 'not-a-fn',
    cellular: { technology: 'LTE / 5G' },
  };
  const shadowedWatch = rules.applyCategorySpecTemplate('smartwatches', {
    specifications: shadowedSpecs,
  });
  assert.deepEqual(
    (shadowedWatch.specifications as { cellular: unknown }).cellular,
    { technology: 'LTE' }
  );
  const nestedProtoHardware = JSON.parse(
    '{"hardware":{"__proto__":{"gpu":"x"},"chipset":"H2"}}'
  ) as Record<string, unknown>;
  const nestedProtoBuds = rules.applyCategorySpecTemplate('earbuds', {
    specifications: nestedProtoHardware,
  });
  const nestedHw = (
    nestedProtoBuds.specifications as { hardware: Record<string, unknown> }
  ).hardware;
  assert.equal(Object.getPrototypeOf(nestedHw), Object.prototype);
  assert.equal(nestedHw.gpu, undefined);
  assert.equal(nestedHw.chipset, 'H2');
  assert.equal(rules.applyCategorySpecTemplate('earbuds', null as never), null);
  assert.equal(rules.applyCategorySpecTemplate('earbuds', 123 as never), 123);
  assert.deepEqual(
    rules.applyCategorySpecTemplate('earbuds', phoneShaped, null as never),
    buds
  );
  assert.equal(
    rules.specFieldApplies(null as never, 'camera', 'main_camera'),
    false
  );
}

function assertRoundTrip(modelKey: string): void {
  const parts = sharedDataRoot.splitModelKey(modelKey);
  assert.ok(parts, `splitModelKey must parse ${modelKey}`);
  const segments = modelKey.split(':');
  assert.equal(parts.itemKey, `${segments[0]}:${segments[1]}`, modelKey);
  assert.equal(parts.variantKey, segments[2], modelKey);
  assert.equal(
    sharedDataRoot.composeModelKey(parts.itemKey, parts.variantKey),
    modelKey
  );
  assert.equal(sharedDataRoot.isItemKey(parts.itemKey), true, modelKey);
  assert.equal(sharedDataRoot.isVariantKey(parts.variantKey), true, modelKey);
}

function testItemVariantKeys(): void {
  const {
    splitModelKey,
    composeModelKey,
    isModelKey,
    isItemKey,
    isVariantKey,
    isSizedVariantKey,
    UNKNOWN_VARIANT_KEY,
    ItemSchema,
    VariantSchema,
    VariantSourceSchema,
    ItemKeySchema,
    VariantKeySchema,
    ModelKeySchema,
  } = sharedDataRoot;

  // Exported from the root entry and from the zod-free rules entry.
  assert.equal(rules.splitModelKey, splitModelKey);
  assert.equal(rules.composeModelKey, composeModelKey);

  // Every key form the normalizer emits today (design doc 4.2).
  const forms: Array<[string, string, string]> = [
    ['apple:iphone-17-pro:256gb', 'apple:iphone-17-pro', '256gb'],
    ['apple:iphone-17-pro-max:1024gb', 'apple:iphone-17-pro-max', '1024gb'],
    // Apple screen / case size stays in the Item (#1113, #1124).
    ['apple:ipad-pro-m5-11:256gb', 'apple:ipad-pro-m5-11', '256gb'],
    ['apple:ipad-pro-m5-13:1024gb', 'apple:ipad-pro-m5-13', '1024gb'],
    ['apple:watch-series-11-46mm:64gb', 'apple:watch-series-11-46mm', '64gb'],
    // Storage not stated, and earbuds / sizeless watches (single variant).
    ['apple:iphone-18-pro:unknown', 'apple:iphone-18-pro', 'unknown'],
    ['apple:airpods-pro-2:unknown', 'apple:airpods-pro-2', 'unknown'],
    ['samsung:galaxy-buds3-pro:unknown', 'samsung:galaxy-buds3-pro', 'unknown'],
    ['garmin:fenix-8:unknown', 'garmin:fenix-8', 'unknown'],
    // Literal legacy / future variant keys (design doc 4.2).
    [
      'samsung:galaxy-buds-3-pro:standard',
      'samsung:galaxy-buds-3-pro',
      'standard',
    ],
    [
      'apple:ipad-air-m3-11:256gb-cellular',
      'apple:ipad-air-m3-11',
      '256gb-cellular',
    ],
    [
      'samsung:galaxy-s26-ultra:256gb-16gbram',
      'samsung:galaxy-s26-ultra',
      '256gb-16gbram',
    ],
    // A dot is allowed in the model segment (design doc 7.3), although
    // today's slugify strips it.
    ['xiaomi:redmi-note-14.5:128gb', 'xiaomi:redmi-note-14.5', '128gb'],
    // slugify keeps `_` (it strips [^\w-]), including at the start.
    ['asus:vivobook-x1504_va:512gb', 'asus:vivobook-x1504_va', '512gb'],
    ['samsung:_galaxy-s25:256gb', 'samsung:_galaxy-s25', '256gb'],
  ];
  for (const [modelKey, itemKey, variantKey] of forms) {
    assert.deepEqual(splitModelKey(modelKey), { itemKey, variantKey });
    assert.equal(composeModelKey(itemKey, variantKey), modelKey);
    assertRoundTrip(modelKey);
  }

  // Every three-part key literal in the importer's normalizer fixtures.
  const fixtureDir = new URL(
    '../../../../apps/importer/src/shopee/__tests__/',
    import.meta.url
  );
  const fixtureKeys = new Set<string>();
  for (const file of readdirSync(fixtureDir)) {
    if (!/\.(ts|mjs)$/.test(file)) continue;
    const source = readFileSync(new URL(file, fixtureDir), 'utf8');
    for (const m of source.matchAll(
      // Wider than the key shape (upper case), so a fixture key the helpers
      // would reject fails here instead of being skipped. The brand must
      // start with a letter or `_`, which leaves out ISO timestamps.
      /['"`]([A-Za-z_][\w-]*:[\w.-]+:[\w.-]+)['"`]/g
    )) {
      fixtureKeys.add(m[1] ?? '');
    }
  }
  assert.ok(
    fixtureKeys.size >= 100,
    `expected the importer fixtures to hold 100+ keys, found ${fixtureKeys.size}`
  );
  for (const modelKey of fixtureKeys) assertRoundTrip(modelKey);

  // Not in the brand:model:variant shape: not parsed, not composed.
  for (const bad of [
    '',
    'apple_iphone_16',
    'other:key',
    'khc:legacy',
    'a:b:c:d',
    'Apple:iphone-17:256gb',
    'apple::256gb',
    ':iphone-17:256gb',
    'apple:iphone-17:',
    'apple:-iphone:256gb',
    'apple:iphone 17:256gb',
    // Empty model segment, as the normalizer emits for a title with no model.
    'samsung::unknown',
    'khac::256gb',
    'apple:iphone-17:256GB',
    `apple:${'x'.repeat(200)}:256gb`,
  ]) {
    assert.equal(splitModelKey(bad), null, bad);
    assert.equal(isModelKey(bad), false, bad);
    assert.equal(ModelKeySchema.safeParse(bad).success, false, bad);
  }
  assert.equal(splitModelKey(undefined as unknown as string), null);
  assert.throws(() => composeModelKey('apple', '256gb'), RangeError);
  assert.throws(
    () => composeModelKey('apple:iphone-17:256gb', '256gb'),
    RangeError
  );
  assert.throws(() => composeModelKey('apple:iphone-17', ''), RangeError);
  assert.throws(() => composeModelKey('apple:iphone-17', '256:gb'), RangeError);
  assert.throws(
    () => composeModelKey(`apple:${'x'.repeat(190)}`, '1024gb'),
    RangeError
  );
  assert.equal(isItemKey('apple:ipad-pro-m5-11'), true);
  assert.equal(isItemKey('apple:ipad-pro-m5-11:256gb'), false);
  assert.equal(isVariantKey('256gb-cellular'), true);
  assert.equal(isVariantKey('256gb:x'), false);
  assert.equal(ItemKeySchema.safeParse('apple:ipad-pro-m5-11').success, true);
  assert.equal(ItemKeySchema.safeParse('apple').success, false);
  assert.equal(VariantKeySchema.safeParse('unknown').success, true);
  assert.equal(VariantKeySchema.safeParse('').success, false);

  // Only a stated storage size makes an Item multi-size (design doc 4.2).
  for (const sized of ['8gb', '64gb', '256gb', '1024gb', '1tb']) {
    assert.equal(isSizedVariantKey(sized), true, sized);
  }
  for (const other of [
    UNKNOWN_VARIANT_KEY,
    'standard',
    '256gb-cellular',
    'gb',
    '',
  ]) {
    assert.equal(isSizedVariantKey(other), false, other);
  }
  assert.equal(UNKNOWN_VARIANT_KEY, 'unknown');

  const id = '018f3b2c-1a2b-4c3d-8e4f-5a6b7c8d9e0f';
  const item = ItemSchema.parse({
    id,
    item_key: 'apple:ipad-pro-m5-11',
    slug: 'apple-ipad-pro-m5-11',
    name: 'Apple iPad Pro M5 11',
    brand: 'Apple',
    model: 'iPad Pro M5 11',
  });
  assert.equal(item.status, 'draft');
  assert.equal(item.min_price, 0);
  assert.equal(item.unknown_variant_listing_count, 0);
  assert.deepEqual(item.specifications, {});
  // Legacy keys still get an Item (design doc 4.3): no shape check on rows.
  assert.equal(
    ItemSchema.safeParse({ ...item, item_key: 'khc:legacy-thing' }).success,
    true
  );
  assert.equal(
    ItemSchema.safeParse({ ...item, status: 'hidden' }).success,
    false
  );
  assert.equal(
    ItemSchema.safeParse({ ...item, average_rating: 6 }).success,
    false
  );

  const variant = {
    id,
    brand: 'Apple',
    model: 'iPad Pro M5 11',
    model_key: 'apple:ipad-pro-m5-11:256gb',
    name: 'Apple iPad Pro M5 11 256GB',
    slug: 'apple-ipad-pro-m5-11-256gb',
    item_id: id,
    variant_key: '256gb',
    sort_order: 1,
  };
  assert.equal(VariantSchema.parse(variant).variant_key, '256gb');
  // Before the backfill both links may be missing.
  assert.equal(
    VariantSchema.safeParse({ ...variant, item_id: null, variant_key: null })
      .success,
    true
  );
  // model_key = item_key:variant_key must hold.
  assert.equal(
    VariantSchema.safeParse({ ...variant, variant_key: '512gb' }).success,
    false
  );
  assert.equal(
    VariantSchema.safeParse({ ...variant, sort_order: 40000 }).success,
    false
  );

  assert.deepEqual(VariantSourceSchema.options, [
    'title',
    'sku',
    'single_size',
    'single_variant',
    'manual',
    'legacy',
  ]);
}

function testLlmReviewSummaryScope(): void {
  // Qualitative text is kept, after the one-listing scope prefix, once.
  const plain = 'Pin trâu, camera đêm tốt, máy hơi nóng khi chơi game 2 tiếng.';
  const scoped = scopeLlmReviewSummary(`  ${plain}
`);
  assert.equal(scoped, `${LLM_REVIEW_SUMMARY_PREFIX}${plain}`);
  assert.ok(isScopedLlmReviewSummary(scoped));
  assert.equal(scopeLlmReviewSummary(scoped), scoped, 'never prefixed twice');
  // Spec numbers are not claims.
  for (const ok of [
    'Pin 5000mAh, sạc 65W, RAM 8GB, màn 120Hz, dùng 6 tháng vẫn ổn.',
    'Pin còn 90% sau 1 năm.',
    'Sạc từ 0 lên 100% trong 1 tiếng.',
    'Có 2 điểm trừ: nóng và nặng.',
    '1 lượt sạc dùng 2 ngày.',
    'Shop hỗ trợ 24/7.',
    'Giao ngày 28/10 đúng hẹn.',
    'Máy dùng được cho 2 người.',
    'Pin trung bình 2 ngày.',
    'Camera 50MP chụp đẹp, dùng 2 năm chưa lỗi.',
    'Pin dùng được 2/3 ngày.',
    'Pin tụt 10% sau một giờ.',
    'Màn hình có 1000 điểm ảnh bị lỗi.',
    'Máy hỗ trợ 2 sao lưu tự động.',
    'Người mua cho biết pin tụt 10% sau một giờ.',
    'Khách khen pin còn 90% sau một năm.',
    'Màn hình có 2 điểm chết.',
    'Có 2 điểm sáng: pin và camera.',
    'Giao hàng ngày 5/10 đúng hẹn.',
    'Pin dùng được 3/5 ngày.',
  ]) {
    assert.equal(hasReviewScoreClaim(ok), false, ok);
  }
  // Scores, shares and counts (vi and en) are claims: never stored or shown.
  for (const claim of [
    'Đạt 4.8/5.',
    '4,8 trên 5 điểm.',
    'Được chấm 5 sao.',
    '5★ từ người mua.',
    '90% khen pin.',
    'Có 120 đánh giá tích cực.',
    '30 người mua phàn nàn.',
    'Điểm trung bình cao.',
    'Điểm JReviews có trọng số tốt.',
    'Rated 4.7 out of 5.',
    '120 reviews praise the battery.',
    'Weighted score is high.',
    'Đánh giá trung bình 4.8.',
    'Điểm 4,8.',
    'Rated 4.7.',
    'Score of 4.7.',
    'Average of 4.7.',
    '80 phần trăm người mua khen pin.',
    '30 khách hàng phàn nàn.',
    'Trong 120 bài đánh giá, nhiều người khen.',
    '50 phản hồi tích cực.',
    'Hầu hết đều cho năm sao.',
    'Most buyers gave five stars.',
    '4.8 🌟.',
    'Đạt 9/10.',
    'Có 30 người khen pin.',
    '95% các khách hàng hài lòng.',
    'Được đánh giá 4.8.',
    'Chấm 4/5.',
    '85/100 điểm.',
    'rating 4.8',
    'điểm 9',
    'hơn trăm người khen pin.',
    'Hàng nghìn đánh giá tốt.',
    'Hundreds of buyers like it.',
    '95 percent of buyers are satisfied.',
    '95 phần trăm người mua hài lòng.',
    '４.８⭐',
    '4​.8/5',
  ]) {
    assert.equal(hasReviewScoreClaim(claim), true, claim);
    assert.equal(scopeLlmReviewSummary(claim), null, claim);
  }
  assert.equal(
    scopeLlmReviewSummary(`${LLM_REVIEW_SUMMARY_PREFIX}Đạt 4.8/5.`),
    null,
    'a scoped row is checked too'
  );
  for (const empty of [
    null,
    undefined,
    '',
    '   ',
    42,
    LLM_REVIEW_SUMMARY_PREFIX,
  ]) {
    assert.equal(scopeLlmReviewSummary(empty), null);
  }
  const long = scopeLlmReviewSummary('Máy dùng tốt. '.repeat(100))!;
  assert.ok(long.length <= 600 && long.endsWith('…'));
  const emoji = scopeLlmReviewSummary('😀'.repeat(400))!;
  // A pair cut in half upstream: the lone half is dropped.
  const loneHigh = scopeLlmReviewSummary(
    `${LLM_REVIEW_SUMMARY_PREFIX}a${'😀'.repeat(10)}${String.fromCharCode(0xd83d)}`
  )!;
  const lastUnit = loneHigh.charCodeAt(loneHigh.length - 1);
  assert.ok(
    !(lastUnit >= 0xd800 && lastUnit <= 0xdbff),
    'a cut-off pair is dropped'
  );
  const beforeEllipsis = emoji.charCodeAt(emoji.length - 2);
  assert.ok(emoji.length <= 600 && emoji.endsWith('…'));
  assert.ok(
    !(beforeEllipsis >= 0xd800 && beforeEllipsis <= 0xdbff),
    'no lone surrogate'
  );
  assert.equal(
    scopeLlmReviewSummary(
      `${LLM_REVIEW_SUMMARY_PREFIX}${LLM_REVIEW_SUMMARY_PREFIX}Pin tốt.`
    ),
    `${LLM_REVIEW_SUMMARY_PREFIX}Pin tốt.`,
    'repeated prefixes collapse to one'
  );
}

function testRatingCriteriaAndReviewForm(): void {
  // D1: every list is weighted to 100, with unique keys, all three locale
  // labels (vi, en, cs) and exactly one required criterion (#1837).
  for (const slug of rules.RATING_CRITERIA_ALL_CATEGORIES) {
    const criteria = rules.getRatingCriteria(slug);
    assert.equal(
      criteria.reduce((sum, criterion) => sum + criterion.weight, 0),
      100,
      slug
    );
    assert.equal(new Set(criteria.map((cr) => cr.key)).size, criteria.length);
    for (const criterion of criteria) {
      assert.ok(
        criterion.label.vi.trim() &&
          criterion.label.en.trim() &&
          criterion.label.cs.trim(),
        `${slug}:${criterion.key} must have vi, en and cs labels`
      );
      for (const [loc, text] of Object.entries(criterion.label)) {
        assert.doesNotMatch(
          text,
          /[\u2013\u2014]/,
          `${slug}:${criterion.key}:${loc} must not contain en/em dashes`
        );
      }
      assert.ok(criterion.weight > 0, criterion.key);
    }
    assert.equal(criteria.filter((cr) => cr.required).length, 1, slug);
  }
  assert.equal(rules.RATING_CRITERIA_VERSION, 1);

  // Exact keys, weights, specGroups and required flags per category (#1837).
  const snap = (slug: string, version?: number) =>
    rules
      .getRatingCriteria(slug, version)
      .map(
        (cr) =>
          `${cr.key}:${cr.weight}:${cr.specGroup ?? '-'}:${cr.required ? 1 : 0}`
      );
  // The version 1 lists of the categories DOS/Rate#2065 rebuilt, still
  // resolved for reviews written with them (the lists below are version 1).
  assert.deepEqual(snap('smartphones', 1), [
    'performance:20:hardware:0',
    'camera:20:camera:0',
    'battery:20:battery:0',
    'display:15:display:0',
    'design:10:design:0',
    'value:15:-:1',
  ]);
  assert.deepEqual(snap('tablets', 1), [
    'display:20:display:0',
    'performance:20:hardware:0',
    'battery:15:battery:0',
    'sound:10:multimedia:0',
    'software:10:-:0',
    'design:10:design:0',
    'value:15:-:1',
  ]);
  assert.deepEqual(snap('laptops', 1), [
    'performance:25:hardware:0',
    'display:15:display:0',
    'battery:15:battery:0',
    'keyboard:10:-:0',
    'thermals:10:hardware:0',
    'design:10:design:0',
    'value:15:-:1',
  ]);
  assert.deepEqual(snap('smartwatches'), [
    'health:25:-:0',
    'battery:20:battery:0',
    'design:15:design:0',
    'apps:15:connectivity:0',
    'display:10:display:0',
    'value:15:-:1',
  ]);
  assert.deepEqual(snap('earbuds', 1), [
    'sound:30:multimedia:0',
    'anc:15:multimedia:0',
    'battery:15:battery:0',
    'comfort:15:design:0',
    'calls:10:multimedia:0',
    'value:15:-:1',
  ]);
  assert.deepEqual(snap('services', 1), [
    'service_quality:35:-:0',
    'price:25:-:1',
    'attitude:20:-:0',
    'speed:20:-:0',
  ]);

  // Czech labels and locale helper (#1837).
  assert.deepEqual(
    rules.getRatingCriteria('earbuds').map((cr) => cr.label.cs),
    [
      'Kvalita zvuku',
      'Potlačení hluku',
      'Pohodlí při nošení',
      'Baterie',
      'Mikrofon a hovory',
      'Konektivita a funkce',
      'Poměr cena / výkon',
    ]
  );
  const sampleCrit = rules
    .getRatingCriteria('smartphones')
    .find((cr) => cr.key === 'performance')!;
  assert.equal(rules.getRatingCriterionLabel(sampleCrit, 'vi'), 'Hiệu năng');
  assert.equal(rules.getRatingCriterionLabel(sampleCrit, 'vi-VN'), 'Hiệu năng');
  assert.equal(rules.getRatingCriterionLabel(sampleCrit, 'en'), 'Performance');
  assert.equal(
    rules.getRatingCriterionLabel(sampleCrit, 'en-US'),
    'Performance'
  );
  assert.equal(rules.getRatingCriterionLabel(sampleCrit, 'cs'), 'Výkon');
  assert.equal(rules.getRatingCriterionLabel(sampleCrit, 'cs-CZ'), 'Výkon');
  assert.equal(
    rules.getRatingCriterionLabel(sampleCrit, '\u0000cs-CZ  '),
    'Výkon'
  );
  assert.equal(rules.getRatingCriterionLabel(sampleCrit, 'fr'), 'Performance');
  assert.equal(rules.getRatingCriterionLabel(sampleCrit, null), 'Hiệu năng');
  assert.equal(
    rules.getRatingCriterionLabel(sampleCrit, undefined),
    'Hiệu năng'
  );
  assert.equal(rules.getRatingCriterionLabel(sampleCrit, ''), 'Hiệu năng');
  assert.equal(rules.getRatingCriterionLabel(sampleCrit, '   '), 'Hiệu năng');
  assert.equal(rules.RATING_CRITERION_KEYS.length, 85);
  for (const key of rules.RATING_CRITERION_KEYS) {
    assert.equal(rules.isRatingCriterionKey(key), true, key);
  }
  for (const bad of ['screen', '__proto__', 'constructor', '', null, 5]) {
    assert.equal(rules.isRatingCriterionKey(bad), false, String(bad));
  }
  // Earbuds rate sound, not a display; an unknown category rates as a phone.
  const earbudKeys = rules.getRatingCriteria('earbuds').map((cr) => cr.key);
  assert.ok(earbudKeys.includes('sound') && !earbudKeys.includes('display'));
  assert.deepEqual(
    rules.getRatingCriteria('printers'),
    rules.getRatingCriteria('smartphones')
  );
  assert.deepEqual(
    rules.getRatingCriteria(null),
    rules.getRatingCriteria('smartphones')
  );

  // The review star is the weighted average, at one decimal: a phone with
  // performance 5 (20), camera 4 (20), battery 3 (20), display 5 (15),
  // design 4 (10) and value 4 (15) is 415 / 100 = 4.15, shown as 4.2.
  const phone = {
    performance: 5,
    camera: 4,
    battery: 3,
    display: 5,
    design: 4,
    value: 4,
  };
  assert.equal(rules.weightedReviewStar('smartphones', phone, 1), 4.2);
  // Skipped criteria leave the weights of the rated ones: (5*20 + 4*15) / 35.
  assert.equal(
    rules.weightedReviewStar('smartphones', { performance: 5, value: 4 }, 1),
    4.6
  );
  // Unknown keys and bad stars are ignored; nothing valid gives null.
  assert.equal(
    rules.weightedReviewStar('smartphones', { screen: 5, value: 7 }, 1),
    null
  );
  assert.equal(rules.weightedReviewStar('earbuds', {}), null);

  // D5: up to two criteria skipped, value never; stars 1-5 in half steps.
  assert.deepEqual(rules.validateCriteriaRatings('smartphones', phone, 1), []);
  assert.deepEqual(
    rules.validateCriteriaRatings(
      'smartphones',
      {
        performance: 4.5,
        camera: 4,
        battery: 3,
        display: 5,
        value: 4,
      },
      1
    ),
    []
  );
  assert.deepEqual(
    rules.validateCriteriaRatings(
      'smartphones',
      {
        performance: 5,
        camera: 4,
        battery: 3,
        display: 5,
        design: 4,
      },
      1
    ),
    [{ kind: 'missing_required', key: 'value' }]
  );
  assert.deepEqual(
    rules.validateCriteriaRatings(
      'smartphones',
      {
        performance: 5,
        camera: 4,
        value: 4,
      },
      1
    ),
    [{ kind: 'too_many_skipped', skipped: 3 }]
  );
  assert.deepEqual(
    rules.validateCriteriaRatings('earbuds', {
      sound: 5,
      anc: 4.3,
      battery: 0,
      comfort: 5,
      screen: 4,
      value: 4,
    }),
    [
      { kind: 'bad_star', key: 'anc' },
      { kind: 'bad_star', key: 'battery' },
      { kind: 'unknown_key', key: 'screen' },
    ]
  );
  assert.deepEqual(
    rules.validateCriteriaRatings('services', {
      service_quality: 5,
      attitude: 4,
      speed: 4,
    }),
    [{ kind: 'missing_required', key: 'price' }]
  );

  // Legacy five keys map per category; a key with no counterpart is dropped
  // and nothing is inferred for the new criteria.
  const legacy = {
    screen: 4.3,
    performance: 5,
    camera: 4,
    battery: 3,
    value: 4,
  };
  assert.deepEqual(rules.mapLegacyCriteriaRatings('smartphones', legacy), {
    display: 4.3,
    performance: 5,
    camera: 4,
    battery: 3,
    value: 4,
  });
  assert.deepEqual(rules.mapLegacyCriteriaRatings('earbuds', legacy), {
    sound: 4.3,
    anc: 4,
    battery: 3,
    value: 4,
  });
  assert.deepEqual(rules.mapLegacyCriteriaRatings('smartwatches', legacy), {
    display: 4.3,
    battery: 3,
    value: 4,
  });
  assert.deepEqual(
    rules.mapLegacyCriteriaRatings('laptops', { screen: 9, value: 'x' }),
    {}
  );

  // D5 text: verdict, pros and cons.
  const review = {
    verdict: 'Hợp người chơi game, ai cần sạc nhanh nên cân nhắc.',
    pros: ['Chơi game mượt, ít nóng', 'Ảnh đêm rõ'],
    cons: ['Sạc chậm so với máy cùng giá'],
  };
  assert.deepEqual(rules.validateReviewText(review), []);
  assert.deepEqual(
    rules.validateReviewText({ verdict: 'Tốt', pros: [], cons: [] }),
    [
      { kind: 'verdict_length', length: 3 },
      { kind: 'points_count', list: 'pros', count: 0 },
      { kind: 'points_count', list: 'cons', count: 0 },
    ]
  );
  for (const dodge of [
    'Không có',
    'không có gì để chê',
    'Chưa thấy',
    'Hiện tại chưa thấy nhược điểm nào',
    'ko co',
    'Không có điểm trừ',
    'None.',
    '...',
    // Reviews of #1548.
    'Không có nhược điểm nào cả',
    'chua co nhuoc diem nao het',
    'Không có gì đáng chê',
    'không chê được gì',
    'Ko có gì để chê nha',
    'không có ạ',
    'Chả có gì',
    'Khum có',
    'kcj',
    'Chưa phát hiện ra',
    'Chưa gặp vấn đề gì',
    'Không có gì để phàn nàn',
    'Mọi thứ đều ổn',
    'no complaints',
    '10/10',
    'aaaaa',
    'Khô​ng có',
    'ＫＨÔＮＧ CÓ',
    // Round 2 of #1548.
    'Mình không thấy gì để chê',
    'Em chưa thấy gì',
    'Không có gì chê',
    'Không có điểm gì để chê',
    'Không có gì để nói',
    'Không có ý kiến',
    'Rất tốt',
    'Everything is fine',
    'hong co',
  ]) {
    assert.ok(rules.isEvasiveCon(dodge), dodge);
  }
  for (const real of [
    'Giá hơi cao',
    'Không có củ sạc trong hộp',
    'Chưa có bản màu xanh',
    'Không chống nước',
    'Không có jack 3.5mm',
    'Chưa hỗ trợ eSIM',
    'Pin không trâu',
    'Không có NFC',
    'Chưa có gì nổi bật',
    'K có sạc',
    // Round 2 of #1548: other diacritics are other words.
    'Hỏng hết',
    'Hỏng luôn',
    'Vẫn hỏng',
    'Không gập',
    'Chưa có lời',
    'Không có lõi',
    'Mọi thứ đều ồn',
    'Chả cá',
  ]) {
    assert.ok(!rules.isEvasiveCon(real), real);
  }
  assert.deepEqual(
    rules.validateReviewText({
      ...review,
      pros: ['Màn đẹp, sáng', 'màn đẹp sáng'],
      cons: ['Không có gì', 'Màn đẹp, sáng!'],
    }),
    [
      { kind: 'duplicate_point', list: 'pros', index: 1 },
      { kind: 'evasive_con', index: 0 },
      { kind: 'pro_and_con', index: 1 },
    ]
  );
  assert.deepEqual(
    rules.validateReviewText({
      ...review,
      pros: ['Tốt', 'x'.repeat(151), 'a', 'b1234', 'c1234', 'd1234'],
    }),
    [
      { kind: 'points_count', list: 'pros', count: 6 },
      { kind: 'point_length', list: 'pros', index: 0 },
      { kind: 'point_length', list: 'pros', index: 1 },
      { kind: 'point_length', list: 'pros', index: 2 },
    ]
  );
  // Reviews of #1548: lines with no words, lengths as the writer sees them
  // (three emoji are 3, a decomposed "Pin ổn" is 6),
  // diacritics kept when comparing, and malformed bodies that never throw.
  assert.deepEqual(
    rules.validateReviewText({
      verdict: '.'.repeat(25),
      pros: ['!!!!!!', '🔥🔥🔥🔥🔥', 'Màn hình sắc nét'],
      cons: ['Màn hình sạc nét'],
    }),
    [
      { kind: 'no_content', list: 'verdict', index: 0 },
      { kind: 'no_content', list: 'pros', index: 0 },
      { kind: 'no_content', list: 'pros', index: 1 },
    ]
  );
  assert.deepEqual(
    rules.validateReviewText({
      ...review,
      pros: ['😀😀😀', 'Pin ổn'.normalize('NFD')],
    }),
    [{ kind: 'point_length', list: 'pros', index: 0 }]
  );
  assert.deepEqual(
    rules.validateReviewText(
      null as unknown as Parameters<typeof rules.validateReviewText>[0]
    ),
    [
      { kind: 'verdict_length', length: 0 },
      { kind: 'points_count', list: 'pros', count: 0 },
      { kind: 'points_count', list: 'cons', count: 0 },
    ]
  );

  // Reviews of #1548: prototype keys are not categories or ratings, null is a
  // skipped criterion, and legacy 0.1-step stars count in the review star.
  for (const slug of ['toString', '__proto__', 'constructor']) {
    assert.deepEqual(
      rules.getRatingCriteria(slug),
      rules.getRatingCriteria('smartphones'),
      slug
    );
    assert.equal(rules.hasRatingCriteria(slug), false, slug);
    assert.deepEqual(
      rules.validateCriteriaRatings(slug, phone),
      [],
      `validate ${slug}`
    );
    assert.deepEqual(
      rules.mapLegacyCriteriaRatings(slug, { value: 5 }),
      { value: 5 },
      `legacy ${slug}`
    );
  }
  assert.equal(rules.hasRatingCriteria('earbuds'), true);
  assert.equal(rules.hasRatingCriteria('service'), false);
  assert.equal(
    rules.weightedReviewStar(
      'smartphones',
      Object.create({ value: 5 }) as Record<string, number>
    ),
    null
  );
  assert.deepEqual(
    rules.validateCriteriaRatings(
      'smartphones',
      {
        ...phone,
        design: null,
        camera: null,
      },
      1
    ),
    []
  );
  const legacyStars = rules.mapLegacyCriteriaRatings('smartphones', {
    screen: 1.3,
    performance: 5,
    camera: 5,
    battery: 5,
    value: 5,
  });
  // (1.3*15 + 5*20 + 5*20 + 5*20 + 5*15) / 90 = 394.5 / 90 = 4.38.
  assert.equal(rules.weightedReviewStar('smartphones', legacyStars), 4.4);
  // An oversized con is never a dodge and is checked in linear time.
  const started = Date.now();
  assert.ok(!rules.isEvasiveCon('khong ' + 'gi '.repeat(50_000) + 'x'));
  assert.ok(Date.now() - started < 1000, 'linear on an oversized con');
  // Emoji marks and flag tags are invisible: "☺️" leaves no mark behind, so
  // the dodge is caught, and "Pin tốt ❤️" is "Pin tốt" twice.
  assert.ok(rules.isEvasiveCon('Không có gì ☺️'));
  assert.ok(rules.isEvasiveCon('10/10 ❤️'));
  assert.equal(rules.comparablePoint('Pin tốt ❤️'), 'pin tốt');
  assert.equal(rules.storedPoint('  Loa​ to 🏴󠁧󠁢󠁳󠁣󠁴󠁿 '), 'Loa to 🏴');
  // A line is measured as stored: 150 decomposed letters are 150 letters.
  const decomposed = 'ướ'.repeat(75).normalize('NFD');
  assert.deepEqual(
    rules
      .validateReviewText({
        verdict: 'Máy tốt, pin trâu, camera chụp đêm ổn định.',
        pros: [decomposed],
        cons: ['Giá hơi cao so với đối thủ'],
      })
      .filter((issue) => issue.kind === 'point_length'),
    []
  );
}

function testProductPoints(): void {
  const now = new Date('2026-11-01T00:00:00Z');
  const monthsAgo = (months: number): string =>
    new Date(now.getTime() - months * (365.25 / 12) * 86_400_000).toISOString();
  let next = 0;
  const line = (
    writerId: string,
    kind: rules.PointKind,
    body: string,
    extra: Partial<rules.PointLine> = {}
  ): rules.PointLine => {
    next += 1;
    return {
      id: `l${String(next).padStart(3, '0')}`,
      reviewId: `r-${writerId}`,
      writerId,
      kind,
      criterionKey: null,
      body,
      weight: 1,
      isExpert: false,
      writtenAt: now.toISOString(),
      ...extra,
    };
  };
  const run = (lines: rules.PointLine[], slug = 'smartphones') =>
    rules.aggregateProductPoints(slug, lines, now);

  // Normalising: filler words go, diacritics stay, a negation joins the next
  // word, so "pin không trâu" never matches "pin trâu".
  assert.deepEqual(rules.pointTokens('Pin KHÁ trâu!!'), ['pin', 'trâu']);
  assert.deepEqual(rules.pointTokens('pin không trâu'), ['pin', 'không_trâu']);
  assert.deepEqual(rules.pointTokens('ko trâu'), ['không_trâu']);
  assert.notDeepEqual(
    rules.pointTokens('sạc nhanh'),
    rules.pointTokens('sắc nhanh')
  );
  assert.equal(rules.wordOverlap(['a', 'b'], ['a', 'b']), 1);
  assert.equal(rules.wordOverlap(['a', 'b'], ['c']), 0);
  assert.equal(rules.wordOverlap([], []), 0);
  assert.ok(
    rules.wordOverlap(
      rules.pointTokens('pin trâu'),
      rules.pointTokens('pin không trâu')
    ) < rules.POINT_CLUSTER_OVERLAP
  );

  // Criteria: the line's own key when the category has it, else keywords,
  // matched with or without diacritics but never with other ones.
  const assign = rules.assignPointCriterion;
  assert.equal(assign('smartphones', 'camera', 'pin trâu'), 'camera');
  assert.equal(assign('smartphones', 'anc', 'pin trâu'), 'battery');
  assert.equal(assign('smartphones', null, 'Pin trâu dùng cả ngày'), 'battery');
  assert.equal(assign('smartphones', null, 'pin trau, sac nhanh'), 'battery');
  assert.equal(assign('smartphones', null, 'cảm ứng mượt'), 'performance');
  assert.equal(assign('smartphones', null, 'Màn hình sáng rõ'), 'display');
  assert.equal(assign('earbuds', null, 'chống ồn tốt'), 'anc');
  assert.equal(assign('earbuds', null, 'Màn hình sáng rõ'), null);
  assert.equal(
    assign('smartphones', null, 'hộp đựng đẹp, giao đúng hẹn'),
    null
  );
  assert.equal(assign('smartphones', 'toString', 'abc def'), null);

  // A plain word that is a keyword without its diacritics ("do", "cho",
  // "em", "cam") does not route a line, and "màn" inside "màn hình" is one hit.
  assert.equal(
    assign('smartphones', null, 'Pin tụt nhanh do cập nhật'),
    'battery'
  );
  assert.equal(
    assign('smartphones', null, 'Camera mờ do chống rung kém'),
    'camera'
  );
  assert.equal(
    assign('smartwatches', null, 'Pin tụt nhanh do bật GPS'),
    'battery'
  );
  assert.equal(assign('smartphones', null, 'Màu cam đẹp lắm'), null);
  assert.equal(assign('earbuds', null, 'Mua cho em gái, mic rõ'), 'calls');
  assert.equal(
    assign('smartphones', null, 'màn hình đẹp, pin trâu'),
    'battery'
  );

  // Clustering: alike lines of one criterion and kind join; a pro and a con,
  // or a negated line, do not.
  const negated = run([
    line('a', 'con', 'Màn hình bị ám vàng nhẹ'),
    line('b', 'con', 'Màn hình không bị ám vàng'),
  ]);
  assert.equal(negated.clusters.length, 2, 'a negation splits one kind');
  assert.deepEqual(rules.pointTokens('máy không hề nóng'), [
    'máy',
    'không_nóng',
  ]);
  // Lines that share a frame but state different facts stay apart: another
  // aspect ("nóng" against "lag") or another number.
  const claims = (a: string, b: string) =>
    run([line('a', 'con', a), line('b', 'con', b)]).clusters.length;
  assert.equal(claims('máy nóng khi chơi game', 'máy lag khi chơi game'), 2);
  assert.equal(claims('pin dùng được 1 ngày', 'pin dùng được 2 ngày'), 2);
  // A short line inside a longer one joins it, whichever is older.
  for (const ids of [
    ['x1', 'x2'],
    ['x2', 'x1'],
  ])
    assert.equal(
      run([
        line('a', 'pro', 'pin trâu', { id: ids[0] }),
        line('b', 'pro', 'pin trâu dùng cả ngày', { id: ids[1] }),
      ]).clusters.length,
      1
    );
  const alike = run([
    line('a', 'pro', 'Pin trâu, dùng cả ngày'),
    line('b', 'pro', 'pin rất trâu dùng cả ngày'),
    line('c', 'pro', 'Pin trâu dùng cả ngày luôn'),
    line('d', 'con', 'pin không trâu dùng cả ngày'),
  ]);
  const batteryPro = alike.clusters.find((cl) => cl.kind === 'pro')!;
  assert.equal(batteryPro.criterionKey, 'battery');
  assert.equal(batteryPro.reviewerCount, 3);
  assert.deepEqual(batteryPro.lineIds.length, 3);
  assert.equal(alike.clusters.length, 2);
  assert.equal(alike.byCriterion.battery!.pros.length, 1);
  assert.equal(alike.byCriterion.battery!.cons.length, 0, 'one writer: no con');
  assert.equal(alike.reviewCount, 4);
  // The label is the form most writers used, in the first one's words.
  const label = run([
    line('a', 'pro', 'Màn hình sáng, rõ nét', { writtenAt: monthsAgo(3) }),
    line('b', 'pro', 'màn hình rất sáng rõ nét'),
    line('c', 'pro', 'Màn hình  sáng rõ nét!'),
  ]);
  assert.equal(label.clusters.length, 1);
  assert.equal(label.clusters[0]!.label, 'Màn hình sáng, rõ nét');

  // D9: two writers and a weight sum of 1.5, or one expert.
  const two = (weight: number) =>
    run(
      [
        line('a', 'pro', 'camera chụp đêm đẹp', { weight }),
        line('b', 'pro', 'camera chụp đêm rất đẹp', { weight }),
      ],
      'smartphones'
    ).clusters[0]!;
  assert.equal(two(0.7).visible, false, '1.4 is below 1.5');
  assert.equal(two(0.75).support, 1.5);
  assert.equal(two(0.75).visible, true);
  // The threshold reads the exact sum: 1.4952 is stored as 1.50 but hidden.
  assert.equal(two(0.7476).support, 1.5);
  assert.equal(two(0.7476).visible, false);
  // Each writer adds at most 1 toward 1.5: 3 + 0.01 is one voice, not two;
  // 1 + 0.5 passes. Support (for ranking) keeps the full sum.
  const heavy = run([
    line('a', 'pro', 'camera chụp đêm đẹp', { weight: 3 }),
    line('b', 'pro', 'camera chụp đêm rất đẹp', { weight: 0.01 }),
  ]).clusters[0]!;
  assert.equal(heavy.support, 3.01);
  assert.equal(heavy.visible, false, '3 + 0.01 does not pass');
  const even = run([
    line('a', 'pro', 'camera chụp đêm đẹp', { weight: 3 }),
    line('b', 'pro', 'camera chụp đêm rất đẹp', { weight: 0.5 }),
  ]).clusters[0]!;
  assert.equal(even.visible, true, '1 + 0.5 passes');
  // The cap applies after decay: weight 3 two years old is 0.75, which counts
  // in full, so with another 0.75 it passes.
  const decayedHeavy = run([
    line('a', 'pro', 'camera chụp đêm đẹp', {
      weight: 3,
      writtenAt: monthsAgo(24),
    }),
    line('b', 'pro', 'camera chụp đêm rất đẹp', { weight: 0.75 }),
  ]).clusters[0]!;
  assert.equal(decayedHeavy.visible, true);
  const expert = run([
    line('x', 'con', 'Camera tele hơi mờ', { isExpert: true }),
  ]);
  assert.equal(expert.clusters[0]!.visible, true);
  assert.equal(expert.summary.cons.length, 1);

  // A hostile writer, even at full weight over several reviews, shows no con.
  const hostile = run([
    line('h', 'con', 'Pin tụt nhanh kinh khủng', { weight: 3, reviewId: 'r1' }),
    line('h', 'con', 'pin tụt rất nhanh kinh khủng', {
      weight: 3,
      reviewId: 'r2',
    }),
    line('h', 'con', 'Màn hình ám vàng', { weight: 3, reviewId: 'r1' }),
    line('ok1', 'pro', 'Camera đẹp'),
    line('ok2', 'pro', 'camera rất đẹp'),
  ]);
  assert.equal(hostile.summary.cons.length, 0);
  assert.equal(hostile.summary.pros.length, 1);
  const hostileBattery = hostile.clusters.find(
    (cl) => cl.criterionKey === 'battery'
  )!;
  assert.equal(hostileBattery.reviewerCount, 1);
  assert.equal(
    hostileBattery.support,
    3,
    'one writer counts once, capped at 3'
  );
  // Gated reviews (weight 0) and dodging cons are not counted at all.
  const gated = run([
    line('a', 'con', 'loa nhỏ, rè', { weight: 0 }),
    line('b', 'con', 'loa nhỏ rè', { weight: 0 }),
    line('c', 'con', 'Không có nhược điểm nào cả'),
    line('d', 'con', 'không có gì để chê'),
  ]);
  assert.equal(gated.clusters.length, 0);
  assert.equal(gated.reviewCount, 0);
  // Lines the review_points table would refuse, or with no writer, no date or
  // a weight that is not a number, are not counted either.
  const malformed = run([
    line('a', 'pro', 'ok'),
    line('b', 'pro', 'ok'),
    line('c', 'pro', 'aaaaaaa'),
    line('d', 'pro', `pin trâu ${'x'.repeat(150)}`),
    line('', 'pro', 'pin trâu cả ngày'),
    { ...line('e', 'pro', 'pin trâu cả ngày'), writerId: undefined as never },
    { ...line('f', 'pro', 'pin trâu cả ngày'), writtenAt: null as never },
    line('g', 'pro', 'pin trâu cả ngày', { weight: Infinity }),
    line('h', 'pro', 'pin trâu cả ngày', { weight: Number.NaN }),
  ]);
  assert.equal(malformed.clusters.length, 0);
  // A line read twice counts once; writer ids are compared trimmed.
  const twice = line('a', 'con', 'loa rè khi mở to');
  const dup = run([
    twice,
    twice,
    { ...twice, writerId: 'b' },
    line(' c', 'con', 'loa rè khi mở to'),
    line('c ', 'con', 'loa rè khi mở to'),
  ]).clusters[0]!;
  assert.deepEqual(dup.lineIds.length, 3);
  assert.equal(dup.reviewerCount, 2);
  // An old expert line does not lift one fresh writer's point, and a future
  // date counts as now.
  const stale = run([
    line('x', 'con', 'pin tụt nhanh', {
      isExpert: true,
      writtenAt: monthsAgo(60),
    }),
    line('h', 'con', 'pin tụt rất nhanh'),
  ]).clusters[0]!;
  assert.equal(stale.hasExpert, false);
  assert.equal(stale.visible, false);
  const future = run([
    line('a', 'pro', 'loa to rõ', {
      writtenAt: new Date(now.getTime() + 86_400_000 * 400).toISOString(),
    }),
  ]).clusters[0]!;
  assert.equal(future.lastSeen.getTime(), now.getTime());

  // Freshness: a weight halves every 12 months; 18 silent months hide a point.
  assert.ok(
    Math.abs(rules.decayedWeight(1, new Date(monthsAgo(12)), now) - 0.5) < 1e-9
  );
  assert.equal(rules.decayedWeight(5, now, now), rules.POINT_WEIGHT_CAP);
  assert.equal(rules.decayedWeight(-1, now, now), 0);
  const aged = (months: number) =>
    run([
      line('a', 'pro', 'loa to rõ', {
        isExpert: true,
        writtenAt: monthsAgo(months),
      }),
    ]).clusters[0]!.visible;
  assert.equal(aged(17), true);
  assert.equal(aged(19), false);
  // Two writers at weight 1, a year old: 0.5 + 0.5 is below 1.5.
  const old = run([
    line('a', 'pro', 'sạc nhanh', { writtenAt: monthsAgo(12) }),
    line('b', 'pro', 'sạc rất nhanh', { writtenAt: monthsAgo(12) }),
  ]).clusters[0]!;
  assert.equal(old.support, 1);
  assert.equal(old.visible, false);

  // Limits: three per criterion and five per side in the summary; a passing
  // con is kept however many pros pass.
  const pros = [
    'pin trâu',
    'sạc nhanh',
    'pin bền lâu chai',
    'mah lớn',
    'camera đẹp',
    'màn hình sáng',
    'hiệu năng mạnh',
    'thiết kế sang',
  ];
  const many: rules.PointLine[] = [];
  for (const body of pros)
    for (const writer of ['a', 'b', 'c'])
      many.push(line(writer, 'pro', body, { weight: 3 }));
  many.push(line('d', 'con', 'giá hơi cao', { weight: 0.8 }));
  many.push(line('e', 'con', 'giá cao', { weight: 0.8 }));
  const crowded = run(many);
  assert.equal(crowded.byCriterion.battery!.pros.length, 3);
  assert.equal(crowded.summary.pros.length, rules.PRODUCT_POINTS_MAX);
  assert.equal(crowded.summary.cons.length, 1);
  assert.equal(crowded.summary.cons[0]!.criterionKey, 'value');
  assert.equal(crowded.updatedAt, now);
  // The same lines in another order give the same clusters.
  const reversed = run([...many].reverse());
  assert.deepEqual(
    reversed.clusters.map((cl) => [cl.key, cl.support, cl.lineIds]),
    crowded.clusters.map((cl) => [cl.key, cl.support, cl.lineIds])
  );

  // Lines AI extracted from marketplace reviews (DOS/Rate#1531, design
  // 2026-11-03 section 9, D4 option b): each review is one writer, adding
  // 0.5 x min(decayed weight, 1).
  const ai = (
    writerId: string,
    body: string,
    extra: Partial<rules.PointLine> = {}
  ) => line(writerId, 'pro', body, { method: 'ai', ...extra });
  assert.equal(rules.POINT_AI_WEIGHT_SHARE, 0.5);
  // Two AI lines, weight 3 each: 0.5 + 0.5 = 1, under 1.5; capped before the
  // half, so heavy reviews do not reach it with two.
  const twoAi = run([
    ai('shop-a', 'Pin dùng được cả ngày', { weight: 3 }),
    ai('shop-b', 'Pin dùng được cả ngày', { weight: 3 }),
  ]);
  assert.equal(twoAi.clusters.length, 1);
  assert.equal(twoAi.clusters[0]!.support, 1);
  assert.equal(twoAi.clusters[0]!.reviewerCount, 2);
  assert.equal(twoAi.clusters[0]!.visible, false);
  // Three AI lines reach 1.5 and show.
  const threeAi = run([
    ai('shop-a', 'Pin dùng được cả ngày'),
    ai('shop-b', 'Pin dùng được cả ngày'),
    ai('shop-c', 'Pin dùng được cả ngày'),
  ]);
  assert.equal(threeAi.clusters[0]!.support, 1.5);
  assert.equal(threeAi.clusters[0]!.visible, true);
  // One wrong extraction never shows alone, however heavy its review.
  assert.equal(
    run([ai('shop-a', 'Camera chụp đêm rất đẹp', { weight: 3 })]).clusters[0]!
      .visible,
    false
  );
  // An AI line adds to a writer's point: one writer (1) plus one AI line
  // (0.5) reaches 1.5 with two writers.
  const mixed = run([
    line('user-1', 'pro', 'Pin dùng được cả ngày'),
    ai('shop-a', 'Pin dùng được cả ngày'),
  ]);
  assert.equal(mixed.clusters[0]!.support, 1.5);
  assert.equal(mixed.clusters[0]!.visible, true);
  // Decay applies before the cap and the half: a two-year-old AI line adds 0.13.
  assert.equal(
    run([
      ai('shop-a', 'Pin dùng được cả ngày', {
        writtenAt: monthsAgo(24),
        weight: 1,
      }),
    ]).clusters[0]!.support,
    0.13
  );
  // An AI line is never an expert's, so it cannot show a point alone.
  const aiExpert = run([
    ai('shop-a', 'Pin dùng được cả ngày', { isExpert: true }),
  ]);
  assert.equal(aiExpert.clusters[0]!.hasExpert, false);
  assert.equal(aiExpert.clusters[0]!.visible, false);
  // The hide switch drops every AI line, as if none were stored.
  const hidden = rules.aggregateProductPoints(
    'smartphones',
    [
      line('user-1', 'pro', 'Pin dùng được cả ngày'),
      ai('shop-a', 'Pin dùng được cả ngày'),
      ai('shop-b', 'Pin dùng được cả ngày'),
      ai('shop-c', 'Camera chụp đêm rất đẹp'),
    ],
    now,
    { hideAiLines: true }
  );
  assert.equal(hidden.clusters.length, 1);
  assert.equal(hidden.clusters[0]!.support, 1);
  assert.equal(hidden.clusters[0]!.reviewerCount, 1);
  assert.equal(hidden.reviewCount, 1);
  // A writer's words label the point, even when AI lines outnumber them.
  const labelled = run([
    ai('shop-a', 'Pin dùng được cả ngày luôn'),
    ai('shop-b', 'Pin dùng được cả ngày luôn'),
    line('user-1', 'pro', 'Pin dùng được cả ngày'),
  ]);
  assert.equal(labelled.clusters.length, 1);
  assert.equal(labelled.clusters[0]!.label, 'Pin dùng được cả ngày');
  // Points with a writer's own line rank before AI-only ones, whatever the
  // support; AI-only points stay visible below them (PO decision, #1598).
  const ranked = run([
    ...['a', 'b', 'c', 'd', 'e', 'f'].map((w) =>
      ai(`shop-${w}`, 'Màn hình sáng rõ ngoài trời')
    ),
    line('user-1', 'pro', 'Pin dùng được cả ngày'),
    line('user-2', 'pro', 'Pin dùng được cả ngày'),
  ]);
  assert.deepEqual(
    ranked.summary.pros.map((p) => [
      p.label,
      p.support,
      p.reviewerCount,
      p.aiReviewerCount,
    ]),
    [
      ['Pin dùng được cả ngày', 2, 2, 0],
      ['Màn hình sáng rõ ngoài trời', 3, 6, 6],
    ]
  );
  assert.equal(ranked.reviewCount, 8);
  assert.equal(ranked.aiReviewCount, 6);
  // A mixed point counts its marketplace reviews and ranks as writer-backed.
  assert.equal(mixed.clusters[0]!.aiReviewerCount, 1);
  assert.equal(mixed.aiReviewCount, 1);
  // A line without a method is the writer's own, at full weight.
  assert.equal(
    run([line('user-1', 'pro', 'Pin dùng được cả ngày', { weight: 2 })])
      .clusters[0]!.support,
    2
  );

  // Criteria versioning: retired criterion keys and keyword routing honor
  // criteriaVersion when provided, and default to newest when omitted/null.
  assert.equal(assign('tvs', 'software', 'Smart TV rất mượt', 2), 'software');
  assert.equal(assign('tvs', null, 'Chơi game PS5 mượt mà', 2), null);
  assert.equal(assign('tvs', null, 'Chơi game PS5 mượt mà', 7), 'gaming');
  assert.equal(assign('tvs', null, 'Chơi game PS5 mượt mà'), 'gaming');

  assert.equal(assign('monitors', 'display', 'Tấm nền IPS đẹp', 6), 'display');
  assert.equal(
    assign('monitors', 'performance', 'Tần số quét 165Hz mượt', 6),
    'performance'
  );
  assert.equal(
    assign('monitors', null, 'Màn hình tấm nền IPS hiển thị đẹp', 6),
    'display'
  );
  assert.equal(assign('monitors', 'display', 'Tấm nền IPS đẹp'), null);
  assert.equal(assign('monitors', 'display', 'Tấm nền IPS đẹp', 7), null);
  assert.equal(assign('monitors', 'color', 'Màu sắc rất chuẩn', 7), 'color');
  assert.equal(assign('monitors', 'color', 'Màu sắc rất chuẩn', 6), null);

  assert.equal(assign('restaurants', 'price', 'Giá cả hợp lý', 3), 'price');
  assert.equal(assign('restaurants', 'price', 'Giá cả hợp lý', 8), 'price');
  assert.equal(
    assign('credit-cards', 'speed', 'Duyệt thẻ rất nhanh', 5),
    'speed'
  );
  assert.equal(assign('credit-cards', 'speed', 'Duyệt thẻ rất nhanh', 8), null);
  assert.equal(assign('credit-cards', 'speed', 'Duyệt thẻ rất nhanh'), null);
  assert.equal(
    assign('credit-cards', 'rewards', 'Tích điểm đổi quà tốt', 8),
    'rewards'
  );
  assert.equal(
    assign('credit-cards', 'rewards', 'Tích điểm đổi quà tốt', 5),
    null
  );

  // Mixed-version monitor lines keep both v6 retired keys and v7 keys.
  const mixedMonitor = rules.aggregateProductPoints(
    'monitors',
    [
      line('m-v6-1', 'pro', 'Tấm nền IPS hiển thị đẹp', {
        criterionKey: 'display',
        criteriaVersion: 6,
      }),
      line('m-v6-2', 'pro', 'Tấm nền IPS hiển thị đẹp', {
        criterionKey: 'display',
        criteriaVersion: 6,
      }),
      line('m-v7-1', 'pro', 'Màu sắc chuẩn xác ngoài trời', {
        criterionKey: 'color',
        criteriaVersion: 7,
      }),
      line('m-v7-2', 'pro', 'Màu sắc chuẩn xác ngoài trời', {
        criterionKey: 'color',
        criteriaVersion: 7,
      }),
    ],
    now
  );
  assert.deepEqual(
    mixedMonitor.clusters
      .filter((cl) => cl.visible)
      .map((cl) => cl.criterionKey)
      .sort(),
    ['color', 'display']
  );
}

function testReviewDepth(): void {
  const depth = (input: rules.ReviewDepthInput) => rules.reviewDepth(input);
  // A comment alone classifies as the web did before DOS/Rate#1581.
  assert.equal(depth({}), 'stars_only');
  assert.equal(depth({ comment: '   ' }), 'stars_only');
  assert.equal(depth({ comment: 'Rất hài lòng!' }), 'platform_label');
  assert.equal(
    depth({ comment: 'Máy ổn', flagCategory: 'low_value_coin_spam' }),
    'filler'
  );
  assert.equal(
    depth({ comment: 'ok', reviewerType: 'expert' }),
    'expert_depth'
  );
  assert.equal(depth({ comment: 'Pin 5000mAh' }), 'expert_depth');
  assert.equal(depth({ comment: 'Giao nhanh, đóng gói kỹ' }), 'low_effort');
  assert.equal(depth({ comment: 'Pin trâu' }), 'low_effort');
  // 30, 90 and 240 characters with a product word.
  const short = 'Pin dùng được cả ngày, màn đẹp.';
  assert.ok(short.length >= 30);
  assert.equal(depth({ comment: short }), 'specific_short');
  const detailed =
    'Pin dùng được cả ngày với nhu cầu lướt web, màn hình sáng rõ ngoài trời, ' +
    'chơi game nhẹ không nóng.';
  assert.ok(detailed.length >= 90);
  assert.equal(depth({ comment: detailed }), 'detailed');
  const long =
    detailed +
    ' Camera chụp ban ngày đẹp, ban đêm hơi nhiễu nhưng chấp nhận được, loa ngoài to và rõ,' +
    ' vân tay nhạy, thiết kế cầm chắc tay, sạc nhanh đầy trong khoảng một giờ.';
  assert.ok(long.length >= 240);
  assert.equal(depth({ comment: long }), 'expert_depth');

  // A form v2 review with no comment: its verdict and lines are its text.
  const v2 = {
    verdict: 'Máy mượt, đáng tiền trong tầm giá.',
    points: [
      { kind: 'pro' as const, criterionKey: null, body: 'Pin dùng cả ngày' },
      { kind: 'con' as const, criterionKey: null, body: 'Sạc hơi chậm' },
    ],
  };
  assert.equal(depth({ comment: '', verdict: v2.verdict }), 'specific_short');
  assert.equal(depth(v2), 'specific_short');
  assert.equal(
    rules.reviewDepthText(v2),
    'Máy mượt, đáng tiền trong tầm giá.\nPin dùng cả ngày\nSạc hơi chậm'
  );
  // A measured battery report is technical depth (DOS/Rate#1583).
  for (const line of [
    'Pin dùng được 7 tiếng liên tục, lướt web và xem video',
    'SOT 8 giờ với 5G bật cả ngày, pin ổn hơn máy cũ',
    'Pin trâu sot 9h, chơi game nhẹ buổi tối vẫn còn',
    'Dùng 6h on screen vẫn còn 20%, rất hài lòng',
    'Sạc từ 20% lên 100% mất 45 phút, sạc khá nhanh',
    'Sạc 0-100% 50p, máy hơi ấm khi sạc nhanh',
    'Test thực tế pin trụ 9 tiếng với độ sáng tự động',
    'Màn hình bật 7 tiếng còn 30%, quá ổn cho nhu cầu',
    'Chơi game 5 tiếng tụt 40% pin, máy không nóng lắm',
    'Dùng liên tục 6-7 tiếng mới phải sạc lại, pin ổn',
    'Screen-on time 9 hours on Wi-Fi, very good battery',
    'Onscreen ~7h với 4G, pin tốt trong tầm giá',
  ]) {
    assert.equal(depth({ comment: line }), 'expert_depth', line);
  }
  // Hours that are not a battery report, and accessories, are not one.
  for (const line of [
    'Giao hàng 2 tiếng là tới, đóng gói cẩn thận',
    'Đợi 3 tiếng mới được tư vấn, nhân viên chậm',
    'Pin tốt, giao hàng sau 3 tiếng',
    'pin ổn, chờ 2 tiếng mới có hàng',
    'Mua kèm pin dự phòng 10000, giao 2h chiều',
    'Pin con thỏ mua 2 hộp giao 3h',
    'Pin chưa dùng thử, mới mở hộp 1h',
    'Đèn pin sáng 5h liền, cầm chắc tay',
    'Shop test thực tế trước khi giao, rất nhiệt tình',
    'Đo thực tế vừa vặn, áo mặc vừa người',
    'sot 1 sao vì giao chậm quá',
  ]) {
    assert.notEqual(depth({ comment: line }), 'expert_depth', line);
  }
  // A measured line counts in a v2 review's pros too.
  assert.equal(
    depth({
      verdict: 'Máy ổn trong tầm giá, hợp nhu cầu',
      points: ['SOT khoảng 7 tiếng mỗi ngày'],
    }),
    'expert_depth'
  );
  // A bare measurement shorter than specific_short is not expert depth.
  assert.notEqual(depth({ comment: 'Pin 7 tiếng' }), 'expert_depth');
  // Long digit runs are scanned once (no quadratic backtracking).
  const started = Date.now();
  depth({ comment: `sạc 1% - 1% ${'1'.repeat(100_000)}` });
  depth({ comment: '1'.repeat(100_000) });
  assert.ok(Date.now() - started < 2_000, 'digit runs stay linear');
  // Padding still adds nothing: "pin ok" repeated is no measurement.
  assert.equal(
    depth({ comment: Array(40).fill('pin ok').join(' ') }),
    'low_effort'
  );
  // A number ending one part and a unit starting the next are no measurement.
  assert.equal(depth({ comment: 'Đặt 2', verdict: 'gọn nhẹ' }), 'low_effort');
  // Lines extracted by AI from a marketplace comment add nothing.
  assert.equal(
    depth({
      points: [{ body: 'Pin trâu, màn đẹp, chơi game mượt', method: 'ai' }],
    }),
    'stars_only'
  );
  // Bare strings count as lines too; non-text parts are ignored.
  assert.equal(depth({ points: ['Pin dùng cả ngày', 42, null] }), 'low_effort');

  // Padding does not reach a threshold (design 6.4).
  for (const times of [6, 20, 40]) {
    const padded = Array(times).fill('pin ok').join(' ');
    assert.equal(depth({ comment: padded }), 'low_effort', `${times} x pin ok`);
    const sentences = Array(times).fill('Pin ok.').join(' ');
    assert.equal(
      depth({ comment: sentences }),
      'low_effort',
      `${times} sentences`
    );
  }
  assert.ok(Array(40).fill('pin ok').join(' ').length >= 240);
  assert.equal(
    depth({ comment: Array(30).fill('tốt').join(' ') }),
    'low_effort'
  );
  assert.equal(
    depth({ comment: Array(30).fill('tốt').join(', ') }),
    'low_effort'
  );
  // A verdict repeated as a pro is not counted twice.
  assert.equal(
    depth({
      verdict: 'Pin dùng được cả ngày',
      points: ['Pin dùng được cả ngày', 'pin dùng được cả ngày'],
    }),
    'low_effort'
  );
  assert.equal(rules.reviewPaddingLength(short), 0);
  assert.equal(rules.reviewPaddingLength(detailed), 0);
  assert.equal(rules.reviewPaddingLength(''), 0);
  assert.equal(rules.reviewPaddingLength(null as never), 0);
  // Two copies in a row are not a padding run.
  assert.equal(rules.reviewPaddingLength('rất rất tốt'), 0);
  assert.equal(depth(null as never), 'stars_only');

  // reviewValue on the classified depth: a v2 review without a comment
  // reaches completeness 25 (criteria, verdict, pros and cons).
  const phone = rules.getRatingCriteria('smartphones');
  const value = rules.reviewValue({
    categorySlug: 'smartphones',
    gated: false,
    depth: depth(v2),
    criteriaRatings: Object.fromEntries(phone.map((c) => [c.key, 4])),
    verdict: v2.verdict,
    points: v2.points,
    hasRealPhoto: false,
    verifiedPurchase: false,
    helpfulVotes: 0,
    unhelpfulVotes: 0,
    authorTrust: null,
  });
  assert.equal(value.completeness, 25);
  assert.ok(
    value.specificity >= rules.REVIEW_SPECIFICITY_POINTS.specific_short
  );
  console.log('  ✅ review depth (axis C) over the whole review text (#1581)');
}

function testExtensionObservation(): void {
  const now = Date.parse('2026-11-04T10:00:00Z');
  const valid = {
    schema_version: 1,
    marketplace: 'shopee',
    listing_url: 'https://shopee.vn/iphone-16-i.123.456',
    external_item_id: '456',
    external_shop_id: '123',
    sku_id: '789',
    variant_label: 'Đen, 128GB',
    price_vnd: 19_990_000,
    list_price_vnd: 22_990_000,
    stock_state: 'in_stock',
    stock_qty: 12,
    observed_at: '2026-11-04T09:59:00Z',
    extractor: { source: 'json_ld', extension_version: '2.1.0' },
  };
  const parse = (o: unknown) => rules.parseExtensionObservationV1(o, now);
  const ok = parse(valid);
  assert.ok(ok.ok);
  assert.deepEqual(ok.ok && ok.value, valid);
  // Nullable fields may be null, but must be present.
  assert.ok(
    parse({
      ...valid,
      external_shop_id: null,
      sku_id: null,
      variant_label: null,
      list_price_vnd: null,
      stock_qty: null,
      stock_state: 'unknown',
    }).ok
  );
  const { sku_id: _dropped, ...missing } = valid;
  void _dropped;
  const cases: Array<[Record<string, unknown> | unknown, string]> = [
    [null, 'observation'],
    [[], 'observation'],
    [{ ...valid, rating_star: 5 }, 'observation'],
    [missing, 'sku_id'],
    [{ ...valid, schema_version: 2 }, 'schema_version'],
    [{ ...valid, marketplace: 'amazon' }, 'marketplace'],
    [
      { ...valid, listing_url: 'https://shopee.vn/x?utm_source=a' },
      'listing_url',
    ],
    [{ ...valid, listing_url: 'https://shopee.vn/x#a' }, 'listing_url'],
    [{ ...valid, listing_url: 'http://shopee.vn/x' }, 'listing_url'],
    [{ ...valid, listing_url: 'https://evil.com/shopee.vn' }, 'listing_url'],
    [{ ...valid, listing_url: 'https://shopee.vn.evil.com/x' }, 'listing_url'],
    [{ ...valid, listing_url: 'https://u:p@shopee.vn/x' }, 'listing_url'],
    [
      { ...valid, listing_url: `https://shopee.vn/${'a'.repeat(2048)}` },
      'listing_url',
    ],
    // The RPC's URL rules: lowercase host, no port, user, path parameter
    // or space; no empty subdomain label.
    [{ ...valid, listing_url: 'https://Shopee.vn/x' }, 'listing_url'],
    [{ ...valid, listing_url: 'https://shopee.vn:443/x' }, 'listing_url'],
    [{ ...valid, listing_url: 'https://@shopee.vn/x' }, 'listing_url'],
    [
      { ...valid, listing_url: 'https://shopee.vn/x;jsessionid=1' },
      'listing_url',
    ],
    [{ ...valid, listing_url: 'https://shopee.vn/a b' }, 'listing_url'],
    [{ ...valid, listing_url: 'https:shopee.vn/x' }, 'listing_url'],
    [
      {
        ...valid,
        marketplace: 'lazada',
        listing_url: 'https://a..lazada.vn/x',
      },
      'listing_url',
    ],
    [
      {
        ...valid,
        marketplace: 'tgdd',
        listing_url: 'https://eviltopzone.vn/iphone/iphone-16-pro-max',
      },
      'listing_url',
    ],
    [
      {
        ...valid,
        marketplace: 'tgdd',
        listing_url: 'https://evildienmayxanh.com/dtdd/iphone-16-pro-max',
      },
      'listing_url',
    ],
    [
      {
        ...valid,
        marketplace: 'tgdd',
        listing_url: 'https://a..topzone.vn/iphone/iphone-16-pro-max',
      },
      'listing_url',
    ],
    [
      {
        ...valid,
        marketplace: 'tgdd',
        listing_url: 'https://topzone.vn.evil.com/iphone/iphone-16-pro-max',
      },
      'listing_url',
    ],
    [{ ...valid, variant_label: 'a\ud800b' }, 'variant_label'],
    [{ ...valid, observed_at: '2026-11-04T10:00:00+16:00' }, 'observed_at'],
    [{ ...valid, observed_at: '2026-11-04T09:59:60Z' }, 'observed_at'],
    [{ ...valid, observed_at: '2026-11-04' }, 'observed_at'],
    [{ ...valid, observed_at: '2026-11-04T09:59' }, 'observed_at'],
    [{ ...valid, observed_at: '2026-11-04 09:59Z' }, 'observed_at'],
    [{ ...valid, external_item_id: '' }, 'external_item_id'],
    [{ ...valid, external_item_id: 'a b' }, 'external_item_id'],
    [{ ...valid, external_item_id: 'a'.repeat(129) }, 'external_item_id'],
    [{ ...valid, external_shop_id: 'x'.repeat(65) }, 'external_shop_id'],
    [{ ...valid, sku_id: 7 }, 'sku_id'],
    [{ ...valid, sku_id: 's'.repeat(65) }, 'sku_id'],
    [{ ...valid, variant_label: '' }, 'variant_label'],
    [{ ...valid, variant_label: 'a\u0000b' }, 'variant_label'],
    [{ ...valid, price_vnd: 999 }, 'price_vnd'],
    [{ ...valid, price_vnd: 1.5e3 + 0.5 }, 'price_vnd'],
    [{ ...valid, price_vnd: '19990000' }, 'price_vnd'],
    [{ ...valid, list_price_vnd: 19_000_000 }, 'list_price_vnd'],
    [{ ...valid, stock_state: 'many' }, 'stock_state'],
    [{ ...valid, stock_qty: -1 }, 'stock_qty'],
    [{ ...valid, stock_qty: 1_000_001 }, 'stock_qty'],
    [{ ...valid, observed_at: '2026-11-04T10:11:00Z' }, 'observed_at'],
    [{ ...valid, observed_at: '2026-11-03T09:59:00Z' }, 'observed_at'],
    [{ ...valid, observed_at: 'yesterday' }, 'observed_at'],
    [{ ...valid, extractor: 'json_ld' }, 'extractor'],
    [{ ...valid, extractor: { ...valid.extractor, user: 'x' } }, 'extractor'],
    [
      { ...valid, extractor: { ...valid.extractor, source: 'api' } },
      'extractor.source',
    ],
    [
      { ...valid, extractor: { ...valid.extractor, extension_version: '2 1' } },
      'extractor.extension_version',
    ],
  ];
  for (const [input, field] of cases) {
    const result = parse(input);
    assert.equal(result.ok, false, JSON.stringify(input).slice(0, 80));
    assert.equal(
      !result.ok && result.field,
      field,
      JSON.stringify(input).slice(0, 80)
    );
  }
  // external_item_id widens to 128 chars (DOS/Rate#1890) while external_shop_id and sku_id stay at 64.
  assert.equal(rules.EXTENSION_OBSERVATION_LIMITS.itemIdMax, 128);
  assert.equal(rules.EXTENSION_OBSERVATION_LIMITS.idMax, 64);
  const retail120Slug = `iphone-16-pro-max-${'a'.repeat(102)}`;
  assert.equal(retail120Slug.length, 120);
  const anphat128Id = `ap-${'a'.repeat(114)}-0123456789`;
  assert.equal(anphat128Id.length, 128);
  assert.ok(parse({ ...valid, external_item_id: 'a'.repeat(65) }).ok);
  assert.ok(
    parse({
      ...valid,
      marketplace: 'topzone',
      listing_url: 'https://www.topzone.vn/iphone/iphone-16-pro-max',
      external_item_id: retail120Slug,
      external_shop_id: null,
    }).ok
  );
  assert.ok(
    parse({
      ...valid,
      marketplace: 'anphatpc',
      listing_url:
        'https://www.anphatpc.com.vn/laptop-apple-macbook-air-m5.html',
      external_item_id: anphat128Id,
      external_shop_id: null,
    }).ok
  );
  assert.ok(
    parse({
      ...valid,
      external_item_id: 'A'.repeat(128),
      external_shop_id: 'S'.repeat(64),
      sku_id: 'K'.repeat(64),
    }).ok
  );

  // Offsets the RPC accepts are accepted here too.
  for (const at of [
    '2026-11-04T16:59+07',
    '2026-11-04T16:59+0700',
    '2026-11-04T16:59:00.123456+07:00',
  ]) {
    assert.ok(parse({ ...valid, observed_at: at }).ok, at);
  }
  assert.ok(
    parse({
      ...valid,
      marketplace: 'lazada',
      listing_url: 'https://www.lazada.vn/products/x-i1-s2.html',
    }).ok
  );
  for (const tgddUrl of [
    'https://thegioididong.com/dtdd/iphone-16-pro-max',
    'https://www.thegioididong.com/dtdd/iphone-16-pro-max',
  ]) {
    assert.ok(
      parse({
        ...valid,
        marketplace: 'tgdd',
        listing_url: tgddUrl,
      }).ok,
      tgddUrl
    );
  }
  for (const separatedSisterUrl of [
    'https://topzone.vn/iphone/iphone-16-pro-max',
    'https://www.topzone.vn/iphone/iphone-16-pro-max',
    'https://dienmayxanh.com/dtdd/iphone-16-pro-max',
    'https://www.dienmayxanh.com/dtdd/iphone-16-pro-max',
  ]) {
    const res = parse({
      ...valid,
      marketplace: 'tgdd',
      listing_url: separatedSisterUrl,
    });
    assert.equal(res.ok, false, separatedSisterUrl);
    if (!res.ok) assert.equal(res.field, 'listing_url');
  }
  // Every marketplace accepts its own hosts and refuses another's.
  assert.ok(rules.isExtensionMarketplaceHost('lazada', 'www.lazada.vn'));
  assert.ok(rules.isExtensionMarketplaceHost('tgdd', 'thegioididong.com'));
  assert.ok(rules.isExtensionMarketplaceHost('tgdd', 'www.thegioididong.com'));
  assert.ok(!rules.isExtensionMarketplaceHost('tgdd', 'topzone.vn'));
  assert.ok(!rules.isExtensionMarketplaceHost('tgdd', 'www.topzone.vn'));
  assert.ok(!rules.isExtensionMarketplaceHost('tgdd', 'dienmayxanh.com'));
  assert.ok(!rules.isExtensionMarketplaceHost('tgdd', 'www.dienmayxanh.com'));
  assert.ok(rules.isExtensionMarketplaceHost('tiktok', 'shop.tiktok.com'));
  assert.ok(!rules.isExtensionMarketplaceHost('tiktok', 'm.tiktok.com'));
  assert.ok(!rules.isExtensionMarketplaceHost('lazada', 'notlazada.vn'));
  assert.ok(!rules.isExtensionMarketplaceHost('tgdd', 'eviltopzone.vn'));
  assert.ok(!rules.isExtensionMarketplaceHost('tgdd', 'evildienmayxanh.com'));
  assert.ok(!rules.isExtensionMarketplaceHost('tgdd', 'evilthegioididong.com'));
  assert.ok(!rules.isExtensionMarketplaceHost('tgdd', 'topzone.vn.evil.com'));
  assert.ok(
    !rules.isExtensionMarketplaceHost('tgdd', 'dienmayxanh.com.evil.com')
  );
  assert.ok(!rules.isExtensionMarketplaceHost('fptshop', 'www.topzone.vn'));
  assert.ok(!rules.isExtensionMarketplaceHost('shopee', 'tiki.vn'));
  for (const [label, badHost] of [
    ['null', null],
    ['undefined', undefined],
    ['number', 123],
    ['plain object', {}],
    ['array', ['shopee.vn']],
    ['coercible object', { toString: () => 'shopee.vn' }],
  ] as const) {
    assert.equal(
      rules.isExtensionMarketplaceHost('shopee', badHost as never),
      false,
      `non-string host ${label} must return false`
    );
  }
  for (const [label, badMarketplace] of [
    ['constructor', 'constructor'],
    ['toString', 'toString'],
    ['__proto__', '__proto__'],
    ['unknown', 'unknown'],
    ['null-prototype object', Object.create(null)],
    ['coercible object', { toString: () => 'shopee' }],
  ] as const) {
    assert.equal(
      rules.isExtensionMarketplaceHost(badMarketplace as never, 'shopee.vn'),
      false,
      `non-own or unknown marketplace ${label} must return false`
    );
  }

  // Impossible calendar dates are rejected even when nowMs matches their rolled-over date.
  for (const [badAt, matchingNow] of [
    ['2026-02-31T10:00:00Z', Date.parse('2026-03-03T10:00:00Z')],
    ['2025-02-29T10:00:00Z', Date.parse('2025-03-01T10:00:00Z')],
    ['1900-02-29T10:00:00Z', Date.parse('1900-03-01T10:00:00Z')],
    ['2026-04-31T10:00:00Z', Date.parse('2026-05-01T10:00:00Z')],
    ['2026-13-01T10:00:00Z', Date.parse('2027-01-01T10:00:00Z')],
    ['2026-00-10T10:00:00Z', Date.parse('2026-01-01T10:00:00Z')],
    ['2026-06-00T10:00:00Z', Date.parse('2026-06-01T10:00:00Z')],
    ['2026-06-01T24:00:00Z', Date.parse('2026-06-02T00:00:00Z')],
    ['2026-06-01T10:60:00Z', Date.parse('2026-06-01T11:00:00Z')],
  ] as const) {
    assert.deepEqual(
      rules.parseExtensionObservationV1(
        { ...valid, observed_at: badAt },
        matchingNow
      ),
      { ok: false, field: 'observed_at' },
      `impossible observed_at ${badAt} must be rejected`
    );
  }
  for (const leapAt of ['2024-02-29T10:00:00Z', '2000-02-29T10:00:00Z']) {
    const leapRes = rules.parseExtensionObservationV1(
      { ...valid, observed_at: leapAt },
      Date.parse(leapAt)
    );
    assert.ok(leapRes.ok, `valid leap day ${leapAt} must be accepted`);
  }

  // Inherited Object.prototype keys must not satisfy own-property checks.
  const protoTopLevelCases: Array<{
    key: 'schema_version' | 'external_shop_id' | 'sku_id' | 'variant_label';
    protoValue: unknown;
  }> = [
    { key: 'schema_version', protoValue: 1 },
    { key: 'external_shop_id', protoValue: '123' },
    { key: 'sku_id', protoValue: '789' },
    { key: 'variant_label', protoValue: 'Den, 128GB' },
  ];
  for (const { key, protoValue } of protoTopLevelCases) {
    const withoutKey: Record<string, unknown> = { ...valid };
    delete withoutKey[key];
    Object.defineProperty(Object.prototype, key, {
      value: protoValue,
      configurable: true,
      writable: true,
      enumerable: true,
    });
    try {
      assert.deepEqual(
        parse(withoutKey),
        { ok: false, field: key },
        `inherited Object.prototype.${key} must be rejected`
      );
    } finally {
      Reflect.deleteProperty(Object.prototype, key);
    }
  }
  const protoExtractorCases: Array<{
    key: 'source' | 'extension_version';
    field: 'extractor.source' | 'extractor.extension_version';
    protoValue: unknown;
  }> = [
    { key: 'source', field: 'extractor.source', protoValue: 'json_ld' },
    {
      key: 'extension_version',
      field: 'extractor.extension_version',
      protoValue: '2.1.0',
    },
  ];
  for (const { key, field, protoValue } of protoExtractorCases) {
    const extractorWithoutKey: Record<string, unknown> = {
      ...valid.extractor,
    };
    delete extractorWithoutKey[key];
    Object.defineProperty(Object.prototype, key, {
      value: protoValue,
      configurable: true,
      writable: true,
      enumerable: true,
    });
    try {
      assert.deepEqual(
        parse({ ...valid, extractor: extractorWithoutKey }),
        { ok: false, field },
        `inherited Object.prototype.${key} must be rejected on extractor`
      );
    } finally {
      Reflect.deleteProperty(Object.prototype, key);
    }
  }
  assert.deepEqual(
    [...rules.EXTENSION_MARKETPLACES],
    [
      'shopee',
      'lazada',
      'tiki',
      'tiktok',
      'cellphones',
      'tgdd',
      'fptshop',
      'hoangha',
      'didongviet',
      'phongvu',
      'dienmayxanh',
      'topzone',
      'gearvn',
      'nguyenkim',
      'shopdunk',
      'hacom',
      'clickbuy',
      'viettelstore',
      'pico',
      'mediamart',
      'memoryzone',
      'anphatpc',
    ]
  );
  assert.equal(rules.EXTENSION_MARKETPLACES.length, 22);

  const wave1To3Domains: ReadonlyArray<
    readonly [rules.ExtensionMarketplace, string]
  > = [
    ['dienmayxanh', 'dienmayxanh.com'],
    ['topzone', 'topzone.vn'],
    ['gearvn', 'gearvn.com'],
    ['nguyenkim', 'nguyenkim.com'],
    ['shopdunk', 'shopdunk.com'],
    ['hacom', 'hacom.vn'],
    ['clickbuy', 'clickbuy.com.vn'],
    ['viettelstore', 'viettelstore.vn'],
    ['pico', 'pico.vn'],
    ['mediamart', 'mediamart.vn'],
    ['memoryzone', 'memoryzone.com.vn'],
    ['anphatpc', 'anphatpc.com.vn'],
  ];
  for (const [marketplace, domain] of wave1To3Domains) {
    for (const host of [domain, `www.${domain}`, `a.b-c.${domain}`]) {
      const listingUrl = `https://${host}/products/item-1`;
      assert.ok(
        rules.isExtensionMarketplaceHost(marketplace, host),
        `${marketplace} must accept ${host}`
      );
      assert.ok(
        parse({ ...valid, marketplace, listing_url: listingUrl }).ok,
        `${marketplace} must accept ${listingUrl}`
      );
    }
    for (const badHost of [
      `evil${domain}`,
      `${domain}.evil.com`,
      `a..${domain}`,
      `.${domain}`,
      domain.replace('.', 'x'),
    ]) {
      assert.equal(
        rules.isExtensionMarketplaceHost(marketplace, badHost),
        false,
        `${marketplace} must reject ${badHost}`
      );
      const badRes = parse({
        ...valid,
        marketplace,
        listing_url: `https://${badHost}/products/item-1`,
      });
      assert.equal(badRes.ok, false, `${marketplace} must reject ${badHost}`);
      if (!badRes.ok) assert.equal(badRes.field, 'listing_url');
    }
    for (const badUrl of [
      `https://WWW.${domain}/products/item-1`,
      `https://${domain}:443/products/item-1`,
      `https://user@${domain}/products/item-1`,
    ]) {
      const badRes = parse({
        ...valid,
        marketplace,
        listing_url: badUrl,
      });
      assert.equal(badRes.ok, false, `${marketplace} must reject ${badUrl}`);
      if (!badRes.ok) assert.equal(badRes.field, 'listing_url');
    }
  }

  for (const [marketplace, foreignHost] of [
    ['tgdd', 'topzone.vn'],
    ['tgdd', 'dienmayxanh.com'],
    ['topzone', 'thegioididong.com'],
    ['topzone', 'www.thegioididong.com'],
    ['topzone', 'dienmayxanh.com'],
    ['topzone', 'shopee.vn'],
    ['dienmayxanh', 'thegioididong.com'],
    ['dienmayxanh', 'topzone.vn'],
    ['gearvn', 'hacom.vn'],
    ['shopee', 'topzone.vn'],
  ] as const) {
    assert.equal(
      rules.isExtensionMarketplaceHost(marketplace, foreignHost),
      false,
      `${marketplace} must reject foreign host ${foreignHost}`
    );
    const foreignRes = parse({
      ...valid,
      marketplace,
      listing_url: `https://${foreignHost}/item-1`,
    });
    assert.equal(
      foreignRes.ok,
      false,
      `${marketplace} must reject foreign host ${foreignHost}`
    );
    if (!foreignRes.ok) assert.equal(foreignRes.field, 'listing_url');
  }

  for (const m of rules.EXTENSION_MARKETPLACES) {
    assert.ok(rules.EXTENSION_MARKETPLACE_HOSTS[m].length > 0, m);
  }
}

function testReviewValue(): void {
  const phone = rules.getRatingCriteria('smartphones');
  const allRated: Record<string, number> = Object.fromEntries(
    phone.map((criterion) => [criterion.key, 4])
  );
  const generalLines: rules.ReviewValuePoint[] = [
    { kind: 'pro', criterionKey: null, body: 'Pin dùng cả ngày' },
    { kind: 'con', criterionKey: null, body: 'Sạc hơi chậm' },
  ];
  const criterionLines: rules.ReviewValuePoint[] = [
    { kind: 'pro', criterionKey: 'camera', body: 'Chụp đêm rõ nét' },
    { kind: 'con', criterionKey: 'display', body: 'Màn hơi tối ngoài nắng' },
  ];
  const base: rules.ReviewValueInput = {
    categorySlug: 'smartphones',
    gated: false,
    depth: 'detailed',
    criteriaRatings: allRated,
    verdict: 'Máy mượt, pin dùng hết ngày, đáng tiền trong tầm giá.',
    points: generalLines,
    hasRealPhoto: false,
    verifiedPurchase: false,
    helpfulVotes: 0,
    unhelpfulVotes: 0,
    authorTrust: null,
  };
  const value = (extra: Partial<rules.ReviewValueInput>) =>
    rules.reviewValue({ ...base, ...extra });
  const completeness = (extra: Partial<rules.ReviewValueInput>) =>
    value(extra).completeness;

  // The parts sum to 100, the completeness items to 35.
  const max = rules.REVIEW_VALUE_MAX;
  assert.equal(
    max.completeness + max.specificity + max.verified + max.helpful + max.trust,
    100
  );
  assert.equal(
    Object.values(rules.REVIEW_COMPLETENESS_POINTS).reduce((a, b) => a + b, 0),
    max.completeness
  );

  // A standard Rate review: criteria, verdict, a pro and a con make 25.
  const standard = value({});
  assert.equal(standard.completeness, 25);
  assert.equal(standard.specificity, 17);
  assert.equal(standard.trust, 5, 'unknown trust counts as 0.5');
  assert.equal(standard.score, 47);
  assert.equal(standard.tier, 'basic');
  assert.deepEqual(standard.gaps, ['criterion_points', 'photo', 'verified']);

  // Lines for two criteria and a photo: everything, and the "Đầy đủ" tier.
  const full = value({
    hasRealPhoto: true,
    points: [...generalLines, ...criterionLines],
  });
  assert.equal(full.completeness, 35);
  assert.equal(full.tier, 'complete');
  assert.deepEqual(full.gaps, ['verified']);
  // Verified, expert depth and a trusted writer: "Xuất sắc".
  const excellent = value({
    hasRealPhoto: true,
    points: [...generalLines, ...criterionLines],
    depth: 'expert_depth',
    verifiedPurchase: true,
    authorTrust: 1,
  });
  assert.equal(excellent.score, 80);
  assert.equal(excellent.tier, 'excellent');
  assert.deepEqual(excellent.gaps, []);
  // A high score without completeness stays "Cơ bản".
  assert.equal(
    value({
      depth: 'expert_depth',
      verifiedPurchase: true,
      authorTrust: 1,
      helpfulVotes: 500,
      verdict: null,
    }).tier,
    'basic'
  );

  // One skipped criterion loses the 10 points (6.4).
  const skipped = { ...allRated };
  delete skipped[phone.find((criterion) => !criterion.required)!.key];
  assert.equal(completeness({ criteriaRatings: skipped }), 15);
  assert.equal(completeness({ criteriaRatings: 'junk' }), 15);
  assert.equal(completeness({ criteriaRatings: [4, 4, 4] }), 15);
  assert.equal(
    completeness({ criteriaRatings: { ...allRated, value: 0 } }),
    15,
    'a star outside 1-5 is not a rating'
  );

  // A verdict shorter than the form's minimum, or with no words, does not count.
  assert.equal(completeness({ verdict: 'Tốt' }), 20);
  assert.equal(completeness({ verdict: '!'.repeat(30) }), 20);
  assert.equal(completeness({ verdict: null }), 20);

  // "Ưu: tốt. Nhược: không": a dodging con earns nothing (6.4).
  assert.equal(
    completeness({
      points: [
        generalLines[0]!,
        { kind: 'con', criterionKey: null, body: 'không có gì để chê' },
      ],
    }),
    15
  );
  // Copy-pasted lines count once: the same words as a pro and a con, a line
  // repeated under two criteria, a general line repeated under a criterion.
  assert.equal(
    completeness({
      points: [
        generalLines[0]!,
        { kind: 'con', criterionKey: null, body: 'Pin dùng cả ngày!' },
      ],
    }),
    15
  );
  assert.equal(
    completeness({
      points: [
        ...generalLines,
        { kind: 'pro', criterionKey: 'battery', body: 'Pin dùng cả ngày' },
        { kind: 'pro', criterionKey: 'camera', body: 'PIN dùng cả ngày.' },
      ],
    }),
    25
  );
  assert.equal(
    completeness({
      points: [
        { kind: 'pro', criterionKey: 'camera', body: 'Chụp đêm rõ nét' },
        { kind: 'pro', criterionKey: 'battery', body: 'Chụp đêm rõ nét' },
        ...generalLines,
      ],
    }),
    25,
    'the same line under two criteria is one criterion'
  );
  assert.equal(
    completeness({
      points: [
        ...generalLines,
        { kind: 'pro', criterionKey: 'camera', body: 'Chụp đêm rõ nét' },
        { kind: 'pro', criterionKey: 'camera', body: 'Quay video ổn định' },
      ],
    }),
    25,
    'two lines of one criterion are not two criteria'
  );
  assert.equal(
    completeness({
      points: [
        ...generalLines,
        { kind: 'pro', criterionKey: 'anc', body: 'Chống ồn rất tốt' },
        { kind: 'pro', criterionKey: 'toString', body: 'Chụp đêm rõ nét' },
      ],
    }),
    25,
    'keys the category does not have count for nothing'
  );
  // Junk lines and lines outside the form's lengths count for nothing.
  assert.equal(
    completeness({
      points: [
        { kind: 'pro', criterionKey: null, body: 'aaaaaaaa' },
        { kind: 'con', criterionKey: null, body: 'Sạc chậm '.repeat(30) },
      ],
    }),
    15
  );
  assert.equal(completeness({ points: 'junk' as never }), 15);
  assert.equal(completeness({ points: [null as never] }), 15);
  // A copy typed without diacritics or spaces is the same line.
  assert.equal(
    completeness({
      points: [
        generalLines[0]!,
        { kind: 'con', criterionKey: null, body: 'Pin dung ca ngay' },
      ],
    }),
    15
  );
  assert.equal(
    completeness({
      points: [
        ...generalLines,
        { kind: 'pro', criterionKey: 'battery', body: 'Pindung ca ngay' },
        { kind: 'con', criterionKey: 'display', body: 'SAC HOI CHAM' },
      ],
    }),
    25
  );
  // Praise alone and dodges earn nothing, as a pro or under a criterion.
  assert.equal(
    completeness({
      points: [
        { kind: 'pro', criterionKey: null, body: 'Rất tốt' },
        generalLines[1]!,
      ],
    }),
    15
  );
  assert.equal(
    completeness({
      points: [
        ...generalLines,
        { kind: 'pro', criterionKey: 'battery', body: 'rất tốt' },
        { kind: 'pro', criterionKey: 'camera', body: 'sản phẩm ok lắm' },
        { kind: 'con', criterionKey: 'display', body: 'không có gì để chê' },
      ],
    }),
    25
  );
  // Lines AI extracted from a marketplace review earn nothing.
  assert.equal(
    completeness({
      points: [...generalLines, ...criterionLines].map((point) => ({
        ...point,
        method: 'ai' as const,
      })),
    }),
    15
  );
  // A category without its own criteria list has no criteria to complete.
  assert.equal(completeness({ categorySlug: null }), 15);
  assert.equal(completeness({ categorySlug: 'printers' }), 15);
  // A verdict that repeats a line, or longer than the form allows, earns nothing.
  const longLine = 'Pin dùng cả ngày với nhu cầu vừa phải';
  assert.equal(
    completeness({
      verdict: longLine,
      points: [
        { kind: 'pro', criterionKey: null, body: longLine },
        generalLines[1]!,
      ],
    }),
    20
  );
  assert.equal(completeness({ verdict: 'Máy dùng tốt. '.repeat(30) }), 20);

  // Filling the boxes on a superficial text earns no completeness, and
  // padding cannot raise specificity past its depth.
  const lowEffort = value({ depth: 'low_effort' });
  assert.equal(lowEffort.completeness, 0);
  assert.equal(lowEffort.gaps[0], 'detail');
  assert.equal(value({ depth: 'filler' }).specificity, 0);
  assert.equal(value({ depth: 'expert_depth' }).specificity, max.specificity);
  assert.equal(value({ depth: 'bogus' as never }).specificity, 0);

  // Gated: 0 however complete, and no tier.
  const gated = value({ gated: true, verifiedPurchase: true });
  assert.equal(gated.score, 0);
  assert.equal(gated.completeness, 0);
  assert.equal(gated.tier, null);

  // An imported review: no lines, no criteria, verified, a few votes.
  const imported = value({
    criteriaRatings: null,
    verdict: null,
    points: [],
    depth: 'specific_short',
    verifiedPurchase: true,
    helpfulVotes: 3,
  });
  assert.equal(imported.completeness, 0);
  assert.equal(imported.verified, 15);
  assert.equal(imported.tier, 'basic');
  // With a photo it earns completeness, but not weight: no pros and cons (6.2).
  const importedPhoto = value({
    criteriaRatings: null,
    verdict: null,
    points: [],
    depth: 'specific_short',
    hasRealPhoto: true,
  });
  assert.equal(importedPhoto.completeness, 5);
  assert.equal(importedPhoto.weightCompleteness, 0);
  assert.equal(full.weightCompleteness, 35);
  assert.equal(standard.weightCompleteness, 25);
  assert.equal(value({ hasRealPhoto: true }).weightCompleteness, 30);
  assert.equal(gated.weightCompleteness, 0);
  // Malformed input never throws.
  assert.equal(rules.reviewValue(null as never).score, 5);
  assert.equal(rules.reviewValue(null as never).tier, 'basic');

  // Helpful votes through the Wilson bound: a few votes do not jump.
  assert.equal(rules.wilsonLowerBound(0, 0), 0);
  assert.equal(rules.wilsonLowerBound(Number.NaN, -1), 0);
  assert.ok(rules.wilsonLowerBound(90, 10) > rules.wilsonLowerBound(2, 0));
  assert.equal(value({ helpfulVotes: 2 }).helpful, 6.85);
  assert.ok(value({ helpfulVotes: 1e12 }).helpful <= max.helpful);
  assert.equal(value({ authorTrust: 7 }).trust, 10);
  assert.equal(value({ authorTrust: Number.NaN }).trust, 5);
  assert.equal(value({ authorTrust: -1 }).trust, 0);

  // D6: x1.00 to x1.25 on the stored weight, capped at 3.
  assert.equal(rules.completenessWeightFactor(0), 1);
  assert.equal(rules.completenessWeightFactor(35), 1.25);
  assert.equal(rules.completenessWeightFactor(25), 1.1786);
  assert.equal(rules.completenessWeightFactor(99), 1.25);
  assert.equal(rules.completenessWeightFactor(-4), 1);
  assert.equal(rules.completenessWeightFactor('35'), 1);
  assert.equal(rules.completenessWeightFactor(undefined), 1);
  assert.equal(rules.reviewRatingWeight(1, 35), 1.25);
  assert.equal(rules.reviewRatingWeight(2.8, 35), 3);
  assert.equal(rules.reviewRatingWeight(0, 35), 0);
  assert.equal(rules.reviewRatingWeight(-1, 35), 0);
  assert.equal(rules.reviewRatingWeight(Number.NaN, 35), 0);
  assert.equal(rules.reviewRatingWeight(Infinity, 0), 3);
  // Acceptance: a complete review weighs at most 25% more than the same
  // review with nothing; an imported one without pros and cons keeps its weight.
  assert.ok(
    rules.reviewRatingWeight(1, full.completeness) <=
      1.25 * rules.reviewRatingWeight(1, 0)
  );
  assert.equal(rules.reviewRatingWeight(1.4, imported.completeness), 1.4);

  // Criteria versioning: pre-v7/v8 reviews keep full completeness and tier
  // when scored with their stored criteriaVersion.
  const allRatedFor = (slug: string, version?: number | null) =>
    Object.fromEntries(
      rules.getRatingCriteria(slug, version).map((cr) => [cr.key, 4])
    );

  // tvs v2 (6 criteria, no `gaming`) vs v7 (7 criteria, with `gaming`)
  const tvV2Ratings = allRatedFor('tvs', 2);
  const tvV2Input: rules.ReviewValueInput = {
    ...base,
    categorySlug: 'tvs',
    criteriaVersion: 2,
    criteriaRatings: tvV2Ratings,
    hasRealPhoto: true,
    points: [
      ...generalLines,
      {
        kind: 'pro',
        criterionKey: 'display',
        body: 'Hình ảnh sắc nét rõ ràng',
      },
      {
        kind: 'con',
        criterionKey: 'software',
        body: 'Hệ điều hành phản hồi hơi chậm',
      },
    ],
  };
  const tvV2Scored = rules.reviewValue(tvV2Input);
  assert.equal(tvV2Scored.completeness, 35);
  assert.equal(tvV2Scored.tier, 'complete');
  assert.deepEqual(tvV2Scored.gaps, ['verified']);
  // Without criteriaVersion, the v2 review misses v7 `gaming` and drops to basic.
  const tvV2WithoutVersion = rules.reviewValue({
    ...tvV2Input,
    criteriaVersion: undefined,
  });
  assert.equal(tvV2WithoutVersion.completeness, 25);
  assert.equal(tvV2WithoutVersion.tier, 'basic');
  assert.ok(tvV2WithoutVersion.gaps.includes('criteria'));

  const tvV7Scored = rules.reviewValue({
    ...tvV2Input,
    criteriaVersion: 7,
    criteriaRatings: allRatedFor('tvs', 7),
    points: [
      ...generalLines,
      {
        kind: 'pro',
        criterionKey: 'gaming',
        body: 'Chơi game PS5 120Hz rất mượt',
      },
      {
        kind: 'con',
        criterionKey: 'software',
        body: 'Hệ điều hành phản hồi hơi chậm',
      },
    ],
  });
  assert.equal(tvV7Scored.completeness, 35);
  assert.equal(tvV7Scored.tier, 'complete');

  // monitors v6 (`display`, `performance`) vs v7 (`color`, `response_time`, `brightness`)
  const monitorV6Input: rules.ReviewValueInput = {
    ...base,
    categorySlug: 'monitors',
    criteriaVersion: 6,
    criteriaRatings: allRatedFor('monitors', 6),
    hasRealPhoto: true,
    points: [
      ...generalLines,
      {
        kind: 'pro',
        criterionKey: 'display',
        body: 'Tấm nền hiển thị sắc nét',
      },
      {
        kind: 'con',
        criterionKey: 'performance',
        body: 'Thời gian phản hồi hơi chậm',
      },
    ],
  };
  const monitorV6Scored = rules.reviewValue(monitorV6Input);
  assert.equal(monitorV6Scored.completeness, 35);
  assert.equal(monitorV6Scored.tier, 'complete');
  // Without criteriaVersion, monitors v6 loses 10 (criteria) + 5 (criterionPoints).
  const monitorV6WithoutVersion = rules.reviewValue({
    ...monitorV6Input,
    criteriaVersion: null,
  });
  assert.equal(monitorV6WithoutVersion.completeness, 20);
  assert.equal(monitorV6WithoutVersion.tier, 'basic');
  assert.ok(monitorV6WithoutVersion.gaps.includes('criteria'));
  assert.ok(monitorV6WithoutVersion.gaps.includes('criterion_points'));

  const monitorV7Scored = rules.reviewValue({
    ...monitorV6Input,
    criteriaVersion: 7,
    criteriaRatings: allRatedFor('monitors', 7),
    points: [
      ...generalLines,
      { kind: 'pro', criterionKey: 'color', body: 'Màu sắc chuẩn sRGB đẹp' },
      {
        kind: 'con',
        criterionKey: 'brightness',
        body: 'Độ sáng ngoài trời chưa cao',
      },
    ],
  });
  assert.equal(monitorV7Scored.completeness, 35);
  assert.equal(monitorV7Scored.tier, 'complete');

  // restaurants v3 and v8
  for (const ver of [3, 8] as const) {
    const restScored = rules.reviewValue({
      ...base,
      categorySlug: 'restaurants',
      criteriaVersion: ver,
      criteriaRatings: allRatedFor('restaurants', ver),
      hasRealPhoto: true,
      points: [
        ...generalLines,
        {
          kind: 'pro',
          criterionKey: 'food_quality',
          body: 'Món ăn nêm nếm đậm đà',
        },
        {
          kind: 'con',
          criterionKey: 'price',
          body: 'Giá hơi cao so với mặt bằng',
        },
      ],
    });
    assert.equal(restScored.completeness, 35, `restaurants v${ver}`);
    assert.equal(restScored.tier, 'complete', `restaurants v${ver}`);
  }

  // hotels v3 (`value`) vs v8 (`features`, `value`)
  const hotelsV3Input: rules.ReviewValueInput = {
    ...base,
    categorySlug: 'hotels',
    criteriaVersion: 3,
    criteriaRatings: allRatedFor('hotels', 3),
    hasRealPhoto: true,
    points: [
      ...generalLines,
      {
        kind: 'pro',
        criterionKey: 'room_quality',
        body: 'Phòng rộng giường nệm êm ái',
      },
      {
        kind: 'con',
        criterionKey: 'value',
        body: 'Giá phòng cuối tuần hơi cao',
      },
    ],
  };
  assert.equal(rules.reviewValue(hotelsV3Input).completeness, 35);
  assert.equal(
    rules.reviewValue({ ...hotelsV3Input, criteriaVersion: 8 }).completeness,
    25
  );

  // credit-cards v5 (`speed`) vs v8 (`rewards`)
  const cardV5Input: rules.ReviewValueInput = {
    ...base,
    categorySlug: 'credit-cards',
    criteriaVersion: 5,
    criteriaRatings: allRatedFor('credit-cards', 5),
    hasRealPhoto: true,
    points: [
      ...generalLines,
      {
        kind: 'pro',
        criterionKey: 'speed',
        body: 'Duyệt và phát hành thẻ rất nhanh',
      },
      { kind: 'con', criterionKey: 'price', body: 'Phí thường niên hơi cao' },
    ],
  };
  const cardV5Scored = rules.reviewValue(cardV5Input);
  assert.equal(cardV5Scored.completeness, 35);
  assert.equal(cardV5Scored.tier, 'complete');
  const cardV5WithoutVersion = rules.reviewValue({
    ...cardV5Input,
    criteriaVersion: undefined,
  });
  assert.equal(cardV5WithoutVersion.completeness, 20);
  assert.equal(cardV5WithoutVersion.tier, 'basic');

  const cardV8Scored = rules.reviewValue({
    ...cardV5Input,
    criteriaVersion: 8,
    criteriaRatings: allRatedFor('credit-cards', 8),
    points: [
      ...generalLines,
      {
        kind: 'pro',
        criterionKey: 'rewards',
        body: 'Hoàn tiền siêu thị rất hấp dẫn',
      },
      { kind: 'con', criterionKey: 'price', body: 'Phí thường niên hơi cao' },
    ],
  });
  assert.equal(cardV8Scored.completeness, 35);
  assert.equal(cardV8Scored.tier, 'complete');
}

function testRatingUseCasePresets(): void {
  assert.deepEqual(rules.RATING_DEVICE_CATEGORIES, [
    'smartphones',
    'tablets',
    'laptops',
    'smartwatches',
    'earbuds',
  ]);
  for (const id of rules.RATING_USE_CASE_PRESET_IDS) {
    assert.equal(rules.isUseCasePresetId(id), true, id);
  }
  for (const bad of ['__proto__', 'constructor', 'toString', '', null, 42]) {
    assert.equal(rules.isUseCasePresetId(bad), false, String(bad));
  }

  for (const slug of rules.RATING_DEVICE_CATEGORIES) {
    const criteria = rules.getRatingCriteria(slug);
    const validKeys = new Set<string>(criteria.map((c) => c.key));
    const presets = rules.getRatingUseCasePresets(slug);
    assert.ok(presets.length >= 5, `${slug} must define at least 5 presets`);
    assert.equal(presets[0]?.id, 'default', `${slug} first preset is default`);
    assert.equal(
      new Set(presets.map((p) => p.id)).size,
      presets.length,
      `${slug} preset ids must be unique`
    );

    // Default preset matches getRatingCriteria weights exactly.
    for (const c of criteria) {
      assert.equal(
        presets[0]!.weights[c.key],
        c.weight,
        `${slug}:default:${c.key} must match official criterion weight`
      );
    }

    for (const preset of presets) {
      for (const [loc, text] of Object.entries(preset.label)) {
        assert.ok(text.trim(), `${slug}:${preset.id}:${loc} must be non-empty`);
        assert.doesNotMatch(
          text,
          /[\u2013\u2014]/,
          `${slug}:${preset.id}:${loc} must not contain en/em dashes`
        );
      }
      const entries = Object.entries(preset.weights);
      assert.equal(
        entries.length,
        criteria.length,
        `${slug}:${preset.id} must specify weights for all category criteria`
      );
      let sum = 0;
      for (const [key, w] of entries) {
        assert.ok(
          validKeys.has(key),
          `${slug}:${preset.id} contains unknown criterion ${key}`
        );
        assert.ok(
          typeof w === 'number' && Number.isInteger(w) && w >= 0 && w <= 100,
          `${slug}:${preset.id}:${key} weight must be integer 0..100`
        );
        sum += w;
      }
      assert.equal(sum, 100, `${slug}:${preset.id} weights must sum to 100`);
    }
  }

  // Prototype and unknown category guards fall back to smartphones safely.
  for (const fallbackSlug of [
    '__proto__',
    'constructor',
    'toString',
    'unknown-cat',
    '',
    null,
    undefined,
  ]) {
    assert.deepEqual(
      rules.getRatingUseCasePresets(fallbackSlug),
      rules.getRatingUseCasePresets('smartphones'),
      `fallback for ${String(fallbackSlug)}`
    );
  }
  assert.deepEqual(
    rules.getRatingUseCasePresets('  LAPTOPS\u0000 '),
    rules.getRatingUseCasePresets('laptops')
  );
  const gamingPhone = rules.getRatingUseCasePresets('smartphones')[1]!;
  assert.equal(
    rules.getRatingUseCasePresetLabel(gamingPhone, 'vi'),
    'Cày game & pin trâu'
  );
  assert.equal(
    rules.getRatingUseCasePresetLabel(gamingPhone, 'en-US'),
    'Gaming & battery'
  );
  assert.equal(
    rules.getRatingUseCasePresetLabel(gamingPhone, 'cs-CZ'),
    'Hraní her a výdrž'
  );
}

function testWaveE1E2Readiness(): void {
  assert.equal(rules.RATING_CRITERIA_VERSION, 1);
  assert.equal(rules.RATING_CRITERIA_V2_VERSION, 2);
  assert.equal(rules.RATING_CRITERIA_V3_VERSION, 3);
  assert.equal(rules.RATING_CRITERIA_CATEGORIES.length, 6);
  assert.equal(rules.RATING_CRITERIA_ALL_CATEGORIES.length, 39);

  const expectedWeights: Record<string, Record<string, number>> = {
    tvs: {
      display: 35,
      sound: 10,
      gaming: 10,
      software: 10,
      design: 10,
      connectivity: 5,
      value: 20,
    },
    'air-conditioners': {
      cooling: 30,
      energy_efficiency: 20,
      noise: 15,
      durability: 10,
      features: 10,
      value: 15,
    },
    refrigerators: {
      cooling: 25,
      energy_efficiency: 20,
      capacity: 15,
      noise: 15,
      design: 10,
      value: 15,
    },
    'washing-machines': {
      wash_quality: 30,
      noise: 15,
      energy_efficiency: 15,
      durability: 15,
      features: 10,
      value: 15,
    },
    'air-purifiers': {
      filtration: 30,
      noise: 20,
      filter_cost: 15,
      features: 10,
      design: 10,
      value: 15,
    },
    'bank-savings': {
      service_quality: 35,
      price: 25,
      attitude: 20,
      speed: 20,
    },
    'internet-telecom': {
      service_quality: 35,
      price: 25,
      attitude: 20,
      speed: 20,
    },
  };

  for (const slug of ['smartwatches', 'unknown-category', null]) {
    assert.equal(
      rules.getRatingCriteriaVersion(slug),
      1,
      `Expected v1 for ${String(slug)}`
    );
  }
  assert.equal(rules.getRatingCriteriaVersion('services'), 8);

  for (const [slug, weights] of Object.entries(expectedWeights)) {
    // TVs were rebuilt at v7 (DOS/Rate#2065) and the remaining E1/E2 categories
    // at v8 (DOS/Rate#2070); their v2 lists are kept for old reviews.
    assert.equal(
      rules.getRatingCriteriaVersion(slug),
      slug === 'tvs' ? 7 : 8,
      `Expected v8 (v7 for tvs) for ${slug}`
    );
    assert.equal(rules.hasRatingCriteria(slug), true);
    const list = rules.getRatingCriteria(slug, slug === 'tvs' ? 7 : 2);
    const sum = list.reduce((acc, item) => acc + item.weight, 0);
    assert.equal(sum, 100, `Expected sum 100 for ${slug}`);
    const requiredList = list.filter((item) => item.required);
    assert.equal(
      requiredList.length,
      1,
      `Expected exactly 1 required criterion for ${slug}`
    );
    assert.deepEqual(
      Object.fromEntries(list.map((item) => [item.key, item.weight])),
      weights,
      `Weights mismatch for ${slug}`
    );
    for (const item of list) {
      assert.ok(item.label.vi && item.label.en && item.label.cs);
    }
    const presets = rules.getRatingUseCasePresets(slug);
    assert.ok(presets.length >= 1);
    const presetSum = Object.values(presets[0]!.weights).reduce<number>(
      (acc, w) => acc + (w ?? 0),
      0
    );
    assert.equal(presetSum, 100);
  }

  assert.equal(SupportedEcommercePlatformSchema.options.length, 22);
  assert.deepEqual(SupportedServicePlatformSchema.options, [
    'vietcombank',
    'acb',
    'vnpt',
    'fpttelecom',
    'vpbank',
    'vib',
    'techcombank',
    'sacombank',
    'tpbank',
    'hsbc',
    'shinhan',
    'vietinbank',
    'agribank',
    'mbbank',
    'ocb',
    'msb',
    'bidv',
    'hdbank',
    'nhanhoa',
    'pavietnam',
    'hostvn',
    'bkns',
    'longvan',
    'vinahost',
  ]);
  for (const p of [
    'shopee',
    'vietcombank',
    'acb',
    'vnpt',
    'fpttelecom',
    'vpbank',
    'vib',
    'techcombank',
    'sacombank',
    'tpbank',
    'hsbc',
    'shinhan',
    'vietinbank',
    'agribank',
    'mbbank',
    'ocb',
    'msb',
    'bidv',
    'hdbank',
  ]) {
    assert.equal(SupportedIngestionPlatformSchema.safeParse(p).success, true);
  }
  assert.equal(
    SupportedEcommercePlatformSchema.safeParse('vietcombank').success,
    false
  );
  for (const bankPlatform of [
    'vpbank',
    'vib',
    'techcombank',
    'sacombank',
    'tpbank',
    'hsbc',
    'shinhan',
    'vietinbank',
    'agribank',
    'mbbank',
    'ocb',
    'msb',
    'bidv',
    'hdbank',
  ]) {
    assert.equal(
      SupportedEcommercePlatformSchema.safeParse(bankPlatform).success,
      false,
      `${bankPlatform} must stay out of SupportedEcommercePlatformSchema`
    );
  }

  const serviceScraped = ScrapedProductSchema.parse({
    platform: 'vietcombank',
    itemId: 'vcb-12m',
    shopId: 'vietcombank',
    url: 'https://www.vietcombank.com.vn/rates',
    title: 'Vietcombank 12M Online Savings',
    entity_type: 'service',
    category_slug: 'bank-savings',
    priceMin: 4.75,
    priceMax: 5.4,
    currency: 'PCT',
    metadata: { term_months: 12 },
    shop: {
      shopId: 'vietcombank',
      name: 'Vietcombank',
      isMall: true,
    },
  });
  assert.equal(serviceScraped.platform, 'vietcombank');
  assert.equal(serviceScraped.entity_type, 'service');
  assert.equal(serviceScraped.category_slug, 'bank-savings');
  assert.equal(serviceScraped.currency, 'PCT');
  assert.equal(serviceScraped.priceMin, 4.75);
  assert.equal(serviceScraped.priceMax, 5.4);

  const passthroughSpecs = ProductSpecificationsSchema.parse({
    category_slug: 'air-conditioners',
    cooling: { capacity_btu: 9000, refrigerant: 'R32' },
  });
  assert.deepEqual((passthroughSpecs as Record<string, unknown>).cooling, {
    capacity_btu: 9000,
    refrigerant: 'R32',
  });

  const passthroughKeySpecs = KeySpecsSchema.parse({
    cooling_btu: '9000 BTU',
    inverter: 'Yes',
  });
  assert.equal(
    (passthroughKeySpecs as Record<string, unknown>).cooling_btu,
    '9000 BTU'
  );

  const tvScoped = rules.applyCategorySpecTemplate(
    'tvs',
    {
      specifications: {
        display: { size: '55 inch', protection: 'Gorilla Glass' },
        camera: { main: '50MP' },
        cellular: { has_5g: true },
        multimedia: { speakers: '20W' },
      },
      key_specs: { screen: '55 inch 4K OLED', ram: '8GB', camera: '50MP' },
      ram_gb: 8,
      storage_gb: 128,
      screen_size_inch: 55,
      has_5g: true,
    },
    { forStorage: true }
  );
  assert.equal(tvScoped.screen_size_inch, 55);
  assert.equal(tvScoped.ram_gb, null);
  assert.equal(tvScoped.storage_gb, null);
  assert.equal(tvScoped.has_5g, false);
  assert.deepEqual(tvScoped.key_specs, { screen: '55 inch 4K OLED' });
  assert.equal(
    (tvScoped.specifications as Record<string, unknown>).camera,
    undefined
  );
  assert.deepEqual(
    (tvScoped.specifications as Record<string, unknown>).display,
    { size: '55 inch' }
  );

  const acScoped = rules.applyCategorySpecTemplate(
    'air-conditioners',
    {
      specifications: {
        camera: { main: '50MP' },
        cooling: { btu: 12000 },
      },
      key_specs: { ram: '8GB', cooling_btu: '12000 BTU' },
      ram_gb: 8,
      storage_gb: 128,
      screen_size_inch: 6.7,
      has_5g: true,
    },
    { forStorage: true }
  );
  assert.equal(acScoped.screen_size_inch, null);
  assert.equal(acScoped.ram_gb, null);
  assert.equal(acScoped.storage_gb, null);
  assert.equal(acScoped.has_5g, false);
  assert.deepEqual(acScoped.key_specs, { cooling_btu: '12000 BTU' });
  assert.deepEqual(
    (acScoped.specifications as Record<string, unknown>).cooling,
    { btu: 12000 }
  );

  assert.equal(
    rules.minimumListingPriceVnd(['Vietcombank 12M'], {
      categorySlug: 'bank-savings',
      entityType: 'service',
      currency: 'PCT',
    }),
    0
  );
  assert.equal(
    rules.minimumListingPriceVnd(['VNPT Home Net'], {
      categorySlug: 'internet-telecom',
    }),
    0
  );
  assert.equal(
    rules.minimumListingPriceVnd(['Xiaomi Smart Air Purifier'], {
      categorySlug: 'air-purifiers',
    }),
    rules.MINIMUM_APPLIANCE_PRICE_FLOOR_VND
  );
  assert.equal(
    rules.minimumListingPriceVnd(['LG DualCool'], {
      categorySlug: 'air-conditioners',
    }),
    rules.MINIMUM_DEVICE_PRICE_FLOOR_VND
  );
  assert.equal(
    rules.minimumListingPriceVnd(['Op lung iPhone 16']),
    rules.MINIMUM_DEVICE_PRICE_FLOOR_VND
  );
}

function testWaveE5Readiness(): void {
  // Criteria v4 mirrors DOS/DOS.Me#1989 rows exactly (key, weight, required, position).
  assert.equal(rules.RATING_CRITERIA_V4_VERSION, 4);
  assert.deepEqual([...rules.V4_RATING_CRITERIA_CATEGORIES].sort(), [
    'dental-clinics',
    'gyms-fitness',
  ]);
  const snap = (slug: string, version?: number) =>
    rules
      .getRatingCriteria(slug, version)
      .map(
        (cr) =>
          `${cr.key}:${cr.weight}:${cr.specGroup ?? '-'}:${cr.required ? 1 : 0}`
      );
  assert.deepEqual(snap('dental-clinics', 4), [
    'service_quality:30:-:0',
    'hygiene:25:-:0',
    'service_attitude:20:-:0',
    'price:15:-:1',
    'location:10:-:0',
  ]);
  assert.deepEqual(snap('gyms-fitness', 4), [
    'quality:30:-:0',
    'hygiene:20:-:0',
    'service_attitude:15:-:0',
    'location:15:-:0',
    'value:20:-:1',
  ]);
  for (const slug of ['dental-clinics', 'gyms-fitness']) {
    assert.equal(rules.getRatingCriteriaVersion(slug), 8, slug);
    assert.equal(rules.getRatingCriteriaVersion(` ${slug.toUpperCase()} `), 8);
    assert.deepEqual(rules.getRatingCriteriaVersions(slug), [4, 8]);
    assert.equal(rules.hasRatingCriteria(slug), true);
    assert.equal(rules.V3_RATING_CRITERIA_CATEGORIES.has(slug), false);
    assert.ok(rules.RATING_CRITERIA_ALL_CATEGORIES.includes(slug));
    assert.equal(rules.RATING_CRITERIA_CATEGORIES.includes(slug), false);
    const presets = rules.getRatingUseCasePresets(slug);
    assert.equal(presets.length, 1);
    assert.equal(presets[0]!.id, 'default');
    assert.deepEqual(
      presets[0]!.weights,
      Object.fromEntries(
        rules.getRatingCriteria(slug).map((cr) => [cr.key, cr.weight])
      )
    );
    assert.deepEqual(rules.mapLegacyCriteriaRatings(slug, { value: 5 }), {});
    const tmpl = rules.getCategorySpecTemplate(slug);
    assert.equal(tmpl.ram, false);
    assert.equal(tmpl.storage, false);
    assert.equal(tmpl.screen, false);
    assert.equal(tmpl.has5g, false);
    assert.equal(
      rules.minimumListingPriceVnd(['Gói tập 12 tháng'], {
        categorySlug: slug,
      }),
      0,
      `Expected 0 floor for ${slug}`
    );
  }
  // Existing versions stay pinned.
  assert.equal(rules.getRatingCriteriaVersion('cafes'), 8);
  assert.equal(rules.getRatingCriteriaVersion('tvs'), 7);
  assert.equal(rules.getRatingCriteriaVersion('smartphones'), 7);
  assert.equal(rules.getRatingCriteriaVersion('smartwatches'), 1);

  // Clinic and gym vocabulary lands on the right criterion and stays strictly
  // scoped to dental-clinics / gyms-fitness (never leaks into existing categories).
  assert.equal(
    rules.assignPointCriterion(
      'dental-clinics',
      null,
      'Phòng khám vô trùng kỹ lưỡng'
    ),
    'hygiene'
  );
  assert.equal(
    rules.assignPointCriterion(
      'dental-clinics',
      null,
      'Bác sĩ điều trị tay nghề cao'
    ),
    'service_quality'
  );
  assert.equal(
    rules.assignPointCriterion('dental-clinics', null, 'Bác sĩ tư vấn kỹ'),
    'service_attitude'
  );
  assert.equal(
    rules.assignPointCriterion('restaurants', null, 'Bác sĩ cũng hay ăn ở đây'),
    null
  );
  assert.equal(
    rules.assignPointCriterion(
      'gyms-fitness',
      null,
      'Bác sĩ cũng hay tập ở đây'
    ),
    null
  );
  assert.equal(
    rules.assignPointCriterion('cafes', null, 'Vô trùng sạch đẹp'),
    null
  );
  assert.equal(
    rules.assignPointCriterion('services', null, 'Tay nghề cao'),
    null
  );
  assert.equal(
    rules.assignPointCriterion('mother-baby', null, 'Thiết bị nhỏ gọn dễ mang'),
    null
  );
  assert.equal(
    rules.assignPointCriterion(
      'gyms-fitness',
      null,
      'Máy tập mới, nhiều lớp tập'
    ),
    'quality'
  );
  assert.equal(
    rules.assignPointCriterion(
      'gyms-fitness',
      null,
      'Huấn luyện viên nhiệt tình'
    ),
    'service_attitude'
  );
  assert.equal(
    rules.assignPointCriterion(
      'gyms-fitness',
      null,
      'Huấn luyện viên theo sát buổi tập'
    ),
    'service_attitude'
  );

  assert.equal(RATE_ROUTES.DENTAL_CLINICS, '/dental-clinics');
  assert.equal(RATE_ROUTES.GYMS_FITNESS, '/gyms-fitness');
}

function testWaveE5Phase2Readiness(): void {
  // Criteria v5 mirrors DOS/DOS.Me#2025 rows byte-for-byte (key, weight, required, position).
  assert.equal(rules.RATING_CRITERIA_V5_VERSION, 5);
  assert.deepEqual([...rules.V5_RATING_CRITERIA_CATEGORIES].sort(), [
    'credit-cards',
    'english-centers',
    'spas-aesthetics',
  ]);
  const snap = (slug: string, version?: number) =>
    rules
      .getRatingCriteria(slug, version)
      .map(
        (cr) =>
          `${cr.key}:${cr.weight}:${cr.specGroup ?? '-'}:${cr.required ? 1 : 0}`
      );
  assert.deepEqual(snap('spas-aesthetics', 5), [
    'service_quality:30:-:0',
    'hygiene:25:-:0',
    'service_attitude:20:-:0',
    'price:15:-:1',
    'ambiance:10:-:0',
  ]);
  assert.deepEqual(snap('english-centers', 5), [
    'service_quality:35:-:0',
    'service_attitude:20:-:0',
    'quality:15:-:0',
    'location:10:-:0',
    'value:20:-:1',
  ]);
  assert.deepEqual(snap('credit-cards', 5), [
    'features:30:-:0',
    'price:25:-:1',
    'service_quality:20:-:0',
    'speed:15:-:0',
    'ease_of_use:10:-:0',
  ]);

  // Verify exact vi/en/cs labels for all 15 v5 criteria (kept in history).
  const labels = (slug: string, version?: number) =>
    rules
      .getRatingCriteria(slug, version)
      .map((cr) => [cr.key, cr.label.vi, cr.label.en, cr.label.cs]);
  assert.deepEqual(labels('spas-aesthetics', 5), [
    [
      'service_quality',
      'Hiệu quả & tay nghề',
      'Treatment effectiveness & skill',
      'Účinnost a odbornost',
    ],
    [
      'hygiene',
      'Vệ sinh & an toàn',
      'Hygiene & safety',
      'Hygiena a bezpečnost',
    ],
    [
      'service_attitude',
      'Tư vấn & không chèo kéo',
      'Consultation & no hard-sell',
      'Konzultace bez nátlaku',
    ],
    ['price', 'Chi phí minh bạch', 'Price transparency', 'Transparentnost cen'],
    [
      'ambiance',
      'Không gian & thư giãn',
      'Ambiance & comfort',
      'Prostředí a pohodlí',
    ],
  ]);
  assert.deepEqual(labels('english-centers', 5), [
    [
      'service_quality',
      'Chất lượng giảng dạy',
      'Teaching quality',
      'Kvalita výuky',
    ],
    [
      'service_attitude',
      'Giáo viên & hỗ trợ',
      'Teachers & support',
      'Lektoři a podpora',
    ],
    [
      'quality',
      'Giáo trình & cơ sở vật chất',
      'Curriculum & facilities',
      'Osnovy a zázemí',
    ],
    ['location', 'Vị trí & lịch học', 'Location & schedule', 'Poloha a rozvrh'],
    ['value', 'Học phí xứng đáng', 'Value for tuition', 'Poměr ceny a přínosu'],
  ]);
  assert.deepEqual(labels('credit-cards', 5), [
    [
      'features',
      'Hoàn tiền & ưu đãi',
      'Cashback & rewards',
      'Cashback a výhody',
    ],
    [
      'price',
      'Phí thường niên & lãi suất',
      'Annual fee & interest',
      'Roční poplatek a úroky',
    ],
    [
      'service_quality',
      'Hỗ trợ & khiếu nại',
      'Support & dispute handling',
      'Podpora a reklamace',
    ],
    [
      'speed',
      'Tốc độ duyệt & mở thẻ',
      'Approval & issuance speed',
      'Rychlost schválení',
    ],
    [
      'ease_of_use',
      'Ứng dụng & quản lý thẻ',
      'App & card management',
      'Aplikace a správa karty',
    ],
  ]);

  for (const slug of ['spas-aesthetics', 'english-centers', 'credit-cards']) {
    assert.equal(rules.getRatingCriteriaVersion(slug), 8, slug);
    assert.equal(rules.getRatingCriteriaVersion(` ${slug.toUpperCase()} `), 8);
    assert.deepEqual(rules.getRatingCriteriaVersions(slug), [5, 8]);
    assert.equal(rules.hasRatingCriteria(slug), true);
    assert.equal(rules.V4_RATING_CRITERIA_CATEGORIES.has(slug), false);
    assert.equal(rules.V3_RATING_CRITERIA_CATEGORIES.has(slug), false);
    assert.ok(rules.RATING_CRITERIA_ALL_CATEGORIES.includes(slug));
    assert.equal(rules.RATING_CRITERIA_CATEGORIES.includes(slug), false);
    const list = rules.getRatingCriteria(slug, 5);
    assert.equal(
      list.reduce((acc, cr) => acc + cr.weight, 0),
      100,
      `Sum 100 for ${slug}`
    );
    assert.equal(
      list.filter((cr) => cr.required).length,
      1,
      `1 required for ${slug}`
    );
    const presets = rules.getRatingUseCasePresets(slug);
    assert.equal(presets.length, 1);
    assert.equal(presets[0]!.id, 'default');
    assert.deepEqual(
      presets[0]!.weights,
      Object.fromEntries(
        rules.getRatingCriteria(slug).map((cr) => [cr.key, cr.weight])
      )
    );
    assert.deepEqual(rules.mapLegacyCriteriaRatings(slug, { value: 5 }), {});
    const tmpl = rules.getCategorySpecTemplate(slug);
    assert.deepEqual(tmpl.groups, ['availability', 'regulatory']);
    assert.equal(tmpl.ram, false);
    assert.equal(tmpl.storage, false);
    assert.equal(tmpl.screen, false);
    assert.equal(tmpl.has5g, false);
    assert.equal(
      rules.minimumListingPriceVnd(['Gói dịch vụ 500k'], {
        categorySlug: slug,
      }),
      0,
      `Expected 0 floor for ${slug}`
    );
  }
  // Existing versions stay pinned.
  assert.equal(rules.getRatingCriteriaVersion('dental-clinics'), 8);
  assert.equal(rules.getRatingCriteriaVersion('gyms-fitness'), 8);
  assert.equal(rules.getRatingCriteriaVersion('cafes'), 8);
  assert.equal(rules.getRatingCriteriaVersion('bank-savings'), 8);
  assert.equal(rules.getRatingCriteriaVersion('smartphones'), 7);

  // Wave E5 Phase 2 extra keywords land on the right criterion and never leak.
  assert.equal(
    rules.assignPointCriterion(
      'spas-aesthetics',
      null,
      'Liệu trình chăm sóc da tay nghề cao'
    ),
    'service_quality'
  );
  assert.equal(
    rules.assignPointCriterion(
      'spas-aesthetics',
      null,
      'Tư vấn rõ ràng không chèo kéo mua gói'
    ),
    'service_attitude'
  );
  assert.equal(
    rules.assignPointCriterion(
      'spas-aesthetics',
      null,
      'Dụng cụ vô trùng sạch sẽ'
    ),
    'hygiene'
  );
  assert.equal(
    rules.assignPointCriterion(
      'english-centers',
      null,
      'Lộ trình giảng dạy phát âm rất chuẩn'
    ),
    'service_quality'
  );
  assert.equal(
    rules.assignPointCriterion(
      'english-centers',
      null,
      'Sau khóa học tiến bộ rõ rệt đạt đầu ra IELTS'
    ),
    'effectiveness'
  );
  assert.equal(
    rules.assignPointCriterion(
      'english-centers',
      null,
      'Giáo viên bản ngữ tận tâm'
    ),
    'service_attitude'
  );
  assert.equal(
    rules.assignPointCriterion(
      'english-centers',
      null,
      'Giáo trình dễ hiểu phòng học rộng'
    ),
    'quality'
  );
  assert.equal(
    rules.assignPointCriterion(
      'english-centers',
      null,
      'Học phí xứng đáng với kết quả'
    ),
    'value'
  );
  assert.equal(
    rules.assignPointCriterion(
      'credit-cards',
      null,
      'Hoàn tiền siêu thị 5% tích điểm nhanh'
    ),
    'rewards'
  );
  assert.equal(
    rules.assignPointCriterion(
      'credit-cards',
      null,
      'Phòng chờ sân bay và bảo hiểm du lịch'
    ),
    'features'
  );
  assert.equal(
    rules.assignPointCriterion(
      'credit-cards',
      null,
      'Phí thường niên cao nhưng lãi suất ổn'
    ),
    'price'
  );
  assert.equal(
    rules.assignPointCriterion(
      'credit-cards',
      null,
      'Tổng đài hỗ trợ khiếu nại nhanh'
    ),
    'service_quality'
  );
  assert.equal(
    rules.assignPointCriterion(
      'credit-cards',
      null,
      'App ngân hàng xem sao kê khóa thẻ tiện'
    ),
    'ease_of_use'
  );
  // Strict category scoping: Phase 2 keywords do not leak into existing categories.
  assert.equal(
    rules.assignPointCriterion(
      'restaurants',
      null,
      'Cashback phòng chờ trả góp'
    ),
    null
  );
  assert.equal(
    rules.assignPointCriterion('cafes', null, 'Giáo trình phòng học'),
    null
  );
  assert.equal(
    rules.assignPointCriterion('dental-clinics', null, 'Không chèo kéo upsell'),
    null
  );

  // Expanded service platforms accept credit-card bank issuers while keeping ecommerce at 22.
  const cardScraped = ScrapedProductSchema.parse({
    platform: 'vpbank',
    itemId: 'vpbank-stepup',
    shopId: 'vpbank',
    url: 'https://www.vpbank.com.vn/the-tin-dung/stepup',
    title: 'Thẻ tín dụng VPBank StepUP Cashback',
    entity_type: 'service',
    category_slug: 'credit-cards',
    priceMin: 499_000,
    priceMax: 499_000,
    currency: 'VND',
    shop: {
      shopId: 'vpbank',
      name: 'VPBank',
      isMall: true,
    },
  });
  assert.equal(cardScraped.platform, 'vpbank');
  assert.equal(cardScraped.entity_type, 'service');
  assert.equal(cardScraped.category_slug, 'credit-cards');
  assert.equal(cardScraped.currency, 'VND');

  assert.equal(RATE_ROUTES.SPAS_AESTHETICS, '/spas-aesthetics');
  assert.equal(RATE_ROUTES.ENGLISH_CENTERS, '/english-centers');
  assert.equal(RATE_ROUTES.CREDIT_CARDS, '/credit-cards');
}

function testWaveE3E4Readiness(): void {
  assert.equal(rules.RATING_CRITERIA_V3_VERSION, 3);
  assert.equal(rules.RATING_CRITERION_KEYS.length, 85);
  const expectedV3Slugs = [
    'supplements',
    'cosmetics',
    'mother-baby',
    'restaurants',
    'cafes',
    'hotels',
    'homestays',
  ];
  assert.deepEqual(
    [...rules.V3_RATING_CRITERIA_CATEGORIES].sort(),
    [...expectedV3Slugs].sort()
  );

  const expectedV3Weights: Record<string, Record<string, number>> = {
    supplements: {
      effectiveness: 30,
      ingredients: 25,
      tolerance: 15,
      packaging: 10,
      value: 20,
    },
    cosmetics: {
      effectiveness: 30,
      skin_feel: 25,
      ingredients: 20,
      packaging: 10,
      value: 15,
    },
    'mother-baby': {
      safety: 35,
      quality: 25,
      ease_of_use: 15,
      packaging: 10,
      value: 15,
    },
    restaurants: {
      food_quality: 35,
      price: 20,
      service_attitude: 20,
      hygiene: 15,
      ambiance: 10,
    },
    cafes: {
      food_quality: 35,
      price: 20,
      service_attitude: 20,
      hygiene: 15,
      ambiance: 10,
    },
    hotels: {
      room_quality: 30,
      cleanliness: 25,
      location: 20,
      service: 15,
      value: 10,
    },
    homestays: {
      room_quality: 30,
      cleanliness: 25,
      location: 20,
      service: 15,
      value: 10,
    },
  };

  for (const [slug, weights] of Object.entries(expectedV3Weights)) {
    assert.equal(
      rules.getRatingCriteriaVersion(slug),
      8,
      `Expected v8 for ${slug}`
    );
    assert.deepEqual(rules.getRatingCriteriaVersions(slug), [3, 8]);
    assert.equal(rules.hasRatingCriteria(slug), true);
    const list = rules.getRatingCriteria(slug, 3);
    assert.equal(
      list.reduce((acc, item) => acc + item.weight, 0),
      100,
      `Expected sum 100 for ${slug}`
    );
    assert.equal(
      list.filter((item) => item.required).length,
      1,
      `Expected 1 required criterion for ${slug}`
    );
    assert.deepEqual(
      Object.fromEntries(list.map((item) => [item.key, item.weight])),
      weights,
      `Weights mismatch for ${slug}`
    );
    for (const item of list) {
      assert.ok(item.label.vi && item.label.en && item.label.cs);
      assert.doesNotMatch(item.label.vi, /[\u2013\u2014]/);
      assert.doesNotMatch(item.label.en, /[\u2013\u2014]/);
      assert.doesNotMatch(item.label.cs, /[\u2013\u2014]/);
    }
    const presets = rules.getRatingUseCasePresets(slug);
    assert.ok(presets.length >= 1);
    assert.equal(
      Object.values(presets[0]!.weights).reduce<number>(
        (acc, w) => acc + (w ?? 0),
        0
      ),
      100
    );
    assert.deepEqual(rules.mapLegacyCriteriaRatings(slug, { value: 5 }), {});
    const tmpl = rules.getCategorySpecTemplate(slug);
    assert.equal(tmpl.ram, false);
    assert.equal(tmpl.storage, false);
    assert.equal(tmpl.screen, false);
    assert.equal(tmpl.has5g, false);
  }

  // Keyword assignment works for the 16 new criterion keys.
  assert.equal(
    rules.assignPointCriterion(
      'supplements',
      null,
      'Uống thấy hiệu quả rõ rệt'
    ),
    'effectiveness'
  );
  assert.equal(
    rules.assignPointCriterion('cosmetics', null, 'Thấm nhanh, không bết dính'),
    'skin_feel'
  );
  assert.equal(
    rules.assignPointCriterion('mother-baby', null, 'Chất liệu an toàn cho bé'),
    'safety'
  );
  assert.equal(
    rules.assignPointCriterion(
      'restaurants',
      null,
      'Món ăn rất ngon và đậm đà'
    ),
    'food_quality'
  );
  assert.equal(
    rules.assignPointCriterion('hotels', null, 'Phòng rộng, giường nệm êm ái'),
    'room_quality'
  );
  assert.equal(
    rules.assignPointCriterion(
      'homestays',
      null,
      'Vị trí gần biển rất thuận tiện'
    ),
    'location'
  );

  // Price floor: 20,000 VND for E3 retail consumables, 0 for E4 places.
  assert.equal(rules.MINIMUM_RETAIL_CONSUMABLE_PRICE_FLOOR_VND, 20_000);
  for (const e3 of ['supplements', 'cosmetics', 'mother-baby']) {
    assert.equal(
      rules.minimumListingPriceVnd(['Serum dưỡng ẩm'], { categorySlug: e3 }),
      20_000,
      `Expected 20,000 VND floor for ${e3}`
    );
  }
  for (const e4 of ['restaurants', 'cafes', 'hotels', 'homestays']) {
    assert.equal(
      rules.minimumListingPriceVnd(['Phở Thìn'], { categorySlug: e4 }),
      0,
      `Expected 0 floor for ${e4}`
    );
  }
  assert.equal(
    rules.minimumListingPriceVnd(['Nhà hàng mẫu'], { entityType: 'place' }),
    0
  );

  // Route constants include all 7 new categories.
  assert.equal(RATE_ROUTES.SUPPLEMENTS, '/supplements');
  assert.equal(RATE_ROUTES.COSMETICS, '/cosmetics');
  assert.equal(RATE_ROUTES.MOTHER_BABY, '/mother-baby');
  assert.equal(RATE_ROUTES.RESTAURANTS, '/restaurants');
  assert.equal(RATE_ROUTES.CAFES, '/cafes');
  assert.equal(RATE_ROUTES.HOTELS, '/hotels');
  assert.equal(RATE_ROUTES.HOMESTAYS, '/homestays');

  // Platform schemas: avakids is ingestion-only, retail extension stays strictly at 22.
  assert.equal(SupportedEcommercePlatformSchema.options.length, 22);
  assert.equal(
    SupportedEcommercePlatformSchema.safeParse('avakids').success,
    false
  );
  assert.equal(
    SupportedIngestionPlatformSchema.safeParse('avakids').success,
    true
  );

  // EntityTypeSchema & Item/Master/Scraped schemas accept 'place'.
  for (const et of ['product', 'service', 'place']) {
    assert.equal(EntityTypeSchema.safeParse(et).success, true);
  }
  assert.equal(EntityTypeSchema.safeParse('company').success, false);
  const placeMasterId = '018f3b2c-1a2b-4c3d-8e4f-5a6b7c8d9e10';
  assert.equal(
    MasterProductSchema.parse({
      id: placeMasterId,
      brand: 'Phở Thìn',
      model: '13 Lò Đúc',
      model_key: 'pho-thin:13-lo-duc:unknown',
      name: 'Phở Thìn 13 Lò Đúc',
      slug: 'pho-thin-13-lo-duc',
      entity_type: 'place',
    }).entity_type,
    'place'
  );
  assert.equal(
    sharedDataRoot.ItemSchema.parse({
      id: placeMasterId,
      item_key: 'pho-thin:13-lo-duc',
      slug: 'pho-thin-13-lo-duc',
      name: 'Phở Thìn 13 Lò Đúc',
      brand: 'Phở Thìn',
      model: '13 Lò Đúc',
      entity_type: 'place',
    }).entity_type,
    'place'
  );
  assert.equal(
    ScrapedProductSchema.parse({
      platform: 'avakids',
      itemId: 'ava-1001',
      shopId: 'avakids-official',
      url: 'https://www.avakids.com/sua-bot/meiji-so-0-800g',
      title: 'Sữa bột Meiji số 0 800g',
      entity_type: 'product',
      category_slug: 'mother-baby',
      priceMin: 485_000,
      priceMax: 520_000,
      shop: { shopId: 'avakids-official', name: 'AvaKids', isMall: true },
    }).platform,
    'avakids'
  );

  // PlaceDetailSchema 1:1 SQL constraint checks.
  assert.deepEqual(PlacePriceTierSchema.options, ['$', '$$', '$$$', '$$$$']);
  assert.deepEqual(PlacePriceUnitSchema.options, [
    'vnd_per_person',
    'vnd_per_night_ref',
  ]);
  const validPlace = PlaceDetailSchema.parse({
    masterId: placeMasterId,
    placeKey: 'overture:vn-hcm:pho-hoa-pasteur',
    branchGroupKey: 'pho-hoa-pasteur',
    geoLat: 10.7885,
    geoLng: 106.6881,
    geohash7: 'w3gvk1z',
    address: '260C Pasteur, Q3, TP.HCM',
    provinceCode: 'ho-chi-minh',
    districtCode: 'quan-3',
    priceMin: 85_000,
    priceMax: 150_000,
    priceTier: '$$',
    priceUnit: 'vnd_per_person',
    openingHours: '06:00-22:30',
    phone: '02838297943',
    website: 'https://phohoa.example.vn',
    cuisine: 'Vietnamese, Pho',
    starRating: 4.5,
    sourceIds: { overture: '08f6531416123456' },
    overtureConfidence: 0.942,
  });
  assert.equal(validPlace.priceTier, '$$');
  assert.deepEqual(
    PlaceDetailSchema.parse({
      masterId: placeMasterId,
      placeKey: 'overture:vn-hn:cafe-giang',
      branchGroupKey: 'cafe-giang',
      provinceCode: 'ha-noi',
    }).sourceIds,
    {}
  );

  // Reject invalid placeKey, geohash7, unpaired geo, inverted prices, bad website, non-0.1 starRating, non-object sourceIds.
  const basePlace = {
    masterId: placeMasterId,
    placeKey: 'overture:vn-hcm:test-place',
    branchGroupKey: 'test-place',
    provinceCode: 'ho-chi-minh',
  };
  for (const bad of [
    { ...basePlace, placeKey: 'bad-key-no-colons' },
    { ...basePlace, placeKey: 'A:b:c' },
    { ...basePlace, branchGroupKey: 'invalid spaces!' },
    { ...basePlace, geohash7: 'w3gvk1a' }, // 'a' is not in base32 geohash alphabet
    { ...basePlace, geohash7: 'w3gvk1' },
    { ...basePlace, provinceCode: 'TP HCM' },
    { ...basePlace, districtCode: 'q/1' },
    { ...basePlace, geoLat: 10.7, geoLng: null },
    { ...basePlace, geoLat: null, geoLng: 106.6 },
    { ...basePlace, geoLat: 91, geoLng: 106.6 },
    { ...basePlace, geoLat: 10.7, geoLng: 181 },
    { ...basePlace, priceMin: 200_000, priceMax: 100_000 },
    { ...basePlace, priceMin: 0 },
    { ...basePlace, website: 'javascript:alert(1)' },
    { ...basePlace, starRating: 4.15 },
    { ...basePlace, starRating: 0.9 },
    { ...basePlace, starRating: 5.1 },
    { ...basePlace, overtureConfidence: 1.1 },
    { ...basePlace, overtureConfidence: -0.1 },
    { ...basePlace, sourceIds: ['overture'] },
  ]) {
    assert.equal(
      PlaceDetailSchema.safeParse(bad).success,
      false,
      `Expected PlaceDetailSchema rejection for ${JSON.stringify(bad)}`
    );
  }

  // Specific multi-word criterion phrases win across criteria over shorter nested matches.
  assert.equal(
    rules.assignPointCriterion('supplements', null, 'Gây tác dụng phụ nhẹ'),
    'tolerance'
  );
  assert.equal(
    rules.assignPointCriterion('supplements', null, 'Tác dụng tốt rõ rệt'),
    'effectiveness'
  );
  assert.equal(
    rules.assignPointCriterion('hotels', null, 'Ga giường mới sạch'),
    'cleanliness'
  );
  assert.equal(
    rules.assignPointCriterion('hotels', null, 'Giường êm ái'),
    'room_quality'
  );
}

function testRetailPlatformsAndCustomFields1923(): void {
  // Retail chain catalogs are ingestion-only: the extension list stays at 22.
  for (const platform of ['avakids', 'pharmacity', 'kidsplaza', 'concung']) {
    assert.equal(
      SupportedIngestionPlatformSchema.safeParse(platform).success,
      true,
      platform
    );
    assert.equal(
      SupportedEcommercePlatformSchema.safeParse(platform).success,
      false,
      platform
    );
    assert.ok(
      (
        sharedDataRoot.SUPPORTED_RETAIL_INGESTION_PLATFORMS as readonly string[]
      ).includes(platform),
      `${platform} must be listed in SUPPORTED_RETAIL_INGESTION_PLATFORMS`
    );
  }
  assert.equal(SupportedEcommercePlatformSchema.options.length, 22);
  assert.equal(
    SupportedIngestionPlatformSchema.safeParse('pharma').success,
    false
  );
  for (const sample of [
    {
      platform: 'pharmacity' as const,
      itemId: 'p-1',
      shopId: 'pharmacity',
      url: 'https://www.pharmacity.vn/vien-uong-blackmores-fish-oil-1000mg.html',
      title: 'Viên uống Blackmores Fish Oil 1000mg 400 viên',
      priceMin: 450000,
      priceMax: 450000,
      shop: { shopId: 'pharmacity', name: 'Pharmacity', isMall: true },
      metadata: { custom_fields: { dosage_form: 'capsule', pack_count: 400 } },
    },
    {
      platform: 'kidsplaza' as const,
      itemId: 'kp-1',
      shopId: 'kidsplaza',
      url: 'https://www.kidsplaza.vn/sua-aptamil-so-1-800g.html',
      title: 'Sữa bột Aptamil Profutura số 1 800g',
      priceMin: 790000,
      priceMax: 790000,
      shop: { shopId: 'kidsplaza', name: 'Kids Plaza', isMall: true },
    },
    {
      platform: 'concung' as const,
      itemId: 'cc-1',
      shopId: 'concung',
      url: 'https://concung.com/sua-bot/similac-total-comfort-1-820g.html',
      title: 'Sữa bột Similac Total Comfort số 1 820g',
      priceMin: 650000,
      priceMax: 650000,
      shop: { shopId: 'concung', name: 'Con Cưng', isMall: true },
    },
  ]) {
    assert.equal(
      ScrapedProductSchema.safeParse(sample).success,
      true,
      `ScrapedProductSchema must accept ${sample.platform}`
    );
  }

  // custom_fields is a typed optional record on ProductSpecificationsSchema.
  const specs = ProductSpecificationsSchema.parse({
    category_slug: 'supplements',
    custom_fields: {
      dosage_form: 'capsule',
      pack_count: 400,
      is_otc_safe: true,
      actives: ['omega-3', 'dha'],
      room_area_m2: 25,
    },
  });
  assert.deepEqual(specs.custom_fields, {
    dosage_form: 'capsule',
    pack_count: 400,
    is_otc_safe: true,
    actives: ['omega-3', 'dha'],
    room_area_m2: 25,
  });
  assert.equal(ProductSpecificationsSchema.safeParse({}).success, true);
  for (const bad of [
    { CamelKey: 'x' },
    { 'kebab-key': 'x' },
    { _leading: 'x' },
    { double__underscore: 'x' },
    { empty_string: '' },
    { blank_string: '   ' },
    { lone_surrogate: 'ab\uD800cd' },
    { nested: { a: 1 } },
    { nullable: null },
    { mixed_list: ['a', 1] },
    { empty_list: [] },
    { blank_list_item: ['  '] },
    { lone_surrogate_list_item: ['x\uDC00y'] },
    { too_long: 'x'.repeat(501) },
    { infinite: Number.POSITIVE_INFINITY },
    { constructor: 'x' },
    { prototype: 'x' },
    ['not', 'a', 'record'],
  ]) {
    assert.equal(
      sharedDataRoot.CustomFieldsSchema.safeParse(bad).success,
      false,
      JSON.stringify(bad)
    );
  }
  const parsedProto = sharedDataRoot.CustomFieldsSchema.parse(
    JSON.parse('{"__proto__":"x"}') as Record<string, unknown>
  );
  assert.deepEqual(parsedProto, {});
  assert.equal(Object.hasOwn(parsedProto, '__proto__'), false);
  const tooMany = Object.fromEntries(
    Array.from({ length: 65 }, (_, i) => [`field_${i}`, i])
  );
  assert.equal(
    sharedDataRoot.CustomFieldsSchema.safeParse(tooMany).success,
    false
  );

  // sanitizeCustomFields: coerces keys, bounds values, strips lone surrogates, drops invalid.
  const sanitized = rules.sanitizeCustomFields({
    skinType: '  da\u0000 dầu   mụn ',
    'Pack Count': 30,
    'kích-thước': 'L',
    __proto__: { polluted: true },
    constructor: 'x',
    prototype: 'y',
    empty: '   ',
    nested: { a: 1 },
    infinite: Number.NaN,
    flags: ['a', 'a', '', 3, { b: 2 }, ' b ', 'x\uD800y'],
    long_text: 'y'.repeat(499) + '😀',
    lone_surrogate: 'ok\uD800text\uDFFF',
    skin_type: 'ignored duplicate of skinType',
  });
  assert.deepEqual(sanitized, {
    skin_type: 'da dầu mụn',
    pack_count: 30,
    kich_thuoc: 'L',
    flags: ['a', '3', 'b', 'xy'],
    long_text: 'y'.repeat(499),
    lone_surrogate: 'oktext',
  });
  assert.equal(({} as Record<string, unknown>).polluted, undefined);
  assert.equal(
    sharedDataRoot.CustomFieldsSchema.safeParse(sanitized).success,
    true
  );
  assert.equal(rules.sanitizeCustomFields(undefined), undefined);
  assert.equal(rules.sanitizeCustomFields(['a']), undefined);
  assert.equal(
    rules.sanitizeCustomFields({ '---': 'x', empty: '' }),
    undefined
  );
  assert.equal(rules.sanitizeCustomFieldKey('___skin_type___'), 'skin_type');
  assert.equal(rules.sanitizeCustomFieldKey('---___---'), null);
  assert.equal(
    rules.sanitizeCustomFieldKey('a'.repeat(63) + '---b'),
    'a'.repeat(63)
  );
  assert.equal(
    rules.sanitizeCustomFieldKey('a'.repeat(63) + '_b'),
    'a'.repeat(63)
  );
  assertLinearTime(
    'sanitizeCustomFieldKey adversarial input',
    (count) => {
      const underscores = '_'.repeat(count);
      const bangKey = underscores + '!';
      const midKey = 'a' + underscores + '!';
      const bKey = 'a' + underscores + 'b';
      const fields = { [bangKey]: 'dropped', [midKey]: 'kept' };
      return () => {
        assert.equal(rules.sanitizeCustomFieldKey(bangKey), null);
        assert.equal(rules.sanitizeCustomFieldKey(midKey), 'a');
        assert.equal(rules.sanitizeCustomFieldKey(bKey), 'a');
        assert.deepEqual(rules.sanitizeCustomFields(fields), { a: 'kept' });
      };
    },
    50_000
  );
  const negZeroSanitized = rules.sanitizeCustomFields({ neg_zero: -0 });
  assert.equal(Object.is(negZeroSanitized?.neg_zero, 0), true);
  const negZeroMerged = rules.mergeCustomFields(undefined, { neg_zero: -0 });
  assert.equal(Object.is(negZeroMerged?.neg_zero, 0), true);
  const bounded = rules.sanitizeCustomFields(
    Object.fromEntries(Array.from({ length: 80 }, (_, i) => [`k_${i}`, i]))
  );
  assert.equal(Object.keys(bounded ?? {}).length, 64);
  assert.equal(bounded?.k_0, 0);
  assert.equal(bounded?.k_64, undefined);

  // mergeCustomFields: incoming wins per key, base keys are never dropped.
  assert.deepEqual(
    rules.mergeCustomFields(
      { inverter: true, capacity_btu: 9000, door_style: 'french' },
      { capacity_btu: 12000, door_style: '  ', panel_tech: 'QLED' }
    ),
    {
      inverter: true,
      capacity_btu: 12000,
      door_style: 'french',
      panel_tech: 'QLED',
    }
  );
  assert.deepEqual(rules.mergeCustomFields(undefined, { a: false }), {
    a: false,
  });
  assert.deepEqual(rules.mergeCustomFields({ a: 1 }, null), { a: 1 });
  assert.equal(rules.mergeCustomFields(undefined, undefined), undefined);
  const fullBase = Object.fromEntries(
    Array.from({ length: 64 }, (_, i) => [`k_${i}`, i])
  );
  const mergedFull = rules.mergeCustomFields(fullBase, {
    k_0: 'new',
    extra: 1,
  });
  assert.equal(Object.keys(mergedFull ?? {}).length, 64);
  assert.equal(mergedFull?.k_0, 'new');
  assert.equal(mergedFull?.extra, undefined);

  // applyCategorySpecTemplate preserves custom_fields for both storage and display.
  for (const forStorage of [true, false]) {
    const scoped = rules.applyCategorySpecTemplate(
      'supplements',
      {
        ram_gb: 8,
        specifications: {
          category_slug: 'supplements',
          custom_fields: { dosage_form: 'capsule', pack_count: 60 },
          hardware: { ram_gb: 8 },
        },
      },
      { forStorage }
    );
    assert.deepEqual(
      (scoped.specifications as Record<string, unknown>).custom_fields,
      { dosage_form: 'capsule', pack_count: 60 }
    );
    assert.equal(
      'hardware' in (scoped.specifications as Record<string, unknown>),
      false
    );
    assert.equal(scoped.ram_gb, null);
  }
}

function main(): void {
  console.log('🧪 Running @repo/shared-data unit tests...');
  testVersionAndZeroStrapiExports();
  console.log(
    '  ✅ [1/8] Version & Zero-Strapi root export isolation verified'
  );
  testRouteConstants();
  console.log('  ✅ [2/8] Route & REST API v1 constants verified');
  testTenFieldGroupsSpecificationsSchema();
  console.log(
    '  ✅ [3/8] 10-Field-Groups ProductSpecificationsSchema verified'
  );
  testMasterProductAndScrapedProductSchemas();
  console.log(
    '  ✅ [4/8] MasterProduct, ScrapedProduct & common schemas verified'
  );
  testSupabaseClientGuards();
  console.log('  ✅ [5/8] Supabase client fail-closed env guards verified');
  testSeedingRiskPenalty();
  console.log('  ✅ [6/8] Shared seeding risk penalty verified');
  testPriceRules();
  console.log(
    '  ✅ [7/8] Shared price rules (@repo/shared-data/rules) verified'
  );
  testItemVariantKeys();
  console.log(
    '  ✅ [8/8] Item / variant schemas and model_key helpers verified'
  );
  testCategorySpecTemplates();
  console.log('  ✅ [9/9] Category spec templates (DOS/Rate#1142) verified');
  testLlmReviewSummaryScope();
  console.log('  ✅ [10/10] LLM review summary scope (DOS/Rate#1244) verified');
  testRatingCriteriaAndReviewForm();
  console.log(
    '  ✅ [11/11] Rating criteria and review form rules (DOS/Rate#1542) verified'
  );
  testRatingUseCasePresets();
  console.log(
    '  ✅ [12/15] RTINGS-style category use-case presets (DOS/Rate#1864) verified'
  );
  testProductPoints();
  console.log('  ✅ [12/12] Product pros and cons (DOS/Rate#1546) verified');
  testReviewDepth();
  testReviewValue();
  console.log(
    '  ✅ [13/13] Review value score and weight factor (DOS/Rate#1547) verified'
  );
  testExtensionObservation();
  console.log('  ✅ [14/14] ExtensionObservation v1 (DOS/Rate#1606) verified');
  testWaveE1E2Readiness();
  console.log('  ✅ [15/16] Wave E1/E2 schemas and rules verified');
  testWaveE3E4Readiness();
  console.log(
    '  ✅ [16/16] Wave E3/E4 schemas, criteria v3, and place details verified'
  );
  testRetailPlatformsAndCustomFields1923();
  console.log(
    '  ✅ [17/17] Retail ingestion platforms and typed custom_fields (DOS/Rate#1923) verified'
  );
  testWaveE5Readiness();
  console.log(
    '  ✅ [18/19] Wave E5 dental-clinics and gyms-fitness criteria v4 (DOS/Rate#1937) verified'
  );
  testWaveE5Phase2Readiness();
  console.log(
    '  ✅ [19/20] Wave E5 Phase 2 spas-aesthetics, english-centers, credit-cards criteria v5 (DOS/Rate#1968) verified'
  );
  testWaveE6Readiness();
  console.log(
    '  ✅ [20/21] Wave E6 monitors, cameras, vps-hosting criteria v6, templates, and service platforms (DOS/Rate#1976) verified'
  );
  testRelatedItemsAndRealEstateReadiness();
  console.log(
    '  ✅ [21/23] Related Items, organization entity_type, and 4 Real Estate categories criteria v8 (DOS/Rate#2082) verified'
  );
  testElectronicsCriteriaV7();
  console.log(
    '  ✅ [22/23] Electronics criteria v7 from common review-site criteria, versioned lookup for older reviews (DOS/Rate#2065) verified'
  );
  testNonElectronicsCriteriaV8();
  console.log(
    '  ✅ [23/23] Non-electronics criteria v8 from common review-site criteria, versioned lookup for older reviews (DOS/Rate#2070) verified'
  );
  testRulesRegexRedosHardening();
  console.log(
    '  ✅ [24/24] Rules ReDoS hardening parity and 50k linear-time checks (DOS/Rate#2570) verified'
  );
  testRemainingRulesGuards();
  console.log(
    '  ✅ [25/25] Remaining rules hardening (rating-criteria, relation-types, product-points, spec-template) verified'
  );
  console.log('🎉 All @repo/shared-data tests passed!');
}

function testNonElectronicsCriteriaV8(): void {
  assert.equal(rules.RATING_CRITERIA_V8_VERSION, 8);
  const rebuilt = [
    'air-conditioners',
    'air-purifiers',
    'bank-savings',
    'cafes',
    'cosmetics',
    'credit-cards',
    'dental-clinics',
    'english-centers',
    'gyms-fitness',
    'homestays',
    'hotels',
    'internet-telecom',
    'mother-baby',
    'refrigerators',
    'restaurants',
    'services',
    'spas-aesthetics',
    'supplements',
    'vps-hosting',
    'washing-machines',
  ];
  assert.deepEqual([...rules.V8_RATING_CRITERIA_CATEGORIES].sort(), rebuilt);
  assert.equal(rules.RATING_CRITERIA_ALL_CATEGORIES.length, 39);

  const expectedPrevVersion: Record<string, number> = {
    services: 1,
    'air-conditioners': 2,
    refrigerators: 2,
    'washing-machines': 2,
    'air-purifiers': 2,
    'bank-savings': 2,
    'internet-telecom': 2,
    supplements: 3,
    cosmetics: 3,
    'mother-baby': 3,
    restaurants: 3,
    cafes: 3,
    hotels: 3,
    homestays: 3,
    'dental-clinics': 4,
    'gyms-fitness': 4,
    'spas-aesthetics': 5,
    'english-centers': 5,
    'credit-cards': 5,
    'vps-hosting': 6,
  };

  for (const slug of rebuilt) {
    assert.equal(rules.getRatingCriteriaVersion(slug), 8, slug);
    assert.equal(rules.getRatingCriteriaVersion(` ${slug.toUpperCase()} `), 8);
    const list = rules.getRatingCriteria(slug);
    assert.ok(list.length >= 4 && list.length <= 7, `${slug}: 4 to 7 criteria`);
    assert.equal(
      list.reduce((sum, cr) => sum + cr.weight, 0),
      100,
      slug
    );
    const req = list.filter((cr) => cr.required);
    assert.equal(req.length, 1, slug);
    assert.ok(
      req[0]!.key === 'value' || req[0]!.key === 'price',
      `${slug}: required key is value or price`
    );
    for (const cr of list) {
      assert.ok(
        cr.label.vi.trim() && cr.label.en.trim() && cr.label.cs.trim(),
        `${slug}:${cr.key}`
      );
      for (const [loc, text] of Object.entries(cr.label)) {
        assert.doesNotMatch(
          text,
          /[\u2013\u2014]/,
          `${slug}:${cr.key}:${loc} must not contain en/em dashes`
        );
      }
    }
    assert.deepEqual(rules.getRatingCriteria(slug, 8), list);
    assert.deepEqual(rules.getRatingCriteria(slug, null), list);
    assert.deepEqual(rules.getRatingCriteria(slug, 99), list);
    const prev = expectedPrevVersion[slug]!;
    assert.deepEqual(rules.getRatingCriteriaVersions(slug), [prev, 8], slug);
    const oldList = rules.getRatingCriteria(slug, prev);
    assert.notDeepEqual(oldList, list, slug);
    assert.equal(
      oldList.reduce((sum, cr) => sum + cr.weight, 0),
      100,
      `${slug} v${prev}`
    );
    assert.equal(
      oldList.filter((cr) => cr.required).length,
      1,
      `${slug} v${prev}`
    );
  }

  for (const key of ['interest_rate', 'rewards', 'reliability']) {
    assert.equal(rules.isRatingCriterionKey(key), true, key);
  }

  // Historical reviews resolve and score against their own criteria version.
  const oldCard = { features: 5, speed: 4, price: 3 };
  assert.deepEqual(
    rules.validateCriteriaRatings('credit-cards', oldCard, 5),
    []
  );
  assert.deepEqual(rules.validateCriteriaRatings('credit-cards', oldCard), [
    { kind: 'unknown_key', key: 'speed' },
    { kind: 'too_many_skipped', skipped: 3 },
  ]);
  // v5: (5*30 + 4*15 + 3*25) / 70 = 4.1; v8 ignores speed: (5*15 + 3*25) / 40 = 3.8
  assert.equal(rules.weightedReviewStar('credit-cards', oldCard, 5), 4.1);
  assert.equal(rules.weightedReviewStar('credit-cards', oldCard), 3.8);

  // New keyword routing for v8 keys.
  assert.equal(
    rules.assignPointCriterion(
      'bank-savings',
      null,
      'Lãi suất kỳ hạn 12 tháng rất cao'
    ),
    'interest_rate'
  );
  assert.equal(
    rules.assignPointCriterion(
      'internet-telecom',
      null,
      'Mạng chập chờn hay mất mạng tối'
    ),
    'reliability'
  );
  assert.equal(
    rules.assignPointCriterion(
      'supplements',
      null,
      'Sản phẩm tinh khiết đã kiểm định kim loại nặng'
    ),
    'safety'
  );
  assert.equal(
    rules.assignPointCriterion(
      'cosmetics',
      null,
      'Dịu nhẹ không gây kích ứng da'
    ),
    'tolerance'
  );
  assert.equal(
    rules.assignPointCriterion(
      'mother-baby',
      null,
      'Chất liệu êm ái thoáng khí cho bé'
    ),
    'comfort'
  );
}

function testElectronicsCriteriaV7(): void {
  assert.equal(rules.RATING_CRITERIA_V7_VERSION, 7);
  const rebuilt = [
    'cameras',
    'earbuds',
    'laptops',
    'monitors',
    'smartphones',
    'tablets',
    'tvs',
  ];
  assert.deepEqual([...rules.V7_RATING_CRITERIA_CATEGORIES].sort(), rebuilt);
  for (const slug of rebuilt) {
    assert.equal(rules.getRatingCriteriaVersion(slug), 7, slug);
    assert.equal(rules.getRatingCriteriaVersion(` ${slug.toUpperCase()} `), 7);
    const list = rules.getRatingCriteria(slug);
    assert.ok(list.length >= 5 && list.length <= 7, `${slug}: 5 to 7 criteria`);
    assert.equal(
      list.reduce((sum, cr) => sum + cr.weight, 0),
      100,
      slug
    );
    assert.equal(list.filter((cr) => cr.required).length, 1, slug);
    assert.equal(list.at(-1)!.key, 'value', `${slug}: value comes last`);
    // Never more than one list per version, and the newest is also what
    // an explicit current version and a missing version resolve to.
    assert.deepEqual(rules.getRatingCriteria(slug, 7), list);
    assert.deepEqual(rules.getRatingCriteria(slug, null), list);
    assert.deepEqual(rules.getRatingCriteria(slug, 99), list);
    assert.equal(rules.getRatingCriteriaVersions(slug).at(-1), 7, slug);
  }
  // Smartwatches already matched the sources: still version 1, one list.
  assert.equal(rules.getRatingCriteriaVersion('smartwatches'), 1);
  assert.deepEqual(rules.getRatingCriteriaVersions('smartwatches'), [1]);
  assert.deepEqual(
    rules.getRatingCriteria('smartwatches', 1),
    rules.getRatingCriteria('smartwatches')
  );
  assert.deepEqual(rules.getRatingCriteriaVersions('printers'), []);

  const snap = (slug: string, version?: number) =>
    rules
      .getRatingCriteria(slug, version)
      .map(
        (cr) =>
          `${cr.key}:${cr.weight}:${cr.specGroup ?? '-'}:${cr.required ? 1 : 0}`
      );
  assert.deepEqual(snap('smartphones'), [
    'camera:22:camera:0',
    'battery:16:battery:0',
    'display:14:display:0',
    'performance:14:hardware:0',
    'design:8:design:0',
    'software:6:-:0',
    'value:20:-:1',
  ]);
  assert.deepEqual(snap('tablets'), [
    'display:20:display:0',
    'performance:18:hardware:0',
    'battery:18:battery:0',
    'design:14:design:0',
    'software:10:-:0',
    'camera:5:camera:0',
    'value:15:-:1',
  ]);
  assert.deepEqual(snap('laptops'), [
    'performance:22:hardware:0',
    'battery:18:battery:0',
    'display:17:display:0',
    'design:10:design:0',
    'keyboard:8:-:0',
    'connectivity:5:connectivity:0',
    'value:20:-:1',
  ]);
  assert.deepEqual(snap('earbuds'), [
    'sound:30:multimedia:0',
    'anc:15:multimedia:0',
    'comfort:15:design:0',
    'battery:10:battery:0',
    'calls:10:multimedia:0',
    'connectivity:5:connectivity:0',
    'value:15:-:1',
  ]);
  assert.deepEqual(snap('tvs'), [
    'display:35:display:0',
    'sound:10:multimedia:0',
    'gaming:10:-:0',
    'software:10:-:0',
    'design:10:design:0',
    'connectivity:5:connectivity:0',
    'value:20:-:1',
  ]);
  assert.deepEqual(snap('monitors'), [
    'color:22:display:0',
    'response_time:20:display:0',
    'brightness:15:display:0',
    'design:13:design:0',
    'connectivity:10:connectivity:0',
    'value:20:-:1',
  ]);
  assert.deepEqual(snap('cameras'), [
    'camera:30:-:0',
    'performance:20:-:0',
    'video:15:-:0',
    'design:15:design:0',
    'battery:5:battery:0',
    'value:15:-:1',
  ]);
  // The new buyer-facing keys are known keys; the old v1 key of laptops is
  // still a known key, it is only not in the newest list.
  for (const key of [
    'color',
    'brightness',
    'response_time',
    'gaming',
    'video',
  ]) {
    assert.equal(rules.isRatingCriterionKey(key), true, key);
  }

  // Older lists stay readable for reviews written with them.
  assert.deepEqual(rules.getRatingCriteriaVersions('laptops'), [1, 7]);
  assert.deepEqual(rules.getRatingCriteriaVersions('tvs'), [2, 7]);
  assert.deepEqual(rules.getRatingCriteriaVersions('monitors'), [6, 7]);
  assert.deepEqual(rules.getRatingCriteriaVersions('cameras'), [6, 7]);
  assert.deepEqual(snap('laptops', 1), [
    'performance:25:hardware:0',
    'display:15:display:0',
    'battery:15:battery:0',
    'keyboard:10:-:0',
    'thermals:10:hardware:0',
    'design:10:design:0',
    'value:15:-:1',
  ]);
  assert.deepEqual(snap('tvs', 2), [
    'display:30:display:0',
    'sound:15:multimedia:0',
    'software:15:-:0',
    'connectivity:10:connectivity:0',
    'design:10:design:0',
    'value:20:-:1',
  ]);
  assert.deepEqual(snap('monitors', 6), [
    'display:35:display:0',
    'performance:20:display:0',
    'connectivity:15:connectivity:0',
    'design:15:design:0',
    'value:15:-:1',
  ]);
  for (const slug of rebuilt) {
    const [oldest] = rules.getRatingCriteriaVersions(slug);
    const old = rules.getRatingCriteria(slug, oldest);
    assert.notDeepEqual(old, rules.getRatingCriteria(slug), slug);
    assert.equal(
      old.reduce((sum, cr) => sum + cr.weight, 0),
      100,
      slug
    );
    assert.equal(old.filter((cr) => cr.required).length, 1, slug);
  }

  // A stored review is read and scored against its own version.
  const oldLaptop = { performance: 5, thermals: 3, value: 4 };
  assert.deepEqual(rules.validateCriteriaRatings('laptops', oldLaptop, 1), [
    { kind: 'too_many_skipped', skipped: 4 },
  ]);
  assert.deepEqual(rules.validateCriteriaRatings('laptops', oldLaptop), [
    { kind: 'unknown_key', key: 'thermals' },
    { kind: 'too_many_skipped', skipped: 5 },
  ]);
  // v1: (5*25 + 3*10 + 4*15) / 50 = 4.3; the newest list ignores thermals:
  // (5*22 + 4*20) / 42 = 4.5.
  assert.equal(rules.weightedReviewStar('laptops', oldLaptop, 1), 4.3);
  assert.equal(rules.weightedReviewStar('laptops', oldLaptop), 4.5);
  assert.equal(rules.weightedReviewStar('laptops', oldLaptop, 7), 4.5);
  // A version with no earlier list reads as the newest list.
  assert.deepEqual(
    rules.getRatingCriteria('laptops', 3),
    rules.getRatingCriteria('laptops')
  );
  // An unknown category and a prototype key never reach an earlier list.
  assert.deepEqual(
    rules.getRatingCriteria('printers', 1),
    rules.getRatingCriteria('smartphones', 1)
  );
  assert.deepEqual(
    rules.getRatingCriteria('__proto__', 1),
    rules.getRatingCriteria('smartphones', 1)
  );

  // Padded or uppercase category slugs normalize consistently across version and criteria helpers.
  assert.deepEqual(
    rules.getRatingCriteria(' MONITORS ', 6),
    rules.getRatingCriteria('monitors', 6)
  );
  assert.deepEqual(rules.getRatingCriteriaVersions(' MONITORS '), [6, 7]);
  assert.equal(
    rules.assignPointCriterion('cameras', null, 'Quay 4k rất nét'),
    'video'
  );
  assert.equal(
    rules.assignPointCriterion('cameras', null, 'Chống rung tốt'),
    'video'
  );

  // Use-case presets of the rebuilt device categories follow the new lists.
  for (const slug of rules.RATING_DEVICE_CATEGORIES) {
    const keys = new Set(rules.getRatingCriteria(slug).map((cr) => cr.key));
    for (const preset of rules.getRatingUseCasePresets(slug)) {
      assert.deepEqual(
        new Set(Object.keys(preset.weights)),
        keys,
        `${slug}:${preset.id}`
      );
    }
  }
}

function testWaveE6Readiness(): void {
  // Criteria v6 mirrors DOS/DOS.Me#2034 rows byte-for-byte (key, weight, required, position).
  assert.equal(rules.RATING_CRITERIA_V6_VERSION, 6);
  assert.deepEqual([...rules.V6_RATING_CRITERIA_CATEGORIES].sort(), [
    'cameras',
    'monitors',
    'vps-hosting',
  ]);
  const snap = (slug: string) =>
    rules
      .getRatingCriteria(slug, 6)
      .map(
        (cr) =>
          `${cr.key}:${cr.weight}:${cr.specGroup ?? '-'}:${cr.required ? 1 : 0}`
      );
  assert.deepEqual(snap('monitors'), [
    'display:35:display:0',
    'performance:20:display:0',
    'connectivity:15:connectivity:0',
    'design:15:design:0',
    'value:15:-:1',
  ]);
  assert.deepEqual(snap('cameras'), [
    'camera:35:-:0',
    'performance:20:-:0',
    'design:15:design:0',
    'battery:15:battery:0',
    'value:15:-:1',
  ]);
  assert.deepEqual(snap('vps-hosting'), [
    'performance:30:-:0',
    'price:25:-:1',
    'speed:20:-:0',
    'service_quality:15:-:0',
    'ease_of_use:10:-:0',
  ]);

  for (const slug of ['monitors', 'cameras', 'vps-hosting']) {
    // Monitors and cameras were rebuilt at v7 (DOS/Rate#2065) and vps-hosting
    // at v8 (DOS/Rate#2070); v6 stays readable.
    const newest = slug === 'vps-hosting' ? 8 : 7;
    assert.equal(rules.getRatingCriteriaVersion(slug), newest, slug);
    assert.equal(
      rules.getRatingCriteriaVersion(` ${slug.toUpperCase()} `),
      newest
    );
    assert.equal(rules.hasRatingCriteria(slug), true);
    assert.equal(rules.V5_RATING_CRITERIA_CATEGORIES.has(slug), false);
    assert.ok(rules.RATING_CRITERIA_ALL_CATEGORIES.includes(slug));
    assert.equal(rules.RATING_CRITERIA_CATEGORIES.includes(slug), false);
    const list = rules.getRatingCriteria(slug, 6);
    assert.equal(list.length, 5, slug);
    assert.equal(
      list.reduce((acc, cr) => acc + cr.weight, 0),
      100,
      `Sum 100 for ${slug}`
    );
    assert.equal(
      list.filter((cr) => cr.required).length,
      1,
      `1 required for ${slug}`
    );
    for (const cr of list) {
      assert.ok(
        cr.label.vi.length > 0 &&
          cr.label.en.length > 0 &&
          cr.label.cs.length > 0
      );
    }
    const presets = rules.getRatingUseCasePresets(slug);
    assert.equal(presets.length, 1);
    assert.equal(presets[0]!.id, 'default');
  }

  // Spec templates: monitors keeps screen axis like TVs, cameras omits phone camera group, vps-hosting uses non-hardware.
  const monitorTemplate = rules.getCategorySpecTemplate('monitors');
  assert.deepEqual(
    [...monitorTemplate.groups],
    [
      'display',
      'connectivity',
      'multimedia',
      'design',
      'availability',
      'regulatory',
    ]
  );
  assert.deepEqual([...monitorTemplate.keySpecs], ['screen']);
  assert.equal(monitorTemplate.screen, true);
  assert.equal(monitorTemplate.ram, false);
  assert.equal(monitorTemplate.storage, false);
  assert.equal(monitorTemplate.has5g, false);

  const cameraTemplate = rules.getCategorySpecTemplate('cameras');
  assert.deepEqual(
    [...cameraTemplate.groups],
    [
      'design',
      'display',
      'battery',
      'connectivity',
      'availability',
      'regulatory',
    ]
  );
  assert.equal(cameraTemplate.groups.includes('camera'), false);
  assert.deepEqual([...cameraTemplate.keySpecs], []);
  assert.equal(cameraTemplate.screen, false);
  assert.equal(cameraTemplate.ram, false);
  assert.equal(cameraTemplate.storage, false);
  assert.equal(cameraTemplate.has5g, false);

  const vpsTemplate = rules.getCategorySpecTemplate('vps-hosting');
  assert.deepEqual([...vpsTemplate.groups], ['availability', 'regulatory']);
  assert.deepEqual([...vpsTemplate.keySpecs], []);
  assert.equal(vpsTemplate.screen, false);
  assert.equal(vpsTemplate.ram, false);
  assert.equal(vpsTemplate.storage, false);
  assert.equal(vpsTemplate.has5g, false);

  // Price floors: monitors/cameras inherit device floor (1.2M VND), vps-hosting service floor is 0.
  assert.equal(
    rules.minimumListingPriceVnd(['Dell UltraSharp U2724D'], {
      categorySlug: 'monitors',
    }),
    rules.MINIMUM_DEVICE_PRICE_FLOOR_VND
  );
  assert.equal(
    rules.minimumListingPriceVnd(['Sony Alpha A6700'], {
      categorySlug: 'cameras',
    }),
    rules.MINIMUM_DEVICE_PRICE_FLOOR_VND
  );
  assert.equal(
    rules.minimumListingPriceVnd(['Cloud VPS NVMe Nhan Hoa'], {
      categorySlug: 'vps-hosting',
    }),
    0
  );

  // Service platforms: 5 Vietnamese VPS/hosting providers added while e-commerce stays at 22.
  assert.equal(SupportedEcommercePlatformSchema.options.length, 22);
  for (const platform of [
    'nhanhoa',
    'pavietnam',
    'hostvn',
    'bkns',
    'longvan',
  ]) {
    assert.equal(
      SupportedServicePlatformSchema.safeParse(platform).success,
      true,
      platform
    );
    assert.equal(
      SupportedIngestionPlatformSchema.safeParse(platform).success,
      true,
      platform
    );
    assert.equal(
      SupportedEcommercePlatformSchema.safeParse(platform).success,
      false,
      platform
    );
  }

  // Routes & product-points criterion keywords.
  assert.equal(RATE_ROUTES.MONITORS, '/monitors');
  assert.equal(RATE_ROUTES.CAMERAS, '/cameras');
  assert.equal(RATE_ROUTES.VPS_HOSTING, '/vps-hosting');
  assert.equal(
    rules.assignPointCriterion(
      'monitors',
      null,
      'Tần số quét 165Hz chơi game không bóng mờ'
    ),
    'response_time'
  );
  assert.equal(
    rules.assignPointCriterion(
      'cameras',
      null,
      'Cảm biến full frame chụp thiếu sáng đẹp'
    ),
    'camera'
  );
  assert.equal(
    rules.assignPointCriterion(
      'vps-hosting',
      null,
      'Uptime ổn định, không downtime cả năm'
    ),
    'reliability'
  );
  assert.equal(
    rules.assignPointCriterion(
      'vps-hosting',
      null,
      'Băng thông quốc tế, SSD NVMe ping thấp'
    ),
    'performance'
  );

  // Explicit service Item/Variant key rules and ScrapedProductSchema overrides (DOS/Rate#2057).
  assert.equal(
    rules.isExplicitServiceModelKey('hostvn:vps-hosting:cloud-16gb'),
    true
  );
  assert.equal(
    rules.isExplicitServiceModelKey('acb:vnd-savings:12-thang'),
    true
  );
  assert.equal(
    rules.isExplicitServiceModelKey('fpt-telecom:internet:giga'),
    true
  );
  assert.equal(
    rules.isExplicitServiceModelKey('hostvn:vps-hosting:cloud_16gb'),
    false,
    'underscore in variant_key rejected'
  );
  assert.equal(
    rules.isExplicitServiceModelKey(`hostvn:vps-hosting:${'a'.repeat(42)}`),
    false,
    'variant_key > 41 chars rejected'
  );
  assert.equal(
    rules.isExplicitServiceModelKey('hostvn:vps-hosting:-leading'),
    false
  );
  assert.equal(rules.isExplicitServiceModelKey('hostvn:vps-hosting'), false);
  for (const reserved of ['unknown', 'standard', 'default']) {
    assert.equal(
      rules.isExplicitServiceModelKey(`hostvn:vps-hosting:${reserved}`),
      false,
      `placeholder variant_key ${reserved} must be rejected`
    );
  }

  const baseServiceScrape = {
    platform: 'hostvn' as const,
    itemId: 'hostvn-cloud-16gb',
    shopId: 'hostvn-official',
    url: 'https://hostvn.net/cloud-vps',
    title: 'HOSTVN CLOUD 16GB',
    priceMin: 1_200_000,
    priceMax: 1_200_000,
    shop: { shopId: 'hostvn-official', name: 'HOSTVN', isMall: true },
  };
  const validServiceParsed = ScrapedProductSchema.parse({
    ...baseServiceScrape,
    explicitModelKey: 'hostvn:vps-hosting:cloud-16gb',
    explicitVariantName: '  Cloud 16GB  ',
    explicitSortOrder: 70,
    explicitItemName: '  HOSTVN  ',
  });
  assert.equal(
    validServiceParsed.explicitModelKey,
    'hostvn:vps-hosting:cloud-16gb'
  );
  assert.equal(validServiceParsed.explicitVariantName, 'Cloud 16GB');
  assert.equal(validServiceParsed.explicitSortOrder, 70);
  assert.equal(validServiceParsed.explicitItemName, 'HOSTVN');

  for (const badOverride of [
    { explicitModelKey: 'hostvn:vps-hosting:cloud_16gb' },
    { explicitModelKey: `hostvn:vps-hosting:${'a'.repeat(42)}` },
    { explicitModelKey: 'hostvn:vps-hosting:unknown' },
    { explicitModelKey: 'hostvn:vps-hosting:standard' },
    { explicitModelKey: 'hostvn:vps-hosting:default' },
    { explicitModelKey: 'HOSTVN:vps-hosting:cloud-16gb' },
    { explicitModelKey: 'hostvn::cloud-16gb' },
    { explicitVariantName: '   ' },
    { explicitVariantName: 'x'.repeat(81) },
    { explicitSortOrder: -1 },
    { explicitSortOrder: 10000 },
    { explicitSortOrder: 1.5 },
    { explicitItemName: '' },
  ]) {
    assert.equal(
      ScrapedProductSchema.safeParse({
        ...baseServiceScrape,
        ...badOverride,
      }).success,
      false,
      JSON.stringify(badOverride)
    );
  }
}

function testRelatedItemsAndRealEstateReadiness(): void {
  // EntityTypeSchema accepts organization alongside product/service/place.
  for (const et of ['product', 'service', 'place', 'organization']) {
    assert.equal(EntityTypeSchema.safeParse(et).success, true, et);
  }
  assert.equal(EntityTypeSchema.safeParse('company').success, false);

  // Routes include all 4 Real Estate routes and preserve /developers API portal.
  assert.equal(RATE_ROUTES.DEVELOPERS, '/developers');
  assert.equal(RATE_ROUTES.REAL_ESTATE_PROJECTS, '/real-estate-projects');
  assert.equal(RATE_ROUTES.REAL_ESTATE_DEVELOPERS, '/real-estate-developers');
  assert.equal(RATE_ROUTES.REAL_ESTATE_CONTRACTORS, '/real-estate-contractors');
  assert.equal(RATE_ROUTES.PROPERTY_MANAGEMENT, '/property-management');

  // Criteria v8 covers the 4 Real Estate categories without clashing with v7.
  assert.equal(rules.RATING_CRITERIA_REAL_ESTATE_VERSION, 8);
  assert.deepEqual([...rules.REAL_ESTATE_RATING_CRITERIA_CATEGORIES].sort(), [
    'property-management',
    'real-estate-contractors',
    'real-estate-developers',
    'real-estate-projects',
  ]);
  const snap = (slug: string) =>
    rules
      .getRatingCriteria(slug)
      .map(
        (cr) =>
          `${cr.key}:${cr.weight}:${cr.specGroup ?? '-'}:${cr.required ? 1 : 0}`
      );
  assert.deepEqual(snap('real-estate-projects'), [
    'build_quality:25:-:0',
    'location:20:-:0',
    'legal_progress:20:-:0',
    'amenities:15:-:0',
    'management_ops:10:-:0',
    'value:10:-:1',
  ]);
  assert.deepEqual(snap('real-estate-developers'), [
    'legal_track_record:30:-:1',
    'delivery_timeliness:25:-:0',
    'handover_quality:20:-:0',
    'transparency:15:-:0',
    'after_sales:10:-:0',
  ]);
  assert.deepEqual(snap('real-estate-contractors'), [
    'structural_quality:30:-:1',
    'schedule_adherence:25:-:0',
    'safety_compliance:20:-:0',
    'finishing_me:15:-:0',
    'warranty:10:-:0',
  ]);
  assert.deepEqual(snap('property-management'), [
    'security_hygiene:25:-:0',
    'response_attitude:25:-:0',
    'financial_transparency:25:-:0',
    'maintenance:15:-:0',
    'value:10:-:1',
  ]);

  for (const slug of [
    'real-estate-projects',
    'real-estate-developers',
    'real-estate-contractors',
    'property-management',
  ]) {
    assert.equal(rules.getRatingCriteriaVersion(slug), 8, slug);
    assert.equal(rules.getRatingCriteriaVersion(` ${slug.toUpperCase()} `), 8);
    assert.equal(rules.hasRatingCriteria(slug), true);
    assert.ok(rules.RATING_CRITERIA_ALL_CATEGORIES.includes(slug));
    const list = rules.getRatingCriteria(slug);
    assert.equal(
      list.reduce((acc, cr) => acc + cr.weight, 0),
      100,
      `Sum 100 for ${slug}`
    );
    assert.equal(
      list.filter((cr) => cr.required).length,
      1,
      `1 required for ${slug}`
    );
    const tpl = rules.getCategorySpecTemplate(slug);
    assert.deepEqual([...tpl.groups], ['availability', 'regulatory']);
    assert.equal(
      rules.minimumListingPriceVnd(['Sample Real Estate Item'], {
        categorySlug: slug,
      }),
      0
    );
  }
  assert.equal(
    rules.minimumListingPriceVnd(['Vinhomes'], { entityType: 'organization' }),
    0
  );

  // Relation types catalog & helpers.
  assert.deepEqual(
    [...rules.RELATION_TYPE_CODES],
    [
      'developed_by',
      'built_by',
      'managed_by',
      'issued_by',
      'part_of_chain',
      'made_by',
      'provided_by',
    ]
  );
  assert.equal(rules.isRelationTypeCode('developed_by'), true);
  assert.equal(rules.isRelationTypeCode('provided_by'), true);
  assert.equal(rules.isRelationTypeCode('unknown_rel'), false);
  assert.equal(
    rules.getRelationTypeLabel('developed_by', 'forward', 'vi'),
    'Chủ đầu tư'
  );
  assert.equal(
    rules.getRelationTypeLabel('built_by', 'reverse', 'en'),
    'Constructed Projects'
  );
  assert.deepEqual(
    rules.RELATION_TYPE_CODES.map(
      (code) => rules.RELATION_TYPES_CATALOG[code].displayOrder
    ),
    [1, 2, 3, 4, 5, 6, 7]
  );
  assert.deepEqual(
    [...rules.RELATION_TYPES_CATALOG.issued_by.allowedTargetCategories],
    ['banks']
  );
  assert.deepEqual(
    [...rules.REAL_ESTATE_LEGAL_STATUS_CODES],
    [
      'pink_book_ready',
      'pink_book_in_progress',
      'spa_signed',
      'construction_permit',
      'in_review',
      'fifty_year_ownership',
    ]
  );
  assert.deepEqual(
    [...rules.REAL_ESTATE_CUSTOM_FIELD_KEYS['real-estate-projects']],
    [
      'property_type',
      'legal_status',
      'legal_verified_at',
      'total_area_ha',
      'building_density_pct',
      'total_towers',
      'total_units',
      'handover_year',
      'management_fee_vnd_m2',
      'parking_ratio',
      'reference_price_m2_range',
      'official_website',
    ]
  );
  assert.equal(
    rules.getRelationTypeLabel('managed_by', 'forward', 'cs'),
    'Správa nemovitosti'
  );
  assert.equal(
    rules.relationFilterParamName('developed_by'),
    'rel_developed_by'
  );
  assert.equal(rules.parseRelationFilterParamName('rel_built_by'), 'built_by');
  assert.equal(rules.parseRelationFilterParamName('rel_invalid'), null);
  assert.equal(
    rules.assignPointCriterion(
      'real-estate-projects',
      null,
      'Đã có sổ hồng lâu dài, pháp lý rõ ràng'
    ),
    'legal_progress'
  );
  assert.equal(
    rules.assignPointCriterion(
      'property-management',
      null,
      'Quỹ bảo trì công khai thu chi minh bạch'
    ),
    'financial_transparency'
  );

  // Phase 2B (#2104): Multi-branch Chains category & v8 criteria parity.
  assert.equal(RATE_ROUTES.CHAINS, '/chains');
  assert.equal(rules.RATING_CRITERIA_CHAIN_VERSION, 8);
  assert.deepEqual([...rules.CHAIN_RATING_CRITERIA_CATEGORIES], ['chains']);
  assert.equal(rules.getRatingCriteriaVersion('chains'), 8);
  assert.equal(rules.getRatingCriteriaVersion(' CHAINS '), 8);
  assert.equal(rules.hasRatingCriteria('chains'), true);
  assert.ok(rules.RATING_CRITERIA_ALL_CATEGORIES.includes('chains'));
  assert.deepEqual(snap('chains'), [
    'consistency:30:-:0',
    'quality:25:-:0',
    'service_attitude:20:-:0',
    'value:15:-:1',
    'convenience:10:-:0',
  ]);
  const chainCriteria = rules.getRatingCriteria('chains');
  assert.equal(
    chainCriteria.reduce((acc, cr) => acc + cr.weight, 0),
    100
  );
  assert.equal(chainCriteria.filter((cr) => cr.required).length, 1);
  assert.equal(chainCriteria[0]!.label.vi, 'Độ đồng đều chi nhánh');
  assert.equal(chainCriteria[0]!.label.en, 'Branch Consistency');
  assert.equal(chainCriteria[1]!.label.vi, 'Chất lượng cốt lõi');
  assert.equal(chainCriteria[2]!.label.vi, 'Dịch vụ & CSKH');
  assert.equal(chainCriteria[3]!.label.vi, 'Giá trị thương hiệu');
  assert.equal(chainCriteria[4]!.label.vi, 'Độ phủ & tiện lợi');
  assert.deepEqual(
    [...rules.getCategorySpecTemplate('chains').groups],
    ['availability', 'regulatory']
  );
  assert.equal(
    rules.minimumListingPriceVnd(['Highlands Coffee'], {
      categorySlug: 'chains',
    }),
    0
  );
  assert.deepEqual(
    [...rules.RELATION_TYPES_CATALOG.part_of_chain.allowedTargetCategories],
    ['chains', 'banks']
  );
  assert.equal(
    rules.assignPointCriterion(
      'chains',
      null,
      'Chi nhánh nào cũng đồng đều về pha chế'
    ),
    'consistency'
  );
  assert.equal(
    rules.assignPointCriterion(
      'chains',
      null,
      'Nhiều chi nhánh tiện lợi, dễ tìm'
    ),
    'convenience'
  );

  // Phase 3B (#2157): Financial Organizations ('banks') category, custom fields, & v8 criteria.
  assert.equal(RATE_ROUTES.BANKS, '/banks');
  assert.equal(rules.RATING_CRITERIA_BANK_VERSION, 8);
  assert.deepEqual([...rules.BANK_RATING_CRITERIA_CATEGORIES], ['banks']);
  assert.equal(rules.getRatingCriteriaVersion('banks'), 8);
  assert.equal(rules.getRatingCriteriaVersion(' BANKS '), 8);
  assert.equal(rules.hasRatingCriteria('banks'), true);
  assert.ok(rules.RATING_CRITERIA_ALL_CATEGORIES.includes('banks'));
  assert.deepEqual(snap('banks'), [
    'safety:25:-:1',
    'digital_experience:25:-:0',
    'fees_transparency:20:-:0',
    'service_quality:15:-:0',
    'product_ecosystem:15:-:0',
  ]);
  const bankCriteria = rules.getRatingCriteria('banks');
  assert.equal(
    bankCriteria.reduce((acc, cr) => acc + cr.weight, 0),
    100
  );
  assert.equal(bankCriteria.filter((cr) => cr.required).length, 1);
  assert.equal(bankCriteria[0]!.key, 'safety');
  assert.equal(bankCriteria[0]!.label.vi, 'Độ an toàn & uy tín');
  assert.equal(bankCriteria[0]!.label.en, 'Safety & Reputation');
  assert.equal(bankCriteria[1]!.label.vi, 'App ngân hàng số');
  assert.equal(bankCriteria[2]!.label.vi, 'Minh bạch biểu phí');
  assert.equal(bankCriteria[3]!.label.vi, 'Chất lượng CSKH');
  assert.equal(bankCriteria[4]!.label.vi, 'Hệ sinh thái sản phẩm');
  assert.deepEqual(
    [...rules.getCategorySpecTemplate('banks').groups],
    ['availability', 'regulatory']
  );
  assert.equal(
    rules.minimumListingPriceVnd(['Ngân hàng Vietcombank'], {
      categorySlug: 'banks',
    }),
    0
  );
  assert.deepEqual(
    [...rules.BANKS_CUSTOM_FIELD_KEYS],
    [
      'bank_type',
      'bank_code',
      'stock_ticker',
      'established_year',
      'headquarters',
      'hotline',
      'official_website',
      'deposit_insurance',
    ]
  );
  assert.deepEqual(
    [...rules.BANK_TYPE_CODES],
    ['state_owned', 'joint_stock', 'foreign', 'digital_bank']
  );
  assert.deepEqual(
    [...rules.RELATION_TYPES_CATALOG.issued_by.allowedTargetCategories],
    ['banks']
  );
  assert.equal(
    rules.assignPointCriterion(
      'banks',
      null,
      'App ngân hàng số chuyển khoản nhanh và giao diện mượt'
    ),
    'digital_experience'
  );
  assert.equal(
    rules.assignPointCriterion(
      'banks',
      null,
      'Biểu phí minh bạch, miễn phí chuyển khoản'
    ),
    'fees_transparency'
  );
  assert.equal(
    rules.assignPointCriterion(
      'banks',
      null,
      'Hệ sinh thái đa dạng sản phẩm thẻ tín dụng và tiết kiệm online'
    ),
    'product_ecosystem'
  );

  // Phase 4B (#2276): Bank Branches & Transaction Offices ('bank-branches') category, custom fields, relation allowlist & v8 criteria.
  assert.equal(RATE_ROUTES.BANK_BRANCHES, '/bank-branches');
  assert.equal(rules.RATING_CRITERIA_BANK_BRANCH_VERSION, 8);
  assert.deepEqual(
    [...rules.BANK_BRANCH_RATING_CRITERIA_CATEGORIES],
    ['bank-branches']
  );
  assert.equal(rules.getRatingCriteriaVersion('bank-branches'), 8);
  assert.equal(rules.getRatingCriteriaVersion(' BANK-BRANCHES '), 8);
  assert.equal(rules.hasRatingCriteria('bank-branches'), true);
  assert.ok(rules.RATING_CRITERIA_ALL_CATEGORIES.includes('bank-branches'));
  assert.deepEqual(snap('bank-branches'), [
    'service_quality:30:-:1',
    'speed:25:-:0',
    'convenience:20:-:0',
    'location:15:-:0',
    'transparency:10:-:0',
  ]);
  const bankBranchCriteria = rules.getRatingCriteria('bank-branches');
  assert.equal(
    bankBranchCriteria.reduce((acc, cr) => acc + cr.weight, 0),
    100
  );
  assert.equal(bankBranchCriteria.filter((cr) => cr.required).length, 1);
  assert.equal(bankBranchCriteria[0]!.key, 'service_quality');
  assert.equal(bankBranchCriteria[0]!.label.vi, 'Chất lượng phục vụ');
  assert.equal(bankBranchCriteria[0]!.label.en, 'Service Quality');
  assert.equal(bankBranchCriteria[1]!.label.vi, 'Tốc độ & Thời gian chờ');
  assert.equal(bankBranchCriteria[2]!.label.vi, 'Tiện ích & Cơ sở vật chất');
  assert.equal(bankBranchCriteria[3]!.label.vi, 'Vị trí & Thuận tiện đi lại');
  assert.equal(bankBranchCriteria[4]!.label.vi, 'Minh bạch tư vấn & Thủ tục');
  assert.deepEqual(
    [...rules.getCategorySpecTemplate('bank-branches').groups],
    ['availability', 'regulatory']
  );
  assert.equal(
    rules.minimumListingPriceVnd(['Vietcombank Sở Giao Dịch'], {
      categorySlug: 'bank-branches',
    }),
    0
  );
  assert.deepEqual(
    [...rules.BANK_BRANCHES_CUSTOM_FIELD_KEYS],
    [
      'branch_type',
      'services',
      'atm_24_7',
      'cdm_deposit',
      'open_saturday',
      'has_parking',
    ]
  );
  assert.deepEqual(
    [...rules.BANK_BRANCH_TYPE_CODES],
    [
      'headquarters',
      'main_branch',
      'branch',
      'transaction_office',
      'atm_kiosk',
      'priority_lounge',
    ]
  );
  assert.deepEqual(
    [...rules.BANK_BRANCH_SERVICE_CODES],
    [
      'atm',
      'cdm',
      'teller',
      'foreign_exchange',
      'safe_deposit',
      'wealth_management',
      'business_banking',
      'mortgage',
    ]
  );
  assert.equal(
    BANK_BRANCHES_CUSTOM_FIELD_KEYS,
    rules.BANK_BRANCHES_CUSTOM_FIELD_KEYS
  );
  assert.equal(BANK_BRANCH_TYPE_CODES, rules.BANK_BRANCH_TYPE_CODES);
  assert.equal(BANK_BRANCH_SERVICE_CODES, rules.BANK_BRANCH_SERVICE_CODES);
  assert.equal(
    sharedDataRoot.BANK_BRANCHES_CUSTOM_FIELD_KEYS,
    rules.BANK_BRANCHES_CUSTOM_FIELD_KEYS
  );
  assert.equal(
    sharedDataRoot.BANK_BRANCH_TYPE_CODES,
    rules.BANK_BRANCH_TYPE_CODES
  );
  assert.equal(
    sharedDataRoot.BANK_BRANCH_SERVICE_CODES,
    rules.BANK_BRANCH_SERVICE_CODES
  );
  const sampleBranchType: BankBranchTypeCode = 'priority_lounge';
  const sampleBranchService: BankBranchServiceCode = 'wealth_management';
  assert.ok(rules.BANK_BRANCH_TYPE_CODES.includes(sampleBranchType));
  assert.ok(rules.BANK_BRANCH_SERVICE_CODES.includes(sampleBranchService));
  assert.equal(
    rules.RELATION_TYPES_CATALOG.part_of_chain.allowedSourceCategories.length,
    11
  );
  assert.ok(
    rules.RELATION_TYPES_CATALOG.part_of_chain.allowedSourceCategories.includes(
      'bank-branches'
    )
  );
  assert.ok(
    rules.RELATION_TYPES_CATALOG.part_of_chain.allowedSourceCategories.includes(
      'hospitals-clinics'
    )
  );
  assert.ok(
    rules.RELATION_TYPES_CATALOG.part_of_chain.allowedSourceCategories.includes(
      'schools'
    )
  );
  assert.deepEqual(
    [...rules.RELATION_TYPES_CATALOG.part_of_chain.allowedTargetCategories],
    ['chains', 'banks']
  );
  assert.equal(
    rules.assignPointCriterion(
      'bank-branches',
      null,
      'Giao dịch viên tư vấn tận tình tại quầy'
    ),
    'service_quality'
  );
  assert.equal(
    rules.assignPointCriterion(
      'bank-branches',
      null,
      'Thời gian chờ lấy số rất nhanh, xếp hàng gọn'
    ),
    'speed'
  );
  assert.equal(
    rules.assignPointCriterion(
      'bank-branches',
      null,
      'Có máy nộp tiền CDM và ATM 24/7 tiện lợi'
    ),
    'convenience'
  );

  // Wave 3 Phase 5B (#2382): hosting-providers, telecom-providers, provided_by, & vinahost.
  assert.equal(RATE_ROUTES.HOSTING_PROVIDERS, '/hosting-providers');
  assert.equal(RATE_ROUTES.TELECOM_PROVIDERS, '/telecom-providers');
  assert.equal(rules.RATING_CRITERIA_HOSTING_PROVIDER_VERSION, 8);
  assert.equal(rules.RATING_CRITERIA_TELECOM_PROVIDER_VERSION, 8);
  assert.deepEqual(
    [...rules.HOSTING_PROVIDER_RATING_CRITERIA_CATEGORIES],
    ['hosting-providers']
  );
  assert.deepEqual(
    [...rules.TELECOM_PROVIDER_RATING_CRITERIA_CATEGORIES],
    ['telecom-providers']
  );
  assert.equal(rules.getRatingCriteriaVersion('hosting-providers'), 8);
  assert.equal(rules.getRatingCriteriaVersion('telecom-providers'), 8);
  assert.equal(rules.hasRatingCriteria('hosting-providers'), true);
  assert.equal(rules.hasRatingCriteria('telecom-providers'), true);
  assert.deepEqual(snap('hosting-providers'), [
    'uptime_reliability:30:-:1',
    'performance:25:-:0',
    'support_quality:20:-:0',
    'pricing_value:15:-:0',
    'security_features:10:-:0',
  ]);
  assert.deepEqual(snap('telecom-providers'), [
    'network_speed:30:-:1',
    'coverage_infrastructure:25:-:0',
    'customer_service:20:-:0',
    'pricing_transparency:15:-:0',
    'equipment_ecosystem:10:-:0',
  ]);
  for (const slug of ['hosting-providers', 'telecom-providers'] as const) {
    const list = rules.getRatingCriteria(slug);
    assert.equal(
      list.reduce((acc, cr) => acc + cr.weight, 0),
      100,
      `Sum 100 for ${slug}`
    );
    assert.equal(
      list.filter((cr) => cr.required).length,
      1,
      `1 required for ${slug}`
    );
    for (const cr of list) {
      assert.ok(cr.label.vi && cr.label.en && cr.label.cs);
    }
    assert.deepEqual(
      [...rules.getCategorySpecTemplate(slug).groups],
      ['availability', 'regulatory']
    );
    assert.equal(
      rules.minimumListingPriceVnd(['Provider Org'], { categorySlug: slug }),
      0
    );
  }

  // Hospitals & Clinics + Schools (#3139): Place categories, v8 criteria, & part_of_chain.
  assert.equal(RATE_ROUTES.HOSPITALS_CLINICS, '/hospitals-clinics');
  assert.equal(RATE_ROUTES.SCHOOLS, '/schools');
  assert.equal(rules.RATING_CRITERIA_HOSPITAL_CLINIC_VERSION, 8);
  assert.equal(rules.RATING_CRITERIA_SCHOOL_VERSION, 8);
  assert.deepEqual(
    [...rules.HOSPITAL_CLINIC_RATING_CRITERIA_CATEGORIES],
    ['hospitals-clinics']
  );
  assert.deepEqual([...rules.SCHOOL_RATING_CRITERIA_CATEGORIES], ['schools']);
  assert.equal(rules.getRatingCriteriaVersion('hospitals-clinics'), 8);
  assert.equal(rules.getRatingCriteriaVersion('schools'), 8);
  assert.equal(rules.hasRatingCriteria('hospitals-clinics'), true);
  assert.equal(rules.hasRatingCriteria('schools'), true);
  assert.deepEqual(snap('hospitals-clinics'), [
    'service_quality:30:-:1',
    'hygiene:20:-:0',
    'speed:20:-:0',
    'service_attitude:15:-:0',
    'transparency:15:-:0',
  ]);
  assert.deepEqual(snap('schools'), [
    'service_quality:30:-:1',
    'quality:20:-:0',
    'service_attitude:20:-:0',
    'effectiveness:15:-:0',
    'value:15:-:0',
  ]);
  for (const slug of ['hospitals-clinics', 'schools'] as const) {
    const list = rules.getRatingCriteria(slug);
    assert.equal(
      list.reduce((acc, cr) => acc + cr.weight, 0),
      100,
      `Sum 100 for ${slug}`
    );
    assert.equal(
      list.filter((cr) => cr.required).length,
      1,
      `1 required for ${slug}`
    );
    for (const cr of list) {
      assert.ok(cr.label.vi && cr.label.en && cr.label.cs);
    }
    assert.deepEqual(
      [...rules.getCategorySpecTemplate(slug).groups],
      ['availability', 'regulatory']
    );
    assert.equal(
      rules.minimumListingPriceVnd(['Place Name'], { categorySlug: slug }),
      0
    );
  }
  assert.equal(
    rules.assignPointCriterion(
      'hospitals-clinics',
      null,
      'Bác sĩ khám bệnh rất tận tâm và chẩn đoán chính xác'
    ),
    'service_quality'
  );
  assert.equal(
    rules.assignPointCriterion(
      'hospitals-clinics',
      null,
      'Viện phí minh bạch, áp dụng BHYT rõ ràng'
    ),
    'transparency'
  );
  assert.equal(
    rules.assignPointCriterion(
      'schools',
      null,
      'Giáo viên giảng dạy tận tâm và có chuyên môn cao'
    ),
    'service_quality'
  );
  assert.equal(
    rules.assignPointCriterion(
      'schools',
      null,
      'Học phí hợp lý và đáng tiền so với chương trình'
    ),
    'value'
  );
  assert.deepEqual(
    [...rules.HOSTING_PROVIDER_TYPE_CODES],
    ['vn_hosting_vps', 'vn_enterprise_cloud', 'global_cloud']
  );
  assert.deepEqual(
    [...rules.HOSTING_PROVIDERS_CUSTOM_FIELD_KEYS],
    [
      'hosting_provider_type',
      'founded_year',
      'headquarters_city',
      'datacenter_locations',
      'sla_uptime_pct',
      'tier3_datacenter',
      'ipv6_support',
      'support_24_7',
      'official_website',
    ]
  );
  assert.deepEqual(
    [...rules.TELECOM_PROVIDER_TYPE_CODES],
    ['full_service_carrier', 'fixed_isp', 'mobile_mvno']
  );
  assert.deepEqual(
    [...rules.TELECOM_PROVIDERS_CUSTOM_FIELD_KEYS],
    [
      'telecom_provider_type',
      'founded_year',
      'headquarters_city',
      'service_lines',
      'hotline',
      'asn_number',
      'official_website',
    ]
  );
  assert.equal(HOSTING_PROVIDER_TYPE_CODES, rules.HOSTING_PROVIDER_TYPE_CODES);
  assert.equal(
    HOSTING_PROVIDERS_CUSTOM_FIELD_KEYS,
    rules.HOSTING_PROVIDERS_CUSTOM_FIELD_KEYS
  );
  assert.equal(TELECOM_PROVIDER_TYPE_CODES, rules.TELECOM_PROVIDER_TYPE_CODES);
  assert.equal(
    TELECOM_PROVIDERS_CUSTOM_FIELD_KEYS,
    rules.TELECOM_PROVIDERS_CUSTOM_FIELD_KEYS
  );
  const sampleHostingType: HostingProviderTypeCode = 'vn_hosting_vps';
  const sampleTelecomType: TelecomProviderTypeCode = 'full_service_carrier';
  assert.ok(rules.HOSTING_PROVIDER_TYPE_CODES.includes(sampleHostingType));
  assert.ok(rules.TELECOM_PROVIDER_TYPE_CODES.includes(sampleTelecomType));

  assert.equal(
    rules.getRelationTypeLabel('provided_by', 'forward', 'vi'),
    'Nhà cung cấp dịch vụ'
  );
  assert.equal(
    rules.getRelationTypeLabel('provided_by', 'forward', 'en'),
    'Service Provider'
  );
  assert.equal(
    rules.getRelationTypeLabel('provided_by', 'forward', 'cs'),
    'Poskytovatel'
  );
  assert.equal(
    rules.getRelationTypeLabel('provided_by', 'reverse', 'vi'),
    'Gói dịch vụ đang cung cấp'
  );
  assert.equal(
    rules.getRelationTypeLabel('provided_by', 'reverse', 'en'),
    'Services Provided'
  );
  assert.equal(
    rules.getRelationTypeLabel('provided_by', 'reverse', 'cs'),
    'Poskytované služby'
  );
  assert.deepEqual(
    [...rules.RELATION_TYPES_CATALOG.provided_by.allowedSourceCategories],
    ['vps-hosting', 'internet-telecom']
  );
  assert.deepEqual(
    [...rules.RELATION_TYPES_CATALOG.provided_by.allowedTargetCategories],
    ['hosting-providers', 'telecom-providers']
  );
  assert.equal(
    SupportedServicePlatformSchema.safeParse('vinahost').success,
    true
  );
  assert.equal(
    ScrapedProductSchema.safeParse({
      platform: 'vinahost',
      itemId: 'vinahost-vps-ssd-1',
      shopId: 'vinahost-official',
      url: 'https://vinahost.vn/thue-vps-gia-re/',
      title: 'VinaHost Cloud VPS SSD 1',
      priceMin: 110_000,
      priceMax: 110_000,
      shop: { shopId: 'vinahost-official', name: 'VinaHost', isMall: true },
    }).success,
    true
  );
  assert.equal(
    rules.assignPointCriterion(
      'hosting-providers',
      null,
      'Uptime 99.9% ổn định, không bị downtime'
    ),
    'uptime_reliability'
  );
  assert.equal(
    rules.assignPointCriterion(
      'telecom-providers',
      null,
      'Tốc độ mạng download và upload rất cao theo VNNIC'
    ),
    'network_speed'
  );
}

function testRulesRegexRedosHardening(): void {
  // 1. Parity checks for reviewDepth trailing punctuation & battery measurements.
  assert.equal(rules.reviewDepth({ comment: '   ...,,,!!!   ' }), 'stars_only');
  assert.equal(
    rules.reviewDepth({ comment: 'Rất hài lòng...!! ' }),
    'platform_label'
  );
  assert.equal(
    rules.reviewDepth({ comment: 'SOT: khoảng 8h, pin ổn định dùng cả ngày' }),
    'expert_depth'
  );
  assert.equal(
    rules.reviewDepth({
      comment: 'Dùng liên tục 6 giờ với wifi và 4g vẫn mát máy',
    }),
    'expert_depth'
  );
  assert.equal(
    rules.reviewDepth({
      comment: 'Sạc 20 % lên 100 % mất 45 phút, pin khỏe lắm',
    }),
    'expert_depth'
  );
  assert.equal(
    rules.reviewDepth({ comment: 'SOT 1 sao vì giao chậm quá' }),
    'low_effort'
  );

  // 2. Parity checks for hasReviewScoreClaim and scopeLlmReviewSummary.
  for (const claim of [
    '4,8 sao',
    '90% người mua',
    '4.8 trên 5',
    'điểm: 4,8',
    'đạt là 9/10',
    'rated is 4.7',
    'score:4.5',
    '1.000.000 người mua đánh giá',
    '1,000,000 buyers',
  ]) {
    assert.equal(hasReviewScoreClaim(claim), true, claim);
    assert.equal(scopeLlmReviewSummary(claim), null, claim);
  }
  for (const ok of [
    'Pin còn 90% sau 1 năm.',
    'Có 2 điểm trừ: nóng và nặng.',
    'Giao hàng ngày 5/10 đúng hẹn.',
    'Sản phẩm dùng mượt, ổn định.',
  ]) {
    assert.equal(hasReviewScoreClaim(ok), false, ok);
    assert.equal(
      scopeLlmReviewSummary(ok),
      `${LLM_REVIEW_SUMMARY_PREFIX}${ok}`,
      ok
    );
  }

  // 3. Parity checks for spec-template 5G stripping.
  const stripTech = (technology: string) =>
    (
      rules.applyCategorySpecTemplate('smartwatches', {
        specifications: { cellular: { technology } },
      }).specifications as { cellular: { technology?: string } }
    ).cellular.technology;
  assert.equal(stripTech('LTE / 5G / GSM'), 'LTE / GSM');
  assert.equal(stripTech('LTE(5G RedCap)'), 'LTE');
  assert.equal(stripTech('  - LTE - (5G) - ( '), 'LTE');
  assert.equal(stripTech('--- 5G ---'), undefined);
  assert.equal(stripTech('LTE (Cat 4) / 5G'), 'LTE (Cat 4)');
  assert.equal(stripTech('HSPA, LTE-A, 5G SA/NSA/Sub6'), 'HSPA, LTE-A');

  // 4. Adversarial 50,000-character linear-time tests (growth ratio, DOS/Rate#3117).
  const N = 50_000;
  const sp = (count: number) => ' '.repeat(count);

  // reviewDepth
  assertLinearTime(
    'reviewDepth a_spaces_x',
    (count) => {
      const comment = `a${sp(count)}x`;
      return () => assert.equal(rules.reviewDepth({ comment }), 'low_effort');
    },
    N
  );
  assertLinearTime(
    'reviewDepth trailing_punct_interleaved',
    (count) => {
      const comment = `a${'.! '.repeat(Math.floor(count / 3))}x`;
      return () => assert.equal(rules.reviewDepth({ comment }), 'low_effort');
    },
    N
  );
  assertLinearTime(
    'reviewDepth sot_spaces_x',
    (count) => {
      const comment = `SOT${sp(count)}x`;
      return () => assert.equal(rules.reviewDepth({ comment }), 'low_effort');
    },
    N
  );
  assertLinearTime(
    'reviewDepth dung_lien_tuc_spaces_x',
    (count) => {
      const comment = `dùng liên tục${sp(count)}x`;
      return () => assert.equal(rules.reviewDepth({ comment }), 'low_effort');
    },
    N
  );
  assertLinearTime(
    'reviewDepth sac_50_spaces_x',
    (count) => {
      const comment = `sạc 50${sp(count)}x`;
      return () => assert.equal(rules.reviewDepth({ comment }), 'expert_depth');
    },
    N
  );
  assertLinearTime(
    'reviewDepth pin_spaces_x',
    (count) => {
      const comment = `pin${sp(count)}x`;
      return () => assert.equal(rules.reviewDepth({ comment }), 'expert_depth');
    },
    N
  );
  assertLinearTime(
    'reviewDepth digits',
    (count) => {
      const comment = '9'.repeat(count);
      return () => assert.equal(rules.reviewDepth({ comment }), 'low_effort');
    },
    N
  );

  // hasReviewScoreClaim & scopeLlmReviewSummary
  assertLinearTime(
    'hasReviewScoreClaim digits',
    (count) => {
      const input = '9'.repeat(count);
      return () => assert.equal(hasReviewScoreClaim(input), false);
    },
    N
  );
  assertLinearTime(
    'hasReviewScoreClaim digits_spaces_x',
    (count) => {
      const input = `90${sp(count)}x`;
      return () => assert.equal(hasReviewScoreClaim(input), false);
    },
    N
  );
  assertLinearTime(
    'hasReviewScoreClaim diem_spaces_x',
    (count) => {
      const input = `điểm${sp(count)}x`;
      return () => assert.equal(hasReviewScoreClaim(input), false);
    },
    N
  );
  assertLinearTime(
    'hasReviewScoreClaim dat_spaces_x',
    (count) => {
      const input = `đạt${sp(count)}x`;
      return () => assert.equal(hasReviewScoreClaim(input), false);
    },
    N
  );
  assertLinearTime(
    'hasReviewScoreClaim pct_spaces_x',
    (count) => {
      const input = `90%${sp(count)}x`;
      return () => assert.equal(hasReviewScoreClaim(input), false);
    },
    N
  );
  assertLinearTime(
    'hasReviewScoreClaim out_of_spaces_x',
    (count) => {
      const input = `4.8 trên${sp(count)}x`;
      return () => assert.equal(hasReviewScoreClaim(input), false);
    },
    N
  );
  assertLinearTime(
    'hasReviewScoreClaim grouped_thousand_dots',
    (count) => {
      const input = '1.000.'.repeat(Math.floor(count / 6));
      return () => assert.equal(hasReviewScoreClaim(input), false);
    },
    N
  );
  assertLinearTime(
    'scopeLlmReviewSummary diem_spaces_x',
    (count) => {
      const input = `điểm${sp(count)}x`;
      return () => assert.ok(scopeLlmReviewSummary(input) !== null);
    },
    N
  );

  // applyCategorySpecTemplate (spec-template)
  assertLinearTime(
    'spec-template spaces',
    (count) => {
      const input = sp(count);
      return () => assert.equal(stripTech(input), input);
    },
    N
  );
  assertLinearTime(
    'spec-template fiveg_spaces',
    (count) => {
      const input = `5G${sp(count)}`;
      return () => assert.equal(stripTech(input), undefined);
    },
    N
  );
  assertLinearTime(
    'spec-template fiveg_sa_spaces_x',
    (count) => {
      const input = `5G SA${sp(count)}x`;
      return () => assert.equal(stripTech(input), 'x');
    },
    N
  );
  assertLinearTime(
    'spec-template unclosed_paren_spaces',
    (count) => {
      const input = `(${sp(count)}`;
      return () => assert.equal(stripTech(input), input);
    },
    N
  );
  assertLinearTime(
    'spec-template unclosed_paren_5g_spaces',
    (count) => {
      const input = `(5G${sp(count)}`;
      return () => assert.equal(stripTech(input), undefined);
    },
    N
  );
  assertLinearTime(
    'spec-template unclosed_paren_repeated_5g',
    (count) => {
      const input = `(${'5G '.repeat(Math.floor(count / 3))}x`;
      return () => assert.equal(stripTech(input), '( x');
    },
    N
  );
  assertLinearTime(
    'spec-template trailing_parens_hyphens',
    (count) => {
      const input = `5G x${'(- '.repeat(Math.floor(count / 3))}`;
      return () => assert.equal(stripTech(input), 'x');
    },
    N
  );
  assertLinearTime(
    'spec-template hyphens',
    (count) => {
      const input = '-'.repeat(count);
      return () => assert.equal(stripTech(input), input);
    },
    N
  );
}

function testRemainingRulesGuards(): void {
  const loneSurrogateRe =
    /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;
  const { proxy: revokedObj, revoke: revokeObj } = Proxy.revocable({}, {});
  revokeObj();
  const { proxy: revokedArr, revoke: revokeArr } = Proxy.revocable(
    [] as string[],
    {}
  );
  revokeArr();
  const { proxy: revokedDate, revoke: revokeDate } = Proxy.revocable(
    new Date('2026-12-01T00:00:00Z'),
    {}
  );
  revokeDate();

  // 1. rating-criteria hardening
  assert.equal(rules.isRatingCriterionKey('__proto__'), false);
  assert.equal(rules.isRatingCriterionKey('constructor'), false);
  assert.equal(rules.isRatingCriterionKey('prototype'), false);
  assert.equal(rules.isRatingCriterionKey('a'.repeat(500)), false);
  assert.equal(rules.isUseCasePresetId('__proto__'), false);
  assert.equal(rules.isUseCasePresetId('a'.repeat(500)), false);

  assert.equal(rules.getRatingCriterionLabel(revokedObj as never, 'en'), '');
  assert.equal(rules.getRatingCriterionLabel(null as never, 'vi'), '');
  assert.equal(rules.getRatingCriterionLabel(new Date() as never, 'en'), '');

  // Surrogate pair preservation when slicing long labels and locales
  const emoji = '\uD83D\uDE00';
  const longLabelWithBoundaryPair = `${'a'.repeat(511)}${emoji}tail`;
  const slicedLabel = rules.getRatingCriterionLabel(
    { label: { vi: longLabelWithBoundaryPair, en: 'en', cs: 'cs' } },
    'vi'
  );
  assert.equal(loneSurrogateRe.test(slicedLabel), false);
  assert.equal(slicedLabel.length <= 512, true);

  const longLocaleWithBoundaryPair = `${'x'.repeat(31)}${emoji}-VN`;
  assert.equal(
    rules.getRatingCriterionLabel(
      { label: { vi: 'V', en: 'E', cs: 'C' } },
      longLocaleWithBoundaryPair
    ),
    'E'
  );

  // Oversized category slug falls back safely without throwing
  assert.equal(rules.hasRatingCriteria(`${' '.repeat(200)}smartphones`), false);
  assert.equal(rules.getRatingCriteria(`${'a'.repeat(200)}`).length > 0, true);

  // Throwing getters, revoked Proxies, and NaN/Infinity/-0 in rating-criteria
  const throwingRatings: Record<string, unknown> = {};
  Object.defineProperty(throwingRatings, 'value', {
    enumerable: true,
    get() {
      throw new Error('boom');
    },
  });
  Object.defineProperty(throwingRatings, '__proto__', {
    enumerable: true,
    get() {
      throw new Error('unsafe boom');
    },
  });
  const valIssues = rules.validateCriteriaRatings(
    'smartphones',
    throwingRatings as never
  );
  assert.equal(
    valIssues.some((i) => i.kind === 'missing_required' && i.key === 'value'),
    true
  );
  assert.equal(
    valIssues.some((i) => i.kind === 'unknown_key' && i.key === '__proto__'),
    true
  );
  assert.equal(
    rules.weightedReviewStar('smartphones', revokedObj as never),
    null
  );
  assert.equal(
    rules.weightedReviewStar('smartphones', {
      value: Number.NaN,
      camera: Number.POSITIVE_INFINITY,
      battery: -0,
    }),
    null
  );
  assert.deepEqual(
    rules.mapLegacyCriteriaRatings('smartphones', revokedObj as never),
    {}
  );

  // 2. relation-types hardening
  assert.equal(rules.isRelationTypeCode('__proto__'), false);
  assert.equal(rules.isRelationTypeCode('constructor'), false);
  assert.equal(rules.isRelationTypeCode('a'.repeat(500)), false);
  assert.equal(rules.getRelationTypeDefinition('a'.repeat(500)), null);
  assert.equal(rules.getRelationTypeDefinition('developed_by\uD800'), null);
  assert.equal(
    rules.parseRelationFilterParamName('rel_developed_by\uD800'),
    null
  );
  assert.equal(
    rules.getRelationTypeLabel(
      'unknown_rel',
      'forward',
      `${'x'.repeat(31)}${emoji}`,
      revokedObj as never
    ),
    'unknown_rel'
  );
  const throwingFallback: Record<string, unknown> = {};
  Object.defineProperty(throwingFallback, 'vi', {
    enumerable: true,
    get() {
      throw new Error('fallback boom');
    },
  });
  assert.equal(
    rules.getRelationTypeLabel(
      'custom_rel',
      'forward',
      'vi',
      throwingFallback as never
    ),
    'custom_rel'
  );

  // 3. product-points hardening
  const now = new Date('2026-12-01T00:00:00Z');
  assert.equal(rules.decayedWeight(Number.NaN, now, now), 0);
  assert.equal(rules.decayedWeight(Number.POSITIVE_INFINITY, now, now), 0);
  assert.equal(rules.decayedWeight(-0, now, now), 0);
  assert.equal(Object.is(rules.decayedWeight(-0, now, now), -0), false);
  assert.equal(rules.decayedWeight(2, revokedDate as never, now), 0);
  assert.equal(rules.decayedWeight(2, now, revokedDate as never), 0);

  // Surrogate pair preservation when slicing pointTokens input
  const longPointWithPair = `${'a'.repeat(1999)}${emoji} pin trâu`;
  const tokens = rules.pointTokens(longPointWithPair);
  for (const tok of tokens) {
    assert.equal(loneSurrogateRe.test(tok), false);
  }

  // Deterministic Proxy hole-watch assertion for wordOverlap
  const sparseWordsA = new Array<string>(1_000_000);
  sparseWordsA[500_000] = 'pin';
  sparseWordsA[500_001] = 'trâu';
  let wordHoleReadsA = 0;
  const sparseWordsProxyA = new Proxy(sparseWordsA, {
    get(target, prop, receiver) {
      if (
        typeof prop === 'string' &&
        /^(?:0|[1-9]\d*)$/.test(prop) &&
        !Object.hasOwn(target, prop)
      ) {
        wordHoleReadsA += 1;
        throw new Error(`Unexpected wordOverlap hole read at ${prop}`);
      }
      return Reflect.get(target, prop, receiver);
    },
  });
  const overlap = rules.wordOverlap(sparseWordsProxyA, ['pin', 'trâu']);
  assert.equal(overlap, 1);
  assert.equal(wordHoleReadsA, 0);
  assert.equal(rules.wordOverlap(revokedArr as never, ['pin']), 0);
  assert.equal(Object.is(rules.wordOverlap([], []), -0), false);

  // Hostile array lengths in wordOverlap never read holes or throw
  for (const badLength of [
    Number.NaN,
    Number.POSITIVE_INFINITY,
    Number.NEGATIVE_INFINITY,
    -0,
    -5,
    1.5,
  ]) {
    let badLenReads = 0;
    const hostileLenProxy = new Proxy([] as string[], {
      get(target, prop, receiver) {
        if (prop === 'length') return badLength;
        if (typeof prop === 'string' && /^(?:0|[1-9]\d*)$/.test(prop)) {
          badLenReads += 1;
        }
        return Reflect.get(target, prop, receiver);
      },
    });
    const res = rules.wordOverlap(hostileLenProxy, ['pin']);
    assert.equal(res, 0);
    assert.equal(Object.is(res, -0), false);
    assert.equal(badLenReads, 0);
  }

  // Deterministic Proxy hole-watch assertion for aggregateProductPoints
  const sparseLines = new Array<rules.PointLine>(1_000_000);
  sparseLines[400_000] = {
    id: 'l1',
    reviewId: 'r1',
    writerId: 'u1',
    kind: 'pro',
    criterionKey: 'battery',
    body: 'Pin trâu dùng cả ngày',
    weight: 1,
    isExpert: false,
    writtenAt: '2026-11-20T00:00:00Z',
  };
  sparseLines[800_000] = {
    id: 'l2',
    reviewId: 'r2',
    writerId: 'u2',
    kind: 'pro',
    criterionKey: 'battery',
    body: 'Pin trâu dùng cả ngày',
    weight: 1,
    isExpert: false,
    writtenAt: '2026-11-21T00:00:00Z',
  };
  let lineHoleReads = 0;
  const sparseLinesProxy = new Proxy(sparseLines, {
    get(target, prop, receiver) {
      if (
        typeof prop === 'string' &&
        /^(?:0|[1-9]\d*)$/.test(prop) &&
        !Object.hasOwn(target, prop)
      ) {
        lineHoleReads += 1;
        throw new Error(
          `Unexpected aggregateProductPoints hole read at ${prop}`
        );
      }
      return Reflect.get(target, prop, receiver);
    },
  });
  const agg = rules.aggregateProductPoints(
    'smartphones',
    sparseLinesProxy,
    now
  );
  assert.equal(lineHoleReads, 0);
  assert.equal(agg.reviewCount, 2);
  assert.equal(agg.summary.pros.length, 1);

  // Revoked Proxies in aggregateProductPoints never throw
  const aggRevokedLines = rules.aggregateProductPoints(
    'smartphones',
    revokedArr as never,
    now,
    revokedObj as never
  );
  assert.equal(aggRevokedLines.reviewCount, 0);
  const aggRevokedDate = rules.aggregateProductPoints(
    'smartphones',
    [],
    revokedDate as never
  );
  assert.equal(aggRevokedDate.reviewCount, 0);

  // 4. spec-template hardening
  assert.equal(rules.getCategorySpecTemplate('a'.repeat(500)).has5g, true);
  assert.equal(
    rules.specFieldApplies(revokedObj as never, 'display', 'size'),
    false
  );
  assert.equal(
    rules.specFieldApplies(
      rules.getCategorySpecTemplate('smartphones'),
      'a'.repeat(500) as never,
      'size'
    ),
    false
  );

  // Deterministic Proxy hole-watch assertion for specFieldApplies
  const sparseGroups = new Array<string>(1_000_000);
  sparseGroups[750_000] = 'display';
  let groupHoleReads = 0;
  const sparseGroupsProxy = new Proxy(sparseGroups, {
    get(target, prop, receiver) {
      if (
        typeof prop === 'string' &&
        /^(?:0|[1-9]\d*)$/.test(prop) &&
        !Object.hasOwn(target, prop)
      ) {
        groupHoleReads += 1;
        throw new Error(`Unexpected specFieldApplies hole read at ${prop}`);
      }
      return Reflect.get(target, prop, receiver);
    },
  });
  const sparseHidden = new Array<string>(1_000_000);
  sparseHidden[250_000] = 'protection';
  let hiddenHoleReads = 0;
  const sparseHiddenProxy = new Proxy(sparseHidden, {
    get(target, prop, receiver) {
      if (
        typeof prop === 'string' &&
        /^(?:0|[1-9]\d*)$/.test(prop) &&
        !Object.hasOwn(target, prop)
      ) {
        hiddenHoleReads += 1;
        throw new Error(`Unexpected hiddenFields hole read at ${prop}`);
      }
      return Reflect.get(target, prop, receiver);
    },
  });
  const customTemplate = {
    groups: sparseGroupsProxy,
    hiddenFields: { display: sparseHiddenProxy },
    displayHiddenFields: {},
    keySpecs: [],
    ram: false,
    storage: false,
    screen: true,
    has5g: false,
  } as unknown as rules.CategorySpecTemplate;
  assert.equal(rules.specFieldApplies(customTemplate, 'display', 'size'), true);
  assert.equal(
    rules.specFieldApplies(customTemplate, 'display', 'protection'),
    false
  );
  assert.equal(groupHoleReads, 0);
  assert.equal(hiddenHoleReads, 0);

  // Revoked Proxy & NaN/Infinity/-0 in applyCategorySpecTemplate
  assert.equal(
    rules.applyCategorySpecTemplate('smartwatches', revokedObj as never),
    revokedObj as never
  );
  const watchNorm = rules.applyCategorySpecTemplate('smartwatches', {
    ram_gb: Number.NaN,
    storage_gb: Number.POSITIVE_INFINITY,
    screen_size_inch: -0,
    has_5g: true,
  });
  assert.equal(watchNorm.ram_gb, null);
  assert.equal(watchNorm.storage_gb, null);
  assert.equal(watchNorm.screen_size_inch, 0);
  assert.equal(Object.is(watchNorm.screen_size_inch, -0), false);
  assert.equal(watchNorm.has_5g, false);

  // 5. Object.prototype pollution resilience across all four modules
  const objProto = Object.prototype as Record<string, unknown>;
  const pollutedKeys = ['value', 'vi', 'en', 'hideAiLines', 'forStorage'];
  try {
    objProto.value = 5;
    objProto.vi = 'POLLUTED_VI';
    objProto.en = 'POLLUTED_EN';
    objProto.hideAiLines = true;
    objProto.forStorage = true;
    const zeroDesc = Object.create(null) as PropertyDescriptor;
    zeroDesc.configurable = true;
    zeroDesc.set = () => {
      throw new Error('Object.prototype[0] setter invoked');
    };
    Object.defineProperty(objProto, '0', zeroDesc);

    assert.equal(rules.weightedReviewStar('smartphones', {}), null);
    assert.equal(
      rules.getRatingCriterionLabel({ label: {} as never }, 'vi'),
      ''
    );
    assert.equal(
      rules.getRelationTypeLabel('unknown_rel', 'forward', 'vi', {}),
      'unknown_rel'
    );
    assert.deepEqual(rules.pointTokens('Pin rất trâu'), ['pin', 'trâu']);
    const pollutedWatch = rules.applyCategorySpecTemplate(
      'smartwatches',
      { has_5g: true },
      {}
    );
    assert.equal(pollutedWatch.has_5g, false);
  } finally {
    for (const k of pollutedKeys) {
      delete objProto[k];
    }
    delete objProto['0'];
  }
}

main();
