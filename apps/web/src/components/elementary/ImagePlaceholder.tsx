import { imagePlaceholderKind } from '@/lib/image-placeholder';
import {
  PLACEHOLDER_ICON_BY_KIND,
  placeholderIconHref,
} from '@/lib/image-placeholder-icons';

export interface ImagePlaceholderProps {
  /** Category slug or catalogue path ("/cafes"). */
  readonly category?: string | null;
  readonly entityType?: string | null;
  /**
   * `lg` for the product page's media box; `fill` takes the whole box it sits in (a small
   * thumbnail tile that already has its own border and background).
   */
  readonly size?: 'md' | 'lg' | 'fill';
}

/**
 * A neutral tile with the category's icon, for an entity with no usable image. Decorative
 * (the entity's name is next to it) and wordless: it must not advertise missing data
 * (DOS/Rate#2198). The icon is a `<use>` of /img/placeholders.svg, not inline path data.
 */
export default function ImagePlaceholder({
  category,
  entityType,
  size = 'md',
}: ImagePlaceholderProps) {
  const kind = imagePlaceholderKind(category, entityType);
  return (
    <span
      className={`rate-image-placeholder rate-image-placeholder-${size}`}
      data-kind={kind}
      aria-hidden="true"
    >
      <svg
        className="rate-image-placeholder-icon"
        stroke="currentColor"
        fill="currentColor"
        strokeWidth="0"
        viewBox="0 0 16 16"
        height="1em"
        width="1em"
        aria-hidden="true"
      >
        <use href={placeholderIconHref(PLACEHOLDER_ICON_BY_KIND[kind])} />
      </svg>
    </span>
  );
}
