import '@/components/elementary/export-menu.css';
import React, { useId } from 'react';
import { useLocale, useTranslations } from 'next-intl';
import { CatalogUiIcon } from '@/components/elementary/CatalogUiIcon';
import ContentText from '@/components/elementary/ContentText';
import { IntentLink } from '@/components/elementary/IntentLink';
import StarRating from '@/components/elementary/StarRating';
import PhoneCollapsible from '@/components/product/PhoneCollapsible';
import { ProductUiIcon } from '@/components/product/ProductUiIcon';
import { Badge, type BadgeProps } from '@/components/ui/badge';
import { Button, buttonVariants } from '@/components/ui/button';
import { Card } from '@/components/ui/card';
import { Select } from '@/components/ui/select';
import {
  analyzerCopy,
  isBoilerplateReviewSummary,
  isGenericFallbackPro,
} from '@/lib/analyzer-copy';
import {
  CONTROL_CHARS_RE,
  normalizeZero,
  stripLoneSurrogates,
} from '@/lib/client-guards';
import { contentLang } from '@/lib/content-lang';
import {
  AUTOMATED_BENCHMARK_METHODOLOGY_PATH,
  AUTOMATED_BENCHMARK_METHODOLOGY_URL,
  extractObjectiveAutomatedBenchmarkCriteria5,
  formatCitationMonthYear,
  hasSubjectiveAutomatedBenchmarkCriteria,
  isAutomatedBenchmarkSource,
  isSubjectiveAutomatedBenchmarkCriterion,
  readStoredCommunityCriterionScore5,
  resolveExpertScoreOrigin,
  sanitizeCitationUrl,
  type ExpertCitationItem,
} from '@/lib/expert-citations';
import { computeJReviewsUserScores } from '@/lib/jreviews-user-score';
import {
  formatDate,
  formatDecimal,
  formatNumber,
  formatPercent,
  formatPlainNumber,
  formatPlainPercent,
} from '@/lib/locale-format';
import {
  mapLegacyPointCriterionKey,
  pointCriterionMessageKey,
  resolvePointCriterionLabel,
  selectProductPoints,
  type StoredProductPointRow,
} from '@/lib/product-points-display';
import {
  computeCombinedDualScore,
  computeReviewStarCounts,
  computeWilsonLowerBound,
  detectStarDistributionAnomaly,
  evaluateReviewTrustAssessment,
  resolveReviewExpertRating5,
  sanitizeReviewImages,
  type ReviewItem,
  type ReviewStarTier,
} from '@/lib/review-scoring';
import {
  displayRating,
  expertScore10ToStars5,
  formatRatingValue,
  roundScore,
} from '@/lib/rating-display';
import {
  blendNoteKey,
  isFilteredOutReview,
  reviewBadgeKind,
  sanitizeReviewTimestamp,
  sanitizeSellerReply,
  sponsorshipBadgeKey,
  weightExplanationCopy,
  type ReviewBadgeKind,
} from '@/lib/review-display';
import { isReviewFormV2Enabled } from '@/lib/review-form-v2';
import {
  compareByQuality,
  reviewTierBadgeKey,
  shownReviewTier,
} from '@/lib/review-value-display';
import { cn } from '@/lib/utils';
import {
  RATING_CRITERION_KEYS,
  getRatingCriteria,
  getRatingCriterionLabel,
  hasRatingCriteria,
  type RatingCriterionKey,
} from '@repo/shared-data/rules';
import type { JReviewsSectionProps } from './JReviewsSection';
import styles from './JReviewsSection.module.css';

const REVIEWS_PER_PAGE = 6;
const STAR_TIERS_DESC: readonly ReviewStarTier[] = [5, 4, 3, 2, 1];
const LEGACY_V1_CRITERION_KEYS = [
  'screen',
  'performance',
  'camera',
  'battery',
  'value',
] as const;
const LEGACY_V1_KEY_SET = new Set<string>(LEGACY_V1_CRITERION_KEYS);
const UNSAFE_RECORD_KEYS: ReadonlySet<string> = new Set([
  '__proto__',
  'constructor',
  'prototype',
]);
const MINUS_SIGN = '\u2212';

const FLAG_VARIANTS: Record<
  ReviewBadgeKind,
  NonNullable<BadgeProps['variant']>
> = {
  pending: 'info',
  authentic: 'success',
  low_value_coin_spam: 'secondary',
  seeding_fake: 'danger',
  competitor_sabotage: 'warning',
  review_bombing: 'danger',
};

type AnalyzerTranslator = ReturnType<typeof useTranslations<'analyzerCopy'>>;

function isSafeRecordKey(key: string): boolean {
  return key.length > 0 && !UNSAFE_RECORD_KEYS.has(key);
}

function getOwnValue<T>(record: Record<string, T>, key: string): T | undefined {
  if (!isSafeRecordKey(key) || !Object.hasOwn(record, key)) {
    return undefined;
  }
  return record[key];
}

function sanitizeDisplayText(value: unknown): string {
  if (typeof value !== 'string') return '';
  return stripLoneSurrogates(value).replace(CONTROL_CHARS_RE, '');
}

function safePositiveInt(value: unknown): number | null {
  if (typeof value !== 'number' || !Number.isFinite(value)) return null;
  const v = normalizeZero(Math.trunc(value));
  return v > 0 ? v : null;
}

function sanitizePercentage(value: unknown): number {
  const num = Number(value);
  if (!Number.isFinite(num) || num <= 0) return 0;
  return Math.max(0, Math.min(100, Math.round(num)));
}

function normalizeCategorySlug(
  value: string | null | undefined
): string | null {
  if (typeof value !== 'string') return null;
  const cleaned = stripLoneSurrogates(value)
    .replace(CONTROL_CHARS_RE, '')
    .trim()
    .toLowerCase();
  return cleaned || null;
}

function isVisibleReview(review: ReviewItem): boolean {
  if (review.reviewer_type === 'expert') {
    return (
      typeof review.helpfulness_weight === 'number' &&
      Number.isFinite(review.helpfulness_weight) &&
      review.helpfulness_weight > 0
    );
  }
  return !isFilteredOutReview(review);
}

function isValidCriterionStar(value: unknown): value is number {
  return (
    typeof value === 'number' &&
    Number.isFinite(value) &&
    value >= 1 &&
    value <= 5
  );
}

function ownCriterionValue(
  record: Record<string, unknown>,
  key: string
): unknown {
  return Object.hasOwn(record, key) ? record[key] : undefined;
}

const getVersionedRatingCriteria: (
  categorySlug: string | null | undefined,
  criteriaVersion?: number | null
) => ReturnType<typeof getRatingCriteria> = getRatingCriteria;

function normalizeCriteriaRatings(
  categorySlug: string | null | undefined,
  rawRatings: unknown,
  criteriaVersion?: number | null
): Partial<Record<RatingCriterionKey, number>> {
  if (
    !rawRatings ||
    typeof rawRatings !== 'object' ||
    Array.isArray(rawRatings)
  ) {
    return {};
  }
  const record = rawRatings as Record<string, unknown>;
  const cleanCategory = normalizeCategorySlug(categorySlug);
  const categoryCriteria = getVersionedRatingCriteria(
    cleanCategory,
    criteriaVersion
  );
  const canonicalKeys = new Set<string>(categoryCriteria.map((c) => c.key));
  const out: Partial<Record<RatingCriterionKey, number>> = {};

  for (const crit of categoryCriteria) {
    const star = ownCriterionValue(record, crit.key);
    if (isValidCriterionStar(star)) {
      out[crit.key] = star;
    }
  }

  for (const legacyKey of LEGACY_V1_CRITERION_KEYS) {
    if (canonicalKeys.has(legacyKey)) continue;
    const star = ownCriterionValue(record, legacyKey);
    if (!isValidCriterionStar(star)) continue;
    const mapped = mapLegacyPointCriterionKey(cleanCategory, legacyKey);
    if (mapped && out[mapped] === undefined) {
      out[mapped] = star;
    }
  }

  for (const key of RATING_CRITERION_KEYS) {
    if (canonicalKeys.has(key) || LEGACY_V1_KEY_SET.has(key)) continue;
    if (out[key] !== undefined) continue;
    const star = ownCriterionValue(record, key);
    if (isValidCriterionStar(star)) {
      out[key] = star;
    }
  }

  return out;
}

function extractProsCons(rev: ReviewItem): {
  pros: string[];
  cons: string[];
} {
  const pros: string[] = [];
  const cons: string[] = [];
  if (!rev || typeof rev !== 'object') {
    return { pros, cons };
  }
  const seenPros = new Set<string>();
  const seenCons = new Set<string>();

  const pushUnique = (target: string[], seen: Set<string>, raw: unknown) => {
    if (typeof raw !== 'string') return;
    const cleaned = stripLoneSurrogates(raw)
      .replace(CONTROL_CHARS_RE, ' ')
      .replace(/\s+/g, ' ')
      .trim();
    if (!cleaned) return;
    const norm = cleaned.toLocaleLowerCase();
    if (seen.has(norm)) return;
    seen.add(norm);
    target.push(cleaned);
  };

  if (Array.isArray(rev.writer_pros)) {
    for (const item of rev.writer_pros) {
      pushUnique(pros, seenPros, item);
    }
  }
  if (Array.isArray(rev.writer_cons)) {
    for (const item of rev.writer_cons) {
      pushUnique(cons, seenCons, item);
    }
  }

  const critPoints = rev.writer_criterion_points;
  if (
    critPoints &&
    typeof critPoints === 'object' &&
    !Array.isArray(critPoints)
  ) {
    for (const key of Object.keys(critPoints)) {
      if (!isSafeRecordKey(key)) continue;
      const entry = (critPoints as Record<string, unknown>)[key];
      if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue;
      const entryRec = entry as { pros?: unknown; cons?: unknown };
      if (Array.isArray(entryRec.pros)) {
        for (const item of entryRec.pros) {
          pushUnique(pros, seenPros, item);
        }
      }
      if (Array.isArray(entryRec.cons)) {
        for (const item of entryRec.cons) {
          pushUnique(cons, seenCons, item);
        }
      }
    }
  }

  return { pros, cons };
}

interface MostMentionedChip {
  keyword: string;
  label: string;
  count?: number;
}

function buildMostMentionedChips({
  productPoints,
  criteriaLabels,
  maxChips = 6,
}: {
  productPoints?: readonly StoredProductPointRow[] | null;
  criteriaLabels: ReadonlyArray<{ key: string; label: string }>;
  maxChips?: number;
}): MostMentionedChip[] {
  const chips: MostMentionedChip[] = [];
  const seen = new Set<string>();
  const labelByKey = new Map(criteriaLabels.map((c) => [c.key, c.label]));

  if (Array.isArray(productPoints) && productPoints.length > 0) {
    const countsByCrit = new Map<string, number>();
    for (const row of productPoints) {
      if (!row || typeof row !== 'object') continue;
      const key =
        typeof row.criterion_key === 'string' ? row.criterion_key : '';
      const count =
        typeof row.reviewer_count === 'number' &&
        Number.isFinite(row.reviewer_count) &&
        row.reviewer_count > 0
          ? Math.round(row.reviewer_count)
          : 0;
      if (key && labelByKey.has(key)) {
        countsByCrit.set(key, (countsByCrit.get(key) ?? 0) + count);
      }
    }
    const rankedKeys = [...countsByCrit.entries()].sort((a, b) => b[1] - a[1]);
    for (const [key, count] of rankedKeys) {
      if (chips.length >= maxChips) break;
      const label = labelByKey.get(key);
      if (!label) continue;
      const norm = label.toLocaleLowerCase();
      if (seen.has(norm)) continue;
      seen.add(norm);
      chips.push({
        keyword: label,
        label,
        count: count > 0 ? count : undefined,
      });
    }
  }

  for (const crit of criteriaLabels) {
    if (chips.length >= maxChips) break;
    const label = crit.label.trim();
    if (!label) continue;
    const norm = label.toLocaleLowerCase();
    if (seen.has(norm)) continue;
    seen.add(norm);
    chips.push({ keyword: label, label });
  }

  return chips;
}

function buildPaginationItems(
  currentPage: number,
  totalPages: number
): Array<number | 'ellipsis'> {
  if (totalPages <= 1) return [1];
  if (totalPages <= 5) {
    return Array.from({ length: totalPages }, (_, i) => i + 1);
  }
  const items: Array<number | 'ellipsis'> = [1];
  const start = Math.max(2, currentPage - 1);
  const end = Math.min(totalPages - 1, currentPage + 1);
  if (start > 2) items.push('ellipsis');
  for (let p = start; p <= end; p += 1) {
    items.push(p);
  }
  if (end < totalPages - 1) items.push('ellipsis');
  items.push(totalPages);
  return items;
}

function renderAnalyzerCopy(
  text: string,
  tAnalyzer: AnalyzerTranslator,
  locale: string
): React.ReactNode {
  const copy = analyzerCopy(typeof text === 'string' ? text : '');
  if ('key' in copy) {
    return sanitizeDisplayText(tAnalyzer(copy.key, copy.values));
  }
  const clean = sanitizeDisplayText(copy.text);
  if (locale === 'vi' || !copy.lang) {
    return clean;
  }
  return (
    <>
      <span lang="vi">{clean}</span>{' '}
      <span className="text-fg-secondary text-[13px]">
        ({tAnalyzer('originalVietnamese')})
      </span>
    </>
  );
}

export type JReviewsSsrFacadeProps = JReviewsSectionProps;

/**
 * Pure Server Component SSR facade for `JReviewsSection` (DOS/Rate#3982).
 *
 * Renders the exact signed-out initial layout, `data-testid` markers, 5-star
 * buyer-before-expert ratings, `#3866` boilerplate suppression, static
 * `ProductPointsBlock` parity markup, filter bar, `<PhoneCollapsible>` review
 * cards, and pagination at `y=0` with 0 B eager client JS for `JReviewsSection`
 * and `rate-domain-core`.
 */
export default function JReviewsSsrFacade({
  masterProductId,
  averageRating,
  userRatingWeighted,
  ratingScore,
  expertRating,
  expertReviewSummary,
  expertCitations = [],
  isAutomatedBenchmarkOnly,
  expertCriteriaScores,
  communityCriteriaScores,
  authenticReviewCount,
  ignoredReviewCount,
  ignoredReviewCountIsTotal = false,
  hasMultipleVariants = false,
  reviews: initialReviews,
  starCounts: starCountsProp,
  initialNextCursor = null,
  totalReviewCount,
  summary,
  productPoints,
  productPointsReviewCount,
  categorySlug,
  reviewCategorySlug,
  useReviewFormV2 = false,
}: JReviewsSsrFacadeProps) {
  const t = useTranslations('reviews');
  const tAnalyzer = useTranslations('analyzerCopy');
  const locale = useLocale();
  const fieldId = useId();

  const allReviews = Array.isArray(initialReviews) ? initialReviews : [];
  const cleanCategorySlug = normalizeCategorySlug(categorySlug);
  const cleanReviewCategorySlug = normalizeCategorySlug(reviewCategorySlug);
  const effectiveCategorySlug = cleanReviewCategorySlug ?? cleanCategorySlug;

  const shownCriteriaMeta = getRatingCriteria(effectiveCategorySlug).map(
    (c) => ({
      key: c.key,
      label: getRatingCriterionLabel(c, locale),
    })
  );

  const flagMetaMap: Record<
    ReviewBadgeKind,
    {
      label: string;
      variant: NonNullable<BadgeProps['variant']>;
      description: string;
    }
  > = {
    pending: {
      label: t('flagPendingLabel'),
      variant: FLAG_VARIANTS.pending,
      description: t('flagPendingDesc'),
    },
    authentic: {
      label: t('flagAuthenticLabel'),
      variant: FLAG_VARIANTS.authentic,
      description: t('flagAuthenticDesc'),
    },
    low_value_coin_spam: {
      label: t('flagCoinSpamLabel'),
      variant: FLAG_VARIANTS.low_value_coin_spam,
      description: t('flagCoinSpamDesc'),
    },
    seeding_fake: {
      label: t('flagSeedingFakeLabel'),
      variant: FLAG_VARIANTS.seeding_fake,
      description: t('flagSeedingFakeDesc'),
    },
    competitor_sabotage: {
      label: t('flagSabotageLabel'),
      variant: FLAG_VARIANTS.competitor_sabotage,
      description: t('flagSabotageDesc'),
    },
    review_bombing: {
      label: t('flagBombingLabel'),
      variant: FLAG_VARIANTS.review_bombing,
      description: t('flagBombingDesc'),
    },
  };

  const safePointsReviewCount = safePositiveInt(productPointsReviewCount);
  const rawPointsSelection = selectProductPoints(productPoints, {
    categorySlug: effectiveCategorySlug,
    criterionKey: null,
    pointsReviewCount: safePointsReviewCount,
  });
  const pointsOverview =
    rawPointsSelection &&
    (rawPointsSelection.pros.length > 0 || rawPointsSelection.cons.length > 0)
      ? rawPointsSelection
      : null;
  const availablePointCriteria = new Set(
    pointsOverview?.availableCriteria ?? []
  );

  // Replicate #3866 suppression of count-only boilerplate summaries and generic
  // fallback pros so `review-ai-verdict` stays absent when suppressed.
  const effectiveAiSummary =
    summary?.ai_summary && !isBoilerplateReviewSummary(summary.ai_summary)
      ? summary.ai_summary
      : null;
  const effectivePros = Array.isArray(summary?.pros)
    ? summary.pros.filter(
        (p): p is string => typeof p === 'string' && !isGenericFallbackPro(p)
      )
    : [];
  const effectiveCons = Array.isArray(summary?.cons)
    ? summary.cons.filter(
        (c): c is string => typeof c === 'string' && c.trim().length > 0
      )
    : [];
  const showLegacyProsCons =
    !pointsOverview && (effectivePros.length > 0 || effectiveCons.length > 0);

  const safeExpertCitations: ExpertCitationItem[] = [];
  if (Array.isArray(expertCitations) && expertCitations.length > 0) {
    for (const citation of expertCitations) {
      if (!citation || typeof citation !== 'object') continue;
      const isAutomated = isAutomatedBenchmarkSource(citation);
      const safeUrl = isAutomated
        ? AUTOMATED_BENCHMARK_METHODOLOGY_URL
        : sanitizeCitationUrl(citation.sourceUrl);
      if (!safeUrl) continue;
      if (
        !Number.isFinite(citation.normalizedScore10) ||
        citation.normalizedScore10 <= 0 ||
        citation.normalizedScore10 > 10
      ) {
        continue;
      }
      safeExpertCitations.push({
        ...citation,
        sourceUrl: safeUrl,
      });
    }
  }
  const effectiveAutomatedBenchmarkOnly =
    typeof isAutomatedBenchmarkOnly === 'boolean'
      ? isAutomatedBenchmarkOnly
      : resolveExpertScoreOrigin(safeExpertCitations) === 'automated_benchmark';
  const expertHeadingLabel = t(
    effectiveAutomatedBenchmarkOnly
      ? 'automatedBenchmarkScoreTitle'
      : 'expertLabScoreTitle'
  );

  const v2Enabled = isReviewFormV2Enabled() || Boolean(useReviewFormV2);
  const canWriteReview =
    Boolean(masterProductId) &&
    (!v2Enabled || hasRatingCriteria(cleanReviewCategorySlug));

  const totalAnalyzedCount = Number(summary?.total_analyzed);
  const hasAnalyzedReviews =
    Number.isFinite(totalAnalyzedCount) && totalAnalyzedCount > 0;

  const effectiveStarCounts =
    starCountsProp ?? computeReviewStarCounts(allReviews);

  const visibleReviews = allReviews.filter(isVisibleReview);
  const authenticLoaded = visibleReviews.filter(
    (r) =>
      r.reviewer_type !== 'expert' &&
      r.include_in_rating &&
      r.helpfulness_weight > 0
  ).length;
  const safeAuthenticProp =
    typeof authenticReviewCount === 'number' &&
    Number.isFinite(authenticReviewCount) &&
    authenticReviewCount > 0
      ? Math.floor(authenticReviewCount)
      : 0;
  const ignoredInLoaded = allReviews.filter((r) => !isVisibleReview(r)).length;
  const safeIgnoredProp =
    typeof ignoredReviewCount === 'number' &&
    Number.isFinite(ignoredReviewCount) &&
    ignoredReviewCount > 0
      ? Math.floor(ignoredReviewCount)
      : 0;
  const expertCount = visibleReviews.filter(
    (r) => r.reviewer_type === 'expert'
  ).length;

  const counts = {
    all: visibleReviews.length,
    authentic: safeAuthenticProp > 0 ? safeAuthenticProp : authenticLoaded,
    authenticLoaded,
    ignored: Math.max(ignoredInLoaded, safeIgnoredProp),
    expert: expertCount,
  };
  const knownTotalReviewCount =
    typeof totalReviewCount === 'number' &&
    Number.isFinite(totalReviewCount) &&
    totalReviewCount >= 0
      ? Math.floor(totalReviewCount)
      : null;
  const hasUnloadedReviews =
    Boolean(initialNextCursor) ||
    (knownTotalReviewCount !== null &&
      knownTotalReviewCount > allReviews.length);
  const showLoadedScopeForIgnored =
    !ignoredReviewCountIsTotal && hasUnloadedReviews && allReviews.length > 0;
  const exceedsVariantReviews =
    safeAuthenticProp > 0 &&
    ((knownTotalReviewCount !== null &&
      safeAuthenticProp > knownTotalReviewCount) ||
      (!hasUnloadedReviews && safeAuthenticProp > authenticLoaded));
  const authenticCountScopeKey:
    'authenticScopeAllVariants' | 'authenticScopeIncludesSocial' | null =
    safeAuthenticProp > 0
      ? hasMultipleVariants
        ? 'authenticScopeAllVariants'
        : exceedsVariantReviews
          ? 'authenticScopeIncludesSocial'
          : null
      : null;

  const validUserReviews = allReviews.filter(
    (r) =>
      r.reviewer_type !== 'expert' &&
      r.include_in_rating &&
      r.helpfulness_weight > 0
  );
  const validExpertReviews = allReviews.filter(
    (r) => r.reviewer_type === 'expert' && r.helpfulness_weight > 0
  );

  const {
    user: computedUser,
    bayesianUser: bayesianUserScore,
    bayesianConfidence,
  } = computeJReviewsUserScores(allReviews, userRatingWeighted, averageRating);
  const shownUserScore =
    ratingScore != null && ratingScore > 0 ? ratingScore : bayesianUserScore;
  const confidenceTier: 'insufficient_data' | 'low' | 'medium' | 'high' =
    bayesianConfidence < 0.3
      ? 'insufficient_data'
      : bayesianConfidence < 0.6
        ? 'low'
        : bayesianConfidence < 0.85
          ? 'medium'
          : 'high';
  const confidenceLabel =
    confidenceTier === 'insufficient_data'
      ? t('confidenceInsufficient')
      : confidenceTier === 'low'
        ? t('confidenceLow')
        : confidenceTier === 'medium'
          ? t('confidenceMedium')
          : t('confidenceHigh');

  let computedExpert: number | null = resolveReviewExpertRating5({
    expert_rating: expertRating,
  });
  if (validExpertReviews.length > 0) {
    const expWeightSum = validExpertReviews.reduce(
      (acc, r) => acc + r.helpfulness_weight,
      0
    );
    const expStars = validExpertReviews.reduce(
      (acc, r) => acc + r.rating_star * r.helpfulness_weight,
      0
    );
    if (expWeightSum > 0) {
      computedExpert = roundScore(expStars / expWeightSum, 2);
    }
  }

  const dualScore = computeCombinedDualScore({
    userScore: shownUserScore,
    expertScore: computedExpert,
    userConfidence: bayesianConfidence,
    fallbackAverage: averageRating,
  });
  const starAnomaly = detectStarDistributionAnomaly(allReviews);

  const normalizedUserCriteria = validUserReviews.map((r) => ({
    weight: r.helpfulness_weight,
    ratings: normalizeCriteriaRatings(
      effectiveCategorySlug,
      r.criteria_ratings,
      r.criteria_version
    ),
  }));

  const initialReviewsCount = Array.isArray(initialReviews)
    ? initialReviews.length
    : 0;
  const canUseStoredCommunityFallback =
    Boolean(initialNextCursor) ||
    (typeof totalReviewCount === 'number' &&
      Number.isFinite(totalReviewCount) &&
      totalReviewCount > allReviews.length) ||
    (initialReviewsCount === 0 &&
      (safePositiveInt(authenticReviewCount) ?? 0) > 0);

  const criteriaAverages = shownCriteriaMeta.map((crit) => {
    let wSum = 0;
    let valSum = 0;
    for (const entry of normalizedUserCriteria) {
      const cVal = entry.ratings[crit.key];
      if (typeof cVal === 'number' && cVal >= 1 && cVal <= 5) {
        wSum += entry.weight;
        valSum += cVal * entry.weight;
      }
    }
    if (wSum > 0) {
      return {
        ...crit,
        score: (valSum / wSum) as number | null,
      };
    }
    if (canUseStoredCommunityFallback) {
      const storedCommunityScore = readStoredCommunityCriterionScore5(
        communityCriteriaScores,
        effectiveCategorySlug,
        crit.key,
        1
      );
      if (storedCommunityScore !== null) {
        return {
          ...crit,
          score: storedCommunityScore as number | null,
        };
      }
    }
    return {
      ...crit,
      score: null as number | null,
    };
  });

  const filteredAndSortedReviews = [...visibleReviews].sort((a, b) =>
    compareByQuality(a, b, computeWilsonLowerBound)
  );

  const overallStars = displayRating(dualScore.overall);
  const expertSourceCount =
    counts.expert > 0 ? counts.expert : safeExpertCitations.length;
  const hasExpertData =
    displayRating(computedExpert) != null || safeExpertCitations.length > 0;
  const showAutomatedSubjectiveCriteria =
    effectiveAutomatedBenchmarkOnly &&
    hasSubjectiveAutomatedBenchmarkCriteria(effectiveCategorySlug);
  const objectiveAutomatedCriteria5 = effectiveAutomatedBenchmarkOnly
    ? extractObjectiveAutomatedBenchmarkCriteria5(
        expertCriteriaScores,
        effectiveCategorySlug,
        true
      )
    : {};
  const automatedObjectiveCriteriaRows = effectiveAutomatedBenchmarkOnly
    ? shownCriteriaMeta
        .filter(
          (crit) =>
            !isSubjectiveAutomatedBenchmarkCriterion(
              effectiveCategorySlug,
              crit.key
            ) && Object.hasOwn(objectiveAutomatedCriteria5, crit.key)
        )
        .map((crit) => ({
          ...crit,
          score: objectiveAutomatedCriteria5[crit.key]!,
        }))
    : [];
  const summaryCriteria = criteriaAverages.filter(
    (crit) =>
      crit.score != null ||
      availablePointCriteria.has(crit.key) ||
      (showAutomatedSubjectiveCriteria &&
        (isSubjectiveAutomatedBenchmarkCriterion(
          effectiveCategorySlug,
          crit.key
        ) ||
          !Object.hasOwn(objectiveAutomatedCriteria5, crit.key)))
  );
  const hasSummaryData =
    overallStars != null ||
    displayRating(shownUserScore) != null ||
    hasExpertData ||
    effectiveStarCounts.total > 0 ||
    summaryCriteria.length > 0;
  const mostMentionedChips = buildMostMentionedChips({
    productPoints,
    criteriaLabels: shownCriteriaMeta,
    maxChips: productPoints?.length ? 6 : 4,
  });

  const totalPages = Math.max(
    1,
    Math.ceil(filteredAndSortedReviews.length / REVIEWS_PER_PAGE)
  );
  const safePage = 1;
  const pageStartIndex = 0;
  const paginatedReviews = filteredAndSortedReviews.slice(0, REVIEWS_PER_PAGE);
  const paginationItems = buildPaginationItems(safePage, totalPages);

  const activeNextCursor = initialNextCursor ?? null;
  const activeKnownTotalCount =
    typeof totalReviewCount === 'number' &&
    Number.isFinite(totalReviewCount) &&
    totalReviewCount >= 0
      ? totalReviewCount
      : null;

  const hasAiSummarySection =
    !hasAnalyzedReviews ||
    (!hasSummaryData && hasAnalyzedReviews) ||
    Boolean(effectiveAiSummary) ||
    Boolean(pointsOverview) ||
    showLegacyProsCons;

  const authenticityInlineBlock = hasAnalyzedReviews ? (
    <div className="border-t border-border-subtle pt-[10px]">
      <div className={`${styles.cr} mb-[6px] gap-[6px] text-xs`}>
        <span className="inline-flex items-center gap-[5px] font-bold text-fg-secondary">
          <ProductUiIcon name="robot" aria-hidden="true" />
          {t('authenticityCompactHeading')}
        </span>
        <div className="flex flex-wrap gap-[6px]">
          <Badge variant="success">
            {t('authenticPctBadge', {
              pct: formatPlainPercent(
                sanitizePercentage(summary.authentic_pct),
                locale
              ),
            })}
          </Badge>
          <Badge variant="warning">
            {t('suspiciousPctBadge', {
              pct: formatPlainPercent(
                sanitizePercentage(summary.suspicious_pct),
                locale
              ),
            })}
          </Badge>
          <Badge variant="danger">
            {t('fakePctBadge', {
              pct: formatPlainPercent(
                sanitizePercentage(summary.fake_pct),
                locale
              ),
            })}
          </Badge>
        </div>
      </div>
      <div
        data-testid="review-authenticity-bar"
        className="flex h-[6px] w-full overflow-hidden rounded-full bg-elevated"
        aria-hidden="true"
      >
        <div
          className="h-full bg-status-good-fg"
          style={{
            width: `${sanitizePercentage(summary.authentic_pct)}%`,
          }}
        />
        <div
          className="h-full bg-status-warn-fg"
          style={{
            width: `${sanitizePercentage(summary.suspicious_pct)}%`,
          }}
        />
        <div
          className="h-full bg-status-bad-fg"
          style={{
            width: `${sanitizePercentage(summary.fake_pct)}%`,
          }}
        />
      </div>
    </div>
  ) : null;

  const safeStoredUserRatingWeighted =
    typeof userRatingWeighted === 'number' &&
    Number.isFinite(userRatingWeighted) &&
    userRatingWeighted > 0 &&
    userRatingWeighted <= 5
      ? userRatingWeighted
      : null;
  const summaryUserWeightedAvg = safeStoredUserRatingWeighted ?? computedUser;
  const userAvgScoreText =
    summaryUserWeightedAvg != null
      ? formatRatingValue(summaryUserWeightedAvg, locale, 2)
      : 'N/A';
  const userScoreTitle =
    counts.authentic > 0
      ? safeStoredUserRatingWeighted == null &&
        hasUnloadedReviews &&
        summaryUserWeightedAvg != null
        ? t('basedOnAuthenticReviewsLoadedAvg', {
            count: counts.authentic,
            loaded: allReviews.length,
            avgScore: userAvgScoreText,
          })
        : t('basedOnAuthenticReviews', {
            count: counts.authentic,
            avgScore: userAvgScoreText,
          })
      : undefined;

  const formattedPointsUpdatedDate = pointsOverview?.updatedAt
    ? formatDate(pointsOverview.updatedAt, locale, {
        timeZone: 'Asia/Ho_Chi_Minh',
      })
    : null;
  const pointsHasBothSides =
    pointsOverview != null &&
    pointsOverview.pros.length > 0 &&
    pointsOverview.cons.length > 0;

  return (
    <Card
      id="jreviews-section"
      data-jreviews-facade="true"
      className="p-[16px] shadow-sm md:p-[24px]"
    >
      {/* Header */}
      <div className="rate-rv-header mb-[12px] flex flex-col items-start justify-between gap-2 md:flex-row md:items-center">
        <div>
          <h2 className="mb-0! flex items-center gap-2 text-[1.25rem]! leading-[1.35]! font-bold! text-fg-primary!">
            <ProductUiIcon
              name="starFill"
              aria-hidden="true"
              className="shrink-0 text-ink-warning"
            />{' '}
            {t('sectionHeading')}
          </h2>
          <p className="mb-0! text-[13px] text-fg-secondary!">
            {t('sectionSubtitle')}
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <details className="rate-export-menu">
            <summary
              data-slot="button"
              className={cn(buttonVariants({ variant: 'outline', size: 'sm' }))}
            >
              <CatalogUiIcon
                name="download"
                aria-hidden="true"
                className="shrink-0"
              />
              {t('exportMenu')}
            </summary>
            <div className="rate-export-menu-list">
              <button type="button" data-testid="copy-reviews-md-btn">
                {t('copyReviewsMdBtn')}
              </button>
              <button type="button" data-testid="download-reviews-csv-btn">
                {t('exportReviewsCsvBtn')}
              </button>
              <button type="button" data-testid="download-reviews-json-btn">
                {t('exportJsonBtn')}
              </button>
            </div>
          </details>
          {canWriteReview && (
            <Button
              type="button"
              variant="primary"
              size="sm"
              className="min-h-11 sm:min-h-9"
              aria-expanded={false}
              data-facade-write-review="true"
            >
              {t('openWriteFormBtn')}
            </Button>
          )}
        </div>
      </div>

      {/* Part 1: Compact 2-Column Score Overview */}
      {hasSummaryData ? (
        <section
          className="rate-rv-summary"
          aria-label={t('summaryAria')}
          data-testid="review-summary"
        >
          <div className={styles.top}>
            <div className={styles.lc}>
              <div className={`rate-rehub-total-tile ${styles.tl}`}>
                <div className="rate-rv-big flex shrink-0 items-baseline gap-1 leading-none">
                  {overallStars != null && (
                    <>
                      <span
                        className="rate-rv-big-num"
                        data-testid="jreviews-overall-value"
                      >
                        {formatRatingValue(overallStars, locale, 1)}
                      </span>
                      <span className="text-[14px] font-semibold text-fg-secondary rate-rv-big-den">
                        / 5
                      </span>
                    </>
                  )}
                </div>
                <div className="flex min-w-0 flex-col gap-[2px]">
                  <StarRating
                    value={dualScore.overall}
                    size="sm"
                    className="rate-stars-bare"
                    emptyLabel={t('notAvailableShort')}
                    testId="jreviews-overall-score"
                  />
                  {effectiveStarCounts.total > 0 && (
                    <div className="rate-rv-count text-xs leading-[1.3] text-fg-secondary">
                      {t('summaryReviewCount', {
                        count: effectiveStarCounts.total,
                      })}
                    </div>
                  )}
                </div>
              </div>

              {effectiveStarCounts.total > 0 && (
                <div
                  className={`rate-rv-hist ${styles.hs}`}
                  data-testid="review-star-histogram"
                  role="group"
                  aria-label={t('starHistogramHeading')}
                >
                  {STAR_TIERS_DESC.map((star) => {
                    const count = effectiveStarCounts[star];
                    const total = effectiveStarCounts.total;
                    const pct =
                      total > 0 ? Math.round((count / total) * 100) : 0;
                    return (
                      <button
                        key={star}
                        type="button"
                        aria-pressed={false}
                        data-testid={`review-star-histogram-btn-${star}`}
                        className={`rate-rv-hist-row${count === 0 ? ' is-empty' : ''}`}
                      >
                        <span className="rate-rv-hist-label">
                          {star}{' '}
                          <span className="sr-only">
                            {t('starHistogramTierSuffix', { star })}:{' '}
                          </span>
                          <span
                            className={`rate-rv-hist-star is-star-${star}`}
                            aria-hidden="true"
                          >
                            ★
                          </span>
                        </span>
                        <span className="rate-rv-bar" aria-hidden="true">
                          <span
                            className={`rate-rv-bar-fill is-star-${star}`}
                            style={{ width: `${pct}%` }}
                          />
                        </span>
                        <span className="rate-rv-hist-meta">
                          <span className="font-semibold">
                            {formatNumber(count, locale)}
                            <span className="sr-only">
                              {' '}
                              {t('starHistogramCountSuffix', { count })},{' '}
                            </span>
                          </span>
                          <span className="rate-rv-hist-pct">
                            {formatPercent(pct, locale)}
                          </span>
                        </span>
                      </button>
                    );
                  })}
                </div>
              )}
            </div>

            <div className={styles.rc}>
              {/* Buyer rating ALWAYS before Expert rating */}
              <div
                className={`rate-rehub-dual-grid${hasExpertData ? ' is-dual md:grid-cols-2' : ''} mt-4 grid grid-cols-1 gap-[20px] border-t border-border-subtle pt-[16px]`}
                data-testid="review-dual-score-grid"
              >
                <div
                  className={`rate-rehub-col ${styles.sc}`}
                  data-testid="review-summary-buyer"
                >
                  <div className="rate-rehub-col-head is-user">
                    <span className="text-xs font-bold tracking-[0.05em] text-fg-secondary uppercase">
                      {t('authenticUserScoreTitle')}
                    </span>
                    <div className="flex flex-wrap items-center gap-x-1.5 gap-y-0.5">
                      <StarRating
                        value={shownUserScore}
                        count={
                          shownUserScore != null && counts.authentic > 0
                            ? counts.authentic
                            : null
                        }
                        size="sm"
                        emptyLabel={t('notAvailableShort')}
                        testId="jreviews-user-score"
                        title={userScoreTitle}
                      />
                      {authenticCountScopeKey &&
                        shownUserScore != null &&
                        counts.authentic > 0 && (
                          <span
                            className="text-[11px] leading-[1.3] text-fg-secondary"
                            data-testid="jreviews-user-score-scope"
                          >
                            ({t(authenticCountScopeKey)})
                          </span>
                        )}
                    </div>
                  </div>

                  {summaryCriteria.length > 0 && (
                    <div className="mt-3" data-testid="review-criteria">
                      {availablePointCriteria.size > 0 && (
                        <span
                          id={`${fieldId}-points-filter-desc`}
                          className="sr-only"
                        >
                          {t('pointsCriterionHint')}
                        </span>
                      )}
                      <div className="rate-rv-criteria-grid mt-[8px] grid grid-cols-1 gap-x-[18px] gap-y-[6px] sm:grid-cols-2">
                        {summaryCriteria.map((crit) => {
                          const pct =
                            crit.score != null
                              ? Math.min(
                                  100,
                                  Math.round((crit.score / 5) * 100)
                                )
                              : 0;
                          const critTone =
                            crit.score == null
                              ? ''
                              : crit.score >= 4.5
                                ? ' is-high'
                                : crit.score >= 3.8
                                  ? ' is-mid'
                                  : ' is-low';
                          const canFilterPoints = availablePointCriteria.has(
                            crit.key
                          );
                          const inner = (
                            <>
                              <span className="rate-rv-crit-head">
                                <span className="rate-rv-crit-label">
                                  {crit.label}
                                </span>
                                <StarRating
                                  variant="single"
                                  value={crit.score}
                                  size="sm"
                                  emptyLabel={
                                    showAutomatedSubjectiveCriteria
                                      ? t('notRatedYet')
                                      : t('notAvailableShort')
                                  }
                                />
                              </span>
                              <span
                                className="rate-rv-bar is-thin rate-rehub-crit-bar"
                                aria-hidden="true"
                              >
                                <span
                                  className={`rate-rv-bar-fill${critTone}`}
                                  style={{ width: `${pct}%` }}
                                />
                              </span>
                            </>
                          );
                          return canFilterPoints ? (
                            <button
                              key={crit.key}
                              type="button"
                              aria-pressed={false}
                              aria-describedby={`${fieldId}-points-filter-desc`}
                              data-criterion-card={crit.key}
                              data-testid={`jreviews-criterion-${crit.key}`}
                              className="rate-rv-crit rate-rv-crit-btn"
                            >
                              {inner}
                            </button>
                          ) : (
                            <div
                              key={crit.key}
                              data-criterion-card={crit.key}
                              className="rate-rv-crit"
                            >
                              {inner}
                            </div>
                          );
                        })}
                      </div>
                    </div>
                  )}
                </div>

                {hasExpertData && (
                  <div
                    className={`rate-rehub-col ${styles.sc}`}
                    data-testid="review-summary-expert"
                  >
                    <div className="rate-rehub-col-head is-expert">
                      <span className="text-xs font-bold tracking-[0.05em] text-fg-secondary uppercase">
                        {expertHeadingLabel}
                      </span>
                      <StarRating
                        value={computedExpert}
                        count={
                          computedExpert != null && expertSourceCount > 0
                            ? expertSourceCount
                            : null
                        }
                        size="sm"
                        tone="expert"
                        className="rate-stars-expert"
                        emptyLabel={t('expertPendingShort')}
                        testId="jreviews-expert-score"
                      />
                    </div>
                    {expertReviewSummary && computedExpert != null && (
                      <p
                        className="mt-[6px]! mb-0! line-clamp-2 text-[12.5px] text-fg-secondary!"
                        title={expertReviewSummary}
                      >
                        <span lang={contentLang(expertReviewSummary, locale)}>
                          {expertReviewSummary}
                        </span>
                      </p>
                    )}
                    {automatedObjectiveCriteriaRows.length > 0 && (
                      <div
                        className="mt-3"
                        data-testid="automated-benchmark-objective-criteria"
                      >
                        <div className="rate-rv-criteria-grid mt-[8px] grid grid-cols-1 gap-x-[18px] gap-y-[6px] sm:grid-cols-2">
                          {automatedObjectiveCriteriaRows.map((crit) => {
                            const pct = Math.min(
                              100,
                              Math.round((crit.score / 5) * 100)
                            );
                            const critTone =
                              crit.score >= 4.5
                                ? ' is-high'
                                : crit.score >= 3.8
                                  ? ' is-mid'
                                  : ' is-low';
                            return (
                              <div
                                key={crit.key}
                                data-criterion-card={crit.key}
                                className="rate-rv-crit"
                              >
                                <span className="rate-rv-crit-head">
                                  <span className="rate-rv-crit-label">
                                    {crit.label}
                                  </span>
                                  <StarRating
                                    variant="single"
                                    value={crit.score}
                                    size="sm"
                                    tone="expert"
                                    className="rate-stars-expert"
                                    emptyLabel={t('notRatedYet')}
                                  />
                                </span>
                                <span
                                  className="rate-rv-bar is-thin rate-rehub-crit-bar"
                                  aria-hidden="true"
                                >
                                  <span
                                    className={`rate-rv-bar-fill${critTone}`}
                                    style={{ width: `${pct}%` }}
                                  />
                                </span>
                              </div>
                            );
                          })}
                        </div>
                      </div>
                    )}
                    {safeExpertCitations.length > 0 && (
                      <details className="rate-rv-sources mt-3 border-t border-border-subtle pt-[8px] text-xs">
                        <summary className="flex cursor-pointer flex-wrap items-center gap-2 text-fg-secondary">
                          <span>{expertHeadingLabel}</span>
                          <span data-testid="expert-sources-count-badge">
                            {t('expertSourcesCountBadge', {
                              count: safeExpertCitations.length,
                            })}
                          </span>
                        </summary>
                        <ul
                          className="mt-[6px]! mb-[0px]! flex list-none flex-col gap-[6px] pl-[0px]!"
                          data-testid="expert-citations-list"
                        >
                          {safeExpertCitations.slice(0, 5).map((citation) => {
                            const monthYear = formatCitationMonthYear(
                              citation.publishedAt
                            );
                            const isCitationAutomated =
                              isAutomatedBenchmarkSource(citation);
                            return (
                              <li
                                key={citation.id}
                                className="rate-rv-source flex flex-wrap items-center gap-x-[12px] gap-y-[4px] text-[12.5px]"
                                data-testid={`expert-citation-row-${citation.sourceSlug}`}
                              >
                                <span className="truncate font-semibold">
                                  {citation.sourceName}
                                </span>
                                {!effectiveAutomatedBenchmarkOnly &&
                                  isCitationAutomated && (
                                    <span className="text-[11px] font-medium text-fg-secondary">
                                      ({t('automatedBenchmarkBadge')})
                                    </span>
                                  )}
                                {monthYear && (
                                  <span className="text-fg-secondary">
                                    {monthYear}
                                  </span>
                                )}
                                <StarRating
                                  value={expertScore10ToStars5(
                                    citation.normalizedScore10
                                  )}
                                  size="sm"
                                  tone="expert"
                                  className="rate-stars-expert"
                                />
                                {isCitationAutomated ? (
                                  <IntentLink
                                    href={AUTOMATED_BENCHMARK_METHODOLOGY_PATH}
                                    aria-label={`${t('automatedBenchmarkMethodologyLinkLabel')} - ${citation.sourceName}`}
                                    className="rounded-[4px] font-medium text-ink-primary no-underline hover:underline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus-ring"
                                  >
                                    {t(
                                      'automatedBenchmarkMethodologyLinkLabel'
                                    )}
                                  </IntentLink>
                                ) : (
                                  <a
                                    data-slot="link"
                                    href={citation.sourceUrl}
                                    target="_blank"
                                    rel="noopener noreferrer"
                                    aria-label={`${t('expertSourceLinkLabel')} - ${citation.sourceName}`}
                                    className="rounded-[4px] font-medium text-ink-primary no-underline hover:underline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus-ring"
                                  >
                                    {t('expertSourceLinkLabel')}
                                    <span aria-hidden="true"> ↗</span>
                                  </a>
                                )}
                              </li>
                            );
                          })}
                        </ul>
                      </details>
                    )}
                  </div>
                )}
              </div>

              {authenticityInlineBlock}
            </div>
          </div>

          <div
            className={`${styles.pb} gap-x-[16px] gap-y-[6px]`}
            data-testid="review-summary-meta-bar"
          >
            <div className="flex flex-wrap items-center gap-2">
              <Badge
                variant={
                  confidenceTier === 'high'
                    ? 'success'
                    : confidenceTier === 'medium'
                      ? 'info'
                      : confidenceTier === 'low'
                        ? 'warning'
                        : 'secondary'
                }
                title={t('bayesianConfidenceTooltip', {
                  pct: formatPlainPercent(
                    Math.round(bayesianConfidence * 100),
                    locale
                  ),
                })}
              >
                <ProductUiIcon name="barChart" aria-hidden="true" />
                {confidenceLabel} (
                {formatPercent(Math.round(bayesianConfidence * 100), locale)})
              </Badge>
              {counts.ignored > 0 && (
                <Badge
                  variant="secondary"
                  data-testid="review-filtered-spam-badge"
                >
                  <ProductUiIcon name="patchCheck" aria-hidden="true" />
                  {showLoadedScopeForIgnored
                    ? t('blockedSeedingLoadedBadge', {
                        count: counts.ignored,
                        loaded: allReviews.length,
                      })
                    : t('blockedSeedingBadge', { count: counts.ignored })}
                </Badge>
              )}
            </div>
            <p
              className="mb-0! line-clamp-3 text-[12px]! text-fg-secondary!"
              title={t(
                blendNoteKey(dualScore.blendMode, {
                  isAutomatedBenchmark: effectiveAutomatedBenchmarkOnly,
                })
              )}
            >
              {t(
                blendNoteKey(dualScore.blendMode, {
                  isAutomatedBenchmark: effectiveAutomatedBenchmarkOnly,
                })
              )}
            </p>
          </div>
        </section>
      ) : (
        <p
          className="mb-[12px]! py-2 text-[13px]! text-fg-secondary!"
          data-testid="review-summary-empty"
        >
          {t('summaryEmpty')}
        </p>
      )}

      {/* Part 2: AI Summary + Static ProductPointsBlock Parity Markup */}
      {hasAiSummarySection && (
        <div
          className={`border-b border-border-subtle py-[14px] ${styles.ai}`}
          data-testid="review-ai-summary-section"
        >
          {!hasSummaryData && authenticityInlineBlock}
          {!hasAnalyzedReviews && (
            <div className={`mb-2 ${styles.cr}`}>
              <span className="inline-flex items-center gap-[5px] font-bold text-fg-secondary">
                <ProductUiIcon name="robot" aria-hidden="true" />
                {t('authenticityCompactHeading')}
              </span>
              <Badge
                variant="secondary"
                data-testid="jreviews-authenticity-empty-badge"
              >
                {t('notAvailableShort')}
              </Badge>
              <div
                className="w-full text-[13px] text-fg-secondary"
                data-testid="jreviews-authenticity-empty-note"
              >
                {t('blendNoteInsufficientData')}
              </div>
            </div>
          )}

          {effectiveAiSummary && (
            <p
              data-testid="review-ai-verdict"
              className={`${showLegacyProsCons || pointsOverview ? 'mt-[0px]! mb-[12px]!' : 'm-[0px]!'} text-[13.5px] leading-[1.55]!`}
            >
              <strong>{t('aiSummaryPrefix')}</strong>{' '}
              {renderAnalyzerCopy(effectiveAiSummary, tAnalyzer, locale)}
            </p>
          )}

          {pointsOverview && (
            <div
              className="rate-points-block"
              data-testid="product-points-block"
              data-points-method={pointsOverview.method}
            >
              <div className="rate-points-head mb-[12px] flex flex-wrap items-center justify-between gap-x-[12px] gap-y-[6px]">
                <p
                  className="rate-points-meta rate-tabular m-[0px]! text-[12px]! text-fg-secondary!"
                  data-testid="product-points-updated"
                >
                  {formattedPointsUpdatedDate
                    ? t('pointsUpdatedWithReviews', {
                        date: formattedPointsUpdatedDate,
                        count: pointsOverview.reviewCount,
                      })
                    : t('pointsFromReviewsOnly', {
                        count: pointsOverview.reviewCount,
                      })}
                </p>
              </div>

              {pointsOverview.availableCriteria.length > 0 && (
                <div
                  className="rate-points-criteria"
                  role="group"
                  aria-label={t('pointsFilterGroupAria')}
                  data-testid="product-points-criteria"
                >
                  <button
                    type="button"
                    aria-pressed={true}
                    className="rate-points-pill"
                  >
                    {t('pointsFilterAll')}
                  </button>
                  {pointsOverview.availableCriteria.map((key) => (
                    <button
                      key={key}
                      type="button"
                      aria-pressed={false}
                      data-criterion={key}
                      className="rate-points-pill"
                    >
                      {sanitizeDisplayText(
                        resolvePointCriterionLabel(
                          key,
                          effectiveCategorySlug,
                          locale,
                          (msgKey) => t(msgKey)
                        )
                      )}
                    </button>
                  ))}
                </div>
              )}

              <div
                className={`rate-points-grid${pointsHasBothSides ? ' is-dual' : ''}`}
              >
                {pointsOverview.pros.length > 0 && (
                  <div
                    className="rate-points-col min-w-0 py-[4px]"
                    data-testid="product-points-pros"
                  >
                    <h3 className="rate-points-title is-pro mt-[0px]! mb-[8px]! text-[12px]! font-bold! tracking-[0.04em] uppercase">
                      {t('pointsProsHeading')}
                    </h3>
                    <ul className="rate-points-list is-pro m-[0px]! flex list-none flex-col gap-[6px] p-[0px]">
                      {pointsOverview.pros.map((point) => (
                        <li
                          key={point.id}
                          className="rate-points-item flex min-w-0 items-baseline gap-[8px] text-[15px] leading-[1.5] text-fg-primary"
                          data-testid="product-point-pro"
                        >
                          <span
                            className="rate-points-sign is-pro"
                            aria-hidden="true"
                          >
                            +
                          </span>
                          <span className="rate-points-body">
                            <ContentText
                              text={sanitizeDisplayText(point.label)}
                              locale={locale}
                            />{' '}
                            <span className="rate-points-count rate-tabular whitespace-nowrap text-[12px] text-fg-secondary">
                              {t('pointsMentionCount', {
                                count:
                                  safePositiveInt(point.reviewerCount) ?? 1,
                              })}
                            </span>
                          </span>
                        </li>
                      ))}
                    </ul>
                  </div>
                )}

                {pointsOverview.cons.length > 0 && (
                  <div
                    className="rate-points-col min-w-0 py-[4px]"
                    data-testid="product-points-cons"
                  >
                    <h3 className="rate-points-title is-con mt-[0px]! mb-[8px]! text-[12px]! font-bold! tracking-[0.04em] uppercase">
                      {t('pointsConsHeading')}
                    </h3>
                    <ul className="rate-points-list is-con m-[0px]! flex list-none flex-col gap-[6px] p-[0px]">
                      {pointsOverview.cons.map((point) => (
                        <li
                          key={point.id}
                          className="rate-points-item flex min-w-0 items-baseline gap-[8px] text-[15px] leading-[1.5] text-fg-primary"
                          data-testid="product-point-con"
                        >
                          <span
                            className="rate-points-sign is-con"
                            aria-hidden="true"
                          >
                            {MINUS_SIGN}
                          </span>
                          <span className="rate-points-body">
                            <ContentText
                              text={sanitizeDisplayText(point.label)}
                              locale={locale}
                            />{' '}
                            <span className="rate-points-count rate-tabular whitespace-nowrap text-[12px] text-fg-secondary">
                              {t('pointsMentionCount', {
                                count:
                                  safePositiveInt(point.reviewerCount) ?? 1,
                              })}
                            </span>
                          </span>
                        </li>
                      ))}
                    </ul>
                  </div>
                )}
              </div>

              {pointsOverview.availableCriteria.length > 0 && (
                <p className="rate-points-hint mt-[12px]! mb-[0px]! text-[12px]! text-fg-secondary!">
                  {t('pointsCriterionHint')}
                </p>
              )}
            </div>
          )}

          {showLegacyProsCons && (
            <div className="rate-points-grid is-dual border-t border-border-subtle pt-[12px]">
              <div className="rate-points-col min-w-0">
                <div
                  className={`${styles.cpct} ${styles.cpcp} mb-[6px] text-xs`}
                >
                  {t('prosHeading')}
                </div>
                {effectivePros.length === 0 ? (
                  <div className="text-[13px] text-fg-secondary">
                    {t('prosEmpty')}
                  </div>
                ) : (
                  <ul
                    className={`list-none ${styles.cpcl} gap-[6px] text-[13px] leading-[1.45] text-fg-primary`}
                  >
                    {effectivePros.map((pro, idx) => (
                      <li key={idx} className={styles.cpci}>
                        <span
                          className="rate-verdict-sign is-pro"
                          aria-hidden="true"
                        >
                          +
                        </span>
                        <span className="min-w-0 flex-1">
                          {renderAnalyzerCopy(pro, tAnalyzer, locale)}
                        </span>
                      </li>
                    ))}
                  </ul>
                )}
              </div>
              <div className="rate-points-col min-w-0">
                <div
                  className={`${styles.cpct} ${styles.cpcc} mb-[6px] text-xs`}
                >
                  {t('consHeading')}
                </div>
                {effectiveCons.length === 0 ? (
                  <div className="text-[13px] text-fg-secondary">
                    {t('consEmpty')}
                  </div>
                ) : (
                  <ul
                    className={`list-none ${styles.cpcl} gap-[6px] text-[13px] leading-[1.45] text-fg-primary`}
                  >
                    {effectiveCons.map((con, idx) => (
                      <li key={idx} className={styles.cpci}>
                        <span
                          className="rate-verdict-sign is-con"
                          aria-hidden="true"
                        >
                          {MINUS_SIGN}
                        </span>
                        <span className="min-w-0 flex-1">
                          {renderAnalyzerCopy(con, tAnalyzer, locale)}
                        </span>
                      </li>
                    ))}
                  </ul>
                )}
              </div>
            </div>
          )}
        </div>
      )}

      {starAnomaly.isAnomalous && (
        <div
          className="mt-[12px] flex items-center gap-[8px] rounded-[12px] border-[1px] border-solid border-status-warn-fg/35 bg-status-warn-bg px-[12px] py-[8px] text-[13px] text-status-warn-fg"
          data-testid="star-distribution-anomaly-alert"
        >
          <ProductUiIcon
            name="exclamationTriangle"
            aria-hidden="true"
            className="shrink-0"
          />
          <span>
            {t('starAnomalyWarning', {
              fiveStarPct: formatPlainPercent(
                starAnomaly.fiveStarRatioPct,
                locale
              ),
              lowEffortPct: formatPlainPercent(
                starAnomaly.lowEffortOrSeedingRatioPct,
                locale
              ),
            })}
          </span>
        </div>
      )}

      {/* Part 3: Filter Bar */}
      <div
        className="flex flex-col gap-[10px] pt-[14px] pb-[12px]"
        data-testid="reviews-filter-bar"
      >
        <div className={styles.cr}>
          {counts.expert > 0 && (
            <div
              className={styles.tg}
              role="group"
              aria-label={t('filterGroupAria')}
            >
              <button
                type="button"
                className={`${styles.tb} ${styles.tba}`}
                aria-pressed={true}
                data-facade-tab-index="0"
              >
                {t('tabAll', { count: counts.all })}
              </button>
              <button
                type="button"
                className={styles.tb}
                aria-pressed={false}
                data-facade-tab-index="1"
              >
                {t('tabAuthentic', { count: counts.authenticLoaded })}
              </button>
              <button
                type="button"
                className={styles.tb}
                aria-pressed={false}
                data-facade-tab-index="2"
              >
                {t('tabExpert', { count: counts.expert })}
              </button>
            </div>
          )}

          <div className={styles.sr}>
            <input
              type="search"
              defaultValue=""
              placeholder={t('searchReviewsPlaceholder')}
              className={`${styles.si} border-[1px] border-solid border-[var(--rate-input-border)] focus-visible:outline-2 focus-visible:outline-focus-ring`}
              aria-label={t('searchReviewsAria')}
            />
            <Select
              id="review-sort-select"
              size="sm"
              defaultValue="weight_desc"
              aria-label={t('sortByLabel')}
              className={`w-auto ${styles.ss}`}
            >
              <option value="weight_desc">{t('sortMostHelpful')}</option>
              <option value="newest">{t('sortNewest')}</option>
              <option value="rating_desc">{t('sortRatingDesc')}</option>
              <option value="rating_asc">{t('sortRatingAsc')}</option>
            </Select>
          </div>
        </div>

        <div className={styles.cr}>
          {mostMentionedChips.length > 0 && (
            <div
              className={styles.mr}
              role="group"
              aria-label={t('mostMentionedGroupAria')}
              data-testid="reviews-most-mentioned"
            >
              <span
                className={`${styles.ml} text-xs font-bold text-fg-secondary`}
              >
                {t('mostMentionedLabel')}
              </span>
              {mostMentionedChips.map((chip, chipIdx) => (
                <button
                  key={chip.keyword}
                  type="button"
                  aria-pressed={false}
                  className={styles.mc}
                  data-facade-chip-index={String(chipIdx)}
                >
                  {chip.label}
                  {typeof chip.count === 'number' && chip.count > 0
                    ? ` (${formatNumber(chip.count, locale)})`
                    : ''}
                </button>
              ))}
            </div>
          )}

          <div className={styles.sf}>
            <div
              className={styles.sf}
              role="group"
              aria-label={t('starFilterAll')}
            >
              {(
                [
                  { id: 'all', label: t('starFilterAll') },
                  { id: 5, label: '5 ★' },
                  { id: 4, label: '4 ★' },
                  { id: 3, label: '3 ★' },
                  { id: 2, label: '2 ★' },
                  { id: 1, label: '1 ★' },
                ] as const
              ).map((tier, tierIdx) => (
                <button
                  key={String(tier.id)}
                  type="button"
                  className={`${styles.sp}${tier.id === 'all' ? ` ${styles.spa}` : ''}`}
                  aria-pressed={tier.id === 'all'}
                  data-facade-star-index={String(tierIdx)}
                >
                  {tier.label}
                </button>
              ))}
            </div>
          </div>
        </div>

        {activeNextCursor && (
          <p
            className="mb-[0px]! text-[12.5px]! text-fg-secondary!"
            data-testid="reviews-loaded-scope-note"
          >
            {activeKnownTotalCount != null &&
            activeKnownTotalCount > allReviews.length
              ? t('loadedReviewsScopeWithTotal', {
                  loaded: formatPlainNumber(allReviews.length, locale),
                  total: formatPlainNumber(activeKnownTotalCount, locale),
                })
              : t('loadedReviewsScope', {
                  loaded: formatPlainNumber(allReviews.length, locale),
                })}
          </p>
        )}
      </div>

      {/* Part 4: Structured Review Cards List (initial 6 cards) */}
      {filteredAndSortedReviews.length === 0 ? (
        <div className="rounded-[14px] bg-elevated py-[40px] text-center">
          <p className="mb-[0px]! text-[14px]! text-fg-secondary!">
            {t('noMatchingReviews')}
          </p>
        </div>
      ) : (
        <PhoneCollapsible
          className="grid grid-cols-1 gap-[12px] md:grid-cols-2"
          showMoreLabel={t('reviewsShowMore', {
            count: Math.max(0, paginatedReviews.length - 3),
          })}
          showLessLabel={t('reviewsShowLess')}
          collapsible={paginatedReviews.length > 3}
        >
          {paginatedReviews.map((rev, cardIdx) => {
            const flagMeta =
              getOwnValue(flagMetaMap, reviewBadgeKind(rev)) ??
              flagMetaMap.authentic;
            const assessment =
              rev.trust_assessment ?? evaluateReviewTrustAssessment(rev);
            const sponsorshipKey = sponsorshipBadgeKey(assessment.independence);
            const weightCopy = weightExplanationCopy(
              assessment.breakdown,
              locale
            );
            const weightExplanation =
              'key' in weightCopy
                ? t(weightCopy.key, weightCopy.values)
                : weightCopy.text;
            const isZeroWeight =
              !rev.include_in_rating || rev.helpfulness_weight <= 0;
            const tier = shownReviewTier(rev);
            const tierKey = reviewTierBadgeKey(tier);
            const createdAtIso = sanitizeReviewTimestamp(rev.created_at);
            const createdAtDate = createdAtIso
              ? formatDate(createdAtIso, locale, {
                  timeZone: 'Asia/Ho_Chi_Minh',
                })
              : null;
            const editedAtIso = sanitizeReviewTimestamp(rev.edited_at);
            const sellerReply = sanitizeSellerReply(rev.seller_reply);
            const sellerReplyAtIso = sellerReply
              ? sanitizeReviewTimestamp(rev.seller_reply_at)
              : null;
            const sellerReplyDate = sellerReplyAtIso
              ? formatDate(sellerReplyAtIso, locale, {
                  timeZone: 'Asia/Ho_Chi_Minh',
                })
              : null;
            const revProsCons = extractProsCons(rev);
            const hasRevProsCons =
              revProsCons.pros.length > 0 || revProsCons.cons.length > 0;
            const normalizedRevCriteria = normalizeCriteriaRatings(
              effectiveCategorySlug,
              rev.criteria_ratings,
              rev.criteria_version
            );
            const reviewCriteriaMeta = getVersionedRatingCriteria(
              effectiveCategorySlug,
              rev.criteria_version
            ).map((c) => ({
              key: c.key,
              label: getRatingCriterionLabel(c, locale),
            }));
            const reviewCriterionBadges: Array<{
              key: RatingCriterionKey;
              label: string;
              score: number;
            }> = [];
            const seenBadgeKeys = new Set<RatingCriterionKey>();
            for (const crit of reviewCriteriaMeta) {
              const val = normalizedRevCriteria[crit.key];
              if (val != null) {
                reviewCriterionBadges.push({
                  key: crit.key,
                  label: crit.label,
                  score: val,
                });
                seenBadgeKeys.add(crit.key);
              }
            }
            for (const extraKey of RATING_CRITERION_KEYS) {
              if (seenBadgeKeys.has(extraKey)) continue;
              const val = normalizedRevCriteria[extraKey];
              if (val != null) {
                const msgKey = pointCriterionMessageKey(extraKey);
                reviewCriterionBadges.push({
                  key: extraKey,
                  label:
                    msgKey && t.has(msgKey)
                      ? t(msgKey)
                      : resolvePointCriterionLabel(
                          extraKey,
                          effectiveCategorySlug,
                          locale
                        ) || extraKey,
                  score: val,
                });
              }
            }
            const safeImages = sanitizeReviewImages(rev.images);
            const photoAuthorLabel =
              rev.author_name.trim() || t('roleBuyerBadge');

            return (
              <Card
                key={rev.id}
                data-testid="review-card"
                tone="surface"
                className={`${styles.cd} shadow-sm`}
              >
                <div className={styles.cbd}>
                  {/* Card Part 1: Header */}
                  <div className={styles.chd}>
                    <div className={styles.cau}>
                      <span
                        className="font-semibold text-fg-primary"
                        lang={contentLang(rev.author_name, locale)}
                      >
                        {rev.author_name}
                      </span>
                      {rev.reviewer_type === 'expert' ? (
                        <Badge variant="warning">{t('roleExpertBadge')}</Badge>
                      ) : (
                        <Badge variant="secondary">{t('roleBuyerBadge')}</Badge>
                      )}
                      {createdAtDate && (
                        <span className={styles.cdt}>{createdAtDate}</span>
                      )}
                      {sponsorshipKey && (
                        <Badge variant="warning">
                          <ProductUiIcon name="megaphone" aria-hidden="true" />
                          {t(sponsorshipKey)}
                        </Badge>
                      )}
                      {assessment.routesTo === 'merchant' && (
                        <Badge variant="info">
                          {t('routedToMerchantBadge')}
                        </Badge>
                      )}
                    </div>
                    <StarRating
                      value={Math.max(1, Math.min(5, rev.rating_star))}
                      tone={rev.reviewer_type === 'expert' ? 'expert' : 'auto'}
                      size="sm"
                    />
                  </div>

                  {/* Second Row: Flag Category Badge + Weight Badge (no edit/delete in signed-out SSR) */}
                  <div className="flex flex-wrap items-center gap-2">
                    <Badge
                      variant={flagMeta.variant}
                      title={flagMeta.description}
                    >
                      {flagMeta.label}
                    </Badge>
                    <Badge
                      variant={
                        isZeroWeight
                          ? 'secondary'
                          : rev.helpfulness_weight > 1
                            ? 'brand'
                            : 'outline'
                      }
                      className="rate-tabular"
                      title={t('ratingWeightTitle')}
                      data-testid="review-rating-weight"
                    >
                      {t('ratingWeightBadge', {
                        weight: formatDecimal(
                          rev.helpfulness_weight,
                          locale,
                          2
                        ),
                      })}
                    </Badge>
                    {tierKey && (
                      <Badge
                        variant={tier === 'excellent' ? 'brand' : 'default'}
                        title={t('valueTierTitle')}
                        data-testid="review-value-tier"
                      >
                        {tier === 'excellent' ? (
                          <ProductUiIcon name="award" aria-hidden="true" />
                        ) : (
                          <ProductUiIcon
                            name="patchCheck"
                            aria-hidden="true"
                            className="text-ink-success"
                          />
                        )}
                        {t(tierKey)}
                      </Badge>
                    )}
                    {editedAtIso && (
                      <Badge
                        variant="secondary"
                        title={t('editedAtTitle', {
                          date: formatDate(editedAtIso, locale, {
                            timeZone: 'Asia/Ho_Chi_Minh',
                          }),
                        })}
                        data-testid="review-edited-badge"
                      >
                        {t('editedBadge')}
                      </Badge>
                    )}
                  </div>

                  {rev.variation && (
                    <div className="text-fg-secondary">
                      {t.rich('variationPrefix', {
                        variation: rev.variation,
                        value: (chunks) => (
                          <span lang={contentLang(rev.variation, locale)}>
                            {chunks}
                          </span>
                        ),
                      })}
                    </div>
                  )}

                  {/* Card Part 2: Body */}
                  <p
                    className="mb-0! leading-normal! whitespace-pre-line text-fg-primary!"
                    lang={contentLang(rev.comment, locale)}
                  >
                    {rev.comment || t('emptyCommentPlaceholder')}
                  </p>

                  {safeImages.length > 0 && (
                    <div
                      className="rate-review-photos flex flex-wrap gap-2"
                      role="group"
                      aria-label={t('reviewPhotosAria')}
                      data-testid="review-photo-strip"
                    >
                      {safeImages.map((url, idx) => (
                        <a
                          key={url}
                          href={url}
                          target="_blank"
                          rel="noopener noreferrer"
                          className="rate-review-photo-thumb"
                        >
                          <img
                            src={url}
                            alt={t('reviewPhotoAlt', {
                              index: idx + 1,
                              author: photoAuthorLabel,
                            })}
                            width={64}
                            height={64}
                            loading="lazy"
                            decoding="async"
                            referrerPolicy="no-referrer"
                          />
                        </a>
                      ))}
                    </div>
                  )}

                  {/* Card Part 3: Multi-Line Pros & Cons */}
                  {hasRevProsCons && (
                    <div
                      className={`grid grid-cols-1 sm:grid-cols-2 ${styles.cpc}`}
                      data-testid="review-card-pros-cons"
                    >
                      {revProsCons.pros.length > 0 && (
                        <div>
                          <div className={`${styles.cpct} ${styles.cpcp}`}>
                            {t('pointsProsHeading')}
                          </div>
                          <ul className={`list-none ${styles.cpcl}`}>
                            {revProsCons.pros.map((pro, idx) => (
                              <li key={idx} className={styles.cpci}>
                                <span
                                  className={styles.cplus}
                                  aria-hidden="true"
                                >
                                  +
                                </span>
                                <span lang={contentLang(pro, locale)}>
                                  {pro}
                                </span>
                              </li>
                            ))}
                          </ul>
                        </div>
                      )}
                      {revProsCons.cons.length > 0 && (
                        <div>
                          <div className={`${styles.cpct} ${styles.cpcc}`}>
                            {t('pointsConsHeading')}
                          </div>
                          <ul className={`list-none ${styles.cpcl}`}>
                            {revProsCons.cons.map((con, idx) => (
                              <li key={idx} className={styles.cpci}>
                                <span
                                  className={styles.cmin}
                                  aria-hidden="true"
                                >
                                  -
                                </span>
                                <span lang={contentLang(con, locale)}>
                                  {con}
                                </span>
                              </li>
                            ))}
                          </ul>
                        </div>
                      )}
                    </div>
                  )}

                  {/* Card Part 4: Criteria Strip */}
                  {reviewCriterionBadges.length > 0 && (
                    <div className="rate-rv-inline-crit">
                      {reviewCriterionBadges.map((badge) => (
                        <span
                          key={badge.key}
                          data-testid={`review-criterion-badge-${badge.key}`}
                          className="rate-rv-inline-item"
                        >
                          <span className="rate-rv-inline-label">
                            {badge.label}
                          </span>
                          <StarRating
                            variant="single"
                            value={badge.score}
                            size="sm"
                          />
                        </span>
                      ))}
                    </div>
                  )}

                  {/* Verified Seller Reply */}
                  {sellerReply && (
                    <Card
                      tone="elevated"
                      className="px-[12px] py-[8px]"
                      data-testid="review-seller-reply"
                    >
                      <div className="mb-[4px] flex flex-wrap items-center justify-between gap-2 font-semibold text-ink-primary">
                        <span className="inline-flex items-center gap-1">
                          <ProductUiIcon name="patchCheck" aria-hidden="true" />
                          {t('sellerReplyHeading')}
                        </span>
                        {sellerReplyDate && (
                          <span
                            className="text-[12px] font-normal text-fg-secondary"
                            data-testid="review-seller-reply-date"
                          >
                            {sellerReplyDate}
                          </span>
                        )}
                      </div>
                      <p
                        className="mb-0! leading-normal! whitespace-pre-line text-fg-primary!"
                        lang={contentLang(sellerReply, locale)}
                      >
                        {sellerReply}
                      </p>
                    </Card>
                  )}

                  {/* AI Flag Reason Transparency Note */}
                  {rev.reason && (
                    <Card tone="elevated" className="p-[8px] text-fg-secondary">
                      <strong>{t('aiReasonPrefix')}</strong>{' '}
                      {renderAnalyzerCopy(rev.reason, tAnalyzer, locale)}
                    </Card>
                  )}

                  <details className="text-fg-secondary">
                    <summary>{t('weightWhySummary')}</summary>
                    <p
                      className="mt-[4px]! mb-0! text-fg-secondary!"
                      data-testid="review-6axis-breakdown"
                    >
                      {t('trustModelBadge', {
                        explanation: weightExplanation,
                      })}
                    </p>
                  </details>
                </div>

                {/* Bottom Row: Vote Bar */}
                <div className={styles.cf}>
                  <span className="text-[13px] text-fg-secondary">
                    {t('isHelpfulPrompt')}
                  </span>
                  <div className={styles.va}>
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      aria-pressed={false}
                      title={t('upvoteTitle')}
                      data-facade-card-index={String(cardIdx)}
                      data-facade-vote="up"
                    >
                      <ProductUiIcon name="handThumbsUp" aria-hidden="true" />
                      <span className="sr-only">
                        {t('upvoteBtnLabel', { count: rev.upvotes })}
                      </span>{' '}
                      <span aria-hidden="true">{rev.upvotes}</span>
                    </Button>
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      aria-pressed={false}
                      title={t('downvoteTitle')}
                      data-facade-card-index={String(cardIdx)}
                      data-facade-vote="down"
                    >
                      <ProductUiIcon name="handThumbsDown" aria-hidden="true" />
                      <span className="sr-only">
                        {t('downvoteTitle')} ({rev.downvotes})
                      </span>{' '}
                      <span aria-hidden="true">{rev.downvotes}</span>
                    </Button>
                    <Button
                      type="button"
                      variant="outline-primary"
                      size="sm"
                      aria-pressed={false}
                      aria-haspopup="dialog"
                      aria-expanded={false}
                      title={t('reportTitle')}
                      data-facade-card-index={String(cardIdx)}
                      data-facade-vote="report"
                    >
                      <ProductUiIcon name="flag" aria-hidden="true" />
                      <span className="sr-only">
                        {t('reportBtnLabel', { count: rev.report_count })}
                      </span>{' '}
                      <span aria-hidden="true">{rev.report_count}</span>
                    </Button>
                  </div>
                </div>
              </Card>
            );
          })}
        </PhoneCollapsible>
      )}

      {/* Part 5: Pagination Controls + Cursor Load-More */}
      {(totalPages > 1 || activeNextCursor) && (
        <div
          className={`${styles.pb} gap-[10px]`}
          data-testid="reviews-pagination"
        >
          <nav
            className="inline-flex flex-wrap items-center gap-1"
            aria-label={t('paginationAria')}
          >
            <button
              type="button"
              className={styles.pg}
              disabled={true}
              aria-label={t('paginationPrev')}
              data-facade-page-action="prev"
            >
              ←
            </button>
            {paginationItems.map((item, idx) =>
              item === 'ellipsis' ? (
                <span
                  key={`ellipsis-${idx}`}
                  className="px-[4px] text-xs text-fg-muted"
                  aria-hidden="true"
                >
                  ...
                </span>
              ) : (
                <button
                  key={item}
                  type="button"
                  className={`${styles.pg}${item === safePage ? ` ${styles.pga}` : ''}`}
                  aria-label={t('paginationPageAria', { page: item })}
                  aria-current={item === safePage ? 'page' : undefined}
                  data-facade-page-num={String(item)}
                >
                  {item}
                </button>
              )
            )}
            <button
              type="button"
              className={styles.pg}
              disabled={safePage >= totalPages && !activeNextCursor}
              aria-label={t('paginationNext')}
              data-facade-page-action="next"
            >
              →
            </button>
          </nav>

          <div className="flex flex-wrap items-center gap-2">
            {filteredAndSortedReviews.length > 0 && (
              <span className="text-xs text-fg-secondary">
                {t('paginationStatus', {
                  from: formatPlainNumber(pageStartIndex + 1, locale),
                  to: formatPlainNumber(
                    Math.min(
                      pageStartIndex + paginatedReviews.length,
                      filteredAndSortedReviews.length
                    ),
                    locale
                  ),
                  total: formatPlainNumber(
                    filteredAndSortedReviews.length,
                    locale
                  ),
                })}
              </span>
            )}
            {activeNextCursor && (
              <Button
                type="button"
                variant="outline"
                size="sm"
                className="min-h-11 sm:min-h-9"
                data-testid="load-more-reviews-btn"
              >
                {activeKnownTotalCount != null &&
                activeKnownTotalCount > allReviews.length
                  ? t('loadMoreReviewsRemainingBtn', {
                      remaining: activeKnownTotalCount - allReviews.length,
                    })
                  : t('loadMoreReviewsBtn')}
              </Button>
            )}
          </div>
        </div>
      )}
    </Card>
  );
}
