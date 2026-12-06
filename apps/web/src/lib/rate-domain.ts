/**
 * Audit T12: Client-safe pure domain functions and types for Rate.vn.
 * Client Components can import from `@/lib/rate-domain` for pure scoring,
 * routing, image resolution, and URL parsing helpers.
 */
export {
  BAYESIAN_PRIOR_K,
  BAYESIAN_PRIOR_MEAN,
  KNOWN_LOCAL_DEVICE_IMAGES,
  MAX_VALID_VND_PRICE,
  computeBayesianRatingSummary,
  computeCombinedDualScore,
  computeJReviewsWeight,
  computeReviewStarCounts,
  addReviewStarCounts,
  computeWilsonLowerBound,
  detectStarDistributionAnomaly,
  evaluateReviewTrustAssessment,
  extractPersistedBreakdown,
  extractProductKeywordFromUrl,
  filterAndSortMerchants,
  getCategoryRouteHref,
  getMasterProductCategorySlug,
  getMasterProductHref,
  isCanonicalCategorySlug,
  isCategoryVisibleInDirectory,
  isCoreTechCategorySlug,
  isWaveE1CategorySlug,
  isWaveE2ServiceCategorySlug,
  isWaveE3CategorySlug,
  isWaveE4PlaceCategorySlug,
  isWaveE5PlaceCategorySlug,
  isWaveE5ServiceCategorySlug,
  isWaveE6ProductCategorySlug,
  isWaveE6ServiceCategorySlug,
  isServiceCategorySlug,
  isPlaceCategorySlug,
  isBankBranchPlaceCategorySlug,
  isRealEstatePlaceCategorySlug,
  isOrganizationCategorySlug,
  isNonRetailCategoryOrEntity,
  isRealEstateCategorySlug,
  resolveListingPriceCurrency,
  CORE_TECH_CATEGORY_SLUGS,
  WAVE_E1_CATEGORY_SLUGS,
  WAVE_E2_SERVICE_CATEGORY_SLUGS,
  WAVE_E3_CATEGORY_SLUGS,
  WAVE_E4_PLACE_CATEGORY_SLUGS,
  WAVE_E5_PLACE_CATEGORY_SLUGS,
  WAVE_E5_SERVICE_CATEGORY_SLUGS,
  WAVE_E6_PRODUCT_CATEGORY_SLUGS,
  WAVE_E6_SERVICE_CATEGORY_SLUGS,
  REAL_ESTATE_PLACE_CATEGORY_SLUGS,
  REAL_ESTATE_ORGANIZATION_CATEGORY_SLUGS,
  CHAIN_ORGANIZATION_CATEGORY_SLUGS,
  BANK_ORGANIZATION_CATEGORY_SLUGS,
  BANK_BRANCH_PLACE_CATEGORY_SLUGS,
  HOSPITAL_CLINIC_PLACE_CATEGORY_SLUGS,
  SCHOOL_PLACE_CATEGORY_SLUGS,
  HOSTING_PROVIDER_ORGANIZATION_CATEGORY_SLUGS,
  TELECOM_PROVIDER_ORGANIZATION_CATEGORY_SLUGS,
  ORGANIZATION_CATEGORY_SLUGS,
  REAL_ESTATE_CATEGORY_SLUGS,
  ALL_CANONICAL_CATEGORY_SLUGS,
  REVIEW_IMAGES_MAX,
  REVIEW_REPORT_REASONS,
  parseEcommerceUrlOrQuery,
  resolveProductImageUrl,
  sanitizePostgrestFilterToken,
  isAllowedReviewImageHost,
  REVIEW_IMAGE_HOST_ALLOWLIST,
  sanitizeReviewImages,
  stripEcommerceNoiseTokens,
  normalizeCompareFiveStarRating,
  resolveCompareEffectiveUserRating,
  resolveMarketplaceAverageRating5,
  resolveStoredRatingScore,
} from './rate-domain-core';
import { displayedScore5, roundScore } from './rating-display';
import {
  parseFiniteNumericSpec,
  resolveCompareEffectiveUserRating,
} from './rate-domain-core';
export type {
  BayesianConfidenceTier,
  BayesianRatingSummary,
  CanonicalCategorySlug,
  CategoryDirectoryFacets,
  CombinedDualScoreResult,
  DiscountVerdictType,
  MasterProduct,
  MasterProductFilterParams,
  MasterProductPriceHistorySummary,
  MerchantListFilterParams,
  MerchantOffer,
  MerchantProfileDetail,
  MerchantRiskBreakdown,
  MerchantSummary,
  OfferAvailability,
  OfferDiscountAnalysis,
  ParsedEcommerceUrl,
  PlaceBranchSibling,
  PlaceDetail,
  PlaceListingSummary,
  PriceHistoryPoint,
  RateCategoryItem,
  RatePlatformStats,
  ReviewAnalysisSummary,
  ReviewAuthenticityAxis,
  ReviewDepthAxis,
  ReviewFlagCategory,
  ReviewIndependenceAxis,
  ReviewItem,
  ReviewReportReason,
  ReviewStarCounts,
  ReviewStarTier,
  ReviewTrustAssessment,
  ReviewWeightBreakdown,
  StarDistributionAnomalySummary,
  UrlInspectionResult,
} from './rate-api';

export {
  VALID_LEADERBOARD_CATEGORIES,
  VALID_LEADERBOARD_CRITERIA,
  buildPopular1v1BattlesForCategory,
  comparePositiveMinPrices,
  computeJReviewsCriteriaScores,
  computeProductStandingInCategory,
  normalizeLeaderboardCategory,
  normalizeLeaderboardCriterion,
  normalizeLeaderboardPriceSegment,
  rankMasterProductsForLeaderboard,
  scoreMasterProductForLeaderboard,
  type FilteredReviewCountsByMaster,
  type Flagship1v1BattlePair,
  type LeaderboardCriteriaBreakdown,
  type LeaderboardCriterionKey,
  type LeaderboardPriceSegment,
  type ProductCategoryStandingBadge,
  type ProductLeaderboardBadgeInfo,
  type ScoredLeaderboardItem,
} from './leaderboard-engine';

import type {
  KeySpecs,
  MasterProduct as SharedMasterProduct,
  ProductSpecifications,
} from '@repo/shared-data';

function toBoundedKeySpecText(value: unknown, maxLen = 256): string {
  if (typeof value === 'number') {
    return Number.isFinite(value) ? String(value) : '';
  }
  if (typeof value !== 'string') return '';
  return value
    .replace(/\p{Cc}+/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, maxLen);
}

/**
 * The one rating as every page shows it, for the API's `rating_score_5`:
 * one decimal, rounded once, or null when the product has none (D3).
 */
export function productRatingScore5(
  p: Parameters<typeof resolveCompareEffectiveUserRating>[0]
): number | null {
  const rating = resolveCompareEffectiveUserRating(p);
  return displayedScore5(rating) || null;
}

function scaleCompareExpertRating5(
  p: Pick<SharedMasterProduct, 'expert_rating'>
): number | null {
  if (!p || typeof p !== 'object' || Array.isArray(p)) return null;
  const num = parseFiniteNumericSpec(p.expert_rating);
  if (!Number.isFinite(num) || num <= 0 || num > 100) return null;
  const scaled5 = num > 10 ? num / 20 : num > 5 ? num / 2 : num;
  return scaled5 > 0 && scaled5 <= 5 ? scaled5 : null;
}

export function resolveCompareExpertRating5(
  p: Pick<SharedMasterProduct, 'expert_rating'>
): number | null {
  const scaled5 = scaleCompareExpertRating5(p);
  return scaled5 != null ? roundScore(scaled5, 2) : null;
}

export function resolveCompareExpertRating5Shown(
  p: Pick<SharedMasterProduct, 'expert_rating'>
): number | null {
  const scaled5 = scaleCompareExpertRating5(p);
  return scaled5 != null ? roundScore(scaled5, 1) : null;
}

export function resolveCompareExpertRating10(
  p: Pick<SharedMasterProduct, 'expert_rating'>
): number | null {
  if (!p || typeof p !== 'object' || Array.isArray(p)) return null;
  const num = parseFiniteNumericSpec(p.expert_rating);
  if (!Number.isFinite(num) || num <= 0 || num > 100) return null;
  const scaled10 = num > 10 ? num / 10 : num > 5 ? num : num * 2;
  return scaled10 > 0 && scaled10 <= 10 ? roundScore(scaled10, 1) : null;
}

const MAX_COMPARE_DISPLAY_INCH = 100;
const MAX_COMPARE_RAM_GB = 2048;
const MAX_COMPARE_STORAGE_GB = 65536;
const MAX_COMPARE_BATTERY_MAH = 100_000;

function toPositiveFiniteSpec(
  value: unknown,
  minExclusive: number,
  maxInclusive: number
): number | null {
  const n = parseFiniteNumericSpec(value);
  return Number.isFinite(n) && n > minExclusive && n <= maxInclusive ? n : null;
}

export function resolveCompareDisplaySizeInch(
  p: Pick<
    SharedMasterProduct,
    'screen_size_inch' | 'specifications' | 'key_specs'
  >
): number | null {
  if (!p || typeof p !== 'object' || Array.isArray(p)) return null;
  const specs = (
    p.specifications &&
    typeof p.specifications === 'object' &&
    !Array.isArray(p.specifications)
      ? p.specifications
      : {}
  ) as ProductSpecifications;
  const fromSpecs = toPositiveFiniteSpec(
    specs.display?.size_inch,
    0.5,
    MAX_COMPARE_DISPLAY_INCH
  );
  if (fromSpecs !== null) {
    return fromSpecs;
  }
  const fromTop = toPositiveFiniteSpec(
    p.screen_size_inch,
    0.5,
    MAX_COMPARE_DISPLAY_INCH
  );
  if (fromTop !== null) {
    return fromTop;
  }
  const ks = (
    p.key_specs &&
    typeof p.key_specs === 'object' &&
    !Array.isArray(p.key_specs)
      ? p.key_specs
      : {}
  ) as KeySpecs;
  // Up to two decimals ("6.78 inch"), never starting mid-number: with one
  // decimal only, "6.78" matched as 78 (DOS/Rate#546 release-gate review).
  const m = toBoundedKeySpecText(ks.screen).match(
    /(?<![\d.,])(\d{1,2}(?:[.,]\d{1,2})?)\s*(?:inch|in\b|")/i
  );
  if (m?.[1]) {
    const parsed = toPositiveFiniteSpec(m[1], 0.5, MAX_COMPARE_DISPLAY_INCH);
    if (parsed !== null) {
      return parsed;
    }
  }
  return null;
}

export function resolveCompareRamGb(
  p: Pick<SharedMasterProduct, 'ram_gb' | 'specifications' | 'key_specs'>
): number | null {
  if (!p || typeof p !== 'object' || Array.isArray(p)) return null;
  const fromTop = toPositiveFiniteSpec(p.ram_gb, 0, MAX_COMPARE_RAM_GB);
  if (fromTop !== null) {
    return fromTop;
  }
  const specs = (
    p.specifications &&
    typeof p.specifications === 'object' &&
    !Array.isArray(p.specifications)
      ? p.specifications
      : {}
  ) as ProductSpecifications;
  const fromSpecs = toPositiveFiniteSpec(
    specs.hardware?.ram_gb,
    0,
    MAX_COMPARE_RAM_GB
  );
  if (fromSpecs !== null) {
    return fromSpecs;
  }
  const ks = (
    p.key_specs &&
    typeof p.key_specs === 'object' &&
    !Array.isArray(p.key_specs)
      ? p.key_specs
      : {}
  ) as KeySpecs;
  const m = toBoundedKeySpecText(ks.ram).match(/(?<![\d.,])(\d{1,4})\s*GB/i);
  if (m?.[1]) {
    const parsed = toPositiveFiniteSpec(m[1], 0, MAX_COMPARE_RAM_GB);
    if (parsed !== null) {
      return parsed;
    }
  }
  return null;
}

export function resolveCompareStorageGb(
  p: Pick<SharedMasterProduct, 'storage_gb' | 'specifications' | 'key_specs'>
): number | null {
  if (!p || typeof p !== 'object' || Array.isArray(p)) return null;
  const fromTop = toPositiveFiniteSpec(p.storage_gb, 0, MAX_COMPARE_STORAGE_GB);
  if (fromTop !== null) {
    return fromTop;
  }
  const specs = (
    p.specifications &&
    typeof p.specifications === 'object' &&
    !Array.isArray(p.specifications)
      ? p.specifications
      : {}
  ) as ProductSpecifications;
  const fromSpecs = toPositiveFiniteSpec(
    specs.hardware?.storage_gb,
    0,
    MAX_COMPARE_STORAGE_GB
  );
  if (fromSpecs !== null) {
    return fromSpecs;
  }
  const ks = (
    p.key_specs &&
    typeof p.key_specs === 'object' &&
    !Array.isArray(p.key_specs)
      ? p.key_specs
      : {}
  ) as KeySpecs;
  const m = toBoundedKeySpecText(ks.storage).match(
    /(?<![\d.,])(\d+(?:[.,]\d+)?)\s*(TB|GB)/i
  );
  if (m?.[1] && m?.[2]) {
    const val = Number(m[1].replace(',', '.'));
    if (Number.isFinite(val) && val > 0) {
      const gb = m[2].toUpperCase() === 'TB' ? Math.round(val * 1024) : val;
      if (gb > 0 && gb <= MAX_COMPARE_STORAGE_GB) {
        return gb;
      }
    }
  }
  return null;
}

export function resolveCompareMemoryScore(
  p: Pick<
    SharedMasterProduct,
    'ram_gb' | 'storage_gb' | 'specifications' | 'key_specs'
  >
): number {
  const ram = resolveCompareRamGb(p) ?? 0;
  const rom = resolveCompareStorageGb(p) ?? 0;
  return ram * 1000 + rom;
}

export function resolveCompareBatteryMah(
  p: Pick<SharedMasterProduct, 'battery_mah' | 'specifications' | 'key_specs'>
): number | null {
  if (!p || typeof p !== 'object' || Array.isArray(p)) return null;
  const specs = (
    p.specifications &&
    typeof p.specifications === 'object' &&
    !Array.isArray(p.specifications)
      ? p.specifications
      : {}
  ) as ProductSpecifications;
  const fromSpecs = toPositiveFiniteSpec(
    specs.battery?.capacity_mah,
    0,
    MAX_COMPARE_BATTERY_MAH
  );
  if (fromSpecs !== null) {
    return fromSpecs;
  }
  const fromTop = toPositiveFiniteSpec(
    p.battery_mah,
    0,
    MAX_COMPARE_BATTERY_MAH
  );
  if (fromTop !== null) {
    return fromTop;
  }
  const ks = (
    p.key_specs &&
    typeof p.key_specs === 'object' &&
    !Array.isArray(p.key_specs)
      ? p.key_specs
      : {}
  ) as KeySpecs;
  const m = toBoundedKeySpecText(ks.battery).match(
    /(?<![\d.,])(\d{1,2}[.,]\d{3}|\d{2,6})\s*mAh/i
  );
  if (m?.[1]) {
    const cleaned = m[1].replace(/[.,]/g, '');
    const parsed = toPositiveFiniteSpec(cleaned, 0, MAX_COMPARE_BATTERY_MAH);
    if (parsed !== null) {
      return parsed;
    }
  }
  return null;
}
