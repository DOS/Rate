'use client';

import React, { useEffect, useState } from 'react';
import { useLocale, useTranslations } from 'next-intl';
import { SpriteIcon } from '@/components/elementary/IconSprite';
import {
  computeWatchlistTargetPrice,
  getWatchlist,
  removeWatchlistItem,
  sanitizeWatchlistPrice,
  sanitizeWatchlistSlug,
  subscribeWatchlist,
  upsertWatchlistItem,
} from './watchlist-store';
import {
  cancelWatchlistAlertCloudSync,
  syncWatchlistAlertToCloudIfSignedIn,
} from './watchlist-cloud-sync';
import { Button } from '@/components/ui/button';
import { resolveListingPriceCurrency } from '@/lib/rate-domain-shell';
import { cn } from '@/lib/utils';
import { readSafeOwnProp, sanitizeInlineText } from '@/lib/client-guards';

const cleanQuickToggleText = (value: unknown, maxLen = 300): string =>
  sanitizeInlineText(value, maxLen, true);

export function normalizeQuickWatchlistSlug(value: unknown): string {
  return sanitizeWatchlistSlug(value);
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
  const locale = useLocale();
  const [watched, setWatched] = useState(false);
  const safeSlug = normalizeQuickWatchlistSlug(readSafeOwnProp(item, 'slug'));
  const safeName = cleanQuickToggleText(readSafeOwnProp(item, 'name'));

  useEffect(() => {
    const sync = () => {
      if (!safeSlug) {
        setWatched(false);
        return;
      }
      try {
        const list = getWatchlist();
        setWatched(
          Array.isArray(list) && list.some((x) => x && x.slug === safeSlug)
        );
      } catch {
        setWatched(false);
      }
    };
    sync();
    return subscribeWatchlist(sync);
  }, [safeSlug]);

  const handleToggle = (e: React.MouseEvent) => {
    e.preventDefault();
    e.stopPropagation();
    if (!safeSlug) return;

    if (watched) {
      cancelWatchlistAlertCloudSync(safeSlug);
      try {
        removeWatchlistItem(safeSlug);
      } catch {
        // Ignore storage errors
      }
      return;
    }

    const rawCategoryPath = cleanQuickToggleText(
      readSafeOwnProp(item, 'categoryPath'),
      256
    );
    const rawCurrency = cleanQuickToggleText(
      readSafeOwnProp(item, 'currency'),
      16
    );
    const resolvedCurrency = resolveListingPriceCurrency({
      categorySlug: rawCategoryPath
        ? rawCategoryPath.replace(/^\/+/, '').split('/')[0]
        : undefined,
      currency:
        rawCurrency === 'PCT' || rawCurrency === 'VND'
          ? rawCurrency
          : undefined,
    });
    const basePrice = sanitizeWatchlistPrice(
      readSafeOwnProp(item, 'min_price'),
      resolvedCurrency
    );
    const defaultTarget = computeWatchlistTargetPrice(
      basePrice,
      5,
      resolvedCurrency
    );
    const rawThumbnail = readSafeOwnProp(item, 'thumbnail');

    try {
      upsertWatchlistItem({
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
      });
    } catch {
      // Ignore storage errors
    }
    void syncWatchlistAlertToCloudIfSignedIn({
      slug: safeSlug,
      targetPrice: defaultTarget,
      fallbackBasePrice: basePrice,
      currency: resolvedCurrency,
      categoryPath: rawCategoryPath || '/smartphones',
      locale,
    });
  };

  if (compact) {
    const {
      visibleLabel: shortLabel,
      ariaLabel,
      ariaPressed,
    } = resolveWatchlistQuickToggleA11y(t, {
      compact: true,
      watched,
      itemName: safeName,
    });
    return (
      <Button
        type="button"
        variant={watched ? 'outline-primary' : 'outline'}
        size="sm"
        onClick={handleToggle}
        title={
          watched
            ? t('quickToggleTitleWatched')
            : t('quickToggleTitleUnwatched')
        }
        aria-label={ariaLabel}
        aria-pressed={ariaPressed}
        className={cn(
          'rate-chip-btn',
          watched && 'is-active bg-brand-bg dark:bg-brand-bg',
          className
        )}
      >
        {watched ? (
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
    watched,
    itemName: safeName,
  });

  return (
    <Button
      type="button"
      variant={watched ? 'success' : 'outline'}
      size={size === 'sm' ? 'sm' : 'default'}
      onClick={handleToggle}
      title={
        watched ? t('quickToggleTitleWatched') : t('quickToggleTitleUnwatched')
      }
      aria-label={ariaLabel}
      aria-pressed={ariaPressed}
      className={className}
    >
      <span>{btnLabel}</span>
    </Button>
  );
}
