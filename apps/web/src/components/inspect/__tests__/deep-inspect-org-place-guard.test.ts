import assert from 'node:assert/strict';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { NextIntlClientProvider, createTranslator } from 'next-intl';
import {
  AppRouterContext,
  type AppRouterInstance,
} from 'next/dist/shared/lib/app-router-context.shared-runtime';
import csMessages from '../../../../locales/cs.json';
import enMessages from '../../../../locales/en.json';
import viMessages from '../../../../locales/vi.json';
import { pickClientMessages } from '../../../lib/client-messages';
import { EMPTY_RADAR_SIGNAL } from '../../../lib/deal-radar';
import { formatPriceVnd } from '../../../lib/locale-format';
import {
  parseEcommerceUrlOrQuery,
  type MerchantOffer,
  type OfferDiscountAnalysis,
  type UrlInspectionResult,
} from '../../../lib/rate-domain';
import { formatExpertStarsText } from '../../../lib/rating-display';

const LOCALES = ['vi', 'en', 'cs'] as const;

const mockRouter: AppRouterInstance = {
  back: () => {},
  forward: () => {},
  refresh: () => {},
  push: () => {},
  replace: () => {},
  prefetch: () => {},
  bfcacheId: 'test-inspect-org-place',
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

function makeOffer(
  id: string,
  priceCurrent: number,
  priceOriginal: number | null = null
): MerchantOffer {
  return {
    id,
    platform: 'shopee',
    title: `Offer ${id}`,
    price_current: priceCurrent,
    price_original: priceOriginal,
    stock: 5,
    rating_star: 4.8,
    rating_count: 12,
    url: `https://shopee.vn/item-i.2168.${id}`,
    availability: 'in_stock',
    merchant: {
      id: `merchant-${id}`,
      name: `Shop ${id}`,
      platform: 'shopee',
      is_official: true,
      rating_star: 4.8,
      follower_count: 1000,
      location: 'VN',
      risk_score: 5,
      dosafe_risk_score: 5,
      review_risk_score: 5,
      review_risk_breakdown: null,
    },
  } as unknown as MerchantOffer;
}

function makeDiscountAnalysis(
  verdict: OfferDiscountAnalysis['verdict'],
  priceCurrent = 19_990_000,
  priceOriginal: number | null = 24_990_000
): OfferDiscountAnalysis {
  return {
    product_id: 'offer-2168',
    merchant_name: 'Shop 2168',
    platform: 'shopee',
    price_current: priceCurrent,
    price_original: priceOriginal,
    claimed_discount_pct: 20,
    real_discount_vs_median_pct: verdict === 'genuine_deal' ? 12 : 0,
    historical_min_price: 19_500_000,
    historical_max_price: 22_000_000,
    historical_median_price: 21_000_000,
    observation_count: 6,
    verdict,
    badge_label: verdict,
    explanation: verdict,
  };
}

function makeEmptyPriceHistory(): NonNullable<
  UrlInspectionResult['priceHistory']
> {
  return {
    points: [],
    byOffer: {},
    lowestEverPrice: null,
    lowestEverDate: null,
    lowestEverMerchant: null,
    highestEverPrice: null,
    currentMinPrice: null,
    fakeDiscountCount: 0,
    genuineDealCount: 0,
  };
}

async function main() {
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

  const {
    default: DeepInspectWorkspace,
    buildInspectAuditMarkdown,
    resolveInspectEntityFlags,
    shouldShowInspectPriceVerdictCard,
  } = await import('../DeepInspectWorkspace');

  // 1. Pure helper checks for resolveInspectEntityFlags
  assert.deepEqual(resolveInspectEntityFlags(null), {
    categorySlug: null,
    isOrganization: false,
    isPlace: false,
  });

  assert.deepEqual(
    resolveInspectEntityFlags({
      slug: 'iphone-16',
      entity_type: 'product',
      metadata: { category_slug: 'smartphones' },
    }),
    {
      categorySlug: 'smartphones',
      isOrganization: false,
      isPlace: false,
    }
  );

  for (const orgSlug of [
    'real-estate-developers',
    'real-estate-contractors',
    'property-management',
    'chains',
  ]) {
    const flagsFromCategory = resolveInspectEntityFlags({
      slug: `org-${orgSlug}`,
      entity_type: 'product',
      metadata: { category_slug: orgSlug },
    });
    assert.equal(flagsFromCategory.isOrganization, true, `${orgSlug} is org`);
    assert.equal(flagsFromCategory.isPlace, false, `${orgSlug} is not place`);
  }

  const flagsFromEntityTypeOrg = resolveInspectEntityFlags({
    slug: 'some-org',
    entity_type: 'organization',
    metadata: {},
  });
  assert.equal(flagsFromEntityTypeOrg.isOrganization, true);
  assert.equal(flagsFromEntityTypeOrg.isPlace, false);

  for (const placeSlug of [
    'restaurants',
    'cafes',
    'hotels',
    'real-estate-projects',
  ]) {
    const flagsFromCategory = resolveInspectEntityFlags({
      slug: `place-${placeSlug}`,
      entity_type: 'product',
      specifications: { category_slug: placeSlug },
    });
    assert.equal(
      flagsFromCategory.isOrganization,
      false,
      `${placeSlug} not org`
    );
    assert.equal(flagsFromCategory.isPlace, true, `${placeSlug} is place`);
  }

  const flagsFromEntityTypePlace = resolveInspectEntityFlags({
    slug: 'some-place',
    entity_type: 'place',
    metadata: {},
  });
  assert.equal(flagsFromEntityTypePlace.isOrganization, false);
  assert.equal(flagsFromEntityTypePlace.isPlace, true);

  // 2. Pure helper checks for shouldShowInspectPriceVerdictCard
  const retailOffer = makeOffer('retail-1', 19_990_000, 24_990_000);
  const placeOffer = makeOffer('place-1', 350_000, 450_000);
  const emptyPriceHistory = makeEmptyPriceHistory();

  assert.equal(
    shouldShowInspectPriceVerdictCard({
      isOrganization: true,
      isPlace: false,
      matchedOffer: retailOffer,
      priceHistory: emptyPriceHistory,
      allOffers: [retailOffer],
      verdictPrices: { currentPriceVnd: 19_990_000 },
    }),
    false,
    'Organization always suppresses price verdict card'
  );

  assert.equal(
    shouldShowInspectPriceVerdictCard({
      isOrganization: false,
      isPlace: true,
      matchedOffer: null,
      priceHistory: emptyPriceHistory,
      allOffers: [],
      verdictPrices: { currentPriceVnd: 0 },
    }),
    false,
    'Unpriced Place suppresses price verdict card even with empty priceHistory'
  );

  assert.equal(
    shouldShowInspectPriceVerdictCard({
      isOrganization: false,
      isPlace: true,
      matchedOffer: makeOffer('unpriced-place', 0, null),
      priceHistory: emptyPriceHistory,
      allOffers: [makeOffer('unpriced-place', 0, null)],
      verdictPrices: { currentPriceVnd: 0 },
    }),
    false,
    'Unpriced Place with 0-price offer suppresses price verdict card'
  );

  assert.equal(
    shouldShowInspectPriceVerdictCard({
      isOrganization: false,
      isPlace: true,
      matchedOffer: placeOffer,
      priceHistory: emptyPriceHistory,
      allOffers: [placeOffer],
      verdictPrices: { currentPriceVnd: 350_000 },
    }),
    true,
    'Priced Place shows price verdict card'
  );

  assert.equal(
    shouldShowInspectPriceVerdictCard({
      isOrganization: false,
      isPlace: false,
      matchedOffer: retailOffer,
      priceHistory: emptyPriceHistory,
      allOffers: [retailOffer],
      verdictPrices: { currentPriceVnd: 19_990_000 },
    }),
    true,
    'Retail product shows price verdict card'
  );

  // 3. Full SSR render assertions across vi, en, cs
  for (const locale of LOCALES) {
    const msgs = messagesForLocale(locale);
    const inspectMsgs = msgs.inspect;
    const watchlistMsgs = msgs.watchlist;
    const compareMsgs = msgs.compare;

    const renderInspect = (inspection: UrlInspectionResult) =>
      renderToStaticMarkup(
        React.createElement(
          AppRouterContext.Provider,
          { value: mockRouter },
          React.createElement(
            IntlProvider,
            {
              locale,
              messages: pickClientMessages(
                msgs as unknown as Record<string, unknown>,
                'inspect'
              ),
              timeZone: 'Asia/Ho_Chi_Minh',
            },
            React.createElement(DeepInspectWorkspace, {
              initialQuery: inspection.query,
              initialInspection: inspection,
            })
          )
        )
      );

    // 3a. Retail product: shows verdict card, WatchlistQuickToggle, and PriceWatchButton
    const retailHtml = renderInspect({
      query: 'iphone-16',
      matchedType: 'product_listing',
      parsedUrl: parseEcommerceUrlOrQuery('iphone-16'),
      masterProduct: {
        id: 'mp-retail-2168',
        slug: 'iphone-16',
        name: 'iPhone 16',
        brand: 'Apple',
        model: 'iPhone 16',
        model_key: 'apple_iphone_16',
        entity_type: 'product',
        min_price: 19_990_000,
        max_price: 22_990_000,
        merchant_count: 2,
        rating_score: 4.7,
        expert_rating: 4.5,
        authentic_review_count: 120,
        total_reviews: 120,
        status: 'published',
        metadata: { category_slug: 'smartphones' },
      } as unknown as NonNullable<UrlInspectionResult['masterProduct']>,
      matchedOffer: retailOffer,
      allOffers: [retailOffer],
      discountAnalysis: makeDiscountAnalysis(
        'genuine_deal',
        19_990_000,
        24_990_000
      ),
      priceHistory: {
        ...emptyPriceHistory,
        lowestEverPrice: 19_500_000,
        highestEverPrice: 24_990_000,
        currentMinPrice: 19_990_000,
      },
      reviewSummary: null,
      merchantProfile: null,
      suggestions: [],
    });

    assert.ok(
      retailHtml.includes('data-testid="inspect-price-verdict-card"'),
      `${locale}: retail product renders Price Verdict Card`
    );
    assert.ok(
      retailHtml.includes(inspectMsgs.verdictTitle),
      `${locale}: retail product renders verdictTitle`
    );
    assert.ok(
      retailHtml.includes(formatPriceVnd(19_990_000, locale)),
      `${locale}: retail product renders current price`
    );
    assert.ok(
      retailHtml.includes(`>${watchlistMsgs.btnWatch}<`),
      `${locale}: retail product renders PriceWatchButton`
    );
    assert.equal(
      retailHtml.includes(`>${watchlistMsgs.quickToggleBtnUnwatched}<`),
      false,
      `${locale}: retail product suppresses duplicate WatchlistQuickToggle when PriceWatchButton is shown`
    );
    assert.ok(
      retailHtml.includes(`>${compareMsgs.quickToggleAddBtn}<`),
      `${locale}: retail product renders CompareQuickToggle`
    );

    // 3b. Priced Place: shows verdict card and PriceWatchButton (no duplicate WatchlistQuickToggle)
    const pricedPlaceHtml = renderInspect({
      query: 'nha-hang-priced',
      matchedType: 'master_product',
      parsedUrl: parseEcommerceUrlOrQuery('nha-hang-priced'),
      masterProduct: {
        id: 'mp-place-priced-2168',
        slug: 'nha-hang-priced',
        name: 'Nha Hang Priced',
        brand: 'Saigon Dining',
        model: 'Nha Hang Priced',
        model_key: 'place_priced',
        entity_type: 'place',
        min_price: 350_000,
        max_price: 450_000,
        merchant_count: 1,
        rating_score: 4.5,
        expert_rating: 4.2,
        authentic_review_count: 42,
        total_reviews: 42,
        status: 'published',
        metadata: { category_slug: 'restaurants' },
      } as unknown as NonNullable<UrlInspectionResult['masterProduct']>,
      matchedOffer: placeOffer,
      allOffers: [placeOffer],
      discountAnalysis: makeDiscountAnalysis('genuine_deal', 350_000, 450_000),
      priceHistory: {
        ...emptyPriceHistory,
        lowestEverPrice: 320_000,
        highestEverPrice: 450_000,
        currentMinPrice: 350_000,
      },
      reviewSummary: null,
      merchantProfile: null,
      suggestions: [],
    });

    assert.ok(
      pricedPlaceHtml.includes('data-testid="inspect-price-verdict-card"'),
      `${locale}: priced Place renders Price Verdict Card`
    );
    assert.ok(
      pricedPlaceHtml.includes(formatPriceVnd(350_000, locale)),
      `${locale}: priced Place renders price`
    );
    assert.ok(
      pricedPlaceHtml.includes(`>${watchlistMsgs.btnWatch}<`),
      `${locale}: priced Place renders PriceWatchButton`
    );
    assert.equal(
      pricedPlaceHtml.includes(`>${watchlistMsgs.quickToggleBtnUnwatched}<`),
      false,
      `${locale}: priced Place suppresses duplicate WatchlistQuickToggle when PriceWatchButton is shown`
    );

    // 3c. Unpriced Place: hides verdict card and PriceWatchButton, keeps 5-star ratings
    const unpricedPlaceHtml = renderInspect({
      query: 'quan-pho-unpriced',
      matchedType: 'master_product',
      parsedUrl: parseEcommerceUrlOrQuery('quan-pho-unpriced'),
      masterProduct: {
        id: 'mp-place-unpriced-2168',
        slug: 'quan-pho-unpriced',
        name: 'Quan Pho Unpriced',
        brand: 'Ha Noi Food',
        model: 'Quan Pho Unpriced',
        model_key: 'place_unpriced',
        entity_type: 'place',
        min_price: 0,
        max_price: 0,
        merchant_count: 0,
        rating_score: 4.4,
        expert_rating: 4.1,
        authentic_review_count: 19,
        total_reviews: 19,
        status: 'published',
        metadata: { category_slug: 'restaurants' },
      } as unknown as NonNullable<UrlInspectionResult['masterProduct']>,
      matchedOffer: null,
      allOffers: [],
      discountAnalysis: null,
      priceHistory: emptyPriceHistory,
      reviewSummary: null,
      merchantProfile: null,
      suggestions: [],
    });

    assert.equal(
      unpricedPlaceHtml.includes('data-testid="inspect-price-verdict-card"'),
      false,
      `${locale}: unpriced Place hides Price Verdict Card`
    );
    assert.equal(
      unpricedPlaceHtml.includes(inspectMsgs.verdictTitle),
      false,
      `${locale}: unpriced Place omits verdictTitle`
    );
    assert.equal(
      unpricedPlaceHtml.includes(`>${watchlistMsgs.btnWatch}<`),
      false,
      `${locale}: unpriced Place hides PriceWatchButton`
    );
    assert.ok(
      unpricedPlaceHtml.includes(`>${compareMsgs.quickToggleAddBtn}<`),
      `${locale}: unpriced Place keeps CompareQuickToggle`
    );
    assert.ok(
      unpricedPlaceHtml.includes('rate-stars') &&
        unpricedPlaceHtml.includes('rate-expert-stars'),
      `${locale}: unpriced Place keeps 5-star buyer and expert ratings`
    );
    assert.equal(
      unpricedPlaceHtml.includes('/10'),
      false,
      `${locale}: unpriced Place never prints /10 rating`
    );

    // 3d. Organization (both explicit entity_type='organization' and category fallback with entity_type='product')
    for (const orgVariant of [
      {
        label: 'explicit entity_type organization',
        entityType: 'organization' as const,
        categorySlug: 'real-estate-developers',
      },
      {
        label: 'org category slug with defaulted entity_type product',
        entityType: 'product' as const,
        categorySlug: 'chains',
      },
    ]) {
      const orgHtml = renderInspect({
        query: 'vinhomes-dev',
        matchedType: 'master_product',
        parsedUrl: parseEcommerceUrlOrQuery('vinhomes-dev'),
        masterProduct: {
          id: 'mp-org-2168',
          slug: 'vinhomes-org',
          name: 'Vinhomes',
          brand: 'Vingroup',
          model: 'Vinhomes',
          model_key: 'org_vinhomes',
          entity_type: orgVariant.entityType,
          // Even if stale retail-like fields exist in payload, org guards must suppress them.
          min_price: 100_000,
          max_price: 200_000,
          merchant_count: 1,
          rating_score: 4.3,
          expert_rating: 4.2,
          expert_criteria_scores: { overall: 8.4 },
          authentic_review_count: 85,
          total_reviews: 85,
          status: 'published',
          metadata: { category_slug: orgVariant.categorySlug },
        } as unknown as NonNullable<UrlInspectionResult['masterProduct']>,
        matchedOffer: placeOffer,
        allOffers: [placeOffer],
        discountAnalysis: makeDiscountAnalysis(
          'fake_discount',
          350_000,
          450_000
        ),
        priceHistory: {
          ...emptyPriceHistory,
          lowestEverPrice: 300_000,
          highestEverPrice: 400_000,
          currentMinPrice: 350_000,
        },
        radarSignal: {
          ...EMPTY_RADAR_SIGNAL,
          verdict: 'fake_sale_trap',
          fakeMarkupPct: 25,
          fakeSaleTrap: {
            platform: 'shopee',
            fakeMarkupPct: 25,
          } as NonNullable<
            NonNullable<UrlInspectionResult['radarSignal']>['fakeSaleTrap']
          >,
        },
        reviewSummary: null,
        merchantProfile: null,
        suggestions: [],
      });

      assert.equal(
        orgHtml.includes('data-testid="inspect-price-verdict-card"'),
        false,
        `${locale} (${orgVariant.label}): Organization hides Price Verdict Card`
      );
      assert.equal(
        orgHtml.includes(inspectMsgs.verdictTitle),
        false,
        `${locale} (${orgVariant.label}): Organization omits verdictTitle`
      );
      assert.equal(
        orgHtml.includes(inspectMsgs.fakeSaleWarning),
        false,
        `${locale} (${orgVariant.label}): Organization omits fakeSaleWarning`
      );
      assert.equal(
        orgHtml.includes(`>${watchlistMsgs.quickToggleBtnUnwatched}<`),
        false,
        `${locale} (${orgVariant.label}): Organization passes includeWatchlist={false} to CompareQuickToggle`
      );
      assert.equal(
        orgHtml.includes(`>${watchlistMsgs.btnWatch}<`),
        false,
        `${locale} (${orgVariant.label}): Organization never renders PriceWatchButton`
      );
      assert.equal(
        orgHtml.includes('data-testid="radar-badge"'),
        false,
        `${locale} (${orgVariant.label}): Organization hides retail RadarBadge`
      );
      assert.equal(
        orgHtml.includes(inspectMsgs.offersTableTitle),
        false,
        `${locale} (${orgVariant.label}): Organization hides retail Offers Table`
      );
      assert.ok(
        orgHtml.includes(`>${compareMsgs.quickToggleAddBtn}<`),
        `${locale} (${orgVariant.label}): Organization keeps Compare button`
      );
      assert.ok(
        orgHtml.includes('rate-stars') && orgHtml.includes('rate-expert-stars'),
        `${locale} (${orgVariant.label}): Organization renders 5-star buyer and expert ratings`
      );
      const visibleOrgHtml = orgHtml.replace(/<svg[\s\S]*?<\/svg>/g, '');
      const expectedExpertRatingAttr = locale === 'cs' ? '4,2' : '4.2';
      assert.ok(
        visibleOrgHtml.includes(`data-rating="${expectedExpertRatingAttr}"`),
        `${locale} (${orgVariant.label}): Organization renders 5-star converted expert rating`
      );
      assert.equal(
        visibleOrgHtml.includes('8.4') ||
          visibleOrgHtml.includes('8,4') ||
          visibleOrgHtml.includes('/10'),
        false,
        `${locale} (${orgVariant.label}): Organization never prints raw 10-point score`
      );
    }

    // 4. Markdown audit summary omits retail price signal/verdict when suppressed
    const inspectClientMessages = pickClientMessages(
      msgs as unknown as Record<string, unknown>,
      'inspect'
    );
    const tInspect = createTranslator({
      locale,
      messages: inspectClientMessages,
      namespace: 'inspect',
    });
    const tVerdict = createTranslator({
      locale,
      messages: inspectClientMessages,
      namespace: 'priceVerdict' as never,
    });
    const tOffers = createTranslator({
      locale,
      messages: inspectClientMessages,
      namespace: 'productDetail',
    });
    const orgMarkdown = buildInspectAuditMarkdown({
      queryInput: 'vinhomes-dev',
      origin: 'https://rate.vn',
      locale,
      t: (key, values) => tInspect(key as never, values as never),
      tVerdict: (key, values) => tVerdict(key as never, values as never),
      tOffers: (key) => tOffers(key as never),
      master: {
        slug: 'vinhomes-org',
        name: 'Vinhomes',
        brand: 'Vingroup',
        model: 'Vinhomes',
        model_key: 'org_vinhomes',
        entity_type: 'organization',
        authentic_review_count: 85,
        total_reviews: 85,
        metadata: { category_slug: 'real-estate-developers' },
      } as unknown as NonNullable<UrlInspectionResult['masterProduct']>,
      masterUserRating: 4.3,
      masterExpertRating10: 8.4,
      radarSignal: EMPTY_RADAR_SIGNAL,
      offerImplausiblyLow: false,
      matchedOfferUnavailable: false,
      discount: makeDiscountAnalysis('fake_discount', 350_000, 450_000),
      verdictPrices: {
        currentPriceVnd: 0,
        claimedOriginalVnd: 0,
        historicalLowVnd: 0,
        historicalHighVnd: 0,
      },
      merchant: null,
      safeMerchantTrust: null,
      dosafeDisplay: null,
      reviewRiskDisplay: null,
      suppressRetailPriceVerdict: true,
    });
    const expectedExpertStars = formatExpertStarsText(8.4, locale);
    assert.ok(expectedExpertStars);
    assert.ok(
      orgMarkdown.includes(expectedExpertStars),
      `${locale}: suppressed Markdown keeps 5-star expert rating`
    );
    assert.equal(
      orgMarkdown.includes(inspectMsgs.mdPriceSignal),
      false,
      `${locale}: suppressed Markdown omits retail price signal`
    );
    assert.equal(
      orgMarkdown.includes(inspectMsgs.mdPriceVerdict),
      false,
      `${locale}: suppressed Markdown omits retail price verdict`
    );
    assert.equal(
      orgMarkdown.includes('8.4') || orgMarkdown.includes('/10'),
      false,
      `${locale}: suppressed Markdown never leaks raw 10-point score`
    );
  }

  console.warn(
    '✅ DeepInspectWorkspace org/place verdict & watchlist guard suite passed'
  );
}

main().catch((err: unknown) => {
  console.error(err);
  process.exit(1);
});
