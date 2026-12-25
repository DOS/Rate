import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import Module from 'node:module';
import { dirname, join } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { createTranslator, NextIntlClientProvider } from 'next-intl';
import {
  AppRouterContext,
  type AppRouterInstance,
} from 'next/dist/shared/lib/app-router-context.shared-runtime';
import type { MasterProduct } from '@repo/shared-data';
import { SITE_URL } from '@/lib/seo';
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
  bfcacheId: 'test-compare-jsonld-parity',
};

function messagesForLocale(locale: Locale) {
  return locale === 'vi' ? viMessages : enMessages;
}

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

function assertZeroNestedContext(value: unknown, label: string): void {
  if (!value || typeof value !== 'object') return;
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i += 1) {
      assertZeroNestedContext(value[i], `${label}[${i}]`);
    }
    return;
  }
  const record = value as Record<string, unknown>;
  assert.equal(
    '@context' in record,
    false,
    `${label} must not contain nested @context`
  );
  for (const [key, child] of Object.entries(record)) {
    assertZeroNestedContext(child, `${label}.${key}`);
  }
}

function makeProduct(slug: string, name: string): MasterProduct {
  return {
    id: `id-${slug}`,
    slug,
    name,
    brand: 'Apple',
    model: name,
    category_id: 'cat-smartphones',
    entity_type: 'product',
    min_price: 25_000_000,
    max_price: 28_000_000,
    rating_score: 4.8,
    average_rating: 4.8,
    user_rating_weighted: 4.8,
    expert_rating: 9.0,
    authentic_review_count: 42,
    status: 'published',
    metadata: { category_slug: 'smartphones' },
    specifications: {},
    images: ['https://rate.vn/og-card.png'],
    updated_at: '2026-12-01T00:00:00Z',
  } as unknown as MasterProduct;
}

describe('Compare and Compare Versus JSON-LD @graph & #breadcrumb parity (DOS/Rate#4132)', () => {
  it('enforces single root @context and zero em-dashes in compare/page.tsx and compare/[versus]/page.tsx', () => {
    const compareSrc = readFileSync(
      join(webSrcDir, 'app/[locale]/compare/page.tsx'),
      'utf8'
    );
    const versusSrc = readFileSync(
      join(webSrcDir, 'app/[locale]/compare/[versus]/page.tsx'),
      'utf8'
    );
    const selfSrc = readFileSync(fileURLToPath(import.meta.url), 'utf8');

    for (const [label, src] of [
      ['compare/page.tsx', compareSrc],
      ['compare/[versus]/page.tsx', versusSrc],
      ['compare-jsonld-parity.test.ts', selfSrc],
    ] as const) {
      assert.equal(
        /[\u2013\u2014]/.test(src),
        false,
        `${label} must contain zero em-dashes or en-dashes`
      );
    }

    const versusContextOccurrences =
      versusSrc.match(/'@context':\s*'https:\/\/schema\.org'/g) ?? [];
    assert.equal(
      versusContextOccurrences.length,
      1,
      'compare/[versus]/page.tsx must define @context: https://schema.org only once at the root JSON-LD object'
    );
  });

  it('emits zero nested @context, #breadcrumb linkage, canonical /categories breadcrumb, and populated popular-pair fallback on /compare and /compare/[versus]', async () => {
    let activeLocale: Locale = 'vi';
    let activeCategoryMock: string = 'smartphones';
    const prodA = makeProduct(
      'iphone-16-pro-max-256gb',
      'iPhone 16 Pro Max 256GB'
    );
    const prodB = makeProduct(
      'samsung-galaxy-s25-ultra-256gb',
      'Samsung Galaxy S25 Ultra 256GB'
    );
    const airPurifierOnly = {
      ...makeProduct('xiaomi-air-purifier-4', 'Xiaomi Air Purifier 4'),
      category_id: 'cat-air-purifiers',
      metadata: { category_slug: 'air-purifiers' },
    } as unknown as MasterProduct;
    let catalogCandidatesMock: MasterProduct[] = [prodA, prodB];
    let remoteProductsByCategory: Record<string, MasterProduct[]> = {
      smartphones: [prodA, prodB],
    };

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
      if (req === 'next/navigation') {
        return {
          notFound: () => {
            throw new Error('NEXT_NOT_FOUND');
          },
          permanentRedirect: (to: string) => {
            throw new Error(`NEXT_REDIRECT:${to}`);
          },
          usePathname: () => '/compare',
          useRouter: () => mockRouter,
          useSearchParams: () => new URLSearchParams(),
        };
      }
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
              messages: messagesForLocale(
                locale as Locale
              ) as unknown as Record<string, unknown>,
              namespace: namespace as never,
            }),
        };
      }
      if (
        req.endsWith('/components/page-shell') ||
        req === '../components/page-shell' ||
        req === '../../components/page-shell'
      ) {
        return {
          __esModule: true,
          default: ({ children }: { children: React.ReactNode }) =>
            React.createElement('main', { id: 'main-content' }, children),
        };
      }
      if (
        req === '@/components/providers/ClientMessages' ||
        req === '@/components/compare/CompareMessages'
      ) {
        return {
          __esModule: true,
          default: ({ children }: { children: React.ReactNode }) =>
            React.createElement(
              IntlProvider,
              {
                locale: activeLocale,
                messages: messagesForLocale(activeLocale) as unknown as Record<
                  string,
                  unknown
                >,
                timeZone: 'Asia/Ho_Chi_Minh',
              },
              children
            ),
        };
      }
      if (
        req === '@/components/compare/CompareWorkspace' ||
        req === '@/components/compare/LazyCompareWorkspace' ||
        req === '@/components/compare/LazyCompareHubWorkspace' ||
        req === '@/components/compare/CompareHubSsrFacade' ||
        req === '@/components/compare/CompareTrayBar' ||
        req === '@/components/compare/LazyVersusInteractiveScoreboard' ||
        req === '@/components/compare/VersusScoreboardSsrFacade' ||
        req === '@/components/compare/LazyVersusMatchupSwitcher'
      ) {
        const Stub = () => React.createElement('div');
        return {
          __esModule: true,
          default: Stub,
          LazyVersusInteractiveScoreboard: Stub,
          LazyVersusMatchupSwitcher: Stub,
        };
      }
      if (req === '@/server/rate/compare-selection') {
        return {
          parseCompareSlugs: () => [],
          getRequestedComparison: async () => ({ products: [] }),
          getComparePageSelection: async () => ({
            catalogCandidates: catalogCandidatesMock,
            rawCandidateSlugs: catalogCandidatesMock.map((p) => p.slug),
            activeCategory: activeCategoryMock,
            initialProducts: catalogCandidatesMock,
            hasExplicitSlugs: false,
            hasExplicitEmpty: false,
            resolvedSelection: {},
          }),
        };
      }
      if (req === '@/server/rate') {
        return {
          getCachedCompareMasterProducts: async () => [prodA, prodB],
          getCachedMasterProducts: async (opts?: { categorySlug?: string }) =>
            opts?.categorySlug
              ? (remoteProductsByCategory[opts.categorySlug] ?? [])
              : [prodA, prodB],
          getCachedPopulatedCategorySlugs: async () => ['smartphones'],
          getMasterProductCategorySlug: (p?: {
            metadata?: { category_slug?: string };
          }) => p?.metadata?.category_slug ?? 'smartphones',
          getMasterProductHref: (p: { slug: string }) =>
            `/smartphones/${p.slug}`,
        };
      }
      if (req === '@/server/rate/item-compare') {
        return {
          resolveVersusPlan: async () => null,
        };
      }
      if (req === '@/server/rate/item-directory') {
        return {
          getItemSlugsFor: async () => ({
            'iphone-16-pro-max-256gb': 'iphone-16-pro-max',
            'samsung-galaxy-s25-ultra-256gb': 'samsung-galaxy-s25-ultra',
          }),
        };
      }
      return origLoad.call(this, req, parent, isMain);
    };

    try {
      const [{ default: ComparePhonesPage }, versusMod] = await Promise.all([
        import('../page'),
        import('../[versus]/page'),
      ]);
      const VersusComparePage = versusMod.default;

      // 1. Standalone buildVersusItemListSchema omits @context.
      const standaloneItemList = versusMod.buildVersusItemListSchema(
        'iPhone 16 Pro Max',
        'Samsung Galaxy S25 Ultra',
        [
          { name: 'iPhone 16 Pro Max', product: prodA },
          { name: 'Samsung Galaxy S25 Ultra', product: prodB },
        ],
        '/compare/iphone-16-pro-max-vs-samsung-galaxy-s25-ultra'
      );
      assert.equal('@context' in standaloneItemList, false);
      assert.equal(standaloneItemList['@type'], 'ItemList');

      // 2. /compare/[versus] SSR JSON-LD across vi/en/cs: root @context only, zero nested @context, #breadcrumb linkage.
      const versusSlug =
        'iphone-16-pro-max-256gb-vs-samsung-galaxy-s25-ultra-256gb';
      const canonicalVersusUrl = `${SITE_URL}/compare/${versusSlug}`;
      for (const locale of LOCALES) {
        activeLocale = locale;
        const versusEl = await VersusComparePage({
          params: Promise.resolve({ locale, versus: versusSlug }),
        });
        const versusHtml = renderToStaticMarkup(
          React.createElement(
            AppRouterContext.Provider,
            { value: mockRouter },
            versusEl
          )
        );
        const scripts = extractJsonLdScripts(versusHtml);
        assert.equal(scripts.length, 1);
        const doc = scripts[0]!;
        assert.equal(doc['@context'], 'https://schema.org');
        const graph = doc['@graph'] as Array<Record<string, unknown>>;
        assert.equal(Array.isArray(graph), true);
        assert.equal(graph.length, 4);
        for (let i = 0; i < graph.length; i += 1) {
          assertZeroNestedContext(
            graph[i],
            `${locale} /compare/[versus] @graph[${i}]`
          );
        }

        const [breadcrumbNode, webPageNode, itemListNode, datasetNode] = graph;
        assert.equal(breadcrumbNode!['@type'], 'BreadcrumbList');
        assert.equal(
          breadcrumbNode!['@id'],
          `${canonicalVersusUrl}#breadcrumb`
        );
        assert.equal(webPageNode!['@type'], 'WebPage');
        assert.equal(webPageNode!['@id'], `${canonicalVersusUrl}#webpage`);
        assert.equal(webPageNode!.dateModified, '2026-12-01T00:00:00.000Z');
        assert.deepEqual(webPageNode!.speakable, {
          '@type': 'SpeakableSpecification',
          cssSelector: ['h1', '[data-testid="versus-verdict"]'],
        });
        assert.deepEqual(webPageNode!.breadcrumb, {
          '@id': `${canonicalVersusUrl}#breadcrumb`,
        });
        assert.deepEqual(webPageNode!.mainEntity, {
          '@id': `${canonicalVersusUrl}#itemlist`,
        });
        assert.equal(itemListNode!['@type'], 'ItemList');
        assert.equal(itemListNode!['@id'], `${canonicalVersusUrl}#itemlist`);
        assert.equal(datasetNode!['@type'], 'Dataset');
        assert.equal(datasetNode!['@id'], `${canonicalVersusUrl}#dataset`);
        assert.equal(datasetNode!.dateModified, '2026-12-01T00:00:00.000Z');
        assert.deepEqual(datasetNode!.creator, {
          '@type': 'Organization',
          '@id': `${SITE_URL}/#organization`,
          name: 'Rate',
          url: SITE_URL,
        });
        assert.deepEqual(datasetNode!.publisher, {
          '@type': 'Organization',
          '@id': `${SITE_URL}/#organization`,
          name: 'Rate',
          url: SITE_URL,
        });
        assert.equal(datasetNode!.license, 'https://github.com/DOS/Rate');
        assert.deepEqual(datasetNode!.distribution, [
          {
            '@type': 'DataDownload',
            encodingFormat: 'application/json',
            contentUrl: 'https://api.rate.vn/v1/openapi.json',
          },
        ]);
      }

      // 3. Canonical /compare (no explicit ?cat) always points breadcrumb step 2 to /categories
      //    and falls back to a populated category so ItemList + Dataset emit live (DOS/Rate#4624).
      const canonicalCompareUrl = `${SITE_URL}/compare`;
      for (const fallbackActiveCat of [
        'smartphones',
        'air-purifiers',
      ] as const) {
        activeCategoryMock = fallbackActiveCat;
        catalogCandidatesMock =
          fallbackActiveCat === 'air-purifiers'
            ? [airPurifierOnly]
            : [prodA, prodB];
        for (const locale of LOCALES) {
          activeLocale = locale;
          const msgs = messagesForLocale(locale).compare;
          const compareEl = await ComparePhonesPage({
            params: Promise.resolve({ locale }),
            searchParams: Promise.resolve({}),
          });
          const compareHtml = renderToStaticMarkup(
            React.createElement(
              AppRouterContext.Provider,
              { value: mockRouter },
              compareEl
            )
          );
          assert.ok(
            compareHtml.includes('href="/categories"') ||
              compareHtml.includes(`href="/${locale}/categories"`),
            `${locale} (${fallbackActiveCat}): canonical /compare visible breadcrumb links to /categories`
          );

          const scripts = extractJsonLdScripts(compareHtml);
          assert.equal(scripts.length, 1);
          const doc = scripts[0]!;
          assert.equal(doc['@context'], 'https://schema.org');
          const graph = doc['@graph'] as Array<Record<string, unknown>>;
          assert.equal(Array.isArray(graph), true);
          for (let i = 0; i < graph.length; i += 1) {
            assertZeroNestedContext(
              graph[i],
              `${locale} /compare (${fallbackActiveCat}) @graph[${i}]`
            );
          }

          const [
            breadcrumbNode,
            collectionPageNode,
            itemListNode,
            datasetNode,
          ] = graph;
          assert.equal(breadcrumbNode!['@type'], 'BreadcrumbList');
          assert.equal(
            breadcrumbNode!['@id'],
            `${canonicalCompareUrl}#breadcrumb`
          );
          assert.deepEqual(breadcrumbNode!.itemListElement, [
            {
              '@type': 'ListItem',
              position: 1,
              name: msgs.breadcrumbHome,
              item: SITE_URL,
            },
            {
              '@type': 'ListItem',
              position: 2,
              name: msgs.breadcrumbCatalog,
              item: `${SITE_URL}/categories`,
            },
            {
              '@type': 'ListItem',
              position: 3,
              name: msgs.breadcrumbCompare,
              item: canonicalCompareUrl,
            },
          ]);
          assert.equal(collectionPageNode!['@type'], 'CollectionPage');
          assert.equal(
            collectionPageNode!['@id'],
            `${canonicalCompareUrl}#webpage`
          );
          assert.equal(
            collectionPageNode!.dateModified,
            '2026-12-01T00:00:00.000Z'
          );
          assert.deepEqual(collectionPageNode!.speakable, {
            '@type': 'SpeakableSpecification',
            cssSelector: ['h1', '[data-testid="compare-hub-subtitle"]'],
          });
          assert.deepEqual(collectionPageNode!.breadcrumb, {
            '@id': `${canonicalCompareUrl}#breadcrumb`,
          });
          assert.deepEqual(collectionPageNode!.mainEntity, {
            '@id': `${canonicalCompareUrl}#itemlist`,
          });
          assert.equal(itemListNode!['@type'], 'ItemList');
          assert.equal(itemListNode!['@id'], `${canonicalCompareUrl}#itemlist`);
          const pairEntries = itemListNode!.itemListElement as Array<{
            url: string;
          }>;
          assert.ok(pairEntries.length >= 1);
          assert.ok(
            pairEntries.every(
              (e) =>
                e.url.startsWith(`${SITE_URL}/compare/`) &&
                e.url.includes('-vs-')
            ),
            'fallback popular pairs must emit valid 1v1 /compare/*-vs-* URLs'
          );
          assert.ok(
            datasetNode && datasetNode['@type'] === 'Dataset',
            `/compare (${fallbackActiveCat}) must emit Dataset when popular pairs resolve`
          );
          assert.equal(datasetNode!['@id'], `${canonicalCompareUrl}#dataset`);
          assert.equal(datasetNode!.dateModified, '2026-12-01T00:00:00.000Z');
          assert.deepEqual(datasetNode!.creator, {
            '@type': 'Organization',
            '@id': `${SITE_URL}/#organization`,
            name: 'Rate',
            url: SITE_URL,
          });
          assert.deepEqual(datasetNode!.publisher, {
            '@type': 'Organization',
            '@id': `${SITE_URL}/#organization`,
            name: 'Rate',
            url: SITE_URL,
          });
        }
      }

      // 4. Explicit ?cat=smartphones / ?category=laptops points breadcrumb step 2 to that category.
      catalogCandidatesMock = [prodA, prodB];
      for (const [paramKey, category] of [
        ['cat', 'smartphones'],
        ['category', 'laptops'],
      ] as const) {
        activeCategoryMock = category;
        activeLocale = 'en';
        const msgs = messagesForLocale('en').compare;
        const compareEl = await ComparePhonesPage({
          params: Promise.resolve({ locale: 'en' }),
          searchParams: Promise.resolve({ [paramKey]: category }),
        });
        const compareHtml = renderToStaticMarkup(
          React.createElement(
            AppRouterContext.Provider,
            { value: mockRouter },
            compareEl
          )
        );
        assert.ok(
          compareHtml.includes(`href="/${category}"`) ||
            compareHtml.includes(`href="/en/${category}"`),
          `explicit ?${paramKey}=${category}: visible breadcrumb links to /${category}`
        );
        const scripts = extractJsonLdScripts(compareHtml);
        assert.equal(scripts.length, 1);
        const graph = scripts[0]!['@graph'] as Array<Record<string, unknown>>;
        const [breadcrumbNode, collectionPageNode] = graph;
        assert.equal(
          breadcrumbNode!['@id'],
          `${canonicalCompareUrl}#breadcrumb`
        );
        assert.deepEqual(breadcrumbNode!.itemListElement, [
          {
            '@type': 'ListItem',
            position: 1,
            name: msgs.breadcrumbHome,
            item: SITE_URL,
          },
          {
            '@type': 'ListItem',
            position: 2,
            name: msgs.breadcrumbCatalog,
            item: `${SITE_URL}/${category}`,
          },
          {
            '@type': 'ListItem',
            position: 3,
            name: msgs.breadcrumbCompare,
            item: canonicalCompareUrl,
          },
        ]);
        assert.deepEqual(collectionPageNode!.breadcrumb, {
          '@id': `${canonicalCompareUrl}#breadcrumb`,
        });
      }

      // 5. Empty catalog + empty remote fallback cleanly omits ItemList and Dataset while keeping /categories breadcrumb.
      catalogCandidatesMock = [];
      remoteProductsByCategory = {};
      activeCategoryMock = 'air-purifiers';
      activeLocale = 'en';
      const emptyCompareEl = await ComparePhonesPage({
        params: Promise.resolve({ locale: 'en' }),
        searchParams: Promise.resolve({}),
      });
      const emptyCompareHtml = renderToStaticMarkup(
        React.createElement(
          AppRouterContext.Provider,
          { value: mockRouter },
          emptyCompareEl
        )
      );
      const emptyGraph = extractJsonLdScripts(emptyCompareHtml)[0]![
        '@graph'
      ] as Array<Record<string, unknown>>;
      assert.equal(emptyGraph.length, 2);
      assert.equal(
        emptyGraph.some((n) => n['@type'] === 'ItemList'),
        false
      );
      assert.equal(
        emptyGraph.some((n) => n['@type'] === 'Dataset'),
        false
      );
      assert.equal(
        (emptyGraph[0]!.itemListElement as Array<{ item: string }>)[1]!.item,
        `${SITE_URL}/categories`
      );
    } finally {
      mod._load = origLoad;
    }
  });
});
