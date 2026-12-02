'use client';

import { useEffect, useRef, useState } from 'react';
import { useLocale, useTranslations } from 'next-intl';
import { BsChevronDown, BsChevronUp } from 'react-icons/bs';
import ImagePlaceholder from '@/components/elementary/ImagePlaceholder';
import ProductImage from '@/components/elementary/ProductImage';
import { Link } from '@/lib/navigation';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card } from '@/components/ui/card';
import { buildWatchlistComboHref } from '@/lib/combo-cart-links';
import type { CanonicalCategorySlug } from '@/lib/rate-domain';
import { resolveListingPriceCurrency } from '@/lib/rate-domain-core';
import {
  clearCompareTray,
  type CompareTrayItem,
  getCompareTray,
  MAX_COMPARE_ITEMS,
  normalizeCompareTrayItems,
  normalizeTrayItem,
  sanitizeTrayPriceVnd,
  sanitizeTraySlug,
  setCompareTray,
  subscribeCompareTray,
} from './compare-tray';
import { formatListingPrice, formatPriceVnd } from '@/lib/locale-format';

// Per-tab memory of the user's last choice; phones start collapsed (#607).
const COLLAPSED_KEY = 'rate_compare_tray_collapsed';
const PHONE_QUERY = '(max-width: 767.98px)';

export function formatCompareTrayPriceVnd(
  value: unknown,
  locale?: string | null,
  currency?: string | null,
  categorySlug?: string | null
): string {
  const safe = sanitizeTrayPriceVnd(value, currency);
  return currency || categorySlug
    ? formatListingPrice(safe, currency ?? 'VND', locale, { categorySlug })
    : formatPriceVnd(safe, locale);
}

export function formatCompareTrayPriceDisplay(
  value: unknown,
  locale?: string | null,
  currency?: string | null,
  categorySlug?: string | null
): string {
  const safePrice = sanitizeTrayPriceVnd(value, currency);
  if (safePrice <= 0) return '-';
  return currency || categorySlug
    ? formatListingPrice(safePrice, currency ?? 'VND', locale, {
        categorySlug,
      })
    : formatPriceVnd(safePrice, locale);
}

export function resolveCompareTrayPrimaryCategory(
  items: readonly CompareTrayItem[]
): CanonicalCategorySlug {
  if (!Array.isArray(items) || items.length === 0) return 'smartphones';
  const normalized = normalizeCompareTrayItems(items);
  if (normalized.length > 0 && normalized[0]!.categorySlug) {
    return normalized[0]!.categorySlug;
  }
  const first =
    items.find(
      (x) =>
        x &&
        typeof x === 'object' &&
        !Array.isArray(x) &&
        Boolean(sanitizeTraySlug(x.slug))
    ) ?? items[0];
  if (!first || typeof first !== 'object' || Array.isArray(first)) {
    return 'smartphones';
  }
  return normalizeTrayItem(first).categorySlug ?? 'smartphones';
}

export function buildCompareTrayHref(
  items: readonly CompareTrayItem[]
): string {
  if (!Array.isArray(items) || items.length === 0) {
    return '/compare?cat=smartphones';
  }
  const normalized = normalizeCompareTrayItems(items);
  const primaryCategory =
    normalized[0]?.categorySlug ?? resolveCompareTrayPrimaryCategory(items);
  const sourceItems = normalized.length > 0 ? normalized : items;
  const seen = new Set<string>();
  const slugs: string[] = [];
  for (const item of sourceItems) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
    if (
      normalized.length === 0 &&
      (normalizeTrayItem(item).categorySlug ?? 'smartphones') !==
        primaryCategory
    ) {
      continue;
    }
    const cleanSlug = sanitizeTraySlug(item.slug);
    if (!cleanSlug || seen.has(cleanSlug)) continue;
    seen.add(cleanSlug);
    slugs.push(encodeURIComponent(cleanSlug));
    if (slugs.length >= MAX_COMPARE_ITEMS) break;
  }
  if (slugs.length === 0) {
    return `/compare?cat=${encodeURIComponent(primaryCategory)}`;
  }
  return `/compare?cat=${encodeURIComponent(primaryCategory)}&slugs=${slugs.join(',')}`;
}

/** The id the "skip to the comparison tray" link targets. */
export const COMPARE_TRAY_ID = 'rate-compare-tray';

/**
 * What changed between two tray states, as the message key and the item to
 * name, or null when nothing a user did changed (DOS/Rate#2304).
 */
export function describeTrayChange(
  prev: readonly CompareTrayItem[],
  next: readonly CompareTrayItem[]
): {
  key: 'trayAnnounceAdded' | 'trayAnnounceRemoved' | 'trayAnnounceCleared';
  name: string;
} | null {
  const before = new Set(prev.map((x) => x.slug));
  const after = new Set(next.map((x) => x.slug));
  const added = next.find((x) => !before.has(x.slug));
  if (added) return { key: 'trayAnnounceAdded', name: added.name };
  if (prev.length > 0 && next.length === 0) {
    return { key: 'trayAnnounceCleared', name: '' };
  }
  const removed = prev.find((x) => !after.has(x.slug));
  if (removed) return { key: 'trayAnnounceRemoved', name: removed.name };
  return null;
}

export interface CompareTrayBarProps {
  initialItems?: readonly CompareTrayItem[];
}

export default function CompareTrayBar({ initialItems }: CompareTrayBarProps) {
  const t = useTranslations('compare');
  const locale = useLocale();
  const hasInitialItems = initialItems !== undefined;
  const [items, setItems] = useState<CompareTrayItem[]>(() =>
    initialItems ? normalizeCompareTrayItems(initialItems) : []
  );
  const [collapsed, setCollapsed] = useState(false);
  // What a screen reader hears when the tray changes (DOS/Rate#2304).
  const [announcement, setAnnouncement] = useState('');
  const itemsRef = useRef<CompareTrayItem[]>(items);
  const trayRef = useRef<HTMLDivElement>(null);
  const hasItems = items.length > 0;

  useEffect(() => {
    itemsRef.current = items;
  }, [items]);

  useEffect(() => {
    const sync = () => {
      setItems(getCompareTray());
    };
    // Only a change after mount is announced; the first read is not news.
    const onChange = () => {
      const next = getCompareTray();
      const message = describeTrayChange(itemsRef.current, next);
      if (message) {
        setAnnouncement(
          t(message.key, {
            name: message.name,
            count: next.length,
            max: MAX_COMPARE_ITEMS,
          })
        );
      }
      setItems(next);
    };
    if (!hasInitialItems) {
      sync();
    }
    return subscribeCompareTray(onChange);
  }, [hasInitialItems, t]);

  // The fixed tray covers the foot of the page; keep focused controls clear
  // of it by padding the scroll area by its height (DOS/Rate#2303).
  useEffect(() => {
    const root = document.documentElement;
    const node = trayRef.current;
    if (!hasItems || !node) {
      root.style.removeProperty('scroll-padding-bottom');
      return;
    }
    const apply = () => {
      const { height } = node.getBoundingClientRect();
      root.style.setProperty(
        'scroll-padding-bottom',
        `${Math.ceil(height) + 24}px`
      );
    };
    apply();
    if (typeof ResizeObserver === 'undefined') {
      return () => root.style.removeProperty('scroll-padding-bottom');
    }
    const observer = new ResizeObserver(apply);
    observer.observe(node);
    return () => {
      observer.disconnect();
      root.style.removeProperty('scroll-padding-bottom');
    };
  }, [hasItems, collapsed]);

  useEffect(() => {
    let saved: string | null = null;
    try {
      saved = window.sessionStorage.getItem(COLLAPSED_KEY);
    } catch {
      // Storage blocked: fall back to the viewport default.
    }
    const isPhoneViewport =
      typeof window !== 'undefined' &&
      typeof window.matchMedia === 'function' &&
      window.matchMedia(PHONE_QUERY).matches;
    setCollapsed(saved != null ? saved === '1' : isPhoneViewport);
  }, []);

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

  // The live region stays mounted while the tray is empty so the first item
  // added is announced too.
  const liveRegion = (
    <div
      role="status"
      aria-live="polite"
      data-testid="compare-tray-status"
      className="sr-only"
    >
      {announcement}
    </div>
  );

  if (items.length === 0) {
    return liveRegion;
  }

  const compareHref = buildCompareTrayHref(items);
  const comboCartHref =
    items.length >= 2
      ? buildWatchlistComboHref(
          items.map((item) => item.slug),
          { minItems: 2 }
        )
      : null;

  const handleRemove = (slug: string) => {
    setCompareTray(items.filter((x) => x.slug !== slug));
  };

  return (
    <>
      {liveRegion}
      <div
        ref={trayRef}
        id={COMPARE_TRAY_ID}
        role="region"
        aria-label={t('trayTitle')}
        tabIndex={-1}
        data-testid="compare-tray-bar"
        className="fixed bottom-[0px] left-1/2 z-[1055] mb-[16px] w-full max-w-[960px] -translate-x-1/2 px-[16px] focus:outline-none"
      >
        <Card
          className="rate-scoreboard-dark rate-ink-on-dark overflow-hidden border-[0px]! text-fg-primary shadow-xl"
          style={{ background: 'var(--rate-bg-dark-elevated)' }}
        >
          <div className="px-[16px] py-[8px]">
            <div className="flex flex-wrap items-center justify-between gap-[8px]">
              <div className="flex items-center gap-[8px]">
                <Badge variant="danger" className="rate-tabular">
                  {items.length} / {MAX_COMPARE_ITEMS}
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
                  className="ml-[4px] px-[8px] text-fg-primary"
                >
                  {collapsed ? (
                    <BsChevronUp aria-hidden="true" />
                  ) : (
                    <BsChevronDown aria-hidden="true" />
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
                    onClick={clearCompareTray}
                  >
                    {t('trayClearAll')}
                  </Button>
                )}
                {!collapsed && comboCartHref && (
                  <Button variant="outline" size="sm" asChild>
                    <Link
                      href={comboCartHref}
                      prefetch={false}
                      data-testid="compare-tray-combo-btn"
                    >
                      {t('trayComboCartBtn', { count: items.length })}
                    </Link>
                  </Button>
                )}
                <Button
                  variant="primary"
                  size="sm"
                  asChild
                  className="shadow-xs"
                >
                  <Link href={compareHref}>
                    {t('trayCompareNow', { count: items.length })}
                  </Link>
                </Button>
              </div>
            </div>

            {!collapsed && (
              <div
                id="rate-compare-tray-items"
                className="mt-[8px] grid grid-cols-2 gap-[8px] border-t-[1px] border-solid border-border-subtle pt-[8px] md:grid-cols-4"
              >
                {items.map((item) => (
                  <div key={item.slug} className="min-w-0">
                    <div className="relative flex items-center gap-[8px] rounded-[var(--rate-radius-btn)] border-[1px] border-solid border-border-subtle bg-[var(--rate-glass-bg)] p-[8px]">
                      <div className="hidden h-[40px] w-[40px] shrink-0 items-center justify-center rounded-[6px] border-[1px] border-solid border-border-subtle bg-surface p-[3px] sm:flex">
                        <ProductImage
                          loading="lazy"
                          decoding="async"
                          src={item.thumbnail}
                          alt={item.name}
                          className="max-h-full max-w-full object-contain"
                          fallback={
                            <ImagePlaceholder
                              category={item.categoryPath}
                              size="fill"
                            />
                          }
                        />
                      </div>
                      <div className="min-w-0 flex-1 overflow-hidden">
                        <div
                          className="truncate text-[13px] font-semibold text-fg-primary"
                          title={item.name}
                        >
                          {item.name}
                        </div>
                        <div className="rate-tabular text-[13px] font-bold whitespace-nowrap text-ink-warning">
                          {formatCompareTrayPriceDisplay(
                            item.min_price,
                            locale,
                            resolveListingPriceCurrency({
                              categorySlug:
                                item.categorySlug ??
                                (typeof item.categoryPath === 'string'
                                  ? item.categoryPath.replace(/^\//, '')
                                  : undefined),
                            }),
                            item.categorySlug ??
                              (typeof item.categoryPath === 'string'
                                ? item.categoryPath.replace(/^\//, '')
                                : undefined)
                          )}
                        </div>
                      </div>
                      <button
                        type="button"
                        onClick={() => handleRemove(item.slug)}
                        className="rate-remove-target inline-flex min-h-[44px] min-w-[44px] shrink-0 cursor-pointer items-center justify-center rounded-[var(--rate-radius-btn)] border-[0px] bg-[transparent] p-[0px] text-[16px] text-fg-primary transition-colors hover:bg-elevated hover:text-ink-primary focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus-ring"
                        title={t('trayRemoveTitle')}
                        aria-label={t('trayRemoveAria', { name: item.name })}
                      >
                        <span aria-hidden="true">×</span>
                      </button>
                    </div>
                  </div>
                ))}
              </div>
            )}
          </div>
        </Card>
      </div>
    </>
  );
}
