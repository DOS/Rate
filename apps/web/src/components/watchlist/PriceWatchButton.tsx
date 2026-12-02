'use client';

import { useEffect, useId, useLayoutEffect, useRef, useState } from 'react';
import { useLocale, useTranslations } from 'next-intl';
import { BsX } from 'react-icons/bs';
import { Button } from '@/components/ui/button';
import { Card } from '@/components/ui/card';
import { Link } from '@/lib/navigation';
import { MAX_VALID_VND_PRICE } from '@/lib/rate-domain';
import {
  MIN_WATCHLIST_TARGET_PRICE,
  MIN_WATCHLIST_TARGET_PRICE_PCT,
  computeWatchlistTargetPrice,
  getWatchlist,
  removeWatchlistItem,
  sanitizeWatchlistPrice,
  sanitizeWatchlistSlug,
  sanitizeWatchlistTargetPrice,
  subscribeWatchlist,
  upsertWatchlistItem,
  type WatchlistItem,
} from './watchlist-store';
import {
  formatListingPrice,
  formatNumber,
  formatPriceVnd,
  hasListingUnitSuffix,
  normalizePriceCurrency,
  sanitizeCurrencyPriceValue,
} from '@/lib/locale-format';

export function resolvePriceWatchStep(
  currentMinPrice: unknown,
  currency?: string | null
): number {
  if (normalizePriceCurrency(currency) === 'PCT') {
    return 0.05;
  }
  const safeCurrent = sanitizeWatchlistPrice(currentMinPrice);
  return safeCurrent > 0 && safeCurrent < 2_000_000 ? 10_000 : 100_000;
}

export function sanitizePriceWatchInput(
  rawValue: unknown,
  currentMinPrice: unknown,
  currency?: string | null
): number {
  const resolvedCurrency = normalizePriceCurrency(currency);
  const num = Number(rawValue);
  if (!Number.isFinite(num) || num < 0) {
    return computeWatchlistTargetPrice(
      sanitizeWatchlistPrice(currentMinPrice, resolvedCurrency),
      5,
      resolvedCurrency
    );
  }
  return Math.min(
    MAX_VALID_VND_PRICE,
    sanitizeCurrencyPriceValue(num, resolvedCurrency)
  );
}

export interface PriceWatchKeyEventLike {
  key: string;
  keyCode?: number;
  isComposing?: boolean;
  nativeEvent?: {
    isComposing?: boolean;
    keyCode?: number;
  };
  target?: EventTarget | null;
  composedPath?: () => EventTarget[];
  defaultPrevented?: boolean;
  preventDefault: () => void;
}

function isImeComposingKeyEvent(event: PriceWatchKeyEventLike): boolean {
  return Boolean(
    event.isComposing ||
    event.nativeEvent?.isComposing ||
    event.keyCode === 229 ||
    event.nativeEvent?.keyCode === 229
  );
}

export function handlePriceWatchPopoverEscape(
  event: PriceWatchKeyEventLike,
  actions: {
    closeEditor: () => void;
    focusTrigger: () => void;
  }
): boolean {
  if (event.key !== 'Escape' || event.defaultPrevented) return false;
  event.preventDefault();
  actions.closeEditor();
  actions.focusTrigger();
  return true;
}

export function handlePriceWatchInputKeyDown(
  event: PriceWatchKeyEventLike,
  actions: {
    saveTarget: () => void;
    closeEditor: () => void;
    focusTrigger: () => void;
  }
): 'saved' | 'closed' | null {
  if (event.defaultPrevented) return null;
  if (event.key === 'Enter') {
    if (isImeComposingKeyEvent(event)) return null;
    event.preventDefault();
    actions.saveTarget();
    return 'saved';
  }
  if (handlePriceWatchPopoverEscape(event, actions)) {
    return 'closed';
  }
  return null;
}

export function shouldDismissPriceWatchOnOutsidePress(
  container: { contains: (node: Node) => boolean } | null,
  event: {
    target?: EventTarget | null;
    composedPath?: () => EventTarget[];
  }
): boolean {
  if (!container) return false;
  const path =
    typeof event.composedPath === 'function' ? event.composedPath() : [];
  if (path.length > 0) {
    return !path.includes(container as unknown as EventTarget);
  }
  const target = event.target as Node | null | undefined;
  if (!target) return false;
  return !container.contains(target);
}

export function handleScopedPriceWatchPopoverEscape(
  container: { contains: (node: Node) => boolean } | null,
  event: PriceWatchKeyEventLike,
  actions: {
    closeEditor: () => void;
    focusTrigger: () => void;
  }
): boolean {
  if (!container || shouldDismissPriceWatchOnOutsidePress(container, event)) {
    return false;
  }
  return handlePriceWatchPopoverEscape(event, actions);
}

export const PRICE_WATCH_POPOVER_EDGE_GAP = 8;

export function computeClampedPriceWatchPopoverLeft(params: {
  readonly containerLeft: number;
  readonly containerRight: number;
  readonly popoverWidth: number;
  readonly viewportWidth: number;
  readonly edgeGap?: number;
}): number {
  const edgeGap = params.edgeGap ?? PRICE_WATCH_POPOVER_EDGE_GAP;
  const { containerLeft, containerRight, popoverWidth, viewportWidth } = params;
  if (
    !Number.isFinite(containerLeft) ||
    !Number.isFinite(containerRight) ||
    !Number.isFinite(popoverWidth) ||
    !Number.isFinite(viewportWidth) ||
    viewportWidth <= 0
  ) {
    return 0;
  }
  const maxViewportLeft = Math.max(0, viewportWidth - edgeGap - popoverWidth);
  const minViewportLeft = Math.min(edgeGap, maxViewportLeft);
  const preferredViewportLeft = containerRight - popoverWidth;
  const clampedViewportLeft = Math.min(
    Math.max(preferredViewportLeft, minViewportLeft),
    maxViewportLeft
  );
  return Math.round(clampedViewportLeft - containerLeft);
}

const useIsomorphicLayoutEffect =
  typeof window !== 'undefined' ? useLayoutEffect : useEffect;

interface PriceWatchButtonProps {
  slug: string;
  name: string;
  brand: string;
  categoryPath?: string;
  thumbnail: string | null;
  currentMinPrice: number;
  currency?: 'VND' | 'PCT';
  priceUnit?: string | null;
  size?: 'sm' | 'md';
  /** SSR/unit-test fixture override to render the disclosure open (#1693). */
  defaultOpen?: boolean;
}

export default function PriceWatchButton({
  slug,
  name,
  brand,
  categoryPath = '/smartphones',
  thumbnail,
  currentMinPrice,
  currency,
  priceUnit,
  size = 'md',
  defaultOpen = false,
}: PriceWatchButtonProps) {
  const t = useTranslations('watchlist');
  const locale = useLocale();
  const instanceId = useId();
  const editorId = `${instanceId}-editor`;
  const targetInputId = `${instanceId}-target-input`;
  const containerRef = useRef<HTMLDivElement>(null);
  const triggerBtnRef = useRef<HTMLButtonElement>(null);
  const popoverRef = useRef<HTMLDivElement>(null);
  const resolvedCurrency =
    currency === 'PCT' || categoryPath === '/bank-savings' ? 'PCT' : 'VND';
  const isPercentCurrency = resolvedCurrency === 'PCT';
  const safeSlug = sanitizeWatchlistSlug(slug);
  const safeCurrentMinPrice = sanitizeWatchlistPrice(
    currentMinPrice,
    resolvedCurrency
  );
  const [watchedItem, setWatchedItem] = useState<WatchlistItem | null>(null);
  const [showEditor, setShowEditor] = useState(Boolean(defaultOpen));
  const [targetInput, setTargetInput] = useState<number>(
    computeWatchlistTargetPrice(safeCurrentMinPrice, 5, resolvedCurrency)
  );

  useEffect(() => {
    const sync = () => {
      const found = getWatchlist().find((x) => x.slug === safeSlug) || null;
      setWatchedItem(found);
      if (found) {
        setTargetInput(found.targetPrice);
      } else if (safeCurrentMinPrice > 0) {
        setTargetInput(
          computeWatchlistTargetPrice(safeCurrentMinPrice, 5, resolvedCurrency)
        );
      }
    };
    sync();
    return subscribeWatchlist(sync);
  }, [safeSlug, safeCurrentMinPrice, resolvedCurrency]);

  useEffect(() => {
    if (!showEditor) return;
    const onPointerDown = (event: PointerEvent) => {
      if (shouldDismissPriceWatchOnOutsidePress(containerRef.current, event)) {
        setShowEditor(false);
      }
    };
    const onKeyDown = (event: KeyboardEvent) => {
      handleScopedPriceWatchPopoverEscape(containerRef.current, event, {
        closeEditor: () => setShowEditor(false),
        focusTrigger: () => triggerBtnRef.current?.focus(),
      });
    };
    document.addEventListener('pointerdown', onPointerDown);
    document.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('pointerdown', onPointerDown);
      document.removeEventListener('keydown', onKeyDown);
    };
  }, [showEditor]);

  useIsomorphicLayoutEffect(() => {
    if (!showEditor) return;
    const alignPopover = () => {
      const container = containerRef.current;
      const popover = popoverRef.current;
      if (!container || !popover) return;
      const containerRect = container.getBoundingClientRect();
      const popoverWidth = popover.getBoundingClientRect().width;
      const viewportWidth =
        document.documentElement.clientWidth || window.innerWidth;
      const leftPx = computeClampedPriceWatchPopoverLeft({
        containerLeft: containerRect.left,
        containerRight: containerRect.right,
        popoverWidth,
        viewportWidth,
      });
      popover.style.left = `${leftPx}px`;
      popover.style.right = 'auto';
    };
    alignPopover();
    window.addEventListener('resize', alignPopover);
    return () => {
      window.removeEventListener('resize', alignPopover);
    };
  }, [showEditor]);

  const handleSave = (customTarget: number) => {
    if (!safeSlug) return;
    const cleanTarget = sanitizeWatchlistTargetPrice(
      customTarget,
      safeCurrentMinPrice,
      resolvedCurrency
    );
    upsertWatchlistItem({
      slug: safeSlug,
      name,
      brand,
      categoryPath,
      thumbnail,
      priceWhenAdded: safeCurrentMinPrice,
      targetPrice: cleanTarget,
      currency: resolvedCurrency,
      addedAt: new Date().toISOString(),
    });
    setShowEditor(false);
    triggerBtnRef.current?.focus();
  };

  const handleRemove = () => {
    if (!safeSlug) return;
    removeWatchlistItem(safeSlug);
    setShowEditor(false);
    triggerBtnRef.current?.focus();
  };

  const preset5Pct = computeWatchlistTargetPrice(
    safeCurrentMinPrice,
    5,
    resolvedCurrency
  );
  const preset10Pct = computeWatchlistTargetPrice(
    safeCurrentMinPrice,
    10,
    resolvedCurrency
  );

  return (
    <div ref={containerRef} className="relative inline-block">
      <Button
        ref={triggerBtnRef}
        type="button"
        variant={watchedItem ? 'success' : 'outline-primary'}
        size={size === 'sm' ? 'sm' : 'default'}
        aria-expanded={showEditor}
        aria-controls={editorId}
        onClick={() => setShowEditor((prev) => !prev)}
        title={t('btnTitle')}
      >
        {watchedItem
          ? isPercentCurrency ||
            hasListingUnitSuffix(resolvedCurrency, categoryPath, priceUnit)
            ? t('btnWatchingCurrency', {
                price: formatListingPrice(
                  sanitizeWatchlistPrice(
                    watchedItem.targetPrice,
                    resolvedCurrency
                  ),
                  resolvedCurrency,
                  locale,
                  { categorySlug: categoryPath, priceUnit }
                ),
              })
            : t('btnWatching', {
                price: formatNumber(
                  sanitizeWatchlistPrice(watchedItem.targetPrice),
                  locale
                ),
              })
          : t('btnWatch')}
      </Button>

      {showEditor && (
        <Card
          ref={popoverRef}
          id={editorId}
          className="absolute top-[calc(100%+8px)] left-0 z-[1050] w-[min(310px,calc(100vw-2rem))] p-[16px] shadow-lg"
        >
          <div className="mb-[8px] flex items-center justify-between gap-[8px]">
            <strong className="text-[13px] font-semibold text-fg-primary">
              {t('editorTitle')}
            </strong>
            <Button
              type="button"
              variant="ghost"
              size="icon"
              className="h-7 w-7 text-fg-secondary hover:text-fg-primary"
              onClick={() => {
                setShowEditor(false);
                triggerBtnRef.current?.focus();
              }}
              aria-label={t('closeAria')}
            >
              <BsX size={18} aria-hidden="true" />
            </Button>
          </div>
          <p className="mt-[0px]! mb-[8px]! text-[13px]! leading-[1.4]! text-fg-secondary!">
            {t('currentBestPrice')}{' '}
            <strong className="text-ink-danger">
              {isPercentCurrency ||
              hasListingUnitSuffix(resolvedCurrency, categoryPath, priceUnit)
                ? formatListingPrice(
                    safeCurrentMinPrice,
                    resolvedCurrency,
                    locale,
                    { categorySlug: categoryPath, priceUnit }
                  )
                : formatPriceVnd(safeCurrentMinPrice, locale)}
            </strong>
          </p>

          {!isPercentCurrency && (
            <div className="mb-[8px] flex flex-wrap gap-[4px]">
              <Button
                type="button"
                variant="outline"
                size="sm"
                wrap
                onClick={() => setTargetInput(preset5Pct)}
                className="flex-1"
              >
                {t('preset5Pct', { price: formatNumber(preset5Pct, locale) })}
              </Button>
              <Button
                type="button"
                variant="outline"
                size="sm"
                wrap
                onClick={() => setTargetInput(preset10Pct)}
                className="flex-1"
              >
                {t('preset10Pct', {
                  price: formatNumber(preset10Pct, locale),
                })}
              </Button>
            </div>
          )}

          <div className="mb-[8px] flex items-stretch overflow-hidden rounded-[var(--rate-radius-btn)] border-[1px] border-solid border-[var(--rate-input-border)] bg-surface focus-within:outline-2 focus-within:outline-offset-1 focus-within:outline-focus-ring">
            <label
              htmlFor={targetInputId}
              className="mb-[0px]! flex shrink-0 items-center border-r-[1px] border-solid border-border-subtle bg-elevated px-[10px] text-[13px] font-medium text-fg-secondary"
            >
              {t('targetInputLabel')}
            </label>
            <input
              id={targetInputId}
              type="number"
              step={resolvePriceWatchStep(
                safeCurrentMinPrice,
                resolvedCurrency
              )}
              min={
                isPercentCurrency
                  ? MIN_WATCHLIST_TARGET_PRICE_PCT
                  : MIN_WATCHLIST_TARGET_PRICE
              }
              value={targetInput}
              onChange={(e) =>
                setTargetInput(
                  sanitizePriceWatchInput(
                    e.target.value,
                    safeCurrentMinPrice,
                    resolvedCurrency
                  )
                )
              }
              onKeyDown={(e) => {
                handlePriceWatchInputKeyDown(e, {
                  saveTarget: () => handleSave(targetInput),
                  closeEditor: () => setShowEditor(false),
                  focusTrigger: () => triggerBtnRef.current?.focus(),
                });
              }}
              className="h-9 w-full min-w-0 bg-surface px-[10px] text-[13px] font-semibold text-fg-primary focus:outline-none"
            />
          </div>

          <div className="mt-[8px] flex flex-wrap items-center justify-between gap-[8px]">
            {watchedItem ? (
              <Button
                type="button"
                variant="outline-primary"
                size="sm"
                wrap
                onClick={handleRemove}
              >
                {t('unwatchBtn')}
              </Button>
            ) : (
              <Link
                href="/watchlist"
                data-slot="link"
                className="text-[13px] font-medium text-ink-primary no-underline hover:underline"
              >
                {t('viewWatchlistLink')}
              </Link>
            )}
            <Button
              type="button"
              variant="primary"
              size="sm"
              wrap
              onClick={() => handleSave(targetInput)}
              className="ml-auto"
            >
              {t('saveTargetBtn')}
            </Button>
          </div>
        </Card>
      )}
    </div>
  );
}
