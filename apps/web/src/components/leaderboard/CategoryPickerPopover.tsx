'use client';

import {
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
} from 'react';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import {
  CONTROL_CHARS_RE,
  HAS_CONTROL_CHAR_RE,
  HAS_LONE_SURROGATE_RE,
  UNSAFE_OBJECT_KEYS,
  appendItem,
  forEachOwnArrayEntry,
  isPlainRecord,
  normalizeZero,
  readSafeOwnProp,
  safeIsArray,
  sliceUtf16Safe,
  stripLoneSurrogates,
} from '@/lib/client-guards';
import type { CanonicalCategorySlug } from '@/lib/rate-domain-shell';
import {
  LEADERBOARD_MACRO_GROUP_ORDER,
  formatCompactViewCount,
  getCategoryMacroGroup,
  normalizeCategorySearchText,
  type LeaderboardMacroGroupId,
} from '@/lib/leaderboard-hub';
import { LeaderboardIcon, type LeaderboardIconName } from './LeaderboardIcon';
import styles from './CategoryPickerPopover.module.css';

export interface CategoryPickerOption {
  readonly slug: CanonicalCategorySlug;
  readonly iconName: LeaderboardIconName;
  readonly label: string;
  readonly count: number;
  readonly viewCount?: number;
}

export interface CategoryPickerPopoverCopy {
  readonly ariaLabel: string;
  readonly popoverRegionAria: string;
  readonly triggerLabel: string;
  readonly allHubLabel: string;
  readonly categoriesCountLabel: string;
  readonly searchPlaceholder: string;
  readonly closeAria: string;
  readonly mostViewedTitle: string;
  readonly allHubBtn: string;
  readonly emptySearch: string;
  readonly rankHint: string;
  readonly formatViewsShort: (viewsFormatted: string) => string;
  readonly groupLabels: Readonly<Record<LeaderboardMacroGroupId, string>>;
}

export interface CategoryPickerPopoverProps {
  readonly options: readonly CategoryPickerOption[];
  readonly hotCategories: readonly CategoryPickerOption[];
  readonly activeCategory: CanonicalCategorySlug | null;
  readonly showHubToggle: boolean;
  readonly locale?: string;
  readonly copy: CategoryPickerPopoverCopy;
  readonly onSelectCategory: (slug: CanonicalCategorySlug) => void;
  readonly onSelectHub: () => void;
  readonly onPrefetchCategory?: (slug: CanonicalCategorySlug) => void;
  readonly defaultOpen?: boolean;
}

export interface CategoryPickerEventTargetLike {
  readonly addEventListener?: (
    type: string,
    listener: EventListenerOrEventListenerObject
  ) => void;
  readonly removeEventListener?: (
    type: string,
    listener: EventListenerOrEventListenerObject
  ) => void;
}

export interface CategoryPickerContainableLike {
  readonly contains?: (other: unknown) => boolean;
}

export interface CategoryPickerFocusableLike {
  readonly focus?: () => void;
}

export interface NormalizedCategoryPickerCopy {
  readonly ariaLabel: string;
  readonly popoverRegionAria: string;
  readonly triggerLabel: string;
  readonly allHubLabel: string;
  readonly categoriesCountLabel: string;
  readonly searchPlaceholder: string;
  readonly closeAria: string;
  readonly mostViewedTitle: string;
  readonly allHubBtn: string;
  readonly emptySearch: string;
  readonly rankHint: string;
  readonly formatViewsShort: ((viewsFormatted: string) => unknown) | null;
  readonly groupLabels: Readonly<Record<LeaderboardMacroGroupId, string>>;
}

export interface GroupedCategoryPickerSection {
  readonly id: LeaderboardMacroGroupId;
  readonly title: string;
  readonly items: readonly CategoryPickerOption[];
}

export const MAX_CATEGORY_PICKER_OPTIONS = 256;
export const MAX_CATEGORY_PICKER_HOT_CATEGORIES = 32;
export const MAX_CATEGORY_PICKER_QUERY_LENGTH = 128;
export const MAX_CATEGORY_PICKER_SLUG_LENGTH = 128;
export const MAX_CATEGORY_PICKER_LABEL_LENGTH = 200;
export const MAX_CATEGORY_PICKER_COPY_LENGTH = 512;
export const MAX_CATEGORY_PICKER_VIEWS_TEXT_LENGTH = 64;
export const MAX_CATEGORY_PICKER_PREFETCH_CACHE = 256;
export const MAX_CATEGORY_PICKER_COUNT = Number.MAX_SAFE_INTEGER;
export const MAX_CATEGORY_PICKER_VIEW_COUNT = Number.MAX_SAFE_INTEGER;

const MAX_LOCALE_LENGTH = 32;
const DEFAULT_CATEGORY_ICON_NAME: LeaderboardIconName = 'trophy';
const DEFAULT_MACRO_GROUP: LeaderboardMacroGroupId = 'realEstateLifestyle';
const SAFE_SLUG_CHARS_RE = /^[a-z0-9][a-z0-9_-]{0,127}$/i;
const SAFE_ICON_NAME_RE = /^[a-z][a-zA-Z0-9_-]{0,63}$/;
const BIDI_AND_FORMAT_RE =
  /[\u061C\u200B-\u200F\u202A-\u202E\u2066-\u2069\uFEFF]+/g;

const VALID_MACRO_GROUP_IDS: ReadonlySet<string> = new Set(
  LEADERBOARD_MACRO_GROUP_ORDER
);

export function sanitizeCategoryPickerText(
  raw: unknown,
  maxLen = MAX_CATEGORY_PICKER_COPY_LENGTH
): string {
  if (typeof raw !== 'string') return '';
  const limit =
    typeof maxLen === 'number' && Number.isFinite(maxLen) && maxLen > 0
      ? Math.min(Math.floor(maxLen), 4_096)
      : MAX_CATEGORY_PICKER_COPY_LENGTH;
  if (
    raw.length <= limit &&
    !HAS_LONE_SURROGATE_RE.test(raw) &&
    !HAS_CONTROL_CHAR_RE.test(raw)
  ) {
    return raw;
  }
  const bounded = sliceUtf16Safe(raw, Math.max(limit * 2, 256));
  const cleaned = stripLoneSurrogates(bounded)
    .replace(/[\r\n\t]+/g, ' ')
    .replace(CONTROL_CHARS_RE, '');
  return sliceUtf16Safe(cleaned, limit);
}

export function sanitizeCategoryPickerLabel(raw: unknown): string {
  return sanitizeCategoryPickerText(
    raw,
    MAX_CATEGORY_PICKER_LABEL_LENGTH
  ).trim();
}

export function sanitizeCategoryPickerSlug(
  raw: unknown
): CanonicalCategorySlug | null {
  if (typeof raw !== 'string') return null;
  const bounded = sliceUtf16Safe(raw, MAX_CATEGORY_PICKER_SLUG_LENGTH * 2);
  const cleaned = stripLoneSurrogates(bounded)
    .replace(CONTROL_CHARS_RE, '')
    .replace(BIDI_AND_FORMAT_RE, '')
    .trim();
  const capped = sliceUtf16Safe(
    cleaned,
    MAX_CATEGORY_PICKER_SLUG_LENGTH
  ).trim();
  if (
    capped.length === 0 ||
    UNSAFE_OBJECT_KEYS.has(capped.toLowerCase()) ||
    !SAFE_SLUG_CHARS_RE.test(capped)
  ) {
    return null;
  }
  return capped as CanonicalCategorySlug;
}

export function sanitizeCategoryPickerQuery(raw: unknown): string {
  return sanitizeCategoryPickerText(raw, MAX_CATEGORY_PICKER_QUERY_LENGTH);
}

export function normalizeCategoryPickerSearchQuery(raw: unknown): string {
  const safe = sanitizeCategoryPickerQuery(raw);
  if (!safe) return '';
  try {
    return normalizeCategorySearchText(safe);
  } catch {
    return safe.toLowerCase().trim();
  }
}

export function sanitizeCategoryPickerLocale(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const cleaned = sanitizeCategoryPickerText(raw, MAX_LOCALE_LENGTH).trim();
  return cleaned.length > 0 ? cleaned : undefined;
}

export function normalizeCategoryPickerIconName(
  raw: unknown
): LeaderboardIconName {
  if (typeof raw !== 'string') return DEFAULT_CATEGORY_ICON_NAME;
  const cleaned = stripLoneSurrogates(sliceUtf16Safe(raw, 128))
    .replace(CONTROL_CHARS_RE, '')
    .replace(BIDI_AND_FORMAT_RE, '')
    .trim();
  if (
    cleaned.length === 0 ||
    UNSAFE_OBJECT_KEYS.has(cleaned.toLowerCase()) ||
    !SAFE_ICON_NAME_RE.test(cleaned)
  ) {
    return DEFAULT_CATEGORY_ICON_NAME;
  }
  return cleaned as LeaderboardIconName;
}

export function normalizeCategoryPickerCount(raw: unknown): number {
  if (typeof raw !== 'number' || !Number.isFinite(raw) || raw < 0) {
    return 0;
  }
  return normalizeZero(Math.min(MAX_CATEGORY_PICKER_COUNT, Math.floor(raw)));
}

export function normalizeCategoryPickerViewCount(
  raw: unknown
): number | undefined {
  if (typeof raw !== 'number' || !Number.isFinite(raw) || raw <= 0) {
    return undefined;
  }
  return Math.min(MAX_CATEGORY_PICKER_VIEW_COUNT, normalizeZero(raw));
}

export function normalizeCategoryPickerOptions(
  rawOptions: unknown,
  maxItems = MAX_CATEGORY_PICKER_OPTIONS
): CategoryPickerOption[] {
  const limit =
    typeof maxItems === 'number' && Number.isFinite(maxItems) && maxItems > 0
      ? Math.min(Math.floor(maxItems), MAX_CATEGORY_PICKER_OPTIONS)
      : MAX_CATEGORY_PICKER_OPTIONS;
  const normalized: CategoryPickerOption[] = [];
  const seenSlugs = new Set<string>();

  forEachOwnArrayEntry(rawOptions, limit * 2, (entry) => {
    if (normalized.length >= limit) return false;
    if (!isPlainRecord(entry)) return;

    const slug = sanitizeCategoryPickerSlug(readSafeOwnProp(entry, 'slug'));
    if (!slug || seenSlugs.has(slug)) return;

    seenSlugs.add(slug);
    const label =
      sanitizeCategoryPickerLabel(readSafeOwnProp(entry, 'label')) || slug;
    const iconName = normalizeCategoryPickerIconName(
      readSafeOwnProp(entry, 'iconName')
    );
    const count = normalizeCategoryPickerCount(readSafeOwnProp(entry, 'count'));
    const viewCount = normalizeCategoryPickerViewCount(
      readSafeOwnProp(entry, 'viewCount')
    );

    const option: CategoryPickerOption =
      viewCount !== undefined
        ? { slug, iconName, label, count, viewCount }
        : { slug, iconName, label, count };
    appendItem(normalized, option);
  });

  return normalized;
}

export function getSafeCategoryGroupLabel(
  groupLabels: unknown,
  id: LeaderboardMacroGroupId
): string {
  if (!VALID_MACRO_GROUP_IDS.has(id)) return '';
  return sanitizeCategoryPickerText(
    readSafeOwnProp(groupLabels, id),
    MAX_CATEGORY_PICKER_COPY_LENGTH
  );
}

export function normalizeCategoryPickerCopy(
  copy: unknown
): NormalizedCategoryPickerCopy {
  const rawGroupLabels = readSafeOwnProp(copy, 'groupLabels');
  const groupLabels = Object.create(null) as Record<
    LeaderboardMacroGroupId,
    string
  >;
  for (const id of LEADERBOARD_MACRO_GROUP_ORDER) {
    groupLabels[id] = getSafeCategoryGroupLabel(rawGroupLabels, id);
  }

  const rawFormatViewsShort = readSafeOwnProp(copy, 'formatViewsShort');
  const formatViewsShort =
    typeof rawFormatViewsShort === 'function'
      ? (rawFormatViewsShort as (viewsFormatted: string) => unknown)
      : null;

  return {
    ariaLabel: sanitizeCategoryPickerText(readSafeOwnProp(copy, 'ariaLabel')),
    popoverRegionAria: sanitizeCategoryPickerText(
      readSafeOwnProp(copy, 'popoverRegionAria')
    ),
    triggerLabel: sanitizeCategoryPickerText(
      readSafeOwnProp(copy, 'triggerLabel')
    ),
    allHubLabel: sanitizeCategoryPickerText(
      readSafeOwnProp(copy, 'allHubLabel')
    ),
    categoriesCountLabel: sanitizeCategoryPickerText(
      readSafeOwnProp(copy, 'categoriesCountLabel')
    ),
    searchPlaceholder: sanitizeCategoryPickerText(
      readSafeOwnProp(copy, 'searchPlaceholder')
    ),
    closeAria: sanitizeCategoryPickerText(readSafeOwnProp(copy, 'closeAria')),
    mostViewedTitle: sanitizeCategoryPickerText(
      readSafeOwnProp(copy, 'mostViewedTitle')
    ),
    allHubBtn: sanitizeCategoryPickerText(readSafeOwnProp(copy, 'allHubBtn')),
    emptySearch: sanitizeCategoryPickerText(
      readSafeOwnProp(copy, 'emptySearch')
    ),
    rankHint: sanitizeCategoryPickerText(readSafeOwnProp(copy, 'rankHint')),
    formatViewsShort,
    groupLabels,
  };
}

export function formatCategoryPickerViewsShort(
  viewCount: unknown,
  locale: unknown,
  formatViewsShort: unknown
): string | null {
  const safeCount = normalizeCategoryPickerViewCount(viewCount);
  if (safeCount === undefined) return null;
  const safeLocale = sanitizeCategoryPickerLocale(locale);
  let compact: string;
  try {
    compact = formatCompactViewCount(safeCount, safeLocale);
  } catch {
    return null;
  }
  const safeCompact = sanitizeCategoryPickerText(
    compact,
    MAX_CATEGORY_PICKER_VIEWS_TEXT_LENGTH
  ).trim();
  if (!safeCompact || safeCompact === '0') return null;

  if (typeof formatViewsShort === 'function') {
    try {
      const formatted = (
        formatViewsShort as (viewsFormatted: string) => unknown
      )(safeCompact);
      if (typeof formatted === 'string') {
        const safeFormatted = sanitizeCategoryPickerText(
          formatted,
          MAX_CATEGORY_PICKER_VIEWS_TEXT_LENGTH
        );
        return safeFormatted.trim().length > 0 ? safeFormatted : null;
      }
    } catch {
      return safeCompact;
    }
  }
  return safeCompact;
}

export function resolveSafeCategoryMacroGroup(
  slug: CanonicalCategorySlug
): LeaderboardMacroGroupId {
  try {
    const groupId = getCategoryMacroGroup(slug);
    if (typeof groupId === 'string' && VALID_MACRO_GROUP_IDS.has(groupId)) {
      return groupId;
    }
  } catch {
    // Fall back to default group on malformed lookup
  }
  return DEFAULT_MACRO_GROUP;
}

export function buildGroupedCategoryOptions(
  options: readonly CategoryPickerOption[],
  normalizedQuery: string,
  groupLabels: Readonly<Record<LeaderboardMacroGroupId, string>>
): GroupedCategoryPickerSection[] {
  const groups = new Map<LeaderboardMacroGroupId, CategoryPickerOption[]>();
  for (const id of LEADERBOARD_MACRO_GROUP_ORDER) {
    groups.set(id, []);
  }
  for (const opt of options) {
    if (normalizedQuery) {
      let hay = '';
      try {
        hay = normalizeCategorySearchText(`${opt.label} ${opt.slug}`);
      } catch {
        hay = `${opt.label} ${opt.slug}`.toLowerCase();
      }
      if (!hay.includes(normalizedQuery)) continue;
    }
    const groupId = resolveSafeCategoryMacroGroup(opt.slug);
    const bucket = groups.get(groupId);
    if (bucket) {
      appendItem(bucket, opt);
    }
  }

  const sections: GroupedCategoryPickerSection[] = [];
  for (const id of LEADERBOARD_MACRO_GROUP_ORDER) {
    const items = groups.get(id) ?? [];
    if (items.length === 0) continue;
    appendItem(sections, {
      id,
      title: getSafeCategoryGroupLabel(groupLabels, id),
      items,
    });
  }
  return sections;
}

export function safeFocusElement(el: unknown): boolean {
  if (el === null || (typeof el !== 'object' && typeof el !== 'function')) {
    return false;
  }
  try {
    const focus = (el as CategoryPickerFocusableLike).focus;
    if (typeof focus !== 'function') return false;
    focus.call(el);
    return true;
  } catch {
    return false;
  }
}

export function isPointerDownOutsideContainer(
  container: unknown,
  event: unknown
): boolean {
  if (
    container === null ||
    (typeof container !== 'object' && typeof container !== 'function')
  ) {
    return false;
  }
  if (
    event === null ||
    (typeof event !== 'object' && typeof event !== 'function')
  ) {
    return false;
  }

  try {
    const composedPath = (event as { composedPath?: unknown }).composedPath;
    if (typeof composedPath === 'function') {
      const path = composedPath.call(event);
      if (safeIsArray(path) && path.length > 0) {
        return !path.includes(container);
      }
    }
  } catch {
    // Fall back to target containment when composedPath throws
  }

  let target: unknown;
  try {
    target = (event as { target?: unknown }).target;
  } catch {
    return false;
  }

  if (target === container) return false;
  if (
    target === null ||
    target === undefined ||
    (typeof target !== 'object' && typeof target !== 'function')
  ) {
    return false;
  }

  try {
    const contains = (container as CategoryPickerContainableLike).contains;
    if (typeof contains !== 'function') return false;
    return !contains.call(container, target);
  } catch {
    return false;
  }
}

export function isEscapeKeyEvent(event: unknown): boolean {
  if (
    event === null ||
    (typeof event !== 'object' && typeof event !== 'function')
  ) {
    return false;
  }
  try {
    return (event as { key?: unknown }).key === 'Escape';
  } catch {
    return false;
  }
}

export function subscribeCategoryPickerDismiss(
  doc: CategoryPickerEventTargetLike | null | undefined,
  handlers: {
    readonly onPointerDown: (event: unknown) => void;
    readonly onKeyDown: (event: unknown) => void;
  }
): () => void {
  if (
    doc === null ||
    doc === undefined ||
    (typeof doc !== 'object' && typeof doc !== 'function')
  ) {
    return () => {};
  }

  const pointerListener = ((event: Event) => {
    try {
      handlers.onPointerDown(event);
    } catch {
      // Never let listener errors escape to document dispatch
    }
  }) as EventListener;

  const keyListener = ((event: Event) => {
    try {
      handlers.onKeyDown(event);
    } catch {
      // Never let listener errors escape to document dispatch
    }
  }) as EventListener;

  let addedPointer = false;
  let addedKey = false;

  try {
    const add = doc.addEventListener;
    if (typeof add === 'function') {
      try {
        add.call(doc, 'mousedown', pointerListener);
        addedPointer = true;
      } catch {
        // Ignore restricted document addEventListener errors
      }
      try {
        add.call(doc, 'keydown', keyListener);
        addedKey = true;
      } catch {
        // Ignore restricted document addEventListener errors
      }
    }
  } catch {
    // Ignore throwing document.addEventListener getter
  }

  let cleanedUp = false;
  return () => {
    if (cleanedUp) return;
    cleanedUp = true;
    if (!addedPointer && !addedKey) return;
    try {
      const remove = doc.removeEventListener;
      if (typeof remove !== 'function') return;
      if (addedPointer) {
        try {
          remove.call(doc, 'mousedown', pointerListener);
        } catch {
          // Ignore removeEventListener errors during teardown
        }
      }
      if (addedKey) {
        try {
          remove.call(doc, 'keydown', keyListener);
        } catch {
          // Ignore removeEventListener errors during teardown
        }
      }
    } catch {
      // Ignore throwing document.removeEventListener getter
    }
  };
}

export function invokeSafeCategorySelect(
  callback: unknown,
  slug: unknown
): boolean {
  if (typeof callback !== 'function') return false;
  const safeSlug = sanitizeCategoryPickerSlug(slug);
  if (!safeSlug) return false;
  try {
    (callback as (value: CanonicalCategorySlug) => void)(safeSlug);
    return true;
  } catch {
    return false;
  }
}

export function invokeSafeHubSelect(callback: unknown): boolean {
  if (typeof callback !== 'function') return false;
  try {
    (callback as () => void)();
    return true;
  } catch {
    return false;
  }
}

export function invokeSafeCategoryPrefetch(
  callback: unknown,
  slug: unknown,
  prefetchedSlugs: Set<string>,
  maxSize = MAX_CATEGORY_PICKER_PREFETCH_CACHE
): boolean {
  if (typeof callback !== 'function') return false;
  const safeSlug = sanitizeCategoryPickerSlug(slug);
  if (!safeSlug) return false;
  const limit =
    typeof maxSize === 'number' && Number.isFinite(maxSize) && maxSize >= 1
      ? Math.floor(maxSize)
      : MAX_CATEGORY_PICKER_PREFETCH_CACHE;
  if (prefetchedSlugs.has(safeSlug)) return false;
  while (prefetchedSlugs.size >= limit) {
    const oldest = prefetchedSlugs.values().next().value;
    if (oldest === undefined) break;
    prefetchedSlugs.delete(oldest);
  }
  prefetchedSlugs.add(safeSlug);
  try {
    const maybePromise = (
      callback as (value: CanonicalCategorySlug) => unknown
    )(safeSlug);
    if (
      maybePromise !== null &&
      (typeof maybePromise === 'object' || typeof maybePromise === 'function')
    ) {
      const thenFn = (maybePromise as PromiseLike<unknown>).then;
      if (typeof thenFn === 'function') {
        void Promise.resolve(maybePromise).catch(() => {
          prefetchedSlugs.delete(safeSlug);
        });
      }
    }
    return true;
  } catch {
    return false;
  }
}

export default function CategoryPickerPopover({
  options,
  hotCategories,
  activeCategory,
  showHubToggle,
  locale,
  copy,
  onSelectCategory,
  onSelectHub,
  onPrefetchCategory,
  defaultOpen = false,
}: CategoryPickerPopoverProps) {
  const [isOpen, setIsOpen] = useState(() => Boolean(defaultOpen));
  const [query, setQuery] = useState('');
  const wrapRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const searchInputRef = useRef<HTMLInputElement>(null);
  const prefetchedSlugsRef = useRef<Set<string>>(new Set());
  const popoverId = useId();

  const safeShowHubToggle = Boolean(showHubToggle);
  const safeLocale = sanitizeCategoryPickerLocale(locale);
  const safeActiveCategory = sanitizeCategoryPickerSlug(activeCategory);

  const safeOptions = useMemo(
    () => normalizeCategoryPickerOptions(options, MAX_CATEGORY_PICKER_OPTIONS),
    [options]
  );

  const safeHotCategories = useMemo(
    () =>
      normalizeCategoryPickerOptions(
        hotCategories,
        MAX_CATEGORY_PICKER_HOT_CATEGORIES
      ),
    [hotCategories]
  );

  const safeCopy = useMemo(() => normalizeCategoryPickerCopy(copy), [copy]);

  useEffect(() => {
    prefetchedSlugsRef.current.clear();
  }, [safeLocale]);

  useEffect(() => {
    if (!isOpen) return;
    if (typeof document === 'undefined') return;
    return subscribeCategoryPickerDismiss(document, {
      onPointerDown: (event) => {
        if (isPointerDownOutsideContainer(wrapRef.current, event)) {
          setIsOpen(false);
        }
      },
      onKeyDown: (event) => {
        if (isEscapeKeyEvent(event)) {
          setIsOpen(false);
          safeFocusElement(triggerRef.current);
        }
      },
    });
  }, [isOpen]);

  useEffect(() => {
    if (isOpen) {
      safeFocusElement(searchInputRef.current);
    } else {
      setQuery((prev) => (prev ? '' : prev));
    }
  }, [isOpen]);

  const activeOption = useMemo(
    () =>
      safeActiveCategory
        ? (safeOptions.find((opt) => opt.slug === safeActiveCategory) ?? null)
        : null,
    [safeOptions, safeActiveCategory]
  );

  // Keep top 3 Most-Viewed categories visibly rendered inline (plus the active
  // category if it is outside the top 3) so switching top categories is 1-click
  // and aria-pressed="true"/"false" buttons are always visible even when the
  // 100+ category popover is closed.
  const inlineQuickOptions = useMemo(() => {
    const quick = safeHotCategories.slice(0, 3);
    if (
      activeOption &&
      !quick.some((item) => item.slug === activeOption.slug)
    ) {
      return [...quick, activeOption];
    }
    return quick;
  }, [safeHotCategories, activeOption]);

  const normalizedQuery =
    isOpen && query ? normalizeCategoryPickerSearchQuery(query) : '';

  const groupedOptions = useMemo(() => {
    if (!isOpen) return [];
    return buildGroupedCategoryOptions(
      safeOptions,
      normalizedQuery,
      safeCopy.groupLabels
    );
  }, [isOpen, safeOptions, normalizedQuery, safeCopy.groupLabels]);

  const handleChooseCategory = useCallback(
    (slug: CanonicalCategorySlug) => {
      setIsOpen(false);
      setQuery('');
      invokeSafeCategorySelect(onSelectCategory, slug);
    },
    [onSelectCategory]
  );

  const handleChooseHub = useCallback(() => {
    setIsOpen(false);
    setQuery('');
    invokeSafeHubSelect(onSelectHub);
  }, [onSelectHub]);

  const handlePrefetchCategory = useCallback(
    (slug: CanonicalCategorySlug) => {
      invokeSafeCategoryPrefetch(
        onPrefetchCategory,
        slug,
        prefetchedSlugsRef.current,
        MAX_CATEGORY_PICKER_PREFETCH_CACHE
      );
    },
    [onPrefetchCategory]
  );

  return (
    <div
      ref={wrapRef}
      className={styles.wrap}
      role="group"
      aria-label={safeCopy.ariaLabel}
      data-testid="category-picker-group"
    >
      {safeShowHubToggle && (
        <Button
          type="button"
          variant={safeActiveCategory === null ? 'primary' : 'outline'}
          size="sm"
          aria-pressed={safeActiveCategory === null}
          onClick={handleChooseHub}
          className="min-h-[44px] sm:min-h-9"
          data-testid="category-picker-inline-hub"
        >
          <LeaderboardIcon name="grid" aria-hidden="true" />
          <span>{safeCopy.allHubLabel}</span>
        </Button>
      )}

      {inlineQuickOptions.map((item) => {
        const isSelected = item.slug === safeActiveCategory;
        return (
          <Button
            key={item.slug}
            type="button"
            variant={isSelected ? 'primary' : 'outline'}
            size="sm"
            aria-pressed={isSelected}
            onClick={() => handleChooseCategory(item.slug)}
            onPointerEnter={() => handlePrefetchCategory(item.slug)}
            onFocus={() => handlePrefetchCategory(item.slug)}
            className="min-h-[44px] sm:min-h-9"
            data-testid={`category-quick-${item.slug}`}
          >
            <LeaderboardIcon name={item.iconName} aria-hidden="true" />
            <span>{item.label}</span>
          </Button>
        );
      })}

      <Button
        ref={triggerRef}
        type="button"
        variant="outline"
        size="sm"
        aria-expanded={isOpen}
        aria-controls={popoverId}
        onClick={() => setIsOpen((prev) => !prev)}
        className={`${styles.trigger} min-h-[44px] sm:min-h-9`}
        data-testid="category-picker-trigger"
      >
        <span className={styles.triggerLabel}>{safeCopy.triggerLabel}</span>
        <span className={`${styles.triggerCount} rate-tabular`}>
          {safeCopy.categoriesCountLabel}
        </span>
        <LeaderboardIcon
          name="chevronDown"
          aria-hidden="true"
          className={styles.chevron}
        />
      </Button>

      <span className={styles.rankHint} data-testid="category-picker-rank-hint">
        <LeaderboardIcon name="fire" aria-hidden="true" />
        <span>{safeCopy.rankHint}</span>
      </span>

      <div
        id={popoverId}
        className={
          isOpen ? `${styles.popover} ${styles.popoverOpen}` : styles.popover
        }
        role="region"
        aria-label={safeCopy.popoverRegionAria}
        hidden={!isOpen}
        data-testid="category-picker-popover"
      >
        {isOpen ? (
          <>
            <div className={styles.popHead}>
              <div className={styles.searchWrap}>
                <LeaderboardIcon
                  name="search"
                  aria-hidden="true"
                  className={styles.searchIcon}
                />
                <Input
                  ref={searchInputRef}
                  type="search"
                  value={query}
                  onChange={(e) => {
                    try {
                      setQuery(sanitizeCategoryPickerQuery(e?.target?.value));
                    } catch {
                      setQuery('');
                    }
                  }}
                  placeholder={safeCopy.searchPlaceholder}
                  aria-label={safeCopy.searchPlaceholder}
                  className={`min-h-[44px] placeholder:text-fg-muted! sm:min-h-9 ${styles.searchInput}`}
                  data-testid="category-picker-search"
                />
              </div>
              <Button
                type="button"
                variant="outline"
                size="icon"
                aria-label={safeCopy.closeAria}
                onClick={() => {
                  setIsOpen(false);
                  safeFocusElement(triggerRef.current);
                }}
                className="min-h-[44px] min-w-[44px] sm:min-h-9 sm:min-w-9"
                data-testid="category-picker-close"
              >
                <LeaderboardIcon name="x" aria-hidden="true" />
              </Button>
            </div>

            {!normalizedQuery &&
              (safeShowHubToggle || safeHotCategories.length > 0) && (
                <div
                  className={styles.topStrip}
                  data-testid="category-picker-hot"
                >
                  <div className={styles.topStripHead}>
                    <span className={styles.topStripTitle}>
                      <LeaderboardIcon name="fire" aria-hidden="true" />
                      <span>{safeCopy.mostViewedTitle}</span>
                    </span>
                    {safeShowHubToggle && (
                      <Button
                        type="button"
                        variant={
                          safeActiveCategory === null ? 'primary' : 'outline'
                        }
                        size="sm"
                        className="min-h-[44px] sm:min-h-9"
                        aria-current={
                          safeActiveCategory === null ? 'true' : undefined
                        }
                        onClick={handleChooseHub}
                        data-testid="category-picker-hub-btn"
                      >
                        <LeaderboardIcon name="grid" aria-hidden="true" />
                        <span>{safeCopy.allHubBtn}</span>
                      </Button>
                    )}
                  </div>

                  {safeHotCategories.length > 0 && (
                    <div className={styles.hotList}>
                      {safeHotCategories.slice(0, 4).map((hot, idx) => {
                        const isSelected = hot.slug === safeActiveCategory;
                        const viewsText = formatCategoryPickerViewsShort(
                          hot.viewCount,
                          safeLocale,
                          safeCopy.formatViewsShort
                        );
                        return (
                          <Button
                            key={hot.slug}
                            type="button"
                            variant={isSelected ? 'primary' : 'outline'}
                            size="sm"
                            onClick={() => handleChooseCategory(hot.slug)}
                            onPointerEnter={() =>
                              handlePrefetchCategory(hot.slug)
                            }
                            onFocus={() => handlePrefetchCategory(hot.slug)}
                            className={styles.hotBtn}
                            data-testid={`category-picker-hot-${hot.slug}`}
                          >
                            <span className="rate-tabular">#{idx + 1}</span>
                            <LeaderboardIcon
                              name={hot.iconName}
                              aria-hidden="true"
                            />
                            <span>{hot.label}</span>
                            {viewsText ? (
                              <span
                                className={`${styles.hotViews} rate-tabular`}
                              >
                                {viewsText}
                              </span>
                            ) : null}
                          </Button>
                        );
                      })}
                    </div>
                  )}
                </div>
              )}

            {groupedOptions.length > 0 ? (
              <div
                className={styles.groupGrid}
                data-testid="category-picker-grid"
              >
                {groupedOptions.map((group) => (
                  <div key={group.id}>
                    <div className={styles.groupTitle}>{group.title}</div>
                    <div className={styles.groupList}>
                      {group.items.map((item) => {
                        const isSelected = item.slug === safeActiveCategory;
                        return (
                          <Button
                            key={item.slug}
                            type="button"
                            variant={isSelected ? 'primary' : 'ghost'}
                            size="sm"
                            aria-current={isSelected ? 'true' : undefined}
                            onClick={() => handleChooseCategory(item.slug)}
                            onPointerEnter={() =>
                              handlePrefetchCategory(item.slug)
                            }
                            onFocus={() => handlePrefetchCategory(item.slug)}
                            className={styles.optionBtn}
                            data-testid={`category-picker-opt-${item.slug}`}
                          >
                            <span className={styles.optionLabel}>
                              <LeaderboardIcon
                                name={item.iconName}
                                aria-hidden="true"
                              />
                              <span className={styles.optionText}>
                                {item.label}
                              </span>
                            </span>
                            <span
                              className={`${styles.optionCount} rate-tabular`}
                            >
                              {item.count}
                            </span>
                          </Button>
                        );
                      })}
                    </div>
                  </div>
                ))}
              </div>
            ) : (
              <div className={styles.empty} data-testid="category-picker-empty">
                {safeCopy.emptySearch}
              </div>
            )}
          </>
        ) : null}
      </div>
    </div>
  );
}
