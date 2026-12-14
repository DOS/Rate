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
import type VersusInteractiveScoreboard from './VersusInteractiveScoreboard';

type VersusInteractiveScoreboardModule =
  typeof import('./VersusInteractiveScoreboard');

let scoreboardModulePromise: Promise<VersusInteractiveScoreboardModule> | null =
  null;

/**
 * Loads the deferred `VersusInteractiveScoreboard` client chunk on demand while
 * allowing retry if a speculative preload fails due to a transient network
 * error (DOS/Rate#4019).
 */
function loadVersusInteractiveScoreboard(): Promise<VersusInteractiveScoreboardModule> {
  if (!scoreboardModulePromise) {
    scoreboardModulePromise = import('./VersusInteractiveScoreboard').catch(
      (err) => {
        scoreboardModulePromise = null;
        InnerVersusInteractiveScoreboard = React.lazy(
          loadVersusInteractiveScoreboard
        );
        throw err;
      }
    );
  }
  return scoreboardModulePromise;
}

/**
 * Speculatively starts downloading the `VersusInteractiveScoreboard` chunk
 * without unmounting the SSR facade mid-tap.
 */
export function preloadVersusInteractiveScoreboard(): void {
  void loadVersusInteractiveScoreboard().catch(() => {
    // Ignore speculative preload errors; mount path keeps SSR facade on failure.
  });
}

let InnerVersusInteractiveScoreboard = React.lazy(
  loadVersusInteractiveScoreboard
);

const DEFAULT_SCOREBOARD_FALLBACK = (
  <div
    className="min-h-[420px]"
    data-lazy-section="versus-interactive-scoreboard"
    aria-busy="true"
  />
);

export interface VersusScoreboardErrorBoundaryProps {
  readonly fallback: ReactNode;
  readonly children?: ReactNode;
}

interface VersusScoreboardErrorBoundaryState {
  readonly hasError: boolean;
}

/**
 * Keeps the server-rendered SSR facade visible if loading or rendering the
 * deferred `VersusInteractiveScoreboard` chunk fails (e.g. offline or stale
 * chunk 404).
 */
export class VersusScoreboardErrorBoundary extends Component<
  VersusScoreboardErrorBoundaryProps,
  VersusScoreboardErrorBoundaryState
> {
  state: VersusScoreboardErrorBoundaryState = { hasError: false };

  static getDerivedStateFromError(): VersusScoreboardErrorBoundaryState {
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
const MAX_RAW_SEGMENT_VALUE_LENGTH = 4_096;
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
const ACTIVE_SCOREBOARD_PARAM_KEYS: ReadonlySet<string> = new Set([
  'preset',
  'persona',
  'w',
  'weights',
]);
const PRESET_TESTID_RE = /^versus-weights-preset-[a-z0-9_-]{1,64}$/;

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
 * Checks whether caller-supplied initial props request non-default interactive
 * weight state requiring immediate hydration.
 */
export function hasNonDefaultScoreboardProps(props: {
  readonly initialWeightMode?: unknown;
  readonly initialCategoryWeights?: unknown;
  readonly initialShowSliders?: unknown;
}): boolean {
  if (props.initialShowSliders === true) {
    return true;
  }
  if (
    typeof props.initialWeightMode === 'string' &&
    props.initialWeightMode.trim().length > 0 &&
    props.initialWeightMode !== 'default'
  ) {
    return true;
  }
  if (isPlainRecord(props.initialCategoryWeights)) {
    for (const key of Object.keys(props.initialCategoryWeights)) {
      if (!UNSAFE_KEYS.has(key)) {
        return true;
      }
    }
  }
  return false;
}

/**
 * Pure zero-import check that determines whether a query string,
 * `URLSearchParams`, or search-param record carries active scoreboard weight
 * parameters (`?preset=`, `?persona=`, `?w=`, or `?weights=`) using
 * first-value-wins semantics per key.
 *
 * Clean `/compare/[versus]` visits and unrelated tracking params (`utm_*`,
 * `ref`, etc.) return `false` so initial loads stay at 0 B of
 * `VersusInteractiveScoreboard` JS.
 */
export function hasVersusScoreboardUrlParams(search: unknown): boolean {
  if (search === null || search === undefined) return false;

  const seen = new Set<string>();
  const inspect = (key: string, value: string): boolean => {
    if (!ACTIVE_SCOREBOARD_PARAM_KEYS.has(key)) return false;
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
          if (ACTIVE_SCOREBOARD_PARAM_KEYS.has(key)) {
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
    for (const key of ACTIVE_SCOREBOARD_PARAM_KEYS) {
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
 * Subscribes to `window`'s `beforeprint` event so printing hydrates the full
 * interactive scoreboard cleanly. Returns an idempotent cleanup function.
 */
export function observeScoreboardBeforePrintMount(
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
 * Subscribes to `window`'s `popstate` event while the SSR facade is active so
 * Back/Forward navigation onto a weighted URL (`?preset=`, `?persona=`, `?w=`,
 * `?weights=`) immediately mounts `VersusInteractiveScoreboard`.
 */
export function observeScoreboardPopStateMount(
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
        window.removeEventListener('popstate', handlePopState);
      } catch {
        // Ignore cleanup errors in non-standard environments.
      }
    }
  };

  const handlePopState = () => {
    if (settled) return;
    if (!hasVersusScoreboardUrlParams(readWindowSearch())) return;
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

export type ScoreboardFacadeControlDescriptor =
  | { readonly kind: 'preset'; readonly testId: string }
  | { readonly kind: 'toggle-sliders' }
  | { readonly kind: 'copy-md' }
  | { readonly kind: 'export-csv' }
  | { readonly kind: 'export-json' }
  | { readonly kind: 'swap' };

export interface PendingScoreboardInteraction {
  presetTestId: string | null;
  toggleSliders: boolean;
  exportAction: 'copy-md' | 'export-csv' | 'export-json' | null;
  toggleSwap: boolean;
  focusControl: ScoreboardFacadeControlDescriptor | null;
}

export function createEmptyPendingScoreboardInteraction(): PendingScoreboardInteraction {
  return {
    presetTestId: null,
    toggleSliders: false,
    exportAction: null,
    toggleSwap: false,
    focusControl: null,
  };
}

function closestElement(
  target: EventTarget | null,
  selector: string
): HTMLElement | null {
  if (!target || typeof target !== 'object') return null;
  const el = target as Partial<HTMLElement> & {
    readonly parentElement?: Partial<HTMLElement> | null;
  };
  if (typeof el.closest === 'function') {
    try {
      return el.closest(selector) as HTMLElement | null;
    } catch {
      return null;
    }
  }
  if (el.parentElement && typeof el.parentElement.closest === 'function') {
    try {
      return el.parentElement.closest(selector) as HTMLElement | null;
    } catch {
      return null;
    }
  }
  return null;
}

function isAnchorTarget(target: EventTarget | null): boolean {
  if (!target || typeof target !== 'object') return false;
  const el = target as Partial<HTMLElement>;
  if (typeof el.tagName === 'string' && el.tagName.toLowerCase() === 'a') {
    return true;
  }
  return closestElement(target, 'a') !== null;
}

function resolveButtonTarget(target: EventTarget | null): HTMLElement | null {
  if (!target || typeof target !== 'object') return null;
  const el = target as Partial<HTMLElement>;
  if (typeof el.tagName === 'string' && el.tagName.toLowerCase() === 'button') {
    return el as HTMLElement;
  }
  return closestElement(target, 'button');
}

function readElementAttribute(
  el: HTMLElement | null | undefined,
  name: string
): string | null {
  if (!el || typeof el.getAttribute !== 'function') return null;
  try {
    return el.getAttribute(name);
  } catch {
    return null;
  }
}

/**
 * Identifies which interactive button inside the SSR facade corresponds to a
 * DOM event target, returning `null` for navigation links or non-interactive
 * surface clicks.
 */
export function detectScoreboardFacadeControl(
  target: EventTarget | null
): ScoreboardFacadeControlDescriptor | null {
  const button = resolveButtonTarget(target);
  if (!button) return null;

  const testId = readElementAttribute(button, 'data-testid');
  if (testId) {
    if (PRESET_TESTID_RE.test(testId)) {
      return { kind: 'preset', testId };
    }
    if (testId === 'versus-weights-toggle-sliders') {
      return { kind: 'toggle-sliders' };
    }
    if (testId === 'versus-export-csv-btn') {
      return { kind: 'export-csv' };
    }
    if (testId === 'versus-export-json-btn') {
      return { kind: 'export-json' };
    }
    if (testId === 'versus-swap-btn') {
      return { kind: 'swap' };
    }
    return null;
  }

  // The Copy 1v1 Markdown button has no data-testid in
  // VersusInteractiveScoreboard and sits immediately before the CSV button.
  const nextSibling = button.nextElementSibling as HTMLElement | null;
  if (
    nextSibling &&
    readElementAttribute(nextSibling, 'data-testid') === 'versus-export-csv-btn'
  ) {
    return { kind: 'copy-md' };
  }

  return null;
}

function queryLiveScoreboardControl(
  container: HTMLElement,
  control: ScoreboardFacadeControlDescriptor
): HTMLElement | null {
  if (typeof container.querySelector !== 'function') return null;
  switch (control.kind) {
    case 'preset':
      if (!PRESET_TESTID_RE.test(control.testId)) return null;
      return container.querySelector<HTMLElement>(
        `[data-testid="${control.testId}"]`
      );
    case 'toggle-sliders':
      return container.querySelector<HTMLElement>(
        '[data-testid="versus-weights-toggle-sliders"]'
      );
    case 'export-csv':
      return container.querySelector<HTMLElement>(
        '[data-testid="versus-export-csv-btn"]'
      );
    case 'export-json':
      return container.querySelector<HTMLElement>(
        '[data-testid="versus-export-json-btn"]'
      );
    case 'swap':
      return container.querySelector<HTMLElement>(
        '[data-testid="versus-swap-btn"]'
      );
    case 'copy-md': {
      const csvBtn = container.querySelector<HTMLElement>(
        '[data-testid="versus-export-csv-btn"]'
      );
      const prev = csvBtn?.previousElementSibling as HTMLElement | null;
      if (
        prev &&
        typeof prev.tagName === 'string' &&
        prev.tagName.toLowerCase() === 'button'
      ) {
        return prev;
      }
      return null;
    }
    default:
      return null;
  }
}

export interface ScoreboardFacadeInteractionObserverOptions {
  readonly pending: PendingScoreboardInteraction;
  readonly onPreload: () => void;
  readonly onMount: () => void;
  readonly onPointerDownChange?: (active: boolean) => void;
}

/**
 * Attaches delegated DOM listeners to the SSR facade container until the lazy
 * `VersusInteractiveScoreboard` commits. Protects the `pointerdown -> pointerup
 * -> click` sequence from mid-press unmounts so first clicks on preset chips,
 * the sliders toggle, export buttons, or the A/B swap trigger are never
 * swallowed or fired twice.
 */
export function observeScoreboardFacadeInteraction(
  container: HTMLElement | null,
  {
    pending,
    onPreload,
    onMount,
    onPointerDownChange,
  }: ScoreboardFacadeInteractionObserverOptions
): () => void {
  if (!container || typeof container.addEventListener !== 'function') {
    return () => {};
  }

  let pointerDownActive = false;
  let spaceKeyActive = false;
  let holdReported = false;
  let releaseClearTimer: ReturnType<typeof setTimeout> | null = null;

  const cancelReleaseClearTimer = () => {
    if (releaseClearTimer !== null) {
      clearTimeout(releaseClearTimer);
      releaseClearTimer = null;
    }
  };

  const syncInteractionHold = () => {
    const nextHold = pointerDownActive || spaceKeyActive;
    if (holdReported === nextHold) return;
    holdReported = nextHold;
    onPointerDownChange?.(nextHold);
  };

  const setPointerDown = (active: boolean) => {
    if (pointerDownActive === active) return;
    pointerDownActive = active;
    syncInteractionHold();
  };

  const setSpaceKeyActive = (active: boolean) => {
    if (spaceKeyActive === active) return;
    spaceKeyActive = active;
    syncInteractionHold();
  };

  const handlePointerUp = () => {
    if (!pointerDownActive) return;
    cancelReleaseClearTimer();
    releaseClearTimer = setTimeout(() => {
      releaseClearTimer = null;
      setPointerDown(false);
    }, 0);
  };

  const handlePointerCancel = () => {
    cancelReleaseClearTimer();
    pointerDownActive = false;
    spaceKeyActive = false;
    syncInteractionHold();
  };

  const handleKeyUp = (event: Event) => {
    if (!spaceKeyActive) return;
    const key = (event as KeyboardEvent).key;
    if (key !== ' ' && key !== 'Spacebar') return;
    cancelReleaseClearTimer();
    releaseClearTimer = setTimeout(() => {
      releaseClearTimer = null;
      setSpaceKeyActive(false);
    }, 0);
  };

  const handlePointerDown = (event: Event) => {
    cancelReleaseClearTimer();
    setPointerDown(true);
    onPreload();
    // Do not force scoreboard hydration when pressing an anchor link that is
    // about to navigate away; keep preload-only so the link stays mounted.
    if (!isAnchorTarget(event.target)) {
      onMount();
    }
  };

  const handleFocusIn = (event: Event) => {
    const control = detectScoreboardFacadeControl(event.target);
    if (control) {
      pending.focusControl = control;
    }
    if (isAnchorTarget(event.target)) {
      return;
    }
    if (pointerDownActive || spaceKeyActive) {
      onPreload();
      return;
    }
    onMount();
  };

  const handleFocusOut = (event: Event) => {
    setSpaceKeyActive(false);
    const related = (event as FocusEvent).relatedTarget as Node | null;
    if (
      related &&
      typeof container.contains === 'function' &&
      !container.contains(related)
    ) {
      pending.focusControl = null;
    }
  };

  const handleKeyDown = (event: Event) => {
    const control = detectScoreboardFacadeControl(event.target);
    if (control) {
      pending.focusControl = control;
    }
    if (isAnchorTarget(event.target)) {
      return;
    }
    const key = (event as KeyboardEvent).key;
    if (control && (key === ' ' || key === 'Spacebar')) {
      cancelReleaseClearTimer();
      setSpaceKeyActive(true);
      onPreload();
      onMount();
      return;
    }
    onMount();
  };

  const handleClick = (event: Event) => {
    if (isAnchorTarget(event.target)) {
      cancelReleaseClearTimer();
      pointerDownActive = false;
      spaceKeyActive = false;
      syncInteractionHold();
      return;
    }
    const control = detectScoreboardFacadeControl(event.target);
    if (control) {
      if (typeof event.preventDefault === 'function') {
        event.preventDefault();
      }
      pending.focusControl = control;
      switch (control.kind) {
        case 'preset':
          pending.presetTestId = control.testId;
          break;
        case 'toggle-sliders':
          pending.toggleSliders = true;
          break;
        case 'copy-md':
          pending.exportAction = 'copy-md';
          break;
        case 'export-csv':
          pending.exportAction = 'export-csv';
          break;
        case 'export-json':
          pending.exportAction = 'export-json';
          break;
        case 'swap':
          pending.toggleSwap = true;
          break;
      }
    }
    cancelReleaseClearTimer();
    pointerDownActive = false;
    spaceKeyActive = false;
    syncInteractionHold();
    onMount();
  };

  const listeners: ReadonlyArray<readonly [string, EventListener]> = [
    ['pointerdown', handlePointerDown],
    ['focusin', handleFocusIn],
    ['focusout', handleFocusOut],
    ['keydown', handleKeyDown],
    ['keyup', handleKeyUp],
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
    cancelReleaseClearTimer();
    pointerDownActive = false;
    spaceKeyActive = false;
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

/**
 * Replays facade interactions captured while `VersusInteractiveScoreboard` was
 * loading (preset selection, sliders toggle, copy/CSV/JSON export, A/B swap,
 * and lost keyboard focus) onto the newly committed interactive DOM. Returns a
 * cleanup function that cancels any deferred replay timers on early unmount.
 */
export function replayPendingScoreboardInteraction(
  container: HTMLElement | null,
  pending: PendingScoreboardInteraction
): () => void {
  const snapshot: PendingScoreboardInteraction = { ...pending };
  pending.presetTestId = null;
  pending.toggleSliders = false;
  pending.exportAction = null;
  pending.toggleSwap = false;
  pending.focusControl = null;

  if (!container || container.isConnected === false) {
    return () => {};
  }

  const timers: ReturnType<typeof setTimeout>[] = [];
  const actionQueue: Array<() => void> = [];

  if (snapshot.toggleSwap) {
    actionQueue.push(() => {
      const btn = queryLiveScoreboardControl(container, { kind: 'swap' });
      if (btn && typeof btn.click === 'function') {
        btn.click();
      }
    });
  }

  if (snapshot.presetTestId && PRESET_TESTID_RE.test(snapshot.presetTestId)) {
    const testId = snapshot.presetTestId;
    actionQueue.push(() => {
      const btn = queryLiveScoreboardControl(container, {
        kind: 'preset',
        testId,
      });
      if (btn && typeof btn.click === 'function') {
        btn.click();
      }
    });
  }

  if (snapshot.toggleSliders) {
    actionQueue.push(() => {
      const btn = queryLiveScoreboardControl(container, {
        kind: 'toggle-sliders',
      });
      if (btn && typeof btn.click === 'function') {
        btn.click();
      }
    });
  }

  if (snapshot.exportAction) {
    const exportKind = snapshot.exportAction;
    actionQueue.push(() => {
      const btn = queryLiveScoreboardControl(container, { kind: exportKind });
      if (btn && typeof btn.click === 'function') {
        btn.click();
      }
    });
  }

  if (actionQueue.length > 0) {
    actionQueue[0]!();
    const scheduleNext = (nextIndex: number) => {
      if (nextIndex >= actionQueue.length) return;
      const timer = setTimeout(() => {
        if (container.isConnected === false) return;
        actionQueue[nextIndex]!();
        scheduleNext(nextIndex + 1);
      }, 0);
      timers.push(timer);
    };
    scheduleNext(1);
  }

  if (snapshot.focusControl && typeof document !== 'undefined') {
    const active = document.activeElement;
    const focusLost =
      !active ||
      active === document.body ||
      active === document.documentElement ||
      (active as Node).isConnected === false;
    if (focusLost) {
      const targetEl = queryLiveScoreboardControl(
        container,
        snapshot.focusControl
      );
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

function ScoreboardMountCommitEffect({
  containerRef,
  pendingRef,
  replayCleanupRef,
  onBeforeReplay,
  onCommitted,
}: {
  readonly containerRef: React.RefObject<HTMLDivElement | null>;
  readonly pendingRef: React.RefObject<PendingScoreboardInteraction>;
  readonly replayCleanupRef: React.RefObject<(() => void) | null>;
  readonly onBeforeReplay: () => void;
  readonly onCommitted: () => void;
}) {
  useEffect(() => {
    // Detach facade listeners BEFORE replaying synthetic clicks so they never
    // echo back into the facade observer.
    onBeforeReplay();
    const cancelDeferred = replayPendingScoreboardInteraction(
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

export type LazyVersusInteractiveScoreboardProps = ComponentProps<
  typeof VersusInteractiveScoreboard
> & {
  readonly ssrFallback?: ReactNode;
  readonly children?: ReactNode;
};

/**
 * Interaction- and URL-gated client `React.lazy` loader for
 * `VersusInteractiveScoreboard` on `/compare/[versus]` (DOS/Rate#4019).
 *
 * Keeps the server-rendered `VersusScoreboardSsrFacade` on clean
 * `/compare/[versus]` initial loads (0 B eager JS for
 * `VersusInteractiveScoreboard`, `UseCaseWeightBar`, `use-case-weights`,
 * `leaderboard-engine`, `csv-safe`, and `use-deal-radar`), while immediately
 * hydrating when `window.location.search` contains `?preset=`, `?persona=`,
 * `?w=`, or `?weights=`, or on `popstate` / `beforeprint` / first user
 * interaction inside the scoreboard container with interaction capture and
 * replay.
 */
export function LazyVersusInteractiveScoreboard({
  ssrFallback,
  children,
  ...scoreboardProps
}: LazyVersusInteractiveScoreboardProps) {
  const hasNonDefaultInitial = hasNonDefaultScoreboardProps(scoreboardProps);
  const matchupKey = `${scoreboardProps.scoreA.slug}:${scoreboardProps.scoreB.slug}:${scoreboardProps.locale ?? ''}`;
  const [shouldMount, setShouldMount] = useState(hasNonDefaultInitial);
  const [hasCommitted, setHasCommitted] = useState(false);
  const containerRef = useRef<HTMLDivElement | null>(null);
  const isMountedRef = useRef(true);
  const hasCommittedRef = useRef(false);
  const prevMatchupKeyRef = useRef(matchupKey);
  const pointerDownActiveRef = useRef(false);
  const deferredMountRef = useRef(false);
  const facadeCleanupRef = useRef<(() => void) | null>(null);
  const replayCleanupRef = useRef<(() => void) | null>(null);
  const pendingRef = useRef<PendingScoreboardInteraction>(
    createEmptyPendingScoreboardInteraction()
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
    Object.assign(
      pendingRef.current,
      createEmptyPendingScoreboardInteraction()
    );
  }, [matchupKey]);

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
    void loadVersusInteractiveScoreboard()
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
    if (shouldMount) return;
    let shouldHydrateNow = hasNonDefaultInitial;
    if (!shouldHydrateNow) {
      shouldHydrateNow = hasVersusScoreboardUrlParams(readWindowSearch());
    }
    if (shouldHydrateNow) {
      requestMount();
    }
  }, [shouldMount, hasNonDefaultInitial, matchupKey, requestMount]);

  useEffect(() => {
    if (hasCommitted || hasCommittedRef.current) return;
    const stop = observeScoreboardFacadeInteraction(containerRef.current, {
      pending: pendingRef.current,
      onPreload: preloadVersusInteractiveScoreboard,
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
  }, [hasCommitted, matchupKey, requestMount, handlePointerDownChange]);

  useEffect(() => {
    if (shouldMount) return;
    const stopPrint = observeScoreboardBeforePrintMount(requestMount);
    const stopPopState = observeScoreboardPopStateMount(requestMount);
    return () => {
      stopPrint();
      stopPopState();
    };
  }, [shouldMount, requestMount]);

  const resolvedFallback =
    ssrFallback ?? children ?? DEFAULT_SCOREBOARD_FALLBACK;

  return (
    <div ref={containerRef} data-lazy-section="versus-interactive-scoreboard">
      {shouldMount ? (
        <VersusScoreboardErrorBoundary
          key={matchupKey}
          fallback={resolvedFallback}
        >
          <Suspense fallback={resolvedFallback}>
            <InnerVersusInteractiveScoreboard {...scoreboardProps} />
            <ScoreboardMountCommitEffect
              containerRef={containerRef}
              pendingRef={pendingRef}
              replayCleanupRef={replayCleanupRef}
              onBeforeReplay={detachFacadeObserver}
              onCommitted={handleCommitted}
            />
          </Suspense>
        </VersusScoreboardErrorBoundary>
      ) : (
        resolvedFallback
      )}
    </div>
  );
}

export default LazyVersusInteractiveScoreboard;
