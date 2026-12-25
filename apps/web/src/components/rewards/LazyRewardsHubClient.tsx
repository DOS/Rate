'use client';

import React, {
  Component,
  Suspense,
  startTransition,
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type ComponentProps,
  type ReactNode,
} from 'react';
import type RewardsHubClient from './RewardsHubClient';

const useIsomorphicLayoutEffect =
  typeof window !== 'undefined' ? useLayoutEffect : useEffect;

type RewardsHubClientModule = typeof import('./RewardsHubClient');

let rewardsHubModulePromise: Promise<RewardsHubClientModule> | null = null;

/**
 * Loads the deferred `RewardsHubClient` client chunk on demand while allowing
 * retry if a speculative preload fails due to a transient network error
 * (DOS/Rate#4813).
 */
function loadRewardsHubClient(): Promise<RewardsHubClientModule> {
  if (!rewardsHubModulePromise) {
    rewardsHubModulePromise = import('./RewardsHubClient').catch((err) => {
      rewardsHubModulePromise = null;
      InnerRewardsHubClient = React.lazy(loadRewardsHubClient);
      throw err;
    });
  }
  return rewardsHubModulePromise;
}

/**
 * Speculatively starts downloading the `RewardsHubClient` chunk without
 * unmounting the SSR facade mid-tap.
 */
export function preloadRewardsHubClient(): void {
  void loadRewardsHubClient().catch(() => {
    // Ignore speculative preload errors; mount path keeps SSR facade on failure.
  });
}

let InnerRewardsHubClient = React.lazy(loadRewardsHubClient);

const DEFAULT_REWARDS_FALLBACK = (
  <div
    className="min-h-[420px]"
    data-lazy-section="rewards-hub"
    aria-busy="true"
  />
);

export interface RewardsHubErrorBoundaryProps {
  readonly fallback: ReactNode;
  readonly children?: ReactNode;
}

interface RewardsHubErrorBoundaryState {
  readonly hasError: boolean;
}

/**
 * Keeps the server-rendered SSR facade visible if loading or rendering the
 * deferred `RewardsHubClient` chunk fails (e.g. offline or stale chunk 404).
 */
export class RewardsHubErrorBoundary extends Component<
  RewardsHubErrorBoundaryProps,
  RewardsHubErrorBoundaryState
> {
  state: RewardsHubErrorBoundaryState = { hasError: false };

  static getDerivedStateFromError(): RewardsHubErrorBoundaryState {
    return { hasError: true };
  }

  override render() {
    if (this.state.hasError) {
      return this.props.fallback;
    }
    return this.props.children;
  }
}

/**
 * Subscribes to `window`'s `beforeprint` event while the SSR facade is still
 * active so printing retries mounting the full hub if needed.
 */
export function observeBeforePrintMount(onMount: () => void): () => void {
  if (
    typeof window === 'undefined' ||
    typeof window.addEventListener !== 'function'
  ) {
    return () => {};
  }

  let settled = false;
  let listenerAttached = false;

  const detach = () => {
    if (
      listenerAttached &&
      typeof window !== 'undefined' &&
      typeof window.removeEventListener === 'function'
    ) {
      listenerAttached = false;
      try {
        window.removeEventListener('beforeprint', trigger);
      } catch {
        // Ignore cleanup errors in non-standard environments.
      }
    }
  };

  const trigger = () => {
    if (settled) return;
    settled = true;
    detach();
    onMount();
  };

  try {
    window.addEventListener('beforeprint', trigger);
    listenerAttached = true;
  } catch {
    return () => {};
  }

  return () => {
    if (settled) return;
    settled = true;
    detach();
  };
}

/**
 * Tracks active pointer presses inside the SSR facade container so async chunk
 * resolution never unmounts a tapped navigation link mid-gesture between
 * `pointerdown` and `click`.
 */
export function observeRewardsPointerGuard(
  container: HTMLElement | null,
  onPointerDownChange: (active: boolean) => void
): () => void {
  if (!container || typeof container.addEventListener !== 'function') {
    return () => {};
  }

  let pointerDownActive = false;
  let pointerUpClearTimer: ReturnType<typeof setTimeout> | null = null;

  const cancelClearTimer = () => {
    if (pointerUpClearTimer !== null) {
      clearTimeout(pointerUpClearTimer);
      pointerUpClearTimer = null;
    }
  };

  const setPointerDown = (active: boolean) => {
    if (pointerDownActive === active) return;
    pointerDownActive = active;
    onPointerDownChange(active);
  };

  const handlePointerDown = (event: Event) => {
    const btn =
      event && typeof event === 'object'
        ? (event as PointerEvent).button
        : undefined;
    // Ignore secondary/context-menu/auxiliary buttons (e.g. right-click button
    // 2) because opening a context menu can suppress `pointerup`.
    if (btn !== undefined && btn !== 0 && btn !== 1) {
      return;
    }
    cancelClearTimer();
    setPointerDown(true);
  };

  const handlePointerUp = () => {
    if (!pointerDownActive) return;
    cancelClearTimer();
    pointerUpClearTimer = setTimeout(() => {
      pointerUpClearTimer = null;
      setPointerDown(false);
    }, 0);
  };

  const handlePointerCancel = () => {
    cancelClearTimer();
    setPointerDown(false);
  };

  const handleVisibilityChange = () => {
    if (
      typeof document !== 'undefined' &&
      (document.visibilityState === 'hidden' || document.hidden === true)
    ) {
      cancelClearTimer();
      setPointerDown(false);
    }
  };

  try {
    container.addEventListener('pointerdown', handlePointerDown);
  } catch {
    return () => {};
  }

  const attachedWindow: Array<readonly [string, EventListener]> = [];
  if (
    typeof window !== 'undefined' &&
    typeof window.addEventListener === 'function'
  ) {
    for (const [type, handler] of [
      ['pointerup', handlePointerUp],
      ['pointercancel', handlePointerCancel],
      ['blur', handlePointerCancel],
    ] as const) {
      try {
        window.addEventListener(type, handler);
        attachedWindow.push([type, handler]);
      } catch {
        // Ignore window attachment errors in non-standard environments.
      }
    }
  }

  let attachedVisibility = false;
  if (
    typeof document !== 'undefined' &&
    typeof document.addEventListener === 'function'
  ) {
    try {
      document.addEventListener('visibilitychange', handleVisibilityChange);
      attachedVisibility = true;
    } catch {
      // Ignore document attachment errors in non-standard environments.
    }
  }

  let cleaned = false;
  return () => {
    if (cleaned) return;
    cleaned = true;
    cancelClearTimer();
    setPointerDown(false);
    if (typeof container.removeEventListener === 'function') {
      try {
        container.removeEventListener('pointerdown', handlePointerDown);
      } catch {
        // Ignore cleanup errors in non-standard environments.
      }
    }
    if (
      typeof window !== 'undefined' &&
      typeof window.removeEventListener === 'function'
    ) {
      for (const [type, handler] of attachedWindow) {
        try {
          window.removeEventListener(type, handler);
        } catch {
          // Ignore window cleanup errors in non-standard environments.
        }
      }
    }
    if (
      attachedVisibility &&
      typeof document !== 'undefined' &&
      typeof document.removeEventListener === 'function'
    ) {
      try {
        document.removeEventListener(
          'visibilitychange',
          handleVisibilityChange
        );
      } catch {
        // Ignore document cleanup errors in non-standard environments.
      }
    }
  };
}

export interface RewardsFocusedLinkSnapshot {
  readonly href: string;
  readonly index: number;
}

/**
 * Records which SSR facade anchor currently holds keyboard focus right before
 * swapping in the live `RewardsHubClient`, so keyboard users navigating links
 * (breadcrumb, Open requests, Sign in) are never dropped back to `<body>`.
 */
export function captureRewardsFocusedLink(
  container: HTMLElement | null,
  activeElement?: Element | null
): RewardsFocusedLinkSnapshot | null {
  const active =
    activeElement !== undefined
      ? activeElement
      : typeof document !== 'undefined'
        ? document.activeElement
        : null;
  if (!container || !active) return null;
  if (typeof container.contains === 'function' && !container.contains(active)) {
    return null;
  }
  const tagName =
    typeof active.tagName === 'string' ? active.tagName.toUpperCase() : '';
  if (tagName !== 'A') return null;
  const href =
    typeof active.getAttribute === 'function'
      ? active.getAttribute('href')
      : null;
  if (!href) return null;

  let index = 0;
  if (typeof container.querySelectorAll === 'function') {
    const anchors = container.querySelectorAll('a[href]');
    let matchCount = 0;
    for (let i = 0; i < anchors.length; i += 1) {
      const anchor = anchors[i];
      if (!anchor) continue;
      if (anchor.getAttribute('href') === href) {
        if (anchor === active) {
          index = matchCount;
          break;
        }
        matchCount += 1;
      }
    }
  }
  return { href, index };
}

/**
 * Restores keyboard focus onto the matching live `RewardsHubClient` anchor
 * after the SSR facade unmounts, ONLY when browser focus actually fell back to
 * `null`, `document.body`, `document.documentElement`, or a disconnected node
 * (never stealing focus if the user tabbed to a header/footer control).
 */
export function restoreRewardsFocusedLink(
  container: HTMLElement | null,
  snapshot: RewardsFocusedLinkSnapshot | null,
  activeElement?: Element | null
): boolean {
  if (!container || !snapshot) return false;
  const active =
    activeElement !== undefined
      ? activeElement
      : typeof document !== 'undefined'
        ? document.activeElement
        : null;
  const body = typeof document !== 'undefined' ? document.body : null;
  const docEl =
    typeof document !== 'undefined' ? document.documentElement : null;
  const focusLost =
    !active ||
    active === body ||
    active === docEl ||
    (active as Node).isConnected === false;
  if (!focusLost) {
    return false;
  }
  if (typeof container.querySelectorAll !== 'function') return false;

  const anchors = container.querySelectorAll<HTMLAnchorElement>('a[href]');
  let fallbackMatch: HTMLAnchorElement | null = null;
  let matchCount = 0;
  for (let i = 0; i < anchors.length; i += 1) {
    const anchor = anchors[i];
    if (!anchor) continue;
    if (anchor.getAttribute('href') !== snapshot.href) continue;
    if (!fallbackMatch) fallbackMatch = anchor;
    if (matchCount === snapshot.index) {
      try {
        anchor.focus({ preventScroll: true });
      } catch {
        anchor.focus();
      }
      return true;
    }
    matchCount += 1;
  }

  if (fallbackMatch) {
    try {
      fallbackMatch.focus({ preventScroll: true });
    } catch {
      fallbackMatch.focus();
    }
    return true;
  }
  return false;
}

function RewardsHubMountEffect({
  containerRef,
  focusedLinkRef,
}: {
  readonly containerRef: React.RefObject<HTMLDivElement | null>;
  readonly focusedLinkRef: React.MutableRefObject<RewardsFocusedLinkSnapshot | null>;
}) {
  useIsomorphicLayoutEffect(() => {
    const snapshot = focusedLinkRef.current;
    focusedLinkRef.current = null;
    if (snapshot) {
      restoreRewardsFocusedLink(containerRef.current, snapshot);
    }
  }, [containerRef, focusedLinkRef]);

  return null;
}

export type LazyRewardsHubClientProps = ComponentProps<
  typeof RewardsHubClient
> & {
  readonly ssrFallback?: ReactNode;
  readonly children?: ReactNode;
};

/**
 * Client-side `React.lazy` loader for `RewardsHubClient` on `/rewards`
 * (DOS/Rate#4813).
 *
 * The server renders a 100% SSR-parity facade as `children` (or `ssrFallback`)
 * preserving the visible breadcrumb (`data-testid="breadcrumb"`), `<h1>`,
 * `[data-speakable="rewards-subtitle"]`, 4-card HUD, quests, verified purchase
 * tiles, ledger table semantics (`<TableCaption className="sr-only">`,
 * `<TableHead scope="col">`), sidebar, and 44px mobile targets so initial
 * paint ships 0 B of `RewardsHubClient` JS with CLS 0.000 and ISR
 * (`revalidate = 300`). On client mount, hydrates inside `startTransition` so
 * authenticated visitors fetch their live `/api/v1/rate/rewards/summary`
 * balance and immutable ledger with zero jank.
 */
export function LazyRewardsHubClient({
  ssrFallback,
  children,
  ...hubProps
}: LazyRewardsHubClientProps) {
  const [shouldMount, setShouldMount] = useState(false);
  const containerRef = useRef<HTMLDivElement | null>(null);
  const isMountedRef = useRef(true);
  const pointerDownActiveRef = useRef(false);
  const deferredMountRef = useRef(false);
  const focusedLinkRef = useRef<RewardsFocusedLinkSnapshot | null>(null);

  useEffect(() => {
    isMountedRef.current = true;
    return () => {
      isMountedRef.current = false;
    };
  }, []);

  const commitMount = useCallback(() => {
    if (!isMountedRef.current) return;
    if (pointerDownActiveRef.current) {
      deferredMountRef.current = true;
      return;
    }
    deferredMountRef.current = false;
    focusedLinkRef.current = captureRewardsFocusedLink(containerRef.current);
    startTransition(() => {
      setShouldMount(true);
    });
  }, []);

  // Preload the split chunk first so the SSR facade stays mounted while
  // downloading, then swap inside startTransition once ready (never mid-tap).
  const requestMount = useCallback(() => {
    void loadRewardsHubClient()
      .then(() => {
        commitMount();
      })
      .catch(() => {
        // Keep the SSR facade visible if chunk loading fails.
      });
  }, [commitMount]);

  const handlePointerDownChange = useCallback(
    (active: boolean) => {
      pointerDownActiveRef.current = active;
      if (!active && deferredMountRef.current) {
        commitMount();
      }
    },
    [commitMount]
  );

  useEffect(() => {
    if (shouldMount) return;
    const stopPointer = observeRewardsPointerGuard(
      containerRef.current,
      handlePointerDownChange
    );
    const stopPrint = observeBeforePrintMount(requestMount);
    requestMount();
    return () => {
      stopPointer();
      stopPrint();
    };
  }, [shouldMount, requestMount, handlePointerDownChange]);

  const resolvedFallback = ssrFallback ?? children ?? DEFAULT_REWARDS_FALLBACK;

  return (
    <div ref={containerRef} data-lazy-section="rewards-hub">
      {shouldMount ? (
        <RewardsHubErrorBoundary fallback={resolvedFallback}>
          <Suspense fallback={resolvedFallback}>
            <InnerRewardsHubClient {...hubProps} />
            <RewardsHubMountEffect
              containerRef={containerRef}
              focusedLinkRef={focusedLinkRef}
            />
          </Suspense>
        </RewardsHubErrorBoundary>
      ) : (
        resolvedFallback
      )}
    </div>
  );
}

export default LazyRewardsHubClient;
