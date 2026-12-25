import type { CanonicalCategorySlug } from './master-category-slug';

/**
 * Zero-domain place-category slug sets and predicates (DOS/Rate#4907).
 *
 * Kept strictly free of `@/lib/rate-domain-shell` runtime imports so PDP hero
 * components (`ProductHeroGallery` -> `lib/product-gallery.ts`) never pull
 * catalog domain shells or `merchant-pricing-risk.ts` into initial route
 * bundles. Re-exported from `rate-domain-shell.ts` for backwards compatibility.
 */

export const WAVE_E4_PLACE_CATEGORY_SLUGS: readonly CanonicalCategorySlug[] = [
  'restaurants',
  'cafes',
  'hotels',
  'homestays',
] as const;

/** Wave E5 local place categories (DOS/Rate#1937, #1968). */
export const WAVE_E5_PLACE_CATEGORY_SLUGS: readonly CanonicalCategorySlug[] = [
  'dental-clinics',
  'gyms-fitness',
  'spas-aesthetics',
  'english-centers',
] as const;

/** Real Estate place categories (`entity_type = 'place'`, DOS/Rate#2082). */
export const REAL_ESTATE_PLACE_CATEGORY_SLUGS: readonly CanonicalCategorySlug[] =
  ['real-estate-projects'] as const;

/** Bank branch & transaction office Place category (`entity_type = 'place'`, DOS/Rate#2276). */
export const BANK_BRANCH_PLACE_CATEGORY_SLUGS: readonly CanonicalCategorySlug[] =
  ['bank-branches'] as const;

/** Hospitals & Clinics Place category (`entity_type = 'place'`, DOS/Rate#3139). */
export const HOSPITAL_CLINIC_PLACE_CATEGORY_SLUGS: readonly CanonicalCategorySlug[] =
  ['hospitals-clinics'] as const;

/** Schools Place category (`entity_type = 'place'`, DOS/Rate#3139). */
export const SCHOOL_PLACE_CATEGORY_SLUGS: readonly CanonicalCategorySlug[] = [
  'schools',
] as const;

export const PLACE_CATEGORY_SLUGS: readonly CanonicalCategorySlug[] = [
  ...WAVE_E4_PLACE_CATEGORY_SLUGS,
  ...WAVE_E5_PLACE_CATEGORY_SLUGS,
  ...REAL_ESTATE_PLACE_CATEGORY_SLUGS,
  ...BANK_BRANCH_PLACE_CATEGORY_SLUGS,
  ...HOSPITAL_CLINIC_PLACE_CATEGORY_SLUGS,
  ...SCHOOL_PLACE_CATEGORY_SLUGS,
] as const;

const WAVE_E4_PLACE_CATEGORY_SLUG_SET = new Set<string>(
  WAVE_E4_PLACE_CATEGORY_SLUGS
);
const WAVE_E5_PLACE_CATEGORY_SLUG_SET = new Set<string>(
  WAVE_E5_PLACE_CATEGORY_SLUGS
);
const REAL_ESTATE_PLACE_CATEGORY_SLUG_SET = new Set<string>(
  REAL_ESTATE_PLACE_CATEGORY_SLUGS
);
const BANK_BRANCH_PLACE_CATEGORY_SLUG_SET = new Set<string>(
  BANK_BRANCH_PLACE_CATEGORY_SLUGS
);
const HOSPITAL_CLINIC_PLACE_CATEGORY_SLUG_SET = new Set<string>(
  HOSPITAL_CLINIC_PLACE_CATEGORY_SLUGS
);
const SCHOOL_PLACE_CATEGORY_SLUG_SET = new Set<string>(
  SCHOOL_PLACE_CATEGORY_SLUGS
);
const PLACE_CATEGORY_SLUG_SET = new Set<string>(PLACE_CATEGORY_SLUGS);

export function isWaveE4PlaceCategorySlug(value: unknown): boolean {
  return (
    typeof value === 'string' && WAVE_E4_PLACE_CATEGORY_SLUG_SET.has(value)
  );
}

export function isWaveE5PlaceCategorySlug(value: unknown): boolean {
  return (
    typeof value === 'string' && WAVE_E5_PLACE_CATEGORY_SLUG_SET.has(value)
  );
}

export function isRealEstatePlaceCategorySlug(value: unknown): boolean {
  return (
    typeof value === 'string' && REAL_ESTATE_PLACE_CATEGORY_SLUG_SET.has(value)
  );
}

export function isBankBranchPlaceCategorySlug(value: unknown): boolean {
  return (
    typeof value === 'string' && BANK_BRANCH_PLACE_CATEGORY_SLUG_SET.has(value)
  );
}

export function isHospitalClinicPlaceCategorySlug(value: unknown): boolean {
  return (
    typeof value === 'string' &&
    HOSPITAL_CLINIC_PLACE_CATEGORY_SLUG_SET.has(value)
  );
}

export function isSchoolPlaceCategorySlug(value: unknown): boolean {
  return typeof value === 'string' && SCHOOL_PLACE_CATEGORY_SLUG_SET.has(value);
}

/** Wave E4, Wave E5, Real Estate project, bank branch, hospital/clinic, and school places: masters with `entity_type = 'place'`. */
export function isPlaceCategorySlug(value: unknown): boolean {
  return typeof value === 'string' && PLACE_CATEGORY_SLUG_SET.has(value);
}
