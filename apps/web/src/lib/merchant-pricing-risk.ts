import {
  isPlainOrDelegatedRecord,
  normalizeZero,
  safeIsArray,
  sanitizeLoneSurrogates,
} from './client-guards';

export const PRICING_RISK_REASON_CODES = [
  'ELEVATED_FAKE_SALE_RATIO',
  'HIGH_BAIT_PRICE_LISTING_RATIO',
  'SEO_BAIT_OUT_OF_STOCK_PATTERN',
  'LOW_STORE_RATING_PENALTY',
] as const;

export type PricingRiskReasonCode = (typeof PRICING_RISK_REASON_CODES)[number];

const PRICING_RISK_REASON_SET: ReadonlySet<string> = new Set(
  PRICING_RISK_REASON_CODES
);

const UNSAFE_KEYS: ReadonlySet<string> = new Set([
  '__proto__',
  'constructor',
  'prototype',
]);

const MAX_REASON_CODES = 50;
// Match MERCHANT_RISK_CLEAN_BELOW (20): do not synthesize elevated pricing
// warnings from tiny non-zero ratios (e.g. 1% on clean official stores with
// score < 20) when no explicit warning reason_code was stored.
const PRICING_RISK_REASON_FALLBACK_MIN_SCORE = 20;

export interface MerchantPricingRisk {
  readonly score: number;
  readonly reason_codes: readonly PricingRiskReasonCode[];
  readonly fake_sale_ratio_pct: number | null;
  readonly bait_price_ratio_pct: number | null;
  readonly seo_bait_oos_ratio_pct: number | null;
}

function ownProp(obj: unknown, key: string): unknown {
  if (!isPlainOrDelegatedRecord(obj) || UNSAFE_KEYS.has(key)) return undefined;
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

function toBoundedScore100Int(raw: unknown): number | null {
  if (typeof raw !== 'number' || !Number.isFinite(raw)) return null;
  return normalizeZero(Math.max(0, Math.min(100, Math.round(raw))));
}

function toBoundedRatioPctOrNull(raw: unknown): number | null {
  if (typeof raw !== 'number' || !Number.isFinite(raw)) return null;
  const clamped = Math.max(0, Math.min(100, raw));
  return normalizeZero(Math.round(clamped * 10) / 10);
}

function isFiniteNumber(raw: unknown): raw is number {
  return typeof raw === 'number' && Number.isFinite(raw);
}

/**
 * True when a record carries Rate's own pricing-risk heuristic markers
 * (`algorithm_meta.algo`, `reason_codes`, or pricing ratio/count fields),
 * allowing legacy `dosafe_risk_score` keys written by Rate Services to be read
 * strictly as pricing risk - never as DOSafe scam risk (DOS/Rate#4817).
 */
export function hasPricingRiskHeuristicMarker(record: unknown): boolean {
  if (!isPlainOrDelegatedRecord(record)) return false;
  const algoMeta = ownProp(record, 'algorithm_meta');
  if (isPlainOrDelegatedRecord(algoMeta)) {
    const algo = ownProp(algoMeta, 'algo');
    if (typeof algo === 'string' && algo.trim().length > 0) {
      return true;
    }
  }
  if (safeIsArray(ownProp(record, 'reason_codes'))) {
    return true;
  }
  return (
    isFiniteNumber(ownProp(record, 'fake_sale_ratio_pct')) ||
    isFiniteNumber(ownProp(record, 'bait_price_ratio_pct')) ||
    isFiniteNumber(ownProp(record, 'seo_bait_oos_ratio_pct')) ||
    isFiniteNumber(ownProp(record, 'bait_price_count')) ||
    isFiniteNumber(ownProp(record, 'seo_bait_oos_count'))
  );
}

function extractPricingReasonCodes(
  record: Record<string, unknown>
): PricingRiskReasonCode[] {
  const raw = ownProp(record, 'reason_codes');
  if (!safeIsArray(raw)) return [];
  const limit = Math.min(safeArrayLength(raw), MAX_REASON_CODES);
  const seen = new Set<PricingRiskReasonCode>();
  const out: PricingRiskReasonCode[] = [];
  for (let i = 0; i < limit; i += 1) {
    const entry = safeOwnArrayItem(raw, i);
    if (typeof entry !== 'string' || entry.length > 80) continue;
    const trimmed = sanitizeLoneSurrogates(entry).trim();
    if (
      PRICING_RISK_REASON_SET.has(trimmed) &&
      !seen.has(trimmed as PricingRiskReasonCode)
    ) {
      const code = trimmed as PricingRiskReasonCode;
      seen.add(code);
      out.push(code);
    }
  }
  return out;
}

function parsePricingRiskCandidate(raw: unknown): MerchantPricingRisk | null {
  if (!isPlainOrDelegatedRecord(raw)) return null;
  const explicitPricingScore = toBoundedScore100Int(
    ownProp(raw, 'pricing_risk_score')
  );
  const legacyPricingScore =
    explicitPricingScore === null && hasPricingRiskHeuristicMarker(raw)
      ? toBoundedScore100Int(ownProp(raw, 'dosafe_risk_score'))
      : null;
  const score = explicitPricingScore ?? legacyPricingScore;
  if (score === null) return null;

  return {
    score,
    reason_codes: extractPricingReasonCodes(raw),
    fake_sale_ratio_pct: toBoundedRatioPctOrNull(
      ownProp(raw, 'fake_sale_ratio_pct')
    ),
    bait_price_ratio_pct: toBoundedRatioPctOrNull(
      ownProp(raw, 'bait_price_ratio_pct')
    ),
    seo_bait_oos_ratio_pct: toBoundedRatioPctOrNull(
      ownProp(raw, 'seo_bait_oos_ratio_pct')
    ),
  };
}

/**
 * Extracts Rate's own pricing risk score and reasons from `review_risk_breakdown`
 * or `merchants.metadata`. Supports both the future `pricing_risk_score` field
 * and legacy Rate Services `dosafe_risk_score` when heuristic markers are present.
 */
export function extractMerchantPricingRisk(
  rawBreakdown: unknown,
  fallbackMetadata?: unknown
): MerchantPricingRisk | null {
  const fromTop = parsePricingRiskCandidate(rawBreakdown);
  if (fromTop) return fromTop;
  if (isPlainOrDelegatedRecord(fallbackMetadata)) {
    const nested = ownProp(fallbackMetadata, 'review_risk_breakdown');
    const fromNested = parsePricingRiskCandidate(nested);
    if (fromNested) return fromNested;
    const fromMeta = parsePricingRiskCandidate(fallbackMetadata);
    if (fromMeta) return fromMeta;
  }
  return null;
}

/**
 * Sanitizes an untrusted or serialized `MerchantPricingRisk` object (from API
 * payloads or RSC/client props) into a safe bounded shape.
 */
export function sanitizeMerchantPricingRisk(
  raw: unknown
): MerchantPricingRisk | null {
  if (!isPlainOrDelegatedRecord(raw)) return null;
  const score = toBoundedScore100Int(ownProp(raw, 'score'));
  if (score === null) return null;
  return {
    score,
    reason_codes: extractPricingReasonCodes(raw),
    fake_sale_ratio_pct: toBoundedRatioPctOrNull(
      ownProp(raw, 'fake_sale_ratio_pct')
    ),
    bait_price_ratio_pct: toBoundedRatioPctOrNull(
      ownProp(raw, 'bait_price_ratio_pct')
    ),
    seo_bait_oos_ratio_pct: toBoundedRatioPctOrNull(
      ownProp(raw, 'seo_bait_oos_ratio_pct')
    ),
  };
}

/**
 * Resolves a merchant's pricing risk from either its pre-extracted `pricing_risk`
 * field, its raw `review_risk_breakdown` / `metadata`, or bare `pricing_risk_score`.
 */
export function resolveMerchantPricingRisk(
  merchant: unknown
): MerchantPricingRisk | null {
  if (!isPlainOrDelegatedRecord(merchant)) return null;
  const direct = sanitizeMerchantPricingRisk(ownProp(merchant, 'pricing_risk'));
  if (direct) return direct;
  const extracted = extractMerchantPricingRisk(
    ownProp(merchant, 'review_risk_breakdown'),
    ownProp(merchant, 'metadata')
  );
  if (extracted) return extracted;
  const bareScore = toBoundedScore100Int(
    ownProp(merchant, 'pricing_risk_score')
  );
  if (bareScore !== null) {
    return {
      score: bareScore,
      reason_codes: [],
      fake_sale_ratio_pct: null,
      bait_price_ratio_pct: null,
      seo_bait_oos_ratio_pct: null,
    };
  }
  return null;
}

export function knownPricingRiskScore(merchant: unknown): number | null {
  return resolveMerchantPricingRisk(merchant)?.score ?? null;
}

function formatRatioPct(pct: number | null): string | null {
  if (pct === null || !Number.isFinite(pct) || pct <= 0) return null;
  return Number.isInteger(pct) ? `${pct}%` : `${pct.toFixed(1)}%`;
}

function isVietnameseLocale(locale: string | null | undefined): boolean {
  return typeof locale === 'string' && locale.toLowerCase().startsWith('vi');
}

export function formatMerchantPricingRiskReason(
  code: PricingRiskReasonCode,
  pricingRisk: MerchantPricingRisk,
  locale: string = 'vi'
): string {
  const safe = sanitizeMerchantPricingRisk(pricingRisk);
  const vi = isVietnameseLocale(locale);
  if (code === 'ELEVATED_FAKE_SALE_RATIO') {
    const pct = formatRatioPct(safe?.fake_sale_ratio_pct ?? null);
    if (vi) {
      return pct ? `Tỷ lệ giảm giá ảo cao (${pct})` : 'Tỷ lệ giảm giá ảo cao';
    }
    return pct
      ? `Elevated fake-sale ratio (${pct})`
      : 'Elevated fake-sale ratio';
  }
  if (code === 'HIGH_BAIT_PRICE_LISTING_RATIO') {
    const pct = formatRatioPct(safe?.bait_price_ratio_pct ?? null);
    if (vi) {
      return pct
        ? `Tỷ lệ giá mồi thấp bất thường (${pct})`
        : 'Tỷ lệ giá mồi thấp bất thường';
    }
    return pct
      ? `High bait-price listing ratio (${pct})`
      : 'High bait-price listing ratio';
  }
  if (code === 'SEO_BAIT_OUT_OF_STOCK_PATTERN') {
    const pct = formatRatioPct(safe?.seo_bait_oos_ratio_pct ?? null);
    if (vi) {
      return pct
        ? `Dấu hiệu treo giá thấp khi hết hàng (${pct})`
        : 'Dấu hiệu treo giá thấp khi hết hàng';
    }
    return pct
      ? `Out-of-stock SEO bait-price pattern (${pct})`
      : 'Out-of-stock SEO bait-price pattern';
  }
  return vi ? 'Điểm đánh giá gian hàng thấp' : 'Low store rating penalty';
}

/**
 * Formats all stored pricing-risk reasons for a merchant in the requested locale.
 * Never describes pricing anomalies as DOSafe scam alerts.
 */
export function formatMerchantPricingRiskReasons(
  pricingRisk: MerchantPricingRisk | null | undefined,
  locale: string = 'vi'
): string[] {
  const safe = sanitizeMerchantPricingRisk(pricingRisk);
  if (!safe) return [];
  const reasons: string[] = [];
  for (let i = 0; i < safe.reason_codes.length; i += 1) {
    reasons.push(
      formatMerchantPricingRiskReason(safe.reason_codes[i]!, safe, locale)
    );
  }
  if (
    reasons.length === 0 &&
    safe.score >= PRICING_RISK_REASON_FALLBACK_MIN_SCORE
  ) {
    if (safe.fake_sale_ratio_pct !== null && safe.fake_sale_ratio_pct > 0) {
      reasons.push(
        formatMerchantPricingRiskReason(
          'ELEVATED_FAKE_SALE_RATIO',
          safe,
          locale
        )
      );
    }
    if (safe.bait_price_ratio_pct !== null && safe.bait_price_ratio_pct > 0) {
      reasons.push(
        formatMerchantPricingRiskReason(
          'HIGH_BAIT_PRICE_LISTING_RATIO',
          safe,
          locale
        )
      );
    }
    if (
      safe.seo_bait_oos_ratio_pct !== null &&
      safe.seo_bait_oos_ratio_pct > 0
    ) {
      reasons.push(
        formatMerchantPricingRiskReason(
          'SEO_BAIT_OUT_OF_STOCK_PATTERN',
          safe,
          locale
        )
      );
    }
  }
  return reasons;
}

export function formatMerchantPricingRiskSummaryText(
  pricingRisk: MerchantPricingRisk | null | undefined,
  locale: string = 'vi'
): string | null {
  const reasons = formatMerchantPricingRiskReasons(pricingRisk, locale);
  return reasons.length > 0 ? reasons.join('; ') : null;
}
