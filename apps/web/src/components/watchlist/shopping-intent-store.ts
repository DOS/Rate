'use client';

import {
  MAX_VALID_VND_PRICE,
  isCanonicalCategorySlug,
  isOrganizationCategorySlug,
  isPlaceCategorySlug,
  type CanonicalCategorySlug,
} from '@/lib/rate-domain-shell';
import { roundScore } from '@/lib/rating-display';
import type {
  SavedShoppingIntent,
  ShoppingIntentCriteria,
  ShoppingIntentDiffSummary,
  ShoppingIntentMatchItem,
} from '@/lib/shopping-intent-types';

export const SHOPPING_INTENT_STORAGE_KEY = 'rate_shopping_intents_v1';
export const SHOPPING_INTENT_EVENT_NAME = 'rate:shopping-intents:change';
export const MAX_SAVED_SHOPPING_INTENTS = 20;
export const MAX_SHOPPING_INTENT_QUERY_LENGTH = 300;
export const MAX_SHOPPING_INTENT_BRANDS = 5;
export const MAX_SHOPPING_INTENT_KEYWORDS = 8;
export const MAX_BATCH_CHECK_SHOPPING_INTENTS = 5;
export const SHOPPING_INTENT_AUTO_CHECK_COOLDOWN_MS = 15 * 60 * 1000;
export const MAX_LAST_SEEN_PRODUCTS_PER_INTENT = 32;
export const MIN_RAM_GB = 1;
export const MAX_RAM_GB = 2048;
export const MIN_STORAGE_GB = 1;
export const MAX_STORAGE_GB = 65536;

const CONTROL_CHAR_RE = /\p{Cc}+/gu;
const HAS_LONE_SURROGATE_RE =
  /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;
const LONE_SURROGATE_GLOBAL_RE =
  /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g;
const ARRAY_INDEX_RE = /^(?:0|[1-9]\d*)$/;
const SAFE_INTENT_ID_RE = /^[a-zA-Z0-9._:-]{1,64}$/;
const SAFE_PRODUCT_ID_RE = /^[a-zA-Z0-9._:-]{1,96}$/;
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

const MAX_STORAGE_BYTES = 131_072;
const MAX_JSON_DEPTH = 24;
const MAX_INSPECTED_ARRAY_ITEMS = 200;

function normalizeZero(value: number): number {
  return Object.is(value, -0) ? 0 : value;
}

function safeIsArray(value: unknown): value is readonly unknown[] {
  try {
    return Array.isArray(value);
  } catch {
    return false;
  }
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== 'object' || safeIsArray(value)) {
    return false;
  }
  try {
    const proto = Object.getPrototypeOf(value);
    return proto === Object.prototype || proto === null;
  } catch {
    return false;
  }
}

function ownProp(obj: Record<string, unknown>, key: string): unknown {
  if (UNSAFE_KEYS.has(key.toLowerCase())) return undefined;
  try {
    return Object.hasOwn(obj, key) ? obj[key] : undefined;
  } catch {
    return undefined;
  }
}

function setOwnProperty<T extends object>(
  target: T,
  key: PropertyKey,
  value: unknown
): void {
  const desc = Object.create(null) as PropertyDescriptor;
  desc.value = value;
  desc.writable = true;
  desc.enumerable = true;
  desc.configurable = true;
  Object.defineProperty(target, key, desc);
}

function appendItem<T>(list: T[], item: T): void {
  setOwnProperty(list, list.length, item);
}

function sanitizeLoneSurrogates(value: string): string {
  if (!HAS_LONE_SURROGATE_RE.test(value)) return value;
  return value.replace(LONE_SURROGATE_GLOBAL_RE, '');
}

function sliceUtf16Safe(value: string, maxLen: number): string {
  if (typeof maxLen !== 'number' || !Number.isFinite(maxLen) || maxLen <= 0) {
    return '';
  }
  const limit = Math.floor(maxLen);
  if (value.length <= limit) return value;
  let end = limit;
  const lastCode = value.charCodeAt(end - 1);
  if (lastCode >= 0xd800 && lastCode <= 0xdbff) {
    end -= 1;
  }
  return end > 0 ? value.slice(0, end) : '';
}

function cleanBoundedText(raw: unknown, maxLen: number): string {
  if (typeof raw !== 'string') return '';
  const safe = sanitizeLoneSurrogates(raw)
    .replace(CONTROL_CHAR_RE, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!safe) return '';
  return sliceUtf16Safe(safe, maxLen).trim();
}

function iterateDenseOwnArray(
  items: unknown,
  maxItems: number,
  visitor: (entry: unknown) => void
): void {
  if (!safeIsArray(items)) return;
  let len = 0;
  try {
    const rawLen = items.length;
    if (
      typeof rawLen !== 'number' ||
      !Number.isSafeInteger(rawLen) ||
      rawLen <= 0
    ) {
      return;
    }
    len = rawLen;
  } catch {
    return;
  }
  let keys: string[];
  try {
    keys = Object.keys(items);
  } catch {
    return;
  }
  const indices: number[] = [];
  for (let i = 0; i < keys.length; i += 1) {
    const key = keys[i];
    if (typeof key !== 'string' || !ARRAY_INDEX_RE.test(key)) continue;
    const idx = Number.parseInt(key, 10);
    if (Number.isSafeInteger(idx) && idx >= 0 && idx < len) {
      appendItem(indices, idx);
    }
  }
  indices.sort((a, b) => a - b);
  const limit = Math.min(indices.length, maxItems);
  for (let i = 0; i < limit; i += 1) {
    const idx = indices[i];
    if (idx === undefined) continue;
    let entry: unknown;
    try {
      if (!Object.hasOwn(items, idx)) continue;
      entry = items[idx];
    } catch {
      continue;
    }
    visitor(entry);
  }
}

function isSafeJsonDepth(raw: string, maxDepth: number): boolean {
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let i = 0; i < raw.length; i += 1) {
    const code = raw.charCodeAt(i);
    if (inString) {
      if (escaped) {
        escaped = false;
      } else if (code === 0x5c) {
        escaped = true;
      } else if (code === 0x22) {
        inString = false;
      }
      continue;
    }
    if (code === 0x22) {
      inString = true;
    } else if (code === 0x5b || code === 0x7b) {
      depth += 1;
      if (depth > maxDepth) return false;
    } else if (code === 0x5d || code === 0x7d) {
      depth = depth > 0 ? depth - 1 : 0;
    }
  }
  return true;
}

function parseSafeJsonArray(raw: unknown): readonly unknown[] | null {
  if (
    typeof raw !== 'string' ||
    raw.length === 0 ||
    raw.length > MAX_STORAGE_BYTES
  ) {
    return null;
  }
  if (!isSafeJsonDepth(raw, MAX_JSON_DEPTH)) {
    return null;
  }
  try {
    const parsed: unknown = JSON.parse(raw, (key, value) => {
      if (UNSAFE_KEYS.has(key.toLowerCase())) {
        return undefined;
      }
      return value;
    });
    return safeIsArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function parseOptionalBoundedInt(
  raw: unknown,
  min: number,
  max: number
): number | null {
  if (raw === null || raw === undefined) return null;
  if (typeof raw !== 'number' || !Number.isFinite(raw)) return null;
  const rounded = Math.round(raw);
  if (rounded < min || rounded > max) return null;
  return normalizeZero(rounded);
}

function parseOptionalStars5(raw: unknown): number | null {
  if (raw === null || raw === undefined) return null;
  if (typeof raw !== 'number' || !Number.isFinite(raw)) return null;
  if (raw < 0.1 || raw > 5) return null;
  const rounded = roundScore(raw, 1);
  return rounded >= 0.1 && rounded <= 5 ? normalizeZero(rounded) : null;
}

function sanitizeRetailCategorySlug(
  raw: unknown
): CanonicalCategorySlug | null {
  if (raw === null || raw === undefined || raw === '') return null;
  const cleaned = cleanBoundedText(raw, 64).toLowerCase();
  if (!cleaned || !isCanonicalCategorySlug(cleaned)) return null;
  if (isPlaceCategorySlug(cleaned) || isOrganizationCategorySlug(cleaned)) {
    return null;
  }
  return cleaned;
}

function sanitizeTokenList(
  raw: unknown,
  maxItems: number,
  maxTokenLen: number,
  preserveCase: boolean
): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  iterateDenseOwnArray(raw, MAX_INSPECTED_ARRAY_ITEMS, (entry) => {
    if (out.length >= maxItems) return;
    const token = cleanBoundedText(entry, maxTokenLen);
    if (!token || UNSAFE_KEYS.has(token.toLowerCase())) return;
    const normalized = preserveCase ? token : token.toLowerCase();
    const dedupeKey = token.toLowerCase();
    if (seen.has(dedupeKey)) return;
    seen.add(dedupeKey);
    appendItem(out, normalized);
  });
  return out;
}

export function sanitizeShoppingIntentCriteriaClient(
  raw: unknown
): ShoppingIntentCriteria | null {
  if (!isPlainRecord(raw)) return null;
  const categorySlug = sanitizeRetailCategorySlug(ownProp(raw, 'categorySlug'));
  let minPriceVnd = parseOptionalBoundedInt(
    ownProp(raw, 'minPriceVnd'),
    1_000,
    MAX_VALID_VND_PRICE
  );
  let maxPriceVnd = parseOptionalBoundedInt(
    ownProp(raw, 'maxPriceVnd'),
    1_000,
    MAX_VALID_VND_PRICE
  );
  if (
    minPriceVnd !== null &&
    maxPriceVnd !== null &&
    minPriceVnd > maxPriceVnd
  ) {
    const swap = minPriceVnd;
    minPriceVnd = maxPriceVnd;
    maxPriceVnd = swap;
  }
  const minRamGb = parseOptionalBoundedInt(
    ownProp(raw, 'minRamGb'),
    MIN_RAM_GB,
    MAX_RAM_GB
  );
  const minStorageGb = parseOptionalBoundedInt(
    ownProp(raw, 'minStorageGb'),
    MIN_STORAGE_GB,
    MAX_STORAGE_GB
  );
  const brands = sanitizeTokenList(
    ownProp(raw, 'brands'),
    MAX_SHOPPING_INTENT_BRANDS,
    40,
    true
  );
  const trustedMerchantsOnly = ownProp(raw, 'trustedMerchantsOnly') === true;
  const genuineDealsOnly = ownProp(raw, 'genuineDealsOnly') === true;
  const minStars5 = parseOptionalStars5(ownProp(raw, 'minStars5'));
  const keywords = sanitizeTokenList(
    ownProp(raw, 'keywords'),
    MAX_SHOPPING_INTENT_KEYWORDS,
    40,
    false
  );

  return {
    categorySlug,
    minPriceVnd,
    maxPriceVnd,
    minRamGb,
    minStorageGb,
    brands,
    trustedMerchantsOnly,
    genuineDealsOnly,
    minStars5,
    keywords,
  };
}

export function hasActiveShoppingIntentCriteria(
  criteria: ShoppingIntentCriteria
): boolean {
  return (
    criteria.categorySlug !== null ||
    criteria.minPriceVnd !== null ||
    criteria.maxPriceVnd !== null ||
    criteria.minRamGb !== null ||
    criteria.minStorageGb !== null ||
    criteria.brands.length > 0 ||
    criteria.trustedMerchantsOnly ||
    criteria.genuineDealsOnly ||
    criteria.minStars5 !== null ||
    criteria.keywords.length > 0
  );
}

export function buildCriteriaSignature(
  criteria: ShoppingIntentCriteria
): string {
  return JSON.stringify([
    criteria.categorySlug,
    criteria.minPriceVnd,
    criteria.maxPriceVnd,
    criteria.minRamGb,
    criteria.minStorageGb,
    [...criteria.brands].map((b) => b.toLowerCase()).sort(),
    criteria.trustedMerchantsOnly,
    criteria.genuineDealsOnly,
    criteria.minStars5,
    [...criteria.keywords].sort(),
  ]);
}

function sanitizeIsoString(raw: unknown, fallback: string): string {
  const cleaned = cleanBoundedText(raw, 64);
  if (!cleaned) return fallback;
  const ms = Date.parse(cleaned);
  return Number.isFinite(ms) ? new Date(ms).toISOString() : fallback;
}

function sanitizeOptionalIsoString(raw: unknown): string | null {
  if (raw === null || raw === undefined || raw === '') return null;
  const cleaned = cleanBoundedText(raw, 64);
  if (!cleaned) return null;
  const ms = Date.parse(cleaned);
  return Number.isFinite(ms) ? new Date(ms).toISOString() : null;
}

function isSafeProductIdKey(raw: string): boolean {
  return SAFE_PRODUCT_ID_RE.test(raw) && !UNSAFE_KEYS.has(raw.toLowerCase());
}

export function sanitizeLastSeenPricesMap(
  raw: unknown
): Record<string, number> {
  const out: Record<string, number> = {};
  if (!isPlainRecord(raw)) return out;
  let keys: string[];
  try {
    keys = Object.keys(raw);
  } catch {
    return out;
  }
  let written = 0;
  for (
    let i = 0;
    i < keys.length && written < MAX_LAST_SEEN_PRODUCTS_PER_INTENT;
    i += 1
  ) {
    const rawKey = keys[i];
    if (typeof rawKey !== 'string') continue;
    const productId = cleanBoundedText(rawKey, 96);
    if (!productId || productId !== rawKey || !isSafeProductIdKey(productId)) {
      continue;
    }
    const rawVal = ownProp(raw, productId);
    const priceVnd = parseOptionalBoundedInt(rawVal, 1, MAX_VALID_VND_PRICE);
    if (priceVnd === null) continue;
    setOwnProperty(out, productId, priceVnd);
    written += 1;
  }
  return out;
}

export function buildShoppingIntentPricesSnapshot(
  matches: readonly ShoppingIntentMatchItem[]
): Record<string, number> {
  const snapshot: Record<string, number> = {};
  let written = 0;
  iterateDenseOwnArray(matches, MAX_INSPECTED_ARRAY_ITEMS, (entry) => {
    if (!isPlainRecord(entry)) return;
    const productId = cleanBoundedText(ownProp(entry, 'masterProductId'), 96);
    if (!productId || !isSafeProductIdKey(productId)) return;
    const priceVnd = parseOptionalBoundedInt(
      ownProp(entry, 'lowestVerifiedPriceVnd'),
      1,
      MAX_VALID_VND_PRICE
    );
    if (priceVnd === null) return;
    if (Object.hasOwn(snapshot, productId)) {
      const existing = snapshot[productId];
      if (typeof existing === 'number' && priceVnd < existing) {
        setOwnProperty(snapshot, productId, priceVnd);
      }
      return;
    }
    if (written >= MAX_LAST_SEEN_PRODUCTS_PER_INTENT) return;
    setOwnProperty(snapshot, productId, priceVnd);
    written += 1;
  });
  return snapshot;
}

export function mergeShoppingIntentPricesSnapshot(
  baselineInput: unknown,
  currentSnapshotInput: unknown
): Record<string, number> {
  const currentSnapshot = sanitizeLastSeenPricesMap(currentSnapshotInput);
  const baseline = sanitizeLastSeenPricesMap(baselineInput);
  const merged: Record<string, number> = {};
  let written = 0;

  const currentIds = Object.keys(currentSnapshot);
  for (let i = 0; i < currentIds.length; i += 1) {
    if (written >= MAX_LAST_SEEN_PRODUCTS_PER_INTENT) break;
    const productId = currentIds[i];
    if (
      typeof productId !== 'string' ||
      !isSafeProductIdKey(productId) ||
      !Object.hasOwn(currentSnapshot, productId)
    ) {
      continue;
    }
    setOwnProperty(merged, productId, currentSnapshot[productId]!);
    written += 1;
  }

  const baselineIds = Object.keys(baseline);
  for (let i = 0; i < baselineIds.length; i += 1) {
    if (written >= MAX_LAST_SEEN_PRODUCTS_PER_INTENT) break;
    const productId = baselineIds[i];
    if (
      typeof productId !== 'string' ||
      !isSafeProductIdKey(productId) ||
      !Object.hasOwn(baseline, productId) ||
      Object.hasOwn(merged, productId)
    ) {
      continue;
    }
    setOwnProperty(merged, productId, baseline[productId]!);
    written += 1;
  }

  return merged;
}

/**
 * Computes new matches and verified price drops for a batch-checked intent
 * relative to its sanitized `lastSeenPricesByProductId` baseline, immune to
 * `__proto__`, `constructor`, `prototype`, and inherited `Object.prototype` keys.
 * Merges new match prices onto the historical baseline (up to 32 products) so
 * products temporarily leaving the top-N are not falsely re-flagged as new.
 */
export function diffShoppingIntentMatches(
  lastSeenPricesByProductId: unknown,
  matches: readonly ShoppingIntentMatchItem[]
): ShoppingIntentDiffSummary {
  const baseline = sanitizeLastSeenPricesMap(lastSeenPricesByProductId);
  const currentPricesByProductId = buildShoppingIntentPricesSnapshot(matches);
  const nextPricesByProductId = mergeShoppingIntentPricesSnapshot(
    baseline,
    currentPricesByProductId
  );
  const newMatchProductIds: string[] = [];
  const priceDropsByProductId: Record<string, number> = {};

  const currentProductIds = Object.keys(currentPricesByProductId);
  for (let i = 0; i < currentProductIds.length; i += 1) {
    const productId = currentProductIds[i];
    if (
      typeof productId !== 'string' ||
      !isSafeProductIdKey(productId) ||
      !Object.hasOwn(currentPricesByProductId, productId)
    ) {
      continue;
    }
    const currentPrice = currentPricesByProductId[productId];
    if (typeof currentPrice !== 'number' || !Number.isFinite(currentPrice)) {
      continue;
    }
    if (!Object.hasOwn(baseline, productId)) {
      appendItem(newMatchProductIds, productId);
      continue;
    }
    const previousPrice = baseline[productId];
    if (
      typeof previousPrice === 'number' &&
      Number.isFinite(previousPrice) &&
      currentPrice < previousPrice
    ) {
      setOwnProperty(
        priceDropsByProductId,
        productId,
        normalizeZero(previousPrice - currentPrice)
      );
    }
  }

  return {
    newMatchesCount: newMatchProductIds.length,
    newPriceDropsCount: Object.keys(priceDropsByProductId).length,
    newMatchProductIds,
    priceDropsByProductId,
    nextPricesByProductId,
  };
}

export function isShoppingIntentCheckStale(
  intent: SavedShoppingIntent,
  nowMs = Date.now(),
  cooldownMs = SHOPPING_INTENT_AUTO_CHECK_COOLDOWN_MS
): boolean {
  if (!isPlainRecord(intent)) return false;
  const rawLastCheckedAt = ownProp(intent, 'lastCheckedAt');
  const sanitizedIso = sanitizeOptionalIsoString(rawLastCheckedAt);
  if (!sanitizedIso) return true;
  const checkedMs = Date.parse(sanitizedIso);
  if (!Number.isFinite(checkedMs)) return true;
  const safeNowMs =
    typeof nowMs === 'number' && Number.isFinite(nowMs) ? nowMs : Date.now();
  const safeCooldownMs =
    typeof cooldownMs === 'number' &&
    Number.isFinite(cooldownMs) &&
    cooldownMs >= 0
      ? cooldownMs
      : SHOPPING_INTENT_AUTO_CHECK_COOLDOWN_MS;
  return safeNowMs - checkedMs > safeCooldownMs;
}

export function selectIntentsForBackgroundCheck(
  intents: readonly SavedShoppingIntent[],
  options?: {
    readonly nowMs?: number;
    readonly cooldownMs?: number;
    readonly forceAll?: boolean;
    readonly includePaused?: boolean;
    readonly maxBatch?: number;
  }
): SavedShoppingIntent[] {
  const safeNowMs =
    typeof options?.nowMs === 'number' && Number.isFinite(options.nowMs)
      ? options.nowMs
      : Date.now();
  const safeCooldownMs =
    typeof options?.cooldownMs === 'number' &&
    Number.isFinite(options.cooldownMs) &&
    options.cooldownMs >= 0
      ? options.cooldownMs
      : SHOPPING_INTENT_AUTO_CHECK_COOLDOWN_MS;
  const forceAll = options?.forceAll === true;
  const includePaused = options?.includePaused === true;
  const maxBatch =
    typeof options?.maxBatch === 'number' &&
    Number.isInteger(options.maxBatch) &&
    options.maxBatch >= 1 &&
    options.maxBatch <= MAX_BATCH_CHECK_SHOPPING_INTENTS
      ? options.maxBatch
      : MAX_BATCH_CHECK_SHOPPING_INTENTS;

  const candidates: Array<{
    readonly item: SavedShoppingIntent;
    readonly enabledRank: number;
    readonly checkedMs: number;
    readonly index: number;
  }> = [];
  const seenIds = new Set<string>();
  let idx = 0;

  iterateDenseOwnArray(intents, MAX_SAVED_SHOPPING_INTENTS, (entry) => {
    const item = sanitizeSavedIntentRecord(entry);
    if (!item || seenIds.has(item.id)) return;
    seenIds.add(item.id);
    if (!includePaused && item.paused === true) {
      idx += 1;
      return;
    }
    const enabled = item.alertsEnabled !== false;
    if (!forceAll) {
      if (
        !enabled ||
        !isShoppingIntentCheckStale(item, safeNowMs, safeCooldownMs)
      ) {
        idx += 1;
        return;
      }
    }
    const checkedMs = item.lastCheckedAt
      ? Date.parse(item.lastCheckedAt)
      : Number.NEGATIVE_INFINITY;
    appendItem(candidates, {
      item,
      enabledRank: enabled ? 0 : 1,
      checkedMs: Number.isFinite(checkedMs)
        ? checkedMs
        : Number.NEGATIVE_INFINITY,
      index: idx,
    });
    idx += 1;
  });

  candidates.sort((a, b) => {
    if (!forceAll && a.enabledRank !== b.enabledRank) {
      return a.enabledRank - b.enabledRank;
    }
    if (a.checkedMs !== b.checkedMs) {
      return a.checkedMs - b.checkedMs;
    }
    return a.index - b.index;
  });

  return candidates.slice(0, maxBatch).map((c) => c.item);
}

export function selectAllIntentsForManualCheck(
  intents: readonly SavedShoppingIntent[],
  options?: {
    readonly includePaused?: boolean;
  }
): SavedShoppingIntent[] {
  const includePaused = options?.includePaused === true;
  const candidates: Array<{
    readonly item: SavedShoppingIntent;
    readonly checkedMs: number;
    readonly index: number;
  }> = [];
  const seenIds = new Set<string>();
  let idx = 0;

  iterateDenseOwnArray(intents, MAX_SAVED_SHOPPING_INTENTS, (entry) => {
    const item = sanitizeSavedIntentRecord(entry);
    if (!item || seenIds.has(item.id)) return;
    seenIds.add(item.id);
    if (!includePaused && item.paused === true) {
      idx += 1;
      return;
    }
    const checkedMs = item.lastCheckedAt
      ? Date.parse(item.lastCheckedAt)
      : Number.NEGATIVE_INFINITY;
    appendItem(candidates, {
      item,
      checkedMs: Number.isFinite(checkedMs)
        ? checkedMs
        : Number.NEGATIVE_INFINITY,
      index: idx,
    });
    idx += 1;
  });

  candidates.sort((a, b) => {
    if (a.checkedMs !== b.checkedMs) {
      return a.checkedMs - b.checkedMs;
    }
    return a.index - b.index;
  });

  return candidates.map((c) => c.item);
}

export function countPausedShoppingIntents(
  intents: readonly SavedShoppingIntent[]
): number {
  const seenIds = new Set<string>();
  let pausedCount = 0;
  iterateDenseOwnArray(intents, MAX_SAVED_SHOPPING_INTENTS, (entry) => {
    const item = sanitizeSavedIntentRecord(entry);
    if (!item || seenIds.has(item.id)) return;
    seenIds.add(item.id);
    if (item.paused === true) {
      pausedCount += 1;
    }
  });
  return pausedCount;
}

function sanitizeSavedIntentRecord(raw: unknown): SavedShoppingIntent | null {
  if (!isPlainRecord(raw)) return null;
  const rawId = cleanBoundedText(ownProp(raw, 'id'), 64);
  if (
    !rawId ||
    !SAFE_INTENT_ID_RE.test(rawId) ||
    UNSAFE_KEYS.has(rawId.toLowerCase())
  ) {
    return null;
  }
  const query = cleanBoundedText(
    ownProp(raw, 'query'),
    MAX_SHOPPING_INTENT_QUERY_LENGTH
  );
  if (!query) return null;
  const criteria = sanitizeShoppingIntentCriteriaClient(
    ownProp(raw, 'criteria')
  );
  if (!criteria || !hasActiveShoppingIntentCriteria(criteria)) return null;
  const fallbackIso = '2026-01-01T00:00:00.000Z';
  const createdAt = sanitizeIsoString(ownProp(raw, 'createdAt'), fallbackIso);
  const updatedAt = sanitizeIsoString(ownProp(raw, 'updatedAt'), createdAt);
  const rawSync = ownProp(raw, 'syncState');
  const syncState: 'local_only' | 'synced' =
    rawSync === 'synced' ? 'synced' : 'local_only';
  const rawAlertsEnabled = ownProp(raw, 'alertsEnabled');
  const alertsEnabled =
    typeof rawAlertsEnabled === 'boolean' ? rawAlertsEnabled : true;
  const paused = ownProp(raw, 'paused') === true;
  const lastCheckedAt = sanitizeOptionalIsoString(
    ownProp(raw, 'lastCheckedAt')
  );
  const primaryLastSeenPrices = sanitizeLastSeenPricesMap(
    ownProp(raw, 'lastSeenPricesByProductId')
  );
  const lastSeenPricesByProductId =
    Object.keys(primaryLastSeenPrices).length > 0
      ? primaryLastSeenPrices
      : sanitizeLastSeenPricesMap(ownProp(raw, 'lastBestPrices'));
  return {
    id: rawId,
    query,
    criteria,
    createdAt,
    updatedAt,
    syncState,
    alertsEnabled,
    paused,
    lastCheckedAt,
    lastSeenPricesByProductId,
  };
}

let fallbackIntentSeq = 0;

function generateIntentId(): string {
  try {
    if (
      typeof crypto !== 'undefined' &&
      typeof crypto.randomUUID === 'function'
    ) {
      return `intent-${crypto.randomUUID().slice(0, 12)}`;
    }
    if (
      typeof crypto !== 'undefined' &&
      typeof crypto.getRandomValues === 'function'
    ) {
      const bytes = new Uint8Array(6);
      crypto.getRandomValues(bytes);
      let hex = '';
      for (let i = 0; i < bytes.length; i += 1) {
        hex += bytes[i]!.toString(16).padStart(2, '0');
      }
      return `intent-${hex}`;
    }
  } catch {
    // Fall back to deterministic timestamp and monotonic sequence counter.
  }
  fallbackIntentSeq += 1;
  return `intent-${Date.now().toString(36)}-${fallbackIntentSeq.toString(36)}`;
}

function readLocalStorageRaw(): string | null {
  try {
    if (typeof window === 'undefined' || !window.localStorage) return null;
    return window.localStorage.getItem(SHOPPING_INTENT_STORAGE_KEY);
  } catch {
    return null;
  }
}

export interface ShoppingIntentStorageWriteResult {
  readonly persisted: boolean;
  readonly items: SavedShoppingIntent[];
  readonly storageReadable?: boolean;
}

function writeLocalStorageList(list: readonly SavedShoppingIntent[]): boolean {
  let persisted = false;
  try {
    if (typeof window === 'undefined' || !window.localStorage) return false;
    window.localStorage.setItem(
      SHOPPING_INTENT_STORAGE_KEY,
      JSON.stringify(list)
    );
    persisted = true;
  } catch {
    return false;
  }
  try {
    if (
      typeof window !== 'undefined' &&
      typeof window.dispatchEvent === 'function' &&
      typeof CustomEvent === 'function'
    ) {
      window.dispatchEvent(new CustomEvent(SHOPPING_INTENT_EVENT_NAME));
    }
  } catch {
    // Ignore synthetic event dispatch errors after localStorage commit.
  }
  return persisted;
}

export function getSavedShoppingIntents(): SavedShoppingIntent[] {
  const raw = readLocalStorageRaw();
  const parsed = parseSafeJsonArray(raw);
  if (!parsed) return [];
  const out: SavedShoppingIntent[] = [];
  const seenIds = new Set<string>();
  iterateDenseOwnArray(parsed, MAX_INSPECTED_ARRAY_ITEMS, (entry) => {
    if (out.length >= MAX_SAVED_SHOPPING_INTENTS) return;
    const item = sanitizeSavedIntentRecord(entry);
    if (!item || seenIds.has(item.id)) return;
    seenIds.add(item.id);
    appendItem(out, item);
  });
  return out;
}

export function saveShoppingIntent(input: {
  readonly id?: string;
  readonly query: string;
  readonly criteria: ShoppingIntentCriteria;
  readonly alertsEnabled?: boolean;
  readonly paused?: boolean;
  readonly lastCheckedAt?: string | null;
  readonly lastSeenPricesByProductId?: Readonly<Record<string, number>> | null;
}): ShoppingIntentStorageWriteResult {
  if (!isPlainRecord(input)) {
    return { persisted: false, items: getSavedShoppingIntents() };
  }
  const query = cleanBoundedText(
    ownProp(input, 'query'),
    MAX_SHOPPING_INTENT_QUERY_LENGTH
  );
  const criteria = sanitizeShoppingIntentCriteriaClient(
    ownProp(input, 'criteria')
  );
  if (!query || !criteria || !hasActiveShoppingIntentCriteria(criteria)) {
    return { persisted: false, items: getSavedShoppingIntents() };
  }

  const nowIso = new Date().toISOString();
  const current = getSavedShoppingIntents();
  const explicitId = cleanBoundedText(ownProp(input, 'id'), 64);
  const safeExplicitId =
    explicitId &&
    SAFE_INTENT_ID_RE.test(explicitId) &&
    !UNSAFE_KEYS.has(explicitId.toLowerCase())
      ? explicitId
      : null;

  const sig = buildCriteriaSignature(criteria);
  const normQuery = query.toLowerCase();

  let existingMatch: SavedShoppingIntent | null = null;
  const remaining: SavedShoppingIntent[] = [];
  for (let i = 0; i < current.length; i += 1) {
    const entry = current[i]!;
    const sameId = safeExplicitId !== null && entry.id === safeExplicitId;
    const sameGoal =
      safeExplicitId === null &&
      entry.query.toLowerCase() === normQuery &&
      buildCriteriaSignature(entry.criteria) === sig;
    if (!existingMatch && (sameId || sameGoal)) {
      existingMatch = entry;
    } else {
      appendItem(remaining, entry);
    }
  }

  const criteriaUnchanged =
    existingMatch !== null &&
    buildCriteriaSignature(existingMatch.criteria) === sig;

  const rawAlertsEnabled = ownProp(input, 'alertsEnabled');
  const alertsEnabled =
    typeof rawAlertsEnabled === 'boolean'
      ? rawAlertsEnabled
      : (existingMatch?.alertsEnabled ?? true);

  const rawPaused = ownProp(input, 'paused');
  const paused =
    typeof rawPaused === 'boolean'
      ? rawPaused
      : (existingMatch?.paused ?? false);

  const rawLastCheckedAt = ownProp(input, 'lastCheckedAt');
  const lastCheckedAt =
    rawLastCheckedAt === null
      ? null
      : rawLastCheckedAt !== undefined
        ? sanitizeOptionalIsoString(rawLastCheckedAt)
        : criteriaUnchanged
          ? (existingMatch?.lastCheckedAt ?? null)
          : null;

  const rawLastSeen = ownProp(input, 'lastSeenPricesByProductId');
  const lastSeenPricesByProductId =
    rawLastSeen === null
      ? {}
      : rawLastSeen !== undefined
        ? sanitizeLastSeenPricesMap(rawLastSeen)
        : criteriaUnchanged
          ? sanitizeLastSeenPricesMap(existingMatch?.lastSeenPricesByProductId)
          : {};

  const saved: SavedShoppingIntent = {
    id: existingMatch?.id ?? safeExplicitId ?? generateIntentId(),
    query,
    criteria,
    createdAt: existingMatch?.createdAt ?? nowIso,
    updatedAt: nowIso,
    syncState: 'local_only',
    alertsEnabled,
    paused,
    lastCheckedAt,
    lastSeenPricesByProductId,
  };

  const next = [saved, ...remaining].slice(0, MAX_SAVED_SHOPPING_INTENTS);
  if (!writeLocalStorageList(next)) {
    return { persisted: false, items: current };
  }
  return { persisted: true, items: next };
}

export function setShoppingIntentAlertsEnabled(
  id: string,
  alertsEnabled: boolean
): ShoppingIntentStorageWriteResult {
  const cleanId = cleanBoundedText(id, 64);
  if (
    !cleanId ||
    !SAFE_INTENT_ID_RE.test(cleanId) ||
    UNSAFE_KEYS.has(cleanId.toLowerCase()) ||
    typeof alertsEnabled !== 'boolean'
  ) {
    return { persisted: false, items: getSavedShoppingIntents() };
  }
  const current = getSavedShoppingIntents();
  let changed = false;
  const nowIso = new Date().toISOString();
  const next = current.map((item) => {
    if (item.id !== cleanId) return item;
    if ((item.alertsEnabled ?? true) === alertsEnabled) return item;
    changed = true;
    return {
      ...item,
      alertsEnabled,
      updatedAt: nowIso,
    };
  });
  if (!changed) {
    const exists = current.some((item) => item.id === cleanId);
    return { persisted: exists, items: current };
  }
  if (!writeLocalStorageList(next)) {
    return { persisted: false, items: current };
  }
  return { persisted: true, items: next };
}

function sanitizeSavedIntentList(
  intents: readonly SavedShoppingIntent[]
): SavedShoppingIntent[] {
  const out: SavedShoppingIntent[] = [];
  const seenIds = new Set<string>();
  iterateDenseOwnArray(intents, MAX_SAVED_SHOPPING_INTENTS, (entry) => {
    const item = sanitizeSavedIntentRecord(entry);
    if (!item || seenIds.has(item.id)) return;
    seenIds.add(item.id);
    appendItem(out, item);
  });
  return out;
}

export function toggleSavedShoppingIntentPausedInList(
  intents: readonly SavedShoppingIntent[],
  id: string,
  nextPaused?: boolean,
  nowIso?: string
): {
  readonly changed: boolean;
  readonly found: boolean;
  readonly items: SavedShoppingIntent[];
} {
  const sanitized = sanitizeSavedIntentList(intents);
  const cleanId = cleanBoundedText(id, 64);
  if (
    !cleanId ||
    !SAFE_INTENT_ID_RE.test(cleanId) ||
    UNSAFE_KEYS.has(cleanId.toLowerCase())
  ) {
    return { changed: false, found: false, items: sanitized };
  }
  if (nextPaused !== undefined && typeof nextPaused !== 'boolean') {
    return { changed: false, found: false, items: sanitized };
  }
  const resolvedNow = sanitizeIsoString(nowIso, new Date().toISOString());
  let found = false;
  let changed = false;
  const next = sanitized.map((item) => {
    if (item.id !== cleanId) return item;
    found = true;
    const currentPaused = item.paused === true;
    const targetPaused =
      typeof nextPaused === 'boolean' ? nextPaused : !currentPaused;
    if (currentPaused === targetPaused) return item;
    changed = true;
    return {
      ...item,
      paused: targetPaused,
      updatedAt: resolvedNow,
    };
  });
  return { changed, found, items: changed ? next : sanitized };
}

export function setShoppingIntentPaused(
  id: string,
  paused: boolean
): ShoppingIntentStorageWriteResult {
  if (typeof paused !== 'boolean') {
    return { persisted: false, items: getSavedShoppingIntents() };
  }
  const current = getSavedShoppingIntents();
  const result = toggleSavedShoppingIntentPausedInList(current, id, paused);
  if (!result.found) {
    return { persisted: false, items: current };
  }
  if (!result.changed) {
    return { persisted: true, items: current };
  }
  if (!writeLocalStorageList(result.items)) {
    return { persisted: false, items: current };
  }
  return { persisted: true, items: result.items };
}

export function toggleShoppingIntentPaused(
  id: string
): ShoppingIntentStorageWriteResult {
  const current = getSavedShoppingIntents();
  const result = toggleSavedShoppingIntentPausedInList(current, id);
  if (!result.found) {
    return { persisted: false, items: current };
  }
  if (!result.changed) {
    return { persisted: true, items: current };
  }
  if (!writeLocalStorageList(result.items)) {
    return { persisted: false, items: current };
  }
  return { persisted: true, items: result.items };
}

export interface UpdateSavedShoppingIntentInput {
  readonly id: string;
  readonly query: string;
  readonly criteria: ShoppingIntentCriteria;
  readonly paused?: boolean;
  readonly alertsEnabled?: boolean;
  readonly lastCheckedAt?: string | null;
  readonly lastSeenPricesByProductId?: Readonly<Record<string, number>> | null;
  readonly updatedAt?: string;
}

export function updateSavedShoppingIntentInList(
  intents: readonly SavedShoppingIntent[],
  input: UpdateSavedShoppingIntentInput
): {
  readonly updated: boolean;
  readonly item: SavedShoppingIntent | null;
  readonly items: SavedShoppingIntent[];
} {
  const sanitized = sanitizeSavedIntentList(intents);
  if (!isPlainRecord(input)) {
    return { updated: false, item: null, items: sanitized };
  }
  const cleanId = cleanBoundedText(ownProp(input, 'id'), 64);
  if (
    !cleanId ||
    !SAFE_INTENT_ID_RE.test(cleanId) ||
    UNSAFE_KEYS.has(cleanId.toLowerCase())
  ) {
    return { updated: false, item: null, items: sanitized };
  }
  const query = cleanBoundedText(
    ownProp(input, 'query'),
    MAX_SHOPPING_INTENT_QUERY_LENGTH
  );
  const criteria = sanitizeShoppingIntentCriteriaClient(
    ownProp(input, 'criteria')
  );
  if (!query || !criteria || !hasActiveShoppingIntentCriteria(criteria)) {
    return { updated: false, item: null, items: sanitized };
  }

  const resolvedNow = sanitizeIsoString(
    ownProp(input, 'updatedAt'),
    new Date().toISOString()
  );
  const nextSig = buildCriteriaSignature(criteria);
  const rawPaused = ownProp(input, 'paused');
  const rawAlertsEnabled = ownProp(input, 'alertsEnabled');
  const rawLastCheckedAt = ownProp(input, 'lastCheckedAt');
  const rawLastSeen = ownProp(input, 'lastSeenPricesByProductId');

  let updatedItem: SavedShoppingIntent | null = null;
  const next = sanitized.map((existing) => {
    if (existing.id !== cleanId) return existing;
    const criteriaUnchanged =
      buildCriteriaSignature(existing.criteria) === nextSig;

    const paused =
      typeof rawPaused === 'boolean' ? rawPaused : existing.paused === true;
    const alertsEnabled =
      typeof rawAlertsEnabled === 'boolean'
        ? rawAlertsEnabled
        : existing.alertsEnabled !== false;
    const lastCheckedAt =
      rawLastCheckedAt === null
        ? null
        : rawLastCheckedAt !== undefined
          ? sanitizeOptionalIsoString(rawLastCheckedAt)
          : criteriaUnchanged
            ? (existing.lastCheckedAt ?? null)
            : null;
    const lastSeenPricesByProductId =
      rawLastSeen === null
        ? {}
        : rawLastSeen !== undefined
          ? sanitizeLastSeenPricesMap(rawLastSeen)
          : criteriaUnchanged
            ? sanitizeLastSeenPricesMap(existing.lastSeenPricesByProductId)
            : {};

    updatedItem = {
      id: existing.id,
      query,
      criteria,
      createdAt: existing.createdAt,
      updatedAt: resolvedNow,
      syncState: existing.syncState ?? 'local_only',
      alertsEnabled,
      paused,
      lastCheckedAt,
      lastSeenPricesByProductId,
    };
    return updatedItem;
  });

  if (!updatedItem) {
    return { updated: false, item: null, items: sanitized };
  }
  return { updated: true, item: updatedItem, items: next };
}

export function updateSavedShoppingIntent(
  input: UpdateSavedShoppingIntentInput
): ShoppingIntentStorageWriteResult & {
  readonly updatedItem: SavedShoppingIntent | null;
} {
  const current = getSavedShoppingIntents();
  const result = updateSavedShoppingIntentInList(current, input);
  if (!result.updated || !result.item) {
    return { persisted: false, items: current, updatedItem: null };
  }
  if (!writeLocalStorageList(result.items)) {
    return { persisted: false, items: current, updatedItem: null };
  }
  return { persisted: true, items: result.items, updatedItem: result.item };
}

export function recordShoppingIntentCheckSnapshots(
  updates: ReadonlyArray<{
    readonly id: string;
    readonly checkedAt?: string | null;
    readonly matches: readonly ShoppingIntentMatchItem[];
    readonly expectedCriteriaSignature?: string;
  }>
): ShoppingIntentStorageWriteResult {
  let storageReadable = false;
  try {
    if (typeof window !== 'undefined' && Boolean(window.localStorage)) {
      window.localStorage.getItem(SHOPPING_INTENT_STORAGE_KEY);
      storageReadable = true;
    }
  } catch {
    storageReadable = false;
  }
  if (!storageReadable) {
    return { persisted: false, storageReadable: false, items: [] };
  }

  const updatesById = new Map<
    string,
    {
      readonly checkedAt: string;
      readonly currentSnapshot: Record<string, number>;
      readonly expectedCriteriaSignature: string | null;
    }
  >();
  const nowIso = new Date().toISOString();
  iterateDenseOwnArray(updates, MAX_SAVED_SHOPPING_INTENTS, (entry) => {
    if (!isPlainRecord(entry)) return;
    const cleanId = cleanBoundedText(ownProp(entry, 'id'), 64);
    if (
      !cleanId ||
      !SAFE_INTENT_ID_RE.test(cleanId) ||
      UNSAFE_KEYS.has(cleanId.toLowerCase())
    ) {
      return;
    }
    const rawMatches = ownProp(entry, 'matches');
    if (!safeIsArray(rawMatches)) return;
    const checkedAt =
      sanitizeOptionalIsoString(ownProp(entry, 'checkedAt')) ?? nowIso;
    const rawExpectedSig = ownProp(entry, 'expectedCriteriaSignature');
    const expectedCriteriaSignature =
      typeof rawExpectedSig === 'string' && rawExpectedSig.length > 0
        ? rawExpectedSig
        : null;
    const currentSnapshot = buildShoppingIntentPricesSnapshot(
      rawMatches as readonly ShoppingIntentMatchItem[]
    );
    updatesById.set(cleanId, {
      checkedAt,
      currentSnapshot,
      expectedCriteriaSignature,
    });
  });

  const current = getSavedShoppingIntents();
  if (updatesById.size === 0 || current.length === 0) {
    return { persisted: false, storageReadable: true, items: current };
  }

  let matchedAny = false;
  const next = current.map((item) => {
    const patch = updatesById.get(item.id);
    if (!patch) return item;
    if (
      patch.expectedCriteriaSignature !== null &&
      buildCriteriaSignature(item.criteria) !== patch.expectedCriteriaSignature
    ) {
      return item;
    }
    matchedAny = true;
    return {
      ...item,
      lastCheckedAt: patch.checkedAt,
      lastSeenPricesByProductId: mergeShoppingIntentPricesSnapshot(
        item.lastSeenPricesByProductId,
        patch.currentSnapshot
      ),
    };
  });

  if (!matchedAny) {
    return { persisted: false, storageReadable: true, items: current };
  }
  if (!writeLocalStorageList(next)) {
    return { persisted: false, storageReadable: true, items: current };
  }
  return { persisted: true, storageReadable: true, items: next };
}

export function removeShoppingIntent(
  id: string
): ShoppingIntentStorageWriteResult {
  const cleanId = cleanBoundedText(id, 64);
  if (!cleanId) {
    return { persisted: false, items: getSavedShoppingIntents() };
  }
  let storageReadable = false;
  try {
    if (typeof window !== 'undefined' && Boolean(window.localStorage)) {
      window.localStorage.getItem(SHOPPING_INTENT_STORAGE_KEY);
      storageReadable = true;
    }
  } catch {
    storageReadable = false;
  }
  if (!storageReadable) {
    return { persisted: false, items: [] };
  }
  const current = getSavedShoppingIntents();
  const next = current.filter((item) => item.id !== cleanId);
  if (next.length === current.length) {
    return { persisted: true, items: current };
  }
  if (!writeLocalStorageList(next)) {
    return { persisted: false, items: current };
  }
  return { persisted: true, items: next };
}

export function subscribeShoppingIntents(listener: () => void): () => void {
  if (typeof window === 'undefined' || typeof listener !== 'function') {
    return () => {};
  }
  const onCustomChange = () => {
    listener();
  };
  const onStorage = (event: StorageEvent) => {
    if (!event.key || event.key === SHOPPING_INTENT_STORAGE_KEY) {
      listener();
    }
  };
  try {
    window.addEventListener(SHOPPING_INTENT_EVENT_NAME, onCustomChange);
    window.addEventListener('storage', onStorage);
  } catch {
    return () => {};
  }
  return () => {
    try {
      window.removeEventListener(SHOPPING_INTENT_EVENT_NAME, onCustomChange);
      window.removeEventListener('storage', onStorage);
    } catch {
      // Ignore cleanup errors.
    }
  };
}
