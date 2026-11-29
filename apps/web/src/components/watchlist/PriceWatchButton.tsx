'use client';

import { useEffect, useId, useLayoutEffect, useRef, useState } from 'react';
import { useLocale, useTranslations } from 'next-intl';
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
    <div ref={containerRef} className="position-relative d-inline-block">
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
          className="position-absolute p-3 shadow-lg"
          style={{
            zIndex: 1050,
            top: 'calc(100% + 8px)',
            left: 0,
            width: 'min(310px, calc(100vw - 2rem))',
          }}
        >
          <div className="d-flex justify-content-between align-items-center mb-2">
            <strong className="small">{t('editorTitle')}</strong>
            <button
              type="button"
              className="btn-close small"
              style={{ fontSize: '0.65rem' }}
              onClick={() => {
                setShowEditor(false);
                triggerBtnRef.current?.focus();
              }}
              aria-label={t('closeAria')}
            />
          </div>
          <p className="text-muted mb-2" style={{ fontSize: '0.8125rem' }}>
            {t('currentBestPrice')}{' '}
            <strong className="text-danger">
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
            <div className="d-flex mb-2 flex-wrap gap-1">
              <Button
                type="button"
                variant="outline"
                size="sm"
                wrap
                onClick={() => setTargetInput(preset5Pct)}
                className="flex-fill"
              >
                {t('preset5Pct', { price: formatNumber(preset5Pct, locale) })}
              </Button>
              <Button
                type="button"
                variant="outline"
                size="sm"
                wrap
                onClick={() => setTargetInput(preset10Pct)}
                className="flex-fill"
              >
                {t('preset10Pct', {
                  price: formatNumber(preset10Pct, locale),
                })}
              </Button>
            </div>
          )}

          <div className="input-group input-group-sm mb-2">
            <label htmlFor={targetInputId} className="input-group-text">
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
              className="form-control fw-semibold"
            />
          </div>

          <div className="d-flex justify-content-between align-items-center mt-2 flex-wrap gap-2">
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
                className="small text-primary text-decoration-none"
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
              className="ms-auto"
            >
              {t('saveTargetBtn')}
            </Button>
          </div>
        </Card>
      )}
    </div>
  );
}
