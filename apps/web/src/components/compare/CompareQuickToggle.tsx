'use client';

import React, {
  useEffect,
  useMemo,
  useOptimistic,
  useRef,
  useState,
  useTransition,
} from 'react';
import { useTranslations } from 'next-intl';
import { SpriteIcon } from '@/components/elementary/IconSprite';
import {
  extractVariantItemKeys,
  resolveActiveVariantItem,
  useSelectedVariant,
} from '@/components/product/item/selected-variant';
import type { CompareTrayItem } from './compare-tray';
import {
  hasCompareTraySlug,
  sanitizeTrayPresenceSlug,
  subscribeCompareTrayPresence,
} from './compare-tray-presence';
import { Button } from '@/components/ui/button';
import { cn } from '@/lib/utils';
import WatchlistQuickToggle from '@/components/watchlist/WatchlistQuickToggle';
import {
  createRetryableModuleLoader,
  normalizeZero,
  readSafeOwnProp,
  sanitizeInlineText,
} from '@/lib/client-guards';

type CompareTrayModule = typeof import('./compare-tray');

const loadCompareTrayModule = createRetryableModuleLoader(
  () => import('./compare-tray')
);

const MAX_ARIA_SEGMENT_LEN = 200;

export function extractSafeQuickToggleItem(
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

export function normalizeQuickCompareSlug(value: unknown): string {
  return sanitizeTrayPresenceSlug(value);
}

export function readPersistedCompareSelected(slug: string): boolean {
  return hasCompareTraySlug(slug);
}

export function resolveOptimisticCompareOutcome(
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
): {
  nextSelected: boolean;
  limitReached: boolean;
  rolledBack: boolean;
} {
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

export async function executeCompareQuickToggle(options: {
  readonly item: CompareQuickToggleItem;
  readonly safeSlug: string;
  readonly baseSelected: boolean;
  readonly desiredSelected?: boolean;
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
  const readPersisted = options.readPersisted ?? readPersistedCompareSelected;
  const intendedSelected =
    typeof options.desiredSelected === 'boolean'
      ? options.desiredSelected
      : !options.baseSelected;
  let res: ReturnType<CompareTrayModule['toggleCompareTrayItem']> | null = null;
  try {
    const mod = await loadModule();
    // Check live tray membership after the dynamic chunk resolves so cross-tab
    // updates during chunk load stay idempotent instead of flipping intent.
    const liveHasSlug =
      typeof mod.getCompareTray === 'function'
        ? mod
            .getCompareTray()
            .some((entry) => entry && entry.slug === options.safeSlug)
        : readPersisted(options.safeSlug);
    if (liveHasSlug === intendedSelected) {
      const latestPersisted = readPersisted(options.safeSlug);
      return {
        nextSelected: latestPersisted,
        limitReached: false,
        rolledBack: latestPersisted !== intendedSelected,
      };
    }
    res = mod.toggleCompareTrayItem(options.item);
  } catch {
    res = null;
  }
  const latestPersisted = readPersisted(options.safeSlug);
  const outcome = resolveOptimisticCompareOutcome(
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
      rolledBack: outcome.rolledBack || latestPersisted !== intendedSelected,
    };
  }
  return outcome;
}

export type CompareQuickToggleTranslate = (
  key:
    | 'quickToggleShortLimit'
    | 'quickToggleShortSelected'
    | 'quickToggleShortAdd'
    | 'quickToggleLimitBtn'
    | 'quickToggleSelectedBtn'
    | 'quickToggleAddBtn'
) => string;

// Keep the active visible label inside aria-label without parentheses so
// axe-core 4.14 label-content-name-mismatch passes WCAG 2.5.3 (DOS/Rate#1666).
export function formatCompareQuickToggleAriaLabel(
  visibleLabel: string,
  itemName: unknown
): string {
  const label = sanitizeInlineText(visibleLabel, MAX_ARIA_SEGMENT_LEN, true);
  const name = sanitizeInlineText(itemName, MAX_ARIA_SEGMENT_LEN, true);
  if (!name) return label;
  if (!label) return name;
  return `${label}: ${name}`;
}

export function resolveCompareQuickToggleA11y(
  t: CompareQuickToggleTranslate,
  options: {
    compact?: boolean;
    selected: boolean;
    limitAlert: boolean;
    itemName: unknown;
  }
): {
  visibleLabel: string;
  ariaLabel: string;
  ariaPressed: boolean;
} {
  const { compact = false, selected, limitAlert, itemName } = options;
  const visibleLabel = compact
    ? limitAlert
      ? t('quickToggleShortLimit')
      : selected
        ? t('quickToggleShortSelected')
        : t('quickToggleShortAdd')
    : limitAlert
      ? t('quickToggleLimitBtn')
      : selected
        ? t('quickToggleSelectedBtn')
        : t('quickToggleAddBtn');
  return {
    visibleLabel,
    ariaLabel: formatCompareQuickToggleAriaLabel(visibleLabel, itemName),
    ariaPressed: selected,
  };
}

export type CompareQuickToggleItem = CompareTrayItem & {
  readonly categoryPath?: string;
};

/**
 * Resolves the active hero toggle item for multi-size Item pages so Compare
 * and Watchlist follow `?v=` / `useSelectedVariant` identically to MobileQuickDock.
 */
export function resolveActiveCompareToggleItem(
  fallbackItem: CompareQuickToggleItem,
  variantItems: Readonly<Record<string, CompareQuickToggleItem>> | undefined,
  selectedVariantKey: string
): CompareQuickToggleItem {
  return resolveActiveVariantItem(
    fallbackItem,
    variantItems,
    selectedVariantKey
  );
}

interface CompareQuickToggleProps {
  item: CompareQuickToggleItem;
  variantItems?: Readonly<Record<string, CompareQuickToggleItem>>;
  defaultVariantKey?: string;
  size?: 'sm' | 'md';
  className?: string;
  includeWatchlist?: boolean;
  /** Icon plus short label on a neutral chip, for card overlays. */
  compact?: boolean;
}

export default function CompareQuickToggle({
  item,
  variantItems,
  defaultVariantKey = '',
  size = 'sm',
  className = '',
  includeWatchlist = true,
  compact = false,
}: CompareQuickToggleProps) {
  const t = useTranslations('compare');
  const [selected, setSelected] = useState(false);
  const [optimisticEntry, setOptimisticEntry] = useOptimistic<
    { readonly slug: string; readonly value: boolean },
    { readonly slug: string; readonly value: boolean }
  >({ slug: '', value: false }, (_current, next) => next);
  const [, startToggleTransition] = useTransition();
  const [limitAlert, setLimitAlert] = useState(false);
  const limitTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const mountedRef = useRef(true);
  const inFlightSlugsRef = useRef<Set<string>>(new Set());
  const variantKeys = useMemo(
    () => extractVariantItemKeys(variantItems),
    [variantItems]
  );
  const selectedVariantKey = useSelectedVariant(variantKeys, defaultVariantKey);
  const activeItem = resolveActiveCompareToggleItem(
    item,
    variantItems,
    selectedVariantKey
  );
  const safeItem = extractSafeQuickToggleItem(activeItem);
  const safeSlug = safeItem.slug;
  const activeSlugRef = useRef(safeSlug);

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

  useEffect(() => {
    activeSlugRef.current = safeSlug;
    if (limitTimerRef.current !== null) {
      clearTimeout(limitTimerRef.current);
      limitTimerRef.current = null;
    }
    setLimitAlert(false);
    const sync = () => {
      setSelected(readPersistedCompareSelected(safeSlug));
    };
    sync();
    try {
      return subscribeCompareTrayPresence(sync);
    } catch {
      return undefined;
    }
  }, [safeSlug]);

  const activeSelected =
    optimisticEntry.slug === safeSlug ? optimisticEntry.value : selected;

  const handleToggle = (e: React.MouseEvent) => {
    e.preventDefault();
    e.stopPropagation();
    if (!safeSlug || inFlightSlugsRef.current.has(safeSlug)) return;
    inFlightSlugsRef.current.add(safeSlug);
    const targetSlug = safeSlug;
    const targetItem = safeItem;
    const baseSelected = selected;
    const desiredNext = !activeSelected;
    const setOptimisticSelected = (next: boolean) =>
      setOptimisticEntry({ slug: targetSlug, value: next });
    startToggleTransition(async () => {
      try {
        setOptimisticSelected(desiredNext);
        const outcome = await executeCompareQuickToggle({
          item: targetItem,
          safeSlug: targetSlug,
          baseSelected,
          desiredSelected: desiredNext,
        });
        if (!mountedRef.current || activeSlugRef.current !== targetSlug) {
          return;
        }
        const reconciledSelected = readPersistedCompareSelected(targetSlug);
        startToggleTransition(() => {
          setSelected(reconciledSelected);
          if (outcome.rolledBack || reconciledSelected !== desiredNext) {
            setOptimisticSelected(reconciledSelected);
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
        inFlightSlugsRef.current.delete(targetSlug);
      }
    });
  };

  if (compact) {
    const title = limitAlert
      ? t('quickToggleLimitTitle')
      : activeSelected
        ? t('quickToggleRemoveTitle')
        : t('quickToggleAddTitle');
    const {
      visibleLabel: shortLabel,
      ariaLabel,
      ariaPressed,
    } = resolveCompareQuickToggleA11y(t, {
      compact: true,
      selected: activeSelected,
      limitAlert,
      itemName: safeItem.name,
    });
    return (
      <div className={cn('inline-flex items-center gap-[4px]', className)}>
        {includeWatchlist && (
          <WatchlistQuickToggle
            compact
            item={{
              slug: safeItem.slug,
              name: safeItem.name,
              brand: safeItem.brand,
              thumbnail: safeItem.thumbnail,
              min_price: safeItem.min_price,
              currency: safeItem.currency,
              categoryPath: safeItem.categoryPath,
            }}
          />
        )}
        <Button
          type="button"
          variant={activeSelected ? 'outline-primary' : 'outline'}
          size="sm"
          onClick={handleToggle}
          title={title}
          aria-label={ariaLabel}
          aria-pressed={ariaPressed}
          className={cn(
            'rate-chip-btn',
            activeSelected && 'is-active bg-brand-bg dark:bg-brand-bg',
            limitAlert &&
              'is-warning border-status-warn-fg/40 bg-status-warn-bg text-status-warn-fg hover:bg-status-warn-bg hover:text-status-warn-fg'
          )}
        >
          {activeSelected ? (
            <SpriteIcon name="checkLg" aria-hidden="true" />
          ) : (
            <SpriteIcon name="plusLg" aria-hidden="true" />
          )}
          <span>{shortLabel}</span>
        </Button>
      </div>
    );
  }

  const {
    visibleLabel: btnLabel,
    ariaLabel,
    ariaPressed,
  } = resolveCompareQuickToggleA11y(t, {
    compact: false,
    selected: activeSelected,
    limitAlert,
    itemName: safeItem.name,
  });

  return (
    <div className="inline-flex flex-wrap items-center gap-[4px]">
      {includeWatchlist && (
        <WatchlistQuickToggle
          item={{
            slug: safeItem.slug,
            name: safeItem.name,
            brand: safeItem.brand,
            thumbnail: safeItem.thumbnail,
            min_price: safeItem.min_price,
            currency: safeItem.currency,
            categoryPath: safeItem.categoryPath,
          }}
          size={size}
        />
      )}
      <Button
        type="button"
        variant={activeSelected ? 'primary' : 'outline'}
        size={size === 'sm' ? 'sm' : 'default'}
        onClick={handleToggle}
        title={
          limitAlert
            ? t('quickToggleLimitTitle')
            : activeSelected
              ? t('quickToggleRemoveTitle')
              : t('quickToggleAddTitle')
        }
        aria-label={ariaLabel}
        aria-pressed={ariaPressed}
        className={cn(
          limitAlert &&
            'border-status-warn-fg/40 bg-status-warn-bg text-status-warn-fg hover:bg-status-warn-bg hover:text-status-warn-fg',
          className
        )}
      >
        <span>{btnLabel}</span>
      </Button>
    </div>
  );
}
