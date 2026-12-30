import assert from 'node:assert/strict';
import Module from 'node:module';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import zlib from 'node:zlib';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { NextIntlClientProvider } from 'next-intl';
import enMessages from '../../../../locales/en.json';
import viMessages from '../../../../locales/vi.json';
import { pickClientMessages } from '../../../lib/client-messages';
import type {
  MasterProductPriceHistorySummary,
  MerchantOffer,
} from '../../../lib/rate-domain';
import PriceHistorySection, {
  shortenPriceHistoryMerchantName,
} from '../PriceHistorySection';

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
  [
    'table / table-responsive / table-light / table-hover',
    /(?:^|\s)table(?:-(?:responsive|light|hover|bordered))?(?=\s|$)/,
  ],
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
    'flex-column / justify-content-* / align-items-* / flex-shrink-0',
    /\b(?:flex-column|flex-md-row|flex-lg-row|flex-shrink-0|justify-content-[\w-]+|align-items-[\w-]+)\b/,
  ],
  [
    'bg-light / bg-white / bg-dark / bg-success',
    /\bbg-(?:light|white|dark|success|danger|warning)\b/,
  ],
  [
    'text-dark / text-muted / text-secondary / text-danger / text-success* / text-uppercase / text-truncate / text-end / text-decoration-*',
    /\btext-(?:dark|muted|secondary|danger|success(?:-emphasis)?|uppercase|truncate|end|decoration-(?:none|line-through))\b/,
  ],
  [
    'mw-100 / w-100 / h-100 / rounded-circle / rounded-4 / rounded-full / shadow-sm',
    /\b(?:mw-100|w-100|h-100|rounded-(?:circle|pill|full|3|4)|shadow-sm)\b/,
  ],
  [
    'Bootstrap spacing / heading / font utilities',
    /(?:^|\s)(?:fw-(?:bold|semibold|medium)|h[1-6]|small|lh-sm|ms-[12]|me-[12]|pt-2|p-[2-5]|p-md-[45]|mb-[0-5]|mt-1|gap-[123])(?=\s|$)/,
  ],
  ['border / border-top', /(?:^|\s)border(?:-top)?(?=\s|$)/],
];

function messagesForLocale(locale: Locale) {
  const full = locale === 'en' ? enMessages : viMessages;
  return pickClientMessages(
    full as unknown as Record<string, unknown>,
    'productDetail'
  );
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

function makeFixtureData() {
  const offers: MerchantOffer[] = Array.from({ length: 8 }, (_, i) => {
    const isBait = i === 6;
    const isOutOfStock = i === 7;
    const priceCurrent = isBait ? 1_500_000 : 28_990_000 + i * 250_000;
    return {
      id: `offer-${i}`,
      platform: i % 2 === 0 ? 'shopee' : 'lazada',
      title: `Apple iPhone 16 Pro Max 256GB ${i === 0 ? 'VN/A' : 'Chinh hang'} ${i}`,
      price_current: priceCurrent,
      price_original: 34_990_000,
      stock: isOutOfStock ? 0 : 10,
      availability: isOutOfStock ? 'out_of_stock' : 'in_stock',
      rating_star: 4.9,
      rating_count: 120,
      url: `https://shopee.vn/item-i.123.${i}`,
      merchant: {
        id: `m-${i}`,
        name: `Shop Official ${i}`,
        platform: i % 2 === 0 ? 'shopee' : 'lazada',
        is_official: i % 2 === 0,
        rating_star: 4.9,
        follower_count: 10_000,
        location: 'VN',
        risk_score: 12 + i * 5,
        dosafe_risk_score: 10 + i * 5,
        review_risk_score: 14,
        review_risk_breakdown: { total_reviews: 50 },
      },
    } as unknown as MerchantOffer;
  });

  const byOffer: MasterProductPriceHistorySummary['byOffer'] =
    Object.fromEntries(
      offers.slice(0, 4).map((o, i) => [
        o.id,
        {
          product_id: o.id,
          merchant_name: o.merchant.name,
          platform: o.platform,
          price_current: o.price_current,
          price_original: o.price_original,
          claimed_discount_pct: 17,
          real_discount_vs_median_pct: i === 0 ? 8 : 0,
          historical_min_price: 28_500_000,
          historical_max_price: 33_000_000,
          historical_median_price: 31_000_000,
          observation_count: 15,
          verdict:
            i === 0
              ? 'genuine_deal'
              : i === 1
                ? 'fake_discount'
                : 'normal_price',
          badge_label: 'verdict',
          explanation: `Audit explanation for merchant ${i}`,
        },
      ])
    );

  const points: MasterProductPriceHistorySummary['points'] = offers
    .slice(0, 4)
    .flatMap((o, i) => [
      {
        id: i * 2 + 1,
        product_id: o.id,
        merchant_name: o.merchant.name,
        platform: o.platform,
        is_official: o.merchant.is_official,
        price: o.price_current + 1_000_000,
        price_original: o.price_original,
        recorded_at: '2026-11-01T00:00:00Z',
        source: 'crawler' as const,
      },
      {
        id: i * 2 + 2,
        product_id: o.id,
        merchant_name: o.merchant.name,
        platform: o.platform,
        is_official: o.merchant.is_official,
        price: o.price_current,
        price_original: o.price_original,
        recorded_at: '2026-11-28T00:00:00Z',
        source: 'crawler' as const,
      },
    ]);

  const history: MasterProductPriceHistorySummary = {
    points,
    lowestEverPrice: 28_500_000,
    lowestEverDate: '2026-11-15T00:00:00Z',
    lowestEverMerchant: 'Shop Official 0',
    highestEverPrice: 34_990_000,
    currentMinPrice: 28_990_000,
    byOffer,
    fakeDiscountCount: 1,
    genuineDealCount: 1,
  };

  return { offers, byOffer, history };
}

async function main() {
  console.warn(
    'PriceHistorySection & ProductOffersExplorer Tailwind CSS v4 suite (DOS/Rate#2267)'
  );

  const extMap = (
    Module as unknown as {
      _extensions?: Record<string, (mod: { exports: unknown }) => void>;
    }
  )._extensions;
  if (extMap && !extMap['.css']) {
    extMap['.css'] = (mod) => {
      mod.exports = new Proxy(
        {},
        {
          get: (_target, prop) =>
            typeof prop === 'string' && prop !== '__esModule'
              ? prop
              : undefined,
        }
      );
    };
  }
  const { default: ProductOffersExplorer } =
    await import('../../leaderboard/ProductOffersExplorer');

  const webSrcDir = join(__dirname, '..', '..', '..');
  const tailwindPath = join(webSrcDir, 'app/style/tailwind.css');
  const priceHistoryPath = join(
    webSrcDir,
    'components/price-history/PriceHistorySection.tsx'
  );
  const offersExplorerPath = join(
    webSrcDir,
    'components/leaderboard/ProductOffersExplorer.tsx'
  );
  const offersExplorerCssPath = join(
    webSrcDir,
    'components/leaderboard/ProductOffersExplorer.module.css'
  );

  const tailwindSrc = readFileSync(tailwindPath, 'utf8');
  const priceHistorySrc = readFileSync(priceHistoryPath, 'utf8');
  const offersExplorerSrc = readFileSync(offersExplorerPath, 'utf8');
  const offersExplorerCssSrc = readFileSync(offersExplorerCssPath, 'utf8');
  const selfSrc = readFileSync(__filename, 'utf8');

  // 1. tailwind.css scans components and app directory globs while ProductOffersExplorer
  //    table helpers live in its route/component-scoped CSS module (DOS/Rate#2324).
  for (const expectedToken of [
    '@source "../../components";',
    '@source "../../app";',
    '@source not "../../**/__tests__";',
    '@source not "../../app/style";',
  ]) {
    assert.ok(
      tailwindSrc.includes(expectedToken),
      `tailwind.css must include ${expectedToken}`
    );
  }
  for (const extractedToken of [
    '.oe-tbl',
    '.oe-m',
    '.oe-badges',
    '.oe-trust',
    '.oe-lnk',
    '.oe-acts',
  ]) {
    assert.equal(
      tailwindSrc.includes(extractedToken),
      false,
      `tailwind.css must not include extracted ${extractedToken}`
    );
  }
  for (const moduleToken of [
    '.tbl',
    '.m',
    '.badges',
    '.trust',
    '.lnk',
    '.acts',
    '@media (min-width: 1024px)',
  ]) {
    assert.ok(
      offersExplorerCssSrc.includes(moduleToken),
      `ProductOffersExplorer.module.css must define ${moduleToken}`
    );
  }

  // 2. Zero em-dashes, en-dashes, or HTML dash entities.
  for (const [label, src] of [
    ['PriceHistorySection.tsx', priceHistorySrc],
    ['ProductOffersExplorer.tsx', offersExplorerSrc],
    ['ProductOffersExplorer.module.css', offersExplorerCssSrc],
    ['tailwind.css', tailwindSrc],
    ['price-history-offers-tailwind.test.ts', selfSrc],
  ] as const) {
    assert.equal(
      /[\u2013\u2014]|&[mn]dash;/i.test(src),
      false,
      `${label} must contain zero em-dashes, en-dashes, or HTML dash entities`
    );
  }

  // 3. Zero legacy Bootstrap patterns or hardcoded hex colors in JSX source.
  const priceHistoryJsx = priceHistorySrc.slice(
    priceHistorySrc.indexOf('export default function PriceHistorySection')
  );
  const offersExplorerJsx = offersExplorerSrc.slice(
    offersExplorerSrc.indexOf('export default function ProductOffersExplorer')
  );

  for (const [label, jsxSrc] of [
    ['PriceHistorySection.tsx', priceHistoryJsx],
    ['ProductOffersExplorer.tsx', offersExplorerJsx],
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

  // 4. Rendered SSR HTML across vi, en, cs preserves all hooks, mobile table
  //    data-label + overflow-hidden/lg:overflow-visible, data-slot="link",
  //    ! overrides, and compact HTML budget.
  const Provider = NextIntlClientProvider as React.ComponentType<{
    locale: string;
    messages: Record<string, unknown>;
    timeZone: string;
    children?: React.ReactNode;
  }>;
  const { offers, byOffer, history } = makeFixtureData();

  for (const locale of ['vi', 'en'] as const) {
    const messages = messagesForLocale(locale);

    const phHtml = renderToStaticMarkup(
      React.createElement(
        Provider,
        { locale, messages, timeZone: 'Asia/Ho_Chi_Minh' },
        React.createElement(PriceHistorySection, {
          productName: 'iPhone 16 Pro Max 256GB',
          categorySlug: 'smartphones',
          history,
          offers,
        })
      )
    );

    for (const expected of [
      'id="price-history-section"',
      'data-slot="card"',
      'data-slot="badge"',
      'data-slot="button"',
      'data-testid="omnibus-price-audit-card"',
      'data-testid="omnibus-window-badge"',
      'data-testid="omnibus-cycle-signal"',
      'data-testid="merchant-price-audit-details"',
      'role="region"',
      'stroke="var(--rate-border-subtle)"',
      'fill="var(--rate-fg-muted)"',
    ]) {
      assert.ok(
        phHtml.includes(expected),
        `${locale}: PriceHistorySection SSR HTML must include ${expected}`
      );
    }
    assert.match(
      phHtml,
      /<details\b[^>]*data-testid="omnibus-price-audit-card"[^>]*>/,
      `${locale}: Omnibus breakdown must render as a native <details> element`
    );
    const omnibusTag =
      phHtml.match(
        /<details\b[^>]*data-testid="omnibus-price-audit-card"[^>]*>/
      )?.[0] ?? '';
    assert.equal(
      /\bopen(?:=|\s|>)/.test(omnibusTag),
      false,
      `${locale}: Omnibus <details> must be collapsed by default`
    );
    const kpiSubText = (
      messages.productDetail as Record<string, string> | undefined
    )?.priceHistoryKpiAiAuditSub;
    assert.ok(
      kpiSubText && kpiSubText.length > 0,
      `${locale}: expected priceHistoryKpiAiAuditSub fixture string`
    );
    for (const removed of [
      'data-testid="copy-price-history-md-btn"',
      'data-testid="download-price-history-csv-btn"',
      'data-testid="download-price-history-json-btn"',
      kpiSubText,
    ]) {
      assert.equal(
        phHtml.includes(removed),
        false,
        `${locale}: PriceHistorySection SSR HTML must omit ${removed} (#5981)`
      );
    }
    assert.match(phHtml, /<h2[^>]*text-fg-primary!/);
    assert.match(phHtml, /<h3[^>]*text-fg-primary!/);
    assert.match(phHtml, /<p[^>]*mb-\[0px\]!/);
    assert.doesNotMatch(phHtml, /\d\s*\/\s*10\b/);
    assert.equal(
      phHtml.includes('priceHistorySubtitlePrefix') ||
        phHtml.includes(
          (messages.productDetail as Record<string, string>)
            .priceHistorySubtitlePrefix ?? ''
        ),
      false,
      `${locale}: PriceHistorySection header must omit verbose 2-line subtitle (#6877)`
    );

    for (const cls of extractHtmlClasses(phHtml)) {
      for (const [patternLabel, re] of LEGACY_BOOTSTRAP_PATTERNS) {
        assert.doesNotMatch(
          cls,
          re,
          `${locale}: PriceHistorySection rendered class "${cls}" must not contain ${patternLabel}`
        );
      }
    }

    const oeHtml = renderToStaticMarkup(
      React.createElement(
        Provider,
        { locale, messages, timeZone: 'Asia/Ho_Chi_Minh' },
        React.createElement(ProductOffersExplorer, {
          productName: 'iPhone 16 Pro Max 256GB',
          productSlug: 'iphone-16-pro-max-256gb',
          offers,
          byOffer,
        })
      )
    );

    for (const expected of [
      'data-testid="price-spread-audit-banner"',
      'data-testid="offers-official-vna-filter-btn"',
      'data-testid="offer-origin-badge"',
      'data-testid="offer-channel-pill"',
      'data-testid="offer-implausibly-low"',
      'data-testid="offer-unavailable"',
      'href="#price-history-section"',
      'data-slot="link"',
      'data-slot="select"',
      'data-slot="table-container"',
      'role="region"',
      'tabindex="0"',
      'rate-tap-link lnk',
      'class="tbl"',
      'border-[var(--rate-input-border)]',
    ]) {
      assert.ok(
        oeHtml.includes(expected),
        `${locale}: ProductOffersExplorer SSR HTML must include ${expected}`
      );
    }

    const tdMatches = [...oeHtml.matchAll(/<td\b([^>]*)>/g)];
    assert.equal(
      tdMatches.length,
      offers.length * 5,
      `${locale}: ProductOffersExplorer must render 5 <td> cells per offer row`
    );
    for (const [, attrs] of tdMatches) {
      assert.match(
        attrs ?? '',
        /\bdata-label="[^"]+"/,
        `${locale}: every <td> must expose data-label for mobile stacked cards`
      );
      assert.match(
        attrs ?? '',
        /\boverflow-hidden\b/,
        `${locale}: every <td> must include overflow-hidden to clear ::before float`
      );
      assert.match(
        attrs ?? '',
        /\blg:overflow-visible\b/,
        `${locale}: every <td> must restore lg:overflow-visible on desktop`
      );
    }

    for (const cls of extractHtmlClasses(oeHtml)) {
      for (const [patternLabel, re] of LEGACY_BOOTSTRAP_PATTERNS) {
        assert.doesNotMatch(
          cls,
          re,
          `${locale}: ProductOffersExplorer rendered class "${cls}" must not contain ${patternLabel}`
        );
      }
    }

    // Empty filtered state & empty chart range also stay Bootstrap-free.
    const emptyRangeHtml = renderToStaticMarkup(
      React.createElement(
        Provider,
        { locale, messages, timeZone: 'Asia/Ho_Chi_Minh' },
        React.createElement(PriceHistorySection, {
          productName: 'iPhone 16 Pro Max 256GB',
          categorySlug: 'smartphones',
          history: { ...history, points: [] },
          offers,
        })
      )
    );
    for (const cls of extractHtmlClasses(emptyRangeHtml)) {
      for (const [patternLabel, re] of LEGACY_BOOTSTRAP_PATTERNS) {
        assert.doesNotMatch(
          cls,
          re,
          `${locale}: empty-range PriceHistorySection class "${cls}" must not contain ${patternLabel}`
        );
      }
    }

    const emptyOffersHtml = renderToStaticMarkup(
      React.createElement(
        Provider,
        { locale, messages, timeZone: 'Asia/Ho_Chi_Minh' },
        React.createElement(ProductOffersExplorer, {
          productName: 'iPhone 16 Pro Max 256GB',
          productSlug: 'iphone-16-pro-max-256gb',
          offers: [],
          byOffer: {},
        })
      )
    );
    assert.match(emptyOffersHtml, /<p[^>]*mb-\[8px\]!/);
    for (const cls of extractHtmlClasses(emptyOffersHtml)) {
      for (const [patternLabel, re] of LEGACY_BOOTSTRAP_PATTERNS) {
        assert.doesNotMatch(
          cls,
          re,
          `${locale}: empty ProductOffersExplorer class "${cls}" must not contain ${patternLabel}`
        );
      }
    }

    if (locale === 'vi') {
      const phGz = zlib.gzipSync(phHtml).length;
      const oeGz = zlib.gzipSync(oeHtml).length;
      assert.ok(
        phGz <= 4500,
        `PriceHistorySection gzipped SSR HTML (${phGz} B) must stay compact`
      );
      assert.ok(
        oeGz <= 4200,
        `ProductOffersExplorer gzipped SSR HTML (${oeGz} B) must stay compact`
      );
    }
  }

  // 5. shortenPriceHistoryMerchantName strips verbose Vietnamese retail suffixes
  //    without corrupting short or international store names (#6877).
  const merchantCases: ReadonlyArray<readonly [string, string]> = [
    ['CellphoneS - Đại Lý Ủy Quyền Chính Hãng AAR', 'CellphoneS'],
    ['FPT Shop - Hệ Thống Bán Lẻ Kỹ Thuật Số', 'FPT Shop'],
    ['TopZone - Hệ Thống Ủy Quyền Chính Hãng', 'TopZone'],
    ['Hoàng Hà Mobile - Đại Lý Ủy Quyền', 'Hoàng Hà Mobile'],
    ['CellphoneS (Đại lý ủy quyền chính hãng AAR)', 'CellphoneS'],
    ['FPT Shop • Hệ Thống Bán Lẻ', 'FPT Shop'],
    ['Di Động Việt Chính Hãng', 'Di Động Việt'],
    ['ShopDunk Hệ Thống Bán Lẻ', 'ShopDunk'],
    ['Apple Flagship Store', 'Apple Flagship Store'],
    ['Tiki Trading', 'Tiki Trading'],
    ['CellphoneS', 'CellphoneS'],
    ['Chính Hãng', 'Chính Hãng'],
    ['', ''],
  ];
  for (const [raw, expected] of merchantCases) {
    assert.equal(
      shortenPriceHistoryMerchantName(raw),
      expected,
      `shortenPriceHistoryMerchantName("${raw}") must return "${expected}"`
    );
  }

  console.warn(
    '✅ PriceHistorySection & ProductOffersExplorer Tailwind CSS v4 suite passed'
  );
}

main().catch((err: unknown) => {
  console.error(err);
  process.exit(1);
});
