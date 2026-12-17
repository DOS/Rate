'use client';

import {
  type CanonicalCategorySlug,
  MAX_VALID_VND_PRICE,
  getCategoryRouteHref,
  getMasterProductCategorySlug,
  resolveListingPriceCurrency,
  resolveProductImageUrl,
} from '@/lib/rate-domain-shell';
import { trimOuterChars } from '@/lib/string-trim';

export interface CompareTrayItem {
  slug: string;
  name: string;
  brand: string;
  thumbnail: string | null;
  min_price: number;
  currency?: 'VND' | 'PCT';
  categorySlug?: CanonicalCategorySlug;
  categoryPath?: string;
}

const STORAGE_KEY = 'rate_compare_tray_v1';
const EVENT_NAME = 'rate:compare-tray-change';
const TRAY_CONTROL_CHARS_RE = /\p{Cc}+/gu;
const HAS_CONTROL_CHAR_RE = /\p{Cc}/u;
const HAS_LONE_SURROGATE_RE =
  /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;
const LONE_SURROGATE_GLOBAL_RE =
  /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g;
const ARRAY_INDEX_RE = /^(?:0|[1-9]\d*)$/;
const RADIX_PREFIX_RE = /^[+-]?0[xbo]/i;
const RESERVED_KEYS = new Set([
  '__proto__',
  'constructor',
  'prototype',
  'object.prototype',
]);

const MAX_RAW_TEXT_LEN = 16_384;
const MAX_RAW_SLUG_LEN = 4_096;
const MAX_RAW_PRICE_LEN = 64;
const MAX_RAW_PATH_LEN = 512;
const MAX_THUMBNAIL_LEN = 2_048;
const MAX_STORAGE_BYTES = 65_536;
const MAX_JSON_DEPTH = 32;
const MAX_INSPECTED_ITEMS = 500;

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

function ownProp(obj: Record<string, unknown>, key: string): unknown {
  if (RESERVED_KEYS.has(key.toLowerCase())) return undefined;
  try {
    return Object.hasOwn(obj, key) ? obj[key] : undefined;
  } catch {
    return undefined;
  }
}

function normalizeZero(value: number): number {
  return Object.is(value, -0) ? 0 : value;
}

function sanitizeLoneSurrogates(value: string): string {
  if (!HAS_LONE_SURROGATE_RE.test(value)) return value;
  return value.replace(LONE_SURROGATE_GLOBAL_RE, '');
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
        // backslash
        escaped = true;
      } else if (code === 0x22) {
        // double quote
        inString = false;
      }
      continue;
    }
    if (code === 0x22) {
      inString = true;
    } else if (code === 0x5b || code === 0x7b) {
      // '[' or '{'
      depth += 1;
      if (depth > maxDepth) return false;
    } else if (code === 0x5d || code === 0x7d) {
      // ']' or '}'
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

function iterateOwnArrayEntries(
  items: readonly unknown[],
  maxVisited: number,
  visitor: (entry: unknown) => boolean | void
): void {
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
  let visited = 0;
  for (let i = 0; i < keys.length; i += 1) {
    const key = keys[i]!;
    if (!ARRAY_INDEX_RE.test(key)) continue;
    const idx = Number(key);
    if (!Number.isSafeInteger(idx) || idx < 0 || idx >= len) continue;
    visited += 1;
    if (visited > maxVisited) break;
    let entry: unknown;
    try {
      entry = items[idx];
    } catch {
      continue;
    }
    if (visitor(entry) === false) break;
  }
}
const CANONICAL_TRAY_CATEGORIES = new Set<CanonicalCategorySlug>([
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

export const MAX_COMPARE_ITEMS = 4;

export function sanitizeTrayText(value: unknown, maxLen = 200): string {
  if (typeof value !== 'string') return '';
  const bounded =
    value.length > MAX_RAW_TEXT_LEN ? value.slice(0, MAX_RAW_TEXT_LEN) : value;
  const cleaned = sanitizeLoneSurrogates(bounded)
    .replace(TRAY_CONTROL_CHARS_RE, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  return sliceUtf16Safe(cleaned, maxLen);
}

export function sanitizeTraySlug(value: unknown, maxLen = 160): string {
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

export function sanitizeTrayPriceVnd(
  value: unknown,
  currency?: string | null
): number {
  const isPct =
    typeof currency === 'string' &&
    currency.length <= 32 &&
    currency.trim().toUpperCase() === 'PCT';
  const roundVal = (n: number) =>
    normalizeZero(isPct ? Math.round(n * 100) / 100 : Math.round(n));
  if (typeof value === 'number') {
    if (!Number.isFinite(value) || value <= 0 || value > MAX_VALID_VND_PRICE) {
      return 0;
    }
    return roundVal(value);
  }
  if (typeof value === 'string') {
    if (
      value.length > MAX_RAW_PRICE_LEN ||
      /\p{Cc}/u.test(value) ||
      HAS_LONE_SURROGATE_RE.test(value)
    ) {
      return 0;
    }
    const cleaned = value.trim();
    if (!cleaned || RADIX_PREFIX_RE.test(cleaned)) {
      return 0;
    }
    const num = Number(cleaned);
    if (!Number.isFinite(num) || num <= 0 || num > MAX_VALID_VND_PRICE) {
      return 0;
    }
    return roundVal(num);
  }
  return 0;
}

export function isCanonicalTrayCategorySlug(
  value: unknown
): value is CanonicalCategorySlug {
  return (
    typeof value === 'string' &&
    CANONICAL_TRAY_CATEGORIES.has(value as CanonicalCategorySlug)
  );
}

export function parseTrayCategorySlugFromPath(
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
  const trimmed = trimOuterChars(withoutQueryOrHash, '/').toLowerCase();
  if (!trimmed) return undefined;
  const segments = trimmed.split('/');
  if (
    segments.some(
      (seg) => !seg || seg === '.' || seg === '..' || /%2e/i.test(seg)
    )
  ) {
    return undefined;
  }
  if (segments.length <= 2 && isCanonicalTrayCategorySlug(segments[0])) {
    return segments[0];
  }
  if (
    segments.length <= 3 &&
    (segments[0] === 'vi' || segments[0] === 'en' || segments[0] === 'cs') &&
    isCanonicalTrayCategorySlug(segments[1])
  ) {
    return segments[1];
  }
  return undefined;
}

export function normalizeTrayItem(item: CompareTrayItem): CompareTrayItem {
  const safeRecord = isPlainObject(item) ? item : null;
  const rawSlug = safeRecord ? ownProp(safeRecord, 'slug') : undefined;
  const rawName = safeRecord ? ownProp(safeRecord, 'name') : undefined;
  const rawBrand = safeRecord ? ownProp(safeRecord, 'brand') : undefined;
  const rawCategorySlug = safeRecord
    ? ownProp(safeRecord, 'categorySlug')
    : undefined;
  const rawCategoryPath = safeRecord
    ? ownProp(safeRecord, 'categoryPath')
    : undefined;
  const rawCurrencyProp = safeRecord
    ? ownProp(safeRecord, 'currency')
    : undefined;
  const rawMinPrice = safeRecord ? ownProp(safeRecord, 'min_price') : undefined;
  const rawThumbnail = safeRecord
    ? ownProp(safeRecord, 'thumbnail')
    : undefined;

  const safeSlug = sanitizeTraySlug(rawSlug, 160);
  const safeName = sanitizeTrayText(rawName, 200);
  const safeBrand = sanitizeTrayText(rawBrand, 80);
  const explicitSlug =
    typeof rawCategorySlug === 'string' && rawCategorySlug.length <= 128
      ? sanitizeLoneSurrogates(rawCategorySlug)
          .replace(TRAY_CONTROL_CHARS_RE, '')
          .trim()
          .toLowerCase()
      : '';
  const categorySlug = isCanonicalTrayCategorySlug(explicitSlug)
    ? explicitSlug
    : (parseTrayCategorySlugFromPath(rawCategoryPath) ??
      getMasterProductCategorySlug({
        slug: safeSlug,
        name: safeName,
      }));
  const rawCurrency =
    typeof rawCurrencyProp === 'string' &&
    rawCurrencyProp.length <= 32 &&
    rawCurrencyProp.trim()
      ? rawCurrencyProp.trim()
      : undefined;
  const resolvedCurrency = resolveListingPriceCurrency({
    categorySlug,
    currency: rawCurrency,
  });
  const safePrice = sanitizeTrayPriceVnd(rawMinPrice, resolvedCurrency);
  const safeThumbnail =
    typeof rawThumbnail === 'string' &&
    rawThumbnail.length <= MAX_THUMBNAIL_LEN &&
    !HAS_LONE_SURROGATE_RE.test(rawThumbnail) &&
    !HAS_CONTROL_CHAR_RE.test(rawThumbnail)
      ? rawThumbnail
      : null;
  const normalized: CompareTrayItem = {
    slug: safeSlug,
    name: safeName,
    brand: safeBrand,
    thumbnail: safeSlug
      ? resolveProductImageUrl(safeSlug, safeThumbnail)
      : null,
    min_price: safePrice,
    categorySlug,
  };
  if (rawCurrency !== undefined || resolvedCurrency === 'PCT') {
    normalized.currency = resolvedCurrency;
  }
  if (typeof rawCategoryPath === 'string') {
    normalized.categoryPath = getCategoryRouteHref(categorySlug);
  }
  return normalized;
}

export function normalizeCompareTrayItems(
  items: readonly CompareTrayItem[]
): CompareTrayItem[] {
  if (!safeIsArray(items)) return [];
  const sameCategory: CompareTrayItem[] = [];
  const seen = new Set<string>();
  let primaryCategory: CanonicalCategorySlug | undefined;
  iterateOwnArrayEntries(items, MAX_INSPECTED_ITEMS, (item) => {
    if (!isPlainObject(item)) return;
    const normalized = normalizeTrayItem(item as unknown as CompareTrayItem);
    if (!normalized.slug || !normalized.name || seen.has(normalized.slug)) {
      return;
    }
    const itemCategory = normalized.categorySlug || 'smartphones';
    if (!primaryCategory) {
      primaryCategory = itemCategory;
    } else if (itemCategory !== primaryCategory) {
      return;
    }
    seen.add(normalized.slug);
    sameCategory.push(normalized);
    if (sameCategory.length >= MAX_COMPARE_ITEMS) return false;
  });
  return sameCategory;
}

interface CompareTraySnapshotCache {
  initialized: boolean;
  raw: string | null;
  items: readonly CompareTrayItem[];
}

interface CompareTraySubscription {
  readonly callback: () => void;
}

const trayCache: CompareTraySnapshotCache = {
  initialized: false,
  raw: null,
  items: [],
};

const traySubscribers = new Set<CompareTraySubscription>();
let boundTrayWindow: Window | null = null;

function invalidateCompareTrayCache(): void {
  trayCache.initialized = false;
  trayCache.raw = null;
  trayCache.items = [];
}

function cloneCompareTrayItems(
  items: readonly CompareTrayItem[]
): CompareTrayItem[] {
  if (items.length === 0) return [];
  const cloned = new Array<CompareTrayItem>(items.length);
  for (let i = 0; i < items.length; i += 1) {
    cloned[i] = { ...items[i]! };
  }
  return cloned;
}

function notifyCompareTraySubscribers(): void {
  const snapshot = Array.from(traySubscribers);
  for (let i = 0; i < snapshot.length; i += 1) {
    const subscription = snapshot[i]!;
    if (!traySubscribers.has(subscription)) continue;
    try {
      subscription.callback();
    } catch {
      // Isolate subscriber errors so remaining listeners still receive updates
    }
  }
}

function handleCompareTrayCustomEvent(): void {
  notifyCompareTraySubscribers();
}

function handleCompareTrayStorageEvent(event: Event): void {
  try {
    if (event && typeof event === 'object' && 'key' in event) {
      const storageKey = (event as StorageEvent).key;
      if (typeof storageKey === 'string' && storageKey !== STORAGE_KEY) {
        return;
      }
    }
  } catch {
    // Fall through and refresh subscribers if reading event.key throws
  }
  invalidateCompareTrayCache();
  notifyCompareTraySubscribers();
}

function detachCompareTrayWindowListeners(): void {
  const targetWindow = boundTrayWindow;
  if (!targetWindow) return;
  boundTrayWindow = null;
  try {
    targetWindow.removeEventListener(EVENT_NAME, handleCompareTrayCustomEvent);
  } catch {
    // Ignore cleanup errors
  }
  try {
    targetWindow.removeEventListener('storage', handleCompareTrayStorageEvent);
  } catch {
    // Ignore cleanup errors
  }
}

function attachCompareTrayWindowListeners(targetWindow: Window): boolean {
  if (boundTrayWindow === targetWindow) return true;
  if (boundTrayWindow !== null) {
    detachCompareTrayWindowListeners();
    traySubscribers.clear();
  }
  let customAttached = false;
  try {
    targetWindow.addEventListener(EVENT_NAME, handleCompareTrayCustomEvent);
    customAttached = true;
    targetWindow.addEventListener('storage', handleCompareTrayStorageEvent);
    boundTrayWindow = targetWindow;
    return true;
  } catch {
    if (customAttached) {
      try {
        targetWindow.removeEventListener(
          EVENT_NAME,
          handleCompareTrayCustomEvent
        );
      } catch {
        // Ignore rollback cleanup errors
      }
    }
    return false;
  }
}

export function getCompareTray(): CompareTrayItem[] {
  if (typeof window === 'undefined') return [];
  let raw: unknown;
  try {
    raw = window.localStorage.getItem(STORAGE_KEY);
  } catch {
    invalidateCompareTrayCache();
    return [];
  }
  const normalizedRaw = typeof raw === 'string' ? raw : null;
  if (normalizedRaw !== null && normalizedRaw.length > MAX_STORAGE_BYTES) {
    invalidateCompareTrayCache();
    return [];
  }
  if (trayCache.initialized && trayCache.raw === normalizedRaw) {
    return cloneCompareTrayItems(trayCache.items);
  }
  try {
    const parsed = parseSafeJsonArray(normalizedRaw);
    if (!parsed) {
      trayCache.initialized = true;
      trayCache.raw = normalizedRaw;
      trayCache.items = [];
      return [];
    }
    const normalized = normalizeCompareTrayItems(parsed as CompareTrayItem[]);
    trayCache.initialized = true;
    trayCache.raw = normalizedRaw;
    trayCache.items = normalized;
    return cloneCompareTrayItems(normalized);
  } catch {
    invalidateCompareTrayCache();
    return [];
  }
}

function writeCompareTray(items: CompareTrayItem[]): {
  items: CompareTrayItem[];
  persisted: boolean;
} {
  if (typeof window === 'undefined') {
    return { items: [], persisted: false };
  }
  const sameCategory = normalizeCompareTrayItems(items);
  const serialized = JSON.stringify(sameCategory);
  let persisted = false;
  try {
    window.localStorage.setItem(STORAGE_KEY, serialized);
    persisted = true;
  } catch {
    // Ignore storage quota or security errors in private mode
  }
  if (persisted) {
    trayCache.initialized = true;
    trayCache.raw = serialized;
    trayCache.items = sameCategory;
  } else {
    invalidateCompareTrayCache();
  }
  const eventItems = persisted ? sameCategory : getCompareTray();
  const detailSnapshot = cloneCompareTrayItems(eventItems);
  try {
    window.dispatchEvent(
      new CustomEvent(EVENT_NAME, { detail: detailSnapshot })
    );
  } catch {
    // Ignore dispatch errors in restricted environments
  }
  return {
    items: cloneCompareTrayItems(sameCategory),
    persisted,
  };
}

export function setCompareTray(items: CompareTrayItem[]): CompareTrayItem[] {
  return writeCompareTray(items).items;
}

export function toggleCompareTrayItem(item: CompareTrayItem): {
  items: CompareTrayItem[];
  added: boolean;
  limitReached: boolean;
  categorySwitched?: boolean;
  persisted?: boolean;
} {
  const normalizedItem = normalizeTrayItem(item);
  const current = getCompareTray();
  if (!normalizedItem.slug || !normalizedItem.name) {
    return {
      items: current,
      added: false,
      limitReached: false,
      persisted: false,
    };
  }
  const exists = current.some((x) => x.slug === normalizedItem.slug);
  if (exists) {
    const { items: next, persisted } = writeCompareTray(
      current.filter((x) => x.slug !== normalizedItem.slug)
    );
    if (!persisted) {
      const persistedItems = getCompareTray();
      return {
        items: persistedItems,
        added: persistedItems.some((x) => x.slug === normalizedItem.slug),
        limitReached: false,
        persisted: false,
      };
    }
    return {
      items: next,
      added: false,
      limitReached: false,
      persisted: true,
    };
  }

  // Never allow mixing different categories (e.g. Smartphone vs Earbuds).
  // If user selects a product from a different category, switch the tray to the new category.
  if (
    current.length > 0 &&
    current[0]!.categorySlug &&
    normalizedItem.categorySlug &&
    current[0]!.categorySlug !== normalizedItem.categorySlug
  ) {
    const { items: next, persisted } = writeCompareTray([normalizedItem]);
    if (!persisted) {
      const persistedItems = getCompareTray();
      return {
        items: persistedItems,
        added: persistedItems.some((x) => x.slug === normalizedItem.slug),
        limitReached: false,
        persisted: false,
      };
    }
    return {
      items: next,
      added: true,
      limitReached: false,
      categorySwitched: true,
      persisted: true,
    };
  }

  if (current.length >= MAX_COMPARE_ITEMS) {
    return {
      items: current,
      added: false,
      limitReached: true,
      persisted: false,
    };
  }
  const { items: next, persisted } = writeCompareTray(
    current.concat([normalizedItem])
  );
  if (!persisted) {
    const persistedItems = getCompareTray();
    return {
      items: persistedItems,
      added: persistedItems.some((x) => x.slug === normalizedItem.slug),
      limitReached: false,
      persisted: false,
    };
  }
  return {
    items: next,
    added: true,
    limitReached: false,
    persisted: true,
  };
}

export function clearCompareTray(): void {
  setCompareTray([]);
}

export function subscribeCompareTray(callback: () => void): () => void {
  if (typeof window === 'undefined' || typeof callback !== 'function') {
    return () => {};
  }
  const targetWindow = window;
  if (!attachCompareTrayWindowListeners(targetWindow)) {
    return () => {};
  }
  const subscription: CompareTraySubscription = { callback };
  traySubscribers.add(subscription);
  let active = true;
  return () => {
    if (!active) return;
    active = false;
    traySubscribers.delete(subscription);
    if (traySubscribers.size === 0 && boundTrayWindow === targetWindow) {
      detachCompareTrayWindowListeners();
    }
  };
}
