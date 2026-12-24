export type AuthenticScopeKey =
  | 'authenticScopeAllVariants'
  | 'authenticScopeIncludesSocial'
  | 'authenticScopeWholeProduct';

export interface AuthenticSummaryReviewLike {
  readonly reviewer_type?: string | null;
  readonly include_in_rating?: boolean | null;
  readonly helpfulness_weight?: number | null;
}

export interface AuthenticSummaryStateInput {
  readonly safeAuthenticProp: number;
  readonly authenticReviewCountIsStored: boolean;
  readonly authenticLoaded: number;
  readonly sessionAuthenticDelta: number;
  readonly knownTotalReviewCount: number | null;
  readonly loadedReviewCount: number;
  readonly hasNextCursor: boolean;
  readonly ignoredReviewCountIsTotal: boolean;
  readonly hasMultipleVariants: boolean;
  readonly hasSocialReviews: boolean;
}

export interface AuthenticSummaryState {
  readonly authenticCount: number;
  readonly hasUnloadedReviews: boolean;
  readonly showLoadedScopeForIgnored: boolean;
  readonly scopeKey: AuthenticScopeKey | null;
}

export function isCountedAuthenticBuyerReview(
  review: AuthenticSummaryReviewLike | null | undefined
): boolean {
  if (!review) return false;
  return (
    review.reviewer_type !== 'expert' &&
    review.include_in_rating === true &&
    typeof review.helpfulness_weight === 'number' &&
    Number.isFinite(review.helpfulness_weight) &&
    review.helpfulness_weight > 0
  );
}

/**
 * Returns whether a review is eligible for the star histogram, headline count,
 * and star-distribution anomaly check (DOS/Rate#4708). Mirrors server-side
 * `isRawReviewEligibleForRating` so excluded fake/spam and zero-weight reviews
 * never inflate histogram bars.
 */
export function isReviewEligibleForHistogram(
  review: AuthenticSummaryReviewLike | null | undefined
): boolean {
  if (!review) return false;
  return (
    review.include_in_rating === true &&
    typeof review.helpfulness_weight === 'number' &&
    Number.isFinite(review.helpfulness_weight) &&
    review.helpfulness_weight > 0
  );
}

/**
 * Computes the idempotent per-review delta (-1, 0, or +1) relative to that
 * review's initial baseline counted status. Because it compares the latest
 * state against a fixed baseline rather than accumulating closure increments,
 * optimistic votes followed by server confirmation or rollback never drift.
 */
export function reconcileReviewAuthenticDelta(
  deltasById: ReadonlyMap<string, -1 | 1>,
  baselineCounted: boolean,
  reviewId: string,
  nextCounted: boolean
): Map<string, -1 | 1> {
  const delta = (nextCounted ? 1 : 0) - (baselineCounted ? 1 : 0);
  const existing = deltasById.get(reviewId) ?? 0;
  if (delta === existing) {
    return deltasById instanceof Map ? deltasById : new Map(deltasById);
  }
  const next = new Map(deltasById);
  if (delta === 0) {
    next.delete(reviewId);
  } else {
    next.set(reviewId, delta as -1 | 1);
  }
  return next;
}

export function sumAuthenticDeltas(
  deltasById: ReadonlyMap<string, -1 | 1>
): number {
  let total = 0;
  for (const delta of deltasById.values()) {
    total += delta;
  }
  return total;
}

export function computeAuthenticSummaryState(
  input: AuthenticSummaryStateInput
): AuthenticSummaryState {
  const safeLoaded = Math.max(0, Math.floor(input.loadedReviewCount));
  const safeAuthenticLoaded = Math.max(0, Math.floor(input.authenticLoaded));
  const safeStoredBase = Math.max(0, Math.floor(input.safeAuthenticProp));
  const useStoredAuthentic =
    input.authenticReviewCountIsStored && safeStoredBase > 0;
  const effectiveStoredAuthentic = useStoredAuthentic
    ? Math.max(0, safeStoredBase + Math.trunc(input.sessionAuthenticDelta))
    : 0;
  const authenticCount = useStoredAuthentic
    ? effectiveStoredAuthentic
    : safeAuthenticLoaded;

  const hasUnloadedReviews =
    input.hasNextCursor ||
    (input.knownTotalReviewCount !== null &&
      input.knownTotalReviewCount > safeLoaded);

  const showLoadedScopeForIgnored =
    !input.ignoredReviewCountIsTotal && hasUnloadedReviews && safeLoaded > 0;

  const exceedsVariantReviews =
    useStoredAuthentic &&
    effectiveStoredAuthentic > 0 &&
    ((input.knownTotalReviewCount !== null &&
      effectiveStoredAuthentic > input.knownTotalReviewCount) ||
      (!hasUnloadedReviews && effectiveStoredAuthentic > safeAuthenticLoaded));

  const scopeKey: AuthenticScopeKey | null =
    useStoredAuthentic && effectiveStoredAuthentic > 0
      ? input.hasMultipleVariants
        ? 'authenticScopeAllVariants'
        : exceedsVariantReviews
          ? input.hasSocialReviews
            ? 'authenticScopeIncludesSocial'
            : 'authenticScopeWholeProduct'
          : null
      : null;

  return {
    authenticCount,
    hasUnloadedReviews,
    showLoadedScopeForIgnored,
    scopeKey,
  };
}
