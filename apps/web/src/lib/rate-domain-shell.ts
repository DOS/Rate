/**
 * Zero-rules client shell domain helpers: canonical category slugs, routing,
 * image URL sanitization/resizing, price limit, listing currency resolution,
 * and basic 5-star numeric normalization.
 *
 * Kept separate from `rate-domain-core.ts` so Home (`/`) and shell client
 * modules never pull `@repo/shared-data/rules` into initial bundles
 * (DOS/Rate#3848).
 */
import type { MasterProduct } from '@repo/shared-data';
export { resolveListingPriceCurrency } from './listing-price-currency';
import { REAL_ESTATE_PLACE_CATEGORY_SLUGS } from './place-category-slugs';
export {
  BANK_BRANCH_PLACE_CATEGORY_SLUGS,
  HOSPITAL_CLINIC_PLACE_CATEGORY_SLUGS,
  PLACE_CATEGORY_SLUGS,
  REAL_ESTATE_PLACE_CATEGORY_SLUGS,
  SCHOOL_PLACE_CATEGORY_SLUGS,
  WAVE_E4_PLACE_CATEGORY_SLUGS,
  WAVE_E5_PLACE_CATEGORY_SLUGS,
  isBankBranchPlaceCategorySlug,
  isHospitalClinicPlaceCategorySlug,
  isPlaceCategorySlug,
  isRealEstatePlaceCategorySlug,
  isSchoolPlaceCategorySlug,
  isWaveE4PlaceCategorySlug,
  isWaveE5PlaceCategorySlug,
} from './place-category-slugs';
import { REAL_ESTATE_ORGANIZATION_CATEGORY_SLUGS } from './category-entity-slugs';
export {
  BANK_ORGANIZATION_CATEGORY_SLUGS,
  CHAIN_ORGANIZATION_CATEGORY_SLUGS,
  HOSTING_PROVIDER_ORGANIZATION_CATEGORY_SLUGS,
  MAX_VALID_VND_PRICE,
  ORGANIZATION_CATEGORY_SLUGS,
  REAL_ESTATE_ORGANIZATION_CATEGORY_SLUGS,
  SERVICE_CATEGORY_SLUGS,
  TELECOM_PROVIDER_ORGANIZATION_CATEGORY_SLUGS,
  WAVE_E2_SERVICE_CATEGORY_SLUGS,
  WAVE_E5_SERVICE_CATEGORY_SLUGS,
  WAVE_E6_SERVICE_CATEGORY_SLUGS,
  isNonRetailCategoryOrEntity,
  isOrganizationCategorySlug,
  isServiceCategorySlug,
  isWaveE2ServiceCategorySlug,
  isWaveE5ServiceCategorySlug,
  isWaveE6ServiceCategorySlug,
} from './category-entity-slugs';
import type { CanonicalCategorySlug } from './canonical-category-slugs';
export {
  ALL_CANONICAL_CATEGORY_SLUGS,
  CORE_TECH_CATEGORY_SLUGS,
  isCanonicalCategorySlug,
  isCategoryVisibleInDirectory,
  isCoreTechCategorySlug,
  type CanonicalCategorySlug,
} from './canonical-category-slugs';
export { getCategoryRouteHref } from './category-route-href';
export {
  KNOWN_LOCAL_DEVICE_IMAGES,
  firstImageUrl,
  isImageUrl,
  productImageUrl,
  resolveProductImageUrl,
  usableImageUrls,
} from './product-image-url';
import {
  WAVE_E1_CATEGORY_SLUGS,
  WAVE_E3_CATEGORY_SLUGS,
  WAVE_E6_PRODUCT_CATEGORY_SLUGS,
  getMasterProductCategorySlug,
  normalizeCanonicalCategoryHint,
} from './master-category-slug';
export {
  WAVE_E1_CATEGORY_SLUGS,
  WAVE_E3_CATEGORY_SLUGS,
  WAVE_E6_PRODUCT_CATEGORY_SLUGS,
  getMasterProductCategorySlug,
} from './master-category-slug';
export {
  hasReviewRiskEvidence,
  knownDosafeRiskScore,
  parseFiniteNumericSpec,
  reviewRiskScoreOrNull,
} from './merchant-risk-score';
export {
  normalizeCompareFiveStarRating,
  resolveCompareEffectiveUserRating,
  resolveCompareExpertRating10,
  resolveCompareExpertRating5Shown,
  resolveEffectiveReviewCount,
  resolveMarketplaceAverageRating5,
  resolveStoredRatingScore,
} from './rating-score-resolvers';
export {
  PRICING_RISK_REASON_CODES,
  extractMerchantPricingRisk,
  formatMerchantPricingRiskReason,
  formatMerchantPricingRiskReasons,
  formatMerchantPricingRiskSummaryText,
  hasPricingRiskHeuristicMarker,
  knownPricingRiskScore,
  resolveMerchantPricingRisk,
  sanitizeMerchantPricingRisk,
  type MerchantPricingRisk,
  type PricingRiskReasonCode,
} from './merchant-pricing-risk';
import { isPlainRecord, sanitizeLoneSurrogates } from './client-guards';

const UNSAFE_KEYS: ReadonlySet<string> = new Set([
  '__proto__',
  'constructor',
  'prototype',
]);
const CONTROL_CHARS_RE = /\p{Cc}+/gu;

function safeOwnProp(obj: unknown, key: string): unknown {
  if (!isPlainRecord(obj) || UNSAFE_KEYS.has(key)) return undefined;
  try {
    return Object.hasOwn(obj, key) ? obj[key] : undefined;
  } catch {
    return undefined;
  }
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

function safeString(value: unknown): string {
  return typeof value === 'string' ? sanitizeLoneSurrogates(value) : '';
}

export const REVIEW_IMAGES_MAX = 6;

export {
  CF_IMAGE_HOST,
  CF_IMAGE_TRANSFORM_WIDTHS,
  isCfImageTransformEnabled,
  sizedStoreImageUrl,
  storeImageSrcSet,
  type CfImageTransformOptions,
  type CfImageTransformWidth,
  type StoreImageSrcSetOptions,
} from './store-image-url';

export const REAL_ESTATE_CATEGORY_SLUGS: readonly CanonicalCategorySlug[] = [
  ...REAL_ESTATE_PLACE_CATEGORY_SLUGS,
  ...REAL_ESTATE_ORGANIZATION_CATEGORY_SLUGS,
] as const;

const WAVE_E1_CATEGORY_SLUG_SET = new Set<string>(WAVE_E1_CATEGORY_SLUGS);
const WAVE_E3_CATEGORY_SLUG_SET = new Set<string>(WAVE_E3_CATEGORY_SLUGS);
const WAVE_E6_PRODUCT_CATEGORY_SLUG_SET = new Set<string>(
  WAVE_E6_PRODUCT_CATEGORY_SLUGS
);
const REAL_ESTATE_CATEGORY_SLUG_SET = new Set<string>(
  REAL_ESTATE_CATEGORY_SLUGS
);

export function isWaveE1CategorySlug(value: unknown): boolean {
  return typeof value === 'string' && WAVE_E1_CATEGORY_SLUG_SET.has(value);
}

export function isWaveE3CategorySlug(value: unknown): boolean {
  return typeof value === 'string' && WAVE_E3_CATEGORY_SLUG_SET.has(value);
}

export function isWaveE6ProductCategorySlug(value: unknown): boolean {
  return (
    typeof value === 'string' && WAVE_E6_PRODUCT_CATEGORY_SLUG_SET.has(value)
  );
}

export function isRealEstateCategorySlug(value: unknown): boolean {
  return typeof value === 'string' && REAL_ESTATE_CATEGORY_SLUG_SET.has(value);
}

/** Trims leading and trailing `/` characters in linear time without regex backtracking. */
function trimOuterSlashes(value: string): string {
  let start = 0;
  let end = value.length;
  while (start < end && value.charCodeAt(start) === 47) start++;
  while (end > start && value.charCodeAt(end - 1) === 47) end--;
  return start === 0 && end === value.length ? value : value.slice(start, end);
}

const VALID_MASTER_SLUG_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,255}$/;
const RESERVED_SLUG_LITERAL_RE =
  /^(?:0+|null|undefined|nan|infinity|-infinity|true|false)$/i;
const FOREIGN_CATEGORY_HREF_RE = /^\/[a-z-]+\/[^/]+$/;

/**
 * Resolve the canonical product detail route (`/smartphones/[slug]`, `/tablets/[slug]`, `/laptops/[slug]`, `/smartwatches/[slug]`, or `/earbuds/[slug]`)
 * for a MasterProduct across all categories.
 */
export function getMasterProductHref(
  product: Pick<MasterProduct, 'slug'> & {
    name?: string | null;
    model?: string | null;
    category_id?: string | null;
    metadata?: Record<string, unknown> | null;
    specifications?:
      { category_slug?: string | null } | Record<string, unknown> | null;
  },
  categorySlugById?: ReadonlyMap<string, string>
): string {
  const safeProduct = isPlainRecord(product) ? product : null;
  const catSlug = getMasterProductCategorySlug(
    (safeProduct ?? { slug: '' }) as Parameters<
      typeof getMasterProductCategorySlug
    >[0],
    categorySlugById
  );
  const rawSlug = truncateUtf16Safe(
    trimOuterSlashes(
      safeString(safeOwnProp(safeProduct, 'slug'))
        .replace(CONTROL_CHARS_RE, '')
        .trim()
    ),
    256
  );
  const safeSlug =
    VALID_MASTER_SLUG_RE.test(rawSlug) &&
    !rawSlug.endsWith('.') &&
    !rawSlug.includes('..') &&
    !RESERVED_SLUG_LITERAL_RE.test(rawSlug)
      ? rawSlug
      : '';
  return safeSlug
    ? `/${catSlug}/${encodeURIComponent(safeSlug)}`
    : `/${catSlug}`;
}

/**
 * A product's `metadata` or `specifications` reduced to its category hint,
 * trimmed, lower-case and canonical only (null otherwise), the way
 * `getMasterProductCategorySlug` reads hints (DOS/Rate#1366).
 */
export const categorySlugOnly = (
  value: Record<string, unknown> | null | undefined
): { category_slug: string } | null => {
  if (!isPlainRecord(value)) return null;
  const slug = normalizeCanonicalCategoryHint(
    safeOwnProp(value, 'category_slug')
  );
  return slug ? { category_slug: slug } : null;
};

/**
 * The product's own URL when it is asked for under another category's path
 * (`/laptops/<phone>`), else null. Built with `getMasterProductHref`, the way
 * the site links products and lists them in the sitemap, so a redirect lands
 * on the listed URL (DOS/Rate#1366). Null too when no product URL can be
 * built: the page then renders as asked.
 */
export function foreignCategoryProductHref(
  product: Parameters<typeof getMasterProductHref>[0],
  categoryBasePath: string,
  categorySlugById: ReadonlyMap<string, string>
): string | null {
  const href = getMasterProductHref(product, categorySlugById);
  if (!FOREIGN_CATEGORY_HREF_RE.test(href)) return null;
  if (typeof categoryBasePath !== 'string') return href;
  const cleanBase = sanitizeLoneSurrogates(categoryBasePath);
  return href.startsWith(`${cleanBase}/`) ? null : href;
}

const MAX_CATALOG_ROW_SLUG_LEN = 2_048;

/** The link target of a catalogue row: its Item when it has one. */
export function catalogRowSlug(row: {
  slug: string;
  item_slug?: string;
}): string {
  if (!isPlainRecord(row)) return '';
  return (
    truncateUtf16Safe(
      safeString(safeOwnProp(row, 'item_slug')),
      MAX_CATALOG_ROW_SLUG_LEN
    ) ||
    truncateUtf16Safe(
      safeString(safeOwnProp(row, 'slug')),
      MAX_CATALOG_ROW_SLUG_LEN
    )
  );
}
