import { imageCandidates } from './image-placeholder';

export const MAX_PRODUCT_GALLERY_IMAGES = 8;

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
