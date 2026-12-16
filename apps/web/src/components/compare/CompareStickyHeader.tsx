'use client';

import React from 'react';
import { IntentLink } from '@/components/elementary/IntentLink';
import ExpertStarRating from '@/components/elementary/ExpertStarRating';
import ImagePlaceholder from '@/components/elementary/ImagePlaceholder';
import ProductImage from '@/components/elementary/ProductImage';
import StarRating from '@/components/elementary/StarRating';
import type { CanonicalCategorySlug } from '@/lib/rate-domain';
import { cn } from '@/lib/utils';
import scrollStyles from '@/components/elementary/scroll-affordance.module.css';
import styles from './CompareWorkspace.module.css';

export interface CompareStickyHeaderItem {
  readonly id: string;
  readonly slug: string;
  readonly name: string;
  readonly href: string;
  readonly reviewsHref: string;
  readonly reviewsTitle: string;
  readonly thumbUrl: string | null;
  readonly categorySlug: CanonicalCategorySlug;
  readonly priceFormatted: string | null;
  readonly userRating: number | null;
  readonly reviewCount: number;
  readonly expertRating10: number | null;
  readonly isAutomatedBenchmark?: boolean;
}

export interface CompareStickyHeaderProps {
  readonly visible: boolean;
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
 * Compact (~104px) floating sticky comparison header (DOS/Rate#3723).
 * Renders only while the visitor has scrolled past the matrix header and is
 * still viewing the comparison table, preventing layout shift and duplicate
 * controls in the initial accessibility tree.
 */
export default function CompareStickyHeader({
  visible,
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

  return (
    <div
      role="region"
      aria-label={ariaLabel}
      data-testid="compare-sticky-header"
      className={styles.floatingStickyDock}
      style={{ top: `${safeTop}px` }}
    >
      <div className={styles.floatingStickyInner}>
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
    </div>
  );
}
