import { categoryKeyOf, imageCandidates } from './image-placeholder';
import { isLikelyLogoImageUrl } from './logo-image-url';
import { isPlaceCategorySlug } from './place-category-slugs';

export { isLikelyLogoImageUrl } from './logo-image-url';

export const MAX_PRODUCT_GALLERY_IMAGES = 8;

/**
 * Determine whether a hero gallery renders a full-bleed place cover photo
 * (`object-cover`) instead of a studio product cutout (`object-contain`).
 */
export function isPlaceHeroCover(
  categorySlug?: string | null,
  entityType?: string | null
): boolean {
  if (entityType === 'place') return true;
  if (typeof categorySlug === 'string' && categorySlug.trim()) {
    return isPlaceCategorySlug(categoryKeyOf(categorySlug));
  }
  return false;
}

/**
 * Determine whether the actively displayed image URL should be framed as a
 * full-bleed place cover photo (`object-cover`) vs contained (`object-contain`),
 * switching to contain whenever the displayed URL is missing or resolves to an
 * official/detected logo fallback (DOS/Rate#4750).
 */
export function isPlaceCoverDisplayedSrc(input: {
  readonly isPlace: boolean;
  readonly displayedSrc: string | null | undefined;
  readonly isLogoThumbnail?: boolean;
  readonly primarySrc?: string | null;
  readonly hasOfficialLogo?: boolean;
  readonly officialLogoUrl?: string | null;
}): boolean {
  if (!input.isPlace) return false;
  const displayed =
    typeof input.displayedSrc === 'string' ? input.displayedSrc.trim() : '';
  if (!displayed) return false;
  if (isLikelyLogoImageUrl(displayed)) return false;
  const trimmedOfficialLogo =
    typeof input.officialLogoUrl === 'string'
      ? input.officialLogoUrl.trim()
      : '';
  if (trimmedOfficialLogo && displayed === trimmedOfficialLogo) return false;
  if (input.hasOfficialLogo && !trimmedOfficialLogo) return false;
  const primary =
    typeof input.primarySrc === 'string' ? input.primarySrc.trim() : '';
  if (input.isLogoThumbnail && (!primary || displayed === primary)) {
    return false;
  }
  return true;
}

export interface CollectProductGalleryImagesInput {
  readonly mainImage?: string | null;
  readonly productImages?: readonly unknown[] | null;
  readonly variantImages?: readonly unknown[] | null;
  readonly offerImages?: readonly unknown[] | null;
  readonly maxImages?: number;
}

/**
 * Collect deduplicated, safe gallery image URLs for the product hero:
 * main image first, then remaining product images, variant images, and distinct
 * offer images, capped at `maxImages` (default 8).
 */
export function collectProductGalleryImages(
  input: CollectProductGalleryImagesInput
): string[] {
  const limit = Math.max(
    1,
    Math.min(
      MAX_PRODUCT_GALLERY_IMAGES,
      typeof input.maxImages === 'number' && Number.isFinite(input.maxImages)
        ? Math.floor(input.maxImages)
        : MAX_PRODUCT_GALLERY_IMAGES
    )
  );
  const raw: unknown[] = [];
  if (input.productImages) raw.push(...input.productImages);
  if (input.variantImages) raw.push(...input.variantImages);
  if (input.offerImages) raw.push(...input.offerImages);
  return imageCandidates(input.mainImage ?? null, raw)
    .filter((url) => !url.includes('\\'))
    .slice(0, limit);
}

/**
 * Show a hero photo credit only while its attributed URL is both the active
 * gallery selection and the URL currently displayed by ProductImage (hiding it
 * on thumbnail switch or fallback).
 */
export function shouldShowHeroCredit(input: {
  readonly creditForUrl?: string | null;
  readonly activeSrc?: string | null;
  readonly displayedSrc?: string | null;
}): boolean {
  const target =
    typeof input.creditForUrl === 'string' ? input.creditForUrl.trim() : '';
  if (!target) return false;
  const active =
    typeof input.activeSrc === 'string' ? input.activeSrc.trim() : '';
  const displayed =
    typeof input.displayedSrc === 'string' ? input.displayedSrc.trim() : '';
  return active === target && displayed === target;
}
