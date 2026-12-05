import {
  hasReviewRiskEvidence,
  knownDosafeRiskScore,
  reviewRiskScoreOrNull,
} from './rate-domain-core';

const VERIFIED_SAFE_MAX_DOSAFE_RISK = 15;
const VERIFIED_SAFE_MAX_REVIEW_RISK = 20;
const VERIFIED_SAFE_MIN_TRUST_SCORE = 85;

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
  | 'active_fake_discounts_detected';

export interface MerchantTrustBadgeInput {
  dosafe_risk_score?: number | string | null;
  dosafe_risk_known?: boolean;
  review_risk_score?: number | string | null;
  review_risk_breakdown?: { total_reviews?: unknown } | null;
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

function toBoundedScore100(raw: unknown): number | null {
  if (raw === null || raw === undefined) return null;
  if (typeof raw !== 'number' && typeof raw !== 'string') return null;
  if (typeof raw === 'string') {
    if (/[\p{Cc}]/u.test(raw)) return null;
    const trimmed = raw.trim();
    if (!trimmed || trimmed.length > 32 || /^[+-]?0[xbo]/i.test(trimmed)) {
      return null;
    }
    const num = Number(trimmed);
    if (!Number.isFinite(num) || num < 0 || num > 100) return null;
    return num === 0 ? 0 : num;
  }
  if (!Number.isFinite(raw) || raw < 0 || raw > 100) return null;
  return raw === 0 ? 0 : raw;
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
  if (typeof raw !== 'number' || !Number.isFinite(raw)) return null;
  if (raw < 0 || !Number.isInteger(raw)) return null;
  return raw === 0 ? 0 : raw;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function ownProp(obj: Record<string, unknown>, key: string): unknown {
  return Object.prototype.hasOwnProperty.call(obj, key) ? obj[key] : undefined;
}

function sanitizeReviewRiskBreakdown(
  raw: unknown
): { total_reviews?: unknown } | null {
  if (!isPlainRecord(raw)) return null;
  const sanitized: Record<string, unknown> = {};
  for (const key of Object.keys(raw)) {
    if (key === '__proto__' || key === 'constructor' || key === 'prototype') {
      continue;
    }
    sanitized[key] = ownProp(raw, key);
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
    combinedTrustScore = Math.round(explicitTrust * 100) / 100;
  } else if (hasInvalidExplicitTrust) {
    combinedTrustScore = null;
  } else if (explicitRisk !== null) {
    combinedTrustScore = Math.round((100 - explicitRisk) * 100) / 100;
  } else if (hasInvalidExplicitRisk) {
    combinedTrustScore = null;
  } else if (dosafeRiskScore !== null || reviewRiskScore !== null) {
    const worstRisk = Math.max(dosafeRiskScore ?? 0, reviewRiskScore ?? 0);
    combinedTrustScore = Math.round((100 - worstRisk) * 100) / 100;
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
    failedReasons.push('missing_dosafe_score');
  } else if (dosafeRiskScore > VERIFIED_SAFE_MAX_DOSAFE_RISK) {
    failedReasons.push('dosafe_risk_too_high');
  } else {
    passedReasons.push('dosafe_low_risk');
  }

  if (invalidReviewScore) {
    failedReasons.push('invalid_review_score');
  } else if (reviewRiskScore === null) {
    passedReasons.push('review_risk_unmeasured');
  } else if (reviewRiskScore > VERIFIED_SAFE_MAX_REVIEW_RISK) {
    failedReasons.push('review_risk_too_high');
  } else {
    passedReasons.push('review_risk_clean');
  }

  const meetsAuthority = isOfficial;
  const meetsCombinedTrust =
    combinedTrustScore !== null &&
    combinedTrustScore >= VERIFIED_SAFE_MIN_TRUST_SCORE;
  if (meetsAuthority || meetsCombinedTrust) {
    if (meetsAuthority) passedReasons.push('official_store');
    if (meetsCombinedTrust) passedReasons.push('combined_trust_high');
  } else {
    failedReasons.push('trust_score_below_threshold');
  }

  if (offerCount > 0) {
    passedReasons.push('active_offers_present');
  } else {
    failedReasons.push('no_active_offers');
  }

  if (activeFakeDiscountCount === null) {
    failedReasons.push('missing_fake_discount_audit');
  } else if (activeFakeDiscountCount > 0) {
    failedReasons.push('active_fake_discounts_detected');
  } else {
    passedReasons.push('no_active_fake_discounts');
  }

  const verifiedSafe = failedReasons.length === 0;

  return {
    verifiedSafe,
    badgeCode: verifiedSafe ? 'verified_safe' : null,
    reasons: verifiedSafe ? passedReasons : failedReasons,
    failedReasons,
    signals: {
      dosafeRiskScore,
      reviewRiskScore,
      combinedTrustScore,
      isOfficial,
      offerCount,
      activeFakeDiscountCount,
    },
  };
}
