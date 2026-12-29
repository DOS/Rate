import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import Module from 'node:module';
import { dirname, join } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import type { Metadata } from 'next';
import { createTranslator } from 'next-intl';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { SHARE_IMAGE, SITE_URL, buildOgTruthCardImage } from '@/lib/seo';
import enMessages from '../../../../locales/en.json';
import viMessages from '../../../../locales/vi.json';

const testDir = dirname(fileURLToPath(import.meta.url));
const localeDir = join(testDir, '..');

const LOCALES = ['vi', 'en'] as const;
type Locale = (typeof LOCALES)[number];

const OG_LOCALE_BY_LANG: Readonly<Record<Locale, string>> = {
  vi: 'vi_VN',
  en: 'en_US',
};

const MESSAGES_BY_LOCALE: Record<Locale, Record<string, unknown>> = {
  vi: viMessages as unknown as Record<string, unknown>,
  en: enMessages as unknown as Record<string, unknown>,
};

function extractJsonLdScripts(html: string): Array<Record<string, unknown>> {
  const matches = [
    ...html.matchAll(
      /<script[^>]+type="application\/ld\+json"[^>]*>([\s\S]*?)<\/script>/gi
    ),
  ];
  return matches.map((m) => JSON.parse(m[1]!) as Record<string, unknown>);
}

function assertNoNestedContext(value: unknown, label: string): void {
  if (!value || typeof value !== 'object') return;
  if (Array.isArray(value)) {
    for (const item of value) {
      assertNoNestedContext(item, label);
    }
    return;
  }
  const rec = value as Record<string, unknown>;
  assert.equal(
    '@context' in rec,
    false,
    `${label}: nested @context is forbidden inside @graph nodes`
  );
  for (const child of Object.values(rec)) {
    assertNoNestedContext(child, label);
  }
}

function assertCleanGraph(
  doc: Record<string, unknown>,
  label: string
): Array<Record<string, unknown>> {
  assert.equal(
    doc['@context'],
    'https://schema.org',
    `${label}: root @context must be https://schema.org`
  );
  assert.ok(
    Array.isArray(doc['@graph']),
    `${label}: root JSON-LD must use @graph array`
  );
  const graph = doc['@graph'] as Array<Record<string, unknown>>;
  for (const node of graph) {
    assertNoNestedContext(node, label);
  }
  const serialized = JSON.stringify(doc);
  assert.equal(
    /[\u2013\u2014]|&[mn]dash;/i.test(serialized),
    false,
    `${label}: JSON-LD must contain zero em-dashes or en-dashes`
  );
  assert.equal(
    /\d\/10\b/.test(serialized),
    false,
    `${label}: JSON-LD must contain zero /10 ratings`
  );
  return graph;
}

function assertCookieOnlyCanonicalNoDuplicateHreflang(
  meta: Metadata,
  path: string,
  label: string
): void {
  const expectedCanonical = `${SITE_URL}${path}`;
  assert.equal(
    meta.alternates?.canonical,
    expectedCanonical,
    `${label}: canonical must be ${expectedCanonical}`
  );
  assert.equal(
    /https:\/\/rate\.vn\/(?:vi|en|cs)\//i.test(
      String(meta.alternates?.canonical ?? '')
    ),
    false,
    `${label}: canonical must never emit locale-prefixed URLs`
  );
  // DOS/Rate#765: cookie-negotiated locales share one URL, so pages must not
  // emit duplicate hreflang alternates pointing at the same address.
  assert.equal(
    meta.alternates?.languages,
    undefined,
    `${label}: alternates.languages must be omitted (no duplicate same-URL hreflang links)`
  );
}

function assertOgAndTwitterParity(
  meta: Metadata,
  expected: {
    readonly locale: Locale;
    readonly canonical: string;
    readonly title: string;
    readonly description: string;
    readonly images: readonly unknown[];
  },
  label: string
): void {
  assert.equal(meta.title, expected.title, `${label}: meta.title mismatch`);
  assert.equal(
    meta.description,
    expected.description,
    `${label}: meta.description mismatch`
  );

  const og = meta.openGraph as Record<string, unknown> | undefined;
  const tw = meta.twitter as Record<string, unknown> | undefined;
  assert.ok(og, `${label}: openGraph must be defined`);
  assert.ok(tw, `${label}: twitter must be defined`);

  assert.equal(og.type, 'website', `${label}: og.type must be website`);
  assert.equal(og.siteName, 'Rate', `${label}: og.siteName must be Rate`);
  assert.equal(
    og.locale,
    OG_LOCALE_BY_LANG[expected.locale],
    `${label}: og.locale mismatch`
  );
  assert.equal(og.url, expected.canonical, `${label}: og.url mismatch`);
  assert.equal(og.title, expected.title, `${label}: og.title mismatch`);
  assert.equal(
    og.description,
    expected.description,
    `${label}: og.description mismatch`
  );
  assert.deepEqual(og.images, expected.images, `${label}: og.images mismatch`);

  assert.equal(
    tw.card,
    'summary_large_image',
    `${label}: twitter.card must be summary_large_image`
  );
  assert.equal(tw.site, '@rate_vn', `${label}: twitter.site must be @rate_vn`);
  assert.equal(
    tw.title,
    og.title,
    `${label}: twitter.title must match openGraph.title`
  );
  assert.equal(
    tw.description,
    og.description,
    `${label}: twitter.description must match openGraph.description`
  );
  assert.deepEqual(
    tw.images,
    og.images,
    `${label}: twitter.images must match openGraph.images`
  );

  const serialized = JSON.stringify(meta);
  assert.equal(
    /[\u2013\u2014]|&[mn]dash;/i.test(serialized),
    false,
    `${label}: metadata must contain zero em-dashes or en-dashes`
  );
  assert.equal(
    /\d\/10\b/.test(serialized),
    false,
    `${label}: metadata must contain zero /10 ratings`
  );
  assert.equal(
    /https:\/\/rate\.vn\/(?:vi|en|cs)\//i.test(serialized),
    false,
    `${label}: metadata must never emit locale-prefixed URLs`
  );
}

describe('Public hubs OpenGraph and Twitter card parity (DOS/Rate#3983)', () => {
  it('enforces cookie-only canonicals without duplicate hreflang, Twitter wiring, zero dashes, and zero /10 across all 4 hubs', () => {
    const hubFiles = [
      'deals/page.tsx',
      'leaderboard/page.tsx',
      'inspect/page.tsx',
      'developers/page.tsx',
    ] as const;

    for (const rel of hubFiles) {
      const src = readFileSync(join(localeDir, rel), 'utf8');
      assert.equal(
        src.includes('buildHreflangAlternates('),
        false,
        `${rel} must not emit duplicate same-URL hreflang links (DOS/Rate#765)`
      );
      assert.ok(
        src.includes('defaultTwitterCard('),
        `${rel} must call defaultTwitterCard(`
      );
      assert.equal(
        /[\u2013\u2014]|&[mn]dash;/i.test(src),
        false,
        `${rel} must contain zero em-dashes or en-dashes`
      );
      assert.equal(
        /\d\/10\b/.test(src),
        false,
        `${rel} must contain zero /10 rating strings`
      );
      assert.equal(
        /(?:SITE_URL|rate\.vn)\}?\/(?:vi|en|cs|\$\{[^}]*locale[^}]*\})\//i.test(
          src
        ),
        false,
        `${rel} must not emit locale-prefixed canonical URLs`
      );
    }

    const dealsSrc = readFileSync(join(localeDir, 'deals/page.tsx'), 'utf8');
    assert.ok(
      dealsSrc.includes('buildOgTruthCardImage('),
      'deals/page.tsx must keep buildOgTruthCardImage('
    );
    assert.ok(
      dealsSrc.includes('catalogRobotsMetadata('),
      'deals/page.tsx must preserve catalogRobotsMetadata('
    );

    const devSrc = readFileSync(join(localeDir, 'developers/page.tsx'), 'utf8');
    assert.ok(
      devSrc.includes('normalizeRateLocale('),
      'developers/page.tsx must normalize locale via normalizeRateLocale('
    );
  });

  it('validates vi/en/cs canonical hygiene, OG + Twitter parity, unknown locale fallback, query-param noindex, and unified /deals & /developers @graph JSON-LD', async () => {
    const requestedLocales: string[] = [];
    let mockDealRadar: {
      genuineDeals: Array<Record<string, unknown>>;
      fakeSaleTraps: Array<Record<string, unknown>>;
      priceSpreadLeaders: Array<Record<string, unknown>>;
    } | null = null;

    const mod = Module as unknown as {
      _load: (req: string, parent: unknown, isMain: boolean) => unknown;
    };
    const origLoad = mod._load;

    mod._load = function patchedLoad(
      req: string,
      parent: unknown,
      isMain: boolean
    ) {
      if (req.endsWith('.css') || req.endsWith('.scss')) return {};
      if (req === 'next-intl/server') {
        return {
          setRequestLocale: () => {},
          getTranslations: async ({
            locale,
            namespace,
          }: {
            locale: string;
            namespace: string;
          }) => {
            requestedLocales.push(`${namespace}:${locale}`);
            const safeLocale: Locale = locale === 'en' ? 'en' : 'vi';
            return createTranslator({
              locale: safeLocale,
              messages: MESSAGES_BY_LOCALE[safeLocale],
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
      if (
        req === '@/components/compare/CompareTrayBar' ||
        req === '@/components/deals/DealFinderWorkspace' ||
        req === '@/components/deals/DealFinderSsrFacade' ||
        req === '@/components/deals/LazyDealFinderWorkspace' ||
        req === '@/components/deals/LiveCouponsSection' ||
        req === '@/components/deals/LiveCouponsSsrFacade' ||
        req === '@/components/deals/LazyLiveCouponsSection' ||
        req === '@/components/leaderboard/LeaderboardHubShell' ||
        req === '@/components/leaderboard/LazyLeaderboardHubShell' ||
        req === '@/components/leaderboard/LeaderboardHubSsrFacade' ||
        req === '@/components/inspect/DeepInspectWorkspace' ||
        req === '@/components/inspect/LazyDeepInspectWorkspace' ||
        req === '@/components/inspect/DeepInspectSsrFacade' ||
        req === '@/components/developers/LazyApiPlaygroundClient' ||
        req === '@/components/seo/StaticPageJsonLd'
      ) {
        return {
          __esModule: true,
          default: () => null,
        };
      }
      if (
        req === '@/components/elementary/IntentLink' ||
        req === '@/components/elementary/IconSprite' ||
        req === '@/components/elementary/RouteUiIcon' ||
        req === '@/components/ui/badge' ||
        req === '@/components/ui/button' ||
        req === '@/components/ui/card' ||
        req === '@/components/ui/table'
      ) {
        return {
          IntentLink: () => null,
          SpriteIcon: () => null,
          RouteUiIcon: () => null,
          Badge: () => null,
          Button: () => null,
          Card: () => null,
          Table: () => null,
          TableBody: () => null,
          TableCell: () => null,
          TableContainer: () => null,
          TableHead: () => null,
          TableHeader: () => null,
          TableRow: () => null,
        };
      }
      if (req === '@/server/rate/accesstrade-coupons') {
        return {
          getCachedLiveCoupons: async () => [],
        };
      }
      if (req === '@/server/rate/leaderboard-rows') {
        return {
          buildLeaderboardHubPreviews: () => [],
          getLeaderboardCategoryProducts: async () => [],
          getLeaderboardCategoryViewCounts: async () => ({}),
          getLeaderboardFilteredCounts: async () => ({}),
        };
      }
      if (req === '@/server/rate') {
        return {
          getCachedMasterProducts: async () => [],
          getCachedPopulatedCategorySlugs: async () => [],
          getCrossPlatformDealRadar: async () => mockDealRadar,
          getMasterProductCategorySlug: () => 'smartphones',
          getMasterProductHref: () => '/smartphones/sample',
          groupCatalogRowsByItem: async (rows: unknown[]) => rows,
          getCachedInspectProductOrShopUrl: async () => null,
          getCachedRatePlatformStats: async () => ({
            masterProductsCount: 0,
            priceObservationsCount: 0,
            totalReviewsCount: 0,
            merchantsCount: 0,
            categoriesWithCounts: [],
          }),
        };
      }
      return origLoad.call(this, req, parent, isMain);
    };

    try {
      const [dealsMod, leaderboardMod, inspectMod, developersMod] =
        await Promise.all([
          import('../deals/page'),
          import('../leaderboard/page'),
          import('../inspect/page'),
          import('../developers/page'),
        ]);

      assert.equal(dealsMod.dynamic, 'force-dynamic');
      assert.equal(leaderboardMod.revalidate, 600);
      assert.equal(inspectMod.dynamic, 'force-dynamic');
      assert.equal(developersMod.revalidate, 3600);

      for (const locale of LOCALES) {
        // 1. /deals
        const dealsMsgs = MESSAGES_BY_LOCALE[locale].deals as Record<
          string,
          string
        >;
        const dealsMeta = await dealsMod.generateMetadata({
          params: Promise.resolve({ locale }),
          searchParams: Promise.resolve({}),
        });
        const expectedDealsImage = buildOgTruthCardImage({
          type: 'deals',
          locale,
          alt: dealsMsgs.metaTitle!,
        });
        assertCookieOnlyCanonicalNoDuplicateHreflang(
          dealsMeta,
          '/deals',
          `/deals (${locale})`
        );
        assertOgAndTwitterParity(
          dealsMeta,
          {
            locale,
            canonical: `${SITE_URL}/deals`,
            title: dealsMsgs.metaTitle!,
            description: dealsMsgs.metaDescription!,
            images: [expectedDealsImage],
          },
          `/deals (${locale})`
        );
        assert.equal(
          dealsMeta.robots,
          undefined,
          `/deals (${locale}): clean URL should omit noindex robots`
        );

        // 2. /leaderboard
        const lbMsgs = MESSAGES_BY_LOCALE[locale].leaderboard as Record<
          string,
          string
        >;
        const lbMeta = await leaderboardMod.generateMetadata({
          params: Promise.resolve({ locale }),
        });
        assertCookieOnlyCanonicalNoDuplicateHreflang(
          lbMeta,
          '/leaderboard',
          `/leaderboard (${locale})`
        );
        assertOgAndTwitterParity(
          lbMeta,
          {
            locale,
            canonical: `${SITE_URL}/leaderboard`,
            title: lbMsgs.metaTitle!,
            description: lbMsgs.metaDescription!,
            images: [SHARE_IMAGE],
          },
          `/leaderboard (${locale})`
        );

        // 3. /inspect
        const inspectMsgs = MESSAGES_BY_LOCALE[locale].inspect as Record<
          string,
          string
        >;
        const inspectMeta = await inspectMod.generateMetadata({
          params: Promise.resolve({ locale }),
          searchParams: Promise.resolve({}),
        });
        assertCookieOnlyCanonicalNoDuplicateHreflang(
          inspectMeta,
          '/inspect',
          `/inspect (${locale})`
        );
        assertOgAndTwitterParity(
          inspectMeta,
          {
            locale,
            canonical: `${SITE_URL}/inspect`,
            title: inspectMsgs.metaTitle!,
            description: inspectMsgs.metaDescription!,
            images: [SHARE_IMAGE],
          },
          `/inspect (${locale})`
        );
        assert.equal(
          inspectMeta.robots,
          undefined,
          `/inspect (${locale}): clean URL should omit noindex robots`
        );

        // 4. /developers
        const devMsgs = MESSAGES_BY_LOCALE[locale].developers as Record<
          string,
          string
        >;
        const expectedDevTitle =
          devMsgs.seoTitle!.includes('Rate API') &&
          devMsgs.seoTitle!.includes('Rate MCP Server')
            ? devMsgs.seoTitle!
            : `Rate API & Rate MCP Server - ${devMsgs.seoTitle!}`;
        const expectedDevDesc =
          devMsgs.seoDesc!.includes('Rate API') &&
          devMsgs.seoDesc!.includes('Rate MCP Server')
            ? devMsgs.seoDesc!
            : `${devMsgs.seoDesc!} Rate API & Rate MCP Server (/api/mcp, /.well-known/mcp.json, https://api.rate.vn/v1/openapi.json).`;

        const devMeta = await developersMod.generateMetadata({
          params: Promise.resolve({ locale }),
        });
        assertCookieOnlyCanonicalNoDuplicateHreflang(
          devMeta,
          '/developers',
          `/developers (${locale})`
        );
        assertOgAndTwitterParity(
          devMeta,
          {
            locale,
            canonical: `${SITE_URL}/developers`,
            title: expectedDevTitle,
            description: expectedDevDesc,
            images: [SHARE_IMAGE],
          },
          `/developers (${locale})`
        );
        const devOg = devMeta.openGraph as Record<string, unknown>;
        const devTw = devMeta.twitter as Record<string, unknown>;
        assert.ok(
          String(devOg.title).includes('Rate API') &&
            String(devOg.title).includes('Rate MCP Server'),
          `/developers (${locale}): openGraph.title must include Rate API and Rate MCP Server`
        );
        assert.ok(
          String(devTw.title).includes('Rate API') &&
            String(devTw.title).includes('Rate MCP Server'),
          `/developers (${locale}): twitter.title must include Rate API and Rate MCP Server`
        );
      }

      // /deals with optional searchParams omitted remains indexable
      const omittedSearchDealsMeta = await dealsMod.generateMetadata({
        params: Promise.resolve({ locale: 'vi' }),
      });
      assert.equal(
        omittedSearchDealsMeta.robots,
        undefined,
        '/deals with omitted searchParams must stay indexable'
      );
      assertCookieOnlyCanonicalNoDuplicateHreflang(
        omittedSearchDealsMeta,
        '/deals',
        '/deals (omitted searchParams)'
      );

      // Query-param noindex preservation on /deals
      for (const query of [
        { cat: 'smartphones' },
        { q: 'iphone' },
        { sort: 'discount' },
      ]) {
        const filteredDealsMeta = await dealsMod.generateMetadata({
          params: Promise.resolve({ locale: 'en' }),
          searchParams: Promise.resolve(query),
        });
        assert.deepEqual(
          filteredDealsMeta.robots,
          { index: false, follow: true },
          `/deals with ${JSON.stringify(query)} must preserve noindex, follow`
        );
        assertCookieOnlyCanonicalNoDuplicateHreflang(
          filteredDealsMeta,
          '/deals',
          `/deals filtered ${JSON.stringify(query)}`
        );
      }

      // Query-param noindex preservation on /inspect
      for (const query of [
        { q: 'https://shopee.vn/sample-item' },
        { url: 'https://tiki.vn/sample-item' },
      ]) {
        const queryInspectMeta = await inspectMod.generateMetadata({
          params: Promise.resolve({ locale: 'en' }),
          searchParams: Promise.resolve(query),
        });
        assert.deepEqual(
          queryInspectMeta.robots,
          { index: false, follow: true },
          `/inspect with ${JSON.stringify(query)} must preserve noindex, follow`
        );
        assertCookieOnlyCanonicalNoDuplicateHreflang(
          queryInspectMeta,
          '/inspect',
          `/inspect query ${JSON.stringify(query)}`
        );
      }

      // Unrelated or empty query params on /inspect stay indexable
      for (const query of [{ utm_source: 'nav' }, { q: '' }]) {
        const benignInspectMeta = await inspectMod.generateMetadata({
          params: Promise.resolve({ locale: 'en' }),
          searchParams: Promise.resolve(query),
        });
        assert.equal(
          benignInspectMeta.robots,
          undefined,
          `/inspect with ${JSON.stringify(query)} must stay indexable`
        );
      }

      // Unknown locale normalization to vi across all 4 hubs
      requestedLocales.length = 0;
      const [unknownDeals, unknownLb, unknownInspect, unknownDev] =
        await Promise.all([
          dealsMod.generateMetadata({
            params: Promise.resolve({ locale: 'fr' }),
            searchParams: Promise.resolve({}),
          }),
          leaderboardMod.generateMetadata({
            params: Promise.resolve({ locale: 'fr' }),
          }),
          inspectMod.generateMetadata({
            params: Promise.resolve({ locale: 'fr' }),
            searchParams: Promise.resolve({}),
          }),
          developersMod.generateMetadata({
            params: Promise.resolve({ locale: 'fr' }),
          }),
        ]);

      assert.deepEqual(
        requestedLocales.sort(),
        ['deals:vi', 'developers:vi', 'inspect:vi', 'leaderboard:vi'],
        'all 4 hubs must normalize unknown locale to vi before calling getTranslations'
      );
      for (const [path, meta] of [
        ['/deals', unknownDeals],
        ['/leaderboard', unknownLb],
        ['/inspect', unknownInspect],
        ['/developers', unknownDev],
      ] as const) {
        assertCookieOnlyCanonicalNoDuplicateHreflang(
          meta,
          path,
          `${path} (unknown locale)`
        );
        assert.equal(
          (meta.openGraph as Record<string, unknown> | undefined)?.locale,
          'vi_VN',
          `${path} (unknown locale): og.locale must normalize to vi_VN`
        );
      }

      // Unified @graph JSON-LD SSR checks for /deals (DOS/Rate#4073)
      const populatedRadar = {
        genuineDeals: [
          {
            id: 'deal-1',
            productName: 'Apple iPhone 16 Pro 256GB',
            productSlug: 'apple-iphone-16-pro-256gb',
            itemSlug: 'apple-iphone-16-pro',
            categorySlug: 'smartphones',
            productHref: '/smartphones/apple-iphone-16-pro',
            brand: 'Apple',
            platform: 'shopee',
            currentPrice: 24_990_000,
            medianPrice: 28_990_000,
            discountPct: 14,
          },
          {
            id: 'deal-2',
            productName: 'Samsung Galaxy S25 Ultra 256GB',
            productSlug: 'samsung-galaxy-s25-ultra-256gb',
            itemSlug: 'samsung-galaxy-s25-ultra',
            categorySlug: 'smartphones',
            productHref: '/smartphones/samsung-galaxy-s25-ultra',
            brand: 'Samsung',
            platform: 'tiki',
            currentPrice: 26_490_000,
            medianPrice: 30_990_000,
            discountPct: 15,
          },
        ],
        fakeSaleTraps: [],
        priceSpreadLeaders: [],
      };

      for (const locale of LOCALES) {
        const dealsMsgs = MESSAGES_BY_LOCALE[locale].deals as Record<
          string,
          string
        >;
        const navMsgs = (
          MESSAGES_BY_LOCALE[locale].rate as { nav: Record<string, string> }
        ).nav;

        // 1a. /deals populated: single script with linked BreadcrumbList + CollectionPage + ItemList + Dataset (DOS/Rate#4514)
        mockDealRadar = populatedRadar;
        const dealsPopulatedHtml = renderToStaticMarkup(
          await dealsMod.default({
            params: Promise.resolve({ locale }),
            searchParams: Promise.resolve({}),
          })
        );
        const dealsPopulatedScripts = extractJsonLdScripts(dealsPopulatedHtml);
        assert.equal(
          dealsPopulatedScripts.length,
          1,
          `/deals (${locale}) populated must render exactly 1 JSON-LD script`
        );
        const dealsPopulatedGraph = assertCleanGraph(
          dealsPopulatedScripts[0]!,
          `/deals (${locale}) populated`
        );
        assert.equal(dealsPopulatedGraph.length, 4);
        assert.deepEqual(dealsPopulatedGraph[0], {
          '@type': 'BreadcrumbList',
          '@id': `${SITE_URL}/deals#breadcrumb`,
          itemListElement: [
            {
              '@type': 'ListItem',
              position: 1,
              name: navMsgs.home,
              item: SITE_URL,
            },
            {
              '@type': 'ListItem',
              position: 2,
              name: dealsMsgs.pageTitle,
              item: `${SITE_URL}/deals`,
            },
          ],
        });
        const dealsCollection = dealsPopulatedGraph[1]!;
        assert.equal(dealsCollection['@type'], 'CollectionPage');
        assert.equal(dealsCollection['@id'], `${SITE_URL}/deals#webpage`);
        assert.equal(dealsCollection.url, `${SITE_URL}/deals`);
        assert.equal(dealsCollection.name, dealsMsgs.metaTitle);
        assert.equal(dealsCollection.description, dealsMsgs.metaDescription);
        assert.equal(dealsCollection.inLanguage, locale);
        assert.deepEqual(dealsCollection.isPartOf, {
          '@type': 'WebSite',
          '@id': `${SITE_URL}/#website`,
          name: 'Rate',
          url: SITE_URL,
        });
        assert.deepEqual(dealsCollection.publisher, {
          '@type': 'Organization',
          '@id': `${SITE_URL}/#organization`,
          name: 'Rate',
          url: SITE_URL,
        });
        assert.deepEqual(dealsCollection.breadcrumb, {
          '@id': `${SITE_URL}/deals#breadcrumb`,
        });
        assert.deepEqual(dealsCollection.speakable, {
          '@type': 'SpeakableSpecification',
          cssSelector: ['h1', '[data-testid="deals-hero-subtitle"]'],
        });
        assert.deepEqual(dealsCollection.mainEntity, {
          '@id': `${SITE_URL}/deals#itemlist`,
        });
        const dealsItemList = dealsPopulatedGraph[2]!;
        assert.equal(dealsItemList['@type'], 'ItemList');
        assert.equal(dealsItemList['@id'], `${SITE_URL}/deals#itemlist`);
        assert.equal(dealsItemList.numberOfItems, 2);
        const dealElements = dealsItemList.itemListElement as Array<
          Record<string, unknown>
        >;
        assert.equal(dealElements.length, 2);
        assert.equal(
          dealElements[0]?.url,
          `${SITE_URL}/smartphones/apple-iphone-16-pro`
        );
        assert.equal(
          dealElements[1]?.url,
          `${SITE_URL}/smartphones/samsung-galaxy-s25-ultra`
        );
        const dealsDataset = dealsPopulatedGraph[3]!;
        assert.equal(dealsDataset['@type'], 'Dataset');
        assert.equal(dealsDataset['@id'], `${SITE_URL}/deals#dataset`);
        assert.equal(dealsDataset.url, `${SITE_URL}/deals`);
        assert.equal(dealsDataset.isAccessibleForFree, true);
        assert.deepEqual(dealsDataset.creator, {
          '@type': 'Organization',
          '@id': `${SITE_URL}/#organization`,
          name: 'Rate',
          url: SITE_URL,
        });
        assert.deepEqual(dealsDataset.publisher, {
          '@type': 'Organization',
          '@id': `${SITE_URL}/#organization`,
          name: 'Rate',
          url: SITE_URL,
        });

        // 1b. /deals empty: omits ItemList and CollectionPage.mainEntity
        mockDealRadar = {
          genuineDeals: [],
          fakeSaleTraps: [],
          priceSpreadLeaders: [],
        };
        const dealsEmptyHtml = renderToStaticMarkup(
          await dealsMod.default({
            params: Promise.resolve({ locale }),
            searchParams: Promise.resolve({}),
          })
        );
        const dealsEmptyScripts = extractJsonLdScripts(dealsEmptyHtml);
        assert.equal(
          dealsEmptyScripts.length,
          1,
          `/deals (${locale}) empty must render exactly 1 JSON-LD script`
        );
        const dealsEmptyGraph = assertCleanGraph(
          dealsEmptyScripts[0]!,
          `/deals (${locale}) empty`
        );
        assert.equal(dealsEmptyGraph.length, 2);
        assert.equal(dealsEmptyGraph[0]!['@type'], 'BreadcrumbList');
        assert.equal(dealsEmptyGraph[1]!['@type'], 'CollectionPage');
        assert.equal(dealsEmptyGraph[1]!['@id'], `${SITE_URL}/deals#webpage`);
        assert.equal(
          'mainEntity' in dealsEmptyGraph[1]!,
          false,
          `/deals (${locale}) empty must omit CollectionPage.mainEntity`
        );
        assert.equal(
          dealsEmptyGraph.some((n) => n['@type'] === 'ItemList'),
          false,
          `/deals (${locale}) empty must never emit an empty ItemList`
        );
      }

      // 1c. /deals filtered noindex views omit hub JSON-LD even when deals exist
      mockDealRadar = populatedRadar;
      for (const query of [
        { cat: 'smartphones' },
        { q: 'iphone' },
        { sort: 'discount' },
        { page: '2' },
      ]) {
        const filteredDealsHtml = renderToStaticMarkup(
          await dealsMod.default({
            params: Promise.resolve({ locale: 'en' }),
            searchParams: Promise.resolve(query),
          })
        );
        assert.equal(
          extractJsonLdScripts(filteredDealsHtml).length,
          0,
          `/deals with filtered noindex query ${JSON.stringify(query)} must omit hub JSON-LD`
        );
      }

      // 1d. /deals with omitted searchParams or empty query stays indexable and emits unified JSON-LD
      for (const searchParams of [undefined, Promise.resolve({ q: '' })]) {
        const indexableDealsHtml = renderToStaticMarkup(
          await dealsMod.default({
            params: Promise.resolve({ locale: 'vi' }),
            ...(searchParams ? { searchParams } : {}),
          })
        );
        const scripts = extractJsonLdScripts(indexableDealsHtml);
        assert.equal(
          scripts.length,
          1,
          '/deals clean/empty query must still emit 1 unified JSON-LD script'
        );
        const graph = assertCleanGraph(scripts[0]!, '/deals clean query');
        assert.equal(graph.length, 4);
      }

      // 1e. /deals normalizes unknown locale ('fr' -> 'vi') and omits ItemList/mainEntity when deals have only unresolvable hrefs
      mockDealRadar = {
        genuineDeals: [
          {
            id: 'deal-unresolvable',
            productName: 'Unresolvable Deal',
            productSlug: '',
            itemSlug: '',
            categorySlug: 'smartphones',
            productHref: '/deals',
            brand: 'Test',
            platform: 'shopee',
            currentPrice: 1_000_000,
            medianPrice: 1_200_000,
            discountPct: 17,
          },
          {
            id: 'deal-blank-name',
            productName: '   ',
            productSlug: 'blank-name-item',
            itemSlug: 'blank-name-item',
            categorySlug: 'smartphones',
            productHref: '/smartphones/blank-name-item',
            brand: '',
            platform: 'tiki',
            currentPrice: 1_000_000,
            medianPrice: 1_200_000,
            discountPct: 17,
          },
        ],
        fakeSaleTraps: [],
        priceSpreadLeaders: [],
      };
      const dealsUnknownLocaleHtml = renderToStaticMarkup(
        await dealsMod.default({
          params: Promise.resolve({ locale: 'fr' }),
          searchParams: Promise.resolve({}),
        })
      );
      const dealsUnknownScripts = extractJsonLdScripts(dealsUnknownLocaleHtml);
      assert.equal(
        dealsUnknownScripts.length,
        1,
        '/deals (unknown locale + unresolvable deals) must render 1 JSON-LD script'
      );
      const dealsUnknownGraph = assertCleanGraph(
        dealsUnknownScripts[0]!,
        '/deals (unknown locale + unresolvable deals)'
      );
      assert.equal(dealsUnknownGraph.length, 2);
      assert.equal(dealsUnknownGraph[0]!['@type'], 'BreadcrumbList');
      assert.equal(dealsUnknownGraph[1]!['@type'], 'CollectionPage');
      assert.equal(dealsUnknownGraph[1]!.inLanguage, 'vi');
      assert.equal(
        'mainEntity' in dealsUnknownGraph[1]!,
        false,
        '/deals must omit mainEntity when all genuineDeals resolve to /deals'
      );
      assert.equal(
        dealsUnknownGraph.some((n) => n['@type'] === 'ItemList'),
        false,
        '/deals must omit ItemList when all genuineDeals resolve to /deals'
      );

      // Unified @graph JSON-LD SSR checks for /developers (DOS/Rate#4073)
      for (const [inputLocale, expectedLocale] of [
        ['vi', 'vi'],
        ['en', 'en'],
        ['cs', 'vi'],
        ['fr', 'vi'],
      ] as const) {
        const devMsgs = MESSAGES_BY_LOCALE[expectedLocale].developers as Record<
          string,
          string
        >;
        const navMsgs = (
          MESSAGES_BY_LOCALE[expectedLocale].rate as {
            nav: Record<string, string>;
          }
        ).nav;
        const devHtml = renderToStaticMarkup(
          await developersMod.default({
            params: Promise.resolve({ locale: inputLocale }),
          })
        );
        const devScripts = extractJsonLdScripts(devHtml);
        assert.equal(
          devScripts.length,
          1,
          `/developers (${inputLocale}) must render exactly 1 JSON-LD script`
        );
        const devGraph = assertCleanGraph(
          devScripts[0]!,
          `/developers (${inputLocale})`
        );
        assert.equal(devGraph.length, 3);
        assert.deepEqual(devGraph[0], {
          '@type': 'BreadcrumbList',
          '@id': `${SITE_URL}/developers#breadcrumb`,
          itemListElement: [
            {
              '@type': 'ListItem',
              position: 1,
              name: navMsgs.home,
              item: SITE_URL,
            },
            {
              '@type': 'ListItem',
              position: 2,
              name: navMsgs.developers,
              item: `${SITE_URL}/developers`,
            },
          ],
        });
        const devWebPage = devGraph[1]!;
        assert.equal(devWebPage['@type'], 'WebPage');
        assert.equal(devWebPage['@id'], `${SITE_URL}/developers#webpage`);
        assert.equal(devWebPage.url, `${SITE_URL}/developers`);
        assert.equal(devWebPage.inLanguage, expectedLocale);
        assert.deepEqual(devWebPage.isPartOf, {
          '@type': 'WebSite',
          '@id': `${SITE_URL}/#website`,
          name: 'Rate',
          url: SITE_URL,
        });
        assert.deepEqual(devWebPage.publisher, {
          '@type': 'Organization',
          '@id': `${SITE_URL}/#organization`,
          name: 'Rate',
          url: SITE_URL,
        });
        assert.deepEqual(devWebPage.breadcrumb, {
          '@id': `${SITE_URL}/developers#breadcrumb`,
        });
        assert.deepEqual(devWebPage.mainEntity, {
          '@id': `${SITE_URL}/developers#webapi`,
        });
        assert.ok(
          String(devWebPage.name).includes('Rate API') &&
            String(devWebPage.name).includes('Rate MCP Server'),
          `/developers (${inputLocale}): WebPage.name must include Rate API and Rate MCP Server`
        );
        assert.ok(
          String(devWebPage.description).includes(
            devMsgs.seoDesc!.slice(0, 20)
          ),
          `/developers (${inputLocale}): WebPage.description must preserve localized seoDesc`
        );
        const devWebApi = devGraph[2]!;
        assert.equal(devWebApi['@type'], 'WebAPI');
        assert.equal(devWebApi['@id'], `${SITE_URL}/developers#webapi`);
        assert.equal(devWebApi.url, 'https://api.rate.vn/v1/openapi.json');
        assert.equal(devWebApi.documentation, `${SITE_URL}/developers`);
        assert.equal(devWebApi.termsOfService, `${SITE_URL}/privacy-policy`);
        assert.equal(devWebApi.inLanguage, expectedLocale);
        assert.deepEqual(devWebApi.provider, {
          '@type': 'Organization',
          '@id': `${SITE_URL}/#organization`,
          name: 'Rate',
          url: SITE_URL,
        });
      }
    } finally {
      mod._load = origLoad;
    }
  });
});
