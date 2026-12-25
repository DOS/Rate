import { useTranslations } from 'next-intl';
import RatingRoleIcon from '@/components/elementary/RatingRoleIcon';
import StarRating from '@/components/elementary/StarRating';
import { expertScore10ToStars5 } from '@/lib/rating-display';

export interface ExpertStarRatingProps {
  /** The expert / lab / criteria score as stored, 0-10. */
  readonly score10: number | null | undefined;
  /** Review count, shown in parentheses. Omitted when null or undefined. */
  readonly count?: number | null;
  readonly size?: 'sm' | 'md' | 'lg';
  /** Render five boxed star tiles (default) or a single compact star tile. */
  readonly variant?: 'five' | 'single';
  /** Hide the visible text label behind sr-only when true. */
  readonly compactLabel?: boolean;
  /** Text shown in the badge when there is no score; the badge is omitted without it. */
  readonly emptyLabel?: string;
  /** Render muted gray empty star tiles when there is no expert score yet. */
  readonly showEmptyStars?: boolean;
  /** Tooltip that keeps the longer meaning (how the score is computed). */
  readonly title?: string;
  /** True when the score comes strictly from Rate's automated benchmark (DOS/Rate#4170). */
  readonly isAutomatedBenchmark?: boolean;
  readonly className?: string;
  readonly testId?: string;
}

/**
 * An expert score as borderless inline stars (DOS/Rate#2062, #3838): an
 * indigo graduation-cap role icon followed by five stars filled to score / 2
 * (with the localized "Chuyên gia" / "Expert" label preserved in sr-only and
 * default hover tooltip), so it sits cleanly inline beside buyer stars on the
 * same 5-star scale. Never prints the 0-10 number.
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

function normalizeExpertScoreToStars(score10: unknown): number | null {
  if (typeof score10 === 'number') {
    if (!Number.isFinite(score10) || Object.is(score10, -0) || score10 <= 0) {
      return null;
    }
    return expertScore10ToStars5(Math.min(10, score10));
  }
  return expertScore10ToStars5(score10);
}

function normalizeExpertSize(size: unknown): 'sm' | 'md' | 'lg' {
  return size === 'sm' || size === 'md' || size === 'lg' ? size : 'sm';
}

function normalizeExpertReviewCount(count: unknown): number | undefined {
  if (typeof count !== 'number' || !Number.isFinite(count)) return undefined;
  const rounded = Math.round(count);
  if (rounded <= 0) return undefined;
  return Math.min(10_000_000, rounded);
}

export default function ExpertStarRating({
  score10,
  count,
  size = 'sm',
  variant,
  compactLabel: _compactLabel = false,
  emptyLabel,
  showEmptyStars = false,
  title,
  isAutomatedBenchmark = false,
  className,
  testId,
}: ExpertStarRatingProps) {
  const t = useTranslations('starRating');
  const stars5 = normalizeExpertScoreToStars(score10);
  const safeCount = normalizeExpertReviewCount(count);
  const safeSize = normalizeExpertSize(size);
  const safeEmptyLabel = sanitizeOptionalText(emptyLabel);
  const safeTitle = sanitizeOptionalText(title);
  const safeClassName = sanitizeOptionalText(className);
  const safeTestId = sanitizeOptionalText(testId);
  const expertLabel = sanitizeText(
    t(isAutomatedBenchmark === true ? 'automatedBenchmarkLabel' : 'expertLabel')
  );
  const classes = ['rate-expert-stars', safeClassName]
    .filter(Boolean)
    .join(' ');

  if (stars5 == null) {
    if (showEmptyStars === true) {
      const emptyReason = safeEmptyLabel ?? sanitizeText(t('empty'));
      const emptyAriaLabel =
        expertLabel && emptyReason
          ? `${expertLabel}: ${emptyReason}`
          : emptyReason || expertLabel;
      const emptyTitle = safeTitle ?? (emptyAriaLabel || undefined);
      const emptyClasses = [classes, 'is-empty'].filter(Boolean).join(' ');
      return (
        <span
          className={emptyClasses}
          {...(emptyTitle !== undefined ? { title: emptyTitle } : {})}
          {...(safeTestId !== undefined ? { 'data-testid': safeTestId } : {})}
        >
          <RatingRoleIcon kind="expert" muted />
          <StarRating
            value={null}
            size={safeSize}
            variant={variant}
            tone="expert"
            showEmptyStars
            emptyLabel={safeEmptyLabel}
            emptyAriaLabel={emptyAriaLabel}
            {...(safeTitle !== undefined ? { title: safeTitle } : {})}
          />
        </span>
      );
    }
    const emptyTextTitle = safeTitle ?? (expertLabel || undefined);
    return safeEmptyLabel ? (
      <span
        className={[classes, 'is-empty'].filter(Boolean).join(' ')}
        {...(emptyTextTitle !== undefined ? { title: emptyTextTitle } : {})}
        {...(safeTestId !== undefined ? { 'data-testid': safeTestId } : {})}
      >
        <RatingRoleIcon kind="expert" muted />
        <span>{safeEmptyLabel}</span>
        {safeTitle && <span className="sr-only">. {safeTitle}</span>}
      </span>
    ) : null;
  }

  const ratedTitle = safeTitle ?? (expertLabel || undefined);
  return (
    <span
      className={classes}
      {...(ratedTitle !== undefined ? { title: ratedTitle } : {})}
      {...(safeTestId !== undefined ? { 'data-testid': safeTestId } : {})}
    >
      <RatingRoleIcon kind="expert" />
      {expertLabel && <span className="sr-only">{expertLabel}</span>}
      <StarRating
        value={stars5}
        count={safeCount}
        size={safeSize}
        variant={variant}
        tone="expert"
      />
      {safeTitle && <span className="sr-only">{safeTitle}</span>}
    </span>
  );
}
