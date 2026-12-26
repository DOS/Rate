import type { MasterProduct } from '@repo/shared-data';
import { isPlainRecord, normalizeZero, readSafeOwnProp } from './client-guards';
import { parseFiniteNumericSpec } from './merchant-risk-score';
import { roundScore } from './rating-display';

/**
 * Zero-domain rating score and review count resolver leaf module
 * (DOS/Rate#4997).
 *
 * Extracted from `rate-domain-shell.ts` so client components
 * (`BusinessListingsExplorer.tsx`, `BusinessOwnerDashboard.tsx`,
 * `ChainBranchesSection.tsx`, `ReverseRelatedItemsSection.tsx`) stay
 * transitively decoupled from `rate-domain-shell.ts`,
 * `master-category-slug.ts`, and `merchant-pricing-risk.ts`.
 *
 * Re-exported from `rate-domain-shell.ts` for 100% backwards compatibility.
 */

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
  const num = parseFiniteNumericSpec(readSafeOwnProp(p, 'rating_score'));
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
    readSafeOwnProp(p, 'user_rating_weighted') as
      number | string | null | undefined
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
  const count = parseFiniteNumericSpec(readSafeOwnProp(p, 'total_reviews'));
  if (!Number.isFinite(count) || count <= 0) return 0;
  // A row whose every review was filtered out (authentic count stored as 0)
  // keeps only the marketplace's own unfiltered average, which is not a Rate
  // rating: no star (DOS/Rate#3518). A row without the count is unchanged.
  const authentic = parseFiniteNumericSpec(
    readSafeOwnProp(p, 'authentic_review_count')
  );
  if (Number.isFinite(authentic) && authentic <= 0) return 0;
  return normalizeCompareFiveStarRating(
    readSafeOwnProp(p, 'average_rating') as number | string | null | undefined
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
    readSafeOwnProp(record, 'authentic_review_count')
  );
  if (Number.isFinite(parsedAuthentic)) {
    const truncated = Math.trunc(parsedAuthentic);
    return Number.isSafeInteger(truncated) && truncated > 0
      ? normalizeZero(truncated)
      : 0;
  }
  const parsedTotal = parseFiniteNumericSpec(
    readSafeOwnProp(record, 'total_reviews')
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
  const num = parseFiniteNumericSpec(readSafeOwnProp(p, 'expert_rating'));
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
  const num = parseFiniteNumericSpec(readSafeOwnProp(p, 'expert_rating'));
  if (!Number.isFinite(num) || num <= 0 || num > 100) return null;
  const scaled5 = num > 10 ? num / 20 : num > 5 ? num / 2 : num;
  return Number.isFinite(scaled5) && scaled5 > 0 && scaled5 <= 5
    ? normalizeZero(roundScore(scaled5, 1))
    : null;
}
