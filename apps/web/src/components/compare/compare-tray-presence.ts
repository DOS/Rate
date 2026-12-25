'use client';

import type { CanonicalCategorySlug } from '@/lib/rate-domain-shell';
import {
  HAS_LONE_SURROGATE_RE,
  isPlainRecord,
  safeIsArray,
  sanitizeLoneSurrogates,
  sliceUtf16Safe,
} from '@/lib/client-guards';

/**
 * Lightweight, zero-domain-import Compare Tray presence reader and subscriber
 * (DOS/Rate#4869, DOS/Rate#4894).
 *
 * Kept strictly free of `@/lib/rate-domain-shell`, `@/lib/locale-format`, and
 * `@/lib/merchant-pricing-risk` so `CompareTraySkipLink`, `CompareTrayBar`,
 * and `CompareQuickToggle` never pull catalog domain bundles onto idle routes.
 */

export const COMPARE_TRAY_STORAGE_KEY = 'rate_compare_tray_v1';
export const COMPARE_TRAY_EVENT_NAME = 'rate:compare-tray-change';

export const MAX_COMPARE_TRAY_ITEMS = 4;
export const MAX_COMPARE_TRAY_STORAGE_BYTES = 65_536;
export const MAX_COMPARE_TRAY_JSON_DEPTH = 32;
export const MAX_COMPARE_TRAY_INSPECTED_ITEMS = 500;

export const CANONICAL_TRAY_CATEGORIES: ReadonlySet<CanonicalCategorySlug> =
  new Set([
    'smartphones',
    'tablets',
    'laptops',
    'smartwatches',
    'earbuds',
    'tvs',
    'air-conditioners',
    'refrigerators',
    'washing-machines',
    'air-purifiers',
    'bank-savings',
    'internet-telecom',
    'supplements',
    'cosmetics',
    'mother-baby',
    'restaurants',
    'cafes',
    'hotels',
    'homestays',
    'dental-clinics',
    'gyms-fitness',
    'spas-aesthetics',
    'english-centers',
    'credit-cards',
    'monitors',
    'cameras',
    'vps-hosting',
    'real-estate-projects',
    'real-estate-developers',
    'real-estate-contractors',
    'property-management',
    'chains',
    'banks',
    'bank-branches',
    'hosting-providers',
    'telecom-providers',
    'hospitals-clinics',
    'schools',
  ]);

export function isCanonicalTrayCategory(
  value: unknown
): value is CanonicalCategorySlug {
  return (
    typeof value === 'string' &&
    CANONICAL_TRAY_CATEGORIES.has(value as CanonicalCategorySlug)
  );
}

export interface CompareTrayPresenceEntry {
  readonly slug: string;
  readonly name: string;
}

const MAX_RAW_TEXT_LEN = 16_384;
const MAX_RAW_SLUG_LEN = 4_096;
const MAX_RAW_PATH_LEN = 512;
const MAX_SANITIZED_SLUG_LEN = 160;
const MAX_SANITIZED_NAME_LEN = 200;

const TRAY_CONTROL_CHARS_RE = /\p{Cc}+/gu;
const ARRAY_INDEX_RE = /^(?:0|[1-9]\d*)$/;

function trimOuterSlashes(value: string): string {
  let start = 0;
  let end = value.length;
  while (start < end && value.charCodeAt(start) === 0x2f) {
    start += 1;
  }
  while (end > start && value.charCodeAt(end - 1) === 0x2f) {
    end -= 1;
  }
  return value.slice(start, end);
}

/**
 * Lightweight category-path parser mirroring `parseTrayCategorySlugFromPath`
 * in `compare-tray.ts` without importing domain shells.
 */
export function parseTrayPresenceCategoryFromPath(
  categoryPath: unknown
): CanonicalCategorySlug | undefined {
  if (
    typeof categoryPath !== 'string' ||
    categoryPath.length > MAX_RAW_PATH_LEN ||
    HAS_LONE_SURROGATE_RE.test(categoryPath)
  ) {
    return undefined;
  }
  const withoutQueryOrHash =
    categoryPath
      .replace(TRAY_CONTROL_CHARS_RE, '')
      .trim()
      .split(/[?#]/, 1)[0] ?? '';
  if (
    !withoutQueryOrHash ||
    /\s/.test(withoutQueryOrHash) ||
    withoutQueryOrHash.includes(':') ||
    withoutQueryOrHash.startsWith('//') ||
    withoutQueryOrHash.includes('\\')
  ) {
    return undefined;
  }
  const trimmed = trimOuterSlashes(withoutQueryOrHash).toLowerCase();
  if (!trimmed) return undefined;
  const segments = trimmed.split('/');
  if (
    segments.some(
      (seg) => !seg || seg === '.' || seg === '..' || /%2e/i.test(seg)
    )
  ) {
    return undefined;
  }
  if (segments.length <= 2 && isCanonicalTrayCategory(segments[0])) {
    return segments[0];
  }
  if (
    segments.length <= 3 &&
    (segments[0] === 'vi' || segments[0] === 'en' || segments[0] === 'cs') &&
    isCanonicalTrayCategory(segments[1])
  ) {
    return segments[1];
  }
  return undefined;
}

function resolvePresenceEntryCategory(
  entry: Record<string, unknown>
): CanonicalCategorySlug {
  const rawCategorySlug = readOwnProp(entry, 'categorySlug');
  const explicitSlug =
    typeof rawCategorySlug === 'string' && rawCategorySlug.length <= 128
      ? sanitizeLoneSurrogates(rawCategorySlug)
          .replace(TRAY_CONTROL_CHARS_RE, '')
          .trim()
          .toLowerCase()
      : '';
  if (isCanonicalTrayCategory(explicitSlug)) {
    return explicitSlug;
  }
  return (
    parseTrayPresenceCategoryFromPath(readOwnProp(entry, 'categoryPath')) ??
    'smartphones'
  );
}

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

export function sanitizeTrayPresenceSlug(
  value: unknown,
  maxLen = MAX_SANITIZED_SLUG_LEN
): string {
  if (typeof value !== 'string') return '';
  const bounded =
    value.length > MAX_RAW_SLUG_LEN ? value.slice(0, MAX_RAW_SLUG_LEN) : value;
  const cleaned = sanitizeLoneSurrogates(bounded)
    .replace(TRAY_CONTROL_CHARS_RE, '')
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
    .replace(TRAY_CONTROL_CHARS_RE, ' ')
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
 * Pure lightweight parser extracting valid `{ slug, name }` compare tray
 * entries without pulling category, image, or currency domain helpers.
 */
export function parseCompareTrayPresenceEntries(
  raw: unknown,
  maxEntries = MAX_COMPARE_TRAY_ITEMS
): readonly CompareTrayPresenceEntry[] {
  const limit =
    typeof maxEntries === 'number' && Number.isFinite(maxEntries)
      ? Math.max(0, Math.floor(maxEntries))
      : MAX_COMPARE_TRAY_ITEMS;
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

  const entries: CompareTrayPresenceEntry[] = [];
  const seen = new Set<string>();
  let primaryCategory: CanonicalCategorySlug | undefined;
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
    const slug = sanitizeTrayPresenceSlug(readOwnProp(entry, 'slug'));
    if (!slug || seen.has(slug)) continue;
    const name = sanitizeTrayPresenceName(readOwnProp(entry, 'name'));
    if (!name) continue;
    // Enforce the same single-category normalization invariant as
    // `normalizeCompareTrayItems()` in `compare-tray.ts` (DOS/Rate#4907):
    // discard entries outside the first valid category before building the
    // slug index and applying the 4-item limit.
    const itemCategory = resolvePresenceEntryCategory(entry);
    if (!primaryCategory) {
      primaryCategory = itemCategory;
    } else if (itemCategory !== primaryCategory) {
      continue;
    }
    seen.add(slug);
    entries.push({ slug, name });
    if (entries.length >= limit) break;
  }

  return entries;
}

/**
 * Pure presence check mirroring `normalizeCompareTrayItems(parsed).length > 0`
 * without pulling category, image, or currency domain helpers.
 */
export function parseCompareTrayHasItems(raw: unknown): boolean {
  return parseCompareTrayPresenceEntries(raw, 1).length > 0;
}

interface PresenceSnapshotCache {
  initialized: boolean;
  raw: string | null;
  entries: readonly CompareTrayPresenceEntry[];
  slugs: ReadonlySet<string>;
}

interface PresenceSubscription {
  readonly callback: () => void;
}

const EMPTY_PRESENCE_ENTRIES: readonly CompareTrayPresenceEntry[] = [];
const EMPTY_PRESENCE_SLUGS: ReadonlySet<string> = new Set();

const presenceCache: PresenceSnapshotCache = {
  initialized: false,
  raw: null,
  entries: EMPTY_PRESENCE_ENTRIES,
  slugs: EMPTY_PRESENCE_SLUGS,
};

const presenceSubscribers = new Set<PresenceSubscription>();
let boundPresenceWindow: Window | null = null;

function invalidatePresenceCache(): void {
  presenceCache.initialized = false;
  presenceCache.raw = null;
  presenceCache.entries = EMPTY_PRESENCE_ENTRIES;
  presenceCache.slugs = EMPTY_PRESENCE_SLUGS;
}

function readWindowPresenceSnapshot(): {
  readonly entries: readonly CompareTrayPresenceEntry[];
  readonly slugs: ReadonlySet<string>;
} {
  if (typeof window === 'undefined') {
    return {
      entries: EMPTY_PRESENCE_ENTRIES,
      slugs: EMPTY_PRESENCE_SLUGS,
    };
  }
  let raw: unknown;
  try {
    raw = window.localStorage.getItem(COMPARE_TRAY_STORAGE_KEY);
  } catch {
    invalidatePresenceCache();
    return {
      entries: EMPTY_PRESENCE_ENTRIES,
      slugs: EMPTY_PRESENCE_SLUGS,
    };
  }

  const normalizedRaw = typeof raw === 'string' ? raw : null;
  if (
    normalizedRaw !== null &&
    normalizedRaw.length > MAX_COMPARE_TRAY_STORAGE_BYTES
  ) {
    invalidatePresenceCache();
    return {
      entries: EMPTY_PRESENCE_ENTRIES,
      slugs: EMPTY_PRESENCE_SLUGS,
    };
  }

  if (presenceCache.initialized && presenceCache.raw === normalizedRaw) {
    return {
      entries: presenceCache.entries,
      slugs: presenceCache.slugs,
    };
  }

  const entries = parseCompareTrayPresenceEntries(normalizedRaw);
  const slugs =
    entries.length > 0
      ? new Set(entries.map((entry) => entry.slug))
      : EMPTY_PRESENCE_SLUGS;
  presenceCache.initialized = true;
  presenceCache.raw = normalizedRaw;
  presenceCache.entries = entries;
  presenceCache.slugs = slugs;
  return { entries, slugs };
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
  return readWindowPresenceSnapshot().entries.length > 0;
}

/**
 * Returns `true` when `slug` is currently present in
 * `localStorage[rate_compare_tray_v1]` without importing domain modules.
 */
export function hasCompareTraySlug(
  slug: unknown,
  storage?: Pick<Storage, 'getItem'> | null
): boolean {
  const safeSlug = sanitizeTrayPresenceSlug(slug);
  if (!safeSlug) return false;
  if (storage !== undefined) {
    if (!storage || typeof storage.getItem !== 'function') return false;
    try {
      const entries = parseCompareTrayPresenceEntries(
        storage.getItem(COMPARE_TRAY_STORAGE_KEY)
      );
      return entries.some((entry) => entry.slug === safeSlug);
    } catch {
      return false;
    }
  }
  return readWindowPresenceSnapshot().slugs.has(safeSlug);
}

/**
 * Returns lightweight `{ slug, name }` entries currently stored in
 * `localStorage[rate_compare_tray_v1]` without importing domain modules.
 */
export function readCompareTrayPresenceEntries(
  storage?: Pick<Storage, 'getItem'> | null
): readonly CompareTrayPresenceEntry[] {
  if (storage !== undefined) {
    if (!storage || typeof storage.getItem !== 'function') return [];
    try {
      return parseCompareTrayPresenceEntries(
        storage.getItem(COMPARE_TRAY_STORAGE_KEY)
      );
    } catch {
      return [];
    }
  }
  const { entries } = readWindowPresenceSnapshot();
  return entries.map((entry) => ({ ...entry }));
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
