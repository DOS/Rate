import {
  hasReviewRiskEvidence,
  knownDosafeRiskScore,
  reviewRiskScoreOrNull,
} from './merchant-risk-score';
import {
  appendItem,
  isPlainOrDelegatedRecord,
  normalizeZero,
  safeIsArray,
  setOwnProperty,
} from './client-guards';

const VERIFIED_SAFE_MAX_DOSAFE_RISK = 15;
const VERIFIED_SAFE_MAX_REVIEW_RISK = 20;
const VERIFIED_SAFE_MAX_PRICING_RISK = 20;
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
  | 'pricing_risk_too_high'
  | 'invalid_pricing_score'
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
  pricing_risk_score?: number | string | null;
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

function ownProp(obj: unknown, key: string): unknown {
  if (!isPlainOrDelegatedRecord(obj) || UNSAFE_KEYS.has(key)) return undefined;
  try {
    return Object.hasOwn(obj, key) ? obj[key] : undefined;
  } catch {
    return undefined;
  }
}

function sanitizeReviewRiskBreakdown(
  raw: unknown
): { total_reviews?: unknown } | null {
  if (!isPlainOrDelegatedRecord(raw)) return null;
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
  const input: Record<string, unknown> = isPlainOrDelegatedRecord(rawInput)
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
    isPlainOrDelegatedRecord(rawBaitSignal) &&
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

  const rawPricingScore = ownProp(input, 'pricing_risk_score');
  const pricingRiskScore = toBoundedScore100(rawPricingScore);
  if (hasExplicitScoreInput(rawPricingScore) && pricingRiskScore === null) {
    appendItem(failedReasons, 'invalid_pricing_score');
  } else if (
    pricingRiskScore !== null &&
    pricingRiskScore > VERIFIED_SAFE_MAX_PRICING_RISK
  ) {
    appendItem(failedReasons, 'pricing_risk_too_high');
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

export type MerchantProfileTrustLevelKey =
  | 'trustNoData'
  | 'trustHigh'
  | 'trustHighUnverified'
  | 'trustModerate'
  | 'trustRisk';

export type MerchantProfileTrustBadgeTone = 'g' | 'w' | 'd' | 's';

const TRUST_RISK_FAILURE_REASONS: ReadonlySet<MerchantTrustBadgeReason> =
  new Set([
    'dosafe_risk_too_high',
    'review_risk_too_high',
    'pricing_risk_too_high',
    'bait_price_pattern_detected',
    'active_fake_discounts_detected',
    'invalid_review_score',
    'invalid_pricing_score',
  ]);

export interface MerchantProfileAuditListing {
  readonly availability?: string | null;
  readonly observed_at?: string | null;
  readonly price_current?: number | null;
  readonly price_original?: number | null;
  readonly discount_analysis?: { readonly verdict?: string | null } | null;
}

/**
 * Computes active offer count and merchant-wide fake-discount audit status
 * from a merchant profile's listings plus Deal Radar trap count. Fails closed
 * (`activeFakeDiscountCount = null`) when any current listing advertises a
 * strikethrough discount without a resolved verdict (matching combo-cart.ts).
 */
export function summarizeMerchantProfileOfferAudit<
  T extends MerchantProfileAuditListing,
>(params: {
  readonly listings: readonly T[];
  readonly isCurrentOffer: (listing: T) => boolean;
  readonly isNonNewOffer?: (listing: T) => boolean;
  readonly radarFakeTrapCount: number;
}): {
  readonly activeOfferCount: number;
  readonly activeFakeDiscountCount: number | null;
} {
  const activeListings = params.listings.filter((l) =>
    params.isCurrentOffer(l)
  );
  const activeOfferCount = activeListings.length;
  const profileFakeCount = activeListings.filter(
    (l) =>
      l.discount_analysis?.verdict === 'fake_discount' ||
      l.discount_analysis?.verdict === 'suspicious_discount'
  ).length;
  const hasUnauditedActiveDiscount = activeListings.some((l) => {
    if (params.isNonNewOffer?.(l)) return false;
    const current =
      typeof l.price_current === 'number' && Number.isFinite(l.price_current)
        ? Math.max(0, l.price_current)
        : 0;
    const advertisesDiscount =
      typeof l.price_original === 'number' &&
      Number.isFinite(l.price_original) &&
      l.price_original > current;
    return advertisesDiscount && !l.discount_analysis?.verdict;
  });
  const safeRadarCount =
    typeof params.radarFakeTrapCount === 'number' &&
    Number.isFinite(params.radarFakeTrapCount) &&
    params.radarFakeTrapCount > 0
      ? Math.floor(params.radarFakeTrapCount)
      : 0;
  const knownFakeCount = Math.max(profileFakeCount, safeRadarCount);
  const activeFakeDiscountCount =
    knownFakeCount > 0 ? knownFakeCount : hasUnauditedActiveDiscount ? null : 0;
  return { activeOfferCount, activeFakeDiscountCount };
}

/**
 * Resolves the merchant profile page trust label and badge tone without ever
 * displaying a "verified safe" label when `evaluateMerchantTrustBadge` fails
 * (e.g., missing DOSafe provenance or elevated Rate pricing risk > 20,
 * DOS/Rate#4817, #4818).
 */
export function resolveMerchantProfileTrustSummary(params: {
  readonly trustScore: number | null;
  readonly trustBadge: MerchantTrustBadgeResult;
  readonly pricingRiskScore?: number | null;
}): {
  readonly levelKey: MerchantProfileTrustLevelKey;
  readonly badgeVariant: MerchantProfileTrustBadgeTone;
  readonly verifiedSafe: boolean;
} {
  const { trustScore, trustBadge, pricingRiskScore = null } = params;
  if (trustScore == null) {
    return { levelKey: 'trustNoData', badgeVariant: 's', verifiedSafe: false };
  }
  if (trustBadge.verifiedSafe && trustScore >= 80) {
    return { levelKey: 'trustHigh', badgeVariant: 'g', verifiedSafe: true };
  }
  if (trustScore >= 80) {
    const hasRiskFailure =
      (pricingRiskScore != null &&
        pricingRiskScore > VERIFIED_SAFE_MAX_PRICING_RISK) ||
      trustBadge.failedReasons.some((reason) =>
        TRUST_RISK_FAILURE_REASONS.has(reason)
      );
    return {
      levelKey: 'trustHighUnverified',
      badgeVariant: hasRiskFailure ? 'w' : 's',
      verifiedSafe: false,
    };
  }
  if (trustScore > 50) {
    return {
      levelKey: 'trustModerate',
      badgeVariant: 'w',
      verifiedSafe: false,
    };
  }
  return { levelKey: 'trustRisk', badgeVariant: 'd', verifiedSafe: false };
}
