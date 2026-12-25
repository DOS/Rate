import 'server-only';
import { createHash } from 'node:crypto';
import { cache } from 'react';
import type { MasterProduct } from '@repo/shared-data';
import {
  ItemModelUnavailableError,
  countPublishedItems as _countPublishedItems,
  getCategoryItemBrandFacets as _getCategoryItemBrandFacets,
  getItemLinksForMasters as _getItemLinksForMasters,
  getItemSlugByVariantSlug as _getItemSlugByVariantSlug,
  type MasterItemLink,
  type RateItem,
  type RateItemVariant,
} from '../../lib/rate-api';
import {
  groupRowsByItem,
  sortItemRows,
  type ItemCatalogRow,
} from '@/lib/item-directory';
import { createLogger } from '@/lib/logger';
import { RATE_CACHE_TAGS, withRateDataCache } from './cache-tags';
import { isPlainRecord, safeIsArray } from '@/lib/client-guards';
import { isMissingSchemaTableError } from '@/lib/isr-guards';

// Directory, leaderboard, facets, stats and sitemap per Item (DOS/Rate#1155).
// With the Item tables missing (M1+M2 not applied), every helper here gives back
// what the caller already had, so pages render as before.

const log = createLogger('server.item-directory');

const UNSAFE_OBJECT_KEYS_LOWER = new Set([
  '__proto__',
  'constructor',
  'prototype',
  'tostring',
  'tolocalestring',
  'valueof',
  'hasownproperty',
  'isprototypeof',
  'propertyisenumerable',
  ...Object.getOwnPropertyNames(Object.prototype).map((key) =>
    key.toLowerCase()
  ),
]);
const MAX_ARRAY_ELEMENTS = 10_000;
const MAX_OBJECT_KEYS = 256;
const MAX_ID_LENGTH = 256;
const MAX_TEXT_LENGTH = 2048;
const ARRAY_INDEX_REGEX = /^(?:0|[1-9]\d{0,9})$/;
const CATALOG_POLLUTION_GUARD_KEYS = [
  'id',
  'slug',
  'name',
  'min_price',
  'max_price',
  'merchant_count',
  'item_slug',
  'item_variants',
] as const;

function isUnsafeObjectKey(key: string): boolean {
  return UNSAFE_OBJECT_KEYS_LOWER.has(key.toLowerCase());
}

function ownProp(record: Record<string, unknown>, key: string): unknown {
  if (isUnsafeObjectKey(key)) return undefined;
  try {
    if (!Object.prototype.hasOwnProperty.call(record, key)) return undefined;
    return record[key];
  } catch {
    return undefined;
  }
}

function readOwnIndex(
  arr: readonly unknown[],
  index: number
): { present: boolean; value: unknown } {
  try {
    const target = String(index);
    const keys = Object.keys(arr);
    for (let i = 0; i < keys.length; i += 1) {
      if (keys[i] === target) {
        return { present: true, value: arr[index] };
      }
    }
    return { present: false, value: undefined };
  } catch {
    return { present: false, value: undefined };
  }
}

function denseArrayElements(
  value: unknown,
  maxItems = MAX_ARRAY_ELEMENTS
): unknown[] {
  if (!safeIsArray(value)) return [];
  let keys: string[];
  try {
    keys = Object.keys(value);
  } catch {
    return [];
  }
  const indices: number[] = [];
  for (let i = 0; i < keys.length; i += 1) {
    const key = keys[i]!;
    if (!ARRAY_INDEX_REGEX.test(key)) continue;
    const index = Number(key);
    if (index >= 0 && index < 0xffffffff) {
      indices.push(index);
    }
  }
  indices.sort((a, b) => a - b);
  const limit = Math.min(indices.length, maxItems);
  const out: unknown[] = [];
  for (let i = 0; i < limit; i += 1) {
    try {
      out.push(value[indices[i]!]);
    } catch {
      continue;
    }
  }
  return out;
}

function defineSafeProp(
  target: Record<string, unknown>,
  key: string,
  value: unknown
): void {
  if (isUnsafeObjectKey(key)) return;
  const descriptor = Object.create(null) as PropertyDescriptor;
  descriptor.value = value;
  descriptor.enumerable = true;
  descriptor.writable = true;
  descriptor.configurable = true;
  Object.defineProperty(target, key, descriptor);
}

function hasLoneSurrogate(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      if (i + 1 >= value.length) return true;
      const next = value.charCodeAt(i + 1);
      if (next < 0xdc00 || next > 0xdfff) return true;
      i += 1;
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      return true;
    }
  }
  return false;
}

function truncateUtf16Safe(value: string, maxLen: number): string {
  if (value.length <= maxLen) return value;
  let end = maxLen;
  if (end > 0) {
    const lastCode = value.charCodeAt(end - 1);
    if (lastCode >= 0xd800 && lastCode <= 0xdbff) {
      end -= 1;
    }
  }
  return value.slice(0, end);
}

function healLoneSurrogates(value: string): string {
  if (!hasLoneSurrogate(value)) return value;
  let out = '';
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      if (i + 1 < value.length) {
        const next = value.charCodeAt(i + 1);
        if (next >= 0xdc00 && next <= 0xdfff) {
          out += value.slice(i, i + 2);
          i += 1;
          continue;
        }
      }
      out += '\uFFFD';
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      out += '\uFFFD';
    } else {
      out += value[i]!;
    }
  }
  return out;
}

function sanitizeText(value: string, maxLen = MAX_TEXT_LENGTH): string {
  return healLoneSurrogates(truncateUtf16Safe(value, maxLen));
}

function isErrorInstance(value: unknown): value is Error {
  try {
    return value instanceof Error;
  } catch {
    return false;
  }
}

function isItemModelUnavailableError(
  value: unknown
): value is ItemModelUnavailableError {
  try {
    if (value instanceof ItemModelUnavailableError) return true;
  } catch {
    return false;
  }
  if (!value || typeof value !== 'object') return false;
  try {
    return (
      Object.prototype.hasOwnProperty.call(value, 'name') &&
      (value as Record<string, unknown>).name === 'ItemModelUnavailableError'
    );
  } catch {
    return false;
  }
}

function isItemSchemaUnavailableError(value: unknown): boolean {
  return isItemModelUnavailableError(value) || isMissingSchemaTableError(value);
}

function isMapInstance(value: unknown): value is Map<unknown, unknown> {
  try {
    return value instanceof Map;
  } catch {
    return false;
  }
}

function readStringOrEmpty(value: unknown): string {
  return typeof value === 'string' ? sanitizeText(value) : '';
}

function readNullableString(value: unknown): string | null {
  return typeof value === 'string' ? sanitizeText(value) : null;
}

function readNonEmptyString(
  value: unknown,
  maxLen = MAX_ID_LENGTH
): string | null {
  if (typeof value !== 'string' || hasLoneSurrogate(value)) return null;
  const trimmed = value.trim();
  if (trimmed.length === 0 || trimmed.length > maxLen) return null;
  return trimmed;
}

function readNonNegativeNumber(value: unknown): number {
  if (
    typeof value !== 'number' ||
    !Number.isFinite(value) ||
    value < 0 ||
    value > Number.MAX_SAFE_INTEGER
  ) {
    return 0;
  }
  return value === 0 ? 0 : value;
}

function readNonNegativeInt(
  value: unknown,
  fallback = 0,
  max = Number.MAX_SAFE_INTEGER
): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
    return fallback;
  }
  const truncated = Math.trunc(value);
  if (truncated > max) return max;
  return truncated === 0 ? 0 : truncated;
}

function readNullableFiniteNumber(value: unknown): number | null {
  if (
    typeof value !== 'number' ||
    !Number.isFinite(value) ||
    Math.abs(value) > Number.MAX_SAFE_INTEGER
  ) {
    return null;
  }
  return value === 0 ? 0 : value;
}

function readPositiveFiniteNumber(value: unknown): number | null {
  if (
    typeof value !== 'number' ||
    !Number.isFinite(value) ||
    value <= 0 ||
    value > Number.MAX_SAFE_INTEGER
  ) {
    return null;
  }
  return value;
}

function formatErrorMessage(err: unknown): string {
  if (isErrorInstance(err)) {
    try {
      const msg = err.message;
      if (typeof msg === 'string' && msg.length > 0) {
        return sanitizeText(msg);
      }
      const name = err.name;
      if (typeof name === 'string' && name.length > 0) {
        return sanitizeText(name, MAX_ID_LENGTH);
      }
    } catch {
      return 'Error';
    }
    return 'Error';
  }
  if (isPlainRecord(err)) {
    const msg = ownProp(err, 'message');
    if (typeof msg === 'string' && msg.length > 0) return sanitizeText(msg);
    const code = ownProp(err, 'code');
    if (typeof code === 'string' && code.length > 0) {
      return sanitizeText(code, MAX_ID_LENGTH);
    }
    return 'Unknown error object';
  }
  if (typeof err === 'string') {
    return sanitizeText(err);
  }
  if (
    typeof err === 'number' ||
    typeof err === 'boolean' ||
    typeof err === 'bigint' ||
    err === null ||
    err === undefined
  ) {
    return String(err);
  }
  return 'Unknown error';
}

export interface ItemDirectoryDeps {
  readonly getItemLinksForMasters?: (
    masterIds: readonly string[]
  ) => Promise<Map<string, MasterItemLink>>;
  readonly getCategoryItemBrandFacets?: (
    categoryId: string,
    categorySlug?: string
  ) => Promise<{ name: string; count: number }[]>;
  readonly countPublishedItems?: () => Promise<number>;
  readonly getItemSlugByVariantSlug?: () => Promise<Map<string, string>>;
}

interface ResolvedItemDirectoryDeps {
  customGetItemLinksForMasters:
    ItemDirectoryDeps['getItemLinksForMasters'] | null;
  customGetCategoryItemBrandFacets:
    ItemDirectoryDeps['getCategoryItemBrandFacets'] | null;
  customCountPublishedItems: ItemDirectoryDeps['countPublishedItems'] | null;
  customGetItemSlugByVariantSlug:
    ItemDirectoryDeps['getItemSlugByVariantSlug'] | null;
}

function readDepFn<T extends (...args: never[]) => unknown>(
  deps: Record<string, unknown> | null,
  key: string
): T | null {
  if (!deps) return null;
  const candidate = ownProp(deps, key);
  return typeof candidate === 'function' ? (candidate as T) : null;
}

function resolveDeps(deps?: ItemDirectoryDeps): ResolvedItemDirectoryDeps {
  const safeDeps = isPlainRecord(deps) ? deps : null;
  return {
    customGetItemLinksForMasters: readDepFn<
      NonNullable<ItemDirectoryDeps['getItemLinksForMasters']>
    >(safeDeps, 'getItemLinksForMasters'),
    customGetCategoryItemBrandFacets: readDepFn<
      NonNullable<ItemDirectoryDeps['getCategoryItemBrandFacets']>
    >(safeDeps, 'getCategoryItemBrandFacets'),
    customCountPublishedItems: readDepFn<
      NonNullable<ItemDirectoryDeps['countPublishedItems']>
    >(safeDeps, 'countPublishedItems'),
    customGetItemSlugByVariantSlug: readDepFn<
      NonNullable<ItemDirectoryDeps['getItemSlugByVariantSlug']>
    >(safeDeps, 'getItemSlugByVariantSlug'),
  };
}

function normalizeRateItem(raw: unknown): RateItem | null {
  if (!isPlainRecord(raw)) return null;
  const id = readNonEmptyString(ownProp(raw, 'id'));
  const slug = readNonEmptyString(ownProp(raw, 'slug'));
  if (!id || !slug) return null;
  const description = readStringOrEmpty(ownProp(raw, 'description')).trim();
  return {
    id,
    item_key: readStringOrEmpty(ownProp(raw, 'item_key')),
    slug,
    name: readStringOrEmpty(ownProp(raw, 'name')),
    brand: readStringOrEmpty(ownProp(raw, 'brand')),
    model: readStringOrEmpty(ownProp(raw, 'model')),
    ...(description ? { description } : {}),
    category_id: readNonEmptyString(ownProp(raw, 'category_id')),
    default_variant_id: readNonEmptyString(ownProp(raw, 'default_variant_id')),
    min_price: readNonNegativeNumber(ownProp(raw, 'min_price')),
    max_price: readNonNegativeNumber(ownProp(raw, 'max_price')),
    price_variant_count: readNonNegativeNumber(
      ownProp(raw, 'price_variant_count')
    ),
    merchant_count: readNonNegativeNumber(ownProp(raw, 'merchant_count')),
    listing_count: readNonNegativeNumber(ownProp(raw, 'listing_count')),
    unknown_variant_listing_count: readNonNegativeNumber(
      ownProp(raw, 'unknown_variant_listing_count')
    ),
    updated_at: readNullableString(ownProp(raw, 'updated_at')),
  };
}

function normalizeRateItemVariant(
  raw: unknown,
  fallbackItemId: string
): RateItemVariant | null {
  if (!isPlainRecord(raw)) return null;
  const id = readNonEmptyString(ownProp(raw, 'id'));
  const variantKey = readNonEmptyString(ownProp(raw, 'variant_key'));
  if (!id || !variantKey) return null;
  const rawItemId = ownProp(raw, 'item_id');
  const itemId =
    rawItemId === undefined ? fallbackItemId : readNonEmptyString(rawItemId);
  const rawSlug = ownProp(raw, 'slug');
  const slug = rawSlug === undefined ? id : readNonEmptyString(rawSlug);
  if (!itemId || !slug) return null;
  return {
    id,
    item_id: itemId,
    slug,
    name: readStringOrEmpty(ownProp(raw, 'name')),
    variant_key: variantKey,
    variant_name: readNullableString(ownProp(raw, 'variant_name')),
    sort_order: readNullableFiniteNumber(ownProp(raw, 'sort_order')),
    storage_gb: readPositiveFiniteNumber(ownProp(raw, 'storage_gb')),
    min_price: readNonNegativeNumber(ownProp(raw, 'min_price')),
    max_price: readNonNegativeNumber(ownProp(raw, 'max_price')),
    merchant_count: readNonNegativeNumber(ownProp(raw, 'merchant_count')),
  };
}

function normalizeMasterItemLink(raw: unknown): MasterItemLink | null {
  if (!isPlainRecord(raw)) return null;
  const item = normalizeRateItem(ownProp(raw, 'item'));
  if (!item) return null;
  const rawVariants = ownProp(raw, 'variants');
  if (!safeIsArray(rawVariants)) return null;
  const variants: RateItemVariant[] = [];
  for (const candidate of denseArrayElements(rawVariants)) {
    const variant = normalizeRateItemVariant(candidate, item.id);
    if (variant) variants.push(variant);
  }
  return { item, variants };
}

function normalizeItemLinkEntries(
  raw: unknown
): Array<[string, MasterItemLink]> {
  const out = new Map<string, MasterItemLink>();
  let candidates: unknown[];
  if (isMapInstance(raw)) {
    try {
      candidates = Array.from(raw.entries());
    } catch {
      candidates = [];
    }
  } else {
    candidates = denseArrayElements(raw);
  }
  for (const entry of candidates) {
    if (!safeIsArray(entry)) continue;
    const slot0 = readOwnIndex(entry, 0);
    const slot1 = readOwnIndex(entry, 1);
    if (!slot0.present || !slot1.present) continue;
    const masterId = readNonEmptyString(slot0.value);
    if (!masterId) continue;
    const link = normalizeMasterItemLink(slot1.value);
    if (!link) continue;
    out.set(masterId, link);
  }
  return Array.from(out.entries());
}

function normalizeMasterIds(masterIds: unknown): string[] {
  const idSet = new Set<string>();
  for (const candidate of denseArrayElements(masterIds)) {
    const clean = readNonEmptyString(candidate);
    if (clean) idSet.add(clean);
  }
  return Array.from(idSet).sort();
}

function cloneSafeCatalogRow<T extends MasterProduct>(
  raw: Record<string, unknown>
): { row: T; hadUnsafeKeys: boolean } | null {
  const id = readNonEmptyString(ownProp(raw, 'id'));
  if (!id) return null;
  let keys: string[];
  try {
    keys = Object.keys(raw);
  } catch {
    return null;
  }
  const row: Record<string, unknown> = {};
  const seenKeys = new Set<string>();
  let hadUnsafeKeys = false;
  const limit = Math.min(keys.length, MAX_OBJECT_KEYS);
  for (let i = 0; i < limit; i += 1) {
    const key = keys[i]!;
    if (isUnsafeObjectKey(key)) {
      hadUnsafeKeys = true;
      continue;
    }
    seenKeys.add(key);
    defineSafeProp(row, key, ownProp(raw, key));
  }
  for (const key of CATALOG_POLLUTION_GUARD_KEYS) {
    if (!seenKeys.has(key) && key in Object.prototype) {
      defineSafeProp(row, key, undefined);
      hadUnsafeKeys = true;
    }
  }
  return {
    row: row as T,
    hadUnsafeKeys,
  };
}

function sanitizeCatalogRows<T extends MasterProduct>(
  rows: unknown
): {
  safeRows: T[];
  allPlainExact: boolean;
} {
  if (!safeIsArray(rows)) {
    return { safeRows: [], allPlainExact: false };
  }
  const dense = denseArrayElements(rows);
  const safeRows: T[] = [];
  let rowLen = 0;
  try {
    rowLen = rows.length;
  } catch {
    rowLen = -1;
  }
  let allPlainExact = dense.length === rowLen;
  for (let i = 0; i < dense.length; i += 1) {
    const raw = dense[i];
    if (!isPlainRecord(raw)) {
      allPlainExact = false;
      continue;
    }
    try {
      if (Object.getPrototypeOf(raw) !== Object.prototype) {
        allPlainExact = false;
      }
    } catch {
      allPlainExact = false;
      continue;
    }
    const cloned = cloneSafeCatalogRow<T>(raw);
    if (!cloned) {
      allPlainExact = false;
      continue;
    }
    if (cloned.hadUnsafeKeys) {
      allPlainExact = false;
    }
    safeRows.push(cloned.row);
  }
  return { safeRows, allPlainExact };
}

function normalizeBrandFacets(
  raw: unknown
): Array<{ name: string; count: number }> {
  const out: Array<{ name: string; count: number }> = [];
  for (const candidate of denseArrayElements(raw)) {
    if (!isPlainRecord(candidate)) continue;
    const name = readNonEmptyString(ownProp(candidate, 'name'));
    const rawCount = ownProp(candidate, 'count');
    const count =
      typeof rawCount === 'number' && Number.isFinite(rawCount) && rawCount >= 0
        ? readNonNegativeInt(rawCount, 0)
        : null;
    if (!name || count === null) continue;
    out.push({ name, count });
  }
  return out;
}

function normalizeSlugEntries(raw: unknown): Array<[string, string]> {
  const out = new Map<string, string>();
  let candidates: unknown[];
  if (isMapInstance(raw)) {
    try {
      candidates = Array.from(raw.entries());
    } catch {
      candidates = [];
    }
  } else {
    candidates = denseArrayElements(raw);
  }
  for (const entry of candidates) {
    if (!safeIsArray(entry)) continue;
    const slot0 = readOwnIndex(entry, 0);
    const slot1 = readOwnIndex(entry, 1);
    if (!slot0.present || !slot1.present) continue;
    const variantSlug = readNonEmptyString(slot0.value);
    const itemSlug = readNonEmptyString(slot1.value);
    if (!variantSlug || !itemSlug) continue;
    out.set(variantSlug, itemSlug);
  }
  return Array.from(out.entries());
}

export interface WhenItemModelResult<T> {
  readonly value: T | null;
  /** True when the Item model tables are available (not pre-rollout missing schema). */
  readonly itemModelActive: boolean;
  /**
   * True when a transient DB/network/runtime error caused the Item read to fail
   * (as opposed to genuine Item-model schema unavailability).
   */
  readonly degraded: boolean;
}

/**
 * Status-bearing companion to `whenItemModel` that separates genuine
 * Item-model schema unavailability (`itemModelActive: false, degraded: false`)
 * from transient runtime DB outages (`itemModelActive: true, degraded: true`)
 * so ISR routes can fail closed instead of caching degraded fallbacks.
 */
export async function whenItemModelResult<T>(
  what: string,
  read: () => Promise<T>
): Promise<WhenItemModelResult<T>> {
  const safeWhat = readNonEmptyString(what) ?? 'item model';
  if (typeof read !== 'function') {
    log.error('item read failed, showing variants', {
      what: safeWhat,
      message: 'read callback must be a function',
    });
    return {
      value: null,
      itemModelActive: true,
      degraded: true,
    };
  }
  try {
    return {
      value: await read(),
      itemModelActive: true,
      degraded: false,
    };
  } catch (err) {
    // Any failed Item read shows the variant pages for non-ISR callers, while
    // surfacing `degraded: true` so ISR routes refuse to cache degraded output.
    const message = formatErrorMessage(err);
    if (isItemSchemaUnavailableError(err)) {
      log.warn('item model unavailable, showing variants', {
        what: safeWhat,
        message,
      });
      return {
        value: null,
        itemModelActive: false,
        degraded: false,
      };
    }
    log.error('item read failed, showing variants', {
      what: safeWhat,
      message,
    });
    return {
      value: null,
      itemModelActive: true,
      degraded: true,
    };
  }
}

/** Runs `read` under the Item model; null when unavailable or failed. */
export async function whenItemModel<T>(
  what: string,
  read: () => Promise<T>
): Promise<T | null> {
  const { value } = await whenItemModelResult(what, read);
  return value;
}

// Request-scoped deduplication keyed on the canonical sorted master-id list
// (primitive JSON string) so repeated per-request lookups share one Data Cache
// / database read even when callers pass fresh arrays or different ordering.
const _getCachedItemLinkEntriesByIds = cache(
  async (idsJson: string): Promise<Array<[string, MasterItemLink]>> => {
    const ids = JSON.parse(idsJson) as string[];
    const key = createHash('sha256').update(ids.join(',')).digest('hex');
    return withRateDataCache(
      async (list: string[]) =>
        normalizeItemLinkEntries(await _getItemLinksForMasters(list)),
      ['rate-item-links', key],
      { revalidate: 3600, tags: [RATE_CACHE_TAGS.PRODUCTS] }
    )(ids);
  }
);

// Keyed by the master ids (hashed: a page holds up to 500), refreshed with
// the product data the rows came from.
const getCachedItemLinks = async (
  masterIds: readonly string[],
  resolvedDeps: ResolvedItemDirectoryDeps
): Promise<Map<string, MasterItemLink>> => {
  const ids = normalizeMasterIds(masterIds);
  if (ids.length === 0) return new Map();
  if (resolvedDeps.customGetItemLinksForMasters) {
    const raw = await resolvedDeps.customGetItemLinksForMasters(ids);
    return new Map(normalizeItemLinkEntries(raw));
  }
  const entries = await _getCachedItemLinkEntriesByIds(JSON.stringify(ids));
  return new Map(normalizeItemLinkEntries(entries));
};

export interface CachedItemLinksResult {
  readonly links: Map<string, MasterItemLink>;
  /** True when the Item model tables are available (not pre-rollout missing schema). */
  readonly itemModelActive: boolean;
  /**
   * True when a transient DB/network error caused `links` to fall back to an
   * empty map, so CDN-facing callers can emit `Cache-Control: no-store`.
   */
  readonly degraded: boolean;
}

/**
 * Status-bearing companion to `getCachedItemLinksForMasters` that separates
 * pre-rollout missing Item schema (`itemModelActive: false, degraded: false`)
 * from transient DB outages (`itemModelActive: true, degraded: true`) so
 * public `s-maxage` routes avoid caching silently dropped item links.
 */
export async function getCachedItemLinksForMastersWithStatus(
  masterIds: readonly string[],
  deps?: ItemDirectoryDeps
): Promise<CachedItemLinksResult> {
  const ids = normalizeMasterIds(masterIds);
  if (ids.length === 0) {
    return {
      links: new Map(),
      itemModelActive: true,
      degraded: false,
    };
  }
  const resolvedDeps = resolveDeps(deps);
  try {
    const links = await getCachedItemLinks(ids, resolvedDeps);
    return {
      links,
      itemModelActive: true,
      degraded: false,
    };
  } catch (err) {
    const message = formatErrorMessage(err);
    if (isItemSchemaUnavailableError(err)) {
      log.warn('item model unavailable, showing variants', {
        what: 'item links',
        message,
      });
      return {
        links: new Map(),
        itemModelActive: false,
        degraded: false,
      };
    }
    log.error('item read failed, showing variants', {
      what: 'item links',
      message,
    });
    return {
      links: new Map(),
      itemModelActive: true,
      degraded: true,
    };
  }
}

/**
 * Cached `MasterItemLink` map for the given master ids, returning an empty
 * map when Item Model tables are unavailable or a read fails so callers
 * degrade cleanly without failing.
 */
export async function getCachedItemLinksForMasters(
  masterIds: readonly string[],
  deps?: ItemDirectoryDeps
): Promise<Map<string, MasterItemLink>> {
  const { links } = await getCachedItemLinksForMastersWithStatus(
    masterIds,
    deps
  );
  return links;
}

export interface CatalogItemGroupingResult<T extends MasterProduct> {
  rows: Array<T & ItemCatalogRow>;
  /** True when `RATE_ITEM_MODEL` is on and the Item tables exist. */
  itemModelActive: boolean;
  /**
   * True when `RATE_ITEM_MODEL` is on and the Item link read failed, so `rows`
   * fell back to ungrouped variant rows whose Item slugs are unknown (#1834).
   */
  degraded: boolean;
}

/**
 * Catalogue rows grouped into one row per Item, together with whether the Item
 * model was active and whether a failed link read degraded to variant rows
 * (DOS/Rate#1834).
 */
export async function groupCatalogRowsByItemWithStatus<T extends MasterProduct>(
  rows: readonly T[],
  deps?: ItemDirectoryDeps
): Promise<CatalogItemGroupingResult<T>> {
  const { safeRows, allPlainExact } = sanitizeCatalogRows<T>(rows);
  if (safeRows.length === 0) {
    return {
      rows: [],
      itemModelActive: true,
      degraded: false,
    };
  }
  const fallbackRows = (allPlainExact ? rows : safeRows) as Array<
    T & ItemCatalogRow
  >;
  const resolvedDeps = resolveDeps(deps);
  const masterIds = safeRows
    .map((r) => readNonEmptyString(ownProp(r as Record<string, unknown>, 'id')))
    .filter((id): id is string => id !== null);
  try {
    const links = await getCachedItemLinks(masterIds, resolvedDeps);
    return {
      rows: groupRowsByItem(safeRows, links),
      itemModelActive: true,
      degraded: false,
    };
  } catch (err) {
    const message = formatErrorMessage(err);
    if (isItemSchemaUnavailableError(err)) {
      log.warn('item model unavailable, showing variants', {
        what: 'catalogue rows',
        message,
      });
      return {
        rows: fallbackRows,
        itemModelActive: false,
        degraded: false,
      };
    }
    log.error('item read failed, showing variants', {
      what: 'catalogue rows',
      message,
    });
    return {
      rows: fallbackRows,
      itemModelActive: true,
      degraded: true,
    };
  }
}

/**
 * Catalogue rows grouped into one row per Item (one card, one leaderboard
 * slot); the rows unchanged while the Item model is off.
 */
export async function groupCatalogRowsByItem<T extends MasterProduct>(
  rows: readonly T[],
  deps?: ItemDirectoryDeps
): Promise<Array<T & ItemCatalogRow>> {
  const { rows: grouped } = await groupCatalogRowsByItemWithStatus(rows, deps);
  return grouped;
}

// The catalogue read returns at most 500 variants; a category is read in
// batches until one comes back short. 20 batches (10,000 variants) is far
// above the catalogue; past it the page is cut and logged.
const CATALOG_BATCH_SIZE = 500;
const MAX_CATALOG_BATCHES = 20;

export interface ItemCatalogPageResult<T extends MasterProduct> {
  readonly rows: Array<T & ItemCatalogRow> | null;
  /** True when the Item model tables are available (not pre-rollout missing schema). */
  readonly itemModelActive: boolean;
  /**
   * True when a transient DB/network error caused `rows` to fall back to
   * ungrouped variant rows or null, so CDN-facing callers can emit `no-store`.
   */
  readonly degraded: boolean;
}

/**
 * Status-bearing companion to `getItemCatalogPage` that distinguishes
 * pre-rollout missing Item schema (`itemModelActive: false, degraded: false`)
 * from transient `items` link or batch read outages (`degraded: true`).
 */
export async function getItemCatalogPageWithStatus<T extends MasterProduct>(
  readBatch: (offset: number, limit: number) => Promise<T[]>,
  offset: number,
  limit: number,
  sort?: string,
  deps?: ItemDirectoryDeps
): Promise<ItemCatalogPageResult<T>> {
  if (typeof readBatch !== 'function') {
    return {
      rows: null,
      itemModelActive: true,
      degraded: false,
    };
  }
  const safeOffset = readNonNegativeInt(offset, 0);
  const safeLimit = readNonNegativeInt(limit, 0);
  const sliceEnd =
    safeLimit > Number.MAX_SAFE_INTEGER - safeOffset
      ? Number.MAX_SAFE_INTEGER
      : safeOffset + safeLimit;
  const safeSort =
    typeof sort === 'string' && !hasLoneSurrogate(sort) ? sort : undefined;
  const resolvedDeps = resolveDeps(deps);
  try {
    const rows: T[] = [];
    for (let batch = 0; ; batch++) {
      if (batch === MAX_CATALOG_BATCHES) {
        // Too many variants to group in the web: the variant listing,
        // rather than a page cut short or empty (#1290). Needs the Item
        // search RPCs (#1279).
        log.error('item catalogue too large to group, showing variants', {
          variants: rows.length,
        });
        return {
          rows: null,
          itemModelActive: true,
          degraded: false,
        };
      }
      const page = await readBatch(
        batch * CATALOG_BATCH_SIZE,
        CATALOG_BATCH_SIZE
      );
      if (!safeIsArray(page)) break;
      for (const candidate of denseArrayElements(page)) {
        if (!isPlainRecord(candidate)) continue;
        const cloned = cloneSafeCatalogRow<T>(candidate);
        if (cloned) rows.push(cloned.row);
      }
      let pageLen = 0;
      try {
        pageLen = page.length;
      } catch {
        pageLen = 0;
      }
      if (pageLen < CATALOG_BATCH_SIZE) break;
    }
    // The variants are read already: if the Item links fail, this page is
    // the variant page the caller would read again (same filters, sort and
    // window), so it is cut from them instead (#1275).
    const masterIds = rows
      .map((r) =>
        readNonEmptyString(ownProp(r as Record<string, unknown>, 'id'))
      )
      .filter((id): id is string => id !== null);
    try {
      const links = await getCachedItemLinks(masterIds, resolvedDeps);
      return {
        rows: sortItemRows(groupRowsByItem(rows, links), safeSort).slice(
          safeOffset,
          sliceEnd
        ),
        itemModelActive: true,
        degraded: false,
      };
    } catch (err) {
      const message = formatErrorMessage(err);
      if (isItemSchemaUnavailableError(err)) {
        log.warn('item links unavailable, showing variants', { message });
        return {
          rows: rows.slice(safeOffset, sliceEnd) as Array<T & ItemCatalogRow>,
          itemModelActive: false,
          degraded: false,
        };
      }
      log.error('item links read failed, showing variants', { message });
      return {
        rows: rows.slice(safeOffset, sliceEnd) as Array<T & ItemCatalogRow>,
        itemModelActive: true,
        degraded: true,
      };
    }
  } catch (err) {
    const message = formatErrorMessage(err);
    if (isItemSchemaUnavailableError(err)) {
      log.warn('item model unavailable, showing variants', {
        what: 'catalogue page',
        message,
      });
      return {
        rows: null,
        itemModelActive: false,
        degraded: false,
      };
    }
    log.error('item read failed, showing variants', {
      what: 'catalogue page',
      message,
    });
    return {
      rows: null,
      itemModelActive: true,
      degraded: true,
    };
  }
}

/**
 * One page of Item cards, or null while the Item model is off. Every
 * matching variant is read (`readBatch(offset, limit)`, in batches), grouped
 * into Items, ordered by the Item's price for price sorts, and only then
 * cut, so a page holds `limit` Items and no Item falls between pages.
 */
export async function getItemCatalogPage<T extends MasterProduct>(
  readBatch: (offset: number, limit: number) => Promise<T[]>,
  offset: number,
  limit: number,
  sort?: string,
  deps?: ItemDirectoryDeps
): Promise<Array<T & ItemCatalogRow> | null> {
  const { rows } = await getItemCatalogPageWithStatus(
    readBatch,
    offset,
    limit,
    sort,
    deps
  );
  return rows;
}

/** Brand facets counted in Items for a category, or null when off. */
export function getItemBrandFacets(
  categoryId: string,
  categorySlug: string,
  deps?: ItemDirectoryDeps
) {
  const safeCategoryId = readNonEmptyString(categoryId);
  const safeCategorySlug =
    typeof categorySlug === 'string' && !hasLoneSurrogate(categorySlug)
      ? truncateUtf16Safe(categorySlug.trim(), MAX_ID_LENGTH)
      : '';
  const resolvedDeps = resolveDeps(deps);
  return whenItemModel('brand facets', async () => {
    if (!safeCategoryId || isUnsafeObjectKey(safeCategoryId)) {
      return { brands: [], categorySlug: safeCategorySlug };
    }
    const rawBrands = resolvedDeps.customGetCategoryItemBrandFacets
      ? await resolvedDeps.customGetCategoryItemBrandFacets(
          safeCategoryId,
          safeCategorySlug
        )
      : await withRateDataCache(
          _getCategoryItemBrandFacets,
          ['rate-item-brand-facets', safeCategoryId, safeCategorySlug],
          {
            revalidate: 600,
            tags: [RATE_CACHE_TAGS.PRODUCTS, RATE_CACHE_TAGS.CATEGORIES],
          }
        )(safeCategoryId, safeCategorySlug);
    return {
      brands: normalizeBrandFacets(rawBrands),
      categorySlug: safeCategorySlug,
    };
  });
}

/** Published Items ("products tracked"), or null when off. */
export function getItemCount(deps?: ItemDirectoryDeps) {
  const resolvedDeps = resolveDeps(deps);
  return whenItemModel('item count', async () => {
    const raw = resolvedDeps.customCountPublishedItems
      ? await resolvedDeps.customCountPublishedItems()
      : await withRateDataCache(_countPublishedItems, ['rate-item-count'], {
          revalidate: 3600,
          tags: [RATE_CACHE_TAGS.STATS, RATE_CACHE_TAGS.PRODUCTS],
        })();
    return readNonNegativeInt(raw, 0);
  });
}

export interface ItemSlugsLookupResult {
  readonly slugs: Record<string, string> | null;
  readonly degraded: boolean;
}

async function readItemSlugByVariantSlugResult(
  deps?: ItemDirectoryDeps
): Promise<{
  readonly map: Map<string, string> | null;
  readonly degraded: boolean;
}> {
  const resolvedDeps = resolveDeps(deps);
  try {
    const entries = resolvedDeps.customGetItemSlugByVariantSlug
      ? normalizeSlugEntries(
          await resolvedDeps.customGetItemSlugByVariantSlug()
        )
      : await withRateDataCache(
          async () => normalizeSlugEntries(await _getItemSlugByVariantSlug()),
          ['rate-item-slug-by-variant'],
          { revalidate: 3600, tags: [RATE_CACHE_TAGS.PRODUCTS] }
        )();
    return { map: new Map(normalizeSlugEntries(entries)), degraded: false };
  } catch (err) {
    const message = formatErrorMessage(err);
    if (isItemSchemaUnavailableError(err)) {
      log.warn('item model unavailable, showing variants', {
        what: 'sitemap item slugs',
        message,
      });
      return { map: null, degraded: false };
    }
    log.error('item read failed, showing variants', {
      what: 'sitemap item slugs',
      message,
    });
    return { map: null, degraded: true };
  }
}

/** Variant slug to Item slug for the sitemap, or null when off. */
export function getItemSlugByVariantSlug(deps?: ItemDirectoryDeps) {
  return readItemSlugByVariantSlugResult(deps).then((res) => res.map);
}

/**
 * Result-bearing companion to `getItemSlugsFor` that separates genuine
 * Item-model unavailability (`degraded: false`) from transient read errors
 * (`degraded: true`) so CDN-facing routes can avoid caching degraded links.
 */
export async function getItemSlugsForResult(
  slugs: readonly string[],
  resolvedSelection?: readonly string[] | null,
  deps?: ItemDirectoryDeps
): Promise<ItemSlugsLookupResult> {
  if (resolvedSelection === null) return { slugs: null, degraded: false };
  const { map, degraded } = await readItemSlugByVariantSlugResult(deps);
  if (!map) {
    return {
      slugs: resolvedSelection === undefined ? null : {},
      degraded,
    };
  }
  const out: Record<string, string> = {};
  for (const candidate of denseArrayElements(slugs)) {
    const slug = readNonEmptyString(candidate);
    if (!slug || isUnsafeObjectKey(slug)) continue;
    const mapped = map.get(slug);
    const safeTarget = mapped && !isUnsafeObjectKey(mapped) ? mapped : slug;
    defineSafeProp(out, slug, safeTarget);
  }
  // A slug with no Item maps to itself: it is resolved, so the compare
  // workspace does not read it again on the client (#1294).
  return { slugs: out, degraded: false };
}

/**
 * Map variant slugs to Items for in-app versus links (#1290). A failed
 * comparison needs fallback. A resolved selection keeps its pins even if
 * the directory is unavailable.
 */
export async function getItemSlugsFor(
  slugs: readonly string[],
  resolvedSelection?: readonly string[] | null,
  deps?: ItemDirectoryDeps
): Promise<Record<string, string> | null> {
  const { slugs: resolved } = await getItemSlugsForResult(
    slugs,
    resolvedSelection,
    deps
  );
  return resolved;
}
