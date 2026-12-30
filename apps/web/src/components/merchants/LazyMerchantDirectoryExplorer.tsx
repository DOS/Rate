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
import type MerchantDirectoryExplorer from './MerchantDirectoryExplorer';
import { isPlainRecord, safeIsArray } from '@/lib/client-guards';

type MerchantDirectoryExplorerModule =
  typeof import('./MerchantDirectoryExplorer');

let explorerModulePromise: Promise<MerchantDirectoryExplorerModule> | null =
  null;

/**
 * Loads the deferred `MerchantDirectoryExplorer` client chunk on demand while
 * allowing retry if a speculative preload fails due to a transient network error.
 */
function loadMerchantDirectoryExplorer(): Promise<MerchantDirectoryExplorerModule> {
  if (!explorerModulePromise) {
    explorerModulePromise = import('./MerchantDirectoryExplorer').catch(
      (err) => {
        explorerModulePromise = null;
        throw err;
      }
    );
  }
  return explorerModulePromise;
}

/**
 * Starts downloading the `MerchantDirectoryExplorer` chunk without unmounting
 * the SSR facade mid-tap on touch devices.
 */
export function preloadMerchantDirectoryExplorer(): void {
  void loadMerchantDirectoryExplorer().catch(() => {
    // Ignore speculative preload errors; mount path keeps SSR facade on failure.
  });
}

const InnerMerchantDirectoryExplorer = React.lazy(
  loadMerchantDirectoryExplorer
);

const DEFAULT_EXPLORER_FALLBACK = (
  <div
    className="min-h-[360px]"
    data-testid="merchant-directory-explorer"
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
 * `MerchantDirectoryExplorer` chunk fails (e.g. offline or stale chunk 404).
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
const SAFE_PLATFORM_FILTER_RE = /^(?=.*[a-z0-9])[a-z0-9_-]{1,40}$/;
const UNSAFE_PLATFORM_SENTINEL_RE =
  /^(?:0+|null|undefined|nan|infinity|-infinity|true|false|__proto__|constructor|prototype)$/i;
const POSITIVE_PAGE_RE = /^\d{1,6}$/;
const UNSAFE_KEYS: ReadonlySet<string> = new Set([
  '__proto__',
  'constructor',
  'prototype',
]);
const ACTIVE_SEARCH_PARAM_KEYS: ReadonlySet<string> = new Set([
  'q',
  'platform',
  'official',
  'officialOnly',
  'verifiedSafe',
  'verified_safe',
  'verifiedSafeOnly',
  'risk',
  'seeding',
  'sort',
  'page',
]);
const ALLOWED_RISK_TIERS: ReadonlySet<string> = new Set([
  'all',
  'safe',
  'moderate',
  'warning',
]);
const ALLOWED_SORT_OPTIONS: ReadonlySet<string> = new Set([
  'trust_desc',
  'products_desc',
  'seeding_asc',
  'followers_desc',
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

function isMerchantDirectoryParamActive(
  key: string,
  rawValue: string
): boolean {
  const cleaned = cleanParamValue(rawValue);
  if (!cleaned) return false;
  if (key === 'q') return true;
  const token = cleaned.toLowerCase();
  if (key === 'platform') {
    return (
      token !== 'all' &&
      SAFE_PLATFORM_FILTER_RE.test(token) &&
      !UNSAFE_PLATFORM_SENTINEL_RE.test(token)
    );
  }
  if (
    key === 'official' ||
    key === 'officialOnly' ||
    key === 'verifiedSafe' ||
    key === 'verified_safe' ||
    key === 'verifiedSafeOnly'
  ) {
    return token === 'true' || token === '1';
  }
  if (key === 'risk') {
    return token === 'safe' || token === 'moderate' || token === 'warning';
  }
  if (key === 'seeding') {
    return token === 'low' || token === 'elevated';
  }
  if (key === 'sort') {
    return (
      token === 'products_desc' ||
      token === 'seeding_asc' ||
      token === 'followers_desc'
    );
  }
  if (key === 'page') {
    return POSITIVE_PAGE_RE.test(token) && Number(token) > 1;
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

/**
 * Checks whether a query string, URLSearchParams, or search-param record
 * carries any active `/merchants` directory filter, sort, or pagination
 * parameter (`q`, `platform`, `official`, `sort`, `verifiedSafe`, `risk`,
 * `seeding`, `page`, plus legacy boolean aliases) using first-value-wins
 * semantics. Unrelated params (`utm_*`, `ref`, etc.) and explicit defaults
 * (`platform=all`, `sort=trust_desc`, `risk=all`, `seeding=all`, `page=1`,
 * empty `q=`) return `false` so clean visits never eagerly hydrate the bundle.
 */
export function hasActiveMerchantDirectorySearchParams(
  search: unknown
): boolean {
  if (search === null || search === undefined) return false;

  const seen = new Set<string>();
  const inspect = (key: string, value: string): boolean => {
    if (!ACTIVE_SEARCH_PARAM_KEYS.has(key)) {
      return false;
    }
    if (seen.has(key)) return false;
    seen.add(key);
    return isMerchantDirectoryParamActive(key, value);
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
          if (ACTIVE_SEARCH_PARAM_KEYS.has(key)) {
            if (rawValLen <= MAX_RAW_SEGMENT_VALUE_LENGTH) {
              const value = decodeQueryComponent(search.slice(valStart, end));
              if (inspect(key, value)) return true;
            } else if (key === 'q') {
              const clamped = decodeQueryComponent(
                search.slice(valStart, valStart + MAX_RAW_SEGMENT_VALUE_LENGTH)
              );
              if (inspect('q', clamped)) return true;
            } else {
              // Oversized enum/boolean param fails closed and blocks duplicate override.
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
    for (const key of ACTIVE_SEARCH_PARAM_KEYS) {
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

export type MerchantDirectoryControlDescriptor =
  | { readonly kind: 'search' }
  | { readonly kind: 'risk-select' }
  | { readonly kind: 'sort-select' }
  | { readonly kind: 'platform'; readonly index: number }
  | { readonly kind: 'official' }
  | { readonly kind: 'verified-safe' }
  | { readonly kind: 'seeding'; readonly index: number }
  | { readonly kind: 'risk-watchlist' }
  | { readonly kind: 'browse-all' };

export interface PendingMerchantDirectoryInteraction {
  query: string | null;
  selectionStart: number | null;
  selectionEnd: number | null;
  riskTier: string | null;
  sortBy: string | null;
  platformIndex: number | null;
  toggleOfficial: boolean;
  toggleVerifiedSafe: boolean;
  seedingIndex: number | null;
  toggleRiskWatchlist: boolean;
  browseAll: boolean;
  secondaryFiltersOpen: boolean;
  focusControl: MerchantDirectoryControlDescriptor | null;
}

export function createEmptyPendingMerchantDirectoryInteraction(): PendingMerchantDirectoryInteraction {
  return {
    query: null,
    selectionStart: null,
    selectionEnd: null,
    riskTier: null,
    sortBy: null,
    platformIndex: null,
    toggleOfficial: false,
    toggleVerifiedSafe: false,
    seedingIndex: null,
    toggleRiskWatchlist: false,
    browseAll: false,
    secondaryFiltersOpen: false,
    focusControl: null,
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
      active = hasActiveMerchantDirectorySearchParams(window.location?.search);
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

function parseNonNegativeIndex(raw: string | null): number | null {
  if (!raw || !/^\d{1,3}$/.test(raw)) return null;
  const parsed = Number(raw);
  return Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : null;
}

function resolveGroupAndButtonIndex(
  button: Element,
  container: HTMLElement | null
): {
  readonly groupKind: 'platform' | 'seeding';
  readonly index: number;
} | null {
  const directControl = readAttr(button, 'data-merchant-control');
  const directIdx = parseNonNegativeIndex(
    readAttr(button, 'data-merchant-control-index')
  );
  if (directControl === 'platform' && directIdx !== null) {
    return { groupKind: 'platform', index: directIdx };
  }
  if (directControl === 'seeding' && directIdx !== null) {
    return { groupKind: 'seeding', index: directIdx };
  }

  const group = safeClosest(button, '[role="group"]');
  if (!group) return null;

  let groupKind: 'platform' | 'seeding' | null = null;
  const groupControl = readAttr(group, 'data-merchant-control');
  if (groupControl === 'platform-group') {
    groupKind = 'platform';
  } else if (groupControl === 'seeding-group') {
    groupKind = 'seeding';
  } else if (container && typeof container.querySelectorAll === 'function') {
    const groups = Array.from(container.querySelectorAll('[role="group"]'));
    const groupPos = groups.indexOf(group);
    if (groupPos === 0) groupKind = 'platform';
    else if (groupPos === 1) groupKind = 'seeding';
  }
  if (!groupKind) return null;

  if (directIdx !== null) {
    return { groupKind, index: directIdx };
  }
  if (typeof group.querySelectorAll === 'function') {
    const buttons = Array.from<Element>(group.querySelectorAll('button'));
    const idx = buttons.indexOf(button);
    if (idx >= 0) {
      return { groupKind, index: idx };
    }
  }
  return null;
}

/**
 * Resolves an interactive `/merchants` directory control from an event target
 * (including nested icons/spans inside buttons). Returns `null` for merchant
 * card links, outbound storefront links, badges, and non-control regions so
 * normal card clicks never needlessly hydrate the explorer chunk.
 */
export function detectMerchantDirectoryControl(
  target: EventTarget | null,
  container: HTMLElement | null = null
): MerchantDirectoryControlDescriptor | null {
  if (!target || typeof target !== 'object') return null;
  const el = target as Element;

  const tagName =
    typeof el.tagName === 'string' ? el.tagName.toUpperCase() : '';
  const inputEl =
    tagName === 'INPUT' ? el : safeClosest(el, 'input[type="search"]');
  if (
    inputEl &&
    (readAttr(inputEl, 'type') === 'search' ||
      (inputEl as HTMLInputElement).type === 'search')
  ) {
    return { kind: 'search' };
  }

  const selectEl = tagName === 'SELECT' ? el : safeClosest(el, 'select');
  if (selectEl) {
    const controlHint = readAttr(selectEl, 'data-merchant-control');
    if (controlHint === 'risk-select') return { kind: 'risk-select' };
    if (controlHint === 'sort-select') return { kind: 'sort-select' };
    if (typeof selectEl.querySelector === 'function') {
      if (selectEl.querySelector('option[value="safe"]')) {
        return { kind: 'risk-select' };
      }
      if (selectEl.querySelector('option[value="trust_desc"]')) {
        return { kind: 'sort-select' };
      }
    }
    return null;
  }

  const buttonEl = tagName === 'BUTTON' ? el : safeClosest(el, 'button');
  if (!buttonEl) return null;

  const testId = readAttr(buttonEl, 'data-testid');
  if (testId === 'merchant-browse-all-btn') {
    return { kind: 'browse-all' };
  }
  if (testId === 'merchant-risk-watchlist-btn') {
    return { kind: 'risk-watchlist' };
  }
  if (testId === 'merchant-verified-safe-filter') {
    return { kind: 'verified-safe' };
  }

  const controlHint = readAttr(buttonEl, 'data-merchant-control');
  if (controlHint === 'official') {
    return { kind: 'official' };
  }
  const nextSibling = (buttonEl as HTMLElement).nextElementSibling;
  if (
    readAttr(nextSibling, 'data-testid') === 'merchant-verified-safe-filter'
  ) {
    return { kind: 'official' };
  }

  const groupMatch = resolveGroupAndButtonIndex(buttonEl, container);
  if (groupMatch) {
    return groupMatch.groupKind === 'platform'
      ? { kind: 'platform', index: groupMatch.index }
      : { kind: 'seeding', index: groupMatch.index };
  }

  return null;
}

function isSameControlDescriptor(
  a: MerchantDirectoryControlDescriptor | null,
  b: MerchantDirectoryControlDescriptor | null
): boolean {
  if (!a || !b || a.kind !== b.kind) return false;
  if (a.kind === 'platform' && b.kind === 'platform') {
    return a.index === b.index;
  }
  if (a.kind === 'seeding' && b.kind === 'seeding') {
    return a.index === b.index;
  }
  return true;
}

export interface MerchantDirectoryFacadeObserverOptions {
  readonly pending: PendingMerchantDirectoryInteraction;
  readonly onPreload: () => void;
  readonly onMount: () => void;
  readonly onPointerDownChange?: (active: boolean) => void;
}

/**
 * Attaches delegated DOM listeners to the SSR facade container until the lazy
 * `MerchantDirectoryExplorer` commits. Interactions are scoped strictly to
 * lookup search/filter/sort/watchlist/browse-all controls so hovering or
 * clicking merchant profile links never triggers unnecessary chunk loading.
 * Tracks active pointer presses so `focusin` or speculative preloads never
 * unmount a pressed button between `pointerdown` and `click`, and captures
 * in-flight input/paste/select/clicks/focus for seamless replay upon commit.
 */
export function observeMerchantDirectoryFacadeInteraction(
  container: HTMLElement | null,
  {
    pending,
    onPreload,
    onMount,
    onPointerDownChange,
  }: MerchantDirectoryFacadeObserverOptions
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
          '[data-merchant-directory-controls]'
        )
      : null;

  const handleControlsPointerEnter = () => {
    onPreload();
  };

  const handlePointerDown = (event: Event) => {
    const control = detectMerchantDirectoryControl(event.target, container);
    if (!control) return;
    cancelPointerUpClearTimer();
    setPointerDown(true);
    onPreload();
  };

  const captureSecondaryFiltersOpen = () => {
    if (typeof container.querySelector !== 'function') return;
    const details = container.querySelector<HTMLDetailsElement>(
      '[data-testid="merchant-secondary-filters"]'
    );
    if (details) {
      pending.secondaryFiltersOpen = details.open === true;
    }
  };

  const handleToggle = (event: Event) => {
    const target = event.target as HTMLElement | null;
    if (
      target &&
      readAttr(target, 'data-testid') === 'merchant-secondary-filters'
    ) {
      pending.secondaryFiltersOpen =
        (target as HTMLDetailsElement).open === true;
    }
  };

  const handleFocusIn = (event: Event) => {
    const control = detectMerchantDirectoryControl(event.target, container);
    if (!control) return;
    captureSecondaryFiltersOpen();
    pending.focusControl = control;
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
      pending.focusControl = null;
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
    pending.focusControl = { kind: 'search' };
  };

  const handleInputOrChange = (event: Event) => {
    const control = detectMerchantDirectoryControl(event.target, container);
    if (!control) return;
    if (control.kind === 'search') {
      captureSearchInput(event.target);
      onMount();
      return;
    }
    if (control.kind === 'risk-select') {
      const select = event.target as HTMLSelectElement | null;
      if (
        select &&
        typeof select.value === 'string' &&
        ALLOWED_RISK_TIERS.has(select.value)
      ) {
        pending.riskTier = select.value;
        pending.focusControl = control;
        onMount();
      }
      return;
    }
    if (control.kind === 'sort-select') {
      const select = event.target as HTMLSelectElement | null;
      if (
        select &&
        typeof select.value === 'string' &&
        ALLOWED_SORT_OPTIONS.has(select.value)
      ) {
        pending.sortBy = select.value;
        pending.focusControl = control;
        onMount();
      }
    }
  };

  const handlePaste = (event: Event) => {
    const control = detectMerchantDirectoryControl(event.target, container);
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
      pending.query = nextValue;
      pending.selectionStart = nextCaret;
      pending.selectionEnd = nextCaret;
    } else {
      captureSearchInput(event.target);
    }
    pending.focusControl = { kind: 'search' };
    onMount();
  };

  const handleKeyDown = (event: Event) => {
    const control = detectMerchantDirectoryControl(event.target, container);
    if (!control) return;
    captureSecondaryFiltersOpen();
    pending.focusControl = control;
    if (control.kind === 'risk-select' || control.kind === 'sort-select') {
      // Avoid swapping the DOM while a native <select> popup is open;
      // handleInputOrChange captures the chosen option and mounts cleanly.
      onPreload();
      return;
    }
    onMount();
  };

  const handleClick = (event: Event) => {
    cancelPointerUpClearTimer();
    const control = detectMerchantDirectoryControl(event.target, container);
    if (!control) {
      setPointerDown(false);
      return;
    }
    captureSecondaryFiltersOpen();
    if (control.kind === 'risk-select' || control.kind === 'sort-select') {
      // Keep the native <select> dropdown open while the visitor chooses an
      // option; handleInputOrChange captures the new value and mounts.
      pending.focusControl = control;
      setPointerDown(false);
      onPreload();
      return;
    }

    pending.focusControl = control;
    if (control.kind === 'platform') {
      pending.platformIndex = control.index;
    } else if (control.kind === 'official') {
      pending.toggleOfficial = !pending.toggleOfficial;
    } else if (control.kind === 'verified-safe') {
      pending.toggleVerifiedSafe = !pending.toggleVerifiedSafe;
    } else if (control.kind === 'seeding') {
      pending.seedingIndex = control.index;
    } else if (control.kind === 'risk-watchlist') {
      pending.toggleRiskWatchlist = !pending.toggleRiskWatchlist;
    } else if (control.kind === 'browse-all') {
      pending.browseAll = true;
    }
    setPointerDown(false);
    onMount();
  };

  const containerListeners: ReadonlyArray<readonly [string, EventListener]> = [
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

  let toggleAttached = false;
  try {
    container.addEventListener('toggle', handleToggle, true);
    toggleAttached = true;
  } catch {
    // Ignore attachment errors in non-standard environments.
  }

  let controlsPointerEnterAttached = false;
  if (controlsEl && typeof controlsEl.addEventListener === 'function') {
    try {
      controlsEl.addEventListener('pointerenter', handleControlsPointerEnter);
      controlsPointerEnterAttached = true;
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
      if (toggleAttached) {
        try {
          container.removeEventListener('toggle', handleToggle, true);
        } catch {
          // Ignore cleanup errors in non-standard environments.
        }
      }
    }
    if (
      controlsPointerEnterAttached &&
      controlsEl &&
      typeof controlsEl.removeEventListener === 'function'
    ) {
      try {
        controlsEl.removeEventListener(
          'pointerenter',
          handleControlsPointerEnter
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

function applyNativeSelectValue(
  select: HTMLSelectElement | null,
  nextValue: string
): boolean {
  if (!select) return false;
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

function queryControlElement(
  container: HTMLElement,
  control: MerchantDirectoryControlDescriptor
): HTMLElement | null {
  if (typeof container.querySelector !== 'function') return null;

  if (control.kind === 'search') {
    return container.querySelector<HTMLInputElement>('input[type="search"]');
  }
  if (control.kind === 'browse-all') {
    return container.querySelector<HTMLElement>(
      '[data-testid="merchant-browse-all-btn"]'
    );
  }
  if (control.kind === 'risk-watchlist') {
    return container.querySelector<HTMLElement>(
      '[data-testid="merchant-risk-watchlist-btn"]'
    );
  }
  if (control.kind === 'verified-safe') {
    return container.querySelector<HTMLElement>(
      '[data-testid="merchant-verified-safe-filter"]'
    );
  }
  if (control.kind === 'official') {
    const verifiedBtn = container.querySelector<HTMLElement>(
      '[data-testid="merchant-verified-safe-filter"]'
    );
    const sibling = verifiedBtn?.previousElementSibling;
    if (sibling && sibling.tagName?.toUpperCase() === 'BUTTON') {
      return sibling as HTMLElement;
    }
    return container.querySelector<HTMLElement>(
      'button[data-merchant-control="official"]'
    );
  }
  if (control.kind === 'risk-select' || control.kind === 'sort-select') {
    if (typeof container.querySelectorAll !== 'function') return null;
    const selects = Array.from(
      container.querySelectorAll<HTMLSelectElement>('select')
    );
    for (const sel of selects) {
      if (typeof sel.querySelector === 'function') {
        if (
          control.kind === 'risk-select' &&
          sel.querySelector('option[value="safe"]')
        ) {
          return sel;
        }
        if (
          control.kind === 'sort-select' &&
          sel.querySelector('option[value="trust_desc"]')
        ) {
          return sel;
        }
      }
    }
    return control.kind === 'risk-select'
      ? (selects[0] ?? null)
      : (selects[1] ?? null);
  }
  if (control.kind === 'platform' || control.kind === 'seeding') {
    if (typeof container.querySelectorAll !== 'function') return null;
    const groups = Array.from(
      container.querySelectorAll<HTMLElement>('[role="group"]')
    );
    const group = control.kind === 'platform' ? groups[0] : groups[1];
    if (!group || typeof group.querySelectorAll !== 'function') return null;
    const buttons = Array.from(group.querySelectorAll<HTMLElement>('button'));
    return buttons[control.index] ?? null;
  }
  return null;
}

/**
 * Replays any facade interactions captured while `MerchantDirectoryExplorer`
 * was still loading (typed or pasted search query, risk/sort select change,
 * clicked platform/official/verified-safe/seeding/watchlist/browse-all button,
 * or lost focus) onto the newly committed interactive DOM. Returns a cleanup
 * function that cancels any scheduled deferred replay timers if the container
 * unmounts early.
 */
export function replayPendingMerchantDirectoryInteraction(
  container: HTMLElement | null,
  pending: PendingMerchantDirectoryInteraction
): () => void {
  const snapshot: PendingMerchantDirectoryInteraction = { ...pending };
  pending.query = null;
  pending.selectionStart = null;
  pending.selectionEnd = null;
  pending.riskTier = null;
  pending.sortBy = null;
  pending.platformIndex = null;
  pending.toggleOfficial = false;
  pending.toggleVerifiedSafe = false;
  pending.seedingIndex = null;
  pending.toggleRiskWatchlist = false;
  pending.browseAll = false;
  pending.secondaryFiltersOpen = false;
  pending.focusControl = null;

  if (!container || container.isConnected === false) {
    return () => {};
  }

  if (
    snapshot.secondaryFiltersOpen &&
    typeof container.querySelector === 'function'
  ) {
    const details = container.querySelector<HTMLDetailsElement>(
      '[data-testid="merchant-secondary-filters"]'
    );
    if (details) {
      details.open = true;
    }
  }

  const timers: ReturnType<typeof setTimeout>[] = [];
  let appliedField = false;

  if (snapshot.query !== null) {
    const searchInput = queryControlElement(container, {
      kind: 'search',
    }) as HTMLInputElement | null;
    if (applyNativeInputValue(searchInput, snapshot.query)) {
      appliedField = true;
    }
  }

  if (snapshot.riskTier !== null && ALLOWED_RISK_TIERS.has(snapshot.riskTier)) {
    const riskSelect = queryControlElement(container, {
      kind: 'risk-select',
    }) as HTMLSelectElement | null;
    if (applyNativeSelectValue(riskSelect, snapshot.riskTier)) {
      appliedField = true;
    }
  }

  if (snapshot.sortBy !== null && ALLOWED_SORT_OPTIONS.has(snapshot.sortBy)) {
    const sortSelect = queryControlElement(container, {
      kind: 'sort-select',
    }) as HTMLSelectElement | null;
    if (applyNativeSelectValue(sortSelect, snapshot.sortBy)) {
      appliedField = true;
    }
  }

  const clickQueue: MerchantDirectoryControlDescriptor[] = [];
  if (snapshot.platformIndex !== null) {
    clickQueue.push({ kind: 'platform', index: snapshot.platformIndex });
  }
  if (snapshot.toggleOfficial) {
    clickQueue.push({ kind: 'official' });
  }
  if (snapshot.toggleVerifiedSafe) {
    clickQueue.push({ kind: 'verified-safe' });
  }
  if (snapshot.seedingIndex !== null) {
    clickQueue.push({ kind: 'seeding', index: snapshot.seedingIndex });
  }
  if (snapshot.toggleRiskWatchlist) {
    clickQueue.push({ kind: 'risk-watchlist' });
  }
  if (snapshot.browseAll) {
    clickQueue.push({ kind: 'browse-all' });
  }

  const dispatchControlClick = (
    control: MerchantDirectoryControlDescriptor
  ) => {
    if (container.isConnected === false) return;
    const btn = queryControlElement(container, control);
    if (btn && typeof btn.click === 'function') {
      btn.click();
    }
  };

  if (clickQueue.length > 0) {
    let idx = 0;
    if (!appliedField) {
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

  if (snapshot.focusControl && typeof document !== 'undefined') {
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
      const targetEl = queryControlElement(container, snapshot.focusControl);
      if (targetEl && typeof targetEl.focus === 'function') {
        targetEl.focus();
        if (
          isSameControlDescriptor(snapshot.focusControl, { kind: 'search' }) &&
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
  readonly pendingRef: React.RefObject<PendingMerchantDirectoryInteraction>;
  readonly replayCleanupRef: React.RefObject<(() => void) | null>;
  readonly onBeforeReplay: () => void;
  readonly onCommitted: () => void;
}) {
  useEffect(() => {
    // Detach facade listeners BEFORE replaying synthetic input/change/click/focus
    // events so they never echo back into the facade observer.
    onBeforeReplay();
    const cancelDeferred = replayPendingMerchantDirectoryInteraction(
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

export type LazyMerchantDirectoryExplorerProps = ComponentProps<
  typeof MerchantDirectoryExplorer
> & {
  readonly children?: ReactNode;
};

/**
 * Interaction-gated client `React.lazy` loader for `MerchantDirectoryExplorer`
 * (DOS/Rate#3985).
 *
 * The server renders an exact SSR-parity curated-highlights facade as
 * `children` (<= 8 cards with crawlable `<IntentLink>` anchors, 5-star ratings,
 * LCP avatar priority, `@media screen` containment on cards >= 6, searchbox,
 * real multi-seller marketplace rail, and Browse All button) while this thin
 * React-only wrapper defers the 2,610-line `MerchantDirectoryExplorer` client
 * bundle until the visitor interacts with lookup controls, lands on a URL with
 * active query params (`q`, `platform`, `official`, `sort`, `verifiedSafe`,
 * `risk`, `seeding`, `page`), navigates via `popstate`, or prints. Never calls
 * `useSearchParams()` so `/merchants` preserves ISR caching.
 */
export default function LazyMerchantDirectoryExplorer({
  children,
  ...explorerProps
}: LazyMerchantDirectoryExplorerProps) {
  const [shouldMount, setShouldMount] = useState(false);
  const [hasCommitted, setHasCommitted] = useState(false);
  const containerRef = useRef<HTMLDivElement | null>(null);
  const isMountedRef = useRef(true);
  const pointerDownActiveRef = useRef(false);
  const deferredMountRef = useRef(false);
  const facadeCleanupRef = useRef<(() => void) | null>(null);
  const replayCleanupRef = useRef<(() => void) | null>(null);
  const pendingRef = useRef<PendingMerchantDirectoryInteraction>(
    createEmptyPendingMerchantDirectoryInteraction()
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
    void loadMerchantDirectoryExplorer()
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

  // Immediately hydrate when the landing URL already carries active directory
  // query params without calling `useSearchParams()`, preserving ISR caching.
  useEffect(() => {
    if (shouldMount) return;
    let hasActiveParams = false;
    if (typeof window !== 'undefined') {
      try {
        hasActiveParams = hasActiveMerchantDirectorySearchParams(
          window.location.search
        );
      } catch {
        hasActiveParams = false;
      }
    }
    if (hasActiveParams) {
      requestMount();
    }
  }, [shouldMount, requestMount]);

  useEffect(() => {
    if (hasCommitted) return;
    const stop = observeMerchantDirectoryFacadeInteraction(
      containerRef.current,
      {
        pending: pendingRef.current,
        onPreload: preloadMerchantDirectoryExplorer,
        onMount: requestMount,
        onPointerDownChange: handlePointerDownChange,
      }
    );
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

  const resolvedFallback = children ?? DEFAULT_EXPLORER_FALLBACK;

  return (
    <div ref={containerRef} data-lazy-section="merchant-directory-explorer">
      {shouldMount ? (
        <ExplorerErrorBoundary fallback={resolvedFallback}>
          <Suspense fallback={resolvedFallback}>
            <InnerMerchantDirectoryExplorer {...explorerProps} />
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
