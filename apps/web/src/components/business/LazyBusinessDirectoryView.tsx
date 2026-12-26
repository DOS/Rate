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
import type BusinessDirectoryView from './BusinessDirectoryView';

type BusinessDirectoryViewModule = typeof import('./BusinessDirectoryView');

let directoryModulePromise: Promise<BusinessDirectoryViewModule> | null = null;

/**
 * Loads the deferred `BusinessDirectoryView` client chunk on demand while
 * allowing retry if a speculative preload fails due to a transient error.
 */
function loadBusinessDirectoryView(): Promise<BusinessDirectoryViewModule> {
  if (!directoryModulePromise) {
    directoryModulePromise = import('./BusinessDirectoryView').catch((err) => {
      directoryModulePromise = null;
      throw err;
    });
  }
  return directoryModulePromise;
}

/**
 * Starts downloading the `BusinessDirectoryView` chunk without unmounting the
 * SSR facade mid-tap on pointer or touch devices.
 */
export function preloadBusinessDirectoryView(): void {
  void loadBusinessDirectoryView().catch(() => {
    // Ignore speculative preload errors; mount path keeps SSR facade on failure.
  });
}

const InnerBusinessDirectoryView = React.lazy(loadBusinessDirectoryView);

const DEFAULT_DIRECTORY_FALLBACK = (
  <section
    className="mx-auto flex min-h-[420px] w-full max-w-[1160px] flex-col gap-[24px] px-[16px] py-[28px] sm:px-[24px]"
    data-testid="business-directory-view"
    aria-busy="true"
  />
);

interface DirectoryErrorBoundaryProps {
  readonly fallback: ReactNode;
  readonly children: ReactNode;
}

interface DirectoryErrorBoundaryState {
  readonly hasError: boolean;
}

/**
 * Keeps the functional SSR facade visible if loading or rendering the deferred
 * `BusinessDirectoryView` chunk fails (e.g. offline or stale chunk 404).
 */
class DirectoryErrorBoundary extends Component<
  DirectoryErrorBoundaryProps,
  DirectoryErrorBoundaryState
> {
  state: DirectoryErrorBoundaryState = { hasError: false };

  static getDerivedStateFromError(): DirectoryErrorBoundaryState {
    return { hasError: true };
  }

  override render() {
    if (this.state.hasError) {
      return this.props.fallback;
    }
    return this.props.children;
  }
}

const DIRECTORY_CONTROL_TESTID_RE =
  /^(?:business-directory-(?:search-(?:input|submit)|retry)|business-role-filter-(?:all|manufacturer_brand|seller_distributor|service_provider|place_operator|developer_contractor))$/;
const CLEAR_SEARCH_FOCUS_TOKEN = '__clear_search__';

/**
 * Returns `true` whenever `search` carries any query parameter beyond a bare
 * `?` (`search.length > 1`), including invalid/empty params such as
 * `?role=invalid_role&q=`, so `BusinessDirectoryView` hydrates immediately to
 * reconcile and canonicalize the URL. Clean `/businesses` visits (`''` or
 * `'?'`) return `false` and remain on the zero-JS SSR facade.
 */
export function hasDirectoryQuerySearch(search: unknown): boolean {
  if (typeof search !== 'string') return false;
  if (search.startsWith('?')) return search.length > 1;
  return search.trim().length > 0;
}

function hasNonDefaultInitialDirectoryProps(
  initialQuery: unknown,
  initialRoleGroup: unknown
): boolean {
  if (typeof initialQuery === 'string' && initialQuery.trim().length > 0) {
    return true;
  }
  if (
    typeof initialRoleGroup === 'string' &&
    initialRoleGroup.length > 0 &&
    initialRoleGroup !== 'all'
  ) {
    return true;
  }
  return false;
}

export interface PendingDirectoryInteraction {
  query: string | null;
  selectionStart: number | null;
  selectionEnd: number | null;
  submitSearch: boolean;
  clearSearch: boolean;
  retryDirectory: boolean;
  roleTestId: string | null;
  focusTestId: string | null;
}

export function createEmptyPendingDirectoryInteraction(): PendingDirectoryInteraction {
  return {
    query: null,
    selectionStart: null,
    selectionEnd: null,
    submitSearch: false,
    clearSearch: false,
    retryDirectory: false,
    roleTestId: null,
    focusTestId: null,
  };
}

/**
 * Subscribes to `window`'s `beforeprint` event so printing mounts the full
 * directory view cleanly. Returns an idempotent cleanup function.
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
 * Subscribes to `window`'s `popstate` event while the SSR facade is still
 * active so Back/Forward navigation immediately mounts `BusinessDirectoryView`
 * to reconcile URL search params.
 */
export function observePopStateMount(onMount: () => void): () => void {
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
        window.removeEventListener('popstate', handlePopState);
      } catch {
        // Ignore cleanup errors in non-standard environments.
      }
    }
  };

  const handlePopState = () => {
    if (settled) return;
    settled = true;
    detach();
    onMount();
  };

  try {
    window.addEventListener('popstate', handlePopState);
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
 * Resolves an interactive directory control `data-testid` from an event target
 * (including nested `<span>` / `<svg>` children inside buttons). Returns `null`
 * for business cards, CTA links, or non-control regions so plain navigation
 * clicks never needlessly download the directory chunk.
 */
export function detectDirectoryControlTestId(
  target: EventTarget | null
): string | null {
  if (!target || typeof target !== 'object') return null;
  const el = target as Element;

  if (typeof el.getAttribute === 'function') {
    const direct = el.getAttribute('data-testid');
    if (direct && DIRECTORY_CONTROL_TESTID_RE.test(direct)) {
      return direct;
    }
  }

  if (typeof el.closest === 'function') {
    const matched = el.closest(
      '[data-testid^="business-directory-search-"], [data-testid="business-directory-retry"], [data-testid^="business-role-filter-"]'
    );
    if (matched && typeof matched.getAttribute === 'function') {
      const testId = matched.getAttribute('data-testid');
      if (testId && DIRECTORY_CONTROL_TESTID_RE.test(testId)) {
        return testId;
      }
    }
  }

  return null;
}

function isClearSearchButton(target: EventTarget | null): boolean {
  if (!target || typeof target !== 'object') return false;
  const el = target as Element;
  const button =
    typeof el.closest === 'function' ? el.closest('button[type="button"]') : el;
  if (!button || typeof button.getAttribute !== 'function') return false;
  if (
    button.getAttribute('data-testid') === 'business-directory-search-submit'
  ) {
    return false;
  }
  if (typeof button.closest !== 'function') return false;
  return (
    button.closest('[data-testid="business-directory-search-form"]') !== null
  );
}

function isInsideDirectoryControls(target: EventTarget | null): boolean {
  if (detectDirectoryControlTestId(target) !== null) return true;
  if (isClearSearchButton(target)) return true;
  if (!target || typeof target !== 'object') return false;
  const el = target as Element;
  if (typeof el.getAttribute === 'function') {
    const direct = el.getAttribute('data-testid');
    if (
      direct === 'business-directory-search-form' ||
      direct === 'business-directory-role-filters'
    ) {
      return true;
    }
  }
  if (typeof el.closest === 'function') {
    return (
      el.closest(
        '[data-testid="business-directory-search-form"], [data-testid="business-directory-role-filters"]'
      ) !== null
    );
  }
  return false;
}

function querySearchInput(container: HTMLElement): HTMLInputElement | null {
  if (typeof container.querySelector !== 'function') return null;
  return container.querySelector<HTMLInputElement>(
    '[data-testid="business-directory-search-input"]'
  );
}

function queryClearSearchButton(
  container: HTMLElement
): HTMLButtonElement | null {
  if (typeof container.querySelector !== 'function') return null;
  return container.querySelector<HTMLButtonElement>(
    '[data-testid="business-directory-search-form"] button[type="button"]'
  );
}

export interface DirectoryFacadeObserverOptions {
  readonly pending: PendingDirectoryInteraction;
  readonly onPreload: () => void;
  readonly onMount: () => void;
  readonly onPointerDownChange?: (active: boolean) => void;
}

/**
 * Attaches delegated DOM listeners to the SSR facade container until the lazy
 * `BusinessDirectoryView` commits. Interactions are scoped strictly to the
 * search form and role filter pills so clicking business cards or owner CTA
 * links never triggers unnecessary chunk loading. Tracks active pointer presses
 * so focus/preload events never unmount a pressed button between `pointerdown`
 * and `click`, and captures in-flight input/clicks/submits/focus for seamless
 * replay upon commit.
 */
export function observeDirectoryFacadeInteraction(
  container: HTMLElement | null,
  {
    pending,
    onPreload,
    onMount,
    onPointerDownChange,
  }: DirectoryFacadeObserverOptions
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
    // Defer clearing pointerDownActive by one macrotask so the entire
    // pointerdown -> pointerup -> click sequence stays protected even if the
    // lazy chunk resolves between pointerup and click.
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
    if (!isInsideDirectoryControls(event.target)) return;
    cancelPointerUpClearTimer();
    setPointerDown(true);
    onPreload();
    onMount();
  };

  const handleFocusIn = (event: Event) => {
    const controlTestId = detectDirectoryControlTestId(event.target);
    const isClear = !controlTestId && isClearSearchButton(event.target);
    if (!controlTestId && !isClear) return;
    pending.focusTestId = controlTestId ?? CLEAR_SEARCH_FOCUS_TOKEN;
    if (pointerDownActive) {
      onPreload();
      return;
    }
    onMount();
  };

  const handleFocusOut = (event: Event) => {
    const related = (event as FocusEvent).relatedTarget;
    if (related && !isInsideDirectoryControls(related)) {
      pending.focusTestId = null;
    }
  };

  const captureSearchInput = (target: EventTarget | null) => {
    const input = target as HTMLInputElement | null;
    if (!input || typeof input.value !== 'string') return;
    pending.query = input.value;
    pending.selectionStart =
      typeof input.selectionStart === 'number' ? input.selectionStart : null;
    pending.selectionEnd =
      typeof input.selectionEnd === 'number' ? input.selectionEnd : null;
    pending.clearSearch = false;
    pending.focusTestId = 'business-directory-search-input';
  };

  const handleInputOrChange = (event: Event) => {
    const controlTestId = detectDirectoryControlTestId(event.target);
    if (controlTestId !== 'business-directory-search-input') return;
    captureSearchInput(event.target);
    onMount();
  };

  const handleKeyDown = (event: Event) => {
    const controlTestId = detectDirectoryControlTestId(event.target);
    const isClear = !controlTestId && isClearSearchButton(event.target);
    if (!controlTestId && !isClear) return;
    pending.focusTestId = controlTestId ?? CLEAR_SEARCH_FOCUS_TOKEN;
    onMount();
  };

  const handleSubmit = (event: Event) => {
    if (!isInsideDirectoryControls(event.target)) return;
    if (typeof event.preventDefault === 'function') {
      event.preventDefault();
    }
    const searchInput = querySearchInput(container);
    if (searchInput && typeof searchInput.value === 'string') {
      pending.query = searchInput.value;
    }
    pending.clearSearch = false;
    pending.submitSearch = true;
    pending.retryDirectory = false;
    onMount();
  };

  const handleClick = (event: Event) => {
    cancelPointerUpClearTimer();
    const controlTestId = detectDirectoryControlTestId(event.target);
    const isClear = !controlTestId && isClearSearchButton(event.target);

    if (controlTestId) {
      pending.focusTestId = controlTestId;
      if (controlTestId.startsWith('business-role-filter-')) {
        pending.roleTestId = controlTestId;
        pending.clearSearch = false;
        pending.submitSearch = false;
        pending.retryDirectory = false;
      } else if (controlTestId === 'business-directory-search-submit') {
        if (typeof event.preventDefault === 'function') {
          event.preventDefault();
        }
        const searchInput = querySearchInput(container);
        if (searchInput && typeof searchInput.value === 'string') {
          pending.query = searchInput.value;
        }
        pending.clearSearch = false;
        pending.submitSearch = true;
        pending.retryDirectory = false;
      } else if (controlTestId === 'business-directory-retry') {
        if (
          !pending.roleTestId &&
          !pending.submitSearch &&
          !pending.clearSearch
        ) {
          pending.retryDirectory = true;
        }
      }
    } else if (isClear) {
      pending.clearSearch = true;
      pending.query = null;
      pending.submitSearch = false;
      pending.retryDirectory = false;
      pending.focusTestId = 'business-directory-search-input';
    }

    setPointerDown(false);
    if (controlTestId || isClear) {
      onMount();
    }
  };

  const containerListeners: ReadonlyArray<readonly [string, EventListener]> = [
    ['pointerdown', handlePointerDown],
    ['focusin', handleFocusIn],
    ['focusout', handleFocusOut],
    ['input', handleInputOrChange],
    ['change', handleInputOrChange],
    ['keydown', handleKeyDown],
    ['submit', handleSubmit],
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

function applyNativeInputValue(
  input: HTMLInputElement | null,
  nextValue: string
): boolean {
  if (!input) return false;
  if (input.value === nextValue) return false;

  try {
    const proto =
      typeof HTMLInputElement !== 'undefined'
        ? HTMLInputElement.prototype
        : Object.getPrototypeOf(input);
    const setter = proto
      ? Object.getOwnPropertyDescriptor(proto, 'value')?.set
      : undefined;
    if (typeof setter === 'function') {
      setter.call(input, nextValue);
    } else {
      input.value = nextValue;
    }
    if (
      typeof Event === 'function' &&
      typeof input.dispatchEvent === 'function'
    ) {
      input.dispatchEvent(new Event('input', { bubbles: true }));
    }
    return true;
  } catch {
    return false;
  }
}

function querySafeControl<T extends HTMLElement = HTMLElement>(
  container: HTMLElement,
  testId: string | null
): T | null {
  if (!testId || !DIRECTORY_CONTROL_TESTID_RE.test(testId)) return null;
  if (typeof container.querySelector !== 'function') return null;
  return container.querySelector<T>(`[data-testid="${testId}"]`);
}

/**
 * Replays any facade interactions captured while `BusinessDirectoryView` was
 * still loading (typed query, role filter click, clear search click, form
 * submit, or lost focus) onto the newly committed interactive DOM. Returns a
 * cleanup function that cancels any scheduled deferred replay timers if the
 * container unmounts early.
 */
export function replayPendingDirectoryInteraction(
  container: HTMLElement | null,
  pending: PendingDirectoryInteraction
): () => void {
  const snapshot: PendingDirectoryInteraction = { ...pending };
  pending.query = null;
  pending.selectionStart = null;
  pending.selectionEnd = null;
  pending.submitSearch = false;
  pending.clearSearch = false;
  pending.retryDirectory = false;
  pending.roleTestId = null;
  pending.focusTestId = null;

  if (!container || container.isConnected === false) {
    return () => {};
  }

  const timers: ReturnType<typeof setTimeout>[] = [];

  if (snapshot.clearSearch) {
    const clearBtn = queryClearSearchButton(container);
    if (clearBtn && typeof clearBtn.click === 'function') {
      clearBtn.click();
    }
  } else {
    let appliedQuery = false;
    if (snapshot.query !== null) {
      const searchInput = querySafeControl<HTMLInputElement>(
        container,
        'business-directory-search-input'
      );
      appliedQuery = applyNativeInputValue(searchInput, snapshot.query);
    }

    const clickQueue: string[] = [];
    if (snapshot.roleTestId) {
      clickQueue.push(snapshot.roleTestId);
    } else if (snapshot.submitSearch) {
      // Role filter selection already fetches with the current search query, so
      // skip a redundant submit click when a role pill click is being replayed.
      clickQueue.push('business-directory-search-submit');
    } else if (snapshot.retryDirectory) {
      clickQueue.push('business-directory-retry');
    }

    const dispatchControlClick = (testId: string) => {
      if (container.isConnected === false) return;
      const btn = querySafeControl<HTMLElement>(container, testId);
      if (btn && typeof btn.click === 'function') {
        btn.click();
      }
    };

    if (clickQueue.length > 0) {
      let idx = 0;
      if (!appliedQuery) {
        dispatchControlClick(clickQueue[0]!);
        idx = 1;
      }

      const scheduleNext = (nextIndex: number) => {
        if (nextIndex >= clickQueue.length) return;
        const timer = setTimeout(() => {
          if (container.isConnected === false) return;
          dispatchControlClick(clickQueue[nextIndex]!);
          scheduleNext(nextIndex + 1);
        }, 0);
        timers.push(timer);
      };

      scheduleNext(idx);
    }
  }

  if (snapshot.focusTestId && typeof document !== 'undefined') {
    const active = document.activeElement;
    // Restore focus only when the swap dropped it to the document root or a
    // detached facade node; never steal focus from another control the visitor
    // deliberately moved to.
    const focusLost =
      !active ||
      active === document.body ||
      active === document.documentElement ||
      (active as Node).isConnected === false;
    if (focusLost) {
      const targetEl =
        snapshot.focusTestId === CLEAR_SEARCH_FOCUS_TOKEN
          ? queryClearSearchButton(container)
          : querySafeControl<HTMLElement>(container, snapshot.focusTestId);
      if (targetEl && typeof targetEl.focus === 'function') {
        targetEl.focus();
        if (
          snapshot.focusTestId === 'business-directory-search-input' &&
          snapshot.selectionStart !== null &&
          typeof (targetEl as HTMLInputElement).setSelectionRange === 'function'
        ) {
          try {
            (targetEl as HTMLInputElement).setSelectionRange(
              snapshot.selectionStart,
              snapshot.selectionEnd ?? snapshot.selectionStart
            );
          } catch {
            // Ignore selection restoration errors on unsupported environments.
          }
        }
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

/**
 * Falls back to native GET form submission when loading the deferred
 * `BusinessDirectoryView` chunk fails after a visitor submits the SSR search
 * form, preserving progressive enhancement under offline or stale-chunk errors.
 */
export function fallbackSubmitDirectoryForm(
  container: HTMLElement | null,
  pending: PendingDirectoryInteraction
): boolean {
  if (!pending.submitSearch) return false;
  pending.submitSearch = false;
  if (!container || container.isConnected === false) return false;
  if (typeof container.querySelector !== 'function') return false;

  const form = container.querySelector<HTMLFormElement>(
    '[data-testid="business-directory-search-form"]'
  );
  if (!form || typeof form.submit !== 'function') return false;

  if (pending.query !== null) {
    const searchInput = querySearchInput(container);
    if (searchInput && searchInput.value !== pending.query) {
      searchInput.value = pending.query;
    }
    pending.query = null;
  }

  try {
    form.submit();
    return true;
  } catch {
    return false;
  }
}

/**
 * Falls back to reloading the force-dynamic `/businesses` route when loading
 * the deferred `BusinessDirectoryView` chunk fails after a visitor clicks
 * Retry on a degraded SSR outage facade.
 */
export function fallbackRetryDirectory(
  pending: PendingDirectoryInteraction
): boolean {
  if (!pending.retryDirectory) return false;
  pending.retryDirectory = false;
  if (
    typeof window === 'undefined' ||
    !window.location ||
    typeof window.location.reload !== 'function'
  ) {
    return false;
  }
  try {
    window.location.reload();
    return true;
  } catch {
    return false;
  }
}

function DirectoryMountCommitEffect({
  containerRef,
  pendingRef,
  replayCleanupRef,
  onBeforeReplay,
  onCommitted,
}: {
  readonly containerRef: React.RefObject<HTMLDivElement | null>;
  readonly pendingRef: React.RefObject<PendingDirectoryInteraction>;
  readonly replayCleanupRef: React.RefObject<(() => void) | null>;
  readonly onBeforeReplay: () => void;
  readonly onCommitted: () => void;
}) {
  useEffect(() => {
    // Detach facade listeners BEFORE replaying synthetic input/click/focus
    // events so they never echo back into the facade observer.
    onBeforeReplay();
    const cancelDeferred = replayPendingDirectoryInteraction(
      containerRef.current,
      pendingRef.current
    );
    const prevCleanup = replayCleanupRef.current;
    replayCleanupRef.current = cancelDeferred;
    if (prevCleanup && prevCleanup !== cancelDeferred) {
      // Do not cancel an in-flight deferred replay on React Strict Mode
      // remount when the second pass had an already-drained pending record.
      replayCleanupRef.current = () => {
        prevCleanup();
        cancelDeferred();
      };
    }
    onCommitted();
  }, [containerRef, pendingRef, replayCleanupRef, onBeforeReplay, onCommitted]);

  return null;
}

export type LazyBusinessDirectoryViewProps = ComponentProps<
  typeof BusinessDirectoryView
> & {
  readonly ssrFallback?: ReactNode;
  readonly children?: ReactNode;
};

/**
 * Interaction-gated client `React.lazy` loader for `BusinessDirectoryView`
 * (DOS/Rate#3999).
 *
 * The server renders `BusinessDirectorySsrFacade` as `ssrFallback` (exact DOM
 * geometry, crawlable `<a href>` links, server-safe logos, and `@media screen`
 * containment) while this thin React-only wrapper keeps clean `/businesses`
 * visits at zero eager directory JS and defers `BusinessDirectoryView.tsx`
 * until any query param is present (`window.location.search.length > 1`),
 * first interaction on directory controls, `popstate`, or `beforeprint`.
 */
export default function LazyBusinessDirectoryView({
  ssrFallback,
  children,
  ...viewProps
}: LazyBusinessDirectoryViewProps) {
  const [shouldMount, setShouldMount] = useState(false);
  const [hasCommitted, setHasCommitted] = useState(false);
  const containerRef = useRef<HTMLDivElement | null>(null);
  const isMountedRef = useRef(true);
  const pointerDownActiveRef = useRef(false);
  const deferredMountRef = useRef(false);
  const facadeCleanupRef = useRef<(() => void) | null>(null);
  const replayCleanupRef = useRef<(() => void) | null>(null);
  const pendingRef = useRef<PendingDirectoryInteraction>(
    createEmptyPendingDirectoryInteraction()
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
      replayCleanupRef.current?.();
      replayCleanupRef.current = null;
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

  // Preload the chunk first so the SSR facade DOM stays mounted and interactive
  // while downloading, then swap atomically once the module is ready (and never
  // mid-press between pointerdown and click).
  const requestMount = useCallback(() => {
    void loadBusinessDirectoryView()
      .then(() => {
        commitMount();
      })
      .catch(() => {
        if (!isMountedRef.current) return;
        // Keep the functional SSR facade visible and degrade pending form
        // submits or retry clicks to native navigation if chunk loading fails.
        if (
          !fallbackSubmitDirectoryForm(containerRef.current, pendingRef.current)
        ) {
          fallbackRetryDirectory(pendingRef.current);
        }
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

  // Immediately hydrate whenever `window.location.search.length > 1` (any query
  // param, including invalid `?role=invalid_role&q=`, so BusinessDirectoryView
  // canonicalizes URL params) or when SSR delivered non-default filter props.
  useEffect(() => {
    if (shouldMount) return;
    let needsHydration = hasNonDefaultInitialDirectoryProps(
      viewProps.initialQuery,
      viewProps.initialRoleGroup
    );
    if (!needsHydration && typeof window !== 'undefined') {
      try {
        needsHydration = hasDirectoryQuerySearch(window.location.search);
      } catch {
        needsHydration = false;
      }
    }
    if (needsHydration) {
      requestMount();
    }
  }, [
    shouldMount,
    viewProps.initialQuery,
    viewProps.initialRoleGroup,
    requestMount,
  ]);

  useEffect(() => {
    if (hasCommitted) return;
    const stop = observeDirectoryFacadeInteraction(containerRef.current, {
      pending: pendingRef.current,
      onPreload: preloadBusinessDirectoryView,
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
    const stopPopState = observePopStateMount(requestMount);
    return () => {
      stopPrint();
      stopPopState();
    };
  }, [shouldMount, requestMount]);

  const resolvedFallback =
    ssrFallback ?? children ?? DEFAULT_DIRECTORY_FALLBACK;

  return (
    <div ref={containerRef} data-lazy-section="business-directory-view">
      {shouldMount ? (
        <DirectoryErrorBoundary fallback={resolvedFallback}>
          <Suspense fallback={resolvedFallback}>
            <InnerBusinessDirectoryView {...viewProps} />
            <DirectoryMountCommitEffect
              containerRef={containerRef}
              pendingRef={pendingRef}
              replayCleanupRef={replayCleanupRef}
              onBeforeReplay={detachFacadeObserver}
              onCommitted={handleCommitted}
            />
          </Suspense>
        </DirectoryErrorBoundary>
      ) : (
        resolvedFallback
      )}
    </div>
  );
}
