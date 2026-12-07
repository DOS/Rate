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

const LONE_SURROGATE_RE =
  /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g;
const CTRL_RE = /\p{Cc}+/gu;
const RADIX_RE = /^[+-]?0[xbo]/i;
const NUM_BAD_CHAR_RE = /[\p{Cc}\uD800-\uDFFF]/u;

export function sanitizePriceWatchText(raw: unknown, maxLen = 300): string {
  if (typeof raw !== 'string') return '';
  const limit =
    typeof maxLen === 'number' && Number.isFinite(maxLen) && maxLen > 0
      ? Math.min(Math.floor(maxLen), 4_096)
      : 300;
  const cleaned = raw
    .slice(0, 8_192)
    .replace(LONE_SURROGATE_RE, '')
    .replace(CTRL_RE, '')
    .trim();
  if (cleaned.length <= limit) return cleaned;
  let end = limit;
  const code = cleaned.charCodeAt(end - 1);
  if (code >= 0xd800 && code <= 0xdbff) end -= 1;
  return end > 0 ? cleaned.slice(0, end) : '';
}

function readSafeProp(obj: unknown, key: string): unknown {
  if (!obj || typeof obj !== 'object') return undefined;
  try {
    return Object.hasOwn(obj, key)
      ? (obj as Record<string, unknown>)[key]
      : undefined;
  } catch {
    return undefined;
  }
}

export function parsePriceWatchErrorPayload(payload: unknown): string | null {
  let obj: unknown = payload;
  if (typeof payload === 'string') {
    const trimmed = payload.trim();
    if (!trimmed || trimmed.length > 16_384) return null;
    try {
      obj = JSON.parse(trimmed);
    } catch {
      return null;
    }
  }
  if (!obj || typeof obj !== 'object') return null;
  try {
    if (Array.isArray(obj)) return null;
  } catch {
    return null;
  }
  const msg = readSafeProp(obj, 'error') ?? readSafeProp(obj, 'message');
  const clean = sanitizePriceWatchText(msg, 300);
  return clean || null;
}

function safePriceCurrency(currency: unknown): 'VND' | 'PCT' {
  if (typeof currency !== 'string') return 'VND';
  return normalizePriceCurrency(sanitizePriceWatchText(currency, 16));
}

export function resolvePriceWatchStep(
  currentMinPrice: unknown,
  currency?: string | null
): number {
  if (safePriceCurrency(currency) === 'PCT') {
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
  const resolvedCurrency = safePriceCurrency(currency);
  let num = Number.NaN;
  if (typeof rawValue === 'number') {
    num = rawValue;
  } else if (typeof rawValue === 'string' && rawValue.length <= 64) {
    const cleaned = rawValue.trim();
    if (cleaned && !RADIX_RE.test(cleaned) && !NUM_BAD_CHAR_RE.test(cleaned)) {
      num = Number(cleaned);
    }
  }
  const invalidVnd =
    resolvedCurrency !== 'PCT' &&
    (!Number.isFinite(num) || !Number.isSafeInteger(Math.round(num)));
  if (!Number.isFinite(num) || Object.is(num, -0) || num < 0 || invalidVnd) {
    return computeWatchlistTargetPrice(
      sanitizeWatchlistPrice(currentMinPrice, resolvedCurrency),
      5,
      resolvedCurrency
    );
  }
  const sanitized = Math.min(
    MAX_VALID_VND_PRICE,
    sanitizeCurrencyPriceValue(num, resolvedCurrency)
  );
  return Object.is(sanitized, -0) ? 0 : sanitized;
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
  try {
    if (
      !event ||
      !actions ||
      event.key !== 'Escape' ||
      event.defaultPrevented
    ) {
      return false;
    }
    event.preventDefault();
    actions.closeEditor();
    actions.focusTrigger();
    return true;
  } catch {
    return false;
  }
}

export function handlePriceWatchInputKeyDown(
  event: PriceWatchKeyEventLike,
  actions: {
    saveTarget: () => void;
    closeEditor: () => void;
    focusTrigger: () => void;
  }
): 'saved' | 'closed' | null {
  try {
    if (!event || !actions || event.defaultPrevented) return null;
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
  } catch {
    return null;
  }
}

export function shouldDismissPriceWatchOnOutsidePress(
  container: { contains: (node: Node) => boolean } | null,
  event: {
    target?: EventTarget | null;
    composedPath?: () => EventTarget[];
  }
): boolean {
  if (!container || !event) return false;
  try {
    const path =
      typeof event.composedPath === 'function' ? event.composedPath() : [];
    if (Array.isArray(path) && path.length > 0) {
      return !path.includes(container as unknown as EventTarget);
    }
    const target = event.target as Node | null | undefined;
    if (!target) return false;
    return !container.contains(target);
  } catch {
    return false;
  }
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

const PRICE_WATCH_POPOVER_EDGE_GAP = 8;

export function computeClampedPriceWatchPopoverLeft(params: {
  readonly containerLeft: number;
  readonly containerRight: number;
  readonly popoverWidth: number;
  readonly viewportWidth: number;
  readonly edgeGap?: number;
}): number {
  try {
    if (!params || typeof params !== 'object') return 0;
    const edgeGap = params.edgeGap ?? PRICE_WATCH_POPOVER_EDGE_GAP;
    const { containerLeft, containerRight, popoverWidth, viewportWidth } =
      params;
    if (
      !Number.isFinite(containerLeft) ||
      !Number.isFinite(containerRight) ||
      !Number.isFinite(popoverWidth) ||
      !Number.isFinite(viewportWidth) ||
      !Number.isFinite(edgeGap) ||
      popoverWidth < 0 ||
      viewportWidth <= 0 ||
      edgeGap < 0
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
    const result = Math.round(clampedViewportLeft - containerLeft);
    return Object.is(result, -0) ? 0 : result;
  } catch {
    return 0;
  }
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
  const safeCategoryPath =
    sanitizePriceWatchText(categoryPath, 256) || '/smartphones';
  const safePriceUnit = sanitizePriceWatchText(priceUnit, 64) || null;
  const resolvedCurrency =
    safePriceCurrency(currency) === 'PCT' ||
    safeCategoryPath === '/bank-savings'
      ? 'PCT'
      : 'VND';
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
  const [watchedItem, setWatchedItem] = useState<WatchlistItem | null>(null);
  const [showEditor, setShowEditor] = useState(Boolean(defaultOpen));
  const [targetInput, setTargetInput] = useState<number>(
    computeWatchlistTargetPrice(safeCurrentMinPrice, 5, resolvedCurrency)
  );

  useEffect(() => {
    const sync = () => {
      try {
        const list = getWatchlist();
        const found = Array.isArray(list)
          ? list.find((x) => x && x.slug === safeSlug) || null
          : null;
        setWatchedItem(found);
        if (found) {
          setTargetInput(
            sanitizeWatchlistPrice(found.targetPrice, resolvedCurrency)
          );
        } else if (safeCurrentMinPrice > 0) {
          setTargetInput(
            computeWatchlistTargetPrice(
              safeCurrentMinPrice,
              5,
              resolvedCurrency
            )
          );
        }
      } catch {
        setWatchedItem(null);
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
    setShowEditor(false);
    triggerBtnRef.current?.focus();
  };

  const handleRemove = () => {
    if (!safeSlug) return;
    try {
      removeWatchlistItem(safeSlug);
    } catch {
      // Ignore storage errors
    }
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
            hasListingUnitSuffix(
              resolvedCurrency,
              safeCategoryPath,
              safePriceUnit
            )
            ? t('btnWatchingCurrency', {
                price: formatListingPrice(
                  sanitizeWatchlistPrice(
                    watchedItem.targetPrice,
                    resolvedCurrency
                  ),
                  resolvedCurrency,
                  locale,
                  { categorySlug: safeCategoryPath, priceUnit: safePriceUnit }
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
              hasListingUnitSuffix(
                resolvedCurrency,
                safeCategoryPath,
                safePriceUnit
              )
                ? formatListingPrice(
                    safeCurrentMinPrice,
                    resolvedCurrency,
                    locale,
                    { categorySlug: safeCategoryPath, priceUnit: safePriceUnit }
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
