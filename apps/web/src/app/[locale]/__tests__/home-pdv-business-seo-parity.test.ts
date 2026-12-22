import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import Module from 'node:module';
import { dirname, join } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import type { Metadata } from 'next';
import { createTranslator } from 'next-intl';
import type { MasterProduct } from '@repo/shared-data';
import {
  MAX_DESCRIPTION_LENGTH,
  MAX_TITLE_LENGTH,
  OG_TRUTH_CARD_HEIGHT,
  OG_TRUTH_CARD_WIDTH,
  SHARE_IMAGE,
  SITE_URL,
  buildOgTruthCardImage,
  buildRobotsMetadata,
} from '@/lib/seo';
import {
  STATIC_PAGE_LAST_MODIFIED,
  staticPageLastModified,
} from '@/lib/static-page-lastmod';
import { staticEntries } from '../../sitemap';
import enMessages from '../../../../locales/en.json';
import viMessages from '../../../../locales/vi.json';

const testDir = dirname(fileURLToPath(import.meta.url));
const localeDir = join(testDir, '..');
const appDir = join(localeDir, '..');
const srcDir = join(appDir, '..');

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

function assertCleanCookieCanonical(
  meta: Metadata,
  expectedCanonical: string,
  label: string
): void {
  assert.equal(
    meta.alternates?.canonical,
    expectedCanonical,
    `${label}: canonical must be ${expectedCanonical}`
  );
  // DOS/Rate#765: cookie-negotiated locales share one URL, so pages must not
  // emit duplicate same-URL hreflang alternates.
  assert.equal(
    meta.alternates?.languages,
    undefined,
    `${label}: alternates.languages must be omitted`
  );
}

function assertOgAndTwitterParity(
  meta: Metadata,
  expected: {
    readonly locale: Locale;
    readonly canonical: string;
    readonly ogTitle?: string;
    readonly ogDescription?: string;
    readonly images?: readonly unknown[];
  },
  label: string
): void {
  assertCleanCookieCanonical(meta, expected.canonical, label);

  const title = typeof meta.title === 'string' ? meta.title : '';
  const description =
    typeof meta.description === 'string' ? meta.description : '';
  assert.ok(
    title.length > 0 && title.length <= MAX_TITLE_LENGTH,
    `${label}: meta.title length (${title.length}) must be in 1..${MAX_TITLE_LENGTH}: "${title}"`
  );
  assert.ok(
    description.length > 0 && description.length <= MAX_DESCRIPTION_LENGTH,
    `${label}: meta.description length (${description.length}) must be in 1..${MAX_DESCRIPTION_LENGTH}: "${description}"`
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
  assert.equal(typeof og.title, 'string', `${label}: og.title must be string`);
  assert.ok(
    (og.title as string).trim().length > 0,
    `${label}: og.title must be non-empty`
  );
  assert.equal(
    typeof og.description,
    'string',
    `${label}: og.description must be string`
  );
  assert.ok(
    (og.description as string).trim().length > 0,
    `${label}: og.description must be non-empty`
  );
  if (expected.ogTitle !== undefined) {
    assert.equal(og.title, expected.ogTitle, `${label}: og.title mismatch`);
  }
  if (expected.ogDescription !== undefined) {
    assert.equal(
      og.description,
      expected.ogDescription,
      `${label}: og.description mismatch`
    );
  }
  if (expected.images !== undefined) {
    assert.deepEqual(
      og.images,
      expected.images,
      `${label}: og.images mismatch`
    );
  }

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

  assertCleanMetadataStrings(meta, label);
}

function makeMasterProduct(
  overrides: Partial<MasterProduct> & { slug: string; name: string }
): MasterProduct {
  return {
    id: `prod-${overrides.slug}`,
    brand: 'Apple',
    model: overrides.name,
    model_key: overrides.slug,
    category_id: null,
    entity_type: 'product',
    status: 'published',
    min_price: 29_990_000,
    max_price: 34_990_000,
    merchant_count: 5,
    total_reviews: 42,
    authentic_review_count: 38,
    average_rating: 4.8,
    rating_score: 4.8,
    user_rating_weighted: 4.8,
    expert_rating: 9.2,
    images: [],
    colors: [],
    key_specs: {},
    specifications: {},
    metadata: { category_slug: 'smartphones' },
    updated_at: '2026-12-10T00:00:00Z',
    ...overrides,
  } as MasterProduct;
}

describe('Homepage, PDV, Business SEO parity & /rewards sitemap (DOS/Rate#4020)', () => {
  it('verifies source contracts across homepage, PDV, business profile, sitemap, and static-page-lastmod', () => {
    const homeSrc = readFileSync(join(localeDir, 'page.tsx'), 'utf8');
    assert.ok(
      homeSrc.includes("buildHreflangAlternates('/')"),
      "app/[locale]/page.tsx must use buildHreflangAlternates('/')"
    );
    assert.ok(
      homeSrc.includes('pageOpenGraph('),
      'app/[locale]/page.tsx must call pageOpenGraph('
    );
    assert.ok(
      homeSrc.includes('defaultTwitterCard('),
      'app/[locale]/page.tsx must call defaultTwitterCard('
    );

    const pdvSrc = readFileSync(
      join(localeDir, 'smartphones', '[slug]', 'page.tsx'),
      'utf8'
    );
    assert.ok(
      pdvSrc.includes('title: resolvedTwitterTitle ?? resolvedOgTitle'),
      'smartphones/[slug]/page.tsx must set explicit twitter.title fallback to resolvedOgTitle'
    );
    assert.ok(
      pdvSrc.includes('description: ogDescription'),
      'smartphones/[slug]/page.tsx must set explicit twitter.description to ogDescription'
    );

    const bizSrc = readFileSync(
      join(localeDir, 'businesses', '[slug]', 'page.tsx'),
      'utf8'
    );
    assert.ok(
      bizSrc.includes('...defaultTwitterCard(ogImage)'),
      'businesses/[slug]/page.tsx must spread defaultTwitterCard(ogImage)'
    );
    assert.match(
      bizSrc,
      /twitter:\s*\{\s*\.\.\.defaultTwitterCard\(ogImage\),\s*title,\s*description,\s*\}/s,
      'businesses/[slug]/page.tsx must set explicit twitter.title and twitter.description'
    );

    const sitemapSrc = readFileSync(join(appDir, 'sitemap.ts'), 'utf8');
    assert.ok(
      sitemapSrc.includes("path: '/rewards'"),
      'sitemap.ts must include /rewards in STATIC_PAGES'
    );

    const lastmodSrc = readFileSync(
      join(srcDir, 'lib', 'static-page-lastmod.ts'),
      'utf8'
    );
    assert.ok(
      lastmodSrc.includes("['/rewards', '2026-12-14']"),
      "static-page-lastmod.ts must include ['/rewards', '2026-12-14']"
    );
  });

  it('includes /rewards in staticEntries(null) and STATIC_PAGE_LAST_MODIFIED with stable date', () => {
    assert.equal(STATIC_PAGE_LAST_MODIFIED['/rewards'], '2026-12-14');
    const parsedDate = staticPageLastModified('/rewards');
    assert.ok(parsedDate instanceof Date);
    assert.equal(parsedDate.toISOString(), '2026-12-14T00:00:00.000Z');

    const entries = staticEntries(null);
    const rewardsEntry = entries.find(
      (entry) => new URL(entry.url).pathname === '/rewards'
    );
    assert.ok(rewardsEntry, 'staticEntries(null) must contain /rewards');
    assert.equal(rewardsEntry.url, `${SITE_URL}/rewards`);
    assert.equal(rewardsEntry.changeFrequency, 'weekly');
    assert.equal(rewardsEntry.priority, 0.78);
    assert.ok(rewardsEntry.lastModified instanceof Date);
    assert.equal(
      rewardsEntry.lastModified.toISOString(),
      '2026-12-14T00:00:00.000Z'
    );
  });

  it('produces complete OG + Twitter parity and clean cookie-only canonical across vi/en/cs for /, PDV, and /businesses/[slug]', async () => {
    const requestedLocales: string[] = [];

    const productsBySlug = new Map<string, MasterProduct>([
      [
        'iphone-16-pro-max-256gb',
        makeMasterProduct({
          slug: 'iphone-16-pro-max-256gb',
          name: 'iPhone 16 Pro Max 256GB',
          brand: 'Apple',
          min_price: 29_990_000,
          merchant_count: 6,
          metadata: { category_slug: 'smartphones' },
        }),
      ],
      [
        'pixel-9-pro-out-of-stock',
        makeMasterProduct({
          slug: 'pixel-9-pro-out-of-stock',
          name: 'Google Pixel 9 Pro',
          brand: 'Google',
          min_price: 0,
          max_price: 0,
          merchant_count: 0,
          metadata: { category_slug: 'smartphones' },
        }),
      ],
      [
        'highlands-coffee-ben-thanh',
        makeMasterProduct({
          slug: 'highlands-coffee-ben-thanh',
          name: 'Highlands Coffee Ben Thanh',
          brand: 'Highlands Coffee',
          entity_type: 'place',
          min_price: 45_000,
          max_price: 85_000,
          merchant_count: 0,
          authentic_review_count: 18,
          metadata: { category_slug: 'cafes' },
        }),
      ],
      [
        'the-gioi-di-dong',
        makeMasterProduct({
          slug: 'the-gioi-di-dong',
          name: 'The Gioi Di Dong',
          brand: 'MWG',
          entity_type: 'organization',
          min_price: 0,
          max_price: 0,
          merchant_count: 0,
          authentic_review_count: 120,
          metadata: { category_slug: 'chains' },
        }),
      ],
    ]);

    const businessesBySlug = new Map<
      string,
      {
        business: {
          id: string;
          slug: string;
          name: string;
          legal_name: string | null;
          primary_domain: string | null;
          website_url: string | null;
          description: string | null;
          logo_url: string | null;
          country_code: string;
          primary_type: string;
          business_roles: string[];
          domain_verified_at: string | null;
        };
        listings: readonly unknown[];
      }
    >([
      [
        'cellphones-com-vn',
        {
          business: {
            id: 'biz-1',
            slug: 'cellphones-com-vn',
            name: 'CellphoneS',
            legal_name: 'CellphoneS Retail JSC',
            primary_domain: 'cellphones.com.vn',
            website_url: 'https://cellphones.com.vn',
            description:
              'Authorized electronics retailer in Vietnam with transparent pricing and verified buyer feedback.',
            logo_url: null,
            country_code: 'VN',
            primary_type: 'retailer',
            business_roles: ['retailer'],
            domain_verified_at: '2026-10-01T00:00:00Z',
          },
          listings: [],
        },
      ],
      [
        'fallback-desc-corp',
        {
          business: {
            id: 'biz-2',
            slug: 'fallback-desc-corp',
            name: 'Fallback Corp',
            legal_name: null,
            primary_domain: 'fallback.example.vn',
            website_url: 'https://fallback.example.vn',
            description: null,
            logo_url: null,
            country_code: 'VN',
            primary_type: 'brand',
            business_roles: ['brand'],
            domain_verified_at: null,
          },
          listings: [],
        },
      ],
    ]);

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
        req === './components/page-shell' ||
        req === '../../components/page-shell' ||
        req.endsWith('/components/page-shell') ||
        (req.startsWith('@/components/') &&
          req !== '@/components/business/business-labels')
      ) {
        return noopProxyModule;
      }
      if (req === '@/server/rate/item-route') {
        return {
          getCachedCategorySlugById: async () => new Map<string, string>(),
          resolveItemRoute: async () => null,
        };
      }
      if (req === '@/server/rate/item-page') {
        return {
          itemSizePanelBytes: () => 0,
          loadItemPageContext: async () => null,
          pickRenderedSize: () => null,
        };
      }
      if (req === '@/server/rate/place-photo-bridge-loader') {
        return {
          loadPlacePhotoBridge: async () => null,
        };
      }
      if (req === '@/server/rate/businesses') {
        return {
          getPublicBusinessDetail: async (slug: string) =>
            businessesBySlug.get(slug) ?? null,
          getPublicBusinessDetailResult: async (slug: string) => {
            const detail = businessesBySlug.get(slug);
            return detail ? { status: 'ok', detail } : { status: 'not_found' };
          },
          getPublicBusinessOrganizationRating: async () => null,
          getPublicBusinessOrganizationRatingResult: async () => ({
            rating: null,
            degraded: false,
          }),
        };
      }
      if (req === '@/server/rate') {
        return {
          getCachedHomeExpertMasterProducts: async () => [],
          getCachedMasterPlaceDetailsBatch: async () => new Map(),
          getCachedMasterProducts: async () => [],
          getCachedMerchantsList: async () => [],
          getCachedRatePlatformStats: async () => ({
            masterProductsCount: 0,
            priceObservationsCount: 0,
            authenticRatioPct: 0,
            merchantsCount: 0,
            totalReviewsCount: 0,
            categoriesWithCounts: [],
          }),
          getCrossPlatformDealRadar: async () => null,
          groupCatalogRowsByItem: async (rows: unknown[]) => rows,
          getCachedPopulatedCategorySlugs: async () => ['smartphones', 'cafes'],
          getCachedMasterProductBySlug: async (slug: string) =>
            productsBySlug.get(slug) ?? null,
          getCachedMasterProductOffers: async () => [],
          getCachedMasterPlaceDetail: async (productId: string) =>
            productId === 'prod-highlands-coffee-ben-thanh'
              ? {
                  district_code: 'quan-1',
                  province_code: 'ho-chi-minh',
                  price_min: 45_000,
                  price_unit: null,
                }
              : null,
          getCachedChainBranches: async () => ({ items: [], total: 0 }),
          getCachedMasterProductExpertCitations: async () => [],
          getCachedItemRelations: async () => ({ outgoing: [], incoming: [] }),
          getCachedPublishedMasterProductCategory: async () => null,
          getCachedMasterProductPoints: async () => [],
          getCachedMasterProductPriceHistory: async () => null,
          getCachedPlaceBranchSiblings: async () => [],
          getCachedMasterProductReviewsPage: async () => ({
            reviews: [],
            total: 0,
          }),
          getCachedMasterProductReviewStarCounts: async () => ({}),
          getCachedMasterProductReviewSummary: async () => null,
          getCachedMasterProductSiblings: async () => [],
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
      const [homeMod, pdvMod, bizMod] = await Promise.all([
        import('../page'),
        import('../smartphones/[slug]/page'),
        import('../businesses/[slug]/page'),
      ]);

      // 1. Homepage (/) across vi, en, cs
      for (const locale of LOCALES) {
        const seoMsgs = (
          MESSAGES_BY_LOCALE[locale].rate as Record<string, unknown>
        ).seo as Record<string, string>;
        const meta = await homeMod.generateMetadata({
          params: Promise.resolve({ locale }),
        });
        assertOgAndTwitterParity(
          meta,
          {
            locale,
            canonical: SITE_URL,
            ogTitle: seoMsgs.siteTitle,
            ogDescription: seoMsgs.siteDescription,
            images: [SHARE_IMAGE],
          },
          `homepage (${locale})`
        );
      }

      // Homepage normalizes unknown/region-tagged/hostile locales before getTranslations.
      for (const [rawLocale, expectedLocale] of [
        ['fr', 'vi'],
        ['EN-US', 'en'],
        ['cs_CZ', 'vi'],
        ['__proto__', 'vi'],
        ['', 'vi'],
      ] as const) {
        requestedLocales.length = 0;
        const seoMsgs = (
          MESSAGES_BY_LOCALE[expectedLocale].rate as Record<string, unknown>
        ).seo as Record<string, string>;
        const meta = await homeMod.generateMetadata({
          params: Promise.resolve({ locale: rawLocale }),
        });
        assert.deepEqual(
          requestedLocales,
          [`rate.seo:${expectedLocale}`],
          `homepage raw locale "${rawLocale}" must normalize to "${expectedLocale}"`
        );
        assertOgAndTwitterParity(
          meta,
          {
            locale: expectedLocale,
            canonical: SITE_URL,
            ogTitle: seoMsgs.siteTitle,
            ogDescription: seoMsgs.siteDescription,
            images: [SHARE_IMAGE],
          },
          `homepage (raw="${rawLocale}" -> ${expectedLocale})`
        );
      }

      // 2. PDV (generateCategoryProductMetadata) across retail, no-stock, place, and chain in vi/en/cs
      const pdvCases = [
        {
          slug: 'iphone-16-pro-max-256gb',
          basePath: '/smartphones',
          label: 'pdv-retail',
          alt: 'iPhone 16 Pro Max 256GB',
        },
        {
          slug: 'pixel-9-pro-out-of-stock',
          basePath: '/smartphones',
          label: 'pdv-no-stock',
          alt: 'Google Pixel 9 Pro',
        },
        {
          slug: 'highlands-coffee-ben-thanh',
          basePath: '/cafes',
          label: 'pdv-place',
          alt: 'Highlands Coffee Ben Thanh',
        },
        {
          slug: 'the-gioi-di-dong',
          basePath: '/chains',
          label: 'pdv-chain',
          alt: 'The Gioi Di Dong',
        },
      ] as const;

      for (const locale of LOCALES) {
        for (const c of pdvCases) {
          const meta = await pdvMod.generateCategoryProductMetadata(
            Promise.resolve({ locale, slug: c.slug }),
            c.basePath
          );
          const expectedImage = buildOgTruthCardImage({
            type: 'product',
            slug: c.slug,
            locale,
            alt: c.alt,
          });
          assertOgAndTwitterParity(
            meta,
            {
              locale,
              canonical: `${SITE_URL}${c.basePath}/${c.slug}`,
              images: [expectedImage],
            },
            `${c.label} (${locale})`
          );
        }
      }

      // PDV normalizes region-tagged / unknown locales cleanly.
      requestedLocales.length = 0;
      const pdvNormalized = await pdvMod.generateCategoryProductMetadata(
        Promise.resolve({ locale: 'EN-US', slug: 'iphone-16-pro-max-256gb' }),
        '/smartphones'
      );
      assert.deepEqual(requestedLocales, ['productDetail:en']);
      assertOgAndTwitterParity(
        pdvNormalized,
        {
          locale: 'en',
          canonical: `${SITE_URL}/smartphones/iphone-16-pro-max-256gb`,
        },
        'pdv-retail (raw="EN-US" -> en)'
      );

      // 3. Business Profile (/businesses/[slug]) across vi/en/cs (explicit & fallback descriptions)
      for (const locale of LOCALES) {
        for (const bizSlug of [
          'cellphones-com-vn',
          'fallback-desc-corp',
        ] as const) {
          const meta = await bizMod.generateMetadata({
            params: Promise.resolve({ locale, slug: bizSlug }),
          });
          const expectedTitle =
            typeof meta.title === 'string' ? meta.title : '';
          const expectedDescription =
            typeof meta.description === 'string' ? meta.description : '';
          const expectedImage = {
            url: `${SITE_URL}/api/v1/rate/og?type=business&slug=${bizSlug}&locale=${locale}`,
            width: OG_TRUTH_CARD_WIDTH,
            height: OG_TRUTH_CARD_HEIGHT,
            type: 'image/png',
            alt: expectedTitle,
          };
          assertOgAndTwitterParity(
            meta,
            {
              locale,
              canonical: `${SITE_URL}/businesses/${bizSlug}`,
              ogTitle: expectedTitle,
              ogDescription: expectedDescription,
              images: [expectedImage],
            },
            `business:${bizSlug} (${locale})`
          );
          assert.deepEqual(
            meta.robots,
            buildRobotsMetadata(),
            `business:${bizSlug} (${locale}): robots must match buildRobotsMetadata()`
          );
        }
      }

      // Business profile normalizes region-tagged / unknown locales cleanly.
      const bizNormalized = await bizMod.generateMetadata({
        params: Promise.resolve({
          locale: 'cs_CZ',
          slug: 'cellphones-com-vn',
        }),
      });
      assertOgAndTwitterParity(
        bizNormalized,
        {
          locale: 'vi',
          canonical: `${SITE_URL}/businesses/cellphones-com-vn`,
        },
        'business:cellphones-com-vn (raw="cs_CZ" -> vi)'
      );
    } finally {
      mod._load = origLoad;
    }
  });
});
