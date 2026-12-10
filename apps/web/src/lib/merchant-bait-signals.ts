export const BAIT_PRICE_REASON_CODE = 'HIGH_BAIT_PRICE_LISTING_RATIO';
export const SEO_BAIT_OOS_REASON_CODE = 'SEO_BAIT_OUT_OF_STOCK_PATTERN';

const MAX_VALID_VND_PRICE = 5_000_000_000;
const MAX_SCAN_LISTINGS = 5_000;
const MAX_REASON_CODES = 50;
const UNSAFE_KEYS: ReadonlySet<string> = new Set([
  '__proto__',
  'constructor',
  'prototype',
]);

export interface MerchantBaitPriceSignal {
  readonly hasHighBaitPriceRatio: boolean;
  readonly hasSeoBaitOutOfStock: boolean;
  readonly baitPriceCount: number;
  readonly baitPriceRatioPct: number;
  readonly seoBaitOosCount: number;
  readonly seoBaitOosRatioPct: number;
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
    hasAnyBaitWarning: false,
  });

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    return false;
  }
  try {
    const proto = Object.getPrototypeOf(value);
    return proto === Object.prototype || proto === null;
  } catch {
    return false;
  }
}

function ownProp(obj: unknown, key: string): unknown {
  if (!isPlainRecord(obj) || UNSAFE_KEYS.has(key)) return undefined;
  try {
    return Object.hasOwn(obj, key) ? obj[key] : undefined;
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
  if (!Array.isArray(raw)) return set;
  const limit = Math.min(raw.length, MAX_REASON_CODES);
  for (let i = 0; i < limit; i += 1) {
    const entry = raw[i];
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
    hasAnyBaitWarning: hasHighBaitPriceRatio || hasSeoBaitOutOfStock,
  };
}

/**
 * Extracts persisted SEO bait-price and suspiciously-low bait signals from a
 * merchant's `review_risk_breakdown` JSONB (or legacy `metadata.review_risk_breakdown`).
 */
export function extractMerchantBaitSignal(
  rawBreakdown: unknown,
  fallbackMetadata?: unknown
): MerchantBaitPriceSignal {
  const fromTop = parseCandidate(rawBreakdown);
  if (fromTop) return fromTop;
  if (isPlainRecord(fallbackMetadata)) {
    const fromMeta = parseCandidate(
      ownProp(fallbackMetadata, 'review_risk_breakdown')
    );
    if (fromMeta) return fromMeta;
  }
  return EMPTY_MERCHANT_BAIT_SIGNAL;
}

/**
 * Evaluates a merchant's live crawled listings on `/merchants/[id]` to detect
 * `out_of_stock` rows priced >= 10% below the active market floor (`master_product.min_price`).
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
  if (!Array.isArray(listings) || listings.length === 0) {
    return {
      seoBaitOosCount: 0,
      seoBaitOosRatioPct: 0,
      hasSeoBaitOutOfStock: false,
    };
  }
  const limit = Math.min(listings.length, MAX_SCAN_LISTINGS);
  let totalChecked = 0;
  let seoBaitOosCount = 0;
  for (let i = 0; i < limit; i += 1) {
    const row = listings[i];
    if (!row || typeof row !== 'object') continue;
    const avail =
      typeof row.availability === 'string'
        ? row.availability.trim().toLowerCase()
        : '';
    if (avail === 'discontinued') continue;
    const price = row.price_current;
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
    const peerMin =
      row.master_product?.market_min_price ?? row.master_product?.min_price;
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
  const seoBaitOosCount = Math.max(
    persisted.seoBaitOosCount,
    liveFallback.seoBaitOosCount
  );
  const seoBaitOosRatioPct = Math.max(
    persisted.seoBaitOosRatioPct,
    liveFallback.seoBaitOosRatioPct
  );
  const hasSeoBaitOutOfStock =
    persisted.hasSeoBaitOutOfStock || liveFallback.hasSeoBaitOutOfStock;
  const hasHighBaitPriceRatio = persisted.hasHighBaitPriceRatio;

  return {
    hasHighBaitPriceRatio,
    hasSeoBaitOutOfStock,
    baitPriceCount: persisted.baitPriceCount,
    baitPriceRatioPct: persisted.baitPriceRatioPct,
    seoBaitOosCount,
    seoBaitOosRatioPct,
    hasAnyBaitWarning: hasHighBaitPriceRatio || hasSeoBaitOutOfStock,
  };
}
