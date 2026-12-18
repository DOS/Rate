import StarRating from '@/components/elementary/StarRating';
import { formatNumber, formatPercent } from '@/lib/locale-format';
import type {
  StarDistributionSummary,
  StarLevel,
} from '@/app/[locale]/merchants/[id]/merchant-v5-data';
import styles from '@/app/[locale]/merchants/[id]/merchant-profile.module.css';

export interface MerchantStarDistributionLabels {
  readonly ariaLabel: string;
  readonly emptyLabel: string;
  readonly notRatedLabel: string;
  readonly formatRowAria: (
    star: StarLevel,
    formattedCount: string,
    pct: number
  ) => string;
}

export interface MerchantStarDistributionProps {
  readonly distribution: StarDistributionSummary;
  readonly locale: string;
  readonly labels: MerchantStarDistributionLabels;
}

/**
 * Pure Server Component rendering the 5-star to 1-star horizontal review
 * distribution meter with 0 extra client JS and honest 0-review empty state
 * (DOS/Rate#3725).
 */
export default function MerchantStarDistribution({
  distribution,
  locale,
  labels,
}: MerchantStarDistributionProps) {
  if (distribution.total <= 0) {
    return (
      <div
        className={styles.distEmpty}
        data-testid="merchant-star-distribution-empty"
      >
        <StarRating
          value={0}
          variant="single"
          size="sm"
          emptyLabel={labels.notRatedLabel}
        />
        <span>{labels.emptyLabel}</span>
      </div>
    );
  }

  return (
    <div
      className={styles.distBox}
      role="group"
      aria-label={labels.ariaLabel}
      data-testid="merchant-star-distribution"
    >
      {distribution.buckets.map((bucket) => {
        const formattedCount = formatNumber(bucket.count, locale);
        const rowAria = labels.formatRowAria(
          bucket.star,
          formattedCount,
          bucket.pct
        );
        const tone = bucket.star >= 4 ? 'g' : bucket.star === 3 ? 'w' : 'b';
        return (
          <div
            key={bucket.star}
            data-testid={`merchant-star-dist-row-${bucket.star}`}
          >
            <span aria-hidden="true">{bucket.star}★</span>
            <div
              role="progressbar"
              aria-label={rowAria}
              aria-valuemin={0}
              aria-valuemax={100}
              aria-valuenow={bucket.pct}
            >
              {bucket.pct > 0 && (
                <div
                  data-t={tone}
                  className="transition-[width] duration-200 motion-reduce:transition-none"
                  style={{ width: `${bucket.pct}%` }}
                />
              )}
            </div>
            <span aria-hidden="true">
              {formattedCount} ({formatPercent(bucket.pct, locale)})
            </span>
          </div>
        );
      })}
    </div>
  );
}
