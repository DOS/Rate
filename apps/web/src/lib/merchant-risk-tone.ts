/**
 * One cut-off for every merchant risk score shown on the site, so the home
 * merchant cards and the merchant detail page agree (DOS/Rate#1140): below 20
 * is clean ("no scam detected"), 20-49 needs caution, 50+ is a risk alert.
 */
export type MerchantRiskTone = 'good' | 'warn' | 'bad';

const MERCHANT_RISK_CLEAN_BELOW = 20;
const MERCHANT_RISK_ALERT_FROM = 50;

const STRICT_DECIMAL_RE = /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/;
const MAX_SCORE_RAW_LEN = 128;

function normalizeZero(value: number): number {
  return Object.is(value, -0) ? 0 : value;
}

function parseRiskScore(score: unknown): number | null {
  if (typeof score === 'number') {
    return Number.isFinite(score) ? normalizeZero(score) : null;
  }
  if (typeof score !== 'string' || score.length > MAX_SCORE_RAW_LEN) {
    return null;
  }
  const trimmed = score.trim();
  if (trimmed.length === 0 || !STRICT_DECIMAL_RE.test(trimmed)) {
    return null;
  }
  const parsed = Number(trimmed);
  return Number.isFinite(parsed) ? normalizeZero(parsed) : null;
}

export function merchantRiskTone(score: unknown): MerchantRiskTone {
  const n = parseRiskScore(score);
  // An unknown score is neither clean nor a scam alert.
  if (n === null) return 'warn';
  if (n < MERCHANT_RISK_CLEAN_BELOW) return 'good';
  return n < MERCHANT_RISK_ALERT_FROM ? 'warn' : 'bad';
}

export {
  hasReviewRiskEvidence,
  knownDosafeRiskScore,
  reviewRiskScoreOrNull,
} from './rate-domain-shell';
