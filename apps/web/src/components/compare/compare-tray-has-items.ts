'use client';

import {
  ARRAY_INDEX_RE,
  CONTROL_CHARS_RE,
  isPlainRecord,
  safeIsArray,
  sanitizeLoneSurrogates,
  sliceUtf16Safe,
} from '@/lib/client-guards';

/**
 * Zero-regex, zero-domain Compare Tray boolean presence helper and shared
 * event subscriber (DOS/Rate#4935).
 *
 * Imports ONLY `@/lib/client-guards` so `CompareTraySkipLink` (rendered by
 * `PageShell` on every route) never pulls the ~44 KB `master-category-slug.ts`
 * regex classifier or catalog domain shells onto idle routes.
 */

export const COMPARE_TRAY_STORAGE_KEY = 'rate_compare_tray_v1';
export const COMPARE_TRAY_EVENT_NAME = 'rate:compare-tray-change';

export const MAX_COMPARE_TRAY_ITEMS = 4;
export const MAX_COMPARE_TRAY_STORAGE_BYTES = 65_536;
export const MAX_COMPARE_TRAY_JSON_DEPTH = 32;
export const MAX_COMPARE_TRAY_INSPECTED_ITEMS = 500;

const MAX_RAW_TEXT_LEN = 16_384;
const MAX_RAW_SLUG_LEN = 4_096;
const MAX_SANITIZED_SLUG_LEN = 160;
const MAX_SANITIZED_NAME_LEN = 200;

const RESERVED_KEYS: ReadonlySet<string> = new Set([
  '__proto__',
  'constructor',
  'prototype',
  'object.prototype',
]);

export function readTrayOwnProp(
  obj: Record<string, unknown>,
  key: string
): unknown {
  if (RESERVED_KEYS.has(key.toLowerCase())) return undefined;
  try {
    return Object.hasOwn(obj, key) ? obj[key] : undefined;
  } catch {
    return undefined;
  }
}

export function sanitizeTrayPresenceSlug(
  value: unknown,
  maxLen = MAX_SANITIZED_SLUG_LEN
): string {
  if (typeof value !== 'string') return '';
  const bounded =
    value.length > MAX_RAW_SLUG_LEN ? value.slice(0, MAX_RAW_SLUG_LEN) : value;
  const cleaned = sanitizeLoneSurrogates(bounded)
    .replace(CONTROL_CHARS_RE, '')
    .trim()
    .toLowerCase()
    .replace(/\s+/g, '-');
  const sliced = sliceUtf16Safe(cleaned, maxLen);
  return RESERVED_KEYS.has(sliced) ? '' : sliced;
}

export function sanitizeTrayPresenceName(
  value: unknown,
  maxLen = MAX_SANITIZED_NAME_LEN
): string {
  if (typeof value !== 'string') return '';
  const bounded =
    value.length > MAX_RAW_TEXT_LEN ? value.slice(0, MAX_RAW_TEXT_LEN) : value;
  const cleaned = sanitizeLoneSurrogates(bounded)
    .replace(CONTROL_CHARS_RE, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  return sliceUtf16Safe(cleaned, maxLen);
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

export function parseSafeCompareTrayJsonArray(
  raw: unknown
): readonly unknown[] | null {
  if (
    typeof raw !== 'string' ||
    raw.length === 0 ||
    raw.length > MAX_COMPARE_TRAY_STORAGE_BYTES
  ) {
    return null;
  }
  if (!isSafeJsonDepth(raw, MAX_COMPARE_TRAY_JSON_DEPTH)) {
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

/**
 * Pure zero-inference boolean presence check mirroring
 * `parseCompareTrayPresenceEntries(raw).length > 0` and
 * `normalizeCompareTrayItems(parsed).length > 0`: the first plain-record entry
 * with a valid sanitized `slug` and `name` always establishes the tray's
 * primary category and is accepted regardless of category inference.
 */
export function parseCompareTrayHasItems(raw: unknown): boolean {
  const parsed = parseSafeCompareTrayJsonArray(raw);
  if (!parsed) return false;

  let len = 0;
  try {
    const rawLen = parsed.length;
    if (
      typeof rawLen !== 'number' ||
      !Number.isSafeInteger(rawLen) ||
      rawLen <= 0
    ) {
      return false;
    }
    len = rawLen;
  } catch {
    return false;
  }

  let keys: string[];
  try {
    keys = Object.keys(parsed);
  } catch {
    return false;
  }

  let visited = 0;
  for (let i = 0; i < keys.length; i += 1) {
    const key = keys[i]!;
    if (!ARRAY_INDEX_RE.test(key)) continue;
    const idx = Number(key);
    if (!Number.isSafeInteger(idx) || idx < 0 || idx >= len) continue;
    visited += 1;
    if (visited > MAX_COMPARE_TRAY_INSPECTED_ITEMS) break;

    let entry: unknown;
    try {
      entry = parsed[idx];
    } catch {
      continue;
    }
    if (!isPlainRecord(entry)) continue;
    const slug = sanitizeTrayPresenceSlug(readTrayOwnProp(entry, 'slug'));
    if (!slug) continue;
    const name = sanitizeTrayPresenceName(readTrayOwnProp(entry, 'name'));
    if (!name) continue;
    return true;
  }

  return false;
}

interface HasItemsSnapshotCache {
  initialized: boolean;
  raw: string | null;
  hasItems: boolean;
}

interface PresenceSubscription {
  readonly callback: () => void;
}

const hasItemsCache: HasItemsSnapshotCache = {
  initialized: false,
  raw: null,
  hasItems: false,
};

const presenceSubscribers = new Set<PresenceSubscription>();
const cacheInvalidators = new Set<() => void>();
let boundPresenceWindow: Window | null = null;

function invalidateHasItemsCache(): void {
  hasItemsCache.initialized = false;
  hasItemsCache.raw = null;
  hasItemsCache.hasItems = false;
}

function invalidateAllPresenceCaches(): void {
  invalidateHasItemsCache();
  for (const invalidator of cacheInvalidators) {
    try {
      invalidator();
    } catch {
      // Isolate cache invalidator errors so remaining listeners still run.
    }
  }
}

/**
 * Registers an auxiliary cache invalidator (used by `compare-tray-presence.ts`)
 * so both boolean presence and full slug-entry caches stay synchronized on a
 * single shared window listener pair.
 */
export function registerCompareTrayCacheInvalidator(
  invalidator: () => void
): void {
  if (typeof invalidator === 'function') {
    cacheInvalidators.add(invalidator);
  }
}

function readWindowHasItemsSnapshot(): boolean {
  if (typeof window === 'undefined') {
    return false;
  }
  let raw: unknown;
  try {
    raw = window.localStorage.getItem(COMPARE_TRAY_STORAGE_KEY);
  } catch {
    invalidateHasItemsCache();
    return false;
  }

  const normalizedRaw = typeof raw === 'string' ? raw : null;
  if (
    normalizedRaw !== null &&
    normalizedRaw.length > MAX_COMPARE_TRAY_STORAGE_BYTES
  ) {
    invalidateHasItemsCache();
    return false;
  }

  if (hasItemsCache.initialized && hasItemsCache.raw === normalizedRaw) {
    return hasItemsCache.hasItems;
  }

  const hasItems = parseCompareTrayHasItems(normalizedRaw);
  hasItemsCache.initialized = true;
  hasItemsCache.raw = normalizedRaw;
  hasItemsCache.hasItems = hasItems;
  return hasItems;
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
  invalidateAllPresenceCaches();
  notifyPresenceSubscribers();
}

function handlePresenceStorageEvent(event: Event): void {
  try {
    if (event && typeof event === 'object' && 'key' in event) {
      const storageKey = (event as StorageEvent).key;
      if (
        typeof storageKey === 'string' &&
        storageKey !== COMPARE_TRAY_STORAGE_KEY
      ) {
        return;
      }
    }
  } catch {
    // Fall through and refresh subscribers if reading event.key throws.
  }
  invalidateAllPresenceCaches();
  notifyPresenceSubscribers();
}

function detachPresenceWindowListeners(): void {
  const targetWindow = boundPresenceWindow;
  if (!targetWindow) return;
  boundPresenceWindow = null;
  try {
    targetWindow.removeEventListener(
      COMPARE_TRAY_EVENT_NAME,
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
      COMPARE_TRAY_EVENT_NAME,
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
          COMPARE_TRAY_EVENT_NAME,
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
 * Returns `true` when `localStorage[rate_compare_tray_v1]` contains at least
 * one valid Compare Tray item (`slug` + `name`). Always returns `false` on SSR
 * or when storage is unavailable, malformed, or oversized.
 */
export function hasCompareTrayItems(
  storage?: Pick<Storage, 'getItem'> | null
): boolean {
  if (storage !== undefined) {
    if (!storage || typeof storage.getItem !== 'function') return false;
    try {
      return parseCompareTrayHasItems(
        storage.getItem(COMPARE_TRAY_STORAGE_KEY)
      );
    } catch {
      return false;
    }
  }
  return readWindowHasItemsSnapshot();
}

/**
 * Subscribes to same-tab (`rate:compare-tray-change`) and cross-tab
 * (`storage`) updates for `rate_compare_tray_v1`.
 */
export function subscribeCompareTrayHasItems(callback: () => void): () => void {
  if (typeof window === 'undefined' || typeof callback !== 'function') {
    return () => {};
  }
  const targetWindow = window;
  if (!attachPresenceWindowListeners(targetWindow)) {
    return () => {};
  }
  const subscription: PresenceSubscription = { callback };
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

export const subscribeCompareTrayPresence = subscribeCompareTrayHasItems;
