'use client';

import React, {
  Suspense,
  useEffect,
  useId,
  useMemo,
  useOptimistic,
  useRef,
  useState,
  useTransition,
} from 'react';
import { useLocale, useTranslations } from 'next-intl';
import ExportMenu from '@/components/elementary/ExportMenu';
import { IntentLink } from '@/components/elementary/IntentLink';
import PhoneCollapsible from '@/components/product/PhoneCollapsible';
import StarRating from '@/components/elementary/StarRating';
import { Badge, type BadgeProps } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card } from '@/components/ui/card';
import { Input } from '@/components/ui/input';
import { Select } from '@/components/ui/select';
import { trimOuterChars } from '@/lib/string-trim';
import { ProductUiIcon } from '@/components/product/ProductUiIcon';
import { contentLang } from '@/lib/content-lang';
import { cancelUnreadResponseBody } from '@/lib/fetch-response';
import { computeJReviewsUserScores } from '@/lib/jreviews-user-score';
import {
  computeAuthenticSummaryState,
  isCountedAuthenticBuyerReview,
  reconcileReviewAuthenticDelta,
  sumAuthenticDeltas,
} from './review-summary-counts';
import { escapeCsvCell } from '@/lib/csv-safe';
import {
  addReviewStarCounts,
  computeCombinedDualScore,
  computeJReviewsWeight,
  computeReviewStarCounts,
  computeWilsonLowerBound,
  detectStarDistributionAnomaly,
  evaluateReviewTrustAssessment,
  resolveReviewExpertRating5 as resolveCompareExpertRating5,
  sanitizeReviewImages,
  type ReviewItem,
  type ReviewReportReason,
  type ReviewStarCounts,
  type ReviewStarTier,
} from '@/lib/review-scoring';
import type { ReviewAnalysisSummary } from '@/lib/rate-domain';
import type { CanonicalCategorySlug } from '@/lib/rate-domain-core';
import {
  RADAR_CSV_HEADERS,
  radarCsvCells,
  radarExportFields,
  radarMarkdownCell,
  type RadarSignal,
} from '@/lib/deal-radar-format';
import {
  getBrowserAccessToken,
  jsonWriteHeaders,
} from '@/lib/auth/access-token';
import {
  blendNoteKey,
  buildReviewSignInHref,
  buildReviewVoteRequestBody,
  isFilteredOutReview,
  mergeEditedReview,
  mergeLoadedReviews,
  reviewBadgeKind,
  sanitizeReviewTimestamp,
  sanitizeSellerReply,
  sponsorshipBadgeKey,
  submitErrorKey,
  weightExplanationCopy,
  type ReviewBadgeKind,
} from '@/lib/review-display';
import AnalyzerText, { analyzerText } from './AnalyzerText';
import ProductPointsBlock from './ProductPointsBlock';
import { isReviewFormV2Enabled } from '@/lib/review-form-v2';
import {
  mapLegacyPointCriterionKey,
  pointCriterionMessageKey,
  resolvePointCriterionLabel,
  selectProductPoints,
  type StoredProductPointRow,
} from '@/lib/product-points-display';
import {
  RATING_CRITERION_KEYS,
  getRatingCriteria,
  getRatingCriterionLabel,
  hasRatingCriteria,
  type RatingCriterionKey,
} from '@repo/shared-data/rules';
import {
  hasSessionCookie,
  isReviewId,
  MY_REVIEW_IDS_MAX_IDS,
  MY_REVIEW_VALUES_MAX_IDS,
  parseMyReviewValue,
  compareByQuality,
  reviewTierBadgeKey,
  reviewValueGapKey,
  shownReviewTier,
  shownReviewValueGaps,
  type MyReviewValue,
} from '@/lib/review-value-display';
import {
  formatDate,
  formatDecimal,
  formatNumber,
  formatPercent,
  formatPlainNumber,
  formatPlainPercent,
} from '@/lib/locale-format';
import {
  displayRating,
  expertScore10ToStars5,
  formatRatingValue,
  roundScore,
} from '@/lib/rating-display';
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
import {
  deleteOwnRecordKey,
  getOwnRecordValue,
  isSafeRecordKey,
  parseStoredLocalReviews,
  parseStoredUserVotes,
  type StoredVoteChoice,
} from './review-client-storage';
import styles from './JReviewsSection.module.css';

export const REVIEWS_PER_PAGE = 6;

export interface ReviewMostMentionedChip {
  keyword: string;
  label: string;
  count?: number;
}

/**
 * Extracts trimmed, non-empty, case-insensitive-deduped pros and cons lines
 * from a review's top-level `writer_pros`/`writer_cons` and nested
 * `writer_criterion_points[*].{pros,cons}` (DOS/Rate#3438).
 */
export function extractReviewProsCons(rev: ReviewItem): {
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
    const cleaned = raw
      .replace(JREVIEWS_CONTROL_CHARS_RE, ' ')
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

/**
 * Derives up to `maxChips` Trustpilot-style clickable "Most mentioned" keyword
 * chips from top `productPoints` or localized category criteria labels.
 */
export function buildMostMentionedChips({
  productPoints,
  criteriaLabels,
  maxChips = 6,
}: {
  productPoints?: readonly StoredProductPointRow[] | null;
  criteriaLabels: ReadonlyArray<{ key: string; label: string }>;
  maxChips?: number;
}): ReviewMostMentionedChip[] {
  const chips: ReviewMostMentionedChip[] = [];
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

/** Builds a compact numbered pagination sequence with ellipsis gaps. */
export function buildPaginationItems(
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

type VoteChoice = StoredVoteChoice;
type FilterTab = 'all' | 'authentic' | 'expert';
export type ReviewSortMode =
  'weight_desc' | 'newest' | 'rating_desc' | 'rating_asc';
type SortMode = ReviewSortMode;

/**
 * Orders filtered reviews for display. Under the default `weight_desc` sort,
 * reviews owned by the signed-in or active-session writer (`myReviewIds` /
 * `sessionOwnedReviewIds`) pin to the top so a newly submitted `unanalyzed`
 * community review (`helpfulness_weight = 0`) stays visible on page 1 instead
 * of sinking behind crawled reviews while awaiting moderation (#4176).
 */
export function orderFilteredReviewsForDisplay(
  reviews: readonly ReviewItem[],
  options: {
    sortMode: ReviewSortMode;
    myReviewIds?: ReadonlySet<string>;
    sessionOwnedReviewIds?: ReadonlySet<string>;
  }
): ReviewItem[] {
  const { sortMode, myReviewIds, sessionOwnedReviewIds } = options;
  const normalizedOwnedIds = new Set<string>();
  if (myReviewIds) {
    for (const id of myReviewIds) {
      if (typeof id === 'string' && id) {
        normalizedOwnedIds.add(id.toLowerCase());
      }
    }
  }
  if (sessionOwnedReviewIds) {
    for (const id of sessionOwnedReviewIds) {
      if (typeof id === 'string' && id) {
        normalizedOwnedIds.add(id.toLowerCase());
      }
    }
  }
  const isOwnedId = (rawId: unknown): boolean => {
    if (typeof rawId !== 'string' || !rawId || normalizedOwnedIds.size === 0) {
      return false;
    }
    return normalizedOwnedIds.has(rawId.toLowerCase());
  };
  return [...reviews].sort((a, b) => {
    if (sortMode === 'weight_desc') {
      const aOwned = isOwnedId(a.id);
      const bOwned = isOwnedId(b.id);
      if (aOwned !== bOwned) {
        return aOwned ? -1 : 1;
      }
      // The public quality tier leads (DOS/Rate#1547, D7).
      return compareByQuality(a, b, computeWilsonLowerBound);
    }
    if (sortMode === 'rating_desc') {
      return b.rating_star - a.rating_star;
    }
    if (sortMode === 'rating_asc') {
      return a.rating_star - b.rating_star;
    }
    return (
      new Date(b.created_at || 0).getTime() -
      new Date(a.created_at || 0).getTime()
    );
  });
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
type StarFilter = 'all' | ReviewStarTier;

interface StarSliceState {
  reviews: ReviewItem[];
  nextCursor: string | null;
  totalCount: number | null;
  loaded: boolean;
}

const STAR_TIERS_DESC: readonly ReviewStarTier[] = [5, 4, 3, 2, 1];

export interface JReviewsSectionProps {
  masterProductId?: string;
  /** Shows only this category's criteria: no screen for earbuds. */
  categorySlug?: CanonicalCategorySlug | 'services';
  /**
   * The category review form v2 rates (the product's category row, as the
   * v2 RPC reads it); null when it has none. Only read with v2 on.
   */
  reviewCategorySlug?: string | null;
  productSlug?: string;
  productName: string;
  averageRating: number;
  userRatingWeighted: number | null;
  /** Genuine stored `master_products.user_rating_weighted` (0-5) for the summary tooltip, distinct from Bayesian `ratingScore` fallback. */
  storedUserRatingWeighted?: number | null;
  /** The stored rating the page headline shows (D3), when there is one. */
  ratingScore?: number | null;
  expertRating: number | null;
  expertReviewSummary?: string | null;
  expertCitations?: readonly ExpertCitationItem[];
  /** True when the score comes strictly from Rate's automated benchmark (DOS/Rate#4170). */
  isAutomatedBenchmarkOnly?: boolean;
  /** Raw 0-10 objective benchmark criteria scores (`master_products.expert_criteria_scores`, converted via `/ 2` inside JReviews) for automated-benchmark-only items (DOS/Rate#4175). */
  expertCriteriaScores?: Record<string, unknown> | null;
  /** Stored community criterion aggregates (`product.criteria_scores`) used when review pagination omits older pages (DOS/Rate#4175). */
  communityCriteriaScores?: Record<string, unknown> | null;
  authenticReviewCount: number;
  /**
   * False when `authenticReviewCount` is a first-page fallback rather than the
   * stored Item-level `master_products.authentic_review_count` (defaults to true).
   */
  authenticReviewCountIsStored?: boolean;
  ignoredReviewCount: number;
  /**
   * True when `ignoredReviewCount` is a true server-side total across all
   * reviews (not derived only from the loaded `reviews` slice).
   */
  ignoredReviewCountIsTotal?: boolean;
  /**
   * True when this product belongs to a multi-variant Item so the stored
   * Item-level `authenticReviewCount` spans all variants.
   */
  hasMultipleVariants?: boolean;
  /**
   * True when positive social review data exists for this Item (e.g.
   * `socialSummary.social_review_count > 0`).
   */
  hasSocialReviews?: boolean;
  reviews: ReviewItem[];
  /** DB-wide 1-5 star breakdown; falls back to `reviews` when omitted. */
  starCounts?: ReviewStarCounts;
  initialNextCursor?: string | null;
  totalReviewCount?: number;
  summary: ReviewAnalysisSummary;
  productPoints?: readonly StoredProductPointRow[];
  productPointsReviewCount?: number;
  radarSignal?: RadarSignal | null;
  defaultWriteFormOpen?: boolean;
  /** SSR/unit-test fixture override to render the report dialog open. */
  defaultReportReviewId?: string | null;
  /** SSR/unit-test fixture override for owned community review IDs. */
  initialMyReviewIds?: readonly string[];
  /**
   * Forces ReviewFormV2 (which writes via `submit_community_review_v2` /
   * `reviews.item_id`) for listing-less, place, and organization items even
   * when `NEXT_PUBLIC_RATE_REVIEW_FORM_V2` is not globally enabled (#2082).
   */
  useReviewFormV2?: boolean;
}

const LEGACY_WRITE_CRITERIA_KEYS = [
  { key: 'screen', labelKey: 'criteriaScreen' },
  { key: 'performance', labelKey: 'criteriaPerformance' },
  { key: 'camera', labelKey: 'criteriaCamera' },
  { key: 'battery', labelKey: 'criteriaBattery' },
  { key: 'value', labelKey: 'criteriaValue' },
] as const;

const LEGACY_V1_CRITERION_KEYS = [
  'screen',
  'performance',
  'camera',
  'battery',
  'value',
] as const;
const LEGACY_V1_KEY_SET = new Set<string>(LEGACY_V1_CRITERION_KEYS);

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
  return Object.prototype.hasOwnProperty.call(record, key)
    ? record[key]
    : undefined;
}

/**
 * The criteria list a review was written with. `getRatingCriteria` takes only
 * a category on this branch; once it takes the review's `criteria_version`
 * (DOS/Rate#2071) the version passed here selects the list, so an old review
 * keeps its own criterion labels. A one-parameter function is assignable to
 * this type, so nothing else changes until then.
 */
const getVersionedRatingCriteria: (
  categorySlug: string | null | undefined,
  criteriaVersion?: number | null
) => ReturnType<typeof getRatingCriteria> = getRatingCriteria;

function normalizeCategorySlug(
  value: string | null | undefined
): string | null {
  if (typeof value !== 'string') return null;
  const cleaned = value
    .replace(JREVIEWS_CONTROL_CHARS_RE, '')
    .trim()
    .toLowerCase();
  return cleaned || null;
}

/**
 * Normalizes a review's stored `criteria_ratings` for a product category:
 * - Canonical `getRatingCriteria(categorySlug, criteriaVersion)` keys take
 *   precedence, so a review keeps the list it was written with.
 * - Legacy v1 keys (`screen`, `performance`, `camera`, `battery`, `value`) map
 *   via `mapLegacyPointCriterionKey` only when the target canonical key is not
 *   already rated on the same review (never double-counting) and are dropped
 *   when the category has no counterpart (e.g. `camera` on smartwatches).
 * - Any additional valid `RatingCriterionKey` present on the review is kept so
 *   individual review cards can render extra rated criteria.
 */
export function normalizeReviewCriteriaRatings(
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

const STORAGE_KEY = 'rate_review_votes_v1';
const LOCAL_REVIEWS_PREFIX = 'rate_community_reviews_v1_';
const JREVIEWS_CONTROL_CHARS_RE = /\p{Cc}+/gu;

export { cancelUnreadResponseBody };

export interface ReviewVoteSuccessPayload {
  readonly ok: true;
  readonly upvotes: number;
  readonly downvotes: number;
  readonly reports: number;
  readonly helpfulnessWeight: number;
}

export function isValidReviewVoteSuccessPayload(
  payload: unknown
): payload is ReviewVoteSuccessPayload {
  if (
    !payload ||
    typeof payload !== 'object' ||
    Array.isArray(payload) ||
    (payload as { ok?: unknown }).ok !== true
  ) {
    return false;
  }
  const rec = payload as Record<string, unknown>;
  return (
    typeof rec.helpfulnessWeight === 'number' &&
    Number.isFinite(rec.helpfulnessWeight) &&
    typeof rec.upvotes === 'number' &&
    Number.isFinite(rec.upvotes) &&
    rec.upvotes >= 0 &&
    typeof rec.downvotes === 'number' &&
    Number.isFinite(rec.downvotes) &&
    rec.downvotes >= 0 &&
    typeof rec.reports === 'number' &&
    Number.isFinite(rec.reports) &&
    rec.reports >= 0
  );
}

export function resolveReviewVoteTransition({
  reviewId,
  clickedVote,
  userVotes,
  guestSimulatedIds,
  hasActiveSession,
}: {
  reviewId: string;
  clickedVote: VoteChoice;
  userVotes: Record<string, VoteChoice>;
  guestSimulatedIds: ReadonlySet<string>;
  hasActiveSession: boolean;
}): {
  displayedPrevVote: VoteChoice | null;
  accountPrevVote: VoteChoice | null;
  nextAction: VoteChoice | 'clear';
  isPromotingGuestSimulation: boolean;
} {
  const displayedPrevVote: VoteChoice | null =
    getOwnRecordValue(userVotes, reviewId) ?? null;
  const isPromotingGuestSimulation = Boolean(
    displayedPrevVote && guestSimulatedIds.has(reviewId) && hasActiveSession
  );
  const accountPrevVote: VoteChoice | null = isPromotingGuestSimulation
    ? null
    : displayedPrevVote;
  const nextAction: VoteChoice | 'clear' =
    accountPrevVote === clickedVote ? 'clear' : clickedVote;
  return {
    displayedPrevVote,
    accountPrevVote,
    nextAction,
    isPromotingGuestSimulation,
  };
}

export function applyOptimisticReviewVote(
  r: ReviewItem,
  displayedPrevVote: VoteChoice | null,
  nextAction: VoteChoice | 'clear'
): ReviewItem {
  let u = r.upvotes;
  let d = r.downvotes;
  let rep = r.report_count;

  if (displayedPrevVote === 'up') u = Math.max(0, u - 1);
  if (displayedPrevVote === 'down') d = Math.max(0, d - 1);
  if (displayedPrevVote === 'report') rep = Math.max(0, rep - 1);

  if (nextAction === 'up') u += 1;
  if (nextAction === 'down') d += 1;
  if (nextAction === 'report') rep += 1;

  const nextWeight = computeJReviewsWeight({
    upvotes: u,
    downvotes: d,
    reports: rep,
    flagCategory: r.flag_category,
    verdict: r.verdict,
    includeInRating: r.include_in_rating,
  });
  return {
    ...r,
    upvotes: u,
    downvotes: d,
    report_count: rep,
    helpfulness_weight: nextWeight,
  };
}

export function rollbackOptimisticReviewVote(
  current: ReviewItem,
  reviewBefore: ReviewItem | undefined,
  isPromotingGuestSimulation: boolean,
  displayedPrevVote: VoteChoice | null
): ReviewItem {
  if (!reviewBefore) return current;
  const restoredUp =
    isPromotingGuestSimulation && displayedPrevVote === 'up'
      ? Math.max(0, reviewBefore.upvotes - 1)
      : reviewBefore.upvotes;
  const restoredDown =
    isPromotingGuestSimulation && displayedPrevVote === 'down'
      ? Math.max(0, reviewBefore.downvotes - 1)
      : reviewBefore.downvotes;
  const restoredRep =
    isPromotingGuestSimulation && displayedPrevVote === 'report'
      ? Math.max(0, reviewBefore.report_count - 1)
      : reviewBefore.report_count;
  const moderationChanged =
    isPromotingGuestSimulation ||
    current.flag_category !== reviewBefore.flag_category ||
    current.verdict !== reviewBefore.verdict ||
    current.include_in_rating !== reviewBefore.include_in_rating;
  return {
    ...current,
    upvotes: restoredUp,
    downvotes: restoredDown,
    report_count: restoredRep,
    helpfulness_weight: moderationChanged
      ? computeJReviewsWeight({
          upvotes: restoredUp,
          downvotes: restoredDown,
          reports: restoredRep,
          flagCategory: current.flag_category,
          verdict: current.verdict,
          includeInRating: current.include_in_rating,
        })
      : reviewBefore.helpfulness_weight,
  };
}

export function scrubVoteFromPersistedMap(
  rawStoredJson: string | null,
  reviewId: string,
  restoredChoice: VoteChoice | null
): Record<string, VoteChoice> {
  const currentPersisted = parseStoredUserVotes(rawStoredJson);
  if (restoredChoice && isSafeRecordKey(reviewId)) {
    return { ...currentPersisted, [reviewId]: restoredChoice };
  }
  return deleteOwnRecordKey(currentPersisted, reviewId);
}

export async function readJsonOrCancelBody<T = unknown>(
  res: Response
): Promise<T | null> {
  if (!res.ok) {
    cancelUnreadResponseBody(res);
    return null;
  }
  return (await res.json().catch(() => null)) as T | null;
}

export async function loadMyReviewHints({
  reviewIdsKey,
  signal,
  hasSession,
  getToken,
  onApply,
}: {
  reviewIdsKey: string;
  signal: AbortSignal;
  hasSession: () => boolean;
  getToken: () => Promise<string | null>;
  onApply: (
    values: Record<string, MyReviewValue>,
    ownedIds: Set<string> | null
  ) => void;
}): Promise<void> {
  // Without a session, or on any failure, no number stays on screen.
  let nextValues: Record<string, MyReviewValue> = {};
  let nextOwnedIds: Set<string> | null = null;
  try {
    const token = reviewIdsKey && hasSession() ? await getToken() : null;
    if (token && !signal.aborted) {
      const ids = reviewIdsKey.split(',');
      const valueIds = ids.slice(0, MY_REVIEW_VALUES_MAX_IDS);
      const headers = {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${token}`,
      };
      const [valuesRes, myIdsRes] = await Promise.all([
        fetch('/api/v1/rate/reviews/my-values', {
          method: 'POST',
          headers,
          body: JSON.stringify({ ids: valueIds }),
          signal,
          redirect: 'error',
        }),
        fetch('/api/v1/rate/reviews/my-ids', {
          method: 'POST',
          headers,
          body: JSON.stringify({ ids }),
          signal,
          redirect: 'error',
        }),
      ]);
      if (signal.aborted) {
        cancelUnreadResponseBody(valuesRes);
        cancelUnreadResponseBody(myIdsRes);
        return;
      }
      const [valuesPayload, myIdsPayload] = await Promise.all([
        readJsonOrCancelBody<{
          values?: Array<{ id?: unknown; score?: unknown; gaps?: unknown }>;
        }>(valuesRes),
        readJsonOrCancelBody<{ ok?: boolean; ids?: unknown[] }>(myIdsRes),
      ]);
      if (signal.aborted) {
        return;
      }
      for (const row of Array.isArray(valuesPayload?.values)
        ? valuesPayload.values
        : []) {
        const value = parseMyReviewValue(row?.score, { gaps: row?.gaps });
        if (isReviewId(row?.id) && value) {
          nextValues[row.id.toLowerCase()] = value;
        }
      }
      if (myIdsPayload?.ok && Array.isArray(myIdsPayload.ids)) {
        nextOwnedIds = new Set(
          myIdsPayload.ids.filter(isReviewId).map((id) => id.toLowerCase())
        );
      }
    }
  } catch (err) {
    if (
      signal.aborted ||
      (err instanceof DOMException && err.name === 'AbortError') ||
      (err instanceof Error && err.name === 'AbortError')
    ) {
      return;
    }
    // The hint is optional; the page works without it.
    nextValues = {};
  }
  if (!signal.aborted) {
    onApply(nextValues, nextOwnedIds);
  }
}

export function sanitizeJReviewsExportSlug(value: unknown): string {
  if (typeof value !== 'string') return 'audit';
  const normalized = value
    .replace(JREVIEWS_CONTROL_CHARS_RE, '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9-_]+/g, '-');
  const cleaned = trimOuterChars(normalized, '-').slice(0, 80);
  return cleaned || 'audit';
}

export function sanitizeJReviewsMarkdownCell(
  value: unknown,
  maxLen = 120
): string {
  if (typeof value !== 'string') return '-';
  const cleaned = value
    .replace(JREVIEWS_CONTROL_CHARS_RE, ' ')
    .replace(/\|/g, '-')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, maxLen);
  return cleaned || '-';
}

export function sanitizeJReviewsPercentage(value: unknown): number {
  const num = Number(value);
  if (!Number.isFinite(num) || num <= 0) return 0;
  return Math.max(0, Math.min(100, Math.round(num)));
}

export function buildJReviewsMarkdown({
  productName,
  reviews,
  radarSignal,
  locale,
}: {
  productName: string;
  reviews: readonly ReviewItem[];
  radarSignal?: RadarSignal | null;
  locale?: string;
}): string {
  const headers = [
    'Author',
    'Type',
    'Rating',
    'Rate Weight',
    'AI Flag Category',
    'Upvotes',
    'Comment',
  ];
  const sep = headers.map(() => '---');
  const rows = reviews.map((r) => [
    sanitizeJReviewsMarkdownCell(r.author_name, 80),
    r.reviewer_type === 'expert' ? 'Expert' : 'Verified Buyer',
    `${r.rating_star}/5★`,
    `${r.helpfulness_weight.toFixed(2)}x`,
    reviewBadgeKind(r),
    String(r.upvotes),
    sanitizeJReviewsMarkdownCell(r.comment, 120),
  ]);
  return [
    `### ⭐ Rate.vn AI-checked buyer reviews: ${sanitizeJReviewsMarkdownCell(productName, 160)} (${reviews.length} reviews)`,
    `- **Price signal:** ${radarMarkdownCell(radarSignal, locale)}`,
    '',
    `| ${headers.join(' | ')} |`,
    `| ${sep.join(' | ')} |`,
    ...rows.map((row) => `| ${row.join(' | ')} |`),
  ].join('\n');
}

function ReviewPhotoStrip({
  images,
  authorLabel,
}: {
  images: readonly string[] | undefined;
  authorLabel: string;
}) {
  const t = useTranslations('reviews');
  const safeImages = useMemo(() => sanitizeReviewImages(images), [images]);
  const [brokenUrls, setBrokenUrls] = useState<Record<string, boolean>>({});
  const imgRefs = useRef<Record<string, HTMLImageElement | null>>({});

  useEffect(() => {
    // Images that failed before hydration do not re-fire React's onError.
    const newlyBroken: string[] = [];
    for (const url of safeImages) {
      const el = imgRefs.current[url];
      if (el && el.complete && el.naturalWidth === 0 && !brokenUrls[url]) {
        newlyBroken.push(url);
      }
    }
    if (newlyBroken.length > 0) {
      setBrokenUrls((prev) => {
        const next = { ...prev };
        for (const u of newlyBroken) next[u] = true;
        return next;
      });
    }
  }, [safeImages, brokenUrls]);

  const visibleImages = safeImages.filter((url) => !brokenUrls[url]);
  if (visibleImages.length === 0) return null;

  const markBroken = (url: string) => {
    setBrokenUrls((prev) => (prev[url] ? prev : { ...prev, [url]: true }));
  };

  return (
    <div
      className="rate-review-photos flex flex-wrap gap-2"
      role="group"
      aria-label={t('reviewPhotosAria')}
      data-testid="review-photo-strip"
    >
      {visibleImages.map((url, idx) => (
        <a
          key={url}
          href={url}
          target="_blank"
          rel="noopener noreferrer"
          className="rate-review-photo-thumb"
        >
          <img
            ref={(node) => {
              imgRefs.current[url] = node;
            }}
            src={url}
            alt={t('reviewPhotoAlt', {
              index: idx + 1,
              author: authorLabel,
            })}
            width={64}
            height={64}
            loading="lazy"
            decoding="async"
            referrerPolicy="no-referrer"
            onError={() => markBroken(url)}
          />
        </a>
      ))}
    </div>
  );
}

const LazyReportReasonDialog = React.lazy(() =>
  import('./ReviewReportDialog').then((mod) => ({
    default: mod.ReportReasonDialog,
  }))
);

const LazyReviewFormV2 = React.lazy(() => import('./ReviewFormV2'));

export default function JReviewsSection({
  masterProductId,
  productSlug,
  productName,
  averageRating,
  userRatingWeighted,
  storedUserRatingWeighted,
  ratingScore,
  expertRating,
  expertReviewSummary,
  expertCitations = [],
  isAutomatedBenchmarkOnly,
  expertCriteriaScores,
  communityCriteriaScores,
  authenticReviewCount,
  authenticReviewCountIsStored = true,
  ignoredReviewCount,
  ignoredReviewCountIsTotal = false,
  hasMultipleVariants = false,
  hasSocialReviews = false,
  reviews: initialReviews,
  starCounts: starCountsProp,
  initialNextCursor = null,
  totalReviewCount,
  summary,
  productPoints,
  productPointsReviewCount,
  radarSignal,
  categorySlug,
  reviewCategorySlug,
  defaultWriteFormOpen = false,
  defaultReportReviewId = null,
  initialMyReviewIds,
  useReviewFormV2 = false,
}: JReviewsSectionProps) {
  const t = useTranslations('reviews');
  const tAnalyzer = useTranslations('analyzerCopy');
  const locale = useLocale();

  const cleanCategorySlug = useMemo(
    () => normalizeCategorySlug(categorySlug),
    [categorySlug]
  );
  const cleanReviewCategorySlug = useMemo(
    () => normalizeCategorySlug(reviewCategorySlug),
    [reviewCategorySlug]
  );
  // Authoritative DB category (`reviewCategorySlug`) wins when present (e.g.
  // `services` or `tvs` routed under `/smartphones/[slug]`), falling back to
  // the route `categorySlug` when v2 is disabled (`reviewCategorySlug` null).
  const effectiveCategorySlug = cleanReviewCategorySlug ?? cleanCategorySlug;

  // Kept only for the legacy v1 5-slider write form when v2 is disabled.
  const criteriaMeta = useMemo(
    () =>
      LEGACY_WRITE_CRITERIA_KEYS.map((c) => ({
        key: c.key,
        label: t(c.labelKey),
      })),
    [t]
  );
  // Category criteria from shared RATING_CRITERIA, localized for vi/en.
  const shownCriteriaMeta = useMemo(
    () =>
      getRatingCriteria(effectiveCategorySlug).map((c) => ({
        key: c.key,
        label: getRatingCriterionLabel(c, locale),
      })),
    [effectiveCategorySlug, locale]
  );

  const flagMetaMap = useMemo<
    Record<
      ReviewBadgeKind,
      {
        label: string;
        variant: NonNullable<BadgeProps['variant']>;
        description: string;
      }
    >
  >(
    () => ({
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
    }),
    [t]
  );

  const [allReviews, setAllReviews] = useState<ReviewItem[]>(initialReviews);
  const [allNextCursor, setAllNextCursor] = useState<string | null>(
    initialNextCursor ?? null
  );
  const [allKnownTotalCount, setAllKnownTotalCount] = useState<number | null>(
    typeof totalReviewCount === 'number' &&
      Number.isFinite(totalReviewCount) &&
      totalReviewCount >= 0
      ? totalReviewCount
      : null
  );
  const [sessionAddedReviews, setSessionAddedReviews] = useState<ReviewItem[]>(
    []
  );
  const baselineAuthenticByIdRef = useRef<Map<string, boolean> | null>(null);
  if (baselineAuthenticByIdRef.current === null) {
    const initialMap = new Map<string, boolean>();
    for (const r of initialReviews) {
      initialMap.set(r.id, isCountedAuthenticBuyerReview(r));
    }
    baselineAuthenticByIdRef.current = initialMap;
  }
  const [sessionAuthenticDeltasById, setSessionAuthenticDeltasById] = useState<
    Map<string, -1 | 1>
  >(() => new Map());
  const sessionAuthenticDelta = useMemo(
    () => sumAuthenticDeltas(sessionAuthenticDeltasById),
    [sessionAuthenticDeltasById]
  );

  function recordAuthenticBaseline(
    reviewId: string,
    baselineCounted: boolean
  ): boolean {
    const map = baselineAuthenticByIdRef.current!;
    const existing = map.get(reviewId);
    if (existing !== undefined) return existing;
    map.set(reviewId, baselineCounted);
    return baselineCounted;
  }

  function reconcileAuthenticStatusForReview(
    reviewId: string,
    fallbackBaseline: boolean,
    nextCounted: boolean
  ): void {
    const baseline = recordAuthenticBaseline(reviewId, fallbackBaseline);
    setSessionAuthenticDeltasById((prev) =>
      reconcileReviewAuthenticDelta(prev, baseline, reviewId, nextCounted)
    );
  }
  const [starSlices, setStarSlices] = useState<
    Partial<Record<ReviewStarTier, StarSliceState>>
  >({});
  const [starFilterLoading, setStarFilterLoading] = useState(false);
  const [starFilterError, setStarFilterError] = useState<string | null>(null);
  const starFetchControllerRef = useRef<AbortController | null>(null);
  const loadMoreControllerRef = useRef<AbortController | null>(null);
  const [loadingMore, setLoadingMore] = useState(false);
  const [loadMoreError, setLoadMoreError] = useState<string | null>(null);
  const [userVotes, setUserVotes] = useState<Record<string, VoteChoice>>({});
  const [optimisticUserVotes, dispatchOptimisticUserVote] = useOptimistic<
    Record<string, VoteChoice>,
    { readonly reviewId: string; readonly choice: VoteChoice | null }
  >(userVotes, (current, action) => {
    if (!isSafeRecordKey(action.reviewId)) return current;
    if (action.choice) {
      return { ...current, [action.reviewId]: action.choice };
    }
    return deleteOwnRecordKey(current, action.reviewId);
  });
  const [, startVoteTransition] = useTransition();
  const inFlightVoteIdsRef = useRef<Set<string>>(new Set());
  const [pendingIds, setPendingIds] = useState<Record<string, boolean>>({});
  // Keep reviews the reader interacted with in this session mounted so
  // reporting/downvoting a borderline card preserves focus restore and undo.
  const [sessionInteractedIds, setSessionInteractedIds] = useState<
    Record<string, true>
  >({});
  const [reportingReviewId, setReportingReviewId] = useState<string | null>(
    defaultReportReviewId ?? null
  );
  const reportButtonRefs = useRef<Record<string, HTMLButtonElement | null>>({});
  const pendingReportFocusIdRef = useRef<string | null>(null);
  const [authNotice, setAuthNotice] = useState<string | null>(null);
  const [activeTab, setActiveTab] = useState<FilterTab>('all');
  const [sortMode, setSortMode] = useState<SortMode>('weight_desc');
  // The signed-in writer's own value scores and owned community review IDs (DOS/Rate#1547, #1941).
  const [myValues, setMyValues] = useState<Record<string, MyReviewValue>>({});
  const [myReviewIds, setMyReviewIds] = useState<Set<string>>(
    () => new Set((initialMyReviewIds ?? []).map((id) => id.toLowerCase()))
  );
  const [sessionOwnedReviewIds, setSessionOwnedReviewIds] = useState<
    Set<string>
  >(() => new Set());
  const [invalidatedFallbackCriteria, setInvalidatedFallbackCriteria] =
    useState<ReadonlySet<string>>(() => new Set());
  const [editingReviewId, setEditingReviewId] = useState<string | null>(null);
  const [confirmDeleteReviewId, setConfirmDeleteReviewId] = useState<
    string | null
  >(null);
  const [editV1Star, setEditV1Star] = useState<number>(5);
  const [editV1Variation, setEditV1Variation] = useState<string>('');
  const [editV1Comment, setEditV1Comment] = useState<string>('');
  const [editV1Error, setEditV1Error] = useState<string | null>(null);
  const [savingV1Edit, setSavingV1Edit] = useState<boolean>(false);
  const [deletingIds, setDeletingIds] = useState<Record<string, boolean>>({});
  const [mutationError, setMutationError] = useState<string | null>(null);
  const [searchKeyword, setSearchKeyword] = useState('');
  const [starFilter, setStarFilter] = useState<StarFilter>('all');
  const [currentPage, setCurrentPage] = useState(1);
  const activeTabRef = useRef<FilterTab>(activeTab);
  activeTabRef.current = activeTab;
  const starFilterRef = useRef<StarFilter>(starFilter);
  starFilterRef.current = starFilter;
  const pageNavigationEpochRef = useRef(0);
  const guestSimulatedVotesRef = useRef<Set<string>>(new Set());

  function goToPage(nextPage: number) {
    pageNavigationEpochRef.current += 1;
    setCurrentPage(nextPage);
  }
  const [selectedPointCriterion, setSelectedPointCriterion] = useState<
    string | null
  >(null);

  const pointsOverview = useMemo(
    () =>
      selectProductPoints(productPoints, {
        categorySlug: effectiveCategorySlug,
        pointsReviewCount: productPointsReviewCount,
      }),
    [productPoints, effectiveCategorySlug, productPointsReviewCount]
  );
  const availablePointCriteria = useMemo(
    () => new Set(pointsOverview?.availableCriteria ?? []),
    [pointsOverview]
  );
  const showLegacyProsCons =
    !pointsOverview && (summary.pros.length > 0 || summary.cons.length > 0);
  const safeExpertCitations = useMemo(() => {
    if (!Array.isArray(expertCitations) || expertCitations.length === 0) {
      return [];
    }
    const out: ExpertCitationItem[] = [];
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
      out.push({
        ...citation,
        sourceUrl: safeUrl,
      });
    }
    return out;
  }, [expertCitations]);
  const effectiveAutomatedBenchmarkOnly =
    typeof isAutomatedBenchmarkOnly === 'boolean'
      ? isAutomatedBenchmarkOnly
      : resolveExpertScoreOrigin(safeExpertCitations) === 'automated_benchmark';
  const expertHeadingLabel = t(
    effectiveAutomatedBenchmarkOnly
      ? 'automatedBenchmarkScoreTitle'
      : 'expertLabScoreTitle'
  );

  // 5-Criteria Write Review Form State
  const v2Enabled = isReviewFormV2Enabled() || Boolean(useReviewFormV2);
  const canWriteReview =
    Boolean(masterProductId) &&
    (!v2Enabled || hasRatingCriteria(cleanReviewCategorySlug));
  const [showWriteForm, setShowWriteForm] = useState(
    Boolean(defaultWriteFormOpen) && canWriteReview
  );
  const fieldId = useId();
  const writeFormId = `${fieldId}-write-form`;
  const reportDialogId = `${fieldId}-report-dialog`;

  useEffect(() => {
    const targetId = pendingReportFocusIdRef.current;
    if (
      reportingReviewId === null &&
      targetId &&
      !getOwnRecordValue(pendingIds, targetId)
    ) {
      const targetBtn = getOwnRecordValue(reportButtonRefs.current, targetId);
      pendingReportFocusIdRef.current = null;
      targetBtn?.focus({ preventScroll: true });
    }
  }, [reportingReviewId, pendingIds]);

  const closeReportDialog = React.useCallback(
    (restoreFocus: boolean) => {
      if (restoreFocus && reportingReviewId) {
        pendingReportFocusIdRef.current = reportingReviewId;
      } else {
        pendingReportFocusIdRef.current = null;
      }
      setReportingReviewId(null);
    },
    [reportingReviewId]
  );
  const totalAnalyzedCount = Number(summary.total_analyzed);
  const hasAnalyzedReviews =
    Number.isFinite(totalAnalyzedCount) && totalAnalyzedCount > 0;
  const [authorName, setAuthorName] = useState('');
  const [variation, setVariation] = useState('');
  const [comment, setComment] = useState('');
  const [criteriaScores, setCriteriaScores] = useState<Record<string, number>>({
    screen: 5,
    performance: 5,
    camera: 5,
    battery: 5,
    value: 5,
  });
  const [submittingReview, setSubmittingReview] = useState(false);
  const [submitError, setSubmitError] = useState<string | null>(null);
  const [submitSuccess, setSubmitSuccess] = useState<string | null>(null);

  useEffect(() => {
    try {
      const raw = window.localStorage.getItem(STORAGE_KEY);
      if (raw) {
        const parsed = parseStoredUserVotes(raw);
        if (Object.keys(parsed).length > 0) {
          setUserVotes(parsed);
        }
      }
    } catch {
      // Ignore storage access errors in private browsing
    }

    try {
      const cacheKey = `${LOCAL_REVIEWS_PREFIX}${masterProductId || productSlug || productName}`;
      const savedLocal = window.localStorage.getItem(cacheKey);
      if (savedLocal) {
        const parsedLocal = parseStoredLocalReviews(savedLocal);
        if (parsedLocal.length > 0) {
          setAllReviews((prev) => {
            const existingIds = new Set(prev.map((x) => x.id));
            const uniqueNew = parsedLocal.filter((x) => !existingIds.has(x.id));
            return uniqueNew.length > 0 ? [...uniqueNew, ...prev] : prev;
          });
        }
      }
    } catch {
      // Ignore storage access errors in private browsing
    }
  }, [masterProductId, productSlug, productName]);

  useEffect(
    () => () => {
      starFetchControllerRef.current?.abort();
      loadMoreControllerRef.current?.abort();
    },
    []
  );

  const effectiveStarCounts = useMemo(() => {
    if (starCountsProp) {
      if (sessionAddedReviews.length === 0) {
        return starCountsProp;
      }
      return addReviewStarCounts(
        starCountsProp,
        computeReviewStarCounts(sessionAddedReviews)
      );
    }
    return computeReviewStarCounts(allReviews);
  }, [starCountsProp, sessionAddedReviews, allReviews]);

  const counts = useMemo(() => {
    const isKeptThisSession = (r: ReviewItem) =>
      Boolean(getOwnRecordValue(sessionInteractedIds, r.id));
    const isOwned = (r: ReviewItem) => {
      const idLower = r.id.toLowerCase();
      return myReviewIds.has(idLower) || sessionOwnedReviewIds.has(idLower);
    };
    const visibleReviews = allReviews.filter(
      (r) => isVisibleReview(r) || isKeptThisSession(r) || isOwned(r)
    );
    const authenticLoaded = visibleReviews.filter(
      (r) =>
        r.reviewer_type !== 'expert' &&
        r.include_in_rating &&
        (r.helpfulness_weight > 0 || isKeptThisSession(r) || isOwned(r))
    ).length;
    const safeAuthenticProp =
      typeof authenticReviewCount === 'number' &&
      Number.isFinite(authenticReviewCount) &&
      authenticReviewCount > 0
        ? Math.floor(authenticReviewCount)
        : 0;
    const ignoredInLoaded = allReviews.filter(
      (r) => !isVisibleReview(r) && !isKeptThisSession(r)
    ).length;
    const safeIgnoredProp =
      typeof ignoredReviewCount === 'number' &&
      Number.isFinite(ignoredReviewCount) &&
      ignoredReviewCount > 0
        ? Math.floor(ignoredReviewCount)
        : 0;
    const expert = visibleReviews.filter(
      (r) => r.reviewer_type === 'expert'
    ).length;
    const authenticSummaryState = computeAuthenticSummaryState({
      safeAuthenticProp,
      authenticReviewCountIsStored,
      authenticLoaded,
      sessionAuthenticDelta,
      knownTotalReviewCount: allKnownTotalCount,
      loadedReviewCount: allReviews.length,
      hasNextCursor: Boolean(allNextCursor),
      ignoredReviewCountIsTotal,
      hasMultipleVariants,
      hasSocialReviews,
    });
    return {
      all: visibleReviews.length,
      authentic: authenticSummaryState.authenticCount,
      authenticLoaded,
      safeAuthenticProp,
      hasUnloadedReviews: authenticSummaryState.hasUnloadedReviews,
      showLoadedScopeForIgnored:
        authenticSummaryState.showLoadedScopeForIgnored,
      scopeKey: authenticSummaryState.scopeKey,
      ignored: Math.max(ignoredInLoaded, safeIgnoredProp),
      expert,
    };
  }, [
    allReviews,
    allKnownTotalCount,
    allNextCursor,
    sessionInteractedIds,
    myReviewIds,
    sessionOwnedReviewIds,
    sessionAuthenticDelta,
    authenticReviewCount,
    authenticReviewCountIsStored,
    ignoredReviewCount,
    ignoredReviewCountIsTotal,
    hasMultipleVariants,
    hasSocialReviews,
  ]);

  // Live JReviews weighted scores based on current review weights
  const liveScores = useMemo(() => {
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
      userWeightSum,
    } = computeJReviewsUserScores(
      allReviews,
      userRatingWeighted,
      averageRating
    );
    // The buyer score is the stored rating every page shows (D3); the list
    // only gives the weight and the confidence.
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

    let computedExpert: number | null = resolveCompareExpertRating5({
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

    // The buyer score the header shows, so a 100% buyer composite equals it
    // (DOS/Rate#1144).
    const dualScore = computeCombinedDualScore({
      userScore: shownUserScore,
      expertScore: computedExpert,
      userConfidence: bayesianConfidence,
      fallbackAverage: averageRating,
    });
    const starAnomaly = detectStarDistributionAnomaly(allReviews);

    const normalizedUserCriteria = validUserReviews.map((r) => ({
      weight: r.helpfulness_weight,
      ratings: normalizeReviewCriteriaRatings(
        effectiveCategorySlug,
        r.criteria_ratings,
        r.criteria_version
      ),
    }));

    const initialReviewsCount = Array.isArray(initialReviews)
      ? initialReviews.length
      : 0;
    const canUseStoredCommunityFallback =
      Boolean(allNextCursor) ||
      (typeof allKnownTotalCount === 'number' &&
        allKnownTotalCount > allReviews.length) ||
      (initialReviewsCount === 0 &&
        typeof authenticReviewCount === 'number' &&
        Number.isFinite(authenticReviewCount) &&
        authenticReviewCount > 0);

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
          // Unrounded: printed once, at one decimal (D3, DOS/Rate#1647).
          score: (valSum / wSum) as number | null,
        };
      }
      if (
        canUseStoredCommunityFallback &&
        !invalidatedFallbackCriteria.has(crit.key)
      ) {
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

    return {
      overall: dualScore.overall,
      isBlended: dualScore.isBlended,
      blendMode: dualScore.blendMode,
      starAnomaly,
      user: computedUser,
      bayesianUser: shownUserScore,
      bayesianConfidence,
      confidenceTier,
      confidenceLabel,
      userWeightSum: Number(userWeightSum.toFixed(2)),
      expert: computedExpert,
      criteriaAverages,
    };
  }, [
    allReviews,
    allNextCursor,
    allKnownTotalCount,
    authenticReviewCount,
    communityCriteriaScores,
    invalidatedFallbackCriteria,
    initialReviews,
    averageRating,
    userRatingWeighted,
    ratingScore,
    expertRating,
    effectiveCategorySlug,
    shownCriteriaMeta,
    t,
  ]);

  const activeStarSlice =
    starFilter !== 'all' ? starSlices[starFilter] : undefined;
  const activeSourceReviews = useMemo(() => {
    if (starFilter === 'all') {
      return allReviews;
    }
    if (activeStarSlice?.loaded) {
      const matchingSession = sessionAddedReviews.filter(
        (r) => Math.round(r.rating_star) === starFilter
      );
      return matchingSession.length > 0
        ? mergeLoadedReviews(matchingSession, activeStarSlice.reviews)
        : activeStarSlice.reviews;
    }
    return allReviews;
  }, [starFilter, activeStarSlice, allReviews, sessionAddedReviews]);

  const activeNextCursor =
    starFilter === 'all'
      ? allNextCursor
      : activeStarSlice?.loaded
        ? activeStarSlice.nextCursor
        : null;
  const activeKnownTotalCount =
    starFilter === 'all'
      ? allKnownTotalCount
      : activeStarSlice?.loaded
        ? activeStarSlice.totalCount
        : null;

  const effectiveTab: FilterTab = counts.expert > 0 ? activeTab : 'all';

  const filteredAndSortedReviews = useMemo(() => {
    const kw = searchKeyword.trim().toLowerCase();
    const filtered = activeSourceReviews.filter((r) => {
      const idLower = r.id.toLowerCase();
      const isKept = Boolean(getOwnRecordValue(sessionInteractedIds, r.id));
      const isOwned =
        myReviewIds.has(idLower) || sessionOwnedReviewIds.has(idLower);
      if (!isVisibleReview(r) && !isKept && !isOwned) {
        return false;
      }

      if (effectiveTab === 'authentic') {
        if (
          r.reviewer_type === 'expert' ||
          !r.include_in_rating ||
          (r.helpfulness_weight <= 0 && !isKept && !isOwned)
        ) {
          return false;
        }
      } else if (effectiveTab === 'expert') {
        if (r.reviewer_type !== 'expert') return false;
      }

      if (
        typeof starFilter === 'number' &&
        Math.round(r.rating_star) !== starFilter
      ) {
        return false;
      }

      if (kw) {
        const prosCons = extractReviewProsCons(r);
        const haystack = [
          r.comment || '',
          r.author_name || '',
          r.variation || '',
          r.reason || '',
          // The reason as shown, so a search in the active locale finds it.
          r.reason ? analyzerText(r.reason, tAnalyzer) : '',
          ...prosCons.pros,
          ...prosCons.cons,
        ]
          .join(' ')
          .toLowerCase();
        if (!haystack.includes(kw)) return false;
      }

      return true;
    });

    return orderFilteredReviewsForDisplay(filtered, {
      sortMode,
      myReviewIds,
      sessionOwnedReviewIds,
    });
  }, [
    activeSourceReviews,
    effectiveTab,
    sessionInteractedIds,
    myReviewIds,
    sessionOwnedReviewIds,
    sortMode,
    searchKeyword,
    starFilter,
    tAnalyzer,
  ]);

  // Ids of the reviews on the page, stable across votes, for the lookup below.
  const reviewIdsKey = useMemo(
    () =>
      [
        ...new Set(
          [...activeSourceReviews, ...allReviews]
            .map((r) => r.id)
            .filter(isReviewId)
        ),
      ]
        .slice(0, MY_REVIEW_IDS_MAX_IDS)
        .sort()
        .join(','),
    [allReviews, activeSourceReviews]
  );

  // A signed-in writer sees the value score, gaps, and edit/delete controls
  // for their own community reviews (DOS/Rate#1547, #1941). Visitors without
  // a session cookie make no call and never load the Supabase client.
  useEffect(() => {
    const controller = new AbortController();
    void loadMyReviewHints({
      reviewIdsKey,
      signal: controller.signal,
      hasSession: () => hasSessionCookie(document.cookie),
      getToken: getBrowserAccessToken,
      onApply: (nextValues, nextOwnedIds) => {
        setMyValues(nextValues);
        if (nextOwnedIds !== null) {
          setMyReviewIds(nextOwnedIds);
        }
      },
    });
    return () => {
      controller.abort();
    };
  }, [reviewIdsKey]);

  function invalidateStoredCriteriaForReviews(
    candidates: readonly ReviewItem[]
  ) {
    const keysToInvalidate: string[] = [];
    for (const candidate of candidates) {
      const normalized = normalizeReviewCriteriaRatings(
        effectiveCategorySlug,
        candidate.criteria_ratings,
        candidate.criteria_version
      );
      for (const k of Object.keys(normalized)) {
        keysToInvalidate.push(k);
      }
    }
    if (keysToInvalidate.length === 0) return;
    setInvalidatedFallbackCriteria((prev) => {
      if (keysToInvalidate.every((k) => prev.has(k))) return prev;
      const next = new Set(prev);
      for (const k of keysToInvalidate) {
        next.add(k);
      }
      return next;
    });
  }

  function removeReviewAcrossLists(reviewId: string) {
    const affected: ReviewItem[] = [];
    for (const r of allReviews) {
      if (r.id === reviewId) affected.push(r);
    }
    for (const r of sessionAddedReviews) {
      if (r.id === reviewId) affected.push(r);
    }
    for (const tier of STAR_TIERS_DESC) {
      const slice = starSlices[tier];
      if (!slice) continue;
      for (const r of slice.reviews) {
        if (r.id === reviewId) affected.push(r);
      }
    }
    invalidateStoredCriteriaForReviews(affected);
    const removedReview =
      affected[0] ??
      allReviews.find((r) => r.id === reviewId) ??
      sessionAddedReviews.find((r) => r.id === reviewId);
    if (removedReview) {
      reconcileAuthenticStatusForReview(
        reviewId,
        isCountedAuthenticBuyerReview(removedReview),
        false
      );
    }
    setAllReviews((prevList) => prevList.filter((r) => r.id !== reviewId));
    setSessionAddedReviews((prevList) =>
      prevList.filter((r) => r.id !== reviewId)
    );
    setStarSlices((prev) => {
      let changed = false;
      const next: Partial<Record<ReviewStarTier, StarSliceState>> = {};
      for (const tier of STAR_TIERS_DESC) {
        const slice = prev[tier];
        if (!slice) continue;
        if (slice.reviews.some((r) => r.id === reviewId)) {
          changed = true;
          next[tier] = {
            ...slice,
            reviews: slice.reviews.filter((r) => r.id !== reviewId),
          };
        } else {
          next[tier] = slice;
        }
      }
      return changed ? next : prev;
    });
  }

  function updateReviewAcrossLists(
    reviewId: string,
    updater: (r: ReviewItem) => ReviewItem
  ) {
    const affected: ReviewItem[] = [];
    for (const r of allReviews) {
      if (r.id === reviewId) {
        affected.push(r, updater(r));
      }
    }
    for (const r of sessionAddedReviews) {
      if (r.id === reviewId) {
        affected.push(r, updater(r));
      }
    }
    for (const tier of STAR_TIERS_DESC) {
      const slice = starSlices[tier];
      if (!slice) continue;
      for (const r of slice.reviews) {
        if (r.id === reviewId) {
          affected.push(r, updater(r));
        }
      }
    }
    invalidateStoredCriteriaForReviews(affected);
    const currentBeforeUpdate = affected[0];
    if (currentBeforeUpdate) {
      const updated = updater(currentBeforeUpdate);
      reconcileAuthenticStatusForReview(
        reviewId,
        isCountedAuthenticBuyerReview(currentBeforeUpdate),
        isCountedAuthenticBuyerReview(updated)
      );
    }
    setAllReviews((prevList) =>
      prevList.map((r) => (r.id === reviewId ? updater(r) : r))
    );
    setSessionAddedReviews((prevList) =>
      prevList.map((r) => (r.id === reviewId ? updater(r) : r))
    );
    setStarSlices((prev) => {
      let changed = false;
      const next: Partial<Record<ReviewStarTier, StarSliceState>> = {};
      for (const tier of STAR_TIERS_DESC) {
        const slice = prev[tier];
        if (!slice) continue;
        if (slice.reviews.some((r) => r.id === reviewId)) {
          changed = true;
          next[tier] = {
            ...slice,
            reviews: slice.reviews.map((r) =>
              r.id === reviewId ? updater(r) : r
            ),
          };
        } else {
          next[tier] = slice;
        }
      }
      return changed ? next : prev;
    });
  }

  async function fetchStarSlice(star: ReviewStarTier) {
    if (!masterProductId && !productSlug) return;
    starFetchControllerRef.current?.abort();
    const controller = new AbortController();
    starFetchControllerRef.current = controller;
    setStarFilterLoading(true);
    setStarFilterError(null);
    try {
      const params = new URLSearchParams();
      if (masterProductId) {
        params.set('masterProductId', masterProductId);
      } else if (productSlug) {
        params.set('slug', productSlug);
      }
      params.set('star', String(star));
      params.set('limit', '50');
      const res = await fetch(`/api/v1/rate/reviews?${params.toString()}`, {
        signal: controller.signal,
        redirect: 'error',
      });
      if (controller.signal.aborted) {
        cancelUnreadResponseBody(res);
        return;
      }
      if (res.status === 429) {
        cancelUnreadResponseBody(res);
        setStarFilterError(t('loadMoreReviewsRateLimit'));
        return;
      }
      if (!res.ok) {
        cancelUnreadResponseBody(res);
        setStarFilterError(t('starFilterLoadError'));
        return;
      }
      const payload = (await res.json()) as {
        ok?: boolean;
        data?: ReviewItem[];
        nextCursor?: string | null;
        totalCount?: number;
      };
      if (controller.signal.aborted) return;
      if (!payload?.ok || !Array.isArray(payload.data)) {
        setStarFilterError(t('starFilterLoadError'));
        return;
      }
      const nextCursorVal =
        typeof payload.nextCursor === 'string' && payload.nextCursor
          ? payload.nextCursor
          : null;
      const nextTotalVal =
        typeof payload.totalCount === 'number' &&
        Number.isFinite(payload.totalCount) &&
        payload.totalCount >= 0
          ? payload.totalCount
          : null;
      setStarSlices((prev) => ({
        ...prev,
        [star]: {
          reviews: payload.data ?? [],
          nextCursor: nextCursorVal,
          totalCount: nextTotalVal,
          loaded: true,
        },
      }));
    } catch (err) {
      if (err instanceof DOMException && err.name === 'AbortError') return;
      if (controller.signal.aborted) return;
      setStarFilterError(t('starFilterLoadError'));
    } finally {
      if (starFetchControllerRef.current === controller) {
        setStarFilterLoading(false);
      }
    }
  }

  function handleSelectStarFilter(nextFilter: StarFilter) {
    loadMoreControllerRef.current?.abort();
    loadMoreControllerRef.current = null;
    setLoadingMore(false);
    setLoadMoreError(null);
    starFetchControllerRef.current?.abort();
    starFetchControllerRef.current = null;
    setStarFilterError(null);
    starFilterRef.current = nextFilter;
    setStarFilter(nextFilter);
    goToPage(1);

    if (nextFilter === 'all') {
      setStarFilterLoading(false);
      return;
    }

    if (
      allNextCursor === null ||
      (!masterProductId && !productSlug) ||
      starSlices[nextFilter]?.loaded ||
      (starCountsProp != null && effectiveStarCounts[nextFilter] === 0)
    ) {
      setStarFilterLoading(false);
      return;
    }

    void fetchStarSlice(nextFilter);
  }

  async function handleVote(
    reviewId: string,
    clickedVote: VoteChoice,
    reportReason?: ReviewReportReason
  ): Promise<void> {
    if (
      !isSafeRecordKey(reviewId) ||
      inFlightVoteIdsRef.current.has(reviewId) ||
      getOwnRecordValue(pendingIds, reviewId)
    ) {
      return;
    }
    inFlightVoteIdsRef.current.add(reviewId);

    const hasActiveSession =
      typeof document !== 'undefined' && hasSessionCookie(document.cookie);
    const {
      displayedPrevVote,
      accountPrevVote,
      nextAction,
      isPromotingGuestSimulation,
    } = resolveReviewVoteTransition({
      reviewId,
      clickedVote,
      userVotes,
      guestSimulatedIds: guestSimulatedVotesRef.current,
      hasActiveSession,
    });
    const optimisticChoice: VoteChoice | null =
      nextAction === 'clear' ? null : nextAction;
    guestSimulatedVotesRef.current.delete(reviewId);

    // Only this review's entry changes: votes on other reviews may be in
    // flight, so the map is never restored from a render-time copy
    // (DOS/Rate#799). Unpersisted 401 guest simulations never leak into
    // localStorage so returning after sign-in casts a real vote (#4176).
    const setVoteFor = (choice: VoteChoice | null) => {
      setUserVotes((prev) => {
        let next: Record<string, VoteChoice>;
        if (choice) {
          if (!isSafeRecordKey(reviewId)) return prev;
          next = { ...prev, [reviewId]: choice };
        } else {
          next = deleteOwnRecordKey(prev, reviewId);
          if (next === prev) return prev;
        }
        try {
          let persisted = next;
          if (guestSimulatedVotesRef.current.size > 0) {
            for (const guestId of guestSimulatedVotesRef.current) {
              if (guestId !== reviewId) {
                persisted = deleteOwnRecordKey(persisted, guestId);
              }
            }
          }
          window.localStorage.setItem(STORAGE_KEY, JSON.stringify(persisted));
        } catch {
          // Ignore storage errors
        }
        return next;
      });
    };

    // Kept to roll back only this request's optimistic vote fields when the
    // server refuses the vote or returns an invalid payload, without reverting
    // concurrent review edits (DOS/Rate#790, #4176).
    const reviewBefore =
      allReviews.find((r) => r.id === reviewId) ??
      activeSourceReviews.find((r) => r.id === reviewId);
    const rollBack = (notice: string) => {
      guestSimulatedVotesRef.current.delete(reviewId);
      if (reviewBefore) {
        updateReviewAcrossLists(reviewId, (current) =>
          rollbackOptimisticReviewVote(
            current,
            reviewBefore,
            isPromotingGuestSimulation,
            displayedPrevVote
          )
        );
      }
      setVoteFor(accountPrevVote);
      setAuthNotice(notice);
    };

    // Synchronous optimistic commit (< 16ms) paired with React 19 useOptimistic.
    // Network settlement runs outside startVoteTransition so overlapping votes
    // on distinct reviews never entangle their rollback lanes (#799, #4213).
    setSessionInteractedIds((prev) =>
      getOwnRecordValue(prev, reviewId) ? prev : { ...prev, [reviewId]: true }
    );
    setPendingIds((prev) => ({ ...prev, [reviewId]: true }));
    updateReviewAcrossLists(reviewId, (r) =>
      applyOptimisticReviewVote(r, displayedPrevVote, nextAction)
    );
    setVoteFor(optimisticChoice);
    startVoteTransition(() => {
      dispatchOptimisticUserVote({ reviewId, choice: optimisticChoice });
    });

    try {
      const bearerToken = await getBrowserAccessToken();

      const headers: Record<string, string> = {
        'Content-Type': 'application/json',
      };
      if (bearerToken) {
        headers.Authorization = `Bearer ${bearerToken}`;
      }

      const res = await fetch(`/api/reviews/${reviewId}/vote`, {
        method: 'POST',
        headers,
        redirect: 'error',
        body: JSON.stringify(
          buildReviewVoteRequestBody(
            nextAction,
            nextAction === 'report' ? reportReason : undefined
          )
        ),
      });
      if (res.ok) {
        const payload: unknown = await res.json().catch(() => null);
        if (!isValidReviewVoteSuccessPayload(payload)) {
          rollBack(t('voteFailedNotice'));
        } else {
          guestSimulatedVotesRef.current.delete(reviewId);
          setAuthNotice(null);
          updateReviewAcrossLists(reviewId, (r) => ({
            ...r,
            upvotes: payload.upvotes,
            downvotes: payload.downvotes,
            report_count: payload.reports,
            helpfulness_weight: payload.helpfulnessWeight,
          }));
        }
      } else if (res.status === 401) {
        cancelUnreadResponseBody(res);
        // Signed out: keep the vote as an in-memory browser simulation, but do
        // not persist it into localStorage as an authenticated vote (#4176).
        if (nextAction === 'clear') {
          guestSimulatedVotesRef.current.delete(reviewId);
        } else {
          guestSimulatedVotesRef.current.add(reviewId);
        }
        try {
          const scrubbed = scrubVoteFromPersistedMap(
            window.localStorage.getItem(STORAGE_KEY),
            reviewId,
            null
          );
          window.localStorage.setItem(STORAGE_KEY, JSON.stringify(scrubbed));
        } catch {
          // Ignore storage errors
        }
        setAuthNotice(t('authVoteNotice'));
      } else {
        const payload = (await res.json().catch(() => null)) as {
          code?: string;
        } | null;
        rollBack(
          payload?.code === 'VOTER_NOT_ELIGIBLE'
            ? t('voteNotEligibleNotice')
            : payload?.code === 'RATE_LIMIT_EXCEEDED' || res.status === 429
              ? t('voteRateLimitNotice')
              : t('voteFailedNotice')
        );
      }
    } catch (err) {
      console.error('Failed to sync review vote:', err);
      rollBack(t('voteFailedNotice'));
    } finally {
      inFlightVoteIdsRef.current.delete(reviewId);
      setPendingIds((prev) => deleteOwnRecordKey(prev, reviewId));
    }
  }

  async function handleLoadMoreReviews(advanceToPage?: number) {
    const cursorToFetch = activeNextCursor;
    const targetFilter = starFilter;
    const navEpoch = pageNavigationEpochRef.current;
    if (!cursorToFetch || loadingMore || (!masterProductId && !productSlug)) {
      return;
    }
    loadMoreControllerRef.current?.abort();
    const controller = new AbortController();
    loadMoreControllerRef.current = controller;
    setLoadingMore(true);
    setLoadMoreError(null);
    try {
      const params = new URLSearchParams();
      if (masterProductId) {
        params.set('masterProductId', masterProductId);
      } else if (productSlug) {
        params.set('slug', productSlug);
      }
      if (targetFilter !== 'all') {
        params.set('star', String(targetFilter));
      }
      params.set('limit', '50');
      params.set('cursor', cursorToFetch);
      const res = await fetch(`/api/v1/rate/reviews?${params.toString()}`, {
        signal: controller.signal,
        redirect: 'error',
      });
      if (controller.signal.aborted) {
        cancelUnreadResponseBody(res);
        return;
      }
      if (res.status === 429) {
        cancelUnreadResponseBody(res);
        setLoadMoreError(t('loadMoreReviewsRateLimit'));
        return;
      }
      if (!res.ok) {
        cancelUnreadResponseBody(res);
        setLoadMoreError(t('loadMoreReviewsError'));
        return;
      }
      const payload = (await res.json()) as {
        ok?: boolean;
        data?: ReviewItem[];
        nextCursor?: string | null;
        totalCount?: number;
      };
      if (controller.signal.aborted) return;
      if (!payload?.ok || !Array.isArray(payload.data)) {
        setLoadMoreError(t('loadMoreReviewsError'));
        return;
      }
      const nextCursorVal =
        typeof payload.nextCursor === 'string' && payload.nextCursor
          ? payload.nextCursor
          : null;
      const nextTotalVal =
        typeof payload.totalCount === 'number' &&
        Number.isFinite(payload.totalCount) &&
        payload.totalCount >= 0
          ? payload.totalCount
          : null;
      if (targetFilter === 'all') {
        setAllReviews((prev) => mergeLoadedReviews(prev, payload.data ?? []));
        setAllNextCursor(nextCursorVal);
        if (nextTotalVal !== null) {
          setAllKnownTotalCount(nextTotalVal);
        }
      } else {
        setStarSlices((prev) => {
          const existing = prev[targetFilter];
          return {
            ...prev,
            [targetFilter]: {
              reviews: mergeLoadedReviews(
                existing?.reviews ?? [],
                payload.data ?? []
              ),
              nextCursor: nextCursorVal,
              totalCount: nextTotalVal ?? existing?.totalCount ?? null,
              loaded: true,
            },
          };
        });
      }
      if (
        pageNavigationEpochRef.current === navEpoch &&
        typeof advanceToPage === 'number' &&
        advanceToPage > 1 &&
        (payload.data?.length ?? 0) > 0
      ) {
        setCurrentPage(advanceToPage);
      }
    } catch (err) {
      if (err instanceof DOMException && err.name === 'AbortError') return;
      if (controller.signal.aborted) return;
      setLoadMoreError(t('loadMoreReviewsError'));
    } finally {
      if (loadMoreControllerRef.current === controller) {
        setLoadingMore(false);
      }
    }
  }

  async function handleSubmitCommunityReview(e: React.FormEvent) {
    e.preventDefault();
    setSubmitError(null);
    setSubmitSuccess(null);

    const cleanComment = comment.trim();
    if (cleanComment.length < 15) {
      setSubmitError(t('errCommentTooShort'));
      return;
    }

    if (!masterProductId) {
      setSubmitError(t('errMissingMasterId'));
      return;
    }

    setSubmittingReview(true);
    try {
      const avgStar = Math.round(
        Object.values(criteriaScores).reduce((a, b) => a + b, 0) /
          Object.values(criteriaScores).length
      );
      const res = await fetch('/api/v1/rate/reviews', {
        method: 'POST',
        headers: await jsonWriteHeaders(),
        redirect: 'error',
        body: JSON.stringify({
          masterProductId,
          authorName: authorName.trim() || t('defaultAuthorName'),
          variation: variation.trim() || undefined,
          ratingStar: avgStar,
          comment: cleanComment,
          criteriaRatings: criteriaScores,
        }),
      });

      if (res.status === 401) {
        cancelUnreadResponseBody(res);
        setSubmitError(t('errLoginRequired'));
        return;
      }
      const payload = await res.json();
      if (!res.ok || !payload?.ok || !payload?.review) {
        setSubmitError(t(submitErrorKey(payload?.code)));
        return;
      }

      setComment('');
      handleReviewStored(payload.review as ReviewItem);
    } catch {
      setSubmitError(t('errNetworkFailed'));
    } finally {
      setSubmittingReview(false);
    }
  }

  /** Shows a stored review at the top and says how it was classified. */
  function handleReviewStored(newRev: ReviewItem) {
    reconcileAuthenticStatusForReview(
      newRev.id,
      false,
      isCountedAuthenticBuyerReview(newRev)
    );
    setAllReviews((prev) => mergeLoadedReviews([newRev], prev));
    setSessionAddedReviews((prev) => mergeLoadedReviews([newRev], prev));
    setSessionOwnedReviewIds((prev) => {
      const next = new Set(prev);
      next.add(newRev.id.toLowerCase());
      return next;
    });
    setAllKnownTotalCount((prev) => (prev !== null ? prev + 1 : null));
    setMutationError(null);
    activeTabRef.current = 'all';
    setActiveTab('all');
    setSortMode('weight_desc');
    const latestStarFilter = starFilterRef.current;
    if (
      typeof latestStarFilter === 'number' &&
      Math.round(newRev.rating_star) !== latestStarFilter
    ) {
      handleSelectStarFilter('all');
    }
    setSearchKeyword('');
    goToPage(1);

    try {
      const cacheKey = `${LOCAL_REVIEWS_PREFIX}${masterProductId || productSlug || productName}`;
      const existingLocal = parseStoredLocalReviews(
        window.localStorage.getItem(cacheKey)
      );
      const nextLocal = [
        newRev,
        ...existingLocal.filter((item) => item.id !== newRev.id),
      ].slice(0, 20);
      window.localStorage.setItem(cacheKey, JSON.stringify(nextLocal));
    } catch {
      // Ignore storage quota errors
    }

    setShowWriteForm(false);
    setSubmitSuccess(
      newRev.verdict === 'unanalyzed'
        ? t('successPendingModeration')
        : newRev.include_in_rating
          ? t('successPublishedAuthentic', {
              weight: formatDecimal(newRev.helpfulness_weight, locale, 2),
            })
          : t('successFlaggedFiltered', {
              flag:
                getOwnRecordValue(flagMetaMap, newRev.flag_category)?.label ??
                newRev.flag_category,
            })
    );
  }

  function startEditingReview(rev: ReviewItem) {
    setEditingReviewId(rev.id);
    setConfirmDeleteReviewId(null);
    setMutationError(null);
    setEditV1Error(null);
    setEditV1Star(Math.max(1, Math.min(5, Math.round(rev.rating_star || 5))));
    setEditV1Variation(rev.variation ?? '');
    setEditV1Comment(rev.comment ?? '');
  }

  function handleReviewEdited(updatedRev: ReviewItem) {
    updateReviewAcrossLists(updatedRev.id, (prev) =>
      mergeEditedReview(prev, updatedRev)
    );
    setMyValues((prev) =>
      deleteOwnRecordKey(prev, updatedRev.id.toLowerCase())
    );
    try {
      const cacheKey = `${LOCAL_REVIEWS_PREFIX}${masterProductId || productSlug || productName}`;
      const existingLocal = parseStoredLocalReviews(
        window.localStorage.getItem(cacheKey)
      );
      const nextLocal = existingLocal.map((item) =>
        item.id === updatedRev.id ? mergeEditedReview(item, updatedRev) : item
      );
      window.localStorage.setItem(cacheKey, JSON.stringify(nextLocal));
    } catch {
      // Ignore storage errors
    }
    setEditingReviewId(null);
    setMutationError(null);
    if (!updatedRev.include_in_rating && activeTabRef.current === 'authentic') {
      activeTabRef.current = 'all';
      setActiveTab('all');
    }
    const latestStarFilter = starFilterRef.current;
    if (
      typeof latestStarFilter === 'number' &&
      Math.round(updatedRev.rating_star) !== latestStarFilter
    ) {
      handleSelectStarFilter('all');
    }
    setSubmitSuccess(t('editSuccessNotice'));
  }

  async function handleLegacyV1EditSubmit(e: React.FormEvent, rev: ReviewItem) {
    e.preventDefault();
    setEditV1Error(null);
    const cleanComment = editV1Comment.trim();
    if (cleanComment.length < 15) {
      setEditV1Error(t('errCommentTooShort'));
      return;
    }
    setSavingV1Edit(true);
    try {
      const trimmedVariation = editV1Variation.trim();
      const preservedCriteria: Record<string, number> = {};
      if (rev.criteria_ratings && typeof rev.criteria_ratings === 'object') {
        for (const [k, rawScore] of Object.entries(rev.criteria_ratings)) {
          if (
            /^[a-z_]{2,32}$/.test(k) &&
            typeof rawScore === 'number' &&
            Number.isFinite(rawScore) &&
            rawScore >= 1 &&
            rawScore <= 5 &&
            Math.round(rawScore * 2) === rawScore * 2
          ) {
            preservedCriteria[k] = rawScore;
            if (Object.keys(preservedCriteria).length >= 32) break;
          }
        }
      }
      const res = await fetch(`/api/v1/rate/reviews/${rev.id}`, {
        method: 'PATCH',
        headers: await jsonWriteHeaders(),
        redirect: 'error',
        body: JSON.stringify({
          ...(masterProductId ? { masterProductId } : {}),
          ratingStar: editV1Star,
          comment: cleanComment,
          ...(Object.keys(preservedCriteria).length > 0
            ? { criteriaRatings: preservedCriteria }
            : {}),
          ...(trimmedVariation
            ? { variation: trimmedVariation }
            : rev.variation
              ? { variation: '' }
              : {}),
        }),
      });
      if (res.status === 401) {
        cancelUnreadResponseBody(res);
        setEditV1Error(t('errLoginRequired'));
        return;
      }
      const payload = await res.json().catch(() => null);
      if (!res.ok || !payload?.ok || !payload?.review) {
        setEditV1Error(t(submitErrorKey(payload?.code, 'errEditFailed')));
        return;
      }
      handleReviewEdited(payload.review as ReviewItem);
    } catch {
      setEditV1Error(t('errNetworkFailed'));
    } finally {
      setSavingV1Edit(false);
    }
  }

  async function handleConfirmDelete(reviewId: string) {
    if (getOwnRecordValue(deletingIds, reviewId)) return;
    setDeletingIds((prev) =>
      isSafeRecordKey(reviewId) ? { ...prev, [reviewId]: true } : prev
    );
    setMutationError(null);
    try {
      const res = await fetch(`/api/v1/rate/reviews/${reviewId}`, {
        method: 'DELETE',
        headers: await jsonWriteHeaders(),
        redirect: 'error',
      });
      if (res.status === 401) {
        cancelUnreadResponseBody(res);
        setMutationError(t('errLoginRequired'));
        return;
      }
      const payload = await res.json().catch(() => null);
      if (!res.ok || !payload?.ok) {
        setMutationError(t(submitErrorKey(payload?.code, 'errDeleteFailed')));
        return;
      }
      removeReviewAcrossLists(reviewId);
      setAllKnownTotalCount((prev) =>
        prev !== null ? Math.max(0, prev - 1) : null
      );
      const idLower = reviewId.toLowerCase();
      setMyReviewIds((prev) => {
        if (!prev.has(idLower)) return prev;
        const next = new Set(prev);
        next.delete(idLower);
        return next;
      });
      setSessionOwnedReviewIds((prev) => {
        if (!prev.has(idLower)) return prev;
        const next = new Set(prev);
        next.delete(idLower);
        return next;
      });
      setMyValues((prev) => deleteOwnRecordKey(prev, idLower));
      try {
        const cacheKey = `${LOCAL_REVIEWS_PREFIX}${masterProductId || productSlug || productName}`;
        const existingLocal = parseStoredLocalReviews(
          window.localStorage.getItem(cacheKey)
        );
        const nextLocal = existingLocal.filter((item) => item.id !== reviewId);
        window.localStorage.setItem(cacheKey, JSON.stringify(nextLocal));
      } catch {
        // Ignore storage errors
      }
      setConfirmDeleteReviewId(null);
      if (editingReviewId === reviewId) setEditingReviewId(null);
      setSubmitSuccess(t('deleteSuccessNotice'));
    } catch {
      setMutationError(t('errNetworkFailed'));
    } finally {
      setDeletingIds((prev) => deleteOwnRecordKey(prev, reviewId));
    }
  }

  const [copiedReviewsMd, setCopiedReviewsMd] = useState(false);

  const handleCopyReviewsMarkdown = async () => {
    if (
      typeof navigator === 'undefined' ||
      filteredAndSortedReviews.length === 0
    )
      return;
    const md = buildJReviewsMarkdown({
      productName,
      reviews: filteredAndSortedReviews,
      radarSignal,
      locale,
    });

    try {
      await navigator.clipboard.writeText(md);
      setCopiedReviewsMd(true);
      setTimeout(() => setCopiedReviewsMd(false), 2500);
    } catch {
      // Ignore clipboard failure
    }
  };

  const handleDownloadReviewsCsv = () => {
    if (
      typeof document === 'undefined' ||
      filteredAndSortedReviews.length === 0
    )
      return;
    const headers = [
      'ReviewID',
      'Author',
      'ReviewerType',
      'RatingStar',
      'HelpfulnessWeight',
      'IncludeInRating',
      'FlagCategory',
      'Verdict',
      'Upvotes',
      'Downvotes',
      'CreatedAt',
      ...RADAR_CSV_HEADERS,
      'Comment',
    ];
    const rows = filteredAndSortedReviews.map((r) => [
      r.id,
      r.author_name,
      r.reviewer_type,
      String(r.rating_star),
      r.helpfulness_weight.toFixed(2),
      r.include_in_rating ? 'true' : 'false',
      reviewBadgeKind(r),
      r.verdict || 'authentic',
      String(r.upvotes),
      String(r.downvotes),
      r.created_at,
      ...radarCsvCells(radarSignal),
      r.comment.replace(/\r?\n/g, ' '),
    ]);
    const csvContent =
      '\uFEFF' +
      [
        headers.map(escapeCsvCell).join(','),
        ...rows.map((row) => row.map(escapeCsvCell).join(',')),
      ].join('\r\n');

    const safeExportSlug = sanitizeJReviewsExportSlug(productSlug);
    const blob = new Blob([csvContent], { type: 'text/csv;charset=utf-8;' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `rate-reviews-${safeExportSlug}.csv`;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    URL.revokeObjectURL(url);
  };

  const handleDownloadReviewsJson = () => {
    if (
      typeof document === 'undefined' ||
      filteredAndSortedReviews.length === 0
    )
      return;
    const safeExportSlug = sanitizeJReviewsExportSlug(productSlug);
    const payload = {
      source: 'Rate.vn AI-checked buyer reviews',
      productSlug: safeExportSlug,
      productName,
      exportedAt: new Date().toISOString(),
      deal_radar: radarExportFields(radarSignal),
      reviewCount: filteredAndSortedReviews.length,
      reviews: filteredAndSortedReviews,
    };
    const blob = new Blob([JSON.stringify(payload, null, 2)], {
      type: 'application/json;charset=utf-8;',
    });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `rate-reviews-${safeExportSlug}.json`;
    a.click();
    URL.revokeObjectURL(url);
  };

  // The compact summary card (DOS/Rate#2064, #3428): one card when anything is
  // rated, one muted line when nothing is.
  const overallStars = displayRating(liveScores.overall);
  const expertSourceCount =
    counts.expert > 0 ? counts.expert : safeExpertCitations.length;
  const hasExpertData =
    displayRating(liveScores.expert) != null || safeExpertCitations.length > 0;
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
  const summaryCriteria = liveScores.criteriaAverages.filter(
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
    displayRating(liveScores.bayesianUser) != null ||
    hasExpertData ||
    effectiveStarCounts.total > 0 ||
    summaryCriteria.length > 0;
  const mostMentionedChips = useMemo(
    () =>
      buildMostMentionedChips({
        productPoints,
        criteriaLabels: shownCriteriaMeta,
        maxChips: productPoints?.length ? 6 : 4,
      }),
    [productPoints, shownCriteriaMeta]
  );
  const totalPages = Math.max(
    1,
    Math.ceil(filteredAndSortedReviews.length / REVIEWS_PER_PAGE)
  );
  const safePage = Math.min(currentPage, totalPages);
  const pageStartIndex = (safePage - 1) * REVIEWS_PER_PAGE;
  const paginatedReviews = filteredAndSortedReviews.slice(
    pageStartIndex,
    pageStartIndex + REVIEWS_PER_PAGE
  );
  const paginationItems = buildPaginationItems(safePage, totalPages);
  const hasAiSummarySection =
    !hasAnalyzedReviews ||
    (!hasSummaryData && hasAnalyzedReviews) ||
    Boolean(summary.ai_summary) ||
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
                sanitizeJReviewsPercentage(summary.authentic_pct),
                locale
              ),
            })}
          </Badge>
          <Badge variant="warning">
            {t('suspiciousPctBadge', {
              pct: formatPlainPercent(
                sanitizeJReviewsPercentage(summary.suspicious_pct),
                locale
              ),
            })}
          </Badge>
          <Badge variant="danger">
            {t('fakePctBadge', {
              pct: formatPlainPercent(
                sanitizeJReviewsPercentage(summary.fake_pct),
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
            width: `${sanitizeJReviewsPercentage(summary.authentic_pct)}%`,
          }}
        />
        <div
          className="h-full bg-status-warn-fg"
          style={{
            width: `${sanitizeJReviewsPercentage(summary.suspicious_pct)}%`,
          }}
        />
        <div
          className="h-full bg-status-bad-fg"
          style={{
            width: `${sanitizeJReviewsPercentage(summary.fake_pct)}%`,
          }}
        />
      </div>
    </div>
  ) : null;

  const {
    hasUnloadedReviews,
    showLoadedScopeForIgnored,
    scopeKey: authenticCountScopeKey,
  } = counts;

  const safeStoredUserRatingWeighted =
    typeof storedUserRatingWeighted === 'number' &&
    Number.isFinite(storedUserRatingWeighted) &&
    storedUserRatingWeighted > 0 &&
    storedUserRatingWeighted <= 5
      ? storedUserRatingWeighted
      : null;
  const summaryUserWeightedAvg =
    safeStoredUserRatingWeighted ?? liveScores.user;
  const userAvgScoreText =
    summaryUserWeightedAvg != null
      ? `★ ${formatRatingValue(summaryUserWeightedAvg, locale, 2)}`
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
            // The cs decimal comma (DOS/Rate#1411).
            avgScore: userAvgScoreText,
          })
      : undefined;

  return (
    <Card id="jreviews-section" className="p-[16px] shadow-sm md:p-[24px]">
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
          <ExportMenu label={t('exportMenu')}>
            {(close) => (
              <>
                <button
                  type="button"
                  onClick={handleCopyReviewsMarkdown}
                  data-testid="copy-reviews-md-btn"
                >
                  {copiedReviewsMd
                    ? t('copiedReviewsMd')
                    : t('copyReviewsMdBtn')}
                </button>
                <button
                  type="button"
                  onClick={() => {
                    handleDownloadReviewsCsv();
                    close();
                  }}
                  data-testid="download-reviews-csv-btn"
                >
                  {t('exportReviewsCsvBtn')}
                </button>
                <button
                  type="button"
                  onClick={() => {
                    handleDownloadReviewsJson();
                    close();
                  }}
                  data-testid="download-reviews-json-btn"
                >
                  {t('exportJsonBtn')}
                </button>
              </>
            )}
          </ExportMenu>
          {/* v2 rates a category's own criteria: a category without a
              list has no form, as the RPC refuses it (DOS/Rate#1544). */}
          {canWriteReview && (
            <Button
              type="button"
              variant="primary"
              size="sm"
              className="min-h-11 sm:min-h-9"
              aria-expanded={showWriteForm}
              aria-controls={showWriteForm ? writeFormId : undefined}
              onClick={() => {
                setShowWriteForm((v) => !v);
                setSubmitError(null);
              }}
            >
              {showWriteForm ? t('closeFormBtn') : t('openWriteFormBtn')}
            </Button>
          )}
        </div>
      </div>

      {submitSuccess && (
        <div
          className="mb-[16px] flex items-center justify-between gap-[8px] rounded-[10px] border-[1px] border-solid border-status-good-fg/35 bg-status-good-bg px-[12px] py-[8px] text-[13px] font-medium text-status-good-fg"
          data-testid="review-mutation-success"
        >
          <span className="flex items-center gap-[6px]">
            <ProductUiIcon
              name="checkCircle"
              aria-hidden="true"
              className="shrink-0"
            />
            {submitSuccess}
          </span>
          <Button
            type="button"
            variant="ghost"
            size="icon"
            className="h-11 w-11 shrink-0 text-status-good-fg hover:bg-status-good-fg/10 sm:h-9 sm:w-9"
            aria-label={t('closeAlertAria')}
            onClick={() => setSubmitSuccess(null)}
          >
            <ProductUiIcon name="x" aria-hidden="true" size={18} />
          </Button>
        </div>
      )}

      {mutationError && (
        <div
          role="alert"
          className="mb-[16px] flex items-center justify-between gap-[8px] rounded-[10px] border-[1px] border-solid border-status-bad-fg/35 bg-status-bad-bg px-[12px] py-[8px] text-[13px] font-medium text-status-bad-fg"
          data-testid="review-mutation-error"
        >
          <span className="flex flex-wrap items-center gap-[6px]">
            <ProductUiIcon
              name="exclamationTriangle"
              aria-hidden="true"
              className="shrink-0"
            />
            <span>{mutationError}</span>
            {mutationError === t('errLoginRequired') && (
              <IntentLink
                href={buildReviewSignInHref()}
                data-testid="review-signin-cta"
                className="rounded-[4px] font-semibold text-status-bad-fg underline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus-ring"
              >
                {t('signInToContinueCta')}
              </IntentLink>
            )}
          </span>
          <Button
            type="button"
            variant="ghost"
            size="icon"
            className="h-11 w-11 shrink-0 text-status-bad-fg hover:bg-status-bad-fg/10 sm:h-9 sm:w-9"
            aria-label={t('closeAlertAria')}
            onClick={() => setMutationError(null)}
          >
            <ProductUiIcon name="x" aria-hidden="true" size={18} />
          </Button>
        </div>
      )}

      {/* Review form v2 behind its flag (DOS/Rate#1544) */}
      {canWriteReview && showWriteForm && v2Enabled && (
        <div id={writeFormId}>
          <Suspense
            fallback={<div className="min-h-[200px]" aria-busy="true" />}
          >
            <LazyReviewFormV2
              key={masterProductId ?? productSlug ?? productName}
              masterProductId={masterProductId}
              productName={productName}
              categorySlug={cleanReviewCategorySlug ?? undefined}
              defaultAuthorName={t('defaultAuthorName')}
              onStored={handleReviewStored}
            />
          </Suspense>
        </div>
      )}

      {/* Interactive 5-Criteria Write Review Form */}
      {canWriteReview && showWriteForm && !v2Enabled && (
        <form
          id={writeFormId}
          onSubmit={handleSubmitCommunityReview}
          className="mb-[24px] rounded-[14px] border-[1px] border-solid border-ink-primary/25 bg-elevated p-[20px] sm:p-[24px]"
        >
          <div className="mb-[12px] flex items-center justify-between gap-[8px]">
            <h3 className="mt-[0px]! mb-[0px]! text-[16px]! leading-[1.35]! font-bold! text-fg-primary!">
              {t('writeFormHeading', { productName })}
            </h3>
            <Badge variant="brand">{t('aiModerationBadge')}</Badge>
          </div>

          <p
            data-testid="review-independent-disclosure"
            className="mt-[0px]! mb-[12px]! rounded-[10px] border-[1px] border-solid border-border-subtle bg-surface px-[12px] py-[8px] text-[12px]! leading-[1.5]! text-fg-secondary!"
          >
            {t('independentDisclosureNote')}
          </p>

          {submitError && (
            <div className="mb-[12px] flex flex-wrap items-center gap-[8px] rounded-[10px] border-[1px] border-solid border-status-bad-fg/35 bg-status-bad-bg px-[12px] py-[8px] text-[13px] font-medium text-status-bad-fg">
              <ProductUiIcon
                name="exclamationTriangle"
                aria-hidden="true"
                className="shrink-0"
              />
              <span>{submitError}</span>
              {submitError === t('errLoginRequired') && (
                <IntentLink
                  href={buildReviewSignInHref()}
                  data-testid="review-signin-cta"
                  className="ml-auto shrink-0 rounded-[4px] font-semibold text-status-bad-fg underline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus-ring"
                >
                  {t('signInToContinueCta')}
                </IntentLink>
              )}
            </div>
          )}

          <div className="mb-[12px] grid grid-cols-1 gap-[12px] md:grid-cols-2">
            <div>
              <label
                className="mb-[4px] block text-[13px] font-semibold text-fg-primary"
                htmlFor={`${fieldId}-author`}
              >
                {t('authorNameLabel')}
              </label>
              <Input
                id={`${fieldId}-author`}
                type="text"
                value={authorName}
                onChange={(e) => setAuthorName(e.target.value)}
                placeholder={t('authorNamePlaceholder')}
                className="min-h-11 text-[13px] sm:h-9 sm:min-h-9"
                maxLength={80}
              />
            </div>
            <div>
              <label
                className="mb-[4px] block text-[13px] font-semibold text-fg-primary"
                htmlFor={`${fieldId}-variation`}
              >
                {t('variationLabel')}
              </label>
              <Input
                id={`${fieldId}-variation`}
                type="text"
                value={variation}
                onChange={(e) => setVariation(e.target.value)}
                placeholder={t('variationPlaceholder')}
                className="min-h-11 text-[13px] sm:h-9 sm:min-h-9"
                maxLength={100}
              />
            </div>
          </div>

          {/* 5 Criteria Sliders / Star Selectors */}
          <div className="mb-[12px] rounded-[10px] border-[1px] border-solid border-border-subtle bg-surface p-[12px]">
            <div className="mb-[8px] text-[13px] font-semibold text-fg-primary">
              {t('rate5CriteriaPrompt')}
            </div>
            <div className="grid grid-cols-1 gap-[8px] sm:grid-cols-2 md:grid-cols-3 lg:grid-cols-5">
              {criteriaMeta.map((crit) => {
                const score = criteriaScores[crit.key] ?? 5;
                return (
                  <div
                    key={crit.key}
                    className="h-full rounded-[10px] border-[1px] border-solid border-border-subtle bg-elevated p-[8px]"
                  >
                    <div className="mb-[4px] text-[13px] text-fg-secondary">
                      {crit.label}
                    </div>
                    <div className="flex items-center justify-between gap-[4px]">
                      <div
                        className="inline-flex items-center gap-[2px]"
                        role="group"
                        aria-label={crit.label}
                      >
                        {[1, 2, 3, 4, 5].map((star) => (
                          <Button
                            key={star}
                            type="button"
                            variant={star <= score ? 'warning' : 'outline'}
                            size="sm"
                            className="min-h-11 min-w-9 px-[7px] py-[0px] sm:h-7 sm:min-h-[24px] sm:min-w-0"
                            aria-pressed={star === score}
                            aria-label={`${crit.label}: ${star}/5 ★`}
                            onClick={() =>
                              setCriteriaScores((prev) => ({
                                ...prev,
                                [crit.key]: star,
                              }))
                            }
                          >
                            ★
                          </Button>
                        ))}
                      </div>
                      <span className="ml-[4px] text-[13px] font-bold text-fg-primary">
                        {score}/5
                      </span>
                    </div>
                  </div>
                );
              })}
            </div>
          </div>

          <div className="mb-[12px]">
            <label
              className="mb-[4px] block text-[13px] font-semibold text-fg-primary"
              htmlFor={`${fieldId}-comment`}
            >
              {t('commentLabel')}
            </label>
            <textarea
              id={`${fieldId}-comment`}
              rows={3}
              value={comment}
              onChange={(e) => setComment(e.target.value)}
              placeholder={t('commentPlaceholder')}
              className="w-full min-w-0 rounded-[var(--rate-radius-btn)] border-[1px] border-solid border-[var(--rate-input-border)] bg-surface px-[12px] py-[8px] text-[13px] text-fg-primary placeholder:text-fg-muted focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-focus-ring"
              required
            />
          </div>

          <div className="flex items-center justify-between gap-[8px]">
            <span className="text-[13px] text-fg-secondary">
              {t('avg5CriteriaLabel')}{' '}
              <strong className="text-ink-primary">
                {formatRatingValue(
                  Object.values(criteriaScores).reduce((a, b) => a + b, 0) /
                    Object.values(criteriaScores).length,
                  locale,
                  1
                )}{' '}
                ★
              </strong>
            </span>
            <Button
              type="submit"
              variant="primary"
              size="sm"
              className="min-h-11 sm:min-h-9"
              disabled={submittingReview}
            >
              {submittingReview ? t('submittingAiBtn') : t('submitJReviewsBtn')}
            </Button>
          </div>
        </form>
      )}

      {authNotice && (
        <div className="mb-[16px] flex items-center justify-between gap-[8px] rounded-[10px] border-[1px] border-solid border-status-info-fg/35 bg-status-info-bg px-[12px] py-[8px] text-[13px] font-medium text-status-info-fg">
          <span className="flex flex-wrap items-center gap-[6px]">
            <ProductUiIcon
              name="infoCircle"
              aria-hidden="true"
              className="shrink-0"
            />
            <span>{authNotice}</span>
            {authNotice === t('authVoteNotice') && (
              <IntentLink
                href={buildReviewSignInHref()}
                data-testid="review-signin-cta"
                className="rounded-[4px] font-semibold text-status-info-fg underline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus-ring"
              >
                {t('signInToContinueCta')}
              </IntentLink>
            )}
          </span>
          <Button
            type="button"
            variant="ghost"
            size="icon"
            className="h-11 w-11 shrink-0 text-status-info-fg hover:bg-status-info-fg/10 sm:h-9 sm:w-9"
            aria-label={t('closeAlertAria')}
            onClick={() => setAuthNotice(null)}
          >
            <ProductUiIcon name="x" aria-hidden="true" size={18} />
          </Button>
        </div>
      )}

      {/* Part 1: Compact 2-Column Score Overview (DOS/Rate#3438, Mockup v5).
          Left: overall score + 5 boxed stars + 5..1 histogram.
          Right: compact Expert/User + 2x2 criteria bars + inline AI Authenticity bar.
          Every rating is stars on a 5-star scale (JOY, 2026-12-01). */}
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
                    value={liveScores.overall}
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

              {/* 5..1 star histogram: thin clickable bars, one button per tier. */}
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
                    const isSelected = starFilter === star;
                    return (
                      <button
                        key={star}
                        type="button"
                        aria-pressed={isSelected}
                        data-testid={`review-star-histogram-btn-${star}`}
                        onClick={() =>
                          handleSelectStarFilter(isSelected ? 'all' : star)
                        }
                        className={`rate-rv-hist-row${isSelected ? ' is-selected' : ''}${count === 0 ? ' is-empty' : ''}`}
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
              {/* Compact User vs Expert score breakdown + 2x2 criteria bars */}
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
                        value={liveScores.bayesianUser}
                        count={
                          liveScores.bayesianUser != null &&
                          counts.authentic > 0
                            ? counts.authentic
                            : null
                        }
                        size="sm"
                        emptyLabel={t('notAvailableShort')}
                        testId="jreviews-user-score"
                        // How the score is computed, kept as a tooltip (DOS/Rate#1528).
                        title={userScoreTitle}
                      />
                      {authenticCountScopeKey &&
                        liveScores.bayesianUser != null &&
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

                  {/* Compact 2x2 criteria bars grid */}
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
                          const isCriterionSelected =
                            canFilterPoints &&
                            selectedPointCriterion === crit.key;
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
                              aria-pressed={isCriterionSelected}
                              aria-describedby={`${fieldId}-points-filter-desc`}
                              data-criterion-card={crit.key}
                              data-testid={`jreviews-criterion-${crit.key}`}
                              onClick={() =>
                                setSelectedPointCriterion((prev) =>
                                  prev === crit.key ? null : crit.key
                                )
                              }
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
                      {/* The expert score is stored 0-10 and kept 0-5 here, so it
                          prints as stars like the buyer rating, never as x/10. */}
                      <StarRating
                        value={liveScores.expert}
                        count={
                          liveScores.expert != null && expertSourceCount > 0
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
                    {expertReviewSummary && liveScores.expert != null && (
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

              {/* Compact inline AI Authenticity segmented bar (Mockup v5 Part 1) */}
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
                  liveScores.confidenceTier === 'high'
                    ? 'success'
                    : liveScores.confidenceTier === 'medium'
                      ? 'info'
                      : liveScores.confidenceTier === 'low'
                        ? 'warning'
                        : 'secondary'
                }
                title={t('bayesianConfidenceTooltip', {
                  pct: formatPlainPercent(
                    Math.round(liveScores.bayesianConfidence * 100),
                    locale
                  ),
                })}
              >
                <ProductUiIcon name="barChart" aria-hidden="true" />
                {liveScores.confidenceLabel} (
                {formatPercent(
                  Math.round(liveScores.bayesianConfidence * 100),
                  locale
                )}
                )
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
                blendNoteKey(liveScores.blendMode, {
                  isAutomatedBenchmark: effectiveAutomatedBenchmarkOnly,
                })
              )}
            >
              {t(
                blendNoteKey(liveScores.blendMode, {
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

      {/* Part 2: AI Summary + Unboxed 2-Column Overall Pros/Cons (Mockup v5) */}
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

          {summary.ai_summary && (
            <p
              data-testid="review-ai-verdict"
              className={`${showLegacyProsCons || pointsOverview ? 'mt-[0px]! mb-[12px]!' : 'm-[0px]!'} text-[13.5px] leading-[1.55]!`}
            >
              <strong>{t('aiSummaryPrefix')}</strong>{' '}
              <AnalyzerText text={summary.ai_summary} />
            </p>
          )}

          {/* Product Pros & Cons from rate.product_points (DOS/Rate#1624) */}
          <ProductPointsBlock
            points={productPoints}
            categorySlug={effectiveCategorySlug}
            pointsReviewCount={productPointsReviewCount}
            selectedCriterion={selectedPointCriterion}
            onSelectCriterion={setSelectedPointCriterion}
          />

          {showLegacyProsCons && (
            <div className="rate-points-grid is-dual border-t border-border-subtle pt-[12px]">
              <div className="rate-points-col min-w-0">
                <div
                  className={`${styles.cpct} ${styles.cpcp} mb-[6px] text-xs`}
                >
                  {t('prosHeading')}
                </div>
                {summary.pros.length === 0 ? (
                  <div className="text-[13px] text-fg-secondary">
                    {t('prosEmpty')}
                  </div>
                ) : (
                  <ul
                    className={`list-none ${styles.cpcl} gap-[6px] text-[13px] leading-[1.45] text-fg-primary`}
                  >
                    {summary.pros.map((pro, idx) => (
                      <li key={idx} className={styles.cpci}>
                        <span
                          className="rate-verdict-sign is-pro"
                          aria-hidden="true"
                        >
                          +
                        </span>
                        <span className="min-w-0 flex-1">
                          <AnalyzerText text={pro} />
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
                {summary.cons.length === 0 ? (
                  <div className="text-[13px] text-fg-secondary">
                    {t('consEmpty')}
                  </div>
                ) : (
                  <ul
                    className={`list-none ${styles.cpcl} gap-[6px] text-[13px] leading-[1.45] text-fg-primary`}
                  >
                    {summary.cons.map((con, idx) => (
                      <li key={idx} className={styles.cpci}>
                        <span
                          className="rate-verdict-sign is-con"
                          aria-hidden="true"
                        >
                          {'\u2212'}
                        </span>
                        <span className="min-w-0 flex-1">
                          <AnalyzerText text={con} />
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

      {liveScores.starAnomaly.isAnomalous && (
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
                liveScores.starAnomaly.fiveStarRatioPct,
                locale
              ),
              lowEffortPct: formatPlainPercent(
                liveScores.starAnomaly.lowEffortOrSeedingRatioPct,
                locale
              ),
            })}
          </span>
        </div>
      )}

      {/* Part 3: Filter Tabs, Search, Sort & Top Mentions DIRECTLY ABOVE Review List */}
      <div
        className="flex flex-col gap-[10px] pt-[14px] pb-[12px]"
        data-testid="reviews-filter-bar"
      >
        <div className={styles.cr}>
          {/* Filter toggles only render when expert reviews exist alongside
              buyer reviews; filtered-out fake/spam reviews are never shown
              in the review list (DOS/Rate#3839). */}
          {counts.expert > 0 && (
            <div
              className={styles.tg}
              role="group"
              aria-label={t('filterGroupAria')}
            >
              <button
                type="button"
                className={`${styles.tb}${effectiveTab === 'all' ? ` ${styles.tba}` : ''}`}
                onClick={() => {
                  activeTabRef.current = 'all';
                  setActiveTab('all');
                  goToPage(1);
                }}
                aria-pressed={effectiveTab === 'all'}
              >
                {t('tabAll', { count: counts.all })}
              </button>
              <button
                type="button"
                className={`${styles.tb}${effectiveTab === 'authentic' ? ` ${styles.tba}` : ''}`}
                onClick={() => {
                  activeTabRef.current = 'authentic';
                  setActiveTab('authentic');
                  goToPage(1);
                }}
                aria-pressed={effectiveTab === 'authentic'}
              >
                {t('tabAuthentic', { count: counts.authenticLoaded })}
              </button>
              <button
                type="button"
                className={`${styles.tb}${effectiveTab === 'expert' ? ` ${styles.tba}` : ''}`}
                onClick={() => {
                  activeTabRef.current = 'expert';
                  setActiveTab('expert');
                  goToPage(1);
                }}
                aria-pressed={effectiveTab === 'expert'}
              >
                {t('tabExpert', { count: counts.expert })}
              </button>
            </div>
          )}

          <div className={styles.sr}>
            <input
              type="search"
              value={searchKeyword}
              onChange={(e) => {
                setSearchKeyword(e.target.value);
                goToPage(1);
              }}
              placeholder={t('searchReviewsPlaceholder')}
              className={`${styles.si} border-[1px] border-solid border-[var(--rate-input-border)] focus-visible:outline-2 focus-visible:outline-focus-ring`}
              aria-label={t('searchReviewsAria')}
            />
            <Select
              id="review-sort-select"
              size="sm"
              value={sortMode}
              onChange={(e) => {
                setSortMode(e.target.value as SortMode);
                goToPage(1);
              }}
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

        {/* Trustpilot-style Most Mentioned keyword chips + compact star filter */}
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
              {mostMentionedChips.map((chip) => {
                const isActive =
                  searchKeyword.trim().toLowerCase() ===
                  chip.keyword.toLowerCase();
                return (
                  <button
                    key={chip.keyword}
                    type="button"
                    aria-pressed={isActive}
                    className={`${styles.mc}${isActive ? ` ${styles.mca}` : ''}`}
                    onClick={() => {
                      setSearchKeyword(isActive ? '' : chip.keyword);
                      goToPage(1);
                    }}
                  >
                    {chip.label}
                    {chip.count != null
                      ? ` (${formatNumber(chip.count, locale)})`
                      : ''}
                  </button>
                );
              })}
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
              ).map((tier) => (
                <button
                  key={String(tier.id)}
                  type="button"
                  className={`${styles.sp}${starFilter === tier.id ? ` ${styles.spa}` : ''}`}
                  aria-pressed={starFilter === tier.id}
                  onClick={() =>
                    handleSelectStarFilter(
                      tier.id === 'all'
                        ? 'all'
                        : starFilter === tier.id
                          ? 'all'
                          : tier.id
                    )
                  }
                >
                  {tier.label}
                </button>
              ))}
            </div>
            {(searchKeyword.trim() !== '' || starFilter !== 'all') && (
              <Button
                type="button"
                variant="ghost"
                size="sm"
                onClick={() => {
                  setSearchKeyword('');
                  handleSelectStarFilter('all');
                }}
                className="min-h-11 text-ink-danger sm:min-h-9"
              >
                {t('clearFilterBtn')}
              </Button>
            )}
          </div>
        </div>

        {activeNextCursor && (
          <p
            className="mb-[0px]! text-[12.5px]! text-fg-secondary!"
            data-testid="reviews-loaded-scope-note"
          >
            {activeKnownTotalCount != null &&
            activeKnownTotalCount > activeSourceReviews.length
              ? t('loadedReviewsScopeWithTotal', {
                  loaded: formatPlainNumber(activeSourceReviews.length, locale),
                  total: formatPlainNumber(activeKnownTotalCount, locale),
                })
              : t('loadedReviewsScope', {
                  loaded: formatPlainNumber(activeSourceReviews.length, locale),
                })}
          </p>
        )}
      </div>

      {starFilterLoading && (
        <div
          role="status"
          aria-live="polite"
          data-testid="star-filter-loading"
          className="mb-[12px] flex items-center justify-center gap-[8px] rounded-[14px] border-[1px] border-solid border-border-subtle bg-elevated px-[12px] py-[12px] text-[13px] text-fg-secondary"
        >
          <span
            className="inline-block h-4 w-4 animate-spin rounded-[50%] border-2 border-current border-r-[transparent] motion-reduce:animate-none"
            aria-hidden="true"
          />
          <span>{t('loadingStarReviews')}</span>
        </div>
      )}

      {starFilterError && typeof starFilter === 'number' && (
        <div
          role="alert"
          data-testid="star-filter-error"
          className="mb-[12px] flex flex-wrap items-center justify-between gap-[8px] rounded-[10px] border-[1px] border-solid border-status-warn-fg/35 bg-status-warn-bg px-[12px] py-[8px] text-[13px] text-status-warn-fg"
        >
          <span>{starFilterError}</span>
          <Button
            type="button"
            variant="outline"
            size="sm"
            className="min-h-11 sm:min-h-9"
            onClick={() => void fetchStarSlice(starFilter)}
            data-testid="star-filter-retry-btn"
          >
            {t('retryStarFilterBtn')}
          </Button>
        </div>
      )}

      {/* Part 4: Structured Review Cards List (Mockup v5) */}
      {starFilterLoading ? null : filteredAndSortedReviews.length === 0 ? (
        <div className="rounded-[14px] bg-elevated py-[40px] text-center">
          <p className="mb-[0px]! text-[14px]! text-fg-secondary!">
            {t('noMatchingReviews')}
          </p>
        </div>
      ) : (
        // Phones show the first three reviews until the reader expands the
        // rest; all on the current page stay in the HTML (DOS/Rate#1469).
        <PhoneCollapsible
          className="grid grid-cols-1 gap-[12px] md:grid-cols-2"
          showMoreLabel={t('reviewsShowMore', {
            count: Math.max(0, paginatedReviews.length - 3),
          })}
          showLessLabel={t('reviewsShowLess')}
          collapsible={paginatedReviews.length > 3}
        >
          {paginatedReviews.map((rev) => {
            const flagMeta =
              getOwnRecordValue(flagMetaMap, reviewBadgeKind(rev)) ??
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
            const myVote =
              getOwnRecordValue(optimisticUserVotes, rev.id) ?? null;
            const isPending = Boolean(getOwnRecordValue(pendingIds, rev.id));
            const isZeroWeight =
              !rev.include_in_rating || rev.helpfulness_weight <= 0;
            const tier = shownReviewTier(rev);
            const tierKey = reviewTierBadgeKey(tier);
            const myValue = getOwnRecordValue(myValues, rev.id.toLowerCase());
            const myGaps = myValue
              ? shownReviewValueGaps(
                  myValue.gaps,
                  v2Enabled
                    ? hasRatingCriteria(cleanReviewCategorySlug)
                    : hasRatingCriteria(effectiveCategorySlug)
                )
              : [];
            const idLower = rev.id.toLowerCase();
            const isOwnReview =
              myReviewIds.has(idLower) || sessionOwnedReviewIds.has(idLower);
            const isEditingThis = editingReviewId === rev.id;
            const isConfirmingDelete = confirmDeleteReviewId === rev.id;
            const isDeletingThis = Boolean(
              getOwnRecordValue(deletingIds, rev.id)
            );
            const useV2Editor =
              hasRatingCriteria(cleanReviewCategorySlug) ||
              rev.criteria_version != null;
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
            const revProsCons = extractReviewProsCons(rev);
            const hasRevProsCons =
              revProsCons.pros.length > 0 || revProsCons.cons.length > 0;
            const normalizedRevCriteria = normalizeReviewCriteriaRatings(
              effectiveCategorySlug,
              rev.criteria_ratings,
              rev.criteria_version
            );
            // Labels from the list this review was written with.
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

            return (
              <Card
                key={rev.id}
                data-testid="review-card"
                tone="surface"
                className={`${styles.cd} shadow-sm`}
              >
                <div className={styles.cbd}>
                  {/* Card Part 1: Header (Author + Role + Date + 5 Boxed Stars) */}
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

                  {/* Second Row: Flag Category Badge + JReviews Weight Badge */}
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
                    {isOwnReview && (
                      <div className="ml-auto inline-flex items-center gap-[4px]">
                        <Button
                          type="button"
                          variant="outline"
                          size="sm"
                          className="min-h-11 sm:min-h-9"
                          disabled={isDeletingThis}
                          aria-expanded={isEditingThis}
                          onClick={() =>
                            isEditingThis
                              ? setEditingReviewId(null)
                              : startEditingReview(rev)
                          }
                          data-testid="review-edit-btn"
                        >
                          <ProductUiIcon name="pencil" aria-hidden="true" />
                          {t('editReviewBtn')}
                        </Button>
                        <Button
                          type="button"
                          variant="outline-primary"
                          size="sm"
                          className="min-h-11 sm:min-h-9"
                          disabled={isDeletingThis}
                          aria-expanded={isConfirmingDelete}
                          onClick={() => {
                            setConfirmDeleteReviewId(
                              isConfirmingDelete ? null : rev.id
                            );
                            setMutationError(null);
                          }}
                          data-testid="review-delete-btn"
                        >
                          <ProductUiIcon name="trash" aria-hidden="true" />
                          {t('deleteReviewBtn')}
                        </Button>
                      </div>
                    )}
                  </div>

                  {isConfirmingDelete && (
                    <div
                      role="alertdialog"
                      aria-label={t('deleteConfirmBtn')}
                      className="rounded-[10px] border-[1px] border-solid border-status-warn-fg/35 bg-status-warn-bg px-[12px] py-[8px] text-[13px] text-status-warn-fg"
                      data-testid="review-delete-confirm-box"
                    >
                      <p className="mb-[8px]! text-status-warn-fg!">
                        {t('deleteConfirmPrompt')}
                      </p>
                      <div className="flex justify-end gap-[8px]">
                        <Button
                          type="button"
                          variant="outline"
                          size="sm"
                          className="min-h-11 sm:min-h-9"
                          disabled={isDeletingThis}
                          onClick={() => setConfirmDeleteReviewId(null)}
                          data-testid="review-delete-cancel-btn"
                        >
                          {t('cancelEditBtn')}
                        </Button>
                        <Button
                          type="button"
                          variant="primary"
                          size="sm"
                          className="min-h-11 sm:min-h-9"
                          disabled={isDeletingThis}
                          onClick={() => void handleConfirmDelete(rev.id)}
                          data-testid="review-delete-confirm-btn"
                        >
                          {isDeletingThis
                            ? t('deletingReviewBtn')
                            : t('deleteConfirmBtn')}
                        </Button>
                      </div>
                    </div>
                  )}

                  {isEditingThis && useV2Editor && (
                    <Suspense
                      fallback={
                        <div className="min-h-[200px]" aria-busy="true" />
                      }
                    >
                      <LazyReviewFormV2
                        key={`edit-${rev.id}`}
                        masterProductId={masterProductId}
                        productName={productName}
                        categorySlug={
                          cleanReviewCategorySlug ??
                          effectiveCategorySlug ??
                          undefined
                        }
                        defaultAuthorName={t('defaultAuthorName')}
                        editingReview={{
                          ...rev,
                          criteria_ratings: normalizedRevCriteria as Record<
                            string,
                            number
                          >,
                        }}
                        onStored={handleReviewEdited}
                        onCancel={() => setEditingReviewId(null)}
                      />
                    </Suspense>
                  )}

                  {isEditingThis && !useV2Editor && (
                    <form
                      onSubmit={(e) => void handleLegacyV1EditSubmit(e, rev)}
                      data-testid="review-edit-form-v1"
                      className="rounded-[12px] border-[1px] border-solid border-ink-primary/25 bg-elevated p-[12px]"
                    >
                      <div className="mb-[8px] text-[13px] font-semibold text-fg-primary">
                        {t('editFormHeading', { productName })}
                      </div>
                      {editV1Error && (
                        <div
                          role="alert"
                          className="mb-[8px] flex flex-wrap items-center gap-[8px] rounded-[10px] border-[1px] border-solid border-status-bad-fg/35 bg-status-bad-bg px-[8px] py-[4px] text-[13px] text-status-bad-fg"
                        >
                          <span>{editV1Error}</span>
                          {editV1Error === t('errLoginRequired') && (
                            <IntentLink
                              href={buildReviewSignInHref()}
                              data-testid="review-signin-cta"
                              className="ml-auto shrink-0 rounded-[4px] font-semibold text-status-bad-fg underline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus-ring"
                            >
                              {t('signInToContinueCta')}
                            </IntentLink>
                          )}
                        </div>
                      )}
                      <div className="mb-[8px]">
                        <div
                          className="inline-flex items-center gap-[2px]"
                          role="group"
                          aria-label={t('rate5CriteriaPrompt')}
                        >
                          {[1, 2, 3, 4, 5].map((star) => (
                            <Button
                              key={star}
                              type="button"
                              variant={
                                star <= editV1Star ? 'warning' : 'outline'
                              }
                              size="sm"
                              className="min-h-11 min-w-9 px-[7px] py-[0px] sm:h-7 sm:min-h-[24px] sm:min-w-0"
                              aria-pressed={star === editV1Star}
                              aria-label={`${star}/5 ★`}
                              onClick={() => setEditV1Star(star)}
                            >
                              ★
                            </Button>
                          ))}
                        </div>
                      </div>
                      <div className="mb-[8px]">
                        <label
                          className="mb-[4px] block text-[13px] font-semibold text-fg-primary"
                          htmlFor={`${fieldId}-edit-var-${rev.id}`}
                        >
                          {t('variationLabel')}
                        </label>
                        <Input
                          id={`${fieldId}-edit-var-${rev.id}`}
                          type="text"
                          value={editV1Variation}
                          onChange={(e) => setEditV1Variation(e.target.value)}
                          maxLength={120}
                          className="min-h-11 text-[13px] sm:h-9 sm:min-h-9"
                        />
                      </div>
                      <div className="mb-[8px]">
                        <label
                          className="mb-[4px] block text-[13px] font-semibold text-fg-primary"
                          htmlFor={`${fieldId}-edit-comment-${rev.id}`}
                        >
                          {t('commentLabel')}
                        </label>
                        <textarea
                          id={`${fieldId}-edit-comment-${rev.id}`}
                          rows={3}
                          value={editV1Comment}
                          onChange={(e) => setEditV1Comment(e.target.value)}
                          className="w-full min-w-0 rounded-[var(--rate-radius-btn)] border-[1px] border-solid border-[var(--rate-input-border)] bg-surface px-[12px] py-[8px] text-[13px] text-fg-primary focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-focus-ring"
                          required
                        />
                      </div>
                      <div className="flex justify-end gap-[8px]">
                        <Button
                          type="button"
                          variant="outline"
                          size="sm"
                          className="min-h-11 sm:min-h-9"
                          disabled={savingV1Edit}
                          onClick={() => setEditingReviewId(null)}
                          data-testid="review-edit-cancel-btn"
                        >
                          {t('cancelEditBtn')}
                        </Button>
                        <Button
                          type="submit"
                          variant="primary"
                          size="sm"
                          className="min-h-11 sm:min-h-9"
                          disabled={savingV1Edit}
                          data-testid="review-edit-submit-btn"
                        >
                          {savingV1Edit ? t('savingEditBtn') : t('saveEditBtn')}
                        </Button>
                      </div>
                    </form>
                  )}

                  {/* The writer's own number and what would raise it; the
                      public sees only the tier (DOS/Rate#1547, D7). */}
                  {/* A gated review scores 0 with no gaps: its flag says why. */}
                  {myValue && (myValue.score > 0 || myGaps.length > 0) && (
                    <div
                      className="text-fg-secondary"
                      data-testid="my-review-value"
                    >
                      {t('myReviewValue', { score: myValue.score })}
                      {myGaps.length > 0 &&
                        ` · ${t('myReviewValueGaps', {
                          gaps: myGaps
                            .map((gap) => reviewValueGapKey(gap))
                            .filter((key) => key !== null)
                            .map((key) => t(key))
                            .join(', '),
                        })}`}
                    </div>
                  )}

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

                  {/* Card Part 2: Body (Comment + Photos + Seller Reply) */}
                  <p
                    className="mb-0! leading-normal! whitespace-pre-line text-fg-primary!"
                    lang={contentLang(rev.comment, locale)}
                  >
                    {rev.comment || t('emptyCommentPlaceholder')}
                  </p>

                  <ReviewPhotoStrip
                    images={rev.images}
                    authorLabel={rev.author_name.trim() || t('roleBuyerBadge')}
                  />

                  {/* Card Part 3: Multi-Line Pros & Cons 2-Column Block */}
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

                  {/* Card Part 4: Criteria Strip (Label + Single-Box StarRating) */}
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
                      <AnalyzerText text={rev.reason} />
                    </Card>
                  )}

                  {/* The 6-factor model's estimate is a reference, not the
                      weight the rating uses, so it is folded and says so;
                      the card shows one weight (DOS/Rate#1471, #596). */}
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

                {/* Bottom Row: JReviews Vote Bar (Helpful Up / Down / Report) */}
                <div className={styles.cf}>
                  <span className="text-[13px] text-fg-secondary">
                    {t('isHelpfulPrompt')}
                  </span>
                  <div className={styles.va}>
                    <Button
                      type="button"
                      variant={myVote === 'up' ? 'success' : 'outline'}
                      size="sm"
                      disabled={isPending}
                      aria-busy={isPending || undefined}
                      onClick={() => void handleVote(rev.id, 'up')}
                      aria-pressed={myVote === 'up'}
                      title={t('upvoteTitle')}
                    >
                      <ProductUiIcon name="handThumbsUp" aria-hidden="true" />
                      <span className="sr-only">
                        {t('upvoteBtnLabel', { count: rev.upvotes })}
                      </span>{' '}
                      <span aria-hidden="true">{rev.upvotes}</span>
                    </Button>
                    <Button
                      type="button"
                      variant={myVote === 'down' ? 'warning' : 'outline'}
                      size="sm"
                      disabled={isPending}
                      aria-busy={isPending || undefined}
                      onClick={() => void handleVote(rev.id, 'down')}
                      aria-pressed={myVote === 'down'}
                      title={t('downvoteTitle')}
                    >
                      <ProductUiIcon name="handThumbsDown" aria-hidden="true" />
                      <span className="sr-only">
                        {t('downvoteTitle')} ({rev.downvotes})
                      </span>{' '}
                      <span aria-hidden="true">{rev.downvotes}</span>
                    </Button>
                    <Button
                      ref={(node) => {
                        if (isSafeRecordKey(rev.id)) {
                          reportButtonRefs.current[rev.id] = node;
                        }
                      }}
                      type="button"
                      variant={
                        myVote === 'report' ? 'primary' : 'outline-primary'
                      }
                      size="sm"
                      disabled={isPending}
                      aria-busy={isPending || undefined}
                      onClick={() => {
                        if (myVote === 'report') {
                          void handleVote(rev.id, 'report');
                        } else {
                          setReportingReviewId(rev.id);
                        }
                      }}
                      aria-pressed={myVote === 'report'}
                      aria-haspopup={myVote === 'report' ? undefined : 'dialog'}
                      aria-expanded={
                        myVote === 'report'
                          ? undefined
                          : reportingReviewId === rev.id
                      }
                      aria-controls={
                        reportingReviewId === rev.id
                          ? reportDialogId
                          : undefined
                      }
                      title={t('reportTitle')}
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

      {/* Part 5: Clean Pagination Controls + Cursor Load-More */}
      {(totalPages > 1 || activeNextCursor || loadMoreError) && (
        <div
          className={`${styles.pb} gap-[10px]`}
          data-testid="reviews-pagination"
        >
          {totalPages > 1 || activeNextCursor ? (
            <nav
              className="inline-flex flex-wrap items-center gap-1"
              aria-label={t('paginationAria')}
            >
              <button
                type="button"
                className={styles.pg}
                disabled={safePage <= 1}
                aria-label={t('paginationPrev')}
                onClick={() => goToPage(Math.max(1, safePage - 1))}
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
                    onClick={() => goToPage(item)}
                  >
                    {item}
                  </button>
                )
              )}
              <button
                type="button"
                className={styles.pg}
                disabled={
                  loadingMore || (safePage >= totalPages && !activeNextCursor)
                }
                aria-label={t('paginationNext')}
                onClick={() => {
                  if (safePage < totalPages) {
                    goToPage(safePage + 1);
                  } else if (activeNextCursor) {
                    void handleLoadMoreReviews(safePage + 1);
                  }
                }}
              >
                →
              </button>
            </nav>
          ) : (
            <div />
          )}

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
            {loadMoreError && (
              <div
                role="alert"
                className="mb-[0px] rounded-[10px] border-[1px] border-solid border-status-warn-fg/35 bg-status-warn-bg px-[12px] py-[8px] text-[13px] text-status-warn-fg"
              >
                {loadMoreError}
              </div>
            )}
            {activeNextCursor && (
              <Button
                type="button"
                variant="outline"
                size="sm"
                className="min-h-11 sm:min-h-9"
                disabled={loadingMore}
                aria-busy={loadingMore}
                onClick={() => void handleLoadMoreReviews()}
                data-testid="load-more-reviews-btn"
              >
                {loadingMore
                  ? t('loadingMoreReviewsBtn')
                  : activeKnownTotalCount != null &&
                      activeKnownTotalCount > activeSourceReviews.length
                    ? t('loadMoreReviewsRemainingBtn', {
                        remaining:
                          activeKnownTotalCount - activeSourceReviews.length,
                      })
                    : t('loadMoreReviewsBtn')}
              </Button>
            )}
          </div>
        </div>
      )}

      {reportingReviewId && (
        <Suspense fallback={null}>
          <LazyReportReasonDialog
            dialogId={reportDialogId}
            reviewId={reportingReviewId}
            onClose={closeReportDialog}
            onSubmit={(reviewId, reason) => {
              closeReportDialog(true);
              void handleVote(reviewId, 'report', reason);
            }}
          />
        </Suspense>
      )}
    </Card>
  );
}
