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
import enMessages from '../../../../locales/en.json';
import viMessages from '../../../../locales/vi.json';
import { pickClientMessages } from '../../../lib/client-messages';
import { EMPTY_RADAR_SIGNAL } from '../../../lib/deal-radar';
import {
  parseEcommerceUrlOrQuery,
  type MerchantOffer,
  type OfferDiscountAnalysis,
  type UrlInspectionResult,
} from '../../../lib/rate-domain';

const LOCALES = ['vi', 'en'] as const;

const mockRouter: AppRouterInstance = {
  back: () => {},
  forward: () => {},
  refresh: () => {},
  push: () => {},
  replace: () => {},
  prefetch: () => {},
  bfcacheId: 'test-inspect-tailwind',
};

const IntlProvider = NextIntlClientProvider as React.ComponentType<{
  locale: string;
  messages: Record<string, unknown>;
  timeZone: string;
  children?: React.ReactNode;
}>;

function messagesForLocale(locale: (typeof LOCALES)[number]) {
  return locale === 'vi' ? viMessages : enMessages;
}

function makeOffer(
  id: string,
  priceCurrent: number,
  priceOriginal: number | null = null,
  availability: 'in_stock' | 'out_of_stock' | 'discontinued' = 'in_stock'
): MerchantOffer {
  return {
    id,
    platform: 'shopee',
    title: `Offer ${id}`,
    price_current: priceCurrent,
    price_original: priceOriginal,
    stock: availability === 'in_stock' ? 5 : 0,
    rating_star: 4.8,
    rating_count: 14,
    url: `https://shopee.vn/item-i.2259.${id}`,
    availability,
    merchant: {
      id: `merchant-${id}`,
      name: `Shop ${id}`,
      platform: 'shopee',
      is_official: true,
      rating_star: 4.8,
      follower_count: 2500,
      location: 'VN',
      risk_score: 8,
      dosafe_risk_score: 8,
      review_risk_score: 12,
      review_risk_breakdown: { total_reviews: 40 },
    },
  } as unknown as MerchantOffer;
}

function makeDiscountAnalysis(
  verdict: OfferDiscountAnalysis['verdict'],
  priceCurrent = 19_990_000,
  priceOriginal: number | null = 24_990_000
): OfferDiscountAnalysis {
  return {
    product_id: 'offer-main',
    merchant_name: 'Shop main',
    platform: 'shopee',
    price_current: priceCurrent,
    price_original: priceOriginal,
    claimed_discount_pct: 20,
    real_discount_vs_median_pct: verdict === 'genuine_deal' ? 12 : 0,
    historical_min_price: 19_500_000,
    historical_max_price: 24_000_000,
    historical_median_price: 22_000_000,
    observation_count: 8,
    verdict,
    badge_label: verdict,
    explanation: verdict,
  };
}

const LEGACY_BOOTSTRAP_PATTERNS: readonly [string, RegExp][] = [
  [
    'btn / btn-*',
    /(?:^|[\s"'`])btn(?:-(?:primary|secondary|outline|sm|lg|danger|success|warning))?(?=[\s"'`])/,
  ],
  ['input-group*', /\binput-group(?:-lg|-text|-sm)?\b/],
  ['form-control / form-select', /\bform-(?:control|select|label)\b/],
  [
    'alert / alert-danger',
    /(?:class(?:Name)?=["'][^"']*\balert\b|\balert-(?:danger|success|warning)\b)/,
  ],
  ['progress / progress-bar', /\bprogress(?:-bar)?\b/],
  [
    'table / table-responsive / table-light',
    /(?:class(?:Name)?=["'][^"']*\btable\b|\btable-(?:responsive|light)\b)/,
  ],
  [
    'container / row / g-*',
    /(?:^|[\s'`]|(?<!scope=)")(?:container(?:-fluid)?|row|g-[234])(?=[\s"'`])/,
  ],
  ['col-* grid', /(?:^|[\s"'`])col-(?:\d+|sm-|md-|lg-|xl-)[\w-]*(?=[\s"'`])/],
  ['d-flex / d-grid', /\bd-(?:inline-)?(?:flex|grid|none|block)\b/],
  [
    'flex-column / justify-content-* / align-items-*',
    /\b(?:flex-column|justify-content-[\w-]+|align-items-[\w-]+)\b/,
  ],
  [
    'bg-light / bg-white / bg-dark / bg-opacity-10 / bg-warning-subtle',
    /\bbg-(?:light|white|dark|opacity-10|warning-subtle)\b/,
  ],
  [
    'text-dark / text-muted / text-white* / text-uppercase / text-wrap / text-start / text-decoration-*',
    /\btext-(?:dark|muted|white(?:-50)?|uppercase|wrap|start|decoration-(?:none|line-through)|warning-emphasis)\b/,
  ],
  [
    'mw-100 / w-100 / h-100 / rounded-3 / rounded-4 / rounded-full / shadow-sm',
    /\b(?:mw-100|w-100|h-100|rounded-[34]|rounded-full|shadow-sm)\b/,
  ],
  [
    'Bootstrap spacing / heading / font utilities',
    /(?:^|[\s"'`])(?:fw-(?:bold|semibold|medium)|fs-[1-6]|h[1-6]|small|ms-auto|me-[12]|py-5|p-[2-5]|p-lg-5|pt-[23]|mb-[0-4]|mt-[13])(?=[\s"'`])/,
  ],
  ['border-0 / border-top', /\bborder-(?:0|top)\b/],
];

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

  const webSrcDir = join(__dirname, '..', '..', '..');
  const workspacePath = join(
    webSrcDir,
    'components/inspect/DeepInspectWorkspace.tsx'
  );
  const pagePath = join(webSrcDir, 'app/[locale]/inspect/page.tsx');
  const tailwindPath = join(webSrcDir, 'app/style/tailwind.css');

  const workspaceSrc = readFileSync(workspacePath, 'utf8');
  const pageSrc = readFileSync(pagePath, 'utf8');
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
    ['DeepInspectWorkspace.tsx', workspaceSrc],
    ['app/[locale]/inspect/page.tsx', pageSrc],
    ['deep-inspect-tailwind.test.ts', readFileSync(__filename, 'utf8')],
  ] as const) {
    assert.equal(
      /[\u2013\u2014]|&[mn]dash;/i.test(src),
      false,
      `${label} must contain zero em-dashes, en-dashes, or HTML dash entities`
    );
  }

  // 3. Zero legacy Bootstrap 5 patterns or hardcoded hex colors in migrated JSX.
  const jsxSrc = workspaceSrc.slice(
    workspaceSrc.indexOf('export default function DeepInspectWorkspace')
  );
  for (const [fileLabel, src] of [
    ['DeepInspectWorkspace.tsx (JSX)', jsxSrc],
    ['app/[locale]/inspect/page.tsx', pageSrc],
  ] as const) {
    for (const [patternLabel, re] of LEGACY_BOOTSTRAP_PATTERNS) {
      assert.doesNotMatch(
        src,
        re,
        `${fileLabel} must not contain legacy Bootstrap pattern: ${patternLabel}`
      );
    }
    const codeOnly = src
      .replace(/\/\*[\s\S]*?\*\//g, '')
      .replace(/\/\/.*$/gm, '');
    assert.doesNotMatch(
      codeOnly,
      /#[0-9a-f]{3,8}/i,
      `${fileLabel} must use semantic CSS tokens instead of hardcoded hex colors`
    );
  }

  // Verify shadcn/ui primitives and mobile tap-target classes in source.
  for (const expectedToken of [
    '<Input',
    '<Button',
    '<Badge',
    '<Card',
    '<TableContainer',
    'data-slot="link"',
    'min-h-[44px]',
    'bg-canvas',
    'bg-surface',
    'bg-elevated',
    'text-fg-primary',
    'text-fg-secondary',
    'border-border-subtle',
  ]) {
    assert.ok(
      jsxSrc.includes(expectedToken),
      `DeepInspectWorkspace.tsx must include ${expectedToken}`
    );
  }
  assert.ok(
    pageSrc.includes('max-w-[1320px]') && pageSrc.includes('text-fg-secondary'),
    'inspect/page.tsx Suspense fallback must use Tailwind utilities'
  );

  // 4. Full SSR verification across vi, en, cs.
  const { default: DeepInspectWorkspace } =
    await import('../DeepInspectWorkspace');

  const renderInspect = (
    locale: (typeof LOCALES)[number],
    inspection: UrlInspectionResult
  ) =>
    renderToStaticMarkup(
      React.createElement(
        AppRouterContext.Provider,
        { value: mockRouter },
        React.createElement(
          IntlProvider,
          {
            locale,
            messages: pickClientMessages(
              messagesForLocale(locale) as unknown as Record<string, unknown>,
              'inspect'
            ),
            timeZone: 'Asia/Ho_Chi_Minh',
          },
          React.createElement(DeepInspectWorkspace, {
            initialQuery: inspection.query,
            initialInspection: inspection,
          })
        )
      )
    );

  const mainOffer = makeOffer('main', 19_990_000, 24_990_000, 'in_stock');
  const baitOffer = makeOffer('bait', 1_000, 24_990_000, 'in_stock');
  const soldOutOffer = makeOffer(
    'soldout',
    21_000_000,
    24_990_000,
    'out_of_stock'
  );

  for (const locale of LOCALES) {
    const richHtml = renderInspect(locale, {
      query: 'iphone-16',
      matchedType: 'product_listing',
      parsedUrl: parseEcommerceUrlOrQuery('iphone-16'),
      masterProduct: {
        id: 'mp-2259',
        slug: 'iphone-16',
        name: 'iPhone 16',
        brand: 'Apple',
        model: 'iPhone 16',
        model_key: 'apple_iphone_16',
        entity_type: 'product',
        min_price: 19_990_000,
        max_price: 22_990_000,
        merchant_count: 3,
        rating_score: 4.7,
        expert_rating: 4.5,
        expert_criteria_scores: { overall: 9.0 },
        authentic_review_count: 120,
        total_reviews: 120,
        status: 'published',
        key_specs: {
          chip: 'Apple A18',
          ram: '8GB',
          storage: '128GB',
          battery: '3561 mAh',
        },
        metadata: { category_slug: 'smartphones' },
      } as unknown as NonNullable<UrlInspectionResult['masterProduct']>,
      matchedOffer: mainOffer,
      allOffers: [mainOffer, baitOffer, soldOutOffer],
      discountAnalysis: makeDiscountAnalysis(
        'genuine_deal',
        19_990_000,
        24_990_000
      ),
      priceHistory: {
        points: [
          {
            id: 1,
            product_id: 'offer-main',
            merchant_name: 'Shop main',
            platform: 'shopee',
            is_official: true,
            recorded_at: '2026-11-15T00:00:00Z',
            price: 21_500_000,
            price_original: 24_990_000,
            source: 'crawler',
          },
          {
            id: 2,
            product_id: 'offer-main',
            merchant_name: 'Shop main',
            platform: 'shopee',
            is_official: true,
            recorded_at: '2026-11-28T00:00:00Z',
            price: 20_500_000,
            price_original: 24_990_000,
            source: 'crawler',
          },
        ],
        byOffer: {},
        lowestEverPrice: 19_500_000,
        lowestEverDate: '2026-11-28T00:00:00Z',
        lowestEverMerchant: 'Shop main',
        highestEverPrice: 24_990_000,
        currentMinPrice: 19_990_000,
        fakeDiscountCount: 0,
        genuineDealCount: 1,
      },
      radarSignal: {
        ...EMPTY_RADAR_SIGNAL,
        verdict: 'genuine_deal',
        genuineDeal: {
          platform: 'shopee',
          priceCurrent: 19_990_000,
          savingsVsMedianPct: 12,
          isMultiPlatformFloor: true,
        } as unknown as NonNullable<
          NonNullable<UrlInspectionResult['radarSignal']>['genuineDeal']
        >,
        priceSpread: {
          spreadPct: 15,
          spreadVnd: 3_000_000,
          cheapestPlatform: 'shopee',
          priciestPlatform: 'lazada',
        } as NonNullable<
          NonNullable<UrlInspectionResult['radarSignal']>['priceSpread']
        >,
      },
      reviewSummary: {
        total_analyzed: 40,
        authentic_pct: 85,
        suspicious_pct: 10,
        fake_pct: 5,
        pros: ['Display'],
        cons: [],
        ai_summary: 'Mostly verified buyer reviews.',
      },
      merchantProfile: {
        id: 'merchant-main',
        name: 'Shop main',
        platform: 'shopee',
        platform_shop_id: '1810',
        is_official: true,
        trust_score: 92,
        dosafe_risk_score: 8,
        dosafe_risk_known: true,
        review_risk_score: 12,
        review_risk_breakdown: { total_reviews: 40 },
      } as unknown as NonNullable<UrlInspectionResult['merchantProfile']>,
      suggestions: [],
    });

    for (const hook of [
      'data-slot="card"',
      'data-slot="badge"',
      'data-slot="button"',
      'data-slot="input"',
      'data-slot="link"',
      'data-slot="table-container"',
      'aria-labelledby="inspect-offers-heading"',
      'data-inspect-control="copy-link"',
      'data-testid="inspect-price-verdict-card"',
      'data-testid="inspect-omnibus-audit-card"',
      'data-testid="inspect-omnibus-window-badge"',
      'data-testid="inspect-omnibus-cycle-signal"',
      'data-testid="inspect-deal-radar-verdict"',
      'data-testid="inspect-offer-implausibly-low"',
      'data-testid="inspect-offer-unavailable"',
      'rate-stars',
      'rate-expert-stars',
    ]) {
      assert.ok(
        richHtml.includes(hook),
        `${locale}: migrated SSR HTML must include ${hook}`
      );
    }

    const inspectMessages = messagesForLocale(locale).inspect;
    for (const colKey of [
      'colMerchant',
      'colListingTitle',
      'colCurrentPrice',
      'colOriginalPrice',
      'colAction',
    ] as const) {
      assert.ok(
        richHtml.includes(`data-label="${inspectMessages[colKey]}"`),
        `${locale}: Offers Table cells must expose mobile data-label="${inspectMessages[colKey]}"`
      );
    }
    assert.ok(
      richHtml.includes('line-through'),
      `${locale}: Offers Table renders line-through when price_original > price_current`
    );

    // DOS/Rate#4673: decluttered 3-part /inspect summary checks
    assert.match(
      richHtml,
      /<details\b(?![^>]*\bopen\b)[^>]*data-testid="inspect-omnibus-audit-card"/,
      `${locale}: 30/90-day cycle details must render inside a collapsed-by-default <details> disclosure`
    );
    assert.equal(
      richHtml.includes('(DOSafe)'),
      false,
      `${locale}: Store Trust card must not expose internal (DOSafe) label jargon`
    );
    assert.ok(
      richHtml.includes(inspectMessages.reviewTaxonomySection) &&
        !richHtml.includes('5 nhóm') &&
        !richHtml.includes('5 groups'),
      `${locale}: Review Quality card must use localized review quality heading without misleading 5-group copy`
    );
    assert.ok(
      richHtml.includes(inspectMessages.riskLevelSafe) &&
        richHtml.includes('8/100'),
      `${locale}: Store Trust card must show human-readable risk level alongside score`
    );
    assert.ok(
      richHtml.includes(`aria-label="${inspectMessages.reviewBarAria}"`),
      `${locale}: Review Quality card must render horizontal segmented bar`
    );

    // DOS/Rate#4673: partial_window and blackout_gap must NOT label observed floor as "30-day low"
    const nowMs = Date.now();
    const isoAgo = (days: number) =>
      new Date(nowMs - days * 86_400_000).toISOString();
    const partialHtml = renderInspect(locale, {
      query: 'https://shopee.vn/item-partial',
      matchedType: 'product_listing',
      parsedUrl: parseEcommerceUrlOrQuery('https://shopee.vn/item-partial'),
      masterProduct: {
        id: 'mp-partial',
        slug: 'iphone-16-partial',
        name: 'iPhone 16',
        brand: 'Apple',
        model: 'iPhone 16',
        model_key: 'apple_iphone_16',
        min_price: 19_990_000,
        max_price: 22_990_000,
        merchant_count: 2,
        status: 'published',
        metadata: { category_slug: 'smartphones' },
      } as unknown as NonNullable<UrlInspectionResult['masterProduct']>,
      matchedOffer: makeOffer('partial-1', 20_500_000, 22_990_000, 'in_stock'),
      allOffers: [makeOffer('partial-1', 20_500_000, 22_990_000, 'in_stock')],
      discountAnalysis: null,
      priceHistory: {
        points: [
          {
            id: 1,
            product_id: 'partial-1',
            merchant_name: 'Shop partial-1',
            platform: 'shopee',
            is_official: true,
            price: 20_000_000,
            price_original: null,
            recorded_at: isoAgo(10),
            source: 'crawler',
          },
          {
            id: 2,
            product_id: 'partial-1',
            merchant_name: 'Shop partial-1',
            platform: 'shopee',
            is_official: true,
            price: 20_500_000,
            price_original: null,
            recorded_at: isoAgo(0),
            source: 'crawler',
          },
        ],
        byOffer: {},
        lowestEverPrice: 20_000_000,
        lowestEverDate: isoAgo(10),
        lowestEverMerchant: 'Shop partial-1',
        highestEverPrice: 22_990_000,
        currentMinPrice: 20_500_000,
        fakeDiscountCount: 0,
        genuineDealCount: 0,
      },
      reviewSummary: null,
      merchantProfile: null,
      suggestions: [],
    });
    const partialBeforeDetails = partialHtml.slice(
      0,
      partialHtml.indexOf('data-testid="inspect-omnibus-audit-card"')
    );
    assert.equal(
      partialBeforeDetails.includes(inspectMessages.statFloor30dLabel),
      false,
      `${locale}: partial_window stat tile must not claim 30-day low`
    );

    const gapHtml = renderInspect(locale, {
      query: 'https://shopee.vn/item-gap',
      matchedType: 'product_listing',
      parsedUrl: parseEcommerceUrlOrQuery('https://shopee.vn/item-gap'),
      masterProduct: {
        id: 'mp-gap',
        slug: 'iphone-16-gap',
        name: 'iPhone 16',
        brand: 'Apple',
        model: 'iPhone 16',
        model_key: 'apple_iphone_16',
        min_price: 19_990_000,
        max_price: 22_990_000,
        merchant_count: 2,
        status: 'published',
        metadata: { category_slug: 'smartphones' },
      } as unknown as NonNullable<UrlInspectionResult['masterProduct']>,
      matchedOffer: makeOffer('gap-1', 20_500_000, 22_990_000, 'in_stock'),
      allOffers: [makeOffer('gap-1', 20_500_000, 22_990_000, 'in_stock')],
      discountAnalysis: null,
      priceHistory: {
        points: [
          {
            id: 1,
            product_id: 'gap-1',
            merchant_name: 'Shop gap-1',
            platform: 'shopee',
            is_official: true,
            price: 20_000_000,
            price_original: null,
            recorded_at: isoAgo(35),
            source: 'crawler',
          },
          {
            id: 2,
            product_id: 'gap-1',
            merchant_name: 'Shop gap-1',
            platform: 'shopee',
            is_official: true,
            price: 20_500_000,
            price_original: null,
            recorded_at: isoAgo(0),
            source: 'crawler',
          },
        ],
        byOffer: {},
        lowestEverPrice: 20_000_000,
        lowestEverDate: isoAgo(35),
        lowestEverMerchant: 'Shop gap-1',
        highestEverPrice: 22_990_000,
        currentMinPrice: 20_500_000,
        fakeDiscountCount: 0,
        genuineDealCount: 0,
      },
      reviewSummary: null,
      merchantProfile: null,
      suggestions: [],
    });
    const gapBeforeDetails = gapHtml.slice(
      0,
      gapHtml.indexOf('data-testid="inspect-omnibus-audit-card"')
    );
    assert.equal(
      gapBeforeDetails.includes(inspectMessages.statFloor30dLabel),
      false,
      `${locale}: blackout_gap stat tile must not claim 30-day low`
    );

    const visibleRichHtml = richHtml.replace(/<svg[\s\S]*?<\/svg>/g, '');
    assert.equal(
      /\d\/10(?![0-9])/.test(visibleRichHtml) ||
        visibleRichHtml.includes('9.0') ||
        visibleRichHtml.includes('9,0'),
      false,
      `${locale}: migrated SSR HTML must never render raw /10 scores`
    );

    const visibleClassAttrs = Array.from(richHtml.matchAll(/<[^>]+>/g), (m) => {
      const tag = m[0];
      const clsMatch = /\bclass="([^"]+)"/.exec(tag);
      if (!clsMatch) return '';
      const cls = clsMatch[1] ?? '';
      // register-css-module-stub maps table.module.css `.container` to literal "container".
      if (tag.includes('data-slot="table-container"')) {
        return cls
          .split(/\s+/)
          .filter((token) => token !== 'container')
          .join(' ');
      }
      return cls;
    })
      .filter(Boolean)
      .join(' ');
    for (const [patternLabel, re] of [
      ...LEGACY_BOOTSTRAP_PATTERNS.filter(
        ([label]) =>
          label !== 'd-flex / d-grid' &&
          label !== 'flex-column / justify-content-* / align-items-*' &&
          label !== 'Bootstrap spacing / heading / font utilities'
      ),
      ['d-flex / d-grid', /\bd-(?:flex|grid|none)\b/],
      ['rendered alert / table class', /(?:^|\s)(?:alert|table)(?:\s|$)/],
    ] as const) {
      assert.doesNotMatch(
        visibleClassAttrs,
        re,
        `${locale}: rendered class attributes must not emit Bootstrap pattern: ${patternLabel}`
      );
    }

    // Empty / suggestions fallback also uses Card + Button with 44px tap targets.
    const emptyHtml = renderInspect(locale, {
      query: 'unknown-device',
      matchedType: 'search_suggestions',
      parsedUrl: parseEcommerceUrlOrQuery('unknown-device'),
      masterProduct: null,
      matchedOffer: null,
      allOffers: [],
      discountAnalysis: null,
      priceHistory: null,
      reviewSummary: null,
      merchantProfile: null,
      suggestions: [
        {
          id: 'sug-1',
          slug: 'iphone-16',
          name: 'iPhone 16',
          min_price: 19_990_000,
          metadata: { category_slug: 'smartphones' },
        } as unknown as NonNullable<UrlInspectionResult['suggestions']>[number],
      ],
    });
    assert.ok(
      emptyHtml.includes('data-slot="card"') &&
        emptyHtml.includes('data-slot="button"') &&
        emptyHtml.includes('min-h-[44px]'),
      `${locale}: suggestions fallback renders Card and 44px mobile Button`
    );

    // DOS/Rate#7142: decluttered hero removes stacked rate-eyebrow and aligns Copy Link with <h1>.
    assert.equal(
      richHtml.includes('rate-eyebrow'),
      false,
      `${locale}: /inspect hero must not render redundant stacked rate-eyebrow`
    );
    assert.match(
      richHtml,
      /<h1\b[^>]*>[\s\S]*?<\/h1>\s*<button\b[^>]*data-inspect-control="copy-link"/,
      `${locale}: /inspect Copy Link button must share the heading row with <h1>`
    );
  }

  const facadeSrc = readFileSync(
    join(webSrcDir, 'components/inspect/DeepInspectSsrFacade.tsx'),
    'utf8'
  );
  assert.equal(
    facadeSrc.includes('rate-eyebrow'),
    false,
    'DeepInspectSsrFacade.tsx must not render redundant stacked rate-eyebrow'
  );
  assert.match(
    facadeSrc,
    /<h1\b[^>]*>[\s\S]*?<\/h1>\s*<Button\b[^>]*data-inspect-facade-control="copy-link"/,
    'DeepInspectSsrFacade.tsx Copy Link button must share the heading row with <h1>'
  );

  console.warn('✅ DeepInspectWorkspace Tailwind v4 migration suite passed');
}

main().catch((err: unknown) => {
  console.error(err);
  process.exit(1);
});
