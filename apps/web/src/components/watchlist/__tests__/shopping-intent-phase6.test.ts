import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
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
import {
  MAX_COMPARE_ITEMS,
  clearCompareTray,
  getCompareTray,
  subscribeCompareTray,
} from '@/components/compare/compare-tray';
import type {
  SavedShoppingIntent,
  ShoppingIntentCriteria,
  ShoppingIntentMatchItem,
} from '@/lib/shopping-intent-types';
import csMessages from '../../../../locales/cs.json';
import enMessages from '../../../../locales/en.json';
import viMessages from '../../../../locales/vi.json';
import { pickClientMessages } from '../../../lib/client-messages';
import ShoppingIntentPanel, {
  SHOPPING_INTENT_DRAWER_SORT_MODES,
  type ShoppingIntentDrawerSortMode,
  buildCompareTrayItemFromShoppingIntentMatch,
  sortShoppingIntentMatchedDeals,
  toggleShoppingIntentMatchCompare,
} from '../ShoppingIntentPanel';

const here = dirname(fileURLToPath(import.meta.url));
const panelPath = join(here, '..', 'ShoppingIntentPanel.tsx');

const mockRouter: AppRouterInstance = {
  back: () => {},
  forward: () => {},
  refresh: () => {},
  push: () => {},
  replace: () => {},
  prefetch: () => {},
  bfcacheId: 'test-shopping-intent-phase6',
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
  cs: csMessages as unknown as Record<string, unknown>,
} as const;

const PHASE6_LOCALE_KEYS = [
  'intentDrawerAddWatchlistBtn',
  'intentDrawerSortLabel',
  'intentDrawerSortAria',
  'intentDrawerSortDefault',
  'intentDrawerSortPriceAsc',
  'intentDrawerSortDiscountDesc',
  'intentDrawerSortRatingDesc',
  'intentDrawerCompareBtn',
  'intentDrawerComparingBtn',
  'intentDrawerCompareAddAria',
  'intentDrawerCompareRemoveAria',
  'intentDrawerCompareLimitNotice',
  'intentDrawerCompareCategorySwitchedNotice',
] as const;

function makeCriteria(
  overrides: Partial<ShoppingIntentCriteria> = {}
): ShoppingIntentCriteria {
  return {
    categorySlug: 'laptops',
    minPriceVnd: null,
    maxPriceVnd: 25_000_000,
    minRamGb: 32,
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
    lastSeenPricesByProductId: { 'mp-1': 22_500_000 },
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
    name: 'ASUS Zenbook 14 OLED 32GB',
    displayName: 'ASUS Zenbook 14 OLED 32GB',
    brand: 'ASUS',
    categorySlug: 'laptops',
    productHref: `/laptops/${overrides.slug}`,
    imageUrl: null,
    currency: 'VND',
    maxPriceVnd: overrides.lowestVerifiedPriceVnd + 2_000_000,
    ramGb: 32,
    storageGb: 1024,
    ratingStars5: 4.8,
    buyerStars5: 4.8,
    reviewCount: 41,
    expertStars5: 4.6,
    merchantCount: 5,
    platformCount: 3,
    bestOffer: {
      id: `off-${overrides.masterProductId}`,
      platform: 'tiki',
      merchantName: 'Tiki Trading',
      priceVnd: overrides.lowestVerifiedPriceVnd,
      originalPriceVnd: overrides.lowestVerifiedPriceVnd + 3_000_000,
      isOfficialMall: true,
      isTrustedMerchant: true,
      verifiedSafe: true,
      trustScore: 96,
      url: 'https://tiki.vn/product-p1.html',
    },
    dealVerdict: 'genuine_deal',
    savingsVsMedianPct: 11.4,
    savingsVsMedianVnd: 2_500_000,
    matchedTags: ['RAM 32GB', '1TB'],
    matchScore: 94,
    observedAt: '2026-12-18T09:30:00.000Z',
    ...overrides,
  };
}

function createMockWindowWithEvents() {
  const backing = new Map<string, string>();
  const listeners = new Map<string, Set<(event: Event) => void>>();
  const mockWindow = {
    localStorage: {
      getItem(key: string) {
        return backing.get(key) ?? null;
      },
      setItem(key: string, val: string) {
        backing.set(key, val);
      },
      removeItem(key: string) {
        backing.delete(key);
      },
    },
    addEventListener(type: string, listener: (event: Event) => void) {
      let bucket = listeners.get(type);
      if (!bucket) {
        bucket = new Set();
        listeners.set(type, bucket);
      }
      bucket.add(listener);
    },
    removeEventListener(type: string, listener: (event: Event) => void) {
      listeners.get(type)?.delete(listener);
    },
    dispatchEvent(event: Event) {
      const bucket = listeners.get(event.type);
      if (bucket) {
        for (const fn of Array.from(bucket)) {
          fn(event);
        }
      }
      return true;
    },
  };
  return { backing, mockWindow };
}

describe('Shopping Intent Phase 6 - Drawer sort pills, compare toggle, and CTA polish (DOS/Rate#4297)', () => {
  it('sorts matched deals cleanly across default, price_asc, discount_desc, and strict 5-star rating_desc modes', () => {
    const dealA = makeMatchItem({
      masterProductId: 'mp-a',
      slug: 'deal-a',
      lowestVerifiedPriceVnd: 24_000_000,
      savingsVsMedianPct: 8.5,
      buyerStars5: 4.5,
      reviewCount: 25,
      expertStars5: 4.9,
      ratingStars5: 4.5,
    });
    const dealB = makeMatchItem({
      masterProductId: 'mp-b',
      slug: 'deal-b',
      lowestVerifiedPriceVnd: 19_500_000,
      savingsVsMedianPct: null,
      bestOffer: {
        id: 'off-b',
        platform: 'tiki',
        merchantName: 'Tiki',
        priceVnd: 19_500_000,
        originalPriceVnd: 26_000_000, // 25% real discount
        isOfficialMall: true,
        isTrustedMerchant: true,
        verifiedSafe: true,
        trustScore: 95,
        url: 'https://tiki.vn/deal-b',
      },
      buyerStars5: null,
      reviewCount: null,
      expertStars5: 4.7,
      ratingStars5: 4.7,
    });
    const dealC = makeMatchItem({
      masterProductId: 'mp-c',
      slug: 'deal-c',
      lowestVerifiedPriceVnd: 21_000_000,
      savingsVsMedianPct: 16.2,
      buyerStars5: 4.7,
      reviewCount: 12,
      expertStars5: 4.3,
      ratingStars5: 4.7,
    });
    const dealD = makeMatchItem({
      masterProductId: 'mp-d',
      slug: 'deal-d',
      lowestVerifiedPriceVnd: 21_000_000,
      savingsVsMedianPct: null,
      bestOffer: {
        id: 'off-d',
        platform: 'shopee',
        merchantName: 'Shady',
        priceVnd: 21_000_000,
        originalPriceVnd: 42_000_000, // bait discount must be ignored
        isOfficialMall: false,
        isTrustedMerchant: false,
        verifiedSafe: false,
        baitPriceWarning: true,
        trustScore: 30,
        url: 'https://shopee.vn/deal-d',
      },
      buyerStars5: 4.7,
      reviewCount: 80,
      expertStars5: 4.1,
      ratingStars5: 4.7,
    });
    const dealMissing = makeMatchItem({
      masterProductId: 'mp-missing',
      slug: 'deal-missing',
      lowestVerifiedPriceVnd: 0,
      savingsVsMedianPct: null,
      bestOffer: null,
      buyerStars5: null,
      reviewCount: null,
      expertStars5: null,
      ratingStars5: null,
    });

    const input = [dealA, dealB, dealC, dealD, dealMissing];
    const originalSlugs = input.map((d) => d.slug);

    // 1. default preserves original order without mutating input
    const sortedDefault = sortShoppingIntentMatchedDeals(input, 'default');
    assert.notEqual(sortedDefault, input);
    assert.deepEqual(
      sortedDefault.map((d) => d.slug),
      originalSlugs
    );

    // 2. price_asc puts lowest positive prices first, deterministic tie-break on equal price, missing/0 last
    const sortedPrice = sortShoppingIntentMatchedDeals(input, 'price_asc');
    assert.deepEqual(
      sortedPrice.map((d) => d.slug),
      ['deal-b', 'deal-c', 'deal-d', 'deal-a', 'deal-missing']
    );

    // 3. discount_desc ranks genuine discounts highest (including offer fallback), ignores bait discounts, nulls last
    const sortedDiscount = sortShoppingIntentMatchedDeals(
      input,
      'discount_desc'
    );
    assert.deepEqual(
      sortedDiscount.map((d) => d.slug),
      ['deal-b', 'deal-c', 'deal-a', 'deal-d', 'deal-missing']
    );

    // 4. rating_desc uses strict 5-star ordering: buyer first (4.7 with 80 reviews > 4.7 with 12 reviews > 4.7 expert fallback > 4.5 buyer even though expert is 4.9 > unrated)
    const sortedRating = sortShoppingIntentMatchedDeals(input, 'rating_desc');
    assert.deepEqual(
      sortedRating.map((d) => d.slug),
      ['deal-d', 'deal-c', 'deal-b', 'deal-a', 'deal-missing']
    );

    // Input array must remain untouched
    assert.deepEqual(
      input.map((d) => d.slug),
      originalSlugs
    );

    // Edge cases: empty, single item, NaN/negative/invalid sortMode
    assert.deepEqual(sortShoppingIntentMatchedDeals([], 'price_asc'), []);
    const single = sortShoppingIntentMatchedDeals([dealA], 'rating_desc');
    assert.deepEqual(
      single.map((d) => d.slug),
      ['deal-a']
    );

    const unknownSort = sortShoppingIntentMatchedDeals(
      input,
      'unknown_mode' as ShoppingIntentDrawerSortMode
    );
    assert.deepEqual(
      unknownSort.map((d) => d.slug),
      originalSlugs
    );

    // Non-finite prices and ratings are safely pushed to the end
    const nanPriceDeal = makeMatchItem({
      masterProductId: 'mp-nan',
      slug: 'deal-nan',
      lowestVerifiedPriceVnd: Number.NaN,
      buyerStars5: Number.NaN,
      expertStars5: 6.5, // clamped to 5.0 max
      ratingStars5: null,
    });
    const validFiveDeal = makeMatchItem({
      masterProductId: 'mp-five',
      slug: 'deal-five',
      lowestVerifiedPriceVnd: 15_000_000,
      buyerStars5: 5.0,
      reviewCount: 3,
      expertStars5: 4.5,
      ratingStars5: 5.0,
    });
    assert.deepEqual(
      sortShoppingIntentMatchedDeals(
        [nanPriceDeal, validFiveDeal],
        'price_asc'
      ).map((d) => d.slug),
      ['deal-five', 'deal-nan']
    );
    assert.deepEqual(
      sortShoppingIntentMatchedDeals(
        [nanPriceDeal, validFiveDeal],
        'rating_desc'
      ).map((d) => d.slug),
      ['deal-five', 'deal-nan']
    );
  });

  it('toggles Compare Tray items cleanly, syncs tray subscribers, enforces tray limit, and handles category switches', () => {
    const originalWindow = globalThis.window;
    const { mockWindow } = createMockWindowWithEvents();
    (globalThis as unknown as { window: typeof mockWindow }).window =
      mockWindow;

    try {
      clearCompareTray();
      let subscriberCalls = 0;
      const unsubscribe = subscribeCompareTray(() => {
        subscriberCalls += 1;
      });

      const laptop1 = makeMatchItem({
        masterProductId: 'mp-cmp-1',
        slug: 'asus-zenbook-14-oled',
        name: 'ASUS Zenbook 14 OLED',
        displayName: 'ASUS Zenbook 14 OLED',
        lowestVerifiedPriceVnd: 22_990_000,
        categorySlug: 'laptops',
      });
      const built = buildCompareTrayItemFromShoppingIntentMatch(laptop1);
      assert.equal(built.slug, 'asus-zenbook-14-oled');
      assert.equal(built.categorySlug, 'laptops');
      assert.equal(built.categoryPath, '/laptops');
      assert.equal(built.min_price, 22_990_000);

      // 1. Add item to Compare Tray
      const addRes = toggleShoppingIntentMatchCompare(laptop1);
      assert.equal(addRes.inCompare, true);
      assert.equal(addRes.added, true);
      assert.equal(addRes.removed, false);
      assert.equal(addRes.limitReached, false);
      assert.equal(addRes.categorySwitched, false);
      assert.equal(addRes.persisted, true);
      assert.equal(addRes.compareSlugs.has('asus-zenbook-14-oled'), true);
      assert.equal(getCompareTray().length, 1);
      assert.ok(subscriberCalls >= 1);

      // 2. Toggle same item again removes it
      const removeRes = toggleShoppingIntentMatchCompare(laptop1);
      assert.equal(removeRes.inCompare, false);
      assert.equal(removeRes.added, false);
      assert.equal(removeRes.removed, true);
      assert.equal(removeRes.limitReached, false);
      assert.equal(getCompareTray().length, 0);

      // 3. Fill tray up to MAX_COMPARE_ITEMS (4), then 5th reports limitReached
      for (let i = 1; i <= MAX_COMPARE_ITEMS; i += 1) {
        const res = toggleShoppingIntentMatchCompare(
          makeMatchItem({
            masterProductId: `mp-fill-${i}`,
            slug: `laptop-fill-${i}`,
            name: `Laptop Fill ${i}`,
            displayName: `Laptop Fill ${i}`,
            lowestVerifiedPriceVnd: 18_000_000 + i * 1_000_000,
            categorySlug: 'laptops',
          })
        );
        assert.equal(res.added, true);
        assert.equal(res.limitReached, false);
      }
      assert.equal(getCompareTray().length, MAX_COMPARE_ITEMS);

      const overflowRes = toggleShoppingIntentMatchCompare(
        makeMatchItem({
          masterProductId: 'mp-fill-5',
          slug: 'laptop-fill-5',
          name: 'Laptop Fill 5',
          displayName: 'Laptop Fill 5',
          lowestVerifiedPriceVnd: 25_000_000,
          categorySlug: 'laptops',
        })
      );
      assert.equal(overflowRes.inCompare, false);
      assert.equal(overflowRes.added, false);
      assert.equal(overflowRes.limitReached, true);
      assert.equal(overflowRes.compareSlugs.size, MAX_COMPARE_ITEMS);
      assert.equal(getCompareTray().length, MAX_COMPARE_ITEMS);

      // 4. Switching to another canonical category replaces tray cleanly with categorySwitched=true
      const phoneDeal = makeMatchItem({
        masterProductId: 'mp-phone-1',
        slug: 'iphone-16-pro',
        name: 'iPhone 16 Pro',
        displayName: 'iPhone 16 Pro',
        brand: 'Apple',
        lowestVerifiedPriceVnd: 27_990_000,
        categorySlug: 'smartphones',
      });
      const switchRes = toggleShoppingIntentMatchCompare(phoneDeal);
      assert.equal(switchRes.inCompare, true);
      assert.equal(switchRes.added, true);
      assert.equal(switchRes.categorySwitched, true);
      assert.equal(switchRes.limitReached, false);
      assert.deepEqual(
        getCompareTray().map((i) => i.slug),
        ['iphone-16-pro']
      );

      // 5. Invalid slug is rejected safely without mutating tray
      const invalidRes = toggleShoppingIntentMatchCompare(
        makeMatchItem({
          masterProductId: 'mp-bad',
          slug: '__proto__',
          lowestVerifiedPriceVnd: 10_000_000,
        })
      );
      assert.equal(invalidRes.added, false);
      assert.equal(invalidRes.persisted, false);
      assert.deepEqual(
        getCompareTray().map((i) => i.slug),
        ['iphone-16-pro']
      );

      unsubscribe();
      clearCompareTray();
    } finally {
      (globalThis as unknown as { window: typeof originalWindow }).window =
        originalWindow;
    }
  });

  it('prevents doubled "+ +" Watchlist/Compare CTA labels and renders Phase 6 drawer controls across vi, en, and cs', () => {
    const savedIntents: SavedShoppingIntent[] = [
      makeSavedIntent({
        id: 'intent-p6-1',
        query: 'Laptop OLED 32GB under 25M',
      }),
    ];
    const drawerDeals: ShoppingIntentMatchItem[] = [
      makeMatchItem({
        masterProductId: 'mp-p6-expensive',
        slug: 'laptop-expensive',
        name: 'ASUS Zenbook Pro 32GB',
        displayName: 'ASUS Zenbook Pro 32GB',
        lowestVerifiedPriceVnd: 24_500_000,
        savingsVsMedianPct: 8,
        buyerStars5: 4.5,
      }),
      makeMatchItem({
        masterProductId: 'mp-p6-cheap',
        slug: 'laptop-cheap',
        name: 'Lenovo Yoga Slim 7 32GB',
        displayName: 'Lenovo Yoga Slim 7 32GB',
        brand: 'Lenovo',
        lowestVerifiedPriceVnd: 19_990_000,
        savingsVsMedianPct: 18,
        buyerStars5: 4.9,
      }),
    ];

    for (const locale of ['vi', 'en', 'cs'] as const) {
      const wsMessages = pickClientMessages(
        localeCatalogs[locale],
        'watchlist'
      );
      const watchlistNamespace = (
        localeCatalogs[locale] as { watchlist: Record<string, string> }
      ).watchlist;

      for (const key of PHASE6_LOCALE_KEYS) {
        const val = watchlistNamespace[key];
        assert.ok(
          typeof val === 'string' && val.trim().length > 0,
          `Missing locale key watchlist.${key} in ${locale}.json`
        );
        assert.doesNotMatch(
          val,
          /[\u2013\u2014]|&[mn]dash;/i,
          `watchlist.${key} in ${locale}.json must not contain em/en-dashes`
        );
        assert.doesNotMatch(
          val,
          /\b\d+(?:[.,]\d+)?\s*\/\s*10(?![\d/])|thang 10|\bout of 10\b/i,
          `watchlist.${key} in ${locale}.json must not contain /10 ratings`
        );
      }

      // Explicit guard: CTA labels paired with a plus SVG icon must NEVER start with "+"
      assert.doesNotMatch(
        watchlistNamespace.intentDrawerAddWatchlistBtn!.trim(),
        /^\+/,
        `watchlist.intentDrawerAddWatchlistBtn in ${locale}.json must not start with "+" (would render "+ +")`
      );
      assert.doesNotMatch(
        watchlistNamespace.intentDrawerCompareBtn!.trim(),
        /^\+/,
        `watchlist.intentDrawerCompareBtn in ${locale}.json must not start with "+" (would render "+ +")`
      );

      const html = renderToStaticMarkup(
        React.createElement(
          AppRouterContext.Provider,
          { value: mockRouter },
          React.createElement(
            IntlProvider,
            { locale, timeZone: 'Asia/Ho_Chi_Minh', messages: wsMessages },
            React.createElement(ShoppingIntentPanel, {
              locale,
              initialSavedIntents: savedIntents,
              initialWatchedSlugs: [],
              initialCompareSlugs: ['laptop-cheap'],
              initialExpandedSavedIntentIds: ['intent-p6-1'],
              initialSavedMatchesById: {
                'intent-p6-1': drawerDeals,
              },
              initialDrawerSortById: {
                'intent-p6-1': 'price_asc',
              },
              initialDrawerCompareFeedback: {
                intentId: 'intent-p6-1',
                kind: 'limit_reached',
              },
            })
          )
        )
      );

      // Sort bar + all 4 sort pills rendered with accessible aria-pressed and touch targets
      assert.ok(html.includes('data-testid="shopping-intent-drawer-sort-bar"'));
      for (const mode of SHOPPING_INTENT_DRAWER_SORT_MODES) {
        assert.ok(
          html.includes(`data-testid="shopping-intent-drawer-sort-${mode}"`),
          `Missing sort pill ${mode} for locale ${locale}`
        );
      }
      assert.match(
        html,
        /aria-pressed="true"[^>]*data-testid="shopping-intent-drawer-sort-price_asc"|data-testid="shopping-intent-drawer-sort-price_asc"[^>]*aria-pressed="true"/
      );

      // price_asc sort order renders laptop-cheap BEFORE laptop-expensive
      const cheapIdx = html.indexOf('data-slug="laptop-cheap"');
      const expensiveIdx = html.indexOf('data-slug="laptop-expensive"');
      assert.ok(
        cheapIdx > 0 && expensiveIdx > cheapIdx,
        `Expected price_asc to render laptop-cheap before laptop-expensive in ${locale}`
      );

      // Compare toggle buttons render with aria-pressed="true" for compared item and "false" for uncompared item
      assert.ok(
        html.includes('data-testid="shopping-intent-drawer-compare-btn"')
      );
      assert.match(
        html,
        /aria-pressed="true"[^>]*data-testid="shopping-intent-drawer-compare-btn"|data-testid="shopping-intent-drawer-compare-btn"[^>]*aria-pressed="true"/
      );
      assert.match(
        html,
        /aria-pressed="false"[^>]*data-testid="shopping-intent-drawer-compare-btn"|data-testid="shopping-intent-drawer-compare-btn"[^>]*aria-pressed="false"/
      );

      // Compare feedback notice renders cleanly when limit_reached
      assert.ok(
        html.includes('data-testid="shopping-intent-drawer-compare-feedback"')
      );
      assert.ok(html.includes('role="status"'));

      // Explicit HTML guard preventing "+ +" or "</svg> +" duplication inside drawer Watchlist & Compare CTAs
      const drawerPinButtons =
        html.match(
          /<button[^>]*data-testid="shopping-intent-drawer-pin-btn"[^>]*>[\s\S]*?<\/button>/g
        ) ?? [];
      assert.equal(drawerPinButtons.length, 2);
      for (const btnHtml of drawerPinButtons) {
        assert.doesNotMatch(
          btnHtml,
          /\+\s*\+|<\/svg>\s*\+/,
          `Watchlist CTA in ${locale} must not duplicate "+" next to icon`
        );
        assert.ok(btnHtml.includes('min-h-11'));
        assert.ok(btnHtml.includes('sm:min-h-9'));
      }

      const drawerCompareButtons =
        html.match(
          /<button[^>]*data-testid="shopping-intent-drawer-compare-btn"[^>]*>[\s\S]*?<\/button>/g
        ) ?? [];
      assert.equal(drawerCompareButtons.length, 2);
      for (const btnHtml of drawerCompareButtons) {
        assert.doesNotMatch(
          btnHtml,
          /\+\s*\+|<\/svg>\s*\+/,
          `Compare CTA in ${locale} must not duplicate "+" next to icon`
        );
        assert.ok(btnHtml.includes('min-h-11'));
        assert.ok(btnHtml.includes('sm:min-h-9'));
      }

      // Strict 5-star UI and zero em/en-dashes
      assert.doesNotMatch(html, /\b\d+(?:[.,]\d+)?\s*\/\s*10(?![\d/])/);
      assert.doesNotMatch(html, /[\u2013\u2014]/);
    }

    // Source hygiene check
    const panelSrc = readFileSync(panelPath, 'utf8');
    assert.doesNotMatch(panelSrc, /[\u2013\u2014]|&[mn]dash;/i);
    assert.doesNotMatch(panelSrc, /\bMath\.random\s*\(/);
  });
});
