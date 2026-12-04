import type { MasterProduct } from '@repo/shared-data';
import {
  brandHasForeignBranchLabel,
  cleanPlaceBrand,
} from '@repo/shared-data/rules';
import { isServiceCategorySlug } from './rate-domain-core';
import { trimOuterChars } from './string-trim';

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
  item: { id: string; slug: string; name: string; merchant_count: number };
  variants: readonly {
    id: string;
    variant_key: string;
    variant_name?: string | null;
    storage_gb: number | null;
    min_price: number;
  }[];
}

const positivePrice = (raw: unknown): number => {
  const n = Number(raw);
  return Number.isFinite(n) && n > 0 ? n : 0;
};

/**
 * One row per Item, in the order of each Item's first (best-ranked) variant;
 * a row with no Item stays as it is. The price range covers the variants
 * this read returned, so a `?storage=` filter shows the matching sizes'
 * prices (the filter means "has a variant of that size").
 */
export function groupRowsByItem<T extends MasterProduct>(
  rows: readonly T[],
  links: ReadonlyMap<string, ItemLinkInput>
): Array<T & ItemCatalogRow> {
  const out: Array<T & ItemCatalogRow> = [];
  const byItem = new Map<string, number>();
  for (const row of rows) {
    const link = row?.id ? links.get(row.id) : undefined;
    if (!link) {
      out.push(row as T & ItemCatalogRow);
      continue;
    }
    const min = positivePrice(row.min_price);
    const max = Math.max(positivePrice(row.max_price), min);
    const at = byItem.get(link.item.id);
    if (at === undefined) {
      byItem.set(link.item.id, out.length);
      out.push({
        ...row,
        name: link.item.name || row.name,
        min_price: min,
        max_price: max,
        merchant_count: Math.max(
          Number(link.item.merchant_count) || 0,
          Number(row.merchant_count) || 0
        ),
        item_slug: link.item.slug,
        item_variants: link.variants.map((v) => ({
          id: v.id,
          variant_key: v.variant_key,
          ...(typeof v.variant_name === 'string' && v.variant_name.trim()
            ? { variant_name: v.variant_name.trim() }
            : {}),
          storage_gb: v.storage_gb,
          min_price: positivePrice(v.min_price),
        })),
      });
      continue;
    }
    const card = out[at]!;
    const cardMin = positivePrice(card.min_price);
    const cardMax = Math.max(positivePrice(card.max_price), max);
    if (min > 0 && (cardMin === 0 || min < cardMin)) {
      // The cheapest size stands for the Item: its slug is what compare and
      // the watchlist save, so the card's "from" price is that size's price.
      out[at] = {
        ...row,
        name: card.name,
        min_price: min,
        max_price: cardMax,
        merchant_count: card.merchant_count,
        item_slug: card.item_slug,
        item_variants: card.item_variants,
      };
    } else {
      card.max_price = cardMax;
    }
  }
  return out;
}

/** The link target of a catalogue row: its Item when it has one. */
export function catalogRowSlug(row: {
  slug: string;
  item_slug?: string;
}): string {
  return row.item_slug || row.slug;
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
  return typeof brand === 'string' ? cleanPlaceBrand(brand) : (brand ?? null);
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
  const byLower = new Map<string, { name: string; keys: Set<string> }>();
  for (const r of rows) {
    const brand = typeof r.brand === 'string' ? r.brand.trim() : '';
    if (!brand || !r.key) continue;
    if (options.placeCategory && brandHasForeignBranchLabel(brand)) continue;
    const lower = brand.toLowerCase();
    const entry = byLower.get(lower);
    if (entry) {
      entry.keys.add(r.key);
      // Prefer a cased spelling ("Apple") over an all-lowercase one.
      if (entry.name === entry.name.toLowerCase() && brand !== lower) {
        entry.name = brand;
      }
    } else {
      byLower.set(lower, { name: brand, keys: new Set([r.key]) });
    }
  }
  return Array.from(byLower.values())
    .map((e) => ({ name: e.name, count: e.keys.size }))
    .sort((a, b) => b.count - a.count || a.name.localeCompare(b.name));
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
  for (const row of rows) {
    if (!row.categoryId || !row.id) continue;
    const key =
      row.itemId && publishedItemIds.has(row.itemId)
        ? `item:${row.itemId}`
        : `master:${row.id}`;
    const keys = keysByCategory.get(row.categoryId);
    if (keys) keys.add(key);
    else keysByCategory.set(row.categoryId, new Set([key]));
  }
  return new Map(
    Array.from(keysByCategory, ([categoryId, keys]) => [categoryId, keys.size])
  );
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
  for (const row of rows) {
    const itemSlug = itemSlugByVariantSlug.get(row.slug);
    if (!itemSlug) {
      out.push(row);
      continue;
    }
    const at = bySlug.get(itemSlug);
    if (at === undefined) {
      bySlug.set(itemSlug, out.length);
      out.push({ ...row, slug: itemSlug });
      continue;
    }
    const kept = out[at]!;
    const keptTime = Date.parse(kept.updated_at ?? '') || 0;
    const rowTime = Date.parse(row.updated_at ?? '') || 0;
    if (rowTime > keptTime) out[at] = { ...kept, updated_at: row.updated_at };
  }
  return out;
}

/** A variant chip on an Item card: its label and the Item URL preselecting it. */
export interface ItemSizeChip {
  label: string;
  href: string;
}

const STORAGE_VARIANT_CATEGORY_SLUGS = new Set([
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
      ? (trimOuterChars(categorySlugOrPath.trim().toLowerCase(), '/').split(
          '/'
        )[0] ?? '')
      : '';
  if (!clean || STORAGE_VARIANT_CATEGORY_SLUGS.has(clean)) {
    return 'storage';
  }
  if (isServiceCategorySlug(clean)) {
    return 'plans';
  }
  return 'options';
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
  const filterValues =
    typeof onlyStorage === 'number' &&
    Number.isFinite(onlyStorage) &&
    onlyStorage > 0
      ? [onlyStorage]
      : Array.isArray(onlyStorage)
        ? onlyStorage.filter(
            (n) => typeof n === 'number' && Number.isFinite(n) && n > 0
          )
        : [];
  const filter = filterValues.length > 0 ? new Set(filterValues) : null;
  if (filter && filter.size === 1) {
    return false;
  }
  const prices = new Set<number>();
  for (const v of row.item_variants ?? []) {
    if (
      filter &&
      !(
        typeof v.storage_gb === 'number' &&
        v.storage_gb > 0 &&
        filter.has(v.storage_gb)
      )
    ) {
      continue;
    }
    const p = positivePrice(v.min_price);
    if (p > 0) {
      prices.add(p);
      if (prices.size >= 2) return true;
    }
  }
  return false;
}

const WEB_SAFE_VARIANT_KEY_RE = /^[a-z0-9][a-z0-9-]{0,40}$/;
const PLACEHOLDER_VARIANT_KEYS = new Set(['unknown', 'standard', 'default']);
const PLACEHOLDER_VARIANT_NAMES = new Set([
  'standard',
  'unknown',
  'default',
  'không rõ dung lượng',
  'khong ro dung luong',
]);
const MAX_NON_STORAGE_CARD_CHIPS = 3;
const MAX_NON_STORAGE_CHIP_LABEL_LEN = 22;

function compactNonStorageChipLabel(raw: string): string {
  const clean = raw.replace(/\s+/g, ' ').trim();
  if (clean.length <= MAX_NON_STORAGE_CHIP_LABEL_LEN) return clean;
  return `${clean.slice(0, MAX_NON_STORAGE_CHIP_LABEL_LEN - 1).trimEnd()}…`;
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
  const variants = row.item_variants ?? [];
  const filter =
    onlyStorage && onlyStorage.length > 0 ? new Set(onlyStorage) : null;
  const hasAnySized = variants.some(
    (v) => typeof v.storage_gb === 'number' && v.storage_gb > 0
  );
  if (hasAnySized || filter !== null) {
    const sized = variants.filter(
      (v) =>
        typeof v.storage_gb === 'number' &&
        v.storage_gb > 0 &&
        (!filter || filter.has(v.storage_gb))
    );
    // One chip per size label: `256gb` and a later `256gb-cellular` (design
    // Q3) would read the same, so the first in variant order stands.
    const chips: ItemSizeChip[] = [];
    const labels = new Set<string>();
    for (const v of sized) {
      const label = formatStorage(v.storage_gb as number);
      if (labels.has(label)) continue;
      labels.add(label);
      chips.push({
        label,
        href: `${itemHref}?v=${encodeURIComponent(v.variant_key)}`,
      });
    }
    return chips.length < 2 ? [] : chips;
  }

  // Non-storage multi-variant Item (service plans, bank tenors, ISP tiers, etc.).
  const nonStorageChips: ItemSizeChip[] = [];
  const seenKeys = new Set<string>();
  for (const v of variants) {
    const cleanKey =
      typeof v.variant_key === 'string'
        ? v.variant_key.trim().toLowerCase()
        : '';
    if (
      !cleanKey ||
      PLACEHOLDER_VARIANT_KEYS.has(cleanKey) ||
      !WEB_SAFE_VARIANT_KEY_RE.test(cleanKey) ||
      seenKeys.has(cleanKey)
    ) {
      continue;
    }
    const rawName =
      typeof v.variant_name === 'string' ? v.variant_name.trim() : '';
    const meaningfulName =
      rawName && !PLACEHOLDER_VARIANT_NAMES.has(rawName.toLowerCase())
        ? rawName
        : cleanKey;
    const label = compactNonStorageChipLabel(meaningfulName);
    if (!label) continue;
    seenKeys.add(cleanKey);
    nonStorageChips.push({
      label,
      href: `${itemHref}?v=${encodeURIComponent(cleanKey)}`,
    });
  }
  if (nonStorageChips.length < 2) return [];
  if (nonStorageChips.length <= MAX_NON_STORAGE_CARD_CHIPS) {
    return nonStorageChips;
  }
  const hiddenCount = nonStorageChips.length - MAX_NON_STORAGE_CARD_CHIPS;
  return [
    ...nonStorageChips.slice(0, MAX_NON_STORAGE_CARD_CHIPS),
    { label: `+${hiddenCount}`, href: itemHref },
  ];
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
  if (sort === 'merchants_desc') {
    // By the merchant count the card shows (the Item's, all listings).
    return rows
      .map((row, index) => ({ row, index }))
      .sort(
        (a, b) =>
          positivePrice(
            (b.row as { merchant_count?: unknown }).merchant_count
          ) -
            positivePrice(
              (a.row as { merchant_count?: unknown }).merchant_count
            ) || a.index - b.index
      )
      .map((e) => e.row);
  }
  if (sort !== 'price_asc' && sort !== 'price_desc') return [...rows];
  const dir = sort === 'price_asc' ? 1 : -1;
  return rows
    .map((row, index) => ({ row, index, price: positivePrice(row.min_price) }))
    .sort((a, b) => {
      if (a.price === 0 || b.price === 0) {
        return (
          (a.price === 0 ? 1 : 0) - (b.price === 0 ? 1 : 0) || a.index - b.index
        );
      }
      return (a.price - b.price) * dir || a.index - b.index;
    })
    .map((e) => e.row);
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
  const out: Record<string, number> = { ...countsByMaster };
  for (const row of rows) {
    if (!row.item_variants || row.item_variants.length === 0) continue;
    const ids = new Set([row.id, ...row.item_variants.map((v) => v.id)]);
    let total = 0;
    for (const id of ids) total += Number(countsByMaster[id]) || 0;
    out[row.id] = total;
  }
  return out;
}
