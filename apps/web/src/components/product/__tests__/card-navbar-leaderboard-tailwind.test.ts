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
import { PathnameContext } from 'next/dist/shared/lib/hooks-client-context.shared-runtime';
import enMessages from '../../../../locales/en.json';
import viMessages from '../../../../locales/vi.json';

/** The localized breadcrumb landmark label of `leaderboard` (DOS/Rate#2797). */
function breadcrumbLabel(locale: string): string {
  return { en: enMessages, vi: viMessages }[locale as 'en' | 'vi'].leaderboard
    .breadcrumbAriaLabel;
}
import { pickClientMessages } from '../../../lib/client-messages';
import { EMPTY_RADAR_SIGNAL } from '../../../lib/deal-radar';

const testDir = dirname(fileURLToPath(import.meta.url));
const webSrcDir = join(testDir, '..', '..', '..');

const LOCALES = ['vi', 'en'] as const;
type Locale = (typeof LOCALES)[number];

const TARGET_FILES = [
  'components/product/ProductCard.tsx',
  'app/[locale]/components/navbar/NavbarDarkDynamic.tsx',
  'app/[locale]/leaderboard/page.tsx',
] as const;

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
  bfcacheId: 'test-card-navbar-leaderboard-tailwind',
};

const LEGACY_BOOTSTRAP_PATTERNS: ReadonlyArray<readonly [string, RegExp]> = [
  [
    'btn / btn-*',
    /(?:^|\s)btn(?:-(?:primary|secondary|success|danger|warning|info|light|dark|outline-\w+|sm|lg))?(?=\s|$)/,
  ],
  [
    'badge / card-body / alert / breadcrumb',
    /(?:^|\s)(?:badge(?:-(?:pill))?|card(?:-(?:body|header|footer))?|alert(?:-(?:light|danger|success|warning|info))?|breadcrumb(?:-item)?)(?=\s|$)/,
  ],
  [
    'container / row / col-* / g-*',
    /(?:^|\s)(?:container(?:-fluid)?|row|g-[1-5]|col-(?:\d+|sm-|md-|lg-|xl-)[\w-]*)(?=\s|$)/,
  ],
  [
    'd-flex / d-block / d-none / d-grid / d-sm-* / d-lg-*',
    /\bd-(?:inline-)?(?:flex|grid|block|none)|d-(?:sm|md|lg|xl)-(?:inline-)?(?:flex|block|none)\b/,
  ],
  [
    'flex-column / justify-content-* / align-items-* / flex-shrink-0',
    /\b(?:flex-column|flex-grow-1|flex-shrink-0|justify-content-[\w-]+|align-items-[\w-]+)\b/,
  ],
  [
    'bg-light / bg-white / bg-dark / bg-opacity-*',
    /\bbg-(?:light|white|dark|primary|danger|success|warning|opacity-\d+)\b/,
  ],
  [
    'text-dark / text-muted / text-secondary / text-wrap / text-truncate / text-decoration-*',
    /\btext-(?:dark|muted|secondary|light|white(?:-50)?|primary|danger|success|warning|info|wrap|truncate|uppercase|start|end|decoration-(?:none|line-through))\b/,
  ],
  [
    'mw-100 / w-100 / h-100 / min-vh-100 / rounded-* / shadow-sm / visually-hidden / img-fluid / clearfix',
    /\b(?:mw-100|w-100|h-100|min-vh-100|rounded-(?:circle|pill|3|4)|shadow-sm|visually-hidden|img-fluid|clearfix)\b/,
  ],
  [
    'Bootstrap spacing / heading / font / border utilities',
    /(?:^|\s)(?:fw-(?:bold|semibold|medium|normal)|h[1-6]|fs-[1-6]|small|lh-sm|ms-(?:auto|[0-5])|me-[0-5]|pt-[0-5]|pb-[0-5]|py-[0-5]|px-[0-5]|p-[0-5]|p-(?:md|lg)-[0-5]|mb-[0-5]|mt-[0-5]|border-top|border-secondary|border-opacity-\d+|list-unstyled)(?=\s|$)/,
  ],
];

const SOURCE_AMBIGUOUS_BOOTSTRAP_PATTERNS: ReadonlyArray<
  readonly [string, RegExp]
> = [
  ...LEGACY_BOOTSTRAP_PATTERNS,
  ['Bootstrap gap-* utility', /(?:^|\s)gap-[1-5](?=\s|$)/],
];

function fullMessages(locale: Locale) {
  return locale === 'en' ? enMessages : viMessages;
}

function clientMessages(locale: Locale) {
  return fullMessages(locale) as unknown as Record<string, unknown>;
}

function extractSourceClassStrings(src: string): string[] {
  const classes: string[] = [];
  for (const m of src.matchAll(/\bclassName\s*=\s*"([^"]*)"/g)) {
    classes.push(m[1] ?? '');
  }
  for (const m of src.matchAll(/\bclassName\s*=\s*\{([^}]*)\}/g)) {
    const expr = m[1] ?? '';
    for (const lit of expr.matchAll(/['"`]([^'"`]+)['"`]/g)) {
      classes.push(lit[1] ?? '');
    }
  }
  return classes;
}

function extractHtmlClasses(html: string): string[] {
  const classes: string[] = [];
  for (const m of html.matchAll(/\bclass="([^"]*)"/g)) {
    classes.push(m[1] ?? '');
  }
  return classes;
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

function assertNoLegacyBootstrap(
  classes: readonly string[],
  contextLabel: string,
  patterns: ReadonlyArray<readonly [string, RegExp]> = LEGACY_BOOTSTRAP_PATTERNS
) {
  for (const cls of classes) {
    for (const [patternLabel, re] of patterns) {
      assert.doesNotMatch(
        cls,
        re,
        `${contextLabel}: class "${cls}" must not contain legacy Bootstrap pattern: ${patternLabel}`
      );
    }
  }
}

function renderWithIntl(
  locale: Locale,
  element: React.ReactElement,
  pathname = '/smartphones'
): string {
  return renderToStaticMarkup(
    React.createElement(
      AppRouterContext.Provider,
      { value: mockRouter },
      React.createElement(
        PathnameContext.Provider,
        { value: pathname },
        React.createElement(
          IntlProvider,
          {
            locale,
            messages: clientMessages(locale),
            timeZone: 'Asia/Ho_Chi_Minh',
          },
          element
        )
      )
    )
  );
}

async function main() {
  console.warn(
    'Running ProductCard, NavbarDarkDynamic & LeaderboardPage Tailwind CSS v4 suite (DOS/Rate#2340)...'
  );

  // 1. Verify @source directory globs in tailwind.css, zero dashes, zero legacy Bootstrap in source.
  const tailwindSrc = readFileSync(
    join(webSrcDir, 'app/style/tailwind.css'),
    'utf8'
  );
  for (const sourceTag of [
    '@source "../../components";',
    '@source "../../app";',
    '@source not "../../**/__tests__";',
    '@source not "../../app/style";',
  ]) {
    assert.ok(
      tailwindSrc.includes(sourceTag),
      `tailwind.css must include ${sourceTag}`
    );
  }
  for (const relPath of TARGET_FILES) {
    const src = readFileSync(join(webSrcDir, relPath), 'utf8');
    assert.equal(
      /[\u2013\u2014]|&[mn]dash;/i.test(src),
      false,
      `${relPath} must contain zero em-dashes, en-dashes, or HTML dash entities`
    );

    const codeOnly = src
      .replace(/\/\*[\s\S]*?\*\//g, '')
      .replace(/\/\/.*$/gm, '');
    assert.equal(
      /\bbg-card\b|\bborder-input\b/.test(codeOnly),
      false,
      `${relPath} must not use bg-card or unguarded border-input`
    );

    if (relPath !== 'app/[locale]/leaderboard/page.tsx') {
      assert.doesNotMatch(
        codeOnly,
        /#[0-9a-f]{3,8}/i,
        `${relPath} must use semantic CSS tokens instead of hardcoded hex colors`
      );
    }

    assertNoLegacyBootstrap(
      extractSourceClassStrings(src),
      `${relPath} source`,
      SOURCE_AMBIGUOUS_BOOTSTRAP_PATTERNS
    );
  }

  const testSrc = readFileSync(fileURLToPath(import.meta.url), 'utf8');
  assert.equal(
    /[\u2013\u2014]|&[mn]dash;/i.test(testSrc),
    false,
    'card-navbar-leaderboard-tailwind.test.ts must contain zero em-dashes or en-dashes'
  );

  // Decorative SpriteIcon icons in NavbarDarkDynamic and LeaderboardPage keep aria-hidden="true".
  for (const [relPath, pattern, label, minIcons] of [
    [
      'app/[locale]/components/navbar/NavbarDarkDynamic.tsx',
      /<SpriteIcon\b[\s\S]*?\/>/g,
      'SpriteIcon',
      4,
    ],
    [
      'app/[locale]/leaderboard/page.tsx',
      /<SpriteIcon\b[\s\S]*?\/>/g,
      'SpriteIcon',
      1,
    ],
  ] as const) {
    const src = readFileSync(join(webSrcDir, relPath), 'utf8');
    const iconTags = src.match(pattern) ?? [];
    assert.ok(
      iconTags.length >= minIcons,
      `${relPath} must render at least ${minIcons} ${label} icon(s)`
    );
    for (const tag of iconTags) {
      assert.match(
        tag,
        /\baria-hidden="true"/,
        `${relPath}: icon missing aria-hidden="true": ${tag}`
      );
    }
  }

  // 2. Render ProductCard, NavbarDarkDynamic, and LeaderboardPage across vi/en/cs.
  const nodeModule = await import('node:module');
  const extMap = (
    nodeModule.default as unknown as {
      _extensions?: Record<string, (mod: { exports: unknown }) => void>;
    }
  )._extensions;
  if (extMap && !extMap['.css']) {
    extMap['.css'] = (mod) => {
      mod.exports = {};
    };
  }

  let activeLocale: Locale = 'vi';
  const origLoad = (
    Module as unknown as {
      _load: (req: string, parent: unknown, isMain: boolean) => unknown;
    }
  )._load;

  const sampleProduct = {
    id: 'prod-1',
    slug: 'iphone-16-pro-max-256gb',
    name: 'iPhone 16 Pro Max 256GB',
    brand: 'Apple',
    category: 'Smartphones',
    category_slug: 'smartphones',
    thumbnail: '/img/devices/apple-iphone-16-pro-max-256gb.jpg',
    user_score: 4.8,
    review_count: 120,
    expert_score: 8.6,
    composite_score: 9.1,
    min_price: 28_990_000,
    max_price: 32_990_000,
    merchant_count: 4,
    specs: { cpu: 'A18 Pro', ram: '8GB' },
    display_names: null,
  };

  (
    Module as unknown as {
      _load: (req: string, parent: unknown, isMain: boolean) => unknown;
    }
  )._load = function patchedLoad(
    req: string,
    parent: unknown,
    isMain: boolean
  ) {
    if (req.endsWith('.css') || req.endsWith('.scss')) return {};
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
            messages: fullMessages(locale as Locale) as unknown as Record<
              string,
              unknown
            >,
            namespace: namespace as never,
          }),
      };
    }
    if (req === '../components/page-shell') {
      return {
        __esModule: true,
        default: ({ children }: { children: React.ReactNode }) =>
          React.createElement('main', { id: 'main-content' }, children),
      };
    }
    if (req === '@/components/providers/ClientMessages') {
      return {
        __esModule: true,
        default: ({ children }: { children: React.ReactNode }) =>
          React.createElement(
            IntlProvider,
            {
              locale: activeLocale,
              messages: pickClientMessages(
                fullMessages(activeLocale) as unknown as Record<string, unknown>
              ),
              timeZone: 'Asia/Ho_Chi_Minh',
            },
            children
          ),
      };
    }
    if (req === '@/server/rate') {
      return {
        getCrossPlatformDealRadar: async () => ({
          totalOffersAnalyzed: 10,
          genuineDeals: [],
          fakeSaleTraps: [],
          spreads: [],
        }),
      };
    }
    if (req === '@/server/rate/leaderboard-rows') {
      return {
        DEFAULT_LEADERBOARD_CATEGORY: 'smartphones',
        getLeaderboardCategoryProducts: async (categorySlug: string) =>
          categorySlug === 'smartphones' ? [sampleProduct] : [],
        getLeaderboardCategoryViewCounts: async () => ({}),
        getLeaderboardFilteredCounts: async () => ({}),
        buildLeaderboardCategoryPayload: () => ({
          rows: [],
          filteredReviewCounts: {},
        }),
        buildLeaderboardHubPreviews: () => [],
      };
    }
    if (
      req === '@/components/leaderboard/LeaderboardExplorer' ||
      req === '@/components/leaderboard/LeaderboardHubShell' ||
      req === '@/components/leaderboard/LazyLeaderboardHubShell'
    ) {
      return {
        __esModule: true,
        default: () =>
          React.createElement('div', {
            'data-testid': 'mock-leaderboard-explorer',
          }),
      };
    }
    if (req === '@/components/leaderboard/LeaderboardHubSsrFacade') {
      return {
        __esModule: true,
        default: () => null,
      };
    }
    if (req === '@/components/compare/CompareQuickToggle') {
      return {
        __esModule: true,
        default: ({
          includeWatchlist,
          item,
        }: {
          includeWatchlist?: boolean;
          item: { slug: string };
        }) =>
          React.createElement('div', {
            'data-testid': 'mock-compare-quick-toggle',
            'data-include-watchlist': String(Boolean(includeWatchlist)),
            'data-slug': item.slug,
          }),
      };
    }
    if (req === '@/components/compare/CompareTrayBar') {
      return {
        __esModule: true,
        default: () => null,
      };
    }
    return origLoad.call(this, req, parent, isMain);
  };

  try {
    const { default: ProductCard } = await import('../ProductCard');
    const { default: RadarBadge } = await import('../../radar/RadarBadge');
    const { default: NavbarDarkDynamic } =
      await import('../../../app/[locale]/components/navbar/NavbarDarkDynamic');
    const { default: LeaderboardPage } =
      await import('../../../app/[locale]/leaderboard/page');

    for (const locale of LOCALES) {
      // ProductCard: retail product with short description, sizeChips, and 5-star ratings (DOS/Rate#4163)
      const retailCardHtml = renderWithIntl(
        locale,
        React.createElement(ProductCard, {
          slug: 'iphone-16-pro-max-256gb',
          href: '/smartphones/iphone-16-pro-max-256gb',
          categoryPath: '/smartphones',
          name: 'iPhone 16 Pro Max 256GB',
          brand: 'Apple',
          thumbnail: '/img/devices/apple-iphone-16-pro-max-256gb.jpg',
          tags: ['5G', '120Hz'],
          description:
            'Titanium flagship smartphone with 5x tetraprism telephoto camera and A18 Pro processor.',
          userScore: 4.8,
          reviewCount: 120,
          expertScore: 8.6,
          expertReviewCount: 3,
          radarSignal: {
            ...EMPTY_RADAR_SIGNAL,
            verdict: 'genuine_deal',
            savingsPct: 12,
          },
          minPrice: 28_990_000,
          maxPrice: 32_990_000,
          merchantCount: 4,
          sizeChips: [
            { label: '256GB', href: '/smartphones/iphone-16-pro-max-256gb' },
            { label: '512GB', href: '/smartphones/iphone-16-pro-max-512gb' },
          ],
          verified: true,
        })
      );

      for (const hook of [
        'class="rate-card rate-product-card h-full"',
        'class="rate-product-card-overlay-link"',
        'class="rate-product-card-body"',
        'class="rate-product-card-title"',
        'rate-stars',
        '4.3',
        '(3)',
      ]) {
        assert.ok(
          retailCardHtml.includes(hook),
          `${locale}: ProductCard must include ${hook}`
        );
      }
      assert.equal(
        retailCardHtml.includes('rate-product-card-meta'),
        false,
        `${locale}: ProductCard must not render .rate-product-card-meta eyebrow (#4649)`
      );
      assert.equal(
        retailCardHtml.includes('rate-product-card-sizes'),
        false,
        `${locale}: ProductCard must not render .rate-product-card-sizes variant pills (#4649)`
      );
      assert.equal(
        retailCardHtml.includes('rate-product-card-price-aside'),
        false,
        `${locale}: ProductCard must not render .rate-product-card-price-aside sub-line (#4649)`
      );
      assert.equal(
        retailCardHtml.includes('rate-product-card-desc'),
        false,
        `${locale}: ProductCard must not render .rate-product-card-desc paragraph (#4339)`
      );
      assert.equal(
        retailCardHtml.includes(
          'Titanium flagship smartphone with 5x tetraprism telephoto camera and A18 Pro processor.'
        ),
        false,
        `${locale}: ProductCard must ignore legacy description prop instead of rendering short description (#4339)`
      );
      assert.equal(
        retailCardHtml.includes('rate-product-card-specs'),
        false,
        `${locale}: ProductCard must omit legacy 3-line hardware spec list (#4163)`
      );
      assert.equal(
        retailCardHtml.includes('rate-product-card-radar'),
        false,
        `${locale}: ProductCard must not render bulky .rate-product-card-radar pill between scores and footer (#4274, #4339)`
      );
      const mediaIdx = retailCardHtml.indexOf(
        'class="rate-product-card-media"'
      );
      const actionsIdx = retailCardHtml.indexOf(
        'class="rate-product-card-actions"'
      );
      const mediaLinkIdx = retailCardHtml.indexOf(
        'class="rate-product-card-media-link"'
      );
      assert.ok(
        mediaIdx > -1 && actionsIdx > mediaIdx && mediaLinkIdx > actionsIdx,
        `${locale}: ProductCard must render .rate-product-card-actions top strip before .rate-product-card-media-link so quick actions never overlap thumbnails (#4280)`
      );
      const scoresIdx = retailCardHtml.indexOf(
        'class="rate-product-card-scores"'
      );
      const priceIdx = retailCardHtml.indexOf(
        'class="rate-product-card-price"'
      );
      const radarIdx = retailCardHtml.indexOf('data-testid="radar-badge"');
      assert.ok(
        scoresIdx > -1 &&
          priceIdx > scoresIdx &&
          radarIdx > priceIdx &&
          retailCardHtml.includes('rate-product-card-price-delta') &&
          retailCardHtml.includes('data-radar-compact="true"'),
        `${locale}: ProductCard must render compact inline price-delta RadarBadge inside .rate-product-card-price (#4274, #4649)`
      );
      const expectedCompactGenuine = locale === 'vi' ? '-12,0%' : '-12.0%';
      assert.ok(
        retailCardHtml.includes(`>${expectedCompactGenuine}<`),
        `${locale}: ProductCard compact genuine delta must render "${expectedCompactGenuine}" with zero emojis`
      );
      assert.equal(
        /🔥|🚨|✅|📊/.test(
          retailCardHtml.slice(
            priceIdx,
            retailCardHtml.indexOf('</div>', priceIdx)
          )
        ),
        false,
        `${locale}: ProductCard compact price-delta badge must contain zero emojis`
      );

      // RadarBadge compact mode unit assertions across vi/en/cs (DOS/Rate#4274)
      const compactGenuineHtml = renderWithIntl(
        locale,
        React.createElement(RadarBadge, {
          compact: true,
          signal: {
            ...EMPTY_RADAR_SIGNAL,
            verdict: 'genuine_deal',
            savingsPct: 12.8,
            genuineDeal: {
              verdict: 'genuine_all_time_low',
            } as unknown as typeof EMPTY_RADAR_SIGNAL.genuineDeal,
          },
        })
      );
      const expectedCompact128 = locale === 'vi' ? '-12,8%' : '-12.8%';
      assert.ok(
        compactGenuineHtml.includes('data-testid="radar-badge"') &&
          compactGenuineHtml.includes('role="img"') &&
          compactGenuineHtml.includes('data-radar-verdict="genuine_deal"') &&
          compactGenuineHtml.includes('data-radar-compact="true"') &&
          compactGenuineHtml.includes(`>${expectedCompact128}<`) &&
          compactGenuineHtml.includes('title="') &&
          compactGenuineHtml.includes('aria-label="'),
        `${locale}: compact genuine RadarBadge must render ${expectedCompact128} with role="img", title, and aria-label`
      );
      assert.equal(
        /🔥|🚨|✅|📊/.test(compactGenuineHtml),
        false,
        `${locale}: compact genuine RadarBadge must omit emojis from visible text and accessible labels`
      );

      const compactFakeHtml = renderWithIntl(
        locale,
        React.createElement(RadarBadge, {
          compact: true,
          signal: {
            ...EMPTY_RADAR_SIGNAL,
            verdict: 'fake_sale_trap',
            fakeMarkupPct: 21,
          },
        })
      );
      const expectedCompactFake21 =
        locale === 'vi' ? 'Giá ảo +21%' : 'Inflated +21%';
      const expectedFakeAccessible21 =
        locale === 'vi'
          ? 'Cảnh báo giảm giá ảo (+21,0%)'
          : 'Fake sale warning (+21.0%)';
      assert.ok(
        compactFakeHtml.includes('data-testid="radar-badge"') &&
          compactFakeHtml.includes('role="img"') &&
          compactFakeHtml.includes('data-radar-verdict="fake_sale_trap"') &&
          compactFakeHtml.includes('data-radar-compact="true"') &&
          compactFakeHtml.includes(`>${expectedCompactFake21}<`) &&
          compactFakeHtml.includes(`title="${expectedFakeAccessible21}"`) &&
          compactFakeHtml.includes(`aria-label="${expectedFakeAccessible21}"`),
        `${locale}: compact fake-sale RadarBadge must render "${expectedCompactFake21}" with full accessible labels (${expectedFakeAccessible21}) (#4469)`
      );
      assert.equal(
        compactFakeHtml.includes('>+21,0%<') ||
          compactFakeHtml.includes('>+21.0%<'),
        false,
        `${locale}: compact fake-sale RadarBadge must not render bare +21% without visible label (#4469)`
      );
      assert.equal(
        /🔥|🚨|✅|📊/.test(compactFakeHtml),
        false,
        `${locale}: compact fake-sale RadarBadge must omit emojis`
      );

      // Fractional and sub-1% fake_sale_trap values round to clean integer >= 1%
      const compactFakeRoundedHtml = renderWithIntl(
        locale,
        React.createElement(RadarBadge, {
          compact: true,
          signal: {
            ...EMPTY_RADAR_SIGNAL,
            verdict: 'fake_sale_trap',
            fakeMarkupPct: 70.6,
          },
        })
      );
      const expectedCompactFake71 =
        locale === 'vi' ? 'Giá ảo +71%' : 'Inflated +71%';
      assert.ok(
        compactFakeRoundedHtml.includes(`>${expectedCompactFake71}<`),
        `${locale}: compact fake-sale RadarBadge must round 70.6 to "${expectedCompactFake71}"`
      );
      const compactFakeTinyHtml = renderWithIntl(
        locale,
        React.createElement(RadarBadge, {
          compact: true,
          signal: {
            ...EMPTY_RADAR_SIGNAL,
            verdict: 'fake_sale_trap',
            fakeMarkupPct: 0.4,
          },
        })
      );
      const expectedCompactFake1 =
        locale === 'vi' ? 'Giá ảo +1%' : 'Inflated +1%';
      assert.ok(
        compactFakeTinyHtml.includes(`>${expectedCompactFake1}<`),
        `${locale}: compact fake-sale RadarBadge must floor positive sub-1% markup to "${expectedCompactFake1}" instead of +0%`
      );

      const compactSpreadOnlyHtml = renderWithIntl(
        locale,
        React.createElement(RadarBadge, {
          compact: true,
          signal: {
            ...EMPTY_RADAR_SIGNAL,
            verdict: 'none',
            spreadPct: 35,
          },
        })
      );
      assert.equal(
        compactSpreadOnlyHtml,
        '',
        `${locale}: compact RadarBadge must omit spread-only signals`
      );

      const fullGenuineHtml = renderWithIntl(
        locale,
        React.createElement(RadarBadge, {
          signal: {
            ...EMPTY_RADAR_SIGNAL,
            verdict: 'genuine_deal',
            savingsPct: 12.8,
          },
        })
      );
      assert.equal(
        fullGenuineHtml.includes('data-radar-compact'),
        false,
        `${locale}: default RadarBadge must preserve full pill mode without data-radar-compact`
      );
      const visibleCard = stripTagContent(
        stripTagContent(retailCardHtml, 'script'),
        'svg'
      );
      assert.equal(
        /\d\s*\/\s*10(?![0-9])/.test(visibleCard) ||
          visibleCard.includes('8.6'),
        false,
        `${locale}: ProductCard must show 5-star halved expert score (4.3), never /10 or 8.6`
      );
      assertNoLegacyBootstrap(
        extractHtmlClasses(retailCardHtml),
        `${locale} ProductCard`
      );

      // ProductCard: unpriced place & discontinued retail item
      const unpricedPlaceHtml = renderWithIntl(
        locale,
        React.createElement(ProductCard, {
          slug: 'sample-cafe',
          href: '/cafes/sample-cafe',
          categoryPath: '/cafes',
          entityType: 'place',
          name: 'Sample Cafe',
          brand: 'Specialty',
          thumbnail: null,
          userScore: 4.5,
          reviewCount: 10,
          expertScore: null,
          radarSignal: EMPTY_RADAR_SIGNAL,
          minPrice: 0,
          maxPrice: 0,
          merchantCount: 0,
        })
      );
      assert.ok(
        unpricedPlaceHtml.includes('text-fg-muted!'),
        `${locale}: unpriced place ProductCard must use text-fg-muted!`
      );
      assert.equal(
        unpricedPlaceHtml.includes('rate-product-card-price-aside'),
        false,
        `${locale}: unpriced ProductCard with 0 merchants must omit empty .rate-product-card-price-aside (#4280)`
      );
      assert.equal(
        unpricedPlaceHtml.includes('rate-product-card-desc'),
        false,
        `${locale}: unpriced place ProductCard must not render .rate-product-card-desc (#4339)`
      );
      assertNoLegacyBootstrap(
        extractHtmlClasses(unpricedPlaceHtml),
        `${locale} unpriced ProductCard`
      );

      const discontinuedHtml = renderWithIntl(
        locale,
        React.createElement(ProductCard, {
          slug: 'old-phone',
          href: '/smartphones/old-phone',
          categoryPath: '/smartphones',
          name: 'Old Phone',
          brand: 'Brand',
          thumbnail: null,
          userScore: null,
          reviewCount: 0,
          expertScore: null,
          radarSignal: EMPTY_RADAR_SIGNAL,
          minPrice: 0,
          maxPrice: 0,
          merchantCount: 0,
          saleState: 'discontinued',
        })
      );
      assert.ok(
        discontinuedHtml.includes('rate-product-card-muted font-semibold') &&
          discontinuedHtml.includes('data-sale-state="discontinued"'),
        `${locale}: discontinued ProductCard must use font-semibold`
      );

      // Hostile prototype and non-category rate.nav keys in categoryPath must never
      // leak rate.nav.constructor or uninterpolated ICU placeholders (#4163).
      for (const hostileCategoryPath of [
        '/constructor',
        '/toString',
        '/__proto__',
        '/viewAllCategoriesCount',
      ]) {
        const hostileErrors: unknown[] = [];
        const prevConsoleError = console.error;
        console.error = (...args: unknown[]) => {
          hostileErrors.push(args);
          prevConsoleError(...args);
        };
        let hostileCardHtml = '';
        try {
          hostileCardHtml = renderWithIntl(
            locale,
            React.createElement(ProductCard, {
              slug: 'hostile-cat-card',
              href: '/smartphones/hostile-cat-card',
              categoryPath: hostileCategoryPath,
              name: 'Hostile Category Card',
              brand: 'Cà Phê Phúc Long',
              thumbnail: null,
              description: null,
              userScore: 4.5,
              reviewCount: 5,
              expertScore: null,
              radarSignal: EMPTY_RADAR_SIGNAL,
              minPrice: 100_000,
              maxPrice: 100_000,
              merchantCount: 1,
            })
          );
        } finally {
          console.error = prevConsoleError;
        }
        assert.equal(
          hostileErrors.length,
          0,
          `${locale} (${hostileCategoryPath}): ProductCard fallback must not log next-intl errors`
        );
        assert.equal(
          hostileCardHtml.includes('rate.nav.'),
          false,
          `${locale} (${hostileCategoryPath}): ProductCard must not leak raw rate.nav keys`
        );
        assert.doesNotMatch(
          hostileCardHtml,
          /\{[a-zA-Z0-9_]+\s*(?:,|\})/,
          `${locale} (${hostileCategoryPath}): ProductCard must not leak uninterpolated ICU placeholders`
        );
        assert.equal(
          hostileCardHtml.includes('rate-product-card-desc'),
          false,
          `${locale} (${hostileCategoryPath}): ProductCard must not render .rate-product-card-desc (#4339)`
        );
      }

      // NavbarDarkDynamic
      const navHtml = renderWithIntl(
        locale,
        React.createElement(NavbarDarkDynamic, {
          links: [],
          populatedCategorySlugs: ['smartphones', 'laptops', 'restaurants'],
        })
      );
      for (const hook of [
        '<header class="header header-light"',
        'id="navigation"',
        'class="nav-toggle"',
        'aria-controls="rate-nav-menu"',
        'class="mobile_nav"',
        'id="rate-nav-menu"',
        'class="nav-menus-wrapper-close-button"',
        'aria-controls="rate-nav-categories"',
        'id="rate-nav-categories"',
        'nav-menu nav-menu-social align-to-right',
        'data-testid="navbar-user-menu-trigger"',
        'data-testid="theme-toggle"',
        'data-testid="mobile-auth-sign-in"',
        'data-testid="mobile-auth-register"',
        'hidden! min-[576px]:block!',
        'min-[992px]:hidden!',
        'hidden! min-[992px]:inline-flex!',
        'lg:px-[20px] 2xl:px-[32px]',
        'gap-[6px] min-[992px]:flex-nowrap min-[1400px]:gap-[8px]',
        'min-[992px]:sr-only min-[1400px]:not-sr-only',
        'class="clear-both"',
      ]) {
        assert.ok(
          navHtml.includes(hook),
          `${locale}: NavbarDarkDynamic must include ${hook}`
        );
      }
      const prevAssistantFlag = process.env.NEXT_PUBLIC_RATE_ASSISTANT_ENABLED;
      process.env.NEXT_PUBLIC_RATE_ASSISTANT_ENABLED = 'true';
      let navWithAssistantHtml = '';
      try {
        navWithAssistantHtml = renderWithIntl(
          locale,
          React.createElement(NavbarDarkDynamic, {
            links: [],
            populatedCategorySlugs: ['smartphones', 'laptops', 'restaurants'],
          })
        );
      } finally {
        if (prevAssistantFlag === undefined) {
          delete process.env.NEXT_PUBLIC_RATE_ASSISTANT_ENABLED;
        } else {
          process.env.NEXT_PUBLIC_RATE_ASSISTANT_ENABLED = prevAssistantFlag;
        }
      }
      assert.ok(
        navWithAssistantHtml.includes('data-testid="assistant-trigger-btn"') &&
          navWithAssistantHtml.includes('px-[8px]') &&
          navWithAssistantHtml.includes('min-[1400px]:px-[10px]'),
        `${locale}: NavbarDarkDynamic with Assistant enabled must keep compact single-row trigger padding (#4280)`
      );
      assertNoLegacyBootstrap(
        extractHtmlClasses(navHtml),
        `${locale} NavbarDarkDynamic`
      );

      // LeaderboardPage (compact single-bar hero, DOS/Rate#3782)
      activeLocale = locale;
      const lbEl = await LeaderboardPage({
        params: Promise.resolve({ locale }),
      });
      const lbHtml = renderWithIntl(locale, lbEl, '/leaderboard');
      for (const hook of [
        'data-testid="leaderboard-hero"',
        'data-testid="leaderboard-hero-stats"',
        'rate-surface-dark rate-ink-on-dark',
        `aria-label="${breadcrumbLabel(locale)}"`,
        'data-testid="breadcrumb"',
        'aria-current="page"',
        'data-slot="link"',
        'data-slot="badge"',
        'data-testid="mock-leaderboard-explorer"',
        'application/ld+json',
      ]) {
        assert.ok(
          lbHtml.includes(hook),
          `${locale}: LeaderboardPage must include ${hook}`
        );
      }
      for (const removed of [
        'rate-hero-kicker',
        'data-slot="card"',
        'bg-[var(--rate-glass-bg)]!',
        'data-slot="button"',
        'href="/compare"',
        'href="/inspect"',
      ]) {
        assert.equal(
          lbHtml.includes(removed),
          false,
          `${locale}: compact LeaderboardPage hero must not render ${removed}`
        );
      }
      assert.ok(
        lbHtml.includes('<h1 class="m-[0px]!'),
        `${locale}: LeaderboardPage h1 must override style.scss`
      );
      assert.equal(
        /<p[\s>]/i.test(lbHtml),
        false,
        `${locale}: compact LeaderboardPage hero must omit verbose subtitle paragraph`
      );
      assert.ok(
        lbHtml.includes(fullMessages(locale).leaderboard.subtitle),
        `${locale}: LeaderboardPage must preserve subtitle in JSON-LD description`
      );
      assert.ok(
        lbHtml.includes('<ol class="m-[0px]!'),
        `${locale}: LeaderboardPage breadcrumb ol must override style.scss`
      );
      const visibleLb = stripTagContent(
        stripTagContent(lbHtml, 'script'),
        'svg'
      );
      assert.equal(
        /\d\s*\/\s*10(?![0-9])/.test(visibleLb),
        false,
        `${locale}: LeaderboardPage must never render /10 scores`
      );
      assertNoLegacyBootstrap(
        extractHtmlClasses(lbHtml),
        `${locale} LeaderboardPage`
      );

      if (locale === 'vi') {
        const cardGz = zlib.gzipSync(retailCardHtml).length;
        const navGz = zlib.gzipSync(navHtml).length;
        const lbGz = zlib.gzipSync(lbHtml).length;
        console.warn(
          `  SSR sizes (vi): ProductCard=${retailCardHtml.length}B (${cardGz}B gz), Navbar=${navHtml.length}B (${navGz}B gz), Leaderboard=${lbHtml.length}B (${lbGz}B gz)`
        );
        assert.ok(
          cardGz <= 1600,
          `ProductCard SSR gzip (${cardGz} B) must stay compact`
        );
        assert.ok(
          navGz <= 3600,
          `NavbarDarkDynamic SSR gzip (${navGz} B) must stay compact`
        );
        assert.ok(
          lbGz <= 4000,
          `LeaderboardPage hero/shell SSR gzip (${lbGz} B) must stay compact`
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
    '  ✅ ProductCard, NavbarDarkDynamic & LeaderboardPage Tailwind CSS v4 suite passed'
  );
}

main().catch((err: unknown) => {
  console.error(err);
  process.exit(1);
});
