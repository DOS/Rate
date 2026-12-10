/**
 * The meta description of a product, brand or place detail page. A page with 0 reviews never
 * carries copy that promises reviews (DOS/Rate#3473), so the description picks the `*NoReviews`
 * key for it. Kept out of the page file so the choice is tested directly.
 */

/** The slice of a next-intl translator this helper needs. */
export type MetaDescriptionTranslator = (
  key:
    | 'metaDesc'
    | 'metaDescNoReviews'
    | 'metaDescNoStock'
    | 'metaDescNoStockNoReviews'
    | 'metaDescOrganization'
    | 'metaDescOrganizationNoReviews',
  values: Record<string, string | number>
) => string;

export interface EntityMetaDescriptionOptions {
  readonly isOrganization: boolean;
  readonly hasPrice: boolean;
  readonly name: string;
  readonly brand: string;
  readonly merchantCount: number;
  /** False for 0 reviews: the copy never promises reviews the page cannot show (#3473). */
  readonly hasReviews: boolean;
  /** A place's own description, which never reads as a store listing. */
  readonly placeDescription?: string | null;
}

export function resolveEntityMetaDescription(
  t: MetaDescriptionTranslator,
  options: EntityMetaDescriptionOptions
): string {
  if (options.placeDescription) return options.placeDescription;
  if (options.isOrganization) {
    return t(
      options.hasReviews
        ? 'metaDescOrganization'
        : 'metaDescOrganizationNoReviews',
      { name: options.name }
    );
  }
  return options.hasPrice
    ? t(options.hasReviews ? 'metaDesc' : 'metaDescNoReviews', {
        name: options.name,
        brand: options.brand,
        merchantCount: options.merchantCount,
      })
    : t(options.hasReviews ? 'metaDescNoStock' : 'metaDescNoStockNoReviews', {
        name: options.name,
        brand: options.brand,
      });
}
