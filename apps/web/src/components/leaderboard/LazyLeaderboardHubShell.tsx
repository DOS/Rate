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
import type LeaderboardHubShell from './LeaderboardHubShell';

const useIsomorphicLayoutEffect =
  typeof window !== 'undefined' ? useLayoutEffect : useEffect;

type LeaderboardHubShellModule = typeof import('./LeaderboardHubShell');

let hubShellModulePromise: Promise<LeaderboardHubShellModule> | null = null;

/**
 * Loads the deferred `LeaderboardHubShell` client chunk on demand while
 * allowing retry if a speculative preload fails due to a transient network
 * error (DOS/Rate#4054).
 */
function loadLeaderboardHubShell(): Promise<LeaderboardHubShellModule> {
  if (!hubShellModulePromise) {
    hubShellModulePromise = import('./LeaderboardHubShell').catch((err) => {
      hubShellModulePromise = null;
      InnerLeaderboardHubShell = React.lazy(loadLeaderboardHubShell);
      throw err;
    });
  }
  return hubShellModulePromise;
}

/**
 * Speculatively starts downloading the `LeaderboardHubShell` chunk without
 * unmounting the SSR facade mid-tap or mid-keystroke.
 */
export function preloadLeaderboardHubShell(): void {
  void loadLeaderboardHubShell().catch(() => {
    // Ignore speculative preload errors; mount path keeps SSR facade on failure.
  });
}

let InnerLeaderboardHubShell = React.lazy(loadLeaderboardHubShell);

const MAX_QUERY_LENGTH = 8_192;
const MAX_SEGMENT_INPUT_LEN = 64;
const MAX_BRAND_INPUT_LEN = 128;
const MAX_BRAND_SLUG_LEN = 64;
const MAX_CATEGORY_SLUG_LEN = 64;

const HAS_CONTROL_CHAR_RE = /\p{Cc}/u;
const HAS_LONE_SURROGATE_RE =
  /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;
const SLUG_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

const UNSAFE_KEYS: ReadonlySet<string> = new Set([
  '__proto__',
  'constructor',
  'prototype',
]);

const NON_DEFAULT_SEGMENTS: ReadonlySet<string> = new Set([
  'budget',
  'mid',
  'flagship',
  'under15m',
  '15to25m',
  'over25m',
]);

const DEFAULT_LEADERBOARD_HUB_FALLBACK = (
  <div
    className="min-h-[640px]"
    aria-busy="true"
    data-lazy-section="leaderboard-hub"
  />
);

export interface LeaderboardHubErrorBoundaryProps {
  readonly fallback: ReactNode;
  readonly children?: ReactNode;
}

interface LeaderboardHubErrorBoundaryState {
  readonly hasError: boolean;
}

/**
 * Keeps the server-rendered SSR facade visible if loading or rendering the
 * deferred `LeaderboardHubShell` chunk fails (e.g. offline or stale chunk 404).
 */
export class LeaderboardHubErrorBoundary extends Component<
  LeaderboardHubErrorBoundaryProps,
  LeaderboardHubErrorBoundaryState
> {
  state: LeaderboardHubErrorBoundaryState = { hasError: false };

  static getDerivedStateFromError(): LeaderboardHubErrorBoundaryState {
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

function hasNonEmptyParam(raw: unknown): boolean {
  return typeof raw === 'string' && raw.trim().length > 0;
}

function hasNonDefaultSegmentParam(raw: unknown): boolean {
  if (
    typeof raw !== 'string' ||
    raw.length > MAX_SEGMENT_INPUT_LEN ||
    HAS_CONTROL_CHAR_RE.test(raw) ||
    HAS_LONE_SURROGATE_RE.test(raw)
  ) {
    return false;
  }
  const cleaned = raw.trim().toLowerCase();
  if (!cleaned || UNSAFE_KEYS.has(cleaned)) return false;
  return NON_DEFAULT_SEGMENTS.has(cleaned);
}

function hasValidBrandParam(raw: unknown): boolean {
  if (
    typeof raw !== 'string' ||
    raw.length > MAX_BRAND_INPUT_LEN ||
    HAS_CONTROL_CHAR_RE.test(raw) ||
    HAS_LONE_SURROGATE_RE.test(raw)
  ) {
    return false;
  }
  const cleaned = raw.trim().toLowerCase();
  if (
    !cleaned ||
    cleaned.length > MAX_BRAND_SLUG_LEN ||
    cleaned === 'all' ||
    UNSAFE_KEYS.has(cleaned) ||
    !SLUG_RE.test(cleaned)
  ) {
    return false;
  }
  return true;
}

function hasLeaderboardIntentValues(
  cat: unknown,
  category: unknown,
  criterion: unknown,
  preset: unknown,
  persona: unknown,
  weights: unknown,
  segment: unknown,
  brand: unknown
): boolean {
  return (
    hasNonEmptyParam(cat) ||
    hasNonEmptyParam(category) ||
    hasNonEmptyParam(criterion) ||
    hasNonEmptyParam(preset) ||
    hasNonEmptyParam(persona) ||
    hasNonEmptyParam(weights) ||
    hasNonDefaultSegmentParam(segment) ||
    hasValidBrandParam(brand)
  );
}

/**
 * Pure zero-import check that determines whether a URL search string,
 * `URLSearchParams`, or plain params object carries leaderboard deep-link
 * state (`cat`, `category`, `criterion`, `preset`, `persona`, `weights`,
 * `segment`, `brand`) requiring immediate interactive hydration.
 *
 * Canonical `/leaderboard` visits and marketing params (`utm_*`, `ref`, etc.)
 * return `false` so initial loads ship 0 B of `LeaderboardHubShell` JS.
 */
export function hasLeaderboardUrlParams(input: unknown): boolean {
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
      return hasLeaderboardIntentValues(
        params.get('cat'),
        params.get('category'),
        params.get('criterion'),
        params.get('preset'),
        params.get('persona'),
        params.get('weights'),
        params.get('segment'),
        params.get('brand')
      );
    }

    if (
      typeof URLSearchParams === 'function' &&
      input instanceof URLSearchParams
    ) {
      return hasLeaderboardIntentValues(
        input.get('cat'),
        input.get('category'),
        input.get('criterion'),
        input.get('preset'),
        input.get('persona'),
        input.get('weights'),
        input.get('segment'),
        input.get('brand')
      );
    }

    if (typeof input === 'object') {
      return hasLeaderboardIntentValues(
        readSafeOwnProperty(input, 'cat'),
        readSafeOwnProperty(input, 'category'),
        readSafeOwnProperty(input, 'criterion'),
        readSafeOwnProperty(input, 'preset'),
        readSafeOwnProperty(input, 'persona'),
        readSafeOwnProperty(input, 'weights'),
        readSafeOwnProperty(input, 'segment'),
        readSafeOwnProperty(input, 'brand')
      );
    }
  } catch {
    return false;
  }

  return false;
}

/**
 * Checks whether caller-supplied initial props request non-default detail
 * state (e.g. `initialView="category"`, empty `hubPreviews`, or active
 * initial filters) requiring immediate hydration of `LeaderboardHubShell`.
 */
export function hasNonDefaultLeaderboardHubProps(props: {
  readonly initialView?: unknown;
  readonly hubPreviews?: unknown;
  readonly initialWeightMode?: unknown;
  readonly initialCustomWeights?: unknown;
  readonly initialShowWeightSliders?: unknown;
  readonly initialPriceSegment?: unknown;
  readonly initialBrand?: unknown;
}): boolean {
  if (props.initialView !== undefined && props.initialView !== 'hub') {
    return true;
  }
  if (!Array.isArray(props.hubPreviews) || props.hubPreviews.length === 0) {
    return true;
  }
  if (
    props.initialWeightMode !== undefined &&
    props.initialWeightMode !== 'default'
  ) {
    return true;
  }
  if (
    props.initialCustomWeights !== undefined &&
    props.initialCustomWeights !== null
  ) {
    return true;
  }
  if (props.initialShowWeightSliders === true) {
    return true;
  }
  if (
    props.initialPriceSegment !== undefined &&
    props.initialPriceSegment !== 'all'
  ) {
    return true;
  }
  if (
    typeof props.initialBrand === 'string' &&
    props.initialBrand.trim().length > 0 &&
    props.initialBrand.trim().toLowerCase() !== 'all'
  ) {
    return true;
  }
  return false;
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

/**
 * Triggers `onMount` if browser history navigation (`popstate`) introduces
 * active leaderboard URL query parameters while the facade is still mounted.
 */
export function observePopStateMount(onMount: () => void): () => void {
  if (
    typeof window === 'undefined' ||
    typeof window.addEventListener !== 'function'
  ) {
    return () => {};
  }

  const handlePopState = () => {
    if (hasLeaderboardUrlParams(readWindowSearch())) {
      onMount();
    }
  };

  let attached = false;
  try {
    window.addEventListener('popstate', handlePopState);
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
        window.removeEventListener('popstate', handlePopState);
      } catch {
        // Ignore cleanup errors.
      }
    }
  };
}

/**
 * Triggers `onMount` on `beforeprint` so printing upgrades cleanly to the full
 * interactive shell if needed.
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

export type LeaderboardHubFacadeControlDescriptor =
  | { readonly kind: 'search' }
  | { readonly kind: 'picker-trigger' }
  | { readonly kind: 'inline-hub' }
  | { readonly kind: 'show-all' }
  | { readonly kind: 'category-quick'; readonly slug: string }
  | { readonly kind: 'hub-open'; readonly slug: string };

export interface PendingLeaderboardHubInteraction {
  searchQuery: string | null;
  selectionStart: number | null;
  selectionEnd: number | null;
  openPicker: boolean;
  showAll: boolean;
  selectCategorySlug: string | null;
  selectCategorySource: 'quick' | 'card' | null;
  selectHub: boolean;
  focusControl: LeaderboardHubFacadeControlDescriptor | null;
}

export function createEmptyPendingLeaderboardHubInteraction(): PendingLeaderboardHubInteraction {
  return {
    searchQuery: null,
    selectionStart: null,
    selectionEnd: null,
    openPicker: false,
    showAll: false,
    selectCategorySlug: null,
    selectCategorySource: null,
    selectHub: false,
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

function parseSafeCategorySlug(raw: string | null): string | null {
  if (
    typeof raw !== 'string' ||
    raw.length === 0 ||
    raw.length > MAX_CATEGORY_SLUG_LEN ||
    !SLUG_RE.test(raw) ||
    UNSAFE_KEYS.has(raw)
  ) {
    return null;
  }
  return raw;
}

/**
 * Resolves an interactive control inside `LeaderboardHubSsrFacade` from an
 * event target. Returns `null` for navigation links (`<a href>`) and passive
 * card content so browsing or clicking product/compare links never loads
 * `LeaderboardHubShell`.
 */
export function detectLeaderboardHubFacadeControl(
  target: EventTarget | null
): LeaderboardHubFacadeControlDescriptor | null {
  const el = asElement(target);
  if (!el) return null;

  if (safeClosest(el, 'a[href]')) {
    return null;
  }

  const tagName =
    typeof el.tagName === 'string' ? el.tagName.toUpperCase() : '';

  const searchInput =
    tagName === 'INPUT' &&
    readAttr(el, 'data-testid') === 'leaderboard-hub-search'
      ? el
      : safeClosest(el, 'input[data-testid="leaderboard-hub-search"]');
  if (searchInput) {
    return { kind: 'search' };
  }

  const buttonEl = tagName === 'BUTTON' ? el : safeClosest(el, 'button');
  if (!buttonEl) return null;

  const testId = readAttr(buttonEl, 'data-testid');
  if (!testId) return null;

  if (testId === 'category-picker-trigger') {
    return { kind: 'picker-trigger' };
  }

  if (testId === 'category-picker-inline-hub') {
    return { kind: 'inline-hub' };
  }

  if (testId === 'leaderboard-hub-show-all-btn') {
    return { kind: 'show-all' };
  }

  if (testId.startsWith('category-quick-')) {
    const slug = parseSafeCategorySlug(testId.slice('category-quick-'.length));
    if (slug) {
      return { kind: 'category-quick', slug };
    }
  }

  if (testId.startsWith('hub-open-')) {
    const slug = parseSafeCategorySlug(testId.slice('hub-open-'.length));
    if (slug) {
      return { kind: 'hub-open', slug };
    }
  }

  return null;
}

export interface ObserveLeaderboardHubFacadeOptions {
  readonly pending: PendingLeaderboardHubInteraction;
  readonly onPreload: () => void;
  readonly onMount: () => void;
  readonly onPointerDownChange?: (active: boolean) => void;
}

/**
 * Listens for visitor interaction inside `LeaderboardHubSsrFacade`, preloads
 * on hover/focus of interactive controls, protects the `pointerdown ->
 * pointerup -> click` window from mid-tap unmount, skips `<a href>` links,
 * captures search/picker/category intent, and triggers lazy hydration.
 */
export function observeLeaderboardHubFacadeInteraction(
  container: HTMLElement | null,
  {
    pending,
    onPreload,
    onMount,
    onPointerDownChange,
  }: ObserveLeaderboardHubFacadeOptions
): () => void {
  if (!container || typeof container.addEventListener !== 'function') {
    return () => {};
  }

  let pointerDownActive = false;
  let spaceKeyDownActive = false;
  let activationInFlight = false;
  let pointerUpClearTimer: ReturnType<typeof setTimeout> | null = null;
  let spaceKeyUpClearTimer: ReturnType<typeof setTimeout> | null = null;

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

  const cancelSpaceKeyUpClearTimer = () => {
    if (spaceKeyUpClearTimer !== null) {
      clearTimeout(spaceKeyUpClearTimer);
      spaceKeyUpClearTimer = null;
    }
  };

  const syncActivationInFlight = () => {
    const next = pointerDownActive || spaceKeyDownActive;
    if (activationInFlight === next) return;
    activationInFlight = next;
    onPointerDownChange?.(next);
  };

  const resetActivationGuards = () => {
    cancelPointerUpClearTimer();
    cancelSpaceKeyUpClearTimer();
    pointerDownActive = false;
    spaceKeyDownActive = false;
    syncActivationInFlight();
  };

  const handlePointerUp = () => {
    if (!pointerDownActive) return;
    cancelPointerUpClearTimer();
    // Keep activation guard active across the synchronous pointerup -> click
    // window so a preloaded chunk never unmounts the facade before click fires.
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
    if (!spaceKeyDownActive) return;
    const key = (event as KeyboardEvent).key;
    if (typeof key === 'string' && key !== ' ' && key !== 'Spacebar') {
      return;
    }
    cancelSpaceKeyUpClearTimer();
    // Keep activation guard active across the synchronous keyup -> click
    // window on native <button> controls activated with Space.
    spaceKeyUpClearTimer = setTimeout(() => {
      spaceKeyUpClearTimer = null;
      spaceKeyDownActive = false;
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
        '[data-leaderboard-hub-facade="true"]'
      );
      if (!facadeRoot) {
        if (
          typeof container.getAttribute === 'function' &&
          container.getAttribute('data-leaderboard-hub-facade') === 'true'
        ) {
          return true;
        }
        return false;
      }
      if (typeof el.closest === 'function') {
        return el.closest('[data-leaderboard-hub-facade="true"]') !== null;
      }
    }
    return true;
  };

  const readFacadeSearchInput = (): HTMLInputElement | null => {
    if (typeof container.querySelector !== 'function') return null;
    return container.querySelector<HTMLInputElement>(
      'input[data-testid="leaderboard-hub-search"]'
    );
  };

  const clearNonSearchIntents = () => {
    pending.selectCategorySlug = null;
    pending.selectCategorySource = null;
    pending.openPicker = false;
    pending.showAll = false;
    pending.selectHub = false;
  };

  const captureSearchInput = (target: EventTarget | null) => {
    const input = target as HTMLInputElement | null;
    if (!input || typeof input.value !== 'string') return;
    pending.searchQuery = input.value;
    pending.selectionStart =
      typeof input.selectionStart === 'number' ? input.selectionStart : null;
    pending.selectionEnd =
      typeof input.selectionEnd === 'number' ? input.selectionEnd : null;
    clearNonSearchIntents();
    pending.focusControl = { kind: 'search' };
  };

  const handlePointerOver = (event: Event) => {
    const el = asElement(event.target);
    if (!isFacadeEvent(el)) return;
    const control = detectLeaderboardHubFacadeControl(el);
    if (!control) return;
    onPreload();
  };

  const handlePointerDown = (event: Event) => {
    const el = asElement(event.target);
    if (!isFacadeEvent(el)) return;
    const control = detectLeaderboardHubFacadeControl(el);
    if (!control) return;
    cancelPointerUpClearTimer();
    pointerDownActive = true;
    syncActivationInFlight();
    onPreload();
  };

  const handleFocusIn = (event: Event) => {
    const el = asElement(event.target);
    if (!isFacadeEvent(el)) return;
    const control = detectLeaderboardHubFacadeControl(el);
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
        detectLeaderboardHubFacadeControl(asElement(related)) === null;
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
    const control = detectLeaderboardHubFacadeControl(el);
    if (!control || control.kind !== 'search') return;
    captureSearchInput(event.target);
    onMount();
  };

  const handlePaste = (event: Event) => {
    const el = asElement(event.target);
    if (!isFacadeEvent(el)) return;
    const control = detectLeaderboardHubFacadeControl(el);
    if (!control || control.kind !== 'search') return;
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
      pending.searchQuery = nextValue;
      pending.selectionStart = nextCaret;
      pending.selectionEnd = nextCaret;
      clearNonSearchIntents();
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
    const control = detectLeaderboardHubFacadeControl(el);
    if (!control) return;
    if (control.kind !== 'search' && (key === ' ' || key === 'Spacebar')) {
      cancelSpaceKeyUpClearTimer();
      spaceKeyDownActive = true;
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
      const control = detectLeaderboardHubFacadeControl(el);
      if (!control) return;

      if (control.kind === 'hub-open' || control.kind === 'category-quick') {
        pending.selectCategorySlug = control.slug;
        pending.selectCategorySource =
          control.kind === 'hub-open' ? 'card' : 'quick';
        pending.openPicker = false;
        pending.showAll = false;
        pending.selectHub = false;
        pending.focusControl = null;
        shouldTriggerMount = true;
        return;
      }

      if (control.kind === 'picker-trigger') {
        pending.openPicker = true;
        pending.showAll = false;
        pending.selectCategorySlug = null;
        pending.selectCategorySource = null;
        pending.selectHub = false;
        pending.focusControl = control;
        shouldTriggerMount = true;
        return;
      }

      if (control.kind === 'show-all') {
        pending.showAll = true;
        pending.openPicker = false;
        pending.selectHub = false;
        pending.selectCategorySlug = null;
        pending.selectCategorySource = null;
        pending.searchQuery = null;
        pending.selectionStart = null;
        pending.selectionEnd = null;
        pending.focusControl = control;
        shouldTriggerMount = true;
        return;
      }

      if (control.kind === 'inline-hub') {
        pending.selectHub = true;
        pending.showAll = false;
        pending.searchQuery = null;
        pending.selectionStart = null;
        pending.selectionEnd = null;
        pending.selectCategorySlug = null;
        pending.selectCategorySource = null;
        pending.openPicker = false;
        pending.focusControl = control;
        shouldTriggerMount = true;
        return;
      }

      if (control.kind === 'search') {
        const input = readFacadeSearchInput();
        if (input && input.value.length > 0) {
          captureSearchInput(input);
        } else {
          clearNonSearchIntents();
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
      const activeControl = detectLeaderboardHubFacadeControl(activeEl);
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
          // Ignore window cleanup errors.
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
  control: LeaderboardHubFacadeControlDescriptor
): HTMLElement | null {
  if (typeof container.querySelector !== 'function') return null;

  if (control.kind === 'search') {
    return container.querySelector<HTMLInputElement>(
      'input[data-testid="leaderboard-hub-search"]'
    );
  }
  if (control.kind === 'picker-trigger') {
    return container.querySelector<HTMLElement>(
      'button[data-testid="category-picker-trigger"]'
    );
  }
  if (control.kind === 'inline-hub') {
    return container.querySelector<HTMLElement>(
      'button[data-testid="category-picker-inline-hub"]'
    );
  }
  if (control.kind === 'show-all') {
    return container.querySelector<HTMLElement>(
      'button[data-testid="leaderboard-hub-show-all-btn"]'
    );
  }
  if (control.kind === 'category-quick') {
    const slug = parseSafeCategorySlug(control.slug);
    if (!slug) return null;
    return container.querySelector<HTMLElement>(
      `button[data-testid="category-quick-${slug}"]`
    );
  }
  if (control.kind === 'hub-open') {
    const slug = parseSafeCategorySlug(control.slug);
    if (!slug) return null;
    return container.querySelector<HTMLElement>(
      `button[data-testid="hub-open-${slug}"]`
    );
  }
  return null;
}

/**
 * Replays facade interactions captured while `LeaderboardHubShell` was still
 * loading (typed/pasted search query, category picker open, quick category
 * selection, card View-full click, and focus/caret restoration) onto the newly
 * committed interactive DOM. Returns a cleanup cancelling pending timers.
 */
export function replayPendingLeaderboardHubInteraction(
  container: HTMLElement | null,
  pending: PendingLeaderboardHubInteraction
): () => void {
  const snapshot: PendingLeaderboardHubInteraction = { ...pending };
  Object.assign(pending, createEmptyPendingLeaderboardHubInteraction());

  if (!container || container.isConnected === false) {
    return () => {};
  }

  const timers: ReturnType<typeof setTimeout>[] = [];
  const actions: Array<() => void> = [];

  const targetSlug = parseSafeCategorySlug(snapshot.selectCategorySlug);
  if (targetSlug) {
    // Skip search filtering before clicking a category CTA so filtering never
    // hides the target card button prior to drill-down.
    const primarySelector =
      snapshot.selectCategorySource === 'quick'
        ? `button[data-testid="category-quick-${targetSlug}"]`
        : `button[data-testid="hub-open-${targetSlug}"]`;
    const fallbackSelector =
      snapshot.selectCategorySource === 'quick'
        ? `button[data-testid="hub-open-${targetSlug}"]`
        : `button[data-testid="category-quick-${targetSlug}"]`;

    actions.push(() => {
      if (typeof container.querySelector !== 'function') return;
      const target =
        container.querySelector(primarySelector) ??
        container.querySelector(fallbackSelector);
      clickElement(target);
    });
  } else {
    if (snapshot.selectHub) {
      actions.push(() => {
        if (typeof container.querySelector !== 'function') return;
        clickElement(
          container.querySelector(
            'button[data-testid="category-picker-inline-hub"]'
          )
        );
      });
    } else if (snapshot.showAll) {
      actions.push(() => {
        if (typeof container.querySelector !== 'function') return;
        clickElement(
          container.querySelector(
            'button[data-testid="leaderboard-hub-show-all-btn"]'
          )
        );
      });
    } else if (
      snapshot.searchQuery !== null &&
      typeof container.querySelector === 'function'
    ) {
      const searchInput = container.querySelector<HTMLInputElement>(
        'input[data-testid="leaderboard-hub-search"]'
      );
      applyNativeInputValue(searchInput, snapshot.searchQuery);
    }

    if (snapshot.openPicker) {
      actions.push(() => {
        if (typeof container.querySelector !== 'function') return;
        clickElement(
          container.querySelector(
            'button[data-testid="category-picker-trigger"]'
          )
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

  // Never override focus when drilling into a category or opening the picker,
  // because CategoryPickerPopover moves focus into its internal search input.
  if (
    !targetSlug &&
    !snapshot.openPicker &&
    snapshot.focusControl !== null &&
    typeof document !== 'undefined'
  ) {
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

function LeaderboardHubMountCommitEffect({
  containerRef,
  pendingRef,
  replayCleanupRef,
  onBeforeReplay,
  onCommitted,
}: {
  readonly containerRef: React.RefObject<HTMLDivElement | null>;
  readonly pendingRef: React.RefObject<PendingLeaderboardHubInteraction>;
  readonly replayCleanupRef: React.RefObject<(() => void) | null>;
  readonly onBeforeReplay: () => void;
  readonly onCommitted: () => void;
}) {
  useIsomorphicLayoutEffect(() => {
    // Detach facade listeners synchronously before paint so no live click or
    // replayed event echoes back into the facade observer.
    onBeforeReplay();
    const cancelDeferred = replayPendingLeaderboardHubInteraction(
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

export type LazyLeaderboardHubShellProps = ComponentProps<
  typeof LeaderboardHubShell
> & {
  readonly ssrFallback?: ReactNode;
  readonly children?: ReactNode;
};

/**
 * Interaction- and URL-gated client `React.lazy` loader for
 * `LeaderboardHubShell` on `/leaderboard` (DOS/Rate#4054).
 *
 * Keeps the server-rendered `LeaderboardHubSsrFacade` at initial load on
 * canonical `/leaderboard` visits (0 B eager JS for `LeaderboardHubShell` and
 * `CategoryPickerPopover`, 0.000 CLS), preloads on hover/focus of interactive
 * controls, and mounts on URL deep-link params, `popstate`, `beforeprint`, or
 * first user interaction with seamless pending replay.
 */
export function LazyLeaderboardHubShell({
  ssrFallback,
  children,
  ...hubProps
}: LazyLeaderboardHubShellProps) {
  const [shouldMount, setShouldMount] = useState(false);
  const [hasCommitted, setHasCommitted] = useState(false);
  const containerRef = useRef<HTMLDivElement | null>(null);
  const isMountedRef = useRef(true);
  const hasCommittedRef = useRef(false);
  const pointerDownActiveRef = useRef(false);
  const deferredMountRef = useRef(false);
  const facadeCleanupRef = useRef<(() => void) | null>(null);
  const replayCleanupRef = useRef<(() => void) | null>(null);
  const pendingRef = useRef<PendingLeaderboardHubInteraction>(
    createEmptyPendingLeaderboardHubInteraction()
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
    void loadLeaderboardHubShell()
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

  const hasNonDefaultInitial = hasNonDefaultLeaderboardHubProps(hubProps);

  // Immediately hydrate when `/leaderboard` loads with active query params or
  // non-default props so deep-links transition to detail view without a click.
  useEffect(() => {
    if (shouldMount) return;
    if (hasNonDefaultInitial || hasLeaderboardUrlParams(readWindowSearch())) {
      requestMount();
    }
  }, [shouldMount, hasNonDefaultInitial, requestMount]);

  // Upgrade on browser back/forward into deep-linked URLs and before print.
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
    const stop = observeLeaderboardHubFacadeInteraction(containerRef.current, {
      pending: pendingRef.current,
      onPreload: preloadLeaderboardHubShell,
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
    ssrFallback ?? children ?? DEFAULT_LEADERBOARD_HUB_FALLBACK;

  return (
    <div ref={containerRef} data-lazy-section="leaderboard-hub">
      {shouldMount ? (
        <LeaderboardHubErrorBoundary fallback={resolvedFallback}>
          <Suspense fallback={resolvedFallback}>
            <InnerLeaderboardHubShell {...hubProps} />
            <LeaderboardHubMountCommitEffect
              containerRef={containerRef}
              pendingRef={pendingRef}
              replayCleanupRef={replayCleanupRef}
              onBeforeReplay={detachFacadeObserver}
              onCommitted={handleCommitted}
            />
          </Suspense>
        </LeaderboardHubErrorBoundary>
      ) : (
        resolvedFallback
      )}
    </div>
  );
}

export default LazyLeaderboardHubShell;
