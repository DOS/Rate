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
import type CategoryCatalogToolbar from '@/components/leaderboard/CategoryCatalogToolbar';

type CategoryCatalogToolbarModule =
  typeof import('@/components/leaderboard/CategoryCatalogToolbar');

let toolbarModulePromise: Promise<CategoryCatalogToolbarModule> | null = null;

/**
 * Loads the deferred `CategoryCatalogToolbar` client chunk on demand while
 * allowing retry if a speculative preload fails due to a transient network error.
 */
function loadCategoryCatalogToolbar(): Promise<CategoryCatalogToolbarModule> {
  if (!toolbarModulePromise) {
    toolbarModulePromise =
      import('@/components/leaderboard/CategoryCatalogToolbar').catch((err) => {
        toolbarModulePromise = null;
        throw err;
      });
  }
  return toolbarModulePromise;
}

/**
 * Starts downloading the `CategoryCatalogToolbar` chunk without unmounting
 * the SSR facade mid-tap on touch devices.
 */
export function preloadCategoryCatalogToolbar(): void {
  void loadCategoryCatalogToolbar().catch(() => {
    // Ignore speculative preload errors; mount path keeps SSR facade on failure.
  });
}

const InnerCategoryCatalogToolbar = React.lazy(loadCategoryCatalogToolbar);

const DEFAULT_TOOLBAR_FALLBACK = (
  <div
    className="rate-catalog-toolbar mb-[16px] min-h-[66px]"
    aria-busy="true"
  />
);

interface ToolbarErrorBoundaryProps {
  readonly fallback: ReactNode;
  readonly children: ReactNode;
}

interface ToolbarErrorBoundaryState {
  readonly hasError: boolean;
}

/**
 * Keeps the functional SSR facade visible if loading or rendering the deferred
 * `CategoryCatalogToolbar` chunk fails (e.g. offline or stale chunk 404).
 */
class ToolbarErrorBoundary extends Component<
  ToolbarErrorBoundaryProps,
  ToolbarErrorBoundaryState
> {
  state: ToolbarErrorBoundaryState = { hasError: false };

  static getDerivedStateFromError(): ToolbarErrorBoundaryState {
    return { hasError: true };
  }

  override render() {
    if (this.state.hasError) {
      return this.props.fallback;
    }
    return this.props.children;
  }
}

export type PendingToolbarFocusTarget =
  'select-a' | 'select-b' | 'export-summary' | 'go-btn' | null;

export interface PendingToolbarInteraction {
  exportMenuOpen: boolean;
  selectA: string | null;
  selectB: string | null;
  focusTarget: PendingToolbarFocusTarget;
}

export function createEmptyPendingToolbarInteraction(): PendingToolbarInteraction {
  return {
    exportMenuOpen: false,
    selectA: null,
    selectB: null,
    focusTarget: null,
  };
}

/**
 * Subscribes to `window`'s `beforeprint` event so printing begins mounting the
 * full toolbar cleanly. Returns an idempotent cleanup function.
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

export function detectToolbarFocusTarget(
  target: EventTarget | null
): PendingToolbarFocusTarget {
  if (!target || typeof target !== 'object') return null;
  const el = target as Element;
  if (typeof el.getAttribute === 'function') {
    const selectRole = el.getAttribute('data-catalog-select');
    if (selectRole === 'a') return 'select-a';
    if (selectRole === 'b') return 'select-b';
    if (el.getAttribute('data-testid') === 'catalog-1v1-go-btn') {
      return 'go-btn';
    }
  }
  if (typeof el.closest === 'function') {
    if (el.closest('details.rate-export-menu summary')) {
      return 'export-summary';
    }
    if (el.closest('[data-testid="catalog-1v1-go-btn"]')) {
      return 'go-btn';
    }
  }
  return null;
}

export interface FacadeInteractionObserverOptions {
  readonly pending: PendingToolbarInteraction;
  readonly onPreload: () => void;
  readonly onMount: () => void;
}

/**
 * Attaches delegated DOM listeners to the SSR facade container until the lazy
 * `CategoryCatalogToolbar` commits. Tracks active pointer presses so `focusin`
 * never unmounts a pressed control between `pointerdown` and `click`, and
 * captures in-flight clicks/selects/focus for seamless replay upon commit.
 */
export function observeFacadeInteraction(
  container: HTMLElement | null,
  { pending, onPreload, onMount }: FacadeInteractionObserverOptions
): () => void {
  if (!container || typeof container.addEventListener !== 'function') {
    return () => {};
  }

  let pointerDownActive = false;

  const clearPointerDown = () => {
    pointerDownActive = false;
  };

  const handlePointerEnter = (event: Event) => {
    const pointerType = (event as PointerEvent).pointerType;
    if (pointerType === 'touch') {
      onPreload();
      return;
    }
    onMount();
  };

  const handlePointerDown = () => {
    pointerDownActive = true;
    onPreload();
  };

  const handleFocusIn = (event: Event) => {
    const focusTarget = detectToolbarFocusTarget(event.target);
    if (focusTarget) {
      pending.focusTarget = focusTarget;
    }
    if (pointerDownActive) {
      onPreload();
      return;
    }
    onMount();
  };

  const handleFocusOut = (event: Event) => {
    const related = (event as FocusEvent).relatedTarget as Node | null;
    if (
      related &&
      typeof container.contains === 'function' &&
      !container.contains(related)
    ) {
      pending.focusTarget = null;
    }
  };

  const handleKeyDown = (event: Event) => {
    if ((event as KeyboardEvent).key === 'Escape') {
      pending.exportMenuOpen = false;
    }
    onMount();
  };

  const handleClick = (event: Event) => {
    pointerDownActive = false;
    const target = event.target as Element | null;
    const summary =
      target && typeof target.closest === 'function'
        ? target.closest('details.rate-export-menu summary')
        : null;
    if (summary) {
      const details = summary.closest(
        'details.rate-export-menu'
      ) as HTMLDetailsElement | null;
      // Native click toggles details.open after this click handler completes.
      pending.exportMenuOpen = !(details?.open ?? false);
    } else if (
      !target ||
      typeof target.closest !== 'function' ||
      !target.closest('details.rate-export-menu')
    ) {
      pending.exportMenuOpen = false;
    }
    onMount();
  };

  const handleChange = (event: Event) => {
    pointerDownActive = false;
    const target = event.target as HTMLSelectElement | null;
    if (target && typeof target.getAttribute === 'function') {
      const role = target.getAttribute('data-catalog-select');
      if (role === 'a') {
        pending.selectA = target.value;
      } else if (role === 'b') {
        pending.selectB = target.value;
      }
    }
    onMount();
  };

  const listeners: ReadonlyArray<readonly [string, EventListener]> = [
    ['pointerenter', handlePointerEnter],
    ['pointerdown', handlePointerDown],
    ['focusin', handleFocusIn],
    ['focusout', handleFocusOut],
    ['keydown', handleKeyDown],
    ['click', handleClick],
    ['change', handleChange],
  ];

  const attached: Array<readonly [string, EventListener]> = [];
  for (const [type, handler] of listeners) {
    try {
      container.addEventListener(type, handler);
      attached.push([type, handler]);
    } catch {
      // Ignore attachment errors in non-standard environments.
    }
  }

  const windowListeners: ReadonlyArray<readonly [string, EventListener]> = [
    ['pointerup', clearPointerDown],
    ['pointercancel', clearPointerDown],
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
    pointerDownActive = false;
    if (typeof container.removeEventListener === 'function') {
      for (const [type, handler] of attached) {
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

function applyNativeSelectValue(
  select: HTMLSelectElement | undefined,
  nextValue: string
): boolean {
  if (!select) return false;
  const options = select.options ? Array.from(select.options) : [];
  if (options.length > 0 && !options.some((opt) => opt.value === nextValue)) {
    return false;
  }
  if (select.value === nextValue) return false;

  try {
    const proto =
      typeof HTMLSelectElement !== 'undefined'
        ? HTMLSelectElement.prototype
        : Object.getPrototypeOf(select);
    const setter = proto
      ? Object.getOwnPropertyDescriptor(proto, 'value')?.set
      : undefined;
    if (typeof setter === 'function') {
      setter.call(select, nextValue);
    } else {
      select.value = nextValue;
    }
    if (
      typeof Event === 'function' &&
      typeof select.dispatchEvent === 'function'
    ) {
      select.dispatchEvent(new Event('change', { bubbles: true }));
    }
    return true;
  } catch {
    return false;
  }
}

function resolveFocusElement(
  container: HTMLElement,
  focusTarget: PendingToolbarFocusTarget
): HTMLElement | null {
  if (!focusTarget) return null;
  const selects = container.querySelectorAll<HTMLSelectElement>('select');
  switch (focusTarget) {
    case 'select-a':
      return selects[0] ?? null;
    case 'select-b':
      return selects[1] ?? null;
    case 'export-summary':
      return container.querySelector<HTMLElement>(
        'details.rate-export-menu summary'
      );
    case 'go-btn':
      return container.querySelector<HTMLElement>(
        '[data-testid="catalog-1v1-go-btn"]'
      );
    default:
      return null;
  }
}

/**
 * Replays any facade interactions captured while `CategoryCatalogToolbar` was
 * still loading (selected A/B option, opened export menu, or lost focus) onto
 * the newly committed interactive DOM. Returns a cleanup function that cancels
 * any scheduled deferred `selectB` replay if the container unmounts early.
 */
export function replayPendingToolbarInteraction(
  container: HTMLElement | null,
  pending: PendingToolbarInteraction
): () => void {
  const snapshot: PendingToolbarInteraction = { ...pending };
  pending.exportMenuOpen = false;
  pending.selectA = null;
  pending.selectB = null;
  pending.focusTarget = null;

  if (!container || container.isConnected === false) {
    return () => {};
  }

  let selectBTimer: ReturnType<typeof setTimeout> | null = null;
  const selects = container.querySelectorAll<HTMLSelectElement>('select');
  const appliedA =
    snapshot.selectA !== null
      ? applyNativeSelectValue(selects[0], snapshot.selectA)
      : false;

  if (snapshot.selectB !== null) {
    const nextB = snapshot.selectB;
    if (appliedA) {
      // Wait for React to commit the updated selectableProductsB list after selectA changed.
      selectBTimer = setTimeout(() => {
        selectBTimer = null;
        if (container.isConnected === false) return;
        const refreshedSelects =
          container.querySelectorAll<HTMLSelectElement>('select');
        applyNativeSelectValue(refreshedSelects[1], nextB);
      }, 0);
    } else {
      applyNativeSelectValue(selects[1], nextB);
    }
  }

  if (snapshot.exportMenuOpen) {
    const details = container.querySelector<HTMLDetailsElement>(
      'details.rate-export-menu'
    );
    if (details && !details.open) {
      details.open = true;
    }
  }

  if (snapshot.focusTarget && typeof document !== 'undefined') {
    const active = document.activeElement;
    // Restore focus only when the swap dropped it to the document root; never
    // steal focus from another interactive control the visitor moved to.
    const focusLost =
      !active ||
      active === document.body ||
      active === document.documentElement;
    if (focusLost) {
      const targetEl = resolveFocusElement(container, snapshot.focusTarget);
      if (targetEl && typeof targetEl.focus === 'function') {
        targetEl.focus();
      }
    }
  }

  return () => {
    if (selectBTimer !== null) {
      clearTimeout(selectBTimer);
      selectBTimer = null;
    }
  };
}

function ToolbarMountCommitEffect({
  containerRef,
  pendingRef,
  onCommitted,
}: {
  readonly containerRef: React.RefObject<HTMLDivElement | null>;
  readonly pendingRef: React.RefObject<PendingToolbarInteraction>;
  readonly onCommitted: () => void;
}) {
  useEffect(() => {
    const cancelDeferred = replayPendingToolbarInteraction(
      containerRef.current,
      pendingRef.current
    );
    onCommitted();
    return cancelDeferred;
  }, [containerRef, pendingRef, onCommitted]);

  return null;
}

export type LazyCategoryCatalogToolbarProps = ComponentProps<
  typeof CategoryCatalogToolbar
> & {
  readonly children?: ReactNode;
};

/**
 * Interaction-gated client `React.lazy` loader for `CategoryCatalogToolbar`
 * (DOS/Rate#3947).
 *
 * `CategoryCatalogToolbar` sits above the fold on category pages, so a
 * viewport `IntersectionObserver` would fire immediately at `y=0`. Instead,
 * the server renders an exact SSR-parity visual facade as `children` while
 * this lightweight wrapper keeps the ~105 KB raw toolbar graph (`item-directory`,
 * `item-compare`, `deal-radar`, `csv-safe`, `use-deal-radar`, `ExportMenu`,
 * `CategoryCatalogToolbar`) at 0 B initial JS transfer until the visitor
 * hovers, focuses, clicks, changes a selector, or prints.
 */
export default function LazyCategoryCatalogToolbar({
  children,
  ...toolbarProps
}: LazyCategoryCatalogToolbarProps) {
  const hasProducts =
    Array.isArray(toolbarProps.products) && toolbarProps.products.length > 0;
  const [shouldMount, setShouldMount] = useState(false);
  const [hasCommitted, setHasCommitted] = useState(false);
  const containerRef = useRef<HTMLDivElement | null>(null);
  const isMountedRef = useRef(true);
  const pendingRef = useRef<PendingToolbarInteraction>(
    createEmptyPendingToolbarInteraction()
  );

  useEffect(() => {
    isMountedRef.current = true;
    return () => {
      isMountedRef.current = false;
    };
  }, []);

  const handleCommitted = useCallback(() => {
    setHasCommitted(true);
  }, []);

  // Preload the chunk first so the SSR facade DOM stays mounted and interactive
  // while downloading, then swap atomically once the module is ready.
  const requestMount = useCallback(() => {
    void loadCategoryCatalogToolbar()
      .then(() => {
        if (!isMountedRef.current) return;
        startTransition(() => {
          setShouldMount(true);
        });
      })
      .catch(() => {
        // Keep the functional SSR facade visible if chunk loading fails.
      });
  }, []);

  useEffect(() => {
    if (!hasProducts || hasCommitted) return;
    return observeFacadeInteraction(containerRef.current, {
      pending: pendingRef.current,
      onPreload: preloadCategoryCatalogToolbar,
      onMount: requestMount,
    });
  }, [hasProducts, hasCommitted, requestMount]);

  useEffect(() => {
    if (!hasProducts || shouldMount) return;
    return observeBeforePrintMount(requestMount);
  }, [hasProducts, shouldMount, requestMount]);

  if (!hasProducts) {
    return null;
  }

  const resolvedFallback = children ?? DEFAULT_TOOLBAR_FALLBACK;

  return (
    <div ref={containerRef} data-lazy-section="category-catalog-toolbar">
      {shouldMount ? (
        <ToolbarErrorBoundary fallback={resolvedFallback}>
          <Suspense fallback={resolvedFallback}>
            <InnerCategoryCatalogToolbar {...toolbarProps} />
            <ToolbarMountCommitEffect
              containerRef={containerRef}
              pendingRef={pendingRef}
              onCommitted={handleCommitted}
            />
          </Suspense>
        </ToolbarErrorBoundary>
      ) : (
        resolvedFallback
      )}
    </div>
  );
}
