/**
 * Zero-domain review upload constants (DOS/Rate#4938).
 *
 * Kept strictly free of `@/lib/rate-domain-shell` and `@/lib/master-category-slug`
 * so Place PDP photo upload widgets (`PlacePhotoInteractivePanel.tsx`) never
 * pull catalog domain shells into client chunks. Must stay equal to
 * `REVIEW_IMAGES_MAX` in `rate-domain-shell.ts` (asserted by unit tests).
 */
export const REVIEW_IMAGES_MAX = 6;
