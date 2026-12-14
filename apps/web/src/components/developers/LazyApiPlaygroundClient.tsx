'use client';

import React, {
  Suspense,
  useEffect,
  useRef,
  useState,
  type ComponentProps,
} from 'react';
import type ApiPlaygroundClient from './ApiPlaygroundClient';

/**
 * Client-side React.lazy loader for `ApiPlaygroundClient` on `/developers`
 * (DOS/Rate#3959).
 *
 * Unlike `next/dynamic` inside a Server Component (which Turbopack still folds
 * into the route's synchronous client-reference chunk group), a client-side
 * `React.lazy` boundary splits the 2,605-line playground into an on-demand
 * chunk while keeping `/developers` ISR intact (no dynamic navigation hooks).
 */
const InnerApiPlaygroundClient = React.lazy(
  () => import('./ApiPlaygroundClient')
);

export const API_PLAYGROUND_OBSERVER_OPTIONS: IntersectionObserverInit = {
  rootMargin: '400px 0px',
};

export const API_PLAYGROUND_ANCHOR_HASHES: readonly string[] = ['#playground'];

const API_PLAYGROUND_FALLBACK = (
  <div
    data-lazy-section="api-playground"
    aria-busy="true"
    className="min-h-[480px]"
  />
);

function readWindowHash(): string {
  try {
    if (typeof window === 'undefined' || !window.location) return '';
    const raw = window.location.hash;
    return typeof raw === 'string' ? raw.trim() : '';
  } catch {
    return '';
  }
}

function normalizeTriggerHashes(
  triggerHashes?: readonly string[]
): readonly string[] {
  if (!Array.isArray(triggerHashes) || triggerHashes.length === 0) return [];
  const normalized: string[] = [];
  for (let i = 0; i < triggerHashes.length; i += 1) {
    if (!Object.hasOwn(triggerHashes, i)) continue;
    const raw = triggerHashes[i];
    if (typeof raw !== 'string') continue;
    const trimmed = raw.trim();
    if (trimmed) normalized.push(trimmed);
  }
  return normalized;
}

/**
 * Scrolls the permanent `#playground` section into view when the active hash
 * targets `#playground`, ensuring deep links and in-page hero jumps align
 * cleanly once the lazy playground begins mounting (DOS/Rate#3959).
 */
export function scrollApiPlaygroundAnchorIntoView(
  sentinel: Element | null,
  hash: string = readWindowHash()
): boolean {
  if (hash !== '#playground') return false;
  try {
    const fromSentinel =
      typeof sentinel?.closest === 'function'
        ? sentinel.closest('#playground')
        : null;
    const sentinelTarget =
      sentinel && typeof sentinel.scrollIntoView === 'function'
        ? sentinel
        : null;
    const fromDocument =
      !fromSentinel &&
      !sentinelTarget &&
      typeof document !== 'undefined' &&
      typeof document.getElementById === 'function'
        ? document.getElementById('playground')
        : null;
    const target = fromSentinel ?? sentinelTarget ?? fromDocument;
    if (target && typeof target.scrollIntoView === 'function') {
      target.scrollIntoView();
      return true;
    }
  } catch {
    // Ignore scrollIntoView errors in non-DOM/restricted environments.
  }
  return false;
}

/**
 * Defers mounting `ApiPlaygroundClient` until `node` approaches the viewport
 * (within `options.rootMargin`), a `beforeprint` event fires, or the URL hash
 * matches one of `triggerHashes` (initially or on `hashchange`). Falls back to
 * mounting immediately when `IntersectionObserver` is unavailable,
 * construction/observation throws, or `node` is missing (DOS/Rate#3959).
 */
export function observeApiPlaygroundViewportMount(
  node: Element | null,
  onEnter: () => void,
  options: IntersectionObserverInit = API_PLAYGROUND_OBSERVER_OPTIONS,
  triggerHashes: readonly string[] = API_PLAYGROUND_ANCHOR_HASHES
): () => void {
  const activeHashes = normalizeTriggerHashes(triggerHashes);
  const matchesTargetHash = () =>
    activeHashes.length > 0 && activeHashes.includes(readWindowHash());

  if (
    typeof IntersectionObserver !== 'function' ||
    !node ||
    matchesTargetHash()
  ) {
    onEnter();
    return () => {};
  }

  let settled = false;
  let observer: IntersectionObserver | null = null;
  let hasBeforePrintListener = false;
  let hasHashChangeListener = false;

  const cleanupResources = () => {
    const activeObserver = observer;
    observer = null;
    try {
      activeObserver?.disconnect();
    } catch {
      // Ignore disconnect errors so listener teardown and fallback always run.
    }
    if (
      typeof window !== 'undefined' &&
      typeof window.removeEventListener === 'function'
    ) {
      if (hasBeforePrintListener) {
        hasBeforePrintListener = false;
        try {
          window.removeEventListener('beforeprint', trigger);
        } catch {
          // Ignore removeEventListener errors during teardown.
        }
      }
      if (hasHashChangeListener) {
        hasHashChangeListener = false;
        try {
          window.removeEventListener('hashchange', onHashChange);
        } catch {
          // Ignore removeEventListener errors during teardown.
        }
      }
    }
  };

  const trigger = () => {
    if (settled) return;
    settled = true;
    cleanupResources();
    onEnter();
  };

  const onHashChange = () => {
    if (matchesTargetHash()) {
      trigger();
    }
  };

  try {
    observer = new IntersectionObserver((entries) => {
      if (!Array.isArray(entries)) return;
      for (let i = 0; i < entries.length; i += 1) {
        if (!Object.hasOwn(entries, i)) continue;
        const entry = entries[i];
        if (entry && (entry.isIntersecting || entry.intersectionRatio > 0)) {
          trigger();
          break;
        }
      }
    }, options);
    if (!settled) {
      observer.observe(node);
    } else {
      cleanupResources();
    }
  } catch {
    cleanupResources();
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
      if (!settled) {
        hasBeforePrintListener = true;
      }
    } catch {
      // Ignore addEventListener failures; IntersectionObserver still drives mount.
    }
    if (!settled && activeHashes.length > 0) {
      try {
        window.addEventListener('hashchange', onHashChange);
        if (!settled) {
          hasHashChangeListener = true;
        }
      } catch {
        // Ignore addEventListener failures; IntersectionObserver still drives mount.
      }
    }
  }

  return () => {
    if (settled) return;
    settled = true;
    cleanupResources();
  };
}

export type LazyApiPlaygroundClientProps = ComponentProps<
  typeof ApiPlaygroundClient
>;

export default function LazyApiPlaygroundClient(
  props: LazyApiPlaygroundClientProps
) {
  const [shouldMount, setShouldMount] = useState(false);
  const sentinelRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (shouldMount) return;
    const sentinel = sentinelRef.current;
    return observeApiPlaygroundViewportMount(
      sentinel,
      () => {
        scrollApiPlaygroundAnchorIntoView(sentinel);
        setShouldMount(true);
      },
      API_PLAYGROUND_OBSERVER_OPTIONS,
      API_PLAYGROUND_ANCHOR_HASHES
    );
  }, [shouldMount]);

  if (!shouldMount) {
    return (
      <div
        ref={sentinelRef}
        data-lazy-section="api-playground"
        aria-busy="true"
        className="min-h-[480px]"
      />
    );
  }

  return (
    <Suspense fallback={API_PLAYGROUND_FALLBACK}>
      <InnerApiPlaygroundClient {...props} />
    </Suspense>
  );
}
