import 'server-only';
import { cache } from 'react';
import type { MasterProduct } from '@repo/shared-data';
import {
  getCachedFilteredReviewCountsByMaster,
  getCachedMasterProducts,
  getRateClient,
} from '@/server/rate';
import { RateDataUnavailableError } from '@/lib/rate-api';
import { createLogger } from '@/lib/logger';
import {
  isMissingSchemaTableError,
  isRateDataUnavailableError,
} from '@/lib/isr-guards';
import {
  RATE_CACHE_TAGS,
  categoryCacheTag,
  withRateDataCache,
} from '@/server/rate/cache-tags';
import { getItemCatalogPageWithStatus } from '@/server/rate/item-directory';
import { withLeaderboardRow } from '@/lib/hero-products';
import { sumCountsByItemRow } from '@/lib/item-directory';
import {
  VALID_LEADERBOARD_CATEGORIES,
  displayedScore5,
  scoreMasterProductForLeaderboard,
} from '@/lib/leaderboard-engine';
import {
  defaultHubPreviewItemHref,
  type LeaderboardHubCategoryPreview,
  type LeaderboardHubPreviewItem,
} from '@/lib/leaderboard-hub';
import {
  formatListingPrice,
  sanitizeCurrencyPriceValue,
} from '@/lib/locale-format';
import { withFormattedDisplayName } from '@/lib/product-display-title';
import { isOfficialLogoUrl } from '@/lib/place-photo-bridge';
import {
  MAX_VALID_VND_PRICE,
  isOrganizationCategorySlug,
  resolveListingPriceCurrency,
  type CanonicalCategorySlug,
} from '@/lib/rate-domain-core';
import type { FilteredReviewCountsByMaster } from '@/lib/leaderboard-engine';
import {
  HAS_CONTROL_CHAR_RE,
  appendItem,
  isPlainRecord,
  normalizeZero,
  safeIsArray,
  safeIsError,
  setOwnProperty,
} from '@/lib/client-guards';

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
  readonly getItemCatalogPageWithStatus?: (
    readBatch: (offset: number, limit: number) => Promise<MasterProduct[]>,
    offset: number,
    limit: number,
    sort?: string
  ) => Promise<{
    readonly rows: MasterProduct[] | null;
    readonly itemModelActive?: boolean;
    readonly degraded: boolean;
  }>;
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
  'expert_score_origin',
  'expert_review_count',
  'entity_type',
  'currency',
  'price_unit',
] as const;

const MAX_CLONE_DEPTH = 8;
const MAX_ARRAY_ELEMENTS = 5_000;
const MAX_RECORD_KEYS = 500;
const ARRAY_INDEX_RE = /^(?:0|[1-9]\d*)$/;
const CONTROL_CHAR_RE = /\p{Cc}+/gu;
const HAS_LONE_SURROGATE_RE =
  /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

const NON_NEGATIVE_PRODUCT_NUMBER_KEYS: ReadonlySet<string> = new Set([
  'min_price',
  'max_price',
  'merchant_count',
  'rating_score',
  'user_rating_weighted',
  'average_rating',
  'total_reviews',
  'authentic_review_count',
  'expert_rating',
  'expert_review_count',
  'storage_gb',
  'screen_size_inch',
]);

function isUnsafeObjectKey(key: string): boolean {
  return (
    UNSAFE_OBJECT_KEYS.has(key) ||
    UNSAFE_OBJECT_KEYS_LOWER.has(key.toLowerCase())
  );
}

function safeHasOwn(record: unknown, key: PropertyKey): boolean {
  if (record === null || typeof record !== 'object') return false;
  try {
    return Object.hasOwn(record, key);
  } catch {
    return false;
  }
}

function safeGetOwn(record: unknown, key: string): unknown {
  if (!isPlainRecord(record) || isUnsafeObjectKey(key)) return undefined;
  try {
    return Object.hasOwn(record, key) ? record[key] : undefined;
  } catch {
    return undefined;
  }
}

function safeOwnKeys(
  record: Record<string, unknown>,
  limit = MAX_RECORD_KEYS
): string[] {
  let keys: string[];
  try {
    keys = Object.keys(record);
  } catch {
    return [];
  }
  if (keys.length <= limit) return keys;
  const out: string[] = [];
  for (let i = 0; i < limit; i += 1) {
    appendItem(out, keys[i]!);
  }
  return out;
}

function safeArrayLength(arr: readonly unknown[]): number {
  try {
    const len = arr.length;
    return typeof len === 'number' && Number.isSafeInteger(len) && len >= 0
      ? len
      : 0;
  } catch {
    return 0;
  }
}

function isArrayIndexKey(key: string, length: number): boolean {
  if (!ARRAY_INDEX_RE.test(key)) return false;
  const index = Number(key);
  return Number.isSafeInteger(index) && index >= 0 && index < length;
}

function denseArrayElements(
  value: unknown,
  limit = MAX_ARRAY_ELEMENTS
): unknown[] {
  const out: unknown[] = [];
  if (!safeIsArray(value) || limit <= 0) return out;
  const length = safeArrayLength(value);
  if (length === 0) return out;
  let keys: string[];
  try {
    keys = Object.getOwnPropertyNames(value);
  } catch {
    return out;
  }
  for (let i = 0; i < keys.length && out.length < limit; i += 1) {
    const key = keys[i]!;
    if (!isArrayIndexKey(key, length)) continue;
    try {
      if (!Object.hasOwn(value, key)) continue;
      appendItem(out, value[Number(key)]);
    } catch {
      // Ignore throwing getters on individual array slots.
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
  if (typeof value !== 'string' || HAS_LONE_SURROGATE_RE.test(value)) {
    return null;
  }
  const trimmed = value.trim();
  if (!trimmed || isUnsafeObjectKey(value) || isUnsafeObjectKey(trimmed)) {
    return null;
  }
  return trimmed;
}

function cloneSafeValue(value: unknown, depth: number): unknown {
  if (depth >= MAX_CLONE_DEPTH) return undefined;
  if (typeof value === 'number') {
    return Number.isFinite(value) ? normalizeZero(value) : undefined;
  }
  if (safeIsArray(value)) {
    const elements = denseArrayElements(value);
    const out: unknown[] = [];
    for (let i = 0; i < elements.length; i += 1) {
      appendItem(out, cloneSafeValue(elements[i], depth + 1));
    }
    return out;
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
  const out: Record<string, unknown> = {};
  const keys = safeOwnKeys(raw);
  for (let i = 0; i < keys.length; i += 1) {
    const key = keys[i]!;
    if (isUnsafeObjectKey(key)) continue;
    setOwnProperty(out, key, cloneSafeValue(safeGetOwn(raw, key), depth));
  }
  return out;
}

function sanitizeVariantRecord(raw: unknown): Record<string, unknown> | null {
  if (!isPlainRecord(raw)) return null;
  const id = readNonEmptySafeString(safeGetOwn(raw, 'id'));
  if (!id) return null;
  const rawVariantKey = safeGetOwn(raw, 'variant_key');
  if (
    typeof rawVariantKey === 'string' &&
    (HAS_LONE_SURROGATE_RE.test(rawVariantKey) ||
      isUnsafeObjectKey(rawVariantKey.trim()))
  ) {
    return null;
  }
  const out: Record<string, unknown> = {};
  const keys = safeOwnKeys(raw);
  for (let i = 0; i < keys.length; i += 1) {
    const key = keys[i]!;
    if (isUnsafeObjectKey(key)) continue;
    setOwnProperty(out, key, cloneSafeValue(safeGetOwn(raw, key), 1));
  }
  setOwnProperty(out, 'id', id);
  return out;
}

function shadowPollutedProductKeys(record: Record<string, unknown>): void {
  for (let i = 0; i < PRODUCT_POLLUTION_GUARD_KEYS.length; i += 1) {
    const guardKey = PRODUCT_POLLUTION_GUARD_KEYS[i]!;
    if (!safeHasOwn(record, guardKey) && guardKey in Object.prototype) {
      setOwnProperty(record, guardKey, undefined, false);
    }
  }
}

const SKIPPED_LEADERBOARD_SOURCE_KEYS: ReadonlySet<string> = new Set([
  'description',
  'expert_review_summary',
  'spec_provenance',
]);

function cloneSafeProductRecord(
  raw: unknown,
  requireId: boolean,
  slim = false
): MasterProduct | null {
  if (!isPlainRecord(raw)) return null;
  const hasOwnId = safeHasOwn(raw, 'id');
  const id = readNonEmptySafeString(safeGetOwn(raw, 'id'));
  if (requireId && !id) return null;
  if (hasOwnId && !id) return null;

  const hasOwnSlug = safeHasOwn(raw, 'slug');
  const rawSlug = hasOwnSlug ? safeGetOwn(raw, 'slug') : undefined;
  if (
    hasOwnSlug &&
    typeof rawSlug === 'string' &&
    (HAS_LONE_SURROGATE_RE.test(rawSlug) || isUnsafeObjectKey(rawSlug.trim()))
  ) {
    return null;
  }

  const out: Record<string, unknown> = {};
  const keys = safeOwnKeys(raw);
  for (let i = 0; i < keys.length; i += 1) {
    const key = keys[i]!;
    if (isUnsafeObjectKey(key)) continue;
    if (slim && SKIPPED_LEADERBOARD_SOURCE_KEYS.has(key)) continue;
    if (key === 'id') {
      if (id) setOwnProperty(out, 'id', id);
      continue;
    }
    if (slim && key === 'key_specs') {
      const rawKeySpecs = safeGetOwn(raw, 'key_specs');
      if (isPlainRecord(rawKeySpecs)) {
        const cleanKeySpecs: Record<string, unknown> = {};
        const ksKeys = safeOwnKeys(rawKeySpecs);
        for (let j = 0; j < ksKeys.length; j += 1) {
          const ksKey = ksKeys[j]!;
          if (isUnsafeObjectKey(ksKey) || ksKey === 'price_spread_audit') {
            continue;
          }
          setOwnProperty(
            cleanKeySpecs,
            ksKey,
            cloneSafeValue(safeGetOwn(rawKeySpecs, ksKey), 1)
          );
        }
        setOwnProperty(out, 'key_specs', cleanKeySpecs);
      } else if (rawKeySpecs === null) {
        setOwnProperty(out, 'key_specs', null);
      }
      continue;
    }
    if (key === 'item_variants') {
      const rawVariants = safeGetOwn(raw, 'item_variants');
      if (safeIsArray(rawVariants)) {
        const safeVariants: Record<string, unknown>[] = [];
        const variantElements = denseArrayElements(rawVariants);
        for (let j = 0; j < variantElements.length; j += 1) {
          const safeVariant = sanitizeVariantRecord(variantElements[j]);
          if (safeVariant) appendItem(safeVariants, safeVariant);
        }
        setOwnProperty(out, 'item_variants', safeVariants);
      }
      continue;
    }
    if (key === 'images') {
      const rawImages = safeGetOwn(raw, 'images');
      if (safeIsArray(rawImages)) {
        const safeImages: string[] = [];
        const imageElements = denseArrayElements(rawImages);
        for (let j = 0; j < imageElements.length; j += 1) {
          const item = imageElements[j];
          if (typeof item === 'string' && !HAS_LONE_SURROGATE_RE.test(item)) {
            appendItem(safeImages, item);
          }
        }
        setOwnProperty(out, 'images', safeImages);
      }
      continue;
    }
    const rawValue = safeGetOwn(raw, key);
    if (NON_NEGATIVE_PRODUCT_NUMBER_KEYS.has(key)) {
      if (typeof rawValue === 'number') {
        if (Number.isFinite(rawValue) && rawValue >= 0) {
          setOwnProperty(out, key, normalizeZero(rawValue));
        }
        continue;
      }
      if (rawValue === null) {
        setOwnProperty(out, key, null);
        continue;
      }
    }
    setOwnProperty(out, key, cloneSafeValue(rawValue, 0));
  }

  shadowPollutedProductKeys(out);
  return out as unknown as MasterProduct;
}

function sanitizeMasterProductRows(
  value: unknown,
  requireId: boolean,
  slim = false
): MasterProduct[] {
  const out: MasterProduct[] = [];
  const elements = denseArrayElements(value);
  for (let i = 0; i < elements.length; i += 1) {
    const safeRow = cloneSafeProductRecord(elements[i], requireId, slim);
    if (safeRow) appendItem(out, safeRow);
  }
  return out;
}

function sanitizeCountsMap(raw: unknown): Map<string, number> {
  const out = new Map<string, number>();
  if (!isPlainRecord(raw)) return out;
  const keys = safeOwnKeys(raw, MAX_ARRAY_ELEMENTS);
  for (let i = 0; i < keys.length; i += 1) {
    const key = keys[i]!;
    if (
      !key ||
      HAS_LONE_SURROGATE_RE.test(key) ||
      isUnsafeObjectKey(key) ||
      isUnsafeObjectKey(key.trim())
    ) {
      continue;
    }
    const value = safeGetOwn(raw, key);
    if (typeof value === 'number' && Number.isFinite(value) && value >= 0) {
      out.set(key, normalizeZero(value));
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
    setOwnProperty(out, key, normalizeZero(value), true);
  }
  return out;
}

function sanitizeCountsRecord(raw: unknown): Record<string, number> {
  const countsMap = sanitizeCountsMap(raw);
  const out: Record<string, number> = {};
  for (const [key, value] of countsMap.entries()) {
    if (!key || isUnsafeObjectKey(key)) continue;
    setOwnProperty(out, key, normalizeZero(value), true);
  }
  return out;
}

function resolveLeaderboardDeps(deps?: LeaderboardRowsDeps): {
  customCatalogPage: LeaderboardRowsDeps['getItemCatalogPage'] | null;
  customCatalogPageWithStatus:
    LeaderboardRowsDeps['getItemCatalogPageWithStatus'] | null;
  readCachedMasterProducts: typeof getCachedMasterProducts;
  readCachedFilteredCounts: typeof getCachedFilteredReviewCountsByMaster;
} {
  const safeDeps = isPlainRecord(deps) ? deps : null;
  const rawCatalogPage = safeDeps
    ? safeGetOwn(safeDeps, 'getItemCatalogPage')
    : undefined;
  const rawCatalogPageWithStatus = safeDeps
    ? safeGetOwn(safeDeps, 'getItemCatalogPageWithStatus')
    : undefined;
  const rawMasterProducts = safeDeps
    ? safeGetOwn(safeDeps, 'getCachedMasterProducts')
    : undefined;
  const rawFilteredCounts = safeDeps
    ? safeGetOwn(safeDeps, 'getCachedFilteredReviewCountsByMaster')
    : undefined;
  return {
    customCatalogPage:
      typeof rawCatalogPage === 'function'
        ? (rawCatalogPage as NonNullable<
            LeaderboardRowsDeps['getItemCatalogPage']
          >)
        : null,
    customCatalogPageWithStatus:
      typeof rawCatalogPageWithStatus === 'function'
        ? (rawCatalogPageWithStatus as NonNullable<
            LeaderboardRowsDeps['getItemCatalogPageWithStatus']
          >)
        : null,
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

export interface LeaderboardCategoryProductsResult {
  readonly rows: MasterProduct[];
  readonly degraded: boolean;
}

class LeaderboardCategoryDegradedError extends Error {
  readonly fallbackRows: MasterProduct[];
  constructor(fallbackRows: MasterProduct[]) {
    super('leaderboard category products degraded');
    this.name = 'LeaderboardCategoryDegradedError';
    this.fallbackRows = fallbackRows;
  }
}

const _getCachedLeaderboardCategoryRows = cache(
  (categorySlug: CanonicalCategorySlug) =>
    withRateDataCache(
      async (safeCategory: CanonicalCategorySlug): Promise<MasterProduct[]> => {
        const readBatch = async (offset: number, limit: number) => {
          const batch = await getCachedMasterProducts({
            categorySlug: safeCategory,
            limit,
            offset,
            sort: 'rating_desc',
          });
          return sanitizeMasterProductRows(batch, true, true);
        };
        const pageResult = await getItemCatalogPageWithStatus(
          readBatch,
          0,
          100,
          'rating_desc'
        );
        const rawItems =
          pageResult.rows !== null && pageResult.rows !== undefined
            ? pageResult.rows
            : await getCachedMasterProducts({
                categorySlug: safeCategory,
                limit: 100,
                sort: 'rating_desc',
              });
        const safeRows = sanitizeMasterProductRows(rawItems, true, true);
        if (pageResult.degraded) {
          throw new LeaderboardCategoryDegradedError(safeRows);
        }
        return safeRows;
      },
      ['rate-leaderboard-category-rows', categorySlug],
      {
        // Match the inner getCachedMasterProducts / item-links TTL (3600s) so
        // nested unstable_cache never forces 6x more DB refreshes (#7082).
        revalidate: 3600,
        tags: [RATE_CACHE_TAGS.PRODUCTS, categoryCacheTag(categorySlug)],
      }
    )(categorySlug)
);

/**
 * Status-bearing companion to `getLeaderboardCategoryProducts` that surfaces
 * whether the Item catalog grouping degraded due to a transient `items` DB
 * outage so CDN-facing routes can emit `Cache-Control: no-store`.
 */
export async function getLeaderboardCategoryProductsWithStatus(
  categorySlug: CanonicalCategorySlug,
  deps?: LeaderboardRowsDeps
): Promise<LeaderboardCategoryProductsResult> {
  const normalizedCategory = parseLeaderboardCategory(categorySlug);
  if (!normalizedCategory) return { rows: [], degraded: false };

  const {
    customCatalogPage,
    customCatalogPageWithStatus,
    readCachedMasterProducts,
  } = resolveLeaderboardDeps(deps);
  const hasCustomDeps =
    customCatalogPage !== null ||
    customCatalogPageWithStatus !== null ||
    readCachedMasterProducts !== getCachedMasterProducts;

  if (!hasCustomDeps) {
    try {
      const rows = await _getCachedLeaderboardCategoryRows(normalizedCategory);
      return { rows, degraded: false };
    } catch (err) {
      if (err instanceof LeaderboardCategoryDegradedError) {
        return { rows: err.fallbackRows, degraded: true };
      }
      throw err;
    }
  }

  const readBatch = async (offset: number, limit: number) => {
    const batch = await readCachedMasterProducts({
      categorySlug: normalizedCategory,
      limit,
      offset,
      sort: 'rating_desc',
    });
    return sanitizeMasterProductRows(batch, true);
  };

  let items: MasterProduct[] | null | undefined;
  let degraded = false;
  if (customCatalogPageWithStatus) {
    const pageResult = await customCatalogPageWithStatus(
      readBatch,
      0,
      100,
      'rating_desc'
    );
    items = isPlainRecord(pageResult)
      ? (safeGetOwn(pageResult, 'rows') as MasterProduct[] | null | undefined)
      : null;
    degraded =
      !isPlainRecord(pageResult) || safeGetOwn(pageResult, 'degraded') === true;
  } else if (customCatalogPage) {
    items = await customCatalogPage(readBatch, 0, 100, 'rating_desc');
  } else {
    const pageResult = await getItemCatalogPageWithStatus(
      readBatch,
      0,
      100,
      'rating_desc'
    );
    items = pageResult.rows;
    degraded = pageResult.degraded;
  }

  if (items !== null && items !== undefined) {
    return {
      rows: sanitizeMasterProductRows(items, true),
      degraded,
    };
  }
  const fallback = await readCachedMasterProducts({
    categorySlug: normalizedCategory,
    limit: 100,
    sort: 'rating_desc',
  });
  return {
    rows: sanitizeMasterProductRows(fallback, true),
    degraded,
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
  const { rows } = await getLeaderboardCategoryProductsWithStatus(
    categorySlug,
    deps
  );
  return rows;
}

export interface LeaderboardFilteredCountsResult {
  readonly counts: Record<string, number>;
  readonly degraded: boolean;
}

/**
 * Counts of excluded reviews along with whether the read degraded so
 * CDN-facing routes can emit `Cache-Control: no-store` instead of caching
 * zeroed blocked-review counts with `s-maxage` (DOS/Rate#4895).
 */
export async function getLeaderboardFilteredCountsWithStatus(
  deps?: LeaderboardRowsDeps
): Promise<LeaderboardFilteredCountsResult> {
  const { readCachedFilteredCounts } = resolveLeaderboardDeps(deps);
  try {
    const raw = await readCachedFilteredCounts();
    return {
      counts: sanitizeCountsRecord(raw),
      degraded: false,
    };
  } catch (err) {
    if (isMissingSchemaTableError(err)) {
      return {
        counts: {},
        degraded: false,
      };
    }
    return {
      counts: {},
      degraded: true,
    };
  }
}

/** Counts of excluded reviews; none shown when the read fails (#1139). */
export async function getLeaderboardFilteredCounts(
  deps?: LeaderboardRowsDeps
): Promise<Record<string, number>> {
  const { counts } = await getLeaderboardFilteredCountsWithStatus(deps);
  return counts;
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
  const out: Record<string, number> = {};
  for (let i = 0; i < safeRows.length; i += 1) {
    const row = safeRows[i]!;
    const ids = new Set<string>([row.id]);
    const variants = safeGetOwn(
      row as unknown as Record<string, unknown>,
      'item_variants'
    );
    const variantElements = denseArrayElements(variants);
    for (let j = 0; j < variantElements.length; j += 1) {
      const variant = variantElements[j];
      if (!isPlainRecord(variant)) continue;
      const variantId = readNonEmptySafeString(safeGetOwn(variant, 'id'));
      if (variantId) ids.add(variantId);
    }
    for (const id of ids) {
      if (isUnsafeObjectKey(id)) continue;
      const value = safeGetOwn(summed as Record<string, unknown>, id);
      if (typeof value === 'number' && Number.isFinite(value) && value >= 0) {
        setOwnProperty(out, id, normalizeZero(value), true);
      }
    }
  }
  return out;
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
  const cleanedLocale =
    typeof locale === 'string' && !HAS_LONE_SURROGATE_RE.test(locale)
      ? locale.replace(CONTROL_CHAR_RE, '').trim()
      : '';
  const safeLocale = cleanedLocale || 'vi';
  const safeOptions = isPlainRecord(options) ? options : null;
  const namesFormatted = safeOptions
    ? safeGetOwn(safeOptions, 'namesFormatted') === true
    : false;
  const safeProducts = sanitizeMasterProductRows(products, false);
  const formatted: MasterProduct[] = [];
  if (namesFormatted) {
    for (let i = 0; i < safeProducts.length; i += 1) {
      appendItem(formatted, safeProducts[i]!);
    }
  } else {
    for (let i = 0; i < safeProducts.length; i += 1) {
      appendItem(
        formatted,
        withFormattedDisplayName(safeProducts[i]!, safeLocale, {
          categorySlug: safeCategory,
        })
      );
    }
  }
  const mappedRows = formatted.map(withLeaderboardRow) as MasterProduct[];
  const slimRows: MasterProduct[] = [];
  for (let i = 0; i < mappedRows.length; i += 1) {
    const slim = mappedRows[i]!;
    if (isPlainRecord(slim)) {
      shadowPollutedProductKeys(slim);
    }
    appendItem(slimRows, slim);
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
  if (typeof raw !== 'string' || HAS_LONE_SURROGATE_RE.test(raw)) return null;
  const slug = raw.replace(CONTROL_CHAR_RE, '').trim().toLowerCase();
  if (!slug || isUnsafeObjectKey(slug)) return null;
  return VALID_LEADERBOARD_CATEGORY_BY_SLUG.get(slug) ?? null;
}

type ViewCountsRpcClient = {
  rpc?: (
    fn: string,
    args: Record<string, unknown>
  ) => PromiseLike<{ data?: unknown; error?: unknown; status?: unknown }>;
};

const log = createLogger('server.rate.leaderboard-rows');

const MISSING_VIEW_COUNTS_RPC_CODES = new Set([
  '42883',
  'PGRST202',
  'PGRST205',
  '42P01',
  '42501',
  '404',
]);

class MissingCategoryViewCountsRpcError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'MissingCategoryViewCountsRpcError';
  }
}

type SafeOwnPropRead =
  | { readonly ok: true; readonly present: boolean; readonly value: unknown }
  | { readonly ok: false };

function safeReadOwnObjectProp(target: unknown, key: string): SafeOwnPropRead {
  if (!target || typeof target !== 'object' || safeIsArray(target)) {
    return { ok: false };
  }
  try {
    const present = Object.prototype.hasOwnProperty.call(target, key);
    return {
      ok: true,
      present,
      value: present ? (target as Record<string, unknown>)[key] : undefined,
    };
  } catch {
    return { ok: false };
  }
}

function isSafePlainRecord(value: unknown): value is Record<string, unknown> {
  if (!isPlainRecord(value)) return false;
  try {
    if (Object.prototype.hasOwnProperty.call(value, '__proto__')) {
      return false;
    }
    Object.getOwnPropertyNames(value);
    return true;
  } catch {
    return false;
  }
}

function isReadableRpcErrorObject(
  value: unknown
): value is Record<string, unknown> | Error {
  if (!value || typeof value !== 'object' || safeIsArray(value)) {
    return false;
  }
  if (!safeIsError(value) && !isPlainRecord(value)) {
    return false;
  }
  try {
    if (Object.prototype.hasOwnProperty.call(value, '__proto__')) {
      return false;
    }
    Object.getOwnPropertyNames(value);
    return true;
  } catch {
    return false;
  }
}

function isPermissionDeniedErrorCode(error: unknown): boolean {
  const codeProp = safeReadOwnObjectProp(error, 'code');
  if (!codeProp.ok || !codeProp.present || typeof codeProp.value !== 'string') {
    return false;
  }
  if (
    HAS_CONTROL_CHAR_RE.test(codeProp.value) ||
    HAS_LONE_SURROGATE_RE.test(codeProp.value)
  ) {
    return false;
  }
  return codeProp.value.trim().toUpperCase() === '42501';
}

function readSafeErrorMessage(error: unknown): string {
  if (typeof error === 'string') return error;
  try {
    if (error instanceof Error && typeof error.message === 'string') {
      return error.message;
    }
  } catch {
    return '';
  }
  const ownMsg = safeReadOwnObjectProp(error, 'message');
  if (ownMsg.ok && ownMsg.present && typeof ownMsg.value === 'string') {
    return ownMsg.value;
  }
  return '';
}

function parseEnvelopeHttpStatus(raw: unknown): {
  readonly ok: boolean;
  readonly status: number | null;
} {
  if (raw === undefined) {
    return { ok: true, status: null };
  }
  if (typeof raw === 'number') {
    if (
      Object.is(raw, -0) ||
      !Number.isInteger(raw) ||
      raw < 100 ||
      raw >= 600
    ) {
      return { ok: false, status: null };
    }
    return { ok: true, status: raw };
  }
  if (typeof raw === 'string') {
    if (
      raw.length === 0 ||
      raw.length > 16 ||
      HAS_CONTROL_CHAR_RE.test(raw) ||
      HAS_LONE_SURROGATE_RE.test(raw)
    ) {
      return { ok: false, status: null };
    }
    if (/^ *[1-5][0-9]{2} *$/.test(raw)) {
      return { ok: true, status: Number(raw.trim()) };
    }
    return { ok: false, status: null };
  }
  return { ok: false, status: null };
}

function isNonActionableRpcStatus(status: number | null): boolean {
  return (
    status !== null &&
    (status < 200 ||
      status === 204 ||
      status === 205 ||
      (status >= 300 && status < 400) ||
      status === 429 ||
      status >= 500)
  );
}

function isHealthyRpcSuccessStatus(status: number | null): boolean {
  return (
    status === null ||
    (status >= 200 && status < 300 && status !== 204 && status !== 205)
  );
}

function readValidatedRpcDataRows(
  rawData: unknown,
  limit: number
): unknown[] | null {
  if (!safeIsArray(rawData)) {
    return null;
  }
  try {
    if (Object.getPrototypeOf(rawData) !== Array.prototype) {
      return null;
    }
    if (Object.prototype.hasOwnProperty.call(rawData, '__proto__')) {
      return null;
    }
  } catch {
    return null;
  }
  let rawLength: unknown;
  try {
    rawLength = rawData.length;
  } catch {
    return null;
  }
  if (
    typeof rawLength !== 'number' ||
    Object.is(rawLength, -0) ||
    !Number.isSafeInteger(rawLength) ||
    rawLength < 0
  ) {
    return null;
  }
  let ownNames: string[];
  try {
    ownNames = Object.getOwnPropertyNames(rawData);
    Object.keys(rawData);
  } catch {
    return null;
  }
  const out: unknown[] = [];
  if (rawLength === 0) {
    for (let i = 0; i < ownNames.length; i += 1) {
      if (ARRAY_INDEX_RE.test(ownNames[i]!)) {
        return null;
      }
    }
    return out;
  }
  const maxRows =
    typeof limit === 'number' && Number.isFinite(limit) && limit > 0
      ? Math.min(Math.trunc(limit), MAX_ARRAY_ELEMENTS)
      : 0;
  for (let i = 0; i < ownNames.length && out.length < maxRows; i += 1) {
    const key = ownNames[i]!;
    if (!isArrayIndexKey(key, rawLength)) continue;
    try {
      if (!Object.hasOwn(rawData, key)) continue;
      appendItem(out, rawData[Number(key)]);
    } catch {
      return null;
    }
  }
  return out;
}

function isMissingViewCountsRpcError(
  error: unknown,
  responseStatus?: unknown
): boolean {
  const parsedEnvelopeStatus = parseEnvelopeHttpStatus(responseStatus);
  if (
    !parsedEnvelopeStatus.ok ||
    isNonActionableRpcStatus(parsedEnvelopeStatus.status)
  ) {
    return false;
  }
  if (!isReadableRpcErrorObject(error)) {
    return false;
  }
  // An explicit RateDataUnavailableError was already classified as a runtime
  // outage (stripping its original Postgres/PostgREST code and HTTP status);
  // never reclassify it as missing schema via code or substring heuristics.
  if (isRateDataUnavailableError(error)) {
    return false;
  }
  const nameProp = safeReadOwnObjectProp(error, 'name');
  const statusProp = safeReadOwnObjectProp(error, 'status');
  const codeProp = safeReadOwnObjectProp(error, 'code');
  const messageProp = safeReadOwnObjectProp(error, 'message');
  if (!nameProp.ok || !statusProp.ok || !codeProp.ok || !messageProp.ok) {
    return false;
  }
  let errorInstanceName: unknown = undefined;
  let errorInstanceMessage: unknown = undefined;
  if (safeIsError(error)) {
    try {
      errorInstanceName = error.name;
      errorInstanceMessage = error.message;
    } catch {
      return false;
    }
  }
  if (
    nameProp.value === 'RateDataUnavailableError' ||
    errorInstanceName === 'RateDataUnavailableError'
  ) {
    return false;
  }
  const parsedErrorStatus = parseEnvelopeHttpStatus(
    statusProp.present ? statusProp.value : undefined
  );
  // Transport/outage/non-actionable HTTP statuses (0, -0, invalid, 1xx, 204,
  // 205, 3xx, 429, 5xx, string "503") on either the error object or response
  // envelope must fail closed even when paired with a misleading missing-RPC
  // error code or message (DOS/Rate#4952, #5282).
  if (
    !parsedErrorStatus.ok ||
    isNonActionableRpcStatus(parsedErrorStatus.status)
  ) {
    return false;
  }
  try {
    if (error instanceof MissingCategoryViewCountsRpcError) return true;
  } catch {
    return false;
  }
  if (
    nameProp.present &&
    nameProp.value === 'MissingCategoryViewCountsRpcError'
  ) {
    return true;
  }
  if (
    codeProp.present &&
    codeProp.value !== undefined &&
    codeProp.value !== null
  ) {
    if (typeof codeProp.value !== 'string') {
      return false;
    }
    if (
      HAS_CONTROL_CHAR_RE.test(codeProp.value) ||
      HAS_LONE_SURROGATE_RE.test(codeProp.value)
    ) {
      return false;
    }
    const code = codeProp.value.trim().toUpperCase();
    if (code) {
      return MISSING_VIEW_COUNTS_RPC_CODES.has(code);
    }
  }
  const status = parsedErrorStatus.status ?? parsedEnvelopeStatus.status;
  if (status === 404) return true;
  if (isMissingSchemaTableError(error)) {
    return true;
  }
  const rawMessage =
    typeof errorInstanceMessage === 'string'
      ? errorInstanceMessage
      : messageProp.present && typeof messageProp.value === 'string'
        ? messageProp.value
        : '';
  const message = rawMessage.toLowerCase();
  return (
    message.includes('could not find the function') ||
    (message.includes('function') && message.includes('does not exist'))
  );
}

async function fetchLeaderboardCategoryViewCountsStrict(
  days: number,
  limit: number,
  client: ViewCountsRpcClient | null | undefined
): Promise<Record<string, number>> {
  let rpcFn: ViewCountsRpcClient['rpc'];
  try {
    rpcFn = client && typeof client === 'object' ? client.rpc : undefined;
  } catch {
    throw new RateDataUnavailableError('leaderboard category view counts', {
      message: 'rate client rpc unavailable',
    });
  }
  if (typeof rpcFn !== 'function') {
    throw new RateDataUnavailableError('leaderboard category view counts', {
      message: 'rate client rpc unavailable',
    });
  }
  const result = await rpcFn.call(client, 'get_most_viewed_categories', {
    p_days: days,
    p_limit: limit,
  });
  if (!isSafePlainRecord(result)) {
    throw new RateDataUnavailableError('leaderboard category view counts', {
      message: 'get_most_viewed_categories returned malformed envelope',
    });
  }
  const statusProp = safeReadOwnObjectProp(result, 'status');
  const errorProp = safeReadOwnObjectProp(result, 'error');
  const dataProp = safeReadOwnObjectProp(result, 'data');
  if (!statusProp.ok || !errorProp.ok || !dataProp.ok) {
    throw new RateDataUnavailableError('leaderboard category view counts', {
      message: 'get_most_viewed_categories returned unreadable envelope',
    });
  }
  if (!errorProp.present && !dataProp.present) {
    throw new RateDataUnavailableError('leaderboard category view counts', {
      message: 'get_most_viewed_categories returned empty envelope',
    });
  }
  const rawEnvelopeStatus = statusProp.present ? statusProp.value : undefined;
  const parsedEnvelopeStatus = parseEnvelopeHttpStatus(rawEnvelopeStatus);
  if (!parsedEnvelopeStatus.ok) {
    throw new RateDataUnavailableError('leaderboard category view counts', {
      message: 'get_most_viewed_categories returned invalid HTTP status',
    });
  }
  const envelopeStatus = parsedEnvelopeStatus.status;
  const rpcError = errorProp.present ? errorProp.value : null;
  if (rpcError !== null && rpcError !== undefined) {
    const errMsg =
      readSafeErrorMessage(rpcError) || 'get_most_viewed_categories rpc failed';
    if (
      !isNonActionableRpcStatus(envelopeStatus) &&
      isMissingViewCountsRpcError(rpcError, rawEnvelopeStatus)
    ) {
      if (isPermissionDeniedErrorCode(rpcError)) {
        log.warn(
          'leaderboard category view counts RPC permission denied (42501)',
          {
            days,
            limit,
          }
        );
      }
      throw new MissingCategoryViewCountsRpcError(errMsg);
    }
    throw new RateDataUnavailableError('leaderboard category view counts', {
      message: errMsg,
    });
  }
  if (!isHealthyRpcSuccessStatus(envelopeStatus)) {
    throw new RateDataUnavailableError('leaderboard category view counts', {
      message: `get_most_viewed_categories returned HTTP ${envelopeStatus}`,
    });
  }
  if (!dataProp.present) {
    throw new RateDataUnavailableError('leaderboard category view counts', {
      message: 'get_most_viewed_categories returned missing data',
    });
  }
  const rows = readValidatedRpcDataRows(dataProp.value, limit);
  if (!rows) {
    throw new RateDataUnavailableError('leaderboard category view counts', {
      message: 'get_most_viewed_categories returned malformed data',
    });
  }
  const counts: Record<string, number> = {};
  for (const row of rows) {
    if (!isSafePlainRecord(row)) continue;
    const rawSlug = safeGetOwn(row, 'category_slug') ?? safeGetOwn(row, 'slug');
    const slug = parseLeaderboardCategory(
      typeof rawSlug === 'string' ? rawSlug : null
    );
    if (!slug) continue;
    const rawViews =
      safeGetOwn(row, 'total_views') ??
      safeGetOwn(row, 'view_count') ??
      safeGetOwn(row, 'views');
    const parsedViews =
      typeof rawViews === 'number'
        ? rawViews
        : typeof rawViews === 'bigint'
          ? rawViews > 0n
            ? rawViews > BigInt(Number.MAX_SAFE_INTEGER)
              ? Number.MAX_SAFE_INTEGER
              : Number(rawViews)
            : NaN
          : typeof rawViews === 'string' && /^\d+$/.test(rawViews.trim())
            ? Number(rawViews.trim())
            : NaN;
    if (Number.isFinite(parsedViews) && parsedViews > 0) {
      setOwnProperty(
        counts,
        slug,
        Math.min(Number.MAX_SAFE_INTEGER, Math.trunc(parsedViews)),
        true
      );
    }
  }
  return counts;
}

const _getCachedLeaderboardCategoryViewCounts = cache(
  (days: number, limit: number) =>
    withRateDataCache(
      async (safeDays: number, safeLimit: number) =>
        fetchLeaderboardCategoryViewCountsStrict(
          safeDays,
          safeLimit,
          getRateClient() as unknown as ViewCountsRpcClient
        ),
      ['rate-leaderboard-category-view-counts', String(days), String(limit)],
      {
        revalidate: 600,
        tags: [RATE_CACHE_TAGS.PRODUCTS, RATE_CACHE_TAGS.STATS],
      }
    )(days, limit)
);

export interface LeaderboardCategoryViewCountsResult {
  readonly counts: Record<string, number>;
  readonly degraded: boolean;
}

/**
 * Status-bearing companion to `getLeaderboardCategoryViewCounts` that
 * distinguishes pre-rollout missing RPC/schema (`42883`, `PGRST202`,
 * `PGRST205`, `42P01`, `42501` -> `degraded: false`) from transient runtime
 * DB/RPC outages (`degraded: true`) without poisoning Data Cache
 * (DOS/Rate#4925, #4936).
 */
export async function getLeaderboardCategoryViewCountsWithStatus(options?: {
  readonly days?: number;
  readonly limit?: number;
  readonly client?: ViewCountsRpcClient | null;
}): Promise<LeaderboardCategoryViewCountsResult> {
  const safeOptions = isPlainRecord(options) ? options : null;
  const rawDays = safeOptions ? safeGetOwn(safeOptions, 'days') : undefined;
  const days =
    typeof rawDays === 'number' && Number.isFinite(rawDays) && rawDays > 0
      ? Math.min(365, Math.trunc(rawDays))
      : 30;
  const rawLimit = safeOptions ? safeGetOwn(safeOptions, 'limit') : undefined;
  const limit =
    typeof rawLimit === 'number' && Number.isFinite(rawLimit) && rawLimit > 0
      ? Math.min(200, Math.trunc(rawLimit))
      : 100;
  const customClient = safeOptions
    ? safeGetOwn(safeOptions, 'client')
    : undefined;
  try {
    const counts =
      customClient !== undefined
        ? await fetchLeaderboardCategoryViewCountsStrict(
            days,
            limit,
            customClient as ViewCountsRpcClient | null
          )
        : await _getCachedLeaderboardCategoryViewCounts(days, limit);
    return {
      counts,
      degraded: false,
    };
  } catch (err) {
    if (isMissingViewCountsRpcError(err)) {
      if (isPermissionDeniedErrorCode(err)) {
        log.warn(
          'leaderboard category view counts RPC permission denied (42501)',
          {
            days,
            limit,
          }
        );
      }
      return {
        counts: {},
        degraded: false,
      };
    }
    return {
      counts: {},
      degraded: true,
    };
  }
}

/**
 * Best-effort 30-day category view counts from `rate.get_most_viewed_categories`.
 * Fails open to `{}` when the RPC is not yet deployed or returns an error so
 * the Hub seamlessly falls back to authentic review + item count activity.
 */
export async function getLeaderboardCategoryViewCounts(options?: {
  readonly days?: number;
  readonly limit?: number;
  readonly client?: ViewCountsRpcClient | null;
}): Promise<Record<string, number>> {
  const { counts } = await getLeaderboardCategoryViewCountsWithStatus(options);
  return counts;
}

const HUB_PREVIEW_TOP_N = 5;

function formatHubPreviewPrice(
  product: MasterProduct,
  categorySlug: CanonicalCategorySlug,
  locale: string
): string | null {
  const isOrg =
    product.entity_type === 'organization' ||
    isOrganizationCategorySlug(categorySlug);
  if (isOrg) return null;
  const currency = resolveListingPriceCurrency({
    categorySlug,
    metadata: product.metadata,
  });
  const rawPrice = Number(product.min_price);
  const safePrice =
    Number.isFinite(rawPrice) && rawPrice > 0 && rawPrice <= MAX_VALID_VND_PRICE
      ? sanitizeCurrencyPriceValue(rawPrice, currency)
      : 0;
  if (safePrice <= 0) {
    return null;
  }
  return formatListingPrice(safePrice, currency, locale, { categorySlug });
}

/**
 * Builds compact Top-5 hub preview cards across all populated categories,
 * ordered by 30-day view count with a deterministic fallback to authentic
 * review + product count activity.
 */
export function buildLeaderboardHubPreviews(
  productsByCategory: ReadonlyArray<readonly MasterProduct[]>,
  locale: string,
  filteredReviewCounts: Readonly<Record<string, number>>,
  viewCounts: Readonly<Record<string, number>> = {},
  options: { readonly namesFormatted?: boolean } = {}
): LeaderboardHubCategoryPreview[] {
  const safeLocale =
    typeof locale === 'string' && locale.trim() ? locale.trim() : 'vi';
  const safeOptions = isPlainRecord(options) ? options : null;
  const namesFormatted = safeOptions
    ? safeGetOwn(safeOptions, 'namesFormatted') === true
    : false;
  const previews: Array<{
    readonly preview: LeaderboardHubCategoryPreview;
    readonly sortViews: number;
    readonly sortActivity: number;
    readonly orderIdx: number;
  }> = [];

  for (let i = 0; i < VALID_LEADERBOARD_CATEGORIES.length; i += 1) {
    const slug = VALID_LEADERBOARD_CATEGORIES[i]!;
    const rawRows = productsByCategory[i] ?? [];
    if (rawRows.length === 0) continue;

    const scored = rawRows
      .map((row) => {
        const formatted = namesFormatted
          ? row
          : withFormattedDisplayName(row, safeLocale, {
              categorySlug: slug,
            });
        return scoreMasterProductForLeaderboard(
          formatted,
          'combined',
          filteredReviewCounts
        );
      })
      .filter((entry) => entry.combinedScore5 > 0)
      .sort((a, b) => {
        if (
          displayedScore5(b.activeScore5) !== displayedScore5(a.activeScore5)
        ) {
          return (
            displayedScore5(b.activeScore5) - displayedScore5(a.activeScore5)
          );
        }
        if (b.combinedScore5 !== a.combinedScore5) {
          return b.combinedScore5 - a.combinedScore5;
        }
        if (b.authenticReviewCount !== a.authenticReviewCount) {
          return b.authenticReviewCount - a.authenticReviewCount;
        }
        return a.slug.localeCompare(b.slug);
      });

    if (scored.length === 0) continue;

    let totalAuthenticReviews = 0;
    for (const entry of scored) {
      totalAuthenticReviews += entry.authenticReviewCount;
    }

    const items: LeaderboardHubPreviewItem[] = scored
      .slice(0, HUB_PREVIEW_TOP_N)
      .map((entry) => {
        const rawItemSlug = safeGetOwn(entry.product, 'item_slug');
        const itemSlug =
          typeof rawItemSlug === 'string' && rawItemSlug.trim()
            ? rawItemSlug.trim()
            : null;
        const rawVariantKey = safeGetOwn(entry.product, 'variant_key');
        let variantKey =
          typeof rawVariantKey === 'string' && rawVariantKey.trim()
            ? rawVariantKey.trim()
            : null;
        const rawItemVariants = safeGetOwn(entry.product, 'item_variants');
        const itemVariants = Array.isArray(rawItemVariants)
          ? rawItemVariants
          : null;
        if (!variantKey && itemVariants) {
          for (const variant of itemVariants) {
            if (safeGetOwn(variant, 'id') !== entry.product.id) continue;
            const matchedKey = safeGetOwn(variant, 'variant_key');
            if (typeof matchedKey === 'string' && matchedKey.trim()) {
              variantKey = matchedKey.trim();
              break;
            }
          }
        }
        const rawVariantCountValue = safeGetOwn(entry.product, 'variant_count');
        const parsedVariantCount =
          typeof rawVariantCountValue === 'number' &&
          Number.isFinite(rawVariantCountValue) &&
          rawVariantCountValue > 0
            ? Math.trunc(rawVariantCountValue)
            : 0;
        const itemVariantsCount = itemVariants ? itemVariants.length : 0;
        const rawVariantCount =
          Math.max(parsedVariantCount, itemVariantsCount) || null;
        const rawDefaultVariantId = safeGetOwn(
          entry.product,
          'default_variant_id'
        );
        const defaultVariantId =
          typeof rawDefaultVariantId === 'string' && rawDefaultVariantId.trim()
            ? rawDefaultVariantId.trim()
            : null;
        const isConfirmedDefault = Boolean(
          defaultVariantId &&
          entry.product.id &&
          entry.product.id === defaultVariantId
        );
        const hasMultiVariants =
          rawVariantCount !== null && rawVariantCount > 1;
        const needsVariantPin =
          !isConfirmedDefault &&
          (hasMultiVariants || Boolean(defaultVariantId));
        const shouldKeepItemSlug =
          itemSlug !== null && (itemSlug !== entry.slug || needsVariantPin);
        const brand = typeof entry.brand === 'string' ? entry.brand.trim() : '';
        const thumbnail =
          typeof entry.thumbnail === 'string' ? entry.thumbnail.trim() : '';
        const isLogoThumbnail =
          Boolean(thumbnail) &&
          isOfficialLogoUrl(safeGetOwn(entry.product, 'metadata'), thumbnail);
        const validExpertScore =
          typeof entry.expertScore10 === 'number' &&
          Number.isFinite(entry.expertScore10)
            ? entry.expertScore10
            : null;
        const priceText = formatHubPreviewPrice(
          entry.product,
          slug,
          safeLocale
        );
        const defaultHref = defaultHubPreviewItemHref(slug, entry.slug);
        const customProductHref =
          entry.productHref && entry.productHref !== defaultHref
            ? entry.productHref
            : null;
        return {
          id: entry.product.id,
          slug: entry.slug,
          ...(shouldKeepItemSlug ? { itemSlug } : {}),
          ...(needsVariantPin && variantKey ? { variantKey } : {}),
          ...(needsVariantPin && hasMultiVariants
            ? { variantCount: rawVariantCount }
            : {}),
          ...(needsVariantPin && !hasMultiVariants && defaultVariantId
            ? { defaultVariantId }
            : {}),
          name: entry.name,
          ...(brand ? { brand } : {}),
          ...(customProductHref ? { productHref: customProductHref } : {}),
          ...(thumbnail ? { thumbnail } : {}),
          ...(isLogoThumbnail ? { isLogoThumbnail: true } : {}),
          ...(entry.userScore5 > 0 ? { userScore5: entry.userScore5 } : {}),
          ...(validExpertScore !== null
            ? {
                expertScore10: validExpertScore,
                ...(entry.expertReviewCount && entry.expertReviewCount > 0
                  ? { expertReviewCount: entry.expertReviewCount }
                  : {}),
                ...(entry.expertScoreOrigin === 'automated_benchmark'
                  ? { expertScoreOrigin: 'automated_benchmark' }
                  : {}),
              }
            : {}),
          ...(entry.authenticReviewCount > 0
            ? { authenticCount: entry.authenticReviewCount }
            : {}),
          ...(priceText ? { priceText } : {}),
        };
      });

    const rawViews = safeGetOwn(viewCounts as Record<string, unknown>, slug);
    const viewCount =
      typeof rawViews === 'number' && Number.isFinite(rawViews) && rawViews > 0
        ? Math.trunc(rawViews)
        : 0;
    const activityScore = totalAuthenticReviews * 2 + scored.length * 5;

    previews.push({
      preview: {
        slug,
        totalCount: rawRows.length,
        ...(viewCount > 0 ? { viewCount } : {}),
        items,
      },
      sortViews: viewCount,
      sortActivity: activityScore,
      orderIdx: i,
    });
  }

  previews.sort((a, b) => {
    if (b.sortViews !== a.sortViews) return b.sortViews - a.sortViews;
    if (b.sortActivity !== a.sortActivity) {
      return b.sortActivity - a.sortActivity;
    }
    return a.orderIdx - b.orderIdx;
  });

  return previews.map((entry) => entry.preview);
}
