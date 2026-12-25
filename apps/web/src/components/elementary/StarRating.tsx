import { useLocale, useTranslations } from 'next-intl';
import {
  displayRating,
  formatRatingCount,
  formatRatingAttr,
  formatRatingValue,
  ratingFillPercent,
  ratingStarTier,
  ratingTone,
} from '@/lib/rating-display';
import { SingleStarTile, StarRow } from './IconSprite';
import { normalizeZero } from '@/lib/client-guards';

export interface StarRatingProps {
  /** A 0-5 rating; 0, null or anything not finite shows the empty state. */
  readonly value: number | null | undefined;
  /** Review count, shown in parentheses. Omitted when null or undefined. */
  readonly count?: number | null;
  /** Decimals of the printed value: 1, or 2 where close scores are ranked. */
  readonly digits?: 1 | 2;
  readonly size?: 'sm' | 'md' | 'lg';
  /** Render five boxed star tiles (default) or a single compact star tile. */
  readonly variant?: 'five' | 'single';
  /** Auto band coloring (good/fair/poor) or expert indigo tone. */
  readonly tone?: 'auto' | 'expert';
  /** Short text when there is no rating; "Chưa có đánh giá" by default. */
  readonly emptyLabel?: string;
  /** Render muted empty star tiles instead of text when there is no rating. */
  readonly showEmptyStars?: boolean;
  /** Custom accessible label for the empty star row when showEmptyStars is true. */
  readonly emptyAriaLabel?: string;
  /** Tooltip that keeps the longer meaning (how the score is computed). */
  readonly title?: string;
  readonly className?: string;
  readonly testId?: string;
}

/**
 * The one way a rating is shown (DOS/Rate#1528): five stars filled to the
 * value, the value at one decimal and the count in parentheses, e.g.
 * `★★★★½ 4.6 (11.204)`. The stars are green from 4.0, orange from 3.0 and
 * red below (`ratingTone`). Screen readers get one label, "4.6 trên 5 sao,
 * 11.204 đánh giá".
 */
const CONTROL_CHAR_GLOBAL_RE = /\p{Cc}+/gu;
const LONE_SURROGATE_GLOBAL_RE =
  /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g;

function sanitizeText(value: unknown): string {
  if (typeof value !== 'string') return '';
  return value
    .replace(LONE_SURROGATE_GLOBAL_RE, '')
    .replace(CONTROL_CHAR_GLOBAL_RE, '');
}

function sanitizeOptionalText(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const cleaned = sanitizeText(value);
  return cleaned.trim().length > 0 ? cleaned : undefined;
}

function normalizeRatingValue(value: unknown): number | null {
  if (typeof value === 'number') {
    if (!Number.isFinite(value) || Object.is(value, -0) || value <= 0) {
      return null;
    }
    return displayRating(Math.min(5, normalizeZero(value)));
  }
  return displayRating(value);
}

function normalizeReviewCount(count: unknown): number | null {
  if (typeof count !== 'number' || !Number.isFinite(count)) return null;
  const normalized = normalizeZero(count);
  if (normalized < 0) return null;
  return normalizeZero(
    Math.min(Number.MAX_SAFE_INTEGER, Math.round(normalized))
  );
}

function normalizeStarSize(size: unknown): 'sm' | 'md' | 'lg' {
  return size === 'sm' || size === 'md' || size === 'lg' ? size : 'md';
}

function normalizeStarDigits(digits: unknown): 1 | 2 {
  return digits === 2 ? 2 : 1;
}

function normalizeStarVariant(variant: unknown): 'five' | 'single' {
  return variant === 'single' ? 'single' : 'five';
}

function normalizeStarTone(tone: unknown): 'auto' | 'expert' {
  return tone === 'expert' ? 'expert' : 'auto';
}

export default function StarRating({
  value,
  count,
  digits = 1,
  size = 'md',
  variant = 'five',
  tone = 'auto',
  emptyLabel,
  showEmptyStars = false,
  emptyAriaLabel,
  title,
  className,
  testId,
}: StarRatingProps) {
  const t = useTranslations('starRating');
  const locale = useLocale();
  const safeDigits = normalizeStarDigits(digits);
  const safeSize = normalizeStarSize(size);
  const safeVariant = normalizeStarVariant(variant);
  const safeTone = normalizeStarTone(tone);
  const safeTitle = sanitizeOptionalText(title);
  const safeClassName = sanitizeOptionalText(className);
  const safeTestId = sanitizeOptionalText(testId);
  const rating = normalizeRatingValue(value);
  const classes = ['rate-stars', `rate-stars-${safeSize}`, safeClassName]
    .filter(Boolean)
    .join(' ');

  if (rating == null) {
    const emptyText =
      sanitizeOptionalText(emptyLabel) ?? sanitizeText(t('empty'));
    if (showEmptyStars === true) {
      const iconClass =
        safeVariant === 'single'
          ? 'rate-stars-icons is-single'
          : 'rate-stars-icons';
      const iconNode =
        safeVariant === 'single' ? <SingleStarTile /> : <StarRow />;
      const emptyLabelAria = sanitizeOptionalText(emptyAriaLabel) ?? emptyText;
      const emptyTitle = safeTitle ?? (emptyLabelAria || undefined);
      const emptyStars = (
        <span
          className={`${classes} is-empty`}
          role="img"
          aria-label={emptyLabelAria}
          {...(emptyTitle !== undefined ? { title: emptyTitle } : {})}
          {...(safeTestId !== undefined ? { 'data-testid': safeTestId } : {})}
        >
          <span className={iconClass} aria-hidden="true">
            <span className="rate-stars-track">{iconNode}</span>
          </span>
        </span>
      );
      if (!safeTitle || safeTitle === emptyLabelAria) return emptyStars;
      return (
        <>
          {emptyStars}
          <span className="sr-only">{safeTitle}</span>
        </>
      );
    }
    return (
      <span
        className={`${classes} is-empty`}
        {...(safeTitle !== undefined ? { title: safeTitle } : {})}
        {...(safeTestId !== undefined ? { 'data-testid': safeTestId } : {})}
      >
        {emptyText}
        {safeTitle && <span className="sr-only">. {safeTitle}</span>}
      </span>
    );
  }

  const valueText = sanitizeText(formatRatingValue(rating, locale, safeDigits));
  const safeCount = normalizeReviewCount(count);
  const hasCount = safeCount !== null;
  const countText = hasCount
    ? sanitizeText(formatRatingCount(safeCount, locale))
    : '';
  const label = sanitizeText(
    hasCount
      ? t('ariaWithCount', { value: valueText, count: safeCount, countText })
      : t('aria', { value: valueText })
  );
  const rawFill = ratingFillPercent(rating, safeDigits);
  const fillPercent = Number.isFinite(rawFill)
    ? normalizeZero(Math.max(0, Math.min(100, Math.round(rawFill * 100) / 100)))
    : 0;

  const toneClass =
    safeTone === 'expert'
      ? 'is-expert'
      : `is-${ratingTone(rating, safeDigits)} ${ratingStarTier(rating, safeDigits)}`;
  const iconClass =
    safeVariant === 'single'
      ? 'rate-stars-icons is-single'
      : 'rate-stars-icons';
  const iconNode = safeVariant === 'single' ? <SingleStarTile /> : <StarRow />;

  const stars = (
    <span
      className={`${classes} ${toneClass}`}
      role="img"
      aria-label={label}
      {...(safeTitle !== undefined ? { title: safeTitle } : {})}
      {...(safeTestId !== undefined ? { 'data-testid': safeTestId } : {})}
      data-rating={sanitizeText(formatRatingAttr(rating, locale, safeDigits))}
    >
      <span className={iconClass} aria-hidden="true">
        <span className="rate-stars-track">{iconNode}</span>
        <span
          className="rate-stars-fill"
          style={{
            width: `${fillPercent}%`,
          }}
        >
          {iconNode}
        </span>
      </span>
      <span className="rate-stars-value" aria-hidden="true">
        {valueText}
      </span>
      {hasCount && (
        <span className="rate-stars-count" aria-hidden="true">
          ({countText})
        </span>
      )}
    </span>
  );
  if (!safeTitle) return stars;
  // aria-label wins over title on role="img", so screen readers get the
  // tooltip's meaning from a hidden sibling.
  return (
    <>
      {stars}
      <span className="sr-only">{safeTitle}</span>
    </>
  );
}
