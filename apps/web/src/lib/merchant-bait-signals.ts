import { isPlainRecord, safeIsArray } from './client-guards';
export const BAIT_PRICE_REASON_CODE = 'HIGH_BAIT_PRICE_LISTING_RATIO';
export const SEO_BAIT_OOS_REASON_CODE = 'SEO_BAIT_OUT_OF_STOCK_PATTERN';
export const COMMUNITY_BAIT_WARNING_MIN_REPORTERS = 3;

export const BAIT_REPORT_REASONS = [
  'messaged_out_of_stock',
  'quoted_higher_price',
  'bait_switch_model',
] as const;

export type BaitReportReason = (typeof BAIT_REPORT_REASONS)[number];

const UUID_REGEX =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MAX_VALID_VND_PRICE = 5_000_000_000;
const MAX_SCAN_LISTINGS = 5_000;
const MAX_REASON_CODES = 50;
const UNSAFE_KEYS: ReadonlySet<string> = new Set([
  '__proto__',
  'constructor',
  'prototype',
]);

export interface CommunityBaitReportSummary {
  readonly uniqueReporters90d: number;
  readonly messagedOosReporters90d: number;
  readonly quotedHigherReporters90d: number;
  readonly baitSwitchReporters90d: number;
  readonly totalReports90d: number;
  readonly lastReportedAt: string | null;
}

export interface MerchantBaitPriceSignal {
  readonly hasHighBaitPriceRatio: boolean;
  readonly hasSeoBaitOutOfStock: boolean;
  readonly baitPriceCount: number;
  readonly baitPriceRatioPct: number;
  readonly seoBaitOosCount: number;
  readonly seoBaitOosRatioPct: number;
  readonly communityReporters90d: number;
  readonly communityMessagedOosCount: number;
  readonly communityQuotedHigherCount: number;
  readonly communityBaitSwitchCount: number;
  readonly hasCommunityBaitWarning: boolean;
  readonly hasAnyBaitWarning: boolean;
}

export interface MerchantSeoBaitFallback {
  readonly seoBaitOosCount: number;
  readonly seoBaitOosRatioPct: number;
  readonly hasSeoBaitOutOfStock: boolean;
}

export const EMPTY_MERCHANT_BAIT_SIGNAL: MerchantBaitPriceSignal =
  Object.freeze({
    hasHighBaitPriceRatio: false,
    hasSeoBaitOutOfStock: false,
    baitPriceCount: 0,
    baitPriceRatioPct: 0,
    seoBaitOosCount: 0,
    seoBaitOosRatioPct: 0,
    communityReporters90d: 0,
    communityMessagedOosCount: 0,
    communityQuotedHigherCount: 0,
    communityBaitSwitchCount: 0,
    hasCommunityBaitWarning: false,
    hasAnyBaitWarning: false,
  });

function ownProp(obj: unknown, key: string): unknown {
  if (!isPlainRecord(obj) || UNSAFE_KEYS.has(key)) return undefined;
  try {
    return Object.hasOwn(obj, key) ? obj[key] : undefined;
  } catch {
    return undefined;
  }
}

function safeArrayLength(arr: readonly unknown[]): number {
  try {
    const len = arr.length;
    return typeof len === 'number' && Number.isFinite(len) && len > 0
      ? Math.floor(len)
      : 0;
  } catch {
    return 0;
  }
}

function safeOwnArrayItem(arr: readonly unknown[], index: number): unknown {
  try {
    return Object.hasOwn(arr, index) ? arr[index] : undefined;
  } catch {
    return undefined;
  }
}

function toSafeCount(raw: unknown): number {
  if (typeof raw !== 'number' || !Number.isFinite(raw) || raw <= 0) return 0;
  return Math.min(1_000_000, Math.floor(raw));
}

function toSafePct(raw: unknown): number {
  if (typeof raw !== 'number' || !Number.isFinite(raw) || raw <= 0) return 0;
  return Math.min(100, Math.round(raw));
}

function readReasonCodes(record: Record<string, unknown>): ReadonlySet<string> {
  const raw = ownProp(record, 'reason_codes');
  const set = new Set<string>();
  if (!safeIsArray(raw)) return set;
  const limit = Math.min(safeArrayLength(raw), MAX_REASON_CODES);
  for (let i = 0; i < limit; i += 1) {
    const entry = safeOwnArrayItem(raw, i);
    if (typeof entry === 'string' && entry.length <= 80) {
      set.add(entry.trim());
    }
  }
  return set;
}

function parseCandidate(raw: unknown): MerchantBaitPriceSignal | null {
  if (!isPlainRecord(raw)) return null;
  const codes = readReasonCodes(raw);
  const baitPriceCount = toSafeCount(ownProp(raw, 'bait_price_count'));
  const baitPriceRatioPct = toSafePct(ownProp(raw, 'bait_price_ratio_pct'));
  const seoBaitOosCount = toSafeCount(ownProp(raw, 'seo_bait_oos_count'));
  const seoBaitOosRatioPct = toSafePct(ownProp(raw, 'seo_bait_oos_ratio_pct'));
  const hasHighBaitPriceRatio = codes.has(BAIT_PRICE_REASON_CODE);
  const hasSeoBaitOutOfStock = codes.has(SEO_BAIT_OOS_REASON_CODE);

  if (
    !hasHighBaitPriceRatio &&
    !hasSeoBaitOutOfStock &&
    baitPriceCount === 0 &&
    baitPriceRatioPct === 0 &&
    seoBaitOosCount === 0 &&
    seoBaitOosRatioPct === 0 &&
    codes.size === 0
  ) {
    return null;
  }

  return {
    hasHighBaitPriceRatio,
    hasSeoBaitOutOfStock,
    baitPriceCount,
    baitPriceRatioPct,
    seoBaitOosCount,
    seoBaitOosRatioPct,
    communityReporters90d: 0,
    communityMessagedOosCount: 0,
    communityQuotedHigherCount: 0,
    communityBaitSwitchCount: 0,
    hasCommunityBaitWarning: false,
    hasAnyBaitWarning: hasHighBaitPriceRatio || hasSeoBaitOutOfStock,
  };
}

function mergeBaitSignals(
  a: MerchantBaitPriceSignal,
  b: MerchantBaitPriceSignal
): MerchantBaitPriceSignal {
  const hasHighBaitPriceRatio =
    a.hasHighBaitPriceRatio || b.hasHighBaitPriceRatio;
  const hasSeoBaitOutOfStock = a.hasSeoBaitOutOfStock || b.hasSeoBaitOutOfStock;
  const hasCommunityBaitWarning =
    a.hasCommunityBaitWarning || b.hasCommunityBaitWarning;
  return {
    hasHighBaitPriceRatio,
    hasSeoBaitOutOfStock,
    baitPriceCount: Math.max(a.baitPriceCount, b.baitPriceCount),
    baitPriceRatioPct: Math.max(a.baitPriceRatioPct, b.baitPriceRatioPct),
    seoBaitOosCount: Math.max(a.seoBaitOosCount, b.seoBaitOosCount),
    seoBaitOosRatioPct: Math.max(a.seoBaitOosRatioPct, b.seoBaitOosRatioPct),
    communityReporters90d: Math.max(
      a.communityReporters90d,
      b.communityReporters90d
    ),
    communityMessagedOosCount: Math.max(
      a.communityMessagedOosCount,
      b.communityMessagedOosCount
    ),
    communityQuotedHigherCount: Math.max(
      a.communityQuotedHigherCount,
      b.communityQuotedHigherCount
    ),
    communityBaitSwitchCount: Math.max(
      a.communityBaitSwitchCount,
      b.communityBaitSwitchCount
    ),
    hasCommunityBaitWarning,
    hasAnyBaitWarning:
      hasHighBaitPriceRatio || hasSeoBaitOutOfStock || hasCommunityBaitWarning,
  };
}

/**
 * Extracts persisted SEO bait-price and suspiciously-low bait signals from a
 * merchant's `review_risk_breakdown` JSONB and `merchants.metadata` (merging
 * all available sources so non-bait reason codes in `review_risk_breakdown`
 * never mask bait flags persisted in `merchants.metadata`, #4817).
 */
export function extractMerchantBaitSignal(
  rawBreakdown: unknown,
  fallbackMetadata?: unknown
): MerchantBaitPriceSignal {
  let merged: MerchantBaitPriceSignal | null = parseCandidate(rawBreakdown);
  if (isPlainRecord(fallbackMetadata)) {
    const fromMeta = parseCandidate(
      ownProp(fallbackMetadata, 'review_risk_breakdown')
    );
    if (fromMeta) {
      merged = merged ? mergeBaitSignals(merged, fromMeta) : fromMeta;
    }
    const fromTopMeta = parseCandidate(fallbackMetadata);
    if (fromTopMeta) {
      merged = merged ? mergeBaitSignals(merged, fromTopMeta) : fromTopMeta;
    }
  }
  return merged ?? EMPTY_MERCHANT_BAIT_SIGNAL;
}

/**
 * Evaluates a merchant's live crawled listings on `/merchants/[id]` to detect
 * `out_of_stock` rows priced >= 10% below the active market floor (`master_product.market_min_price`).
 * Excludes `discontinued` rows (removed/404 pages) and guards against single-SKU false positives.
 */
export function evaluateListingSeoBaitFallback(
  listings: readonly {
    readonly availability?: string | null;
    readonly price_current?: number | null;
    readonly master_product?: {
      readonly market_min_price?: number | null;
      readonly min_price?: number | null;
    } | null;
  }[]
): MerchantSeoBaitFallback {
  if (!safeIsArray(listings)) {
    return {
      seoBaitOosCount: 0,
      seoBaitOosRatioPct: 0,
      hasSeoBaitOutOfStock: false,
    };
  }
  const limit = Math.min(safeArrayLength(listings), MAX_SCAN_LISTINGS);
  let totalChecked = 0;
  let seoBaitOosCount = 0;
  for (let i = 0; i < limit; i += 1) {
    const row = safeOwnArrayItem(listings, i);
    if (!isPlainRecord(row)) continue;
    const rawAvail = ownProp(row, 'availability');
    const avail =
      typeof rawAvail === 'string' ? rawAvail.trim().toLowerCase() : '';
    if (avail === 'discontinued') continue;
    const price = ownProp(row, 'price_current');
    if (
      typeof price !== 'number' ||
      !Number.isFinite(price) ||
      price <= 0 ||
      price > MAX_VALID_VND_PRICE
    ) {
      continue;
    }
    totalChecked += 1;
    if (avail !== 'out_of_stock') continue;
    const masterProduct = ownProp(row, 'master_product');
    const rawMarketMin = ownProp(masterProduct, 'market_min_price');
    const peerMin =
      rawMarketMin !== undefined && rawMarketMin !== null
        ? rawMarketMin
        : ownProp(masterProduct, 'min_price');
    if (
      typeof peerMin === 'number' &&
      Number.isFinite(peerMin) &&
      peerMin > 0 &&
      peerMin <= MAX_VALID_VND_PRICE &&
      price <= peerMin * 0.9
    ) {
      seoBaitOosCount += 1;
    }
  }

  const ratio = totalChecked > 0 ? seoBaitOosCount / totalChecked : 0;
  const seoBaitOosRatioPct = Math.round(ratio * 100);
  const hasSeoBaitOutOfStock =
    seoBaitOosCount >= 3 || (seoBaitOosCount >= 2 && ratio >= 0.15);

  return {
    seoBaitOosCount,
    seoBaitOosRatioPct,
    hasSeoBaitOutOfStock,
  };
}

/**
 * Combines persisted auditor bait signals with live listing fallback counts.
 */
export function mergeMerchantBaitSignals(
  persisted: MerchantBaitPriceSignal,
  liveFallback: MerchantSeoBaitFallback
): MerchantBaitPriceSignal {
  const persistedSeoCount = toSafeCount(ownProp(persisted, 'seoBaitOosCount'));
  const fallbackSeoCount = toSafeCount(
    ownProp(liveFallback, 'seoBaitOosCount')
  );
  const persistedSeoPct = toSafePct(ownProp(persisted, 'seoBaitOosRatioPct'));
  const fallbackSeoPct = toSafePct(ownProp(liveFallback, 'seoBaitOosRatioPct'));
  const seoBaitOosCount = Math.max(persistedSeoCount, fallbackSeoCount);
  const seoBaitOosRatioPct = Math.max(persistedSeoPct, fallbackSeoPct);
  const hasSeoBaitOutOfStock =
    ownProp(persisted, 'hasSeoBaitOutOfStock') === true ||
    ownProp(liveFallback, 'hasSeoBaitOutOfStock') === true;
  const hasHighBaitPriceRatio =
    ownProp(persisted, 'hasHighBaitPriceRatio') === true;
  const baitPriceCount = toSafeCount(ownProp(persisted, 'baitPriceCount'));
  const baitPriceRatioPct = toSafePct(ownProp(persisted, 'baitPriceRatioPct'));
  const communityReporters90d = toSafeCount(
    ownProp(persisted, 'communityReporters90d')
  );
  const communityMessagedOosCount = toSafeCount(
    ownProp(persisted, 'communityMessagedOosCount')
  );
  const communityQuotedHigherCount = toSafeCount(
    ownProp(persisted, 'communityQuotedHigherCount')
  );
  const communityBaitSwitchCount = toSafeCount(
    ownProp(persisted, 'communityBaitSwitchCount')
  );
  const hasCommunityBaitWarning =
    ownProp(persisted, 'hasCommunityBaitWarning') === true ||
    communityReporters90d >= COMMUNITY_BAIT_WARNING_MIN_REPORTERS;

  return {
    hasHighBaitPriceRatio,
    hasSeoBaitOutOfStock,
    baitPriceCount,
    baitPriceRatioPct,
    seoBaitOosCount,
    seoBaitOosRatioPct,
    communityReporters90d,
    communityMessagedOosCount,
    communityQuotedHigherCount,
    communityBaitSwitchCount,
    hasCommunityBaitWarning,
    hasAnyBaitWarning:
      hasHighBaitPriceRatio || hasSeoBaitOutOfStock || hasCommunityBaitWarning,
  };
}

/**
 * Safely parses a single row returned by `rate.get_merchant_bait_report_summary(uuid[])`.
 */
export function parseCommunityBaitSummaryRow(
  raw: unknown
): (CommunityBaitReportSummary & { readonly merchantId: string }) | null {
  if (!isPlainRecord(raw)) return null;
  const rawId = ownProp(raw, 'merchant_id');
  if (typeof rawId !== 'string') return null;
  const merchantId = rawId.trim();
  if (!UUID_REGEX.test(merchantId)) return null;
  const uniqueReporters90d = toSafeCount(ownProp(raw, 'unique_reporters_90d'));
  if (uniqueReporters90d < COMMUNITY_BAIT_WARNING_MIN_REPORTERS) return null;
  const rawLast = ownProp(raw, 'last_reported_at');
  const lastReportedAt =
    typeof rawLast === 'string' &&
    rawLast.trim().length > 0 &&
    rawLast.length <= 64
      ? rawLast.trim()
      : null;

  return {
    merchantId,
    uniqueReporters90d,
    messagedOosReporters90d: toSafeCount(
      ownProp(raw, 'messaged_oos_reporters_90d')
    ),
    quotedHigherReporters90d: toSafeCount(
      ownProp(raw, 'quoted_higher_reporters_90d')
    ),
    baitSwitchReporters90d: toSafeCount(
      ownProp(raw, 'bait_switch_reporters_90d')
    ),
    totalReports90d: toSafeCount(ownProp(raw, 'total_reports_90d')),
    lastReportedAt,
  };
}

/**
 * Merges 90-day community bait-price report aggregates into a merchant's bait signal.
 * Only activates `hasCommunityBaitWarning` when >= 3 distinct eligible reporters exist.
 */
export function mergeCommunityBaitSummary(
  signal: MerchantBaitPriceSignal,
  summary: CommunityBaitReportSummary | null | undefined
): MerchantBaitPriceSignal {
  const base = mergeMerchantBaitSignals(signal, {
    seoBaitOosCount: 0,
    seoBaitOosRatioPct: 0,
    hasSeoBaitOutOfStock: false,
  });
  if (!isPlainRecord(summary)) return base;

  const uniqueReporters90d = toSafeCount(
    ownProp(summary, 'uniqueReporters90d')
  );
  if (uniqueReporters90d < COMMUNITY_BAIT_WARNING_MIN_REPORTERS) {
    return base;
  }

  const communityMessagedOosCount = toSafeCount(
    ownProp(summary, 'messagedOosReporters90d')
  );
  const communityQuotedHigherCount = toSafeCount(
    ownProp(summary, 'quotedHigherReporters90d')
  );
  const communityBaitSwitchCount = toSafeCount(
    ownProp(summary, 'baitSwitchReporters90d')
  );

  return {
    ...base,
    communityReporters90d: uniqueReporters90d,
    communityMessagedOosCount,
    communityQuotedHigherCount,
    communityBaitSwitchCount,
    hasCommunityBaitWarning: true,
    hasAnyBaitWarning: true,
  };
}
