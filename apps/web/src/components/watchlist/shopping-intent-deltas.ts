'use client';

import { MAX_VALID_VND_PRICE } from '@/lib/rate-domain-shell';
import type {
  SavedShoppingIntent,
  ShoppingIntentDiffSummary,
  ShoppingIntentMatchItem,
} from '@/lib/shopping-intent-types';
import {
  MAX_BATCH_CHECK_SHOPPING_INTENTS,
  MAX_LAST_SEEN_PRODUCTS_PER_INTENT,
  MAX_SAVED_SHOPPING_INTENTS,
  buildShoppingIntentPricesSnapshot,
  mergeShoppingIntentPricesSnapshot,
  sanitizeLastSeenPricesMap,
} from './shopping-intent-store';

export const SHOPPING_INTENT_STALE_REFRESH_MS = 30 * 60 * 1000;
export const MAX_SNAPSHOT_KEYS_PER_INTENT = MAX_LAST_SEEN_PRODUCTS_PER_INTENT;
export const DEFAULT_VISIBILITY_REFRESH_COOLDOWN_MS = 60 * 1000;
export const MAX_AUTO_REFRESHES_PER_SESSION = 6;

const SAFE_KEY_RE = /^[a-zA-Z0-9._:-]{1,96}$/;
const UNSAFE_KEYS: ReadonlySet<string> = new Set([
  '__proto__',
  'constructor',
  'prototype',
  'object.prototype',
  'tostring',
  'valueof',
  'hasownproperty',
  'tolocalestring',
  'isprototypeof',
  'propertyisenumerable',
  '__definegetter__',
  '__definesetter__',
  '__lookupgetter__',
  '__lookupsetter__',
]);

export interface ShoppingIntentSnapshot {
  readonly lastMatchedKeys: readonly string[];
  readonly lastBestPrices: Readonly<Record<string, number>>;
  readonly lastCheckedAt: string | null;
}

export interface ShoppingIntentDealDelta {
  readonly key: string;
  readonly isNew: boolean;
  readonly priceDropVnd: number;
  readonly previousPriceVnd: number | null;
  readonly currentPriceVnd: number | null;
}

export interface ShoppingIntentDeltaResult {
  readonly hasBaseline: boolean;
  readonly newCount: number;
  readonly priceDropCount: number;
  readonly totalActionableCount: number;
  readonly newKeys: readonly string[];
  readonly priceDropsByKey: Readonly<Record<string, number>>;
  readonly deltasByKey: Readonly<Record<string, ShoppingIntentDealDelta>>;
  readonly nextSnapshot: ShoppingIntentSnapshot;
}

export interface ShoppingIntentAutoRefreshOptions {
  readonly nowMs?: number;
  readonly staleAfterMs?: number;
  readonly isVisible?: boolean;
  readonly isInFlight?: boolean;
}

export interface ShoppingIntentStaleSelectOptions extends ShoppingIntentAutoRefreshOptions {
  readonly maxBatch?: number;
}

export interface ShoppingIntentVisibilityRefreshControllerOptions {
  readonly getSourceIntents: () => readonly SavedShoppingIntent[];
  readonly getIsInFlight: () => boolean;
  readonly getIsVisible?: () => boolean;
  readonly getNowMs?: () => number;
  readonly staleAfterMs?: number;
  readonly attemptCooldownMs?: number;
  readonly maxBatch?: number;
  readonly maxAutoRefreshesPerSession?: number;
  readonly sessionRefreshCountRef?: { current: number };
  readonly startCheck: (
    staleBatch: readonly SavedShoppingIntent[],
    onSettled: () => void
  ) => AbortController | null;
}

export interface ShoppingIntentVisibilityRefreshController {
  readonly maybeTrigger: (reason?: 'mount' | 'visibility' | 'focus') => boolean;
  readonly dispose: () => void;
  readonly getAutoRefreshCount: () => number;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    return false;
  }
  try {
    const proto = Object.getPrototypeOf(value);
    return proto === Object.prototype || proto === null;
  } catch {
    return false;
  }
}

function isSafeDeltaKey(raw: unknown): raw is string {
  return (
    typeof raw === 'string' &&
    SAFE_KEY_RE.test(raw) &&
    !UNSAFE_KEYS.has(raw.toLowerCase())
  );
}

function ownProp(obj: Record<string, unknown>, key: string): unknown {
  if (UNSAFE_KEYS.has(key.toLowerCase())) return undefined;
  try {
    return Object.hasOwn(obj, key) ? obj[key] : undefined;
  } catch {
    return undefined;
  }
}

function setOwnProp<V>(target: Record<string, V>, key: string, value: V): void {
  if (!isSafeDeltaKey(key)) return;
  const desc = Object.create(null) as PropertyDescriptor;
  desc.value = value;
  desc.writable = true;
  desc.enumerable = true;
  desc.configurable = true;
  Object.defineProperty(target, key, desc);
}

function sanitizeOptionalIso(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 64) return null;
  const ms = Date.parse(trimmed);
  return Number.isFinite(ms) ? new Date(ms).toISOString() : null;
}

function sanitizeMatchedKeyList(
  rawKeys: unknown,
  pricesMap: Readonly<Record<string, number>>
): string[] {
  const out: string[] = [];
  const seen = new Set<string>();

  const priceKeys = Object.keys(pricesMap);
  for (
    let i = 0;
    i < priceKeys.length && out.length < MAX_SNAPSHOT_KEYS_PER_INTENT;
    i += 1
  ) {
    const key = priceKeys[i];
    if (
      isSafeDeltaKey(key) &&
      Object.hasOwn(pricesMap, key) &&
      !seen.has(key)
    ) {
      seen.add(key);
      out.push(key);
    }
  }

  if (Array.isArray(rawKeys)) {
    for (
      let i = 0;
      i < rawKeys.length && out.length < MAX_SNAPSHOT_KEYS_PER_INTENT;
      i += 1
    ) {
      const entry = rawKeys[i];
      if (isSafeDeltaKey(entry) && !seen.has(entry)) {
        seen.add(entry);
        out.push(entry);
      }
    }
  }

  return out;
}

function resolveDealKey(
  deal: Pick<ShoppingIntentMatchItem, 'masterProductId' | 'slug'>
): string | null {
  if (isSafeDeltaKey(deal.masterProductId)) {
    return deal.masterProductId;
  }
  if (isSafeDeltaKey(deal.slug)) {
    return deal.slug;
  }
  return null;
}

function sanitizePositivePrice(raw: unknown): number | null {
  if (typeof raw !== 'number' || !Number.isFinite(raw)) return null;
  const rounded = Math.round(raw);
  if (rounded < 1 || rounded > MAX_VALID_VND_PRICE) return null;
  return Object.is(rounded, -0) ? 0 : rounded;
}

/**
 * Extracts a normalized snapshot from a SavedShoppingIntent record, supporting
 * both the canonical `lastSeenPricesByProductId` field and optional legacy or
 * external `lastBestPrices` / `lastMatchedKeys` fields safely.
 */
export function extractShoppingIntentSnapshot(
  intent: SavedShoppingIntent | null | undefined
): ShoppingIntentSnapshot {
  if (!isPlainRecord(intent)) {
    return {
      lastMatchedKeys: [],
      lastBestPrices: {},
      lastCheckedAt: null,
    };
  }
  const primaryPrices = sanitizeLastSeenPricesMap(
    ownProp(intent, 'lastSeenPricesByProductId')
  );
  const lastBestPrices =
    Object.keys(primaryPrices).length > 0
      ? primaryPrices
      : sanitizeLastSeenPricesMap(ownProp(intent, 'lastBestPrices'));
  const lastMatchedKeys = sanitizeMatchedKeyList(
    ownProp(intent, 'lastMatchedKeys'),
    lastBestPrices
  );
  const lastCheckedAt = sanitizeOptionalIso(ownProp(intent, 'lastCheckedAt'));

  return {
    lastMatchedKeys,
    lastBestPrices,
    lastCheckedAt,
  };
}

/**
 * Returns true only when a saved intent already has a persisted scan baseline
 * (a valid `lastCheckedAt` timestamp or at least one recorded match/price).
 * Prevents first-time saves and unmigrated legacy records from falsely flagging
 * every initial match as new.
 */
export function hasShoppingIntentBaseline(
  snapshot: ShoppingIntentSnapshot | null | undefined
): boolean {
  if (!isPlainRecord(snapshot)) return false;
  if (sanitizeOptionalIso(ownProp(snapshot, 'lastCheckedAt')) !== null) {
    return true;
  }
  const prices = sanitizeLastSeenPricesMap(ownProp(snapshot, 'lastBestPrices'));
  if (Object.keys(prices).length > 0) {
    return true;
  }
  const rawKeys = ownProp(snapshot, 'lastMatchedKeys');
  if (Array.isArray(rawKeys)) {
    for (let i = 0; i < rawKeys.length; i += 1) {
      if (isSafeDeltaKey(rawKeys[i])) {
        return true;
      }
    }
  }
  return false;
}

/**
 * Deterministically computes per-deal `isNew` and `priceDropVnd` deltas against
 * the previous intent snapshot, plus the merged next snapshot for persistence.
 *
 * - When no previous baseline exists, all current matches receive `isNew: false`
 *   and `priceDropVnd: 0` while still producing a seeded `nextSnapshot`.
 * - When a previous baseline exists, newly appearing product keys receive
 *   `isNew: true`, and previously seen keys with a strictly lower verified price
 *   receive `priceDropVnd = previousPrice - currentPrice`.
 */
export function computeShoppingIntentDeltas(input: {
  readonly previousSnapshot: ShoppingIntentSnapshot | null | undefined;
  readonly matches: readonly ShoppingIntentMatchItem[];
  readonly checkedAt?: string | null;
}): ShoppingIntentDeltaResult {
  const prevRaw = input.previousSnapshot;
  const prevPrices = isPlainRecord(prevRaw)
    ? sanitizeLastSeenPricesMap(ownProp(prevRaw, 'lastBestPrices'))
    : {};
  const prevKeys = isPlainRecord(prevRaw)
    ? sanitizeMatchedKeyList(ownProp(prevRaw, 'lastMatchedKeys'), prevPrices)
    : [];
  const prevCheckedAt = isPlainRecord(prevRaw)
    ? sanitizeOptionalIso(ownProp(prevRaw, 'lastCheckedAt'))
    : null;

  const hasBaseline = hasShoppingIntentBaseline({
    lastMatchedKeys: prevKeys,
    lastBestPrices: prevPrices,
    lastCheckedAt: prevCheckedAt,
  });

  const prevKeySet = new Set<string>(prevKeys);
  for (const key of Object.keys(prevPrices)) {
    if (isSafeDeltaKey(key) && Object.hasOwn(prevPrices, key)) {
      prevKeySet.add(key);
    }
  }

  const currentBestPrices = buildShoppingIntentPricesSnapshot(input.matches);
  const nextBestPrices = mergeShoppingIntentPricesSnapshot(
    prevPrices,
    currentBestPrices
  );
  const currentOrderedKeys: string[] = [];
  const seenCurrentKeys = new Set<string>();

  if (Array.isArray(input.matches)) {
    for (let i = 0; i < input.matches.length; i += 1) {
      const match = input.matches[i];
      if (!match) continue;
      const key = resolveDealKey(match);
      if (!key || seenCurrentKeys.has(key)) continue;
      seenCurrentKeys.add(key);
      currentOrderedKeys.push(key);
    }
  }

  const newKeys: string[] = [];
  const priceDropsByKey: Record<string, number> = {};
  const deltasByKey: Record<string, ShoppingIntentDealDelta> = {};

  for (let i = 0; i < currentOrderedKeys.length; i += 1) {
    const key = currentOrderedKeys[i]!;
    const currentPrice = Object.hasOwn(currentBestPrices, key)
      ? sanitizePositivePrice(currentBestPrices[key])
      : null;

    if (!hasBaseline) {
      setOwnProp(deltasByKey, key, {
        key,
        isNew: false,
        priceDropVnd: 0,
        previousPriceVnd: null,
        currentPriceVnd: currentPrice,
      });
      continue;
    }

    const wasKnown = prevKeySet.has(key);
    const persistableInSnapshot =
      Object.hasOwn(currentBestPrices, key) && currentPrice !== null;
    if (!wasKnown) {
      if (!persistableInSnapshot) {
        setOwnProp(deltasByKey, key, {
          key,
          isNew: false,
          priceDropVnd: 0,
          previousPriceVnd: null,
          currentPriceVnd: currentPrice,
        });
        continue;
      }
      newKeys.push(key);
      setOwnProp(deltasByKey, key, {
        key,
        isNew: true,
        priceDropVnd: 0,
        previousPriceVnd: null,
        currentPriceVnd: currentPrice,
      });
      continue;
    }

    const previousPrice = Object.hasOwn(prevPrices, key)
      ? sanitizePositivePrice(prevPrices[key])
      : null;
    let priceDropVnd = 0;
    if (
      previousPrice !== null &&
      currentPrice !== null &&
      currentPrice < previousPrice
    ) {
      priceDropVnd = previousPrice - currentPrice;
      setOwnProp(priceDropsByKey, key, priceDropVnd);
    }

    setOwnProp(deltasByKey, key, {
      key,
      isNew: false,
      priceDropVnd,
      previousPriceVnd: previousPrice,
      currentPriceVnd: currentPrice,
    });
  }

  const nextMatchedKeys = sanitizeMatchedKeyList(
    [...currentOrderedKeys, ...prevKeys],
    nextBestPrices
  );
  const nextCheckedAt =
    sanitizeOptionalIso(input.checkedAt) ?? new Date().toISOString();

  const newCount = newKeys.length;
  const priceDropCount = Object.keys(priceDropsByKey).length;

  return {
    hasBaseline,
    newCount,
    priceDropCount,
    totalActionableCount: newCount + priceDropCount,
    newKeys,
    priceDropsByKey,
    deltasByKey,
    nextSnapshot: {
      lastMatchedKeys: nextMatchedKeys,
      lastBestPrices: nextBestPrices,
      lastCheckedAt: nextCheckedAt,
    },
  };
}

/**
 * Converts a Phase 7 `ShoppingIntentDeltaResult` into the existing
 * `ShoppingIntentDiffSummary` shape used across `ShoppingIntentPanel`.
 */
export function buildDiffSummaryFromDeltas(
  deltaResult: ShoppingIntentDeltaResult
): ShoppingIntentDiffSummary {
  const priceDropsByProductId: Record<string, number> = {};
  for (const key of Object.keys(deltaResult.priceDropsByKey)) {
    if (
      isSafeDeltaKey(key) &&
      Object.hasOwn(deltaResult.priceDropsByKey, key)
    ) {
      setOwnProp(priceDropsByProductId, key, deltaResult.priceDropsByKey[key]!);
    }
  }
  const nextPricesByProductId = sanitizeLastSeenPricesMap(
    deltaResult.nextSnapshot.lastBestPrices
  );
  return {
    newMatchesCount: deltaResult.newCount,
    newPriceDropsCount: deltaResult.priceDropCount,
    newMatchProductIds: [...deltaResult.newKeys],
    priceDropsByProductId,
    nextPricesByProductId,
  };
}

/**
 * Looks up a single deal row's delta (`isNew` and `priceDropVnd`) from an
 * intent's `ShoppingIntentDiffSummary`.
 */
export function getDealDeltaFromDiff(
  diff: ShoppingIntentDiffSummary | undefined,
  deal: Pick<ShoppingIntentMatchItem, 'masterProductId' | 'slug'>
): {
  readonly isNew: boolean;
  readonly priceDropVnd: number;
} {
  if (!diff) {
    return { isNew: false, priceDropVnd: 0 };
  }
  const key = resolveDealKey(deal);
  if (!key) {
    return { isNew: false, priceDropVnd: 0 };
  }
  const isNew = Array.isArray(diff.newMatchProductIds)
    ? diff.newMatchProductIds.includes(key)
    : false;
  const rawDrop =
    isPlainRecord(diff.priceDropsByProductId) &&
    Object.hasOwn(diff.priceDropsByProductId, key)
      ? diff.priceDropsByProductId[key]
      : undefined;
  const priceDropVnd =
    typeof rawDrop === 'number' && Number.isFinite(rawDrop) && rawDrop > 0
      ? Math.round(rawDrop)
      : 0;
  return { isNew, priceDropVnd };
}

/**
 * Counts distinct actionable changes (new deals + freshly discounted deals)
 * for the concise saved-intent card header badge.
 */
export function countActionableIntentDeltas(
  diff: ShoppingIntentDiffSummary | undefined
): number {
  if (!diff) return 0;
  const newCount =
    typeof diff.newMatchesCount === 'number' &&
    Number.isFinite(diff.newMatchesCount) &&
    diff.newMatchesCount > 0
      ? Math.floor(diff.newMatchesCount)
      : 0;
  const dropCount =
    typeof diff.newPriceDropsCount === 'number' &&
    Number.isFinite(diff.newPriceDropsCount) &&
    diff.newPriceDropsCount > 0
      ? Math.floor(diff.newPriceDropsCount)
      : 0;
  return newCount + dropCount;
}

/**
 * Visibility-aware 30-minute staleness predicate for a single saved intent.
 * - Never refreshes while the page is hidden (`isVisible === false`).
 * - Never refreshes while a batch check is already in-flight (`isInFlight === true`).
 * - Never refreshes paused intents (`paused === true`) or intents with alerts disabled.
 * - Returns true when `lastCheckedAt` is missing/invalid or strictly older than `staleAfterMs` (default 30m).
 */
export function shouldAutoRefreshIntent(
  intent: SavedShoppingIntent | null | undefined,
  options?: ShoppingIntentAutoRefreshOptions
): boolean {
  if (options?.isVisible === false) return false;
  if (options?.isInFlight === true) return false;
  if (!isPlainRecord(intent)) return false;
  if (ownProp(intent, 'paused') === true) return false;
  if (ownProp(intent, 'alertsEnabled') === false) return false;

  const lastCheckedIso = sanitizeOptionalIso(ownProp(intent, 'lastCheckedAt'));
  if (!lastCheckedIso) return true;

  const checkedMs = Date.parse(lastCheckedIso);
  if (!Number.isFinite(checkedMs)) return true;

  const nowMs =
    typeof options?.nowMs === 'number' && Number.isFinite(options.nowMs)
      ? options.nowMs
      : Date.now();
  const staleAfterMs =
    typeof options?.staleAfterMs === 'number' &&
    Number.isFinite(options.staleAfterMs) &&
    options.staleAfterMs >= 0
      ? options.staleAfterMs
      : SHOPPING_INTENT_STALE_REFRESH_MS;

  return nowMs - checkedMs > staleAfterMs;
}

/**
 * Selects up to `maxBatch` active saved intents eligible for visibility-aware
 * 30-minute staleness auto-refresh, ordered oldest-checked first.
 */
export function selectIntentsForStaleRefresh(
  intents: readonly SavedShoppingIntent[],
  options?: ShoppingIntentStaleSelectOptions
): SavedShoppingIntent[] {
  if (options?.isVisible === false || options?.isInFlight === true) {
    return [];
  }
  if (!Array.isArray(intents) || intents.length === 0) {
    return [];
  }

  const maxBatch =
    typeof options?.maxBatch === 'number' &&
    Number.isInteger(options.maxBatch) &&
    options.maxBatch >= 1 &&
    options.maxBatch <= MAX_BATCH_CHECK_SHOPPING_INTENTS
      ? options.maxBatch
      : MAX_BATCH_CHECK_SHOPPING_INTENTS;

  const candidates: Array<{
    readonly item: SavedShoppingIntent;
    readonly checkedMs: number;
    readonly index: number;
  }> = [];
  const seenIds = new Set<string>();

  const inspectLimit = Math.min(intents.length, MAX_SAVED_SHOPPING_INTENTS);
  for (let i = 0; i < inspectLimit; i += 1) {
    const item = intents[i];
    if (!item || !isSafeDeltaKey(item.id) || seenIds.has(item.id)) continue;
    seenIds.add(item.id);
    if (!shouldAutoRefreshIntent(item, options)) continue;
    const checkedIso = sanitizeOptionalIso(item.lastCheckedAt);
    const checkedMs = checkedIso
      ? Date.parse(checkedIso)
      : Number.NEGATIVE_INFINITY;
    candidates.push({
      item,
      checkedMs: Number.isFinite(checkedMs)
        ? checkedMs
        : Number.NEGATIVE_INFINITY,
      index: i,
    });
  }

  candidates.sort((a, b) => {
    if (a.checkedMs !== b.checkedMs) {
      return a.checkedMs - b.checkedMs;
    }
    return a.index - b.index;
  });

  return candidates.slice(0, maxBatch).map((entry) => entry.item);
}

/**
 * Stateful, zero-polling visibility/focus auto-refresh coordinator for
 * `/watchlist`. Deduplicates concurrent mount/visibility/focus triggers,
 * throttles rapid retries after transient errors, and aborts unsettled requests
 * cleanly on dispose (including React StrictMode double-mount).
 */
export function createShoppingIntentVisibilityRefreshController(
  options: ShoppingIntentVisibilityRefreshControllerOptions
): ShoppingIntentVisibilityRefreshController {
  const safeStaleAfterMs =
    typeof options.staleAfterMs === 'number' &&
    Number.isFinite(options.staleAfterMs) &&
    options.staleAfterMs >= 0
      ? options.staleAfterMs
      : SHOPPING_INTENT_STALE_REFRESH_MS;
  const safeAttemptCooldownMs =
    typeof options.attemptCooldownMs === 'number' &&
    Number.isFinite(options.attemptCooldownMs) &&
    options.attemptCooldownMs >= 0
      ? options.attemptCooldownMs
      : DEFAULT_VISIBILITY_REFRESH_COOLDOWN_MS;
  const safeMaxAutoRefreshes =
    typeof options.maxAutoRefreshesPerSession === 'number' &&
    Number.isFinite(options.maxAutoRefreshesPerSession) &&
    options.maxAutoRefreshesPerSession >= 0
      ? Math.floor(options.maxAutoRefreshesPerSession)
      : MAX_AUTO_REFRESHES_PER_SESSION;
  const counterRef = options.sessionRefreshCountRef ?? { current: 0 };
  const readSessionCount = (): number =>
    typeof counterRef.current === 'number' &&
    Number.isFinite(counterRef.current) &&
    counterRef.current >= 0
      ? Math.floor(counterRef.current)
      : 0;

  let disposed = false;
  let localInFlight = false;
  let settled = true;
  let countedCurrentAttempt = false;
  let activeController: AbortController | null = null;
  let lastAttemptMs: number | null = null;

  const maybeTrigger = (): boolean => {
    if (disposed) return false;
    if (readSessionCount() >= safeMaxAutoRefreshes) {
      return false;
    }

    const isVisible = options.getIsVisible ? options.getIsVisible() : true;
    if (!isVisible) return false;

    if (localInFlight || options.getIsInFlight()) {
      return false;
    }

    const nowMs = options.getNowMs ? options.getNowMs() : Date.now();
    if (
      lastAttemptMs !== null &&
      safeAttemptCooldownMs > 0 &&
      nowMs - lastAttemptMs < safeAttemptCooldownMs
    ) {
      return false;
    }

    const sourceIntents = options.getSourceIntents();
    const staleBatch = selectIntentsForStaleRefresh(sourceIntents, {
      nowMs,
      staleAfterMs: safeStaleAfterMs,
      isVisible: true,
      isInFlight: false,
      maxBatch: options.maxBatch,
    });
    if (staleBatch.length === 0) {
      return false;
    }

    localInFlight = true;
    settled = false;
    countedCurrentAttempt = false;
    lastAttemptMs = nowMs;

    let startedController: AbortController | null = null;
    try {
      startedController = options.startCheck(staleBatch, () => {
        settled = true;
        localInFlight = false;
        activeController = null;
        countedCurrentAttempt = false;
      });
    } catch {
      localInFlight = false;
      settled = true;
      activeController = null;
      countedCurrentAttempt = false;
      return false;
    }

    if (!startedController) {
      localInFlight = false;
      settled = true;
      activeController = null;
      countedCurrentAttempt = false;
      return false;
    }

    counterRef.current = readSessionCount() + 1;
    countedCurrentAttempt = !settled;
    if (!settled) {
      activeController = startedController;
    }
    return true;
  };

  const dispose = (): void => {
    disposed = true;
    if (!settled && activeController) {
      const abortedByDispose = !activeController.signal.aborted;
      activeController.abort();
      if (abortedByDispose) {
        lastAttemptMs = null;
        if (countedCurrentAttempt) {
          counterRef.current = Math.max(0, readSessionCount() - 1);
          countedCurrentAttempt = false;
        }
      }
    }
    localInFlight = false;
    settled = true;
    activeController = null;
    countedCurrentAttempt = false;
  };

  return { maybeTrigger, dispose, getAutoRefreshCount: readSessionCount };
}
