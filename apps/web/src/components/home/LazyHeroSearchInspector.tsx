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
import type HeroSearchInspector from './HeroSearchInspector';

const useIsomorphicLayoutEffect =
  typeof window !== 'undefined' ? useLayoutEffect : useEffect;

type HeroSearchInspectorModule = typeof import('./HeroSearchInspector');

let heroSearchModulePromise: Promise<HeroSearchInspectorModule> | null = null;

/**
 * Loads the deferred `HeroSearchInspector` client chunk on demand while
 * allowing retry if a speculative preload fails due to a transient network
 * error (DOS/Rate#4037).
 */
function loadHeroSearchInspector(): Promise<HeroSearchInspectorModule> {
  if (!heroSearchModulePromise) {
    heroSearchModulePromise = import('./HeroSearchInspector').catch((err) => {
      heroSearchModulePromise = null;
      InnerHeroSearchInspector = React.lazy(loadHeroSearchInspector);
      throw err;
    });
  }
  return heroSearchModulePromise;
}

/**
 * Speculatively starts downloading the `HeroSearchInspector` chunk without
 * unmounting the SSR facade mid-tap or mid-keystroke.
 */
export function preloadHeroSearchInspector(): void {
  void loadHeroSearchInspector().catch(() => {
    // Ignore speculative preload errors; mount path keeps SSR facade on failure.
  });
}

let InnerHeroSearchInspector = React.lazy(loadHeroSearchInspector);

const DEFAULT_HERO_SEARCH_FALLBACK = (
  <div
    className="relative min-h-[114px] text-left"
    data-lazy-section="hero-search-inspector"
    aria-busy="true"
  />
);

export interface HeroSearchErrorBoundaryProps {
  readonly fallback: ReactNode;
  readonly children?: ReactNode;
}

interface HeroSearchErrorBoundaryState {
  readonly hasError: boolean;
}

/**
 * Keeps the server-rendered SSR facade visible if loading or rendering the
 * deferred `HeroSearchInspector` chunk fails (e.g. offline or stale chunk 404).
 */
export class HeroSearchErrorBoundary extends Component<
  HeroSearchErrorBoundaryProps,
  HeroSearchErrorBoundaryState
> {
  state: HeroSearchErrorBoundaryState = { hasError: false };

  static getDerivedStateFromError(): HeroSearchErrorBoundaryState {
    return { hasError: true };
  }

  override render() {
    if (this.state.hasError) {
      return this.props.fallback;
    }
    return this.props.children;
  }
}

export type HeroSearchFacadeControlDescriptor =
  | { readonly kind: 'mode'; readonly mode: 'search' | 'inspect' }
  | { readonly kind: 'search-input' }
  | { readonly kind: 'submit' }
  | {
      readonly kind: 'example';
      readonly query: string;
      readonly mode: 'search' | 'inspect';
    };

export interface PendingHeroSearchInteraction {
  mode: 'search' | 'inspect' | null;
  query: string | null;
  selectionStart: number | null;
  selectionEnd: number | null;
  openDropdown: boolean;
  submitSearch: boolean;
  focusControl: HeroSearchFacadeControlDescriptor | null;
}

export function createEmptyPendingHeroSearchInteraction(): PendingHeroSearchInteraction {
  return {
    mode: null,
    query: null,
    selectionStart: null,
    selectionEnd: null,
    openDropdown: false,
    submitSearch: false,
    focusControl: null,
  };
}

/**
 * Checks whether caller-supplied initial props request non-default interactive
 * state (`initialMode="inspect"`, `initialDropdownOpen`, or preloaded
 * `initialInspectResult`) requiring immediate hydration.
 */
export function hasNonDefaultHeroSearchProps(props: {
  readonly initialMode?: unknown;
  readonly initialDropdownOpen?: unknown;
  readonly initialInspectResult?: unknown;
}): boolean {
  return (
    props.initialMode === 'inspect' ||
    props.initialDropdownOpen === true ||
    (props.initialInspectResult !== null &&
      props.initialInspectResult !== undefined)
  );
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

function readAttr(el: Element | null | undefined, name: string): string | null {
  if (!el || typeof el.getAttribute !== 'function') return null;
  return el.getAttribute(name);
}

function safeClosest(
  el: Element | null | undefined,
  selector: string
): Element | null {
  if (!el || typeof el.closest !== 'function') return null;
  try {
    return el.closest(selector);
  } catch {
    return null;
  }
}

/**
 * Resolves an interactive control inside `HeroSearchSsrFacade` from an event
 * target. Returns `null` for non-interactive wrapper elements or navigation
 * links so non-control clicks do not force chunk loading.
 */
export function detectHeroSearchFacadeControl(
  target: EventTarget | null
): HeroSearchFacadeControlDescriptor | null {
  const el = asElement(target);
  if (!el) return null;

  if (safeClosest(el, 'a[href]')) {
    return null;
  }

  const tagName =
    typeof el.tagName === 'string' ? el.tagName.toUpperCase() : '';

  const inputEl =
    tagName === 'INPUT'
      ? el
      : safeClosest(
          el,
          'input[data-hero-search-facade-input="true"], form[data-hero-search-facade-form="true"] input, form.search-wrap input'
        );
  if (
    inputEl &&
    (readAttr(inputEl, 'data-hero-search-facade-input') === 'true' ||
      safeClosest(
        inputEl,
        'form[data-hero-search-facade-form="true"], form.search-wrap'
      ) !== null)
  ) {
    return { kind: 'search-input' };
  }

  const buttonEl = tagName === 'BUTTON' ? el : safeClosest(el, 'button');
  if (!buttonEl) return null;

  const modeAttr = readAttr(buttonEl, 'data-hero-search-facade-mode');
  if (modeAttr === 'search' || modeAttr === 'inspect') {
    return { kind: 'mode', mode: modeAttr };
  }

  const exampleQuery = readAttr(buttonEl, 'data-hero-search-facade-example');
  if (exampleQuery !== null && exampleQuery.trim().length > 0) {
    const exampleModeAttr = readAttr(
      buttonEl,
      'data-hero-search-facade-example-mode'
    );
    return {
      kind: 'example',
      query: exampleQuery.trim(),
      mode: exampleModeAttr === 'inspect' ? 'inspect' : 'search',
    };
  }

  if (
    readAttr(buttonEl, 'data-hero-search-facade-submit') === 'true' ||
    (readAttr(buttonEl, 'type') === 'submit' &&
      safeClosest(
        buttonEl,
        'form[data-hero-search-facade-form="true"], form.search-wrap'
      ) !== null)
  ) {
    return { kind: 'submit' };
  }

  return null;
}

/**
 * Mirrors `HeroSearchInspector`'s responsive narrow-viewport placeholder swap
 * (`(max-width: 575.98px)`) directly on the SSR facade `<input>` so mobile
 * phones read the full short hint without eagerly hydrating
 * `HeroSearchInspector` (DOS/Rate#1488, #4037).
 */
export function observeHeroFacadeResponsivePlaceholder(
  container: HTMLElement | null
): () => void {
  if (
    !container ||
    typeof container.querySelector !== 'function' ||
    typeof window === 'undefined' ||
    typeof window.matchMedia !== 'function'
  ) {
    return () => {};
  }

  const input = container.querySelector<HTMLInputElement>(
    'input[data-hero-search-facade-input="true"], form.search-wrap input'
  );
  if (!input) return () => {};

  const shortPlaceholder = readAttr(input, 'data-short-placeholder');
  if (!shortPlaceholder) return () => {};

  const longPlaceholder =
    readAttr(input, 'data-long-placeholder') ??
    readAttr(input, 'placeholder') ??
    '';
  if (
    !readAttr(input, 'data-long-placeholder') &&
    longPlaceholder &&
    typeof input.setAttribute === 'function'
  ) {
    try {
      input.setAttribute('data-long-placeholder', longPlaceholder);
    } catch {
      // Ignore attribute mutation failures in restricted environments.
    }
  }

  try {
    const mediaQuery = window.matchMedia('(max-width: 575.98px)');
    const sync = () => {
      const next = mediaQuery.matches ? shortPlaceholder : longPlaceholder;
      if (typeof input.setAttribute === 'function') {
        input.setAttribute('placeholder', next);
      }
      input.placeholder = next;
    };
    sync();
    mediaQuery.addEventListener?.('change', sync);
    return () => {
      try {
        mediaQuery.removeEventListener?.('change', sync);
      } catch {
        // Ignore media listener cleanup failures.
      }
    };
  } catch {
    return () => {};
  }
}

export interface HeroSearchFacadeObserverOptions {
  readonly pending: PendingHeroSearchInteraction;
  readonly onPreload: () => void;
  readonly onMount: () => void;
  readonly onPointerDownChange?: (active: boolean) => void;
}

/**
 * Attaches delegated DOM listeners to the SSR facade container until the lazy
 * `HeroSearchInspector` commits. Preloads on `pointerenter`/`focusin`, and
 * captures clicks, mode switches, focus, typing, pasting, and submits while
 * protecting the `pointerdown -> pointerup -> click` window from mid-press
 * unmount.
 */
export function observeHeroSearchFacadeInteraction(
  container: HTMLElement | null,
  {
    pending,
    onPreload,
    onMount,
    onPointerDownChange,
  }: HeroSearchFacadeObserverOptions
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
    // Keep pointerDownActive true across the synchronous pointerup -> click
    // window so a preloaded chunk never unmounts the facade before click fires.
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
    if (typeof container.querySelector === 'function') {
      const facadeRoot = container.querySelector(
        '[data-hero-search-ssr-facade="true"]'
      );
      if (!facadeRoot) return false;
      if (el && typeof el.closest === 'function') {
        return el.closest('[data-hero-search-ssr-facade="true"]') !== null;
      }
    }
    return true;
  };

  const readFacadeInput = (): HTMLInputElement | null => {
    if (typeof container.querySelector !== 'function') return null;
    return container.querySelector<HTMLInputElement>(
      'input[data-hero-search-facade-input="true"], form[data-hero-search-facade-form="true"] input, form.search-wrap input'
    );
  };

  const readFacadeInputValue = (): string | null => {
    const input = readFacadeInput();
    return input && typeof input.value === 'string' ? input.value : null;
  };

  const captureQueryInput = (target: EventTarget | null) => {
    const input = target as HTMLInputElement | null;
    if (!input || typeof input.value !== 'string') return;
    if (pending.query !== input.value) {
      pending.submitSearch = false;
    }
    pending.query = input.value;
    pending.selectionStart =
      typeof input.selectionStart === 'number' ? input.selectionStart : null;
    pending.selectionEnd =
      typeof input.selectionEnd === 'number' ? input.selectionEnd : null;
    pending.focusControl = { kind: 'search-input' };
    pending.openDropdown = true;
    pending.mode = 'search';
  };

  const handlePointerEnter = () => {
    onPreload();
  };

  const handlePointerDown = (event: Event) => {
    const el = asElement(event.target);
    if (!isFacadeEvent(el)) return;
    const control = detectHeroSearchFacadeControl(el);
    if (!control) return;
    cancelPointerUpClearTimer();
    setPointerDown(true);
    onMount();
  };

  const handleFocusIn = (event: Event) => {
    onPreload();
    const el = asElement(event.target);
    if (!isFacadeEvent(el)) return;
    const control = detectHeroSearchFacadeControl(el);
    if (!control) return;
    pending.focusControl = control;
    if (control.kind === 'search-input') {
      pending.openDropdown = true;
    }
    if (pointerDownActive) {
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
      pending.focusControl = null;
      pending.openDropdown = false;
    }
  };

  const handleInputOrChange = (event: Event) => {
    const el = asElement(event.target);
    if (!isFacadeEvent(el)) return;
    const control = detectHeroSearchFacadeControl(el);
    if (!control || control.kind !== 'search-input') return;
    pending.submitSearch = false;
    captureQueryInput(event.target);
    onMount();
  };

  const handlePaste = (event: Event) => {
    const el = asElement(event.target);
    if (!isFacadeEvent(el)) return;
    const control = detectHeroSearchFacadeControl(el);
    if (!control || control.kind !== 'search-input') return;
    const input = event.target as HTMLInputElement | null;
    const clipboardData = (event as ClipboardEvent).clipboardData;
    const pastedText =
      clipboardData && typeof clipboardData.getData === 'function'
        ? clipboardData.getData('text') || clipboardData.getData('text/plain')
        : '';

    if (pastedText) {
      const current =
        input && typeof input.value === 'string' ? input.value : '';
      const start =
        input && typeof input.selectionStart === 'number'
          ? input.selectionStart
          : current.length;
      const end =
        input && typeof input.selectionEnd === 'number'
          ? input.selectionEnd
          : start;
      const nextValue =
        current.slice(0, start) + pastedText + current.slice(end);
      const nextCaret = start + pastedText.length;
      pending.query = nextValue;
      pending.selectionStart = nextCaret;
      pending.selectionEnd = nextCaret;
    } else {
      captureQueryInput(event.target);
    }
    pending.focusControl = { kind: 'search-input' };
    pending.openDropdown = true;
    pending.submitSearch = false;
    pending.mode = 'search';
    onMount();
  };

  const handleKeyDown = (event: Event) => {
    const el = asElement(event.target);
    if (!isFacadeEvent(el)) return;
    const control = detectHeroSearchFacadeControl(el);
    if (!control) return;
    pending.focusControl = control;
    const key = (event as KeyboardEvent).key;
    if (control.kind === 'search-input') {
      if (key === 'ArrowDown' || key === 'ArrowUp') {
        pending.openDropdown = true;
      } else if (key === 'Escape') {
        pending.openDropdown = false;
      }
    }
    onMount();
  };

  const handleSubmit = (event: Event) => {
    const el = asElement(event.target);
    if (!isFacadeEvent(el)) return;
    const formEl = safeClosest(
      el,
      'form[data-hero-search-facade-form="true"], form.search-wrap'
    );
    if (!formEl) return;
    if (typeof event.preventDefault === 'function') {
      event.preventDefault();
    }
    const inputVal = readFacadeInputValue();
    if (inputVal !== null) {
      pending.query = inputVal;
    }
    pending.mode = 'search';
    pending.submitSearch = true;
    pending.openDropdown = false;
    cancelPointerUpClearTimer();
    setPointerDown(false);
    onMount();
  };

  const handleClick = (event: Event) => {
    cancelPointerUpClearTimer();
    const el = asElement(event.target);
    if (!isFacadeEvent(el)) {
      setPointerDown(false);
      return;
    }
    const control = detectHeroSearchFacadeControl(el);
    if (!control) {
      setPointerDown(false);
      return;
    }

    pending.focusControl = control;
    if (control.kind === 'mode') {
      pending.mode = control.mode;
      if (control.mode === 'inspect') {
        pending.submitSearch = false;
        pending.openDropdown = false;
      }
    } else if (control.kind === 'search-input') {
      const input = readFacadeInput();
      pending.mode = 'search';
      if (input && input.value.length > 0) {
        captureQueryInput(input);
      } else {
        pending.openDropdown = true;
      }
    } else if (control.kind === 'submit') {
      if (typeof event.preventDefault === 'function') {
        event.preventDefault();
      }
      const inputVal = readFacadeInputValue();
      if (inputVal !== null) {
        pending.query = inputVal;
      }
      pending.mode = 'search';
      pending.submitSearch = true;
      pending.openDropdown = false;
    } else if (control.kind === 'example') {
      pending.query = control.query;
      pending.mode = control.mode;
      pending.submitSearch = control.mode === 'search';
      pending.openDropdown = false;
    }

    setPointerDown(false);
    onMount();
  };

  const containerListeners: ReadonlyArray<readonly [string, EventListener]> = [
    ['pointerenter', handlePointerEnter],
    ['pointerdown', handlePointerDown],
    ['focusin', handleFocusIn],
    ['focusout', handleFocusOut],
    ['input', handleInputOrChange],
    ['change', handleInputOrChange],
    ['paste', handlePaste],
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

  // Catch-up for typing or focus that occurred on the SSR facade input before
  // React finished hydrating `LazyHeroSearchInspector`.
  const preHydratedInput = readFacadeInput();
  let needsImmediateMount = false;
  if (preHydratedInput && preHydratedInput.value.length > 0) {
    captureQueryInput(preHydratedInput);
    needsImmediateMount = true;
  }
  if (typeof document !== 'undefined' && document.activeElement) {
    const activeEl = asElement(document.activeElement);
    if (
      activeEl &&
      typeof container.contains === 'function' &&
      container.contains(activeEl) &&
      isFacadeEvent(activeEl)
    ) {
      const activeControl = detectHeroSearchFacadeControl(activeEl);
      if (activeControl) {
        pending.focusControl = activeControl;
        if (activeControl.kind === 'search-input') {
          pending.openDropdown = true;
        }
        needsImmediateMount = true;
      }
    }
  }
  if (needsImmediateMount) {
    onMount();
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

function queryLiveControlElement(
  container: HTMLElement,
  control: HeroSearchFacadeControlDescriptor
): HTMLElement | null {
  if (typeof container.querySelector !== 'function') return null;

  if (control.kind === 'search-input' || control.kind === 'example') {
    return container.querySelector<HTMLInputElement>(
      'form.search-wrap input[type="text"], form.search-wrap input'
    );
  }
  if (control.kind === 'submit') {
    return container.querySelector<HTMLElement>(
      'form.search-wrap button[type="submit"]'
    );
  }
  if (control.kind === 'mode') {
    if (typeof container.querySelectorAll !== 'function') return null;
    const modeButtons = Array.from(
      container.querySelectorAll<HTMLElement>('button[aria-pressed]')
    );
    return control.mode === 'inspect'
      ? (modeButtons[1] ?? null)
      : (modeButtons[0] ?? null);
  }
  return null;
}

/**
 * Replays facade interactions captured while `HeroSearchInspector` was still
 * loading (typed or pasted query, mode switch, submit, dropdown focus, and
 * caret selection) onto the newly committed interactive DOM. Returns a cleanup
 * function that cancels any scheduled deferred timers if unmounted early.
 */
export function replayPendingHeroSearchInteraction(
  container: HTMLElement | null,
  pending: PendingHeroSearchInteraction
): () => void {
  const snapshot: PendingHeroSearchInteraction = { ...pending };
  pending.mode = null;
  pending.query = null;
  pending.selectionStart = null;
  pending.selectionEnd = null;
  pending.openDropdown = false;
  pending.submitSearch = false;
  pending.focusControl = null;

  if (!container || container.isConnected === false) {
    return () => {};
  }

  const timers: ReturnType<typeof setTimeout>[] = [];
  let appliedField = false;

  if (snapshot.mode === 'inspect') {
    const inspectBtn = queryLiveControlElement(container, {
      kind: 'mode',
      mode: 'inspect',
    });
    if (inspectBtn && typeof inspectBtn.click === 'function') {
      inspectBtn.click();
    }
  } else {
    if (snapshot.query !== null && snapshot.query.length > 0) {
      const liveInput = queryLiveControlElement(container, {
        kind: 'search-input',
      }) as HTMLInputElement | null;
      if (applyNativeInputValue(liveInput, snapshot.query)) {
        appliedField = true;
      }
    }

    if (snapshot.submitSearch) {
      const triggerSubmit = () => {
        if (container.isConnected === false) return;
        const submitBtn = queryLiveControlElement(container, {
          kind: 'submit',
        }) as HTMLButtonElement | null;
        if (
          submitBtn &&
          !submitBtn.disabled &&
          typeof submitBtn.click === 'function'
        ) {
          submitBtn.click();
          return;
        }
        if (typeof container.querySelector === 'function') {
          const form =
            container.querySelector<HTMLFormElement>('form.search-wrap');
          if (form && typeof form.dispatchEvent === 'function') {
            form.dispatchEvent(
              new Event('submit', { bubbles: true, cancelable: true })
            );
          }
        }
      };

      if (appliedField) {
        const timer = setTimeout(triggerSubmit, 0);
        timers.push(timer);
      } else {
        triggerSubmit();
      }
    }
  }

  if (
    !snapshot.submitSearch &&
    (snapshot.focusControl !== null || snapshot.openDropdown) &&
    typeof document !== 'undefined'
  ) {
    const active = document.activeElement;
    // Restore focus only when swapping out the facade dropped it to the root
    // or a detached node; never steal focus from another element.
    const focusLost =
      !active ||
      active === document.body ||
      active === document.documentElement ||
      (active as Node).isConnected === false;
    if (focusLost) {
      const targetDescriptor: HeroSearchFacadeControlDescriptor =
        snapshot.focusControl ?? { kind: 'search-input' };
      const targetEl = queryLiveControlElement(container, targetDescriptor);
      if (targetEl && typeof targetEl.focus === 'function') {
        targetEl.focus();
        if (
          targetDescriptor.kind === 'search-input' &&
          snapshot.selectionStart !== null &&
          typeof (targetEl as HTMLInputElement).setSelectionRange === 'function'
        ) {
          try {
            (targetEl as HTMLInputElement).setSelectionRange(
              snapshot.selectionStart,
              snapshot.selectionEnd ?? snapshot.selectionStart
            );
          } catch {
            // Ignore selection restoration errors in unsupported environments.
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

function HeroSearchMountCommitEffect({
  containerRef,
  pendingRef,
  replayCleanupRef,
  onBeforeReplay,
  onCommitted,
}: {
  readonly containerRef: React.RefObject<HTMLDivElement | null>;
  readonly pendingRef: React.RefObject<PendingHeroSearchInteraction>;
  readonly replayCleanupRef: React.RefObject<(() => void) | null>;
  readonly onBeforeReplay: () => void;
  readonly onCommitted: () => void;
}) {
  useIsomorphicLayoutEffect(() => {
    // Detach facade listeners BEFORE replaying synthetic events so they never
    // echo back into the facade observer, and replay synchronously before paint
    // so queued keystrokes/Enter presses never observe an un-replayed live DOM.
    onBeforeReplay();
    const cancelDeferred = replayPendingHeroSearchInteraction(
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

export type LazyHeroSearchInspectorProps = ComponentProps<
  typeof HeroSearchInspector
> & {
  readonly ssrFallback?: ReactNode;
  readonly children?: ReactNode;
};

/**
 * Interaction-gated client `React.lazy` loader for `HeroSearchInspector` on
 * `/` (DOS/Rate#4037).
 *
 * Keeps the server-rendered `HeroSearchSsrFacade` at initial load on clean `/`
 * visits (0 B eager JS for `HeroSearchInspector` and `deal-radar-client`),
 * preloads on `pointerenter`/`focusin`, and mounts on first click, focus,
 * input, paste, submit, or mode switch with pending query, mode, dropdown, and
 * focus replay.
 */
export default function LazyHeroSearchInspector({
  ssrFallback,
  children,
  ...inspectorProps
}: LazyHeroSearchInspectorProps) {
  const hasNonDefaultInitial = hasNonDefaultHeroSearchProps(inspectorProps);
  const [shouldMount, setShouldMount] = useState(hasNonDefaultInitial);
  const [hasCommitted, setHasCommitted] = useState(false);
  const containerRef = useRef<HTMLDivElement | null>(null);
  const isMountedRef = useRef(true);
  const hasCommittedRef = useRef(false);
  const pointerDownActiveRef = useRef(false);
  const deferredMountRef = useRef(false);
  const facadeCleanupRef = useRef<(() => void) | null>(null);
  const replayCleanupRef = useRef<(() => void) | null>(null);
  const pendingRef = useRef<PendingHeroSearchInteraction>(
    createEmptyPendingHeroSearchInteraction()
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

  // Preload the chunk first so the SSR facade DOM stays mounted and editable
  // while downloading, then swap atomically once the module is ready.
  const requestMount = useCallback(() => {
    void loadHeroSearchInspector()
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

  useEffect(() => {
    if (shouldMount || !hasNonDefaultInitial) return;
    requestMount();
  }, [shouldMount, hasNonDefaultInitial, requestMount]);

  useEffect(() => {
    if (hasCommitted || hasCommittedRef.current) return;
    const stopPlaceholder = observeHeroFacadeResponsivePlaceholder(
      containerRef.current
    );
    const stopInteraction = observeHeroSearchFacadeInteraction(
      containerRef.current,
      {
        pending: pendingRef.current,
        onPreload: preloadHeroSearchInspector,
        onMount: requestMount,
        onPointerDownChange: handlePointerDownChange,
      }
    );
    const stopAll = () => {
      stopPlaceholder();
      stopInteraction();
    };
    facadeCleanupRef.current = stopAll;
    return () => {
      if (facadeCleanupRef.current === stopAll) {
        facadeCleanupRef.current = null;
      }
      stopAll();
    };
  }, [hasCommitted, requestMount, handlePointerDownChange]);

  const resolvedFallback =
    ssrFallback ?? children ?? DEFAULT_HERO_SEARCH_FALLBACK;

  return (
    <div ref={containerRef} data-lazy-section="hero-search-inspector">
      {shouldMount ? (
        <HeroSearchErrorBoundary fallback={resolvedFallback}>
          <Suspense fallback={resolvedFallback}>
            <InnerHeroSearchInspector {...inspectorProps} />
            <HeroSearchMountCommitEffect
              containerRef={containerRef}
              pendingRef={pendingRef}
              replayCleanupRef={replayCleanupRef}
              onBeforeReplay={detachFacadeObserver}
              onCommitted={handleCommitted}
            />
          </Suspense>
        </HeroSearchErrorBoundary>
      ) : (
        resolvedFallback
      )}
    </div>
  );
}
