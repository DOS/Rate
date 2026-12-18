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
import type {
  SavedShoppingIntent,
  ShoppingIntentCriteria,
  ShoppingIntentMatchItem,
} from '@/lib/shopping-intent-types';
import csMessages from '../../../../locales/cs.json';
import enMessages from '../../../../locales/en.json';
import viMessages from '../../../../locales/vi.json';
import { pickClientMessages } from '../../../lib/client-messages';
import {
  buildShoppingIntentSummary,
  parseShoppingIntent,
} from '../../../server/rate/shopping-intent';
import ShoppingIntentPanel, {
  computeCanSaveActiveIntent,
  computeCompactDiscountPct,
  executeShoppingIntentBatchCheck,
  executeShoppingIntentMultiBatchCheck,
  mergeInlineEditCriteria,
  reconcileActivePanelStateOnInlineEdit,
  reconcileSavedIntentSingleRefresh,
  scheduleShoppingIntentAutoCheck,
} from '../ShoppingIntentPanel';
import {
  SHOPPING_INTENT_STORAGE_KEY,
  buildCriteriaSignature,
  countPausedShoppingIntents,
  getSavedShoppingIntents,
  recordShoppingIntentCheckSnapshots,
  saveShoppingIntent,
  selectAllIntentsForManualCheck,
  selectIntentsForBackgroundCheck,
  setShoppingIntentPaused,
  toggleSavedShoppingIntentPausedInList,
  toggleShoppingIntentPaused,
  updateSavedShoppingIntent,
  updateSavedShoppingIntentInList,
} from '../shopping-intent-store';

const here = dirname(fileURLToPath(import.meta.url));
const panelPath = join(here, '..', 'ShoppingIntentPanel.tsx');
const storePath = join(here, '..', 'shopping-intent-store.ts');
const typesPath = join(here, '..', '..', '..', 'lib/shopping-intent-types.ts');

const FIXED_NOW_MS = Date.parse('2026-12-18T10:00:00.000Z');

const mockRouter: AppRouterInstance = {
  back: () => {},
  forward: () => {},
  refresh: () => {},
  push: () => {},
  replace: () => {},
  prefetch: () => {},
  bfcacheId: 'test-shopping-intent-phase5',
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

const PHASE5_LOCALE_KEYS = [
  'intentPausedBadge',
  'intentPausedSummary',
  'intentBatchSkippedPausedNotice',
  'intentPauseSavedBtn',
  'intentResumeSavedBtn',
  'intentPauseSavedAria',
  'intentResumeSavedAria',
  'intentEditSavedBtn',
  'intentEditSavedAria',
  'intentEditQueryLabel',
  'intentEditSaveBtn',
  'intentEditSavingBtn',
  'intentEditCancelBtn',
  'intentExpandDealsBtn',
  'intentExpandDealsWithCountBtn',
  'intentExpandDealsAria',
  'intentDrawerAria',
  'intentDrawerLoading',
  'intentDrawerEmpty',
  'intentDrawerRetryBtn',
  'intentDrawerAddWatchlistBtn',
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

function createMockWindowStorage() {
  const backing = new Map<string, string>();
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
    addEventListener() {},
    removeEventListener() {},
    dispatchEvent() {
      return true;
    },
  };
  return { backing, mockWindow };
}

describe('Shopping Intent Phase 5 - Pause toggle, inline edit, and matched deals preview (DOS/Rate#4289)', () => {
  it('sanitizes legacy localStorage entries without paused to false and toggles paused state cleanly', () => {
    const originalWindow = globalThis.window;
    const { backing, mockWindow } = createMockWindowStorage();
    (globalThis as unknown as { window: typeof mockWindow }).window =
      mockWindow;

    try {
      const legacyPayload = [
        {
          id: 'intent-legacy-1',
          query: 'Laptop under 25M 32GB RAM',
          criteria: makeCriteria(),
          createdAt: '2026-12-01T00:00:00.000Z',
          updatedAt: '2026-12-02T00:00:00.000Z',
          alertsEnabled: true,
          lastCheckedAt: '2026-12-17T00:00:00.000Z',
          lastSeenPricesByProductId: { 'mp-1': 23_000_000 },
        },
        {
          id: 'intent-bad-paused',
          query: 'Smartphone 256GB under 18M',
          criteria: makeCriteria({ categorySlug: 'smartphones' }),
          createdAt: '2026-12-01T00:00:00.000Z',
          updatedAt: '2026-12-02T00:00:00.000Z',
          paused: 'true',
        },
        {
          id: 'intent-true-paused',
          query: 'Earbuds under 5M',
          criteria: makeCriteria({
            categorySlug: 'earbuds',
            maxPriceVnd: 5_000_000,
          }),
          createdAt: '2026-12-01T00:00:00.000Z',
          updatedAt: '2026-12-02T00:00:00.000Z',
          paused: true,
        },
      ];
      backing.set(SHOPPING_INTENT_STORAGE_KEY, JSON.stringify(legacyPayload));

      const loaded = getSavedShoppingIntents();
      assert.equal(loaded.length, 3);
      assert.equal(loaded[0]!.paused, false);
      assert.equal(loaded[1]!.paused, false);
      assert.equal(loaded[2]!.paused, true);
      assert.equal(countPausedShoppingIntents(loaded), 1);

      const pausedWrite = setShoppingIntentPaused('intent-legacy-1', true);
      assert.equal(pausedWrite.persisted, true);
      assert.equal(pausedWrite.items[0]!.paused, true);
      assert.equal(pausedWrite.items[0]!.createdAt, '2026-12-01T00:00:00.000Z');
      assert.equal(countPausedShoppingIntents(pausedWrite.items), 2);

      const toggledBack = toggleShoppingIntentPaused('intent-legacy-1');
      assert.equal(toggledBack.persisted, true);
      assert.equal(toggledBack.items[0]!.paused, false);
      assert.equal(countPausedShoppingIntents(toggledBack.items), 1);

      const badToggle = setShoppingIntentPaused('__proto__', true);
      assert.equal(badToggle.persisted, false);

      const pureToggle = toggleSavedShoppingIntentPausedInList(
        toggledBack.items,
        'intent-true-paused',
        undefined,
        '2026-12-18T11:00:00.000Z'
      );
      assert.equal(pureToggle.found, true);
      assert.equal(pureToggle.changed, true);
      assert.equal(pureToggle.items[2]!.paused, false);
      assert.equal(pureToggle.items[2]!.updatedAt, '2026-12-18T11:00:00.000Z');
      assert.equal(pureToggle.items[2]!.createdAt, '2026-12-01T00:00:00.000Z');
    } finally {
      (globalThis as unknown as { window: typeof originalWindow }).window =
        originalWindow;
    }
  });

  it('skips paused intents in auto-check, manual selection, and batch refresh helpers by default', async () => {
    const activeStale = makeSavedIntent({
      id: 'intent-active-1',
      query: 'Active stale laptop',
      paused: false,
      lastCheckedAt: '2026-12-18T08:00:00.000Z',
    });
    const pausedStale = makeSavedIntent({
      id: 'intent-paused-1',
      query: 'Paused stale laptop',
      paused: true,
      lastCheckedAt: null,
    });
    const activeSecond = makeSavedIntent({
      id: 'intent-active-2',
      query: 'Active stale phone',
      paused: false,
      lastCheckedAt: '2026-12-18T07:00:00.000Z',
    });

    const bgSelected = selectIntentsForBackgroundCheck(
      [activeStale, pausedStale, activeSecond],
      { nowMs: FIXED_NOW_MS, forceAll: false }
    );
    assert.deepEqual(
      bgSelected.map((i) => i.id),
      ['intent-active-2', 'intent-active-1']
    );

    const bgForceDefault = selectIntentsForBackgroundCheck(
      [activeStale, pausedStale],
      { nowMs: FIXED_NOW_MS, forceAll: true }
    );
    assert.deepEqual(
      bgForceDefault.map((i) => i.id),
      ['intent-active-1']
    );

    const bgIncludePaused = selectIntentsForBackgroundCheck(
      [activeStale, pausedStale],
      { nowMs: FIXED_NOW_MS, forceAll: true, includePaused: true }
    );
    assert.deepEqual(
      bgIncludePaused.map((i) => i.id),
      ['intent-paused-1', 'intent-active-1']
    );

    const manualSelected = selectAllIntentsForManualCheck([
      activeStale,
      pausedStale,
      activeSecond,
    ]);
    assert.deepEqual(
      manualSelected.map((i) => i.id),
      ['intent-active-2', 'intent-active-1']
    );

    const manualIncludePaused = selectAllIntentsForManualCheck(
      [activeStale, pausedStale],
      { includePaused: true }
    );
    assert.deepEqual(
      manualIncludePaused.map((i) => i.id),
      ['intent-paused-1', 'intent-active-1']
    );

    // scheduleShoppingIntentAutoCheck skips paused intents completely when all are paused
    let startCheckCalled = 0;
    const triggeredRef = { current: false };
    scheduleShoppingIntentAutoCheck({
      triggeredRef,
      sourceIntents: [pausedStale],
      startCheck: () => {
        startCheckCalled += 1;
        return new AbortController();
      },
    });
    assert.equal(startCheckCalled, 0);
    assert.equal(triggeredRef.current, true);

    // executeShoppingIntentBatchCheck & executeShoppingIntentMultiBatchCheck skip paused intents and report skippedPausedCount
    const requestedIds: string[] = [];
    const mockFetch: typeof fetch = (async (_url, init) => {
      const parsedBody = JSON.parse(String(init?.body ?? '{}')) as {
        intents: Array<{ id: string; criteria: ShoppingIntentCriteria }>;
      };
      for (const reqItem of parsedBody.intents) {
        requestedIds.push(reqItem.id);
      }
      return new Response(
        JSON.stringify({
          ok: true,
          data: {
            locale: 'en',
            count: parsedBody.intents.length,
            checkedAt: '2026-12-18T10:05:00.000Z',
            freshness: '2026-12-18T10:05:00.000Z',
            results: parsedBody.intents.map((reqItem) => ({
              id: reqItem.id,
              criteria: reqItem.criteria,
              summaryChips: [],
              totalCandidatesScanned: 10,
              count: 1,
              matches: [
                makeMatchItem({
                  masterProductId: `mp-${reqItem.id}`,
                  slug: `slug-${reqItem.id}`,
                  lowestVerifiedPriceVnd: 20_500_000,
                }),
              ],
              dealSignature: `sig-${reqItem.id}`,
              freshness: '2026-12-18T10:05:00.000Z',
            })),
          },
        }),
        {
          status: 200,
          headers: { 'content-type': 'application/json' },
        }
      );
    }) as typeof fetch;

    const singleBatch = await executeShoppingIntentBatchCheck({
      intents: [activeStale, pausedStale],
      currentSavedIntents: [activeStale, pausedStale],
      locale: 'en',
      signal: new AbortController().signal,
      fetchImpl: mockFetch,
    });
    assert.equal(singleBatch.ok, true);
    if (singleBatch.ok) {
      assert.equal(singleBatch.skippedPausedCount, 1);
      assert.deepEqual(requestedIds, ['intent-active-1']);
      assert.equal(singleBatch.updatedSavedIntents.length, 2);
      const stillPaused = singleBatch.updatedSavedIntents.find(
        (i) => i.id === 'intent-paused-1'
      );
      assert.equal(stillPaused?.paused, true);
      assert.equal(stillPaused?.lastCheckedAt, null);
    }

    // Multi-batch skips intents already paused AND intents paused mid-flight
    requestedIds.length = 0;
    const sevenItems: SavedShoppingIntent[] = [];
    for (let idx = 0; idx < 7; idx += 1) {
      sevenItems.push(
        makeSavedIntent({
          id: `intent-mb-${idx}`,
          query: `Goal ${idx}`,
          paused: idx === 0,
        })
      );
    }
    let liveList = [...sevenItems];
    let chunkCalls = 0;
    const multiOutcome = await executeShoppingIntentMultiBatchCheck({
      intents: sevenItems,
      getCurrentSavedIntents: () => liveList,
      locale: 'en',
      signal: new AbortController().signal,
      fetchImpl: mockFetch,
      onChunkSuccess: () => {
        chunkCalls += 1;
        if (chunkCalls === 1) {
          // User pauses intent-mb-6 while chunk 1 was in flight
          liveList = liveList.map((item) =>
            item.id === 'intent-mb-6' ? { ...item, paused: true } : item
          );
        }
      },
    });
    assert.equal(multiOutcome.ok, true);
    if (multiOutcome.ok) {
      assert.equal(multiOutcome.checkedCount, 5);
      assert.equal(multiOutcome.skippedPausedCount, 2);
      assert.equal(requestedIds.includes('intent-mb-0'), false);
      assert.equal(requestedIds.includes('intent-mb-6'), false);
    }
  });

  it('updates saved intents in-place preserving id, createdAt, and order without duplication', () => {
    const originalWindow = globalThis.window;
    const { mockWindow } = createMockWindowStorage();
    (globalThis as unknown as { window: typeof mockWindow }).window =
      mockWindow;

    try {
      const firstCriteria = makeCriteria({ maxPriceVnd: 25_000_000 });
      const secondCriteria = makeCriteria({
        categorySlug: 'smartphones',
        maxPriceVnd: 18_000_000,
      });
      saveShoppingIntent({
        id: 'intent-edit-1',
        query: 'Laptop 32GB under 25M',
        criteria: firstCriteria,
        paused: true,
        alertsEnabled: false,
        lastCheckedAt: '2026-12-17T12:00:00.000Z',
        lastSeenPricesByProductId: { 'mp-1': 22_000_000 },
      });
      saveShoppingIntent({
        id: 'intent-edit-2',
        query: 'Phone under 18M',
        criteria: secondCriteria,
      });

      const before = getSavedShoppingIntents();
      assert.equal(before.length, 2);
      const originalTarget = before.find((i) => i.id === 'intent-edit-1')!;
      assert.ok(originalTarget);

      // Query-only update preserves lastCheckedAt and lastSeenPricesByProductId
      const wordingOnly = updateSavedShoppingIntent({
        id: 'intent-edit-1',
        query: 'Laptop 32GB OLED under 25M VND',
        criteria: firstCriteria,
        updatedAt: '2026-12-18T11:00:00.000Z',
      });
      assert.equal(wordingOnly.persisted, true);
      assert.equal(wordingOnly.items.length, 2);
      assert.equal(wordingOnly.items[1]!.id, 'intent-edit-1');
      assert.equal(wordingOnly.items[1]!.createdAt, originalTarget.createdAt);
      assert.equal(wordingOnly.items[1]!.paused, true);
      assert.equal(wordingOnly.items[1]!.alertsEnabled, false);
      assert.equal(
        wordingOnly.items[1]!.lastCheckedAt,
        '2026-12-17T12:00:00.000Z'
      );
      assert.deepEqual(wordingOnly.items[1]!.lastSeenPricesByProductId, {
        'mp-1': 22_000_000,
      });

      // Criteria change resets lastCheckedAt and lastSeenPricesByProductId cleanly
      const criteriaChanged = updateSavedShoppingIntent({
        id: 'intent-edit-1',
        query: 'Laptop 32GB under 30M',
        criteria: makeCriteria({ maxPriceVnd: 30_000_000 }),
        updatedAt: '2026-12-18T11:05:00.000Z',
      });
      assert.equal(criteriaChanged.persisted, true);
      assert.equal(criteriaChanged.items.length, 2);
      assert.equal(criteriaChanged.updatedItem?.id, 'intent-edit-1');
      assert.equal(
        criteriaChanged.updatedItem?.createdAt,
        originalTarget.createdAt
      );
      assert.equal(
        criteriaChanged.updatedItem?.criteria.maxPriceVnd,
        30_000_000
      );
      assert.equal(criteriaChanged.updatedItem?.lastCheckedAt, null);
      assert.deepEqual(
        criteriaChanged.updatedItem?.lastSeenPricesByProductId,
        {}
      );

      // Invalid / missing IDs are rejected without modifying list
      const missingRes = updateSavedShoppingIntentInList(
        criteriaChanged.items,
        {
          id: 'intent-does-not-exist',
          query: 'Nope',
          criteria: firstCriteria,
        }
      );
      assert.equal(missingRes.updated, false);
      assert.equal(missingRes.item, null);
      assert.equal(missingRes.items.length, 2);

      const emptyCriteriaRes = updateSavedShoppingIntentInList(
        criteriaChanged.items,
        {
          id: 'intent-edit-1',
          query: 'No filters',
          criteria: {
            categorySlug: null,
            minPriceVnd: null,
            maxPriceVnd: null,
            minRamGb: null,
            minStorageGb: null,
            brands: [],
            trustedMerchantsOnly: false,
            genuineDealsOnly: false,
            minStars5: null,
            keywords: [],
          },
        }
      );
      assert.equal(emptyCriteriaRes.updated, false);
    } finally {
      (globalThis as unknown as { window: typeof originalWindow }).window =
        originalWindow;
    }
  });

  it('merges inline edit criteria and computes compact discount percentages safely', () => {
    const original = makeCriteria({
      maxPriceVnd: 25_000_000,
      minRamGb: 16,
      trustedMerchantsOnly: false,
      genuineDealsOnly: false,
    });
    const parsedFromQuery = makeCriteria({
      categorySlug: 'smartphones',
      maxPriceVnd: 18_000_000,
      minRamGb: 8,
      trustedMerchantsOnly: false,
      genuineDealsOnly: false,
    });
    const edited = {
      ...original,
      maxPriceVnd: 30_000_000,
      trustedMerchantsOnly: true,
    };

    // Query-only change uses freshly parsed criteria
    const queryOnly = mergeInlineEditCriteria({
      original,
      edited: original,
      parsedFromQuery,
      queryChanged: true,
      criteriaTouched: false,
    });
    assert.equal(queryOnly.categorySlug, 'smartphones');
    assert.equal(queryOnly.maxPriceVnd, 18_000_000);

    // Combined query + quick toggle edit keeps parsed category while preserving toggled fields
    const combined = mergeInlineEditCriteria({
      original,
      edited,
      parsedFromQuery,
      queryChanged: true,
      criteriaTouched: true,
    });
    assert.equal(combined.categorySlug, 'smartphones');
    assert.equal(combined.maxPriceVnd, 30_000_000);
    assert.equal(combined.trustedMerchantsOnly, true);
    assert.equal(combined.minRamGb, 8);

    // Chip removals for categorySlug, brands, keywords, and minStars5 are preserved even when query text also changes
    const originalWithChips = makeCriteria({
      categorySlug: 'laptops',
      brands: ['ASUS', 'Lenovo'],
      keywords: ['oled', 'gaming'],
      minStars5: 4.5,
      maxPriceVnd: 25_000_000,
    });
    const editedWithRemovals = {
      ...originalWithChips,
      categorySlug: null,
      brands: ['Lenovo'],
      keywords: ['gaming'],
      minStars5: null,
    };
    const reparsedFromEditedQuery = makeCriteria({
      categorySlug: 'laptops',
      brands: ['ASUS', 'Lenovo', 'Dell'],
      keywords: ['oled', 'gaming', '14inch'],
      minStars5: 4.5,
      maxPriceVnd: 22_000_000,
    });
    const mergedChipRemovals = mergeInlineEditCriteria({
      original: originalWithChips,
      edited: editedWithRemovals,
      parsedFromQuery: reparsedFromEditedQuery,
      queryChanged: true,
      criteriaTouched: true,
    });
    assert.equal(mergedChipRemovals.categorySlug, null);
    assert.equal(mergedChipRemovals.minStars5, null);
    assert.equal(mergedChipRemovals.maxPriceVnd, 22_000_000);
    assert.deepEqual(mergedChipRemovals.brands, ['Lenovo', 'Dell']);
    assert.deepEqual(mergedChipRemovals.keywords, ['gaming', '14inch']);

    // Compact discount percentage helper
    const withSavings = makeMatchItem({
      masterProductId: 'mp-pct-1',
      slug: 'pct-1',
      lowestVerifiedPriceVnd: 20_000_000,
      savingsVsMedianPct: 14.6,
    });
    assert.equal(computeCompactDiscountPct(withSavings), 15);

    const fromOfferOriginal = makeMatchItem({
      masterProductId: 'mp-pct-2',
      slug: 'pct-2',
      lowestVerifiedPriceVnd: 16_000_000,
      savingsVsMedianPct: null,
      bestOffer: {
        id: 'off-2',
        platform: 'tiki',
        merchantName: 'Tiki',
        priceVnd: 16_000_000,
        originalPriceVnd: 20_000_000,
        isOfficialMall: true,
        isTrustedMerchant: true,
        verifiedSafe: true,
        trustScore: 95,
        url: 'https://tiki.vn/p2',
      },
    });
    assert.equal(computeCompactDiscountPct(fromOfferOriginal), 20);

    const baitOffer = makeMatchItem({
      masterProductId: 'mp-pct-3',
      slug: 'pct-3',
      lowestVerifiedPriceVnd: 16_000_000,
      savingsVsMedianPct: null,
      bestOffer: {
        id: 'off-3',
        platform: 'shopee',
        merchantName: 'Shady',
        priceVnd: 16_000_000,
        originalPriceVnd: 32_000_000,
        isOfficialMall: false,
        isTrustedMerchant: false,
        verifiedSafe: false,
        baitPriceWarning: true,
        trustScore: 20,
        url: 'https://shopee.vn/p3',
      },
    });
    assert.equal(computeCompactDiscountPct(baitOffer), null);
  });

  it('renders Pause pill, Inline Editor, and Expandable Matched Deals drawer with strict 5-star ratings across vi, en, and cs', () => {
    const criteria = parseShoppingIntent(
      'Find laptop under 25M, at least 32GB RAM',
      'en'
    ).criteria;
    const savedIntents: SavedShoppingIntent[] = [
      makeSavedIntent({
        id: 'intent-p5-1',
        query: 'Laptop OLED 32GB under 25M',
        criteria,
        paused: false,
      }),
      makeSavedIntent({
        id: 'intent-p5-2',
        query: 'Sony ANC earbuds under 5M',
        criteria: makeCriteria({
          categorySlug: 'earbuds',
          maxPriceVnd: 5_000_000,
        }),
        paused: true,
      }),
    ];
    const drawerDeals: ShoppingIntentMatchItem[] = [
      makeMatchItem({
        masterProductId: 'mp-drawer-1',
        slug: 'asus-zenbook-drawer-1',
        lowestVerifiedPriceVnd: 21_990_000,
        savingsVsMedianPct: 12.2,
      }),
      makeMatchItem({
        masterProductId: 'mp-drawer-2',
        slug: 'lenovo-yoga-drawer-2',
        name: 'Lenovo Yoga Slim 7 32GB',
        displayName: 'Lenovo Yoga Slim 7 32GB',
        brand: 'Lenovo',
        lowestVerifiedPriceVnd: 23_490_000,
        savingsVsMedianPct: null,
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

      for (const key of PHASE5_LOCALE_KEYS) {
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
              initialCriteria: criteria,
              initialSummaryChips: buildShoppingIntentSummary(criteria, locale),
              initialWatchedSlugs: ['lenovo-yoga-drawer-2'],
              initialEditingSavedIntentId: 'intent-p5-1',
              initialExpandedSavedIntentIds: ['intent-p5-1'],
              initialSavedMatchesById: {
                'intent-p5-1': drawerDeals,
              },
              initialBatchSkippedPausedSummary: { checked: 1, paused: 1 },
            })
          )
        )
      );

      assert.ok(html.includes('data-testid="shopping-intent-paused-summary"'));
      assert.ok(html.includes('data-testid="shopping-intent-paused-badge"'));
      assert.ok(
        html.includes('data-testid="shopping-intent-batch-paused-notice"')
      );
      assert.ok(
        html.includes('data-testid="shopping-intent-toggle-pause-btn"')
      );
      assert.ok(html.includes('data-testid="shopping-intent-edit-saved-btn"'));
      assert.ok(html.includes('data-testid="shopping-intent-inline-editor"'));
      assert.ok(
        html.includes('data-testid="shopping-intent-edit-query-input"')
      );
      assert.ok(html.includes('data-testid="shopping-intent-edit-toggles"'));
      assert.ok(html.includes('data-testid="shopping-intent-edit-save-btn"'));
      assert.ok(html.includes('data-testid="shopping-intent-edit-cancel-btn"'));
      assert.ok(
        html.includes('data-testid="shopping-intent-expand-deals-btn"')
      );
      assert.ok(
        html.includes('data-testid="shopping-intent-saved-deals-drawer"')
      );
      assert.ok(
        html.includes('data-testid="shopping-intent-drawer-deal-item"')
      );
      assert.ok(
        html.includes('data-testid="shopping-intent-drawer-delta-badge"')
      );
      assert.ok(html.includes('-12%'));
      assert.ok(html.includes('data-testid="shopping-intent-drawer-pin-btn"'));
      assert.ok(html.includes('aria-expanded="true"'));
      assert.ok(html.includes('aria-pressed="true"'));

      const buyerIdx = html.indexOf('class="rate-stars');
      const expertIdx = html.indexOf('class="rate-expert-stars');
      assert.ok(buyerIdx > 0 && expertIdx > buyerIdx);
      assert.doesNotMatch(html, /\b\d+(?:[.,]\d+)?\s*\/\s*10(?![\d/])/);
      assert.doesNotMatch(html, /[\u2013\u2014]/);

      // When all saved intents are paused, Check all button is disabled
      const allPausedHtml = renderToStaticMarkup(
        React.createElement(
          AppRouterContext.Provider,
          { value: mockRouter },
          React.createElement(
            IntlProvider,
            { locale, timeZone: 'Asia/Ho_Chi_Minh', messages: wsMessages },
            React.createElement(ShoppingIntentPanel, {
              locale,
              initialSavedIntents: [savedIntents[1]!],
              initialWatchedSlugs: [],
            })
          )
        )
      );
      assert.match(
        allPausedHtml,
        /<button[^>]*disabled=""[^>]*data-testid="shopping-intent-check-all-btn"|<button[^>]*data-testid="shopping-intent-check-all-btn"[^>]*disabled=""/
      );
    }

    // Source hygiene audit across touched files
    for (const [label, filePath] of [
      ['ShoppingIntentPanel.tsx', panelPath],
      ['shopping-intent-store.ts', storePath],
      ['shopping-intent-types.ts', typesPath],
    ] as const) {
      const src = readFileSync(filePath, 'utf8');
      assert.doesNotMatch(
        src,
        /[\u2013\u2014]|&[mn]dash;/i,
        `${label} must contain zero em/en-dashes`
      );
      assert.doesNotMatch(
        src,
        /(?<![\w/.,-])\d+(?:[.,]\d+)?\s*\/\s*10(?:\.0)?(?![\w/])|\bout of 10\b|thang 10/i,
        `${label} must keep strict 5-star ratings only`
      );
      assert.doesNotMatch(
        src,
        /\bMath\.random\s*\(/,
        `${label} must not use Math.random()`
      );
    }
  });

  it('drops stale in-flight batch and single-refresh responses when a saved intent is edited concurrently', async () => {
    const originalWindow = globalThis.window;
    const { mockWindow } = createMockWindowStorage();
    (globalThis as unknown as { window: typeof mockWindow }).window =
      mockWindow;

    try {
      const oldCriteria = makeCriteria({ maxPriceVnd: 25_000_000 });
      const editedCriteria = makeCriteria({ maxPriceVnd: 32_000_000 });
      const untouchedCriteria = makeCriteria({
        categorySlug: 'smartphones',
        maxPriceVnd: 18_000_000,
      });

      saveShoppingIntent({
        id: 'intent-race-1',
        query: 'Laptop 32GB under 25M',
        criteria: oldCriteria,
        lastCheckedAt: '2026-12-17T08:00:00.000Z',
        lastSeenPricesByProductId: { 'mp-old': 24_000_000 },
      });
      saveShoppingIntent({
        id: 'intent-race-2',
        query: 'Phone under 18M',
        criteria: untouchedCriteria,
        lastCheckedAt: '2026-12-17T08:00:00.000Z',
        lastSeenPricesByProductId: { 'mp-phone': 17_000_000 },
      });

      // 1. Direct recordShoppingIntentCheckSnapshots skips mismatched expectedCriteriaSignature
      const initialSaved = getSavedShoppingIntents();
      const raceOneBefore = initialSaved.find((i) => i.id === 'intent-race-1')!;
      const raceTwoBefore = initialSaved.find((i) => i.id === 'intent-race-2')!;
      assert.ok(raceOneBefore && raceTwoBefore);

      const oldSig = buildCriteriaSignature(oldCriteria);
      const untouchedSig = buildCriteriaSignature(untouchedCriteria);

      // Simulate user editing intent-race-1 in-flight during a multi-batch check
      const mockRaceFetch: typeof fetch = (async (_url, init) => {
        const parsedBody = JSON.parse(String(init?.body ?? '{}')) as {
          intents: Array<{ id: string; criteria: ShoppingIntentCriteria }>;
        };
        // Mutate localStorage while the batch request is in-flight
        updateSavedShoppingIntent({
          id: 'intent-race-1',
          query: 'Laptop 32GB under 32M',
          criteria: editedCriteria,
          updatedAt: '2026-12-18T10:02:00.000Z',
        });
        return new Response(
          JSON.stringify({
            ok: true,
            data: {
              locale: 'en',
              count: parsedBody.intents.length,
              checkedAt: '2026-12-18T10:03:00.000Z',
              freshness: '2026-12-18T10:03:00.000Z',
              results: parsedBody.intents.map((reqItem) => ({
                id: reqItem.id,
                criteria: reqItem.criteria,
                summaryChips: [],
                totalCandidatesScanned: 8,
                count: 1,
                matches: [
                  makeMatchItem({
                    masterProductId: `mp-stale-${reqItem.id}`,
                    slug: `slug-stale-${reqItem.id}`,
                    lowestVerifiedPriceVnd: 21_500_000,
                  }),
                ],
                dealSignature: `sig-stale-${reqItem.id}`,
                freshness: '2026-12-18T10:03:00.000Z',
              })),
            },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        );
      }) as typeof fetch;

      const chunkResultsObserved: Array<Record<string, unknown>> = [];
      const multiOutcome = await executeShoppingIntentMultiBatchCheck({
        intents: initialSaved,
        getCurrentSavedIntents: () => getSavedShoppingIntents(),
        locale: 'en',
        signal: new AbortController().signal,
        fetchImpl: mockRaceFetch,
        onChunkSuccess: (progress) => {
          chunkResultsObserved.push(progress.resultsById);
        },
      });
      assert.equal(multiOutcome.ok, true);
      if (multiOutcome.ok) {
        // Stale edited intent must NOT receive stale diffs, stale results, or stale baseline
        assert.equal(
          Object.hasOwn(multiOutcome.diffsById, 'intent-race-1'),
          false
        );
        assert.equal(
          Object.hasOwn(multiOutcome.resultsById, 'intent-race-1'),
          false
        );
        assert.equal(
          Object.hasOwn(chunkResultsObserved[0] ?? {}, 'intent-race-1'),
          false
        );
        // Untouched intent still receives its fresh check snapshot
        assert.equal(
          Object.hasOwn(multiOutcome.diffsById, 'intent-race-2'),
          true
        );
        assert.equal(
          Object.hasOwn(multiOutcome.resultsById, 'intent-race-2'),
          true
        );

        const persistedAfter = getSavedShoppingIntents();
        const editedAfter = persistedAfter.find(
          (i) => i.id === 'intent-race-1'
        )!;
        const untouchedAfter = persistedAfter.find(
          (i) => i.id === 'intent-race-2'
        )!;
        assert.equal(editedAfter.criteria.maxPriceVnd, 32_000_000);
        assert.equal(editedAfter.lastCheckedAt, null);
        assert.deepEqual(editedAfter.lastSeenPricesByProductId, {});
        assert.equal(untouchedAfter.lastCheckedAt, '2026-12-18T10:03:00.000Z');
        assert.deepEqual(untouchedAfter.lastSeenPricesByProductId, {
          'mp-phone': 17_000_000,
          'mp-stale-intent-race-2': 21_500_000,
        });
      }

      // 2. Direct snapshot write rejects stale expectedCriteriaSignature
      const staleWrite = recordShoppingIntentCheckSnapshots([
        {
          id: 'intent-race-1',
          checkedAt: '2026-12-18T10:04:00.000Z',
          matches: [
            makeMatchItem({
              masterProductId: 'mp-should-not-write',
              slug: 'should-not-write',
              lowestVerifiedPriceVnd: 22_000_000,
            }),
          ],
          expectedCriteriaSignature: oldSig,
        },
        {
          id: 'intent-race-2',
          checkedAt: '2026-12-18T10:04:00.000Z',
          matches: [
            makeMatchItem({
              masterProductId: 'mp-fresh-phone',
              slug: 'fresh-phone',
              lowestVerifiedPriceVnd: 16_500_000,
            }),
          ],
          expectedCriteriaSignature: untouchedSig,
        },
      ]);
      assert.equal(staleWrite.persisted, true);
      const afterDirect = staleWrite.items.find(
        (i) => i.id === 'intent-race-1'
      )!;
      assert.equal(afterDirect.lastCheckedAt, null);
      assert.deepEqual(afterDirect.lastSeenPricesByProductId, {});

      // 3. reconcileSavedIntentSingleRefresh detects stale criteria and skips overwrite
      const singleReconciled = reconcileSavedIntentSingleRefresh({
        savedIntent: raceOneBefore,
        currentSavedIntents: getSavedShoppingIntents(),
        payload: {
          locale: 'en',
          criteria: oldCriteria,
          summaryChips: [],
          totalCandidatesScanned: 4,
          count: 1,
          matches: [
            makeMatchItem({
              masterProductId: 'mp-stale-single',
              slug: 'stale-single',
              lowestVerifiedPriceVnd: 23_000_000,
            }),
          ],
          freshness: '2026-12-18T10:05:00.000Z',
        },
        checkedAt: '2026-12-18T10:05:00.000Z',
      });
      assert.equal(singleReconciled.surviving, false);
      assert.equal(singleReconciled.staleCriteria, true);
      assert.equal(singleReconciled.diff, null);
      const afterSingle = getSavedShoppingIntents().find(
        (i) => i.id === 'intent-race-1'
      )!;
      assert.equal(afterSingle.lastCheckedAt, null);
      assert.deepEqual(afterSingle.lastSeenPricesByProductId, {});
    } finally {
      (globalThis as unknown as { window: typeof originalWindow }).window =
        originalWindow;
    }
  });

  it('immediately syncs active panel criteria and clears stale matchResult when editing the active saved intent', () => {
    const originalWindow = globalThis.window;
    const { mockWindow } = createMockWindowStorage();
    (globalThis as unknown as { window: typeof mockWindow }).window =
      mockWindow;

    try {
      const oldCriteria = makeCriteria({
        categorySlug: 'laptops',
        maxPriceVnd: 25_000_000,
        brands: ['ASUS'],
      });
      const editedCriteria = makeCriteria({
        categorySlug: 'laptops',
        maxPriceVnd: 32_000_000,
        brands: ['Lenovo'],
      });
      const oldChips = buildShoppingIntentSummary(oldCriteria, 'en');
      const oldMatchResult = {
        locale: 'en' as const,
        criteria: oldCriteria,
        summaryChips: oldChips,
        totalCandidatesScanned: 12,
        count: 1,
        matches: [
          makeMatchItem({
            masterProductId: 'mp-old-active',
            slug: 'asus-old-active',
            lowestVerifiedPriceVnd: 23_500_000,
          }),
        ],
        freshness: '2026-12-18T09:00:00.000Z',
      };

      saveShoppingIntent({
        id: 'intent-active-edit',
        query: 'ASUS laptop under 25M',
        criteria: oldCriteria,
      });

      const updatedWrite = updateSavedShoppingIntent({
        id: 'intent-active-edit',
        query: 'Lenovo laptop under 32M',
        criteria: editedCriteria,
      });
      assert.equal(updatedWrite.persisted, true);
      assert.ok(updatedWrite.updatedItem);
      const updatedItem = updatedWrite.updatedItem!;

      // Before refresh resolves (or if drawer refresh fails), active panel must sync immediately
      const synced = reconcileActivePanelStateOnInlineEdit({
        activeSavedIntentId: 'intent-active-edit',
        updatedItem,
        locale: 'en',
        current: {
          query: 'ASUS laptop under 25M',
          matchedQuery: 'ASUS laptop under 25M',
          criteriaModifiedFromQuery: true,
          activeCriteria: oldCriteria,
          summaryChips: oldChips,
          matchResult: oldMatchResult,
          errorKind: 'generic',
        },
      });
      assert.equal(synced.matchedActiveIntent, true);
      assert.equal(synced.query, 'Lenovo laptop under 32M');
      assert.equal(synced.matchedQuery, 'Lenovo laptop under 32M');
      assert.equal(synced.criteriaModifiedFromQuery, false);
      assert.deepEqual(synced.activeCriteria, editedCriteria);
      assert.deepEqual(
        synced.summaryChips,
        buildShoppingIntentSummary(editedCriteria, 'en')
      );
      assert.equal(synced.matchResult, null);
      assert.equal(synced.errorKind, 'none');

      // Save button MUST remain disabled while refresh is pending or failed (prevents mismatched duplicate)
      assert.equal(
        computeCanSaveActiveIntent({
          activeCriteria: synced.activeCriteria,
          isMatching: false,
          hasUnparsedQueryDraft: false,
          errorKind: synced.errorKind,
          matchResult: synced.matchResult,
        }),
        false
      );

      // Even after refresh succeeds with the updated criteria, re-saving deduplicates cleanly
      const saveAfterRefresh = saveShoppingIntent({
        query: synced.query,
        criteria: synced.activeCriteria!,
      });
      assert.equal(saveAfterRefresh.persisted, true);
      assert.equal(saveAfterRefresh.items.length, 1);
      assert.equal(saveAfterRefresh.items[0]!.id, 'intent-active-edit');

      // Editing a non-active saved intent leaves active panel untouched
      const untouched = reconcileActivePanelStateOnInlineEdit({
        activeSavedIntentId: 'intent-some-other-id',
        updatedItem,
        locale: 'en',
        current: {
          query: 'ASUS laptop under 25M',
          matchedQuery: 'ASUS laptop under 25M',
          criteriaModifiedFromQuery: false,
          activeCriteria: oldCriteria,
          summaryChips: oldChips,
          matchResult: oldMatchResult,
          errorKind: 'none',
        },
      });
      assert.equal(untouched.matchedActiveIntent, false);
      assert.deepEqual(untouched.activeCriteria, oldCriteria);
      assert.equal(untouched.matchResult, oldMatchResult);
    } finally {
      (globalThis as unknown as { window: typeof originalWindow }).window =
        originalWindow;
    }
  });
});
