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
import { PathnameContext } from 'next/dist/shared/lib/hooks-client-context.shared-runtime';
import csMessages from '../../../../locales/cs.json';
import enMessages from '../../../../locales/en.json';
import viMessages from '../../../../locales/vi.json';
import { pickClientMessages } from '../../../lib/client-messages';
import type { ItemCatalogRow } from '../../../lib/item-directory';
import { scoreMasterProductForLeaderboard } from '../../../lib/leaderboard-engine';
import LeaderboardExplorer, {
  buildHubPreviewCompareEntries,
  hasAuthenticLeaderboardUserRating,
  isLeaderboardEntryEligibleForCriterion,
  resolveCriteriaToneClass,
  resolveLeaderboardCompareEntries,
  resolveLeaderboardUserEmptyCopy,
} from '../LeaderboardExplorer';
import { buildLeaderboardHubPreviews } from '../../../server/rate/leaderboard-rows';

const testDir = dirname(fileURLToPath(import.meta.url));
const webSrcDir = join(testDir, '..', '..', '..');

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
  bfcacheId: 'test-leaderboard-explorer-tailwind',
};

const LEGACY_BOOTSTRAP_PATTERNS: ReadonlyArray<readonly [string, RegExp]> = [
  [
    'btn / btn-*',
    /(?:^|\s)btn(?:-(?:primary|secondary|success|danger|warning|info|light|dark|outline-\w+|sm|lg))?(?=\s|$)/,
  ],
  ['progress / progress-bar', /(?:^|\s)progress(?:-bar)?(?=\s|$)/],
  [
    'badge / card-body / rate-card / alert / input-group*',
    /(?:^|\s)(?:badge(?:-(?:pill))?|card(?:-(?:body|header|footer))?|rate-card|alert(?:-(?:light|danger|success|warning|info))?|input-group(?:-text|-sm|-lg)?)(?=\s|$)/,
  ],
  [
    'form-control / form-select / form-label',
    /\bform-(?:control|select(?:-sm|-lg)?|label|check-input)\b/,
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
    'flex-column / flex-grow-1 / flex-shrink-0 / justify-content-* / align-items-*',
    /\b(?:flex-column|flex-md-column|flex-grow-1|flex-shrink-0|justify-content-[\w-]+|align-items-[\w-]+)\b/,
  ],
  [
    'bg-light / bg-white / bg-dark / bg-warning / bg-opacity-*',
    /\bbg-(?:light|white|dark|primary|danger|success|warning|opacity-\d+)\b/,
  ],
  [
    'text-dark / text-muted / text-secondary / text-white* / text-wrap / text-truncate / text-decoration-*',
    /\btext-(?:dark|muted|secondary|light|white(?:-50)?|primary|danger|success|warning|info|wrap|truncate|uppercase|start|end|md-end|decoration-(?:none|line-through))\b/,
  ],
  [
    'mw-100 / w-100 / h-100 / rounded-* / shadow-sm',
    /\b(?:mw-100|w-100|h-100|rounded-(?:circle|pill|3|4)|shadow-sm)\b/,
  ],
  [
    'Bootstrap spacing / heading / font / border utilities',
    /(?:^|\s)(?:fw-(?:bold|semibold|medium|normal)|h[1-6]|fs-[1-6]|small|lh-sm|ms-(?:auto|[0-5])|me-[0-5]|pe-[0-5]|ps-[0-5]|pt-[0-5]|pb-[0-5]|py-[0-5]|px-[0-5]|p-[0-5]|p-(?:md|lg)-[0-5]|mb-[0-5]|mt-[0-5]|my-[0-5]|border|border-top|border-bottom|border-start-0|border-end-0|border-secondary|border-opacity-\d+)(?=\s|$)/,
  ],
];

const SOURCE_AMBIGUOUS_BOOTSTRAP_PATTERNS: ReadonlyArray<
  readonly [string, RegExp]
> = [
  ...LEGACY_BOOTSTRAP_PATTERNS,
  ['Bootstrap gap-* utility', /(?:^|\s)gap-[1-5](?=\s|$)/],
];

function fullMessages(locale: Locale) {
  return locale === 'en'
    ? enMessages
    : locale === 'cs'
      ? csMessages
      : viMessages;
}

function extractHtmlClasses(html: string): string[] {
  const classes: string[] = [];
  for (const m of html.matchAll(/\bclass="([^"]*)"/g)) {
    const rawCls = m[1] ?? '';
    // CompareQuickToggle is an out-of-scope child component not migrated in #2355.
    if (
      rawCls === 'd-inline-flex align-items-center flex-wrap gap-1' ||
      rawCls === 'd-inline-flex align-items-center gap-1'
    ) {
      continue;
    }
    classes.push(rawCls);
  }
  return classes;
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

function findTagOpenings(src: string, prefix: string): string[] {
  const out: string[] = [];
  let cursor = 0;
  while (cursor < src.length) {
    const start = src.indexOf(prefix, cursor);
    if (start === -1) break;
    const end = src.indexOf('>', start + prefix.length);
    if (end === -1) break;
    out.push(src.slice(start, end + 1));
    cursor = end + 1;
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

function assertFiveStarRule(html: string, contextLabel: string) {
  const visible = stripTagContent(stripTagContent(html, 'script'), 'svg');
  assert.equal(
    /\d\s*\/\s*10(?![0-9])/.test(visible),
    false,
    `${contextLabel}: rendered HTML must never expose /10 scores`
  );
}

function parseHexRgb(hex: string): [number, number, number] {
  const clean = hex.replace('#', '');
  return [
    Number.parseInt(clean.slice(0, 2), 16),
    Number.parseInt(clean.slice(2, 4), 16),
    Number.parseInt(clean.slice(4, 6), 16),
  ];
}

function relativeLuminance([r, g, b]: [number, number, number]): number {
  const channel = (c: number) => {
    const s = c / 255;
    return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * channel(r) + 0.7152 * channel(g) + 0.0722 * channel(b);
}

function contrastRatio(
  fg: [number, number, number],
  bg: [number, number, number]
): number {
  const [hi, lo] = [relativeLuminance(fg), relativeLuminance(bg)].sort(
    (a, b) => b - a
  );
  return (hi! + 0.05) / (lo! + 0.05);
}

function renderExplorer(
  locale: Locale,
  props: React.ComponentProps<typeof LeaderboardExplorer>
): string {
  return renderToStaticMarkup(
    React.createElement(
      AppRouterContext.Provider,
      { value: mockRouter },
      React.createElement(
        PathnameContext.Provider,
        { value: '/leaderboard' },
        React.createElement(
          IntlProvider,
          {
            locale,
            messages: pickClientMessages(
              fullMessages(locale) as unknown as Record<string, unknown>,
              'leaderboard'
            ),
            timeZone: 'Asia/Ho_Chi_Minh',
          },
          React.createElement(LeaderboardExplorer, props)
        )
      )
    )
  );
}

async function main() {
  console.warn(
    'Running LeaderboardExplorer Tailwind CSS v4 suite (DOS/Rate#2355)...'
  );

  // 1. @source registration in tailwind.css + progress pruning in bootstrap.scss/style.scss
  const tailwindSrc = readFileSync(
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
      tailwindSrc.includes(expectedSource),
      `tailwind.css must include ${expectedSource}`
    );
  }

  const bootstrapScss = readFileSync(
    join(webSrcDir, 'app/style/scss/bootstrap.scss'),
    'utf8'
  );
  assert.equal(
    bootstrapScss.includes("@import 'bootstrap/scss/progress';"),
    false,
    "bootstrap.scss must omit @import 'bootstrap/scss/progress';"
  );

  const styleScss = readFileSync(
    join(webSrcDir, 'app/style/scss/style.scss'),
    'utf8'
  );
  assert.doesNotMatch(
    styleScss,
    /\.progress(?:-bar)?\b/,
    'style.scss must omit dead .progress / .progress-bar rules'
  );

  // 2. Source-level guards: zero dashes, zero legacy Bootstrap, zero bg-card / border-input,
  //    zero text-fg-muted! on bg-elevated, heading/paragraph ! overrides, aria-hidden icons,
  //    and rank-3 badge contrast preservation (#2305 / #2314).
  const explorerSrc = readFileSync(
    join(webSrcDir, 'components/leaderboard/LeaderboardExplorer.tsx'),
    'utf8'
  );
  const selfSrc = readFileSync(fileURLToPath(import.meta.url), 'utf8');

  for (const [label, src] of [
    ['LeaderboardExplorer.tsx', explorerSrc],
    ['leaderboard-explorer-tailwind.test.ts', selfSrc],
  ] as const) {
    assert.equal(
      /[\u2013\u2014]|&[mn]dash;/i.test(src),
      false,
      `${label} must contain zero em-dashes, en-dashes, or HTML dash entities`
    );
  }

  const codeOnly = explorerSrc
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/\/\/.*$/gm, '');
  assert.equal(
    /\bbg-card\b|\bborder-input\b/.test(codeOnly),
    false,
    'LeaderboardExplorer.tsx must not use bg-card or unguarded border-input'
  );
  assert.equal(
    /(?:^|[\s"'`])text-fg-muted!/.test(codeOnly),
    false,
    'LeaderboardExplorer.tsx must not use standalone text-fg-muted! (use text-fg-secondary! on bg-elevated)'
  );

  assertNoLegacyBootstrap(
    extractSourceClassStrings(explorerSrc),
    'LeaderboardExplorer.tsx source',
    SOURCE_AMBIGUOUS_BOOTSTRAP_PATTERNS
  );

  for (const expectedOverride of [
    'min-h-[44px] pl-[36px] placeholder:text-fg-muted! sm:min-h-9',
    'focus-visible:outline-none!',
    'mt-[0px]! mb-[16px]! text-[13px]! leading-[1.5]! text-fg-secondary!',
    'm-[0px]! text-[20px]! leading-[1.35]! font-bold! text-fg-primary!',
    'm-[0px]! mb-[4px]! text-[16px]! leading-[1.35]! font-bold! text-fg-primary!',
    'm-[0px]! text-[16px]! leading-[1.35]! font-bold! text-fg-primary!',
    'm-[0px]! flex items-center gap-[8px] text-[18px]! leading-[1.35]! font-bold! text-fg-primary!',
    'bg-[var(--rate-glass-bg)]!',
  ]) {
    assert.ok(
      explorerSrc.includes(expectedOverride),
      `LeaderboardExplorer.tsx must include style.scss override ${expectedOverride}`
    );
  }

  const decorativeIconTags = findTagOpenings(explorerSrc, '<LeaderboardIcon');
  assert.ok(
    decorativeIconTags.length >= 14,
    'LeaderboardExplorer.tsx must render decorative LeaderboardIcon icons'
  );
  for (const tag of decorativeIconTags) {
    assert.match(
      tag,
      /\baria-hidden="true"/,
      `Decorative icon ${tag} must carry aria-hidden="true"`
    );
  }

  // Rank-3 badge contrast (#2305 / #2314)
  assert.ok(
    explorerSrc.includes('linear-gradient(135deg, #c2410c 0%, #9a3412 100%)') &&
      explorerSrc.includes("color: '#ffffff'"),
    'LeaderboardExplorer.tsx must preserve #2314 rank-3 badge gradient and white text'
  );
  for (const stopHex of ['#c2410c', '#9a3412'] as const) {
    const ratio = contrastRatio(parseHexRgb('#ffffff'), parseHexRgb(stopHex));
    assert.ok(
      ratio >= 4.5,
      `Rank-3 white text on ${stopHex} must reach >= 4.5:1 (got ${ratio.toFixed(2)}:1)`
    );
  }

  // 3. SSR checks across vi / en / cs with retail podium + criteria + 1v1 showdowns + rows.
  const retailProducts: ItemCatalogRow[] = [
    {
      id: 'sm-1',
      slug: 'iphone-16-pro-max-256gb',
      item_slug: 'iphone-16-pro-max',
      name: 'iPhone 16 Pro Max 256GB',
      brand: 'Apple',
      category: 'smartphones',
      metadata: { category_slug: 'smartphones' },
      min_price: 28_990_000,
      max_price: 33_990_000,
      rating_score: 4.9,
      user_rating_weighted: 4.9,
      expert_rating: 9.4,
      authentic_review_count: 120,
      total_reviews: 125,
      merchant_count: 6,
      key_specs: {
        chip: 'A18 Pro',
        ram: '8GB',
        storage: '256GB',
        battery: '4685mAh',
      },
      criteria_scores: {
        performance: { score: 4.9, writers: 12 },
        camera: { score: 4.8, writers: 12 },
        battery: { score: 4.7, writers: 12 },
        display: { score: 4.9, writers: 12 },
        value: { score: 4.3, writers: 12 },
      },
      expert_criteria_scores: {
        screen: 4.9,
        performance: 4.9,
        camera: 4.8,
        battery: 4.7,
        value: 4.3,
      },
    } as unknown as ItemCatalogRow,
    {
      id: 'sm-2',
      slug: 'samsung-galaxy-s25-ultra-256gb',
      item_slug: 'samsung-galaxy-s25-ultra',
      name: 'Samsung Galaxy S25 Ultra 256GB',
      brand: 'Samsung',
      category: 'smartphones',
      metadata: { category_slug: 'smartphones' },
      min_price: 26_490_000,
      max_price: 31_990_000,
      rating_score: 4.8,
      user_rating_weighted: 4.8,
      expert_rating: 9.2,
      authentic_review_count: 95,
      total_reviews: 100,
      merchant_count: 5,
      key_specs: { chip: 'Snapdragon 8 Elite', ram: '12GB', storage: '256GB' },
      criteria_scores: {
        performance: { score: 4.8, writers: 12 },
        camera: { score: 4.9, writers: 12 },
        battery: { score: 4.6, writers: 12 },
        display: { score: 4.9, writers: 12 },
        value: { score: 4.4, writers: 12 },
      },
      expert_criteria_scores: {
        screen: 4.9,
        performance: 4.8,
        camera: 4.9,
        battery: 4.6,
        value: 4.4,
      },
    } as unknown as ItemCatalogRow,
    {
      id: 'sm-3',
      slug: 'xiaomi-15-ultra-512gb',
      item_slug: 'xiaomi-15-ultra',
      name: 'Xiaomi 15 Ultra 512GB',
      brand: 'Xiaomi',
      category: 'smartphones',
      metadata: { category_slug: 'smartphones' },
      min_price: 24_990_000,
      max_price: 28_990_000,
      rating_score: 4.7,
      user_rating_weighted: 4.7,
      expert_rating: 9.0,
      authentic_review_count: 60,
      total_reviews: 64,
      merchant_count: 4,
      key_specs: { chip: 'Snapdragon 8 Elite', ram: '16GB', storage: '512GB' },
      criteria_scores: {
        performance: { score: 4.7, writers: 12 },
        camera: { score: 4.9, writers: 12 },
        battery: { score: 4.7, writers: 12 },
        display: { score: 4.8, writers: 12 },
        value: { score: 4.6, writers: 12 },
      },
      expert_criteria_scores: {
        screen: 4.8,
        performance: 4.7,
        camera: 4.9,
        battery: 4.7,
        value: 4.6,
      },
    } as unknown as ItemCatalogRow,
    {
      id: 'sm-4',
      slug: 'oppo-find-x8-pro-256gb',
      item_slug: 'oppo-find-x8-pro',
      name: 'OPPO Find X8 Pro 256GB',
      brand: 'OPPO',
      category: 'smartphones',
      metadata: { category_slug: 'smartphones' },
      min_price: 21_990_000,
      max_price: 24_990_000,
      rating_score: 4.5,
      user_rating_weighted: 4.5,
      expert_rating: 8.6,
      authentic_review_count: 40,
      total_reviews: 42,
      merchant_count: 3,
      key_specs: { chip: 'Dimensity 9400', ram: '12GB', storage: '256GB' },
      criteria_scores: {
        performance: { score: 4.6, writers: 12 },
        camera: { score: 4.7, writers: 12 },
        battery: { score: 4.8, writers: 12 },
        display: { score: 4.6, writers: 12 },
        value: { score: 4.5, writers: 12 },
      },
      expert_criteria_scores: {
        screen: 4.6,
        performance: 4.6,
        camera: 4.7,
        battery: 4.8,
        value: 4.5,
      },
    } as unknown as ItemCatalogRow,
  ];

  const categoryCounts = {
    smartphones: 4,
    laptops: 2,
    'real-estate-developers': 2,
  };

  for (const locale of LOCALES) {
    const html = renderExplorer(locale, {
      products: retailProducts,
      categoryCounts,
      locale,
      initialCategory: 'smartphones',
      initialWeightMode: 'gaming',
      initialShowWeightSliders: true,
    });

    for (const expectedHook of [
      'data-slot="card"',
      'data-slot="badge"',
      'data-slot="button"',
      'data-slot="input"',
      'data-slot="link"',
      'rate-scoreboard-dark',
      'rate-eyebrow',
      'rate-spec-pill',
      'rate-tap-link',
      'data-testid="copy-leaderboard-md-btn"',
      'data-testid="download-leaderboard-csv-btn"',
      'data-testid="download-leaderboard-json-btn"',
      'data-testid="leaderboard-weights-bar"',
      'data-testid="leaderboard-1v1-go-btn"',
      'data-testid="leaderboard-podium-custom-label"',
      'data-testid="leaderboard-podium-official-label"',
      'data-testid="leaderboard-podium-price"',
      'data-testid="leaderboard-row-official-label"',
      'data-testid="leaderboard-row-price-footer"',
      'linear-gradient(135deg, #c2410c 0%, #9a3412 100%)',
      '#4',
    ]) {
      assert.ok(
        html.includes(expectedHook),
        `${locale}: LeaderboardExplorer SSR HTML must include ${expectedHook}`
      );
    }

    assertNoLegacyBootstrap(
      extractHtmlClasses(html),
      `${locale}: LeaderboardExplorer SSR`
    );
    assertFiveStarRule(html, `${locale}: LeaderboardExplorer SSR`);

    // Loading state + non-retail category
    const loadingHtml = renderExplorer(locale, {
      products: [],
      categoryCounts,
      locale,
      initialCategory: 'real-estate-developers',
    });
    assert.ok(
      loadingHtml.includes('data-testid="leaderboard-category-loading"'),
      `${locale}: empty non-retail state must render loading status`
    );
    assertNoLegacyBootstrap(
      extractHtmlClasses(loadingHtml),
      `${locale}: LeaderboardExplorer loading SSR`
    );
    assertFiveStarRule(
      loadingHtml,
      `${locale}: LeaderboardExplorer loading SSR`
    );
  }

  // 4. UI polish & v5.3 Multi-Leaderboard Hub assertions (DOS/Rate#3398, #3464):
  //    searchable grouped CategoryPickerPopover, primary active criterion,
  //    single-row desktop filter bar + seamless select, truncated spec pills,
  //    unboxed center score block when no criteria are shown, and clean Hub SSR.
  const pickerSrc = readFileSync(
    join(webSrcDir, 'components/leaderboard/CategoryPickerPopover.tsx'),
    'utf8'
  );
  assert.equal(
    /[\u2013\u2014]|&[mn]dash;/i.test(pickerSrc),
    false,
    'CategoryPickerPopover.tsx must contain zero em-dashes, en-dashes, or HTML dash entities'
  );
  assertNoLegacyBootstrap(
    extractSourceClassStrings(pickerSrc),
    'CategoryPickerPopover.tsx source',
    SOURCE_AMBIGUOUS_BOOTSTRAP_PATTERNS
  );

  for (const expectedPolish of [
    'CategoryPickerPopover',
    'data-testid="leaderboard-hub-view"',
    'data-testid="leaderboard-back-to-hub"',
    'md:col-span-2 lg:col-span-4',
    'lg:col-span-5',
    'whitespace-nowrap px-2.5',
    'min-h-[44px] w-full min-w-0 border-0 bg-surface',
    'rate-spec-pill max-w-[260px] truncate',
    'rate-spec-pill rate-tabular max-w-[260px] truncate',
  ]) {
    assert.ok(
      explorerSrc.includes(expectedPolish),
      `LeaderboardExplorer.tsx must include #3398/#3464 class/pattern: ${expectedPolish}`
    );
  }

  // Hub default SSR check across vi / en / cs
  const sampleHubPreviews = [
    {
      slug: 'smartphones' as const,
      totalCount: 4,
      viewCount: 42_800,
      activityScore: 500,
      items: [
        {
          id: 'sm-1',
          slug: 'iphone-16-pro-max-256gb',
          name: 'iPhone 16 Pro Max 256GB',
          brand: 'Apple',
          productHref: '/smartphones/iphone-16-pro-max-256gb',
          thumbnail: '/img/devices/apple-iphone-16-pro-max-256gb.jpg',
          userScore5: 4.9,
          expertScore10: 9.4,
          authenticCount: 120,
          priceText: '28.990.000 ₫',
        },
        {
          id: 'sm-2',
          slug: 'samsung-galaxy-s25-ultra-256gb',
          name: 'Samsung Galaxy S25 Ultra 256GB',
          brand: 'Samsung',
          productHref: '/smartphones/samsung-galaxy-s25-ultra-256gb',
          thumbnail: '/img/devices/samsung-galaxy-s25-ultra-256gb.jpg',
          userScore5: 4.8,
          expertScore10: null,
          authenticCount: 95,
          priceText: '26.490.000 ₫',
        },
      ],
    },
  ];
  for (const locale of LOCALES) {
    const hubHtml = renderExplorer(locale, {
      products: retailProducts,
      categoryCounts,
      hubPreviews: sampleHubPreviews,
      initialView: 'hub',
      locale,
    });
    for (const hook of [
      'data-testid="leaderboard-hub-view"',
      'data-testid="leaderboard-hub-grid"',
      'data-testid="hub-card-smartphones"',
      'data-testid="hub-open-smartphones"',
      'data-testid="category-picker-trigger"',
      'data-testid="category-picker-inline-hub"',
      'aria-pressed="true"',
      'aria-pressed="false"',
      'loading="lazy"',
      '<h3',
      'role="group"',
      'iPhone 16 Pro Max 256GB',
    ]) {
      assert.ok(
        hubHtml.includes(hook),
        `${locale}: Hub SSR HTML must include ${hook}`
      );
    }
    assert.equal(
      hubHtml.includes('Chuyên gia: chưa có'),
      false,
      `${locale}: Hub SSR must never render empty expert pill`
    );
    assertFiveStarRule(hubHtml, `${locale}: Hub SSR`);
  }

  const viHtmlWithCriteria = renderExplorer('vi', {
    products: retailProducts,
    categoryCounts,
    locale: 'vi',
    initialCategory: 'smartphones',
  });
  assert.ok(
    viHtmlWithCriteria.includes('title="A18 Pro"') &&
      viHtmlWithCriteria.includes('title="4685mAh"'),
    'Truncated chip and battery spec pills must carry full text in title attribute'
  );
  assert.ok(
    viHtmlWithCriteria.includes('rate-stars-icons is-single'),
    'Podium and row criteria must render compact single-star tiles'
  );
  assert.equal(
    viHtmlWithCriteria.includes(
      'rounded-[10px] border-[1px] border-solid border-border-subtle bg-elevated px-[12px] py-[8px]'
    ),
    false,
    'Rows with criteria must render flat without nested bordered boxes'
  );
  assert.equal(
    viHtmlWithCriteria.includes('bg-ink-warning'),
    false,
    'Podium criteria bars must not hardcode glaring solid yellow bg-ink-warning'
  );

  // Trustpilot 5-tier criteria tone resolution
  const tExcellent = resolveCriteriaToneClass(4.5);
  const tGreat = resolveCriteriaToneClass(4.0);
  const tAverage = resolveCriteriaToneClass(3.5);
  const tPoor = resolveCriteriaToneClass(2.2);
  const tBad = resolveCriteriaToneClass(1.4);
  assert.equal(resolveCriteriaToneClass(null), '');
  assert.equal(resolveCriteriaToneClass(0), '');
  assert.equal(
    new Set([tExcellent, tGreat, tAverage, tPoor, tBad]).size,
    5,
    'resolveCriteriaToneClass must map scores to 5 distinct Trustpilot tier classes'
  );

  // Empty thumbnail must stay empty (never hardcoded iPhone fallback)
  const noThumbScored = scoreMasterProductForLeaderboard({
    id: 'telecom-1',
    slug: 'viettel-telecom',
    name: 'Viettel Telecom',
    brand: 'Viettel',
    category_id: 'telecom-providers',
    thumbnail: null,
    images: [],
  } as unknown as ItemCatalogRow);
  assert.equal(
    noThumbScored.thumbnail,
    '',
    'scoreMasterProductForLeaderboard must return empty string instead of hardcoded iPhone photo when thumbnail is missing'
  );

  // Expert-only items must not print "chưa có" next to expert badge on Hub or Podium
  const expertOnlyHubHtml = renderExplorer('vi', {
    products: [],
    categoryCounts: { 'telecom-providers': 2 },
    hubPreviews: [
      {
        slug: 'telecom-providers',
        totalCount: 2,
        viewCount: 0,
        activityScore: 10,
        items: [
          {
            id: 'telecom-1',
            slug: 'viettel-telecom',
            name: 'Viettel Telecom',
            brand: 'Viettel',
            productHref: '/telecom-providers/viettel-telecom',
            thumbnail: '',
            userScore5: 0,
            authenticCount: 0,
            expertScore10: 8.0,
            priceText: null,
          },
        ],
      },
    ],
    locale: 'vi',
  });
  assert.equal(
    expertOnlyHubHtml.includes('>chưa có<'),
    false,
    'Expert-only Hub row must not show empty user "chưa có" next to expert badge'
  );

  const noCriteriaProducts: ItemCatalogRow[] = retailProducts.map((p) => ({
    ...p,
    criteria_scores: {},
    expert_criteria_scores: {},
  })) as unknown as ItemCatalogRow[];
  const viHtmlNoCriteria = renderExplorer('vi', {
    products: noCriteriaProducts,
    categoryCounts,
    locale: 'vi',
    initialCategory: 'smartphones',
  });
  assert.equal(
    viHtmlNoCriteria.includes(
      'rounded-[10px] border-[1px] border-solid border-border-subtle bg-elevated px-[12px] py-[8px]'
    ),
    false,
    'Rows without criteria must omit any nested elevated criteria box'
  );

  // 5. V5 Leaderboard visual upgrade assertions (DOS/Rate#3724):
  //    podium Rank 1 highlight (is-rank-1), side-by-side dual 5-star badges
  //    (respecting 0 authentic reviews per #3518), adaptive Compare Top 3/2 CTA
  //    (Hub + Detail), 2-column desktop Hub grid, and opaque CategoryPickerPopover.
  assert.equal(hasAuthenticLeaderboardUserRating(4.8, 12), true);
  assert.equal(hasAuthenticLeaderboardUserRating(4.8, 0), false);
  assert.equal(hasAuthenticLeaderboardUserRating(0, 12), false);
  assert.equal(hasAuthenticLeaderboardUserRating(null, 12), false);
  assert.equal(hasAuthenticLeaderboardUserRating(4.5, -1), false);
  assert.equal(hasAuthenticLeaderboardUserRating(Number.NaN, 10), false);

  const hubCompareEntries = buildHubPreviewCompareEntries({
    items: [
      {
        id: 'h1',
        slug: 'iphone-16-pro-max-256gb',
        itemSlug: 'iphone-16-pro-max',
        name: 'iPhone 16 Pro Max',
        brand: 'Apple',
        productHref: '/smartphones/iphone-16-pro-max',
        thumbnail: '',
        userScore5: 4.9,
        expertScore10: 9.4,
        authenticCount: 120,
        priceText: null,
      },
      {
        id: 'h2',
        slug: 'galaxy-s25-ultra-256gb',
        itemSlug: 'galaxy-s25-ultra',
        name: 'Galaxy S25 Ultra',
        brand: 'Samsung',
        productHref: '/smartphones/galaxy-s25-ultra',
        thumbnail: '',
        userScore5: 4.8,
        expertScore10: 9.2,
        authenticCount: 80,
        priceText: null,
      },
      {
        id: 'h3',
        slug: 'xiaomi-15-ultra-512gb',
        itemSlug: 'xiaomi-15-ultra',
        name: 'Xiaomi 15 Ultra',
        brand: 'Xiaomi',
        productHref: '/smartphones/xiaomi-15-ultra',
        thumbnail: '',
        userScore5: 4.7,
        expertScore10: 9.0,
        authenticCount: 40,
        priceText: null,
      },
    ],
  });
  assert.deepEqual(
    hubCompareEntries.map((e) => e.token),
    ['iphone-16-pro-max', 'galaxy-s25-ultra', 'xiaomi-15-ultra'],
    'buildHubPreviewCompareEntries must prefer canonical itemSlug for top 3 items'
  );

  // Rank 1 highlight + dual 5-star badges + Compare Top 3 CTA in Detail view
  for (const locale of LOCALES) {
    const v5DetailHtml = renderExplorer(locale, {
      products: retailProducts,
      categoryCounts,
      locale,
      initialCategory: 'smartphones',
    });
    assert.ok(
      v5DetailHtml.includes('data-testid="leaderboard-podium-rank-1"') &&
        v5DetailHtml.includes('is-rank-1'),
      `${locale}: Rank 1 podium card must include is-rank-1 highlight and test id`
    );
    assert.ok(
      v5DetailHtml.includes('data-testid="leaderboard-dual-badges"') &&
        v5DetailHtml.includes('data-testid="dual-badge-user"') &&
        v5DetailHtml.includes('data-testid="dual-badge-expert"'),
      `${locale}: Detail podium/rows must render dual 5-star User + Expert badges`
    );
    assert.ok(
      v5DetailHtml.includes('data-testid="leaderboard-compare-top-cta"') &&
        v5DetailHtml.includes(
          '/compare?cat=smartphones&amp;slugs=iphone-16-pro-max,samsung-galaxy-s25-ultra,xiaomi-15-ultra'
        ),
      `${locale}: Detail view with >=3 products must link Compare Top 3 CTA to /compare?cat=...&slugs=...`
    );
    assertFiveStarRule(v5DetailHtml, `${locale}: V5 Detail SSR`);
  }

  // Adaptive Compare Top 2 CTA (2 items) and hidden when < 2 items
  const twoProductHtml = renderExplorer('en', {
    products: retailProducts.slice(0, 2),
    categoryCounts: { smartphones: 2 },
    locale: 'en',
    initialCategory: 'smartphones',
  });
  assert.ok(
    twoProductHtml.includes('data-testid="leaderboard-compare-top-cta"') &&
      twoProductHtml.includes('Compare top 2 in category') &&
      !twoProductHtml.includes('Compare top 3 in category'),
    'Detail view with 2 items must adapt CTA copy to Compare top 2'
  );

  const oneProductHtml = renderExplorer('en', {
    products: retailProducts.slice(0, 1),
    categoryCounts: { smartphones: 1 },
    locale: 'en',
    initialCategory: 'smartphones',
  });
  assert.equal(
    oneProductHtml.includes('data-testid="leaderboard-compare-top-cta"'),
    false,
    'Detail view with <2 items must hide Compare Top CTA'
  );

  // Hub header Compare Top 3 / Top 2 / hidden (<2 items)
  const hub3Html = renderExplorer('en', {
    products: retailProducts,
    categoryCounts,
    hubPreviews: [
      {
        ...sampleHubPreviews[0]!,
        items: [
          ...sampleHubPreviews[0]!.items,
          {
            id: 'sm-3',
            slug: 'xiaomi-15-ultra-512gb',
            name: 'Xiaomi 15 Ultra 512GB',
            brand: 'Xiaomi',
            productHref: '/smartphones/xiaomi-15-ultra-512gb',
            thumbnail: '/img/devices/xiaomi-15-ultra.jpg',
            userScore5: 4.7,
            expertScore10: 9.0,
            authenticCount: 60,
            priceText: '24.990.000 ₫',
          },
        ],
      },
    ],
    initialView: 'hub',
    locale: 'en',
  });
  assert.ok(
    hub3Html.includes('data-testid="leaderboard-hub-compare-top-cta"') &&
      hub3Html.includes('Compare top 3') &&
      hub3Html.includes(
        '/compare?cat=smartphones&amp;slugs=iphone-16-pro-max,samsung-galaxy-s25-ultra,xiaomi-15-ultra'
      ),
    'Hub header with >=3 items must render Compare top 3 CTA linking to /compare'
  );

  const hub2Html = renderExplorer('en', {
    products: retailProducts,
    categoryCounts,
    hubPreviews: sampleHubPreviews,
    initialView: 'hub',
    locale: 'en',
  });
  assert.ok(
    hub2Html.includes('data-testid="leaderboard-hub-compare-top-cta"') &&
      hub2Html.includes('Compare top 2') &&
      !hub2Html.includes('Compare top 3'),
    'Hub header with 2 items must adapt CTA copy to Compare top 2'
  );

  const hub1Html = renderExplorer('en', {
    products: retailProducts,
    categoryCounts,
    hubPreviews: [
      {
        ...sampleHubPreviews[0]!,
        items: sampleHubPreviews[0]!.items.slice(0, 1),
      },
    ],
    initialView: 'hub',
    locale: 'en',
  });
  assert.equal(
    hub1Html.includes('data-testid="leaderboard-hub-compare-top-cta"'),
    false,
    'Hub header with <2 items must hide Compare Top CTA'
  );

  // JOY #3518 rule: 0 authentic reviews must hide green user star, show honest copy,
  // and be excluded from `user` criterion rankings.
  assert.equal(
    resolveLeaderboardUserEmptyCopy(0, 'No authentic reviews', 'unrated'),
    'No authentic reviews'
  );
  assert.equal(
    resolveLeaderboardUserEmptyCopy(15, 'No authentic reviews', 'unrated'),
    'unrated'
  );
  assert.equal(
    isLeaderboardEntryEligibleForCriterion(
      {
        userScore5: 4.8,
        authenticCount: 0,
        expertScore10: 8.6,
        combinedScore5: 4.3,
        activeScore5: 4.8,
      },
      'user'
    ),
    false,
    'Zero-review entry must be excluded from user criterion ranking even with stored userScore5'
  );
  assert.equal(
    isLeaderboardEntryEligibleForCriterion(
      {
        userScore5: 4.8,
        authenticCount: 5,
        expertScore10: null,
        combinedScore5: 4.8,
        activeScore5: 4.8,
      },
      'user'
    ),
    true,
    'Authentic-reviewed entry must remain eligible for user criterion ranking'
  );

  const zeroReviewProducts: ItemCatalogRow[] = [
    {
      ...retailProducts[0]!,
      id: 'zero-rev-1',
      slug: 'zero-review-phone',
      name: 'Zero Review Flagship',
      user_rating_weighted: 4.8,
      average_rating: 4.8,
      total_reviews: 0,
      authentic_review_count: 0,
      expert_rating: 8.6,
    } as unknown as ItemCatalogRow,
  ];
  const zeroRevHtml = renderExplorer('en', {
    products: zeroReviewProducts,
    categoryCounts: { smartphones: 1 },
    locale: 'en',
    initialCategory: 'smartphones',
  });
  assert.ok(
    zeroRevHtml.includes('data-testid="dual-badge-user-empty"') &&
      zeroRevHtml.includes('No authentic reviews') &&
      zeroRevHtml.includes('data-testid="dual-badge-expert"') &&
      !zeroRevHtml.includes('data-testid="dual-badge-user"'),
    '0 authentic reviews must hide user star badge, show honest no-reviews copy, and preserve expert 5-star badge'
  );
  assertFiveStarRule(zeroRevHtml, 'en: 0 authentic reviews SSR');

  // Authentic reviews present (>0) but missing numeric user score must NOT say "No authentic reviews"
  const missingScoreWithReviewsHtml = renderExplorer('en', {
    products: [
      {
        ...retailProducts[0]!,
        id: 'missing-score-1',
        slug: 'missing-score-phone',
        name: 'Missing Score Flagship',
        rating_score: 0,
        user_rating_weighted: 0,
        average_rating: 0,
        total_reviews: 12,
        authentic_review_count: 12,
        expert_rating: 8.6,
      } as unknown as ItemCatalogRow,
    ],
    categoryCounts: { smartphones: 1 },
    locale: 'en',
    initialCategory: 'smartphones',
  });
  assert.ok(
    missingScoreWithReviewsHtml.includes(
      'data-testid="dual-badge-user-empty"'
    ) &&
      missingScoreWithReviewsHtml.includes('unrated') &&
      !missingScoreWithReviewsHtml.includes('No authentic reviews'),
    'Missing numeric user score with >0 authentic reviews must render unrated copy rather than denying reviews exist'
  );

  // User-only Detail row (no expert score) must omit dual-badge-expert
  const userOnlyDetailHtml = renderExplorer('en', {
    products: [
      {
        ...retailProducts[0]!,
        id: 'user-only-1',
        slug: 'user-only-phone',
        name: 'User Only Flagship',
        expert_rating: null,
      } as unknown as ItemCatalogRow,
    ],
    categoryCounts: { smartphones: 1 },
    locale: 'en',
    initialCategory: 'smartphones',
  });
  assert.ok(
    userOnlyDetailHtml.includes('data-testid="dual-badge-user"') &&
      !userOnlyDetailHtml.includes('data-testid="dual-badge-expert"'),
    'User-only Detail card must omit dual-badge-expert instead of rendering an empty box'
  );

  // Expert tile visual label must carry aria-hidden="true" so sr-only label announces once
  assert.ok(
    zeroRevHtml.includes('aria-hidden="true">Expert</span>'),
    'Expert dual-badge visual label must be aria-hidden to avoid duplicate screen-reader announcement'
  );

  // Hub row with 0 authentic reviews + stale userScore5 + no expert score must hide star and show honest copy
  const zeroRevHubHtml = renderExplorer('en', {
    products: [],
    categoryCounts: { smartphones: 1 },
    hubPreviews: [
      {
        slug: 'smartphones',
        totalCount: 1,
        viewCount: 0,
        activityScore: 5,
        items: [
          {
            id: 'hub-zero-1',
            slug: 'zero-review-hub-phone',
            name: 'Zero Review Hub Phone',
            brand: 'Test',
            productHref: '/smartphones/zero-review-hub-phone',
            thumbnail: '',
            userScore5: 4.8,
            expertScore10: null,
            authenticCount: 0,
            priceText: null,
          },
        ],
      },
    ],
    initialView: 'hub',
    locale: 'en',
  });
  assert.ok(
    zeroRevHubHtml.includes('data-testid="hub-no-authentic-reviews"') &&
      zeroRevHubHtml.includes('No authentic reviews') &&
      !zeroRevHubHtml.includes('data-rating="4.8"'),
    'Hub row with 0 authentic reviews and stale userScore5 must hide user star and render honest no-reviews copy'
  );

  // buildLeaderboardHubPreviews + Hub/Detail variant pinning parity
  const variantRow512 = {
    ...retailProducts[0]!,
    id: 'var-512',
    slug: 'iphone-16-pro-max-512gb',
    item_slug: '  iphone-16-pro-max  ',
    variant_key: '512gb',
    variant_count: 2,
    default_variant_id: 'var-256',
  } as unknown as ItemCatalogRow;
  const variantRowDefault = {
    ...retailProducts[1]!,
    id: 'var-s25-256',
    slug: 'samsung-galaxy-s25-ultra-256gb',
    item_slug: 'samsung-galaxy-s25-ultra',
    variant_key: '256gb',
    variant_count: 2,
    default_variant_id: 'var-s25-256',
  } as unknown as ItemCatalogRow;
  const builtPreviews = buildLeaderboardHubPreviews(
    [[variantRow512, variantRowDefault]],
    'en',
    {}
  );
  assert.equal(builtPreviews[0]?.items[0]?.itemSlug, 'iphone-16-pro-max');
  assert.equal(builtPreviews[0]?.items[0]?.variantKey, '512gb');
  const hubPinnedTokens = buildHubPreviewCompareEntries(
    builtPreviews[0]!,
    null
  ).map((e) => e.token);
  const hubPinnedWithItemTokens = buildHubPreviewCompareEntries(
    builtPreviews[0]!
  ).map((e) => e.token);
  const detailPinnedTokens = resolveLeaderboardCompareEntries([
    { product: variantRow512 },
    { product: variantRowDefault },
  ]).map((e) => e.token);
  assert.deepEqual(
    hubPinnedWithItemTokens,
    detailPinnedTokens,
    'Hub and Detail Compare CTAs must resolve identical variant-pinned tokens'
  );
  assert.deepEqual(hubPinnedWithItemTokens, [
    'iphone-16-pro-max@512gb',
    'samsung-galaxy-s25-ultra',
  ]);
  assert.deepEqual(hubPinnedTokens, [
    'iphone-16-pro-max-512gb',
    'samsung-galaxy-s25-ultra-256gb',
  ]);

  // Unkeyed legacy master (item_slug set, variant_key null, excluded from item_variants chips)
  // must preserve Detail's raw-slug fallback on Hub too instead of collapsing to the bare Item slug.
  const legacyUnkeyedMaster = {
    ...retailProducts[0]!,
    id: 'legacy-master-01',
    slug: 'legacy-phone-retail-edition',
    item_slug: 'legacy-phone',
    variant_key: null,
    default_variant_id: 'legacy-v256',
    item_variants: [
      { id: 'legacy-v256', variant_key: '256gb', storage_gb: 256 },
      { id: 'legacy-v512', variant_key: '512gb', storage_gb: 512 },
    ],
  } as unknown as ItemCatalogRow;
  const legacyPreviews = buildLeaderboardHubPreviews(
    [[legacyUnkeyedMaster, variantRowDefault]],
    'en',
    {}
  );
  assert.equal(legacyPreviews[0]?.items[0]?.variantKey, undefined);
  assert.equal(legacyPreviews[0]?.items[0]?.variantCount, 2);
  const legacyHubTokens = buildHubPreviewCompareEntries(legacyPreviews[0]!).map(
    (e) => e.token
  );
  const legacyDetailTokens = resolveLeaderboardCompareEntries([
    { product: legacyUnkeyedMaster },
    { product: variantRowDefault },
  ]).map((e) => e.token);
  assert.deepEqual(
    legacyHubTokens,
    legacyDetailTokens,
    'Unkeyed legacy master on Hub must match Detail raw-slug fallback'
  );
  assert.deepEqual(legacyHubTokens, [
    'legacy-phone-retail-edition',
    'samsung-galaxy-s25-ultra',
  ]);

  // WCAG 2.5.3 Label-in-Name check on rendered Compare Top CTAs across vi / en / cs
  for (const [loc, expectedHubPrefix, expectedDetailPrefix] of [
    ['vi', 'So sánh top 2', 'So sánh top 3 ngành này'],
    ['en', 'Compare top 2', 'Compare top 3 in category'],
    ['cs', 'Porovnat top 2', 'Porovnat Top 3 v kategorii'],
  ] as const) {
    const locHubHtml = renderExplorer(loc, {
      products: retailProducts,
      categoryCounts,
      hubPreviews: sampleHubPreviews,
      initialView: 'hub',
      locale: loc,
    });
    assert.ok(
      locHubHtml.includes(`aria-label="${expectedHubPrefix} `),
      `${loc}: Hub Compare CTA aria-label must start with visible label "${expectedHubPrefix}"`
    );
    const locDetailHtml = renderExplorer(loc, {
      products: retailProducts,
      categoryCounts,
      locale: loc,
      initialCategory: 'smartphones',
    });
    assert.ok(
      locDetailHtml.includes(`aria-label="${expectedDetailPrefix} `),
      `${loc}: Detail Compare CTA aria-label must start with visible label "${expectedDetailPrefix}"`
    );
  }

  // CSS Module guards: opaque CategoryPickerPopover + 2-col Hub grid + Rank 1 light/dark glow
  const explorerCss = readFileSync(
    join(webSrcDir, 'components/leaderboard/LeaderboardExplorer.module.css'),
    'utf8'
  );
  const pickerCss = readFileSync(
    join(webSrcDir, 'components/leaderboard/CategoryPickerPopover.module.css'),
    'utf8'
  );
  assert.ok(
    explorerCss.includes('grid-template-columns: repeat(2, minmax(0, 1fr))') &&
      explorerCss.includes('.podiumRank1') &&
      explorerCss.includes(
        ":global(:root[data-bs-theme='dark']) .podiumRank1"
      ) &&
      explorerCss.includes('.dualBadgeUser') &&
      explorerCss.includes('.dualBadgeExpert'),
    'LeaderboardExplorer.module.css must define 2-col hub grid, light/dark Rank 1 highlight, and dual badges'
  );
  assert.ok(
    pickerCss.includes('opacity: 1') &&
      pickerCss.includes('var(--rate-bg-surface, #ffffff)') &&
      pickerCss.includes('var(--rate-bg-surface, #12161f)'),
    'CategoryPickerPopover.module.css must guarantee opaque backgrounds in light and dark themes'
  );

  // Zero em-dashes / en-dashes in new locale keys across vi / en / cs
  for (const [loc, msgs] of [
    ['vi', viMessages],
    ['en', enMessages],
    ['cs', csMessages],
  ] as const) {
    const lb = msgs.leaderboard as Record<string, string>;
    for (const key of [
      'compareTop2Btn',
      'compareTop3ShortBtn',
      'compareTop2ShortBtn',
      'compareTopAria',
      'dualBadgeUserLabel',
      'dualBadgeExpertLabel',
      'noAuthenticReviews',
    ]) {
      const val = lb[key];
      assert.ok(
        typeof val === 'string' && val.length > 0,
        `${loc}.leaderboard.${key} must exist`
      );
      assert.equal(
        /[\u2013\u2014]|&[mn]dash;/i.test(val),
        false,
        `${loc}.leaderboard.${key} must not contain em/en-dashes`
      );
    }
  }

  // 6. URL filter state SSR hydration & safety guards (DOS/Rate#3817)
  const urlStateSrc = readFileSync(
    join(webSrcDir, 'components/leaderboard/leaderboard-url-state.ts'),
    'utf8'
  );
  assert.equal(
    /[\u2013\u2014]|&[mn]dash;/i.test(urlStateSrc),
    false,
    'leaderboard-url-state.ts must contain zero em-dashes, en-dashes, or HTML dash entities'
  );

  const filteredBrandSegmentHtml = renderExplorer('en', {
    products: retailProducts,
    categoryCounts,
    locale: 'en',
    initialCategory: 'smartphones',
    initialPriceSegment: 'over25m',
    initialBrand: 'samsung',
  });
  assert.ok(
    filteredBrandSegmentHtml.includes(
      'data-testid="leaderboard-segment-over25m"'
    ) &&
      filteredBrandSegmentHtml.includes(
        'data-testid="leaderboard-brand-select"'
      ) &&
      filteredBrandSegmentHtml.includes('Samsung Galaxy S25 Ultra 256GB') &&
      !filteredBrandSegmentHtml.includes('iPhone 16 Pro Max 256GB') &&
      !filteredBrandSegmentHtml.includes('Xiaomi 15 Ultra 512GB'),
    'initialPriceSegment + initialBrand SSR must filter rankings to matching brand and price segment'
  );
  assertNoLegacyBootstrap(
    extractHtmlClasses(filteredBrandSegmentHtml),
    'en: LeaderboardExplorer filtered SSR'
  );
  assertFiveStarRule(
    filteredBrandSegmentHtml,
    'en: LeaderboardExplorer filtered SSR'
  );

  // Invalid or unavailable initialBrand falls back safely to all
  const invalidBrandFallbackHtml = renderExplorer('en', {
    products: retailProducts,
    categoryCounts,
    locale: 'en',
    initialCategory: 'smartphones',
    initialBrand: '<script>alert(1)</script>',
  });
  assert.ok(
    invalidBrandFallbackHtml.includes('iPhone 16 Pro Max 256GB') &&
      invalidBrandFallbackHtml.includes('Samsung Galaxy S25 Ultra 256GB'),
    'Invalid initialBrand must safely fall back to all rankings'
  );
  assertFiveStarRule(
    invalidBrandFallbackHtml,
    'en: LeaderboardExplorer invalid brand fallback SSR'
  );

  console.warn('  ✅ LeaderboardExplorer Tailwind CSS v4 suite passed');
}

main().catch((err: unknown) => {
  console.error(err);
  process.exit(1);
});
