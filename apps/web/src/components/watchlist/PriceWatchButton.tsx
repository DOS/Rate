'use client';

import React, {
  Component,
  Suspense,
  useCallback,
  useEffect,
  useId,
  useRef,
  useState,
  type ReactNode,
} from 'react';
import { useLocale, useTranslations } from 'next-intl';
import { IntentLink } from '@/components/elementary/IntentLink';
import { Button } from '@/components/ui/button';
import { Card } from '@/components/ui/card';
import type { WatchlistItem } from './watchlist-store';
import {
  MAX_VALID_VND_PRICE,
  computeWatchlistPresenceTargetPrice,
  readWatchlistPresenceItem,
  sanitizeWatchlistPresencePrice,
  sanitizeWatchlistPresenceSlug,
  subscribeWatchlistPresence,
  type WatchlistPresenceTargetEntry,
} from './watchlist-presence';
import {
  formatListingPrice,
  formatNumber,
  formatPriceVnd,
  hasListingUnitSuffix,
  normalizePriceCurrency,
  sanitizeCurrencyPriceValue,
} from '@/lib/locale-format';
import {
  isPlainRecord,
  normalizeZero,
  parseSafeDecimalNumber,
  readSafeOwnProp,
  sanitizeInlineText,
} from '@/lib/client-guards';

type PriceWatchPopoverModule = typeof import('./PriceWatchPopover');

let popoverModulePromise: Promise<PriceWatchPopoverModule> | null = null;

function loadPriceWatchPopover(): Promise<PriceWatchPopoverModule> {
  if (!popoverModulePromise) {
    popoverModulePromise = import('./PriceWatchPopover').catch((err) => {
      popoverModulePromise = null;
      LazyPriceWatchPopover = React.lazy(loadPriceWatchPopover);
      throw err;
    });
  }
  return popoverModulePromise;
}

/**
 * Speculatively starts downloading the `PriceWatchPopover` chunk on trigger
 * hover or focus so click opening feels immediate while keeping initial page
 * load at 0 B for the popover editor (DOS/Rate#3975).
 */
export function preloadPriceWatchPopover(): void {
  void loadPriceWatchPopover().catch(() => {
    // Ignore speculative preload errors; error boundary handles click fallback.
  });
}

let LazyPriceWatchPopover = React.lazy(loadPriceWatchPopover);

export function sanitizePriceWatchText(raw: unknown, maxLen = 300): string {
  const limit =
    typeof maxLen === 'number' && Number.isFinite(maxLen) && maxLen > 0
      ? Math.min(Math.floor(maxLen), 4_096)
      : 300;
  return sanitizeInlineText(raw, limit);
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
  if (!isPlainRecord(obj)) return null;
  const msg = readSafeOwnProp(obj, 'error') ?? readSafeOwnProp(obj, 'message');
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
  const safeCurrent = sanitizeWatchlistPresencePrice(currentMinPrice);
  return safeCurrent > 0 && safeCurrent < 2_000_000 ? 10_000 : 100_000;
}

export function sanitizePriceWatchInput(
  rawValue: unknown,
  currentMinPrice: unknown,
  currency?: string | null
): number {
  const resolvedCurrency = safePriceCurrency(currency);
  const rawNegativeZero =
    Object.is(rawValue, -0) ||
    (typeof rawValue === 'string' && rawValue.trim() === '-0');
  const parsed =
    rawNegativeZero || (typeof rawValue === 'string' && rawValue.length > 64)
      ? null
      : parseSafeDecimalNumber(rawValue);
  const num = parsed ?? Number.NaN;
  const invalidVnd =
    resolvedCurrency !== 'PCT' &&
    (!Number.isFinite(num) || !Number.isSafeInteger(Math.round(num)));
  if (!Number.isFinite(num) || num < 0 || invalidVnd) {
    return computeWatchlistPresenceTargetPrice(
      sanitizeWatchlistPresencePrice(currentMinPrice, resolvedCurrency),
      5,
      resolvedCurrency
    );
  }
  const sanitized = Math.min(
    MAX_VALID_VND_PRICE,
    sanitizeCurrencyPriceValue(num, resolvedCurrency)
  );
  return normalizeZero(sanitized);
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
    return normalizeZero(result);
  } catch {
    return 0;
  }
}

function computeInitialPopoverLeft(
  container: { getBoundingClientRect?: () => DOMRect } | null
): number | null {
  if (
    !container ||
    typeof container.getBoundingClientRect !== 'function' ||
    typeof window === 'undefined' ||
    typeof document === 'undefined'
  ) {
    return null;
  }
  try {
    const rect = container.getBoundingClientRect();
    const viewportWidth =
      document.documentElement?.clientWidth || window.innerWidth;
    if (!Number.isFinite(viewportWidth) || viewportWidth <= 0) {
      return null;
    }
    // Matches `w-[min(310px,calc(100vw-2rem))]` so even the Suspense fallback
    // stays within 320px viewports before PriceWatchPopover layout runs.
    const estimatedWidth = Math.min(310, Math.max(0, viewportWidth - 32));
    return computeClampedPriceWatchPopoverLeft({
      containerLeft: rect.left,
      containerRight: rect.right,
      popoverWidth: estimatedWidth,
      viewportWidth,
    });
  } catch {
    return null;
  }
}

interface PriceWatchPopoverErrorBoundaryProps {
  readonly fallback: ReactNode;
  readonly children: ReactNode;
}

interface PriceWatchPopoverErrorBoundaryState {
  readonly hasError: boolean;
}

class PriceWatchPopoverErrorBoundary extends Component<
  PriceWatchPopoverErrorBoundaryProps,
  PriceWatchPopoverErrorBoundaryState
> {
  state: PriceWatchPopoverErrorBoundaryState = { hasError: false };

  static getDerivedStateFromError(): PriceWatchPopoverErrorBoundaryState {
    return { hasError: true };
  }

  override render() {
    if (this.state.hasError) {
      return this.props.fallback;
    }
    return this.props.children;
  }
}

interface PriceWatchPopoverFallbackProps {
  readonly editorId: string;
  readonly targetInputId: string;
  readonly editorTitle: string;
  readonly closeAria: string;
  readonly currentBestPriceLabel: string;
  readonly formattedCurrentPrice: string;
  readonly targetInputLabel: string;
  readonly fallbackTargetValue: number;
  readonly viewWatchlistLinkLabel: string;
  readonly saveTargetBtnLabel: string;
  readonly leftPx: number | null;
  readonly busy: boolean;
  readonly onClose: () => void;
}

function PriceWatchPopoverFallback({
  editorId,
  targetInputId,
  editorTitle,
  closeAria,
  currentBestPriceLabel,
  formattedCurrentPrice,
  targetInputLabel,
  fallbackTargetValue,
  viewWatchlistLinkLabel,
  saveTargetBtnLabel,
  leftPx,
  busy,
  onClose,
}: PriceWatchPopoverFallbackProps) {
  const inlineStyle =
    typeof leftPx === 'number' && Number.isFinite(leftPx)
      ? { left: `${leftPx}px`, right: 'auto' }
      : undefined;

  return (
    <Card
      id={editorId}
      style={inlineStyle}
      aria-busy={busy ? 'true' : undefined}
      data-lazy-section="price-watch-popover"
      className="absolute top-[calc(100%+8px)] left-0 z-[1050] w-[min(310px,calc(100vw-2rem))] p-[16px] shadow-lg"
    >
      <div className="mb-[8px] flex items-center justify-between gap-[8px]">
        <strong className="text-[13px] font-semibold text-fg-primary">
          {editorTitle}
        </strong>
        <Button
          type="button"
          variant="ghost"
          size="icon"
          className="h-7 w-7 text-fg-secondary hover:text-fg-primary"
          onClick={onClose}
          aria-label={closeAria}
        >
          <span aria-hidden="true">&times;</span>
        </Button>
      </div>
      <p className="mt-[0px]! mb-[8px]! text-[13px]! leading-[1.4]! text-fg-secondary!">
        {currentBestPriceLabel}{' '}
        <strong className="text-ink-danger">{formattedCurrentPrice}</strong>
      </p>
      <div className="mb-[8px] flex items-stretch overflow-hidden rounded-[var(--rate-radius-btn)] border-[1px] border-solid border-[var(--rate-input-border)] bg-surface">
        <label
          htmlFor={targetInputId}
          className="mb-[0px]! flex shrink-0 items-center border-r-[1px] border-solid border-border-subtle bg-elevated px-[10px] text-[13px] font-medium text-fg-secondary"
        >
          {targetInputLabel}
        </label>
        <input
          id={targetInputId}
          type="number"
          readOnly
          value={fallbackTargetValue}
          className="h-9 w-full min-w-0 bg-surface px-[10px] text-[13px] font-semibold text-fg-primary focus:outline-none"
        />
      </div>
      <div className="mt-[8px] flex flex-wrap items-center justify-between gap-[8px]">
        <IntentLink
          href="/watchlist"
          data-slot="link"
          className="text-[13px] font-medium text-ink-primary no-underline hover:underline"
        >
          {viewWatchlistLinkLabel}
        </IntentLink>
        <Button
          type="button"
          variant="primary"
          size="sm"
          wrap
          disabled
          className="ml-auto"
        >
          {saveTargetBtnLabel}
        </Button>
      </div>
    </Card>
  );
}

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
  variant?: 'outline-primary' | 'outline';
  className?: string;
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
  variant = 'outline-primary',
  className,
  defaultOpen = false,
}: PriceWatchButtonProps) {
  const t = useTranslations('watchlist');
  const locale = useLocale();
  const instanceId = useId();
  const editorId = `${instanceId}-editor`;
  const targetInputId = `${instanceId}-target-input`;
  const containerRef = useRef<HTMLDivElement>(null);
  const triggerBtnRef = useRef<HTMLButtonElement>(null);
  const safeCategoryPath =
    sanitizePriceWatchText(categoryPath, 256) || '/smartphones';
  const safePriceUnit = sanitizePriceWatchText(priceUnit, 64) || null;
  const resolvedCurrency: 'VND' | 'PCT' =
    safePriceCurrency(currency) === 'PCT' ||
    safeCategoryPath === '/bank-savings'
      ? 'PCT'
      : 'VND';
  const isPercentCurrency = resolvedCurrency === 'PCT';
  const safeSlug = sanitizeWatchlistPresenceSlug(slug);
  const safeName = sanitizePriceWatchText(name, 300);
  const safeBrand = sanitizePriceWatchText(brand, 128);
  const safeThumbnail =
    typeof thumbnail === 'string'
      ? sanitizePriceWatchText(thumbnail, 2_048) || null
      : null;
  const safeCurrentMinPrice = sanitizeWatchlistPresencePrice(
    currentMinPrice,
    resolvedCurrency
  );
  const [watchedItem, setWatchedItem] =
    useState<WatchlistPresenceTargetEntry | null>(null);
  const [showEditor, setShowEditor] = useState(Boolean(defaultOpen));
  const [fallbackLeftPx, setFallbackLeftPx] = useState<number | null>(null);

  useEffect(() => {
    const sync = () => {
      try {
        setWatchedItem(readWatchlistPresenceItem(safeSlug, resolvedCurrency));
      } catch {
        setWatchedItem(null);
      }
    };
    sync();
    return subscribeWatchlistPresence(sync);
  }, [safeSlug, resolvedCurrency]);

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

  const handleCloseEditor = useCallback(() => {
    setShowEditor(false);
  }, []);

  const handleCloseAndFocus = useCallback(() => {
    setShowEditor(false);
    triggerBtnRef.current?.focus();
  }, []);

  const handleToggleEditor = () => {
    if (showEditor) {
      setShowEditor(false);
      return;
    }
    setFallbackLeftPx(computeInitialPopoverLeft(containerRef.current));
    setShowEditor(true);
  };

  const renderFallback = (busy: boolean) => {
    const formattedCurrentPrice =
      isPercentCurrency ||
      hasListingUnitSuffix(resolvedCurrency, safeCategoryPath, safePriceUnit)
        ? formatListingPrice(safeCurrentMinPrice, resolvedCurrency, locale, {
            categorySlug: safeCategoryPath,
            priceUnit: safePriceUnit,
          })
        : formatPriceVnd(safeCurrentMinPrice, locale);
    const fallbackTargetValue = watchedItem
      ? sanitizeWatchlistPresencePrice(
          watchedItem.targetPrice,
          resolvedCurrency
        )
      : computeWatchlistPresenceTargetPrice(
          safeCurrentMinPrice,
          5,
          resolvedCurrency
        );

    return (
      <PriceWatchPopoverFallback
        editorId={editorId}
        targetInputId={targetInputId}
        editorTitle={t('editorTitle')}
        closeAria={t('closeAria')}
        currentBestPriceLabel={t('currentBestPrice')}
        formattedCurrentPrice={formattedCurrentPrice}
        targetInputLabel={t('targetInputLabel')}
        fallbackTargetValue={fallbackTargetValue}
        viewWatchlistLinkLabel={t('viewWatchlistLink')}
        saveTargetBtnLabel={t('saveTargetBtn')}
        leftPx={fallbackLeftPx}
        busy={busy}
        onClose={handleCloseAndFocus}
      />
    );
  };

  const safeUnwatchedVariant =
    variant === 'outline' ? 'outline' : 'outline-primary';
  const safeClassName =
    typeof className === 'string'
      ? sanitizePriceWatchText(className, 256) || undefined
      : undefined;
  const isFullWidth = Boolean(
    safeClassName && /\bw-full\b/.test(safeClassName)
  );
  const wrapperClassName = safeClassName
    ? `relative ${isFullWidth ? 'block' : 'inline-block'} ${safeClassName}`
    : 'relative inline-block';

  return (
    <div ref={containerRef} className={wrapperClassName}>
      <Button
        ref={triggerBtnRef}
        type="button"
        variant={watchedItem ? 'success' : safeUnwatchedVariant}
        size={size === 'sm' ? 'sm' : 'default'}
        className={isFullWidth ? 'w-full' : undefined}
        aria-expanded={showEditor}
        aria-controls={editorId}
        onPointerEnter={preloadPriceWatchPopover}
        onFocus={preloadPriceWatchPopover}
        onClick={handleToggleEditor}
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
                  sanitizeWatchlistPresencePrice(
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
                  sanitizeWatchlistPresencePrice(watchedItem.targetPrice),
                  locale
                ),
              })
          : t('btnWatch')}
      </Button>

      {showEditor && (
        <PriceWatchPopoverErrorBoundary fallback={renderFallback(false)}>
          <Suspense fallback={renderFallback(true)}>
            <LazyPriceWatchPopover
              containerRef={containerRef}
              triggerBtnRef={triggerBtnRef}
              editorId={editorId}
              targetInputId={targetInputId}
              slug={safeSlug}
              name={safeName}
              brand={safeBrand}
              categoryPath={safeCategoryPath}
              thumbnail={safeThumbnail}
              currentMinPrice={safeCurrentMinPrice}
              currency={resolvedCurrency}
              priceUnit={safePriceUnit}
              watchedItem={
                watchedItem
                  ? ({
                      slug: watchedItem.slug,
                      name: watchedItem.name || safeName,
                      brand: safeBrand,
                      categoryPath: safeCategoryPath,
                      thumbnail: safeThumbnail,
                      priceWhenAdded: safeCurrentMinPrice,
                      targetPrice: watchedItem.targetPrice,
                      currency: watchedItem.currency,
                      addedAt: '',
                    } satisfies WatchlistItem)
                  : null
              }
              initialLeftPx={fallbackLeftPx}
              onClose={handleCloseEditor}
            />
          </Suspense>
        </PriceWatchPopoverErrorBoundary>
      )}
    </div>
  );
}
