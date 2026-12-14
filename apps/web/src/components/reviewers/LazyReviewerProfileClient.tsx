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
import type ReviewerProfileClient from './ReviewerProfileClient';

type ReviewerProfileClientModule = typeof import('./ReviewerProfileClient');

let profileClientModulePromise: Promise<ReviewerProfileClientModule> | null =
  null;

/**
 * Loads the deferred `ReviewerProfileClient` client chunk on demand while
 * allowing retry if a speculative preload fails due to a transient network error.
 */
function loadReviewerProfileClient(): Promise<ReviewerProfileClientModule> {
  if (!profileClientModulePromise) {
    profileClientModulePromise = import('./ReviewerProfileClient').catch(
      (err) => {
        profileClientModulePromise = null;
        throw err;
      }
    );
  }
  return profileClientModulePromise;
}

/**
 * Starts downloading the `ReviewerProfileClient` chunk without unmounting
 * the SSR facade mid-tap on touch devices.
 */
export function preloadReviewerProfileClient(): void {
  void loadReviewerProfileClient().catch(() => {
    // Ignore speculative preload errors; mount path keeps SSR facade on failure.
  });
}

const InnerReviewerProfileClient = React.lazy(loadReviewerProfileClient);

const DEFAULT_PROFILE_FALLBACK = (
  <div
    data-testid="reviewer-profile-loading"
    aria-busy="true"
    style={{ minHeight: '320px' }}
  />
);

interface ProfileErrorBoundaryProps {
  readonly fallback: ReactNode;
  readonly children: ReactNode;
}

interface ProfileErrorBoundaryState {
  readonly hasError: boolean;
}

/**
 * Keeps the functional SSR facade visible if loading or rendering the deferred
 * `ReviewerProfileClient` chunk fails (e.g. offline or stale chunk 404).
 */
class ReviewerProfileErrorBoundary extends Component<
  ProfileErrorBoundaryProps,
  ProfileErrorBoundaryState
> {
  state: ProfileErrorBoundaryState = { hasError: false };

  static getDerivedStateFromError(): ProfileErrorBoundaryState {
    return { hasError: true };
  }

  override render() {
    if (this.state.hasError) {
      return this.props.fallback;
    }
    return this.props.children;
  }
}

export type ReviewerProfileFacadeMode = 'member' | 'expert';

const MAX_RAW_SEARCH_STRING_LENGTH = 16_384;
const MAX_SEARCH_PARAMS_SCAN = 512;
const MAX_RAW_SEGMENT_KEY_LENGTH = 768;
const MAX_RAW_SEGMENT_VALUE_LENGTH = 12_288;
const MAX_PENDING_REVIEW_ACTIONS = 16;

const CONTROL_CHAR_RE = /\p{Cc}+/gu;
const BIDI_AND_FORMAT_RE =
  /[\u061C\u200B-\u200F\u202A-\u202E\u2066-\u2069\uFEFF]+/g;
const HAS_LONE_SURROGATE_RE =
  /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;
const LONE_SURROGATE_RE =
  /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g;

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

function cleanScalarParamValue(raw: string): string {
  if (HAS_LONE_SURROGATE_RE.test(raw)) return '';
  return raw
    .replace(BIDI_AND_FORMAT_RE, '')
    .replace(CONTROL_CHAR_RE, '')
    .trim()
    .toLowerCase();
}

function cleanQueryParamValue(raw: string): string {
  return raw
    .replace(LONE_SURROGATE_RE, '')
    .replace(BIDI_AND_FORMAT_RE, '')
    .replace(CONTROL_CHAR_RE, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function isReviewerParamActive(
  key: string,
  rawValue: string,
  mode: ReviewerProfileFacadeMode
): boolean {
  if (key === 'q') {
    return cleanQueryParamValue(rawValue).length > 0;
  }
  const token = cleanScalarParamValue(rawValue);
  if (!token || UNSAFE_KEYS.has(token)) return false;
  if (key === 'filter') {
    return mode === 'member' && token === 'verified';
  }
  if (key === 'sort') {
    if (mode === 'expert') {
      return token === 'rating_desc';
    }
    return token === 'rating_desc' || token === 'helpful';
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
 * Checks whether a query string, URLSearchParams, or search-param record
 * carries any non-default reviewer profile filter, sort, or search parameter
 * (`filter`, `sort`, `q`) using first-value-wins semantics matching
 * `parseReviewerProfileUrlState` and `normalizeReviewerProfileUrlStateForMode`.
 * Unrelated params (`utm_*`, `ref`, etc.) and explicit defaults (`filter=all`,
 * `sort=newest`, empty `q=`) return `false` so clean visits never eagerly
 * hydrate the reviewer profile bundle.
 */
export function hasActiveReviewerProfileSearchParams(
  search: unknown,
  mode: ReviewerProfileFacadeMode = 'member'
): boolean {
  if (search === null || search === undefined) return false;
  const safeMode: ReviewerProfileFacadeMode =
    mode === 'expert' ? 'expert' : 'member';

  const seen = new Set<string>();
  const inspect = (key: string, value: string): boolean => {
    if (key !== 'filter' && key !== 'sort' && key !== 'q') {
      return false;
    }
    if (seen.has(key)) return false;
    seen.add(key);
    return isReviewerParamActive(key, value, safeMode);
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
          if (key === 'filter' || key === 'sort' || key === 'q') {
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
    for (const key of ['filter', 'sort', 'q'] as const) {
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

export type ReviewerControlDescriptor =
  | {
      readonly kind: 'search';
      readonly id: 'reviewer-member-search' | 'reviewer-expert-search';
    }
  | {
      readonly kind: 'sort';
      readonly id: 'reviewer-member-sort' | 'reviewer-expert-sort';
    }
  | { readonly kind: 'filter'; readonly index: 0 | 1 }
  | {
      readonly kind: 'review_action';
      readonly articleIndex: number;
      readonly action: 'helpful' | 'super';
    }
  | { readonly kind: 'claim_tab'; readonly index: 0 | 1 }
  | { readonly kind: 'claim_email'; readonly id: 'expert-claim-email' }
  | { readonly kind: 'claim_domain'; readonly id: 'expert-claim-domain' }
  | { readonly kind: 'claim_submit' };

export interface PendingReviewAction {
  readonly articleIndex: number;
  readonly action: 'helpful' | 'super';
}

export interface PendingReviewerInteraction {
  query: string | null;
  searchInputId: 'reviewer-member-search' | 'reviewer-expert-search' | null;
  sortValue: string | null;
  sortSelectId: 'reviewer-member-sort' | 'reviewer-expert-sort' | null;
  filterIndex: 0 | 1 | null;
  reviewActions: PendingReviewAction[];
  claimTabIndex: 0 | 1 | null;
  claimEmail: string | null;
  claimDomain: string | null;
  submitClaim: boolean;
  selectionStart: number | null;
  selectionEnd: number | null;
  focusControl: ReviewerControlDescriptor | null;
}

export function createEmptyPendingReviewerInteraction(): PendingReviewerInteraction {
  return {
    query: null,
    searchInputId: null,
    sortValue: null,
    sortSelectId: null,
    filterIndex: null,
    reviewActions: [],
    claimTabIndex: null,
    claimEmail: null,
    claimDomain: null,
    submitClaim: false,
    selectionStart: null,
    selectionEnd: null,
    focusControl: null,
  };
}

/**
 * Subscribes to `window`'s `beforeprint` event so printing begins mounting the
 * full profile client cleanly. Returns an idempotent cleanup function.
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
 * active so Back/Forward navigation onto a filtered URL mounts the client.
 */
export function observePopStateMount(
  onMount: () => void,
  mode: ReviewerProfileFacadeMode = 'member'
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
    let active = false;
    try {
      active = hasActiveReviewerProfileSearchParams(
        window.location?.search,
        mode
      );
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

function readElementAttr(el: Element | null, name: string): string | null {
  if (!el || typeof el.getAttribute !== 'function') return null;
  try {
    return el.getAttribute(name);
  } catch {
    return null;
  }
}

function indexInList(list: ArrayLike<Element> | null, target: Element): number {
  if (!list) return -1;
  for (let i = 0; i < list.length; i += 1) {
    if (list[i] === target) return i;
  }
  return -1;
}

/**
 * Resolves an interactive reviewer profile control descriptor from an event
 * target (including nested elements inside buttons/tabs). Returns `null` for
 * navigation links (`<a>`), cards, badges, and static copy so normal link
 * clicks never needlessly hydrate the profile bundle.
 */
export function detectReviewerControl(
  target: EventTarget | null,
  container: HTMLElement | null = null
): ReviewerControlDescriptor | null {
  if (!target || typeof target !== 'object') return null;
  const el = target as Element;

  // Never treat navigation anchors as interactive profile-state controls.
  if (typeof el.closest === 'function' && el.closest('a[href]')) {
    return null;
  }

  const directId = readElementAttr(el, 'id');
  if (
    directId === 'reviewer-member-search' ||
    directId === 'reviewer-expert-search'
  ) {
    return { kind: 'search', id: directId };
  }
  if (
    directId === 'reviewer-member-sort' ||
    directId === 'reviewer-expert-sort'
  ) {
    return { kind: 'sort', id: directId };
  }
  if (directId === 'expert-claim-email') {
    return { kind: 'claim_email', id: 'expert-claim-email' };
  }
  if (directId === 'expert-claim-domain') {
    return { kind: 'claim_domain', id: 'expert-claim-domain' };
  }

  if (typeof el.closest !== 'function') return null;

  const button = el.closest('button');
  if (!button) return null;

  const filterGroup = button.closest(
    '[data-testid="reviewer-reviews-toolbar"] [role="group"]'
  );
  if (filterGroup && typeof filterGroup.querySelectorAll === 'function') {
    const idx = indexInList(filterGroup.querySelectorAll('button'), button);
    if (idx === 0 || idx === 1) {
      return { kind: 'filter', index: idx };
    }
  }

  const tablist = button.closest(
    '[data-testid="expert-claim-card"] [role="tablist"]'
  );
  if (tablist && typeof tablist.querySelectorAll === 'function') {
    const idx = indexInList(tablist.querySelectorAll('[role="tab"]'), button);
    if (idx === 0 || idx === 1) {
      return { kind: 'claim_tab', index: idx };
    }
  }

  if (
    readElementAttr(button, 'type') === 'submit' &&
    button.closest('[data-testid="expert-claim-card"] form')
  ) {
    return { kind: 'claim_submit' };
  }

  const article = button.closest('article');
  if (article && typeof article.querySelectorAll === 'function') {
    const btnIdx = indexInList(article.querySelectorAll('button'), button);
    if (btnIdx === 0 || btnIdx === 1) {
      const rootScope =
        container ??
        (article.closest(
          '[data-lazy-section="reviewer-profile"]'
        ) as HTMLElement | null) ??
        (article.closest(
          '[data-testid="reviewer-profile-member"]'
        ) as HTMLElement | null);
      if (rootScope && typeof rootScope.querySelectorAll === 'function') {
        const articleIdx = indexInList(
          rootScope.querySelectorAll('article'),
          article
        );
        if (articleIdx >= 0) {
          return {
            kind: 'review_action',
            articleIndex: articleIdx,
            action: btnIdx === 0 ? 'helpful' : 'super',
          };
        }
      }
    }
  }

  return null;
}

function isInsideInteractiveRegion(
  target: EventTarget | null,
  container: HTMLElement | null
): boolean {
  if (detectReviewerControl(target, container) !== null) return true;
  if (!target || typeof target !== 'object') return false;
  const el = target as Element;
  if (typeof el.closest !== 'function') return false;
  if (el.closest('a[href]')) return false;
  return (
    el.closest('[data-testid="reviewer-reviews-toolbar"]') !== null ||
    el.closest('[data-testid="expert-claim-card"] form') !== null
  );
}

export interface ReviewerFacadeObserverOptions {
  readonly pending: PendingReviewerInteraction;
  readonly onPreload: () => void;
  readonly onMount: () => void;
  readonly onPointerDownChange?: (active: boolean) => void;
}

/**
 * Attaches delegated DOM listeners to the SSR facade container until the lazy
 * `ReviewerProfileClient` commits. Interactions are scoped strictly to the
 * toolbar, review action buttons, and expert claim form so clicking or hovering
 * navigation links never triggers unnecessary chunk loading. Tracks active
 * pointer presses so `focusin` or speculative preloads never unmount a pressed
 * button between `pointerdown` and `click`, and captures in-flight
 * inputs/selects/clicks/submits/focus for seamless replay upon commit.
 */
export function observeReviewerFacadeInteraction(
  container: HTMLElement | null,
  {
    pending,
    onPreload,
    onMount,
    onPointerDownChange,
  }: ReviewerFacadeObserverOptions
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
    pointerUpClearTimer = setTimeout(() => {
      pointerUpClearTimer = null;
      setPointerDown(false);
    }, 0);
  };

  const handlePointerCancel = () => {
    cancelPointerUpClearTimer();
    setPointerDown(false);
  };

  const hoverTargets: HTMLElement[] = [];
  if (typeof container.querySelector === 'function') {
    const toolbarEl = container.querySelector<HTMLElement>(
      '[data-testid="reviewer-reviews-toolbar"]'
    );
    if (toolbarEl) hoverTargets.push(toolbarEl);
    const claimFormEl = container.querySelector<HTMLElement>(
      '[data-testid="expert-claim-card"] form'
    );
    if (claimFormEl) hoverTargets.push(claimFormEl);
  }

  const handlePointerEnter = (event: Event) => {
    const pointerType = (event as PointerEvent).pointerType;
    if (pointerType === 'touch' || pointerDownActive) {
      onPreload();
      return;
    }
    onMount();
  };

  const handlePointerDown = (event: Event) => {
    if (!isInsideInteractiveRegion(event.target, container)) return;
    cancelPointerUpClearTimer();
    setPointerDown(true);
    onPreload();
  };

  const handleFocusIn = (event: Event) => {
    const control = detectReviewerControl(event.target, container);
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

  const captureInputControl = (
    control: ReviewerControlDescriptor,
    target: EventTarget | null
  ) => {
    if (control.kind === 'search') {
      const input = target as HTMLInputElement | null;
      if (!input || typeof input.value !== 'string') return;
      pending.query = input.value;
      pending.searchInputId = control.id;
      pending.selectionStart =
        typeof input.selectionStart === 'number' ? input.selectionStart : null;
      pending.selectionEnd =
        typeof input.selectionEnd === 'number' ? input.selectionEnd : null;
      pending.focusControl = control;
    } else if (control.kind === 'sort') {
      const select = target as HTMLSelectElement | null;
      if (!select || typeof select.value !== 'string') return;
      pending.sortValue = select.value;
      pending.sortSelectId = control.id;
      pending.focusControl = control;
    } else if (control.kind === 'claim_email') {
      const input = target as HTMLInputElement | null;
      if (!input || typeof input.value !== 'string') return;
      pending.claimEmail = input.value;
      pending.selectionStart =
        typeof input.selectionStart === 'number' ? input.selectionStart : null;
      pending.selectionEnd =
        typeof input.selectionEnd === 'number' ? input.selectionEnd : null;
      pending.focusControl = control;
    } else if (control.kind === 'claim_domain') {
      const input = target as HTMLInputElement | null;
      if (!input || typeof input.value !== 'string') return;
      pending.claimDomain = input.value;
      pending.selectionStart =
        typeof input.selectionStart === 'number' ? input.selectionStart : null;
      pending.selectionEnd =
        typeof input.selectionEnd === 'number' ? input.selectionEnd : null;
      pending.focusControl = control;
    }
  };

  const handleInputOrChange = (event: Event) => {
    const control = detectReviewerControl(event.target, container);
    if (
      !control ||
      (control.kind !== 'search' &&
        control.kind !== 'sort' &&
        control.kind !== 'claim_email' &&
        control.kind !== 'claim_domain')
    ) {
      return;
    }
    captureInputControl(control, event.target);
    onMount();
  };

  const handleKeyDown = (event: Event) => {
    const control = detectReviewerControl(event.target, container);
    if (!control) return;
    pending.focusControl = control;
    onMount();
  };

  const snapshotClaimFields = () => {
    if (typeof container.querySelector !== 'function') return;
    const emailInput = container.querySelector<HTMLInputElement>(
      '#expert-claim-email'
    );
    if (emailInput && typeof emailInput.value === 'string') {
      pending.claimEmail = emailInput.value;
    }
    const domainInput = container.querySelector<HTMLInputElement>(
      '#expert-claim-domain'
    );
    if (domainInput && typeof domainInput.value === 'string') {
      pending.claimDomain = domainInput.value;
    }
  };

  const handleSubmit = (event: Event) => {
    const target = event.target as Element | null;
    if (
      !target ||
      typeof target.closest !== 'function' ||
      !target.closest('[data-testid="expert-claim-card"] form')
    ) {
      return;
    }
    if (typeof event.preventDefault === 'function') {
      event.preventDefault();
    }
    snapshotClaimFields();
    pending.submitClaim = true;
    onMount();
  };

  const handleClick = (event: Event) => {
    cancelPointerUpClearTimer();
    const control = detectReviewerControl(event.target, container);
    if (!control) {
      setPointerDown(false);
      return;
    }

    pending.focusControl = control;
    if (control.kind === 'filter') {
      pending.filterIndex = control.index;
    } else if (control.kind === 'review_action') {
      if (pending.reviewActions.length < MAX_PENDING_REVIEW_ACTIONS) {
        pending.reviewActions.push({
          articleIndex: control.articleIndex,
          action: control.action,
        });
      }
    } else if (control.kind === 'claim_tab') {
      pending.claimTabIndex = control.index;
    } else if (control.kind === 'claim_submit') {
      if (typeof event.preventDefault === 'function') {
        event.preventDefault();
      }
      snapshotClaimFields();
      pending.submitClaim = true;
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

  const attachedHoverTargets: HTMLElement[] = [];
  for (const target of hoverTargets) {
    if (typeof target.addEventListener === 'function') {
      try {
        target.addEventListener('pointerenter', handlePointerEnter);
        attachedHoverTargets.push(target);
      } catch {
        // Ignore attachment errors in non-standard environments.
      }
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
    for (const target of attachedHoverTargets) {
      if (typeof target.removeEventListener === 'function') {
        try {
          target.removeEventListener('pointerenter', handlePointerEnter);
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

function resolveControlElement(
  container: HTMLElement,
  control: ReviewerControlDescriptor | null
): HTMLElement | null {
  if (!control) return null;
  if (
    control.kind === 'search' ||
    control.kind === 'sort' ||
    control.kind === 'claim_email' ||
    control.kind === 'claim_domain'
  ) {
    if (typeof container.querySelector !== 'function') return null;
    return container.querySelector<HTMLElement>(`#${control.id}`);
  }
  if (control.kind === 'filter') {
    if (typeof container.querySelectorAll !== 'function') return null;
    const buttons = container.querySelectorAll<HTMLElement>(
      '[data-testid="reviewer-reviews-toolbar"] [role="group"] button'
    );
    return buttons[control.index] ?? null;
  }
  if (control.kind === 'claim_tab') {
    if (typeof container.querySelectorAll !== 'function') return null;
    const tabs = container.querySelectorAll<HTMLElement>(
      '[data-testid="expert-claim-card"] [role="tablist"] [role="tab"]'
    );
    return tabs[control.index] ?? null;
  }
  if (control.kind === 'claim_submit') {
    if (typeof container.querySelector !== 'function') return null;
    return container.querySelector<HTMLElement>(
      '[data-testid="expert-claim-card"] form button[type="submit"]'
    );
  }
  if (control.kind === 'review_action') {
    if (typeof container.querySelectorAll !== 'function') return null;
    const articles = container.querySelectorAll<HTMLElement>('article');
    const article = articles[control.articleIndex];
    if (!article || typeof article.querySelectorAll !== 'function') return null;
    const buttons = article.querySelectorAll<HTMLElement>('button');
    return buttons[control.action === 'helpful' ? 0 : 1] ?? null;
  }
  return null;
}

/**
 * Replays any facade interactions captured while `ReviewerProfileClient` was
 * still loading (typed search query, sort select change, filter button click,
 * per-review helpful/super-upvote click, claim tab/input/submit, or lost focus)
 * onto the newly committed interactive DOM. Returns a cleanup function that
 * cancels any scheduled deferred replay timers if the container unmounts early.
 */
export function replayPendingReviewerInteraction(
  container: HTMLElement | null,
  pending: PendingReviewerInteraction
): () => void {
  const snapshot: PendingReviewerInteraction = {
    ...pending,
    reviewActions: [...pending.reviewActions],
  };

  pending.query = null;
  pending.searchInputId = null;
  pending.sortValue = null;
  pending.sortSelectId = null;
  pending.filterIndex = null;
  pending.reviewActions = [];
  pending.claimTabIndex = null;
  pending.claimEmail = null;
  pending.claimDomain = null;
  pending.submitClaim = false;
  pending.selectionStart = null;
  pending.selectionEnd = null;
  pending.focusControl = null;

  if (!container || container.isConnected === false) {
    return () => {};
  }

  const timers: ReturnType<typeof setTimeout>[] = [];

  // 1. Replay per-review helpful / super-upvote clicks while items are still in
  // their initial default SSR order.
  for (const act of snapshot.reviewActions) {
    const btn = resolveControlElement(container, {
      kind: 'review_action',
      articleIndex: act.articleIndex,
      action: act.action,
    });
    if (btn && typeof btn.click === 'function') {
      btn.click();
    }
  }

  // 2. Replay review toolbar filter, sort, and search inputs.
  if (snapshot.filterIndex !== null) {
    const filterBtn = resolveControlElement(container, {
      kind: 'filter',
      index: snapshot.filterIndex,
    });
    if (filterBtn && typeof filterBtn.click === 'function') {
      filterBtn.click();
    }
  }

  if (snapshot.sortValue !== null && snapshot.sortSelectId !== null) {
    const sortSelect = resolveControlElement(container, {
      kind: 'sort',
      id: snapshot.sortSelectId,
    }) as HTMLSelectElement | null;
    applyNativeSelectValue(sortSelect, snapshot.sortValue);
  }

  if (snapshot.query !== null && snapshot.searchInputId !== null) {
    const searchInput = resolveControlElement(container, {
      kind: 'search',
      id: snapshot.searchInputId,
    }) as HTMLInputElement | null;
    applyNativeInputValue(searchInput, snapshot.query);
  }

  // 3. Replay expert claim tab switch, email/domain input, and form submit.
  let switchedClaimTab = false;
  if (snapshot.claimTabIndex !== null) {
    const tabBtn = resolveControlElement(container, {
      kind: 'claim_tab',
      index: snapshot.claimTabIndex,
    });
    if (tabBtn && typeof tabBtn.click === 'function') {
      tabBtn.click();
      switchedClaimTab = true;
    }
  }

  const applyClaimFields = () => {
    if (container.isConnected === false) return false;
    let changed = false;
    if (snapshot.claimEmail !== null) {
      const emailInput = resolveControlElement(container, {
        kind: 'claim_email',
        id: 'expert-claim-email',
      }) as HTMLInputElement | null;
      changed =
        applyNativeInputValue(emailInput, snapshot.claimEmail) || changed;
    }
    if (snapshot.claimDomain !== null) {
      const domainInput = resolveControlElement(container, {
        kind: 'claim_domain',
        id: 'expert-claim-domain',
      }) as HTMLInputElement | null;
      changed =
        applyNativeInputValue(domainInput, snapshot.claimDomain) || changed;
    }
    return changed;
  };

  let claimFieldChanged = false;
  if (switchedClaimTab && snapshot.claimDomain !== null) {
    const domainTimer = setTimeout(() => {
      if (container.isConnected === false) return;
      applyClaimFields();
      if (snapshot.submitClaim) {
        const submitTimer = setTimeout(() => {
          if (container.isConnected === false) return;
          const submitBtn = resolveControlElement(container, {
            kind: 'claim_submit',
          });
          if (submitBtn && typeof submitBtn.click === 'function') {
            submitBtn.click();
          }
        }, 0);
        timers.push(submitTimer);
      }
    }, 0);
    timers.push(domainTimer);
  } else {
    claimFieldChanged = applyClaimFields();
    if (snapshot.submitClaim) {
      const dispatchSubmit = () => {
        if (container.isConnected === false) return;
        const submitBtn = resolveControlElement(container, {
          kind: 'claim_submit',
        });
        if (submitBtn && typeof submitBtn.click === 'function') {
          submitBtn.click();
        }
      };
      if (claimFieldChanged || switchedClaimTab) {
        timers.push(setTimeout(dispatchSubmit, 0));
      } else {
        dispatchSubmit();
      }
    }
  }

  // 4. Restore focus only when the swap dropped it to document root or a
  // detached facade node; never steal focus from another connected control.
  if (snapshot.focusControl && typeof document !== 'undefined') {
    const active = document.activeElement;
    const focusLost =
      !active ||
      active === document.body ||
      active === document.documentElement ||
      (active as Node).isConnected === false;
    if (focusLost) {
      const targetEl = resolveControlElement(container, snapshot.focusControl);
      if (targetEl && typeof targetEl.focus === 'function') {
        targetEl.focus();
        if (
          (snapshot.focusControl.kind === 'search' ||
            snapshot.focusControl.kind === 'claim_email' ||
            snapshot.focusControl.kind === 'claim_domain') &&
          snapshot.selectionStart !== null &&
          typeof (targetEl as HTMLInputElement).setSelectionRange === 'function'
        ) {
          try {
            (targetEl as HTMLInputElement).setSelectionRange(
              snapshot.selectionStart,
              snapshot.selectionEnd ?? snapshot.selectionStart
            );
          } catch {
            // Ignore selection restoration errors on unsupported inputs.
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

function ReviewerMountCommitEffect({
  containerRef,
  pendingRef,
  replayCleanupRef,
  onBeforeReplay,
  onCommitted,
}: {
  readonly containerRef: React.RefObject<HTMLDivElement | null>;
  readonly pendingRef: React.RefObject<PendingReviewerInteraction>;
  readonly replayCleanupRef: React.RefObject<(() => void) | null>;
  readonly onBeforeReplay: () => void;
  readonly onCommitted: () => void;
}) {
  useEffect(() => {
    onBeforeReplay();
    const cancelDeferred = replayPendingReviewerInteraction(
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

export type LazyReviewerProfileClientProps = ComponentProps<
  typeof ReviewerProfileClient
> & {
  readonly children?: ReactNode;
};

/**
 * Interaction-gated client `React.lazy` loader for `ReviewerProfileClient`
 * (DOS/Rate#3977).
 *
 * The server renders a 100% SSR-parity facade as `children` covering both
 * `external_expert` / `verified_expert` and `rate_member` profiles (hero card,
 * stats grid, rank tier SVG emblem, toolbar shell, initial reviews or expert
 * scores using 5-star ratings only, and sidebar cards) while this thin
 * React-only wrapper defers the 1,536-line `ReviewerProfileClient` client
 * bundle until the visitor interacts with profile controls, lands on a URL with
 * active query params (`filter`, `sort`, `q`), navigates via `popstate`, or
 * prints. Never calls `useSearchParams()` so `/reviewers/[slug]` keeps ISR.
 */
export default function LazyReviewerProfileClient({
  children,
  ...profileProps
}: LazyReviewerProfileClientProps) {
  const profileMode: ReviewerProfileFacadeMode =
    profileProps.profile.profileKind !== 'rate_member' ? 'expert' : 'member';
  const [shouldMount, setShouldMount] = useState(false);
  const [hasCommitted, setHasCommitted] = useState(false);
  const containerRef = useRef<HTMLDivElement | null>(null);
  const isMountedRef = useRef(true);
  const pointerDownActiveRef = useRef(false);
  const deferredMountRef = useRef(false);
  const facadeCleanupRef = useRef<(() => void) | null>(null);
  const replayCleanupRef = useRef<(() => void) | null>(null);
  const pendingRef = useRef<PendingReviewerInteraction>(
    createEmptyPendingReviewerInteraction()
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
  // while downloading, then swap atomically once ready (and never mid-press).
  const requestMount = useCallback(() => {
    void loadReviewerProfileClient()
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

  // Immediately hydrate when the landing URL already carries active reviewer
  // filter/sort/search query params (`filter`, `sort`, `q`), without calling
  // `useSearchParams()` so `/reviewers/[slug]` keeps ISR (`revalidate = 120`).
  useEffect(() => {
    if (shouldMount) return;
    if (typeof window === 'undefined') return;
    let hasActiveParams = false;
    try {
      hasActiveParams = hasActiveReviewerProfileSearchParams(
        window.location.search,
        profileMode
      );
    } catch {
      hasActiveParams = false;
    }
    if (hasActiveParams) {
      requestMount();
    }
  }, [shouldMount, profileProps.profile.slug, profileMode, requestMount]);

  useEffect(() => {
    if (hasCommitted) return;
    const stop = observeReviewerFacadeInteraction(containerRef.current, {
      pending: pendingRef.current,
      onPreload: preloadReviewerProfileClient,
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
    const stopPrint = observeBeforePrintMount(requestMount);
    const stopPopState = observePopStateMount(requestMount, profileMode);
    return () => {
      stopPrint();
      stopPopState();
    };
  }, [shouldMount, profileMode, requestMount]);

  const resolvedFallback = children ?? DEFAULT_PROFILE_FALLBACK;

  return (
    <div ref={containerRef} data-lazy-section="reviewer-profile">
      {shouldMount ? (
        <ReviewerProfileErrorBoundary fallback={resolvedFallback}>
          <Suspense fallback={resolvedFallback}>
            <InnerReviewerProfileClient {...profileProps} />
            <ReviewerMountCommitEffect
              containerRef={containerRef}
              pendingRef={pendingRef}
              replayCleanupRef={replayCleanupRef}
              onBeforeReplay={detachFacadeObserver}
              onCommitted={handleCommitted}
            />
          </Suspense>
        </ReviewerProfileErrorBoundary>
      ) : (
        resolvedFallback
      )}
    </div>
  );
}
