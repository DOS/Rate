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
