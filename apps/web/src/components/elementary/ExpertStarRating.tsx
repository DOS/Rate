import { useTranslations } from 'next-intl';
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
  readonly className?: string;
  readonly testId?: string;
}

/**
 * An expert score as stars (DOS/Rate#2062): the label "Chuyên gia" and five
 * stars filled to score / 2, so it reads on the same 5-star scale as the
 * buyer rating and is still told apart from it. Never prints the 0-10 number.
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

export default function ExpertStarRating({
  score10,
  count,
  size = 'sm',
  variant,
  compactLabel = false,
  emptyLabel,
  showEmptyStars = false,
  title,
  className,
  testId,
}: ExpertStarRatingProps) {
  const t = useTranslations('starRating');
  const stars5 = normalizeExpertScoreToStars(score10);
  const safeSize = normalizeExpertSize(size);
  const safeEmptyLabel = sanitizeOptionalText(emptyLabel);
  const safeTitle = sanitizeOptionalText(title);
  const safeClassName = sanitizeOptionalText(className);
  const safeTestId = sanitizeOptionalText(testId);
  const classes = [
    'rate-score-badge-expert',
    'rate-expert-stars',
    safeClassName,
  ]
    .filter(Boolean)
    .join(' ');

  if (stars5 == null) {
    if (showEmptyStars === true) {
      const expertLabel = sanitizeText(t('expertLabel'));
      const emptyReason = safeEmptyLabel ?? sanitizeText(t('empty'));
      const emptyAriaLabel =
        expertLabel && emptyReason
          ? `${expertLabel}: ${emptyReason}`
          : emptyReason || expertLabel;
      const emptyClasses = [
        classes,
        'is-empty',
        'bg-canvas!',
        'border-border-subtle!',
        'dark:border-border-strong!',
        'text-fg-secondary!',
        'font-semibold!',
        'dark:[&_.rate-stars-track]:text-fg-muted/65!',
      ]
        .filter(Boolean)
        .join(' ');
      return (
        <span
          className={emptyClasses}
          title={safeTitle}
          data-testid={safeTestId}
        >
          {!compactLabel && (
            <span className="rate-expert-stars-label" aria-hidden="true">
              {expertLabel}
            </span>
          )}
          <StarRating
            value={null}
            size={safeSize}
            variant={variant}
            tone="expert"
            showEmptyStars
            emptyLabel={safeEmptyLabel}
            emptyAriaLabel={emptyAriaLabel}
          />
          {safeTitle && <span className="sr-only">{safeTitle}</span>}
        </span>
      );
    }
    return safeEmptyLabel ? (
      <span className={classes} title={safeTitle} data-testid={safeTestId}>
        {safeEmptyLabel}
        {safeTitle && <span className="sr-only">. {safeTitle}</span>}
      </span>
    ) : null;
  }
  return (
    <span className={classes} title={safeTitle} data-testid={safeTestId}>
      {compactLabel ? (
        <span className="sr-only">{sanitizeText(t('expertLabel'))}</span>
      ) : (
        <span className="rate-expert-stars-label">
          {sanitizeText(t('expertLabel'))}
        </span>
      )}
      <StarRating
        value={stars5}
        count={count}
        size={safeSize}
        variant={variant}
        tone="expert"
      />
      {safeTitle && <span className="sr-only">{safeTitle}</span>}
    </span>
  );
}
