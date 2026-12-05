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

function cleanSitemapSlug(raw: unknown, maxLen: number): string {
  if (typeof raw !== 'string') return '';
  if (raw.length > maxLen + 64) return '';
  const cleaned = raw.replace(/\p{Cc}+/gu, '').trim();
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

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return false;
  }
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function ownProp(record: Record<string, unknown>, key: string): unknown {
  return Object.prototype.hasOwnProperty.call(record, key)
    ? record[key]
    : undefined;
}

function isValidDate(value: unknown): value is Date {
  return value instanceof Date && Number.isFinite(value.getTime());
}

function parseDate(value: unknown): Date | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.replace(/\p{Cc}+/gu, '').trim();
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
  if (!isValidDate(a)) return isValidDate(b) ? b : undefined;
  if (!isValidDate(b)) return a;
  return a.getTime() >= b.getTime() ? a : b;
}

export function buildSitemapLastModified(
  rows: readonly SitemapDatedRow[]
): SitemapLastModified {
  let latest: Date | undefined;
  const byCategory = new Map<string, Date>();
  const bySlug = new Map<string, Date>();
  const fallbackByLower = new Map<string, Date>();
  const byLowerSlug = new Map<string, Date>();
  if (!Array.isArray(rows)) {
    const empty: SitemapLastModified = { latest, byCategory, bySlug };
    SLUG_LOOKUP_CACHE.set(empty, {
      fallbackByLower,
      snapshot: [],
      byLowerSlug,
    });
    return empty;
  }
  const limit = Math.min(rows.length, 10_000);
  for (let i = 0; i < limit; i++) {
    if (!Object.prototype.hasOwnProperty.call(rows, i)) continue;
    const row: unknown = rows[i];
    if (!isPlainRecord(row)) continue;
    const primarySlug = cleanSitemapSlug(ownProp(row, 'slug'), 256);
    const rawFallbackSlugs = ownProp(row, 'fallbackSlugs');
    const fallbackSlugs: string[] = [];
    if (Array.isArray(rawFallbackSlugs)) {
      const fallbackLimit = Math.min(rawFallbackSlugs.length, 64);
      for (let j = 0; j < fallbackLimit; j++) {
        if (!Object.prototype.hasOwnProperty.call(rawFallbackSlugs, j)) {
          continue;
        }
        const cleaned = cleanSitemapSlug(rawFallbackSlugs[j], 256);
        if (cleaned) fallbackSlugs.push(cleaned);
      }
    }
    const effectiveSlug = primarySlug || fallbackSlugs[0] || '';
    const categorySlug = cleanSitemapSlug(ownProp(row, 'categorySlug'), 64);
    if (!effectiveSlug || !categorySlug) continue;
    const date = parseDate(ownProp(row, 'updatedAt'));
    if (!date) continue;
    bySlug.set(effectiveSlug, newer(bySlug.get(effectiveSlug), date)!);
    const lowerEffective = effectiveSlug.toLowerCase();
    byLowerSlug.set(
      lowerEffective,
      newer(byLowerSlug.get(lowerEffective), date)!
    );
    const extraFallbacks = primarySlug ? fallbackSlugs : fallbackSlugs.slice(1);
    for (const fallbackSlug of extraFallbacks) {
      const lowerFallback = fallbackSlug.toLowerCase();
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
  }
  const result: SitemapLastModified = { latest, byCategory, bySlug };
  SLUG_LOOKUP_CACHE.set(result, {
    fallbackByLower,
    snapshot: [...bySlug.entries()],
    byLowerSlug,
  });
  return result;
}

function isBySlugSnapshotFresh(
  bySlug: Map<string, Date>,
  snapshot: ReadonlyArray<[string, Date]>
): boolean {
  if (bySlug.size !== snapshot.length) return false;
  for (const [key, date] of snapshot) {
    if (bySlug.get(key) !== date) return false;
  }
  return true;
}

function getLowerSlugIndex(
  dates: SitemapLastModified,
  bySlug: Map<string, Date>
): Map<string, Date> {
  const cached = SLUG_LOOKUP_CACHE.get(dates);
  if (cached && isBySlugSnapshotFresh(bySlug, cached.snapshot)) {
    return cached.byLowerSlug;
  }
  const fallbackByLower = cached?.fallbackByLower ?? new Map<string, Date>();
  const rebuilt = new Map<string, Date>(fallbackByLower);
  for (const [rawSlug, date] of bySlug) {
    const clean = cleanSitemapSlug(rawSlug, 256);
    if (!clean || !isValidDate(date)) {
      continue;
    }
    const lower = clean.toLowerCase();
    rebuilt.set(lower, newer(rebuilt.get(lower), date)!);
  }
  SLUG_LOOKUP_CACHE.set(dates, {
    fallbackByLower,
    snapshot: [...bySlug.entries()],
    byLowerSlug: rebuilt,
  });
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
      if (cleaned) out.push(cleaned);
      return;
    }
    if (Array.isArray(input)) {
      const limit = Math.min(input.length, 16);
      for (let i = 0; i < limit; i++) {
        if (!Object.prototype.hasOwnProperty.call(input, i)) continue;
        const cleaned = cleanSitemapSlug(input[i], 256);
        if (cleaned) out.push(cleaned);
      }
    }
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
  for (const slug of candidates) {
    const exact = bySlug.get(slug);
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
  if (!(bySlug instanceof Map)) return undefined;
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
  if (!Array.isArray(dates)) return undefined;
  const limit = Math.min(dates.length, 1000);
  let acc: Date | undefined;
  for (let i = 0; i < limit; i++) {
    if (!Object.prototype.hasOwnProperty.call(dates, i)) continue;
    const d = dates[i];
    if (isValidDate(d)) {
      acc = newer(acc, d);
    }
  }
  return acc;
}

/** A row's own change time, or undefined when unknown or unparseable. */
export function rowLastModified(
  updatedAt: string | null | undefined
): Date | undefined {
  return parseDate(updatedAt);
}
