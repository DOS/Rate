'use client';

import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { useLocale, useTranslations } from 'next-intl';
import { IntentLink } from '@/components/elementary/IntentLink';
import { SpriteIcon } from '@/components/elementary/IconSprite';
import ImagePlaceholder from '@/components/elementary/ImagePlaceholder';
import ProductImage from '@/components/elementary/ProductImage';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card } from '@/components/ui/card';
import { buildWatchlistComboHref } from '@/lib/combo-cart-links';
import { listingCurrencyForCategory } from '@/lib/listing-price-currency';
import {
  clearCompareTray,
  type CompareTrayItem,
  MAX_COMPARE_ITEMS,
  normalizeCompareTrayItems,
  sanitizeTraySlug,
  setCompareTray,
} from './compare-tray';
import {
  COMPARE_TRAY_ID,
  buildCompareTrayHref,
  formatCompareTrayPriceDisplay,
  readSafeTrayBarProp,
  sanitizeTrayBarPath,
  sanitizeTrayBarText,
  sanitizeTrayBarThumbnail,
} from './CompareTrayBar';

// Per-tab memory of the user's last choice; phones start collapsed (#607).
const COLLAPSED_KEY = 'rate_compare_tray_collapsed';
const PHONE_QUERY = '(max-width: 767.98px)';
const BACK_TO_TOP_SELECTOR = '.ft-top';
const BACK_TO_TOP_MIN_VISIBLE_PX = 20;
const BACK_TO_TOP_HORIZONTAL_MARGIN_PX = 8;
const BACK_TO_TOP_VERTICAL_GAP_PX = 12;
export const COMPARE_TRAY_OFFSET_CSS_VAR = '--rate-compare-tray-offset';
const useIsomorphicLayoutEffect =
  typeof window !== 'undefined' ? useLayoutEffect : useEffect;

export interface CompareTrayRectLike {
  readonly left: number;
  readonly right: number;
  readonly width: number;
  readonly height: number;
}

/**
 * Computes the vertical offset (px) needed to lift the floating compare tray
 * cleanly above the fixed `.ft-top` back-to-top button whenever `.ft-top` is
 * visible and horizontally intersects the tray (for example on 390px phones,
 * tablets, or narrow desktop viewports). Returns `0` when `.ft-top` is hidden
 * or horizontally clear (such as 1440px desktop).
 */
export function computeTrayBackToTopOffsetPx(
  trayRect: CompareTrayRectLike | null | undefined,
  backToTopRect: CompareTrayRectLike | null | undefined
): number {
  if (!trayRect || !backToTopRect) return 0;
  const { left: tLeft, right: tRight, width: tWidth } = trayRect;
  const {
    left: bLeft,
    right: bRight,
    width: bWidth,
    height: bHeight,
  } = backToTopRect;
  if (
    !Number.isFinite(tLeft) ||
    !Number.isFinite(tRight) ||
    !Number.isFinite(tWidth) ||
    tWidth <= 0 ||
    !Number.isFinite(bLeft) ||
    !Number.isFinite(bRight) ||
    !Number.isFinite(bWidth) ||
    !Number.isFinite(bHeight) ||
    bWidth < BACK_TO_TOP_MIN_VISIBLE_PX ||
    bHeight < BACK_TO_TOP_MIN_VISIBLE_PX
  ) {
    return 0;
  }
  const overlapsHorizontally =
    tRight + BACK_TO_TOP_HORIZONTAL_MARGIN_PX > bLeft &&
    tLeft - BACK_TO_TOP_HORIZONTAL_MARGIN_PX < bRight;
  if (!overlapsHorizontally) return 0;
  return Math.ceil(bHeight) + BACK_TO_TOP_VERTICAL_GAP_PX;
}

export interface CompareTrayBarContentProps {
  items: readonly CompareTrayItem[];
}

export default function CompareTrayBarContent({
  items,
}: CompareTrayBarContentProps) {
  const t = useTranslations('compare');
  const locale = useLocale();
  const [collapsed, setCollapsed] = useState(false);
  const [backToTopOffsetPx, setBackToTopOffsetPx] = useState(0);
  const trayRef = useRef<HTMLDivElement>(null);

  let safeItems: CompareTrayItem[] = [];
  try {
    safeItems = normalizeCompareTrayItems(items);
  } catch {
    safeItems = [];
  }
  const hasItems = safeItems.length > 0;

  // The fixed tray covers the foot of the page; expose its clearance via a
  // root CSS variable so global scroll-padding-bottom combines it cleanly with
  // --rate-mobile-dock-offset without clobbering it (DOS/Rate#2303, #6949).
  useEffect(() => {
    const root = document.documentElement;
    const node = trayRef.current;
    const clearOffset = () => {
      try {
        root.style.removeProperty(COMPARE_TRAY_OFFSET_CSS_VAR);
      } catch {
        // Ignore style errors in restricted DOM environments.
      }
    };
    if (!hasItems || !node) {
      clearOffset();
      return;
    }
    const apply = () => {
      try {
        const { height } = node.getBoundingClientRect();
        if (Number.isFinite(height) && height >= 0) {
          const trayClearancePx = Math.ceil(height) + backToTopOffsetPx + 24;
          root.style.setProperty(
            COMPARE_TRAY_OFFSET_CSS_VAR,
            `calc(var(--rate-mobile-dock-offset, 0px) + ${trayClearancePx}px)`
          );
        }
      } catch {
        // Ignore layout/style errors.
      }
    };
    apply();
    if (typeof ResizeObserver === 'undefined') {
      return clearOffset;
    }
    try {
      const observer = new ResizeObserver(apply);
      observer.observe(node);
      return () => {
        try {
          observer.disconnect();
        } catch {
          // Ignore disconnect errors.
        }
        clearOffset();
      };
    } catch {
      return clearOffset;
    }
  }, [hasItems, collapsed, backToTopOffsetPx]);

  // Keep the floating compare tray clear of `.ft-top` (back-to-top button) on
  // narrow viewports whenever `.ft-top` becomes visible or receives focus.
  useEffect(() => {
    if (!hasItems || typeof document === 'undefined') {
      setBackToTopOffsetPx(0);
      return;
    }

    let observedNode: Element | null = null;
    let mutationObserver: MutationObserver | null = null;
    let rafId: number | null = null;

    const detachNodeListeners = () => {
      if (!observedNode) return;
      try {
        mutationObserver?.disconnect();
        observedNode.removeEventListener('focus', scheduleSync);
        observedNode.removeEventListener('blur', scheduleSync);
      } catch {
        // Ignore cleanup errors.
      }
      mutationObserver = null;
      observedNode = null;
    };

    const attachNodeListeners = (node: Element) => {
      if (observedNode === node) return;
      detachNodeListeners();
      observedNode = node;
      if (typeof MutationObserver !== 'undefined') {
        try {
          mutationObserver = new MutationObserver(scheduleSync);
          mutationObserver.observe(node, {
            attributes: true,
            attributeFilter: ['class', 'style'],
          });
        } catch {
          mutationObserver = null;
        }
      }
      try {
        node.addEventListener('focus', scheduleSync);
        node.addEventListener('blur', scheduleSync);
      } catch {
        // Ignore listener errors in restricted DOM environments.
      }
    };

    const syncBackToTopClearance = () => {
      try {
        const trayNode = trayRef.current;
        const backToTopNode = document.querySelector(BACK_TO_TOP_SELECTOR);
        if (!trayNode || !backToTopNode) {
          detachNodeListeners();
          setBackToTopOffsetPx((prev) => (prev === 0 ? prev : 0));
          return;
        }
        attachNodeListeners(backToTopNode);
        const nextOffset = computeTrayBackToTopOffsetPx(
          trayNode.getBoundingClientRect(),
          backToTopNode.getBoundingClientRect()
        );
        setBackToTopOffsetPx((prev) =>
          prev === nextOffset ? prev : nextOffset
        );
      } catch {
        setBackToTopOffsetPx((prev) => (prev === 0 ? prev : 0));
      }
    };

    function scheduleSync() {
      if (
        typeof window !== 'undefined' &&
        typeof window.requestAnimationFrame === 'function'
      ) {
        if (rafId !== null) return;
        rafId = window.requestAnimationFrame(() => {
          rafId = null;
          syncBackToTopClearance();
        });
        return;
      }
      syncBackToTopClearance();
    }

    syncBackToTopClearance();

    try {
      window.addEventListener('resize', scheduleSync, { passive: true });
      window.addEventListener('scroll', scheduleSync, { passive: true });
    } catch {
      // Ignore listener errors in restricted DOM environments.
    }

    return () => {
      try {
        if (
          rafId !== null &&
          typeof window !== 'undefined' &&
          typeof window.cancelAnimationFrame === 'function'
        ) {
          window.cancelAnimationFrame(rafId);
        }
        detachNodeListeners();
        window.removeEventListener('resize', scheduleSync);
        window.removeEventListener('scroll', scheduleSync);
      } catch {
        // Ignore cleanup errors.
      }
    };
  }, [hasItems, collapsed]);

  useIsomorphicLayoutEffect(() => {
    let saved: string | null = null;
    try {
      saved = window.sessionStorage.getItem(COLLAPSED_KEY);
    } catch {
      // Storage blocked: fall back to the viewport default.
    }
    let isPhoneViewport = false;
    try {
      isPhoneViewport =
        typeof window !== 'undefined' &&
        typeof window.matchMedia === 'function' &&
        window.matchMedia(PHONE_QUERY).matches;
    } catch {
      isPhoneViewport = false;
    }
    setCollapsed(saved != null ? saved === '1' : isPhoneViewport);
  }, []);

  // If the visitor activated CompareTraySkipLink before this lazy chunk mounted,
  // the browser updated location.hash to #rate-compare-tray; honor focus on mount.
  useEffect(() => {
    if (!hasItems) return;
    try {
      if (window.location.hash === `#${COMPARE_TRAY_ID}`) {
        trayRef.current?.focus();
      }
    } catch {
      // Ignore location/focus errors in restricted DOM environments.
    }
  }, [hasItems]);

  if (!hasItems) {
    return null;
  }

  const toggleCollapsed = () => {
    setCollapsed((c) => {
      const next = !c;
      try {
        window.sessionStorage.setItem(COLLAPSED_KEY, next ? '1' : '0');
      } catch {
        // Not persisted; the toggle still works for this page.
      }
      return next;
    });
  };

  let compareHref = '/compare?cat=smartphones';
  try {
    compareHref = buildCompareTrayHref(safeItems);
  } catch {
    compareHref = '/compare?cat=smartphones';
  }
  let comboCartHref: string | null = null;
  if (safeItems.length >= 2) {
    try {
      comboCartHref = buildWatchlistComboHref(
        safeItems.map((item) =>
          sanitizeTraySlug(readSafeTrayBarProp(item, 'slug'))
        ),
        { minItems: 2 }
      );
    } catch {
      comboCartHref = null;
    }
  }

  const handleRemove = (slug: string) => {
    try {
      setCompareTray(
        safeItems.filter(
          (x) => sanitizeTraySlug(readSafeTrayBarProp(x, 'slug')) !== slug
        )
      );
    } catch {
      // Ignore storage errors on remove.
    }
  };

  const handleClear = () => {
    try {
      clearCompareTray();
    } catch {
      // Ignore storage errors on clear.
    }
  };

  const trayActionBtnCls = 'min-h-[44px] sm:min-h-9';

  return (
    <div
      ref={trayRef}
      id={COMPARE_TRAY_ID}
      role="region"
      aria-label={t('trayTitle')}
      tabIndex={-1}
      data-testid="compare-tray-bar"
      data-back-to-top-offset={backToTopOffsetPx}
      className="fixed bottom-[0px] z-[1055] mb-[12px] w-full -translate-x-1/2 px-[12px] focus:outline-none motion-safe:transition-[left,max-width,bottom] motion-safe:duration-200 sm:mb-[16px] sm:px-[16px]"
      style={{
        bottom:
          backToTopOffsetPx > 0
            ? `calc(var(--rate-mobile-dock-offset, 0px) + ${backToTopOffsetPx}px)`
            : 'var(--rate-mobile-dock-offset, 0px)',
        left: 'calc((100% - var(--rate-assistant-width, 0px)) / 2)',
        maxWidth: 'min(960px, calc(100% - var(--rate-assistant-width, 0px)))',
      }}
    >
      <Card
        className="rate-scoreboard-dark rate-ink-on-dark overflow-hidden border-[0px]! text-fg-primary shadow-xl ring-1 ring-border-strong"
        style={{ background: 'var(--rate-bg-dark-elevated)' }}
      >
        <div className="px-[12px] py-[8px] sm:px-[16px]">
          <div className="flex flex-wrap items-center justify-between gap-[8px]">
            <div className="flex items-center gap-[8px]">
              <Badge variant="danger" className="rate-tabular">
                {safeItems.length} / {MAX_COMPARE_ITEMS}
              </Badge>
              <span
                className={`text-[13px] font-bold text-fg-primary ${collapsed ? 'hidden sm:inline' : ''}`}
              >
                {t('trayTitle')}
              </span>
              <Button
                type="button"
                variant="ghost"
                size="sm"
                onClick={toggleCollapsed}
                aria-expanded={!collapsed}
                aria-controls="rate-compare-tray-items"
                aria-label={collapsed ? t('trayExpand') : t('trayCollapse')}
                className="ml-[4px] min-h-[44px] min-w-[44px] px-[8px] text-fg-primary sm:min-h-9 sm:min-w-0"
              >
                {collapsed ? (
                  <SpriteIcon name="chevronUp" aria-hidden="true" />
                ) : (
                  <SpriteIcon name="chevronDown" aria-hidden="true" />
                )}
                <span className="hidden sm:inline">
                  {collapsed ? t('trayExpand') : t('trayCollapse')}
                </span>
              </Button>
            </div>

            <div className="flex flex-wrap items-center justify-end gap-[8px]">
              {!collapsed && (
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  className={trayActionBtnCls}
                  onClick={handleClear}
                >
                  {t('trayClearAll')}
                </Button>
              )}
              {!collapsed && comboCartHref && (
                <Button variant="outline" size="sm" asChild>
                  <IntentLink
                    href={comboCartHref}
                    className={trayActionBtnCls}
                    data-testid="compare-tray-combo-btn"
                  >
                    {t('trayComboCartBtn', { count: safeItems.length })}
                  </IntentLink>
                </Button>
              )}
              <Button
                variant="primary"
                size="sm"
                asChild
                className="min-h-[44px] shadow-xs sm:min-h-9"
              >
                <IntentLink href={compareHref}>
                  {t('trayCompareNow', { count: safeItems.length })}
                </IntentLink>
              </Button>
            </div>
          </div>

          {!collapsed && (
            <div
              id="rate-compare-tray-items"
              className="mt-[8px] grid grid-cols-2 gap-[8px] border-t-[1px] border-solid border-border-subtle pt-[8px] md:grid-cols-4"
            >
              {safeItems.map((item) => {
                const safeSlug = sanitizeTraySlug(
                  readSafeTrayBarProp(item, 'slug')
                );
                const safeName = sanitizeTrayBarText(
                  readSafeTrayBarProp(item, 'name')
                );
                const safeThumb = sanitizeTrayBarThumbnail(
                  readSafeTrayBarProp(item, 'thumbnail')
                );
                const rawCatSlug = readSafeTrayBarProp(item, 'categorySlug');
                const rawCatPath = readSafeTrayBarProp(item, 'categoryPath');
                const safeCatPath = sanitizeTrayBarPath(rawCatPath);
                const effectiveCat =
                  typeof rawCatSlug === 'string' && rawCatSlug.trim()
                    ? sanitizeTrayBarText(rawCatSlug, 64)
                    : safeCatPath;
                const safePrice = readSafeTrayBarProp(item, 'min_price');
                return (
                  <div key={safeSlug} className="min-w-0">
                    <div className="relative flex items-center gap-[8px] rounded-[var(--rate-radius-btn)] border-[1px] border-solid border-border-subtle bg-[var(--rate-glass-bg)] p-[8px]">
                      <div className="hidden h-[40px] w-[40px] shrink-0 items-center justify-center rounded-[6px] border-[1px] border-solid border-border-subtle bg-surface p-[3px] sm:flex">
                        <ProductImage
                          loading="lazy"
                          decoding="async"
                          src={safeThumb}
                          resizeWidth={128}
                          alt={safeName}
                          className="max-h-full max-w-full object-contain"
                          fallback={
                            <ImagePlaceholder
                              category={
                                safeCatPath ? `/${safeCatPath}` : undefined
                              }
                              size="fill"
                            />
                          }
                        />
                      </div>
                      <div className="min-w-0 flex-1 overflow-hidden">
                        <div
                          className="truncate text-[13px] font-semibold text-fg-primary"
                          title={safeName}
                        >
                          {safeName}
                        </div>
                        <div className="rate-tabular text-[13px] font-bold whitespace-nowrap text-ink-warning">
                          {formatCompareTrayPriceDisplay(
                            safePrice,
                            locale,
                            listingCurrencyForCategory(effectiveCat),
                            effectiveCat
                          )}
                        </div>
                      </div>
                      <button
                        type="button"
                        onClick={() => handleRemove(safeSlug)}
                        className="rate-remove-target inline-flex min-h-[44px] min-w-[44px] shrink-0 cursor-pointer items-center justify-center rounded-[var(--rate-radius-btn)] border-[0px] bg-[transparent] p-[0px] text-[16px] leading-none text-fg-primary transition-colors hover:bg-elevated hover:text-ink-primary focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus-ring"
                        title={t('trayRemoveTitle')}
                        aria-label={t('trayRemoveAria', { name: safeName })}
                      >
                        <span aria-hidden="true">×</span>
                      </button>
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </div>
      </Card>
    </div>
  );
}
