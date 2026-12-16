'use client';

import {
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type RefObject,
} from 'react';
import { useLocale, useTranslations } from 'next-intl';
import { IntentLink } from '@/components/elementary/IntentLink';
import { ProductUiIcon } from '@/components/product/ProductUiIcon';
import { Button } from '@/components/ui/button';
import { Card } from '@/components/ui/card';
import {
  MIN_WATCHLIST_TARGET_PRICE,
  MIN_WATCHLIST_TARGET_PRICE_PCT,
  computeWatchlistTargetPrice,
  removeWatchlistItem,
  sanitizeWatchlistPrice,
  sanitizeWatchlistSlug,
  sanitizeWatchlistTargetPrice,
  upsertWatchlistItem,
  type WatchlistItem,
} from './watchlist-store';
import {
  cancelWatchlistAlertCloudSync,
  syncWatchlistAlertToCloudIfSignedIn,
} from './watchlist-cloud-sync';
import {
  formatListingPrice,
  formatNumber,
  formatPriceVnd,
  hasListingUnitSuffix,
} from '@/lib/locale-format';
import {
  computeClampedPriceWatchPopoverLeft,
  handlePriceWatchInputKeyDown,
  resolvePriceWatchStep,
  sanitizePriceWatchInput,
  sanitizePriceWatchText,
} from './PriceWatchButton';

const useIsomorphicLayoutEffect =
  typeof window !== 'undefined' ? useLayoutEffect : useEffect;

export interface PriceWatchPopoverProps {
  readonly containerRef: RefObject<HTMLDivElement | null>;
  readonly triggerBtnRef: RefObject<HTMLButtonElement | null>;
  readonly editorId: string;
  readonly targetInputId: string;
  readonly slug: string;
  readonly name: string;
  readonly brand: string;
  readonly categoryPath: string;
  readonly thumbnail: string | null;
  readonly currentMinPrice: number;
  readonly currency: 'VND' | 'PCT';
  readonly priceUnit: string | null;
  readonly watchedItem: WatchlistItem | null;
  readonly initialLeftPx?: number | null;
  readonly onClose: () => void;
}

export default function PriceWatchPopover({
  containerRef,
  triggerBtnRef,
  editorId,
  targetInputId,
  slug,
  name,
  brand,
  categoryPath,
  thumbnail,
  currentMinPrice,
  currency,
  priceUnit,
  watchedItem,
  initialLeftPx = null,
  onClose,
}: PriceWatchPopoverProps) {
  const t = useTranslations('watchlist');
  const locale = useLocale();
  const popoverRef = useRef<HTMLDivElement>(null);

  const safeCategoryPath =
    sanitizePriceWatchText(categoryPath, 256) || '/smartphones';
  const safePriceUnit = sanitizePriceWatchText(priceUnit, 64) || null;
  const resolvedCurrency: 'VND' | 'PCT' =
    currency === 'PCT' || safeCategoryPath === '/bank-savings' ? 'PCT' : 'VND';
  const isPercentCurrency = resolvedCurrency === 'PCT';
  const safeSlug = sanitizeWatchlistSlug(slug);
  const safeName = sanitizePriceWatchText(name, 300);
  const safeBrand = sanitizePriceWatchText(brand, 128);
  const safeThumbnail =
    typeof thumbnail === 'string'
      ? sanitizePriceWatchText(thumbnail, 2_048) || null
      : null;
  const safeCurrentMinPrice = sanitizeWatchlistPrice(
    currentMinPrice,
    resolvedCurrency
  );

  const [targetInput, setTargetInput] = useState<number>(() =>
    watchedItem
      ? sanitizeWatchlistPrice(watchedItem.targetPrice, resolvedCurrency)
      : computeWatchlistTargetPrice(safeCurrentMinPrice, 5, resolvedCurrency)
  );

  const watchedTargetPrice = watchedItem ? watchedItem.targetPrice : null;

  useEffect(() => {
    if (watchedTargetPrice !== null) {
      setTargetInput(
        sanitizeWatchlistPrice(watchedTargetPrice, resolvedCurrency)
      );
    } else if (safeCurrentMinPrice > 0) {
      setTargetInput(
        computeWatchlistTargetPrice(safeCurrentMinPrice, 5, resolvedCurrency)
      );
    }
  }, [watchedTargetPrice, safeCurrentMinPrice, resolvedCurrency]);

  useIsomorphicLayoutEffect(() => {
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
  }, [containerRef]);

  const handleSave = (customTarget: number) => {
    if (!safeSlug) return;
    const cleanTarget = sanitizeWatchlistTargetPrice(
      customTarget,
      safeCurrentMinPrice,
      resolvedCurrency
    );
    try {
      upsertWatchlistItem({
        slug: safeSlug,
        name: safeName,
        brand: safeBrand,
        categoryPath: safeCategoryPath,
        thumbnail: safeThumbnail,
        priceWhenAdded: safeCurrentMinPrice,
        targetPrice: cleanTarget,
        currency: resolvedCurrency,
        addedAt: new Date().toISOString(),
      });
    } catch {
      // Ignore storage errors
    }
    void syncWatchlistAlertToCloudIfSignedIn({
      slug: safeSlug,
      targetPrice: cleanTarget,
      fallbackBasePrice: safeCurrentMinPrice,
      currency: resolvedCurrency,
      categoryPath: safeCategoryPath,
      locale,
    });
    onClose();
    triggerBtnRef.current?.focus();
  };

  const handleRemove = () => {
    if (!safeSlug) return;
    cancelWatchlistAlertCloudSync(safeSlug);
    try {
      removeWatchlistItem(safeSlug);
    } catch {
      // Ignore storage errors
    }
    onClose();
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

  const initialStyle =
    typeof initialLeftPx === 'number' && Number.isFinite(initialLeftPx)
      ? { left: `${initialLeftPx}px`, right: 'auto' }
      : undefined;

  return (
    <Card
      ref={popoverRef}
      id={editorId}
      style={initialStyle}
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
            onClose();
            triggerBtnRef.current?.focus();
          }}
          aria-label={t('closeAria')}
        >
          <ProductUiIcon name="x" size={18} aria-hidden="true" />
        </Button>
      </div>
      <p className="mt-[0px]! mb-[8px]! text-[13px]! leading-[1.4]! text-fg-secondary!">
        {t('currentBestPrice')}{' '}
        <strong className="text-ink-danger">
          {isPercentCurrency ||
          hasListingUnitSuffix(
            resolvedCurrency,
            safeCategoryPath,
            safePriceUnit
          )
            ? formatListingPrice(
                safeCurrentMinPrice,
                resolvedCurrency,
                locale,
                {
                  categorySlug: safeCategoryPath,
                  priceUnit: safePriceUnit,
                }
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
          step={resolvePriceWatchStep(safeCurrentMinPrice, resolvedCurrency)}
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
              closeEditor: onClose,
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
          <IntentLink
            href="/watchlist"
            data-slot="link"
            className="text-[13px] font-medium text-ink-primary no-underline hover:underline"
          >
            {t('viewWatchlistLink')}
          </IntentLink>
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
  );
}
