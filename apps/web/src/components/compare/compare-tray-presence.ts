'use client';

import {
  ALL_CANONICAL_CATEGORY_SLUGS,
  getMasterProductCategorySlug,
  type CanonicalCategorySlug,
} from '@/lib/master-category-slug';
import {
  ARRAY_INDEX_RE,
  CONTROL_CHARS_RE,
  HAS_LONE_SURROGATE_RE,
  isPlainRecord,
  sanitizeLoneSurrogates,
} from '@/lib/client-guards';
import {
  COMPARE_TRAY_EVENT_NAME,
  COMPARE_TRAY_STORAGE_KEY,
  MAX_COMPARE_TRAY_INSPECTED_ITEMS,
  MAX_COMPARE_TRAY_ITEMS,
  MAX_COMPARE_TRAY_JSON_DEPTH,
  MAX_COMPARE_TRAY_STORAGE_BYTES,
  hasCompareTrayItems,
  parseCompareTrayHasItems,
  parseSafeCompareTrayJsonArray,
  readTrayOwnProp,
  registerCompareTrayCacheInvalidator,
  sanitizeTrayPresenceName,
  sanitizeTrayPresenceSlug,
  subscribeCompareTrayHasItems,
  subscribeCompareTrayPresence,
} from './compare-tray-has-items';

/**
 * Lightweight, zero-domain-import Compare Tray presence reader and subscriber
 * (DOS/Rate#4869, DOS/Rate#4894, DOS/Rate#4935).
 *
 * Kept strictly free of `@/lib/rate-domain-shell`, `@/lib/locale-format`, and
 * `@/lib/merchant-pricing-risk` so `CompareTrayBar` and `CompareQuickToggle`
 * never pull catalog domain bundles onto idle routes. Pure boolean presence
 * helpers (`hasCompareTrayItems`, `subscribeCompareTrayHasItems`) live in
 * `./compare-tray-has-items` so `CompareTraySkipLink` stays completely free of
 * `master-category-slug.ts`.
 */

export {
  COMPARE_TRAY_EVENT_NAME,
  COMPARE_TRAY_STORAGE_KEY,
  MAX_COMPARE_TRAY_INSPECTED_ITEMS,
  MAX_COMPARE_TRAY_ITEMS,
  MAX_COMPARE_TRAY_JSON_DEPTH,
  MAX_COMPARE_TRAY_STORAGE_BYTES,
  hasCompareTrayItems,
  parseCompareTrayHasItems,
  sanitizeTrayPresenceName,
  sanitizeTrayPresenceSlug,
  subscribeCompareTrayHasItems,
  subscribeCompareTrayPresence,
};

export const CANONICAL_TRAY_CATEGORIES: ReadonlySet<CanonicalCategorySlug> =
  new Set<CanonicalCategorySlug>(ALL_CANONICAL_CATEGORY_SLUGS);

export function isCanonicalTrayCategory(
  value: unknown
): value is CanonicalCategorySlug {
  return (
    typeof value === 'string' &&
    CANONICAL_TRAY_CATEGORIES.has(value as CanonicalCategorySlug)
  );
}

export interface CompareTrayPresenceEntry {
  readonly slug: string;
  readonly name: string;
}

const MAX_RAW_PATH_LEN = 512;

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

/**
 * Lightweight category-path parser mirroring `parseTrayCategorySlugFromPath`
 * in `compare-tray.ts` without importing domain shells.
 */
export function parseTrayPresenceCategoryFromPath(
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

function resolvePresenceEntryCategory(
  entry: Record<string, unknown>,
  safeSlug: string,
  safeName: string
): CanonicalCategorySlug {
  const rawCategorySlug = readTrayOwnProp(entry, 'categorySlug');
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
  return (
    parseTrayPresenceCategoryFromPath(readTrayOwnProp(entry, 'categoryPath')) ??
    getMasterProductCategorySlug({
      slug: safeSlug,
      name: safeName,
    })
  );
}

/**
 * Pure lightweight parser extracting valid `{ slug, name }` compare tray
 * entries without pulling category, image, or currency domain helpers.
 */
export function parseCompareTrayPresenceEntries(
  raw: unknown,
  maxEntries = MAX_COMPARE_TRAY_ITEMS
): readonly CompareTrayPresenceEntry[] {
  const limit =
    typeof maxEntries === 'number' && Number.isFinite(maxEntries)
      ? Math.max(0, Math.floor(maxEntries))
      : MAX_COMPARE_TRAY_ITEMS;
  if (limit === 0) return [];

  const parsed = parseSafeCompareTrayJsonArray(raw);
  if (!parsed) return [];

  let len = 0;
  try {
    const rawLen = parsed.length;
    if (
      typeof rawLen !== 'number' ||
      !Number.isSafeInteger(rawLen) ||
      rawLen <= 0
    ) {
      return [];
    }
    len = rawLen;
  } catch {
    return [];
  }

  let keys: string[];
  try {
    keys = Object.keys(parsed);
  } catch {
    return [];
  }

  const entries: CompareTrayPresenceEntry[] = [];
  const seen = new Set<string>();
  let primaryCategory: CanonicalCategorySlug | undefined;
  let visited = 0;
  for (let i = 0; i < keys.length; i += 1) {
    const key = keys[i]!;
    if (!ARRAY_INDEX_RE.test(key)) continue;
    const idx = Number(key);
    if (!Number.isSafeInteger(idx) || idx < 0 || idx >= len) continue;
    visited += 1;
    if (visited > MAX_COMPARE_TRAY_INSPECTED_ITEMS) break;

    let entry: unknown;
    try {
      entry = parsed[idx];
    } catch {
      continue;
    }
    if (!isPlainRecord(entry)) continue;
    const slug = sanitizeTrayPresenceSlug(readTrayOwnProp(entry, 'slug'));
    if (!slug || seen.has(slug)) continue;
    const name = sanitizeTrayPresenceName(readTrayOwnProp(entry, 'name'));
    if (!name) continue;
    // Enforce the same single-category normalization invariant as
    // `normalizeCompareTrayItems()` in `compare-tray.ts` (DOS/Rate#4907,
    // DOS/Rate#4922): infer legacy uncategorized entries via shared
    // `getMasterProductCategorySlug()` and discard entries outside the first
    // valid category before building the slug index and applying the 4-item cap.
    const itemCategory = resolvePresenceEntryCategory(entry, slug, name);
    if (!primaryCategory) {
      primaryCategory = itemCategory;
    } else if (itemCategory !== primaryCategory) {
      continue;
    }
    seen.add(slug);
    entries.push({ slug, name });
    if (entries.length >= limit) break;
  }

  return entries;
}

interface PresenceSnapshotCache {
  initialized: boolean;
  raw: string | null;
  entries: readonly CompareTrayPresenceEntry[];
  slugs: ReadonlySet<string>;
}

const EMPTY_PRESENCE_ENTRIES: readonly CompareTrayPresenceEntry[] = [];
const EMPTY_PRESENCE_SLUGS: ReadonlySet<string> = new Set();

const presenceCache: PresenceSnapshotCache = {
  initialized: false,
  raw: null,
  entries: EMPTY_PRESENCE_ENTRIES,
  slugs: EMPTY_PRESENCE_SLUGS,
};

function invalidatePresenceCache(): void {
  presenceCache.initialized = false;
  presenceCache.raw = null;
  presenceCache.entries = EMPTY_PRESENCE_ENTRIES;
  presenceCache.slugs = EMPTY_PRESENCE_SLUGS;
}

registerCompareTrayCacheInvalidator(invalidatePresenceCache);

function readWindowPresenceSnapshot(): {
  readonly entries: readonly CompareTrayPresenceEntry[];
  readonly slugs: ReadonlySet<string>;
} {
  if (typeof window === 'undefined') {
    return {
      entries: EMPTY_PRESENCE_ENTRIES,
      slugs: EMPTY_PRESENCE_SLUGS,
    };
  }
  let raw: unknown;
  try {
    raw = window.localStorage.getItem(COMPARE_TRAY_STORAGE_KEY);
  } catch {
    invalidatePresenceCache();
    return {
      entries: EMPTY_PRESENCE_ENTRIES,
      slugs: EMPTY_PRESENCE_SLUGS,
    };
  }

  const normalizedRaw = typeof raw === 'string' ? raw : null;
  if (
    normalizedRaw !== null &&
    normalizedRaw.length > MAX_COMPARE_TRAY_STORAGE_BYTES
  ) {
    invalidatePresenceCache();
    return {
      entries: EMPTY_PRESENCE_ENTRIES,
      slugs: EMPTY_PRESENCE_SLUGS,
    };
  }

  if (presenceCache.initialized && presenceCache.raw === normalizedRaw) {
    return {
      entries: presenceCache.entries,
      slugs: presenceCache.slugs,
    };
  }

  const entries = parseCompareTrayPresenceEntries(normalizedRaw);
  const slugs =
    entries.length > 0
      ? new Set(entries.map((entry) => entry.slug))
      : EMPTY_PRESENCE_SLUGS;
  presenceCache.initialized = true;
  presenceCache.raw = normalizedRaw;
  presenceCache.entries = entries;
  presenceCache.slugs = slugs;
  return { entries, slugs };
}

/**
 * Returns `true` when `slug` is currently present in
 * `localStorage[rate_compare_tray_v1]` without importing domain modules.
 */
export function hasCompareTraySlug(
  slug: unknown,
  storage?: Pick<Storage, 'getItem'> | null
): boolean {
  const safeSlug = sanitizeTrayPresenceSlug(slug);
  if (!safeSlug) return false;
  if (storage !== undefined) {
    if (!storage || typeof storage.getItem !== 'function') return false;
    try {
      const entries = parseCompareTrayPresenceEntries(
        storage.getItem(COMPARE_TRAY_STORAGE_KEY)
      );
      return entries.some((entry) => entry.slug === safeSlug);
    } catch {
      return false;
    }
  }
  return readWindowPresenceSnapshot().slugs.has(safeSlug);
}

/**
 * Returns lightweight `{ slug, name }` entries currently stored in
 * `localStorage[rate_compare_tray_v1]` without importing domain modules.
 */
export function readCompareTrayPresenceEntries(
  storage?: Pick<Storage, 'getItem'> | null
): readonly CompareTrayPresenceEntry[] {
  if (storage !== undefined) {
    if (!storage || typeof storage.getItem !== 'function') return [];
    try {
      return parseCompareTrayPresenceEntries(
        storage.getItem(COMPARE_TRAY_STORAGE_KEY)
      );
    } catch {
      return [];
    }
  }
  const { entries } = readWindowPresenceSnapshot();
  return entries.map((entry) => ({ ...entry }));
}
