/**
 * Zero-dependency canonical category slug registry (DOS/Rate#4951).
 *
 * Extracted from `master-category-slug.ts` so client components and lightweight
 * helpers (`business-directory.ts`, `ProductShareAuditButton.tsx`,
 * `list-sidebar-one.tsx`, `ReviewRequestsClient.tsx`) can validate canonical
 * category slugs without pulling the 44 KB `master-category-slug.ts` regex
 * inference table or `rate-domain-shell.ts` into client bundles.
 *
 * Re-exported from `master-category-slug.ts` and `rate-domain-shell.ts` for
 * 100% backwards compatibility.
 */

export type CanonicalCategorySlug =
  | 'smartphones'
  | 'tablets'
  | 'laptops'
  | 'smartwatches'
  | 'earbuds'
  | 'tvs'
  | 'air-conditioners'
  | 'refrigerators'
  | 'washing-machines'
  | 'air-purifiers'
  | 'bank-savings'
  | 'internet-telecom'
  | 'supplements'
  | 'cosmetics'
  | 'mother-baby'
  | 'restaurants'
  | 'cafes'
  | 'hotels'
  | 'homestays'
  | 'dental-clinics'
  | 'gyms-fitness'
  | 'spas-aesthetics'
  | 'english-centers'
  | 'credit-cards'
  | 'monitors'
  | 'cameras'
  | 'vps-hosting'
  | 'real-estate-projects'
  | 'real-estate-developers'
  | 'real-estate-contractors'
  | 'property-management'
  | 'chains'
  | 'banks'
  | 'bank-branches'
  | 'hosting-providers'
  | 'telecom-providers'
  | 'hospitals-clinics'
  | 'schools';

export const ALL_CANONICAL_CATEGORY_SLUGS: readonly CanonicalCategorySlug[] = [
  'smartphones',
  'tablets',
  'laptops',
  'smartwatches',
  'earbuds',
  'tvs',
  'air-conditioners',
  'refrigerators',
  'washing-machines',
  'air-purifiers',
  'bank-savings',
  'internet-telecom',
  'supplements',
  'cosmetics',
  'mother-baby',
  'restaurants',
  'cafes',
  'hotels',
  'homestays',
  'dental-clinics',
  'gyms-fitness',
  'spas-aesthetics',
  'english-centers',
  'credit-cards',
  'monitors',
  'cameras',
  'vps-hosting',
  'real-estate-projects',
  'real-estate-developers',
  'real-estate-contractors',
  'property-management',
  'chains',
  'banks',
  'bank-branches',
  'hosting-providers',
  'telecom-providers',
  'hospitals-clinics',
  'schools',
] as const;

export const CORE_TECH_CATEGORY_SLUGS: readonly CanonicalCategorySlug[] = [
  'smartphones',
  'tablets',
  'laptops',
  'smartwatches',
  'earbuds',
] as const;

const CANONICAL_CATEGORY_SLUG_SET = new Set<string>(
  ALL_CANONICAL_CATEGORY_SLUGS
);
const CORE_TECH_CATEGORY_SLUG_SET = new Set<string>(CORE_TECH_CATEGORY_SLUGS);

export function isCanonicalCategorySlug(
  value: unknown
): value is CanonicalCategorySlug {
  return typeof value === 'string' && CANONICAL_CATEGORY_SLUG_SET.has(value);
}

export function isCoreTechCategorySlug(value: unknown): boolean {
  return typeof value === 'string' && CORE_TECH_CATEGORY_SLUG_SET.has(value);
}

/**
 * Keep the 5 core tech categories, any populated category, or the explicitly
 * opened category visible while hiding unseeded Wave E1/E2 tabs/cards.
 */
export function isCategoryVisibleInDirectory(
  slug: string,
  productCount: number,
  activeSlug?: string | null
): boolean {
  if (
    typeof productCount === 'number' &&
    Number.isFinite(productCount) &&
    productCount > 0
  ) {
    return true;
  }
  if (
    typeof slug === 'string' &&
    typeof activeSlug === 'string' &&
    activeSlug.length > 0 &&
    slug === activeSlug
  ) {
    return true;
  }
  return isCoreTechCategorySlug(slug);
}
