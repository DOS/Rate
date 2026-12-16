import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import Module from 'node:module';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import zlib from 'node:zlib';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { createTranslator, NextIntlClientProvider } from 'next-intl';
import {
  AppRouterContext,
  type AppRouterInstance,
} from 'next/dist/shared/lib/app-router-context.shared-runtime';
import { PathnameContext } from 'next/dist/shared/lib/hooks-client-context.shared-runtime';
import { NextRequest } from 'next/server';
import csMessages from '../../../../../locales/cs.json';
import enMessages from '../../../../../locales/en.json';
import viMessages from '../../../../../locales/vi.json';
import { LEADERBOARD_MACRO_GROUP_ORDER } from '../../../../lib/leaderboard-hub';
import {
  isMarkdownNegotiablePath,
  normalizeMarkdownPath,
  renderCategoriesDirectoryMarkdown,
} from '../../../../lib/markdown-view';
import { staticEntries } from '../../../sitemap';

const here = dirname(fileURLToPath(import.meta.url));
const webSrcDir = join(here, '..', '..', '..', '..');

const LOCALES = ['vi', 'en', 'cs'] as const;
type Locale = (typeof LOCALES)[number];

const ALL_38_SLUGS = [
  'smartphones',
  'laptops',
  'tablets',
  'smartwatches',
  'earbuds',
  'tvs',
  'air-conditioners',
  'refrigerators',
  'washing-machines',
  'air-purifiers',
  'bank-savings',
  'internet-telecom',
  'supplements',
  'cosmetics',
  'mother-baby',
  'restaurants',
  'cafes',
  'hotels',
  'homestays',
  'dental-clinics',
  'gyms-fitness',
  'spas-aesthetics',
  'english-centers',
  'credit-cards',
  'monitors',
  'cameras',
  'vps-hosting',
  'real-estate-projects',
  'real-estate-developers',
  'real-estate-contractors',
  'property-management',
  'chains',
  'banks',
  'bank-branches',
  'hosting-providers',
  'telecom-providers',
  'hospitals-clinics',
  'schools',
] as const;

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
  bfcacheId: 'test-categories-mega-menu',
};

function fullMessages(locale: Locale) {
  return locale === 'en'
    ? enMessages
    : locale === 'cs'
      ? csMessages
      : viMessages;
}

function renderWithIntl(
  locale: Locale,
  element: React.ReactElement,
  pathname = '/categories'
): string {
  return renderToStaticMarkup(
    React.createElement(
      AppRouterContext.Provider,
      { value: mockRouter },
      React.createElement(
        PathnameContext.Provider,
        { value: pathname },
        React.createElement(
          IntlProvider,
          {
            locale,
            messages: fullMessages(locale) as unknown as Record<
              string,
              unknown
            >,
            timeZone: 'Asia/Ho_Chi_Minh',
          },
          element
        )
      )
    )
  );
}

async function main() {
  console.warn(
    'Running Categories Mega Menu & /categories Directory suite (DOS/Rate#3781)...'
  );

  // 1. Locale parity & copy hygiene (rate.nav + categoriesPage)
  const viNavKeys = Object.keys(viMessages.rate.nav).sort();
  const enNavKeys = Object.keys(enMessages.rate.nav).sort();
  const csNavKeys = Object.keys(csMessages.rate.nav).sort();
  assert.deepEqual(enNavKeys, viNavKeys, 'en rate.nav keys must match vi');
  assert.deepEqual(csNavKeys, viNavKeys, 'cs rate.nav keys must match vi');

  const viCatPageKeys = Object.keys(viMessages.categoriesPage).sort();
  const enCatPageKeys = Object.keys(enMessages.categoriesPage).sort();
  const csCatPageKeys = Object.keys(csMessages.categoriesPage).sort();
  assert.deepEqual(
    enCatPageKeys,
    viCatPageKeys,
    'en categoriesPage keys must match vi'
  );
  assert.deepEqual(
    csCatPageKeys,
    viCatPageKeys,
    'cs categoriesPage keys must match vi'
  );

  assert.equal(viMessages.rate.nav.merchants, 'Tra cứu shop');
  assert.equal(enMessages.rate.nav.merchants, 'Shop lookup');
  assert.equal(csMessages.rate.nav.merchants, 'Ověření obchodu');

  for (const locale of LOCALES) {
    const msgs = fullMessages(locale);
    const serialized = JSON.stringify({
      nav: msgs.rate.nav,
      categoriesPage: msgs.categoriesPage,
    });
    assert.equal(
      /[\u2013\u2014]|&[mn]dash;/i.test(serialized),
      false,
      `${locale}: rate.nav / categoriesPage must not contain em/en-dashes`
    );
    assert.equal(
      /\/\s*10\b/i.test(serialized),
      false,
      `${locale}: rate.nav / categoriesPage must not contain /10`
    );
  }

  // 2. Source hygiene checks on new & modified files
  for (const relPath of [
    'app/[locale]/components/navbar/NavbarDarkDynamic.tsx',
    'app/[locale]/categories/page.tsx',
    'components/categories/CategoriesDirectoryClient.tsx',
    'components/categories/CategoryIcon.tsx',
    'lib/categories-url.ts',
  ]) {
    const src = readFileSync(join(webSrcDir, relPath), 'utf8');
    assert.equal(
      /[\u2013\u2014]|&[mn]dash;/i.test(src),
      false,
      `${relPath} must not contain em/en-dashes`
    );
    const iconTags = src.match(/<Bs[A-Z]\w*[\s\S]*?\/>/g) ?? [];
    for (const tag of iconTags) {
      assert.match(
        tag,
        /\baria-hidden="true"/,
        `${relPath}: Bs icon missing aria-hidden="true": ${tag}`
      );
    }
  }

  for (const relPath of [
    'app/[locale]/categories/page.tsx',
    'components/categories/CategoriesDirectoryClient.tsx',
    'components/categories/CategoryIcon.tsx',
  ]) {
    const src = readFileSync(join(webSrcDir, relPath), 'utf8');
    assert.equal(
      /\bfrom\s+['"]react-icons(?:\/[^'"]+)?['"]/.test(src),
      false,
      `${relPath} must not import react-icons (DOS/Rate#3856)`
    );
  }

  const categoriesClientSrc = readFileSync(
    join(webSrcDir, 'components/categories/CategoriesDirectoryClient.tsx'),
    'utf8'
  );
  assert.equal(
    /\buseSearchParams\b/.test(categoriesClientSrc),
    false,
    'CategoriesDirectoryClient must not use useSearchParams (DOS/Rate#3856)'
  );
  assert.equal(
    /\brouter\.replace\b/.test(categoriesClientSrc),
    false,
    'CategoriesDirectoryClient must not call router.replace (DOS/Rate#3856)'
  );

  // 3. Sitemap includes /categories with priority 0.90 and catalog lastModified
  const catalogDate = new Date('2026-12-13T00:00:00.000Z');
  const sitemapList = staticEntries({
    latest: catalogDate,
    byCategory: new Map(),
    bySlug: new Map(),
  });
  const catSitemapEntry = sitemapList.find(
    (entry) => entry.url === 'https://rate.vn/categories'
  );
  assert.ok(catSitemapEntry, 'sitemap must include https://rate.vn/categories');
  assert.equal(catSitemapEntry.priority, 0.9);
  assert.equal(
    (catSitemapEntry.lastModified as Date | undefined)?.toISOString(),
    catalogDate.toISOString()
  );

  // 4. Markdown negotiation & renderer for /categories
  assert.equal(normalizeMarkdownPath('/categories'), '/categories');
  assert.equal(normalizeMarkdownPath('/Categories/'), '/categories');
  assert.equal(isMarkdownNegotiablePath('/categories'), true);

  const md = renderCategoriesDirectoryMarkdown({
    locale: 'en',
    observedAt: '2026-12-13T08:00:00.000Z',
    title: 'Explore all categories',
    subtitle: 'All active categories on Rate.vn.',
    categories: [
      {
        slug: 'smartphones',
        name: 'Smartphones',
        groupLabel: 'Tech',
        productCount: 120,
      },
      {
        slug: 'cafes',
        name: 'Cafes',
        groupLabel: 'Food & Stays',
        productCount: 45,
      },
      {
        slug: 'not-a-real-slug',
        name: 'Invalid',
        groupLabel: 'Other',
        productCount: 99,
      },
    ],
  });
  assert.ok(md.includes('Canonical URL: https://rate.vn/categories'));
  assert.ok(md.includes('[Smartphones](https://rate.vn/smartphones)'));
  assert.ok(md.includes('[Cafes](https://rate.vn/cafes)'));
  assert.ok(!md.includes('not-a-real-slug'));
  assert.equal(/[\u2013\u2014]/.test(md), false);
  assert.equal(/\/\s*10\b/.test(md), false);

  // 5. Pure helper & SSR rendering checks with mocked server deps
  let activeLocale: Locale = 'vi';
  const origLoad = (
    Module as unknown as {
      _load: (req: string, parent: unknown, isMain: boolean) => unknown;
    }
  )._load;

  const mockStats = {
    masterProductsCount: 1500,
    offersCount: 4000,
    reviewsCount: 25000,
    merchantsCount: 50,
    categoriesWithCounts: ALL_38_SLUGS.map((slug, idx) => ({
      id: `cat-${idx}`,
      slug,
      name: slug,
      routeHref: `/${slug}`,
      productCount: 100 - idx,
    })),
    recentReviewsSample: [],
  };

  (
    Module as unknown as {
      _load: (req: string, parent: unknown, isMain: boolean) => unknown;
    }
  )._load = function patchedLoad(
    req: string,
    parent: unknown,
    isMain: boolean
  ) {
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
            messages: fullMessages(locale as Locale) as unknown as Record<
              string,
              unknown
            >,
            namespace: namespace as never,
          }),
      };
    }
    if (req === '../components/page-shell') {
      return {
        __esModule: true,
        default: ({ children }: { children: React.ReactNode }) =>
          React.createElement('main', { id: 'main-content' }, children),
      };
    }
    if (req === '@/server/rate') {
      return {
        getCachedRatePlatformStats: async () => mockStats,
      };
    }
    return origLoad.call(this, req, parent, isMain);
  };

  try {
    const { default: NavbarDarkDynamic, buildNavbarCategoryMenuData } =
      await import('../../components/navbar/NavbarDarkDynamic');
    const { default: CategoriesPage, generateMetadata } =
      await import('../page');

    // Pure helper: all 38 categories populated
    const all38Links = ALL_38_SLUGS.map((slug) => ({
      id: slug,
      label: slug,
      href: `/${slug}`,
    }));
    const fullData = buildNavbarCategoryMenuData(all38Links, true);
    assert.equal(fullData.desktopPopular.length, 8);
    assert.equal(fullData.mobilePopular.length, 6);
    assert.deepEqual(
      fullData.mobilePopular.slice(0, 5).map((l) => l.id),
      ['smartphones', 'laptops', 'tablets', 'smartwatches', 'earbuds']
    );
    assert.deepEqual(
      fullData.groups.map((g) => g.id),
      [...LEADERBOARD_MACRO_GROUP_ORDER]
    );
    for (const group of fullData.groups) {
      assert.equal(
        group.allItems.length,
        group.totalCount,
        `group ${group.id} must retain allItems (${group.totalCount}) for grouped directory rendering (#4163)`
      );
      assert.ok(
        group.visibleItems.length <= 5,
        `group ${group.id} must show at most 5 links`
      );
      if (group.totalCount > 5) {
        assert.equal(group.visibleItems.length, 4);
        assert.equal(group.overflowCount, group.totalCount - 4);
      } else {
        assert.equal(group.overflowCount, 0);
      }
    }
    assert.equal(
      fullData.groups.reduce((sum, g) => sum + g.allItems.length, 0),
      38,
      'grouped directory allItems must cover all 38 canonical categories (#4163)'
    );
    assert.equal(fullData.totalCount, 38);
    assert.equal(fullData.showExactCount, true);

    // Pure helper: 5 core categories only (e.g. /faq)
    const core5Links = all38Links.slice(0, 5);
    const coreData = buildNavbarCategoryMenuData(core5Links, false);
    assert.equal(coreData.desktopPopular.length, 5);
    assert.equal(coreData.mobilePopular.length, 5);
    assert.equal(coreData.groups.length, 1);
    assert.equal(coreData.groups[0]?.id, 'tech');
    assert.equal(coreData.groups[0]?.visibleItems.length, 5);
    assert.equal(coreData.groups[0]?.overflowCount, 0);
    assert.equal(coreData.showExactCount, false);

    // Pure helper: hostile prototype keys must fall back cleanly
    const hostileData = buildNavbarCategoryMenuData(
      [
        { id: 'toString', label: 'Hostile', href: '/hostile' },
        { id: 'constructor', label: 'Hostile 2', href: '/hostile-2' },
      ],
      false
    );
    assert.equal(hostileData.groups.length, 1);
    assert.equal(hostileData.groups[0]?.id, 'realEstateLifestyle');
    assert.equal(hostileData.groups[0]?.visibleItems.length, 2);

    // Markdown renderer guards non-object input and zero-count fallback
    const { renderCategoriesDirectoryMarkdown } =
      await import('../../../../lib/markdown-view');
    const safeNullMd = renderCategoriesDirectoryMarkdown(null as never);
    assert.ok(safeNullMd.includes('No populated categories found.'));
    const zeroCountMd = renderCategoriesDirectoryMarkdown({
      locale: 'en',
      observedAt: '2026-12-13T00:00:00Z',
      categories: [
        {
          slug: 'smartphones',
          name: 'Smartphones',
          groupLabel: 'Tech & Electronics',
          productCount: 0,
        },
      ],
    });
    assert.ok(zeroCountMd.includes('Categories: 1'));
    assert.ok(!zeroCountMd.includes('Populated Categories: 1'));

    // NavbarDarkDynamic closed SSR HTML with all 38 populated categories stays tiny
    for (const locale of LOCALES) {
      const navHtml = renderWithIntl(
        locale,
        React.createElement(NavbarDarkDynamic, {
          links: [],
          populatedCategorySlugs: ALL_38_SLUGS,
        }),
        '/'
      );
      assert.ok(navHtml.includes('id="rate-nav-categories"'));
      assert.ok(navHtml.includes('aria-controls="rate-nav-categories"'));
      assert.ok(
        navHtml.includes('role="region"'),
        `${locale}: desktop categories panel must expose role="region" for W3C APG disclosure navigation`
      );
      assert.ok(
        !navHtml.includes('aria-haspopup='),
        `${locale}: W3C APG disclosure toggle must omit aria-haspopup="true" (which aliases menu)`
      );
      assert.ok(
        !navHtml.includes('rate-nav-mega-grid'),
        `${locale}: desktop mega menu content must not mount in closed SSR HTML`
      );
      assert.ok(
        navHtml.includes('rate-nav-mobile-categories'),
        `${locale}: mobile popular categories list must render in SSR`
      );
      assert.ok(
        navHtml.includes('aria-controls="rate-nav-mobile-groups"'),
        `${locale}: mobile drawer must render grouped directory disclosure toggle (#4163)`
      );
      const staticNavHtml = renderWithIntl(
        locale,
        React.createElement(NavbarDarkDynamic, {
          links: [],
        }),
        '/faq'
      );
      assert.ok(
        staticNavHtml.includes('aria-controls="rate-nav-mobile-groups"'),
        `${locale}: static routes without populatedCategorySlugs must still get full grouped category navigation (#4163)`
      );
      assert.ok(
        navHtml.includes('href="/categories"'),
        `${locale}: mobile drawer must link to /categories`
      );
      assert.ok(
        navHtml.includes(fullMessages(locale).rate.nav.merchants),
        `${locale}: navbar must render renamed merchants label`
      );
      // Mobile list must NOT dump all 38 categories (e.g. property-management is absent)
      assert.ok(
        !navHtml.includes('href="/property-management"'),
        `${locale}: closed SSR must not dump 38 flat links`
      );
      if (locale === 'vi') {
        const gz = zlib.gzipSync(navHtml).length;
        assert.ok(
          gz <= 3400,
          `NavbarDarkDynamic with 38 populated slugs SSR gzip (${gz} B) must stay ultra-compact`
        );
      }
    }

    // CategoriesPage metadata + SSR + JSON-LD across all 3 locales
    for (const locale of LOCALES) {
      activeLocale = locale;
      const meta = await generateMetadata({
        params: Promise.resolve({ locale }),
      });
      assert.equal(meta.alternates?.canonical, 'https://rate.vn/categories');
      assert.ok(
        typeof meta.title === 'string' && meta.title.length > 10,
        `${locale}: generateMetadata title must be populated`
      );
      assert.ok(
        typeof meta.description === 'string' && meta.description.length > 20,
        `${locale}: generateMetadata description must be populated`
      );
      assert.equal(
        (meta.twitter as { card?: string } | undefined)?.card,
        'summary_large_image'
      );

      const pageEl = await CategoriesPage({
        params: Promise.resolve({ locale }),
      });
      const html = renderWithIntl(locale, pageEl, '/categories');
      assert.ok(html.includes('data-testid="breadcrumb"'));
      assert.ok(html.includes('id="categories-search-input"'));
      assert.ok(html.includes('data-testid="categories-group-tech"'));
      assert.ok(html.includes('data-testid="categories-group-foodStays"'));
      assert.ok(html.includes('href="/smartphones"'));
      assert.ok(html.includes('href="/restaurants"'));
      assert.ok(
        html.includes('/img/category-icons.svg?v=1#category-icon-grid'),
        `${locale}: header kicker icon must use /img/category-icons.svg sprite`
      );
      assert.ok(
        html.includes('/img/category-icons.svg?v=1#category-icon-phone'),
        `${locale}: smartphone card icon must use /img/category-icons.svg sprite`
      );
      assert.ok(html.includes('py-[20px]!'));
      assert.ok(html.includes('class="p-[0px]!"'));
      if (locale === 'cs') {
        assert.ok(
          html.includes('4 kategorie'),
          'cs: foodStays (4 items) must use Czech few plural form'
        );
      }

      // Verify unified @graph JSON-LD (BreadcrumbList + CollectionPage + #1059 Summary ItemList)
      const jsonLdMatch = html.match(
        /<script type="application\/ld\+json"[^>]*>([\s\S]*?)<\/script>/
      );
      assert.ok(jsonLdMatch?.[1], `${locale}: must render JSON-LD script`);
      const ld = JSON.parse(jsonLdMatch[1]) as {
        '@context': string;
        '@graph': Array<Record<string, unknown>>;
      };
      assert.equal(ld['@context'], 'https://schema.org');
      const types = ld['@graph'].map((n) => n['@type']);
      assert.deepEqual(types, ['BreadcrumbList', 'CollectionPage', 'ItemList']);
      const itemList = ld['@graph'][2] as {
        numberOfItems: number;
        itemListElement: Array<Record<string, unknown>>;
      };
      assert.equal(itemList.numberOfItems, 38);
      for (const el of itemList.itemListElement) {
        assert.deepEqual(Object.keys(el).sort(), [
          '@type',
          'name',
          'position',
          'url',
        ]);
        assert.equal(el['@type'], 'ListItem');
      }
    }

    // /api/v1/rate/markdown?path=/categories returns HTTP 200 text/markdown
    const { GET: markdownGet } =
      await import('../../../api/v1/rate/markdown/route');
    const req = new NextRequest(
      'https://rate.vn/api/v1/rate/markdown?path=/categories&locale=en'
    );
    const res = await markdownGet(req);
    assert.equal(res.status, 200);
    assert.match(
      res.headers.get('content-type') ?? '',
      /^text\/markdown;\s*charset=utf-8/i
    );
    const body = await res.text();
    const bodyLines = body.split('\n');
    assert.ok(bodyLines.includes('Canonical URL: https://rate.vn/categories'));
    assert.ok(bodyLines.includes('Populated Categories: 38'));
    assert.ok(
      bodyLines.some(
        (line) =>
          line.startsWith('| ') &&
          line.endsWith(' | https://rate.vn/smartphones |')
      )
    );
  } finally {
    (
      Module as unknown as {
        _load: (req: string, parent: unknown, isMain: boolean) => unknown;
      }
    )._load = origLoad;
  }

  console.warn('✅ Categories Mega Menu & /categories Directory suite passed');
}

main().catch((err: unknown) => {
  console.error(err);
  process.exit(1);
});
