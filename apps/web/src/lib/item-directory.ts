import type { MasterProduct } from '@repo/shared-data';
import {
  brandHasForeignBranchLabel,
  cleanPlaceBrand,
} from '@repo/shared-data/rules';
import { isServiceCategorySlug } from './rate-domain-shell';
import {
  isBankSavingsRow,
  isCloserSavingsTerm,
  savingsItemName,
  savingsTermMonths,
} from './savings-term';
import { trimOuterChars } from './string-trim';
import {
  appendItem,
  isPlainRecord,
  normalizeZero,
  safeIsArray,
  sanitizeLoneSurrogates,
  setOwnProperty,
} from './client-guards';
export { catalogRowSlug } from './rate-domain-shell';

// Directory, leaderboard, facets and sitemap per Item (DOS/Rate#1155; design
// doc `Docs/Proposals/2026-10-27-item-variant-listing-model.md`, 5.1): one
// card, one leaderboard slot and one sitemap URL per Item, built from the
// variant rows the catalogue reads already return. Pure: the server layer
// reads the links and applies these only while `RATE_ITEM_MODEL` is on.

/** One variant of an Item (storage size or service plan/tenor), as a chip on its card. */
export interface ItemVariantChip {
  /** The variant (`rate.master_products`) id. */
  id: string;
  /** The literal key segment: 256gb, 1024gb, cloud-2gb, 12-thang, standard, unknown. */
  variant_key: string;
  /** Display name of the variant when stored (e.g. "Cloud 2GB", "12 tháng", "Giga"). */
  variant_name?: string | null;
  storage_gb: number | null;
  min_price: number;
}

/**
 * A catalogue row standing for a whole Item: the best-ranked of its variants
 * in this read, with the Item's name and a price range over its matching
 * variants. `slug` stays the variant's (deal radar and compare are keyed by
 * variant); links use `item_slug`.
 */
export type ItemCatalogRow = MasterProduct & {
  item_slug?: string;
  /** The Item's published variants, in order; absent on a row with no Item. */
  item_variants?: ItemVariantChip[];
};

/** The Item fields grouping needs (a subset of `MasterItemLink`). */
export interface ItemLinkInput {
  item: {
    id: string;
    slug: string;
    name: string;
    merchant_count: number;
    description?: string | null;
  };
  variants: readonly {
    id: string;
    variant_key: string;
    variant_name?: string | null;
    storage_gb: number | null;
    min_price: number;
  }[];
}

const UNSAFE_KEYS: ReadonlySet<string> = new Set([
  '__proto__',
  'constructor',
  'prototype',
]);
const ARRAY_INDEX_RE = /^(?:0|[1-9]\d*)$/;
const NON_DECIMAL_PREFIX_RE = /^[+-]?0[xbo]/i;
const CONTROL_CHAR_RE = /\p{Cc}/u;
const HAS_LONE_SURROGATE_RE =
  /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;
const WHITESPACE_RE = /\s+/g;
const MAX_ARRAY_SCAN = 10_000;
const MAX_CLONE_KEYS = 256;
const MAX_TEXT_LEN = 2_048;

function isUnsafeObjectKey(key: string): boolean {
  return UNSAFE_KEYS.has(key.toLowerCase());
}

function ownProp(obj: unknown, key: string): unknown {
  if (!isPlainRecord(obj) || isUnsafeObjectKey(key)) return undefined;
  try {
    return Object.hasOwn(obj, key) ? obj[key] : undefined;
  } catch {
    return undefined;
  }
}

function isArrayIndexKey(key: string, length: number): boolean {
  if (!ARRAY_INDEX_RE.test(key)) return false;
  const index = Number(key);
  return Number.isSafeInteger(index) && index >= 0 && index < length;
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

function readOwnArrayItems<T>(raw: unknown, maxItems = MAX_ARRAY_SCAN): T[] {
  const out: T[] = [];
  if (!safeIsArray(raw)) return out;
  const length = safeArrayLength(raw);
  if (length === 0) return out;
  let keys: string[];
  try {
    keys = Object.keys(raw);
  } catch {
    return out;
  }
  for (let i = 0; i < keys.length && out.length < maxItems; i += 1) {
    const key = keys[i]!;
    if (!isArrayIndexKey(key, length)) continue;
    try {
      if (!Object.hasOwn(raw, key)) continue;
      appendItem(out, raw[Number(key)] as T);
    } catch {
      // Ignore throwing getters on individual array slots.
    }
  }
  return out;
}

function truncateUtf16Safe(value: string, maxUnits: number): string {
  if (maxUnits <= 0) return '';
  if (value.length <= maxUnits) return value;
  let end = maxUnits;
  const lastCode = value.charCodeAt(end - 1);
  if (lastCode >= 0xd800 && lastCode <= 0xdbff) {
    end -= 1;
  }
  return value.slice(0, end);
}

function ownString(obj: unknown, key: string, maxLen = MAX_TEXT_LEN): string {
  const value = ownProp(obj, key);
  return typeof value === 'string'
    ? truncateUtf16Safe(sanitizeLoneSurrogates(value), maxLen)
    : '';
}

function ownOptionalString(
  obj: unknown,
  key: string,
  maxLen = MAX_TEXT_LEN
): string | null {
  const value = ownProp(obj, key);
  return typeof value === 'string'
    ? truncateUtf16Safe(sanitizeLoneSurrogates(value), maxLen)
    : null;
}

function safeMapGet<K, V>(map: unknown, key: K): V | undefined {
  if (map === null || typeof map !== 'object') return undefined;
  try {
    return Map.prototype.get.call(map, key) as V | undefined;
  } catch {
    return undefined;
  }
}

function safeSetHas<V>(set: unknown, value: V): boolean {
  if (set === null || typeof set !== 'object') return false;
  try {
    return Set.prototype.has.call(set, value);
  } catch {
    return false;
  }
}

function copyOwnPlainProps<T extends Record<string, unknown>>(source: T): T {
  const out = {} as Record<string, unknown>;
  let keys: string[];
  try {
    keys = Object.keys(source);
  } catch {
    return out as T;
  }
  let copied = 0;
  for (let i = 0; i < keys.length && copied < MAX_CLONE_KEYS; i += 1) {
    const key = keys[i]!;
    if (isUnsafeObjectKey(key)) continue;
    const cleanKey = sanitizeLoneSurrogates(key);
    if (!cleanKey || isUnsafeObjectKey(cleanKey)) continue;
    try {
      if (cleanKey !== key && Object.hasOwn(source, cleanKey)) continue;
      if (!Object.hasOwn(source, key)) continue;
      setOwnProperty(out, cleanKey, source[key]);
      copied += 1;
    } catch {
      // Ignore throwing getters on individual row fields.
    }
  }
  return out as T;
}

const positivePrice = (raw: unknown): number => {
  if (typeof raw === 'number') {
    return Number.isFinite(raw) && raw > 0 && raw <= Number.MAX_SAFE_INTEGER
      ? normalizeZero(raw)
      : 0;
  }
  if (typeof raw === 'string') {
    if (HAS_LONE_SURROGATE_RE.test(raw)) return 0;
    const trimmed = raw.trim();
    if (
      !trimmed ||
      trimmed.length > 32 ||
      CONTROL_CHAR_RE.test(trimmed) ||
      NON_DECIMAL_PREFIX_RE.test(trimmed)
    ) {
      return 0;
    }
    const n = Number(trimmed);
    return Number.isFinite(n) && n > 0 && n <= Number.MAX_SAFE_INTEGER
      ? normalizeZero(n)
      : 0;
  }
  return 0;
};

const nonNegativeCount = (raw: unknown): number => {
  if (typeof raw === 'number') {
    return Number.isFinite(raw) && raw >= 0
      ? normalizeZero(Math.min(Number.MAX_SAFE_INTEGER, raw))
      : 0;
  }
  if (typeof raw === 'string') {
    if (HAS_LONE_SURROGATE_RE.test(raw)) return 0;
    const trimmed = raw.trim();
    if (
      !trimmed ||
      trimmed.length > 32 ||
      CONTROL_CHAR_RE.test(trimmed) ||
      NON_DECIMAL_PREFIX_RE.test(trimmed)
    ) {
      return 0;
    }
    const n = Number(trimmed);
    return Number.isFinite(n) && n >= 0
      ? normalizeZero(Math.min(Number.MAX_SAFE_INTEGER, n))
      : 0;
  }
  return 0;
};

function sanitizeVariantChips(rawVariants: unknown): ItemVariantChip[] {
  const out: ItemVariantChip[] = [];
  const items = readOwnArrayItems<unknown>(rawVariants);
  for (let i = 0; i < items.length; i += 1) {
    const v = items[i];
    if (!isPlainRecord(v)) continue;
    const id = ownString(v, 'id');
    const variantKey = ownString(v, 'variant_key');
    const rawVariantName = ownString(v, 'variant_name').trim();
    const rawStorage = ownProp(v, 'storage_gb');
    const storageGb =
      typeof rawStorage === 'number' && Number.isFinite(rawStorage)
        ? normalizeZero(rawStorage)
        : null;
    const chip = {} as ItemVariantChip;
    setOwnProperty(chip, 'id', id);
    setOwnProperty(chip, 'variant_key', variantKey);
    if (rawVariantName) {
      setOwnProperty(chip, 'variant_name', rawVariantName);
    }
    setOwnProperty(chip, 'storage_gb', storageGb);
    setOwnProperty(chip, 'min_price', positivePrice(ownProp(v, 'min_price')));
    appendItem(out, chip);
  }
  return out;
}

/**
 * One row per Item, in the order of each Item's first (best-ranked) variant;
 * a row with no Item stays as it is. The price range covers the variants
 * this read returned, so a `?storage=` filter shows the matching sizes'
 * prices (the filter means "has a variant of that size"). A savings Item has
 * no such range: it shows the one rate of its reference term (DOS/Rate#7223).
 */
export function groupRowsByItem<T extends MasterProduct>(
  rows: readonly T[],
  links: ReadonlyMap<string, ItemLinkInput>
): Array<T & ItemCatalogRow> {
  const out: Array<T & ItemCatalogRow> = [];
  const byItem = new Map<string, number>();
  const safeRows = readOwnArrayItems<T>(rows);
  for (let i = 0; i < safeRows.length; i += 1) {
    const row = safeRows[i];
    if (!isPlainRecord(row)) continue;
    const rowId = ownString(row, 'id');
    const link = rowId
      ? safeMapGet<string, ItemLinkInput>(links, rowId)
      : undefined;
    const linkItem =
      link && isPlainRecord(link) ? ownProp(link, 'item') : undefined;
    const itemId = isPlainRecord(linkItem) ? ownString(linkItem, 'id') : '';
    if (!link || !isPlainRecord(linkItem) || !itemId) {
      appendItem(out, row as T & ItemCatalogRow);
      continue;
    }
    const min = positivePrice(ownProp(row, 'min_price'));
    const max = Math.max(positivePrice(ownProp(row, 'max_price')), min);
    const at = byItem.get(itemId);
    const isSavings = isBankSavingsRow(row);
    const storedName = ownString(linkItem, 'name') || ownString(row, 'name');
    const itemName = isSavings ? savingsItemName(storedName, row) : storedName;
    if (at === undefined) {
      byItem.set(itemId, out.length);
      const itemSlug = ownString(linkItem, 'slug');
      const itemDescription = ownString(linkItem, 'description').trim();
      const merchantCount = Math.max(
        nonNegativeCount(ownProp(linkItem, 'merchant_count')),
        nonNegativeCount(ownProp(row, 'merchant_count'))
      );
      const card = copyOwnPlainProps(row as Record<string, unknown>) as T &
        ItemCatalogRow;
      setOwnProperty(card, 'name', itemName);
      if (itemDescription) {
        setOwnProperty(card, 'description', itemDescription);
      }
      setOwnProperty(card, 'min_price', min);
      setOwnProperty(card, 'max_price', max);
      setOwnProperty(card, 'merchant_count', merchantCount);
      setOwnProperty(card, 'item_slug', itemSlug);
      setOwnProperty(
        card,
        'item_variants',
        sanitizeVariantChips(ownProp(link, 'variants'))
      );
      appendItem(out, card);
      continue;
    }
    const card = out[at]!;
    const cardMin = positivePrice(ownProp(card, 'min_price'));
    const cardMax = Math.max(positivePrice(ownProp(card, 'max_price')), max);
    const mergedExpertReviewCount = Math.max(
      nonNegativeCount(ownProp(card, 'expert_review_count')),
      nonNegativeCount(ownProp(row, 'expert_review_count'))
    );
    const existingDesc = ownString(card, 'description').trim();
    const incomingDesc =
      ownString(linkItem, 'description').trim() ||
      ownString(row, 'description').trim();
    const standsForItem = isSavings
      ? isCloserSavingsTerm(savingsTermMonths(row), savingsTermMonths(card))
      : min < cardMin;
    if (min > 0 && (cardMin === 0 || standsForItem)) {
      // The cheapest size stands for the Item: its slug is what compare and
      // the watchlist save, so the card's "from" price is that size's price.
      // For savings it is the reference term, whose rate the card shows.
      const replaced = copyOwnPlainProps(row as Record<string, unknown>) as T &
        ItemCatalogRow;
      setOwnProperty(
        replaced,
        'name',
        isSavings ? itemName : ownString(card, 'name')
      );
      const preferredDesc =
        ownString(linkItem, 'description').trim() ||
        ownString(replaced, 'description').trim() ||
        existingDesc;
      if (preferredDesc) {
        setOwnProperty(replaced, 'description', preferredDesc);
      }
      setOwnProperty(replaced, 'min_price', min);
      setOwnProperty(replaced, 'max_price', isSavings ? max : cardMax);
      setOwnProperty(
        replaced,
        'merchant_count',
        nonNegativeCount(ownProp(card, 'merchant_count'))
      );
      if (mergedExpertReviewCount > 0) {
        setOwnProperty(
          replaced,
          'expert_review_count',
          mergedExpertReviewCount
        );
      }
      setOwnProperty(replaced, 'item_slug', ownString(card, 'item_slug'));
      setOwnProperty(replaced, 'item_variants', ownProp(card, 'item_variants'));
      setOwnProperty(out, at, replaced);
    } else {
      if (!isSavings) setOwnProperty(card, 'max_price', cardMax);
      if (mergedExpertReviewCount > 0) {
        setOwnProperty(card, 'expert_review_count', mergedExpertReviewCount);
      }
      if (!existingDesc && incomingDesc) {
        setOwnProperty(card, 'description', incomingDesc);
      }
    }
  }
  return out;
}

/**
 * The brand to show for a place. A place source can label a Vietnamese branch with another
 * branch's name abroad ("Anytime Fitness Sec-7 Dwarka Delhi" on a Thu Duc gym,
 * DOS/Rate#2200): the foreign branch label (a sector marker and the place words after it)
 * is dropped. Call it for place categories only; a product brand must never go through it.
 */
export function displayPlaceBrand(brand: string): string;
export function displayPlaceBrand(
  brand: string | null | undefined
): string | null;
export function displayPlaceBrand(
  brand: string | null | undefined
): string | null {
  return typeof brand === 'string'
    ? cleanPlaceBrand(sanitizeLoneSurrogates(brand))
    : null;
}

/**
 * Brand facets with one count per grouping key (an Item, or a lone master). For a place
 * category (`placeCategory`), a brand that carries a foreign branch label is left out: the
 * brand filter matches the stored brand exactly, so a cleaned name could not reach it
 * (DOS/Rate#2200).
 */
export function countBrandsByItem(
  rows: readonly { brand: string; key: string }[],
  options: { placeCategory?: boolean } = {}
): { name: string; count: number }[] {
  const placeCategory = ownProp(options, 'placeCategory') === true;
  const byLower = new Map<string, { name: string; keys: Set<string> }>();
  const safeRows = readOwnArrayItems<unknown>(rows);
  for (let i = 0; i < safeRows.length; i += 1) {
    const r = safeRows[i];
    if (!isPlainRecord(r)) continue;
    const brand = ownString(r, 'brand').trim();
    const key = ownString(r, 'key');
    if (!brand || !key) continue;
    if (placeCategory && brandHasForeignBranchLabel(brand)) continue;
    const lower = brand.toLowerCase();
    const entry = byLower.get(lower);
    if (entry) {
      entry.keys.add(key);
      // Prefer a cased spelling ("Apple") over an all-lowercase one.
      if (entry.name === entry.name.toLowerCase() && brand !== lower) {
        entry.name = brand;
      }
    } else {
      byLower.set(lower, { name: brand, keys: new Set([key]) });
    }
  }
  const out: { name: string; count: number }[] = [];
  for (const e of byLower.values()) {
    const facet = {} as { name: string; count: number };
    setOwnProperty(facet, 'name', e.name);
    setOwnProperty(facet, 'count', e.keys.size);
    appendItem(out, facet);
  }
  out.sort((a, b) => b.count - a.count || a.name.localeCompare(b.name));
  return out;
}

/**
 * Catalog entries per category, counted the way a category page lists them:
 * one per published Item and one per published master whose Item is missing or
 * not published. Counting variants (256GB, 512GB, savings terms) instead made
 * the home page say 93 for bank savings where the category page lists 6
 * (DOS/Rate#2202).
 */
export function countCatalogEntriesByCategory(
  rows: readonly {
    id: string;
    categoryId: string | null | undefined;
    itemId?: string | null;
  }[],
  publishedItemIds: ReadonlySet<string>
): Map<string, number> {
  const keysByCategory = new Map<string, Set<string>>();
  const safeRows = readOwnArrayItems<unknown>(rows);
  for (let i = 0; i < safeRows.length; i += 1) {
    const row = safeRows[i];
    if (!isPlainRecord(row)) continue;
    const categoryId = ownString(row, 'categoryId');
    const id = ownString(row, 'id');
    if (!categoryId || !id) continue;
    const itemId = ownString(row, 'itemId');
    const key =
      itemId && safeSetHas(publishedItemIds, itemId)
        ? `item:${itemId}`
        : `master:${id}`;
    const keys = keysByCategory.get(categoryId);
    if (keys) keys.add(key);
    else keysByCategory.set(categoryId, new Set([key]));
  }
  const result = new Map<string, number>();
  for (const [categoryId, keys] of keysByCategory) {
    result.set(categoryId, keys.size);
  }
  return result;
}

const safeIntReviewCount = (raw: unknown): number =>
  normalizeZero(Math.min(100_000_000, Math.trunc(nonNegativeCount(raw))));

/**
 * Authentic review counts per category, deduplicated by catalog entry the same
 * way `countCatalogEntriesByCategory` counts entries (DOS/Rate#4163):
 * `rate.refresh_item_rating` copies an Item's total `authentic_review_count`
 * onto both `rate.items` and every sibling `rate.master_products` variant row,
 * so summing variant rows directly would multiply an Item's reviews by its
 * variant count.
 */
export function sumCatalogEntryReviewsByCategory(
  rows: readonly {
    id: string;
    categoryId: string | null | undefined;
    itemId?: string | null;
    authenticReviewCount?: number | string | null;
  }[],
  publishedItemIds: ReadonlySet<string>,
  itemReviewCountById?: ReadonlyMap<string, number | string | null | undefined>
): Map<string, number> {
  const countsByCategory = new Map<string, Map<string, number>>();
  const safeRows = readOwnArrayItems<unknown>(rows);
  for (let i = 0; i < safeRows.length; i += 1) {
    const row = safeRows[i];
    if (!isPlainRecord(row)) continue;
    const categoryId = ownString(row, 'categoryId');
    const id = ownString(row, 'id');
    if (!categoryId || !id) continue;
    const itemId = ownString(row, 'itemId');
    const isPublishedItem = Boolean(
      itemId && safeSetHas(publishedItemIds, itemId)
    );
    const key = isPublishedItem ? `item:${itemId}` : `master:${id}`;
    const rowCount = safeIntReviewCount(ownProp(row, 'authenticReviewCount'));
    let entryMap = countsByCategory.get(categoryId);
    if (!entryMap) {
      entryMap = new Map<string, number>();
      countsByCategory.set(categoryId, entryMap);
    }
    if (isPublishedItem) {
      const rawItemCount = safeMapGet<string, unknown>(
        itemReviewCountById,
        itemId
      );
      if (rawItemCount !== undefined && rawItemCount !== null) {
        entryMap.set(key, safeIntReviewCount(rawItemCount));
      } else {
        entryMap.set(key, Math.max(entryMap.get(key) ?? 0, rowCount));
      }
    } else {
      entryMap.set(key, Math.max(entryMap.get(key) ?? 0, rowCount));
    }
  }
  const result = new Map<string, number>();
  for (const [categoryId, entryMap] of countsByCategory) {
    let total = 0;
    for (const count of entryMap.values()) {
      total += count;
    }
    result.set(categoryId, normalizeZero(total));
  }
  return result;
}

/**
 * Sitemap product entries per Item: one URL per Item (its slug) with the
 * newest `updated_at` over its variants; a master with no Item keeps its own
 * URL. `itemSlugByVariantSlug` maps a variant slug to its Item's slug.
 */
export function sitemapRowsByItem<
  R extends { slug: string; updated_at: string | null },
>(rows: readonly R[], itemSlugByVariantSlug: ReadonlyMap<string, string>): R[] {
  const out: R[] = [];
  const bySlug = new Map<string, number>();
  const safeRows = readOwnArrayItems<R>(rows);
  for (let i = 0; i < safeRows.length; i += 1) {
    const row = safeRows[i];
    if (!isPlainRecord(row)) continue;
    const slug = ownString(row, 'slug');
    const rawItemSlug = slug
      ? safeMapGet<string, string>(itemSlugByVariantSlug, slug)
      : undefined;
    const itemSlug =
      typeof rawItemSlug === 'string'
        ? sanitizeLoneSurrogates(rawItemSlug)
        : '';
    if (!itemSlug) {
      appendItem(out, row);
      continue;
    }
    const at = bySlug.get(itemSlug);
    if (at === undefined) {
      bySlug.set(itemSlug, out.length);
      const cloned = copyOwnPlainProps(row as Record<string, unknown>) as R;
      setOwnProperty(cloned, 'slug', itemSlug);
      appendItem(out, cloned);
      continue;
    }
    const kept = out[at]!;
    const keptTime = Date.parse(ownString(kept, 'updated_at')) || 0;
    const rowTime = Date.parse(ownString(row, 'updated_at')) || 0;
    if (rowTime > keptTime) {
      const updated = copyOwnPlainProps(kept as Record<string, unknown>) as R;
      setOwnProperty(
        updated,
        'updated_at',
        ownOptionalString(row, 'updated_at')
      );
      setOwnProperty(out, at, updated);
    }
  }
  return out;
}

/** A variant chip on an Item card: its label and the Item URL preselecting it. */
export interface ItemSizeChip {
  label: string;
  href: string;
}

const STORAGE_VARIANT_CATEGORY_SLUGS: ReadonlySet<string> = new Set([
  'smartphones',
  'tablets',
  'laptops',
  'smartwatches',
]);

export type VariantLabelKind = 'storage' | 'plans' | 'options';

/**
 * Picks the accessible variant-group label kind for a category slug or path
 * (DOS/Rate#2057):
 * - storage devices (`smartphones`, `laptops`, `tablets`, `smartwatches`) -> `'storage'`
 * - service categories (`vps-hosting`, `bank-savings`, `internet-telecom`, `credit-cards`) -> `'plans'`
 * - other non-storage categories (places, appliances, retail, earbuds, etc.) -> `'options'`
 */
export function resolveVariantLabelKind(
  categorySlugOrPath: string | null | undefined
): VariantLabelKind {
  const clean =
    typeof categorySlugOrPath === 'string'
      ? (trimOuterChars(
          sanitizeLoneSurrogates(categorySlugOrPath).trim().toLowerCase(),
          '/'
        ).split('/')[0] ?? '')
      : '';
  if (!clean || STORAGE_VARIANT_CATEGORY_SLUGS.has(clean)) {
    return 'storage';
  }
  if (isServiceCategorySlug(clean)) {
    return 'plans';
  }
  return 'options';
}

function readStorageFilter(
  onlyStorage?: readonly number[] | number | null
): Set<number> | null {
  if (typeof onlyStorage === 'number') {
    return Number.isFinite(onlyStorage) && onlyStorage > 0
      ? new Set([normalizeZero(onlyStorage)])
      : null;
  }
  if (!safeIsArray(onlyStorage)) return null;
  const items = readOwnArrayItems<unknown>(onlyStorage);
  const set = new Set<number>();
  for (let i = 0; i < items.length; i += 1) {
    const n = items[i];
    if (typeof n === 'number' && Number.isFinite(n) && n > 0) {
      set.add(normalizeZero(n));
    }
  }
  return set.size > 0 ? set : null;
}

/**
 * True when an Item has at least two variants with distinct positive prices
 * (whether storage-sized or non-storage service plans/tenors) (DOS/Rate#2057).
 * When an active `?storage=` filter narrows the card to a single storage size,
 * returns `false`; when filtering multiple sizes, evaluates only matching sizes.
 */
export function hasDistinctVariantPrices(
  row: ItemCatalogRow,
  onlyStorage?: readonly number[] | number | null
): boolean {
  if (!isPlainRecord(row)) return false;
  const filter = readStorageFilter(onlyStorage);
  if (filter && filter.size === 1) {
    return false;
  }
  const prices = new Set<number>();
  const variants = readOwnArrayItems<unknown>(ownProp(row, 'item_variants'));
  for (let i = 0; i < variants.length; i += 1) {
    const v = variants[i];
    if (!isPlainRecord(v)) continue;
    const storageGb = ownProp(v, 'storage_gb');
    if (
      filter &&
      !(
        typeof storageGb === 'number' &&
        Number.isFinite(storageGb) &&
        storageGb > 0 &&
        filter.has(normalizeZero(storageGb))
      )
    ) {
      continue;
    }
    const p = positivePrice(ownProp(v, 'min_price'));
    if (p > 0) {
      prices.add(p);
      if (prices.size >= 2) return true;
    }
  }
  return false;
}

const WEB_SAFE_VARIANT_KEY_RE = /^[a-z0-9][a-z0-9-]{0,40}$/;
const PLACEHOLDER_VARIANT_KEYS: ReadonlySet<string> = new Set([
  'unknown',
  'standard',
  'default',
]);
const PLACEHOLDER_VARIANT_NAMES: ReadonlySet<string> = new Set([
  'standard',
  'unknown',
  'default',
  'không rõ dung lượng',
  'khong ro dung luong',
]);
const MAX_NON_STORAGE_CARD_CHIPS = 3;
const MAX_NON_STORAGE_CHIP_LABEL_LEN = 22;

function compactNonStorageChipLabel(raw: string): string {
  const clean = sanitizeLoneSurrogates(raw).replace(WHITESPACE_RE, ' ').trim();
  if (clean.length <= MAX_NON_STORAGE_CHIP_LABEL_LEN) return clean;
  return `${truncateUtf16Safe(clean, MAX_NON_STORAGE_CHIP_LABEL_LEN - 1).trimEnd()}…`;
}

function makeSizeChip(label: string, href: string): ItemSizeChip {
  const chip = {} as ItemSizeChip;
  setOwnProperty(chip, 'label', label);
  setOwnProperty(chip, 'href', href);
  return chip;
}

/**
 * The variant chips of an Item card:
 * - For storage-sized Items (`storage_gb > 0`): each distinct size linking to
 *   the Item URL with `?v=` (design doc 5.1).
 * - For non-storage multi-variant Items (e.g. `vps-hosting`, `bank-savings`,
 *   `internet-telecom`, `cafes`) without `storage_gb`: up to 3 concise variant
 *   chips using `variant_name` (or `variant_key` fallback) plus a `+N` overflow
 *   chip linking to the Item page so cards stay compact (DOS/Rate#2057).
 * - None for a row with no Item, only placeholder (`unknown`/`standard`) keys,
 *   or fewer than two distinct variants: a single option is no choice.
 */
export function itemSizeChips(
  row: ItemCatalogRow,
  itemHref: string,
  formatStorage: (gb: number) => string,
  /** A `?storage=` filter: only the matching sizes, as the price (#1290). */
  onlyStorage?: readonly number[]
): ItemSizeChip[] {
  if (!isPlainRecord(row)) return [];
  const safeHref =
    typeof itemHref === 'string' ? sanitizeLoneSurrogates(itemHref) : '';
  const safeFormatStorage =
    typeof formatStorage === 'function'
      ? formatStorage
      : (gb: number) => String(gb);
  const rawVariants = readOwnArrayItems<unknown>(ownProp(row, 'item_variants'));
  const variants: Record<string, unknown>[] = [];
  for (let i = 0; i < rawVariants.length; i += 1) {
    const v = rawVariants[i];
    if (isPlainRecord(v)) appendItem(variants, v);
  }
  const filter = readStorageFilter(onlyStorage);
  let hasAnySized = false;
  for (let i = 0; i < variants.length; i += 1) {
    const storageGb = ownProp(variants[i], 'storage_gb');
    if (
      typeof storageGb === 'number' &&
      Number.isFinite(storageGb) &&
      storageGb > 0
    ) {
      hasAnySized = true;
      break;
    }
  }
  if (hasAnySized || filter !== null) {
    // One chip per size label: `256gb` and a later `256gb-cellular` (design
    // Q3) would read the same, so the first in variant order stands.
    const chips: ItemSizeChip[] = [];
    const labels = new Set<string>();
    for (let i = 0; i < variants.length; i += 1) {
      const v = variants[i]!;
      const storageGb = ownProp(v, 'storage_gb');
      if (
        typeof storageGb !== 'number' ||
        !Number.isFinite(storageGb) ||
        storageGb <= 0
      ) {
        continue;
      }
      const normalizedGb = normalizeZero(storageGb);
      if (filter && !filter.has(normalizedGb)) continue;
      let rawLabel: unknown;
      try {
        rawLabel = safeFormatStorage(normalizedGb);
      } catch {
        continue;
      }
      const label =
        typeof rawLabel === 'string' ? sanitizeLoneSurrogates(rawLabel) : '';
      if (!label || labels.has(label)) continue;
      labels.add(label);
      const variantKey = ownString(v, 'variant_key');
      appendItem(
        chips,
        makeSizeChip(label, `${safeHref}?v=${encodeURIComponent(variantKey)}`)
      );
    }
    return chips.length < 2 ? [] : chips;
  }

  // Non-storage multi-variant Item (service plans, bank tenors, ISP tiers, etc.).
  const nonStorageChips: ItemSizeChip[] = [];
  const seenKeys = new Set<string>();
  for (let i = 0; i < variants.length; i += 1) {
    const v = variants[i]!;
    const cleanKey = ownString(v, 'variant_key').trim().toLowerCase();
    if (
      !cleanKey ||
      PLACEHOLDER_VARIANT_KEYS.has(cleanKey) ||
      !WEB_SAFE_VARIANT_KEY_RE.test(cleanKey) ||
      seenKeys.has(cleanKey)
    ) {
      continue;
    }
    const rawName = ownString(v, 'variant_name').trim();
    const meaningfulName =
      rawName && !PLACEHOLDER_VARIANT_NAMES.has(rawName.toLowerCase())
        ? rawName
        : cleanKey;
    const label = compactNonStorageChipLabel(meaningfulName);
    if (!label) continue;
    seenKeys.add(cleanKey);
    appendItem(
      nonStorageChips,
      makeSizeChip(label, `${safeHref}?v=${encodeURIComponent(cleanKey)}`)
    );
  }
  if (nonStorageChips.length < 2) return [];
  if (nonStorageChips.length <= MAX_NON_STORAGE_CARD_CHIPS) {
    return nonStorageChips;
  }
  const hiddenCount = nonStorageChips.length - MAX_NON_STORAGE_CARD_CHIPS;
  const visible: ItemSizeChip[] = [];
  for (let i = 0; i < MAX_NON_STORAGE_CARD_CHIPS; i += 1) {
    appendItem(visible, nonStorageChips[i]!);
  }
  appendItem(visible, makeSizeChip(`+${hiddenCount}`, safeHref));
  return visible;
}

/**
 * Item rows in the order a price or merchant sort promises, by the numbers
 * the card shows: grouping keeps each Item where its first variant ranked,
 * which for a descending price sort is its dearest size (DOS/Rate#1155).
 * Stable, unpriced rows last; any other sort keeps the read's order.
 */
export function sortItemRows<T extends { min_price?: unknown }>(
  rows: readonly T[],
  sort: string | undefined
): T[] {
  const safeRows = readOwnArrayItems<T>(rows);
  if (sort === 'merchants_desc') {
    // By the merchant count the card shows (the Item's, all listings).
    const indexed: Array<{ row: T; index: number; merchants: number }> = [];
    for (let i = 0; i < safeRows.length; i += 1) {
      const row = safeRows[i]!;
      appendItem(indexed, {
        row,
        index: i,
        merchants: positivePrice(ownProp(row, 'merchant_count')),
      });
    }
    indexed.sort((a, b) => b.merchants - a.merchants || a.index - b.index);
    const out: T[] = [];
    for (let i = 0; i < indexed.length; i += 1) {
      appendItem(out, indexed[i]!.row);
    }
    return out;
  }
  if (sort !== 'price_asc' && sort !== 'price_desc') return safeRows;
  const dir = sort === 'price_asc' ? 1 : -1;
  const indexed: Array<{ row: T; index: number; price: number }> = [];
  for (let i = 0; i < safeRows.length; i += 1) {
    const row = safeRows[i]!;
    appendItem(indexed, {
      row,
      index: i,
      price: positivePrice(ownProp(row, 'min_price')),
    });
  }
  indexed.sort((a, b) => {
    if (a.price === 0 || b.price === 0) {
      return (
        (a.price === 0 ? 1 : 0) - (b.price === 0 ? 1 : 0) || a.index - b.index
      );
    }
    return (a.price - b.price) * dir || a.index - b.index;
  });
  const out: T[] = [];
  for (let i = 0; i < indexed.length; i += 1) {
    appendItem(out, indexed[i]!.row);
  }
  return out;
}

/**
 * Per-master counts summed over each Item row's sizes, keyed by the row's
 * id: an Item's rating covers all its listings, so the reviews kept out of
 * it are all its sizes' (DOS/Rate#1275). Rows with no Item keep their count.
 */
export function sumCountsByItemRow(
  rows: readonly ItemCatalogRow[],
  countsByMaster: Readonly<Record<string, number>>
): Record<string, number> {
  const out: Record<string, number> = {};
  if (isPlainRecord(countsByMaster)) {
    let keys: string[];
    try {
      keys = Object.keys(countsByMaster);
    } catch {
      keys = [];
    }
    let copied = 0;
    for (let i = 0; i < keys.length && copied < MAX_ARRAY_SCAN; i += 1) {
      const key = keys[i]!;
      if (isUnsafeObjectKey(key)) continue;
      const cleanKey = sanitizeLoneSurrogates(key);
      if (!cleanKey || isUnsafeObjectKey(cleanKey)) continue;
      try {
        if (cleanKey !== key && Object.hasOwn(countsByMaster, cleanKey)) {
          continue;
        }
      } catch {
        continue;
      }
      const val = ownProp(countsByMaster, key);
      if (typeof val === 'number' && Number.isFinite(val)) {
        setOwnProperty(out, cleanKey, normalizeZero(val));
        copied += 1;
      }
    }
  }
  const safeRows = readOwnArrayItems<unknown>(rows);
  for (let i = 0; i < safeRows.length; i += 1) {
    const row = safeRows[i];
    if (!isPlainRecord(row)) continue;
    const rowId = ownString(row, 'id');
    if (!rowId || isUnsafeObjectKey(rowId)) continue;
    const variants = readOwnArrayItems<unknown>(ownProp(row, 'item_variants'));
    if (variants.length === 0) continue;
    const ids = new Set<string>([rowId]);
    for (let j = 0; j < variants.length; j += 1) {
      const v = variants[j];
      if (!isPlainRecord(v)) continue;
      const vid = ownString(v, 'id');
      if (vid && !isUnsafeObjectKey(vid)) ids.add(vid);
    }
    let total = 0;
    for (const id of ids) {
      const raw = ownProp(countsByMaster, id);
      if (typeof raw === 'number' && Number.isFinite(raw)) {
        total += normalizeZero(raw);
      }
    }
    setOwnProperty(out, rowId, normalizeZero(total));
  }
  return out;
}
