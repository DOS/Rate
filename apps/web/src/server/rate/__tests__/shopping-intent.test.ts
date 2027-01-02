import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { NextRequest } from 'next/server';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { NextIntlClientProvider } from 'next-intl';
import {
  AppRouterContext,
  type AppRouterInstance,
} from 'next/dist/shared/lib/app-router-context.shared-runtime';
import type {
  MasterItemLink,
  MasterProduct,
  MerchantOffer,
} from '@/lib/rate-api';
import type {
  SavedShoppingIntent,
  ShoppingIntentMatchPayload,
} from '@/lib/shopping-intent-types';
import enMessages from '../../../../locales/en.json';
import viMessages from '../../../../locales/vi.json';
import { pickClientMessages } from '../../../lib/client-messages';
import { assertLinearTime, timeBest } from '../../../lib/__tests__/timing';
import ShoppingIntentPanel, {
  adjustShoppingIntentBudget,
  removeChipFromShoppingIntentCriteria,
} from '../../../components/watchlist/ShoppingIntentPanel';
import {
  SHOPPING_INTENT_STORAGE_KEY,
  getSavedShoppingIntents,
  hasActiveShoppingIntentCriteria,
  removeShoppingIntent,
  sanitizeShoppingIntentCriteriaClient,
  saveShoppingIntent,
} from '../../../components/watchlist/shopping-intent-store';
import {
  OPTIONS as intentMatchOptions,
  POST as intentMatchPost,
} from '../../../app/api/v1/rate/watchlist/intent-match/route';
import {
  OPTIONS as intentParseOptions,
  POST as intentParsePost,
} from '../../../app/api/v1/rate/watchlist/intent-parse/route';
import { DATA_FRESHNESS_HEADER } from '../agent-telemetry';
import {
  BoundedSlidingWindowRateLimiter,
  PublicApiError,
} from '../api-handler';
import { buildRateOpenApiSpec } from '../openapi';
import {
  INTENT_MATCH_CLIENT_LIMIT_PER_MIN,
  INTENT_MATCH_DEGRADED_INSTANCE_LIMIT_PER_MIN,
  INTENT_MATCH_DEPLOYMENT_LIMIT_PER_MIN,
  buildShoppingIntentDealSignature,
  buildShoppingIntentSummary,
  checkIntentMatchDeploymentQuota,
  checkShoppingIntents,
  detectUnsupportedCurrencyInQuery,
  matchShoppingIntent,
  parseShoppingIntent,
  resolveShoppingIntentOriginHeaders,
  validateIntentMatchRequest,
  validateIntentParseRequest,
  validateShoppingIntentCriteria,
  type IntentQuotaCacheStore,
} from '../shopping-intent';

process.env.NEXT_PUBLIC_SUPABASE_URL = 'https://stub.supabase.test';
process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY = 'anon-test-key';

const here = dirname(fileURLToPath(import.meta.url));
const webSrcDir = join(here, '..', '..', '..');

const mockRouter: AppRouterInstance = {
  back: () => {},
  forward: () => {},
  refresh: () => {},
  push: () => {},
  replace: () => {},
  prefetch: () => {},
  bfcacheId: 'test-shopping-intent',
};

const IntlProvider = NextIntlClientProvider as unknown as React.ComponentType<{
  readonly locale: string;
  readonly timeZone: string;
  readonly messages: Record<string, unknown>;
  readonly children?: React.ReactNode;
}>;

const localeCatalogs = {
  vi: viMessages as unknown as Record<string, unknown>,
  en: enMessages as unknown as Record<string, unknown>,
} as const;

function makeMasterProduct(
  overrides: Partial<MasterProduct> & {
    readonly id: string;
    readonly slug: string;
    readonly name: string;
  }
): MasterProduct {
  return {
    brand: 'ASUS',
    model: overrides.name,
    category_id: 'cat-laptops',
    status: 'published',
    min_price: 22_990_000,
    max_price: 26_990_000,
    avg_rating: 4.7,
    user_rating_weighted: 4.7,
    authentic_review_count: 38,
    total_reviews: 42,
    review_count: 42,
    expert_rating: 8.8,
    merchant_count: 4,
    created_at: '2026-10-01T00:00:00.000Z',
    updated_at: '2026-11-10T08:00:00.000Z',
    specifications: {
      ram_gb: 32,
      storage_gb: 1024,
    },
    metadata: {
      category_slug: 'laptops',
    },
    ...overrides,
  } as unknown as MasterProduct;
}

const FIXED_TEST_NOW_MS = Date.parse('2026-12-16T12:00:00.000Z');

function makeOffer(
  overrides: Record<string, unknown> & {
    readonly id: string;
    readonly price_current: number;
  }
): MerchantOffer {
  return {
    master_product_id: 'mp-1',
    platform: 'shopee',
    availability: 'in_stock',
    price_original: 25_990_000,
    url: 'https://shopee.vn/asus-zenbook-14-i.100.200',
    observed_at: '2026-12-15T09:30:00.000Z',
    merchant: {
      id: 'm-1',
      name: 'ASUS Official Store',
      platform: 'shopee',
      is_official: true,
      risk_score: 6,
      dosafe_risk_score: 4,
      dosafe_risk_known: true,
      review_risk_score: 6,
      trust_score: 94,
    },
    ...overrides,
  } as unknown as MerchantOffer;
}

describe('Shopping Intent natural-language parser (DOS/Rate#4166)', () => {
  it('parses the canonical Vietnamese laptop goal accurately at zero token cost', () => {
    const canonicalGoal =
      'Tìm laptop dưới 25 triệu, RAM ít nhất 32GB, gian hàng uy tín, giá giảm thật';
    // Warm up JIT and RegExp compilation outside the timed region so loaded CI
    // workers do not flake on first-call startup latency (DOS/Rate#4253).
    parseShoppingIntent(canonicalGoal, 'vi');
    const { result: parsed, ms: elapsedMs } = timeBest(
      () => parseShoppingIntent(canonicalGoal, 'vi'),
      25,
      7
    );

    assert.ok(
      elapsedMs < 25,
      `Expected deterministic sub-25ms parse (best of 7), took ${elapsedMs.toFixed(2)}ms`
    );
    assert.equal(parsed.locale, 'vi');
    assert.equal(parsed.criteria.categorySlug, 'laptops');
    assert.equal(parsed.criteria.minPriceVnd, null);
    assert.equal(parsed.criteria.maxPriceVnd, 25_000_000);
    assert.equal(parsed.criteria.minRamGb, 32);
    assert.equal(parsed.criteria.minStorageGb, null);
    assert.equal(parsed.criteria.trustedMerchantsOnly, true);
    assert.equal(parsed.criteria.genuineDealsOnly, true);
    assert.equal(parsed.criteria.minStars5, null);
    assert.deepEqual(parsed.criteria.keywords, []);
    assert.ok(parsed.summaryChips.some((c) => c.kind === 'category'));
    assert.ok(parsed.summaryChips.some((c) => c.kind === 'budget'));
    assert.ok(parsed.summaryChips.some((c) => c.kind === 'ram'));
    assert.ok(parsed.summaryChips.some((c) => c.kind === 'trusted'));
    assert.ok(parsed.summaryChips.some((c) => c.kind === 'deal'));
  });

  it('parses diverse VND price expressions across Vietnamese, English, and Czech', () => {
    assert.equal(
      parseShoppingIntent('Điện thoại dưới 25tr', 'vi').criteria.maxPriceVnd,
      25_000_000
    );
    assert.equal(
      parseShoppingIntent('Laptop tầm 25tr5', 'vi').criteria.maxPriceVnd,
      25_500_000
    );
    assert.equal(
      parseShoppingIntent('Máy tính bảng dưới 25.5 triệu', 'vi').criteria
        .maxPriceVnd,
      25_500_000
    );
    assert.equal(
      parseShoppingIntent('Find laptop under 25M', 'en').criteria.maxPriceVnd,
      25_000_000
    );
    assert.equal(
      parseShoppingIntent('Smartphone below 25,000,000 VND', 'en').criteria
        .maxPriceVnd,
      25_000_000
    );

    const rangeVi = parseShoppingIntent('Điện thoại từ 10-20 triệu', 'vi');
    assert.equal(rangeVi.criteria.minPriceVnd, 10_000_000);
    assert.equal(rangeVi.criteria.maxPriceVnd, 20_000_000);

    const rangeEn = parseShoppingIntent(
      'Smartphone between 12M and 18M, official store, at least 4.5 stars',
      'en'
    );
    assert.equal(rangeEn.criteria.categorySlug, 'smartphones');
    assert.equal(rangeEn.criteria.minPriceVnd, 12_000_000);
    assert.equal(rangeEn.criteria.maxPriceVnd, 18_000_000);
    assert.equal(rangeEn.criteria.trustedMerchantsOnly, true);
    assert.equal(rangeEn.criteria.minStars5, 4.5);

    // Unsupported 'cs' locale is rejected strictly
    assert.throws(
      () => parseShoppingIntent('Laptop under 25M', 'cs'),
      PublicApiError
    );
  });

  it('disambiguates RAM vs storage, canonical brands, 2-digit model tokens, and 5-star ratings', () => {
    const comboSpec = parseShoppingIntent(
      'Samsung Galaxy 16/512GB chính hãng từ 4.6 sao',
      'vi'
    );
    assert.equal(comboSpec.criteria.minRamGb, 16);
    assert.equal(comboSpec.criteria.minStorageGb, 512);
    assert.deepEqual(comboSpec.criteria.brands, ['Samsung']);
    assert.equal(comboSpec.criteria.trustedMerchantsOnly, true);
    assert.equal(comboSpec.criteria.minStars5, 4.6);

    const iphoneModel = parseShoppingIntent(
      'iPhone 16 Pro 256GB dưới 28 triệu',
      'vi'
    );
    assert.equal(iphoneModel.criteria.categorySlug, 'smartphones');
    assert.deepEqual(iphoneModel.criteria.brands, ['Apple']);
    assert.equal(iphoneModel.criteria.minStorageGb, 256);
    assert.equal(iphoneModel.criteria.maxPriceVnd, 28_000_000);
    assert.ok(
      iphoneModel.criteria.keywords.includes('16'),
      'Expected model number 16 to remain in keywords and not be swallowed as a standalone price'
    );
    assert.ok(iphoneModel.criteria.keywords.includes('pro'));

    const tbLaptop = parseShoppingIntent(
      'MacBook RAM 32GB SSD 1TB trusted seller genuine deal ★ 4.4+',
      'en'
    );
    assert.equal(tbLaptop.criteria.categorySlug, 'laptops');
    assert.deepEqual(tbLaptop.criteria.brands, ['Apple']);
    assert.equal(tbLaptop.criteria.minRamGb, 32);
    assert.equal(tbLaptop.criteria.minStorageGb, 1024);
    assert.equal(tbLaptop.criteria.trustedMerchantsOnly, true);
    assert.equal(tbLaptop.criteria.genuineDealsOnly, true);
    assert.equal(tbLaptop.criteria.minStars5, 4.4);

    // Out-of-scale > 5 star numbers must never be accepted onto minStars5
    const invalidTenScale = parseShoppingIntent(
      'Laptop 8.5 stars under 25M',
      'en'
    );
    assert.equal(invalidTenScale.criteria.minStars5, null);

    // Mid-number multi-digit ratings ("15 stars", "14.5 sao") must reject rather than match trailing "5 stars"
    assert.equal(
      parseShoppingIntent('Laptop 15 stars under 25M', 'en').criteria.minStars5,
      null
    );
    assert.equal(
      parseShoppingIntent('Laptop 14.5 sao dưới 25tr', 'vi').criteria.minStars5,
      null
    );
  });

  it('handles decomposed NFD Vietnamese Unicode, multi-word categories, Czech accusatives, hardware specs (4K/2000D/13700K), slash TB specs, and HP/Google brand disambiguation', () => {
    // P1-1: Decomposed NFD Vietnamese Unicode ("Unicode to hop")
    const nfdQuery =
      'Tìm laptop dưới 25 triệu, RAM ít nhất 32GB, gian hàng uy tín, giá giảm thật'.normalize(
        'NFD'
      );
    const nfdParsed = parseShoppingIntent(nfdQuery, 'vi');
    assert.equal(nfdParsed.criteria.categorySlug, 'laptops');
    assert.equal(nfdParsed.criteria.maxPriceVnd, 25_000_000);
    assert.equal(nfdParsed.criteria.minRamGb, 32);
    assert.equal(nfdParsed.criteria.trustedMerchantsOnly, true);
    assert.equal(nfdParsed.criteria.genuineDealsOnly, true);
    assert.deepEqual(nfdParsed.criteria.keywords, []);

    // P1-2: Multi-word category phrases & Czech accusative nouns do not leak category words into keywords
    const viPurifier = parseShoppingIntent(
      'Tìm máy lọc không khí dưới 5 triệu',
      'vi'
    );
    assert.equal(viPurifier.criteria.categorySlug, 'air-purifiers');
    assert.equal(viPurifier.criteria.maxPriceVnd, 5_000_000);
    assert.deepEqual(viPurifier.criteria.keywords, []);

    const enWasher = parseShoppingIntent('Washing machine under 12M', 'en');
    assert.equal(enWasher.criteria.categorySlug, 'washing-machines');
    assert.equal(enWasher.criteria.maxPriceVnd, 12_000_000);
    assert.deepEqual(enWasher.criteria.keywords, []);

    const gamingMonitor = parseShoppingIntent(
      'Tìm màn hình gaming dưới 8 triệu',
      'vi'
    );
    assert.equal(gamingMonitor.criteria.categorySlug, 'monitors');
    assert.deepEqual(gamingMonitor.criteria.keywords, ['gaming']);

    // P1-3: Hardware resolutions (4K, 2K), camera model codes (2000D), Intel K CPUs (13700K), and "<Model> <Price>k"
    const tv4k = parseShoppingIntent('Tìm Smart TV 4K', 'vi');
    assert.equal(tv4k.criteria.categorySlug, 'tvs');
    assert.equal(tv4k.criteria.maxPriceVnd, null);
    assert.deepEqual(tv4k.criteria.keywords, ['4k']);

    const canon2000d = parseShoppingIntent('Máy ảnh Canon 2000D', 'vi');
    assert.equal(canon2000d.criteria.categorySlug, 'cameras');
    assert.deepEqual(canon2000d.criteria.brands, ['Canon']);
    assert.equal(canon2000d.criteria.maxPriceVnd, null);
    assert.deepEqual(canon2000d.criteria.keywords, ['2000d']);

    const intelK = parseShoppingIntent('Laptop i7 13700K', 'en');
    assert.equal(intelK.criteria.categorySlug, 'laptops');
    assert.equal(intelK.criteria.maxPriceVnd, null);
    assert.deepEqual(intelK.criteria.keywords, ['i7', '13700k']);

    const miBand = parseShoppingIntent('Mi Band 8 790k', 'vi');
    assert.equal(miBand.criteria.maxPriceVnd, 790_000);
    assert.deepEqual(miBand.criteria.keywords, ['mi', 'band', '8']);

    // P1-4: Single-digit TB slash specs ("32GB/1TB", "RAM 16/512GB SSD"), "o cung 512GB", and "20tr5 - 25tr5"
    const slashTb = parseShoppingIntent('Laptop 32GB/1TB dưới 30tr', 'vi');
    assert.equal(slashTb.criteria.minRamGb, 32);
    assert.equal(slashTb.criteria.minStorageGb, 1024);
    assert.deepEqual(slashTb.criteria.keywords, []);

    const labeledSlash = parseShoppingIntent(
      'Laptop RAM 16/512GB SSD dưới 22tr',
      'vi'
    );
    assert.equal(labeledSlash.criteria.minRamGb, 16);
    assert.equal(labeledSlash.criteria.minStorageGb, 512);
    assert.deepEqual(labeledSlash.criteria.keywords, []);

    const viDisk = parseShoppingIntent(
      'Tìm laptop ổ cứng 512GB từ 20tr5 đến 25tr5',
      'vi'
    );
    assert.equal(viDisk.criteria.minStorageGb, 512);
    assert.equal(viDisk.criteria.minPriceVnd, 20_500_000);
    assert.equal(viDisk.criteria.maxPriceVnd, 25_500_000);
    assert.deepEqual(viDisk.criteria.keywords, []);

    // P1-5: "1.5 HP" air-conditioner capacity != HP brand; "Google TV" != Google brand
    const acHp = parseShoppingIntent('Tìm điều hòa 1.5 HP dưới 12 triệu', 'vi');
    assert.equal(acHp.criteria.categorySlug, 'air-conditioners');
    assert.deepEqual(acHp.criteria.brands, []);

    const googleTv = parseShoppingIntent('Google TV 4K dưới 10 triệu', 'vi');
    assert.equal(googleTv.criteria.categorySlug, 'tvs');
    assert.deepEqual(googleTv.criteria.brands, []);
    assert.deepEqual(googleTv.criteria.keywords, ['4k']);

    const googlePixel = parseShoppingIntent(
      'Điện thoại Google Pixel 9 dưới 20 triệu',
      'vi'
    );
    assert.equal(googlePixel.criteria.categorySlug, 'smartphones');
    assert.deepEqual(googlePixel.criteria.brands, ['Google']);
    assert.deepEqual(googlePixel.criteria.keywords, ['pixel', '9']);
  });

  it('rejects unsupported foreign currencies (Kč/CZK, USD/$, EUR/€, GBP/£) instead of mispricing them 1:1 in VND', () => {
    assert.equal(
      detectUnsupportedCurrencyInQuery('notebook pod 30 000 Kč'),
      'CZK'
    );
    assert.equal(
      detectUnsupportedCurrencyInQuery('notebook do 25 tis. Kč'),
      'CZK'
    );
    assert.equal(
      detectUnsupportedCurrencyInQuery('notebook za 25 tisíc korun'),
      'CZK'
    );
    assert.equal(
      detectUnsupportedCurrencyInQuery('laptop under $1000'),
      'FOREIGN_SYMBOL'
    );
    assert.equal(detectUnsupportedCurrencyInQuery('900 EUR laptop'), 'EUR');
    assert.equal(
      detectUnsupportedCurrencyInQuery('notebook pod 1000 dolarů'),
      'USD'
    );

    for (const [foreignQuery, loc] of [
      ['notebook pod 30 000 Kč', 'en'],
      ['notebook do 25 tis. Kč', 'en'],
      ['notebook za 25 tisíc korun', 'en'],
      ['laptop under $1000', 'en'],
      ['900 EUR laptop', 'en'],
      ['smartphone under £700', 'en'],
    ] as const) {
      assert.throws(
        () => parseShoppingIntent(foreignQuery, loc),
        PublicApiError,
        `Expected parseShoppingIntent to reject foreign currency query: ${foreignQuery}`
      );
      assert.throws(
        () => validateIntentParseRequest({ query: foreignQuery, locale: loc }),
        PublicApiError,
        `Expected validateIntentParseRequest to reject foreign currency query: ${foreignQuery}`
      );
    }

    // Model numbers containing "KC-" must succeed
    const sharpKcModel = parseShoppingIntent(
      'Máy lọc không khí Sharp KC-G40 dưới 8 triệu',
      'vi'
    );
    assert.equal(sharpKcModel.criteria.categorySlug, 'air-purifiers');
    assert.equal(sharpKcModel.criteria.maxPriceVnd, 8_000_000);
    assert.ok(sharpKcModel.criteria.keywords.includes('kc-g40'));
  });

  it('preserves single-character model generations and family letters while filtering single-char stopwords across vi, en, and cs', () => {
    const zFoldVi = parseShoppingIntent(
      'Samsung Galaxy Z Fold 6 dưới 40tr',
      'vi'
    );
    assert.deepEqual(zFoldVi.criteria.brands, ['Samsung']);
    assert.deepEqual(zFoldVi.criteria.keywords, ['galaxy', 'z', 'fold', '6']);

    const zFoldLowerEn = parseShoppingIntent('galaxy z fold 6 under 40M', 'en');
    assert.deepEqual(zFoldLowerEn.criteria.keywords, [
      'galaxy',
      'z',
      'fold',
      '6',
    ]);

    const xboxSeriesS = parseShoppingIntent('Xbox Series S under 10M', 'en');
    assert.deepEqual(xboxSeriesS.criteria.keywords, ['xbox', 'series', 's']);

    const canonEosR = parseShoppingIntent(
      'Máy ảnh Canon EOS R dưới 30tr',
      'vi'
    );
    assert.deepEqual(canonEosR.criteria.keywords, ['eos', 'r']);

    // Single-letter stopwords and prepositions ("I", "a", Vietnamese "ở") must be filtered
    assert.deepEqual(
      parseShoppingIntent('I want a laptop under 25M', 'en').criteria.keywords,
      []
    );
    assert.deepEqual(
      parseShoppingIntent('Mua laptop ở shop uy tín dưới 20tr', 'vi').criteria
        .keywords,
      []
    );
  });

  it('resists ReDoS, prototype pollution, lone surrogates, and malformed requests', () => {
    const adversarialInputs = [
      `Tìm laptop ${'999,'.repeat(120)}000 VND`,
      `${'dưới 25.5.5.5 '.repeat(80)}triệu`,
      `${'RAM 32 32 32 '.repeat(80)}GB`,
      `${'16/'.repeat(150)}512GB`,
      `__proto__ constructor prototype toString valueOf \uD800laptop\uDC00 dưới 20tr`,
    ];

    for (const sample of adversarialInputs) {
      const res = parseShoppingIntent(sample, 'vi');
      assert.equal(
        res.criteria.keywords.some((kw) =>
          [
            '__proto__',
            'constructor',
            'prototype',
            'tostring',
            'valueof',
          ].includes(kw)
        ),
        false
      );
    }

    const { ms: bestBatchMs } = timeBest(
      () => {
        for (const sample of adversarialInputs) {
          parseShoppingIntent(sample, 'vi');
        }
      },
      50,
      7
    );
    assert.ok(
      bestBatchMs < 50,
      `Adversarial inputs must parse in linear time (<50ms best of 7), took ${bestBatchMs.toFixed(2)}ms`
    );

    // Prove runner-speed-independent linear growth across repeating adversarial shapes:
    // keep the parser-regex cases within MAX_SHOPPING_INTENT_QUERY_CHARS (300) so the
    // closing token stays inside the parsed slice, plus an oversize case for cleanText.
    assertLinearTime(
      'parseShoppingIntent comma-digit flood (within 300-char parser cap)',
      (count) => {
        const input = `Tìm laptop ${'999,'.repeat(count)}000 VND`;
        return () => parseShoppingIntent(input, 'vi');
      },
      64
    );
    assertLinearTime(
      'parseShoppingIntent dotted budget flood (within 300-char parser cap)',
      (count) => {
        const input = `${'25.5 '.repeat(count)}triệu`;
        return () => parseShoppingIntent(input, 'vi');
      },
      56
    );
    assertLinearTime(
      'parseShoppingIntent repeated RAM tokens (within 300-char parser cap)',
      (count) => {
        const input = `${'RAM 32 '.repeat(count)}GB`;
        return () => parseShoppingIntent(input, 'vi');
      },
      40
    );
    assertLinearTime(
      'parseShoppingIntent slash-delimited storage flood (within 300-char parser cap)',
      (count) => {
        const input = `${'16/'.repeat(count)}512GB`;
        return () => parseShoppingIntent(input, 'vi');
      },
      96
    );
    assertLinearTime(
      'parseShoppingIntent cleanText oversize input stripping',
      (count) => {
        const input = `${'dưới 25.5.5.5 '.repeat(count)}triệu`;
        return () => parseShoppingIntent(input, 'vi');
      },
      4_000
    );

    assert.throws(
      () => validateIntentParseRequest({ query: '   ' }),
      PublicApiError
    );
    assert.throws(
      () => validateIntentParseRequest({ query: 'laptop', locale: 'fr' }),
      PublicApiError
    );
    assert.throws(
      () =>
        validateShoppingIntentCriteria({
          categorySlug: 'smartphones',
          minStars5: 7.5,
        }),
      PublicApiError
    );
    assert.throws(
      () =>
        validateShoppingIntentCriteria({
          categorySlug: null,
          minPriceVnd: null,
          maxPriceVnd: null,
          minRamGb: null,
          minStorageGb: null,
          brands: [],
          trustedMerchantsOnly: false,
          genuineDealsOnly: false,
          minStars5: null,
          keywords: [],
        }),
      PublicApiError
    );

    const validatedMatch = validateIntentMatchRequest({
      criteria: {
        categorySlug: 'laptops',
        maxPriceVnd: 25_000_000,
        minRamGb: 32,
        trustedMerchantsOnly: true,
        genuineDealsOnly: true,
        brands: ['ASUS'],
        keywords: ['oled'],
      },
      locale: 'en-US',
      limit: 5,
    });
    assert.equal(validatedMatch.locale, 'en');
    assert.equal(validatedMatch.limit, 5);
    assert.equal(validatedMatch.criteria.maxPriceVnd, 25_000_000);
  });

  it('parses decimal TB capacities without partial trailing-digit matches, handles mixed literal-to-shorthand price ranges, and rejects sub-0.1 star floors', () => {
    const decimalTbVi = parseShoppingIntent('Laptop 1.5TB SSD dưới 35tr', 'vi');
    assert.equal(decimalTbVi.criteria.categorySlug, 'laptops');
    assert.equal(decimalTbVi.criteria.minStorageGb, 1536);
    assert.equal(decimalTbVi.criteria.maxPriceVnd, 35_000_000);
    assert.deepEqual(decimalTbVi.criteria.keywords, []);

    const decimalTbEn = parseShoppingIntent('Laptop 1.5TB under 35M', 'en');
    assert.equal(decimalTbEn.criteria.categorySlug, 'laptops');
    assert.equal(decimalTbEn.criteria.minStorageGb, 1536);
    assert.equal(decimalTbEn.criteria.maxPriceVnd, 35_000_000);
    assert.deepEqual(decimalTbEn.criteria.keywords, []);

    const mixedRangeEn = parseShoppingIntent(
      'Laptop between 10,000,000 and 20M',
      'en'
    );
    assert.equal(mixedRangeEn.criteria.categorySlug, 'laptops');
    assert.equal(mixedRangeEn.criteria.minPriceVnd, 10_000_000);
    assert.equal(mixedRangeEn.criteria.maxPriceVnd, 20_000_000);
    assert.deepEqual(mixedRangeEn.criteria.keywords, []);

    const mixedRangeThousand = parseShoppingIntent(
      'Tai nghe từ 500,000 đến 900k',
      'vi'
    );
    assert.equal(mixedRangeThousand.criteria.categorySlug, 'earbuds');
    assert.equal(mixedRangeThousand.criteria.minPriceVnd, 500_000);
    assert.equal(mixedRangeThousand.criteria.maxPriceVnd, 900_000);
    assert.deepEqual(mixedRangeThousand.criteria.keywords, []);

    assert.throws(
      () =>
        validateShoppingIntentCriteria({
          categorySlug: 'laptops',
          minStars5: 0.01,
        }),
      PublicApiError
    );
    assert.throws(
      () =>
        validateShoppingIntentCriteria({
          categorySlug: 'laptops',
          minStars5: 0.04,
        }),
      PublicApiError
    );
    assert.equal(
      sanitizeShoppingIntentCriteriaClient({
        categorySlug: 'laptops',
        minStars5: 0.01,
      })?.minStars5,
      null
    );
  });
});

describe('Zero-token live catalog matcher (DOS/Rate#4166)', () => {
  const zenbook = makeMasterProduct({
    id: 'mp-zenbook',
    slug: 'asus-zenbook-14-oled-32gb',
    name: 'ASUS Zenbook 14 OLED 32GB 1TB',
    brand: 'ASUS',
    min_price: 21_990_000,
    max_price: 25_990_000,
    user_rating_weighted: 4.8,
    authentic_review_count: 54,
    expert_rating: 9.0,
    specifications: { ram_gb: 32, storage_gb: 1024 },
    metadata: { category_slug: 'laptops' },
  });

  const lowRamLaptop = makeMasterProduct({
    id: 'mp-16gb',
    slug: 'asus-vivobook-15-16gb',
    name: 'ASUS Vivobook 15 16GB 512GB',
    brand: 'ASUS',
    min_price: 16_990_000,
    max_price: 18_990_000,
    user_rating_weighted: 4.5,
    expert_rating: 8.2,
    specifications: { ram_gb: 16, storage_gb: 512 },
    metadata: { category_slug: 'laptops' },
  });

  const riskyFakeDealLaptop = makeMasterProduct({
    id: 'mp-risky',
    slug: 'lenovo-ideapad-pro-32gb',
    name: 'Lenovo IdeaPad Pro 5 32GB 1TB',
    brand: 'Lenovo',
    min_price: 22_500_000,
    max_price: 24_000_000,
    user_rating_weighted: 4.6,
    expert_rating: 8.4,
    specifications: { ram_gb: 32, storage_gb: 1024 },
    metadata: { category_slug: 'laptops' },
  });

  const offersMap = new Map<string, MerchantOffer[]>([
    [
      'mp-zenbook',
      [
        makeOffer({
          id: 'off-z1',
          master_product_id: 'mp-zenbook',
          platform: 'tiki',
          price_current: 21_990_000,
          price_original: 24_990_000,
          observed_at: '2026-12-16T04:15:00.000Z',
          url: 'https://tiki.vn/asus-zenbook-14-p123.html',
          merchant: {
            id: 'm-tiki',
            name: 'Tiki Trading',
            platform: 'tiki',
            is_official: true,
            risk_score: 5,
            dosafe_risk_score: 3,
            dosafe_risk_known: true,
            review_risk_score: 5,
            trust_score: 96,
          },
        }),
        makeOffer({
          id: 'off-z2',
          master_product_id: 'mp-zenbook',
          platform: 'shopee',
          price_current: 24_990_000,
          price_original: 25_990_000,
          observed_at: '2026-12-16T03:00:00.000Z',
          url: 'https://shopee.vn/asus-zenbook-14-i.1.2',
          merchant: {
            id: 'm-shopee',
            name: 'ASUS Mall',
            platform: 'shopee',
            is_official: true,
            risk_score: 7,
            dosafe_risk_score: 5,
            dosafe_risk_known: true,
            review_risk_score: 7,
            trust_score: 93,
          },
        }),
        makeOffer({
          id: 'off-z3',
          master_product_id: 'mp-zenbook',
          platform: 'cellphones',
          price_current: 25_490_000,
          price_original: 26_490_000,
          observed_at: '2026-12-16T02:00:00.000Z',
          url: 'https://cellphones.com.vn/asus-zenbook-14.html',
          merchant: {
            id: 'm-cps',
            name: 'CellphoneS',
            platform: 'cellphones',
            is_official: true,
            risk_score: 6,
            dosafe_risk_score: 4,
            dosafe_risk_known: true,
            review_risk_score: 6,
            trust_score: 94,
          },
        }),
      ],
    ],
    [
      'mp-risky',
      [
        makeOffer({
          id: 'off-r1',
          master_product_id: 'mp-risky',
          platform: 'lazada',
          price_current: 22_500_000,
          price_original: 39_900_000,
          observed_at: '2026-12-15T12:00:00.000Z',
          url: 'https://www.lazada.vn/products/lenovo-i999.html',
          merchant: {
            id: 'm-untrusted',
            name: 'Unknown Grey Shop',
            platform: 'lazada',
            is_official: false,
            risk_score: 55,
            dosafe_risk_score: 55,
            dosafe_risk_known: true,
            review_risk_score: 48,
            trust_score: 42,
          },
        }),
        makeOffer({
          id: 'off-r2',
          master_product_id: 'mp-risky',
          platform: 'shopee',
          price_current: 22_600_000,
          price_original: 23_000_000,
          observed_at: '2026-12-15T11:00:00.000Z',
          url: 'https://shopee.vn/lenovo-i.2.3',
          merchant: {
            id: 'm-untrusted-2',
            name: 'Random Seller',
            platform: 'shopee',
            is_official: false,
            risk_score: 40,
            dosafe_risk_score: 40,
            dosafe_risk_known: true,
            review_risk_score: 35,
            trust_score: 55,
          },
        }),
      ],
    ],
  ]);

  const itemLinksMap = new Map<string, MasterItemLink>([
    [
      'mp-zenbook',
      {
        item: {
          id: 'item-zenbook',
          item_key: 'asus:zenbook-14-oled',
          slug: 'asus-zenbook-14-oled',
          name: 'ASUS Zenbook 14 OLED',
          brand: 'ASUS',
          model: 'Zenbook 14 OLED',
          category_id: 'cat-laptops',
          default_variant_id: 'mp-zenbook',
          min_price: 18_990_000,
          max_price: 25_990_000,
          price_variant_count: 2,
          merchant_count: 5,
          listing_count: 8,
          unknown_variant_listing_count: 0,
          updated_at: '2026-12-15T00:00:00.000Z',
        },
        variants: [
          {
            id: 'mp-zenbook',
            item_id: 'item-zenbook',
            slug: 'asus-zenbook-14-oled-32gb',
            name: 'ASUS Zenbook 14 OLED 32GB 1TB',
            variant_key: '32gb-1tb',
            variant_name: '32GB / 1TB',
            sort_order: 1,
            storage_gb: 1024,
            min_price: 21_990_000,
            max_price: 25_990_000,
            merchant_count: 3,
          },
          {
            id: 'mp-zenbook-16',
            item_id: 'item-zenbook',
            slug: 'asus-zenbook-14-oled-16gb',
            name: 'ASUS Zenbook 14 OLED 16GB 512GB',
            variant_key: '16gb-512gb',
            variant_name: '16GB / 512GB',
            sort_order: 2,
            storage_gb: 512,
            min_price: 18_990_000,
            max_price: 21_490_000,
            merchant_count: 2,
          },
        ],
      },
    ],
  ]);

  const deps = {
    nowMs: FIXED_TEST_NOW_MS,
    getMasterProducts: async () => [zenbook, lowRamLaptop, riskyFakeDealLaptop],
    getMasterProductOffersBatch: async () => offersMap,
    getItemLinksForMasters: async () => itemLinksMap,
    getCategorySlugById: async () => new Map([['cat-laptops', 'laptops']]),
  };

  it('filters by RAM, budget, trusted merchants, and genuine deals with 5-star ratings and real freshness', async () => {
    const parsed = parseShoppingIntent(
      'Tìm laptop dưới 25 triệu, RAM ít nhất 32GB, gian hàng uy tín, giá giảm thật',
      'vi'
    );
    const result = await matchShoppingIntent(
      {
        criteria: parsed.criteria,
        locale: 'vi',
        limit: 6,
      },
      deps
    );

    assert.equal(result.totalCandidatesScanned, 3);
    assert.equal(result.count, 1);
    assert.equal(result.freshness, '2026-12-16T04:15:00.000Z');

    const match = result.matches[0]!;
    assert.equal(match.slug, 'asus-zenbook-14-oled-32gb');
    assert.equal(match.lowestVerifiedPriceVnd, 21_990_000);
    assert.equal(match.ramGb, 32);
    assert.equal(match.storageGb, 1024);
    // Strictly 5-star scale: expert_rating 9.0 -> 4.5 stars
    assert.equal(match.buyerStars5, 4.8);
    assert.equal(match.expertStars5, 4.5);
    assert.equal(match.ratingStars5, 4.8);
    assert.equal(match.reviewCount, 54);
    assert.ok(
      match.dealVerdict === 'all_time_low' ||
        match.dealVerdict === 'genuine_deal'
    );
    assert.ok(
      match.savingsVsMedianPct !== null && match.savingsVsMedianPct > 5
    );
    assert.equal(match.bestOffer?.merchantName, 'Tiki Trading');
    assert.equal(match.bestOffer?.isOfficialMall, true);
    assert.equal(match.bestOffer?.isTrustedMerchant, true);
    assert.equal(match.productHref, '/laptops/asus-zenbook-14-oled?v=32gb-1tb');
    assert.equal(
      match.matchedTags.some((t) => /\b\d+(?:[.,]\d+)?\s*\/\s*10\b/.test(t)),
      false,
      'Matched tags must never format scores on a /10 scale'
    );
  });

  it('excludes PCT bank-savings items, matches chipset/title-only 32GB/1TB specs, and preserves trusted offers when untrusted min_price sits below minPriceVnd', async () => {
    const bankSavingsItem = makeMasterProduct({
      id: 'mp-bank-pct',
      slug: 'vietcombank-12m-savings',
      name: 'Vietcombank 12M Term Deposit',
      brand: 'Vietcombank',
      min_price: 5.8,
      max_price: 6.1,
      specifications: {},
      metadata: { category_slug: 'bank-savings', currency: 'PCT' },
    });
    const titleSlashChipsetLaptop = {
      ...makeMasterProduct({
        id: 'mp-m3-slash',
        slug: 'macbook-pro-14-32gb-1tb',
        name: 'MacBook Pro 14 32GB/1TB',
        brand: 'Apple',
        min_price: 18_500_000, // Untrusted bait/grey floor below 20M
        max_price: 24_500_000,
        specifications: {},
        metadata: { category_slug: 'laptops' },
      }),
      chipset: 'Apple M3 Pro',
    } as unknown as MasterProduct;

    let capturedMinPriceArg: number | undefined;
    const customOffers = new Map<string, MerchantOffer[]>([
      [
        'mp-m3-slash',
        [
          makeOffer({
            id: 'off-grey',
            master_product_id: 'mp-m3-slash',
            platform: 'lazada',
            price_current: 18_500_000,
            price_original: 19_000_000,
            merchant: {
              id: 'm-grey',
              name: 'Grey Import',
              platform: 'lazada',
              is_official: false,
              risk_score: 52,
              dosafe_risk_score: 52,
              dosafe_risk_known: true,
              review_risk_score: 45,
              trust_score: 40,
            },
          }),
          makeOffer({
            id: 'off-apple-trusted',
            master_product_id: 'mp-m3-slash',
            platform: 'shopee',
            price_current: 22_900_000,
            price_original: 24_900_000,
            merchant: {
              id: 'm-apple',
              name: 'Apple Flagship Store',
              platform: 'shopee',
              is_official: true,
              risk_score: 4,
              dosafe_risk_score: 2,
              dosafe_risk_known: true,
              review_risk_score: 4,
              trust_score: 98,
            },
          }),
        ],
      ],
    ]);

    const res = await matchShoppingIntent(
      {
        criteria: {
          categorySlug: null,
          minPriceVnd: 20_000_000,
          maxPriceVnd: 25_000_000,
          minRamGb: 32,
          minStorageGb: 1024,
          brands: [],
          trustedMerchantsOnly: true,
          genuineDealsOnly: false,
          minStars5: null,
          keywords: ['m3'],
        },
        locale: 'en',
      },
      {
        nowMs: FIXED_TEST_NOW_MS,
        getMasterProducts: async (params) => {
          capturedMinPriceArg = params?.minPrice;
          return [bankSavingsItem, titleSlashChipsetLaptop];
        },
        getMasterProductOffersBatch: async () => customOffers,
        getItemLinksForMasters: async () => new Map(),
        getCategorySlugById: async () => new Map(),
      }
    );

    assert.equal(capturedMinPriceArg, 1);
    assert.equal(res.count, 1);
    assert.equal(res.matches[0]?.slug, 'macbook-pro-14-32gb-1tb');
    assert.equal(res.matches[0]?.lowestVerifiedPriceVnd, 22_900_000);
    assert.equal(res.matches[0]?.ramGb, 32);
    assert.equal(res.matches[0]?.storageGb, 1024);
  });

  it('includes untrusted/non-deal candidates only when those toggles are relaxed', async () => {
    const relaxed = await matchShoppingIntent(
      {
        criteria: {
          categorySlug: 'laptops',
          minPriceVnd: null,
          maxPriceVnd: 25_000_000,
          minRamGb: 32,
          minStorageGb: null,
          brands: [],
          trustedMerchantsOnly: false,
          genuineDealsOnly: false,
          minStars5: 4.5,
          keywords: [],
        },
        locale: 'en',
        limit: 6,
      },
      deps
    );

    assert.equal(relaxed.count, 2);
    // Genuine-deal Official Mall Zenbook ranks ahead of untrusted Lenovo
    assert.equal(relaxed.matches[0]?.slug, 'asus-zenbook-14-oled-32gb');
    assert.equal(relaxed.matches[1]?.slug, 'lenovo-ideapad-pro-32gb');
  });

  it('retrieves keyword matches outside the top-500 popularity snapshot under a 2-read DB budget, enforces whole-token single-char keyword boundaries, reuses coarse cache keys, and binds deal verdicts strictly to the selected offer', async () => {
    // 1. Vietnamese currency range phrasing parses cleanly without leaking keywords
    const viRange = parseShoppingIntent(
      'Điện thoại từ 10 triệu đến 18 triệu, bộ nhớ 256GB, chính hãng, từ 4.5 sao',
      'vi'
    );
    assert.equal(viRange.criteria.categorySlug, 'smartphones');
    assert.equal(viRange.criteria.minPriceVnd, 10_000_000);
    assert.equal(viRange.criteria.maxPriceVnd, 18_000_000);
    assert.equal(viRange.criteria.minStorageGb, 256);
    assert.equal(viRange.criteria.trustedMerchantsOnly, true);
    assert.equal(viRange.criteria.minStars5, 4.5);
    assert.deepEqual(viRange.criteria.keywords, []);

    // 2. Niche model ranked #507 (outside top-500 coarse snapshot) + stale-only product + split-offer deal test
    const fillerCatalog: MasterProduct[] = Array.from(
      { length: 505 },
      (_, idx) =>
        makeMasterProduct({
          id: `mp-filler-${idx}`,
          slug: `generic-laptop-${idx}`,
          name: `Generic Laptop ${idx}`,
          brand: 'ASUS',
          min_price: 15_000_000,
          max_price: 16_000_000,
          merchant_count: 700 - idx,
          specifications: { ram_gb: 16, storage_gb: 512 },
          metadata: { category_slug: 'laptops' },
        })
    );

    const staleSoldOutProduct = makeMasterProduct({
      id: 'mp-sold-out',
      slug: 'thinkpad-t14s-sold-out',
      name: 'Lenovo ThinkPad T14s Gen 4',
      brand: 'Lenovo',
      min_price: 19_000_000,
      max_price: 21_000_000,
      merchant_count: 95,
      specifications: { ram_gb: 32, storage_gb: 512 },
      metadata: { category_slug: 'laptops' },
    });

    const nicheThinkPad = makeMasterProduct({
      id: 'mp-niche-thinkpad',
      slug: 'thinkpad-x1-carbon-gen12',
      name: 'Lenovo ThinkPad X1 Carbon Gen 12',
      brand: 'Lenovo',
      min_price: 10_000_000,
      max_price: 12_500_000,
      merchant_count: 4,
      specifications: { ram_gb: 32, storage_gb: 512 },
      metadata: { category_slug: 'laptops' },
    });

    const fullCatalog = [...fillerCatalog, staleSoldOutProduct, nicheThinkPad];
    const searchParamsSeen: string[] = [];
    const catalogReadCalls: Array<Record<string, unknown>> = [];

    const edgeOffers = new Map<string, MerchantOffer[]>([
      [
        'mp-sold-out',
        [
          makeOffer({
            id: 'off-soldout',
            master_product_id: 'mp-sold-out',
            platform: 'shopee',
            price_current: 19_000_000,
            availability: 'out_of_stock',
          }),
        ],
      ],
      [
        'mp-niche-thinkpad',
        [
          // Cheaper unofficial seller with risk 25 (<= 30 radar risk, NOT trusted/official)
          makeOffer({
            id: 'off-untrusted-10m',
            master_product_id: 'mp-niche-thinkpad',
            platform: 'lazada',
            price_current: 10_000_000,
            price_original: 12_000_000,
            merchant: {
              id: 'm-untrusted-midrisk',
              name: 'Unofficial MidRisk Shop',
              platform: 'lazada',
              is_official: false,
              risk_score: 25,
              dosafe_risk_score: 25,
              dosafe_risk_known: true,
              review_risk_score: 22,
              trust_score: 68,
            },
          }),
          // Selected Official Store offer at 11.9M (market median of [10M, 11.9M, 12.1M] is 11.9M)
          makeOffer({
            id: 'off-official-11m9',
            master_product_id: 'mp-niche-thinkpad',
            platform: 'tiki',
            price_current: 11_900_000,
            price_original: 12_500_000,
            merchant: {
              id: 'm-lenovo-official',
              name: 'Lenovo Official Store',
              platform: 'tiki',
              is_official: true,
              risk_score: 5,
              dosafe_risk_score: 3,
              dosafe_risk_known: true,
              review_risk_score: 5,
              trust_score: 96,
            },
          }),
          makeOffer({
            id: 'off-official-12m1',
            master_product_id: 'mp-niche-thinkpad',
            platform: 'shopee',
            price_current: 12_100_000,
            price_original: 12_500_000,
            merchant: {
              id: 'm-fpt',
              name: 'FPT Shop Official',
              platform: 'shopee',
              is_official: true,
              risk_score: 6,
              dosafe_risk_score: 4,
              dosafe_risk_known: true,
              review_risk_score: 5,
              trust_score: 95,
            },
          }),
        ],
      ],
    ]);

    const edgeDeps = {
      nowMs: FIXED_TEST_NOW_MS,
      getMasterProducts: async (params?: {
        categorySlug?: string;
        minPrice?: number;
        maxPrice?: number;
        brand?: string;
        sort?: string;
        search?: string;
        limit?: number;
        offset?: number;
      }) => {
        catalogReadCalls.push({ ...(params ?? {}) });
        const q = params?.search?.trim().toLowerCase() ?? '';
        if (q) searchParamsSeen.push(q);
        const filtered = q
          ? fullCatalog.filter((item) => item.name.toLowerCase().includes(q))
          : fullCatalog;
        const start = params?.offset ?? 0;
        const lim = params?.limit ?? 500;
        return filtered.slice(start, start + lim);
      },
      getMasterProductOffersBatch: async () => edgeOffers,
      getItemLinksForMasters: async () => new Map(),
      getCategorySlugById: async () => new Map(),
    };

    const trustedRes = await matchShoppingIntent(
      {
        criteria: {
          categorySlug: 'laptops',
          minPriceVnd: 10_000_000,
          maxPriceVnd: 22_000_000,
          minRamGb: 32,
          minStorageGb: null,
          brands: ['Lenovo'],
          trustedMerchantsOnly: true,
          genuineDealsOnly: false,
          minStars5: null,
          keywords: ['thinkpad', 'carbon', 'x1', '12'],
        },
        locale: 'en',
      },
      edgeDeps
    );

    assert.equal(
      catalogReadCalls.length,
      2,
      'Must execute at most 2 bounded catalog reads (1 coarse 500-item snapshot + 1 primary keyword search) even with 4 keywords'
    );
    assert.deepEqual(catalogReadCalls[0], {
      categorySlug: 'laptops',
      minPrice: 1,
      sort: 'merchants_desc',
      limit: 500,
    });
    assert.ok(
      searchParamsSeen.includes('thinkpad'),
      'Expected primary keyword search query to be forwarded to getMasterProducts'
    );
    // Sold-out product must be excluded (never falling back to master.min_price)
    assert.equal(trustedRes.count, 1);
    const matchedThinkPad = trustedRes.matches[0]!;
    assert.equal(matchedThinkPad.slug, 'thinkpad-x1-carbon-gen12');
    assert.equal(matchedThinkPad.lowestVerifiedPriceVnd, 11_900_000);
    assert.equal(
      matchedThinkPad.bestOffer?.merchantName,
      'Lenovo Official Store'
    );
    // Crucial: the 11.9M Official Store offer sits AT the 11.9M median (not below it and not the 10M floor),
    // so it must NOT inherit the 10M untrusted seller's all-time-low verdict or savings!
    assert.equal(matchedThinkPad.dealVerdict, 'none');
    assert.equal(matchedThinkPad.savingsVsMedianPct, null);
    assert.equal(matchedThinkPad.savingsVsMedianVnd, null);

    // Even with trustedMerchantsOnly=false, sold-out products with rejected offers must never match via master.min_price
    const soldOutOnlyRes = await matchShoppingIntent(
      {
        criteria: {
          categorySlug: 'laptops',
          minPriceVnd: null,
          maxPriceVnd: 22_000_000,
          minRamGb: 32,
          minStorageGb: null,
          brands: [],
          trustedMerchantsOnly: false,
          genuineDealsOnly: false,
          minStars5: null,
          keywords: ['t14s'],
        },
        locale: 'en',
      },
      edgeDeps
    );
    assert.equal(soldOutOnlyRes.count, 0);

    // 3. Single-character digit keywords ('9') enforce whole-token boundaries so 'Pixel 9'
    // matches 'Google Pixel 9 128GB' without false-matching '90Hz' in 'Google Pixel 8 (90Hz OLED)'.
    const pixel9 = makeMasterProduct({
      id: 'mp-pixel-9',
      slug: 'google-pixel-9-128gb',
      name: 'Google Pixel 9 128GB',
      brand: 'Google',
      category_id: 'cat-smartphones',
      min_price: 16_990_000,
      max_price: 17_990_000,
      specifications: { ram_gb: 12, storage_gb: 128 },
      metadata: { category_slug: 'smartphones' },
    });
    const pixel8With90Hz = makeMasterProduct({
      id: 'mp-pixel-8-90hz',
      slug: 'google-pixel-8-128gb',
      name: 'Google Pixel 8 128GB (90Hz OLED)',
      brand: 'Google',
      category_id: 'cat-smartphones',
      min_price: 13_990_000,
      max_price: 14_990_000,
      specifications: { ram_gb: 8, storage_gb: 128 },
      metadata: { category_slug: 'smartphones' },
    });
    const smallCatalogCalls: Array<Record<string, unknown>> = [];
    const pixelOffers = new Map<string, MerchantOffer[]>([
      [
        'mp-pixel-9',
        [
          makeOffer({
            id: 'off-p9',
            master_product_id: 'mp-pixel-9',
            price_current: 16_990_000,
          }),
        ],
      ],
      [
        'mp-pixel-8-90hz',
        [
          makeOffer({
            id: 'off-p8',
            master_product_id: 'mp-pixel-8-90hz',
            price_current: 13_990_000,
          }),
        ],
      ],
    ]);

    const pixelRes = await matchShoppingIntent(
      {
        criteria: parseShoppingIntent(
          'Điện thoại Google Pixel 9 dưới 20 triệu',
          'vi'
        ).criteria,
        locale: 'vi',
      },
      {
        nowMs: FIXED_TEST_NOW_MS,
        getMasterProducts: async (params) => {
          smallCatalogCalls.push({ ...(params ?? {}) });
          return [pixel8With90Hz, pixel9];
        },
        getMasterProductOffersBatch: async () => pixelOffers,
        getItemLinksForMasters: async () => new Map(),
        getCategorySlugById: async () => new Map(),
      }
    );

    assert.equal(
      smallCatalogCalls.length,
      1,
      'Non-saturated (<500) category snapshot must satisfy keyword matching in-memory with 1 coarse read'
    );
    assert.equal(pixelRes.count, 1);
    assert.equal(pixelRes.matches[0]?.slug, 'google-pixel-9-128gb');
  });

  it('excludes merchant bait_price_warning offers, scans past >64 sold-out rows, rejects stale or unverified null observations, and resolves decimal TB title specs accurately', async () => {
    const decimalTbTitleLaptop = makeMasterProduct({
      id: 'mp-1p5tb',
      slug: 'asus-expertbook-16gb-1-5tb',
      name: 'ASUS ExpertBook 16GB 1.5TB',
      brand: 'ASUS',
      min_price: 20_990_000,
      max_price: 23_990_000,
      specifications: {},
      metadata: { category_slug: 'laptops' },
    });

    const manySoldOutBeforeInStock = makeMasterProduct({
      id: 'mp-many-sold-out',
      slug: 'dell-inspiron-many-sold-out',
      name: 'Dell Inspiron 14 Plus 32GB 1TB',
      brand: 'Dell',
      min_price: 15_000_000,
      max_price: 22_000_000,
      specifications: { ram_gb: 32, storage_gb: 1024 },
      metadata: { category_slug: 'laptops' },
    });

    const staleOnlyProduct = makeMasterProduct({
      id: 'mp-stale-offer',
      slug: 'acer-swift-stale',
      name: 'Acer Swift Go 14 32GB 1TB',
      brand: 'Acer',
      min_price: 18_500_000,
      max_price: 19_500_000,
      updated_at: '2026-12-16T11:55:00.000Z',
      specifications: { ram_gb: 32, storage_gb: 1024 },
      metadata: { category_slug: 'laptops' },
    });

    const nullObservationProduct = makeMasterProduct({
      id: 'mp-null-obs',
      slug: 'msi-prestige-null-obs',
      name: 'MSI Prestige 14 32GB 1TB',
      brand: 'MSI',
      min_price: 19_000_000,
      max_price: 20_000_000,
      updated_at: '2026-12-16T11:59:00.000Z',
      specifications: { ram_gb: 32, storage_gb: 1024 },
      metadata: { category_slug: 'laptops' },
    });

    const soldOut70Offers: MerchantOffer[] = Array.from(
      { length: 70 },
      (_, idx) =>
        makeOffer({
          id: `off-soldout-${idx}`,
          master_product_id: 'mp-many-sold-out',
          platform: 'shopee',
          price_current: 15_000_000 + idx * 10_000,
          availability: 'out_of_stock',
          observed_at: '2026-12-16T08:00:00.000Z',
        })
    );

    const round3Offers = new Map<string, MerchantOffer[]>([
      [
        'mp-1p5tb',
        [
          // Bait-price offer on an otherwise official/low-risk merchant must be excluded completely
          makeOffer({
            id: 'off-bait-accessory',
            master_product_id: 'mp-1p5tb',
            platform: 'shopee',
            price_current: 4_990_000,
            price_original: 5_500_000,
            observed_at: '2026-12-16T10:00:00.000Z',
            merchant: {
              id: 'm-bait-official',
              name: 'Official Store Bait Variant',
              platform: 'shopee',
              is_official: true,
              bait_price_warning: true,
              risk_score: 4,
              dosafe_risk_score: 2,
              dosafe_risk_known: true,
              review_risk_score: 4,
              trust_score: 96,
            },
          }),
          makeOffer({
            id: 'off-real-21m9',
            master_product_id: 'mp-1p5tb',
            platform: 'tiki',
            price_current: 21_990_000,
            price_original: 22_490_000,
            observed_at: '2026-12-16T09:00:00.000Z',
          }),
          makeOffer({
            id: 'off-real-22m1',
            master_product_id: 'mp-1p5tb',
            platform: 'cellphones',
            price_current: 22_100_000,
            price_original: 22_490_000,
            observed_at: '2026-12-16T08:30:00.000Z',
          }),
        ],
      ],
      [
        'mp-many-sold-out',
        [
          ...soldOut70Offers,
          makeOffer({
            id: 'off-instock-71',
            master_product_id: 'mp-many-sold-out',
            platform: 'tiki',
            price_current: 21_000_000,
            price_original: 23_500_000,
            availability: 'in_stock',
            observed_at: '2026-12-16T10:30:00.000Z',
          }),
        ],
      ],
      [
        'mp-stale-offer',
        [
          makeOffer({
            id: 'off-stale-nov',
            master_product_id: 'mp-stale-offer',
            platform: 'shopee',
            price_current: 18_500_000,
            availability: 'in_stock',
            observed_at: '2026-11-01T00:00:00.000Z',
          }),
        ],
      ],
      [
        'mp-null-obs',
        [
          makeOffer({
            id: 'off-null-obs',
            master_product_id: 'mp-null-obs',
            platform: 'shopee',
            price_current: 19_000_000,
            availability: 'in_stock',
            observed_at: null,
          }),
          makeOffer({
            id: 'off-null-avail',
            master_product_id: 'mp-null-obs',
            platform: 'tiki',
            price_current: 19_200_000,
            availability: null,
            observed_at: '2026-12-16T11:00:00.000Z',
          }),
        ],
      ],
    ]);

    const round3Deps = {
      nowMs: FIXED_TEST_NOW_MS,
      getMasterProducts: async () => [
        decimalTbTitleLaptop,
        manySoldOutBeforeInStock,
        staleOnlyProduct,
        nullObservationProduct,
      ],
      getMasterProductOffersBatch: async () => round3Offers,
      getItemLinksForMasters: async () => new Map(),
      getCategorySlugById: async () => new Map([['cat-laptops', 'laptops']]),
    };

    // 1.5TB title-only laptop matches minStorageGb: 1536 and excludes the 4.99M bait_price_warning offer
    const match1536 = await matchShoppingIntent(
      {
        criteria: {
          categorySlug: 'laptops',
          minPriceVnd: null,
          maxPriceVnd: 25_000_000,
          minRamGb: 16,
          minStorageGb: 1536,
          brands: ['ASUS'],
          trustedMerchantsOnly: true,
          genuineDealsOnly: false,
          minStars5: null,
          keywords: [],
        },
        locale: 'en',
      },
      round3Deps
    );
    assert.equal(match1536.count, 1);
    assert.equal(match1536.matches[0]?.slug, 'asus-expertbook-16gb-1-5tb');
    assert.equal(match1536.matches[0]?.storageGb, 1536);
    assert.equal(match1536.matches[0]?.lowestVerifiedPriceVnd, 21_990_000);
    assert.equal(match1536.matches[0]?.bestOffer?.baitPriceWarning, false);
    assert.equal(match1536.freshness, '2026-12-16T09:00:00.000Z');

    // Requesting 2TB (2048GB) must NOT match "1.5TB" via a partial trailing "5TB" match
    const match2048 = await matchShoppingIntent(
      {
        criteria: {
          categorySlug: 'laptops',
          minPriceVnd: null,
          maxPriceVnd: 25_000_000,
          minRamGb: 16,
          minStorageGb: 2048,
          brands: ['ASUS'],
          trustedMerchantsOnly: false,
          genuineDealsOnly: false,
          minStars5: null,
          keywords: [],
        },
        locale: 'en',
      },
      round3Deps
    );
    assert.equal(match2048.count, 0);
    assert.equal(match2048.freshness, 'unknown');

    // Product with 70 sold-out offers before an in-stock offer at index 70 matches at 21M,
    // while stale (>14d) and null-observed/null-availability products are rejected (never falling back to master.updated_at).
    const match32Gb = await matchShoppingIntent(
      {
        criteria: {
          categorySlug: 'laptops',
          minPriceVnd: null,
          maxPriceVnd: 25_000_000,
          minRamGb: 32,
          minStorageGb: 1024,
          brands: [],
          trustedMerchantsOnly: false,
          genuineDealsOnly: false,
          minStars5: null,
          keywords: [],
        },
        locale: 'en',
      },
      round3Deps
    );
    assert.equal(match32Gb.count, 1);
    assert.equal(match32Gb.matches[0]?.slug, 'dell-inspiron-many-sold-out');
    assert.equal(match32Gb.matches[0]?.lowestVerifiedPriceVnd, 21_000_000);
    assert.equal(match32Gb.freshness, '2026-12-16T10:30:00.000Z');
  });
});

describe('API route guardrails for intent-parse and intent-match (DOS/Rate#4166)', () => {
  it('handles OPTIONS, valid POST, 400 validation errors, 413 oversize payloads, and 429 rate limits on intent-parse', async () => {
    const optRes = await intentParseOptions();
    assert.equal(optRes.status, 204);
    assert.match(
      optRes.headers.get('Access-Control-Allow-Methods') ?? '',
      /POST/
    );

    const okReq = new NextRequest(
      'https://rate.vn/api/v1/rate/watchlist/intent-parse',
      {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-forwarded-for': '203.0.113.10',
        },
        body: JSON.stringify({
          query:
            'Find laptop under 25M, 32GB RAM, trusted merchant, genuine deal',
          locale: 'en',
        }),
      }
    );
    const okRes = await intentParsePost(okReq);
    assert.equal(okRes.status, 200);
    assert.equal(okRes.headers.get('Cache-Control'), 'no-store');
    assert.ok(okRes.headers.get('RateLimit-Limit'));
    const okBody = (await okRes.json()) as {
      ok: boolean;
      data: { criteria: { maxPriceVnd: number; minRamGb: number } };
    };
    assert.equal(okBody.ok, true);
    assert.equal(okBody.data.criteria.maxPriceVnd, 25_000_000);
    assert.equal(okBody.data.criteria.minRamGb, 32);

    const badReq = new NextRequest(
      'https://rate.vn/api/v1/rate/watchlist/intent-parse',
      {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-forwarded-for': '203.0.113.11',
        },
        body: JSON.stringify({ query: '' }),
      }
    );
    const badRes = await intentParsePost(badReq);
    assert.equal(badRes.status, 400);
    assert.equal(badRes.headers.get('Cache-Control'), 'no-store');

    const hugeReq = new NextRequest(
      'https://rate.vn/api/v1/rate/watchlist/intent-parse',
      {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-forwarded-for': '203.0.113.12',
        },
        body: JSON.stringify({ query: 'a'.repeat(12_000) }),
      }
    );
    const hugeRes = await intentParsePost(hugeReq);
    assert.equal(hugeRes.status, 413);
    assert.equal(hugeRes.headers.get('Cache-Control'), 'no-store');

    let lastStatus = 200;
    for (let i = 0; i < 62; i += 1) {
      const rlReq = new NextRequest(
        'https://rate.vn/api/v1/rate/watchlist/intent-parse',
        {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            'x-forwarded-for': '203.0.113.99',
          },
          body: JSON.stringify({ query: 'laptop 16GB' }),
        }
      );
      const rlRes = await intentParsePost(rlReq);
      lastStatus = rlRes.status;
      if (lastStatus === 429) {
        assert.equal(rlRes.headers.get('Cache-Control'), 'no-store');
        assert.ok(rlRes.headers.get('Retry-After'));
        break;
      }
    }
    assert.equal(lastStatus, 429);
  });

  it('enforces Cache-Control: no-store and X-Rate-Data-Freshness on intent-match error and rate-limit paths', async () => {
    const optRes = await intentMatchOptions();
    assert.equal(optRes.status, 204);

    const invalidReq = new NextRequest(
      'https://rate.vn/api/v1/rate/watchlist/intent-match',
      {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-forwarded-for': '198.51.100.21',
        },
        body: JSON.stringify({
          criteria: {
            categorySlug: 'smartphones',
            minStars5: 9,
          },
        }),
      }
    );
    const invalidRes = await intentMatchPost(invalidReq);
    assert.equal(invalidRes.status, 400);
    assert.equal(invalidRes.headers.get('Cache-Control'), 'no-store');
    assert.equal(invalidRes.headers.get(DATA_FRESHNESS_HEADER), 'unknown');

    const oversizeReq = new NextRequest(
      'https://rate.vn/api/v1/rate/watchlist/intent-match',
      {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-forwarded-for': '198.51.100.22',
        },
        body: JSON.stringify({ padding: 'x'.repeat(20_000) }),
      }
    );
    const oversizeRes = await intentMatchPost(oversizeReq);
    assert.equal(oversizeRes.status, 413);
    assert.equal(oversizeRes.headers.get('Cache-Control'), 'no-store');
    assert.equal(oversizeRes.headers.get(DATA_FRESHNESS_HEADER), 'unknown');
  });

  it('blocks cross-site Origins with 403 ORIGIN_NOT_ALLOWED (no wildcard CORS), reflects allowed first-party Origins, rejects foreign currencies with 400, and enforces shared multi-instance deployment quotas', async () => {
    // 1. Foreign-currency POST on intent-parse returns 400 with Cache-Control: no-store
    const czkReq = new NextRequest(
      'https://rate.vn/api/v1/rate/watchlist/intent-parse',
      {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          origin: 'https://rate.vn',
          'x-forwarded-for': '198.51.100.41',
        },
        body: JSON.stringify({
          query: 'notebook pod 30 000 Kč',
          locale: 'cs',
        }),
      }
    );
    const czkRes = await intentParsePost(czkReq);
    assert.equal(czkRes.status, 400);
    assert.equal(czkRes.headers.get('Cache-Control'), 'no-store');
    assert.equal(
      czkRes.headers.get('Access-Control-Allow-Origin'),
      'https://rate.vn'
    );
    assert.equal(czkRes.headers.get('Vary'), 'Origin');

    // 2. Cross-site Origin is rejected with 403 ORIGIN_NOT_ALLOWED on OPTIONS & POST across both endpoints
    const evilParseOpt = await intentParseOptions(
      new NextRequest('https://rate.vn/api/v1/rate/watchlist/intent-parse', {
        method: 'OPTIONS',
        headers: { origin: 'https://evil.example' },
      })
    );
    assert.equal(evilParseOpt.status, 403);
    assert.equal(evilParseOpt.headers.get('Cache-Control'), 'no-store');
    assert.equal(evilParseOpt.headers.get('Access-Control-Allow-Origin'), null);

    const evilParsePost = await intentParsePost(
      new NextRequest('https://rate.vn/api/v1/rate/watchlist/intent-parse', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          origin: 'https://evil.example',
          'x-forwarded-for': '198.51.100.42',
        },
        body: JSON.stringify({ query: 'laptop under 25M', locale: 'en' }),
      })
    );
    assert.equal(evilParsePost.status, 403);
    assert.equal(evilParsePost.headers.get('Cache-Control'), 'no-store');
    assert.equal(
      evilParsePost.headers.get('Access-Control-Allow-Origin'),
      null
    );
    const evilParseBody = (await evilParsePost.json()) as {
      ok: boolean;
      code: string;
    };
    assert.equal(evilParseBody.ok, false);
    assert.equal(evilParseBody.code, 'ORIGIN_NOT_ALLOWED');

    const evilMatchOpt = await intentMatchOptions(
      new NextRequest('https://rate.vn/api/v1/rate/watchlist/intent-match', {
        method: 'OPTIONS',
        headers: { origin: 'https://evil.example' },
      })
    );
    assert.equal(evilMatchOpt.status, 403);
    assert.equal(evilMatchOpt.headers.get('Cache-Control'), 'no-store');
    assert.equal(evilMatchOpt.headers.get(DATA_FRESHNESS_HEADER), 'unknown');
    assert.equal(evilMatchOpt.headers.get('Access-Control-Allow-Origin'), null);

    const evilMatchPost = await intentMatchPost(
      new NextRequest('https://rate.vn/api/v1/rate/watchlist/intent-match', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          origin: 'https://evil.example',
          'x-forwarded-for': '198.51.100.43',
        },
        body: JSON.stringify({
          criteria: { categorySlug: 'laptops', maxPriceVnd: 25_000_000 },
        }),
      })
    );
    assert.equal(evilMatchPost.status, 403);
    assert.equal(evilMatchPost.headers.get('Cache-Control'), 'no-store');
    assert.equal(evilMatchPost.headers.get(DATA_FRESHNESS_HEADER), 'unknown');
    assert.equal(
      evilMatchPost.headers.get('Access-Control-Allow-Origin'),
      null
    );

    // Allowed first-party Origin reflects exact origin, never wildcard "*"
    const allowedOriginCheck = resolveShoppingIntentOriginHeaders(
      new Request('https://api.rate.vn/api/v1/rate/watchlist/intent-match', {
        method: 'POST',
        headers: { origin: 'https://www.rate.vn' },
      })
    );
    assert.equal(allowedOriginCheck.originAllowed, true);
    assert.equal(
      allowedOriginCheck.headers['Access-Control-Allow-Origin'],
      'https://www.rate.vn'
    );

    // 3. Multi-instance shared Runtime Cache quota enforcement across two separate instance limiters
    const sharedMap = new Map<string, unknown>();
    const sharedStore: IntentQuotaCacheStore = {
      async get(key) {
        return sharedMap.get(key) ?? null;
      },
      async set(key, value) {
        sharedMap.set(key, value);
      },
    };
    const makeInstanceLimiters = () => ({
      clientLimiter: new BoundedSlidingWindowRateLimiter({
        windowMs: 60_000,
        maxRequests: INTENT_MATCH_CLIENT_LIMIT_PER_MIN,
        maxBuckets: 500,
      }),
      deploymentLimiter: new BoundedSlidingWindowRateLimiter({
        windowMs: 60_000,
        maxRequests: INTENT_MATCH_DEPLOYMENT_LIMIT_PER_MIN,
        maxBuckets: 4,
      }),
    });
    const instanceA = makeInstanceLimiters();
    const instanceB = makeInstanceLimiters();
    const window1NowMs = FIXED_TEST_NOW_MS + 10_000;

    for (let i = 0; i < INTENT_MATCH_CLIENT_LIMIT_PER_MIN; i += 1) {
      const inst = i % 2 === 0 ? instanceA : instanceB;
      const check = await checkIntentMatchDeploymentQuota('198.51.100.77', {
        nowMs: window1NowMs,
        sharedStore,
        ...inst,
      });
      assert.equal(
        check.allowed,
        true,
        `Expected request #${i + 1} within per-client limit to succeed`
      );
    }
    const overClientQuota = await checkIntentMatchDeploymentQuota(
      '198.51.100.77',
      {
        nowMs: window1NowMs,
        sharedStore,
        ...instanceA,
      }
    );
    assert.equal(
      overClientQuota.allowed,
      false,
      '21st request from same client across two warm instances must be blocked by shared Runtime Cache quota'
    );
    assert.equal(overClientQuota.scope, 'client');

    // Next 60s window: distribute 240 requests across 40 distinct client IPs (6 each < 20/min) across two instances
    const window2NowMs = window1NowMs + 60_000;
    for (let i = 0; i < INTENT_MATCH_DEPLOYMENT_LIMIT_PER_MIN; i += 1) {
      const inst = i % 2 === 0 ? instanceA : instanceB;
      const distinctIp = `203.0.113.${(i % 40) + 1}`;
      const check = await checkIntentMatchDeploymentQuota(distinctIp, {
        nowMs: window2NowMs,
        sharedStore,
        ...inst,
      });
      assert.equal(check.allowed, true);
    }
    const overDeploymentQuota = await checkIntentMatchDeploymentQuota(
      '203.0.113.250',
      {
        nowMs: window2NowMs,
        sharedStore,
        ...instanceB,
      }
    );
    assert.equal(
      overDeploymentQuota.allowed,
      false,
      '241st request across distributed IPs must be blocked by deployment-wide shared Runtime Cache budget'
    );
    assert.equal(overDeploymentQuota.scope, 'deployment');

    // 4. Concurrent Promise.all burst against an async yielding get/set sharedStore never loses increments
    const raceMap = new Map<string, unknown>();
    const asyncYieldingStore: IntentQuotaCacheStore = {
      async get(key) {
        await Promise.resolve();
        return raceMap.get(key) ?? null;
      },
      async set(key, value) {
        await Promise.resolve();
        raceMap.set(key, value);
      },
    };
    const raceInstanceA = makeInstanceLimiters();
    const raceInstanceB = makeInstanceLimiters();
    const window3NowMs = window2NowMs + 60_000;
    const concurrentChecks = await Promise.all(
      Array.from({ length: 25 }, (_, idx) =>
        checkIntentMatchDeploymentQuota('198.51.100.88', {
          nowMs: window3NowMs,
          sharedStore: asyncYieldingStore,
          ...(idx % 2 === 0 ? raceInstanceA : raceInstanceB),
        })
      )
    );
    const allowedCount = concurrentChecks.filter((c) => c.allowed).length;
    const blockedCount = concurrentChecks.filter((c) => !c.allowed).length;
    assert.equal(
      allowedCount,
      INTENT_MATCH_CLIENT_LIMIT_PER_MIN,
      'Concurrent burst across shared async store must allow at most 20 requests'
    );
    assert.equal(blockedCount, 5);

    // 5. Failing configured sharedStore fails closed with quotaStoreUnavailable=true (never falling back to 240/min per worker)
    const failingStore: IntentQuotaCacheStore = {
      async get() {
        throw new Error('Runtime cache timeout');
      },
      async set() {
        throw new Error('Runtime cache timeout');
      },
    };
    const failedStoreCheck = await checkIntentMatchDeploymentQuota(
      '198.51.100.89',
      {
        nowMs: window3NowMs,
        sharedStore: failingStore,
        ...makeInstanceLimiters(),
      }
    );
    assert.equal(failedStoreCheck.allowed, false);
    assert.equal(failedStoreCheck.quotaStoreUnavailable, true);

    // 6. HTTP 429 on intent-match preserves Access-Control-Expose-Headers (including X-Rate-Data-Freshness and RateLimit-Policy).
    // Run before section 7 saturates the module-level degraded deployment limiter so the 429 is triggered by the per-client 20/min budget.
    let match429Res: Response | null = null;
    let attemptsBefore429 = 0;
    for (let i = 0; i < INTENT_MATCH_CLIENT_LIMIT_PER_MIN + 2; i += 1) {
      const res = await intentMatchPost(
        new NextRequest('https://rate.vn/api/v1/rate/watchlist/intent-match', {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            origin: 'https://rate.vn',
            'x-forwarded-for': '198.51.100.199',
          },
          body: JSON.stringify({
            criteria: { categorySlug: 'smartphones', minStars5: 9 },
          }),
        })
      );
      if (res.status === 429) {
        match429Res = res;
        break;
      }
      attemptsBefore429 += 1;
    }
    assert.ok(match429Res, 'Expected intent-match to return 429 after 20/min');
    assert.equal(
      attemptsBefore429,
      INTENT_MATCH_CLIENT_LIMIT_PER_MIN,
      'Expected exactly 20 requests before per-client 429 on intent-match'
    );
    assert.equal(match429Res.headers.get('Cache-Control'), 'no-store');
    assert.equal(match429Res.headers.get(DATA_FRESHNESS_HEADER), 'unknown');
    assert.equal(
      match429Res.headers.get('Access-Control-Allow-Origin'),
      'https://rate.vn'
    );
    const exposedOn429 =
      match429Res.headers.get('Access-Control-Expose-Headers') ?? '';
    assert.ok(exposedOn429.includes('X-Rate-Data-Freshness'));
    assert.ok(exposedOn429.includes('RateLimit-Policy'));
    assert.ok(exposedOn429.includes('Retry-After'));

    // 7. Unconfigured sharedStore (null) enforces the degraded 60/min single-instance budget across distinct IPs.
    // Advance past the active real-clock window used by intentMatchPost above so the module-level degraded limiter starts fresh.
    const degradedClientLimiter = new BoundedSlidingWindowRateLimiter({
      windowMs: 60_000,
      maxRequests: INTENT_MATCH_CLIENT_LIMIT_PER_MIN,
      maxBuckets: 500,
    });
    const window4NowMs =
      Math.floor((Math.max(FIXED_TEST_NOW_MS, Date.now()) + 180_000) / 60_000) *
        60_000 +
      10_000;
    for (let i = 0; i < INTENT_MATCH_DEGRADED_INSTANCE_LIMIT_PER_MIN; i += 1) {
      const check = await checkIntentMatchDeploymentQuota(
        `192.0.2.${(i % 50) + 1}`,
        {
          nowMs: window4NowMs,
          sharedStore: null,
          clientLimiter: degradedClientLimiter,
        }
      );
      assert.equal(check.allowed, true);
    }
    const overDegradedCap = await checkIntentMatchDeploymentQuota(
      '192.0.2.200',
      {
        nowMs: window4NowMs,
        sharedStore: null,
        clientLimiter: degradedClientLimiter,
      }
    );
    assert.equal(overDegradedCap.allowed, false);
    assert.equal(overDegradedCap.scope, 'deployment');

    // 8. Local client limiter denial sets scope: 'client'
    const localOnlyClientLimiter = new BoundedSlidingWindowRateLimiter({
      windowMs: 60_000,
      maxRequests: 1,
      maxBuckets: 4,
    });
    const localWindowNowMs = window4NowMs + 60_000;
    const firstLocal = await checkIntentMatchDeploymentQuota('192.0.2.250', {
      nowMs: localWindowNowMs,
      sharedStore: null,
      clientLimiter: localOnlyClientLimiter,
      deploymentLimiter: new BoundedSlidingWindowRateLimiter({
        windowMs: 60_000,
        maxRequests: 10,
        maxBuckets: 4,
      }),
    });
    assert.equal(firstLocal.allowed, true);
    const secondLocal = await checkIntentMatchDeploymentQuota('192.0.2.250', {
      nowMs: localWindowNowMs,
      sharedStore: null,
      clientLimiter: localOnlyClientLimiter,
      deploymentLimiter: new BoundedSlidingWindowRateLimiter({
        windowMs: 60_000,
        maxRequests: 10,
        maxBuckets: 4,
      }),
    });
    assert.equal(secondLocal.allowed, false);
    assert.equal(secondLocal.scope, 'client');
  });

  it('maintains OpenAPI schema parity with runtime 1B VND cap, active-filter anyOf requirement, baitPriceWarning, and 503 response', () => {
    const spec = buildRateOpenApiSpec('https://rate.vn') as unknown as {
      components: {
        schemas: Record<
          string,
          {
            properties?: Record<string, { maximum?: number; type?: unknown }>;
            anyOf?: unknown[];
          }
        >;
      };
      paths: Record<
        string,
        {
          post?: {
            operationId?: string;
            responses?: Record<
              string,
              {
                description?: string;
                headers?: Record<
                  string,
                  { schema?: { example?: string | number } }
                >;
              }
            >;
          };
          delete?: {
            operationId?: string;
            responses?: Record<
              string,
              {
                description?: string;
                headers?: Record<
                  string,
                  { schema?: { example?: string | number } }
                >;
              }
            >;
          };
        }
      >;
    };

    const criteriaSchema = spec.components.schemas.ShoppingIntentCriteria!;
    const inputSchema = spec.components.schemas.ShoppingIntentCriteriaInput!;
    const offerSchema = spec.components.schemas.ShoppingIntentBestOffer!;
    const itemSchema = spec.components.schemas.ShoppingIntentMatchItem!;

    assert.equal(
      criteriaSchema.properties?.minPriceVnd?.maximum,
      1_000_000_000
    );
    assert.equal(
      criteriaSchema.properties?.maxPriceVnd?.maximum,
      1_000_000_000
    );
    assert.equal(inputSchema.properties?.minPriceVnd?.maximum, 1_000_000_000);
    assert.equal(inputSchema.properties?.maxPriceVnd?.maximum, 1_000_000_000);
    assert.equal(offerSchema.properties?.priceVnd?.maximum, 1_000_000_000);
    assert.equal(
      itemSchema.properties?.lowestVerifiedPriceVnd?.maximum,
      1_000_000_000
    );
    assert.equal(Array.isArray(inputSchema.anyOf), true);
    assert.equal(inputSchema.anyOf?.length, 10);
    assert.ok(offerSchema.properties?.baitPriceWarning);

    const matchResponses =
      spec.paths['/api/v1/rate/watchlist/intent-match']?.post?.responses ?? {};
    assert.ok(matchResponses['503']);

    const checkOp = spec.paths['/api/v1/rate/watchlist/intent-check']?.post;
    assert.ok(
      checkOp,
      'OpenAPI spec must document /api/v1/rate/watchlist/intent-check'
    );
    assert.equal(checkOp.operationId, 'checkWatchlistShoppingIntents');
    const checkResponses = checkOp.responses ?? {};
    assert.ok(checkResponses['200']);
    assert.ok(checkResponses['400']);
    assert.ok(checkResponses['403']);
    assert.ok(checkResponses['413']);
    assert.ok(checkResponses['429']);
    assert.ok(checkResponses['503']);
    assert.ok(spec.components.schemas.ShoppingIntentCheckItemInput);
    assert.ok(spec.components.schemas.ShoppingIntentCheckResultItem);

    const expected429Parity: Array<{
      path: string;
      method: 'post' | 'delete';
      limit: number;
      policy: string;
    }> = [
      {
        path: '/api/v1/rate/watchlist/intent-parse',
        method: 'post',
        limit: 60,
        policy: '60;w=60',
      },
      {
        path: '/api/v1/rate/watchlist/intent-match',
        method: 'post',
        limit: 20,
        policy: '20;w=60',
      },
      {
        path: '/api/v1/rate/watchlist/intent-check',
        method: 'post',
        limit: 20,
        policy: '20;w=60',
      },
      {
        path: '/api/v1/rate/extension/observation',
        method: 'post',
        limit: 60,
        policy: '60;w=60',
      },
      {
        path: '/api/v1/rate/extension/submitter',
        method: 'post',
        limit: 10,
        policy: '10;w=60',
      },
      {
        path: '/api/v1/rate/extension/submitter',
        method: 'delete',
        limit: 10,
        policy: '10;w=60',
      },
    ];

    for (const entry of expected429Parity) {
      const resp429 =
        spec.paths[entry.path]?.[entry.method]?.responses?.['429'];
      assert.ok(
        resp429,
        `OpenAPI 429 response missing for ${entry.method.toUpperCase()} ${entry.path}`
      );
      assert.equal(
        resp429.headers?.['RateLimit-Limit']?.schema?.example,
        entry.limit,
        `RateLimit-Limit mismatch for ${entry.method.toUpperCase()} ${entry.path}`
      );
      assert.equal(
        resp429.headers?.['RateLimit-Policy']?.schema?.example,
        entry.policy,
        `RateLimit-Policy mismatch for ${entry.method.toUpperCase()} ${entry.path}`
      );
      assert.equal(
        resp429.headers?.['Retry-After']?.schema?.example,
        60,
        `Retry-After mismatch for ${entry.method.toUpperCase()} ${entry.path}`
      );
      assert.equal(
        resp429.headers?.['Cache-Control']?.schema?.example,
        'no-store',
        `Cache-Control mismatch for ${entry.method.toUpperCase()} ${entry.path}`
      );
    }

    const check429Description = checkResponses['429']?.description ?? '';
    assert.match(check429Description, /20;w=60/);
    assert.match(check429Description, /60;w=60/);
  });
});

describe('Shopping Intent localStorage store and SSR UI panel (DOS/Rate#4166)', () => {
  it('saves, deduplicates, sanitizes, and removes Shopping Intents safely in localStorage', () => {
    const originalWindow = globalThis.window;
    const storageBacking = new Map<string, string>();
    const mockWindow = {
      localStorage: {
        getItem(key: string) {
          return storageBacking.get(key) ?? null;
        },
        setItem(key: string, val: string) {
          storageBacking.set(key, val);
        },
        removeItem(key: string) {
          storageBacking.delete(key);
        },
      },
      addEventListener() {},
      removeEventListener() {},
      dispatchEvent() {
        return true;
      },
    };

    try {
      (globalThis as unknown as { window: typeof mockWindow }).window =
        mockWindow;

      assert.deepEqual(getSavedShoppingIntents(), []);

      const criteria = parseShoppingIntent(
        'Tìm laptop dưới 25 triệu, RAM 32GB, gian hàng uy tín',
        'vi'
      ).criteria;
      assert.equal(hasActiveShoppingIntentCriteria(criteria), true);

      const afterFirst = saveShoppingIntent({
        query: 'Tìm laptop dưới 25 triệu, RAM 32GB, gian hàng uy tín',
        criteria,
      });
      assert.equal(afterFirst.persisted, true);
      assert.equal(afterFirst.items.length, 1);
      assert.equal(afterFirst.items[0]?.syncState, 'local_only');

      // Duplicate save updates timestamp in-place rather than multiplying entries
      const afterDuplicate = saveShoppingIntent({
        query: 'Tìm laptop dưới 25 triệu, RAM 32GB, gian hàng uy tín',
        criteria,
      });
      assert.equal(afterDuplicate.persisted, true);
      assert.equal(afterDuplicate.items.length, 1);
      assert.equal(afterDuplicate.items[0]?.id, afterFirst.items[0]?.id);

      const secondCriteria = parseShoppingIntent(
        'Earbuds under 5M, genuine deal',
        'en'
      ).criteria;
      const afterSecond = saveShoppingIntent({
        query: 'Earbuds under 5M, genuine deal',
        criteria: secondCriteria,
      });
      assert.equal(afterSecond.persisted, true);
      assert.equal(afterSecond.items.length, 2);

      const afterRemove = removeShoppingIntent(afterFirst.items[0]!.id);
      assert.equal(afterRemove.persisted, true);
      assert.equal(afterRemove.items.length, 1);
      assert.equal(
        afterRemove.items[0]?.query,
        'Earbuds under 5M, genuine deal'
      );

      // Deeply nested or polluted storage payloads fail closed to []
      storageBacking.set(
        SHOPPING_INTENT_STORAGE_KEY,
        '['.repeat(40) + ']'.repeat(40)
      );
      assert.deepEqual(getSavedShoppingIntents(), []);

      // Private-browsing throwing localStorage never throws uncaught exceptions
      // and honestly reports persisted=false instead of claiming the intent was saved
      (globalThis as unknown as { window: unknown }).window = {
        get localStorage() {
          throw new Error('SecurityError: The operation is insecure.');
        },
      };
      assert.deepEqual(getSavedShoppingIntents(), []);
      const failedSave = saveShoppingIntent({
        query: 'Laptop 16GB',
        criteria,
      });
      assert.equal(failedSave.persisted, false);
      assert.deepEqual(failedSave.items, []);
      const failedRemove = removeShoppingIntent('intent-nonexistent');
      assert.equal(failedRemove.persisted, false);
      assert.deepEqual(failedRemove.items, []);
      assert.equal(
        sanitizeShoppingIntentCriteriaClient({
          categorySlug: 'laptops',
          minPriceVnd: 30_000_000,
          maxPriceVnd: 20_000_000,
          minStars5: 4.5,
        })?.minPriceVnd,
        20_000_000
      );
    } finally {
      (globalThis as unknown as { window: typeof originalWindow }).window =
        originalWindow;
    }
  });

  it('renders ShoppingIntentPanel cleanly across vi, en, and cs with 5-star ratings and zero legacy classes or dashes', () => {
    const sampleCriteria = {
      categorySlug: 'laptops' as const,
      minPriceVnd: null,
      maxPriceVnd: 25_000_000,
      minRamGb: 32,
      minStorageGb: 512,
      brands: ['ASUS'],
      trustedMerchantsOnly: true,
      genuineDealsOnly: true,
      minStars5: 4.5,
      keywords: ['oled'],
    };

    const steppedUp = adjustShoppingIntentBudget(sampleCriteria, 5_000_000);
    assert.equal(steppedUp.maxPriceVnd, 30_000_000);

    const chipsVi = buildShoppingIntentSummary(sampleCriteria, 'vi');
    const withoutRam = removeChipFromShoppingIntentCriteria(
      sampleCriteria,
      chipsVi.find((c) => c.kind === 'ram')!
    );
    assert.equal(withoutRam.minRamGb, null);

    const sampleSaved: SavedShoppingIntent[] = [
      {
        id: 'intent-sample-1',
        query: 'Tìm laptop dưới 25 triệu, RAM ít nhất 32GB',
        criteria: sampleCriteria,
        createdAt: '2026-12-16T05:00:00.000Z',
        updatedAt: '2026-12-16T05:00:00.000Z',
        syncState: 'local_only',
      },
    ];

    for (const locale of ['vi', 'en'] as const) {
      const chips = buildShoppingIntentSummary(sampleCriteria, locale);
      const matchPayload: ShoppingIntentMatchPayload = {
        locale,
        criteria: sampleCriteria,
        summaryChips: chips,
        totalCandidatesScanned: 18,
        count: 1,
        freshness: '2026-12-16T04:15:00.000Z',
        matches: [
          {
            masterProductId: 'mp-zenbook',
            slug: 'asus-zenbook-14-oled-32gb',
            name: 'ASUS Zenbook 14 OLED 32GB 1TB',
            displayName: 'ASUS Zenbook 14 OLED 32GB 1TB',
            brand: 'ASUS',
            categorySlug: 'laptops',
            productHref: '/laptops/asus-zenbook-14-oled?size=32gb-1tb',
            imageUrl: null,
            currency: 'VND',
            lowestVerifiedPriceVnd: 21_990_000,
            maxPriceVnd: 25_990_000,
            ramGb: 32,
            storageGb: 1024,
            ratingStars5: 4.8,
            buyerStars5: 4.8,
            reviewCount: 54,
            expertStars5: 4.5,
            merchantCount: 4,
            platformCount: 3,
            bestOffer: {
              id: 'off-z1',
              platform: 'tiki',
              merchantName: 'Tiki Trading',
              priceVnd: 21_990_000,
              originalPriceVnd: 24_990_000,
              isOfficialMall: true,
              isTrustedMerchant: true,
              verifiedSafe: true,
              trustScore: 96,
              url: 'https://tiki.vn/asus-zenbook-14-p123.html',
            },
            dealVerdict: 'all_time_low',
            savingsVsMedianPct: 12.0,
            savingsVsMedianVnd: 3_000_000,
            matchedTags: ['RAM 32GB', '1TB', 'Official Mall'],
            matchScore: 94,
            observedAt: '2026-12-16T04:15:00.000Z',
          },
        ],
      };

      const wsMessages = pickClientMessages(
        localeCatalogs[locale],
        'watchlist'
      );
      const html = renderToStaticMarkup(
        React.createElement(
          AppRouterContext.Provider,
          { value: mockRouter },
          React.createElement(
            IntlProvider,
            { locale, timeZone: 'Asia/Ho_Chi_Minh', messages: wsMessages },
            React.createElement(ShoppingIntentPanel, {
              locale,
              initialQuery: sampleSaved[0]!.query,
              initialSavedIntents: sampleSaved,
              initialCriteria: sampleCriteria,
              initialSummaryChips: chips,
              initialMatchResult: matchPayload,
              initialWatchedSlugs: [],
            })
          )
        )
      );

      assert.ok(html.includes('data-testid="watchlist-shopping-intent"'));
      assert.ok(
        html.includes('min-h-[540px]') &&
          html.includes('sm:min-h-[450px]') &&
          html.includes('lg:min-h-[410px]'),
        'ShoppingIntentPanel must reserve responsive height aligned with watchlist SSR facade'
      );
      // DOS/Rate#6988, #6995: single clean header row (no eyebrow pill, no subtitle paragraph, sr-only input label)
      const wlCatalog = localeCatalogs[locale].watchlist as Record<
        string,
        string
      >;
      const removedIntentCopy =
        locale === 'vi'
          ? {
              eyebrow: 'Theo dõi nhu cầu mua sắm · đối chiếu trực tiếp',
              subtitle:
                'Nhập mục tiêu mua sắm theo ngân sách, cấu hình, gian hàng uy tín và giá giảm thật để đối chiếu trực tiếp với danh mục 22 sàn.',
            }
          : {
              eyebrow: 'Shopping intent watch · Live catalog match',
              subtitle:
                'Describe your budget, hardware specs, merchant trust, and genuine-deal requirements to match live offers across 22 stores.',
            };
      assert.equal(
        'intentEyebrow' in wlCatalog,
        false,
        `${locale}: watchlist catalog must not reintroduce unused intentEyebrow key`
      );
      assert.equal(
        'intentSubtitle' in wlCatalog,
        false,
        `${locale}: watchlist catalog must not reintroduce unused intentSubtitle key`
      );
      assert.equal(
        html.includes('rate-eyebrow'),
        false,
        `${locale}: ShoppingIntentPanel must not render a redundant eyebrow pill`
      );
      assert.equal(
        html.includes(removedIntentCopy.eyebrow),
        false,
        `${locale}: ShoppingIntentPanel must not render removed intentEyebrow text`
      );
      assert.equal(
        html.includes(removedIntentCopy.subtitle),
        false,
        `${locale}: ShoppingIntentPanel must not render removed intentSubtitle text`
      );
      assert.ok(
        html.includes(wlCatalog.intentTitle!),
        `${locale}: ShoppingIntentPanel must keep the single intentTitle heading`
      );
      assert.match(
        html,
        /<label[^>]*for="[^"]*-goal-input"[^>]*class="sr-only"[^>]*>/,
        `${locale}: ShoppingIntentPanel goal input label must be sr-only and wired via htmlFor`
      );
      assert.ok(
        html.includes(wlCatalog.intentInputLabel!),
        `${locale}: ShoppingIntentPanel must preserve accessible sr-only label text`
      );
      assert.ok(html.includes('data-testid="shopping-intent-presets"'));
      assert.ok(html.includes('data-testid="shopping-intent-criteria-bar"'));
      assert.ok(html.includes('data-testid="shopping-intent-saved-list"'));
      assert.ok(html.includes('data-testid="shopping-intent-match-card"'));
      assert.ok(html.includes('data-testid="shopping-intent-pin-alert-btn"'));
      // When input query equals matchedQuery and matching is idle, Save intent button is enabled
      assert.ok(html.includes('data-testid="shopping-intent-save-btn"'));
      assert.doesNotMatch(
        html,
        /<button[^>]*disabled=""[^>]*data-testid="shopping-intent-save-btn"|<button[^>]*data-testid="shopping-intent-save-btn"[^>]*disabled=""/
      );

      // Current multi-store floor badge never claims historical all-time low without history series
      if (locale === 'vi') {
        assert.ok(html.includes('Đáy giá đa sàn · giảm thật'));
        assert.equal(html.toLowerCase().includes('lịch sử'), false);
      } else if (locale === 'en') {
        assert.ok(html.includes('Lowest across stores · genuine deal'));
        assert.equal(html.toLowerCase().includes('all-time low'), false);
      } else {
        assert.ok(
          html.includes('Nejnižší cena napříč obchody · skutečná sleva')
        );
        assert.equal(html.toLowerCase().includes('historick'), false);
      }
      // Outbound offer link inside <Button asChild> must preserve data-slot="button" (never overwritten by data-slot="link")
      assert.match(
        html,
        /<a[^>]*target="_blank"[^>]*data-slot="button"|<a[^>]*data-slot="button"[^>]*target="_blank"/
      );

      // Buyer stars appear before Expert stars; zero /10 ratings; zero em/en-dashes
      const buyerIdx = html.indexOf('class="rate-stars');
      const expertIdx = html.indexOf('class="rate-expert-stars');
      assert.ok(
        buyerIdx > 0 && expertIdx > buyerIdx,
        `${locale}: Buyer stars must render before Expert stars`
      );
      assert.doesNotMatch(html, /\b\d+(?:[.,]\d+)?\s*\/\s*10(?![\d/])/);
      assert.doesNotMatch(html, /[\u2013\u2014]/);
    }

    // Expert-only product (buyerStars5: null, expertStars5: 4.5) must render empty buyer stars
    // (never duplicating expertStars5 into buyer StarRating) and disable the pin button when already watched
    const expertOnlyPayload: ShoppingIntentMatchPayload = {
      locale: 'en',
      criteria: sampleCriteria,
      summaryChips: buildShoppingIntentSummary(sampleCriteria, 'en'),
      totalCandidatesScanned: 5,
      count: 1,
      freshness: '2026-12-16T04:15:00.000Z',
      matches: [
        {
          masterProductId: 'mp-expert-only',
          slug: 'expert-only-laptop',
          name: 'Expert Only Laptop 32GB',
          displayName: 'Expert Only Laptop 32GB',
          brand: 'ASUS',
          categorySlug: 'laptops',
          productHref: '/laptops/expert-only-laptop',
          imageUrl: null,
          currency: 'VND',
          lowestVerifiedPriceVnd: 21_990_000,
          maxPriceVnd: 23_990_000,
          ramGb: 32,
          storageGb: 512,
          ratingStars5: 4.5,
          buyerStars5: null,
          reviewCount: null,
          expertStars5: 4.5,
          merchantCount: 2,
          platformCount: 2,
          bestOffer: {
            id: 'off-e1',
            platform: 'tiki',
            merchantName: 'Tiki Trading',
            priceVnd: 21_990_000,
            originalPriceVnd: null,
            isOfficialMall: true,
            isTrustedMerchant: true,
            verifiedSafe: true,
            trustScore: 96,
            url: 'https://tiki.vn/expert-only-p1.html',
          },
          dealVerdict: 'none',
          savingsVsMedianPct: null,
          savingsVsMedianVnd: null,
          matchedTags: ['RAM 32GB'],
          matchScore: 80,
          observedAt: '2026-12-16T04:15:00.000Z',
        },
      ],
    };

    const enMessages = pickClientMessages(localeCatalogs.en, 'watchlist');
    const expertOnlyHtml = renderToStaticMarkup(
      React.createElement(
        AppRouterContext.Provider,
        { value: mockRouter },
        React.createElement(
          IntlProvider,
          {
            locale: 'en',
            timeZone: 'Asia/Ho_Chi_Minh',
            messages: enMessages,
          },
          React.createElement(ShoppingIntentPanel, {
            locale: 'en',
            initialCriteria: sampleCriteria,
            initialMatchResult: expertOnlyPayload,
            initialWatchedSlugs: ['expert-only-laptop'],
          })
        )
      )
    );
    assert.ok(
      expertOnlyHtml.includes('rate-stars rate-stars-sm is-empty'),
      'Buyer StarRating must render empty state when buyerStars5 is null even if expertStars5 is present'
    );
    assert.match(
      expertOnlyHtml,
      /<button[^>]*disabled=""[^>]*data-testid="shopping-intent-pin-alert-btn"|<button[^>]*data-testid="shopping-intent-pin-alert-btn"[^>]*disabled=""/,
      'Already-watched match card must render a disabled pin button so existing alert settings are preserved'
    );

    // Unparsed draft query in <Input> (query !== matchedQuery) disables Save intent button so stale criteria cannot be saved under a new draft label
    const divergedDraftHtml = renderToStaticMarkup(
      React.createElement(
        AppRouterContext.Provider,
        { value: mockRouter },
        React.createElement(
          IntlProvider,
          {
            locale: 'en',
            timeZone: 'Asia/Ho_Chi_Minh',
            messages: enMessages,
          },
          React.createElement(ShoppingIntentPanel, {
            locale: 'en',
            initialQuery: 'iPhone 16 Pro under 28M',
            initialMatchedQuery: 'Find laptop under 25M, 32GB RAM',
            initialCriteria: sampleCriteria,
            initialMatchResult: expertOnlyPayload,
            initialWatchedSlugs: [],
          })
        )
      )
    );
    assert.match(
      divergedDraftHtml,
      /<button[^>]*disabled=""[^>]*data-testid="shopping-intent-save-btn"|<button[^>]*data-testid="shopping-intent-save-btn"[^>]*disabled=""/,
      'Save intent button must be disabled whenever input draft query diverges from matchedQuery'
    );

    // Defensive SSR check: if an upstream payload carries baitPriceWarning=true, render danger warning badge and suppress Official/VerifiedSafe/Trusted badges
    const baitWarningPayload: ShoppingIntentMatchPayload = {
      ...expertOnlyPayload,
      matches: [
        {
          ...expertOnlyPayload.matches[0]!,
          bestOffer: {
            ...expertOnlyPayload.matches[0]!.bestOffer!,
            isOfficialMall: true,
            isTrustedMerchant: true,
            verifiedSafe: true,
            baitPriceWarning: true,
          },
        },
      ],
    };
    const baitWarningHtml = renderToStaticMarkup(
      React.createElement(
        AppRouterContext.Provider,
        { value: mockRouter },
        React.createElement(
          IntlProvider,
          {
            locale: 'en',
            timeZone: 'Asia/Ho_Chi_Minh',
            messages: enMessages,
          },
          React.createElement(ShoppingIntentPanel, {
            locale: 'en',
            initialCriteria: sampleCriteria,
            initialMatchResult: baitWarningPayload,
            initialWatchedSlugs: [],
          })
        )
      )
    );
    assert.ok(baitWarningHtml.includes('Bait-price warning'));
    assert.equal(baitWarningHtml.includes('Official Mall'), false);
    assert.equal(baitWarningHtml.includes('DOSafe verified'), false);

    // Source file audit for zero em/en-dashes, zero Math.random(), and zero /10 text
    for (const relPath of [
      'lib/shopping-intent-types.ts',
      'components/watchlist/shopping-intent-store.ts',
      'components/watchlist/ShoppingIntentPanel.tsx',
      'server/rate/shopping-intent.ts',
      'app/api/v1/rate/watchlist/intent-parse/route.ts',
      'app/api/v1/rate/watchlist/intent-match/route.ts',
      'app/api/v1/rate/watchlist/intent-check/route.ts',
    ]) {
      const src = readFileSync(join(webSrcDir, relPath), 'utf8');
      assert.doesNotMatch(
        src,
        /[\u2013\u2014]|&[mn]dash;/i,
        `${relPath} must contain zero em-dashes or en-dashes`
      );
      assert.doesNotMatch(
        src,
        /\bMath\.random\s*\(/,
        `${relPath} must not use Math.random()`
      );
    }
  });

  it('withholds dealVerdict for deep-discount outliers (>= 15% below median) from unproven low-evidence sellers (DOS/Rate#4818)', async () => {
    const s25Master = makeMasterProduct({
      id: 'mp-s25-evidence',
      slug: 'samsung-galaxy-s25-ultra-256gb',
      name: 'Samsung Galaxy S25 Ultra 256GB',
      brand: 'Samsung',
      min_price: 18_000_000,
      max_price: 25_490_000,
      specifications: { ram_gb: 12, storage_gb: 256 },
      metadata: { category_slug: 'smartphones' },
    });
    const unprovenOffers = [
      makeOffer({
        id: 'off-unproven-18m',
        master_product_id: 'mp-s25-evidence',
        platform: 'shopee',
        title: 'Samsung Galaxy S25 Ultra 12GB/256GB Chính Hãng',
        price_current: 18_000_000,
        price_original: null,
        rating_count: 0,
        merchant: {
          id: 'm-unproven-4',
          name: 'tiny_shop',
          platform: 'shopee',
          is_official: false,
          follower_count: 4,
          rating_count: 0,
          risk_score: 5,
          dosafe_risk_score: 5,
          dosafe_risk_known: true,
          review_risk_score: 5,
          review_risk_breakdown: { total_reviews: 0 },
          trust_score: 90,
        },
      }),
      makeOffer({
        id: 'off-peer-1',
        master_product_id: 'mp-s25-evidence',
        platform: 'hoangha',
        price_current: 23_990_000,
        price_original: null,
        rating_count: 25,
        merchant: {
          id: 'm-hoangha',
          name: 'Hoàng Hà Mobile',
          platform: 'hoangha',
          is_official: true,
          follower_count: 50_000,
          risk_score: 5,
          dosafe_risk_score: 5,
          dosafe_risk_known: true,
          review_risk_score: 5,
          trust_score: 95,
        },
      }),
      makeOffer({
        id: 'off-peer-2',
        master_product_id: 'mp-s25-evidence',
        platform: 'cellphones',
        price_current: 24_990_000,
        price_original: null,
        rating_count: 30,
        merchant: {
          id: 'm-cps',
          name: 'CellphoneS',
          platform: 'cellphones',
          is_official: true,
          follower_count: 80_000,
          risk_score: 5,
          dosafe_risk_score: 5,
          dosafe_risk_known: true,
          review_risk_score: 5,
          trust_score: 95,
        },
      }),
    ];

    const res = await matchShoppingIntent(
      {
        criteria: {
          categorySlug: 'smartphones',
          minPriceVnd: 15_000_000,
          maxPriceVnd: 26_000_000,
          brands: ['Samsung'],
          minRamGb: null,
          minStorageGb: 256,
          trustedMerchantsOnly: false,
          genuineDealsOnly: false,
          minStars5: null,
          keywords: [],
        },
        locale: 'en',
        limit: 5,
      },
      {
        nowMs: FIXED_TEST_NOW_MS,
        getMasterProducts: async () => [s25Master],
        getMasterProductOffersBatch: async () =>
          new Map([['mp-s25-evidence', unprovenOffers]]),
        getItemLinksForMasters: async () => new Map(),
        getCategorySlugById: async () => new Map(),
      }
    );

    assert.equal(res.matches.length, 1);
    assert.equal(
      res.matches[0]!.dealVerdict,
      'none',
      '18M deep-discount outlier from 4-follower 0-rating non-official seller must not get genuine_deal or all_time_low'
    );
    assert.equal(res.matches[0]!.savingsVsMedianPct, null);
  });
});

describe('Conversational VN intent parsing and relaxed matching (DOS/Rate#7257)', () => {
  it('strips VN conversational fillers and noise tokens while preserving single-digit RAM when storage is absent', () => {
    const note14 = parseShoppingIntent(
      'Xiaomi Redmi Note 14 6GB 128GB chính hãng mới 100% VN/A đang có deal thật không?',
      'vi'
    );
    assert.equal(note14.criteria.categorySlug, 'smartphones');
    assert.deepEqual(note14.criteria.brands, ['Xiaomi']);
    assert.equal(note14.criteria.minStorageGb, 128);
    assert.equal(note14.criteria.minRamGb, null);
    assert.equal(note14.criteria.trustedMerchantsOnly, true);
    assert.equal(note14.criteria.genuineDealsOnly, true);
    assert.deepEqual(note14.criteria.keywords, ['redmi', 'note', '14']);

    const ramOnly = parseShoppingIntent('Điện thoại 6GB chính hãng', 'vi');
    assert.equal(ramOnly.criteria.minStorageGb, null);
    assert.ok(ramOnly.criteria.keywords.includes('6gb'));

    const purifier = parseShoppingIntent(
      'Tư vấn máy lọc không khí cho phòng ngủ 30m2 dưới 4 triệu lọc bụi mịn PM2.5',
      'vi'
    );
    assert.equal(purifier.criteria.categorySlug, 'air-purifiers');
    assert.equal(purifier.criteria.maxPriceVnd, 4_000_000);
    assert.deepEqual(purifier.criteria.keywords, []);

    const ac = parseShoppingIntent(
      'Máy lạnh Daikin Inverter 1 HP chính hãng kiểm tra giá 90 ngày qua',
      'vi'
    );
    assert.equal(ac.criteria.categorySlug, 'air-conditioners');
    assert.deepEqual(ac.criteria.brands, ['Daikin']);
    assert.deepEqual(ac.criteria.keywords, ['inverter']);

    // Model numbers followed by common time words must survive noise masking
    assert.ok(
      parseShoppingIntent(
        'mua iPhone 16 ngay hôm nay',
        'vi'
      ).criteria.keywords.includes('16')
    );
    assert.ok(
      parseShoppingIntent(
        'iPhone 16 tháng này có giảm giá không?',
        'vi'
      ).criteria.keywords.includes('16')
    );
    assert.ok(
      parseShoppingIntent(
        'Redmi Note 14 năm nay',
        'vi'
      ).criteria.keywords.includes('14')
    );

    // "phím" is kept for keyboards ("bàn phím cơ") and stripped only inside "xem phim"
    assert.deepEqual(
      parseShoppingIntent('Bàn phím cơ dưới 2 triệu', 'vi').criteria.keywords,
      ['phím']
    );
    assert.deepEqual(
      parseShoppingIntent(
        'Máy tính bảng học tập và xem phim dưới 8 triệu',
        'vi'
      ).criteria.keywords,
      []
    );
  });

  it('recognizes added appliance/wearable brands and submodel category lines including digit-suffixed models', () => {
    const brandCases: ReadonlyArray<[string, string[]]> = [
      ['Amazfit Balance chính hãng', ['Amazfit']],
      ['Mitsubishi Heavy Inverter 1 HP', ['Mitsubishi']],
      ['Smart TV TCL 4K 55 inch', ['TCL']],
      ['Máy lạnh Casper Inverter 1 HP', ['Casper']],
      ['Máy giặt Aqua Inverter 9kg', ['Aqua']],
    ];
    for (const [query, expected] of brandCases) {
      assert.deepEqual(
        parseShoppingIntent(query, 'vi').criteria.brands,
        expected,
        query
      );
    }

    const catCases: ReadonlyArray<[string, string]> = [
      ['Amazfit Balance chính hãng', 'smartwatches'],
      ['Huawei FreeBuds Pro 4', 'earbuds'],
      ['Samsung Galaxy Buds3 Pro', 'earbuds'],
      ['Garmin Forerunner 165', 'smartwatches'],
      ['Samsung Galaxy Watch7 40mm', 'smartwatches'],
      ['Xiaomi Pad 7 128GB', 'tablets'],
      ['Lenovo LOQ 15 RTX 4050', 'laptops'],
      ['ASUS TUF Gaming A15 16GB 512GB', 'laptops'],
      ['Màn hình ASUS TUF Gaming VG27AQ3A 27 inch', 'monitors'],
      ['ASUS TUF Gaming VG27AQ3A 27 inch monitor', 'monitors'],
      ['OPPO Reno13 F 5G 256GB', 'smartphones'],
      ['Samsung Galaxy S25 Ultra 256GB', 'smartphones'],
      ['Samsung Galaxy A55 5G 128GB', 'smartphones'],
    ];
    for (const [query, expected] of catCases) {
      assert.equal(
        parseShoppingIntent(query, 'vi').criteria.categorySlug,
        expected,
        query
      );
    }
  });

  it('uses relaxed keyword matching only when strict matches are empty and keeps <=2-keyword single-brand queries strict', async () => {
    const makePhone = (
      id: string,
      slug: string,
      name: string,
      brand: string,
      price: number
    ) =>
      makeMasterProduct({
        id,
        slug,
        name,
        brand,
        category_id: 'cat-smartphones',
        min_price: price,
        max_price: price + 2_000_000,
        merchant_count: 5,
        specifications: { ram_gb: 12, storage_gb: 256 },
        metadata: { category_slug: 'smartphones' },
      });
    const iphone16Pro = makePhone(
      'mp-ip16p',
      'iphone-16-pro-256gb',
      'Apple iPhone 16 Pro 256GB',
      'Apple',
      27_990_000
    );
    const s25Plus = makePhone(
      'mp-s25p',
      'samsung-galaxy-s25-plus-256gb',
      'Samsung Galaxy S25 Plus 256GB',
      'Samsung',
      24_990_000
    );
    const s25Ultra = makePhone(
      'mp-s25u',
      'samsung-galaxy-s25-ultra-256gb',
      'Samsung Galaxy S25 Ultra 256GB',
      'Samsung',
      30_990_000
    );
    const phoneOffers = new Map<string, MerchantOffer[]>([
      [
        'mp-ip16p',
        [
          makeOffer({
            id: 'off-ip16p',
            master_product_id: 'mp-ip16p',
            price_current: 27_990_000,
          }),
        ],
      ],
      [
        'mp-s25p',
        [
          makeOffer({
            id: 'off-s25p',
            master_product_id: 'mp-s25p',
            price_current: 24_990_000,
          }),
        ],
      ],
      [
        'mp-s25u',
        [
          makeOffer({
            id: 'off-s25u',
            master_product_id: 'mp-s25u',
            price_current: 30_990_000,
          }),
        ],
      ],
    ]);
    const phoneDeps = {
      nowMs: FIXED_TEST_NOW_MS,
      getMasterProducts: async () => [iphone16Pro, s25Plus, s25Ultra],
      getMasterProductOffersBatch: async () => phoneOffers,
      getItemLinksForMasters: async () => new Map(),
      getCategorySlugById: async () => new Map(),
    };

    // Single-brand conversational query with 4 keywords where 3 match falls back cleanly
    const singleBrandRelaxed = await matchShoppingIntent(
      {
        criteria: parseShoppingIntent(
          'Samsung Galaxy S25 Ultra 12GB 256GB chính hãng giá tốt nhất hôm nay',
          'vi'
        ).criteria,
        locale: 'vi',
      },
      phoneDeps
    );
    assert.equal(
      singleBrandRelaxed.matches[0]?.slug,
      'samsung-galaxy-s25-ultra-256gb'
    );

    // Multi-brand comparison ranks both compared devices in the top 2 ahead of partial sibling
    const comparison = await matchShoppingIntent(
      {
        criteria: parseShoppingIntent(
          'So sánh giá chính hãng giữa iPhone 16 Pro 128GB và Samsung Galaxy S25 Plus 256GB',
          'vi'
        ).criteria,
        locale: 'vi',
      },
      phoneDeps
    );
    assert.deepEqual(
      comparison.matches
        .slice(0, 2)
        .map((m) => m.slug)
        .sort(),
      ['iphone-16-pro-256gb', 'samsung-galaxy-s25-plus-256gb']
    );
    assert.equal(comparison.matches[2]?.slug, 'samsung-galaxy-s25-ultra-256gb');

    // Strict match still wins when at least one product matches all keywords
    const strictWins = await matchShoppingIntent(
      {
        criteria: {
          ...parseShoppingIntent('Samsung Galaxy S25 Ultra 256GB', 'vi')
            .criteria,
          keywords: ['galaxy', 's25', 'ultra'],
        },
        locale: 'vi',
      },
      phoneDeps
    );
    assert.deepEqual(
      strictWins.matches.map((m) => m.slug),
      ['samsung-galaxy-s25-ultra-256gb']
    );

    // Nonexistent <=2-keyword queries remain strict and return 0 matches
    const nonexistent = await matchShoppingIntent(
      {
        criteria: parseShoppingIntent('iPhone 99', 'vi').criteria,
        locale: 'vi',
      },
      phoneDeps
    );
    assert.equal(nonexistent.count, 0);
  });

  it('prefers non-spec model tokens over RAM tokens like 12gb for saturated catalog search', async () => {
    const filler = Array.from({ length: 500 }, (_, idx) =>
      makeMasterProduct({
        id: `mp-ph-${idx}`,
        slug: `phone-${idx}`,
        name: `Generic Phone ${idx}`,
        brand: 'Samsung',
        category_id: 'cat-smartphones',
        metadata: { category_slug: 'smartphones' },
      })
    );
    const parsedS25 = parseShoppingIntent(
      'Samsung Galaxy S25 Ultra 12GB 256GB chính hãng',
      'vi'
    );
    assert.ok(parsedS25.criteria.keywords.includes('12gb'));
    const seenSearches: string[] = [];
    await matchShoppingIntent(
      { criteria: parsedS25.criteria, locale: 'vi' },
      {
        nowMs: FIXED_TEST_NOW_MS,
        getMasterProducts: async (params) => {
          if (params?.search) seenSearches.push(params.search);
          return params?.search ? [] : filler;
        },
        getMasterProductOffersBatch: async () => new Map(),
        getItemLinksForMasters: async () => new Map(),
        getCategorySlugById: async () => new Map(),
      }
    );
    assert.deepEqual(seenSearches, ['s25']);
  });

  it('ranks priceLikelyInRange ahead of relaxed keyword hits in matchShoppingIntent and omits relaxed matches from checkShoppingIntents', async () => {
    const overBudgetHighHit = Array.from({ length: 12 }, (_, idx) =>
      makeMasterProduct({
        id: `mp-over-${idx}`,
        slug: `over-budget-s25-ultra-${idx}`,
        name: `Samsung Galaxy S25 Ultra Extra ${idx}`,
        brand: 'Samsung',
        category_id: 'cat-smartphones',
        min_price: 40_000_000,
        max_price: 42_000_000,
        merchant_count: 10,
        specifications: { ram_gb: 12, storage_gb: 256 },
        metadata: { category_slug: 'smartphones' },
      })
    );
    const inBudgetLowerHit = makeMasterProduct({
      id: 'mp-in-budget',
      slug: 'samsung-galaxy-s25-256gb',
      name: 'Samsung Galaxy S25 256GB',
      brand: 'Samsung',
      category_id: 'cat-smartphones',
      min_price: 20_000_000,
      max_price: 22_000_000,
      merchant_count: 3,
      specifications: { ram_gb: 12, storage_gb: 256 },
      metadata: { category_slug: 'smartphones' },
    });
    const budgetOffers = new Map<string, MerchantOffer[]>([
      [
        'mp-in-budget',
        [
          makeOffer({
            id: 'off-in-budget',
            master_product_id: 'mp-in-budget',
            price_current: 20_000_000,
          }),
        ],
      ],
    ]);
    const relaxedCriteria = parseShoppingIntent(
      'Samsung Galaxy S25 Ultra 12GB 256GB dưới 25 triệu chính hãng',
      'vi'
    ).criteria;
    const budgetDeps = {
      nowMs: FIXED_TEST_NOW_MS,
      getMasterProducts: async () => [...overBudgetHighHit, inBudgetLowerHit],
      getMasterProductOffersBatch: async () => budgetOffers,
      getItemLinksForMasters: async () => new Map(),
      getCategorySlugById: async () => new Map(),
    };

    const interactiveRes = await matchShoppingIntent(
      { criteria: relaxedCriteria, locale: 'vi', limit: 5 },
      budgetDeps
    );
    assert.deepEqual(
      interactiveRes.matches.map((m) => m.slug),
      ['samsung-galaxy-s25-256gb']
    );

    let checkOfferReads = 0;
    const checkRes = await checkShoppingIntents(
      {
        intents: [{ id: 'relaxed-1', criteria: relaxedCriteria }],
        locale: 'vi',
        limit: 5,
      },
      {
        ...budgetDeps,
        getMasterProductOffersBatch: async () => {
          checkOfferReads += 1;
          return budgetOffers;
        },
      }
    );
    assert.equal(checkOfferReads, 0);
    assert.equal(checkRes.results[0]?.count, 0);
    assert.deepEqual(checkRes.results[0]?.matches, []);
    assert.equal(checkRes.results[0]?.freshness, 'unknown');
    assert.equal(
      checkRes.results[0]?.dealSignature,
      buildShoppingIntentDealSignature([])
    );
  });

  it('parses all 50 Smarty VN benchmark queries cleanly with resolved categories and bounded keywords', () => {
    const packPath = join(
      here,
      '..',
      '..',
      '..',
      '..',
      '..',
      '..',
      'scripts',
      'benchmark',
      'ai-shopping-accuracy',
      'cases.smarty-vn.json'
    );
    const pack = JSON.parse(readFileSync(packPath, 'utf8')) as {
      cases: Array<{ id: string; query: string }>;
    };
    assert.equal(pack.cases.length, 50);
    for (const item of pack.cases) {
      const parsed = parseShoppingIntent(item.query, 'vi');
      assert.ok(
        parsed.criteria.categorySlug !== null,
        `Expected categorySlug for ${item.id}: ${item.query}`
      );
      assert.ok(
        parsed.criteria.keywords.length <= 8,
        `Expected <=8 keywords for ${item.id}`
      );
    }
  });
});
