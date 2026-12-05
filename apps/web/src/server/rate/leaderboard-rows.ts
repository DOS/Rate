import type { MasterProduct } from '@repo/shared-data';
import {
  getCachedFilteredReviewCountsByMaster,
  getCachedMasterProducts,
  getItemCatalogPage,
} from '@/server/rate';
import { withLeaderboardRow } from '@/lib/hero-products';
import { sumCountsByItemRow } from '@/lib/item-directory';
import { VALID_LEADERBOARD_CATEGORIES } from '@/lib/leaderboard-engine';
import { withFormattedDisplayName } from '@/lib/product-display-title';
import type { CanonicalCategorySlug } from '@/lib/rate-domain-core';
import type { FilteredReviewCountsByMaster } from '@/lib/leaderboard-engine';

/** The tab the cached /leaderboard page renders (DOS/Rate#508). */
export const DEFAULT_LEADERBOARD_CATEGORY: CanonicalCategorySlug =
  'smartphones';

export interface LeaderboardRowsDeps {
  readonly getItemCatalogPage?: (
    readBatch: (offset: number, limit: number) => Promise<MasterProduct[]>,
    offset: number,
    limit: number,
    sort?: string
  ) => Promise<MasterProduct[] | null>;
  readonly getCachedMasterProducts?: typeof getCachedMasterProducts;
  readonly getCachedFilteredReviewCountsByMaster?: typeof getCachedFilteredReviewCountsByMaster;
}

const UNSAFE_OBJECT_KEYS = new Set([
  '__proto__',
  'constructor',
  'prototype',
  'toString',
  'valueOf',
  'hasOwnProperty',
  'toLocaleString',
  'isPrototypeOf',
  'propertyIsEnumerable',
]);

const UNSAFE_OBJECT_KEYS_LOWER = new Set([
  '__proto__',
  'constructor',
  'prototype',
  ...Object.getOwnPropertyNames(Object.prototype).map((key) =>
    key.toLowerCase()
  ),
  ...Array.from(UNSAFE_OBJECT_KEYS, (key) => key.toLowerCase()),
]);

const PRODUCT_POLLUTION_GUARD_KEYS = [
  'id',
  'slug',
  'name',
  'brand',
  'model',
  'model_key',
  'variant_name',
  'category_id',
  'category_slug',
  'item_slug',
  'item_variants',
  'images',
  'thumbnail',
  'metadata',
  'specifications',
  'key_specs',
  'min_price',
  'max_price',
  'merchant_count',
  'rating_score',
  'user_rating_weighted',
  'average_rating',
  'total_reviews',
  'storage_gb',
  'screen_size_inch',
  'entity_type',
  'currency',
  'price_unit',
] as const;

const MAX_CLONE_DEPTH = 8;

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
  if (isUnsafeObjectKey(key)) return undefined;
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

const VALID_LEADERBOARD_CATEGORY_BY_SLUG = new Map<
  string,
  CanonicalCategorySlug
>();
for (const category of denseArrayElements(VALID_LEADERBOARD_CATEGORIES)) {
  if (typeof category === 'string' && !isUnsafeObjectKey(category)) {
    VALID_LEADERBOARD_CATEGORY_BY_SLUG.set(
      category,
      category as CanonicalCategorySlug
    );
  }
}

function readNonEmptySafeString(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (!trimmed || isUnsafeObjectKey(value) || isUnsafeObjectKey(trimmed)) {
    return null;
  }
  return trimmed;
}

function cloneSafeValue(value: unknown, depth: number): unknown {
  if (depth >= MAX_CLONE_DEPTH) return undefined;
  if (Array.isArray(value)) {
    return denseArrayElements(value).map((entry) =>
      cloneSafeValue(entry, depth + 1)
    );
  }
  if (isPlainRecord(value)) {
    return cloneSafePlainRecord(value, depth + 1);
  }
  return value;
}

function cloneSafePlainRecord(
  raw: Record<string, unknown>,
  depth = 0
): Record<string, unknown> {
  const entries = new Map<string, unknown>();
  for (const key of Object.keys(raw)) {
    if (isUnsafeObjectKey(key)) continue;
    entries.set(key, cloneSafeValue(ownProp(raw, key), depth));
  }
  return Object.fromEntries(entries);
}

function sanitizeVariantRecord(raw: unknown): Record<string, unknown> | null {
  if (!isPlainRecord(raw)) return null;
  const id = readNonEmptySafeString(ownProp(raw, 'id'));
  if (!id) return null;
  const rawVariantKey = ownProp(raw, 'variant_key');
  if (
    typeof rawVariantKey === 'string' &&
    isUnsafeObjectKey(rawVariantKey.trim())
  ) {
    return null;
  }
  const entries = new Map<string, unknown>();
  for (const key of Object.keys(raw)) {
    if (isUnsafeObjectKey(key)) continue;
    entries.set(key, cloneSafeValue(ownProp(raw, key), 1));
  }
  entries.set('id', id);
  return Object.fromEntries(entries);
}

function shadowPollutedProductKeys(record: Record<string, unknown>): void {
  for (const guardKey of PRODUCT_POLLUTION_GUARD_KEYS) {
    if (
      !Object.prototype.hasOwnProperty.call(record, guardKey) &&
      guardKey in Object.prototype
    ) {
      Object.defineProperty(record, guardKey, {
        value: undefined,
        enumerable: false,
        configurable: true,
        writable: true,
      });
    }
  }
}

function cloneSafeProductRecord(
  raw: unknown,
  requireId: boolean
): MasterProduct | null {
  if (!isPlainRecord(raw)) return null;
  const hasOwnId = Object.prototype.hasOwnProperty.call(raw, 'id');
  const id = readNonEmptySafeString(ownProp(raw, 'id'));
  if (requireId && !id) return null;
  if (hasOwnId && !id) return null;

  const hasOwnSlug = Object.prototype.hasOwnProperty.call(raw, 'slug');
  const rawSlug = hasOwnSlug ? ownProp(raw, 'slug') : undefined;
  if (
    hasOwnSlug &&
    typeof rawSlug === 'string' &&
    isUnsafeObjectKey(rawSlug.trim())
  ) {
    return null;
  }

  const entries = new Map<string, unknown>();
  for (const key of Object.keys(raw)) {
    if (isUnsafeObjectKey(key)) continue;
    if (key === 'id') {
      if (id) entries.set('id', id);
      continue;
    }
    if (key === 'item_variants') {
      const rawVariants = ownProp(raw, 'item_variants');
      if (Array.isArray(rawVariants)) {
        const safeVariants: Record<string, unknown>[] = [];
        for (const candidate of denseArrayElements(rawVariants)) {
          const safeVariant = sanitizeVariantRecord(candidate);
          if (safeVariant) safeVariants.push(safeVariant);
        }
        entries.set('item_variants', safeVariants);
      }
      continue;
    }
    if (key === 'images') {
      const rawImages = ownProp(raw, 'images');
      if (Array.isArray(rawImages)) {
        entries.set(
          'images',
          denseArrayElements(rawImages).filter(
            (item): item is string => typeof item === 'string'
          )
        );
      }
      continue;
    }
    entries.set(key, cloneSafeValue(ownProp(raw, key), 0));
  }

  for (const guardKey of PRODUCT_POLLUTION_GUARD_KEYS) {
    if (!entries.has(guardKey) && guardKey in Object.prototype) {
      entries.set(guardKey, undefined);
    }
  }

  const cloned = Object.fromEntries(entries) as Record<string, unknown>;
  shadowPollutedProductKeys(cloned);
  return cloned as unknown as MasterProduct;
}

function sanitizeMasterProductRows(
  value: unknown,
  requireId: boolean
): MasterProduct[] {
  const out: MasterProduct[] = [];
  for (const candidate of denseArrayElements(value)) {
    const safeRow = cloneSafeProductRecord(candidate, requireId);
    if (safeRow) out.push(safeRow);
  }
  return out;
}

function sanitizeCountsMap(raw: unknown): Map<string, number> {
  const out = new Map<string, number>();
  if (!isPlainRecord(raw)) return out;
  for (const key of Object.keys(raw)) {
    if (!key || isUnsafeObjectKey(key) || isUnsafeObjectKey(key.trim())) {
      continue;
    }
    const value = ownProp(raw, key);
    if (typeof value === 'number' && Number.isFinite(value) && value >= 0) {
      out.set(key, value);
    }
  }
  return out;
}

function mapToNullProtoCountsRecord(
  countsMap: ReadonlyMap<string, number>
): Record<string, number> {
  const out = Object.create(null) as Record<string, number>;
  for (const [key, value] of countsMap.entries()) {
    if (!key || isUnsafeObjectKey(key)) continue;
    Object.defineProperty(out, key, {
      value,
      enumerable: true,
      configurable: true,
      writable: true,
    });
  }
  return out;
}

function sanitizeCountsRecord(raw: unknown): Record<string, number> {
  return Object.fromEntries(sanitizeCountsMap(raw));
}

function resolveLeaderboardDeps(deps?: LeaderboardRowsDeps): {
  readCatalogPage: NonNullable<LeaderboardRowsDeps['getItemCatalogPage']>;
  readCachedMasterProducts: typeof getCachedMasterProducts;
  readCachedFilteredCounts: typeof getCachedFilteredReviewCountsByMaster;
} {
  const safeDeps = isPlainRecord(deps) ? deps : null;
  const rawCatalogPage = safeDeps
    ? ownProp(safeDeps, 'getItemCatalogPage')
    : undefined;
  const rawMasterProducts = safeDeps
    ? ownProp(safeDeps, 'getCachedMasterProducts')
    : undefined;
  const rawFilteredCounts = safeDeps
    ? ownProp(safeDeps, 'getCachedFilteredReviewCountsByMaster')
    : undefined;
  return {
    readCatalogPage:
      typeof rawCatalogPage === 'function'
        ? (rawCatalogPage as NonNullable<
            LeaderboardRowsDeps['getItemCatalogPage']
          >)
        : getItemCatalogPage,
    readCachedMasterProducts:
      typeof rawMasterProducts === 'function'
        ? (rawMasterProducts as typeof getCachedMasterProducts)
        : getCachedMasterProducts,
    readCachedFilteredCounts:
      typeof rawFilteredCounts === 'function'
        ? (rawFilteredCounts as typeof getCachedFilteredReviewCountsByMaster)
        : getCachedFilteredReviewCountsByMaster,
  };
}

/**
 * The 100 best-rated Items of one category: one global top 100 could leave a
 * whole category out of its own tab (DOS/Rate#473). RATE_ITEM_MODEL on: read
 * past the first 100 variants so sizes do not crowd a tab (#1155, #1275);
 * off: the 100 best-rated variants as before.
 */
export async function getLeaderboardCategoryProducts(
  categorySlug: CanonicalCategorySlug,
  deps?: LeaderboardRowsDeps
): Promise<MasterProduct[]> {
  const normalizedCategory = parseLeaderboardCategory(categorySlug);
  if (!normalizedCategory) return [];

  const { readCatalogPage, readCachedMasterProducts } =
    resolveLeaderboardDeps(deps);
  const items = await readCatalogPage(
    async (offset, limit) => {
      const batch = await readCachedMasterProducts({
        categorySlug: normalizedCategory,
        limit,
        offset,
        sort: 'rating_desc',
      });
      return sanitizeMasterProductRows(batch, true);
    },
    0,
    100,
    'rating_desc'
  );
  if (items !== null && items !== undefined) {
    return sanitizeMasterProductRows(items, true);
  }
  const fallback = await readCachedMasterProducts({
    categorySlug: normalizedCategory,
    limit: 100,
    sort: 'rating_desc',
  });
  return sanitizeMasterProductRows(fallback, true);
}

/** Counts of excluded reviews; none shown when the read fails (#1139). */
export async function getLeaderboardFilteredCounts(
  deps?: LeaderboardRowsDeps
): Promise<Record<string, number>> {
  const { readCachedFilteredCounts } = resolveLeaderboardDeps(deps);
  try {
    const raw = await readCachedFilteredCounts();
    return sanitizeCountsRecord(raw);
  } catch {
    return {};
  }
}

/**
 * The counts of reviews kept out of the rating for just these rows: each
 * row's own id, its Item's sizes summed (#1275). The explorer needs no others.
 */
export function filteredCountsForRows(
  rows: readonly MasterProduct[],
  countsByMaster: Readonly<Record<string, number>>
): FilteredReviewCountsByMaster {
  const safeRows = sanitizeMasterProductRows(rows, true);
  if (safeRows.length === 0) return {};
  const countsMap = sanitizeCountsMap(countsByMaster);
  const nullProtoCounts = mapToNullProtoCountsRecord(countsMap);
  const summed = sumCountsByItemRow(safeRows as never, nullProtoCounts);
  const outMap = new Map<string, number>();
  for (const row of safeRows) {
    const ids = new Set<string>([row.id]);
    const variants = ownProp(
      row as unknown as Record<string, unknown>,
      'item_variants'
    );
    for (const variant of denseArrayElements(variants)) {
      if (!isPlainRecord(variant)) continue;
      const variantId = readNonEmptySafeString(ownProp(variant, 'id'));
      if (variantId) ids.add(variantId);
    }
    for (const id of ids) {
      if (isUnsafeObjectKey(id)) continue;
      const value = ownProp(summed as Record<string, unknown>, id);
      if (typeof value === 'number' && Number.isFinite(value) && value >= 0) {
        outMap.set(id, value);
      }
    }
  }
  return Object.fromEntries(outMap);
}

/** What the explorer receives for a category: slim rows and their counts. */
export interface LeaderboardCategoryPayload {
  readonly category: CanonicalCategorySlug;
  readonly rows: MasterProduct[];
  readonly filteredReviewCounts: FilteredReviewCountsByMaster;
}

export function buildLeaderboardCategoryPayload(
  category: CanonicalCategorySlug,
  products: readonly MasterProduct[],
  locale: string,
  countsByMaster: Readonly<Record<string, number>>,
  options: { readonly namesFormatted?: boolean } = {}
): LeaderboardCategoryPayload {
  const safeCategory = parseLeaderboardCategory(category);
  if (!safeCategory) {
    return {
      category: DEFAULT_LEADERBOARD_CATEGORY,
      rows: [],
      filteredReviewCounts: {},
    };
  }
  const safeLocale =
    typeof locale === 'string' && locale.trim() ? locale : 'vi';
  const safeOptions = isPlainRecord(options) ? options : null;
  const namesFormatted = safeOptions
    ? ownProp(safeOptions, 'namesFormatted') === true
    : false;
  const safeProducts = sanitizeMasterProductRows(products, false);
  const formatted = namesFormatted
    ? safeProducts
    : safeProducts.map((p) =>
        withFormattedDisplayName(p, safeLocale, { categorySlug: safeCategory })
      );
  const slimRows = formatted.map(withLeaderboardRow) as MasterProduct[];
  for (const row of slimRows) {
    if (isPlainRecord(row)) {
      shadowPollutedProductKeys(row);
    }
  }
  return {
    category: safeCategory,
    rows: slimRows,
    filteredReviewCounts: filteredCountsForRows(formatted, countsByMaster),
  };
}

/** A category tab from a query value, or null when it is not a tab. */
export function parseLeaderboardCategory(
  raw: string | null
): CanonicalCategorySlug | null {
  if (typeof raw !== 'string') return null;
  const slug = raw
    .replace(/\p{Cc}+/gu, '')
    .trim()
    .toLowerCase();
  if (!slug || isUnsafeObjectKey(slug)) return null;
  return VALID_LEADERBOARD_CATEGORY_BY_SLUG.get(slug) ?? null;
}
