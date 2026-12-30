import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { NextIntlClientProvider } from 'next-intl';
import { AppRouterContext } from 'next/dist/shared/lib/app-router-context.shared-runtime';
import type { MasterProduct } from '@repo/shared-data';
import { pickClientMessages } from '@/lib/client-messages';
import CompareHubSsrFacade from '../CompareHubSsrFacade';
import CompareWorkspace from '../CompareWorkspace';
import {
  countCompareSummaryTiles,
  resolveCompareSummaryGridClass,
} from '../compare-v5-helpers';
import MerchantDirectoryExplorer, {
  MIN_VALID_RETAIL_PRICE_VND,
  formatMerchantDirectoryPriceRange,
  sanitizeMerchantDirectoryPriceVnd,
  type MerchantDirectoryExplorerItem,
} from '../../merchants/MerchantDirectoryExplorer';
import {
  createEmptyPendingMerchantDirectoryInteraction,
  observeMerchantDirectoryFacadeInteraction,
  replayPendingMerchantDirectoryInteraction,
} from '../../merchants/LazyMerchantDirectoryExplorer';

const here = path.dirname(fileURLToPath(import.meta.url));
const localesDir = path.resolve(here, '../../../../locales');

function loadLocale(locale: 'vi' | 'en') {
  return JSON.parse(
    fs.readFileSync(path.join(localesDir, `${locale}.json`), 'utf8')
  );
}

const stubRouter = {
  back: () => {},
  forward: () => {},
  refresh: () => {},
  push: () => {},
  replace: () => {},
  prefetch: () => {},
  bfcacheId: 'test',
};

const IntlProvider = NextIntlClientProvider as unknown as React.ComponentType<{
  locale: string;
  messages: Record<string, unknown>;
  timeZone: string;
  children?: React.ReactNode;
}>;

function makeMonitor(overrides: Partial<MasterProduct>): MasterProduct {
  return {
    id: overrides.id ?? 'mon-1',
    slug: overrides.slug ?? 'dell-u2723qe',
    name: overrides.name ?? 'Dell UltraSharp U2723QE',
    brand: overrides.brand ?? 'Dell',
    category_id: 'monitors',
    model_key: overrides.slug ?? 'dell-u2723qe',
    min_price: overrides.min_price ?? 12_990_000,
    max_price: overrides.max_price ?? 14_500_000,
    merchant_count: 5,
    avg_rating: 0,
    review_count: 0,
    expert_rating: null,
    metadata: { category_slug: 'monitors' },
    specifications: {},
    key_specs: {},
    ...overrides,
  } as MasterProduct;
}

function makeMerchant(
  overrides: Partial<MerchantDirectoryExplorerItem> = {}
): MerchantDirectoryExplorerItem {
  return {
    id: 'm-1',
    platform: 'shopee',
    platform_shop_id: '12345',
    name: 'Anker Official Store',
    slug: 'anker-official',
    url: 'https://shopee.vn/anker',
    logo_url: null,
    is_official: true,
    rating_star: 4.9,
    follower_count: 150000,
    location: 'TP.HCM',
    dosafe_risk_score: 4,
    dosafe_risk_known: true,
    pricing_risk_score: 4,
    review_risk_score: 8,
    risk_score: 4,
    trust_score: 96,
    product_count: 12,
    min_price: 250_000,
    max_price: 2_500_000,
    review_risk_breakdown: {
      total_reviews: 100,
      authentic_count: 92,
      coin_spam_count: 5,
      seeding_fake_count: 3,
      sabotage_or_bombing_count: 0,
      suspicious_ratio_pct: 8,
    },
    updated_at: '2026-12-30T00:00:00Z',
    ...overrides,
  };
}

describe('DOS/Rate#6939: /compare & /merchants declutter guards', () => {
  it('computes balanced summary tile counts and responsive grid classes without 70% blank voids', () => {
    assert.equal(countCompareSummaryTiles(null), 0);
    assert.equal(countCompareSummaryTiles({}), 0);
    assert.equal(countCompareSummaryTiles({ lowestPrice: { id: 'a' } }), 1);
    assert.equal(
      countCompareSummaryTiles({
        bestRated: { id: 'a' },
        lowestPrice: { id: 'b' },
      }),
      2
    );
    assert.equal(
      countCompareSummaryTiles({
        bestRated: { id: 'a' },
        highestMemory: { id: 'b' },
        lowestPrice: { id: 'c' },
      }),
      3
    );
    assert.equal(
      countCompareSummaryTiles({
        bestRated: { id: 'a' },
        highestMemory: { id: 'b' },
        bestBattery: { id: 'c' },
        lowestPrice: { id: 'd' },
      }),
      4
    );

    assert.equal(
      resolveCompareSummaryGridClass(1),
      'grid grid-cols-1 gap-[12px]'
    );
    assert.equal(
      resolveCompareSummaryGridClass(2),
      'grid grid-cols-1 gap-[16px] md:grid-cols-2'
    );
    assert.equal(
      resolveCompareSummaryGridClass(3),
      'grid grid-cols-1 gap-[16px] md:grid-cols-3'
    );
    assert.equal(
      resolveCompareSummaryGridClass(4),
      'grid grid-cols-1 gap-[16px] md:grid-cols-2 lg:grid-cols-4'
    );
  });

  it('removes duplicate category selector, hides empty quick-add label, and balances 1-tile summary on /compare', () => {
    const monA = makeMonitor({
      id: 'mon-a',
      slug: 'dell-u2723qe',
      name: 'Dell U2723QE',
      min_price: 12_990_000,
    });
    const monB = makeMonitor({
      id: 'mon-b',
      slug: 'lg-27up850',
      name: 'LG 27UP850',
      min_price: 9_990_000,
    });

    for (const locale of ['vi', 'en'] as const) {
      const messages = pickClientMessages(loadLocale(locale), 'compare');
      const compareMessages = messages.compare as Record<string, string>;
      const quickAddLabel = compareMessages.quickAddSameCategory!;
      const quickAddPrefix = quickAddLabel.split('{')[0]!.trim();

      const renderSurface = (surface: 'client' | 'ssr') =>
        renderToStaticMarkup(
          React.createElement(
            AppRouterContext.Provider,
            { value: stubRouter },
            React.createElement(
              IntlProvider,
              { locale, messages, timeZone: 'Asia/Ho_Chi_Minh' },
              surface === 'client'
                ? React.createElement(CompareWorkspace, {
                    initialProducts: [monA, monB],
                    catalogCandidates: [monA, monB],
                    initialCategory: 'monitors',
                    hasExplicitCategory: true,
                    hasExplicitSlugs: true,
                    locale,
                  })
                : React.createElement(CompareHubSsrFacade, {
                    initialProducts: [monA, monB],
                    catalogCandidates: [monA, monB],
                    initialCategory: 'monitors',
                    locale,
                  })
            )
          )
        );

      for (const surface of ['client', 'ssr'] as const) {
        const html = renderSurface(surface);

        // Single category picker button; no duplicate inline quickCatGroup pills or (0) buttons on toolbar.
        const pickerMatches =
          html.match(/data-testid="compare-category-picker-btn"/g) ?? [];
        assert.equal(pickerMatches.length, 1, `${locale}/${surface}`);
        assert.equal(
          html.includes('data-compare-quick-cat='),
          false,
          `${locale}/${surface}: duplicate quick category pills must be removed`
        );

        // Both monitors are already selected -> quick-add list is empty -> label must be hidden.
        assert.equal(
          html.includes(quickAddPrefix),
          false,
          `${locale}/${surface}: empty quick-add label "${quickAddPrefix}" must be hidden`
        );

        // Only 1 summary winner exists (lowestPrice) -> grid uses 1 balanced column, never lg:grid-cols-4.
        assert.ok(
          html.includes('data-summary-tiles="1"'),
          `${locale}/${surface}: expected data-summary-tiles="1"`
        );
        const summaryIdx = html.indexOf('data-summary-tiles="1"');
        const summarySlice = html.slice(summaryIdx, summaryIdx + 600);
        assert.equal(
          summarySlice.includes('lg:grid-cols-4'),
          false,
          `${locale}/${surface}: single summary tile must not leave a 4-column blank void`
        );
        assert.ok(
          summarySlice.includes('sm:flex sm:items-center sm:justify-between'),
          `${locale}/${surface}: single summary tile uses balanced horizontal layout`
        );
      }
    }
  });

  it('guards bogus tiny VND price ranges (< 1000 VND) and non-retail entities on /merchants', () => {
    assert.equal(MIN_VALID_RETAIL_PRICE_VND, 1_000);
    assert.equal(sanitizeMerchantDirectoryPriceVnd(1, 'VND'), null);
    assert.equal(sanitizeMerchantDirectoryPriceVnd(500), null);
    assert.equal(sanitizeMerchantDirectoryPriceVnd(999, 'VND'), null);
    assert.equal(sanitizeMerchantDirectoryPriceVnd(1_000, 'VND'), 1_000);

    // Bogus bank / placeholder retail price bands must be suppressed entirely.
    assert.equal(
      formatMerchantDirectoryPriceRange(
        { min_price: 1, max_price: 15_000_000 },
        'vi'
      ),
      null
    );
    assert.equal(
      formatMerchantDirectoryPriceRange(
        { min_price: 500, max_price: 20_000_000, currency: 'VND' },
        'vi'
      ),
      null
    );
    assert.equal(
      formatMerchantDirectoryPriceRange(
        { min_price: 15_000_000, max_price: 25_000_000, platform: 'banks' },
        'vi'
      ),
      null
    );
    assert.equal(
      formatMerchantDirectoryPriceRange(
        {
          min_price: 15_000_000,
          max_price: 25_000_000,
          entity_type: 'organization',
        },
        'vi'
      ),
      null
    );

    // Valid retail VND ranges and non-VND currency values remain intact.
    assert.equal(
      formatMerchantDirectoryPriceRange(
        { min_price: 15_000_000, max_price: 25_000_000 },
        'vi'
      ),
      '15.000.000 ₫ - 25.000.000 ₫'
    );
    assert.equal(
      formatMerchantDirectoryPriceRange(
        { min_price: 5.5, max_price: 7.2, currency: 'PCT' },
        'en'
      ),
      '5.5%/yr - 7.2%/yr'
    );
  });

  it('suppresses bogus 1 VND price bands in rendered /merchants cards and keeps Trust Score as single prominent badge', () => {
    const messages = pickClientMessages(loadLocale('vi'), 'merchants');
    const items = [
      makeMerchant({
        id: 'm-bogus-bank',
        name: 'Bank Entity Test',
        min_price: 1,
        max_price: 15_000_000,
      }),
      makeMerchant({
        id: 'm-valid-shop',
        name: 'Valid Retail Shop',
        min_price: 2_000_000,
        max_price: 5_000_000,
      }),
    ];

    const html = renderToStaticMarkup(
      React.createElement(
        AppRouterContext.Provider,
        { value: stubRouter },
        React.createElement(
          IntlProvider,
          { locale: 'vi', messages, timeZone: 'Asia/Ho_Chi_Minh' },
          React.createElement(MerchantDirectoryExplorer, {
            initialPage: { items, matched: 2, offset: 0 },
            summary: {
              total: 2,
              official: 2,
              safe: 2,
              avgTrust: 96,
              platformCounts: { shopee: 2 },
            },
            locale: 'vi',
          })
        )
      )
    );

    const bankStart = html.indexOf('data-merchant-id="m-bogus-bank"');
    const validStart = html.indexOf('data-merchant-id="m-valid-shop"');
    assert.ok(bankStart > 0 && validStart > bankStart);
    const bankCard = html.slice(bankStart, validStart);
    const validCard = html.slice(validStart);

    // Bogus 1 VND - 15.000.000 VND must not render on bank card.
    assert.equal(bankCard.includes('15.000.000'), false);
    assert.doesNotMatch(bankCard, /\b1\s*₫/);
    assert.ok(validCard.includes('2.000.000'));
    assert.ok(validCard.includes('5.000.000'));

    // Secondary filter bar & secondary risk breakdown start collapsed.
    assert.match(
      html,
      /<details[^>]*data-testid="merchant-secondary-filters"/
    );
    assert.doesNotMatch(
      html,
      /<details[^>]*data-testid="merchant-secondary-filters"[^>]*\bopen(?:=|\s|>)/
    );
    assert.doesNotMatch(
      bankCard,
      /<details[^>]*data-testid="merchant-secondary-risk-details"[^>]*\bopen(?:=|\s|>)/
    );
    // Collapsed risk summary must never show bare authentic/total fraction like 92/100 or 9/10.
    const riskSummaryMatch = bankCard.match(
      /<details[^>]*data-testid="merchant-secondary-risk-details"[^>]*>\s*<summary[^>]*>([\s\S]*?)<\/summary>/
    );
    assert.ok(riskSummaryMatch);
    assert.doesNotMatch(riskSummaryMatch[1]!, /\d+\s*\/\s*\d+/);
    assert.ok(
      bankCard.includes('data-testid="merchant-directory-trust-badge"')
    );
    // Zero /10 ratings and zero em-dashes.
    assert.doesNotMatch(html, /\d+(?:[.,]\d+)?\s*\/\s*10\b/);
    assert.equal(html.includes('\u2014'), false);
    assert.equal(html.includes('\u2013'), false);
  });

  it('replays secondaryFiltersOpen onto the hydrated explorer <details> before restoring focus', () => {
    const prevDoc = (globalThis as { document?: unknown }).document;
    let focusedCount = 0;
    let openAtFocusTime = false;
    const mockDetails = { open: false };
    const mockRiskSelect = {
      focus: () => {
        focusedCount += 1;
        openAtFocusTime = mockDetails.open;
      },
      querySelector: (sel: string) =>
        sel === 'option[value="safe"]' ? {} : null,
    };
    const mockContainer = {
      isConnected: true,
      querySelector: (sel: string) =>
        sel === '[data-testid="merchant-secondary-filters"]'
          ? mockDetails
          : null,
      querySelectorAll: (sel: string) =>
        sel === 'select' ? [mockRiskSelect] : [],
    };
    (globalThis as { document?: unknown }).document = {
      activeElement: null,
      body: {},
      documentElement: {},
    };
    try {
      const pending = createEmptyPendingMerchantDirectoryInteraction();
      pending.secondaryFiltersOpen = true;
      pending.focusControl = { kind: 'risk-select' };
      const cancel = replayPendingMerchantDirectoryInteraction(
        mockContainer as unknown as HTMLElement,
        pending
      );
      assert.equal(mockDetails.open, true);
      assert.equal(focusedCount, 1);
      assert.equal(openAtFocusTime, true);
      assert.equal(pending.secondaryFiltersOpen, false);
      cancel();
    } finally {
      (globalThis as { document?: unknown }).document = prevDoc;
    }
  });

  it('tracks capture-phase toggle open/close transitions via observeMerchantDirectoryFacadeInteraction and cleans up', () => {
    const added: Array<{
      type: string;
      fn: EventListener;
      capture: boolean;
    }> = [];
    const removed: Array<{
      type: string;
      fn: EventListener;
      capture: boolean;
    }> = [];
    const container = {
      isConnected: true,
      addEventListener: (
        type: string,
        fn: EventListener,
        capture?: boolean
      ) => {
        added.push({ type, fn, capture: Boolean(capture) });
      },
      removeEventListener: (
        type: string,
        fn: EventListener,
        capture?: boolean
      ) => {
        removed.push({ type, fn, capture: Boolean(capture) });
      },
      querySelector: () => null,
      contains: () => true,
    };
    const pending = createEmptyPendingMerchantDirectoryInteraction();
    const cleanup = observeMerchantDirectoryFacadeInteraction(
      container as unknown as HTMLElement,
      {
        pending,
        onPreload: () => {},
        onMount: () => {},
      }
    );
    const toggleEntry = added.find((e) => e.type === 'toggle');
    assert.ok(toggleEntry, 'expected toggle listener');
    assert.equal(toggleEntry.capture, true, 'toggle must use capture phase');

    const detailsOpen = {
      open: true,
      getAttribute: (name: string) =>
        name === 'data-testid' ? 'merchant-secondary-filters' : null,
    };
    toggleEntry.fn({ target: detailsOpen } as unknown as Event);
    assert.equal(pending.secondaryFiltersOpen, true);

    const detailsClosed = {
      open: false,
      getAttribute: (name: string) =>
        name === 'data-testid' ? 'merchant-secondary-filters' : null,
    };
    toggleEntry.fn({ target: detailsClosed } as unknown as Event);
    assert.equal(pending.secondaryFiltersOpen, false);

    cleanup();
    assert.ok(
      removed.some((e) => e.type === 'toggle' && e.capture === true),
      'cleanup must remove capture-phase toggle listener'
    );
  });
});
