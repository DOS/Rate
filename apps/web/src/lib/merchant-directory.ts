import type { MerchantSummary } from './rate-domain';
import { hasReviewRiskEvidence } from './merchant-risk-tone';

// Filters, sort and paging of the /merchants directory, shared by the page,
// its API (/api/v1/rate/merchants/directory) and the explorer. The page and
// the explorer used to ship and filter every store client-side (DOS/Rate#452).

/** Stores per directory page (each API page and "show more"). */
export const MERCHANT_PAGE_SIZE = 48;

/** Initial SSR slice for /merchants (matches JSON-LD ItemList maxItems: 15). */
export const MERCHANT_INITIAL_SSR_SIZE = 15;

/**
 * Canonical multi-seller e-commerce marketplaces shown as platform filter
 * pills on /merchants. Direct 1P retail chains (tgdd, cellphones, fptshop,
 * etc.) are excluded from marketplace pills and remain searchable by name
 * or via /chains (DOS/Rate#3783).
 */
export const MULTI_SELLER_MARKETPLACE_PLATFORMS = [
  'shopee',
  'lazada',
  'tiki',
  'tiktok',
] as const;

export type MultiSellerMarketplacePlatform =
  (typeof MULTI_SELLER_MARKETPLACE_PLATFORMS)[number];

const MULTI_SELLER_MARKETPLACE_SET: ReadonlySet<string> = new Set(
  MULTI_SELLER_MARKETPLACE_PLATFORMS
);

export type MerchantSortOption =
  'trust_desc' | 'products_desc' | 'seeding_asc' | 'followers_desc';
export type MerchantRiskTier = 'all' | 'safe' | 'moderate' | 'warning';
export type MerchantSeedingTier = 'all' | 'low' | 'elevated';

export interface MerchantDirectoryFilters {
  query: string;
  platform: string;
  officialOnly: boolean;
  riskTier: MerchantRiskTier;
  seedingTier: MerchantSeedingTier;
  sortBy: MerchantSortOption;
}

export const DEFAULT_MERCHANT_DIRECTORY_FILTERS: MerchantDirectoryFilters = {
  query: '',
  platform: 'all',
  officialOnly: false,
  riskTier: 'all',
  seedingTier: 'all',
  sortBy: 'trust_desc',
};

/** Stats over the whole directory; they do not change with the filters. */
export interface MerchantDirectorySummary {
  total: number;
  official: number;
  safe: number;
  /** Over the stores that have a trust score; null when none has (DOS/Rate#1484). */
  avgTrust: number | null;
  platformCounts: Record<string, number>;
}

export interface MerchantDirectoryPage {
  items: MerchantSummary[];
  /** Stores matching the filters, across all pages. */
  matched: number;
  offset: number;
}

const SORTS: readonly MerchantSortOption[] = [
  'trust_desc',
  'products_desc',
  'seeding_asc',
  'followers_desc',
];
const RISK_TIERS: readonly MerchantRiskTier[] = [
  'all',
  'safe',
  'moderate',
  'warning',
];
const SEEDING_TIERS: readonly MerchantSeedingTier[] = [
  'all',
  'low',
  'elevated',
];

const ALLOWED_SORTS: ReadonlySet<string> = new Set(SORTS);
const ALLOWED_RISK_TIERS: ReadonlySet<string> = new Set(RISK_TIERS);
const ALLOWED_SEEDING_TIERS: ReadonlySet<string> = new Set(SEEDING_TIERS);

const UNSAFE_KEYS: ReadonlySet<string> = new Set([
  '__proto__',
  'constructor',
  'prototype',
]);

const ARRAY_INDEX_RE = /^(?:0|[1-9]\d*)$/;
const NON_DECIMAL_PREFIX_RE = /^[+-]?0[xbo]/i;
const SAFE_PLATFORM_FILTER_REGEX = /^(?=.*[a-z0-9])[a-z0-9_-]{1,40}$/;
const DISALLOWED_PLATFORM_RE =
  /^(?:0+|null|undefined|nan|infinity|-infinity|true|false|__proto__|constructor|prototype)$/i;
const CONTROL_CHAR_RE = /\p{Cc}+/gu;
const WHITESPACE_RE = /\s+/g;
const LONE_SURROGATE_RE =
  /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g;
const HAS_LONE_SURROGATE_RE =
  /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

const MAX_MERCHANT_DIRECTORY_SCAN = 5_000;
const MAX_MERCHANT_TEXT_LEN = 512;

function safeIsArray(value: unknown): value is readonly unknown[] {
  try {
    return Array.isArray(value);
  } catch {
    return false;
  }
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== 'object' || safeIsArray(value)) {
    return false;
  }
  let proto: unknown;
  try {
    proto = Object.getPrototypeOf(value);
  } catch {
    return false;
  }
  return proto === Object.prototype || proto === null;
}

function isMerchantRecord(
  value: unknown
): value is MerchantSummary & Record<string, unknown> {
  if (value === null || typeof value !== 'object' || safeIsArray(value)) {
    return false;
  }
  let proto: unknown;
  try {
    proto = Object.getPrototypeOf(value);
  } catch {
    return false;
  }
  if (proto === Object.prototype || proto === null) {
    return true;
  }
  // Preserve compatibility for plain-prototype records created via Object.create({ ... })
  // (their inherited properties are still ignored by ownProp), while rejecting built-ins
  // (Date, Map, Set, RegExp) and class instances.
  if (typeof proto !== 'object' || safeIsArray(proto)) {
    return false;
  }
  try {
    return (
      Object.getPrototypeOf(proto) === Object.prototype &&
      !Object.hasOwn(proto, 'constructor')
    );
  } catch {
    return false;
  }
}

function ownProp(obj: Record<string, unknown>, key: string): unknown {
  if (UNSAFE_KEYS.has(key)) return undefined;
  try {
    return Object.hasOwn(obj, key) ? obj[key] : undefined;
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

function readOwnMerchantRecords(
  raw: unknown
): Array<MerchantSummary & Record<string, unknown>> {
  const out: Array<MerchantSummary & Record<string, unknown>> = [];
  if (!safeIsArray(raw)) return out;
  const length = safeArrayLength(raw);
  if (length === 0) return out;
  let keys: string[];
  try {
    keys = Object.keys(raw);
  } catch {
    return out;
  }
  for (let i = 0; i < keys.length; i += 1) {
    if (out.length >= MAX_MERCHANT_DIRECTORY_SCAN) break;
    const key = keys[i]!;
    if (!isArrayIndexKey(key, length)) continue;
    try {
      if (!Object.hasOwn(raw, key)) continue;
      const item = raw[Number(key)];
      if (isMerchantRecord(item)) {
        appendItem(out, item);
      }
    } catch {
      // Ignore throwing getters on individual array slots.
    }
  }
  return out;
}

function normalizeZero(value: number): number {
  return Object.is(value, -0) ? 0 : value;
}

function truncateUtf16Safe(value: string, maxUnits: number): string {
  if (maxUnits <= 0) return '';
  if (value.length <= maxUnits) return value;
  let end = maxUnits;
  const lastCode = value.charCodeAt(end - 1);
  if (lastCode >= 0xd800 && lastCode <= 0xdbff) {
    end -= 1;
  }
  return value.slice(0, end);
}

function sanitizeLoneSurrogates(value: string): string {
  if (!HAS_LONE_SURROGATE_RE.test(value)) return value;
  return value.replace(LONE_SURROGATE_RE, '');
}

function normalizeQueryString(raw: unknown): string {
  if (typeof raw !== 'string') return '';
  const cleaned = sanitizeLoneSurrogates(raw)
    .replace(CONTROL_CHAR_RE, ' ')
    .replace(WHITESPACE_RE, ' ')
    .trim();
  return truncateUtf16Safe(cleaned, 160);
}

function normalizeToken(raw: unknown): string {
  if (typeof raw !== 'string') return '';
  return truncateUtf16Safe(
    sanitizeLoneSurrogates(raw)
      .replace(CONTROL_CHAR_RE, '')
      .trim()
      .toLowerCase(),
    MAX_MERCHANT_TEXT_LEN
  );
}

function toCleanLower(val: unknown): string {
  if (typeof val !== 'string') return '';
  return truncateUtf16Safe(
    sanitizeLoneSurrogates(val)
      .replace(CONTROL_CHAR_RE, ' ')
      .replace(WHITESPACE_RE, ' ')
      .trim()
      .toLowerCase(),
    MAX_MERCHANT_TEXT_LEN
  );
}

function pickAllowedOption<T extends string>(
  value: unknown,
  allowed: ReadonlySet<string>,
  fallback: T
): T {
  return typeof value === 'string' && allowed.has(value)
    ? (value as T)
    : fallback;
}

function pickNormalizedAllowedOption<T extends string>(
  raw: string | null | undefined,
  allowed: ReadonlySet<string>,
  fallback: T
): T {
  const v = normalizeToken(raw);
  return allowed.has(v) ? (v as T) : fallback;
}

function hasOwnReviewRiskEvidence(rawBreakdown: unknown): boolean {
  if (!isPlainRecord(rawBreakdown)) {
    return hasReviewRiskEvidence(undefined);
  }
  const rawTotal = ownProp(rawBreakdown, 'total_reviews');
  try {
    return hasReviewRiskEvidence({
      total_reviews: rawTotal,
    });
  } catch {
    return hasReviewRiskEvidence(undefined);
  }
}

function isValidMerchantPlatform(raw: string): boolean {
  return (
    SAFE_PLATFORM_FILTER_REGEX.test(raw) && !DISALLOWED_PLATFORM_RE.test(raw)
  );
}

/** Returns true when `platform` normalizes to a real multi-seller marketplace. */
export function isMultiSellerMarketplace(platform: unknown): boolean {
  return MULTI_SELLER_MARKETPLACE_SET.has(normalizeToken(platform));
}

function isNativeMap(value: unknown): value is ReadonlyMap<unknown, unknown> {
  if (!value || typeof value !== 'object') return false;
  try {
    Map.prototype.has.call(value, '');
    return true;
  } catch {
    return false;
  }
}

/**
 * Returns only populated real multi-seller marketplaces (count > 0) in
 * canonical order, hiding zero-count marketplaces (e.g. tiktok: 0) and
 * excluding 1P direct retail chains (DOS/Rate#3783).
 */
export function getPopulatedMarketplacePlatforms(
  platformCounts:
    | Readonly<Record<string, number>>
    | ReadonlyMap<string, number>
    | null
    | undefined
): MultiSellerMarketplacePlatform[] {
  if (!platformCounts || typeof platformCounts !== 'object') return [];
  const populated: MultiSellerMarketplacePlatform[] = [];
  const isMap = isNativeMap(platformCounts);
  const plainRecord =
    !isMap && isPlainRecord(platformCounts) ? platformCounts : null;
  if (!isMap && !plainRecord) return [];
  for (let i = 0; i < MULTI_SELLER_MARKETPLACE_PLATFORMS.length; i += 1) {
    const platform = MULTI_SELLER_MARKETPLACE_PLATFORMS[i]!;
    let rawCount: unknown;
    try {
      rawCount = isMap
        ? Map.prototype.get.call(platformCounts, platform)
        : ownProp(plainRecord!, platform);
    } catch {
      rawCount = undefined;
    }
    if (toSafeCount(rawCount) > 0) {
      appendItem(populated, platform);
    }
  }
  return populated;
}

function isOfficialMerchantFlag(value: unknown): boolean {
  return (
    value === true ||
    value === 1 ||
    (typeof value === 'string' && normalizeToken(value) === 'true')
  );
}

/** Parses filters from URL search params, falling back to the defaults. */
export function parseMerchantDirectoryFilters(
  get: (key: string) => string | null | undefined
): MerchantDirectoryFilters {
  if (typeof get !== 'function') {
    return { ...DEFAULT_MERCHANT_DIRECTORY_FILTERS };
  }
  const safeGet = (key: string): string => {
    try {
      const raw = get(key);
      return typeof raw === 'string' ? raw : '';
    } catch {
      return '';
    }
  };
  const official = normalizeToken(
    safeGet('official') || safeGet('officialOnly')
  );
  const rawPlatform = normalizeToken(safeGet('platform') || 'all');
  const platform =
    rawPlatform !== 'all' && isValidMerchantPlatform(rawPlatform)
      ? rawPlatform
      : 'all';
  return {
    query: normalizeQueryString(safeGet('q')),
    platform,
    officialOnly: official === 'true' || official === '1',
    riskTier: pickNormalizedAllowedOption(
      safeGet('risk'),
      ALLOWED_RISK_TIERS,
      'all'
    ),
    seedingTier: pickNormalizedAllowedOption(
      safeGet('seeding'),
      ALLOWED_SEEDING_TIERS,
      'all'
    ),
    sortBy: pickNormalizedAllowedOption(
      safeGet('sort'),
      ALLOWED_SORTS,
      'trust_desc'
    ),
  };
}

/** Search params for `filters`, omitting defaults. */
export function merchantDirectoryFilterParams(
  filters: MerchantDirectoryFilters
): URLSearchParams {
  const params = new URLSearchParams();
  const safeFilters = isPlainRecord(filters) ? filters : null;
  const rawQuery = safeFilters ? ownProp(safeFilters, 'query') : undefined;
  const rawPlatform = safeFilters
    ? ownProp(safeFilters, 'platform')
    : undefined;
  const rawOfficialOnly = safeFilters
    ? ownProp(safeFilters, 'officialOnly')
    : undefined;
  const riskTier = pickAllowedOption<MerchantRiskTier>(
    safeFilters ? ownProp(safeFilters, 'riskTier') : undefined,
    ALLOWED_RISK_TIERS,
    'all'
  );
  const seedingTier = pickAllowedOption<MerchantSeedingTier>(
    safeFilters ? ownProp(safeFilters, 'seedingTier') : undefined,
    ALLOWED_SEEDING_TIERS,
    'all'
  );
  const sortBy = pickAllowedOption<MerchantSortOption>(
    safeFilters ? ownProp(safeFilters, 'sortBy') : undefined,
    ALLOWED_SORTS,
    'trust_desc'
  );
  const safeQuery = normalizeQueryString(rawQuery);
  if (safeQuery) params.set('q', safeQuery);
  const safePlatform = normalizeToken(
    typeof rawPlatform === 'string' ? rawPlatform : 'all'
  );
  if (safePlatform !== 'all' && isValidMerchantPlatform(safePlatform)) {
    params.set('platform', safePlatform);
  }
  if (rawOfficialOnly === true) params.set('official', 'true');
  if (riskTier !== 'all') {
    params.set('risk', riskTier);
  }
  if (seedingTier !== 'all') {
    params.set('seeding', seedingTier);
  }
  if (sortBy !== 'trust_desc') {
    params.set('sort', sortBy);
  }
  return params;
}

function toSafeScore100(value: unknown, fallback = 0): number {
  const safeFallback =
    typeof fallback === 'number' && Number.isFinite(fallback)
      ? normalizeZero(Math.min(100, Math.max(0, fallback)))
      : 0;
  if (typeof value !== 'number' && typeof value !== 'string') {
    return safeFallback;
  }
  let n = Number.NaN;
  if (typeof value === 'number') {
    n = value;
  } else {
    if (HAS_LONE_SURROGATE_RE.test(value)) return safeFallback;
    const cleaned = value.replace(CONTROL_CHAR_RE, '').trim();
    if (
      cleaned.length > 0 &&
      cleaned.length <= 32 &&
      !NON_DECIMAL_PREFIX_RE.test(cleaned)
    ) {
      n = Number(cleaned);
    }
  }
  return Number.isFinite(n)
    ? normalizeZero(Math.min(100, Math.max(0, n)))
    : safeFallback;
}

function toSafeCount(value: unknown): number {
  if (typeof value !== 'number' && typeof value !== 'string') return 0;
  let n = Number.NaN;
  if (typeof value === 'number') {
    n = value;
  } else {
    if (HAS_LONE_SURROGATE_RE.test(value)) return 0;
    const cleaned = value.replace(CONTROL_CHAR_RE, '').trim();
    if (
      cleaned.length > 0 &&
      cleaned.length <= 32 &&
      !NON_DECIMAL_PREFIX_RE.test(cleaned)
    ) {
      n = Number(cleaned);
    }
  }
  return Number.isFinite(n) && n > 0
    ? normalizeZero(Math.min(100_000_000, Math.floor(n)))
    : 0;
}

export function summarizeMerchantDirectory(
  merchants: readonly MerchantSummary[]
): MerchantDirectorySummary {
  const safeMerchants = readOwnMerchantRecords(merchants);
  const platformCountMap = new Map<string, number>();
  let official = 0;
  let safe = 0;
  let trustSum = 0;
  let scored = 0;
  for (let i = 0; i < safeMerchants.length; i += 1) {
    const m = safeMerchants[i]!;
    const p = normalizeToken(ownProp(m, 'platform'));
    if (isValidMerchantPlatform(p)) {
      platformCountMap.set(p, (platformCountMap.get(p) ?? 0) + 1);
    }
    if (isOfficialMerchantFlag(ownProp(m, 'is_official'))) official += 1;
    // A store with no trust score is neither safe nor part of the average
    // (DOS/Rate#1484).
    const rawTrustScore = ownProp(m, 'trust_score');
    if (rawTrustScore == null) continue;
    const trustScore = toSafeScore100(rawTrustScore);
    if (trustScore >= 80) safe += 1;
    trustSum += trustScore;
    scored += 1;
  }
  const platformCounts: Record<string, number> = {};
  for (const [platform, count] of platformCountMap.entries()) {
    if (UNSAFE_KEYS.has(platform)) continue;
    setOwnProperty(platformCounts, platform, count);
  }
  const total = safeMerchants.length;
  return {
    total,
    official,
    safe,
    avgTrust: scored > 0 ? normalizeZero(Math.round(trustSum / scored)) : null,
    platformCounts,
  };
}

/** Every store matching `filters`, in the chosen order. */
export function filterMerchantDirectory(
  merchants: readonly MerchantSummary[],
  filters: MerchantDirectoryFilters
): MerchantSummary[] {
  const safeMerchants = readOwnMerchantRecords(merchants);
  const safeFilters = isPlainRecord(filters) ? filters : null;
  const rawFilterPlatform = safeFilters
    ? ownProp(safeFilters, 'platform')
    : undefined;
  const rawPlatform = normalizeToken(
    typeof rawFilterPlatform === 'string' ? rawFilterPlatform : 'all'
  );
  const platform =
    rawPlatform !== 'all' && isValidMerchantPlatform(rawPlatform)
      ? rawPlatform
      : 'all';
  const officialOnly =
    (safeFilters ? ownProp(safeFilters, 'officialOnly') : undefined) === true;
  const riskTier = pickAllowedOption<MerchantRiskTier>(
    safeFilters ? ownProp(safeFilters, 'riskTier') : undefined,
    ALLOWED_RISK_TIERS,
    'all'
  );
  const seedingTier = pickAllowedOption<MerchantSeedingTier>(
    safeFilters ? ownProp(safeFilters, 'seedingTier') : undefined,
    ALLOWED_SEEDING_TIERS,
    'all'
  );
  const sortBy = pickAllowedOption<MerchantSortOption>(
    safeFilters ? ownProp(safeFilters, 'sortBy') : undefined,
    ALLOWED_SORTS,
    'trust_desc'
  );
  const rawFilterQuery = safeFilters
    ? ownProp(safeFilters, 'query')
    : undefined;
  const kw = normalizeQueryString(rawFilterQuery).toLowerCase();

  const filtered: Array<MerchantSummary & Record<string, unknown>> = [];
  for (let i = 0; i < safeMerchants.length; i += 1) {
    const m = safeMerchants[i]!;
    const mPlatform = normalizeToken(ownProp(m, 'platform'));
    if (platform !== 'all' && mPlatform !== platform) {
      continue;
    }
    if (officialOnly && !isOfficialMerchantFlag(ownProp(m, 'is_official'))) {
      continue;
    }
    const rawTrustScore = ownProp(m, 'trust_score');
    const trustScore = toSafeScore100(rawTrustScore);
    // No trust score matches no risk tier (DOS/Rate#1484).
    const trustKnown = rawTrustScore != null;
    const reviewRiskScore = toSafeScore100(ownProp(m, 'review_risk_score'));
    // A store with no analysed reviews has no measured review risk: it
    // matches neither review tier (DOS/Rate#1249).
    const reviewRiskKnown = hasOwnReviewRiskEvidence(
      ownProp(m, 'review_risk_breakdown')
    );
    if (riskTier !== 'all' && !trustKnown) continue;
    if (riskTier === 'safe' && trustScore < 80) continue;
    if (riskTier === 'moderate' && (trustScore < 60 || trustScore >= 80)) {
      continue;
    }
    if (riskTier === 'warning' && trustScore >= 60) continue;
    if (seedingTier === 'low' && (!reviewRiskKnown || reviewRiskScore > 15)) {
      continue;
    }
    if (
      seedingTier === 'elevated' &&
      (!reviewRiskKnown || reviewRiskScore <= 15)
    ) {
      continue;
    }
    if (kw) {
      const hit =
        toCleanLower(ownProp(m, 'name')).includes(kw) ||
        toCleanLower(ownProp(m, 'platform_shop_id')).includes(kw) ||
        mPlatform.includes(kw) ||
        toCleanLower(ownProp(m, 'slug')).includes(kw);
      if (!hit) continue;
    }
    appendItem(filtered, m);
  }

  return filtered.sort((a, b) => {
    // A store with no trust score sorts after every scored one (DOS/Rate#1484).
    const aRawTrust = ownProp(a, 'trust_score');
    const bRawTrust = ownProp(b, 'trust_score');
    const aTrust = aRawTrust == null ? -1 : toSafeScore100(aRawTrust);
    const bTrust = bRawTrust == null ? -1 : toSafeScore100(bRawTrust);
    const aProducts = toSafeCount(ownProp(a, 'product_count'));
    const bProducts = toSafeCount(ownProp(b, 'product_count'));
    switch (sortBy) {
      case 'trust_desc':
        return bTrust - aTrust || bProducts - aProducts;
      case 'products_desc':
        return bProducts - aProducts || bTrust - aTrust;
      case 'seeding_asc':
        // Measured scores first: no reviews is not the lowest risk (#1249).
        return (
          Number(
            !hasOwnReviewRiskEvidence(ownProp(a, 'review_risk_breakdown'))
          ) -
            Number(
              !hasOwnReviewRiskEvidence(ownProp(b, 'review_risk_breakdown'))
            ) ||
          toSafeScore100(ownProp(a, 'review_risk_score')) -
            toSafeScore100(ownProp(b, 'review_risk_score')) ||
          bTrust - aTrust
        );
      case 'followers_desc':
        return (
          toSafeCount(ownProp(b, 'follower_count')) -
            toSafeCount(ownProp(a, 'follower_count')) || bTrust - aTrust
        );
      default:
        return 0;
    }
  });
}

/** One page of the filtered directory. */
export function pageMerchantDirectory(
  merchants: readonly MerchantSummary[],
  filters: MerchantDirectoryFilters,
  offset: number,
  limit: number
): MerchantDirectoryPage {
  const matching = filterMerchantDirectory(merchants, filters);
  const start =
    typeof offset === 'number' && Number.isFinite(offset) && offset >= 0
      ? normalizeZero(Math.min(100_000, Math.floor(offset)))
      : 0;
  const safeLimit =
    typeof limit === 'number' && Number.isFinite(limit) && limit >= 0
      ? normalizeZero(Math.min(500, Math.floor(limit)))
      : MERCHANT_PAGE_SIZE;
  const end = Math.min(matching.length, start + safeLimit);
  const items: MerchantSummary[] = [];
  for (let i = start; i < end; i += 1) {
    appendItem(items, matching[i]!);
  }
  return {
    items,
    matched: matching.length,
    offset: start,
  };
}
