'use client';

import '@/app/style/category-grid.css';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  isRateAssistantEnabled,
  openAssistantWithPrompt,
} from '@/components/assistant/LazyAssistantHost';
import {
  CategoryGroupIcon,
  CategoryIcon,
  CategorySpriteIcon,
} from '@/components/categories/CategoryIcon';
import { SpriteIcon } from '@/components/elementary/IconSprite';
import { IntentLink } from '@/components/elementary/IntentLink';
import { Button } from '@/components/ui/button';
import {
  CANONICAL_CATEGORIES_PATH,
  MAX_CATEGORIES_QUERY_LENGTH,
  readCategoriesUrlStateFromLocation,
  sanitizeCategorySearchQuery,
  subscribeCategoriesPopState,
  syncCategoriesHistory,
  type CategoriesHistoryLike,
  type CategoriesLocationLike,
  type CategoriesPopStateWindowLike,
  type CategoriesUrlState,
  type CategoryGroupFilter,
} from '@/lib/categories-url';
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
  sliceUtf16Safe,
  stripLoneSurrogates,
} from '@/lib/client-guards';
import {
  LEADERBOARD_MACRO_GROUP_ORDER,
  normalizeCategorySearchText,
  type LeaderboardMacroGroupId,
} from '@/lib/leaderboard-hub';
import type { CanonicalCategorySlug } from '@/lib/rate-domain-core';
import { formatRatingCount } from '@/lib/rating-display';
import styles from './CategoriesDirectory.module.css';

export interface CategoryDirectoryItem {
  readonly slug: CanonicalCategorySlug;
  readonly href: string;
  readonly name: string;
  readonly description: string | null;
  readonly productCount: number;
  readonly itemCountLabel: string;
  readonly macroGroup: LeaderboardMacroGroupId;
}

export interface CategoryMacroGroupMeta {
  readonly id: LeaderboardMacroGroupId;
  readonly label: string;
}

export interface CategoriesDirectoryCopy {
  readonly searchLabel: string;
  readonly searchPlaceholder: string;
  readonly clearSearchAria: string;
  readonly filterAll: string;
  readonly filterGroupAria: string;
  readonly groupCountOneTemplate: string;
  readonly groupCountFewTemplate: string;
  readonly groupCountTemplate: string;
  readonly emptyTitle: string;
  readonly emptyDesc: string;
  readonly resetFilters: string;
  readonly exploreCategory: string;
  readonly showingSummaryTemplate: string;
}

export interface CategoriesWindowLike extends CategoriesPopStateWindowLike {
  readonly history?: CategoriesHistoryLike | null;
}

const MAX_CATEGORY_GROUPS = 64;
const MAX_CATEGORY_ITEMS = 512;
const MAX_TEMPLATE_LENGTH = 4_096;
const MAX_TEMPLATE_VALUES = 64;
const MAX_TEMPLATE_KEY_LENGTH = 64;
const MAX_DISPLAY_TEXT_LENGTH = 512;
const MAX_CATEGORY_HREF_LENGTH = 2_048;
const MAX_CATEGORY_SLUG_LENGTH = 128;

const SAFE_CATEGORY_SLUG_RE = /^[a-z0-9][a-z0-9_-]{0,127}$/i;
const SCHEME_PREFIX_RE = /^[a-z][a-z0-9+.-]*:/i;
const BIDI_AND_FORMAT_RE =
  /[\u061C\u200B-\u200F\u202A-\u202E\u2066-\u2069\uFEFF\uFFFD]+/g;
const HAS_BIDI_OR_FORMAT_RE =
  /[\u061C\u200B-\u200F\u202A-\u202E\u2066-\u2069\uFEFF]/;
const TEMPLATE_TOKEN_RE = /\{([^{}]+)\}/g;

const VALID_MACRO_GROUP_IDS: ReadonlySet<string> = new Set(
  LEADERBOARD_MACRO_GROUP_ORDER
);

const CATEGORIES_DASH_RE = /[\u2013\u2014]+/g;
const CATEGORIES_OUT_OF_10_RE = /\/\s?10(?![\d])/g;

function sanitizeCategoriesPromptFragment(
  raw: unknown,
  maxLen: number
): string {
  if (typeof raw !== 'string' || raw.length === 0) return '';
  const bounded = sliceUtf16Safe(raw, maxLen * 2);
  const cleaned = stripLoneSurrogates(bounded)
    .replace(BIDI_AND_FORMAT_RE, '')
    .replace(/[\r\n\t]+/g, ' ')
    .replace(CONTROL_CHARS_RE, '')
    .replace(CATEGORIES_DASH_RE, '-')
    .replace(CATEGORIES_OUT_OF_10_RE, '')
    .replace(/\s+/g, ' ')
    .trim();
  return sliceUtf16Safe(cleaned, maxLen).trim();
}

export function getCategoriesAssistantCopy(locale: unknown): {
  readonly label: string;
  readonly ariaLabel: string;
} {
  const isEn =
    typeof locale === 'string' && locale.trim().toLowerCase().startsWith('en');
  if (isEn) {
    return {
      label: 'Ask DOS Claw to pick a category & budget plan',
      ariaLabel: 'Ask DOS Claw to pick a category and budget plan on Rate',
    };
  }
  return {
    label: 'Nhờ DOS Claw chọn danh mục & ngân sách',
    ariaLabel: 'Nhờ DOS Claw chọn danh mục và lập kế hoạch ngân sách trên Rate',
  };
}

export function buildCategoriesAssistantPrompt(input: {
  readonly locale?: unknown;
  readonly activeGroupLabel?: unknown;
  readonly query?: unknown;
}): string {
  const isEn =
    typeof input.locale === 'string' &&
    input.locale.trim().toLowerCase().startsWith('en');
  const groupLabel = sanitizeCategoriesPromptFragment(
    input.activeGroupLabel,
    80
  );
  const cleanQuery = sanitizeCategoriesPromptFragment(input.query, 80);

  if (isEn) {
    const scopeParts: string[] = [];
    if (groupLabel) scopeParts.push(`in "${groupLabel}"`);
    if (cleanQuery) scopeParts.push(`matching "${cleanQuery}"`);
    const scopeClause = scopeParts.length > 0 ? ` ${scopeParts.join(' ')}` : '';
    return `Help me pick the right category on Rate${scopeClause} and suggest a practical budget plan with 5-star review criteria and trusted store checks.`;
  }

  const scopeParts: string[] = [];
  if (groupLabel) scopeParts.push(`trong nhóm "${groupLabel}"`);
  if (cleanQuery) scopeParts.push(`liên quan đến "${cleanQuery}"`);
  const scopeClause = scopeParts.length > 0 ? ` ${scopeParts.join(' ')}` : '';
  return `Hãy giúp tôi chọn danh mục phù hợp trên Rate${scopeClause} và gợi ý kế hoạch ngân sách kèm tiêu chí đánh giá thang 5 sao từ gian hàng uy tín.`;
}

function sanitizeDisplayText(raw: unknown, fallback = ''): string {
  if (typeof raw !== 'string') return fallback;
  if (
    raw.length <= MAX_DISPLAY_TEXT_LENGTH &&
    !HAS_LONE_SURROGATE_RE.test(raw) &&
    !HAS_CONTROL_CHAR_RE.test(raw)
  ) {
    return raw.length > 0 ? raw : fallback;
  }
  const bounded = sliceUtf16Safe(raw, MAX_DISPLAY_TEXT_LENGTH * 2);
  const cleaned = stripLoneSurrogates(bounded)
    .replace(/[\r\n\t]+/g, ' ')
    .replace(CONTROL_CHARS_RE, '')
    .trim();
  const clamped = sliceUtf16Safe(cleaned, MAX_DISPLAY_TEXT_LENGTH).trim();
  return clamped.length > 0 ? clamped : fallback;
}

function readSafeCopyString(
  copy: unknown,
  key: keyof CategoriesDirectoryCopy,
  fallback = ''
): string {
  const raw = readSafeOwnProp(copy, key);
  if (typeof raw !== 'string') return fallback;
  if (
    raw.length <= MAX_DISPLAY_TEXT_LENGTH &&
    !HAS_LONE_SURROGATE_RE.test(raw) &&
    !HAS_CONTROL_CHAR_RE.test(raw)
  ) {
    return raw;
  }
  const bounded = sliceUtf16Safe(raw, MAX_DISPLAY_TEXT_LENGTH * 2);
  const cleaned = stripLoneSurrogates(bounded)
    .replace(/[\r\n\t]+/g, ' ')
    .replace(CONTROL_CHARS_RE, '');
  return sliceUtf16Safe(cleaned, MAX_DISPLAY_TEXT_LENGTH) || fallback;
}

export function normalizeCategoriesDirectoryCopy(
  copy: unknown
): CategoriesDirectoryCopy {
  return {
    searchLabel: readSafeCopyString(copy, 'searchLabel'),
    searchPlaceholder: readSafeCopyString(copy, 'searchPlaceholder'),
    clearSearchAria: readSafeCopyString(copy, 'clearSearchAria'),
    filterAll: readSafeCopyString(copy, 'filterAll'),
    filterGroupAria: readSafeCopyString(copy, 'filterGroupAria'),
    groupCountOneTemplate: readSafeCopyString(copy, 'groupCountOneTemplate'),
    groupCountFewTemplate: readSafeCopyString(copy, 'groupCountFewTemplate'),
    groupCountTemplate: readSafeCopyString(copy, 'groupCountTemplate'),
    emptyTitle: readSafeCopyString(copy, 'emptyTitle'),
    emptyDesc: readSafeCopyString(copy, 'emptyDesc'),
    resetFilters: readSafeCopyString(copy, 'resetFilters'),
    exploreCategory: readSafeCopyString(copy, 'exploreCategory'),
    showingSummaryTemplate: readSafeCopyString(copy, 'showingSummaryTemplate'),
  };
}

export function formatTemplate(
  template: unknown,
  values?: Readonly<Record<string, unknown>> | null
): string {
  if (typeof template !== 'string' || template.length === 0) {
    return '';
  }
  const boundedTemplate =
    template.length > MAX_TEMPLATE_LENGTH
      ? sliceUtf16Safe(template, MAX_TEMPLATE_LENGTH)
      : template;
  if (!isPlainRecord(values)) {
    return boundedTemplate;
  }

  let keys: string[];
  try {
    keys = Object.keys(values);
  } catch {
    return boundedTemplate;
  }

  const safeValues = new Map<string, string>();
  const limit = Math.min(keys.length, MAX_TEMPLATE_VALUES);
  for (let i = 0; i < limit; i += 1) {
    const key = keys[i]!;
    if (
      key.length === 0 ||
      key.length > MAX_TEMPLATE_KEY_LENGTH ||
      UNSAFE_OBJECT_KEYS.has(key.toLowerCase()) ||
      HAS_LONE_SURROGATE_RE.test(key)
    ) {
      continue;
    }
    let rawVal: unknown;
    try {
      if (!Object.hasOwn(values, key)) continue;
      rawVal = values[key];
    } catch {
      continue;
    }
    if (typeof rawVal === 'string') {
      safeValues.set(
        key,
        rawVal.length > MAX_TEMPLATE_LENGTH
          ? sliceUtf16Safe(rawVal, MAX_TEMPLATE_LENGTH)
          : rawVal
      );
    } else if (typeof rawVal === 'number' && Number.isFinite(rawVal)) {
      safeValues.set(key, String(normalizeZero(rawVal)));
    }
  }

  if (safeValues.size === 0) {
    return boundedTemplate;
  }

  return boundedTemplate.replace(TEMPLATE_TOKEN_RE, (match, key: string) => {
    const replacement = safeValues.get(key);
    return replacement !== undefined ? replacement : match;
  });
}

export function formatGroupCount(
  count: unknown,
  locale: unknown,
  copy: unknown
): string {
  const safeCount =
    typeof count === 'number' && Number.isFinite(count) && count > 0
      ? normalizeZero(Math.min(Number.MAX_SAFE_INTEGER, Math.floor(count)))
      : 0;
  const safeLocale = typeof locale === 'string' ? locale : undefined;
  const formatted = formatRatingCount(safeCount, safeLocale);
  const oneTemplate = readSafeCopyString(copy, 'groupCountOneTemplate');
  const manyTemplate = readSafeCopyString(copy, 'groupCountTemplate');
  const template =
    safeCount === 1 ? oneTemplate || manyTemplate : manyTemplate || oneTemplate;
  if (!template) {
    return formatted;
  }
  return formatTemplate(template, { count: formatted });
}

export function isSafeCategorySlug(raw: unknown): raw is string {
  return (
    typeof raw === 'string' &&
    raw.length > 0 &&
    raw.length <= MAX_CATEGORY_SLUG_LENGTH &&
    !HAS_LONE_SURROGATE_RE.test(raw) &&
    !HAS_CONTROL_CHAR_RE.test(raw) &&
    !HAS_BIDI_OR_FORMAT_RE.test(raw) &&
    SAFE_CATEGORY_SLUG_RE.test(raw) &&
    !UNSAFE_OBJECT_KEYS.has(raw.toLowerCase()) &&
    !raw.includes('..')
  );
}

function hasUnsafePathTraversal(rawPathname: string): boolean {
  if (
    rawPathname.length === 0 ||
    !rawPathname.startsWith('/') ||
    rawPathname.startsWith('//') ||
    rawPathname.includes('//') ||
    rawPathname.includes('\\') ||
    rawPathname.includes('..')
  ) {
    return true;
  }

  const segments = rawPathname.split('/');
  for (let i = 1; i < segments.length; i += 1) {
    const seg = segments[i]!;
    if (seg === '.' || seg === '..') {
      return true;
    }
    let decoded = seg;
    for (let pass = 0; pass < 2; pass += 1) {
      let next: string;
      try {
        next = decodeURIComponent(decoded);
      } catch {
        return true;
      }
      if (
        next === '.' ||
        next === '..' ||
        next.includes('..') ||
        next.includes('/') ||
        next.includes('\\') ||
        HAS_CONTROL_CHAR_RE.test(next) ||
        HAS_LONE_SURROGATE_RE.test(next) ||
        HAS_BIDI_OR_FORMAT_RE.test(next)
      ) {
        return true;
      }
      if (next === decoded) break;
      decoded = next;
    }
  }
  return false;
}

export function isSafeCategoryHref(rawHref: unknown): rawHref is string {
  if (
    typeof rawHref !== 'string' ||
    rawHref.length === 0 ||
    rawHref.length > MAX_CATEGORY_HREF_LENGTH ||
    HAS_LONE_SURROGATE_RE.test(rawHref) ||
    HAS_CONTROL_CHAR_RE.test(rawHref) ||
    HAS_BIDI_OR_FORMAT_RE.test(rawHref)
  ) {
    return false;
  }
  const trimmed = rawHref.trim();
  if (
    trimmed.length === 0 ||
    /\s/.test(trimmed) ||
    SCHEME_PREFIX_RE.test(trimmed) ||
    !trimmed.startsWith('/') ||
    trimmed.startsWith('//') ||
    trimmed.includes('\\')
  ) {
    return false;
  }

  const queryIdx = trimmed.indexOf('?');
  const hashIdx = trimmed.indexOf('#');
  const pathEnd =
    queryIdx !== -1 && hashIdx !== -1
      ? Math.min(queryIdx, hashIdx)
      : queryIdx !== -1
        ? queryIdx
        : hashIdx !== -1
          ? hashIdx
          : trimmed.length;
  const rawPathname = trimmed.slice(0, pathEnd);
  if (hasUnsafePathTraversal(rawPathname)) {
    return false;
  }

  try {
    const parsed = new URL(trimmed, 'https://rate.vn');
    if (
      parsed.origin !== 'https://rate.vn' ||
      parsed.username !== '' ||
      parsed.password !== ''
    ) {
      return false;
    }
    if (
      !parsed.pathname.startsWith('/') ||
      parsed.pathname.includes('..') ||
      parsed.pathname !== rawPathname
    ) {
      return false;
    }
    return true;
  } catch {
    return false;
  }
}

export function sanitizeCategoryHref(
  rawHref: unknown,
  fallbackSlug?: unknown
): string {
  if (isSafeCategoryHref(rawHref)) {
    return rawHref.trim();
  }
  if (isSafeCategorySlug(fallbackSlug)) {
    return `/${fallbackSlug}`;
  }
  return CANONICAL_CATEGORIES_PATH;
}

export function normalizeCategoryGroups(
  rawGroups: unknown
): readonly CategoryMacroGroupMeta[] {
  const result: CategoryMacroGroupMeta[] = [];
  const seenIds = new Set<LeaderboardMacroGroupId>();

  forEachOwnArrayEntry(rawGroups, MAX_CATEGORY_GROUPS, (entry) => {
    if (!isPlainRecord(entry)) return;
    const rawId = readSafeOwnProp(entry, 'id');
    if (typeof rawId !== 'string' || !VALID_MACRO_GROUP_IDS.has(rawId)) {
      return;
    }
    const id = rawId as LeaderboardMacroGroupId;
    if (seenIds.has(id)) return;
    const rawLabel = readSafeOwnProp(entry, 'label');
    const label = sanitizeDisplayText(rawLabel, id);
    seenIds.add(id);
    appendItem(result, { id, label });
  });

  return result;
}

export function normalizeCategoryItems(
  rawCategories: unknown
): readonly CategoryDirectoryItem[] {
  const result: CategoryDirectoryItem[] = [];
  const seenSlugs = new Set<string>();

  forEachOwnArrayEntry(rawCategories, MAX_CATEGORY_ITEMS, (entry) => {
    if (!isPlainRecord(entry)) return;

    const rawSlug = readSafeOwnProp(entry, 'slug');
    if (!isSafeCategorySlug(rawSlug)) return;
    const slugKey = rawSlug.toLowerCase();
    if (seenSlugs.has(slugKey)) return;

    const rawMacroGroup = readSafeOwnProp(entry, 'macroGroup');
    if (
      typeof rawMacroGroup !== 'string' ||
      !VALID_MACRO_GROUP_IDS.has(rawMacroGroup)
    ) {
      return;
    }
    const macroGroup = rawMacroGroup as LeaderboardMacroGroupId;

    const rawHref = readSafeOwnProp(entry, 'href');
    const href = sanitizeCategoryHref(rawHref, rawSlug);

    const rawName = readSafeOwnProp(entry, 'name');
    const name = sanitizeDisplayText(rawName, rawSlug);

    const rawDescription = readSafeOwnProp(entry, 'description');
    const description =
      typeof rawDescription === 'string'
        ? sanitizeDisplayText(rawDescription, '') || null
        : null;

    const rawProductCount = readSafeOwnProp(entry, 'productCount');
    const productCount =
      typeof rawProductCount === 'number' &&
      Number.isFinite(rawProductCount) &&
      rawProductCount > 0
        ? normalizeZero(
            Math.min(Number.MAX_SAFE_INTEGER, Math.floor(rawProductCount))
          )
        : 0;

    const rawItemCountLabel = readSafeOwnProp(entry, 'itemCountLabel');
    const itemCountLabel = sanitizeDisplayText(rawItemCountLabel, '');

    seenSlugs.add(slugKey);
    appendItem(result, {
      slug: rawSlug as CanonicalCategorySlug,
      href,
      name,
      description,
      productCount,
      itemCountLabel,
      macroGroup,
    });
  });

  return result;
}

export function sanitizeCategoriesInputQuery(raw: unknown): string {
  if (typeof raw !== 'string' || raw.length === 0) return '';
  const bounded = sliceUtf16Safe(raw, MAX_CATEGORIES_QUERY_LENGTH * 4);
  const cleaned = stripLoneSurrogates(bounded)
    .replace(BIDI_AND_FORMAT_RE, '')
    .replace(/[\r\n\t]+/g, ' ')
    .replace(CONTROL_CHARS_RE, '');
  return sliceUtf16Safe(cleaned, MAX_CATEGORIES_QUERY_LENGTH);
}

export function safeNormalizeCategorySearchText(raw: unknown): string {
  if (typeof raw !== 'string' || raw.length === 0) return '';
  try {
    const cleaned = stripLoneSurrogates(
      sliceUtf16Safe(raw, MAX_DISPLAY_TEXT_LENGTH * 4)
    )
      .replace(BIDI_AND_FORMAT_RE, '')
      .replace(CONTROL_CHARS_RE, ' ');
    return normalizeCategorySearchText(cleaned);
  } catch {
    return '';
  }
}

export function resolveSelectableCategoryGroup(
  nextGroup: unknown,
  populatedGroupIds: ReadonlySet<LeaderboardMacroGroupId> | null | undefined
): CategoryGroupFilter {
  if (nextGroup === 'all') return 'all';
  if (
    typeof nextGroup !== 'string' ||
    UNSAFE_OBJECT_KEYS.has(nextGroup.toLowerCase()) ||
    !VALID_MACRO_GROUP_IDS.has(nextGroup)
  ) {
    return 'all';
  }
  try {
    if (
      populatedGroupIds &&
      typeof populatedGroupIds.has === 'function' &&
      populatedGroupIds.has(nextGroup as LeaderboardMacroGroupId)
    ) {
      return nextGroup as LeaderboardMacroGroupId;
    }
  } catch {
    return 'all';
  }
  return 'all';
}

function getSafeWindow(
  win?: CategoriesWindowLike | null
): CategoriesWindowLike | null {
  if (win !== undefined) return win;
  try {
    return typeof window !== 'undefined'
      ? (window as unknown as CategoriesWindowLike)
      : null;
  } catch {
    return null;
  }
}

export function safeReadCategoriesUrlState(
  allowedGroups: ReadonlySet<string> | null | undefined,
  win?: CategoriesWindowLike | null
): CategoriesUrlState | null {
  const target = getSafeWindow(win);
  if (!target) return null;
  try {
    const loc: CategoriesLocationLike | null | undefined = target.location;
    if (!loc) return null;
    return readCategoriesUrlStateFromLocation(loc, allowedGroups);
  } catch {
    return null;
  }
}

export function safeSyncCategoriesUrl(
  state: Partial<CategoriesUrlState>,
  options: {
    readonly allowedGroups?: ReadonlySet<string> | null;
    readonly lastLocationKeyRef?: { current: string | null } | null;
    readonly win?: CategoriesWindowLike | null;
  }
): boolean {
  const target = getSafeWindow(options.win);
  if (!target) return false;
  try {
    const loc = target.location;
    const hist = target.history;
    if (!loc || !hist) return false;
    return syncCategoriesHistory(
      loc,
      hist,
      {
        group: state.group,
        q: sanitizeCategorySearchQuery(state.q),
      },
      {
        allowedGroups: options.allowedGroups,
        lastLocationKeyRef: options.lastLocationKeyRef,
      }
    );
  } catch {
    return false;
  }
}

export function safeSubscribeCategoriesPopState(options: {
  readonly win?: CategoriesPopStateWindowLike | null;
  readonly allowedGroups?: ReadonlySet<string> | null;
  readonly lastLocationKeyRef?: { current: string | null } | null;
  readonly onStateChange: (state: CategoriesUrlState) => void;
}): () => void {
  try {
    const unsubscribe = subscribeCategoriesPopState(options);
    if (typeof unsubscribe !== 'function') {
      return () => {};
    }
    return () => {
      try {
        unsubscribe();
      } catch {
        // Ignore cleanup errors in restricted browser environments.
      }
    };
  } catch {
    return () => {};
  }
}

export function safeClearTimer(
  timerRef: { current: ReturnType<typeof setTimeout> | null },
  clearTimerFn: (timer: ReturnType<typeof setTimeout>) => void = clearTimeout
): void {
  const timer = timerRef.current;
  if (timer === null) return;
  timerRef.current = null;
  try {
    clearTimerFn(timer);
  } catch {
    // Ignore timer cancellation errors in restricted environments.
  }
}

export function safeFocusElement(
  el: { focus?: () => void } | null | undefined
): boolean {
  if (!el) return false;
  try {
    if (typeof el.focus === 'function') {
      el.focus();
      return true;
    }
    return false;
  } catch {
    return false;
  }
}

const QUERY_URL_SYNC_DEBOUNCE_MS = 200;

export function scheduleDebouncedQuerySync(options: {
  readonly timerRef: { current: ReturnType<typeof setTimeout> | null };
  readonly mountedRef: { readonly current: boolean };
  readonly activeGroupRef: { readonly current: CategoryGroupFilter };
  readonly nextQuery: string;
  readonly delayMs?: number;
  readonly syncUrl: (nextGroup: CategoryGroupFilter, nextQuery: string) => void;
  readonly setTimerFn?: (
    cb: () => void,
    ms: number
  ) => ReturnType<typeof setTimeout>;
  readonly clearTimerFn?: (timer: ReturnType<typeof setTimeout>) => void;
}): boolean {
  safeClearTimer(options.timerRef, options.clearTimerFn);
  if (!options.mountedRef.current) return false;
  const clampedQuery = sanitizeCategoriesInputQuery(options.nextQuery);
  const delay =
    typeof options.delayMs === 'number' &&
    Number.isFinite(options.delayMs) &&
    options.delayMs >= 0
      ? options.delayMs
      : QUERY_URL_SYNC_DEBOUNCE_MS;
  const schedule: (
    cb: () => void,
    ms: number
  ) => ReturnType<typeof setTimeout> =
    options.setTimerFn ?? ((cb, ms) => setTimeout(cb, ms));
  try {
    options.timerRef.current = schedule(() => {
      options.timerRef.current = null;
      if (!options.mountedRef.current) return;
      try {
        options.syncUrl(options.activeGroupRef.current, clampedQuery);
      } catch {
        // Ignore URL sync failures in restricted browser environments.
      }
    }, delay);
    return true;
  } catch {
    options.timerRef.current = null;
    return false;
  }
}

export default function CategoriesDirectoryClient({
  categories,
  groups,
  locale,
  copy,
}: {
  readonly categories: readonly CategoryDirectoryItem[];
  readonly groups: readonly CategoryMacroGroupMeta[];
  readonly locale: string;
  readonly copy: CategoriesDirectoryCopy;
}) {
  const [query, setQuery] = useState('');
  const [activeGroup, setActiveGroup] = useState<CategoryGroupFilter>('all');
  const activeGroupRef = useRef<CategoryGroupFilter>('all');
  const hasUserSelectedGroupRef = useRef(false);
  const hasUserEditedQueryRef = useRef(false);
  const mountedRef = useRef(true);
  const searchInputRef = useRef<HTMLInputElement>(null);
  const lastLocationKeyRef = useRef<string | null>(null);
  const querySyncTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const safeLocale = typeof locale === 'string' ? locale : '';
  const safeCopy = useMemo(
    () => normalizeCategoriesDirectoryCopy(copy),
    [copy]
  );
  const safeGroups = useMemo(() => normalizeCategoryGroups(groups), [groups]);
  const safeCategories = useMemo(
    () => normalizeCategoryItems(categories),
    [categories]
  );

  const groupLabelMap = useMemo(() => {
    const map = new Map<LeaderboardMacroGroupId, string>();
    for (const g of safeGroups) {
      map.set(g.id, g.label);
    }
    return map;
  }, [safeGroups]);

  const groupCounts = useMemo(() => {
    const counts = new Map<LeaderboardMacroGroupId, number>();
    for (const g of LEADERBOARD_MACRO_GROUP_ORDER) counts.set(g, 0);
    for (const cat of safeCategories) {
      counts.set(cat.macroGroup, (counts.get(cat.macroGroup) ?? 0) + 1);
    }
    return counts;
  }, [safeCategories]);

  const populatedGroupKey = useMemo(
    () =>
      LEADERBOARD_MACRO_GROUP_ORDER.filter(
        (id) => groupLabelMap.has(id) && (groupCounts.get(id) ?? 0) > 0
      ).join(','),
    [groupCounts, groupLabelMap]
  );

  const populatedGroupIds = useMemo(
    () =>
      new Set<LeaderboardMacroGroupId>(
        populatedGroupKey
          ? (populatedGroupKey.split(',') as LeaderboardMacroGroupId[])
          : []
      ),
    [populatedGroupKey]
  );

  const effectiveActiveGroup = resolveSelectableCategoryGroup(
    activeGroup,
    populatedGroupIds
  );

  const cancelPendingQuerySync = useCallback(() => {
    safeClearTimer(querySyncTimerRef);
  }, []);

  const syncUrl = useCallback(
    (nextGroup: CategoryGroupFilter, nextQuery: string) => {
      safeSyncCategoriesUrl(
        {
          group: resolveSelectableCategoryGroup(nextGroup, populatedGroupIds),
          q: sanitizeCategorySearchQuery(nextQuery),
        },
        {
          allowedGroups: populatedGroupIds,
          lastLocationKeyRef,
        }
      );
    },
    [populatedGroupIds]
  );

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      cancelPendingQuerySync();
    };
  }, [cancelPendingQuerySync]);

  // Hydrate shareable ?group= and ?q= params on mount via the browser History
  // API (keeping /categories 100% static/ISR without Next.js navigation hooks)
  // and keep state synchronized across browser Back/Forward (popstate).
  useEffect(() => {
    if (typeof window === 'undefined') return;
    if (!hasUserSelectedGroupRef.current || !hasUserEditedQueryRef.current) {
      const initialUrlState = safeReadCategoriesUrlState(populatedGroupIds);
      if (initialUrlState) {
        const validatedInitialGroup = resolveSelectableCategoryGroup(
          initialUrlState.group,
          populatedGroupIds
        );
        const sanitizedInitialQuery = sanitizeCategoriesInputQuery(
          initialUrlState.q
        );
        if (!hasUserSelectedGroupRef.current) {
          activeGroupRef.current = validatedInitialGroup;
          setActiveGroup(validatedInitialGroup);
        }
        if (!hasUserEditedQueryRef.current) {
          setQuery((prev) =>
            sanitizeCategorySearchQuery(prev) ===
            sanitizeCategorySearchQuery(sanitizedInitialQuery)
              ? prev
              : sanitizedInitialQuery
          );
        }
        if (
          !hasUserSelectedGroupRef.current &&
          !hasUserEditedQueryRef.current
        ) {
          safeSyncCategoriesUrl(
            {
              group: validatedInitialGroup,
              q: sanitizedInitialQuery,
            },
            {
              allowedGroups: populatedGroupIds,
              lastLocationKeyRef,
            }
          );
        }
      }
    }

    const unsubscribe = safeSubscribeCategoriesPopState({
      allowedGroups: populatedGroupIds,
      lastLocationKeyRef,
      onStateChange: (nextState) => {
        if (!mountedRef.current) return;
        cancelPendingQuerySync();
        const validatedGroup = resolveSelectableCategoryGroup(
          nextState?.group,
          populatedGroupIds
        );
        const sanitizedQuery = sanitizeCategoriesInputQuery(nextState?.q);
        activeGroupRef.current = validatedGroup;
        setActiveGroup(validatedGroup);
        setQuery((prev) =>
          sanitizeCategorySearchQuery(prev) ===
          sanitizeCategorySearchQuery(sanitizedQuery)
            ? prev
            : sanitizedQuery
        );
      },
    });

    return () => {
      cancelPendingQuerySync();
      unsubscribe();
    };
  }, [populatedGroupIds, cancelPendingQuerySync]);

  const selectGroup = (nextGroup: CategoryGroupFilter) => {
    const validatedGroup = resolveSelectableCategoryGroup(
      nextGroup,
      populatedGroupIds
    );
    hasUserSelectedGroupRef.current = true;
    cancelPendingQuerySync();
    activeGroupRef.current = validatedGroup;
    setActiveGroup(validatedGroup);
    syncUrl(validatedGroup, query);
  };

  const handleQueryChange = (rawQuery: string) => {
    const nextQuery = sanitizeCategoriesInputQuery(rawQuery);
    hasUserEditedQueryRef.current = true;
    setQuery(nextQuery);
    // Debounce History API writes on rapid typing to avoid browser rate-limit
    // throttling (especially Safari's 100 calls / 30s SecurityError cap) while
    // keeping instant client-side category filtering responsive.
    scheduleDebouncedQuerySync({
      timerRef: querySyncTimerRef,
      mountedRef,
      activeGroupRef,
      nextQuery,
      syncUrl,
    });
  };

  const clearSearch = () => {
    hasUserEditedQueryRef.current = true;
    cancelPendingQuerySync();
    setQuery('');
    syncUrl(activeGroupRef.current, '');
    safeFocusElement(searchInputRef.current);
  };

  const normalizedQuery = safeNormalizeCategorySearchText(query);

  const filteredCategories = useMemo(() => {
    return safeCategories.filter((cat) => {
      if (
        effectiveActiveGroup !== 'all' &&
        cat.macroGroup !== effectiveActiveGroup
      ) {
        return false;
      }
      if (!normalizedQuery) return true;
      const haystack = safeNormalizeCategorySearchText(
        `${cat.name} ${cat.slug.replace(/-/g, ' ')} ${groupLabelMap.get(cat.macroGroup) ?? ''} ${cat.description ?? ''}`
      );
      return haystack.includes(normalizedQuery);
    });
  }, [safeCategories, effectiveActiveGroup, normalizedQuery, groupLabelMap]);

  const groupedSections = useMemo(() => {
    const bucket = new Map<LeaderboardMacroGroupId, CategoryDirectoryItem[]>();
    for (const cat of filteredCategories) {
      const list = bucket.get(cat.macroGroup);
      if (list) list.push(cat);
      else bucket.set(cat.macroGroup, [cat]);
    }
    return safeGroups
      .map((g) => ({
        id: g.id,
        label: g.label,
        items: bucket.get(g.id) ?? [],
      }))
      .filter((section) => section.items.length > 0);
  }, [filteredCategories, safeGroups]);

  const resetFilters = () => {
    hasUserSelectedGroupRef.current = true;
    hasUserEditedQueryRef.current = true;
    cancelPendingQuerySync();
    activeGroupRef.current = 'all';
    setQuery('');
    setActiveGroup('all');
    syncUrl('all', '');
  };

  const assistantEnabled = isRateAssistantEnabled();
  const assistantCopy = useMemo(
    () => getCategoriesAssistantCopy(safeLocale),
    [safeLocale]
  );
  const activeGroupLabel =
    effectiveActiveGroup !== 'all'
      ? (groupLabelMap.get(effectiveActiveGroup) ?? '')
      : '';
  const handleAskAssistant = () => {
    openAssistantWithPrompt(
      buildCategoriesAssistantPrompt({
        locale: safeLocale,
        activeGroupLabel,
        query,
      })
    );
  };

  return (
    <div className="mx-auto w-full max-w-[1320px] px-[12px] pt-[24px] sm:px-[16px]">
      {/* Search + Macro Group Filter Bar */}
      <div className="rate-card mb-[24px] p-[16px]">
        <div className="flex flex-col gap-[12px] md:flex-row md:items-center md:justify-between">
          <div className="relative flex-1 md:max-w-[440px]">
            <label htmlFor="categories-search-input" className="sr-only">
              {safeCopy.searchLabel}
            </label>
            <CategorySpriteIcon
              name="search"
              aria-hidden="true"
              className="pointer-events-none absolute top-1/2 left-[12px] -translate-y-1/2 text-fg-muted"
            />
            <input
              ref={searchInputRef}
              id="categories-search-input"
              type="search"
              value={query}
              maxLength={MAX_CATEGORIES_QUERY_LENGTH}
              onChange={(e) => handleQueryChange(e.target.value)}
              placeholder={safeCopy.searchPlaceholder}
              autoComplete="off"
              className="min-h-[44px] w-full rounded-[var(--rate-radius-btn)] border-[1px] border-solid border-[var(--rate-input-border)] bg-[var(--rate-bg-surface)] py-[9px] pr-[48px] pl-[36px] text-[14px] text-fg-primary placeholder:text-fg-muted focus-visible:outline-[2px] focus-visible:outline-offset-[2px] focus-visible:outline-[var(--rate-focus-ring)] sm:min-h-0 sm:pr-[36px] [&::-webkit-search-cancel-button]:hidden"
            />
            {query ? (
              <button
                type="button"
                aria-label={safeCopy.clearSearchAria}
                onClick={clearSearch}
                className="absolute top-1/2 right-[0px] inline-flex min-h-[44px] min-w-[44px] -translate-y-1/2 cursor-pointer items-center justify-center rounded-[6px] border-0 bg-transparent text-fg-muted hover:bg-[var(--rate-bg-elevated)] hover:text-fg-primary focus-visible:outline-[2px] focus-visible:outline-offset-[2px] focus-visible:outline-[var(--rate-focus-ring)] sm:right-[8px] sm:h-[28px] sm:w-[28px] sm:min-h-0 sm:min-w-0"
              >
                <CategorySpriteIcon
                  name="x"
                  aria-hidden="true"
                  className="text-[18px]"
                />
              </button>
            ) : null}
          </div>

          {assistantEnabled ? (
            <div className="flex min-w-0 flex-wrap items-center justify-between gap-[8px] md:justify-end">
              <div
                className="text-[13px] font-medium text-fg-muted"
                aria-live="polite"
              >
                {formatTemplate(safeCopy.showingSummaryTemplate, {
                  shown: formatRatingCount(
                    filteredCategories.length,
                    safeLocale
                  ),
                  total: formatRatingCount(safeCategories.length, safeLocale),
                })}
              </div>
              <button
                type="button"
                data-testid="categories-ask-assistant-btn"
                aria-label={assistantCopy.ariaLabel}
                onClick={handleAskAssistant}
                className="inline-flex min-h-[44px] min-w-0 max-w-full cursor-pointer items-center justify-center gap-[6px] rounded-[var(--rate-radius-btn)] border-[1px] border-solid border-border-strong bg-surface px-[12px] py-[8px] text-[13px] leading-[1.2] font-semibold whitespace-normal text-fg-primary transition-colors hover:border-[var(--rate-crimson-text)] hover:bg-[var(--rate-brand-bg)] hover:text-crimson focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus-ring motion-reduce:transition-none"
              >
                <SpriteIcon
                  name="star"
                  aria-hidden="true"
                  className="shrink-0 text-crimson"
                />
                <span>{assistantCopy.label}</span>
              </button>
            </div>
          ) : (
            <div
              className="text-[13px] font-medium text-fg-muted"
              aria-live="polite"
            >
              {formatTemplate(safeCopy.showingSummaryTemplate, {
                shown: formatRatingCount(filteredCategories.length, safeLocale),
                total: formatRatingCount(safeCategories.length, safeLocale),
              })}
            </div>
          )}
        </div>

        <div
          role="group"
          aria-label={safeCopy.filterGroupAria}
          className="mt-[12px] flex flex-nowrap gap-[8px] overflow-x-auto pb-[4px] snap-x snap-proximity [scrollbar-width:none] [&::-webkit-scrollbar]:hidden sm:flex-wrap sm:overflow-visible sm:pb-[0px]"
        >
          <button
            type="button"
            data-group-filter="all"
            aria-pressed={effectiveActiveGroup === 'all'}
            onClick={() => selectGroup('all')}
            className={
              effectiveActiveGroup === 'all'
                ? 'inline-flex min-h-[44px] shrink-0 snap-start cursor-pointer items-center gap-[6px] rounded-[var(--rate-radius-btn)] border-[1px] border-solid border-[var(--rate-brand)] bg-[var(--rate-brand)] px-[12px] py-[6px] text-[13px] font-semibold text-[var(--rate-brand-fg)] transition-colors focus-visible:outline-[2px] focus-visible:outline-offset-[2px] focus-visible:outline-[var(--rate-focus-ring)] motion-reduce:transition-none sm:min-h-[36px]'
                : 'inline-flex min-h-[44px] shrink-0 snap-start cursor-pointer items-center gap-[6px] rounded-[var(--rate-radius-btn)] border-[1px] border-solid border-[var(--rate-border-subtle)] bg-[var(--rate-bg-elevated)] px-[12px] py-[6px] text-[13px] font-semibold text-fg-primary transition-colors hover:border-[var(--rate-border-strong)] focus-visible:outline-[2px] focus-visible:outline-offset-[2px] focus-visible:outline-[var(--rate-focus-ring)] motion-reduce:transition-none sm:min-h-[36px]'
            }
          >
            <span>{safeCopy.filterAll}</span>
            <span
              className={
                effectiveActiveGroup === 'all'
                  ? 'rate-tabular font-mono text-[12px]'
                  : 'rate-tabular font-mono text-[12px] text-fg-secondary'
              }
            >
              {safeCategories.length}
            </span>
          </button>

          {safeGroups.map((group) => {
            const count = groupCounts.get(group.id) ?? 0;
            if (count === 0) return null;
            const isSelected = effectiveActiveGroup === group.id;
            return (
              <button
                key={group.id}
                type="button"
                data-group-filter={group.id}
                aria-pressed={isSelected}
                onClick={() => selectGroup(group.id)}
                className={
                  isSelected
                    ? 'inline-flex min-h-[44px] shrink-0 snap-start cursor-pointer items-center gap-[6px] rounded-[var(--rate-radius-btn)] border-[1px] border-solid border-[var(--rate-brand)] bg-[var(--rate-brand)] px-[12px] py-[6px] text-[13px] font-semibold text-[var(--rate-brand-fg)] transition-colors focus-visible:outline-[2px] focus-visible:outline-offset-[2px] focus-visible:outline-[var(--rate-focus-ring)] motion-reduce:transition-none sm:min-h-[36px]'
                    : 'inline-flex min-h-[44px] shrink-0 snap-start cursor-pointer items-center gap-[6px] rounded-[var(--rate-radius-btn)] border-[1px] border-solid border-[var(--rate-border-subtle)] bg-[var(--rate-bg-elevated)] px-[12px] py-[6px] text-[13px] font-semibold text-fg-primary transition-colors hover:border-[var(--rate-border-strong)] focus-visible:outline-[2px] focus-visible:outline-offset-[2px] focus-visible:outline-[var(--rate-focus-ring)] motion-reduce:transition-none sm:min-h-[36px]'
                }
              >
                <CategoryGroupIcon groupId={group.id} />
                <span>{group.label}</span>
                <span
                  className={
                    isSelected
                      ? 'rate-tabular font-mono text-[12px]'
                      : 'rate-tabular font-mono text-[12px] text-fg-secondary'
                  }
                >
                  {count}
                </span>
              </button>
            );
          })}
        </div>
      </div>

      {/* Grouped Category Cards */}
      {groupedSections.length === 0 ? (
        <div
          data-testid="categories-empty-state"
          className="rate-card flex flex-col items-center justify-center px-[24px] py-[48px] text-center"
        >
          <h2 className="mt-[0px]! mb-[8px]! text-[18px]! font-bold! text-fg-primary">
            {safeCopy.emptyTitle}
          </h2>
          <p className="mb-[16px]! max-w-[440px] text-[14px] text-fg-secondary!">
            {safeCopy.emptyDesc}
          </p>
          <Button
            variant="primary"
            size="sm"
            className="min-h-[44px] sm:min-h-9"
            data-categories-reset="true"
            onClick={resetFilters}
          >
            {safeCopy.resetFilters}
          </Button>
        </div>
      ) : (
        <div className="flex flex-col gap-[28px]">
          {groupedSections.map((section, sectionIndex) => (
            <section
              key={section.id}
              data-testid={`categories-group-${section.id}`}
              aria-labelledby={`cat-group-heading-${section.id}`}
              className={
                sectionIndex >= 1
                  ? `p-[0px]! ${styles.groupSectionDeferred}`
                  : 'p-[0px]!'
              }
            >
              <div className="mb-[12px] flex flex-wrap items-center justify-between gap-[8px]">
                <h2
                  id={`cat-group-heading-${section.id}`}
                  className="m-[0px]! inline-flex items-center gap-[8px] text-[18px]! font-bold! text-fg-primary"
                >
                  <span className="inline-flex h-[30px] w-[30px] items-center justify-center rounded-[8px] bg-brand-bg text-crimson">
                    <CategoryGroupIcon groupId={section.id} />
                  </span>
                  <span>{section.label}</span>
                </h2>
                <span className="rate-tabular rounded-[var(--rate-radius-btn)] border-[1px] border-solid border-[var(--rate-border-subtle)] bg-[var(--rate-bg-surface)] px-[10px] py-[3px] font-mono text-[12px] font-semibold text-fg-secondary">
                  {formatGroupCount(section.items.length, safeLocale, safeCopy)}
                </span>
              </div>

              <div className="rate-category-grid">
                {section.items.map((cat) => (
                  <IntentLink
                    key={cat.slug}
                    href={cat.href}
                    data-slot="link"
                    data-category-slug={cat.slug}
                    className="rate-card rate-card-interactive rate-category-card"
                  >
                    <div className="rate-category-card-top">
                      <div className="rate-category-card-head">
                        <span
                          className="rate-category-card-icon"
                          aria-hidden="true"
                        >
                          <CategoryIcon slug={cat.slug} />
                        </span>
                        <h3 className="rate-category-card-title">{cat.name}</h3>
                      </div>
                      <span
                        className={`rate-category-card-count${
                          cat.productCount > 0 ? '' : ' is-empty'
                        }`}
                      >
                        {cat.itemCountLabel}
                      </span>
                    </div>
                    {cat.description ? (
                      <p className="rate-category-card-desc">
                        {cat.description}
                      </p>
                    ) : null}
                    <span className="rate-category-card-cta">
                      {safeCopy.exploreCategory}
                      <CategorySpriteIcon
                        name="arrowRight"
                        aria-hidden="true"
                      />
                    </span>
                  </IntentLink>
                ))}
              </div>
            </section>
          ))}
        </div>
      )}
    </div>
  );
}
