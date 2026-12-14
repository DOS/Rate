import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { NextIntlClientProvider, createTranslator } from 'next-intl';
import {
  AppRouterContext,
  type AppRouterInstance,
} from 'next/dist/shared/lib/app-router-context.shared-runtime';
import type { MasterProduct } from '@repo/shared-data';

import csMessages from '../../../locales/cs.json';
import enMessages from '../../../locales/en.json';
import viMessages from '../../../locales/vi.json';
import { pickClientMessages } from '../client-messages';
import { NBSP, formatPriceVnd } from '../locale-format';
import { evaluateMerchantTrustBadge } from '../merchant-trust-badge';
import type { CrossPlatformDealRadarResponse } from '../../server/rate/deals';
import WatchlistWorkspace, {
  type LiveWatchlistDeal,
} from '../../components/watchlist/WatchlistWorkspace';
import WatchlistComboOptimizer, {
  buildComboCartApiUrl,
  doesComboResultMatchQueryState,
  evaluateComboOgExportEligibility,
  formatComboTrustScore,
  isSafeComboSlugToken,
  mergeComboCartSearchParams,
  parseComboCartItemsQueryParam,
  parseComboCartQueryState,
  resolveComboCatchErrorKey,
  resolveComboHttpErrorKey,
  resolveComboUrlSyncDecision,
  sanitizeComboOfferHref,
  sanitizeComboProductHref,
  shouldShowComboBoundedSearchNote,
  type ComboCartApiPayload,
} from '../../components/watchlist/WatchlistComboOptimizer';
import { buildWatchlistComboHref } from '../combo-cart-links';
import { OG_COMBO_SHIPPING_PRESETS } from '../seo';
import MerchantDirectoryExplorer, {
  copyMerchantsMarkdownWithClipboard,
  evaluateMerchantDirectoryTrustBadge,
  filterVerifiedSafeDirectoryMerchants,
  resolveDirectoryMerchantFakeDiscountCount,
  updateOpenSafeDetailsIds,
  type MerchantDirectoryExplorerItem,
} from '../../components/merchants/MerchantDirectoryExplorer';

const testDir = path.dirname(fileURLToPath(import.meta.url));
const webRoot = path.resolve(testDir, '../../..');

const mockRouter: AppRouterInstance = {
  back: () => {},
  forward: () => {},
  refresh: () => {},
  push: () => {},
  replace: () => {},
  prefetch: () => {},
  bfcacheId: 'test',
};

const IntlProvider = NextIntlClientProvider as React.ComponentType<{
  locale: string;
  messages: Record<string, unknown>;
  timeZone: string;
  children?: React.ReactNode;
}>;

const localeCatalogs = {
  vi: viMessages,
  en: enMessages,
  cs: csMessages,
} as const;

function collectPlaceholders(template: string): string[] {
  const names = new Set<string>();
  for (const match of template.matchAll(/\{([a-zA-Z0-9_]+)(?:,|\})/g)) {
    names.add(match[1]!);
  }
  return Array.from(names).sort();
}

function makeCatalogProduct(
  id: string,
  slug: string,
  name: string,
  minPrice: number
): MasterProduct {
  return {
    id,
    slug,
    name,
    brand: 'Apple',
    model: name,
    category_id: 'cat-1',
    status: 'published',
    min_price: minPrice,
    max_price: minPrice + 2_000_000,
    merchant_count: 4,
    user_rating_weighted: 4.8,
    metadata: { category_slug: 'smartphones' },
  } as unknown as MasterProduct;
}

function makeDirMerchant(
  overrides: Partial<MerchantDirectoryExplorerItem> & {
    id: string;
    name: string;
  }
): MerchantDirectoryExplorerItem {
  return {
    platform: 'shopee',
    platform_shop_id: `shop-${overrides.id}`,
    slug: overrides.id,
    url: `https://shopee.vn/shop/${overrides.id}`,
    is_official: true,
    rating_star: 4.9,
    follower_count: 50_000,
    location: 'TP.HCM',
    dosafe_risk_score: 5,
    review_risk_score: 8,
    risk_score: 8,
    trust_score: 92,
    product_count: 12,
    min_price: 1_500_000,
    max_price: 29_990_000,
    review_risk_breakdown: {
      total_reviews: 40,
      authentic_count: 38,
      coin_spam_count: 2,
      seeding_fake_count: 0,
      sabotage_or_bombing_count: 0,
      suspicious_ratio_pct: 5,
    },
    updated_at: '2026-11-23T00:00:00Z',
    ...overrides,
  };
}

function makeRadarResponse(
  traps: CrossPlatformDealRadarResponse['fakeSaleTraps'] = []
): CrossPlatformDealRadarResponse {
  return {
    generatedAt: '2026-11-23T00:00:00Z',
    categoryFilter: 'all',
    platformFilter: 'all',
    totalClustersAnalyzed: 12,
    totalOffersAnalyzed: 40,
    totalMerchantsAnalyzed: 10,
    genuineDeals: [],
    fakeSaleTraps: traps,
    priceSpreadLeaders: [],
  };
}

async function main() {
  console.warn(
    'Testing F8 combo cart UI & verified safe merchant badge (#1883, #1887)'
  );

  // =========================================================================
  // 1. URL ?items= parsing & serialization alongside ?add=/?target=/?unsubscribe=
  // =========================================================================
  assert.deepEqual(
    parseComboCartItemsQueryParam(
      'iphone-16, __proto__, airpods-pro-2, IPHONE-16, bad..slug, watch-10, s4, s5, s6'
    ),
    ['iphone-16', 'airpods-pro-2', 'watch-10', 's4', 's5']
  );
  assert.deepEqual(
    parseComboCartItemsQueryParam('constructor,prototype,0'),
    []
  );
  assert.deepEqual(parseComboCartItemsQueryParam('a\u0000b,c'), []);
  assert.equal(isSafeComboSlugToken('iphone-16.pro_1'), true);
  assert.equal(isSafeComboSlugToken('toString'), false);
  assert.equal(isSafeComboSlugToken('bad.'), false);

  const parsedQuery = parseComboCartQueryState(
    new URLSearchParams(
      'items=iphone-16,airpods-pro-2&officialOnly=1&minTrust=95&maxStores=2&shippingVnd=35000'
    )
  );
  assert.deepEqual(parsedQuery, {
    items: ['iphone-16', 'airpods-pro-2'],
    officialOnly: true,
    minTrust: 95,
    maxStores: 2,
    shippingVnd: 35000,
  });

  const clampedQuery = parseComboCartQueryState(
    new URLSearchParams(
      'items=a,b&officialOnly=false&minTrust=0x50&maxStores=99&shippingVnd=9999999'
    )
  );
  assert.deepEqual(clampedQuery, {
    items: ['a', 'b'],
    officialOnly: false,
    minTrust: 80,
    maxStores: 5,
    shippingVnd: 500_000,
  });

  // Live replaceState merge MUST preserve ?add=, ?target=, ?unsubscribe=
  const preservedParams = mergeComboCartSearchParams(
    '?add=iphone-16&target=19000000&unsubscribe=v1.abc.def&utm_source=ext',
    {
      items: ['iphone-16', 'airpods-pro-2'],
      officialOnly: false,
      minTrust: 80,
      maxStores: 3,
      shippingVnd: 0,
    },
    { stripTransient: false }
  );
  assert.equal(preservedParams.get('add'), 'iphone-16');
  assert.equal(preservedParams.get('target'), '19000000');
  assert.equal(preservedParams.get('unsubscribe'), 'v1.abc.def');
  assert.equal(preservedParams.get('utm_source'), 'ext');
  assert.equal(preservedParams.get('items'), 'iphone-16,airpods-pro-2');

  // Clearing combo items deletes ?items= while still preserving ?add=/?unsubscribe=
  const clearedParams = mergeComboCartSearchParams(
    '?add=iphone-16&items=iphone-16,airpods-pro-2&unsubscribe=v1.abc.def',
    {
      items: [],
      officialOnly: false,
      minTrust: 80,
      maxStores: 3,
      shippingVnd: 0,
    },
    { stripTransient: false }
  );
  assert.equal(clearedParams.has('items'), false);
  assert.equal(clearedParams.get('add'), 'iphone-16');
  assert.equal(clearedParams.get('unsubscribe'), 'v1.abc.def');

  // Share link builder strips transient watchlist action tokens
  const shareParams = mergeComboCartSearchParams(
    '?add=iphone-16&target=19000000&unsubscribe=v1.abc.def',
    {
      items: ['iphone-16', 'airpods-pro-2'],
      officialOnly: true,
      minTrust: 90,
      maxStores: 2,
      shippingVnd: 30_000,
    },
    { stripTransient: true }
  );
  assert.equal(shareParams.has('add'), false);
  assert.equal(shareParams.has('target'), false);
  assert.equal(shareParams.has('unsubscribe'), false);
  assert.equal(shareParams.get('items'), 'iphone-16,airpods-pro-2');
  assert.equal(shareParams.get('officialOnly'), '1');
  assert.equal(shareParams.get('minTrust'), '90');
  assert.equal(shareParams.get('maxStores'), '2');
  assert.equal(shareParams.get('shippingVnd'), '30000');

  assert.equal(
    buildComboCartApiUrl({
      items: ['iphone-16', 'airpods-pro-2'],
      officialOnly: true,
      minTrust: 85,
      maxStores: 2,
      shippingVnd: 30_000,
    }),
    '/api/v1/rate/combo-cart?items=iphone-16%2Cairpods-pro-2&officialOnly=1&minTrust=85&maxStores=2&shippingVnd=30000'
  );

  // Safe offer & product href validation
  assert.equal(
    sanitizeComboOfferHref('https://shopee.vn/product/123'),
    'https://shopee.vn/product/123'
  );
  assert.equal(sanitizeComboOfferHref('javascript:alert(1)'), null);
  assert.equal(sanitizeComboOfferHref('data:text/html,xss'), null);
  assert.equal(sanitizeComboOfferHref('https://user:pass@shopee.vn/x'), null);
  assert.equal(sanitizeComboOfferHref('http://localhost/admin'), null);
  assert.equal(sanitizeComboOfferHref('http://127.0.0.1/test'), null);

  assert.equal(
    sanitizeComboProductHref('/smartphones/iphone-16'),
    '/smartphones/iphone-16'
  );
  assert.equal(sanitizeComboProductHref('https://evil.com/phish'), null);
  assert.equal(sanitizeComboProductHref('//evil.com/phish'), null);
  assert.equal(sanitizeComboProductHref('/unknowncat/iphone-16'), null);
  assert.equal(sanitizeComboProductHref('/smartphones/__proto__'), null);

  // =========================================================================
  // 2. Regression: merchant-trust-badge review_risk_score hex/boolean fail-closed
  // =========================================================================
  for (const badReviewScore of [
    '0x10',
    '0b101',
    '0o10',
    false as unknown as number,
    true as unknown as number,
  ]) {
    const res = evaluateMerchantTrustBadge({
      dosafe_risk_score: 5,
      review_risk_score: badReviewScore,
      review_risk_breakdown: { total_reviews: 25 },
      is_official: true,
      offerCount: 4,
      activeFakeDiscountCount: 0,
    });
    assert.equal(
      res.verifiedSafe,
      false,
      `review_risk_score=${String(badReviewScore)} must fail closed`
    );
    assert.equal(res.signals.reviewRiskScore, null);
    assert.ok(res.failedReasons.includes('invalid_review_score'));
  }

  // Preserves null -> null (unmeasured) and 0 / '0' -> 0
  const nullReviewRes = evaluateMerchantTrustBadge({
    dosafe_risk_score: 5,
    review_risk_score: null,
    is_official: true,
    offerCount: 4,
    activeFakeDiscountCount: 0,
  });
  assert.equal(nullReviewRes.verifiedSafe, true);
  assert.equal(nullReviewRes.signals.reviewRiskScore, null);
  assert.ok(nullReviewRes.reasons.includes('review_risk_unmeasured'));

  for (const zeroVal of [0, '0'] as const) {
    const zeroReviewRes = evaluateMerchantTrustBadge({
      dosafe_risk_score: 5,
      review_risk_score: zeroVal,
      review_risk_breakdown: { total_reviews: 25 },
      is_official: true,
      offerCount: 4,
      activeFakeDiscountCount: 0,
    });
    assert.equal(zeroReviewRes.verifiedSafe, true);
    assert.equal(zeroReviewRes.signals.reviewRiskScore, 0);
    assert.ok(zeroReviewRes.reasons.includes('review_risk_clean'));
  }

  // P1 regression: negative or >100 runtime scores must fail closed instead of clamping
  for (const badScore of [-1, '-5', 101, 150] as const) {
    const badReviewRes = evaluateMerchantTrustBadge({
      dosafe_risk_score: 5,
      review_risk_score: badScore as never,
      review_risk_breakdown: { total_reviews: 25 },
      is_official: true,
      offerCount: 4,
      activeFakeDiscountCount: 0,
    });
    assert.equal(badReviewRes.verifiedSafe, false);
    assert.equal(badReviewRes.signals.reviewRiskScore, null);
    assert.ok(badReviewRes.failedReasons.includes('invalid_review_score'));

    const badDosafeRes = evaluateMerchantTrustBadge({
      dosafe_risk_score: badScore as never,
      review_risk_score: 5,
      is_official: true,
      offerCount: 4,
      activeFakeDiscountCount: 0,
    });
    assert.equal(badDosafeRes.verifiedSafe, false);
    assert.equal(badDosafeRes.signals.dosafeRiskScore, null);
    assert.ok(badDosafeRes.failedReasons.includes('missing_dosafe_score'));

    const badTrustRes = evaluateMerchantTrustBadge({
      dosafe_risk_score: 5,
      review_risk_score: 5,
      trust_score: badScore as never,
      is_official: false,
      offerCount: 4,
      activeFakeDiscountCount: 0,
    });
    assert.equal(badTrustRes.verifiedSafe, false);
    assert.ok(
      badTrustRes.failedReasons.includes('trust_score_below_threshold')
    );
  }

  // =========================================================================
  // 3. WatchlistWorkspace + WatchlistComboOptimizer SSR rendering (vi/en/cs)
  // =========================================================================
  const comboPayload: ComboCartApiPayload = {
    query: {
      items: ['apple-iphone-16', 'apple-airpods-pro-2-usb-c', 'missing-slug'],
      officialOnly: false,
      minTrust: 80,
      maxStores: 3,
      shippingVnd: 30_000,
    },
    items: [
      {
        requestedSlug: 'apple-iphone-16',
        resolvedSlug: 'apple-iphone-16-128gb',
        itemSlug: 'apple-iphone-16',
        masterProductId: 'm1',
        name: 'Apple iPhone 16 128GB',
        brand: 'Apple',
        categorySlug: 'smartphones',
        productHref: '/smartphones/apple-iphone-16',
        sizeRequired: true,
        retiredVariant: false,
        found: true,
        offerCount: 3,
      },
      {
        requestedSlug: 'apple-airpods-pro-2-usb-c',
        resolvedSlug: 'apple-airpods-pro-2-usb-c',
        itemSlug: null,
        masterProductId: 'm2',
        name: 'Apple AirPods Pro 2 USB-C',
        brand: 'Apple',
        categorySlug: 'earbuds',
        productHref: '/earbuds/apple-airpods-pro-2-usb-c',
        sizeRequired: false,
        retiredVariant: false,
        found: true,
        offerCount: 2,
      },
      {
        requestedSlug: 'apple-iphone-16-256gb',
        resolvedSlug: null,
        itemSlug: 'apple-iphone-16',
        masterProductId: null,
        name: 'apple-iphone-16-256gb',
        brand: null,
        categorySlug: null,
        productHref: '/smartphones/apple-iphone-16',
        sizeRequired: true,
        retiredVariant: true,
        found: false,
        offerCount: 0,
      },
    ],
    missingSlugs: ['apple-iphone-16-256gb'],
    singleStoreBest: {
      kind: 'single_store',
      distinctStoreCount: 1,
      itemsSubtotalVnd: 26_000_000,
      shippingVnd: 30_000,
      totalVnd: 26_030_000,
      allOfficial: true,
      avgTrustScore: 92,
      allocations: [],
      storeGroups: [
        {
          storeKey: 'store-cps',
          merchantId: 'store-cps',
          merchantName: 'CellphoneS',
          platform: 'cellphones',
          isOfficial: true,
          riskScore: 8,
          trustScore: 92,
          itemCount: 2,
          itemsSubtotalVnd: 26_000_000,
          shippingVnd: 30_000,
          storeTotalVnd: 26_030_000,
          items: [
            {
              itemSlug: 'apple-iphone-16',
              itemName: 'Apple iPhone 16 128GB',
              offerId: 'o1',
              offerTitle: 'iPhone 16 128GB VN/A',
              offerUrl: 'https://cellphones.com.vn/iphone-16.html',
              platform: 'cellphones',
              storeKey: 'store-cps',
              merchantId: 'store-cps',
              merchantName: 'CellphoneS',
              isOfficial: true,
              riskScore: 8,
              trustScore: 92,
              priceVnd: 20_000_000,
            },
            {
              itemSlug: 'apple-airpods-pro-2-usb-c',
              itemName: 'Apple AirPods Pro 2 USB-C',
              offerId: 'o2',
              offerTitle: 'AirPods Pro 2 USB-C',
              offerUrl: 'https://cellphones.com.vn/airpods-pro-2.html',
              platform: 'cellphones',
              storeKey: 'store-cps',
              merchantId: 'store-cps',
              merchantName: 'CellphoneS',
              isOfficial: true,
              riskScore: 8,
              trustScore: 92,
              priceVnd: 6_000_000,
            },
          ],
          trustBadge: {
            verifiedSafe: true,
            badgeCode: 'verified_safe',
            reasons: [
              'dosafe_low_risk',
              'official_store',
              'no_active_fake_discounts',
            ],
            failedReasons: [],
            signals: {
              dosafeRiskScore: 5,
              reviewRiskScore: 8,
              combinedTrustScore: 92,
              isOfficial: true,
              offerCount: 15,
              activeFakeDiscountCount: 0,
            },
            storeKey: 'store-cps',
            merchantId: 'store-cps',
            merchantName: 'CellphoneS',
            platform: 'cellphones',
            auditScope: 'merchant_wide',
            cartOfferCount: 2,
            cartFakeDiscountCount: 0,
          },
        },
      ],
    },
    multiStoreOptimal: {
      kind: 'multi_store',
      distinctStoreCount: 2,
      itemsSubtotalVnd: 23_500_000,
      shippingVnd: 60_000,
      totalVnd: 23_560_000,
      allOfficial: true,
      avgTrustScore: 93,
      allocations: [],
      storeGroups: [
        {
          storeKey: 'store-mall',
          merchantId: 'store-mall',
          merchantName: 'Apple Flagship Store',
          platform: 'shopee',
          isOfficial: true,
          riskScore: 6,
          trustScore: 94,
          itemCount: 1,
          itemsSubtotalVnd: 18_500_000,
          shippingVnd: 30_000,
          storeTotalVnd: 18_530_000,
          items: [
            {
              itemSlug: 'apple-iphone-16',
              itemName: 'Apple iPhone 16 128GB',
              offerId: 'o3',
              offerTitle: 'iPhone 16 128GB Mall',
              offerUrl: 'https://shopee.vn/product/1',
              platform: 'shopee',
              storeKey: 'store-mall',
              merchantId: 'store-mall',
              merchantName: 'Apple Flagship Store',
              isOfficial: true,
              riskScore: 6,
              trustScore: 94,
              priceVnd: 18_500_000,
            },
          ],
          trustBadge: {
            verifiedSafe: true,
            badgeCode: 'verified_safe',
            reasons: ['dosafe_low_risk', 'official_store'],
            failedReasons: [],
            signals: {
              dosafeRiskScore: 4,
              reviewRiskScore: 6,
              combinedTrustScore: 94,
              isOfficial: true,
              offerCount: 20,
              activeFakeDiscountCount: 0,
            },
            storeKey: 'store-mall',
            merchantId: 'store-mall',
            merchantName: 'Apple Flagship Store',
            platform: 'shopee',
            auditScope: 'merchant_wide',
            cartOfferCount: 1,
            cartFakeDiscountCount: 0,
          },
        },
        {
          storeKey: 'store-tiki',
          merchantId: 'store-tiki',
          merchantName: 'Tiki Trading',
          platform: 'tiki',
          isOfficial: true,
          riskScore: 8,
          trustScore: 92,
          itemCount: 1,
          itemsSubtotalVnd: 5_000_000,
          shippingVnd: 30_000,
          storeTotalVnd: 5_030_000,
          items: [
            {
              itemSlug: 'apple-airpods-pro-2-usb-c',
              itemName: 'Apple AirPods Pro 2 USB-C',
              offerId: 'o4',
              offerTitle: 'AirPods Pro 2 unsafe href test',
              offerUrl: 'javascript:alert(1)',
              platform: 'tiki',
              storeKey: 'store-tiki',
              merchantId: 'store-tiki',
              merchantName: 'Tiki Trading',
              isOfficial: true,
              riskScore: 8,
              trustScore: 92,
              priceVnd: 5_000_000,
            },
          ],
          trustBadge: {
            verifiedSafe: false,
            badgeCode: null,
            reasons: ['missing_fake_discount_audit'],
            failedReasons: ['missing_fake_discount_audit'],
            signals: {
              dosafeRiskScore: 5,
              reviewRiskScore: 8,
              combinedTrustScore: 92,
              isOfficial: true,
              offerCount: 10,
              activeFakeDiscountCount: null,
            },
            storeKey: 'store-tiki',
            merchantId: 'store-tiki',
            merchantName: 'Tiki Trading',
            platform: 'tiki',
            auditScope: 'cart_only_unverified',
            cartOfferCount: 1,
            cartFakeDiscountCount: 0,
          },
        },
      ],
    },
    savingsVsSingleStoreVnd: 2_470_000,
    savingsVsSingleStorePct: 9.5,
    cheapestPerItemSubtotalVnd: 23_500_000,
    uncoveredSlugs: ['apple-iphone-16-256gb'],
    merchantBadges: [],
    diagnostics: {
      itemCount: 3,
      maxStores: 3,
      minTrust: 80,
      officialOnly: false,
      shippingVndPerOrder: 30_000,
      searchNodesVisited: 8,
      maxSearchNodes: 50_000,
      nodeCapReached: false,
      candidateCapPerItem: 14,
      candidateTrimmed: false,
      searchComplete: true,
      itemDiagnostics: [],
    },
  };

  const catalogSample = [
    makeCatalogProduct('p1', 'apple-iphone-16', 'Apple iPhone 16', 18_500_000),
    makeCatalogProduct(
      'p2',
      'apple-airpods-pro-2-usb-c',
      'Apple AirPods Pro 2 USB-C',
      5_000_000
    ),
  ];

  assert.equal(formatComboTrustScore(92.4, 'cs'), '92,4');
  assert.equal(formatComboTrustScore(92, 'en'), '92');

  for (const loc of ['vi', 'en', 'cs'] as const) {
    const messages = pickClientMessages(localeCatalogs[loc], 'watchlist');
    const workspaceHtml = renderToStaticMarkup(
      React.createElement(
        AppRouterContext.Provider,
        { value: mockRouter as never },
        React.createElement(
          IntlProvider,
          { locale: loc, messages, timeZone: 'Asia/Ho_Chi_Minh' },
          React.createElement(WatchlistWorkspace, {
            catalogProducts: catalogSample,
            locale: loc,
            initialItems: [],
            initialComboSlugs: ['apple-iphone-16', 'apple-airpods-pro-2-usb-c'],
            initialComboOptions: { shippingVnd: 30_000 },
            initialComboResult: comboPayload,
          })
        )
      )
    );
    assert.ok(
      workspaceHtml.includes('data-testid="watchlist-combo-optimizer"')
    );
    assert.ok(
      workspaceHtml.includes('data-lazy-section="watchlist-combo-optimizer"')
    );
    assert.ok(workspaceHtml.includes('aria-busy="true"'));
    assert.equal(workspaceHtml.includes('\u2014'), false);
    assert.equal(workspaceHtml.includes('\u2013'), false);

    // WatchlistComboOptimizer is code-split via React.lazy inside WatchlistWorkspace (#3949),
    // so sync SSR asserts the inner optimizer markup directly.
    const html = renderToStaticMarkup(
      React.createElement(
        AppRouterContext.Provider,
        { value: mockRouter as never },
        React.createElement(
          IntlProvider,
          { locale: loc, messages, timeZone: 'Asia/Ho_Chi_Minh' },
          React.createElement(WatchlistComboOptimizer, {
            watchedItems: [],
            catalogProducts: catalogSample,
            locale: loc,
            initialSelectedSlugs: [
              'apple-iphone-16',
              'apple-airpods-pro-2-usb-c',
            ],
            initialOptions: { shippingVnd: 30_000 },
            initialResult: comboPayload,
          })
        )
      )
    );
    assert.ok(html.includes('data-testid="watchlist-combo-optimizer"'));
    assert.ok(html.includes('data-testid="combo-plan-single-store"'));
    assert.ok(html.includes('data-testid="combo-plan-multi-store"'));
    assert.ok(html.includes('data-testid="combo-diagnostics-alert"'));
    assert.ok(html.includes('href="/smartphones/apple-iphone-16"'));
    assert.ok(html.includes('rel="noopener noreferrer nofollow"'));
    assert.ok(html.includes('bg-brand-bg'));
    assert.equal(html.includes('rgba(216, 48, 48, 0.22)'), false);
    assert.equal(html.includes('javascript:alert(1)'), false);
    assert.equal(html.includes('\u2014'), false);
    assert.equal(html.includes('\u2013'), false);
    // Jargon guard matching catalog-watchlist-copy.spec.ts
    for (const banned of [
      'radar',
      'audit',
      'kiểm toán',
      'kiểm định',
      'seeding',
    ]) {
      assert.equal(
        html.toLowerCase().includes(banned),
        false,
        `${loc}: watchlist combo HTML must not include banned jargon "${banned}"`
      );
      assert.equal(
        workspaceHtml.toLowerCase().includes(banned),
        false,
        `${loc}: watchlist workspace HTML must not include banned jargon "${banned}"`
      );
    }
    if (loc === 'cs') {
      assert.ok(html.includes(`2${NBSP}470${NBSP}000${NBSP}₫`));
      assert.ok(html.includes(`9,5${NBSP}%`));
      assert.ok(html.includes('2 obchody'));
    } else {
      assert.ok(html.includes(loc === 'vi' ? '2.470.000 ₫' : '2,470,000 ₫'));
      assert.ok(html.includes(loc === 'vi' ? '9,5%' : '9.5%'));
    }
    const svgs = [
      ...(workspaceHtml.match(/<svg\b[^>]*>/g) ?? []),
      ...(html.match(/<svg\b[^>]*>/g) ?? []),
    ];
    for (const svg of svgs) {
      assert.match(svg, /\baria-hidden="true"/);
    }
  }

  // =========================================================================
  // 4. MerchantDirectoryExplorer Verified Safe Merchant Badge & Filter
  // =========================================================================
  const partialCleanMerchant = makeDirMerchant({
    id: 'm-partial',
    name: 'Partial Audit Store',
    dosafe_risk_score: 4,
    review_risk_score: 10,
    trust_score: 90,
    is_official: true,
    product_count: 15,
  });
  const cleanMerchant = makeDirMerchant({
    id: 'm-clean',
    name: 'Verified Official Mall',
    dosafe_risk_score: 4,
    review_risk_score: 10,
    trust_score: 90,
    is_official: true,
    product_count: 15,
    activeFakeDiscountCount: 0,
  });
  const trapMerchant = makeDirMerchant({
    id: 'm-trap',
    name: 'Trap Merchant',
    dosafe_risk_score: 4,
    review_risk_score: 10,
    trust_score: 90,
    is_official: true,
    product_count: 15,
  });
  const unknownDosafeMerchant = makeDirMerchant({
    id: 'm-unknown-dosafe',
    name: 'Unknown DOSafe Mall',
    dosafe_risk_score: null,
    review_risk_score: 8,
    trust_score: 92,
    is_official: true,
    product_count: 15,
    activeFakeDiscountCount: 0,
  });

  // Fail closed when radarPayload is null and no explicit merchant-wide count
  const noRadarBadge = evaluateMerchantDirectoryTrustBadge(
    partialCleanMerchant,
    null
  );
  assert.equal(noRadarBadge.verifiedSafe, false);
  assert.ok(noRadarBadge.failedReasons.includes('missing_fake_discount_audit'));

  // Truthful pass & trap detection: partial radar (< 50 traps) NEVER infers 0
  // for merchants missing explicit activeFakeDiscountCount, while traps still fail.
  const truncatedRadar = makeRadarResponse(
    Array.from({ length: 50 }, (_, idx) => ({
      id: `trap-${idx}`,
      verdict: 'inflated_fake_sale',
      verdictBadgeVi: 'Fake',
      productSlug: `prod-${idx}`,
      productName: `Prod ${idx}`,
      brand: 'Apple',
      categorySlug: 'smartphones',
      productHref: `/smartphones/prod-${idx}`,
      imageUrl: null,
      platform: 'shopee',
      merchantId: 'other-merchant',
      merchantName: 'Other Merchant',
      isOfficialMall: false,
      merchantRiskScore: 30,
      offerUrl: 'https://shopee.vn/item',
      priceCurrent: 10_000_000,
      priceOriginal: 15_000_000,
      marketMedianPrice: 10_000_000,
      marketMinPrice: 9_000_000,
      marketMaxPrice: 11_000_000,
      savingsVsMedianVnd: 0,
      savingsVsMedianPct: 0,
      marketOfferCount: 3,
      claimedDiscountPct: 33,
      fakeMarkupPct: 50,
      jreviewsScore10: 8.5,
      explanationVi: 'Fake',
    }))
  );
  const liveRadar = makeRadarResponse([
    {
      ...truncatedRadar.fakeSaleTraps[0]!,
      merchantId: 'm-trap',
      merchantName: 'Trap Merchant',
    },
  ]);
  // Even with < 50 radar traps, merchant without explicit coverage stays unverified
  const partialLiveBadge = evaluateMerchantDirectoryTrustBadge(
    partialCleanMerchant,
    liveRadar
  );
  assert.equal(partialLiveBadge.verifiedSafe, false);
  assert.ok(
    partialLiveBadge.failedReasons.includes('missing_fake_discount_audit')
  );

  // Explicit verified merchant-wide count === 0 qualifies truthfully
  const cleanBadge = evaluateMerchantDirectoryTrustBadge(
    cleanMerchant,
    liveRadar
  );
  assert.equal(cleanBadge.verifiedSafe, true);
  assert.equal(cleanBadge.signals.activeFakeDiscountCount, 0);

  const trapBadge = evaluateMerchantDirectoryTrustBadge(
    trapMerchant,
    liveRadar
  );
  assert.equal(trapBadge.verifiedSafe, false);
  assert.ok(trapBadge.failedReasons.includes('active_fake_discounts_detected'));

  const unknownDosafeBadge = evaluateMerchantDirectoryTrustBadge(
    unknownDosafeMerchant,
    liveRadar
  );
  assert.equal(unknownDosafeBadge.verifiedSafe, false);
  assert.ok(unknownDosafeBadge.failedReasons.includes('missing_dosafe_score'));

  // Zero analyzed clusters or explicit null fake count must fail closed
  const zeroClusterRadar: CrossPlatformDealRadarResponse = {
    ...liveRadar,
    totalClustersAnalyzed: 0,
  };
  assert.equal(
    resolveDirectoryMerchantFakeDiscountCount(
      partialCleanMerchant,
      zeroClusterRadar
    ),
    null
  );
  assert.equal(
    resolveDirectoryMerchantFakeDiscountCount(
      { ...cleanMerchant, activeFakeDiscountCount: null },
      liveRadar
    ),
    null
  );
  assert.deepEqual(
    filterVerifiedSafeDirectoryMerchants(
      [
        cleanMerchant,
        partialCleanMerchant,
        trapMerchant,
        unknownDosafeMerchant,
      ],
      liveRadar
    ).map((m) => m.id),
    ['m-clean']
  );

  for (const loc of ['vi', 'en', 'cs'] as const) {
    const messages = pickClientMessages(localeCatalogs[loc], 'merchants');
    const dirHtml = renderToStaticMarkup(
      React.createElement(
        AppRouterContext.Provider,
        { value: mockRouter as never },
        React.createElement(
          IntlProvider,
          { locale: loc, messages, timeZone: 'Asia/Ho_Chi_Minh' },
          React.createElement(MerchantDirectoryExplorer, {
            initialPage: {
              items: [cleanMerchant, trapMerchant, unknownDosafeMerchant],
              matched: 3,
              offset: 0,
            },
            summary: {
              total: 3,
              official: 3,
              safe: 3,
              avgTrust: 91,
              platformCounts: { shopee: 3 },
            },
            initialRadarPayload: liveRadar,
          })
        )
      )
    );
    assert.ok(dirHtml.includes('data-testid="merchant-verified-safe-filter"'));
    const badgeMatches =
      dirHtml.match(/data-testid="merchant-verified-safe-badge"/g) ?? [];
    assert.equal(
      badgeMatches.length,
      1,
      `${loc}: only the 1 verified-safe merchant should render Verified Safe badge`
    );
    assert.ok(
      dirHtml.includes('data-testid="merchant-verified-safe-breakdown"')
    );
    assert.equal(/180[-\s]*(?:day|ng[àa]y|dn[ií])/i.test(dirHtml), false);
    assert.equal(dirHtml.includes('\u2014'), false);
    assert.equal(dirHtml.includes('\u2013'), false);
    const dirVisibleText = dirHtml.replace(/<[^>]+>/g, ' ').toLowerCase();
    for (const banned of [
      'dosafe threat risk',
      'ai review risk',
      'dual risk',
      'jreviews',
      'kiểm toán',
      'audit profile',
      'seeding',
      'dosafe.threat_intel',
    ]) {
      assert.equal(
        dirVisibleText.includes(banned),
        false,
        `${loc}: visible text must not include "${banned}"`
      );
    }

    // Filtered view renders only verified-safe merchant
    const filteredHtml = renderToStaticMarkup(
      React.createElement(
        AppRouterContext.Provider,
        { value: mockRouter as never },
        React.createElement(
          IntlProvider,
          { locale: loc, messages, timeZone: 'Asia/Ho_Chi_Minh' },
          React.createElement(MerchantDirectoryExplorer, {
            initialPage: {
              items: [cleanMerchant, trapMerchant],
              matched: 2,
              offset: 0,
            },
            summary: {
              total: 2,
              official: 2,
              safe: 2,
              avgTrust: 91,
              platformCounts: { shopee: 2 },
            },
            initialRadarPayload: liveRadar,
            initialVerifiedSafeOnly: true,
          })
        )
      )
    );
    assert.equal(filteredHtml.includes('Verified Official Mall'), true);
    assert.equal(filteredHtml.includes('Trap Merchant'), false);

    // When page 1 has 0 verified-safe stores but more pages exist, render hint inside empty state
    const paginatedHintHtml = renderToStaticMarkup(
      React.createElement(
        AppRouterContext.Provider,
        { value: mockRouter as never },
        React.createElement(
          IntlProvider,
          { locale: loc, messages, timeZone: 'Asia/Ho_Chi_Minh' },
          React.createElement(MerchantDirectoryExplorer, {
            initialPage: {
              items: [trapMerchant],
              matched: 5,
              offset: 0,
            },
            summary: {
              total: 5,
              official: 5,
              safe: 5,
              avgTrust: 90,
              platformCounts: { shopee: 5 },
            },
            initialRadarPayload: liveRadar,
            initialVerifiedSafeOnly: true,
          })
        )
      )
    );
    assert.ok(
      paginatedHintHtml.includes(
        (messages.merchants as Record<string, string>)
          .verifiedSafeMorePagesHint!.replace('{shown}', '1')
          .replace('{total}', '5')
      )
    );
  }

  // =========================================================================
  // 5. vi / en / cs key parity, placeholders, Czech plurals & zero em/en-dashes
  // =========================================================================
  for (const ns of ['watchlist', 'merchants'] as const) {
    const viNs = viMessages[ns] as Record<string, string>;
    const enNs = enMessages[ns] as Record<string, string>;
    const csNs = csMessages[ns] as Record<string, string>;
    const viKeys = Object.keys(viNs).sort();
    const enKeys = Object.keys(enNs).sort();
    const csKeys = Object.keys(csNs).sort();
    assert.deepEqual(viKeys, enKeys, `${ns}: vi/en keys must match`);
    assert.deepEqual(csKeys, enKeys, `${ns}: cs/en keys must match`);
    for (const key of enKeys) {
      const enPh = collectPlaceholders(enNs[key]!);
      assert.deepEqual(
        collectPlaceholders(viNs[key]!),
        enPh,
        `${ns}.${key}: vi placeholders must match en`
      );
      assert.deepEqual(
        collectPlaceholders(csNs[key]!),
        enPh,
        `${ns}.${key}: cs placeholders must match en`
      );
      for (const [locName, val] of [
        ['vi', viNs[key]!],
        ['en', enNs[key]!],
        ['cs', csNs[key]!],
      ] as const) {
        assert.equal(
          val.includes('\u2014') || val.includes('\u2013'),
          false,
          `${locName}.${ns}.${key} must not contain em/en-dash`
        );
      }
    }
  }

  // Czech pluralization check for comboStoresCount
  const csTranslator = createTranslator({ locale: 'cs', messages: csMessages });
  const enTranslator = createTranslator({ locale: 'en', messages: enMessages });
  assert.equal(
    csTranslator('watchlist.comboStoresCount' as never, { count: 1 } as never),
    '1 obchod'
  );
  assert.equal(
    csTranslator('watchlist.comboStoresCount' as never, { count: 3 } as never),
    '3 obchody'
  );
  assert.equal(
    csTranslator('watchlist.comboStoresCount' as never, { count: 5 } as never),
    '5 obchodů'
  );
  assert.equal(
    enTranslator('watchlist.comboStoresCount' as never, { count: 1 } as never),
    '1 store'
  );
  assert.equal(
    enTranslator('watchlist.comboStoresCount' as never, { count: 3 } as never),
    '3 stores'
  );

  // Client message scope check: shared bundle must NOT include combo* strings
  const sharedPicks = pickClientMessages(enMessages);
  const sharedWatchlistKeys = Object.keys(
    (sharedPicks.watchlist as Record<string, unknown>) ?? {}
  );
  assert.equal(
    sharedWatchlistKeys.some((k) => k.startsWith('combo')),
    false
  );

  // Source hygiene: zero em/en-dash across all changed files, and zero unbacked window claims in UI/lib & locales
  const runtimeFiles = [
    'src/components/watchlist/WatchlistComboOptimizer.tsx',
    'src/components/watchlist/WatchlistWorkspace.tsx',
    'src/components/merchants/MerchantDirectoryExplorer.tsx',
    'src/lib/merchant-trust-badge.ts',
  ];
  for (const rel of [
    ...runtimeFiles,
    'src/lib/__tests__/watchlist-combo-ui.test.ts',
  ]) {
    const content = readFileSync(path.join(webRoot, rel), 'utf8');
    assert.equal(
      content.includes('\u2014') || content.includes('\u2013'),
      false,
      `${rel} must not contain em-dash or en-dash`
    );
    if (runtimeFiles.includes(rel)) {
      assert.equal(
        /180[-\s]*(?:day|ng[àa]y|dn[ií])/i.test(content),
        false,
        `${rel} must not reference unbacked historical window claims`
      );
    }
  }
  for (const [locName, cat] of Object.entries(localeCatalogs)) {
    for (const ns of ['watchlist', 'merchants'] as const) {
      const serialized = JSON.stringify(cat[ns]);
      assert.equal(
        /180[-\s]*(?:day|ng[àa]y|dn[ií])/i.test(serialized),
        false,
        `${locName}.${ns} must not reference unbacked historical window claims`
      );
    }
  }

  // =========================================================================
  // 6. P3 UX polish fixes (#1887)
  // =========================================================================
  // 6.1 Localized fetch error fallback (HTTP status + network catch)
  assert.equal(resolveComboHttpErrorKey(429), 'comboRateLimitError');
  assert.equal(resolveComboHttpErrorKey(400), 'comboInvalidRequestError');
  assert.equal(resolveComboHttpErrorKey(500), 'comboFetchError');
  assert.equal(resolveComboHttpErrorKey(200), 'comboFetchError');
  assert.equal(
    resolveComboCatchErrorKey(new TypeError('Failed to fetch'), false),
    'comboFetchError'
  );
  assert.equal(
    resolveComboCatchErrorKey(
      new Error('NetworkError when attempting to fetch resource.'),
      false
    ),
    'comboFetchError'
  );
  assert.equal(
    resolveComboCatchErrorKey('unexpected string error', false),
    'comboFetchError'
  );
  assert.equal(
    resolveComboCatchErrorKey(
      Object.assign(new Error('Aborted'), { name: 'AbortError' }),
      false
    ),
    null
  );
  assert.equal(
    resolveComboCatchErrorKey(new TypeError('Failed to fetch'), true),
    null
  );
  const comboOptimizerSrc = readFileSync(
    path.join(webRoot, 'src/components/watchlist/WatchlistComboOptimizer.tsx'),
    'utf8'
  );
  assert.equal(
    /\.catch\([\s\S]*?err\.message/.test(comboOptimizerSrc),
    false,
    'WatchlistComboOptimizer .catch handler must never surface raw err.message'
  );

  // 6.2 Bounded-search note suppressed when both plans are null
  assert.equal(
    shouldShowComboBoundedSearchNote({
      singleStoreBest: null,
      multiStoreOptimal: null,
      diagnostics: { ...comboPayload.diagnostics, searchComplete: false },
    }),
    false
  );
  assert.equal(
    shouldShowComboBoundedSearchNote({
      singleStoreBest: comboPayload.singleStoreBest,
      multiStoreOptimal: null,
      diagnostics: { ...comboPayload.diagnostics, searchComplete: false },
    }),
    true
  );
  assert.equal(
    shouldShowComboBoundedSearchNote({
      singleStoreBest: null,
      multiStoreOptimal: comboPayload.multiStoreOptimal,
      diagnostics: { ...comboPayload.diagnostics, searchComplete: false },
    }),
    true
  );
  assert.equal(
    shouldShowComboBoundedSearchNote({
      singleStoreBest: comboPayload.singleStoreBest,
      multiStoreOptimal: comboPayload.multiStoreOptimal,
      diagnostics: { ...comboPayload.diagnostics, searchComplete: true },
    }),
    false
  );

  for (const loc of ['vi', 'en', 'cs'] as const) {
    const messages = pickClientMessages(localeCatalogs[loc], 'watchlist');
    const wlMsgs = messages.watchlist as Record<string, string>;
    const incompleteNullHtml = renderToStaticMarkup(
      React.createElement(
        AppRouterContext.Provider,
        { value: mockRouter as never },
        React.createElement(
          IntlProvider,
          { locale: loc, messages, timeZone: 'Asia/Ho_Chi_Minh' },
          React.createElement(WatchlistComboOptimizer, {
            watchedItems: [],
            catalogProducts: catalogSample,
            locale: loc,
            initialSelectedSlugs: [
              'apple-iphone-16',
              'apple-airpods-pro-2-usb-c',
            ],
            initialResult: {
              ...comboPayload,
              singleStoreBest: null,
              multiStoreOptimal: null,
              savingsVsSingleStoreVnd: 0,
              savingsVsSingleStorePct: 0,
              diagnostics: {
                ...comboPayload.diagnostics,
                searchComplete: false,
              },
            },
          })
        )
      )
    );
    assert.ok(
      incompleteNullHtml.includes('data-testid="combo-savings-summary"')
    );
    assert.ok(incompleteNullHtml.includes(wlMsgs.comboPlanBIncomplete!));
    assert.equal(
      incompleteNullHtml.includes(wlMsgs.comboBoundedSearchNote!),
      false,
      `${loc}: comboBoundedSearchNote must stay hidden when both plans are null`
    );

    const incompleteSingleHtml = renderToStaticMarkup(
      React.createElement(
        AppRouterContext.Provider,
        { value: mockRouter as never },
        React.createElement(
          IntlProvider,
          { locale: loc, messages, timeZone: 'Asia/Ho_Chi_Minh' },
          React.createElement(WatchlistComboOptimizer, {
            watchedItems: [],
            catalogProducts: catalogSample,
            locale: loc,
            initialSelectedSlugs: [
              'apple-iphone-16',
              'apple-airpods-pro-2-usb-c',
            ],
            initialResult: {
              ...comboPayload,
              multiStoreOptimal: null,
              savingsVsSingleStoreVnd: 0,
              savingsVsSingleStorePct: 0,
              diagnostics: {
                ...comboPayload.diagnostics,
                searchComplete: false,
              },
            },
          })
        )
      )
    );
    assert.ok(
      incompleteSingleHtml.includes(wlMsgs.comboBoundedSearchNote!),
      `${loc}: comboBoundedSearchNote must show when at least one plan exists`
    );
  }

  // 6.3 Preserve initialSkippedUrlRef on mount no-op sync, clear on URL change or popstate
  const initialKey = buildComboCartApiUrl({
    items: ['apple-iphone-16', 'apple-airpods-pro-2-usb-c'],
    officialOnly: false,
    minTrust: 80,
    maxStores: 3,
    shippingVnd: 0,
  });
  const changedKey = buildComboCartApiUrl({
    items: ['apple-iphone-16', 'apple-airpods-pro-2-usb-c'],
    officialOnly: true,
    minTrust: 90,
    maxStores: 2,
    shippingVnd: 30_000,
  });
  assert.equal(
    resolveComboUrlSyncDecision({
      initialSkippedUrl: initialKey,
      nextUrlKey: initialKey,
      allowReset: false,
    }),
    'skip_initial'
  );
  assert.equal(
    resolveComboUrlSyncDecision({
      initialSkippedUrl: initialKey,
      nextUrlKey: changedKey,
      allowReset: false,
    }),
    'apply'
  );
  assert.equal(
    resolveComboUrlSyncDecision({
      initialSkippedUrl: initialKey,
      nextUrlKey: initialKey,
      allowReset: true,
    }),
    'apply'
  );
  assert.equal(
    resolveComboUrlSyncDecision({
      initialSkippedUrl: null,
      nextUrlKey: initialKey,
      allowReset: false,
    }),
    'apply'
  );

  // 6.4 Per-card <details> breakdown expansion Set<string> helper
  const s0 = new Set<string>();
  const s1 = updateOpenSafeDetailsIds(s0, 'm-1', true);
  assert.deepEqual([...s0], []);
  assert.deepEqual([...s1], ['m-1']);
  const s2 = updateOpenSafeDetailsIds(s1, 'm-2', true);
  assert.deepEqual([...s1], ['m-1']);
  assert.deepEqual([...s2], ['m-1', 'm-2']);
  assert.equal(s2.has('m-1') && s2.has('m-2'), true);
  assert.equal(updateOpenSafeDetailsIds(s2, 'm-2', true), s2);
  const s3 = updateOpenSafeDetailsIds(s2, 'm-1', false);
  assert.deepEqual([...s3], ['m-2']);
  assert.equal(updateOpenSafeDetailsIds(s3, 'm-missing', false), s3);
  const s4 = updateOpenSafeDetailsIds(s3, 'm-2', false);
  assert.deepEqual([...s4], []);

  // 6.5 Guard empty rowsToExport in handleCopyMerchantsMarkdown (Safari ClipboardItem + fallback)
  const unhandledRejections: unknown[] = [];
  const onUnhandled = (reason: unknown) => {
    unhandledRejections.push(reason);
  };
  process.on('unhandledRejection', onUnhandled);
  try {
    // 6.5a Safari ClipboardItem path with non-empty rows: synchronous clipboard.write call before fetch resolves
    let resolveRows!: (rows: readonly MerchantDirectoryExplorerItem[]) => void;
    let writeCalledSync = false;
    let buildMdCalls = 0;
    const writtenItems: Array<{ blobPromise: Promise<Blob> }> = [];
    const safariClipboard = {
      async write(items: Array<{ blobPromise: Promise<Blob> }>) {
        assert.equal(
          this,
          safariClipboard,
          'clipboard.write must be called with clipboard as receiver (this)'
        );
        writeCalledSync = true;
        writtenItems.push(...items);
        await Promise.all(items.map((item) => item.blobPromise));
      },
    };
    const safariSuccessPromise = copyMerchantsMarkdownWithClipboard({
      matchedCount: 2,
      fetchAllMatching: () =>
        new Promise<readonly MerchantDirectoryExplorerItem[]>((resolve) => {
          resolveRows = resolve;
        }),
      buildMarkdown: (rows) => {
        buildMdCalls += 1;
        return `# Export (${rows.length})`;
      },
      createClipboardItem: (blobPromise) => ({ blobPromise }),
      clipboard: safariClipboard,
    });
    assert.equal(
      writeCalledSync,
      true,
      'Safari ClipboardItem path must call clipboard.write synchronously during click gesture'
    );
    resolveRows([cleanMerchant]);
    assert.equal(await safariSuccessPromise, true);
    assert.equal(buildMdCalls, 1);
    assert.equal(writtenItems.length, 1);
    assert.equal(
      await (await writtenItems[0]!.blobPromise).text(),
      '# Export (1)'
    );

    // 6.5b Safari ClipboardItem path when verifiedSafeOnly reduces rowsToExport to []
    let emptySafariBuildCalls = 0;
    const emptySafariItems: Array<{ blobPromise: Promise<Blob> }> = [];
    const safariEmptyOk = await copyMerchantsMarkdownWithClipboard({
      matchedCount: 5,
      fetchAllMatching: async () => [],
      buildMarkdown: () => {
        emptySafariBuildCalls += 1;
        return 'HEADER_ONLY';
      },
      createClipboardItem: (blobPromise) => ({ blobPromise }),
      clipboard: {
        write: async (items) => {
          emptySafariItems.push(...items);
          await Promise.all(items.map((item) => item.blobPromise));
        },
      },
    });
    assert.equal(safariEmptyOk, false);
    assert.equal(emptySafariBuildCalls, 0);
    assert.equal(emptySafariItems.length, 1);
    await assert.rejects(emptySafariItems[0]!.blobPromise, {
      name: 'EmptyMerchantExportError',
    });

    // 6.5c Safari early clipboard refusal before fetchAllMatching resolves to [] leaves zero unhandled rejections
    let resolveDelayedEmpty!: (
      rows: readonly MerchantDirectoryExplorerItem[]
    ) => void;
    const earlyRefusalOk = await copyMerchantsMarkdownWithClipboard({
      matchedCount: 5,
      fetchAllMatching: () =>
        new Promise<readonly MerchantDirectoryExplorerItem[]>((resolve) => {
          resolveDelayedEmpty = resolve;
        }),
      buildMarkdown: () => 'SHOULD_NOT_RUN',
      createClipboardItem: (blobPromise) => ({ blobPromise }),
      clipboard: {
        write: async () => {
          throw new Error('Clipboard permission denied');
        },
      },
    });
    assert.equal(earlyRefusalOk, false);
    resolveDelayedEmpty([]);
    await new Promise((resolve) => setTimeout(resolve, 20));

    // 6.5d writeText fallback when rowsToExport is empty: neither buildMarkdown nor writeText runs
    let fallbackBuildCalls = 0;
    const emptyFallbackTexts: string[] = [];
    const fallbackEmptyOk = await copyMerchantsMarkdownWithClipboard({
      matchedCount: 5,
      fetchAllMatching: async () => [],
      buildMarkdown: () => {
        fallbackBuildCalls += 1;
        return 'HEADER_ONLY';
      },
      clipboard: {
        writeText: async (text) => {
          emptyFallbackTexts.push(text);
        },
      },
    });
    assert.equal(fallbackEmptyOk, false);
    assert.equal(fallbackBuildCalls, 0);
    assert.deepEqual(emptyFallbackTexts, []);

    // 6.5e writeText fallback when rowsToExport is non-empty
    const nonEmptyFallbackTexts: string[] = [];
    const fallbackClipboard = {
      async writeText(text: string) {
        assert.equal(
          this,
          fallbackClipboard,
          'clipboard.writeText must be called with clipboard as receiver (this)'
        );
        nonEmptyFallbackTexts.push(text);
      },
    };
    const fallbackSuccessOk = await copyMerchantsMarkdownWithClipboard({
      matchedCount: 1,
      fetchAllMatching: async () => [cleanMerchant],
      buildMarkdown: (rows) => `# Export (${rows.length})`,
      clipboard: fallbackClipboard,
    });
    assert.equal(fallbackSuccessOk, true);
    assert.deepEqual(nonEmptyFallbackTexts, ['# Export (1)']);

    // 6.5f matchedCount === 0 or fetch rejection
    let zeroFetchCalls = 0;
    assert.equal(
      await copyMerchantsMarkdownWithClipboard({
        matchedCount: 0,
        fetchAllMatching: async () => {
          zeroFetchCalls += 1;
          return [cleanMerchant];
        },
        buildMarkdown: () => 'NOPE',
        clipboard: { writeText: async () => {} },
      }),
      false
    );
    assert.equal(zeroFetchCalls, 0);

    assert.equal(
      await copyMerchantsMarkdownWithClipboard({
        matchedCount: 3,
        fetchAllMatching: async () => {
          throw new Error('Network error');
        },
        buildMarkdown: () => 'NOPE',
        clipboard: { writeText: async () => {} },
      }),
      false
    );
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.deepEqual(unhandledRejections, []);
  } finally {
    process.off('unhandledRejection', onUnhandled);
  }

  // =========================================================================
  // 7. 8D.2 Cross-Feature Combo CTAs & Watchlist Combo OG PNG Gating Guards
  // =========================================================================
  // 7.1 buildWatchlistComboHref dedupe, cap, and safety bounds
  assert.equal(
    buildWatchlistComboHref([
      'apple-iphone-16',
      'APPLE-IPHONE-16',
      'apple-airpods-pro-2-usb-c',
      '__proto__',
      's3',
      's4',
      's5',
      's6',
    ]),
    '/watchlist?items=apple-iphone-16,apple-airpods-pro-2-usb-c,s3,s4,s5'
  );
  assert.equal(buildWatchlistComboHref(['single-only']), null);
  assert.equal(
    buildWatchlistComboHref(['single-only'], { minItems: 1 }),
    '/watchlist?items=single-only'
  );

  // 7.2 Locale key parity & zero em/en-dash for compare + productDetail CTA keys
  for (const ns of ['compare', 'productDetail'] as const) {
    const viNs = viMessages[ns] as Record<string, string>;
    const enNs = enMessages[ns] as Record<string, string>;
    const csNs = csMessages[ns] as Record<string, string>;
    assert.deepEqual(
      Object.keys(viNs).sort(),
      Object.keys(enNs).sort(),
      `${ns}: vi/en keys must match`
    );
    assert.deepEqual(
      Object.keys(csNs).sort(),
      Object.keys(enNs).sort(),
      `${ns}: cs/en keys must match`
    );
  }
  for (const [locName, cat] of Object.entries(localeCatalogs)) {
    for (const [ns, keys] of [
      ['compare', ['trayComboCartBtn', 'comboCartBtn']],
      ['productDetail', ['comboCartBtn']],
      [
        'watchlist',
        [
          'comboExportOgPngBtn',
          'comboExportOgPngTitle',
          'comboOgInvalidMinTrustHint',
          'comboOgSnapMinTrustBtn',
          'comboOgInvalidShippingHint',
        ],
      ],
    ] as const) {
      const nsObj = cat[ns] as Record<string, string>;
      for (const k of keys) {
        const val = nsObj[k];
        assert.ok(val && val.trim().length > 0, `${locName}.${ns}.${k}`);
        assert.equal(
          val.includes('\u2014') || val.includes('\u2013'),
          false,
          `${locName}.${ns}.${k} must not contain em/en-dash`
        );
      }
    }
  }

  // 7.3 All 3 UI gating guards for Combo OG PNG export
  const syncedComboResult: ComboCartApiPayload = {
    ...comboPayload,
    query: {
      items: ['apple-iphone-16', 'apple-airpods-pro-2-usb-c'],
      officialOnly: false,
      minTrust: 80,
      maxStores: 3,
      shippingVnd: 30_000,
    },
    items: comboPayload.items.slice(0, 2),
    missingSlugs: [],
    uncoveredSlugs: [],
  };
  const syncedUiState = {
    items: ['apple-iphone-16', 'apple-airpods-pro-2-usb-c'],
    officialOnly: false,
    minTrust: 80,
    maxStores: 3,
    shippingVnd: 30_000,
  };
  assert.equal(
    doesComboResultMatchQueryState(syncedComboResult, syncedUiState),
    true
  );
  assert.equal(
    doesComboResultMatchQueryState(syncedComboResult, {
      ...syncedUiState,
      shippingVnd: 15_000,
    }),
    false
  );

  // Guard 1: enabled when synced + valid; disabled when loading, error, missing, or stale
  const okExport = evaluateComboOgExportEligibility({
    state: syncedUiState,
    loading: false,
    fetchError: null,
    result: syncedComboResult,
    locale: 'vi',
  });
  assert.equal(okExport.canExport, true);
  assert.equal(
    okExport.downloadUrl,
    '/api/v1/rate/og?type=combo&items=apple-iphone-16%2Capple-airpods-pro-2-usb-c&officialOnly=0&minTrust=80&maxStores=3&shippingVnd=30000&locale=vi&format=social&download=1'
  );
  assert.equal(
    evaluateComboOgExportEligibility({
      state: syncedUiState,
      loading: true,
      fetchError: null,
      result: syncedComboResult,
      locale: 'vi',
    }).canExport,
    false
  );
  assert.equal(
    evaluateComboOgExportEligibility({
      state: syncedUiState,
      loading: false,
      fetchError: 'Network error',
      result: syncedComboResult,
      locale: 'vi',
    }).canExport,
    false
  );
  assert.equal(
    evaluateComboOgExportEligibility({
      state: { ...syncedUiState, officialOnly: true },
      loading: false,
      fetchError: null,
      result: syncedComboResult,
      locale: 'vi',
    }).canExport,
    false
  );
  assert.equal(
    evaluateComboOgExportEligibility({
      state: syncedUiState,
      loading: false,
      fetchError: null,
      result: { ...syncedComboResult, missingSlugs: ['missing-item'] },
      locale: 'vi',
    }).canExport,
    false
  );
  assert.equal(
    evaluateComboOgExportEligibility({
      state: syncedUiState,
      loading: false,
      fetchError: null,
      result: {
        ...syncedComboResult,
        items: [
          syncedComboResult.items[0]!,
          { ...syncedComboResult.items[1]!, found: false },
        ],
      },
      locale: 'vi',
    }).canExport,
    false
  );

  // Guard 2: minTrust must be multiple of 5 in 0..100; shippingVnd must be in 8 CDN presets
  for (const preset of OG_COMBO_SHIPPING_PRESETS) {
    assert.equal(
      evaluateComboOgExportEligibility({
        state: { ...syncedUiState, shippingVnd: preset },
        loading: false,
        fetchError: null,
        result: {
          ...syncedComboResult,
          query: { ...syncedComboResult.query, shippingVnd: preset },
        },
        locale: 'en',
      }).canExport,
      true,
      `shipping preset ${preset} must be eligible`
    );
  }
  const oddTrustEval = evaluateComboOgExportEligibility({
    state: { ...syncedUiState, minTrust: 81 },
    loading: false,
    fetchError: null,
    result: {
      ...syncedComboResult,
      query: { ...syncedComboResult.query, minTrust: 81 },
    },
    locale: 'vi',
  });
  assert.equal(oddTrustEval.canExport, false);
  assert.equal(oddTrustEval.minTrustValid, false);

  const offPresetShipEval = evaluateComboOgExportEligibility({
    state: { ...syncedUiState, shippingVnd: 12_345 },
    loading: false,
    fetchError: null,
    result: {
      ...syncedComboResult,
      query: { ...syncedComboResult.query, shippingVnd: 12_345 },
    },
    locale: 'vi',
  });
  assert.equal(offPresetShipEval.canExport, false);
  assert.equal(offPresetShipEval.shippingPresetValid, false);

  // Guard 3 SSR checks: enabled button, disabled + hint on minTrust=81 / shippingVnd=12345 / stale query
  for (const loc of ['vi', 'en', 'cs'] as const) {
    const messages = pickClientMessages(localeCatalogs[loc], 'watchlist');
    const wlMsgs = messages.watchlist as Record<string, string>;

    const enabledHtml = renderToStaticMarkup(
      React.createElement(
        AppRouterContext.Provider,
        { value: mockRouter as never },
        React.createElement(
          IntlProvider,
          { locale: loc, messages, timeZone: 'Asia/Ho_Chi_Minh' },
          React.createElement(WatchlistComboOptimizer, {
            watchedItems: [],
            catalogProducts: catalogSample,
            locale: loc,
            initialSelectedSlugs: [
              'apple-iphone-16',
              'apple-airpods-pro-2-usb-c',
            ],
            initialOptions: {
              officialOnly: false,
              minTrust: 80,
              maxStores: 3,
              shippingVnd: 30_000,
            },
            initialResult: syncedComboResult,
          })
        )
      )
    );
    const enabledBtnMatch = enabledHtml.match(
      /<button\b[^>]*data-testid="combo-export-og-png-btn"[^>]*>/
    );
    assert.ok(enabledBtnMatch, `${loc}: PNG export button must render`);
    assert.equal(
      /\bdisabled\b/.test(enabledBtnMatch![0]),
      false,
      `${loc}: synced preset state must enable PNG export button`
    );
    assert.equal(
      enabledHtml.includes('data-testid="combo-og-gating-hint"'),
      false
    );
    for (const banned of [
      'radar',
      'audit',
      'kiểm toán',
      'kiểm định',
      'seeding',
    ]) {
      assert.equal(
        enabledHtml.toLowerCase().includes(banned),
        false,
        `${loc}: WatchlistComboOptimizer PNG controls must not contain "${banned}"`
      );
    }

    const oddTrustHtml = renderToStaticMarkup(
      React.createElement(
        AppRouterContext.Provider,
        { value: mockRouter as never },
        React.createElement(
          IntlProvider,
          { locale: loc, messages, timeZone: 'Asia/Ho_Chi_Minh' },
          React.createElement(WatchlistComboOptimizer, {
            watchedItems: [],
            catalogProducts: catalogSample,
            locale: loc,
            initialSelectedSlugs: [
              'apple-iphone-16',
              'apple-airpods-pro-2-usb-c',
            ],
            initialOptions: { minTrust: 81, shippingVnd: 30_000 },
            initialResult: {
              ...syncedComboResult,
              query: { ...syncedComboResult.query, minTrust: 81 },
            },
          })
        )
      )
    );
    const oddTrustBtnMatch = oddTrustHtml.match(
      /<button\b[^>]*data-testid="combo-export-og-png-btn"[^>]*>/
    );
    assert.ok(oddTrustBtnMatch && /\bdisabled\b/.test(oddTrustBtnMatch[0]));
    assert.ok(oddTrustHtml.includes('data-testid="combo-og-gating-hint"'));
    assert.ok(
      oddTrustHtml.includes('data-testid="combo-og-snap-mintrust-btn"')
    );
    assert.ok(
      oddTrustHtml.includes(
        wlMsgs.comboOgInvalidMinTrustHint!.replace('{minTrust}', '81')
      )
    );

    const offPresetHtml = renderToStaticMarkup(
      React.createElement(
        AppRouterContext.Provider,
        { value: mockRouter as never },
        React.createElement(
          IntlProvider,
          { locale: loc, messages, timeZone: 'Asia/Ho_Chi_Minh' },
          React.createElement(WatchlistComboOptimizer, {
            watchedItems: [],
            catalogProducts: catalogSample,
            locale: loc,
            initialSelectedSlugs: [
              'apple-iphone-16',
              'apple-airpods-pro-2-usb-c',
            ],
            initialOptions: { minTrust: 80, shippingVnd: 12_345 },
            initialResult: {
              ...syncedComboResult,
              query: { ...syncedComboResult.query, shippingVnd: 12_345 },
            },
          })
        )
      )
    );
    const offPresetBtnMatch = offPresetHtml.match(
      /<button\b[^>]*data-testid="combo-export-og-png-btn"[^>]*>/
    );
    assert.ok(offPresetBtnMatch && /\bdisabled\b/.test(offPresetBtnMatch[0]));
    assert.ok(offPresetHtml.includes('data-testid="combo-og-gating-hint"'));
    assert.ok(
      offPresetHtml.includes('data-testid="combo-og-shipping-preset-0"')
    );
    assert.ok(
      offPresetHtml.includes('data-testid="combo-og-shipping-preset-30000"')
    );
    assert.ok(
      offPresetHtml.includes(`aria-label="${formatPriceVnd(0, loc)}"`),
      `${loc}: zero shipping preset chip must carry localized aria-label`
    );
  }

  // 7.4 Source wiring & IntentLink (prefetch=false until intent) checks across all 5 categories & compare components
  const pdvSrc = readFileSync(
    path.join(webRoot, 'src/app/[locale]/smartphones/[slug]/page.tsx'),
    'utf8'
  );
  assert.match(
    pdvSrc,
    /<IntentLink[\s\S]{0,160}href=\{comboCartHref\}/,
    'ProductDetailView must use IntentLink for combo CTA (prefetch=false until intent)'
  );
  for (const cat of ['laptops', 'tablets', 'smartwatches', 'earbuds']) {
    const catSrc = readFileSync(
      path.join(webRoot, `src/app/[locale]/${cat}/[slug]/page.tsx`),
      'utf8'
    );
    assert.ok(
      catSrc.includes('ProductDetailView'),
      `${cat}/[slug]/page.tsx must render shared ProductDetailView`
    );
  }
  for (const rel of [
    'src/components/compare/CompareTrayBarContent.tsx',
    'src/components/compare/CompareWorkspace.tsx',
    'src/components/compare/VersusInteractiveScoreboard.tsx',
  ]) {
    const src = readFileSync(path.join(webRoot, rel), 'utf8');
    assert.match(
      src,
      /<IntentLink[\s\S]{0,160}href=\{comboCartHref\}/,
      `${rel} must use IntentLink for combo CTA (prefetch=false until intent)`
    );
  }

  // 7.5 Retail ingestion platform display labels & Vietnamese lang="vi" tag (#1923)
  const retailPlatformCases: Array<readonly [string, string, string, boolean]> =
    [
      ['avakids', '  AVAKids ', 'AVAKids', false],
      ['pharmacity', ' Pharmacity', 'Pharmacity', false],
      ['kidsplaza', 'KidsPlaza ', 'Kids Plaza', false],
      ['concung', ' CONCUNG ', 'Con Cưng', true],
    ];
  for (const [
    platformKey,
    rawPlatformVariant,
    displayLabel,
    isVietnameseName,
  ] of retailPlatformCases) {
    const templateGroup = comboPayload.multiStoreOptimal!.storeGroups[0]!;
    const retailPayload: ComboCartApiPayload = {
      ...comboPayload,
      singleStoreBest: {
        ...comboPayload.singleStoreBest!,
        storeGroups: [
          {
            ...templateGroup,
            storeKey: `store-${platformKey}`,
            merchantId: `store-${platformKey}`,
            merchantName: `${displayLabel} Official`,
            platform: rawPlatformVariant,
            items: templateGroup.items.map((item) => ({
              ...item,
              platform: rawPlatformVariant,
              offerUrl: `https://${platformKey}.vn/item`,
            })),
            trustBadge: {
              ...templateGroup.trustBadge,
              platform: rawPlatformVariant,
            },
          },
        ],
      },
      multiStoreOptimal: null,
    };
    const retailLiveDeals: Record<string, LiveWatchlistDeal> = {
      'apple-iphone-16': {
        slug: 'apple-iphone-16',
        product_href: '/smartphones/apple-iphone-16',
        current_min_price: 18_500_000,
        current_max_price: 20_500_000,
        merchant_count: 1,
        platform_count: 1,
        offer_platforms: [rawPlatformVariant],
        best_offer: {
          id: `best-${platformKey}`,
          title: 'iPhone 16',
          price: 18_500_000,
          original_price: 20_500_000,
          url: `https://${platformKey}.vn/item`,
          platform: rawPlatformVariant,
          merchant_name: `${displayLabel} Official`,
          is_official_mall: true,
        },
      },
    };
    const watchedSample = [
      {
        slug: 'apple-iphone-16',
        name: 'Apple iPhone 16',
        brand: 'Apple',
        categoryPath: '/smartphones',
        thumbnail: null,
        priceWhenAdded: 19_000_000,
        targetPrice: 18_000_000,
        addedAt: '2026-11-26T00:00:00.000Z',
      },
    ];
    for (const loc of ['vi', 'en', 'cs'] as const) {
      const messages = pickClientMessages(localeCatalogs[loc], 'watchlist');
      const comboHtml = renderToStaticMarkup(
        React.createElement(
          AppRouterContext.Provider,
          { value: mockRouter as never },
          React.createElement(
            IntlProvider,
            { locale: loc, messages, timeZone: 'Asia/Ho_Chi_Minh' },
            React.createElement(WatchlistComboOptimizer, {
              watchedItems: [],
              catalogProducts: catalogSample,
              locale: loc,
              initialSelectedSlugs: [
                'apple-iphone-16',
                'apple-airpods-pro-2-usb-c',
              ],
              initialOptions: {
                officialOnly: false,
                minTrust: 80,
                maxStores: 3,
                shippingVnd: 30_000,
              },
              initialResult: retailPayload,
            })
          )
        )
      );
      const workspaceHtml = renderToStaticMarkup(
        React.createElement(
          AppRouterContext.Provider,
          { value: mockRouter as never },
          React.createElement(
            IntlProvider,
            { locale: loc, messages, timeZone: 'Asia/Ho_Chi_Minh' },
            React.createElement(WatchlistWorkspace, {
              catalogProducts: catalogSample,
              locale: loc,
              initialItems: watchedSample,
              initialLiveDeals: retailLiveDeals,
            })
          )
        )
      );
      for (const [surface, html] of [
        ['WatchlistComboOptimizer', comboHtml],
        ['WatchlistWorkspace', workspaceHtml],
      ] as const) {
        if (loc !== 'vi' && isVietnameseName) {
          assert.ok(
            html.includes(`lang="vi">${displayLabel}<`),
            `${loc} ${surface}: expected lang="vi" on ${displayLabel} badge`
          );
        } else {
          assert.ok(
            html.includes(`>${displayLabel}<`),
            `${loc} ${surface}: expected ${displayLabel} badge`
          );
          assert.equal(
            html.includes(`lang="vi">${displayLabel}<`),
            false,
            `${loc} ${surface}: ${displayLabel} must not set lang="vi"`
          );
        }
      }
    }
  }

  console.warn('✅ All F8 combo cart UI & verified safe merchant tests passed');
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
