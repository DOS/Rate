'use client';

import {
  HAS_LONE_SURROGATE_RE,
  isPlainRecord,
  normalizeZero,
  parseSafeDecimalNumber,
  safeIsArray,
  sanitizeLoneSurrogates,
  sliceUtf16Safe,
} from '@/lib/client-guards';

/**
 * Lightweight, zero-domain-import Watchlist presence reader and subscriber
 * (DOS/Rate#4894).
 *
 * Kept strictly free of `@/lib/rate-domain-shell`, `@/lib/locale-format`, and
 * `./watchlist-store` so `WatchlistQuickToggle` (mounted on Home `/` and every
 * category product card) hydrates without pulling catalog domain shells into
 * initial route bundles.
 */

export const WATCHLIST_STORAGE_KEY = 'rate_price_watchlist_v1';
export const WATCHLIST_EVENT_NAME = 'rate:watchlist:change';

export const MAX_VALID_VND_PRICE = 1_000_000_000;
export const MIN_WATCHLIST_TARGET_PRICE = 10_000;
export const MIN_WATCHLIST_TARGET_PRICE_PCT = 0.01;

export const MAX_WATCHLIST_ITEMS = 50;
export const MAX_WATCHLIST_STORAGE_BYTES = 262_144;
export const MAX_WATCHLIST_JSON_DEPTH = 32;
export const MAX_WATCHLIST_INSPECTED_ITEMS = 1_000;

export interface WatchlistPresenceEntry {
  readonly slug: string;
  readonly name: string;
}

export interface WatchlistPresenceTargetEntry {
  readonly slug: string;
  readonly name: string;
  readonly targetPrice: number;
  readonly currency: 'VND' | 'PCT';
}

const MAX_RAW_TEXT_LEN = 16_384;
const MAX_RAW_NUMBER_LEN = 64;
const MAX_CATEGORY_PATH_LEN = 256;
const MAX_SANITIZED_SLUG_LEN = 256;
const MAX_SANITIZED_NAME_LEN = 300;

const WATCHLIST_CONTROL_CHAR_RE = /\p{Cc}+/gu;
const ARRAY_INDEX_RE = /^(?:0|[1-9]\d*)$/;

const RESERVED_KEYS: ReadonlySet<string> = new Set([
  '__proto__',
  'constructor',
  'prototype',
  'object.prototype',
]);

function readOwnProp(obj: Record<string, unknown>, key: string): unknown {
  if (RESERVED_KEYS.has(key.toLowerCase())) return undefined;
  try {
    return Object.hasOwn(obj, key) ? obj[key] : undefined;
  } catch {
    return undefined;
  }
}

function sanitizeWatchlistPresenceText(raw: unknown, maxLen: number): string {
  if (typeof raw !== 'string') return '';
  const bounded =
    raw.length > MAX_RAW_TEXT_LEN ? raw.slice(0, MAX_RAW_TEXT_LEN) : raw;
  const cleaned = sanitizeLoneSurrogates(bounded)
    .replace(WATCHLIST_CONTROL_CHAR_RE, '')
    .trim();
  return sliceUtf16Safe(cleaned, maxLen);
}

export function sanitizeWatchlistPresenceSlug(
  value: unknown,
  maxLen = MAX_SANITIZED_SLUG_LEN
): string {
  const cleaned = sanitizeWatchlistPresenceText(value, maxLen);
  return RESERVED_KEYS.has(cleaned.toLowerCase()) ? '' : cleaned;
}

export function sanitizeWatchlistPresenceName(
  value: unknown,
  maxLen = MAX_SANITIZED_NAME_LEN
): string {
  return sanitizeWatchlistPresenceText(value, maxLen);
}

function parseWatchlistPresenceNumber(value: unknown): number {
  if (typeof value === 'string' && value.length > MAX_RAW_NUMBER_LEN) {
    return Number.NaN;
  }
  const parsed = parseSafeDecimalNumber(value);
  return parsed === null ? Number.NaN : parsed;
}

function normalizeWatchlistPresenceCurrency(currency?: unknown): 'VND' | 'PCT' {
  if (
    typeof currency !== 'string' ||
    currency.length > 32 ||
    HAS_LONE_SURROGATE_RE.test(currency)
  ) {
    return 'VND';
  }
  const cleaned = currency.replace(WATCHLIST_CONTROL_CHAR_RE, '').trim();
  return cleaned.toUpperCase() === 'PCT' ? 'PCT' : 'VND';
}

function isBankSavingsCategoryPath(rawPath: unknown): boolean {
  if (
    typeof rawPath !== 'string' ||
    rawPath.length > MAX_CATEGORY_PATH_LEN ||
    HAS_LONE_SURROGATE_RE.test(rawPath)
  ) {
    return false;
  }
  const cleaned = rawPath.replace(WATCHLIST_CONTROL_CHAR_RE, '').trim();
  return cleaned === '/bank-savings' || cleaned.startsWith('/bank-savings/');
}

/**
 * Lightweight price sanitizer matching `sanitizeWatchlistPrice` in
 * `watchlist-store.ts` without importing domain shells or `locale-format`.
 */
export function sanitizeWatchlistPresencePrice(
  value: unknown,
  currency?: string | null
): number {
  const num = parseWatchlistPresenceNumber(value);
  if (!Number.isFinite(num) || num <= 0 || num > MAX_VALID_VND_PRICE) {
    return 0;
  }
  if (normalizeWatchlistPresenceCurrency(currency) === 'PCT') {
    const scaled = Math.round(num * 100) / 100;
    return Number.isFinite(scaled) ? normalizeZero(scaled) : 0;
  }
  return normalizeZero(Math.round(num));
}

/**
 * Lightweight target-price calculator matching `computeWatchlistTargetPrice`
 * in `watchlist-store.ts` without importing domain shells.
 */
export function computeWatchlistPresenceTargetPrice(
  basePrice: unknown,
  discountPct = 5,
  currency?: string | null
): number {
  const resolvedCurrency = normalizeWatchlistPresenceCurrency(currency);
  const safeBase = sanitizeWatchlistPresencePrice(basePrice, resolvedCurrency);
  if (resolvedCurrency === 'PCT') {
    if (safeBase <= 0) return 1;
    const rawPct = parseWatchlistPresenceNumber(discountPct);
    const safePct = Number.isFinite(rawPct)
      ? Math.max(1, Math.min(90, rawPct))
      : 5;
    const discounted = Math.round(safeBase * (1 - safePct / 100) * 100) / 100;
    const capped =
      safeBase > 0.05 && discounted >= safeBase
        ? Math.round((safeBase - 0.05) * 100) / 100
        : discounted;
    return normalizeZero(
      Math.max(
        MIN_WATCHLIST_TARGET_PRICE_PCT,
        Math.min(MAX_VALID_VND_PRICE, capped)
      )
    );
  }
  if (safeBase <= 0) return 10_000_000;
  const rawPct = parseWatchlistPresenceNumber(discountPct);
  const safePct = Number.isFinite(rawPct)
    ? Math.max(1, Math.min(90, rawPct))
    : 5;
  const step = safeBase < 2_000_000 ? 10_000 : 100_000;
  const rawDiscounted = safeBase * (1 - safePct / 100);
  let rounded = Math.round(rawDiscounted / step) * step;
  if (safeBase > step && rounded >= safeBase) {
    rounded = safeBase - step;
  }
  return normalizeZero(
    Math.max(MIN_WATCHLIST_TARGET_PRICE, Math.min(MAX_VALID_VND_PRICE, rounded))
  );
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
    raw.length > MAX_WATCHLIST_STORAGE_BYTES
  ) {
    return null;
  }
  if (!isSafeJsonDepth(raw, MAX_WATCHLIST_JSON_DEPTH)) {
    return null;
  }
  try {
    const parsed: unknown = JSON.parse(raw, (key, value) => {
      if (
        key === '__proto__' ||
        key === 'constructor' ||
        key === 'prototype' ||
        key === 'Object.prototype'
      ) {
        return undefined;
      }
      return value;
    });
    return safeIsArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

interface ParsedWatchlistPresenceRecord {
  readonly slug: string;
  readonly name: string;
  readonly parsedTargetPrice: number;
  readonly explicitCurrency: 'VND' | 'PCT' | null;
}

function parseWatchlistPresenceRecords(
  raw: unknown,
  maxEntries = MAX_WATCHLIST_ITEMS
): readonly ParsedWatchlistPresenceRecord[] {
  const limit =
    typeof maxEntries === 'number' && Number.isFinite(maxEntries)
      ? Math.max(0, Math.floor(maxEntries))
      : MAX_WATCHLIST_ITEMS;
  if (limit === 0) return [];

  const parsed = parseSafeJsonArray(raw);
  if (!parsed) return [];

  let len = 0;
  try {
    const rawLen = parsed.length;
    if (
      typeof rawLen !== 'number' ||
      !Number.isSafeInteger(rawLen) ||
      rawLen <= 0
    ) {
      return [];
    }
    len = rawLen;
  } catch {
    return [];
  }

  let keys: string[];
  try {
    keys = Object.keys(parsed);
  } catch {
    return [];
  }

  const records: ParsedWatchlistPresenceRecord[] = [];
  const seen = new Set<string>();
  let visited = 0;
  for (let i = 0; i < keys.length; i += 1) {
    const key = keys[i]!;
    if (!ARRAY_INDEX_RE.test(key)) continue;
    const idx = Number(key);
    if (!Number.isSafeInteger(idx) || idx < 0 || idx >= len) continue;
    visited += 1;
    if (visited > MAX_WATCHLIST_INSPECTED_ITEMS) break;

    let entry: unknown;
    try {
      entry = parsed[idx];
    } catch {
      continue;
    }
    if (!isPlainRecord(entry)) continue;
    const rawSlug = readOwnProp(entry, 'slug');
    const rawName = readOwnProp(entry, 'name');
    if (
      typeof rawSlug !== 'string' ||
      !rawSlug.trim() ||
      typeof rawName !== 'string' ||
      !rawName.trim()
    ) {
      continue;
    }
    const slug = sanitizeWatchlistPresenceSlug(rawSlug);
    if (!slug || seen.has(slug)) continue;
    const name = sanitizeWatchlistPresenceName(rawName);
    if (!name) continue;
    const rawCurrency = readOwnProp(entry, 'currency');
    const rawCategoryPath = readOwnProp(entry, 'categoryPath');
    const explicitCurrency: 'VND' | 'PCT' | null =
      rawCurrency === 'PCT' || isBankSavingsCategoryPath(rawCategoryPath)
        ? 'PCT'
        : rawCurrency === 'VND'
          ? 'VND'
          : null;
    const rawTargetPrice = parseWatchlistPresenceNumber(
      readOwnProp(entry, 'targetPrice')
    );
    const parsedTargetPrice =
      Number.isFinite(rawTargetPrice) &&
      rawTargetPrice > 0 &&
      rawTargetPrice <= MAX_VALID_VND_PRICE
        ? rawTargetPrice
        : 0;
    seen.add(slug);
    records.push({
      slug,
      name,
      parsedTargetPrice,
      explicitCurrency,
    });
    if (records.length >= limit) break;
  }

  return records;
}

function materializeWatchlistTargetEntry(
  record: ParsedWatchlistPresenceRecord,
  fallbackCurrency?: 'VND' | 'PCT'
): WatchlistPresenceTargetEntry {
  const currency: 'VND' | 'PCT' =
    record.explicitCurrency ?? (fallbackCurrency === 'PCT' ? 'PCT' : 'VND');
  return {
    slug: record.slug,
    name: record.name,
    targetPrice: sanitizeWatchlistPresencePrice(
      record.parsedTargetPrice,
      currency
    ),
    currency,
  };
}

/**
 * Pure lightweight parser extracting valid `{ slug, name }` watchlist entries
 * without pulling category, image, or currency domain helpers.
 */
export function parseWatchlistPresenceEntries(
  raw: unknown,
  maxEntries = MAX_WATCHLIST_ITEMS
): readonly WatchlistPresenceEntry[] {
  return parseWatchlistPresenceRecords(raw, maxEntries).map(
    ({ slug, name }) => ({ slug, name })
  );
}

/**
 * Pure lightweight parser extracting `{ slug, name, targetPrice, currency }`
 * for a specific slug from serialized watchlist storage without pulling domain
 * helpers (DOS/Rate#4907).
 */
export function parseWatchlistPresenceTargetEntry(
  raw: unknown,
  slug: unknown,
  fallbackCurrency?: 'VND' | 'PCT'
): WatchlistPresenceTargetEntry | null {
  const safeSlug = sanitizeWatchlistPresenceSlug(slug);
  if (!safeSlug) return null;
  const found = parseWatchlistPresenceRecords(raw).find(
    (record) => record.slug === safeSlug
  );
  return found
    ? materializeWatchlistTargetEntry(found, fallbackCurrency)
    : null;
}

/**
 * Pure slug presence check mirroring `getWatchlist().some((x) => x.slug === safeSlug)`
 * without importing domain modules.
 */
export function parseWatchlistHasSlug(raw: unknown, slug: unknown): boolean {
  const safeSlug = sanitizeWatchlistPresenceSlug(slug);
  if (!safeSlug) return false;
  return parseWatchlistPresenceRecords(raw).some(
    (entry) => entry.slug === safeSlug
  );
}

interface WatchlistPresenceSnapshotCache {
  initialized: boolean;
  raw: string | null;
  entries: readonly WatchlistPresenceEntry[];
  slugs: ReadonlySet<string>;
  recordsBySlug: ReadonlyMap<string, ParsedWatchlistPresenceRecord>;
}

interface WatchlistPresenceSubscription {
  readonly callback: () => void;
}

const EMPTY_PRESENCE_ENTRIES: readonly WatchlistPresenceEntry[] = [];
const EMPTY_PRESENCE_SLUGS: ReadonlySet<string> = new Set();
const EMPTY_PRESENCE_RECORDS: ReadonlyMap<
  string,
  ParsedWatchlistPresenceRecord
> = new Map();

const presenceCache: WatchlistPresenceSnapshotCache = {
  initialized: false,
  raw: null,
  entries: EMPTY_PRESENCE_ENTRIES,
  slugs: EMPTY_PRESENCE_SLUGS,
  recordsBySlug: EMPTY_PRESENCE_RECORDS,
};

const presenceSubscribers = new Set<WatchlistPresenceSubscription>();
let boundPresenceWindow: Window | null = null;

function invalidatePresenceCache(): void {
  presenceCache.initialized = false;
  presenceCache.raw = null;
  presenceCache.entries = EMPTY_PRESENCE_ENTRIES;
  presenceCache.slugs = EMPTY_PRESENCE_SLUGS;
  presenceCache.recordsBySlug = EMPTY_PRESENCE_RECORDS;
}

function readWindowPresenceSnapshot(): {
  readonly entries: readonly WatchlistPresenceEntry[];
  readonly slugs: ReadonlySet<string>;
  readonly recordsBySlug: ReadonlyMap<string, ParsedWatchlistPresenceRecord>;
} {
  if (typeof window === 'undefined') {
    return {
      entries: EMPTY_PRESENCE_ENTRIES,
      slugs: EMPTY_PRESENCE_SLUGS,
      recordsBySlug: EMPTY_PRESENCE_RECORDS,
    };
  }
  let raw: unknown;
  try {
    raw = window.localStorage.getItem(WATCHLIST_STORAGE_KEY);
  } catch {
    invalidatePresenceCache();
    return {
      entries: EMPTY_PRESENCE_ENTRIES,
      slugs: EMPTY_PRESENCE_SLUGS,
      recordsBySlug: EMPTY_PRESENCE_RECORDS,
    };
  }

  const normalizedRaw = typeof raw === 'string' ? raw : null;
  if (
    normalizedRaw !== null &&
    normalizedRaw.length > MAX_WATCHLIST_STORAGE_BYTES
  ) {
    invalidatePresenceCache();
    return {
      entries: EMPTY_PRESENCE_ENTRIES,
      slugs: EMPTY_PRESENCE_SLUGS,
      recordsBySlug: EMPTY_PRESENCE_RECORDS,
    };
  }

  if (presenceCache.initialized && presenceCache.raw === normalizedRaw) {
    return {
      entries: presenceCache.entries,
      slugs: presenceCache.slugs,
      recordsBySlug: presenceCache.recordsBySlug,
    };
  }

  const records = parseWatchlistPresenceRecords(normalizedRaw);
  const entries =
    records.length > 0
      ? records.map(({ slug, name }) => ({ slug, name }))
      : EMPTY_PRESENCE_ENTRIES;
  const slugs =
    records.length > 0
      ? new Set(records.map((entry) => entry.slug))
      : EMPTY_PRESENCE_SLUGS;
  const recordsBySlug =
    records.length > 0
      ? new Map(records.map((record) => [record.slug, record] as const))
      : EMPTY_PRESENCE_RECORDS;
  presenceCache.initialized = true;
  presenceCache.raw = normalizedRaw;
  presenceCache.entries = entries;
  presenceCache.slugs = slugs;
  presenceCache.recordsBySlug = recordsBySlug;
  return { entries, slugs, recordsBySlug };
}

function notifyPresenceSubscribers(): void {
  const snapshot = Array.from(presenceSubscribers);
  for (let i = 0; i < snapshot.length; i += 1) {
    const subscription = snapshot[i]!;
    if (!presenceSubscribers.has(subscription)) continue;
    try {
      subscription.callback();
    } catch {
      // Isolate subscriber errors so remaining listeners still receive updates.
    }
  }
}

function handlePresenceCustomEvent(): void {
  invalidatePresenceCache();
  notifyPresenceSubscribers();
}

function handlePresenceStorageEvent(event: Event): void {
  try {
    if (event && typeof event === 'object' && 'key' in event) {
      const storageKey = (event as StorageEvent).key;
      if (
        typeof storageKey === 'string' &&
        storageKey !== WATCHLIST_STORAGE_KEY
      ) {
        return;
      }
    }
  } catch {
    // Fall through and refresh subscribers if reading event.key throws.
  }
  invalidatePresenceCache();
  notifyPresenceSubscribers();
}

function detachPresenceWindowListeners(): void {
  const targetWindow = boundPresenceWindow;
  if (!targetWindow) return;
  boundPresenceWindow = null;
  try {
    targetWindow.removeEventListener(
      WATCHLIST_EVENT_NAME,
      handlePresenceCustomEvent
    );
  } catch {
    // Ignore cleanup errors.
  }
  try {
    targetWindow.removeEventListener('storage', handlePresenceStorageEvent);
  } catch {
    // Ignore cleanup errors.
  }
}

function attachPresenceWindowListeners(targetWindow: Window): boolean {
  if (boundPresenceWindow === targetWindow) return true;
  if (boundPresenceWindow !== null) {
    detachPresenceWindowListeners();
    presenceSubscribers.clear();
  }
  let customAttached = false;
  try {
    targetWindow.addEventListener(
      WATCHLIST_EVENT_NAME,
      handlePresenceCustomEvent
    );
    customAttached = true;
    targetWindow.addEventListener('storage', handlePresenceStorageEvent);
    boundPresenceWindow = targetWindow;
    return true;
  } catch {
    if (customAttached) {
      try {
        targetWindow.removeEventListener(
          WATCHLIST_EVENT_NAME,
          handlePresenceCustomEvent
        );
      } catch {
        // Ignore rollback cleanup errors.
      }
    }
    return false;
  }
}

/**
 * Returns `true` when `slug` is currently present in
 * `localStorage[rate_price_watchlist_v1]`. Always returns `false` on SSR or
 * when storage is unavailable, malformed, or oversized.
 */
export function hasWatchlistSlug(
  slug: unknown,
  storage?: Pick<Storage, 'getItem'> | null
): boolean {
  const safeSlug = sanitizeWatchlistPresenceSlug(slug);
  if (!safeSlug) return false;
  if (storage !== undefined) {
    if (!storage || typeof storage.getItem !== 'function') return false;
    try {
      return parseWatchlistHasSlug(
        storage.getItem(WATCHLIST_STORAGE_KEY),
        safeSlug
      );
    } catch {
      return false;
    }
  }
  return readWindowPresenceSnapshot().slugs.has(safeSlug);
}

/**
 * Returns lightweight `{ slug, name, targetPrice, currency }` for a specific
 * slug stored in `localStorage[rate_price_watchlist_v1]` without importing
 * domain modules (DOS/Rate#4907).
 */
export function readWatchlistPresenceItem(
  slug: unknown,
  fallbackCurrency?: 'VND' | 'PCT',
  storage?: Pick<Storage, 'getItem'> | null
): WatchlistPresenceTargetEntry | null {
  const safeSlug = sanitizeWatchlistPresenceSlug(slug);
  if (!safeSlug) return null;
  if (storage !== undefined) {
    if (!storage || typeof storage.getItem !== 'function') return null;
    try {
      return parseWatchlistPresenceTargetEntry(
        storage.getItem(WATCHLIST_STORAGE_KEY),
        safeSlug,
        fallbackCurrency
      );
    } catch {
      return null;
    }
  }
  const found = readWindowPresenceSnapshot().recordsBySlug.get(safeSlug);
  return found
    ? materializeWatchlistTargetEntry(found, fallbackCurrency)
    : null;
}

/**
 * Returns lightweight `{ slug, name }` entries currently stored in
 * `localStorage[rate_price_watchlist_v1]` without importing domain modules.
 */
export function readWatchlistPresenceEntries(
  storage?: Pick<Storage, 'getItem'> | null
): readonly WatchlistPresenceEntry[] {
  if (storage !== undefined) {
    if (!storage || typeof storage.getItem !== 'function') return [];
    try {
      return parseWatchlistPresenceEntries(
        storage.getItem(WATCHLIST_STORAGE_KEY)
      );
    } catch {
      return [];
    }
  }
  const { entries } = readWindowPresenceSnapshot();
  return entries.map((entry) => ({ ...entry }));
}

/**
 * Subscribes to same-tab (`rate:watchlist:change`) and cross-tab (`storage`)
 * updates for `rate_price_watchlist_v1`.
 */
export function subscribeWatchlistPresence(callback: () => void): () => void {
  if (typeof window === 'undefined' || typeof callback !== 'function') {
    return () => {};
  }
  const targetWindow = window;
  if (!attachPresenceWindowListeners(targetWindow)) {
    return () => {};
  }
  const subscription: WatchlistPresenceSubscription = { callback };
  presenceSubscribers.add(subscription);
  let active = true;
  return () => {
    if (!active) return;
    active = false;
    presenceSubscribers.delete(subscription);
    if (
      presenceSubscribers.size === 0 &&
      boundPresenceWindow === targetWindow
    ) {
      detachPresenceWindowListeners();
    }
  };
}
