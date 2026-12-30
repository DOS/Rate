'use client';

import { useEffect, useRef, useState } from 'react';
import { useLocale } from 'next-intl';
import { Button } from '@/components/ui/button';
import ProductCard from '@/components/product/ProductCard';
import {
  expandCatalogGridCardItem,
  type CatalogGridCardItem,
} from './catalog-grid-item';

export const CATALOG_INITIAL_VISIBLE_COUNT = 20;
export const CATALOG_LOAD_MORE_STEP = 20;

export interface CatalogProductGridProps {
  readonly categoryPath: string;
  readonly items: readonly CatalogGridCardItem[];
  readonly verified?: boolean;
  readonly initialVisibleCount?: number;
  readonly loadMoreStep?: number;
  /** Key representing active filter/sort/page state so expanded count resets cleanly. */
  readonly resetKey?: string;
}

function normalizePositiveInt(
  value: number | undefined,
  fallback: number
): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback;
  const floored = Math.floor(value);
  return floored >= 1 ? floored : fallback;
}

function formatCatalogPaginationCopy(
  locale: string,
  shownCount: number,
  totalCount: number,
  remainingCount: number
): {
  readonly showingLabel: string;
  readonly showMoreLabel: string;
  readonly ariaLabel: string;
} {
  const isEn = locale.toLowerCase().startsWith('en');
  if (isEn) {
    return {
      showingLabel: `Showing ${shownCount} of ${totalCount} items`,
      showMoreLabel: `Show more (${remainingCount} left)`,
      ariaLabel: `Show more items, ${remainingCount} remaining`,
    };
  }
  return {
    showingLabel: `Đang hiển thị ${shownCount}/${totalCount} mục`,
    showMoreLabel: `Xem thêm (còn ${remainingCount})`,
    ariaLabel: `Xem thêm sản phẩm, còn ${remainingCount} mục`,
  };
}

/**
 * Client-boundary product card grid for category directory pages (DOS/Rate#4598).
 *
 * Next.js still SSRs the initial `<ProductCard>` slice (preserving SEO, LCP
 * `fetchPriority="high"`, 5-star ratings, and zero CLS), capping initial mobile
 * DOM height at `20` cards with client-side "Show more" pagination (#6937)
 * while React Flight serializes only the compact `CatalogGridCardItem[]` data.
 */
export default function CatalogProductGrid({
  categoryPath,
  items,
  verified = true,
  initialVisibleCount = CATALOG_INITIAL_VISIBLE_COUNT,
  loadMoreStep = CATALOG_LOAD_MORE_STEP,
  resetKey,
}: CatalogProductGridProps) {
  const locale = useLocale();
  const safeInitialCount = normalizePositiveInt(
    initialVisibleCount,
    CATALOG_INITIAL_VISIBLE_COUNT
  );
  const safeStep = normalizePositiveInt(loadMoreStep, CATALOG_LOAD_MORE_STEP);
  const effectiveResetKey =
    resetKey ??
    `${categoryPath}|${items.length}|${items[0]?.key ?? ''}|${items[items.length - 1]?.key ?? ''}`;

  const [expandedState, setExpandedState] = useState<{
    readonly resetKey: string;
    readonly count: number;
  }>(() => ({
    resetKey: effectiveResetKey,
    count: safeInitialCount,
  }));
  const gridRef = useRef<HTMLDivElement | null>(null);
  const focusCardIndexRef = useRef<number | null>(null);

  const isExpandedForCurrentKey =
    expandedState.resetKey === effectiveResetKey &&
    expandedState.count > safeInitialCount;
  const visibleCount =
    expandedState.resetKey === effectiveResetKey
      ? expandedState.count
      : safeInitialCount;
  const visibleItems = items.slice(0, visibleCount);
  const remainingCount = Math.max(0, items.length - visibleItems.length);

  useEffect(() => {
    const targetIdx = focusCardIndexRef.current;
    if (targetIdx === null) return;
    focusCardIndexRef.current = null;
    const cardWrapper = gridRef.current?.children[targetIdx] as
      HTMLElement | undefined;
    if (!cardWrapper) return;
    const link = cardWrapper.querySelector<HTMLElement>(
      '.rate-product-card-title a'
    );
    (link ?? cardWrapper).focus();
  }, [visibleItems.length]);

  const gridNode = (
    <div ref={gridRef} className="rate-catalog-grid">
      {visibleItems.map((item) => (
        <div key={item.key}>
          <ProductCard
            {...expandCatalogGridCardItem(item, categoryPath, verified)}
          />
        </div>
      ))}
    </div>
  );

  // Preserve byte-for-byte SSR parity when the full list fits within the
  // initial slice and the user has not expanded it via "Show more".
  if (remainingCount === 0 && !isExpandedForCurrentKey) {
    return gridNode;
  }

  const copy = formatCatalogPaginationCopy(
    locale,
    visibleItems.length,
    items.length,
    remainingCount
  );

  const handleShowMore = () => {
    focusCardIndexRef.current = visibleItems.length;
    setExpandedState((prev) => {
      const baseCount =
        prev.resetKey === effectiveResetKey ? prev.count : safeInitialCount;
      return {
        resetKey: effectiveResetKey,
        count: Math.min(items.length, baseCount + safeStep),
      };
    });
  };

  return (
    <>
      {gridNode}
      <div
        className="mt-[20px] flex flex-col items-center gap-[8px]"
        data-testid="catalog-show-more-wrap"
      >
        <p
          className="m-[0px]! text-[13px] text-fg-secondary rate-tabular"
          aria-live="polite"
        >
          {copy.showingLabel}
        </p>
        {remainingCount > 0 && (
          <Button
            type="button"
            variant="outline"
            size="sm"
            className="min-h-[44px] min-w-[200px] px-[20px] text-[14px] font-semibold"
            onClick={handleShowMore}
            aria-label={copy.ariaLabel}
            data-testid="catalog-show-more-btn"
          >
            {copy.showMoreLabel}
          </Button>
        )}
      </div>
    </>
  );
}
