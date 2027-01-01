'use client';

import React, {
  Component,
  Suspense,
  startTransition,
  useCallback,
  useEffect,
  useRef,
  useState,
  type ComponentProps,
  type ReactNode,
} from 'react';
import type WatchlistWorkspace from './WatchlistWorkspace';

type WatchlistWorkspaceModule = typeof import('./WatchlistWorkspace');

let watchlistModulePromise: Promise<WatchlistWorkspaceModule> | null = null;

/**
 * Loads the deferred `WatchlistWorkspace` client chunk on demand while
 * allowing retry if a speculative preload fails due to a transient network error.
 */
function loadWatchlistWorkspace(): Promise<WatchlistWorkspaceModule> {
  if (!watchlistModulePromise) {
    watchlistModulePromise = import('./WatchlistWorkspace').catch((err) => {
      watchlistModulePromise = null;
      throw err;
    });
  }
  return watchlistModulePromise;
}

/**
 * Starts downloading the `WatchlistWorkspace` chunk without unmounting the
 * SSR facade mid-tap on touch devices.
 */
export function preloadWatchlistWorkspace(): void {
  void loadWatchlistWorkspace().catch(() => {
    // Ignore speculative preload errors; mount path keeps SSR facade on failure.
  });
}

const InnerWatchlistWorkspace = React.lazy(
  () => import('./WatchlistWorkspace')
);

const DEFAULT_WATCHLIST_FALLBACK = (
  <div
    className="mx-auto min-h-[360px] w-full max-w-[1320px] px-[12px] py-[20px] sm:px-[16px] md:py-[28px]"
    data-testid="watchlist-workspace-loading"
    aria-busy="true"
  />
);

interface WatchlistErrorBoundaryProps {
  readonly fallback: ReactNode;
  readonly children: ReactNode;
}

interface WatchlistErrorBoundaryState {
  readonly hasError: boolean;
}

/**
 * Keeps the SSR facade visible if loading or rendering the deferred
 * `WatchlistWorkspace` chunk fails (e.g. offline or stale chunk 404).
 */
class WatchlistErrorBoundary extends Component<
  WatchlistErrorBoundaryProps,
  WatchlistErrorBoundaryState
> {
  state: WatchlistErrorBoundaryState = { hasError: false };

  static getDerivedStateFromError(): WatchlistErrorBoundaryState {
    return { hasError: true };
  }

  override render() {
    if (this.state.hasError) {
      return this.props.fallback;
    }
    return this.props.children;
  }
}

const MAX_QUICK_ADD_CARDS = 3;
const QUICK_ADD_INDEX_RE = /^(?:0|[1-9]\d{0,2})$/;
const WATCHLIST_STORAGE_KEY = 'rate_price_watchlist_v1';

export interface PendingWatchlistInteraction {
  quickAddIndex: number | null;
  focusQuickAddIndex: number | null;
}

export function createEmptyPendingWatchlistInteraction(): PendingWatchlistInteraction {
  return {
    quickAddIndex: null,
    focusQuickAddIndex: null,
  };
}

function parseQuickAddIndex(raw: string | null): number | null {
  if (typeof raw !== 'string' || !QUICK_ADD_INDEX_RE.test(raw)) {
    return null;
  }
  const index = Number(raw);
  if (
    !Number.isSafeInteger(index) ||
    index < 0 ||
    index >= MAX_QUICK_ADD_CARDS
  ) {
    return null;
  }
  return index;
}

/**
 * Resolves the zero-based quick-add card index from an event target (or its
 * enclosing `[data-watchlist-quick-add-index]` button). Returns `null` for
 * navigation links (`/inspect`, `/smartphones`) and non-control regions so
 * standard link clicks never interfere with facade hydration.
 */
export function detectWatchlistQuickAddIndex(
  target: EventTarget | null
): number | null {
  if (!target || typeof target !== 'object') return null;
  const el = target as Element;

  try {
    if (typeof el.getAttribute === 'function') {
      const direct = parseQuickAddIndex(
        el.getAttribute('data-watchlist-quick-add-index')
      );
      if (direct !== null) return direct;
    }

    if (typeof el.closest === 'function') {
      const matched = el.closest('[data-watchlist-quick-add-index]');
      if (matched && typeof matched.getAttribute === 'function') {
        return parseQuickAddIndex(
          matched.getAttribute('data-watchlist-quick-add-index')
        );
      }
    }
  } catch {
    return null;
  }

  return null;
}

/**
 * Subscribes to `window`'s `beforeprint` event while the SSR facade is still
 * active so printing retries mounting the full workspace if needed.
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
 * Subscribes to cross-tab `storage` events for the watchlist key while the SSR
 * facade is still active so newly saved items trigger workspace hydration.
 */
export function observeWatchlistStorageMount(onMount: () => void): () => void {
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
        window.removeEventListener('storage', handleStorage);
      } catch {
        // Ignore cleanup errors in non-standard environments.
      }
    }
  };

  const handleStorage = (event: Event) => {
    if (settled) return;
    let key: string | null | undefined;
    try {
      key = (event as StorageEvent).key;
    } catch {
      key = null;
    }
    if (key !== null && key !== undefined && key !== WATCHLIST_STORAGE_KEY) {
      return;
    }
    settled = true;
    detach();
    onMount();
  };

  try {
    window.addEventListener('storage', handleStorage);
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

export interface WatchlistFacadeObserverOptions {
  readonly pending: PendingWatchlistInteraction;
  readonly onPreload: () => void;
  readonly onMount: () => void;
  readonly onPointerDownChange?: (active: boolean) => void;
}

/**
 * Attaches delegated DOM listeners to the SSR facade container until the lazy
 * `WatchlistWorkspace` commits. Tracks active pointer presses on quick-add
 * buttons so hydration swaps never drop a tap between `pointerdown` and
 * `click`, and captures early quick-add clicks or focus for seamless replay.
 */
export function observeWatchlistFacadeInteraction(
  container: HTMLElement | null,
  {
    pending,
    onPreload,
    onMount,
    onPointerDownChange,
  }: WatchlistFacadeObserverOptions
): () => void {
  if (!container || typeof container.addEventListener !== 'function') {
    return () => {};
  }

  let pointerDownActive = false;
  let pointerUpClearTimer: ReturnType<typeof setTimeout> | null = null;

  const cancelPointerUpClearTimer = () => {
    if (pointerUpClearTimer !== null) {
      clearTimeout(pointerUpClearTimer);
      pointerUpClearTimer = null;
    }
  };

  const setPointerDown = (active: boolean) => {
    if (pointerDownActive === active) return;
    pointerDownActive = active;
    onPointerDownChange?.(active);
  };

  const handlePointerUp = () => {
    if (!pointerDownActive) return;
    cancelPointerUpClearTimer();
    pointerUpClearTimer = setTimeout(() => {
      pointerUpClearTimer = null;
      setPointerDown(false);
    }, 0);
  };

  const handlePointerCancel = () => {
    cancelPointerUpClearTimer();
    setPointerDown(false);
  };

  const handlePointerDown = (event: Event) => {
    if (detectWatchlistQuickAddIndex(event.target) === null) return;
    cancelPointerUpClearTimer();
    setPointerDown(true);
    onPreload();
  };

  const handleFocusIn = (event: Event) => {
    const idx = detectWatchlistQuickAddIndex(event.target);
    if (idx === null) return;
    pending.focusQuickAddIndex = idx;
    if (pointerDownActive) {
      onPreload();
      return;
    }
    onMount();
  };

  const handleFocusOut = (event: Event) => {
    const related = (event as FocusEvent).relatedTarget as Node | null;
    if (!related) return;
    try {
      const outsideContainer =
        typeof container.contains === 'function' &&
        !container.contains(related);
      if (outsideContainer || detectWatchlistQuickAddIndex(related) === null) {
        pending.focusQuickAddIndex = null;
      }
    } catch {
      pending.focusQuickAddIndex = null;
    }
  };

  const handleKeyDown = (event: Event) => {
    const idx = detectWatchlistQuickAddIndex(event.target);
    if (idx === null) return;
    pending.focusQuickAddIndex = idx;
    onMount();
  };

  const handleClick = (event: Event) => {
    const idx = detectWatchlistQuickAddIndex(event.target);
    if (idx === null) {
      cancelPointerUpClearTimer();
      setPointerDown(false);
      return;
    }
    pending.quickAddIndex = idx;
    pending.focusQuickAddIndex = idx;
    cancelPointerUpClearTimer();
    setPointerDown(false);
    onMount();
  };

  const containerListeners: ReadonlyArray<readonly [string, EventListener]> = [
    ['pointerdown', handlePointerDown],
    ['focusin', handleFocusIn],
    ['focusout', handleFocusOut],
    ['keydown', handleKeyDown],
    ['click', handleClick],
  ];

  const attachedContainer: Array<readonly [string, EventListener]> = [];
  for (const [type, handler] of containerListeners) {
    try {
      container.addEventListener(type, handler);
      attachedContainer.push([type, handler]);
    } catch {
      // Ignore attachment errors in non-standard environments.
    }
  }

  const windowListeners: ReadonlyArray<readonly [string, EventListener]> = [
    ['pointerup', handlePointerUp],
    ['pointercancel', handlePointerCancel],
  ];
  const attachedWindow: Array<readonly [string, EventListener]> = [];
  if (
    typeof window !== 'undefined' &&
    typeof window.addEventListener === 'function'
  ) {
    for (const [type, handler] of windowListeners) {
      try {
        window.addEventListener(type, handler);
        attachedWindow.push([type, handler]);
      } catch {
        // Ignore window attachment errors in non-standard environments.
      }
    }
  }

  let cleaned = false;
  return () => {
    if (cleaned) return;
    cleaned = true;
    cancelPointerUpClearTimer();
    setPointerDown(false);
    if (typeof container.removeEventListener === 'function') {
      for (const [type, handler] of attachedContainer) {
        try {
          container.removeEventListener(type, handler);
        } catch {
          // Ignore cleanup errors in non-standard environments.
        }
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
  };
}

function queryQuickAddButton(
  container: HTMLElement,
  index: number
): HTMLButtonElement | null {
  if (
    !Number.isSafeInteger(index) ||
    index < 0 ||
    index >= MAX_QUICK_ADD_CARDS ||
    typeof container.querySelectorAll !== 'function'
  ) {
    return null;
  }
  try {
    const ratingsBlocks = container.querySelectorAll(
      '[data-testid="watchlist-quick-card-ratings"]'
    );
    const block = ratingsBlocks[index];
    const sibling = block?.nextElementSibling as HTMLElement | null | undefined;
    if (
      sibling &&
      typeof sibling.tagName === 'string' &&
      sibling.tagName.toUpperCase() === 'BUTTON' &&
      typeof sibling.getAttribute === 'function' &&
      sibling.getAttribute('data-slot') === 'button'
    ) {
      return sibling as HTMLButtonElement;
    }
  } catch {
    return null;
  }
  return null;
}

/**
 * Replays any facade quick-add click or restores lost focus onto the newly
 * committed interactive `WatchlistWorkspace` DOM.
 */
export function replayPendingWatchlistInteraction(
  container: HTMLElement | null,
  pending: PendingWatchlistInteraction
): void {
  const snapshot: PendingWatchlistInteraction = { ...pending };
  pending.quickAddIndex = null;
  pending.focusQuickAddIndex = null;

  if (!container || container.isConnected === false) {
    return;
  }

  if (snapshot.quickAddIndex !== null) {
    const btn = queryQuickAddButton(container, snapshot.quickAddIndex);
    if (btn && typeof btn.click === 'function') {
      try {
        btn.click();
      } catch {
        // Ignore synthetic click failures in non-standard DOM stubs.
      }
    }
    return;
  }

  if (snapshot.focusQuickAddIndex !== null && typeof document !== 'undefined') {
    const active = document.activeElement;
    const focusLost =
      !active ||
      active === document.body ||
      active === document.documentElement ||
      (active as Node).isConnected === false;
    if (focusLost) {
      const targetBtn = queryQuickAddButton(
        container,
        snapshot.focusQuickAddIndex
      );
      if (targetBtn && typeof targetBtn.focus === 'function') {
        try {
          targetBtn.focus();
        } catch {
          // Ignore focus errors in non-standard DOM stubs.
        }
      }
    }
  }
}

function WatchlistMountCommitEffect({
  containerRef,
  pendingRef,
  onBeforeReplay,
  onCommitted,
}: {
  readonly containerRef: React.RefObject<HTMLDivElement | null>;
  readonly pendingRef: React.RefObject<PendingWatchlistInteraction>;
  readonly onBeforeReplay: () => void;
  readonly onCommitted: () => void;
}) {
  useEffect(() => {
    // Detach facade listeners BEFORE replaying synthetic click/focus events
    // so they never echo back into the facade observer.
    onBeforeReplay();
    replayPendingWatchlistInteraction(containerRef.current, pendingRef.current);
    onCommitted();
  }, [containerRef, pendingRef, onBeforeReplay, onCommitted]);

  return null;
}

export type LazyWatchlistWorkspaceProps = ComponentProps<
  typeof WatchlistWorkspace
> & {
  readonly children?: ReactNode;
};

/**
 * Client-side `React.lazy` loader for `WatchlistWorkspace` on `/watchlist`
 * (DOS/Rate#3993).
 *
 * The server renders an exact SSR-parity empty-state facade as `children`
 * (header banner, `/inspect` & `/smartphones` CTAs with unified 8px button
 * radius, 3-card KPI strip, onboarding card with up to 3 quick-add product
 * suggestions showing 5-star Buyer before Expert ratings, and combo optimizer
 * placeholder) so `/watchlist` drops `WatchlistWorkspace` and `rate-domain-core`
 * from its synchronous initial JS bundle while preserving CLS 0.000 and ISR
 * (`revalidate = 300`). On client mount, hydrates via `useEffect` +
 * `startTransition` so saved watchlist items from localStorage load promptly
 * with zero jank.
 */
export function LazyWatchlistWorkspace({
  children,
  ...workspaceProps
}: LazyWatchlistWorkspaceProps) {
  const [shouldMount, setShouldMount] = useState(false);
  const [hasCommitted, setHasCommitted] = useState(false);
  const containerRef = useRef<HTMLDivElement | null>(null);
  const isMountedRef = useRef(true);
  const pointerDownActiveRef = useRef(false);
  const deferredMountRef = useRef(false);
  const facadeCleanupRef = useRef<(() => void) | null>(null);
  const pendingRef = useRef<PendingWatchlistInteraction>(
    createEmptyPendingWatchlistInteraction()
  );

  const detachFacadeObserver = useCallback(() => {
    const stop = facadeCleanupRef.current;
    facadeCleanupRef.current = null;
    stop?.();
  }, []);

  useEffect(() => {
    isMountedRef.current = true;
    return () => {
      isMountedRef.current = false;
      detachFacadeObserver();
    };
  }, [detachFacadeObserver]);

  const handleCommitted = useCallback(() => {
    setHasCommitted(true);
  }, []);

  const commitMount = useCallback(() => {
    if (!isMountedRef.current) return;
    if (pointerDownActiveRef.current) {
      deferredMountRef.current = true;
      return;
    }
    deferredMountRef.current = false;
    startTransition(() => {
      setShouldMount(true);
    });
  }, []);

  // Preload the split chunk first so the SSR facade stays mounted and
  // interactive while downloading, then swap inside startTransition once ready
  // (and never mid-tap between pointerdown and click).
  const requestMount = useCallback(() => {
    void loadWatchlistWorkspace()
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

  // Hydrate promptly on mount via startTransition so saved localStorage
  // watchlist items, URL query params (?add, ?items, ?unsubscribe), and live
  // price checks appear with zero jank while keeping initial route JS lean.
  useEffect(() => {
    if (shouldMount) return;
    requestMount();
  }, [shouldMount, requestMount]);

  useEffect(() => {
    if (hasCommitted) return;
    const stop = observeWatchlistFacadeInteraction(containerRef.current, {
      pending: pendingRef.current,
      onPreload: preloadWatchlistWorkspace,
      onMount: requestMount,
      onPointerDownChange: handlePointerDownChange,
    });
    facadeCleanupRef.current = stop;
    return () => {
      if (facadeCleanupRef.current === stop) {
        facadeCleanupRef.current = null;
      }
      stop();
    };
  }, [hasCommitted, requestMount, handlePointerDownChange]);

  useEffect(() => {
    if (shouldMount) return;
    const stopPrint = observeBeforePrintMount(requestMount);
    const stopStorage = observeWatchlistStorageMount(requestMount);
    return () => {
      stopPrint();
      stopStorage();
    };
  }, [shouldMount, requestMount]);

  const resolvedFallback = children ?? DEFAULT_WATCHLIST_FALLBACK;

  return (
    <div ref={containerRef} data-lazy-section="watchlist-workspace">
      {shouldMount ? (
        <WatchlistErrorBoundary fallback={resolvedFallback}>
          <Suspense fallback={resolvedFallback}>
            <InnerWatchlistWorkspace {...workspaceProps} />
            <WatchlistMountCommitEffect
              containerRef={containerRef}
              pendingRef={pendingRef}
              onBeforeReplay={detachFacadeObserver}
              onCommitted={handleCommitted}
            />
          </Suspense>
        </WatchlistErrorBoundary>
      ) : (
        resolvedFallback
      )}
    </div>
  );
}

export default LazyWatchlistWorkspace;
