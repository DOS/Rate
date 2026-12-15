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
import type CompareWorkspace from './CompareWorkspace';

const useIsomorphicLayoutEffect =
  typeof window !== 'undefined' ? useLayoutEffect : useEffect;

type CompareWorkspaceModule = typeof import('./CompareWorkspace');

let compareWorkspaceModulePromise: Promise<CompareWorkspaceModule> | null =
  null;
let loadedCompareWorkspace: CompareWorkspaceModule['default'] | null = null;

/**
 * Loads the deferred `CompareWorkspace` client chunk on demand while allowing
 * clean retry if a speculative preload fails due to a transient network error
 * (DOS/Rate#4072).
 */
function loadCompareWorkspace(): Promise<CompareWorkspaceModule> {
  if (!compareWorkspaceModulePromise) {
    compareWorkspaceModulePromise = import('./CompareWorkspace')
      .then((mod) => {
        loadedCompareWorkspace = mod.default;
        return mod;
      })
      .catch((err) => {
        compareWorkspaceModulePromise = null;
        loadedCompareWorkspace = null;
        InnerCompareWorkspace = React.lazy(loadCompareWorkspace);
        throw err;
      });
  }
  return compareWorkspaceModulePromise;
}

/**
 * Speculatively starts downloading the `CompareWorkspace` chunk without
 * unmounting the SSR facade mid-tap or mid-keystroke.
 */
export function preloadCompareWorkspace(): void {
  void loadCompareWorkspace().catch(() => {
    // Ignore speculative preload errors; mount path keeps SSR facade on failure.
  });
}

let InnerCompareWorkspace = React.lazy(loadCompareWorkspace);

const MAX_QUERY_LENGTH = 8_192;
const MAX_SLUG_LEN = 128;
const MAX_PARAM_LEN = 256;
const COMPARE_TRAY_STORAGE_KEY = 'rate_compare_tray_v1';
const MAX_COMPARE_TRAY_BYTES = 65_536;
const MAX_COMPARE_TRAY_SCAN_ITEMS = 16;

const HAS_CONTROL_CHAR_RE = /\p{Cc}/u;
const HAS_LONE_SURROGATE_RE =
  /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;
const SLUG_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const PRESET_ID_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/i;

const UNSAFE_KEYS: ReadonlySet<string> = new Set([
  '__proto__',
  'constructor',
  'prototype',
]);

const DEFAULT_COMPARE_HUB_FALLBACK = (
  <div
    className="min-h-[640px]"
    aria-busy="true"
    data-lazy-section="compare-hub"
  />
);

export interface CompareHubErrorBoundaryProps {
  readonly fallback: ReactNode;
  readonly children?: ReactNode;
}

interface CompareHubErrorBoundaryState {
  readonly hasError: boolean;
}

/**
 * Keeps the server-rendered SSR facade visible if loading or rendering the
 * deferred `CompareWorkspace` chunk fails (e.g. offline or stale chunk 404).
 */
export class CompareHubErrorBoundary extends Component<
  CompareHubErrorBoundaryProps,
  CompareHubErrorBoundaryState
> {
  state: CompareHubErrorBoundaryState = { hasError: false };

  static getDerivedStateFromError(): CompareHubErrorBoundaryState {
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
  if (UNSAFE_KEYS.has(key)) return undefined;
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
  if (
    typeof raw !== 'string' ||
    HAS_CONTROL_CHAR_RE.test(raw) ||
    HAS_LONE_SURROGATE_RE.test(raw)
  ) {
    return false;
  }
  return raw.trim().length > 0;
}

function hasTruthyEmptyParam(raw: unknown): boolean {
  if (
    typeof raw !== 'string' ||
    raw.length > MAX_PARAM_LEN ||
    HAS_CONTROL_CHAR_RE.test(raw) ||
    HAS_LONE_SURROGATE_RE.test(raw)
  ) {
    return false;
  }
  const cleaned = raw.trim().toLowerCase();
  return cleaned === '1' || cleaned === 'true';
}

function hasCompareIntentValues(
  slugs: unknown,
  cat: unknown,
  category: unknown,
  empty: unknown,
  preset: unknown,
  weights: unknown
): boolean {
  return (
    hasNonEmptyParam(slugs) ||
    hasNonEmptyParam(cat) ||
    hasNonEmptyParam(category) ||
    hasTruthyEmptyParam(empty) ||
    hasNonEmptyParam(preset) ||
    hasNonEmptyParam(weights)
  );
}

/**
 * Pure zero-import check that determines whether a URL search string,
 * `URLSearchParams`, or plain params object carries compare deep-link state
 * (`slugs`, `cat`, `category`, `empty`, `preset`, `weights`) requiring
 * immediate interactive hydration.
 *
 * Canonical `/compare` visits and marketing params (`utm_*`, `ref`, etc.)
 * return `false` so initial loads ship 0 B of `CompareWorkspace` JS.
 */
export function hasCompareHubUrlParams(input: unknown): boolean {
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
      return hasCompareIntentValues(
        params.get('slugs'),
        params.get('cat'),
        params.get('category'),
        params.get('empty'),
        params.get('preset'),
        params.get('weights')
      );
    }

    if (
      typeof URLSearchParams === 'function' &&
      input instanceof URLSearchParams
    ) {
      return hasCompareIntentValues(
        input.get('slugs'),
        input.get('cat'),
        input.get('category'),
        input.get('empty'),
        input.get('preset'),
        input.get('weights')
      );
    }

    if (typeof input === 'object') {
      return hasCompareIntentValues(
        readSafeOwnProperty(input, 'slugs'),
        readSafeOwnProperty(input, 'cat'),
        readSafeOwnProperty(input, 'category'),
        readSafeOwnProperty(input, 'empty'),
        readSafeOwnProperty(input, 'preset'),
        readSafeOwnProperty(input, 'weights')
      );
    }
  } catch {
    return false;
  }

  return false;
}

/**
 * Checks whether caller-supplied initial props represent explicit deep-link or
 * non-default compare state requiring immediate hydration of `CompareWorkspace`.
 *
 * `initialCategory` is intentionally omitted here: bare `/compare` may fall
 * back server-side to another populated category (`compare-selection.ts`), and
 * `CompareHubSsrFacade` already renders `initialCategory` with full SSR parity.
 * Explicit `?cat=` / `?category=` URL params are handled by
 * `hasCompareHubUrlParams`.
 */
export function hasNonDefaultCompareHubProps(props: {
  readonly hasExplicitSlugs?: unknown;
  readonly hasExplicitEmpty?: unknown;
  readonly layout?: unknown;
  readonly initialWeightMode?: unknown;
  readonly initialCategoryWeights?: unknown;
  readonly initialShowWeightSliders?: unknown;
}): boolean {
  if (props.hasExplicitSlugs === true) {
    return true;
  }
  if (props.hasExplicitEmpty === true) {
    return true;
  }
  if (props.layout !== undefined && props.layout !== 'compare') {
    return true;
  }
  if (
    props.initialWeightMode !== undefined &&
    props.initialWeightMode !== 'default'
  ) {
    return true;
  }
  if (
    props.initialCategoryWeights !== undefined &&
    props.initialCategoryWeights !== null
  ) {
    return true;
  }
  if (props.initialShowWeightSliders === true) {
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
 * Zero-import check for a persisted Compare Tray (`rate_compare_tray_v1`) in
 * `localStorage`. Returning visitors with saved tray items eagerly mount
 * `CompareWorkspace` on bare `/compare` so `resolveCompareTrayRestore` runs
 * identically to pre-code-split behavior; fresh visitors without a tray pay a
 * single `null` storage lookup and 0 B extra JS.
 */
export function hasSavedCompareTray(
  storage?: Pick<Storage, 'getItem'> | null
): boolean {
  try {
    const store =
      storage !== undefined
        ? storage
        : typeof window !== 'undefined'
          ? window.localStorage
          : null;
    if (!store || typeof store.getItem !== 'function') return false;
    const raw = store.getItem(COMPARE_TRAY_STORAGE_KEY);
    if (
      typeof raw !== 'string' ||
      raw.length === 0 ||
      raw.length > MAX_COMPARE_TRAY_BYTES
    ) {
      return false;
    }
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed) || parsed.length === 0) return false;
    const limit = Math.min(parsed.length, MAX_COMPARE_TRAY_SCAN_ITEMS);
    for (let i = 0; i < limit; i += 1) {
      const entry = parsed[i];
      if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
        continue;
      }
      const slug = readSafeOwnProperty(entry, 'slug');
      if (typeof slug === 'string' && slug.trim().length > 0) {
        return true;
      }
    }
    return false;
  } catch {
    return false;
  }
}

/**
 * Triggers `onMount` if browser history navigation (`popstate`) introduces
 * active compare URL query parameters while the facade is still mounted.
 */
export function observeComparePopStateMount(onMount: () => void): () => void {
  if (
    typeof window === 'undefined' ||
    typeof window.addEventListener !== 'function'
  ) {
    return () => {};
  }

  const handlePopState = () => {
    if (hasCompareHubUrlParams(readWindowSearch())) {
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
 * interactive comparison matrix.
 */
export function observeCompareBeforePrintMount(
  onMount: () => void
): () => void {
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

const STICKY_SCROLL_TRIGGER_BOTTOM_PX = 160;

/**
 * Upgrades to `CompareWorkspace` when the visitor scrolls down past the
 * comparison matrix header (`table thead`) so `CompareStickyHeader` can
 * activate cleanly without loading `CompareWorkspace` at `y = 0`.
 */
export function observeCompareScrollStickyMount(
  container: HTMLElement | null,
  onMount: () => void
): () => void {
  if (
    !container ||
    typeof window === 'undefined' ||
    typeof window.addEventListener !== 'function'
  ) {
    return () => {};
  }

  let triggered = false;
  const check = () => {
    if (triggered || container.isConnected === false) return;
    try {
      const scrollY =
        typeof window.scrollY === 'number' && Number.isFinite(window.scrollY)
          ? window.scrollY
          : 0;
      if (scrollY <= 0) return;
      if (typeof container.querySelector !== 'function') return;
      const thead = container.querySelector('table thead');
      if (!thead || typeof thead.getBoundingClientRect !== 'function') return;
      const rect = thead.getBoundingClientRect();
      if (
        rect &&
        typeof rect.bottom === 'number' &&
        Number.isFinite(rect.bottom) &&
        rect.bottom <= STICKY_SCROLL_TRIGGER_BOTTOM_PX
      ) {
        triggered = true;
        onMount();
      }
    } catch {
      // Ignore layout-read errors in non-standard environments.
    }
  };

  check();
  if (triggered) {
    return () => {};
  }

  let attached = false;
  try {
    window.addEventListener('scroll', check, { passive: true });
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
        window.removeEventListener('scroll', check);
      } catch {
        // Ignore cleanup errors.
      }
    }
  };
}

export type CompareHubFacadeControlDescriptor =
  | { readonly kind: 'search' }
  | { readonly kind: 'category-picker' }
  | {
      readonly kind: 'quick-category';
      readonly slug: string;
      readonly index: number;
    }
  | { readonly kind: 'add-product' }
  | { readonly kind: 'toggle-diff' }
  | { readonly kind: 'toggle-winners' }
  | { readonly kind: 'export-csv' }
  | { readonly kind: 'export-json' }
  | { readonly kind: 'empty-seed-top3' }
  | { readonly kind: 'spec-collapse' }
  | { readonly kind: 'weight-preset'; readonly presetId: string }
  | { readonly kind: 'weight-sliders' }
  | {
      readonly kind: 'replace-slot';
      readonly index: number;
      readonly ariaLabel: string;
      readonly surface: 'mobile' | 'desktop';
    }
  | {
      readonly kind: 'remove-product';
      readonly ariaLabel: string;
      readonly surface: 'mobile' | 'desktop';
    }
  | { readonly kind: 'quick-add'; readonly labelText: string }
  | { readonly kind: 'load-battle'; readonly index: number }
  | {
      readonly kind: 'toolbar-action';
      readonly action: string;
      readonly labelText: string;
    };

export interface PendingCompareHubInteraction {
  searchQuery: string | null;
  selectionStart: number | null;
  selectionEnd: number | null;
  diffOnlyChecked: boolean | null;
  highlightWinnersChecked: boolean | null;
  clickedControl: CompareHubFacadeControlDescriptor | null;
  focusControl: CompareHubFacadeControlDescriptor | null;
}

export function createEmptyPendingCompareHubInteraction(): PendingCompareHubInteraction {
  return {
    searchQuery: null,
    selectionStart: null,
    selectionEnd: null,
    diffOnlyChecked: null,
    highlightWinnersChecked: null,
    clickedControl: null,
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

function parseSafeSlug(raw: string | null): string | null {
  if (
    typeof raw !== 'string' ||
    raw.length === 0 ||
    raw.length > MAX_SLUG_LEN ||
    !SLUG_RE.test(raw) ||
    UNSAFE_KEYS.has(raw)
  ) {
    return null;
  }
  return raw;
}

function parseSafePresetId(raw: string | null): string | null {
  if (
    typeof raw !== 'string' ||
    raw.length === 0 ||
    !PRESET_ID_RE.test(raw) ||
    UNSAFE_KEYS.has(raw.toLowerCase())
  ) {
    return null;
  }
  return raw;
}

function parseNonNegativeIndex(raw: string | null): number {
  if (typeof raw !== 'string' || !/^\d+$/.test(raw)) return -1;
  const n = Number(raw);
  return Number.isSafeInteger(n) && n >= 0 ? n : -1;
}

function readTrimmedText(el: Element | null | undefined): string {
  if (!el || typeof el.textContent !== 'string') return '';
  return el.textContent.replace(/\s+/g, ' ').trim();
}

/**
 * Resolves an interactive control inside `CompareHubSsrFacade` from an event
 * target. Returns `null` for navigation links (`<a href>`) and passive content
 * so clicking product, 1v1 versus, or leaderboard links never hydrates
 * `CompareWorkspace`.
 */
export function detectCompareHubFacadeControl(
  target: EventTarget | null
): CompareHubFacadeControlDescriptor | null {
  const el = asElement(target);
  if (!el) return null;

  if (safeClosest(el, 'a[href]')) {
    return null;
  }

  const tagName =
    typeof el.tagName === 'string' ? el.tagName.toUpperCase() : '';

  if (
    (tagName === 'INPUT' &&
      readAttr(el, 'id') === 'compare-autocomplete-input') ||
    safeClosest(el, 'input#compare-autocomplete-input')
  ) {
    return { kind: 'search' };
  }

  if (
    (tagName === 'INPUT' && readAttr(el, 'id') === 'toggle-diff-only') ||
    (tagName === 'LABEL' && readAttr(el, 'for') === 'toggle-diff-only') ||
    safeClosest(el, 'label[for="toggle-diff-only"]')
  ) {
    return { kind: 'toggle-diff' };
  }

  if (
    (tagName === 'INPUT' &&
      readAttr(el, 'id') === 'toggle-highlight-winners') ||
    (tagName === 'LABEL' &&
      readAttr(el, 'for') === 'toggle-highlight-winners') ||
    safeClosest(el, 'label[for="toggle-highlight-winners"]')
  ) {
    return { kind: 'toggle-winners' };
  }

  const buttonEl = tagName === 'BUTTON' ? el : safeClosest(el, 'button');
  if (!buttonEl) return null;

  const testId = readAttr(buttonEl, 'data-testid');
  if (testId === 'compare-category-picker-btn') {
    return { kind: 'category-picker' };
  }
  if (testId === 'compare-add-product-btn') {
    return { kind: 'add-product' };
  }
  if (testId === 'compare-export-csv-btn') {
    return { kind: 'export-csv' };
  }
  if (testId === 'compare-export-json-btn') {
    return { kind: 'export-json' };
  }
  if (testId === 'compare-empty-seed-top3-btn') {
    return { kind: 'empty-seed-top3' };
  }
  if (testId === 'compare-spec-collapse-btn') {
    return { kind: 'spec-collapse' };
  }
  if (testId === 'compare-weights-toggle-sliders') {
    return { kind: 'weight-sliders' };
  }
  if (testId && testId.startsWith('compare-weights-preset-')) {
    const presetId = parseSafePresetId(
      testId.slice('compare-weights-preset-'.length)
    );
    if (presetId) {
      return { kind: 'weight-preset', presetId };
    }
  }

  const slotTrigger = readAttr(buttonEl, 'data-compare-slot-trigger');
  if (slotTrigger === 'add') {
    return { kind: 'add-product' };
  }
  if (slotTrigger === 'replace') {
    const isMobileCard =
      safeClosest(buttonEl, '[data-testid="compare-phone-cards"]') !== null;
    return {
      kind: 'replace-slot',
      index: parseNonNegativeIndex(
        readAttr(buttonEl, 'data-compare-replace-index')
      ),
      ariaLabel: readAttr(buttonEl, 'aria-label') ?? '',
      surface: isMobileCard ? 'mobile' : 'desktop',
    };
  }

  const quickCat = parseSafeSlug(readAttr(buttonEl, 'data-compare-quick-cat'));
  if (quickCat) {
    return {
      kind: 'quick-category',
      slug: quickCat,
      index: parseNonNegativeIndex(
        readAttr(buttonEl, 'data-compare-quick-cat-index')
      ),
    };
  }

  const removeSlug = readAttr(buttonEl, 'data-compare-remove-slug');
  if (removeSlug) {
    const isMobileCard =
      safeClosest(buttonEl, '[data-testid="compare-phone-cards"]') !== null;
    return {
      kind: 'remove-product',
      ariaLabel: readAttr(buttonEl, 'aria-label') ?? '',
      surface: isMobileCard ? 'mobile' : 'desktop',
    };
  }

  const quickAdd = readAttr(buttonEl, 'data-compare-quick-add');
  if (quickAdd) {
    return {
      kind: 'quick-add',
      labelText: readTrimmedText(buttonEl),
    };
  }

  const loadBattle = readAttr(buttonEl, 'data-compare-load-battle');
  if (loadBattle) {
    return {
      kind: 'load-battle',
      index: parseNonNegativeIndex(
        readAttr(buttonEl, 'data-compare-load-battle-index')
      ),
    };
  }

  const action = readAttr(buttonEl, 'data-compare-action');
  if (
    action === 'copy-link' ||
    action === 'copy-markdown' ||
    action === 'watch-all'
  ) {
    return {
      kind: 'toolbar-action',
      action,
      labelText: readTrimmedText(buttonEl),
    };
  }

  return null;
}

export interface ObserveCompareHubFacadeOptions {
  readonly pending: PendingCompareHubInteraction;
  readonly onPreload: () => void;
  readonly onMount: () => void;
  readonly onPointerDownChange?: (active: boolean) => void;
}

/**
 * Listens for visitor interaction inside `CompareHubSsrFacade`, preloads on
 * hover/focus of interactive controls, protects the `pointerdown -> pointerup
 * -> click` and Space `keydown -> keyup -> click` windows from mid-activation
 * unmount, skips `<a href>` links, captures pending intent, and triggers lazy
 * hydration.
 */
export function observeCompareHubFacadeInteraction(
  container: HTMLElement | null,
  {
    pending,
    onPreload,
    onMount,
    onPointerDownChange,
  }: ObserveCompareHubFacadeOptions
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
        '[data-compare-hub-facade="true"]'
      );
      if (!facadeRoot) {
        if (
          typeof container.getAttribute === 'function' &&
          container.getAttribute('data-compare-hub-facade') === 'true'
        ) {
          return true;
        }
        return false;
      }
      if (typeof el.closest === 'function') {
        return el.closest('[data-compare-hub-facade="true"]') !== null;
      }
    }
    return true;
  };

  const readFacadeSearchInput = (): HTMLInputElement | null => {
    if (typeof container.querySelector !== 'function') return null;
    return container.querySelector<HTMLInputElement>(
      'input#compare-autocomplete-input'
    );
  };

  const captureSearchInput = (target: EventTarget | null) => {
    const input = target as HTMLInputElement | null;
    if (!input || typeof input.value !== 'string') return;
    pending.searchQuery = input.value;
    pending.selectionStart =
      typeof input.selectionStart === 'number' ? input.selectionStart : null;
    pending.selectionEnd =
      typeof input.selectionEnd === 'number' ? input.selectionEnd : null;
    pending.clickedControl = null;
    pending.focusControl = { kind: 'search' };
  };

  const captureToggleState = (
    kind: 'toggle-diff' | 'toggle-winners',
    target: EventTarget | null
  ) => {
    const inputEl =
      (target as HTMLInputElement | null)?.tagName?.toUpperCase() === 'INPUT'
        ? (target as HTMLInputElement)
        : typeof container.querySelector === 'function'
          ? container.querySelector<HTMLInputElement>(
              kind === 'toggle-diff'
                ? 'input#toggle-diff-only'
                : 'input#toggle-highlight-winners'
            )
          : null;
    if (!inputEl || typeof inputEl.checked !== 'boolean') return;
    if (kind === 'toggle-diff') {
      pending.diffOnlyChecked = inputEl.checked;
    } else {
      pending.highlightWinnersChecked = inputEl.checked;
    }
    pending.focusControl = { kind };
  };

  const handlePointerOver = (event: Event) => {
    const el = asElement(event.target);
    if (!isFacadeEvent(el)) return;
    const control = detectCompareHubFacadeControl(el);
    if (!control) return;
    onPreload();
  };

  const handlePointerDown = (event: Event) => {
    const el = asElement(event.target);
    if (!isFacadeEvent(el)) return;
    const control = detectCompareHubFacadeControl(el);
    if (!control) return;
    cancelPointerUpClearTimer();
    pointerDownActive = true;
    syncActivationInFlight();
    onPreload();
  };

  const handleFocusIn = (event: Event) => {
    const el = asElement(event.target);
    if (!isFacadeEvent(el)) return;
    const control = detectCompareHubFacadeControl(el);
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
        detectCompareHubFacadeControl(asElement(related)) === null;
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
    const control = detectCompareHubFacadeControl(el);
    if (!control) return;
    if (control.kind === 'search') {
      captureSearchInput(event.target);
      onMount();
      return;
    }
    if (control.kind === 'toggle-diff' || control.kind === 'toggle-winners') {
      captureToggleState(control.kind, event.target);
      onMount();
    }
  };

  const handlePaste = (event: Event) => {
    const el = asElement(event.target);
    if (!isFacadeEvent(el)) return;
    const control = detectCompareHubFacadeControl(el);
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
      pending.clickedControl = null;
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
    const control = detectCompareHubFacadeControl(el);
    if (!control) return;
    const isSpaceKey = key === ' ' || key === 'Spacebar';
    const isEnterKey = key === 'Enter';
    if (control.kind !== 'search' && isSpaceKey) {
      cancelSpaceKeyUpClearTimer();
      spaceKeyDownActive = true;
      syncActivationInFlight();
      onPreload();
      pending.focusControl = control;
      return;
    }
    if (
      control.kind !== 'search' &&
      control.kind !== 'toggle-diff' &&
      control.kind !== 'toggle-winners' &&
      isEnterKey
    ) {
      pending.clickedControl = control;
      pending.focusControl =
        control.kind === 'category-picker' ||
        control.kind === 'add-product' ||
        control.kind === 'replace-slot' ||
        control.kind === 'weight-sliders'
          ? null
          : control;
      onMount();
      return;
    }
    pending.focusControl = control;
    onMount();
  };

  const handleClick = (event: Event) => {
    const el = asElement(event.target);
    let shouldTriggerMount = false;

    try {
      if (!isFacadeEvent(el)) return;
      const control = detectCompareHubFacadeControl(el);
      if (!control) return;

      if (control.kind === 'search') {
        const input = readFacadeSearchInput();
        if (input && input.value.length > 0) {
          captureSearchInput(input);
        } else {
          pending.clickedControl = null;
          pending.focusControl = control;
        }
        shouldTriggerMount = true;
        return;
      }

      if (control.kind === 'toggle-diff' || control.kind === 'toggle-winners') {
        captureToggleState(control.kind, event.target);
        shouldTriggerMount = true;
        return;
      }

      pending.clickedControl = control;
      pending.focusControl =
        control.kind === 'category-picker' ||
        control.kind === 'add-product' ||
        control.kind === 'replace-slot' ||
        control.kind === 'weight-sliders' ||
        control.kind === 'spec-collapse'
          ? null
          : control;
      shouldTriggerMount = true;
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

  // Catch-up for typing, toggle flips, or focus on the SSR facade before React hydration.
  const preHydratedInput = readFacadeSearchInput();
  let needsImmediateMount = false;
  if (preHydratedInput && preHydratedInput.value.length > 0) {
    captureSearchInput(preHydratedInput);
    needsImmediateMount = true;
  }
  if (typeof container.querySelector === 'function') {
    const preDiffCheckbox = container.querySelector<HTMLInputElement>(
      'input#toggle-diff-only'
    );
    if (preDiffCheckbox && preDiffCheckbox.checked === true) {
      pending.diffOnlyChecked = true;
      needsImmediateMount = true;
    }
    const preWinnersCheckbox = container.querySelector<HTMLInputElement>(
      'input#toggle-highlight-winners'
    );
    if (preWinnersCheckbox && preWinnersCheckbox.checked === false) {
      pending.highlightWinnersChecked = false;
      needsImmediateMount = true;
    }
  }
  if (typeof document !== 'undefined' && document.activeElement) {
    const activeEl = asElement(document.activeElement);
    if (
      activeEl &&
      typeof container.contains === 'function' &&
      container.contains(activeEl) &&
      isFacadeEvent(activeEl)
    ) {
      const activeControl = detectCompareHubFacadeControl(activeEl);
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

function focusWithoutScroll(el: HTMLElement): void {
  if (typeof el.focus !== 'function') return;
  try {
    el.focus({ preventScroll: true });
  } catch {
    try {
      el.focus();
    } catch {
      // Ignore focus errors in unsupported environments.
    }
  }
}

function findButtonByAriaLabel(
  container: HTMLElement,
  ariaLabel: string
): HTMLElement | null {
  if (!ariaLabel || typeof container.querySelectorAll !== 'function') {
    return null;
  }
  const buttons = container.querySelectorAll('button');
  for (let i = 0; i < buttons.length; i += 1) {
    const btn = buttons[i] as HTMLElement;
    if (readAttr(btn, 'aria-label') === ariaLabel) {
      return btn;
    }
  }
  return null;
}

function findButtonByExactText(
  container: HTMLElement,
  text: string
): HTMLElement | null {
  if (!text || typeof container.querySelectorAll !== 'function') {
    return null;
  }
  const buttons = container.querySelectorAll('button');
  for (let i = 0; i < buttons.length; i += 1) {
    const btn = buttons[i] as HTMLElement;
    if (readTrimmedText(btn) === text) {
      return btn;
    }
  }
  return null;
}

function queryLiveCompareControl(
  container: HTMLElement,
  control: CompareHubFacadeControlDescriptor
): HTMLElement | null {
  if (typeof container.querySelector !== 'function') return null;

  switch (control.kind) {
    case 'search':
      return container.querySelector<HTMLInputElement>(
        'input#compare-autocomplete-input'
      );
    case 'category-picker':
      return container.querySelector<HTMLElement>(
        'button[data-testid="compare-category-picker-btn"]'
      );
    case 'add-product':
      return container.querySelector<HTMLElement>(
        'button[data-testid="compare-add-product-btn"]'
      );
    case 'toggle-diff':
      return container.querySelector<HTMLElement>('input#toggle-diff-only');
    case 'toggle-winners':
      return container.querySelector<HTMLElement>(
        'input#toggle-highlight-winners'
      );
    case 'export-csv':
      return container.querySelector<HTMLElement>(
        'button[data-testid="compare-export-csv-btn"]'
      );
    case 'export-json':
      return container.querySelector<HTMLElement>(
        'button[data-testid="compare-export-json-btn"]'
      );
    case 'empty-seed-top3':
      return container.querySelector<HTMLElement>(
        'button[data-testid="compare-empty-seed-top3-btn"]'
      );
    case 'spec-collapse':
      return container.querySelector<HTMLElement>(
        'button[data-testid="compare-spec-collapse-btn"]'
      );
    case 'weight-sliders':
      return container.querySelector<HTMLElement>(
        'button[data-testid="compare-weights-toggle-sliders"]'
      );
    case 'weight-preset': {
      const safeId = parseSafePresetId(control.presetId);
      if (!safeId) return null;
      return container.querySelector<HTMLElement>(
        `button[data-testid="compare-weights-preset-${safeId}"]`
      );
    }
    case 'quick-category': {
      if (typeof container.querySelectorAll !== 'function') return null;
      const group = container.querySelector('[role="group"]');
      if (!group || typeof group.querySelectorAll !== 'function') return null;
      const btns = group.querySelectorAll('button');
      if (control.index >= 0 && control.index < btns.length) {
        return btns[control.index] as HTMLElement;
      }
      return null;
    }
    case 'replace-slot': {
      const scopeRoot =
        control.surface === 'mobile'
          ? container.querySelector<HTMLElement>(
              '[data-testid="compare-phone-cards"]'
            )
          : container.querySelector<HTMLElement>('table thead');
      const scopedByAria = scopeRoot
        ? findButtonByAriaLabel(scopeRoot, control.ariaLabel)
        : null;
      if (scopedByAria) return scopedByAria;
      if (scopeRoot && typeof scopeRoot.querySelectorAll === 'function') {
        const scopedBtns = scopeRoot.querySelectorAll(
          'button[data-compare-slot-trigger="replace"]'
        );
        if (control.index >= 0 && control.index < scopedBtns.length) {
          return scopedBtns[control.index] as HTMLElement;
        }
      }
      const byAria = findButtonByAriaLabel(container, control.ariaLabel);
      if (byAria) return byAria;
      if (typeof container.querySelectorAll !== 'function') return null;
      const btns = container.querySelectorAll(
        'button[data-compare-slot-trigger="replace"]'
      );
      if (control.index >= 0 && control.index < btns.length) {
        return btns[control.index] as HTMLElement;
      }
      return null;
    }
    case 'remove-product': {
      const scopeRoot =
        control.surface === 'mobile'
          ? container.querySelector<HTMLElement>(
              '[data-testid="compare-phone-cards"]'
            )
          : container.querySelector<HTMLElement>('table thead');
      const scopedByAria = scopeRoot
        ? findButtonByAriaLabel(scopeRoot, control.ariaLabel)
        : null;
      if (scopedByAria) return scopedByAria;
      return findButtonByAriaLabel(container, control.ariaLabel);
    }
    case 'quick-add':
      return findButtonByExactText(container, control.labelText);
    case 'load-battle': {
      if (typeof container.querySelectorAll !== 'function') return null;
      const links = container.querySelectorAll(
        'a[data-testid="popular-battle-1v1-link"]'
      );
      if (control.index >= 0 && control.index < links.length) {
        const card = safeClosest(links[control.index]!, 'div');
        const btn =
          card && typeof card.querySelector === 'function'
            ? card.querySelector<HTMLElement>('button')
            : null;
        if (btn) return btn;
      }
      return null;
    }
    case 'toolbar-action':
      return findButtonByExactText(container, control.labelText);
    default:
      return null;
  }
}

/**
 * Replays facade interactions captured while `CompareWorkspace` was still
 * loading (search query + caret, toggle switches, clicked buttons, and focus
 * restoration) onto the newly committed interactive DOM. Returns a cleanup
 * cancelling any pending replay timers.
 */
export function replayPendingCompareHubInteraction(
  container: HTMLElement | null,
  pending: PendingCompareHubInteraction
): () => void {
  const snapshot: PendingCompareHubInteraction = { ...pending };
  Object.assign(pending, createEmptyPendingCompareHubInteraction());

  if (!container || container.isConnected === false) {
    return () => {};
  }

  const timers: ReturnType<typeof setTimeout>[] = [];
  const actions: Array<() => void> = [];

  if (
    snapshot.searchQuery !== null &&
    typeof container.querySelector === 'function'
  ) {
    const searchInput = container.querySelector<HTMLInputElement>(
      'input#compare-autocomplete-input'
    );
    applyNativeInputValue(searchInput, snapshot.searchQuery);
  }

  if (snapshot.diffOnlyChecked !== null) {
    actions.push(() => {
      if (typeof container.querySelector !== 'function') return;
      const checkbox = container.querySelector<HTMLInputElement>(
        'input#toggle-diff-only'
      );
      if (checkbox && checkbox.checked !== snapshot.diffOnlyChecked) {
        clickElement(checkbox);
      }
    });
  }

  if (snapshot.highlightWinnersChecked !== null) {
    actions.push(() => {
      if (typeof container.querySelector !== 'function') return;
      const checkbox = container.querySelector<HTMLInputElement>(
        'input#toggle-highlight-winners'
      );
      if (checkbox && checkbox.checked !== snapshot.highlightWinnersChecked) {
        clickElement(checkbox);
      }
    });
  }

  if (snapshot.clickedControl) {
    const clicked = snapshot.clickedControl;
    actions.push(() => {
      clickElement(queryLiveCompareControl(container, clicked));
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

  if (snapshot.focusControl !== null && typeof document !== 'undefined') {
    const active = document.activeElement;
    const focusLost =
      !active ||
      active === document.body ||
      active === document.documentElement ||
      (active as Node).isConnected === false;

    if (focusLost) {
      const targetEl = queryLiveCompareControl(
        container,
        snapshot.focusControl
      );
      if (targetEl && typeof targetEl.focus === 'function') {
        focusWithoutScroll(targetEl);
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

function CompareHubMountCommitEffect({
  containerRef,
  pendingRef,
  replayCleanupRef,
  onBeforeReplay,
  onCommitted,
}: {
  readonly containerRef: React.RefObject<HTMLDivElement | null>;
  readonly pendingRef: React.RefObject<PendingCompareHubInteraction>;
  readonly replayCleanupRef: React.RefObject<(() => void) | null>;
  readonly onBeforeReplay: () => void;
  readonly onCommitted: () => void;
}) {
  useIsomorphicLayoutEffect(() => {
    onBeforeReplay();
    const cancelDeferred = replayPendingCompareHubInteraction(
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

export type LazyCompareHubWorkspaceProps = ComponentProps<
  typeof CompareWorkspace
> & {
  readonly ssrFallback?: ReactNode;
  readonly children?: ReactNode;
};

/**
 * Interaction- and URL-gated client `React.lazy` loader for `CompareWorkspace`
 * on `/compare` (DOS/Rate#4072).
 *
 * Keeps the server-rendered `CompareHubSsrFacade` at initial load on canonical
 * `/compare` visits (0 B eager `CompareWorkspace` JS, 0.000 CLS), preloads on
 * hover/focus of interactive controls, and mounts on URL deep-link params
 * (`slugs`, `cat`, `category`, `empty`, `preset`, `weights`), `popstate`,
 * `beforeprint`, or first visitor interaction with seamless pending replay.
 */
export function LazyCompareHubWorkspace({
  ssrFallback,
  children,
  ...workspaceProps
}: LazyCompareHubWorkspaceProps) {
  const hasNonDefaultInitial = hasNonDefaultCompareHubProps(workspaceProps);
  const canRestoreTray =
    workspaceProps.hasExplicitSlugs !== true &&
    workspaceProps.hasExplicitEmpty !== true;
  // Always keep SSR and initial hydration on `CompareHubSsrFacade` so React 19
  // never renders a client `React.lazy` inside `<Suspense fallback={ssrFallback}>`
  // during SSR (avoiding dual-DOM streaming/hydration overlap). Deep-link URLs
  // kick off chunk loading at module evaluation time and commit synchronously
  // in the layout effect as soon as the resolved module is ready.
  const [shouldMount, setShouldMount] = useState(false);
  const [hasCommitted, setHasCommitted] = useState(false);
  const containerRef = useRef<HTMLDivElement | null>(null);
  const isMountedRef = useRef(true);
  const hasCommittedRef = useRef(false);
  const pointerDownActiveRef = useRef(false);
  const deferredMountRef = useRef(false);
  const facadeCleanupRef = useRef<(() => void) | null>(null);
  const replayCleanupRef = useRef<(() => void) | null>(null);
  const pendingRef = useRef<PendingCompareHubInteraction>(
    createEmptyPendingCompareHubInteraction()
  );

  const detachFacadeObserver = useCallback(() => {
    const stop = facadeCleanupRef.current;
    facadeCleanupRef.current = null;
    stop?.();
  }, []);

  useIsomorphicLayoutEffect(() => {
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
    if (loadedCompareWorkspace) {
      setShouldMount(true);
      return;
    }
    startTransition(() => {
      setShouldMount(true);
    });
  }, []);

  const requestMount = useCallback(() => {
    void loadCompareWorkspace()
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

  // Immediately hydrate when `/compare` loads with active query params or a
  // saved localStorage Compare Tray so deep links and returning tray sessions
  // become interactive without a click.
  useIsomorphicLayoutEffect(() => {
    if (shouldMount) return;
    if (
      hasNonDefaultInitial ||
      hasCompareHubUrlParams(readWindowSearch()) ||
      (canRestoreTray && hasSavedCompareTray())
    ) {
      requestMount();
    }
  }, [shouldMount, hasNonDefaultInitial, canRestoreTray, requestMount]);

  // Upgrade on browser back/forward into deep-linked URLs, before print, and
  // when scrolling past the matrix header so CompareStickyHeader activates.
  useEffect(() => {
    if (shouldMount) return;
    const stopPopState = observeComparePopStateMount(requestMount);
    const stopBeforePrint = observeCompareBeforePrintMount(requestMount);
    const stopScrollSticky = observeCompareScrollStickyMount(
      containerRef.current,
      requestMount
    );
    return () => {
      stopPopState();
      stopBeforePrint();
      stopScrollSticky();
    };
  }, [shouldMount, requestMount]);

  // Capture & replay facade interactions before the interactive chunk commits.
  useEffect(() => {
    if (hasCommitted || hasCommittedRef.current) return;
    const stop = observeCompareHubFacadeInteraction(containerRef.current, {
      pending: pendingRef.current,
      onPreload: preloadCompareWorkspace,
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
    ssrFallback ?? children ?? DEFAULT_COMPARE_HUB_FALLBACK;
  const ResolvedWorkspace = loadedCompareWorkspace;

  return (
    <div ref={containerRef} data-lazy-section="compare-hub">
      {shouldMount ? (
        <CompareHubErrorBoundary fallback={resolvedFallback}>
          {ResolvedWorkspace ? (
            <>
              <ResolvedWorkspace {...workspaceProps} />
              <CompareHubMountCommitEffect
                containerRef={containerRef}
                pendingRef={pendingRef}
                replayCleanupRef={replayCleanupRef}
                onBeforeReplay={detachFacadeObserver}
                onCommitted={handleCommitted}
              />
            </>
          ) : (
            <Suspense fallback={resolvedFallback}>
              <InnerCompareWorkspace {...workspaceProps} />
              <CompareHubMountCommitEffect
                containerRef={containerRef}
                pendingRef={pendingRef}
                replayCleanupRef={replayCleanupRef}
                onBeforeReplay={detachFacadeObserver}
                onCommitted={handleCommitted}
              />
            </Suspense>
          )}
        </CompareHubErrorBoundary>
      ) : (
        resolvedFallback
      )}
    </div>
  );
}

// Start fetching the CompareWorkspace chunk during initial script evaluation
// when the browser lands on a deep-linked `/compare?...` URL so the chunk is
// ready before `window.onload` completes; canonical `/compare` stays at 0 B
// eager `CompareWorkspace` JS.
if (
  typeof window !== 'undefined' &&
  typeof document !== 'undefined' &&
  hasCompareHubUrlParams(readWindowSearch())
) {
  preloadCompareWorkspace();
}

export default LazyCompareHubWorkspace;
