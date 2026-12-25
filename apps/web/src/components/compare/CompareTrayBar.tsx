'use client';

import {
  Component,
  Suspense,
  lazy,
  useEffect,
  useRef,
  useState,
  type ReactNode,
} from 'react';
import { useTranslations } from 'next-intl';
import type { CanonicalCategorySlug } from '@/lib/rate-domain-shell';
import type { CompareTrayItem } from './compare-tray';
import {
  MAX_COMPARE_TRAY_ITEMS,
  hasCompareTrayItems,
  readCompareTrayPresenceEntries,
  sanitizeTrayPresenceName,
  sanitizeTrayPresenceSlug,
  subscribeCompareTrayPresence,
  type CompareTrayPresenceEntry,
} from './compare-tray-presence';
import { formatListingPrice, formatPriceVnd } from '@/lib/locale-format';
import {
  CONTROL_CHARS_RE,
  forEachOwnArrayEntry,
  isPlainRecord,
  normalizeZero,
  readSafeOwnProp,
  safeIsArray,
  sanitizeInlineText,
  sanitizeLoneSurrogates,
  sliceUtf16Safe,
  stripLoneSurrogates,
} from '@/lib/client-guards';

let LazyCompareTrayBarContent = lazy(() => import('./CompareTrayBarContent'));

function resetLazyCompareTrayBarContent(): void {
  LazyCompareTrayBarContent = lazy(() => import('./CompareTrayBarContent'));
}

/**
 * Caches a resolved dynamic module while clearing rejected in-flight promises
 * so subsequent tray events can recover from offline or stale-chunk errors
 * (DOS/Rate#4881).
 */
export function createRetryableModuleLoader<T>(
  loader: () => Promise<T>
): () => Promise<T> {
  let cached: T | null = null;
  let inFlight: Promise<T> | null = null;
  return () => {
    if (cached !== null) {
      return Promise.resolve(cached);
    }
    if (!inFlight) {
      inFlight = Promise.resolve()
        .then(loader)
        .then((mod) => {
          cached = mod;
          return mod;
        })
        .catch((err) => {
          inFlight = null;
          throw err;
        });
    }
    return inFlight;
  };
}

const loadCompareTrayModule = createRetryableModuleLoader(
  () => import('./compare-tray')
);

const UNSAFE_THUMB_SCHEME_RE = /^(?:javascript|data|vbscript):/i;
const HAS_CONTROL_CHAR_RE = /\p{Cc}/u;
const HAS_LONE_SURROGATE_RE =
  /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;
const RADIX_PREFIX_RE = /^[+-]?0[xbo]/i;
const MAX_INSPECTED_TRAY_ITEMS = 64;
const MAX_RAW_PRICE_LEN = 64;
const MAX_RAW_PATH_LEN = 512;
const MAX_VALID_TRAY_VND_PRICE = 1_000_000_000;

const CANONICAL_TRAY_CATEGORIES: ReadonlySet<CanonicalCategorySlug> = new Set([
  'smartphones',
  'tablets',
  'laptops',
  'smartwatches',
  'earbuds',
  'tvs',
  'air-conditioners',
  'refrigerators',
  'washing-machines',
  'air-purifiers',
  'bank-savings',
  'internet-telecom',
  'supplements',
  'cosmetics',
  'mother-baby',
  'restaurants',
  'cafes',
  'hotels',
  'homestays',
  'dental-clinics',
  'gyms-fitness',
  'spas-aesthetics',
  'english-centers',
  'credit-cards',
  'monitors',
  'cameras',
  'vps-hosting',
  'real-estate-projects',
  'real-estate-developers',
  'real-estate-contractors',
  'property-management',
  'chains',
  'banks',
  'bank-branches',
  'hosting-providers',
  'telecom-providers',
  'hospitals-clinics',
  'schools',
]);

function isCanonicalTrayCategory(
  value: unknown
): value is CanonicalCategorySlug {
  return (
    typeof value === 'string' &&
    CANONICAL_TRAY_CATEGORIES.has(value as CanonicalCategorySlug)
  );
}

function trimOuterSlashes(value: string): string {
  let start = 0;
  let end = value.length;
  while (start < end && value.charCodeAt(start) === 0x2f) {
    start += 1;
  }
  while (end > start && value.charCodeAt(end - 1) === 0x2f) {
    end -= 1;
  }
  return value.slice(start, end);
}

function parseLightweightTrayCategorySlugFromPath(
  categoryPath: unknown
): CanonicalCategorySlug | undefined {
  if (
    typeof categoryPath !== 'string' ||
    categoryPath.length > MAX_RAW_PATH_LEN ||
    HAS_LONE_SURROGATE_RE.test(categoryPath)
  ) {
    return undefined;
  }
  const withoutQueryOrHash =
    categoryPath.replace(CONTROL_CHARS_RE, '').trim().split(/[?#]/, 1)[0] ?? '';
  if (
    !withoutQueryOrHash ||
    /\s/.test(withoutQueryOrHash) ||
    withoutQueryOrHash.includes(':') ||
    withoutQueryOrHash.startsWith('//') ||
    withoutQueryOrHash.includes('\\')
  ) {
    return undefined;
  }
  const trimmed = trimOuterSlashes(withoutQueryOrHash).toLowerCase();
  if (!trimmed) return undefined;
  const segments = trimmed.split('/');
  if (
    segments.some(
      (seg) => !seg || seg === '.' || seg === '..' || /%2e/i.test(seg)
    )
  ) {
    return undefined;
  }
  if (segments.length <= 2 && isCanonicalTrayCategory(segments[0])) {
    return segments[0];
  }
  if (
    segments.length <= 3 &&
    (segments[0] === 'vi' || segments[0] === 'en' || segments[0] === 'cs') &&
    isCanonicalTrayCategory(segments[1])
  ) {
    return segments[1];
  }
  return undefined;
}

function resolveExplicitItemCategory(
  item: unknown
): CanonicalCategorySlug | undefined {
  const rawCategorySlug = readSafeTrayBarProp(item, 'categorySlug');
  const explicitSlug =
    typeof rawCategorySlug === 'string' && rawCategorySlug.length <= 128
      ? sanitizeLoneSurrogates(rawCategorySlug)
          .replace(CONTROL_CHARS_RE, '')
          .trim()
          .toLowerCase()
      : '';
  if (isCanonicalTrayCategory(explicitSlug)) {
    return explicitSlug;
  }
  return parseLightweightTrayCategorySlugFromPath(
    readSafeTrayBarProp(item, 'categoryPath')
  );
}

/**
 * Lightweight category resolution for normalized tray items; falls back to
 * `'smartphones'` when neither `categorySlug` nor `categoryPath` is present
 * (avoiding eager `rate-domain-shell` keyword inference).
 */
function resolveLightweightItemCategory(item: unknown): CanonicalCategorySlug {
  return resolveExplicitItemCategory(item) ?? 'smartphones';
}

function normalizeInitialTrayItems(
  initialItems: readonly CompareTrayItem[] | undefined
): CompareTrayItem[] {
  if (!initialItems || !safeIsArray(initialItems)) return [];
  const normalized: CompareTrayItem[] = [];
  const seen = new Set<string>();
  let primaryCategory: CanonicalCategorySlug | undefined;
  forEachOwnArrayEntry(initialItems, MAX_INSPECTED_TRAY_ITEMS, (entry) => {
    if (!isPlainRecord(entry)) return;
    const slug = sanitizeTrayPresenceSlug(readSafeTrayBarProp(entry, 'slug'));
    const name = sanitizeTrayPresenceName(readSafeTrayBarProp(entry, 'name'));
    if (!slug || !name || seen.has(slug)) return;
    const explicitCategory = resolveExplicitItemCategory(entry);
    const effectiveCategory = explicitCategory ?? 'smartphones';
    if (!primaryCategory) {
      primaryCategory = effectiveCategory;
    } else if (effectiveCategory !== primaryCategory) {
      return;
    }
    const rawCurrency = readSafeTrayBarProp(entry, 'currency');
    const explicitCurrencyToken =
      typeof rawCurrency === 'string' && rawCurrency.length <= 32
        ? rawCurrency.trim().toUpperCase()
        : '';
    const currency: 'VND' | 'PCT' | undefined =
      explicitCurrencyToken === 'VND' || explicitCurrencyToken === 'PCT'
        ? explicitCurrencyToken
        : effectiveCategory === 'bank-savings'
          ? 'PCT'
          : undefined;
    const rawCategoryPath = readSafeTrayBarProp(entry, 'categoryPath');
    const item: CompareTrayItem = {
      slug,
      name,
      brand: sanitizeTrayBarText(readSafeTrayBarProp(entry, 'brand'), 80),
      thumbnail: sanitizeTrayBarThumbnail(
        readSafeTrayBarProp(entry, 'thumbnail')
      ),
      min_price: sanitizeTrayFinitePrice(
        readSafeTrayBarProp(entry, 'min_price'),
        currency
      ),
    };
    if (explicitCategory !== undefined) {
      item.categorySlug = explicitCategory;
    }
    if (currency !== undefined) {
      item.currency = currency;
    }
    if (typeof rawCategoryPath === 'string' && explicitCategory !== undefined) {
      item.categoryPath = `/${explicitCategory}`;
    }
    seen.add(slug);
    normalized.push(item);
    if (normalized.length >= MAX_COMPARE_TRAY_ITEMS) return false;
  });
  return normalized;
}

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
  const isPct =
    typeof currency === 'string' &&
    currency.length <= 32 &&
    currency.trim().toUpperCase() === 'PCT';
  const roundVal = (n: number) =>
    normalizeZero(isPct ? Math.round(n * 100) / 100 : Math.round(n));
  if (typeof value === 'number') {
    if (
      !Number.isFinite(value) ||
      value <= 0 ||
      value > MAX_VALID_TRAY_VND_PRICE
    ) {
      return 0;
    }
    return roundVal(value);
  }
  if (typeof value === 'string') {
    if (
      value.length > MAX_RAW_PRICE_LEN ||
      HAS_CONTROL_CHAR_RE.test(value) ||
      HAS_LONE_SURROGATE_RE.test(value)
    ) {
      return 0;
    }
    const cleaned = value.trim();
    if (!cleaned || RADIX_PREFIX_RE.test(cleaned)) {
      return 0;
    }
    const num = Number(cleaned);
    if (!Number.isFinite(num) || num <= 0 || num > MAX_VALID_TRAY_VND_PRICE) {
      return 0;
    }
    return roundVal(num);
  }
  return 0;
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
  let firstValid: unknown;
  let firstWithSlug: unknown;
  let firstObj: unknown;
  forEachOwnArrayEntry(items, MAX_INSPECTED_TRAY_ITEMS, (entry) => {
    if (!entry || typeof entry !== 'object' || safeIsArray(entry)) return;
    if (!firstObj) firstObj = entry;
    const slug = sanitizeTrayPresenceSlug(readSafeTrayBarProp(entry, 'slug'));
    if (!slug) return;
    if (!firstWithSlug) firstWithSlug = entry;
    const name = sanitizeTrayPresenceName(readSafeTrayBarProp(entry, 'name'));
    if (name && isPlainRecord(entry)) {
      firstValid = entry;
      return false;
    }
  });
  const chosen = firstValid ?? firstWithSlug ?? firstObj;
  if (!chosen) return 'smartphones';
  return resolveLightweightItemCategory(chosen);
}

export function buildCompareTrayHref(
  items: readonly CompareTrayItem[]
): string {
  if (!safeIsArray(items)) {
    return '/compare?cat=smartphones';
  }
  const primaryCategory = resolveCompareTrayPrimaryCategory(items);
  const validSlugs: string[] = [];
  const validSeen = new Set<string>();
  const fallbackSlugs: string[] = [];
  const fallbackSeen = new Set<string>();
  forEachOwnArrayEntry(items, MAX_INSPECTED_TRAY_ITEMS, (item) => {
    if (!item || typeof item !== 'object' || safeIsArray(item)) return;
    const cleanSlug = sanitizeTrayPresenceSlug(
      readSafeTrayBarProp(item, 'slug')
    );
    if (!cleanSlug) return;
    if (resolveLightweightItemCategory(item) !== primaryCategory) return;
    const encodedSlug = encodeURIComponent(cleanSlug);
    if (
      fallbackSlugs.length < MAX_COMPARE_TRAY_ITEMS &&
      !fallbackSeen.has(cleanSlug)
    ) {
      fallbackSeen.add(cleanSlug);
      fallbackSlugs.push(encodedSlug);
    }
    const cleanName = sanitizeTrayPresenceName(
      readSafeTrayBarProp(item, 'name')
    );
    if (
      cleanName &&
      isPlainRecord(item) &&
      validSlugs.length < MAX_COMPARE_TRAY_ITEMS &&
      !validSeen.has(cleanSlug)
    ) {
      validSeen.add(cleanSlug);
      validSlugs.push(encodedSlug);
    }
    if (validSlugs.length >= MAX_COMPARE_TRAY_ITEMS) return false;
  });
  const slugs = validSlugs.length > 0 ? validSlugs : fallbackSlugs;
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
  prev: readonly Pick<CompareTrayItem, 'slug' | 'name'>[],
  next: readonly Pick<CompareTrayItem, 'slug' | 'name'>[]
): {
  key: 'trayAnnounceAdded' | 'trayAnnounceRemoved' | 'trayAnnounceCleared';
  name: string;
} | null {
  const prevEntries: Array<{ slug: string; name: string }> = [];
  const nextEntries: Array<{ slug: string; name: string }> = [];
  forEachOwnArrayEntry(prev, MAX_INSPECTED_TRAY_ITEMS, (entry) => {
    const slug = sanitizeTrayPresenceSlug(readSafeTrayBarProp(entry, 'slug'));
    if (!slug) return;
    prevEntries.push({
      slug,
      name: sanitizeTrayBarText(readSafeTrayBarProp(entry, 'name')),
    });
  });
  forEachOwnArrayEntry(next, MAX_INSPECTED_TRAY_ITEMS, (entry) => {
    const slug = sanitizeTrayPresenceSlug(readSafeTrayBarProp(entry, 'slug'));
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

export interface CompareTrayBarErrorBoundaryProps {
  readonly onChunkError?: () => void;
  readonly children?: ReactNode;
}

interface CompareTrayBarErrorBoundaryState {
  readonly hasError: boolean;
}

/**
 * Isolates dynamic chunk load failures (offline or stale deployment 404) so
 * the page stays functional and the `aria-live` region stays mounted while
 * resetting the lazy loader for the next tray interaction (DOS/Rate#4881).
 */
export class CompareTrayBarErrorBoundary extends Component<
  CompareTrayBarErrorBoundaryProps,
  CompareTrayBarErrorBoundaryState
> {
  state: CompareTrayBarErrorBoundaryState = { hasError: false };

  static getDerivedStateFromError(): CompareTrayBarErrorBoundaryState {
    return { hasError: true };
  }

  override componentDidCatch(): void {
    try {
      this.props.onChunkError?.();
    } catch {
      // Ignore recovery callback errors.
    }
  }

  override render() {
    if (this.state.hasError) {
      return null;
    }
    return this.props.children;
  }
}

export interface CompareTrayBarProps {
  initialItems?: readonly CompareTrayItem[];
}

export default function CompareTrayBar({ initialItems }: CompareTrayBarProps) {
  const t = useTranslations('compare');
  const hasInitialItems = initialItems !== undefined;
  const [items, setItems] = useState<CompareTrayItem[]>(() =>
    normalizeInitialTrayItems(initialItems)
  );
  // What a screen reader hears when the tray changes (DOS/Rate#2304).
  const [announcement, setAnnouncement] = useState('');
  const [contentRetryKey, setContentRetryKey] = useState(0);
  const itemsRef = useRef<CompareTrayItem[]>(items);
  const hasBaselineRef = useRef(hasInitialItems);
  const mountPresenceRef = useRef<readonly CompareTrayPresenceEntry[]>([]);
  const syncVersionRef = useRef(0);
  const contentChunkFailedRef = useRef(false);
  const attachOnlineRecoveryRef = useRef<(() => void) | null>(null);

  useEffect(() => {
    itemsRef.current = items;
  }, [items]);

  useEffect(() => {
    let cancelled = false;

    const commitItems = (next: CompareTrayItem[], shouldAnnounce: boolean) => {
      if (cancelled) return;
      const prev: readonly Pick<CompareTrayItem, 'slug' | 'name'>[] =
        hasBaselineRef.current ? itemsRef.current : mountPresenceRef.current;
      hasBaselineRef.current = true;
      if (shouldAnnounce) {
        const message = describeTrayChange(prev, next);
        if (message) {
          setAnnouncement(
            t(message.key, {
              name: message.name,
              count: next.length,
              max: MAX_COMPARE_TRAY_ITEMS,
            })
          );
        }
      }
      itemsRef.current = next;
      setItems(next);
      if (next.length > 0 && contentChunkFailedRef.current) {
        contentChunkFailedRef.current = false;
        setContentRetryKey((prevKey) => prevKey + 1);
      }
    };

    const syncFromStorage = (shouldAnnounce: boolean) => {
      const version = ++syncVersionRef.current;
      let present = false;
      try {
        present = hasCompareTrayItems();
      } catch {
        present = false;
      }
      if (!present) {
        const prevCount = hasBaselineRef.current
          ? itemsRef.current.length
          : mountPresenceRef.current.length;
        if (prevCount === 0 && itemsRef.current.length === 0) {
          hasBaselineRef.current = true;
          return;
        }
        commitItems([], shouldAnnounce);
        return;
      }
      void loadCompareTrayModule()
        .then((mod) => {
          if (cancelled || version !== syncVersionRef.current) return;
          let next: CompareTrayItem[] = [];
          try {
            next = mod.getCompareTray();
          } catch {
            next = [];
          }
          commitItems(next, shouldAnnounce);
        })
        .catch(() => {
          // Keep live region mounted; loader resets its rejected promise so
          // a subsequent tray event or online recovery retries cleanly.
          attachOnlineRecovery();
        });
    };

    let onlineListenerAttached = false;
    const detachOnlineRecovery = () => {
      if (!onlineListenerAttached || typeof window === 'undefined') return;
      onlineListenerAttached = false;
      try {
        window.removeEventListener('online', handleOnlineRecovery);
      } catch {
        // Ignore cleanup errors.
      }
    };
    function handleOnlineRecovery() {
      detachOnlineRecovery();
      if (cancelled) return;
      if (contentChunkFailedRef.current && itemsRef.current.length > 0) {
        contentChunkFailedRef.current = false;
        setContentRetryKey((prevKey) => prevKey + 1);
      }
      syncFromStorage(false);
    }
    const attachOnlineRecovery = () => {
      if (
        cancelled ||
        onlineListenerAttached ||
        typeof window === 'undefined' ||
        typeof window.addEventListener !== 'function'
      ) {
        return;
      }
      try {
        window.addEventListener('online', handleOnlineRecovery, { once: true });
        onlineListenerAttached = true;
      } catch {
        // Ignore listener errors in restricted environments.
      }
    };
    attachOnlineRecoveryRef.current = attachOnlineRecovery;

    if (!hasInitialItems) {
      let initiallyPresent = false;
      try {
        initiallyPresent = hasCompareTrayItems();
      } catch {
        initiallyPresent = false;
      }
      if (initiallyPresent) {
        try {
          mountPresenceRef.current = readCompareTrayPresenceEntries();
        } catch {
          mountPresenceRef.current = [];
        }
        syncFromStorage(false);
      } else {
        hasBaselineRef.current = true;
        mountPresenceRef.current = [];
      }
    }

    // Only a change after mount is announced; the first read is not news.
    const onChange = () => {
      syncFromStorage(true);
    };

    let unsubscribe: (() => void) | undefined;
    try {
      unsubscribe = subscribeCompareTrayPresence(onChange);
    } catch {
      unsubscribe = undefined;
    }

    return () => {
      cancelled = true;
      attachOnlineRecoveryRef.current = null;
      detachOnlineRecovery();
      try {
        unsubscribe?.();
      } catch {
        // Ignore unsubscribe errors.
      }
    };
  }, [hasInitialItems, t]);

  const handleContentChunkError = () => {
    contentChunkFailedRef.current = true;
    resetLazyCompareTrayBarContent();
    attachOnlineRecoveryRef.current?.();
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

  return (
    <>
      {liveRegion}
      <CompareTrayBarErrorBoundary
        key={contentRetryKey}
        onChunkError={handleContentChunkError}
      >
        <Suspense fallback={null}>
          <LazyCompareTrayBarContent items={items} />
        </Suspense>
      </CompareTrayBarErrorBoundary>
    </>
  );
}
