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
import type LiveCouponsSection from './LiveCouponsSection';

type LiveCouponsSectionModule = typeof import('./LiveCouponsSection');

let liveCouponsModulePromise: Promise<LiveCouponsSectionModule> | null = null;

/**
 * Loads the deferred `LiveCouponsSection` client chunk on demand while
 * allowing retry if a speculative preload fails due to a transient network
 * error.
 */
function loadLiveCouponsSection(): Promise<LiveCouponsSectionModule> {
  if (!liveCouponsModulePromise) {
    liveCouponsModulePromise = import('./LiveCouponsSection').catch((err) => {
      liveCouponsModulePromise = null;
      throw err;
    });
  }
  return liveCouponsModulePromise;
}

/**
 * Starts downloading the `LiveCouponsSection` chunk without unmounting the
 * SSR facade mid-tap or mid-focus.
 */
export function preloadLiveCouponsSection(): void {
  void loadLiveCouponsSection().catch(() => {
    // Ignore speculative preload errors; mount path keeps SSR facade on failure.
  });
}

const InnerLiveCouponsSection = React.lazy(loadLiveCouponsSection);

const MAX_ATTR_VALUE_LENGTH = 256;

const DEFAULT_COUPONS_FALLBACK = (
  <div
    id="live-coupons"
    className="mt-[24px] min-h-[360px] scroll-mt-[24px]"
    aria-busy="true"
  />
);

export interface LiveCouponsErrorBoundaryProps {
  readonly fallback: ReactNode;
  readonly children: ReactNode;
}

interface LiveCouponsErrorBoundaryState {
  readonly hasError: boolean;
}

/**
 * Keeps the server-rendered SSR facade visible if loading or rendering the
 * deferred `LiveCouponsSection` chunk fails (e.g. offline or stale chunk 404).
 */
export class LiveCouponsErrorBoundary extends Component<
  LiveCouponsErrorBoundaryProps,
  LiveCouponsErrorBoundaryState
> {
  state: LiveCouponsErrorBoundaryState = { hasError: false };

  static getDerivedStateFromError(): LiveCouponsErrorBoundaryState {
    return { hasError: true };
  }

  override render() {
    if (this.state.hasError) {
      return this.props.fallback;
    }
    return this.props.children;
  }
}

export interface PendingLiveCouponsInteraction {
  storeDomain: string | null;
  copyCouponId: string | null;
  copyHandledByFacade: boolean;
  showMore: boolean;
  focusKind: 'store' | 'copy' | 'show-more' | null;
  focusKey: string | null;
}

export function createEmptyPendingLiveCouponsInteraction(): PendingLiveCouponsInteraction {
  return {
    storeDomain: null,
    copyCouponId: null,
    copyHandledByFacade: false,
    showMore: false,
    focusKind: null,
    focusKey: null,
  };
}

function asElement(target: EventTarget | null): Element | null {
  if (!target || typeof target !== 'object') return null;
  const candidate = target as Element;
  if (typeof candidate.closest === 'function') {
    return candidate;
  }
  const parent = (target as { parentElement?: Element | null }).parentElement;
  return parent && typeof parent.closest === 'function' ? parent : null;
}

function readBoundedAttr(el: Element | null, name: string): string | null {
  if (!el || typeof el.getAttribute !== 'function') return null;
  const raw = el.getAttribute(name);
  if (
    typeof raw !== 'string' ||
    raw.length === 0 ||
    raw.length > MAX_ATTR_VALUE_LENGTH
  ) {
    return null;
  }
  return raw;
}

function isInsideLink(el: Element | null): boolean {
  if (!el || typeof el.closest !== 'function') return false;
  return el.closest('a[href]') !== null;
}

function isInsideInteractiveControl(el: Element | null): boolean {
  if (!el || typeof el.closest !== 'function') return false;
  if (isInsideLink(el)) return false;
  return el.closest('button, [role="button"]') !== null;
}

function startFacadeClipboardCopy(copyBtn: Element): Promise<boolean> | null {
  if (
    typeof navigator === 'undefined' ||
    typeof navigator.clipboard?.writeText !== 'function'
  ) {
    return null;
  }
  const card = copyBtn.closest('[data-coupon-card]');
  const codeText = card?.querySelector('code')?.textContent;
  if (typeof codeText !== 'string' || codeText.length === 0) return null;
  try {
    return Promise.resolve(navigator.clipboard.writeText(codeText)).then(
      () => true,
      () => false
    );
  } catch {
    return Promise.resolve(false);
  }
}

export interface ObserveLiveCouponsFacadeOptions {
  readonly pending: PendingLiveCouponsInteraction;
  readonly onPreload: () => void;
  readonly onMount: () => void;
  readonly onPointerDownChange?: (active: boolean) => void;
  readonly onFacadeCopyResult?: (
    copiedCouponId: string | null,
    copiedAnnouncement?: string | null
  ) => void;
}

/**
 * Listens for visitor interaction inside the `#live-coupons` SSR facade,
 * preloads on pointer/focus without unmounting mid-tap or mid-focus, skips
 * external Apply `<a href>` links, captures copy / store filter / show more
 * clicks, and triggers lazy hydration of `LiveCouponsSection`.
 */
export function observeLiveCouponsFacadeInteraction(
  container: HTMLElement | null,
  options: ObserveLiveCouponsFacadeOptions
): () => void {
  if (!container || typeof container.addEventListener !== 'function') {
    return () => {};
  }

  const {
    pending,
    onPreload,
    onMount,
    onPointerDownChange,
    onFacadeCopyResult,
  } = options;
  let pointerDownActive = false;
  let pointerUpClearTimer: ReturnType<typeof setTimeout> | null = null;
  let copySequence = 0;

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
    // Keep pointerDownActive true across the pointerup -> click microtask gap
    // so the facade never swaps out before the click event fires on it.
    pointerUpClearTimer = setTimeout(() => {
      pointerUpClearTimer = null;
      setPointerDown(false);
    }, 0);
  };

  const handlePointerCancel = () => {
    cancelPointerUpClearTimer();
    setPointerDown(false);
  };

  const isFacadeEvent = (el: Element | null): boolean => {
    if (!el) return false;
    if (typeof container.querySelector === 'function') {
      const facadeRoot = container.querySelector(
        '[data-coupons-facade="true"]'
      );
      if (!facadeRoot) {
        if (
          typeof container.getAttribute === 'function' &&
          container.getAttribute('data-coupons-facade') === 'true'
        ) {
          return true;
        }
        const hasLiveSection =
          container.querySelector('[data-testid="live-coupons-section"]') !==
          null;
        return !hasLiveSection;
      }
      if (typeof el.closest === 'function') {
        return el.closest('[data-coupons-facade="true"]') !== null;
      }
    }
    return true;
  };

  const captureFocusTarget = (el: Element | null) => {
    if (!el || isInsideLink(el)) return;

    const storeBtn = el.closest('button[data-coupon-store]');
    if (storeBtn) {
      const domain = readBoundedAttr(storeBtn, 'data-coupon-store');
      if (domain) {
        pending.focusKind = 'store';
        pending.focusKey = domain;
      }
      return;
    }

    const copyBtn = el.closest('button[data-coupon-copy-id]');
    if (copyBtn) {
      const couponId = readBoundedAttr(copyBtn, 'data-coupon-copy-id');
      if (couponId) {
        pending.focusKind = 'copy';
        pending.focusKey = couponId;
      }
      return;
    }

    if (el.closest('button[data-coupon-show-more="true"]')) {
      pending.focusKind = 'show-more';
      pending.focusKey = null;
    }
  };

  const handlePointerOver = (event: Event) => {
    const el = asElement(event.target);
    if (!isFacadeEvent(el) || !isInsideInteractiveControl(el)) return;
    onPreload();
  };

  const handlePointerDown = (event: Event) => {
    const el = asElement(event.target);
    if (!isFacadeEvent(el) || !isInsideInteractiveControl(el)) return;
    cancelPointerUpClearTimer();
    setPointerDown(true);
    onPreload();
  };

  const handleFocusIn = (event: Event) => {
    const el = asElement(event.target);
    if (!isFacadeEvent(el) || !isInsideInteractiveControl(el)) return;
    captureFocusTarget(el);
    onPreload();
  };

  const handleFocusOut = (event: Event) => {
    const related = (event as FocusEvent).relatedTarget as Node | null;
    if (
      related &&
      typeof container.contains === 'function' &&
      !container.contains(related)
    ) {
      pending.focusKind = null;
      pending.focusKey = null;
    }
  };

  const handleClick = (event: Event) => {
    const el = asElement(event.target);
    let shouldTriggerMount = false;

    try {
      if (!el || !isFacadeEvent(el) || isInsideLink(el)) return;

      // 1. Store filter button
      const storeBtn = el.closest('button[data-coupon-store]');
      if (storeBtn) {
        const domain = readBoundedAttr(storeBtn, 'data-coupon-store');
        if (domain) {
          pending.storeDomain = domain;
          pending.showMore = false;
          pending.focusKind = 'store';
          pending.focusKey = domain;
        }
        shouldTriggerMount = true;
        return;
      }

      // 2. Copy coupon code button
      const copyBtn = el.closest('button[data-coupon-copy-id]');
      if (copyBtn) {
        const couponId = readBoundedAttr(copyBtn, 'data-coupon-copy-id');
        const copiedAnnouncement = readBoundedAttr(
          copyBtn,
          'data-coupons-facade-copied-label'
        );
        if (couponId) {
          pending.copyCouponId = couponId;
          pending.focusKind = 'copy';
          pending.focusKey = couponId;
        }
        const copyAttempt = startFacadeClipboardCopy(copyBtn);
        if (copyAttempt) {
          pending.copyHandledByFacade = true;
          const attemptSeq = ++copySequence;
          void copyAttempt.then((succeeded) => {
            if (attemptSeq !== copySequence) return;
            onFacadeCopyResult?.(
              succeeded && couponId ? couponId : null,
              succeeded && couponId ? copiedAnnouncement : null
            );
          });
        } else {
          pending.copyHandledByFacade = false;
        }
        shouldTriggerMount = true;
        return;
      }

      // 3. Show more button
      const showMoreBtn = el.closest('button[data-coupon-show-more="true"]');
      if (showMoreBtn) {
        pending.showMore = true;
        pending.focusKind = 'show-more';
        pending.focusKey = null;
        shouldTriggerMount = true;
        return;
      }

      if (isInsideInteractiveControl(el)) {
        shouldTriggerMount = true;
      }
    } finally {
      // Clear pointerDownActive AFTER recording pending state so any deferred
      // commitMount() sees the complete pending interaction snapshot.
      cancelPointerUpClearTimer();
      setPointerDown(false);
      if (shouldTriggerMount) {
        onMount();
      }
    }
  };

  const containerListeners: ReadonlyArray<readonly [string, EventListener]> = [
    ['pointerover', handlePointerOver],
    ['pointerdown', handlePointerDown],
    ['focusin', handleFocusIn],
    ['focusout', handleFocusOut],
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
        // Ignore window attachment errors.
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
          // Ignore cleanup errors.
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
          // Ignore window cleanup errors.
        }
      }
    }
  };
}

function clickElement(el: Element | null | undefined): void {
  if (!el) return;
  const clickable = el as HTMLElement;
  if (typeof clickable.click === 'function') {
    clickable.click();
  }
}

function findButtonByAttr(
  container: HTMLElement,
  selector: string,
  attrName: string,
  expectedValue: string
): HTMLElement | null {
  if (typeof container.querySelectorAll !== 'function') return null;
  const buttons = container.querySelectorAll<HTMLElement>(selector);
  for (let i = 0; i < buttons.length; i += 1) {
    const btn = buttons[i];
    if (btn && btn.getAttribute(attrName) === expectedValue) {
      return btn;
    }
  }
  return null;
}

/**
 * Replays any facade interactions captured while `LiveCouponsSection` was
 * still downloading onto the newly committed interactive DOM. Returns a
 * cleanup function that cancels any deferred replay timers on unmount.
 */
export function replayPendingLiveCouponsInteraction(
  container: HTMLElement | null,
  pending: PendingLiveCouponsInteraction
): () => void {
  const snapshot: PendingLiveCouponsInteraction = { ...pending };
  Object.assign(pending, createEmptyPendingLiveCouponsInteraction());

  if (!container || container.isConnected === false) {
    return () => {};
  }

  const timers: ReturnType<typeof setTimeout>[] = [];
  const actions: Array<() => void> = [];

  if (snapshot.storeDomain) {
    const targetDomain = snapshot.storeDomain;
    actions.push(() => {
      clickElement(
        findButtonByAttr(
          container,
          'button[data-coupon-store]',
          'data-coupon-store',
          targetDomain
        )
      );
    });
  }

  if (snapshot.showMore) {
    actions.push(() => {
      if (typeof container.querySelector !== 'function') return;
      clickElement(
        container.querySelector('button[data-coupon-show-more="true"]')
      );
    });
  }

  if (snapshot.copyCouponId && !snapshot.copyHandledByFacade) {
    const targetCouponId = snapshot.copyCouponId;
    actions.push(() => {
      clickElement(
        findButtonByAttr(
          container,
          'button[data-coupon-copy-id]',
          'data-coupon-copy-id',
          targetCouponId
        )
      );
    });
  }

  if (actions.length > 0) {
    const scheduleNext = (nextIndex: number) => {
      if (nextIndex >= actions.length) return;
      const timer = setTimeout(() => {
        if (container.isConnected === false) return;
        actions[nextIndex]!();
        scheduleNext(nextIndex + 1);
      }, 0);
      timers.push(timer);
    };

    scheduleNext(0);
  }

  if (snapshot.focusKind && typeof document !== 'undefined') {
    const active = document.activeElement;
    const focusLost =
      !active ||
      active === document.body ||
      active === document.documentElement ||
      (active as Node).isConnected === false;

    if (focusLost) {
      let targetEl: HTMLElement | null = null;
      if (snapshot.focusKind === 'store' && snapshot.focusKey) {
        targetEl = findButtonByAttr(
          container,
          'button[data-coupon-store]',
          'data-coupon-store',
          snapshot.focusKey
        );
      } else if (snapshot.focusKind === 'copy' && snapshot.focusKey) {
        targetEl = findButtonByAttr(
          container,
          'button[data-coupon-copy-id]',
          'data-coupon-copy-id',
          snapshot.focusKey
        );
      } else if (
        snapshot.focusKind === 'show-more' &&
        typeof container.querySelector === 'function'
      ) {
        targetEl = container.querySelector<HTMLElement>(
          'button[data-coupon-show-more="true"]'
        );
      }

      if (targetEl && typeof targetEl.focus === 'function') {
        targetEl.focus();
      }
    }
  }

  return () => {
    for (const timer of timers) {
      clearTimeout(timer);
    }
    timers.length = 0;
  };
}

function CouponsMountCommitEffect({
  containerRef,
  pendingRef,
  replayCleanupRef,
  onBeforeReplay,
  onCommitted,
}: {
  readonly containerRef: React.RefObject<HTMLDivElement | null>;
  readonly pendingRef: React.RefObject<PendingLiveCouponsInteraction>;
  readonly replayCleanupRef: React.RefObject<(() => void) | null>;
  readonly onBeforeReplay: () => void;
  readonly onCommitted: () => void;
}) {
  // Detach facade listeners synchronously on commit via useLayoutEffect (this
  // component only renders after shouldMount=true on the client, never on SSR)
  // so no live click can be double-captured between commit and paint.
  useLayoutEffect(() => {
    onBeforeReplay();
    const cancelDeferred = replayPendingLiveCouponsInteraction(
      containerRef.current,
      pendingRef.current
    );
    const prevCleanup = replayCleanupRef.current;
    replayCleanupRef.current = cancelDeferred;
    if (prevCleanup && prevCleanup !== cancelDeferred) {
      replayCleanupRef.current = () => {
        prevCleanup();
        cancelDeferred();
      };
    }
    onCommitted();
  }, [containerRef, pendingRef, replayCleanupRef, onBeforeReplay, onCommitted]);

  return null;
}

export type LazyLiveCouponsSectionProps = Omit<
  ComponentProps<typeof LiveCouponsSection>,
  'initialCopiedId' | 'onStatusMessageChange'
> & {
  readonly ssrFallback?: ReactNode;
  readonly children?: ReactNode;
};

/**
 * Interaction-gated client `React.lazy` loader for `LiveCouponsSection`
 * (DOS/Rate#4097).
 *
 * The server renders a zero-JS-cost SSR facade (`LiveCouponsSsrFacade`) via
 * `ssrFallback` with identical initial DOM and 0.000 CLS, while this
 * React-only client wrapper defers `LiveCouponsSection`, `StoreBadge`, and
 * `store-brands` until a visitor interacts with a coupon control (copy, store
 * filter, or show more).
 *
 * A persistent `aria-live="polite"` status node stays mounted outside the
 * facade -> hydrated chunk swap so pre-hydration coupon copies announce
 * reliably without duplicate live regions after hydration (DOS/Rate#4776).
 */
export function LazyLiveCouponsSection({
  ssrFallback,
  children,
  ...couponsProps
}: LazyLiveCouponsSectionProps) {
  const [shouldMount, setShouldMount] = useState(false);
  const [hasCommitted, setHasCommitted] = useState(false);
  const [facadeCopiedId, setFacadeCopiedId] = useState<string | null>(null);
  const [statusMessage, setStatusMessage] = useState('');
  const containerRef = useRef<HTMLDivElement | null>(null);
  const isMountedRef = useRef(true);
  const hasCommittedRef = useRef(false);
  const pointerDownActiveRef = useRef(false);
  const deferredMountRef = useRef(false);
  const facadeCleanupRef = useRef<(() => void) | null>(null);
  const replayCleanupRef = useRef<(() => void) | null>(null);
  const facadeStatusTimerRef = useRef<ReturnType<typeof setTimeout> | null>(
    null
  );
  const pendingRef = useRef<PendingLiveCouponsInteraction>(
    createEmptyPendingLiveCouponsInteraction()
  );

  const hasCoupons = couponsProps.coupons.length > 0;

  const clearFacadeStatusTimer = useCallback(() => {
    if (facadeStatusTimerRef.current !== null) {
      clearTimeout(facadeStatusTimerRef.current);
      facadeStatusTimerRef.current = null;
    }
  }, []);

  const detachFacadeObserver = useCallback(() => {
    const stop = facadeCleanupRef.current;
    facadeCleanupRef.current = null;
    stop?.();
  }, []);

  useEffect(() => {
    isMountedRef.current = true;
    return () => {
      isMountedRef.current = false;
      clearFacadeStatusTimer();
      detachFacadeObserver();
      replayCleanupRef.current?.();
      replayCleanupRef.current = null;
    };
  }, [clearFacadeStatusTimer, detachFacadeObserver]);

  const handleCommitted = useCallback(() => {
    hasCommittedRef.current = true;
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

  const requestMount = useCallback(() => {
    void loadLiveCouponsSection()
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

  const handleFacadeCopyResult = useCallback(
    (copiedId: string | null, copiedAnnouncement?: string | null) => {
      if (!isMountedRef.current) return;
      clearFacadeStatusTimer();
      setFacadeCopiedId(copiedId);
      if (hasCommittedRef.current) {
        // InnerLiveCouponsSection is already mounted and drives statusMessage
        // via initialCopiedId -> onStatusMessageChange without duplication.
        return;
      }
      if (copiedId) {
        setStatusMessage(copiedAnnouncement ?? '');
        facadeStatusTimerRef.current = setTimeout(() => {
          facadeStatusTimerRef.current = null;
          if (!isMountedRef.current || hasCommittedRef.current) return;
          setStatusMessage('');
          setFacadeCopiedId((prev) => (prev === copiedId ? null : prev));
        }, 2_000);
      } else {
        setStatusMessage('');
      }
    },
    [clearFacadeStatusTimer]
  );

  const handleStatusMessageChange = useCallback(
    (nextMessage: string) => {
      if (!isMountedRef.current) return;
      clearFacadeStatusTimer();
      setStatusMessage(nextMessage);
    },
    [clearFacadeStatusTimer]
  );

  useEffect(() => {
    if (!hasCoupons || hasCommitted) return;
    const stop = observeLiveCouponsFacadeInteraction(containerRef.current, {
      pending: pendingRef.current,
      onPreload: preloadLiveCouponsSection,
      onMount: requestMount,
      onPointerDownChange: handlePointerDownChange,
      onFacadeCopyResult: handleFacadeCopyResult,
    });
    facadeCleanupRef.current = stop;
    return () => {
      if (facadeCleanupRef.current === stop) {
        facadeCleanupRef.current = null;
      }
      stop();
    };
  }, [
    hasCoupons,
    hasCommitted,
    requestMount,
    handlePointerDownChange,
    handleFacadeCopyResult,
  ]);

  if (!hasCoupons) return null;

  const resolvedFallback = ssrFallback ?? children ?? DEFAULT_COUPONS_FALLBACK;

  return (
    <div ref={containerRef} data-lazy-section="live-coupons">
      {shouldMount ? (
        <LiveCouponsErrorBoundary fallback={resolvedFallback}>
          <Suspense fallback={resolvedFallback}>
            <InnerLiveCouponsSection
              {...couponsProps}
              initialCopiedId={facadeCopiedId}
              onStatusMessageChange={handleStatusMessageChange}
            />
            <CouponsMountCommitEffect
              containerRef={containerRef}
              pendingRef={pendingRef}
              replayCleanupRef={replayCleanupRef}
              onBeforeReplay={detachFacadeObserver}
              onCommitted={handleCommitted}
            />
          </Suspense>
        </LiveCouponsErrorBoundary>
      ) : (
        resolvedFallback
      )}
      <div
        role="status"
        aria-live="polite"
        aria-atomic="true"
        className="sr-only"
        data-testid="live-coupons-status"
      >
        {statusMessage}
      </div>
    </div>
  );
}

export default LazyLiveCouponsSection;
