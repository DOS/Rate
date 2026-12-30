/**
 * Client-safe pure domain code shared by rate-api.ts (server) and client
 * components: scoring, routing, image resolution and URL parsing. It must
 * not import rate-api or any Supabase client, so client bundles stay free of
 * them (DOS/Rate#756).
 */
import {
  ALL_CANONICAL_CATEGORY_SLUGS,
  hasReviewRiskEvidence,
} from './rate-domain-shell';
import {
  appendItem,
  isPlainRecord,
  normalizeZero,
  safeIsArray,
  sanitizeLoneSurrogates,
} from './client-guards';

export {
  REVIEW_IMAGE_HOST_ALLOWLIST,
  REVIEW_REPORT_REASONS,
  addReviewStarCounts,
  computeCombinedDualScore,
  computeJReviewsWeight,
  computeReviewStarCounts,
  computeWilsonLowerBound,
  detectStarDistributionAnomaly,
  evaluateReviewTrustAssessment,
  isAllowedReviewImageHost,
  resolveReviewExpertRating5,
  sanitizeReviewImages,
  stripTrailingReviewPunctuation,
  toSafeNonNegativeVoteCount,
  type CombinedDualScoreBlendMode,
  type CombinedDualScoreResult,
  type ReviewAuthenticityAxis,
  type ReviewDepthAxis,
  type ReviewFlagCategory,
  type ReviewIndependenceAxis,
  type ReviewItem,
  type ReviewReportReason,
  type ReviewStarCounts,
  type ReviewStarTier,
  type ReviewTrustAssessment,
  type ReviewWeightBreakdown,
  type ReviewWeightExplanationKind,
  type StarDistributionAnomalySummary,
} from './review-scoring';

export {
  ALL_CANONICAL_CATEGORY_SLUGS,
  BANK_BRANCH_PLACE_CATEGORY_SLUGS,
  BANK_ORGANIZATION_CATEGORY_SLUGS,
  CHAIN_ORGANIZATION_CATEGORY_SLUGS,
  CORE_TECH_CATEGORY_SLUGS,
  HOSPITAL_CLINIC_PLACE_CATEGORY_SLUGS,
  HOSTING_PROVIDER_ORGANIZATION_CATEGORY_SLUGS,
  KNOWN_LOCAL_DEVICE_IMAGES,
  MAX_VALID_VND_PRICE,
  ORGANIZATION_CATEGORY_SLUGS,
  REAL_ESTATE_CATEGORY_SLUGS,
  REAL_ESTATE_ORGANIZATION_CATEGORY_SLUGS,
  REAL_ESTATE_PLACE_CATEGORY_SLUGS,
  REVIEW_IMAGES_MAX,
  SCHOOL_PLACE_CATEGORY_SLUGS,
  TELECOM_PROVIDER_ORGANIZATION_CATEGORY_SLUGS,
  WAVE_E1_CATEGORY_SLUGS,
  WAVE_E2_SERVICE_CATEGORY_SLUGS,
  WAVE_E3_CATEGORY_SLUGS,
  WAVE_E4_PLACE_CATEGORY_SLUGS,
  WAVE_E5_PLACE_CATEGORY_SLUGS,
  WAVE_E5_SERVICE_CATEGORY_SLUGS,
  WAVE_E6_PRODUCT_CATEGORY_SLUGS,
  WAVE_E6_SERVICE_CATEGORY_SLUGS,
  categorySlugOnly,
  firstImageUrl,
  foreignCategoryProductHref,
  getCategoryRouteHref,
  getMasterProductCategorySlug,
  getMasterProductHref,
  hasReviewRiskEvidence,
  isBankBranchPlaceCategorySlug,
  isCanonicalCategorySlug,
  isCategoryVisibleInDirectory,
  isCoreTechCategorySlug,
  isHospitalClinicPlaceCategorySlug,
  isImageUrl,
  isNonRetailCategoryOrEntity,
  isOrganizationCategorySlug,
  isPlaceCategorySlug,
  isRealEstateCategorySlug,
  isRealEstatePlaceCategorySlug,
  isSchoolPlaceCategorySlug,
  isServiceCategorySlug,
  isWaveE1CategorySlug,
  isWaveE2ServiceCategorySlug,
  isWaveE3CategorySlug,
  isWaveE4PlaceCategorySlug,
  isWaveE5PlaceCategorySlug,
  isWaveE5ServiceCategorySlug,
  isWaveE6ProductCategorySlug,
  isWaveE6ServiceCategorySlug,
  knownDosafeRiskScore,
  knownPricingRiskScore,
  PRICING_RISK_REASON_CODES,
  extractMerchantPricingRisk,
  formatMerchantPricingRiskReason,
  formatMerchantPricingRiskReasons,
  formatMerchantPricingRiskSummaryText,
  hasPricingRiskHeuristicMarker,
  resolveMerchantPricingRisk,
  sanitizeMerchantPricingRisk,
  normalizeCompareFiveStarRating,
  parseFiniteNumericSpec,
  productImageUrl,
  resolveCompareEffectiveUserRating,
  resolveCompareExpertRating10,
  resolveEffectiveReviewCount,
  resolveListingPriceCurrency,
  resolveMarketplaceAverageRating5,
  resolveProductImageUrl,
  resolveStoredRatingScore,
  reviewRiskScoreOrNull,
  CF_IMAGE_HOST,
  CF_IMAGE_TRANSFORM_WIDTHS,
  isCfImageTransformEnabled,
  sizedStoreImageUrl,
  storeImageSrcSet,
  usableImageUrls,
  type CanonicalCategorySlug,
  type CfImageTransformOptions,
  type CfImageTransformWidth,
  type MerchantPricingRisk,
  type PricingRiskReasonCode,
  type StoreImageSrcSetOptions,
} from './rate-domain-shell';
import type { MerchantPricingRisk } from './merchant-pricing-risk';

const UNSAFE_KEYS: ReadonlySet<string> = new Set([
  '__proto__',
  'constructor',
  'prototype',
]);
const ARRAY_INDEX_RE = /^(?:0|[1-9]\d*)$/;
const CONTROL_CHARS_RE = /\p{Cc}+/gu;
const MAX_SAFE_REVIEW_COUNT = Math.floor(Number.MAX_SAFE_INTEGER / 4);

function safeOwnProp(obj: unknown, key: string): unknown {
  if (!isPlainRecord(obj) || UNSAFE_KEYS.has(key)) return undefined;
  try {
    return Object.hasOwn(obj, key) ? obj[key] : undefined;
  } catch {
    return undefined;
  }
}

function isArrayIndexKey(key: string, length: number): boolean {
  if (!ARRAY_INDEX_RE.test(key)) return false;
  const index = Number(key);
  return Number.isSafeInteger(index) && index >= 0 && index < length;
}

function forEachDenseArrayItem(
  value: unknown,
  visitor: (item: unknown) => boolean | void
): void {
  if (!safeIsArray(value)) return;
  let length: number;
  try {
    length = value.length;
  } catch {
    return;
  }
  if (!Number.isSafeInteger(length) || length <= 0) return;
  let keys: string[];
  try {
    keys = Object.keys(value);
  } catch {
    return;
  }
  for (let i = 0; i < keys.length; i += 1) {
    const key = keys[i]!;
    if (!isArrayIndexKey(key, length)) continue;
    let item: unknown;
    try {
      if (!Object.hasOwn(value, key)) continue;
      item = value[Number(key)];
    } catch {
      continue;
    }
    if (visitor(item) === false) break;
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

export type BayesianConfidenceTier =
  'high' | 'medium' | 'low' | 'insufficient_data';

export interface BayesianRatingSummary {
  bayesianRating: number;
  rawWeightedMean: number;
  effectiveWeightSum: number;
  confidenceRatio: number;
  confidenceTier: BayesianConfidenceTier;
  tierLabelVi: string;
}

export const BAYESIAN_PRIOR_K = 3;

export const BAYESIAN_PRIOR_MEAN = 4.2;

/**
 * Review Trust Model P1 (Docs/Platform/review-trust-model.html):
 * S_bayesian = (k * mu + sum(w_i * r_i)) / (k + sum(w_i)), c = sum(w_i) / (sum(w_i) + k)
 * Prior k = 3, mu = 4.2.
 */
export function computeBayesianRatingSummary(
  reviews: ReadonlyArray<{
    rating_star: number;
    helpfulness_weight: number;
    include_in_rating: boolean;
  }>,
  fallbackWeightedRating = 0
): BayesianRatingSummary {
  let effectiveWeightSum = 0;
  let weightedStarSum = 0;

  forEachDenseArrayItem(reviews, (r) => {
    if (!isPlainRecord(r) || !safeOwnProp(r, 'include_in_rating')) {
      return;
    }
    const rawWeightVal = safeOwnProp(r, 'helpfulness_weight');
    const rawW = typeof rawWeightVal === 'number' ? rawWeightVal : Number.NaN;
    const rawStarVal = safeOwnProp(r, 'rating_star');
    const star = typeof rawStarVal === 'number' ? rawStarVal : Number.NaN;
    if (
      Number.isFinite(rawW) &&
      rawW > 0 &&
      Number.isFinite(star) &&
      star >= 1 &&
      star <= 5
    ) {
      const w = Math.min(3.0, rawW);
      effectiveWeightSum += w;
      weightedStarSum += w * star;
    }
  });

  effectiveWeightSum = normalizeZero(
    Math.round(effectiveWeightSum * 100) / 100
  );

  if (effectiveWeightSum <= 0) {
    const safeFallback =
      typeof fallbackWeightedRating === 'number' &&
      Number.isFinite(fallbackWeightedRating) &&
      fallbackWeightedRating > 0 &&
      fallbackWeightedRating <= 5
        ? normalizeZero(Math.round(fallbackWeightedRating * 100) / 100)
        : 0;
    return {
      bayesianRating: safeFallback,
      rawWeightedMean: safeFallback,
      effectiveWeightSum: 0,
      confidenceRatio: 0,
      confidenceTier: 'insufficient_data',
      tierLabelVi: 'Chưa đủ mẫu kiểm chứng',
    };
  }

  const rawWeightedMean = normalizeZero(
    Math.round((weightedStarSum / effectiveWeightSum) * 100) / 100
  );
  const bayesianRating = normalizeZero(
    Math.round(
      ((BAYESIAN_PRIOR_K * BAYESIAN_PRIOR_MEAN + weightedStarSum) /
        (BAYESIAN_PRIOR_K + effectiveWeightSum)) *
        100
    ) / 100
  );
  const confidenceRatio = normalizeZero(
    Math.round(
      (effectiveWeightSum / (effectiveWeightSum + BAYESIAN_PRIOR_K)) * 100
    ) / 100
  );

  let confidenceTier: BayesianConfidenceTier = 'insufficient_data';
  let tierLabelVi = 'Ít mẫu kiểm chứng, điểm đã được điều chỉnh';
  if (effectiveWeightSum >= 12) {
    confidenceTier = 'high';
    tierLabelVi = 'Độ tin cậy cao';
  } else if (effectiveWeightSum >= 4) {
    confidenceTier = 'medium';
    tierLabelVi = 'Độ tin cậy trung bình';
  } else if (effectiveWeightSum >= 1.5) {
    confidenceTier = 'low';
    tierLabelVi = 'Độ tin cậy thấp';
  }

  return {
    bayesianRating,
    rawWeightedMean,
    effectiveWeightSum,
    confidenceRatio,
    confidenceTier,
    tierLabelVi,
  };
}

export interface MerchantRiskBreakdown {
  total_reviews: number;
  authentic_count: number;
  coin_spam_count: number;
  seeding_fake_count: number;
  sabotage_or_bombing_count: number;
  suspicious_ratio_pct: number;
}

export interface MerchantSummary {
  id: string;
  platform: string;
  platform_shop_id: string;
  name: string;
  slug: string | null;
  url: string | null;
  logo_url?: string | null;
  is_official: boolean;
  rating_star: number | null;
  follower_count: number;
  location: string | null;
  dosafe_risk_score: number | null;
  /**
   * False when no verified DOSafe threat_intel provenance exists (#1099, #4817).
   * Internal: public payloads turn it into a null `dosafe_risk_score`
   * (`withPublicReviewRisk`, DOS/Rate#1465).
   */
  dosafe_risk_known?: boolean;
  /**
   * Rate's own pricing-anomaly risk score (0-100) from fake-sale / bait-price
   * heuristics, kept strictly separate from DOSafe scam risk (DOS/Rate#4817).
   */
  pricing_risk_score?: number | null;
  pricing_risk?: MerchantPricingRisk | null;
  /**
   * True when persisted bait-price/SEO-bait signals or >= 3 community bait
   * reports flag this merchant (used to gate verified_safe in directories and
   * offer lists, DOS/Rate#4817).
   */
  bait_price_warning?: boolean;
  review_risk_score: number;
  /**
   * Combined risk and trust from the signals that are known: the DOSafe score
   * and the analysed reviews. Null when neither is known: a store with no data
   * is not "high trust 100/100" (DOS/Rate#1484).
   */
  risk_score: number | null;
  trust_score: number | null;
  product_count: number;
  min_price: number | null;
  max_price: number | null;
  review_risk_breakdown: MerchantRiskBreakdown;
  updated_at: string | null;
}

export interface RawMerchantSafeRow {
  id: string;
  platform: string;
  platform_shop_id: string;
  name: string;
  slug?: string | null;
  url?: string | null;
  logo_url?: string | null;
  is_official?: boolean | null;
  rating_star?: number | string | null;
  follower_count?: number | string | null;
  location?: string | null;
  risk_score?: number | string | null;
  dosafe_risk_score?: number | string | null;
  threat_source?: string | null;
  review_risk_score?: number | string | null;
  review_risk_breakdown?: MerchantRiskBreakdown | null;
  metadata?: Record<string, unknown> | null;
  created_at?: string | null;
  updated_at?: string | null;
}

/** Trims leading and trailing `/` characters in linear time without regex backtracking. */
function trimOuterSlashes(value: string): string {
  let start = 0;
  let end = value.length;
  while (start < end && value.charCodeAt(start) === 47) start++;
  while (end > start && value.charCodeAt(end - 1) === 47) end--;
  return start === 0 && end === value.length ? value : value.slice(start, end);
}

/** Trims trailing `-` and `_` characters in linear time without regex backtracking. */
function trimTrailingSlugSeparators(value: string): string {
  let end = value.length;
  while (end > 0) {
    const code = value.charCodeAt(end - 1);
    if (code !== 45 && code !== 95) break;
    end--;
  }
  return end === value.length ? value : value.slice(0, end);
}

export interface MerchantListFilterParams {
  q?: string;
  platform?: string;
  officialOnly?: boolean;
  minTrust?: number;
  sort?: 'trust_desc' | 'products_desc' | 'seeding_asc' | 'followers_desc';
  limit?: number;
  /** Database-side filters, so a lookup reads only the merchants it needs. */
  ids?: readonly string[];
  platformShopIds?: readonly string[];
  /** Case-insensitive substring of the merchant name. */
  nameContains?: string;
}

function clampSafeReviewCount(value: number): number {
  if (!Number.isFinite(value) || value <= 0) return 0;
  return normalizeZero(Math.min(MAX_SAFE_REVIEW_COUNT, Math.round(value)));
}

function clampRatioCount(totalReviews: number, ratio: number): number {
  if (!Number.isFinite(ratio) || ratio <= 0 || totalReviews <= 0) return 0;
  const clampedRatio = Math.min(1, ratio);
  return clampSafeReviewCount(totalReviews * clampedRatio);
}

function parseMerchantRiskBreakdownCandidate(
  raw: unknown
): MerchantRiskBreakdown | null {
  if (!isPlainRecord(raw)) {
    return null;
  }
  const rawTotal = safeOwnProp(raw, 'total_reviews');
  if (
    typeof rawTotal !== 'number' ||
    !Number.isFinite(rawTotal) ||
    rawTotal < 0
  ) {
    return null;
  }
  const totalReviews = clampSafeReviewCount(rawTotal);
  const rawSeedingCount = safeOwnProp(raw, 'seeding_fake_count');
  const rawSeedingRatio = safeOwnProp(raw, 'seeding_ratio');
  const seedingFakeCount =
    typeof rawSeedingCount === 'number' && Number.isFinite(rawSeedingCount)
      ? clampSafeReviewCount(rawSeedingCount)
      : typeof rawSeedingRatio === 'number' && Number.isFinite(rawSeedingRatio)
        ? clampRatioCount(totalReviews, rawSeedingRatio)
        : 0;
  const rawCoinCount = safeOwnProp(raw, 'coin_spam_count');
  const rawCoinRatio = safeOwnProp(raw, 'coin_spam_ratio');
  const coinSpamCount =
    typeof rawCoinCount === 'number' && Number.isFinite(rawCoinCount)
      ? clampSafeReviewCount(rawCoinCount)
      : typeof rawCoinRatio === 'number' && Number.isFinite(rawCoinRatio)
        ? clampRatioCount(totalReviews, rawCoinRatio)
        : 0;
  const rawSabotageCount = safeOwnProp(raw, 'sabotage_or_bombing_count');
  const rawSabotageRatio = safeOwnProp(raw, 'sabotage_ratio');
  const sabotageOrBombingCount =
    typeof rawSabotageCount === 'number' && Number.isFinite(rawSabotageCount)
      ? clampSafeReviewCount(rawSabotageCount)
      : typeof rawSabotageRatio === 'number' &&
          Number.isFinite(rawSabotageRatio)
        ? clampRatioCount(totalReviews, rawSabotageRatio)
        : 0;
  const rawAuthenticCount = safeOwnProp(raw, 'authentic_count');
  const authenticCount =
    typeof rawAuthenticCount === 'number' && Number.isFinite(rawAuthenticCount)
      ? clampSafeReviewCount(rawAuthenticCount)
      : clampSafeReviewCount(
          totalReviews -
            seedingFakeCount -
            coinSpamCount -
            sabotageOrBombingCount
        );
  const flaggedTotal =
    coinSpamCount + seedingFakeCount + sabotageOrBombingCount;
  const rawSuspiciousRatioPct = safeOwnProp(raw, 'suspicious_ratio_pct');
  const suspiciousRatioPct =
    typeof rawSuspiciousRatioPct === 'number' &&
    Number.isFinite(rawSuspiciousRatioPct)
      ? normalizeZero(
          Math.max(
            0,
            Math.min(100, Math.round(rawSuspiciousRatioPct * 10) / 10)
          )
        )
      : totalReviews > 0
        ? normalizeZero(
            Math.max(
              0,
              Math.min(
                100,
                Math.round((flaggedTotal / totalReviews) * 1000) / 10
              )
            )
          )
        : 0;

  return {
    total_reviews: totalReviews,
    authentic_count: authenticCount,
    coin_spam_count: coinSpamCount,
    seeding_fake_count: seedingFakeCount,
    sabotage_or_bombing_count: sabotageOrBombingCount,
    suspicious_ratio_pct: suspiciousRatioPct,
  };
}

export function extractPersistedBreakdown(
  m: Pick<RawMerchantSafeRow, 'review_risk_breakdown' | 'metadata'>
): MerchantRiskBreakdown | null {
  if (!isPlainRecord(m)) {
    return null;
  }
  const fromTopLevel = parseMerchantRiskBreakdownCandidate(
    safeOwnProp(m, 'review_risk_breakdown')
  );
  if (fromTopLevel) {
    return fromTopLevel;
  }
  const meta = safeOwnProp(m, 'metadata');
  if (isPlainRecord(meta)) {
    const fromMetaBreakdown = parseMerchantRiskBreakdownCandidate(
      safeOwnProp(meta, 'review_risk_breakdown')
    );
    if (fromMetaBreakdown) {
      return fromMetaBreakdown;
    }
  }
  return null;
}

function safeFiniteNumberOr(value: unknown, fallback = 0): number {
  return typeof value === 'number' && Number.isFinite(value)
    ? normalizeZero(value)
    : fallback;
}

/**
 * Pure post-query filter, sort, and limit helper for tracked merchants (#347).
 * Ensures `?q=`, `?min_trust=`, and `?sort=` evaluate across the full candidate set
 * before slicing to `limit`, rather than truncating in SQL before filtering/sorting.
 */
export function filterAndSortMerchants(
  merchants: MerchantSummary[],
  params?: MerchantListFilterParams
): MerchantSummary[] {
  let results: MerchantSummary[] = [];
  forEachDenseArrayItem(merchants, (m) => {
    if (isPlainRecord(m)) {
      appendItem(results, m as unknown as MerchantSummary);
    }
  });
  const safeParams = isPlainRecord(params) ? params : null;

  const rawQ = safeOwnProp(safeParams, 'q');
  const cleanQ = truncateUtf16Safe(
    safeString(rawQ).replace(CONTROL_CHARS_RE, ' ').replace(/\s+/g, ' ').trim(),
    200
  ).toLowerCase();

  if (cleanQ) {
    const filtered: MerchantSummary[] = [];
    for (let i = 0; i < results.length; i += 1) {
      const m = results[i]!;
      const name = safeString(safeOwnProp(m, 'name'))
        .replace(CONTROL_CHARS_RE, ' ')
        .replace(/\s+/g, ' ')
        .toLowerCase();
      const shopId = safeString(safeOwnProp(m, 'platform_shop_id'))
        .replace(CONTROL_CHARS_RE, '')
        .toLowerCase();
      const platform = safeString(safeOwnProp(m, 'platform'))
        .replace(CONTROL_CHARS_RE, '')
        .toLowerCase();
      const slug = safeString(safeOwnProp(m, 'slug'))
        .replace(CONTROL_CHARS_RE, '')
        .toLowerCase();
      if (
        name.includes(cleanQ) ||
        shopId.includes(cleanQ) ||
        platform.includes(cleanQ) ||
        (Boolean(slug) && slug.includes(cleanQ))
      ) {
        appendItem(filtered, m);
      }
    }
    results = filtered;
  }

  const rawMinTrust = safeOwnProp(safeParams, 'minTrust');
  if (typeof rawMinTrust === 'number' && Number.isFinite(rawMinTrust)) {
    const safeMinTrust = Math.max(0, Math.min(100, rawMinTrust));
    // Any threshold, 0 included, needs a real score (DOS/Rate#1484).
    const filtered: MerchantSummary[] = [];
    for (let i = 0; i < results.length; i += 1) {
      const m = results[i]!;
      const trustScore = safeOwnProp(m, 'trust_score');
      if (
        typeof trustScore === 'number' &&
        Number.isFinite(trustScore) &&
        trustScore >= safeMinTrust
      ) {
        appendItem(filtered, m);
      }
    }
    results = filtered;
  }

  const sort = safeOwnProp(safeParams, 'sort');
  if (
    sort === 'trust_desc' ||
    sort === 'products_desc' ||
    sort === 'seeding_asc' ||
    sort === 'followers_desc'
  ) {
    // A store with no trust score sorts after every scored one (DOS/Rate#1484).
    const trustOf = (m: MerchantSummary): number =>
      safeFiniteNumberOr(safeOwnProp(m, 'trust_score'), -1);
    results.sort((a, b) => {
      switch (sort) {
        case 'trust_desc':
          return (
            trustOf(b) - trustOf(a) ||
            safeFiniteNumberOr(safeOwnProp(b, 'product_count')) -
              safeFiniteNumberOr(safeOwnProp(a, 'product_count'))
          );
        case 'products_desc':
          return (
            safeFiniteNumberOr(safeOwnProp(b, 'product_count')) -
              safeFiniteNumberOr(safeOwnProp(a, 'product_count')) ||
            trustOf(b) - trustOf(a)
          );
        case 'seeding_asc':
          // Measured scores first: no reviews is not the lowest risk
          // (DOS/Rate#1249).
          return (
            Number(
              !hasReviewRiskEvidence(
                safeOwnProp(a, 'review_risk_breakdown') as
                  { total_reviews?: unknown } | null | undefined
              )
            ) -
              Number(
                !hasReviewRiskEvidence(
                  safeOwnProp(b, 'review_risk_breakdown') as
                    { total_reviews?: unknown } | null | undefined
                )
              ) ||
            safeFiniteNumberOr(safeOwnProp(a, 'review_risk_score'), 100) -
              safeFiniteNumberOr(safeOwnProp(b, 'review_risk_score'), 100) ||
            trustOf(b) - trustOf(a)
          );
        case 'followers_desc':
          return (
            safeFiniteNumberOr(safeOwnProp(b, 'follower_count')) -
              safeFiniteNumberOr(safeOwnProp(a, 'follower_count')) ||
            trustOf(b) - trustOf(a)
          );
        default:
          return 0;
      }
    });
  }

  const rawLimit = safeOwnProp(safeParams, 'limit');
  if (
    typeof rawLimit === 'number' &&
    Number.isFinite(rawLimit) &&
    rawLimit >= 1
  ) {
    results = results.slice(0, Math.min(Math.floor(rawLimit), 5000));
  }

  return results;
}

const POSTGREST_FILTER_DISALLOWED_RE = /[^a-zA-Z0-9_-]/g;

/**
 * Sanitize user-supplied identifier before interpolating into a PostgREST `.or()` filter
 * so commas, parentheses, dots, or spaces cannot inject arbitrary PostgREST operators.
 */
export function sanitizePostgrestFilterToken(raw: string): string {
  if (typeof raw !== 'string') return '';
  return sanitizeLoneSurrogates(raw)
    .replace(POSTGREST_FILTER_DISALLOWED_RE, '')
    .slice(0, 128);
}

export interface ParsedEcommerceUrl {
  isUrl: boolean;
  platform:
    | 'shopee'
    | 'lazada'
    | 'tiki'
    | 'tiktok'
    | 'cellphones'
    | 'tgdd'
    | 'fptshop'
    | 'hoangha'
    | 'didongviet'
    | 'phongvu'
    | 'dienmayxanh'
    | 'topzone'
    | 'gearvn'
    | 'nguyenkim'
    | 'shopdunk'
    | 'hacom'
    | 'clickbuy'
    | 'viettelstore'
    | 'pico'
    | 'mediamart'
    | 'memoryzone'
    | 'anphatpc'
    | 'rate'
    | null;
  platformShopId: string | null;
  platformItemId: string | null;
  internalSlug: string | null;
}

function isDomainOrSubdomain(host: string, domain: string): boolean {
  if (
    !host ||
    host.startsWith('.') ||
    host.endsWith('.') ||
    host.includes('..')
  ) {
    return false;
  }
  return host === domain || host.endsWith(`.${domain}`);
}

const KNOWN_ECOMMERCE_DOMAIN_TOKEN_REGEX =
  /(?:^|\/\/|\.)(?:shopee\.vn|lazada\.vn|tiki\.vn|tiktok\.com|cellphones\.com\.vn|thegioididong\.com|dienmayxanh\.com|topzone\.vn|fptshop\.com\.vn|hoanghamobile\.com|didongviet\.vn|phongvu\.vn|gearvn\.com|nguyenkim\.com|shopdunk\.com|hacom\.vn|clickbuy\.com\.vn|viettelstore\.vn|pico\.vn|mediamart\.vn|memoryzone\.com\.vn|anphatpc\.com\.vn|rate\.vn)(?:\/|$)/i;

const RETAIL_NON_PRODUCT_FIRST_SEGMENTS = new Set([
  'tin-tuc',
  'tin-khuyen-mai',
  'cong-nghe',
  'sforum',
  'dchannel',
  'hoi-dap',
  'huong-dan',
  'khuyen-mai',
  'hot-deal',
  'tra-gop',
  'thu-cu-doi-moi',
  'bao-hanh',
  'tra-bao-hanh',
  'tra-cuu-bao-hanh',
  'chinh-sach',
  'lien-he',
  'gioi-thieu',
  've-chung-toi',
  'tuyen-dung',
  'so-sanh',
  'so-sanh-san-pham',
  'compare',
  'cua-hang',
  'showroom',
  'sieu-thi',
  'he-thong-cua-hang',
  'he-thong-sieu-thi',
  'he-thong-showroom',
  'he-thong-trung-tam',
  'trung-tam-bao-hanh',
  'catalogsearch',
  'tim-kiem',
  'ket-qua-tim-kiem',
  'tim',
  'search',
  'filter',
  'cart',
  'gio-hang',
  'checkout',
  'thanh-toan',
  'account',
  'tai-khoan',
  'taikhoan',
  'login',
  'dang-nhap',
  'register',
  'dang-ky',
  'logout',
  'dang-xuat',
  'auth',
  'captcha',
  'challenge',
  'blog',
  'blogs',
  'news',
  'event',
  'su-kien',
  'landing',
  'collection',
  'collections',
  'pages',
  'page',
  'policies',
  'tag',
  'tags',
  'brand',
  'thuong-hieu',
  'buildpc',
  'xay-dung-cau-hinh',
  'sua-chua',
  'dich-vu',
  'may-cu',
  'hang-cu',
  'may-cu-gia-re',
  'likenew',
  'like-new',
  'outlet',
  'xa-kho',
  'ajax',
  'api',
  'media',
  'static',
  'assets',
  'cdn-cgi',
  'c',
  'danh-muc',
]);

const RETAIL_AUTH_OR_NON_PRODUCT_SLUG_REGEX =
  /^(?:chinh-sach-|quy-che-|huong-dan-|dieu-khoan-|gioi-thieu(?:-|$)|ve-chung-toi(?:-|$)|tin-khuyen-mai(?:-|$)|tin-tuc-|khuyen-mai-|sua-chua(?:-|$)|dich-vu(?:-|$)|tra-bao-hanh(?:-|$)|tra-cuu-bao-hanh(?:-|$)|he-thong-(?:cua-hang|sieu-thi|showroom|trung-tam)(?:-|$)|ket-qua-tim-kiem$|so-sanh(?:-san-pham)?$|buildpc$|xay-dung-cau-hinh$)/i;

const RETAIL_AUTH_SEGMENT_REGEX =
  /^(?:login|register|account|tai-khoan|taikhoan|dang-nhap|dang-ky|logout|dang-xuat|auth|captcha|challenge)$/i;

const RETAIL_STATIC_ASSET_EXT_REGEX =
  /\.(?:js|mjs|cjs|json|css|xml|txt|pdf|zip|rar|7z|png|jpe?g|webp|avif|svg|gif|ico|woff2?|ttf|eot|map|mp[34]|webm|aspx|ashx|axd|php)$/i;

const ANPHAT_DESK_PHONE_SLUG_REGEX =
  /^(?:dien-thoai-(?:huu-tuyen|ip|ban|de-ban|khong-day|keo-dai|hoi-nghi)|tong-dai-ip)(?:-|$)/i;

// A path ending in a bare brand lists that brand's products, as in
// cellphones.com.vn/mobile/apple.html or fptshop.com.vn/dien-thoai/samsung;
// no product slug is a brand alone (DOS/Rate#1246). Keep these rules in
// sync with extractIdsFromUrl in apps/extension/src/extractors/ecommerce-detector.ts.
const RETAIL_BRAND_LISTING_SLUGS = new Set([
  'apple',
  'samsung',
  'xiaomi',
  'redmi',
  'poco',
  'oppo',
  'vivo',
  'realme',
  'oneplus',
  'honor',
  'huawei',
  'nokia',
  'motorola',
  'sony',
  'google',
  'asus',
  'acer',
  'lenovo',
  'dell',
  'hp',
  'msi',
  'lg',
  'tecno',
  'infinix',
  'itel',
  'nubia',
  'zte',
  'masstel',
  'benco',
  'garmin',
  'amazfit',
  'jbl',
  'marshall',
  'anker',
  'baseus',
  'ugreen',
  'logitech',
  'razer',
  'corsair',
  'hyperx',
  'steelseries',
  'bose',
  'sennheiser',
  'gigabyte',
  'tcl',
  'mac',
]);

// "iphone-16-series" lists a series; a case or screen protector for it
// ("op-lung-iphone-16-series") is a product.
const ACCESSORY_SLUG_PREFIX =
  /^(?:op|bao|cuong-luc|kinh|mieng-dan|dan|sac|cu-sac|cap|day|tui|vo|ban-phim|chuot)-/;
const isSeriesListingSlug = (slug: string) =>
  /-series$/.test(slug) && !ACCESSORY_SLUG_PREFIX.test(slug);

const RETAIL_CATEGORY_ROOT_SLUGS = new Set([
  'dtdd',
  'mtb',
  'dien-thoai',
  'dien-thoai-di-dong',
  'dien-thoai-thong-minh',
  'mobile',
  'smartphones',
  'laptop',
  'laptops',
  'laptop-gaming',
  'laptop-gaming-do-hoa',
  'laptop-van-phong',
  'laptop-tablet-mobile',
  'may-tinh-xach-tay',
  'may-tinh-xach-tay-laptop',
  'may-tinh-bang',
  'may-tinh-bang-tablet',
  'tablet',
  'tablets',
  'dong-ho',
  'dong-ho-thong-minh',
  'smartwatch',
  'smartwatches',
  'tai-nghe',
  'tai-nghe-bluetooth',
  'tai-nghe-nhet-tai',
  'tai-nghe-chup-tai',
  'tai-nghe-gaming',
  'am-thanh',
  'thiet-bi-am-thanh',
  'loa',
  'earbuds',
  'phu-kien',
  'phu-kien-di-dong',
  'linh-kien',
  'linh-kien-may-tinh',
  'man-hinh',
  'man-hinh-may-tinh',
  'pc',
  'pc-gaming',
  'pc-van-phong-do-hoa',
  'may-tinh-de-ban',
  'gaming-gear',
  'tivi',
  'tu-lanh',
  'may-giat',
  'may-lanh',
  'gia-dung',
  'dien-gia-dung',
  'dien-may',
  'sim-so',
  'san-pham',
  'products',
  'product',
  'apple',
  'apple-iphone',
  'apple-ipad',
  'apple-watch',
  'iphone',
  'ipad',
  'macbook',
  'watch',
  'airpods',
]);

const MEDIAMART_ALLOWED_CATEGORY_PREFIXES = new Set([
  'smartphones',
  'dien-thoai',
  'dien-thoai-di-dong',
  'laptop',
  'may-tinh-xach-tay',
  'macbook',
  'may-tinh-bang',
  'tablet',
  'ipad',
  'smartwatch',
  'dong-ho-thong-minh',
  'tai-nghe',
  'san-pham',
  'products',
]);

const HACOM_CATEGORY_BRAND_SLUG_REGEX =
  /^(?:laptop-(?:asus(?:-(?:vivobook|zenbook|tuf|rog|expertbook|proart))?|dell(?:-(?:inspiron|vostro|xps|latitude|alienware|precision))?|acer(?:-(?:aspire|nitro|swift|predator|travelmate))?|lenovo(?:-(?:thinkpad|thinkbook|ideapad|legion|loq|yoga))?|hp(?:-(?:pavilion|victus|omen|envy|probook|elitebook|omnibook))?|msi(?:-(?:modern|katana|cyborg|prestige|stealth|raider|thin|sword))?|apple(?:-(?:macbook|macbook-air|macbook-pro))?|lg(?:-gram)?|gigabyte(?:-(?:aorus|aero|gaming))?)|may-tinh-nguyen-bo-theo-hang|may-tinh-mini-da-dung)$/i;

const CLICKBUY_NON_PRODUCT_SLUG_REGEX =
  /^(?:dien-thoai-(?:iphone|samsung|xiaomi|oppo|vivo|realme|nokia|honor|asus|tcl|google|sony|tecno|infinix|masstel|itel)|(?:iphone|samsung|dien-thoai|ipad|macbook|apple-watch)-cu|thay-pin|ep-kinh|google-pixel|trang)$/i;

const VIETTELSTORE_PRODUCT_CATEGORY_SEGMENTS = new Set([
  'dien-thoai',
  'may-tinh-bang',
  'tablet',
  'laptop',
  'may-tinh-xach-tay',
  'dong-ho-thong-minh',
  'dong-ho',
  'apple-watch',
  'smartwatch',
  'tai-nghe',
  'am-thanh',
  'loa',
  'phu-kien',
  'man-hinh',
  'pc',
  'tivi',
  'san-pham',
  'products',
]);

const VIETTELSTORE_NON_PRODUCT_PREFIXES = new Set([
  'tra-gop',
  'so-sanh',
  'so-sanh-san-pham',
  'tin-tuc',
  'chuyen-muc-tin',
  'landing',
  'khuyen-mai',
  'site',
  'he-thong-sieu-thi',
  'sieu-thi',
  'ho-tro',
  'tuyen-dung',
  'account',
  'login',
  'dang-nhap',
  'register',
  'dang-ky',
  'auth',
  'captcha',
  'challenge',
  'cart',
  'gio-hang',
  'dtdd',
  'mtb',
  'tim-kiem',
  'ket-qua-tim-kiem',
]);

const VIETTELSTORE_CATEGORY_SLUG_REGEX =
  /^(?:dtdd(?:-|$)|mtb(?:-|$)|laptop-(?:apple|asus|acer|dell|hp|lenovo|msi|lg)$|phu-kien-o-to$|bao-da-op-lung$|tam-dan$)/i;

const ANPHAT_EXTRA_NON_PRODUCT_FIRST_SEGMENTS = new Set([
  'template',
  'templates',
  'includes',
  'user',
  'order',
  'don-hang',
  'rss',
  'sitemap',
  'robots.txt',
]);

const ANPHAT_INFO_SUFFIX_REGEX =
  /(?:^|-)(?:he-thong-showroom|tin-khuyen-mai|tin-tuc|khuyen-mai|bao-hanh|chinh-sach|huong-dan|lien-he|tuyen-dung|gioi-thieu|pc-an-phat)$/i;

const ANPHAT_ACTIVE_DEVICE_SLUG_CUE_REGEX =
  /(?:^|[-/_])(?:laptop|may-tinh-xach-tay|macbook|ipad|may-tinh-bang|tablet|galaxy-tab|redmi-pad|xiaomi-pad|matepad|lenovo-tab|apple-watch|galaxy-watch|dong-ho|smartwatch|garmin|amazfit|tai-nghe|airpods|earbuds|galaxy-buds|redmi-buds|headphone|headset)(?:[-/_]|$)/i;

const ANPHAT_SMARTPHONE_SLUG_REGEX =
  /(?:^(?:dien-thoai|iphone|smartphone)(?:-|_|$)|(?:^|[-/_])(?:iphone-\d+|galaxy-(?:s\d+|z-(?:fold|flip)|a\d+|m\d+)|redmi-(?:note|\d+)|poco-[xfmc]\d+|oppo-(?:reno|find)|vivo-[vxyt]\d+|realme-(?:c\d+|gt|\d+)|xiaomi-\d+|google-pixel-\d+)(?:[-/_]|$))/i;

function isExcludedAnPhatPhoneSlug(slugLower: string): boolean {
  if (ANPHAT_DESK_PHONE_SLUG_REGEX.test(slugLower)) return true;
  if (/^(?:dien-thoai|iphone|smartphone)(?:-|_|$)/i.test(slugLower)) {
    return true;
  }
  return (
    ANPHAT_SMARTPHONE_SLUG_REGEX.test(slugLower) &&
    !ANPHAT_ACTIVE_DEVICE_SLUG_CUE_REGEX.test(slugLower)
  );
}

function sha1Hex10(input: string): string {
  const bytes = new TextEncoder().encode(input);
  const bitLen = bytes.length * 8;
  const paddedLen = (((bytes.length + 8) >>> 6) + 1) << 6;
  const buf = new Uint8Array(paddedLen);
  buf.set(bytes);
  buf[bytes.length] = 0x80;
  const view = new DataView(buf.buffer);
  view.setUint32(paddedLen - 8, Math.floor(bitLen / 0x100000000), false);
  view.setUint32(paddedLen - 4, bitLen >>> 0, false);

  let h0 = 0x67452301;
  let h1 = 0xefcdab89;
  let h2 = 0x98badcfe;
  let h3 = 0x10325476;
  let h4 = 0xc3d2e1f0;
  const w = new Uint32Array(80);

  for (let offset = 0; offset < paddedLen; offset += 64) {
    for (let i = 0; i < 16; i++) {
      w[i] = view.getUint32(offset + i * 4, false);
    }
    for (let i = 16; i < 80; i++) {
      const n = w[i - 3]! ^ w[i - 8]! ^ w[i - 14]! ^ w[i - 16]!;
      w[i] = ((n << 1) | (n >>> 31)) >>> 0;
    }

    let a = h0;
    let b = h1;
    let c = h2;
    let d = h3;
    let e = h4;

    for (let i = 0; i < 80; i++) {
      let f: number;
      let k: number;
      if (i < 20) {
        f = (b & c) | (~b & d);
        k = 0x5a827999;
      } else if (i < 40) {
        f = b ^ c ^ d;
        k = 0x6ed9eba1;
      } else if (i < 60) {
        f = (b & c) | (b & d) | (c & d);
        k = 0x8f1bbcdc;
      } else {
        f = b ^ c ^ d;
        k = 0xca62c1d6;
      }
      const temp =
        ((((a << 5) | (a >>> 27)) >>> 0) + (f >>> 0) + e + k + w[i]!) >>> 0;
      e = d;
      d = c;
      c = ((b << 30) | (b >>> 2)) >>> 0;
      b = a;
      a = temp;
    }

    h0 = (h0 + a) >>> 0;
    h1 = (h1 + b) >>> 0;
    h2 = (h2 + c) >>> 0;
    h3 = (h3 + d) >>> 0;
    h4 = (h4 + e) >>> 0;
  }

  return (
    h0.toString(16).padStart(8, '0') + h1.toString(16).padStart(8, '0')
  ).slice(0, 10);
}

const ANPHAT_NON_SLUG_CHAR_RE = /[^a-z0-9-]/g;

/**
 * Encodes an An Phat Computer URL slug/path into canonical `ap-<slug>` format
 * (`<= 128` chars, matching `AnPhatScraper.sanitizeAnPhatItemId` in `DOS/Rate-Services`).
 */
export function sanitizeAnPhatItemId(rawKey: string): string {
  if (typeof rawKey !== 'string') return '';
  const cleaned = trimOuterSlashes(sanitizeLoneSurrogates(rawKey).trim());
  if (!cleaned) return '';
  const normalized = cleaned
    .toLowerCase()
    .replace(ANPHAT_NON_SLUG_CHAR_RE, (ch) => {
      const hex = ch.codePointAt(0)?.toString(16).padStart(2, '0') ?? '00';
      return `_${hex}`;
    });
  if (!normalized) return '';
  const maxSlugLen = 125;
  if (normalized.length <= maxSlugLen) {
    return `ap-${normalized}`;
  }
  const digest = sha1Hex10(normalized);
  const keepLen = Math.max(1, maxSlugLen - digest.length - 1);
  let trimmed = trimTrailingSlugSeparators(normalized.slice(0, keepLen));
  if (!trimmed) trimmed = normalized.slice(0, keepLen);
  return `ap-${trimmed}-${digest}`;
}

function extractValidRetailItemSlug(
  retailPlatform: NonNullable<ParsedEcommerceUrl['platform']>,
  segments: readonly string[]
): string | null {
  if (segments.length === 0) return null;

  for (const seg of segments) {
    const strippedSeg = seg
      .toLowerCase()
      .replace(/\.(?:html|htm|aspx|ashx|axd|php)$/i, '');
    if (
      RETAIL_AUTH_SEGMENT_REGEX.test(strippedSeg) ||
      RETAIL_AUTH_SEGMENT_REGEX.test(seg)
    ) {
      return null;
    }
  }

  const firstRawLower = segments[0]!.toLowerCase();
  const firstSegLower = firstRawLower.replace(/\.html?$/i, '');
  const lastRaw = segments[segments.length - 1]!;
  if (RETAIL_STATIC_ASSET_EXT_REGEX.test(lastRaw)) {
    return null;
  }
  if (
    (retailPlatform === 'nguyenkim' || retailPlatform === 'pico') &&
    /\.(?:c|b)$/i.test(lastRaw)
  ) {
    return null;
  }

  const isCollectionProductPath =
    segments.length === 4 &&
    firstSegLower === 'collections' &&
    segments[2]!.toLowerCase() === 'products';

  if (retailPlatform === 'gearvn') {
    if (
      !(segments.length === 2 && firstSegLower === 'products') &&
      !isCollectionProductPath
    ) {
      return null;
    }
  } else if (retailPlatform === 'memoryzone') {
    if (
      segments.length !== 1 &&
      !(segments.length === 2 && firstSegLower === 'products') &&
      !isCollectionProductPath
    ) {
      return null;
    }
  } else if (retailPlatform === 'mediamart') {
    if (
      segments.length !== 2 ||
      !MEDIAMART_ALLOWED_CATEGORY_PREFIXES.has(firstSegLower)
    ) {
      return null;
    }
  } else if (
    retailPlatform === 'tgdd' ||
    retailPlatform === 'dienmayxanh' ||
    retailPlatform === 'topzone'
  ) {
    if (segments.length < 2) return null;
  } else if (retailPlatform === 'cellphones') {
    // CellphoneS product pages sit at the root (DOS/Rate#1246).
    if (segments.length > 1) return null;
  } else if (
    retailPlatform === 'nguyenkim' ||
    retailPlatform === 'shopdunk' ||
    retailPlatform === 'hacom' ||
    retailPlatform === 'clickbuy' ||
    retailPlatform === 'pico'
  ) {
    if (
      segments.length !== 1 &&
      !(
        segments.length === 2 &&
        (firstSegLower === 'products' || firstSegLower === 'san-pham')
      )
    ) {
      return null;
    }
  } else if (retailPlatform === 'viettelstore') {
    if (segments.length > 2) return null;
    if (segments.length === 2) {
      if (VIETTELSTORE_NON_PRODUCT_PREFIXES.has(firstSegLower)) return null;
      const leafLower = lastRaw.toLowerCase().replace(/\.html?$/i, '');
      const hasPid = /(?:^|-)pid[1-9]\d{1,14}$/i.test(leafLower);
      if (
        !VIETTELSTORE_PRODUCT_CATEGORY_SEGMENTS.has(firstSegLower) &&
        !hasPid
      ) {
        return null;
      }
    }
  } else if (retailPlatform === 'anphatpc') {
    const hasHtmlExt = /\.html?$/i.test(lastRaw);
    const isDirectRoutePrefix =
      segments.length === 2 &&
      (firstSegLower === 'products' || firstSegLower === 'san-pham');
    if (!hasHtmlExt && !isDirectRoutePrefix) return null;
    if (
      firstRawLower.startsWith('ajax') ||
      firstRawLower.endsWith('.php') ||
      ANPHAT_EXTRA_NON_PRODUCT_FIRST_SEGMENTS.has(firstRawLower) ||
      ANPHAT_EXTRA_NON_PRODUCT_FIRST_SEGMENTS.has(firstSegLower) ||
      RETAIL_NON_PRODUCT_FIRST_SEGMENTS.has(firstSegLower)
    ) {
      return null;
    }
    if (segments.some((s) => /_dm\d+$/i.test(s.replace(/\.html?$/i, '')))) {
      return null;
    }
    if (segments.length > 1 && !isDirectRoutePrefix) {
      const lastClean = lastRaw.replace(/\.html?$/i, '');
      if (!lastClean) return null;
      const keyParts: string[] = [];
      for (let i = 0; i < segments.length - 1; i += 1) {
        appendItem(keyParts, segments[i]!);
      }
      appendItem(keyParts, lastClean);
      const rawKey = keyParts.join('/');
      const rawKeyLower = rawKey.toLowerCase();
      if (
        rawKey.length < 3 ||
        rawKey.length > 512 ||
        rawKeyLower.includes('..') ||
        isExcludedAnPhatPhoneSlug(rawKeyLower) ||
        RETAIL_AUTH_OR_NON_PRODUCT_SLUG_REGEX.test(rawKeyLower) ||
        ANPHAT_INFO_SUFFIX_REGEX.test(lastClean.toLowerCase())
      ) {
        return null;
      }
      return sanitizeAnPhatItemId(rawKey) || null;
    }
  }

  if (
    !isCollectionProductPath &&
    RETAIL_NON_PRODUCT_FIRST_SEGMENTS.has(firstSegLower)
  ) {
    return null;
  }

  const lastSeg = lastRaw.replace(/\.html?$/i, '') || null;
  const lastSegLower = (lastSeg || '').toLowerCase();
  const vtsHasPid =
    retailPlatform === 'viettelstore' &&
    /(?:^|-)pid[1-9]\d{1,14}$/i.test(lastSegLower);
  if (
    !lastSeg ||
    lastSeg.length < 2 ||
    lastSeg.length > 256 ||
    !/^[a-z0-9][a-z0-9._-]*[a-z0-9]$/i.test(lastSegLower) ||
    lastSegLower.includes('..') ||
    /^(?:0+|null|undefined|nan|infinity|-infinity|true|false|default|index|home|trang-chu|404|page-not-found|error)$/i.test(
      lastSegLower
    ) ||
    RETAIL_NON_PRODUCT_FIRST_SEGMENTS.has(lastSegLower) ||
    RETAIL_CATEGORY_ROOT_SLUGS.has(lastSegLower) ||
    RETAIL_BRAND_LISTING_SLUGS.has(lastSegLower) ||
    RETAIL_AUTH_OR_NON_PRODUCT_SLUG_REGEX.test(lastSegLower) ||
    isSeriesListingSlug(lastSegLower) ||
    (retailPlatform === 'hacom' &&
      HACOM_CATEGORY_BRAND_SLUG_REGEX.test(lastSegLower)) ||
    (retailPlatform === 'clickbuy' &&
      CLICKBUY_NON_PRODUCT_SLUG_REGEX.test(lastSegLower)) ||
    (retailPlatform === 'viettelstore' &&
      !vtsHasPid &&
      (VIETTELSTORE_NON_PRODUCT_PREFIXES.has(lastSegLower) ||
        VIETTELSTORE_CATEGORY_SLUG_REGEX.test(lastSegLower))) ||
    (retailPlatform === 'anphatpc' &&
      (isExcludedAnPhatPhoneSlug(lastSegLower) ||
        ANPHAT_INFO_SUFFIX_REGEX.test(lastSegLower)))
  ) {
    return null;
  }

  if (retailPlatform === 'anphatpc' && lastSeg.length > 120) {
    return sanitizeAnPhatItemId(lastSeg) || null;
  }

  return lastSeg.length <= 120 ? lastSeg : null;
}

const HTTP_PROTOCOL_RE = /^https?:\/\//i;
const POSITIVE_NUMERIC_ID_RE = /^[1-9]\d*$/;
const RATE_INTERNAL_SLUG_RE = new RegExp(
  `\\/(?:${ALL_CANONICAL_CATEGORY_SLUGS.join('|')})\\/([a-z0-9-]+)`,
  'i'
);
const VALID_RATE_INTERNAL_SLUG_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const RESERVED_RATE_INTERNAL_SLUG_RE =
  /^(?:0+|null|undefined|nan|infinity|true|false)$/i;

function toPositiveNumericId(
  val: string | undefined,
  minLen = 1,
  maxLen = 24
): string | null {
  if (!val || val.length < minLen || val.length > maxLen) return null;
  return POSITIVE_NUMERIC_ID_RE.test(val) ? val : null;
}

export function parseEcommerceUrlOrQuery(raw: string): ParsedEcommerceUrl {
  const trimmed = truncateUtf16Safe(
    safeString(raw).replace(CONTROL_CHARS_RE, '').trim(),
    2048
  );
  const hasHttpProtocol = HTTP_PROTOCOL_RE.test(trimmed);
  const hasKnownDomainToken = KNOWN_ECOMMERCE_DOMAIN_TOKEN_REGEX.test(trimmed);
  const isUrl = hasHttpProtocol || hasKnownDomainToken;

  let parsedHost: string | null = null;
  let parsedPathname = trimmed;
  if (hasHttpProtocol || hasKnownDomainToken) {
    try {
      const parsed = new URL(
        hasHttpProtocol ? trimmed : `https://${trimmed.replace(/^\/+/, '')}`
      );
      const candidateHost = parsed.hostname.toLowerCase();
      const isLoopback =
        candidateHost === 'localhost' || candidateHost === '127.0.0.1';
      if (
        (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') ||
        Boolean(parsed.username || parsed.password) ||
        !candidateHost ||
        candidateHost.startsWith('.') ||
        candidateHost.endsWith('.') ||
        candidateHost.includes('..') ||
        (!isLoopback &&
          parsed.port !== '' &&
          parsed.port !== '80' &&
          parsed.port !== '443')
      ) {
        return {
          isUrl: false,
          platform: null,
          platformShopId: null,
          platformItemId: null,
          internalSlug: null,
        };
      }
      parsedHost = candidateHost;
      parsedPathname = parsed.pathname;
    } catch {
      parsedHost = null;
    }
  }

  // If a full HTTP/HTTPS URL was supplied, verify host against known domains first
  if (parsedHost) {
    if (isDomainOrSubdomain(parsedHost, 'shopee.vn')) {
      const itemMatch =
        parsedPathname.match(/(?:a-)?i\.(\d+)\.(\d+)/i) ||
        parsedPathname.match(/\/(?:product|opaanlp)\/(\d+)\/(\d+)/i);
      if (itemMatch) {
        const shopId = toPositiveNumericId(itemMatch[1]);
        const itemId = toPositiveNumericId(itemMatch[2]);
        return {
          isUrl: true,
          platform: 'shopee',
          platformShopId: shopId && itemId ? shopId : null,
          platformItemId: shopId && itemId ? itemId : null,
          internalSlug: null,
        };
      }
      const shopMatch = parsedPathname.match(/\/shop\/(\d+)/i);
      if (shopMatch) {
        return {
          isUrl: true,
          platform: 'shopee',
          platformShopId: toPositiveNumericId(shopMatch[1]),
          platformItemId: null,
          internalSlug: null,
        };
      }
      return {
        isUrl: true,
        platform: 'shopee',
        platformShopId: null,
        platformItemId: null,
        internalSlug: null,
      };
    }

    if (isDomainOrSubdomain(parsedHost, 'lazada.vn')) {
      const lazadaMatch = parsedPathname.match(/-i(\d+)(?:-s(\d+))?\.html/i);
      const itemId = toPositiveNumericId(lazadaMatch?.[1]);
      const skuId = toPositiveNumericId(lazadaMatch?.[2]);
      return {
        isUrl: true,
        platform: 'lazada',
        platformShopId: itemId ? skuId : null,
        platformItemId: itemId,
        internalSlug: null,
      };
    }

    if (isDomainOrSubdomain(parsedHost, 'tiki.vn')) {
      const tikiMatch = parsedPathname.match(/-p(\d+)\.html/i);
      return {
        isUrl: true,
        platform: 'tiki',
        platformShopId: null,
        platformItemId: toPositiveNumericId(tikiMatch?.[1]),
        internalSlug: null,
      };
    }

    if (isDomainOrSubdomain(parsedHost, 'tiktok.com')) {
      if (/\/video\/\d+/i.test(parsedPathname)) {
        return {
          isUrl: true,
          platform: 'tiktok',
          platformShopId: null,
          platformItemId: null,
          internalSlug: null,
        };
      }
      const prodMatch =
        parsedPathname.match(/\/product\/(\d+)/i) ||
        parsedPathname.match(/\/view\/product\/(\d+)/i) ||
        // TikTok Shop's newer product pages (DOS/Rate#1245).
        parsedPathname.match(/\/shop\/(?:[a-z]{2}\/)?pdp\/[^/]+\/(\d+)/i);
      const shopMatch = parsedPathname.match(/\/@([a-zA-Z0-9_.-]{1,64})/);
      const rawShopHandle = shopMatch?.[1] || null;
      const safeShopHandle =
        rawShopHandle &&
        /[a-zA-Z0-9]/.test(rawShopHandle) &&
        !rawShopHandle.startsWith('.') &&
        !rawShopHandle.endsWith('.') &&
        !rawShopHandle.includes('..')
          ? rawShopHandle
          : null;
      return {
        isUrl: true,
        platform: 'tiktok',
        platformShopId: safeShopHandle,
        platformItemId: toPositiveNumericId(prodMatch?.[1], 6, 24),
        internalSlug: null,
      };
    }

    const retailPlatform: ParsedEcommerceUrl['platform'] = isDomainOrSubdomain(
      parsedHost,
      'cellphones.com.vn'
    )
      ? 'cellphones'
      : isDomainOrSubdomain(parsedHost, 'thegioididong.com')
        ? 'tgdd'
        : isDomainOrSubdomain(parsedHost, 'dienmayxanh.com')
          ? 'dienmayxanh'
          : isDomainOrSubdomain(parsedHost, 'topzone.vn')
            ? 'topzone'
            : isDomainOrSubdomain(parsedHost, 'fptshop.com.vn')
              ? 'fptshop'
              : isDomainOrSubdomain(parsedHost, 'hoanghamobile.com')
                ? 'hoangha'
                : isDomainOrSubdomain(parsedHost, 'didongviet.vn')
                  ? 'didongviet'
                  : isDomainOrSubdomain(parsedHost, 'phongvu.vn')
                    ? 'phongvu'
                    : isDomainOrSubdomain(parsedHost, 'gearvn.com')
                      ? 'gearvn'
                      : isDomainOrSubdomain(parsedHost, 'nguyenkim.com')
                        ? 'nguyenkim'
                        : isDomainOrSubdomain(parsedHost, 'shopdunk.com')
                          ? 'shopdunk'
                          : isDomainOrSubdomain(parsedHost, 'hacom.vn')
                            ? 'hacom'
                            : isDomainOrSubdomain(parsedHost, 'clickbuy.com.vn')
                              ? 'clickbuy'
                              : isDomainOrSubdomain(
                                    parsedHost,
                                    'viettelstore.vn'
                                  )
                                ? 'viettelstore'
                                : isDomainOrSubdomain(parsedHost, 'pico.vn')
                                  ? 'pico'
                                  : isDomainOrSubdomain(
                                        parsedHost,
                                        'mediamart.vn'
                                      )
                                    ? 'mediamart'
                                    : isDomainOrSubdomain(
                                          parsedHost,
                                          'memoryzone.com.vn'
                                        )
                                      ? 'memoryzone'
                                      : isDomainOrSubdomain(
                                            parsedHost,
                                            'anphatpc.com.vn'
                                          )
                                        ? 'anphatpc'
                                        : null;

    if (retailPlatform) {
      const segments = parsedPathname
        .split('/')
        .map((s) => s.trim())
        .filter(Boolean);
      const validItemSlug = extractValidRetailItemSlug(
        retailPlatform,
        segments
      );
      return {
        isUrl: true,
        platform: retailPlatform,
        platformShopId: null,
        platformItemId: validItemSlug,
        internalSlug: null,
      };
    }

    if (
      isDomainOrSubdomain(parsedHost, 'rate.vn') ||
      parsedHost === 'localhost' ||
      parsedHost === '127.0.0.1'
    ) {
      const rateSlugMatch = parsedPathname.match(RATE_INTERNAL_SLUG_RE);
      if (rateSlugMatch) {
        const candidateSlug = (rateSlugMatch[1] || '').toLowerCase();
        const validSlug =
          VALID_RATE_INTERNAL_SLUG_RE.test(candidateSlug) &&
          !RESERVED_RATE_INTERNAL_SLUG_RE.test(candidateSlug)
            ? rateSlugMatch[1]!
            : null;
        if (validSlug) {
          return {
            isUrl: true,
            platform: 'rate',
            platformShopId: null,
            platformItemId: null,
            internalSlug: validSlug,
          };
        }
      }
    }

    // Full URL to an unknown/unrelated domain (e.g., https://google.com/search?q=shopee.vn or https://shopee.vn.evil.com/...)
    return {
      isUrl: true,
      platform: null,
      platformShopId: null,
      platformItemId: null,
      internalSlug: null,
    };
  }

  // Fallback for relative paths / raw product tokens without hostname
  const shopeeItemMatch =
    trimmed.match(/(?:a-)?i\.(\d+)\.(\d+)/i) ||
    trimmed.match(/\/(?:product|opaanlp)\/(\d+)\/(\d+)/i);
  if (shopeeItemMatch) {
    const shopId = toPositiveNumericId(shopeeItemMatch[1]);
    const itemId = toPositiveNumericId(shopeeItemMatch[2]);
    if (shopId && itemId) {
      return {
        isUrl: true,
        platform: 'shopee',
        platformShopId: shopId,
        platformItemId: itemId,
        internalSlug: null,
      };
    }
  }

  const lazadaMatch = trimmed.match(/-i(\d+)(?:-s(\d+))?\.html/i);
  if (lazadaMatch) {
    const itemId = toPositiveNumericId(lazadaMatch[1]);
    const skuId = toPositiveNumericId(lazadaMatch[2]);
    if (itemId) {
      return {
        isUrl: true,
        platform: 'lazada',
        platformShopId: skuId,
        platformItemId: itemId,
        internalSlug: null,
      };
    }
  }

  const tikiMatch = trimmed.match(/-p(\d+)\.html/i);
  if (tikiMatch) {
    const itemId = toPositiveNumericId(tikiMatch[1]);
    if (itemId) {
      return {
        isUrl: true,
        platform: 'tiki',
        platformShopId: null,
        platformItemId: itemId,
        internalSlug: null,
      };
    }
  }

  // Rate internal relative URL across all canonical categories
  const rateSlugMatch = trimmed.match(RATE_INTERNAL_SLUG_RE);
  if (rateSlugMatch) {
    const candidateSlug = (rateSlugMatch[1] || '').toLowerCase();
    const validSlug =
      VALID_RATE_INTERNAL_SLUG_RE.test(candidateSlug) &&
      !RESERVED_RATE_INTERNAL_SLUG_RE.test(candidateSlug)
        ? rateSlugMatch[1]!
        : null;
    if (validSlug) {
      return {
        isUrl: true,
        platform: 'rate',
        platformShopId: null,
        platformItemId: null,
        internalSlug: validSlug,
      };
    }
  }

  return {
    isUrl,
    platform: null,
    platformShopId: null,
    platformItemId: null,
    internalSlug: null,
  };
}

const ECOMMERCE_SLUG_NOISE_PHRASES_REGEX =
  /(?<=^|[\s,.|-])(?:điện thoại di động|dien thoai di dong|điện thoại|dien thoai|di động|di dong|smartphone|máy tính bảng|may tinh bang|tablet|máy tính xách tay|may tinh xach tay|laptop|đồng hồ thông minh|dong ho thong minh|smartwatch|tai nghe bluetooth true wireless|tai nghe bluetooth không dây|tai nghe bluetooth khong day|tai nghe chụp tai chống ồn|tai nghe chup tai chong on|tai nghe bluetooth|tai nghe không dây|tai nghe khong day|tai nghe true wireless|tai nghe nhét tai|tai nghe nhet tai|tai nghe(?!\s+(?:có dây|co day))|earbuds|chính hãng vn\/a|chinh hang vn a|chinh hang vna|chính hãng|chinh hang|vn\/a|vn a|vna|fullbox|mới 100%|moi 100%|moi 100|nguyên seal|nguyen seal|trả góp 0%|tra gop 0%|trả góp|tra gop|bảo hành \d+ tháng|bao hanh \d+ thang|bảo hành chính hãng|bao hanh chinh hang|freeship|hoả tốc|hỏa tốc|hoa toc|giá rẻ|gia re|nhập khẩu|nhap khau|quốc tế|quoc te)(?=$|[\s,.|-])/giu;

const ECOMMERCE_NOISE_DELIMITER_CHAR_RE = /^[\s,.|-]$/u;

/**
 * Strips delimited e-commerce noise phrases and any contiguous run of leading
 * delimiters (`[\s,.|-]+`) in linear time so multi-delimiter boundaries behave
 * identically without a polynomial prefix quantifier.
 */
function stripDelimitedNoisePhrases(text: string): string {
  ECOMMERCE_SLUG_NOISE_PHRASES_REGEX.lastIndex = 0;
  try {
    let out = '';
    let cursor = 0;
    let match: RegExpExecArray | null;
    while ((match = ECOMMERCE_SLUG_NOISE_PHRASES_REGEX.exec(text)) !== null) {
      let prefixEnd = match.index;
      while (
        prefixEnd > cursor &&
        ECOMMERCE_NOISE_DELIMITER_CHAR_RE.test(text[prefixEnd - 1]!)
      ) {
        prefixEnd--;
      }
      out += `${text.slice(cursor, prefixEnd)} `;
      cursor = match.index + match[0].length;
    }
    if (cursor === 0) return text;
    return out + text.slice(cursor);
  } finally {
    ECOMMERCE_SLUG_NOISE_PHRASES_REGEX.lastIndex = 0;
  }
}

export function stripEcommerceNoiseTokens(rawText: string): string {
  if (typeof rawText !== 'string') return '';
  const withoutBrackets = sanitizeLoneSurrogates(rawText)
    .replace(CONTROL_CHARS_RE, ' ')
    .replace(/\[[^[\]]*\]/g, ' ')
    .replace(/\([^()]*\)/g, ' ');
  return stripDelimitedNoisePhrases(withoutBrackets)
    .replace(/\s+/g, ' ')
    .trim();
}

const ECOMMERCE_LEADING_CATEGORY_PREFIX_RE = new RegExp(
  `^\\/(?:products?|san-pham|dien-thoai|dien-thoai-di-dong|dtdd|may-tinh-bang|may-tinh-xach-tay|laptop|dong-ho-thong-minh|tai-nghe|${ALL_CANONICAL_CATEGORY_SLUGS.join('|')}|apple|iphone|ipad|macbook|watch|airpods)\\/`,
  'i'
);

/**
 * Extract a clean, human-readable product search keyword from an e-commerce product URL
 * across all 22 supported platforms (Shopee, Lazada, Tiki, TikTok Shop, CellphoneS,
 * TGDD, Điện Máy Xanh, TopZone, FPT Shop, Hoàng Hà, Di Động Việt, Phong Vũ,
 * GearVN, Nguyễn Kim, ShopDunk, HACOM, Clickbuy, Viettel Store, Pico, MediaMart,
 * MemoryZone, An Phát Computer).
 */
export function extractProductKeywordFromUrl(rawUrl?: string | null): string {
  if (!rawUrl || typeof rawUrl !== 'string') return '';
  const trimmed = sanitizeLoneSurrogates(rawUrl)
    .replace(CONTROL_CHARS_RE, '')
    .trim();
  if (!trimmed || trimmed.length > 2048) return '';
  const hasHttpProtocol = HTTP_PROTOCOL_RE.test(trimmed);
  const hasKnownDomainToken = KNOWN_ECOMMERCE_DOMAIN_TOKEN_REGEX.test(trimmed);
  if (!hasHttpProtocol && !hasKnownDomainToken) return '';

  try {
    const parsed = new URL(
      hasHttpProtocol ? trimmed : `https://${trimmed.replace(/^\/+/, '')}`
    );
    const parsedHostLower = parsed.hostname.toLowerCase();
    const isLoopback =
      parsedHostLower === 'localhost' || parsedHostLower === '127.0.0.1';
    if (
      (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') ||
      Boolean(parsed.username || parsed.password) ||
      !parsedHostLower ||
      parsedHostLower.startsWith('.') ||
      parsedHostLower.endsWith('.') ||
      parsedHostLower.includes('..') ||
      (!isLoopback &&
        parsed.port !== '' &&
        parsed.port !== '80' &&
        parsed.port !== '443')
    ) {
      return '';
    }
    let decodedPathname = parsed.pathname;
    try {
      decodedPathname = sanitizeLoneSurrogates(
        decodeURIComponent(parsed.pathname)
      );
    } catch {
      decodedPathname = sanitizeLoneSurrogates(parsed.pathname);
    }

    const rawSegments = decodedPathname
      .split('/')
      .map((s) => s.trim())
      .filter(Boolean);
    const firstSegLower = (rawSegments[0] || '')
      .replace(/\.html?$/i, '')
      .toLowerCase();
    const isCollectionProductPath =
      rawSegments.length === 4 &&
      firstSegLower === 'collections' &&
      rawSegments[2]?.toLowerCase() === 'products';
    const rawLeaf = rawSegments[rawSegments.length - 1] || '';
    const vtsLeafLower = rawLeaf.toLowerCase().replace(/\.html?$/i, '');
    const vtsLeafHasPid = /(?:^|-)pid[1-9]\d{1,14}$/i.test(vtsLeafLower);
    if (
      (!isCollectionProductPath &&
        RETAIL_NON_PRODUCT_FIRST_SEGMENTS.has(firstSegLower)) ||
      firstSegLower === 'shop' ||
      firstSegLower === 'opaanlp' ||
      firstSegLower === 'video' ||
      (isDomainOrSubdomain(parsedHostLower, 'mediamart.vn') &&
        (rawSegments.length !== 2 ||
          !MEDIAMART_ALLOWED_CATEGORY_PREFIXES.has(firstSegLower))) ||
      (isDomainOrSubdomain(parsedHostLower, 'viettelstore.vn') &&
        (rawSegments.length > 2 ||
          (rawSegments.length === 2 &&
            (VIETTELSTORE_NON_PRODUCT_PREFIXES.has(firstSegLower) ||
              (!VIETTELSTORE_PRODUCT_CATEGORY_SEGMENTS.has(firstSegLower) &&
                !vtsLeafHasPid))) ||
          (!vtsLeafHasPid &&
            (VIETTELSTORE_NON_PRODUCT_PREFIXES.has(vtsLeafLower) ||
              VIETTELSTORE_CATEGORY_SLUG_REGEX.test(vtsLeafLower))))) ||
      (isDomainOrSubdomain(parsedHostLower, 'anphatpc.com.vn') &&
        (ANPHAT_EXTRA_NON_PRODUCT_FIRST_SEGMENTS.has(firstSegLower) ||
          rawSegments.some((s) => /_dm\d+(?:\.html?)?$/i.test(s))))
    ) {
      return '';
    }
    if (
      RETAIL_STATIC_ASSET_EXT_REGEX.test(rawLeaf) ||
      /\.(?:c|b)$/i.test(rawLeaf) ||
      /_dm\d+(?:\.html?)?$/i.test(rawLeaf)
    ) {
      return '';
    }

    // Multi-segment An Phat Computer URLs embed `/` inside Apple part numbers
    // (e.g. `/apple-ipad-11-inch-ipad-wi-fi-128gb-blue-md4a4za/a.html`);
    // flatten the full path before extracting keywords so the trailing `/a`
    // is never treated as a 1-character product slug.
    const effectivePath =
      isDomainOrSubdomain(parsedHostLower, 'anphatpc.com.vn') &&
      rawSegments.length > 1 &&
      firstSegLower !== 'products' &&
      firstSegLower !== 'san-pham' &&
      /\.html?$/i.test(rawLeaf)
        ? `/${rawSegments.join('-').replace(/\.html?$/i, '')}`
        : decodedPathname;

    const cleanedPath = effectivePath
      .replace(/(?:\/a-i|-i|\/i)\.\d+\.\d+\/?$/i, '')
      .replace(/\/(?:product|opaanlp)\/\d+\/\d+\/?$/i, '')
      .replace(/\/(?:view\/)?product\/\d+\/?$/i, '')
      .replace(/(?:\/|-)i\d+(?:-s\d+)?\.html?$/i, '')
      .replace(/(?:\/|-)p\d+\.html?$/i, '')
      .replace(/--s\d+(?:\.html?)?$/i, '')
      .replace(/(?:_id|-pid)\d+(?:\.html?)?$/i, '')
      .replace(/\.html?$/i, '')
      .replace(/^\/collections\/[^/]+\/products\//i, '/')
      .replace(ECOMMERCE_LEADING_CATEGORY_PREFIX_RE, '/');
    const segments = cleanedPath.split('/').filter(Boolean);
    const rawLastSeg = segments[segments.length - 1] || '';
    const lastSeg = rawLastSeg.replace(/^\d{3,8}-(?=.*[a-z])/i, '');
    const lastSegLower = lastSeg.toLowerCase();
    if (
      !lastSeg ||
      lastSeg.length < 2 ||
      /^\d+$/.test(lastSeg) ||
      /^(?:a-)?i\.\d+\.\d+$/i.test(lastSeg) ||
      lastSeg.startsWith('@') ||
      RETAIL_CATEGORY_ROOT_SLUGS.has(lastSegLower) ||
      RETAIL_NON_PRODUCT_FIRST_SEGMENTS.has(lastSegLower) ||
      RETAIL_AUTH_OR_NON_PRODUCT_SLUG_REGEX.test(lastSegLower) ||
      HACOM_CATEGORY_BRAND_SLUG_REGEX.test(lastSegLower) ||
      CLICKBUY_NON_PRODUCT_SLUG_REGEX.test(lastSegLower) ||
      ANPHAT_DESK_PHONE_SLUG_REGEX.test(lastSegLower) ||
      (isDomainOrSubdomain(parsedHostLower, 'anphatpc.com.vn') &&
        isExcludedAnPhatPhoneSlug(lastSegLower)) ||
      /^(?:search|tim-kiem|result|product|products|view)$/.test(lastSegLower)
    ) {
      return '';
    }

    const spaceSeparated = lastSeg
      .replace(/[-_]+/g, ' ')
      .replace(/\s+/g, ' ')
      .trim();
    const stripped = stripEcommerceNoiseTokens(spaceSeparated);
    return stripped || spaceSeparated;
  } catch {
    return '';
  }
}

/**
 * The merchant risk split Rate Services writes (RS#708, DOS/Rate#1268): the
 * `review_risk_score` column is the combined risk, and the breakdown (which
 * metadata mirrors) carries `combined_risk_score` and the review-only
 * `review_risk_score`, measured over `total_reviews` (0 when none). A source
 * counts as the split only with numeric `combined_risk_score`,
 * `review_risk_score` and `total_reviews`: older metadata already carried a combined score next to a
 * review score, and keeps today's reading, as does an older breakdown. The
 * combined score is never below the column (`column`), should they drift.
 */
function sanitizeRiskScoreInt(raw: unknown): number | null {
  return typeof raw === 'number' && Number.isFinite(raw)
    ? normalizeZero(Math.max(0, Math.min(100, Math.round(raw))))
    : null;
}

export function storedRiskSplit(
  breakdown: unknown,
  metadata?: unknown,
  column?: unknown
): { combined: number; reviewOnly: number | null } | null {
  // The column breakdown, then the one nested in metadata, then metadata's
  // top level, as extractPersistedBreakdown reads them.
  const meta = isPlainRecord(metadata) ? metadata : null;
  const metaBreakdown = safeOwnProp(meta, 'review_risk_breakdown');
  const candidates = [
    isPlainRecord(breakdown) ? breakdown : null,
    isPlainRecord(metaBreakdown) ? metaBreakdown : null,
    meta,
  ];
  for (let i = 0; i < candidates.length; i += 1) {
    const source = candidates[i];
    if (!source) continue;
    const combined = sanitizeRiskScoreInt(
      safeOwnProp(source, 'combined_risk_score')
    );
    const total = safeOwnProp(source, 'total_reviews');
    if (combined == null) continue;
    if (typeof total !== 'number' || !Number.isFinite(total)) continue;
    const reviewOnlyScore = sanitizeRiskScoreInt(
      safeOwnProp(source, 'review_risk_score')
    );
    if (reviewOnlyScore == null) continue;
    return {
      combined: normalizeZero(
        Math.max(combined, sanitizeRiskScoreInt(column) ?? 0)
      ),
      reviewOnly: total > 0 ? reviewOnlyScore : null,
    };
  }
  return null;
}

/**
 * A store's combined risk and trust (DOS/Rate#1484). A store with no DOSafe
 * score, no review evidence and no stored combined score has no score at all
 * (null), never risk 0 and "high trust 100/100". A stored combined score
 * alone (RS#708) is a signal too.
 *
 * With at least one signal the score is as before: the higher of the known
 * risks, where the review side keeps its platform baseline when no review was
 * analysed (#1249) and a stored combined score (the importer's split, RS#708)
 * stays a floor. An unknown DOSafe score adds nothing (its column default is
 * 0), so it never lowers the risk either. `baseRisk` is the merchants.risk_score
 * column, the DOSafe score's legacy home.
 */
export function merchantRiskFromSignals(signals: {
  dosafeKnown: boolean;
  dosafeRisk: number;
  baseRisk: number;
  reviewKnown: boolean;
  reviewRisk: number;
  storedCombined: number | null;
}): { risk_score: number | null; trust_score: number | null } {
  if (!isPlainRecord(signals)) {
    return { risk_score: null, trust_score: null };
  }
  const dosafeKnown = Boolean(safeOwnProp(signals, 'dosafeKnown'));
  const reviewKnown = Boolean(safeOwnProp(signals, 'reviewKnown'));
  const rawStoredCombined = safeOwnProp(signals, 'storedCombined');
  const storedCombined =
    typeof rawStoredCombined === 'number' && Number.isFinite(rawStoredCombined)
      ? normalizeZero(rawStoredCombined)
      : null;
  if (!dosafeKnown && !reviewKnown && storedCombined == null) {
    return { risk_score: null, trust_score: null };
  }
  let risk = 0;
  const reviewRisk = safeOwnProp(signals, 'reviewRisk');
  if (typeof reviewRisk === 'number' && Number.isFinite(reviewRisk)) {
    risk = Math.max(risk, reviewRisk);
  }
  if (storedCombined !== null) {
    risk = Math.max(risk, storedCombined);
  }
  if (dosafeKnown) {
    const dosafeRisk = safeOwnProp(signals, 'dosafeRisk');
    const baseRisk = safeOwnProp(signals, 'baseRisk');
    if (typeof dosafeRisk === 'number' && Number.isFinite(dosafeRisk)) {
      risk = Math.max(risk, dosafeRisk);
    }
    if (typeof baseRisk === 'number' && Number.isFinite(baseRisk)) {
      risk = Math.max(risk, baseRisk);
    }
  }
  const clampedRisk = normalizeZero(Math.min(100, Math.max(0, risk)));
  return {
    risk_score: clampedRisk,
    trust_score: normalizeZero(Math.max(0, 100 - clampedRisk)),
  };
}
