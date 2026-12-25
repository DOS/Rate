import {
  CONTROL_CHARS_RE,
  HAS_LONE_SURROGATE_RE,
  RADIX_PREFIX_RE,
  isPlainRecord,
  normalizeZero,
  readSafeOwnProp,
} from './client-guards';

/**
 * Zero-domain merchant risk score and numeric spec parsing leaf module
 * (DOS/Rate#4951).
 *
 * Extracted from `rate-domain-shell.ts` so `merchant-risk-tone.ts`,
 * `merchant-trust-badge.ts`, `ProductOffersExplorer.tsx`, and
 * `MerchantDirectoryExplorer.tsx` stay transitively free of
 * `rate-domain-shell.ts` and `master-category-slug.ts`.
 *
 * Re-exported from `rate-domain-shell.ts` for 100% backwards compatibility.
 */

/** A finite number from a number or a numeric string, else NaN. */
export function parseFiniteNumericSpec(raw: unknown): number {
  if (typeof raw === 'number') {
    return Number.isFinite(raw) ? normalizeZero(raw) : NaN;
  }
  if (typeof raw === 'string') {
    if (HAS_LONE_SURROGATE_RE.test(raw)) return NaN;
    const cleaned = raw.replace(CONTROL_CHARS_RE, '').trim();
    if (!cleaned || cleaned.length > 32 || RADIX_PREFIX_RE.test(cleaned)) {
      return NaN;
    }
    const num = Number(cleaned.replace(',', '.'));
    return Number.isFinite(num) ? normalizeZero(num) : NaN;
  }
  return NaN;
}

/**
 * Whether a merchant's review risk score may be shown as a measurement. A
 * breakdown that counts no analysed review (0, or a malformed count) means
 * the score is only a platform baseline: it is shown as "not enough data",
 * and is neither a low-risk filter match nor sorted as the lowest risk
 * (DOS/Rate#1249). A missing breakdown or count says nothing either way, so
 * a stored score stays (an offer's seller often carries no breakdown).
 */
export function hasReviewRiskEvidence(
  breakdown: { total_reviews?: unknown } | null | undefined
): boolean {
  if (!isPlainRecord(breakdown)) return true;
  const rawTotal = readSafeOwnProp(breakdown, 'total_reviews');
  if (rawTotal == null) return true;
  const total = parseFiniteNumericSpec(rawTotal);
  return Number.isFinite(total) && total > 0;
}

/**
 * The DOSafe risk score a merchant card may show, or null when none is known:
 * a public payload's null, or a server-side summary flagged unknown (the
 * column's default 0). The same seller then reads alike before and after a
 * client fetch, and never as 0, the lowest risk (DOS/Rate#1465).
 */
export function knownDosafeRiskScore(merchant: {
  dosafe_risk_score?: number | string | null;
  dosafe_risk_known?: boolean;
}): number | null {
  if (!isPlainRecord(merchant)) return null;
  if (readSafeOwnProp(merchant, 'dosafe_risk_known') === false) return null;
  const raw = readSafeOwnProp(merchant, 'dosafe_risk_score');
  if (raw == null || raw === '') return null;
  const score = parseFiniteNumericSpec(raw);
  return Number.isFinite(score)
    ? normalizeZero(Math.min(100, Math.max(0, score)))
    : null;
}

/**
 * The review risk score a public payload carries: null when the store has no
 * analysed review to score (DOS/Rate#1258), else the score clamped to 0-100.
 */
export function reviewRiskScoreOrNull(merchant: {
  review_risk_score?: number | string | null;
  review_risk_breakdown?: { total_reviews?: unknown } | null;
}): number | null {
  if (!isPlainRecord(merchant)) return null;
  if (
    !hasReviewRiskEvidence(
      readSafeOwnProp(merchant, 'review_risk_breakdown') as
        { total_reviews?: unknown } | null | undefined
    )
  ) {
    return null;
  }
  const raw = readSafeOwnProp(merchant, 'review_risk_score');
  if (raw == null || (typeof raw === 'string' && !raw.trim())) return null;
  const score = parseFiniteNumericSpec(raw);
  if (!Number.isFinite(score)) return null;
  return normalizeZero(Math.max(0, Math.min(100, Math.round(score))));
}
