'use client';

/**
 * Lightweight, zero-domain-import Compare Tray presence reader and subscriber
 * (DOS/Rate#4869).
 *
 * Kept strictly free of `@/lib/rate-domain-shell`, `@/lib/locale-format`, and
 * `@/lib/merchant-pricing-risk` so `CompareTraySkipLink` (mounted in the global
 * `page-shell.tsx` on every route) never pulls catalog domain bundles onto
 * non-catalog pages.
 */

export const COMPARE_TRAY_STORAGE_KEY = 'rate_compare_tray_v1';
export const COMPARE_TRAY_EVENT_NAME = 'rate:compare-tray-change';

export const MAX_COMPARE_TRAY_STORAGE_BYTES = 65_536;
export const MAX_COMPARE_TRAY_JSON_DEPTH = 32;
export const MAX_COMPARE_TRAY_INSPECTED_ITEMS = 500;

const MAX_RAW_TEXT_LEN = 16_384;
const MAX_RAW_SLUG_LEN = 4_096;
const MAX_SANITIZED_SLUG_LEN = 160;
const MAX_SANITIZED_NAME_LEN = 200;

const TRAY_CONTROL_CHARS_RE = /\p{Cc}+/gu;
const LONE_SURROGATE_RE =
  /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g;
const HAS_LONE_SURROGATE_RE =
  /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;
const ARRAY_INDEX_RE = /^(?:0|[1-9]\d*)$/;

const RESERVED_KEYS: ReadonlySet<string> = new Set([
  '__proto__',
  'constructor',
  'prototype',
  'object.prototype',
]);

function safeIsArray(value: unknown): value is readonly unknown[] {
  try {
    return Array.isArray(value);
  } catch {
    return false;
  }
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (!value || typeof value !== 'object' || safeIsArray(value)) {
    return false;
  }
  try {
    const proto = Object.getPrototypeOf(value);
    return proto === Object.prototype || proto === null;
  } catch {
    return false;
  }
}

function readOwnProp(obj: Record<string, unknown>, key: string): unknown {
  if (RESERVED_KEYS.has(key.toLowerCase())) return undefined;
  try {
    return Object.hasOwn(obj, key) ? obj[key] : undefined;
  } catch {
    return undefined;
  }
}

function sanitizeLoneSurrogates(value: string): string {
  if (!HAS_LONE_SURROGATE_RE.test(value)) return value;
  return value.replace(LONE_SURROGATE_RE, '');
}

function sliceUtf16Safe(value: string, maxLen: number): string {
  if (typeof maxLen !== 'number' || !Number.isFinite(maxLen) || maxLen <= 0) {
    return '';
  }
  const limit = Math.min(Math.floor(maxLen), MAX_RAW_TEXT_LEN);
  if (value.length <= limit) return value;
  let end = limit;
  const lastCode = value.charCodeAt(end - 1);
  if (lastCode >= 0xd800 && lastCode <= 0xdbff) {
    end -= 1;
  }
  return end > 0 ? value.slice(0, end) : '';
}

function hasValidTraySlug(value: unknown): boolean {
  if (typeof value !== 'string') return false;
  const bounded =
    value.length > MAX_RAW_SLUG_LEN ? value.slice(0, MAX_RAW_SLUG_LEN) : value;
  const cleaned = sanitizeLoneSurrogates(bounded)
    .replace(TRAY_CONTROL_CHARS_RE, '')
    .trim()
    .toLowerCase()
    .replace(/\s+/g, '-');
  const sliced = sliceUtf16Safe(cleaned, MAX_SANITIZED_SLUG_LEN);
  return sliced.length > 0 && !RESERVED_KEYS.has(sliced);
}

function hasValidTrayName(value: unknown): boolean {
  if (typeof value !== 'string') return false;
  const bounded =
    value.length > MAX_RAW_TEXT_LEN ? value.slice(0, MAX_RAW_TEXT_LEN) : value;
  const cleaned = sanitizeLoneSurrogates(bounded)
    .replace(TRAY_CONTROL_CHARS_RE, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  return sliceUtf16Safe(cleaned, MAX_SANITIZED_NAME_LEN).length > 0;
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
 * Pure presence check mirroring `normalizeCompareTrayItems(parsed).length > 0`
 * without pulling category, image, or currency domain helpers.
 */
export function parseCompareTrayHasItems(raw: unknown): boolean {
  const parsed = parseSafeJsonArray(raw);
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
    if (!isPlainObject(entry)) continue;
    if (
      hasValidTraySlug(readOwnProp(entry, 'slug')) &&
      hasValidTrayName(readOwnProp(entry, 'name'))
    ) {
      return true;
    }
  }

  return false;
}

interface PresenceSnapshotCache {
  initialized: boolean;
  raw: string | null;
  hasItems: boolean;
}

interface PresenceSubscription {
  readonly callback: () => void;
}

const presenceCache: PresenceSnapshotCache = {
  initialized: false,
  raw: null,
  hasItems: false,
};

const presenceSubscribers = new Set<PresenceSubscription>();
let boundPresenceWindow: Window | null = null;

function invalidatePresenceCache(): void {
  presenceCache.initialized = false;
  presenceCache.raw = null;
  presenceCache.hasItems = false;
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
        storageKey !== COMPARE_TRAY_STORAGE_KEY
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

  if (typeof window === 'undefined') return false;
  let raw: unknown;
  try {
    raw = window.localStorage.getItem(COMPARE_TRAY_STORAGE_KEY);
  } catch {
    invalidatePresenceCache();
    return false;
  }

  const normalizedRaw = typeof raw === 'string' ? raw : null;
  if (
    normalizedRaw !== null &&
    normalizedRaw.length > MAX_COMPARE_TRAY_STORAGE_BYTES
  ) {
    invalidatePresenceCache();
    return false;
  }

  if (presenceCache.initialized && presenceCache.raw === normalizedRaw) {
    return presenceCache.hasItems;
  }

  const hasItems = parseCompareTrayHasItems(normalizedRaw);
  presenceCache.initialized = true;
  presenceCache.raw = normalizedRaw;
  presenceCache.hasItems = hasItems;
  return hasItems;
}

/**
 * Subscribes to same-tab (`rate:compare-tray-change`) and cross-tab
 * (`storage`) updates for `rate_compare_tray_v1`.
 */
export function subscribeCompareTrayPresence(callback: () => void): () => void {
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
