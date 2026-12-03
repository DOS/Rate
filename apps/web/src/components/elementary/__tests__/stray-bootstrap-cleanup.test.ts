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
import csMessages from '../../../../locales/cs.json';
import enMessages from '../../../../locales/en.json';
import viMessages from '../../../../locales/vi.json';
import { pickClientMessages } from '../../../lib/client-messages';
import ThumbImage from '../ThumbImage';
import AnalyzerText from '../../reviews/AnalyzerText';
import CompareQuickToggle from '../../compare/CompareQuickToggle';
import MerchantDirectoryExplorer, {
  merchantDirectoryDosafeDisplay,
  merchantDirectoryReviewRiskDisplay,
  merchantDirectoryTrustDisplay,
  type MerchantDirectoryExplorerItem,
} from '../../merchants/MerchantDirectoryExplorer';

const here = dirname(fileURLToPath(import.meta.url));
const webSrcDir = join(here, '..', '..', '..');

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
  bfcacheId: 'test-stray-bootstrap-cleanup',
};

const STRAY_BOOTSTRAP_PATTERNS: ReadonlyArray<readonly [string, RegExp]> = [
  ['d-inline-flex', /\bd-inline-flex\b/],
  ['align-items-center', /\balign-items-center\b/],
  ['justify-content-center', /\bjustify-content-center\b/],
  ['gap-1', /\bgap-1\b/],
  ['text-muted', /\btext-muted\b/],
  ['small', /(?:^|\s)small(?=\s|$)/],
  ['bg-success', /\bbg-success(?:-subtle)?\b/],
  ['bg-warning', /\bbg-warning(?:-subtle)?\b/],
  ['bg-danger', /\bbg-danger(?:-subtle)?\b/],
  ['text-white', /\btext-white\b/],
  ['text-dark', /\btext-dark\b/],
  [
    'text-success / text-warning-emphasis / text-danger',
    /\btext-(?:success|warning-emphasis|danger)\b/,
  ],
];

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
  for (const match of src.matchAll(/\bbadgeClass\s*:\s*([^,;]+)/g)) {
    const expr = match[1] ?? '';
    for (const lit of expr.matchAll(/['"`]([^'"`]+)['"`]/g)) {
      classes.push(lit[1] ?? '');
    }
  }
  return classes;
}

function extractHtmlClasses(html: string): string[] {
  return [...html.matchAll(/\bclass="([^"]*)"/g)].map((m) => m[1] ?? '');
}

function assertNoStrayClasses(classes: readonly string[], label: string) {
  for (const cls of classes) {
    for (const [patternName, re] of STRAY_BOOTSTRAP_PATTERNS) {
      assert.doesNotMatch(
        cls,
        re,
        `${label} class "${cls}" must not contain stray Bootstrap class: ${patternName}`
      );
    }
  }
}

function makeMerchant(
  overrides: Partial<MerchantDirectoryExplorerItem>
): MerchantDirectoryExplorerItem {
  return {
    id: '11111111-1111-4111-8111-111111111111',
    platform: 'shopee',
    platform_shop_id: 'shop_1',
    name: 'Sample Store',
    slug: 'sample-store',
    url: 'https://shopee.vn/sample_store',
    is_official: false,
    location: null,
    trust_score: 90,
    dosafe_risk_score: 5,
    dosafe_risk_known: true,
    review_risk_score: 8,
    risk_score: 10,
    rating_star: 4.8,
    follower_count: 10_000,
    product_count: 12,
    min_price: null,
    max_price: null,
    updated_at: null,
    review_risk_breakdown: {
      total_reviews: 20,
      authentic_count: 18,
      coin_spam_count: 2,
      seeding_fake_count: 0,
      sabotage_or_bombing_count: 0,
      suspicious_ratio_pct: 10,
    },
    ...overrides,
  };
}

function main() {
  console.warn('Testing stray Bootstrap utility cleanup (DOS/Rate#2394)');

  const tailwindCss = readFileSync(
    join(webSrcDir, 'app/style/tailwind.css'),
    'utf8'
  );
  const targets = [
    [
      'ThumbImage.tsx',
      'components/elementary/ThumbImage.tsx',
      '@source "../../components/elementary/ThumbImage.tsx";',
    ],
    [
      'AnalyzerText.tsx',
      'components/reviews/AnalyzerText.tsx',
      '@source "../../components/reviews/AnalyzerText.tsx";',
    ],
    [
      'CompareQuickToggle.tsx',
      'components/compare/CompareQuickToggle.tsx',
      '@source "../../components/compare/CompareQuickToggle.tsx";',
    ],
    [
      'MerchantDirectoryExplorer.tsx',
      'components/merchants/MerchantDirectoryExplorer.tsx',
      '@source "../../components/merchants/MerchantDirectoryExplorer.tsx";',
    ],
  ] as const;

  for (const [label, relPath, sourceDirective] of targets) {
    assert.ok(
      tailwindCss.includes(sourceDirective),
      `tailwind.css must scan ${label} via ${sourceDirective}`
    );
    const src = readFileSync(join(webSrcDir, relPath), 'utf8');
    assert.equal(
      /[\u2013\u2014]/.test(src),
      false,
      `${label} must contain zero em-dashes or en-dashes`
    );
    assertNoStrayClasses(extractSourceClassStrings(src), `${label} source`);
  }

  // 1. ThumbImage render checks
  const thumbFallbackHtml = renderToStaticMarkup(
    React.createElement(ThumbImage, {
      src: null,
      alt: 'Phone',
      category: 'smartphones',
      className: 'rounded-[8px] border border-border-subtle bg-surface',
      size: 44,
    })
  );
  assert.match(thumbFallbackHtml, /\binline-flex\b/);
  assert.match(thumbFallbackHtml, /\bitems-center\b/);
  assert.match(thumbFallbackHtml, /\bjustify-center\b/);
  assert.match(thumbFallbackHtml, /\brate-image-placeholder-fill\b/);
  assertNoStrayClasses(
    extractHtmlClasses(thumbFallbackHtml),
    'ThumbImage fallback'
  );

  const thumbImageHtml = renderToStaticMarkup(
    React.createElement(ThumbImage, {
      src: '/img/devices/apple-iphone-16-pro-max-256gb.jpg',
      alt: 'iPhone 16 Pro Max',
      category: 'smartphones',
      size: 44,
    })
  );
  assert.match(thumbImageHtml, /<img\b/);
  assertNoStrayClasses(
    extractHtmlClasses(thumbImageHtml),
    'ThumbImage with image'
  );

  // 2. AnalyzerText render checks (vi, en, cs)
  for (const locale of ['vi', 'en', 'cs'] as const) {
    const full =
      locale === 'en' ? enMessages : locale === 'cs' ? csMessages : viMessages;
    const scoped = pickClientMessages(
      full as unknown as Record<string, unknown>,
      'productDetail'
    );
    const html = renderToStaticMarkup(
      React.createElement(
        IntlProvider,
        { locale, messages: scoped, timeZone: 'Asia/Ho_Chi_Minh' },
        React.createElement(AnalyzerText, {
          text: 'Nhận xét gốc từ người mua thực tế.',
        })
      )
    );
    if (locale !== 'vi') {
      assert.match(
        html,
        /<span class="text-fg-secondary text-\[13px\]">/,
        `${locale}: AnalyzerText must render originalVietnamese notice with WCAG AA Tailwind classes`
      );
    }
    assertNoStrayClasses(
      extractHtmlClasses(html),
      `${locale}: AnalyzerText render`
    );
  }

  // 3. CompareQuickToggle render checks (compact and standard modes)
  for (const locale of ['vi', 'en', 'cs'] as const) {
    const full =
      locale === 'en' ? enMessages : locale === 'cs' ? csMessages : viMessages;
    const scoped = pickClientMessages(
      full as unknown as Record<string, unknown>
    );
    for (const compact of [true, false] as const) {
      const html = renderToStaticMarkup(
        React.createElement(
          IntlProvider,
          { locale, messages: scoped, timeZone: 'Asia/Ho_Chi_Minh' },
          React.createElement(CompareQuickToggle, {
            compact,
            item: {
              slug: 'iphone-16-pro-max',
              name: 'iPhone 16 Pro Max',
              brand: 'Apple',
              thumbnail: null,
              min_price: 29_990_000,
            },
          })
        )
      );
      assert.match(html, /\binline-flex\b/);
      assert.match(html, /\bitems-center\b/);
      assert.match(html, /\bgap-\[4px\]/);
      if (!compact) {
        assert.match(html, /\bflex-wrap\b/);
      }
      assertNoStrayClasses(
        extractHtmlClasses(html),
        `${locale}: CompareQuickToggle compact=${compact}`
      );
    }
  }

  // 4. MerchantDirectoryExplorer tier badge helper + render checks
  assert.equal(
    merchantDirectoryTrustDisplay(90)?.badgeClass,
    'bg-status-good-bg text-status-good-fg'
  );
  assert.equal(
    merchantDirectoryTrustDisplay(65)?.badgeClass,
    'bg-status-warn-bg text-status-warn-fg'
  );
  assert.equal(
    merchantDirectoryTrustDisplay(40)?.badgeClass,
    'bg-status-bad-bg text-status-bad-fg'
  );
  assert.equal(
    merchantDirectoryDosafeDisplay({
      dosafe_risk_score: 5,
      dosafe_risk_known: true,
    })?.badgeClass,
    'bg-status-good-bg text-status-good-fg'
  );
  assert.equal(
    merchantDirectoryDosafeDisplay({
      dosafe_risk_score: 30,
      dosafe_risk_known: true,
    })?.badgeClass,
    'bg-status-warn-bg text-status-warn-fg'
  );
  assert.equal(
    merchantDirectoryDosafeDisplay({
      dosafe_risk_score: 75,
      dosafe_risk_known: true,
    })?.badgeClass,
    'bg-status-bad-bg text-status-bad-fg'
  );
  assert.equal(
    merchantDirectoryReviewRiskDisplay({
      review_risk_score: 5,
      review_risk_breakdown: { total_reviews: 10 },
    })?.badgeClass,
    'bg-status-good-bg text-status-good-fg'
  );
  assert.equal(
    merchantDirectoryReviewRiskDisplay({
      review_risk_score: 30,
      review_risk_breakdown: { total_reviews: 10 },
    })?.badgeClass,
    'bg-status-warn-bg text-status-warn-fg'
  );
  assert.equal(
    merchantDirectoryReviewRiskDisplay({
      review_risk_score: 75,
      review_risk_breakdown: { total_reviews: 10 },
    })?.badgeClass,
    'bg-status-bad-bg text-status-bad-fg'
  );

  const explorerMerchants = [
    makeMerchant({
      id: '11111111-1111-4111-8111-111111111101',
      name: 'High Trust Shop',
      trust_score: 92,
      dosafe_risk_score: 5,
      review_risk_score: 8,
    }),
    makeMerchant({
      id: '11111111-1111-4111-8111-111111111102',
      name: 'Moderate Trust Shop',
      trust_score: 65,
      dosafe_risk_score: 35,
      review_risk_score: 32,
    }),
    makeMerchant({
      id: '11111111-1111-4111-8111-111111111103',
      name: 'Risk Trust Shop',
      trust_score: 40,
      dosafe_risk_score: 80,
      review_risk_score: 75,
    }),
  ];
  const explorerMessages = pickClientMessages(
    viMessages as unknown as Record<string, unknown>,
    'merchants'
  );
  const explorerHtml = renderToStaticMarkup(
    React.createElement(
      AppRouterContext.Provider,
      { value: mockRouter },
      React.createElement(
        IntlProvider,
        {
          locale: 'vi',
          messages: explorerMessages,
          timeZone: 'Asia/Ho_Chi_Minh',
        },
        React.createElement(MerchantDirectoryExplorer, {
          initialPage: {
            items: explorerMerchants,
            matched: explorerMerchants.length,
            offset: 0,
          },
          summary: {
            total: 3,
            official: 0,
            safe: 1,
            avgTrust: 66,
            platformCounts: { shopee: 3 },
          },
          locale: 'vi',
          initialRadarPayload: null,
        })
      )
    )
  );
  assert.match(explorerHtml, /\bbg-status-good-bg text-status-good-fg\b/);
  assert.match(explorerHtml, /\bbg-status-warn-bg text-status-warn-fg\b/);
  assert.match(explorerHtml, /\bbg-status-bad-bg text-status-bad-fg\b/);
  assertNoStrayClasses(
    extractHtmlClasses(explorerHtml),
    'MerchantDirectoryExplorer render'
  );

  console.warn('All stray Bootstrap cleanup assertions passed');
}

main();
