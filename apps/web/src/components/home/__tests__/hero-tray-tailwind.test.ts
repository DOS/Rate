import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import zlib from 'node:zlib';
import React from 'react';
import { renderToPipeableStream, renderToStaticMarkup } from 'react-dom/server';
import { NextIntlClientProvider } from 'next-intl';
import {
  AppRouterContext,
  type AppRouterInstance,
} from 'next/dist/shared/lib/app-router-context.shared-runtime';
import csMessages from '../../../../locales/cs.json';
import enMessages from '../../../../locales/en.json';
import viMessages from '../../../../locales/vi.json';
import { pickClientMessages } from '../../../lib/client-messages';
import type { HeroMerchantSuggestion } from '../../../lib/hero-merchants';
import type { HeroProductSuggestion } from '../../../lib/hero-products';
import {
  parseEcommerceUrlOrQuery,
  type OfferDiscountAnalysis,
  type UrlInspectionResult,
} from '../../../lib/rate-domain';
import type { CompareTrayItem } from '../../compare/compare-tray';

const LOCALES = ['vi', 'en', 'cs'] as const;

const mockRouter: AppRouterInstance = {
  back: () => {},
  forward: () => {},
  refresh: () => {},
  push: () => {},
  replace: () => {},
  prefetch: () => {},
  bfcacheId: 'test-hero-tray-tailwind',
};

const IntlProvider = NextIntlClientProvider as React.ComponentType<{
  locale: string;
  messages: Record<string, unknown>;
  timeZone: string;
  children?: React.ReactNode;
}>;

function messagesForLocale(locale: (typeof LOCALES)[number]) {
  return locale === 'vi'
    ? viMessages
    : locale === 'en'
      ? enMessages
      : csMessages;
}

const LEGACY_BOOTSTRAP_PATTERNS: readonly [string, RegExp][] = [
  [
    'btn / btn-*',
    /(?:^|[\s"'`])btn(?:-(?:primary|secondary|outline|sm|lg|danger|success|warning))?(?=[\s"'`]|$)/,
  ],
  [
    'form-control / form-select',
    /(?:^|[\s"'`])form-(?:control|select|label)(?=[\s"'`]|$)/,
  ],
  [
    'alert / alert-danger',
    /(?:className=["'][^"']*\balert\b|\balert-(?:danger|success|warning)\b|^(?:alert)$)/,
  ],
  [
    'row / col-* / gx-* / g-*',
    /(?:^|[\s"'`])(?:row|col(?:-(?:auto|\d+|sm-|md-|lg-|xl-)[\w-]*)?|gx?-[0-5])(?=[\s"'`]|$)/,
  ],
  [
    'd-flex / d-inline-flex / d-none / d-sm-*',
    /(?:^|[\s"'`])d-(?:inline-)?(?:flex|grid|none|block|sm-(?:flex|inline))(?=[\s"'`]|$)/,
  ],
  [
    'flex-column / flex-grow-1 / flex-shrink-0 / justify-content-* / align-items-*',
    /(?:^|[\s"'`])(?:flex-column|flex-grow-1|flex-shrink-0|justify-content-[\w-]+|align-items-[\w-]+)(?=[\s"'`]|$)/,
  ],
  [
    'position-fixed / position-relative / position-absolute / start-* / end-* / bottom-0 / translate-middle-x',
    /(?:^|[\s"'`])(?:position-(?:fixed|relative|absolute)|start-(?:0|50)|end-0|bottom-0|translate-middle-x)(?=[\s"'`]|$)/,
  ],
  [
    'bg-light / bg-white / bg-dark',
    /(?:^|[\s"'`])bg-(?:light|white|dark)(?=[\s"'`]|$)/,
  ],
  [
    'text-dark / text-muted / text-light / text-white / text-primary / text-danger / text-success / text-warning / text-uppercase / text-decoration-* / text-truncate / text-nowrap / text-start / text-end',
    /(?:^|[\s"'`])text-(?:dark|muted|light|white(?:-50)?|primary|danger|success|warning|uppercase|decoration-(?:none|line-through)|truncate|nowrap|start|end)(?=[\s"'`]|$)/,
  ],
  ['hover-bg-light', /(?:^|[\s"'`])hover-bg-light(?=[\s"'`]|$)/],
  [
    'rounded-2 / rounded-3 / rounded-4 / rounded-pill / rounded-full / shadow-sm / shadow-lg / shadow-none',
    /(?:^|[\s"'`])(?:rounded-[234]|rounded-pill|rounded-full|shadow-(?:sm|lg|none))(?=[\s"'`]|$)/,
  ],
  [
    'Bootstrap spacing / font / heading utilities',
    /(?:^|[\s"'`])(?:fw-(?:bold|semibold|medium)|fs-[1-6]|h[1-6]|small|ms-[0-4]|me-[0-4]|mt-[1-4]|mb-[0-4]|px-[1-4]|py-[1-4]|pt-[1-4]|pb-[1-4]|ps-[1-4]|pe-[1-4]|p-[0-4]|m-[0-4]|gap-[0-4])(?=[\s"'`]|$)/,
  ],
  [
    'border-0 / border-top / border-bottom / border-danger / border-secondary / border-opacity-25',
    /(?:^|[\s"'`])border-(?:0|top|bottom|danger|secondary|opacity-25)(?=[\s"'`]|$)/,
  ],
];

function normalizeOutOfScopeChildClasses(rawCls: string): string | null {
  if (
    rawCls === 'd-inline-flex align-items-center flex-wrap gap-1' ||
    rawCls === 'd-inline-flex align-items-center gap-1'
  ) {
    return null;
  }
  // Skip ListGroupItem / StarRating / RadarBadge classes from shared primitives outside file scope.
  if (rawCls.includes('focus-visible:outline-offset-[-2px]!')) {
    return null;
  }
  return rawCls;
}

function extractHtmlClasses(html: string): string[] {
  return [...html.matchAll(/\bclass="([^"]*)"/g)].map((m) => m[1] ?? '');
}

async function main() {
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

  const webRoot = join(__dirname, '..', '..', '..', '..');
  const webSrcDir = join(webRoot, 'src');
  const heroPath = join(webSrcDir, 'components/home/HeroSearchInspector.tsx');
  const heroInspectPanelPath = join(
    webSrcDir,
    'components/home/HeroInspectPanel.tsx'
  );
  const trayPath = join(webSrcDir, 'components/compare/CompareTrayBar.tsx');
  const trayContentPath = join(
    webSrcDir,
    'components/compare/CompareTrayBarContent.tsx'
  );
  const tailwindPath = join(webSrcDir, 'app/style/tailwind.css');

  const heroSrc = readFileSync(heroPath, 'utf8');
  const heroInspectPanelSrc = readFileSync(heroInspectPanelPath, 'utf8');
  const traySrc = readFileSync(trayPath, 'utf8');
  const trayContentSrc = readFileSync(trayContentPath, 'utf8');
  const tailwindSrc = readFileSync(tailwindPath, 'utf8');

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
    ['HeroSearchInspector.tsx', heroSrc],
    ['HeroInspectPanel.tsx', heroInspectPanelSrc],
    ['CompareTrayBar.tsx', traySrc],
    ['CompareTrayBarContent.tsx', trayContentSrc],
    ['tailwind.css', tailwindSrc],
    ['hero-tray-tailwind.test.ts', readFileSync(__filename, 'utf8')],
  ] as const) {
    assert.equal(
      /[\u2013\u2014]|&[mn]dash;/i.test(src),
      false,
      `${label} must contain zero em-dashes, en-dashes, or HTML dash entities`
    );
  }

  // 3. Zero legacy Bootstrap 5 patterns or hardcoded hex colors across HeroSearchInspector.tsx, HeroInspectPanel.tsx, CompareTrayBar.tsx, and CompareTrayBarContent.tsx JSX.
  const heroJsx = heroSrc.slice(
    heroSrc.indexOf('export default function HeroSearchInspector')
  );
  const trayShellJsx = traySrc.slice(
    traySrc.indexOf('export default function CompareTrayBar')
  );
  const trayContentJsx = trayContentSrc.slice(
    trayContentSrc.indexOf('export default function CompareTrayBarContent')
  );
  for (const [fileLabel, src] of [
    ['HeroSearchInspector.tsx', heroSrc],
    ['HeroInspectPanel.tsx', heroInspectPanelSrc],
    ['CompareTrayBar.tsx (JSX)', trayShellJsx],
    ['CompareTrayBarContent.tsx (JSX)', trayContentJsx],
  ] as const) {
    const codeOnly = src
      .replace(/\/\*[\s\S]*?\*\//g, '')
      .replace(/\/\/.*$/gm, '');
    for (const [patternLabel, re] of LEGACY_BOOTSTRAP_PATTERNS) {
      assert.doesNotMatch(
        codeOnly,
        re,
        `${fileLabel} must not contain legacy Bootstrap pattern: ${patternLabel}`
      );
    }
    assert.doesNotMatch(
      codeOnly,
      /#[0-9a-f]{3,8}/i,
      `${fileLabel} must use semantic CSS tokens instead of hardcoded hex colors`
    );
  }
  for (const [label, src] of [
    ['HeroSearchInspector.tsx', heroSrc],
    ['HeroInspectPanel.tsx', heroInspectPanelSrc],
  ] as const) {
    assert.doesNotMatch(
      src,
      /\b(?:text-muted|fw-bold|text-success)\b/,
      `${label} must not contain stray text-muted, fw-bold, or text-success Bootstrap classes`
    );
  }

  // Verify shadcn/ui primitives, data-slot="link", search-wrap, and CompareTrayBar contracts in source.
  for (const expectedHeroToken of [
    '<Input',
    '<Button',
    '<Badge',
    '<Card',
    '<ListGroup',
    'data-slot="link"',
    'search-wrap',
    'bg-surface',
    'bg-elevated',
    'text-fg-primary',
    'text-fg-muted',
    'placeholder:text-fg-muted!',
    'text-ink-primary',
    'border-border-subtle',
  ]) {
    assert.ok(
      heroJsx.includes(expectedHeroToken),
      `HeroSearchInspector.tsx must include ${expectedHeroToken}`
    );
  }

  for (const expectedTrayToken of [
    '<Card',
    '<Button',
    '<Badge',
    '<IntentLink',
    'data-testid="compare-tray-bar"',
    'data-testid="compare-tray-combo-btn"',
    "t('trayComboCartBtn'",
    'aria-controls="rate-compare-tray-items"',
    'rate-scoreboard-dark rate-ink-on-dark',
    'border-[0px]!',
    'rate-remove-target',
    'min-h-[44px] min-w-[44px]',
    'text-fg-primary',
    'text-ink-warning',
  ]) {
    assert.ok(
      trayContentJsx.includes(expectedTrayToken),
      `CompareTrayBarContent.tsx must include ${expectedTrayToken}`
    );
  }
  assert.doesNotMatch(
    traySrc,
    /from\s+['"]@\/lib\/navigation['"]/,
    'CompareTrayBar.tsx must not import eager Link from @/lib/navigation'
  );
  assert.doesNotMatch(
    trayContentSrc,
    /from\s+['"]@\/lib\/navigation['"]/,
    'CompareTrayBarContent.tsx must not import eager Link from @/lib/navigation'
  );
  assert.doesNotMatch(
    trayContentJsx,
    /<Link[\s>]/,
    'CompareTrayBarContent.tsx must use <IntentLink> instead of eager <Link>'
  );

  // 4. E2E tray selector updates in compare-tray, compare-tray-autofill, and light-theme-controls.
  for (const rel of [
    'e2e/compare-tray.spec.ts',
    'e2e/compare-tray-autofill.spec.ts',
    'e2e/light-theme-controls.spec.ts',
  ] as const) {
    const e2eSrc = readFileSync(join(webRoot, rel), 'utf8');
    assert.ok(
      e2eSrc.includes(
        ':is(div.position-fixed.bottom-0, [data-testid="compare-tray-bar"]) :is([data-slot="card"], .card)'
      ),
      `${rel} must target :is(div.position-fixed.bottom-0, [data-testid="compare-tray-bar"]) :is([data-slot="card"], .card)`
    );
  }

  const lightThemeSrc = readFileSync(
    join(webRoot, 'e2e/light-theme-controls.spec.ts'),
    'utf8'
  );
  assert.ok(
    lightThemeSrc.includes(':is(button, a, .fw-bold, .font-bold)'),
    'light-theme-controls.spec.ts must measure .font-bold tray title'
  );

  // 5. Render SSR HTML across vi, en, cs and verify zero legacy classes, tokens, 5-star UI, and compact byte budget.
  const { default: HeroSearchInspector } =
    await import('../HeroSearchInspector');
  const { default: HeroInspectPanel } = await import('../HeroInspectPanel');
  const { default: CompareTrayBar } =
    await import('../../compare/CompareTrayBar');
  const { default: CompareTrayBarContent } =
    await import('../../compare/CompareTrayBarContent');

  const sampleProducts: HeroProductSuggestion[] = [
    {
      id: 'p-1',
      slug: 'iphone-16-128gb',
      name: 'iPhone 16 128GB',
      brand: 'Apple',
      model: 'iPhone 16',
      model_key: 'apple-iphone-16-128gb',
      min_price: 20_990_000,
      merchant_count: 4,
      user_rating_weighted: 4.8,
      storage_gb: 128,
      metadata: { category_slug: 'smartphones' },
      specifications: { category_slug: 'smartphones' },
      key_specs: { chip: 'Apple A18' },
    } as unknown as HeroProductSuggestion,
  ];
  const sampleMerchants: HeroMerchantSuggestion[] = [
    {
      id: 'm-1',
      name: 'Apple Flagship Store',
      platform: 'shopee',
      platform_shop_id: '88201679',
      is_official: true,
      trust_score: 94,
      dosafe_risk_score: 6,
    },
  ];
  const sampleInspectResult: UrlInspectionResult = {
    query: 'https://shopee.vn/item-i.88201679.27110898667',
    matchedType: 'product_listing',
    parsedUrl: parseEcommerceUrlOrQuery(
      'https://shopee.vn/item-i.88201679.27110898667'
    ),
    masterProduct: {
      id: 'p-1',
      slug: 'iphone-16-128gb',
      name: 'iPhone 16 128GB',
      brand: 'Apple',
      model: 'iPhone 16',
      min_price: 20_990_000,
      images: [],
      metadata: { category_slug: 'smartphones' },
    } as unknown as UrlInspectionResult['masterProduct'],
    matchedOffer: null,
    allOffers: [],
    discountAnalysis: {
      product_id: 'o-1',
      merchant_name: 'Apple Flagship Store',
      platform: 'shopee',
      price_current: 20_990_000,
      price_original: 24_990_000,
      claimed_discount_pct: 16,
      real_discount_vs_median_pct: 10,
      historical_min_price: 19_990_000,
      historical_max_price: 24_990_000,
      historical_median_price: 22_990_000,
      observation_count: 10,
      verdict: 'genuine_deal',
      badge_label: 'Genuine deal',
      explanation: 'Below 60-day median',
    } as OfferDiscountAnalysis,
    priceHistory: {
      lowestEverPrice: 19_990_000,
      highestEverPrice: 24_990_000,
      averagePrice: 22_500_000,
      observationCount: 10,
      points: [],
    } as unknown as UrlInspectionResult['priceHistory'],
    reviewSummary: {
      total_analyzed: 42,
      authentic_count: 39,
      suspicious_count: 3,
      authentic_pct: 92.9,
    } as unknown as UrlInspectionResult['reviewSummary'],
    merchantProfile: {
      id: 'm-1',
      name: 'Apple Flagship Store',
      platform: 'shopee',
      is_official: true,
      trust_score: 94,
      risk_score: 6,
      dosafe_risk_score: 6,
      review_risk_score: 8,
      product_count: 12,
    } as unknown as UrlInspectionResult['merchantProfile'],
    suggestions: [],
  };
  const trayItems: CompareTrayItem[] = [
    {
      slug: 'iphone-16-pro-max-256gb',
      name: 'iPhone 16 Pro Max 256GB',
      brand: 'Apple',
      thumbnail: null,
      min_price: 28_990_000,
      categoryPath: '/smartphones',
    },
    {
      slug: 'samsung-galaxy-s25-ultra-256gb',
      name: 'Galaxy S25 Ultra 256GB',
      brand: 'Samsung',
      thumbnail: null,
      min_price: 26_490_000,
      categoryPath: '/smartphones',
    },
  ];

  for (const locale of LOCALES) {
    const fullMessages = messagesForLocale(locale);
    const scopedMessages = pickClientMessages(
      fullMessages as unknown as Record<string, unknown>,
      'home'
    );

    const render = (node: React.ReactElement) =>
      renderToStaticMarkup(
        React.createElement(
          AppRouterContext.Provider,
          { value: mockRouter },
          React.createElement(
            IntlProvider,
            {
              locale,
              messages: scopedMessages,
              timeZone: 'Asia/Ho_Chi_Minh',
            },
            node
          )
        )
      );

    const heroClosedHtml = render(
      React.createElement(HeroSearchInspector, {
        initialProducts: sampleProducts,
        initialMerchants: sampleMerchants,
      })
    );
    const heroOpenHtml = render(
      React.createElement(HeroSearchInspector, {
        initialProducts: sampleProducts,
        initialMerchants: sampleMerchants,
        initialDropdownOpen: true,
      })
    );
    const heroInspectHtml = render(
      React.createElement(HeroInspectPanel, {
        initialInspectResult: sampleInspectResult,
      })
    );
    const heroMerchantOnlyHtml = render(
      React.createElement(HeroInspectPanel, {
        initialInspectResult: {
          ...sampleInspectResult,
          masterProduct: null,
        },
      })
    );
    const heroUnmatchedHtml = render(
      React.createElement(HeroInspectPanel, {
        initialInspectResult: {
          ...sampleInspectResult,
          masterProduct: null,
          merchantProfile: null,
        },
      })
    );
    const renderAsync = (node: React.ReactElement): Promise<string> =>
      new Promise((resolve, reject) => {
        const chunks: Buffer[] = [];
        const stream = new PassThrough();
        stream.on('data', (chunk: Buffer | string) => {
          chunks.push(
            typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : chunk
          );
        });
        stream.on('end', () => {
          resolve(Buffer.concat(chunks).toString('utf8'));
        });
        stream.on('error', reject);
        const { pipe } = renderToPipeableStream(
          React.createElement(
            AppRouterContext.Provider,
            { value: mockRouter },
            React.createElement(
              IntlProvider,
              {
                locale,
                messages: scopedMessages,
                timeZone: 'Asia/Ho_Chi_Minh',
              },
              node
            )
          ),
          {
            onAllReady() {
              pipe(stream);
            },
            onError(err) {
              reject(err);
            },
          }
        );
      });

    const trayEmptyHtml = render(React.createElement(CompareTrayBar));
    assert.match(
      trayEmptyHtml,
      /data-testid="compare-tray-status"/,
      `${locale}: empty CompareTrayBar must keep sr-only live region`
    );
    assert.equal(
      trayEmptyHtml.includes('data-testid="compare-tray-bar"'),
      false,
      `${locale}: empty CompareTrayBar must not mount tray UI`
    );

    const trayLazyHtml = await renderAsync(
      React.createElement(CompareTrayBar, { initialItems: trayItems })
    );
    assert.match(
      trayLazyHtml,
      /data-testid="compare-tray-bar"/,
      `${locale}: CompareTrayBar with initialItems must resolve lazy CompareTrayBarContent`
    );
    assert.match(
      trayLazyHtml,
      /data-testid="compare-tray-combo-btn"/,
      `${locale}: lazy CompareTrayBar must render combo CTA`
    );

    const trayHtml = render(
      React.createElement(CompareTrayBarContent, { items: trayItems })
    );

    // Compact SSR HTML budget checks.
    assert.ok(
      zlib.gzipSync(heroClosedHtml).length < 4096,
      `${locale}: HeroSearchInspector closed SSR HTML gzip must stay < 4 KB`
    );
    assert.ok(
      zlib.gzipSync(trayHtml).length < 4096,
      `${locale}: CompareTrayBar SSR HTML gzip must stay < 4 KB`
    );

    // Input contract (WCAG >= 3:1 border token, dark placeholder override) and data-slot contracts.
    assert.match(heroClosedHtml, /data-slot="input"/);
    assert.match(heroClosedHtml, /border-\[var\(--rate-input-border\)\]/);
    assert.match(heroClosedHtml, /placeholder:text-fg-muted!/);
    assert.match(heroInspectHtml, /placeholder:text-fg-muted!/);
    assert.match(heroClosedHtml, /class="[^"]*\bsearch-wrap\b/);
    assert.match(heroOpenHtml, /data-slot="card"/);
    assert.match(heroOpenHtml, /data-slot="list-group"/);
    assert.match(heroOpenHtml, /<a\b[^>]*data-slot="link"/);
    assert.match(heroInspectHtml, /<h2\b[^>]*text-fg-primary!/);
    assert.match(heroInspectHtml, /<p\b[^>]*text-fg-secondary!/);
    assert.match(heroUnmatchedHtml, /<h2\b[^>]*text-fg-primary!/);
    assert.match(heroUnmatchedHtml, /<p\b[^>]*text-fg-secondary!/);

    // CompareTrayBar contracts.
    assert.match(trayHtml, /data-testid="compare-tray-bar"/);
    assert.match(trayHtml, /rate-scoreboard-dark rate-ink-on-dark/);
    assert.match(trayHtml, /data-testid="compare-tray-combo-btn"/);
    assert.match(trayHtml, /aria-controls="rate-compare-tray-items"/);

    // Zero /10 expert scores (5-star UI rule).
    for (const html of [heroOpenHtml, heroInspectHtml, trayHtml]) {
      assert.doesNotMatch(html, /\b\d+(?:[.,]\d+)?\s*\/\s*10(?![\d/])/);
    }

    // Zero legacy Bootstrap classes in rendered SSR HTML.
    for (const [label, html] of [
      ['HeroSearchInspector(closed)', heroClosedHtml],
      ['HeroSearchInspector(open)', heroOpenHtml],
      ['HeroSearchInspector(inspect)', heroInspectHtml],
      ['HeroSearchInspector(merchantOnly)', heroMerchantOnlyHtml],
      ['HeroSearchInspector(unmatched)', heroUnmatchedHtml],
      ['CompareTrayBar', trayHtml],
    ] as const) {
      for (const rawCls of extractHtmlClasses(html)) {
        const cls = normalizeOutOfScopeChildClasses(rawCls);
        if (cls == null) continue;
        for (const [patternLabel, re] of LEGACY_BOOTSTRAP_PATTERNS) {
          assert.doesNotMatch(
            cls,
            re,
            `${locale} ${label} rendered class "${cls}" must not contain ${patternLabel}`
          );
        }
      }
    }
  }

  console.log('✅ hero-tray-tailwind suite passed');
}

main().catch((err: unknown) => {
  console.error(err);
  process.exit(1);
});
