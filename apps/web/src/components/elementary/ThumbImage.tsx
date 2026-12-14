import ImagePlaceholder from '@/components/elementary/ImagePlaceholder';
import ProductImage from '@/components/elementary/ProductImage';

export interface ThumbImageProps {
  readonly src: string | null | undefined;
  readonly alt: string;
  /** Category slug or catalogue path, for the placeholder's icon. */
  readonly category?: string | null;
  readonly entityType?: string | null;
  /** The tile is the image itself: its classes (border, background, radius, padding). */
  readonly className?: string;
  /** Square side in pixels. */
  readonly size: number;
  /** Image loading strategy; defaults to `'lazy'` for below-the-fold tiles. */
  readonly loading?: 'lazy' | 'eager';
  /** Optional HTML `fetchPriority` hint for above-the-fold LCP thumbnails. */
  readonly fetchPriority?: 'high' | 'low' | 'auto';
}

/**
 * A small square thumbnail that is its own box (compare battle, deals, watchlist). A missing
 * or dead image becomes a same-sized tile with the category icon, never a broken-image icon
 * or a "no image" text (DOS/Rate#2197, #2198).
 */
const CONTROL_CHAR_GLOBAL_RE = /\p{Cc}+/gu;
const LONE_SURROGATE_GLOBAL_RE =
  /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g;
const DEFAULT_THUMB_SIZE = 44;
const MAX_THUMB_SIZE = 1_024;

function sanitizeText(value: unknown): string {
  if (typeof value !== 'string') return '';
  return value
    .replace(LONE_SURROGATE_GLOBAL_RE, '')
    .replace(CONTROL_CHAR_GLOBAL_RE, '');
}

function sanitizeThumbSize(size: unknown): number {
  if (
    typeof size !== 'number' ||
    !Number.isFinite(size) ||
    Object.is(size, -0) ||
    size <= 0
  ) {
    return DEFAULT_THUMB_SIZE;
  }
  return Math.min(MAX_THUMB_SIZE, size);
}

function sanitizeLoading(value: unknown): 'lazy' | 'eager' {
  return value === 'eager' ? 'eager' : 'lazy';
}

function sanitizeFetchPriority(
  value: unknown
): 'high' | 'low' | 'auto' | undefined {
  if (value === 'high' || value === 'low' || value === 'auto') {
    return value;
  }
  return undefined;
}

export default function ThumbImage({
  src,
  alt,
  category,
  entityType,
  className = '',
  size,
  loading = 'lazy',
  fetchPriority,
}: ThumbImageProps) {
  const safeSize = sanitizeThumbSize(size);
  const intrinsicSize = Math.max(1, Math.round(safeSize));
  const safeAlt = sanitizeText(alt);
  const safeClassName = sanitizeText(className);
  const safeLoading = sanitizeLoading(loading);
  const safeFetchPriority = sanitizeFetchPriority(fetchPriority);
  return (
    <ProductImage
      loading={safeLoading}
      {...(safeFetchPriority ? { fetchPriority: safeFetchPriority } : {})}
      decoding="async"
      width={intrinsicSize}
      height={intrinsicSize}
      src={src}
      alt={safeAlt}
      className={safeClassName}
      style={{ width: safeSize, height: safeSize, objectFit: 'contain' }}
      fallback={
        <span
          className={`${safeClassName ? `${safeClassName} ` : ''}inline-flex items-center justify-center`}
          style={{ width: safeSize, height: safeSize }}
        >
          <ImagePlaceholder
            category={category}
            entityType={entityType}
            size="fill"
          />
        </span>
      }
    />
  );
}
