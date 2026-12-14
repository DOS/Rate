import type { LeaderboardPriceSegment } from '@/lib/rate-domain';
import { trimOuterChars, trimTrailingChars } from '@/lib/string-trim';

/**
 * Public shareable URL values for the `?segment=` query parameter.
 * Maps 1:1 onto the internal `LeaderboardPriceSegment` domain buckets:
 * - `'all'` -> omitted from URL
 * - `'budget'` <-> `'under15m'`
 * - `'mid'` <-> `'15to25m'`
 * - `'flagship'` <-> `'over25m'`
 */
export const LEADERBOARD_URL_PRICE_SEGMENTS = Object.freeze([
  'all',
  'budget',
  'mid',
  'flagship',
] as const);

export type LeaderboardUrlPriceSegment =
  (typeof LEADERBOARD_URL_PRICE_SEGMENTS)[number];

export type NonDefaultLeaderboardUrlPriceSegment = Exclude<
  LeaderboardUrlPriceSegment,
  'all'
>;

export interface LeaderboardFilterUrlState {
  readonly segment: LeaderboardPriceSegment;
  readonly brandSlug: string | null;
  readonly brand: string;
}

const MAX_SEGMENT_INPUT_LEN = 64;
const MAX_BRAND_INPUT_LEN = 128;
const MAX_BRAND_SLUG_LEN = 64;
const MAX_SEARCH_LEN = 4_096;
const MAX_BRANDS_SCAN = 5_000;

const UNSAFE_KEYS: ReadonlySet<string> = new Set([
  '__proto__',
  'constructor',
  'prototype',
]);

const HAS_CONTROL_CHAR_RE = /\p{Cc}/u;
// Unpaired UTF-16 surrogate halves (stateless for .test(), /g strictly for .replace()).
const HAS_LONE_SURROGATE_RE =
  /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;
const LONE_SURROGATE_GLOBAL_RE =
  /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g;
// Linear-time slug pattern: lowercase ASCII alphanumerics separated by single hyphens.
const BRAND_SLUG_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const ARRAY_INDEX_RE = /^(?:0|[1-9]\d*)$/;

function safeIsArray(value: unknown): value is readonly unknown[] {
  try {
    return Array.isArray(value);
  } catch {
    return false;
  }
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

function isArrayIndexKey(key: string, length: number): boolean {
  if (!ARRAY_INDEX_RE.test(key)) return false;
  const index = Number(key);
  return Number.isSafeInteger(index) && index >= 0 && index < length;
}

function truncateUtf16Safe(value: string, maxLen: number): string {
  if (value.length <= maxLen) return value;
  const end =
    maxLen > 0 &&
    value.charCodeAt(maxLen - 1) >= 0xd800 &&
    value.charCodeAt(maxLen - 1) <= 0xdbff
      ? maxLen - 1
      : maxLen;
  return value.slice(0, end);
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== 'object' || safeIsArray(value)) {
    return false;
  }
  try {
    const proto = Object.getPrototypeOf(value);
    return proto === Object.prototype || proto === null;
  } catch {
    return false;
  }
}

function readParamFromInput(
  input:
    | Pick<URLSearchParams, 'get'>
    | { readonly segment?: unknown; readonly brand?: unknown }
    | null
    | undefined,
  key: 'segment' | 'brand'
): unknown {
  if (input === null || typeof input !== 'object') return undefined;
  try {
    const maybeGet = (input as { get?: unknown }).get;
    if (typeof maybeGet === 'function') {
      return (maybeGet as (name: string) => unknown).call(input, key);
    }
  } catch {
    return undefined;
  }
  const rawInput: unknown = input;
  if (!isPlainRecord(rawInput)) return undefined;
  try {
    return Object.hasOwn(rawInput, key) ? rawInput[key] : undefined;
  } catch {
    return undefined;
  }
}

function readBoundedOwnBrands(raw: unknown): string[] {
  const out: string[] = [];
  if (!safeIsArray(raw)) return out;
  const length = safeArrayLength(raw);
  if (length === 0) return out;
  let keys: string[];
  try {
    keys = Object.getOwnPropertyNames(raw);
  } catch {
    return out;
  }
  const scanLimit = Math.min(keys.length, MAX_BRANDS_SCAN);
  for (let i = 0; i < scanLimit; i += 1) {
    const key = keys[i]!;
    if (!isArrayIndexKey(key, length)) continue;
    try {
      if (!Object.hasOwn(raw, key)) continue;
      const entry = raw[Number(key)];
      if (
        typeof entry === 'string' &&
        entry.length <= MAX_BRAND_INPUT_LEN &&
        !HAS_CONTROL_CHAR_RE.test(entry) &&
        !HAS_LONE_SURROGATE_RE.test(entry)
      ) {
        out.push(entry);
      }
    } catch {
      // Ignore throwing getters on individual array slots.
    }
  }
  return out;
}

/**
 * Parses a `?segment=` URL parameter into the internal `LeaderboardPriceSegment`.
 * Accepts canonical URL slugs (`budget`, `mid`, `flagship`, `all`) as well as
 * internal domain aliases (`under15m`, `15to25m`, `over25m`). Any invalid,
 * oversized, or hostile input safely falls back to `'all'`.
 */
export function parseLeaderboardSegmentParam(
  raw: unknown
): LeaderboardPriceSegment {
  if (
    typeof raw !== 'string' ||
    raw.length > MAX_SEGMENT_INPUT_LEN ||
    HAS_CONTROL_CHAR_RE.test(raw) ||
    HAS_LONE_SURROGATE_RE.test(raw)
  ) {
    return 'all';
  }
  const cleaned = raw.trim().toLowerCase();
  if (!cleaned || UNSAFE_KEYS.has(cleaned)) return 'all';
  switch (cleaned) {
    case 'budget':
    case 'under15m':
      return 'under15m';
    case 'mid':
    case '15to25m':
      return '15to25m';
    case 'flagship':
    case 'over25m':
      return 'over25m';
    default:
      return 'all';
  }
}

/**
 * Serializes a price segment into the shareable `?segment=` URL token,
 * returning `null` when `'all'`, invalid, or on a non-retail category.
 */
export function serializeLeaderboardSegmentParam(
  segment: unknown,
  options?: { readonly isNonRetail?: boolean }
): NonDefaultLeaderboardUrlPriceSegment | null {
  if (options?.isNonRetail) return null;
  const parsed = parseLeaderboardSegmentParam(segment);
  switch (parsed) {
    case 'under15m':
      return 'budget';
    case '15to25m':
      return 'mid';
    case 'over25m':
      return 'flagship';
    default:
      return null;
  }
}

/**
 * Converts a display brand name (e.g. `"Samsung"`, `"TP-Link"`, `"Bang & Olufsen"`)
 * into a canonical lowercase URL slug, or `null` when default (`'all'`) or invalid.
 */
export function toLeaderboardBrandSlug(brand: unknown): string | null {
  if (
    typeof brand !== 'string' ||
    brand.length > MAX_BRAND_INPUT_LEN ||
    HAS_CONTROL_CHAR_RE.test(brand) ||
    HAS_LONE_SURROGATE_RE.test(brand)
  ) {
    return null;
  }
  const trimmed = brand.trim();
  if (!trimmed) return null;
  const lowerTrimmed = trimmed.toLowerCase();
  if (lowerTrimmed === 'all' || UNSAFE_KEYS.has(lowerTrimmed)) return null;

  const ascii = trimmed
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[đĐ]/g, 'd')
    .toLowerCase();
  const dashed = ascii.replace(/[^a-z0-9]+/g, '-');
  const slug = trimTrailingChars(
    trimOuterChars(dashed, '-').slice(0, MAX_BRAND_SLUG_LEN),
    '-'
  );

  if (
    !slug ||
    slug === 'all' ||
    UNSAFE_KEYS.has(slug) ||
    !BRAND_SLUG_RE.test(slug)
  ) {
    return null;
  }
  return slug;
}

/**
 * Strictly parses and validates an untrusted `?brand=` URL query parameter.
 * Rejects control characters, lone surrogates, prototype keys, script/HTML
 * payloads, and malformed slugs, returning a lowercase slug or `null`.
 */
export function parseLeaderboardBrandParam(raw: unknown): string | null {
  if (
    typeof raw !== 'string' ||
    raw.length > MAX_BRAND_INPUT_LEN ||
    HAS_CONTROL_CHAR_RE.test(raw) ||
    HAS_LONE_SURROGATE_RE.test(raw)
  ) {
    return null;
  }
  const cleaned = raw.trim().toLowerCase();
  if (
    !cleaned ||
    cleaned.length > MAX_BRAND_SLUG_LEN ||
    cleaned === 'all' ||
    UNSAFE_KEYS.has(cleaned) ||
    !BRAND_SLUG_RE.test(cleaned)
  ) {
    return null;
  }
  return cleaned;
}

/**
 * Serializes the active brand filter state (`'all'` or display brand) into
 * a sanitized `?brand=` URL slug, returning `null` to omit default `'all'`.
 */
export function serializeLeaderboardBrandParam(brand: unknown): string | null {
  return toLeaderboardBrandSlug(brand);
}

/**
 * Resolves a validated `?brand=` slug against the category's available brands.
 * Prefers exact case-insensitive match before canonical slug match, falling
 * back safely to `'all'` when the brand is invalid or unavailable.
 */
export function resolveLeaderboardBrandFromSlug(
  brandSlug: unknown,
  availableBrands: readonly string[]
): string {
  const slug = parseLeaderboardBrandParam(brandSlug);
  if (!slug) return 'all';
  const brands = readBoundedOwnBrands(availableBrands);
  for (let i = 0; i < brands.length; i += 1) {
    const candidate = brands[i]!;
    if (candidate.trim().toLowerCase() === slug) {
      return candidate;
    }
  }
  for (let i = 0; i < brands.length; i += 1) {
    const candidate = brands[i]!;
    if (toLeaderboardBrandSlug(candidate) === slug) {
      return candidate;
    }
  }
  return 'all';
}

/**
 * Parses both `?segment=` and `?brand=` from URLSearchParams or a plain object,
 * applying non-retail and available-brand constraints when provided.
 */
export function parseLeaderboardFilterParams(
  input:
    | Pick<URLSearchParams, 'get'>
    | { readonly segment?: unknown; readonly brand?: unknown }
    | null
    | undefined,
  options?: {
    readonly isNonRetail?: boolean;
    readonly availableBrands?: readonly string[];
  }
): LeaderboardFilterUrlState {
  const rawSegment = readParamFromInput(input, 'segment');
  const rawBrand = readParamFromInput(input, 'brand');
  const segment: LeaderboardPriceSegment = options?.isNonRetail
    ? 'all'
    : parseLeaderboardSegmentParam(rawSegment);
  const brandSlug = parseLeaderboardBrandParam(rawBrand);
  const brand = options?.availableBrands
    ? resolveLeaderboardBrandFromSlug(brandSlug, options.availableBrands)
    : 'all';
  return { segment, brandSlug, brand };
}

/**
 * Merges `segment` and `brand` into an existing query string while preserving
 * other query parameters (`cat`, `criterion`, `preset`, `persona`, `weights`)
 * and omitting default `'all'` or non-retail segment values.
 */
export function mergeLeaderboardFiltersIntoSearch(
  currentSearch: string,
  options: {
    readonly segment?: LeaderboardPriceSegment | string | null;
    readonly brand?: string | null;
    readonly isNonRetail?: boolean;
  }
): string {
  const safeSearch =
    typeof currentSearch === 'string'
      ? truncateUtf16Safe(currentSearch, MAX_SEARCH_LEN).replace(
          LONE_SURROGATE_GLOBAL_RE,
          ''
        )
      : '';
  const cleanSearch = safeSearch.startsWith('?')
    ? safeSearch.slice(1)
    : safeSearch;
  const params = new URLSearchParams(cleanSearch);
  params.delete('segment');
  params.delete('brand');

  const serializedSegment = serializeLeaderboardSegmentParam(options?.segment, {
    isNonRetail: options?.isNonRetail,
  });
  if (serializedSegment) {
    params.set('segment', serializedSegment);
  }

  const serializedBrand = serializeLeaderboardBrandParam(options?.brand);
  if (serializedBrand) {
    params.set('brand', serializedBrand);
  }

  const next = params.toString();
  return next ? `?${next}` : '';
}

/**
 * Resolves the next `segment` and `brand` when switching categories:
 * - Resets `segment` to `'all'` for non-retail categories.
 * - Preserves `brand` only when staying on the same category or when the
 *   target category's known brands explicitly contain a matching brand;
 *   otherwise resets incompatible brands cleanly to `'all'`.
 */
export function resolveLeaderboardFiltersForCategorySwitch(
  current: {
    readonly segment: LeaderboardPriceSegment;
    readonly brand: string;
  },
  options: {
    readonly isNonRetail?: boolean;
    readonly nextCategoryBrands?: readonly string[] | null;
    readonly isSameCategory?: boolean;
  }
): { readonly segment: LeaderboardPriceSegment; readonly brand: string } {
  const segment: LeaderboardPriceSegment = options?.isNonRetail
    ? 'all'
    : parseLeaderboardSegmentParam(current?.segment);

  const brandSlug = serializeLeaderboardBrandParam(current?.brand);
  if (!brandSlug) {
    return { segment, brand: 'all' };
  }

  if (options?.isSameCategory) {
    if (options?.nextCategoryBrands) {
      return {
        segment,
        brand: resolveLeaderboardBrandFromSlug(
          brandSlug,
          options.nextCategoryBrands
        ),
      };
    }
    return { segment, brand: current.brand };
  }

  if (options?.nextCategoryBrands) {
    return {
      segment,
      brand: resolveLeaderboardBrandFromSlug(
        brandSlug,
        options.nextCategoryBrands
      ),
    };
  }

  return { segment, brand: 'all' };
}
