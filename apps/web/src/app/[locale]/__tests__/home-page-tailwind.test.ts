import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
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
import enMessages from '../../../../locales/en.json';
import viMessages from '../../../../locales/vi.json';
import { pickClientMessages } from '../../../lib/client-messages';

const testDir = dirname(fileURLToPath(import.meta.url));
const webSrcDir = join(testDir, '..', '..', '..');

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
  bfcacheId: 'test-home-page-tailwind',
};

function messagesForLocale(locale: Locale) {
  return locale === 'vi' ? viMessages : enMessages;
}

const LEGACY_BOOTSTRAP_PATTERNS: readonly [string, RegExp][] = [
  [
    'btn / btn-*',
    /(?:^|[\s"'`])btn(?:-(?:primary|secondary|outline|sm|lg|danger|success|warning|light|dark))?(?=[\s"'`]|$)/,
  ],
  ['badge (Bootstrap class)', /(?:^|[\s"'`])badge(?:-(?:pill))?(?=[\s"'`]|$)/],
  [
    'card (Bootstrap class)',
    /(?:^|[\s"'`])card(?:-(?:body|header|footer))?(?=[\s"'`]|$)/,
  ],
  [
    'alert / alert-*',
    /(?:^|[\s"'`])alert(?:-(?:danger|success|warning|info))?(?=[\s"'`]|$)/,
  ],
  [
    'container / row / g-*',
    /(?:^|[\s"'`])(?:container(?:-fluid)?|row|g-[0-5])(?=[\s"'`]|$)/,
  ],
  ['col-* grid', /(?:^|[\s"'`])col-(?:\d+|sm-|md-|lg-|xl-)[\w-]*(?=[\s"'`]|$)/],
  ['d-flex / d-grid / d-block', /\bd-(?:inline-)?(?:flex|grid|none|block)\b/],
  [
    'flex-column / justify-content-* / align-items-*',
    /\b(?:flex-column|justify-content-[\w-]+|align-items-[\w-]+)\b/,
  ],
  [
    'position-relative / position-absolute / position-fixed',
    /\bposition-(?:relative|absolute|fixed)\b/,
  ],
  [
    'bg-light / bg-white / bg-dark / bg-primary / bg-danger / bg-success / bg-opacity-*',
    /\bbg-(?:light|white|dark|primary|danger|success|opacity-\d+)\b/,
  ],
  [
    'text-dark / text-muted / text-white* / text-uppercase / text-start / text-end / text-truncate / text-decoration-*',
    /\btext-(?:dark|muted|white(?:-50)?|light|uppercase|start|end|truncate|decoration-(?:none|line-through)|primary|success|danger|warning|info|secondary)\b/,
  ],
  [
    'w-100 / h-100 / rounded-3 / rounded-4 / rounded-pill / shadow-sm / flex-shrink-0 / list-unstyled',
    /\b(?:w-100|h-100|rounded-[34]|rounded-pill|shadow-sm|flex-shrink-0|list-unstyled)\b/,
  ],
  [
    'Bootstrap spacing / heading / font / border utilities',
    /(?:^|[\s"'`])(?:fw-(?:bold|semibold|medium|normal)|fs-[1-6]|display-[1-6]|h[1-6]|lead|small|me-[12]|ms-auto|py-[45]|px-[2-4]|p-[2-5]|p-md-5|pt-2|pb-2|mb-[0-5]|mt-[1-5]|border-(?:0|top|bottom|primary|secondary|opacity-\d+))(?=[\s"'`]|$)/,
  ],
];

function assertNoLegacyBootstrap(cls: string, contextLabel: string) {
  for (const [patternLabel, re] of LEGACY_BOOTSTRAP_PATTERNS) {
    assert.doesNotMatch(
      cls,
      re,
      `${contextLabel} ("${cls}") must not contain legacy Bootstrap pattern: ${patternLabel}`
    );
  }
}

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

function normalizeOutOfScopeChildClasses(rawCls: string): string | null {
  // StarRating lives outside app/[locale]/page.tsx scope.
  if (
    rawCls === 'd-inline-flex align-items-center flex-wrap gap-1' ||
    rawCls === 'd-inline-flex align-items-center gap-1' ||
    rawCls.startsWith('rate-stars')
  ) {
    return null;
  }
  return rawCls;
}

function extractHtmlAttrValues(html: string, attrName: string): string[] {
  const values: string[] = [];
  const token = ` ${attrName}="`;
  let idx = 0;
  while (idx < html.length) {
    const start = html.indexOf(token, idx);
    if (start === -1) break;
    const valStart = start + token.length;
    const valEnd = html.indexOf('"', valStart);
    if (valEnd === -1) break;
    values.push(html.slice(valStart, valEnd));
    idx = valEnd + 1;
  }
  return values;
}

function extractHeadingLevels(html: string): number[] {
  const levels: number[] = [];
  let idx = 0;
  while (idx < html.length) {
    const lt = html.indexOf('<h', idx);
    if (lt === -1) break;
    const digit = html[lt + 2];
    const nextChar = html[lt + 3];
    if (
      digit !== undefined &&
      digit >= '1' &&
      digit <= '6' &&
      (nextChar === ' ' || nextChar === '>')
    ) {
      levels.push(Number(digit));
    }
    idx = lt + 2;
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

function extractSvgContexts(
  html: string
): { openTag: string; context: string }[] {
  const results: { openTag: string; context: string }[] = [];
  let idx = 0;
  while (idx < html.length) {
    const start = html.indexOf('<svg', idx);
    if (start === -1) break;
    const boundary = html[start + 4];
    if (boundary === ' ' || boundary === '>') {
      const end = html.indexOf('>', start);
      if (end === -1) break;
      const contextStart = Math.max(0, start - 96);
      results.push({
        openTag: html.slice(start, end + 1),
        context: html.slice(contextStart, start),
      });
      idx = end + 1;
    } else {
      idx = start + 4;
    }
  }
  return results;
}

function makeHomeFixtures() {
  const categories = [
    'smartphones',
    'laptops',
    'tablets',
    'smartwatches',
    'earbuds',
    'tvs',
    'air-conditioners',
    'refrigerators',
    'washing-machines',
    'air-purifiers',
    'bank-savings',
    'internet-telecom',
    'supplements',
    'cosmetics',
    'mother-baby',
    'restaurants',
    'cafes',
    'hotels',
    'homestays',
    'dental-clinics',
    'gyms-fitness',
    'spas-aesthetics',
    'english-centers',
    'credit-cards',
    'monitors',
    'cameras',
    'vps-hosting',
    'real-estate-projects',
  ].map((slug, idx) => ({
    id: `cat-${idx + 1}`,
    slug,
    name: slug,
    routeHref: `/${slug}`,
    productCount: idx < 18 ? 12 - (idx % 5) : 0,
    authenticReviewCount: idx < 12 ? 90 - idx * 5 : 0,
    sampleThumbnail:
      idx === 5 ? 'https://cdn.example.com/lg-oled-c4-studio.webp' : null,
  }));

  const products = Array.from({ length: 6 }, (_, i) => ({
    id: `prod-${i + 1}`,
    slug: `apple-iphone-${16 - i}-pro-max-256gb`,
    item_slug: `apple-iphone-${16 - i}-pro-max`,
    name: `iPhone ${16 - i} Pro Max 256GB`,
    brand: 'Apple',
    category_id: 'cat-1',
    entity_type: 'product',
    ...(i === 0
      ? {
          description:
            'Titanium flagship smartphone with 5x tetraprism telephoto camera.',
        }
      : {}),
    min_price: 25_000_000 + i * 1_000_000,
    max_price: 28_000_000 + i * 1_000_000,
    user_rating_weighted: 4.7 - i * 0.1,
    expert_rating: 9.2 - i * 0.2,
    authentic_review_count: 120 - i * 10,
    total_reviews: 130 - i * 10,
    merchant_count: 8,
    ram_gb: 8,
    storage_gb: 256,
    key_specs: { screen: '6.9" OLED', chip: 'A18 Pro', battery: '4685 mAh' },
    specifications: { category_slug: 'smartphones' },
    metadata: {},
    thumbnail: '/img/devices/apple-iphone-16-pro-max-256gb.jpg',
    images: [],
    status: 'published',
  }));

  const merchants = Array.from({ length: 6 }, (_, i) => ({
    id: `11111111-1111-4111-8111-11111111110${i}`,
    name: `Official Store ${i + 1}`,
    platform: i % 2 === 0 ? 'shopee' : 'lazada',
    platform_shop_id: `8820167${i}`,
    is_official: i < 3,
    trust_score: 88 - i * 5,
    dosafe_risk_score: 12 + i * 4,
    review_risk_score: 15 + i * 5,
    review_risk_breakdown: {
      total_reviews: 100,
      seeding_fake_count: i,
      coin_spam_count: 1,
      sabotage_or_bombing_count: 0,
    },
    rating_star: 4.8,
    product_count: 150,
    follower_count: 50000,
    updated_at: '2026-11-01T00:00:00Z',
  }));

  const dealRadar = {
    totalOffersAnalyzed: 420,
    totalMerchantsAnalyzed: 22,
    totalClustersAnalyzed: 45,
    genuineDeals: Array.from({ length: 3 }, (_, i) => ({
      id: `g-${i}`,
      productSlug: products[i]!.slug,
      productName: products[i]!.name,
      categorySlug: 'smartphones',
      platform: 'shopee',
      merchantName: 'Apple Flagship',
      priceCurrent: 24_000_000,
      marketMedianPrice: 27_000_000,
      savingsVsMedianPct: 11,
    })),
    fakeSaleTraps: Array.from({ length: 3 }, (_, i) => ({
      id: `f-${i}`,
      productSlug: products[i]!.slug,
      productName: products[i]!.name,
      categorySlug: 'smartphones',
      platform: 'lazada',
      merchantName: 'Trap Shop',
      priceCurrent: 29_000_000,
      priceOriginal: 39_000_000,
      marketMedianPrice: 29_000_000,
      fakeMarkupPct: 34,
    })),
    priceSpreadLeaders: Array.from({ length: 3 }, (_, i) => ({
      id: `s-${i}`,
      productSlug: products[i]!.slug,
      productName: products[i]!.name,
      categorySlug: 'smartphones',
      cheapestPlatform: 'shopee',
      priciestPlatform: 'tiki',
      spreadVnd: 3_500_000,
      spreadPct: 14,
    })),
  };

  const stats = {
    masterProductsCount: 3325,
    priceObservationsCount: 10515,
    totalReviewsCount: 7493,
    merchantsCount: 1250,
    authenticReviewsCount: 2920,
    authenticRatioPct: 94.2,
    filteredSeedingCount: 180,
    categoriesWithCounts: categories,
    recentReviewsSample: Array.from({ length: 3 }, (_, i) => ({
      id: `rev-${i}`,
      author_name: `Buyer ${i + 1}`,
      rating_star: 5 - (i % 2),
      comment: 'Great battery life and camera quality for daily use.',
      include_in_rating: true,
      flag_category: 'authentic',
      fake_probability: 0.04,
      masterRouteHref: `/smartphones/${products[i]!.slug}`,
      productTitle: products[i]!.name,
    })),
  };

  return { products, merchants, dealRadar, stats };
}

async function main() {
  console.warn(
    'Running home page Tailwind CSS v4 migration suite (DOS/Rate#2341)'
  );

  const pagePath = join(webSrcDir, 'app/[locale]/page.tsx');
  const homeCssPath = join(webSrcDir, 'app/[locale]/home.module.css');
  const tailwindPath = join(webSrcDir, 'app/style/tailwind.css');
  const bootstrapPath = join(webSrcDir, 'app/style/scss/bootstrap.scss');

  const pageSrc = readFileSync(pagePath, 'utf8');
  const tailwindSrc = readFileSync(tailwindPath, 'utf8');
  const bootstrapSrc = readFileSync(bootstrapPath, 'utf8');
  const selfSrc = readFileSync(__filename, 'utf8');

  // 1. @source directory globs in tailwind.css, zero route CSS module (keeps shared chunk under 50 KB budget),
  //    and unused bootstrap/scss/alert + bootstrap/scss/badge partials removed.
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
  assert.equal(
    existsSync(homeCssPath),
    false,
    'app/[locale]/home.module.css must not exist (avoid inflating shared CSS chunk)'
  );
  assert.equal(
    bootstrapSrc.includes("@import 'bootstrap/scss/alert';"),
    false,
    'bootstrap.scss must not import unused bootstrap/scss/alert partial'
  );
  assert.equal(
    bootstrapSrc.includes("@import 'bootstrap/scss/badge';"),
    false,
    'bootstrap.scss must not import unused bootstrap/scss/badge partial'
  );

  // 2. Zero em-dashes, en-dashes, or HTML dash entities across touched files.
  for (const [label, src] of [
    ['app/[locale]/page.tsx', pageSrc],
    ['app/style/tailwind.css', tailwindSrc],
    ['app/style/scss/bootstrap.scss', bootstrapSrc],
    ['home-page-tailwind.test.ts', selfSrc],
  ] as const) {
    assert.equal(
      /[\u2013\u2014]|&[mn]dash;/i.test(src),
      false,
      `${label} must contain zero em-dashes, en-dashes, or HTML dash entities`
    );
  }

  // 3. Zero legacy Bootstrap utilities, bg-card, border-input, extra inline styles, or hex colors in page.tsx.
  const jsxSrc = pageSrc.slice(
    pageSrc.indexOf('export function HomeDealRadarBlock')
  );
  for (const cls of extractSourceClassStrings(jsxSrc)) {
    assertNoLegacyBootstrap(cls, 'app/[locale]/page.tsx source className');
    assert.doesNotMatch(
      cls,
      /\bbg-card\b/,
      `app/[locale]/page.tsx must not use bg-card: "${cls}"`
    );
    assert.doesNotMatch(
      cls,
      /\bborder-input\b/,
      `app/[locale]/page.tsx must not use unguarded border-input: "${cls}"`
    );
  }
  const inlineStyles: string[] = [];
  let styleSearchIdx = 0;
  while (styleSearchIdx < jsxSrc.length) {
    const start = jsxSrc.indexOf('style={{', styleSearchIdx);
    if (start === -1) break;
    const end = jsxSrc.indexOf('}}', start);
    assert.notEqual(end, -1, 'unclosed inline style block in page.tsx');
    inlineStyles.push(jsxSrc.slice(start, end + 2));
    styleSearchIdx = end + 2;
  }
  assert.equal(
    inlineStyles.length,
    2,
    `app/[locale]/page.tsx must keep only the 2 static hero gradient style props (found ${inlineStyles.length})`
  );
  for (const block of inlineStyles) {
    assert.ok(
      block.includes('background:') && block.includes('-gradient('),
      `allowed inline style block must be a static hero gradient: ${block}`
    );
  }
  let codeWithoutAllowedGradients = jsxSrc;
  for (const block of inlineStyles) {
    codeWithoutAllowedGradients = codeWithoutAllowedGradients.replace(
      block,
      ''
    );
  }
  const codeOnly = codeWithoutAllowedGradients
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/\/\/.*$/gm, '');
  assert.doesNotMatch(
    codeOnly,
    /#[0-9a-f]{3,8}/i,
    'app/[locale]/page.tsx JSX must use semantic CSS tokens instead of hardcoded hex colors'
  );

  for (const expectedToken of [
    'hero-header rate-surface-dark rate-ink-on-dark',
    'rate-hero-highlight',
    'rate-battle-thumb',
    'data-slot="link"',
    'rate-category-grid',
    'rate-category-card',
    'rate-home-photo-cat',
    'rate-home-directory',
    'rate-home-directory-grid',
    'data-testid="home-category-directory"',
    'rate-scoreboard-dark rate-surface-dark',
    'text-ink-success',
    'text-ink-primary',
    'text-fg-primary!',
    'text-fg-secondary!',
    'py-[48px]!',
    'm-[0px]! list-none! p-[0px]!',
  ]) {
    assert.ok(
      pageSrc.includes(expectedToken),
      `app/[locale]/page.tsx must include ${expectedToken}`
    );
  }
  assert.equal(
    /paddingTop:\s*['"]4\.5rem['"]|paddingBottom:\s*['"]5rem['"]/.test(pageSrc),
    false,
    'app/[locale]/page.tsx must not inline oversized hero paddingTop/paddingBottom (DOS/Rate#6940)'
  );
  const homeCssSrc = readFileSync(
    join(webSrcDir, 'app/style/home.css'),
    'utf8'
  );
  assert.equal(
    /height\s*:\s*100vh|padding\s*:\s*170px\s+0/.test(homeCssSrc),
    false,
    'home.css .hero-header must not hardcode height: 100vh or padding: 170px 0 (DOS/Rate#6940)'
  );
  assert.match(
    homeCssSrc,
    /\.hero-header\s*\{[^}]*min-height:\s*clamp\([^)]*svh[^)]*\)/s,
    'home.css .hero-header must use svh-based clamp() min-height (DOS/Rate#6940)'
  );
  assert.match(
    homeCssSrc,
    /\.rate-hero-highlight\s*\{[^}]*box-decoration-break:\s*clone;/s,
    'home.css .rate-hero-highlight must use box-decoration-break: clone for clean mobile wrapping (DOS/Rate#6940)'
  );
  assert.match(
    homeCssSrc,
    /\.rate-battle-thumb\s*\{[^}]*aspect-ratio:\s*1\s*\/\s*1;/s,
    'home.css .rate-battle-thumb must enforce square 1/1 aspect-ratio (DOS/Rate#6940)'
  );
  assert.match(
    homeCssSrc,
    /\.rate-battle-thumb\s+img\s*\{[^}]*object-fit:\s*contain;/s,
    'home.css .rate-battle-thumb img must use object-fit: contain (DOS/Rate#6940)'
  );
  assert.equal(
    pageSrc.includes('text-fg-muted!'),
    false,
    'app/[locale]/page.tsx must use text-fg-secondary! instead of text-fg-muted! for WCAG AA contrast on bg-elevated/bg-canvas'
  );

  for (const locale of LOCALES) {
    const toggleMsg = (
      messagesForLocale(locale) as {
        homePage?: { moreCategoriesToggle?: string };
      }
    ).homePage?.moreCategoriesToggle;
    assert.equal(
      typeof toggleMsg,
      'string',
      `${locale}: homePage.moreCategoriesToggle must be defined`
    );
    assert.ok(
      toggleMsg!.includes('{count}'),
      `${locale}: homePage.moreCategoriesToggle must include {count} placeholder`
    );
    assert.equal(
      /\/10|[\u2013\u2014]|&[mn]dash;/i.test(toggleMsg!),
      false,
      `${locale}: homePage.moreCategoriesToggle must not contain /10 or em/en dashes`
    );
  }

  // 4. Full SSR render across vi, en, cs with compact HTML & preserved landmarks/links/ratings.
  const fixtures = makeHomeFixtures();
  let activeLocale: Locale = 'vi';

  const origLoad = (
    Module as unknown as {
      _load: (req: string, parent: unknown, isMain: boolean) => unknown;
    }
  )._load;

  (
    Module as unknown as {
      _load: (req: string, parent: unknown, isMain: boolean) => unknown;
    }
  )._load = function patchedLoad(
    req: string,
    parent: unknown,
    isMain: boolean
  ) {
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
        getMessages: async () =>
          messagesForLocale(activeLocale) as unknown as Record<string, unknown>,
        getTranslations: async (opts?: {
          locale?: string;
          namespace?: string;
        }) => {
          const loc = (opts?.locale as Locale | undefined) ?? activeLocale;
          return createTranslator({
            locale: loc,
            messages: messagesForLocale(loc) as unknown as Record<
              string,
              unknown
            >,
            namespace: opts?.namespace as never,
          });
        },
      };
    }
    if (
      req.endsWith('/components/page-shell') ||
      req === './components/page-shell'
    ) {
      return {
        __esModule: true,
        default: ({ children }: { children: React.ReactNode }) =>
          React.createElement('main', { id: 'main-content' }, children),
      };
    }
    if (req === '@/lib/navigation') {
      return {
        Link: ({
          href,
          children,
          prefetch: _prefetch,
          ...rest
        }: {
          href: string;
          children?: React.ReactNode;
          prefetch?: boolean | null;
          [key: string]: unknown;
        }) => React.createElement('a', { href, ...rest }, children),
        useRouter: () => mockRouter,
      };
    }
    if (req === '@/components/product/ProductCard') {
      return {
        __esModule: true,
        default: ({
          name,
          href,
          slug,
          description,
          specs,
        }: {
          name: string;
          href: string;
          slug: string;
          description?: string | null;
          specs?: readonly unknown[];
        }) =>
          React.createElement(
            'article',
            {
              'data-testid': 'mock-product-card',
              'data-slug': slug,
              'data-description': description ?? '',
              'data-has-specs': String(Boolean(specs && specs.length > 0)),
            },
            React.createElement('a', { href }, name)
          ),
      };
    }
    if (req === '@/server/rate') {
      return {
        getCachedHomeExpertMasterProducts: async () => [],
        getCachedMasterPlaceDetailsBatch: async () => new Map(),
        getCachedMasterProducts: async () => fixtures.products,
        getCachedMerchantsList: async () => fixtures.merchants,
        getCachedRatePlatformStats: async () => fixtures.stats,
        getCrossPlatformDealRadar: async () => fixtures.dealRadar,
        groupCatalogRowsByItem: async (rows: unknown[]) => rows,
      };
    }
    return origLoad.call(this, req, parent, isMain);
  };

  try {
    const {
      default: Home,
      generateMetadata,
      selectHomeFeaturedProducts,
    } = await import('../page');

    // 4a. selectHomeFeaturedProducts prioritizes imaged+rated+priced over imaged+(rated|priced) over imageless+(rated|priced) over placeholders stably.
    const baseProd = fixtures.products[0]!;
    const ranked = selectHomeFeaturedProducts(
      [
        {
          ...baseProd,
          id: 'placeholder-1',
          slug: 'placeholder-1',
          thumbnail: '',
          images: [],
          min_price: 0,
          user_rating_weighted: 0,
          expert_rating: null,
          total_reviews: 0,
        },
        {
          ...baseProd,
          id: 'priced-only-1',
          slug: 'priced-only-1',
          thumbnail: '',
          images: [],
          min_price: 12_000_000,
          user_rating_weighted: 0,
          expert_rating: null,
          total_reviews: 0,
        },
        {
          ...baseProd,
          id: 'complete-1',
          slug: 'complete-1',
          thumbnail: '/img/devices/a.jpg',
          min_price: 20_000_000,
          user_rating_weighted: 4.8,
          expert_rating: null,
        },
        {
          ...baseProd,
          id: 'imaged-priced-1',
          slug: 'imaged-priced-1',
          thumbnail: '/img/devices/c.jpg',
          min_price: 15_000_000,
          user_rating_weighted: 0,
          expert_rating: null,
          total_reviews: 0,
        },
        {
          ...baseProd,
          id: 'rated-only-1',
          slug: 'rated-only-1',
          thumbnail: '',
          images: [],
          min_price: 0,
          user_rating_weighted: 0,
          expert_rating: 8.6,
        },
        {
          ...baseProd,
          id: 'complete-2',
          slug: 'complete-2',
          thumbnail: '/img/devices/b.jpg',
          min_price: 18_000_000,
          user_rating_weighted: 0,
          expert_rating: 9.0,
        },
        {
          ...baseProd,
          id: 'placeholder-2',
          slug: 'placeholder-2',
          thumbnail: null,
          images: [],
          min_price: null,
          user_rating_weighted: 0,
          expert_rating: null,
          total_reviews: 0,
        },
      ] as unknown as Parameters<typeof selectHomeFeaturedProducts>[0],
      6
    );
    assert.deepEqual(
      ranked.map((item) => item.id),
      [
        'complete-1',
        'complete-2',
        'imaged-priced-1',
        'priced-only-1',
        'rated-only-1',
        'placeholder-1',
      ],
      'selectHomeFeaturedProducts must stably prioritize imaged+rated+priced ahead of imaged+(rated|priced) ahead of imageless+(rated|priced) ahead of placeholders'
    );
    assert.deepEqual(selectHomeFeaturedProducts([], 6), []);

    // 4b. DOS/Rate#3797: selectHomeFeaturedProducts strictly prefers Tier 0
    // (image + price + BOTH buyer rating and expert rating) over single-rated
    // items, and spreads categories across the 6 slots when available.
    const catMap = new Map<string, string>([
      ['cat-phones', 'smartphones'],
      ['cat-tablets', 'tablets'],
      ['cat-cameras', 'cameras'],
      ['cat-tvs', 'tvs'],
      ['cat-monitors', 'monitors'],
      ['cat-audio', 'earbuds'],
      ['cat-laptops', 'laptops'],
    ]);
    const dualRanked = selectHomeFeaturedProducts(
      [
        {
          ...baseProd,
          id: 'buyer-only-laptop',
          slug: 'buyer-only-laptop',
          category_id: 'cat-laptops',
          metadata: { category_slug: 'laptops' },
          thumbnail: '/img/devices/laptop.jpg',
          min_price: 25_000_000,
          user_rating_weighted: 4.9,
          expert_rating: null,
        },
        {
          ...baseProd,
          id: 'dual-phone-1',
          slug: 'dual-phone-1',
          category_id: 'cat-phones',
          metadata: { category_slug: 'smartphones' },
          thumbnail: '/img/devices/p1.jpg',
          min_price: 22_000_000,
          user_rating_weighted: 4.8,
          expert_rating: 9.0,
        },
        {
          ...baseProd,
          id: 'dual-phone-2',
          slug: 'dual-phone-2',
          category_id: 'cat-phones',
          metadata: { category_slug: 'smartphones' },
          thumbnail: '/img/devices/p2.jpg',
          min_price: 20_000_000,
          user_rating_weighted: 4.7,
          expert_rating: 8.8,
        },
        {
          ...baseProd,
          id: 'dual-tablet-1',
          slug: 'dual-tablet-1',
          category_id: 'cat-tablets',
          metadata: { category_slug: 'tablets' },
          thumbnail: '/img/devices/t1.jpg',
          min_price: 18_000_000,
          user_rating_weighted: 4.8,
          expert_rating: 8.9,
        },
        {
          ...baseProd,
          id: 'dual-camera-1',
          slug: 'dual-camera-1',
          category_id: 'cat-cameras',
          metadata: { category_slug: 'cameras' },
          thumbnail: '/img/devices/c1.jpg',
          min_price: 15_000_000,
          user_rating_weighted: 4.7,
          expert_rating: 9.2,
        },
        {
          ...baseProd,
          id: 'dual-tv-1',
          slug: 'dual-tv-1',
          category_id: 'cat-tvs',
          metadata: { category_slug: 'tvs' },
          thumbnail: '/img/devices/tv1.jpg',
          min_price: 16_000_000,
          user_rating_weighted: 4.6,
          expert_rating: 8.5,
        },
        {
          ...baseProd,
          id: 'dual-monitor-1',
          slug: 'dual-monitor-1',
          category_id: 'cat-monitors',
          metadata: { category_slug: 'monitors' },
          thumbnail: '/img/devices/m1.jpg',
          min_price: 8_000_000,
          user_rating_weighted: 4.6,
          expert_rating: 8.4,
        },
        {
          ...baseProd,
          id: 'dual-audio-1',
          slug: 'dual-audio-1',
          category_id: 'cat-audio',
          metadata: { category_slug: 'earbuds' },
          thumbnail: '/img/devices/e1.jpg',
          min_price: 5_000_000,
          user_rating_weighted: 4.5,
          expert_rating: 8.2,
        },
      ] as unknown as Parameters<typeof selectHomeFeaturedProducts>[0],
      6,
      catMap
    );
    assert.deepEqual(
      dualRanked.map((item) => item.id),
      [
        'dual-phone-1',
        'dual-tablet-1',
        'dual-camera-1',
        'dual-tv-1',
        'dual-monitor-1',
        'dual-audio-1',
      ],
      'selectHomeFeaturedProducts must pick 6 distinct-category dual-rated items ahead of duplicate categories and single-rated items'
    );

    // When fewer than 6 distinct categories have dual-rated items, remaining
    // dual-rated items still beat single-rated items from new categories.
    const partialDualRanked = selectHomeFeaturedProducts(
      [
        {
          ...baseProd,
          id: 'buyer-only-laptop',
          slug: 'buyer-only-laptop',
          category_id: 'cat-laptops',
          metadata: { category_slug: 'laptops' },
          thumbnail: '/img/devices/laptop.jpg',
          min_price: 25_000_000,
          user_rating_weighted: 4.9,
          expert_rating: null,
        },
        {
          ...baseProd,
          id: 'dual-phone-1',
          slug: 'dual-phone-1',
          category_id: 'cat-phones',
          metadata: { category_slug: 'smartphones' },
          thumbnail: '/img/devices/p1.jpg',
          min_price: 22_000_000,
          user_rating_weighted: 4.8,
          expert_rating: 9.0,
        },
        {
          ...baseProd,
          id: 'dual-phone-2',
          slug: 'dual-phone-2',
          category_id: 'cat-phones',
          metadata: { category_slug: 'smartphones' },
          thumbnail: '/img/devices/p2.jpg',
          min_price: 20_000_000,
          user_rating_weighted: 4.7,
          expert_rating: 8.8,
        },
        {
          ...baseProd,
          id: 'dual-tablet-1',
          slug: 'dual-tablet-1',
          category_id: 'cat-tablets',
          metadata: { category_slug: 'tablets' },
          thumbnail: '/img/devices/t1.jpg',
          min_price: 18_000_000,
          user_rating_weighted: 4.8,
          expert_rating: 8.9,
        },
      ] as unknown as Parameters<typeof selectHomeFeaturedProducts>[0],
      4,
      catMap
    );
    assert.deepEqual(
      partialDualRanked.map((item) => item.id),
      ['dual-phone-1', 'dual-tablet-1', 'dual-phone-2', 'buyer-only-laptop'],
      'selectHomeFeaturedProducts must finish all Tier 0 dual-rated items before falling back to Tier 1 single-rated items'
    );

    // Round-robin within a tier spreads secondary picks across categories
    // rather than draining a single category first.
    const roundRobinRanked = selectHomeFeaturedProducts(
      [
        {
          ...baseProd,
          id: 'rr-phone-1',
          slug: 'rr-phone-1',
          category_id: 'cat-phones',
          metadata: { category_slug: 'smartphones' },
          thumbnail: '/img/devices/p1.jpg',
          min_price: 20_000_000,
          user_rating_weighted: 4.8,
          expert_rating: 9.0,
        },
        {
          ...baseProd,
          id: 'rr-phone-2',
          slug: 'rr-phone-2',
          category_id: 'cat-phones',
          metadata: { category_slug: 'smartphones' },
          thumbnail: '/img/devices/p2.jpg',
          min_price: 19_000_000,
          user_rating_weighted: 4.7,
          expert_rating: 8.9,
        },
        {
          ...baseProd,
          id: 'rr-phone-3',
          slug: 'rr-phone-3',
          category_id: 'cat-phones',
          metadata: { category_slug: 'smartphones' },
          thumbnail: '/img/devices/p3.jpg',
          min_price: 18_000_000,
          user_rating_weighted: 4.6,
          expert_rating: 8.8,
        },
        {
          ...baseProd,
          id: 'rr-tablet-1',
          slug: 'rr-tablet-1',
          category_id: 'cat-tablets',
          metadata: { category_slug: 'tablets' },
          thumbnail: '/img/devices/t1.jpg',
          min_price: 17_000_000,
          user_rating_weighted: 4.8,
          expert_rating: 8.9,
        },
        {
          ...baseProd,
          id: 'rr-tablet-2',
          slug: 'rr-tablet-2',
          category_id: 'cat-tablets',
          metadata: { category_slug: 'tablets' },
          thumbnail: '/img/devices/t2.jpg',
          min_price: 16_000_000,
          user_rating_weighted: 4.7,
          expert_rating: 8.7,
        },
      ] as unknown as Parameters<typeof selectHomeFeaturedProducts>[0],
      4,
      catMap
    );
    assert.deepEqual(
      roundRobinRanked.map((item) => item.id),
      ['rr-phone-1', 'rr-tablet-1', 'rr-phone-2', 'rr-tablet-2'],
      'selectHomeFeaturedProducts must round-robin categories within the same tier'
    );

    // Edge cases: non-positive / non-finite limit, mixed-case or blank catSlugById,
    // omitted catSlugById, and prototype-inherited metadata.category_slug.
    const singleItemFixture = [baseProd] as unknown as Parameters<
      typeof selectHomeFeaturedProducts
    >[0];
    assert.deepEqual(selectHomeFeaturedProducts(singleItemFixture, 0), []);
    assert.deepEqual(selectHomeFeaturedProducts(singleItemFixture, -3), []);
    assert.deepEqual(
      selectHomeFeaturedProducts(singleItemFixture, Number.NaN),
      []
    );
    assert.deepEqual(
      selectHomeFeaturedProducts(singleItemFixture, Number.POSITIVE_INFINITY),
      []
    );
    const messyCatMap = new Map<string, string>([
      ['cat-mixed', '  Smartphones  '],
      ['cat-blank', '   '],
    ]);
    const protoMeta = Object.create({ category_slug: 'cameras' }) as Record<
      string,
      unknown
    >;
    const edgeCategoryRanked = selectHomeFeaturedProducts(
      [
        {
          ...baseProd,
          id: 'mixed-phone',
          slug: 'mixed-phone',
          category_id: 'cat-mixed',
          metadata: {},
          specifications: {},
          thumbnail: '/img/devices/a.jpg',
          min_price: 20_000_000,
          user_rating_weighted: 4.8,
          expert_rating: 9.0,
        },
        {
          ...baseProd,
          id: 'blank-cat-tablet',
          slug: 'blank-cat-tablet',
          category_id: 'cat-blank',
          metadata: { category_slug: 'tablets' },
          specifications: {},
          thumbnail: '/img/devices/b.jpg',
          min_price: 18_000_000,
          user_rating_weighted: 4.7,
          expert_rating: 8.8,
        },
        {
          ...baseProd,
          id: 'proto-only-item',
          slug: 'proto-only-item',
          category_id: null,
          metadata: protoMeta,
          specifications: {},
          thumbnail: '/img/devices/c.jpg',
          min_price: 15_000_000,
          user_rating_weighted: 4.6,
          expert_rating: 8.6,
        },
      ] as unknown as Parameters<typeof selectHomeFeaturedProducts>[0],
      3,
      messyCatMap
    );
    assert.deepEqual(
      edgeCategoryRanked.map((item) => item.id),
      ['mixed-phone', 'blank-cat-tablet', 'proto-only-item']
    );

    for (const locale of LOCALES) {
      activeLocale = locale;
      const intlErrors: unknown[] = [];
      const origConsoleError = console.error;
      console.error = (...args: unknown[]) => {
        intlErrors.push(args);
        origConsoleError(...args);
      };
      let html = '';
      try {
        const el = await Home({ params: Promise.resolve({ locale }) });
        html = renderToStaticMarkup(
          React.createElement(
            IntlProvider,
            {
              locale,
              messages: pickClientMessages(
                messagesForLocale(locale) as unknown as Record<string, unknown>,
                'shared'
              ),
              timeZone: 'Asia/Ho_Chi_Minh',
            },
            React.createElement(
              AppRouterContext.Provider,
              { value: mockRouter },
              el
            )
          )
        );
      } finally {
        console.error = origConsoleError;
      }
      assert.equal(
        intlErrors.length,
        0,
        `${locale}: homepage SSR must not emit MISSING_MESSAGE or console.error warnings`
      );
      const htmlWithoutScripts = stripTagContent(html, 'script');
      assert.doesNotMatch(
        htmlWithoutScripts,
        /\{[a-zA-Z0-9_]+\s*(?:,|\})/,
        `${locale}: homepage SSR HTML must never leak uninterpolated ICU placeholders`
      );

      assertValidHeadingHierarchy(extractHeadingLevels(html), `${locale} home`);
      assert.ok(html.includes('id="main-content"'), `${locale}: main landmark`);
      assert.ok(
        html.includes('application/ld+json'),
        `${locale}: JSON-LD script`
      );
      assert.ok(
        html.includes('hero-header rate-surface-dark rate-ink-on-dark'),
        `${locale}: hero dark surface classes`
      );
      for (const kpiIcon of [
        '#home-icon-boxSeam',
        '#home-icon-graphUpArrow',
        '#home-icon-checkCircleFill',
        '#home-icon-shop',
      ]) {
        assert.ok(
          html.includes(kpiIcon),
          `${locale}: KPI telemetry strip must include sprite icon ${kpiIcon} (DOS/Rate#6940)`
        );
      }
      assert.ok(
        html.includes('rate-hero-highlight'),
        `${locale}: hero highlight pill must apply .rate-hero-highlight (DOS/Rate#6940)`
      );
      if (html.includes('rate-battle-card')) {
        assert.ok(
          html.includes('rate-battle-thumb'),
          `${locale}: .rate-battle-card must render .rate-battle-thumb thumbnails (DOS/Rate#6940)`
        );
      }
      const expectedHeroCounters =
        locale === 'vi'
          ? {
              products: '3.325',
              prices: '10.515',
              reviews: '7.493',
              merchants: '1.250',
              viewAllCatalog: 'Xem toàn bộ danh mục (3.325)',
              viewAllMerchants: 'Tra cứu tất cả gian hàng (1.250)',
            }
          : {
              products: '3,325',
              prices: '10,515',
              reviews: '7,493',
              merchants: '1,250',
              viewAllCatalog: 'View full catalog (3,325)',
              viewAllMerchants: 'Browse all merchants (1,250)',
            };
      for (const formatted of [
        expectedHeroCounters.products,
        expectedHeroCounters.prices,
        expectedHeroCounters.reviews,
        expectedHeroCounters.merchants,
      ]) {
        assert.ok(
          htmlWithoutScripts.includes(`>${formatted}<`),
          `${locale}: hero telemetry strip must format counter with thousands separator (${formatted}) (#4588)`
        );
      }
      assert.ok(
        htmlWithoutScripts.includes(expectedHeroCounters.viewAllCatalog),
        `${locale}: view-all catalog link must format product count with thousands separator (#4588)`
      );
      assert.ok(
        htmlWithoutScripts.includes(expectedHeroCounters.viewAllMerchants),
        `${locale}: view-all merchants link must format merchant count with thousands separator (#4588)`
      );
      for (const raw of [
        '>3325<',
        '>10515<',
        '>7493<',
        '>1250<',
        '(3325)',
        '(1250)',
      ]) {
        assert.equal(
          htmlWithoutScripts.includes(raw),
          false,
          `${locale}: homepage counters must not render raw unformatted integer ${raw} (#4588)`
        );
      }
      assert.ok(
        html.includes('rate-home-photo-cat'),
        `${locale}: featured horizontal photo category cards (#4163)`
      );
      assert.ok(
        html.includes('width="64"') && html.includes('height="64"'),
        `${locale}: explicit 64x64 category card dimensions for zero CLS (#4163)`
      );
      assert.ok(
        html.includes('https://cdn.example.com/lg-oled-c4-studio.webp'),
        `${locale}: category card renders clean DB sampleThumbnail when available (#4163)`
      );
      const catSectionStart = html.indexOf('id="mains"');
      const catSectionEnd = html.indexOf('</section>', catSectionStart);
      assert.ok(
        catSectionStart !== -1 && catSectionEnd > catSectionStart,
        `${locale}: featured categories section #mains must exist`
      );
      const catSectionHtml = html.slice(catSectionStart, catSectionEnd);
      assert.equal(
        catSectionHtml.includes('rate-category-card-desc'),
        false,
        `${locale}: featured category cards must drop repetitive "Loc theo..." descriptions (#4163)`
      );
      assert.equal(
        catSectionHtml.includes('rate-category-card-cta'),
        false,
        `${locale}: featured category cards must drop repetitive "Xem danh muc ->" footer links (#4163)`
      );
      const primaryCategoryGridMatches = html.match(
        /class="[^"]*\brate-category-grid\b/g
      );
      assert.equal(
        primaryCategoryGridMatches?.length ?? 0,
        1,
        `${locale}: .rate-category-grid must remain strictly unique (1 match) in SSR HTML`
      );
      const directoryIdx = html.indexOf(
        'data-testid="home-category-directory"'
      );
      const directoryEndIdx = html.indexOf('</section>', directoryIdx);
      assert.ok(
        directoryIdx !== -1 && directoryEndIdx > directoryIdx,
        `${locale}: bottom grouped home-category-directory section must render (#4163)`
      );
      const directoryHtml = html.slice(directoryIdx, directoryEndIdx);
      assert.ok(
        directoryHtml.includes('rate-home-directory-grid'),
        `${locale}: .rate-home-directory-grid must render inside home-category-directory`
      );
      const directoryH2Match = directoryHtml.match(/<h2[^>]*>([\s\S]*?)<\/h2>/);
      assert.ok(
        directoryH2Match?.[1]?.includes('18'),
        `${locale}: home-category-directory h2 must interpolate active category count (18)`
      );
      assert.ok(
        directoryHtml.includes('href="/washing-machines"') &&
          directoryHtml.includes('href="/restaurants"') &&
          directoryHtml.includes('href="/bank-savings"') &&
          directoryHtml.includes('href="/cosmetics"'),
        `${locale}: grouped directory must surface all active published categories across verticals in SSR HTML (#4163)`
      );
      assert.ok(
        html.includes(
          'data-description="Titanium flagship smartphone with 5x tetraprism telephoto camera."'
        ) && html.includes('data-has-specs="false"'),
        `${locale}: homepage ProductCard must pass short description instead of 3-line hardware specs (#4163)`
      );
      assert.equal(
        html.includes('data-has-specs="true"'),
        false,
        `${locale}: homepage ProductCard must omit 3-line hardware specs (#4163)`
      );
      assert.ok(
        html.includes('rate-merchant-note whitespace-nowrap'),
        `${locale}: non-wrapping merchant follower count note`
      );
      assert.ok(
        html.includes('data-testid="homepage-deal-radar"'),
        `${locale}: deal radar block`
      );
      // DOS/Rate#6961: price-signal badges must name the median base, and
      // markup trap cards must display the market median beside the claimed list price.
      assert.ok(
        !html.includes('so trung bình') && !html.includes('Kê khống +'),
        `${locale}: homepage deal radar must not use average/unanchored markup copy`
      );
      if (locale === 'vi') {
        assert.ok(
          html.includes('so trung vị'),
          'vi: homepage deal radar badges must state "so trung vị"'
        );
        assert.ok(
          html.includes('Giá gốc +34% so trung vị'),
          'vi: homepage markup badge must name the median base'
        );
        assert.ok(
          html.includes('Trung vị: 29.000.000 ₫'),
          'vi: homepage markup card must display its market median base'
        );
      } else {
        assert.ok(
          html.includes('vs median'),
          'en: homepage deal radar badges must state "vs median"'
        );
        assert.ok(
          html.includes('List +34% vs median'),
          'en: homepage markup badge must name the median base'
        );
        assert.ok(
          html.includes('Median: 29,000,000 ₫'),
          'en: homepage markup card must display its market median base'
        );
      }
      assert.ok(
        html.includes('data-testid="homepage-price-spread-leaders"'),
        `${locale}: spread leaders block`
      );
      assert.ok(
        html.includes('data-testid="home-merchant-trust-badge"'),
        `${locale}: merchant trust badge`
      );
      assert.ok(
        html.includes('class="rate-stars'),
        `${locale}: 5-star StarRating`
      );

      for (const href of [
        '/inspect',
        '/merchants',
        '/smartphones',
        '/compare',
        '/leaderboard',
        '/deals',
      ]) {
        assert.ok(
          html.includes(`href="${href}"`),
          `${locale}: must keep link ${href}`
        );
      }

      assert.match(
        html,
        /<a\b[^>]*href="\/compare\?cat=smartphones&amp;slugs=[^"]*"[^>]*rel="nofollow"|<a\b[^>]*rel="nofollow"[^>]*href="\/compare\?cat=smartphones&amp;slugs=[^"]*"/,
        `${locale}: homepage quick-compare link must emit rel="nofollow" (DOS/Rate#7093)`
      );

      for (const cls of extractHtmlAttrValues(html, 'class')) {
        const normalized = normalizeOutOfScopeChildClasses(cls);
        if (normalized !== null) {
          assertNoLegacyBootstrap(normalized, `${locale} home HTML`);
        }
      }

      for (const { openTag, context } of extractSvgContexts(html)) {
        const hiddenBySelf = openTag.includes('aria-hidden="true"');
        const hiddenByParent =
          context.includes('aria-hidden="true"') ||
          context.includes('rate-stars');
        assert.ok(
          hiddenBySelf || hiddenByParent,
          `${locale}: decorative SVG missing aria-hidden: ${openTag}`
        );
      }

      const gzipBytes = zlib.gzipSync(html).length;
      assert.ok(
        gzipBytes <= 25 * 1024,
        `${locale}: home SSR HTML gzip (${gzipBytes} B) exceeded compact 25 KB budget`
      );
    }

    const meta = await generateMetadata({
      params: Promise.resolve({ locale: 'vi' }),
    });
    assert.equal(meta.alternates?.canonical, 'https://rate.vn');
  } finally {
    (
      Module as unknown as {
        _load: (req: string, parent: unknown, isMain: boolean) => unknown;
      }
    )._load = origLoad;
  }

  console.warn('  home page Tailwind CSS v4 migration suite passed');
}

main().catch((err: unknown) => {
  console.error(err);
  process.exit(1);
});
