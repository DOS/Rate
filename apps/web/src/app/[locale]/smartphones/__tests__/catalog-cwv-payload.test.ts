import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { NextIntlClientProvider } from 'next-intl';
import {
  AppRouterContext,
  type AppRouterInstance,
} from 'next/dist/shared/lib/app-router-context.shared-runtime';
import type { ProductSpecifications } from '@repo/shared-data';
import { applyCategorySpecTemplate } from '@repo/shared-data/rules';
import enMessages from '../../../../../locales/en.json';
import viMessages from '../../../../../locales/vi.json';
import {
  buildCatalogCsvHeaders,
  buildCatalogCsvRow,
  buildCatalogItemSlugMap,
  buildCatalogJsonProductEntry,
  buildCatalogMarkdown,
  resolveCatalogCsvCurrencyMode,
  type CatalogMarkdownKey,
} from '@/components/leaderboard/CategoryCatalogToolbar';
import ProductCard, {
  type ProductCardProps,
} from '@/components/product/ProductCard';
import CatalogProductGrid from '@/components/catalog/CatalogProductGrid';
import { toCatalogGridCardItem } from '@/components/catalog/catalog-grid-item';
import CatalogMessages, {
  pickCatalogClientMessages,
} from '@/components/catalog/CatalogMessages';
import { pickClientMessages } from '@/lib/client-messages';
import {
  compactCatalogCardFallbacks,
  compactCatalogCardProduct,
  compactCatalogCardProps,
  compactCatalogSidebarCategories,
  compactCatalogToolbarRadar,
  compactCatalogToolbarRows,
  MAX_CATALOG_CARD_FALLBACK_IMAGES,
  MAX_CATALOG_SIDEBAR_CATEGORIES,
  sanitizeCatalogCardDescription,
  type CompactCatalogSidebarCategory,
} from '@/components/product/compact-catalog-card';
import type { ListSidebarOneProps } from '../../components/list-sidebar-one';
import { toCatalogToolbarRow } from '@/lib/catalog-toolbar-row';
import { formatStorageLabel } from '@/lib/category-filters';
import {
  buildRadarIndex,
  getRadarSignal,
  slimRadarForSlugs,
  unwrapRadarPayload,
  type CrossPlatformDealRadarResponse,
} from '@/lib/deal-radar';
import { withoutSpecSheet } from '@/lib/hero-products';
import { imageCandidates } from '@/lib/image-placeholder';
import {
  catalogRowSlug,
  hasDistinctVariantPrices,
  itemSizeChips,
  type ItemCatalogRow,
} from '@/lib/item-directory';
import {
  formatProductDisplayTitle,
  withFormattedDisplayName,
} from '@/lib/product-display-title';
import {
  resolveCompareEffectiveUserRating,
  resolveCompareExpertRating10,
  resolveEffectiveReviewCount,
  resolveListingPriceCurrency,
  type RateCategoryItem,
} from '@/lib/rate-domain';
import { productImageUrl } from '@/lib/rate-domain-core';
import { saleStateOfMaster } from '@/lib/sale-state';

const testDir = dirname(fileURLToPath(import.meta.url));
const webSrcDir = join(testDir, '..', '..', '..', '..');

const LOCALES = ['vi', 'en'] as const;
type Locale = (typeof LOCALES)[number];

const IntlProvider = NextIntlClientProvider as unknown as React.ComponentType<{
  locale: string;
  messages: Record<string, unknown>;
  timeZone: string;
  children?: React.ReactNode;
}>;

const mockRouter: AppRouterInstance = {
  back: () => {},
  forward: () => {},
  refresh: () => {},
  push: () => {},
  replace: () => {},
  prefetch: () => {},
  bfcacheId: 'test-catalog-cwv-payload',
};

function messagesForLocale(locale: Locale): Record<string, unknown> {
  return (locale === 'vi' ? viMessages : enMessages) as unknown as Record<
    string,
    unknown
  >;
}

function renderCardHtml(locale: Locale, props: ProductCardProps): string {
  return renderToStaticMarkup(
    React.createElement(
      AppRouterContext.Provider,
      { value: mockRouter },
      React.createElement(
        IntlProvider,
        {
          locale,
          messages: messagesForLocale(locale),
          timeZone: 'Asia/Ho_Chi_Minh',
        },
        React.createElement(ProductCard, props)
      )
    )
  );
}

function makeRichCatalogRow(
  index: number,
  overrides: Partial<ItemCatalogRow> & Record<string, unknown> = {}
): ItemCatalogRow {
  const slug = `iphone-16-pro-max-256gb-${index}`;
  const itemSlug = `iphone-16-pro-max-${index}`;
  const gallery = Array.from(
    { length: 12 },
    (_, imgIdx) =>
      `https://cdn.example.com/catalog/item-${index}/photo-${imgIdx + 1}.webp`
  );
  const base = {
    id: `00000000-0000-4000-8000-${String(index).padStart(12, '0')}`,
    slug,
    item_slug: itemSlug,
    name: `Apple iPhone 16 Pro Max ${index}`,
    brand: 'Apple',
    model: `A3296-${index}`,
    variant_name: '256GB',
    category_id: '11111111-1111-4111-8111-111111111111',
    entity_type: 'product',
    thumbnail: gallery[0],
    images: gallery,
    colors: [
      'Desert Titanium',
      'Natural Titanium',
      'White Titanium',
      'Black Titanium',
    ],
    description:
      'Long editorial product overview stored in master_products that is never displayed on category listing cards. '.repeat(
        8
      ),
    expert_review_summary:
      'Detailed multi-paragraph expert summary that only appears on the product detail page, never on catalog cards. '.repeat(
        6
      ),
    ram_gb: 8,
    storage_gb: 256,
    screen_size_inch: 6.9,
    battery_mah: 4685,
    has_5g: true,
    min_price: 29_990_000 + index * 100_000,
    max_price: 34_490_000 + index * 100_000,
    merchant_count: 6 + (index % 5),
    rating_score: 4.7,
    user_rating_weighted: 4.65,
    average_rating: 4.8,
    total_reviews: 420 + index * 10,
    authentic_review_count: 380 + index * 9,
    expert_rating: index % 4 === 0 ? null : 8.6,
    criteria_scores: {
      camera: 9.1,
      battery: 8.8,
      display: 9.4,
      performance: 9.6,
      value: 7.9,
    },
    expert_criteria_scores: {
      camera: 9.2,
      battery: 8.7,
      display: 9.5,
      performance: 9.5,
      build: 9.3,
    },
    spec_provenance: {
      source: 'gsmarena-verified',
      crawled_at: '2026-12-01T00:00:00Z',
      fields: {
        chipset: { source: 'apple.com', confidence: 0.99 },
        display: { source: 'apple.com', confidence: 0.99 },
        battery: { source: 'gsmarena', confidence: 0.95 },
      },
    },
    key_specs: {
      chip: 'Apple A18 Pro',
      screen: '6.9" Super Retina XDR OLED 120Hz',
      camera: '48MP + 48MP + 12MP 5x Telephoto',
      os: 'iOS 18',
      weight: '227g',
    },
    specifications: {
      category_slug: 'smartphones',
      display: {
        size_inch: 6.9,
        refresh_rate_hz: 120,
        panel_type: 'LTPO OLED',
        resolution: '2868x1320',
        peak_brightness_nits: 2000,
        protection: 'Ceramic Shield 2024',
      },
      battery: {
        capacity_mah: 4685,
        fast_charging_w: 45,
        wireless_charging_w: 25,
        reverse_charging: true,
      },
      connectivity: {
        nfc: true,
        wifi: 'Wi-Fi 7',
        bluetooth: '5.3',
        usb: 'USB-C 3.2 Gen 2',
      },
      hardware: {
        chipset: 'Apple A18 Pro',
        cpu: '6-core',
        gpu: '6-core Apple GPU',
        ram_gb: 8,
        storage_gb: 256,
        benchmark_antutu: 1_850_000,
      },
      cellular: {
        has_5g: true,
        sim: 'Nano-SIM + eSIM',
        bands: ['n1', 'n3', 'n5', 'n7', 'n28', 'n41', 'n77', 'n78'],
      },
      camera: {
        main: '48MP f/1.78 OIS',
        ultrawide: '48MP f/2.2',
        telephoto: '12MP 5x periscope',
        front: '12MP TrueDepth',
      },
      body: {
        dimensions: '163 x 77.6 x 8.3 mm',
        weight_g: 227,
        water_resistance: 'IP68',
      },
      availability: {
        status: 'Available. Released 2024, September 20',
      },
      custom_fields: {
        unused_crawler_blob: 'x'.repeat(180),
      },
    },
    metadata: {
      category_slug: 'smartphones',
      currency: 'VND',
      crawler_raw: {
        source_url: `https://merchant.example.com/p/${slug}`,
        fetched_at: '2026-12-10T01:02:03Z',
        html_hash: 'sha256:abcdef0123456789abcdef0123456789',
      },
      price_spread_audit: {
        checked_merchants: 14,
        outliers_removed: 2,
        notes: 'Normalized official VN/A listings across verified stores.',
      },
    },
    item_variants: [
      {
        id: `var-256-${index}`,
        variant_key: '256gb',
        variant_name: '256GB',
        storage_gb: 256,
        min_price: 29_990_000 + index * 100_000,
        extra_blob: 'unused-variant-metadata'.repeat(4),
      },
      {
        id: `var-512-${index}`,
        variant_key: '512gb',
        variant_name: '512GB',
        storage_gb: 512,
        min_price: 35_990_000 + index * 100_000,
        extra_blob: 'unused-variant-metadata'.repeat(4),
      },
    ],
    created_at: '2026-01-01T00:00:00Z',
    updated_at: '2026-12-13T00:00:00Z',
    ...overrides,
  };
  return base as unknown as ItemCatalogRow;
}

function makeRichRadar(
  rows: readonly ItemCatalogRow[]
): CrossPlatformDealRadarResponse {
  return {
    genuineDeals: rows.slice(0, 6).map((row, idx) => ({
      productSlug: row.slug,
      productName: row.name,
      verdict: idx % 2 === 0 ? 'genuine_deal' : 'historic_low',
      savingsVsMedianPct: 14.5 + idx,
      priceCurrent: row.min_price,
      priceMedian: row.max_price,
      merchantName: 'CellphoneS',
      platform: 'cellphones',
      currency: 'VND',
      explanation: 'Full audit trail blob not needed on catalog cards.'.repeat(
        4
      ),
    })),
    fakeSaleTraps: rows.slice(6, 10).map((row, idx) => ({
      productSlug: row.slug,
      productName: row.name,
      verdict: 'fake_sale_trap',
      fakeMarkupPct: 22.3 + idx,
      priceCurrent: row.min_price,
      priceOriginal: row.max_price,
      merchantName: 'Store X',
      platform: 'shopee',
      currency: 'VND',
      explanation: 'Inflated list price audit details.'.repeat(4),
    })),
    priceSpreadLeaders: rows.slice(10, 16).map((row, idx) => ({
      productSlug: row.slug,
      productName: row.name,
      spreadPct: 18.2 + idx,
      minPrice: row.min_price,
      maxPrice: row.max_price,
      merchantCount: row.merchant_count,
      currency: 'VND',
      offers: Array.from({ length: 6 }, (_, o) => ({
        merchant: `Merchant ${o}`,
        price: row.min_price + o * 500_000,
      })),
    })),
  } as unknown as CrossPlatformDealRadarResponse;
}

function buildPropsFromRow(
  row: ItemCatalogRow,
  categorySlug: string,
  locale: Locale,
  radarIndex: ReturnType<typeof buildRadarIndex>,
  useCompactHelpers: boolean
): ProductCardProps {
  const basePath = `/${categorySlug}`;
  const templated = applyCategorySpecTemplate(categorySlug, row);
  const item = useCompactHelpers
    ? compactCatalogCardProduct(templated, { categorySlug })
    : templated;
  const specs = (item.specifications || {}) as ProductSpecifications;
  const thumb = productImageUrl(item);

  const rawProps: ProductCardProps = {
    slug: item.slug,
    href: `${basePath}/${catalogRowSlug(item)}`,
    sizeChips: itemSizeChips(
      item,
      `${basePath}/${catalogRowSlug(item)}`,
      formatStorageLabel,
      undefined
    ),
    hasMultipleVariantPrices: hasDistinctVariantPrices(item, undefined),
    categoryPath: basePath,
    name: formatProductDisplayTitle(item, locale, { categorySlug }),
    brand: item.brand,
    thumbnail: thumb ?? null,
    imageFallbacks: useCompactHelpers
      ? compactCatalogCardFallbacks(item.thumbnail, item.images, thumb)
      : imageCandidates(item.thumbnail, item.images).filter(
          (url) => url !== thumb
        ),
    tags: [
      item.ram_gb && item.storage_gb
        ? `${item.ram_gb}GB / ${formatStorageLabel(Number(item.storage_gb))}`
        : '',
      item.has_5g ? '5G' : '',
      specs.display?.refresh_rate_hz && specs.display.refresh_rate_hz >= 120
        ? `${specs.display.refresh_rate_hz}Hz`
        : '',
      specs.connectivity?.nfc ? 'NFC' : '',
    ].filter(Boolean),
    description: item.description,
    userScore: resolveCompareEffectiveUserRating(item) || null,
    reviewCount: resolveEffectiveReviewCount(item),
    expertScore: resolveCompareExpertRating10(item),
    radarSignal: getRadarSignal(radarIndex, item.slug),
    minPrice: item.min_price,
    maxPrice: item.max_price,
    currency: resolveListingPriceCurrency({
      categorySlug,
      metadata: item.metadata,
    }),
    priceUnit: null,
    merchantCount: item.merchant_count || 0,
    saleState: saleStateOfMaster(item),
    entityType: item.entity_type,
    verified: true,
  };

  return useCompactHelpers ? compactCatalogCardProps(rawProps) : rawProps;
}

function serializeCardPropsForSize(props: ProductCardProps): string {
  // Replace non-JSON ReactElement icons with stable placeholder strings so we
  // measure the real data payload carried by ProductCardProps.
  return JSON.stringify(props, (key, value) =>
    key === 'icon' ? '[icon]' : value
  );
}

function run() {
  console.log('Running Catalog CWV payload compaction tests (DOS/Rate#3805)');

  // 1. Realistic 40-item page slice byte reduction across all compaction layers
  const page40 = Array.from({ length: 40 }, (_, i) =>
    makeRichCatalogRow(i + 1)
  );
  const richRadar = makeRichRadar(page40);
  const fullRadarIndex = buildRadarIndex(richRadar);

  const rawRowsBytes = Buffer.byteLength(JSON.stringify(page40), 'utf8');
  const compactedRows = page40.map((row) =>
    compactCatalogCardProduct(row, { categorySlug: 'smartphones' })
  );
  const compactedRowsBytes = Buffer.byteLength(
    JSON.stringify(compactedRows),
    'utf8'
  );
  const rowReductionPct =
    ((rawRowsBytes - compactedRowsBytes) / rawRowsBytes) * 100;
  assert.ok(
    rowReductionPct >= 60,
    `Expected >=60% byte reduction on 40 catalog rows, got ${rowReductionPct.toFixed(1)}% (${rawRowsBytes}B -> ${compactedRowsBytes}B)`
  );

  // Verify unrendered heavy and deprecated fields are completely stripped from compacted rows
  for (const row of compactedRows) {
    const rec = row as unknown as Record<string, unknown>;
    for (const forbidden of [
      'expert_review_summary',
      'spec_provenance',
      'criteria_scores',
      'expert_criteria_scores',
      'colors',
      'created_at',
      'updated_at',
      'category_id',
      'description',
      'key_specs',
      'battery_mah',
      'variant_name',
      'item_variants',
    ]) {
      assert.equal(
        Object.hasOwn(rec, forbidden),
        false,
        `Compacted row must strip unrendered field "${forbidden}"`
      );
    }
    assert.ok(
      Array.isArray(row.images) &&
        row.images.length <= MAX_CATALOG_CARD_FALLBACK_IMAGES,
      `Compacted row images must be capped to ${MAX_CATALOG_CARD_FALLBACK_IMAGES}`
    );
    assert.ok(
      !row.images?.includes(row.thumbnail ?? ''),
      'Compacted row fallback images must exclude primary thumbnail'
    );
    const meta = row.metadata as Record<string, unknown> | undefined;
    assert.equal(
      meta && Object.hasOwn(meta, 'crawler_raw'),
      false,
      'Compacted row metadata must strip crawler_raw'
    );
    assert.equal(
      meta && Object.hasOwn(meta, 'price_spread_audit'),
      false,
      'Compacted row metadata must strip price_spread_audit'
    );
    const specs = row.specifications as Record<string, unknown> | undefined;
    for (const forbiddenSpecGroup of [
      'camera',
      'body',
      'battery',
      'connectivity',
    ]) {
      assert.equal(
        specs && Object.hasOwn(specs, forbiddenSpecGroup),
        false,
        `Compacted row specifications must strip unrendered ${forbiddenSpecGroup} group`
      );
    }
  }

  // ProductCardProps compaction byte reduction
  const fullCardProps40 = page40.map((row) =>
    buildPropsFromRow(row, 'smartphones', 'vi', fullRadarIndex, false)
  );
  const compactRadar = compactCatalogToolbarRadar(
    richRadar,
    page40.map((row) => row.slug)
  );
  const compactRadarIndex = buildRadarIndex(compactRadar);
  const compactCardProps40 = page40.map((row) =>
    buildPropsFromRow(row, 'smartphones', 'vi', compactRadarIndex, true)
  );
  const fullCardPropsBytes = Buffer.byteLength(
    fullCardProps40.map(serializeCardPropsForSize).join(','),
    'utf8'
  );
  const compactCardPropsBytes = Buffer.byteLength(
    compactCardProps40.map(serializeCardPropsForSize).join(','),
    'utf8'
  );
  const cardPropsReductionPct =
    ((fullCardPropsBytes - compactCardPropsBytes) / fullCardPropsBytes) * 100;
  assert.ok(
    cardPropsReductionPct >= 30,
    `Expected >=30% byte reduction on 40 ProductCardProps, got ${cardPropsReductionPct.toFixed(1)}% (${fullCardPropsBytes}B -> ${compactCardPropsBytes}B)`
  );

  // CategoryCatalogToolbar client-boundary wire payload reduction
  const legacyItemSlugMap: Record<string, string> = {};
  for (const row of page40) {
    const mapped = catalogRowSlug(row);
    if (mapped && mapped !== row.slug) {
      legacyItemSlugMap[row.slug] = mapped;
    }
  }
  const legacyToolbarPayload = {
    products: page40.map((p) =>
      toCatalogToolbarRow(
        withFormattedDisplayName(withoutSpecSheet(p), 'vi', {
          categorySlug: 'smartphones',
        })
      )
    ),
    dealRadar: slimRadarForSlugs(
      richRadar,
      page40.map((p) => p.slug)
    ),
    itemSlugBySlug: legacyItemSlugMap,
  };
  const compactedToolbarRows = compactCatalogToolbarRows(page40, {
    locale: 'vi',
    categorySlug: 'smartphones',
  });
  const compactedToolbarPayload = {
    products: compactedToolbarRows,
    dealRadar: compactRadar,
  };
  const legacyToolbarBytes = Buffer.byteLength(
    JSON.stringify(legacyToolbarPayload),
    'utf8'
  );
  const compactedToolbarBytes = Buffer.byteLength(
    JSON.stringify(compactedToolbarPayload),
    'utf8'
  );
  const toolbarReductionPct =
    ((legacyToolbarBytes - compactedToolbarBytes) / legacyToolbarBytes) * 100;
  assert.ok(
    toolbarReductionPct >= 30,
    `Expected >=30% wire byte reduction on CategoryCatalogToolbar props, got ${toolbarReductionPct.toFixed(1)}% (${legacyToolbarBytes}B -> ${compactedToolbarBytes}B)`
  );

  console.log(
    `  40-item reductions: rows=${rowReductionPct.toFixed(1)}% (${rawRowsBytes}B -> ${compactedRowsBytes}B), cardProps=${cardPropsReductionPct.toFixed(1)}% (${fullCardPropsBytes}B -> ${compactCardPropsBytes}B), toolbarWire=${toolbarReductionPct.toFixed(1)}% (${legacyToolbarBytes}B -> ${compactedToolbarBytes}B)`
  );

  // 2. Zero SSR regression on ProductCard across locales & product states
  const scenarioRows: Array<{
    label: string;
    categorySlug: string;
    row: ItemCatalogRow;
    expectEmptyExpertStars?: boolean;
    expectOrganization?: boolean;
    expectPct?: boolean;
    expectDiscontinued?: boolean;
  }> = [
    {
      label: 'rated flagship smartphone with genuine deal + variants',
      categorySlug: 'smartphones',
      row: page40[0]!,
    },
    {
      label: 'unrated expert smartphone (muted gray empty expert stars #3797)',
      categorySlug: 'smartphones',
      row: makeRichCatalogRow(101, {
        slug: 'pixel-9a-unrated-expert',
        item_slug: 'pixel-9a',
        expert_rating: null,
      }),
      expectEmptyExpertStars: true,
    },
    {
      label:
        'smartphone with zero expert_rating (muted gray empty expert stars #3797)',
      categorySlug: 'smartphones',
      row: makeRichCatalogRow(102, {
        slug: 'galaxy-a56-zero-expert',
        item_slug: 'galaxy-a56',
        expert_rating: 0,
      }),
      expectEmptyExpertStars: true,
    },
    {
      label: 'bank savings product with PCT currency and term_months',
      categorySlug: 'bank-savings',
      row: makeRichCatalogRow(103, {
        slug: 'vietcombank-savings-12m',
        item_slug: 'vietcombank-savings-12m',
        name: 'Vietcombank Savings',
        brand: 'Vietcombank',
        min_price: 4.8,
        max_price: 5.2,
        entity_type: 'service',
        metadata: {
          category_slug: 'bank-savings',
          currency: 'PCT',
          term_months: 12,
        },
        specifications: {
          category_slug: 'bank-savings',
          custom_fields: {
            term_months: 12,
            unused_field: 'drop-me',
          },
        },
        item_variants: [],
      }),
      expectPct: true,
    },
    {
      label: 'organization entity (banks) hides price and watchlist',
      categorySlug: 'banks',
      row: makeRichCatalogRow(104, {
        slug: 'techcombank',
        item_slug: 'techcombank',
        name: 'Techcombank',
        brand: 'Techcombank',
        entity_type: 'organization',
        min_price: 0,
        max_price: 0,
        merchant_count: 0,
        specifications: {
          category_slug: 'banks',
          custom_fields: {
            bank_type: 'joint_stock',
            unused_field: 'drop-me',
          },
        },
        item_variants: [],
      }),
      expectOrganization: true,
    },
    {
      label: 'discontinued smartphone keeps saleState badge',
      categorySlug: 'smartphones',
      row: makeRichCatalogRow(105, {
        slug: 'iphone-12-mini-discontinued',
        item_slug: 'iphone-12-mini',
        min_price: 0,
        max_price: 0,
        merchant_count: 0,
        metadata: {
          category_slug: 'smartphones',
          currency: 'VND',
          vn_sale_state: 'discontinued',
        },
        item_variants: [],
      }),
      expectDiscontinued: true,
    },
    {
      label: 'TV preserves screen size display title custom_fields',
      categorySlug: 'tvs',
      row: makeRichCatalogRow(106, {
        slug: 'lg-oled-c4-65',
        item_slug: 'lg-oled-c4',
        name: 'LG OLED C4',
        brand: 'LG',
        screen_size_inch: null,
        specifications: {
          category_slug: 'tvs',
          display: { refresh_rate_hz: 120, type: 'OLED' },
          custom_fields: {
            screen_size_inch: 65,
            panel_tech: 'OLED',
            resolution: '4K',
            extra_unused: 'drop',
          },
        },
        item_variants: [],
      }),
    },
    {
      label: 'sparse product with no images renders ImagePlaceholder',
      categorySlug: 'smartphones',
      row: makeRichCatalogRow(107, {
        slug: 'sparse-phone',
        item_slug: 'sparse-phone',
        thumbnail: null,
        images: [],
        rating_score: null,
        user_rating_weighted: null,
        average_rating: null,
        total_reviews: 0,
        authentic_review_count: 0,
        expert_rating: null,
        item_variants: [],
      }),
      expectEmptyExpertStars: true,
    },
  ];

  for (const locale of LOCALES) {
    for (const scenario of scenarioRows) {
      const fullProps = buildPropsFromRow(
        scenario.row,
        scenario.categorySlug,
        locale,
        fullRadarIndex,
        false
      );
      const compactProps = buildPropsFromRow(
        scenario.row,
        scenario.categorySlug,
        locale,
        compactRadarIndex,
        true
      );
      const fullHtml = renderCardHtml(locale, fullProps);
      const compactHtml = renderCardHtml(locale, compactProps);
      assert.equal(
        compactHtml,
        fullHtml,
        `SSR HTML mismatch for "${scenario.label}" (${locale})`
      );
      assert.equal(
        compactHtml.includes('rate-score-badge-expert'),
        false,
        `ProductCard must omit legacy bordered .rate-score-badge-expert pill box for "${scenario.label}" (${locale})`
      );
      const expectedUserIconClass =
        compactProps.userScore && compactProps.userScore > 0
          ? 'class="rate-role-ico is-user"'
          : 'class="rate-role-ico is-user is-muted"';
      assert.ok(
        compactHtml.includes(expectedUserIconClass),
        `Expected ${expectedUserIconClass} before buyer stars for "${scenario.label}" (${locale})`
      );
      if (
        scenario.expectEmptyExpertStars ||
        !(compactProps.expertScore && compactProps.expertScore > 0)
      ) {
        assert.ok(
          compactHtml.includes('rate-expert-stars is-empty') &&
            compactHtml.includes('class="rate-role-ico is-expert is-muted"'),
          `Expected borderless muted gray empty expert icon + stars (#3797, #3838) for "${scenario.label}" (${locale})`
        );
      } else {
        assert.ok(
          compactHtml.includes('class="rate-role-ico is-expert"'),
          `Expected active expert role icon (#3838) for "${scenario.label}" (${locale})`
        );
      }
      if (scenario.expectOrganization) {
        assert.ok(
          !compactHtml.includes('rate-product-card-price-row'),
          `Organization card must hide price row for "${scenario.label}" (${locale})`
        );
      }
      if (scenario.expectPct) {
        assert.ok(
          compactHtml.includes('%'),
          `PCT bank-savings card must render % rate for "${scenario.label}" (${locale})`
        );
      }
      if (scenario.expectDiscontinued) {
        assert.ok(
          compactHtml.includes('data-sale-state="discontinued"'),
          `Discontinued card must render discontinued sale state (${locale})`
        );
      }
    }
  }

  // 3. CategoryCatalogToolbar export parity (CSV, JSON, Markdown, itemSlugBySlug)
  const mixedCategories: Array<{
    categorySlug: string;
    rows: ItemCatalogRow[];
  }> = [
    { categorySlug: 'smartphones', rows: page40.slice(0, 12) },
    {
      categorySlug: 'bank-savings',
      rows: [
        scenarioRows[3]!.row,
        makeRichCatalogRow(201, {
          slug: 'bidv-savings-6m',
          item_slug: 'bidv-savings-6m',
          name: 'BIDV Savings 6M',
          brand: 'BIDV',
          min_price: 3.9,
          max_price: 4.1,
          expert_rating: 2.0, // 5-point scale raw score -> 4.0 out of 10 (2.0 stars)
          metadata: { category_slug: 'bank-savings', currency: 'PCT' },
          specifications: { category_slug: 'bank-savings' },
          item_variants: [],
        }),
      ],
    },
    {
      categorySlug: 'tvs',
      rows: [scenarioRows[6]!.row],
    },
    {
      categorySlug: 'tablets',
      rows: [
        makeRichCatalogRow(205, {
          slug: 'galaxy-tab-s9-128gb',
          item_slug: 'galaxy-tab-s9',
          name: 'Galaxy Tab S9',
          brand: 'Samsung',
          screen_size_inch: 11,
          has_5g: true,
          storage_gb: 128,
          key_specs: {},
          metadata: { category_slug: 'tablets' },
          specifications: { category_slug: 'tablets' },
          item_variants: [],
        }),
      ],
    },
  ];

  // Explicit VND override on a bank-savings row inside a smartphones toolbar
  // must retain explicit VND even after category_slug metadata is emitted.
  const crossCategoryVndRow = makeRichCatalogRow(206, {
    slug: 'promo-bonus',
    item_slug: 'promo-bonus',
    name: 'Promo Bonus Account',
    brand: 'ACB',
    min_price: 500_000,
    max_price: 1_000_000,
    metadata: { category_slug: 'bank-savings', currency: 'VND' },
    specifications: { category_slug: 'bank-savings' },
    item_variants: [],
  });
  const compactedCrossCatVnd = compactCatalogToolbarRows(
    [crossCategoryVndRow],
    {
      locale: 'vi',
      categorySlug: 'smartphones',
    }
  );
  assert.equal(
    resolveCatalogCsvCurrencyMode(compactedCrossCatVnd, 'smartphones'),
    'VND',
    'Cross-category bank-savings row with explicit VND on smartphones page must stay VND'
  );
  assert.equal(
    buildCatalogJsonProductEntry(
      compactedCrossCatVnd[0]!,
      1,
      null,
      buildCatalogItemSlugMap(compactedCrossCatVnd),
      'smartphones'
    ).currency,
    'VND',
    'JSON export must preserve explicit VND when retained category_slug defaults to PCT'
  );

  // Explicit VND override inside a PCT category must also stay intact (matching full row metadata)
  const mixedCurrencyBankRows = [
    scenarioRows[3]!.row,
    makeRichCatalogRow(202, {
      slug: 'promo-vnd-bonus',
      item_slug: 'promo-vnd-bonus',
      name: 'Promo Bonus Account',
      brand: 'ACB',
      min_price: 500_000,
      max_price: 1_000_000,
      metadata: { category_slug: 'bank-savings', currency: 'VND' },
      specifications: { category_slug: 'bank-savings' },
      item_variants: [],
    }),
  ];
  const compactedMixedBank = compactCatalogToolbarRows(mixedCurrencyBankRows, {
    locale: 'vi',
    categorySlug: 'bank-savings',
  });
  const fullMixedBank = mixedCurrencyBankRows.map((p) =>
    toCatalogToolbarRow(
      withFormattedDisplayName(p, 'vi', { categorySlug: 'bank-savings' })
    )
  );
  assert.equal(
    resolveCatalogCsvCurrencyMode(compactedMixedBank, 'bank-savings'),
    'MIXED',
    'Explicit VND override in bank-savings must produce MIXED CSV currency mode'
  );
  assert.deepEqual(
    buildCatalogCsvRow(
      compactedMixedBank[1]!,
      2,
      'bank-savings',
      null,
      buildCatalogItemSlugMap(compactedMixedBank)
    ),
    buildCatalogCsvRow(
      fullMixedBank[1]!,
      2,
      'bank-savings',
      null,
      buildCatalogItemSlugMap(fullMixedBank)
    ),
    'Explicit VND override row must match uncompacted row CSV output'
  );

  const mdTranslator = (key: CatalogMarkdownKey) => key;

  for (const { categorySlug, rows } of mixedCategories) {
    const slugs = rows.map((r) => r.slug);
    const legacyRadar = slimRadarForSlugs(richRadar, slugs);
    const compactedRadarForCat = compactCatalogToolbarRadar(richRadar, slugs);
    const legacyRadarIdx = buildRadarIndex(legacyRadar);
    const compactRadarIdx = buildRadarIndex(compactedRadarForCat);

    const legacyMap: Record<string, string> = {};
    for (const r of rows) {
      const m = catalogRowSlug(r);
      if (m && m !== r.slug) legacyMap[r.slug] = m;
    }

    for (const locale of LOCALES) {
      const legacyRows = rows.map((p) =>
        toCatalogToolbarRow(
          withFormattedDisplayName(withoutSpecSheet(p), locale, {
            categorySlug,
          })
        )
      );
      const compactRows = compactCatalogToolbarRows(
        rows.map((p) =>
          toCatalogToolbarRow(
            withFormattedDisplayName(withoutSpecSheet(p), locale, {
              categorySlug,
            })
          )
        ),
        {
          locale,
          categorySlug,
          preformattedNames: true,
        }
      );

      assert.deepEqual(
        buildCatalogItemSlugMap(compactRows),
        buildCatalogItemSlugMap(legacyRows, legacyMap),
        `buildCatalogItemSlugMap parity failed (${categorySlug}, ${locale})`
      );

      assert.deepEqual(
        buildCatalogCsvHeaders(
          resolveCatalogCsvCurrencyMode(compactRows, categorySlug)
        ),
        buildCatalogCsvHeaders(
          resolveCatalogCsvCurrencyMode(legacyRows, categorySlug)
        ),
        `CSV headers parity failed (${categorySlug}, ${locale})`
      );

      const legacySlugMapBuilt = buildCatalogItemSlugMap(legacyRows, legacyMap);
      const compactSlugMapBuilt = buildCatalogItemSlugMap(compactRows);
      for (let i = 0; i < rows.length; i += 1) {
        const legacyRow = legacyRows[i]!;
        const compactRow = compactRows[i]!;
        assert.deepEqual(
          buildCatalogCsvRow(
            compactRow,
            i + 1,
            categorySlug,
            getRadarSignal(compactRadarIdx, compactRow.slug),
            compactSlugMapBuilt
          ),
          buildCatalogCsvRow(
            legacyRow,
            i + 1,
            categorySlug,
            getRadarSignal(legacyRadarIdx, legacyRow.slug),
            legacySlugMapBuilt
          ),
          `CSV row parity failed for ${legacyRow.slug} (${categorySlug}, ${locale})`
        );
        assert.deepEqual(
          buildCatalogJsonProductEntry(
            compactRow,
            i + 1,
            getRadarSignal(compactRadarIdx, compactRow.slug),
            compactSlugMapBuilt,
            categorySlug
          ),
          buildCatalogJsonProductEntry(
            legacyRow,
            i + 1,
            getRadarSignal(legacyRadarIdx, legacyRow.slug),
            legacySlugMapBuilt,
            categorySlug
          ),
          `JSON entry parity failed for ${legacyRow.slug} (${categorySlug}, ${locale})`
        );
      }

      assert.equal(
        buildCatalogMarkdown(
          compactRows,
          'Category Title',
          (slug) => getRadarSignal(compactRadarIdx, slug),
          locale,
          mdTranslator,
          categorySlug
        ),
        buildCatalogMarkdown(
          legacyRows,
          'Category Title',
          (slug) => getRadarSignal(legacyRadarIdx, slug),
          locale,
          mdTranslator,
          categorySlug
        ),
        `Markdown parity failed (${categorySlug}, ${locale})`
      );
    }
  }

  // 4. Deal Radar toolbar compaction keeps unwrapRadarPayload truthy on empty matches
  const emptyMatchRadar = compactCatalogToolbarRadar(richRadar, [
    'slug-with-no-radar-match',
  ]);
  assert.ok(
    emptyMatchRadar !== null && unwrapRadarPayload(emptyMatchRadar) !== null,
    'compactCatalogToolbarRadar must return a non-null unwrapRadarPayload-valid shell when server radar exists so client skips redundant fetch'
  );
  assert.deepEqual(
    Object.keys(emptyMatchRadar),
    ['genuineDeals'],
    'Empty radar shell must omit empty fakeSaleTraps and priceSpreadLeaders arrays'
  );
  assert.equal(
    compactCatalogToolbarRadar(null, ['any-slug']),
    null,
    'Null server radar stays null'
  );

  // Verify TV custom_fields retention & unrendered custom_fields stripping
  const compactedTv = compactCatalogCardProduct(scenarioRows[6]!.row, {
    categorySlug: 'tvs',
  });
  const tvCustom = (
    compactedTv.specifications as unknown as {
      custom_fields?: Record<string, unknown>;
    }
  )?.custom_fields;
  assert.equal(
    tvCustom?.screen_size_inch,
    65,
    'TV custom_fields.screen_size_inch preserved'
  );
  assert.equal(
    tvCustom?.panel_tech,
    'OLED',
    'TV custom_fields.panel_tech preserved'
  );
  assert.equal(
    tvCustom?.resolution,
    '4K',
    'TV custom_fields.resolution preserved'
  );
  assert.equal(
    tvCustom && Object.hasOwn(tvCustom, 'extra_unused'),
    false,
    'TV unrendered custom_fields key stripped'
  );

  // Verify locale-prefixed PCT category path preserves explicit VND currency on ProductCard
  const localePrefixedVndOnPctProps = compactCatalogCardProps({
    ...buildPropsFromRow(
      page40[0]!,
      'smartphones',
      'en',
      fullRadarIndex,
      false
    ),
    categoryPath: '/en/bank-savings',
    currency: 'VND',
    minPrice: 500_000,
    maxPrice: 1_000_000,
  });
  assert.equal(
    localePrefixedVndOnPctProps.currency,
    'VND',
    'Explicit VND currency must NOT be omitted on locale-prefixed /en/bank-savings'
  );
  const localePrefixedHtml = renderCardHtml('en', localePrefixedVndOnPctProps);
  assert.ok(
    !localePrefixedHtml.includes('500,000%'),
    'Locale-prefixed /en/bank-savings with explicit VND must not render as %'
  );

  // 5. #3518 unrated guard (0 and negative), 5-point expert score, comma-decimal, and fallback caps
  const filteredReviewsRow = makeRichCatalogRow(301, {
    slug: 'filtered-reviews-phone',
    rating_score: null,
    user_rating_weighted: null,
    average_rating: 4.9,
    total_reviews: 50,
    authentic_review_count: 0,
  });
  const compactedFiltered = compactCatalogCardProduct(filteredReviewsRow, {
    categorySlug: 'smartphones',
  });
  assert.equal(
    resolveCompareEffectiveUserRating(compactedFiltered),
    0,
    '#3518 unrated guard must remain intact when authentic_review_count is 0'
  );

  const negativeAuthReviewsRow = makeRichCatalogRow(3011, {
    slug: 'negative-auth-reviews-phone',
    rating_score: null,
    user_rating_weighted: null,
    average_rating: 4.9,
    total_reviews: 50,
    authentic_review_count: -1,
  });
  const compactedNegativeAuth = compactCatalogCardProduct(
    negativeAuthReviewsRow,
    { categorySlug: 'smartphones' }
  );
  assert.equal(
    resolveCompareEffectiveUserRating(compactedNegativeAuth),
    0,
    '#3518 unrated guard must remain intact when authentic_review_count is negative'
  );

  const commaDecimalRow = makeRichCatalogRow(3012, {
    slug: 'comma-decimal-phone',
    screen_size_inch: '6,9' as unknown as number,
    expert_rating: '8,6' as unknown as number,
  });
  const compactedCommaCard = compactCatalogCardProduct(commaDecimalRow, {
    categorySlug: 'smartphones',
  });
  assert.equal(compactedCommaCard.screen_size_inch, 6.9);
  assert.equal(compactedCommaCard.expert_rating, 8.6);
  const compactedCommaToolbar = compactCatalogToolbarRows([commaDecimalRow], {
    locale: 'vi',
    categorySlug: 'smartphones',
  });
  assert.equal(compactedCommaToolbar[0]?.expert_rating, 8.6);

  const fivePointExpertRow = makeRichCatalogRow(302, {
    slug: 'five-point-expert-phone',
    expert_rating: 2.0,
  });
  const compactedFivePoint = compactCatalogCardProduct(fivePointExpertRow, {
    categorySlug: 'smartphones',
  });
  assert.equal(
    resolveCompareExpertRating10(compactedFivePoint),
    resolveCompareExpertRating10(fivePointExpertRow),
    '5-point scale raw expert_rating must not be double-scaled by compaction'
  );

  assert.equal(
    compactCatalogCardFallbacks(
      'https://cdn.example.com/a.webp',
      ['https://cdn.example.com/a.webp'],
      'https://cdn.example.com/a.webp'
    ),
    undefined,
    'Empty fallbacks must return undefined so ProductImage omits fallbackSrcs'
  );
  assert.deepEqual(
    compactCatalogCardFallbacks(
      'https://cdn.example.com/1.webp',
      [
        'https://cdn.example.com/1.webp',
        'https://cdn.example.com/2.webp',
        'https://cdn.example.com/3.webp',
        'https://cdn.example.com/4.webp',
      ],
      'https://cdn.example.com/1.webp'
    ),
    ['https://cdn.example.com/2.webp', 'https://cdn.example.com/3.webp'],
    `Fallbacks must exclude primary and cap to ${MAX_CATALOG_CARD_FALLBACK_IMAGES}`
  );
  assert.equal(
    compactCatalogCardFallbacks(
      'https://cdn.example.com/1.webp',
      ['https://cdn.example.com/2.webp'],
      'https://cdn.example.com/1.webp',
      0
    ),
    undefined,
    'maxFallbacks=0 must return undefined'
  );

  // Spec cap & omitted defaults on compactCatalogCardProps
  const oversizedProps = buildPropsFromRow(
    page40[0]!,
    'smartphones',
    'vi',
    fullRadarIndex,
    false
  );
  const propsWithExtraSpecs: ProductCardProps = {
    ...oversizedProps,
    specs: [
      { key: 's1', icon: null, label: 'Spec 1' },
      { key: 's2', icon: null, label: 'Spec 2' },
      { key: 's3', icon: null, label: 'Spec 3' },
      { key: 's4', icon: null, label: 'Spec 4' },
    ],
    saleState: 'on_sale',
    verified: false,
    hasMultipleVariantPrices: false,
    currency: 'VND',
  };
  const compactedExtra = compactCatalogCardProps(propsWithExtraSpecs);
  for (const deprecatedProp of [
    'specs',
    'tags',
    'description',
    'categoryLabel',
    'sizeChips',
    'hasMultipleVariantPrices',
  ] as const) {
    assert.equal(
      Object.hasOwn(compactedExtra, deprecatedProp),
      false,
      `compactCatalogCardProps must strip ignored deprecated prop "${deprecatedProp}"`
    );
  }
  assert.equal(
    Object.hasOwn(compactedExtra, 'currency'),
    false,
    'Default VND currency must be omitted on VND categories'
  );
  assert.equal(
    Object.hasOwn(compactedExtra, 'saleState'),
    false,
    'Default on_sale state must be omitted'
  );
  assert.equal(
    Object.hasOwn(compactedExtra, 'verified'),
    false,
    'Default verified=false must be omitted'
  );
  for (const state of [
    'sold_out',
    'not_listed',
    'no_stock',
    'discontinued',
    'coming_soon',
  ] as const) {
    const compactedState = compactCatalogCardProps({
      ...oversizedProps,
      saleState: state,
    });
    assert.equal(
      compactedState.saleState,
      state,
      `Non-default saleState "${state}" must be preserved`
    );
  }

  // 6. Null / sparse / hostile input safety
  assert.equal(
    compactCatalogCardProduct(null as unknown as ItemCatalogRow),
    null
  );
  assert.equal(
    compactCatalogCardProduct(undefined as unknown as ItemCatalogRow),
    undefined
  );

  const hostileRow = Object.create(null) as Record<string, unknown>;
  hostileRow.id = 'hostile-1';
  hostileRow.slug = 'hostile-slug\u0000\uD800';
  hostileRow.name = 'Hostile\u0007Name\uDFFF';
  hostileRow.brand = 'Brand';
  hostileRow.min_price = Number.NaN;
  hostileRow.max_price = Number.POSITIVE_INFINITY;
  hostileRow.merchant_count = -0;
  hostileRow.expert_rating = '0x10';
  Object.defineProperty(hostileRow, 'description', {
    enumerable: true,
    get() {
      throw new Error('boom-description');
    },
  });
  Object.defineProperty(hostileRow, 'images', {
    enumerable: true,
    value: (() => {
      const arr: unknown[] = ['https://cdn.example.com/ok.webp'];
      Object.defineProperty(arr, 1, {
        enumerable: true,
        get() {
          throw new Error('boom-slot');
        },
      });
      return arr;
    })(),
  });
  const safeHostile = compactCatalogCardProduct(
    hostileRow as unknown as ItemCatalogRow,
    { categorySlug: 'smartphones' }
  );
  assert.equal(safeHostile.slug, 'hostile-slug');
  assert.equal(safeHostile.name, 'HostileName');
  assert.equal(safeHostile.expert_rating, undefined);
  assert.equal(
    Object.hasOwn(safeHostile, 'description'),
    false,
    'Throwing or empty description must be omitted from compacted row'
  );
  const rawEmDash = String.fromCharCode(0x2014);
  const rawHtmlNdash = `&${'ndash'};`;
  assert.equal(
    sanitizeCatalogCardDescription(
      `<p>Flagship camera ${rawEmDash} lab score 9.2/10 ${rawHtmlNdash} Titanium frame</p>`
    ),
    'Flagship camera - lab score ★ 4.6 - Titanium frame'
  );
  assert.equal(safeHostile.thumbnail, 'https://cdn.example.com/ok.webp');

  const { proxy: revokedProxy, revoke } = Proxy.revocable({}, {});
  revoke();
  assert.doesNotThrow(() => {
    compactCatalogCardProduct(revokedProxy as unknown as ItemCatalogRow);
    compactCatalogCardProduct(
      page40[0]!,
      revokedProxy as unknown as { categorySlug?: string }
    );
    compactCatalogCardProps(null as unknown as ProductCardProps);
    compactCatalogCardProps(undefined as unknown as ProductCardProps);
    compactCatalogCardProps(revokedProxy as unknown as ProductCardProps);
    compactCatalogCardProps(
      oversizedProps,
      revokedProxy as unknown as { maxFallbackImages?: number }
    );
    compactCatalogToolbarRows([revokedProxy as unknown as ItemCatalogRow], {
      locale: 'vi',
      categorySlug: 'smartphones',
    });
    compactCatalogToolbarRows(
      page40.slice(0, 1),
      revokedProxy as unknown as { locale: string; categorySlug: string }
    );
    compactCatalogToolbarRows(page40.slice(0, 1), null);
    compactCatalogToolbarRadar(richRadar, null);
    compactCatalogToolbarRadar(
      richRadar,
      revokedProxy as unknown as readonly string[]
    );
  });

  // Hostile ProductCardProps: javascript: URLs, throwing getters, surrogate boundary, NaN/-0
  const hostileCardProps = {
    slug: 'bad\u0000slug',
    href: 'javascript:alert(1)',
    categoryPath: '/smartphones',
    name: `${'A'.repeat(511)}\uD83D\uDE80extra`,
    brand: 'Brand\u0007',
    thumbnail: 'javascript:alert(1)',
    imageFallbacks: ['javascript:alert(2)', 'https://cdn.example.com/ok.webp'],
    sizeChips: [
      { label: 'Evil', href: 'javascript:alert(3)' },
      { label: 'BackslashOpenRedirect', href: '/\\evil.com/phish' },
      { label: '256GB', href: '/smartphones/ok?v=256' },
    ],
    userScore: Number.NaN,
    reviewCount: Number.POSITIVE_INFINITY,
    expertScore: -0,
    radarSignal: getRadarSignal(fullRadarIndex, page40[0]!.slug),
    minPrice: Number.NaN,
    maxPrice: -500,
    merchantCount: -0,
  } as unknown as ProductCardProps;
  const safeCardProps = compactCatalogCardProps(hostileCardProps);
  assert.equal(safeCardProps.slug, 'badslug');
  assert.equal(safeCardProps.href, '/smartphones', 'javascript: href rejected');
  assert.equal(safeCardProps.thumbnail, null, 'javascript: thumbnail rejected');
  assert.equal(
    Object.hasOwn(safeCardProps, 'imageFallbacks'),
    false,
    'No fallbacks emitted when thumbnail is null'
  );
  assert.equal(
    Object.hasOwn(safeCardProps, 'sizeChips'),
    false,
    'Deprecated sizeChips prop must be completely omitted from compactCatalogCardProps'
  );
  assert.equal(
    safeCardProps.name,
    'A'.repeat(511),
    'UTF-16 surrogate pair at truncation boundary must not leave a lone high surrogate'
  );
  assert.equal(safeCardProps.userScore, null);
  assert.equal(safeCardProps.expertScore, null);
  assert.equal(safeCardProps.reviewCount, 0);
  assert.equal(safeCardProps.minPrice, 0);
  assert.equal(safeCardProps.maxPrice, 0);
  assert.equal(Object.is(safeCardProps.merchantCount, -0), false);

  // Proxy with throwing getOwnPropertyDescriptor trap must not crash compactCatalogCardProps
  const throwingDescriptorProxy = new Proxy(
    {},
    {
      getOwnPropertyDescriptor() {
        throw new Error('boom-descriptor');
      },
    }
  );
  assert.doesNotThrow(() => {
    compactCatalogCardProps(
      throwingDescriptorProxy as unknown as ProductCardProps
    );
  });

  // Whitespace/control chars in slug without item_slug must NOT inject phantom item_slug
  const dirtySlugRow = makeRichCatalogRow(305, {
    slug: 'iphone-16\n',
    item_slug: undefined,
  });
  const dirtyToolbarRow = compactCatalogToolbarRows([dirtySlugRow], {
    locale: 'vi',
    categorySlug: 'smartphones',
  })[0];
  assert.equal(dirtyToolbarRow?.slug, 'iphone-16');
  assert.equal(
    dirtyToolbarRow && Object.hasOwn(dirtyToolbarRow, 'item_slug'),
    false,
    'Whitespace/control chars in slug must not inject a phantom item_slug'
  );

  // authentic_review_count=0 must stay preserved even when average_rating is null
  const unratedWithoutAvgRow = makeRichCatalogRow(306, {
    authentic_review_count: 0,
    average_rating: null,
    rating_score: 4.9,
    user_rating_weighted: 4.9,
    total_reviews: 12,
  });
  const compactedUnratedWithoutAvg = compactCatalogCardProduct(
    unratedWithoutAvgRow,
    { categorySlug: 'smartphones' }
  );
  assert.equal(
    compactedUnratedWithoutAvg.authentic_review_count,
    0,
    'authentic_review_count=0 must be preserved when ratings/reviews exist even without average_rating'
  );
  // #4727: explicit authentic_review_count=0 must yield 0 through the full
  // production pipeline (compactCatalogToolbarRows -> CSV & Markdown exports)
  // and never leak total_reviews=12.
  assert.equal(
    resolveEffectiveReviewCount(compactedUnratedWithoutAvg),
    0,
    '#4727: explicit authentic_review_count=0 must never fall back to total_reviews'
  );
  const compactedSpamToolbarRows = compactCatalogToolbarRows(
    [unratedWithoutAvgRow],
    { categorySlug: 'smartphones', locale: 'en' }
  );
  assert.equal(compactedSpamToolbarRows.length, 1);
  assert.equal(
    resolveEffectiveReviewCount(compactedSpamToolbarRows[0]),
    0,
    '#4727: compactCatalogToolbarRows must not leak total_reviews=12 when authentic_review_count=0'
  );
  const spamFilteredCsvRow = buildCatalogCsvRow(
    compactedSpamToolbarRows[0]!,
    1,
    'smartphones',
    null
  );
  assert.equal(
    spamFilteredCsvRow[7],
    '0',
    '#4727: CSV export authentic review count must be 0 after toolbar compaction when authentic_review_count=0 and total_reviews=12'
  );
  const spamFilteredMarkdown = buildCatalogMarkdown(
    compactedSpamToolbarRows,
    'Smartphones',
    () => null,
    'en',
    (key) => key,
    'smartphones'
  );
  const spamMdDataLine = spamFilteredMarkdown
    .split('\n')
    .find((line) => line.startsWith('| 1 |'));
  assert.ok(
    spamMdDataLine,
    'expected markdown data row for compacted 0/12 item'
  );
  const spamMdCols = spamMdDataLine
    .split('|')
    .map((c) => c.trim())
    .filter(Boolean);
  assert.equal(
    spamMdCols[5],
    '0',
    '#4727: Markdown export authentic review count must be 0 after toolbar compaction when authentic_review_count=0 and total_reviews=12'
  );

  // item_variants is stripped from compactCatalogCardProduct after variant pills were removed from ProductCard (DOS/Rate#4751)
  const sharedPrefix = 'variant-' + 'a'.repeat(70);
  const longVariantRow = makeRichCatalogRow(307, {
    item_variants: [
      {
        id: 'var-a',
        variant_key: `${sharedPrefix}-256gb`,
        variant_name: '256GB',
        storage_gb: 256,
        min_price: 20_000_000,
      },
      {
        id: 'var-b',
        variant_key: `${sharedPrefix}-512gb`,
        variant_name: '512GB',
        storage_gb: 512,
        min_price: 24_000_000,
      },
    ],
  });
  const compactedLongVariants = compactCatalogCardProduct(longVariantRow, {
    categorySlug: 'smartphones',
  });
  assert.equal(
    Object.hasOwn(
      compactedLongVariants as unknown as Record<string, unknown>,
      'item_variants'
    ),
    false,
    'compactCatalogCardProduct must strip item_variants (DOS/Rate#4751)'
  );

  // Malformed fallback URLs must NOT consume fallback slots before valid backups
  const fallbacksWithMalformedPrefix = compactCatalogCardFallbacks(
    'https://cdn.rate.vn/primary.webp',
    [
      'https://bad host/broken-1.jpg',
      'https://[invalid-host/broken-2.jpg',
      'https://user:pass@cdn.rate.vn/creds.jpg',
      'https://cdn.rate.vn/back\\\\slash.jpg',
      'https://cdn.rate.vn/valid-backup-1.webp',
      '/images/valid-backup-2.webp',
      'https://cdn.rate.vn/valid-backup-3.webp',
    ],
    'https://cdn.rate.vn/primary.webp'
  );
  assert.deepEqual(
    fallbacksWithMalformedPrefix,
    ['https://cdn.rate.vn/valid-backup-1.webp', '/images/valid-backup-2.webp'],
    'Malformed URLs must be rejected before applying the fallback image cap'
  );

  // 7. Sidebar category compaction (DOS/Rate#4036): drop UUID id/parent_id/icon/display_order
  const fullSidebarCategories: RateCategoryItem[] = Array.from(
    { length: 38 },
    (_, idx) => ({
      id: `22222222-2222-4222-8222-${String(idx + 1).padStart(12, '0')}`,
      parent_id:
        idx % 3 === 0
          ? null
          : `33333333-3333-4333-8333-${String(idx).padStart(12, '0')}`,
      slug: `category-${idx + 1}`,
      name: `Category Display Name ${idx + 1}`,
      icon: `bi-grid-${idx + 1}`,
      display_order: idx + 1,
    })
  );
  const compactSidebarCategories: CompactCatalogSidebarCategory[] =
    compactCatalogSidebarCategories(fullSidebarCategories);
  // Compile-time check: ListSidebarOneProps['categories'] accepts both full and compact arrays.
  const fullSidebarProp: ListSidebarOneProps['categories'] =
    fullSidebarCategories;
  const compactSidebarProp: ListSidebarOneProps['categories'] =
    compactSidebarCategories;
  assert.equal(fullSidebarProp.length, 38);
  assert.equal(compactSidebarProp.length, 38);

  const rawSidebarBytes = Buffer.byteLength(
    JSON.stringify(fullSidebarCategories),
    'utf8'
  );
  const compactSidebarBytes = Buffer.byteLength(
    JSON.stringify(compactSidebarCategories),
    'utf8'
  );
  const sidebarReductionPct =
    ((rawSidebarBytes - compactSidebarBytes) / rawSidebarBytes) * 100;
  assert.ok(
    sidebarReductionPct >= 55,
    `Expected >=55% byte reduction on 38 sidebar categories, got ${sidebarReductionPct.toFixed(1)}% (${rawSidebarBytes}B -> ${compactSidebarBytes}B)`
  );
  for (let i = 0; i < fullSidebarCategories.length; i += 1) {
    const rawCat = fullSidebarCategories[i]!;
    const slimCat = compactSidebarCategories[i]!;
    assert.deepEqual(
      Object.keys(slimCat),
      ['slug', 'name'],
      'Compacted sidebar category must only retain slug and name keys'
    );
    assert.equal(slimCat.slug, rawCat.slug);
    assert.equal(slimCat.name, rawCat.name);
  }

  // Order preservation, case-insensitive deduplication, sanitization, and hostile input safety
  const throwingSidebarEntry = {
    slug: 'throwing-cat',
    name: 'Valid Name',
  };
  Object.defineProperty(throwingSidebarEntry, 'id', {
    enumerable: true,
    get() {
      throw new Error('boom-sidebar-id');
    },
  });
  const throwingSlugEntry: Record<string, unknown> = { name: 'Ignored' };
  Object.defineProperty(throwingSlugEntry, 'slug', {
    enumerable: true,
    get() {
      throw new Error('boom-sidebar-slug');
    },
  });
  const throwingNameEntry: Record<string, unknown> = { slug: 'ignored-cat' };
  Object.defineProperty(throwingNameEntry, 'name', {
    enumerable: true,
    get() {
      throw new Error('boom-sidebar-name');
    },
  });
  const dirtySidebarCategories = [
    {
      id: 'uuid-1',
      slug: '  smartphones\u0000\uD800  ',
      name: '  Smart\n\t  Phones\u0007\uDFFF  ',
      parent_id: 'uuid-parent',
      icon: 'phone',
      display_order: 1,
    },
    {
      id: 'uuid-dup',
      slug: 'SMARTPHONES',
      name: 'Duplicate Case Variant',
    },
    { slug: '__proto__', name: 'Unsafe Proto' },
    { slug: 'constructor', name: 'Unsafe Constructor' },
    { slug: 'prototype', name: 'Unsafe Prototype' },
    { slug: '   ', name: 'Empty Slug' },
    { slug: 'empty-name', name: ' \t\n ' },
    null,
    'not-an-object',
    revokedProxy,
    throwingSlugEntry,
    throwingNameEntry,
    throwingSidebarEntry,
    {
      slug: `${'s'.repeat(63)}\uD83D\uDE80extra`,
      name: `${'N'.repeat(119)}\uD83D\uDE80extra`,
    },
  ];
  assert.deepEqual(
    compactCatalogSidebarCategories(
      dirtySidebarCategories as unknown as RateCategoryItem[]
    ),
    [
      { slug: 'smartphones', name: 'Smart Phones' },
      { slug: 'throwing-cat', name: 'Valid Name' },
      { slug: 's'.repeat(63), name: 'N'.repeat(119) },
    ],
    'compactCatalogSidebarCategories must preserve order, dedupe case-insensitively, sanitize control/surrogate chars, and ignore unsafe/hostile entries'
  );
  const sparseSidebarCategories = new Array(5);
  sparseSidebarCategories[2] = {
    id: 'uuid-sparse',
    slug: 'laptops',
    name: 'Laptops',
  };
  assert.deepEqual(
    compactCatalogSidebarCategories(
      sparseSidebarCategories as unknown as RateCategoryItem[]
    ),
    [{ slug: 'laptops', name: 'Laptops' }],
    'compactCatalogSidebarCategories must safely handle sparse arrays'
  );
  assert.deepEqual(compactCatalogSidebarCategories(null), []);
  assert.deepEqual(compactCatalogSidebarCategories(undefined), []);
  assert.deepEqual(
    compactCatalogSidebarCategories(
      revokedProxy as unknown as readonly RateCategoryItem[]
    ),
    []
  );
  const oversizedSidebarCategories = Array.from({ length: 90 }, (_, idx) => ({
    slug: `cat-${idx}`,
    name: `Cat ${idx}`,
  }));
  assert.equal(
    compactCatalogSidebarCategories(oversizedSidebarCategories).length,
    MAX_CATALOG_SIDEBAR_CATEGORIES,
    `compactCatalogSidebarCategories must cap entries to ${MAX_CATALOG_SIDEBAR_CATEGORIES}`
  );

  // 8. Static source checks: ItemList JSON-LD stays before card compaction, #4036 Flight trims, RSC conditional spreads, & no em/en-dashes
  const pageSrc = readFileSync(
    join(webSrcDir, 'app/[locale]/smartphones/page.tsx'),
    'utf8'
  );
  const sidebarSrc = readFileSync(
    join(webSrcDir, 'app/[locale]/components/list-sidebar-one.tsx'),
    'utf8'
  );
  const productCardSrc = readFileSync(
    join(webSrcDir, 'components/product/ProductCard.tsx'),
    'utf8'
  );
  const helperSrc = readFileSync(
    join(webSrcDir, 'components/product/compact-catalog-card.ts'),
    'utf8'
  );
  const catalogGridSrc = readFileSync(
    join(webSrcDir, 'components/catalog/CatalogProductGrid.tsx'),
    'utf8'
  );
  const catalogGridItemSrc = readFileSync(
    join(webSrcDir, 'components/catalog/catalog-grid-item.ts'),
    'utf8'
  );
  const catalogMessagesSrc = readFileSync(
    join(webSrcDir, 'components/catalog/CatalogMessages.tsx'),
    'utf8'
  );
  const catalogMessagesProviderSrc = readFileSync(
    join(webSrcDir, 'components/catalog/CatalogMessagesProvider.tsx'),
    'utf8'
  );
  const testSrc = readFileSync(fileURLToPath(import.meta.url), 'utf8');

  const itemListIdx = pageSrc.indexOf("'@type': 'ItemList'");
  const cardCompactionIdx = pageSrc.indexOf('compactCatalogCardProduct(');
  assert.ok(
    itemListIdx > 0 && cardCompactionIdx > itemListIdx,
    'smartphones/page.tsx must build ItemList JSON-LD from full products before card compaction'
  );
  for (const sym of [
    'compactCatalogCardProduct',
    'compactCatalogCardProps',
    'compactCatalogSidebarCategories',
    'compactCatalogToolbarRows',
    'compactCatalogToolbarRadar',
    'CatalogProductGrid',
    'toCatalogGridCardItem',
    'CatalogMessages',
  ]) {
    assert.ok(pageSrc.includes(sym), `smartphones/page.tsx must wire ${sym}`);
  }
  assert.match(
    pageSrc,
    /<LazyListSidebarOne[\s\S]*?categories=\{compactCatalogSidebarCategories\(\s*visibleSidebarCategories\s*\)\}/,
    'smartphones/page.tsx must pass compactCatalogSidebarCategories(visibleSidebarCategories) to <LazyListSidebarOne>'
  );
  assert.ok(
    pageSrc.includes('item.slug || item.id') &&
      catalogGridSrc.includes('<div key={item.key}>'),
    'smartphones/page.tsx and CatalogProductGrid must use slug-first item.slug || item.id keys (#4036, #4598)'
  );
  assert.equal(
    pageSrc.includes('<div key={item.id}>'),
    false,
    'smartphones/page.tsx must not use UUID key={item.id} on the catalog grid card wrapper div (#4036)'
  );
  const lazyToolbarOpenMatch = pageSrc.match(
    /<LazyCategoryCatalogToolbar\b([\s\S]*?)>/
  );
  assert.ok(
    lazyToolbarOpenMatch?.[1],
    'smartphones/page.tsx must render <LazyCategoryCatalogToolbar>'
  );
  assert.equal(
    /\bdealRadar\s*=/.test(lazyToolbarOpenMatch[1]),
    false,
    'smartphones/page.tsx must omit dealRadar prop on <LazyCategoryCatalogToolbar> so initial Flight drops the 11.4 KB radar blob (#4036)'
  );
  assert.ok(
    pageSrc.includes('getRadarSignal(radarIndex, item.slug)'),
    'smartphones/page.tsx must keep server-side radarIndex for catalog grid cards'
  );
  assert.equal(
    pageSrc.includes('description: item.description'),
    false,
    'smartphones/page.tsx must omit deprecated unused description prop from catalog card payloads (#4598)'
  );
  assert.match(
    pageSrc,
    /export async function generateMetadata[\s\S]*?await Promise\.all\(\[\s*params,\s*searchParams,\s*getCachedCategoryDirectoryFacets\('smartphones'\)/,
    'generateMetadata must parallelize params, searchParams, and facets in Promise.all (#4598)'
  );
  assert.match(
    pageSrc,
    /export default async function SmartphonesCatalogPage[\s\S]*?await Promise\.all\(\[params,\s*searchParams\]\)/,
    'SmartphonesCatalogPage must parallelize params and searchParams in Promise.all (#4598)'
  );
  const catalogContentStart = pageSrc.indexOf(
    'export async function CategoryCatalogContent'
  );
  const catalogContentMainPromiseAll = pageSrc.indexOf(
    'getCachedCategoryDirectoryFacets(categorySlug)',
    catalogContentStart
  );
  assert.equal(
    pageSrc
      .slice(catalogContentStart, catalogContentMainPromiseAll)
      .includes("await getTranslations({ locale, namespace: 'catalog' })"),
    false,
    'CategoryCatalogContent must not sequentially await catalog translations before the main Promise.all (#4598)'
  );
  const lazyToolbarBlockMatch = pageSrc.match(
    /<LazyCategoryCatalogToolbar\b[\s\S]*?<\/LazyCategoryCatalogToolbar>/
  );
  assert.ok(
    lazyToolbarBlockMatch?.[0],
    'smartphones/page.tsx must contain the LazyCategoryCatalogToolbar SSR facade block'
  );
  const lazyToolbarBlock = lazyToolbarBlockMatch[0];
  assert.equal(
    (lazyToolbarBlock.match(/<Select\b/g) ?? []).length,
    2,
    'LazyCategoryCatalogToolbar SSR facade must render both A and B <Select> elements'
  );
  assert.equal(
    (lazyToolbarBlock.match(/<option\b/g) ?? []).length,
    2,
    'LazyCategoryCatalogToolbar SSR facade must cap each <Select> to a single default <option> until hydration (#4036)'
  );
  assert.equal(
    /\.map\(/.test(lazyToolbarBlock),
    false,
    'LazyCategoryCatalogToolbar SSR facade must not map full option lists during SSR (#4036)'
  );
  for (const facadeAttr of [
    'defaultValue={toolbarDefaultSlugA}',
    'data-catalog-select="a"',
    "aria-label={t('toolbar.selectDeviceAAria')}",
    'defaultValue={toolbarDefaultSlugB}',
    'data-catalog-select="b"',
    "aria-label={t('toolbar.selectDeviceBAria')}",
    'className={`${toolbarFacadeSelectWidthClass} text-[14px]`}',
  ]) {
    assert.ok(
      lazyToolbarBlock.includes(facadeAttr),
      `LazyCategoryCatalogToolbar SSR facade must preserve ${facadeAttr}`
    );
  }
  assert.match(
    sidebarSrc,
    /export interface SidebarCategoryItem\s*\{[\s\S]*readonly slug:\s*string;[\s\S]*readonly name:\s*string;[\s\S]*readonly id\?:\s*string;/,
    'list-sidebar-one.tsx must widen categories input to minimal { slug, name } with optional id/parent_id/icon/display_order (#4036)'
  );
  assert.ok(
    productCardSrc.includes('...(safeImageFallbacks') &&
      /\.\.\.\(isOrganization \|\| isSavings\s*\?\s*\{ includeWatchlist: false \}\s*:\s*\{\}\)/.test(
        productCardSrc
      ) &&
      productCardSrc.includes(
        '...(compareItemCurrency ? { currency: compareItemCurrency } : {})'
      ),
    'ProductCard must omit optional client-boundary props via conditional spread so React Flight never serializes "$undefined"'
  );
  // 9. #4598 CatalogProductGrid client boundary + CatalogMessages delta savings & SSR parity
  const gridRows54 = Array.from({ length: 54 }, (_, idx) =>
    makeRichCatalogRow(idx + 1)
  );
  const gridRadarIndex = buildRadarIndex(
    compactCatalogToolbarRadar(
      makeRichRadar(gridRows54),
      gridRows54.map((r) => r.slug)
    )
  );
  const gridCards54 = gridRows54.map((row) => {
    const compactedRow = compactCatalogCardProduct(row, {
      categorySlug: 'smartphones',
    });
    const fullProps = buildPropsFromRow(
      compactedRow,
      'smartphones',
      'vi',
      gridRadarIndex,
      true
    );
    const { radarSignal, description: _ignoredDesc, ...restProps } = fullProps;
    const compactedProps = compactCatalogCardProps(restProps);
    const wireItem = toCatalogGridCardItem(
      compactedRow.slug || compactedRow.id,
      compactedProps,
      radarSignal,
      '/smartphones'
    );
    return { compactedProps, radarSignal, wireItem };
  });
  const gridWireBytes = Buffer.byteLength(
    JSON.stringify(gridCards54.map((entry) => entry.wireItem)),
    'utf8'
  );
  const fullGridPropsBytes = Buffer.byteLength(
    JSON.stringify(
      gridCards54.map((entry) => ({
        ...entry.compactedProps,
        radarSignal: entry.radarSignal,
      }))
    ),
    'utf8'
  );
  assert.ok(
    gridWireBytes < fullGridPropsBytes && gridWireBytes < 45_000,
    `Expected 54 slim CatalogGridCardItem payloads < full props and < 45 KB, got ${gridWireBytes}B (vs ${fullGridPropsBytes}B)`
  );
  for (const entry of gridCards54) {
    assert.equal(
      'description' in (entry.wireItem as unknown as Record<string, unknown>),
      false,
      'CatalogGridCardItem must omit deprecated description field'
    );
    assert.equal(
      'categoryPath' in (entry.wireItem as unknown as Record<string, unknown>),
      false,
      'CatalogGridCardItem must omit grid-level categoryPath field'
    );
    assert.equal(
      'verified' in (entry.wireItem as unknown as Record<string, unknown>),
      false,
      'CatalogGridCardItem must omit grid-level verified field'
    );
  }

  for (const locale of LOCALES) {
    const localeMsgs = messagesForLocale(locale);
    const sharedMsgs = pickClientMessages(localeMsgs);
    const sampleItems = gridCards54.slice(0, 6);
    const gridHtml = renderToStaticMarkup(
      React.createElement(
        AppRouterContext.Provider,
        { value: mockRouter },
        React.createElement(
          IntlProvider,
          {
            locale,
            messages: sharedMsgs,
            timeZone: 'Asia/Ho_Chi_Minh',
          },
          React.createElement(
            CatalogMessages,
            {
              messages: localeMsgs,
              categorySlug: 'smartphones',
            },
            React.createElement(CatalogProductGrid, {
              categoryPath: '/smartphones',
              items: sampleItems.map((entry) => entry.wireItem),
            })
          )
        )
      )
    );
    const directHtml = renderToStaticMarkup(
      React.createElement(
        AppRouterContext.Provider,
        { value: mockRouter },
        React.createElement(
          IntlProvider,
          {
            locale,
            messages: localeMsgs,
            timeZone: 'Asia/Ho_Chi_Minh',
          },
          React.createElement(
            'div',
            { className: 'rate-catalog-grid' },
            sampleItems.map((entry) =>
              React.createElement(
                'div',
                { key: entry.wireItem.key },
                React.createElement(ProductCard, {
                  ...entry.compactedProps,
                  radarSignal: entry.radarSignal,
                })
              )
            )
          )
        )
      )
    );
    assert.equal(
      gridHtml,
      directHtml,
      `CatalogMessages + CatalogProductGrid SSR HTML must match direct ProductCard grid byte-for-byte (${locale})`
    );
    assert.ok(
      gridHtml.includes('rate-stars') && !gridHtml.includes('/10'),
      `CatalogProductGrid must preserve 5-star ratings with zero /10 display (${locale})`
    );

    const legacyCatalogMsgs = pickClientMessages(localeMsgs, 'catalog', {
      categorySlug: 'smartphones',
    });
    const deltaCatalogMsgs = pickCatalogClientMessages(
      localeMsgs,
      'smartphones'
    );
    for (const sharedKey of [
      'rate',
      'errors',
      'compare',
      'deals',
      'watchlist',
      'starRating',
    ]) {
      assert.equal(
        sharedKey in deltaCatalogMsgs,
        false,
        `pickCatalogClientMessages must omit shared "${sharedKey}" namespace (${locale})`
      );
    }
    assert.ok(
      deltaCatalogMsgs.catalog &&
        deltaCatalogMsgs.productCard &&
        deltaCatalogMsgs.saleState,
      `pickCatalogClientMessages must keep catalog, productCard, and saleState (${locale})`
    );
    const deltaProductCard = deltaCatalogMsgs.productCard as Record<
      string,
      unknown
    >;
    for (const deadCardKey of [
      'sources',
      'noImage',
      'sizesLabel',
      'plansLabel',
      'optionsLabel',
      'fallbackProductBrandCat',
      'fallbackProductCat',
      'fallbackProductBrand',
      'fallbackPlaceBrandCat',
      'fallbackPlaceCat',
      'fallbackServiceBrandCat',
      'fallbackServiceCat',
      'fallbackOrgCat',
      'fallbackGeneric',
      'viewDetails',
      'viewDetailsAria',
      'priceHistory',
      'priceHistoryAria',
      'priceHistoryTitle',
    ]) {
      assert.equal(
        Object.hasOwn(deltaProductCard, deadCardKey),
        false,
        `pickCatalogClientMessages must prune unused productCard.${deadCardKey} (${locale})`
      );
    }
    for (const liveCardKey of [
      'noReviews',
      'refPrice',
      'priceUpTo',
      'verified',
      'fromPrice',
    ]) {
      assert.ok(
        Object.hasOwn(deltaProductCard, liveCardKey),
        `pickCatalogClientMessages must retain live productCard.${liveCardKey} (${locale})`
      );
    }
    const legacyMsgBytes = Buffer.byteLength(
      JSON.stringify(legacyCatalogMsgs),
      'utf8'
    );
    const deltaMsgBytes = Buffer.byteLength(
      JSON.stringify(deltaCatalogMsgs),
      'utf8'
    );
    assert.ok(
      deltaMsgBytes < legacyMsgBytes,
      `CatalogMessages delta (${deltaMsgBytes}B) must be smaller than full ClientMessages catalog scope (${legacyMsgBytes}B) (${locale})`
    );
  }
  console.log(
    `  54-item CatalogProductGrid wire: ${gridWireBytes}B (${(gridWireBytes / 54).toFixed(0)}B/card)`
  );

  // 10. Wave 2 (#4751): measurable RSC Flight byte reduction & SSR parity across laptops, tablets, and places
  const wave2CatalogFixtures: Array<{
    readonly categorySlug: string;
    readonly minRowReductionPct: number;
    readonly minWireReductionPct: number;
    readonly rows: ItemCatalogRow[];
    readonly extraTags?: readonly string[];
  }> = [
    {
      categorySlug: 'laptops',
      minRowReductionPct: 65,
      minWireReductionPct: 35,
      rows: Array.from({ length: 20 }, (_, idx) =>
        makeRichCatalogRow(500 + idx, {
          slug: `macbook-pro-14-m4-16gb-512gb-${idx}`,
          item_slug: `macbook-pro-14-m4-${idx}`,
          name: `Apple MacBook Pro 14 M4 ${idx}`,
          brand: 'Apple',
          model: `MX2H3-${idx}`,
          variant_name: '16GB / 512GB',
          ram_gb: 16,
          storage_gb: 512,
          screen_size_inch: 14.2,
          battery_mah: 6200,
          has_5g: false,
          key_specs: {
            chip: 'Apple M4 Pro',
            screen: '14.2" Liquid Retina XDR 120Hz',
          },
          specifications: {
            category_slug: 'laptops',
            display: {
              size_inch: 14.2,
              refresh_rate_hz: 120,
              type: 'Mini-LED',
              resolution: '3024x1964',
            },
            hardware: {
              chipset: 'Apple M4 Pro',
              cpu: '12-core',
              gpu: '16-core',
              ram_gb: 16,
              storage_gb: 512,
            },
            battery: { fast_charging_w: 96 },
            connectivity: { nfc: false },
            custom_fields: {
              cpu_model: 'Apple M4 Pro',
              gpu_model: '16-core GPU',
              unused_laptop_blob: 'z'.repeat(160),
            },
          },
          metadata: {
            category_slug: 'laptops',
            currency: 'VND',
            crawler_raw: { fetched_at: '2026-12-20T00:00:00Z' },
          },
          item_variants: [
            {
              id: `lap-var-512-${idx}`,
              variant_key: '16gb-512gb',
              variant_name: '16GB / 512GB',
              storage_gb: 512,
              min_price: 39_990_000,
            },
            {
              id: `lap-var-1tb-${idx}`,
              variant_key: '24gb-1tb',
              variant_name: '24GB / 1TB',
              storage_gb: 1024,
              min_price: 49_990_000,
            },
          ],
        })
      ),
    },
    {
      categorySlug: 'tablets',
      minRowReductionPct: 65,
      minWireReductionPct: 35,
      rows: Array.from({ length: 20 }, (_, idx) =>
        makeRichCatalogRow(600 + idx, {
          slug: `ipad-pro-13-m4-256gb-5g-${idx}`,
          item_slug: `ipad-pro-13-m4-${idx}`,
          name: `Apple iPad Pro 13 M4 ${idx}`,
          brand: 'Apple',
          model: `MVX23-${idx}`,
          variant_name: '256GB 5G',
          ram_gb: 8,
          storage_gb: 256,
          screen_size_inch: 13,
          battery_mah: 10290,
          has_5g: true,
          specifications: {
            category_slug: 'tablets',
            display: {
              size_inch: 13,
              refresh_rate_hz: 120,
              type: 'Tandem OLED',
            },
            hardware: {
              chipset: 'Apple M4',
              ram_gb: 8,
              storage_gb: 256,
            },
            cellular: { has_5g: true },
            battery: { fast_charging_w: 35 },
            connectivity: { nfc: false },
          },
          metadata: {
            category_slug: 'tablets',
            currency: 'VND',
          },
          item_variants: [
            {
              id: `tab-var-256-${idx}`,
              variant_key: '256gb-wifi',
              variant_name: '256GB Wi-Fi',
              storage_gb: 256,
              min_price: 34_990_000,
            },
            {
              id: `tab-var-512-${idx}`,
              variant_key: '512gb-5g',
              variant_name: '512GB 5G',
              storage_gb: 512,
              min_price: 42_990_000,
            },
          ],
        })
      ),
    },
    {
      categorySlug: 'restaurants',
      minRowReductionPct: 65,
      minWireReductionPct: 20,
      extraTags: [
        '$$$',
        'Vietnamese Fine Dining',
        'District 1, Ho Chi Minh City',
      ],
      rows: Array.from({ length: 20 }, (_, idx) =>
        makeRichCatalogRow(700 + idx, {
          slug: `saigon-bistro-place-${idx}`,
          item_slug: `saigon-bistro-place-${idx}`,
          name: `Saigon Bistro District 1 #${idx}`,
          brand: 'Saigon Hospitality',
          model: '',
          variant_name: '',
          entity_type: 'place',
          ram_gb: null,
          storage_gb: null,
          screen_size_inch: null,
          battery_mah: null,
          has_5g: false,
          min_price: 250_000,
          max_price: 850_000,
          merchant_count: 1,
          metadata: {
            category_slug: 'restaurants',
            currency: 'VND',
            crawler_raw: { google_place_id: `ChIJ_place_${idx}` },
          },
          specifications: {
            category_slug: 'restaurants',
            battery: { fast_charging_w: 0 },
            connectivity: { nfc: true },
            custom_fields: {
              opening_hours: '08:00-22:00',
              unused_place_blob: 'p'.repeat(160),
            },
          },
          item_variants: [],
        })
      ),
    },
  ];

  for (const fixture of wave2CatalogFixtures) {
    const rawBytes = Buffer.byteLength(JSON.stringify(fixture.rows), 'utf8');
    const slimRows = fixture.rows.map((row) =>
      compactCatalogCardProduct(row, { categorySlug: fixture.categorySlug })
    );
    const slimBytes = Buffer.byteLength(JSON.stringify(slimRows), 'utf8');
    const rowDropPct = ((rawBytes - slimBytes) / rawBytes) * 100;
    assert.ok(
      rowDropPct >= fixture.minRowReductionPct,
      `${fixture.categorySlug}: expected >=${fixture.minRowReductionPct}% row byte reduction, got ${rowDropPct.toFixed(1)}% (${rawBytes}B -> ${slimBytes}B)`
    );

    const fixtureRadarIndex = buildRadarIndex(null);
    const legacyWireItems = fixture.rows.map((row) => {
      const full = buildPropsFromRow(
        row,
        fixture.categorySlug,
        'vi',
        fixtureRadarIndex,
        false
      );
      const withTags: ProductCardProps = fixture.extraTags
        ? { ...full, tags: [...(full.tags ?? []), ...fixture.extraTags] }
        : full;
      const { radarSignal, ...rest } = withTags;
      return toCatalogGridCardItem(
        row.slug || row.id,
        rest,
        radarSignal,
        `/${fixture.categorySlug}`
      );
    });
    const slimWireItems = slimRows.map((row) => {
      const compact = buildPropsFromRow(
        row,
        fixture.categorySlug,
        'vi',
        fixtureRadarIndex,
        true
      );
      const withTags: ProductCardProps = fixture.extraTags
        ? compactCatalogCardProps({
            ...compact,
            tags: [...(compact.tags ?? []), ...fixture.extraTags],
          })
        : compact;
      const { radarSignal, ...rest } = withTags;
      return toCatalogGridCardItem(
        row.slug || row.id,
        rest,
        radarSignal,
        `/${fixture.categorySlug}`
      );
    });
    const legacyWireBytes = Buffer.byteLength(
      JSON.stringify(legacyWireItems),
      'utf8'
    );
    const slimWireBytes = Buffer.byteLength(
      JSON.stringify(slimWireItems),
      'utf8'
    );
    const wireDropPct =
      ((legacyWireBytes - slimWireBytes) / legacyWireBytes) * 100;
    assert.ok(
      wireDropPct >= fixture.minWireReductionPct,
      `${fixture.categorySlug}: expected >=${fixture.minWireReductionPct}% CatalogGridCardItem Flight wire reduction, got ${wireDropPct.toFixed(1)}% (${legacyWireBytes}B -> ${slimWireBytes}B)`
    );

    // Every slim wire item omits deprecated ignored card fields.
    for (const wireItem of slimWireItems) {
      const rec = wireItem as unknown as Record<string, unknown>;
      for (const strippedWireKey of [
        'tags',
        'sizeChips',
        'hasMultipleVariantPrices',
        'description',
      ]) {
        assert.equal(
          Object.hasOwn(rec, strippedWireKey),
          false,
          `${fixture.categorySlug}: CatalogGridCardItem must omit ignored field "${strippedWireKey}"`
        );
      }
    }

    // Verify exact SSR HTML parity on first item across vi & en.
    for (const locale of LOCALES) {
      const fullProps = buildPropsFromRow(
        fixture.rows[0]!,
        fixture.categorySlug,
        locale,
        fixtureRadarIndex,
        false
      );
      const compactProps = buildPropsFromRow(
        fixture.rows[0]!,
        fixture.categorySlug,
        locale,
        fixtureRadarIndex,
        true
      );
      assert.equal(
        renderCardHtml(locale, compactProps),
        renderCardHtml(locale, fullProps),
        `${fixture.categorySlug} (${locale}): Wave 2 slimmed card must match full SSR HTML byte-for-byte`
      );
    }

    console.log(
      `  Wave 2 ${fixture.categorySlug}: rows=${rowDropPct.toFixed(1)}% (${rawBytes}B -> ${slimBytes}B), wire=${wireDropPct.toFixed(1)}% (${legacyWireBytes}B -> ${slimWireBytes}B)`
    );
  }

  for (const [label, src] of [
    ['compact-catalog-card.ts', helperSrc],
    ['list-sidebar-one.tsx', sidebarSrc],
    ['smartphones/page.tsx', pageSrc],
    ['CatalogProductGrid.tsx', catalogGridSrc],
    ['catalog-grid-item.ts', catalogGridItemSrc],
    ['CatalogMessages.tsx', catalogMessagesSrc],
    ['CatalogMessagesProvider.tsx', catalogMessagesProviderSrc],
    ['catalog-cwv-payload.test.ts', testSrc],
  ] as const) {
    assert.doesNotMatch(
      src,
      /[\u2013\u2014]|&[mn]dash;/,
      `${label} must not contain em-dashes or en-dashes`
    );
  }

  console.log('✅ catalog-cwv-payload suite passed');
}

run();
