import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import Module from 'node:module';
import { dirname, join, resolve } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { NextIntlClientProvider, createTranslator } from 'next-intl';
import {
  AppRouterContext,
  type AppRouterInstance,
} from 'next/dist/shared/lib/app-router-context.shared-runtime';
import { pickClientMessages } from '@/lib/client-messages';
import type { MerchantSummary } from '@/lib/rate-domain';
import MerchantDirectoryExplorer, {
  type MerchantDirectoryExplorerItem,
} from '../MerchantDirectoryExplorer';
import { MerchantListingsOverflowErrorBanner } from '../MerchantListingsOverflow';

const here = dirname(fileURLToPath(import.meta.url));
const webSrcDir = resolve(here, '../../..');
const localesDir = join(here, '../../../../locales');

const RAW_MESSAGES = {
  vi: JSON.parse(readFileSync(join(localesDir, 'vi.json'), 'utf8')) as Record<
    string,
    unknown
  >,
  en: JSON.parse(readFileSync(join(localesDir, 'en.json'), 'utf8')) as Record<
    string,
    unknown
  >,
} as const;

type Locale = keyof typeof RAW_MESSAGES;

const IntlProvider = NextIntlClientProvider as React.ComponentType<{
  readonly locale: string;
  readonly messages: Record<string, unknown>;
  readonly timeZone: string;
  readonly children?: React.ReactNode;
}>;

const mockRouter: AppRouterInstance = {
  back: () => {},
  forward: () => {},
  refresh: () => {},
  push: () => {},
  replace: () => {},
  prefetch: () => {},
  bfcacheId: 'test-merchants-a11y-seo-4789',
};

function makeMerchantSummary(index: number): MerchantSummary {
  return {
    id: `merchant-4789-${index + 1}`,
    platform: 'shopee',
    platform_shop_id: `shop-${index + 1}`,
    name: `Official Store ${index + 1}`,
    slug: `official-store-${index + 1}`,
    url: `https://shopee.vn/official-store-${index + 1}`,
    logo_url: `https://cdn.rate.vn/logos/store-${index + 1}.webp`,
    is_official: true,
    rating_star: 4.8,
    follower_count: 15_000,
    location: 'Ho Chi Minh City',
    dosafe_risk_score: 6,
    dosafe_risk_known: true,
    review_risk_score: 8,
    risk_score: 8,
    trust_score: 94,
    product_count: 42,
    min_price: 250_000,
    max_price: 2_500_000,
    review_risk_breakdown: {
      total_reviews: 60,
      authentic_count: 57,
      coin_spam_count: 2,
      seeding_fake_count: 1,
      sabotage_or_bombing_count: 0,
      suspicious_ratio_pct: 5,
    },
    updated_at: '2026-12-20T00:00:00Z',
  };
}

function makeMerchantProfile() {
  return {
    id: '11111111-1111-4111-8111-111111114789',
    platform: 'shopee',
    platform_shop_id: 'shop_4789',
    name: 'Anker Official Store',
    slug: 'anker-official-store',
    url: 'https://shopee.vn/anker_official',
    is_official: true,
    trust_score: 93,
    dosafe_risk_score: 4,
    dosafe_risk_known: true,
    review_risk_score: 6,
    rating_star: 4.9,
    follower_count: 85_000,
    product_count: 2,
    location: 'Ho Chi Minh City',
    review_risk_breakdown: {
      total_reviews: 12,
      authentic_count: 11,
      coin_spam_count: 1,
      seeding_fake_count: 0,
      sabotage_or_bombing_count: 0,
      suspicious_ratio_pct: 8,
    },
    recent_reviews: [],
    listings: [
      {
        id: 'list-1',
        platform: 'shopee',
        platform_item_id: 'item_1',
        title: 'Anker 737 Power Bank',
        price_current: 2_490_000,
        price_original: 2_990_000,
        currency: 'VND',
        stock: 10,
        availability: 'in_stock',
        rating_star: 4.9,
        rating_count: 120,
        historical_sold: 450,
        historical_sold_display: null,
        image: null,
        url: 'https://shopee.vn/item-1',
        master_product: {
          slug: 'anker-737-power-bank',
          name: 'Anker 737 Power Bank',
          category_slug: 'smartphones',
          market_min_price: 2_490_000,
          display_names: null,
        },
        discount_analysis: null,
      },
      {
        id: 'list-2',
        platform: 'shopee',
        platform_item_id: 'item_2',
        title: 'Anker Nano II 65W',
        price_current: 890_000,
        price_original: 1_090_000,
        currency: 'VND',
        stock: 8,
        availability: 'in_stock',
        rating_star: 4.8,
        rating_count: 90,
        historical_sold: 300,
        historical_sold_display: null,
        image: null,
        url: 'https://shopee.vn/item-2',
        master_product: {
          slug: 'anker-nano-ii-65w',
          name: 'Anker Nano II 65W',
          category_slug: 'smartphones',
          market_min_price: 890_000,
          display_names: null,
        },
        discount_analysis: null,
      },
    ],
  };
}

function classTokens(tag: string): Set<string> {
  const match = /\bclass="([^"]*)"/.exec(tag);
  assert.ok(match, `Expected class attribute in tag: ${tag}`);
  return new Set(match[1]!.split(/\s+/).filter(Boolean));
}

async function renderMerchantsDirectoryPage(
  locale: Locale,
  merchants: readonly MerchantSummary[]
): Promise<string> {
  const moduleInternals = Module as unknown as {
    _load: (req: string, parent: unknown, isMain: boolean) => unknown;
    _cache: Record<string, unknown>;
  };
  const origLoad = moduleInternals._load;

  for (const key of Object.keys(moduleInternals._cache)) {
    if (
      key.endsWith('/merchants/page.tsx') ||
      key.endsWith('\\merchants\\page.tsx')
    ) {
      delete moduleInternals._cache[key];
    }
  }

  moduleInternals._load = function (
    req: string,
    parent: unknown,
    isMain: boolean
  ) {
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
        getTranslations: async ({
          locale: reqLocale,
          namespace,
        }: {
          locale: string;
          namespace: string;
        }) => {
          const safeLocale: Locale = reqLocale === 'en' ? 'en' : 'vi';
          return createTranslator({
            locale: safeLocale,
            messages: RAW_MESSAGES[safeLocale],
            namespace: namespace as never,
          });
        },
      };
    }
    if (
      req === '../components/page-shell' ||
      req.endsWith('/components/page-shell')
    ) {
      return {
        __esModule: true,
        default: ({ children }: { children: React.ReactNode }) =>
          React.createElement('main', null, children),
      };
    }
    if (req === '@/components/providers/ClientMessages') {
      return {
        __esModule: true,
        default: ({ children }: { children: React.ReactNode }) =>
          React.createElement(React.Fragment, null, children),
      };
    }
    if (req === '@/components/compare/CompareTrayBar') {
      return { __esModule: true, default: () => null };
    }
    if (req === '@/components/elementary/IntentLink') {
      return {
        IntentLink: ({
          href,
          children,
          ...rest
        }: {
          href: string;
          children?: React.ReactNode;
        }) => React.createElement('a', { href, ...rest }, children),
      };
    }
    if (req === '@/server/rate') {
      return {
        getCachedMerchantsList: async () => [...merchants],
        getCachedPopulatedCategorySlugs: async () => ['smartphones'],
      };
    }
    return origLoad.call(this, req, parent, isMain);
  };

  try {
    const pageMod = await import('../../../app/[locale]/merchants/page');
    const tree = await pageMod.default({
      params: Promise.resolve({ locale }),
    });
    return renderToStaticMarkup(
      React.createElement(
        AppRouterContext.Provider,
        { value: mockRouter },
        React.createElement(
          IntlProvider,
          {
            locale,
            messages: pickClientMessages(RAW_MESSAGES[locale], 'merchants'),
            timeZone: 'Asia/Ho_Chi_Minh',
          },
          tree
        )
      )
    );
  } finally {
    moduleInternals._load = origLoad;
  }
}

async function renderMerchantDetailPage(locale: Locale): Promise<string> {
  const merchant = makeMerchantProfile();
  const moduleInternals = Module as unknown as {
    _load: (req: string, parent: unknown, isMain: boolean) => unknown;
    _cache: Record<string, unknown>;
  };
  const origLoad = moduleInternals._load;

  for (const key of Object.keys(moduleInternals._cache)) {
    if (
      key.endsWith('/merchants/[id]/page.tsx') ||
      key.endsWith('\\merchants\\[id]\\page.tsx')
    ) {
      delete moduleInternals._cache[key];
    }
  }

  moduleInternals._load = function (
    req: string,
    parent: unknown,
    isMain: boolean
  ) {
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
        getLocale: async () => locale,
        getTranslations: async ({
          locale: reqLocale,
          namespace,
        }: {
          locale: string;
          namespace: string;
        }) => {
          const safeLocale: Locale = reqLocale === 'en' ? 'en' : 'vi';
          return createTranslator({
            locale: safeLocale,
            messages: RAW_MESSAGES[safeLocale],
            namespace: namespace as never,
          });
        },
      };
    }
    if (
      req === '../../components/page-shell' ||
      req.endsWith('/components/page-shell')
    ) {
      return {
        __esModule: true,
        default: ({ children }: { children: React.ReactNode }) =>
          React.createElement('main', null, children),
      };
    }
    if (req === '@/server/rate') {
      return {
        getCachedMerchantProfileById: async () => merchant,
        getCachedPopulatedCategorySlugs: async () => ['smartphones'],
        getCrossPlatformDealRadar: async () => ({
          totalOffersAnalyzed: 10,
          genuineDeals: [],
          fakeSaleTraps: [],
          spreads: [],
        }),
      };
    }
    if (req === '@/server/rate/item-directory') {
      return { getItemSlugsFor: async () => ({}) };
    }
    if (req === '@/server/rate/business-claim') {
      return { getMerchantBusinessClaimStatus: async () => null };
    }
    return origLoad.call(this, req, parent, isMain);
  };

  try {
    const pageMod = await import('../../../app/[locale]/merchants/[id]/page');
    const tree = await pageMod.default({
      params: Promise.resolve({ locale, id: merchant.id }),
    });
    return renderToStaticMarkup(
      React.createElement(
        AppRouterContext.Provider,
        { value: mockRouter },
        React.createElement(
          IntlProvider,
          {
            locale,
            messages: pickClientMessages(RAW_MESSAGES[locale], 'shared'),
            timeZone: 'Asia/Ho_Chi_Minh',
          },
          tree
        )
      )
    );
  } finally {
    moduleInternals._load = origLoad;
  }
}

describe('/merchants and /merchants/[id] WCAG 2.2 AA and SEO 2026 hardening (DOS/Rate#4789)', () => {
  it('emits SpeakableSpecification on /merchants CollectionPage JSON-LD and renders visible hero breadcrumb matching BreadcrumbList', async () => {
    for (const locale of ['vi', 'en'] as const) {
      const mMsgs = RAW_MESSAGES[locale].merchants as Record<string, string>;
      for (const merchants of [
        [makeMerchantSummary(0), makeMerchantSummary(1)],
        [],
      ] as const) {
        const html = await renderMerchantsDirectoryPage(locale, merchants);

        // 1. CollectionPage JSON-LD includes SpeakableSpecification matching hero h1 and subtitle <p>
        const jsonLdMatch = html.match(
          /<script[^>]*type="application\/ld\+json"[^>]*>([\s\S]*?)<\/script>/
        );
        assert.ok(jsonLdMatch, `${locale}: expected JSON-LD script`);
        const parsed = JSON.parse(jsonLdMatch[1]!) as {
          '@graph': Array<Record<string, unknown>>;
        };
        const breadcrumbNode = parsed['@graph'].find(
          (n) => n['@type'] === 'BreadcrumbList'
        );
        const collectionNode = parsed['@graph'].find(
          (n) => n['@type'] === 'CollectionPage'
        );
        assert.ok(breadcrumbNode, `${locale}: expected BreadcrumbList node`);
        assert.ok(collectionNode, `${locale}: expected CollectionPage node`);
        assert.deepEqual(collectionNode.speakable, {
          '@type': 'SpeakableSpecification',
          cssSelector: ['h1', '.hero-banner p'],
        });

        // 2. Visible breadcrumb renders strictly once inside .hero-banner before <h1>
        const navMatches = [
          ...html.matchAll(
            /<nav\b[^>]*data-testid="breadcrumb"[^>]*>[\s\S]*?<\/nav>/g
          ),
        ];
        assert.equal(
          navMatches.length,
          1,
          `${locale}: /merchants must render exactly one visible breadcrumb nav`
        );
        const heroIdx = html.indexOf('class="hero-banner ');
        const navIdx = html.indexOf('data-testid="breadcrumb"');
        const h1Idx = html.indexOf('<h1 ');
        const sectionIdx = html.indexOf('<section class="bg-canvas');
        assert.ok(
          heroIdx > -1 &&
            navIdx > heroIdx &&
            navIdx < h1Idx &&
            h1Idx < sectionIdx,
          `${locale}: visible breadcrumb must sit inside .hero-banner before <h1>`
        );

        const navHtml = navMatches[0]![0];
        assert.ok(
          navHtml.includes(`aria-label="${mMsgs.breadcrumbAriaLabel}"`),
          `${locale}: breadcrumb nav must carry localized aria-label`
        );
        const homeLinkMatch = navHtml.match(/<a\b[^>]*href="\/"[^>]*>/);
        assert.ok(homeLinkMatch, `${locale}: breadcrumb must link to /`);
        const homeClasses = classTokens(homeLinkMatch[0]);
        assert.equal(homeClasses.has('inline-flex'), true);
        assert.equal(homeClasses.has('min-h-[44px]'), true);
        assert.equal(homeClasses.has('items-center'), true);
        assert.equal(homeClasses.has('sm:min-h-[24px]'), true);
        assert.equal(homeClasses.has('lg:min-h-0'), true);
        assert.equal(homeClasses.has('sm:min-h-0'), false);
        assert.ok(navHtml.includes(mMsgs.breadcrumbHome!));
        assert.ok(navHtml.includes('aria-current="page"'));
        assert.ok(
          navHtml.includes(mMsgs.breadcrumbMerchants!.replace(/&/g, '&amp;'))
        );

        // 3. BreadcrumbList JSON-LD item names match visible breadcrumb labels
        const listItems = breadcrumbNode.itemListElement as Array<{
          name: string;
        }>;
        assert.deepEqual(
          listItems.map((i) => i.name),
          [mMsgs.breadcrumbHome, mMsgs.breadcrumbMerchants]
        );

        // 4. SSR facade result-count summary carries polite live region matching client explorer
        assert.match(
          html,
          /<span\b[^>]*role="status"[^>]*aria-live="polite"[^>]*aria-atomic="true"[^>]*>[\s\S]*?<strong[^>]*>\d+<\/strong>/,
          `${locale}: SSR facade result-count summary must expose role="status" aria-live="polite"`
        );
      }
    }
  });

  it('adds role="status" aria-live="polite" to MerchantDirectoryExplorer dynamic result-count summary', () => {
    const items: MerchantDirectoryExplorerItem[] = [
      makeMerchantSummary(0),
      makeMerchantSummary(1),
    ];

    for (const locale of ['vi', 'en'] as const) {
      const mMsgs = RAW_MESSAGES[locale].merchants as Record<string, string>;
      const html = renderToStaticMarkup(
        React.createElement(
          AppRouterContext.Provider,
          { value: mockRouter },
          React.createElement(
            IntlProvider,
            {
              locale,
              messages: pickClientMessages(RAW_MESSAGES[locale], 'merchants'),
              timeZone: 'Asia/Ho_Chi_Minh',
            },
            React.createElement(MerchantDirectoryExplorer, {
              initialPage: { items, matched: 25, offset: 0 },
              summary: {
                total: 25,
                official: 10,
                safe: 20,
                avgTrust: 88,
                platformCounts: { shopee: 25 },
              },
            })
          )
        )
      );

      const statusMatch = html.match(
        /<span\b([^>]*role="status"[^>]*)>([\s\S]*?)<\/span>/
      );
      assert.ok(
        statusMatch,
        `${locale}: MerchantDirectoryExplorer must render role="status" on result-count summary`
      );
      const attrs = statusMatch[1]!;
      const body = statusMatch[2]!;
      assert.match(attrs, /\baria-live="polite"/);
      assert.match(attrs, /\baria-atomic="true"/);
      assert.ok(body.includes(mMsgs.showingCount!));
      assert.ok(body.includes(mMsgs.ofCount!));
      assert.ok(body.includes(mMsgs.merchantsUnit!));
    }
  });

  it('adds sr-only <caption> to /merchants/[id] listings table and raises mobile breadcrumb touch targets to 44px', async () => {
    for (const locale of ['vi', 'en'] as const) {
      const mMsgs = RAW_MESSAGES[locale].merchants as Record<string, string>;
      const expectedCaption = mMsgs.listingsSectionTitle!.replace(
        '{count}',
        '2'
      );
      const html = await renderMerchantDetailPage(locale);

      // 1. Listings table contains <caption class="sr-only"> with interpolated localized title
      const tableMatch = html.match(
        /<table\b[^>]*class="tbl"[^>]*>([\s\S]*?)<\/table>/
      );
      assert.ok(
        tableMatch,
        `${locale}: /merchants/[id] must render <table class="tbl">`
      );
      const captionMatch = tableMatch[1]!.match(
        /<caption\b([^>]*)>([\s\S]*?)<\/caption>/
      );
      assert.ok(
        captionMatch,
        `${locale}: listings table must include <caption>`
      );
      assert.equal(classTokens(captionMatch[1]!).has('sr-only'), true);
      assert.equal(captionMatch[2]!.trim(), expectedCaption);
      assert.equal(
        captionMatch[2]!.includes('{count}'),
        false,
        `${locale}: caption must interpolate {count}`
      );

      // 2. Both breadcrumb links carry inline-flex min-h-[44px] items-center sm:min-h-[24px] lg:min-h-0
      const navMatch = html.match(
        /<nav\b[^>]*data-testid="breadcrumb"[^>]*>([\s\S]*?)<\/nav>/
      );
      assert.ok(
        navMatch,
        `${locale}: /merchants/[id] must render breadcrumb nav`
      );
      const links = [...navMatch[1]!.matchAll(/<a\b[^>]*>/g)];
      assert.equal(
        links.length,
        2,
        `${locale}: /merchants/[id] breadcrumb must render 2 links (Home and Merchants)`
      );
      for (const [linkTag] of links) {
        const tokens = classTokens(linkTag);
        assert.equal(tokens.has('inline-flex'), true);
        assert.equal(tokens.has('min-h-[44px]'), true);
        assert.equal(tokens.has('items-center'), true);
        assert.equal(tokens.has('sm:min-h-[24px]'), true);
        assert.equal(tokens.has('lg:min-h-0'), true);
        assert.equal(tokens.has('sm:min-h-0'), false);
      }
    }
  });

  it('raises MerchantListingsOverflow retry button and overflow link touch targets to 44px on mobile while preserving sm: desktop sizing', () => {
    const retryHtml = renderToStaticMarkup(
      React.createElement(MerchantListingsOverflowErrorBanner, {
        loadError: 'Could not load this page of listings.',
        retry: 'Try again',
        onRetry: () => {},
      })
    );
    const retryBtnMatch = retryHtml.match(
      /<button\b[^>]*data-testid="merchant-listings-overflow-retry"[^>]*>/
    );
    assert.ok(retryBtnMatch, 'expected overflow retry button');
    const retryClasses = classTokens(retryBtnMatch[0]);
    assert.equal(retryClasses.has('min-h-[44px]'), true);
    assert.equal(retryClasses.has('sm:min-h-[28px]'), true);

    const overflowSrc = readFileSync(
      join(webSrcDir, 'components/merchants/MerchantListingsOverflow.tsx'),
      'utf8'
    );
    assert.match(
      overflowSrc,
      /min-h-\[44px\][^"]*\bsm:min-h-\[28px\]/,
      'retry button must enforce min-h-[44px] sm:min-h-[28px]'
    );
    assert.match(
      overflowSrc,
      /min-h-\[44px\][^"]*\bsm:min-h-\[24px\]/,
      'overflow product link must enforce min-h-[44px] sm:min-h-[24px]'
    );
  });

  it('keeps strict ASCII hyphens (zero em/en dashes) across all scoped files', () => {
    const scopedFiles = [
      join(webSrcDir, 'app/[locale]/merchants/page.tsx'),
      join(webSrcDir, 'components/merchants/MerchantDirectoryExplorer.tsx'),
      join(webSrcDir, 'app/[locale]/merchants/[id]/page.tsx'),
      join(webSrcDir, 'components/merchants/MerchantListingsOverflow.tsx'),
      fileURLToPath(import.meta.url),
    ];
    for (const filePath of scopedFiles) {
      const content = readFileSync(filePath, 'utf8');
      assert.equal(
        /[\u2013\u2014]|&[mn]dash;/i.test(content),
        false,
        `${filePath} must not contain em-dashes, en-dashes, or HTML dash entities`
      );
    }
  });
});
