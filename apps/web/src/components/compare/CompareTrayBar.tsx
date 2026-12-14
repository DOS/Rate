'use client';

import { Suspense, lazy, useEffect, useRef, useState } from 'react';
import { useTranslations } from 'next-intl';
import type { CanonicalCategorySlug } from '@/lib/rate-domain-shell';
import {
  type CompareTrayItem,
  getCompareTray,
  MAX_COMPARE_ITEMS,
  normalizeCompareTrayItems,
  normalizeTrayItem,
  sanitizeTrayPriceVnd,
  sanitizeTraySlug,
  subscribeCompareTray,
} from './compare-tray';
import { formatListingPrice, formatPriceVnd } from '@/lib/locale-format';
import {
  CONTROL_CHARS_RE,
  forEachOwnArrayEntry,
  normalizeZero,
  readSafeOwnProp,
  safeIsArray,
  sanitizeInlineText,
  sliceUtf16Safe,
  stripLoneSurrogates,
} from '@/lib/client-guards';

const LazyCompareTrayBarContent = lazy(() => import('./CompareTrayBarContent'));

const UNSAFE_THUMB_SCHEME_RE = /^(?:javascript|data|vbscript):/i;
const MAX_INSPECTED_TRAY_ITEMS = 64;

export function readSafeTrayBarProp(item: unknown, key: string): unknown {
  return readSafeOwnProp(item, key);
}

export function sanitizeTrayBarText(value: unknown, maxLen = 200): string {
  return sanitizeInlineText(value, maxLen, true);
}

export function sanitizeTrayBarPath(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const bounded = value.length > 512 ? sliceUtf16Safe(value, 512) : value;
  const cleaned = stripLoneSurrogates(bounded)
    .replace(CONTROL_CHARS_RE, '')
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
  const cleaned = stripLoneSurrogates(bounded)
    .replace(CONTROL_CHARS_RE, '')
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
  return normalizeZero(safe);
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
  forEachOwnArrayEntry(items, MAX_INSPECTED_TRAY_ITEMS, (entry) => {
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
  forEachOwnArrayEntry(sourceItems, MAX_INSPECTED_TRAY_ITEMS, (item) => {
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
  forEachOwnArrayEntry(prev, MAX_INSPECTED_TRAY_ITEMS, (entry) => {
    const slug = sanitizeTraySlug(readSafeTrayBarProp(entry, 'slug'));
    if (!slug) return;
    prevEntries.push({
      slug,
      name: sanitizeTrayBarText(readSafeTrayBarProp(entry, 'name')),
    });
  });
  forEachOwnArrayEntry(next, MAX_INSPECTED_TRAY_ITEMS, (entry) => {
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
  const hasInitialItems = initialItems !== undefined;
  const [items, setItems] = useState<CompareTrayItem[]>(() => {
    if (!initialItems) return [];
    try {
      return normalizeCompareTrayItems(initialItems);
    } catch {
      return [];
    }
  });
  // What a screen reader hears when the tray changes (DOS/Rate#2304).
  const [announcement, setAnnouncement] = useState('');
  const itemsRef = useRef<CompareTrayItem[]>(items);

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

  return (
    <>
      {liveRegion}
      <Suspense fallback={null}>
        <LazyCompareTrayBarContent items={items} />
      </Suspense>
    </>
  );
}
