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
import type DeepInspectWorkspace from './DeepInspectWorkspace';

type DeepInspectWorkspaceModule = typeof import('./DeepInspectWorkspace');

let workspaceModulePromise: Promise<DeepInspectWorkspaceModule> | null = null;

/**
 * Loads the deferred `DeepInspectWorkspace` client chunk on demand while
 * allowing retry if a speculative preload fails due to a transient network
 * error (DOS/Rate#3998).
 */
function loadDeepInspectWorkspace(): Promise<DeepInspectWorkspaceModule> {
  if (!workspaceModulePromise) {
    workspaceModulePromise = import('./DeepInspectWorkspace').catch((err) => {
      workspaceModulePromise = null;
      InnerDeepInspectWorkspace = React.lazy(loadDeepInspectWorkspace);
      throw err;
    });
  }
  return workspaceModulePromise;
}

/**
 * Speculatively starts downloading the `DeepInspectWorkspace` chunk without
 * unmounting the SSR facade mid-tap on touch devices.
 */
export function preloadDeepInspectWorkspace(): void {
  void loadDeepInspectWorkspace().catch(() => {
    // Ignore speculative preload errors; mount path keeps SSR facade on failure.
  });
}

let InnerDeepInspectWorkspace = React.lazy(loadDeepInspectWorkspace);

const DEFAULT_INSPECT_FALLBACK = (
  <div
    className="min-h-[480px]"
    data-lazy-section="deep-inspect-workspace"
    aria-busy="true"
  />
);

export interface InspectErrorBoundaryProps {
  readonly fallback: ReactNode;
  readonly children: ReactNode;
}

interface InspectErrorBoundaryState {
  readonly hasError: boolean;
}

/**
 * Keeps the server-rendered SSR facade visible if loading or rendering the
 * deferred `DeepInspectWorkspace` chunk fails (e.g. offline or stale chunk 404).
 */
export class InspectErrorBoundary extends Component<
  InspectErrorBoundaryProps,
  InspectErrorBoundaryState
> {
  state: InspectErrorBoundaryState = { hasError: false };

  static getDerivedStateFromError(): InspectErrorBoundaryState {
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
const MAX_RAW_SEGMENT_KEY_LENGTH = 256;
const MAX_RAW_SEGMENT_VALUE_LENGTH = 12_288;
const CONTROL_CHAR_RE = /\p{Cc}+/gu;
const BIDI_AND_FORMAT_RE =
  /[\u061C\u200B-\u200F\u202A-\u202E\u2066-\u2069\uFEFF]+/g;
const LONE_SURROGATE_RE =
  /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g;
const UNSAFE_KEYS: ReadonlySet<string> = new Set([
  '__proto__',
  'constructor',
  'prototype',
]);
const ACTIVE_INSPECT_PARAM_KEYS: ReadonlySet<string> = new Set(['q', 'url']);
const ALLOWED_EXPORT_TESTIDS: ReadonlySet<string> = new Set([
  'inspect-copy-md-btn',
  'inspect-export-csv-btn',
  'inspect-export-json-btn',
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
 * Checks whether an `initialQuery` prop contains a non-empty user query.
 */
export function hasActiveInitialInspectQuery(initialQuery: unknown): boolean {
  if (typeof initialQuery !== 'string' || initialQuery.length === 0) {
    return false;
  }
  const bounded =
    initialQuery.length > MAX_RAW_SEGMENT_VALUE_LENGTH
      ? initialQuery.slice(0, MAX_RAW_SEGMENT_VALUE_LENGTH)
      : initialQuery;
  return cleanParamValue(bounded).length > 0;
}

/**
 * Checks whether a query string, URLSearchParams, or search-param record
 * carries an active `/inspect` query (`?q=...` or `?url=...`) using
 * first-value-wins semantics per key. Unrelated params (`utm_*`, `ref`, etc.)
 * and empty `?q=`/`?url=` return `false` so clean `/inspect` visits stay at
 * 0 B eager JS for `DeepInspectWorkspace`.
 */
export function hasActiveInspectSearchParams(search: unknown): boolean {
  if (search === null || search === undefined) return false;

  const seen = new Set<string>();
  const inspect = (key: string, value: string): boolean => {
    if (!ACTIVE_INSPECT_PARAM_KEYS.has(key)) return false;
    if (seen.has(key)) return false;
    seen.add(key);
    return cleanParamValue(value).length > 0;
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
          if (ACTIVE_INSPECT_PARAM_KEYS.has(key)) {
            const clampedEnd =
              rawValLen <= MAX_RAW_SEGMENT_VALUE_LENGTH
                ? end
                : valStart + MAX_RAW_SEGMENT_VALUE_LENGTH;
            const value = decodeQueryComponent(
              search.slice(valStart, clampedEnd)
            );
            if (inspect(key, value)) return true;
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
    for (const key of ACTIVE_INSPECT_PARAM_KEYS) {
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

export type InspectFacadeControlDescriptor =
  | { readonly kind: 'query-input' }
  | { readonly kind: 'submit' }
  | { readonly kind: 'sample'; readonly index: number }
  | { readonly kind: 'export-summary' }
  | { readonly kind: 'export-action'; readonly testId: string }
  | { readonly kind: 'copy-link' }
  | { readonly kind: 'compare' }
  | { readonly kind: 'watchlist' }
  | { readonly kind: 'price-watch' }
  | { readonly kind: 'origin-mode' }
  | { readonly kind: 'open-camera' };

export interface PendingInspectInteraction {
  query: string | null;
  selectionStart: number | null;
  selectionEnd: number | null;
  submitQuery: boolean;
  sampleIndex: number | null;
  openExportMenu: boolean;
  exportTestId: string | null;
  copyReportLink: boolean;
  toggleCompare: boolean;
  toggleWatchlist: boolean;
  openPriceWatch: boolean;
  openOriginMode: boolean;
  openCameraScanner: boolean;
  focusControl: InspectFacadeControlDescriptor | null;
}

export function createEmptyPendingInspectInteraction(): PendingInspectInteraction {
  return {
    query: null,
    selectionStart: null,
    selectionEnd: null,
    submitQuery: false,
    sampleIndex: null,
    openExportMenu: false,
    exportTestId: null,
    copyReportLink: false,
    toggleCompare: false,
    toggleWatchlist: false,
    openPriceWatch: false,
    openOriginMode: false,
    openCameraScanner: false,
    focusControl: null,
  };
}

/**
 * Subscribes to `window`'s `beforeprint` event so printing begins mounting the
 * full workspace cleanly. Returns an idempotent cleanup function.
 */
export function observeInspectBeforePrintMount(
  onMount: () => void
): () => void {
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
 * active so Back/Forward navigation onto a queried `/inspect?q=...` URL mounts
 * the full workspace.
 */
export function observeInspectPopStateMount(onMount: () => void): () => void {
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
      active = hasActiveInspectSearchParams(window.location?.search);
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

function parseNonNegativeIndex(raw: string | null): number | null {
  if (!raw || !/^(?:0|[1-9]\d{0,2})$/.test(raw)) return null;
  const parsed = Number.parseInt(raw, 10);
  return Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : null;
}

/**
 * Resolves an interactive `/inspect` facade control from an event target.
 * Returns `null` for normal navigation `<a>` links, static cards, and badges so
 * link clicks never unnecessarily download `DeepInspectWorkspace`.
 */
export function detectInspectFacadeControl(
  target: EventTarget | null,
  _container: HTMLElement | null = null
): InspectFacadeControlDescriptor | null {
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
          'input[data-inspect-facade-input="true"], form[data-inspect-facade-form="true"] input'
        );
  if (
    inputEl &&
    (readAttr(inputEl, 'data-inspect-facade-input') === 'true' ||
      readAttr(inputEl, 'name') === 'q' ||
      safeClosest(inputEl, 'form[data-inspect-facade-form="true"]') !== null)
  ) {
    return { kind: 'query-input' };
  }

  const summaryEl = safeClosest(el, 'details.rate-export-menu > summary');
  if (summaryEl) {
    return { kind: 'export-summary' };
  }

  const buttonEl = tagName === 'BUTTON' ? el : safeClosest(el, 'button');
  if (!buttonEl) return null;

  if (
    readAttr(buttonEl, 'data-inspect-facade-submit') === 'true' ||
    (readAttr(buttonEl, 'type') === 'submit' &&
      safeClosest(buttonEl, 'form[data-inspect-facade-form="true"]') !== null)
  ) {
    return { kind: 'submit' };
  }

  const sampleIdx = parseNonNegativeIndex(
    readAttr(buttonEl, 'data-inspect-facade-sample')
  );
  if (sampleIdx !== null) {
    return { kind: 'sample', index: sampleIdx };
  }

  const testId = readAttr(buttonEl, 'data-testid');
  if (testId && ALLOWED_EXPORT_TESTIDS.has(testId)) {
    return { kind: 'export-action', testId };
  }

  const controlHint = readAttr(buttonEl, 'data-inspect-facade-control');
  if (controlHint === 'copy-link') return { kind: 'copy-link' };
  if (controlHint === 'compare') return { kind: 'compare' };
  if (controlHint === 'watchlist') return { kind: 'watchlist' };
  if (controlHint === 'price-watch') return { kind: 'price-watch' };
  if (controlHint === 'origin-mode') return { kind: 'origin-mode' };
  if (controlHint === 'open-camera') return { kind: 'open-camera' };

  return null;
}

function isSameControlDescriptor(
  a: InspectFacadeControlDescriptor | null,
  b: InspectFacadeControlDescriptor | null
): boolean {
  if (!a || !b || a.kind !== b.kind) return false;
  if (a.kind === 'sample' && b.kind === 'sample') {
    return a.index === b.index;
  }
  if (a.kind === 'export-action' && b.kind === 'export-action') {
    return a.testId === b.testId;
  }
  return true;
}

export interface InspectFacadeObserverOptions {
  readonly pending: PendingInspectInteraction;
  readonly onPreload: () => void;
  readonly onMount: () => void;
  readonly onPointerDownChange?: (active: boolean) => void;
}

/**
 * Attaches delegated DOM listeners to the SSR facade container until the lazy
 * `DeepInspectWorkspace` commits. Captures typing, pasting, form submits,
 * sample pill clicks, ExportMenu disclosure/actions, and compare/watch clicks
 * while protecting the `pointerdown -> pointerup -> click` window from
 * mid-press unmount.
 */
export function observeInspectFacadeInteraction(
  container: HTMLElement | null,
  {
    pending,
    onPreload,
    onMount,
    onPointerDownChange,
  }: InspectFacadeObserverOptions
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
    // lazy chunk resolves right between pointerup and click.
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
        '[data-inspect-ssr-facade="true"]'
      );
      if (!facadeRoot) return false;
      if (el && typeof el.closest === 'function') {
        return el.closest('[data-inspect-ssr-facade="true"]') !== null;
      }
    }
    return true;
  };

  const readFacadeInputValue = (): string | null => {
    if (typeof container.querySelector !== 'function') return null;
    const input = container.querySelector<HTMLInputElement>(
      'input[data-inspect-facade-input="true"], form[data-inspect-facade-form="true"] input'
    );
    return input && typeof input.value === 'string' ? input.value : null;
  };

  const captureQueryInput = (target: EventTarget | null) => {
    const input = target as HTMLInputElement | null;
    if (!input || typeof input.value !== 'string') return;
    pending.query = input.value;
    pending.selectionStart =
      typeof input.selectionStart === 'number' ? input.selectionStart : null;
    pending.selectionEnd =
      typeof input.selectionEnd === 'number' ? input.selectionEnd : null;
    pending.focusControl = { kind: 'query-input' };
  };

  const handlePointerDown = (event: Event) => {
    const el = asElement(event.target);
    if (!isFacadeEvent(el)) return;
    const control = detectInspectFacadeControl(el, container);
    if (!control) return;
    cancelPointerUpClearTimer();
    setPointerDown(true);
    onMount();
  };

  const handleFocusIn = (event: Event) => {
    const el = asElement(event.target);
    if (!isFacadeEvent(el)) return;
    const control = detectInspectFacadeControl(el, container);
    if (!control) return;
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

  const handleInputOrChange = (event: Event) => {
    const el = asElement(event.target);
    if (!isFacadeEvent(el)) return;
    const control = detectInspectFacadeControl(el, container);
    if (!control || control.kind !== 'query-input') return;
    captureQueryInput(event.target);
    onMount();
  };

  const handlePaste = (event: Event) => {
    const el = asElement(event.target);
    if (!isFacadeEvent(el)) return;
    const control = detectInspectFacadeControl(el, container);
    if (!control || control.kind !== 'query-input') return;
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
    pending.focusControl = { kind: 'query-input' };
    onMount();
  };

  const handleKeyDown = (event: Event) => {
    const el = asElement(event.target);
    if (!isFacadeEvent(el)) return;
    const control = detectInspectFacadeControl(el, container);
    if (!control) return;
    pending.focusControl = control;
    onMount();
  };

  const handleSubmit = (event: Event) => {
    const el = asElement(event.target);
    if (!isFacadeEvent(el)) return;
    const formEl = safeClosest(el, 'form[data-inspect-facade-form="true"]');
    if (!formEl) return;
    if (typeof event.preventDefault === 'function') {
      event.preventDefault();
    }
    const inputVal = readFacadeInputValue();
    if (inputVal !== null) {
      pending.query = inputVal;
    }
    pending.submitQuery = true;
    pending.sampleIndex = null;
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
    const control = detectInspectFacadeControl(el, container);
    if (!control) {
      setPointerDown(false);
      return;
    }

    pending.focusControl = control;
    if (control.kind === 'submit') {
      if (typeof event.preventDefault === 'function') {
        event.preventDefault();
      }
      const inputVal = readFacadeInputValue();
      if (inputVal !== null) {
        pending.query = inputVal;
      }
      pending.submitQuery = true;
      pending.sampleIndex = null;
    } else if (control.kind === 'sample') {
      pending.sampleIndex = control.index;
      pending.submitQuery = false;
    } else if (control.kind === 'export-summary') {
      const summaryEl = safeClosest(el, 'details.rate-export-menu > summary');
      const details = summaryEl?.parentElement as HTMLDetailsElement | null;
      pending.openExportMenu = details ? !details.open : true;
      pending.exportTestId = null;
      pending.copyReportLink = false;
    } else if (control.kind === 'export-action') {
      pending.exportTestId = control.testId;
      pending.copyReportLink = false;
    } else if (control.kind === 'copy-link') {
      pending.copyReportLink = true;
      pending.exportTestId = null;
    } else if (control.kind === 'compare') {
      pending.toggleCompare = !pending.toggleCompare;
    } else if (control.kind === 'watchlist') {
      pending.toggleWatchlist = !pending.toggleWatchlist;
    } else if (control.kind === 'price-watch') {
      pending.openPriceWatch = true;
    } else if (control.kind === 'origin-mode') {
      pending.openOriginMode = true;
    } else if (control.kind === 'open-camera') {
      pending.openCameraScanner = true;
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

function queryLiveControlElement(
  container: HTMLElement,
  control: InspectFacadeControlDescriptor
): HTMLElement | null {
  if (typeof container.querySelector !== 'function') return null;

  if (control.kind === 'query-input') {
    return container.querySelector<HTMLInputElement>(
      '.rate-scoreboard-dark form input'
    );
  }
  if (control.kind === 'submit') {
    return container.querySelector<HTMLElement>(
      '.rate-scoreboard-dark form button[type="submit"]'
    );
  }
  if (control.kind === 'sample') {
    if (typeof container.querySelectorAll !== 'function') return null;
    const buttons = Array.from(
      container.querySelectorAll<HTMLElement>(
        '.rate-scoreboard-dark form + div button[type="button"]'
      )
    );
    return buttons[control.index] ?? null;
  }
  if (control.kind === 'export-summary') {
    return container.querySelector<HTMLElement>(
      'details.rate-export-menu > summary'
    );
  }
  if (control.kind === 'export-action') {
    if (!ALLOWED_EXPORT_TESTIDS.has(control.testId)) return null;
    return container.querySelector<HTMLElement>(
      `[data-testid="${control.testId}"]`
    );
  }
  if (control.kind === 'copy-link') {
    return container.querySelector<HTMLElement>(
      'details.rate-export-menu .rate-export-menu-list button:last-of-type'
    );
  }
  if (control.kind === 'price-watch') {
    return container.querySelector<HTMLElement>(
      'button[data-slot="button"][aria-controls$="-editor"]'
    );
  }
  if (control.kind === 'origin-mode') {
    return container.querySelector<HTMLElement>(
      '[data-testid="inspect-mode-origin"]'
    );
  }
  if (control.kind === 'open-camera') {
    return container.querySelector<HTMLElement>(
      '[data-testid="inspect-open-camera-btn"]'
    );
  }
  if (control.kind === 'compare' || control.kind === 'watchlist') {
    if (typeof container.querySelectorAll !== 'function') return null;
    const toggleButtons = Array.from(
      container.querySelectorAll<HTMLElement>(
        'button[data-slot="button"][aria-pressed]'
      )
    );
    if (toggleButtons.length === 0) return null;
    if (control.kind === 'watchlist') {
      return toggleButtons.length >= 2 ? (toggleButtons[0] ?? null) : null;
    }
    return toggleButtons[toggleButtons.length - 1] ?? null;
  }
  return null;
}

/**
 * Replays facade interactions captured while `DeepInspectWorkspace` was still
 * loading (typed or pasted query, submit, sample pill click, ExportMenu open
 * or copy/export click, compare/watchlist/price-watch button click, and focus)
 * onto the newly committed interactive DOM. Returns a cleanup function that
 * cancels scheduled deferred replay timers if the container unmounts early.
 */
export function replayPendingInspectInteraction(
  container: HTMLElement | null,
  pending: PendingInspectInteraction
): () => void {
  const snapshot: PendingInspectInteraction = { ...pending };
  pending.query = null;
  pending.selectionStart = null;
  pending.selectionEnd = null;
  pending.submitQuery = false;
  pending.sampleIndex = null;
  pending.openExportMenu = false;
  pending.exportTestId = null;
  pending.copyReportLink = false;
  pending.toggleCompare = false;
  pending.toggleWatchlist = false;
  pending.openPriceWatch = false;
  pending.openOriginMode = false;
  pending.openCameraScanner = false;
  pending.focusControl = null;

  if (!container || container.isConnected === false) {
    return () => {};
  }

  const timers: ReturnType<typeof setTimeout>[] = [];
  let appliedField = false;

  if (snapshot.query !== null) {
    const queryInput = queryLiveControlElement(container, {
      kind: 'query-input',
    }) as HTMLInputElement | null;
    if (applyNativeInputValue(queryInput, snapshot.query)) {
      appliedField = true;
    }
  }

  const actionQueue: Array<() => void> = [];

  if (snapshot.sampleIndex !== null) {
    const idx = snapshot.sampleIndex;
    actionQueue.push(() => {
      const sampleBtn = queryLiveControlElement(container, {
        kind: 'sample',
        index: idx,
      });
      if (sampleBtn && typeof sampleBtn.click === 'function') {
        sampleBtn.click();
      }
    });
  } else if (snapshot.submitQuery) {
    actionQueue.push(() => {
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
      // If DeepInspectWorkspace started a default lookup on mount and set
      // loading=true (disabling the submit button), dispatch a submit event
      // directly on the live form so handleFormSubmit aborts the stale request
      // and executes the user's captured query.
      if (typeof container.querySelector === 'function') {
        const form = container.querySelector<HTMLFormElement>(
          '.rate-scoreboard-dark form'
        );
        if (form && typeof form.dispatchEvent === 'function') {
          form.dispatchEvent(
            new Event('submit', { bubbles: true, cancelable: true })
          );
        }
      }
    });
  }

  if (
    snapshot.exportTestId &&
    ALLOWED_EXPORT_TESTIDS.has(snapshot.exportTestId)
  ) {
    const testId = snapshot.exportTestId;
    actionQueue.push(() => {
      const btn = queryLiveControlElement(container, {
        kind: 'export-action',
        testId,
      });
      if (btn && typeof btn.click === 'function') {
        btn.click();
      }
    });
  } else if (snapshot.copyReportLink) {
    actionQueue.push(() => {
      const btn = queryLiveControlElement(container, { kind: 'copy-link' });
      if (btn && typeof btn.click === 'function') {
        btn.click();
      }
    });
  } else if (snapshot.openExportMenu) {
    actionQueue.push(() => {
      if (typeof container.querySelector !== 'function') return;
      const details = container.querySelector<HTMLDetailsElement>(
        'details.rate-export-menu'
      );
      if (details) {
        details.open = true;
      }
    });
  }

  if (snapshot.toggleWatchlist) {
    actionQueue.push(() => {
      const btn = queryLiveControlElement(container, { kind: 'watchlist' });
      if (btn && typeof btn.click === 'function') {
        btn.click();
      }
    });
  }

  if (snapshot.toggleCompare) {
    actionQueue.push(() => {
      const btn = queryLiveControlElement(container, { kind: 'compare' });
      if (btn && typeof btn.click === 'function') {
        btn.click();
      }
    });
  }

  if (snapshot.openPriceWatch) {
    actionQueue.push(() => {
      const btn = queryLiveControlElement(container, { kind: 'price-watch' });
      if (btn && typeof btn.click === 'function') {
        btn.click();
      }
    });
  }

  if (snapshot.openCameraScanner) {
    actionQueue.push(() => {
      const btn = queryLiveControlElement(container, { kind: 'open-camera' });
      if (btn && typeof btn.click === 'function') {
        btn.click();
      }
    });
  } else if (snapshot.openOriginMode) {
    actionQueue.push(() => {
      const btn = queryLiveControlElement(container, { kind: 'origin-mode' });
      if (btn && typeof btn.click === 'function') {
        btn.click();
      }
    });
  }

  if (actionQueue.length > 0) {
    let idx = 0;
    if (!appliedField) {
      actionQueue[0]!();
      idx = 1;
    }

    const scheduleNext = (nextIndex: number) => {
      if (nextIndex >= actionQueue.length) return;
      const timer = setTimeout(() => {
        if (container.isConnected === false) return;
        actionQueue[nextIndex]!();
        scheduleNext(nextIndex + 1);
      }, 0);
      timers.push(timer);
    };

    scheduleNext(idx);
  }

  if (snapshot.focusControl && typeof document !== 'undefined') {
    const active = document.activeElement;
    // Restore focus only when swapping out the facade dropped it to the root
    // or a detached node; never steal focus from another element.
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
          isSameControlDescriptor(snapshot.focusControl, {
            kind: 'query-input',
          }) &&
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

function WorkspaceMountCommitEffect({
  containerRef,
  pendingRef,
  replayCleanupRef,
  onBeforeReplay,
  onCommitted,
}: {
  readonly containerRef: React.RefObject<HTMLDivElement | null>;
  readonly pendingRef: React.RefObject<PendingInspectInteraction>;
  readonly replayCleanupRef: React.RefObject<(() => void) | null>;
  readonly onBeforeReplay: () => void;
  readonly onCommitted: () => void;
}) {
  useEffect(() => {
    // Detach facade listeners BEFORE replaying synthetic events so they never
    // echo back into the facade observer.
    onBeforeReplay();
    const cancelDeferred = replayPendingInspectInteraction(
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

export type LazyDeepInspectWorkspaceProps = ComponentProps<
  typeof DeepInspectWorkspace
> & {
  readonly ssrFallback?: ReactNode;
  readonly children?: ReactNode;
};

/**
 * Interaction-gated client `React.lazy` loader for `DeepInspectWorkspace` on
 * `/inspect` (DOS/Rate#3998).
 *
 * Keeps the server-rendered `DeepInspectSsrFacade` at initial load on clean
 * `/inspect` visits (0 B for `DeepInspectWorkspace`, `rate-domain-core`,
 * `ExportMenu`, `PriceWatchButton`, `CompareQuickToggle`, and `deal-radar`),
 * while immediately hydrating when `initialQuery` is non-empty, when
 * `window.location.search` carries `?q=` or `?url=`, or on first user
 * interaction / `popstate` / `beforeprint` with full interaction capture and
 * replay.
 */
export default function LazyDeepInspectWorkspace({
  ssrFallback,
  children,
  ...workspaceProps
}: LazyDeepInspectWorkspaceProps) {
  const hasInitialQuery = hasActiveInitialInspectQuery(
    workspaceProps.initialQuery
  );
  // Mount directly on SSR + hydration when `initialQuery` is non-empty so
  // `/inspect?q=...` hydrates `<DeepInspectWorkspace>` in place without a
  // post-load facade unmount/remount swap, while clean `/inspect` visits keep
  // `shouldMount === false` (0 B eager `DeepInspectWorkspace` / `rate-domain-core`).
  const [shouldMount, setShouldMount] = useState(hasInitialQuery);
  const [hasCommitted, setHasCommitted] = useState(false);
  const containerRef = useRef<HTMLDivElement | null>(null);
  const isMountedRef = useRef(true);
  const hasCommittedRef = useRef(false);
  const pointerDownActiveRef = useRef(false);
  const deferredMountRef = useRef(false);
  const facadeCleanupRef = useRef<(() => void) | null>(null);
  const replayCleanupRef = useRef<(() => void) | null>(null);
  const pendingRef = useRef<PendingInspectInteraction>(
    createEmptyPendingInspectInteraction()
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

  // Preload the chunk first so the SSR facade DOM stays mounted and interactive
  // while downloading, then swap atomically once the module is ready.
  const requestMount = useCallback(() => {
    void loadDeepInspectWorkspace()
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

  // Immediately hydrate when `initialQuery` transitions to non-empty or when
  // the URL carries `?q=` / `?url=` on client navigation.
  useEffect(() => {
    if (shouldMount) return;
    let shouldHydrateNow = hasInitialQuery;
    if (!shouldHydrateNow && typeof window !== 'undefined') {
      try {
        shouldHydrateNow = hasActiveInspectSearchParams(window.location.search);
      } catch {
        shouldHydrateNow = false;
      }
    }
    if (shouldHydrateNow) {
      requestMount();
    }
  }, [shouldMount, hasInitialQuery, requestMount]);

  useEffect(() => {
    if (hasCommitted || hasCommittedRef.current) return;
    const stop = observeInspectFacadeInteraction(containerRef.current, {
      pending: pendingRef.current,
      onPreload: preloadDeepInspectWorkspace,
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
    const stopPrint = observeInspectBeforePrintMount(requestMount);
    const stopPopState = observeInspectPopStateMount(requestMount);
    return () => {
      stopPrint();
      stopPopState();
    };
  }, [shouldMount, requestMount]);

  const resolvedFallback = ssrFallback ?? children ?? DEFAULT_INSPECT_FALLBACK;

  return (
    <div
      ref={containerRef}
      data-lazy-section="deep-inspect-workspace"
      data-inspect-hydrated={hasCommitted ? 'true' : undefined}
    >
      {shouldMount ? (
        <InspectErrorBoundary fallback={resolvedFallback}>
          <Suspense fallback={resolvedFallback}>
            <InnerDeepInspectWorkspace {...workspaceProps} />
            <WorkspaceMountCommitEffect
              containerRef={containerRef}
              pendingRef={pendingRef}
              replayCleanupRef={replayCleanupRef}
              onBeforeReplay={detachFacadeObserver}
              onCommitted={handleCommitted}
            />
          </Suspense>
        </InspectErrorBoundary>
      ) : (
        resolvedFallback
      )}
    </div>
  );
}
