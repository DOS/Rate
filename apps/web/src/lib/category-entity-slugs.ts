import type { CanonicalCategorySlug } from './canonical-category-slugs';
import { isPlaceCategorySlug } from './place-category-slugs';

/**
 * Zero-domain service/organization category slug sets, predicates, and
 * `MAX_VALID_VND_PRICE` leaf module (DOS/Rate#4922).
 *
 * Kept strictly free of `@/lib/rate-domain-shell` runtime imports so catalog
 * listing cards (`ProductCard.tsx`) never pull catalog domain shells or
 * `merchant-pricing-risk.ts` into initial route bundles. Re-exported from
 * `rate-domain-shell.ts` for backwards compatibility.
 */

export const MAX_VALID_VND_PRICE = 1_000_000_000;

export const WAVE_E2_SERVICE_CATEGORY_SLUGS: readonly CanonicalCategorySlug[] =
  ['bank-savings', 'internet-telecom'] as const;

/** Wave E5 Phase 2 service categories (DOS/Rate#1968). */
export const WAVE_E5_SERVICE_CATEGORY_SLUGS: readonly CanonicalCategorySlug[] =
  ['credit-cards'] as const;

/** Wave E6 service categories (DOS/Rate#1976). */
export const WAVE_E6_SERVICE_CATEGORY_SLUGS: readonly CanonicalCategorySlug[] =
  ['vps-hosting'] as const;

/** All service categories (`entity_type = 'service'`). */
export const SERVICE_CATEGORY_SLUGS: readonly CanonicalCategorySlug[] = [
  ...WAVE_E2_SERVICE_CATEGORY_SLUGS,
  ...WAVE_E5_SERVICE_CATEGORY_SLUGS,
  ...WAVE_E6_SERVICE_CATEGORY_SLUGS,
] as const;

/** Real Estate organization categories (`entity_type = 'organization'`, DOS/Rate#2082). */
export const REAL_ESTATE_ORGANIZATION_CATEGORY_SLUGS: readonly CanonicalCategorySlug[] =
  [
    'real-estate-developers',
    'real-estate-contractors',
    'property-management',
  ] as const;

/** Multi-branch chain brand organization category (`entity_type = 'organization'`, DOS/Rate#2104). */
export const CHAIN_ORGANIZATION_CATEGORY_SLUGS: readonly CanonicalCategorySlug[] =
  ['chains'] as const;

/** Financial institution organization category (`entity_type = 'organization'`, DOS/Rate#2157). */
export const BANK_ORGANIZATION_CATEGORY_SLUGS: readonly CanonicalCategorySlug[] =
  ['banks'] as const;

/** Hosting & Cloud provider organization category (`entity_type = 'organization'`, DOS/Rate#2382). */
export const HOSTING_PROVIDER_ORGANIZATION_CATEGORY_SLUGS: readonly CanonicalCategorySlug[] =
  ['hosting-providers'] as const;

/** Telecom & ISP provider organization category (`entity_type = 'organization'`, DOS/Rate#2382). */
export const TELECOM_PROVIDER_ORGANIZATION_CATEGORY_SLUGS: readonly CanonicalCategorySlug[] =
  ['telecom-providers'] as const;

export const ORGANIZATION_CATEGORY_SLUGS: readonly CanonicalCategorySlug[] = [
  ...REAL_ESTATE_ORGANIZATION_CATEGORY_SLUGS,
  ...CHAIN_ORGANIZATION_CATEGORY_SLUGS,
  ...BANK_ORGANIZATION_CATEGORY_SLUGS,
  ...HOSTING_PROVIDER_ORGANIZATION_CATEGORY_SLUGS,
  ...TELECOM_PROVIDER_ORGANIZATION_CATEGORY_SLUGS,
] as const;

const WAVE_E2_SERVICE_CATEGORY_SLUG_SET = new Set<string>(
  WAVE_E2_SERVICE_CATEGORY_SLUGS
);
const WAVE_E5_SERVICE_CATEGORY_SLUG_SET = new Set<string>(
  WAVE_E5_SERVICE_CATEGORY_SLUGS
);
const WAVE_E6_SERVICE_CATEGORY_SLUG_SET = new Set<string>(
  WAVE_E6_SERVICE_CATEGORY_SLUGS
);
const SERVICE_CATEGORY_SLUG_SET = new Set<string>(SERVICE_CATEGORY_SLUGS);
const ORGANIZATION_CATEGORY_SLUG_SET = new Set<string>(
  ORGANIZATION_CATEGORY_SLUGS
);

export function isWaveE2ServiceCategorySlug(value: unknown): boolean {
  return (
    typeof value === 'string' && WAVE_E2_SERVICE_CATEGORY_SLUG_SET.has(value)
  );
}

export function isWaveE5ServiceCategorySlug(value: unknown): boolean {
  return (
    typeof value === 'string' && WAVE_E5_SERVICE_CATEGORY_SLUG_SET.has(value)
  );
}

export function isWaveE6ServiceCategorySlug(value: unknown): boolean {
  return (
    typeof value === 'string' && WAVE_E6_SERVICE_CATEGORY_SLUG_SET.has(value)
  );
}

/** Wave E2, Wave E5, and Wave E6 services: masters with `entity_type = 'service'`. */
export function isServiceCategorySlug(value: unknown): boolean {
  return typeof value === 'string' && SERVICE_CATEGORY_SLUG_SET.has(value);
}

/** Organizations (`entity_type = 'organization'`, DOS/Rate#2082). */
export function isOrganizationCategorySlug(value: unknown): boolean {
  return typeof value === 'string' && ORGANIZATION_CATEGORY_SLUG_SET.has(value);
}

/**
 * Non-retail `place` and `organization` entities/categories do not carry
 * retail e-commerce offers, price history, or deal radar pricing.
 */
export function isNonRetailCategoryOrEntity(
  categorySlug: unknown,
  entityType?: unknown
): boolean {
  return (
    entityType === 'place' ||
    entityType === 'organization' ||
    isPlaceCategorySlug(categorySlug) ||
    isOrganizationCategorySlug(categorySlug)
  );
}
