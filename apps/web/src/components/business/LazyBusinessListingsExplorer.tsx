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
import type BusinessListingsExplorer from './BusinessListingsExplorer';

type BusinessListingsExplorerModule =
  typeof import('./BusinessListingsExplorer');

let explorerModulePromise: Promise<BusinessListingsExplorerModule> | null =
  null;

/**
 * Loads the deferred `BusinessListingsExplorer` client chunk on demand while
 * allowing retry if a speculative preload fails due to a transient network error.
 */
function loadBusinessListingsExplorer(): Promise<BusinessListingsExplorerModule> {
  if (!explorerModulePromise) {
    explorerModulePromise = import('./BusinessListingsExplorer').catch(
      (err) => {
        explorerModulePromise = null;
        throw err;
      }
    );
  }
  return explorerModulePromise;
}

/**
 * Starts downloading the `BusinessListingsExplorer` chunk without unmounting
 * the SSR facade mid-tap on touch devices.
 */
export function preloadBusinessListingsExplorer(): void {
  void loadBusinessListingsExplorer().catch(() => {
    // Ignore speculative preload errors; mount path keeps SSR facade on failure.
  });
}

const InnerBusinessListingsExplorer = React.lazy(loadBusinessListingsExplorer);

const DEFAULT_EXPLORER_FALLBACK = (
  <div
    className="flex min-h-[240px] flex-col gap-[14px]"
    data-testid="business-listings-explorer"
    aria-busy="true"
  />
);

interface ExplorerErrorBoundaryProps {
  readonly fallback: ReactNode;
  readonly children: ReactNode;
}

interface ExplorerErrorBoundaryState {
  readonly hasError: boolean;
}

/**
 * Keeps the functional SSR facade visible if loading or rendering the deferred
 * `BusinessListingsExplorer` chunk fails (e.g. offline or stale chunk 404).
 */
class ExplorerErrorBoundary extends Component<
  ExplorerErrorBoundaryProps,
  ExplorerErrorBoundaryState
> {
  state: ExplorerErrorBoundaryState = { hasError: false };

  static getDerivedStateFromError(): ExplorerErrorBoundaryState {
    return { hasError: true };
  }

  override render() {
    if (this.state.hasError) {
      return this.props.fallback;
    }
    return this.props.children;
  }
}

const MAX_RAW_SEARCH_STRING_LENGTH = 16_384;
const MAX_SEARCH_PARAMS_SCAN = 512;
const MAX_RAW_SEGMENT_KEY_LENGTH = 768;
const MAX_RAW_SEGMENT_VALUE_LENGTH = 12_288;
const CONTROL_CHAR_RE = /\p{Cc}+/gu;
const BIDI_AND_FORMAT_RE =
  /[\u061C\u200B-\u200F\u202A-\u202E\u2066-\u2069\uFEFF]+/g;
const LONE_SURROGATE_RE =
  /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g;
const EXPLORER_CONTROL_TESTID_RE =
  /^business-listings-(?:search-input|search-submit|clear-search|reset-filters|empty-reset|(?:role|kind|sort)-[a-z0-9_-]+)$/;
const UNSAFE_KEYS: ReadonlySet<string> = new Set([
  '__proto__',
  'constructor',
  'prototype',
]);

function decodeQueryComponent(raw: string): string {
  const spaced = raw.replace(/\+/g, ' ');
  try {
    return decodeURIComponent(spaced);
  } catch {
    return spaced;
  }
}

function cleanParamValue(raw: string): string {
  return raw
    .replace(LONE_SURROGATE_RE, '')
    .replace(BIDI_AND_FORMAT_RE, '')
    .replace(CONTROL_CHAR_RE, ' ')
    .trim();
}

function isExplorerParamActive(key: string, rawValue: string): boolean {
  const cleaned = cleanParamValue(rawValue);
  if (!cleaned) return false;
  if (key === 'q') return true;
  const token = cleaned.toLowerCase();
  if (key === 'role' || key === 'kind') {
    return token !== 'all';
  }
  if (key === 'sort') {
    return token !== 'newest' && token !== 'default' && token !== 'latest';
  }
  return false;
}

function isNativeURLSearchParams(value: unknown): value is URLSearchParams {
  if (value === null || typeof value !== 'object') return false;
  try {
    URLSearchParams.prototype.has.call(value, '');
    return true;
  } catch {
    return false;
  }
}

function safeIsArray(value: unknown): value is readonly unknown[] {
  try {
    return Array.isArray(value);
  } catch {
    return false;
  }
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== 'object' || safeIsArray(value)) {
    return false;
  }
  try {
    const proto = Object.getPrototypeOf(value);
    return proto === Object.prototype || proto === null;
  } catch {
    return false;
  }
}

/**
 * Checks whether a query string / URLSearchParams / search-param record
 * carries any non-default explorer filter or sort parameter (`q`, `role`,
 * `kind`, `sort`) using first-value-wins semantics matching
 * `BusinessListingsExplorer`. Unrelated params (`utm_*`, `ref`, etc.) and
 * explicit defaults (`role=all`, `sort=newest`, empty `q=`) return `false` so
 * clean visits never eagerly hydrate the explorer bundle.
 */
export function hasActiveExplorerSearchParams(search: unknown): boolean {
  if (search === null || search === undefined) return false;

  const seen = new Set<string>();
  const inspect = (key: string, value: string): boolean => {
    if (key !== 'q' && key !== 'role' && key !== 'kind' && key !== 'sort') {
      return false;
    }
    if (seen.has(key)) return false;
    seen.add(key);
    return isExplorerParamActive(key, value);
  };

  if (typeof search === 'string') {
    if (search.length === 0) return false;
    const scanEnd = Math.min(search.length, MAX_RAW_SEARCH_STRING_LENGTH);
    let start = search.startsWith('?') ? 1 : 0;
    let count = 0;
    while (start < scanEnd && count < MAX_SEARCH_PARAMS_SCAN) {
      const ampIdx = search.indexOf('&', start);
      const end = ampIdx === -1 || ampIdx > scanEnd ? scanEnd : ampIdx;
      count += 1;
      if (end > start) {
        const eqIdx = search.indexOf('=', start);
        const keyEnd = eqIdx === -1 || eqIdx >= end ? end : eqIdx;
        const rawKeyLen = keyEnd - start;
        const valStart = keyEnd < end ? keyEnd + 1 : end;
        const rawValLen = end - valStart;
        if (rawKeyLen > 0 && rawKeyLen <= MAX_RAW_SEGMENT_KEY_LENGTH) {
          const key = decodeQueryComponent(search.slice(start, keyEnd));
          if (
            key === 'q' ||
            key === 'role' ||
            key === 'kind' ||
            key === 'sort'
          ) {
            if (rawValLen <= MAX_RAW_SEGMENT_VALUE_LENGTH) {
              const value = decodeQueryComponent(search.slice(valStart, end));
              if (inspect(key, value)) return true;
            } else if (key === 'q') {
              const clamped = decodeQueryComponent(
                search.slice(valStart, valStart + MAX_RAW_SEGMENT_VALUE_LENGTH)
              );
              if (inspect('q', clamped)) return true;
            } else {
              // Oversized enum param fails closed and blocks duplicate override.
              inspect(key, '');
            }
          }
        }
      }
      if (ampIdx === -1 || ampIdx >= scanEnd) break;
      start = ampIdx + 1;
    }
    return false;
  }

  if (isNativeURLSearchParams(search)) {
    try {
      let count = 0;
      for (const [key, value] of URLSearchParams.prototype.entries.call(
        search
      )) {
        if (count >= MAX_SEARCH_PARAMS_SCAN) break;
        count += 1;
        if (inspect(key, value)) return true;
      }
    } catch {
      return false;
    }
    return false;
  }

  if (isPlainRecord(search)) {
    for (const key of ['q', 'role', 'kind', 'sort'] as const) {
      if (UNSAFE_KEYS.has(key) || !Object.hasOwn(search, key)) continue;
      let rawVal: unknown;
      try {
        rawVal = search[key];
      } catch {
        continue;
      }
      if (typeof rawVal === 'string') {
        if (inspect(key, rawVal)) return true;
      } else if (safeIsArray(rawVal)) {
        try {
          const first = Object.hasOwn(rawVal, '0') ? rawVal[0] : undefined;
          if (typeof first === 'string' && inspect(key, first)) {
            return true;
          }
        } catch {
          continue;
        }
      }
    }
  }

  return false;
}

export interface PendingExplorerInteraction {
  query: string | null;
  selectionStart: number | null;
  selectionEnd: number | null;
  submitSearch: boolean;
  roleTestId: string | null;
  kindTestId: string | null;
  sortTestId: string | null;
  focusTestId: string | null;
}

export function createEmptyPendingExplorerInteraction(): PendingExplorerInteraction {
  return {
    query: null,
    selectionStart: null,
    selectionEnd: null,
    submitSearch: false,
    roleTestId: null,
    kindTestId: null,
    sortTestId: null,
    focusTestId: null,
  };
}

/**
 * Subscribes to `window`'s `beforeprint` event so printing begins mounting the
 * full explorer cleanly. Returns an idempotent cleanup function.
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
 * active so Back/Forward navigation onto a filtered URL mounts the explorer.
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
    let active = false;
    try {
      active = hasActiveExplorerSearchParams(window.location?.search);
    } catch {
      active = false;
    }
    if (!active) return;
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
 * Resolves an interactive explorer control `data-testid` from an event target
 * (including nested `<span>` / `<svg>` children inside filter buttons).
 * Returns `null` for listing cards, links, or non-control regions so normal
 * link clicks never needlessly hydrate the explorer chunk.
 */
export function detectExplorerControlTestId(
  target: EventTarget | null
): string | null {
  if (!target || typeof target !== 'object') return null;
  const el = target as Element;

  if (typeof el.getAttribute === 'function') {
    const direct = el.getAttribute('data-testid');
    if (direct && EXPLORER_CONTROL_TESTID_RE.test(direct)) {
      return direct;
    }
  }

  if (typeof el.closest === 'function') {
    const matched = el.closest('[data-testid^="business-listings-"]');
    if (matched && typeof matched.getAttribute === 'function') {
      const testId = matched.getAttribute('data-testid');
      if (testId && EXPLORER_CONTROL_TESTID_RE.test(testId)) {
        return testId;
      }
    }
  }

  return null;
}

function isInsideExplorerControls(target: EventTarget | null): boolean {
  if (detectExplorerControlTestId(target) !== null) return true;
  if (!target || typeof target !== 'object') return false;
  const el = target as Element;
  if (typeof el.getAttribute === 'function') {
    if (
      el.getAttribute('data-testid') === 'business-listings-explorer-controls'
    ) {
      return true;
    }
  }
  if (typeof el.closest === 'function') {
    return (
      el.closest('[data-testid="business-listings-explorer-controls"]') !== null
    );
  }
  return false;
}

export interface ExplorerFacadeObserverOptions {
  readonly pending: PendingExplorerInteraction;
  readonly onPreload: () => void;
  readonly onMount: () => void;
  readonly onPointerDownChange?: (active: boolean) => void;
}

/**
 * Attaches delegated DOM listeners to the SSR facade container until the lazy
 * `BusinessListingsExplorer` commits. Interactions are scoped strictly to the
 * search/role/kind/sort controls card so hovering or clicking listing links
 * never triggers unnecessary chunk loading. Tracks active pointer presses so
 * `focusin` or speculative preloads never unmount a pressed button between
 * `pointerdown` and `click`, and captures in-flight input/clicks/submits/focus
 * for seamless replay upon commit.
 */
export function observeExplorerFacadeInteraction(
  container: HTMLElement | null,
  {
    pending,
    onPreload,
    onMount,
    onPointerDownChange,
  }: ExplorerFacadeObserverOptions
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
    // pointerdown -> pointerup -> click window stays protected even if the
    // lazy chunk settles right between pointerup and click.
    pointerUpClearTimer = setTimeout(() => {
      pointerUpClearTimer = null;
      setPointerDown(false);
    }, 0);
  };

  const handlePointerCancel = () => {
    cancelPointerUpClearTimer();
    setPointerDown(false);
  };

  const controlsEl =
    typeof container.querySelector === 'function'
      ? container.querySelector<HTMLElement>(
          '[data-testid="business-listings-explorer-controls"]'
        )
      : null;
  const pointerEnterTarget = controlsEl ?? container;

  const handlePointerEnter = (event: Event) => {
    const pointerType = (event as PointerEvent).pointerType;
    if (pointerType === 'touch' || pointerDownActive) {
      onPreload();
      return;
    }
    onMount();
  };

  const handlePointerDown = (event: Event) => {
    if (!isInsideExplorerControls(event.target)) return;
    cancelPointerUpClearTimer();
    setPointerDown(true);
    onPreload();
  };

  const handleFocusIn = (event: Event) => {
    const controlTestId = detectExplorerControlTestId(event.target);
    if (!controlTestId) return;
    pending.focusTestId = controlTestId;
    if (pointerDownActive) {
      onPreload();
      return;
    }
    onMount();
  };

  const handleFocusOut = (event: Event) => {
    const related = (event as FocusEvent).relatedTarget as Node | null;
    const scopeEl = controlsEl ?? container;
    if (
      related &&
      typeof scopeEl.contains === 'function' &&
      !scopeEl.contains(related)
    ) {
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
    pending.focusTestId = 'business-listings-search-input';
  };

  const handleInputOrChange = (event: Event) => {
    const controlTestId = detectExplorerControlTestId(event.target);
    if (controlTestId !== 'business-listings-search-input') return;
    captureSearchInput(event.target);
    onMount();
  };

  const handleKeyDown = (event: Event) => {
    const controlTestId = detectExplorerControlTestId(event.target);
    if (!controlTestId) return;
    pending.focusTestId = controlTestId;
    onMount();
  };

  const handleSubmit = (event: Event) => {
    if (!isInsideExplorerControls(event.target)) return;
    if (typeof event.preventDefault === 'function') {
      event.preventDefault();
    }
    const searchInput =
      typeof container.querySelector === 'function'
        ? container.querySelector<HTMLInputElement>(
            '[data-testid="business-listings-search-input"]'
          )
        : null;
    if (searchInput && typeof searchInput.value === 'string') {
      pending.query = searchInput.value;
    }
    pending.submitSearch = true;
    onMount();
  };

  const handleClick = (event: Event) => {
    cancelPointerUpClearTimer();
    setPointerDown(false);
    const controlTestId = detectExplorerControlTestId(event.target);
    if (!controlTestId) return;

    pending.focusTestId = controlTestId;
    if (controlTestId.startsWith('business-listings-role-')) {
      pending.roleTestId = controlTestId;
    } else if (controlTestId.startsWith('business-listings-kind-')) {
      pending.kindTestId = controlTestId;
    } else if (controlTestId.startsWith('business-listings-sort-')) {
      pending.sortTestId = controlTestId;
    } else if (controlTestId === 'business-listings-search-submit') {
      const searchInput =
        typeof container.querySelector === 'function'
          ? container.querySelector<HTMLInputElement>(
              '[data-testid="business-listings-search-input"]'
            )
          : null;
      if (searchInput && typeof searchInput.value === 'string') {
        pending.query = searchInput.value;
      }
      pending.submitSearch = true;
    }
    onMount();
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

  let pointerEnterAttached = false;
  if (typeof pointerEnterTarget.addEventListener === 'function') {
    try {
      pointerEnterTarget.addEventListener('pointerenter', handlePointerEnter);
      pointerEnterAttached = true;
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
      pointerEnterAttached &&
      typeof pointerEnterTarget.removeEventListener === 'function'
    ) {
      try {
        pointerEnterTarget.removeEventListener(
          'pointerenter',
          handlePointerEnter
        );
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
  if (!testId || !EXPLORER_CONTROL_TESTID_RE.test(testId)) return null;
  if (typeof container.querySelector !== 'function') return null;
  return container.querySelector<T>(`[data-testid="${testId}"]`);
}

/**
 * Replays any facade interactions captured while `BusinessListingsExplorer`
 * was still loading (typed search query, clicked role/kind/sort button, form
 * submit, or lost focus) onto the newly committed interactive DOM. Returns a
 * cleanup function that cancels any scheduled deferred replay timers if the
 * container unmounts early.
 */
export function replayPendingExplorerInteraction(
  container: HTMLElement | null,
  pending: PendingExplorerInteraction
): () => void {
  const snapshot: PendingExplorerInteraction = { ...pending };
  pending.query = null;
  pending.selectionStart = null;
  pending.selectionEnd = null;
  pending.submitSearch = false;
  pending.roleTestId = null;
  pending.kindTestId = null;
  pending.sortTestId = null;
  pending.focusTestId = null;

  if (!container || container.isConnected === false) {
    return () => {};
  }

  const timers: ReturnType<typeof setTimeout>[] = [];
  let appliedQuery = false;

  if (snapshot.query !== null) {
    const searchInput = querySafeControl<HTMLInputElement>(
      container,
      'business-listings-search-input'
    );
    appliedQuery = applyNativeInputValue(searchInput, snapshot.query);
  }

  const clickQueue: string[] = [];
  if (snapshot.roleTestId) clickQueue.push(snapshot.roleTestId);
  if (snapshot.kindTestId) clickQueue.push(snapshot.kindTestId);
  if (snapshot.sortTestId) clickQueue.push(snapshot.sortTestId);
  if (snapshot.submitSearch) {
    clickQueue.push('business-listings-search-submit');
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
      const targetEl = querySafeControl<HTMLElement>(
        container,
        snapshot.focusTestId
      );
      if (targetEl && typeof targetEl.focus === 'function') {
        targetEl.focus();
        if (
          snapshot.focusTestId === 'business-listings-search-input' &&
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

function ExplorerMountCommitEffect({
  containerRef,
  pendingRef,
  replayCleanupRef,
  onBeforeReplay,
  onCommitted,
}: {
  readonly containerRef: React.RefObject<HTMLDivElement | null>;
  readonly pendingRef: React.RefObject<PendingExplorerInteraction>;
  readonly replayCleanupRef: React.RefObject<(() => void) | null>;
  readonly onBeforeReplay: () => void;
  readonly onCommitted: () => void;
}) {
  useEffect(() => {
    // Detach facade listeners BEFORE replaying synthetic input/click/focus
    // events so they never echo back into the facade observer.
    onBeforeReplay();
    const cancelDeferred = replayPendingExplorerInteraction(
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

export type LazyBusinessListingsExplorerProps = ComponentProps<
  typeof BusinessListingsExplorer
> & {
  readonly children?: ReactNode;
};

/**
 * Interaction-gated client `React.lazy` loader for `BusinessListingsExplorer`
 * (DOS/Rate#3967).
 *
 * The server renders an exact SSR-parity facade as `children` (100% of
 * default-sorted listing cards with crawlable `<IntentLink>` anchors, 5-star
 * buyer-before-expert ratings, explicit 56x56 thumbnails, `@media screen`
 * containment, and static search/role/kind/sort controls) while this thin
 * React-only wrapper defers the 1,908-line `BusinessListingsExplorer` client
 * bundle until the visitor interacts with explorer controls, lands on a URL
 * with active filter/sort query params (`q`, `role`, `kind`, `sort`), or
 * prints. Never calls `useSearchParams()` so `/businesses/[slug]` keeps ISR.
 */
export default function LazyBusinessListingsExplorer({
  children,
  ...explorerProps
}: LazyBusinessListingsExplorerProps) {
  const hasListings =
    Array.isArray(explorerProps.listings) && explorerProps.listings.length > 0;
  const [shouldMount, setShouldMount] = useState(false);
  const [hasCommitted, setHasCommitted] = useState(false);
  const containerRef = useRef<HTMLDivElement | null>(null);
  const isMountedRef = useRef(true);
  const pointerDownActiveRef = useRef(false);
  const deferredMountRef = useRef(false);
  const facadeCleanupRef = useRef<(() => void) | null>(null);
  const replayCleanupRef = useRef<(() => void) | null>(null);
  const pendingRef = useRef<PendingExplorerInteraction>(
    createEmptyPendingExplorerInteraction()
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
    void loadBusinessListingsExplorer()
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

  // Immediately hydrate when the landing URL already carries active explorer
  // filter/sort query params (`q`, `role`, `kind`, `sort`), without calling
  // `useSearchParams()` so `/businesses/[slug]` remains statically cached / ISR.
  useEffect(() => {
    if (!hasListings || shouldMount) return;
    let hasActiveParams = false;
    if (hasActiveExplorerSearchParams(explorerProps.initialSearch)) {
      hasActiveParams = true;
    } else if (typeof window !== 'undefined') {
      try {
        hasActiveParams = hasActiveExplorerSearchParams(window.location.search);
      } catch {
        hasActiveParams = false;
      }
    }
    if (hasActiveParams) {
      requestMount();
    }
  }, [
    hasListings,
    shouldMount,
    explorerProps.businessSlug,
    explorerProps.initialSearch,
    requestMount,
  ]);

  useEffect(() => {
    if (!hasListings || hasCommitted) return;
    const stop = observeExplorerFacadeInteraction(containerRef.current, {
      pending: pendingRef.current,
      onPreload: preloadBusinessListingsExplorer,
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
  }, [hasListings, hasCommitted, requestMount, handlePointerDownChange]);

  useEffect(() => {
    if (!hasListings || shouldMount) return;
    const stopPrint = observeBeforePrintMount(requestMount);
    const stopPopState = observePopStateMount(requestMount);
    return () => {
      stopPrint();
      stopPopState();
    };
  }, [hasListings, shouldMount, requestMount]);

  if (!hasListings) {
    return children ? (
      <div data-lazy-section="business-listings-explorer">{children}</div>
    ) : null;
  }

  const resolvedFallback = children ?? DEFAULT_EXPLORER_FALLBACK;

  return (
    <div ref={containerRef} data-lazy-section="business-listings-explorer">
      {shouldMount ? (
        <ExplorerErrorBoundary fallback={resolvedFallback}>
          <Suspense fallback={resolvedFallback}>
            <InnerBusinessListingsExplorer {...explorerProps} />
            <ExplorerMountCommitEffect
              containerRef={containerRef}
              pendingRef={pendingRef}
              replayCleanupRef={replayCleanupRef}
              onBeforeReplay={detachFacadeObserver}
              onCommitted={handleCommitted}
            />
          </Suspense>
        </ExplorerErrorBoundary>
      ) : (
        resolvedFallback
      )}
    </div>
  );
}
