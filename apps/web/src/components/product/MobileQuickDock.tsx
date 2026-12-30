'use client';

import {
  useEffect,
  useMemo,
  useOptimistic,
  useRef,
  useState,
  useSyncExternalStore,
  useTransition,
  type CSSProperties,
} from 'react';
import AiDealHuntButton from '@/components/ai/AiDealHuntButton';
import { SpriteIcon } from '@/components/elementary/IconSprite';
import {
  isAiDealHuntCategorySupported,
  isAiDealHuntCurrencySupported,
  type AiDealHuntLocale,
} from '@/lib/ai-deal-hunt-bridge';
import {
  extractVariantItemKeys,
  resolveActiveVariantItem,
  useSelectedVariant,
} from './item/selected-variant';
import type { CompareTrayItem } from '@/components/compare/compare-tray';
import {
  hasCompareTraySlug,
  sanitizeTrayPresenceSlug,
  subscribeCompareTrayPresence,
} from '@/components/compare/compare-tray-presence';
import {
  hasWatchlistSlug,
  sanitizeWatchlistPresenceSlug,
  subscribeWatchlistPresence,
} from '@/components/watchlist/watchlist-presence';
import {
  ASSISTANT_SIDEBAR_ID,
  getAssistantOpenSnapshot,
  getAssistantServerSnapshot,
  isRateAssistantEnabled,
  openAssistant,
  subscribeAssistantOpen,
} from '@/components/assistant/LazyAssistantHost';
import {
  getCommandPaletteOpenSnapshot,
  getCommandPaletteServerSnapshot,
  subscribeCommandPaletteOpen,
} from '@/components/command/CommandPaletteHost';
import { resolveListingPriceCurrency } from '@/lib/listing-price-currency';
import {
  createRetryableModuleLoader,
  normalizeZero,
  readSafeOwnProp,
  sanitizeInlineText,
} from '@/lib/client-guards';
import { cn } from '@/lib/utils';

type CompareTrayModule = typeof import('@/components/compare/compare-tray');
type WatchlistStoreModule =
  typeof import('@/components/watchlist/watchlist-store');

const loadCompareTrayModule = createRetryableModuleLoader(
  () => import('@/components/compare/compare-tray')
);
const loadWatchlistStoreModule = createRetryableModuleLoader(
  () => import('@/components/watchlist/watchlist-store')
);

export const MOBILE_DOCK_OFFSET_CSS_VAR = '--rate-mobile-dock-offset';
const MOBILE_MEDIA_QUERY = '(max-width: 767.98px)';
const MAX_LABEL_LEN = 80;
const MAX_ARIA_LEN = 200;

export type MobileQuickDockItem = CompareTrayItem & {
  readonly categoryPath?: string;
  readonly expertScoreOrigin?:
    'external_expert' | 'automated_benchmark' | 'mixed';
};

/**
 * Resolves the active dock item for multi-size Item pages so Compare and
 * Watch Price follow `?v=` / `useSelectedVariant` instead of staying pinned
 * to the server-default size.
 */
export function resolveActiveDockItem(
  fallbackItem: MobileQuickDockItem,
  variantItems: Readonly<Record<string, MobileQuickDockItem>> | undefined,
  selectedVariantKey: string
): MobileQuickDockItem {
  return resolveActiveVariantItem(
    fallbackItem,
    variantItems,
    selectedVariantKey
  );
}

export function extractSafeDockItem(
  item: unknown
): CompareTrayItem & { categoryPath?: string } {
  const rawSlug = readSafeOwnProp(item, 'slug');
  const rawName = readSafeOwnProp(item, 'name');
  const rawBrand = readSafeOwnProp(item, 'brand');
  const rawThumb = readSafeOwnProp(item, 'thumbnail');
  const rawPrice = readSafeOwnProp(item, 'min_price');
  const rawCurrency = readSafeOwnProp(item, 'currency');
  const rawCatSlug = readSafeOwnProp(item, 'categorySlug');
  const rawCatPath = readSafeOwnProp(item, 'categoryPath');
  const slug = sanitizeTrayPresenceSlug(rawSlug);
  const minPrice =
    typeof rawPrice === 'number' && Number.isFinite(rawPrice) && rawPrice > 0
      ? normalizeZero(rawPrice)
      : 0;
  const out: CompareTrayItem & { categoryPath?: string } = {
    slug,
    name: typeof rawName === 'string' ? rawName : '',
    brand: typeof rawBrand === 'string' ? rawBrand : '',
    thumbnail: typeof rawThumb === 'string' ? rawThumb : null,
    min_price: minPrice,
  };
  if (rawCurrency === 'VND' || rawCurrency === 'PCT') {
    out.currency = rawCurrency;
  }
  if (typeof rawCatSlug === 'string') {
    out.categorySlug = rawCatSlug as CompareTrayItem['categorySlug'];
  }
  if (typeof rawCatPath === 'string') {
    out.categoryPath = rawCatPath;
  }
  return out;
}

function resolveDockCompareOutcome(
  currentSelected: boolean,
  outcome:
    | {
        readonly added: boolean;
        readonly limitReached: boolean;
        readonly persisted?: boolean;
      }
    | null
    | undefined,
  persistedSelected?: boolean
): { nextSelected: boolean; limitReached: boolean; rolledBack: boolean } {
  const safeCurrent = Boolean(currentSelected);
  const fallbackSelected =
    typeof persistedSelected === 'boolean' ? persistedSelected : safeCurrent;
  if (!outcome || typeof outcome !== 'object') {
    return {
      nextSelected: fallbackSelected,
      limitReached: false,
      rolledBack: true,
    };
  }
  if (outcome.limitReached) {
    return {
      nextSelected:
        typeof persistedSelected === 'boolean' ? persistedSelected : false,
      limitReached: true,
      rolledBack: !safeCurrent,
    };
  }
  if (outcome.persisted === false) {
    return {
      nextSelected: fallbackSelected,
      limitReached: false,
      rolledBack: true,
    };
  }
  const nextSelected = Boolean(outcome.added);
  return {
    nextSelected,
    limitReached: false,
    rolledBack: nextSelected === safeCurrent,
  };
}

function resolveDockWatchOutcome(
  currentWatched: boolean,
  desiredWatched: boolean,
  persistedHasSlug: boolean | null
): { nextWatched: boolean; rolledBack: boolean } {
  const safeCurrent = Boolean(currentWatched);
  const safeDesired = Boolean(desiredWatched);
  if (typeof persistedHasSlug !== 'boolean') {
    return { nextWatched: safeCurrent, rolledBack: true };
  }
  return {
    nextWatched: persistedHasSlug,
    rolledBack: persistedHasSlug !== safeDesired,
  };
}

export async function executeMobileDockCompareToggle(options: {
  readonly item: CompareTrayItem & { categoryPath?: string };
  readonly safeSlug: string;
  readonly baseSelected: boolean;
  readonly desiredSelected: boolean;
  readonly loadCompareTray?: () => Promise<
    Pick<CompareTrayModule, 'toggleCompareTrayItem'> &
      Partial<Pick<CompareTrayModule, 'getCompareTray'>>
  >;
  readonly readPersisted?: (slug: string) => boolean;
}): Promise<{
  nextSelected: boolean;
  limitReached: boolean;
  rolledBack: boolean;
}> {
  const loadModule = options.loadCompareTray ?? loadCompareTrayModule;
  const readPersisted = options.readPersisted ?? hasCompareTraySlug;
  let res: ReturnType<CompareTrayModule['toggleCompareTrayItem']> | null = null;
  try {
    const mod = await loadModule();
    const liveHasSlug =
      typeof mod.getCompareTray === 'function'
        ? mod
            .getCompareTray()
            .some((entry) => entry && entry.slug === options.safeSlug)
        : readPersisted(options.safeSlug);
    if (liveHasSlug === options.desiredSelected) {
      const latestPersisted = readPersisted(options.safeSlug);
      return {
        nextSelected: latestPersisted,
        limitReached: false,
        rolledBack: latestPersisted !== options.desiredSelected,
      };
    }
    res = mod.toggleCompareTrayItem(options.item);
  } catch {
    res = null;
  }
  const latestPersisted = readPersisted(options.safeSlug);
  const outcome = resolveDockCompareOutcome(
    options.baseSelected,
    res,
    latestPersisted
  );
  if (
    res === null ||
    res.persisted === false ||
    res.limitReached ||
    outcome.nextSelected !== latestPersisted
  ) {
    return {
      nextSelected: latestPersisted,
      limitReached: outcome.limitReached,
      rolledBack:
        outcome.rolledBack || latestPersisted !== options.desiredSelected,
    };
  }
  return outcome;
}

export async function executeMobileDockWatchToggle(options: {
  readonly item: CompareTrayItem & { categoryPath?: string };
  readonly activeItem: unknown;
  readonly safeWatchSlug: string;
  readonly baseWatched: boolean;
  readonly desiredWatched: boolean;
  readonly loadStore?: () => Promise<
    Pick<
      WatchlistStoreModule,
      | 'computeWatchlistTargetPrice'
      | 'getWatchlist'
      | 'removeWatchlistItem'
      | 'sanitizeWatchlistPrice'
      | 'upsertWatchlistItem'
    >
  >;
  readonly readPersisted?: (slug: string) => boolean;
}): Promise<{ nextWatched: boolean; rolledBack: boolean }> {
  const loadStore = options.loadStore ?? loadWatchlistStoreModule;
  const readPersisted = options.readPersisted ?? hasWatchlistSlug;
  const { item, activeItem, safeWatchSlug, baseWatched, desiredWatched } =
    options;

  let persistedHasSlug: boolean | null = null;
  try {
    const store = await loadStore();
    const currentList = store.getWatchlist();
    const liveHasSlug =
      Array.isArray(currentList) &&
      currentList.some((entry) => entry && entry.slug === safeWatchSlug);

    if (!desiredWatched) {
      if (liveHasSlug) {
        store.removeWatchlistItem(safeWatchSlug);
        const stored = store.getWatchlist();
        persistedHasSlug =
          Array.isArray(stored) &&
          stored.some((entry) => entry && entry.slug === safeWatchSlug);
      } else {
        persistedHasSlug = false;
      }
    } else if (liveHasSlug) {
      persistedHasSlug = true;
    } else {
      const categoryPath =
        typeof item.categoryPath === 'string' && item.categoryPath
          ? item.categoryPath
          : '/smartphones';
      const resolvedCurrency = resolveListingPriceCurrency({
        categorySlug: categoryPath.replace(/^\/+/, '').split('/')[0],
        currency:
          item.currency === 'PCT' || item.currency === 'VND'
            ? item.currency
            : undefined,
      });
      const basePrice = store.sanitizeWatchlistPrice(
        item.min_price,
        resolvedCurrency
      );
      const defaultTarget = store.computeWatchlistTargetPrice(
        basePrice,
        5,
        resolvedCurrency
      );
      const rawOrigin = readSafeOwnProp(activeItem, 'expertScoreOrigin');
      const safeOrigin =
        rawOrigin === 'external_expert' ||
        rawOrigin === 'automated_benchmark' ||
        rawOrigin === 'mixed'
          ? rawOrigin
          : undefined;

      store.upsertWatchlistItem({
        slug: safeWatchSlug,
        name: item.name,
        brand: item.brand,
        categoryPath,
        currency: resolvedCurrency,
        thumbnail: item.thumbnail,
        priceWhenAdded: basePrice,
        targetPrice: defaultTarget,
        addedAt: new Date().toISOString(),
        ...(safeOrigin ? { expertScoreOrigin: safeOrigin } : {}),
      });
      const stored = store.getWatchlist();
      persistedHasSlug =
        Array.isArray(stored) &&
        stored.some((entry) => entry && entry.slug === safeWatchSlug);
    }
  } catch {
    persistedHasSlug = null;
  }

  const fallbackWatched =
    persistedHasSlug === null ? readPersisted(safeWatchSlug) : baseWatched;
  return resolveDockWatchOutcome(
    fallbackWatched,
    desiredWatched,
    persistedHasSlug
  );
}

export interface MobileQuickDockVisibilityInput {
  readonly assistantOpen: boolean;
  readonly commandPaletteOpen: boolean;
  readonly hasOpenModalDialog: boolean;
}

/**
 * Pure coordination rule: the thumb-zone dock yields whenever a modal dialog
 * (including Cmd+K or photo lightbox) or the Ask Rate AI drawer is active.
 */
export function shouldHideMobileQuickDock(
  input: MobileQuickDockVisibilityInput
): boolean {
  if (!input || typeof input !== 'object') return false;
  return Boolean(
    input.assistantOpen || input.commandPaletteOpen || input.hasOpenModalDialog
  );
}

/**
 * Checks whether any native `<dialog open>` modal is currently open in a DOM
 * root. Safe in SSR / headless environments where `document` is absent.
 */
export function hasActiveOpenDialog(
  root: Pick<Document, 'querySelector'> | null | undefined = typeof document !==
  'undefined'
    ? document
    : null
): boolean {
  if (!root || typeof root.querySelector !== 'function') return false;
  try {
    return root.querySelector('dialog[open]') !== null;
  } catch {
    return false;
  }
}

export function formatMobileDockAriaLabel(
  visibleLabel: unknown,
  itemName: unknown
): string {
  const label = sanitizeInlineText(visibleLabel, MAX_LABEL_LEN, true);
  const name = sanitizeInlineText(itemName, MAX_ARIA_LEN, true);
  if (!name) return label;
  if (!label) return name;
  return `${label}: ${name}`;
}

export function resolveMobileDockColumns(options: {
  readonly showWatchPrice: boolean;
  readonly showAskAi: boolean;
}): 1 | 2 | 3 {
  let count = 1; // Compare is always available on detail pages.
  if (options.showWatchPrice) count += 1;
  if (options.showAskAi) count += 1;
  return count as 1 | 2 | 3;
}

export interface MobileQuickDockLabels {
  readonly dockAria: string;
  readonly compare: string;
  readonly compared: string;
  readonly compareLimit: string;
  readonly watchPrice: string;
  readonly watchingPrice: string;
  readonly askAi: string;
}

function inferDockLocaleFromLabels(
  labels: MobileQuickDockLabels
): AiDealHuntLocale {
  const sample =
    `${labels.askAi} ${labels.compare} ${labels.watchPrice}`.toLowerCase();
  if (
    sample.includes('ask rate ai') ||
    sample.includes('compare') ||
    sample.includes('watch price')
  ) {
    return 'en';
  }
  return 'vi';
}

export interface MobileQuickDockProps {
  readonly item: MobileQuickDockItem;
  readonly variantItems?: Readonly<Record<string, MobileQuickDockItem>>;
  readonly defaultVariantKey?: string;
  readonly showWatchPrice: boolean;
  readonly labels: MobileQuickDockLabels;
  readonly locale?: AiDealHuntLocale;
  readonly testId?: string;
}

export default function MobileQuickDock({
  item,
  variantItems,
  defaultVariantKey = '',
  showWatchPrice,
  labels,
  locale,
  testId = 'pdv-mobile-quick-dock',
}: MobileQuickDockProps) {
  const variantKeys = useMemo(
    () => extractVariantItemKeys(variantItems),
    [variantItems]
  );
  const selectedVariantKey = useSelectedVariant(variantKeys, defaultVariantKey);
  const activeItem = resolveActiveDockItem(
    item,
    variantItems,
    selectedVariantKey
  );
  const safeItem = extractSafeDockItem(activeItem);
  const safeSlug = safeItem.slug;
  const safeWatchSlug = sanitizeWatchlistPresenceSlug(safeSlug);
  const showAskAi = isRateAssistantEnabled();
  const dockCategorySlug =
    safeItem.categorySlug ??
    (typeof safeItem.categoryPath === 'string'
      ? safeItem.categoryPath.replace(/^\/+/, '').split('/')[0]
      : undefined);
  const showDealHunt = Boolean(
    showWatchPrice &&
    safeWatchSlug &&
    isAiDealHuntCurrencySupported(safeItem.currency) &&
    isAiDealHuntCategorySupported(dockCategorySlug)
  );
  const dockLocale = locale ?? inferDockLocaleFromLabels(labels);
  const colCount = resolveMobileDockColumns({
    showWatchPrice: Boolean(showWatchPrice && safeWatchSlug),
    showAskAi,
  });

  const assistantOpen = useSyncExternalStore(
    subscribeAssistantOpen,
    getAssistantOpenSnapshot,
    getAssistantServerSnapshot
  );
  const commandPaletteOpen = useSyncExternalStore(
    subscribeCommandPaletteOpen,
    getCommandPaletteOpenSnapshot,
    getCommandPaletteServerSnapshot
  );

  const [hasOpenModalDialog, setHasOpenModalDialog] = useState(false);
  const [compared, setCompared] = useState(false);
  const [optimisticCompareEntry, setOptimisticCompareEntry] = useOptimistic<
    { readonly slug: string; readonly value: boolean },
    { readonly slug: string; readonly value: boolean }
  >({ slug: '', value: false }, (_current, next) => next);
  const [limitAlert, setLimitAlert] = useState(false);
  const [watched, setWatched] = useState(false);
  const [optimisticWatchEntry, setOptimisticWatchEntry] = useOptimistic<
    { readonly slug: string; readonly value: boolean },
    { readonly slug: string; readonly value: boolean }
  >({ slug: '', value: false }, (_current, next) => next);

  const [, startCompareTransition] = useTransition();
  const [, startWatchTransition] = useTransition();
  const dockRef = useRef<HTMLDivElement>(null);
  const limitTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const mountedRef = useRef(true);
  const activeCompareSlugRef = useRef(safeSlug);
  const activeWatchSlugRef = useRef(safeWatchSlug);
  const inFlightCompareSlugsRef = useRef<Set<string>>(new Set());
  const inFlightWatchSlugsRef = useRef<Set<string>>(new Set());

  const optimisticCompared =
    optimisticCompareEntry.slug === safeSlug
      ? optimisticCompareEntry.value
      : compared;
  const optimisticWatched =
    optimisticWatchEntry.slug === safeWatchSlug
      ? optimisticWatchEntry.value
      : watched;

  const isHidden = shouldHideMobileQuickDock({
    assistantOpen,
    commandPaletteOpen,
    hasOpenModalDialog,
  });

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      if (limitTimerRef.current !== null) {
        clearTimeout(limitTimerRef.current);
        limitTimerRef.current = null;
      }
    };
  }, []);

  // Sync Compare state via lightweight compare-tray-presence store.
  useEffect(() => {
    activeCompareSlugRef.current = safeSlug;
    if (limitTimerRef.current !== null) {
      clearTimeout(limitTimerRef.current);
      limitTimerRef.current = null;
    }
    setLimitAlert(false);
    const sync = () => {
      if (!safeSlug) {
        setCompared(false);
        return;
      }
      setCompared(hasCompareTraySlug(safeSlug));
    };
    sync();
    try {
      return subscribeCompareTrayPresence(sync);
    } catch {
      return undefined;
    }
  }, [safeSlug]);

  // Sync Watch Price state via lightweight watchlist-presence store.
  useEffect(() => {
    activeWatchSlugRef.current = safeWatchSlug;
    if (!showWatchPrice || !safeWatchSlug) {
      setWatched(false);
      return;
    }
    const sync = () => {
      setWatched(hasWatchlistSlug(safeWatchSlug));
    };
    sync();
    try {
      return subscribeWatchlistPresence(sync);
    } catch {
      return undefined;
    }
  }, [showWatchPrice, safeWatchSlug]);

  // Observe native <dialog open> attribute toggles so the dock yields to modals
  // without reacting to unrelated DOM childList mutations on the page.
  useEffect(() => {
    if (typeof document === 'undefined' || !document.body) return;
    const syncDialogState = () => {
      const next = hasActiveOpenDialog(document);
      setHasOpenModalDialog((prev) => (prev === next ? prev : next));
    };
    syncDialogState();

    let observer: MutationObserver | null = null;
    if (typeof MutationObserver !== 'undefined') {
      try {
        observer = new MutationObserver(syncDialogState);
        observer.observe(document.body, {
          subtree: true,
          attributes: true,
          attributeFilter: ['open'],
        });
      } catch {
        observer = null;
      }
    }
    document.addEventListener('close', syncDialogState, true);
    return () => {
      observer?.disconnect();
      document.removeEventListener('close', syncDialogState, true);
    };
  }, []);

  // Coordinate --rate-mobile-dock-offset on <html> while visible on phones so
  // CompareTrayBar and BackToTop never overlap the thumb-zone dock.
  useEffect(() => {
    if (typeof document === 'undefined' || typeof window === 'undefined') {
      return;
    }
    const root = document.documentElement;
    const clearOffset = () => {
      try {
        root.style.removeProperty(MOBILE_DOCK_OFFSET_CSS_VAR);
      } catch {
        // Ignore style cleanup errors.
      }
    };

    if (isHidden) {
      clearOffset();
      return;
    }

    const media = window.matchMedia?.(MOBILE_MEDIA_QUERY) ?? null;
    const syncOffset = () => {
      const node = dockRef.current;
      const isPhone = media ? media.matches : window.innerWidth < 768;
      if (!isPhone || !node) {
        clearOffset();
        return;
      }
      try {
        const height = Math.ceil(node.getBoundingClientRect().height);
        if (Number.isFinite(height) && height > 0) {
          root.style.setProperty(MOBILE_DOCK_OFFSET_CSS_VAR, `${height}px`);
        }
      } catch {
        // Ignore measurement errors.
      }
    };

    syncOffset();
    let resizeObserver: ResizeObserver | null = null;
    if (typeof ResizeObserver !== 'undefined' && dockRef.current) {
      try {
        resizeObserver = new ResizeObserver(syncOffset);
        resizeObserver.observe(dockRef.current);
      } catch {
        resizeObserver = null;
      }
    }
    if (media && typeof media.addEventListener === 'function') {
      media.addEventListener('change', syncOffset);
    }
    window.addEventListener('resize', syncOffset, { passive: true });
    return () => {
      resizeObserver?.disconnect();
      if (media && typeof media.removeEventListener === 'function') {
        media.removeEventListener('change', syncOffset);
      }
      window.removeEventListener('resize', syncOffset);
      clearOffset();
    };
  }, [isHidden]);

  const handleCompareToggle = () => {
    if (!safeSlug || inFlightCompareSlugsRef.current.has(safeSlug)) return;
    inFlightCompareSlugsRef.current.add(safeSlug);
    const targetSlug = safeSlug;
    const targetItem = safeItem;
    const baseSelected = compared;
    const desiredNext = !optimisticCompared;
    const setOptimisticCompared = (next: boolean) =>
      setOptimisticCompareEntry({ slug: targetSlug, value: next });

    startCompareTransition(async () => {
      try {
        setOptimisticCompared(desiredNext);
        const outcome = await executeMobileDockCompareToggle({
          item: targetItem,
          safeSlug: targetSlug,
          baseSelected,
          desiredSelected: desiredNext,
        });
        if (
          !mountedRef.current ||
          activeCompareSlugRef.current !== targetSlug
        ) {
          return;
        }
        const reconciledSelected = hasCompareTraySlug(targetSlug);
        startCompareTransition(() => {
          setCompared(reconciledSelected);
          if (outcome.rolledBack || reconciledSelected !== desiredNext) {
            setOptimisticCompared(reconciledSelected);
          }
        });
        if (outcome.limitReached) {
          setLimitAlert(true);
          if (limitTimerRef.current !== null) {
            clearTimeout(limitTimerRef.current);
          }
          limitTimerRef.current = setTimeout(() => {
            limitTimerRef.current = null;
            setLimitAlert(false);
          }, 2200);
        }
      } finally {
        inFlightCompareSlugsRef.current.delete(targetSlug);
      }
    });
  };

  const handleWatchToggle = () => {
    if (
      !showWatchPrice ||
      !safeWatchSlug ||
      inFlightWatchSlugsRef.current.has(safeWatchSlug)
    ) {
      return;
    }
    inFlightWatchSlugsRef.current.add(safeWatchSlug);
    const targetSlug = safeWatchSlug;
    const targetItem = safeItem;
    const targetActiveItem = activeItem;
    const baseWatched = watched;
    const desiredWatched = !optimisticWatched;
    const setOptimisticWatched = (next: boolean) =>
      setOptimisticWatchEntry({ slug: targetSlug, value: next });

    startWatchTransition(async () => {
      try {
        setOptimisticWatched(desiredWatched);
        const outcome = await executeMobileDockWatchToggle({
          item: targetItem,
          activeItem: targetActiveItem,
          safeWatchSlug: targetSlug,
          baseWatched,
          desiredWatched,
        });
        if (!mountedRef.current || activeWatchSlugRef.current !== targetSlug) {
          return;
        }
        const reconciledWatched = hasWatchlistSlug(targetSlug);
        startWatchTransition(() => {
          setWatched(reconciledWatched);
          if (outcome.rolledBack || reconciledWatched !== desiredWatched) {
            setOptimisticWatched(reconciledWatched);
          }
        });
      } finally {
        inFlightWatchSlugsRef.current.delete(targetSlug);
      }
    });
  };

  const handleAskAi = () => {
    openAssistant();
  };

  if (!safeSlug) {
    return null;
  }

  const compareLabel = limitAlert
    ? sanitizeInlineText(labels.compareLimit, MAX_LABEL_LEN, true)
    : optimisticCompared
      ? sanitizeInlineText(labels.compared, MAX_LABEL_LEN, true)
      : sanitizeInlineText(labels.compare, MAX_LABEL_LEN, true);

  const watchLabel = optimisticWatched
    ? sanitizeInlineText(labels.watchingPrice, MAX_LABEL_LEN, true)
    : sanitizeInlineText(labels.watchPrice, MAX_LABEL_LEN, true);

  const askAiLabel = sanitizeInlineText(labels.askAi, MAX_LABEL_LEN, true);
  const safeDockAria =
    sanitizeInlineText(labels.dockAria, MAX_LABEL_LEN, true) || 'Quick actions';

  const dockActionBase =
    'rate-mobile-dock-btn inline-flex min-h-[44px] min-w-0 cursor-pointer items-center justify-center gap-[4px] rounded-[8px] border border-border-strong bg-elevated px-[6px] text-[12px] leading-[1.15] font-semibold whitespace-nowrap text-fg-primary transition-colors motion-reduce:transition-none min-[400px]:gap-[6px] min-[400px]:px-[10px] min-[400px]:text-[13px]';
  const dockActionActive = 'border-ink-primary bg-brand-bg text-ink-primary';
  const dockActionWarn =
    'border-status-warn-fg bg-status-warn-bg text-status-warn-fg';
  const dockActionPrimary = 'border-brand bg-brand text-brand-fg';

  return (
    <div
      ref={dockRef}
      role="region"
      aria-label={safeDockAria}
      data-testid={
        sanitizeInlineText(testId, 64, false) || 'pdv-mobile-quick-dock'
      }
      data-slot="mobile-quick-dock"
      data-hidden={isHidden ? 'true' : undefined}
      hidden={isHidden}
      className={cn(
        'rate-mobile-dock fixed bottom-[0px] w-full border-t border-border-strong md:hidden print:hidden',
        isHidden && 'hidden'
      )}
      style={{
        left: 0,
        right: 0,
        zIndex: 1025,
        paddingTop: 8,
        paddingRight: 'calc(12px + env(safe-area-inset-right, 0px))',
        paddingBottom: 'calc(8px + env(safe-area-inset-bottom, 0px))',
        paddingLeft: 'calc(12px + env(safe-area-inset-left, 0px))',
        backgroundColor:
          'color-mix(in oklab, var(--rate-bg-surface) 95%, transparent)',
        boxShadow: '0 -8px 24px -14px rgb(15 23 42 / 0.34)',
        backdropFilter: 'blur(12px)',
        WebkitBackdropFilter: 'blur(12px)',
      }}
    >
      <div className="mx-auto flex max-w-[560px] flex-col gap-[6px]">
        {showDealHunt && (
          <AiDealHuntButton
            productName={safeItem.name}
            brand={safeItem.brand}
            categorySlug={dockCategorySlug}
            lowestVerifiedPrice={safeItem.min_price}
            currency={safeItem.currency}
            locale={dockLocale}
            className="w-full min-h-[44px]"
            testId="mobile-dock-ai-deal-hunt"
          />
        )}
        <div
          className="grid gap-[6px] min-[400px]:gap-[8px]"
          style={
            {
              '--rate-dock-cols': String(colCount),
              gridTemplateColumns: `repeat(${colCount}, minmax(0, 1fr))`,
            } as CSSProperties
          }
        >
          <button
            type="button"
            data-testid="mobile-dock-compare"
            aria-pressed={optimisticCompared}
            aria-label={formatMobileDockAriaLabel(compareLabel, safeItem.name)}
            onClick={handleCompareToggle}
            className={cn(
              dockActionBase,
              optimisticCompared && dockActionActive,
              limitAlert && dockActionWarn
            )}
          >
            <SpriteIcon
              name={optimisticCompared ? 'checkLg' : 'arrowLeftRight'}
              className="shrink-0 text-[14px]"
              aria-hidden="true"
            />
            <span className="truncate">{compareLabel}</span>
          </button>

          {showWatchPrice && safeWatchSlug && (
            <button
              type="button"
              data-testid="mobile-dock-watch"
              aria-pressed={optimisticWatched}
              aria-label={formatMobileDockAriaLabel(watchLabel, safeItem.name)}
              onClick={handleWatchToggle}
              className={cn(
                dockActionBase,
                optimisticWatched && dockActionActive
              )}
            >
              <SpriteIcon
                name={optimisticWatched ? 'bellFill' : 'bell'}
                className="shrink-0 text-[14px]"
                aria-hidden="true"
              />
              <span className="truncate">{watchLabel}</span>
            </button>
          )}

          {showAskAi && (
            <button
              type="button"
              data-testid="mobile-dock-ask-ai"
              aria-controls={ASSISTANT_SIDEBAR_ID}
              aria-expanded={assistantOpen}
              aria-label={formatMobileDockAriaLabel(askAiLabel, safeItem.name)}
              onClick={handleAskAi}
              className={cn(dockActionBase, dockActionPrimary)}
            >
              <SpriteIcon
                name="starFill"
                className="shrink-0 text-[14px]"
                aria-hidden="true"
              />
              <span className="truncate">{askAiLabel}</span>
            </button>
          )}
        </div>
      </div>
    </div>
  );
}
