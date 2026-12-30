import assert from 'node:assert/strict';
import fs from 'node:fs';
import Module from 'node:module';
import path from 'node:path';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { NextIntlClientProvider, createTranslator } from 'next-intl';
import {
  AppRouterContext,
  type AppRouterInstance,
} from 'next/dist/shared/lib/app-router-context.shared-runtime';
import {
  PathnameContext,
  SearchParamsContext,
} from 'next/dist/shared/lib/hooks-client-context.shared-runtime';
import enMessages from '../../../locales/en.json';
import viMessages from '../../../locales/vi.json';
import { isPlainListing } from '../catalog-listing';
import { pickClientMessages } from '../client-messages';
import { EMPTY_RADAR_SIGNAL } from '../deal-radar';
import type { ItemCatalogRow } from '../item-directory';

console.warn('🧪 Catalogue plain-listing suite');

// Category, sort and page window only: cached (DOS/Rate#495).
assert.equal(isPlainListing({ categorySlug: 'earbuds' }), true);

// The category comes from ?category=, so only the five canonical slugs
// qualify: anything else would add a cache entry per made-up value.
for (const categorySlug of [undefined, 'all', 'Earbuds', 'random-123', '']) {
  assert.equal(
    isPlainListing({ categorySlug, sort: 'newest' }),
    false,
    String(categorySlug)
  );
}
assert.equal(
  isPlainListing({
    categorySlug: 'smartphones',
    sort: 'price_asc',
    limit: 201,
    offset: 400,
    brands: undefined,
    search: undefined,
  }),
  true
);

// Any filter, free-form or not, keeps the read uncached.
for (const filter of [
  { search: 'iphone' },
  { brands: ['Apple'] },
  { minPrice: 1_000_000 },
  { maxPrice: 9_000_000 },
  { minRating: 4 },
  { ramGb: [8] },
  { storageGb: [256] },
  { has5g: true },
  { hasNfc: true },
  { minBatteryMah: 5000 },
  { minRefreshRateHz: 120 },
  { minFastChargingW: 45 },
  { maxScreenSizeInch: 6.2 },
]) {
  assert.equal(
    isPlainListing({ categorySlug: 'smartphones', ...filter }),
    false,
    JSON.stringify(filter)
  );
}

// Invalid/non-object params or out-of-bounds limit/offset are rejected (#854)
assert.equal(isPlainListing(null as never), false);
assert.equal(isPlainListing([] as never), false);
assert.equal(isPlainListing({ categorySlug: 'smartphones', limit: 0 }), false);
assert.equal(
  isPlainListing({ categorySlug: 'smartphones', limit: 501 }),
  false
);
assert.equal(
  isPlainListing({ categorySlug: 'smartphones', limit: Number.NaN }),
  false
);
assert.equal(
  isPlainListing({ categorySlug: 'smartphones', offset: -1 }),
  false
);
assert.equal(
  isPlainListing({ categorySlug: 'smartphones', offset: 100_001 }),
  false
);

async function runCatalogSyncGuardsAndI18nSuite() {
  const extMap = (
    Module as unknown as {
      _extensions?: Record<string, (mod: { exports: unknown }) => void>;
    }
  )._extensions;
  if (extMap && !extMap['.css']) {
    extMap['.css'] = (mod) => {
      mod.exports = { bar: 'bar' };
    };
  }

  const {
    default: ListSidebarOne,
    applySidebarBrandToggle,
    resolveSidebarActiveBrands,
  } = await import('../../app/[locale]/components/list-sidebar-one');
  const {
    buildCatalogPageItemSlugMap,
    formatCatalogPriceChip,
    isValidCatalogPageVersusPair,
    lookupCatalogPageOwnSlug,
    pickCatalogVersusBadgePair,
    pickCatalogVersusPair,
  } = await import('../../app/[locale]/smartphones/page');
  const {
    default: CategoryCatalogToolbar,
    buildCatalogCsvHeaders,
    buildCatalogCsvRow,
    buildCatalogItemSlugMap,
    buildCatalogJsonProductEntry,
    buildCatalogMarkdown,
    isValidCatalogVersusPair,
    lookupCatalogOwnSlug,
    resolveCatalogCsvCurrencyMode,
    resolveCatalogExportSlug,
  } = await import('../../components/leaderboard/CategoryCatalogToolbar');

  // 1. Sidebar ?brand= fallback seeding and legacy brand cleanup (#1828).
  assert.deepEqual(resolveSidebarActiveBrands(null, 'Apple'), ['Apple']);
  assert.deepEqual(resolveSidebarActiveBrands('', '  Apple\u0000  '), [
    'Apple',
  ]);
  assert.deepEqual(resolveSidebarActiveBrands(',', 'Samsung'), ['Samsung']);
  assert.deepEqual(resolveSidebarActiveBrands('Samsung,Xiaomi', 'Apple'), [
    'Samsung',
    'Xiaomi',
  ]);
  assert.deepEqual(resolveSidebarActiveBrands(null, 'Apple,Samsung'), []);
  assert.deepEqual(resolveSidebarActiveBrands(null, null), []);

  // Adding a second brand when URL started with ?brand=Apple keeps Apple and deletes legacy brand.
  const addBrandParams = new URLSearchParams(
    'brand=Apple&page=2&sort=price_asc'
  );
  applySidebarBrandToggle(addBrandParams, 'Samsung');
  assert.equal(addBrandParams.get('brand'), null);
  assert.equal(addBrandParams.get('brands'), 'Apple,Samsung');
  assert.equal(addBrandParams.get('sort'), 'price_asc');

  // Unchecking Apple when URL started with ?brand=Apple clears both brand and brands.
  const removeSingleBrandParams = new URLSearchParams('brand=Apple');
  applySidebarBrandToggle(removeSingleBrandParams, 'apple');
  assert.equal(removeSingleBrandParams.toString(), '');

  // Unchecking the active brands entry when stale ?brand=Apple also existed never resurrects Apple.
  const noResurrectParams = new URLSearchParams('brands=Samsung&brand=Apple');
  applySidebarBrandToggle(noResurrectParams, 'Samsung');
  assert.equal(noResurrectParams.get('brand'), null);
  assert.equal(noResurrectParams.get('brands'), null);
  assert.equal(noResurrectParams.toString(), '');

  const stubRouter: AppRouterInstance = {
    bfcacheId: 'test',
    back: () => {},
    forward: () => {},
    refresh: () => {},
    push: () => {},
    replace: () => {},
    prefetch: () => {},
  };
  const Provider = NextIntlClientProvider as unknown as React.ComponentType<{
    locale: string;
    messages: Record<string, unknown>;
    timeZone: string;
    children?: React.ReactNode;
  }>;

  const localeCatalogs = {
    vi: viMessages,
    en: enMessages,
  } as const;

  for (const locale of ['vi', 'en'] as const) {
    const sidebarHtml = renderToStaticMarkup(
      React.createElement(
        AppRouterContext.Provider,
        { value: stubRouter },
        React.createElement(
          PathnameContext.Provider,
          { value: '/smartphones' },
          React.createElement(
            SearchParamsContext.Provider,
            { value: new URLSearchParams('brand=Apple') },
            React.createElement(
              Provider,
              {
                locale,
                messages: pickClientMessages(
                  localeCatalogs[locale] as unknown as Record<string, unknown>,
                  'catalog'
                ),
                timeZone: 'Asia/Ho_Chi_Minh',
              },
              React.createElement(ListSidebarOne, {
                categorySlug: 'smartphones',
                brandFacets: [
                  { name: 'Apple', count: 12 },
                  { name: 'Samsung', count: 9 },
                ],
              })
            )
          )
        )
      )
    );
    assert.match(
      sidebarHtml,
      /<input[^>]*id="brand-apple"[^>]*checked=""/,
      `${locale}: ?brand=Apple renders Apple checkbox checked in ListSidebarOne`
    );
    assert.doesNotMatch(
      sidebarHtml,
      /<input[^>]*id="brand-samsung"[^>]*checked=""/,
      `${locale}: ?brand=Apple leaves Samsung unchecked`
    );
    if (locale === 'vi') {
      assert.match(sidebarHtml, /tr ₫/);
    } else {
      assert.match(sidebarHtml, /M VND/);
      assert.doesNotMatch(
        sidebarHtml,
        /tr ₫/,
        `${locale}: RangeSlider must not leak Vietnamese "tr ₫"`
      );
    }
  }

  // 2. Prototype-safe Object.hasOwn lookups + isParseableVersusPair 1v1 guards (#1828).
  const plainSlugMap: Record<string, string> = {
    'iphone-16-256gb': 'iphone-16',
    'galaxy-s24-256gb': 'galaxy-s24',
  };
  for (const protoKey of [
    'toString',
    'constructor',
    'valueOf',
    'hasOwnProperty',
    '__proto__',
  ]) {
    assert.equal(lookupCatalogPageOwnSlug(plainSlugMap, protoKey), undefined);
    assert.equal(lookupCatalogOwnSlug(plainSlugMap, protoKey), undefined);
    assert.equal(
      isValidCatalogPageVersusPair(protoKey, 'iphone-16-256gb', plainSlugMap),
      false,
      `page guard rejects prototype slug ${protoKey}`
    );
    assert.equal(
      isValidCatalogVersusPair(protoKey, 'iphone-16-256gb', plainSlugMap),
      false,
      `toolbar guard rejects prototype slug ${protoKey}`
    );
  }

  // Safe storage of own prototype-named keys in item slug maps.
  const protoMapPage = buildCatalogPageItemSlugMap([
    { slug: 'toString', item_slug: 'safe-item-one' },
    { slug: '__proto__', item_slug: 'safe-item-two' },
  ]);
  assert.equal(Object.getPrototypeOf(protoMapPage), Object.prototype);
  assert.equal(
    lookupCatalogPageOwnSlug(protoMapPage, 'toString'),
    'safe-item-one'
  );
  assert.equal(
    lookupCatalogPageOwnSlug(protoMapPage, '__proto__'),
    'safe-item-two'
  );
  assert.equal(lookupCatalogPageOwnSlug(protoMapPage, 'valueOf'), undefined);

  const protoMapToolbar = buildCatalogItemSlugMap([
    {
      slug: 'toString',
      item_slug: 'safe-item-one',
    } as unknown as ItemCatalogRow,
    {
      slug: '__proto__',
      item_slug: 'safe-item-two',
    } as unknown as ItemCatalogRow,
  ]);
  assert.equal(Object.getPrototypeOf(protoMapToolbar), Object.prototype);
  assert.equal(
    lookupCatalogOwnSlug(protoMapToolbar, 'toString'),
    'safe-item-one'
  );
  assert.equal(
    lookupCatalogOwnSlug(protoMapToolbar, '__proto__'),
    'safe-item-two'
  );
  assert.equal(lookupCatalogOwnSlug(protoMapToolbar, 'constructor'), undefined);

  // Unparseable -vs- pairs & ending -vs pairs.
  assert.equal(
    isValidCatalogPageVersusPair('phone-a-vs-b', 'iphone-16', {}),
    false
  );
  assert.equal(
    isValidCatalogVersusPair('phone-a-vs-b', 'iphone-16', {}),
    false
  );
  assert.equal(
    isValidCatalogPageVersusPair('phone-a-256gb', 'iphone-16-256gb', {
      'phone-a-256gb': 'phone-a-vs-b',
      'iphone-16-256gb': 'iphone-16',
    }),
    false
  );
  assert.equal(
    isValidCatalogVersusPair('phone-a-256gb', 'iphone-16-256gb', {
      'phone-a-256gb': 'phone-a-vs-b',
      'iphone-16-256gb': 'iphone-16',
    }),
    false
  );
  // Two slugs both ending in -vs fail round-trip in both orders.
  assert.equal(isValidCatalogPageVersusPair('alpha-vs', 'beta-vs', {}), false);
  assert.equal(isValidCatalogVersusPair('alpha-vs', 'beta-vs', {}), false);
  // Single slug ending in -vs paired with normal slug round-trips in canonical reversed order.
  assert.equal(isValidCatalogPageVersusPair('alpha-vs', 'zeta', {}), true);
  assert.equal(isValidCatalogVersusPair('alpha-vs', 'zeta', {}), true);

  // pickCatalogVersusPair skips unparseable first row and picks valid pair.
  const pickedPair = pickCatalogVersusPair(
    [
      { slug: 'broken-a-vs-b', brand: 'Broken' },
      { slug: 'iphone-16-256gb', brand: 'Apple' },
      { slug: 'galaxy-s24-256gb', brand: 'Samsung' },
    ],
    plainSlugMap
  );
  assert.deepEqual(
    pickedPair?.map((r) => r.slug),
    ['iphone-16-256gb', 'galaxy-s24-256gb']
  );
  assert.equal(
    pickCatalogVersusPair([{ slug: 'alpha-vs' }, { slug: 'beta-vs' }], {}),
    null
  );

  // DOS/Rate#6920: pickCatalogVersusBadgePair skips generic standalone
  // placeholders (`Independent`, `Độc lập`, `Nezávislé`) and duplicate brands.
  assert.equal(
    pickCatalogVersusBadgePair(
      [
        { slug: 'hotel-a', brand: 'Independent' },
        { slug: 'hotel-b', brand: 'Independent' },
      ],
      {}
    ),
    null
  );
  assert.equal(
    pickCatalogVersusBadgePair(
      [
        { slug: 'hotel-a', brand: 'Độc lập' },
        { slug: 'hotel-b', brand: 'Nezávislé' },
        { slug: 'hotel-c', brand: 'Muong Thanh' },
      ],
      {}
    ),
    null
  );
  assert.equal(
    pickCatalogVersusBadgePair(
      [
        { slug: 'hotel-a', brand: 'Muong Thanh' },
        { slug: 'hotel-b', brand: 'muong thanh' },
      ],
      {}
    ),
    null
  );
  const pickedHotelBadgePair = pickCatalogVersusBadgePair(
    [
      { slug: 'hotel-ind-1', brand: 'Independent' },
      { slug: 'hotel-ic', brand: 'InterContinental' },
      { slug: 'hotel-ind-2', brand: 'Độc lập' },
      { slug: 'hotel-mt', brand: 'Muong Thanh' },
    ],
    {}
  );
  assert.deepEqual(
    pickedHotelBadgePair?.map((r) => r.brand),
    ['InterContinental', 'Muong Thanh']
  );

  // CategoryCatalogToolbar SSR skips unparseable rows and hides picker if none parseable.
  const rowBrokenVs = {
    id: 'r-broken',
    slug: 'broken-a-vs-b',
    name: 'Broken VS Phone',
    brand: 'Test',
    min_price: 10_000_000,
  } as unknown as ItemCatalogRow;
  const rowIphone = {
    id: 'r-iphone',
    slug: 'apple-iphone-16-256gb',
    item_slug: 'apple-iphone-16',
    name: 'iPhone 16',
    brand: 'Apple',
    min_price: 21_990_000,
    max_price: 24_990_000,
    rating_score: 4.8,
    expert_rating: 9.1,
    authentic_review_count: 1200,
    merchant_count: 5,
  } as unknown as ItemCatalogRow;
  const rowGalaxy = {
    id: 'r-galaxy',
    slug: 'samsung-galaxy-s24-256gb',
    item_slug: 'samsung-galaxy-s24',
    name: 'Galaxy S24',
    brand: 'Samsung',
    min_price: 18_990_000,
    max_price: 21_490_000,
    rating_score: 4.6,
    expert_rating: 8.8,
    authentic_review_count: 85,
    merchant_count: 4,
  } as unknown as ItemCatalogRow;

  const skippedBrokenToolbarHtml = renderToStaticMarkup(
    React.createElement(
      Provider,
      {
        locale: 'en',
        messages: pickClientMessages(
          enMessages as unknown as Record<string, unknown>,
          'catalog'
        ),
        timeZone: 'Asia/Ho_Chi_Minh',
      },
      React.createElement(CategoryCatalogToolbar, {
        categorySlug: 'smartphones',
        categoryTitle: 'Smartphones',
        products: [rowBrokenVs, rowIphone, rowGalaxy],
      })
    )
  );
  assert.match(
    skippedBrokenToolbarHtml,
    /href="\/en\/compare\/apple-iphone-16-vs-samsung-galaxy-s24"|href="\/compare\/apple-iphone-16-vs-samsung-galaxy-s24"/,
    'CategoryCatalogToolbar skips unparseable first row and links valid canonical Item pair'
  );
  assert.doesNotMatch(skippedBrokenToolbarHtml, /broken-a-vs-b/);

  const allUnparseableToolbarHtml = renderToStaticMarkup(
    React.createElement(
      Provider,
      {
        locale: 'en',
        messages: pickClientMessages(
          enMessages as unknown as Record<string, unknown>,
          'catalog'
        ),
        timeZone: 'Asia/Ho_Chi_Minh',
      },
      React.createElement(CategoryCatalogToolbar, {
        categorySlug: 'smartphones',
        categoryTitle: 'Smartphones',
        products: [rowBrokenVs, { ...rowBrokenVs, slug: 'other-c-vs-d' }],
      })
    )
  );
  assert.doesNotMatch(
    allUnparseableToolbarHtml,
    /data-testid="catalog-1v1-go-btn"/,
    'CategoryCatalogToolbar hides 1v1 Go button when all pairs are unparseable'
  );

  // 3. Canonical Item slugs in toolbar CSV & JSON exports (#1828).
  assert.equal(resolveCatalogExportSlug(rowIphone), 'apple-iphone-16');
  assert.equal(
    resolveCatalogExportSlug(
      { slug: 'samsung-galaxy-s24-256gb' },
      { 'samsung-galaxy-s24-256gb': 'samsung-galaxy-s24' }
    ),
    'samsung-galaxy-s24'
  );
  assert.equal(resolveCatalogExportSlug({ slug: 'toString' }, {}), 'toString');
  const csvRow = buildCatalogCsvRow(
    rowIphone,
    1,
    'smartphones',
    EMPTY_RADAR_SIGNAL
  );
  assert.equal(csvRow[1], 'apple-iphone-16');
  assert.equal(
    csvRow[6],
    '4.6',
    'Catalog CSV exports expert score on 5-star scale (9.1 -> 4.6)'
  );
  assert.equal(csvRow[csvRow.length - 1], 'VND');

  const vndCsvHeaders = buildCatalogCsvHeaders('VND');
  assert.equal(vndCsvHeaders[6], 'ExpertRating5');
  assert.equal(vndCsvHeaders[9], 'MinPriceVND');
  assert.equal(vndCsvHeaders[10], 'MaxPriceVND');
  assert.equal(vndCsvHeaders[vndCsvHeaders.length - 1], 'PriceCurrency');

  const pctCatalogRow = {
    id: 'r-bank',
    slug: 'vcb-12m',
    name: 'Vietcombank 12M',
    brand: 'Vietcombank',
    min_price: 5.45,
    max_price: 5.8,
    rating_score: 4.6,
    expert_rating: 8.8,
    authentic_review_count: 100,
    merchant_count: 1,
    metadata: { category_slug: 'bank-savings', currency: 'PCT' },
  } as unknown as ItemCatalogRow;
  assert.equal(
    resolveCatalogCsvCurrencyMode([pctCatalogRow], 'bank-savings'),
    'PCT'
  );
  assert.equal(
    resolveCatalogCsvCurrencyMode([rowIphone, pctCatalogRow], 'smartphones'),
    'MIXED'
  );
  const pctCsvHeaders = buildCatalogCsvHeaders('PCT');
  assert.equal(pctCsvHeaders[9], 'MinPricePCT');
  assert.equal(pctCsvHeaders[10], 'MaxPricePCT');
  const mixedCsvHeaders = buildCatalogCsvHeaders('MIXED');
  assert.equal(mixedCsvHeaders[9], 'MinPrice');
  assert.equal(mixedCsvHeaders[10], 'MaxPrice');
  const pctCsvRow = buildCatalogCsvRow(
    pctCatalogRow,
    1,
    'bank-savings',
    EMPTY_RADAR_SIGNAL
  );
  assert.equal(pctCsvRow[6], '4.4');
  assert.equal(pctCsvRow[9], '5.45');
  assert.equal(pctCsvRow[10], '5.8');
  assert.equal(pctCsvRow[pctCsvRow.length - 1], 'PCT');
  const jsonEntry = buildCatalogJsonProductEntry(
    rowIphone,
    1,
    EMPTY_RADAR_SIGNAL
  );
  assert.equal(jsonEntry.slug, 'apple-iphone-16');

  // Fallback category slug resolves PCT currency on bank-savings rows lacking metadata,
  // while preserving explicit category currency on mixed-category rows.
  const pctRowNoMetadata = {
    id: 'r-bank-no-meta',
    slug: 'tpbank-12m',
    name: 'TPBank 12M',
    brand: 'TPBank',
    min_price: 5.65,
    max_price: 6.1,
    rating_score: 4.5,
    expert_rating: 8.6,
    authentic_review_count: 60,
    merchant_count: 1,
  } as unknown as ItemCatalogRow;
  const pctJsonFromFallback = buildCatalogJsonProductEntry(
    pctRowNoMetadata,
    1,
    EMPTY_RADAR_SIGNAL,
    null,
    'bank-savings'
  );
  assert.equal(pctJsonFromFallback.currency, 'PCT');
  assert.equal(pctJsonFromFallback.minPrice, 5.65);

  const mixedVndJsonWithPctFallback = buildCatalogJsonProductEntry(
    {
      ...rowIphone,
      metadata: { category_slug: 'smartphones' },
    } as unknown as ItemCatalogRow,
    1,
    EMPTY_RADAR_SIGNAL,
    null,
    'bank-savings'
  );
  assert.equal(mixedVndJsonWithPctFallback.currency, 'VND');

  // Opaque category_id UUID does not block PCT fallback, while specifications.category_slug is respected.
  const pctOpaqueCatIdEntry = buildCatalogJsonProductEntry(
    {
      id: 'r-bank-uuid',
      slug: 'custom-rate-plan',
      name: 'Gói tích lũy đặc biệt',
      brand: 'Bank',
      category_id: '00000000-0000-4000-8000-000000009999',
      min_price: 5.5,
    } as unknown as ItemCatalogRow,
    1,
    EMPTY_RADAR_SIGNAL,
    null,
    'bank-savings'
  );
  assert.equal(pctOpaqueCatIdEntry.currency, 'PCT');

  const specsPhoneEntry = buildCatalogJsonProductEntry(
    {
      ...rowIphone,
      metadata: undefined,
      specifications: { category_slug: 'smartphones' },
    } as unknown as ItemCatalogRow,
    1,
    EMPTY_RADAR_SIGNAL,
    null,
    'bank-savings'
  );
  assert.equal(specsPhoneEntry.currency, 'VND');

  // 4. Localized price chips & Markdown export headers/title across vi/en/cs (#1828).
  const tVi = createTranslator({
    locale: 'vi',
    messages: viMessages,
    namespace: 'catalog',
  });
  const tEn = createTranslator({
    locale: 'en',
    messages: enMessages,
    namespace: 'catalog',
  });

  assert.equal(
    formatCatalogPriceChip(0, 7_000_000, 50, tVi as never),
    'Giá: 0 ₫ - 7tr'
  );
  assert.equal(
    formatCatalogPriceChip(25_000_000, 0, 50, tVi as never),
    'Giá: 25tr - 50tr+'
  );
  assert.equal(
    formatCatalogPriceChip(0, 7_000_000, 50, tEn as never),
    'Price: 0 VND - 7M VND'
  );
  assert.equal(
    formatCatalogPriceChip(25_000_000, 0, 50, tEn as never),
    'Price: 25M VND - 50M+ VND'
  );

  const mdVi = buildCatalogMarkdown(
    [rowIphone, rowGalaxy],
    'Điện thoại thông minh',
    () => EMPTY_RADAR_SIGNAL,
    'vi',
    tVi as never
  );
  assert.match(
    mdVi,
    /^### 📂 Danh mục ngành hàng Rate: Điện thoại thông minh \(2 mục\)/
  );
  assert.match(
    mdVi,
    /\| # \| Tên mục \| Hãng \| Điểm người mua \(\/5,0\) \| Điểm chuyên gia \(sao, thang 5\) \| Đánh giá thật \| Giá thấp nhất \(VNĐ\) \| Tín hiệu giá \|/
  );
  assert.match(
    mdVi,
    /\| 1 \| iPhone 16 \| Apple \| ★ 4,8 \| ★ 4,6 \| 1\.200 \| 21\.990\.000 ₫ \|/
  );

  const mdEnSingle = buildCatalogMarkdown(
    [rowIphone],
    'Smartphones',
    () => EMPTY_RADAR_SIGNAL,
    'en',
    tEn as never
  );
  assert.match(
    mdEnSingle,
    /^### 📂 Rate category catalog: Smartphones \(1 item\)/
  );
  assert.match(
    mdEnSingle,
    /\| # \| Item \| Brand \| User rating \(\/5\.0\) \| Expert score \(5-star scale\) \| Authentic reviews \| Min price \(VND\) \| Price signal \|/
  );

  // Currency-aware Markdown headers for PCT and MIXED catalogs across vi/en.
  const mdPctVi = buildCatalogMarkdown(
    [pctRowNoMetadata],
    'Tiết kiệm ngân hàng',
    () => EMPTY_RADAR_SIGNAL,
    'vi',
    tVi as never,
    'bank-savings'
  );
  assert.match(mdPctVi, /\| Giá thấp nhất \(PCT\) \|/);
  assert.doesNotMatch(mdPctVi, /\(VNĐ\)|\(VND\)/);
  assert.match(mdPctVi, /5,65%\/năm/);

  const mdPctEn = buildCatalogMarkdown(
    [pctCatalogRow],
    'Bank savings',
    () => EMPTY_RADAR_SIGNAL,
    'en',
    tEn as never,
    'bank-savings'
  );
  assert.match(mdPctEn, /\| Min price \(PCT\) \|/);
  assert.doesNotMatch(mdPctEn, /\(VND\)/);
  assert.match(mdPctEn, /5\.45%\/yr/);

  const mdMixedEn = buildCatalogMarkdown(
    [rowIphone, pctCatalogRow],
    'All items',
    () => EMPTY_RADAR_SIGNAL,
    'en',
    tEn as never,
    'all'
  );
  assert.match(mdMixedEn, /\| Min price \|/);
  assert.doesNotMatch(mdMixedEn, /\(VND\)|\(PCT\)/);

  // Non-PCT VND categories with unit suffixes (e.g. vps-hosting) keep /mo suffix via fallbackCategorySlug
  // even when rows have opaque UUID category_id and no metadata.category_slug.
  const mdVpsEn = buildCatalogMarkdown(
    [
      {
        id: 'r-vps-1',
        slug: 'cloud-plan-1',
        name: 'Cloud Plan 1',
        brand: 'Vietnix',
        category_id: '00000000-0000-4000-8000-000000009998',
        min_price: 180_000,
        rating_score: 4.7,
        authentic_review_count: 15,
      } as unknown as ItemCatalogRow,
    ],
    'VPS Hosting',
    () => EMPTY_RADAR_SIGNAL,
    'en',
    tEn as never,
    'vps-hosting'
  );
  assert.match(mdVpsEn, /\| Min price \(VND\) \|/);
  assert.match(mdVpsEn, /180,000 ₫\/mo/);

  // 8. Secondary category compare links use IntentLink so viewport prefetch stays within phone budget (#2257).
  const webSrcRoot = path.resolve(import.meta.dirname, '../..');
  const categoryPageSrc = fs.readFileSync(
    path.join(webSrcRoot, 'app/[locale]/smartphones/page.tsx'),
    'utf8'
  );
  assert.match(
    categoryPageSrc,
    /<IntentLink[\s\S]{0,160}buildCatalogQuickCompareHref/,
    'Category quick-compare link must use IntentLink to avoid unprompted /compare RSC prefetches'
  );
  const catalogToolbarSrc = fs.readFileSync(
    path.join(webSrcRoot, 'components/leaderboard/CategoryCatalogToolbar.tsx'),
    'utf8'
  );
  assert.equal(
    /<Link[\s>]/.test(catalogToolbarSrc),
    false,
    'CategoryCatalogToolbar must use IntentLink instead of plain Link for its 1v1 Go button'
  );
  assert.match(
    catalogToolbarSrc,
    /<IntentLink[\s\S]{0,220}data-testid="catalog-1v1-go-btn"/,
    'CategoryCatalogToolbar 1v1 Go button must render as IntentLink'
  );
  // DOS/Rate#6920: quick 1v1 selects use responsive full-width mobile / generous desktop caps.
  assert.equal(
    catalogToolbarSrc.includes('max-w-[190px]'),
    false,
    'CategoryCatalogToolbar must not cap quick 1v1 selects at 190px'
  );
  assert.match(
    catalogToolbarSrc,
    /sm:max-w-\[360px\]/,
    'CategoryCatalogToolbar quick 1v1 selects must allow legible desktop width'
  );
  assert.equal(
    categoryPageSrc.includes('max-w-[190px]'),
    false,
    'smartphones/page.tsx SSR toolbar facade must not cap quick 1v1 selects at 190px'
  );
  assert.equal(
    categoryPageSrc.includes('Apple, Samsung, Xiaomi'),
    false,
    'smartphones/page.tsx must not hardcode smartphone brand placeholder across non-tech catalogs'
  );
}

runCatalogSyncGuardsAndI18nSuite()
  .then(() => {
    console.warn(
      '✅ Catalogue plain-listing, ?brand= sync, 1v1 guards & i18n suite passed'
    );
  })
  .catch((err) => {
    console.error(err);
    process.exit(1);
  });
