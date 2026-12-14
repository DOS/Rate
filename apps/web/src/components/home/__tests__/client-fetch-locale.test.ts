import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { NextIntlClientProvider } from 'next-intl';
import {
  AppRouterContext,
  type AppRouterInstance,
} from 'next/dist/shared/lib/app-router-context.shared-runtime';
import type { MasterProduct } from '@repo/shared-data';
import csMessages from '../../../../locales/cs.json';
import enMessages from '../../../../locales/en.json';
import viMessages from '../../../../locales/vi.json';
import { pickClientMessages } from '../../../lib/client-messages';
import { EMPTY_RADAR_SIGNAL } from '../../../lib/deal-radar';
import { formatProductDisplayTitle } from '../../../lib/product-display-title';
import {
  getMasterProductCategorySlug,
  parseEcommerceUrlOrQuery,
  type UrlInspectionResult,
} from '../../../lib/rate-domain';

const LOCALES = ['vi', 'en', 'cs'] as const;

const stubRouter: AppRouterInstance = {
  back: () => {},
  forward: () => {},
  refresh: () => {},
  push: () => {},
  replace: () => {},
  prefetch: () => {},
  bfcacheId: 'test-client-fetch-locale',
};

const IntlProvider = NextIntlClientProvider as React.ComponentType<{
  locale: string;
  messages: Record<string, unknown>;
  timeZone: string;
  children?: React.ReactNode;
}>;

function messagesForLocale(locale: (typeof LOCALES)[number]) {
  return locale === 'vi'
    ? viMessages
    : locale === 'en'
      ? enMessages
      : csMessages;
}

function escapeHtml(text: string): string {
  return text
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#x27;');
}

const TV_BASE = {
  id: '11111111-1111-4111-8111-111111112479',
  slug: 'samsung-qa65qn70h',
  name: 'Samsung QA65QN70H',
  brand: 'Samsung',
  model: 'QA65QN70H',
  model_key: 'tv-test-1',
  entity_type: 'product',
  status: 'published',
  rating_score: 4.7,
  user_rating_weighted: 4.7,
  average_rating: 4.7,
  total_reviews: 30,
  authentic_review_count: 30,
  min_price: 25_990_000,
  max_price: 28_990_000,
  merchant_count: 3,
  screen_size_inch: 65,
  images: [],
  specifications: {
    category_slug: 'tvs',
    custom_fields: {
      panel_tech: 'Neo QLED',
      resolution: '4K',
      screen_size_inch: 65,
    },
  },
  metadata: {
    category_slug: 'tvs',
  },
  key_specs: {},
} as unknown as MasterProduct;

async function main() {
  const webRoot = join(__dirname, '..', '..', '..', '..');
  const heroPath = join(webRoot, 'src/components/home/HeroSearchInspector.tsx');
  const heroInspectPanelPath = join(
    webRoot,
    'src/components/home/HeroInspectPanel.tsx'
  );
  const inspectPath = join(
    webRoot,
    'src/components/inspect/DeepInspectWorkspace.tsx'
  );
  const comparePath = join(
    webRoot,
    'src/components/compare/CompareWorkspace.tsx'
  );
  const testPath = join(
    webRoot,
    'src/components/home/__tests__/client-fetch-locale.test.ts'
  );

  const heroSrc = readFileSync(heroPath, 'utf8');
  const heroInspectPanelSrc = readFileSync(heroInspectPanelPath, 'utf8');
  const inspectSrc = readFileSync(inspectPath, 'utf8');
  const compareSrc = readFileSync(comparePath, 'utf8');
  const testSrc = readFileSync(testPath, 'utf8');

  // 1. Source contracts: all 3 client fetch paths forward normalized locale and prefer display_name.
  assert.match(
    heroInspectPanelSrc,
    /\/api\/v1\/rate\/lookup\?q=\$\{encodeURIComponent\(cleaned\)\}&locale=\$\{encodeURIComponent\(toFormatLocale\(locale\)\)\}/,
    'HeroInspectPanel must forward normalized locale to /api/v1/rate/lookup'
  );
  assert.match(
    heroSrc,
    /resolveHeroProductDisplayName\(\s*item,\s*locale,\s*\{\s*categorySlug:\s*getMasterProductCategorySlug\(item\),\s*\}\s*\)/,
    'HeroSearchInspector filteredProducts must pass categorySlug via getMasterProductCategorySlug'
  );
  assert.match(
    heroInspectPanelSrc,
    /alt=\{resolveHeroProductDisplayName\(\s*inspectResult\.masterProduct,\s*locale,\s*\{\s*categorySlug:\s*getMasterProductCategorySlug\(\s*inspectResult\.masterProduct\s*\),\s*\}\s*\)\}/,
    'HeroInspectPanel must render inspectResult.masterProduct img alt with categorySlug'
  );
  assert.match(
    heroInspectPanelSrc,
    /<IntentLink[\s\S]*?resolveHeroProductDisplayName\(\s*inspectResult\.masterProduct,\s*locale,\s*\{\s*categorySlug:\s*getMasterProductCategorySlug\(\s*inspectResult\.masterProduct\s*\),\s*\}\s*\)/,
    'HeroInspectPanel must render inspectResult.masterProduct heading with categorySlug'
  );

  assert.match(
    inspectSrc,
    /\/api\/v1\/rate\/inspect\?q=\$\{encodeURIComponent\(clean\)\}&locale=\$\{encodeURIComponent\(toFormatLocale\(locale\)\)\}/,
    'DeepInspectWorkspace must forward normalized locale to /api/v1/rate/inspect'
  );
  assert.match(
    inspectSrc,
    /resolveInspectProductDisplayName\(\s*master,\s*locale,\s*\{\s*categorySlug:\s*masterCategorySlug,?\s*\}\s*\)/,
    'DeepInspectWorkspace buildInspectAuditMarkdown must pass masterCategorySlug'
  );
  assert.match(
    inspectSrc,
    /resolveInspectProductDisplayName\(master,\s*locale,\s*\{\s*categorySlug:\s*inspectCategorySlug,\s*\}\)/,
    'DeepInspectWorkspace must render master through resolveInspectProductDisplayName'
  );
  assert.match(
    inspectSrc,
    /resolveInspectProductDisplayName\(item,\s*locale,\s*\{\s*categorySlug:\s*getMasterProductCategorySlug\(item\),\s*\}\)/,
    'DeepInspectWorkspace must render suggestions through resolveInspectProductDisplayName with categorySlug'
  );

  assert.match(
    compareSrc,
    /\/api\/v1\/rate\/products\/\$\{encodeURIComponent\(slug\)\}\?locale=\$\{encodeURIComponent\(requestLocale\)\}/,
    'CompareWorkspace must forward requestLocale to /api/v1/rate/products/[slug]'
  );
  assert.match(
    compareSrc,
    /\/api\/v1\/rate\/products\?category=\$\{encodeURIComponent\(activeCategory\)\}&q=\$\{encodeURIComponent\(q\)\}&limit=8&locale=\$\{encodeURIComponent\(toFormatLocale\(locale\)\)\}/,
    'CompareWorkspace must forward normalized locale to /api/v1/rate/products search'
  );
  assert.match(
    compareSrc,
    /fullRowsLocaleRef\.current !== requestLocale/,
    'CompareWorkspace must invalidate cached fullRowsRef entries if locale changes'
  );
  assert.match(
    compareSrc,
    /withResolvedCompareDisplayName\(row,\s*locale,\s*\{\s*categorySlug:\s*getMasterProductCategorySlug\(row\),\s*\}\)/,
    'CompareWorkspace must apply withResolvedCompareDisplayName with categorySlug on fetched product rows'
  );

  // 2. Zero em-dashes, en-dashes, or HTML dash entities across all owned files.
  const dashPattern = /[\u2013\u2014]|&[mn]dash;/i;
  for (const [label, src] of [
    ['HeroSearchInspector.tsx', heroSrc],
    ['HeroInspectPanel.tsx', heroInspectPanelSrc],
    ['DeepInspectWorkspace.tsx', inspectSrc],
    ['CompareWorkspace.tsx', compareSrc],
    ['client-fetch-locale.test.ts', testSrc],
  ] as const) {
    assert.equal(
      dashPattern.test(src),
      false,
      `${label} must contain zero em-dashes, en-dashes, or HTML dash entities`
    );
  }

  // 3. Helper behavior across vi, en, cs: prefer display_name when present, fallback to formatProductDisplayTitle.
  const nodeModule = await import('node:module');
  const extMap = (
    nodeModule.default as unknown as {
      _extensions?: Record<string, (mod: { exports: unknown }) => void>;
    }
  )._extensions;
  if (extMap && !extMap['.css']) {
    extMap['.css'] = (mod) => {
      mod.exports = {};
    };
  }

  const { default: HeroSearchInspector, resolveHeroProductDisplayName } =
    await import('../HeroSearchInspector');
  const { default: HeroInspectPanel } = await import('../HeroInspectPanel');
  const {
    default: DeepInspectWorkspace,
    buildInspectAuditMarkdown,
    resolveInspectProductDisplayName,
  } = await import('../../inspect/DeepInspectWorkspace');
  const { default: CompareWorkspace, withResolvedCompareDisplayName } =
    await import('../../compare/CompareWorkspace');

  const apiLocalizedTitles: Record<(typeof LOCALES)[number], string> = {
    vi: 'API TV Title VI 65 inch',
    en: 'API TV Title EN 65 inch',
    cs: 'API TV Title CS 65 palcu',
  };

  for (const locale of LOCALES) {
    const withApiDisplayName = {
      ...TV_BASE,
      display_name: `  ${apiLocalizedTitles[locale]}  `,
    };
    assert.equal(
      resolveHeroProductDisplayName(withApiDisplayName, locale),
      apiLocalizedTitles[locale],
      `resolveHeroProductDisplayName(${locale}) must prefer trimmed API display_name`
    );
    assert.equal(
      resolveInspectProductDisplayName(withApiDisplayName, locale),
      apiLocalizedTitles[locale],
      `resolveInspectProductDisplayName(${locale}) must prefer trimmed API display_name`
    );
    const compareResolved = withResolvedCompareDisplayName(
      withApiDisplayName,
      locale
    );
    assert.equal(
      compareResolved.name,
      apiLocalizedTitles[locale],
      `withResolvedCompareDisplayName(${locale}) must set name to trimmed API display_name`
    );
    assert.equal(
      compareResolved.slug,
      TV_BASE.slug,
      `withResolvedCompareDisplayName(${locale}) must preserve slug`
    );

    const expectedFallback = formatProductDisplayTitle(TV_BASE, locale);
    const withBlankDisplayName = {
      ...TV_BASE,
      display_name: '   ',
    };
    assert.equal(
      resolveHeroProductDisplayName(TV_BASE, locale),
      expectedFallback,
      `resolveHeroProductDisplayName(${locale}) must fall back to formatProductDisplayTitle`
    );
    assert.equal(
      resolveHeroProductDisplayName(withBlankDisplayName, locale),
      expectedFallback,
      `resolveHeroProductDisplayName(${locale}) must fall back on blank display_name`
    );
    assert.equal(
      resolveInspectProductDisplayName(TV_BASE, locale),
      expectedFallback,
      `resolveInspectProductDisplayName(${locale}) must fall back to formatProductDisplayTitle`
    );
    assert.equal(
      resolveInspectProductDisplayName(withBlankDisplayName, locale),
      expectedFallback,
      `resolveInspectProductDisplayName(${locale}) must fall back on blank display_name`
    );
    assert.equal(
      withResolvedCompareDisplayName(TV_BASE, locale).name,
      expectedFallback,
      `withResolvedCompareDisplayName(${locale}) must fall back to formatProductDisplayTitle`
    );
  }

  // Fallback titles for TV_BASE must remain locale-distinct across vi, en, cs.
  const fallbackVi = formatProductDisplayTitle(TV_BASE, 'vi');
  const fallbackEn = formatProductDisplayTitle(TV_BASE, 'en');
  const fallbackCs = formatProductDisplayTitle(TV_BASE, 'cs');
  assert.notEqual(fallbackVi, fallbackEn);
  assert.notEqual(fallbackEn, fallbackCs);
  assert.notEqual(fallbackVi, fallbackCs);

  // 4. SSR rendering uses API display_name when present on masterProduct and suggestions.
  for (const locale of LOCALES) {
    const apiTitle = apiLocalizedTitles[locale];
    const suggestionTitle = `Suggestion Localized ${locale.toUpperCase()}`;
    const fullMessages = messagesForLocale(locale);

    const heroInspectResult: UrlInspectionResult = {
      query: 'samsung qa65qn70h',
      matchedType: 'master_product',
      parsedUrl: parseEcommerceUrlOrQuery('samsung qa65qn70h'),
      masterProduct: {
        ...TV_BASE,
        display_name: apiTitle,
      } as unknown as NonNullable<UrlInspectionResult['masterProduct']>,
      matchedOffer: null,
      allOffers: [],
      discountAnalysis: null,
      priceHistory: null,
      reviewSummary: null,
      merchantProfile: null,
      suggestions: [],
    };

    const heroHtml = renderToStaticMarkup(
      React.createElement(
        AppRouterContext.Provider,
        { value: stubRouter },
        React.createElement(
          IntlProvider,
          {
            locale,
            messages: pickClientMessages(
              fullMessages as unknown as Record<string, unknown>,
              'home'
            ),
            timeZone: 'Asia/Ho_Chi_Minh',
          },
          React.createElement(HeroInspectPanel, {
            initialInspectResult: heroInspectResult,
          })
        )
      )
    );
    assert.ok(
      heroHtml.includes(apiTitle),
      `HeroSearchInspector(${locale}) must render API display_name`
    );

    const inspectMasterHtml = renderToStaticMarkup(
      React.createElement(
        AppRouterContext.Provider,
        { value: stubRouter },
        React.createElement(
          IntlProvider,
          {
            locale,
            messages: pickClientMessages(
              fullMessages as unknown as Record<string, unknown>,
              'inspect'
            ),
            timeZone: 'Asia/Ho_Chi_Minh',
          },
          React.createElement(DeepInspectWorkspace, {
            initialQuery: 'samsung qa65qn70h',
            initialInspection: heroInspectResult,
          })
        )
      )
    );
    assert.ok(
      inspectMasterHtml.includes(apiTitle),
      `DeepInspectWorkspace(${locale}) must render master display_name`
    );

    const inspectSuggestionResult: UrlInspectionResult = {
      ...heroInspectResult,
      matchedType: 'search_suggestions',
      masterProduct: null,
      suggestions: [
        {
          ...TV_BASE,
          display_name: suggestionTitle,
        } as unknown as UrlInspectionResult['suggestions'][number],
      ],
    };

    const inspectSuggestionHtml = renderToStaticMarkup(
      React.createElement(
        AppRouterContext.Provider,
        { value: stubRouter },
        React.createElement(
          IntlProvider,
          {
            locale,
            messages: pickClientMessages(
              fullMessages as unknown as Record<string, unknown>,
              'inspect'
            ),
            timeZone: 'Asia/Ho_Chi_Minh',
          },
          React.createElement(DeepInspectWorkspace, {
            initialQuery: 'samsung tv',
            initialInspection: inspectSuggestionResult,
          })
        )
      )
    );
    assert.ok(
      inspectSuggestionHtml.includes(suggestionTitle),
      `DeepInspectWorkspace(${locale}) must render suggestion display_name`
    );
  }

  // 5. SSR-hydrated rows lacking both display_name and metadata.category_slug
  //    rely on getMasterProductCategorySlug inference for localized titles across vi, en, cs.
  const tvInferredRow = {
    ...TV_BASE,
    id: '11111111-1111-4111-8111-111111112485',
    slug: 'smart-tv-samsung-qa65qn70h',
    name: 'Smart TV Samsung QA65QN70H',
    images: ['https://cdn.rate.vn/test/smart-tv-samsung-qa65qn70h.jpg'],
    metadata: {},
    specifications: {
      custom_fields: {
        panel_tech: 'Neo QLED',
        resolution: '4K',
        screen_size_inch: 65,
      },
    },
  } as unknown as MasterProduct;

  const inferredSlug = getMasterProductCategorySlug(tvInferredRow);
  assert.equal(
    inferredSlug,
    'tvs',
    'getMasterProductCategorySlug must infer tvs when metadata.category_slug is absent'
  );

  const inferredTitleByLocale: Record<(typeof LOCALES)[number], string> = {
    vi: formatProductDisplayTitle(tvInferredRow, 'vi', {
      categorySlug: inferredSlug,
    }),
    en: formatProductDisplayTitle(tvInferredRow, 'en', {
      categorySlug: inferredSlug,
    }),
    cs: formatProductDisplayTitle(tvInferredRow, 'cs', {
      categorySlug: inferredSlug,
    }),
  };
  assert.notEqual(inferredTitleByLocale.vi, tvInferredRow.name);
  assert.notEqual(inferredTitleByLocale.vi, inferredTitleByLocale.en);
  assert.notEqual(inferredTitleByLocale.en, inferredTitleByLocale.cs);
  assert.notEqual(inferredTitleByLocale.vi, inferredTitleByLocale.cs);

  for (const locale of LOCALES) {
    const expectedTvTitle = inferredTitleByLocale[locale];
    const escapedTvTitle = escapeHtml(expectedTvTitle);
    const fullMessages = messagesForLocale(locale);

    const heroInferredResult: UrlInspectionResult = {
      query: 'smart tv samsung qa65qn70h',
      matchedType: 'master_product',
      parsedUrl: parseEcommerceUrlOrQuery('smart tv samsung qa65qn70h'),
      masterProduct: tvInferredRow as unknown as NonNullable<
        UrlInspectionResult['masterProduct']
      >,
      matchedOffer: null,
      allOffers: [],
      discountAnalysis: null,
      priceHistory: null,
      reviewSummary: null,
      merchantProfile: null,
      suggestions: [],
    };

    const heroMode1FallbackHtml = renderToStaticMarkup(
      React.createElement(
        AppRouterContext.Provider,
        { value: stubRouter },
        React.createElement(
          IntlProvider,
          {
            locale,
            messages: pickClientMessages(
              fullMessages as unknown as Record<string, unknown>,
              'home'
            ),
            timeZone: 'Asia/Ho_Chi_Minh',
          },
          React.createElement(HeroSearchInspector, {
            initialProducts: [
              tvInferredRow as unknown as Parameters<
                typeof HeroSearchInspector
              >[0]['initialProducts'][number],
            ],
            initialMerchants: [],
            initialMode: 'search',
            initialDropdownOpen: true,
          })
        )
      )
    );
    assert.ok(
      heroMode1FallbackHtml.includes(`alt="${escapedTvTitle}"`),
      `HeroSearchInspector(${locale}) Mode 1 must render inferred localized TV title in img alt`
    );

    const heroFallbackHtml = renderToStaticMarkup(
      React.createElement(
        AppRouterContext.Provider,
        { value: stubRouter },
        React.createElement(
          IntlProvider,
          {
            locale,
            messages: pickClientMessages(
              fullMessages as unknown as Record<string, unknown>,
              'home'
            ),
            timeZone: 'Asia/Ho_Chi_Minh',
          },
          React.createElement(HeroInspectPanel, {
            initialInspectResult: heroInferredResult,
          })
        )
      )
    );
    assert.ok(
      heroFallbackHtml.includes(`alt="${escapedTvTitle}"`),
      `HeroInspectPanel(${locale}) must render inferred localized TV title in img alt`
    );
    assert.ok(
      heroFallbackHtml.includes(`>${escapedTvTitle}<`),
      `HeroInspectPanel(${locale}) must render inferred localized TV title in heading`
    );

    const inspectFallbackMd = buildInspectAuditMarkdown({
      queryInput: 'smart tv samsung qa65qn70h',
      origin: 'https://rate.vn',
      locale,
      t: (key) => String(key),
      tVerdict: ((key: string) => key) as unknown as Parameters<
        typeof buildInspectAuditMarkdown
      >[0]['tVerdict'],
      tOffers: (key) => String(key),
      master: heroInferredResult.masterProduct,
      masterUserRating: 4.7,
      masterExpertRating10: null,
      radarSignal: EMPTY_RADAR_SIGNAL,
      offerImplausiblyLow: false,
      matchedOfferUnavailable: false,
      discount: null,
      verdictPrices: {
        currentPriceVnd: 25_990_000,
        claimedOriginalVnd: 0,
        historicalLowVnd: 24_990_000,
        historicalHighVnd: 28_990_000,
      },
      merchant: null,
      safeMerchantTrust: null,
      dosafeDisplay: null,
      reviewRiskDisplay: null,
    });
    assert.ok(
      inspectFallbackMd.includes(expectedTvTitle),
      `buildInspectAuditMarkdown(${locale}) must include inferred localized TV title`
    );

    const inspectSuggestionFallbackHtml = renderToStaticMarkup(
      React.createElement(
        AppRouterContext.Provider,
        { value: stubRouter },
        React.createElement(
          IntlProvider,
          {
            locale,
            messages: pickClientMessages(
              fullMessages as unknown as Record<string, unknown>,
              'inspect'
            ),
            timeZone: 'Asia/Ho_Chi_Minh',
          },
          React.createElement(DeepInspectWorkspace, {
            initialQuery: 'smart tv samsung',
            initialInspection: {
              ...heroInferredResult,
              matchedType: 'search_suggestions',
              masterProduct: null,
              suggestions: [
                tvInferredRow as unknown as UrlInspectionResult['suggestions'][number],
              ],
            },
          })
        )
      )
    );
    assert.ok(
      inspectSuggestionFallbackHtml.includes(escapedTvTitle),
      `DeepInspectWorkspace(${locale}) suggestions must render inferred localized TV title`
    );

    const resolvedCompareRow = withResolvedCompareDisplayName(
      tvInferredRow,
      locale,
      { categorySlug: getMasterProductCategorySlug(tvInferredRow) }
    );
    assert.equal(
      resolvedCompareRow.name,
      expectedTvTitle,
      `withResolvedCompareDisplayName(${locale}) must format inferred TV title when metadata.category_slug is absent`
    );

    const compareFallbackHtml = renderToStaticMarkup(
      React.createElement(
        AppRouterContext.Provider,
        { value: stubRouter },
        React.createElement(
          IntlProvider,
          {
            locale,
            messages: pickClientMessages(
              fullMessages as unknown as Record<string, unknown>,
              'compare'
            ),
            timeZone: 'Asia/Ho_Chi_Minh',
          },
          React.createElement(CompareWorkspace, {
            initialProducts: [resolvedCompareRow],
            catalogCandidates: [resolvedCompareRow],
            initialCategory: 'tvs',
            hasExplicitSlugs: true,
            locale,
          })
        )
      )
    );
    assert.ok(
      compareFallbackHtml.includes(escapedTvTitle),
      `CompareWorkspace(${locale}) must render resolved inferred TV title`
    );
  }

  console.warn('Client fetch locale & display_name test suite passed');
}

main();
