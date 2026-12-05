import 'server-only';
import { createHash } from 'node:crypto';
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

// Directory, leaderboard, facets, stats and sitemap per Item (DOS/Rate#1155).
// With the Item tables missing (M1+M2 not applied), every helper here gives back
// what the caller already had, so pages render as before.

const log = createLogger('server.item-directory');

const UNSAFE_OBJECT_KEYS = new Set([
  '__proto__',
  'constructor',
  'prototype',
  'toString',
  'valueOf',
  'hasOwnProperty',
]);
const UNSAFE_OBJECT_KEYS_LOWER = new Set([
  '__proto__',
  'constructor',
  'prototype',
  'tostring',
  'valueof',
  'hasownproperty',
]);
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
  return (
    UNSAFE_OBJECT_KEYS.has(key) ||
    UNSAFE_OBJECT_KEYS_LOWER.has(key.toLowerCase())
  );
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return false;
  }
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function ownProp(record: Record<string, unknown>, key: string): unknown {
  return Object.prototype.hasOwnProperty.call(record, key)
    ? record[key]
    : undefined;
}

function hasOwnIndex(arr: readonly unknown[], index: number): boolean {
  return Object.prototype.hasOwnProperty.call(arr, index);
}

function denseArrayElements(value: unknown): unknown[] {
  if (!Array.isArray(value)) return [];
  const out: unknown[] = [];
  for (let i = 0; i < value.length; i += 1) {
    if (hasOwnIndex(value, i)) {
      out.push(value[i]);
    }
  }
  return out;
}

function readStringOrEmpty(value: unknown): string {
  return typeof value === 'string' ? value : '';
}

function readNullableString(value: unknown): string | null {
  return typeof value === 'string' ? value : null;
}

function readNonEmptyString(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function readNonNegativeNumber(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0
    ? value
    : 0;
}

function readNullableFiniteNumber(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function readPositiveFiniteNumber(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) && value > 0
    ? value
    : null;
}

function formatErrorMessage(err: unknown): string {
  if (err instanceof Error) {
    return typeof err.message === 'string' && err.message.length > 0
      ? err.message
      : err.name || 'Error';
  }
  if (isPlainRecord(err)) {
    const msg = ownProp(err, 'message');
    if (typeof msg === 'string' && msg.length > 0) return msg;
    const code = ownProp(err, 'code');
    if (typeof code === 'string' && code.length > 0) return code;
    return 'Unknown error object';
  }
  if (
    typeof err === 'string' ||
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
  return {
    id,
    item_key: readStringOrEmpty(ownProp(raw, 'item_key')),
    slug,
    name: readStringOrEmpty(ownProp(raw, 'name')),
    brand: readStringOrEmpty(ownProp(raw, 'brand')),
    model: readStringOrEmpty(ownProp(raw, 'model')),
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
  if (!Array.isArray(rawVariants)) return null;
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
  const candidates: unknown[] =
    raw instanceof Map ? Array.from(raw.entries()) : denseArrayElements(raw);
  for (const entry of candidates) {
    if (
      !Array.isArray(entry) ||
      !hasOwnIndex(entry, 0) ||
      !hasOwnIndex(entry, 1)
    ) {
      continue;
    }
    const masterId = readNonEmptyString(entry[0]);
    if (!masterId) continue;
    const link = normalizeMasterItemLink(entry[1]);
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
  const entries = new Map<string, unknown>();
  let hadUnsafeKeys = false;
  for (const key of Object.keys(raw)) {
    if (isUnsafeObjectKey(key)) {
      hadUnsafeKeys = true;
      continue;
    }
    entries.set(key, ownProp(raw, key));
  }
  for (const key of CATALOG_POLLUTION_GUARD_KEYS) {
    if (!entries.has(key) && key in Object.prototype) {
      entries.set(key, undefined);
      hadUnsafeKeys = true;
    }
  }
  return {
    row: Object.fromEntries(entries) as T,
    hadUnsafeKeys,
  };
}

function sanitizeCatalogRows<T extends MasterProduct>(
  rows: unknown
): {
  safeRows: T[];
  allPlainExact: boolean;
} {
  if (!Array.isArray(rows)) {
    return { safeRows: [], allPlainExact: false };
  }
  const dense = denseArrayElements(rows);
  const safeRows: T[] = [];
  let allPlainExact = dense.length === rows.length;
  for (let i = 0; i < dense.length; i += 1) {
    const raw = dense[i];
    if (!isPlainRecord(raw)) {
      allPlainExact = false;
      continue;
    }
    if (Object.getPrototypeOf(raw) !== Object.prototype) {
      allPlainExact = false;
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
        ? Math.trunc(rawCount)
        : null;
    if (!name || count === null) continue;
    out.push({ name, count });
  }
  return out;
}

function normalizeSlugEntries(raw: unknown): Array<[string, string]> {
  const out = new Map<string, string>();
  const candidates: unknown[] =
    raw instanceof Map ? Array.from(raw.entries()) : denseArrayElements(raw);
  for (const entry of candidates) {
    if (
      !Array.isArray(entry) ||
      !hasOwnIndex(entry, 0) ||
      !hasOwnIndex(entry, 1)
    ) {
      continue;
    }
    const variantSlug = readNonEmptyString(entry[0]);
    const itemSlug = readNonEmptyString(entry[1]);
    if (!variantSlug || !itemSlug) continue;
    out.set(variantSlug, itemSlug);
  }
  return Array.from(out.entries());
}

/** Runs `read` under the Item model; null when unavailable or failed. */
export async function whenItemModel<T>(
  what: string,
  read: () => Promise<T>
): Promise<T | null> {
  const safeWhat = readNonEmptyString(what) ?? 'item model';
  if (typeof read !== 'function') {
    log.error('item read failed, showing variants', {
      what: safeWhat,
      message: 'read callback must be a function',
    });
    return null;
  }
  try {
    return await read();
  } catch (err) {
    // Any failed Item read shows the variant pages, which still work: a
    // listing, facet or stats outage must not follow from the Item layer.
    const message = formatErrorMessage(err);
    if (err instanceof ItemModelUnavailableError) {
      log.warn('item model unavailable, showing variants', {
        what: safeWhat,
        message,
      });
    } else {
      log.error('item read failed, showing variants', {
        what: safeWhat,
        message,
      });
    }
    return null;
  }
}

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
  const key = createHash('sha256').update(ids.join(',')).digest('hex');
  const entries = await withRateDataCache(
    async (list: string[]) =>
      normalizeItemLinkEntries(await _getItemLinksForMasters(list)),
    ['rate-item-links', key],
    { revalidate: 300, tags: [RATE_CACHE_TAGS.PRODUCTS] }
  )(ids);
  return new Map(normalizeItemLinkEntries(entries));
};

/**
 * Cached `MasterItemLink` map for the given master ids, returning an empty
 * map when Item Model tables are unavailable or a read fails so callers
 * degrade cleanly without failing.
 */
export async function getCachedItemLinksForMasters(
  masterIds: readonly string[],
  deps?: ItemDirectoryDeps
): Promise<Map<string, MasterItemLink>> {
  const ids = normalizeMasterIds(masterIds);
  if (ids.length === 0) return new Map();
  const resolvedDeps = resolveDeps(deps);
  return (
    (await whenItemModel('item links', () =>
      getCachedItemLinks(ids, resolvedDeps)
    )) ?? new Map()
  );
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
    if (err instanceof ItemModelUnavailableError) {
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
  if (typeof readBatch !== 'function') return null;
  const safeOffset =
    typeof offset === 'number' && Number.isFinite(offset) && offset >= 0
      ? Math.trunc(offset)
      : 0;
  const safeLimit =
    typeof limit === 'number' && Number.isFinite(limit) && limit >= 0
      ? Math.trunc(limit)
      : 0;
  const safeSort = typeof sort === 'string' ? sort : undefined;
  const resolvedDeps = resolveDeps(deps);
  return whenItemModel('catalogue page', async () => {
    const rows: T[] = [];
    for (let batch = 0; ; batch++) {
      if (batch === MAX_CATALOG_BATCHES) {
        // Too many variants to group in the web: the variant listing,
        // rather than a page cut short or empty (#1290). Needs the Item
        // search RPCs (#1279).
        log.error('item catalogue too large to group, showing variants', {
          variants: rows.length,
        });
        return null;
      }
      const page = await readBatch(
        batch * CATALOG_BATCH_SIZE,
        CATALOG_BATCH_SIZE
      );
      if (!Array.isArray(page)) break;
      for (const candidate of denseArrayElements(page)) {
        if (!isPlainRecord(candidate)) continue;
        const cloned = cloneSafeCatalogRow<T>(candidate);
        if (cloned) rows.push(cloned.row);
      }
      if (page.length < CATALOG_BATCH_SIZE) break;
    }
    // The variants are read already: if the Item links fail, this page is
    // the variant page the caller would read again (same filters, sort and
    // window), so it is cut from them instead (#1275).
    const masterIds = rows
      .map((r) =>
        readNonEmptyString(ownProp(r as Record<string, unknown>, 'id'))
      )
      .filter((id): id is string => id !== null);
    const links = await getCachedItemLinks(masterIds, resolvedDeps).catch(
      (err: unknown) => {
        const message = formatErrorMessage(err);
        if (err instanceof ItemModelUnavailableError) {
          log.warn('item links unavailable, showing variants', { message });
        } else {
          log.error('item links read failed, showing variants', { message });
        }
        return null;
      }
    );
    if (!links) {
      return rows.slice(safeOffset, safeOffset + safeLimit) as Array<
        T & ItemCatalogRow
      >;
    }
    return sortItemRows(groupRowsByItem(rows, links), safeSort).slice(
      safeOffset,
      safeOffset + safeLimit
    );
  });
}

/** Brand facets counted in Items for a category, or null when off. */
export function getItemBrandFacets(
  categoryId: string,
  categorySlug: string,
  deps?: ItemDirectoryDeps
) {
  const safeCategoryId = readNonEmptyString(categoryId);
  const safeCategorySlug =
    typeof categorySlug === 'string' ? categorySlug.trim() : '';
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
          revalidate: 600,
          tags: [RATE_CACHE_TAGS.STATS, RATE_CACHE_TAGS.PRODUCTS],
        })();
    return typeof raw === 'number' && Number.isFinite(raw) && raw >= 0
      ? Math.trunc(raw)
      : 0;
  });
}

/** Variant slug to Item slug for the sitemap, or null when off. */
export function getItemSlugByVariantSlug(deps?: ItemDirectoryDeps) {
  const resolvedDeps = resolveDeps(deps);
  return whenItemModel('sitemap item slugs', async () => {
    const entries = resolvedDeps.customGetItemSlugByVariantSlug
      ? normalizeSlugEntries(
          await resolvedDeps.customGetItemSlugByVariantSlug()
        )
      : await withRateDataCache(
          async () => normalizeSlugEntries(await _getItemSlugByVariantSlug()),
          ['rate-item-slug-by-variant'],
          { revalidate: 3600, tags: [RATE_CACHE_TAGS.PRODUCTS] }
        )();
    return new Map(normalizeSlugEntries(entries));
  });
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
  if (resolvedSelection === null) return null;
  const map = await getItemSlugByVariantSlug(deps);
  if (!map) return resolvedSelection === undefined ? null : {};
  const out = new Map<string, string>();
  for (const candidate of denseArrayElements(slugs)) {
    const slug = readNonEmptyString(candidate);
    if (!slug || isUnsafeObjectKey(slug)) continue;
    const mapped = map.get(slug);
    const safeTarget = mapped && !isUnsafeObjectKey(mapped) ? mapped : slug;
    out.set(slug, safeTarget);
  }
  // A slug with no Item maps to itself: it is resolved, so the compare
  // workspace does not read it again on the client (#1294).
  return Object.fromEntries(out);
}
