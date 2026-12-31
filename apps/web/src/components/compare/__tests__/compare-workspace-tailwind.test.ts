import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { NextIntlClientProvider } from 'next-intl';
import {
  AppRouterContext,
  type AppRouterInstance,
} from 'next/dist/shared/lib/app-router-context.shared-runtime';
import type { MasterProduct } from '@repo/shared-data';
import enMessages from '../../../../locales/en.json';
import viMessages from '../../../../locales/vi.json';
import { pickClientMessages } from '../../../lib/client-messages';
import CompareWorkspace from '../CompareWorkspace';

type Locale = 'vi' | 'en';

const LEGACY_BOOTSTRAP_PATTERNS: ReadonlyArray<readonly [string, RegExp]> = [
  [
    'btn / btn-*',
    /(?:^|\s)btn(?:-(?:primary|secondary|success|danger|warning|dark|outline-\w+|sm|lg))?(?=\s|$)/,
  ],
  [
    'card-body / alert / alert-*',
    /\b(?:card-body|alert(?:-(?:light|danger|success|warning|info))?)\b/,
  ],
  [
    'form-control / form-select / form-label / form-check* / form-switch / form-range',
    /\bform-(?:control|select|label|check|check-input|check-label|switch|range)\b/,
  ],
  ['input-group / input-group-text', /\binput-group(?:-text)?\b/],
  [
    'table / table-bordered / table-responsive / table-light / table-secondary',
    /(?:^|\s)table(?:-(?:bordered|responsive|light|secondary|dark|striped|hover|sm))?(?=\s|$)/,
  ],
  ['list-unstyled', /\blist-unstyled\b/],
  [
    'container / row / g-*',
    /(?:^|\s)(?:container(?:-fluid)?|row|g-[0-5])(?=\s|$)/,
  ],
  ['col-* grid', /(?:^|\s)col-(?:\d+|sm-|md-|lg-|xl-)[\w-]*(?=\s|$)/],
  [
    'd-flex / d-inline-flex / d-grid / d-block / d-none',
    /\bd-(?:inline-)?(?:flex|grid|block|none)\b|\bd-(?:sm|md|lg|xl)-(?:none|block|flex|grid)\b/,
  ],
  [
    'flex-column / justify-content-* / align-items-* / flex-grow-1 / flex-shrink-0',
    /\b(?:flex-column|flex-md-row|flex-lg-row|flex-grow-1|flex-shrink-0|justify-content-[\w-]+|align-items-[\w-]+)\b/,
  ],
  [
    'bg-light / bg-white / bg-dark / bg-success / bg-danger / bg-warning / bg-secondary / bg-opacity-*',
    /\bbg-(?:light|white|dark|success|danger|warning|secondary|opacity-\d+)\b/,
  ],
  [
    'text-dark / text-muted / text-secondary / text-danger / text-success / text-warning* / text-info / text-white* / text-light / text-wrap / text-start / text-end / text-break / text-truncate / text-uppercase / text-decoration-*',
    /\btext-(?:dark|muted|secondary|danger|success|warning(?:-emphasis)?|info|white(?:-50)?|light|wrap|start|end|break|truncate|uppercase|decoration-(?:none|line-through))\b/,
  ],
  [
    'mw-100 / w-100 / h-100 / rounded-* / shadow-sm / visually-hidden',
    /\b(?:mw-100|w-100|h-100|rounded-(?:circle|pill|full|2|3|4)|shadow-sm|visually-hidden)\b/,
  ],
  [
    'Bootstrap spacing / heading / font utilities',
    /(?:^|\s)(?:fw-(?:bold|semibold|medium|normal)|h[1-6]|small|ms-[0-5]|me-[0-5]|ps-[0-5]|pe-[0-5]|pt-[0-5]|pb-[0-5]|py-[0-5]|px-[0-5]|p-[0-5]|p-md-[0-5]|mb-[0-5]|mt-[0-5]|my-[0-5]|mx-[0-5]|gap-[0-5])(?=\s|$)/,
  ],
  [
    'border-top / border-bottom / border-start / border-end / border-0 / border-secondary / border-success / border-danger / border-opacity-*',
    /\bborder-(?:top|bottom|start|end|0|secondary|success|danger|opacity-\d+)\b/,
  ],
  ['position-*', /\bposition-(?:relative|absolute|fixed|sticky)\b/],
  ['rate-product-card', /\brate-product-card\b/],
];

const stubRouter: AppRouterInstance = {
  back: () => {},
  forward: () => {},
  refresh: () => {},
  push: () => {},
  replace: () => {},
  prefetch: () => {},
  bfcacheId: 'test-2404',
};

const Provider = NextIntlClientProvider as React.ComponentType<{
  locale: string;
  messages: Record<string, unknown>;
  timeZone: string;
  children?: React.ReactNode;
}>;

function stripTagContent(html: string, tagName: string): string {
  const openToken = `<${tagName}`;
  const closeToken = `</${tagName}>`;
  let cursor = 0;
  let out = '';
  while (cursor < html.length) {
    const start = html.indexOf(openToken, cursor);
    if (start === -1) {
      out += html.slice(cursor);
      break;
    }
    const nextChar = html[start + openToken.length] ?? '';
    if (
      nextChar !== '>' &&
      nextChar !== ' ' &&
      nextChar !== '\n' &&
      nextChar !== '\t' &&
      nextChar !== '/'
    ) {
      out += html.slice(cursor, start + openToken.length);
      cursor = start + openToken.length;
      continue;
    }
    out += html.slice(cursor, start);
    const end = html.indexOf(closeToken, start);
    if (end === -1) break;
    cursor = end + closeToken.length;
  }
  return out;
}

function extractHtmlClasses(html: string): string[] {
  const classes: string[] = [];
  for (const match of html.matchAll(/<[^>]+>/g)) {
    const tag = match[0];
    const clsMatch = /\bclass="([^"]*)"/.exec(tag);
    if (!clsMatch) continue;
    let cls = clsMatch[1] ?? '';
    // register-css-module-stub maps table.module.css `.container` to literal "container".
    if (tag.includes('data-slot="table-container"')) {
      cls = cls
        .split(/\s+/)
        .filter((token) => token !== 'container')
        .join(' ');
    }
    classes.push(cls);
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
  for (const match of src.matchAll(/\b\w+Cls\s*=\s*['"`]([^'"`]+)['"`]/g)) {
    classes.push(match[1] ?? '');
  }
  return classes;
}

function assertCleanClasses(
  classStrings: readonly string[],
  context: string
): void {
  for (const cls of classStrings) {
    for (const [patternLabel, re] of LEGACY_BOOTSTRAP_PATTERNS) {
      assert.doesNotMatch(
        cls,
        re,
        `${context}: class "${cls}" must not contain Bootstrap/legacy pattern: ${patternLabel}`
      );
    }
  }
}

function collectTagOpenings(html: string, tagName: string): string[] {
  const tags: string[] = [];
  const token = `<${tagName}`;
  let cursor = 0;
  while (cursor < html.length) {
    const idx = html.indexOf(token, cursor);
    if (idx === -1) break;
    const nextChar = html[idx + token.length] ?? '';
    if (
      nextChar !== ' ' &&
      nextChar !== '>' &&
      nextChar !== '/' &&
      nextChar !== '\n' &&
      nextChar !== '\t'
    ) {
      cursor = idx + token.length;
      continue;
    }
    const end = html.indexOf('>', idx);
    if (end === -1) break;
    tags.push(html.slice(idx, end + 1));
    cursor = end + 1;
  }
  return tags;
}

function readAttr(tagOpening: string, attrName: string): string | null {
  const marker = `${attrName}="`;
  const idx = tagOpening.indexOf(marker);
  if (idx === -1) return null;
  const valStart = idx + marker.length;
  const end = tagOpening.indexOf('"', valStart);
  if (end === -1) return null;
  return tagOpening.slice(valStart, end);
}

function messagesFor(locale: Locale) {
  const full = locale === 'en' ? enMessages : viMessages;
  return pickClientMessages(
    full as unknown as Record<string, unknown>,
    'compare'
  );
}

function makePhone(
  slug: string,
  name: string,
  brand: string,
  ratingScore: number,
  expertRating10: number,
  minPrice: number,
  batteryMah: number
): MasterProduct {
  return {
    id: `id-${slug}`,
    slug,
    name,
    brand,
    model: name,
    category_id: 'smartphones',
    rating_score: ratingScore,
    user_rating_weighted: ratingScore,
    expert_rating: expertRating10,
    authentic_review_count: 24,
    total_reviews: 28,
    min_price: minPrice,
    max_price: minPrice + 1_000_000,
    merchant_count: 3,
    thumbnail_url: null,
    metadata: { category_slug: 'smartphones' },
    key_specs: {
      ram_gb: 8,
      storage_gb: 256,
      battery_mah: batteryMah,
      display_size_inch: 6.7,
      chipset: 'A18 Pro',
      has_5g: true,
    },
    specifications: {
      battery: { capacity_mah: batteryMah },
      performance: { ram_gb: 8, storage_gb: 256, soc: 'A18 Pro' },
    },
    criteria_scores: {
      display: { score: 4.7, writers: 5 },
      performance: { score: 4.8, writers: 5 },
      camera: { score: 4.6, writers: 5 },
      battery: { score: 4.4, writers: 5 },
      value: { score: 4.2, writers: 5 },
    },
  } as unknown as MasterProduct;
}

function main() {
  console.warn('CompareWorkspace Tailwind CSS v4 suite (DOS/Rate#2404)');

  const webSrcDir = join(__dirname, '..', '..', '..');
  const tailwindPath = join(webSrcDir, 'app/style/tailwind.css');
  const workspacePath = join(
    webSrcDir,
    'components/compare/CompareWorkspace.tsx'
  );
  const workspaceCssPath = join(
    webSrcDir,
    'components/compare/CompareWorkspace.module.css'
  );

  const tailwindSrc = readFileSync(tailwindPath, 'utf8');
  const workspaceSrc = readFileSync(workspacePath, 'utf8');
  const workspaceCssSrc = readFileSync(workspaceCssPath, 'utf8');
  const selfSrc = readFileSync(__filename, 'utf8');

  // 1. tailwind.css registers directory-level @source globs covering CompareWorkspace.tsx.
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

  // 1b. Floating sticky header aligns with the 176px quick-add column on desktop
  // (1-3 products) and hides quick-add cells in print (DOS/Rate#7043).
  const desktopMediaMatch = workspaceCssSrc.match(
    /@media\s*\(min-width:\s*992px\)\s*\{([\s\S]*?)\n {2}\}/
  );
  assert.ok(
    desktopMediaMatch,
    'CompareWorkspace.module.css must declare @media (min-width: 992px)'
  );
  const desktopMediaCss = desktopMediaMatch[1] ?? '';
  for (const [selector, expectedRule] of [
    [
      'default .floatingStickyGrid',
      /\.floatingStickyGrid\s*\{[^}]*grid-template-columns:\s*185px repeat\(3, minmax\(220px, 1fr\)\) 176px;/,
    ],
    [
      ".floatingStickyGrid[data-cols='1']",
      /\.floatingStickyGrid\[data-cols='1'\]\s*\{[^}]*grid-template-columns:\s*185px minmax\(220px, 1fr\) 176px;/,
    ],
    [
      ".floatingStickyGrid[data-cols='2']",
      /\.floatingStickyGrid\[data-cols='2'\]\s*\{[^}]*grid-template-columns:\s*185px repeat\(2, minmax\(220px, 1fr\)\) 176px;/,
    ],
    [
      ".floatingStickyGrid[data-cols='3']",
      /\.floatingStickyGrid\[data-cols='3'\]\s*\{[^}]*grid-template-columns:\s*185px repeat\(3, minmax\(220px, 1fr\)\) 176px;/,
    ],
    [
      ".floatingStickyGrid[data-cols='4']",
      /\.floatingStickyGrid\[data-cols='4'\]\s*\{[^}]*grid-template-columns:\s*185px repeat\(4, minmax\(220px, 1fr\)\);/,
    ],
  ] as const) {
    assert.match(
      desktopMediaCss,
      expectedRule,
      `${selector} must match expected desktop grid-template-columns`
    );
  }

  // 1c. At 992px-1151.98px (3-col, including classic 15-17px scrollbars + stable
  // gutter) and 992px-1195.98px (4-col), sticky grids allow product tracks to shrink
  // below 220px to avoid horizontal overflow (DOS/Rate#7054, DOS/Rate#7062).
  const midDesktop3ColMatch = workspaceCssSrc.match(
    /@media\s*\(min-width:\s*992px\)\s+and\s+\(max-width:\s*1151\.98px\)\s*\{([\s\S]*?)\n {2}\}/
  );
  assert.ok(
    midDesktop3ColMatch,
    'CompareWorkspace.module.css must declare @media (min-width: 992px) and (max-width: 1151.98px)'
  );
  assert.ok(
    (midDesktop3ColMatch.index ?? -1) > (desktopMediaMatch.index ?? -1),
    '@media (min-width: 992px) and (max-width: 1151.98px) must follow @media (min-width: 992px) so it overrides the 220px minimum'
  );
  const midDesktop3ColCss = midDesktop3ColMatch[1] ?? '';
  assert.match(
    midDesktop3ColCss,
    /\.floatingStickyGrid,\s*\.floatingStickyGrid\[data-cols='3'\]\s*\{\s*grid-template-columns:\s*185px repeat\(3, minmax\(0, 1fr\)\) 176px;\s*\}/,
    '992px-1151.98px media query must use minmax(0, 1fr) for the 3 product tracks alongside 185px label and 176px quick-add tracks'
  );
  assert.doesNotMatch(
    workspaceCssSrc,
    /max-width:\s*1132\.98px/,
    'CompareWorkspace.module.css must replace the old 1132.98px cutoff with 1151.98px'
  );

  const midDesktop4ColMatch = workspaceCssSrc.match(
    /@media\s*\(min-width:\s*992px\)\s+and\s+\(max-width:\s*1195\.98px\)\s*\{([\s\S]*?)\n {2}\}/
  );
  assert.ok(
    midDesktop4ColMatch,
    'CompareWorkspace.module.css must declare @media (min-width: 992px) and (max-width: 1195.98px)'
  );
  assert.ok(
    (midDesktop4ColMatch.index ?? -1) > (desktopMediaMatch.index ?? -1),
    '@media (min-width: 992px) and (max-width: 1195.98px) must follow @media (min-width: 992px) so it overrides the 220px minimum'
  );
  const midDesktop4ColCss = midDesktop4ColMatch[1] ?? '';
  assert.match(
    midDesktop4ColCss,
    /\.floatingStickyGrid\[data-cols='4'\]\s*\{\s*grid-template-columns:\s*185px repeat\(4, minmax\(0, 1fr\)\);\s*\}/,
    '992px-1195.98px media query must use minmax(0, 1fr) for the 4 product tracks alongside 185px label track'
  );

  const printMediaMatch = workspaceCssSrc.match(
    /@media\s+print\s*\{([\s\S]*?)\n {2}\}/
  );
  assert.ok(
    printMediaMatch,
    'CompareWorkspace.module.css must declare @media print'
  );
  const printMediaCss = printMediaMatch[1] ?? '';
  assert.match(
    printMediaCss,
    /\.addSlotTh,\s*\.addSlotTd\s*\{\s*display:\s*none !important;\s*\}/,
    '@media print must hide .addSlotTh and .addSlotTd with display: none !important;'
  );
  assert.match(
    printMediaCss,
    /\.specMatrix\s*\{\s*table-layout:\s*auto;\s*\}/,
    '@media print must set .specMatrix { table-layout: auto; }'
  );

  // 2. Zero em-dashes, en-dashes, or HTML dash entities.
  for (const [label, src] of [
    ['CompareWorkspace.tsx', workspaceSrc],
    ['CompareWorkspace.module.css', workspaceCssSrc],
    ['tailwind.css', tailwindSrc],
    ['compare-workspace-tailwind.test.ts', selfSrc],
  ] as const) {
    assert.equal(
      /[\u2013\u2014]|&[mn]dash;/i.test(src),
      false,
      `${label} must contain zero em-dashes, en-dashes, or HTML dash entities`
    );
  }

  // 3. Entire CompareWorkspace.tsx contains ZERO Bootstrap utility/component classes.
  assertCleanClasses(
    extractSourceClassStrings(workspaceSrc),
    'CompareWorkspace.tsx source'
  );
  assert.doesNotMatch(
    workspaceSrc,
    /\brate-product-card\b/,
    'CompareWorkspace.tsx must not reference rate-product-card'
  );

  const jsxSection = workspaceSrc.slice(
    workspaceSrc.indexOf('const switchInputCls')
  );
  const codeOnlyJsx = jsxSection
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/\/\/.*$/gm, '');
  assert.doesNotMatch(
    codeOnlyJsx,
    /#[0-9a-f]{3,8}/i,
    'CompareWorkspace.tsx JSX must use semantic CSS tokens instead of hardcoded hex colors'
  );
  assert.doesNotMatch(
    codeOnlyJsx,
    /\btext-\[(?:[0-9]|1[0-2])px\]/,
    'CompareWorkspace.tsx JSX must keep font sizes >= 13px'
  );

  for (const token of [
    '<Card',
    '<Button',
    '<Badge',
    '<Input',
    '<TableContainer',
    'placeholder:text-fg-muted!',
    'data-slot="link"',
    'min-[992px]:hidden!',
    'rate-remove-target',
    'rate-remove-dot',
    'rate-compare-head-actions',
    'rate-scoreboard-dark',
  ]) {
    assert.ok(
      workspaceSrc.includes(token),
      `CompareWorkspace.tsx must include ${token}`
    );
  }

  // 4. Multi-locale SSR checks across vi, en, cs.
  const phoneA = makePhone(
    'e2e-rated-phone-a',
    'Rated Phone A',
    'Apple',
    4.6,
    6.2,
    25_990_000,
    4685
  );
  const phoneB = makePhone(
    'e2e-rated-phone-b',
    'Rated Phone B',
    'Samsung',
    4.4,
    8.4,
    23_990_000,
    5000
  );

  for (const locale of ['vi', 'en'] as const) {
    const messages = messagesFor(locale);
    const html = renderToStaticMarkup(
      React.createElement(
        AppRouterContext.Provider,
        { value: stubRouter },
        React.createElement(
          Provider,
          { locale, messages, timeZone: 'Asia/Ho_Chi_Minh' },
          React.createElement(CompareWorkspace, {
            initialProducts: [phoneA, phoneB],
            catalogCandidates: [phoneA, phoneB],
            initialCategory: 'smartphones',
            hasExplicitSlugs: true,
            locale,
          })
        )
      )
    );

    assertCleanClasses(
      extractHtmlClasses(html),
      `${locale}: CompareWorkspace rendered HTML`
    );

    // Switches: input[type="checkbox"] + matching <label for="...">
    const inputs = collectTagOpenings(html, 'input');
    const labels = collectTagOpenings(html, 'label');
    for (const switchId of ['toggle-diff-only', 'toggle-highlight-winners']) {
      const cb = inputs.find((tag) => readAttr(tag, 'id') === switchId);
      assert.ok(cb, `${locale}: switch #${switchId} must render`);
      assert.equal(readAttr(cb, 'type'), 'checkbox');
      assert.ok(
        labels.some((l) => readAttr(l, 'for') === switchId),
        `${locale}: switch #${switchId} must have matching <label for>`
      );
    }

    // Autocomplete input uses shadcn <Input> with label association and no border-0
    const searchInput = inputs.find(
      (tag) => readAttr(tag, 'id') === 'compare-autocomplete-input'
    );
    assert.ok(searchInput, `${locale}: compare-autocomplete-input must render`);
    assert.equal(readAttr(searchInput, 'data-slot'), 'input');
    assert.doesNotMatch(readAttr(searchInput, 'class') ?? '', /\bborder-0\b/);
    assert.ok(
      labels.some((l) => readAttr(l, 'for') === 'compare-autocomplete-input'),
      `${locale}: compare-autocomplete-input must have matching <label for>`
    );

    // Table accessibility & phone card strip
    assert.ok(
      html.includes('data-slot="table-container"'),
      `${locale}: must render TableContainer`
    );
    assert.ok(html.includes('<table'), `${locale}: must render <table>`);
    assert.ok(html.includes('<thead'), `${locale}: must render <thead>`);
    assert.ok(html.includes('<tbody'), `${locale}: must render <tbody>`);
    assert.ok(html.includes('<th'), `${locale}: must render <th> headers`);
    assert.ok(
      html.includes('data-testid="compare-phone-cards"'),
      `${locale}: must render compare-phone-cards`
    );
    assert.ok(
      html.includes('data-testid="compare-phone-card"'),
      `${locale}: must render compare-phone-card`
    );
    assert.ok(
      html.includes('data-testid="compare-phone-add-card"'),
      `${locale}: must render compare-phone-add-card`
    );
    assert.ok(
      html.includes('data-testid="compare-radar-row"'),
      `${locale}: must render compare-radar-row`
    );
    assert.ok(
      html.includes('rate-remove-target') && html.includes('rate-remove-dot'),
      `${locale}: must preserve 44x44 touch target and 24px dot`
    );
    assert.ok(
      html.includes('data-slot="link"'),
      `${locale}: must include data-slot="link"`
    );
    assert.ok(
      html.includes('data-testid="compare-category-picker-btn"') &&
        html.includes('data-testid="compare-category-badge"') &&
        html.includes('data-testid="compare-add-product-btn"') &&
        html.includes('data-collapsible-mode="fade"'),
      `${locale}: v5.3 toolbar category picker, localized badge, compact add button, and fade-collapsible matrix must render`
    );
    // With 2 products (< MAX_COMPARE_ITEMS), <thead> includes 1 meta th + 2 product th + 1 quick-add slot th = 4 th (DOS/Rate#7033)
    const theadMatch = html.match(/<thead[\s\S]*?<\/thead>/);
    assert.ok(theadMatch, `${locale}: must render <thead>`);
    const thCount = collectTagOpenings(theadMatch[0], 'th').length;
    assert.equal(
      thCount,
      4,
      `${locale}: 2-product matrix must have 4 <th> cells (meta + 2 products + quick-add slot)`
    );
    assert.ok(
      theadMatch[0].includes('data-testid="compare-quick-add-col"') &&
        theadMatch[0].includes('data-compare-slot-trigger="add"'),
      `${locale}: 2-product matrix must render desktop quick-add slot column`
    );

    // Duplicate header rows (rating_weighted, expert_rating, min_price) are omitted from <tbody>
    const tbodyMatch = html.match(/<tbody[\s\S]*?<\/tbody>/);
    assert.ok(tbodyMatch, `${locale}: must render <tbody>`);
    const compareMessages = messages.compare as Record<string, string>;
    for (const dupKey of [
      'rowRatingWeighted',
      'rowExpertRating',
      'rowMinPrice',
    ] as const) {
      const label = compareMessages[dupKey];
      assert.ok(label, `${locale}: missing compare.${dupKey}`);
      assert.ok(
        !tbodyMatch[0].includes(label),
        `${locale}: <tbody> must not duplicate header row ${dupKey} (${label})`
      );
    }
    const priceRangeLabel = compareMessages.rowPriceRange;
    const merchantCountLabel = compareMessages.rowMerchantCount;
    const valuePerPointLabel = compareMessages.rowValuePerPoint;
    assert.ok(
      priceRangeLabel && merchantCountLabel && valuePerPointLabel,
      `${locale}: missing extended market_trust labels`
    );
    assert.ok(
      tbodyMatch[0].includes(priceRangeLabel) &&
        tbodyMatch[0].includes(merchantCountLabel) &&
        tbodyMatch[0].includes(valuePerPointLabel),
      `${locale}: <tbody> must keep extended market_trust metrics`
    );
    // Group divider colSpan aligns with meta + products + quick-add slot (4 cols)
    assert.ok(
      tbodyMatch[0].includes('colSpan="4"') ||
        tbodyMatch[0].includes('colspan="4"'),
      `${locale}: group divider colSpan must align with 4 columns`
    );

    // 5-star expert ratings, never bare /10 numbers
    const expectedStarA = '3.1';
    const expectedStarB = '4.2';
    assert.ok(
      html.includes(`data-rating="${expectedStarA}"`),
      `${locale}: 6.2/10 expert rating must display as ${expectedStarA} stars`
    );
    assert.ok(
      html.includes(`data-rating="${expectedStarB}"`),
      `${locale}: 8.4/10 expert rating must display as ${expectedStarB} stars`
    );
    const visible = stripTagContent(stripTagContent(html, 'svg'), 'script');
    assert.doesNotMatch(
      visible,
      /(?<![\d/.,])\d+(?:[.,]\d+)?\s*\/\s*10(?![\d/])|out of 10\b|10-point/i,
      `${locale}: must never show bare /10 ratings`
    );
    assert.doesNotMatch(
      visible,
      /(?<![\d.])(?:6[.,]2|8[.,]4)(?![\d%])/,
      `${locale}: must never print raw 10-point values 6.2 or 8.4`
    );

    // With 4 products (=== MAX_COMPARE_ITEMS), desktop quick-add column is omitted
    const phoneC = makePhone(
      'pixel-9-pro',
      'Pixel 9 Pro',
      'Google',
      4.5,
      8.6,
      24990000,
      4700
    );
    const phoneD = makePhone(
      'xiaomi-15-ultra',
      'Xiaomi 15 Ultra',
      'Xiaomi',
      4.4,
      8.2,
      27990000,
      5400
    );
    const fullHtml = renderToStaticMarkup(
      React.createElement(
        AppRouterContext.Provider,
        { value: stubRouter },
        React.createElement(
          Provider,
          { locale, messages, timeZone: 'Asia/Ho_Chi_Minh' },
          React.createElement(CompareWorkspace, {
            initialProducts: [phoneA, phoneB, phoneC, phoneD],
            catalogCandidates: [phoneA, phoneB, phoneC, phoneD],
            initialCategory: 'smartphones',
            hasExplicitSlugs: true,
            locale,
          })
        )
      )
    );
    const fullTheadMatch = fullHtml.match(/<thead[\s\S]*?<\/thead>/);
    assert.ok(
      fullTheadMatch,
      `${locale}: 4-product matrix must render <thead>`
    );
    assert.equal(
      collectTagOpenings(fullTheadMatch[0], 'th').length,
      5,
      `${locale}: 4-product matrix must have 5 <th> cells (meta + 4 products, no quick-add slot)`
    );
    assert.ok(
      !fullTheadMatch[0].includes('data-testid="compare-quick-add-col"'),
      `${locale}: 4-product matrix must omit compare-quick-add-col`
    );

    // Empty state check
    const emptyHtml = renderToStaticMarkup(
      React.createElement(
        AppRouterContext.Provider,
        { value: stubRouter },
        React.createElement(
          Provider,
          { locale, messages, timeZone: 'Asia/Ho_Chi_Minh' },
          React.createElement(CompareWorkspace, {
            initialProducts: [],
            catalogCandidates: [phoneA, phoneB],
            initialCategory: 'smartphones',
            hasExplicitSlugs: true,
            locale,
          })
        )
      )
    );
    assertCleanClasses(
      extractHtmlClasses(emptyHtml),
      `${locale}: CompareWorkspace empty state`
    );
    assert.ok(
      emptyHtml.includes('<h2'),
      `${locale}: empty state must use <h2>`
    );
  }

  console.warn('CompareWorkspace Tailwind CSS v4 suite passed');
}

main();
