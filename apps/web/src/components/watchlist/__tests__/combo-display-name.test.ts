import assert from 'node:assert/strict';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { NextIntlClientProvider } from 'next-intl';
import {
  AppRouterContext,
  type AppRouterInstance,
} from 'next/dist/shared/lib/app-router-context.shared-runtime';
import type { MasterProduct } from '@repo/shared-data';

import csMessages from '../../../../locales/cs.json';
import enMessages from '../../../../locales/en.json';
import viMessages from '../../../../locales/vi.json';
import { pickClientMessages } from '../../../lib/client-messages';
import WatchlistComboOptimizer, {
  buildComboCartApiUrl,
  resolveComboApiItemDisplayName,
  type ComboCartApiPayload,
  type ComboCartQueryState,
} from '../WatchlistComboOptimizer';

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
  vi: viMessages as unknown as Record<string, unknown>,
  en: enMessages as unknown as Record<string, unknown>,
  cs: csMessages as unknown as Record<string, unknown>,
} as const;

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
    brand: 'Samsung',
    model: name,
    category_id: 'cat-tvs',
    status: 'published',
    min_price: minPrice,
    max_price: minPrice + 2_000_000,
    merchant_count: 3,
    user_rating_weighted: 4.7,
    metadata: { category_slug: 'tvs' },
  } as unknown as MasterProduct;
}

function testBuildComboCartApiUrl() {
  const state: ComboCartQueryState = {
    items: ['tivi-samsung-55', 'tai-nghe-sony-xm5'],
    officialOnly: true,
    minTrust: 85,
    maxStores: 2,
    shippingVnd: 30_000,
  };

  const baseUrl =
    '/api/v1/rate/combo-cart?items=tivi-samsung-55%2Ctai-nghe-sony-xm5&officialOnly=1&minTrust=85&maxStores=2&shippingVnd=30000';

  // 1-arg call and empty/whitespace locale must omit `locale` param for backwards compatibility
  assert.equal(buildComboCartApiUrl(state), baseUrl);
  assert.equal(buildComboCartApiUrl(state, undefined), baseUrl);
  assert.equal(buildComboCartApiUrl(state, ''), baseUrl);
  assert.equal(buildComboCartApiUrl(state, '   '), baseUrl);

  // Explicit locales append normalized `locale` param
  assert.equal(buildComboCartApiUrl(state, 'vi'), `${baseUrl}&locale=vi`);
  assert.equal(buildComboCartApiUrl(state, 'en'), `${baseUrl}&locale=en`);
  assert.equal(buildComboCartApiUrl(state, 'cs'), `${baseUrl}&locale=cs`);
  assert.equal(buildComboCartApiUrl(state, 'en-US'), `${baseUrl}&locale=en`);
  assert.equal(buildComboCartApiUrl(state, 'cs_CZ'), `${baseUrl}&locale=cs`);
  assert.equal(buildComboCartApiUrl(state, 'invalid'), `${baseUrl}&locale=vi`);
}

function testResolveComboApiItemDisplayName() {
  for (const loc of ['vi', 'en', 'cs'] as const) {
    // 1. `display_name` wins over `displayNames[loc]`, `fallbackName`, and `name`
    assert.equal(
      resolveComboApiItemDisplayName(
        {
          name: 'Raw DB Product Name',
          display_name: `  Localized Primary (${loc})  `,
          displayNames: {
            vi: 'Fallback VI Map',
            en: 'Fallback EN Map',
            cs: 'Fallback CS Map',
          },
        },
        loc,
        'Catalog Fallback Name'
      ),
      `Localized Primary (${loc})`
    );

    // 2. Empty/whitespace `display_name` falls back to `displayNames[loc]`
    assert.equal(
      resolveComboApiItemDisplayName(
        {
          name: 'Raw DB Product Name',
          display_name: '   ',
          displayNames: {
            vi: '  Map VI Name  ',
            en: '  Map EN Name  ',
            cs: '  Map CS Name  ',
          },
        },
        loc,
        'Catalog Fallback Name'
      ),
      `Map ${loc.toUpperCase()} Name`
    );

    // 3. Missing/blank `display_name` and `displayNames[loc]` falls back to `fallbackName`
    assert.equal(
      resolveComboApiItemDisplayName(
        {
          name: 'Raw DB Product Name',
          displayNames: {
            vi: '   ',
            en: '',
            cs: '   ',
          },
        },
        loc,
        '  Catalog Fallback Name  '
      ),
      'Catalog Fallback Name'
    );

    // 4. All optional overrides empty/absent falls back to `item.name`
    assert.equal(
      resolveComboApiItemDisplayName(
        {
          name: 'Raw DB Product Name',
          display_name: '',
        },
        loc,
        '   '
      ),
      'Raw DB Product Name'
    );
  }
}

function testSsrPrefersDisplayNameWithoutDisplayNames() {
  const rawNameA = 'RAW_INTERNAL_TIVI_SAMSUNG_55_CHINH_HANG';
  const rawNameB = 'RAW_INTERNAL_SONY_XM5_GIA_SOC';
  const rawNameC = 'RAW_INTERNAL_UNCOVERED_SOUNDBAR';

  const localizedByLocale = {
    vi: {
      a: 'Tivi Samsung 55 inch 4K',
      b: 'Tai nghe Sony WH-1000XM5',
      c: 'Loa thanh Samsung HW-Q990D',
    },
    en: {
      a: 'Samsung 55" 4K TV',
      b: 'Sony WH-1000XM5 Headphones',
      c: 'Samsung HW-Q990D Soundbar',
    },
    cs: {
      a: 'Televize Samsung 55" 4K',
      b: 'Sluchatka Sony WH-1000XM5',
      c: 'Soundbar Samsung HW-Q990D',
    },
  } as const;

  const catalogSample = [
    makeCatalogProduct('p-tv', 'tivi-samsung-55', rawNameA, 12_500_000),
    makeCatalogProduct('p-hp', 'tai-nghe-sony-xm5', rawNameB, 6_800_000),
  ];

  for (const loc of ['vi', 'en', 'cs'] as const) {
    const localized = localizedByLocale[loc];
    const payload: ComboCartApiPayload = {
      query: {
        items: ['tivi-samsung-55', 'tai-nghe-sony-xm5', 'loa-soundbar-q990d'],
        officialOnly: false,
        minTrust: 80,
        maxStores: 3,
        shippingVnd: 30_000,
      },
      items: [
        {
          requestedSlug: 'tivi-samsung-55',
          resolvedSlug: 'tivi-samsung-55',
          itemSlug: 'tivi-samsung-55',
          masterProductId: 'm-tv',
          name: rawNameA,
          display_name: localized.a,
          brand: 'Samsung',
          categorySlug: 'tvs',
          productHref: '/tvs/tivi-samsung-55',
          sizeRequired: false,
          retiredVariant: false,
          found: true,
          offerCount: 2,
        },
        {
          requestedSlug: 'tai-nghe-sony-xm5',
          resolvedSlug: 'tai-nghe-sony-xm5',
          itemSlug: 'tai-nghe-sony-xm5',
          masterProductId: 'm-hp',
          name: rawNameB,
          display_name: localized.b,
          brand: 'Sony',
          categorySlug: 'earbuds',
          productHref: '/earbuds/tai-nghe-sony-xm5',
          sizeRequired: false,
          retiredVariant: false,
          found: true,
          offerCount: 2,
        },
        {
          requestedSlug: 'loa-soundbar-q990d',
          resolvedSlug: 'loa-soundbar-q990d',
          itemSlug: 'loa-soundbar-q990d',
          masterProductId: 'm-sb',
          name: rawNameC,
          display_name: localized.c,
          brand: 'Samsung',
          categorySlug: 'speakers',
          productHref: '/speakers/loa-soundbar-q990d',
          sizeRequired: false,
          retiredVariant: false,
          found: true,
          offerCount: 0,
        },
      ],
      missingSlugs: [],
      singleStoreBest: {
        kind: 'single_store',
        distinctStoreCount: 1,
        itemsSubtotalVnd: 19_300_000,
        shippingVnd: 30_000,
        totalVnd: 19_330_000,
        allOfficial: true,
        avgTrustScore: 92,
        allocations: [],
        storeGroups: [
          {
            storeKey: 'store-1',
            merchantId: 'store-1',
            merchantName: 'Flagship Store',
            platform: 'shopee',
            isOfficial: true,
            riskScore: 6,
            trustScore: 92,
            itemCount: 2,
            itemsSubtotalVnd: 19_300_000,
            shippingVnd: 30_000,
            storeTotalVnd: 19_330_000,
            items: [
              {
                itemSlug: 'tivi-samsung-55',
                itemName: rawNameA,
                // Omit alloc.display_name to verify fallback to productNameBySlug from item.display_name
                offerId: 'o1',
                offerTitle: 'Offer TV',
                offerUrl: 'https://shopee.vn/tv',
                platform: 'shopee',
                storeKey: 'store-1',
                merchantId: 'store-1',
                merchantName: 'Flagship Store',
                isOfficial: true,
                riskScore: 6,
                trustScore: 92,
                priceVnd: 12_500_000,
              },
              {
                itemSlug: 'tai-nghe-sony-xm5',
                itemName: rawNameB,
                display_name: localized.b,
                offerId: 'o2',
                offerTitle: 'Offer Headphones',
                offerUrl: 'https://shopee.vn/xm5',
                platform: 'shopee',
                storeKey: 'store-1',
                merchantId: 'store-1',
                merchantName: 'Flagship Store',
                isOfficial: true,
                riskScore: 6,
                trustScore: 92,
                priceVnd: 6_800_000,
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
                combinedTrustScore: 92,
                isOfficial: true,
                offerCount: 10,
                activeFakeDiscountCount: 0,
              },
              storeKey: 'store-1',
              merchantId: 'store-1',
              merchantName: 'Flagship Store',
              platform: 'shopee',
              auditScope: 'merchant_wide',
              cartOfferCount: 2,
              cartFakeDiscountCount: 0,
            },
          },
        ],
      },
      multiStoreOptimal: null,
      savingsVsSingleStoreVnd: 0,
      savingsVsSingleStorePct: 0,
      cheapestPerItemSubtotalVnd: 19_300_000,
      uncoveredSlugs: ['loa-soundbar-q990d'],
      merchantBadges: [],
      diagnostics: {
        itemCount: 3,
        maxStores: 3,
        minTrust: 80,
        officialOnly: false,
        shippingVndPerOrder: 30_000,
        searchNodesVisited: 4,
        maxSearchNodes: 50_000,
        nodeCapReached: false,
        candidateCapPerItem: 14,
        candidateTrimmed: false,
        searchComplete: true,
        itemDiagnostics: [],
      },
    };

    const messages = pickClientMessages(localeCatalogs[loc], 'watchlist');
    const html = renderToStaticMarkup(
      React.createElement(
        AppRouterContext.Provider,
        { value: mockRouter },
        React.createElement(
          IntlProvider,
          { locale: loc, messages, timeZone: 'Asia/Ho_Chi_Minh' },
          React.createElement(WatchlistComboOptimizer, {
            watchedItems: [],
            catalogProducts: catalogSample,
            locale: loc,
            initialSelectedSlugs: [
              'tivi-samsung-55',
              'tai-nghe-sony-xm5',
              'loa-soundbar-q990d',
            ],
            initialOptions: { shippingVnd: 30_000 },
            initialResult: payload,
          })
        )
      )
    );

    const chipsSection =
      html.match(
        /<div[^>]*data-testid="combo-selected-chips"[^>]*>[\s\S]*?<\/div>/
      )?.[0] ?? '';
    const planSection =
      html.match(
        /<div[^>]*data-testid="combo-plan-single-store"[^>]*>[\s\S]*?<\/div>\s*<div[^>]*data-testid="combo-plan-multi-store"/
      )?.[0] ?? html;
    const diagSection =
      html.match(
        /<div[^>]*data-testid="combo-diagnostics-alert"[^>]*>[\s\S]*?<\/div>\s*<div[^>]*data-testid="combo-savings-summary"/
      )?.[0] ?? '';

    const normalizedChips = chipsSection.replaceAll('&quot;', '"');
    const normalizedPlan = planSection.replaceAll('&quot;', '"');
    const normalizedDiag = diagSection.replaceAll('&quot;', '"');

    assert.ok(
      normalizedChips.includes(localized.a),
      `${loc}: selected chips must display localized display_name "${localized.a}"`
    );
    assert.ok(
      normalizedChips.includes(localized.b),
      `${loc}: selected chips must display localized display_name "${localized.b}"`
    );
    assert.equal(
      normalizedChips.includes(rawNameA),
      false,
      `${loc}: raw item.name "${rawNameA}" must not appear in selected chips`
    );
    assert.equal(
      normalizedChips.includes(rawNameB),
      false,
      `${loc}: raw item.name "${rawNameB}" must not appear in selected chips`
    );

    assert.ok(
      normalizedPlan.includes(localized.a),
      `${loc}: plan card must display localized display_name "${localized.a}"`
    );
    assert.ok(
      normalizedPlan.includes(localized.b),
      `${loc}: plan card must display localized display_name "${localized.b}"`
    );
    assert.equal(
      normalizedPlan.includes(rawNameA),
      false,
      `${loc}: raw item.name "${rawNameA}" must not appear in plan card`
    );
    assert.equal(
      normalizedPlan.includes(rawNameB),
      false,
      `${loc}: raw item.name "${rawNameB}" must not appear in plan card`
    );

    assert.ok(
      normalizedDiag.includes(localized.c),
      `${loc}: uncovered diagnostics must display localized display_name "${localized.c}"`
    );
    assert.equal(
      normalizedDiag.includes(rawNameC),
      false,
      `${loc}: raw item.name "${rawNameC}" must not appear in diagnostics`
    );
  }
}

function main() {
  testBuildComboCartApiUrl();
  testResolveComboApiItemDisplayName();
  testSsrPrefersDisplayNameWithoutDisplayNames();
  console.warn('All combo display_name unit tests passed');
}

main();
