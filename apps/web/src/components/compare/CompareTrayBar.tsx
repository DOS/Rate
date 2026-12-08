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
import { listingCurrencyForCategory } from '@/lib/listing-price-currency';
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
const LONE_SURROGATE_RE =
  /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g;
const ARRAY_INDEX_RE = /^(?:0|[1-9]\d*)$/;
const PROTO_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const UNSAFE_THUMB_SCHEME_RE = /^(?:javascript|data|vbscript):/i;
const MAX_INSPECTED_TRAY_ITEMS = 64;

function sliceUtf16Safe(value: string, maxLen: number): string {
  if (value.length <= maxLen) return value;
  let end = maxLen;
  const code = value.charCodeAt(end - 1);
  if (code >= 0xd800 && code <= 0xdbff) end -= 1;
  return end > 0 ? value.slice(0, end) : '';
}

function safeIsArray(value: unknown): value is readonly unknown[] {
  try {
    return Array.isArray(value);
  } catch {
    return false;
  }
}

function forEachSafeArrayEntry(
  list: unknown,
  visitor: (entry: unknown) => boolean | void
): void {
  if (!safeIsArray(list)) return;
  let len = 0;
  try {
    const rawLen = list.length;
    if (
      typeof rawLen !== 'number' ||
      !Number.isSafeInteger(rawLen) ||
      rawLen <= 0
    ) {
      return;
    }
    len = rawLen;
  } catch {
    return;
  }
  let keys: string[];
  try {
    keys = Object.keys(list);
  } catch {
    return;
  }
  let visited = 0;
  for (let i = 0; i < keys.length; i += 1) {
    const k = keys[i]!;
    if (!ARRAY_INDEX_RE.test(k)) continue;
    const idx = Number(k);
    if (!Number.isSafeInteger(idx) || idx < 0 || idx >= len) continue;
    visited += 1;
    if (visited > MAX_INSPECTED_TRAY_ITEMS) break;
    let entry: unknown;
    try {
      entry = list[idx];
    } catch {
      continue;
    }
    if (visitor(entry) === false) break;
  }
}

export function readSafeTrayBarProp(item: unknown, key: string): unknown {
  if (!item || typeof item !== 'object' || PROTO_KEYS.has(key.toLowerCase())) {
    return undefined;
  }
  try {
    if (Array.isArray(item) || !Object.hasOwn(item, key)) return undefined;
    return (item as Record<string, unknown>)[key];
  } catch {
    return undefined;
  }
}

export function sanitizeTrayBarText(value: unknown, maxLen = 200): string {
  if (typeof value !== 'string') return '';
  const bounded = value.length > 4_096 ? sliceUtf16Safe(value, 4_096) : value;
  const cleaned = bounded
    .replace(LONE_SURROGATE_RE, '')
    .replace(/[\r\n\t]+/g, ' ')
    .replace(/\p{Cc}+/gu, '')
    .replace(/\s+/g, ' ')
    .trim();
  return sliceUtf16Safe(cleaned, maxLen);
}

export function sanitizeTrayBarPath(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const bounded = value.length > 512 ? sliceUtf16Safe(value, 512) : value;
  const cleaned = bounded
    .replace(LONE_SURROGATE_RE, '')
    .replace(/\p{Cc}+/gu, '')
    .trim()
    .replace(/^\/+/, '');
  if (
    !cleaned ||
    /\s/.test(cleaned) ||
    cleaned.includes('\\') ||
    cleaned.includes('..')
  ) {
    return undefined;
  }
  return sliceUtf16Safe(cleaned, 128) || undefined;
}

export function sanitizeTrayBarThumbnail(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const bounded = value.length > 2_048 ? sliceUtf16Safe(value, 2_048) : value;
  const cleaned = bounded
    .replace(LONE_SURROGATE_RE, '')
    .replace(/\p{Cc}+/gu, '')
    .trim();
  if (
    !cleaned ||
    cleaned.startsWith('//') ||
    UNSAFE_THUMB_SCHEME_RE.test(cleaned)
  ) {
    return null;
  }
  return cleaned;
}

export function sanitizeTrayFinitePrice(
  value: unknown,
  currency?: string | null
): number {
  const safe = sanitizeTrayPriceVnd(value, currency);
  if (typeof safe !== 'number' || !Number.isFinite(safe) || safe <= 0) {
    return 0;
  }
  return Object.is(safe, -0) ? 0 : safe;
}

export function formatCompareTrayPriceVnd(
  value: unknown,
  locale?: string | null,
  currency?: string | null,
  categorySlug?: string | null
): string {
  const safe = sanitizeTrayFinitePrice(value, currency);
  const safeLocale = typeof locale === 'string' ? locale : undefined;
  const safeCurrency =
    typeof currency === 'string' && currency.trim() ? currency : undefined;
  const safeCat =
    typeof categorySlug === 'string' && categorySlug.trim()
      ? categorySlug
      : undefined;
  try {
    return safeCurrency || safeCat
      ? formatListingPrice(safe, safeCurrency ?? 'VND', safeLocale, {
          categorySlug: safeCat,
        })
      : formatPriceVnd(safe, safeLocale);
  } catch {
    return '0';
  }
}

export function formatCompareTrayPriceDisplay(
  value: unknown,
  locale?: string | null,
  currency?: string | null,
  categorySlug?: string | null
): string {
  const safePrice = sanitizeTrayFinitePrice(value, currency);
  if (safePrice <= 0) return '-';
  const safeLocale = typeof locale === 'string' ? locale : undefined;
  const safeCurrency =
    typeof currency === 'string' && currency.trim() ? currency : undefined;
  const safeCat =
    typeof categorySlug === 'string' && categorySlug.trim()
      ? categorySlug
      : undefined;
  try {
    return safeCurrency || safeCat
      ? formatListingPrice(safePrice, safeCurrency ?? 'VND', safeLocale, {
          categorySlug: safeCat,
        })
      : formatPriceVnd(safePrice, safeLocale);
  } catch {
    return '-';
  }
}

export function resolveCompareTrayPrimaryCategory(
  items: readonly CompareTrayItem[]
): CanonicalCategorySlug {
  if (!safeIsArray(items)) return 'smartphones';
  const normalized = normalizeCompareTrayItems(items);
  if (normalized.length > 0 && normalized[0]!.categorySlug) {
    return normalized[0]!.categorySlug;
  }
  let firstWithSlug: CompareTrayItem | undefined;
  let firstObj: CompareTrayItem | undefined;
  forEachSafeArrayEntry(items, (entry) => {
    if (!entry || typeof entry !== 'object' || safeIsArray(entry)) return;
    if (!firstObj) firstObj = entry as CompareTrayItem;
    if (sanitizeTraySlug(readSafeTrayBarProp(entry, 'slug'))) {
      firstWithSlug = entry as CompareTrayItem;
      return false;
    }
  });
  const first = firstWithSlug ?? firstObj;
  if (!first) return 'smartphones';
  return normalizeTrayItem(first).categorySlug ?? 'smartphones';
}

export function buildCompareTrayHref(
  items: readonly CompareTrayItem[]
): string {
  if (!safeIsArray(items)) {
    return '/compare?cat=smartphones';
  }
  const normalized = normalizeCompareTrayItems(items);
  const primaryCategory =
    normalized[0]?.categorySlug ?? resolveCompareTrayPrimaryCategory(items);
  const sourceItems = normalized.length > 0 ? normalized : items;
  const seen = new Set<string>();
  const slugs: string[] = [];
  forEachSafeArrayEntry(sourceItems, (item) => {
    if (!item || typeof item !== 'object' || safeIsArray(item)) return;
    if (
      normalized.length === 0 &&
      (normalizeTrayItem(item as CompareTrayItem).categorySlug ??
        'smartphones') !== primaryCategory
    ) {
      return;
    }
    const cleanSlug = sanitizeTraySlug(readSafeTrayBarProp(item, 'slug'));
    if (!cleanSlug || seen.has(cleanSlug)) return;
    seen.add(cleanSlug);
    slugs.push(encodeURIComponent(cleanSlug));
    if (slugs.length >= MAX_COMPARE_ITEMS) return false;
  });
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
  const prevEntries: Array<{ slug: string; name: string }> = [];
  const nextEntries: Array<{ slug: string; name: string }> = [];
  forEachSafeArrayEntry(prev, (entry) => {
    const slug = sanitizeTraySlug(readSafeTrayBarProp(entry, 'slug'));
    if (!slug) return;
    prevEntries.push({
      slug,
      name: sanitizeTrayBarText(readSafeTrayBarProp(entry, 'name')),
    });
  });
  forEachSafeArrayEntry(next, (entry) => {
    const slug = sanitizeTraySlug(readSafeTrayBarProp(entry, 'slug'));
    if (!slug) return;
    nextEntries.push({
      slug,
      name: sanitizeTrayBarText(readSafeTrayBarProp(entry, 'name')),
    });
  });
  const before = new Set(prevEntries.map((x) => x.slug));
  const after = new Set(nextEntries.map((x) => x.slug));
  const added = nextEntries.find((x) => !before.has(x.slug));
  if (added) return { key: 'trayAnnounceAdded', name: added.name };
  if (prevEntries.length > 0 && nextEntries.length === 0) {
    return { key: 'trayAnnounceCleared', name: '' };
  }
  const removed = prevEntries.find((x) => !after.has(x.slug));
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
  const [items, setItems] = useState<CompareTrayItem[]>(() => {
    if (!initialItems) return [];
    try {
      return normalizeCompareTrayItems(initialItems);
    } catch {
      return [];
    }
  });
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
      try {
        setItems(getCompareTray());
      } catch {
        setItems([]);
      }
    };
    // Only a change after mount is announced; the first read is not news.
    const onChange = () => {
      let next: CompareTrayItem[] = [];
      try {
        next = getCompareTray();
      } catch {
        next = [];
      }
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
    try {
      return subscribeCompareTray(onChange);
    } catch {
      return undefined;
    }
  }, [hasInitialItems, t]);

  // The fixed tray covers the foot of the page; keep focused controls clear
  // of it by padding the scroll area by its height (DOS/Rate#2303).
  useEffect(() => {
    const root = document.documentElement;
    const node = trayRef.current;
    const clearPad = () => {
      try {
        root.style.removeProperty('scroll-padding-bottom');
      } catch {
        // Ignore style errors in restricted DOM environments.
      }
    };
    if (!hasItems || !node) {
      clearPad();
      return;
    }
    const apply = () => {
      try {
        const { height } = node.getBoundingClientRect();
        if (Number.isFinite(height) && height >= 0) {
          root.style.setProperty(
            'scroll-padding-bottom',
            `${Math.ceil(height) + 24}px`
          );
        }
      } catch {
        // Ignore layout/style errors.
      }
    };
    apply();
    if (typeof ResizeObserver === 'undefined') {
      return clearPad;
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
        clearPad();
      };
    } catch {
      return clearPad;
    }
  }, [hasItems, collapsed]);

  useEffect(() => {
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

  let compareHref = '/compare?cat=smartphones';
  try {
    compareHref = buildCompareTrayHref(items);
  } catch {
    compareHref = '/compare?cat=smartphones';
  }
  let comboCartHref: string | null = null;
  if (items.length >= 2) {
    try {
      comboCartHref = buildWatchlistComboHref(
        items.map((item) =>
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
        items.filter(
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
                    onClick={handleClear}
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
                {items.map((item) => {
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
                          className="rate-remove-target inline-flex min-h-[44px] min-w-[44px] shrink-0 cursor-pointer items-center justify-center rounded-[var(--rate-radius-btn)] border-[0px] bg-[transparent] p-[0px] text-[16px] text-fg-primary transition-colors hover:bg-elevated hover:text-ink-primary focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus-ring"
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
    </>
  );
}
