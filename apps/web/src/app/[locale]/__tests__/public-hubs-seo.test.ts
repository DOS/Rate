import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import Module from 'node:module';
import { dirname, join } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { createTranslator } from 'next-intl';
import type { MasterProduct } from '@repo/shared-data';
import { SHARE_IMAGE, SITE_URL, buildRobotsMetadata } from '@/lib/seo';
import enMessages from '../../../../locales/en.json';
import viMessages from '../../../../locales/vi.json';

const testDir = dirname(fileURLToPath(import.meta.url));
const localeDir = join(testDir, '..');

const LOCALES = ['vi', 'en'] as const;
type Locale = (typeof LOCALES)[number];

const MESSAGES_BY_LOCALE: Record<Locale, Record<string, unknown>> = {
  vi: viMessages as unknown as Record<string, unknown>,
  en: enMessages as unknown as Record<string, unknown>,
};

function extractJsonLdScripts(html: string): Record<string, unknown>[] {
  const results: Record<string, unknown>[] = [];
  const regex = /<script type="application\/ld\+json">([\s\S]*?)<\/script>/g;
  let match = regex.exec(html);
  while (match !== null) {
    results.push(JSON.parse(match[1]!) as Record<string, unknown>);
    match = regex.exec(html);
  }
  return results;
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
  const graph = doc['@graph'];
  assert.ok(Array.isArray(graph), `${label}: @graph must be an array`);
  for (const node of graph) {
    assert.ok(
      node && typeof node === 'object',
      `${label}: @graph entry must be an object`
    );
    assert.equal(
      '@context' in (node as Record<string, unknown>),
      false,
      `${label}: @graph node must not declare nested @context`
    );
  }
  assert.equal(
    JSON.stringify(doc).includes('/10'),
    false,
    `${label}: JSON-LD must not contain /10 ratings`
  );
  return graph as Array<Record<string, unknown>>;
}

function assertSummaryItemListCompliance(
  itemList: Record<string, unknown>,
  expectedId: string,
  label: string
): void {
  assert.equal(
    itemList['@type'],
    'ItemList',
    `${label}: @type must be ItemList`
  );
  assert.equal(
    itemList['@id'],
    expectedId,
    `${label}: @id must match ${expectedId}`
  );
  const elements = itemList.itemListElement;
  assert.ok(
    Array.isArray(elements) && elements.length > 0,
    `${label}: itemListElement must be non-empty`
  );
  assert.equal(
    itemList.numberOfItems,
    elements.length,
    `${label}: numberOfItems must match itemListElement length`
  );
  for (let i = 0; i < elements.length; i += 1) {
    const entry = elements[i] as Record<string, unknown>;
    assert.equal(entry['@type'], 'ListItem');
    assert.equal(entry.position, i + 1);
    assert.equal(typeof entry.name, 'string');
    assert.ok((entry.name as string).length > 0);
    assert.equal(typeof entry.url, 'string');
    assert.ok(
      (entry.url as string).startsWith(`${SITE_URL}/`),
      `${label}: ListItem url must be on ${SITE_URL}`
    );
    assert.equal(
      /https:\/\/rate\.vn\/(?:en|cs)\//i.test(entry.url as string),
      false,
      `${label}: ListItem url must stay cookie-only without locale prefix`
    );
    assert.equal(
      'item' in entry,
      false,
      `${label}: Summary ItemList (#1059) must not embed ListItem.item`
    );
  }
}

function assertTwitterMatchesOpenGraph(
  metadata: {
    openGraph?: unknown;
    twitter?: unknown;
  },
  expectedTitle: string,
  expectedDescription: string,
  label: string
): void {
  const og = metadata.openGraph as Record<string, unknown> | undefined;
  const tw = metadata.twitter as Record<string, unknown> | undefined;
  assert.ok(og, `${label}: openGraph metadata must be defined`);
  assert.ok(tw, `${label}: twitter metadata must be defined`);
  assert.equal(og.title, expectedTitle, `${label}: og.title mismatch`);
  assert.equal(
    og.description,
    expectedDescription,
    `${label}: og.description mismatch`
  );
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
  assert.deepEqual(
    tw.images,
    [SHARE_IMAGE],
    `${label}: twitter.images must use SHARE_IMAGE`
  );
}

function makeMasterProduct(
  slug: string,
  name: string,
  overrides: Partial<MasterProduct> = {}
): MasterProduct {
  return {
    id: `id-${slug}`,
    slug,
    name,
    brand: 'TestBrand',
    model: name,
    model_key: slug,
    category_id: null,
    metadata: { category_slug: 'smartphones' },
    specifications: {},
    key_specs: {},
    images: [],
    colors: [],
    min_price: 20_000_000,
    max_price: 22_000_000,
    merchant_count: 4,
    total_reviews: 40,
    average_rating: 4.7,
    rating_score: 4.7,
    user_rating_weighted: 4.7,
    expert_rating: 8.8,
    authentic_review_count: 35,
    status: 'published',
    updated_at: '2026-12-01T00:00:00Z',
    ...overrides,
  } as MasterProduct;
}

describe('Public discovery hubs SEO parity (DOS/Rate#3768)', () => {
  it('contains zero em-dashes, en-dashes, or locale-prefixed canonical URLs in the 4 hub pages', () => {
    const hubFiles = [
      'leaderboard/page.tsx',
      'compare/page.tsx',
      'merchants/page.tsx',
      'requests/page.tsx',
    ] as const;
    for (const rel of hubFiles) {
      const src = readFileSync(join(localeDir, rel), 'utf8');
      assert.equal(
        /[\u2013\u2014]/.test(src),
        false,
        `${rel} must contain zero em-dashes or en-dashes`
      );
      assert.equal(
        /(?:SITE_URL|rate\.vn)\}?\/(?:en|cs|\$\{[^}]*locale[^}]*\})\//i.test(
          src
        ),
        false,
        `${rel} must not emit locale-prefixed canonical URLs`
      );
    }
  });

  it('validates Twitter cards and CollectionPage + BreadcrumbList + Summary ItemList JSON-LD across all 4 hubs', async () => {
    let mockLeaderboardProducts: MasterProduct[] = [];
    let mockCompareSelection = {
      catalogCandidates: [] as MasterProduct[],
      rawCandidateSlugs: [] as string[],
      activeCategory: 'smartphones' as const,
      initialProducts: [] as MasterProduct[],
      hasExplicitSlugs: false,
      hasExplicitEmpty: false,
      resolvedSelection: {},
    };
    let mockRequestedComparison: { products: MasterProduct[] } = {
      products: [],
    };
    let mockItemSlugs: Record<string, string> | null = null;
    let mockMerchants: Array<Record<string, unknown>> = [];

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
      if (
        req === '@/components/providers/ClientMessages' ||
        req === '@/components/compare/CompareMessages'
      ) {
        return {
          __esModule: true,
          default: ({ children }: { children: React.ReactNode }) =>
            React.createElement(React.Fragment, null, children),
        };
      }
      if (
        req === '@/components/compare/CompareTrayBar' ||
        req === '@/components/leaderboard/LeaderboardExplorer' ||
        req === '@/components/leaderboard/LeaderboardHubShell' ||
        req === '@/components/leaderboard/LazyLeaderboardHubShell' ||
        req === '@/components/leaderboard/LeaderboardHubSsrFacade' ||
        req === '@/components/compare/CompareWorkspace' ||
        req === '@/components/compare/LazyCompareHubWorkspace' ||
        req === '@/components/compare/CompareHubSsrFacade' ||
        req === '@/components/merchants/MerchantDirectoryExplorer' ||
        req === '@/components/merchants/LazyMerchantDirectoryExplorer' ||
        req === '@/components/requests/ReviewRequestsClient'
      ) {
        return {
          __esModule: true,
          default: () => null,
        };
      }
      if (req === '@/lib/navigation') {
        return {
          Link: ({
            href,
            children,
            ...rest
          }: {
            href: string;
            children?: React.ReactNode;
          }) => React.createElement('a', { href, ...rest }, children),
        };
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
      if (req === '@/server/rate/leaderboard-rows') {
        return {
          DEFAULT_LEADERBOARD_CATEGORY: 'smartphones',
          getLeaderboardCategoryProducts: async (categorySlug: string) =>
            categorySlug === 'smartphones' ? mockLeaderboardProducts : [],
          getLeaderboardFilteredCounts: async () => ({}),
          getLeaderboardCategoryViewCounts: async () => ({}),
          buildLeaderboardCategoryPayload: () => ({
            rows: [],
            filteredReviewCounts: {},
          }),
          buildLeaderboardHubPreviews: () => [],
        };
      }
      if (req === '@/server/rate/compare-selection') {
        return {
          parseCompareSlugs: (raw: string | string[] | undefined) => {
            const val = Array.isArray(raw) ? raw[0] : raw;
            if (!val) return [];
            return val
              .split(',')
              .map((s) => s.trim())
              .filter(Boolean);
          },
          getRequestedComparison: async () => mockRequestedComparison,
          getComparePageSelection: async () => mockCompareSelection,
        };
      }
      if (req === '@/server/rate/item-directory') {
        return {
          getItemSlugsFor: async () => mockItemSlugs,
        };
      }
      if (req === '@/server/rate/review-requests') {
        return {
          listReviewRequests: async () => ({
            requests: [],
            totalOpenCount: 0,
            topRespondents: [],
            sort: 'hot',
            schemaReady: true,
          }),
          isReviewRequestsWriteAvailable: async () => true,
        };
      }
      if (req === '@/server/rate') {
        return {
          getCrossPlatformDealRadar: async () => ({
            genuineDeals: [],
            fakeSaleTraps: [],
            priceSpreadLeaders: [],
          }),
          getCachedPopulatedCategorySlugs: async () => ['smartphones'],
          getCachedMerchantsList: async () => mockMerchants,
          getMasterProductCategorySlug: (p: {
            metadata?: { category_slug?: string };
          }) => p?.metadata?.category_slug || 'smartphones',
        };
      }
      return origLoad.call(this, req, parent, isMain);
    };

    try {
      const [
        { default: StaticPageJsonLd },
        leaderboardMod,
        compareMod,
        merchantsMod,
        requestsMod,
      ] = await Promise.all([
        import('@/components/seo/StaticPageJsonLd'),
        import('../leaderboard/page'),
        import('../compare/page'),
        import('../merchants/page'),
        import('../requests/page'),
      ]);

      const resolveStaticPageJsonLd = async (
        node: React.ReactNode
      ): Promise<React.ReactNode> => {
        if (Array.isArray(node)) {
          return Promise.all(
            node.map((child) => resolveStaticPageJsonLd(child))
          );
        }
        if (!React.isValidElement(node)) return node;
        if (node.type === StaticPageJsonLd) {
          return StaticPageJsonLd(
            node.props as Parameters<typeof StaticPageJsonLd>[0]
          );
        }
        const props = node.props as { children?: React.ReactNode };
        if (props.children !== undefined) {
          const resolvedChildren = await resolveStaticPageJsonLd(
            props.children
          );
          return Array.isArray(resolvedChildren)
            ? React.cloneElement(node, undefined, ...resolvedChildren)
            : React.cloneElement(node, undefined, resolvedChildren);
        }
        return node;
      };

      // 1. /leaderboard metadata + JSON-LD (populated and empty states)
      for (const locale of LOCALES) {
        const meta = await leaderboardMod.generateMetadata({
          params: Promise.resolve({ locale }),
        });
        const msgs = MESSAGES_BY_LOCALE[locale].leaderboard as Record<
          string,
          string
        >;
        assert.equal(meta.alternates?.canonical, `${SITE_URL}/leaderboard`);
        assertTwitterMatchesOpenGraph(
          meta,
          msgs.metaTitle!,
          msgs.metaDescription!,
          `/leaderboard (${locale})`
        );
      }

      mockLeaderboardProducts = [
        makeMasterProduct('iphone-16-pro-max', 'iPhone 16 Pro Max', {
          rating_score: 4.9,
          average_rating: 4.9,
          user_rating_weighted: 4.9,
        }),
        makeMasterProduct('galaxy-s25-ultra', 'Samsung Galaxy S25 Ultra', {
          rating_score: 4.8,
          average_rating: 4.8,
          user_rating_weighted: 4.8,
        }),
      ];
      const lbHtml = renderToStaticMarkup(
        await leaderboardMod.default({
          params: Promise.resolve({ locale: 'en' }),
        })
      );
      const lbScripts = extractJsonLdScripts(lbHtml);
      assert.equal(lbScripts.length, 1);
      const lbGraph = assertCleanGraph(lbScripts[0]!, '/leaderboard populated');
      assert.equal(lbGraph.length, 4);
      assert.equal(lbGraph[0]!['@type'], 'BreadcrumbList');
      assert.deepEqual(
        (lbGraph[0]!.itemListElement as Array<{ item: string }>).map(
          (entry) => entry.item
        ),
        [SITE_URL, `${SITE_URL}/leaderboard`]
      );
      const lbCollection = lbGraph[1]!;
      assert.equal(lbCollection['@type'], 'CollectionPage');
      assert.equal(lbCollection['@id'], `${SITE_URL}/leaderboard#webpage`);
      assert.equal(lbCollection.url, `${SITE_URL}/leaderboard`);
      assert.equal(lbCollection.inLanguage, 'en');
      assert.deepEqual(lbCollection.isPartOf, {
        '@type': 'WebSite',
        '@id': `${SITE_URL}/#website`,
        name: 'Rate',
        url: SITE_URL,
      });
      assert.deepEqual(lbCollection.publisher, {
        '@type': 'Organization',
        '@id': `${SITE_URL}/#organization`,
        name: 'Rate',
        url: SITE_URL,
      });
      assert.deepEqual(lbCollection.mainEntity, {
        '@id': `${SITE_URL}/leaderboard#itemlist`,
      });
      assert.deepEqual(lbCollection.speakable, {
        '@type': 'SpeakableSpecification',
        cssSelector: ['h1', '[data-testid="leaderboard-hero-stats"]'],
      });
      assertSummaryItemListCompliance(
        lbGraph[2]!,
        `${SITE_URL}/leaderboard#itemlist`,
        '/leaderboard ItemList'
      );
      const lbDataset = lbGraph[3]!;
      assert.equal(lbDataset['@type'], 'Dataset');
      assert.equal(lbDataset['@id'], `${SITE_URL}/leaderboard#dataset`);
      assert.equal(lbDataset.url, `${SITE_URL}/leaderboard`);
      assert.equal(lbDataset.isAccessibleForFree, true);
      assert.deepEqual(lbDataset.creator, {
        '@type': 'Organization',
        '@id': `${SITE_URL}/#organization`,
        name: 'Rate',
        url: SITE_URL,
      });
      assert.deepEqual(lbDataset.publisher, {
        '@type': 'Organization',
        '@id': `${SITE_URL}/#organization`,
        name: 'Rate',
        url: SITE_URL,
      });
      assert.equal(lbDataset.license, 'https://github.com/DOS/Rate');
      assert.deepEqual(lbDataset.distribution, [
        {
          '@type': 'DataDownload',
          encodingFormat: 'application/json',
          contentUrl: 'https://api.rate.vn/v1/openapi.json',
        },
      ]);

      // Empty /leaderboard omits ItemList and mainEntity
      mockLeaderboardProducts = [];
      const lbEmptyHtml = renderToStaticMarkup(
        await leaderboardMod.default({
          params: Promise.resolve({ locale: 'vi' }),
        })
      );
      const lbEmptyGraph = assertCleanGraph(
        extractJsonLdScripts(lbEmptyHtml)[0]!,
        '/leaderboard empty'
      );
      assert.equal(lbEmptyGraph.length, 2);
      assert.equal(lbEmptyGraph[0]!['@type'], 'BreadcrumbList');
      assert.equal(lbEmptyGraph[1]!['@type'], 'CollectionPage');
      assert.equal('mainEntity' in lbEmptyGraph[1]!, false);

      // 2. /compare metadata (default hub + ?slugs= + edge query params) + JSON-LD
      for (const locale of LOCALES) {
        const defaultMeta = await compareMod.generateMetadata({
          params: Promise.resolve({ locale }),
          searchParams: Promise.resolve({}),
        });
        const msgs = MESSAGES_BY_LOCALE[locale].compare as Record<
          string,
          string
        >;
        assert.equal(defaultMeta.alternates?.canonical, `${SITE_URL}/compare`);
        assert.equal(
          defaultMeta.robots,
          undefined,
          `/compare clean URL (${locale}) must remain indexable`
        );
        assertTwitterMatchesOpenGraph(
          defaultMeta,
          msgs.compareMetaDefaultTitle!,
          msgs.compareMetaDefaultDesc!,
          `/compare default (${locale})`
        );
      }

      mockRequestedComparison = {
        products: [
          makeMasterProduct('iphone-16-pro', 'Apple iPhone 16 Pro'),
          makeMasterProduct('galaxy-s25-ultra', 'Samsung Galaxy S25 Ultra'),
        ],
      };
      const slugsMeta = await compareMod.generateMetadata({
        params: Promise.resolve({ locale: 'en' }),
        searchParams: Promise.resolve({
          slugs: 'iphone-16-pro,galaxy-s25-ultra',
        }),
      });
      const enCompareT = createTranslator({
        locale: 'en',
        messages: MESSAGES_BY_LOCALE.en as Parameters<
          typeof createTranslator
        >[0]['messages'],
        namespace: 'compare',
      });
      const expectedNames = 'Apple iPhone 16 Pro vs Samsung Galaxy S25 Ultra';
      const expectedFullTitle = enCompareT('compareMetaTitleWithNames', {
        names: expectedNames,
      });
      const expectedShortTitle = enCompareT('compareMetaTitleWithNamesShort', {
        names: expectedNames,
      });
      assert.equal(slugsMeta.alternates?.canonical, `${SITE_URL}/compare`);
      assert.deepEqual(slugsMeta.robots, { index: false, follow: true });
      assert.equal(slugsMeta.title, expectedShortTitle);
      assert.equal(typeof slugsMeta.description, 'string');
      assert.ok(String(slugsMeta.description).includes(expectedNames));
      assertTwitterMatchesOpenGraph(
        slugsMeta,
        expectedFullTitle,
        String(slugsMeta.description),
        '/compare ?slugs='
      );

      // Single-slug, unresolvable ?slugs=, and non-slug query params fall back cleanly with noindex,follow
      const enCompareMsgs = MESSAGES_BY_LOCALE.en.compare as Record<
        string,
        string
      >;
      const singleSlugMeta = await compareMod.generateMetadata({
        params: Promise.resolve({ locale: 'en' }),
        searchParams: Promise.resolve({ slugs: 'iphone-16-pro' }),
      });
      assert.deepEqual(singleSlugMeta.robots, { index: false, follow: true });
      assertTwitterMatchesOpenGraph(
        singleSlugMeta,
        enCompareMsgs.compareMetaDefaultTitle!,
        enCompareMsgs.compareMetaDefaultDesc!,
        '/compare single ?slugs='
      );

      mockRequestedComparison = { products: [] };
      const unresolvedSlugsMeta = await compareMod.generateMetadata({
        params: Promise.resolve({ locale: 'en' }),
        searchParams: Promise.resolve({ slugs: 'missing-a,missing-b' }),
      });
      assert.deepEqual(unresolvedSlugsMeta.robots, {
        index: false,
        follow: true,
      });
      assertTwitterMatchesOpenGraph(
        unresolvedSlugsMeta,
        enCompareMsgs.compareMetaDefaultTitle!,
        enCompareMsgs.compareMetaDefaultDesc!,
        '/compare unresolved ?slugs='
      );

      const categoryParamMeta = await compareMod.generateMetadata({
        params: Promise.resolve({ locale: 'en' }),
        searchParams: Promise.resolve({ category: 'laptops' }),
      });
      assert.deepEqual(categoryParamMeta.robots, {
        index: false,
        follow: true,
      });
      assertTwitterMatchesOpenGraph(
        categoryParamMeta,
        enCompareMsgs.compareMetaDefaultTitle!,
        enCompareMsgs.compareMetaDefaultDesc!,
        '/compare ?category=laptops'
      );

      // Populated default hub with duplicate Item variants + hostile/invalid slugs & blank names filtered before ranking
      mockItemSlugs = {
        'iphone-16-pro-256gb': 'iphone-16-pro',
        'iphone-16-pro-512gb': 'iphone-16-pro',
        'galaxy-s25-ultra-256gb': 'galaxy-s25-ultra',
        'xiaomi-15-ultra-512gb': 'xiaomi-15-ultra',
      };
      mockCompareSelection = {
        catalogCandidates: [
          makeMasterProduct('constructor', 'Prototype Key Phone', {
            rating_score: 5.0,
          }),
          makeMasterProduct('a'.repeat(130), 'Oversized Slug Phone', {
            rating_score: 5.0,
          }),
          makeMasterProduct('blank-name-phone', '   \u0007\uD800  ', {
            rating_score: 5.0,
          }),
          makeMasterProduct('iphone-16-pro-256gb', 'iPhone 16 Pro 256GB', {
            rating_score: 4.9,
          }),
          makeMasterProduct('iphone-16-pro-512gb', 'iPhone 16 Pro 512GB', {
            rating_score: 4.9,
          }),
          makeMasterProduct('galaxy-s25-ultra-256gb', 'Galaxy S25 Ultra', {
            rating_score: 4.8,
          }),
          makeMasterProduct('xiaomi-15-ultra-512gb', 'Xiaomi 15 Ultra', {
            rating_score: 4.7,
          }),
          makeMasterProduct('bad-vs-slug', 'Bad Slug Phone', {
            rating_score: 4.6,
          }),
        ],
        rawCandidateSlugs: [],
        activeCategory: 'smartphones',
        initialProducts: [],
        hasExplicitSlugs: false,
        hasExplicitEmpty: false,
        resolvedSelection: {},
      };
      const cmpHtml = renderToStaticMarkup(
        await compareMod.default({
          params: Promise.resolve({ locale: 'vi' }),
          searchParams: Promise.resolve({}),
        })
      );
      const cmpScripts = extractJsonLdScripts(cmpHtml);
      assert.equal(cmpScripts.length, 1);
      const cmpGraph = assertCleanGraph(cmpScripts[0]!, '/compare populated');
      assert.equal(cmpGraph.length, 4);
      assert.equal(cmpGraph[0]!['@type'], 'BreadcrumbList');
      assert.equal(cmpGraph[0]!['@id'], `${SITE_URL}/compare#breadcrumb`);
      assert.deepEqual(
        (cmpGraph[0]!.itemListElement as Array<{ item: string }>).map(
          (entry) => entry.item
        ),
        [SITE_URL, `${SITE_URL}/categories`, `${SITE_URL}/compare`]
      );
      const cmpCollection = cmpGraph[1]!;
      assert.equal(cmpCollection['@type'], 'CollectionPage');
      assert.equal(cmpCollection['@id'], `${SITE_URL}/compare#webpage`);
      assert.equal(cmpCollection.url, `${SITE_URL}/compare`);
      assert.equal(cmpCollection.inLanguage, 'vi');
      assert.deepEqual(cmpCollection.isPartOf, {
        '@type': 'WebSite',
        '@id': `${SITE_URL}/#website`,
        name: 'Rate',
        url: SITE_URL,
      });
      assert.deepEqual(cmpCollection.publisher, {
        '@type': 'Organization',
        '@id': `${SITE_URL}/#organization`,
        name: 'Rate',
        url: SITE_URL,
      });
      assert.deepEqual(cmpCollection.breadcrumb, {
        '@id': `${SITE_URL}/compare#breadcrumb`,
      });
      assert.deepEqual(cmpCollection.mainEntity, {
        '@id': `${SITE_URL}/compare#itemlist`,
      });
      assert.deepEqual(cmpCollection.speakable, {
        '@type': 'SpeakableSpecification',
        cssSelector: ['h1', '[data-testid="compare-hub-subtitle"]'],
      });
      const cmpItemList = cmpGraph[2]!;
      assertSummaryItemListCompliance(
        cmpItemList,
        `${SITE_URL}/compare#itemlist`,
        '/compare ItemList'
      );
      const cmpDataset = cmpGraph[3]!;
      assert.equal(cmpDataset['@type'], 'Dataset');
      assert.equal(cmpDataset['@id'], `${SITE_URL}/compare#dataset`);
      assert.deepEqual(cmpDataset.creator, {
        '@type': 'Organization',
        '@id': `${SITE_URL}/#organization`,
        name: 'Rate',
        url: SITE_URL,
      });
      assert.deepEqual(cmpDataset.publisher, {
        '@type': 'Organization',
        '@id': `${SITE_URL}/#organization`,
        name: 'Rate',
        url: SITE_URL,
      });
      assert.equal(cmpDataset.license, 'https://github.com/DOS/Rate');
      assert.deepEqual(cmpDataset.distribution, [
        {
          '@type': 'DataDownload',
          encodingFormat: 'application/json',
          contentUrl: 'https://api.rate.vn/v1/openapi.json',
        },
      ]);
      const cmpEntries = cmpItemList.itemListElement as Array<{
        name: string;
        url: string;
      }>;
      const cmpUrls = cmpEntries.map((e) => e.url);
      assert.equal(cmpUrls.length, 3);
      assert.ok(
        cmpUrls.includes(
          `${SITE_URL}/compare/galaxy-s25-ultra-vs-iphone-16-pro`
        ),
        'must emit canonical sorted Item versus URL'
      );
      for (const entry of cmpEntries) {
        assert.equal(
          entry.url.includes('bad-vs-slug') ||
            entry.url.includes('constructor') ||
            entry.url.includes('blank-name-phone'),
          false,
          'must exclude invalid slugs and blank-named products'
        );
        assert.equal(
          entry.url.includes('iphone-16-pro-vs-iphone-16-pro'),
          false,
          'must deduplicate variants sharing an Item slug'
        );
        assert.equal(
          /^\s*vs\b|\bvs\s*$/i.test(entry.name),
          false,
          'must never emit malformed partial "vs" names'
        );
      }

      // Max 5 popular pair cap and itemSlugBySlug === null fallback
      mockItemSlugs = null;
      mockCompareSelection = {
        ...mockCompareSelection,
        catalogCandidates: Array.from({ length: 7 }, (_, idx) =>
          Object.assign(
            makeMasterProduct(`phone-${idx + 1}`, `Phone Model ${idx + 1}`, {
              rating_score: 4.9 - idx * 0.05,
            }),
            { item_slug: `item-phone-${idx + 1}` }
          )
        ),
      };
      const cmpCappedHtml = renderToStaticMarkup(
        await compareMod.default({
          params: Promise.resolve({ locale: 'en' }),
          searchParams: Promise.resolve({}),
        })
      );
      const cmpCappedGraph = assertCleanGraph(
        extractJsonLdScripts(cmpCappedHtml)[0]!,
        '/compare capped null itemSlugBySlug'
      );
      assert.equal(cmpCappedGraph.length, 4);
      assert.equal(cmpCappedGraph[3]!['@type'], 'Dataset');
      assertSummaryItemListCompliance(
        cmpCappedGraph[2]!,
        `${SITE_URL}/compare#itemlist`,
        '/compare capped ItemList'
      );
      assert.equal(cmpCappedGraph[2]!.numberOfItems, 5);
      const cappedUrls = (
        cmpCappedGraph[2]!.itemListElement as Array<{ url: string }>
      ).map((e) => e.url);
      assert.ok(
        cappedUrls.every((u) => u.includes('item-phone-')),
        'must use product.item_slug even when itemSlugBySlug is null'
      );

      // Empty catalogCandidates and 1-item catalogCandidates omit ItemList and mainEntity
      for (const [label, candidates] of [
        ['empty', []],
        ['single', [makeMasterProduct('only-phone', 'Only Phone')]],
      ] as const) {
        mockCompareSelection = {
          ...mockCompareSelection,
          catalogCandidates: [...candidates],
        };
        const html = renderToStaticMarkup(
          await compareMod.default({
            params: Promise.resolve({ locale: 'en' }),
            searchParams: Promise.resolve({}),
          })
        );
        const graph = assertCleanGraph(
          extractJsonLdScripts(html)[0]!,
          `/compare ${label}`
        );
        assert.equal(graph.length, 2);
        assert.equal(graph[1]!['@type'], 'CollectionPage');
        assert.equal('mainEntity' in graph[1]!, false);
      }

      // Single unique Item (two variants of same item) omits ItemList and mainEntity
      mockItemSlugs = {
        'iphone-16-pro-256gb': 'iphone-16-pro',
        'iphone-16-pro-512gb': 'iphone-16-pro',
      };
      mockCompareSelection = {
        ...mockCompareSelection,
        catalogCandidates: [
          makeMasterProduct('iphone-16-pro-256gb', 'iPhone 16 Pro 256GB'),
          makeMasterProduct('iphone-16-pro-512gb', 'iPhone 16 Pro 512GB'),
        ],
      };
      const cmpSingleItemHtml = renderToStaticMarkup(
        await compareMod.default({
          params: Promise.resolve({ locale: 'en' }),
          searchParams: Promise.resolve({}),
        })
      );
      const cmpSingleGraph = assertCleanGraph(
        extractJsonLdScripts(cmpSingleItemHtml)[0]!,
        '/compare single item'
      );
      assert.equal(cmpSingleGraph.length, 2);
      assert.equal(cmpSingleGraph[1]!['@type'], 'CollectionPage');
      assert.equal('mainEntity' in cmpSingleGraph[1]!, false);

      // Explicit ?slugs= omits default hub JSON-LD
      mockCompareSelection = {
        ...mockCompareSelection,
        hasExplicitSlugs: true,
      };
      const cmpExplicitHtml = renderToStaticMarkup(
        await compareMod.default({
          params: Promise.resolve({ locale: 'en' }),
          searchParams: Promise.resolve({
            slugs: 'iphone-16-pro,galaxy-s25-ultra',
          }),
        })
      );
      assert.equal(extractJsonLdScripts(cmpExplicitHtml).length, 0);

      // 3. /merchants metadata + unified JSON-LD (populated + empty)
      for (const locale of LOCALES) {
        const meta = await merchantsMod.generateMetadata({
          params: Promise.resolve({ locale }),
        });
        const msgs = MESSAGES_BY_LOCALE[locale].merchants as Record<
          string,
          string
        >;
        assert.equal(meta.alternates?.canonical, `${SITE_URL}/merchants`);
        assertTwitterMatchesOpenGraph(
          meta,
          msgs.dirMetaTitle!,
          msgs.dirMetaDesc!,
          `/merchants (${locale})`
        );
      }

      mockMerchants = [
        {
          id: 'official-store-1',
          platform: 'shopee',
          platform_shop_id: 'shop-1',
          name: 'Official Store 1',
          slug: 'official-store-1',
          url: 'https://shopee.vn/official-store-1',
          is_official: true,
          rating_star: 4.9,
          follower_count: 50_000,
          location: 'Ho Chi Minh',
          dosafe_risk_score: 5,
          dosafe_risk_known: true,
          review_risk_score: 4,
          review_risk_breakdown: { total_reviews: 120 },
          product_count: 80,
        },
      ];
      const merchantsHtml = renderToStaticMarkup(
        await merchantsMod.default({
          params: Promise.resolve({ locale: 'en' }),
        })
      );
      const merchantScripts = extractJsonLdScripts(merchantsHtml);
      assert.equal(merchantScripts.length, 1);
      const merchantGraph = assertCleanGraph(
        merchantScripts[0]!,
        '/merchants populated'
      );
      assert.equal(merchantGraph.length, 3);
      assert.equal(merchantGraph[0]!['@type'], 'BreadcrumbList');
      const merchantCollection = merchantGraph[1]!;
      assert.equal(merchantCollection['@type'], 'CollectionPage');
      assert.equal(merchantCollection['@id'], `${SITE_URL}/merchants#webpage`);
      assert.equal(merchantCollection.url, `${SITE_URL}/merchants`);
      assert.equal(merchantCollection.inLanguage, 'en');
      assert.deepEqual(merchantCollection.isPartOf, {
        '@type': 'WebSite',
        '@id': `${SITE_URL}/#website`,
        name: 'Rate',
        url: SITE_URL,
      });
      assert.deepEqual(merchantCollection.publisher, {
        '@type': 'Organization',
        '@id': `${SITE_URL}/#organization`,
        name: 'Rate',
        url: SITE_URL,
      });
      assert.deepEqual(merchantCollection.mainEntity, {
        '@id': `${SITE_URL}/merchants#itemlist`,
      });
      assertSummaryItemListCompliance(
        merchantGraph[2]!,
        `${SITE_URL}/merchants#itemlist`,
        '/merchants ItemList'
      );

      mockMerchants = [];
      const emptyMerchantsHtml = renderToStaticMarkup(
        await merchantsMod.default({
          params: Promise.resolve({ locale: 'vi' }),
        })
      );
      const emptyMerchantScripts = extractJsonLdScripts(emptyMerchantsHtml);
      assert.equal(emptyMerchantScripts.length, 1);
      const emptyMerchantGraph = assertCleanGraph(
        emptyMerchantScripts[0]!,
        '/merchants empty'
      );
      assert.equal(emptyMerchantGraph.length, 2);
      assert.equal(emptyMerchantGraph[0]!['@type'], 'BreadcrumbList');
      assert.equal(emptyMerchantGraph[1]!['@type'], 'CollectionPage');
      assert.equal(emptyMerchantGraph[1]!.inLanguage, 'vi');
      assert.equal('mainEntity' in emptyMerchantGraph[1]!, false);

      // 4. /requests metadata + JSON-LD across vi/en/cs
      for (const locale of LOCALES) {
        const meta = await requestsMod.generateMetadata({
          params: Promise.resolve({ locale }),
        });
        const msgs = MESSAGES_BY_LOCALE[locale].requests as Record<
          string,
          string
        >;
        assert.equal(meta.alternates?.canonical, `${SITE_URL}/requests`);
        assert.equal(meta.alternates?.languages, undefined);
        assert.equal('languages' in (meta.alternates ?? {}), false);
        assert.deepEqual(meta.robots, buildRobotsMetadata());
        assertTwitterMatchesOpenGraph(
          meta,
          msgs.metaTitle!,
          msgs.metaDescription!,
          `/requests (${locale})`
        );

        const reqHtml = renderToStaticMarkup(
          await resolveStaticPageJsonLd(
            await requestsMod.default({ params: Promise.resolve({ locale }) })
          )
        );
        const reqScripts = extractJsonLdScripts(reqHtml);
        assert.equal(reqScripts.length, 1);
        const reqGraph = assertCleanGraph(
          reqScripts[0]!,
          `/requests (${locale})`
        );
        assert.equal(reqGraph.length, 2);
        assert.equal(reqGraph[0]!['@type'], 'BreadcrumbList');
        const navHome = (
          MESSAGES_BY_LOCALE[locale].rate as { nav: { home: string } }
        ).nav.home;
        assert.deepEqual(reqGraph[0]!.itemListElement, [
          {
            '@type': 'ListItem',
            position: 1,
            name: navHome,
            item: SITE_URL,
          },
          {
            '@type': 'ListItem',
            position: 2,
            name: msgs.heading,
            item: `${SITE_URL}/requests`,
          },
        ]);
        const reqCollection = reqGraph[1]!;
        assert.equal(reqCollection['@type'], 'CollectionPage');
        assert.equal(reqCollection['@id'], `${SITE_URL}/requests#webpage`);
        assert.equal(reqCollection.url, `${SITE_URL}/requests`);
        assert.equal(reqCollection.inLanguage, locale);
        assert.deepEqual(reqCollection.isPartOf, {
          '@type': 'WebSite',
          '@id': `${SITE_URL}/#website`,
          name: 'Rate',
          url: SITE_URL,
        });
        assert.deepEqual(reqCollection.publisher, {
          '@type': 'Organization',
          '@id': `${SITE_URL}/#organization`,
          name: 'Rate',
          url: SITE_URL,
        });
        assert.equal(
          JSON.stringify(reqScripts[0]).includes('/10'),
          false,
          '/requests JSON-LD must not contain /10 ratings'
        );
      }
    } finally {
      mod._load = origLoad;
    }
  });
});
