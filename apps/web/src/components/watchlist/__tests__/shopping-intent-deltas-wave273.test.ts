import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import type {
  SavedShoppingIntent,
  ShoppingIntentCriteria,
} from '@/lib/shopping-intent-types';
import {
  DEFAULT_DELTA_SUMMARY_TOP_KEYS,
  MAX_SNAPSHOT_KEYS_PER_INTENT,
  SHOPPING_INTENT_STALE_REFRESH_MS,
  createShoppingIntentVisibilityRefreshController,
  getShoppingIntentFreshnessStatus,
  rankShoppingIntentDeltas,
  shouldAutoRefreshIntent,
  summarizeShoppingIntentDeltas,
  type ShoppingIntentDealDelta,
  type ShoppingIntentDeltaResult,
} from '../shopping-intent-deltas';

const here = dirname(fileURLToPath(import.meta.url));
const deltasPath = join(here, '..', 'shopping-intent-deltas.ts');

function makeCriteria(): ShoppingIntentCriteria {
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

function makeDeltaResult(
  deltasByKey: Record<string, ShoppingIntentDealDelta>,
  overrides: Partial<ShoppingIntentDeltaResult> = {}
): ShoppingIntentDeltaResult {
  return {
    hasBaseline: true,
    newCount: 0,
    priceDropCount: 0,
    totalActionableCount: 0,
    newKeys: [],
    priceDropsByKey: {},
    deltasByKey,
    nextSnapshot: {
      lastMatchedKeys: Object.keys(deltasByKey),
      lastBestPrices: {},
      lastCheckedAt: '2026-12-18T12:00:00.000Z',
    },
    ...overrides,
  };
}

describe('Shopping Intent deltas Wave 273 (DOS/Rate#7150)', () => {
  it('recovers from backward clock skew in createShoppingIntentVisibilityRefreshController', () => {
    const t0 = Date.parse('2026-12-18T12:00:00.000Z');
    let nowMs = t0;
    let staleIntent = makeSavedIntent({
      id: 'intent-skew',
      query: 'Clock skew test',
      lastCheckedAt: new Date(
        t0 - SHOPPING_INTENT_STALE_REFRESH_MS - 10_000
      ).toISOString(),
    });
    let calls = 0;

    const controller = createShoppingIntentVisibilityRefreshController({
      getSourceIntents: () => [staleIntent],
      getIsInFlight: () => false,
      getIsVisible: () => true,
      getNowMs: () => nowMs,
      staleAfterMs: SHOPPING_INTENT_STALE_REFRESH_MS,
      attemptCooldownMs: 60_000,
      startCheck: (_batch, onSettled) => {
        calls += 1;
        onSettled();
        return new AbortController();
      },
    });

    // 1. First trigger succeeds and sets lastAttemptMs = t0.
    assert.equal(controller.maybeTrigger('mount'), true);
    assert.equal(calls, 1);

    // 2. Within normal forward cooldown -> suppressed.
    nowMs = t0 + 30_000;
    assert.equal(controller.maybeTrigger('focus'), false);
    assert.equal(calls, 1);

    // 3. Backward clock skew of 5 minutes (wall clock jumps earlier than lastAttemptMs).
    // Must reset lastAttemptMs and recover instead of staying suppressed until t0 + 60s.
    nowMs = t0 - 5 * 60_000;
    staleIntent = {
      ...staleIntent,
      lastCheckedAt: new Date(
        nowMs - SHOPPING_INTENT_STALE_REFRESH_MS - 10_000
      ).toISOString(),
    };
    assert.equal(controller.maybeTrigger('visibility'), true);
    assert.equal(calls, 2);

    // 4. Forward cooldown works normally from the new timestamp.
    nowMs = t0 - 5 * 60_000 + 20_000;
    assert.equal(controller.maybeTrigger('focus'), false);
    assert.equal(calls, 2);

    // 5. Backward jump when no stale batch is present still clears the old cooldown anchor.
    const emptyBatchNow = t0 - 10 * 60_000;
    nowMs = emptyBatchNow;
    staleIntent = {
      ...staleIntent,
      lastCheckedAt: new Date(emptyBatchNow).toISOString(),
    };
    assert.equal(controller.maybeTrigger('visibility'), false);
    assert.equal(calls, 2);

    // One second later with a stale intent, triggers immediately without being stuck on old anchor.
    nowMs = emptyBatchNow + 1_000;
    staleIntent = {
      ...staleIntent,
      lastCheckedAt: new Date(
        nowMs - SHOPPING_INTENT_STALE_REFRESH_MS - 10_000
      ).toISOString(),
    };
    assert.equal(controller.maybeTrigger('focus'), true);
    assert.equal(calls, 3);

    // 6. Non-finite getNowMs() falls back safely to Date.now() instead of wedging.
    const realNow = Date.now();
    nowMs = Number.NaN;
    staleIntent = {
      ...staleIntent,
      lastCheckedAt: new Date(
        realNow - SHOPPING_INTENT_STALE_REFRESH_MS - 60_000
      ).toISOString(),
    };
    assert.equal(controller.maybeTrigger('visibility'), true);
    assert.equal(calls, 4);

    controller.dispose();
  });

  it('ranks deltas deterministically with priceDrop desc, isNew first, price asc (nulls last), key tie-break, and safe limits', () => {
    const deltaResult = makeDeltaResult({
      'mp-steady-high': {
        key: 'mp-steady-high',
        isNew: false,
        priceDropVnd: 0,
        previousPriceVnd: 22_000_000,
        currentPriceVnd: 22_000_000,
      },
      'mp-steady-low': {
        key: 'mp-steady-low',
        isNew: false,
        priceDropVnd: 0,
        previousPriceVnd: 18_000_000,
        currentPriceVnd: 18_000_000,
      },
      'mp-new-null': {
        key: 'mp-new-null',
        isNew: true,
        priceDropVnd: 0,
        previousPriceVnd: null,
        currentPriceVnd: null,
      },
      'mp-new-b': {
        key: 'mp-new-b',
        isNew: true,
        priceDropVnd: 0,
        previousPriceVnd: null,
        currentPriceVnd: 20_000_000,
      },
      'mp-new-a': {
        key: 'mp-new-a',
        isNew: true,
        priceDropVnd: 0,
        previousPriceVnd: null,
        currentPriceVnd: 20_000_000,
      },
      'mp-new-cheap': {
        key: 'mp-new-cheap',
        isNew: true,
        priceDropVnd: 0,
        previousPriceVnd: null,
        currentPriceVnd: 19_000_000,
      },
      'mp-drop-small': {
        key: 'mp-drop-small',
        isNew: false,
        priceDropVnd: 500_000,
        previousPriceVnd: 21_500_000,
        currentPriceVnd: 21_000_000,
      },
      'mp-drop-big-high-price': {
        key: 'mp-drop-big-high-price',
        isNew: false,
        priceDropVnd: 2_000_000,
        previousPriceVnd: 26_000_000,
        currentPriceVnd: 24_000_000,
      },
      'mp-drop-big-low-price': {
        key: 'mp-drop-big-low-price',
        isNew: false,
        priceDropVnd: 2_000_000,
        previousPriceVnd: 24_000_000,
        currentPriceVnd: 22_000_000,
      },
    });

    const ordered = rankShoppingIntentDeltas(deltaResult);
    assert.deepEqual(
      ordered.map((d) => d.key),
      [
        'mp-drop-big-low-price',
        'mp-drop-big-high-price',
        'mp-drop-small',
        'mp-new-cheap',
        'mp-new-a',
        'mp-new-b',
        'mp-new-null',
        'mp-steady-low',
        'mp-steady-high',
      ]
    );

    // Limit clamping checks
    assert.deepEqual(
      rankShoppingIntentDeltas(deltaResult, { limit: 0 }),
      []
    );
    assert.deepEqual(
      rankShoppingIntentDeltas(deltaResult, { limit: -5 }),
      []
    );
    assert.deepEqual(
      rankShoppingIntentDeltas(deltaResult, { limit: Number.NEGATIVE_INFINITY }),
      []
    );
    assert.deepEqual(
      rankShoppingIntentDeltas(deltaResult, { limit: 2.9 }).map((d) => d.key),
      ['mp-drop-big-low-price', 'mp-drop-big-high-price']
    );
    assert.equal(
      rankShoppingIntentDeltas(deltaResult, { limit: 999_999 }).length,
      ordered.length
    );
    assert.equal(
      rankShoppingIntentDeltas(deltaResult, { limit: Number.POSITIVE_INFINITY })
        .length,
      ordered.length
    );
    assert.equal(
      rankShoppingIntentDeltas(deltaResult, { limit: Number.NaN }).length,
      ordered.length
    );
    assert.ok(ordered.length <= MAX_SNAPSHOT_KEYS_PER_INTENT);

    // Output entries are decoupled clones
    ordered[0] = { ...ordered[0]!, priceDropVnd: 1 };
    assert.equal(
      deltaResult.deltasByKey['mp-drop-big-low-price']?.priceDropVnd,
      2_000_000
    );

    // Malformed inputs and prototype pollution keys are skipped safely
    const hostileMap = JSON.parse(
      '{"__proto__":{"key":"__proto__","isNew":false,"priceDropVnd":9000000,"previousPriceVnd":10000000,"currentPriceVnd":1000000},"constructor":{"key":"constructor","isNew":true,"priceDropVnd":0,"previousPriceVnd":null,"currentPriceVnd":1000},"toString":{"key":"toString","isNew":true,"priceDropVnd":0,"previousPriceVnd":null,"currentPriceVnd":1000},"valid-neg":{"key":"valid-neg","isNew":false,"priceDropVnd":-500,"previousPriceVnd":-100,"currentPriceVnd":0},"valid-ok":{"key":"valid-ok","isNew":true,"priceDropVnd":0,"previousPriceVnd":null,"currentPriceVnd":15000000},"bad-mismatch":{"key":"other","isNew":true,"priceDropVnd":0,"previousPriceVnd":null,"currentPriceVnd":15000000},"bad-bool":{"key":"bad-bool","isNew":"yes","priceDropVnd":0,"previousPriceVnd":null,"currentPriceVnd":15000000},"bad-null":null,"bad-str":"oops"}'
    ) as Record<string, ShoppingIntentDealDelta>;
    hostileMap['bad-nan'] = {
      key: 'bad-nan',
      isNew: false,
      priceDropVnd: Number.NaN,
      previousPriceVnd: 10_000_000,
      currentPriceVnd: 9_000_000,
    };

    const sanitized = rankShoppingIntentDeltas(makeDeltaResult(hostileMap));
    assert.deepEqual(sanitized, [
      {
        key: 'valid-ok',
        isNew: true,
        priceDropVnd: 0,
        previousPriceVnd: null,
        currentPriceVnd: 15_000_000,
      },
      {
        key: 'valid-neg',
        isNew: false,
        priceDropVnd: 0,
        previousPriceVnd: null,
        currentPriceVnd: null,
      },
    ]);

    assert.deepEqual(rankShoppingIntentDeltas(null), []);
    assert.deepEqual(rankShoppingIntentDeltas(undefined), []);
    assert.deepEqual(
      rankShoppingIntentDeltas({} as unknown as ShoppingIntentDeltaResult),
      []
    );
  });

  it('summarizes actionable deltas safely and ignores malformed or poisoned data', () => {
    assert.equal(DEFAULT_DELTA_SUMMARY_TOP_KEYS, 3);

    const emptySummary = {
      hasActionable: false,
      newCount: 0,
      priceDropCount: 0,
      totalActionableCount: 0,
      biggestDropVnd: 0,
      biggestDropKey: null,
      topKeys: [],
    };
    assert.deepEqual(summarizeShoppingIntentDeltas(null), emptySummary);
    assert.deepEqual(summarizeShoppingIntentDeltas(undefined), emptySummary);
    assert.deepEqual(
      summarizeShoppingIntentDeltas({} as unknown as ShoppingIntentDeltaResult),
      emptySummary
    );

    // Steady-only result reports no actionable items and empty topKeys
    const steadyOnly = makeDeltaResult({
      'mp-steady': {
        key: 'mp-steady',
        isNew: false,
        priceDropVnd: 0,
        previousPriceVnd: 20_000_000,
        currentPriceVnd: 20_000_000,
      },
    });
    assert.deepEqual(summarizeShoppingIntentDeltas(steadyOnly), emptySummary);

    // New-only result reports hasActionable=true with zero biggest drop
    const newOnly = makeDeltaResult({
      'mp-new-1': {
        key: 'mp-new-1',
        isNew: true,
        priceDropVnd: 0,
        previousPriceVnd: null,
        currentPriceVnd: 19_000_000,
      },
      'mp-steady-1': {
        key: 'mp-steady-1',
        isNew: false,
        priceDropVnd: 0,
        previousPriceVnd: 18_000_000,
        currentPriceVnd: 18_000_000,
      },
    });
    assert.deepEqual(summarizeShoppingIntentDeltas(newOnly), {
      hasActionable: true,
      newCount: 1,
      priceDropCount: 0,
      totalActionableCount: 1,
      biggestDropVnd: 0,
      biggestDropKey: null,
      topKeys: ['mp-new-1'],
    });

    // Mixed result with tied top drops and tampered top-level counts/prototype keys
    const poisoned = JSON.parse(
      '{"__proto__":{"key":"__proto__","isNew":false,"priceDropVnd":99999999,"previousPriceVnd":100000000,"currentPriceVnd":1}}'
    ) as Record<string, ShoppingIntentDealDelta>;
    poisoned['mp-drop-b'] = {
      key: 'mp-drop-b',
      isNew: false,
      priceDropVnd: 1_500_000,
      previousPriceVnd: 22_000_000,
      currentPriceVnd: 20_500_000,
    };
    poisoned['mp-drop-a'] = {
      key: 'mp-drop-a',
      isNew: false,
      priceDropVnd: 1_500_000,
      previousPriceVnd: 22_000_000,
      currentPriceVnd: 20_500_000,
    };
    poisoned['mp-new-z'] = {
      key: 'mp-new-z',
      isNew: true,
      priceDropVnd: 0,
      previousPriceVnd: null,
      currentPriceVnd: 23_000_000,
    };
    poisoned['mp-new-a'] = {
      key: 'mp-new-a',
      isNew: true,
      priceDropVnd: 0,
      previousPriceVnd: null,
      currentPriceVnd: 21_000_000,
    };
    poisoned['mp-steady'] = {
      key: 'mp-steady',
      isNew: false,
      priceDropVnd: 0,
      previousPriceVnd: 15_000_000,
      currentPriceVnd: 15_000_000,
    };

    const summary = summarizeShoppingIntentDeltas(
      makeDeltaResult(poisoned, {
        newCount: 99,
        priceDropCount: 88,
        totalActionableCount: 187,
      })
    );
    assert.deepEqual(summary, {
      hasActionable: true,
      newCount: 2,
      priceDropCount: 2,
      totalActionableCount: 4,
      biggestDropVnd: 1_500_000,
      biggestDropKey: 'mp-drop-a',
      topKeys: ['mp-drop-a', 'mp-drop-b', 'mp-new-a'],
    });
  });

  it('computes freshness status consistently with shouldAutoRefreshIntent and clamps edge cases', () => {
    const nowMs = Date.parse('2026-12-18T12:00:00.000Z');
    const staleAfterMs = SHOPPING_INTENT_STALE_REFRESH_MS;

    // Missing/malformed intent
    assert.deepEqual(getShoppingIntentFreshnessStatus(null, { nowMs }), {
      status: 'never',
      ageMs: null,
      nextRefreshInMs: null,
    });
    assert.deepEqual(getShoppingIntentFreshnessStatus(undefined, { nowMs }), {
      status: 'never',
      ageMs: null,
      nextRefreshInMs: null,
    });

    // Paused takes precedence over alertsEnabled=false
    const pausedAndAlertsOff = makeSavedIntent({
      id: 'i-paused-off',
      query: 'Paused and alerts off',
      paused: true,
      alertsEnabled: false,
      lastCheckedAt: new Date(nowMs - 10_000).toISOString(),
    });
    assert.deepEqual(
      getShoppingIntentFreshnessStatus(pausedAndAlertsOff, { nowMs }),
      {
        status: 'paused',
        ageMs: 10_000,
        nextRefreshInMs: null,
      }
    );
    assert.equal(shouldAutoRefreshIntent(pausedAndAlertsOff, { nowMs }), false);

    // Paused without lastCheckedAt
    const pausedNever = makeSavedIntent({
      id: 'i-paused-never',
      query: 'Paused never checked',
      paused: true,
      lastCheckedAt: null,
    });
    assert.deepEqual(getShoppingIntentFreshnessStatus(pausedNever, { nowMs }), {
      status: 'paused',
      ageMs: null,
      nextRefreshInMs: null,
    });

    // Alerts off
    const alertsOff = makeSavedIntent({
      id: 'i-alerts-off',
      query: 'Alerts off',
      alertsEnabled: false,
      lastCheckedAt: new Date(nowMs - 45_000).toISOString(),
    });
    assert.deepEqual(getShoppingIntentFreshnessStatus(alertsOff, { nowMs }), {
      status: 'alerts-off',
      ageMs: 45_000,
      nextRefreshInMs: null,
    });
    assert.equal(shouldAutoRefreshIntent(alertsOff, { nowMs }), false);

    // Active never checked / invalid ISO
    const neverChecked = makeSavedIntent({
      id: 'i-never',
      query: 'Never checked',
      lastCheckedAt: null,
    });
    assert.deepEqual(
      getShoppingIntentFreshnessStatus(neverChecked, { nowMs }),
      {
        status: 'never',
        ageMs: null,
        nextRefreshInMs: 0,
      }
    );
    assert.equal(shouldAutoRefreshIntent(neverChecked, { nowMs }), true);

    const invalidDate = makeSavedIntent({
      id: 'i-bad-date',
      query: 'Bad date',
      lastCheckedAt: 'not-an-iso-date',
    });
    assert.deepEqual(getShoppingIntentFreshnessStatus(invalidDate, { nowMs }), {
      status: 'never',
      ageMs: null,
      nextRefreshInMs: 0,
    });
    assert.equal(shouldAutoRefreshIntent(invalidDate, { nowMs }), true);

    // Active fresh (mid-window)
    const freshMid = makeSavedIntent({
      id: 'i-fresh-mid',
      query: 'Fresh mid',
      lastCheckedAt: new Date(nowMs - 10 * 60_000).toISOString(),
    });
    assert.deepEqual(getShoppingIntentFreshnessStatus(freshMid, { nowMs }), {
      status: 'fresh',
      ageMs: 10 * 60_000,
      nextRefreshInMs: staleAfterMs - 10 * 60_000,
    });
    assert.equal(shouldAutoRefreshIntent(freshMid, { nowMs }), false);

    // Active exact boundary (ageMs === staleAfterMs -> still fresh)
    const exactBoundary = makeSavedIntent({
      id: 'i-boundary',
      query: 'Exact boundary',
      lastCheckedAt: new Date(nowMs - staleAfterMs).toISOString(),
    });
    assert.deepEqual(
      getShoppingIntentFreshnessStatus(exactBoundary, { nowMs }),
      {
        status: 'fresh',
        ageMs: staleAfterMs,
        nextRefreshInMs: 0,
      }
    );
    assert.equal(shouldAutoRefreshIntent(exactBoundary, { nowMs }), false);

    // Active stale boundary (ageMs === staleAfterMs + 1 -> stale)
    const justStale = makeSavedIntent({
      id: 'i-stale',
      query: 'Just stale',
      lastCheckedAt: new Date(nowMs - staleAfterMs - 1).toISOString(),
    });
    assert.deepEqual(getShoppingIntentFreshnessStatus(justStale, { nowMs }), {
      status: 'stale',
      ageMs: staleAfterMs + 1,
      nextRefreshInMs: 0,
    });
    assert.equal(shouldAutoRefreshIntent(justStale, { nowMs }), true);

    // Future lastCheckedAt clamped cleanly so ageMs >= 0
    const futureIntent = makeSavedIntent({
      id: 'i-future',
      query: 'Future checked',
      lastCheckedAt: new Date(nowMs + 120_000).toISOString(),
    });
    assert.deepEqual(
      getShoppingIntentFreshnessStatus(futureIntent, { nowMs }),
      {
        status: 'fresh',
        ageMs: 0,
        nextRefreshInMs: staleAfterMs,
      }
    );
    assert.equal(shouldAutoRefreshIntent(futureIntent, { nowMs }), false);

    // Invalid/NaN nowMs and negative/NaN staleAfterMs fall back safely
    const fallbackStatus = getShoppingIntentFreshnessStatus(
      makeSavedIntent({
        id: 'i-fallback',
        query: 'Fallback opts',
        lastCheckedAt: new Date(Date.now() - 5_000).toISOString(),
      }),
      { nowMs: Number.NaN, staleAfterMs: -100 }
    );
    assert.equal(fallbackStatus.status, 'fresh');
    assert.ok(fallbackStatus.ageMs !== null && fallbackStatus.ageMs >= 0);
    assert.ok(
      fallbackStatus.nextRefreshInMs !== null &&
        fallbackStatus.nextRefreshInMs >= 0 &&
        fallbackStatus.nextRefreshInMs <= staleAfterMs
    );

    const nanStaleStatus = getShoppingIntentFreshnessStatus(freshMid, {
      nowMs,
      staleAfterMs: Number.NaN,
    });
    assert.equal(nanStaleStatus.status, 'fresh');
    assert.equal(nanStaleStatus.nextRefreshInMs, staleAfterMs - 10 * 60_000);
  });

  it('keeps strict ASCII hyphen hygiene and avoids /10 or setInterval polling', () => {
    const src = readFileSync(deltasPath, 'utf8');
    assert.doesNotMatch(src, /[\u2013\u2014]|&[mn]dash;/i);
    assert.doesNotMatch(
      src,
      /(?<![\w/.,-])\d+(?:[.,]\d+)?\s*\/\s*10(?:\.0)?(?![\w/])|\bout of 10\b|thang 10/i
    );
    assert.doesNotMatch(src, /\bsetInterval\s*\(/);
  });
});
