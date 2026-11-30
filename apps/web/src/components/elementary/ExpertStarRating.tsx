import { useTranslations } from 'next-intl';
import StarRating from '@/components/elementary/StarRating';
import { expertScore10ToStars5 } from '@/lib/rating-display';

export interface ExpertStarRatingProps {
  /** The expert / lab / criteria score as stored, 0-10. */
  readonly score10: number | null | undefined;
  readonly size?: 'sm' | 'md' | 'lg';
  /** Text shown in the badge when there is no score; the badge is omitted without it. */
  readonly emptyLabel?: string;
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
export default function ExpertStarRating({
  score10,
  size = 'sm',
  emptyLabel,
  title,
  className,
  testId,
}: ExpertStarRatingProps) {
  const t = useTranslations('starRating');
  const stars5 = expertScore10ToStars5(score10);
  const classes = ['rate-score-badge-expert', 'rate-expert-stars', className]
    .filter(Boolean)
    .join(' ');

  if (stars5 == null) {
    return emptyLabel ? (
      <span className={classes} title={title} data-testid={testId}>
        {emptyLabel}
      </span>
    ) : null;
  }
  return (
    <span className={classes} title={title} data-testid={testId}>
      <span className="rate-expert-stars-label">{t('expertLabel')}</span>
      <StarRating value={stars5} size={size} />
    </span>
  );
}
