'use client';

import React, { Component, useEffect, useId, useRef, useState } from 'react';
import type { BuyOrWaitCardProps } from './BuyOrWaitCard';
import { getBuyOrWaitCopy } from './buy-or-wait-copy';

const InnerBuyOrWaitCard = React.lazy(() => import('./BuyOrWaitCard'));

export const BUY_OR_WAIT_OBSERVER_OPTIONS: IntersectionObserverInit = {
  rootMargin: '400px 0px',
};

export const BUY_OR_WAIT_ANCHOR_HASHES: readonly string[] = [
  '#pdv-buy-or-wait',
  '#buy-or-wait-card',
];

function readWindowHash(): string {
  try {
    if (typeof window === 'undefined' || !window.location) return '';
    const raw = window.location.hash;
    return typeof raw === 'string' ? raw.trim() : '';
  } catch {
    return '';
  }
}

/**
 * Defers downloading and mounting `BuyOrWaitCard` until the sentinel approaches
 * the viewport (`rootMargin`), printing begins, or a deep-link targets
 * `#pdv-buy-or-wait` / `#buy-or-wait-card`. Falls back to immediate mount when
 * `IntersectionObserver` is unavailable or throws.
 */
export function observeBuyOrWaitMount(
  node: Element | null,
  onEnter: () => void,
  options: IntersectionObserverInit = BUY_OR_WAIT_OBSERVER_OPTIONS,
  triggerHashes: readonly string[] = BUY_OR_WAIT_ANCHOR_HASHES
): () => void {
  const matchesHash = () =>
    triggerHashes.length > 0 && triggerHashes.includes(readWindowHash());

  if (typeof IntersectionObserver === 'undefined' || !node || matchesHash()) {
    onEnter();
    return () => {};
  }

  let settled = false;
  let observer: IntersectionObserver | null = null;
  let hasBeforePrint = false;
  let hasHashChange = false;

  const onHashChange = () => {
    if (matchesHash()) {
      trigger();
    }
  };

  const cleanup = () => {
    const active = observer;
    observer = null;
    try {
      active?.disconnect();
    } catch {
      // Ignore disconnect errors during teardown.
    }
    if (
      typeof window !== 'undefined' &&
      typeof window.removeEventListener === 'function'
    ) {
      if (hasBeforePrint) {
        hasBeforePrint = false;
        try {
          window.removeEventListener('beforeprint', trigger);
        } catch {
          // Ignore removeEventListener errors.
        }
      }
      if (hasHashChange) {
        hasHashChange = false;
        try {
          window.removeEventListener('hashchange', onHashChange);
        } catch {
          // Ignore removeEventListener errors.
        }
      }
    }
  };

  const trigger = () => {
    if (settled) return;
    settled = true;
    cleanup();
    onEnter();
  };

  try {
    observer = new IntersectionObserver((entries) => {
      for (const entry of entries) {
        if (entry.isIntersecting || entry.intersectionRatio > 0) {
          trigger();
          break;
        }
      }
    }, options);
    observer.observe(node);
  } catch {
    cleanup();
    if (!settled) {
      settled = true;
      onEnter();
    }
    return () => {};
  }

  if (
    !settled &&
    typeof window !== 'undefined' &&
    typeof window.addEventListener === 'function'
  ) {
    try {
      window.addEventListener('beforeprint', trigger);
      hasBeforePrint = true;
    } catch {
      // Ignore addEventListener failures.
    }
    if (triggerHashes.length > 0) {
      try {
        window.addEventListener('hashchange', onHashChange);
        hasHashChange = true;
      } catch {
        // Ignore addEventListener failures.
      }
    }
  }

  return () => {
    if (settled) return;
    settled = true;
    cleanup();
  };
}

export function BuyOrWaitCardSkeleton({
  locale,
  withId = false,
}: {
  readonly locale?: string;
  readonly withId?: boolean;
}) {
  const copy = getBuyOrWaitCopy(locale);
  const statusId = useId();

  return (
    <div
      id={withId ? 'pdv-buy-or-wait' : undefined}
      className="mb-[32px] min-h-[220px] rounded-[14px] border-[1px] border-solid border-border-subtle bg-surface p-[20px] shadow-xs sm:p-[24px]"
      data-lazy-section="buy-or-wait"
    >
      <p id={statusId} role="status" className="sr-only">
        {copy.loadingAria}
      </p>
      <div
        aria-hidden="true"
        className="flex flex-col gap-[16px] animate-pulse motion-reduce:animate-none"
      >
        <div className="flex flex-col gap-[10px] sm:flex-row sm:items-start sm:justify-between">
          <div className="flex flex-col gap-[8px]">
            <div className="h-[14px] w-[96px] rounded-[6px] bg-elevated" />
            <div className="h-[24px] w-[220px] max-w-full rounded-[6px] bg-elevated" />
          </div>
          <div className="h-[28px] w-[112px] rounded-[6px] bg-elevated" />
        </div>
        <div className="h-[10px] w-full rounded-[999px] bg-elevated" />
        <div className="flex flex-col gap-[8px]">
          <div className="h-[14px] w-full rounded-[6px] bg-elevated" />
          <div className="h-[14px] w-[86%] rounded-[6px] bg-elevated" />
        </div>
        <div className="flex flex-col gap-[10px] sm:flex-row sm:items-center sm:justify-between">
          <div className="h-[28px] w-[160px] rounded-[6px] bg-elevated" />
          <div className="h-[44px] w-full rounded-[var(--rate-radius-btn)] bg-elevated sm:w-[200px]" />
        </div>
      </div>
    </div>
  );
}

interface LazyBuyOrWaitErrorBoundaryState {
  readonly hasError: boolean;
}

class LazyBuyOrWaitErrorBoundary extends Component<
  {
    readonly locale?: string;
    readonly children: React.ReactNode;
  },
  LazyBuyOrWaitErrorBoundaryState
> {
  state: LazyBuyOrWaitErrorBoundaryState = { hasError: false };

  static getDerivedStateFromError(): LazyBuyOrWaitErrorBoundaryState {
    return { hasError: true };
  }

  override render() {
    if (this.state.hasError) {
      const copy = getBuyOrWaitCopy(this.props.locale);
      return (
        <div
          id="pdv-buy-or-wait"
          role="region"
          aria-label={copy.heading}
          className="mb-[32px] rounded-[14px] border-[1px] border-solid border-border-subtle bg-surface p-[20px] text-[14px] text-fg-secondary shadow-xs sm:p-[24px]"
          data-lazy-section="buy-or-wait"
          data-testid="buy-or-wait-error"
        >
          {copy.errorMessage}
        </div>
      );
    }
    return this.props.children;
  }
}

/**
 * Viewport-gated client `React.lazy` loader for `BuyOrWaitCard`
 * (DOS/Rate#5964). Keeps initial Product Detail JS transfer at 0 B for the
 * card and its watchlist-store helper until the placeholder approaches the
 * viewport (within 400px), printing begins, or the URL hash targets
 * `#pdv-buy-or-wait` / `#buy-or-wait-card`.
 */
export function LazyBuyOrWaitCard(props: BuyOrWaitCardProps) {
  const [shouldMount, setShouldMount] = useState(false);
  const sentinelRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (shouldMount) return;
    return observeBuyOrWaitMount(sentinelRef.current, () => {
      setShouldMount(true);
    });
  }, [shouldMount]);

  if (!shouldMount) {
    return (
      <div ref={sentinelRef} id="pdv-buy-or-wait" className="min-w-0">
        <BuyOrWaitCardSkeleton locale={props.locale} />
      </div>
    );
  }

  return (
    <LazyBuyOrWaitErrorBoundary locale={props.locale}>
      <React.Suspense
        fallback={<BuyOrWaitCardSkeleton locale={props.locale} withId />}
      >
        <div id="pdv-buy-or-wait" className="min-w-0">
          <InnerBuyOrWaitCard {...props} />
        </div>
      </React.Suspense>
    </LazyBuyOrWaitErrorBoundary>
  );
}

export default LazyBuyOrWaitCard;
