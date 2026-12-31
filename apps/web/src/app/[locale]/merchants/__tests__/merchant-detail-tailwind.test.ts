import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import Module from 'node:module';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import zlib from 'node:zlib';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { createTranslator, NextIntlClientProvider } from 'next-intl';
import { pickClientMessages } from '../../../../lib/client-messages';
import {
  AppRouterContext,
  type AppRouterInstance,
} from 'next/dist/shared/lib/app-router-context.shared-runtime';
import enMessages from '../../../../../locales/en.json';
import viMessages from '../../../../../locales/vi.json';

const testDir = dirname(fileURLToPath(import.meta.url));
const webSrcDir = join(testDir, '..', '..', '..', '..');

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
  bfcacheId: 'test-merchant-detail-tailwind',
};

function messagesForLocale(locale: Locale) {
  return locale === 'vi' ? viMessages : enMessages;
}

const LEGACY_BOOTSTRAP_PATTERNS: readonly [string, RegExp][] = [
  [
    'btn / btn-*',
    /(?:^|[\s"'`])btn(?:-(?:primary|secondary|outline|sm|lg|danger|success|warning))?(?=[\s"'`])/,
  ],
  [
    'alert / alert-*',
    /(?:class(?:Name)?=["'][^"']*\balert\b|\balert-(?:danger|success|warning)\b)/,
  ],
  [
    'table / table-responsive / table-light / table-hover',
    /(?:class(?:Name)?=["'][^"']*\btable\b|\btable-(?:responsive|light|hover)\b)/,
  ],
  [
    'container / row / g-* / breadcrumb*',
    /(?:^|[\s"'`])(?:container(?:-fluid)?|row|g-[234]|breadcrumb(?:-item)?)(?=[\s"'`])/,
  ],
  ['col-* grid', /(?:^|[\s"'`])col-(?:\d+|sm-|md-|lg-|xl-)[\w-]*(?=[\s"'`])/],
  [
    'd-flex / d-grid / d-block / d-inline-flex',
    /\bd-(?:inline-)?(?:flex|grid|none|block)\b/,
  ],
  [
    'flex-column / justify-content-* / align-items-*',
    /\b(?:flex-column|justify-content-[\w-]+|align-items-[\w-]+)\b/,
  ],
  [
    'bg-light / bg-white / bg-dark / bg-opacity-10 / bg-*-subtle',
    /\bbg-(?:light|white|dark|opacity-10|(?:success|warning|danger)-subtle)\b/,
  ],
  [
    'text-dark / text-muted / text-white* / text-uppercase / text-wrap / text-break / text-start / text-end / text-decoration-*',
    /\btext-(?:dark|muted|white(?:-50)?|uppercase|wrap|break|start|end|decoration-(?:none|line-through)|warning-emphasis|primary|success|danger|info|secondary)\b/,
  ],
  [
    'mw-100 / w-100 / h-100 / rounded-3 / rounded-4 / shadow-sm / flex-shrink-0',
    /\b(?:mw-100|w-100|h-100|rounded-[34]|shadow-sm|flex-shrink-0)\b/,
  ],
  [
    'Bootstrap spacing / heading / font utilities',
    /(?:^|[\s"'`])(?:fw-(?:bold|semibold|normal)|fs-[1-6]|display-[1-6]|h[1-6]|small|font-monospace|text-truncate|me-[12]|pe-[12]|py-[45]|p-[2-4]|p-md-5|pt-2|mb-[0-5]|mt-[12]|border-top|border-(?:success|danger)-subtle)(?=[\s"'`])/,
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
  return classes;
}

function extractHtmlClasses(html: string): string[] {
  const classes: string[] = [];
  for (const m of html.matchAll(/\bclass="([^"]+)"/g)) {
    classes.push(m[1]!);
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

function makeRichMerchant() {
  return {
    id: '11111111-1111-4111-8111-111111111111',
    platform: 'shopee',
    platform_shop_id: 'shop_1',
    name: 'Apple Flagship Store',
    slug: 'apple-flagship-store',
    url: 'https://shopee.vn/apple_flagship',
    is_official: true,
    trust_score: 92,
    dosafe_risk_score: 4,
    dosafe_risk_known: true,
    review_risk_score: 8,
    rating_star: 4.9,
    follower_count: 150_000,
    product_count: 12,
    review_risk_breakdown: {
      total_reviews: 12,
      authentic_count: 11,
      coin_spam_count: 1,
      seeding_fake_count: 0,
      sabotage_or_bombing_count: 0,
      suspicious_ratio_pct: 8,
    },
    recent_reviews: [
      {
        id: 'rev-1',
        author_name: 'Minh',
        rating_star: 5,
        comment: 'Genuine sealed box, fast delivery.',
        include_in_rating: true,
        flag_category: 'authentic',
        helpfulness_weight: 1.0,
        reason: 'verified',
        product_title: 'iPhone 16 Pro Max 256GB VN/A',
        master_slug: 'iphone-16-pro-max-256gb',
        master_category_slug: 'smartphones',
      },
      {
        id: 'rev-2',
        author_name: 'Lan Phuong',
        rating_star: 4,
        comment: 'Fast shipping for coins',
        include_in_rating: false,
        flag_category: 'low_value_coin_spam',
        helpfulness_weight: 0.25,
        reason: 'coin_spam',
        product_title: 'iPhone 16 Pro Max 256GB VN/A',
        master_slug: null,
        master_category_slug: null,
      },
    ],
    listings: [
      {
        id: 'list-1',
        platform: 'shopee',
        platform_item_id: 'item_1',
        title: 'iPhone 16 Pro Max 256GB VN/A',
        price_current: 28_990_000,
        price_original: 34_990_000,
        currency: 'VND',
        stock: 10,
        availability: 'in_stock',
        rating_star: 4.9,
        rating_count: 250,
        historical_sold: 1200,
        historical_sold_display: null,
        image: '/img/devices/apple-iphone-16-pro-max-256gb.jpg',
        url: 'https://shopee.vn/item-1',
        master_product: {
          slug: 'iphone-16-pro-max-256gb',
          name: 'iPhone 16 Pro Max 256GB',
          category_slug: 'smartphones',
          market_min_price: 28_990_000,
          display_names: null,
        },
        discount_analysis: {
          verdict: 'genuine_deal',
          historical_min_price: 28_990_000,
          observation_count: 14,
          claimed_discount_pct: 17,
          real_discount_vs_median_pct: 8,
        },
      },
      {
        id: 'list-2',
        platform: 'shopee',
        platform_item_id: 'item_2',
        title: 'Draft Unclustered Phone',
        price_current: 15_000_000,
        price_original: null,
        currency: 'VND',
        stock: 0,
        availability: 'out_of_stock',
        rating_star: null,
        rating_count: 0,
        historical_sold: 0,
        historical_sold_display: null,
        image: null,
        url: 'https://shopee.vn/item-2',
        master_product: null,
        discount_analysis: null,
      },
    ],
  };
}

function makeNoDataMerchant() {
  return {
    id: '11111111-1111-4111-8111-111111111484',
    platform: 'shopee',
    platform_shop_id: 'shop_no_data',
    name: 'No Data Store',
    slug: 'no-data-store',
    url: null,
    is_official: false,
    trust_score: null,
    dosafe_risk_score: null,
    dosafe_risk_known: false,
    review_risk_score: null,
    rating_star: null,
    follower_count: 0,
    product_count: 0,
    review_risk_breakdown: {
      total_reviews: 0,
      authentic_count: 0,
      coin_spam_count: 0,
      seeding_fake_count: 0,
      sabotage_or_bombing_count: 0,
      suspicious_ratio_pct: 0,
    },
    recent_reviews: [],
    listings: [],
  };
}

function makeDealRadar() {
  return {
    totalOffersAnalyzed: 42,
    genuineDeals: [
      {
        id: 'deal-1',
        merchantId: '11111111-1111-4111-8111-111111111111',
        merchantName: 'Apple Flagship Store',
        platform: 'shopee',
        productName: 'iPhone 16 Pro Max 256GB',
        productSlug: 'iphone-16-pro-max-256gb',
        categorySlug: 'smartphones',
        productHref: '/smartphones/iphone-16-pro-max-256gb',
        priceCurrent: 28_990_000,
        priceOriginal: 34_990_000,
        marketMinPrice: 28_990_000,
        marketMedianPrice: 31_490_000,
        savingsVsMedianPct: 8,
        offerUrl: 'https://shopee.vn/item-1',
      },
    ],
    fakeSaleTraps: [
      {
        id: 'trap-1',
        merchantId: '11111111-1111-4111-8111-111111111111',
        merchantName: 'Apple Flagship Store',
        platform: 'shopee',
        productName: 'iPhone 16 Case',
        productSlug: 'iphone-16-case',
        categorySlug: 'smartphones',
        productHref: '/smartphones/iphone-16-case',
        priceCurrent: 590_000,
        priceOriginal: 1_200_000,
        marketMedianPrice: 828_000,
        fakeMarkupPct: 45,
        offerUrl: 'https://shopee.vn/trap-1',
      },
    ],
    spreads: [],
  };
}

async function main() {
  console.warn(
    '🧪 merchants/[id] Tailwind CSS v4 migration suite (DOS/Rate#2273)'
  );

  const pagePath = join(webSrcDir, 'app/[locale]/merchants/[id]/page.tsx');
  const pageCssPath = join(
    webSrcDir,
    'app/[locale]/merchants/[id]/merchant-profile.module.css'
  );
  const tailwindPath = join(webSrcDir, 'app/style/tailwind.css');
  const inspectCopyPath = join(webSrcDir, '../e2e/inspect-copy.spec.ts');
  const riskBadgeSpecPath = join(
    webSrcDir,
    '../e2e/merchant-risk-badge.spec.ts'
  );

  const pageSrc = readFileSync(pagePath, 'utf8');
  const pageCssSrc = readFileSync(pageCssPath, 'utf8');
  const tailwindSrc = readFileSync(tailwindPath, 'utf8');
  const inspectCopySrc = readFileSync(inspectCopyPath, 'utf8');
  const riskBadgeSpecSrc = readFileSync(riskBadgeSpecPath, 'utf8');
  const selfSrc = readFileSync(__filename, 'utf8');

  // 1. tailwind.css scans components and app directory globs while .mp-* table helpers
  //    live in route-scoped merchant-profile.module.css (DOS/Rate#2324).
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
  for (const extractedToken of [
    '.mp-tbl',
    '.mp-item',
    '.mp-img',
    '.mp-m',
    '.mp-lnk',
    '.mp-acts',
    '.mp-obs',
  ]) {
    assert.equal(
      tailwindSrc.includes(extractedToken),
      false,
      `tailwind.css must not include extracted ${extractedToken}`
    );
  }
  for (const expectedToken of [
    '.tbl',
    '.item',
    '.img',
    '.m',
    '.lnk',
    '.acts',
    '.obs',
    '@media (min-width: 992px)',
  ]) {
    assert.ok(
      pageCssSrc.includes(expectedToken),
      `merchant-profile.module.css must include ${expectedToken}`
    );
  }

  // 2. Zero em-dashes, en-dashes, or HTML dash entities across touched files.
  for (const [label, src] of [
    ['app/[locale]/merchants/[id]/page.tsx', pageSrc],
    ['app/[locale]/merchants/[id]/merchant-profile.module.css', pageCssSrc],
    ['app/style/tailwind.css', tailwindSrc],
    ['e2e/inspect-copy.spec.ts', inspectCopySrc],
    ['e2e/merchant-risk-badge.spec.ts', riskBadgeSpecSrc],
    ['merchant-detail-tailwind.test.ts', selfSrc],
  ] as const) {
    assert.equal(
      /[\u2013\u2014]|&[mn]dash;/i.test(src),
      false,
      `${label} must contain zero em-dashes, en-dashes, or HTML dash entities`
    );
  }

  // 3. Zero legacy Bootstrap patterns or hardcoded hex colors in merchants/[id]/page.tsx source.
  const jsxSrc = pageSrc.slice(
    pageSrc.indexOf('export function MerchantProfilePriceBlock')
  );
  for (const cls of extractSourceClassStrings(jsxSrc)) {
    for (const [patternLabel, re] of LEGACY_BOOTSTRAP_PATTERNS) {
      assert.doesNotMatch(
        cls,
        re,
        `merchants/[id]/page.tsx className "${cls}" must not contain legacy Bootstrap pattern: ${patternLabel}`
      );
    }
  }
  const codeOnly = jsxSrc
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/\/\/.*$/gm, '');
  assert.doesNotMatch(
    codeOnly,
    /#[0-9a-f]{3,8}/i,
    'merchants/[id]/page.tsx JSX must use semantic CSS tokens instead of hardcoded hex colors'
  );

  // Decorative icons keep aria-hidden="true" (MerchantIcon always sets aria-hidden="true").
  const spriteIconTags = pageSrc.match(/<SpriteIcon\b[\s\S]*?\/>/g) ?? [];
  const bsIconTags = pageSrc.match(/<Bs[A-Z]\w*[\s\S]*?\/>/g) ?? [];
  const merchantIconTags = pageSrc.match(/<MerchantIcon\b[\s\S]*?\/>/g) ?? [];
  assert.ok(
    spriteIconTags.length + bsIconTags.length + merchantIconTags.length >= 6,
    'merchants/[id]/page.tsx must render decorative SpriteIcon / Bs* / MerchantIcon glyphs'
  );
  for (const tag of [...spriteIconTags, ...bsIconTags]) {
    assert.match(
      tag,
      /\baria-hidden="true"/,
      `Decorative icon missing aria-hidden: ${tag}`
    );
  }

  // E2E spec selectors align with migrated DOM.
  assert.ok(
    inspectCopySrc.includes('main .badge, main [data-slot="badge"]'),
    'inspect-copy.spec.ts must query main badges after .container removal'
  );
  assert.ok(
    riskBadgeSpecSrc.includes('toHaveClass(/text-ink-success/)') &&
      riskBadgeSpecSrc.includes('toHaveClass(/text-ink-danger/)'),
    'merchant-risk-badge.spec.ts must check Tailwind ink tokens on merchant-scam-status'
  );

  // 4. Full SSR verification across vi, en, cs by invoking MerchantProfilePage directly.
  let activeMerchant = makeRichMerchant();
  let activeRadar = makeDealRadar();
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
    if (req.endsWith('.module.css')) {
      return new Proxy(
        {},
        {
          get: (_target, prop) =>
            typeof prop === 'string' && prop !== '__esModule'
              ? prop
              : undefined,
        }
      );
    }
    if (req.endsWith('.css') || req.endsWith('.scss')) return {};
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
    if (
      req.endsWith('/components/page-shell') ||
      req === '../../components/page-shell'
    ) {
      return {
        __esModule: true,
        default: ({ children }: { children: React.ReactNode }) =>
          React.createElement('main', { id: 'main-content' }, children),
      };
    }
    if (req === '@/server/rate') {
      return {
        getCachedMerchantProfileById: async () => activeMerchant,
        getCachedPopulatedCategorySlugs: async () => ['smartphones'],
        getCrossPlatformDealRadar: async () => activeRadar,
      };
    }
    if (req === '@/server/rate/item-directory') {
      return {
        getItemSlugsFor: async () => ({}),
      };
    }
    return origLoad.call(this, req, parent, isMain);
  };

  try {
    const { default: MerchantProfilePage, generateMetadata } =
      await import('../[id]/page');

    const renderPage = async (
      locale: Locale,
      merchantFixture:
        | ReturnType<typeof makeRichMerchant>
        | ReturnType<typeof makeNoDataMerchant>,
      radarFixture: ReturnType<typeof makeDealRadar>
    ) => {
      activeLocale = locale;
      activeMerchant = merchantFixture as ReturnType<typeof makeRichMerchant>;
      activeRadar = radarFixture;
      const el = await MerchantProfilePage({
        params: Promise.resolve({ locale, id: merchantFixture.id }),
      });
      return renderToStaticMarkup(
        React.createElement(
          AppRouterContext.Provider,
          { value: mockRouter },
          React.createElement(
            IntlProvider,
            {
              locale,
              messages: pickClientMessages(
                messagesForLocale(locale) as unknown as Record<string, unknown>,
                'shared'
              ),
              timeZone: 'Asia/Ho_Chi_Minh',
            },
            el
          )
        )
      );
    };

    for (const locale of LOCALES) {
      const messages = messagesForLocale(locale);
      const richMerchant = makeRichMerchant();
      activeLocale = locale;
      activeMerchant = richMerchant;
      const metadata = await generateMetadata({
        params: Promise.resolve({ locale, id: richMerchant.id }),
      });
      assert.equal(
        metadata.alternates?.canonical,
        `https://rate.vn/merchants/${richMerchant.id}`,
        `${locale}: merchant canonical must remain cookie-only without locale prefix`
      );
      const og = metadata.openGraph as
        | { title?: unknown; description?: unknown; images?: unknown }
        | undefined;
      const twitter = metadata.twitter as
        | {
            card?: unknown;
            site?: unknown;
            title?: unknown;
            description?: unknown;
            images?: unknown;
          }
        | undefined;
      assert.equal(
        twitter?.card,
        'summary_large_image',
        `${locale}: merchant metadata must emit twitter summary_large_image card`
      );
      assert.equal(twitter?.site, '@rate_vn');
      assert.equal(
        twitter?.title,
        og?.title,
        `${locale}: twitter title must match openGraph title`
      );
      assert.equal(
        twitter?.description,
        og?.description,
        `${locale}: twitter description must match openGraph description`
      );
      assert.deepEqual(
        twitter?.images,
        og?.images,
        `${locale}: twitter images must match openGraph images`
      );

      const richHtml = await renderPage(locale, richMerchant, makeDealRadar());
      const jsonLdMatch = richHtml.match(
        /<script[^>]*type="application\/ld\+json"[^>]*>([\s\S]*?)<\/script>/
      );
      assert.ok(jsonLdMatch, `${locale}: merchant page must emit JSON-LD`);
      const merchantJsonLd = JSON.parse(jsonLdMatch[1]!) as {
        '@graph': Array<Record<string, unknown>>;
      };
      const onlineStoreNode = merchantJsonLd['@graph'].find(
        (n) => n['@type'] === 'OnlineStore'
      );
      assert.ok(
        onlineStoreNode,
        `${locale}: merchant JSON-LD must include OnlineStore`
      );
      assert.equal(
        onlineStoreNode.areaServed,
        'VN',
        `${locale}: OnlineStore must declare areaServed VN`
      );
      assert.equal(
        'currenciesAccepted' in onlineStoreNode,
        false,
        `${locale}: OnlineStore must not emit LocalBusiness-only currenciesAccepted`
      );
      assert.equal(
        'logo' in onlineStoreNode,
        false,
        `${locale}: OnlineStore must not fabricate logo when absent`
      );
      assert.equal(
        'image' in onlineStoreNode,
        false,
        `${locale}: OnlineStore must not fabricate image when absent`
      );

      for (const hook of [
        'data-slot="card"',
        'data-slot="badge"',
        'data-slot="button"',
        'data-slot="link"',
        'data-testid="merchant-trust-score"',
        'data-testid="merchant-trust-label"',
        'data-testid="merchant-scam-badge"',
        'data-testid="merchant-scam-status"',
        'data-testid="merchant-review-risk-badge"',
        'data-testid="merchant-review-summary"',
        'data-testid="merchant-profile-deal-radar"',
        'data-testid="merchant-profile-recorded-price"',
        'rate-scoreboard-dark rate-surface-dark',
        'class="tbl"',
        'rate-stars',
        'text-ink-success',
        'min-h-[44px]',
      ]) {
        assert.ok(
          richHtml.includes(hook),
          `${locale}: migrated merchant SSR HTML must include ${hook}`
        );
      }
      // DOS/Rate#6985: fake-markup trap card must display sanitized marketMedianPrice inline.
      assert.ok(
        richHtml.includes(
          locale === 'vi' ? 'Trung vị: 828.000 ₫' : 'Median: 828,000 ₫'
        ),
        `${locale}: merchant trap card must display its market median base inline`
      );
      for (const removedHook of [
        'data-testid="merchant-export-csv-btn"',
        'data-testid="merchant-export-json-btn"',
      ]) {
        assert.equal(
          richHtml.includes(removedHook),
          false,
          `${locale}: migrated merchant SSR HTML must omit consumer export ${removedHook} (#6046)`
        );
      }

      // Verify ! overrides on unlayered style.scss elements (h1, h2, p, ol).
      assert.match(richHtml, /<h1[^>]*mt-\[0px\]!/);
      assert.match(richHtml, /<h2[^>]*text-fg-primary!/);
      assert.match(richHtml, /<p[^>]*text-fg-secondary!/);
      assert.match(richHtml, /<ol[^>]*m-\[0px\]!/);

      // Verify all 5 columns per listing row carry data-label and overflow-hidden lg:overflow-visible.
      const mMsgs = messages.merchants;
      for (const colKey of [
        'colListedProduct',
        'colMasterProduct',
        'colRecordedPrice',
        'colPromoAudit',
        'colAuditAndSource',
      ] as const) {
        assert.ok(
          richHtml.includes(`data-label="${mMsgs[colKey]}"`),
          `${locale}: table cells must expose mobile data-label="${mMsgs[colKey]}"`
        );
      }
      const tdMatches = [...richHtml.matchAll(/<td\b([^>]*)>/g)];
      assert.equal(
        tdMatches.length,
        10,
        `${locale}: expected 2 listing rows * 5 <td> cells`
      );
      for (const [, attrs] of tdMatches) {
        assert.match(attrs ?? '', /\bdata-label="[^"]+"/);
        assert.match(attrs ?? '', /\boverflow-hidden\b/);
        assert.match(attrs ?? '', /\blg:overflow-visible\b/);
      }

      // 5-star rule: zero /10 scores in visible markup.
      const visibleRichHtml = stripTagContent(
        stripTagContent(richHtml, 'script'),
        'svg'
      );
      assert.equal(
        /\d\s*\/\s*10(?![0-9])/.test(visibleRichHtml),
        false,
        `${locale}: merchant page must never render /10 scores`
      );

      // Zero legacy Bootstrap classes emitted across page.tsx and MerchantShareAuditButton.
      for (const cls of extractHtmlClasses(richHtml)) {
        for (const [patternLabel, re] of LEGACY_BOOTSTRAP_PATTERNS) {
          assert.doesNotMatch(
            cls,
            re,
            `${locale}: rendered class "${cls}" must not contain legacy Bootstrap pattern: ${patternLabel}`
          );
        }
      }

      // High-risk store renders text-ink-danger on merchant-scam-status.
      const highRiskMerchant = {
        ...makeRichMerchant(),
        dosafe_risk_score: 60,
        dosafe_risk_known: true,
      };
      const highRiskHtml = await renderPage(
        locale,
        highRiskMerchant,
        makeDealRadar()
      );
      assert.match(
        highRiskHtml,
        /class="[^"]*text-ink-danger[^"]*"[^>]*data-testid="merchant-scam-status"/,
        `${locale}: high-risk store must render text-ink-danger on merchant-scam-status`
      );

      // No-data store renders empty states and unknown tone without Bootstrap classes.
      const emptyHtml = await renderPage(locale, makeNoDataMerchant(), {
        totalOffersAnalyzed: 0,
        genuineDeals: [],
        fakeSaleTraps: [],
        spreads: [],
      });
      assert.ok(
        emptyHtml.includes('data-tone="unknown"') &&
          !emptyHtml.includes('data-testid="merchant-trust-score"') &&
          emptyHtml.includes(mMsgs.noReviewsYet) &&
          emptyHtml.includes(mMsgs.noListingsYet),
        `${locale}: no-data merchant renders unknown tone and empty states`
      );
      for (const cls of extractHtmlClasses(emptyHtml)) {
        for (const [patternLabel, re] of LEGACY_BOOTSTRAP_PATTERNS) {
          assert.doesNotMatch(
            cls,
            re,
            `${locale}: no-data rendered class "${cls}" must not contain legacy Bootstrap pattern: ${patternLabel}`
          );
        }
      }

      // Server-rendered analyzer reasons (DOS/Rate#3741): templated copy translates
      // across vi/en/cs, while untranslated Vietnamese free text strips control
      // chars and carries lang="vi" + originalVietnamese notice in en/cs.
      const analyzerMerchant = makeRichMerchant();
      analyzerMerchant.recent_reviews = [
        {
          ...analyzerMerchant.recent_reviews[0]!,
          id: 'rev-template',
          reason: 'Đánh giá chi tiết, hợp lệ từ người dùng thực tế.',
        },
        {
          ...analyzerMerchant.recent_reviews[1]!,
          id: 'rev-freetext-vi',
          reason: 'Khách khen đóng gói\u0007 kỹ và giao hàng nhanh.',
        },
      ];
      const analyzerHtml = await renderPage(
        locale,
        analyzerMerchant,
        makeDealRadar()
      );
      assert.ok(
        analyzerHtml.includes(messages.analyzerCopy.reasonAuthentic),
        `${locale}: templated analyzer reason must render localized copy`
      );
      assert.ok(
        !analyzerHtml.includes('\u0007'),
        `${locale}: analyzer reason must strip control characters`
      );
      if (locale === 'vi') {
        assert.ok(
          analyzerHtml.includes('Khách khen đóng gói kỹ và giao hàng nhanh.'),
          'vi: free-text Vietnamese analyzer reason renders directly'
        );
        assert.ok(
          !analyzerHtml.includes(
            '<span lang="vi">Khách khen đóng gói kỹ và giao hàng nhanh.</span>'
          ),
          'vi: does not wrap Vietnamese reason in redundant lang="vi"'
        );
      } else {
        assert.ok(
          analyzerHtml.includes(
            '<span lang="vi">Khách khen đóng gói kỹ và giao hàng nhanh.</span>'
          ),
          `${locale}: free-text Vietnamese analyzer reason must carry lang="vi"`
        );
        assert.ok(
          analyzerHtml.includes(
            `(${messages.analyzerCopy.originalVietnamese})`
          ),
          `${locale}: free-text Vietnamese analyzer reason must include originalVietnamese notice`
        );
      }

      if (locale === 'vi') {
        const gzBytes = zlib.gzipSync(richHtml).length;
        assert.ok(
          gzBytes <= 7000,
          `MerchantProfilePage isolated SSR HTML (${gzBytes} B gzip) must stay compact under the 33 KB route budget`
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

  console.warn('  ✅ merchants/[id] Tailwind CSS v4 migration suite passed');
}

main().catch((err: unknown) => {
  console.error(err);
  process.exit(1);
});
