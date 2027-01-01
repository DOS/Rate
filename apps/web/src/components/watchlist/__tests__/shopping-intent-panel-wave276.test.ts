import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { NextIntlClientProvider } from 'next-intl';
import {
  AppRouterContext,
  type AppRouterInstance,
} from 'next/dist/shared/lib/app-router-context.shared-runtime';
import type {
  SavedShoppingIntent,
  ShoppingIntentCriteria,
  ShoppingIntentDiffSummary,
  ShoppingIntentMatchItem,
} from '@/lib/shopping-intent-types';
import enMessages from '../../../../locales/en.json';
import viMessages from '../../../../locales/vi.json';
import { pickClientMessages } from '../../../lib/client-messages';
import ShoppingIntentPanel, {
  shouldShowShoppingIntentStaleBadge,
  sortShoppingIntentMatchedDeals,
} from '../ShoppingIntentPanel';
import { SHOPPING_INTENT_STALE_REFRESH_MS } from '../shopping-intent-deltas';

const here = dirname(fileURLToPath(import.meta.url));
const watchlistDir = join(here, '..');
const panelPath = join(watchlistDir, 'ShoppingIntentPanel.tsx');

const mockRouter: AppRouterInstance = {
  back: () => {},
  forward: () => {},
  refresh: () => {},
  push: () => {},
  replace: () => {},
  prefetch: () => {},
  bfcacheId: 'test-shopping-intent-wave276',
};

const IntlProvider = NextIntlClientProvider as unknown as React.ComponentType<{
  readonly locale: string;
  readonly timeZone: string;
  readonly messages: Record<string, unknown>;
  readonly children?: React.ReactNode;
}>;

const localeCatalogs = {
  vi: viMessages as unknown as Record<string, unknown>,
  en: enMessages as unknown as Record<string, unknown>,
} as const;

function makeCriteria(
  overrides: Partial<ShoppingIntentCriteria> = {}
): ShoppingIntentCriteria {
  return {
    categorySlug: 'laptops',
    minPriceVnd: null,
    maxPriceVnd: 25_000_000,
    minRamGb: 16,
    minStorageGb: 512,
    brands: ['ASUS'],
    trustedMerchantsOnly: true,
    genuineDealsOnly: true,
    minStars5: 4.5,
    keywords: ['oled'],
    ...overrides,
  };
}

function makeSavedIntent(
  overrides: Partial<SavedShoppingIntent> & {
    readonly id: string;
    readonly query: string;
  }
): SavedShoppingIntent {
  return {
    criteria: makeCriteria(),
    createdAt: '2026-12-10T08:00:00.000Z',
    updatedAt: '2026-12-15T08:00:00.000Z',
    syncState: 'local_only',
    alertsEnabled: true,
    paused: false,
    lastCheckedAt: '2026-12-18T08:00:00.000Z',
    lastSeenPricesByProductId: { 'mp-1': 22_000_000 },
    ...overrides,
  };
}

function makeMatchItem(
  overrides: Partial<ShoppingIntentMatchItem> & {
    readonly masterProductId: string;
    readonly slug: string;
    readonly lowestVerifiedPriceVnd: number;
  }
): ShoppingIntentMatchItem {
  return {
    name: `Product ${overrides.slug}`,
    displayName: `Product ${overrides.slug}`,
    brand: 'ASUS',
    categorySlug: 'laptops',
    productHref: `/laptops/${overrides.slug}`,
    imageUrl: null,
    currency: 'VND',
    maxPriceVnd: overrides.lowestVerifiedPriceVnd + 1_000_000,
    ramGb: 16,
    storageGb: 512,
    ratingStars5: 4.6,
    buyerStars5: 4.6,
    reviewCount: 20,
    expertStars5: 4.4,
    merchantCount: 4,
    platformCount: 2,
    bestOffer: {
      id: `off-${overrides.masterProductId}`,
      platform: 'tiki',
      merchantName: 'Tiki Trading',
      priceVnd: overrides.lowestVerifiedPriceVnd,
      originalPriceVnd: overrides.lowestVerifiedPriceVnd + 2_000_000,
      isOfficialMall: true,
      isTrustedMerchant: true,
      verifiedSafe: true,
      trustScore: 95,
      url: 'https://tiki.vn/product.html',
    },
    dealVerdict: 'genuine_deal',
    savingsVsMedianPct: 8.5,
    savingsVsMedianVnd: 1_500_000,
    matchedTags: ['RAM 16GB'],
    matchScore: 90,
    observedAt: '2026-12-26T09:30:00.000Z',
    ...overrides,
  };
}

describe('ShoppingIntentPanel Wave 276 (DOS/Rate#7171)', () => {
  describe('stale freshness badge gating', () => {
    const baseMs = Date.parse('2026-12-26T12:00:00.000Z');
    const staleCheckedAt = new Date(
      baseMs - SHOPPING_INTENT_STALE_REFRESH_MS - 1
    ).toISOString();
    const boundaryCheckedAt = new Date(
      baseMs - SHOPPING_INTENT_STALE_REFRESH_MS
    ).toISOString();
    const freshCheckedAt = new Date(baseMs - 5 * 60 * 1000).toISOString();

    it('returns false before client hydration (null or non-finite nowMs)', () => {
      const stale = makeSavedIntent({
        id: 'intent-stale-ssr',
        query: 'Stale SSR check',
        lastCheckedAt: staleCheckedAt,
      });
      assert.equal(shouldShowShoppingIntentStaleBadge(stale, null), false);
      assert.equal(
        shouldShowShoppingIntentStaleBadge(stale, Number.NaN),
        false
      );
      assert.equal(
        shouldShowShoppingIntentStaleBadge(stale, Number.POSITIVE_INFINITY),
        false
      );
    });

    it('shows badge only for active stale intents', () => {
      const stale = makeSavedIntent({
        id: 'intent-stale',
        query: 'Active stale intent',
        lastCheckedAt: staleCheckedAt,
      });
      const atBoundary = makeSavedIntent({
        id: 'intent-boundary',
        query: 'Exact 30m boundary intent',
        lastCheckedAt: boundaryCheckedAt,
      });
      const fresh = makeSavedIntent({
        id: 'intent-fresh',
        query: 'Fresh intent',
        lastCheckedAt: freshCheckedAt,
      });
      const pausedStale = makeSavedIntent({
        id: 'intent-paused',
        query: 'Paused stale intent',
        paused: true,
        lastCheckedAt: staleCheckedAt,
      });
      const alertsOffStale = makeSavedIntent({
        id: 'intent-alerts-off',
        query: 'Alerts-off stale intent',
        alertsEnabled: false,
        lastCheckedAt: staleCheckedAt,
      });
      const neverChecked = makeSavedIntent({
        id: 'intent-never',
        query: 'Never checked intent',
        lastCheckedAt: null,
      });

      assert.equal(shouldShowShoppingIntentStaleBadge(stale, baseMs), true);
      assert.equal(
        shouldShowShoppingIntentStaleBadge(atBoundary, baseMs),
        false
      );
      assert.equal(shouldShowShoppingIntentStaleBadge(fresh, baseMs), false);
      assert.equal(
        shouldShowShoppingIntentStaleBadge(pausedStale, baseMs),
        false
      );
      assert.equal(
        shouldShowShoppingIntentStaleBadge(alertsOffStale, baseMs),
        false
      );
      assert.equal(
        shouldShowShoppingIntentStaleBadge(neverChecked, baseMs),
        false
      );
    });

    it('uses client-hydrated nowMs with no setInterval polling and omits badge in SSR', () => {
      const source = readFileSync(panelPath, 'utf8');
      assert.match(source, /useState<number \| null>\(null\)/);
      assert.match(source, /setHydratedNowMs\(Date\.now\(\)\)/);
      assert.doesNotMatch(source, /setInterval\s*\(/);
      assert.match(source, /data-testid="shopping-intent-stale-badge"/);

      const stale = makeSavedIntent({
        id: 'intent-ssr-old',
        query: 'Very old intent',
        lastCheckedAt: '2020-01-01T00:00:00.000Z',
      });
      const wsMessages = pickClientMessages(localeCatalogs.en, 'watchlist');
      const html = renderToStaticMarkup(
        React.createElement(
          AppRouterContext.Provider,
          { value: mockRouter },
          React.createElement(
            IntlProvider,
            {
              locale: 'en',
              timeZone: 'Asia/Ho_Chi_Minh',
              messages: wsMessages,
            },
            React.createElement(ShoppingIntentPanel, {
              locale: 'en',
              initialSavedIntents: [stale],
            })
          )
        )
      );
      assert.ok(!html.includes('data-testid="shopping-intent-stale-badge"'));
    });
  });

  describe('sortShoppingIntentMatchedDeals delta prioritization', () => {
    const unchangedA = makeMatchItem({
      masterProductId: 'mp-unchanged-a',
      slug: 'unchanged-a',
      lowestVerifiedPriceVnd: 10_000_000,
      savingsVsMedianPct: 2,
      buyerStars5: 4.9,
      reviewCount: 100,
    });
    const newA = makeMatchItem({
      masterProductId: 'mp-new-a',
      slug: 'new-a',
      lowestVerifiedPriceVnd: 14_000_000,
      savingsVsMedianPct: 5,
      buyerStars5: 4.5,
      reviewCount: 15,
    });
    const smallDropA = makeMatchItem({
      masterProductId: 'mp-drop-small-a',
      slug: 'drop-small-a',
      lowestVerifiedPriceVnd: 18_000_000,
      savingsVsMedianPct: 12,
      buyerStars5: 4.2,
      reviewCount: 10,
    });
    const bigDrop = makeMatchItem({
      masterProductId: 'mp-drop-big',
      slug: 'drop-big',
      lowestVerifiedPriceVnd: 22_000_000,
      savingsVsMedianPct: 15,
      buyerStars5: 4.4,
      reviewCount: 25,
    });
    const smallDropB = makeMatchItem({
      masterProductId: 'mp-drop-small-b',
      slug: 'drop-small-b',
      lowestVerifiedPriceVnd: 16_000_000,
      savingsVsMedianPct: 9,
      buyerStars5: 4.3,
      reviewCount: 12,
    });
    const newB = makeMatchItem({
      masterProductId: 'mp-new-b',
      slug: 'new-b',
      lowestVerifiedPriceVnd: 12_000_000,
      savingsVsMedianPct: 4,
      buyerStars5: 4.6,
      reviewCount: 30,
    });
    const unchangedB = makeMatchItem({
      masterProductId: 'mp-unchanged-b',
      slug: 'unchanged-b',
      lowestVerifiedPriceVnd: 19_000_000,
      savingsVsMedianPct: 1,
      buyerStars5: 4.8,
      reviewCount: 80,
    });

    const input = [
      unchangedA,
      newA,
      smallDropA,
      bigDrop,
      smallDropB,
      newB,
      unchangedB,
    ];
    const originalSlugs = input.map((item) => item.slug);

    const actionableDiff: ShoppingIntentDiffSummary = {
      newMatchesCount: 2,
      newPriceDropsCount: 3,
      newMatchProductIds: ['mp-new-a', 'mp-new-b'],
      priceDropsByProductId: {
        'mp-drop-small-a': 500_000,
        'mp-drop-big': 2_000_000,
        'mp-drop-small-b': 500_000,
      },
      nextPricesByProductId: {},
    };

    const emptyDiff: ShoppingIntentDiffSummary = {
      newMatchesCount: 0,
      newPriceDropsCount: 0,
      newMatchProductIds: [],
      priceDropsByProductId: {},
      nextPricesByProductId: {},
    };

    it('floats largest price drops, then smaller drops, then new deals, then unchanged with stable tie order', () => {
      const sorted = sortShoppingIntentMatchedDeals(
        input,
        'default',
        actionableDiff
      );
      assert.deepEqual(
        sorted.map((item) => item.slug),
        [
          'drop-big',
          'drop-small-a',
          'drop-small-b',
          'new-a',
          'new-b',
          'unchanged-a',
          'unchanged-b',
        ]
      );
      assert.deepEqual(
        input.map((item) => item.slug),
        originalSlugs
      );
    });

    it('preserves exact backwards compatibility when diff is omitted or has zero actionable deltas', () => {
      assert.deepEqual(
        sortShoppingIntentMatchedDeals(input, 'default').map(
          (item) => item.slug
        ),
        originalSlugs
      );
      assert.deepEqual(
        sortShoppingIntentMatchedDeals(input, 'default', emptyDiff).map(
          (item) => item.slug
        ),
        originalSlugs
      );
      assert.deepEqual(
        sortShoppingIntentMatchedDeals([], 'default', actionableDiff),
        []
      );
      assert.deepEqual(
        sortShoppingIntentMatchedDeals([newA], 'default', actionableDiff).map(
          (item) => item.slug
        ),
        ['new-a']
      );
    });

    it('leaves explicit sort modes untouched even with an actionable diff', () => {
      assert.deepEqual(
        sortShoppingIntentMatchedDeals(input, 'price_asc', actionableDiff).map(
          (item) => item.slug
        ),
        sortShoppingIntentMatchedDeals(input, 'price_asc').map(
          (item) => item.slug
        )
      );
      assert.deepEqual(
        sortShoppingIntentMatchedDeals(
          input,
          'discount_desc',
          actionableDiff
        ).map((item) => item.slug),
        sortShoppingIntentMatchedDeals(input, 'discount_desc').map(
          (item) => item.slug
        )
      );
      assert.deepEqual(
        sortShoppingIntentMatchedDeals(
          input,
          'rating_desc',
          actionableDiff
        ).map((item) => item.slug),
        sortShoppingIntentMatchedDeals(input, 'rating_desc').map(
          (item) => item.slug
        )
      );
    });

    it('renders expanded drawer deals in delta-prioritized order in default sort mode', () => {
      const saved = makeSavedIntent({
        id: 'intent-drawer-order',
        query: 'OLED laptop',
      });
      const wsMessages = pickClientMessages(localeCatalogs.en, 'watchlist');
      const html = renderToStaticMarkup(
        React.createElement(
          AppRouterContext.Provider,
          { value: mockRouter },
          React.createElement(
            IntlProvider,
            {
              locale: 'en',
              timeZone: 'Asia/Ho_Chi_Minh',
              messages: wsMessages,
            },
            React.createElement(ShoppingIntentPanel, {
              locale: 'en',
              initialSavedIntents: [saved],
              initialExpandedSavedIntentIds: [saved.id],
              initialSavedMatchesById: {
                [saved.id]: [unchangedA, newA, bigDrop],
              },
              initialIntentDiffsById: {
                [saved.id]: {
                  newMatchesCount: 1,
                  newPriceDropsCount: 1,
                  newMatchProductIds: ['mp-new-a'],
                  priceDropsByProductId: { 'mp-drop-big': 2_000_000 },
                  nextPricesByProductId: {},
                },
              },
            })
          )
        )
      );

      const dropIdx = html.indexOf('data-slug="drop-big"');
      const newIdx = html.indexOf('data-slug="new-a"');
      const unchangedIdx = html.indexOf('data-slug="unchanged-a"');
      assert.ok(dropIdx >= 0 && newIdx >= 0 && unchangedIdx >= 0);
      assert.ok(dropIdx < newIdx);
      assert.ok(newIdx < unchangedIdx);
    });
  });

  describe('locale key parity', () => {
    it('defines watchlist.intentStaleBadge in vi.json and en.json and exposes it to watchlist client messages', () => {
      const viWatchlist = (viMessages as { watchlist: Record<string, string> })
        .watchlist;
      const enWatchlist = (enMessages as { watchlist: Record<string, string> })
        .watchlist;

      assert.equal(viWatchlist.intentStaleBadge, 'Cần kiểm tra lại');
      assert.equal(enWatchlist.intentStaleBadge, 'Due for refresh');

      const pickedVi = pickClientMessages(localeCatalogs.vi, 'watchlist') as {
        watchlist: Record<string, string>;
      };
      const pickedEn = pickClientMessages(localeCatalogs.en, 'watchlist') as {
        watchlist: Record<string, string>;
      };
      assert.equal(pickedVi.watchlist.intentStaleBadge, 'Cần kiểm tra lại');
      assert.equal(pickedEn.watchlist.intentStaleBadge, 'Due for refresh');
    });
  });

  describe('Wave 277 focus/visibility refresh and hidden mobile chip scrollbars (DOS/Rate#7178)', () => {
    it('refreshes hydratedNowMs inside handleVisibilityChange (visible branch) and handleWindowFocus without polling', () => {
      const source = readFileSync(panelPath, 'utf8');
      assert.doesNotMatch(source, /setInterval\s*\(/);
      assert.match(
        source,
        /const handleVisibilityChange = \(\) => \{\s*if \(\s*typeof document !== 'undefined' &&\s*document\.visibilityState === 'visible'\s*\) \{\s*setHydratedNowMs\(Date\.now\(\)\);\s*controller\.maybeTrigger\('visibility'\);\s*\}\s*\};/
      );
      assert.match(
        source,
        /const handleWindowFocus = \(\) => \{\s*setHydratedNowMs\(Date\.now\(\)\);\s*controller\.maybeTrigger\('focus'\);\s*\};/
      );
    });

    it('hides native horizontal scrollbars on the 4 mobile chip rows while keeping scroll-snap and keyboard/touch scrolling intact', () => {
      const saved = makeSavedIntent({
        id: 'intent-edit-scrollbar',
        query: 'OLED laptop under 25M',
      });
      const wsMessages = pickClientMessages(localeCatalogs.en, 'watchlist');
      const html = renderToStaticMarkup(
        React.createElement(
          AppRouterContext.Provider,
          { value: mockRouter },
          React.createElement(
            IntlProvider,
            {
              locale: 'en',
              timeZone: 'Asia/Ho_Chi_Minh',
              messages: wsMessages,
            },
            React.createElement(ShoppingIntentPanel, {
              locale: 'en',
              initialQuery: 'OLED laptop under 25M',
              initialCriteria: makeCriteria(),
              initialSummaryChips: [
                {
                  key: 'maxPriceVnd',
                  kind: 'budget',
                  label: '<= 25M VND',
                },
              ],
              initialSavedIntents: [saved],
              initialEditingSavedIntentId: saved.id,
            })
          )
        )
      );

      for (const testId of [
        'shopping-intent-presets',
        'shopping-intent-chips',
        'shopping-intent-toggles',
        'shopping-intent-edit-toggles',
      ]) {
        const tagMatch = html.match(
          new RegExp(`<div\\b[^>]*data-testid="${testId}"[^>]*>`)
        );
        assert.ok(tagMatch, `Expected rendered div for ${testId}`);
        const classMatch = tagMatch[0].match(/class="([^"]*)"/);
        assert.ok(classMatch, `Expected class attribute on ${testId}`);
        const classValue = classMatch[1] ?? '';
        assert.ok(
          classValue.includes('overflow-x-auto'),
          `${testId} must keep overflow-x-auto for horizontal scrolling`
        );
        assert.ok(
          classValue.includes('snap-x snap-proximity'),
          `${testId} must keep snap-x snap-proximity`
        );
        assert.ok(
          classValue.includes('[scrollbar-width:none]'),
          `${testId} must declare [scrollbar-width:none]`
        );
        assert.ok(
          classValue.includes('[&amp;::-webkit-scrollbar]:hidden') ||
            classValue.includes('[&::-webkit-scrollbar]:hidden'),
          `${testId} must declare [&::-webkit-scrollbar]:hidden`
        );
        assert.ok(
          !classValue.includes('[scrollbar-width:thin]'),
          `${testId} must not declare [scrollbar-width:thin]`
        );
      }
    });
  });

  describe('Wave 278 drawer sort bar hidden scrollbar (DOS/Rate#7186)', () => {
    it('leaves zero [scrollbar-width:thin] occurrences in ShoppingIntentPanel.tsx and hides native scrollbar on shopping-intent-drawer-sort-bar', () => {
      const source = readFileSync(panelPath, 'utf8');
      assert.equal(
        source.includes('[scrollbar-width:thin]'),
        false,
        'ShoppingIntentPanel.tsx must contain zero [scrollbar-width:thin] occurrences'
      );

      const saved = makeSavedIntent({
        id: 'intent-drawer-scrollbar',
        query: 'OLED laptop',
      });
      const match = makeMatchItem({
        masterProductId: 'mp-drawer-scrollbar',
        slug: 'drawer-scrollbar',
        lowestVerifiedPriceVnd: 15_000_000,
      });
      const wsMessages = pickClientMessages(localeCatalogs.en, 'watchlist');
      const html = renderToStaticMarkup(
        React.createElement(
          AppRouterContext.Provider,
          { value: mockRouter },
          React.createElement(
            IntlProvider,
            {
              locale: 'en',
              timeZone: 'Asia/Ho_Chi_Minh',
              messages: wsMessages,
            },
            React.createElement(ShoppingIntentPanel, {
              locale: 'en',
              initialSavedIntents: [saved],
              initialExpandedSavedIntentIds: [saved.id],
              initialSavedMatchesById: {
                [saved.id]: [match],
              },
            })
          )
        )
      );

      const tagMatch = html.match(
        /<div\b[^>]*data-testid="shopping-intent-drawer-sort-bar"[^>]*>/
      );
      assert.ok(
        tagMatch,
        'Expected rendered div for shopping-intent-drawer-sort-bar'
      );
      const classMatch = tagMatch[0].match(/class="([^"]*)"/);
      assert.ok(
        classMatch,
        'Expected class attribute on shopping-intent-drawer-sort-bar'
      );
      const classValue = classMatch[1] ?? '';
      assert.ok(
        classValue.includes('overflow-x-auto'),
        'shopping-intent-drawer-sort-bar must keep overflow-x-auto'
      );
      assert.ok(
        classValue.includes('snap-x snap-proximity'),
        'shopping-intent-drawer-sort-bar must keep snap-x snap-proximity'
      );
      assert.ok(
        classValue.includes('[scrollbar-width:none]'),
        'shopping-intent-drawer-sort-bar must declare [scrollbar-width:none]'
      );
      assert.ok(
        classValue.includes('[&amp;::-webkit-scrollbar]:hidden') ||
          classValue.includes('[&::-webkit-scrollbar]:hidden'),
        'shopping-intent-drawer-sort-bar must declare [&::-webkit-scrollbar]:hidden'
      );
      assert.ok(
        !classValue.includes('[scrollbar-width:thin]'),
        'shopping-intent-drawer-sort-bar must not declare [scrollbar-width:thin]'
      );
    });
  });

  describe('Wave 279 remaining watchlist scrollbars hidden (DOS/Rate#7193)', () => {
    it('leaves zero [scrollbar-width:thin] occurrences across all *.tsx files in apps/web/src/components/watchlist/', () => {
      const tsxFiles = readdirSync(watchlistDir)
        .filter((name) => name.endsWith('.tsx'))
        .sort();
      assert.ok(
        tsxFiles.length > 0,
        'Expected at least one .tsx file in apps/web/src/components/watchlist/'
      );
      const offenders = tsxFiles.filter((name) =>
        readFileSync(join(watchlistDir, name), 'utf8').includes(
          '[scrollbar-width:thin]'
        )
      );
      assert.deepEqual(
        offenders,
        [],
        `Expected zero [scrollbar-width:thin] occurrences across watchlist *.tsx files, found: ${offenders.join(', ')}`
      );
    });
  });

  describe('Wave 281 saved intent card header and actions layout (DOS/Rate#7206)', () => {
    it('stacks the full-width query header above a two-group wrapping action bar with all 6 buttons intact', () => {
      const saved = makeSavedIntent({
        id: 'intent-card-layout',
        query:
          'Thin OLED laptop 16GB RAM 512GB SSD under 25M VND from official mall',
      });
      const wsMessages = pickClientMessages(localeCatalogs.en, 'watchlist');
      const html = renderToStaticMarkup(
        React.createElement(
          AppRouterContext.Provider,
          { value: mockRouter },
          React.createElement(
            IntlProvider,
            {
              locale: 'en',
              timeZone: 'Asia/Ho_Chi_Minh',
              messages: wsMessages,
            },
            React.createElement(ShoppingIntentPanel, {
              locale: 'en',
              initialSavedIntents: [saved],
            })
          )
        )
      );

      const headerMatch = html.match(
        /<div\b[^>]*data-testid="shopping-intent-saved-header"[^>]*>/
      );
      assert.ok(
        headerMatch,
        'Expected rendered div for shopping-intent-saved-header'
      );
      const headerClass = headerMatch[0].match(/class="([^"]*)"/)?.[1] ?? '';
      assert.ok(
        headerClass.includes('flex-col'),
        'shopping-intent-saved-header must stack with flex-col'
      );
      assert.ok(
        !headerClass.includes('sm:flex-row'),
        'shopping-intent-saved-header must not switch to sm:flex-row'
      );

      const actionsStart = html.indexOf(
        'data-testid="shopping-intent-saved-actions"'
      );
      assert.ok(
        actionsStart >= 0,
        'Expected rendered div for shopping-intent-saved-actions'
      );
      const actionsTagMatch = html.match(
        /<div\b[^>]*data-testid="shopping-intent-saved-actions"[^>]*>/
      );
      assert.ok(actionsTagMatch);
      const actionsClass =
        actionsTagMatch[0].match(/class="([^"]*)"/)?.[1] ?? '';
      assert.ok(
        actionsClass.includes('flex-wrap'),
        'shopping-intent-saved-actions must wrap cleanly with flex-wrap'
      );
      assert.ok(
        !actionsClass.includes('shrink-0'),
        'shopping-intent-saved-actions must not force shrink-0'
      );
      assert.ok(
        actionsClass.includes(
          'border-t-[1px] border-solid border-border-subtle'
        ),
        'shopping-intent-saved-actions must render the top divider using the repo border convention'
      );

      const actionsEnd = html.indexOf('</li>', actionsStart);
      assert.ok(
        actionsEnd > actionsStart,
        'Expected closing </li> for saved item'
      );
      const actionsSlice = html.slice(actionsStart, actionsEnd);
      const buttonGroupMatches = actionsSlice.match(
        /<div class="flex flex-wrap items-center gap-\[8px\]">/g
      );
      assert.equal(
        buttonGroupMatches?.length,
        2,
        'Expected two grouped flex containers inside shopping-intent-saved-actions'
      );

      const expectedTestIdsInOrder = [
        'shopping-intent-expand-deals-btn',
        'shopping-intent-refresh-saved-btn',
        'shopping-intent-toggle-alerts-btn',
        'shopping-intent-toggle-pause-btn',
        'shopping-intent-edit-saved-btn',
        'shopping-intent-remove-saved-btn',
      ];
      let lastIdx = -1;
      for (const testId of expectedTestIdsInOrder) {
        const idx = actionsSlice.indexOf(`data-testid="${testId}"`);
        assert.ok(idx >= 0, `Expected ${testId} inside saved actions bar`);
        assert.ok(
          idx > lastIdx,
          `Expected ${testId} to preserve left-to-right group ordering`
        );
        lastIdx = idx;
      }

      const secondGroupIdx = actionsSlice.indexOf(
        '<div class="flex flex-wrap items-center gap-[8px]">',
        actionsSlice.indexOf(
          '<div class="flex flex-wrap items-center gap-[8px]">'
        ) + 1
      );
      assert.ok(
        actionsSlice.indexOf(
          'data-testid="shopping-intent-refresh-saved-btn"'
        ) < secondGroupIdx,
        'Refresh button must sit in the primary left group'
      );
      assert.ok(
        actionsSlice.indexOf(
          'data-testid="shopping-intent-toggle-alerts-btn"'
        ) > secondGroupIdx,
        'Alerts button must sit in the management right group'
      );
    });
  });
});
