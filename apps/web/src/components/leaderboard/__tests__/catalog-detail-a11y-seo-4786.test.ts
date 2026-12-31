import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import Module from 'node:module';
import { dirname, join } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { NextIntlClientProvider } from 'next-intl';
import enMessages from '../../../../locales/en.json';
import viMessages from '../../../../locales/vi.json';
import { pickClientMessages } from '../../../lib/client-messages';
import type {
  MasterProductPriceHistorySummary,
  MerchantOffer,
} from '../../../lib/rate-domain';
import PriceHistorySection from '../../price-history/PriceHistorySection';

const here = dirname(fileURLToPath(import.meta.url));
const webSrcDir = join(here, '..', '..', '..');

type Locale = 'vi' | 'en';

const IntlProvider = NextIntlClientProvider as React.ComponentType<{
  readonly locale: string;
  readonly messages: Record<string, unknown>;
  readonly timeZone: string;
  readonly children?: React.ReactNode;
}>;

const CATALOGS: Record<Locale, Record<string, unknown>> = {
  vi: viMessages as unknown as Record<string, unknown>,
  en: enMessages as unknown as Record<string, unknown>,
};

function installCssHook() {
  const extMap = (
    Module as unknown as {
      _extensions?: Record<string, (mod: { exports: unknown }) => void>;
    }
  )._extensions;
  if (extMap && !extMap['.css']) {
    extMap['.css'] = (mod) => {
      mod.exports = new Proxy(
        {},
        {
          get: (_target, prop) =>
            typeof prop === 'string' && prop !== '__esModule'
              ? prop
              : undefined,
        }
      );
    };
  }
}

function makeFixtureData() {
  const offers: MerchantOffer[] = [
    {
      id: 'offer-shopee-1',
      platform: 'shopee',
      title: 'Apple iPhone 16 Pro Max 256GB VN/A',
      price_current: 28_990_000,
      price_original: 34_990_000,
      stock: 10,
      availability: 'in_stock',
      rating_star: 4.9,
      rating_count: 120,
      url: 'https://shopee.vn/item-i.123.1',
      merchant: {
        id: 'm-1',
        name: 'Apple Flagship Store',
        platform: 'shopee',
        is_official: true,
        rating_star: 4.9,
        follower_count: 100_000,
        location: 'VN',
        risk_score: 10,
        dosafe_risk_score: 8,
        review_risk_score: 12,
        review_risk_breakdown: { total_reviews: 50 },
      },
    } as unknown as MerchantOffer,
    {
      id: 'offer-lazada-2',
      platform: 'lazada',
      title: 'Apple iPhone 16 Pro Max 256GB Chinh hang',
      price_current: 29_490_000,
      price_original: 34_990_000,
      stock: 5,
      availability: 'in_stock',
      rating_star: 4.8,
      rating_count: 80,
      url: 'https://lazada.vn/products/item-2.html',
      merchant: {
        id: 'm-2',
        name: 'Lazada Official Tech',
        platform: 'lazada',
        is_official: false,
        rating_star: 4.8,
        follower_count: 45_000,
        location: 'VN',
        risk_score: 25,
        dosafe_risk_score: 20,
        review_risk_score: 22,
        review_risk_breakdown: { total_reviews: 40 },
      },
    } as unknown as MerchantOffer,
  ];

  const byOffer: MasterProductPriceHistorySummary['byOffer'] =
    Object.fromEntries(
      offers.map((o, i) => [
        o.id,
        {
          product_id: o.id,
          merchant_name: o.merchant.name,
          platform: o.platform,
          price_current: o.price_current,
          price_original: o.price_original,
          claimed_discount_pct: 17,
          real_discount_vs_median_pct: i === 0 ? 8 : 0,
          historical_min_price: 28_500_000,
          historical_max_price: 33_000_000,
          historical_median_price: 31_000_000,
          observation_count: 12,
          verdict: i === 0 ? 'genuine_deal' : 'normal_price',
          badge_label: 'verdict',
          explanation: 'Audit explanation',
        },
      ])
    );

  const history: MasterProductPriceHistorySummary = {
    points: offers.flatMap((o, i) => [
      {
        id: i * 2 + 1,
        product_id: o.id,
        merchant_name: o.merchant.name,
        platform: o.platform,
        is_official: o.merchant.is_official,
        price: o.price_current + 1_000_000,
        price_original: o.price_original,
        recorded_at: '2026-11-01T00:00:00Z',
        source: 'crawler' as const,
      },
      {
        id: i * 2 + 2,
        product_id: o.id,
        merchant_name: o.merchant.name,
        platform: o.platform,
        is_official: o.merchant.is_official,
        price: o.price_current,
        price_original: o.price_original,
        recorded_at: '2026-11-28T00:00:00Z',
        source: 'crawler' as const,
      },
    ]),
    lowestEverPrice: 28_500_000,
    lowestEverDate: '2026-11-15T00:00:00Z',
    lowestEverMerchant: 'Apple Flagship Store',
    highestEverPrice: 34_990_000,
    currentMinPrice: 28_990_000,
    byOffer,
    fakeDiscountCount: 0,
    genuineDealCount: 1,
  };

  return { offers, byOffer, history };
}

describe('38-vertical catalog and detail a11y/SEO hardening (DOS/Rate#4786)', () => {
  it('renders sr-only table caption, polite live region, and 44px mobile controls in ProductOffersExplorer', async () => {
    installCssHook();
    const { default: ProductOffersExplorer } =
      await import('../ProductOffersExplorer');
    const { offers, byOffer } = makeFixtureData();

    for (const locale of ['vi', 'en'] as const) {
      const messages = pickClientMessages(CATALOGS[locale], 'productDetail');
      const html = renderToStaticMarkup(
        React.createElement(
          IntlProvider,
          { locale, messages, timeZone: 'Asia/Ho_Chi_Minh' },
          React.createElement(ProductOffersExplorer, {
            productName: 'iPhone 16 Pro Max 256GB',
            productSlug: 'iphone-16-pro-max-256gb',
            offers,
            byOffer,
          })
        )
      );

      // 1. Table caption inside <table class="tbl">
      const captionMatch = html.match(
        /<table class="tbl"><caption class="sr-only">([^<]+)<\/caption>/
      );
      assert.ok(
        captionMatch,
        `${locale}: ProductOffersExplorer table must render <caption class="sr-only">`
      );
      assert.ok(
        captionMatch[1]!.includes('2'),
        `${locale}: table caption must describe the filtered offer count`
      );

      // 2. Polite live region announcing filtered offer count + active sort
      const liveRegionMatch = html.match(
        /<div[^>]*role="status"[^>]*aria-live="polite"[^>]*>([^<]+)<\/div>/
      );
      assert.ok(
        liveRegionMatch,
        `${locale}: ProductOffersExplorer must render polite role="status" live region`
      );
      assert.match(liveRegionMatch[0], /\bclass="sr-only"/);
      assert.ok(
        liveRegionMatch[1]!.includes('2'),
        `${locale}: live region must include filtered count`
      );

      // 3. Platform, Official, VNA, High-Trust buttons and Sort Select carry min-h-[44px] sm:min-h-9
      const filterButtons = [
        ...html.matchAll(/<button[^>]*aria-pressed="(?:true|false)"[^>]*>/g),
      ];
      assert.equal(
        filterButtons.length,
        6,
        `${locale}: expected 6 filter buttons (All + 2 platforms + Official + VNA + HighTrust)`
      );
      for (const [btnTag] of filterButtons) {
        assert.match(
          btnTag,
          /\bmin-h-\[44px\][^"]*\bsm:min-h-9\b/,
          `${locale}: filter button must enforce min-h-[44px] sm:min-h-9 (${btnTag})`
        );
      }

      const selectMatch = html.match(/<select[^>]*data-slot="select"[^>]*>/);
      assert.ok(selectMatch, `${locale}: sort <Select> must render`);
      assert.match(
        selectMatch[0],
        /\bmin-h-\[44px\][^"]*\bsm:min-h-9\b/,
        `${locale}: sort <Select> must enforce min-h-[44px] sm:min-h-9`
      );

      // 4. Empty-filter state keeps live region mounted and enforces 44px on Reset button
      const emptyHtml = renderToStaticMarkup(
        React.createElement(
          IntlProvider,
          { locale, messages, timeZone: 'Asia/Ho_Chi_Minh' },
          React.createElement(ProductOffersExplorer, {
            productName: 'iPhone 16 Pro Max 256GB',
            productSlug: 'iphone-16-pro-max-256gb',
            offers: [],
            byOffer: {},
          })
        )
      );
      const emptyLiveMatch = emptyHtml.match(
        /<div[^>]*role="status"[^>]*aria-live="polite"[^>]*>([^<]+)<\/div>/
      );
      assert.ok(
        emptyLiveMatch,
        `${locale}: live region must stay mounted when filteredOffers is empty`
      );
      const resetLabel = (
        CATALOGS[locale].productDetail as Record<string, string>
      ).offersResetFiltersBtn!;
      const resetBtnMatch = emptyHtml.match(
        new RegExp(
          `<button[^>]*>${resetLabel.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}<\\/button>`
        )
      );
      assert.ok(resetBtnMatch, `${locale}: reset filters button must render`);
      assert.match(
        resetBtnMatch[0],
        /\bmin-h-\[44px\][^"]*\bsm:min-h-9\b/,
        `${locale}: reset filters button must enforce min-h-[44px] sm:min-h-9`
      );
    }
  });

  it('renders sr-only merchant audit table caption and 44px mobile controls in PriceHistorySection', () => {
    const { offers, history } = makeFixtureData();

    for (const locale of ['vi', 'en'] as const) {
      const messages = pickClientMessages(CATALOGS[locale], 'productDetail');
      const expectedHeading = (
        CATALOGS[locale].productDetail as Record<string, string>
      ).priceHistoryMerchantAuditHeading!;
      const html = renderToStaticMarkup(
        React.createElement(
          IntlProvider,
          { locale, messages, timeZone: 'Asia/Ho_Chi_Minh' },
          React.createElement(PriceHistorySection, {
            productName: 'iPhone 16 Pro Max 256GB',
            categorySlug: 'smartphones',
            history,
            offers,
          })
        )
      );

      // 1. Merchant audit <table> exposes <caption class="sr-only">
      const captionMatch = html.match(
        /<table[^>]*><caption class="sr-only">([^<]+)<\/caption>/
      );
      assert.ok(
        captionMatch,
        `${locale}: merchant audit table must render <caption class="sr-only">`
      );
      assert.equal(
        captionMatch[1],
        expectedHeading.replace(/'/g, '&#x27;'),
        `${locale}: merchant audit caption must match priceHistoryMerchantAuditHeading`
      );

      // 2. Merchant filter buttons (All + 2 offers), 3 time-range buttons (30d/90d/all),
      //    and the legend original-price toggle carry min-h-[44px] sm:min-h-9 (#6973)
      const pressedButtons = [
        ...html.matchAll(/<button[^>]*aria-pressed="(?:true|false)"[^>]*>/g),
      ];
      assert.equal(
        pressedButtons.length,
        7,
        `${locale}: expected 7 pressed buttons (All + 2 merchants + 30d/90d/all + legend original toggle)`
      );
      for (const [btnTag] of pressedButtons) {
        assert.match(
          btnTag,
          /\bmin-h-\[44px\][^"]*\bsm:min-h-9\b/,
          `${locale}: merchant/range button must enforce min-h-[44px] sm:min-h-9 (${btnTag})`
        );
      }
    }
  });

  it('enforces SpeakableSpecification on CollectionPage and 44px mobile breadcrumb links on catalog and detail shells', () => {
    const catalogSrc = readFileSync(
      join(webSrcDir, 'app/[locale]/smartphones/page.tsx'),
      'utf8'
    );
    const detailSrc = readFileSync(
      join(webSrcDir, 'app/[locale]/smartphones/[slug]/page.tsx'),
      'utf8'
    );
    const offersSrc = readFileSync(
      join(webSrcDir, 'components/leaderboard/ProductOffersExplorer.tsx'),
      'utf8'
    );
    const historySrc = readFileSync(
      join(webSrcDir, 'components/price-history/PriceHistorySection.tsx'),
      'utf8'
    );

    assert.match(
      catalogSrc,
      /buildSpeakableSpecification\(\[\s*'h1',\s*'\[data-testid="catalog-hero-stats"\]',\s*\]\)/
    );
    assert.match(
      catalogSrc,
      /\.\.\.\(catalogSpeakable \? \{ speakable: catalogSpeakable \} : \{\}\)/
    );

    // Catalog breadcrumb link
    assert.match(
      catalogSrc,
      /className="inline-flex min-h-\[44px\] items-center text-fg-secondary no-underline hover:text-fg-primary hover:underline! sm:min-h-\[24px\] lg:min-h-0"/
    );

    // Detail page: both Home and Category breadcrumb links
    const detailBreadcrumbs =
      detailSrc.match(
        /className="inline-flex min-h-\[44px\] items-center text-fg-secondary no-underline hover:text-fg-primary hover:underline sm:min-h-\[24px\] lg:min-h-0"/g
      ) ?? [];
    assert.equal(
      detailBreadcrumbs.length,
      2,
      'smartphones/[slug]/page.tsx must enforce min-h-[44px] sm:min-h-[24px] lg:min-h-0 on both Home and Category breadcrumb links'
    );

    // Strict ASCII dash hygiene across all 4 touched files
    for (const [label, src] of [
      ['smartphones/page.tsx', catalogSrc],
      ['smartphones/[slug]/page.tsx', detailSrc],
      ['ProductOffersExplorer.tsx', offersSrc],
      ['PriceHistorySection.tsx', historySrc],
    ] as const) {
      assert.doesNotMatch(
        src,
        /[\u2013\u2014]|&[mn]dash;/i,
        `${label} must contain zero em-dashes, en-dashes, or HTML dash entities`
      );
    }
  });
});
