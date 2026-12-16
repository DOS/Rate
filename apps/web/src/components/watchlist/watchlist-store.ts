'use client';

import {
  formatListingPrice,
  normalizePriceCurrency,
  sanitizeCurrencyPriceValue,
} from '@/lib/locale-format';
import {
  ALL_CANONICAL_CATEGORY_SLUGS,
  MAX_VALID_VND_PRICE,
  getCategoryRouteHref,
  getMasterProductCategorySlug,
  resolveListingPriceCurrency,
  resolveProductImageUrl,
} from '@/lib/rate-domain-shell';

export interface WatchlistItem {
  slug: string;
  name: string;
  brand: string;
  categoryPath: string;
  thumbnail: string | null;
  priceWhenAdded: number;
  targetPrice: number;
  currency?: 'VND' | 'PCT';
  addedAt: string;
  /** Optional cached buyer rating on 0-5 scale (#3815). */
  buyerRating?: number;
  /** Optional cached positive buyer review count (#3815). */
  reviewCount?: number;
  /** Optional cached expert score on stored 0-10 scale; displayed only as 5 stars (#3815). */
  expertScore10?: number;
  /** Optional cached score origin so automated benchmarks are never mislabeled as expert scores (#4170). */
  expertScoreOrigin?: 'external_expert' | 'automated_benchmark' | 'mixed';
}

const STORAGE_KEY = 'rate_price_watchlist_v1';
const EVENT_NAME = 'rate:watchlist:change';
export const MAX_WATCHLIST_ITEMS = 50;
export const MIN_WATCHLIST_TARGET_PRICE = 10_000;
export const MIN_WATCHLIST_TARGET_PRICE_PCT = 0.01;

const WATCHLIST_CONTROL_CHAR_RE = /\p{Cc}+/gu;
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
const WATCHLIST_CATEGORY_PATH_RE = new RegExp(
  `^\\/(${ALL_CANONICAL_CATEGORY_SLUGS.join('|')})(?:\\/|$)`
);

const MAX_RAW_TEXT_LEN = 16_384;
const MAX_RAW_NUMBER_LEN = 64;
const MAX_CATEGORY_PATH_LEN = 256;
const MAX_THUMBNAIL_LEN = 2_048;
const MAX_ADDED_AT_LEN = 64;
const MAX_STORAGE_BYTES = 262_144;
const MAX_JSON_DEPTH = 32;
const MAX_INSPECTED_ITEMS = 1_000;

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

function parseSafeFiniteNumber(value: unknown): number {
  if (typeof value === 'number') {
    return Number.isFinite(value) ? normalizeZero(value) : Number.NaN;
  }
  if (typeof value === 'string') {
    if (
      value.length > MAX_RAW_NUMBER_LEN ||
      HAS_CONTROL_CHAR_RE.test(value) ||
      HAS_LONE_SURROGATE_RE.test(value)
    ) {
      return Number.NaN;
    }
    const cleaned = value.trim();
    if (!cleaned || RADIX_PREFIX_RE.test(cleaned)) {
      return Number.NaN;
    }
    const num = Number(cleaned);
    return Number.isFinite(num) ? normalizeZero(num) : Number.NaN;
  }
  return Number.NaN;
}

function safeCurrencyInput(currency: unknown): string | undefined {
  if (
    typeof currency !== 'string' ||
    currency.length > 32 ||
    HAS_LONE_SURROGATE_RE.test(currency)
  ) {
    return undefined;
  }
  const cleaned = currency.replace(WATCHLIST_CONTROL_CHAR_RE, '').trim();
  return cleaned || undefined;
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

export function sanitizeWatchlistPrice(
  value: unknown,
  currency?: string | null
): number {
  const num = parseSafeFiniteNumber(value);
  if (!Number.isFinite(num) || num < 0 || num > MAX_VALID_VND_PRICE) {
    return 0;
  }
  return normalizeZero(
    sanitizeCurrencyPriceValue(num, safeCurrencyInput(currency))
  );
}

/**
 * Computes a clean rounded target price for a given discount percentage (`discountPct`),
 * using 10,000 VND steps below 2M VND and 100,000 VND steps at or above 2M VND,
 * and guaranteeing that the target price is strictly below `basePrice` when `basePrice > step`.
 */
export function computeWatchlistTargetPrice(
  basePrice: unknown,
  discountPct = 5,
  currency?: string | null
): number {
  const resolvedCurrency = normalizePriceCurrency(safeCurrencyInput(currency));
  const safeBase = sanitizeWatchlistPrice(basePrice, resolvedCurrency);
  if (resolvedCurrency === 'PCT') {
    if (safeBase <= 0) return 1;
    const rawPct = parseSafeFiniteNumber(discountPct);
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
  const rawPct = parseSafeFiniteNumber(discountPct);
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

/**
 * Sanitizes a user-supplied custom target price into `[MIN_WATCHLIST_TARGET_PRICE, MAX_VALID_VND_PRICE]`,
 * falling back to `computeWatchlistTargetPrice(fallbackBasePrice, 5)` when non-positive or NaN.
 */
export function sanitizeWatchlistTargetPrice(
  customTarget: unknown,
  fallbackBasePrice?: unknown,
  currency?: string | null
): number {
  const resolvedCurrency = normalizePriceCurrency(safeCurrencyInput(currency));
  const num = parseSafeFiniteNumber(customTarget);
  if (!Number.isFinite(num) || num <= 0) {
    return computeWatchlistTargetPrice(fallbackBasePrice, 5, resolvedCurrency);
  }
  if (resolvedCurrency === 'PCT') {
    return normalizeZero(
      Math.max(
        MIN_WATCHLIST_TARGET_PRICE_PCT,
        Math.min(
          MAX_VALID_VND_PRICE,
          sanitizeCurrencyPriceValue(num, resolvedCurrency)
        )
      )
    );
  }
  return normalizeZero(
    Math.max(
      MIN_WATCHLIST_TARGET_PRICE,
      Math.min(MAX_VALID_VND_PRICE, Math.round(num))
    )
  );
}

export function formatWatchlistPrice(
  value: unknown,
  currency: string | null | undefined,
  locale?: string | null,
  categorySlug?: string | null
): string {
  const resolvedCurrency = normalizePriceCurrency(safeCurrencyInput(currency));
  const safe = sanitizeWatchlistPrice(value, resolvedCurrency);
  const safeLocale =
    typeof locale === 'string' &&
    locale.length <= 64 &&
    !HAS_LONE_SURROGATE_RE.test(locale)
      ? locale.replace(WATCHLIST_CONTROL_CHAR_RE, '').trim() || undefined
      : undefined;
  const safeCategorySlug =
    typeof categorySlug === 'string' &&
    categorySlug.length <= 128 &&
    !HAS_LONE_SURROGATE_RE.test(categorySlug)
      ? categorySlug.replace(WATCHLIST_CONTROL_CHAR_RE, '').trim() || undefined
      : undefined;
  return formatListingPrice(safe, resolvedCurrency, safeLocale, {
    categorySlug: safeCategorySlug,
  });
}

function sanitizeWatchlistText(raw: unknown, maxLen: number): string {
  if (typeof raw !== 'string') return '';
  const bounded =
    raw.length > MAX_RAW_TEXT_LEN ? raw.slice(0, MAX_RAW_TEXT_LEN) : raw;
  const cleaned = sanitizeLoneSurrogates(bounded)
    .replace(WATCHLIST_CONTROL_CHAR_RE, '')
    .trim();
  return sliceUtf16Safe(cleaned, maxLen);
}

export function sanitizeWatchlistSlug(raw: unknown): string {
  const cleaned = sanitizeWatchlistText(raw, 256);
  return RESERVED_KEYS.has(cleaned.toLowerCase()) ? '' : cleaned;
}

const MAX_WATCHLIST_REVIEW_COUNT = 10_000_000;

export function sanitizeWatchlistBuyerRating(
  value: unknown
): number | undefined {
  const num = parseSafeFiniteNumber(value);
  if (!Number.isFinite(num) || num <= 0 || num > 5) {
    return undefined;
  }
  const rounded = Math.round(num * 1000) / 1000;
  return rounded > 0 && rounded <= 5 ? normalizeZero(rounded) : undefined;
}

export function sanitizeWatchlistReviewCount(
  value: unknown
): number | undefined {
  const num = parseSafeFiniteNumber(value);
  if (!Number.isFinite(num) || num <= 0 || num > MAX_WATCHLIST_REVIEW_COUNT) {
    return undefined;
  }
  const count = Math.round(num);
  return count > 0 ? normalizeZero(count) : undefined;
}

export function sanitizeWatchlistExpertScore10(
  value: unknown
): number | undefined {
  const num = parseSafeFiniteNumber(value);
  if (!Number.isFinite(num) || num <= 0 || num > 10) {
    return undefined;
  }
  const rounded = Math.round(num * 10) / 10;
  return rounded > 0 && rounded <= 10 ? normalizeZero(rounded) : undefined;
}

export function resolveWatchlistItemCurrentPrices(
  item: Pick<WatchlistItem, 'priceWhenAdded'> &
    Partial<Pick<WatchlistItem, 'currency' | 'categoryPath'>>,
  liveDeal?: {
    readonly current_min_price?: unknown;
    readonly current_max_price?: unknown;
  } | null,
  liveProd?: {
    readonly min_price?: unknown;
    readonly max_price?: unknown;
    readonly metadata?: unknown;
  } | null
): { currentMin: number; currentMax: number } {
  const safeItem = isPlainObject(item) ? item : null;
  const safeDeal = isPlainObject(liveDeal) ? liveDeal : null;
  const safeProd = isPlainObject(liveProd) ? liveProd : null;

  const rawCurrency = safeItem ? ownProp(safeItem, 'currency') : undefined;
  const rawCategoryPath = safeItem
    ? ownProp(safeItem, 'categoryPath')
    : undefined;
  const cleanCategorySlug =
    typeof rawCategoryPath === 'string' &&
    rawCategoryPath.length <= MAX_CATEGORY_PATH_LEN &&
    !HAS_LONE_SURROGATE_RE.test(rawCategoryPath)
      ? rawCategoryPath
          .replace(WATCHLIST_CONTROL_CHAR_RE, '')
          .replace(/^\/+/, '')
      : undefined;

  let itemCurrency: 'VND' | 'PCT';
  if (rawCurrency === 'VND' || rawCurrency === 'PCT') {
    itemCurrency = rawCurrency;
  } else {
    const safeMetadata = safeProd ? ownProp(safeProd, 'metadata') : undefined;
    try {
      itemCurrency = resolveListingPriceCurrency({
        master: safeProd
          ? { metadata: isPlainObject(safeMetadata) ? safeMetadata : undefined }
          : undefined,
        categorySlug: cleanCategorySlug,
      });
    } catch {
      itemCurrency = 'VND';
    }
  }

  const dealMin = sanitizeWatchlistPrice(
    safeDeal ? ownProp(safeDeal, 'current_min_price') : undefined,
    itemCurrency
  );
  const prodMin = sanitizeWatchlistPrice(
    safeProd ? ownProp(safeProd, 'min_price') : undefined,
    itemCurrency
  );
  const fallbackMin = sanitizeWatchlistPrice(
    safeItem ? ownProp(safeItem, 'priceWhenAdded') : undefined,
    itemCurrency
  );
  const currentMin =
    dealMin > 0 ? dealMin : prodMin > 0 ? prodMin : fallbackMin;

  const dealMax = sanitizeWatchlistPrice(
    safeDeal ? ownProp(safeDeal, 'current_max_price') : undefined,
    itemCurrency
  );
  const prodMax = sanitizeWatchlistPrice(
    safeProd ? ownProp(safeProd, 'max_price') : undefined,
    itemCurrency
  );
  const rawMax = dealMax > 0 ? dealMax : prodMax > 0 ? prodMax : currentMin;
  const currentMax = Math.max(currentMin, rawMax);

  return { currentMin, currentMax };
}

export function normalizeWatchlistItem(item: WatchlistItem): WatchlistItem {
  const safeRecord = isPlainObject(item) ? item : null;
  const rawSlug = safeRecord ? ownProp(safeRecord, 'slug') : undefined;
  const rawName = safeRecord ? ownProp(safeRecord, 'name') : undefined;
  const rawBrand = safeRecord ? ownProp(safeRecord, 'brand') : undefined;
  const rawCategoryPath = safeRecord
    ? ownProp(safeRecord, 'categoryPath')
    : undefined;
  const rawCurrency = safeRecord ? ownProp(safeRecord, 'currency') : undefined;
  const rawPriceWhenAdded = safeRecord
    ? ownProp(safeRecord, 'priceWhenAdded')
    : undefined;
  const rawTargetPrice = safeRecord
    ? ownProp(safeRecord, 'targetPrice')
    : undefined;
  const rawThumbnail = safeRecord
    ? ownProp(safeRecord, 'thumbnail')
    : undefined;
  const rawAddedAt = safeRecord ? ownProp(safeRecord, 'addedAt') : undefined;
  const rawBuyerRating = safeRecord
    ? ownProp(safeRecord, 'buyerRating')
    : undefined;
  const rawReviewCount = safeRecord
    ? ownProp(safeRecord, 'reviewCount')
    : undefined;
  const rawExpertScore = safeRecord
    ? ownProp(safeRecord, 'expertScore10')
    : undefined;
  const rawExpertScoreOrigin = safeRecord
    ? (ownProp(safeRecord, 'expertScoreOrigin') ??
      ownProp(safeRecord, 'expert_score_origin'))
    : undefined;

  const cleanSlug = sanitizeWatchlistSlug(rawSlug);
  const cleanName = sanitizeWatchlistText(rawName, 300);
  const cleanBrand = sanitizeWatchlistText(rawBrand, 128);
  const pathMatch =
    typeof rawCategoryPath === 'string' &&
    rawCategoryPath.length <= MAX_CATEGORY_PATH_LEN &&
    !HAS_LONE_SURROGATE_RE.test(rawCategoryPath)
      ? WATCHLIST_CATEGORY_PATH_RE.exec(
          rawCategoryPath.replace(WATCHLIST_CONTROL_CHAR_RE, '').trim()
        )
      : null;
  const catSlug = getMasterProductCategorySlug({
    slug: cleanSlug,
    name: cleanName,
    metadata: pathMatch ? { category_slug: pathMatch[1] } : undefined,
  });
  const currency: 'VND' | 'PCT' =
    rawCurrency === 'PCT' || catSlug === 'bank-savings' ? 'PCT' : 'VND';
  const priceWhenAdded = sanitizeWatchlistPrice(rawPriceWhenAdded, currency);
  const targetPrice = sanitizeWatchlistPrice(rawTargetPrice, currency);
  const safeThumbnail =
    typeof rawThumbnail === 'string' &&
    rawThumbnail.length <= MAX_THUMBNAIL_LEN &&
    !HAS_LONE_SURROGATE_RE.test(rawThumbnail) &&
    !HAS_CONTROL_CHAR_RE.test(rawThumbnail)
      ? rawThumbnail
      : null;
  const parsedAddedAt =
    typeof rawAddedAt === 'string' &&
    rawAddedAt.length <= MAX_ADDED_AT_LEN &&
    !HAS_LONE_SURROGATE_RE.test(rawAddedAt) &&
    !HAS_CONTROL_CHAR_RE.test(rawAddedAt)
      ? Date.parse(rawAddedAt)
      : Number.NaN;
  const safeAddedAt = Number.isFinite(parsedAddedAt)
    ? new Date(parsedAddedAt).toISOString()
    : new Date().toISOString();
  const safeBuyerRating = sanitizeWatchlistBuyerRating(rawBuyerRating);
  const safeReviewCount = sanitizeWatchlistReviewCount(rawReviewCount);
  const safeExpertScore = sanitizeWatchlistExpertScore10(rawExpertScore);
  const safeExpertScoreOrigin =
    rawExpertScoreOrigin === 'external_expert' ||
    rawExpertScoreOrigin === 'automated_benchmark' ||
    rawExpertScoreOrigin === 'mixed'
      ? rawExpertScoreOrigin
      : undefined;
  return {
    slug: cleanSlug,
    name: cleanName,
    brand: cleanBrand,
    categoryPath: getCategoryRouteHref(catSlug),
    thumbnail: cleanSlug
      ? resolveProductImageUrl(cleanSlug, safeThumbnail)
      : null,
    priceWhenAdded,
    targetPrice,
    currency,
    addedAt: safeAddedAt,
    ...(safeBuyerRating !== undefined ? { buyerRating: safeBuyerRating } : {}),
    ...(safeReviewCount !== undefined ? { reviewCount: safeReviewCount } : {}),
    ...(safeExpertScore !== undefined
      ? { expertScore10: safeExpertScore }
      : {}),
    ...(safeExpertScoreOrigin !== undefined
      ? { expertScoreOrigin: safeExpertScoreOrigin }
      : {}),
  };
}

interface WatchlistSnapshotCache {
  initialized: boolean;
  raw: string | null;
  items: readonly WatchlistItem[];
}

interface WatchlistSubscription {
  readonly callback: () => void;
}

const watchlistCache: WatchlistSnapshotCache = {
  initialized: false,
  raw: null,
  items: [],
};

const watchlistSubscribers = new Set<WatchlistSubscription>();
let boundWatchlistWindow: Window | null = null;

function invalidateWatchlistCache(): void {
  watchlistCache.initialized = false;
  watchlistCache.raw = null;
  watchlistCache.items = [];
}

function cloneWatchlistItems(items: readonly WatchlistItem[]): WatchlistItem[] {
  if (items.length === 0) return [];
  const cloned = new Array<WatchlistItem>(items.length);
  for (let i = 0; i < items.length; i += 1) {
    cloned[i] = { ...items[i]! };
  }
  return cloned;
}

function notifyWatchlistSubscribers(): void {
  const snapshot = Array.from(watchlistSubscribers);
  for (let i = 0; i < snapshot.length; i += 1) {
    const subscription = snapshot[i]!;
    if (!watchlistSubscribers.has(subscription)) continue;
    try {
      subscription.callback();
    } catch {
      // Isolate subscriber errors so remaining listeners still receive updates
    }
  }
}

function handleWatchlistCustomEvent(): void {
  notifyWatchlistSubscribers();
}

function handleWatchlistStorageEvent(event: Event): void {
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
  invalidateWatchlistCache();
  notifyWatchlistSubscribers();
}

function detachWatchlistWindowListeners(): void {
  const targetWindow = boundWatchlistWindow;
  if (!targetWindow) return;
  boundWatchlistWindow = null;
  try {
    targetWindow.removeEventListener(EVENT_NAME, handleWatchlistCustomEvent);
  } catch {
    // Ignore cleanup errors
  }
  try {
    targetWindow.removeEventListener('storage', handleWatchlistStorageEvent);
  } catch {
    // Ignore cleanup errors
  }
}

function attachWatchlistWindowListeners(targetWindow: Window): boolean {
  if (boundWatchlistWindow === targetWindow) return true;
  if (boundWatchlistWindow !== null) {
    detachWatchlistWindowListeners();
    watchlistSubscribers.clear();
  }
  let customAttached = false;
  try {
    targetWindow.addEventListener(EVENT_NAME, handleWatchlistCustomEvent);
    customAttached = true;
    targetWindow.addEventListener('storage', handleWatchlistStorageEvent);
    boundWatchlistWindow = targetWindow;
    return true;
  } catch {
    if (customAttached) {
      try {
        targetWindow.removeEventListener(
          EVENT_NAME,
          handleWatchlistCustomEvent
        );
      } catch {
        // Ignore rollback cleanup errors
      }
    }
    return false;
  }
}

export function getWatchlist(): WatchlistItem[] {
  if (typeof window === 'undefined') return [];
  let raw: unknown;
  try {
    raw = window.localStorage.getItem(STORAGE_KEY);
  } catch {
    invalidateWatchlistCache();
    return [];
  }
  const normalizedRaw = typeof raw === 'string' ? raw : null;
  if (normalizedRaw !== null && normalizedRaw.length > MAX_STORAGE_BYTES) {
    invalidateWatchlistCache();
    return [];
  }
  if (watchlistCache.initialized && watchlistCache.raw === normalizedRaw) {
    return cloneWatchlistItems(watchlistCache.items);
  }
  try {
    const parsed = parseSafeJsonArray(normalizedRaw);
    if (!parsed) {
      watchlistCache.initialized = true;
      watchlistCache.raw = normalizedRaw;
      watchlistCache.items = [];
      return [];
    }
    const deduped: WatchlistItem[] = [];
    const seen = new Set<string>();
    iterateOwnArrayEntries(parsed, MAX_INSPECTED_ITEMS, (item) => {
      if (!isPlainObject(item)) return;
      const rawSlug = ownProp(item, 'slug');
      const rawName = ownProp(item, 'name');
      if (
        typeof rawSlug !== 'string' ||
        !rawSlug.trim() ||
        typeof rawName !== 'string' ||
        !rawName.trim()
      ) {
        return;
      }
      const normalized = normalizeWatchlistItem(
        item as unknown as WatchlistItem
      );
      if (!normalized.slug || !normalized.name || seen.has(normalized.slug)) {
        return;
      }
      seen.add(normalized.slug);
      deduped.push(normalized);
      if (deduped.length >= MAX_WATCHLIST_ITEMS) return false;
    });
    watchlistCache.initialized = true;
    watchlistCache.raw = normalizedRaw;
    watchlistCache.items = deduped;
    return cloneWatchlistItems(deduped);
  } catch {
    invalidateWatchlistCache();
    return [];
  }
}

function saveWatchlist(items: WatchlistItem[]) {
  if (typeof window === 'undefined') return;
  const bounded = items.slice(0, MAX_WATCHLIST_ITEMS);
  const serialized = JSON.stringify(bounded);
  let persisted = false;
  try {
    window.localStorage.setItem(STORAGE_KEY, serialized);
    persisted = true;
  } catch {
    // Ignore private mode storage quota or security errors
  }
  if (persisted) {
    watchlistCache.initialized = true;
    watchlistCache.raw = serialized;
    watchlistCache.items = cloneWatchlistItems(bounded);
  } else {
    invalidateWatchlistCache();
  }
  try {
    window.dispatchEvent(new CustomEvent(EVENT_NAME));
  } catch {
    // Ignore dispatch errors in restricted environments
  }
}

export function upsertWatchlistItem(item: WatchlistItem): WatchlistItem[] {
  const normalized = normalizeWatchlistItem(item);
  const current = getWatchlist();
  if (!normalized.slug || !normalized.name) return current;
  const idx = current.findIndex((x) => x.slug === normalized.slug);
  const next = (
    idx >= 0
      ? current.map((x, i) => (i === idx ? normalized : x))
      : [normalized].concat(current)
  ).slice(0, MAX_WATCHLIST_ITEMS);
  saveWatchlist(next);
  return next;
}

export function removeWatchlistItem(slug: string): WatchlistItem[] {
  const cleanSlug = sanitizeWatchlistSlug(slug);
  const current = getWatchlist();
  const next = current.filter((x) => x.slug !== cleanSlug);
  saveWatchlist(next);
  return next;
}

export function subscribeWatchlist(callback: () => void): () => void {
  if (typeof window === 'undefined' || typeof callback !== 'function') {
    return () => {};
  }
  const targetWindow = window;
  if (!attachWatchlistWindowListeners(targetWindow)) {
    return () => {};
  }
  const subscription: WatchlistSubscription = { callback };
  watchlistSubscribers.add(subscription);
  let active = true;
  return () => {
    if (!active) return;
    active = false;
    watchlistSubscribers.delete(subscription);
    if (
      watchlistSubscribers.size === 0 &&
      boundWatchlistWindow === targetWindow
    ) {
      detachWatchlistWindowListeners();
    }
  };
}
