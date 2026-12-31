import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { NextIntlClientProvider } from 'next-intl';
import enMessages from '../../../../locales/en.json';
import viMessages from '../../../../locales/vi.json';
import { pickClientMessages } from '../../../lib/client-messages';
import type {
  MasterProductPriceHistorySummary,
  OfferDiscountAnalysis,
  PriceHistoryPoint,
} from '../../../lib/rate-domain';
import { MAX_VALID_VND_PRICE } from '../../../lib/category-entity-slugs';
import PriceHistorySection, {
  PRICE_HISTORY_DEFAULT_TOP_MERCHANTS,
  PRICE_HISTORY_FILTER_ALL,
  PRICE_HISTORY_FILTER_TOP_5,
  buildPriceHistoryStoreMaps,
  computePriceHistoryChartAllValues,
  computePriceHistoryChartYBounds,
  filterPriceHistoryPoints,
  getVisiblePriceHistoryMerchants,
  isPriceHistoryMarketMode,
  rankPriceHistoryOfferAnalyses,
  resolvePriceHistoryFilterState,
} from '../PriceHistorySection';

type Locale = 'vi' | 'en';

const Provider = NextIntlClientProvider as React.ComponentType<{
  locale: string;
  messages: Record<string, unknown>;
  timeZone: string;
  children?: React.ReactNode;
}>;

function messagesForLocale(locale: Locale) {
  const full = locale === 'en' ? enMessages : viMessages;
  return pickClientMessages(
    full as unknown as Record<string, unknown>,
    'productDetail'
  );
}

function makeOffer(
  overrides: Partial<OfferDiscountAnalysis> & {
    product_id: string;
    merchant_name: string;
  }
): OfferDiscountAnalysis {
  const priceCurrent = overrides.price_current ?? 20_000_000;
  return {
    platform: 'shopee',
    price_current: priceCurrent,
    price_original: null,
    claimed_discount_pct: 0,
    real_discount_vs_median_pct: 0,
    historical_min_price: priceCurrent,
    historical_max_price: priceCurrent,
    historical_median_price: priceCurrent,
    observation_count: 5,
    verdict: 'normal_price',
    badge_label: 'Normal',
    explanation: 'Normal',
    ...overrides,
  };
}

function makePoint(
  overrides: Partial<PriceHistoryPoint> & {
    id: number;
    product_id: string;
    merchant_name: string;
    price: number;
  }
): PriceHistoryPoint {
  return {
    platform: 'shopee',
    is_official: true,
    price_original: null,
    recorded_at: '2026-11-20T00:00:00Z',
    source: 'crawler',
    ...overrides,
  };
}

function makeEightStoreFixture(): MasterProductPriceHistorySummary {
  const defs = [
    {
      id: 'oos-cheap',
      name: 'Sold Out Cheap',
      price: 17_000_000,
      orig: 30_000_000,
      avail: 'out_of_stock' as const,
      pts: 4,
    },
    {
      id: 'store-e',
      name: 'Store Echo',
      price: 20_500_000,
      orig: 36_000_000,
      avail: 'in_stock' as const,
      pts: 2,
    },
    {
      id: 'store-b',
      name: 'Store Bravo',
      price: 20_200_000,
      orig: 35_000_000,
      avail: 'in_stock' as const,
      pts: 2,
    },
    {
      id: 'store-h',
      name: 'Store Hotel',
      price: 22_000_000,
      orig: 38_000_000,
      avail: 'in_stock' as const,
      pts: 2,
    },
    {
      id: 'store-a',
      name: 'Store Alpha',
      price: 20_000_000,
      orig: 34_000_000,
      avail: 'in_stock' as const,
      pts: 2,
    },
    {
      id: 'store-g',
      name: 'Store Golf',
      price: 21_500_000,
      orig: 37_000_000,
      avail: 'in_stock' as const,
      pts: 2,
    },
    {
      id: 'store-d',
      name: 'Store Delta',
      price: 20_400_000,
      orig: 35_500_000,
      avail: 'in_stock' as const,
      pts: 2,
    },
    {
      id: 'store-c',
      name: 'Store Charlie',
      price: 20_300_000,
      orig: 35_200_000,
      avail: 'in_stock' as const,
      pts: 2,
    },
  ];

  const byOffer: Record<string, OfferDiscountAnalysis> = {};
  const points: PriceHistoryPoint[] = [];
  let ptId = 1;
  for (const d of defs) {
    byOffer[d.id] = makeOffer({
      product_id: d.id,
      merchant_name: d.name,
      price_current: d.price,
      price_original: d.orig,
      claimed_discount_pct: 25,
      historical_min_price: d.price,
      historical_max_price: d.price + 500_000,
      historical_median_price: d.price + 200_000,
      observation_count: d.pts,
      availability: d.avail,
    });
    for (let i = 0; i < d.pts; i += 1) {
      points.push(
        makePoint({
          id: ptId++,
          product_id: d.id,
          merchant_name: d.name,
          price: d.price + (d.pts - 1 - i) * 200_000,
          price_original: d.orig,
          recorded_at: `2026-11-${String(10 + i * 10).padStart(2, '0')}T00:00:00Z`,
        })
      );
    }
  }

  return {
    points,
    byOffer,
    lowestEverPrice: 20_000_000,
    lowestEverDate: '2026-11-20T00:00:00Z',
    lowestEverMerchant: 'Store Alpha',
    highestEverPrice: 38_000_000,
    currentMinPrice: 20_000_000,
    fakeDiscountCount: 0,
    genuineDealCount: 0,
  };
}

describe('PriceHistorySection Top-5 default & dashed original-line toggle (DOS/Rate#6973)', () => {
  it('defines PRICE_HISTORY_DEFAULT_TOP_MERCHANTS = 5 and exports new i18n keys with ASCII dashes', () => {
    assert.equal(PRICE_HISTORY_DEFAULT_TOP_MERCHANTS, 5);
    assert.equal(
      viMessages.productDetail.priceHistoryMerchantFilterTop,
      'Top {count} giá tốt'
    );
    assert.equal(
      viMessages.productDetail.priceHistoryMerchantFilterMore,
      '+{count} gian hàng khác'
    );
    assert.equal(
      viMessages.productDetail.priceHistoryMerchantFilterCollapse,
      'Thu gọn'
    );

    assert.equal(
      enMessages.productDetail.priceHistoryMerchantFilterTop,
      'Top {count} best prices'
    );
    assert.equal(
      enMessages.productDetail.priceHistoryMerchantFilterMore,
      '+{count} more stores'
    );
    assert.equal(
      enMessages.productDetail.priceHistoryMerchantFilterCollapse,
      'Show less'
    );

    for (const val of [
      viMessages.productDetail.priceHistoryMerchantFilterTop,
      viMessages.productDetail.priceHistoryMerchantFilterMore,
      viMessages.productDetail.priceHistoryMerchantFilterCollapse,
      enMessages.productDetail.priceHistoryMerchantFilterTop,
      enMessages.productDetail.priceHistoryMerchantFilterMore,
      enMessages.productDetail.priceHistoryMerchantFilterCollapse,
    ]) {
      assert.equal(/[\u2013\u2014]|&[mn]dash;/i.test(val), false);
    }
  });

  it('ranks offers deterministically: eligible in-stock > demoted/unavailable > has points > price asc > point count desc > stable order, deduplicating by store', () => {
    const analyses = [
      makeOffer({
        product_id: 'no-pts-cheap',
        merchant_name: 'NoPts',
        price_current: 15_000_000,
      }),
      makeOffer({
        product_id: ' oos-cheap ',
        merchant_name: 'OOS',
        price_current: 12_000_000,
      }),
      makeOffer({
        product_id: 'demoted-below-min',
        merchant_name: 'StaleBelowMin',
        price_current: 14_000_000,
        availability: 'in_stock',
      }),
      makeOffer({
        product_id: 'tie-few-pts',
        merchant_name: 'TieFew',
        price_current: 20_000_000,
      }),
      makeOffer({
        product_id: 'tie-more-a',
        merchant_name: 'TieMoreA',
        price_current: 20_000_000,
      }),
      makeOffer({
        product_id: 'dup-cheapest-worse',
        merchant_name: 'Cheap',
        price_current: 19_000_000,
      }),
      makeOffer({
        product_id: 'tie-more-b',
        merchant_name: 'TieMoreB',
        price_current: 20_000_000,
      }),
      makeOffer({
        product_id: 'cheapest-live',
        merchant_name: 'Cheap',
        price_current: 18_000_000,
      }),
      makeOffer({
        product_id: 'invalid-price',
        merchant_name: 'Bad',
        price_current: Number.NaN,
      }),
    ];
    const pointCounts = new Map<string, number>([
      ['no-pts-cheap', 0],
      [' oos-cheap ', 10],
      ['demoted-below-min', 8],
      ['tie-few-pts', 2],
      ['tie-more-a', 6],
      ['dup-cheapest-worse', 10],
      ['tie-more-b', 6],
      ['cheapest-live', 3],
      ['invalid-price', 1],
    ]);
    const unavailable = new Set<string>(['oos-cheap']);
    const demoted = new Set<string>(['demoted-below-min']);

    const ranked = rankPriceHistoryOfferAnalyses({
      offerAnalyses: analyses,
      pointCountByOfferId: pointCounts,
      unavailableOfferIds: unavailable,
      demotedOfferIds: demoted,
    });

    assert.deepEqual(
      ranked.map((o) => o.product_id),
      [
        'cheapest-live',
        'tie-more-a',
        'tie-more-b',
        'tie-few-pts',
        'invalid-price',
        'no-pts-cheap',
        'demoted-below-min',
        ' oos-cheap ',
      ]
    );
  });

  it('defaults to TOP_5 when > 5 stores and ALL when <= 5, and handles stale overrides cleanly', () => {
    const eight = Array.from({ length: 8 }, (_, i) =>
      makeOffer({
        product_id: `s-${i}`,
        merchant_name: `Store ${i}`,
        price_current: 20_000_000 + i * 100_000,
      })
    );
    const five = eight.slice(0, 5);

    const stateEight = resolvePriceHistoryFilterState({
      rankedOfferAnalyses: eight,
      selectedProductIdOverride: null,
      showOriginalLinesOverride: null,
    });
    assert.equal(stateEight.hasMoreThanTopMerchants, true);
    assert.equal(
      stateEight.defaultSelectedProductId,
      PRICE_HISTORY_FILTER_TOP_5
    );
    assert.equal(stateEight.selectedProductId, PRICE_HISTORY_FILTER_TOP_5);
    assert.equal(stateEight.isMarketMode, true);
    assert.equal(stateEight.effectiveShowOriginalLines, false);
    assert.deepEqual(
      [...stateEight.topMerchantIds],
      ['s-0', 's-1', 's-2', 's-3', 's-4']
    );

    const stateFive = resolvePriceHistoryFilterState({
      rankedOfferAnalyses: five,
      selectedProductIdOverride: null,
      showOriginalLinesOverride: null,
    });
    assert.equal(stateFive.hasMoreThanTopMerchants, false);
    assert.equal(stateFive.defaultSelectedProductId, PRICE_HISTORY_FILTER_ALL);
    assert.equal(stateFive.selectedProductId, PRICE_HISTORY_FILTER_ALL);
    assert.equal(stateFive.isMarketMode, true);
    assert.equal(stateFive.effectiveShowOriginalLines, false);

    // Stale TOP_5 when dataset shrinks to <= 5 falls back to ALL
    const staleTop5 = resolvePriceHistoryFilterState({
      rankedOfferAnalyses: five,
      selectedProductIdOverride: PRICE_HISTORY_FILTER_TOP_5,
      showOriginalLinesOverride: null,
    });
    assert.equal(staleTop5.selectedProductId, PRICE_HISTORY_FILTER_ALL);

    // Stale deleted store ID falls back to TOP_5 when > 5
    const staleId = resolvePriceHistoryFilterState({
      rankedOfferAnalyses: eight,
      selectedProductIdOverride: 'deleted-offer-999',
      showOriginalLinesOverride: null,
    });
    assert.equal(staleId.selectedProductId, PRICE_HISTORY_FILTER_TOP_5);

    // Single-store mode defaults dashed original lines ON unless overridden OFF
    const singleDefault = resolvePriceHistoryFilterState({
      rankedOfferAnalyses: eight,
      selectedProductIdOverride: 's-2',
      showOriginalLinesOverride: null,
    });
    assert.equal(singleDefault.isMarketMode, false);
    assert.equal(singleDefault.effectiveShowOriginalLines, true);

    const singleOverrideOff = resolvePriceHistoryFilterState({
      rankedOfferAnalyses: eight,
      selectedProductIdOverride: 's-2',
      showOriginalLinesOverride: false,
    });
    assert.equal(singleOverrideOff.effectiveShowOriginalLines, false);

    // Multi-store mode honors explicit ON override
    const multiOverrideOn = resolvePriceHistoryFilterState({
      rankedOfferAnalyses: eight,
      selectedProductIdOverride: PRICE_HISTORY_FILTER_TOP_5,
      showOriginalLinesOverride: true,
    });
    assert.equal(multiOverrideOn.effectiveShowOriginalLines, true);

    // Single-store product (length === 1) defaults dashed original lines ON even in ALL mode
    const singleProductState = resolvePriceHistoryFilterState({
      rankedOfferAnalyses: [eight[0]!],
      selectedProductIdOverride: null,
      showOriginalLinesOverride: null,
    });
    assert.equal(
      singleProductState.selectedProductId,
      PRICE_HISTORY_FILTER_ALL
    );
    assert.equal(singleProductState.effectiveShowOriginalLines, true);
  });

  it('treats both ALL and TOP_5 as market-wide mode for Omnibus audit parity', () => {
    assert.equal(isPriceHistoryMarketMode(PRICE_HISTORY_FILTER_ALL), true);
    assert.equal(isPriceHistoryMarketMode(PRICE_HISTORY_FILTER_TOP_5), true);
    assert.equal(isPriceHistoryMarketMode('store-a'), false);
  });

  it('filters points to top 5 merchant IDs in TOP_5 mode and preserves time range filtering', () => {
    const points = [
      makePoint({
        id: 1,
        product_id: 'top-1',
        merchant_name: 'Top 1',
        price: 20_000_000,
        recorded_at: '2026-08-01T00:00:00Z',
      }),
      makePoint({
        id: 2,
        product_id: 'top-1',
        merchant_name: 'Top 1',
        price: 19_500_000,
        recorded_at: '2026-11-25T00:00:00Z',
      }),
      makePoint({
        id: 3,
        product_id: 'extra-6',
        merchant_name: 'Extra 6',
        price: 25_000_000,
        recorded_at: '2026-11-25T00:00:00Z',
      }),
    ];
    const topIds = new Set(['top-1']);
    const latestMs = new Date('2026-11-25T00:00:00Z').getTime();

    const topAllTime = filterPriceHistoryPoints({
      points,
      selectedProductId: PRICE_HISTORY_FILTER_TOP_5,
      topMerchantIds: topIds,
      timeRange: 'all',
      latestTimestampMs: latestMs,
    });
    assert.deepEqual(
      topAllTime.map((p) => p.id),
      [1, 2]
    );

    const top30d = filterPriceHistoryPoints({
      points,
      selectedProductId: PRICE_HISTORY_FILTER_TOP_5,
      topMerchantIds: topIds,
      timeRange: '30d',
      latestTimestampMs: latestMs,
    });
    assert.deepEqual(
      top30d.map((p) => p.id),
      [2]
    );

    const allStores = filterPriceHistoryPoints({
      points,
      selectedProductId: PRICE_HISTORY_FILTER_ALL,
      topMerchantIds: topIds,
      timeRange: 'all',
      latestTimestampMs: latestMs,
    });
    assert.equal(allStores.length, 3);

    const singleStore = filterPriceHistoryPoints({
      points,
      selectedProductId: 'extra-6',
      topMerchantIds: topIds,
      timeRange: 'all',
      latestTimestampMs: latestMs,
    });
    assert.deepEqual(
      singleStore.map((p) => p.id),
      [3]
    );
  });

  it('excludes price_original from Y-axis bounds when original lines are hidden', () => {
    const points = [
      makePoint({
        id: 1,
        product_id: 'a',
        merchant_name: 'A',
        price: 20_000_000,
        price_original: 36_000_000,
      }),
      makePoint({
        id: 2,
        product_id: 'a',
        merchant_name: 'A',
        price: 20_500_000,
        price_original: MAX_VALID_VND_PRICE + 1,
      }),
    ];

    const valuesHidden = computePriceHistoryChartAllValues(points, false);
    assert.deepEqual(valuesHidden, [20_000_000, 20_500_000]);
    const hiddenBounds = computePriceHistoryChartYBounds(valuesHidden, 'VND');

    const valuesShown = computePriceHistoryChartAllValues(points, true);
    assert.deepEqual(valuesShown, [20_000_000, 36_000_000, 20_500_000]);
    const shownBounds = computePriceHistoryChartYBounds(valuesShown, 'VND');

    assert.ok(
      hiddenBounds.maxY < 23_000_000,
      `Expected zoomed maxY without original lines, got ${hiddenBounds.maxY}`
    );
    assert.ok(
      shownBounds.maxY >= 36_000_000,
      `Expected expanded maxY with original lines, got ${shownBounds.maxY}`
    );
  });

  it('collapses extra merchants behind +remaining toggle and reveals all when expanded', () => {
    const eight = Array.from({ length: 8 }, (_, i) =>
      makeOffer({ product_id: `s-${i}`, merchant_name: `Store ${i}` })
    );
    const collapsed = getVisiblePriceHistoryMerchants({
      rankedOfferAnalyses: eight,
      isExpanded: false,
    });
    assert.equal(collapsed.hasMore, true);
    assert.equal(collapsed.visibleMerchants.length, 5);
    assert.equal(collapsed.remainingCount, 3);

    const expanded = getVisiblePriceHistoryMerchants({
      rankedOfferAnalyses: eight,
      isExpanded: true,
    });
    assert.equal(expanded.hasMore, true);
    assert.equal(expanded.visibleMerchants.length, 8);
    assert.equal(expanded.remainingCount, 3);

    const small = getVisiblePriceHistoryMerchants({
      rankedOfferAnalyses: eight.slice(0, 5),
      isExpanded: false,
    });
    assert.equal(small.hasMore, false);
    assert.equal(small.visibleMerchants.length, 5);
    assert.equal(small.remainingCount, 0);
  });

  it('SSR renders >5 stores collapsed to Top 5, wrapped bar, persistent toggle, demotes explicit in_stock below currentMinPrice, keeps AA contrast on legend toggle, and zooms Y-axis', () => {
    const baseHistory = makeEightStoreFixture();
    // Add an explicit in_stock offer priced below currentMinPrice (e.g. stale/used listing)
    const history: MasterProductPriceHistorySummary = {
      ...baseHistory,
      byOffer: {
        ...baseHistory.byOffer,
        'stale-instock-low': makeOffer({
          product_id: 'stale-instock-low',
          merchant_name: 'Stale InStock Low',
          price_current: 16_000_000,
          availability: 'in_stock',
          observation_count: 3,
        }),
      },
      points: [
        ...baseHistory.points,
        makePoint({
          id: 999,
          product_id: 'stale-instock-low',
          merchant_name: 'Stale InStock Low',
          price: 16_000_000,
          recorded_at: '2026-11-20T00:00:00Z',
        }),
      ],
    };

    for (const locale of ['vi', 'en'] as const) {
      const messages = messagesForLocale(locale);
      const html = renderToStaticMarkup(
        React.createElement(
          Provider,
          { locale, messages, timeZone: 'Asia/Ho_Chi_Minh' },
          React.createElement(PriceHistorySection, {
            productName: 'iPhone 16 Pro 256GB',
            categorySlug: 'smartphones',
            history,
          })
        )
      );

      // Default TOP_5 button is active; ALL is hidden while collapsed
      assert.match(
        html,
        /data-testid="price-history-filter-top"[^>]*aria-pressed="true"/
      );
      assert.equal(
        html.includes('data-testid="price-history-filter-all"'),
        false
      );
      assert.ok(
        html.includes(locale === 'vi' ? 'Top 5 giá tốt' : 'Top 5 best prices')
      );

      // Persistent toggle pill with aria-expanded="false" and >= 44px mobile tap target
      const toggleMatch = html.match(
        /<button[^>]*data-testid="price-history-filter-toggle"[^>]*>/
      );
      assert.ok(toggleMatch, `${locale}: expected persistent toggle button`);
      assert.match(toggleMatch[0], /\baria-expanded="false"/);
      assert.match(toggleMatch[0], /\bmin-h-\[44px\][^"]*\bsm:min-h-9\b/);
      assert.ok(
        html.includes(locale === 'vi' ? '+4 gian hàng khác' : '+4 more stores')
      );

      // Only the top 5 eligible in-stock cheapest stores appear inside the filter group
      const filterGroupMatch = html.match(
        /<div[^>]*class="flex min-w-0 flex-1 flex-wrap items-center gap-\[8px\]"[^>]*>([\s\S]*?)<\/div>/
      );
      assert.ok(
        filterGroupMatch,
        `${locale}: expected wrapped filter bar without overflow-x-auto`
      );
      const filterHtml = filterGroupMatch[1] ?? '';
      assert.equal(filterHtml.includes('overflow-x-auto'), false);
      for (const expectedTop of [
        'Store Alpha',
        'Store Bravo',
        'Store Charlie',
        'Store Delta',
        'Store Echo',
      ]) {
        assert.ok(
          filterHtml.includes(expectedTop),
          `${locale}: missing ${expectedTop}`
        );
      }
      for (const expectedHidden of [
        'Sold Out Cheap',
        'Stale InStock Low',
        'Store Golf',
        'Store Hotel',
      ]) {
        assert.equal(
          filterHtml.includes(expectedHidden),
          false,
          `${locale}: ${expectedHidden} must be demoted/collapsed`
        );
      }

      // Legend toggle button is OFF by default with full AA text contrast (no opacity-60 on button)
      const legendMatch = html.match(
        /<button[^>]*data-testid="price-history-legend-original-toggle"[^>]*>/
      );
      assert.ok(
        legendMatch,
        `${locale}: expected legend original-price toggle button`
      );
      assert.match(legendMatch[0], /\baria-pressed="false"/);
      assert.equal(legendMatch[0].includes('opacity-60'), false);
      assert.match(legendMatch[0], /\btext-fg-secondary\b/);
      assert.match(legendMatch[0], /\bmin-h-\[44px\][^"]*\bsm:min-h-9\b/);

      // SVG omits dashed original-price polylines and drop-lines, and zooms Y-axis (< 30tr)
      const svgMatch = html.match(/<svg[^>]*role="img"[\s\S]*?<\/svg>/);
      assert.ok(svgMatch, `${locale}: expected chart SVG`);
      const svgHtml = svgMatch[0];
      assert.equal(svgHtml.includes('stroke-dasharray="5 4"'), false);
      assert.equal(svgHtml.includes('stroke-dasharray="2 2"'), false);
      assert.equal(svgHtml.includes('36tr'), false);
      assert.equal(svgHtml.includes('38tr'), false);

      // Active node badge still shows struck-through price_original
      assert.ok(html.includes('line-through'));

      // Omnibus market-wide audit card renders in TOP_5 mode
      assert.ok(html.includes('data-testid="omnibus-price-audit-card"'));
      assert.ok(html.includes('data-testid="omnibus-cycle-signal"'));
    }
  });

  it('SSR renders <=5 stores with ALL active, zero Top 5 / toggle buttons, and flex-wrap bar', () => {
    const full = makeEightStoreFixture();
    const fourKeys = ['store-a', 'store-b', 'store-c', 'store-d'];
    const smallHistory: MasterProductPriceHistorySummary = {
      ...full,
      byOffer: Object.fromEntries(fourKeys.map((k) => [k, full.byOffer[k]!])),
      points: full.points.filter((p) => fourKeys.includes(p.product_id)),
    };

    const html = renderToStaticMarkup(
      React.createElement(
        Provider,
        {
          locale: 'en',
          messages: messagesForLocale('en'),
          timeZone: 'Asia/Ho_Chi_Minh',
        },
        React.createElement(PriceHistorySection, {
          productName: 'iPhone 16 Pro 256GB',
          categorySlug: 'smartphones',
          history: smallHistory,
        })
      )
    );

    assert.match(
      html,
      /data-testid="price-history-filter-all"[^>]*aria-pressed="true"/
    );
    assert.equal(
      html.includes('data-testid="price-history-filter-top"'),
      false
    );
    assert.equal(
      html.includes('data-testid="price-history-filter-toggle"'),
      false
    );
    assert.match(
      html,
      /data-testid="price-history-legend-original-toggle"[^>]*aria-pressed="false"/
    );
    assert.equal(html.includes('stroke-dasharray="5 4"'), false);
  });

  it('keeps duplicate store listings in their own store color and selectable via representative ID mapping', () => {
    const offerA = makeOffer({
      product_id: 'a-1',
      merchant_name: 'Store Alpha',
      price_current: 19_000_000,
    });
    const offerB1 = makeOffer({
      product_id: 'b-1',
      merchant_name: 'Store Bravo',
      price_current: 20_000_000,
    });
    const offerB2 = makeOffer({
      product_id: 'b-2',
      merchant_name: 'Store Bravo',
      price_current: 21_000_000,
    });
    const history: MasterProductPriceHistorySummary = {
      points: [
        makePoint({
          id: 1,
          product_id: 'a-1',
          merchant_name: 'Store Alpha',
          price: 19_000_000,
          recorded_at: '2026-11-10T00:00:00Z',
        }),
        makePoint({
          id: 2,
          product_id: 'a-1',
          merchant_name: 'Store Alpha',
          price: 19_100_000,
          recorded_at: '2026-11-20T00:00:00Z',
        }),
        makePoint({
          id: 3,
          product_id: 'b-1',
          merchant_name: 'Store Bravo',
          price: 20_000_000,
          recorded_at: '2026-11-10T00:00:00Z',
        }),
        makePoint({
          id: 4,
          product_id: 'b-1',
          merchant_name: 'Store Bravo',
          price: 20_100_000,
          recorded_at: '2026-11-20T00:00:00Z',
        }),
        makePoint({
          id: 5,
          product_id: 'b-2',
          merchant_name: 'Store Bravo',
          price: 21_000_000,
          recorded_at: '2026-11-10T00:00:00Z',
        }),
        makePoint({
          id: 6,
          product_id: 'b-2',
          merchant_name: 'Store Bravo',
          price: 21_100_000,
          recorded_at: '2026-11-20T00:00:00Z',
        }),
      ],
      byOffer: { 'a-1': offerA, 'b-1': offerB1, 'b-2': offerB2 },
      lowestEverPrice: 19_000_000,
      lowestEverDate: '2026-11-10T00:00:00Z',
      lowestEverMerchant: 'Store Alpha',
      highestEverPrice: 21_100_000,
      currentMinPrice: 19_000_000,
      fakeDiscountCount: 0,
      genuineDealCount: 0,
    };

    const maps = buildPriceHistoryStoreMaps({
      offerAnalyses: [offerA, offerB1, offerB2],
      rankedOfferAnalyses: [offerA, offerB1],
    });
    assert.equal(maps.representativeIdByOfferId.get('b-2'), 'b-1');
    assert.equal(
      maps.storeColorByOfferId.get('b-2'),
      'var(--rate-chart-series-2)'
    );

    const isolatedBravo = filterPriceHistoryPoints({
      points: history.points,
      selectedProductId: 'b-1',
      topMerchantIds: new Set(['a-1', 'b-1']),
      timeRange: 'all',
      latestTimestampMs: new Date('2026-11-20T00:00:00Z').getTime(),
      representativeIdByOfferId: maps.representativeIdByOfferId,
    });
    assert.deepEqual(
      isolatedBravo.map((p) => p.product_id),
      ['b-1', 'b-1']
    );

    const html = renderToStaticMarkup(
      React.createElement(
        Provider,
        {
          locale: 'en',
          messages: messagesForLocale('en'),
          timeZone: 'Asia/Ho_Chi_Minh',
        },
        React.createElement(PriceHistorySection, {
          productName: 'iPhone 16 Pro 256GB',
          categorySlug: 'smartphones',
          history,
        })
      )
    );
    const svgMatch = html.match(/<svg[^>]*role="img"[\s\S]*?<\/svg>/);
    assert.ok(svgMatch, 'expected chart SVG');
    const series1Polylines = [
      ...svgMatch[0].matchAll(
        /<polyline[^>]*stroke="var\(--rate-chart-series-1\)"[^>]*>/g
      ),
    ];
    const series2Polylines = [
      ...svgMatch[0].matchAll(
        /<polyline[^>]*stroke="var\(--rate-chart-series-2\)"[^>]*>/g
      ),
    ];
    assert.equal(
      series1Polylines.length,
      1,
      'Store Alpha (series-1) must only draw its own 1 polyline'
    );
    assert.equal(
      series2Polylines.length,
      2,
      'Both Store Bravo listings (b-1 and b-2) must draw in series-2'
    );

    // KPI store count matches deduplicated filter chip count (2, not raw 3)
    assert.ok(html.includes('Aggregated across 2 merchants'));
    assert.ok(html.includes('All (2)'));
    assert.equal(html.includes('Aggregated across 3 merchants'), false);

    const viHtml = renderToStaticMarkup(
      React.createElement(
        Provider,
        {
          locale: 'vi',
          messages: messagesForLocale('vi'),
          timeZone: 'Asia/Ho_Chi_Minh',
        },
        React.createElement(PriceHistorySection, {
          productName: 'iPhone 16 Pro 256GB',
          categorySlug: 'smartphones',
          history,
        })
      )
    );
    assert.ok(viHtml.includes('Tổng hợp từ 2 gian hàng'));
    assert.ok(viHtml.includes('Tất cả (2)'));
    assert.equal(viHtml.includes('Tổng hợp từ 3 gian hàng'), false);
  });

  it('excludes sold-out and demoted duplicates of Top 5 stores while keeping eligible siblings and Top 5 representatives (#6980)', () => {
    const repMap = new Map<string, string>([
      ['alpha-rep', 'alpha-rep'],
      ['alpha-sib-ok', 'alpha-rep'],
      ['alpha-sib-oos', 'alpha-rep'],
      ['alpha-sib-demoted', 'alpha-rep'],
      [' oos-rep ', ' oos-rep '],
      ['other-store', 'other-store'],
    ]);
    const topIds = new Set<string>(['alpha-rep', ' oos-rep ']);
    const unavailable = new Set<string>(['alpha-sib-oos', 'oos-rep']);
    const demoted = new Set<string>(['alpha-sib-demoted']);
    const points = [
      makePoint({
        id: 1,
        product_id: 'alpha-rep',
        merchant_name: 'Store Alpha',
        price: 20_000_000,
        recorded_at: '2026-11-10T00:00:00Z',
      }),
      makePoint({
        id: 2,
        product_id: 'alpha-sib-ok',
        merchant_name: 'Store Alpha',
        price: 20_500_000,
        recorded_at: '2026-11-10T00:00:00Z',
      }),
      makePoint({
        id: 3,
        product_id: 'alpha-sib-oos',
        merchant_name: 'Store Alpha',
        price: 55_000_000,
        recorded_at: '2026-11-10T00:00:00Z',
      }),
      makePoint({
        id: 4,
        product_id: 'alpha-sib-demoted',
        merchant_name: 'Store Alpha',
        price: 12_000_000,
        recorded_at: '2026-11-10T00:00:00Z',
      }),
      makePoint({
        id: 5,
        product_id: ' oos-rep ',
        merchant_name: 'Store OOS Rep',
        price: 21_000_000,
        recorded_at: '2026-11-10T00:00:00Z',
      }),
      makePoint({
        id: 6,
        product_id: 'other-store',
        merchant_name: 'Other Store',
        price: 22_000_000,
        recorded_at: '2026-11-10T00:00:00Z',
      }),
    ];

    const top5Points = filterPriceHistoryPoints({
      points,
      selectedProductId: PRICE_HISTORY_FILTER_TOP_5,
      topMerchantIds: topIds,
      timeRange: 'all',
      latestTimestampMs: new Date('2026-11-20T00:00:00Z').getTime(),
      representativeIdByOfferId: repMap,
      unavailableOfferIds: unavailable,
      demotedOfferIds: demoted,
    });

    assert.deepEqual(
      top5Points.map((p) => p.product_id),
      ['alpha-rep', 'alpha-sib-ok', ' oos-rep ']
    );

    // ALL mode still includes all points
    const allPoints = filterPriceHistoryPoints({
      points,
      selectedProductId: PRICE_HISTORY_FILTER_ALL,
      topMerchantIds: topIds,
      timeRange: 'all',
      latestTimestampMs: new Date('2026-11-20T00:00:00Z').getTime(),
      representativeIdByOfferId: repMap,
      unavailableOfferIds: unavailable,
      demotedOfferIds: demoted,
    });
    assert.equal(allPoints.length, 6);

    // Single-store selection isolates strictly to representative listing's points
    const singlePoints = filterPriceHistoryPoints({
      points,
      selectedProductId: 'alpha-rep',
      topMerchantIds: topIds,
      timeRange: 'all',
      latestTimestampMs: new Date('2026-11-20T00:00:00Z').getTime(),
      representativeIdByOfferId: repMap,
      unavailableOfferIds: unavailable,
      demotedOfferIds: demoted,
    });
    assert.deepEqual(
      singlePoints.map((p) => p.product_id),
      ['alpha-rep']
    );
  });

  it('SSR excludes sold-out/demoted Top 5 duplicates from Y-axis and counts deduplicated stores in KPI (#6980)', () => {
    const base = makeEightStoreFixture();
    const history: MasterProductPriceHistorySummary = {
      ...base,
      byOffer: {
        ...base.byOffer,
        'store-a-oos-dup': makeOffer({
          product_id: 'store-a-oos-dup',
          merchant_name: 'Store Alpha',
          price_current: 55_000_000,
          availability: 'out_of_stock',
          observation_count: 2,
        }),
        'store-a-demoted-dup': makeOffer({
          product_id: 'store-a-demoted-dup',
          merchant_name: 'Store Alpha',
          price_current: 12_000_000,
          availability: 'in_stock',
          observation_count: 2,
        }),
      },
      points: [
        ...base.points,
        makePoint({
          id: 901,
          product_id: 'store-a-oos-dup',
          merchant_name: 'Store Alpha',
          price: 55_000_000,
          recorded_at: '2026-11-10T00:00:00Z',
        }),
        makePoint({
          id: 902,
          product_id: 'store-a-oos-dup',
          merchant_name: 'Store Alpha',
          price: 54_000_000,
          recorded_at: '2026-11-20T00:00:00Z',
        }),
        makePoint({
          id: 903,
          product_id: 'store-a-demoted-dup',
          merchant_name: 'Store Alpha',
          price: 12_000_000,
          recorded_at: '2026-11-10T00:00:00Z',
        }),
        makePoint({
          id: 904,
          product_id: 'store-a-demoted-dup',
          merchant_name: 'Store Alpha',
          price: 12_100_000,
          recorded_at: '2026-11-20T00:00:00Z',
        }),
      ],
    };

    const html = renderToStaticMarkup(
      React.createElement(
        Provider,
        {
          locale: 'en',
          messages: messagesForLocale('en'),
          timeZone: 'Asia/Ho_Chi_Minh',
        },
        React.createElement(PriceHistorySection, {
          productName: 'iPhone 16 Pro 256GB',
          categorySlug: 'smartphones',
          history,
        })
      )
    );

    const svgMatch = html.match(/<svg[^>]*role="img"[\s\S]*?<\/svg>/);
    assert.ok(svgMatch, 'expected chart SVG');
    const svgHtml = svgMatch[0];
    const yTickValues = [
      ...svgHtml.matchAll(
        /<text[^>]*text-anchor="end"[^>]*>([0-9.]+)tr<\/text>/g
      ),
    ].map((m) => Number(m[1]));
    assert.equal(yTickValues.length, 5, 'expected 5 Y-axis tick labels');
    assert.ok(
      Math.max(...yTickValues) <= 22,
      `sold-out duplicate must not stretch Y-axis upper bound (ticks: ${yTickValues.join(', ')})`
    );
    assert.ok(
      Math.min(...yTickValues) >= 19,
      `demoted duplicate must not stretch Y-axis lower bound (ticks: ${yTickValues.join(', ')})`
    );
    const series1Polylines = [
      ...svgHtml.matchAll(
        /<polyline[^>]*stroke="var\(--rate-chart-series-1\)"[^>]*>/g
      ),
    ];
    assert.equal(
      series1Polylines.length,
      1,
      'Store Alpha must only plot its eligible representative polyline in TOP_5 mode'
    );

    // KPI store count matches deduplicated 8 stores, not raw 10 offer entries
    assert.ok(html.includes('Aggregated across 8 merchants'));
    assert.equal(html.includes('Aggregated across 10 merchants'), false);
  });

  it('SSR renders a 1-store product with dashed original lines ON by default', () => {
    const soloHistory: MasterProductPriceHistorySummary = {
      points: [
        makePoint({
          id: 1,
          product_id: 'solo',
          merchant_name: 'Solo Store',
          price: 20_000_000,
          price_original: 25_000_000,
          recorded_at: '2026-11-10T00:00:00Z',
        }),
        makePoint({
          id: 2,
          product_id: 'solo',
          merchant_name: 'Solo Store',
          price: 19_500_000,
          price_original: 25_000_000,
          recorded_at: '2026-11-20T00:00:00Z',
        }),
      ],
      byOffer: {
        solo: makeOffer({
          product_id: 'solo',
          merchant_name: 'Solo Store',
          price_current: 19_500_000,
          price_original: 25_000_000,
        }),
      },
      lowestEverPrice: 19_500_000,
      lowestEverDate: '2026-11-20T00:00:00Z',
      lowestEverMerchant: 'Solo Store',
      highestEverPrice: 25_000_000,
      currentMinPrice: 19_500_000,
      fakeDiscountCount: 0,
      genuineDealCount: 0,
    };

    const html = renderToStaticMarkup(
      React.createElement(
        Provider,
        {
          locale: 'vi',
          messages: messagesForLocale('vi'),
          timeZone: 'Asia/Ho_Chi_Minh',
        },
        React.createElement(PriceHistorySection, {
          productName: 'Solo Phone',
          categorySlug: 'smartphones',
          history: soloHistory,
        })
      )
    );
    assert.match(
      html,
      /data-testid="price-history-legend-original-toggle"[^>]*aria-pressed="true"/
    );
    assert.ok(html.includes('stroke-dasharray="5 4"'));
  });
});
