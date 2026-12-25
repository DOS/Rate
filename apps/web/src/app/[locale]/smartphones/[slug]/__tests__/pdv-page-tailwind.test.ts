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
import enMessages from '../../../../../../locales/en.json';
import viMessages from '../../../../../../locales/vi.json';

/** The localized breadcrumb landmark label of `productDetail` (DOS/Rate#2797). */
function breadcrumbLabel(locale: string): string {
  return { en: enMessages, vi: viMessages }[locale as 'en' | 'vi'].productDetail
    .breadcrumbAriaLabel;
}

const testDir = dirname(fileURLToPath(import.meta.url));
const webSrcDir = join(testDir, '..', '..', '..', '..', '..');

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
  bfcacheId: 'test-pdv-page-tailwind',
};

function messagesForLocale(locale: Locale) {
  return locale === 'vi' ? viMessages : enMessages;
}

const LEGACY_BOOTSTRAP_PATTERNS: readonly [string, RegExp][] = [
  [
    'btn / btn-*',
    /(?:^|[\s"'`])btn(?:-(?:primary|secondary|outline|sm|lg|danger|success|warning|light|dark))?(?=[\s"'`]|$)/,
  ],
  ['progress / progress-bar', /(?:^|[\s"'`])progress(?:-bar)?(?=[\s"'`]|$)/],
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
    'd-flex / d-grid / d-block / d-none / d-inline-flex / d-print-none',
    /\bd-(?:inline-)?(?:flex|grid|none|block)\b|\bd-(?:sm|md|lg)-(?:none|flex|block)\b|\bd-print-none\b/,
  ],
  [
    'flex-column / flex-md-row / flex-grow-1 / flex-shrink-0 / justify-content-* / align-items-*',
    /\b(?:flex-column|flex-md-row|flex-grow-1|flex-shrink-0|justify-content-[\w-]+|align-items-[\w-]+)\b/,
  ],
  [
    'bg-light / bg-white / bg-dark / bg-primary / bg-opacity-*',
    /\bbg-(?:light|white|dark|primary|danger|success|opacity-\d+)\b/,
  ],
  [
    'text-dark / text-muted / text-white* / text-decoration-* / text-primary / text-danger / text-success',
    /\btext-(?:dark|muted|white(?:-50)?|light|uppercase|wrap|break|start|end|nowrap|truncate|md|decoration-(?:none|line-through)|primary|success|danger|warning|info|secondary)\b/,
  ],
  [
    'img-fluid / mw-100 / w-100 / h-100 / rounded-3 / rounded-4 / shadow-sm',
    /\b(?:img-fluid|mw-100|w-100|h-100|rounded-[34]|shadow-sm)\b/,
  ],
  [
    'Bootstrap spacing / heading / font utilities',
    /(?:^|[\s"'`])(?:fw-(?:bold|semibold|medium|normal)|fs-[1-6]|display-[1-6]|h[1-6]|small|ms-(?:lg-)?auto|ms-[0-5]|ps-[0-5]|me-[12]|pe-[12]|p-md-[1-5]|m-0|gap-(?:sm|md)-[1-5]|border-0|border-top)(?=[\s"'`]|$)/,
  ],
];

const SOURCE_ONLY_LEGACY_PATTERNS: readonly [string, RegExp][] = [
  ...LEGACY_BOOTSTRAP_PATTERNS,
  ['visually-hidden', /\bvisually-hidden\b/],
  [
    'Bootstrap shorthand spacing',
    /(?:^|[\s"'`])(?:py-[1-5]|px-[1-5]|pt-[1-5]|pb-[1-5]|p-[1-5]|mb-[0-5]|mt-[1-5]|gap-[1-5])(?=[\s"'`]|$)/,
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
  for (const m of source.matchAll(/className:\s*'([^']+)'/g)) {
    classes.push(m[1]!);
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

function assertNoLegacyBootstrap(
  cls: string,
  contextLabel: string,
  patterns: readonly [string, RegExp][] = LEGACY_BOOTSTRAP_PATTERNS
) {
  for (const [patternLabel, re] of patterns) {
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

function findOpeningTagSlice(
  html: string,
  tagName: string,
  mustContain?: string
): string | null {
  const lower = html.toLowerCase();
  const prefix = `<${tagName.toLowerCase()}`;
  let pos = 0;
  while (pos < lower.length) {
    const idx = lower.indexOf(prefix, pos);
    if (idx === -1) return null;
    const nextChar = lower[idx + prefix.length];
    if (nextChar === '>' || nextChar === ' ') {
      const end = html.indexOf('>', idx);
      if (end === -1) return null;
      const slice = html.slice(idx, end + 1);
      if (!mustContain || slice.includes(mustContain)) {
        return slice;
      }
    }
    pos = idx + prefix.length;
  }
  return null;
}

function makeMainProduct(options?: {
  hasExpertScore?: boolean;
  hasCriteria?: boolean;
  hasUserScore?: boolean;
}) {
  const hasExpertScore = options?.hasExpertScore ?? true;
  const hasCriteria = options?.hasCriteria ?? true;
  const hasUserScore = options?.hasUserScore ?? true;
  return {
    id: 'prod-iphone-16-pm',
    slug: 'iphone-16-pro-max-256gb',
    item_slug: 'iphone-16-pro-max',
    model_key: 'phone-a',
    entity_type: 'product',
    name: 'iPhone 16 Pro Max 256GB',
    brand: 'Apple',
    category_id: 'cat-smartphones',
    thumbnail: '/img/devices/apple-iphone-16-pro-max-256gb.jpg',
    images: ['/img/devices/apple-iphone-16-pro-max-256gb.jpg'],
    colors: ['Desert Titanium', 'Natural Titanium'],
    variant_name: '256GB',
    ram_gb: 8,
    storage_gb: 256,
    screen_size_inch: 6.9,
    battery_mah: 4685,
    has_5g: true,
    min_price: 28_990_000,
    max_price: 34_990_000,
    merchant_count: 8,
    avg_user_rating: hasUserScore ? 4.8 : null,
    rating_score: hasUserScore ? 4.8 : null,
    average_rating: hasUserScore ? 4.8 : null,
    total_reviews: hasUserScore ? 44 : 0,
    authentic_review_count: hasUserScore ? 42 : 0,
    ignored_review_count: hasUserScore ? 2 : 0,
    expert_rating: hasExpertScore ? 4.2 : null,
    expert_review_summary: hasExpertScore
      ? 'Strong flagship OLED display and battery endurance.'
      : null,
    expert_criteria_scores: hasCriteria
      ? {
          performance: 4.9,
          display: 4.8,
          camera: 4.7,
          battery: 4.6,
          value: 4.1,
        }
      : {},
    key_specs: { chip: 'Apple A18 Pro', screen: '6.9 inch OLED' },
    specifications: {
      display: { refresh_rate_hz: 120 },
      battery: { fast_charging_w: 45 },
      connectivity: { nfc: true },
    },
    metadata: {},
  };
}

function makePeerProducts() {
  return [
    {
      id: 'prod-s25-ultra',
      slug: 'samsung-galaxy-s25-ultra-256gb',
      item_slug: 'samsung-galaxy-s25-ultra',
      model_key: 'phone-b',
      entity_type: 'product',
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
      merchant_count: 6,
      avg_user_rating: 4.7,
      rating_score: 4.7,
      average_rating: 4.7,
      total_reviews: 31,
      authentic_review_count: 29,
      expert_rating: 4.5,
      key_specs: { chip: 'Snapdragon 8 Elite', screen: '6.9 inch AMOLED' },
      specifications: {},
      metadata: {},
    },
    {
      id: 'prod-xiaomi-15-ultra',
      slug: 'xiaomi-15-ultra-512gb',
      item_slug: 'xiaomi-15-ultra',
      model_key: 'phone-c',
      entity_type: 'product',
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
      merchant_count: 4,
      avg_user_rating: 4.6,
      rating_score: 4.6,
      average_rating: 4.6,
      total_reviews: 18,
      authentic_review_count: 16,
      expert_rating: 4.3,
      key_specs: { chip: 'Snapdragon 8 Elite', screen: '6.73 inch AMOLED' },
      specifications: {},
      metadata: {},
    },
  ];
}

function makeOffers() {
  return [
    {
      id: 'offer-1',
      product_id: 'prod-iphone-16-pm',
      merchant_id: '11111111-1111-4111-8111-111111111111',
      merchant_name: 'Apple Flagship Store',
      platform: 'shopee',
      price_current: 28_990_000,
      price_original: 34_990_000,
      currency: 'VND',
      availability: 'in_stock',
      url: 'https://example.com/offer-1',
    },
    {
      id: 'offer-2',
      product_id: 'prod-iphone-16-pm',
      merchant_id: '22222222-2222-4222-8222-222222222222',
      merchant_name: 'CellphoneS',
      platform: 'lazada',
      price_current: 31_990_000,
      price_original: 34_990_000,
      currency: 'VND',
      availability: 'in_stock',
      url: 'https://example.com/offer-2',
    },
  ];
}

async function main() {
  console.warn(
    '🧪 Product Detail View (smartphones/[slug]/page.tsx) Tailwind CSS v4 migration suite (DOS/Rate#2354)'
  );

  // 1. Source registration in tailwind.css, zero em/en-dashes, zero legacy Bootstrap classes.
  const tailwindCss = readFileSync(
    join(webSrcDir, 'app/style/tailwind.css'),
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

  const pageSource = readFileSync(
    join(webSrcDir, 'app/[locale]/smartphones/[slug]/page.tsx'),
    'utf8'
  );
  assert.equal(
    /[\u2013\u2014]/.test(pageSource),
    false,
    'smartphones/[slug]/page.tsx must contain zero em-dashes or en-dashes'
  );
  assert.equal(
    pageSource.includes('text-fg-muted!'),
    false,
    'smartphones/[slug]/page.tsx must not use low-contrast text-fg-muted!'
  );

  for (const cls of extractSourceClassStrings(pageSource)) {
    assertNoLegacyBootstrap(
      cls,
      'page.tsx source className',
      SOURCE_ONLY_LEGACY_PATTERNS
    );
  }

  // 2. Render ProductDetailView across vi/en/cs with mocked server modules.
  let activeLocale: Locale = 'vi';
  let activeCategorySlug = 'smartphones';
  let activeProduct = makeMainProduct();
  let activeOffers = makeOffers();
  let activeReviews: Array<Record<string, unknown>> = [
    {
      id: 'rev-1',
      include_in_rating: true,
      helpfulness_weight: 1.0,
      rating_star: 5,
      criteria_ratings: {
        performance: 5,
        display: 5,
        camera: 5,
        battery: 4,
        value: 4,
      },
    },
  ];
  let activeSiblings: Array<Record<string, unknown>> = [
    {
      ...makeMainProduct(),
      id: 'prod-iphone-16-pm-512',
      slug: 'iphone-16-pro-max-512gb',
      variant_name: '512GB',
      storage_gb: 512,
      min_price: 35_990_000,
    },
  ];

  const mod = Module as unknown as {
    _load: (req: string, parent: unknown, isMain: boolean) => unknown;
  };
  const origLoad = mod._load;

  mod._load = function patchedLoad(
    req: string,
    parent: unknown,
    isMain: boolean
  ) {
    if (req === 'next/navigation') {
      return {
        notFound: () => {
          throw new Error('NEXT_NOT_FOUND');
        },
        permanentRedirect: (to: string) => {
          throw new Error(`NEXT_REDIRECT:${to}`);
        },
        usePathname: () => '/smartphones/iphone-16-pro-max-256gb',
        useRouter: () => mockRouter,
      };
    }
    if (req === 'next/dynamic') {
      return () => () => null;
    }
    if (req === 'next-intl/server') {
      return {
        setRequestLocale: () => {},
        getLocale: async () => activeLocale,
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
          prefetch: _prefetch,
          children,
          ...rest
        }: {
          href: string;
          prefetch?: unknown;
          children?: React.ReactNode;
          [key: string]: unknown;
        }) => React.createElement('a', { href, ...rest }, children),
        usePathname: () => '/smartphones/iphone-16-pro-max-256gb',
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
      req === '../../components/page-shell'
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
      req === '@/components/providers/ClientMessages' ||
      req === '@/components/product/ProductDetailClientMessages'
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
    if (req === '@/components/reviews/JReviewsSection') {
      return {
        __esModule: true,
        default: () =>
          React.createElement('section', { id: 'jreviews-section' }),
      };
    }
    if (req === '@/components/reviews/LazyJReviewsSection') {
      const StubLazyJReviewsSection = (props: {
        ssrFallback?: React.ReactNode;
      }) =>
        props.ssrFallback ??
        React.createElement('section', { id: 'jreviews-section' });
      return {
        __esModule: true,
        default: StubLazyJReviewsSection,
        LazyJReviewsSection: StubLazyJReviewsSection,
      };
    }
    if (req === '@/components/reviews/JReviewsSsrFacade') {
      return {
        __esModule: true,
        default: () =>
          React.createElement('section', { id: 'jreviews-section' }),
      };
    }
    if (req === '@/components/reviews/SocialSignalsCard') {
      return {
        __esModule: true,
        default: () =>
          React.createElement('section', {
            'data-testid': 'social-signals-card',
          }),
      };
    }
    if (req === '@/components/price-history/PriceHistorySection') {
      return {
        __esModule: true,
        default: () =>
          React.createElement('section', { id: 'price-history-section' }),
      };
    }
    if (req === '@/components/leaderboard/ProductOffersExplorer') {
      return {
        __esModule: true,
        default: () =>
          React.createElement('div', { 'data-testid': 'offers-explorer' }),
      };
    }
    if (req === '@/components/leaderboard/ProductValueCalculator') {
      return {
        __esModule: true,
        default: () =>
          React.createElement('div', { 'data-testid': 'value-calculator' }),
      };
    }
    if (req === '@/components/product/LazyProductExportActions') {
      return {
        __esModule: true,
        LazyProductSpecsExportToolbar: () =>
          React.createElement('div', { 'data-testid': 'specs-export' }),
        LazyProductShareAuditButton: () =>
          React.createElement('button', { type: 'button' }, 'Share'),
      };
    }
    if (req === '@/components/leaderboard/ProductSpecsExportToolbar') {
      return {
        __esModule: true,
        default: () =>
          React.createElement('div', { 'data-testid': 'specs-export' }),
      };
    }
    if (req === '@/components/leaderboard/ProductShareAuditButton') {
      return {
        __esModule: true,
        default: () =>
          React.createElement('button', { type: 'button' }, 'Share'),
      };
    }
    if (req === '@/components/leaderboard/ProductLeaderboardBadges') {
      return {
        __esModule: true,
        default: () =>
          React.createElement('div', { 'data-testid': 'leaderboard-badges' }),
      };
    }
    if (req === '@/components/watchlist/PriceWatchButton') {
      return {
        __esModule: true,
        default: ({
          className,
          variant,
        }: {
          className?: string;
          variant?: string;
        }) =>
          React.createElement(
            'button',
            {
              type: 'button',
              className,
              'data-testid': 'mock-price-watch-btn',
              'data-variant': variant ?? 'outline-primary',
            },
            'Watch'
          ),
      };
    }
    if (req === '@/components/compare/CompareQuickToggle') {
      return {
        __esModule: true,
        default: ({
          className,
          includeWatchlist = true,
          item,
        }: {
          className?: string;
          includeWatchlist?: boolean;
          item?: {
            slug?: string;
            min_price?: number;
            currency?: string;
            categoryPath?: string;
          };
        }) =>
          React.createElement(
            'div',
            {
              className,
              'data-testid': 'compare-quick-toggle',
              'data-include-watchlist': String(Boolean(includeWatchlist)),
              'data-item-slug': item?.slug ?? '',
              'data-item-min-price': String(item?.min_price ?? 0),
              'data-item-currency': item?.currency ?? '',
              'data-item-category-path': item?.categoryPath ?? '',
            },
            includeWatchlist
              ? React.createElement(
                  'button',
                  {
                    type: 'button',
                    'data-testid': 'hero-watchlist-toggle',
                  },
                  'Watch'
                )
              : null,
            React.createElement('button', { type: 'button' }, 'Compare')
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
    if (req === '@/lib/rate-api') {
      const real = origLoad.call(this, req, parent, isMain) as Record<
        string,
        unknown
      >;
      return {
        ...real,
        fetchProductSocialSummaryResult: async () => ({
          summary: null,
          degraded: false,
        }),
        getPlacePhotosSummaryResult: async () => ({
          summary: real.EMPTY_PLACE_PHOTOS_SUMMARY,
          degraded: false,
        }),
      };
    }
    if (req === '@/server/rate/item-route') {
      return {
        getCachedCategorySlugById: async () =>
          new Map([
            ['cat-smartphones', 'smartphones'],
            ['cat-tablets', 'tablets'],
            ['cat-cafes', 'cafes'],
            ['cat-chains', 'chains'],
            ['cat-credit-cards', 'credit-cards'],
            ['cat-bank-savings', 'bank-savings'],
          ]),
        resolveItemRoute: async () => null,
      };
    }
    if (req === '@/server/rate/item-page') {
      return {
        itemSizePanelBytes: () => 0,
        loadItemPageContext: async () => null,
        pickRenderedSize: () => null,
      };
    }
    if (req === '@/server/rate') {
      return {
        getCachedChainBranches: async () => ({ total: 0, branches: [] }),
        getCachedMasterProductBySlug: async () => activeProduct,
        getCachedMasterProductExpertCitations: async () => [],
        getCachedItemRelations: async () => ({
          forward: [],
          reverse: [],
          reverse_stats: [],
        }),
        getCachedPublishedMasterProductCategory: async () => ({
          category: activeCategorySlug,
        }),
        getCachedMasterProductOffers: async () => activeOffers,
        getCachedMasterProductPoints: async () => ({
          rows: [],
          reviewCount: 0,
        }),
        getCachedMasterProductPriceHistory: async () => ({
          points: [],
          byOffer: {},
          lowestEverPrice: 28_490_000,
          lowestEverDate: '2026-10-01',
          lowestEverMerchant: 'Apple Flagship Store',
          highestEverPrice: 34_990_000,
          currentMinPrice: 28_990_000,
          fakeDiscountCount: 0,
          genuineDealCount: 1,
        }),
        getCachedMasterPlaceDetail: async () => null,
        getCachedPlaceBranchSiblings: async () => [],
        getCachedMasterProductReviewsPage: async () => ({
          reviews: activeReviews,
          nextCursor: null,
          totalCount: activeReviews.length,
        }),
        getCachedMasterProductReviewStarCounts: async () => ({
          1: 0,
          2: 0,
          3: 0,
          4: 5,
          5: 37,
        }),
        getCachedMasterProductReviewSummary: async () => null,
        getCachedMasterProductSiblings: async () => activeSiblings,
        getCachedMasterProducts: async () => [
          activeProduct,
          ...makePeerProducts(),
        ],
        getCachedPopulatedCategorySlugs: async () => [
          'smartphones',
          'tablets',
          'cafes',
          'chains',
          'credit-cards',
          'bank-savings',
        ],
        groupCatalogRowsByItemWithStatus: async (rows: unknown[]) => ({
          rows,
          itemModelActive: false,
          degraded: false,
        }),
        computeProductRadarSignal: () => ({
          verdict: 'genuine_deal',
          spreadPct: 10,
          savingsVsMedianPct: 8,
          bestMerchantName: 'Apple Flagship Store',
          bestPrice: 28_990_000,
          medianPrice: 31_490_000,
          offerCount: 2,
          fakeDiscountCount: 0,
          genuineDeal: {
            marketOfferCount: 2,
            savingsVsMedianVnd: 2_500_000,
            savingsVsMedianPct: 8,
            merchantName: 'Apple Flagship Store',
            platform: 'shopee',
          },
        }),
      };
    }
    return origLoad.call(this, req, parent, isMain);
  };

  try {
    const { ProductDetailView } = await import('../page');

    const renderPdv = async (
      locale: Locale,
      overrides?: {
        slug?: string;
        categoryBasePath?: string;
        categoryLabel?: string;
      }
    ) => {
      activeLocale = locale;
      const categoryBasePath = overrides?.categoryBasePath ?? '/smartphones';
      activeCategorySlug = categoryBasePath.replace(/^\/+/, '');
      const el = await ProductDetailView({
        params: Promise.resolve({
          locale,
          slug: overrides?.slug ?? activeProduct.slug,
        }),
        categoryBasePath,
        categoryLabel: overrides?.categoryLabel ?? 'Smartphones',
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
      activeProduct = makeMainProduct({
        hasExpertScore: true,
        hasCriteria: true,
      });
      activeOffers = makeOffers();
      activeReviews = [
        {
          id: 'rev-1',
          include_in_rating: true,
          helpfulness_weight: 1.0,
          rating_star: 5,
          criteria_ratings: {
            performance: 5,
            display: 5,
            camera: 5,
            battery: 4,
            value: 4,
          },
        },
      ];
      activeSiblings = [
        {
          ...makeMainProduct(),
          id: 'prod-iphone-16-pm-512',
          slug: 'iphone-16-pro-max-512gb',
          variant_name: '512GB',
          storage_gb: 512,
          min_price: 35_990_000,
        },
      ];

      const richHtml = await renderPdv(locale);

      for (const hook of [
        'id="main-content"',
        `aria-label="${breadcrumbLabel(locale)}"`,
        'aria-current="page"',
        'data-slot="card"',
        'data-slot="button"',
        'data-slot="badge"',
        'data-slot="link"',
        'data-testid="pdv-variant-strip"',
        'data-testid="pdv-hero-score"',
        'data-testid="pdv-jump-nav"',
        'data-testid="pdv-user-score"',
        'data-testid="pdv-expert-score"',
        'data-testid="pdv-bayesian-confidence"',
        'data-testid="pdv-radar-signal"',
        'data-testid="pdv-sidebar"',
        'data-testid="pdv-sidebar-score"',
        'data-testid="pdv-sidebar-contact"',
        'data-testid="pdv-sidebar-sellers"',
        'data-testid="pdv-sidebar-related"',
        'id="specs-section"',
        'data-testid="specs-gsm-table"',
        'id="pdv-price-history"',
        'id="offers-table"',
        'data-lazy-section="offers-explorer"',
        'data-testid="same-category-value-alternatives"',
        'data-intent-link="true"',
      ]) {
        assert.ok(
          richHtml.includes(hook),
          `${locale}: rendered PDV SSR HTML must include ${hook}`
        );
      }

      // Right sidebar scrolls naturally with the page (DOS/Rate#3837):
      // never apply sticky positioning or nested scrollbars that clip tall cards.
      const sidebarTag = findOpeningTagSlice(
        richHtml,
        'aside',
        'data-testid="pdv-sidebar"'
      );
      assert.ok(sidebarTag, `${locale}: pdv-sidebar aside must render`);
      const sidebarClassMatch = /\bclass="([^"]*)"/.exec(sidebarTag);
      assert.ok(
        sidebarClassMatch,
        `${locale}: pdv-sidebar aside must declare class attribute`
      );
      const sidebarClass = sidebarClassMatch[1]!;
      assert.doesNotMatch(
        sidebarClass,
        /(?:^|\s)(?:[a-z0-9_-]+:)*sticky(?=\s|$)/,
        `${locale}: pdv-sidebar must not apply sticky positioning`
      );
      assert.doesNotMatch(
        sidebarClass,
        /(?:^|\s)(?:[a-z0-9_-]+:)*overflow-y-(?:auto|scroll)(?=\s|$)/,
        `${locale}: pdv-sidebar must not create nested vertical scrollbars`
      );
      assert.match(
        sidebarClass,
        /(?:^|\s)self-start(?=\s|$)/,
        `${locale}: pdv-sidebar must keep self-start alignment inside the two-column grid`
      );

      // Breadcrumb links keep >= 44px touch target height on mobile, >= 24px on tablet, and lg:min-h-0 on desktop.
      const crumbLinkTag = findOpeningTagSlice(richHtml, 'a', 'min-h-[44px]');
      assert.ok(
        crumbLinkTag?.includes('data-slot="link"') &&
          crumbLinkTag.includes('sm:min-h-[24px]') &&
          crumbLinkTag.includes('lg:min-h-0'),
        `${locale}: breadcrumb link must carry min-h-[44px], sm:min-h-[24px], lg:min-h-0, and data-slot="link"`
      );

      // JSON-LD: BreadcrumbList + Product.
      const jsonLdBlocks = extractJsonLdObjects(richHtml);
      assert.equal(jsonLdBlocks.length, 1);
      const graph =
        (jsonLdBlocks[0]!['@graph'] as Record<string, unknown>[]) ?? [];
      const breadcrumbNode = graph.find((n) => n['@type'] === 'BreadcrumbList');
      const productNode = graph.find((n) => n['@type'] === 'Product');
      assert.ok(
        breadcrumbNode,
        `${locale}: JSON-LD must include BreadcrumbList`
      );
      assert.ok(productNode, `${locale}: JSON-LD must include Product`);
      const crumbElements = breadcrumbNode.itemListElement as Array<{
        item: string;
      }>;
      assert.deepEqual(
        crumbElements.map((c) => c.item),
        [
          'https://rate.vn',
          'https://rate.vn/smartphones',
          'https://rate.vn/smartphones/iphone-16-pro-max-256gb',
        ]
      );

      // Heading hierarchy and ! overrides against unlayered style.scss.
      assertValidHeadingHierarchy(
        extractHeadingLevels(richHtml),
        `${locale} rich PDV`
      );
      const h1Tag = findOpeningTagSlice(richHtml, 'h1');
      assert.ok(
        h1Tag?.includes('mt-[0px]!'),
        `${locale}: h1 must carry mt-[0px]!`
      );
      const h2Tag = findOpeningTagSlice(richHtml, 'h2');
      assert.ok(
        h2Tag?.includes('m-[0px]!'),
        `${locale}: h2 must carry m-[0px]!`
      );
      const h3Tag = findOpeningTagSlice(richHtml, 'h3');
      assert.ok(
        h3Tag?.includes('mt-[0px]!'),
        `${locale}: h3 must carry mt-[0px]!`
      );
      const h4Tag = findOpeningTagSlice(richHtml, 'h4');
      assert.ok(
        h4Tag?.includes('mt-[0px]!'),
        `${locale}: h4 must carry mt-[0px]!`
      );
      const olTag = findOpeningTagSlice(richHtml, 'ol');
      assert.ok(
        olTag?.includes('list-none!'),
        `${locale}: breadcrumb ol must carry list-none!`
      );

      // 5-star rule: expert score (4.2/5) must never print as 8.4 or /10.
      const expectedExpertRatingAttr = 'data-rating="4.2"';
      const expertStarTag = findOpeningTagSlice(
        richHtml,
        'span',
        'data-testid="pdv-expert-score"'
      );
      assert.ok(
        expertStarTag?.includes(expectedExpertRatingAttr),
        `${locale}: pdv-expert-score must render 5-star ${expectedExpertRatingAttr}`
      );
      const visibleHtml = stripTagContent(
        stripTagContent(richHtml, 'script'),
        'svg'
      );
      assert.equal(
        /\d\s*\/\s*10(?![0-9])/.test(visibleHtml),
        false,
        `${locale}: PDV must never render /10 scores`
      );
      assert.equal(
        /(?:^|[^\d.,])8[.,]4(?:[^\d.,]|$)/.test(visibleHtml),
        false,
        `${locale}: PDV must never render unscaled 10-point expert score 8.4`
      );

      // Hero utility row Watchlist toggle (DOS/Rate#3806): retail products pass
      // includeWatchlist={true}, flex-wrap layout, slug, min_price, and currency.
      const heroCompareTag = findOpeningTagSlice(
        richHtml,
        'div',
        'data-testid="compare-quick-toggle"'
      );
      assert.ok(
        heroCompareTag?.includes('data-include-watchlist="true"'),
        `${locale}: retail product hero CompareQuickToggle must pass includeWatchlist={true}`
      );
      assert.ok(
        heroCompareTag?.includes('flex-wrap'),
        `${locale}: retail product hero CompareQuickToggle must include flex-wrap to avoid overflow`
      );
      assert.ok(
        heroCompareTag?.includes('data-item-slug="iphone-16-pro-max-256gb"'),
        `${locale}: retail product hero CompareQuickToggle must forward product slug`
      );
      assert.ok(
        heroCompareTag?.includes('data-item-min-price="28990000"'),
        `${locale}: retail product hero CompareQuickToggle must forward current min price`
      );
      assert.ok(
        heroCompareTag?.includes('data-item-currency="VND"'),
        `${locale}: retail product hero CompareQuickToggle must forward effective currency`
      );
      assert.ok(
        richHtml.includes('data-testid="hero-watchlist-toggle"'),
        `${locale}: retail product hero must render the Watchlist toggle`
      );

      // DOS/Rate#4857: sidebar scorebox keeps at most 1 InfoTip, zero Badge pills,
      // and equal full-width neutral outline PriceWatchButton matching Write Review CTA.
      const richScoreStart = richHtml.indexOf(
        'data-testid="pdv-sidebar-score"'
      );
      const richScoreEnd = richHtml.indexOf(
        'data-testid="pdv-sidebar-contact"',
        richScoreStart
      );
      assert.ok(
        richScoreStart > -1 && richScoreEnd > richScoreStart,
        `${locale}: rich PDV must render pdv-sidebar-score before pdv-sidebar-contact`
      );
      const richScoreSlice = richHtml.slice(richScoreStart, richScoreEnd);
      assert.equal(
        (richScoreSlice.match(/data-infotip-popover="true"/g) ?? []).length,
        1,
        `${locale}: pdv-sidebar-score must render strictly 1 InfoTip`
      );
      assert.equal(
        richScoreSlice.includes('data-testid="pdv-bayesian-info"'),
        true,
        `${locale}: pdv-sidebar-score must retain pdv-bayesian-info InfoTip`
      );
      assert.equal(
        richScoreSlice.includes('data-slot="badge"'),
        false,
        `${locale}: pdv-sidebar-score must not render noisy Badge pills`
      );
      const mockPriceWatchTag = findOpeningTagSlice(
        richScoreSlice,
        'button',
        'data-testid="mock-price-watch-btn"'
      );
      assert.ok(
        mockPriceWatchTag?.includes('data-variant="outline"') &&
          mockPriceWatchTag.includes('class="w-full"'),
        `${locale}: sidebar PriceWatchButton must pass neutral variant="outline" and className="w-full"`
      );

      // Zero legacy Bootstrap classes in rendered HTML.
      for (const cls of extractHtmlClasses(richHtml)) {
        assertNoLegacyBootstrap(cls, `${locale} rendered PDV class`);
      }

      // Compact branch: no criteria scores + empty offers + single variant chip.
      activeProduct = makeMainProduct({
        hasExpertScore: true,
        hasCriteria: false,
      });
      activeOffers = [];
      activeReviews = [];
      activeSiblings = [];
      const compactHtml = await renderPdv(locale);
      assert.ok(
        compactHtml.includes('data-testid="pdv-sidebar-score"'),
        `${locale}: compact PDV must render pdv-sidebar-score`
      );
      assert.ok(
        compactHtml.includes('data-testid="pdv-single-variant-chip"'),
        `${locale}: compact PDV must render pdv-single-variant-chip`
      );
      for (const cls of extractHtmlClasses(compactHtml)) {
        assertNoLegacyBootstrap(cls, `${locale} compact PDV class`);
      }

      // DOS/Rate#4832: when both user and expert scores are missing, pdv-sidebar-score
      // must still render BOTH User and Expert rows with muted role icons and 5 grey empty stars.
      activeProduct = makeMainProduct({
        hasUserScore: false,
        hasExpertScore: false,
        hasCriteria: false,
      });
      activeOffers = [];
      activeReviews = [];
      activeSiblings = [];
      const unratedSidebarHtml = await renderPdv(locale);
      const sidebarScoreStart = unratedSidebarHtml.indexOf(
        'data-testid="pdv-sidebar-score"'
      );
      const sidebarScoreEnd = unratedSidebarHtml.indexOf(
        'data-testid="pdv-bayesian-confidence"',
        sidebarScoreStart
      );
      assert.ok(
        sidebarScoreStart > -1 && sidebarScoreEnd > sidebarScoreStart,
        `${locale}: unrated PDV must render pdv-sidebar-score grid`
      );
      const sidebarScoreSlice = unratedSidebarHtml.slice(
        sidebarScoreStart,
        sidebarScoreEnd
      );
      assert.ok(
        sidebarScoreSlice.includes('data-testid="pdv-user-score"') &&
          sidebarScoreSlice.includes('data-testid="pdv-expert-score"'),
        `${locale}: unrated PDV sidebar must always render both pdv-user-score and pdv-expert-score`
      );
      assert.ok(
        sidebarScoreSlice.includes('rate-pdv-role-ico is-user is-muted') &&
          sidebarScoreSlice.includes('rate-pdv-role-ico is-expert is-muted'),
        `${locale}: unrated PDV sidebar must render muted user and expert role icons`
      );
      assert.ok(
        sidebarScoreSlice.includes('rate-pdv-score-role is-user is-muted') &&
          sidebarScoreSlice.includes(
            'rate-pdv-score-role rate-pdv-score-label is-expert is-muted'
          ),
        `${locale}: unrated PDV sidebar must render muted user and expert role labels`
      );
      assert.equal(
        (sidebarScoreSlice.match(/class="rate-stars-track"/g) ?? []).length,
        2,
        `${locale}: unrated PDV sidebar must render 5-star empty tracks for both User and Expert rows`
      );
      assert.equal(
        sidebarScoreSlice.includes('rate-stars-fill'),
        false,
        `${locale}: unrated PDV sidebar must render zero filled stars`
      );
      const expectedEmptyText = messagesForLocale(locale).starRating.empty;
      const expectedUserEmptyAria = `${messagesForLocale(locale).productDetail.sidebarUserRoleLabel}: ${expectedEmptyText}`;
      const expectedExpertEmptyAria = `${messagesForLocale(locale).productDetail.sidebarExpertRoleLabel}: ${expectedEmptyText}`;
      assert.ok(
        sidebarScoreSlice.includes(`aria-label="${expectedUserEmptyAria}"`) &&
          sidebarScoreSlice.includes(`title="${expectedUserEmptyAria}"`) &&
          sidebarScoreSlice.includes(
            `aria-label="${expectedExpertEmptyAria}"`
          ) &&
          sidebarScoreSlice.includes(`title="${expectedExpertEmptyAria}"`),
        `${locale}: unrated PDV sidebar empty rows must expose localized aria-label and title`
      );
      const sidebarScoreVisibleText = stripTagContent(
        sidebarScoreSlice,
        'svg'
      ).replace(/<[^>]+>/g, '');
      assert.equal(
        sidebarScoreVisibleText.includes(expectedEmptyText),
        false,
        `${locale}: unrated PDV sidebar must not render plain text "${expectedEmptyText}" inside star rows`
      );

      if (locale === 'vi') {
        activeProduct = makeMainProduct({
          hasExpertScore: true,
          hasCriteria: true,
        });
        activeOffers = makeOffers();
        const viRichHtml = await renderPdv('vi');
        const rawBytes = Buffer.byteLength(viRichHtml);
        const gzBytes = zlib.gzipSync(viRichHtml).length;
        assert.ok(
          gzBytes <= 10_000,
          `ProductDetailView isolated SSR HTML (${gzBytes} B gzip, ${rawBytes} B raw) must stay compact under the 58 KB route budget`
        );
        console.warn(
          `  SSR HTML metrics -> ProductDetailView (vi): raw=${rawBytes} B, gzip=${gzBytes} B`
        );
      }
    }

    // 3. Non-retail entity gating for hero Watchlist toggle (DOS/Rate#3806).
    const nonRetailCases: Array<{
      label: string;
      entity_type: string;
      category_id: string;
      categoryBasePath: string;
      categoryLabel: string;
      slug: string;
      name: string;
    }> = [
      {
        label: 'place entity (cafes)',
        entity_type: 'place',
        category_id: 'cat-cafes',
        categoryBasePath: '/cafes',
        categoryLabel: 'Cafes',
        slug: 'the-workshop-coffee-q1',
        name: 'The Workshop Coffee',
      },
      {
        label: 'place category fallback without explicit entity_type',
        entity_type: 'product',
        category_id: 'cat-cafes',
        categoryBasePath: '/cafes',
        categoryLabel: 'Cafes',
        slug: 'okio-caffe-q1',
        name: 'Okio Caffe',
      },
      {
        label: 'organization entity (chains)',
        entity_type: 'organization',
        category_id: 'cat-chains',
        categoryBasePath: '/chains',
        categoryLabel: 'Chains',
        slug: 'highlands-coffee-chain',
        name: 'Highlands Coffee',
      },
      {
        label: 'service entity (credit-cards)',
        entity_type: 'service',
        category_id: 'cat-credit-cards',
        categoryBasePath: '/credit-cards',
        categoryLabel: 'Credit Cards',
        slug: 'vib-cash-back-card',
        name: 'VIB Cash Back',
      },
      {
        label: 'service category (bank-savings)',
        entity_type: 'service',
        category_id: 'cat-bank-savings',
        categoryBasePath: '/bank-savings',
        categoryLabel: 'Bank Savings',
        slug: 'vietcombank-savings-12m',
        name: 'Vietcombank Savings 12M',
      },
    ];

    for (const tc of nonRetailCases) {
      activeProduct = {
        ...makeMainProduct({ hasExpertScore: false, hasCriteria: false }),
        id: `ent-${tc.slug}`,
        slug: tc.slug,
        item_slug: tc.slug,
        entity_type: tc.entity_type,
        category_id: tc.category_id,
        name: tc.name,
        min_price: 0,
        max_price: 0,
        merchant_count: 0,
      };
      activeOffers = [];
      activeReviews = [];
      activeSiblings = [];
      const nonRetailHtml = await renderPdv('vi', {
        slug: tc.slug,
        categoryBasePath: tc.categoryBasePath,
        categoryLabel: tc.categoryLabel,
      });
      const compareTag = findOpeningTagSlice(
        nonRetailHtml,
        'div',
        'data-testid="compare-quick-toggle"'
      );
      assert.ok(
        compareTag?.includes('data-include-watchlist="false"'),
        `${tc.label}: hero CompareQuickToggle must pass includeWatchlist={false}`
      );
      assert.equal(
        nonRetailHtml.includes('data-testid="hero-watchlist-toggle"'),
        false,
        `${tc.label}: hero must omit Watchlist toggle`
      );
    }

    // Retail non-smartphone category (tablets) still enables hero Watchlist toggle.
    activeProduct = {
      ...makeMainProduct({ hasExpertScore: true, hasCriteria: false }),
      id: 'prod-ipad-air-m3',
      slug: 'apple-ipad-air-m3-128gb',
      item_slug: 'apple-ipad-air-m3',
      entity_type: 'product',
      category_id: 'cat-tablets',
      name: 'Apple iPad Air M3 128GB',
    };
    activeOffers = makeOffers();
    activeReviews = [];
    activeSiblings = [];
    const tabletHtml = await renderPdv('en', {
      slug: 'apple-ipad-air-m3-128gb',
      categoryBasePath: '/tablets',
      categoryLabel: 'Tablets',
    });
    const tabletCompareTag = findOpeningTagSlice(
      tabletHtml,
      'div',
      'data-testid="compare-quick-toggle"'
    );
    assert.ok(
      tabletCompareTag?.includes('data-include-watchlist="true"'),
      'tablets retail product must pass includeWatchlist={true} to hero CompareQuickToggle'
    );
    assert.ok(
      tabletHtml.includes('data-testid="hero-watchlist-toggle"'),
      'tablets retail product must render hero Watchlist toggle'
    );
  } finally {
    mod._load = origLoad;
  }

  // 4. Real CompareQuickToggle + WatchlistQuickToggle + PriceWatchButton SSR check:
  // verify zero duplicate DOM ids, proper aria-pressed / WCAG 2.5.3 aria-label,
  // and zero legacy Bootstrap classes when both hero toggle and PriceWatchButton coexist.
  const { default: RealCompareQuickToggle } =
    await import('@/components/compare/CompareQuickToggle');
  const { default: RealPriceWatchButton } =
    await import('@/components/watchlist/PriceWatchButton');

  for (const locale of LOCALES) {
    const combinedHtml = renderToStaticMarkup(
      React.createElement(
        IntlProvider,
        {
          locale,
          messages: messagesForLocale(locale) as unknown as Record<
            string,
            unknown
          >,
          timeZone: 'Asia/Ho_Chi_Minh',
        },
        React.createElement(
          'div',
          null,
          React.createElement(RealCompareQuickToggle, {
            compact: true,
            className: 'flex-wrap gap-[6px]',
            includeWatchlist: true,
            item: {
              slug: 'iphone-16-pro-max-256gb',
              name: 'iPhone 16 Pro Max 256GB',
              brand: 'Apple',
              thumbnail: '/img/devices/apple-iphone-16-pro-max-256gb.jpg',
              min_price: 28_990_000,
              currency: 'VND',
              categoryPath: '/smartphones',
            },
          }),
          React.createElement(RealPriceWatchButton, {
            slug: 'iphone-16-pro-max-256gb',
            name: 'iPhone 16 Pro Max 256GB',
            brand: 'Apple',
            categoryPath: '/smartphones',
            thumbnail: '/img/devices/apple-iphone-16-pro-max-256gb.jpg',
            currentMinPrice: 28_990_000,
            currency: 'VND',
            size: 'sm',
            variant: 'outline',
            className: 'w-full',
            defaultOpen: true,
          })
        )
      )
    );

    assert.ok(
      combinedHtml.includes('class="relative block w-full"'),
      `${locale}: full-width PriceWatchButton must render block w-full container`
    );
    const watchTriggerTag = findOpeningTagSlice(
      combinedHtml,
      'button',
      'aria-controls="'
    );
    assert.ok(
      watchTriggerTag?.includes('w-full') &&
        watchTriggerTag.includes('border-border-strong') &&
        !watchTriggerTag.includes('border-ink-primary'),
      `${locale}: outline full-width PriceWatchButton must apply neutral border-border-strong and w-full without red border-ink-primary`
    );

    const ids = [...combinedHtml.matchAll(/\bid="([^"]+)"/g)].map((m) => m[1]!);
    assert.equal(
      new Set(ids).size,
      ids.length,
      `${locale}: coexisting hero WatchlistQuickToggle and PriceWatchButton must have zero duplicate DOM ids`
    );
    const msgs = messagesForLocale(locale);
    const expectedWatchLabel = msgs.watchlist.quickToggleShortUnwatched;
    assert.ok(
      combinedHtml.includes(
        `aria-label="${expectedWatchLabel}: iPhone 16 Pro Max 256GB"`
      ),
      `${locale}: hero WatchlistQuickToggle aria-label must begin with visible text (${expectedWatchLabel})`
    );
    assert.ok(
      combinedHtml.includes('aria-pressed="false"'),
      `${locale}: hero WatchlistQuickToggle must expose aria-pressed="false" on SSR`
    );
    for (const cls of extractHtmlClasses(combinedHtml)) {
      assertNoLegacyBootstrap(
        cls,
        `${locale} hero watchlist + PriceWatchButton class`
      );
    }
  }

  console.warn(
    '  ✅ smartphones/[slug]/page.tsx Tailwind CSS v4 migration suite passed'
  );
}

main().catch((err: unknown) => {
  console.error(err);
  process.exit(1);
});
