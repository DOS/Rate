'use client';

import React, {
  useEffect,
  useOptimistic,
  useRef,
  useState,
  useTransition,
} from 'react';
import { useTranslations } from 'next-intl';
import { SpriteIcon } from '@/components/elementary/IconSprite';
import {
  hasWatchlistSlug,
  sanitizeWatchlistPresenceSlug,
  subscribeWatchlistPresence,
} from './watchlist-presence';
import { Button } from '@/components/ui/button';
import { listingCurrencyForCategory } from '@/lib/listing-price-currency';
import { cn } from '@/lib/utils';
import {
  createRetryableModuleLoader,
  readSafeOwnProp,
  sanitizeInlineText,
} from '@/lib/client-guards';

type WatchlistStoreModule = typeof import('./watchlist-store');

const loadWatchlistStoreModule = createRetryableModuleLoader(
  () => import('./watchlist-store')
);

const cleanQuickToggleText = (value: unknown, maxLen = 300): string =>
  sanitizeInlineText(value, maxLen, true);

export function normalizeQuickWatchlistSlug(value: unknown): string {
  return sanitizeWatchlistPresenceSlug(value);
}

export function readPersistedWatchlistWatched(slug: string): boolean {
  return hasWatchlistSlug(slug);
}

export function resolveOptimisticWatchlistOutcome(
  currentWatched: boolean,
  desiredWatched: boolean,
  persistedHasSlug: boolean | null
): {
  nextWatched: boolean;
  rolledBack: boolean;
} {
  const safeCurrent = Boolean(currentWatched);
  const safeDesired = Boolean(desiredWatched);
  if (typeof persistedHasSlug !== 'boolean') {
    return {
      nextWatched: safeCurrent,
      rolledBack: true,
    };
  }
  return {
    nextWatched: persistedHasSlug,
    rolledBack: persistedHasSlug !== safeDesired,
  };
}

export async function executeWatchlistQuickToggle(options: {
  readonly item: unknown;
  readonly safeSlug: string;
  readonly safeName: string;
  readonly baseWatched: boolean;
  readonly currentlyWatched?: boolean;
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
}): Promise<{
  nextWatched: boolean;
  rolledBack: boolean;
}> {
  const loadStore = options.loadStore ?? loadWatchlistStoreModule;
  const readPersisted = options.readPersisted ?? readPersistedWatchlistWatched;
  const { item, safeSlug, safeName, baseWatched, desiredWatched } = options;

  let persistedHasSlug: boolean | null = null;
  try {
    const store = await loadStore();
    const currentList = store.getWatchlist();
    const liveHasSlug =
      Array.isArray(currentList) &&
      currentList.some((x) => x && x.slug === safeSlug);

    if (!desiredWatched) {
      if (liveHasSlug) {
        store.removeWatchlistItem(safeSlug);
        const stored = store.getWatchlist();
        persistedHasSlug =
          Array.isArray(stored) && stored.some((x) => x && x.slug === safeSlug);
      } else {
        persistedHasSlug = false;
      }
    } else if (liveHasSlug) {
      // Skip upsert when another tab already saved this slug during chunk load
      // so any custom target price is preserved instead of overwritten.
      persistedHasSlug = true;
    } else {
      const rawCategoryPath = cleanQuickToggleText(
        readSafeOwnProp(item, 'categoryPath'),
        256
      );
      const rawCurrency = cleanQuickToggleText(
        readSafeOwnProp(item, 'currency'),
        16
      );
      const resolvedCurrency =
        rawCurrency === 'PCT' || rawCurrency === 'VND'
          ? rawCurrency
          : listingCurrencyForCategory(
              rawCategoryPath
                ? rawCategoryPath.replace(/^\/+/, '').split('/')[0]
                : undefined
            );
      const basePrice = store.sanitizeWatchlistPrice(
        readSafeOwnProp(item, 'min_price'),
        resolvedCurrency
      );
      const defaultTarget = store.computeWatchlistTargetPrice(
        basePrice,
        5,
        resolvedCurrency
      );
      const rawThumbnail = readSafeOwnProp(item, 'thumbnail');
      const rawOrigin =
        readSafeOwnProp(item, 'expertScoreOrigin') ??
        readSafeOwnProp(item, 'expert_score_origin');
      const safeOrigin =
        rawOrigin === 'external_expert' ||
        rawOrigin === 'automated_benchmark' ||
        rawOrigin === 'mixed'
          ? rawOrigin
          : undefined;

      store.upsertWatchlistItem({
        slug: safeSlug,
        name: safeName,
        brand: cleanQuickToggleText(readSafeOwnProp(item, 'brand'), 128),
        categoryPath: rawCategoryPath || '/smartphones',
        currency: resolvedCurrency,
        thumbnail:
          typeof rawThumbnail === 'string'
            ? cleanQuickToggleText(rawThumbnail, 2_048) || null
            : null,
        priceWhenAdded: basePrice,
        targetPrice: defaultTarget,
        addedAt: new Date().toISOString(),
        ...(safeOrigin ? { expertScoreOrigin: safeOrigin } : {}),
      });
      const stored = store.getWatchlist();
      persistedHasSlug =
        Array.isArray(stored) && stored.some((x) => x && x.slug === safeSlug);
    }
  } catch {
    persistedHasSlug = null;
  }

  const fallbackWatched =
    persistedHasSlug === null ? readPersisted(safeSlug) : baseWatched;
  return resolveOptimisticWatchlistOutcome(
    fallbackWatched,
    desiredWatched,
    persistedHasSlug
  );
}

export type WatchlistQuickToggleTranslate = (
  key:
    | 'quickToggleShortWatched'
    | 'quickToggleShortUnwatched'
    | 'quickToggleBtnWatched'
    | 'quickToggleBtnUnwatched'
) => string;

// Keep the active visible label inside aria-label without parentheses so
// axe-core 4.14 label-content-name-mismatch passes WCAG 2.5.3 (DOS/Rate#1666).
export function formatWatchlistQuickToggleAriaLabel(
  visibleLabel: string,
  itemName: unknown
): string {
  const label = cleanQuickToggleText(visibleLabel);
  const name = cleanQuickToggleText(itemName);
  if (!name) return label;
  if (!label) return name;
  return `${label}: ${name}`;
}

export function resolveWatchlistQuickToggleA11y(
  t: WatchlistQuickToggleTranslate,
  options: {
    compact?: boolean;
    watched: boolean;
    itemName: unknown;
  }
): {
  visibleLabel: string;
  ariaLabel: string;
  ariaPressed: boolean;
} {
  let compact = false;
  let watched = false;
  let itemName: unknown = '';
  try {
    if (options && typeof options === 'object') {
      compact = Boolean(options.compact);
      watched = Boolean(options.watched);
      itemName = options.itemName;
    }
  } catch {
    // Guard against throwing getters or revoked proxies
  }
  const key = compact
    ? watched
      ? 'quickToggleShortWatched'
      : 'quickToggleShortUnwatched'
    : watched
      ? 'quickToggleBtnWatched'
      : 'quickToggleBtnUnwatched';
  let visibleLabel = '';
  try {
    visibleLabel = typeof t === 'function' ? cleanQuickToggleText(t(key)) : '';
  } catch {
    visibleLabel = '';
  }
  return {
    visibleLabel,
    ariaLabel: formatWatchlistQuickToggleAriaLabel(visibleLabel, itemName),
    ariaPressed: watched,
  };
}

interface WatchlistQuickItem {
  slug: string;
  name: string;
  brand: string;
  thumbnail: string | null;
  min_price: number;
  currency?: 'VND' | 'PCT';
  categoryPath?: string;
}

interface WatchlistQuickToggleProps {
  item: WatchlistQuickItem;
  size?: 'sm' | 'md';
  className?: string;
  /** Icon plus short label on a neutral chip, for card overlays. */
  compact?: boolean;
}

export default function WatchlistQuickToggle({
  item,
  size = 'sm',
  className = '',
  compact = false,
}: WatchlistQuickToggleProps) {
  const t = useTranslations('watchlist');
  const [watched, setWatched] = useState(false);
  const [optimisticEntry, setOptimisticEntry] = useOptimistic<
    { readonly slug: string; readonly value: boolean },
    { readonly slug: string; readonly value: boolean }
  >({ slug: '', value: false }, (_current, next) => next);
  const [, startWatchTransition] = useTransition();
  const safeSlug = normalizeQuickWatchlistSlug(readSafeOwnProp(item, 'slug'));
  const safeName = cleanQuickToggleText(readSafeOwnProp(item, 'name'));
  const mountedRef = useRef(true);
  const inFlightSlugsRef = useRef<Set<string>>(new Set());
  const activeSlugRef = useRef(safeSlug);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    activeSlugRef.current = safeSlug;
    const sync = () => {
      setWatched(readPersistedWatchlistWatched(safeSlug));
    };
    sync();
    try {
      return subscribeWatchlistPresence(sync);
    } catch {
      return undefined;
    }
  }, [safeSlug]);

  const activeWatched =
    optimisticEntry.slug === safeSlug ? optimisticEntry.value : watched;

  const handleToggle = (e: React.MouseEvent) => {
    e.preventDefault();
    e.stopPropagation();
    if (!safeSlug || inFlightSlugsRef.current.has(safeSlug)) return;

    inFlightSlugsRef.current.add(safeSlug);
    const targetSlug = safeSlug;
    const targetName = safeName;
    const targetItem = item;
    const baseWatched = watched;
    const currentlyWatched = activeWatched;
    const desiredWatched = !currentlyWatched;
    const setOptimisticWatched = (next: boolean) =>
      setOptimisticEntry({ slug: targetSlug, value: next });

    startWatchTransition(async () => {
      try {
        setOptimisticWatched(desiredWatched);
        const outcome = await executeWatchlistQuickToggle({
          item: targetItem,
          safeSlug: targetSlug,
          safeName: targetName,
          baseWatched,
          currentlyWatched,
          desiredWatched,
        });
        if (!mountedRef.current || activeSlugRef.current !== targetSlug) {
          return;
        }
        const reconciledWatched = readPersistedWatchlistWatched(targetSlug);
        startWatchTransition(() => {
          setWatched(reconciledWatched);
          if (outcome.rolledBack || reconciledWatched !== desiredWatched) {
            setOptimisticWatched(reconciledWatched);
          }
        });
      } finally {
        inFlightSlugsRef.current.delete(targetSlug);
      }
    });
  };

  if (compact) {
    const {
      visibleLabel: shortLabel,
      ariaLabel,
      ariaPressed,
    } = resolveWatchlistQuickToggleA11y(t, {
      compact: true,
      watched: activeWatched,
      itemName: safeName,
    });
    return (
      <Button
        type="button"
        variant={activeWatched ? 'outline-primary' : 'outline'}
        size="sm"
        onClick={handleToggle}
        title={
          activeWatched
            ? t('quickToggleTitleWatched')
            : t('quickToggleTitleUnwatched')
        }
        aria-label={ariaLabel}
        aria-pressed={ariaPressed}
        className={cn(
          'rate-chip-btn',
          activeWatched && 'is-active bg-brand-bg dark:bg-brand-bg',
          className
        )}
      >
        {activeWatched ? (
          <SpriteIcon name="bellFill" aria-hidden="true" />
        ) : (
          <SpriteIcon name="bell" aria-hidden="true" />
        )}
        <span>{shortLabel}</span>
      </Button>
    );
  }

  const {
    visibleLabel: btnLabel,
    ariaLabel,
    ariaPressed,
  } = resolveWatchlistQuickToggleA11y(t, {
    compact: false,
    watched: activeWatched,
    itemName: safeName,
  });

  return (
    <Button
      type="button"
      variant={activeWatched ? 'success' : 'outline'}
      size={size === 'sm' ? 'sm' : 'default'}
      onClick={handleToggle}
      title={
        activeWatched
          ? t('quickToggleTitleWatched')
          : t('quickToggleTitleUnwatched')
      }
      aria-label={ariaLabel}
      aria-pressed={ariaPressed}
      className={className}
    >
      <span>{btnLabel}</span>
    </Button>
  );
}
