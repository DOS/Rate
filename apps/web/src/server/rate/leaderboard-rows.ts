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

/**
 * The 100 best-rated Items of one category: one global top 100 could leave a
 * whole category out of its own tab (DOS/Rate#473). RATE_ITEM_MODEL on: read
 * past the first 100 variants so sizes do not crowd a tab (#1155, #1275);
 * off: the 100 best-rated variants as before.
 */
export async function getLeaderboardCategoryProducts(
  categorySlug: CanonicalCategorySlug
): Promise<MasterProduct[]> {
  const items = await getItemCatalogPage(
    (offset, limit) =>
      getCachedMasterProducts({
        categorySlug,
        limit,
        offset,
        sort: 'rating_desc',
      }),
    0,
    100,
    'rating_desc'
  );
  return (
    items ??
    getCachedMasterProducts({
      categorySlug,
      limit: 100,
      sort: 'rating_desc',
    })
  );
}

/** Counts of excluded reviews; none shown when the read fails (#1139). */
export function getLeaderboardFilteredCounts(): Promise<
  Record<string, number>
> {
  return getCachedFilteredReviewCountsByMaster().catch(
    () => ({}) as Record<string, number>
  );
}

/**
 * The counts of reviews kept out of the rating for just these rows: each
 * row's own id, its Item's sizes summed (#1275). The explorer needs no others.
 */
export function filteredCountsForRows(
  rows: readonly MasterProduct[],
  countsByMaster: Readonly<Record<string, number>>
): FilteredReviewCountsByMaster {
  const summed = sumCountsByItemRow(rows as never, countsByMaster);
  const out: Record<string, number> = {};
  for (const row of rows) {
    const ids = new Set<string>([row.id]);
    const variants = (row as { item_variants?: { id: string }[] })
      .item_variants;
    if (Array.isArray(variants)) for (const v of variants) ids.add(v.id);
    for (const id of ids) {
      if (typeof summed[id] === 'number') out[id] = summed[id];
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
  const formatted = options.namesFormatted
    ? products
    : products.map((p) =>
        withFormattedDisplayName(p, locale, { categorySlug: category })
      );
  return {
    category,
    rows: formatted.map(withLeaderboardRow) as MasterProduct[],
    filteredReviewCounts: filteredCountsForRows(formatted, countsByMaster),
  };
}

/** A category tab from a query value, or null when it is not a tab. */
export function parseLeaderboardCategory(
  raw: string | null
): CanonicalCategorySlug | null {
  const slug = (raw ?? '')
    .replace(/\p{Cc}+/gu, '')
    .trim()
    .toLowerCase();
  return VALID_LEADERBOARD_CATEGORIES.find((c) => c === slug) ?? null;
}
