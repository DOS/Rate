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
import type DealFinderWorkspace from './DealFinderWorkspace';

type DealFinderWorkspaceModule = typeof import('./DealFinderWorkspace');

let dealFinderModulePromise: Promise<DealFinderWorkspaceModule> | null = null;

/**
 * Loads the deferred `DealFinderWorkspace` client chunk on demand while
 * allowing retry if a speculative preload fails due to a transient network
 * error.
 */
function loadDealFinderWorkspace(): Promise<DealFinderWorkspaceModule> {
  if (!dealFinderModulePromise) {
    dealFinderModulePromise = import('./DealFinderWorkspace').catch((err) => {
      dealFinderModulePromise = null;
      throw err;
    });
  }
  return dealFinderModulePromise;
}

/**
 * Starts downloading the `DealFinderWorkspace` chunk without unmounting the
 * SSR facade mid-tap or mid-slider-drag.
 */
export function preloadDealFinderWorkspace(): void {
  void loadDealFinderWorkspace().catch(() => {
    // Ignore speculative preload errors; mount path keeps SSR facade on failure.
  });
}

const InnerDealFinderWorkspace = React.lazy(loadDealFinderWorkspace);

const MAX_QUERY_LENGTH = 8_192;
const DEFAULT_DEALS_CAT = 'all';
const DEFAULT_DEALS_PERSONA = 'value_hunter';
const DEFAULT_DEALS_SALE_MODE = 'all';
const DEFAULT_DEALS_SORT = 'best_value';
const DEFAULT_DEALS_BUDGET_VND = 65_000_000;
const MIN_DEALS_BUDGET_VND = 5_000_000;
const MAX_DEALS_BUDGET_VND = 65_000_000;

const VALID_SORT_OPTIONS: ReadonlySet<string> = new Set([
  'best_value',
  'price_asc',
  'price_desc',
  'spread_desc',
  'rating_desc',
]);

const CAMPAIGN_CHIP_TESTID_RE =
  /^deals-campaign-chip-(?:all|genuine_sale_drops|inflated_presale_warnings)$/;
const RADAR_STORE_CHIP_TESTID_RE = /^radar-store-chip-[a-z0-9_-]{1,64}$/;
const ACTIVE_FILTER_CHIP_TESTID_RE =
  /^deals-active-filter-(?:cat|persona|campaign|budget|sort|store)$/;
const MAX_PENDING_CARD_ACTIONS = 12;

const DEFAULT_DEALS_FALLBACK = (
  <div
    className="min-h-[640px]"
    aria-busy="true"
    data-lazy-section="deal-finder"
  />
);

interface DealsErrorBoundaryProps {
  readonly fallback: ReactNode;
  readonly children: ReactNode;
}

interface DealsErrorBoundaryState {
  readonly hasError: boolean;
}

/**
 * Keeps the server-rendered SSR facade visible if loading or rendering the
 * deferred `DealFinderWorkspace` chunk fails (e.g. offline or stale chunk 404).
 */
class DealsErrorBoundary extends Component<
  DealsErrorBoundaryProps,
  DealsErrorBoundaryState
> {
  state: DealsErrorBoundaryState = { hasError: false };

  static getDerivedStateFromError(): DealsErrorBoundaryState {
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

function parseFiniteNumeric(raw: unknown): number | null {
  if (typeof raw === 'number') {
    return Number.isFinite(raw) ? raw : null;
  }
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (trimmed.length === 0 || trimmed.length > 32) return null;
    const parsed = Number(trimmed);
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
}

function hasNonDefaultDealsValues(
  cat: unknown,
  persona: unknown,
  saleMode: unknown,
  sort: unknown,
  budget: unknown,
  q: unknown,
  page: unknown
): boolean {
  if (
    typeof cat === 'string' &&
    cat.trim().length > 0 &&
    cat.trim() !== DEFAULT_DEALS_CAT
  ) {
    return true;
  }
  if (
    typeof persona === 'string' &&
    persona.trim().length > 0 &&
    persona.trim() !== DEFAULT_DEALS_PERSONA
  ) {
    return true;
  }
  if (
    typeof saleMode === 'string' &&
    saleMode.trim().length > 0 &&
    saleMode.trim() !== DEFAULT_DEALS_SALE_MODE
  ) {
    return true;
  }
  if (
    typeof sort === 'string' &&
    sort.trim().length > 0 &&
    sort.trim() !== DEFAULT_DEALS_SORT
  ) {
    return true;
  }
  const numericBudget = parseFiniteNumeric(budget);
  if (numericBudget !== null && numericBudget !== DEFAULT_DEALS_BUDGET_VND) {
    return true;
  }
  if (typeof q === 'string' && q.trim().length > 0) {
    return true;
  }
  const numericPage = parseFiniteNumeric(page);
  if (numericPage !== null && numericPage > 1) {
    return true;
  }
  return false;
}

/**
 * Pure zero-import check that determines whether a URL search string,
 * `URLSearchParams`, or `Partial<DealsUrlState>` carries active filter/sort/page
 * state requiring immediate interactive hydration of `DealFinderWorkspace`.
 *
 * Clean `/deals` visits and marketing tracking params (`utm_*`, `ref`, etc.)
 * return `false` so initial loads stay at 0 B of `DealFinderWorkspace` JS.
 */
export function hasDealsUrlParams(input: unknown): boolean {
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
      return hasNonDefaultDealsValues(
        params.get('cat'),
        params.get('persona'),
        params.get('saleMode'),
        params.get('sort'),
        params.get('budget'),
        params.get('q'),
        params.get('page')
      );
    }

    if (
      typeof URLSearchParams === 'function' &&
      input instanceof URLSearchParams
    ) {
      return hasNonDefaultDealsValues(
        input.get('cat'),
        input.get('persona'),
        input.get('saleMode'),
        input.get('sort'),
        input.get('budget'),
        input.get('q'),
        input.get('page')
      );
    }

    if (typeof input === 'object') {
      return hasNonDefaultDealsValues(
        readSafeOwnProperty(input, 'cat'),
        readSafeOwnProperty(input, 'persona'),
        readSafeOwnProperty(input, 'saleMode'),
        readSafeOwnProperty(input, 'sort'),
        readSafeOwnProperty(input, 'budget'),
        readSafeOwnProperty(input, 'q'),
        readSafeOwnProperty(input, 'page')
      );
    }
  } catch {
    return false;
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
 * active deals URL query parameters while the facade is still mounted.
 */
export function observePopStateMount(onMount: () => void): () => void {
  if (
    typeof window === 'undefined' ||
    typeof window.addEventListener !== 'function'
  ) {
    return () => {};
  }

  const handlePopState = () => {
    if (hasDealsUrlParams(readWindowSearch())) {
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
 * Triggers `onMount` on `beforeprint` so printing upgrades to the full
 * workspace if needed.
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

export type PendingDealCardActionKind = 'watchlist' | 'compare';

export interface PendingDealCardAction {
  readonly rank: number;
  readonly action: PendingDealCardActionKind;
}

export interface PendingDealsInteraction {
  searchQuery: string | null;
  selectionStart: number | null;
  selectionEnd: number | null;
  budgetVnd: number | null;
  sortBy: string | null;
  categoryIndex: number | null;
  toggleCategories: boolean;
  personaIndex: number | null;
  campaignChipTestId: string | null;
  radarStoreChipTestId: string | null;
  openRadarStoreFilter: boolean | null;
  activeFilterChipTestId: string | null;
  clearAllFilters: boolean;
  openFilterSheet: boolean;
  cardActions: PendingDealCardAction[];
  emptyReset: boolean;
  showMore: boolean;
  focusKind:
    | 'search'
    | 'budget'
    | 'sort'
    | 'category'
    | 'categories-toggle'
    | 'persona'
    | 'campaign'
    | 'radar-store'
    | 'radar-store-summary'
    | 'active-filter-chip'
    | 'clear-filters'
    | 'filter-sheet'
    | 'show-more'
    | 'card-action'
    | 'empty-reset'
    | null;
  focusKey: string | null;
}

export function createEmptyPendingDealsInteraction(): PendingDealsInteraction {
  return {
    searchQuery: null,
    selectionStart: null,
    selectionEnd: null,
    budgetVnd: null,
    sortBy: null,
    categoryIndex: null,
    toggleCategories: false,
    personaIndex: null,
    campaignChipTestId: null,
    radarStoreChipTestId: null,
    openRadarStoreFilter: null,
    activeFilterChipTestId: null,
    clearAllFilters: false,
    openFilterSheet: false,
    cardActions: [],
    emptyReset: false,
    showMore: false,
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

function isInsideLink(el: Element | null): boolean {
  if (!el || typeof el.closest !== 'function') return false;
  return el.closest('a[href]') !== null;
}

function isInsideInteractiveControl(el: Element | null): boolean {
  if (!el || typeof el.closest !== 'function') return false;
  if (isInsideLink(el)) return false;
  return (
    el.closest('button, input, select, textarea, summary, [role="button"]') !==
    null
  );
}

function resolveIndexedButtonIndex(
  button: Element,
  container: HTMLElement,
  attrName: string,
  selector: string
): number | null {
  const fromAttr = parseNonNegativeInt(button.getAttribute(attrName));
  if (fromAttr !== null) return fromAttr;
  if (typeof container.querySelectorAll !== 'function') return null;
  const nodes = container.querySelectorAll(selector);
  for (let i = 0; i < nodes.length; i += 1) {
    if (nodes[i] === button) return i;
  }
  return null;
}

export interface ObserveDealsFacadeOptions {
  readonly pending: PendingDealsInteraction;
  readonly onPreload: () => void;
  readonly onMount: () => void;
  readonly onPointerDownChange?: (active: boolean) => void;
}

/**
 * Listens for visitor interaction inside the SSR facade, captures intent so
 * clicks, typing, or range slider adjustments before hydration finishes are
 * never dropped, protects the `pointerdown -> pointerup -> click` and slider
 * drag window from mid-gesture unmount, skips navigation `<a href>` links, and
 * triggers lazy hydration of `DealFinderWorkspace`.
 */
export function observeDealsFacadeInteraction(
  container: HTMLElement | null,
  options: ObserveDealsFacadeOptions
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
    if (typeof container.querySelector === 'function') {
      const facadeRoot = container.querySelector('[data-deals-facade="true"]');
      if (!facadeRoot) {
        // Live DealFinderWorkspace committed (or test container without marker).
        const hasLiveControl =
          container.querySelector('[data-testid="deals-budget-slider"]') !==
            null || container.querySelector('#rate-ranked-deals') !== null;
        if (hasLiveControl) {
          // If the container itself is marked as facade in unit tests, accept.
          if (container.getAttribute('data-deals-facade') === 'true') {
            return true;
          }
          return false;
        }
        return true;
      }
      if (el && typeof el.closest === 'function') {
        return el.closest('[data-deals-facade="true"]') !== null;
      }
    }
    return true;
  };

  const handlePointerDown = (event: Event) => {
    const el = asElement(event.target);
    if (!isFacadeEvent(el) || !isInsideInteractiveControl(el)) return;
    cancelPointerUpClearTimer();
    setPointerDown(true);
    onPreload();
  };

  const captureFocusTarget = (el: Element | null) => {
    if (!el || isInsideLink(el)) return;

    if (el.tagName === 'INPUT' && (el as HTMLInputElement).type === 'search') {
      pending.focusKind = 'search';
      pending.focusKey = null;
      return;
    }

    if (
      el.tagName === 'INPUT' &&
      (el as HTMLInputElement).type === 'range' &&
      el.getAttribute('data-testid') === 'deals-budget-slider'
    ) {
      pending.focusKind = 'budget';
      pending.focusKey = null;
      return;
    }

    if (el.tagName === 'SELECT') {
      pending.focusKind = 'sort';
      pending.focusKey = null;
      return;
    }

    const categoriesToggle = el.closest(
      '[data-testid="deals-categories-toggle"]'
    );
    if (categoriesToggle) {
      pending.focusKind = 'categories-toggle';
      pending.focusKey = null;
      return;
    }

    const categoryBtn = el.closest(
      '[data-testid="deals-category-group"] button:not([data-testid="deals-categories-toggle"])'
    );
    if (categoryBtn) {
      const idx = resolveIndexedButtonIndex(
        categoryBtn,
        container,
        'data-facade-category-index',
        '[data-testid="deals-category-group"] button:not([data-testid="deals-categories-toggle"])'
      );
      if (idx !== null) {
        pending.focusKind = 'category';
        pending.focusKey = String(idx);
      }
      return;
    }

    const personaBtn = el.closest('#rate-deal-personas button');
    if (personaBtn) {
      const idx = resolveIndexedButtonIndex(
        personaBtn,
        container,
        'data-facade-persona-index',
        '#rate-deal-personas button'
      );
      if (idx !== null) {
        pending.focusKind = 'persona';
        pending.focusKey = String(idx);
      }
      return;
    }

    const campaignBtn = el.closest('[data-testid^="deals-campaign-chip-"]');
    if (campaignBtn) {
      const tid = campaignBtn.getAttribute('data-testid');
      if (tid && CAMPAIGN_CHIP_TESTID_RE.test(tid)) {
        pending.focusKind = 'campaign';
        pending.focusKey = tid;
      }
      return;
    }

    const radarStoreBtn = el.closest('[data-testid^="radar-store-chip-"]');
    if (radarStoreBtn) {
      const tid = radarStoreBtn.getAttribute('data-testid');
      if (tid && RADAR_STORE_CHIP_TESTID_RE.test(tid)) {
        pending.focusKind = 'radar-store';
        pending.focusKey = tid;
      }
      return;
    }

    if (el.closest('[data-testid="radar-store-filter-summary"]')) {
      pending.focusKind = 'radar-store-summary';
      pending.focusKey = null;
      return;
    }

    const activeFilterChipBtn = el.closest(
      '[data-testid^="deals-active-filter-"]'
    );
    if (activeFilterChipBtn) {
      const tid = activeFilterChipBtn.getAttribute('data-testid');
      if (tid && ACTIVE_FILTER_CHIP_TESTID_RE.test(tid)) {
        pending.focusKind = 'active-filter-chip';
        pending.focusKey = tid;
      }
      return;
    }

    if (el.closest('[data-testid="deals-clear-filters-btn"]')) {
      pending.focusKind = 'clear-filters';
      pending.focusKey = null;
      return;
    }

    if (el.closest('[data-testid="deals-filter-sheet-trigger"]')) {
      pending.focusKind = 'filter-sheet';
      pending.focusKey = null;
      return;
    }

    if (el.closest('button[aria-controls="rate-ranked-deals"]')) {
      pending.focusKind = 'show-more';
      pending.focusKey = null;
      return;
    }

    const cardActionBtn = el.closest(
      'button[data-facade-card-rank][data-facade-card-action]'
    );
    if (cardActionBtn) {
      const rank = parseNonNegativeInt(
        cardActionBtn.getAttribute('data-facade-card-rank')
      );
      const action = cardActionBtn.getAttribute('data-facade-card-action');
      if (
        rank !== null &&
        rank >= 1 &&
        (action === 'watchlist' || action === 'compare')
      ) {
        pending.focusKind = 'card-action';
        pending.focusKey = `${rank}:${action}`;
      }
      return;
    }

    if (el.closest('button[data-facade-empty-reset="true"]')) {
      pending.focusKind = 'empty-reset';
      pending.focusKey = null;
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

    if (el.tagName === 'INPUT' && (el as HTMLInputElement).type === 'search') {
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

    if (
      el.tagName === 'INPUT' &&
      (el as HTMLInputElement).type === 'range' &&
      el.getAttribute('data-testid') === 'deals-budget-slider'
    ) {
      const slider = el as HTMLInputElement;
      const numeric = parseFiniteNumeric(slider.value);
      if (numeric !== null) {
        const clamped = Math.min(
          MAX_DEALS_BUDGET_VND,
          Math.max(MIN_DEALS_BUDGET_VND, Math.round(numeric))
        );
        pending.budgetVnd = clamped;
        pending.focusKind = 'budget';
        pending.focusKey = null;
      }
      onMount();
      return;
    }

    if (el.tagName === 'SELECT') {
      const select = el as HTMLSelectElement;
      if (
        typeof select.value === 'string' &&
        VALID_SORT_OPTIONS.has(select.value)
      ) {
        pending.sortBy = select.value;
        pending.focusKind = 'sort';
        pending.focusKey = null;
      }
      onMount();
    }
  };

  const handleKeyDown = (event: Event) => {
    const el = asElement(event.target);
    if (!el || !isFacadeEvent(el) || !isInsideInteractiveControl(el)) return;
    const keyEvent = event as KeyboardEvent;
    const key = typeof keyEvent.key === 'string' ? keyEvent.key : '';
    const code = typeof keyEvent.code === 'string' ? keyEvent.code : '';
    const isSpaceKey = key === ' ' || key === 'Spacebar' || code === 'Space';
    if (
      isSpaceKey &&
      !keyEvent.altKey &&
      !keyEvent.ctrlKey &&
      !keyEvent.metaKey &&
      !keyEvent.shiftKey &&
      !keyEvent.repeat &&
      el.closest('[data-testid="deals-filter-sheet-trigger"]')
    ) {
      if (typeof keyEvent.preventDefault === 'function') {
        keyEvent.preventDefault();
      }
      pending.openFilterSheet = true;
      pending.focusKind = 'filter-sheet';
      pending.focusKey = null;
      onMount();
      return;
    }
    captureFocusTarget(el);
    onMount();
  };

  const handleClick = (event: Event) => {
    const el = asElement(event.target);
    let shouldTriggerMount = false;

    try {
      if (!el || !isFacadeEvent(el) || isInsideLink(el)) return;

      // 1. Show-more paging button (boolean: idempotent across retries; never
      // restore focus back onto this button because DealFinderWorkspace moves
      // focus to the first newly revealed card's `a[href]`).
      const showMoreBtn = el.closest(
        'button[aria-controls="rate-ranked-deals"]'
      );
      if (showMoreBtn) {
        pending.showMore = true;
        pending.focusKind = null;
        pending.focusKey = null;
        shouldTriggerMount = true;
        return;
      }

      // 2. Category show-more toggle & category pills
      const categoriesToggle = el.closest(
        '[data-testid="deals-categories-toggle"]'
      );
      if (categoriesToggle) {
        pending.toggleCategories = true;
        pending.focusKind = 'categories-toggle';
        pending.focusKey = null;
        shouldTriggerMount = true;
        return;
      }

      const categoryBtn = el.closest(
        '[data-testid="deals-category-group"] button:not([data-testid="deals-categories-toggle"])'
      );
      if (categoryBtn) {
        const idx = resolveIndexedButtonIndex(
          categoryBtn,
          container,
          'data-facade-category-index',
          '[data-testid="deals-category-group"] button:not([data-testid="deals-categories-toggle"])'
        );
        if (idx !== null) {
          pending.categoryIndex = idx;
          pending.focusKind = 'category';
          pending.focusKey = String(idx);
        }
        shouldTriggerMount = true;
        return;
      }

      // 4. Persona pills
      const personaBtn = el.closest('#rate-deal-personas button');
      if (personaBtn) {
        const idx = resolveIndexedButtonIndex(
          personaBtn,
          container,
          'data-facade-persona-index',
          '#rate-deal-personas button'
        );
        if (idx !== null) {
          pending.personaIndex = idx;
          pending.focusKind = 'persona';
          pending.focusKey = String(idx);
        }
        shouldTriggerMount = true;
        return;
      }

      // 5. Seasonal campaign filter chips
      const campaignBtn = el.closest('[data-testid^="deals-campaign-chip-"]');
      if (campaignBtn) {
        const tid = campaignBtn.getAttribute('data-testid');
        if (tid && CAMPAIGN_CHIP_TESTID_RE.test(tid)) {
          pending.campaignChipTestId = tid;
          pending.focusKind = 'campaign';
          pending.focusKey = tid;
        }
        shouldTriggerMount = true;
        return;
      }

      // 6. Radar store filter summary & chips
      const radarStoreSummary = el.closest(
        '[data-testid="radar-store-filter-summary"]'
      );
      if (radarStoreSummary) {
        const detailsEl = radarStoreSummary.closest(
          '[data-testid="radar-store-filter-details"]'
        ) as HTMLDetailsElement | null;
        if (!(event as MouseEvent).defaultPrevented) {
          const currentlyOpen = Boolean(
            detailsEl &&
            (detailsEl.open === true || detailsEl.getAttribute('open') !== null)
          );
          pending.openRadarStoreFilter = !currentlyOpen;
        }
        pending.focusKind = 'radar-store-summary';
        pending.focusKey = null;
        shouldTriggerMount = true;
        return;
      }

      const radarStoreBtn = el.closest('[data-testid^="radar-store-chip-"]');
      if (radarStoreBtn) {
        const tid = radarStoreBtn.getAttribute('data-testid');
        if (tid && RADAR_STORE_CHIP_TESTID_RE.test(tid)) {
          pending.radarStoreChipTestId = tid;
          pending.openRadarStoreFilter = true;
          pending.focusKind = 'radar-store';
          pending.focusKey = tid;
        }
        shouldTriggerMount = true;
        return;
      }

      // 6b. Active filter summary chips & clear-filters button
      const activeFilterChipBtn = el.closest(
        '[data-testid^="deals-active-filter-"]'
      );
      if (activeFilterChipBtn) {
        const tid = activeFilterChipBtn.getAttribute('data-testid');
        if (tid && ACTIVE_FILTER_CHIP_TESTID_RE.test(tid)) {
          pending.activeFilterChipTestId = tid;
          pending.focusKind = null;
          pending.focusKey = null;
        }
        shouldTriggerMount = true;
        return;
      }

      if (el.closest('[data-testid="deals-clear-filters-btn"]')) {
        pending.clearAllFilters = true;
        pending.focusKind = null;
        pending.focusKey = null;
        shouldTriggerMount = true;
        return;
      }

      // 7. Ranked card Watchlist / Compare quick toggle buttons
      const cardActionBtn = el.closest(
        'button[data-facade-card-rank][data-facade-card-action]'
      );
      if (cardActionBtn) {
        const rank = parseNonNegativeInt(
          cardActionBtn.getAttribute('data-facade-card-rank')
        );
        const action = cardActionBtn.getAttribute('data-facade-card-action');
        if (
          rank !== null &&
          rank >= 1 &&
          (action === 'watchlist' || action === 'compare') &&
          pending.cardActions.length < MAX_PENDING_CARD_ACTIONS
        ) {
          pending.cardActions.push({ rank, action });
        }
        shouldTriggerMount = true;
        return;
      }

      // 7b. Filter sheet trigger button
      if (el.closest('[data-testid="deals-filter-sheet-trigger"]')) {
        pending.openFilterSheet = true;
        pending.focusKind = 'filter-sheet';
        pending.focusKey = null;
        shouldTriggerMount = true;
        return;
      }

      // 8. Empty-state reset button
      const emptyResetBtn = el.closest(
        'button[data-facade-empty-reset="true"]'
      );
      if (emptyResetBtn) {
        pending.emptyReset = true;
        pending.focusKind = null;
        pending.focusKey = null;
        shouldTriggerMount = true;
        return;
      }

      // 9. Native <select>: preload on click without unmounting while the OS
      // picker is open; the `change` event mounts and replays the chosen value.
      if (el.closest('select')) {
        onPreload();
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

  const containerListeners: ReadonlyArray<readonly [string, EventListener]> = [
    ['pointerdown', handlePointerDown],
    ['focusin', handleFocusIn],
    ['focusout', handleFocusOut],
    ['input', handleInputOrChange],
    ['change', handleInputOrChange],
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
  nextValue: string,
  dispatchChange = false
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
      if (dispatchChange) {
        input.dispatchEvent(new Event('change', { bubbles: true }));
      }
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

function findCardActionButton(
  container: HTMLElement,
  rank: number,
  action: PendingDealCardActionKind
): HTMLElement | null {
  if (typeof container.querySelector !== 'function') return null;
  const card = container.querySelector(
    `[data-testid="deals-ranked-card-${rank}"]`
  );
  if (!card || typeof card.querySelectorAll !== 'function') return null;
  const buttons = card.querySelectorAll<HTMLElement>('button');
  const index = action === 'watchlist' ? 0 : 1;
  return buttons[index] ?? null;
}

function findEmptyResetButton(container: HTMLElement): HTMLElement | null {
  if (typeof container.querySelector !== 'function') return null;
  if (container.querySelector('#rate-ranked-deals') !== null) return null;
  const cards = container.querySelectorAll('.rate-card');
  for (let i = cards.length - 1; i >= 0; i -= 1) {
    const card = cards[i];
    if (!card) continue;
    if (card.getAttribute('data-testid') === 'cross-platform-deal-radar') {
      continue;
    }
    if (card.querySelector('input[type="search"]')) {
      continue;
    }
    const btn = card.querySelector<HTMLElement>('button');
    if (btn) return btn;
  }
  return null;
}

/**
 * Replays any facade interactions captured while `DealFinderWorkspace` was
 * still downloading onto the newly committed interactive DOM. Returns a cleanup
 * function that cancels any deferred replay timers if the component unmounts.
 */
export function replayPendingDealsInteraction(
  container: HTMLElement | null,
  pending: PendingDealsInteraction
): () => void {
  const snapshot: PendingDealsInteraction = {
    ...pending,
    cardActions: [...pending.cardActions],
  };

  Object.assign(pending, createEmptyPendingDealsInteraction());

  if (!container || container.isConnected === false) {
    return () => {};
  }

  const timers: ReturnType<typeof setTimeout>[] = [];

  if (
    snapshot.searchQuery !== null &&
    typeof container.querySelector === 'function'
  ) {
    const searchInput = container.querySelector<HTMLInputElement>(
      'input[type="search"]'
    );
    applyNativeInputValue(searchInput, snapshot.searchQuery);
  }

  if (
    snapshot.budgetVnd !== null &&
    typeof container.querySelector === 'function'
  ) {
    const slider = container.querySelector<HTMLInputElement>(
      '[data-testid="deals-budget-slider"]'
    );
    applyNativeInputValue(slider, String(snapshot.budgetVnd), true);
  }

  if (
    snapshot.sortBy !== null &&
    VALID_SORT_OPTIONS.has(snapshot.sortBy) &&
    typeof container.querySelector === 'function'
  ) {
    const sortSelect = container.querySelector<HTMLSelectElement>('select');
    applyNativeSelectValue(sortSelect, snapshot.sortBy);
  }

  // Queue all replayed click actions onto macrotasks (`setTimeout(..., 0)`) so
  // React finishes `DealFinderWorkspace`'s initial mount passive `useEffect`s
  // (including `focusCardIndex`, `DropdownMenu` popover listeners, and
  // Watchlist/Compare localStorage hydration) before any replayed click runs.
  const actions: Array<() => void> = [];

  if (snapshot.emptyReset) {
    actions.push(() => {
      clickElement(findEmptyResetButton(container));
    });
  }

  if (snapshot.toggleCategories) {
    actions.push(() => {
      clickElement(
        container.querySelector('[data-testid="deals-categories-toggle"]')
      );
    });
  }

  if (snapshot.categoryIndex !== null) {
    const idx = snapshot.categoryIndex;
    actions.push(() => {
      const pills = container.querySelectorAll(
        '[data-testid="deals-category-group"] button:not([data-testid="deals-categories-toggle"])'
      );
      clickElement(pills[idx]);
    });
  }

  if (snapshot.personaIndex !== null) {
    const idx = snapshot.personaIndex;
    actions.push(() => {
      const pills = container.querySelectorAll('#rate-deal-personas button');
      clickElement(pills[idx]);
    });
  }

  if (
    snapshot.campaignChipTestId &&
    CAMPAIGN_CHIP_TESTID_RE.test(snapshot.campaignChipTestId)
  ) {
    const tid = snapshot.campaignChipTestId;
    actions.push(() => {
      clickElement(container.querySelector(`[data-testid="${tid}"]`));
    });
  }

  if (snapshot.openRadarStoreFilter !== null) {
    const desiredOpen = snapshot.openRadarStoreFilter;
    actions.push(() => {
      const detailsEl = container.querySelector(
        '[data-testid="radar-store-filter-details"]'
      ) as HTMLDetailsElement | null;
      const summaryEl = container.querySelector(
        '[data-testid="radar-store-filter-summary"]'
      );
      const liveOpen = Boolean(
        detailsEl &&
        (detailsEl.open === true || detailsEl.getAttribute('open') !== null)
      );
      if (liveOpen !== desiredOpen) {
        clickElement(summaryEl);
      }
    });
  }

  if (
    snapshot.radarStoreChipTestId &&
    RADAR_STORE_CHIP_TESTID_RE.test(snapshot.radarStoreChipTestId)
  ) {
    const tid = snapshot.radarStoreChipTestId;
    actions.push(() => {
      clickElement(container.querySelector(`[data-testid="${tid}"]`));
    });
  }

  if (snapshot.clearAllFilters) {
    actions.push(() => {
      clickElement(
        container.querySelector('[data-testid="deals-clear-filters-btn"]')
      );
    });
  } else if (
    snapshot.activeFilterChipTestId &&
    ACTIVE_FILTER_CHIP_TESTID_RE.test(snapshot.activeFilterChipTestId)
  ) {
    const tid = snapshot.activeFilterChipTestId;
    actions.push(() => {
      clickElement(container.querySelector(`[data-testid="${tid}"]`));
    });
  }

  if (snapshot.openFilterSheet) {
    actions.push(() => {
      clickElement(
        container.querySelector('[data-testid="deals-filter-sheet-trigger"]')
      );
    });
  }

  const preResolvedCardButtons = snapshot.cardActions.map((item) =>
    findCardActionButton(container, item.rank, item.action)
  );
  for (let i = 0; i < snapshot.cardActions.length; i += 1) {
    const resolvedBtn = preResolvedCardButtons[i];
    const item = snapshot.cardActions[i]!;
    actions.push(() => {
      const target =
        resolvedBtn && resolvedBtn.isConnected !== false
          ? resolvedBtn
          : findCardActionButton(container, item.rank, item.action);
      clickElement(target);
    });
  }

  if (snapshot.showMore) {
    actions.push(() => {
      clickElement(
        container.querySelector('button[aria-controls="rate-ranked-deals"]')
      );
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

  // Never override focus when showMore, emptyReset, or openFilterSheet was replayed,
  // because DealFinderWorkspace manages focus into the new card or native modal Sheet.
  if (
    !snapshot.showMore &&
    !snapshot.emptyReset &&
    !snapshot.openFilterSheet &&
    snapshot.focusKind &&
    typeof document !== 'undefined'
  ) {
    const active = document.activeElement;
    const focusLost =
      !active ||
      active === document.body ||
      active === document.documentElement ||
      (active as Node).isConnected === false;

    if (focusLost && typeof container.querySelector === 'function') {
      let targetEl: HTMLElement | null = null;
      if (snapshot.focusKind === 'search') {
        targetEl = container.querySelector<HTMLElement>('input[type="search"]');
      } else if (snapshot.focusKind === 'budget') {
        targetEl = container.querySelector<HTMLElement>(
          '[data-testid="deals-budget-slider"]'
        );
      } else if (snapshot.focusKind === 'sort') {
        targetEl = container.querySelector<HTMLElement>('select');
      } else if (snapshot.focusKind === 'categories-toggle') {
        targetEl = container.querySelector<HTMLElement>(
          '[data-testid="deals-categories-toggle"]'
        );
      } else if (snapshot.focusKind === 'category' && snapshot.focusKey) {
        const idx = parseNonNegativeInt(snapshot.focusKey);
        if (idx !== null) {
          const pills = container.querySelectorAll<HTMLElement>(
            '[data-testid="deals-category-group"] button:not([data-testid="deals-categories-toggle"])'
          );
          targetEl = pills[idx] ?? null;
        }
      } else if (snapshot.focusKind === 'persona' && snapshot.focusKey) {
        const idx = parseNonNegativeInt(snapshot.focusKey);
        if (idx !== null) {
          const pills = container.querySelectorAll<HTMLElement>(
            '#rate-deal-personas button'
          );
          targetEl = pills[idx] ?? null;
        }
      } else if (
        snapshot.focusKind === 'campaign' &&
        snapshot.focusKey &&
        CAMPAIGN_CHIP_TESTID_RE.test(snapshot.focusKey)
      ) {
        targetEl = container.querySelector<HTMLElement>(
          `[data-testid="${snapshot.focusKey}"]`
        );
      } else if (
        snapshot.focusKind === 'radar-store' &&
        snapshot.focusKey &&
        RADAR_STORE_CHIP_TESTID_RE.test(snapshot.focusKey)
      ) {
        targetEl = container.querySelector<HTMLElement>(
          `[data-testid="${snapshot.focusKey}"]`
        );
      } else if (snapshot.focusKind === 'radar-store-summary') {
        targetEl = container.querySelector<HTMLElement>(
          '[data-testid="radar-store-filter-summary"]'
        );
      } else if (
        snapshot.focusKind === 'active-filter-chip' &&
        snapshot.focusKey &&
        ACTIVE_FILTER_CHIP_TESTID_RE.test(snapshot.focusKey)
      ) {
        targetEl = container.querySelector<HTMLElement>(
          `[data-testid="${snapshot.focusKey}"]`
        );
      } else if (snapshot.focusKind === 'clear-filters') {
        targetEl = container.querySelector<HTMLElement>(
          '[data-testid="deals-clear-filters-btn"]'
        );
      } else if (snapshot.focusKind === 'filter-sheet') {
        targetEl = container.querySelector<HTMLElement>(
          '[data-testid="deals-filter-sheet-trigger"]'
        );
      } else if (snapshot.focusKind === 'show-more') {
        targetEl = container.querySelector<HTMLElement>(
          'button[aria-controls="rate-ranked-deals"]'
        );
      } else if (snapshot.focusKind === 'card-action' && snapshot.focusKey) {
        const parts = snapshot.focusKey.split(':');
        const rank = parseNonNegativeInt(parts[0] ?? null);
        const action = parts[1];
        if (
          rank !== null &&
          rank >= 1 &&
          (action === 'watchlist' || action === 'compare')
        ) {
          targetEl = findCardActionButton(container, rank, action);
        }
      } else if (snapshot.focusKind === 'empty-reset') {
        targetEl = findEmptyResetButton(container);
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

function DealsMountCommitEffect({
  containerRef,
  pendingRef,
  replayCleanupRef,
  onBeforeReplay,
  onCommitted,
}: {
  readonly containerRef: React.RefObject<HTMLDivElement | null>;
  readonly pendingRef: React.RefObject<PendingDealsInteraction>;
  readonly replayCleanupRef: React.RefObject<(() => void) | null>;
  readonly onBeforeReplay: () => void;
  readonly onCommitted: () => void;
}) {
  // Detach facade listeners synchronously on commit via useLayoutEffect (this
  // component only renders after shouldMount=true on the client, never on SSR)
  // so no live click can be double-captured between commit and paint.
  useLayoutEffect(() => {
    onBeforeReplay();
    const cancelDeferred = replayPendingDealsInteraction(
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

export type LazyDealFinderWorkspaceProps = ComponentProps<
  typeof DealFinderWorkspace
> & {
  readonly ssrFallback?: ReactNode;
  readonly children?: ReactNode;
};

/**
 * Interaction- and URL-gated client `React.lazy` loader for
 * `DealFinderWorkspace` (DOS/Rate#3991).
 *
 * The server renders a zero-JS-cost SSR facade (`DealFinderSsrFacade`) via
 * `ssrFallback` with identical initial DOM and 0.000 CLS, while this React-only
 * client wrapper defers `DealFinderWorkspace` (and `deals-scoring`,
 * `DropdownMenu`, `CompareQuickToggle`, `WatchlistQuickToggle`) until a visitor
 * interacts with a filter/control, loads `/deals` with active URL query params,
 * navigates back/forward to a filtered URL, or prints the page.
 */
export function LazyDealFinderWorkspace({
  ssrFallback,
  children,
  ...workspaceProps
}: LazyDealFinderWorkspaceProps) {
  const [shouldMount, setShouldMount] = useState(false);
  const [hasCommitted, setHasCommitted] = useState(false);
  const containerRef = useRef<HTMLDivElement | null>(null);
  const isMountedRef = useRef(true);
  const pointerDownActiveRef = useRef(false);
  const deferredMountRef = useRef(false);
  const facadeCleanupRef = useRef<(() => void) | null>(null);
  const replayCleanupRef = useRef<(() => void) | null>(null);
  const pendingRef = useRef<PendingDealsInteraction>(
    createEmptyPendingDealsInteraction()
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
    void loadDealFinderWorkspace()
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

  const hasInitialUrlFilters = hasDealsUrlParams(
    workspaceProps.initialUrlState
  );

  // Immediately hydrate when `/deals` loads with active query params so
  // filtered/paginated/sorted URLs are interactive without an extra click.
  useEffect(() => {
    if (shouldMount) return;
    if (hasInitialUrlFilters || hasDealsUrlParams(readWindowSearch())) {
      requestMount();
    }
  }, [shouldMount, hasInitialUrlFilters, requestMount]);

  // Upgrade on browser back/forward into filtered deals URLs and before print.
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
    if (hasCommitted) return;
    const stop = observeDealsFacadeInteraction(containerRef.current, {
      pending: pendingRef.current,
      onPreload: preloadDealFinderWorkspace,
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

  const resolvedFallback = ssrFallback ?? children ?? DEFAULT_DEALS_FALLBACK;

  return (
    <div ref={containerRef} data-lazy-section="deal-finder">
      {shouldMount ? (
        <DealsErrorBoundary fallback={resolvedFallback}>
          <Suspense fallback={resolvedFallback}>
            <InnerDealFinderWorkspace {...workspaceProps} />
            <DealsMountCommitEffect
              containerRef={containerRef}
              pendingRef={pendingRef}
              replayCleanupRef={replayCleanupRef}
              onBeforeReplay={detachFacadeObserver}
              onCommitted={handleCommitted}
            />
          </Suspense>
        </DealsErrorBoundary>
      ) : (
        resolvedFallback
      )}
    </div>
  );
}

export default LazyDealFinderWorkspace;
