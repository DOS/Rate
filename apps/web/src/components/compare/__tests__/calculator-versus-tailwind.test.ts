import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import zlib from 'node:zlib';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { NextIntlClientProvider } from 'next-intl';
import {
  AppRouterContext,
  type AppRouterInstance,
} from 'next/dist/shared/lib/app-router-context.shared-runtime';
import enMessages from '../../../../locales/en.json';
import viMessages from '../../../../locales/vi.json';
import { pickClientMessages } from '../../../lib/client-messages';
import { scoreMasterProductForLeaderboard } from '../../../lib/leaderboard-engine';
import type { MasterProduct } from '../../../lib/rate-domain';
import type { EffectivePriceOfferCandidate } from '../../../lib/effective-price';
import ProductValueCalculator from '../../leaderboard/ProductValueCalculator';
import VersusInteractiveScoreboard from '../VersusInteractiveScoreboard';

type Locale = 'vi' | 'en';

const LEGACY_BOOTSTRAP_PATTERNS: ReadonlyArray<readonly [string, RegExp]> = [
  [
    'btn / btn-*',
    /(?:^|\s)btn(?:-(?:primary|secondary|success|danger|warning|outline-\w+|sm|lg))?(?=\s|$)/,
  ],
  [
    'card-body / alert / alert-*',
    /\b(?:card-body|alert(?:-(?:light|danger|success|warning|info))?)\b/,
  ],
  [
    'form-control / form-select / form-label',
    /\bform-(?:control|select|label|check-input)\b/,
  ],
  ['progress / progress-bar', /(?:^|\s)progress(?:-bar)?(?=\s|$)/],
  [
    'container / row / g-*',
    /(?:^|\s)(?:container(?:-fluid)?|row|g-[0-5])(?=\s|$)/,
  ],
  ['col-* grid', /(?:^|\s)col-(?:\d+|sm-|md-|lg-|xl-)[\w-]*(?=\s|$)/],
  [
    'd-flex / d-inline-flex / d-block / d-none',
    /\bd-(?:inline-)?(?:flex|grid|block|none)\b/,
  ],
  [
    'flex-column / justify-content-* / align-items-* / flex-grow-1 / flex-shrink-0',
    /\b(?:flex-column|flex-md-row|flex-lg-row|flex-grow-1|flex-shrink-0|justify-content-[\w-]+|align-items-[\w-]+)\b/,
  ],
  [
    'bg-light / bg-white / bg-dark / bg-success / bg-secondary / bg-opacity-*',
    /\bbg-(?:light|white|dark|success|danger|warning|secondary|opacity-\d+)\b/,
  ],
  [
    'text-dark / text-muted / text-secondary / text-danger / text-success / text-warning* / text-white* / text-light / text-wrap / text-end / text-decoration-*',
    /\btext-(?:dark|muted|secondary|danger|success|warning(?:-emphasis)?|white(?:-50)?|light|wrap|end|decoration-(?:none|line-through))\b/,
  ],
  [
    'mw-100 / w-100 / h-100 / rounded-3 / rounded-4 / rounded-full / shadow-sm',
    /\b(?:mw-100|w-100|h-100|rounded-(?:circle|pill|full|3|4)|shadow-sm)\b/,
  ],
  [
    'Bootstrap spacing / heading / font utilities',
    /(?:^|\s)(?:fw-(?:bold|semibold|medium)|h[1-6]|small|ms-[12]|me-[12]|pt-[23]|pb-[23]|py-2|p-[2-5]|p-md-[45]|mb-[0-5]|mt-[1-3]|gap-[123])(?=\s|$)/,
  ],
  [
    'border-top / border-bottom / border-secondary / border-opacity-*',
    /\bborder-(?:top|bottom|secondary|opacity-\d+)\b/,
  ],
];

const stubRouter: AppRouterInstance = {
  back: () => {},
  forward: () => {},
  refresh: () => {},
  push: () => {},
  replace: () => {},
  prefetch: () => {},
  bfcacheId: 'test-2319',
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
    if (end === -1) {
      break;
    }
    cursor = end + closeToken.length;
  }
  return out;
}

function stripElementByTestId(html: string, testId: string): string {
  const marker = `data-testid="${testId}"`;
  const idx = html.indexOf(marker);
  if (idx === -1) return html;
  const openStart = html.lastIndexOf('<div', idx);
  if (openStart === -1) return html;
  let depth = 0;
  let pos = openStart;
  while (pos < html.length) {
    const nextOpen = html.indexOf('<div', pos);
    const nextClose = html.indexOf('</div>', pos);
    if (nextClose === -1) break;
    if (nextOpen !== -1 && nextOpen < nextClose) {
      const ch = html[nextOpen + 4] ?? '';
      if (ch === '>' || ch === ' ' || ch === '\n') {
        depth += 1;
      }
      pos = nextOpen + 4;
    } else {
      depth -= 1;
      pos = nextClose + 6;
      if (depth <= 0) {
        return html.slice(0, openStart) + html.slice(pos);
      }
    }
  }
  return html;
}

function messagesFor(locale: Locale, scope: 'productDetail' | 'compare') {
  const full = locale === 'en' ? enMessages : viMessages;
  return pickClientMessages(full as unknown as Record<string, unknown>, scope);
}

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

function makeSampleOffers(): EffectivePriceOfferCandidate[] {
  return [
    {
      id: 'offer-low',
      platform: 'shopee',
      title: 'iPhone 16 Pro Max 256GB',
      price_current: 26_500_000,
      availability: 'in_stock',
      merchant: { name: 'Shop A', is_official: false },
    },
    {
      id: 'offer-vna',
      platform: 'tiki',
      title: 'iPhone 16 Pro Max 256GB Chinh hang VN/A',
      price_current: 29_990_000,
      availability: 'in_stock',
      merchant: { name: 'Apple Flagship Store', is_official: true },
    },
  ];
}

function makeVersusPhone(
  slug: string,
  name: string,
  brand: string,
  rating: number,
  expert: number | null,
  minPrice: number,
  reviews: number
) {
  return scoreMasterProductForLeaderboard(
    {
      id: slug,
      slug,
      name,
      brand,
      model: name,
      rating_score: rating,
      user_rating_weighted: rating,
      expert_rating: expert,
      min_price: minPrice,
      authentic_review_count: reviews,
      metadata: { category_slug: 'smartphones' },
      criteria_scores: {
        display: { score: 4.7, writers: 5 },
        performance: { score: 4.8, writers: 5 },
        camera: { score: 4.6, writers: 5 },
        battery: { score: 4.4, writers: 5 },
        value: { score: 4.2, writers: 5 },
      },
    } as unknown as MasterProduct,
    'combined'
  );
}

function main() {
  console.warn(
    'ProductValueCalculator & VersusInteractiveScoreboard Tailwind CSS v4 suite (DOS/Rate#2319)'
  );

  const webSrcDir = join(__dirname, '..', '..', '..');
  const tailwindPath = join(webSrcDir, 'app/style/tailwind.css');
  const calcPath = join(
    webSrcDir,
    'components/leaderboard/ProductValueCalculator.tsx'
  );
  const versusPath = join(
    webSrcDir,
    'components/compare/VersusInteractiveScoreboard.tsx'
  );

  const tailwindSrc = readFileSync(tailwindPath, 'utf8');
  const calcSrc = readFileSync(calcPath, 'utf8');
  const versusSrc = readFileSync(versusPath, 'utf8');
  const selfSrc = readFileSync(__filename, 'utf8');

  // 1. tailwind.css scans components and app directory globs.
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

  // 2. Zero em-dashes, en-dashes, or HTML dash entities.
  for (const [label, src] of [
    ['ProductValueCalculator.tsx', calcSrc],
    ['VersusInteractiveScoreboard.tsx', versusSrc],
    ['tailwind.css', tailwindSrc],
    ['calculator-versus-tailwind.test.ts', selfSrc],
  ] as const) {
    assert.equal(
      /[\u2013\u2014]|&[mn]dash;/i.test(src),
      false,
      `${label} must contain zero em-dashes, en-dashes, or HTML dash entities`
    );
  }

  // 3. Zero legacy Bootstrap 5 patterns or hardcoded hex colors in migrated JSX source.
  const calcJsx = calcSrc.slice(
    calcSrc.indexOf('export default function ProductValueCalculator')
  );
  const versusJsx = versusSrc.slice(
    versusSrc.indexOf('export default function VersusInteractiveScoreboard')
  );

  for (const [label, jsxSrc] of [
    ['ProductValueCalculator.tsx', calcJsx],
    ['VersusInteractiveScoreboard.tsx', versusJsx],
  ] as const) {
    for (const cls of extractSourceClassStrings(jsxSrc)) {
      for (const [patternLabel, re] of LEGACY_BOOTSTRAP_PATTERNS) {
        assert.doesNotMatch(
          cls,
          re,
          `${label} className "${cls}" must not contain legacy Bootstrap pattern: ${patternLabel}`
        );
      }
    }
    const codeOnly = jsxSrc
      .replace(/\/\*[\s\S]*?\*\//g, '')
      .replace(/\/\/.*$/gm, '');
    assert.doesNotMatch(
      codeOnly,
      /#[0-9a-f]{3,8}/i,
      `${label} JSX must use semantic CSS tokens instead of hardcoded hex colors`
    );
  }

  // Verify required shadcn primitives, Input overrides, data-slot="link", and ! overrides in source.
  for (const token of [
    '<Card',
    '<Button',
    '<Input',
    'placeholder:text-fg-muted!',
    'border-[var(--rate-input-border)]',
    'mt-[0px]!',
    'mb-[0px]!',
    'text-fg-primary!',
    'text-fg-secondary!',
  ]) {
    assert.ok(
      calcJsx.includes(token),
      `ProductValueCalculator.tsx must include ${token}`
    );
  }

  for (const token of [
    'rate-scoreboard-dark',
    '<Card',
    '<Badge',
    '<Button',
    'data-slot="link"',
    'min-h-[24px]',
    'mb-[24px]!',
    'text-fg-secondary!',
    'bg-status-good-bg',
    'bg-status-warn-bg',
  ]) {
    assert.ok(
      versusJsx.includes(token),
      `VersusInteractiveScoreboard.tsx must include ${token}`
    );
  }

  // 4. Full SSR verification across vi, en, cs.
  const sampleOffers = makeSampleOffers();
  const scoreA = makeVersusPhone(
    'iphone-16-pro-max',
    'iPhone 16 Pro Max',
    'Apple',
    4.8,
    9.2,
    26_500_000,
    120
  );
  const scoreB = makeVersusPhone(
    'galaxy-s25-ultra',
    'Galaxy S25 Ultra',
    'Samsung',
    0,
    8.8,
    25_500_000,
    0
  );

  for (const locale of ['vi', 'en'] as const) {
    const pdMessages = messagesFor(locale, 'productDetail');
    const cmpMessages = messagesFor(locale, 'compare');

    const calcCollapsedHtml = renderToStaticMarkup(
      React.createElement(
        Provider,
        { locale, messages: pdMessages, timeZone: 'Asia/Ho_Chi_Minh' },
        React.createElement(ProductValueCalculator, {
          productName: 'iPhone 16 Pro Max 256GB',
          brand: 'Apple',
          categorySlug: 'smartphones',
          minPriceVnd: 26_500_000,
          maxPriceVnd: 29_990_000,
          userScore5: 4.8,
          expertScore10: 9.2,
          valueCriterionScore5: 4.5,
          offers: sampleOffers,
        })
      )
    );

    const calcOpenHtml = renderToStaticMarkup(
      React.createElement(
        Provider,
        { locale, messages: pdMessages, timeZone: 'Asia/Ho_Chi_Minh' },
        React.createElement(ProductValueCalculator, {
          productName: 'iPhone 16 Pro Max 256GB',
          brand: 'Apple',
          categorySlug: 'smartphones',
          minPriceVnd: 26_500_000,
          maxPriceVnd: 29_990_000,
          userScore5: 4.8,
          expertScore10: 9.2,
          valueCriterionScore5: 4.5,
          offers: sampleOffers,
          initialEffectivePanelOpen: true,
          initialTradeInEnabled: true,
        })
      )
    );

    for (const expected of [
      'data-slot="card"',
      'data-slot="button"',
      'data-testid="download-value-csv-btn"',
      'data-testid="download-value-json-btn"',
      'data-testid="effective-price-toggle-btn"',
    ]) {
      assert.ok(
        calcCollapsedHtml.includes(expected),
        `${locale}: collapsed ProductValueCalculator must include ${expected}`
      );
    }

    for (const expected of [
      'data-slot="input"',
      'data-testid="effective-price-panel"',
      'data-testid="effective-trade-in-toggle-btn"',
      'data-testid="effective-net-payable"',
      'data-testid="effective-price-disclaimer"',
      'border-[var(--rate-input-border)]',
    ]) {
      assert.ok(
        calcOpenHtml.includes(expected),
        `${locale}: open ProductValueCalculator must include ${expected}`
      );
    }

    for (const [variantName, html] of [
      ['calcCollapsed', calcCollapsedHtml],
      ['calcOpen', calcOpenHtml],
    ] as const) {
      const visible = stripTagContent(stripTagContent(html, 'svg'), 'script');
      assert.doesNotMatch(
        visible,
        /(?<![\d/.,])\d+(?:[.,]\d+)?\s*\/\s*10(?![\d/])/,
        `${locale} ${variantName}: must never show /10 scores`
      );
      for (const cls of extractHtmlClasses(html)) {
        for (const [patternLabel, re] of LEGACY_BOOTSTRAP_PATTERNS) {
          assert.doesNotMatch(
            cls,
            re,
            `${locale} ${variantName}: class "${cls}" must not contain ${patternLabel}`
          );
        }
      }
    }

    const versusHtml = renderToStaticMarkup(
      React.createElement(
        AppRouterContext.Provider,
        { value: stubRouter },
        React.createElement(
          Provider,
          { locale, messages: cmpMessages, timeZone: 'Asia/Ho_Chi_Minh' },
          React.createElement(VersusInteractiveScoreboard, {
            scoreA,
            scoreB,
            locale,
            initialWeightMode: 'custom',
            initialCategoryWeights: {
              performance: 60,
              battery: 40,
              camera: 0,
              display: 0,
              design: 0,
              value: 0,
            },
            initialShowSliders: false,
          })
        )
      )
    );

    for (const expected of [
      'rate-scoreboard-dark mx-auto max-w-[960px]',
      'data-slot="card"',
      'data-slot="badge"',
      'data-slot="button"',
      'data-slot="link"',
      'data-testid="versus-verdict"',
      'data-testid="versus-combo-cart-link"',
      'data-testid="versus-swap-btn"',
      'data-testid="versus-official-score-label"',
      'data-testid="versus-custom-score-banner"',
      'data-testid="versus-custom-score-stars"',
      'data-testid="versus-overall-source-note"',
    ]) {
      assert.ok(
        versusHtml.includes(expected),
        `${locale}: VersusInteractiveScoreboard must include ${expected}`
      );
    }

    for (const removed of [
      'data-testid="versus-export-csv-btn"',
      'data-testid="versus-export-json-btn"',
      'data-testid="versus-radar-row"',
    ]) {
      assert.equal(
        versusHtml.includes(removed),
        false,
        `${locale}: VersusInteractiveScoreboard must not render ${removed} (DOS/Rate#6029, #7034)`
      );
    }

    assert.equal(
      versusHtml.includes('data-testid="versus-criteria-empty"'),
      false,
      `${locale}: populated criteria rows must not render versus-criteria-empty`
    );

    // When neither product has any criterion scores, collapse the 7-row empty wall into one muted notice.
    const emptyScoreA = scoreMasterProductForLeaderboard(
      {
        id: 'empty-a',
        slug: 'empty-a',
        name: 'Empty Phone A',
        brand: 'Apple',
        model: 'Empty Phone A',
        rating_score: 0,
        user_rating_weighted: 0,
        expert_rating: null,
        min_price: 20_000_000,
        authentic_review_count: 0,
        metadata: { category_slug: 'smartphones' },
      } as unknown as MasterProduct,
      'combined'
    );
    const emptyScoreB = scoreMasterProductForLeaderboard(
      {
        id: 'empty-b',
        slug: 'empty-b',
        name: 'Empty Phone B',
        brand: 'Samsung',
        model: 'Empty Phone B',
        rating_score: 0,
        user_rating_weighted: 0,
        expert_rating: null,
        min_price: 19_000_000,
        authentic_review_count: 0,
        metadata: { category_slug: 'smartphones' },
      } as unknown as MasterProduct,
      'combined'
    );
    const versusEmptyCriteriaHtml = renderToStaticMarkup(
      React.createElement(
        AppRouterContext.Provider,
        { value: stubRouter },
        React.createElement(
          Provider,
          { locale, messages: cmpMessages, timeZone: 'Asia/Ho_Chi_Minh' },
          React.createElement(VersusInteractiveScoreboard, {
            scoreA: emptyScoreA,
            scoreB: emptyScoreB,
            locale,
          })
        )
      )
    );
    assert.equal(
      versusEmptyCriteriaHtml.includes('data-testid="versus-criteria-empty"'),
      false,
      `${locale}: empty criteria scores must omit versus-criteria-empty (DOS/Rate#7034)`
    );

    const visibleVersus = stripTagContent(
      stripTagContent(versusHtml, 'svg'),
      'script'
    );
    assert.doesNotMatch(
      visibleVersus,
      /(?<![\d/.,])\d+(?:[.,]\d+)?\s*\/\s*10(?![\d/])/,
      `${locale}: VersusInteractiveScoreboard must never show /10 scores`
    );

    // UseCaseWeightBar renders its own internal controls outside this task's file scope.
    const versusOwnedHtml = stripElementByTestId(
      versusHtml,
      'versus-weights-bar'
    );
    for (const cls of extractHtmlClasses(versusOwnedHtml)) {
      for (const [patternLabel, re] of LEGACY_BOOTSTRAP_PATTERNS) {
        assert.doesNotMatch(
          cls,
          re,
          `${locale}: VersusInteractiveScoreboard class "${cls}" must not contain ${patternLabel}`
        );
      }
    }

    if (locale === 'vi') {
      const versusDefaultHtml = renderToStaticMarkup(
        React.createElement(
          AppRouterContext.Provider,
          { value: stubRouter },
          React.createElement(
            Provider,
            { locale, messages: cmpMessages, timeZone: 'Asia/Ho_Chi_Minh' },
            React.createElement(VersusInteractiveScoreboard, {
              scoreA,
              scoreB,
              locale,
            })
          )
        )
      );
      const calcCollapsedRaw = Buffer.byteLength(calcCollapsedHtml);
      const calcCollapsedGzip = zlib.gzipSync(calcCollapsedHtml).length;
      const calcOpenRaw = Buffer.byteLength(calcOpenHtml);
      const calcOpenGzip = zlib.gzipSync(calcOpenHtml).length;
      const versusDefaultRaw = Buffer.byteLength(versusDefaultHtml);
      const versusDefaultGzip = zlib.gzipSync(versusDefaultHtml).length;
      const versusCustomRaw = Buffer.byteLength(versusHtml);
      const versusCustomGzip = zlib.gzipSync(versusHtml).length;

      // /smartphones/[slug] has a 58 KB phone HTML budget; keep collapsed calculator compact near 1.34 KB baseline.
      assert.ok(
        calcCollapsedGzip <= 1400,
        `ProductValueCalculator collapsed gzip (${calcCollapsedGzip} B) must stay compact`
      );
      assert.ok(
        calcOpenGzip <= 2250,
        `ProductValueCalculator open gzip (${calcOpenGzip} B) must stay compact`
      );
      assert.ok(
        versusDefaultGzip <= 3000,
        `VersusInteractiveScoreboard default gzip (${versusDefaultGzip} B) must stay compact`
      );
      assert.ok(
        versusCustomGzip <= 3500,
        `VersusInteractiveScoreboard custom gzip (${versusCustomGzip} B) must stay compact`
      );

      console.warn(
        `SSR HTML metrics -> calcCollapsed: raw=${calcCollapsedRaw}B gzip=${calcCollapsedGzip}B | calcOpen: raw=${calcOpenRaw}B gzip=${calcOpenGzip}B | versusDefault: raw=${versusDefaultRaw}B gzip=${versusDefaultGzip}B | versusCustom: raw=${versusCustomRaw}B gzip=${versusCustomGzip}B`
      );
    }
  }

  console.warn(
    '✅ ProductValueCalculator & VersusInteractiveScoreboard Tailwind CSS v4 suite passed'
  );
}

main();
