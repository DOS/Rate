'use client';

import {
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type CSSProperties,
  type RefObject,
} from 'react';
import { useLocale, useTranslations } from 'next-intl';
import { IntentLink } from '@/components/elementary/IntentLink';
import { ProductUiIcon } from '@/components/product/ProductUiIcon';
import { Button } from '@/components/ui/button';
import { Card } from '@/components/ui/card';
import {
  CONTROL_CHARS_RE,
  isPlainRecord,
  normalizeZero,
  readSafeOwnProp,
  sliceUtf16Safe,
  stripLoneSurrogates,
} from '@/lib/client-guards';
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

export const MAX_PRICE_WATCH_POPOVER_OFFSET_PX = 16_384;
export const MAX_PRICE_WATCH_DOM_ID_LENGTH = 128;

const PASSIVE_RESIZE_OPTIONS: Readonly<AddEventListenerOptions> = Object.freeze(
  { passive: true }
);

export interface PriceWatchRectLike {
  readonly left?: number;
  readonly right?: number;
  readonly width?: number;
}

export interface PriceWatchStyleLike {
  left?: string;
  right?: string;
}

export interface PriceWatchMeasureElementLike {
  readonly getBoundingClientRect?: () => PriceWatchRectLike;
  readonly style?: PriceWatchStyleLike | null;
}

export interface PriceWatchDocumentLike {
  readonly documentElement?: {
    readonly clientWidth?: number;
  } | null;
}

export interface PriceWatchWindowLike {
  readonly innerWidth?: number;
  readonly addEventListener?: (
    type: string,
    listener: EventListenerOrEventListenerObject,
    options?: AddEventListenerOptions | boolean
  ) => void;
  readonly removeEventListener?: (
    type: string,
    listener: EventListenerOrEventListenerObject,
    options?: EventListenerOptions | boolean
  ) => void;
}

export interface PriceWatchFocusableLike {
  readonly focus?: () => void;
}

export interface PriceWatchRefLike<T> {
  readonly current?: T | null;
}

export function sanitizePriceWatchDomId(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const bounded = sliceUtf16Safe(raw, MAX_PRICE_WATCH_DOM_ID_LENGTH * 4);
  const cleaned = stripLoneSurrogates(bounded)
    .replace(CONTROL_CHARS_RE, '')
    .replace(/\s+/g, '')
    .trim();
  const capped = sliceUtf16Safe(cleaned, MAX_PRICE_WATCH_DOM_ID_LENGTH);
  return capped.length > 0 ? capped : undefined;
}

export function normalizePriceWatchOffsetPx(value: unknown): number | null {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    return null;
  }
  const clamped = Math.max(
    -MAX_PRICE_WATCH_POPOVER_OFFSET_PX,
    Math.min(MAX_PRICE_WATCH_POPOVER_OFFSET_PX, value)
  );
  return normalizeZero(Math.round(clamped));
}

export function buildPriceWatchInitialStyle(
  initialLeftPx: unknown
): CSSProperties | undefined {
  const safeLeft = normalizePriceWatchOffsetPx(initialLeftPx);
  return safeLeft !== null
    ? { left: `${safeLeft}px`, right: 'auto' }
    : undefined;
}

export function readWatchedItemTargetPrice(
  watchedItem: unknown,
  currency: 'VND' | 'PCT' = 'VND'
): number | null {
  if (!isPlainRecord(watchedItem)) {
    return null;
  }
  const rawTargetPrice = readSafeOwnProp(watchedItem, 'targetPrice');
  if (rawTargetPrice === undefined || rawTargetPrice === null) {
    return null;
  }
  return sanitizeWatchlistPrice(rawTargetPrice, currency);
}

export function invokeSafePriceWatchClose(onClose: unknown): boolean {
  if (typeof onClose !== 'function') {
    return false;
  }
  try {
    (onClose as () => void)();
    return true;
  } catch {
    return false;
  }
}

export function focusSafePriceWatchTrigger(triggerBtnRef: unknown): boolean {
  if (
    triggerBtnRef === null ||
    triggerBtnRef === undefined ||
    (typeof triggerBtnRef !== 'object' && typeof triggerBtnRef !== 'function')
  ) {
    return false;
  }
  let el: unknown;
  try {
    el = (triggerBtnRef as PriceWatchRefLike<unknown>).current;
  } catch {
    return false;
  }
  if (
    el === null ||
    el === undefined ||
    (typeof el !== 'object' && typeof el !== 'function')
  ) {
    return false;
  }
  try {
    const focus = (el as PriceWatchFocusableLike).focus;
    if (typeof focus !== 'function') {
      return false;
    }
    focus.call(el);
    return true;
  } catch {
    return false;
  }
}

function readSafeRefCurrent(ref: unknown): unknown {
  if (
    ref === null ||
    ref === undefined ||
    (typeof ref !== 'object' && typeof ref !== 'function')
  ) {
    return null;
  }
  try {
    return (ref as PriceWatchRefLike<unknown>).current ?? null;
  } catch {
    return null;
  }
}

export function alignPriceWatchPopover(params: {
  readonly containerRef: unknown;
  readonly popoverRef: unknown;
  readonly doc?: PriceWatchDocumentLike | null;
  readonly win?: PriceWatchWindowLike | null;
}): number | null {
  let containerRef: unknown;
  let popoverRef: unknown;
  let doc: PriceWatchDocumentLike | null | undefined;
  let win: PriceWatchWindowLike | null | undefined;
  try {
    if (!params || typeof params !== 'object') {
      return null;
    }
    containerRef = params.containerRef;
    popoverRef = params.popoverRef;
    doc = params.doc;
    win = params.win;
  } catch {
    return null;
  }

  const container = readSafeRefCurrent(containerRef);
  const popover = readSafeRefCurrent(popoverRef);
  if (
    !container ||
    !popover ||
    (typeof container !== 'object' && typeof container !== 'function') ||
    (typeof popover !== 'object' && typeof popover !== 'function')
  ) {
    return null;
  }

  let containerLeft: number;
  let containerRight: number;
  try {
    const getRect = (container as PriceWatchMeasureElementLike)
      .getBoundingClientRect;
    if (typeof getRect !== 'function') {
      return null;
    }
    const containerRect = getRect.call(container);
    if (!containerRect || typeof containerRect !== 'object') {
      return null;
    }
    const rawLeft = containerRect.left;
    const rawRight = containerRect.right;
    if (
      typeof rawLeft !== 'number' ||
      !Number.isFinite(rawLeft) ||
      typeof rawRight !== 'number' ||
      !Number.isFinite(rawRight)
    ) {
      return null;
    }
    containerLeft = rawLeft;
    containerRight = rawRight;
  } catch {
    return null;
  }

  let popoverWidth: number;
  try {
    const getRect = (popover as PriceWatchMeasureElementLike)
      .getBoundingClientRect;
    if (typeof getRect !== 'function') {
      return null;
    }
    const popoverRect = getRect.call(popover);
    if (!popoverRect || typeof popoverRect !== 'object') {
      return null;
    }
    const rawWidth = popoverRect.width;
    if (
      typeof rawWidth !== 'number' ||
      !Number.isFinite(rawWidth) ||
      rawWidth < 0
    ) {
      return null;
    }
    popoverWidth = rawWidth;
  } catch {
    return null;
  }

  let viewportWidth = Number.NaN;
  try {
    const rawClientWidth = doc?.documentElement?.clientWidth;
    if (
      typeof rawClientWidth === 'number' &&
      Number.isFinite(rawClientWidth) &&
      rawClientWidth > 0
    ) {
      viewportWidth = rawClientWidth;
    }
  } catch {
    // Fall back to window.innerWidth when documentElement.clientWidth throws
  }
  if (!Number.isFinite(viewportWidth) || viewportWidth <= 0) {
    try {
      const rawInnerWidth = win?.innerWidth;
      if (
        typeof rawInnerWidth === 'number' &&
        Number.isFinite(rawInnerWidth) &&
        rawInnerWidth > 0
      ) {
        viewportWidth = rawInnerWidth;
      }
    } catch {
      // Keep viewportWidth invalid
    }
  }
  if (!Number.isFinite(viewportWidth) || viewportWidth <= 0) {
    return null;
  }

  let rawLeftPx: number;
  try {
    rawLeftPx = computeClampedPriceWatchPopoverLeft({
      containerLeft,
      containerRight,
      popoverWidth,
      viewportWidth,
    });
  } catch {
    return null;
  }

  const leftPx = normalizePriceWatchOffsetPx(rawLeftPx);
  if (leftPx === null) {
    return null;
  }

  try {
    const style = (popover as PriceWatchMeasureElementLike).style;
    if (!style || (typeof style !== 'object' && typeof style !== 'function')) {
      return null;
    }
    style.left = `${leftPx}px`;
    style.right = 'auto';
    return leftPx;
  } catch {
    return null;
  }
}

export function subscribePriceWatchResize(
  win: PriceWatchWindowLike | null | undefined,
  onResize: unknown
): () => void {
  if (
    win === null ||
    win === undefined ||
    (typeof win !== 'object' && typeof win !== 'function') ||
    typeof onResize !== 'function'
  ) {
    return () => {};
  }

  const listener = (() => {
    try {
      (onResize as () => void)();
    } catch {
      // Never let resize callback errors escape to window dispatch
    }
  }) as EventListener;

  let attached = false;
  try {
    const addListener = win.addEventListener;
    if (typeof addListener === 'function') {
      addListener.call(win, 'resize', listener, PASSIVE_RESIZE_OPTIONS);
      attached = true;
    }
  } catch {
    attached = false;
  }

  let disposed = false;
  return () => {
    if (disposed || !attached) return;
    disposed = true;
    try {
      const removeListener = win.removeEventListener;
      if (typeof removeListener === 'function') {
        removeListener.call(win, 'resize', listener, PASSIVE_RESIZE_OPTIONS);
      }
    } catch {
      // Ignore resize listener teardown errors
    }
  };
}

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

  const safeEditorId = sanitizePriceWatchDomId(editorId);
  const safeTargetInputId = sanitizePriceWatchDomId(targetInputId);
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

  const hasWatchedItem = isPlainRecord(watchedItem);
  const watchedTargetPrice = readWatchedItemTargetPrice(
    watchedItem,
    resolvedCurrency
  );

  const [targetInput, setTargetInput] = useState<number>(() =>
    watchedTargetPrice !== null
      ? watchedTargetPrice
      : computeWatchlistTargetPrice(safeCurrentMinPrice, 5, resolvedCurrency)
  );

  useEffect(() => {
    if (watchedTargetPrice !== null) {
      setTargetInput(watchedTargetPrice);
    } else if (safeCurrentMinPrice > 0) {
      setTargetInput(
        computeWatchlistTargetPrice(safeCurrentMinPrice, 5, resolvedCurrency)
      );
    }
  }, [watchedTargetPrice, safeCurrentMinPrice, resolvedCurrency]);

  useIsomorphicLayoutEffect(() => {
    const alignPopover = () => {
      alignPriceWatchPopover({
        containerRef,
        popoverRef,
        doc: typeof document !== 'undefined' ? document : null,
        win: typeof window !== 'undefined' ? window : null,
      });
    };
    alignPopover();
    return subscribePriceWatchResize(
      typeof window !== 'undefined' ? window : null,
      alignPopover
    );
  }, [containerRef]);

  const closeAndRestoreFocus = () => {
    invokeSafePriceWatchClose(onClose);
    focusSafePriceWatchTrigger(triggerBtnRef);
  };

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
    closeAndRestoreFocus();
  };

  const handleRemove = () => {
    if (!safeSlug) return;
    try {
      removeWatchlistItem(safeSlug);
    } catch {
      // Ignore storage errors
    }
    closeAndRestoreFocus();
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

  const initialStyle = buildPriceWatchInitialStyle(initialLeftPx);

  return (
    <Card
      ref={popoverRef}
      id={safeEditorId}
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
          onClick={closeAndRestoreFocus}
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
          htmlFor={safeTargetInputId}
          className="mb-[0px]! flex shrink-0 items-center border-r-[1px] border-solid border-border-subtle bg-elevated px-[10px] text-[13px] font-medium text-fg-secondary"
        >
          {t('targetInputLabel')}
        </label>
        <input
          id={safeTargetInputId}
          type="number"
          step={resolvePriceWatchStep(safeCurrentMinPrice, resolvedCurrency)}
          min={
            isPercentCurrency
              ? MIN_WATCHLIST_TARGET_PRICE_PCT
              : MIN_WATCHLIST_TARGET_PRICE
          }
          value={targetInput}
          onChange={(e) => {
            let rawValue: unknown;
            try {
              rawValue = e?.target?.value;
            } catch {
              rawValue = undefined;
            }
            setTargetInput(
              sanitizePriceWatchInput(
                rawValue,
                safeCurrentMinPrice,
                resolvedCurrency
              )
            );
          }}
          onKeyDown={(e) => {
            handlePriceWatchInputKeyDown(e, {
              saveTarget: () => handleSave(targetInput),
              closeEditor: () => {
                invokeSafePriceWatchClose(onClose);
              },
              focusTrigger: () => {
                focusSafePriceWatchTrigger(triggerBtnRef);
              },
            });
          }}
          className="h-9 w-full min-w-0 bg-surface px-[10px] text-[13px] font-semibold text-fg-primary focus:outline-none"
        />
      </div>

      <div className="mt-[8px] flex flex-wrap items-center justify-between gap-[8px]">
        {hasWatchedItem ? (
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
