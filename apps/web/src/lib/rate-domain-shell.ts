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
import {
  REAL_ESTATE_PLACE_CATEGORY_SLUGS,
  isPlaceCategorySlug,
} from './place-category-slugs';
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
import {
  REAL_ESTATE_ORGANIZATION_CATEGORY_SLUGS,
  isOrganizationCategorySlug,
} from './category-entity-slugs';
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
  isOrganizationCategorySlug,
  isServiceCategorySlug,
  isWaveE2ServiceCategorySlug,
  isWaveE5ServiceCategorySlug,
  isWaveE6ServiceCategorySlug,
} from './category-entity-slugs';
import type { CanonicalCategorySlug } from './canonical-category-slugs';
export {
  ALL_CANONICAL_CATEGORY_SLUGS,
  isCanonicalCategorySlug,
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
  CORE_TECH_CATEGORY_SLUGS,
  WAVE_E1_CATEGORY_SLUGS,
  WAVE_E3_CATEGORY_SLUGS,
  WAVE_E6_PRODUCT_CATEGORY_SLUGS,
  getMasterProductCategorySlug,
  normalizeCanonicalCategoryHint,
} from './master-category-slug';
export {
  CORE_TECH_CATEGORY_SLUGS,
  WAVE_E1_CATEGORY_SLUGS,
  WAVE_E3_CATEGORY_SLUGS,
  WAVE_E6_PRODUCT_CATEGORY_SLUGS,
  getMasterProductCategorySlug,
} from './master-category-slug';
import { parseFiniteNumericSpec } from './merchant-risk-score';
export {
  hasReviewRiskEvidence,
  knownDosafeRiskScore,
  parseFiniteNumericSpec,
  reviewRiskScoreOrNull,
} from './merchant-risk-score';
import { roundScore } from './rating-display';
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
import {
  isPlainRecord,
  normalizeZero,
  sanitizeLoneSurrogates,
} from './client-guards';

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

export function normalizeCompareFiveStarRating(
  raw: number | string | null | undefined
): number {
  const num = parseFiniteNumericSpec(raw);
  if (!Number.isFinite(num) || num <= 0 || num > 100) {
    return 0;
  }
  const scaled = num > 10 ? num / 20 : num > 5 ? num / 2 : num;
  if (scaled <= 0 || scaled > 5) return 0;
  return normalizeZero(Number(scaled.toFixed(2)));
}

/**
 * The stored Bayesian rating (`rating_score`, DOS/Rate#1545), out of 5 and
 * unrounded: it is stored at 3 decimals so a page rounds once, to 1. Zero
 * when there is none.
 */
export function resolveStoredRatingScore(
  p: Partial<Pick<MasterProduct, 'rating_score'>> | null | undefined
): number {
  if (!isPlainRecord(p)) return 0;
  const num = parseFiniteNumericSpec(safeOwnProp(p, 'rating_score'));
  return Number.isFinite(num) && num > 0 && num <= 5 ? normalizeZero(num) : 0;
}

/**
 * The one rating every page shows (design #1531 D3): the stored Bayesian
 * `rating_score`. A product without one falls back to the weighted user
 * rating, then the marketplace average, as before the column existed.
 */
export function resolveCompareEffectiveUserRating(
  p: Pick<MasterProduct, 'user_rating_weighted' | 'average_rating'> &
    Partial<
      Pick<
        MasterProduct,
        'rating_score' | 'total_reviews' | 'authentic_review_count'
      >
    >
): number {
  if (!isPlainRecord(p)) return 0;
  const stored = resolveStoredRatingScore(p);
  if (stored > 0) return stored;
  const weighted = normalizeCompareFiveStarRating(
    safeOwnProp(p, 'user_rating_weighted') as number | string | null | undefined
  );
  if (weighted > 0) return weighted;
  return resolveMarketplaceAverageRating5(p);
}

/**
 * The marketplace star average, out of 5, only when reviews stand behind it.
 * A listing can carry a star with a rating count of 0; the roll-up then
 * stores `average_rating` 5.00 with `total_reviews` 0 and a page would show a
 * star with no review under it (DOS/Rate#2872). A row that does not carry a
 * positive `total_reviews` has no proven review, so it has no star: every
 * surface passes the count along with the average.
 */
export function resolveMarketplaceAverageRating5(
  p: Pick<MasterProduct, 'average_rating'> & {
    readonly total_reviews?: number | string | null;
    readonly authentic_review_count?: number | string | null;
  }
): number {
  if (!isPlainRecord(p)) return 0;
  const count = parseFiniteNumericSpec(safeOwnProp(p, 'total_reviews'));
  if (!Number.isFinite(count) || count <= 0) return 0;
  // A row whose every review was filtered out (authentic count stored as 0)
  // keeps only the marketplace's own unfiltered average, which is not a Rate
  // rating: no star (DOS/Rate#3518). A row without the count is unchanged.
  const authentic = parseFiniteNumericSpec(
    safeOwnProp(p, 'authentic_review_count')
  );
  if (Number.isFinite(authentic) && authentic <= 0) return 0;
  return normalizeCompareFiveStarRating(
    safeOwnProp(p, 'average_rating') as number | string | null | undefined
  );
}

/**
 * Resolves the effective public review count for a product, item, or business
 * listing (DOS/Rate#4727).
 *
 * - When `authentic_review_count` is a finite number (including explicit `0`,
 *   meaning 100% of reviews were filtered out as fake/spam), returns its
 *   non-negative integer count and NEVER falls back to raw `total_reviews`.
 * - Only falls back to `total_reviews` when `authentic_review_count` is
 *   missing (`null`, `undefined`, or non-numeric) for legacy/uncomputed rows.
 */
export function resolveEffectiveReviewCount(
  record:
    | {
        readonly authentic_review_count?: unknown;
        readonly total_reviews?: unknown;
      }
    | null
    | undefined
): number {
  if (!isPlainRecord(record)) return 0;
  const parsedAuthentic = parseFiniteNumericSpec(
    safeOwnProp(record, 'authentic_review_count')
  );
  if (Number.isFinite(parsedAuthentic)) {
    const truncated = Math.trunc(parsedAuthentic);
    return Number.isSafeInteger(truncated) && truncated > 0
      ? normalizeZero(truncated)
      : 0;
  }
  const parsedTotal = parseFiniteNumericSpec(
    safeOwnProp(record, 'total_reviews')
  );
  if (Number.isFinite(parsedTotal)) {
    const truncated = Math.trunc(parsedTotal);
    return Number.isSafeInteger(truncated) && truncated > 0
      ? normalizeZero(truncated)
      : 0;
  }
  return 0;
}

export function resolveCompareExpertRating10(
  p: Pick<MasterProduct, 'expert_rating'>
): number | null {
  if (!isPlainRecord(p)) return null;
  const num = parseFiniteNumericSpec(safeOwnProp(p, 'expert_rating'));
  if (!Number.isFinite(num) || num <= 0 || num > 100) return null;
  const scaled10 = num > 10 ? num / 10 : num > 5 ? num : num * 2;
  return Number.isFinite(scaled10) && scaled10 > 0 && scaled10 <= 10
    ? normalizeZero(roundScore(scaled10, 1))
    : null;
}

export function resolveCompareExpertRating5Shown(
  p: Pick<MasterProduct, 'expert_rating'>
): number | null {
  if (!isPlainRecord(p)) return null;
  const num = parseFiniteNumericSpec(safeOwnProp(p, 'expert_rating'));
  if (!Number.isFinite(num) || num <= 0 || num > 100) return null;
  const scaled5 = num > 10 ? num / 20 : num > 5 ? num / 2 : num;
  return Number.isFinite(scaled5) && scaled5 > 0 && scaled5 <= 5
    ? normalizeZero(roundScore(scaled5, 1))
    : null;
}

export const REVIEW_IMAGES_MAX = 6;

export { sizedStoreImageUrl, storeImageSrcSet } from './store-image-url';

export const REAL_ESTATE_CATEGORY_SLUGS: readonly CanonicalCategorySlug[] = [
  ...REAL_ESTATE_PLACE_CATEGORY_SLUGS,
  ...REAL_ESTATE_ORGANIZATION_CATEGORY_SLUGS,
] as const;

const CORE_TECH_CATEGORY_SLUG_SET = new Set<string>(CORE_TECH_CATEGORY_SLUGS);
const WAVE_E1_CATEGORY_SLUG_SET = new Set<string>(WAVE_E1_CATEGORY_SLUGS);
const WAVE_E3_CATEGORY_SLUG_SET = new Set<string>(WAVE_E3_CATEGORY_SLUGS);
const WAVE_E6_PRODUCT_CATEGORY_SLUG_SET = new Set<string>(
  WAVE_E6_PRODUCT_CATEGORY_SLUGS
);
const REAL_ESTATE_CATEGORY_SLUG_SET = new Set<string>(
  REAL_ESTATE_CATEGORY_SLUGS
);

export function isCoreTechCategorySlug(value: unknown): boolean {
  return typeof value === 'string' && CORE_TECH_CATEGORY_SLUG_SET.has(value);
}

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

export function isRealEstateCategorySlug(value: unknown): boolean {
  return typeof value === 'string' && REAL_ESTATE_CATEGORY_SLUG_SET.has(value);
}

/**
 * Keep the 5 core tech categories, any populated Wave E1/E2 category, or the
 * explicitly opened category visible while hiding unseeded Wave E1/E2 tabs/cards.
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
