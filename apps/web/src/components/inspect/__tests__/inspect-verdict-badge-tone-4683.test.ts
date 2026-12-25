import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { NextIntlClientProvider } from 'next-intl';
import {
  AppRouterContext,
  type AppRouterInstance,
} from 'next/dist/shared/lib/app-router-context.shared-runtime';
import enMessages from '../../../../locales/en.json';
import viMessages from '../../../../locales/vi.json';
import { pickClientMessages } from '../../../lib/client-messages';
import { EMPTY_RADAR_SIGNAL } from '../../../lib/deal-radar';
import {
  parseEcommerceUrlOrQuery,
  type MerchantOffer,
  type OfferDiscountAnalysis,
  type UrlInspectionResult,
} from '../../../lib/rate-domain';
import DeepInspectSsrFacade from '../DeepInspectSsrFacade';
import DeepInspectWorkspace, {
  inspectMarkdownPriceVerdict,
  resolveInspectExportVerdictCopy,
} from '../DeepInspectWorkspace';
import { compactInspectionForClient } from '../compact-inspect-props';
import type { VerdictTranslator } from '../../../lib/discount-verdict-copy';

const LOCALES = ['vi', 'en'] as const;

const mockRouter: AppRouterInstance = {
  back: () => {},
  forward: () => {},
  refresh: () => {},
  push: () => {},
  replace: () => {},
  prefetch: () => {},
  bfcacheId: 'test-inspect-verdict-badge-4683',
};

const IntlProvider = NextIntlClientProvider as React.ComponentType<{
  locale: string;
  messages: Record<string, unknown>;
  timeZone: string;
  children?: React.ReactNode;
}>;

function makeOffer(priceCurrent: number): MerchantOffer {
  return {
    id: 'offer-main',
    platform: 'shopee',
    title: 'iPhone 16 128GB',
    price_current: priceCurrent,
    price_original: priceCurrent + 3_000_000,
    stock: 10,
    rating_star: 4.8,
    rating_count: 30,
    url: 'https://shopee.vn/item-i.2259.1001',
    availability: 'in_stock',
    merchant: {
      id: 'merchant-main',
      name: 'Shopee Mall Store',
      platform: 'shopee',
      is_official: true,
      rating_star: 4.8,
      follower_count: 5000,
      location: 'VN',
      risk_score: 10,
      dosafe_risk_score: 10,
      review_risk_score: 12,
      review_risk_breakdown: { total_reviews: 40 },
    },
  } as unknown as MerchantOffer;
}

function makeInspection(
  discountAnalysis: OfferDiscountAnalysis
): UrlInspectionResult {
  const offer = makeOffer(discountAnalysis.price_current);
  return {
    parsed: parseEcommerceUrlOrQuery(offer.url),
    matched: true,
    matchedBy: 'url',
    masterProduct: {
      id: 'master-iphone-16',
      slug: 'iphone-16-128gb',
      name: 'Apple iPhone 16 128GB',
      brand: 'Apple',
      category: 'smartphones',
      min_price: discountAnalysis.price_current,
      max_price: discountAnalysis.historical_max_price,
      avg_rating: 4.7,
      review_count: 40,
      key_specs: {},
      metadata: { category_slug: 'smartphones' },
    } as unknown as NonNullable<UrlInspectionResult['masterProduct']>,
    matchedOffer: offer,
    allOffers: [offer],
    discountAnalysis,
    priceHistory: {
      points: [],
      byOffer: {},
      lowestEverPrice: discountAnalysis.historical_min_price,
      lowestEverDate: '2026-11-28T00:00:00Z',
      lowestEverMerchant: 'Shopee Mall Store',
      highestEverPrice: discountAnalysis.historical_max_price,
      currentMinPrice: discountAnalysis.price_current,
      fakeDiscountCount: 0,
      genuineDealCount: discountAnalysis.verdict === 'genuine_deal' ? 1 : 0,
    },
    radarSignal: { ...EMPTY_RADAR_SIGNAL },
    suggestions: [],
    error: null,
  } as unknown as UrlInspectionResult;
}

function renderBothViews(
  locale: (typeof LOCALES)[number],
  inspection: UrlInspectionResult
): { workspaceHtml: string; facadeHtml: string } {
  const fullMessages = locale === 'vi' ? viMessages : enMessages;
  const clientMessages = pickClientMessages(fullMessages, 'inspect');
  const workspaceHtml = renderToStaticMarkup(
    React.createElement(
      AppRouterContext.Provider,
      { value: mockRouter },
      React.createElement(
        IntlProvider,
        { locale, messages: clientMessages, timeZone: 'Asia/Ho_Chi_Minh' },
        React.createElement(DeepInspectWorkspace, {
          initialQuery: 'https://shopee.vn/item-i.2259.1001',
          initialInspection: inspection,
        })
      )
    )
  );
  const facadeHtml = renderToStaticMarkup(
    React.createElement(
      IntlProvider,
      {
        locale,
        messages: fullMessages as Record<string, unknown>,
        timeZone: 'Asia/Ho_Chi_Minh',
      },
      React.createElement(DeepInspectSsrFacade, {
        initialQuery: 'https://shopee.vn/item-i.2259.1001',
        initialInspection: inspection,
        locale,
      })
    )
  );
  return { workspaceHtml, facadeHtml };
}

describe('/inspect verdict badge tone & median wording polish (#4683)', () => {
  it('renders green success badge ONLY for genuine_deal with observation_count >= 2', () => {
    const discount: OfferDiscountAnalysis = {
      product_id: 'offer-main',
      merchant_name: 'Shopee Mall Store',
      platform: 'shopee',
      price_current: 19_990_000,
      price_original: 24_990_000,
      claimed_discount_pct: 20,
      real_discount_vs_median_pct: 12,
      historical_min_price: 19_500_000,
      historical_max_price: 24_000_000,
      historical_median_price: 22_000_000,
      observation_count: 2,
      verdict: 'genuine_deal',
      badge_label: 'genuine_deal',
      explanation: 'Genuine deal',
    };
    const inspection = makeInspection(discount);

    for (const locale of LOCALES) {
      const msgs = locale === 'vi' ? viMessages : enMessages;
      const { workspaceHtml, facadeHtml } = renderBothViews(locale, inspection);
      for (const [name, html] of [
        ['DeepInspectWorkspace', workspaceHtml],
        ['DeepInspectSsrFacade', facadeHtml],
      ] as const) {
        assert.ok(
          html.includes('bg-status-good-bg') &&
            html.includes(msgs.inspect.genuineDiscountBadge),
          `${locale} ${name}: genuine_deal with observation_count >= 2 must render green success genuineDiscountBadge`
        );
      }
    }
  });

  it('uses neutral secondary badge with discountVerdictCopy label for normal_price (including above median)', () => {
    const discount: OfferDiscountAnalysis = {
      product_id: 'offer-main',
      merchant_name: 'Shopee Mall Store',
      platform: 'shopee',
      price_current: 23_500_000,
      price_original: null,
      claimed_discount_pct: 0,
      real_discount_vs_median_pct: -6.8,
      historical_min_price: 20_000_000,
      historical_max_price: 24_000_000,
      historical_median_price: 22_000_000,
      observation_count: 8,
      verdict: 'normal_price',
      badge_label: 'normal_price',
      explanation: 'Normal price',
    };
    const inspection = makeInspection(discount);

    for (const locale of LOCALES) {
      const msgs = locale === 'vi' ? viMessages : enMessages;
      const { workspaceHtml, facadeHtml } = renderBothViews(locale, inspection);
      for (const [name, html] of [
        ['DeepInspectWorkspace', workspaceHtml],
        ['DeepInspectSsrFacade', facadeHtml],
      ] as const) {
        assert.equal(
          html.includes(msgs.inspect.genuineDiscountBadge),
          false,
          `${locale} ${name}: normal_price must NOT show genuineDiscountBadge`
        );
        assert.equal(
          html.includes('bg-status-good-bg'),
          false,
          `${locale} ${name}: normal_price must NOT render green success badge`
        );
        assert.ok(
          html.includes(
            `bg-surface text-fg-secondary border-border-strong max-w-full self-center text-left whitespace-normal">${msgs.priceVerdict.labelNormal}</span>`
          ),
          `${locale} ${name}: normal_price must render neutral secondary badge with labelNormal`
        );
        const expectedAboveMedianExplain =
          locale === 'vi'
            ? 'Giá hiện tại 23.500.000 ₫; trung vị lịch sử 22.000.000 ₫.'
            : 'Current price 23,500,000 ₫; historical median 22,000,000 ₫.';
        assert.ok(
          html.includes(expectedAboveMedianExplain),
          `${locale} ${name}: above-median normal_price must render accurate neutral comparison explanation`
        );
        assert.equal(
          html.includes(
            locale === 'vi'
              ? 'khớp với mức trung vị lịch sử'
              : 'matches the historical median'
          ),
          false,
          `${locale} ${name}: above-median normal_price must NOT claim it matches the historical median`
        );
      }
    }
  });

  it('requires observation_count >= 2 before claiming a green price-history match on genuine_deal', () => {
    const discount: OfferDiscountAnalysis = {
      product_id: 'offer-main',
      merchant_name: 'Shopee Mall Store',
      platform: 'shopee',
      price_current: 19_990_000,
      price_original: 24_990_000,
      claimed_discount_pct: 20,
      real_discount_vs_median_pct: 12,
      historical_min_price: 19_990_000,
      historical_max_price: 19_990_000,
      historical_median_price: 19_990_000,
      observation_count: 1,
      verdict: 'genuine_deal',
      badge_label: 'genuine_deal',
      explanation: 'Single observation',
    };
    const inspection = makeInspection(discount);

    for (const locale of LOCALES) {
      const msgs = locale === 'vi' ? viMessages : enMessages;
      const { workspaceHtml, facadeHtml } = renderBothViews(locale, inspection);
      for (const [name, html] of [
        ['DeepInspectWorkspace', workspaceHtml],
        ['DeepInspectSsrFacade', facadeHtml],
      ] as const) {
        assert.equal(
          html.includes(msgs.inspect.genuineDiscountBadge),
          false,
          `${locale} ${name}: observation_count=1 must NOT show genuineDiscountBadge`
        );
        assert.equal(
          html.includes('bg-status-good-bg'),
          false,
          `${locale} ${name}: observation_count=1 must NOT render green success badge`
        );
        assert.ok(
          html.includes(
            `bg-surface text-fg-secondary border-border-strong max-w-full self-center text-left whitespace-normal">${msgs.inspect.limitedPriceHistoryBadge}</span>`
          ),
          `${locale} ${name}: observation_count=1 must render neutral secondary badge with limitedPriceHistoryBadge`
        );
        assert.equal(
          html.includes(`>${msgs.priceVerdict.labelGenuine}</span>`),
          false,
          `${locale} ${name}: observation_count=1 must NOT claim labelGenuine`
        );
        assert.equal(
          html.includes(`>${msgs.priceVerdict.labelHistoricLow}</span>`),
          false,
          `${locale} ${name}: observation_count=1 must NOT claim labelHistoricLow`
        );
        assert.ok(
          html.includes(msgs.inspect.limitedPriceHistoryExplain),
          `${locale} ${name}: observation_count=1 genuine_deal must render limitedPriceHistoryExplain`
        );
        assert.equal(
          html.includes(
            locale === 'vi' ? 'thấp hơn' : 'below the historical median'
          ),
          false,
          `${locale} ${name}: observation_count=1 genuine_deal must NOT render explainGenuine`
        );
        assert.equal(
          html.includes(
            locale === 'vi'
              ? 'Đang ở vùng giá thấp nhất ghi nhận được'
              : 'At the lowest price recorded'
          ),
          false,
          `${locale} ${name}: observation_count=1 genuine_deal must NOT render explainHistoricLow`
        );
      }
    }

    // Also verify single-observation genuine_deal without strikethrough (historic-low branch)
    const historicLowSingleObs: OfferDiscountAnalysis = {
      ...discount,
      price_original: null,
      claimed_discount_pct: 0,
      real_discount_vs_median_pct: 0,
    };
    const historicLowInspection = makeInspection(historicLowSingleObs);
    for (const locale of LOCALES) {
      const msgs = locale === 'vi' ? viMessages : enMessages;
      const { workspaceHtml, facadeHtml } = renderBothViews(
        locale,
        historicLowInspection
      );
      for (const [name, html] of [
        ['DeepInspectWorkspace', workspaceHtml],
        ['DeepInspectSsrFacade', facadeHtml],
      ] as const) {
        assert.ok(
          html.includes(msgs.inspect.limitedPriceHistoryExplain),
          `${locale} ${name}: observation_count=1 historic-low genuine_deal must render limitedPriceHistoryExplain`
        );
        assert.equal(
          html.includes(
            locale === 'vi'
              ? 'Đang ở vùng giá thấp nhất ghi nhận được'
              : 'At the lowest price recorded'
          ),
          false,
          `${locale} ${name}: observation_count=1 historic-low genuine_deal must NOT render explainHistoricLow`
        );
      }
    }
  });

  it('uses "Dưới giá trung vị" in vi.json radarBelowMedianPillCurrency', () => {
    assert.ok(
      viMessages.inspect.radarBelowMedianPillCurrency.startsWith(
        'Dưới giá trung vị:'
      )
    );
    assert.equal(
      viMessages.inspect.radarBelowMedianPillCurrency.includes('trung bình'),
      false
    );
  });

  it('aligns Markdown and CSV export verdict copy for single-observation genuine_deal (#4690)', () => {
    const makeTranslator =
      (dict: Record<string, string>): VerdictTranslator =>
      (key, values = {}) => {
        const msg = dict[key];
        assert.ok(msg, `missing priceVerdict.${key}`);
        return msg.replace(/\{(\w+)\}/g, (_, name: string) =>
          String(values[name] ?? '')
        );
      };

    const singleObsWithOriginal: OfferDiscountAnalysis = {
      product_id: 'offer-main',
      merchant_name: 'Shopee Mall Store',
      platform: 'shopee',
      price_current: 19_990_000,
      price_original: 24_990_000,
      claimed_discount_pct: 20,
      real_discount_vs_median_pct: 12,
      historical_min_price: 19_990_000,
      historical_max_price: 19_990_000,
      historical_median_price: 19_990_000,
      observation_count: 1,
      verdict: 'genuine_deal',
      badge_label: 'genuine_deal',
      explanation: 'Single observation',
    };
    const singleObsHistoricLow: OfferDiscountAnalysis = {
      ...singleObsWithOriginal,
      price_original: null,
      claimed_discount_pct: 0,
      real_discount_vs_median_pct: 0,
    };
    const multiObsGenuine: OfferDiscountAnalysis = {
      ...singleObsWithOriginal,
      observation_count: 2,
      historical_median_price: 22_000_000,
      historical_max_price: 24_000_000,
    };

    for (const locale of LOCALES) {
      const msgs = locale === 'vi' ? viMessages : enMessages;
      const tVerdict = makeTranslator(msgs.priceVerdict);
      const limitedCopy = {
        label: msgs.inspect.limitedPriceHistoryBadge,
        explanation: msgs.inspect.limitedPriceHistoryExplain,
      };

      for (const singleObs of [singleObsWithOriginal, singleObsHistoricLow]) {
        const md = inspectMarkdownPriceVerdict(
          tVerdict,
          singleObs,
          locale,
          limitedCopy
        );
        assert.equal(
          md,
          `**${msgs.inspect.limitedPriceHistoryBadge}** (${msgs.inspect.limitedPriceHistoryExplain})`,
          `${locale}: Markdown export must match limited-history badge and explanation`
        );

        const csvLabel = resolveInspectExportVerdictCopy(
          tVerdict,
          singleObs,
          locale,
          limitedCopy
        ).label;
        assert.equal(
          csvLabel,
          msgs.inspect.limitedPriceHistoryBadge,
          `${locale}: CSV export must use limitedPriceHistoryBadge for observation_count=1`
        );
      }

      const multiMd = inspectMarkdownPriceVerdict(
        tVerdict,
        multiObsGenuine,
        locale,
        limitedCopy
      );
      assert.ok(
        multiMd.startsWith(`**${msgs.priceVerdict.labelGenuine}** (`),
        `${locale}: observation_count >= 2 keeps genuine deal Markdown verdict`
      );
      const multiCsv = resolveInspectExportVerdictCopy(
        tVerdict,
        multiObsGenuine,
        locale,
        limitedCopy
      ).label;
      assert.equal(
        multiCsv,
        msgs.priceVerdict.labelGenuine,
        `${locale}: observation_count >= 2 keeps genuine deal CSV label`
      );

      // End-to-end compaction regression: compactInspectionForClient must
      // preserve observation_count on priceHistory.byOffer entries so SSR
      // /inspect CSV exports keep labelGenuine / labelHistoricLow when
      // observation_count >= 2 and use limitedPriceHistoryBadge when < 2.
      const multiObsHistoricLow: OfferDiscountAnalysis = {
        ...multiObsGenuine,
        product_id: 'offer-historic-low',
        price_original: null,
        claimed_discount_pct: 0,
        real_discount_vs_median_pct: 0,
      };
      const baseInspection = makeInspection(multiObsGenuine);
      baseInspection.priceHistory!.byOffer = {
        'offer-multi-genuine': multiObsGenuine,
        'offer-multi-historic-low': multiObsHistoricLow,
        'offer-single-obs': singleObsWithOriginal,
      };
      const compacted = compactInspectionForClient(baseInspection);
      assert.ok(compacted?.priceHistory?.byOffer);

      const compactedMultiGenuine =
        compacted.priceHistory.byOffer['offer-multi-genuine']!;
      const compactedMultiHistoricLow =
        compacted.priceHistory.byOffer['offer-multi-historic-low']!;
      const compactedSingleObs =
        compacted.priceHistory.byOffer['offer-single-obs']!;

      assert.equal(compactedMultiGenuine.observation_count, 2);
      assert.equal(compactedMultiHistoricLow.observation_count, 2);
      assert.equal(compactedSingleObs.observation_count, 1);

      assert.equal(
        resolveInspectExportVerdictCopy(
          tVerdict,
          compactedMultiGenuine,
          locale,
          limitedCopy
        ).label,
        msgs.priceVerdict.labelGenuine,
        `${locale}: compacted byOffer with observation_count >= 2 keeps labelGenuine`
      );
      assert.equal(
        resolveInspectExportVerdictCopy(
          tVerdict,
          compactedMultiHistoricLow,
          locale,
          limitedCopy
        ).label,
        msgs.priceVerdict.labelHistoricLow,
        `${locale}: compacted byOffer with observation_count >= 2 keeps labelHistoricLow`
      );
      assert.equal(
        resolveInspectExportVerdictCopy(
          tVerdict,
          compactedSingleObs,
          locale,
          limitedCopy
        ).label,
        msgs.inspect.limitedPriceHistoryBadge,
        `${locale}: compacted byOffer with observation_count = 1 uses limitedPriceHistoryBadge`
      );
    }
  });

  it('suppresses Omnibus buy_now_floor and discount badge for an already-activated matchedOffer against 90+ days of new-unit history (DOS/Rate#4818)', () => {
    const activatedOffer = {
      ...makeOffer(18_000_000),
      id: 'offer-activated-s25',
      title:
        '(kích t12) Điện thoại Samsung Galaxy S25 Ultra 12/256GB - Hàng Chính Hãng',
      price_current: 18_000_000,
      price_original: 25_990_000,
      merchant: {
        ...makeOffer(18_000_000).merchant,
        id: 'merchant-tech-lab',
        name: 'tech_lab',
        is_official: false,
        follower_count: 4,
      },
    } as unknown as MerchantOffer;
    const newOffer = {
      ...makeOffer(23_990_000),
      id: 'offer-new-s25',
      platform: 'hoangha',
      title: 'Samsung Galaxy S25 Ultra 12GB/256GB Chính Hãng',
      price_current: 23_990_000,
      price_original: 27_990_000,
      merchant: {
        ...makeOffer(23_990_000).merchant,
        id: 'merchant-hoangha',
        name: 'Hoàng Hà Mobile',
        platform: 'hoangha',
        is_official: true,
        follower_count: 50_000,
      },
    } as unknown as MerchantOffer;

    // 100 days of new-unit history with wide spread so Omnibus cycle90d would
    // normally fire buy_now_floor for an 18M price.
    const anchorMs = Date.parse('2026-12-20T00:00:00.000Z');
    const dayMs = 24 * 60 * 60 * 1000;
    const historyPrices = [
      27_990_000, 27_490_000, 26_990_000, 26_490_000, 25_990_000, 25_490_000,
      24_990_000, 24_490_000, 23_990_000, 24_490_000, 23_990_000,
    ];
    const points = historyPrices.map((price, idx) => ({
      date: new Date(anchorMs - (100 - idx * 10) * dayMs).toISOString(),
      price,
      originalPrice: 28_990_000,
      merchant: 'Hoàng Hà Mobile',
      platform: 'hoangha',
      product_id: 'offer-new-s25',
      source: 'price_history' as const,
    }));

    const inspection: UrlInspectionResult = {
      ...makeInspection({
        product_id: 'offer-activated-s25',
        merchant_name: 'tech_lab',
        platform: 'shopee',
        price_current: 18_000_000,
        price_original: 25_990_000,
        claimed_discount_pct: 31,
        real_discount_vs_median_pct: 29,
        historical_min_price: 23_990_000,
        historical_max_price: 27_990_000,
        historical_median_price: 25_490_000,
        observation_count: 11,
        verdict: 'genuine_deal',
        badge_label: 'genuine_deal',
        explanation: 'Genuine deal',
      }),
      matchedOffer: activatedOffer,
      allOffers: [activatedOffer, newOffer],
      priceHistory: {
        points,
        byOffer: {},
        lowestEverPrice: 23_990_000,
        lowestEverDate: points[8]!.date,
        lowestEverMerchant: 'Hoàng Hà Mobile',
        highestEverPrice: 27_990_000,
        currentMinPrice: 23_990_000,
        fakeDiscountCount: 0,
        genuineDealCount: 0,
      },
    } as unknown as UrlInspectionResult;

    for (const locale of LOCALES) {
      const msgs = locale === 'vi' ? viMessages : enMessages;
      const { workspaceHtml, facadeHtml } = renderBothViews(locale, inspection);
      for (const [name, html] of [
        ['DeepInspectWorkspace', workspaceHtml],
        ['DeepInspectSsrFacade', facadeHtml],
      ] as const) {
        assert.ok(
          html.includes('data-testid="inspect-non-new-listing"') &&
            html.includes(msgs.inspect.nonNewListingBadge) &&
            html.includes(msgs.inspect.nonNewListingExplain),
          `${locale} ${name}: activated matchedOffer must render nonNewListingBadge and notice`
        );
        assert.equal(
          html.includes(msgs.inspect.genuineDiscountBadge),
          false,
          `${locale} ${name}: activated matchedOffer must NOT render genuineDiscountBadge`
        );
        assert.equal(
          html.includes(msgs.priceVerdict.oTitle),
          false,
          `${locale} ${name}: activated matchedOffer must NOT render Omnibus 30d/90d audit card`
        );
        assert.equal(
          html.includes(msgs.priceVerdict.oCyc),
          false,
          `${locale} ${name}: activated matchedOffer must NOT render 90-day cycle buy-now signal`
        );
      }
    }

    // Activated-only inspection (no new-unit offers): watchableMinPriceVnd must
    // stay 0 rather than falling back to the 18M activated listing price.
    const activatedOnlyInspection: UrlInspectionResult = {
      ...inspection,
      masterProduct: {
        ...inspection.masterProduct!,
        min_price: 18_000_000,
      },
      allOffers: [activatedOffer],
      priceHistory: {
        points: [],
        byOffer: {},
        lowestEverPrice: 0,
        lowestEverDate: null,
        lowestEverMerchant: null,
        highestEverPrice: 0,
        currentMinPrice: 0,
        fakeDiscountCount: 0,
        genuineDealCount: 0,
      },
    } as unknown as UrlInspectionResult;
    for (const locale of LOCALES) {
      const msgs = locale === 'vi' ? viMessages : enMessages;
      const { workspaceHtml, facadeHtml } = renderBothViews(
        locale,
        activatedOnlyInspection
      );
      for (const [name, html] of [
        ['DeepInspectWorkspace', workspaceHtml],
        ['DeepInspectSsrFacade', facadeHtml],
      ] as const) {
        assert.equal(
          html.includes(msgs.watchlist.btnWatch),
          false,
          `${locale} ${name}: activated-only inspection must NOT render PriceWatchButton with activated listing price`
        );
      }
    }
  });
});
