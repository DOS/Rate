import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import Module from 'node:module';
import { dirname, join } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import type { Metadata } from 'next';
import { createTranslator } from 'next-intl';
import {
  MAX_DESCRIPTION_LENGTH,
  MAX_TITLE_LENGTH,
  SHARE_IMAGE,
  SITE_URL,
} from '@/lib/seo';
import type { VersusPlan } from '@/lib/item-compare';
import csMessages from '../../../locales/cs.json';
import enMessages from '../../../locales/en.json';
import viMessages from '../../../locales/vi.json';

const testDir = dirname(fileURLToPath(import.meta.url));
const appDir = join(testDir, '..');
const localeDir = join(appDir, '[locale]');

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

const NORMALIZATION_CASES: ReadonlyArray<readonly [string, Locale]> = [
  ['fr', 'vi'],
  ['EN-US', 'en'],
  ['cs_CZ', 'cs'],
  ['__proto__', 'vi'],
  ['', 'vi'],
];

function assertCleanMetadataStrings(meta: Metadata, label: string): void {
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

function assertNoIndexNoFollow404(
  meta: Metadata,
  expectedTitle: string,
  label: string
): void {
  assert.equal(meta.title, expectedTitle, `${label}: title mismatch`);
  assert.deepEqual(
    meta.robots,
    { index: false, follow: false },
    `${label}: 404 metadata must set robots to noindex, nofollow`
  );
  assert.equal(
    meta.alternates,
    undefined,
    `${label}: 404 metadata must not emit alternates`
  );
  assert.equal(
    meta.openGraph,
    undefined,
    `${label}: 404 metadata must not emit openGraph`
  );
  assert.equal(
    meta.twitter,
    undefined,
    `${label}: 404 metadata must not emit twitter`
  );
  assertCleanMetadataStrings(meta, label);
}

function requireMessageString(
  section: unknown,
  key: string,
  label: string
): string {
  const value = (section as Record<string, unknown> | undefined)?.[key];
  assert.equal(
    typeof value,
    'string',
    `${label}: locale key "${key}" must be a string`
  );
  return value as string;
}

function assertWatchlistMetadataParity(
  meta: Metadata,
  expectedLocale: Locale,
  label: string
): void {
  const watchlistMsgs = MESSAGES_BY_LOCALE[expectedLocale].watchlist;
  const expectedTitle = requireMessageString(watchlistMsgs, 'metaTitle', label);
  const expectedDescription = requireMessageString(
    watchlistMsgs,
    'metaDescription',
    label
  );
  const expectedCanonical = `${SITE_URL}/watchlist`;

  assert.equal(meta.title, expectedTitle, `${label}: title mismatch`);
  assert.equal(
    meta.description,
    expectedDescription,
    `${label}: description mismatch`
  );
  assert.ok(
    expectedTitle.length > 0 && expectedTitle.length <= MAX_TITLE_LENGTH,
    `${label}: title length must be in 1..${MAX_TITLE_LENGTH}`
  );
  assert.ok(
    expectedDescription.length > 0 &&
      expectedDescription.length <= MAX_DESCRIPTION_LENGTH,
    `${label}: description length must be in 1..${MAX_DESCRIPTION_LENGTH}`
  );

  // Clean cookie-only canonical (DOS/Rate#765)
  assert.equal(
    meta.alternates?.canonical,
    expectedCanonical,
    `${label}: canonical mismatch`
  );
  assert.equal(
    meta.alternates?.languages,
    undefined,
    `${label}: alternates.languages must be omitted`
  );

  // Watchlist stays noindex, follow (DOS/Rate#2255)
  assert.deepEqual(
    meta.robots,
    { index: false, follow: true },
    `${label}: robots must remain noindex, follow`
  );

  const og = meta.openGraph as Record<string, unknown> | undefined;
  const tw = meta.twitter as Record<string, unknown> | undefined;
  assert.ok(og, `${label}: openGraph must be defined`);
  assert.ok(tw, `${label}: twitter must be defined`);

  assert.equal(og.type, 'website', `${label}: og.type must be website`);
  assert.equal(og.siteName, 'Rate.vn', `${label}: og.siteName must be Rate.vn`);
  assert.equal(
    og.locale,
    OG_LOCALE_BY_LANG[expectedLocale],
    `${label}: og.locale mismatch`
  );
  assert.equal(og.url, expectedCanonical, `${label}: og.url mismatch`);
  assert.equal(og.title, expectedTitle, `${label}: og.title mismatch`);
  assert.equal(
    og.description,
    expectedDescription,
    `${label}: og.description mismatch`
  );
  assert.deepEqual(og.images, [SHARE_IMAGE], `${label}: og.images mismatch`);

  assert.equal(
    tw.card,
    'summary_large_image',
    `${label}: twitter.card must be summary_large_image`
  );
  assert.equal(tw.site, '@rate_vn', `${label}: twitter.site must be @rate_vn`);
  assert.equal(tw.title, expectedTitle, `${label}: twitter.title mismatch`);
  assert.equal(
    tw.description,
    expectedDescription,
    `${label}: twitter.description mismatch`
  );
  assert.deepEqual(
    tw.images,
    og.images,
    `${label}: twitter.images must match openGraph.images`
  );

  assertCleanMetadataStrings(meta, label);
}

describe('PDV 404 noindex, /compare/[versus] 404 & redirect canonical, and /watchlist OG parity (DOS/Rate#4039)', () => {
  it('enforces source contracts on PDV, /compare/[versus], and /watchlist', () => {
    const pdvSrc = readFileSync(
      join(localeDir, 'smartphones', '[slug]', 'page.tsx'),
      'utf8'
    );
    assert.match(
      pdvSrc,
      /if\s*\(!product\)\s*\{\s*return\s*\{\s*title:\s*t\('notFoundTitle'\),\s*robots:\s*\{\s*index:\s*false,\s*follow:\s*false\s*\},\s*\};\s*\}/s,
      'PDV generateCategoryProductMetadata must set robots: { index: false, follow: false } when !product'
    );

    const versusSrc = readFileSync(
      join(localeDir, 'compare', '[versus]', 'page.tsx'),
      'utf8'
    );
    assert.match(
      versusSrc,
      /const parsed = parseVersusSlugs\(versus\);\s*if \(!parsed\) \{\s*return notFoundMeta\(\);\s*\}/,
      'compare/[versus] must preserve the exact parseVersusSlugs notFoundMeta guard'
    );
    assert.match(
      versusSrc,
      /robots:\s*\{\s*index:\s*false,\s*follow:\s*false\s*\}/,
      'compare/[versus] notFoundMeta must set robots: { index: false, follow: false }'
    );
    assert.match(
      versusSrc,
      /if\s*\(plan\?\.kind === 'redirect'\)\s*\{[\s\S]*?normalizeCanonicalSiteUrl\(\s*plan\.to\.split\('\?'\)\[0\]\s*\)/,
      'compare/[versus] redirect branch must pass query-stripped plan.to directly to normalizeCanonicalSiteUrl'
    );

    const watchlistSrc = readFileSync(
      join(localeDir, 'watchlist', 'page.tsx'),
      'utf8'
    );
    assert.ok(
      watchlistSrc.includes('pageOpenGraph(lang, canonicalUrl)'),
      'watchlist/page.tsx must build openGraph with pageOpenGraph(lang, canonicalUrl)'
    );
    assert.ok(
      watchlistSrc.includes('defaultTwitterCard(openGraph.images[0])'),
      'watchlist/page.tsx must build twitter with defaultTwitterCard(openGraph.images[0])'
    );
    assert.match(
      watchlistSrc,
      /robots:\s*\{\s*index:\s*false,\s*follow:\s*true\s*\}/,
      'watchlist/page.tsx must preserve robots: { index: false, follow: true }'
    );
  });

  it('verifies runtime metadata parity across vi/en/cs and unknown locale normalization', async () => {
    const requestedLocales: string[] = [];
    let itemRouteResult: { kind: 'not_found' } | null = null;
    let versusPlanResult: VersusPlan | null = null;
    let productLookupCalls = 0;
    let compareLookupCalls = 0;

    const mod = Module as unknown as {
      _load: (req: string, parent: unknown, isMain: boolean) => unknown;
    };
    const origLoad = mod._load;

    const noopComponent = () => null;
    const noopDefaultModule = { __esModule: true, default: noopComponent };
    const noopProxyModule = new Proxy(
      { __esModule: true, default: noopComponent },
      {
        get(target, prop) {
          if (prop === 'then') return undefined;
          if (prop in target) return target[prop as keyof typeof target];
          return noopComponent;
        },
      }
    );

    mod._load = function patchedLoad(
      req: string,
      parent: unknown,
      isMain: boolean
    ) {
      if (req.endsWith('.css') || req.endsWith('.scss')) return {};
      if (req === 'next/navigation') {
        return {
          notFound: () => {
            throw new Error('NEXT_NOT_FOUND');
          },
          permanentRedirect: (to: string) => {
            throw new Error(`NEXT_REDIRECT:${to}`);
          },
        };
      }
      if (req === 'next/dynamic') {
        return () => noopComponent;
      }
      if (req === 'next-intl/server') {
        return {
          setRequestLocale: () => {},
          getMessages: async () => ({}),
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
        req === '../../components/page-shell' ||
        req.endsWith('/components/page-shell') ||
        req.startsWith('@/components/')
      ) {
        return noopProxyModule;
      }
      if (req === '@/server/rate/item-route') {
        return {
          getCachedCategorySlugById: async () => new Map<string, string>(),
          resolveItemRoute: async () => itemRouteResult,
        };
      }
      if (req === '@/server/rate/item-page') {
        return {
          itemSizePanelBytes: () => 0,
          loadItemPageContext: async () => null,
          pickRenderedSize: () => null,
        };
      }
      if (req === '@/server/rate/item-compare') {
        return {
          resolveVersusPlan: async () => versusPlanResult,
        };
      }
      if (req === '@/server/rate/item-directory') {
        return {
          getItemSlugsFor: async () => ({}),
        };
      }
      if (req === '@/server/rate/place-photo-bridge-loader') {
        return {
          loadPlacePhotoBridge: async () => null,
        };
      }
      if (req === '@/server/rate') {
        return {
          getCachedChainBranches: async () => ({ items: [], total: 0 }),
          getCachedCompareMasterProducts: async () => {
            compareLookupCalls += 1;
            return [];
          },
          getCachedItemRelations: async () => ({ outgoing: [], incoming: [] }),
          getCachedMasterPlaceDetail: async () => null,
          getCachedMasterProductBySlug: async () => {
            productLookupCalls += 1;
            return null;
          },
          getCachedMasterProductExpertCitations: async () => [],
          getCachedMasterProductOffers: async () => [],
          getCachedMasterProductPoints: async () => [],
          getCachedMasterProductPriceHistory: async () => null,
          getCachedMasterProductReviewStarCounts: async () => ({}),
          getCachedMasterProductReviewSummary: async () => null,
          getCachedMasterProductReviewsPage: async () => ({
            reviews: [],
            total: 0,
          }),
          getCachedMasterProductSiblings: async () => [],
          getCachedMasterProducts: async () => [],
          getCachedPlaceBranchSiblings: async () => [],
          getCachedPopulatedCategorySlugs: async () => ['smartphones'],
          getCachedPublishedMasterProductCategory: async () => null,
          getMasterProductCategorySlug: () => 'smartphones',
          getMasterProductHref: () => '/smartphones/unknown',
          groupCatalogRowsByItemWithStatus: async () => ({
            items: [],
            degraded: false,
          }),
          computeProductRadarSignal: () => null,
        };
      }
      if (req === '@/lib/navigation') {
        return noopDefaultModule;
      }
      return origLoad.call(this, req, parent, isMain);
    };

    try {
      const [pdvMod, versusMod, watchlistMod] = await Promise.all([
        import('../[locale]/smartphones/[slug]/page'),
        import('../[locale]/compare/[versus]/page'),
        import('../[locale]/watchlist/page'),
      ]);

      // 1. PDV 404 metadata across vi/en/cs (both legacy null product & item-route not_found)
      for (const locale of LOCALES) {
        const expectedTitle = requireMessageString(
          MESSAGES_BY_LOCALE[locale].productDetail,
          'notFoundTitle',
          `pdv (${locale})`
        );

        itemRouteResult = null;
        productLookupCalls = 0;
        const missingMeta = await pdvMod.generateMetadata({
          params: Promise.resolve({ locale, slug: 'does-not-exist' }),
        });
        assert.equal(productLookupCalls, 1);
        assertNoIndexNoFollow404(
          missingMeta,
          expectedTitle,
          `pdv 404 missing product (${locale})`
        );

        itemRouteResult = { kind: 'not_found' };
        productLookupCalls = 0;
        const itemNotFoundMeta = await pdvMod.generateCategoryProductMetadata(
          Promise.resolve({ locale, slug: 'deleted-laptop' }),
          '/laptops'
        );
        assert.equal(productLookupCalls, 0);
        assertNoIndexNoFollow404(
          itemNotFoundMeta,
          expectedTitle,
          `pdv 404 itemRoute not_found (${locale})`
        );
      }

      // PDV 404 unknown / region-tagged / hostile locale normalization
      itemRouteResult = null;
      for (const [rawLocale, expectedLocale] of NORMALIZATION_CASES) {
        requestedLocales.length = 0;
        const expectedTitle = requireMessageString(
          MESSAGES_BY_LOCALE[expectedLocale].productDetail,
          'notFoundTitle',
          `pdv (${expectedLocale})`
        );
        const meta = await pdvMod.generateCategoryProductMetadata(
          Promise.resolve({ locale: rawLocale, slug: 'missing-entity' }),
          '/cafes'
        );
        assert.deepEqual(
          requestedLocales,
          [`productDetail:${expectedLocale}`],
          `pdv 404 raw locale "${rawLocale}" must normalize to "${expectedLocale}"`
        );
        assertNoIndexNoFollow404(
          meta,
          expectedTitle,
          `pdv 404 (raw="${rawLocale}" -> ${expectedLocale})`
        );
      }

      // 2. /compare/[versus] 404 metadata across vi/en/cs (malformed, plan not_found, missing products)
      for (const locale of LOCALES) {
        const expectedNotFoundTitle = `${
          (
            (MESSAGES_BY_LOCALE[locale].errors as Record<string, unknown>)
              .notFound as Record<string, string>
          ).title
        } | Rate.vn`;

        // 2a. Malformed / unparseable versus slug
        versusPlanResult = null;
        for (const badVersus of ['not-a-pair', 'a%-vs-b', 'same-vs-same']) {
          const meta = await versusMod.generateMetadata({
            params: Promise.resolve({ locale, versus: badVersus }),
          });
          assertNoIndexNoFollow404(
            meta,
            expectedNotFoundTitle,
            `versus 404 malformed "${badVersus}" (${locale})`
          );
        }

        // 2b. plan.kind === 'not_found'
        versusPlanResult = { kind: 'not_found' };
        compareLookupCalls = 0;
        const planNotFoundMeta = await versusMod.generateMetadata({
          params: Promise.resolve({
            locale,
            versus: 'ghost-a-vs-ghost-b',
          }),
        });
        assert.equal(compareLookupCalls, 0);
        assertNoIndexNoFollow404(
          planNotFoundMeta,
          expectedNotFoundTitle,
          `versus 404 plan not_found (${locale})`
        );

        // 2c. Master-product lookup returns missing pair
        versusPlanResult = null;
        compareLookupCalls = 0;
        const missingPairMeta = await versusMod.generateMetadata({
          params: Promise.resolve({
            locale,
            versus: 'missing-a-vs-missing-b',
          }),
        });
        assert.equal(compareLookupCalls, 1);
        assertNoIndexNoFollow404(
          missingPairMeta,
          expectedNotFoundTitle,
          `versus 404 missing pair (${locale})`
        );
      }

      // /compare/[versus] 404 unknown / region-tagged / hostile locale normalization
      versusPlanResult = { kind: 'not_found' };
      for (const [rawLocale, expectedLocale] of NORMALIZATION_CASES) {
        requestedLocales.length = 0;
        const expectedNotFoundTitle = `${
          (
            (
              MESSAGES_BY_LOCALE[expectedLocale].errors as Record<
                string,
                unknown
              >
            ).notFound as Record<string, string>
          ).title
        } | Rate.vn`;
        const meta = await versusMod.generateMetadata({
          params: Promise.resolve({
            locale: rawLocale,
            versus: 'ghost-a-vs-ghost-b',
          }),
        });
        assert.deepEqual(
          requestedLocales,
          [`compare:${expectedLocale}`, `errors.notFound:${expectedLocale}`],
          `versus 404 raw locale "${rawLocale}" must normalize to "${expectedLocale}"`
        );
        assertNoIndexNoFollow404(
          meta,
          expectedNotFoundTitle,
          `versus 404 (raw="${rawLocale}" -> ${expectedLocale})`
        );
      }

      // 3. /compare/[versus] redirect canonical across vi/en/cs + query-strip & normalization safety
      const redirectCases: ReadonlyArray<{
        readonly to: string;
        readonly expectedCanonical: string;
        readonly label: string;
      }> = [
        {
          to: '/compare/galaxy-s25-vs-iphone-16',
          expectedCanonical: `${SITE_URL}/compare/galaxy-s25-vs-iphone-16`,
          label: 'canonical path',
        },
        {
          to: '/compare/galaxy-s25-vs-iphone-16?utm_source=ads&ref=2',
          expectedCanonical: `${SITE_URL}/compare/galaxy-s25-vs-iphone-16`,
          label: 'query-stripped path',
        },
        {
          to: '/en/compare/galaxy-s25-vs-iphone-16?sort=price#scoreboard',
          expectedCanonical: `${SITE_URL}/compare/galaxy-s25-vs-iphone-16`,
          label: 'locale-prefix + query + hash stripped',
        },
        {
          to: '/compare//galaxy-s25-vs-iphone-16/',
          expectedCanonical: `${SITE_URL}/compare/galaxy-s25-vs-iphone-16`,
          label: 'duplicate and trailing slashes normalized',
        },
        {
          to: '/compare/../admin?secret=1',
          expectedCanonical: SITE_URL,
          label: 'dot-dot traversal falls back safely to SITE_URL',
        },
        {
          to: '//evil.com/compare/galaxy-s25-vs-iphone-16',
          expectedCanonical: SITE_URL,
          label: 'protocol-relative URL falls back safely to SITE_URL',
        },
        {
          to: 'https://evil.com/compare/galaxy-s25-vs-iphone-16',
          expectedCanonical: SITE_URL,
          label: 'off-origin absolute URL falls back safely to SITE_URL',
        },
        {
          to: 'https://rate.vn/compare/galaxy-s25-vs-iphone-16?utm=1',
          expectedCanonical: `${SITE_URL}/compare/galaxy-s25-vs-iphone-16`,
          label: 'same-origin absolute URL preserves canonical path',
        },
        {
          to: 'compare/galaxy-s25-vs-iphone-16',
          expectedCanonical: `${SITE_URL}/compare/galaxy-s25-vs-iphone-16`,
          label: 'missing leading slash normalizes to canonical path',
        },
        {
          to: '',
          expectedCanonical: SITE_URL,
          label: 'empty redirect target falls back safely to SITE_URL',
        },
      ];

      for (const locale of LOCALES) {
        for (const c of redirectCases) {
          versusPlanResult = { kind: 'redirect', to: c.to };
          compareLookupCalls = 0;
          const meta = await versusMod.generateMetadata({
            params: Promise.resolve({
              locale,
              versus: 'iphone-16-vs-galaxy-s25',
            }),
          });
          assert.equal(
            compareLookupCalls,
            0,
            `versus redirect (${c.label}, ${locale}) must not query compare products`
          );
          assert.equal(
            meta.alternates?.languages,
            undefined,
            `versus redirect (${c.label}, ${locale}) must omit alternates.languages`
          );
          assert.deepEqual(
            meta,
            {
              alternates: {
                canonical: c.expectedCanonical,
              },
            },
            `versus redirect (${c.label}, ${locale}) must return canonical-only metadata`
          );
          assertCleanMetadataStrings(
            meta,
            `versus redirect (${c.label}, ${locale})`
          );
        }
      }

      // 4. /watchlist metadata OG, Twitter, noindex/follow, and clean cookie-only canonical across vi/en/cs
      for (const locale of LOCALES) {
        const meta = await watchlistMod.generateMetadata({
          params: Promise.resolve({ locale }),
        });
        assertWatchlistMetadataParity(meta, locale, `watchlist (${locale})`);
      }

      // /watchlist unknown / region-tagged / hostile locale normalization
      for (const [rawLocale, expectedLocale] of NORMALIZATION_CASES) {
        requestedLocales.length = 0;
        const meta = await watchlistMod.generateMetadata({
          params: Promise.resolve({ locale: rawLocale }),
        });
        assert.deepEqual(
          requestedLocales,
          [`watchlist:${expectedLocale}`],
          `watchlist raw locale "${rawLocale}" must normalize to "${expectedLocale}"`
        );
        assertWatchlistMetadataParity(
          meta,
          expectedLocale,
          `watchlist (raw="${rawLocale}" -> ${expectedLocale})`
        );
      }
    } finally {
      mod._load = origLoad;
    }
  });
});
