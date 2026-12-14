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
  buildRobotsMetadata,
} from '@/lib/seo';
import csMessages from '../../../../locales/cs.json';
import enMessages from '../../../../locales/en.json';
import viMessages from '../../../../locales/vi.json';

const testDir = dirname(fileURLToPath(import.meta.url));
const localeDir = join(testDir, '..');
const webRootDir = join(localeDir, '..', '..', '..');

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

interface TrustPageSpec {
  readonly file: string;
  readonly path: string;
  readonly titleKey: string;
  readonly descKey: string;
}

const TRUST_PAGES: readonly TrustPageSpec[] = [
  {
    file: 'about-us/page.tsx',
    path: '/about-us',
    titleKey: 'aboutSeoTitle',
    descKey: 'aboutSeoDesc',
  },
  {
    file: 'faq/page.tsx',
    path: '/faq',
    titleKey: 'faqSeoTitle',
    descKey: 'faqSeoDesc',
  },
  {
    file: 'contact-us/page.tsx',
    path: '/contact-us',
    titleKey: 'contactSeoTitle',
    descKey: 'contactSeoDesc',
  },
  {
    file: 'privacy-policy/page.tsx',
    path: '/privacy-policy',
    titleKey: 'privacySeoTitle',
    descKey: 'privacySeoDesc',
  },
  {
    file: 'terms/page.tsx',
    path: '/terms',
    titleKey: 'termsSeoTitle',
    descKey: 'termsSeoDesc',
  },
];

function assertTrustPageMetadata(
  meta: Metadata,
  expected: {
    readonly locale: Locale;
    readonly path: string;
    readonly title: string;
    readonly description: string;
  },
  label: string
): void {
  const expectedCanonical = `${SITE_URL}${expected.path}`;

  assert.equal(meta.title, expected.title, `${label}: meta.title mismatch`);
  assert.ok(
    expected.title.length > 0 && expected.title.length <= MAX_TITLE_LENGTH,
    `${label}: title length ${expected.title.length} must be in 1..${MAX_TITLE_LENGTH}`
  );

  assert.equal(
    meta.description,
    expected.description,
    `${label}: meta.description mismatch`
  );
  assert.ok(
    expected.description.length > 0 &&
      expected.description.length <= MAX_DESCRIPTION_LENGTH,
    `${label}: description length ${expected.description.length} must be in 1..${MAX_DESCRIPTION_LENGTH}`
  );

  // DOS/Rate#765: cookie-negotiated locales share one URL, so pages must emit
  // a single canonical without duplicate same-URL hreflang alternates.
  assert.equal(
    meta.alternates?.canonical,
    expectedCanonical,
    `${label}: canonical must be ${expectedCanonical}`
  );
  assert.equal(
    meta.alternates?.languages,
    undefined,
    `${label}: alternates.languages must be omitted (no duplicate same-URL hreflang)`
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
  assert.equal(og.url, expectedCanonical, `${label}: og.url mismatch`);
  assert.equal(og.title, expected.title, `${label}: og.title mismatch`);
  assert.equal(
    og.description,
    expected.description,
    `${label}: og.description mismatch`
  );
  assert.deepEqual(
    og.images,
    [SHARE_IMAGE],
    `${label}: og.images must use SHARE_IMAGE`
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
    meta.robots,
    buildRobotsMetadata(),
    `${label}: robots must match buildRobotsMetadata()`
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

describe('Trust pages OpenGraph, Twitter card & robots SEO parity (DOS/Rate#4008)', () => {
  it('wires normalizeRateLocale, pageOpenGraph, defaultTwitterCard, buildRobotsMetadata, and E2E route coverage with zero dashes or hreflang duplication', () => {
    for (const spec of TRUST_PAGES) {
      const src = readFileSync(join(localeDir, spec.file), 'utf8');
      assert.ok(
        src.includes('normalizeRateLocale('),
        `${spec.file} must normalize locale via normalizeRateLocale(`
      );
      assert.ok(
        src.includes('pageOpenGraph('),
        `${spec.file} must call pageOpenGraph(`
      );
      assert.ok(
        src.includes('defaultTwitterCard('),
        `${spec.file} must call defaultTwitterCard(`
      );
      assert.ok(
        src.includes('buildRobotsMetadata()'),
        `${spec.file} must set robots via buildRobotsMetadata()`
      );
      assert.equal(
        src.includes('buildHreflangAlternates('),
        false,
        `${spec.file} must not emit duplicate same-URL hreflang links (DOS/Rate#765)`
      );
      assert.equal(
        /[\u2013\u2014]|&[mn]dash;/i.test(src),
        false,
        `${spec.file} must contain zero em-dashes or en-dashes`
      );
      assert.equal(
        /\d\/10\b/.test(src),
        false,
        `${spec.file} must contain zero /10 rating strings`
      );
      assert.equal(
        /(?:SITE_URL|rate\.vn)\}?\/(?:vi|en|cs|\$\{[^}]*locale[^}]*\})\//i.test(
          src
        ),
        false,
        `${spec.file} must not emit locale-prefixed canonical URLs`
      );
    }

    const seoTitlesSpec = readFileSync(
      join(webRootDir, 'e2e', 'seo-titles.spec.ts'),
      'utf8'
    );
    for (const spec of TRUST_PAGES) {
      assert.ok(
        seoTitlesSpec.includes(`'${spec.path}'`),
        `e2e/seo-titles.spec.ts must include '${spec.path}'`
      );
    }
    assert.equal(
      /[\u2013\u2014]|&[mn]dash;/i.test(seoTitlesSpec),
      false,
      'e2e/seo-titles.spec.ts must contain zero em-dashes or en-dashes'
    );
  });

  it('produces complete vi/en/cs metadata parity and normalizes unknown or region-tagged locales across all 5 trust pages', async () => {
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
        req === '@/components/seo/StaticPageJsonLd' ||
        req === '@/components/seo/JsonLd' ||
        req === '@/components/home/HeroSearchInspector' ||
        req === '@/components/contact/CommunityQuarantineSubmitForm'
      ) {
        return {
          __esModule: true,
          default: () => null,
        };
      }
      if (
        req === '@/components/elementary/IntentLink' ||
        req === '@/components/contact/TrustPageIcon' ||
        req === '@/components/ui/badge' ||
        req === '@/components/ui/button' ||
        req === '@/components/ui/card'
      ) {
        return {
          IntentLink: () => null,
          TrustPageIcon: () => null,
          Badge: () => null,
          Button: () => null,
          Card: () => null,
          CardContent: () => null,
        };
      }
      if (req === '@/server/rate') {
        return {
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
        };
      }
      return origLoad.call(this, req, parent, isMain);
    };

    try {
      const [aboutMod, faqMod, contactMod, privacyMod, termsMod] =
        await Promise.all([
          import('../about-us/page'),
          import('../faq/page'),
          import('../contact-us/page'),
          import('../privacy-policy/page'),
          import('../terms/page'),
        ]);

      assert.equal(aboutMod.revalidate, 300);
      assert.equal(contactMod.revalidate, 300);

      const loadedPages = [
        { spec: TRUST_PAGES[0]!, generateMetadata: aboutMod.generateMetadata },
        { spec: TRUST_PAGES[1]!, generateMetadata: faqMod.generateMetadata },
        {
          spec: TRUST_PAGES[2]!,
          generateMetadata: contactMod.generateMetadata,
        },
        {
          spec: TRUST_PAGES[3]!,
          generateMetadata: privacyMod.generateMetadata,
        },
        { spec: TRUST_PAGES[4]!, generateMetadata: termsMod.generateMetadata },
      ] as const;

      for (const locale of LOCALES) {
        const staticMsgs = MESSAGES_BY_LOCALE[locale].staticPages as Record<
          string,
          string
        >;
        for (const { spec, generateMetadata } of loadedPages) {
          const meta = await generateMetadata({
            params: Promise.resolve({ locale }),
          });
          assertTrustPageMetadata(
            meta,
            {
              locale,
              path: spec.path,
              title: staticMsgs[spec.titleKey]!,
              description: staticMsgs[spec.descKey]!,
            },
            `${spec.path} (${locale})`
          );
        }
      }

      // Unknown, region-tagged, and hostile locales must normalize before getTranslations.
      const fallbackCases: readonly [string, Locale][] = [
        ['fr', 'vi'],
        ['EN-US', 'en'],
        ['cs_CZ', 'cs'],
        ['__proto__', 'vi'],
        ['', 'vi'],
      ];

      for (const [rawLocale, expectedLocale] of fallbackCases) {
        requestedLocales.length = 0;
        const staticMsgs = MESSAGES_BY_LOCALE[expectedLocale]
          .staticPages as Record<string, string>;
        const metas = await Promise.all(
          loadedPages.map(({ generateMetadata }) =>
            generateMetadata({
              params: Promise.resolve({ locale: rawLocale }),
            })
          )
        );
        assert.deepEqual(
          requestedLocales,
          Array(loadedPages.length).fill(`staticPages:${expectedLocale}`),
          `raw locale "${rawLocale}" must normalize to "${expectedLocale}" before getTranslations`
        );
        for (let i = 0; i < loadedPages.length; i += 1) {
          const { spec } = loadedPages[i]!;
          assertTrustPageMetadata(
            metas[i]!,
            {
              locale: expectedLocale,
              path: spec.path,
              title: staticMsgs[spec.titleKey]!,
              description: staticMsgs[spec.descKey]!,
            },
            `${spec.path} (raw="${rawLocale}" -> ${expectedLocale})`
          );
        }
      }
    } finally {
      mod._load = origLoad;
    }
  });
});
