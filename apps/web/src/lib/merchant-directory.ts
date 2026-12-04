import type { MerchantSummary } from './rate-domain';
import { hasReviewRiskEvidence } from './merchant-risk-tone';

// Filters, sort and paging of the /merchants directory, shared by the page,
// its API (/api/v1/rate/merchants/directory) and the explorer. The page and
// the explorer used to ship and filter every store client-side (DOS/Rate#452).

/** Stores per directory page (initial render and each "show more"). */
export const MERCHANT_PAGE_SIZE = 48;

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

const SAFE_PLATFORM_FILTER_REGEX = /^(?=.*[a-z0-9])[a-z0-9_-]{1,40}$/;
const MAX_MERCHANT_DIRECTORY_SCAN = 5_000;

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function ownProp(obj: Record<string, unknown>, key: string): unknown {
  return Object.prototype.hasOwnProperty.call(obj, key) ? obj[key] : undefined;
}

function pickAllowedOption<T extends string>(
  value: unknown,
  allowed: readonly T[],
  fallback: T
): T {
  return typeof value === 'string' && allowed.includes(value as T)
    ? (value as T)
    : fallback;
}

function hasOwnReviewRiskEvidence(rawBreakdown: unknown): boolean {
  if (!isPlainRecord(rawBreakdown)) {
    return hasReviewRiskEvidence(undefined);
  }
  return hasReviewRiskEvidence({
    total_reviews: ownProp(rawBreakdown, 'total_reviews'),
  });
}

function isValidMerchantPlatform(raw: string): boolean {
  return (
    SAFE_PLATFORM_FILTER_REGEX.test(raw) &&
    !/^(?:0+|null|undefined|nan|infinity|-infinity|true|false|__proto__|constructor|prototype)$/i.test(
      raw
    )
  );
}

function isOfficialMerchantFlag(value: unknown): boolean {
  return (
    value === true ||
    value === 1 ||
    (typeof value === 'string' && value.trim().toLowerCase() === 'true')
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
    const raw = get(key);
    return typeof raw === 'string' ? raw : '';
  };
  const pick = <T extends string>(
    raw: string | null | undefined,
    allowed: readonly T[],
    fallback: T
  ): T => {
    const v = (typeof raw === 'string' ? raw : '')
      .replace(/\p{Cc}+/gu, '')
      .trim()
      .toLowerCase() as T;
    return allowed.includes(v) ? v : fallback;
  };
  const official = (safeGet('official') || safeGet('officialOnly'))
    .replace(/\p{Cc}+/gu, '')
    .trim()
    .toLowerCase();
  const rawPlatform = (safeGet('platform') || 'all')
    .replace(/\p{Cc}+/gu, '')
    .trim()
    .toLowerCase();
  const platform =
    rawPlatform !== 'all' && isValidMerchantPlatform(rawPlatform)
      ? rawPlatform
      : 'all';
  return {
    query: safeGet('q')
      .replace(/\p{Cc}+/gu, ' ')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, 160),
    platform,
    officialOnly: official === 'true' || official === '1',
    riskTier: pick(safeGet('risk'), RISK_TIERS, 'all'),
    seedingTier: pick(safeGet('seeding'), SEEDING_TIERS, 'all'),
    sortBy: pick(safeGet('sort'), SORTS, 'trust_desc'),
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
  const riskTier = pickAllowedOption(
    safeFilters ? ownProp(safeFilters, 'riskTier') : undefined,
    RISK_TIERS,
    'all'
  );
  const seedingTier = pickAllowedOption(
    safeFilters ? ownProp(safeFilters, 'seedingTier') : undefined,
    SEEDING_TIERS,
    'all'
  );
  const sortBy = pickAllowedOption(
    safeFilters ? ownProp(safeFilters, 'sortBy') : undefined,
    SORTS,
    'trust_desc'
  );
  const safeQuery = (typeof rawQuery === 'string' ? rawQuery : '')
    .replace(/\p{Cc}+/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 160);
  if (safeQuery) params.set('q', safeQuery);
  const safePlatform = (typeof rawPlatform === 'string' ? rawPlatform : 'all')
    .replace(/\p{Cc}+/gu, '')
    .trim()
    .toLowerCase();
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
  if (typeof value !== 'number' && typeof value !== 'string') return fallback;
  let n = Number.NaN;
  if (typeof value === 'number') {
    n = value;
  } else {
    const cleaned = value.replace(/\p{Cc}+/gu, '').trim();
    if (
      cleaned.length > 0 &&
      cleaned.length <= 32 &&
      !/^[+-]?0[xbo]/i.test(cleaned)
    ) {
      n = Number(cleaned);
    }
  }
  return Number.isFinite(n) ? Math.min(100, Math.max(0, n)) : fallback;
}

function toSafeCount(value: unknown): number {
  if (typeof value !== 'number' && typeof value !== 'string') return 0;
  let n = Number.NaN;
  if (typeof value === 'number') {
    n = value;
  } else {
    const cleaned = value.replace(/\p{Cc}+/gu, '').trim();
    if (
      cleaned.length > 0 &&
      cleaned.length <= 32 &&
      !/^[+-]?0[xbo]/i.test(cleaned)
    ) {
      n = Number(cleaned);
    }
  }
  return Number.isFinite(n) && n > 0 ? Math.min(100_000_000, Math.floor(n)) : 0;
}

export function summarizeMerchantDirectory(
  merchants: readonly MerchantSummary[]
): MerchantDirectorySummary {
  const safeMerchants = Array.isArray(merchants)
    ? merchants
        .filter((m): m is MerchantSummary & Record<string, unknown> =>
          isPlainRecord(m)
        )
        .slice(0, MAX_MERCHANT_DIRECTORY_SCAN)
    : [];
  const platformCounts: Record<string, number> = {};
  let official = 0;
  let safe = 0;
  let trustSum = 0;
  let scored = 0;
  for (const m of safeMerchants) {
    const rawPlatform = ownProp(m, 'platform');
    const p = (typeof rawPlatform === 'string' ? rawPlatform : '')
      .replace(/\p{Cc}+/gu, '')
      .trim()
      .toLowerCase();
    if (isValidMerchantPlatform(p)) {
      const prev = Object.hasOwn(platformCounts, p)
        ? (platformCounts[p] ?? 0)
        : 0;
      platformCounts[p] = prev + 1;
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
  const total = safeMerchants.length;
  return {
    total,
    official,
    safe,
    avgTrust: scored > 0 ? Math.round(trustSum / scored) : null,
    platformCounts,
  };
}

/** Every store matching `filters`, in the chosen order. */
export function filterMerchantDirectory(
  merchants: readonly MerchantSummary[],
  filters: MerchantDirectoryFilters
): MerchantSummary[] {
  const safeMerchants = Array.isArray(merchants)
    ? merchants
        .filter((m): m is MerchantSummary & Record<string, unknown> =>
          isPlainRecord(m)
        )
        .slice(0, MAX_MERCHANT_DIRECTORY_SCAN)
    : [];
  const safeFilters = isPlainRecord(filters) ? filters : null;
  const rawFilterPlatform = safeFilters
    ? ownProp(safeFilters, 'platform')
    : undefined;
  const rawPlatform = (
    typeof rawFilterPlatform === 'string' ? rawFilterPlatform : 'all'
  )
    .replace(/\p{Cc}+/gu, '')
    .trim()
    .toLowerCase();
  const platform =
    rawPlatform !== 'all' && isValidMerchantPlatform(rawPlatform)
      ? rawPlatform
      : 'all';
  const officialOnly =
    (safeFilters ? ownProp(safeFilters, 'officialOnly') : undefined) === true;
  const riskTier = pickAllowedOption(
    safeFilters ? ownProp(safeFilters, 'riskTier') : undefined,
    RISK_TIERS,
    'all'
  );
  const seedingTier = pickAllowedOption(
    safeFilters ? ownProp(safeFilters, 'seedingTier') : undefined,
    SEEDING_TIERS,
    'all'
  );
  const sortBy = pickAllowedOption(
    safeFilters ? ownProp(safeFilters, 'sortBy') : undefined,
    SORTS,
    'trust_desc'
  );
  const rawFilterQuery = safeFilters
    ? ownProp(safeFilters, 'query')
    : undefined;
  const kw = (typeof rawFilterQuery === 'string' ? rawFilterQuery : '')
    .replace(/\p{Cc}+/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 160)
    .toLowerCase();
  const toCleanLower = (val: unknown): string =>
    typeof val === 'string'
      ? val
          .replace(/\p{Cc}+/gu, ' ')
          .replace(/\s+/g, ' ')
          .trim()
          .toLowerCase()
      : '';
  const filtered = safeMerchants.filter((m) => {
    const rawMerchantPlatform = ownProp(m, 'platform');
    const mPlatform =
      typeof rawMerchantPlatform === 'string'
        ? rawMerchantPlatform
            .replace(/\p{Cc}+/gu, '')
            .trim()
            .toLowerCase()
        : '';
    if (platform !== 'all' && mPlatform !== platform) {
      return false;
    }
    if (officialOnly && !isOfficialMerchantFlag(ownProp(m, 'is_official'))) {
      return false;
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
    if (riskTier !== 'all' && !trustKnown) return false;
    if (riskTier === 'safe' && trustScore < 80) return false;
    if (riskTier === 'moderate' && (trustScore < 60 || trustScore >= 80)) {
      return false;
    }
    if (riskTier === 'warning' && trustScore >= 60) return false;
    if (seedingTier === 'low' && (!reviewRiskKnown || reviewRiskScore > 15)) {
      return false;
    }
    if (
      seedingTier === 'elevated' &&
      (!reviewRiskKnown || reviewRiskScore <= 15)
    ) {
      return false;
    }
    if (kw) {
      const hit =
        toCleanLower(ownProp(m, 'name')).includes(kw) ||
        toCleanLower(ownProp(m, 'platform_shop_id')).includes(kw) ||
        mPlatform.includes(kw) ||
        toCleanLower(ownProp(m, 'slug')).includes(kw);
      if (!hit) return false;
    }
    return true;
  });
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
      ? Math.min(100_000, Math.floor(offset))
      : 0;
  const safeLimit =
    typeof limit === 'number' && Number.isFinite(limit) && limit >= 0
      ? Math.min(500, Math.floor(limit))
      : MERCHANT_PAGE_SIZE;
  return {
    items: matching.slice(start, start + safeLimit),
    matched: matching.length,
    offset: start,
  };
}
