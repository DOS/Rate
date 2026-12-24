import { categoryKeyOf, imageCandidates } from './image-placeholder';
import { isPlaceCategorySlug } from './rate-domain-shell';

export const MAX_PRODUCT_GALLERY_IMAGES = 8;

const PLACE_PLACEHOLDER_KINDS: ReadonlySet<string> = new Set([
  'hotel',
  'homestay',
  'restaurant',
  'cafe',
  'clinic',
  'gym',
  'spa',
  'education',
  'place',
]);

function isPlaceFallbackNode(node: unknown, depth = 0): boolean {
  if (depth > 3 || !node || typeof node !== 'object') return false;
  if (Array.isArray(node)) {
    return node.some((child) => isPlaceFallbackNode(child, depth + 1));
  }
  const props = (node as { props?: Record<string, unknown> }).props;
  if (!props || typeof props !== 'object') return false;
  if (props.entityType === 'place') return true;
  if (typeof props.category === 'string') {
    const slug = categoryKeyOf(props.category);
    if (isPlaceCategorySlug(slug)) return true;
  }
  const dataKind = props['data-kind'];
  if (typeof dataKind === 'string' && PLACE_PLACEHOLDER_KINDS.has(dataKind)) {
    return true;
  }
  return props.children !== undefined
    ? isPlaceFallbackNode(props.children, depth + 1)
    : false;
}

const LIKELY_LOGO_EXT_RE = /\.svg(?:[?#]|$)/i;
const LIKELY_LOGO_PATH_RE = /(?:^|\/)(?:img\/)?logos?(?:\/|$)/i;
const LIKELY_LOGO_NAME_RE = /(?:^|[/._-])logo(?:[/._-]|$)/i;

/**
 * Guard against cropping official brand/chain wordmark logos (SVGs or logo
 * assets) when a place entity falls back to a chain logo instead of a photo.
 */
export function isLikelyLogoImageUrl(url: string | null | undefined): boolean {
  if (typeof url !== 'string') return false;
  const trimmed = url.trim();
  if (!trimmed) return false;
  if (LIKELY_LOGO_EXT_RE.test(trimmed)) return true;
  const pathOnly = trimmed.split(/[?#]/, 1)[0] ?? '';
  if (LIKELY_LOGO_PATH_RE.test(pathOnly)) return true;
  const fileName = pathOnly.slice(pathOnly.lastIndexOf('/') + 1);
  return LIKELY_LOGO_NAME_RE.test(fileName);
}

/**
 * Determine whether a hero gallery renders a full-bleed place cover photo
 * (`object-cover`) instead of a studio product cutout (`object-contain`).
 */
export function isPlaceHeroCover(
  categorySlug?: string | null,
  entityType?: string | null,
  fallback?: unknown
): boolean {
  if (entityType === 'place') return true;
  if (typeof categorySlug === 'string' && categorySlug.trim()) {
    return isPlaceCategorySlug(categoryKeyOf(categorySlug));
  }
  return isPlaceFallbackNode(fallback);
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
