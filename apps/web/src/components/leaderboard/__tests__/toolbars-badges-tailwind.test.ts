import { formatRatingAttr } from '../../../lib/rating-display';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import Module from 'node:module';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import zlib from 'node:zlib';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { createTranslator, NextIntlClientProvider } from 'next-intl';
import csMessages from '../../../../locales/cs.json';
import enMessages from '../../../../locales/en.json';
import viMessages from '../../../../locales/vi.json';
import { pickClientMessages } from '../../../lib/client-messages';
import type { ItemCatalogRow } from '../../../lib/item-directory';
import type { ProductLeaderboardBadgeInfo } from '../../../lib/leaderboard-engine';
import CategoryCatalogToolbar from '../CategoryCatalogToolbar';
import ProductSpecsExportToolbar from '../ProductSpecsExportToolbar';
import MerchantShareAuditButton from '../../merchants/MerchantShareAuditButton';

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

const LEGACY_BOOTSTRAP_PATTERNS: ReadonlyArray<readonly [string, RegExp]> = [
  [
    'btn / btn-*',
    /(?:^|\s)btn(?:-(?:primary|secondary|success|danger|warning|info|light|dark|outline-\w+|sm|lg))?(?=\s|$)/,
  ],
  [
    'card-body / alert / alert-* / rate-card',
    /\b(?:card-body|rate-card|alert(?:-(?:light|danger|success|warning|info))?)\b/,
  ],
  [
    'form-control / form-select / form-label',
    /\bform-(?:control|select|label|check-input)\b/,
  ],
  [
    'd-flex / d-inline-flex / d-block / d-none / d-grid',
    /\bd-(?:inline-)?(?:flex|grid|block|none)\b/,
  ],
  [
    'flex-column / flex-grow-1 / justify-content-* / align-items-* / flex-shrink-0',
    /\b(?:flex-column|flex-grow-1|flex-shrink-0|justify-content-[\w-]+|align-items-[\w-]+)\b/,
  ],
  [
    'bg-light / bg-white / bg-dark / bg-success',
    /\bbg-(?:light|white|dark|success|danger|warning)\b/,
  ],
  [
    'text-dark / text-muted / text-secondary / text-wrap / text-uppercase / text-decoration-*',
    /\btext-(?:dark|muted|secondary|danger|success(?:-emphasis)?|wrap|uppercase|truncate|end|decoration-(?:none|line-through))\b/,
  ],
  [
    'mw-100 / w-100 / h-100 / rounded-pill / rounded-full / shadow-sm',
    /\b(?:mw-100|w-100|h-100|rounded-(?:circle|pill|full|3|4)|shadow-sm)\b/,
  ],
  [
    'Bootstrap spacing / font utilities',
    /(?:^|\s)(?:fw-(?:bold|semibold|medium)|h[1-6]|small|lh-sm|ms-(?:auto|[12])|me-[12]|pt-[1-5]|p-[2-5]|mb-[0-5]|mt-[1-5]|gap-[123])(?=\s|$)/,
  ],
  ['border / border-top', /(?:^|\s)border(?:-top)?(?=\s|$)/],
];

function messagesForLocale(locale: Locale) {
  return locale === 'en'
    ? enMessages
    : locale === 'cs'
      ? csMessages
      : viMessages;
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
  for (const match of src.matchAll(
    /const\s+\w+_CLS\s*=\s*['"`]([^'"`]+)['"`]/g
  )) {
    classes.push(match[1] ?? '');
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
  contextLabel: string
) {
  for (const cls of classes) {
    for (const [patternLabel, re] of LEGACY_BOOTSTRAP_PATTERNS) {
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

async function main() {
  console.warn(
    'Running toolbars, leaderboard badges & merchant share button Tailwind CSS v4 suite (DOS/Rate#2320)...'
  );

  // 1. Verify @source directory globs in tailwind.css.
  const tailwindCss = readFileSync(
    join(webSrcDir, 'app/style/tailwind.css'),
    'utf8'
  );
  for (const sourceLine of [
    '@source "../../components";',
    '@source "../../app";',
    '@source not "../../**/__tests__";',
    '@source not "../../app/style";',
  ]) {
    assert.ok(
      tailwindCss.includes(sourceLine),
      `tailwind.css must include ${sourceLine}`
    );
  }

  // 2. Source-level checks: zero legacy Bootstrap classes, zero hardcoded hex colors,
  //    zero em/en-dashes, and IntentLink preserved inside Button asChild.
  const componentFiles = [
    'components/leaderboard/CategoryCatalogToolbar.tsx',
    'components/leaderboard/ProductLeaderboardBadges.tsx',
    'components/leaderboard/ProductSpecsExportToolbar.tsx',
    'components/merchants/MerchantShareAuditButton.tsx',
  ] as const;

  const selfSrc = readFileSync(fileURLToPath(import.meta.url), 'utf8');
  assert.equal(
    /[\u2013\u2014]/.test(selfSrc),
    false,
    'toolbars-badges-tailwind.test.ts must contain zero em-dashes or en-dashes'
  );

  for (const rel of componentFiles) {
    const src = readFileSync(join(webSrcDir, rel), 'utf8');
    assert.equal(
      /[\u2013\u2014]/.test(src),
      false,
      `${rel} must contain zero em-dashes or en-dashes`
    );
    assertNoLegacyBootstrap(extractSourceClassStrings(src), rel);
    const codeOnly = src
      .replace(/\/\*[\s\S]*?\*\//g, '')
      .replace(/\/\/.*$/gm, '');
    assert.doesNotMatch(
      codeOnly,
      /#[0-9a-f]{3,8}/i,
      `${rel} must use semantic tokens instead of hardcoded hex colors`
    );
    assert.doesNotMatch(
      src,
      /\bstyle=\{\{/,
      `${rel} must use Tailwind utilities instead of inline style objects`
    );
  }

  const catalogToolbarSrc = readFileSync(
    join(webSrcDir, 'components/leaderboard/CategoryCatalogToolbar.tsx'),
    'utf8'
  );
  assert.equal(
    /<Link[\s>]/.test(catalogToolbarSrc),
    false,
    'CategoryCatalogToolbar must never use plain next/link <Link>'
  );
  assert.match(
    catalogToolbarSrc,
    /<Button[^>]*asChild[^>]*>[\s\S]{0,120}<IntentLink[\s\S]{0,180}data-testid="catalog-1v1-go-btn"/,
    'CategoryCatalogToolbar must preserve <IntentLink data-testid="catalog-1v1-go-btn"> inside <Button asChild>'
  );

  // 3. Full SSR checks across vi, en, cs for all 4 components.
  let activeLocale: Locale = 'vi';
  const origLoad = (
    Module as unknown as {
      _load: (req: string, parent: unknown, isMain: boolean) => unknown;
    }
  )._load;

  (
    Module as unknown as {
      _load: (req: string, parent: unknown, isMain: boolean) => unknown;
    }
  )._load = function (req: string, parent: unknown, isMain: boolean) {
    if (req === 'next-intl/server') {
      return {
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
            namespace,
          }),
      };
    }
    return origLoad.call(this, req, parent, isMain);
  };

  try {
    const { default: ProductLeaderboardBadges } =
      await import('../ProductLeaderboardBadges');

    const catalogProducts: ItemCatalogRow[] = [
      {
        id: 'p-1',
        slug: 'iphone-16-pro-max-256gb',
        item_slug: 'iphone-16-pro-max',
        name: 'iPhone 16 Pro Max 256GB',
        brand: 'Apple',
        min_price: 28_990_000,
        max_price: 33_990_000,
        rating_score: 4.8,
        expert_rating: 9.2,
        authentic_review_count: 42,
        total_reviews: 50,
        merchant_count: 4,
      } as unknown as ItemCatalogRow,
      {
        id: 'p-2',
        slug: 'galaxy-s25-ultra-256gb',
        item_slug: 'galaxy-s25-ultra',
        name: 'Samsung Galaxy S25 Ultra 256GB',
        brand: 'Samsung',
        min_price: 27_990_000,
        max_price: 32_990_000,
        rating_score: 4.7,
        expert_rating: 9.0,
        authentic_review_count: 35,
        total_reviews: 40,
        merchant_count: 3,
      } as unknown as ItemCatalogRow,
    ];

    const badgesFixture: ProductLeaderboardBadgeInfo[] = [
      {
        categorySlug: 'smartphones',
        criterion: 'combined',
        rank: 1,
        totalInCategory: 24,
        score5: 4.8,
        score10: 9.6,
      },
      {
        categorySlug: 'smartphones',
        criterion: 'camera',
        rank: 2,
        totalInCategory: 24,
        score5: 4.65,
        score10: 9.3,
      },
    ];

    for (const locale of LOCALES) {
      activeLocale = locale;
      const fullMessages = messagesForLocale(locale) as unknown as Record<
        string,
        unknown
      >;

      // 3a. CategoryCatalogToolbar
      const catalogHtml = renderToStaticMarkup(
        React.createElement(
          IntlProvider,
          {
            locale,
            messages: pickClientMessages(fullMessages, 'catalog'),
            timeZone: 'Asia/Ho_Chi_Minh',
          },
          React.createElement(CategoryCatalogToolbar, {
            categorySlug: 'smartphones',
            categoryTitle: 'Smartphones',
            products: catalogProducts,
          })
        )
      );
      for (const expected of [
        'data-slot="card"',
        'rate-catalog-toolbar',
        'border-[var(--rate-input-border)]',
        'data-slot="button"',
        'data-testid="catalog-1v1-go-btn"',
        'details class="rate-export-menu ml-auto"',
        'data-testid="copy-catalog-md-btn"',
        'data-testid="download-catalog-csv-btn"',
        'data-testid="download-catalog-json-btn"',
      ]) {
        assert.ok(
          catalogHtml.includes(expected),
          `${locale}: CategoryCatalogToolbar SSR HTML must include ${expected}`
        );
      }
      assert.match(
        catalogHtml,
        /<a[^>]*data-testid="catalog-1v1-go-btn"[^>]*data-slot="button"/,
        `${locale}: catalog-1v1-go-btn must render as IntentLink anchor with data-slot="button"`
      );
      assert.doesNotMatch(catalogHtml, /\bstyle="/);
      assertNoLegacyBootstrap(
        extractHtmlClasses(catalogHtml),
        `${locale}: CategoryCatalogToolbar`
      );
      assertFiveStarRule(catalogHtml, `${locale}: CategoryCatalogToolbar`);

      // Empty-picker fallback when all products are unparseable.
      const fallbackCatalogHtml = renderToStaticMarkup(
        React.createElement(
          IntlProvider,
          {
            locale,
            messages: pickClientMessages(fullMessages, 'catalog'),
            timeZone: 'Asia/Ho_Chi_Minh',
          },
          React.createElement(CategoryCatalogToolbar, {
            categorySlug: 'smartphones',
            categoryTitle: 'Smartphones',
            products: [
              {
                id: 'bad-1',
                slug: 'bad-a-vs-b',
                name: 'Bad VS Entry',
                brand: 'Test',
                min_price: 10_000_000,
              } as unknown as ItemCatalogRow,
            ],
          })
        )
      );
      assert.doesNotMatch(
        fallbackCatalogHtml,
        /data-testid="catalog-1v1-go-btn"/
      );
      assertNoLegacyBootstrap(
        extractHtmlClasses(fallbackCatalogHtml),
        `${locale}: CategoryCatalogToolbar fallback`
      );

      // 3b. ProductLeaderboardBadges
      const badgesElement = await ProductLeaderboardBadges({
        badges: badgesFixture,
        locale: activeLocale,
      });
      assert.ok(
        badgesElement,
        `${locale}: ProductLeaderboardBadges must render`
      );
      const badgesHtml = renderToStaticMarkup(
        React.createElement(
          IntlProvider,
          {
            locale,
            messages: { starRating: fullMessages.starRating },
            timeZone: 'Asia/Ho_Chi_Minh',
          },
          badgesElement
        )
      );
      for (const expected of [
        'border-[var(--rate-glass-border)]',
        'data-slot="badge"',
        'min-h-[24px]',
        'rate-badge-stars',
        'role="img"',
        `data-rating="${formatRatingAttr(4.8, locale, 1)}"`,
        `data-rating="${formatRatingAttr(4.65, locale, 2)}"`,
        '#1/24',
        '#2',
        'aria-hidden="true"',
      ]) {
        assert.ok(
          badgesHtml.includes(expected),
          `${locale}: ProductLeaderboardBadges SSR HTML must include ${expected}`
        );
      }
      // The standing shows stars with its value, never a bare number (#2415):
      // every number sits inside a star rating's own value span.
      assert.equal(
        /font-mono/.test(badgesHtml),
        false,
        `${locale}: the standing badge must not print a bare score chip`
      );
      // The star fill's width is the only inline style.
      assert.doesNotMatch(
        badgesHtml.replace(/style="width:[\d.]+%"/g, ''),
        /\bstyle="/
      );
      assertNoLegacyBootstrap(
        extractHtmlClasses(badgesHtml),
        `${locale}: ProductLeaderboardBadges`
      );
      assertFiveStarRule(badgesHtml, `${locale}: ProductLeaderboardBadges`);

      const emptyBadges = await ProductLeaderboardBadges({
        badges: [],
        locale: activeLocale,
      });
      assert.equal(emptyBadges, null);

      // Expert standing badge uses indigo expert stars and expert surface tokens (DOS/Rate#3397).
      const expertBadgesElement = await ProductLeaderboardBadges({
        badges: [
          {
            categorySlug: 'smartphones',
            criterion: 'expert',
            rank: 2,
            totalInCategory: 24,
            score5: 4.5,
            score10: 9.0,
          },
        ],
        locale: activeLocale,
      });
      assert.ok(
        expertBadgesElement,
        `${locale}: ProductLeaderboardBadges must render expert badge`
      );
      const expertBadgesHtml = renderToStaticMarkup(
        React.createElement(
          IntlProvider,
          {
            locale,
            messages: { starRating: fullMessages.starRating },
            timeZone: 'Asia/Ho_Chi_Minh',
          },
          expertBadgesElement
        )
      );
      for (const expected of [
        'rate-badge-stars rate-stars-expert',
        'border-[var(--rate-star-expert)]/35',
        'bg-[var(--rate-score-expert-bg)]',
        'text-[var(--rate-ink-expert)]',
      ]) {
        assert.ok(
          expertBadgesHtml.includes(expected),
          `${locale}: expert ProductLeaderboardBadges SSR HTML must include ${expected}`
        );
      }
      assertFiveStarRule(
        expertBadgesHtml,
        `${locale}: expert ProductLeaderboardBadges`
      );

      // 3c. ProductSpecsExportToolbar
      const specsHtml = renderToStaticMarkup(
        React.createElement(
          IntlProvider,
          {
            locale,
            messages: pickClientMessages(fullMessages, 'productDetail'),
            timeZone: 'Asia/Ho_Chi_Minh',
          },
          React.createElement(ProductSpecsExportToolbar, {
            productName: 'iPhone 16 Pro Max',
            productSlug: 'iphone-16-pro-max-256gb',
            brand: 'Apple',
            specifications: {},
            keySpecs: {},
            categorySlug: 'smartphones',
          })
        )
      );
      for (const expected of [
        'details class="rate-export-menu"',
        'data-slot="button"',
        'data-testid="copy-specs-md-btn"',
        'data-testid="download-specs-csv-btn"',
        'data-testid="download-specs-json-btn"',
      ]) {
        assert.ok(
          specsHtml.includes(expected),
          `${locale}: ProductSpecsExportToolbar SSR HTML must include ${expected}`
        );
      }
      assert.doesNotMatch(specsHtml, /\bstyle="/);
      assertNoLegacyBootstrap(
        extractHtmlClasses(specsHtml),
        `${locale}: ProductSpecsExportToolbar`
      );
      assertFiveStarRule(specsHtml, `${locale}: ProductSpecsExportToolbar`);

      // 3d. MerchantShareAuditButton
      const merchantShareHtml = renderToStaticMarkup(
        React.createElement(
          IntlProvider,
          {
            locale,
            messages: pickClientMessages(fullMessages, 'merchants'),
            timeZone: 'Asia/Ho_Chi_Minh',
          },
          React.createElement(MerchantShareAuditButton, {
            merchantName: 'Apple Flagship',
            platform: 'shopee',
            platformShopId: '12345',
            isOfficial: true,
            trustScore: 95,
            trustLevelLabel: 'High',
            dosafeRiskScore: 5,
            reviewSeedingRiskScore: 4,
            authenticReviews: 100,
            totalReviews: 105,
            flaggedReviews: 5,
            productCount: 12,
          })
        )
      );
      for (const expected of [
        'data-slot="button"',
        'data-testid="merchant-export-csv-btn"',
        'data-testid="merchant-export-json-btn"',
      ]) {
        assert.ok(
          merchantShareHtml.includes(expected),
          `${locale}: MerchantShareAuditButton SSR HTML must include ${expected}`
        );
      }
      assert.doesNotMatch(merchantShareHtml, /\bstyle="/);
      assertNoLegacyBootstrap(
        extractHtmlClasses(merchantShareHtml),
        `${locale}: MerchantShareAuditButton`
      );
      assertFiveStarRule(
        merchantShareHtml,
        `${locale}: MerchantShareAuditButton`
      );

      // 4. Compact SSR HTML gzip byte guards on vi locale.
      if (locale === 'vi') {
        const catalogGz = zlib.gzipSync(catalogHtml).length;
        const badgesGz = zlib.gzipSync(badgesHtml).length;
        const specsGz = zlib.gzipSync(specsHtml).length;
        const merchantGz = zlib.gzipSync(merchantShareHtml).length;
        assert.ok(
          catalogGz <= 1600,
          `CategoryCatalogToolbar SSR HTML (${catalogGz} B gzip) must stay compact`
        );
        assert.ok(
          badgesGz <= 1400,
          `ProductLeaderboardBadges SSR HTML (${badgesGz} B gzip) must stay compact`
        );
        assert.ok(
          specsGz <= 900,
          `ProductSpecsExportToolbar SSR HTML (${specsGz} B gzip) must stay compact`
        );
        assert.ok(
          merchantGz <= 700,
          `MerchantShareAuditButton SSR HTML (${merchantGz} B gzip) must stay compact`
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
    '  ✅ toolbars, leaderboard badges & merchant share button Tailwind CSS v4 suite passed'
  );
}

main().catch((err: unknown) => {
  console.error(err);
  process.exit(1);
});
