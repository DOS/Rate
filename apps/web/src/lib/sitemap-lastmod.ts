/**
 * Real last-modified dates for sitemap entries (DOS/Rate#786). Google trusts
 * lastmod only when it is accurate, so a page whose change time is unknown
 * gets none rather than the render time.
 */
export interface SitemapDatedRow {
  slug: string;
  categorySlug: string;
  updatedAt: string | null;
  /**
   * Optional fallback or alias slugs (such as variant slugs grouped into an
   * Item row) so `versusLastModified` resolves change times cleanly whether a
   * 1v1 URL uses the canonical Item slug or falls back to a variant slug.
   */
  fallbackSlugs?: readonly (string | null | undefined)[];
}

export type SitemapSlugInput =
  string | null | undefined | readonly (string | null | undefined)[];

export interface SitemapLastModified {
  /**
   * Newest product change in the catalogue, if any. A max over the rows that
   * remain, so removing the newest product does not advance it.
   */
  latest: Date | undefined;
  /** Newest product change per category slug. */
  byCategory: Map<string, Date>;
  /** Each product's own change time, by slug. */
  bySlug: Map<string, Date>;
}

interface SitemapSlugLookupCache {
  fallbackByLower: Map<string, Date>;
  snapshot: Array<[string, Date]>;
  byLowerSlug: Map<string, Date>;
}

const SLUG_LOOKUP_CACHE = new WeakMap<
  SitemapLastModified,
  SitemapSlugLookupCache
>();

const MIN_SITEMAP_TIMESTAMP_MS = Date.UTC(2020, 0, 1);
const MAX_FUTURE_SKEW_MS = 24 * 60 * 60 * 1000;
const UNSAFE_KEYS: ReadonlySet<string> = new Set([
  '__proto__',
  'constructor',
  'prototype',
]);
const RESERVED_SITEMAP_KEYS = new Set([
  '__proto__',
  'constructor',
  'prototype',
  'null',
  'undefined',
  'nan',
  'true',
  'false',
]);
const ARRAY_INDEX_RE = /^(?:0|[1-9]\d*)$/;
const CONTROL_CHARS_GLOBAL_RE = /\p{Cc}+/gu;
const HAS_LONE_SURROGATE_RE =
  /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

function safeIsArray(value: unknown): value is readonly unknown[] {
  try {
    return Array.isArray(value);
  } catch {
    return false;
  }
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || safeIsArray(value)) {
    return false;
  }
  try {
    const proto = Object.getPrototypeOf(value);
    return proto === Object.prototype || proto === null;
  } catch {
    return false;
  }
}

function ownProp(record: unknown, key: string): unknown {
  if (!isPlainRecord(record) || UNSAFE_KEYS.has(key)) return undefined;
  try {
    return Object.hasOwn(record, key) ? record[key] : undefined;
  } catch {
    return undefined;
  }
}

function setOwnProperty<T extends object>(
  target: T,
  key: PropertyKey,
  value: unknown
): void {
  const desc = Object.create(null) as PropertyDescriptor;
  desc.value = value;
  desc.writable = true;
  desc.enumerable = true;
  desc.configurable = true;
  Object.defineProperty(target, key, desc);
}

function appendItem<T>(list: T[], item: T): void {
  setOwnProperty(list, list.length, item);
}

function isArrayIndexKey(key: string, length: number): boolean {
  if (!ARRAY_INDEX_RE.test(key)) return false;
  const index = Number(key);
  return Number.isSafeInteger(index) && index >= 0 && index < length;
}

function safeArrayLength(arr: readonly unknown[]): number {
  try {
    const len = arr.length;
    return typeof len === 'number' && Number.isSafeInteger(len) && len >= 0
      ? len
      : 0;
  } catch {
    return 0;
  }
}

function forEachOwnArrayItem(
  raw: unknown,
  visitor: (item: unknown) => boolean | void,
  maxItems?: number
): void {
  if (!safeIsArray(raw)) return;
  const length = safeArrayLength(raw);
  if (length === 0) return;
  let keys: string[];
  try {
    keys = Object.keys(raw);
  } catch {
    return;
  }
  const cap =
    typeof maxItems === 'number' && Number.isFinite(maxItems) && maxItems > 0
      ? Math.floor(maxItems)
      : Number.POSITIVE_INFINITY;
  let visited = 0;
  for (let i = 0; i < keys.length; i += 1) {
    if (visited >= cap) break;
    const key = keys[i]!;
    if (!isArrayIndexKey(key, length)) continue;
    let item: unknown;
    try {
      if (!Object.hasOwn(raw, key)) continue;
      item = raw[Number(key)];
    } catch {
      continue;
    }
    visited += 1;
    if (visitor(item) === false) break;
  }
}

function cleanSitemapSlug(raw: unknown, maxLen: number): string {
  if (typeof raw !== 'string') return '';
  if (raw.length > maxLen + 64 || HAS_LONE_SURROGATE_RE.test(raw)) return '';
  const cleaned = raw.replace(CONTROL_CHARS_GLOBAL_RE, '').trim();
  if (
    !cleaned ||
    cleaned.length > maxLen ||
    RESERVED_SITEMAP_KEYS.has(cleaned.toLowerCase()) ||
    !/^[a-zA-Z0-9._-]+$/.test(cleaned) ||
    !/[a-zA-Z0-9]/.test(cleaned) ||
    /^(?:0+|\.+|-+|_+)$/.test(cleaned)
  ) {
    return '';
  }
  return cleaned;
}

function safeDateTime(value: unknown): number {
  if (value === null || typeof value !== 'object') return Number.NaN;
  try {
    if (!(value instanceof Date)) return Number.NaN;
    const ms = value.getTime();
    return typeof ms === 'number' && Number.isFinite(ms) ? ms : Number.NaN;
  } catch {
    return Number.NaN;
  }
}

function isValidDate(value: unknown): value is Date {
  return Number.isFinite(safeDateTime(value));
}

function parseDate(value: unknown): Date | undefined {
  if (typeof value !== 'string' || HAS_LONE_SURROGATE_RE.test(value)) {
    return undefined;
  }
  const trimmed = value.replace(CONTROL_CHARS_GLOBAL_RE, '').trim();
  if (!trimmed || trimmed.length > 64) return undefined;
  const ms = Date.parse(trimmed);
  if (
    !Number.isFinite(ms) ||
    ms < MIN_SITEMAP_TIMESTAMP_MS ||
    ms > Date.now() + MAX_FUTURE_SKEW_MS
  ) {
    return undefined;
  }
  return new Date(ms);
}

function newer(a: Date | undefined, b: Date | undefined): Date | undefined {
  const msA = safeDateTime(a);
  const msB = safeDateTime(b);
  if (!Number.isFinite(msA)) return Number.isFinite(msB) ? b : undefined;
  if (!Number.isFinite(msB)) return a;
  return msA >= msB ? a : b;
}

function isSafeMap(value: unknown): value is Map<string, Date> {
  if (value === null || typeof value !== 'object') return false;
  try {
    return value instanceof Map;
  } catch {
    return false;
  }
}

function safeMapEntries(
  map: Map<string, Date>,
  maxEntries = 10_000
): Array<[string, Date]> {
  const out: Array<[string, Date]> = [];
  try {
    for (const entry of map.entries()) {
      appendItem(out, entry);
      if (out.length >= maxEntries) break;
    }
  } catch {
    return [];
  }
  return out;
}

export function buildSitemapLastModified(
  rows: readonly SitemapDatedRow[]
): SitemapLastModified {
  let latest: Date | undefined;
  const byCategory = new Map<string, Date>();
  const bySlug = new Map<string, Date>();
  const fallbackByLower = new Map<string, Date>();
  const byLowerSlug = new Map<string, Date>();
  if (!safeIsArray(rows)) {
    const empty: SitemapLastModified = { latest, byCategory, bySlug };
    SLUG_LOOKUP_CACHE.set(empty, {
      fallbackByLower,
      snapshot: [],
      byLowerSlug,
    });
    return empty;
  }
  forEachOwnArrayItem(
    rows,
    (row) => {
      if (!isPlainRecord(row)) return;
      const primarySlug = cleanSitemapSlug(ownProp(row, 'slug'), 256);
      const rawFallbackSlugs = ownProp(row, 'fallbackSlugs');
      const fallbackSlugs: string[] = [];
      forEachOwnArrayItem(
        rawFallbackSlugs,
        (entry) => {
          const cleaned = cleanSitemapSlug(entry, 256);
          if (cleaned) appendItem(fallbackSlugs, cleaned);
        },
        64
      );
      const effectiveSlug = primarySlug || fallbackSlugs[0] || '';
      const categorySlug = cleanSitemapSlug(ownProp(row, 'categorySlug'), 64);
      if (!effectiveSlug || !categorySlug) return;
      const date = parseDate(ownProp(row, 'updatedAt'));
      if (!date) return;
      bySlug.set(effectiveSlug, newer(bySlug.get(effectiveSlug), date)!);
      const lowerEffective = effectiveSlug.toLowerCase();
      byLowerSlug.set(
        lowerEffective,
        newer(byLowerSlug.get(lowerEffective), date)!
      );
      const startIndex = primarySlug ? 0 : 1;
      for (let i = startIndex; i < fallbackSlugs.length; i += 1) {
        const lowerFallback = fallbackSlugs[i]!.toLowerCase();
        fallbackByLower.set(
          lowerFallback,
          newer(fallbackByLower.get(lowerFallback), date)!
        );
        byLowerSlug.set(
          lowerFallback,
          newer(byLowerSlug.get(lowerFallback), date)!
        );
      }
      latest = newer(latest, date);
      const current = byCategory.get(categorySlug);
      byCategory.set(categorySlug, newer(current, date)!);
    },
    10_000
  );
  const result: SitemapLastModified = { latest, byCategory, bySlug };
  SLUG_LOOKUP_CACHE.set(result, {
    fallbackByLower,
    snapshot: safeMapEntries(bySlug),
    byLowerSlug,
  });
  return result;
}

function isBySlugSnapshotFresh(
  bySlug: Map<string, Date>,
  snapshot: ReadonlyArray<[string, Date]>
): boolean {
  try {
    if (bySlug.size !== snapshot.length) return false;
    for (let i = 0; i < snapshot.length; i += 1) {
      const pair = snapshot[i]!;
      if (bySlug.get(pair[0]) !== pair[1]) return false;
    }
    return true;
  } catch {
    return false;
  }
}

function getLowerSlugIndex(
  dates: SitemapLastModified,
  bySlug: Map<string, Date>
): Map<string, Date> {
  let cached: SitemapSlugLookupCache | undefined;
  try {
    cached = SLUG_LOOKUP_CACHE.get(dates);
  } catch {
    cached = undefined;
  }
  if (cached && isBySlugSnapshotFresh(bySlug, cached.snapshot)) {
    return cached.byLowerSlug;
  }
  const fallbackByLower = cached?.fallbackByLower ?? new Map<string, Date>();
  const rebuilt = new Map<string, Date>(fallbackByLower);
  const entries = safeMapEntries(bySlug);
  for (let i = 0; i < entries.length; i += 1) {
    const [rawSlug, date] = entries[i]!;
    const clean = cleanSitemapSlug(rawSlug, 256);
    if (!clean || !isValidDate(date)) {
      continue;
    }
    const lower = clean.toLowerCase();
    rebuilt.set(lower, newer(rebuilt.get(lower), date)!);
  }
  try {
    SLUG_LOOKUP_CACHE.set(dates, {
      fallbackByLower,
      snapshot: entries,
      byLowerSlug: rebuilt,
    });
  } catch {
    // Ignore WeakMap key failures for non-extensible or proxy targets.
  }
  return rebuilt;
}

function collectCandidateSlugs(
  primary: SitemapSlugInput,
  fallback?: SitemapSlugInput
): string[] {
  const out: string[] = [];
  const push = (input: SitemapSlugInput) => {
    if (typeof input === 'string') {
      const cleaned = cleanSitemapSlug(input, 256);
      if (cleaned) appendItem(out, cleaned);
      return;
    }
    forEachOwnArrayItem(
      input,
      (entry) => {
        const cleaned = cleanSitemapSlug(entry, 256);
        if (cleaned) appendItem(out, cleaned);
      },
      16
    );
  };
  push(primary);
  push(fallback);
  return out;
}

function resolveSideLastModified(
  dates: SitemapLastModified,
  bySlug: Map<string, Date>,
  primary: SitemapSlugInput,
  fallback?: SitemapSlugInput
): Date | undefined {
  const candidates = collectCandidateSlugs(primary, fallback);
  if (candidates.length === 0) return undefined;
  const byLower = getLowerSlugIndex(dates, bySlug);
  let resolved: Date | undefined;
  for (let i = 0; i < candidates.length; i += 1) {
    const slug = candidates[i]!;
    let exact: Date | undefined;
    try {
      exact = bySlug.get(slug);
    } catch {
      exact = undefined;
    }
    if (isValidDate(exact)) {
      resolved = newer(resolved, exact);
    }
    const lowerMatch = byLower.get(slug.toLowerCase());
    if (isValidDate(lowerMatch)) {
      resolved = newer(resolved, lowerMatch);
    }
  }
  return resolved;
}

/**
 * The newer change time of two products, for a versus page. Each side accepts
 * a single slug or candidate slugs (canonical Item slug and fallback variant
 * slug) and matches `bySlug` both exact and case-insensitively.
 */
export function versusLastModified(
  dates: SitemapLastModified,
  slugA: SitemapSlugInput,
  slugB: SitemapSlugInput,
  fallbackSlugA?: SitemapSlugInput,
  fallbackSlugB?: SitemapSlugInput
): Date | undefined {
  if (!isPlainRecord(dates)) return undefined;
  const bySlug = ownProp(dates, 'bySlug');
  if (!isSafeMap(bySlug)) return undefined;
  return newer(
    resolveSideLastModified(dates, bySlug, slugA, fallbackSlugA),
    resolveSideLastModified(dates, bySlug, slugB, fallbackSlugB)
  );
}

/**
 * The newest change among the given times: the merchant directory changes
 * with its stores (risk rescoring) as well as with the catalogue.
 */
export function newestOf(...dates: Array<Date | undefined>): Date | undefined {
  if (!safeIsArray(dates)) return undefined;
  let acc: Date | undefined;
  forEachOwnArrayItem(
    dates,
    (d) => {
      if (isValidDate(d)) {
        acc = newer(acc, d);
      }
    },
    1000
  );
  return acc;
}

/** A row's own change time, or undefined when unknown or unparseable. */
export function rowLastModified(
  updatedAt: string | null | undefined
): Date | undefined {
  return parseDate(updatedAt);
}
