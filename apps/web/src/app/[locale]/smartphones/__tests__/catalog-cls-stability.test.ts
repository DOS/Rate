import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import Module from 'node:module';
import { dirname, join } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { createTranslator, NextIntlClientProvider } from 'next-intl';
import {
  AppRouterContext,
  type AppRouterInstance,
} from 'next/dist/shared/lib/app-router-context.shared-runtime';
import * as sass from 'sass';
import enMessages from '../../../../../locales/en.json';
import viMessages from '../../../../../locales/vi.json';
import ProductCard from '@/components/product/ProductCard';
import { EMPTY_RADAR_SIGNAL, type RadarSignal } from '@/lib/deal-radar';

const testDir = dirname(fileURLToPath(import.meta.url));
const webSrcDir = join(testDir, '..', '..', '..', '..');
const pagePath = join(webSrcDir, 'app/[locale]/smartphones/page.tsx');
const catalogPartialPath = join(webSrcDir, 'app/style/scss/_catalog.scss');
const catalogEntryPath = join(webSrcDir, 'app/style/scss/catalog.scss');
const styleEntryPath = join(webSrcDir, 'app/style/scss/style.scss');
const selfPath = fileURLToPath(import.meta.url);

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
  bfcacheId: 'test-catalog-cls-stability',
};

function messagesForLocale(locale: Locale): Record<string, unknown> {
  return (locale === 'vi' ? viMessages : enMessages) as unknown as Record<
    string,
    unknown
  >;
}

function stripTagContent(html: string, tagName: string): string {
  const lower = html.toLowerCase();
  const openPrefix = `<${tagName.toLowerCase()}`;
  const closeToken = `</${tagName.toLowerCase()}>`;
  let out = '';
  let cursor = 0;
  while (cursor < html.length) {
    const start = lower.indexOf(openPrefix, cursor);
    if (start === -1) {
      out += html.slice(cursor);
      break;
    }
    const nextChar = lower[start + openPrefix.length];
    if (nextChar && nextChar !== '>' && !/\s/.test(nextChar)) {
      out += html.slice(cursor, start + openPrefix.length);
      cursor = start + openPrefix.length;
      continue;
    }
    out += html.slice(cursor, start);
    const end = lower.indexOf(closeToken, start + openPrefix.length);
    if (end === -1) break;
    cursor = end + closeToken.length;
  }
  return out;
}

function splitTokens(classAttr: string): Set<string> {
  return new Set(classAttr.trim().split(/\s+/).filter(Boolean));
}

function makeSampleProducts() {
  return [
    {
      id: 'prod-1',
      slug: 'iphone-16-pro-max-256gb',
      item_slug: 'iphone-16-pro-max',
      name: 'iPhone 16 Pro Max 256GB',
      brand: 'Apple',
      category_id: 'cat-smartphones',
      thumbnail: '/img/devices/apple-iphone-16-pro-max-256gb.jpg',
      images: [],
      ram_gb: 8,
      storage_gb: 256,
      screen_size_inch: 6.9,
      battery_mah: 4685,
      has_5g: true,
      min_price: 28_990_000,
      max_price: 34_990_000,
      merchant_count: 12,
      avg_user_rating: 4.8,
      total_reviews: 45,
      authentic_review_count: 42,
      expert_rating: 9.2,
      key_specs: { chip: 'Apple A18 Pro', screen: '6.9 inch OLED' },
      specifications: {
        display: { refresh_rate_hz: 120 },
        battery: { fast_charging_w: 45 },
        connectivity: { nfc: true },
      },
      metadata: {},
      item_variants: [],
    },
    {
      id: 'prod-2',
      slug: 'samsung-galaxy-s25-ultra-256gb',
      item_slug: 'samsung-galaxy-s25-ultra',
      name: 'Galaxy S25 Ultra 256GB',
      brand: 'Samsung',
      category_id: 'cat-smartphones',
      thumbnail: '/img/devices/samsung-galaxy-s25-ultra-256gb.jpg',
      images: [],
      ram_gb: 12,
      storage_gb: 256,
      screen_size_inch: 6.9,
      battery_mah: 5000,
      has_5g: true,
      min_price: 27_490_000,
      max_price: 33_990_000,
      merchant_count: 9,
      avg_user_rating: 4.7,
      total_reviews: 31,
      authentic_review_count: 29,
      expert_rating: 8.8,
      key_specs: { chip: 'Snapdragon 8 Elite', screen: '6.9 inch AMOLED' },
      specifications: {
        display: { refresh_rate_hz: 120 },
        battery: { fast_charging_w: 45 },
        connectivity: { nfc: true },
      },
      metadata: {},
      item_variants: [],
    },
    {
      id: 'prod-3',
      slug: 'xiaomi-15-ultra-512gb',
      item_slug: 'xiaomi-15-ultra',
      name: 'Xiaomi 15 Ultra 512GB',
      brand: 'Xiaomi',
      category_id: 'cat-smartphones',
      thumbnail: null,
      images: [],
      ram_gb: 16,
      storage_gb: 512,
      screen_size_inch: 6.73,
      battery_mah: 5410,
      has_5g: true,
      min_price: 24_990_000,
      max_price: 27_990_000,
      merchant_count: 6,
      avg_user_rating: 4.6,
      total_reviews: 18,
      authentic_review_count: 16,
      expert_rating: 8.6,
      key_specs: { chip: 'Snapdragon 8 Elite', screen: '6.73 inch AMOLED' },
      specifications: {
        display: { refresh_rate_hz: 120 },
        battery: { fast_charging_w: 90 },
        connectivity: { nfc: true },
      },
      metadata: {},
      item_variants: [],
    },
  ];
}

describe('category catalog CLS stability (DOS/Rate#3965)', () => {
  it('enforces deterministic mobile hero stacking, hidden mobile Suspense fallback, and stacked results header in smartphones/page.tsx', () => {
    const pageSrc = readFileSync(pagePath, 'utf8');

    // Fix 1: Hero [data-testid="catalog-hero-stats"] stacks vertically below sm so the directory badge never straddles a wrap boundary.
    const heroStatsMatch = pageSrc.match(
      /data-testid="catalog-hero-stats"\s+className="([^"]+)"/
    );
    assert.ok(
      heroStatsMatch?.[1],
      'smartphones/page.tsx must define className on catalog-hero-stats'
    );
    const heroTokens = splitTokens(heroStatsMatch[1]);
    for (const token of [
      'flex',
      'flex-col',
      'items-start',
      'gap-[6px]',
      'sm:flex-row',
      'sm:flex-wrap',
      'sm:items-center',
      'sm:gap-x-[12px]',
      'lg:shrink-0',
    ]) {
      assert.ok(
        heroTokens.has(token),
        `catalog-hero-stats must include "${token}" (got "${heroStatsMatch[1]}")`
      );
    }
    assert.equal(
      heroTokens.has('flex-wrap'),
      false,
      'catalog-hero-stats must not enable unprefixed flex-wrap on mobile (< sm)'
    );

    // Fix 2: Streaming <Suspense fallback> around <ListSidebarOne> is hidden below lg so mobile height stays 0px across B:0 streaming.
    const sidebarSuspenseMatch = pageSrc.match(
      /<div className="rate-catalog-sidebar">[\s\S]*?<Suspense\s+fallback=\{\s*<div className="([^"]+)"/
    );
    assert.ok(
      sidebarSuspenseMatch?.[1],
      'smartphones/page.tsx must render a fallback div inside .rate-catalog-sidebar Suspense'
    );
    const fallbackTokens = splitTokens(sidebarSuspenseMatch[1]);
    assert.ok(
      fallbackTokens.has('hidden') && fallbackTokens.has('lg:block'),
      `sidebar Suspense fallback must include hidden and lg:block (got "${sidebarSuspenseMatch[1]}")`
    );

    // Fix 3: Results header stacks catalog-results-status above a dedicated link row on < md.
    const resultsHeaderMatch = pageSrc.match(
      /\{\/\* Results Header \+ Compare Button \+ Sort Dropdown \*\/\}\s*<div className="[^"]+">\s*<div className="([^"]+)">([\s\S]*?)<div className="shrink-0 md:text-right">/
    );
    assert.ok(
      resultsHeaderMatch?.[1] && resultsHeaderMatch[2],
      'smartphones/page.tsx must keep the results header wrapper before the sort dropdown'
    );
    const headerLeftTokens = splitTokens(resultsHeaderMatch[1]);
    for (const token of [
      'flex',
      'flex-col',
      'items-start',
      'gap-[6px]',
      'md:flex-row',
      'md:flex-wrap',
      'md:items-center',
      'md:gap-[16px]',
    ]) {
      assert.ok(
        headerLeftTokens.has(token),
        `results header left wrapper must include "${token}" (got "${resultsHeaderMatch[1]}")`
      );
    }
    assert.equal(
      headerLeftTokens.has('flex-wrap'),
      false,
      'results header left wrapper must not enable unprefixed flex-wrap on < md'
    );

    const headerLeftBody = resultsHeaderMatch[2];
    const statusIdx = headerLeftBody.indexOf(
      'data-testid="catalog-results-status"'
    );
    const linkRowMatch = headerLeftBody.match(
      /<div className="([^"]+)">([\s\S]*?)<\/div>\s*<\/div>\s*$/
    );
    assert.ok(
      statusIdx > -1 && linkRowMatch?.[1] && linkRowMatch[2],
      'results header must stack catalog-results-status above a dedicated link row'
    );
    const linkRowTokens = splitTokens(linkRowMatch[1]);
    for (const token of ['flex', 'flex-wrap', 'items-center', 'gap-[8px]']) {
      assert.ok(
        linkRowTokens.has(token),
        `dedicated results link row must include "${token}" (got "${linkRowMatch[1]}")`
      );
    }
    const linkRowIdx = headerLeftBody.indexOf(linkRowMatch[0]);
    assert.ok(
      linkRowIdx > statusIdx,
      'dedicated results link row must appear after catalog-results-status'
    );
    assert.ok(
      linkRowMatch[2].includes('buildCatalogQuickCompareHref(') &&
        linkRowMatch[2].includes('versusHref(') &&
        linkRowMatch[2].includes('href={`/leaderboard?cat=${categorySlug}`}') &&
        linkRowMatch[2].includes('rate-results-link'),
      'all catalog results header links must live inside the dedicated link row'
    );
  });

  it('scopes desktop card CLS stability rules to _catalog.scss and guards containment inside @media screen', () => {
    const catalogPartial = readFileSync(catalogPartialPath, 'utf8');
    const compiledCatalog = sass.compile(catalogEntryPath, {
      style: 'compressed',
    }).css;
    const compiledGlobal = sass.compile(styleEntryPath, {
      style: 'compressed',
    }).css;

    // 1. Reserve 2-row height for .rate-product-card-scores in catalog grid.
    assert.match(
      compiledCatalog,
      /\.rate-catalog-grid \.rate-product-card-scores\{[^}]*min-height:2\.75rem[^}]*align-content:flex-start[^}]*\}/,
      'compiled catalog.scss must reserve 2.75rem min-height with align-content:flex-start on .rate-catalog-grid .rate-product-card-scores'
    );

    // 2. Reclaim inline padding on .rate-product-card-body at >= 768px and keep compact inline price delta readable (>= 12px) in product-card.css.
    assert.match(
      compiledCatalog,
      /@media\(min-width:\s*768px\)\{[^}]*\.rate-catalog-grid \.rate-product-card-body\{[^}]*padding-inline:1rem[^}]*\}[^}]*\}/,
      'compiled catalog.scss must set padding-inline:1rem on .rate-catalog-grid .rate-product-card-body at >= 768px'
    );
    assert.equal(
      compiledCatalog.includes('.rate-product-card-radar'),
      false,
      'compiled catalog.scss must drop dead .rate-catalog-grid .rate-product-card-radar rule (DOS/Rate#4274)'
    );
    const productCardCssPath = join(
      webSrcDir,
      'components/product/product-card.css'
    );
    const compiledProductCard = sass.compileString(
      readFileSync(productCardCssPath, 'utf8'),
      { style: 'compressed' }
    ).css;
    const deltaRuleMatch = compiledProductCard.match(
      /\.rate-product-card-price-delta\{([^}]+)\}/
    );
    assert.ok(
      deltaRuleMatch?.[1],
      'compiled product-card.css must include .rate-product-card-price-delta rule'
    );
    const deltaFontSizeMatch = deltaRuleMatch[1].match(
      /font-size:\s*([0-9.]+)(px|rem|em)/
    );
    if (deltaFontSizeMatch) {
      const value = Number(deltaFontSizeMatch[1]);
      const px = deltaFontSizeMatch[2] === 'px' ? value : value * 16;
      assert.ok(
        px >= 12,
        `compact price delta font-size (${px}px) must stay >= 12px`
      );
    } else {
      assert.match(
        deltaRuleMatch[1],
        /font-size:\s*var\(--rate-text-min\)/,
        'compact price delta must keep font-size >= 12px via var(--rate-text-min)'
      );
    }

    // 3. Layout + style containment and offscreen content-visibility must be strictly inside @media screen (zero print clipping).
    assert.match(
      compiledCatalog,
      /@media screen\{\.rate-catalog-grid \.rate-product-card\{contain:layout style\}\.rate-catalog-grid>div:nth-child\(n\+7\)\{content-visibility:auto;contain-intrinsic-size:auto 560px;contain-intrinsic-block-size:auto 560px\}\}@media screen and \(max-width: 640px\)\{\.rate-catalog-grid>div:nth-child\(n\+5\)\{content-visibility:auto;contain-intrinsic-size:auto 340px;contain-intrinsic-block-size:auto 340px\}\}/,
      'compiled catalog.scss must scope contain: layout style and offscreen content-visibility with contain-intrinsic-block-size inside @media screen'
    );
    const catalogWithoutScreenMedia = catalogPartial.replace(
      /@media\s+screen\b[^{]*\{[\s\S]*?\n\}/g,
      ''
    );
    assert.doesNotMatch(
      catalogWithoutScreenMedia,
      /\b(?:contain|content-visibility|contain-intrinsic-size|contain-intrinsic-block-size)\s*:/,
      '_catalog.scss must never apply contain or content-visibility outside @media screen'
    );

    // 4. Route-scoped budget & isolation from global style.scss.
    const catalogBytes = Buffer.byteLength(compiledCatalog, 'utf8');
    assert.ok(
      catalogBytes <= 4_000,
      `compiled catalog.scss (${catalogBytes} B) must stay <= 4,000 B`
    );
    for (const routeScoped of [
      '.rate-catalog-grid .rate-product-card-scores',
      '.rate-catalog-grid .rate-product-card-body',
      '.rate-catalog-grid .rate-product-card-radar',
      '.rate-catalog-grid .rate-product-card',
    ]) {
      assert.equal(
        compiledGlobal.includes(routeScoped),
        false,
        `global style.scss must not bloat with route-scoped selector ${routeScoped}`
      );
    }
  });

  it('renders SSR hero stats, results header stacking, 5-star ratings, and buyer-before-expert ordering across vi, en, and cs', async () => {
    let activeLocale: Locale = 'vi';
    const sampleProducts = makeSampleProducts();

    const origLoad = (
      Module as unknown as {
        _load: (req: string, parent: unknown, isMain: boolean) => unknown;
      }
    )._load;

    (
      Module as unknown as {
        _load: (req: string, parent: unknown, isMain: boolean) => unknown;
      }
    )._load = function (req: string, parent: unknown, isMain: boolean) {
      if (req.endsWith('.module.css')) {
        return new Proxy(
          {},
          {
            get: (_target, prop) =>
              typeof prop === 'string' && prop !== '__esModule'
                ? prop
                : undefined,
          }
        );
      }
      if (req.endsWith('.css') || req.endsWith('.scss')) return {};
      if (req === 'next-intl/server') {
        return {
          setRequestLocale: () => {},
          getLocale: async () => activeLocale,
          getMessages: async ({ locale }: { locale?: string } = {}) =>
            messagesForLocale((locale ?? activeLocale) as Locale),
          getTranslations: async ({
            locale,
            namespace,
          }: {
            locale: string;
            namespace: string;
          }) =>
            createTranslator({
              locale,
              messages: messagesForLocale(locale as Locale),
              namespace: namespace as never,
            }),
        };
      }
      if (req === '@/lib/navigation') {
        return {
          Link: ({
            href,
            children,
            ...rest
          }: {
            href: string;
            children?: React.ReactNode;
            [key: string]: unknown;
          }) => React.createElement('a', { href, ...rest }, children),
          usePathname: () => '/smartphones',
          useRouter: () => mockRouter,
        };
      }
      if (req === '@/components/elementary/IntentLink') {
        return {
          IntentLink: ({
            href,
            children,
            ...rest
          }: {
            href: string;
            children?: React.ReactNode;
            [key: string]: unknown;
          }) => React.createElement('a', { href, ...rest }, children),
        };
      }
      if (
        req.endsWith('/components/page-shell') ||
        req === '../components/page-shell'
      ) {
        return {
          __esModule: true,
          default: ({ children }: { children: React.ReactNode }) =>
            React.createElement('main', { id: 'main-content' }, children),
        };
      }
      if (
        req.endsWith('/components/list-sidebar-one') ||
        req === '../components/list-sidebar-one'
      ) {
        return {
          __esModule: true,
          default: () =>
            React.createElement('aside', { id: 'filterSlider' }, 'sidebar'),
        };
      }
      if (
        req.endsWith('/components/catalog-sort-dropdown') ||
        req === '../components/catalog-sort-dropdown'
      ) {
        return {
          __esModule: true,
          default: ({ label }: { label: string }) =>
            React.createElement('button', { id: 'shortfilter' }, label),
        };
      }
      if (req === '@/components/compare/CompareTrayBar') {
        return {
          __esModule: true,
          default: () => React.createElement('div'),
        };
      }
      if (
        req === '@/components/providers/ClientMessages' ||
        req === '@/components/catalog/CatalogMessages'
      ) {
        return {
          __esModule: true,
          default: ({ children }: { children: React.ReactNode }) =>
            React.createElement(
              IntlProvider,
              {
                locale: activeLocale,
                messages: messagesForLocale(activeLocale),
                timeZone: 'Asia/Ho_Chi_Minh',
              },
              children
            ),
        };
      }
      if (req === '@/server/rate') {
        return {
          getCachedCategoryDirectoryFacets: async () => ({
            totalUnfiltered: 24,
            brands: [
              { name: 'Apple', count: 8 },
              { name: 'Samsung', count: 8 },
              { name: 'Xiaomi', count: 8 },
            ],
            categories: [
              {
                id: 'cat-smartphones',
                slug: 'smartphones',
                name: 'Smartphones',
              },
            ],
            currentCategory: {
              id: 'cat-smartphones',
              slug: 'smartphones',
              name: 'Smartphones',
            },
          }),
          getCachedCategoryRelationFacets: async () => [],
          getCachedPlaceLocationFacets: async () => ({
            provinces: [],
            districtsByProvince: {},
          }),
          getCachedChainSectorFacets: async () => [],
          getCachedBankTypeFacets: async () => [],
          getItemCatalogPage: async () => sampleProducts,
          getCachedMasterProducts: async () => sampleProducts,
          getMasterProducts: async () => sampleProducts,
          getCrossPlatformDealRadar: async () => null,
          getCachedMasterPlaceDetailsBatch: async () => new Map(),
          getCachedChainBranchCountsBatch: async () => Object.create(null),
          getCachedBankProductCountsBatch: async () => Object.create(null),
          getCachedRatePlatformStats: async () => ({
            categoriesWithCounts: [{ slug: 'smartphones', productCount: 24 }],
          }),
          getItemIdsByRelationFilters: async () => undefined,
          getPlaceItemIdsByLocation: async () => undefined,
          getChainItemIdsBySector: async () => undefined,
          getBankItemIdsByType: async () => undefined,
        };
      }
      return origLoad.call(this, req, parent, isMain);
    };

    try {
      const { CategoryCatalogContent } = await import('../page');

      for (const locale of LOCALES) {
        activeLocale = locale;
        const element = await CategoryCatalogContent({
          locale,
          rawSearch: {},
          defaultCategorySlug: 'smartphones',
          basePath: '/smartphones',
        });
        const html = renderToStaticMarkup(
          React.createElement(
            AppRouterContext.Provider,
            { value: mockRouter },
            element
          )
        );

        const heroStatsHtmlMatch = html.match(
          /data-testid="catalog-hero-stats"[^>]*class="([^"]+)"/
        );
        assert.ok(
          heroStatsHtmlMatch?.[1],
          `${locale}: rendered HTML must include catalog-hero-stats`
        );
        const heroStatsHtmlTokens = splitTokens(heroStatsHtmlMatch[1]);
        for (const token of [
          'flex',
          'flex-col',
          'items-start',
          'gap-[6px]',
          'sm:flex-row',
          'sm:flex-wrap',
          'sm:items-center',
          'sm:gap-x-[12px]',
        ]) {
          assert.ok(
            heroStatsHtmlTokens.has(token),
            `${locale}: rendered hero stats must include "${token}" (got "${heroStatsHtmlMatch[1]}")`
          );
        }

        const resultsHeaderHtmlMatch = html.match(
          /<div class="([^"]+)"><div role="status" aria-live="polite" aria-atomic="true" data-testid="catalog-results-status">[\s\S]*?<\/div><div class="([^"]+)"><a[^>]*class="rate-results-link"/
        );
        assert.ok(
          resultsHeaderHtmlMatch?.[1] && resultsHeaderHtmlMatch[2],
          `${locale}: rendered results header must stack catalog-results-status above the dedicated link row`
        );
        const renderedHeaderTokens = splitTokens(resultsHeaderHtmlMatch[1]);
        for (const token of [
          'flex',
          'flex-col',
          'items-start',
          'gap-[6px]',
          'md:flex-row',
          'md:flex-wrap',
          'md:items-center',
          'md:gap-[16px]',
        ]) {
          assert.ok(
            renderedHeaderTokens.has(token),
            `${locale}: rendered results header wrapper must include "${token}"`
          );
        }
        const renderedLinkRowTokens = splitTokens(resultsHeaderHtmlMatch[2]);
        for (const token of [
          'flex',
          'flex-wrap',
          'items-center',
          'gap-[8px]',
        ]) {
          assert.ok(
            renderedLinkRowTokens.has(token),
            `${locale}: rendered results link row must include "${token}"`
          );
        }

        // Render ProductCard with both buyer + expert scores and a real Deal Radar badge to verify 5-star rendering and buyer-before-expert ordering.
        const radarSignal: RadarSignal = {
          ...EMPTY_RADAR_SIGNAL,
          verdict: 'fake_sale_trap',
          fakeMarkupPct: 22.5,
        };
        const cardHtml = renderToStaticMarkup(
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
              React.createElement(ProductCard, {
                slug: 'iphone-16-pro-max-256gb',
                href: '/smartphones/iphone-16-pro-max-256gb',
                categoryPath: '/smartphones',
                name: 'iPhone 16 Pro Max 256GB',
                brand: 'Apple',
                thumbnail: null,
                userScore: 4.8,
                reviewCount: 45,
                expertScore: 9.2,
                radarSignal,
                minPrice: 28_990_000,
                maxPrice: 34_990_000,
                merchantCount: 12,
              })
            )
          )
        );

        const visibleCard = stripTagContent(
          stripTagContent(cardHtml, 'script'),
          'svg'
        );
        assert.equal(
          /\d\s*\/\s*10(?![0-9])|thang\s*10/i.test(visibleCard),
          false,
          `${locale}: ProductCard must strictly display 5-star ratings with zero /10 scores`
        );

        const scoresStart = cardHtml.indexOf(
          'class="rate-product-card-scores"'
        );
        const userStarsIdx = cardHtml.indexOf(
          'class="rate-user-stars"',
          scoresStart
        );
        const expertStarsIdx = cardHtml.indexOf(
          'rate-expert-stars',
          scoresStart
        );
        assert.ok(
          scoresStart > -1 &&
            userStarsIdx > scoresStart &&
            expertStarsIdx > userStarsIdx,
          `${locale}: ProductCard must render buyer stars before expert stars inside .rate-product-card-scores`
        );
        const priceStart = cardHtml.indexOf('class="rate-product-card-price"');
        const badgeIdx = cardHtml.indexOf('data-testid="radar-badge"');
        const expectedCompactTrap =
          locale === 'vi' ? 'Giá ảo +23%' : 'Inflated +23%';
        assert.ok(
          priceStart > -1 &&
            badgeIdx > priceStart &&
            cardHtml.includes('rate-product-card-price-delta') &&
            cardHtml.includes('data-radar-compact="true"') &&
            cardHtml.includes(`>${expectedCompactTrap}<`),
          `${locale}: ProductCard must render compact inline labeled fake-sale RadarBadge ("${expectedCompactTrap}") inside .rate-product-card-price (#4469)`
        );
        assert.equal(
          cardHtml.includes('rate-product-card-radar'),
          false,
          `${locale}: ProductCard must not render legacy bulky .rate-product-card-radar pill`
        );
      }
    } finally {
      (
        Module as unknown as {
          _load: (req: string, parent: unknown, isMain: boolean) => unknown;
        }
      )._load = origLoad;
    }
  });

  it('contains zero em-dashes, en-dashes, or HTML dash entities across touched files', () => {
    for (const [label, filePath] of [
      ['smartphones/page.tsx', pagePath],
      ['_catalog.scss', catalogPartialPath],
      ['catalog-cls-stability.test.ts', selfPath],
    ] as const) {
      const src = readFileSync(filePath, 'utf8');
      assert.equal(
        /[\u2013\u2014]|&[mn]dash;/i.test(src),
        false,
        `${label} must contain zero em-dashes, en-dashes, or HTML dash entities`
      );
    }
  });
});
