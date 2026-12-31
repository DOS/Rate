'use client';

import React from 'react';
import { IntentLink } from '@/components/elementary/IntentLink';
import ExpertStarRating from '@/components/elementary/ExpertStarRating';
import ImagePlaceholder from '@/components/elementary/ImagePlaceholder';
import ProductImage from '@/components/elementary/ProductImage';
import StarRating from '@/components/elementary/StarRating';
import { Badge } from '@/components/ui/badge';
import type { CanonicalCategorySlug } from '@/lib/rate-domain';
import { cn } from '@/lib/utils';
import scrollStyles from '@/components/elementary/scroll-affordance.module.css';
import styles from './CompareWorkspace.module.css';

export interface CompareInlineDiscountDelta {
  readonly label: string;
  readonly ariaLabel: string;
  readonly variant: 'success' | 'danger';
}

export interface CompareStickyHeaderItem {
  readonly id: string;
  readonly slug: string;
  readonly name: string;
  readonly href: string;
  readonly reviewsHref: string;
  readonly reviewsTitle: string;
  readonly thumbUrl: string | null;
  readonly fallbackSrcs?: readonly string[];
  readonly categorySlug: CanonicalCategorySlug;
  readonly priceFormatted: string | null;
  readonly discountDelta?: CompareInlineDiscountDelta | null;
  readonly userRating: number | null;
  readonly reviewCount: number;
  readonly expertRating10: number | null;
  readonly expertReviewCount?: number | null;
  readonly isAutomatedBenchmark?: boolean;
}

export interface CompareStickyHeaderProps {
  readonly visible: boolean;
  readonly elevated?: boolean;
  readonly progressPercent?: number;
  readonly progressBarRef?: React.RefObject<HTMLSpanElement | null>;
  readonly topOffsetPx: number;
  readonly categoryLabel: string;
  readonly comparingCountLabel: string;
  readonly stickyHintLabel: string;
  readonly ariaLabel: string;
  readonly unratedLabel: string;
  readonly removeTitle: string;
  readonly removeAriaLabel: (name: string) => string;
  readonly items: readonly CompareStickyHeaderItem[];
  readonly onRemove: (slug: string) => void;
  readonly scrollRef: React.RefObject<HTMLDivElement | null>;
  readonly onScroll?: React.UIEventHandler<HTMLDivElement>;
}

/**
 * Compact (~104px) floating sticky comparison header (DOS/Rate#3723, #4233).
 * Renders only while the visitor has scrolled past the matrix header and is
 * still viewing the comparison table, preventing layout shift and duplicate
 * controls in the initial accessibility tree.
 */
export default function CompareStickyHeader({
  visible,
  elevated = false,
  progressPercent = 0,
  progressBarRef,
  topOffsetPx,
  categoryLabel,
  comparingCountLabel,
  stickyHintLabel,
  ariaLabel,
  unratedLabel,
  removeTitle,
  removeAriaLabel,
  items,
  onRemove,
  scrollRef,
  onScroll,
}: CompareStickyHeaderProps) {
  if (!visible || items.length === 0) {
    return null;
  }

  const safeTop =
    Number.isFinite(topOffsetPx) && topOffsetPx >= 0
      ? Math.round(topOffsetPx)
      : 73;

  const clampedProgress =
    typeof progressPercent === 'number' && Number.isFinite(progressPercent)
      ? Math.min(100, Math.max(0, Math.round(progressPercent)))
      : 0;
  const progressScale = Number((clampedProgress / 100).toFixed(4));

  return (
    <div
      role="region"
      aria-label={ariaLabel}
      data-testid="compare-sticky-header"
      data-elevated={elevated ? 'true' : 'false'}
      className={styles.floatingStickyDock}
      style={{ top: `${safeTop}px` }}
    >
      <div className={styles.floatingStickyInner}>
        <div
          data-testid="compare-sticky-mobile-meta"
          className={styles.floatingMobileMeta}
        >
          <span className={styles.floatingMobileCat}>{categoryLabel}</span>
          <span className={styles.floatingMobileCount}>
            {comparingCountLabel}
          </span>
        </div>
        <div
          ref={scrollRef}
          onScroll={onScroll}
          data-testid="compare-sticky-scroll"
          className={cn(styles.floatingStickyScroll, scrollStyles.scrollFadeX)}
        >
          <div className={styles.floatingStickyGrid} data-cols={items.length}>
            <div className={styles.floatingStickyMeta}>
              <div className="rate-eyebrow">{categoryLabel}</div>
              <div className={styles.floatingMetaCount}>
                {comparingCountLabel}
              </div>
              <div className={styles.floatingMetaHint}>{stickyHintLabel}</div>
            </div>

            {items.map((item) => (
              <div
                key={`sticky-${item.id}`}
                data-testid="compare-sticky-col"
                className={styles.floatingStickyCol}
              >
                <div className={styles.floatingThumb}>
                  <ProductImage
                    src={item.thumbUrl}
                    {...(item.fallbackSrcs && item.fallbackSrcs.length > 0
                      ? { fallbackSrcs: item.fallbackSrcs }
                      : {})}
                    alt=""
                    width={32}
                    height={32}
                    className={styles.floatingThumbImg}
                    fallback={<ImagePlaceholder category={item.categorySlug} />}
                  />
                </div>

                <div className={styles.floatingColBody}>
                  <IntentLink
                    href={item.href}
                    data-slot="link"
                    className={styles.floatingColTitle}
                    title={item.name}
                  >
                    <span className={styles.floatingColTitleText}>
                      {item.name}
                    </span>
                  </IntentLink>

                  <div className={styles.floatingColMeta}>
                    {item.priceFormatted && (
                      <span className={styles.floatingColPrice}>
                        {item.priceFormatted}
                      </span>
                    )}
                    {item.discountDelta && (
                      <Badge
                        variant={item.discountDelta.variant}
                        role="img"
                        data-testid="compare-sticky-discount-delta"
                        title={item.discountDelta.ariaLabel}
                        aria-label={item.discountDelta.ariaLabel}
                        className="rate-tabular text-[13px] font-semibold"
                      >
                        {item.discountDelta.label}
                      </Badge>
                    )}
                    <IntentLink
                      href={item.reviewsHref}
                      data-slot="link"
                      className={styles.floatingRatingLink}
                      title={item.reviewsTitle}
                    >
                      <StarRating
                        value={item.userRating}
                        count={item.reviewCount}
                        size="sm"
                        variant="single"
                        emptyLabel={unratedLabel}
                      />
                    </IntentLink>
                    {item.expertRating10 != null && (
                      <ExpertStarRating
                        score10={item.expertRating10}
                        count={
                          item.expertReviewCount && item.expertReviewCount > 0
                            ? item.expertReviewCount
                            : undefined
                        }
                        size="sm"
                        variant="single"
                        isAutomatedBenchmark={
                          item.isAutomatedBenchmark === true
                        }
                      />
                    )}
                  </div>
                </div>

                <button
                  type="button"
                  onClick={() => onRemove(item.slug)}
                  className={styles.floatingRemoveBtn}
                  title={removeTitle}
                  aria-label={removeAriaLabel(item.name)}
                >
                  <span
                    aria-hidden="true"
                    className={styles.floatingRemoveIcon}
                  >
                    ×
                  </span>
                </button>
              </div>
            ))}
          </div>
        </div>
      </div>
      <div
        aria-hidden="true"
        data-testid="compare-sticky-progress"
        className={styles.floatingStickyProgressTrack}
      >
        <span
          ref={progressBarRef}
          className={styles.floatingStickyProgressFill}
          style={{ transform: `scaleX(${progressScale})` }}
        />
      </div>
    </div>
  );
}
