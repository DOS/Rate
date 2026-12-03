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
}

/**
 * A small square thumbnail that is its own box (compare battle, deals, watchlist). A missing
 * or dead image becomes a same-sized tile with the category icon, never a broken-image icon
 * or a "no image" text (DOS/Rate#2197, #2198).
 */
export default function ThumbImage({
  src,
  alt,
  category,
  entityType,
  className = '',
  size,
}: ThumbImageProps) {
  return (
    <ProductImage
      loading="lazy"
      decoding="async"
      src={src}
      alt={alt}
      className={className}
      style={{ width: size, height: size, objectFit: 'contain' }}
      fallback={
        <span
          className={`${className ? `${className} ` : ''}inline-flex items-center justify-center`}
          style={{ width: size, height: size }}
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
