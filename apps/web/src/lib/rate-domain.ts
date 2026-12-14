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
  resolveCompareExpertRating10,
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

import type { MasterProduct as SharedMasterProduct } from '@repo/shared-data';

const DANGEROUS_PROP_KEYS: ReadonlySet<string> = new Set([
  '__proto__',
  'constructor',
  'prototype',
]);

function normalizeZero(value: number): number {
  return Object.is(value, -0) ? 0 : value;
}

function safeIsArray(value: unknown): value is readonly unknown[] {
  try {
    return Array.isArray(value);
  } catch {
    return false;
  }
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== 'object' || safeIsArray(value)) {
    return false;
  }
  try {
    const proto = Object.getPrototypeOf(value);
    if (proto === Object.prototype || proto === null) return true;
    return (
      Object.getPrototypeOf(proto) === Object.prototype &&
      !Object.hasOwn(proto, 'constructor')
    );
  } catch {
    return false;
  }
}

function safeGetOwn(obj: Record<string, unknown>, key: string): unknown {
  if (DANGEROUS_PROP_KEYS.has(key)) return undefined;
  try {
    return Object.hasOwn(obj, key) ? obj[key] : undefined;
  } catch {
    return undefined;
  }
}

/**
 * The one rating as every page shows it, for the API's `rating_score_5`:
 * one decimal, rounded once, or null when the product has none (D3).
 */
export function productRatingScore5(
  p: Parameters<typeof resolveCompareEffectiveUserRating>[0]
): number | null {
  if (!isPlainRecord(p)) return null;
  const rating = resolveCompareEffectiveUserRating(p);
  const shown = displayedScore5(rating);
  return Number.isFinite(shown) && shown > 0 ? normalizeZero(shown) : null;
}

function scaleCompareExpertRating5(
  p: Pick<SharedMasterProduct, 'expert_rating'>
): number | null {
  if (!isPlainRecord(p)) return null;
  const num = parseFiniteNumericSpec(safeGetOwn(p, 'expert_rating'));
  if (!Number.isFinite(num) || num <= 0 || num > 100) return null;
  const scaled5 = num > 10 ? num / 20 : num > 5 ? num / 2 : num;
  return Number.isFinite(scaled5) && scaled5 > 0 && scaled5 <= 5
    ? normalizeZero(scaled5)
    : null;
}

export function resolveCompareExpertRating5(
  p: Pick<SharedMasterProduct, 'expert_rating'>
): number | null {
  const scaled5 = scaleCompareExpertRating5(p);
  return scaled5 != null ? normalizeZero(roundScore(scaled5, 2)) : null;
}

export function resolveCompareExpertRating5Shown(
  p: Pick<SharedMasterProduct, 'expert_rating'>
): number | null {
  const scaled5 = scaleCompareExpertRating5(p);
  return scaled5 != null ? normalizeZero(roundScore(scaled5, 1)) : null;
}

export {
  resolveCompareBatteryMah,
  resolveCompareDisplaySizeInch,
  resolveCompareMemoryScore,
  resolveCompareRamGb,
  resolveCompareStorageGb,
} from './compare-spec-extractors';
