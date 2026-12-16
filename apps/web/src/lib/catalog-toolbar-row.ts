import type { ItemCatalogRow } from '@/lib/item-directory';

/**
 * The fields of a catalogue row the category toolbar (compare picker and the
 * Markdown, CSV and JSON exports) reads. The page used to send every field of
 * every row to that client component, about 80 KB raw of the HTML: key specs,
 * image lists, colours and variant chips the toolbar never touches
 * (DOS/Rate#3147). A new field the toolbar starts to read goes in this list.
 *
 * Read through `resolveCatalogExportSlug`, `resolveCatalogExportCurrency`
 * (slug, name, model, category_id, metadata, specifications),
 * `resolveCompareEffectiveUserRating` (rating_score, user_rating_weighted,
 * average_rating, total_reviews), `resolveCompareExpertRating10`
 * (expert_rating) and the row builders (brand, prices, merchant_count,
 * authentic_review_count).
 */
export const CATALOG_TOOLBAR_ROW_FIELDS = [
  'slug',
  'item_slug',
  'name',
  'brand',
  'model',
  'category_id',
  'metadata',
  'specifications',
  'min_price',
  'max_price',
  'merchant_count',
  'total_reviews',
  'authentic_review_count',
  'average_rating',
  'user_rating_weighted',
  'rating_score',
  'expert_rating',
  'expert_score_origin',
] as const satisfies readonly (keyof ItemCatalogRow)[];

export type CatalogToolbarRow = Pick<
  ItemCatalogRow,
  (typeof CATALOG_TOOLBAR_ROW_FIELDS)[number]
>;

/** A row cut to the toolbar's fields; a field the row does not carry stays absent. */
export function toCatalogToolbarRow(row: ItemCatalogRow): CatalogToolbarRow {
  const out: Record<string, unknown> = {};
  for (const key of CATALOG_TOOLBAR_ROW_FIELDS) {
    if (Object.hasOwn(row, key)) out[key] = row[key];
  }
  return out as CatalogToolbarRow;
}
