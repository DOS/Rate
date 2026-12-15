import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import Module from 'node:module';
import { dirname, join } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import type { Metadata } from 'next';
import { createTranslator } from 'next-intl';
import { SHARE_IMAGE, SITE_URL, buildOgTruthCardImage } from '@/lib/seo';
import csMessages from '../../../../locales/cs.json';
import enMessages from '../../../../locales/en.json';
import viMessages from '../../../../locales/vi.json';

const testDir = dirname(fileURLToPath(import.meta.url));
const localeDir = join(testDir, '..');

const LOCALES = ['vi', 'en', 'cs'] as const;
type Locale = (typeof LOCALES)[number];

const OG_LOCALE_BY_LANG: Readonly<Record<Locale, string>> = {
  vi: 'vi_VN',
  en: 'en_US',
  cs: 'cs_CZ',
};

const MESSAGES_BY_LOCALE: Record<Locale, Record<string, unknown>> = {
  vi: viMessages as unknown as Record<string, unknown>,
  en: enMessages as unknown as Record<string, unknown>,
  cs: csMessages as unknown as Record<string, unknown>,
};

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
  assert.equal(og.siteName, 'Rate.vn', `${label}: og.siteName must be Rate.vn`);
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

  it('validates vi/en/cs canonical hygiene, OG + Twitter parity, unknown locale fallback, and query-param noindex across all 4 hubs', async () => {
    const requestedLocales: string[] = [];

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
            const safeLocale: Locale =
              locale === 'en' || locale === 'cs' ? locale : 'vi';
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
        req.endsWith('/components/page-shell') ||
        req === '@/components/providers/ClientMessages' ||
        req === '@/components/compare/CompareTrayBar' ||
        req === '@/components/deals/DealFinderWorkspace' ||
        req === '@/components/deals/LiveCouponsSection' ||
        req === '@/components/leaderboard/LeaderboardHubShell' ||
        req === '@/components/leaderboard/LazyLeaderboardHubShell' ||
        req === '@/components/leaderboard/LeaderboardHubSsrFacade' ||
        req === '@/components/inspect/DeepInspectWorkspace' ||
        req === '@/components/inspect/LazyDeepInspectWorkspace' ||
        req === '@/components/inspect/DeepInspectSsrFacade' ||
        req === '@/components/developers/LazyApiPlaygroundClient' ||
        req === '@/components/seo/StaticPageJsonLd' ||
        req === '@/components/seo/JsonLd'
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
          getCrossPlatformDealRadar: async () => null,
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
      assert.equal(leaderboardMod.revalidate, 60);
      assert.equal(inspectMod.dynamic, 'force-dynamic');
      assert.equal(developersMod.revalidate, 300);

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
          devMsgs.seoTitle!.includes('Rate.vn API') &&
          devMsgs.seoTitle!.includes('Rate.vn MCP Server')
            ? devMsgs.seoTitle!
            : `Rate.vn API & Rate.vn MCP Server - ${devMsgs.seoTitle!}`;
        const expectedDevDesc =
          devMsgs.seoDesc!.includes('Rate.vn API') &&
          devMsgs.seoDesc!.includes('Rate.vn MCP Server')
            ? devMsgs.seoDesc!
            : `${devMsgs.seoDesc!} Rate.vn API & Rate.vn MCP Server (/api/mcp, /.well-known/mcp.json, /api/v1/rate/openapi.json).`;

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
          String(devOg.title).includes('Rate.vn API') &&
            String(devOg.title).includes('Rate.vn MCP Server'),
          `/developers (${locale}): openGraph.title must include Rate.vn API and Rate.vn MCP Server`
        );
        assert.ok(
          String(devTw.title).includes('Rate.vn API') &&
            String(devTw.title).includes('Rate.vn MCP Server'),
          `/developers (${locale}): twitter.title must include Rate.vn API and Rate.vn MCP Server`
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
    } finally {
      mod._load = origLoad;
    }
  });
});
