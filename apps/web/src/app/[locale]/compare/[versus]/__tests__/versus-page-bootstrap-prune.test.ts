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
import csMessages from '../../../../../../locales/cs.json';
import enMessages from '../../../../../../locales/en.json';
import viMessages from '../../../../../../locales/vi.json';
import StarRating from '../../../../../components/elementary/StarRating';
import { expertScore10ToStars5 } from '../../../../../lib/rating-display';

const testDir = dirname(fileURLToPath(import.meta.url));
const webSrcDir = join(testDir, '..', '..', '..', '..', '..');

const LOCALES = ['vi', 'en', 'cs'] as const;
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
  return locale === 'vi'
    ? viMessages
    : locale === 'en'
      ? enMessages
      : csMessages;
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
    '@source "../../app/[locale]/compare/[versus]/page.tsx";',
    '@source "../../app/[locale]/components/page-shell.tsx";',
    '@source "../../app/[locale]/components/back-to-top.tsx";',
    '@source "../../components/compare/CompareTraySkipLink.tsx";',
    '@source "../../components/elementary/StarRating.tsx";',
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

  // 2. Verify bootstrap.scss omits images and full helpers, keeping only helpers/text-truncation.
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
  assert.ok(
    bootstrapScss.includes("@import 'bootstrap/scss/helpers/text-truncation';"),
    'bootstrap.scss must keep bootstrap/scss/helpers/text-truncation for CompareWorkspace'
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
    const expectedRating = locale === 'cs' ? '4,7' : '4.7';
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
    if (req === '@/components/providers/ClientMessages') {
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
    if (req === '@/components/compare/VersusInteractiveScoreboard') {
      return {
        __esModule: true,
        default: () =>
          React.createElement('div', {
            'data-testid': 'versus-scoreboard-stub',
          }),
      };
    }
    if (req === '@/components/compare/VersusMatchupSwitcher') {
      return {
        __esModule: true,
        default: () =>
          React.createElement('div', {
            'data-testid': 'versus-switcher-stub',
          }),
      };
    }
    if (req === '@/components/compare/CompareWorkspace') {
      return {
        __esModule: true,
        default: () =>
          React.createElement('div', {
            'data-testid': 'compare-workspace-stub',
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
        html.includes('data-testid="versus-switcher-stub"'),
        `${locale}: renders VersusMatchupSwitcher`
      );
      assert.ok(
        html.includes('data-testid="compare-workspace-stub"'),
        `${locale}: renders CompareWorkspace`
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

  console.warn('versus-page-bootstrap-prune.test.ts passed');
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
