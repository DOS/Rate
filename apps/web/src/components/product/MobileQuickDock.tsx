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
import { SpriteIcon } from '@/components/elementary/IconSprite';
import { useSelectedVariant } from './item/selected-variant';
import {
  type CompareTrayItem,
  getCompareTray,
  sanitizeTraySlug,
  subscribeCompareTray,
  toggleCompareTrayItem,
} from '@/components/compare/compare-tray';
import {
  computeWatchlistTargetPrice,
  getWatchlist,
  removeWatchlistItem,
  sanitizeWatchlistPrice,
  sanitizeWatchlistSlug,
  subscribeWatchlist,
  upsertWatchlistItem,
} from '@/components/watchlist/watchlist-store';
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
import { resolveListingPriceCurrency } from '@/lib/rate-domain-shell';
import {
  normalizeZero,
  readSafeOwnProp,
  safeIsArray,
  sanitizeInlineText,
} from '@/lib/client-guards';
import { cn } from '@/lib/utils';

export const MOBILE_DOCK_OFFSET_CSS_VAR = '--rate-mobile-dock-offset';
const MOBILE_MEDIA_QUERY = '(max-width: 767.98px)';
const MAX_LABEL_LEN = 80;
const MAX_ARIA_LEN = 200;
const EMPTY_VARIANT_KEYS: readonly string[] = [];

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
  if (
    !selectedVariantKey ||
    !variantItems ||
    typeof variantItems !== 'object'
  ) {
    return fallbackItem;
  }
  const picked = readSafeOwnProp(variantItems, selectedVariantKey);
  if (picked && typeof picked === 'object') {
    return picked as MobileQuickDockItem;
  }
  return fallbackItem;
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
  const slug = sanitizeTraySlug(rawSlug);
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
    | { readonly added: boolean; readonly limitReached: boolean }
    | null
    | undefined
): { nextSelected: boolean; limitReached: boolean } {
  const safeCurrent = Boolean(currentSelected);
  if (!outcome || typeof outcome !== 'object') {
    return { nextSelected: safeCurrent, limitReached: false };
  }
  if (outcome.limitReached) {
    return { nextSelected: false, limitReached: true };
  }
  return { nextSelected: Boolean(outcome.added), limitReached: false };
}

function resolveDockWatchOutcome(
  currentWatched: boolean,
  persistedHasSlug: boolean | null
): { nextWatched: boolean } {
  const safeCurrent = Boolean(currentWatched);
  if (typeof persistedHasSlug !== 'boolean') {
    return { nextWatched: safeCurrent };
  }
  return { nextWatched: persistedHasSlug };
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

export interface MobileQuickDockProps {
  readonly item: MobileQuickDockItem;
  readonly variantItems?: Readonly<Record<string, MobileQuickDockItem>>;
  readonly defaultVariantKey?: string;
  readonly showWatchPrice: boolean;
  readonly labels: MobileQuickDockLabels;
  readonly testId?: string;
}

export default function MobileQuickDock({
  item,
  variantItems,
  defaultVariantKey = '',
  showWatchPrice,
  labels,
  testId = 'pdv-mobile-quick-dock',
}: MobileQuickDockProps) {
  const variantKeys = useMemo(() => {
    if (!variantItems || typeof variantItems !== 'object') {
      return EMPTY_VARIANT_KEYS;
    }
    try {
      const keys = Object.keys(variantItems);
      return keys.length > 0 ? keys : EMPTY_VARIANT_KEYS;
    } catch {
      return EMPTY_VARIANT_KEYS;
    }
  }, [variantItems]);
  const selectedVariantKey = useSelectedVariant(variantKeys, defaultVariantKey);
  const activeItem = resolveActiveDockItem(
    item,
    variantItems,
    selectedVariantKey
  );
  const safeItem = extractSafeDockItem(activeItem);
  const safeSlug = safeItem.slug;
  const safeWatchSlug = sanitizeWatchlistSlug(safeSlug);
  const showAskAi = isRateAssistantEnabled();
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
  const [optimisticCompared, setOptimisticCompared] = useOptimistic(
    compared,
    (_current: boolean, next: boolean) => next
  );
  const [limitAlert, setLimitAlert] = useState(false);
  const [watched, setWatched] = useState(false);
  const [optimisticWatched, setOptimisticWatched] = useOptimistic(
    watched,
    (_current: boolean, next: boolean) => next
  );

  const [, startCompareTransition] = useTransition();
  const [, startWatchTransition] = useTransition();
  const dockRef = useRef<HTMLDivElement>(null);
  const limitTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const isHidden = shouldHideMobileQuickDock({
    assistantOpen,
    commandPaletteOpen,
    hasOpenModalDialog,
  });

  useEffect(() => {
    return () => {
      if (limitTimerRef.current !== null) {
        clearTimeout(limitTimerRef.current);
        limitTimerRef.current = null;
      }
    };
  }, []);

  // Sync Compare state with shared compare-tray store.
  useEffect(() => {
    const sync = () => {
      if (!safeSlug) {
        setCompared(false);
        return;
      }
      try {
        const tray = getCompareTray();
        setCompared(
          safeIsArray(tray) &&
            tray.some((x) => readSafeOwnProp(x, 'slug') === safeSlug)
        );
      } catch {
        setCompared(false);
      }
    };
    sync();
    try {
      return subscribeCompareTray(sync);
    } catch {
      return undefined;
    }
  }, [safeSlug]);

  // Sync Watch Price state with shared watchlist store.
  useEffect(() => {
    if (!showWatchPrice || !safeWatchSlug) {
      setWatched(false);
      return;
    }
    const sync = () => {
      try {
        const list = getWatchlist();
        setWatched(
          Array.isArray(list) &&
            list.some((entry) => entry && entry.slug === safeWatchSlug)
        );
      } catch {
        setWatched(false);
      }
    };
    sync();
    try {
      return subscribeWatchlist(sync);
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
    if (!safeSlug) return;
    const desiredNext = !optimisticCompared;
    startCompareTransition(() => {
      setOptimisticCompared(desiredNext);
      let res: ReturnType<typeof toggleCompareTrayItem> | null = null;
      try {
        res = toggleCompareTrayItem(safeItem);
      } catch {
        res = null;
      }
      const outcome = resolveDockCompareOutcome(compared, res);
      setCompared(outcome.nextSelected);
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
    });
  };

  const handleWatchToggle = () => {
    if (!showWatchPrice || !safeWatchSlug) return;
    const currentlyWatched = optimisticWatched;
    const desiredWatched = !currentlyWatched;

    startWatchTransition(() => {
      setOptimisticWatched(desiredWatched);
      if (currentlyWatched) {
        let persistedHasSlug: boolean | null = null;
        try {
          removeWatchlistItem(safeWatchSlug);
          const stored = getWatchlist();
          persistedHasSlug =
            Array.isArray(stored) &&
            stored.some((entry) => entry && entry.slug === safeWatchSlug);
        } catch {
          persistedHasSlug = null;
        }
        const outcome = resolveDockWatchOutcome(watched, persistedHasSlug);
        setWatched(outcome.nextWatched);
        return;
      }

      const categoryPath =
        typeof safeItem.categoryPath === 'string' && safeItem.categoryPath
          ? safeItem.categoryPath
          : '/smartphones';
      const resolvedCurrency = resolveListingPriceCurrency({
        categorySlug: categoryPath.replace(/^\/+/, '').split('/')[0],
        currency:
          safeItem.currency === 'PCT' || safeItem.currency === 'VND'
            ? safeItem.currency
            : undefined,
      });
      const basePrice = sanitizeWatchlistPrice(
        safeItem.min_price,
        resolvedCurrency
      );
      const defaultTarget = computeWatchlistTargetPrice(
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

      let persistedHasSlug: boolean | null = null;
      try {
        upsertWatchlistItem({
          slug: safeWatchSlug,
          name: safeItem.name,
          brand: safeItem.brand,
          categoryPath,
          currency: resolvedCurrency,
          thumbnail: safeItem.thumbnail,
          priceWhenAdded: basePrice,
          targetPrice: defaultTarget,
          addedAt: new Date().toISOString(),
          ...(safeOrigin ? { expertScoreOrigin: safeOrigin } : {}),
        });
        const stored = getWatchlist();
        persistedHasSlug =
          Array.isArray(stored) &&
          stored.some((entry) => entry && entry.slug === safeWatchSlug);
      } catch {
        persistedHasSlug = null;
      }
      const outcome = resolveDockWatchOutcome(watched, persistedHasSlug);
      setWatched(outcome.nextWatched);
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
    'rate-mobile-dock-btn inline-flex min-h-[44px] min-w-0 cursor-pointer items-center justify-center gap-[6px] rounded-[8px] border border-border-strong bg-elevated px-[10px] text-[13px] leading-[1.15] font-semibold whitespace-nowrap text-fg-primary transition-colors motion-reduce:transition-none';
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
      <div
        className="mx-auto grid max-w-[560px] gap-[8px]"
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
              name="star"
              className="shrink-0 text-[14px]"
              aria-hidden="true"
            />
            <span className="truncate">{askAiLabel}</span>
          </button>
        )}
      </div>
    </div>
  );
}
