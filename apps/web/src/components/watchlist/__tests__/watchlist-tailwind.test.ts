import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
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
import type { WatchlistItem } from '../watchlist-store';
import PriceWatchButton from '../PriceWatchButton';
import WatchlistComboOptimizer, {
  type ComboCartApiPayload,
} from '../WatchlistComboOptimizer';
import WatchlistWorkspace, {
  type LiveWatchlistDeal,
} from '../WatchlistWorkspace';

const testDir = path.dirname(fileURLToPath(import.meta.url));
const webSrcDir = path.resolve(testDir, '../../..');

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

const LEGACY_CLASS_PATTERNS: ReadonlyArray<readonly [string, RegExp]> = [
  ['btn-group / btn-close', /\b(?:btn-group|btn-close)(?:-\w+)?\b/],
  [
    'btn-* / btn',
    /(?:^|\s)btn(?:-(?:sm|primary|secondary|outline-\w+|warning|dark))?(?=\s|$)/,
  ],
  ['input-group*', /\binput-group(?:-lg|-text|-sm)?\b/],
  [
    'form-control / form-select / form-label / form-check / form-range',
    /\bform-(?:control|select|label|check(?:-\w+)?|range)\b/,
  ],
  ['alert-*', /\balert(?:-(?:light|dismissible|danger|success|warning))?\b/],
  ['progress / progress-bar', /\bprogress(?:-bar)?\b/],
  [
    'container / row / col-* / g-*',
    /(?:^|\s)(?:container(?:-fluid)?|col-(?:\d+|sm-|md-|lg-|xl-)\w*|row|g-[0-5])(?=\s|$)/,
  ],
  [
    'd-flex / d-grid / d-inline-flex / d-inline-block / d-block / d-none',
    /\bd-(?:inline-)?(?:flex|grid|block|none)\b/,
  ],
  [
    'flex-column / flex-fill / flex-shrink-0 / justify-content-* / align-items-*',
    /\b(?:flex-column|flex-md-row|flex-lg-row|flex-fill|flex-grow-1|flex-shrink-0|justify-content-\w+|align-items-\w+)\b/,
  ],
  [
    'bg-light / bg-white / bg-dark / bg-opacity-* / bg-*-subtle',
    /\bbg-(?:light|white|dark|opacity-\d+|(?:primary|success|warning|danger|info)-subtle)\b/,
  ],
  [
    'legacy text-* utilities',
    /\btext-(?:dark|muted|white(?:-50)?|secondary|danger|success|warning|info|primary(?:-emphasis)?|success-emphasis|uppercase|wrap|start|end|truncate|nowrap|decoration-(?:none|underline|line-through))\b/,
  ],
  [
    'mw-100 / w-100 / h-100 / rounded-3 / rounded-4 / rounded-circle / rounded-pill / shadow-sm',
    /\b(?:mw-100|w-100|h-100|rounded-(?:pill|circle|3|4)|shadow-sm)\b/,
  ],
  [
    'legacy spacing / font / display / border utilities',
    /(?:^|\s)(?:fw-(?:bold|semibold|medium|normal)|fs-[1-6]|h[1-6]|small|display-\d+|ms-auto|me-\d+|py-5|p-[1-5]|p-(?:md|lg)-[45]|pt-[23]|mb-[0-4]|mt-[1-3]|border-(?:0|top|2|secondary|opacity-\d+|success|(?:primary|success|warning|danger)-subtle)|list-unstyled|visually-hidden)(?=\s|$)/,
  ],
];

function extractHtmlClasses(html: string): string[] {
  const classes: string[] = [];
  for (const match of html.matchAll(/\bclass="([^"]*)"/g)) {
    classes.push(match[1] ?? '');
  }
  return classes;
}

function extractSourceClassStrings(src: string): string[] {
  const classes: string[] = [];
  for (const match of src.matchAll(/\bclassName\s*=\s*"([^"]*)"/g)) {
    classes.push(match[1] ?? '');
  }
  for (const match of src.matchAll(/\bclassName\s*=\s*\{([^}]*)\}/g)) {
    const expr = match[1] ?? '';
    for (const lit of expr.matchAll(/['"`]([^'"`]+)['"`]/g)) {
      classes.push(lit[1] ?? '');
    }
  }
  return classes;
}

function collectNonTestFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === '__tests__' || entry.name === 'node_modules') continue;
      out.push(...collectNonTestFiles(full));
    } else if (/\.(?:ts|tsx|scss|css)$/.test(entry.name)) {
      out.push(full);
    }
  }
  return out;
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
    max_price: minPrice + 1_500_000,
    avg_rating: 4.7,
    user_rating_weighted: 4.7,
    expert_rating: 8.8,
    review_count: 14,
    merchant_count: 4,
    created_at: '2026-10-01T00:00:00Z',
    updated_at: '2026-11-01T00:00:00Z',
    specifications: {},
    metadata: { category_slug: 'smartphones' },
  } as unknown as MasterProduct;
}

function main() {
  console.warn('Testing Watchlist Tailwind CSS v4 migration (DOS/Rate#2266)');

  // 1. Zero remaining btn-group / btn-close across apps/web/src (non-test files)
  //    and pruned Bootstrap partials in bootstrap.scss & style.scss.
  for (const filePath of collectNonTestFiles(webSrcDir)) {
    const src = readFileSync(filePath, 'utf8');
    const rel = path.relative(webSrcDir, filePath);
    assert.doesNotMatch(
      src,
      /\bbtn-(?:group|close)\b/,
      `${rel} must contain zero remaining btn-group or btn-close references`
    );
  }

  const bootstrapScss = readFileSync(
    path.join(webSrcDir, 'app/style/scss/bootstrap.scss'),
    'utf8'
  );
  assert.equal(
    bootstrapScss.includes("bootstrap/scss/button-group'"),
    false,
    'bootstrap.scss must prune bootstrap/scss/button-group'
  );
  assert.equal(
    bootstrapScss.includes("bootstrap/scss/close'"),
    false,
    'bootstrap.scss must prune bootstrap/scss/close'
  );

  const styleScss = readFileSync(
    path.join(webSrcDir, 'app/style/scss/style.scss'),
    'utf8'
  );
  assert.equal(
    styleScss.includes('.btn-close'),
    false,
    'style.scss must remove dead .btn-close rule'
  );

  const tailwindCss = readFileSync(
    path.join(webSrcDir, 'app/style/tailwind.css'),
    'utf8'
  );
  for (const expectedSource of [
    '@source "../../components";',
    '@source "../../app";',
    '@source not "../../**/__tests__";',
    '@source not "../../app/style";',
  ]) {
    assert.ok(
      tailwindCss.includes(expectedSource),
      `tailwind.css must include ${expectedSource}`
    );
  }

  const smartphonesPageSrc = readFileSync(
    path.join(webSrcDir, 'app/[locale]/smartphones/page.tsx'),
    'utf8'
  );
  assert.match(
    smartphonesPageSrc,
    /<IntentLink\b[^>]*aria-label=\{t\('page\.removeFilterAria'[\s\S]*?<CatalogUiIcon\b[^>]*name="x"/,
    'smartphones/page.tsx active filter chip dismiss link must use <CatalogUiIcon name="x"> instead of btn-close'
  );

  // 2. Source files are free of em/en-dashes and legacy Bootstrap className tokens.
  for (const rel of [
    '../PriceWatchButton.tsx',
    '../WatchlistComboOptimizer.tsx',
    '../WatchlistWorkspace.tsx',
    './watchlist-tailwind.test.ts',
  ] as const) {
    const src = readFileSync(new URL(rel, import.meta.url), 'utf8');
    assert.equal(
      /[\u2013\u2014]/.test(src),
      false,
      `${rel} must contain zero em-dashes or en-dashes`
    );
    if (rel === './watchlist-tailwind.test.ts') continue;
    for (const cls of extractSourceClassStrings(src)) {
      for (const [label, re] of LEGACY_CLASS_PATTERNS) {
        assert.doesNotMatch(
          cls,
          re,
          `${rel} className "${cls}" must not contain legacy pattern: ${label}`
        );
      }
    }
  }

  // 3. SSR rendering across vi, en, cs preserves hooks, primitives, 5-star rule,
  //    dark/light contrast tokens, and emits zero legacy Bootstrap classes.
  const catalogProducts = [
    makeCatalogProduct('p1', 'apple-iphone-16', 'Apple iPhone 16', 18_500_000),
    makeCatalogProduct(
      'p2',
      'apple-airpods-pro-2-usb-c',
      'Apple AirPods Pro 2 USB-C',
      5_000_000
    ),
  ];

  const watchedItems: WatchlistItem[] = [
    {
      slug: 'apple-iphone-16',
      name: 'Apple iPhone 16',
      brand: 'Apple',
      categoryPath: '/smartphones',
      thumbnail: null,
      priceWhenAdded: 19_500_000,
      targetPrice: 18_800_000,
      addedAt: '2026-10-15T10:00:00Z',
    },
  ];

  const liveDeals: Record<string, LiveWatchlistDeal> = {
    'apple-iphone-16': {
      product_href: '/smartphones/apple-iphone-16',
      slug: 'apple-iphone-16',
      current_min_price: 18_500_000,
      current_max_price: 20_500_000,
      merchant_count: 4,
      platform_count: 3,
      offer_platforms: ['shopee', 'tiki', 'cellphones'],
      best_offer: {
        id: 'offer-1',
        title: 'Apple iPhone 16 128GB',
        price: 18_500_000,
        original_price: 20_500_000,
        url: 'https://tiki.vn/iphone-16-p1.html',
        platform: 'tiki',
        merchant_name: 'Tiki Trading',
        is_official_mall: true,
      },
      size_required: true,
      radar_signal: {
        verdict: 'genuine_deal',
        savingsPct: 9.8,
        fakeMarkupPct: 0,
        spreadPct: 10.8,
        fakeSaleTrap: null,
        genuineDeal: {
          id: 'offer-1',
          verdict: 'genuine_all_time_low',
          verdictBadgeVi: 'Day gia da san',
          productSlug: 'apple-iphone-16',
          productName: 'Apple iPhone 16',
          brand: 'Apple',
          categorySlug: 'smartphones',
          productHref: '/smartphones/apple-iphone-16',
          imageUrl: null,
          platform: 'tiki',
          merchantId: 'store-tiki',
          merchantName: 'Tiki Trading',
          isOfficialMall: true,
          merchantRiskScore: 5,
          offerUrl: 'https://tiki.vn/iphone-16-p1.html',
          priceCurrent: 18_500_000,
          priceOriginal: 20_500_000,
          marketMedianPrice: 20_500_000,
          marketMinPrice: 18_500_000,
          marketMaxPrice: 20_500_000,
          savingsVsMedianVnd: 2_000_000,
          savingsVsMedianPct: 9.8,
          marketOfferCount: 4,
          claimedDiscountPct: 9.8,
          fakeMarkupPct: 0,
          jreviewsScore10: 9.4,
          explanationVi: 'Floor deal',
        },
        priceSpread: {
          id: 'sp-1',
          productSlug: 'apple-iphone-16',
          productName: 'Apple iPhone 16',
          brand: 'Apple',
          categorySlug: 'smartphones',
          productHref: '/smartphones/apple-iphone-16',
          imageUrl: null,
          platformCount: 3,
          offerCount: 4,
          minPrice: 18_500_000,
          maxPrice: 20_500_000,
          medianPrice: 19_500_000,
          spreadVnd: 2_000_000,
          spreadPct: 10.8,
          cheapestPlatform: 'tiki',
          cheapestMerchantName: 'Tiki Trading',
          cheapestOfferUrl: 'https://tiki.vn/iphone-16-p1.html',
          priciestPlatform: 'cellphones',
          priciestMerchantName: 'CellphoneS',
          explanationVi: 'Spread',
        },
      },
    },
  };

  const comboPayload: ComboCartApiPayload = {
    query: {
      items: ['apple-iphone-16', 'apple-airpods-pro-2-usb-c'],
      officialOnly: false,
      minTrust: 80,
      maxStores: 3,
      shippingVnd: 30_000,
    },
    items: [
      {
        requestedSlug: 'apple-iphone-16',
        resolvedSlug: 'apple-iphone-16',
        itemSlug: 'apple-iphone-16',
        masterProductId: 'p1',
        name: 'Apple iPhone 16',
        brand: 'Apple',
        categorySlug: 'smartphones',
        productHref: '/smartphones/apple-iphone-16',
        sizeRequired: false,
        retiredVariant: false,
        found: true,
        offerCount: 4,
      },
      {
        requestedSlug: 'apple-airpods-pro-2-usb-c',
        resolvedSlug: 'apple-airpods-pro-2-usb-c',
        itemSlug: 'apple-airpods-pro-2-usb-c',
        masterProductId: 'p2',
        name: 'Apple AirPods Pro 2 USB-C',
        brand: 'Apple',
        categorySlug: 'audio',
        productHref: '/audio/apple-airpods-pro-2-usb-c',
        sizeRequired: false,
        retiredVariant: false,
        found: true,
        offerCount: 3,
      },
    ],
    missingSlugs: [],
    singleStoreBest: null,
    multiStoreOptimal: {
      kind: 'multi_store',
      totalVnd: 23_530_000,
      itemsSubtotalVnd: 23_500_000,
      shippingVnd: 30_000,
      distinctStoreCount: 1,
      allOfficial: true,
      avgTrustScore: 92,
      allocations: [],
      storeGroups: [
        {
          storeKey: 'store-tiki',
          merchantId: 'store-tiki',
          merchantName: 'Tiki Trading',
          platform: 'tiki',
          isOfficial: true,
          riskScore: 8,
          trustScore: 92,
          itemCount: 1,
          shippingVnd: 30_000,
          itemsSubtotalVnd: 23_500_000,
          storeTotalVnd: 23_530_000,
          items: [
            {
              itemSlug: 'apple-iphone-16',
              itemName: 'Apple iPhone 16',
              offerId: 'o1',
              offerTitle: 'Apple iPhone 16 128GB',
              offerUrl: 'https://tiki.vn/iphone-16-p1.html',
              platform: 'tiki',
              storeKey: 'store-tiki',
              merchantId: 'store-tiki',
              merchantName: 'Tiki Trading',
              priceVnd: 18_500_000,
              isOfficial: true,
              riskScore: 8,
              trustScore: 92,
            },
          ],
          trustBadge: {
            verifiedSafe: true,
            badgeCode: 'verified_safe',
            reasons: [],
            failedReasons: [],
            signals: {
              dosafeRiskScore: 5,
              reviewRiskScore: 8,
              combinedTrustScore: 92,
              isOfficial: true,
              offerCount: 10,
              activeFakeDiscountCount: 0,
            },
            storeKey: 'store-tiki',
            merchantId: 'store-tiki',
            merchantName: 'Tiki Trading',
            platform: 'tiki',
            auditScope: 'merchant_wide',
            cartOfferCount: 1,
            cartFakeDiscountCount: 0,
          },
        },
      ],
    },
    savingsVsSingleStoreVnd: 0,
    savingsVsSingleStorePct: 0,
    cheapestPerItemSubtotalVnd: 23_500_000,
    uncoveredSlugs: ['apple-airpods-pro-2-usb-c'],
    merchantBadges: [],
    diagnostics: {
      itemCount: 2,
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

  for (const locale of ['vi', 'en', 'cs'] as const) {
    const pdvMessages = pickClientMessages(
      localeCatalogs[locale],
      'productDetail'
    );
    const btnHtml = renderToStaticMarkup(
      React.createElement(
        AppRouterContext.Provider,
        { value: mockRouter },
        React.createElement(
          IntlProvider,
          { locale, messages: pdvMessages, timeZone: 'Asia/Ho_Chi_Minh' },
          React.createElement(PriceWatchButton, {
            slug: 'apple-iphone-16',
            name: 'Apple iPhone 16',
            brand: 'Apple',
            categoryPath: '/smartphones',
            thumbnail: null,
            currentMinPrice: 18_500_000,
            defaultOpen: true,
          })
        )
      )
    );

    assert.match(
      btnHtml,
      /<button\b[^>]*data-slot="button"[^>]*aria-controls="[^"]+-editor"/,
      `${locale}: PriceWatchButton trigger preserves [data-slot="button"][aria-controls$="-editor"]`
    );
    assert.match(
      btnHtml,
      /<div\b[^>]*data-slot="card"[^>]*id="[^"]+-editor"/,
      `${locale}: PriceWatchButton popover preserves [id$="-editor"][data-slot="card"]`
    );
    assert.match(
      btnHtml,
      /rounded-\[var\(--rate-radius-btn\)\]/,
      `${locale}: PriceWatchButton buttons preserve 8px radius token`
    );
    assert.match(
      btnHtml,
      /border-\[var\(--rate-input-border\)\]/,
      `${locale}: PriceWatchButton input wrapper preserves contrast border token`
    );
    assert.match(btnHtml, /<a\b[^>]*data-slot="link"/);
    assert.match(btnHtml, /<p\b[^>]*text-fg-secondary!/);
    for (const cls of extractHtmlClasses(btnHtml)) {
      for (const [label, re] of LEGACY_CLASS_PATTERNS) {
        assert.doesNotMatch(
          cls,
          re,
          `${locale}: PriceWatchButton rendered class "${cls}" must not contain ${label}`
        );
      }
    }

    const wsMessages = pickClientMessages(localeCatalogs[locale], 'watchlist');
    const wsHtml = renderToStaticMarkup(
      React.createElement(
        AppRouterContext.Provider,
        { value: mockRouter },
        React.createElement(
          IntlProvider,
          { locale, messages: wsMessages, timeZone: 'Asia/Ho_Chi_Minh' },
          React.createElement(WatchlistWorkspace, {
            catalogProducts,
            locale,
            initialItems: watchedItems,
            initialEditingSlug: 'apple-iphone-16',
            initialLiveDeals: liveDeals,
            initialUnsubscribeState: {
              token: 'v1.test.sig',
              status: 'ready',
            },
            initialComboSlugs: ['apple-iphone-16', 'apple-airpods-pro-2-usb-c'],
            initialComboOptions: { shippingVnd: 30_000 },
            initialComboResult: comboPayload,
          })
        )
      )
    );

    for (const testId of [
      'watchlist-portfolio-strip',
      'download-watchlist-json-btn',
      'watchlist-unsubscribe-banner',
      'watchlist-unsubscribe-confirm-btn',
      'watchlist-unsubscribe-dismiss-btn',
      'watchlist-combo-optimizer',
      'watchlist-radar-signal',
      'watchlist-price-spread-badge',
      'watchlist-size-required',
      'watchlist-controls-bar',
      'watchlist-filter-all',
      'watchlist-filter-reached',
      'watchlist-sort-select',
      'watchlist-item-ratings',
    ]) {
      assert.ok(
        wsHtml.includes(`data-testid="${testId}"`),
        `${locale}: WatchlistWorkspace must preserve data-testid="${testId}"`
      );
    }
    assert.ok(
      wsHtml.includes('data-lazy-section="watchlist-combo-optimizer"'),
      `${locale}: WatchlistWorkspace sync SSR must render lazy combo placeholder (#3949)`
    );
    assert.ok(
      wsHtml.includes('aria-busy="true"'),
      `${locale}: WatchlistWorkspace lazy combo placeholder must expose aria-busy="true" (#3949)`
    );

    const comboHtml = renderToStaticMarkup(
      React.createElement(
        AppRouterContext.Provider,
        { value: mockRouter },
        React.createElement(
          IntlProvider,
          { locale, messages: wsMessages, timeZone: 'Asia/Ho_Chi_Minh' },
          React.createElement(WatchlistComboOptimizer, {
            watchedItems,
            catalogProducts,
            locale,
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

    for (const testId of [
      'watchlist-combo-optimizer',
      'combo-clear-btn',
      'combo-export-og-png-btn',
      'combo-copy-share-btn',
      'combo-selected-chips',
      'combo-diagnostics-alert',
      'combo-savings-summary',
      'combo-plan-single-store',
      'combo-plan-multi-store',
      'combo-verified-safe-badge',
    ]) {
      assert.ok(
        comboHtml.includes(`data-testid="${testId}"`),
        `${locale}: WatchlistComboOptimizer must preserve data-testid="${testId}"`
      );
    }

    assert.match(wsHtml, /data-slot="card"/);
    assert.match(wsHtml, /data-slot="button"/);
    assert.match(wsHtml, /data-slot="badge"/);
    assert.match(wsHtml, /data-slot="input"/);
    assert.match(wsHtml, /<a\b[^>]*data-slot="link"/);
    assert.match(wsHtml, /\brate-stars\b/);
    assert.match(wsHtml, /\brate-expert-stars\b/);
    assert.match(wsHtml, /border-\[var\(--rate-input-border\)\]/);
    assert.match(wsHtml, /<h1\b[^>]*text-fg-primary!/);
    assert.match(wsHtml, /<h2\b[^>]*text-fg-primary!/);
    assert.match(wsHtml + comboHtml, /<h3\b[^>]*text-fg-primary!/);
    assert.match(wsHtml, /<p\b[^>]*text-fg-secondary!/);
    assert.doesNotMatch(wsHtml, /\b\d+(?:[.,]\d+)?\s*\/\s*10(?![\d/])/);
    assert.doesNotMatch(comboHtml, /\b\d+(?:[.,]\d+)?\s*\/\s*10(?![\d/])/);

    for (const [surface, html] of [
      ['WatchlistWorkspace', wsHtml],
      ['WatchlistComboOptimizer', comboHtml],
    ] as const) {
      for (const rawCls of extractHtmlClasses(html)) {
        // CompareQuickToggle and ThumbImage fallback are outside this task's file scope.
        if (rawCls === 'd-inline-flex align-items-center flex-wrap gap-1') {
          continue;
        }
        const cls = rawCls.replace(
          ' d-inline-flex align-items-center justify-content-center',
          ''
        );
        for (const [label, re] of LEGACY_CLASS_PATTERNS) {
          assert.doesNotMatch(
            cls,
            re,
            `${locale}: ${surface} rendered class "${cls}" must not contain ${label}`
          );
        }
      }
    }

    const emptyHtml = renderToStaticMarkup(
      React.createElement(
        AppRouterContext.Provider,
        { value: mockRouter },
        React.createElement(
          IntlProvider,
          { locale, messages: wsMessages, timeZone: 'Asia/Ho_Chi_Minh' },
          React.createElement(WatchlistWorkspace, {
            catalogProducts,
            locale,
            initialItems: [],
          })
        )
      )
    );
    assert.match(emptyHtml, /data-testid="watchlist-combo-optimizer"/);
    assert.match(emptyHtml, /data-lazy-section="watchlist-combo-optimizer"/);
    assert.match(emptyHtml, /aria-busy="true"/);
    assert.match(emptyHtml, /data-testid="watchlist-quick-card-ratings"/);
    assert.match(emptyHtml, /\brate-expert-stars\b/);
    assert.doesNotMatch(emptyHtml, /\b\d+(?:[.,]\d+)?\s*\/\s*10(?![\d/])/);
    assert.match(emptyHtml, /<h3\b[^>]*text-fg-primary!/);

    const emptyComboHtml = renderToStaticMarkup(
      React.createElement(
        AppRouterContext.Provider,
        { value: mockRouter },
        React.createElement(
          IntlProvider,
          { locale, messages: wsMessages, timeZone: 'Asia/Ho_Chi_Minh' },
          React.createElement(WatchlistComboOptimizer, {
            watchedItems: [],
            catalogProducts,
            locale,
            initialSelectedSlugs: [],
          })
        )
      )
    );
    assert.match(emptyComboHtml, /data-testid="combo-empty-state"/);
    assert.doesNotMatch(emptyComboHtml, /\b\d+(?:[.,]\d+)?\s*\/\s*10(?![\d/])/);

    for (const [surface, html] of [
      ['empty WatchlistWorkspace', emptyHtml],
      ['empty WatchlistComboOptimizer', emptyComboHtml],
    ] as const) {
      for (const rawCls of extractHtmlClasses(html)) {
        const cls = rawCls.replace(
          ' d-inline-flex align-items-center justify-content-center',
          ''
        );
        for (const [label, re] of LEGACY_CLASS_PATTERNS) {
          assert.doesNotMatch(
            cls,
            re,
            `${locale}: ${surface} rendered class "${cls}" must not contain ${label}`
          );
        }
      }
    }
  }

  console.warn('All Watchlist Tailwind CSS v4 migration checks passed');
}

main();
