import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { NextIntlClientProvider } from 'next-intl';
import enMessages from '../../../../locales/en.json';
import viMessages from '../../../../locales/vi.json';
import { pickClientMessages } from '../../../lib/client-messages';
import type { CrossPlatformDealRadarResponse } from '../../../lib/deal-radar';
import type { LiveCouponItem } from '../../../lib/live-coupons';
import DealFinderWorkspace from '../DealFinderWorkspace';
import LiveCouponsSection from '../LiveCouponsSection';

const here = path.dirname(fileURLToPath(import.meta.url));
const webSrcDir = path.resolve(here, '..', '..', '..');

const IntlProvider = NextIntlClientProvider as React.ComponentType<{
  locale: string;
  messages: Record<string, unknown>;
  timeZone: string;
  children?: React.ReactNode;
}>;

const localeCatalogs = {
  vi: viMessages as unknown as Record<string, unknown>,
  en: enMessages as unknown as Record<string, unknown>,
} as const;

const sampleCoupons: LiveCouponItem[] = [
  {
    id: 'coupon-shopee-1',
    domain: 'shopee.vn',
    storeName: 'Shopee',
    code: 'SALE1212',
    description: '10% off up to 500K VND on orders from 300K VND',
    outboundUrl: 'https://shopee.vn',
    expiresDateLabel: '31/12/2026',
  },
  {
    id: 'coupon-tiki-1',
    domain: 'tiki.vn',
    storeName: 'Tiki',
    code: 'TIKI30K',
    description: '30K VND off on orders from 399K VND',
    outboundUrl: 'https://tiki.vn',
    expiresDateLabel: '15/12/2026',
  },
];

const sampleDealRadar: CrossPlatformDealRadarResponse = {
  generatedAt: '2026-12-14T00:00:00Z',
  categoryFilter: 'all',
  totalOffersAnalyzed: 921,
  totalClustersAnalyzed: 100,
  totalMerchantsAnalyzed: 18,
  genuineDeals: [
    {
      id: 'g-cls-1',
      verdict: 'genuine_all_time_low',
      verdictBadgeVi: 'Lowest across 22 stores',
      productSlug: 'iphone-16-pro-max-256gb',
      productName: 'iPhone 16 Pro Max 256GB',
      brand: 'Apple',
      categorySlug: 'smartphones',
      productHref: '/smartphones/iphone-16-pro-max-256gb',
      imageUrl: null,
      platform: 'shopee',
      merchantId: 'm-1',
      merchantName: 'Apple Flagship Store',
      isOfficialMall: true,
      merchantRiskScore: 5,
      priceCurrent: 28_990_000,
      priceOriginal: 34_990_000,
      marketMedianPrice: 31_500_000,
      marketMinPrice: 28_990_000,
      marketMaxPrice: 34_990_000,
      savingsVsMedianVnd: 2_510_000,
      savingsVsMedianPct: 8.0,
      marketOfferCount: 8,
      claimedDiscountPct: 17.1,
      fakeMarkupPct: 0,
      jreviewsScore10: 9.0,
      offerUrl: 'https://shopee.vn/item-1',
      explanationVi: 'Verified below market median',
    },
    {
      id: 'g-cls-2',
      verdict: 'best_market_deal',
      verdictBadgeVi: 'Below market median',
      productSlug: 'galaxy-s25-ultra-256gb',
      productName: 'Samsung Galaxy S25 Ultra 256GB',
      brand: 'Samsung',
      categorySlug: 'smartphones',
      productHref: '/smartphones/galaxy-s25-ultra-256gb',
      imageUrl: null,
      platform: 'cellphones',
      merchantId: 'm-2',
      merchantName: 'CellphoneS',
      isOfficialMall: true,
      merchantRiskScore: 8,
      priceCurrent: 26_490_000,
      priceOriginal: 33_990_000,
      marketMedianPrice: 29_500_000,
      marketMinPrice: 26_490_000,
      marketMaxPrice: 33_990_000,
      savingsVsMedianVnd: 3_010_000,
      savingsVsMedianPct: 10.2,
      marketOfferCount: 6,
      claimedDiscountPct: 22.1,
      fakeMarkupPct: 0,
      jreviewsScore10: 8.8,
      offerUrl: 'https://cellphones.com.vn/item-2',
      explanationVi: 'Verified below market median',
    },
  ],
  fakeSaleTraps: [
    {
      id: 't-cls-1',
      verdict: 'inflated_fake_sale',
      verdictBadgeVi: 'List price above median',
      productSlug: 'huawei-watch-6',
      productName: 'Huawei Watch 6',
      brand: 'Huawei',
      categorySlug: 'smartwatches',
      productHref: '/smartwatches/huawei-watch-6',
      imageUrl: null,
      platform: 'lazada',
      merchantId: 'm-3',
      merchantName: 'Viettel Store Official',
      isOfficialMall: true,
      merchantRiskScore: 15,
      priceCurrent: 10_910_000,
      priceOriginal: 38_290_000,
      marketMedianPrice: 10_910_000,
      marketMinPrice: 10_500_000,
      marketMaxPrice: 11_900_000,
      savingsVsMedianVnd: 0,
      savingsVsMedianPct: 0,
      marketOfferCount: 5,
      claimedDiscountPct: 71.5,
      fakeMarkupPct: 68.5,
      jreviewsScore10: 8.0,
      offerUrl: 'https://lazada.vn/item-3',
      explanationVi: 'Inflated original price above median',
    },
  ],
  priceSpreadLeaders: [
    {
      id: 's-cls-1',
      productSlug: 'iphone-16-pro-max-256gb',
      productName: 'iPhone 16 Pro Max 256GB',
      brand: 'Apple',
      categorySlug: 'smartphones',
      productHref: '/smartphones/iphone-16-pro-max-256gb',
      imageUrl: null,
      platformCount: 4,
      cheapestPlatform: 'shopee',
      cheapestMerchantName: 'Apple Flagship Store',
      cheapestOfferUrl: 'https://shopee.vn/item-1',
      priciestPlatform: 'cellphones',
      priciestMerchantName: 'CellphoneS',
      minPrice: 28_990_000,
      maxPrice: 34_990_000,
      medianPrice: 31_500_000,
      spreadVnd: 6_000_000,
      spreadPct: 20.7,
      offerCount: 8,
      explanationVi: 'Wide price spread across stores',
    },
  ],
};

describe('/deals desktop CLS and accessibility regression guards (DOS/Rate#3894)', () => {
  const dealsPageSrc = readFileSync(
    path.join(webSrcDir, 'app/[locale]/deals/page.tsx'),
    'utf8'
  );
  const workspaceSrc = readFileSync(
    path.join(webSrcDir, 'components/deals/DealFinderWorkspace.tsx'),
    'utf8'
  );
  const couponsSrc = readFileSync(
    path.join(webSrcDir, 'components/deals/LiveCouponsSection.tsx'),
    'utf8'
  );

  test('deals hero row uses non-wrapping breakpoint layout without redundant eyebrow or forced subtitle dead space', () => {
    const heroCardMatch = dealsPageSrc.match(
      /<Card className="rate-scoreboard-dark[\s\S]*?<\/Card>/
    );
    assert.ok(heroCardMatch, 'deals/page.tsx must render hero Card');
    const heroCard = heroCardMatch[0];

    assert.match(
      heroCard,
      /flex flex-col gap-\[12px\] xl:flex-row xl:items-center xl:justify-between/,
      'hero outer container must switch from flex-col to xl:flex-row without outer flex-wrap'
    );
    assert.doesNotMatch(
      heroCard,
      /flex flex-wrap items-center justify-between gap-\[16px\]/,
      'hero outer container must not use flex-wrap that causes desktop CLS on font load'
    );
    assert.match(
      heroCard,
      /min-w-0 max-w-\[740px\] xl:flex-1/,
      'hero text column must flex-1 with min-w-0 so it absorbs minor font width deltas'
    );
    assert.doesNotMatch(
      heroCard,
      /rate-eyebrow/,
      'hero card must omit the redundant stacked eyebrow above h1 (#7102)'
    );
    assert.match(
      heroCard,
      /data-testid="deals-hero-subtitle"/,
      'hero subtitle must preserve data-testid="deals-hero-subtitle" for JSON-LD speakable'
    );
    assert.match(
      heroCard,
      /max-w-\[640px\]/,
      'hero subtitle must preserve max-w-[640px] measure'
    );
    assert.doesNotMatch(
      heroCard,
      /min-h-\[3em\]/,
      'hero subtitle must drop forced min-h-[3em] dead vertical space (#7102)'
    );
    assert.match(
      heroCard,
      /flex shrink-0 flex-wrap gap-\[8px\]/,
      'hero CTA group must keep shrink-0 on desktop row'
    );
    assert.equal(
      /[\u2013\u2014]/.test(dealsPageSrc),
      false,
      'deals/page.tsx must not contain em-dashes or en-dashes'
    );
  });

  test('DealFinderWorkspace prevents font-swap row wraps in radar store filter, campaign filter, and radar item meta', () => {
    // 1. Radar store filter must use a fixed-column CSS grid inside its
    // closed-by-default <details> disclosure (DOS/Rate#6936) rather than
    // flex-wrap so font metric deltas cannot jump chips across flex rows.
    assert.match(
      workspaceSrc,
      /className="mt-\[10px\] grid grid-cols-2 gap-\[8px\] sm:grid-cols-3 md:grid-cols-4 xl:grid-cols-5"[\s\S]{0,160}data-testid="radar-store-filter"/,
      'radar-store-filter must use a responsive fixed-column CSS grid'
    );
    assert.doesNotMatch(
      workspaceSrc,
      /flex flex-wrap items-center gap-\[8px\]"[\s\S]{0,160}data-testid="radar-store-filter"/,
      'radar-store-filter must not use flex-wrap across multi-row store chips'
    );

    // 2. Seasonal campaign filter lives inside #dealsFilterSheet drawer with
    // block label above the chip group.
    assert.match(
      workspaceSrc,
      /<span className="mb-\[8px\] block text-\[13px\] font-semibold text-fg-secondary">\s*\{t\('campaignFilterLabel'\)\}\s*<\/span>\s*<div\s+data-testid="deals-seasonal-campaign-filter"/,
      'campaign filter must stack its label above the chip row inside filter sheet'
    );

    // 3. Genuine-deal and fake-sale radar item meta rows stack StoreBadge and
    // reference price vertically so long prices never wrap on font load.
    const stackedMetaMatches = workspaceSrc.match(
      /className="rate-radar-item-meta mt-\[2px\] flex flex-col items-start gap-\[2px\]"/g
    );
    assert.equal(
      stackedMetaMatches?.length,
      2,
      'genuine deals and fake-sale trap radar items must stack meta rows vertically'
    );
    assert.match(
      workspaceSrc,
      /className="rate-radar-item-meta mt-\[2px\] flex flex-nowrap items-center gap-x-\[6px\] overflow-hidden"/,
      'price spread radar meta row must use flex-nowrap overflow-hidden'
    );
    assert.equal(
      /[\u2013\u2014]/.test(workspaceSrc),
      false,
      'DealFinderWorkspace.tsx must not contain em-dashes or en-dashes'
    );
  });

  test('DealFinderWorkspace SSR emits fixed-grid store filter and non-wrapping radar meta across vi, en, and cs', () => {
    for (const [locale, fullMessages] of Object.entries(localeCatalogs)) {
      const messages = pickClientMessages(fullMessages, 'deals');
      const html = renderToStaticMarkup(
        React.createElement(
          IntlProvider,
          { locale, messages, timeZone: 'Asia/Ho_Chi_Minh' },
          React.createElement(DealFinderWorkspace, {
            products: [],
            dealRadar: sampleDealRadar,
          })
        )
      );

      assert.ok(
        html.includes(
          'grid grid-cols-2 gap-[8px] sm:grid-cols-3 md:grid-cols-4 xl:grid-cols-5'
        ),
        `${locale}: SSR radar store filter must render fixed responsive CSS grid`
      );
      assert.match(
        html,
        /role="group"[^>]*aria-label="[^"]+"[^>]*data-testid="radar-store-filter"/,
        `${locale}: SSR radar store filter must keep group role and aria-label`
      );
      assert.ok(
        html.includes('data-testid="radar-store-chip-all"') &&
          html.includes('data-testid="radar-store-chip-shopee"') &&
          html.includes('data-testid="radar-store-chip-cellphones"') &&
          html.includes('w-full min-w-0 justify-start') &&
          html.includes('shrink-0 tabular-nums') &&
          html.includes('aria-pressed="true"'),
        `${locale}: SSR radar store filter chips must preserve grid sizing, count stability, and pressed state`
      );
      assert.ok(
        html.includes('data-testid="radar-store-filter-details"') &&
          !html.includes('data-testid="radar-store-filter-details" open'),
        `${locale}: SSR radar store filter details must be collapsed by default`
      );
      assert.ok(
        html.includes('data-testid="deals-toolbar-card"') &&
          !html.includes('data-testid="deals-active-filters"'),
        `${locale}: SSR default toolbar must omit active-filter chip row`
      );
      assert.ok(
        html.includes(
          'rate-radar-item-meta mt-[2px] flex flex-col items-start gap-[2px]'
        ),
        `${locale}: SSR radar items must use stacked meta layout`
      );
      assert.ok(
        html.includes(
          'rate-radar-item-meta mt-[2px] flex flex-nowrap items-center gap-x-[6px] overflow-hidden'
        ) && html.includes('shrink-0 text-[12px] text-fg-muted">vs</span>'),
        `${locale}: SSR spread leaders must use non-wrapping meta layout with shrink-0 vs separator`
      );
    }
  });

  test('LiveCouponsSection avoids low-contrast text-fg-muted on bg-elevated coupon cards', () => {
    // In light mode, text-fg-muted (#64748b) on bg-elevated (#f1f5f9) is 4.34:1
    // (< 4.5:1 WCAG AA), causing Lighthouse Accessibility 97 on /deals.
    assert.equal(
      couponsSrc.includes('text-fg-muted'),
      false,
      'LiveCouponsSection.tsx must not use text-fg-muted on bg-elevated surfaces'
    );
    assert.equal(
      couponsSrc.includes('rate-eyebrow') ||
        couponsSrc.includes('couponsEyebrow'),
      false,
      'LiveCouponsSection.tsx must not render redundant stacked couponsEyebrow (#7114)'
    );
    assert.ok(
      couponsSrc.includes('text-[12px] text-fg-secondary'),
      'coupon expiry date must use text-fg-secondary for >= 4.5:1 light-mode contrast'
    );
    assert.equal(
      /[\u2013\u2014]/.test(couponsSrc),
      false,
      'LiveCouponsSection.tsx must not contain em-dashes or en-dashes'
    );
  });

  test('LiveCouponsSection SSR renders high-contrast expiry labels across vi, en, and cs', () => {
    for (const [locale, fullMessages] of Object.entries(localeCatalogs)) {
      const messages = pickClientMessages(fullMessages, 'deals');
      const html = renderToStaticMarkup(
        React.createElement(
          IntlProvider,
          { locale, messages, timeZone: 'Asia/Ho_Chi_Minh' },
          React.createElement(LiveCouponsSection, { coupons: sampleCoupons })
        )
      );

      assert.ok(
        html.includes('id="live-coupons"'),
        `${locale}: SSR must render #live-coupons container`
      );
      assert.ok(
        html.includes('31/12/2026'),
        `${locale}: SSR must render coupon expiry date`
      );
      assert.ok(
        html.includes('text-[12px] text-fg-secondary'),
        `${locale}: SSR expiry label must use text-fg-secondary`
      );
      assert.equal(
        html.includes('text-fg-muted'),
        false,
        `${locale}: SSR coupon section must not emit low-contrast text-fg-muted`
      );
      assert.ok(
        html.includes('rel="noopener noreferrer nofollow sponsored"'),
        `${locale}: SSR coupon CTA must enforce rel="noopener noreferrer nofollow sponsored"`
      );
    }
  });

  test('LiveCouponsSection omits Apply CTA for hostile outboundUrl values while keeping safe coupons intact', () => {
    const longWrappedAffiliateUrl = `https://go.isclix.com/deep_link/123456789?url=${encodeURIComponent(
      `https://shopee.vn/product-slug-${'a'.repeat(420)}?sp_atk=abc&xptdk=def`
    )}&utm_source=rate_vn&utm_medium=coupons`;
    assert.ok(
      longWrappedAffiliateUrl.length > 500 &&
        longWrappedAffiliateUrl.length <= 2_048,
      'fixture must represent a legitimate >500-char wrapped affiliate URL'
    );

    const mixedCoupons: LiveCouponItem[] = [
      {
        ...sampleCoupons[0]!,
        id: 'safe-affiliate-long',
        code: 'SAFEAFF',
        outboundUrl: longWrappedAffiliateUrl,
      },
      {
        ...sampleCoupons[0]!,
        id: 'hostile-js',
        code: 'JSBAD',
        outboundUrl: 'javascript:alert(1)',
      },
      {
        ...sampleCoupons[0]!,
        id: 'hostile-data',
        code: 'DATABAD',
        outboundUrl: 'data:text/html,<script>alert(1)</script>',
      },
      {
        ...sampleCoupons[0]!,
        id: 'hostile-creds',
        code: 'CREDBAD',
        outboundUrl: 'https://user:pass@shopee.vn/deal',
      },
      {
        ...sampleCoupons[0]!,
        id: 'hostile-surrogate',
        code: 'SURBAD',
        outboundUrl: 'https://shopee.vn/\uD800deal',
      },
      {
        ...sampleCoupons[0]!,
        id: 'hostile-localhost',
        code: 'LOCALBAD',
        outboundUrl: 'http://localhost:3000/deal',
      },
    ];

    const extraHostileCoupons: LiveCouponItem[] = [
      {
        ...sampleCoupons[0]!,
        id: 'hostile-private-ip',
        code: 'IPBAD',
        outboundUrl: 'http://192.168.1.10/deal',
      },
      {
        ...sampleCoupons[0]!,
        id: 'hostile-oversized',
        code: 'LONGBAD',
        outboundUrl: `https://shopee.vn/deal/${'x'.repeat(2_100)}`,
      },
    ];

    const messages = pickClientMessages(localeCatalogs.en, 'deals');
    const html = renderToStaticMarkup(
      React.createElement(
        IntlProvider,
        { locale: 'en', messages, timeZone: 'Asia/Ho_Chi_Minh' },
        React.createElement(LiveCouponsSection, { coupons: mixedCoupons })
      )
    );

    const anchorMatches = html.match(/<a\b[^>]*>/g) ?? [];
    assert.equal(
      anchorMatches.length,
      1,
      'only the single safe affiliate coupon must render an Apply CTA anchor'
    );
    assert.ok(
      anchorMatches[0]!.includes(
        'rel="noopener noreferrer nofollow sponsored"'
      ),
      'safe affiliate CTA must enforce rel="noopener noreferrer nofollow sponsored"'
    );
    assert.ok(
      anchorMatches[0]!.includes('https://go.isclix.com/deep_link/123456789?'),
      'legitimate >500-char wrapped affiliate URL must remain clickable'
    );
    assert.equal(
      html.includes('javascript:') ||
        html.includes('data:text/html') ||
        html.includes('user:pass') ||
        html.includes('localhost:3000'),
      false,
      'hostile outboundUrl schemes/hosts must never appear in rendered HTML'
    );
    assert.ok(
      html.includes('SAFEAFF') &&
        html.includes('JSBAD') &&
        html.includes('LOCALBAD'),
      'coupon codes remain visible even when hostile outbound CTAs are safely omitted'
    );

    const extraHtml = renderToStaticMarkup(
      React.createElement(
        IntlProvider,
        { locale: 'en', messages, timeZone: 'Asia/Ho_Chi_Minh' },
        React.createElement(LiveCouponsSection, {
          coupons: extraHostileCoupons,
        })
      )
    );
    assert.equal(
      extraHtml.includes('<a '),
      false,
      'private-IP and oversized (>2048) outboundUrl coupons must not render any <a> CTA'
    );
    assert.ok(
      extraHtml.includes('IPBAD') && extraHtml.includes('LONGBAD'),
      'coupon codes remain visible for private-IP and oversized hostile outboundUrl coupons'
    );
  });

  test('renders active filter chips and clear-filters control only when non-default filters are active (#6936)', () => {
    for (const [locale, fullMessages] of Object.entries(localeCatalogs)) {
      const messages = pickClientMessages(fullMessages, 'deals');
      const filteredHtml = renderToStaticMarkup(
        React.createElement(
          IntlProvider,
          { locale, messages, timeZone: 'Asia/Ho_Chi_Minh' },
          React.createElement(DealFinderWorkspace, {
            products: [],
            dealRadar: sampleDealRadar,
            initialUrlState: {
              cat: 'smartphones',
              saleMode: 'genuine_sale_drops',
              budget: 25_000_000,
              sort: 'price_asc',
            },
          })
        )
      );

      assert.ok(
        filteredHtml.includes('data-testid="deals-active-filters"'),
        `${locale}: active filter chip row must render when non-default filters are active`
      );
      for (const chipTestId of [
        'deals-active-filter-cat',
        'deals-active-filter-campaign',
        'deals-active-filter-budget',
        'deals-active-filter-sort',
        'deals-clear-filters-btn',
      ] as const) {
        assert.ok(
          filteredHtml.includes(`data-testid="${chipTestId}"`),
          `${locale}: missing ${chipTestId}`
        );
      }
      assert.match(
        filteredHtml,
        /data-testid="deals-filter-active-count"[^>]*>4</,
        `${locale}: active filter count badge must equal 4`
      );

      // Genuine Deals heading precedes AI triage and Shopping Intent strip
      const genuineIdx = filteredHtml.indexOf('rate-radar-list-title is-good');
      const triageIdx = filteredHtml.indexOf(
        'data-testid="deals-ai-triage-trigger"'
      );
      const intentIdx = filteredHtml.indexOf(
        'data-testid="deals-shopping-intent-strip"'
      );
      assert.ok(
        genuineIdx > 0 && triageIdx > genuineIdx && intentIdx > triageIdx,
        `${locale}: genuine deals must render before AI triage and shopping intent strip`
      );
    }
  });
});
