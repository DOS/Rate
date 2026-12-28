'use client';

import React, { Component, useEffect, useId, useRef, useState } from 'react';
import type { VersusAiTimingVerdictProps } from './VersusAiTimingVerdict';
import { getVersusAiTimingCopy } from './versus-ai-timing-copy';

type VersusAiTimingModule = typeof import('./VersusAiTimingVerdict');

let timingModulePromise: Promise<VersusAiTimingModule> | null = null;

function loadVersusAiTimingVerdict(): Promise<VersusAiTimingModule> {
  if (!timingModulePromise) {
    timingModulePromise = import('./VersusAiTimingVerdict').catch((err) => {
      timingModulePromise = null;
      throw err;
    });
  }
  return timingModulePromise;
}

const InnerVersusAiTimingVerdict = React.lazy(loadVersusAiTimingVerdict);

export const VERSUS_AI_TIMING_OBSERVER_OPTIONS: IntersectionObserverInit = {
  rootMargin: '400px 0px',
};

export const VERSUS_AI_TIMING_ANCHOR_HASHES: readonly string[] = [
  '#versus-ai-timing',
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
 * Defers downloading and mounting `VersusAiTimingVerdict` until the sentinel
 * approaches the viewport, printing begins, or the URL hash targets
 * `#versus-ai-timing`. Falls back to immediate mount when
 * `IntersectionObserver` is unavailable or throws.
 */
export function observeVersusAiTimingMount(
  node: Element | null,
  onEnter: () => void,
  options: IntersectionObserverInit = VERSUS_AI_TIMING_OBSERVER_OPTIONS,
  triggerHashes: readonly string[] = VERSUS_AI_TIMING_ANCHOR_HASHES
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

export function VersusAiTimingSkeleton({
  locale,
  withId = false,
}: {
  readonly locale?: string;
  readonly withId?: boolean;
}) {
  const copy = getVersusAiTimingCopy(locale);
  const statusId = useId();

  return (
    <div
      id={withId ? 'versus-ai-timing' : undefined}
      className="mt-[16px] min-h-[168px] rounded-[14px] border-[1px] border-solid border-border-subtle bg-surface p-[16px] shadow-xs sm:p-[20px]"
      data-lazy-section="versus-ai-timing"
    >
      <p id={statusId} role="status" className="sr-only">
        {copy.loadingAria}
      </p>
      <div
        aria-hidden="true"
        className="flex flex-col gap-[12px] animate-pulse motion-reduce:animate-none"
      >
        <div className="h-[14px] w-[96px] rounded-[6px] bg-elevated" />
        <div className="h-[22px] w-[240px] max-w-full rounded-[6px] bg-elevated" />
        <div className="grid grid-cols-1 gap-[12px] md:grid-cols-2">
          <div className="h-[96px] rounded-[12px] bg-elevated" />
          <div className="h-[96px] rounded-[12px] bg-elevated" />
        </div>
      </div>
    </div>
  );
}

interface LazyVersusAiTimingErrorBoundaryState {
  readonly hasError: boolean;
}

class LazyVersusAiTimingErrorBoundary extends Component<
  {
    readonly locale?: string;
    readonly children: React.ReactNode;
  },
  LazyVersusAiTimingErrorBoundaryState
> {
  state: LazyVersusAiTimingErrorBoundaryState = { hasError: false };

  static getDerivedStateFromError(): LazyVersusAiTimingErrorBoundaryState {
    return { hasError: true };
  }

  override render() {
    if (this.state.hasError) {
      const copy = getVersusAiTimingCopy(this.props.locale);
      return (
        <div
          id="versus-ai-timing"
          role="region"
          aria-label={copy.heading}
          className="mt-[16px] rounded-[14px] border-[1px] border-solid border-border-subtle bg-surface p-[16px] text-[13px] text-fg-secondary shadow-xs sm:p-[20px]"
          data-lazy-section="versus-ai-timing"
          data-testid="versus-ai-timing-chunk-error"
        >
          {copy.chunkErrorMessage}
        </div>
      );
    }
    return this.props.children;
  }
}

/**
 * Viewport-gated client `React.lazy` loader for `VersusAiTimingVerdict`
 * (DOS/Rate#5992). Keeps initial `/compare/[versus]` JS transfer at 0 B for
 * the AI timing comparison card and `watchlist-store` until the placeholder
 * approaches the viewport (within 400px), printing begins, or the URL hash
 * targets `#versus-ai-timing`.
 */
export function LazyVersusAiTimingVerdict(props: VersusAiTimingVerdictProps) {
  const [shouldMount, setShouldMount] = useState(false);
  const sentinelRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (shouldMount) return;
    return observeVersusAiTimingMount(sentinelRef.current, () => {
      setShouldMount(true);
    });
  }, [shouldMount]);

  if (!shouldMount) {
    return (
      <div ref={sentinelRef} id="versus-ai-timing" className="min-w-0">
        <VersusAiTimingSkeleton locale={props.locale} />
      </div>
    );
  }

  return (
    <LazyVersusAiTimingErrorBoundary locale={props.locale}>
      <React.Suspense
        fallback={<VersusAiTimingSkeleton locale={props.locale} withId />}
      >
        <div id="versus-ai-timing" className="min-w-0">
          <InnerVersusAiTimingVerdict {...props} />
        </div>
      </React.Suspense>
    </LazyVersusAiTimingErrorBoundary>
  );
}

export default LazyVersusAiTimingVerdict;
