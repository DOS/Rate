import assert from 'node:assert/strict';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { NextIntlClientProvider } from 'next-intl';
import csMessages from '../../../../locales/cs.json';
import enMessages from '../../../../locales/en.json';
import viMessages from '../../../../locales/vi.json';
import { pickClientMessages } from '../../../lib/client-messages';
import type {
  DiscountVerdictType,
  MasterProductPriceHistorySummary,
  OfferDiscountAnalysis,
} from '../../../lib/rate-domain';
import PriceHistorySection, {
  deduplicateMerchantOfferAnalyses,
  formatMerchantHistoricalRange,
  hasNotableMerchantAuditVerdict,
  isStableMerchantVerdict,
} from '../PriceHistorySection';

type Locale = 'vi' | 'en' | 'cs';

const Provider = NextIntlClientProvider as React.ComponentType<{
  locale: string;
  messages: Record<string, unknown>;
  timeZone: string;
  children?: React.ReactNode;
}>;

function messagesForLocale(locale: Locale) {
  const full =
    locale === 'en' ? enMessages : locale === 'cs' ? csMessages : viMessages;
  return pickClientMessages(
    full as unknown as Record<string, unknown>,
    'productDetail'
  );
}

function makeOfferAnalysis(
  overrides: Partial<OfferDiscountAnalysis> & {
    product_id: string;
    merchant_name: string;
    platform: string;
  }
): OfferDiscountAnalysis {
  const priceCurrent = overrides.price_current ?? 20_990_000;
  return {
    price_current: priceCurrent,
    price_original: null,
    claimed_discount_pct: 0,
    real_discount_vs_median_pct: 0,
    historical_min_price: priceCurrent,
    historical_max_price: priceCurrent,
    historical_median_price: priceCurrent,
    observation_count: 10,
    verdict: 'normal_price',
    badge_label: 'Normal',
    explanation: 'Normal',
    ...overrides,
  };
}

function countOccurrences(haystack: string, needle: string): number {
  if (!needle) return 0;
  let count = 0;
  let pos = 0;
  while (true) {
    const idx = haystack.indexOf(needle, pos);
    if (idx === -1) break;
    count += 1;
    pos = idx + needle.length;
  }
  return count;
}

function extractAuditDetailsMarkup(html: string): string {
  const marker = 'data-testid="merchant-price-audit-details"';
  const markerIdx = html.indexOf(marker);
  assert.ok(
    markerIdx !== -1,
    'Expected merchant-price-audit-details in PriceHistorySection HTML'
  );
  const start = html.lastIndexOf('<details', markerIdx);
  assert.ok(start !== -1, 'Expected <details> before marker');
  const end = html.indexOf('</details>', markerIdx);
  assert.ok(end !== -1, 'Expected closing </details> after marker');
  return html.slice(start, end + '</details>'.length);
}

function extractBodyRows(detailsHtml: string): string[] {
  const tbodyMatch = detailsHtml.match(/<tbody>([\s\S]*?)<\/tbody>/);
  assert.ok(tbodyMatch, 'Expected <tbody> in merchant audit table');
  return [
    ...(tbodyMatch[1] ?? '').matchAll(/<tr\b[^>]*>([\s\S]*?)<\/tr>/g),
  ].map((m) => m[1] ?? '');
}

function main() {
  // 1. Pure helper tests: deduplicateMerchantOfferAnalyses
  {
    const fptStableExpensive = makeOfferAnalysis({
      product_id: 'fpt-1',
      platform: 'fptshop',
      merchant_name: 'FPTSHOP',
      price_current: 21_990_000,
      verdict: 'normal_price',
    });
    const fptStableCheaper = makeOfferAnalysis({
      product_id: 'fpt-2',
      platform: ' FPTSHOP ',
      merchant_name: '  fptshop  ',
      price_current: 20_990_000,
      verdict: 'normal_price',
    });
    const cellphonesStable = makeOfferAnalysis({
      product_id: 'cps-1',
      platform: 'cellphones',
      merchant_name: 'CellphoneS',
      price_current: 20_490_000,
      verdict: 'normal_price',
    });

    const dedupStable = deduplicateMerchantOfferAnalyses([
      fptStableExpensive,
      fptStableCheaper,
      cellphonesStable,
    ]);
    assert.equal(dedupStable.length, 2, 'Duplicate FPTSHOP must collapse to 1');
    assert.equal(
      dedupStable[0]?.product_id,
      'cps-1',
      'Lowest price stable store sorts first'
    );
    assert.equal(
      dedupStable[1]?.product_id,
      'fpt-2',
      'Tie on stable verdict picks lowest price_current for FPTSHOP'
    );
    assert.equal(
      hasNotableMerchantAuditVerdict(dedupStable),
      false,
      'All-stable deduplicated list must not report notable verdict'
    );

    // Anomalous verdict beats cheaper stable listing for the same store
    const fptFake = makeOfferAnalysis({
      product_id: 'fpt-fake',
      platform: 'fptshop',
      merchant_name: 'FPTSHOP',
      price_current: 22_490_000,
      price_original: 26_990_000,
      claimed_discount_pct: 16.7,
      verdict: 'fake_discount',
    });
    const tgddDeal = makeOfferAnalysis({
      product_id: 'tgdd-deal',
      platform: 'thegioididong',
      merchant_name: 'The Gioi Di Dong',
      price_current: 19_990_000,
      price_original: 23_990_000,
      claimed_discount_pct: 16.7,
      real_discount_vs_median_pct: 12,
      historical_min_price: 19_990_000,
      historical_max_price: 23_990_000,
      historical_median_price: 22_700_000,
      verdict: 'genuine_deal',
    });
    const viettelSuspicious = makeOfferAnalysis({
      product_id: 'vt-susp',
      platform: 'viettelstore',
      merchant_name: 'Viettel Store',
      price_current: 21_190_000,
      price_original: 25_990_000,
      claimed_discount_pct: 18.5,
      real_discount_vs_median_pct: 2,
      verdict: 'suspicious_discount',
    });

    const dedupMixed = deduplicateMerchantOfferAnalyses([
      cellphonesStable,
      fptStableCheaper,
      tgddDeal,
      viettelSuspicious,
      fptFake,
    ]);
    assert.equal(dedupMixed.length, 4);
    assert.deepEqual(
      dedupMixed.map((oa) => oa.product_id),
      ['fpt-fake', 'vt-susp', 'tgdd-deal', 'cps-1'],
      'Sort order must be fake_discount > suspicious_discount > genuine_deal > stable'
    );
    assert.equal(
      hasNotableMerchantAuditVerdict(dedupMixed),
      true,
      'Mixed list with fake/deal verdicts must report notable verdict'
    );

    // Defensive verdict aliases (real_deal / historic_low / stable / insufficient_data)
    assert.equal(isStableMerchantVerdict('normal_price'), true);
    assert.equal(isStableMerchantVerdict('stable'), true);
    assert.equal(isStableMerchantVerdict('insufficient_data'), true);
    assert.equal(isStableMerchantVerdict('fake_discount'), false);
    assert.equal(isStableMerchantVerdict('genuine_deal'), false);
    assert.equal(isStableMerchantVerdict('real_deal'), false);
    assert.equal(isStableMerchantVerdict('historic_low'), false);

    const aliasList = deduplicateMerchantOfferAnalyses([
      makeOfferAnalysis({
        product_id: 'a-stable',
        platform: 'shopee',
        merchant_name: 'Shop A',
        price_current: 10_000_000,
        verdict: 'normal_price',
      }),
      makeOfferAnalysis({
        product_id: 'a-historic',
        platform: 'shopee',
        merchant_name: 'Shop A',
        price_current: 11_000_000,
        verdict: 'historic_low' as DiscountVerdictType,
      }),
    ]);
    assert.equal(aliasList.length, 1);
    assert.equal(aliasList[0]?.product_id, 'a-historic');
  }

  // 2. Pure helper tests: formatMerchantHistoricalRange
  {
    assert.equal(
      formatMerchantHistoricalRange({
        minPrice: 20_990_000,
        maxPrice: 20_990_000,
        locale: 'vi',
      }),
      '20.990.000 ₫',
      'Equal min and max must format as a single value'
    );
    const variedRange = formatMerchantHistoricalRange({
      minPrice: 22_500_000,
      maxPrice: 19_990_000,
      locale: 'vi',
    });
    assert.equal(
      variedRange,
      '19.990.000 ₫ - 22.500.000 ₫',
      'Distinct min and max must format as low - high with ASCII hyphen'
    );
    assert.equal(/[\u2013\u2014]/.test(variedRange), false);
    assert.equal(
      formatMerchantHistoricalRange({
        minPrice: 0,
        maxPrice: 0,
        medianPrice: 18_500_000,
        locale: 'en',
      }),
      '18,500,000 ₫',
      'Falls back to median when min/max are invalid'
    );
    assert.equal(
      formatMerchantHistoricalRange({
        minPrice: 0,
        maxPrice: Number.NaN,
        medianPrice: null,
        locale: 'en',
      }),
      '-'
    );
  }

  // 3. SSR: All-stable scenario -> collapsed by default, deduplicated, zero redundant prose
  for (const locale of ['vi', 'en', 'cs'] as const) {
    const messages = messagesForLocale(locale);
    const stableHistory: MasterProductPriceHistorySummary = {
      points: [
        {
          id: 1,
          product_id: 'fpt-1',
          merchant_name: 'FPTSHOP',
          platform: 'fptshop',
          is_official: true,
          price: 20_990_000,
          price_original: null,
          recorded_at: '2026-10-01T00:00:00Z',
          source: 'crawler',
        },
        {
          id: 2,
          product_id: 'fpt-1',
          merchant_name: 'FPTSHOP',
          platform: 'fptshop',
          is_official: true,
          price: 20_990_000,
          price_original: null,
          recorded_at: '2026-11-28T00:00:00Z',
          source: 'crawler',
        },
      ],
      byOffer: {
        'fpt-1': makeOfferAnalysis({
          product_id: 'fpt-1',
          platform: 'fptshop',
          merchant_name: 'FPTSHOP',
          price_current: 20_990_000,
          price_original: 20_990_000,
          claimed_discount_pct: 0,
          historical_min_price: 20_990_000,
          historical_max_price: 20_990_000,
          historical_median_price: 20_990_000,
          verdict: 'normal_price',
        }),
        'fpt-2': makeOfferAnalysis({
          product_id: 'fpt-2',
          platform: 'FPTSHOP',
          merchant_name: 'fptshop',
          price_current: 21_490_000,
          historical_min_price: 21_490_000,
          historical_max_price: 21_490_000,
          historical_median_price: 21_490_000,
          verdict: 'normal_price',
        }),
        'cps-1': makeOfferAnalysis({
          product_id: 'cps-1',
          platform: 'cellphones',
          merchant_name: 'CellphoneS',
          price_current: 20_490_000,
          historical_min_price: 20_490_000,
          historical_max_price: 20_490_000,
          historical_median_price: 20_490_000,
          verdict: 'normal_price',
        }),
      },
      lowestEverPrice: 20_490_000,
      lowestEverDate: '2026-11-28T00:00:00Z',
      lowestEverMerchant: 'CellphoneS',
      highestEverPrice: 21_490_000,
      currentMinPrice: 20_490_000,
      fakeDiscountCount: 0,
      genuineDealCount: 0,
    };

    const html = renderToStaticMarkup(
      React.createElement(
        Provider,
        { locale, messages, timeZone: 'Asia/Ho_Chi_Minh' },
        React.createElement(PriceHistorySection, {
          productName: 'iPhone 16 128GB',
          categorySlug: 'smartphones',
          history: stableHistory,
        })
      )
    );

    const detailsHtml = extractAuditDetailsMarkup(html);

    assert.doesNotMatch(
      detailsHtml,
      /<details\b[^>]*\bopen(?=[=\s>])/,
      `${locale}: all-stable merchant audit must render collapsed by default`
    );
    assert.ok(
      detailsHtml.includes('data-testid="merchant-price-audit-details"'),
      `${locale}: details element must expose data-testid`
    );
    const expectedStableSummary =
      locale === 'en'
        ? '2 stores · Stable prices'
        : locale === 'cs'
          ? '2 prodejci · Stabilní ceny'
          : '2 nơi bán · Giá ổn định';
    assert.ok(
      detailsHtml.includes(expectedStableSummary),
      `${locale}: all-stable summary must include "${expectedStableSummary}"`
    );

    const rows = extractBodyRows(detailsHtml);
    assert.equal(
      rows.length,
      2,
      `${locale}: duplicate FPTSHOP must render as 1 row (2 unique stores total)`
    );

    // No redundant median-match prose (<p>) on stable rows
    assert.equal(
      detailsHtml.includes('<p '),
      false,
      `${locale}: stable rows must omit redundant explanation prose`
    );

    // No strikethrough when price_original === price_current
    assert.equal(
      detailsHtml.includes('line-through'),
      false,
      `${locale}: equal price_original must not render strikethrough`
    );

    // Identical price for FPTSHOP (20_990_000) appears at most twice (current + range), never 4-6x
    const fptPriceText =
      locale === 'en'
        ? '20,990,000 ₫'
        : locale === 'cs'
          ? '20\u00A0990\u00A0000\u00A0₫'
          : '20.990.000 ₫';
    const fptPriceCount = countOccurrences(detailsHtml, fptPriceText);
    assert.equal(
      fptPriceCount,
      2,
      `${locale}: identical price must appear exactly twice (current + single range), got ${fptPriceCount}`
    );

    assert.equal(
      /[\u2013\u2014]|&[mn]dash;/i.test(detailsHtml),
      false,
      `${locale}: audit markup must contain zero em/en-dashes`
    );
    assert.doesNotMatch(
      detailsHtml,
      /\d\s*\/\s*10\b/,
      `${locale}: audit markup must contain zero /10 strings`
    );
  }

  // 4. SSR: Notable verdict scenario -> auto-expanded, anomalous sorted first, explanation only on anomalous rows
  for (const locale of ['vi', 'en', 'cs'] as const) {
    const messages = messagesForLocale(locale);
    const notableHistory: MasterProductPriceHistorySummary = {
      points: [
        {
          id: 10,
          product_id: 'fpt-fake',
          merchant_name: 'FPTSHOP',
          platform: 'fptshop',
          is_official: true,
          price: 21_500_000,
          price_original: 26_990_000,
          recorded_at: '2026-11-10T00:00:00Z',
          source: 'crawler',
        },
        {
          id: 11,
          product_id: 'fpt-fake',
          merchant_name: 'FPTSHOP',
          platform: 'fptshop',
          is_official: true,
          price: 22_490_000,
          price_original: 26_990_000,
          recorded_at: '2026-11-28T00:00:00Z',
          source: 'crawler',
        },
        {
          id: 12,
          product_id: 'tgdd-deal',
          merchant_name: 'The Gioi Di Dong',
          platform: 'thegioididong',
          is_official: true,
          price: 22_990_000,
          price_original: 23_990_000,
          recorded_at: '2026-10-01T00:00:00Z',
          source: 'crawler',
        },
        {
          id: 13,
          product_id: 'tgdd-deal',
          merchant_name: 'The Gioi Di Dong',
          platform: 'thegioididong',
          is_official: true,
          price: 19_990_000,
          price_original: 23_990_000,
          recorded_at: '2026-11-28T00:00:00Z',
          source: 'crawler',
        },
      ],
      byOffer: {
        'cps-stable': makeOfferAnalysis({
          product_id: 'cps-stable',
          platform: 'cellphones',
          merchant_name: 'CellphoneS',
          price_current: 20_490_000,
          verdict: 'normal_price',
        }),
        'fpt-stable': makeOfferAnalysis({
          product_id: 'fpt-stable',
          platform: 'fptshop',
          merchant_name: 'FPTSHOP',
          price_current: 20_990_000,
          verdict: 'normal_price',
        }),
        'fpt-fake': makeOfferAnalysis({
          product_id: 'fpt-fake',
          platform: 'fptshop',
          merchant_name: 'FPTSHOP',
          price_current: 22_490_000,
          price_original: 26_990_000,
          claimed_discount_pct: 16.7,
          historical_min_price: 20_990_000,
          historical_max_price: 22_990_000,
          historical_median_price: 21_990_000,
          verdict: 'fake_discount',
        }),
        'tgdd-deal': makeOfferAnalysis({
          product_id: 'tgdd-deal',
          platform: 'thegioididong',
          merchant_name: 'The Gioi Di Dong',
          price_current: 19_990_000,
          price_original: 23_990_000,
          claimed_discount_pct: 16.7,
          real_discount_vs_median_pct: 12.2,
          historical_min_price: 19_990_000,
          historical_max_price: 23_500_000,
          historical_median_price: 22_790_000,
          verdict: 'genuine_deal',
        }),
      },
      lowestEverPrice: 19_990_000,
      lowestEverDate: '2026-11-28T00:00:00Z',
      lowestEverMerchant: 'The Gioi Di Dong',
      highestEverPrice: 26_990_000,
      currentMinPrice: 19_990_000,
      fakeDiscountCount: 1,
      genuineDealCount: 1,
    };

    const html = renderToStaticMarkup(
      React.createElement(
        Provider,
        { locale, messages, timeZone: 'Asia/Ho_Chi_Minh' },
        React.createElement(PriceHistorySection, {
          productName: 'iPhone 16 128GB',
          categorySlug: 'smartphones',
          history: notableHistory,
        })
      )
    );

    const detailsHtml = extractAuditDetailsMarkup(html);

    assert.match(
      detailsHtml,
      /<details\b[^>]*\bopen(?=[=\s>])/,
      `${locale}: notable verdicts must auto-expand <details>`
    );

    const rowHtmls = extractBodyRows(detailsHtml);
    assert.equal(
      rowHtmls.length,
      3,
      `${locale}: duplicate FPTSHOP deduplicates to 3 unique stores`
    );

    assert.ok(
      rowHtmls[0]!.includes('FPTSHOP'),
      `${locale}: fake_discount row (FPTSHOP) must sort first`
    );
    assert.ok(
      rowHtmls[1]!.includes('The Gioi Di Dong'),
      `${locale}: genuine_deal row (TGDD) must sort second`
    );
    assert.ok(
      rowHtmls[2]!.includes('CellphoneS'),
      `${locale}: normal_price row (CellphoneS) must sort last`
    );

    // Non-stable rows keep concise explanation; stable row omits it
    assert.ok(
      rowHtmls[0]!.includes('<p '),
      `${locale}: fake_discount row must include explanation`
    );
    assert.ok(
      rowHtmls[1]!.includes('<p '),
      `${locale}: genuine_deal row must include explanation`
    );
    assert.equal(
      rowHtmls[2]!.includes('<p '),
      false,
      `${locale}: stable row must omit explanation`
    );

    // Strikethrough appears on fake_discount and genuine_deal rows, not on stable row
    assert.ok(rowHtmls[0]!.includes('line-through'));
    assert.ok(rowHtmls[1]!.includes('line-through'));
    assert.equal(rowHtmls[2]!.includes('line-through'), false);

    // Omnibus 30d floor (21_500_000) is shown on fpt-fake because it differs from current (22_490_000) and min (20_990_000)
    const omnibusFloorText =
      locale === 'en'
        ? '21,500,000 ₫'
        : locale === 'cs'
          ? '21\u00A0500\u00A0000\u00A0₫'
          : '21.500.000 ₫';
    assert.ok(
      rowHtmls[0]!.includes(omnibusFloorText),
      `${locale}: distinct Omnibus prior floor must be shown on row`
    );
  }

  console.warn('✅ Compact deduplicated per-merchant price audit suite passed');
}

main();
