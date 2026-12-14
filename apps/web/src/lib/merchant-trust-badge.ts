import {
  hasReviewRiskEvidence,
  knownDosafeRiskScore,
  reviewRiskScoreOrNull,
} from './rate-domain-shell';

const VERIFIED_SAFE_MAX_DOSAFE_RISK = 15;
const VERIFIED_SAFE_MAX_REVIEW_RISK = 20;
const VERIFIED_SAFE_MIN_TRUST_SCORE = 85;
const MAX_BREAKDOWN_KEYS = 100;

const UNSAFE_KEYS: ReadonlySet<string> = new Set([
  '__proto__',
  'constructor',
  'prototype',
]);
const HAS_LONE_SURROGATE_RE =
  /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

type MerchantTrustBadgeReason =
  | 'dosafe_low_risk'
  | 'review_risk_clean'
  | 'review_risk_unmeasured'
  | 'official_store'
  | 'combined_trust_high'
  | 'active_offers_present'
  | 'no_active_fake_discounts'
  | 'missing_dosafe_score'
  | 'dosafe_risk_too_high'
  | 'review_risk_too_high'
  | 'invalid_review_score'
  | 'trust_score_below_threshold'
  | 'no_active_offers'
  | 'missing_fake_discount_audit'
  | 'active_fake_discounts_detected'
  | 'bait_price_pattern_detected';

export interface MerchantTrustBadgeInput {
  dosafe_risk_score?: number | string | null;
  dosafe_risk_known?: boolean;
  review_risk_score?: number | string | null;
  review_risk_breakdown?: {
    total_reviews?: unknown;
    reason_codes?: unknown;
  } | null;
  bait_price_signal?: { readonly hasAnyBaitWarning?: boolean } | null;
  risk_score?: number | string | null;
  trust_score?: number | string | null;
  is_official?: boolean | null;
  offerCount?: number | null;
  product_count?: number | null;
  activeFakeDiscountCount?: number | null;
  fakeDiscountCount?: number | null;
}

interface MerchantTrustBadgeSignals {
  dosafeRiskScore: number | null;
  reviewRiskScore: number | null;
  combinedTrustScore: number | null;
  isOfficial: boolean;
  offerCount: number;
  activeFakeDiscountCount: number | null;
}

export interface MerchantTrustBadgeResult {
  verifiedSafe: boolean;
  badgeCode: 'verified_safe' | null;
  reasons: MerchantTrustBadgeReason[];
  failedReasons: MerchantTrustBadgeReason[];
  signals: MerchantTrustBadgeSignals;
}

function normalizeZero(value: number): number {
  return Object.is(value, -0) ? 0 : value;
}

function toBoundedScore100(raw: unknown): number | null {
  if (raw === null || raw === undefined) return null;
  if (typeof raw !== 'number' && typeof raw !== 'string') return null;
  if (typeof raw === 'string') {
    if (HAS_LONE_SURROGATE_RE.test(raw) || /[\p{Cc}]/u.test(raw)) return null;
    const trimmed = raw.trim();
    if (!trimmed || trimmed.length > 32 || /^[+-]?0[xbo]/i.test(trimmed)) {
      return null;
    }
    const num = Number(trimmed);
    if (!Number.isFinite(num) || num < 0 || num > 100) return null;
    return normalizeZero(num);
  }
  if (!Number.isFinite(raw) || raw < 0 || raw > 100) return null;
  return normalizeZero(raw);
}

function hasExplicitScoreInput(raw: unknown): boolean {
  return (
    raw !== null &&
    raw !== undefined &&
    !(typeof raw === 'string' && raw.trim() === '')
  );
}

function toNonNegativeCountOrNull(raw: unknown): number | null {
  if (raw === null || raw === undefined) return null;
  if (typeof raw !== 'number' || !Number.isSafeInteger(raw)) return null;
  if (raw < 0) return null;
  return normalizeZero(raw);
}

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
  if (proto === Object.prototype || proto === null) {
    return true;
  }
  if (typeof proto === 'object') {
    try {
      return (
        Object.getPrototypeOf(proto) === Object.prototype &&
        !Object.hasOwn(proto, 'constructor')
      );
    } catch {
      return false;
    }
  }
  return false;
}

function ownProp(obj: unknown, key: string): unknown {
  if (!isPlainRecord(obj) || UNSAFE_KEYS.has(key)) return undefined;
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

function sanitizeReviewRiskBreakdown(
  raw: unknown
): { total_reviews?: unknown } | null {
  if (!isPlainRecord(raw)) return null;
  let keys: string[];
  try {
    keys = Object.keys(raw);
  } catch {
    return null;
  }
  const sanitized: Record<string, unknown> = {};
  const limit = Math.min(keys.length, MAX_BREAKDOWN_KEYS);
  for (let i = 0; i < limit; i += 1) {
    const key = keys[i]!;
    if (UNSAFE_KEYS.has(key)) continue;
    setOwnProperty(sanitized, key, ownProp(raw, key));
  }
  return sanitized;
}

/**
 * Evaluates whether a merchant qualifies for the truthful `verified_safe` badge
 * using strictly verified live catalog, risk, and discount-audit signals.
 * Never fabricates or implies unbacked historical audit windows.
 */
export function evaluateMerchantTrustBadge(
  rawInput: MerchantTrustBadgeInput
): MerchantTrustBadgeResult {
  const input: Record<string, unknown> = isPlainRecord(rawInput)
    ? rawInput
    : {};

  const rawDosafeScore = ownProp(input, 'dosafe_risk_score');
  const rawDosafeKnown = ownProp(input, 'dosafe_risk_known');
  // Validate before knownDosafeRiskScore so whitespace-only strings or booleans
  // never coerce to 0.
  const preValidatedDosafe = toBoundedScore100(rawDosafeScore);
  const dosafeRiskScore =
    preValidatedDosafe === null
      ? null
      : knownDosafeRiskScore({
          dosafe_risk_score: preValidatedDosafe,
          dosafe_risk_known:
            typeof rawDosafeKnown === 'boolean' ? rawDosafeKnown : undefined,
        });

  const rawReviewScore = ownProp(input, 'review_risk_score');
  const sanitizedReviewBreakdown = sanitizeReviewRiskBreakdown(
    ownProp(input, 'review_risk_breakdown')
  );
  const hasRawReviewInput = hasExplicitScoreInput(rawReviewScore);
  const reviewEvidencePresent = hasReviewRiskEvidence(sanitizedReviewBreakdown);
  // Normalize defined non-null input via toBoundedScore100 before reviewRiskScoreOrNull
  // so hex/boolean runtime inputs cannot bypass bounds checks while preserving null/0/'0'.
  const preValidatedReview =
    rawReviewScore === null || rawReviewScore === undefined
      ? null
      : toBoundedScore100(rawReviewScore);
  const reviewRiskScore =
    preValidatedReview === null
      ? null
      : reviewRiskScoreOrNull({
          review_risk_score: preValidatedReview,
          review_risk_breakdown: sanitizedReviewBreakdown,
        });
  const invalidReviewScore =
    hasRawReviewInput && reviewEvidencePresent && reviewRiskScore === null;

  const rawTrustScore = ownProp(input, 'trust_score');
  const rawRiskScore = ownProp(input, 'risk_score');
  const explicitTrust = toBoundedScore100(rawTrustScore);
  const explicitRisk = toBoundedScore100(rawRiskScore);
  const hasInvalidExplicitTrust =
    hasExplicitScoreInput(rawTrustScore) && explicitTrust === null;
  const hasInvalidExplicitRisk =
    !hasExplicitScoreInput(rawTrustScore) &&
    hasExplicitScoreInput(rawRiskScore) &&
    explicitRisk === null;
  let combinedTrustScore: number | null = null;
  if (explicitTrust !== null) {
    combinedTrustScore = normalizeZero(Math.round(explicitTrust * 100) / 100);
  } else if (hasInvalidExplicitTrust) {
    combinedTrustScore = null;
  } else if (explicitRisk !== null) {
    combinedTrustScore = normalizeZero(
      Math.round((100 - explicitRisk) * 100) / 100
    );
  } else if (hasInvalidExplicitRisk) {
    combinedTrustScore = null;
  } else if (dosafeRiskScore !== null || reviewRiskScore !== null) {
    const worstRisk = Math.max(dosafeRiskScore ?? 0, reviewRiskScore ?? 0);
    combinedTrustScore = normalizeZero(
      Math.round((100 - worstRisk) * 100) / 100
    );
  }

  const isOfficial = ownProp(input, 'is_official') === true;
  const rawOfferCount = ownProp(input, 'offerCount');
  const rawProductCount = ownProp(input, 'product_count');
  const offerCount =
    toNonNegativeCountOrNull(rawOfferCount ?? rawProductCount) ?? 0;
  const rawActiveFakeDiscountCount = ownProp(input, 'activeFakeDiscountCount');
  const rawFakeDiscountCount = ownProp(input, 'fakeDiscountCount');
  const activeFakeDiscountCount = toNonNegativeCountOrNull(
    rawActiveFakeDiscountCount ?? rawFakeDiscountCount
  );

  const passedReasons: MerchantTrustBadgeReason[] = [];
  const failedReasons: MerchantTrustBadgeReason[] = [];

  if (dosafeRiskScore === null) {
    appendItem(failedReasons, 'missing_dosafe_score');
  } else if (dosafeRiskScore > VERIFIED_SAFE_MAX_DOSAFE_RISK) {
    appendItem(failedReasons, 'dosafe_risk_too_high');
  } else {
    appendItem(passedReasons, 'dosafe_low_risk');
  }

  if (invalidReviewScore) {
    appendItem(failedReasons, 'invalid_review_score');
  } else if (reviewRiskScore === null) {
    appendItem(passedReasons, 'review_risk_unmeasured');
  } else if (reviewRiskScore > VERIFIED_SAFE_MAX_REVIEW_RISK) {
    appendItem(failedReasons, 'review_risk_too_high');
  } else {
    appendItem(passedReasons, 'review_risk_clean');
  }

  const meetsAuthority = isOfficial;
  const meetsCombinedTrust =
    combinedTrustScore !== null &&
    combinedTrustScore >= VERIFIED_SAFE_MIN_TRUST_SCORE;
  if (meetsAuthority || meetsCombinedTrust) {
    if (meetsAuthority) appendItem(passedReasons, 'official_store');
    if (meetsCombinedTrust) appendItem(passedReasons, 'combined_trust_high');
  } else {
    appendItem(failedReasons, 'trust_score_below_threshold');
  }

  if (offerCount > 0) {
    appendItem(passedReasons, 'active_offers_present');
  } else {
    appendItem(failedReasons, 'no_active_offers');
  }

  if (activeFakeDiscountCount === null) {
    appendItem(failedReasons, 'missing_fake_discount_audit');
  } else if (activeFakeDiscountCount > 0) {
    appendItem(failedReasons, 'active_fake_discounts_detected');
  } else {
    appendItem(passedReasons, 'no_active_fake_discounts');
  }

  const rawBaitSignal = ownProp(input, 'bait_price_signal');
  const explicitBaitWarning =
    isPlainRecord(rawBaitSignal) &&
    ownProp(rawBaitSignal, 'hasAnyBaitWarning') === true;
  const rawReasonCodes = sanitizedReviewBreakdown
    ? ownProp(sanitizedReviewBreakdown, 'reason_codes')
    : undefined;
  let breakdownBaitWarning = false;
  if (safeIsArray(rawReasonCodes)) {
    let codeLimit = 0;
    try {
      const len = rawReasonCodes.length;
      if (typeof len === 'number' && Number.isFinite(len) && len > 0) {
        codeLimit = Math.min(Math.floor(len), 50);
      }
    } catch {
      codeLimit = 0;
    }
    for (let i = 0; i < codeLimit; i += 1) {
      let code: unknown;
      try {
        code = Object.hasOwn(rawReasonCodes, i) ? rawReasonCodes[i] : undefined;
      } catch {
        continue;
      }
      if (typeof code !== 'string') continue;
      const trimmed = code.trim();
      if (
        trimmed === 'HIGH_BAIT_PRICE_LISTING_RATIO' ||
        trimmed === 'SEO_BAIT_OUT_OF_STOCK_PATTERN'
      ) {
        breakdownBaitWarning = true;
        break;
      }
    }
  }
  if (explicitBaitWarning || breakdownBaitWarning) {
    appendItem(failedReasons, 'bait_price_pattern_detected');
  }

  const verifiedSafe = failedReasons.length === 0;

  const signals = {} as MerchantTrustBadgeSignals;
  setOwnProperty(signals, 'dosafeRiskScore', dosafeRiskScore);
  setOwnProperty(signals, 'reviewRiskScore', reviewRiskScore);
  setOwnProperty(signals, 'combinedTrustScore', combinedTrustScore);
  setOwnProperty(signals, 'isOfficial', isOfficial);
  setOwnProperty(signals, 'offerCount', offerCount);
  setOwnProperty(signals, 'activeFakeDiscountCount', activeFakeDiscountCount);

  const result = {} as MerchantTrustBadgeResult;
  setOwnProperty(result, 'verifiedSafe', verifiedSafe);
  setOwnProperty(result, 'badgeCode', verifiedSafe ? 'verified_safe' : null);
  setOwnProperty(
    result,
    'reasons',
    verifiedSafe ? passedReasons : failedReasons
  );
  setOwnProperty(result, 'failedReasons', failedReasons);
  setOwnProperty(result, 'signals', signals);
  return result;
}
