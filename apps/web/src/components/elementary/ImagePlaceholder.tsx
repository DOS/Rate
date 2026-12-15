import './image-placeholder.css';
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
const CONTROL_CHAR_GLOBAL_RE = /\p{Cc}+/gu;
const LONE_SURROGATE_GLOBAL_RE =
  /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g;

function sanitizeOptionalText(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const cleaned = value
    .replace(LONE_SURROGATE_GLOBAL_RE, '')
    .replace(CONTROL_CHAR_GLOBAL_RE, '');
  return cleaned.length > 0 ? cleaned : null;
}

function normalizePlaceholderSize(size: unknown): 'md' | 'lg' | 'fill' {
  return size === 'md' || size === 'lg' || size === 'fill' ? size : 'md';
}

export default function ImagePlaceholder({
  category,
  entityType,
  size = 'md',
}: ImagePlaceholderProps) {
  const safeSize = normalizePlaceholderSize(size);
  const kind = imagePlaceholderKind(
    sanitizeOptionalText(category),
    sanitizeOptionalText(entityType)
  );
  const iconName = Object.hasOwn(PLACEHOLDER_ICON_BY_KIND, kind)
    ? PLACEHOLDER_ICON_BY_KIND[kind]
    : PLACEHOLDER_ICON_BY_KIND.generic;
  return (
    <span
      className={`rate-image-placeholder rate-image-placeholder-${safeSize}`}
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
        <use href={placeholderIconHref(iconName)} />
      </svg>
    </span>
  );
}
