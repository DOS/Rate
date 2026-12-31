import assert from 'node:assert/strict';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import Module from 'node:module';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { createTranslator, NextIntlClientProvider } from 'next-intl';
import {
  AppRouterContext,
  type AppRouterInstance,
} from 'next/dist/shared/lib/app-router-context.shared-runtime';
import enMessages from '../../../../../../locales/en.json';
import viMessages from '../../../../../../locales/vi.json';
import StarRating from '../../../../../components/elementary/StarRating';
import { expertScore10ToStars5 } from '../../../../../lib/rating-display';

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
  bfcacheId: 'test-versus-page-bootstrap-prune',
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
    'container / row / g-* / breadcrumb*',
    /(?:^|[\s"'`])(?:container(?:-fluid)?|row|g[xy]?-[0-5]|breadcrumb(?:-item)?)(?=[\s"'`]|$)/,
  ],
  ['col-* grid', /(?:^|[\s"'`])col-(?:\d+|sm-|md-|lg-|xl-)[\w-]*(?=[\s"'`]|$)/],
  [
    'd-flex / d-grid / d-block / d-none / d-inline-flex',
    /\bd-(?:inline-)?(?:flex|grid|none|block)\b|\bd-(?:sm|md|lg)-(?:none|flex|block)\b/,
  ],
  [
    'flex-column / flex-md-row / flex-grow-1 / flex-shrink-0 / justify-content-* / align-items-*',
    /\b(?:flex-column|flex-md-row|flex-grow-1|flex-shrink-0|justify-content-[\w-]+|align-items-[\w-]+)\b/,
  ],
  [
    'bg-light / bg-white / bg-dark / bg-primary / bg-opacity-*',
    /(?:^|\s)bg-(?:light|white|dark|primary|danger|success|opacity-\d+)(?=\s|$)/,
  ],
  [
    'text-dark / text-muted / text-white / text-wrap / text-danger',
    /(?:^|\s)text-(?:dark|muted|white(?:-50)?|light|uppercase|wrap|break|start|end|nowrap|truncate|primary|success|danger|warning|info|secondary)(?=\s|$)/,
  ],
  [
    'img-fluid / img-thumbnail / figure* / mw-100 / w-100 / h-100',
    /\b(?:img-fluid|img-thumbnail|figure|figure-img|figure-caption|mw-100|w-100|h-100)\b/,
  ],
  [
    'visually-hidden / visually-hidden-focusable',
    /\bvisually-hidden(?:-focusable)?\b/,
  ],
  [
    'Bootstrap helpers (clearfix, hstack, vstack, stretched-link, focus-ring, icon-link, ratio, sticky-top, fixed-top, vr)',
    /(?:^|[\s"'`])(?:clearfix|hstack|vstack|stretched-link|focus-ring|icon-link(?:-hover)?|ratio(?:-\d+x\d+)?|fixed-(?:top|bottom)|sticky-(?:(?:sm|md|lg|xl|xxl)-)?(?:top|bottom)|vr|text-bg-(?:primary|secondary|success|info|warning|danger|light|dark)|link-(?:primary|secondary|success|info|warning|danger|light|dark|body-emphasis))(?=[\s"'`]|$)/,
  ],
  [
    'Bootstrap spacing / font utilities',
    /(?:^|[\s"'`])(?:fw-(?:bold|semibold|medium|normal)|fs-[1-6]|h[1-6]|small|py-[1-5]|px-[1-5]|pt-[1-5]|pb-[1-5]|p-[1-5]|mb-[0-5]|mt-[1-5]|mx-[0-5]|my-[0-5]|gap-[1-5])(?=[\s"'`]|$)/,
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
  for (const m of source.matchAll(/className=\{cn\(([\s\S]*?)\)\}/g)) {
    for (const s of m[1]!.matchAll(/'([^']+)'|"([^"]+)"/g)) {
      classes.push(s[1] ?? s[2] ?? '');
    }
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

function collectNonTestFiles(dir: string, out: string[] = []): string[] {
  for (const entry of readdirSync(dir)) {
    if (entry === '__tests__' || entry === 'node_modules') continue;
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) {
      collectNonTestFiles(full, out);
    } else if (
      full.endsWith('.tsx') ||
      full.endsWith('.ts') ||
      full.endsWith('.scss') ||
      full.endsWith('.css')
    ) {
      out.push(full);
    }
  }
  return out;
}

function extractClosingSpanIndex(html: string, fromIndex: number): number {
  return html.indexOf('</span>', fromIndex);
}

function makeCompareProduct(
  slug: string,
  name: string,
  brand: string,
  rating: number,
  expertRating10: number,
  minPrice: number
) {
  return {
    id: `prod-${slug}`,
    slug,
    item_slug: slug.replace(/-\d+gb$/, ''),
    model_key: slug,
    entity_type: 'product',
    name,
    brand,
    category_id: 'cat-smartphones',
    thumbnail: `/img/devices/${slug}.jpg`,
    images: [`/img/devices/${slug}.jpg`],
    colors: ['Black'],
    variant_name: '256GB',
    ram_gb: 8,
    storage_gb: 256,
    screen_size_inch: 6.8,
    battery_mah: 5000,
    has_5g: true,
    min_price: minPrice,
    max_price: minPrice + 2_000_000,
    merchant_count: 5,
    avg_user_rating: rating,
    rating_score: rating,
    average_rating: rating,
    total_reviews: 24,
    authentic_review_count: 24,
    ignored_review_count: 0,
    expert_rating: expertRating10 / 2,
    expert_rating_10: expertRating10,
    expert_review_summary: 'Balanced flagship performance and display.',
    expert_criteria_scores: {
      performance: 4.8,
      display: 4.7,
      camera: 4.6,
      battery: 4.5,
      value: 4.2,
    },
    key_specs: { chip: 'Flagship SoC', screen: '6.8 inch OLED' },
    specifications: {
      display: { refresh_rate_hz: 120 },
      battery: { fast_charging_w: 45 },
      connectivity: { nfc: true },
    },
    metadata: { category_slug: 'smartphones' },
  };
}

async function main() {
  console.warn(
    'Running versus page + visually-hidden + Bootstrap images/helpers prune tests (DOS/Rate#2361)'
  );

  // 1. Source registration in tailwind.css & zero em/en-dashes & zero legacy Bootstrap classes.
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

  const migratedFiles = [
    'app/[locale]/compare/[versus]/page.tsx',
    'app/[locale]/components/back-to-top.tsx',
    'app/[locale]/components/page-shell.tsx',
    'components/compare/CompareTraySkipLink.tsx',
    'components/elementary/StarRating.tsx',
  ] as const;

  for (const relPath of migratedFiles) {
    const src = readFileSync(join(webSrcDir, relPath), 'utf8');
    assert.equal(
      /[\u2013\u2014]/.test(src),
      false,
      `${relPath} must contain zero em-dashes or en-dashes`
    );
    const classStrings = extractSourceClassStrings(src);
    assert.ok(
      classStrings.length > 0,
      `${relPath} must declare at least one className`
    );
    for (const cls of classStrings) {
      assertNoLegacyBootstrap(cls, `${relPath} className`);
    }
  }

  // 2. Verify bootstrap.scss omits images, full helpers, and helpers/text-truncation.
  const bootstrapScss = readFileSync(
    join(webSrcDir, 'app/style/scss/bootstrap.scss'),
    'utf8'
  );
  assert.equal(
    bootstrapScss.includes("@import 'bootstrap/scss/images';"),
    false,
    'bootstrap.scss must omit bootstrap/scss/images'
  );
  assert.equal(
    bootstrapScss.includes("@import 'bootstrap/scss/helpers';"),
    false,
    'bootstrap.scss must omit full bootstrap/scss/helpers bundle'
  );
  assert.equal(
    bootstrapScss.includes("@import 'bootstrap/scss/helpers/text-truncation';"),
    false,
    'bootstrap.scss must omit bootstrap/scss/helpers/text-truncation'
  );
  for (const unusedHelper of [
    'clearfix',
    'color-bg',
    'colored-links',
    'focus-ring',
    'icon-link',
    'position',
    'ratio',
    'stacks',
    'stretched-link',
    'visually-hidden',
    'vr',
  ]) {
    assert.equal(
      bootstrapScss.includes(`'bootstrap/scss/helpers/${unusedHelper}'`),
      false,
      `bootstrap.scss must omit unused helper ${unusedHelper}`
    );
  }
  assert.ok(
    bootstrapScss.includes('images'),
    'bootstrap.scss left-out header comment should document images'
  );

  // 3. Audit non-test files across apps/web/src for zero remaining visually-hidden or Bootstrap image classes.
  for (const file of collectNonTestFiles(webSrcDir)) {
    if (file.endsWith('.tsx') || file.endsWith('.ts')) {
      const content = readFileSync(file, 'utf8');
      for (const cls of extractSourceClassStrings(content)) {
        assert.doesNotMatch(
          cls,
          /\bvisually-hidden(?:-focusable)?\b/,
          `${file} must not use Bootstrap visually-hidden classes`
        );
        assert.doesNotMatch(
          cls,
          /\b(?:img-fluid|img-thumbnail|figure|figure-img|figure-caption)\b/,
          `${file} must not use Bootstrap images classes`
        );
      }
    }
  }

  // 4. Verify skip-link & BackToTop accessibility contracts.
  const pageShellSrc = readFileSync(
    join(webSrcDir, 'app/[locale]/components/page-shell.tsx'),
    'utf8'
  );
  assert.ok(pageShellSrc.includes('href={`#${MAIN_CONTENT_ID}`}'));
  assert.ok(pageShellSrc.includes('rate-skip-link'));
  assert.ok(pageShellSrc.includes('sr-only'));
  assert.ok(pageShellSrc.includes('focus:not-sr-only'));
  assert.ok(pageShellSrc.includes('focus:fixed!'));
  assert.ok(pageShellSrc.includes('id={MAIN_CONTENT_ID}'));
  assert.ok(pageShellSrc.includes('tabIndex={-1}'));

  const traySkipSrc = readFileSync(
    join(webSrcDir, 'components/compare/CompareTraySkipLink.tsx'),
    'utf8'
  );
  assert.ok(traySkipSrc.includes('rate-skip-link'));
  assert.ok(traySkipSrc.includes('sr-only'));
  assert.ok(traySkipSrc.includes('focus:not-sr-only'));
  assert.ok(traySkipSrc.includes('focus:fixed!'));
  assert.ok(traySkipSrc.includes('data-testid="compare-tray-skip-link"'));
  assert.ok(traySkipSrc.includes('target.focus()'));

  const backToTopSrc = readFileSync(
    join(webSrcDir, 'app/[locale]/components/back-to-top.tsx'),
    'utf8'
  );
  assert.ok(backToTopSrc.includes('sr-only'));
  assert.ok(backToTopSrc.includes('focus:not-sr-only'));
  assert.ok(backToTopSrc.includes('focus:fixed!'));
  assert.ok(backToTopSrc.includes("aria-label={t('backToTop')}"));

  // 5. Render StarRating with sr-only tooltip across all locales and check 5-star invariant.
  for (const locale of LOCALES) {
    const messages = messagesForLocale(locale) as unknown as Record<
      string,
      unknown
    >;
    const tooltip = `Expert weighted rating: ${expertScore10ToStars5(8.4)} stars`;
    const ratedHtml = renderToStaticMarkup(
      React.createElement(
        IntlProvider,
        { locale, messages, timeZone: 'Asia/Ho_Chi_Minh' },
        React.createElement(StarRating, {
          value: 4.7,
          count: 18,
          title: tooltip,
          testId: 'sr-test-rated',
        })
      )
    );
    assert.ok(
      ratedHtml.includes('class="sr-only"'),
      `${locale}: StarRating renders sr-only tooltip`
    );
    assert.equal(
      ratedHtml.includes('visually-hidden'),
      false,
      `${locale}: StarRating must not emit visually-hidden`
    );
    const srIdx = ratedHtml.indexOf('class="sr-only"');
    const srEnd = extractClosingSpanIndex(ratedHtml, srIdx);
    assert.ok(srEnd > srIdx);
    assert.ok(ratedHtml.slice(srIdx, srEnd).includes(tooltip));
    assert.ok(ratedHtml.includes('role="img"'));
    const expectedRating = '4.7';
    assert.ok(ratedHtml.includes(`data-rating="${expectedRating}"`));

    const emptyHtml = renderToStaticMarkup(
      React.createElement(
        IntlProvider,
        { locale, messages, timeZone: 'Asia/Ho_Chi_Minh' },
        React.createElement(StarRating, {
          value: null,
          title: tooltip,
          testId: 'sr-test-empty',
        })
      )
    );
    assert.ok(
      emptyHtml.includes('is-empty'),
      `${locale}: empty StarRating renders is-empty`
    );
    assert.ok(
      emptyHtml.includes('class="sr-only"'),
      `${locale}: empty StarRating renders sr-only tooltip`
    );
    assert.equal(
      emptyHtml.includes('visually-hidden'),
      false,
      `${locale}: empty StarRating must not emit visually-hidden`
    );
  }

  // 6. SSR render VersusComparePage across vi/en/cs and verify hero/layout classes, selectors, and 5-star rules.
  const prodA = makeCompareProduct(
    'iphone-16-pro-max-256gb',
    'iPhone 16 Pro Max 256GB',
    'Apple',
    4.8,
    9.2,
    29_990_000
  );
  const prodB = makeCompareProduct(
    'samsung-galaxy-s25-ultra-256gb',
    'Samsung Galaxy S25 Ultra 256GB',
    'Samsung',
    4.7,
    9.0,
    27_990_000
  );
  let activeLocale: Locale = 'vi';

  const mod = Module as unknown as {
    _load: (req: string, parent: unknown, isMain: boolean) => unknown;
  };
  const origLoad = mod._load;
  mod._load = function patchedLoad(
    req: string,
    parent: unknown,
    isMain: boolean
  ) {
    if (req.endsWith('.css') || req.endsWith('.scss')) {
      return {};
    }
    if (req === 'next/navigation') {
      return {
        notFound: () => {
          throw new Error('NEXT_NOT_FOUND');
        },
        permanentRedirect: (to: string) => {
          throw new Error(`NEXT_REDIRECT:${to}`);
        },
        usePathname: () =>
          '/compare/iphone-16-pro-max-256gb-vs-samsung-galaxy-s25-ultra-256gb',
        useRouter: () => mockRouter,
        useSearchParams: () => new URLSearchParams(),
      };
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
        usePathname: () =>
          '/compare/iphone-16-pro-max-256gb-vs-samsung-galaxy-s25-ultra-256gb',
        useRouter: () => mockRouter,
      };
    }
    if (req === '../../components/page-shell') {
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
      req === '@/components/compare/CompareMessages'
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
    if (
      req === '@/components/compare/LazyVersusInteractiveScoreboard' ||
      req === '@/components/compare/VersusInteractiveScoreboard'
    ) {
      const Stub = ({
        ssrFallback,
        children,
      }: {
        ssrFallback?: React.ReactNode;
        children?: React.ReactNode;
      }) =>
        React.createElement(
          'div',
          { 'data-testid': 'versus-scoreboard-stub' },
          ssrFallback ?? children
        );
      return {
        __esModule: true,
        default: Stub,
        LazyVersusInteractiveScoreboard: Stub,
      };
    }
    if (
      req === '@/components/compare/LazyVersusMatchupSwitcher' ||
      req === '@/components/compare/VersusMatchupSwitcher'
    ) {
      const Stub = ({ children }: { children?: React.ReactNode }) =>
        React.createElement(
          'div',
          { 'data-testid': 'versus-switcher-stub' },
          children
        );
      return {
        __esModule: true,
        default: Stub,
        LazyVersusMatchupSwitcher: Stub,
      };
    }
    if (req === '@/components/compare/LazyCompareWorkspace') {
      return {
        __esModule: true,
        default: () =>
          React.createElement('div', {
            'data-testid': 'lazy-compare-workspace-stub',
          }),
      };
    }
    if (req === '@/components/compare/CompareTrayBar') {
      return {
        __esModule: true,
        default: () =>
          React.createElement('div', {
            'data-testid': 'compare-tray-stub',
          }),
      };
    }
    if (req === '@/server/rate') {
      return {
        getCachedCompareMasterProducts: async () => [prodA, prodB],
        getCachedMasterProducts: async () => [prodA, prodB],
        getCachedPopulatedCategorySlugs: async () => ['smartphones'],
        getMasterProductCategorySlug: () => 'smartphones',
        getMasterProductHref: (p: { slug: string }) => `/smartphones/${p.slug}`,
      };
    }
    if (req === '@/server/rate/item-compare') {
      return {
        resolveVersusPlan: async () => null,
      };
    }
    if (req === '@/server/rate/item-directory') {
      return {
        getItemSlugsFor: async () => null,
      };
    }
    return origLoad.call(this, req, parent, isMain);
  };

  try {
    const pageModule = await import('../page');
    const VersusComparePage = pageModule.default;

    for (const locale of LOCALES) {
      activeLocale = locale;
      const element = await VersusComparePage({
        params: Promise.resolve({
          locale,
          versus: 'iphone-16-pro-max-256gb-vs-samsung-galaxy-s25-ultra-256gb',
        }),
      });
      const html = renderToStaticMarkup(
        React.createElement(
          AppRouterContext.Provider,
          { value: mockRouter },
          element
        )
      );

      assert.ok(
        html.includes('rate-surface-dark rate-ink-on-dark'),
        `${locale}: preserves dark hero surface classes for E2E contrast audit`
      );
      assert.ok(
        html.includes('bg-elevated'),
        `${locale}: lower section uses semantic bg-elevated surface`
      );
      assert.ok(
        html.includes('data-testid="versus-scoreboard-stub"'),
        `${locale}: renders VersusInteractiveScoreboard`
      );
      assert.ok(
        html.includes('data-testid="versus-verdict"'),
        `${locale}: renders scoreboard SSR facade verdict`
      );
      assert.ok(
        html.includes('rate-scoreboard-dark'),
        `${locale}: renders scoreboard SSR facade dark card`
      );
      assert.equal(
        html.includes('data-testid="versus-radar-row"'),
        false,
        `${locale}: scoreboard SSR facade must not duplicate versus-radar-row (DOS/Rate#7034)`
      );
      assert.ok(
        html.includes('data-testid="versus-switcher-stub"'),
        `${locale}: renders VersusMatchupSwitcher`
      );
      assert.ok(
        html.includes('data-testid="versus-matchup-switcher"'),
        `${locale}: renders SSR facade with versus-matchup-switcher testid`
      );
      assert.ok(
        html.includes('data-switching="false"'),
        `${locale}: SSR facade exposes data-switching="false"`
      );
      assert.ok(
        html.includes('data-versus-select="a"') &&
          html.includes('data-versus-select="b"'),
        `${locale}: SSR facade renders both matchup select controls`
      );
      assert.ok(
        html.includes('data-testid="lazy-compare-workspace-stub"'),
        `${locale}: renders LazyCompareWorkspace`
      );
      assert.equal(
        html.includes('/10'),
        false,
        `${locale}: must not print /10 scores`
      );
      for (const cls of extractHtmlClasses(html)) {
        assertNoLegacyBootstrap(
          cls,
          `${locale} VersusComparePage rendered HTML`
        );
      }
    }
  } finally {
    mod._load = origLoad;
  }

  // 7. Regression guards for DOS/Rate#3984: code-split VersusMatchupSwitcher & zero runtime rate-domain / rate-domain-core imports.
  const lazySwitcherSrc = readFileSync(
    join(webSrcDir, 'components/compare/LazyVersusMatchupSwitcher.tsx'),
    'utf8'
  );
  const switcherSrc = readFileSync(
    join(webSrcDir, 'components/compare/VersusMatchupSwitcher.tsx'),
    'utf8'
  );
  const scoreboardSrc = readFileSync(
    join(webSrcDir, 'components/compare/VersusInteractiveScoreboard.tsx'),
    'utf8'
  );
  const versusScoreSrc = readFileSync(
    join(webSrcDir, 'lib/versus-score.ts'),
    'utf8'
  );
  const versusPageSrc = readFileSync(
    join(webSrcDir, 'app/[locale]/compare/[versus]/page.tsx'),
    'utf8'
  );

  // Zero em-dashes or en-dashes across touched files.
  for (const [label, src] of [
    ['LazyVersusMatchupSwitcher.tsx', lazySwitcherSrc],
    ['VersusMatchupSwitcher.tsx', switcherSrc],
    ['VersusInteractiveScoreboard.tsx', scoreboardSrc],
    ['versus-score.ts', versusScoreSrc],
    ['compare/[versus]/page.tsx', versusPageSrc],
  ] as const) {
    assert.equal(
      /[\u2013\u2014]/.test(src),
      false,
      `${label} must contain zero em-dashes or en-dashes`
    );
  }

  // Zero runtime @/lib/rate-domain or @/lib/rate-domain-core imports in the 3 runtime files.
  const RUNTIME_RATE_DOMAIN_IMPORT_RE =
    /^import\s+(?!type\b)[^;]+?\s+from\s+['"](?:@\/lib|\.)\/rate-domain(?:-core)?['"];/gm;
  for (const [label, src] of [
    ['VersusMatchupSwitcher.tsx', switcherSrc],
    ['VersusInteractiveScoreboard.tsx', scoreboardSrc],
    ['versus-score.ts', versusScoreSrc],
  ] as const) {
    assert.doesNotMatch(
      src,
      RUNTIME_RATE_DOMAIN_IMPORT_RE,
      `${label} must have zero runtime rate-domain or rate-domain-core imports (DOS/Rate#3984)`
    );
  }

  assert.match(
    switcherSrc,
    /from\s+['"]@\/lib\/rate-domain-shell['"];/,
    'VersusMatchupSwitcher.tsx must import shell helpers from @/lib/rate-domain-shell'
  );
  assert.doesNotMatch(
    scoreboardSrc,
    /from\s+['"]@\/lib\/rate-domain-shell['"];/,
    'VersusInteractiveScoreboard.tsx must not directly import @/lib/rate-domain-shell'
  );
  assert.match(
    scoreboardSrc,
    /from\s+['"]@\/lib\/category-entity-slugs['"];/,
    'VersusInteractiveScoreboard.tsx must import MAX_VALID_VND_PRICE from @/lib/category-entity-slugs'
  );
  assert.match(
    scoreboardSrc,
    /from\s+['"]@\/lib\/listing-price-currency['"];/,
    'VersusInteractiveScoreboard.tsx must import resolveListingPriceCurrency from @/lib/listing-price-currency'
  );
  assert.match(
    scoreboardSrc,
    /comparePositiveMinPrices[\s\S]*from\s+['"]@\/lib\/leaderboard-score-utils['"];/,
    'VersusInteractiveScoreboard.tsx must import comparePositiveMinPrices from @/lib/leaderboard-score-utils'
  );
  assert.match(
    versusScoreSrc,
    /import\s+type\s+\{\s*ScoredLeaderboardItem\s*\}\s+from\s+['"]\.\/rate-domain['"];/,
    'versus-score.ts must keep ScoredLeaderboardItem import type-only'
  );
  assert.match(
    versusScoreSrc,
    /comparePositiveMinPrices[\s\S]*from\s+['"]\.\/leaderboard-score-utils['"];/,
    'versus-score.ts must import comparePositiveMinPrices from ./leaderboard-score-utils'
  );

  // Code-split boundary in compare/[versus]/page.tsx & React-only LazyVersusMatchupSwitcher.tsx.
  assert.doesNotMatch(
    versusPageSrc,
    /import\s+(?!type\b)[^;]*from\s+['"]@\/components\/compare\/VersusMatchupSwitcher['"]/,
    'compare/[versus]/page.tsx must not statically import VersusMatchupSwitcher'
  );
  assert.match(
    versusPageSrc,
    /import\s+\{\s*LazyVersusMatchupSwitcher\s+as\s+VersusMatchupSwitcher\s*\}\s+from\s+['"]@\/components\/compare\/LazyVersusMatchupSwitcher['"];/,
    'compare/[versus]/page.tsx must alias LazyVersusMatchupSwitcher as VersusMatchupSwitcher'
  );
  // Code-split boundary for VersusInteractiveScoreboard (DOS/Rate#4019).
  const lazyScoreboardSrc = readFileSync(
    join(webSrcDir, 'components/compare/LazyVersusInteractiveScoreboard.tsx'),
    'utf8'
  );
  const scoreboardFacadeSrc = readFileSync(
    join(webSrcDir, 'components/compare/VersusScoreboardSsrFacade.tsx'),
    'utf8'
  );
  assert.doesNotMatch(
    versusPageSrc,
    /import\s+(?!type\b)[^;]*from\s+['"]@\/components\/compare\/VersusInteractiveScoreboard['"]/,
    'compare/[versus]/page.tsx must not statically import VersusInteractiveScoreboard'
  );
  assert.match(
    versusPageSrc,
    /import\s+\{\s*LazyVersusInteractiveScoreboard\s+as\s+VersusInteractiveScoreboard\s*\}\s+from\s+['"]@\/components\/compare\/LazyVersusInteractiveScoreboard['"];/,
    'compare/[versus]/page.tsx must alias LazyVersusInteractiveScoreboard as VersusInteractiveScoreboard'
  );
  assert.match(
    versusPageSrc,
    /import\s+VersusScoreboardSsrFacade\s+from\s+['"]@\/components\/compare\/VersusScoreboardSsrFacade['"];/,
    'compare/[versus]/page.tsx must import VersusScoreboardSsrFacade'
  );
  assert.match(
    versusPageSrc,
    /ssrFallback=\{\s*<VersusScoreboardSsrFacade/,
    'compare/[versus]/page.tsx must pass VersusScoreboardSsrFacade as ssrFallback'
  );
  assert.equal(
    /[\u2013\u2014]/.test(lazyScoreboardSrc),
    false,
    'LazyVersusInteractiveScoreboard.tsx must contain zero em-dashes or en-dashes'
  );
  assert.equal(
    /[\u2013\u2014]/.test(scoreboardFacadeSrc),
    false,
    'VersusScoreboardSsrFacade.tsx must contain zero em-dashes or en-dashes'
  );
  assert.equal(
    /^['"]use client['"];/m.test(scoreboardFacadeSrc),
    false,
    'VersusScoreboardSsrFacade.tsx must remain a pure Server Component'
  );
  assert.match(
    lazyScoreboardSrc,
    /^['"]use client['"];/,
    'LazyVersusInteractiveScoreboard.tsx must start with "use client"'
  );
  const lazyScoreboardRuntimeImports: string[] = [];
  for (const m of lazyScoreboardSrc.matchAll(
    /^import\s+(?!type\b)[^;]+?\s+from\s+['"]([^'"]+)['"];/gm
  )) {
    lazyScoreboardRuntimeImports.push(m[1]!);
  }
  assert.deepEqual(
    lazyScoreboardRuntimeImports,
    ['react', '@/lib/client-guards'],
    'LazyVersusInteractiveScoreboard.tsx must only runtime-import react and @/lib/client-guards'
  );
  assert.match(
    lazyScoreboardSrc,
    /React\.lazy\(/,
    'LazyVersusInteractiveScoreboard.tsx must use React.lazy'
  );
  assert.match(
    lazyScoreboardSrc,
    /import\(['"]\.\/VersusInteractiveScoreboard['"]\)/,
    'LazyVersusInteractiveScoreboard.tsx must dynamically import ./VersusInteractiveScoreboard'
  );
  assert.doesNotMatch(
    lazyScoreboardSrc,
    /from\s+['"]next\/dynamic['"]|import\(\s*['"]next\/dynamic['"]\s*\)/,
    'LazyVersusInteractiveScoreboard.tsx must not import next/dynamic'
  );
  assert.match(
    lazyScoreboardSrc,
    /getDerivedStateFromError/,
    'LazyVersusInteractiveScoreboard.tsx must include a local ErrorBoundary'
  );
  assert.match(
    lazySwitcherSrc,
    /^['"]use client['"];/,
    'LazyVersusMatchupSwitcher.tsx must start with "use client"'
  );
  const lazyRuntimeImports: string[] = [];
  for (const m of lazySwitcherSrc.matchAll(
    /^import\s+(?!type\b)[^;]+?\s+from\s+['"]([^'"]+)['"];/gm
  )) {
    lazyRuntimeImports.push(m[1]!);
  }
  assert.deepEqual(
    lazyRuntimeImports,
    ['react'],
    'LazyVersusMatchupSwitcher.tsx must keep strictly React-only runtime imports'
  );
  assert.match(
    lazySwitcherSrc,
    /import\s+type\s+VersusMatchupSwitcher\s+from\s+['"]\.\/VersusMatchupSwitcher['"];/,
    'LazyVersusMatchupSwitcher.tsx must keep VersusMatchupSwitcher type-only'
  );
  assert.match(
    lazySwitcherSrc,
    /React\.lazy\(/,
    'LazyVersusMatchupSwitcher.tsx must use React.lazy'
  );
  assert.match(
    lazySwitcherSrc,
    /import\(['"]\.\/VersusMatchupSwitcher['"]\)/,
    'LazyVersusMatchupSwitcher.tsx must dynamically import ./VersusMatchupSwitcher'
  );
  assert.doesNotMatch(
    lazySwitcherSrc,
    /from\s+['"]next\/dynamic['"]|import\(\s*['"]next\/dynamic['"]\s*\)/,
    'LazyVersusMatchupSwitcher.tsx must not import next/dynamic'
  );
  assert.match(
    lazySwitcherSrc,
    /getDerivedStateFromError/,
    'LazyVersusMatchupSwitcher.tsx must include a local ErrorBoundary'
  );

  // 8. Behavioral unit checks for LazyVersusMatchupSwitcher SSR facade & interaction replay.
  const {
    default: LazyVersusMatchupSwitcher,
    LazyVersusMatchupSwitcher: NamedLazyVersusMatchupSwitcher,
    createEmptyPendingSwitcherInteraction,
    observeVersusSwitcherFacadeInteraction,
    observeVersusSwitcherViewportMount,
    replayPendingSwitcherInteraction,
  } = await import('../../../../../components/compare/LazyVersusMatchupSwitcher');

  assert.equal(LazyVersusMatchupSwitcher, NamedLazyVersusMatchupSwitcher);

  const lazyWithChildrenHtml = renderToStaticMarkup(
    React.createElement(
      LazyVersusMatchupSwitcher,
      {
        currentSlugA: prodA.slug,
        currentSlugB: prodB.slug,
        categorySlug: 'smartphones',
        catalogCandidates: [prodA as never, prodB as never],
      },
      React.createElement(
        'div',
        {
          'data-testid': 'versus-matchup-switcher',
          'data-switching': 'false',
        },
        'Facade'
      )
    )
  );
  assert.ok(
    lazyWithChildrenHtml.includes('data-lazy-section="versus-matchup-switcher"')
  );
  assert.ok(
    lazyWithChildrenHtml.includes('data-testid="versus-matchup-switcher"')
  );
  assert.ok(lazyWithChildrenHtml.includes('data-switching="false"'));

  const lazyTooFewHtml = renderToStaticMarkup(
    React.createElement(LazyVersusMatchupSwitcher, {
      currentSlugA: prodA.slug,
      currentSlugB: prodB.slug,
      categorySlug: 'smartphones',
      catalogCandidates: [prodA as never],
    })
  );
  assert.equal(
    lazyTooFewHtml,
    '',
    'LazyVersusMatchupSwitcher renders nothing with fewer than 2 candidates'
  );

  // Facade interaction capture & replay (selectOption -> submit click).
  const listeners = new Map<string, Set<EventListener>>();
  const selectAStub = {
    tagName: 'SELECT',
    value: prodA.slug,
    options: [
      { value: prodA.slug },
      { value: prodB.slug },
      { value: 'pixel-9-pro' },
    ],
    getAttribute: (name: string) =>
      name === 'data-versus-select' ? 'a' : null,
    dispatchEvent: () => true,
  };
  let selectBDispatched = 0;
  const selectBStub = {
    tagName: 'SELECT',
    value: prodB.slug,
    options: [
      { value: prodA.slug },
      { value: prodB.slug },
      { value: 'pixel-9-pro' },
    ],
    getAttribute: (name: string) =>
      name === 'data-versus-select' ? 'b' : null,
    dispatchEvent: (ev: Event) => {
      if (ev.type === 'change') selectBDispatched += 1;
      return true;
    },
  };
  let submitClicks = 0;
  const submitBtnStub = {
    tagName: 'BUTTON',
    disabled: false,
    getAttribute: (name: string) => (name === 'type' ? 'submit' : null),
    closest: () => null,
    click: () => {
      submitClicks += 1;
    },
  };
  const fakeContainer = {
    isConnected: true,
    addEventListener(type: string, fn: EventListener) {
      if (!listeners.has(type)) listeners.set(type, new Set());
      listeners.get(type)!.add(fn);
    },
    removeEventListener(type: string, fn: EventListener) {
      listeners.get(type)?.delete(fn);
    },
    querySelectorAll(sel: string) {
      return sel === 'select' ? [selectAStub, selectBStub] : [];
    },
    querySelector(sel: string) {
      return sel === 'button[type="submit"]' ? submitBtnStub : null;
    },
  } as unknown as HTMLElement;

  const pending = createEmptyPendingSwitcherInteraction();
  let mountCalls = 0;
  let preloadCalls = 0;
  const selectedLog: Array<[string, string]> = [];
  const stopFacade = observeVersusSwitcherFacadeInteraction(fakeContainer, {
    pending,
    onPreload: () => {
      preloadCalls += 1;
    },
    onMount: () => {
      mountCalls += 1;
    },
    onSelectionChange: (role, val) => {
      selectedLog.push([role, val]);
    },
  });

  // Simulate selectB.selectOption('pixel-9-pro') on the SSR facade.
  selectBStub.value = 'pixel-9-pro';
  for (const fn of listeners.get('change') ?? []) {
    fn({ target: selectBStub } as unknown as Event);
  }
  assert.equal(pending.selectB, 'pixel-9-pro');
  assert.deepEqual(selectedLog, [['b', 'pixel-9-pro']]);
  assert.equal(mountCalls, 1);

  // Simulate submit click while chunk is still loading.
  let prevented = false;
  for (const fn of listeners.get('click') ?? []) {
    fn({
      target: submitBtnStub,
      preventDefault: () => {
        prevented = true;
      },
    } as unknown as Event);
  }
  assert.equal(prevented, true);
  assert.equal(pending.submit, true);
  assert.equal(mountCalls, 2);
  assert.equal(preloadCalls, 0);
  stopFacade();

  // Simulate hydrated DOM resetting selectB to initial prodB before replay.
  selectBStub.value = prodB.slug;
  const cancelReplay = replayPendingSwitcherInteraction(fakeContainer, pending);
  assert.equal(selectBStub.value, 'pixel-9-pro');
  assert.equal(selectBDispatched, 1);
  assert.equal(pending.selectB, null);
  assert.equal(pending.submit, false);
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(submitClicks, 1);
  cancelReplay();

  // Regression (#3984): clicking a native <select> on the SSR facade must hold
  // commit (only preloading) so the native dropdown stays open until change/blur.
  const holdListeners = new Map<string, Set<EventListener>>();
  const holdContainer = {
    isConnected: true,
    contains: () => false,
    addEventListener(type: string, fn: EventListener) {
      if (!holdListeners.has(type)) holdListeners.set(type, new Set());
      holdListeners.get(type)!.add(fn);
    },
    removeEventListener(type: string, fn: EventListener) {
      holdListeners.get(type)?.delete(fn);
    },
    querySelectorAll(sel: string) {
      return sel === 'select' ? [selectAStub, selectBStub] : [];
    },
    querySelector(sel: string) {
      return sel === 'button[type="submit"]' ? submitBtnStub : null;
    },
  } as unknown as HTMLElement;
  const holdPending = createEmptyPendingSwitcherInteraction();
  const holdTransitions: boolean[] = [];
  let holdPreloads = 0;
  let holdMounts = 0;
  const stopHoldFacade = observeVersusSwitcherFacadeInteraction(holdContainer, {
    pending: holdPending,
    onPreload: () => {
      holdPreloads += 1;
    },
    onMount: () => {
      holdMounts += 1;
    },
    onPointerDownChange: (active) => {
      holdTransitions.push(active);
    },
  });
  for (const fn of holdListeners.get('pointerdown') ?? []) {
    fn({ target: selectBStub } as unknown as Event);
  }
  for (const fn of holdListeners.get('click') ?? []) {
    fn({ target: selectBStub } as unknown as Event);
  }
  assert.equal(holdPreloads, 2);
  assert.equal(
    holdMounts,
    0,
    'Opening native <select> must preload without unmounting the facade'
  );
  assert.deepEqual(holdTransitions, [true]);
  for (const fn of holdListeners.get('focusout') ?? []) {
    fn({ target: selectBStub, relatedTarget: null } as unknown as Event);
  }
  assert.deepEqual(holdTransitions, [true, false]);
  stopHoldFacade();

  // Regression (#3984): replay skips disabled options on selectB so duplicate
  // selections do not trigger no-op change events.
  const disabledSelectBStub = {
    tagName: 'SELECT',
    value: prodB.slug,
    options: [
      { value: prodA.slug, disabled: true },
      { value: prodB.slug, disabled: false },
      { value: 'pixel-9-pro', disabled: false },
    ],
    getAttribute: (name: string) =>
      name === 'data-versus-select' ? 'b' : null,
    dispatchEvent: () => {
      throw new Error('Must not dispatch change for a disabled option');
    },
  };
  const disabledContainer = {
    isConnected: true,
    querySelectorAll(sel: string) {
      return sel === 'select' ? [selectAStub, disabledSelectBStub] : [];
    },
    querySelector() {
      return null;
    },
  } as unknown as HTMLElement;
  const disabledPending = createEmptyPendingSwitcherInteraction();
  disabledPending.selectB = prodA.slug;
  const cancelDisabledReplay = replayPendingSwitcherInteraction(
    disabledContainer,
    disabledPending
  );
  assert.equal(disabledSelectBStub.value, prodB.slug);
  cancelDisabledReplay();

  // Viewport mount falls back cleanly when IntersectionObserver is unavailable.
  const origIoDesc = Object.getOwnPropertyDescriptor(
    globalThis,
    'IntersectionObserver'
  );
  try {
    Object.defineProperty(globalThis, 'IntersectionObserver', {
      configurable: true,
      writable: true,
      value: undefined,
    });
    let ioFallbackMounts = 0;
    const stopIo = observeVersusSwitcherViewportMount({} as Element, () => {
      ioFallbackMounts += 1;
    });
    assert.equal(ioFallbackMounts, 1);
    stopIo();
  } finally {
    if (origIoDesc) {
      Object.defineProperty(globalThis, 'IntersectionObserver', origIoDesc);
    } else {
      delete (globalThis as Record<string, unknown>).IntersectionObserver;
    }
  }

  console.warn('versus-page-bootstrap-prune.test.ts passed');
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
