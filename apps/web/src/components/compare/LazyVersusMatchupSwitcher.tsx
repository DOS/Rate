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
import type VersusMatchupSwitcher from './VersusMatchupSwitcher';

type VersusMatchupSwitcherModule = typeof import('./VersusMatchupSwitcher');

let switcherModulePromise: Promise<VersusMatchupSwitcherModule> | null = null;

/**
 * Loads the deferred `VersusMatchupSwitcher` client chunk on demand while
 * allowing retry if a speculative preload fails due to a transient network error.
 */
function loadVersusMatchupSwitcher(): Promise<VersusMatchupSwitcherModule> {
  if (!switcherModulePromise) {
    switcherModulePromise = import('./VersusMatchupSwitcher').catch((err) => {
      switcherModulePromise = null;
      throw err;
    });
  }
  return switcherModulePromise;
}

/**
 * Starts downloading the `VersusMatchupSwitcher` chunk without unmounting
 * the SSR facade mid-tap on touch devices.
 */
export function preloadVersusMatchupSwitcher(): void {
  void loadVersusMatchupSwitcher().catch(() => {
    // Ignore speculative preload errors; mount path keeps SSR facade on failure.
  });
}

const InnerVersusMatchupSwitcher = React.lazy(loadVersusMatchupSwitcher);

export const VERSUS_SWITCHER_OBSERVER_OPTIONS: IntersectionObserverInit = {
  rootMargin: '0px',
};

const DEFAULT_SWITCHER_FALLBACK = (
  <div
    data-slot="card"
    data-testid="versus-matchup-switcher"
    data-switching="false"
    aria-busy="true"
    className="mt-[12px] min-h-[110px] rounded-[14px] border-[var(--rate-glass-border)] bg-[var(--rate-glass-bg)]! p-[16px]"
  />
);

interface SwitcherErrorBoundaryProps {
  readonly fallback: ReactNode;
  readonly children: ReactNode;
}

interface SwitcherErrorBoundaryState {
  readonly hasError: boolean;
}

/**
 * Keeps the functional SSR facade visible if loading or rendering the deferred
 * `VersusMatchupSwitcher` chunk fails (e.g. offline or stale chunk 404).
 */
class VersusSwitcherErrorBoundary extends Component<
  SwitcherErrorBoundaryProps,
  SwitcherErrorBoundaryState
> {
  state: SwitcherErrorBoundaryState = { hasError: false };

  static getDerivedStateFromError(): SwitcherErrorBoundaryState {
    return { hasError: true };
  }

  override render() {
    if (this.state.hasError) {
      return this.props.fallback;
    }
    return this.props.children;
  }
}

export type PendingSwitcherFocusTarget =
  'select-a' | 'select-b' | 'submit-btn' | null;

export interface PendingVersusSwitcherInteraction {
  selectA: string | null;
  selectB: string | null;
  submit: boolean;
  focusTarget: PendingSwitcherFocusTarget;
}

export function createEmptyPendingSwitcherInteraction(): PendingVersusSwitcherInteraction {
  return {
    selectA: null,
    selectB: null,
    submit: false,
    focusTarget: null,
  };
}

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
 * Defers mounting `VersusMatchupSwitcher` until `node` enters the viewport
 * (within `options.rootMargin`) or a `beforeprint` event fires. Falls back to
 * mounting immediately when `IntersectionObserver` is unavailable, throws, or
 * `node` is missing (DOS/Rate#3984).
 */
export function observeVersusSwitcherViewportMount(
  node: Element | null,
  onEnter: () => void,
  options: IntersectionObserverInit = VERSUS_SWITCHER_OBSERVER_OPTIONS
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
        // Ignore disconnect errors so listener teardown always runs.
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

function resolveSelectRole(
  container: HTMLElement,
  target: EventTarget | null
): 'a' | 'b' | null {
  if (!target || typeof target !== 'object') return null;
  const el = target as Element;
  if (typeof el.getAttribute === 'function') {
    const attr = el.getAttribute('data-versus-select');
    if (attr === 'a' || attr === 'b') return attr;
  }
  if (
    typeof el.tagName === 'string' &&
    el.tagName.toLowerCase() === 'select' &&
    typeof container.querySelectorAll === 'function'
  ) {
    const selects = container.querySelectorAll('select');
    if (selects[0] === el) return 'a';
    if (selects[1] === el) return 'b';
  }
  return null;
}

function isSubmitButtonTarget(
  target: EventTarget | null
): HTMLButtonElement | null {
  if (!target || typeof target !== 'object') return null;
  const el = target as Element;
  if (
    typeof el.tagName === 'string' &&
    el.tagName.toLowerCase() === 'button' &&
    typeof el.getAttribute === 'function' &&
    el.getAttribute('type') === 'submit'
  ) {
    return el as HTMLButtonElement;
  }
  if (typeof el.closest === 'function') {
    const btn = el.closest('button[type="submit"]');
    if (btn) return btn as HTMLButtonElement;
  }
  return null;
}

export function detectSwitcherFocusTarget(
  container: HTMLElement,
  target: EventTarget | null
): PendingSwitcherFocusTarget {
  const selectRole = resolveSelectRole(container, target);
  if (selectRole === 'a') return 'select-a';
  if (selectRole === 'b') return 'select-b';
  if (isSubmitButtonTarget(target)) return 'submit-btn';
  return null;
}

function captureCurrentFacadeSelectValues(
  container: HTMLElement,
  pending: PendingVersusSwitcherInteraction
): void {
  if (typeof container.querySelectorAll !== 'function') return;
  const selects = container.querySelectorAll<HTMLSelectElement>('select');
  if (selects[0] && typeof selects[0].value === 'string' && selects[0].value) {
    pending.selectA = selects[0].value;
  }
  if (selects[1] && typeof selects[1].value === 'string' && selects[1].value) {
    pending.selectB = selects[1].value;
  }
}

export interface SwitcherFacadeInteractionObserverOptions {
  readonly pending: PendingVersusSwitcherInteraction;
  readonly onPreload: () => void;
  readonly onMount: () => void;
  readonly onPointerDownChange?: (active: boolean) => void;
  readonly onSelectionChange?: (role: 'a' | 'b', value: string) => void;
}

/**
 * Attaches delegated DOM listeners to the SSR facade container until the lazy
 * `VersusMatchupSwitcher` commits. Protects the `pointerdown -> pointerup -> click`
 * window from mid-press unmounts and captures in-flight select changes, submits,
 * and focus for seamless replay upon commit.
 */
export function observeVersusSwitcherFacadeInteraction(
  container: HTMLElement | null,
  {
    pending,
    onPreload,
    onMount,
    onPointerDownChange,
    onSelectionChange,
  }: SwitcherFacadeInteractionObserverOptions
): () => void {
  if (!container || typeof container.addEventListener !== 'function') {
    return () => {};
  }

  let pointerDownActive = false;
  let selectOpenActive = false;
  let holdReported = false;
  let pointerUpClearTimer: ReturnType<typeof setTimeout> | null = null;

  const cancelPointerUpClearTimer = () => {
    if (pointerUpClearTimer !== null) {
      clearTimeout(pointerUpClearTimer);
      pointerUpClearTimer = null;
    }
  };

  const syncInteractionHold = () => {
    const nextHold = pointerDownActive || selectOpenActive;
    if (holdReported === nextHold) return;
    holdReported = nextHold;
    onPointerDownChange?.(nextHold);
  };

  const setPointerDown = (active: boolean) => {
    if (pointerDownActive === active) return;
    pointerDownActive = active;
    syncInteractionHold();
  };

  const setSelectOpen = (active: boolean) => {
    if (selectOpenActive === active) return;
    selectOpenActive = active;
    syncInteractionHold();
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
    setSelectOpen(false);
  };

  const handlePointerEnter = (event: Event) => {
    const pointerType = (event as PointerEvent).pointerType;
    if (pointerType === 'touch') {
      onPreload();
      return;
    }
    onMount();
  };

  const handlePointerDown = (event: Event) => {
    cancelPointerUpClearTimer();
    if (resolveSelectRole(container, event.target) !== null) {
      setSelectOpen(true);
    }
    setPointerDown(true);
    onPreload();
  };

  const handleFocusIn = (event: Event) => {
    const focusTarget = detectSwitcherFocusTarget(container, event.target);
    if (focusTarget) {
      pending.focusTarget = focusTarget;
    }
    if (pointerDownActive || selectOpenActive) {
      onPreload();
      return;
    }
    onMount();
  };

  const handleFocusOut = (event: Event) => {
    if (resolveSelectRole(container, event.target) !== null) {
      setSelectOpen(false);
    }
    const related = (event as FocusEvent).relatedTarget as Node | null;
    if (
      related &&
      typeof container.contains === 'function' &&
      !container.contains(related)
    ) {
      pending.focusTarget = null;
      setSelectOpen(false);
    }
  };

  const handleKeyDown = (event: Event) => {
    const focusTarget = detectSwitcherFocusTarget(container, event.target);
    if (focusTarget) {
      pending.focusTarget = focusTarget;
    }
    if ((event as KeyboardEvent).key === 'Escape') {
      setSelectOpen(false);
    }
    onMount();
  };

  const handleSelectChange = (event: Event) => {
    cancelPointerUpClearTimer();
    pointerDownActive = false;
    selectOpenActive = false;
    syncInteractionHold();
    const role = resolveSelectRole(container, event.target);
    if (!role) return;
    const select = event.target as HTMLSelectElement | null;
    if (!select || typeof select.value !== 'string' || !select.value) return;
    if (role === 'a') {
      pending.selectA = select.value;
      pending.focusTarget = 'select-a';
    } else {
      pending.selectB = select.value;
      pending.focusTarget = 'select-b';
    }
    onSelectionChange?.(role, select.value);
    onMount();
  };

  const handleSubmit = (event: Event) => {
    if (typeof event.preventDefault === 'function') {
      event.preventDefault();
    }
    captureCurrentFacadeSelectValues(container, pending);
    pending.submit = true;
    cancelPointerUpClearTimer();
    pointerDownActive = false;
    selectOpenActive = false;
    syncInteractionHold();
    onMount();
  };

  const handleClick = (event: Event) => {
    // Keep the SSR facade <select> mounted while its native dropdown is open;
    // chunk preload still runs and commit happens on change or focusout.
    if (resolveSelectRole(container, event.target) !== null) {
      cancelPointerUpClearTimer();
      pointerDownActive = false;
      selectOpenActive = true;
      syncInteractionHold();
      onPreload();
      return;
    }
    const submitBtn = isSubmitButtonTarget(event.target);
    if (submitBtn && !submitBtn.disabled) {
      if (typeof event.preventDefault === 'function') {
        event.preventDefault();
      }
      captureCurrentFacadeSelectValues(container, pending);
      pending.submit = true;
      pending.focusTarget = 'submit-btn';
    }
    cancelPointerUpClearTimer();
    pointerDownActive = false;
    selectOpenActive = false;
    syncInteractionHold();
    onMount();
  };

  const listeners: ReadonlyArray<readonly [string, EventListener]> = [
    ['pointerenter', handlePointerEnter],
    ['pointerdown', handlePointerDown],
    ['focusin', handleFocusIn],
    ['focusout', handleFocusOut],
    ['keydown', handleKeyDown],
    ['input', handleSelectChange],
    ['change', handleSelectChange],
    ['submit', handleSubmit],
    ['click', handleClick],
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
    pointerDownActive = false;
    selectOpenActive = false;
    syncInteractionHold();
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
  nextValue: string,
  options?: { readonly allowDisabled?: boolean }
): boolean {
  if (!select) return false;
  const selectOptions = select.options ? Array.from(select.options) : [];
  if (selectOptions.length > 0) {
    const matched = selectOptions.find((opt) => opt.value === nextValue);
    if (!matched || (!options?.allowDisabled && matched.disabled)) {
      return false;
    }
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
  focusTarget: PendingSwitcherFocusTarget
): HTMLElement | null {
  if (!focusTarget || typeof container.querySelectorAll !== 'function') {
    return null;
  }
  const selects = container.querySelectorAll<HTMLSelectElement>('select');
  switch (focusTarget) {
    case 'select-a':
      return selects[0] ?? null;
    case 'select-b':
      return selects[1] ?? null;
    case 'submit-btn':
      return typeof container.querySelector === 'function'
        ? container.querySelector<HTMLElement>('button[type="submit"]')
        : null;
    default:
      return null;
  }
}

/**
 * Replays any facade interactions captured while `VersusMatchupSwitcher` was
 * loading (selected A/B peer slugs, submit click, or lost focus) onto the newly
 * committed interactive DOM. Returns a cleanup function that cancels any
 * deferred replay timers if the container unmounts early.
 */
export function replayPendingSwitcherInteraction(
  container: HTMLElement | null,
  pending: PendingVersusSwitcherInteraction
): () => void {
  const snapshot: PendingVersusSwitcherInteraction = { ...pending };
  pending.selectA = null;
  pending.selectB = null;
  pending.submit = false;
  pending.focusTarget = null;

  if (!container || container.isConnected === false) {
    return () => {};
  }

  const timers: ReturnType<typeof setTimeout>[] = [];
  const selects = container.querySelectorAll<HTMLSelectElement>('select');
  const appliedA =
    snapshot.selectA !== null
      ? applyNativeSelectValue(selects[0], snapshot.selectA, {
          allowDisabled: snapshot.selectB !== null,
        })
      : false;

  const triggerSubmit = () => {
    if (container.isConnected === false) return;
    if (typeof container.querySelector !== 'function') return;
    const submitBtn = container.querySelector<HTMLButtonElement>(
      'button[type="submit"]'
    );
    if (
      submitBtn &&
      !submitBtn.disabled &&
      typeof submitBtn.click === 'function'
    ) {
      submitBtn.click();
    }
  };

  if (snapshot.selectB !== null) {
    const nextB = snapshot.selectB;
    if (appliedA) {
      const selectBTimer = setTimeout(() => {
        if (container.isConnected === false) return;
        const refreshedSelects =
          container.querySelectorAll<HTMLSelectElement>('select');
        const appliedB = applyNativeSelectValue(refreshedSelects[1], nextB);
        if (snapshot.submit) {
          if (appliedB) {
            const submitTimer = setTimeout(triggerSubmit, 0);
            timers.push(submitTimer);
          } else {
            triggerSubmit();
          }
        }
      }, 0);
      timers.push(selectBTimer);
    } else {
      const appliedB = applyNativeSelectValue(selects[1], nextB);
      if (snapshot.submit) {
        if (appliedB) {
          const submitTimer = setTimeout(triggerSubmit, 0);
          timers.push(submitTimer);
        } else {
          triggerSubmit();
        }
      }
    }
  } else if (snapshot.submit) {
    if (appliedA) {
      const submitTimer = setTimeout(triggerSubmit, 0);
      timers.push(submitTimer);
    } else {
      triggerSubmit();
    }
  }

  if (snapshot.focusTarget && typeof document !== 'undefined') {
    const active = document.activeElement;
    const focusLost =
      !active ||
      active === document.body ||
      active === document.documentElement ||
      (active as Node).isConnected === false;
    if (focusLost) {
      const targetEl = resolveFocusElement(container, snapshot.focusTarget);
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

function SwitcherMountCommitEffect({
  onCommit,
}: {
  readonly onCommit: () => void;
}) {
  useEffect(() => {
    onCommit();
  }, [onCommit]);

  return null;
}

export type LazyVersusMatchupSwitcherProps = ComponentProps<
  typeof VersusMatchupSwitcher
> & {
  readonly children?: ReactNode;
};

/**
 * Viewport- and interaction-gated client `React.lazy` loader for
 * `VersusMatchupSwitcher` on `/compare/[versus]` (DOS/Rate#3984).
 *
 * The server renders an exact dark-glass SSR facade as `children` (preserving
 * matching `<select>` options, `aria-label`s, disabled flags, and submit button
 * for WCAG contrast, a11y, and first-interaction E2E) while this thin React-only
 * wrapper defers loading `VersusMatchupSwitcher` until pointer/focus/select/click
 * interaction, viewport entry, or printing.
 */
export function LazyVersusMatchupSwitcher({
  children,
  ...switcherProps
}: LazyVersusMatchupSwitcherProps) {
  const hasEnoughCandidates =
    Array.isArray(switcherProps.catalogCandidates) &&
    switcherProps.catalogCandidates.length >= 2;
  const matchupKey = `${switcherProps.categorySlug}:${switcherProps.currentSlugA}:${switcherProps.currentSlugB}`;
  const [shouldMount, setShouldMount] = useState(false);
  const [hasCommitted, setHasCommitted] = useState(false);
  const [pendingSelection, setPendingSelection] = useState<{
    readonly selectA?: string;
    readonly selectB?: string;
  }>({});
  const containerRef = useRef<HTMLDivElement | null>(null);
  const isMountedRef = useRef(true);
  const prevMatchupKeyRef = useRef(matchupKey);
  const pointerDownActiveRef = useRef(false);
  const deferredMountRef = useRef(false);
  const facadeCleanupRef = useRef<(() => void) | null>(null);
  const replayCleanupRef = useRef<(() => void) | null>(null);
  const pendingRef = useRef<PendingVersusSwitcherInteraction>(
    createEmptyPendingSwitcherInteraction()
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

  useEffect(() => {
    if (prevMatchupKeyRef.current === matchupKey) return;
    prevMatchupKeyRef.current = matchupKey;
    pendingRef.current = createEmptyPendingSwitcherInteraction();
    setPendingSelection({});
  }, [matchupKey]);

  const handleMountCommit = useCallback(() => {
    detachFacadeObserver();
    const cancelDeferred = replayPendingSwitcherInteraction(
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
    setHasCommitted(true);
    setPendingSelection({});
  }, [detachFacadeObserver]);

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
    void loadVersusMatchupSwitcher()
      .then(() => {
        commitMount();
      })
      .catch(() => {
        // Keep the functional SSR facade visible if chunk loading fails.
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

  const handleSelectionChange = useCallback(
    (role: 'a' | 'b', value: string) => {
      setPendingSelection((prev) => {
        if (role === 'a') {
          return prev.selectA === value ? prev : { ...prev, selectA: value };
        }
        return prev.selectB === value ? prev : { ...prev, selectB: value };
      });
    },
    []
  );

  useEffect(() => {
    if (!hasEnoughCandidates || hasCommitted) return;
    const stop = observeVersusSwitcherFacadeInteraction(containerRef.current, {
      pending: pendingRef.current,
      onPreload: preloadVersusMatchupSwitcher,
      onMount: requestMount,
      onPointerDownChange: handlePointerDownChange,
      onSelectionChange: handleSelectionChange,
    });
    facadeCleanupRef.current = stop;
    return () => {
      if (facadeCleanupRef.current === stop) {
        facadeCleanupRef.current = null;
      }
      stop();
    };
  }, [
    hasEnoughCandidates,
    hasCommitted,
    requestMount,
    handlePointerDownChange,
    handleSelectionChange,
  ]);

  useEffect(() => {
    if (!hasEnoughCandidates || shouldMount) return;
    return observeVersusSwitcherViewportMount(
      containerRef.current,
      requestMount,
      VERSUS_SWITCHER_OBSERVER_OPTIONS
    );
  }, [hasEnoughCandidates, shouldMount, requestMount]);

  if (!hasEnoughCandidates) {
    return null;
  }

  const resolvedFallback = children ?? DEFAULT_SWITCHER_FALLBACK;

  return (
    <div ref={containerRef} data-lazy-section="versus-matchup-switcher">
      {shouldMount ? (
        <VersusSwitcherErrorBoundary
          key={matchupKey}
          fallback={resolvedFallback}
        >
          <Suspense fallback={resolvedFallback}>
            <InnerVersusMatchupSwitcher
              {...switcherProps}
              initialSelectedSlugA={
                pendingSelection.selectA ?? switcherProps.initialSelectedSlugA
              }
              initialSelectedSlugB={
                pendingSelection.selectB ?? switcherProps.initialSelectedSlugB
              }
            />
            <SwitcherMountCommitEffect onCommit={handleMountCommit} />
          </Suspense>
        </VersusSwitcherErrorBoundary>
      ) : (
        resolvedFallback
      )}
    </div>
  );
}

export default LazyVersusMatchupSwitcher;
