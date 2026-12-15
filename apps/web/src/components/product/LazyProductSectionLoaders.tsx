'use client';

import React, {
  Suspense,
  useCallback,
  useEffect,
  useRef,
  useState,
  type ComponentProps,
  type KeyboardEvent,
  type MutableRefObject,
  type ReactNode,
} from 'react';
import type ChainBranchesSection from '@/components/item/ChainBranchesSection';
import type ReverseRelatedItemsSection from '@/components/item/ReverseRelatedItemsSection';
import type ProductOffersExplorer from '@/components/leaderboard/ProductOffersExplorer';
import type ProductValueCalculator from '@/components/leaderboard/ProductValueCalculator';
import type PriceHistorySection from '@/components/price-history/PriceHistorySection';
import type PlaceGooglePhotos from '@/components/product/PlaceGooglePhotos';
import type PlacePhotoInteractiveLoader from '@/components/places/PlacePhotoInteractiveLoader';
import type ItemLazySizePanel from '@/components/product/item/ItemLazySizePanel';
import type ItemVariantPanels from '@/components/product/item/ItemVariantPanels';
import type ItemVariantPicker from '@/components/product/item/ItemVariantPicker';

/**
 * Client-side React.lazy loaders for conditionally rendered Product Detail
 * sections (DOS/Rate#3740).
 *
 * Unlike `next/dynamic` inside a Server Component (which Turbopack still folds
 * into the route's synchronous client-reference chunk group), a client-side
 * `React.lazy` boundary splits each section into an on-demand chunk that stays
 * at 0 B initial JS transfer on product pages where that branch does not render.
 */
const InnerReverseRelatedItemsSection = React.lazy(
  () => import('@/components/item/ReverseRelatedItemsSection')
);

const InnerChainBranchesSection = React.lazy(
  () => import('@/components/item/ChainBranchesSection')
);

const InnerPlaceGooglePhotos = React.lazy(
  () => import('@/components/product/PlaceGooglePhotos')
);

const InnerPlacePhotoInteractiveLoader = React.lazy(
  () => import('@/components/places/PlacePhotoInteractiveLoader')
);

const InnerItemLazySizePanel = React.lazy(
  () => import('@/components/product/item/ItemLazySizePanel')
);

const InnerItemVariantPicker = React.lazy(
  () => import('@/components/product/item/ItemVariantPicker')
);

const InnerItemVariantPanels = React.lazy(
  () => import('@/components/product/item/ItemVariantPanels')
);

const InnerProductValueCalculator = React.lazy(
  () => import('@/components/leaderboard/ProductValueCalculator')
);

const InnerPriceHistorySection = React.lazy(
  () => import('@/components/price-history/PriceHistorySection')
);

const InnerProductOffersExplorer = React.lazy(
  () => import('@/components/leaderboard/ProductOffersExplorer')
);

export const VALUE_CALCULATOR_OBSERVER_OPTIONS: IntersectionObserverInit = {
  rootMargin: '400px 0px',
};

export const PRICE_HISTORY_OBSERVER_OPTIONS: IntersectionObserverInit = {
  rootMargin: '400px 0px',
};

export const PRICE_HISTORY_ANCHOR_HASHES: readonly string[] = [
  '#pdv-price-history',
  '#price-history-section',
];

export const OFFERS_EXPLORER_OBSERVER_OPTIONS: IntersectionObserverInit = {
  rootMargin: '400px 0px',
};

export const OFFERS_EXPLORER_ANCHOR_HASHES: readonly string[] = [
  '#offers-table',
  '#offers-unknown-size',
];

const VALUE_CALCULATOR_FALLBACK = (
  <div
    className="mb-[24px] min-h-[120px]"
    aria-busy="true"
    data-lazy-section="value-calculator"
  />
);

const PRICE_HISTORY_FALLBACK = (
  <div
    className="mb-[32px] min-h-[560px]"
    aria-busy="true"
    data-lazy-section="price-history"
  />
);

const OFFERS_EXPLORER_FALLBACK = (
  <div
    className="min-h-[320px]"
    aria-busy="true"
    data-lazy-section="offers-explorer"
  />
);

function readWindowHash(): string {
  try {
    if (typeof window === 'undefined' || !window.location) return '';
    const raw = window.location.hash;
    return typeof raw === 'string' ? raw.trim() : '';
  } catch {
    return '';
  }
}

/**
 * Scrolls the permanent `#pdv-price-history` wrapper into view when a deep-link
 * targets `#price-history-section`, which only enters the DOM after the lazy
 * chunk resolves (DOS/Rate#3948).
 */
export function scrollPriceHistoryAnchorIntoView(
  sentinel: Element | null,
  hash: string = readWindowHash()
): boolean {
  if (hash !== '#price-history-section') return false;
  try {
    const fromSentinel =
      typeof sentinel?.closest === 'function'
        ? sentinel.closest('#pdv-price-history')
        : null;
    const fromDocument =
      !fromSentinel &&
      !sentinel &&
      typeof document !== 'undefined' &&
      typeof document.getElementById === 'function'
        ? document.getElementById('pdv-price-history')
        : null;
    const target = fromSentinel ?? sentinel ?? fromDocument;
    if (target && typeof target.scrollIntoView === 'function') {
      target.scrollIntoView();
      return true;
    }
  } catch {
    // Ignore scrollIntoView errors in non-DOM/restricted environments.
  }
  return false;
}

function preferredScrollBehavior(): ScrollBehavior {
  try {
    if (
      typeof window !== 'undefined' &&
      typeof window.matchMedia === 'function' &&
      window.matchMedia('(prefers-reduced-motion: reduce)').matches
    ) {
      return 'auto';
    }
  } catch {
    // Ignore matchMedia failures in non-DOM/restricted environments.
  }
  return 'smooth';
}

function readWindowPathname(): string {
  try {
    if (typeof window === 'undefined' || !window.location) return '';
    const raw = window.location.pathname;
    return typeof raw === 'string' ? raw : '';
  } catch {
    return '';
  }
}

let handledInitialOffersAnchorKey: string | null = null;

/**
 * Resolves the specific offers anchor hash that encloses `sentinel` so dual
 * `#offers-table` / `#offers-unknown-size` pages never eagerly mount the
 * unrelated explorer when deep-linking to the other anchor (DOS/Rate#3956).
 */
export function resolveOffersExplorerTriggerHashes(
  sentinel: Element | null
): readonly string[] {
  try {
    if (typeof sentinel?.closest === 'function') {
      for (const hash of OFFERS_EXPLORER_ANCHOR_HASHES) {
        if (sentinel.closest(hash)) {
          return [hash];
        }
      }
    }
  } catch {
    // Fall back to both offers anchor hashes if closest() throws.
  }
  return OFFERS_EXPLORER_ANCHOR_HASHES;
}

/**
 * Ensures the permanent `#offers-table` or `#offers-unknown-size` wrapper
 * scrolls smoothly into view when targeted by a URL hash deep-link and not
 * already positioned near the top of the viewport (DOS/Rate#3956).
 */
export function scrollOffersExplorerAnchorIntoView(
  sentinel: Element | null,
  hash: string = readWindowHash()
): boolean {
  const normalizedHash = typeof hash === 'string' ? hash.trim() : '';
  if (!OFFERS_EXPLORER_ANCHOR_HASHES.includes(normalizedHash)) return false;
  try {
    const fromSentinel =
      typeof sentinel?.closest === 'function'
        ? sentinel.closest(normalizedHash)
        : null;
    if (!fromSentinel && typeof sentinel?.closest === 'function') {
      for (const otherHash of OFFERS_EXPLORER_ANCHOR_HASHES) {
        if (otherHash !== normalizedHash && sentinel.closest(otherHash)) {
          return false;
        }
      }
    }
    const fromDocument =
      !fromSentinel &&
      !sentinel &&
      typeof document !== 'undefined' &&
      typeof document.getElementById === 'function'
        ? document.getElementById(normalizedHash.slice(1))
        : null;
    const target = fromSentinel ?? sentinel ?? fromDocument;
    if (target && typeof target.scrollIntoView === 'function') {
      if (
        typeof target.getBoundingClientRect === 'function' &&
        typeof window !== 'undefined' &&
        typeof window.innerHeight === 'number' &&
        window.innerHeight > 0
      ) {
        const rect = target.getBoundingClientRect();
        if (
          Number.isFinite(rect.top) &&
          rect.top >= -1 &&
          rect.top <= window.innerHeight * 0.5
        ) {
          return false;
        }
      }
      target.scrollIntoView({
        behavior: preferredScrollBehavior(),
        block: 'start',
      });
      return true;
    }
  } catch {
    // Ignore scrollIntoView errors in non-DOM/restricted environments.
  }
  return false;
}

function normalizeTriggerHashes(
  triggerHashes?: readonly string[]
): readonly string[] {
  if (!Array.isArray(triggerHashes) || triggerHashes.length === 0) return [];
  const normalized: string[] = [];
  for (let i = 0; i < triggerHashes.length; i += 1) {
    if (!Object.hasOwn(triggerHashes, i)) continue;
    const raw = triggerHashes[i];
    if (typeof raw !== 'string') continue;
    const trimmed = raw.trim();
    if (trimmed) normalized.push(trimmed);
  }
  return normalized;
}

/**
 * Defers mounting a below-the-fold lazy component until `node` approaches the
 * viewport (within `options.rootMargin`), a `beforeprint` event fires, or the
 * URL hash matches one of `triggerHashes` (initially or on `hashchange`). Falls
 * back to mounting immediately when `IntersectionObserver` is unavailable,
 * construction/observation throws, or `node` is missing (DOS/Rate#3937, #3948).
 */
export function observeViewportMount(
  node: Element | null,
  onEnter: () => void,
  options: IntersectionObserverInit = VALUE_CALCULATOR_OBSERVER_OPTIONS,
  triggerHashes?: readonly string[]
): () => void {
  const activeHashes = normalizeTriggerHashes(triggerHashes);
  const matchesTargetHash = () =>
    activeHashes.length > 0 && activeHashes.includes(readWindowHash());

  if (
    typeof IntersectionObserver === 'undefined' ||
    !node ||
    matchesTargetHash()
  ) {
    onEnter();
    return () => {};
  }

  let settled = false;
  let observer: IntersectionObserver | null = null;
  let hasBeforePrintListener = false;
  let hasHashChangeListener = false;

  const onHashChange = () => {
    if (matchesTargetHash()) {
      trigger();
    }
  };

  const cleanupResources = () => {
    const activeObserver = observer;
    observer = null;
    try {
      activeObserver?.disconnect();
    } catch {
      // Ignore disconnect errors so listener teardown and fallback always run.
    }
    if (
      typeof window !== 'undefined' &&
      typeof window.removeEventListener === 'function'
    ) {
      if (hasBeforePrintListener) {
        hasBeforePrintListener = false;
        try {
          window.removeEventListener('beforeprint', trigger);
        } catch {
          // Ignore removeEventListener errors during teardown.
        }
      }
      if (hasHashChangeListener) {
        hasHashChangeListener = false;
        try {
          window.removeEventListener('hashchange', onHashChange);
        } catch {
          // Ignore removeEventListener errors during teardown.
        }
      }
    }
  };

  const trigger = () => {
    if (settled) return;
    settled = true;
    cleanupResources();
    onEnter();
  };

  try {
    observer = new IntersectionObserver((entries) => {
      for (const entry of entries) {
        if (entry.isIntersecting || entry.intersectionRatio > 0) {
          trigger();
          break;
        }
      }
    }, options);
    observer.observe(node);
  } catch {
    cleanupResources();
    if (!settled) {
      settled = true;
      onEnter();
    }
    return () => {};
  }

  if (
    !settled &&
    typeof window !== 'undefined' &&
    typeof window.addEventListener === 'function'
  ) {
    try {
      window.addEventListener('beforeprint', trigger);
      hasBeforePrintListener = true;
    } catch {
      // Ignore addEventListener failures; IntersectionObserver still drives mount.
    }
    if (activeHashes.length > 0) {
      try {
        window.addEventListener('hashchange', onHashChange);
        hasHashChangeListener = true;
      } catch {
        // Ignore addEventListener failures; IntersectionObserver still drives mount.
      }
    }
  }

  return () => {
    if (settled) return;
    settled = true;
    cleanupResources();
  };
}

const MAX_DEFAULT_PANEL_SCAN = 500;
const VARIANT_ARRAY_INDEX_RE = /^(?:0|[1-9]\d*)$/;
const UNSAFE_PANEL_KEYS: ReadonlySet<string> = new Set([
  '__proto__',
  'constructor',
  'prototype',
]);

function findSafeDefaultPanel(panels: unknown, defaultKey: string): ReactNode {
  if (typeof defaultKey !== 'string' || UNSAFE_PANEL_KEYS.has(defaultKey)) {
    return null;
  }
  try {
    if (!Array.isArray(panels)) return null;
    const len = panels.length;
    if (!Number.isSafeInteger(len) || len <= 0) return null;
    const keys = Object.keys(panels);
    let visited = 0;
    for (let i = 0; i < keys.length; i += 1) {
      const k = keys[i]!;
      if (!VARIANT_ARRAY_INDEX_RE.test(k)) continue;
      const idx = Number(k);
      if (!Number.isSafeInteger(idx) || idx < 0 || idx >= len) continue;
      visited += 1;
      if (visited > MAX_DEFAULT_PANEL_SCAN) break;
      try {
        const item = panels[idx] as { key?: unknown; node?: ReactNode } | null;
        if (
          item &&
          typeof item === 'object' &&
          Object.hasOwn(item, 'key') &&
          item.key === defaultKey
        ) {
          return Object.hasOwn(item, 'node') ? (item.node ?? null) : null;
        }
      } catch {
        continue;
      }
    }
  } catch {
    return null;
  }
  return null;
}

export function LazyReverseRelatedItemsSection(
  props: ComponentProps<typeof ReverseRelatedItemsSection>
) {
  return (
    <Suspense
      fallback={<div id="related-portfolio-section" aria-busy="true" />}
    >
      <InnerReverseRelatedItemsSection {...props} />
    </Suspense>
  );
}

export function LazyChainBranchesSection(
  props: ComponentProps<typeof ChainBranchesSection>
) {
  return (
    <Suspense fallback={<div id="chain-branches-section" aria-busy="true" />}>
      <InnerChainBranchesSection {...props} />
    </Suspense>
  );
}

export function LazyPlaceGooglePhotos(
  props: ComponentProps<typeof PlaceGooglePhotos>
) {
  return (
    <Suspense fallback={props.children ?? null}>
      <InnerPlaceGooglePhotos {...props} />
    </Suspense>
  );
}

export function LazyPlacePhotoGallerySection(
  props: ComponentProps<typeof PlacePhotoInteractiveLoader>
) {
  return (
    <Suspense fallback={null}>
      <InnerPlacePhotoInteractiveLoader {...props} />
    </Suspense>
  );
}

export function LazyItemLazySizePanel(
  props: ComponentProps<typeof ItemLazySizePanel>
) {
  return (
    <Suspense fallback={props.defaultNode ?? null}>
      <InnerItemLazySizePanel {...props} />
    </Suspense>
  );
}

const VARIANT_LONE_SURROGATE_RE =
  /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g;
const VARIANT_CONTROL_CHAR_RE = /\p{Cc}/gu;
const MAX_FACADE_VARIANT_OPTIONS = 100;

const VARIANT_EVENT = 'rate:item-variant';
const VARIANT_KEY_RE = /^[a-z0-9][a-z0-9-]{0,40}$/;
const MAX_VARIANT_SEARCH_LEN = 8_192;

const VARIANT_FACADE_BTN_BASE =
  'rounded-[var(--rate-radius-btn)] text-[13px] leading-tight h-auto max-w-full whitespace-normal min-h-9 min-w-0 flex-col items-start gap-[2px] px-[12px] py-[4px] text-left disabled:opacity-100';
const VARIANT_FACADE_BTN_ACTIVE =
  'bg-fg-primary text-canvas border-fg-primary hover:bg-fg-primary/90 hover:text-canvas';
const VARIANT_FACADE_BTN_INACTIVE =
  'bg-surface text-fg-primary border-border-strong hover:bg-elevated hover:text-fg-primary';

export function cleanFacadeVariantKey(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const clean = raw.trim().toLowerCase();
  return VARIANT_KEY_RE.test(clean) ? clean : null;
}

export function readVariantQueryParam(search?: string): string | null {
  try {
    const rawSearch =
      typeof search === 'string'
        ? search
        : typeof window !== 'undefined' &&
            window.location &&
            typeof window.location.search === 'string'
          ? window.location.search
          : '';
    if (!rawSearch || rawSearch.length > MAX_VARIANT_SEARCH_LEN) {
      return null;
    }
    return cleanFacadeVariantKey(new URLSearchParams(rawSearch).get('v'));
  } catch {
    return null;
  }
}

export function hasVariantQueryParam(search?: string): boolean {
  return readVariantQueryParam(search) !== null;
}

/**
 * Rewrites `?v=<key>` in place and dispatches `rate:item-variant` using the
 * exact same contract as `selectVariant` in `selected-variant.ts`, keeping
 * `LazyProductSectionLoaders` free of extra runtime imports (DOS/Rate#4044).
 */
export function applyFacadeVariantSelection(key: string): string | null {
  const clean = cleanFacadeVariantKey(key);
  if (!clean) return null;
  if (typeof window === 'undefined') return clean;
  try {
    const href = window.location?.href;
    if (typeof href === 'string' && href) {
      const url = new URL(href);
      url.searchParams.set('v', clean);
      window.history.replaceState(window.history.state, '', url);
    }
  } catch {
    // Ignore SecurityError or invalid URL in restricted/sandboxed contexts.
  }
  try {
    window.dispatchEvent(new Event(VARIANT_EVENT));
  } catch {
    // Ignore dispatch errors in restricted/non-DOM environments.
  }
  return clean;
}

/**
 * Keeps `LazyItemVariantPicker` and `LazyItemVariantPanels` dormant on
 * canonical PDV URLs without `?v=`, activating immediately when `?v=` is
 * present in `window.location.search`, when `rate:item-variant` fires, or
 * when browser `popstate` occurs (DOS/Rate#4044).
 */
export function observeVariantActivation(onActivate: () => void): () => void {
  if (typeof onActivate !== 'function') return () => {};
  if (hasVariantQueryParam()) {
    onActivate();
    return () => {};
  }
  if (
    typeof window === 'undefined' ||
    typeof window.addEventListener !== 'function'
  ) {
    return () => {};
  }

  let settled = false;
  let hasVariantListener = false;
  let hasPopStateListener = false;

  const cleanup = () => {
    if (
      typeof window === 'undefined' ||
      typeof window.removeEventListener !== 'function'
    ) {
      return;
    }
    if (hasVariantListener) {
      hasVariantListener = false;
      try {
        window.removeEventListener(VARIANT_EVENT, trigger);
      } catch {
        // Ignore removeEventListener errors during teardown.
      }
    }
    if (hasPopStateListener) {
      hasPopStateListener = false;
      try {
        window.removeEventListener('popstate', onPopState);
      } catch {
        // Ignore removeEventListener errors during teardown.
      }
    }
  };

  const trigger = () => {
    if (settled) return;
    settled = true;
    cleanup();
    onActivate();
  };

  const onPopState = () => {
    if (hasVariantQueryParam()) {
      trigger();
    }
  };

  try {
    window.addEventListener(VARIANT_EVENT, trigger);
    hasVariantListener = true;
  } catch {
    // Ignore addEventListener failures.
  }
  try {
    window.addEventListener('popstate', onPopState);
    hasPopStateListener = true;
  } catch {
    // Ignore addEventListener failures.
  }

  return () => {
    if (settled) return;
    settled = true;
    cleanup();
  };
}

function preloadVariantChunks(): void {
  void import('@/components/product/item/ItemVariantPicker').catch(() => {
    // Ignore speculative preload errors; Suspense mount retries on demand.
  });
  void import('@/components/product/item/ItemVariantPanels').catch(() => {
    // Ignore speculative preload errors; Suspense mount retries on demand.
  });
}

interface FacadeVariantOption {
  key: string;
  label: string;
  priceLabel: string;
}

function sanitizeFacadeVariantText(value: unknown): string {
  if (typeof value !== 'string') return '';
  return value
    .replace(VARIANT_LONE_SURROGATE_RE, '')
    .replace(VARIANT_CONTROL_CHAR_RE, '');
}

function isPlainFacadeObject(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== 'object') return false;
  try {
    if (Array.isArray(value)) return false;
    const proto = Object.getPrototypeOf(value);
    return proto === Object.prototype || proto === null;
  } catch {
    return false;
  }
}

function safeFacadeOwn(obj: Record<string, unknown>, key: string): unknown {
  try {
    return Object.hasOwn(obj, key) ? obj[key] : undefined;
  } catch {
    return undefined;
  }
}

function sanitizeFacadeVariantOptions(options: unknown): FacadeVariantOption[] {
  let isArr = false;
  try {
    isArr = Array.isArray(options);
  } catch {
    return [];
  }
  if (!isArr) return [];

  let keys: string[];
  try {
    keys = Object.keys(options as readonly unknown[]);
  } catch {
    return [];
  }

  const out: FacadeVariantOption[] = [];
  const seen = new Set<string>();
  let scanned = 0;

  for (const idx of keys) {
    if (!VARIANT_ARRAY_INDEX_RE.test(idx)) continue;
    if (scanned >= MAX_FACADE_VARIANT_OPTIONS) break;
    scanned += 1;

    let raw: unknown;
    try {
      raw = (options as Record<string, unknown>)[idx];
    } catch {
      continue;
    }
    if (!isPlainFacadeObject(raw)) continue;

    const key = sanitizeFacadeVariantText(safeFacadeOwn(raw, 'key')).trim();
    if (!key || seen.has(key)) continue;
    seen.add(key);

    out.push({
      key,
      label: sanitizeFacadeVariantText(safeFacadeOwn(raw, 'label')),
      priceLabel: sanitizeFacadeVariantText(safeFacadeOwn(raw, 'priceLabel')),
    });
  }

  return out;
}

export interface ItemVariantPickerFallbackProps extends ComponentProps<
  typeof ItemVariantPicker
> {
  /**
   * When true, renders interactive SSR chips that preload on `pointerDown`/
   * `focus` and activate + replay the chosen variant on `click`/`Enter`/
   * `Space` without `disabled` or `aria-busy="true"` (DOS/Rate#4044). When
   * omitted/false, renders the static `disabled` + `aria-busy="true"` Suspense
   * loading facade (#3966).
   */
  interactive?: boolean;
  activeKey?: string;
  onPreload?: () => void;
  onSelectVariant?: (key: string, fromKeyboard?: boolean) => void;
}

/**
 * SSR-parity facade for `LazyItemVariantPicker` (DOS/Rate#3966, #4044).
 * Renders the exact mobile 2-column grid / desktop flex-wrap layout and
 * active chip geometry of `ItemVariantPicker` at 0.0px height delta without
 * pulling extra runtime modules into `LazyProductSectionLoaders`.
 */
export function ItemVariantPickerFallback({
  options,
  defaultKey,
  label,
  interactive = false,
  activeKey,
  onPreload,
  onSelectVariant,
}: ItemVariantPickerFallbackProps) {
  const safeOptions = sanitizeFacadeVariantOptions(options);
  const safeDefaultKey = sanitizeFacadeVariantText(defaultKey).trim();
  const safeActiveCandidate = sanitizeFacadeVariantText(
    activeKey ?? defaultKey
  ).trim();
  const resolvedActiveKey = safeOptions.some(
    (o) => o.key === safeActiveCandidate
  )
    ? safeActiveCandidate
    : safeDefaultKey;
  const safeLabel = sanitizeFacadeVariantText(label);
  const current = safeOptions.find((o) => o.key === resolvedActiveKey);
  const isMultiOption = safeOptions.length > 1;
  const buttonWidthClass = isMultiOption ? ' w-full sm:w-auto' : '';

  const handleKeyDown = interactive
    ? (e: KeyboardEvent<HTMLButtonElement>, optionKey: string) => {
        if (e.repeat || e.altKey || e.ctrlKey || e.metaKey) return;
        if (e.key === 'Enter' || e.key === ' ' || e.key === 'Spacebar') {
          e.preventDefault();
          onSelectVariant?.(optionKey, true);
        }
      }
    : undefined;

  return (
    <>
      <div
        className={
          isMultiOption
            ? 'mb-[0px] grid grid-cols-2 gap-[6px] sm:flex sm:flex-wrap'
            : 'mb-[0px] flex flex-wrap gap-[6px]'
        }
        role="group"
        aria-label={safeLabel}
        aria-busy={interactive ? undefined : 'true'}
        data-testid="pdv-variant-picker"
        data-lazy-section="variant-picker"
      >
        {safeOptions.map((option) => {
          const active = option.key === resolvedActiveKey;
          return (
            <button
              key={option.key}
              type="button"
              disabled={!interactive}
              data-slot="button"
              className={`${VARIANT_FACADE_BTN_BASE} ${
                active ? VARIANT_FACADE_BTN_ACTIVE : VARIANT_FACADE_BTN_INACTIVE
              }${buttonWidthClass}`}
              aria-pressed={active}
              data-variant={option.key}
              onPointerDown={interactive ? onPreload : undefined}
              onFocus={interactive ? onPreload : undefined}
              onClick={
                interactive
                  ? (e) => onSelectVariant?.(option.key, e.detail === 0)
                  : undefined
              }
              onKeyDown={
                handleKeyDown ? (e) => handleKeyDown(e, option.key) : undefined
              }
            >
              <span className="max-w-full font-semibold">{option.label}</span>
              <span className="rate-tabular max-w-full overflow-hidden text-ellipsis whitespace-nowrap text-[13px] font-normal">
                {option.priceLabel}
              </span>
            </button>
          );
        })}
      </div>
      <span className="sr-only" aria-live="polite">
        {current ? `${current.label}: ${current.priceLabel}` : ''}
      </span>
    </>
  );
}

function VariantReplayEffect({
  pendingKeyRef,
  keyboardTriggerRef,
  onConsumed,
}: {
  pendingKeyRef: MutableRefObject<string | null>;
  keyboardTriggerRef: MutableRefObject<boolean>;
  onConsumed: () => void;
}) {
  useEffect(() => {
    const pending = pendingKeyRef.current;
    const wasKeyboard = keyboardTriggerRef.current;
    if (!pending) return;
    pendingKeyRef.current = null;
    keyboardTriggerRef.current = false;
    onConsumed();
    if (wasKeyboard && readVariantQueryParam() === pending) {
      try {
        if (
          typeof document !== 'undefined' &&
          (!document.activeElement ||
            document.activeElement === document.body ||
            document.activeElement === document.documentElement)
        ) {
          const btn = document.querySelector<HTMLButtonElement>(
            `[data-testid="pdv-variant-picker"] button[data-variant="${pending}"]`
          );
          btn?.focus();
        }
      } catch {
        // Ignore focus restoration errors in restricted environments.
      }
    }
  }, [pendingKeyRef, keyboardTriggerRef, onConsumed]);
  return null;
}

/**
 * Interaction-gated client `React.lazy` loader for `ItemVariantPicker`
 * (DOS/Rate#4044). Canonical PDV URLs without `?v=` render the interactive
 * 0.0px CLS facade directly without fetching or hydrating `ItemVariantPicker`
 * until the user clicks/activates a chip, `?v=` is present, `rate:item-variant`
 * fires, or `popstate` occurs.
 */
export function LazyItemVariantPicker(
  props: ComponentProps<typeof ItemVariantPicker>
) {
  const [shouldMount, setShouldMount] = useState(false);
  const [pendingKey, setPendingKey] = useState<string | null>(null);
  const pendingKeyRef = useRef<string | null>(null);
  const keyboardTriggerRef = useRef(false);

  const handleConsumed = useCallback(() => {
    setPendingKey(null);
  }, []);

  const handleSelectVariant = useCallback(
    (rawKey: string, fromKeyboard = false) => {
      const clean = applyFacadeVariantSelection(rawKey);
      preloadVariantChunks();
      if (clean) {
        pendingKeyRef.current = clean;
        keyboardTriggerRef.current = fromKeyboard;
        setPendingKey(clean);
      }
      setShouldMount(true);
    },
    []
  );

  useEffect(() => {
    if (shouldMount) return;
    return observeVariantActivation(() => {
      setShouldMount(true);
    });
  }, [shouldMount]);

  useEffect(() => {
    if (pendingKey === null) return;
    if (
      typeof window === 'undefined' ||
      typeof window.addEventListener !== 'function'
    ) {
      return;
    }
    const cancelPending = () => {
      pendingKeyRef.current = null;
      keyboardTriggerRef.current = false;
      setPendingKey(null);
    };
    const onExternalVariant = () => {
      if (readVariantQueryParam() !== pendingKeyRef.current) {
        cancelPending();
      }
    };
    let hasPop = false;
    let hasVar = false;
    try {
      window.addEventListener('popstate', cancelPending);
      hasPop = true;
    } catch {
      // Ignore addEventListener failures.
    }
    try {
      window.addEventListener(VARIANT_EVENT, onExternalVariant);
      hasVar = true;
    } catch {
      // Ignore addEventListener failures.
    }
    return () => {
      if (hasPop) {
        try {
          window.removeEventListener('popstate', cancelPending);
        } catch {
          // Ignore teardown errors.
        }
      }
      if (hasVar) {
        try {
          window.removeEventListener(VARIANT_EVENT, onExternalVariant);
        } catch {
          // Ignore teardown errors.
        }
      }
    };
  }, [pendingKey]);

  if (!shouldMount) {
    return (
      <ItemVariantPickerFallback
        {...props}
        interactive
        onPreload={preloadVariantChunks}
        onSelectVariant={handleSelectVariant}
      />
    );
  }

  const fallbackActiveKey = pendingKey ?? readVariantQueryParam() ?? undefined;

  return (
    <Suspense
      fallback={
        <ItemVariantPickerFallback {...props} activeKey={fallbackActiveKey} />
      }
    >
      <VariantReplayEffect
        pendingKeyRef={pendingKeyRef}
        keyboardTriggerRef={keyboardTriggerRef}
        onConsumed={handleConsumed}
      />
      <InnerItemVariantPicker {...props} />
    </Suspense>
  );
}

/**
 * Interaction-gated client `React.lazy` loader for `ItemVariantPanels`
 * (DOS/Rate#4044). Renders `defaultPanel` directly on canonical PDV URLs
 * without `?v=` until `?v=` is present in `window.location.search`,
 * `rate:item-variant` fires, or `popstate` occurs.
 */
export function LazyItemVariantPanels(
  props: ComponentProps<typeof ItemVariantPanels>
) {
  const defaultPanel = findSafeDefaultPanel(props.panels, props.defaultKey);
  const [shouldMount, setShouldMount] = useState(false);

  useEffect(() => {
    if (shouldMount) return;
    return observeVariantActivation(() => {
      setShouldMount(true);
    });
  }, [shouldMount]);

  if (!shouldMount) {
    return <>{defaultPanel}</>;
  }

  return (
    <Suspense fallback={defaultPanel}>
      <InnerItemVariantPanels {...props} />
    </Suspense>
  );
}

/**
 * Viewport-gated client `React.lazy` loader for `ProductValueCalculator`
 * (DOS/Rate#3937). Keeps initial Product Detail load at `y=0` at 0 B JS
 * transfer and 0 ms hydration for the below-the-fold calculator until the
 * placeholder approaches the viewport (within 400px) or printing begins.
 */
export function LazyProductValueCalculator(
  props: ComponentProps<typeof ProductValueCalculator>
) {
  const rawMinPrice = Number(props.minPriceVnd);
  const hasRenderablePrice =
    Number.isFinite(rawMinPrice) && Math.round(rawMinPrice) > 0;
  const [shouldMount, setShouldMount] = useState(false);
  const sentinelRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (!hasRenderablePrice || shouldMount) return;
    return observeViewportMount(
      sentinelRef.current,
      () => setShouldMount(true),
      VALUE_CALCULATOR_OBSERVER_OPTIONS
    );
  }, [hasRenderablePrice, shouldMount]);

  if (!hasRenderablePrice) {
    return null;
  }

  if (!shouldMount) {
    return (
      <div
        ref={sentinelRef}
        className="mb-[24px] min-h-[120px]"
        aria-busy="true"
        data-lazy-section="value-calculator"
      />
    );
  }

  return (
    <Suspense fallback={VALUE_CALCULATOR_FALLBACK}>
      <InnerProductValueCalculator {...props} />
    </Suspense>
  );
}

/**
 * Viewport-gated client `React.lazy` loader for `PriceHistorySection`
 * (DOS/Rate#3948). Keeps initial Product Detail load at `y=0` at 0 B JS
 * transfer and 0 ms hydration for the below-the-fold SVG chart and Omnibus
 * audit until the placeholder approaches the viewport (within 400px),
 * printing begins, or the URL hash targets `#pdv-price-history` or
 * `#price-history-section`.
 */
export function LazyPriceHistorySection(
  props: ComponentProps<typeof PriceHistorySection>
) {
  const [shouldMount, setShouldMount] = useState(false);
  const sentinelRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (shouldMount) return;
    const sentinel = sentinelRef.current;
    return observeViewportMount(
      sentinel,
      () => {
        scrollPriceHistoryAnchorIntoView(sentinel);
        setShouldMount(true);
      },
      PRICE_HISTORY_OBSERVER_OPTIONS,
      PRICE_HISTORY_ANCHOR_HASHES
    );
  }, [shouldMount]);

  if (!shouldMount) {
    return (
      <div
        ref={sentinelRef}
        className="mb-[32px] min-h-[560px]"
        aria-busy="true"
        data-lazy-section="price-history"
      />
    );
  }

  return (
    <Suspense fallback={PRICE_HISTORY_FALLBACK}>
      <InnerPriceHistorySection {...props} />
    </Suspense>
  );
}

/**
 * Viewport-gated client `React.lazy` loader for `ProductOffersExplorer`
 * (DOS/Rate#3956). Keeps initial Product Detail load at `y=0` at 0 B JS
 * transfer and 0 ms hydration for the below-the-fold offers explorer until
 * the placeholder approaches the viewport (within 400px), printing begins,
 * or the URL hash targets `#offers-table` or `#offers-unknown-size`.
 */
export function LazyProductOffersExplorer(
  props: ComponentProps<typeof ProductOffersExplorer>
) {
  const [shouldMount, setShouldMount] = useState(false);
  const sentinelRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (shouldMount) return;
    const sentinel = sentinelRef.current;
    const triggerHashes = resolveOffersExplorerTriggerHashes(sentinel);
    const pathname = readWindowPathname();
    if (
      handledInitialOffersAnchorKey !== null &&
      !handledInitialOffersAnchorKey.startsWith(`${pathname}#`)
    ) {
      handledInitialOffersAnchorKey = null;
    }
    const initialHash = readWindowHash();
    const matchedOnInit = triggerHashes.includes(initialHash);
    const initialKey = matchedOnInit ? `${pathname}${initialHash}` : null;
    return observeViewportMount(
      sentinel,
      () => {
        if (matchedOnInit) {
          if (initialKey && handledInitialOffersAnchorKey !== initialKey) {
            handledInitialOffersAnchorKey = initialKey;
            scrollOffersExplorerAnchorIntoView(sentinel);
          }
        } else {
          scrollOffersExplorerAnchorIntoView(sentinel);
        }
        setShouldMount(true);
      },
      OFFERS_EXPLORER_OBSERVER_OPTIONS,
      triggerHashes
    );
  }, [shouldMount]);

  if (!shouldMount) {
    return (
      <div
        ref={sentinelRef}
        className="min-h-[320px]"
        aria-busy="true"
        data-lazy-section="offers-explorer"
      />
    );
  }

  return (
    <Suspense fallback={OFFERS_EXPLORER_FALLBACK}>
      <InnerProductOffersExplorer {...props} />
    </Suspense>
  );
}
