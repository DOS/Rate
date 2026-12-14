'use client';

import React, {
  Suspense,
  useEffect,
  useRef,
  useState,
  type ComponentProps,
} from 'react';
import type CompareWorkspace from './CompareWorkspace';

/**
 * Viewport-gated client `React.lazy` loader for `CompareWorkspace` on
 * `/compare/[versus]` (DOS/Rate#3955).
 *
 * Unlike `next/dynamic` inside a Server Component (which Turbopack still folds
 * into the route's synchronous client-reference chunk group), a client-side
 * `React.lazy` boundary splits `CompareWorkspace` into an on-demand chunk so
 * initial `/compare/[versus]` loads at `y=0` keep the SSR hero scoreboard fast
 * and defer the below-the-fold matrix until it approaches the viewport or
 * printing begins.
 */
const InnerCompareWorkspace = React.lazy(() => import('./CompareWorkspace'));

export const COMPARE_WORKSPACE_OBSERVER_OPTIONS: IntersectionObserverInit = {
  rootMargin: '400px 0px',
};

const COMPARE_WORKSPACE_FALLBACK = (
  <div
    data-lazy-section="compare-workspace"
    aria-busy="true"
    className="min-h-[640px]"
  />
);

function resolveIntersectionObserver(): typeof IntersectionObserver | null {
  try {
    if (typeof IntersectionObserver === 'function') {
      return IntersectionObserver;
    }
  } catch {
    return null;
  }
  return null;
}

/**
 * Defers mounting `CompareWorkspace` until `node` approaches the viewport
 * (within `options.rootMargin`) or a `beforeprint` event fires. Falls back to
 * mounting immediately when `IntersectionObserver` is unavailable, throws, or
 * `node` is missing (DOS/Rate#3955).
 */
export function observeCompareWorkspaceMount(
  node: Element | null,
  onEnter: () => void,
  options: IntersectionObserverInit = COMPARE_WORKSPACE_OBSERVER_OPTIONS
): () => void {
  const ObserverCtor = resolveIntersectionObserver();
  if (!ObserverCtor || !node) {
    onEnter();
    return () => {};
  }

  let settled = false;
  let observer: IntersectionObserver | null = null;
  let observerDisconnected = false;
  let hasBeforePrintListener = false;

  const cleanupResources = () => {
    const activeObserver = observer;
    observer = null;
    if (activeObserver && !observerDisconnected) {
      observerDisconnected = true;
      try {
        activeObserver.disconnect();
      } catch {
        // Ignore disconnect errors so listener teardown and fallback always run.
      }
    }
    if (hasBeforePrintListener) {
      hasBeforePrintListener = false;
      try {
        if (
          typeof window !== 'undefined' &&
          typeof window.removeEventListener === 'function'
        ) {
          window.removeEventListener('beforeprint', trigger);
        }
      } catch {
        // Ignore removeEventListener errors during teardown.
      }
    }
  };

  const trigger = () => {
    if (settled) return;
    settled = true;
    cleanupResources();
    onEnter();
  };

  try {
    const constructed = new ObserverCtor((entries, io) => {
      if (!entries) return;
      for (const entry of entries) {
        if (entry && (entry.isIntersecting || entry.intersectionRatio > 0)) {
          if (!observer && io) {
            observer = io;
          }
          trigger();
          break;
        }
      }
    }, options);
    if (settled) {
      if (!observerDisconnected) {
        observer = constructed;
        cleanupResources();
      }
      return () => {};
    }
    observer = constructed;
    observer.observe(node);
  } catch {
    cleanupResources();
    if (!settled) {
      settled = true;
      onEnter();
    }
    return () => {};
  }

  if (!settled) {
    try {
      if (
        typeof window !== 'undefined' &&
        typeof window.addEventListener === 'function'
      ) {
        window.addEventListener('beforeprint', trigger);
        hasBeforePrintListener = true;
      }
    } catch {
      // Ignore addEventListener failures; IntersectionObserver still drives mount.
    }
  }

  return () => {
    if (settled) return;
    settled = true;
    cleanupResources();
  };
}

export type LazyCompareWorkspaceProps = ComponentProps<typeof CompareWorkspace>;

export function LazyCompareWorkspace(props: LazyCompareWorkspaceProps) {
  const [shouldMount, setShouldMount] = useState(false);
  const sentinelRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (shouldMount) return;
    return observeCompareWorkspaceMount(
      sentinelRef.current,
      () => setShouldMount(true),
      COMPARE_WORKSPACE_OBSERVER_OPTIONS
    );
  }, [shouldMount]);

  if (!shouldMount) {
    return (
      <div
        ref={sentinelRef}
        data-lazy-section="compare-workspace"
        aria-busy="true"
        className="min-h-[640px]"
      />
    );
  }

  return (
    <Suspense fallback={COMPARE_WORKSPACE_FALLBACK}>
      <InnerCompareWorkspace {...props} />
    </Suspense>
  );
}

export default LazyCompareWorkspace;
