import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import Module from 'node:module';
import { dirname, join, resolve } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { NextIntlClientProvider, createTranslator } from 'next-intl';
import type {
  PublicBusinessListing,
  PublicBusinessProfile,
} from '@/lib/business-directory';
import {
  buildBusinessDetailJsonLd,
  type BusinessProfilePageJsonLdNode,
} from '@/lib/business-seo';
import { SITE_URL } from '@/lib/seo';
import BusinessListingsExplorer, {
  type PublicBusinessListingWithMeta,
} from '@/components/business/BusinessListingsExplorer';

const here = dirname(fileURLToPath(import.meta.url));
const webSrcDir = resolve(here, '../../..');
const localesDir = join(here, '../../../../locales');

const LOCALES = ['vi', 'en'] as const;
type Locale = (typeof LOCALES)[number];

const RAW_MESSAGES: Record<Locale, Record<string, unknown>> = {
  vi: JSON.parse(readFileSync(join(localesDir, 'vi.json'), 'utf8')) as Record<
    string,
    unknown
  >,
  en: JSON.parse(readFileSync(join(localesDir, 'en.json'), 'utf8')) as Record<
    string,
    unknown
  >,
};

const STAR_RATING_MESSAGES = {
  starRating: {
    empty: 'No reviews yet',
    expertLabel: 'Expert',
    aria: '{value} out of 5 stars',
    ariaWithCount: '{value} out of 5 stars, {countText} reviews',
  },
};

const IntlProvider = NextIntlClientProvider as unknown as React.ComponentType<{
  readonly locale: string;
  readonly timeZone: string;
  readonly messages: Record<string, unknown>;
  readonly children?: React.ReactNode;
}>;

function readSrc(relPath: string): string {
  return readFileSync(join(webSrcDir, relPath), 'utf8');
}

function extractJsonLdPayloads(html: string): Array<Record<string, unknown>> {
  const out: Array<Record<string, unknown>> = [];
  const re =
    /<script[^>]*type="application\/ld\+json"[^>]*>([\s\S]*?)<\/script>/g;
  for (const match of html.matchAll(re)) {
    const raw = match[1]?.trim();
    if (raw) {
      out.push(JSON.parse(raw) as Record<string, unknown>);
    }
  }
  return out;
}

function makeBusiness(
  overrides: Partial<PublicBusinessProfile> = {}
): PublicBusinessProfile {
  return {
    id: '11111111-1111-4111-8111-111111114791',
    slug: 'cellphones-com-vn',
    name: 'CellphoneS Vietnam',
    legal_name: 'CellphoneS Retail JSC',
    primary_type: 'seller',
    business_roles: ['seller', 'distributor'],
    country_code: 'VN',
    website_url: 'https://cellphones.com.vn',
    primary_domain: 'cellphones.com.vn',
    additional_domains: [],
    logo_url: 'https://cellphones.com.vn/logo.png',
    description:
      'Authorized electronics retailer and warranty network across Vietnam.',
    verification_status: 'verified',
    domain_verified_at: '2026-12-01T00:00:00.000Z',
    verified_at: '2026-12-01T00:00:00.000Z',
    approved_listing_count: 1,
    created_at: '2026-12-01T00:00:00.000Z',
    updated_at: '2026-12-10T00:00:00.000Z',
    ...overrides,
  };
}

function makeListing(
  overrides: Partial<PublicBusinessListingWithMeta> = {}
): PublicBusinessListingWithMeta {
  return {
    id: '22222222-2222-4222-8222-222222224791',
    business_id: '11111111-1111-4111-8111-111111114791',
    item_id: '33333333-3333-4333-8333-333333334791',
    master_product_id: null,
    merchant_id: null,
    listing_kind: 'product',
    relationship_role: 'authorized_seller',
    title: 'iPhone 16 Pro Max 256GB',
    category_slug: 'smartphones',
    summary: 'Official VN/A flagship smartphone',
    website_url: 'https://cellphones.com.vn/iphone-16-pro-max',
    address: '123 Nguyen Hue',
    province: 'TP.HCM',
    price_vnd: 29_990_000,
    status: 'approved',
    item_slug: 'iphone-16-pro-max-256gb',
    item_name: 'iPhone 16 Pro Max 256GB',
    item_entity_type: 'product',
    item_category_slug: 'smartphones',
    item_thumbnail: null,
    average_rating: 4.8,
    user_rating_weighted: 4.8,
    authentic_review_count: 42,
    total_reviews: 45,
    min_price: 28_990_000,
    public_href: '/smartphones/iphone-16-pro-max-256gb',
    created_at: '2026-12-05T00:00:00.000Z',
    updated_at: '2026-12-10T00:00:00.000Z',
    ...overrides,
  };
}

describe('Wave 105: /businesses, /businesses/[slug], and /categories Speakable, visible breadcrumbs, and 44px mobile touch targets (DOS/Rate#4791)', () => {
  it('renders /businesses visible breadcrumb with 44px mobile link and CollectionPage SpeakableSpecification', async () => {
    const mod = Module as unknown as {
      _load: (req: string, parent: unknown, isMain: boolean) => unknown;
    };
    const origLoad = mod._load;

    mod._load = function patchedLoad(
      req: string,
      parent: unknown,
      isMain: boolean
    ) {
      if (req.endsWith('.css')) return {};
      if (req === 'next-intl/server') {
        return {
          setRequestLocale: () => {},
          getTranslations: async () => (key: string) => key,
        };
      }
      if (req === '@/components/elementary/IntentLink') {
        return {
          __esModule: true,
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
      if (req === '../components/page-shell') {
        return {
          __esModule: true,
          default: ({ children }: { children?: React.ReactNode }) =>
            React.createElement('main', null, children),
        };
      }
      if (req === '@/components/business/LazyBusinessDirectoryView') {
        return {
          __esModule: true,
          default: ({ ssrFallback }: { ssrFallback?: React.ReactNode }) =>
            React.createElement(React.Fragment, null, ssrFallback),
        };
      }
      if (req === '@/server/rate') {
        return {
          getCachedPopulatedCategorySlugs: async () => ['smartphones'],
        };
      }
      if (req === '@/server/rate/businesses') {
        return {
          listPublicBusinesses: async () => ({
            businesses: [makeBusiness()],
            total: 1,
          }),
        };
      }
      return origLoad.call(this, req, parent, isMain);
    };

    try {
      const bizPageModPath = '../businesses/page?test4791_businesses=1';
      const bizPageMod = (await import(bizPageModPath)) as {
        default: (props: {
          params: Promise<{ locale: string }>;
          searchParams?: Promise<Record<string, string | string[] | undefined>>;
        }) => Promise<React.ReactElement>;
      };

      for (const [locale, expected] of [
        [
          'vi',
          {
            ariaLabel: 'Đường dẫn',
            home: 'Trang chủ',
            current: 'Danh bạ Doanh nghiệp',
          },
        ],
        [
          'en',
          {
            ariaLabel: 'Breadcrumb',
            home: 'Home',
            current: 'Business Directory',
          },
        ],
      ] as const) {
        const html = renderToStaticMarkup(
          await bizPageMod.default({
            params: Promise.resolve({ locale }),
          })
        );

        assert.match(
          html,
          new RegExp(
            `<nav[^>]*aria-label="${expected.ariaLabel}"[^>]*data-testid="breadcrumb"`
          ),
          `/businesses (${locale}): must render visible breadcrumb nav`
        );
        assert.match(
          html,
          new RegExp(
            `<a[^>]*href="/"[^>]*class="[^"]*inline-flex min-h-\\[44px\\] items-center[^"]*sm:min-h-\\[24px\\] lg:min-h-0[^"]*"[^>]*>${expected.home}</a>`
          ),
          `/businesses (${locale}): home breadcrumb link must meet 44px mobile and 24px tablet touch targets with lg:min-h-0`
        );
        assert.match(
          html,
          new RegExp(
            `<li[^>]*aria-current="page"[^>]*>${expected.current}</li>`
          ),
          `/businesses (${locale}): current breadcrumb item must match BreadcrumbList JSON-LD`
        );

        const payloads = extractJsonLdPayloads(html);
        assert.equal(payloads.length, 1);
        const graph = payloads[0]!['@graph'] as Array<Record<string, unknown>>;
        const collection = graph.find((n) => n['@type'] === 'CollectionPage');
        assert.ok(
          collection,
          `/businesses (${locale}): missing CollectionPage`
        );
        assert.deepEqual(collection.speakable, {
          '@type': 'SpeakableSpecification',
          cssSelector: ['h1'],
        });
      }
    } finally {
      mod._load = origLoad;
    }
  });

  it('emits ProfilePage SpeakableSpecification in business-seo.ts and renders visible 3-step breadcrumb + 44px controls on /businesses/[slug]', async () => {
    const bizWithDesc = makeBusiness();
    const bizWithoutDesc = makeBusiness({ description: null });

    const withDescGraph = buildBusinessDetailJsonLd({
      business: bizWithDesc,
      listings: [makeListing() as PublicBusinessListing],
      locale: 'en',
      homeLabel: 'Home',
      directoryLabel: 'Business Directory',
    });
    const withDescPage = withDescGraph['@graph'].find(
      (n) => n['@type'] === 'ProfilePage'
    ) as BusinessProfilePageJsonLdNode;
    assert.deepEqual(withDescPage.speakable, {
      '@type': 'SpeakableSpecification',
      cssSelector: ['h1', '[data-testid="business-profile-description"]'],
    });

    const withoutDescGraph = buildBusinessDetailJsonLd({
      business: bizWithoutDesc,
      listings: [],
      locale: 'vi',
      homeLabel: 'Trang chủ',
      directoryLabel: 'Danh bạ Doanh nghiệp',
    });
    const withoutDescPage = withoutDescGraph['@graph'].find(
      (n) => n['@type'] === 'ProfilePage'
    ) as BusinessProfilePageJsonLdNode;
    assert.deepEqual(withoutDescPage.speakable, {
      '@type': 'SpeakableSpecification',
      cssSelector: ['h1'],
    });

    const mod = Module as unknown as {
      _load: (req: string, parent: unknown, isMain: boolean) => unknown;
    };
    const origLoad = mod._load;

    mod._load = function patchedLoad(
      req: string,
      parent: unknown,
      isMain: boolean
    ) {
      if (req.endsWith('.css')) return {};
      if (req === 'next/navigation') {
        return {
          notFound: () => {
            throw new Error('NEXT_NOT_FOUND');
          },
        };
      }
      if (req === 'next-intl/server') {
        return {
          setRequestLocale: () => {},
          getTranslations: async () => (key: string) => key,
        };
      }
      if (req === '@/lib/navigation') {
        return {
          Link: ({
            href,
            prefetch: _prefetch,
            children,
            ...rest
          }: {
            href: string;
            prefetch?: boolean | null;
            children?: React.ReactNode;
          }) => React.createElement('a', { href, ...rest }, children),
        };
      }
      if (req === '@/components/elementary/IntentLink') {
        return {
          __esModule: true,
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
      if (req === '../../components/page-shell') {
        return {
          __esModule: true,
          default: ({ children }: { children?: React.ReactNode }) =>
            React.createElement('main', null, children),
        };
      }
      if (req === '@/components/elementary/ScrollReadingProgress') {
        return { __esModule: true, default: () => null };
      }
      if (req === '@/components/business/BusinessLogoImage') {
        return { __esModule: true, default: () => null };
      }
      if (req === '@/components/elementary/StarRating') {
        return { __esModule: true, default: () => null };
      }
      if (req === '@/components/elementary/ExpertStarRating') {
        return { __esModule: true, default: () => null };
      }
      if (req === '@/server/rate') {
        return {
          getCachedPopulatedCategorySlugs: async () => ['smartphones'],
        };
      }
      if (req === '@/server/rate/businesses') {
        return {
          getPublicBusinessDetailResult: async () => ({
            status: 'ok',
            degraded: false,
            detail: {
              business: bizWithDesc,
              listings: [makeListing()],
            },
          }),
          getPublicBusinessOrganizationRatingResult: async () => ({
            rating: null,
            degraded: false,
          }),
        };
      }
      return origLoad.call(this, req, parent, isMain);
    };

    try {
      const detailPageModPath =
        '../businesses/[slug]/page?test4791_biz_detail=1';
      const detailPageMod = (await import(detailPageModPath)) as {
        default: (props: {
          params: Promise<{ locale: string; slug: string }>;
        }) => Promise<React.ReactElement>;
      };

      const html = renderToStaticMarkup(
        React.createElement(
          IntlProvider,
          {
            locale: 'en',
            timeZone: 'UTC',
            messages: RAW_MESSAGES.en,
          },
          await detailPageMod.default({
            params: Promise.resolve({
              locale: 'en',
              slug: 'cellphones-com-vn',
            }),
          })
        )
      );

      assert.match(
        html,
        /<nav[^>]*aria-label="Breadcrumb"[^>]*data-testid="breadcrumb"/
      );
      assert.match(
        html,
        /<a[^>]*href="\/"[^>]*class="[^"]*inline-flex min-h-\[44px\] items-center[^"]*sm:min-h-\[24px\] lg:min-h-0[^"]*"[^>]*>Home<\/a>/
      );
      assert.match(
        html,
        /<a[^>]*href="\/businesses"[^>]*class="[^"]*inline-flex min-h-\[44px\] items-center[^"]*sm:min-h-\[24px\] lg:min-h-0[^"]*"[^>]*>Business Directory<\/a>/
      );
      assert.match(
        html,
        /<li[^>]*aria-current="page"[^>]*>CellphoneS Vietnam<\/li>/
      );
      assert.match(html, /data-testid="business-profile-description"/);

      // Verify ProfilePage JSON-LD Speakable matches visible DOM selectors
      const payloads = extractJsonLdPayloads(html);
      assert.equal(payloads.length, 1);
      const graph = payloads[0]!['@graph'] as Array<Record<string, unknown>>;
      const profileNode = graph.find((n) => n['@type'] === 'ProfilePage');
      assert.deepEqual(profileNode?.speakable, {
        '@type': 'SpeakableSpecification',
        cssSelector: ['h1', '[data-testid="business-profile-description"]'],
      });

      // Verify 44px mobile touch targets on primary domain link, owner CTA, and SSR facade controls
      assert.match(
        html,
        /class="[^"]*min-h-\[44px\][^"]*sm:min-h-0[^"]*"[^>]*data-testid="business-primary-domain-link"/
      );
      const ownerCtaAnchor = html.match(
        /<a\b[^>]*href="\/business"[^>]*>/
      )?.[0];
      assert.ok(ownerCtaAnchor, 'missing /business owner CTA anchor');
      assert.match(ownerCtaAnchor, /data-slot="button"/);
      assert.match(
        ownerCtaAnchor,
        /class="[^"]*min-h-\[44px\][^"]*sm:min-h-9[^"]*"/
      );
      assert.match(
        html,
        /class="[^"]*min-h-\[44px\][^"]*sm:h-10 sm:min-h-10[^"]*"[^>]*data-testid="business-listings-search-submit"/
      );
      assert.match(
        html,
        /class="[^"]*min-h-\[44px\][^"]*sm:min-h-9[^"]*"[^>]*data-testid="business-listings-role-all"/
      );
      assert.match(
        html,
        /class="[^"]*min-h-\[44px\][^"]*sm:min-h-9[^"]*"[^>]*data-testid="business-listings-kind-all"/
      );
      assert.match(
        html,
        /class="[^"]*min-h-\[44px\][^"]*sm:min-h-9[^"]*"[^>]*data-testid="business-listings-sort-newest"/
      );

      // Verify BusinessListingsExplorer client controls (including clear-search and reset buttons)
      const explorerWithQueryHtml = renderToStaticMarkup(
        React.createElement(
          IntlProvider,
          {
            locale: 'en',
            timeZone: 'UTC',
            messages: STAR_RATING_MESSAGES,
          },
          React.createElement(BusinessListingsExplorer, {
            locale: 'en',
            businessSlug: 'cellphones-com-vn',
            listings: [makeListing()],
            initialSearch: '?q=no-match-4791',
          })
        )
      );
      assert.match(
        explorerWithQueryHtml,
        /class="[^"]*min-h-\[44px\] min-w-\[44px\][^"]*sm:h-7 sm:w-7 sm:min-h-0 sm:min-w-0[^"]*"[^>]*data-testid="business-listings-clear-search"/
      );
      assert.match(
        explorerWithQueryHtml,
        /class="[^"]*min-h-\[44px\][^"]*sm:min-h-9[^"]*"[^>]*data-testid="business-listings-reset-filters"/
      );
      assert.match(
        explorerWithQueryHtml,
        /class="[^"]*min-h-\[44px\][^"]*sm:min-h-9[^"]*"[^>]*data-testid="business-listings-empty-reset"/
      );
    } finally {
      mod._load = origLoad;
    }
  });

  it('emits CollectionPage SpeakableSpecification and raises breadcrumb, search input, clear button, and empty-state reset to >= 44px on /categories', async () => {
    const mod = Module as unknown as {
      _extensions?: Record<string, (m: { exports: unknown }) => void>;
      _load: (req: string, parent: unknown, isMain: boolean) => unknown;
    };
    const cssProxy = new Proxy(
      {},
      { get: (_target, prop) => (typeof prop === 'string' ? prop : '') }
    );
    const origLoad = mod._load;
    const origCssExt = mod._extensions?.['.css'];
    if (mod._extensions && !mod._extensions['.css']) {
      mod._extensions['.css'] = (m) => {
        m.exports = cssProxy;
      };
    }

    mod._load = function patchedLoad(
      req: string,
      parent: unknown,
      isMain: boolean
    ) {
      if (req.endsWith('.css')) {
        return { __esModule: true, default: cssProxy };
      }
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
              messages: RAW_MESSAGES[safeLocale],
              namespace: namespace as never,
            });
          },
        };
      }
      if (req === '@/lib/navigation') {
        return {
          Link: ({
            href,
            prefetch: _prefetch,
            children,
            ...rest
          }: {
            href: string;
            prefetch?: boolean | null;
            children?: React.ReactNode;
          }) => React.createElement('a', { href, ...rest }, children),
        };
      }
      if (req === '@/components/elementary/IntentLink') {
        return {
          __esModule: true,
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
      if (req === '../components/page-shell') {
        return {
          __esModule: true,
          default: ({ children }: { children?: React.ReactNode }) =>
            React.createElement('main', null, children),
        };
      }
      if (req === '@/server/rate') {
        return {
          getCachedRatePlatformStats: async () => ({
            categoriesWithCounts: [
              { slug: 'smartphones', productCount: 42 },
              { slug: 'laptops', productCount: 18 },
            ],
          }),
        };
      }
      return origLoad.call(this, req, parent, isMain);
    };

    try {
      const categoriesPageModPath = '../categories/page?test4791_categories=1';
      const categoriesPageMod = (await import(categoriesPageModPath)) as {
        default: (props: {
          params: Promise<{ locale: string }>;
        }) => Promise<React.ReactElement>;
      };

      for (const locale of LOCALES) {
        const html = renderToStaticMarkup(
          React.createElement(
            IntlProvider,
            {
              locale,
              timeZone: 'UTC',
              messages: RAW_MESSAGES[locale],
            },
            await categoriesPageMod.default({
              params: Promise.resolve({ locale }),
            })
          )
        );

        assert.match(
          html,
          /<a[^>]*href="\/"[^>]*class="[^"]*inline-flex min-h-\[44px\] items-center[^"]*sm:min-h-\[24px\] lg:min-h-0[^"]*"/
        );
        assert.doesNotMatch(
          html,
          /<a[^>]*href="\/"[^>]*class="(?:[^"]*\s)?(?:min-h-\[24px\]|sm:min-h-0)(?=[\s"])/,
          `/categories (${locale}): must not leave unprefixed min-h-[24px] or sm:min-h-0 on breadcrumb touch target`
        );
        assert.match(html, /data-testid="categories-hero-subtitle"/);

        const payloads = extractJsonLdPayloads(html);
        assert.equal(payloads.length, 1);
        const graph = payloads[0]!['@graph'] as Array<Record<string, unknown>>;
        const collection = graph.find((n) => n['@type'] === 'CollectionPage');
        assert.ok(
          collection,
          `/categories (${locale}): missing CollectionPage`
        );
        assert.equal(collection.url, `${SITE_URL}/categories`);
        assert.deepEqual(collection.isPartOf, {
          '@type': 'WebSite',
          '@id': `${SITE_URL}/#website`,
          name: 'Rate',
          url: SITE_URL,
        });
        assert.deepEqual(collection.publisher, {
          '@type': 'Organization',
          '@id': `${SITE_URL}/#organization`,
          name: 'Rate',
          url: SITE_URL,
        });
        assert.deepEqual(collection.speakable, {
          '@type': 'SpeakableSpecification',
          cssSelector: ['h1', '[data-testid="categories-hero-subtitle"]'],
        });
      }
    } finally {
      mod._load = origLoad;
      if (mod._extensions && !origCssExt) {
        delete mod._extensions['.css'];
      }
    }

    // Source contracts for clear-search button and empty-state reset parity
    const clientSrc = readSrc(
      'components/categories/CategoriesDirectoryClient.tsx'
    );
    const facadeSrc = readSrc(
      'components/categories/CategoriesDirectorySsrFacade.tsx'
    );
    assert.match(
      clientSrc,
      /min-h-\[44px\] min-w-\[44px\][^"]*sm:right-\[8px\] sm:h-\[28px\] sm:w-\[28px\] sm:min-h-0 sm:min-w-0/
    );
    assert.match(
      clientSrc,
      /<Button[\s\S]*?size="sm"[\s\S]*?className="min-h-\[44px\] sm:min-h-9"[\s\S]*?data-categories-reset="true"/
    );
    assert.match(
      facadeSrc,
      /<Button[\s\S]*?size="sm"[\s\S]*?className="min-h-\[44px\] sm:min-h-9"[\s\S]*?data-categories-reset="true"/
    );
  });

  it('preserves strict ASCII dashes, 5-star ratings, and brand hygiene across all #4791 scoped files', () => {
    const scopedFiles = [
      'app/[locale]/businesses/page.tsx',
      'app/[locale]/businesses/[slug]/page.tsx',
      'components/business/BusinessListingsExplorer.tsx',
      'lib/business-seo.ts',
      'app/[locale]/categories/page.tsx',
      'components/categories/CategoriesDirectoryClient.tsx',
      'components/categories/CategoriesDirectorySsrFacade.tsx',
    ];
    for (const rel of scopedFiles) {
      const src = readSrc(rel);
      assert.equal(
        /[\u2013\u2014]|&[mn]dash;/i.test(src),
        false,
        `${rel} must contain zero em-dashes, en-dashes, or HTML dash entities`
      );
      assert.equal(
        /\bDOS Labs\b/i.test(src),
        false,
        `${rel} must not contain DOS Labs`
      );
    }
  });
});
