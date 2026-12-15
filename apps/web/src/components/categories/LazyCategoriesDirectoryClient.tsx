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
import type CategoriesDirectoryClient from './CategoriesDirectoryClient';

const useIsomorphicLayoutEffect =
  typeof window !== 'undefined' ? useLayoutEffect : useEffect;

type CategoriesDirectoryClientModule =
  typeof import('./CategoriesDirectoryClient');

let directoryModulePromise: Promise<CategoriesDirectoryClientModule> | null =
  null;

/**
 * Loads the deferred `CategoriesDirectoryClient` chunk on demand while
 * allowing retry if a speculative preload fails due to a transient network
 * error (DOS/Rate#4099).
 */
function loadCategoriesDirectoryClient(): Promise<CategoriesDirectoryClientModule> {
  if (!directoryModulePromise) {
    directoryModulePromise = import('./CategoriesDirectoryClient').catch(
      (err) => {
        directoryModulePromise = null;
        InnerCategoriesDirectoryClient = React.lazy(
          loadCategoriesDirectoryClient
        );
        throw err;
      }
    );
  }
  return directoryModulePromise;
}

/**
 * Speculatively starts downloading the `CategoriesDirectoryClient` chunk
 * without unmounting the SSR facade mid-tap or mid-keystroke.
 */
export function preloadCategoriesDirectoryClient(): void {
  void loadCategoriesDirectoryClient().catch(() => {
    // Ignore speculative preload errors; mount path keeps SSR facade on failure.
  });
}

let InnerCategoriesDirectoryClient = React.lazy(loadCategoriesDirectoryClient);

const MAX_QUERY_LENGTH = 16_384;
const DEFAULT_MAX_SEARCH_LENGTH = 120;
const MAX_GROUP_FILTER_LENGTH = 40;
const SAFE_GROUP_FILTER_RE = /^[a-zA-Z0-9]{1,40}$/;
const CATEGORIES_PATH_RE = /^(?:\/(vi|en|cs))?\/categories\/?$/i;

function sliceUtf16Safe(value: string, maxUnits: number): string {
  if (maxUnits <= 0 || value.length === 0) return '';
  if (value.length <= maxUnits) return value;
  const lastUnit = value.charCodeAt(maxUnits - 1);
  if (lastUnit >= 0xd800 && lastUnit <= 0xdbff) {
    return value.slice(0, maxUnits - 1);
  }
  return value.slice(0, maxUnits);
}

function readInputMaxLength(input: HTMLInputElement | null): number {
  const raw = input?.maxLength;
  return typeof raw === 'number' && Number.isFinite(raw) && raw > 0
    ? Math.trunc(raw)
    : DEFAULT_MAX_SEARCH_LENGTH;
}

const UNSAFE_KEYS: ReadonlySet<string> = new Set([
  '__proto__',
  'constructor',
  'prototype',
]);

const DEFAULT_CATEGORIES_FALLBACK = (
  <div
    className="mx-auto min-h-[640px] w-full max-w-[1320px] px-[12px] pt-[24px] sm:px-[16px]"
    aria-busy="true"
    data-lazy-section="categories-directory"
  />
);

export interface CategoriesDirectoryErrorBoundaryProps {
  readonly fallback: ReactNode;
  readonly children?: ReactNode;
}

interface CategoriesDirectoryErrorBoundaryState {
  readonly hasError: boolean;
}

/**
 * Keeps the server-rendered SSR facade visible if loading or rendering the
 * deferred `CategoriesDirectoryClient` chunk fails (e.g. offline or stale
 * chunk 404).
 */
export class CategoriesDirectoryErrorBoundary extends Component<
  CategoriesDirectoryErrorBoundaryProps,
  CategoriesDirectoryErrorBoundaryState
> {
  state: CategoriesDirectoryErrorBoundaryState = { hasError: false };

  static getDerivedStateFromError(): CategoriesDirectoryErrorBoundaryState {
    return { hasError: true };
  }

  override render() {
    if (this.state.hasError) {
      return this.props.fallback;
    }
    return this.props.children;
  }
}

function readSafeOwnProperty(obj: object, key: string): unknown {
  try {
    if (!Object.prototype.hasOwnProperty.call(obj, key)) {
      return undefined;
    }
    return (obj as Record<string, unknown>)[key];
  } catch {
    return undefined;
  }
}

function parseSafeGroupFilter(raw: unknown): string | null {
  if (
    typeof raw !== 'string' ||
    raw.length === 0 ||
    raw.length > MAX_GROUP_FILTER_LENGTH ||
    !SAFE_GROUP_FILTER_RE.test(raw) ||
    UNSAFE_KEYS.has(raw.toLowerCase())
  ) {
    return null;
  }
  return raw;
}

/**
 * Pure zero-import check determining whether a URL search string,
 * `URLSearchParams`, or plain params object carries `/categories` managed
 * query parameters (`group` or `q`) requiring immediate interactive hydration.
 *
 * Canonical `/categories` visits and unrelated marketing params (`utm_*`,
 * `ref`, etc.) return `false` so initial loads ship 0 B of explorer JS.
 */
export function hasCategoriesUrlParams(input: unknown): boolean {
  if (input === null || input === undefined) {
    return false;
  }

  try {
    if (typeof input === 'string') {
      const trimmed = input.trim();
      if (trimmed.length === 0) return false;
      const withoutQuestion = trimmed.startsWith('?')
        ? trimmed.slice(1)
        : trimmed;
      if (withoutQuestion.length === 0) return false;
      const bounded =
        withoutQuestion.length > MAX_QUERY_LENGTH
          ? withoutQuestion.slice(0, MAX_QUERY_LENGTH)
          : withoutQuestion;
      const params = new URLSearchParams(bounded);
      return params.has('group') || params.has('q');
    }

    if (
      typeof URLSearchParams === 'function' &&
      input instanceof URLSearchParams
    ) {
      return input.has('group') || input.has('q');
    }

    if (typeof input === 'object') {
      const group = readSafeOwnProperty(input, 'group');
      const q = readSafeOwnProperty(input, 'q');
      return (
        (typeof group === 'string' && group.trim().length > 0) ||
        (typeof q === 'string' && q.trim().length > 0)
      );
    }
  } catch {
    return false;
  }

  return false;
}

function readWindowPathname(): string {
  try {
    if (typeof window === 'undefined' || !window.location) return '';
    return typeof window.location.pathname === 'string'
      ? window.location.pathname
      : '';
  } catch {
    return '';
  }
}

function readWindowSearch(): string {
  try {
    if (typeof window === 'undefined' || !window.location) return '';
    return typeof window.location.search === 'string'
      ? window.location.search
      : '';
  } catch {
    return '';
  }
}

function isCurrentCategoriesUrlWithParams(): boolean {
  const pathname = readWindowPathname().trim();
  if (!pathname || !CATEGORIES_PATH_RE.test(pathname)) {
    return false;
  }
  return hasCategoriesUrlParams(readWindowSearch());
}

function isSameOriginCategoriesUrl(rawHref: string): boolean {
  if (!rawHref || rawHref.length > 2_048) return false;
  try {
    const origin =
      typeof window !== 'undefined' &&
      window.location &&
      typeof window.location.origin === 'string' &&
      /^https?:\/\/[^/\s]+$/i.test(window.location.origin)
        ? window.location.origin
        : 'https://rate.vn';
    const parsed = new URL(rawHref, origin);
    if (parsed.origin !== origin) return false;
    return (
      CATEGORIES_PATH_RE.test(parsed.pathname) &&
      hasCategoriesUrlParams(parsed.search)
    );
  } catch {
    return false;
  }
}

interface CategoriesNavigationLike {
  addEventListener: (type: 'currententrychange', listener: () => void) => void;
  removeEventListener: (
    type: 'currententrychange',
    listener: () => void
  ) => void;
}

/**
 * Triggers `onMount` if browser history navigation (`popstate`), Navigation
 * API `currententrychange`, or same-route `/categories?group=...` link clicks
 * introduce active `group`/`q` query parameters while the facade is mounted.
 */
export function observePopStateMount(onMount: () => void): () => void {
  if (
    typeof window === 'undefined' ||
    typeof window.addEventListener !== 'function'
  ) {
    return () => {};
  }

  const checkAndMount = () => {
    if (isCurrentCategoriesUrlWithParams()) {
      onMount();
    }
  };

  let attachedPopState = false;
  try {
    window.addEventListener('popstate', checkAndMount);
    attachedPopState = true;
  } catch {
    return () => {};
  }

  let navTarget: CategoriesNavigationLike | null = null;
  try {
    const candidate = (window as { navigation?: CategoriesNavigationLike })
      .navigation;
    if (
      candidate &&
      typeof candidate.addEventListener === 'function' &&
      typeof candidate.removeEventListener === 'function'
    ) {
      candidate.addEventListener('currententrychange', checkAndMount);
      navTarget = candidate;
    }
  } catch {
    navTarget = null;
  }

  const pendingTimers = new Set<ReturnType<typeof setTimeout>>();
  const clearPendingTimers = () => {
    for (const timer of pendingTimers) {
      clearTimeout(timer);
    }
    pendingTimers.clear();
  };

  let attachedDocClick = false;
  const handleDocumentClick = (event: Event) => {
    const el = asElement(event.target);
    const anchor = safeClosest(el, 'a[href]');
    const rawHref = readAttr(anchor, 'href');
    if (!rawHref || !isSameOriginCategoriesUrl(rawHref)) {
      return;
    }
    clearPendingTimers();
    for (const delayMs of [0, 60]) {
      const timer = setTimeout(() => {
        pendingTimers.delete(timer);
        if (isCurrentCategoriesUrlWithParams()) {
          clearPendingTimers();
          onMount();
        }
      }, delayMs);
      pendingTimers.add(timer);
    }
  };

  if (
    typeof document !== 'undefined' &&
    typeof document.addEventListener === 'function'
  ) {
    try {
      document.addEventListener('click', handleDocumentClick);
      attachedDocClick = true;
    } catch {
      attachedDocClick = false;
    }
  }

  return () => {
    clearPendingTimers();
    if (
      attachedPopState &&
      typeof window !== 'undefined' &&
      typeof window.removeEventListener === 'function'
    ) {
      try {
        window.removeEventListener('popstate', checkAndMount);
      } catch {
        // Ignore cleanup errors.
      }
    }
    if (navTarget) {
      try {
        navTarget.removeEventListener('currententrychange', checkAndMount);
      } catch {
        // Ignore cleanup errors.
      }
    }
    if (
      attachedDocClick &&
      typeof document !== 'undefined' &&
      typeof document.removeEventListener === 'function'
    ) {
      try {
        document.removeEventListener('click', handleDocumentClick);
      } catch {
        // Ignore cleanup errors.
      }
    }
  };
}

/**
 * Triggers `onMount` on `beforeprint` so printing upgrades cleanly to the full
 * interactive explorer if needed.
 */
export function observeBeforePrintMount(onMount: () => void): () => void {
  if (
    typeof window === 'undefined' ||
    typeof window.addEventListener !== 'function'
  ) {
    return () => {};
  }

  const handleBeforePrint = () => {
    onMount();
  };

  let attached = false;
  try {
    window.addEventListener('beforeprint', handleBeforePrint);
    attached = true;
  } catch {
    return () => {};
  }

  return () => {
    if (
      attached &&
      typeof window !== 'undefined' &&
      typeof window.removeEventListener === 'function'
    ) {
      try {
        window.removeEventListener('beforeprint', handleBeforePrint);
      } catch {
        // Ignore cleanup errors.
      }
    }
  };
}

export type CategoriesFacadeControlDescriptor =
  | { readonly kind: 'search' }
  | { readonly kind: 'group-filter'; readonly group: string }
  | { readonly kind: 'reset-filters' };

export interface PendingCategoriesInteraction {
  searchQuery: string | null;
  selectionStart: number | null;
  selectionEnd: number | null;
  selectGroup: string | null;
  resetFilters: boolean;
  focusControl: CategoriesFacadeControlDescriptor | null;
}

export function createEmptyPendingCategoriesInteraction(): PendingCategoriesInteraction {
  return {
    searchQuery: null,
    selectionStart: null,
    selectionEnd: null,
    selectGroup: null,
    resetFilters: false,
    focusControl: null,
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
 * Resolves an interactive control inside `CategoriesDirectorySsrFacade` from
 * an event target. Returns `null` for category navigation links (`<a href>`)
 * and passive card content so browsing or clicking category cards never loads
 * `CategoriesDirectoryClient`.
 */
export function detectCategoriesFacadeControl(
  target: EventTarget | null
): CategoriesFacadeControlDescriptor | null {
  const el = asElement(target);
  if (!el) return null;

  if (safeClosest(el, 'a[href]')) {
    return null;
  }

  const tagName =
    typeof el.tagName === 'string' ? el.tagName.toUpperCase() : '';

  const searchInput =
    tagName === 'INPUT' && readAttr(el, 'id') === 'categories-search-input'
      ? el
      : safeClosest(el, 'input[id="categories-search-input"]');
  if (searchInput) {
    return { kind: 'search' };
  }

  const buttonEl = tagName === 'BUTTON' ? el : safeClosest(el, 'button');
  if (!buttonEl) return null;

  const groupAttr = parseSafeGroupFilter(
    readAttr(buttonEl, 'data-group-filter')
  );
  if (groupAttr) {
    return { kind: 'group-filter', group: groupAttr };
  }

  if (readAttr(buttonEl, 'data-categories-reset') === 'true') {
    return { kind: 'reset-filters' };
  }

  return null;
}

export interface ObserveCategoriesFacadeOptions {
  readonly pending: PendingCategoriesInteraction;
  readonly onPreload: () => void;
  readonly onMount: () => void;
  readonly onPointerDownChange?: (active: boolean) => void;
}

/**
 * Listens for visitor interaction inside `CategoriesDirectorySsrFacade`,
 * preloads on hover/focus of interactive controls, protects the
 * `pointerdown -> pointerup -> click` and keyboard activation windows from
 * mid-tap unmount, skips `<a href>` links, captures search/group filter
 * intent, and triggers lazy hydration.
 */
export function observeCategoriesFacadeInteraction(
  container: HTMLElement | null,
  {
    pending,
    onPreload,
    onMount,
    onPointerDownChange,
  }: ObserveCategoriesFacadeOptions
): () => void {
  if (!container || typeof container.addEventListener !== 'function') {
    return () => {};
  }

  let pointerDownActive = false;
  let keyActivationActive = false;
  let activationInFlight = false;
  let pointerUpClearTimer: ReturnType<typeof setTimeout> | null = null;
  let keyActivationClearTimer: ReturnType<typeof setTimeout> | null = null;

  const NON_ACTIVATING_KEYS = new Set([
    'Tab',
    'Shift',
    'Control',
    'Alt',
    'Meta',
    'Escape',
    'CapsLock',
  ]);

  const cancelPointerUpClearTimer = () => {
    if (pointerUpClearTimer !== null) {
      clearTimeout(pointerUpClearTimer);
      pointerUpClearTimer = null;
    }
  };

  const cancelKeyActivationClearTimer = () => {
    if (keyActivationClearTimer !== null) {
      clearTimeout(keyActivationClearTimer);
      keyActivationClearTimer = null;
    }
  };

  const syncActivationInFlight = () => {
    const next = pointerDownActive || keyActivationActive;
    if (activationInFlight === next) return;
    activationInFlight = next;
    onPointerDownChange?.(next);
  };

  const resetActivationGuards = () => {
    cancelPointerUpClearTimer();
    cancelKeyActivationClearTimer();
    pointerDownActive = false;
    keyActivationActive = false;
    syncActivationInFlight();
  };

  const handlePointerUp = () => {
    if (!pointerDownActive) return;
    cancelPointerUpClearTimer();
    pointerUpClearTimer = setTimeout(() => {
      pointerUpClearTimer = null;
      pointerDownActive = false;
      syncActivationInFlight();
    }, 0);
  };

  const handlePointerCancel = () => {
    cancelPointerUpClearTimer();
    pointerDownActive = false;
    syncActivationInFlight();
  };

  const handleKeyUp = (event: Event) => {
    if (!keyActivationActive) return;
    const key = (event as KeyboardEvent).key;
    if (
      typeof key === 'string' &&
      key !== ' ' &&
      key !== 'Spacebar' &&
      key !== 'Enter'
    ) {
      return;
    }
    cancelKeyActivationClearTimer();
    keyActivationClearTimer = setTimeout(() => {
      keyActivationClearTimer = null;
      keyActivationActive = false;
      syncActivationInFlight();
    }, 0);
  };

  const handleWindowBlur = () => {
    resetActivationGuards();
  };

  const isFacadeEvent = (el: Element | null): boolean => {
    if (!el) return false;
    if (typeof container.querySelector === 'function') {
      const facadeRoot = container.querySelector(
        '[data-categories-directory-facade="true"]'
      );
      if (!facadeRoot) {
        if (
          typeof container.getAttribute === 'function' &&
          container.getAttribute('data-categories-directory-facade') === 'true'
        ) {
          return true;
        }
        return false;
      }
      if (typeof el.closest === 'function') {
        return el.closest('[data-categories-directory-facade="true"]') !== null;
      }
    }
    return true;
  };

  const readFacadeSearchInput = (): HTMLInputElement | null => {
    if (typeof container.querySelector !== 'function') return null;
    return container.querySelector<HTMLInputElement>(
      'input[id="categories-search-input"]'
    );
  };

  const captureSearchInput = (target: EventTarget | null) => {
    const input = target as HTMLInputElement | null;
    if (!input || typeof input.value !== 'string') return;
    const maxLen = readInputMaxLength(input);
    const bounded = sliceUtf16Safe(input.value, maxLen);
    pending.searchQuery = bounded;
    pending.selectionStart =
      typeof input.selectionStart === 'number'
        ? Math.min(Math.max(0, input.selectionStart), bounded.length)
        : null;
    pending.selectionEnd =
      typeof input.selectionEnd === 'number'
        ? Math.min(Math.max(0, input.selectionEnd), bounded.length)
        : null;
    pending.resetFilters = false;
    pending.focusControl = { kind: 'search' };
  };

  const handlePointerOver = (event: Event) => {
    const el = asElement(event.target);
    if (!isFacadeEvent(el)) return;
    const control = detectCategoriesFacadeControl(el);
    if (!control) return;
    onPreload();
  };

  const handlePointerDown = (event: Event) => {
    const el = asElement(event.target);
    if (!isFacadeEvent(el)) return;
    const control = detectCategoriesFacadeControl(el);
    if (!control) return;
    cancelPointerUpClearTimer();
    pointerDownActive = true;
    syncActivationInFlight();
    onPreload();
  };

  const handleFocusIn = (event: Event) => {
    const el = asElement(event.target);
    if (!isFacadeEvent(el)) return;
    const control = detectCategoriesFacadeControl(el);
    if (!control) return;
    onPreload();
    pending.focusControl = control;
    if (activationInFlight) {
      return;
    }
    onMount();
  };

  const handleFocusOut = (event: Event) => {
    const related = (event as FocusEvent).relatedTarget as Node | null;
    if (related) {
      const outsideContainer =
        typeof container.contains === 'function' &&
        !container.contains(related);
      const notFacadeControl =
        detectCategoriesFacadeControl(asElement(related)) === null;
      if (outsideContainer || notFacadeControl) {
        pending.focusControl = null;
      }
      return;
    }
    const target = event.target as Node | null;
    if (!target || target.isConnected !== false) {
      pending.focusControl = null;
    }
  };

  const handleInputOrChange = (event: Event) => {
    const el = asElement(event.target);
    if (!isFacadeEvent(el)) return;
    const control = detectCategoriesFacadeControl(el);
    if (!control || control.kind !== 'search') return;
    captureSearchInput(event.target);
    onMount();
  };

  const handlePaste = (event: Event) => {
    const el = asElement(event.target);
    if (!isFacadeEvent(el)) return;
    const control = detectCategoriesFacadeControl(el);
    if (!control || control.kind !== 'search') return;
    const input = event.target as HTMLInputElement | null;
    const clipboardData = (event as ClipboardEvent).clipboardData;
    const pastedText =
      clipboardData && typeof clipboardData.getData === 'function'
        ? clipboardData.getData('text') || clipboardData.getData('text/plain')
        : '';

    if (pastedText) {
      const maxLen = readInputMaxLength(input);
      const current =
        input && typeof input.value === 'string' ? input.value : '';
      const start =
        input && typeof input.selectionStart === 'number'
          ? Math.min(Math.max(0, input.selectionStart), current.length)
          : current.length;
      const end =
        input && typeof input.selectionEnd === 'number'
          ? Math.min(Math.max(start, input.selectionEnd), current.length)
          : start;
      const prefix = current.slice(0, start);
      const suffix = current.slice(end);
      const remainingBudget = Math.max(
        0,
        maxLen - prefix.length - suffix.length
      );
      const boundedPaste = sliceUtf16Safe(pastedText, remainingBudget);
      const nextValue = sliceUtf16Safe(prefix + boundedPaste + suffix, maxLen);
      const nextCaret = Math.min(
        prefix.length + boundedPaste.length,
        nextValue.length
      );
      pending.searchQuery = nextValue;
      pending.selectionStart = nextCaret;
      pending.selectionEnd = nextCaret;
      pending.resetFilters = false;
      pending.focusControl = { kind: 'search' };
    } else {
      captureSearchInput(event.target);
    }
    onMount();
  };

  const handleKeyDown = (event: Event) => {
    const key = (event as KeyboardEvent).key;
    if (typeof key === 'string' && NON_ACTIVATING_KEYS.has(key)) {
      return;
    }
    const el = asElement(event.target);
    if (!isFacadeEvent(el)) return;
    const control = detectCategoriesFacadeControl(el);
    if (!control) return;
    if (
      control.kind !== 'search' &&
      (key === ' ' || key === 'Spacebar' || key === 'Enter')
    ) {
      cancelKeyActivationClearTimer();
      keyActivationActive = true;
      syncActivationInFlight();
      onPreload();
    }
    pending.focusControl = control;
    onMount();
  };

  const handleClick = (event: Event) => {
    const el = asElement(event.target);
    let shouldTriggerMount = false;

    try {
      if (!isFacadeEvent(el)) return;
      const control = detectCategoriesFacadeControl(el);
      if (!control) return;

      if (control.kind === 'group-filter') {
        pending.selectGroup = control.group;
        pending.resetFilters = false;
        pending.focusControl = control;
        shouldTriggerMount = true;
        return;
      }

      if (control.kind === 'reset-filters') {
        pending.resetFilters = true;
        pending.searchQuery = null;
        pending.selectionStart = null;
        pending.selectionEnd = null;
        pending.selectGroup = null;
        pending.focusControl = null;
        shouldTriggerMount = true;
        return;
      }

      if (control.kind === 'search') {
        const input = readFacadeSearchInput();
        if (input && input.value.length > 0) {
          captureSearchInput(input);
        } else {
          pending.focusControl = control;
        }
        shouldTriggerMount = true;
      }
    } finally {
      resetActivationGuards();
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
    ['input', handleInputOrChange],
    ['change', handleInputOrChange],
    ['paste', handlePaste],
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
    ['keyup', handleKeyUp],
    ['blur', handleWindowBlur],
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

  // Catch-up for typing or focus on the SSR facade before React hydration.
  const preHydratedInput = readFacadeSearchInput();
  let needsImmediateMount = false;
  if (preHydratedInput && preHydratedInput.value.length > 0) {
    captureSearchInput(preHydratedInput);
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
      const activeControl = detectCategoriesFacadeControl(activeEl);
      if (activeControl) {
        pending.focusControl = activeControl;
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
    resetActivationGuards();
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
          // Ignore cleanup errors.
        }
      }
    }
  };
}

function applyNativeInputValue(
  input: HTMLInputElement | null,
  nextValue: string
): boolean {
  if (!input || input.value === nextValue) return false;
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

function clickElement(el: Element | null | undefined): void {
  if (!el) return;
  const clickable = el as HTMLElement;
  if (typeof clickable.click === 'function') {
    clickable.click();
  }
}

function queryLiveControlElement(
  container: HTMLElement,
  control: CategoriesFacadeControlDescriptor
): HTMLElement | null {
  if (typeof container.querySelector !== 'function') return null;

  if (control.kind === 'search') {
    return container.querySelector<HTMLInputElement>(
      'input[id="categories-search-input"]'
    );
  }
  if (control.kind === 'group-filter') {
    const safeGroup = parseSafeGroupFilter(control.group);
    if (!safeGroup) return null;
    return container.querySelector<HTMLElement>(
      `button[data-group-filter="${safeGroup}"]`
    );
  }
  if (control.kind === 'reset-filters') {
    return container.querySelector<HTMLElement>(
      'button[data-categories-reset="true"]'
    );
  }
  return null;
}

/**
 * Replays facade interactions captured while `CategoriesDirectoryClient` was
 * still loading (typed/pasted search query, macro-group filter pill click,
 * empty-state reset click, and focus/caret restoration) onto the newly
 * committed interactive DOM. Returns a cleanup cancelling pending timers.
 */
export function replayPendingCategoriesInteraction(
  container: HTMLElement | null,
  pending: PendingCategoriesInteraction
): () => void {
  const snapshot: PendingCategoriesInteraction = { ...pending };
  Object.assign(pending, createEmptyPendingCategoriesInteraction());

  if (!container || container.isConnected === false) {
    return () => {};
  }

  const timers: ReturnType<typeof setTimeout>[] = [];
  const actions: Array<() => void> = [];

  if (snapshot.resetFilters) {
    actions.push(() => {
      if (typeof container.querySelector !== 'function') return;
      clickElement(
        container.querySelector('button[data-categories-reset="true"]')
      );
    });
  } else {
    if (
      snapshot.searchQuery !== null &&
      typeof container.querySelector === 'function'
    ) {
      const searchInput = container.querySelector<HTMLInputElement>(
        'input[id="categories-search-input"]'
      );
      applyNativeInputValue(searchInput, snapshot.searchQuery);
    }

    const safeGroup = parseSafeGroupFilter(snapshot.selectGroup);
    if (safeGroup) {
      actions.push(() => {
        if (typeof container.querySelector !== 'function') return;
        clickElement(
          container.querySelector(`button[data-group-filter="${safeGroup}"]`)
        );
      });
    }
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

  if (snapshot.focusControl !== null && typeof document !== 'undefined') {
    const active = document.activeElement;
    const focusLost =
      !active ||
      active === document.body ||
      active === document.documentElement ||
      (active as Node).isConnected === false;

    if (focusLost) {
      const targetEl = queryLiveControlElement(
        container,
        snapshot.focusControl
      );
      if (targetEl && typeof targetEl.focus === 'function') {
        targetEl.focus();
        if (
          snapshot.focusControl.kind === 'search' &&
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

function CategoriesDirectoryMountCommitEffect({
  containerRef,
  pendingRef,
  replayCleanupRef,
  onBeforeReplay,
  onCommitted,
}: {
  readonly containerRef: React.RefObject<HTMLDivElement | null>;
  readonly pendingRef: React.RefObject<PendingCategoriesInteraction>;
  readonly replayCleanupRef: React.RefObject<(() => void) | null>;
  readonly onBeforeReplay: () => void;
  readonly onCommitted: () => void;
}) {
  useIsomorphicLayoutEffect(() => {
    // Detach facade listeners synchronously before paint so no live click or
    // replayed event echoes back into the facade observer.
    onBeforeReplay();
    const cancelDeferred = replayPendingCategoriesInteraction(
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

export type LazyCategoriesDirectoryClientProps = ComponentProps<
  typeof CategoriesDirectoryClient
> & {
  readonly ssrFallback?: ReactNode;
  readonly children?: ReactNode;
};

/**
 * Interaction- and URL-gated client `React.lazy` loader for
 * `CategoriesDirectoryClient` on `/categories` (DOS/Rate#4099).
 *
 * Keeps the server-rendered `CategoriesDirectorySsrFacade` at initial load on
 * canonical `/categories` visits (0 B eager explorer JS, 0.000 CLS), preloads
 * on hover/focus of interactive controls, and mounts on `?group=`/`?q=` URL
 * params, `popstate`/`currententrychange`, `beforeprint`, or first user
 * interaction with seamless pending replay and error-boundary fallback.
 */
export function LazyCategoriesDirectoryClient({
  ssrFallback,
  children,
  ...directoryProps
}: LazyCategoriesDirectoryClientProps) {
  const [shouldMount, setShouldMount] = useState(false);
  const [hasCommitted, setHasCommitted] = useState(false);
  const containerRef = useRef<HTMLDivElement | null>(null);
  const isMountedRef = useRef(true);
  const hasCommittedRef = useRef(false);
  const pointerDownActiveRef = useRef(false);
  const deferredMountRef = useRef(false);
  const facadeCleanupRef = useRef<(() => void) | null>(null);
  const replayCleanupRef = useRef<(() => void) | null>(null);
  const pendingRef = useRef<PendingCategoriesInteraction>(
    createEmptyPendingCategoriesInteraction()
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

  const requestMount = useCallback(() => {
    void loadCategoriesDirectoryClient()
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

  // Immediately hydrate when `/categories` loads with ?group= or ?q= params.
  useEffect(() => {
    if (shouldMount) return;
    if (isCurrentCategoriesUrlWithParams()) {
      requestMount();
    }
  }, [shouldMount, requestMount]);

  // Upgrade on browser back/forward or same-route mega-menu links into
  // ?group=/?q= URLs, and before print.
  useEffect(() => {
    if (shouldMount) return;
    const stopPopState = observePopStateMount(requestMount);
    const stopBeforePrint = observeBeforePrintMount(requestMount);
    return () => {
      stopPopState();
      stopBeforePrint();
    };
  }, [shouldMount, requestMount]);

  // Capture & replay facade interactions before the interactive chunk commits.
  useEffect(() => {
    if (hasCommitted || hasCommittedRef.current) return;
    const stop = observeCategoriesFacadeInteraction(containerRef.current, {
      pending: pendingRef.current,
      onPreload: preloadCategoriesDirectoryClient,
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

  const resolvedFallback =
    ssrFallback ?? children ?? DEFAULT_CATEGORIES_FALLBACK;

  return (
    <div ref={containerRef} data-lazy-section="categories-directory">
      {shouldMount ? (
        <CategoriesDirectoryErrorBoundary fallback={resolvedFallback}>
          <Suspense fallback={resolvedFallback}>
            <InnerCategoriesDirectoryClient {...directoryProps} />
            <CategoriesDirectoryMountCommitEffect
              containerRef={containerRef}
              pendingRef={pendingRef}
              replayCleanupRef={replayCleanupRef}
              onBeforeReplay={detachFacadeObserver}
              onCommitted={handleCommitted}
            />
          </Suspense>
        </CategoriesDirectoryErrorBoundary>
      ) : (
        resolvedFallback
      )}
    </div>
  );
}

export default LazyCategoriesDirectoryClient;
