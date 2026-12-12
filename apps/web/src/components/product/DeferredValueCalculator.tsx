'use client';

import React, {
  Suspense,
  useEffect,
  useRef,
  useState,
  type ComponentProps,
} from 'react';
import type ProductValueCalculator from '@/components/leaderboard/ProductValueCalculator';

// Mirrors MAX_VALID_VND_PRICE in @/lib/rate-domain-core without pulling server
// domain tables into this minimal client wrapper.
const MAX_VALID_VND_PRICE = 1_000_000_000;

const LazyProductValueCalculator = React.lazy(
  () => import('@/components/leaderboard/ProductValueCalculator')
);

export type DeferredValueCalculatorProps = ComponentProps<
  typeof ProductValueCalculator
> & {
  /** Server-rendered eyebrow label shown in the lightweight placeholder. */
  readonly placeholderEyebrow: string;
  /** Server-rendered heading shown in the lightweight placeholder. */
  readonly placeholderHeading: string;
  /** Viewport root margin used to prefetch before the calculator enters view. */
  readonly rootMargin?: string;
};

function hasValidMinPrice(minPriceVnd: number): boolean {
  const numeric = Number(minPriceVnd);
  return (
    Number.isFinite(numeric) && numeric > 0 && numeric <= MAX_VALID_VND_PRICE
  );
}

function ValueCalculatorSkeleton({
  eyebrow,
  heading,
  busy = false,
}: {
  eyebrow: string;
  heading: string;
  busy?: boolean;
}) {
  return (
    <div
      data-testid="deferred-value-calculator"
      aria-busy={busy || undefined}
      className="mb-[24px] min-h-[340px] rounded-[var(--rate-radius-card)] border-[1px] border-solid border-border-subtle bg-surface p-[16px] shadow-xs sm:p-[24px]"
    >
      <span className="rate-eyebrow mb-[4px] text-ink-primary!">{eyebrow}</span>
      <h3 className="mt-[0px]! mb-[12px]! text-lg! leading-[1.3]! font-bold! text-fg-primary!">
        {heading}
      </h3>
      <div
        aria-hidden="true"
        className="grid grid-cols-2 gap-[12px] md:grid-cols-4"
      >
        <div className="h-[88px] rounded-[10px] bg-elevated" />
        <div className="h-[88px] rounded-[10px] bg-elevated" />
        <div className="h-[88px] rounded-[10px] bg-elevated" />
        <div className="h-[88px] rounded-[10px] bg-elevated" />
      </div>
    </div>
  );
}

/**
 * Defers loading the below-the-fold `ProductValueCalculator` chunk and DOM until
 * the section approaches the viewport (DOS/Rate#3740), keeping both the initial
 * mobile JS transfer and SSR HTML transfer lean while preserving heading order.
 */
export default function DeferredProductValueCalculator({
  placeholderEyebrow,
  placeholderHeading,
  rootMargin = '400px 0px',
  ...calculatorProps
}: DeferredValueCalculatorProps) {
  const isRenderable = hasValidMinPrice(calculatorProps.minPriceVnd);
  const sentinelRef = useRef<HTMLDivElement | null>(null);
  const [shouldMount, setShouldMount] = useState(false);

  useEffect(() => {
    if (!isRenderable || shouldMount) return;

    const mountNow = () => setShouldMount(true);
    window.addEventListener('beforeprint', mountNow);

    if (typeof IntersectionObserver === 'undefined') {
      mountNow();
      return () => {
        window.removeEventListener('beforeprint', mountNow);
      };
    }

    const el = sentinelRef.current;
    if (!el) {
      return () => {
        window.removeEventListener('beforeprint', mountNow);
      };
    }

    let observer: IntersectionObserver | null = null;
    try {
      observer = new IntersectionObserver(
        (entries) => {
          for (const entry of entries) {
            if (entry.isIntersecting) {
              mountNow();
              observer?.disconnect();
              break;
            }
          }
        },
        { rootMargin }
      );
      observer.observe(el);
    } catch {
      mountNow();
    }

    return () => {
      window.removeEventListener('beforeprint', mountNow);
      observer?.disconnect();
    };
  }, [isRenderable, rootMargin, shouldMount]);

  if (!isRenderable) {
    return null;
  }

  if (!shouldMount) {
    return (
      <div ref={sentinelRef}>
        <ValueCalculatorSkeleton
          eyebrow={placeholderEyebrow}
          heading={placeholderHeading}
        />
      </div>
    );
  }

  return (
    <Suspense
      fallback={
        <ValueCalculatorSkeleton
          eyebrow={placeholderEyebrow}
          heading={placeholderHeading}
          busy
        />
      }
    >
      <LazyProductValueCalculator {...calculatorProps} />
    </Suspense>
  );
}
