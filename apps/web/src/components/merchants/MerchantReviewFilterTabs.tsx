'use client';

import { useEffect, useRef, useState, type KeyboardEvent } from 'react';
import styles from '@/app/[locale]/merchants/[id]/merchant-profile.module.css';
import { cn } from '@/lib/utils';
import {
  MERCHANT_REVIEW_FILTER_KEYS,
  matchesMerchantReviewFilter,
  type MerchantReviewFilterKey,
} from './merchant-review-filters';

/** Compact tuple: [tablistAria, allLabel, withReplyLabel, emptyTitle, resetBtn] */
export type MerchantReviewFilterLabelsTuple = readonly [
  string,
  string,
  string,
  string,
  string,
];

/** Compact tuple matching MERCHANT_REVIEW_FILTER_KEYS order: [all, 5, 4, 3, 2, 1, reply] */
export type MerchantReviewFilterCountsTuple = readonly [
  number,
  number,
  number,
  number,
  number,
  number,
  number,
];

export interface MerchantReviewFilterTabsProps {
  readonly listId: string;
  readonly counts: MerchantReviewFilterCountsTuple;
  readonly labels: MerchantReviewFilterLabelsTuple;
}

/**
 * Lightweight, keyboard-accessible review filter tabs (`All` / `5★`..`1★` /
 * `With Seller Reply`). Controls server-rendered review `<article>` items in
 * `#${listId}` without duplicating review JSX in the RSC flight payload,
 * staying well under `perf-budget.spec.ts` caps (DOS/Rate#3725).
 */
export default function MerchantReviewFilterTabs({
  listId,
  counts,
  labels,
}: MerchantReviewFilterTabsProps) {
  const [activeIndex, setActiveIndex] = useState(0);
  const [domEmpty, setDomEmpty] = useState<boolean | null>(null);
  const tabRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const activeKey = MERCHANT_REVIEW_FILTER_KEYS[activeIndex] ?? 'all';
  const activeCount = counts[activeIndex] ?? 0;
  const activeTabId = `${listId}-t-${activeKey}`;
  const emptyPanelId = `${listId}-empty`;
  const isEmpty = domEmpty ?? activeCount === 0;

  useEffect(() => {
    const listEl = document.getElementById(listId);
    if (!listEl) return;
    listEl.setAttribute('aria-labelledby', activeTabId);
    const nodes = listEl.querySelectorAll<HTMLElement>('[data-rs]');
    let visibleCount = 0;
    nodes.forEach((node) => {
      const star = Number(node.dataset.rs ?? 0);
      const hasReply = node.dataset.rr === '1';
      const show = matchesMerchantReviewFilter(star, hasReply, activeKey);
      node.hidden = !show;
      if (show) visibleCount += 1;
    });
    const noMatches = visibleCount === 0;
    listEl.hidden = noMatches;
    setDomEmpty(noMatches);
    return () => {
      listEl.hidden = false;
      listEl.setAttribute('aria-labelledby', `${listId}-t-all`);
      nodes.forEach((node) => {
        node.hidden = false;
      });
    };
  }, [activeKey, activeTabId, listId]);

  const getTabLabel = (key: MerchantReviewFilterKey): string => {
    if (key === 'all') return labels[1];
    if (key === 'reply') return labels[2];
    return `${key}★`;
  };

  const selectTab = (nextIndex: number) => {
    setDomEmpty(null);
    setActiveIndex(nextIndex);
  };

  const handleKeyDown = (
    event: KeyboardEvent<HTMLButtonElement>,
    index: number
  ) => {
    const total = MERCHANT_REVIEW_FILTER_KEYS.length;
    let nextIndex = -1;
    if (event.key === 'ArrowRight') {
      nextIndex = (index + 1) % total;
    } else if (event.key === 'ArrowLeft') {
      nextIndex = (index - 1 + total) % total;
    } else if (event.key === 'Home') {
      nextIndex = 0;
    } else if (event.key === 'End') {
      nextIndex = total - 1;
    } else {
      return;
    }
    event.preventDefault();
    selectTab(nextIndex);
    tabRefs.current[nextIndex]?.focus();
  };

  const handleReset = () => {
    selectTab(0);
    tabRefs.current[0]?.focus();
  };

  return (
    <>
      <div
        role="tablist"
        aria-label={labels[0]}
        className={cn(
          styles.tabBar,
          'flex-nowrap! overflow-x-auto snap-x snap-proximity pb-[4px] [scrollbar-width:thin] sm:flex-wrap! sm:overflow-visible sm:pb-[0px]'
        )}
        data-testid="merchant-review-filter-tabs"
      >
        {MERCHANT_REVIEW_FILTER_KEYS.map((key, index) => {
          const isSelected = activeIndex === index;
          const count = counts[index] ?? 0;
          const tabId = `${listId}-t-${key}`;
          const controlsId = isSelected && isEmpty ? emptyPanelId : listId;
          return (
            <button
              key={key}
              ref={(el) => {
                tabRefs.current[index] = el;
              }}
              id={tabId}
              type="button"
              role="tab"
              aria-selected={isSelected}
              aria-controls={controlsId}
              tabIndex={isSelected ? 0 : -1}
              className="shrink-0 snap-start transition-colors hover:border-border-strong focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus-ring motion-reduce:transition-none"
              data-testid={`merchant-review-tab-${key}`}
              onClick={() => selectTab(index)}
              onKeyDown={(e) => handleKeyDown(e, index)}
            >
              {getTabLabel(key)} ({count})
            </button>
          );
        })}
      </div>

      <div
        id={emptyPanelId}
        role="tabpanel"
        aria-labelledby={activeTabId}
        aria-live="polite"
        className={styles.filterEmpty}
        data-testid="merchant-review-filter-empty"
        hidden={!isEmpty}
      >
        {isEmpty && (
          <>
            <span>{labels[3]}</span>
            <button
              type="button"
              className={cn(
                styles.filterReset,
                'transition-colors hover:bg-elevated focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus-ring motion-reduce:transition-none'
              )}
              data-testid="merchant-review-filter-reset"
              onClick={handleReset}
            >
              {labels[4]}
            </button>
          </>
        )}
      </div>
    </>
  );
}
