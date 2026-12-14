'use client';

import React, {
  Component,
  Suspense,
  useCallback,
  useEffect,
  useRef,
  useState,
  type ComponentProps,
  type KeyboardEvent,
  type MouseEvent,
  type ReactNode,
} from 'react';
import type ListSidebarOne from './list-sidebar-one';

type ListSidebarOneModule = typeof import('./list-sidebar-one');

let sidebarModulePromise: Promise<ListSidebarOneModule> | null = null;

/**
 * Loads the deferred `ListSidebarOne` client chunk on demand while allowing
 * retry if a speculative preload fails due to a transient network error.
 */
function loadListSidebarOne(): Promise<ListSidebarOneModule> {
  if (!sidebarModulePromise) {
    sidebarModulePromise = import('./list-sidebar-one').catch((err) => {
      sidebarModulePromise = null;
      throw err;
    });
  }
  return sidebarModulePromise;
}

/**
 * Starts downloading the `ListSidebarOne` chunk without unmounting the SSR
 * mobile trigger facade mid-tap on touch devices.
 */
export function preloadListSidebarOne(): void {
  void loadListSidebarOne().catch(() => {
    // Ignore speculative preload errors; mount path keeps SSR facade on failure.
  });
}

const InnerListSidebarOne = React.lazy(loadListSidebarOne);

export const SIDEBAR_DESKTOP_MEDIA_QUERY = '(min-width: 992px)';
export const DESKTOP_SIDEBAR_IDLE_TIMEOUT_MS = 250;

type IdleCallbackHandle = number;
type RequestIdleCallbackFn = (
  callback: () => void,
  options?: { timeout?: number }
) => IdleCallbackHandle;
type CancelIdleCallbackFn = (handle: IdleCallbackHandle) => void;

interface IdleSchedulerWindow {
  requestIdleCallback?: RequestIdleCallbackFn;
  cancelIdleCallback?: CancelIdleCallbackFn;
  setTimeout?: typeof setTimeout;
  clearTimeout?: typeof clearTimeout;
}

const FUNNEL_ICON_PATH =
  'M1.5 1.5A.5.5 0 0 1 2 1h12a.5.5 0 0 1 .5.5v2a.5.5 0 0 1-.128.334L10 8.692V13.5a.5.5 0 0 1-.342.474l-3 1A.5.5 0 0 1 6 14.5V8.692L1.628 3.834A.5.5 0 0 1 1.5 3.5zm1 .5v1.308l4.372 4.858A.5.5 0 0 1 7 8.5v5.306l2-.666V8.5a.5.5 0 0 1 .128-.334L13.5 3.308V2z';

interface SidebarErrorBoundaryProps {
  readonly fallback: ReactNode;
  readonly resetKey: number;
  readonly children: ReactNode;
}

interface SidebarErrorBoundaryState {
  readonly hasError: boolean;
  readonly errorResetKey: number;
}

/**
 * Keeps the SSR mobile trigger and desktop placeholder facade visible if
 * loading or rendering the deferred `ListSidebarOne` chunk fails, while
 * allowing subsequent trigger taps to reset and retry mounting.
 */
class SidebarErrorBoundary extends Component<
  SidebarErrorBoundaryProps,
  SidebarErrorBoundaryState
> {
  state: SidebarErrorBoundaryState = { hasError: false, errorResetKey: 0 };

  static getDerivedStateFromError(): Partial<SidebarErrorBoundaryState> {
    return { hasError: true };
  }

  static getDerivedStateFromProps(
    props: SidebarErrorBoundaryProps,
    state: SidebarErrorBoundaryState
  ): SidebarErrorBoundaryState | null {
    if (props.resetKey !== state.errorResetKey) {
      return { hasError: false, errorResetKey: props.resetKey };
    }
    return null;
  }

  override render() {
    if (this.state.hasError) {
      return this.props.fallback;
    }
    return this.props.children;
  }
}

export function sanitizeInitialActiveFilterCount(raw: unknown): number {
  if (typeof raw !== 'number' || !Number.isFinite(raw) || raw <= 0) {
    return 0;
  }
  return Math.min(99, Math.floor(raw));
}

function sanitizeFacadeLabel(raw: unknown, fallback: string): string {
  if (typeof raw !== 'string') return fallback;
  const trimmed = raw.trim();
  return trimmed.length > 0 ? trimmed.slice(0, 120) : fallback;
}

export function isDesktopSidebarViewport(): boolean {
  if (
    typeof window === 'undefined' ||
    typeof window.matchMedia !== 'function'
  ) {
    return false;
  }
  try {
    return Boolean(window.matchMedia(SIDEBAR_DESKTOP_MEDIA_QUERY)?.matches);
  } catch {
    return false;
  }
}

/**
 * Calls `onDesktop` immediately when the viewport already matches
 * `(min-width: 992px)`, or once if the viewport widens across that threshold.
 * Returns an idempotent cleanup function.
 */
export function observeDesktopSidebarMount(onDesktop: () => void): () => void {
  if (
    typeof window === 'undefined' ||
    typeof window.matchMedia !== 'function'
  ) {
    return () => {};
  }

  let mql: MediaQueryList | null = null;
  try {
    mql = window.matchMedia(SIDEBAR_DESKTOP_MEDIA_QUERY) ?? null;
  } catch {
    return () => {};
  }
  if (!mql) {
    return () => {};
  }

  let settled = false;

  const cleanup = () => {
    if (!mql) return;
    const active = mql;
    mql = null;
    try {
      if (typeof active.removeEventListener === 'function') {
        active.removeEventListener('change', handleChange);
      } else if (typeof active.removeListener === 'function') {
        active.removeListener(handleChange);
      }
    } catch {
      // Ignore listener cleanup errors in non-standard environments.
    }
  };

  const handleChange = () => {
    if (settled) return;
    try {
      if (mql?.matches) {
        settled = true;
        cleanup();
        onDesktop();
      }
    } catch {
      // Ignore matchMedia read errors.
    }
  };

  try {
    if (mql.matches) {
      settled = true;
      mql = null;
      onDesktop();
      return () => {};
    }
  } catch {
    return () => {};
  }

  try {
    if (typeof mql.addEventListener === 'function') {
      mql.addEventListener('change', handleChange);
    } else if (typeof mql.addListener === 'function') {
      mql.addListener(handleChange);
    }
  } catch {
    cleanup();
    return () => {};
  }

  return () => {
    if (settled) return;
    settled = true;
    cleanup();
  };
}

/**
 * Schedules a desktop sidebar auto-mount during browser idle time via
 * `requestIdleCallback` with a bounded fallback timeout (`<= 250ms`).
 * Returns an idempotent cancellation function so unmount or earlier
 * interactive mounts prevent redundant work.
 */
export function scheduleDesktopSidebarIdleMount(
  onIdle: () => void,
  timeoutMs = DESKTOP_SIDEBAR_IDLE_TIMEOUT_MS
): () => void {
  if (typeof window === 'undefined' || typeof onIdle !== 'function') {
    return () => {};
  }

  const safeTimeoutMs =
    typeof timeoutMs === 'number' && Number.isFinite(timeoutMs) && timeoutMs > 0
      ? Math.max(
          1,
          Math.min(DESKTOP_SIDEBAR_IDLE_TIMEOUT_MS, Math.floor(timeoutMs))
        )
      : DESKTOP_SIDEBAR_IDLE_TIMEOUT_MS;

  let settled = false;
  let idleHandle: IdleCallbackHandle | null = null;
  let timerHandle: ReturnType<typeof setTimeout> | null = null;

  const run = () => {
    if (settled) return;
    settled = true;
    idleHandle = null;
    timerHandle = null;
    onIdle();
  };

  const idleWindow = window as unknown as IdleSchedulerWindow;
  const ric =
    typeof idleWindow.requestIdleCallback === 'function'
      ? idleWindow.requestIdleCallback.bind(window)
      : null;
  const cic =
    typeof idleWindow.cancelIdleCallback === 'function'
      ? idleWindow.cancelIdleCallback.bind(window)
      : null;

  if (ric) {
    try {
      idleHandle = ric(run, { timeout: safeTimeoutMs });
      return () => {
        if (settled) return;
        settled = true;
        const handle = idleHandle;
        idleHandle = null;
        if (handle !== null && cic) {
          try {
            cic(handle);
          } catch {
            // Ignore cancelIdleCallback errors in non-standard environments.
          }
        }
      };
    } catch {
      idleHandle = null;
      // Fall through to bounded setTimeout fallback.
    }
  }

  const scheduleTimeout =
    typeof idleWindow.setTimeout === 'function'
      ? idleWindow.setTimeout.bind(window)
      : globalThis.setTimeout;
  const cancelTimeout =
    typeof idleWindow.clearTimeout === 'function'
      ? idleWindow.clearTimeout.bind(window)
      : globalThis.clearTimeout;

  try {
    timerHandle = scheduleTimeout(run, safeTimeoutMs);
  } catch {
    settled = true;
    return () => {};
  }

  return () => {
    if (settled) return;
    settled = true;
    const handle = timerHandle;
    timerHandle = null;
    if (handle !== null) {
      try {
        cancelTimeout(handle);
      } catch {
        // Ignore clearTimeout errors in non-standard environments.
      }
    }
  };
}

export type LazyListSidebarOneProps = Omit<
  ComponentProps<typeof ListSidebarOne>,
  'initialDrawerOpen'
> & {
  readonly initialActiveFilterCount?: number;
  readonly filterTitleLabel?: string;
  readonly loadingFiltersLabel?: string;
};

/**
 * Viewport- and interaction-gated client `React.lazy` facade for
 * `ListSidebarOne` (DOS/Rate#3974, DOS/Rate#4045).
 *
 * Keeps the heavy filter sidebar graph (`list-sidebar-one.tsx`, `RangeSlider`,
 * `category-filters`, `Sheet`, `@repo/shared-data/rules`) at 0 B initial JS
 * transfer on mobile (`< 992px`) until the visitor taps or activates the
 * fixed bottom filter trigger, while idle-deferring desktop auto-mount
 * (`>= 992px`, aligned with `_catalog.scss` and `list-sidebar-one.module.css`)
 * out of the LCP paint window (with immediate mount on desktop interaction)
 * and zero mobile or desktop CLS.
 */
export default function LazyListSidebarOne({
  initialActiveFilterCount = 0,
  filterTitleLabel = 'Filters',
  loadingFiltersLabel = 'Loading filters...',
  ...sidebarProps
}: LazyListSidebarOneProps) {
  const [shouldMount, setShouldMount] = useState(false);
  const [openDrawerOnMount, setOpenDrawerOnMount] = useState(false);
  const [isLoadingDrawer, setIsLoadingDrawer] = useState(false);
  const [mountAttempt, setMountAttempt] = useState(0);
  const isMountedRef = useRef(true);
  const openDrawerRequestedRef = useRef(false);
  const cancelIdleMountRef = useRef<(() => void) | null>(null);

  const cancelScheduledIdleMount = useCallback(() => {
    const cancel = cancelIdleMountRef.current;
    if (!cancel) return;
    cancelIdleMountRef.current = null;
    cancel();
  }, []);

  useEffect(() => {
    isMountedRef.current = true;
    return () => {
      isMountedRef.current = false;
      cancelScheduledIdleMount();
    };
  }, [cancelScheduledIdleMount]);

  const requestMount = useCallback(
    (openDrawer: boolean) => {
      cancelScheduledIdleMount();
      if (openDrawer) {
        openDrawerRequestedRef.current = true;
        setOpenDrawerOnMount(true);
        setIsLoadingDrawer(true);
      }
      void loadListSidebarOne()
        .then(() => {
          if (!isMountedRef.current) return;
          setIsLoadingDrawer(false);
          if (openDrawerRequestedRef.current) {
            setOpenDrawerOnMount(true);
          }
          React.startTransition(() => {
            setMountAttempt((attempt) => attempt + 1);
            setShouldMount(true);
          });
        })
        .catch(() => {
          if (!isMountedRef.current) return;
          openDrawerRequestedRef.current = false;
          setOpenDrawerOnMount(false);
          setIsLoadingDrawer(false);
        });
    },
    [cancelScheduledIdleMount]
  );

  useEffect(() => {
    if (shouldMount) return;
    const stopObserving = observeDesktopSidebarMount(() => {
      cancelScheduledIdleMount();
      cancelIdleMountRef.current = scheduleDesktopSidebarIdleMount(() => {
        cancelIdleMountRef.current = null;
        requestMount(false);
      });
    });
    return () => {
      stopObserving();
      cancelScheduledIdleMount();
    };
  }, [shouldMount, requestMount, cancelScheduledIdleMount]);

  const handleDesktopFacadeInteract = useCallback(() => {
    requestMount(false);
  }, [requestMount]);

  const handleTriggerPointerDown = useCallback(() => {
    preloadListSidebarOne();
  }, []);

  const handleTriggerClick = useCallback(
    (event: MouseEvent<HTMLAnchorElement>) => {
      event.preventDefault();
      requestMount(true);
    },
    [requestMount]
  );

  const handleTriggerKeyDown = useCallback(
    (event: KeyboardEvent<HTMLAnchorElement>) => {
      if (
        event.key === ' ' ||
        event.key === 'Spacebar' ||
        event.key === 'Enter'
      ) {
        event.preventDefault();
        if (event.repeat) return;
        requestMount(true);
      }
    },
    [requestMount]
  );

  const safeActiveFilterCount = sanitizeInitialActiveFilterCount(
    initialActiveFilterCount
  );
  const safeFilterTitleLabel = sanitizeFacadeLabel(filterTitleLabel, 'Filters');
  const safeLoadingFiltersLabel = sanitizeFacadeLabel(
    loadingFiltersLabel,
    'Loading filters...'
  );

  const ssrFacade = (
    <>
      {/* eslint-disable-next-line jsx-a11y/click-events-have-key-events, jsx-a11y/no-static-element-interactions -- Progressive wake-up on inert desktop loading placeholder before idle mount; real interactive controls mount inside #filterSlider. */}
      <div
        id="filterSlider"
        data-open="false"
        className="hidden rounded-[12px] bg-elevated p-[24px] text-[13px] text-fg-secondary min-[992px]:block lg:block"
        aria-busy="true"
        onPointerEnter={handleDesktopFacadeInteract}
        onFocus={handleDesktopFacadeInteract}
        onClick={handleDesktopFacadeInteract}
      >
        {safeLoadingFiltersLabel}
      </div>
      <a
        data-slot="link"
        data-testid="filter-drawer-trigger"
        href="#filterSlider"
        role="button"
        aria-controls="filterSlider"
        aria-expanded={false}
        aria-busy={isLoadingDrawer || undefined}
        className="fixed inset-x-[0px] bottom-[0px] z-[1020] flex h-[52px] w-full items-center justify-center gap-[8px] border-t-[1px] border-solid border-border-strong bg-surface text-[14px] font-semibold text-ink-primary no-underline hover:bg-elevated hover:text-ink-primary focus-visible:bg-surface focus-visible:outline-2 focus-visible:outline-offset-[-2px]! focus-visible:outline-focus-ring min-[992px]:hidden"
        onPointerDown={handleTriggerPointerDown}
        onClick={handleTriggerClick}
        onKeyDown={handleTriggerKeyDown}
      >
        <svg
          stroke="currentColor"
          fill="currentColor"
          strokeWidth="0"
          viewBox="0 0 16 16"
          width="1em"
          height="1em"
          className="shrink-0"
          aria-hidden="true"
        >
          <path d={FUNNEL_ICON_PATH} />
        </svg>
        <span>{safeFilterTitleLabel}</span>
        {safeActiveFilterCount > 0 && (
          <span
            data-testid="filter-drawer-active-count"
            className="rate-tabular inline-flex min-w-[20px] items-center justify-center rounded-[999px] bg-brand px-[6px] py-[1px] text-[12px] leading-[1.3] font-bold text-brand-fg"
          >
            {safeActiveFilterCount}
          </span>
        )}
      </a>
    </>
  );

  return (
    <div data-lazy-section="list-sidebar-one">
      {shouldMount ? (
        <SidebarErrorBoundary fallback={ssrFacade} resetKey={mountAttempt}>
          <Suspense fallback={ssrFacade}>
            <InnerListSidebarOne
              {...sidebarProps}
              initialDrawerOpen={openDrawerOnMount}
              initialActiveFilterCount={safeActiveFilterCount}
            />
          </Suspense>
        </SidebarErrorBoundary>
      ) : (
        ssrFacade
      )}
    </div>
  );
}
