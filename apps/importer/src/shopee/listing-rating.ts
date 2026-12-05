/**
 * The star a listing stores. A marketplace can report a star with a rating
 * count of 0 (a default 5.0 on a new listing); the Item roll-up averages
 * `rating_star` and sums `rating_count`, so such a listing put 5.00 on a page
 * with no review under it (DOS/Rate#2872). A star counts only with ratings
 * behind it.
 */
export function resolveListingRatingStar(
  ratingStar: number | null | undefined,
  ratingCount: number | null | undefined
): number {
  const star = Number(ratingStar);
  const count = Number(ratingCount);
  if (!Number.isFinite(star) || star <= 0) return 0;
  if (!Number.isFinite(count) || count <= 0) return 0;
  return star;
}
