'use client';

import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type MouseEvent as ReactMouseEvent,
} from 'react';
import { cn } from '@/lib/utils';
import {
  UNSAFE_OBJECT_KEYS,
  forEachOwnArrayEntry,
  normalizeZero,
  readSafeOwnProp,
  safeIsArray,
  sanitizeInlineText,
} from '@/lib/client-guards';
import scrollStyles from '@/components/elementary/scroll-affordance.module.css';

const SAFE_DOM_ID_RE = /^[a-zA-Z][a-zA-Z0-9_-]{0,95}$/;
const MAX_JUMP_ITEMS = 12;
const MAX_JUMP_ITEM_SCAN = 64;
const MAX_ORDERED_IDS_SCAN = 256;
const MAX_SECTION_STATES_SCAN = 512;
const MAX_OBSERVER_ENTRIES = 256;
const DEFAULT_STICKY_THRESHOLD_PX = 140;
const DEFAULT_JUMP_NAV_HEIGHT_PX = 46;
const DEFAULT_DESKTOP_NAV_CLEARANCE_PX = 74;
const DEFAULT_MOBILE_NAV_CLEARANCE_PX = 68;
const EXTRA_SCROLL_BREATHING_PX = 16;
const SCROLL_FADE_PX = 24;
export const JUMP_BAR_CLEARANCE_CSS_VAR = '--rate-pdv-jump-clearance';

export interface JumpBarStyleLike {
  setProperty(name: string, value: string): void;
  removeProperty(name: string): string | void;
}

export interface JumpBarRectLike {
  readonly top?: number;
  readonly height?: number;
}

export interface JumpBarElementLike {
  readonly id?: string;
  readonly isConnected?: boolean;
  readonly parentElement?: JumpBarElementLike | null;
  readonly offsetLeft?: number;
  readonly offsetWidth?: number;
  readonly scrollLeft?: number;
  readonly clientWidth?: number;
  readonly firstElementChild?: unknown;
  readonly lastElementChild?: unknown;
  readonly style?: JumpBarStyleLike | null;
  getBoundingClientRect?: () => JumpBarRectLike;
  scrollTo?: (options: ScrollToOptions) => void;
}

export interface JumpBarIntersectionEntryLike {
  readonly target?: JumpBarElementLike | null;
  readonly isIntersecting?: boolean;
  readonly intersectionRatio?: number;
  readonly boundingClientRect?: JumpBarRectLike | null;
}

export interface JumpBarIntersectionObserverLike {
  observe(target: unknown): void;
  unobserve?(target: unknown): void;
  disconnect(): void;
}

export type JumpBarIntersectionObserverConstructor = new (
  callback: (entries: Iterable<JumpBarIntersectionEntryLike>) => void,
  options?: IntersectionObserverInit
) => JumpBarIntersectionObserverLike;

export interface JumpBarResizeObserverLike {
  observe(target: unknown): void;
  disconnect(): void;
}

export type JumpBarResizeObserverConstructor = new (
  callback: () => void
) => JumpBarResizeObserverLike;

export interface JumpBarMutationObserverLike {
  observe(target: unknown, options?: MutationObserverInit): void;
  disconnect(): void;
}

export type JumpBarMutationObserverConstructor = new (
  callback: () => void
) => JumpBarMutationObserverLike;

export interface JumpBarCssLike {
  supports?: (property: string, value: string) => boolean;
}

export interface JumpBarWindowLike {
  readonly innerWidth?: number;
  readonly scrollY?: number;
  readonly location?: { hash: string } | null;
  readonly history?: {
    replaceState?: (
      data: unknown,
      unused: string,
      url?: string | URL | null
    ) => void;
  } | null;
  matchMedia?: (query: string) => { readonly matches: boolean };
  addEventListener?: (
    type: string,
    listener: EventListenerOrEventListenerObject,
    options?: boolean | AddEventListenerOptions
  ) => void;
  removeEventListener?: (
    type: string,
    listener: EventListenerOrEventListenerObject,
    options?: boolean | EventListenerOptions
  ) => void;
  scrollTo?: (options: ScrollToOptions) => void;
  dispatchEvent?: (event: Event) => boolean;
}

export interface JumpBarDocumentLike {
  readonly documentElement?: JumpBarElementLike | null;
  querySelector?: (selector: string) => JumpBarElementLike | null;
  getElementById?: (id: string) => (HTMLElement & JumpBarElementLike) | null;
}

export interface JumpBarClickEventLike {
  readonly defaultPrevented?: boolean;
  readonly metaKey?: boolean;
  readonly ctrlKey?: boolean;
  readonly shiftKey?: boolean;
  readonly altKey?: boolean;
  readonly button?: number;
  preventDefault?: () => void;
}

function safeDisconnect(
  observer: { disconnect?: () => void } | null | undefined
): void {
  if (!observer) return;
  try {
    if (typeof observer.disconnect === 'function') {
      observer.disconnect();
    }
  } catch {
    // Ignore disconnect errors during teardown or recovery.
  }
}

function safeGetElementById(
  doc: JumpBarDocumentLike | null | undefined,
  id: string
): (HTMLElement & JumpBarElementLike) | null {
  if (!doc || !id) return null;
  try {
    if (typeof doc.getElementById !== 'function') return null;
    return doc.getElementById(id) ?? null;
  } catch {
    return null;
  }
}

function safeIsConnected(node: unknown): boolean {
  if (!node || typeof node !== 'object') return false;
  try {
    return Boolean((node as { isConnected?: unknown }).isConnected);
  } catch {
    return false;
  }
}

function forEachObserverEntry(
  entries: unknown,
  visitor: (entry: unknown) => boolean | void
): boolean {
  if (
    entries === null ||
    entries === undefined ||
    typeof entries !== 'object'
  ) {
    return false;
  }

  let iterFn: unknown;
  try {
    iterFn = (entries as Record<symbol, unknown>)[Symbol.iterator];
  } catch {
    return false;
  }
  if (typeof iterFn !== 'function') {
    return false;
  }

  let iterator: Iterator<unknown>;
  try {
    const rawIterator: unknown = Reflect.apply(iterFn, entries, []);
    if (
      rawIterator === null ||
      typeof rawIterator !== 'object' ||
      typeof (rawIterator as Iterator<unknown>).next !== 'function'
    ) {
      return false;
    }
    iterator = rawIterator as Iterator<unknown>;
  } catch {
    return false;
  }

  for (let i = 0; i < MAX_OBSERVER_ENTRIES; i += 1) {
    let step: IteratorResult<unknown>;
    try {
      step = iterator.next();
    } catch {
      break;
    }
    if (step === null || typeof step !== 'object') {
      break;
    }
    let done: boolean;
    let value: unknown;
    try {
      done = Boolean(step.done);
      if (done) break;
      value = step.value;
    } catch {
      break;
    }
    try {
      if (visitor(value) === false) break;
    } catch {
      // Isolate per-entry getter/callback errors so remaining entries run.
    }
  }
  return true;
}

export function supportsScrollStateContainerQuery(
  cssObj: JumpBarCssLike | null | undefined = typeof CSS !== 'undefined'
    ? CSS
    : undefined
): boolean {
  if (!cssObj) return false;
  try {
    return (
      typeof cssObj.supports === 'function' &&
      Boolean(cssObj.supports('container-type', 'scroll-state'))
    );
  } catch {
    return false;
  }
}

/**
 * Moves keyboard focus to a jumped-to section without triggering a duplicate
 * browser scroll, so subsequent Tab presses continue inside the destination.
 */
export function focusJumpTarget(
  target: HTMLElement | null | undefined
): boolean {
  if (!target) return false;
  try {
    if (typeof target.focus !== 'function') return false;
    const existingTabIndex =
      typeof target.getAttribute === 'function'
        ? target.getAttribute('tabindex')
        : null;
    if (
      existingTabIndex === null &&
      target.tabIndex < 0 &&
      typeof target.setAttribute === 'function'
    ) {
      target.setAttribute('tabindex', '-1');
    }
    target.focus({ preventScroll: true });
    return true;
  } catch {
    return false;
  }
}

export interface ProductDetailJumpItem {
  readonly id: string;
  readonly label: string;
}

export interface ProductDetailJumpBarProps {
  readonly items: readonly ProductDetailJumpItem[];
  readonly ariaLabel: string;
  readonly testId?: string;
  readonly className?: string;
}

export function sanitizeJumpBarItems(raw: unknown): ProductDetailJumpItem[] {
  const seen = new Set<string>();
  const out: ProductDetailJumpItem[] = [];
  forEachOwnArrayEntry(raw, MAX_JUMP_ITEM_SCAN, (entry) => {
    if (out.length >= MAX_JUMP_ITEMS) return false;
    const rawId = readSafeOwnProp(entry, 'id');
    const rawLabel = readSafeOwnProp(entry, 'label');
    const id = sanitizeInlineText(rawId, 96, false).replace(/^#+/, '');
    const label = sanitizeInlineText(rawLabel, 80, true);
    if (
      !id ||
      !label ||
      UNSAFE_OBJECT_KEYS.has(id.toLowerCase()) ||
      !SAFE_DOM_ID_RE.test(id) ||
      seen.has(id)
    ) {
      return;
    }
    seen.add(id);
    out.push({ id, label });
  });
  return out;
}

export interface JumpSectionIntersectionState {
  readonly id: string;
  readonly isIntersecting: boolean;
  readonly top: number;
}

/**
 * Pure active-section resolver for `ProductDetailJumpBar`.
 * Prefers the highest intersecting section closest to the reading line; if
 * nothing currently intersects (for example inside a long section or past the
 * last trigger band), falls back to the last section whose top passed above
 * the sticky threshold, preserving `currentActiveId` when still valid.
 */
export function resolveActiveJumpSection(
  states: readonly JumpSectionIntersectionState[],
  orderedIds: readonly string[],
  currentActiveId: string | null,
  stickyThresholdPx = DEFAULT_STICKY_THRESHOLD_PX
): string | null {
  const allowed = new Set<string>();
  const cleanOrderedIds: string[] = [];
  forEachOwnArrayEntry(orderedIds, MAX_ORDERED_IDS_SCAN, (rawId) => {
    if (typeof rawId !== 'string' || rawId.length === 0 || allowed.has(rawId)) {
      return;
    }
    allowed.add(rawId);
    cleanOrderedIds.push(rawId);
  });
  if (cleanOrderedIds.length === 0) return null;

  const safeThreshold =
    typeof stickyThresholdPx === 'number' && Number.isFinite(stickyThresholdPx)
      ? normalizeZero(stickyThresholdPx)
      : DEFAULT_STICKY_THRESHOLD_PX;

  const byId = new Map<string, JumpSectionIntersectionState>();
  forEachOwnArrayEntry(states, MAX_SECTION_STATES_SCAN, (rawState) => {
    const id = readSafeOwnProp(rawState, 'id');
    if (typeof id !== 'string' || !allowed.has(id)) return;
    const isIntersecting = readSafeOwnProp(rawState, 'isIntersecting');
    if (typeof isIntersecting !== 'boolean') return;
    const top = readSafeOwnProp(rawState, 'top');
    if (typeof top !== 'number' || !Number.isFinite(top)) return;
    byId.set(id, {
      id,
      isIntersecting,
      top: normalizeZero(top),
    });
  });

  // 1. Among intersecting sections, pick the one closest to the top sticky line
  //    (with a slight preference for sections at or just below the threshold).
  let bestIntersecting: JumpSectionIntersectionState | null = null;
  let bestDistance = Number.POSITIVE_INFINITY;
  for (const id of cleanOrderedIds) {
    const entry = byId.get(id);
    if (!entry || !entry.isIntersecting) continue;
    const distance = Math.abs(entry.top - safeThreshold);
    if (Number.isFinite(distance) && distance < bestDistance) {
      bestDistance = distance;
      bestIntersecting = entry;
    }
  }
  if (bestIntersecting) {
    return bestIntersecting.id;
  }

  // 2. No section currently intersects the observer band: pick the last section
  //    in document order whose top edge has scrolled past the sticky threshold.
  let passedId: string | null = null;
  for (const id of cleanOrderedIds) {
    const entry = byId.get(id);
    if (entry && Number.isFinite(entry.top) && entry.top <= safeThreshold) {
      passedId = id;
    }
  }
  if (passedId) {
    return passedId;
  }

  if (typeof currentActiveId === 'string' && allowed.has(currentActiveId)) {
    return currentActiveId;
  }
  return cleanOrderedIds[0] ?? null;
}

export function computeJumpScrollTop(
  targetRectTop: number,
  currentScrollY: number,
  clearancePx: number
): number {
  const safeRectTop = Number.isFinite(targetRectTop) ? targetRectTop : 0;
  const safeScrollY = Number.isFinite(currentScrollY) ? currentScrollY : 0;
  const safeClearance =
    Number.isFinite(clearancePx) && clearancePx >= 0 ? clearancePx : 0;
  const raw = Math.round(safeRectTop + safeScrollY - safeClearance);
  if (!Number.isFinite(raw)) return 0;
  return normalizeZero(Math.max(0, raw));
}

export function resolveJumpScrollBehavior(
  prefersReducedMotion: boolean
): ScrollBehavior {
  return prefersReducedMotion === true ? 'auto' : 'smooth';
}

export function computeJumpTabHorizontalScroll(
  tabOffsetLeft: number,
  tabWidth: number,
  navScrollLeft: number,
  navClientWidth: number,
  padPx = 16
): number | null {
  if (
    !Number.isFinite(tabOffsetLeft) ||
    !Number.isFinite(tabWidth) ||
    tabWidth < 0 ||
    !Number.isFinite(navScrollLeft) ||
    !Number.isFinite(navClientWidth) ||
    navClientWidth <= 0 ||
    !Number.isFinite(padPx) ||
    padPx < 0
  ) {
    return null;
  }
  const visibleStart = navScrollLeft + padPx;
  const visibleEnd = navScrollLeft + navClientWidth - padPx;
  const tabEnd = tabOffsetLeft + tabWidth;
  if (
    !Number.isFinite(visibleStart) ||
    !Number.isFinite(visibleEnd) ||
    !Number.isFinite(tabEnd)
  ) {
    return null;
  }
  if (tabOffsetLeft >= visibleStart && tabEnd <= visibleEnd) {
    return null;
  }
  const raw = Math.round(tabOffsetLeft - (navClientWidth - tabWidth) / 2);
  if (!Number.isFinite(raw)) {
    return null;
  }
  return normalizeZero(Math.max(0, raw));
}

function readReducedMotionPreference(
  win: JumpBarWindowLike | null | undefined = typeof window !== 'undefined'
    ? window
    : undefined
): boolean {
  if (!win) return false;
  try {
    return Boolean(
      win.matchMedia?.('(prefers-reduced-motion: reduce)').matches
    );
  } catch {
    return false;
  }
}

function readStickyNavbarHeight(
  win: JumpBarWindowLike | null | undefined = typeof window !== 'undefined'
    ? window
    : undefined,
  doc: JumpBarDocumentLike | null | undefined = typeof document !== 'undefined'
    ? document
    : undefined
): number {
  if (!win || !doc) {
    return DEFAULT_DESKTOP_NAV_CLEARANCE_PX;
  }
  try {
    const header =
      typeof doc.querySelector === 'function'
        ? doc.querySelector('.header')
        : null;
    if (header && typeof header.getBoundingClientRect === 'function') {
      const rawHeight = header.getBoundingClientRect().height;
      const h =
        typeof rawHeight === 'number' ? Math.round(rawHeight) : Number.NaN;
      if (Number.isFinite(h) && h >= 44 && h <= 120) {
        return h;
      }
    }
    const innerWidth = win.innerWidth;
    if (typeof innerWidth === 'number' && Number.isFinite(innerWidth)) {
      return innerWidth >= 992
        ? DEFAULT_DESKTOP_NAV_CLEARANCE_PX
        : DEFAULT_MOBILE_NAV_CLEARANCE_PX;
    }
    return DEFAULT_DESKTOP_NAV_CLEARANCE_PX;
  } catch {
    return DEFAULT_DESKTOP_NAV_CLEARANCE_PX;
  }
}

function readJumpNavHeight(nav: JumpBarElementLike | null | undefined): number {
  if (!nav) return DEFAULT_JUMP_NAV_HEIGHT_PX;
  try {
    if (typeof nav.getBoundingClientRect !== 'function') {
      return DEFAULT_JUMP_NAV_HEIGHT_PX;
    }
    const rawHeight = nav.getBoundingClientRect().height;
    if (typeof rawHeight === 'number' && Number.isFinite(rawHeight)) {
      const rounded = Math.round(rawHeight);
      if (rounded >= 0) return normalizeZero(rounded);
    }
    return DEFAULT_JUMP_NAV_HEIGHT_PX;
  } catch {
    return DEFAULT_JUMP_NAV_HEIGHT_PX;
  }
}

export function setupStickyTopSync(
  shell: JumpBarElementLike | null | undefined,
  win: JumpBarWindowLike | null | undefined = typeof window !== 'undefined'
    ? window
    : undefined,
  doc: JumpBarDocumentLike | null | undefined = typeof document !== 'undefined'
    ? document
    : undefined,
  ResizeObserverCtor:
    | JumpBarResizeObserverConstructor
    | null
    | undefined = typeof ResizeObserver !== 'undefined'
    ? (ResizeObserver as unknown as JumpBarResizeObserverConstructor)
    : undefined
): () => void {
  if (!shell || !win) return () => {};
  let disposed = false;
  const syncTop = () => {
    if (disposed) return;
    const navH = readStickyNavbarHeight(win, doc);
    try {
      shell.style?.setProperty('--rate-pdv-jump-top', `${navH}px`);
    } catch {
      // Ignore style errors in restricted DOM environments.
    }
  };
  syncTop();
  let attached = false;
  try {
    if (typeof win.addEventListener === 'function') {
      win.addEventListener('resize', syncTop, { passive: true });
      attached = true;
    }
  } catch {
    attached = false;
  }
  let ro: JumpBarResizeObserverLike | null = null;
  if (typeof ResizeObserverCtor === 'function' && doc) {
    try {
      const header =
        typeof doc.querySelector === 'function'
          ? doc.querySelector('.header')
          : null;
      if (header) {
        ro = new ResizeObserverCtor(syncTop);
        ro.observe(header);
      }
    } catch {
      safeDisconnect(ro);
      ro = null;
    }
  }
  return () => {
    disposed = true;
    safeDisconnect(ro);
    if (!attached) return;
    try {
      if (typeof win.removeEventListener === 'function') {
        win.removeEventListener('resize', syncTop);
      }
    } catch {
      // Ignore listener removal errors.
    }
  };
}

export function setupStuckStateObserver(options: {
  shell: JumpBarElementLike | null | undefined;
  setStuck: (stuck: boolean) => void;
  win?: JumpBarWindowLike | null;
  doc?: JumpBarDocumentLike | null;
  cssObj?: JumpBarCssLike | null;
  IntersectionObserverCtor?: JumpBarIntersectionObserverConstructor | null;
  ResizeObserverCtor?: JumpBarResizeObserverConstructor | null;
}): () => void {
  const {
    shell,
    setStuck,
    win = typeof window !== 'undefined' ? window : undefined,
    doc = typeof document !== 'undefined' ? document : undefined,
    cssObj = typeof CSS !== 'undefined' ? CSS : undefined,
    IntersectionObserverCtor = typeof IntersectionObserver !== 'undefined'
      ? (IntersectionObserver as unknown as JumpBarIntersectionObserverConstructor)
      : undefined,
    ResizeObserverCtor = typeof ResizeObserver !== 'undefined'
      ? (ResizeObserver as unknown as JumpBarResizeObserverConstructor)
      : undefined,
  } = options;

  if (!shell || typeof IntersectionObserverCtor !== 'function') {
    return () => {};
  }
  if (supportsScrollStateContainerQuery(cssObj)) {
    return () => {};
  }

  let currentTopOffset = readStickyNavbarHeight(win, doc);
  let disposed = false;
  let generation = 0;
  let observer: JumpBarIntersectionObserverLike | null = null;

  const attachObserver = (topOffset: number): boolean => {
    if (disposed) return false;
    const prev = observer;
    const prevGen = generation;
    const nextGen = prevGen + 1;
    generation = nextGen;
    let nextObserver: JumpBarIntersectionObserverLike | null = null;
    try {
      nextObserver = new IntersectionObserverCtor(
        (entries) => {
          if (disposed || nextGen !== generation) return;
          let latestStuck: boolean | null = null;
          forEachObserverEntry(entries, (rawEntry) => {
            if (disposed || nextGen !== generation) return false;
            if (!rawEntry || typeof rawEntry !== 'object') return;
            const entry = rawEntry as JumpBarIntersectionEntryLike;
            const ratio = entry.intersectionRatio;
            if (typeof ratio !== 'number' || !Number.isFinite(ratio)) return;
            const rect = entry.boundingClientRect;
            if (!rect || typeof rect !== 'object') return;
            const rectTop = rect.top;
            if (typeof rectTop !== 'number' || !Number.isFinite(rectTop))
              return;
            latestStuck = ratio < 1 && rectTop <= topOffset + 2;
          });
          if (!disposed && nextGen === generation && latestStuck !== null) {
            setStuck(latestStuck);
          }
        },
        {
          rootMargin: `-${topOffset + 1}px 0px 0px 0px`,
          threshold: [1],
        }
      );
      nextObserver.observe(shell);
      if (disposed || nextGen !== generation) {
        safeDisconnect(nextObserver);
        return false;
      }
      observer = nextObserver;
      safeDisconnect(prev);
      return true;
    } catch {
      if (generation === nextGen) {
        generation = prevGen;
      }
      safeDisconnect(nextObserver);
      return false;
    }
  };

  if (!attachObserver(currentTopOffset)) {
    disposed = true;
    safeDisconnect(observer);
    observer = null;
    return () => {};
  }

  const handleHeaderResize = () => {
    if (disposed) return;
    const nextTopOffset = readStickyNavbarHeight(win, doc);
    if (nextTopOffset === currentTopOffset) return;
    if (attachObserver(nextTopOffset)) {
      currentTopOffset = nextTopOffset;
    }
  };

  let resizeAttached = false;
  if (win) {
    try {
      if (typeof win.addEventListener === 'function') {
        win.addEventListener('resize', handleHeaderResize, { passive: true });
        resizeAttached = true;
      }
    } catch {
      resizeAttached = false;
    }
  }

  let ro: JumpBarResizeObserverLike | null = null;
  if (typeof ResizeObserverCtor === 'function' && doc) {
    try {
      const header =
        typeof doc.querySelector === 'function'
          ? doc.querySelector('.header')
          : null;
      if (header) {
        ro = new ResizeObserverCtor(handleHeaderResize);
        ro.observe(header);
      }
    } catch {
      safeDisconnect(ro);
      ro = null;
    }
  }

  return () => {
    disposed = true;
    safeDisconnect(ro);
    ro = null;
    safeDisconnect(observer);
    observer = null;
    if (!resizeAttached || !win) return;
    try {
      if (typeof win.removeEventListener === 'function') {
        win.removeEventListener('resize', handleHeaderResize);
      }
    } catch {
      // Ignore listener removal errors.
    }
  };
}

export function setupJumpBarClearanceSync(options: {
  orderedCount: number;
  getNav: () => JumpBarElementLike | null | undefined;
  doc?: JumpBarDocumentLike | null;
  ResizeObserverCtor?: JumpBarResizeObserverConstructor | null;
}): () => void {
  const {
    orderedCount,
    getNav,
    doc = typeof document !== 'undefined' ? document : undefined,
    ResizeObserverCtor = typeof ResizeObserver !== 'undefined'
      ? (ResizeObserver as unknown as JumpBarResizeObserverConstructor)
      : undefined,
  } = options;

  if (!doc || !Number.isFinite(orderedCount) || orderedCount <= 0) {
    return () => {};
  }

  let root: JumpBarElementLike | null = null;
  try {
    root = doc.documentElement ?? null;
  } catch {
    return () => {};
  }
  if (!root) return () => {};

  let disposed = false;
  const syncClearance = () => {
    if (disposed) return;
    let node: JumpBarElementLike | null | undefined;
    try {
      node = getNav();
    } catch {
      return;
    }
    if (!node) return;
    try {
      if (typeof node.getBoundingClientRect !== 'function') return;
      const rawHeight = node.getBoundingClientRect().height;
      const height =
        typeof rawHeight === 'number' ? Math.ceil(rawHeight) : Number.NaN;
      if (Number.isFinite(height) && height > 0) {
        root.style?.setProperty(
          JUMP_BAR_CLEARANCE_CSS_VAR,
          `${height + EXTRA_SCROLL_BREATHING_PX}px`
        );
      }
    } catch {
      // Ignore measurement/style errors in restricted environments.
    }
  };
  syncClearance();

  let ro: JumpBarResizeObserverLike | null = null;
  let initialNav: JumpBarElementLike | null | undefined = null;
  try {
    initialNav = getNav();
  } catch {
    initialNav = null;
  }
  if (typeof ResizeObserverCtor === 'function' && initialNav) {
    try {
      ro = new ResizeObserverCtor(syncClearance);
      ro.observe(initialNav);
    } catch {
      safeDisconnect(ro);
      ro = null;
    }
  }

  return () => {
    disposed = true;
    safeDisconnect(ro);
    try {
      root.style?.removeProperty(JUMP_BAR_CLEARANCE_CSS_VAR);
    } catch {
      // Ignore cleanup errors.
    }
  };
}

/**
 * Edge fades for browsers without CSS scroll-driven animations (Safari before
 * 26, Firefox before 159). The scrollbar is hidden, so the fade is the only cue
 * that more tabs exist. Sets the lengths that .scrollFadeX masks with.
 */
export function setupScrollFadeFallback(options: {
  nav: JumpBarElementLike | null | undefined;
  css?: JumpBarCssLike | null;
  IntersectionObserverCtor?: JumpBarIntersectionObserverConstructor | null;
}): () => void {
  const {
    nav,
    css = typeof CSS !== 'undefined' ? CSS : undefined,
    IntersectionObserverCtor = typeof IntersectionObserver !== 'undefined'
      ? (IntersectionObserver as unknown as JumpBarIntersectionObserverConstructor)
      : undefined,
  } = options;

  const first = nav?.firstElementChild;
  const last = nav?.lastElementChild;
  if (
    !nav ||
    !first ||
    !last ||
    typeof IntersectionObserverCtor !== 'function'
  ) {
    return () => {};
  }

  const setFade = (edge: 'l' | 'r', on: boolean) => {
    const name = `--rate-scroll-fade-${edge}`;
    if (on) nav.style?.setProperty(name, `${SCROLL_FADE_PX}px`);
    else nav.style?.removeProperty(name);
  };

  let observer: JumpBarIntersectionObserverLike | null = null;
  try {
    if (css?.supports?.('animation-timeline', 'scroll()')) return () => {};
    observer = new IntersectionObserverCtor(
      (entries) => {
        for (const entry of entries) {
          const hidden = (entry.intersectionRatio ?? 1) < 1;
          if (entry.target === first) setFade('l', hidden);
          if (entry.target === last) setFade('r', hidden);
        }
      },
      // 1px absorbs sub-pixel tab widths at either end.
      { root: nav as unknown as Element, rootMargin: '1px', threshold: 1 }
    );
    observer.observe(first);
    observer.observe(last);
  } catch {
    safeDisconnect(observer);
    return () => {};
  }

  return () => {
    safeDisconnect(observer);
    setFade('l', false);
    setFade('r', false);
  };
}

export function setupActiveSectionTracking(options: {
  orderedIds: readonly string[];
  states: Map<string, JumpSectionIntersectionState>;
  setActiveId: (
    next: string | null | ((prev: string | null) => string | null)
  ) => void;
  doc?: JumpBarDocumentLike | null;
  win?: JumpBarWindowLike | null;
  IntersectionObserverCtor?: JumpBarIntersectionObserverConstructor | null;
  MutationObserverCtor?: JumpBarMutationObserverConstructor | null;
}): () => void {
  const {
    orderedIds,
    states,
    setActiveId,
    doc = typeof document !== 'undefined' ? document : undefined,
    win = typeof window !== 'undefined' ? window : undefined,
    IntersectionObserverCtor = typeof IntersectionObserver !== 'undefined'
      ? (IntersectionObserver as unknown as JumpBarIntersectionObserverConstructor)
      : undefined,
    MutationObserverCtor = typeof MutationObserver !== 'undefined'
      ? (MutationObserver as unknown as JumpBarMutationObserverConstructor)
      : undefined,
  } = options;

  if (!doc || !safeIsArray(orderedIds) || orderedIds.length === 0) {
    return () => {};
  }

  const allowedIds = new Set<string>();
  const cleanIds: string[] = [];
  forEachOwnArrayEntry(orderedIds, MAX_ORDERED_IDS_SCAN, (rawId) => {
    if (
      typeof rawId !== 'string' ||
      rawId.length === 0 ||
      allowedIds.has(rawId)
    ) {
      return;
    }
    allowedIds.add(rawId);
    cleanIds.push(rawId);
  });
  if (cleanIds.length === 0) return () => {};

  // Seed initial active state from URL hash if it matches a rendered section.
  try {
    const rawHash = win?.location?.hash;
    if (typeof rawHash === 'string') {
      const hashId = rawHash.replace(/^#/, '');
      if (hashId && allowedIds.has(hashId)) {
        setActiveId(hashId);
      }
    }
  } catch {
    // Ignore location read errors.
  }

  if (typeof IntersectionObserverCtor !== 'function') {
    return () => {};
  }

  try {
    states.clear();
  } catch {
    // Ignore state reset errors.
  }

  const topThreshold = readStickyNavbarHeight(win, doc) + 64;
  const observedById = new Map<string, JumpBarElementLike>();
  const watchedParents = new Set<JumpBarElementLike>();

  let disposed = false;
  let observer: JumpBarIntersectionObserverLike | null = null;
  let parentObserver: JumpBarMutationObserverLike | null = null;
  let scrollAttached = false;

  const reconcileTargets = () => {
    if (disposed || !observer) return;
    for (const id of cleanIds) {
      const current = observedById.get(id);
      const live = safeGetElementById(doc, id);
      if (current && current === live && safeIsConnected(current)) {
        continue;
      }
      if (current) {
        try {
          observer.unobserve?.(current);
        } catch {
          // Ignore unobserve errors on detached nodes.
        }
        observedById.delete(id);
      }
      if (live && safeIsConnected(live)) {
        let observed = false;
        try {
          observer.observe(live);
          observed = true;
        } catch {
          // Ignore observe errors.
        }
        if (observed) {
          observedById.set(id, live);
        }
        let parent: JumpBarElementLike | null = null;
        try {
          parent = live.parentElement ?? null;
        } catch {
          parent = null;
        }
        if (parent && parentObserver && !watchedParents.has(parent)) {
          try {
            parentObserver.observe(parent, { childList: true });
            watchedParents.add(parent);
          } catch {
            // Ignore MutationObserver errors.
          }
        }
      }
    }
  };

  try {
    observer = new IntersectionObserverCtor(
      (entries) => {
        if (disposed) return;
        let needsReconcile = false;
        const iterable = forEachObserverEntry(entries, (rawEntry) => {
          if (disposed) return false;
          if (!rawEntry || typeof rawEntry !== 'object') return;
          const entry = rawEntry as JumpBarIntersectionEntryLike;
          const target = entry.target;
          if (!target || typeof target !== 'object') return;
          if (!target.isConnected) {
            needsReconcile = true;
            return;
          }
          const id = target.id;
          if (typeof id !== 'string' || !id || !allowedIds.has(id)) return;
          const isIntersecting = entry.isIntersecting;
          if (typeof isIntersecting !== 'boolean') return;
          const rect = entry.boundingClientRect;
          if (!rect || typeof rect !== 'object') return;
          const top = rect.top;
          if (typeof top !== 'number' || !Number.isFinite(top)) return;
          states.set(id, {
            id,
            isIntersecting,
            top: normalizeZero(top),
          });
        });
        if (!iterable || disposed) return;
        if (needsReconcile) {
          reconcileTargets();
        }
        if (disposed) return;
        setActiveId((prev) =>
          resolveActiveJumpSection(
            Array.from(states.values()),
            cleanIds,
            prev,
            topThreshold
          )
        );
      },
      {
        rootMargin: `-${topThreshold}px 0px -55% 0px`,
        threshold: [0, 0.1],
      }
    );
  } catch {
    disposed = true;
    safeDisconnect(observer);
    return () => {};
  }

  if (typeof MutationObserverCtor === 'function') {
    try {
      parentObserver = new MutationObserverCtor(() => {
        if (!disposed) {
          reconcileTargets();
        }
      });
    } catch {
      safeDisconnect(parentObserver);
      parentObserver = null;
    }
  }

  try {
    reconcileTargets();
  } catch {
    disposed = true;
    safeDisconnect(parentObserver);
    safeDisconnect(observer);
    observedById.clear();
    watchedParents.clear();
    try {
      states.clear();
    } catch {
      // Ignore state cleanup errors.
    }
    return () => {};
  }

  const handleScrollReconcile = () => {
    if (disposed) return;
    for (const id of cleanIds) {
      const el = observedById.get(id);
      if (!el || !safeIsConnected(el)) {
        reconcileTargets();
        break;
      }
    }
  };
  try {
    if (win && typeof win.addEventListener === 'function') {
      win.addEventListener('scroll', handleScrollReconcile, { passive: true });
      scrollAttached = true;
    }
  } catch {
    scrollAttached = false;
  }

  return () => {
    disposed = true;
    if (scrollAttached && win) {
      try {
        if (typeof win.removeEventListener === 'function') {
          win.removeEventListener('scroll', handleScrollReconcile);
        }
      } catch {
        // Ignore listener removal errors.
      }
    }
    safeDisconnect(parentObserver);
    safeDisconnect(observer);
    observedById.clear();
    watchedParents.clear();
    try {
      states.clear();
    } catch {
      // Ignore state cleanup errors.
    }
  };
}

export function scrollActiveJumpTabIntoView(
  nav: JumpBarElementLike | null | undefined,
  link: JumpBarElementLike | null | undefined,
  win: JumpBarWindowLike | null | undefined = typeof window !== 'undefined'
    ? window
    : undefined
): number | null {
  if (!nav || !link) return null;
  let rawOffsetLeft: unknown;
  let rawOffsetWidth: unknown;
  let rawScrollLeft: unknown;
  let rawClientWidth: unknown;
  try {
    rawOffsetLeft = link.offsetLeft;
    rawOffsetWidth = link.offsetWidth;
    rawScrollLeft = nav.scrollLeft;
    rawClientWidth = nav.clientWidth;
  } catch {
    return null;
  }
  if (
    typeof rawOffsetLeft !== 'number' ||
    typeof rawOffsetWidth !== 'number' ||
    typeof rawScrollLeft !== 'number' ||
    typeof rawClientWidth !== 'number'
  ) {
    return null;
  }
  const nextLeft = computeJumpTabHorizontalScroll(
    rawOffsetLeft,
    rawOffsetWidth,
    rawScrollLeft,
    rawClientWidth
  );
  if (nextLeft === null) return null;
  try {
    if (typeof nav.scrollTo === 'function') {
      nav.scrollTo({
        left: nextLeft,
        behavior: resolveJumpScrollBehavior(readReducedMotionPreference(win)),
      });
    }
  } catch {
    // Ignore horizontal scroll errors in restricted environments.
  }
  return nextLeft;
}

export function executeJumpClick(options: {
  event: JumpBarClickEventLike;
  id: string;
  nav: JumpBarElementLike | null | undefined;
  setActiveId: (id: string) => void;
  doc?: JumpBarDocumentLike | null;
  win?: JumpBarWindowLike | null;
}): boolean {
  const {
    event,
    id,
    nav,
    setActiveId,
    doc = typeof document !== 'undefined' ? document : undefined,
    win = typeof window !== 'undefined' ? window : undefined,
  } = options;

  try {
    if (
      event.defaultPrevented ||
      event.metaKey ||
      event.ctrlKey ||
      event.shiftKey ||
      event.altKey ||
      event.button !== 0
    ) {
      return false;
    }
  } catch {
    return false;
  }

  if (!doc || !win || typeof id !== 'string' || !id) {
    return false;
  }

  const target = safeGetElementById(doc, id);
  if (!target) return false;

  try {
    event.preventDefault?.();
  } catch {
    // Ignore preventDefault restrictions.
  }
  setActiveId(id);

  const navHeight = readJumpNavHeight(nav);
  const clearance =
    readStickyNavbarHeight(win, doc) + navHeight + EXTRA_SCROLL_BREATHING_PX;

  let scrolled = false;
  try {
    if (
      typeof target.getBoundingClientRect === 'function' &&
      typeof win.scrollTo === 'function'
    ) {
      const targetRectTop = target.getBoundingClientRect().top;
      const currentScrollY = win.scrollY;
      if (
        typeof targetRectTop === 'number' &&
        Number.isFinite(targetRectTop) &&
        typeof currentScrollY === 'number' &&
        Number.isFinite(currentScrollY)
      ) {
        const top = computeJumpScrollTop(
          targetRectTop,
          currentScrollY,
          clearance
        );
        const behavior = resolveJumpScrollBehavior(
          readReducedMotionPreference(win)
        );
        win.scrollTo({ top, behavior });
        scrolled = true;
      }
    }
  } catch {
    scrolled = false;
  }

  if (!scrolled) {
    try {
      if (win.location) {
        win.location.hash = id;
      }
    } catch {
      // Ignore fallback hash assignment restrictions.
    }
  }

  focusJumpTarget(target);

  try {
    if (
      win.location &&
      win.location.hash !== `#${id}` &&
      typeof win.history?.replaceState === 'function'
    ) {
      win.history.replaceState(null, '', `#${id}`);
    }
  } catch {
    // Ignore history restrictions so hashchange still dispatches.
  }

  try {
    if (typeof win.dispatchEvent === 'function') {
      let hashEvent: Event | null = null;
      if (typeof HashChangeEvent === 'function') {
        try {
          hashEvent = new HashChangeEvent('hashchange');
        } catch {
          hashEvent = null;
        }
      }
      if (!hashEvent && typeof Event === 'function') {
        hashEvent = new Event('hashchange');
      }
      if (hashEvent) {
        win.dispatchEvent(hashEvent);
      }
    }
  } catch {
    // Ignore event dispatch restrictions.
  }

  return true;
}

export default function ProductDetailJumpBar({
  items,
  ariaLabel,
  testId = 'pdv-jump-nav',
  className,
}: ProductDetailJumpBarProps) {
  const safeItems = useMemo(() => sanitizeJumpBarItems(items), [items]);
  const orderedIds = useMemo(() => safeItems.map((it) => it.id), [safeItems]);
  const safeAriaLabel =
    sanitizeInlineText(ariaLabel, 120, true) || 'Jump to section';
  const safeTestId = sanitizeInlineText(testId, 64, false) || 'pdv-jump-nav';

  const [activeId, setActiveId] = useState<string | null>(
    () => orderedIds[0] ?? null
  );
  const [stuck, setStuck] = useState(false);

  const shellRef = useRef<HTMLDivElement>(null);
  const navRef = useRef<HTMLElement>(null);
  const linkRefs = useRef<Map<string, HTMLAnchorElement>>(new Map());
  const sectionStatesRef = useRef<Map<string, JumpSectionIntersectionState>>(
    new Map()
  );

  // Sync sticky top offset with actual rendered navbar height (no CLS: sticky
  // `top` only shifts stuck alignment once scrolled past the hero card).
  useEffect(() => {
    return setupStickyTopSync(shellRef.current);
  }, []);

  // Stuck-state fallback for browsers without CSS scroll-state container queries.
  useEffect(() => {
    return setupStuckStateObserver({
      shell: shellRef.current,
      setStuck,
    });
  }, []);

  // Sync --rate-pdv-jump-clearance on <html> to the measured sticky bar height
  // so direct fragment URLs, sidebar review links, price-strip audit links, and
  // lazy scrollIntoView() always clear both navbar and jump bar.
  useEffect(() => {
    return setupJumpBarClearanceSync({
      orderedCount: orderedIds.length,
      getNav: () => navRef.current,
    });
  }, [orderedIds.length]);

  useEffect(() => {
    return setupScrollFadeFallback({ nav: navRef.current });
  }, [orderedIds]);

  // Track active section with IntersectionObserver across real rendered DOM IDs,
  // reconnecting automatically when lazy sections (such as LazyJReviewsSection)
  // replace their SSR facade element with the hydrated client section.
  useEffect(() => {
    return setupActiveSectionTracking({
      orderedIds,
      states: sectionStatesRef.current,
      setActiveId,
    });
  }, [orderedIds]);

  // Keep the active tab scrolled horizontally into view inside the jump bar
  // without ever altering vertical page scroll.
  useEffect(() => {
    if (!activeId) return;
    scrollActiveJumpTabIntoView(navRef.current, linkRefs.current.get(activeId));
  }, [activeId]);

  const handleJumpClick = useCallback(
    (event: ReactMouseEvent<HTMLAnchorElement>, id: string) => {
      executeJumpClick({
        event,
        id,
        nav: navRef.current,
        setActiveId,
      });
    },
    []
  );

  if (safeItems.length === 0) {
    return null;
  }

  return (
    <div
      ref={shellRef}
      className={cn(
        'rate-pdv-jump-shell rt-jbar sticky max-w-full min-w-0 print:static',
        className
      )}
      style={{ zIndex: 30 }}
      data-stuck={stuck ? 'true' : undefined}
      data-slot="pdv-jump-shell"
    >
      <nav
        ref={navRef}
        data-slot="nav-tabs"
        data-testid={safeTestId}
        aria-label={safeAriaLabel}
        className={cn(
          'rate-pdv-jumpnav rate-pdv-jump-nav rt-jnav mb-[0px] inline-flex max-w-full items-center gap-[4px] overflow-x-auto rounded-[10px] border bg-surface p-[4px] transition-colors motion-reduce:transition-none',
          stuck ? 'border-border-strong' : 'border-border-subtle',
          scrollStyles.scrollFadeX
        )}
        style={{
          overscrollBehaviorX: 'contain',
          scrollbarWidth: 'none',
          ...(stuck
            ? {
                backgroundColor:
                  'color-mix(in oklab, var(--rate-bg-surface) 92%, transparent)',
                boxShadow: '0 10px 24px -14px rgb(15 23 42 / 0.34)',
                backdropFilter: 'blur(10px)',
                WebkitBackdropFilter: 'blur(10px)',
              }
            : {}),
        }}
      >
        {safeItems.map((item) => {
          const isActive = activeId === item.id;
          return (
            <a
              key={item.id}
              ref={(node) => {
                if (node) {
                  linkRefs.current.set(item.id, node);
                } else {
                  linkRefs.current.delete(item.id);
                }
              }}
              href={`#${item.id}`}
              data-slot="nav-tab"
              aria-current={isActive ? 'location' : undefined}
              data-active={isActive ? 'true' : undefined}
              onClick={(event) => handleJumpClick(event, item.id)}
              className={cn(
                'rate-pdv-jump-link relative inline-flex h-[36px] shrink-0 items-center justify-center rounded-[6px] px-[10px] text-[13px] leading-none font-semibold whitespace-nowrap text-fg-primary no-underline transition-colors sm:px-[14px] motion-reduce:transition-none',
                isActive
                  ? 'bg-brand-bg text-ink-primary'
                  : 'hover:bg-elevated hover:text-fg-primary'
              )}
              style={{ textTransform: 'none' }}
            >
              {item.label}
              {isActive ? (
                <span
                  aria-hidden="true"
                  className="pointer-events-none absolute rounded-full"
                  style={{
                    left: 10,
                    right: 10,
                    bottom: 2,
                    height: 2,
                    backgroundColor: 'var(--rate-ink-primary)',
                  }}
                />
              ) : null}
            </a>
          );
        })}
      </nav>
    </div>
  );
}
