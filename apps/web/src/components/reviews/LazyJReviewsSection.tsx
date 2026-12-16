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
import type JReviewsSection from './JReviewsSection';

type JReviewsSectionModule = typeof import('./JReviewsSection');

let jReviewsModulePromise: Promise<JReviewsSectionModule> | null = null;

/**
 * Loads the deferred `JReviewsSection` client chunk on demand while allowing
 * retry if a speculative preload fails due to a transient network error.
 */
function loadJReviewsSection(): Promise<JReviewsSectionModule> {
  if (!jReviewsModulePromise) {
    jReviewsModulePromise = import('./JReviewsSection').catch((err) => {
      jReviewsModulePromise = null;
      throw err;
    });
  }
  return jReviewsModulePromise;
}

/**
 * Starts downloading the `JReviewsSection` chunk without unmounting the SSR
 * facade mid-tap on touch devices.
 */
export function preloadJReviewsSection(): void {
  void loadJReviewsSection().catch(() => {
    // Ignore speculative preload errors; mount path keeps SSR facade on failure.
  });
}

const InnerJReviewsSection = React.lazy(loadJReviewsSection);

export const JREVIEWS_OBSERVER_OPTIONS: IntersectionObserverInit = {
  rootMargin: '400px 0px',
};

export const JREVIEWS_ANCHOR_HASH = '#jreviews-section';

const MAX_COOKIE_LENGTH = 16_384;
const SESSION_COOKIE_RE =
  /(?:^|;\s*)sb-[a-z0-9_-]{1,64}-auth-token(?:\.\d{1,3})?=[^;\s]/i;

const STAR_HISTOGRAM_TESTID_RE = /^review-star-histogram-btn-[1-5]$/;
const CRITERION_CARD_TESTID_RE = /^jreviews-criterion-[a-z0-9_-]{1,48}$/;
const CRITERION_KEY_RE = /^[a-z0-9_-]{1,48}$/;
const EXPORT_BTN_TESTID_RE =
  /^(?:copy-reviews-md-btn|download-reviews-csv-btn|download-reviews-json-btn)$/;
const VALID_SORT_MODES: ReadonlySet<string> = new Set([
  'weight_desc',
  'newest',
  'rating_desc',
  'rating_asc',
]);
const MAX_PENDING_VOTE_CLICKS = 12;

const DEFAULT_JREVIEWS_FALLBACK = (
  <div
    id="jreviews-section"
    className="min-h-[420px]"
    aria-busy="true"
    data-lazy-section="jreviews"
  />
);

interface JReviewsErrorBoundaryProps {
  readonly fallback: ReactNode;
  readonly children: ReactNode;
}

interface JReviewsErrorBoundaryState {
  readonly hasError: boolean;
}

/**
 * Keeps the SSR facade visible if loading or rendering the deferred
 * `JReviewsSection` chunk fails (e.g. offline or stale chunk 404).
 */
class JReviewsErrorBoundary extends Component<
  JReviewsErrorBoundaryProps,
  JReviewsErrorBoundaryState
> {
  state: JReviewsErrorBoundaryState = { hasError: false };

  static getDerivedStateFromError(): JReviewsErrorBoundaryState {
    return { hasError: true };
  }

  override render() {
    if (this.state.hasError) {
      return this.props.fallback;
    }
    return this.props.children;
  }
}

/**
 * Mirrors `hasSessionCookie` in `review-value-display.ts` without pulling any
 * `@/lib/*` module into the eager client bundle. Signed-in visitors immediately
 * hydrate `JReviewsSection` so owner edit/delete buttons and `loadMyReviewHints`
 * appear without scrolling, while signed-out visitors and Lighthouse stay at
 * 0 B eager JS.
 */
export function hasJReviewsSessionCookie(cookieHeader: unknown): boolean {
  if (typeof cookieHeader !== 'string' || cookieHeader.length === 0) {
    return false;
  }
  const bounded =
    cookieHeader.length > MAX_COOKIE_LENGTH
      ? cookieHeader.slice(0, MAX_COOKIE_LENGTH)
      : cookieHeader;
  return SESSION_COOKIE_RE.test(bounded);
}

function readWindowHash(): string {
  try {
    if (typeof window === 'undefined' || !window.location) return '';
    return typeof window.location.hash === 'string' ? window.location.hash : '';
  } catch {
    return '';
  }
}

function readDocumentCookie(): string {
  try {
    if (typeof document === 'undefined') return '';
    return typeof document.cookie === 'string' ? document.cookie : '';
  } catch {
    return '';
  }
}

/**
 * Triggers `onMount` when the `#jreviews-section` wrapper enters the
 * `rootMargin: '400px 0px'` viewport band, when the URL hash matches
 * `#jreviews-section` (initially or via `hashchange`), or on `beforeprint`.
 * Falls back to immediate mount if `IntersectionObserver` is unavailable.
 */
export function observeJReviewsViewportMount(
  target: Element | null,
  onMount: () => void,
  options: IntersectionObserverInit = JREVIEWS_OBSERVER_OPTIONS
): () => void {
  let triggered = false;
  const trigger = () => {
    if (triggered) return;
    triggered = true;
    onMount();
  };

  if (readWindowHash() === JREVIEWS_ANCHOR_HASH) {
    trigger();
    return () => {};
  }

  if (typeof IntersectionObserver !== 'function') {
    trigger();
    return () => {};
  }

  let observer: IntersectionObserver | null = null;
  if (target) {
    try {
      observer = new IntersectionObserver((entries) => {
        if (entries.some((entry) => entry.isIntersecting)) {
          observer?.disconnect();
          observer = null;
          trigger();
        }
      }, options);
      observer.observe(target);
    } catch {
      observer?.disconnect();
      observer = null;
      trigger();
      return () => {};
    }
  }

  const handleHashChange = () => {
    if (readWindowHash() === JREVIEWS_ANCHOR_HASH) {
      observer?.disconnect();
      observer = null;
      trigger();
    }
  };

  const handleBeforePrint = () => {
    observer?.disconnect();
    observer = null;
    trigger();
  };

  let attachedHash = false;
  let attachedPrint = false;
  if (
    typeof window !== 'undefined' &&
    typeof window.addEventListener === 'function'
  ) {
    try {
      window.addEventListener('hashchange', handleHashChange);
      attachedHash = true;
    } catch {
      // Ignore hashchange listener errors in non-standard environments.
    }
    try {
      window.addEventListener('beforeprint', handleBeforePrint);
      attachedPrint = true;
    } catch {
      // Ignore beforeprint listener errors in non-standard environments.
    }
  }

  return () => {
    observer?.disconnect();
    observer = null;
    if (
      typeof window !== 'undefined' &&
      typeof window.removeEventListener === 'function'
    ) {
      if (attachedHash) {
        try {
          window.removeEventListener('hashchange', handleHashChange);
        } catch {
          // Ignore cleanup errors.
        }
      }
      if (attachedPrint) {
        try {
          window.removeEventListener('beforeprint', handleBeforePrint);
        } catch {
          // Ignore cleanup errors.
        }
      }
    }
  };
}

export type PendingVoteKind = 'up' | 'down' | 'report';

export interface PendingVoteClick {
  readonly cardIndex: number;
  readonly voteKind: PendingVoteKind;
}

export interface PendingJReviewsInteraction {
  searchQuery: string | null;
  selectionStart: number | null;
  selectionEnd: number | null;
  sortMode: string | null;
  criterionKey: string | null;
  criterionAll: boolean;
  criterionCardTestId: string | null;
  starHistogramTestId: string | null;
  tabIndex: number | null;
  chipIndex: number | null;
  starFilterIndex: number | null;
  openWriteForm: boolean;
  openExportMenu: boolean;
  exportTestId: string | null;
  expandPhoneCollapsible: boolean;
  loadMore: boolean;
  pageAction: 'prev' | 'next' | null;
  pageNumber: number | null;
  voteClicks: PendingVoteClick[];
  focusKind:
    | 'search'
    | 'sort'
    | 'write-review'
    | 'criterion-pill'
    | 'criterion-card'
    | 'star-histogram'
    | null;
  focusKey: string | null;
}

export function createEmptyPendingJReviewsInteraction(): PendingJReviewsInteraction {
  return {
    searchQuery: null,
    selectionStart: null,
    selectionEnd: null,
    sortMode: null,
    criterionKey: null,
    criterionAll: false,
    criterionCardTestId: null,
    starHistogramTestId: null,
    tabIndex: null,
    chipIndex: null,
    starFilterIndex: null,
    openWriteForm: false,
    openExportMenu: false,
    exportTestId: null,
    expandPhoneCollapsible: false,
    loadMore: false,
    pageAction: null,
    pageNumber: null,
    voteClicks: [],
    focusKind: null,
    focusKey: null,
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

function parseNonNegativeInt(raw: string | null): number | null {
  if (!raw || !/^(?:0|[1-9]\d{0,3})$/.test(raw)) return null;
  const parsed = Number.parseInt(raw, 10);
  return Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : null;
}

function isInsideInteractiveControl(el: Element | null): boolean {
  if (!el || typeof el.closest !== 'function') return false;
  return (
    el.closest(
      'button, input, select, summary, a, [role="button"], [data-testid^="jreviews-criterion-"]'
    ) !== null
  );
}

function isPhoneCollapsibleToggle(
  button: Element | null,
  container: HTMLElement
): boolean {
  if (!button || button.getAttribute('aria-expanded') === null) return false;
  if (typeof container.querySelector !== 'function') return false;
  const toggle = container.querySelector(
    '#jreviews-section .rate-phone-collapsible + button[aria-expanded], .rate-phone-collapsible + button[aria-expanded]'
  );
  return toggle === button;
}

export interface ObserveJReviewsFacadeOptions {
  readonly pending: PendingJReviewsInteraction;
  readonly onPreload: () => void;
  readonly onMount: () => void;
  readonly onPointerDownChange?: (active: boolean) => void;
}

/**
 * Listens for visitor interaction inside the SSR facade, captures intent so
 * clicks/typing before hydration finishes are never dropped, protects the
 * `pointerdown -> pointerup -> click` window from mid-press unmount, and
 * triggers lazy hydration of `JReviewsSection`.
 */
export function observeJReviewsFacadeInteraction(
  container: HTMLElement | null,
  options: ObserveJReviewsFacadeOptions
): () => void {
  if (!container || typeof container.addEventListener !== 'function') {
    return () => {};
  }

  const { pending, onPreload, onMount, onPointerDownChange } = options;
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
    // Keep pointerDownActive true across the pointerup -> click microtask gap
    // so the facade never swaps out before the click event fires on it.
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
    // Once live `JReviewsSection` commits (`#jreviews-section` without
    // `data-jreviews-facade="true"`), immediately ignore every event so live
    // interactions can never be captured and replayed twice.
    if (typeof container.querySelector === 'function') {
      const liveSection = container.querySelector(
        '#jreviews-section:not([data-jreviews-facade="true"])'
      );
      if (liveSection) return false;
      const facadeSection = container.querySelector(
        '[data-jreviews-facade="true"]'
      );
      if (facadeSection && el && typeof el.closest === 'function') {
        return el.closest('[data-jreviews-facade="true"]') !== null;
      }
    }
    return true;
  };

  const handlePointerEnter = (event: Event) => {
    const el = asElement(event.target);
    if (!isFacadeEvent(el)) return;
    const pointerType = (event as PointerEvent).pointerType;
    if (pointerType === 'touch' || pointerDownActive) {
      onPreload();
      return;
    }
    onMount();
  };

  const handlePointerDown = (event: Event) => {
    const el = asElement(event.target);
    if (!isFacadeEvent(el) || !isInsideInteractiveControl(el)) return;
    cancelPointerUpClearTimer();
    setPointerDown(true);
    onPreload();
  };

  const captureFocusTarget = (el: Element | null) => {
    if (!el) return;
    if (
      el.tagName === 'INPUT' &&
      (el as HTMLInputElement).type === 'search' &&
      el.closest('[data-testid="reviews-filter-bar"]')
    ) {
      pending.focusKind = 'search';
      pending.focusKey = null;
      return;
    }
    if (el.id === 'review-sort-select') {
      pending.focusKind = 'sort';
      pending.focusKey = null;
      return;
    }
    const writeBtn = el.closest('[data-facade-write-review="true"]');
    if (writeBtn) {
      pending.focusKind = 'write-review';
      pending.focusKey = null;
      return;
    }
    const critPill = el.closest(
      '[data-testid="product-points-criteria"] button[data-criterion]'
    );
    if (critPill) {
      const key = critPill.getAttribute('data-criterion');
      if (key && CRITERION_KEY_RE.test(key)) {
        pending.focusKind = 'criterion-pill';
        pending.focusKey = key;
        return;
      }
    }
    const critCard = el.closest('[data-testid^="jreviews-criterion-"]');
    if (critCard) {
      const tid = critCard.getAttribute('data-testid');
      if (tid && CRITERION_CARD_TESTID_RE.test(tid)) {
        pending.focusKind = 'criterion-card';
        pending.focusKey = tid;
        return;
      }
    }
    const histBtn = el.closest('[data-testid^="review-star-histogram-btn-"]');
    if (histBtn) {
      const tid = histBtn.getAttribute('data-testid');
      if (tid && STAR_HISTOGRAM_TESTID_RE.test(tid)) {
        pending.focusKind = 'star-histogram';
        pending.focusKey = tid;
      }
    }
  };

  const handleFocusIn = (event: Event) => {
    const el = asElement(event.target);
    if (!isFacadeEvent(el) || !isInsideInteractiveControl(el)) return;
    captureFocusTarget(el);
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
      pending.focusKind = null;
      pending.focusKey = null;
    }
  };

  const handleInputOrChange = (event: Event) => {
    const el = asElement(event.target);
    if (!el || !isFacadeEvent(el)) return;

    if (
      el.tagName === 'INPUT' &&
      (el as HTMLInputElement).type === 'search' &&
      el.closest('[data-testid="reviews-filter-bar"]')
    ) {
      const input = el as HTMLInputElement;
      if (typeof input.value === 'string') {
        pending.searchQuery = input.value;
        pending.selectionStart =
          typeof input.selectionStart === 'number'
            ? input.selectionStart
            : null;
        pending.selectionEnd =
          typeof input.selectionEnd === 'number' ? input.selectionEnd : null;
        pending.focusKind = 'search';
        pending.focusKey = null;
      }
      onMount();
      return;
    }

    if (el.id === 'review-sort-select') {
      const select = el as HTMLSelectElement;
      if (
        typeof select.value === 'string' &&
        VALID_SORT_MODES.has(select.value)
      ) {
        pending.sortMode = select.value;
        pending.focusKind = 'sort';
        pending.focusKey = null;
      }
      onMount();
    }
  };

  const handleKeyDown = (event: Event) => {
    const el = asElement(event.target);
    if (!isFacadeEvent(el) || !isInsideInteractiveControl(el)) return;
    captureFocusTarget(el);
    onMount();
  };

  const handleClick = (event: Event) => {
    const el = asElement(event.target);
    let shouldTriggerMount = false;

    try {
      if (!el || !isFacadeEvent(el)) return;

      // 1. ProductPointsBlock criterion filter pills
      const critPill = el.closest(
        '[data-testid="product-points-criteria"] button'
      );
      if (critPill) {
        const key = critPill.getAttribute('data-criterion');
        if (key && CRITERION_KEY_RE.test(key)) {
          pending.criterionKey = key;
          pending.criterionAll = false;
          pending.focusKind = 'criterion-pill';
          pending.focusKey = key;
        } else {
          pending.criterionKey = null;
          pending.criterionAll = true;
        }
        shouldTriggerMount = true;
        return;
      }

      // 2. Criteria breakdown card click
      const critCard = el.closest('[data-testid^="jreviews-criterion-"]');
      if (critCard) {
        const tid = critCard.getAttribute('data-testid');
        if (tid && CRITERION_CARD_TESTID_RE.test(tid)) {
          pending.criterionCardTestId = tid;
          pending.focusKind = 'criterion-card';
          pending.focusKey = tid;
          shouldTriggerMount = true;
          return;
        }
      }

      // 3. Star histogram bar click
      const histBtn = el.closest('[data-testid^="review-star-histogram-btn-"]');
      if (histBtn) {
        const tid = histBtn.getAttribute('data-testid');
        if (tid && STAR_HISTOGRAM_TESTID_RE.test(tid)) {
          pending.starHistogramTestId = tid;
          pending.focusKind = 'star-histogram';
          pending.focusKey = tid;
          shouldTriggerMount = true;
          return;
        }
      }

      // 4. Write review button
      const writeBtn = el.closest('[data-facade-write-review="true"]');
      if (writeBtn) {
        pending.openWriteForm = true;
        pending.focusKind = 'write-review';
        pending.focusKey = null;
        shouldTriggerMount = true;
        return;
      }

      // 5. Export menu buttons or summary toggle
      const exportBtn = el.closest(
        '[data-testid="copy-reviews-md-btn"], [data-testid="download-reviews-csv-btn"], [data-testid="download-reviews-json-btn"]'
      );
      if (exportBtn) {
        const tid = exportBtn.getAttribute('data-testid');
        if (tid && EXPORT_BTN_TESTID_RE.test(tid)) {
          pending.exportTestId = tid;
          shouldTriggerMount = true;
          return;
        }
      }
      const exportSummary = el.closest('.rate-export-menu > summary');
      if (exportSummary) {
        const details =
          exportSummary.parentElement as HTMLDetailsElement | null;
        pending.openExportMenu = details ? !details.open : true;
        shouldTriggerMount = true;
        return;
      }

      // 6. Helpful / Downvote / Report vote buttons (queued so multi-card rapid
      // clicks replay in exact order, e.g. review-vote-rollback E2E).
      const voteBtn = el.closest(
        'button[data-facade-card-index][data-facade-vote]'
      );
      if (voteBtn) {
        const cardIndex = parseNonNegativeInt(
          voteBtn.getAttribute('data-facade-card-index')
        );
        const voteKind = voteBtn.getAttribute('data-facade-vote');
        if (
          cardIndex !== null &&
          (voteKind === 'up' || voteKind === 'down' || voteKind === 'report') &&
          pending.voteClicks.length < MAX_PENDING_VOTE_CLICKS
        ) {
          pending.voteClicks.push({ cardIndex, voteKind });
        }
        shouldTriggerMount = true;
        return;
      }

      // 7. Filter tabs
      const tabBtn = el.closest('button[data-facade-tab-index]');
      if (tabBtn) {
        const idx = parseNonNegativeInt(
          tabBtn.getAttribute('data-facade-tab-index')
        );
        if (idx !== null) {
          pending.tabIndex = idx;
        }
        shouldTriggerMount = true;
        return;
      }

      // 8. Most-mentioned chips
      const chipBtn = el.closest('button[data-facade-chip-index]');
      if (chipBtn) {
        const idx = parseNonNegativeInt(
          chipBtn.getAttribute('data-facade-chip-index')
        );
        if (idx !== null) {
          pending.chipIndex = idx;
        }
        shouldTriggerMount = true;
        return;
      }

      // 9. Compact star filter pills
      const starBtn = el.closest('button[data-facade-star-index]');
      if (starBtn) {
        const idx = parseNonNegativeInt(
          starBtn.getAttribute('data-facade-star-index')
        );
        if (idx !== null) {
          pending.starFilterIndex = idx;
        }
        shouldTriggerMount = true;
        return;
      }

      // 10. Load more reviews button
      const loadMoreBtn = el.closest('[data-testid="load-more-reviews-btn"]');
      if (loadMoreBtn) {
        pending.loadMore = true;
        shouldTriggerMount = true;
        return;
      }

      // 11. Pagination controls
      const pageActionBtn = el.closest('button[data-facade-page-action]');
      if (pageActionBtn) {
        const action = pageActionBtn.getAttribute('data-facade-page-action');
        if (action === 'prev' || action === 'next') {
          pending.pageAction = action;
          pending.pageNumber = null;
        }
        shouldTriggerMount = true;
        return;
      }
      const pageNumBtn = el.closest('button[data-facade-page-num]');
      if (pageNumBtn) {
        const num = parseNonNegativeInt(
          pageNumBtn.getAttribute('data-facade-page-num')
        );
        if (num !== null && num >= 1) {
          pending.pageNumber = num;
          pending.pageAction = null;
        }
        shouldTriggerMount = true;
        return;
      }

      // 12. Mobile PhoneCollapsible expand/collapse toggle.
      // Native click on container fires BEFORE React's delegated root onClick
      // updates aria-expanded, so invert the pre-click attribute value.
      const phoneBtn = el.closest('button[aria-expanded]');
      if (phoneBtn && isPhoneCollapsibleToggle(phoneBtn, container)) {
        pending.expandPhoneCollapsible =
          phoneBtn.getAttribute('aria-expanded') !== 'true';
        shouldTriggerMount = true;
        return;
      }

      if (isInsideInteractiveControl(el)) {
        shouldTriggerMount = true;
      }
    } finally {
      // Clear pointerDownActive AFTER recording pending state so any deferred
      // commitMount() sees the complete pending interaction snapshot.
      cancelPointerUpClearTimer();
      setPointerDown(false);
      if (shouldTriggerMount) {
        onMount();
      }
    }
  };

  const handleBeforeMatch = (e: Event) => {
    const el = asElement(e.target);
    if (!el) return;
    if (
      typeof el.closest === 'function' &&
      el.closest('.rate-phone-collapsible')
    ) {
      pending.expandPhoneCollapsible = true;
      onPreload();
    }
  };

  const containerListeners: ReadonlyArray<readonly [string, EventListener]> = [
    ['pointerenter', handlePointerEnter],
    ['pointerdown', handlePointerDown],
    ['focusin', handleFocusIn],
    ['focusout', handleFocusOut],
    ['input', handleInputOrChange],
    ['change', handleInputOrChange],
    ['keydown', handleKeyDown],
    ['click', handleClick],
    ['beforematch', handleBeforeMatch],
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
        // Ignore window attachment errors.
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

function applyNativeSelectValue(
  select: HTMLSelectElement | null,
  nextValue: string
): boolean {
  if (!select || select.value === nextValue) return false;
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

function clickElement(el: Element | null | undefined): void {
  if (!el) return;
  const clickable = el as HTMLElement;
  if (typeof clickable.click === 'function') {
    clickable.click();
  }
}

function findVoteButton(
  container: HTMLElement,
  cardIndex: number,
  voteKind: PendingVoteKind
): HTMLElement | null {
  if (typeof container.querySelectorAll !== 'function') return null;
  const cards = container.querySelectorAll('[data-testid="review-card"]');
  const card = cards[cardIndex];
  if (!card) return null;
  const footer = card.lastElementChild;
  if (!footer || typeof footer.querySelectorAll !== 'function') return null;
  const buttons = footer.querySelectorAll<HTMLElement>('button');
  const offset = voteKind === 'up' ? 0 : voteKind === 'down' ? 1 : 2;
  return buttons[offset] ?? null;
}

/**
 * Replays any facade interactions captured while `JReviewsSection` was still
 * downloading onto the newly committed interactive DOM. Returns a cleanup
 * function that cancels any deferred replay timers if the component unmounts.
 */
export function replayPendingJReviewsInteraction(
  container: HTMLElement | null,
  pending: PendingJReviewsInteraction
): () => void {
  const snapshot: PendingJReviewsInteraction = {
    ...pending,
    voteClicks: [...pending.voteClicks],
  };

  Object.assign(pending, createEmptyPendingJReviewsInteraction());

  if (!container || container.isConnected === false) {
    return () => {};
  }

  const timers: ReturnType<typeof setTimeout>[] = [];
  let appliedInput = false;

  if (
    snapshot.searchQuery !== null &&
    typeof container.querySelector === 'function'
  ) {
    const searchInput = container.querySelector<HTMLInputElement>(
      '[data-testid="reviews-filter-bar"] input[type="search"]'
    );
    appliedInput =
      applyNativeInputValue(searchInput, snapshot.searchQuery) || appliedInput;
  }

  if (
    snapshot.sortMode !== null &&
    VALID_SORT_MODES.has(snapshot.sortMode) &&
    typeof container.querySelector === 'function'
  ) {
    const sortSelect = container.querySelector<HTMLSelectElement>(
      '#review-sort-select'
    );
    appliedInput =
      applyNativeSelectValue(sortSelect, snapshot.sortMode) || appliedInput;
  }

  const actions: Array<() => void> = [];

  if (snapshot.expandPhoneCollapsible) {
    actions.push(() => {
      const toggle = container.querySelector<HTMLElement>(
        '#jreviews-section .rate-phone-collapsible + button[aria-expanded], .rate-phone-collapsible + button[aria-expanded]'
      );
      if (toggle && toggle.getAttribute('aria-expanded') === 'false') {
        clickElement(toggle);
      }
    });
  }

  if (snapshot.openWriteForm) {
    actions.push(() => {
      const btn = container.querySelector<HTMLElement>(
        '#jreviews-section > div:first-child button[aria-expanded]:not([aria-haspopup])'
      );
      if (btn && btn.getAttribute('aria-expanded') === 'false') {
        clickElement(btn);
      }
    });
  }

  if (
    snapshot.exportTestId &&
    EXPORT_BTN_TESTID_RE.test(snapshot.exportTestId)
  ) {
    const tid = snapshot.exportTestId;
    actions.push(() => {
      clickElement(container.querySelector(`[data-testid="${tid}"]`));
    });
  } else if (snapshot.openExportMenu) {
    actions.push(() => {
      const details = container.querySelector<HTMLDetailsElement>(
        'details.rate-export-menu'
      );
      if (details) {
        details.open = true;
      }
    });
  }

  if (snapshot.criterionKey && CRITERION_KEY_RE.test(snapshot.criterionKey)) {
    const key = snapshot.criterionKey;
    actions.push(() => {
      clickElement(
        container.querySelector(
          `[data-testid="product-points-criteria"] button[data-criterion="${key}"]`
        )
      );
    });
  } else if (snapshot.criterionAll) {
    actions.push(() => {
      clickElement(
        container.querySelector(
          '[data-testid="product-points-criteria"] button:not([data-criterion])'
        )
      );
    });
  }

  if (
    snapshot.criterionCardTestId &&
    CRITERION_CARD_TESTID_RE.test(snapshot.criterionCardTestId)
  ) {
    const tid = snapshot.criterionCardTestId;
    actions.push(() => {
      clickElement(container.querySelector(`[data-testid="${tid}"]`));
    });
  }

  if (
    snapshot.starHistogramTestId &&
    STAR_HISTOGRAM_TESTID_RE.test(snapshot.starHistogramTestId)
  ) {
    const tid = snapshot.starHistogramTestId;
    actions.push(() => {
      clickElement(container.querySelector(`[data-testid="${tid}"]`));
    });
  }

  if (snapshot.tabIndex !== null) {
    const tabIndex = snapshot.tabIndex;
    actions.push(() => {
      const tabs = container.querySelectorAll(
        '[data-testid="reviews-filter-bar"] > div:first-child [role="group"] button'
      );
      clickElement(tabs[tabIndex]);
    });
  }

  if (snapshot.chipIndex !== null) {
    const chipIndex = snapshot.chipIndex;
    actions.push(() => {
      const chips = container.querySelectorAll(
        '[data-testid="reviews-most-mentioned"] button'
      );
      clickElement(chips[chipIndex]);
    });
  }

  if (snapshot.starFilterIndex !== null) {
    const starIndex = snapshot.starFilterIndex;
    actions.push(() => {
      const pills = container.querySelectorAll(
        '[data-testid="reviews-filter-bar"] > div:nth-child(2) [role="group"]:not([data-testid="reviews-most-mentioned"]) button'
      );
      clickElement(pills[starIndex]);
    });
  }

  // Resolve queued vote button DOM references synchronously BEFORE executing
  // any earlier vote so Wilson-score re-sorting between macrotasks cannot
  // shift indices and click the wrong card (React preserves keyed <Card> nodes).
  const preResolvedVoteButtons = snapshot.voteClicks.map((vote) =>
    findVoteButton(container, vote.cardIndex, vote.voteKind)
  );
  for (let i = 0; i < snapshot.voteClicks.length; i += 1) {
    const resolvedBtn = preResolvedVoteButtons[i];
    const vote = snapshot.voteClicks[i]!;
    actions.push(() => {
      const target =
        resolvedBtn && resolvedBtn.isConnected !== false
          ? resolvedBtn
          : findVoteButton(container, vote.cardIndex, vote.voteKind);
      clickElement(target);
    });
  }

  if (snapshot.loadMore) {
    actions.push(() => {
      clickElement(
        container.querySelector('[data-testid="load-more-reviews-btn"]')
      );
    });
  } else if (snapshot.pageAction === 'prev') {
    actions.push(() => {
      clickElement(
        container.querySelector(
          '[data-testid="reviews-pagination"] nav button:first-of-type'
        )
      );
    });
  } else if (snapshot.pageAction === 'next') {
    actions.push(() => {
      clickElement(
        container.querySelector(
          '[data-testid="reviews-pagination"] nav button:last-of-type'
        )
      );
    });
  } else if (snapshot.pageNumber !== null) {
    const targetText = String(snapshot.pageNumber);
    actions.push(() => {
      const buttons = container.querySelectorAll(
        '[data-testid="reviews-pagination"] nav button'
      );
      for (const btn of buttons) {
        if ((btn.textContent ?? '').trim() === targetText) {
          clickElement(btn);
          break;
        }
      }
    });
  }

  if (actions.length > 0) {
    let idx = 0;
    if (!appliedInput) {
      actions[0]!();
      idx = 1;
    }

    const scheduleNext = (nextIndex: number) => {
      if (nextIndex >= actions.length) return;
      const timer = setTimeout(() => {
        if (container.isConnected === false) return;
        actions[nextIndex]!();
        scheduleNext(nextIndex + 1);
      }, 0);
      timers.push(timer);
    };

    scheduleNext(idx);
  }

  if (snapshot.focusKind && typeof document !== 'undefined') {
    const active = document.activeElement;
    const focusLost =
      !active ||
      active === document.body ||
      active === document.documentElement ||
      (active as Node).isConnected === false;

    if (focusLost && typeof container.querySelector === 'function') {
      let targetEl: HTMLElement | null = null;
      if (snapshot.focusKind === 'search') {
        targetEl = container.querySelector<HTMLElement>(
          '[data-testid="reviews-filter-bar"] input[type="search"]'
        );
      } else if (snapshot.focusKind === 'sort') {
        targetEl = container.querySelector<HTMLElement>('#review-sort-select');
      } else if (snapshot.focusKind === 'write-review') {
        targetEl = container.querySelector<HTMLElement>(
          '#jreviews-section > div:first-child button[aria-expanded]:not([aria-haspopup])'
        );
      } else if (
        snapshot.focusKind === 'criterion-pill' &&
        snapshot.focusKey &&
        CRITERION_KEY_RE.test(snapshot.focusKey)
      ) {
        targetEl = container.querySelector<HTMLElement>(
          `[data-testid="product-points-criteria"] button[data-criterion="${snapshot.focusKey}"]`
        );
      } else if (
        snapshot.focusKind === 'criterion-card' &&
        snapshot.focusKey &&
        CRITERION_CARD_TESTID_RE.test(snapshot.focusKey)
      ) {
        targetEl = container.querySelector<HTMLElement>(
          `[data-testid="${snapshot.focusKey}"]`
        );
      } else if (
        snapshot.focusKind === 'star-histogram' &&
        snapshot.focusKey &&
        STAR_HISTOGRAM_TESTID_RE.test(snapshot.focusKey)
      ) {
        targetEl = container.querySelector<HTMLElement>(
          `[data-testid="${snapshot.focusKey}"]`
        );
      }

      if (targetEl && typeof targetEl.focus === 'function') {
        targetEl.focus();
        if (
          snapshot.focusKind === 'search' &&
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

function JReviewsMountCommitEffect({
  containerRef,
  pendingRef,
  replayCleanupRef,
  onBeforeReplay,
  onCommitted,
}: {
  readonly containerRef: React.RefObject<HTMLDivElement | null>;
  readonly pendingRef: React.RefObject<PendingJReviewsInteraction>;
  readonly replayCleanupRef: React.RefObject<(() => void) | null>;
  readonly onBeforeReplay: () => void;
  readonly onCommitted: () => void;
}) {
  // Detach facade listeners synchronously on commit via useLayoutEffect (this
  // component only renders after shouldMount=true on the client, never on SSR)
  // so no live click can be double-captured between commit and paint.
  useLayoutEffect(() => {
    onBeforeReplay();
    const cancelDeferred = replayPendingJReviewsInteraction(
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

export type LazyJReviewsSectionProps = ComponentProps<
  typeof JReviewsSection
> & {
  readonly ssrFallback?: ReactNode;
  readonly children?: ReactNode;
};

/**
 * Viewport- and interaction-gated client `React.lazy` loader for
 * `JReviewsSection` (DOS/Rate#3982).
 *
 * The server renders a zero-JS-cost SSR facade (`JReviewsSsrFacade`) via
 * `ssrFallback` at `y=0` with 0.000 CLS, while this React-only client wrapper
 * defers the 148 KB `JReviewsSection` bundle (and `@/lib/rate-domain` +
 * `rate-domain-core`) until `#jreviews-section` enters the 400px viewport band,
 * `#jreviews-section` is targeted by URL hash, a visitor interacts with any
 * control, a Supabase auth session cookie is present, or printing starts.
 * Never calls `useSearchParams()` so PDV routes remain ISR-cacheable.
 */
export function LazyJReviewsSection({
  ssrFallback,
  children,
  ...sectionProps
}: LazyJReviewsSectionProps) {
  const [shouldMount, setShouldMount] = useState(false);
  const [hasCommitted, setHasCommitted] = useState(false);
  const containerRef = useRef<HTMLDivElement | null>(null);
  const isMountedRef = useRef(true);
  const pointerDownActiveRef = useRef(false);
  const deferredMountRef = useRef(false);
  const facadeCleanupRef = useRef<(() => void) | null>(null);
  const replayCleanupRef = useRef<(() => void) | null>(null);
  const pendingRef = useRef<PendingJReviewsInteraction>(
    createEmptyPendingJReviewsInteraction()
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

  const requestMount = useCallback(() => {
    void loadJReviewsSection()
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

  // Immediately hydrate for signed-in visitors so `loadMyReviewHints()` and
  // author edit/delete buttons appear right away without waiting for scroll.
  useEffect(() => {
    if (shouldMount) return;
    if (hasJReviewsSessionCookie(readDocumentCookie())) {
      requestMount();
    }
  }, [shouldMount, requestMount]);

  // Viewport (400px rootMargin), `#jreviews-section` hash, and `beforeprint`.
  useEffect(() => {
    if (shouldMount) return;
    return observeJReviewsViewportMount(
      containerRef.current,
      requestMount,
      JREVIEWS_OBSERVER_OPTIONS
    );
  }, [shouldMount, requestMount]);

  // Capture & replay facade interactions before the interactive chunk commits.
  useEffect(() => {
    if (hasCommitted) return;
    const stop = observeJReviewsFacadeInteraction(containerRef.current, {
      pending: pendingRef.current,
      onPreload: preloadJReviewsSection,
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

  const resolvedFallback = ssrFallback ?? children ?? DEFAULT_JREVIEWS_FALLBACK;

  return (
    <div ref={containerRef} data-lazy-section="jreviews">
      {shouldMount ? (
        <JReviewsErrorBoundary fallback={resolvedFallback}>
          <Suspense fallback={resolvedFallback}>
            <InnerJReviewsSection {...sectionProps} />
            <JReviewsMountCommitEffect
              containerRef={containerRef}
              pendingRef={pendingRef}
              replayCleanupRef={replayCleanupRef}
              onBeforeReplay={detachFacadeObserver}
              onCommitted={handleCommitted}
            />
          </Suspense>
        </JReviewsErrorBoundary>
      ) : (
        resolvedFallback
      )}
    </div>
  );
}

export default LazyJReviewsSection;
