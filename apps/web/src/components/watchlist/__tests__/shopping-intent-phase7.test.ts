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
import { buildShoppingIntentSummary } from '@/lib/shopping-intent-summary';
import type {
  SavedShoppingIntent,
  ShoppingIntentCriteria,
  ShoppingIntentDiffSummary,
  ShoppingIntentMatchItem,
  ShoppingIntentMatchPayload,
} from '@/lib/shopping-intent-types';
import enMessages from '../../../../locales/en.json';
import viMessages from '../../../../locales/vi.json';
import { pickClientMessages } from '../../../lib/client-messages';
import ShoppingIntentPanel, {
  executeShoppingIntentBatchCheck,
  reconcileSavedIntentSingleRefresh,
} from '../ShoppingIntentPanel';
import {
  MAX_AUTO_REFRESHES_PER_SESSION,
  SHOPPING_INTENT_STALE_REFRESH_MS,
  buildDiffSummaryFromDeltas,
  computeShoppingIntentDeltas,
  countActionableIntentDeltas,
  createShoppingIntentVisibilityRefreshController,
  extractShoppingIntentSnapshot,
  getDealDeltaFromDiff,
  hasShoppingIntentBaseline,
  selectIntentsForStaleRefresh,
  shouldAutoRefreshIntent,
} from '../shopping-intent-deltas';
import {
  SHOPPING_INTENT_STORAGE_KEY,
  buildShoppingIntentPricesSnapshot,
  getSavedShoppingIntents,
  saveShoppingIntent,
  selectAllIntentsForManualCheck,
} from '../shopping-intent-store';

const here = dirname(fileURLToPath(import.meta.url));
const panelPath = join(here, '..', 'ShoppingIntentPanel.tsx');
const deltasPath = join(here, '..', 'shopping-intent-deltas.ts');
const storePath = join(here, '..', 'shopping-intent-store.ts');

const mockRouter: AppRouterInstance = {
  back: () => {},
  forward: () => {},
  refresh: () => {},
  push: () => {},
  replace: () => {},
  prefetch: () => {},
  bfcacheId: 'test-shopping-intent-phase7',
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

const PHASE7_LOCALE_KEYS = [
  'intentHeaderNewDealsBadge',
  'intentDrawerNewBadge',
  'intentDrawerPriceDropBadge',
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

describe('Shopping Intent Phase 7 - New-deal delta badges and 30m refresh (DOS/Rate#4307)', () => {
  it('computes deterministic deltas without falsely flagging initial saves as new', () => {
    const dealA = makeMatchItem({
      masterProductId: 'mp-a',
      slug: 'zenbook-a',
      lowestVerifiedPriceVnd: 22_000_000,
    });
    const dealB = makeMatchItem({
      masterProductId: 'mp-b',
      slug: 'zenbook-b',
      lowestVerifiedPriceVnd: 19_500_000,
    });

    // 1. No previous snapshot (legacy record or first unseeded check) -> 0 false isNew flags
    const unseeded = computeShoppingIntentDeltas({
      previousSnapshot: null,
      matches: [dealA, dealB],
      checkedAt: '2026-12-18T10:00:00.000Z',
    });
    assert.equal(unseeded.hasBaseline, false);
    assert.equal(unseeded.newCount, 0);
    assert.equal(unseeded.priceDropCount, 0);
    assert.equal(unseeded.totalActionableCount, 0);
    assert.equal(unseeded.deltasByKey['mp-a']?.isNew, false);
    assert.equal(unseeded.deltasByKey['mp-b']?.isNew, false);
    assert.deepEqual(unseeded.nextSnapshot.lastMatchedKeys, ['mp-a', 'mp-b']);
    assert.deepEqual(unseeded.nextSnapshot.lastBestPrices, {
      'mp-a': 22_000_000,
      'mp-b': 19_500_000,
    });
    assert.equal(
      unseeded.nextSnapshot.lastCheckedAt,
      '2026-12-18T10:00:00.000Z'
    );

    // 2. Subsequent scan with identical items/prices -> 0 deltas
    const unchanged = computeShoppingIntentDeltas({
      previousSnapshot: unseeded.nextSnapshot,
      matches: [dealA, dealB],
      checkedAt: '2026-12-18T10:35:00.000Z',
    });
    assert.equal(unchanged.hasBaseline, true);
    assert.equal(unchanged.newCount, 0);
    assert.equal(unchanged.priceDropCount, 0);
    assert.equal(unchanged.totalActionableCount, 0);

    // 3. Subsequent scan with deeper price drop on mp-a, price rebound on mp-b, and brand-new mp-c
    const dealADropped = makeMatchItem({
      masterProductId: 'mp-a',
      slug: 'zenbook-a',
      lowestVerifiedPriceVnd: 20_500_000,
    });
    const dealBRisen = makeMatchItem({
      masterProductId: 'mp-b',
      slug: 'zenbook-b',
      lowestVerifiedPriceVnd: 20_000_000,
    });
    const dealCNew = makeMatchItem({
      masterProductId: 'mp-c',
      slug: 'yoga-slim-c',
      lowestVerifiedPriceVnd: 21_990_000,
    });
    const dealUnsafe = makeMatchItem({
      masterProductId: '__proto__',
      slug: '__proto__',
      lowestVerifiedPriceVnd: 10_000_000,
    });
    const dealUnpriced = makeMatchItem({
      masterProductId: 'mp-unpriced',
      slug: 'unpriced-laptop',
      lowestVerifiedPriceVnd: 0,
    });

    const next = computeShoppingIntentDeltas({
      previousSnapshot: unchanged.nextSnapshot,
      matches: [dealADropped, dealBRisen, dealCNew, dealUnsafe, dealUnpriced],
      checkedAt: '2026-12-18T11:10:00.000Z',
    });
    assert.equal(next.hasBaseline, true);
    assert.equal(next.newCount, 1);
    assert.equal(next.priceDropCount, 1);
    assert.equal(next.totalActionableCount, 2);
    assert.deepEqual(next.newKeys, ['mp-c']);
    assert.deepEqual(next.priceDropsByKey, { 'mp-a': 1_500_000 });
    assert.equal(next.deltasByKey['mp-a']?.isNew, false);
    assert.equal(next.deltasByKey['mp-a']?.priceDropVnd, 1_500_000);
    assert.equal(next.deltasByKey['mp-b']?.isNew, false);
    assert.equal(next.deltasByKey['mp-b']?.priceDropVnd, 0);
    assert.equal(next.deltasByKey['mp-c']?.isNew, true);
    assert.equal(next.deltasByKey['mp-c']?.priceDropVnd, 0);
    assert.equal(next.deltasByKey['mp-unpriced']?.isNew, false);
    assert.equal(Object.hasOwn(next.deltasByKey, '__proto__'), false);

    // 4. Saved with 0 matches initially (valid lastCheckedAt, empty prices) -> newly appearing deal IS new
    const zeroBaseline = {
      lastMatchedKeys: [],
      lastBestPrices: {},
      lastCheckedAt: '2026-12-18T09:00:00.000Z',
    };
    assert.equal(hasShoppingIntentBaseline(zeroBaseline), true);
    const fromZero = computeShoppingIntentDeltas({
      previousSnapshot: zeroBaseline,
      matches: [dealCNew],
      checkedAt: '2026-12-18T09:40:00.000Z',
    });
    assert.equal(fromZero.hasBaseline, true);
    assert.equal(fromZero.newCount, 1);
    assert.equal(fromZero.deltasByKey['mp-c']?.isNew, true);

    // 5. Diff summary bridge helpers
    const diffSummary = buildDiffSummaryFromDeltas(next);
    assert.equal(countActionableIntentDeltas(diffSummary), 2);
    assert.deepEqual(getDealDeltaFromDiff(diffSummary, dealCNew), {
      isNew: true,
      priceDropVnd: 0,
    });
    assert.deepEqual(getDealDeltaFromDiff(diffSummary, dealADropped), {
      isNew: false,
      priceDropVnd: 1_500_000,
    });
    assert.deepEqual(getDealDeltaFromDiff(diffSummary, dealBRisen), {
      isNew: false,
      priceDropVnd: 0,
    });
  });

  it('enforces 30-minute staleness, paused exclusion, visibility guard, and in-flight deduplication', () => {
    const fixedNowMs = Date.parse('2026-12-18T12:00:00.000Z');
    assert.equal(SHOPPING_INTENT_STALE_REFRESH_MS, 30 * 60 * 1000);

    const exact30m = makeSavedIntent({
      id: 'intent-exact-30m',
      query: 'Exact 30m intent',
      lastCheckedAt: new Date(
        fixedNowMs - SHOPPING_INTENT_STALE_REFRESH_MS
      ).toISOString(),
    });
    const stale31m = makeSavedIntent({
      id: 'intent-stale-31m',
      query: 'Stale 31m intent',
      lastCheckedAt: new Date(
        fixedNowMs - SHOPPING_INTENT_STALE_REFRESH_MS - 60_000
      ).toISOString(),
    });
    const staleNeverChecked = makeSavedIntent({
      id: 'intent-never-checked',
      query: 'Never checked intent',
      lastCheckedAt: null,
      lastSeenPricesByProductId: {},
    });
    const pausedVeryOld = makeSavedIntent({
      id: 'intent-paused-old',
      query: 'Paused 24h old intent',
      paused: true,
      lastCheckedAt: new Date(fixedNowMs - 24 * 60 * 60 * 1000).toISOString(),
    });
    const alertsOffOld = makeSavedIntent({
      id: 'intent-alerts-off',
      query: 'Alerts off old intent',
      alertsEnabled: false,
      lastCheckedAt: new Date(fixedNowMs - 2 * 60 * 60 * 1000).toISOString(),
    });

    assert.equal(
      shouldAutoRefreshIntent(exact30m, { nowMs: fixedNowMs }),
      false
    );
    assert.equal(
      shouldAutoRefreshIntent(exact30m, { nowMs: fixedNowMs + 1 }),
      true
    );
    assert.equal(
      shouldAutoRefreshIntent(stale31m, { nowMs: fixedNowMs }),
      true
    );
    assert.equal(
      shouldAutoRefreshIntent(stale31m, {
        nowMs: fixedNowMs,
        isVisible: false,
      }),
      false
    );
    assert.equal(
      shouldAutoRefreshIntent(stale31m, {
        nowMs: fixedNowMs,
        isInFlight: true,
      }),
      false
    );
    assert.equal(
      shouldAutoRefreshIntent(pausedVeryOld, { nowMs: fixedNowMs }),
      false
    );
    assert.equal(
      shouldAutoRefreshIntent(alertsOffOld, { nowMs: fixedNowMs }),
      false
    );

    const selected = selectIntentsForStaleRefresh(
      [exact30m, pausedVeryOld, stale31m, alertsOffOld, staleNeverChecked],
      { nowMs: fixedNowMs, isVisible: true, isInFlight: false }
    );
    assert.deepEqual(
      selected.map((item) => item.id),
      ['intent-never-checked', 'intent-stale-31m']
    );

    // Visibility-aware coordinator: hidden mount -> visible trigger -> focus dedupe -> 30m revisit
    let currentNowMs = fixedNowMs;
    let isVisible = false;
    let externalInFlight = false;
    let intentsState: SavedShoppingIntent[] = [stale31m, pausedVeryOld];
    let startCalls = 0;
    const settledCallbacks: Array<() => void> = [];
    const startedControllers: AbortController[] = [];

    const coordinator = createShoppingIntentVisibilityRefreshController({
      getSourceIntents: () => intentsState,
      getIsInFlight: () => externalInFlight,
      getIsVisible: () => isVisible,
      getNowMs: () => currentNowMs,
      staleAfterMs: SHOPPING_INTENT_STALE_REFRESH_MS,
      attemptCooldownMs: 60_000,
      startCheck: (batch, onSettled) => {
        startCalls += 1;
        assert.deepEqual(
          batch.map((b) => b.id),
          ['intent-stale-31m']
        );
        const ctrl = new AbortController();
        startedControllers.push(ctrl);
        settledCallbacks.push(onSettled);
        return ctrl;
      },
    });

    // 1. Hidden on mount -> no request
    assert.equal(coordinator.maybeTrigger('mount'), false);
    assert.equal(startCalls, 0);

    // 2. External manual check in-flight while becoming visible -> no duplicate request
    isVisible = true;
    externalInFlight = true;
    assert.equal(coordinator.maybeTrigger('visibility'), false);
    assert.equal(startCalls, 0);

    // 3. Visibility becomes visible + focus fires immediately in the same tick -> exactly 1 request!
    externalInFlight = false;
    assert.equal(coordinator.maybeTrigger('visibility'), true);
    assert.equal(coordinator.maybeTrigger('focus'), false);
    assert.equal(startCalls, 1);

    // 4. First check finishes and updates lastCheckedAt to currentNowMs
    intentsState = [
      { ...stale31m, lastCheckedAt: new Date(currentNowMs).toISOString() },
      pausedVeryOld,
    ];
    settledCallbacks.shift()!();

    // 5. Returning 10 minutes later -> still fresh (<= 30m), 0 requests
    currentNowMs += 10 * 60 * 1000;
    assert.equal(coordinator.maybeTrigger('focus'), false);
    assert.equal(startCalls, 1);

    // 6. Returning 31 minutes after last check -> refreshes active intent once, skips paused intent!
    currentNowMs += 21 * 60 * 1000;
    assert.equal(coordinator.maybeTrigger('visibility'), true);
    assert.equal(startCalls, 2);

    // 7. Dispose aborts unsettled request cleanly
    coordinator.dispose();
    assert.equal(startedControllers[1]?.signal.aborted, true);
    assert.equal(coordinator.maybeTrigger('focus'), false);
  });

  it('caps automatic staleness refreshes per session while keeping manual re-check unrestricted', async () => {
    assert.equal(MAX_AUTO_REFRESHES_PER_SESSION, 6);

    const fixedNowMs = Date.parse('2026-12-18T12:00:00.000Z');
    let currentNowMs = fixedNowMs;
    const staleIntent = makeSavedIntent({
      id: 'intent-session-cap',
      query: 'Long-lived tab laptop goal',
      lastCheckedAt: new Date(
        fixedNowMs - SHOPPING_INTENT_STALE_REFRESH_MS - 60_000
      ).toISOString(),
    });
    let intentsState: SavedShoppingIntent[] = [staleIntent];
    const sessionRefreshCountRef = { current: 0 };
    let autoCalls = 0;
    let manualCalls = 0;
    let shouldReturnNull = false;
    let shouldThrow = false;

    const makeCoordinator = () =>
      createShoppingIntentVisibilityRefreshController({
        getSourceIntents: () => intentsState,
        getIsInFlight: () => false,
        getIsVisible: () => true,
        getNowMs: () => currentNowMs,
        staleAfterMs: SHOPPING_INTENT_STALE_REFRESH_MS,
        attemptCooldownMs: 60_000,
        maxAutoRefreshesPerSession: MAX_AUTO_REFRESHES_PER_SESSION,
        sessionRefreshCountRef,
        startCheck: (_batch, onSettled) => {
          if (shouldThrow) {
            throw new Error('transient start error');
          }
          if (shouldReturnNull) {
            return null;
          }
          autoCalls += 1;
          const ctrl = new AbortController();
          // Simulate settling after updating lastCheckedAt
          intentsState = [
            {
              ...staleIntent,
              lastCheckedAt: new Date(currentNowMs).toISOString(),
            },
          ];
          onSettled();
          return ctrl;
        },
      });

    // 1. StrictMode double-mount dispose while in-flight rolls back the counter
    //    so it does not waste a session slot.
    let strictModeSettled: (() => void) | null = null;
    const strictCoordinator = createShoppingIntentVisibilityRefreshController({
      getSourceIntents: () => intentsState,
      getIsInFlight: () => false,
      getIsVisible: () => true,
      getNowMs: () => currentNowMs,
      staleAfterMs: SHOPPING_INTENT_STALE_REFRESH_MS,
      attemptCooldownMs: 60_000,
      maxAutoRefreshesPerSession: MAX_AUTO_REFRESHES_PER_SESSION,
      sessionRefreshCountRef,
      startCheck: (_batch, onSettled) => {
        strictModeSettled = onSettled;
        return new AbortController();
      },
    });
    assert.equal(strictCoordinator.maybeTrigger('mount'), true);
    assert.equal(strictCoordinator.getAutoRefreshCount(), 1);
    strictCoordinator.dispose();
    assert.equal(strictCoordinator.getAutoRefreshCount(), 0);
    assert.equal(sessionRefreshCountRef.current, 0);
    assert.ok(strictModeSettled !== null);

    // 2. Null return or thrown error from startCheck does not burn a session slot.
    const coordinator = makeCoordinator();
    shouldReturnNull = true;
    assert.equal(coordinator.maybeTrigger('mount'), false);
    assert.equal(coordinator.getAutoRefreshCount(), 0);
    shouldReturnNull = false;

    currentNowMs += 60_000;
    shouldThrow = true;
    assert.equal(coordinator.maybeTrigger('visibility'), false);
    assert.equal(coordinator.getAutoRefreshCount(), 0);
    shouldThrow = false;

    // Advance past attemptCooldownMs before starting the counted auto-refresh cycles.
    currentNowMs += 60_000;

    // 3. Exhaust all MAX_AUTO_REFRESHES_PER_SESSION (6) automatic triggers across
    //    mount, visibility, and focus events separated by >30 minutes.
    const reasons: ReadonlyArray<'mount' | 'visibility' | 'focus'> = [
      'mount',
      'visibility',
      'focus',
      'visibility',
      'focus',
      'visibility',
    ];
    for (let i = 0; i < MAX_AUTO_REFRESHES_PER_SESSION; i += 1) {
      if (i > 0) {
        currentNowMs += SHOPPING_INTENT_STALE_REFRESH_MS + 60_000;
      }
      assert.equal(coordinator.maybeTrigger(reasons[i]), true);
      assert.equal(coordinator.getAutoRefreshCount(), i + 1);
    }
    assert.equal(autoCalls, MAX_AUTO_REFRESHES_PER_SESSION);

    // 4. Subsequent automatic triggers (7th, 8th) are blocked even after staleness elapses.
    currentNowMs += SHOPPING_INTENT_STALE_REFRESH_MS + 60_000;
    assert.equal(coordinator.maybeTrigger('visibility'), false);
    assert.equal(coordinator.maybeTrigger('focus'), false);
    assert.equal(autoCalls, MAX_AUTO_REFRESHES_PER_SESSION);

    // 5. Recreating the controller (e.g. effect re-run on locale switch) with the
    //    shared sessionRefreshCountRef still honors the session cap.
    coordinator.dispose();
    const recreated = makeCoordinator();
    currentNowMs += SHOPPING_INTENT_STALE_REFRESH_MS + 60_000;
    assert.equal(recreated.maybeTrigger('mount'), false);
    assert.equal(recreated.maybeTrigger('visibility'), false);
    assert.equal(
      recreated.getAutoRefreshCount(),
      MAX_AUTO_REFRESHES_PER_SESSION
    );
    assert.equal(autoCalls, MAX_AUTO_REFRESHES_PER_SESSION);
    recreated.dispose();

    // 6. Explicit manual "Re-check" / "Kiem tra lai" ALWAYS bypasses the auto-refresh cap.
    const manualTargets = selectAllIntentsForManualCheck(intentsState);
    assert.deepEqual(
      manualTargets.map((item) => item.id),
      ['intent-session-cap']
    );
    const manualResult = await executeShoppingIntentBatchCheck({
      intents: manualTargets,
      locale: 'en',
      signal: new AbortController().signal,
      fetchImpl: (async () => {
        manualCalls += 1;
        return new Response(
          JSON.stringify({
            ok: true,
            data: {
              locale: 'en',
              count: 1,
              checkedAt: new Date(currentNowMs).toISOString(),
              freshness: new Date(currentNowMs).toISOString(),
              results: [
                {
                  id: staleIntent.id,
                  criteria: staleIntent.criteria,
                  summaryChips: buildShoppingIntentSummary(
                    staleIntent.criteria,
                    'en'
                  ),
                  totalCandidatesScanned: 5,
                  count: 0,
                  matches: [],
                  dealSignature: 'manual-after-cap',
                  freshness: new Date(currentNowMs).toISOString(),
                },
              ],
            },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }) as typeof fetch,
    });
    assert.equal(manualResult.ok, true);
    assert.equal(manualCalls, 1);
    assert.equal(
      sessionRefreshCountRef.current,
      MAX_AUTO_REFRESHES_PER_SESSION
    );

    // 7. Wiring check in ShoppingIntentPanel.tsx: auto controller binds the session cap
    //    and ref counter, while handleCheckAllSaved calls startBatchCheck with manual: true.
    const panelSrc = readFileSync(panelPath, 'utf8');
    assert.match(
      panelSrc,
      /maxAutoRefreshesPerSession:\s*MAX_AUTO_REFRESHES_PER_SESSION/
    );
    assert.match(panelSrc, /sessionRefreshCountRef:\s*autoRefreshCountRef/);
    assert.match(
      panelSrc,
      /const handleCheckAllSaved = \(\) => \{[\s\S]{0,400}startBatchCheck\(activeIntents,\s*\{\s*manual:\s*true,\s*pausedCount\s*\}\)/
    );
  });

  it('migrates legacy localStorage records safely and tracks snapshots across reloads and re-checks', async () => {
    const originalWindow = globalThis.window;
    const { backing, mockWindow } = createMockWindowStorage();

    try {
      (globalThis as unknown as { window: typeof mockWindow }).window =
        mockWindow;

      const criteria = makeCriteria();
      // 1. Seed a legacy localStorage record without snapshot fields + a record with lastBestPrices fallback
      backing.set(
        SHOPPING_INTENT_STORAGE_KEY,
        JSON.stringify([
          {
            id: 'intent-legacy-no-snap',
            query: 'Legacy laptop goal',
            criteria,
            createdAt: '2026-12-01T08:00:00.000Z',
            updatedAt: '2026-12-01T08:00:00.000Z',
          },
          {
            id: 'intent-alt-snap',
            query: 'Alt snapshot goal',
            criteria: makeCriteria({ maxPriceVnd: 28_000_000 }),
            createdAt: '2026-12-05T08:00:00.000Z',
            updatedAt: '2026-12-05T08:00:00.000Z',
            lastCheckedAt: '2026-12-18T08:00:00.000Z',
            lastBestPrices: { 'mp-alt-1': 24_000_000, __proto__: 999 },
          },
        ])
      );

      const loaded = getSavedShoppingIntents();
      assert.equal(loaded.length, 2);
      const legacy = loaded.find((i) => i.id === 'intent-legacy-no-snap')!;
      const altSnap = loaded.find((i) => i.id === 'intent-alt-snap')!;

      assert.equal(
        hasShoppingIntentBaseline(extractShoppingIntentSnapshot(legacy)),
        false
      );
      assert.equal(
        hasShoppingIntentBaseline(extractShoppingIntentSnapshot(altSnap)),
        true
      );
      assert.deepEqual(altSnap.lastSeenPricesByProductId, {
        'mp-alt-1': 24_000_000,
      });

      const initialMatch = makeMatchItem({
        masterProductId: 'mp-1',
        slug: 'zenbook-14-oled',
        lowestVerifiedPriceVnd: 22_000_000,
      });

      // 2. First check on legacy record seeds baseline WITHOUT falsely marking mp-1 as new!
      const firstBatch = await executeShoppingIntentBatchCheck({
        intents: [legacy],
        locale: 'en',
        signal: new AbortController().signal,
        fetchImpl: (async () =>
          new Response(
            JSON.stringify({
              ok: true,
              data: {
                locale: 'en',
                count: 1,
                checkedAt: '2026-12-18T10:00:00.000Z',
                freshness: '2026-12-18T09:59:00.000Z',
                results: [
                  {
                    id: legacy.id,
                    criteria,
                    summaryChips: buildShoppingIntentSummary(criteria, 'en'),
                    totalCandidatesScanned: 10,
                    count: 1,
                    matches: [initialMatch],
                    dealSignature: 'sig-1',
                    freshness: '2026-12-18T09:59:00.000Z',
                  },
                ],
              },
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } }
          )) as typeof fetch,
      });
      assert.equal(firstBatch.ok, true);
      if (firstBatch.ok) {
        const diff1 = firstBatch.diffsById[legacy.id]!;
        assert.equal(diff1.newMatchesCount, 0);
        assert.equal(diff1.newPriceDropsCount, 0);
      }

      // 3. Reload from localStorage -> snapshot persisted!
      const reloadedAfterSeed = getSavedShoppingIntents().find(
        (i) => i.id === legacy.id
      )!;
      assert.equal(reloadedAfterSeed.lastCheckedAt, '2026-12-18T10:00:00.000Z');
      assert.deepEqual(reloadedAfterSeed.lastSeenPricesByProductId, {
        'mp-1': 22_000_000,
      });

      // 4. Subsequent re-check (single refresh) with lower price on mp-1 + new mp-2 -> detects both deltas!
      const droppedMatch = makeMatchItem({
        masterProductId: 'mp-1',
        slug: 'zenbook-14-oled',
        lowestVerifiedPriceVnd: 20_500_000,
      });
      const brandNewMatch = makeMatchItem({
        masterProductId: 'mp-2',
        slug: 'lenovo-yoga-pro',
        lowestVerifiedPriceVnd: 23_490_000,
      });
      const singlePayload: ShoppingIntentMatchPayload = {
        locale: 'vi',
        criteria,
        summaryChips: buildShoppingIntentSummary(criteria, 'vi'),
        totalCandidatesScanned: 14,
        count: 2,
        matches: [droppedMatch, brandNewMatch],
        freshness: '2026-12-18T10:35:00.000Z',
      };
      const refreshed = reconcileSavedIntentSingleRefresh({
        savedIntent: reloadedAfterSeed,
        currentSavedIntents: getSavedShoppingIntents(),
        payload: singlePayload,
        checkedAt: '2026-12-18T10:35:00.000Z',
      });
      assert.equal(refreshed.surviving, true);
      assert.equal(refreshed.diff?.newMatchesCount, 1);
      assert.deepEqual(refreshed.diff?.newMatchProductIds, ['mp-2']);
      assert.equal(refreshed.diff?.newPriceDropsCount, 1);
      assert.deepEqual(refreshed.diff?.priceDropsByProductId, {
        'mp-1': 1_500_000,
      });

      // 5. First-time save via saveShoppingIntent preserves initial baseline cleanly
      const savedFresh = saveShoppingIntent({
        id: 'intent-first-save',
        query: 'Fresh laptop save',
        criteria: makeCriteria({ maxPriceVnd: 24_000_000 }),
        lastCheckedAt: '2026-12-18T11:00:00.000Z',
        lastSeenPricesByProductId: buildShoppingIntentPricesSnapshot([
          initialMatch,
        ]),
      });
      assert.equal(savedFresh.persisted, true);
      const firstSaveItem = savedFresh.items.find(
        (i) => i.id === 'intent-first-save'
      )!;
      const immediateRecheck = computeShoppingIntentDeltas({
        previousSnapshot: extractShoppingIntentSnapshot(firstSaveItem),
        matches: [initialMatch],
        checkedAt: '2026-12-18T11:05:00.000Z',
      });
      assert.equal(immediateRecheck.newCount, 0);
      assert.equal(immediateRecheck.priceDropCount, 0);
    } finally {
      (globalThis as unknown as { window: typeof originalWindow }).window =
        originalWindow;
    }
  });

  it('renders WCAG AA delta badges on saved header and drawer rows in vi and en with strict hygiene', () => {
    const criteria = makeCriteria();
    const savedWithDeltas = makeSavedIntent({
      id: 'intent-p7-delta',
      query: 'Laptop OLED 32GB under 25M',
      lastCheckedAt: '2026-12-18T10:35:00.000Z',
      lastSeenPricesByProductId: {
        'mp-drop': 20_500_000,
        'mp-new': 21_990_000,
      },
    });
    const savedInitialClean = makeSavedIntent({
      id: 'intent-p7-clean',
      query: 'First-save clean goal',
      lastCheckedAt: '2026-12-18T11:00:00.000Z',
      lastSeenPricesByProductId: { 'mp-steady': 19_000_000 },
    });

    const dealDropped = makeMatchItem({
      masterProductId: 'mp-drop',
      slug: 'asus-zenbook-drop',
      lowestVerifiedPriceVnd: 20_500_000,
    });
    const dealNew = makeMatchItem({
      masterProductId: 'mp-new',
      slug: 'lenovo-yoga-new',
      lowestVerifiedPriceVnd: 21_990_000,
    });
    const dealSteady = makeMatchItem({
      masterProductId: 'mp-steady',
      slug: 'dell-xps-steady',
      lowestVerifiedPriceVnd: 19_000_000,
    });

    const diffWithChanges: ShoppingIntentDiffSummary = {
      newMatchesCount: 1,
      newPriceDropsCount: 1,
      newMatchProductIds: ['mp-new'],
      priceDropsByProductId: { 'mp-drop': 1_500_000 },
      nextPricesByProductId: {
        'mp-drop': 20_500_000,
        'mp-new': 21_990_000,
      },
    };

    for (const locale of ['vi', 'en'] as const) {
      const ws = (localeCatalogs[locale].watchlist ?? {}) as Record<
        string,
        unknown
      >;
      for (const key of PHASE7_LOCALE_KEYS) {
        const val = ws[key];
        assert.equal(
          typeof val,
          'string',
          `Missing watchlist.${key} in ${locale}.json`
        );
        assert.ok((val as string).trim().length > 0);
        assert.doesNotMatch(val as string, /[\u2013\u2014]/);
      }

      const wsMessages = pickClientMessages(
        localeCatalogs[locale],
        'watchlist'
      );

      // 1. Intent with 1 new deal + 1 deeper price drop -> header "+2 new"/"deal mới" + drawer "New"/"Mới" & "Dropped -..."/"Giảm thêm -..."
      const htmlWithDeltas = renderToStaticMarkup(
        React.createElement(
          AppRouterContext.Provider,
          { value: mockRouter },
          React.createElement(
            IntlProvider,
            { locale, timeZone: 'Asia/Ho_Chi_Minh', messages: wsMessages },
            React.createElement(ShoppingIntentPanel, {
              locale,
              initialSavedIntents: [savedWithDeltas],
              initialWatchedSlugs: [],
              initialCompareSlugs: [],
              initialExpandedSavedIntentIds: [savedWithDeltas.id],
              initialSavedMatchesById: {
                [savedWithDeltas.id]: [dealNew, dealDropped],
              },
              initialIntentDiffsById: {
                [savedWithDeltas.id]: diffWithChanges,
              },
            })
          )
        )
      );

      assert.ok(
        htmlWithDeltas.includes(
          'data-testid="shopping-intent-header-delta-badge"'
        )
      );
      assert.ok(
        htmlWithDeltas.includes(
          'data-testid="shopping-intent-drawer-new-badge"'
        )
      );
      assert.ok(
        htmlWithDeltas.includes(
          'data-testid="shopping-intent-drawer-price-drop-badge"'
        )
      );
      if (locale === 'en') {
        assert.ok(htmlWithDeltas.includes('+2 new'));
        assert.ok(htmlWithDeltas.includes('>New<'));
        assert.ok(htmlWithDeltas.includes('Dropped -'));
      } else {
        assert.ok(htmlWithDeltas.includes('+2 deal mới'));
        assert.ok(htmlWithDeltas.includes('>Mới<'));
        assert.ok(htmlWithDeltas.includes('Giảm thêm -'));
      }
      // Semantic WCAG AA badge tokens (Light & Dark Mode >= 4.5:1)
      assert.ok(htmlWithDeltas.includes('bg-brand-bg text-ink-primary'));
      assert.ok(
        htmlWithDeltas.includes('bg-status-info-bg text-status-info-fg')
      );
      // Strict 5-star ratings only and zero em/en-dashes
      assert.ok(htmlWithDeltas.includes('class="rate-stars'));
      assert.ok(htmlWithDeltas.includes('class="rate-expert-stars'));
      assert.doesNotMatch(
        htmlWithDeltas,
        /\b\d+(?:[.,]\d+)?\s*\/\s*10(?![\d/])/
      );
      assert.doesNotMatch(htmlWithDeltas, /[\u2013\u2014]/);

      // 2. Clean first-save intent (no diff entry) -> zero delta badges on header or drawer rows
      const htmlClean = renderToStaticMarkup(
        React.createElement(
          AppRouterContext.Provider,
          { value: mockRouter },
          React.createElement(
            IntlProvider,
            { locale, timeZone: 'Asia/Ho_Chi_Minh', messages: wsMessages },
            React.createElement(ShoppingIntentPanel, {
              locale,
              initialSavedIntents: [savedInitialClean],
              initialWatchedSlugs: [],
              initialCompareSlugs: [],
              initialExpandedSavedIntentIds: [savedInitialClean.id],
              initialSavedMatchesById: {
                [savedInitialClean.id]: [dealSteady],
              },
              initialCriteria: criteria,
            })
          )
        )
      );

      assert.equal(
        htmlClean.includes('data-testid="shopping-intent-header-delta-badge"'),
        false
      );
      assert.equal(
        htmlClean.includes('data-testid="shopping-intent-drawer-new-badge"'),
        false
      );
      assert.equal(
        htmlClean.includes(
          'data-testid="shopping-intent-drawer-price-drop-badge"'
        ),
        false
      );
      assert.doesNotMatch(htmlClean, /[\u2013\u2014]/);
    }

    // 3. Static hygiene audit: zero em/en-dashes, zero /10, zero setInterval polling, zero *.module.css
    for (const [label, filePath] of [
      ['ShoppingIntentPanel.tsx', panelPath],
      ['shopping-intent-deltas.ts', deltasPath],
      ['shopping-intent-store.ts', storePath],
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
        `${label} must keep 5-star ratings only`
      );
      assert.doesNotMatch(
        src,
        /\bsetInterval\s*\(/,
        `${label} must not introduce any background setInterval polling loop`
      );
      assert.doesNotMatch(
        src,
        /\.module\.css\b/,
        `${label} must not import any *.module.css`
      );
    }
  });
});
