import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import Module from 'node:module';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import zlib from 'node:zlib';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { createTranslator, NextIntlClientProvider } from 'next-intl';
import {
  AppRouterContext,
  type AppRouterInstance,
} from 'next/dist/shared/lib/app-router-context.shared-runtime';
import enMessages from '../../../../../locales/en.json';
import viMessages from '../../../../../locales/vi.json';

const testDir = dirname(fileURLToPath(import.meta.url));
const webSrcDir = join(testDir, '..', '..', '..', '..');

const LOCALES = ['vi', 'en'] as const;
type Locale = (typeof LOCALES)[number];

const IntlProvider = NextIntlClientProvider as React.ComponentType<{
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
  bfcacheId: 'test-catalog-page-tailwind',
};

function messagesForLocale(locale: Locale) {
  return locale === 'vi' ? viMessages : enMessages;
}

const LEGACY_BOOTSTRAP_PATTERNS: readonly [string, RegExp][] = [
  [
    'btn / btn-*',
    /(?:^|[\s"'`])btn(?:-(?:primary|secondary|outline|sm|lg|danger|success|warning|light|dark))?(?=[\s"'`]|$)/,
  ],
  [
    'alert / alert-* / tag-alert',
    /(?:^|[\s"'`])(?:tag-alert|alert(?:-(?:light|dismissible|danger|success|warning|info))?)(?=[\s"'`]|$)/,
  ],
  [
    'card / card-body / card-header / card-footer',
    /(?:^|[\s"'`])card(?:-(?:body|header|footer))?(?=[\s"'`]|$)/,
  ],
  [
    'container / row / g-* / gx-* / gy-* / breadcrumb*',
    /(?:^|[\s"'`])(?:container(?:-fluid)?|row|g[xy]?-[0-5]|g[xy]?-(?:sm|md|lg)-[0-5]|breadcrumb(?:-item)?)(?=[\s"'`]|$)/,
  ],
  ['col-* grid', /(?:^|[\s"'`])col-(?:\d+|sm-|md-|lg-|xl-)[\w-]*(?=[\s"'`]|$)/],
  [
    'd-flex / d-grid / d-block / d-none / d-inline-flex',
    /\bd-(?:inline-)?(?:flex|grid|none|block)\b/,
  ],
  [
    'flex-column / justify-content-* / align-items-* / position-relative',
    /\b(?:flex-column|justify-content-[\w-]+|align-items-[\w-]+|position-relative)\b/,
  ],
  [
    'bg-light / bg-white / bg-dark / bg-primary / bg-opacity-*',
    /\bbg-(?:light|white|dark|primary|danger|success|opacity-\d+)\b/,
  ],
  [
    'text-dark / text-muted / text-white* / text-uppercase / text-start / text-end / text-nowrap / text-truncate / text-md',
    /\btext-(?:dark|muted|white(?:-50)?|light|uppercase|wrap|break|start|end|md-end|nowrap|truncate|md|decoration-(?:none|line-through)|primary|success|danger|warning|info|secondary)\b/,
  ],
  [
    'mw-100 / w-100 / h-100 / rounded-3 / rounded-4 / shadow-sm / flex-shrink-0',
    /\b(?:mw-100|w-100|h-100|rounded-[34]|shadow-sm|flex-shrink-0)\b/,
  ],
  [
    'form-group / form-control / form-select / heroSearch / mobSearch / single-border / flexStart / clearList',
    /\b(?:form-(?:group|control|select|label|check-input)|heroSearch|mobSearch|single-border|flexStart|clearList)\b/,
  ],
  [
    'Bootstrap spacing / heading / font / border utilities',
    /(?:^|[\s"'`])(?:fw-(?:bold|semibold|medium|normal)|fs-[1-6]|display-[1-6]|h[1-6]|small|mt-n\d|ms-[0-5]|ps-[0-5]|me-[12]|pe-[12]|py-[1-5]|px-[1-5]|p-[1-5]|mb-[0-5]|mt-[1-5]|m-0|gap-[1-5]|gap-(?:sm|md)-[1-5]|border-0|border-top)(?=[\s"'`]|$)/,
  ],
];

function extractSourceClassStrings(source: string): string[] {
  const classes: string[] = [];
  for (const m of source.matchAll(/className="([^"]+)"/g)) {
    classes.push(m[1]!);
  }
  for (const m of source.matchAll(/className=\{`([^`]+)`\}/g)) {
    classes.push(m[1]!.replace(/\$\{[^}]+\}/g, ' '));
  }
  return classes;
}

function extractHtmlClasses(html: string): string[] {
  const classes: string[] = [];
  for (const m of html.matchAll(/\bclass="([^"]+)"/g)) {
    classes.push(m[1]!);
  }
  return classes;
}

function assertNoLegacyBootstrap(cls: string, contextLabel: string) {
  for (const [patternLabel, re] of LEGACY_BOOTSTRAP_PATTERNS) {
    assert.doesNotMatch(
      cls,
      re,
      `${contextLabel} ("${cls}") must not contain legacy Bootstrap pattern: ${patternLabel}`
    );
  }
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

function extractHeadingLevels(html: string): number[] {
  const levels: number[] = [];
  const lower = html.toLowerCase();
  let pos = 0;
  while (pos < lower.length) {
    const idx = lower.indexOf('<h', pos);
    if (idx === -1) break;
    const digit = lower.charCodeAt(idx + 2) - 48;
    const after = lower[idx + 3];
    if (digit >= 1 && digit <= 6 && (after === '>' || after === ' ')) {
      levels.push(digit);
    }
    pos = idx + 2;
  }
  return levels;
}

function assertValidHeadingHierarchy(levels: number[], label: string) {
  assert.ok(levels.length > 0, `${label}: must render headings`);
  assert.equal(levels[0], 1, `${label}: first heading must be h1`);
  for (let i = 1; i < levels.length; i++) {
    const prev = levels[i - 1]!;
    const curr = levels[i]!;
    assert.ok(
      curr <= prev + 1,
      `${label}: heading level jumped from h${prev} to h${curr} (${levels.join(', ')})`
    );
  }
}

function extractJsonLdObjects(html: string): Record<string, unknown>[] {
  const out: Record<string, unknown>[] = [];
  const marker = 'type="application/ld+json"';
  let pos = 0;
  while (pos < html.length) {
    const idx = html.indexOf(marker, pos);
    if (idx === -1) break;
    const gt = html.indexOf('>', idx);
    if (gt === -1) break;
    const close = html.indexOf('</script>', gt + 1);
    if (close === -1) break;
    const raw = html.slice(gt + 1, close).replace(/\\u003c/g, '<');
    out.push(JSON.parse(raw) as Record<string, unknown>);
    pos = close + 9;
  }
  return out;
}

function findOpeningTagSlice(html: string, tagName: string): string | null {
  const lower = html.toLowerCase();
  const prefix = `<${tagName.toLowerCase()}`;
  let pos = 0;
  while (pos < lower.length) {
    const idx = lower.indexOf(prefix, pos);
    if (idx === -1) return null;
    const nextChar = lower[idx + prefix.length];
    if (nextChar === '>' || nextChar === ' ') {
      const end = html.indexOf('>', idx);
      return end === -1 ? null : html.slice(idx, end + 1);
    }
    pos = idx + prefix.length;
  }
  return null;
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
      expert_rating: 4.7,
      key_specs: { chip: 'Apple A18 Pro', screen: '6.9 inch OLED' },
      specifications: {
        display: { refresh_rate_hz: 120 },
        battery: { fast_charging_w: 45 },
        connectivity: { nfc: true },
      },
      metadata: {},
      item_variants: [
        {
          id: 'prod-1',
          variant_key: '256gb',
          storage_gb: 256,
          min_price: 28_990_000,
        },
        {
          id: 'prod-1b',
          variant_key: '512gb',
          storage_gb: 512,
          min_price: 35_990_000,
        },
      ],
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
      expert_rating: 4.6,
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
      expert_rating: 4.5,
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

function makeCategoryDealRadar() {
  return {
    totalOffersAnalyzed: 84,
    genuineDeals: [
      {
        id: 'deal-1',
        merchantId: '11111111-1111-4111-8111-111111111111',
        merchantName: 'Apple Flagship Store',
        platform: 'shopee',
        productName: 'iPhone 16 Pro Max 256GB',
        productSlug: 'iphone-16-pro-max-256gb',
        categorySlug: 'smartphones',
        productHref: '/smartphones/iphone-16-pro-max-256gb',
        priceCurrent: 28_990_000,
        priceOriginal: 34_990_000,
        currency: 'VND',
        savingsVsMedianPct: 8,
      },
    ],
    fakeSaleTraps: [
      {
        id: 'trap-1',
        merchantId: '22222222-2222-4222-8222-222222222222',
        merchantName: 'Promo Markup Store',
        platform: 'lazada',
        productName: 'Galaxy S25 Ultra 256GB',
        productSlug: 'samsung-galaxy-s25-ultra-256gb',
        categorySlug: 'smartphones',
        productHref: '/smartphones/samsung-galaxy-s25-ultra-256gb',
        priceCurrent: 33_990_000,
        priceOriginal: 39_990_000,
        marketMedianPrice: 32_780_000,
        currency: 'VND',
        fakeMarkupPct: 22,
      },
    ],
    priceSpreadLeaders: [
      {
        productName: 'iPhone 16 Pro Max 256GB',
        productSlug: 'iphone-16-pro-max-256gb',
        categorySlug: 'smartphones',
        productHref: '/smartphones/iphone-16-pro-max-256gb',
        cheapestPlatform: 'shopee',
        priciestPlatform: 'tiki',
        minPrice: 28_990_000,
        maxPrice: 34_990_000,
        spreadVnd: 6_000_000,
        spreadPct: 21,
        currency: 'VND',
      },
    ],
  };
}

async function main() {
  console.warn(
    'Running smartphones/page.tsx Tailwind CSS v4 migration suite (DOS/Rate#2342)...'
  );

  const pagePath = join(webSrcDir, 'app/[locale]/smartphones/page.tsx');
  const tailwindPath = join(webSrcDir, 'app/style/tailwind.css');
  const sidebarPath = join(
    webSrcDir,
    'app/[locale]/components/list-sidebar-one.tsx'
  );
  const sliderPath = join(
    webSrcDir,
    'app/[locale]/components/range-slider.tsx'
  );

  const pageSrc = readFileSync(pagePath, 'utf8');
  const tailwindSrc = readFileSync(tailwindPath, 'utf8');
  const sidebarSrc = readFileSync(sidebarPath, 'utf8');
  const sliderSrc = readFileSync(sliderPath, 'utf8');
  const selfSrc = readFileSync(__filename, 'utf8');

  // 1. @source directory globs in tailwind.css.
  for (const expectedSource of [
    '@source "../../components";',
    '@source "../../app";',
    '@source not "../../**/__tests__";',
    '@source not "../../app/style";',
  ]) {
    assert.ok(
      tailwindSrc.includes(expectedSource),
      `tailwind.css must include ${expectedSource}`
    );
  }

  // 2. Zero em-dashes or en-dashes in page.tsx and this test file.
  for (const [label, src] of [
    ['app/[locale]/smartphones/page.tsx', pageSrc],
    ['catalog-page-tailwind.test.ts', selfSrc],
  ] as const) {
    assert.equal(
      /[\u2013\u2014]|&[mn]dash;/i.test(src),
      false,
      `${label} must contain zero em-dashes, en-dashes, or HTML dash entities`
    );
  }

  // 3. Zero legacy Bootstrap utility classes, zero hardcoded hex colors, zero inline style objects,
  //    zero bg-card or unguarded border-input, and ! modifiers on headings/paragraphs.
  const jsxSrc = pageSrc.slice(
    pageSrc.indexOf('export async function CategoryCatalogContent')
  );
  for (const cls of extractSourceClassStrings(jsxSrc)) {
    assertNoLegacyBootstrap(cls, 'smartphones/page.tsx source className');
    assert.doesNotMatch(
      cls,
      /\bbg-card\b/,
      'smartphones/page.tsx must never use bg-card'
    );
    assert.doesNotMatch(
      cls,
      /\bborder-input\b/,
      'smartphones/page.tsx must never use unguarded border-input'
    );
  }
  const codeOnly = jsxSrc
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/\/\/.*$/gm, '');
  assert.doesNotMatch(
    codeOnly,
    /#[0-9a-f]{3,8}/i,
    'smartphones/page.tsx JSX must use semantic CSS tokens instead of hardcoded hex colors'
  );
  assert.doesNotMatch(
    jsxSrc,
    /\bstyle=\{\{/,
    'smartphones/page.tsx must use Tailwind utilities instead of inline style objects'
  );

  // Verify ! overrides on unlayered style.scss heading/paragraph/list elements and compact hero (DOS/Rate#3792).
  for (const token of [
    'py-[16px]! text-fg-primary md:py-[20px]!',
    'm-[0px]! flex list-none flex-wrap items-center gap-[8px] p-[0px]!',
    'm-[0px]! min-w-0 text-[clamp(1.25rem,2vw,1.625rem)]! leading-[1.2]! font-bold! tracking-[-0.02em]! text-fg-primary!',
    'm-[0px]! text-[16px]! leading-[1.4]! font-semibold! text-fg-primary!',
    'mt-[0px]! mb-[8px]! text-[20px]! leading-[1.3]! font-bold! text-fg-primary!',
    'mb-[16px]! text-[15px]! leading-[1.6]! text-fg-secondary!',
    'mt-[16px]!',
  ]) {
    assert.ok(
      jsxSrc.includes(token),
      `smartphones/page.tsx must counter unlayered style.scss rules with ${token}`
    );
  }
  for (const removedHeroToken of [
    'pt-[3.5rem]!',
    'pb-[4.5rem]!',
    '-mt-[16px]',
  ]) {
    assert.equal(
      jsxSrc.includes(removedHeroToken),
      false,
      `smartphones/page.tsx compact hero must remove legacy token ${removedHeroToken}`
    );
  }

  // 4. Preserved IntentLink on buildCatalogQuickCompareHref (DOS/Rate#2257).
  const quickCompareIdx = jsxSrc.indexOf('buildCatalogQuickCompareHref(');
  assert.ok(quickCompareIdx > -1, 'quick compare helper call must exist');
  const quickCompareContext = jsxSrc.slice(
    Math.max(0, quickCompareIdx - 80),
    quickCompareIdx + 240
  );
  assert.ok(
    quickCompareContext.includes('IntentLink'),
    'buildCatalogQuickCompareHref must remain wrapped in IntentLink'
  );
  assert.ok(
    quickCompareContext.includes('rel="nofollow"'),
    'buildCatalogQuickCompareHref link must emit rel="nofollow" (DOS/Rate#7073)'
  );
  assert.ok(
    pageSrc.includes('versusHref(') &&
      pageSrc.includes('href={`/leaderboard?cat=${categorySlug}`}') &&
      pageSrc.includes('rate-results-link'),
    'results header IntentLink actions must preserve .rate-results-link'
  );

  // 5. Preserved po:claude #2302/#2307 (#2316) filter-drawer a11y, slider spoken values, and live status.
  assert.ok(
    pageSrc.includes('role="status"') &&
      pageSrc.includes('aria-live="polite"') &&
      pageSrc.includes('aria-atomic="true"') &&
      pageSrc.includes('data-testid="catalog-results-status"'),
    'smartphones/page.tsx must preserve polite aria-live catalog-results-status'
  );
  for (const drawerToken of [
    'id="filterSlider"',
    'data-testid="filter-drawer-trigger"',
    'data-testid="filter-drawer-close"',
    "from '@/components/ui/sheet'",
    '<Sheet',
    'side="left"',
    'aria-labelledby="filterSliderTitle"',
    "spokenUnit={t('sidebar.priceMillionSpoken')}",
  ]) {
    assert.ok(
      sidebarSrc.includes(drawerToken),
      `list-sidebar-one.tsx must preserve ${drawerToken}`
    );
  }
  for (const removedManualToken of [
    "role: 'dialog'",
    "'aria-modal': true",
    'requestAnimationFrame(focusDrawer)',
    'cancelAnimationFrame(focusFrame)',
    'madeInert',
  ]) {
    assert.equal(
      sidebarSrc.includes(removedManualToken),
      false,
      `list-sidebar-one.tsx must remove manual drawer token ${removedManualToken}`
    );
  }
  assert.ok(
    sliderSrc.includes('ariaValueTextFormatterForHandle'),
    'range-slider.tsx must preserve spoken ariaValueTextFormatterForHandle'
  );

  // 6. Full SSR verification across vi, en, cs.
  let activeLocale: Locale = 'vi';
  let activeProducts = makeSampleProducts();
  let activeTotalUnfiltered = 24;
  let activeBrands: { name: string; count: number }[] = [
    { name: 'Apple', count: 8 },
    { name: 'Samsung', count: 8 },
    { name: 'Xiaomi', count: 8 },
  ];
  let activeRadar: ReturnType<typeof makeCategoryDealRadar> | null =
    makeCategoryDealRadar();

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
            messages: messagesForLocale(locale as Locale) as unknown as Record<
              string,
              unknown
            >,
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
        }) =>
          React.createElement(
            'a',
            { href, 'data-intent-link': 'true', ...rest },
            children
          ),
      };
    }
    if (
      req.endsWith('/components/page-shell') ||
      req === '../components/page-shell'
    ) {
      return {
        __esModule: true,
        default: ({ children }: { children: React.ReactNode }) =>
          React.createElement(
            'main',
            { id: 'main-content', tabIndex: -1 },
            children
          ),
      };
    }
    if (
      req.endsWith('/components/list-sidebar-one') ||
      req === '../components/list-sidebar-one'
    ) {
      return {
        __esModule: true,
        default: () =>
          React.createElement(
            'aside',
            { id: 'filterSlider', 'data-testid': 'mock-sidebar' },
            'sidebar'
          ),
      };
    }
    if (
      req.endsWith('/components/catalog-sort-dropdown') ||
      req === '../components/catalog-sort-dropdown'
    ) {
      return {
        __esModule: true,
        default: ({ label }: { label: string }) =>
          React.createElement(
            'button',
            { id: 'shortfilter', type: 'button' },
            label
          ),
      };
    }
    if (req === '@/components/compare/CompareTrayBar') {
      return {
        __esModule: true,
        default: () =>
          React.createElement('div', { 'data-testid': 'compare-tray' }),
      };
    }
    if (req === '@/components/product/ProductCard') {
      return {
        __esModule: true,
        default: ({
          href,
          name,
          expertScore,
        }: {
          href: string;
          name: string;
          expertScore: number | null;
        }) =>
          React.createElement(
            'article',
            {
              className: 'rate-product-card',
              'data-expert': String(expertScore ?? ''),
            },
            React.createElement('a', { href }, name)
          ),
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
              messages: messagesForLocale(activeLocale) as unknown as Record<
                string,
                unknown
              >,
              timeZone: 'Asia/Ho_Chi_Minh',
            },
            children
          ),
      };
    }
    if (req === '@/server/rate') {
      return {
        getCachedCategoryDirectoryFacets: async () => ({
          totalUnfiltered: activeTotalUnfiltered,
          brands: activeBrands,
          categories: [
            { id: 'cat-smartphones', slug: 'smartphones', name: 'Smartphones' },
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
        getCachedChainSectorFacets: async () => [
          {
            sector_slug: 'smartphones',
            sector_name: 'Smartphones',
            chain_count: 3,
          },
        ],
        getCachedBankTypeFacets: async () => [
          { bank_type: 'commercial', bank_count: 5 },
        ],
        getItemCatalogPage: async () => {
          const rows = [...activeProducts];
          if (rows.length > 0) {
            // Simulate 200+ items only when testing pagination via rawSearch.page=2.
            return rows;
          }
          return [];
        },
        getCachedMasterProducts: async () => activeProducts,
        getMasterProducts: async () => activeProducts,
        getCrossPlatformDealRadar: async () => activeRadar,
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

    const renderCatalog = async (
      locale: Locale,
      rawSearch: Record<string, string | undefined> = {},
      defaultCategorySlug = 'smartphones',
      basePath = '/smartphones'
    ) => {
      activeLocale = locale;
      const el = await CategoryCatalogContent({
        locale,
        rawSearch,
        defaultCategorySlug,
        basePath,
      });
      return renderToStaticMarkup(
        React.createElement(
          AppRouterContext.Provider,
          { value: mockRouter },
          el
        )
      );
    };

    for (const locale of LOCALES) {
      activeProducts = makeSampleProducts();
      activeTotalUnfiltered = 24;
      activeBrands = [
        { name: 'Apple', count: 8 },
        { name: 'Samsung', count: 8 },
        { name: 'Xiaomi', count: 8 },
      ];
      activeRadar = makeCategoryDealRadar();

      // A. Filtered catalog with chips + pagination (page=2) + deal radar + IntentLinks.
      const richHtml = await renderCatalog(locale, {
        q: 'Pro',
        brands: 'Apple,Samsung',
        ram: '8',
        minPrice: '10000000',
        maxPrice: '35000000',
        rating: '4.5',
        has5g: '1',
        page: '2',
      });

      for (const hook of [
        'id="main-content"',
        'data-testid="catalog-hero"',
        'data-testid="breadcrumb"',
        'data-testid="catalog-hero-stats"',
        'aria-current="page"',
        'py-[16px]! text-fg-primary md:py-[20px]!',
        'class="rate-catalog-section"',
        'data-slot="card"',
        'data-slot="button"',
        'data-slot="badge"',
        'data-slot="link"',
        'data-testid="filter-drawer-trigger"',
        'data-testid="catalog-results-status"',
        'role="status"',
        'aria-live="polite"',
        'data-intent-link="true"',
        'href="/compare?cat=smartphones&amp;slugs=iphone-16-pro-max@256gb,samsung-galaxy-s25-ultra,xiaomi-15-ultra"',
        'class="rate-results-link"',
        'data-lazy-section="category-catalog-toolbar"',
        'data-testid="catalog-1v1-go-btn"',
        'data-testid="category-deal-radar"',
        'class="rate-radar-spread-head"',
        'data-testid="category-price-spread-leaders"',
        'rel="prev"',
        'id="shortfilter"',
      ]) {
        assert.ok(
          richHtml.includes(hook),
          `${locale}: rendered catalog SSR HTML must include ${hook}`
        );
      }
      assert.match(
        richHtml,
        /<a\b[^>]*href="\/compare\?cat=smartphones&amp;slugs=[^"]*"[^>]*rel="nofollow"|<a\b[^>]*rel="nofollow"[^>]*href="\/compare\?cat=smartphones&amp;slugs=[^"]*"/,
        `${locale}: quick-compare link must emit rel="nofollow" (DOS/Rate#7073)`
      );
      assert.match(
        richHtml,
        /<a\b[^>]*data-slot="link"[^>]*rel="nofollow"[^>]*aria-label="|<a\b[^>]*rel="nofollow"[^>]*data-slot="link"[^>]*aria-label="/,
        `${locale}: active filter chip remove links must emit rel="nofollow" (DOS/Rate#7073)`
      );

      // Redundant top horizontal search/brand bar is removed; sidebar + mobile drawer own filters (#6920).
      for (const removed of [
        'id="catalog-search-q"',
        'id="catalog-search-brands"',
        'Apple, Samsung, Xiaomi',
      ]) {
        assert.equal(
          richHtml.includes(removed),
          false,
          `${locale}: catalog SSR HTML must not render removed duplicate top search bar token ${removed}`
        );
      }

      // Compact catalog hero omits verbose subtitle paragraph and eyebrow while keeping subtitle in JSON-LD (#3792).
      const heroStart = richHtml.indexOf('data-testid="catalog-hero"');
      const heroEnd = richHtml.indexOf('class="rate-catalog-section"');
      assert.ok(
        heroStart > -1 && heroEnd > heroStart,
        `${locale}: compact hero must render before the catalog section`
      );
      const heroMarkup = richHtml.slice(heroStart, heroEnd);
      assert.equal(
        /<p[\s>]/i.test(heroMarkup),
        false,
        `${locale}: compact catalog hero must not render a verbose subtitle <p>`
      );
      assert.equal(
        heroMarkup.includes('rate-eyebrow'),
        false,
        `${locale}: compact catalog hero must not render .rate-eyebrow`
      );
      assert.ok(
        heroMarkup.includes('min-h-[44px]') &&
          heroMarkup.includes('sm:min-h-[24px]') &&
          heroMarkup.includes('lg:min-h-0'),
        `${locale}: catalog hero breadcrumb link must enforce 44px mobile and 24px tablet touch targets with lg:min-h-0`
      );
      assert.ok(
        heroMarkup.includes('<ol class="m-[0px]!'),
        `${locale}: catalog hero breadcrumb list must override style.scss`
      );
      // DOS/Rate#6985: fake-markup trap card must display sanitized marketMedianPrice inline.
      assert.ok(
        richHtml.includes(
          locale === 'vi' ? 'Trung vị: 32.780.000 ₫' : 'Median: 32,780,000 ₫'
        ),
        `${locale}: catalog trap card must display its market median base inline`
      );

      // Landmarks: main, aside, section, nav (pagination), and BreadcrumbList/CollectionPage/ItemList JSON-LD.
      const jsonLdBlocks = extractJsonLdObjects(richHtml);
      assert.equal(
        jsonLdBlocks.length,
        1,
        `${locale}: expected 1 JSON-LD block`
      );
      const graph =
        (jsonLdBlocks[0]!['@graph'] as Record<string, unknown>[]) ?? [];
      assert.equal(
        graph.some((n) => '@context' in n),
        false,
        `${locale}: @graph nodes must not nest duplicate @context`
      );
      const breadcrumbNode = graph.find((n) => n['@type'] === 'BreadcrumbList');
      const collectionPageNode = graph.find(
        (n) => n['@type'] === 'CollectionPage'
      );
      const itemListNode = graph.find((n) => n['@type'] === 'ItemList');
      assert.ok(
        breadcrumbNode,
        `${locale}: JSON-LD must include BreadcrumbList`
      );
      assert.ok(
        collectionPageNode,
        `${locale}: JSON-LD must include CollectionPage`
      );
      assert.equal(
        collectionPageNode['@id'],
        'https://rate.vn/smartphones?page=2#webpage',
        `${locale}: paginated CollectionPage @id must use canonical cookie-only URL`
      );
      assert.equal(
        collectionPageNode.url,
        'https://rate.vn/smartphones?page=2'
      );
      assert.equal(collectionPageNode.inLanguage, locale);
      assert.ok(
        typeof collectionPageNode.name === 'string' &&
          collectionPageNode.name.length > 0,
        `${locale}: CollectionPage must include non-empty name`
      );
      assert.ok(
        typeof collectionPageNode.description === 'string' &&
          collectionPageNode.description.length > 0,
        `${locale}: CollectionPage must include non-empty description`
      );
      assert.deepEqual(collectionPageNode.isPartOf, {
        '@type': 'WebSite',
        '@id': 'https://rate.vn/#website',
        name: 'Rate',
        url: 'https://rate.vn',
      });
      assert.deepEqual(collectionPageNode.publisher, {
        '@type': 'Organization',
        '@id': 'https://rate.vn/#organization',
        name: 'Rate',
        url: 'https://rate.vn',
      });
      assert.deepEqual(collectionPageNode.speakable, {
        '@type': 'SpeakableSpecification',
        cssSelector: ['h1', '[data-testid="catalog-hero-stats"]'],
      });
      assert.deepEqual(collectionPageNode.mainEntity, {
        '@id': 'https://rate.vn/smartphones?page=2#itemlist',
      });
      assert.ok(itemListNode, `${locale}: JSON-LD must include ItemList`);
      assert.equal(
        itemListNode['@id'],
        'https://rate.vn/smartphones?page=2#itemlist',
        `${locale}: ItemList @id must match CollectionPage.mainEntity`
      );
      // Preserve #1059 Summary Page ItemList contract (no embedded Product in ListItem.item).
      const listElements = itemListNode.itemListElement as Array<
        Record<string, unknown>
      >;
      assert.ok(listElements.length > 0);
      for (const el of listElements) {
        assert.equal(el['@type'], 'ListItem');
        assert.equal(el.item, undefined);
        assert.match(
          String(el.url),
          /^https:\/\/rate\.vn\/smartphones\/[\w-]+$/
        );
      }
      assert.equal(
        JSON.stringify(itemListNode).includes('"Product"'),
        false,
        `${locale}: category ItemList must remain a Summary Page without embedded Product`
      );
      const crumbElements = breadcrumbNode.itemListElement as Array<{
        position: number;
        item: string;
      }>;
      assert.deepEqual(
        crumbElements.map((c) => c.item),
        ['https://rate.vn', 'https://rate.vn/smartphones'],
        `${locale}: BreadcrumbList items must match home and category URLs`
      );

      // Default page 1 keeps bare canonical CollectionPage + ItemList @id pairing.
      const page1Html = await renderCatalog(locale, {});
      const page1Graph =
        (extractJsonLdObjects(page1Html)[0]?.['@graph'] as
          Record<string, unknown>[] | undefined) ?? [];
      const page1Collection = page1Graph.find(
        (n) => n['@type'] === 'CollectionPage'
      );
      const page1List = page1Graph.find((n) => n['@type'] === 'ItemList');
      assert.equal(
        page1Collection?.['@id'],
        'https://rate.vn/smartphones#webpage'
      );
      assert.equal(page1Collection?.url, 'https://rate.vn/smartphones');
      assert.equal(page1Collection?.inLanguage, locale);
      assert.deepEqual(page1Collection?.mainEntity, {
        '@id': 'https://rate.vn/smartphones#itemlist',
      });
      assert.equal(page1List?.['@id'], 'https://rate.vn/smartphones#itemlist');

      // Verify ! overrides on rendered h1 and h2 tags (hero omits <p>; empty state <p> verified below).
      const h1Tag = findOpeningTagSlice(richHtml, 'h1');
      assert.ok(
        h1Tag?.includes('m-[0px]!'),
        `${locale}: h1 must carry m-[0px]!`
      );
      const h2Tag = findOpeningTagSlice(richHtml, 'h2');
      assert.ok(
        h2Tag?.includes('m-[0px]!'),
        `${locale}: h2 must carry m-[0px]!`
      );

      // Heading hierarchy: h1 -> h2 -> h3.
      assertValidHeadingHierarchy(
        extractHeadingLevels(richHtml),
        `${locale} filtered catalog`
      );

      // 5-star rule: zero /10 scores in visible HTML.
      const visibleRichHtml = stripTagContent(
        stripTagContent(richHtml, 'script'),
        'svg'
      );
      assert.equal(
        /\d\s*\/\s*10(?![0-9])/.test(visibleRichHtml),
        false,
        `${locale}: catalog page must never render /10 scores`
      );

      // Zero legacy Bootstrap classes in emitted HTML.
      for (const cls of extractHtmlClasses(richHtml)) {
        assertNoLegacyBootstrap(cls, `${locale} rendered catalog class`);
      }

      // B. Empty filtered state.
      activeProducts = [];
      activeTotalUnfiltered = 24;
      activeRadar = null;
      const emptyFilteredHtml = await renderCatalog(locale, {
        q: 'nonexistent',
      });
      const emptyPTag = findOpeningTagSlice(emptyFilteredHtml, 'p');
      assert.ok(
        emptyPTag?.includes('text-fg-secondary!'),
        `${locale}: empty state p must carry text-fg-secondary!`
      );
      assertValidHeadingHierarchy(
        extractHeadingLevels(emptyFilteredHtml),
        `${locale} empty filtered catalog`
      );
      for (const cls of extractHtmlClasses(emptyFilteredHtml)) {
        assertNoLegacyBootstrap(cls, `${locale} empty filtered class`);
      }
      const emptyFilteredGraph =
        (extractJsonLdObjects(emptyFilteredHtml)[0]?.['@graph'] as
          Record<string, unknown>[] | undefined) ?? [];
      assert.ok(
        emptyFilteredGraph.some((n) => n['@type'] === 'BreadcrumbList'),
        `${locale}: a search with no result keeps BreadcrumbList`
      );
      const emptyFilteredCollection = emptyFilteredGraph.find(
        (n) => n['@type'] === 'CollectionPage'
      );
      assert.ok(
        emptyFilteredCollection,
        `${locale}: a search with no result keeps CollectionPage`
      );
      assert.equal(
        'mainEntity' in emptyFilteredCollection,
        false,
        `${locale}: CollectionPage omits mainEntity when ItemList is absent`
      );
      assert.equal(
        emptyFilteredGraph.some((n) => n['@type'] === 'ItemList'),
        false,
        `${locale}: a search with no result emits no ItemList`
      );

      // C. Empty syncing state (totalUnfiltered === 0, brands === []).
      activeProducts = [];
      activeTotalUnfiltered = 0;
      activeBrands = [];
      const emptySyncHtml = await renderCatalog(locale, {});
      assert.ok(
        emptySyncHtml.includes('href="/leaderboard"'),
        `${locale}: empty syncing state links to /leaderboard`
      );
      const emptyHeroStart = emptySyncHtml.indexOf(
        'data-testid="catalog-hero"'
      );
      const emptyHeroEnd = emptySyncHtml.indexOf(
        'class="rate-catalog-section"'
      );
      assert.ok(
        emptyHeroStart > -1 && emptyHeroEnd > emptyHeroStart,
        `${locale}: empty syncing hero must render before the catalog section`
      );
      const emptyHeroMarkup = emptySyncHtml.slice(emptyHeroStart, emptyHeroEnd);
      assert.ok(
        emptyHeroMarkup.includes('data-testid="catalog-hero-stats"') &&
          emptyHeroMarkup.includes('data-slot="badge"'),
        `${locale}: empty syncing hero keeps item count stats and directory badge`
      );
      assert.equal(
        emptyHeroMarkup.includes('text-ink-success'),
        false,
        `${locale}: empty syncing hero omits brand count when brands is empty`
      );
      for (const cls of extractHtmlClasses(emptySyncHtml)) {
        assertNoLegacyBootstrap(cls, `${locale} empty syncing class`);
      }
      // DOS/Rate#3166: an empty category keeps its BreadcrumbList + CollectionPage (without mainEntity) and emits no ItemList.
      const emptyGraph =
        (extractJsonLdObjects(emptySyncHtml)[0]?.['@graph'] as
          Record<string, unknown>[] | undefined) ?? [];
      assert.ok(
        emptyGraph.some((n) => n['@type'] === 'BreadcrumbList'),
        `${locale}: empty category keeps BreadcrumbList`
      );
      const emptyCollection = emptyGraph.find(
        (n) => n['@type'] === 'CollectionPage'
      );
      assert.ok(
        emptyCollection,
        `${locale}: empty category keeps CollectionPage`
      );
      assert.equal(
        'mainEntity' in emptyCollection,
        false,
        `${locale}: empty category CollectionPage omits mainEntity`
      );
      assert.equal(
        emptyGraph.some((n) => n['@type'] === 'ItemList'),
        false,
        `${locale}: empty category emits no ItemList`
      );

      // D. Chains & Banks strips (organization catalogs omit redundant brand count).
      activeProducts = makeSampleProducts();
      activeTotalUnfiltered = 3;
      activeBrands = [
        { name: 'Apple', count: 1 },
        { name: 'Samsung', count: 1 },
        { name: 'Xiaomi', count: 1 },
      ];
      const chainsHtml = await renderCatalog(locale, {}, 'chains', '/chains');
      const chainsHeroStart = chainsHtml.indexOf('data-testid="catalog-hero"');
      const chainsHeroEnd = chainsHtml.indexOf('class="rate-catalog-section"');
      assert.ok(
        chainsHeroStart > -1 && chainsHeroEnd > chainsHeroStart,
        `${locale}: chains hero must render before the catalog section`
      );
      const chainsHeroMarkup = chainsHtml.slice(chainsHeroStart, chainsHeroEnd);
      assert.equal(
        chainsHeroMarkup.includes('text-ink-success'),
        false,
        `${locale}: organization catalog hero omits redundant brand/organization sub-count`
      );
      assert.ok(
        chainsHtml.includes('data-testid="chains-sector-strip"'),
        `${locale}: chains catalog renders sector strip`
      );
      const chainsGraph =
        (extractJsonLdObjects(chainsHtml)[0]?.['@graph'] as
          Record<string, unknown>[] | undefined) ?? [];
      assert.equal(
        chainsGraph.find((n) => n['@type'] === 'CollectionPage')?.url,
        'https://rate.vn/chains',
        `${locale}: chains CollectionPage uses cookie-only canonical URL`
      );
      for (const cls of extractHtmlClasses(chainsHtml)) {
        assertNoLegacyBootstrap(cls, `${locale} chains class`);
      }

      const banksHtml = await renderCatalog(locale, {}, 'banks', '/banks');
      assert.ok(
        banksHtml.includes('data-testid="banks-type-strip"'),
        `${locale}: banks catalog renders type strip`
      );
      const banksGraph =
        (extractJsonLdObjects(banksHtml)[0]?.['@graph'] as
          Record<string, unknown>[] | undefined) ?? [];
      assert.equal(
        banksGraph.find((n) => n['@type'] === 'CollectionPage')?.url,
        'https://rate.vn/banks',
        `${locale}: banks CollectionPage uses cookie-only canonical URL`
      );
      for (const cls of extractHtmlClasses(banksHtml)) {
        assertNoLegacyBootstrap(cls, `${locale} banks class`);
      }

      // Cafes (places directory) also inherits the compact hero + directory-aware stats (#3792).
      const cafesHtml = await renderCatalog(locale, {}, 'cafes', '/cafes');
      assert.ok(
        cafesHtml.includes('data-testid="catalog-hero"') &&
          cafesHtml.includes('data-testid="catalog-hero-stats"') &&
          cafesHtml.includes('data-testid="breadcrumb"'),
        `${locale}: cafes catalog inherits compact hero, breadcrumb, and stats`
      );
      const cafesGraph =
        (extractJsonLdObjects(cafesHtml)[0]?.['@graph'] as
          Record<string, unknown>[] | undefined) ?? [];
      assert.equal(
        cafesGraph.find((n) => n['@type'] === 'CollectionPage')?.url,
        'https://rate.vn/cafes',
        `${locale}: cafes CollectionPage uses cookie-only canonical URL`
      );
      for (const cls of extractHtmlClasses(cafesHtml)) {
        assertNoLegacyBootstrap(cls, `${locale} cafes class`);
      }

      // Hotels (places directory) never renders smartphone placeholder, duplicate top search bar,
      // or generic "Độc lập vs Độc lập" / "Independent vs Independent" 1v1 badges (#6920).
      activeProducts = makeSampleProducts().map((p, idx) => ({
        ...p,
        id: `hotel-${idx + 1}`,
        slug: `boutique-hotel-${idx + 1}`,
        item_slug: `boutique-hotel-${idx + 1}`,
        name: `Boutique Hotel ${idx + 1}`,
        brand: 'Independent',
      }));
      activeTotalUnfiltered = 3;
      activeBrands = [{ name: 'Independent', count: 3 }];
      const hotelsHtml = await renderCatalog(locale, {}, 'hotels', '/hotels');
      for (const forbidden of [
        'Apple, Samsung, Xiaomi',
        'id="catalog-search-q"',
        'id="catalog-search-brands"',
        'Độc lập vs Độc lập',
        'Independent vs Independent',
        'max-w-[190px]',
      ]) {
        assert.equal(
          hotelsHtml.includes(forbidden),
          false,
          `${locale}: /hotels SSR HTML must not contain "${forbidden}"`
        );
      }
      assert.ok(
        hotelsHtml.includes('data-testid="filter-drawer-trigger"'),
        `${locale}: /hotels keeps mobile filter drawer trigger accessible`
      );
      activeProducts = makeSampleProducts();
      activeTotalUnfiltered = 3;
      activeBrands = [
        { name: 'Apple', count: 1 },
        { name: 'Samsung', count: 1 },
        { name: 'Xiaomi', count: 1 },
      ];

      // E. Compact SSR HTML gzip budget check on default vi /smartphones load.
      if (locale === 'vi') {
        activeRadar = makeCategoryDealRadar();
        const defaultViHtml = await renderCatalog('vi', {});
        const gzBytes = zlib.gzipSync(defaultViHtml).length;
        assert.ok(
          gzBytes <= 8000,
          `CategoryCatalogContent isolated SSR HTML (${gzBytes} B gzip) must stay compact under the 48 KB route budget`
        );
      }
    }
  } finally {
    (
      Module as unknown as {
        _load: (req: string, parent: unknown, isMain: boolean) => unknown;
      }
    )._load = origLoad;
  }

  console.warn(
    '  ✅ smartphones/page.tsx Tailwind CSS v4 migration suite passed'
  );
}

main().catch((err: unknown) => {
  console.error(err);
  process.exit(1);
});
