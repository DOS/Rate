'use client';

import React, { useEffect, useRef, useState } from 'react';
import { useTranslations } from 'next-intl';
import { SpriteIcon } from '@/components/elementary/IconSprite';
import {
  type CompareTrayItem,
  getCompareTray,
  sanitizeTraySlug,
  subscribeCompareTray,
  toggleCompareTrayItem,
} from './compare-tray';
import { Button } from '@/components/ui/button';
import { cn } from '@/lib/utils';
import WatchlistQuickToggle from '@/components/watchlist/WatchlistQuickToggle';

const LONE_SURROGATE_RE =
  /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g;
const PROTO_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const MAX_ARIA_SEGMENT_LEN = 200;
const MAX_RAW_ARIA_LEN = 4_096;

function sliceUtf16Safe(value: string, maxLen: number): string {
  if (value.length <= maxLen) return value;
  let end = maxLen;
  const code = value.charCodeAt(end - 1);
  if (code >= 0xd800 && code <= 0xdbff) end -= 1;
  return end > 0 ? value.slice(0, end) : '';
}

function safeOwnProp(obj: unknown, key: string): unknown {
  if (!obj || typeof obj !== 'object' || PROTO_KEYS.has(key.toLowerCase())) {
    return undefined;
  }
  try {
    if (Array.isArray(obj) || !Object.hasOwn(obj, key)) return undefined;
    return (obj as Record<string, unknown>)[key];
  } catch {
    return undefined;
  }
}

export function extractSafeQuickToggleItem(
  item: unknown
): CompareTrayItem & { categoryPath?: string } {
  const rawSlug = safeOwnProp(item, 'slug');
  const rawName = safeOwnProp(item, 'name');
  const rawBrand = safeOwnProp(item, 'brand');
  const rawThumb = safeOwnProp(item, 'thumbnail');
  const rawPrice = safeOwnProp(item, 'min_price');
  const rawCurrency = safeOwnProp(item, 'currency');
  const rawCatSlug = safeOwnProp(item, 'categorySlug');
  const rawCatPath = safeOwnProp(item, 'categoryPath');
  const slug = sanitizeTraySlug(rawSlug);
  const minPrice =
    typeof rawPrice === 'number' && Number.isFinite(rawPrice) && rawPrice > 0
      ? Object.is(rawPrice, -0)
        ? 0
        : rawPrice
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
  return sanitizeTraySlug(value);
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

function sanitizeAriaSegment(
  value: unknown,
  maxLen = MAX_ARIA_SEGMENT_LEN
): string {
  if (typeof value !== 'string') return '';
  const bounded =
    value.length > MAX_RAW_ARIA_LEN
      ? sliceUtf16Safe(value, MAX_RAW_ARIA_LEN)
      : value;
  // Strip lone UTF-16 surrogates BEFORE control chars so \uD800\u0000\uDC00
  // never coalesces into a surrogate pair.
  const cleaned = bounded
    .replace(LONE_SURROGATE_RE, '')
    .replace(/[\r\n\t]+/g, ' ')
    .replace(/\p{Cc}+/gu, '')
    .replace(/\s+/g, ' ')
    .trim();
  return sliceUtf16Safe(cleaned, maxLen);
}

// Keep the active visible label inside aria-label without parentheses so
// axe-core 4.14 label-content-name-mismatch passes WCAG 2.5.3 (DOS/Rate#1666).
export function formatCompareQuickToggleAriaLabel(
  visibleLabel: string,
  itemName: unknown
): string {
  const label = sanitizeAriaSegment(visibleLabel);
  const name = sanitizeAriaSegment(itemName);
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

interface CompareQuickToggleProps {
  item: CompareTrayItem & { categoryPath?: string };
  size?: 'sm' | 'md';
  className?: string;
  includeWatchlist?: boolean;
  /** Icon plus short label on a neutral chip, for card overlays. */
  compact?: boolean;
}

export default function CompareQuickToggle({
  item,
  size = 'sm',
  className = '',
  includeWatchlist = true,
  compact = false,
}: CompareQuickToggleProps) {
  const t = useTranslations('compare');
  const [selected, setSelected] = useState(false);
  const [limitAlert, setLimitAlert] = useState(false);
  const limitTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const safeItem = extractSafeQuickToggleItem(item);
  const safeSlug = safeItem.slug;

  useEffect(() => {
    return () => {
      if (limitTimerRef.current !== null) {
        clearTimeout(limitTimerRef.current);
        limitTimerRef.current = null;
      }
    };
  }, []);

  useEffect(() => {
    const sync = () => {
      if (!safeSlug) {
        setSelected(false);
        return;
      }
      try {
        const tray = getCompareTray();
        setSelected(
          Array.isArray(tray) &&
            tray.some((x) => safeOwnProp(x, 'slug') === safeSlug)
        );
      } catch {
        setSelected(false);
      }
    };
    sync();
    try {
      return subscribeCompareTray(sync);
    } catch {
      return undefined;
    }
  }, [safeSlug]);

  const handleToggle = (e: React.MouseEvent) => {
    e.preventDefault();
    e.stopPropagation();
    if (!safeSlug) return;
    let res: ReturnType<typeof toggleCompareTrayItem>;
    try {
      res = toggleCompareTrayItem(safeItem);
    } catch {
      return;
    }
    if (res.limitReached) {
      setLimitAlert(true);
      if (limitTimerRef.current !== null) {
        clearTimeout(limitTimerRef.current);
      }
      limitTimerRef.current = setTimeout(() => {
        limitTimerRef.current = null;
        setLimitAlert(false);
      }, 2200);
    }
  };

  if (compact) {
    const title = limitAlert
      ? t('quickToggleLimitTitle')
      : selected
        ? t('quickToggleRemoveTitle')
        : t('quickToggleAddTitle');
    const {
      visibleLabel: shortLabel,
      ariaLabel,
      ariaPressed,
    } = resolveCompareQuickToggleA11y(t, {
      compact: true,
      selected,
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
          variant={selected ? 'outline-primary' : 'outline'}
          size="sm"
          onClick={handleToggle}
          title={title}
          aria-label={ariaLabel}
          aria-pressed={ariaPressed}
          className={cn(
            'rate-chip-btn',
            selected && 'is-active bg-brand-bg dark:bg-brand-bg',
            limitAlert &&
              'is-warning border-status-warn-fg/40 bg-status-warn-bg text-status-warn-fg hover:bg-status-warn-bg hover:text-status-warn-fg'
          )}
        >
          {selected ? (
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
    selected,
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
        variant={selected ? 'primary' : 'outline'}
        size={size === 'sm' ? 'sm' : 'default'}
        onClick={handleToggle}
        title={
          limitAlert
            ? t('quickToggleLimitTitle')
            : selected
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
