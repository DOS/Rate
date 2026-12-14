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
import type ReviewRequestsClient from './ReviewRequestsClient';

type ReviewRequestsClientModule = typeof import('./ReviewRequestsClient');

let requestsModulePromise: Promise<ReviewRequestsClientModule> | null = null;

/**
 * Loads the deferred `ReviewRequestsClient` client chunk on demand while
 * allowing retry if a speculative preload fails due to a transient network error.
 */
function loadReviewRequestsClient(): Promise<ReviewRequestsClientModule> {
  if (!requestsModulePromise) {
    requestsModulePromise = import('./ReviewRequestsClient').catch((err) => {
      requestsModulePromise = null;
      throw err;
    });
  }
  return requestsModulePromise;
}

/**
 * Starts downloading the `ReviewRequestsClient` chunk without unmounting
 * the SSR facade mid-tap on touch devices.
 */
export function preloadReviewRequestsClient(): void {
  void loadReviewRequestsClient().catch(() => {
    // Ignore speculative preload errors; mount path keeps SSR facade on failure.
  });
}

const InnerReviewRequestsClient = React.lazy(loadReviewRequestsClient);

const DEFAULT_REQUESTS_FALLBACK = (
  <div
    className="min-h-[360px]"
    data-testid="review-requests-feed"
    aria-busy="true"
  />
);

interface RequestsErrorBoundaryProps {
  readonly fallback: ReactNode;
  readonly children: ReactNode;
}

interface RequestsErrorBoundaryState {
  readonly hasError: boolean;
}

/**
 * Keeps the functional SSR facade visible if loading or rendering the deferred
 * `ReviewRequestsClient` chunk fails (e.g. offline or stale chunk 404).
 */
class RequestsErrorBoundary extends Component<
  RequestsErrorBoundaryProps,
  RequestsErrorBoundaryState
> {
  state: RequestsErrorBoundaryState = { hasError: false };

  static getDerivedStateFromError(): RequestsErrorBoundaryState {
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
const MAX_CATEGORY_SLUG_LENGTH = 64;
const CONTROL_CHAR_RE = /\p{Cc}+/gu;
const BIDI_AND_FORMAT_RE =
  /[\u061C\u200B-\u200F\u202A-\u202E\u2066-\u2069\uFEFF]+/g;
const LONE_SURROGATE_RE =
  /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g;
const CATEGORY_SLUG_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const MAX_CONTROL_TESTID_LENGTH = 128;
const REQUESTS_CONTROL_TESTID_RE =
  /^review-requests-(?:mode-(?:url|existing)|url-input|title-input|demo-url-btn|question-input|bounty-(?:0|20|50|100)|submit-btn|sort-(?:hot|bounty|newest|answered)|category-(?!filters$)[a-z0-9]+(?:-[a-z0-9]+)*|watch-(?!sync-error$)[a-z0-9_-]{1,64})$/;

function isValidRequestsControlTestId(value: string | null): value is string {
  return (
    typeof value === 'string' &&
    value.length > 0 &&
    value.length <= MAX_CONTROL_TESTID_LENGTH &&
    REQUESTS_CONTROL_TESTID_RE.test(value)
  );
}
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
    .replace(CONTROL_CHAR_RE, '')
    .trim();
}

function isRequestsParamActive(key: string, rawValue: string): boolean {
  const token = cleanParamValue(rawValue).toLowerCase();
  if (!token) return false;
  if (key === 'sort') {
    return token === 'bounty' || token === 'newest' || token === 'answered';
  }
  if (key === 'category') {
    return (
      token !== 'all' &&
      token.length <= MAX_CATEGORY_SLUG_LENGTH &&
      !UNSAFE_KEYS.has(token) &&
      CATEGORY_SLUG_RE.test(token)
    );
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
 * carries any non-default review-requests sort or category parameter (`sort`,
 * `category`) using first-value-wins semantics matching `ReviewRequestsClient`.
 * Unrelated params (`utm_*`, `ref`, etc.) and explicit defaults (`sort=hot`,
 * `category=all`) return `false` so clean visits never eagerly hydrate the
 * client bundle.
 */
export function hasActiveRequestsSearchParams(search: unknown): boolean {
  if (search === null || search === undefined) return false;

  const seen = new Set<string>();
  const inspect = (key: string, value: string): boolean => {
    if (key !== 'sort' && key !== 'category') {
      return false;
    }
    if (seen.has(key)) return false;
    seen.add(key);
    return isRequestsParamActive(key, value);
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
          if (key === 'sort' || key === 'category') {
            if (rawValLen <= MAX_RAW_SEGMENT_VALUE_LENGTH) {
              const value = decodeQueryComponent(search.slice(valStart, end));
              if (inspect(key, value)) return true;
            } else {
              // Oversized param fails closed and blocks duplicate override.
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
    for (const key of ['sort', 'category'] as const) {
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

export interface PendingRequestsInteraction {
  modeTestId: string | null;
  urlValue: string | null;
  titleValue: string | null;
  questionValue: string | null;
  selectionFieldTestId: string | null;
  selectionStart: number | null;
  selectionEnd: number | null;
  clickDemoUrl: boolean;
  bountyTestId: string | null;
  submitComposer: boolean;
  sortTestId: string | null;
  categoryTestId: string | null;
  watchRequestId: string | null;
  focusTestId: string | null;
}

export function createEmptyPendingRequestsInteraction(): PendingRequestsInteraction {
  return {
    modeTestId: null,
    urlValue: null,
    titleValue: null,
    questionValue: null,
    selectionFieldTestId: null,
    selectionStart: null,
    selectionEnd: null,
    clickDemoUrl: false,
    bountyTestId: null,
    submitComposer: false,
    sortTestId: null,
    categoryTestId: null,
    watchRequestId: null,
    focusTestId: null,
  };
}

/**
 * Subscribes to `window`'s `beforeprint` event so printing begins mounting the
 * full client hub cleanly. Returns an idempotent cleanup function.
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
 * active so Back/Forward navigation onto a filtered URL mounts the hub.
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
      active = hasActiveRequestsSearchParams(window.location?.search);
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
 * Resolves an interactive review-requests control `data-testid` from an event
 * target (including nested children inside buttons). Returns `null` for feed
 * cards, reviewer/inspect/rewards navigation links, or non-control regions so
 * normal link clicks never needlessly hydrate the client chunk.
 */
export function detectRequestsControlTestId(
  target: EventTarget | null
): string | null {
  if (!target || typeof target !== 'object') return null;
  const el = target as Element;

  if (typeof el.getAttribute === 'function') {
    const direct = el.getAttribute('data-testid');
    if (isValidRequestsControlTestId(direct)) {
      return direct;
    }
  }

  if (typeof el.closest === 'function') {
    const matched = el.closest('[data-testid^="review-requests-"]');
    if (matched && typeof matched.getAttribute === 'function') {
      const testId = matched.getAttribute('data-testid');
      if (isValidRequestsControlTestId(testId)) {
        return testId;
      }
    }
  }

  return null;
}

function isInsideComposerForm(target: EventTarget | null): boolean {
  if (!target || typeof target !== 'object') return false;
  const el = target as Element;
  if (
    typeof el.getAttribute === 'function' &&
    el.getAttribute('data-testid') === 'review-requests-composer-form'
  ) {
    return true;
  }
  if (typeof el.closest === 'function') {
    return el.closest('[data-testid="review-requests-composer-form"]') !== null;
  }
  return false;
}

function captureComposerFieldValues(
  container: HTMLElement,
  pending: PendingRequestsInteraction
): void {
  if (typeof container.querySelector !== 'function') return;
  const urlInput = container.querySelector<HTMLInputElement>(
    '[data-testid="review-requests-url-input"]'
  );
  if (urlInput && typeof urlInput.value === 'string' && urlInput.value !== '') {
    pending.urlValue = urlInput.value;
  }
  const titleInput = container.querySelector<HTMLInputElement>(
    '[data-testid="review-requests-title-input"]'
  );
  if (
    titleInput &&
    typeof titleInput.value === 'string' &&
    titleInput.value !== ''
  ) {
    pending.titleValue = titleInput.value;
  }
  const questionInput = container.querySelector<HTMLTextAreaElement>(
    '[data-testid="review-requests-question-input"]'
  );
  if (
    questionInput &&
    typeof questionInput.value === 'string' &&
    questionInput.value !== ''
  ) {
    pending.questionValue = questionInput.value;
  }
}

export interface RequestsFacadeObserverOptions {
  readonly pending: PendingRequestsInteraction;
  readonly onPreload: () => void;
  readonly onMount: () => void;
  readonly onPointerDownChange?: (active: boolean) => void;
  readonly onWatchRequest?: (requestId: string) => void;
}

/**
 * Attaches delegated DOM listeners to the SSR facade container until the lazy
 * `ReviewRequestsClient` commits. Interactions are scoped strictly to composer,
 * sort, category, and watch controls so hovering or clicking navigation links
 * never triggers unnecessary chunk loading. Tracks active pointer presses so
 * `focusin` or speculative preloads never unmount a pressed button between
 * `pointerdown` and `click`, and captures in-flight input/clicks/submits/focus
 * for seamless replay upon commit.
 */
export function observeRequestsFacadeInteraction(
  container: HTMLElement | null,
  {
    pending,
    onPreload,
    onMount,
    onPointerDownChange,
    onWatchRequest,
  }: RequestsFacadeObserverOptions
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

  const handlePointerDown = (event: Event) => {
    if (
      detectRequestsControlTestId(event.target) === null &&
      !isInsideComposerForm(event.target)
    ) {
      return;
    }
    cancelPointerUpClearTimer();
    setPointerDown(true);
    onPreload();
  };

  const handleFocusIn = (event: Event) => {
    const controlTestId = detectRequestsControlTestId(event.target);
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
    if (
      related &&
      typeof container.contains === 'function' &&
      !container.contains(related)
    ) {
      pending.focusTestId = null;
    }
  };

  const handleInputOrChange = (event: Event) => {
    const controlTestId = detectRequestsControlTestId(event.target);
    if (
      controlTestId !== 'review-requests-url-input' &&
      controlTestId !== 'review-requests-title-input' &&
      controlTestId !== 'review-requests-question-input'
    ) {
      return;
    }
    const field = event.target as HTMLInputElement | HTMLTextAreaElement | null;
    if (!field || typeof field.value !== 'string') return;
    if (controlTestId === 'review-requests-url-input') {
      pending.urlValue = field.value;
    } else if (controlTestId === 'review-requests-title-input') {
      pending.titleValue = field.value;
    } else {
      pending.questionValue = field.value;
    }
    pending.selectionFieldTestId = controlTestId;
    pending.selectionStart =
      typeof field.selectionStart === 'number' ? field.selectionStart : null;
    pending.selectionEnd =
      typeof field.selectionEnd === 'number' ? field.selectionEnd : null;
    pending.focusTestId = controlTestId;
    onMount();
  };

  const handleKeyDown = (event: Event) => {
    const controlTestId = detectRequestsControlTestId(event.target);
    if (!controlTestId) return;
    pending.focusTestId = controlTestId;
    onMount();
  };

  const handleSubmit = (event: Event) => {
    if (!isInsideComposerForm(event.target)) return;
    if (typeof event.preventDefault === 'function') {
      event.preventDefault();
    }
    captureComposerFieldValues(container, pending);
    pending.submitComposer = true;
    onMount();
  };

  const handleClick = (event: Event) => {
    const controlTestId = detectRequestsControlTestId(event.target);
    if (!controlTestId) {
      cancelPointerUpClearTimer();
      setPointerDown(false);
      return;
    }

    pending.focusTestId = controlTestId;
    if (controlTestId.startsWith('review-requests-mode-')) {
      pending.modeTestId = controlTestId;
    } else if (controlTestId === 'review-requests-demo-url-btn') {
      pending.clickDemoUrl = true;
    } else if (controlTestId.startsWith('review-requests-bounty-')) {
      pending.bountyTestId = controlTestId;
    } else if (controlTestId === 'review-requests-submit-btn') {
      if (typeof event.preventDefault === 'function') {
        event.preventDefault();
      }
      captureComposerFieldValues(container, pending);
      pending.submitComposer = true;
    } else if (controlTestId.startsWith('review-requests-sort-')) {
      pending.sortTestId = controlTestId;
    } else if (controlTestId.startsWith('review-requests-category-')) {
      pending.categoryTestId = controlTestId;
    } else if (controlTestId.startsWith('review-requests-watch-')) {
      const requestId = controlTestId.slice('review-requests-watch-'.length);
      if (requestId) {
        pending.watchRequestId = requestId;
        onWatchRequest?.(requestId);
      }
    }

    cancelPointerUpClearTimer();
    setPointerDown(false);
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

function applyNativeFieldValue(
  field: HTMLInputElement | HTMLTextAreaElement | null,
  nextValue: string,
  kind: 'input' | 'textarea'
): boolean {
  if (!field) return false;
  if (field.value === nextValue) return false;

  try {
    const proto =
      kind === 'textarea'
        ? typeof HTMLTextAreaElement !== 'undefined'
          ? HTMLTextAreaElement.prototype
          : Object.getPrototypeOf(field)
        : typeof HTMLInputElement !== 'undefined'
          ? HTMLInputElement.prototype
          : Object.getPrototypeOf(field);
    const setter = proto
      ? Object.getOwnPropertyDescriptor(proto, 'value')?.set
      : undefined;
    if (typeof setter === 'function') {
      setter.call(field, nextValue);
    } else {
      field.value = nextValue;
    }
    if (
      typeof Event === 'function' &&
      typeof field.dispatchEvent === 'function'
    ) {
      field.dispatchEvent(new Event('input', { bubbles: true }));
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
  if (!isValidRequestsControlTestId(testId)) return null;
  if (typeof container.querySelector !== 'function') return null;
  return container.querySelector<T>(`[data-testid="${testId}"]`);
}

/**
 * Replays any facade interactions captured while `ReviewRequestsClient` was
 * still loading (mode switch, typed URL/title/question, demo link, bounty,
 * sort/category filter click, composer submit, or lost focus) onto the newly
 * committed interactive DOM. Returns a cleanup function that cancels any
 * scheduled deferred replay timers if the container unmounts early.
 */
export function replayPendingRequestsInteraction(
  container: HTMLElement | null,
  pending: PendingRequestsInteraction
): () => void {
  const snapshot: PendingRequestsInteraction = { ...pending };
  pending.modeTestId = null;
  pending.urlValue = null;
  pending.titleValue = null;
  pending.questionValue = null;
  pending.selectionFieldTestId = null;
  pending.selectionStart = null;
  pending.selectionEnd = null;
  pending.clickDemoUrl = false;
  pending.bountyTestId = null;
  pending.submitComposer = false;
  pending.sortTestId = null;
  pending.categoryTestId = null;
  pending.watchRequestId = null;
  pending.focusTestId = null;

  if (!container || container.isConnected === false) {
    return () => {};
  }

  const timers: ReturnType<typeof setTimeout>[] = [];
  let appliedControlledField = false;

  const dispatchControlClick = (testId: string) => {
    if (container.isConnected === false) return;
    const btn = querySafeControl<HTMLElement>(container, testId);
    if (btn && typeof btn.click === 'function') {
      btn.click();
    }
  };

  const switchedToExisting =
    snapshot.modeTestId === 'review-requests-mode-existing';
  if (snapshot.modeTestId) {
    dispatchControlClick(snapshot.modeTestId);
  }

  if (snapshot.urlValue !== null && !switchedToExisting) {
    const urlInput = querySafeControl<HTMLInputElement>(
      container,
      'review-requests-url-input'
    );
    if (applyNativeFieldValue(urlInput, snapshot.urlValue, 'input')) {
      appliedControlledField = true;
    }
  }

  if (snapshot.questionValue !== null) {
    const questionInput = querySafeControl<HTMLTextAreaElement>(
      container,
      'review-requests-question-input'
    );
    if (
      applyNativeFieldValue(questionInput, snapshot.questionValue, 'textarea')
    ) {
      appliedControlledField = true;
    }
  }

  const clickQueue: string[] = [];
  if (snapshot.clickDemoUrl) clickQueue.push('review-requests-demo-url-btn');
  if (snapshot.bountyTestId) clickQueue.push(snapshot.bountyTestId);
  if (snapshot.sortTestId) clickQueue.push(snapshot.sortTestId);
  if (snapshot.categoryTestId) clickQueue.push(snapshot.categoryTestId);
  if (snapshot.submitComposer) clickQueue.push('review-requests-submit-btn');

  const needsMacrotaskBeforeClicks =
    appliedControlledField || switchedToExisting;

  const scheduleNext = (nextIndex: number) => {
    if (nextIndex >= clickQueue.length) return;
    const timer = setTimeout(() => {
      if (container.isConnected === false) return;
      dispatchControlClick(clickQueue[nextIndex]!);
      scheduleNext(nextIndex + 1);
    }, 0);
    timers.push(timer);
  };

  if (switchedToExisting && snapshot.titleValue !== null) {
    const titleVal = snapshot.titleValue;
    const timer = setTimeout(() => {
      if (container.isConnected === false) return;
      const titleInput = querySafeControl<HTMLInputElement>(
        container,
        'review-requests-title-input'
      );
      applyNativeFieldValue(titleInput, titleVal, 'input');
      if (clickQueue.length > 0) {
        scheduleNext(0);
      }
    }, 0);
    timers.push(timer);
  } else if (clickQueue.length > 0) {
    let idx = 0;
    if (!needsMacrotaskBeforeClicks) {
      dispatchControlClick(clickQueue[0]!);
      idx = 1;
    }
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
          snapshot.selectionFieldTestId === snapshot.focusTestId &&
          (snapshot.focusTestId === 'review-requests-url-input' ||
            snapshot.focusTestId === 'review-requests-title-input' ||
            snapshot.focusTestId === 'review-requests-question-input') &&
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

function RequestsMountCommitEffect({
  containerRef,
  pendingRef,
  replayCleanupRef,
  onBeforeReplay,
  onCommitted,
}: {
  readonly containerRef: React.RefObject<HTMLDivElement | null>;
  readonly pendingRef: React.RefObject<PendingRequestsInteraction>;
  readonly replayCleanupRef: React.RefObject<(() => void) | null>;
  readonly onBeforeReplay: () => void;
  readonly onCommitted: () => void;
}) {
  useEffect(() => {
    // Detach facade listeners BEFORE replaying synthetic input/click/focus
    // events so they never echo back into the facade observer.
    onBeforeReplay();
    const cancelDeferred = replayPendingRequestsInteraction(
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

export type LazyReviewRequestsClientProps = ComponentProps<
  typeof ReviewRequestsClient
> & {
  readonly children?: ReactNode;
};

/**
 * Interaction-gated client `React.lazy` loader for `ReviewRequestsClient`
 * (DOS/Rate#3976).
 *
 * The server renders an exact SSR-parity facade as `children` (composer card,
 * sort/category pills, initial feed cards with `@media screen` containment,
 * 5-star ratings, crawlable `<IntentLink>` anchors, and sticky sidebar) while
 * this thin React-only wrapper defers `ReviewRequestsClient` until the visitor
 * interacts with hub controls, lands on a URL with active `?sort=`/`?category=`
 * query params, or prints. Never calls `useSearchParams()` so `/requests` keeps
 * ISR (`revalidate = 60`).
 */
export default function LazyReviewRequestsClient({
  children,
  ...requestsProps
}: LazyReviewRequestsClientProps) {
  const [shouldMount, setShouldMount] = useState(false);
  const [hasCommitted, setHasCommitted] = useState(false);
  const [pendingWatchRequestId, setPendingWatchRequestId] = useState<
    string | null
  >(null);
  const containerRef = useRef<HTMLDivElement | null>(null);
  const isMountedRef = useRef(true);
  const pointerDownActiveRef = useRef(false);
  const deferredMountRef = useRef(false);
  const facadeCleanupRef = useRef<(() => void) | null>(null);
  const replayCleanupRef = useRef<(() => void) | null>(null);
  const pendingRef = useRef<PendingRequestsInteraction>(
    createEmptyPendingRequestsInteraction()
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
    void loadReviewRequestsClient()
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

  // Immediately hydrate when the landing URL already carries active sort or
  // category query params, without calling `useSearchParams()` so `/requests`
  // remains statically cached / ISR (`revalidate = 60`).
  useEffect(() => {
    if (shouldMount) return;
    let hasActiveParams = false;
    if (typeof window !== 'undefined') {
      try {
        hasActiveParams = hasActiveRequestsSearchParams(window.location.search);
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
    const stop = observeRequestsFacadeInteraction(containerRef.current, {
      pending: pendingRef.current,
      onPreload: preloadReviewRequestsClient,
      onMount: requestMount,
      onPointerDownChange: handlePointerDownChange,
      onWatchRequest: setPendingWatchRequestId,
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

  const resolvedFallback = children ?? DEFAULT_REQUESTS_FALLBACK;

  return (
    <div ref={containerRef} data-lazy-section="review-requests">
      {shouldMount ? (
        <RequestsErrorBoundary fallback={resolvedFallback}>
          <Suspense fallback={resolvedFallback}>
            <InnerReviewRequestsClient
              {...requestsProps}
              initialPendingWatchRequestId={
                pendingWatchRequestId ??
                requestsProps.initialPendingWatchRequestId
              }
            />
            <RequestsMountCommitEffect
              containerRef={containerRef}
              pendingRef={pendingRef}
              replayCleanupRef={replayCleanupRef}
              onBeforeReplay={detachFacadeObserver}
              onCommitted={handleCommitted}
            />
          </Suspense>
        </RequestsErrorBoundary>
      ) : (
        resolvedFallback
      )}
    </div>
  );
}
