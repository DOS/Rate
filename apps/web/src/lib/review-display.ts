import { formatDecimal, toFormatLocale } from './locale-format';
import {
  REVIEW_REPORT_REASONS,
  type CombinedDualScoreBlendMode,
  type ReviewFlagCategory,
  type ReviewIndependenceAxis,
  type ReviewItem,
  type ReviewReportReason,
  type ReviewWeightBreakdown,
  type ReviewWeightExplanationKind,
} from './rate-domain-core';

/**
 * Badge shown on a review card. Community reviews are stored unanalyzed and
 * excluded from the rating (DOS-Me 20261018100000) until an analyzer scores
 * them, so they get their own neutral state instead of the category fallback.
 */

// The formula as the analyzer writes it, kind or not (cached rows).
const FORMULA_RE = /^A=[\d.]+ · B=[\d.]+ /;
export type ReviewBadgeKind = ReviewFlagCategory | 'pending';

const VALID_REVIEW_FLAG_CATEGORIES = new Set<ReviewFlagCategory>([
  'authentic',
  'low_value_coin_spam',
  'seeding_fake',
  'competitor_sabotage',
  'review_bombing',
]);

function parseDecimalReviewNumber(raw: unknown): number {
  if (typeof raw === 'number') return raw;
  if (typeof raw === 'string') {
    const cleaned = raw.replace(/\p{Cc}+/gu, '').trim();
    if (!cleaned || cleaned.length > 32 || /^[+-]?0[xbo]/i.test(cleaned)) {
      return Number.NaN;
    }
    return Number(cleaned);
  }
  return Number.NaN;
}

export function isPendingReview(review: Pick<ReviewItem, 'verdict'>): boolean {
  return (
    Boolean(review && typeof review === 'object') &&
    review.verdict === 'unanalyzed'
  );
}

export function reviewBadgeKind(
  review: Pick<ReviewItem, 'verdict' | 'flag_category'>
): ReviewBadgeKind {
  if (!review || typeof review !== 'object') return 'authentic';
  if (isPendingReview(review)) return 'pending';
  const rawCat = review.flag_category;
  return typeof rawCat === 'string' &&
    VALID_REVIEW_FLAG_CATEGORIES.has(rawCat as ReviewFlagCategory)
    ? (rawCat as ReviewFlagCategory)
    : 'authentic';
}

/** Excluded from the rating because it was flagged, not because it is still pending. */
export function isFilteredOutReview(
  review: Pick<
    ReviewItem,
    'verdict' | 'include_in_rating' | 'helpfulness_weight'
  >
): boolean {
  if (!review || typeof review !== 'object') return false;
  if (isPendingReview(review)) return false;
  const weight = parseDecimalReviewNumber(review.helpfulness_weight);
  return !review.include_in_rating || !Number.isFinite(weight) || weight <= 0;
}

export type SponsorshipBadgeKey =
  | 'sponsorshipBadgeSponsoredBalanced'
  | 'sponsorshipBadgeSponsoredPromo'
  | 'sponsorshipBadgeIncentivized'
  | 'sponsorshipBadgeAffiliate';

const SPONSORSHIP_BADGE_KEYS: Partial<
  Record<ReviewIndependenceAxis, SponsorshipBadgeKey>
> = {
  sponsored_balanced: 'sponsorshipBadgeSponsoredBalanced',
  sponsored_promo: 'sponsorshipBadgeSponsoredPromo',
  incentivized: 'sponsorshipBadgeIncentivized',
  affiliate: 'sponsorshipBadgeAffiliate',
};

/**
 * Localized message key for the disclosure badge of a review. Mirrors the
 * cases where `evaluateReviewTrustAssessment` sets `sponsorshipBadgeVi`, which
 * is Vietnamese only, so the UI never shows that string directly.
 */
export function sponsorshipBadgeKey(
  independence: ReviewIndependenceAxis
): SponsorshipBadgeKey | null {
  if (
    typeof independence !== 'string' ||
    !Object.hasOwn(SPONSORSHIP_BADGE_KEYS, independence)
  ) {
    return null;
  }
  return SPONSORSHIP_BADGE_KEYS[independence] ?? null;
}

export type WeightExplanationKey =
  | 'weightExplanationShippingOnly'
  | 'weightExplanationFiller'
  | 'weightExplanationSabotage'
  | 'weightExplanationBombing'
  | 'weightExplanationSeeding'
  | 'weightExplanationStarsOnly'
  | 'weightExplanationPlatformLabel'
  | 'weightExplanationLowEffort';

const WEIGHT_EXPLANATION_KEYS: Record<
  Exclude<ReviewWeightExplanationKind, 'formula'>,
  WeightExplanationKey
> = {
  shipping_only: 'weightExplanationShippingOnly',
  filler: 'weightExplanationFiller',
  sabotage: 'weightExplanationSabotage',
  bombing: 'weightExplanationBombing',
  seeding: 'weightExplanationSeeding',
  stars_only: 'weightExplanationStarsOnly',
  platform_label: 'weightExplanationPlatformLabel',
  low_effort: 'weightExplanationLowEffort',
};

export type WeightExplanationCopy =
  { key: WeightExplanationKey; values: { weight: string } } | { text: string };

/**
 * Localized copy for a review's weight explanation. The `formula` case
 * (`A=1 · B=1 ... -> 1.20x`) has no words, so it keeps the server text, as
 * does an assessment cached before `explanationKind` existed.
 */
export function weightExplanationCopy(
  breakdown: Pick<ReviewWeightBreakdown, 'weight' | 'explanationVi'> & {
    explanationKind?: ReviewWeightExplanationKind;
  },
  locale?: string | null
): WeightExplanationCopy {
  if (!breakdown || typeof breakdown !== 'object') return { text: '' };
  const kind = breakdown.explanationKind;
  if (
    !kind ||
    kind === 'formula' ||
    !Object.hasOwn(WEIGHT_EXPLANATION_KEYS, kind)
  ) {
    const cleanText =
      typeof breakdown.explanationVi === 'string'
        ? breakdown.explanationVi
            .replace(/\p{Cc}+/gu, ' ')
            .replace(/\s+/g, ' ')
            .trim()
            .slice(0, 300)
        : '';
    // The 6-factor formula ("A=1 · C=1.2 -> 1.20x") is notation, not
    // words: on cs its decimals take the comma (DOS/Rate#1411).
    return {
      text:
        toFormatLocale(locale) === 'cs' &&
        (kind === 'formula' || FORMULA_RE.test(cleanText))
          ? cleanText.replace(/(\d)\.(\d)/g, '$1,$2')
          : cleanText,
    };
  }
  const rawWeight = parseDecimalReviewNumber(breakdown.weight);
  const safeWeight = Number.isFinite(rawWeight)
    ? Math.max(0, Math.min(10, rawWeight))
    : 0;
  return {
    key: WEIGHT_EXPLANATION_KEYS[kind],
    values: { weight: formatDecimal(safeWeight, locale, 2) },
  };
}

export type BlendNoteKey =
  | 'blendNoteBlended'
  | 'blendNoteSeparateLowConfidence'
  | 'blendNoteUserOnly'
  | 'blendNoteExpertOnly'
  | 'blendNoteInsufficientData';

const BLEND_NOTE_KEYS: Record<CombinedDualScoreBlendMode, BlendNoteKey> = {
  blended: 'blendNoteBlended',
  separate_low_confidence: 'blendNoteSeparateLowConfidence',
  user_only: 'blendNoteUserOnly',
  expert_only: 'blendNoteExpertOnly',
  insufficient_data: 'blendNoteInsufficientData',
};

/** Localized key for the `blendFormulaNoteVi` case `computeCombinedDualScore` picked. */
export function blendNoteKey(mode: CombinedDualScoreBlendMode): BlendNoteKey {
  if (typeof mode !== 'string' || !Object.hasOwn(BLEND_NOTE_KEYS, mode)) {
    return 'blendNoteInsufficientData';
  }
  return BLEND_NOTE_KEYS[mode];
}

export type SubmitErrorKey =
  | 'errLoginRequired'
  | 'errRealAccountRequired'
  | 'errDuplicateReview'
  | 'errRateLimited'
  | 'errInvalidReview'
  | 'errNoLinkedListing'
  | 'errReviewNotFound'
  | 'v2ErrInvalid'
  | 'errSubmitFailed'
  | 'errEditFailed'
  | 'errDeleteFailed';

const SUBMIT_ERROR_KEYS = new Map<string, SubmitErrorKey>([
  ['AUTH_REQUIRED', 'errLoginRequired'],
  ['AUTH_INVALID', 'errLoginRequired'],
  ['FORBIDDEN', 'errRealAccountRequired'],
  ['DUPLICATE_REVIEW', 'errDuplicateReview'],
  ['RATE_LIMITED', 'errRateLimited'],
  // The code since #1400; RATE_LIMITED is kept for older answers.
  ['RATE_LIMIT_EXCEEDED', 'errRateLimited'],
  ['REJECTED', 'errInvalidReview'],
  ['INVALID_BODY', 'errInvalidReview'],
  ['INVALID_REVIEW_ID', 'errInvalidReview'],
  ['NOT_FOUND', 'errReviewNotFound'],
  ['NO_LINKED_LISTING', 'errNoLinkedListing'],
  // The v2 form marks each wrong field (DOS/Rate#1544).
  ['INVALID_REVIEW', 'v2ErrInvalid'],
]);

/**
 * Maps the `code` of a failed POST/PATCH/DELETE /api/v1/rate/reviews response to
 * a localized message key. The response `error` text is Vietnamese only, so the
 * UI never shows it directly.
 */
export function submitErrorKey(
  code: unknown,
  fallbackKey: SubmitErrorKey = 'errSubmitFailed'
): SubmitErrorKey {
  if (typeof code !== 'string') return fallbackKey;
  const normalized = code
    .replace(/\p{Cc}+/gu, '')
    .trim()
    .toUpperCase();
  return SUBMIT_ERROR_KEYS.get(normalized) ?? fallbackKey;
}

/**
 * Merges a `PATCH /api/v1/rate/reviews/[id]` result back onto the existing
 * review card while preserving fields the edit RPC neither mutates nor returns
 * (votes, reports, images, seller reply) and honoring explicit empty
 * `writer_criterion_points` clears (`{}`).
 */
export function mergeEditedReview(
  prev: ReviewItem,
  updated: ReviewItem
): ReviewItem {
  const merged: ReviewItem = {
    ...updated,
    upvotes: prev.upvotes,
    downvotes: prev.downvotes,
    report_count: prev.report_count,
    images:
      updated.images && updated.images.length > 0
        ? updated.images
        : prev.images,
    ...(updated.seller_reply !== undefined
      ? { seller_reply: updated.seller_reply }
      : prev.seller_reply !== undefined
        ? { seller_reply: prev.seller_reply }
        : {}),
    ...(updated.seller_reply_at !== undefined
      ? { seller_reply_at: updated.seller_reply_at }
      : prev.seller_reply_at !== undefined
        ? { seller_reply_at: prev.seller_reply_at }
        : {}),
  };

  if (updated.writer_criterion_points !== undefined) {
    if (Object.keys(updated.writer_criterion_points).length === 0) {
      delete merged.writer_criterion_points;
    }
  } else if (prev.writer_criterion_points !== undefined) {
    merged.writer_criterion_points = prev.writer_criterion_points;
  }

  return merged;
}

export interface ReviewReportOptionCopy {
  reason: ReviewReportReason;
  labelKey:
    | 'reportReasonSpamLabel'
    | 'reportReasonFakeLabel'
    | 'reportReasonOffensiveLabel'
    | 'reportReasonOffTopicLabel'
    | 'reportReasonOtherLabel';
  descKey:
    | 'reportReasonSpamDesc'
    | 'reportReasonFakeDesc'
    | 'reportReasonOffensiveDesc'
    | 'reportReasonOffTopicDesc'
    | 'reportReasonOtherDesc';
}

export const REVIEW_REPORT_OPTION_COPY: readonly ReviewReportOptionCopy[] = [
  {
    reason: 'spam',
    labelKey: 'reportReasonSpamLabel',
    descKey: 'reportReasonSpamDesc',
  },
  {
    reason: 'fake',
    labelKey: 'reportReasonFakeLabel',
    descKey: 'reportReasonFakeDesc',
  },
  {
    reason: 'offensive',
    labelKey: 'reportReasonOffensiveLabel',
    descKey: 'reportReasonOffensiveDesc',
  },
  {
    reason: 'off_topic',
    labelKey: 'reportReasonOffTopicLabel',
    descKey: 'reportReasonOffTopicDesc',
  },
  {
    reason: 'other',
    labelKey: 'reportReasonOtherLabel',
    descKey: 'reportReasonOtherDesc',
  },
];

const REPORT_REASON_SET = new Set<string>(REVIEW_REPORT_REASONS);

/**
 * Builds the JSON request body for `POST /api/reviews/[id]/vote`.
 * Includes `reportReason` only when `voteType === 'report'`.
 */
export function buildReviewVoteRequestBody(
  voteType: 'up' | 'down' | 'report' | 'clear',
  reportReason?: ReviewReportReason
): {
  voteType: 'up' | 'down' | 'report' | 'clear';
  reportReason?: ReviewReportReason;
} {
  if (voteType !== 'report') {
    return { voteType };
  }
  const safeReason: ReviewReportReason =
    typeof reportReason === 'string' && REPORT_REASON_SET.has(reportReason)
      ? reportReason
      : 'spam';
  return {
    voteType: 'report',
    reportReason: safeReason,
  };
}

/**
 * Appends a paginated page of reviews onto the already-loaded list without
 * introducing duplicate review IDs.
 */
export function mergeLoadedReviews(
  existing: readonly ReviewItem[],
  incoming: readonly ReviewItem[]
): ReviewItem[] {
  const out = [...existing];
  const seen = new Set<string>();
  for (const r of existing) {
    if (r && typeof r.id === 'string' && r.id) seen.add(r.id);
  }
  for (const r of incoming) {
    if (!r || typeof r !== 'object' || typeof r.id !== 'string' || !r.id) {
      continue;
    }
    if (seen.has(r.id)) continue;
    seen.add(r.id);
    out.push(r);
  }
  return out;
}

/** Sanitizes an optional ISO timestamp from a review row or RPC payload. */
export function sanitizeReviewTimestamp(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const cleaned = raw.replace(/\p{Cc}+/gu, '').trim();
  if (!cleaned || cleaned.length > 64) return null;
  const ms = Date.parse(cleaned);
  return Number.isFinite(ms) && ms > 0 ? cleaned : null;
}

/** Sanitizes an optional seller reply string (max 5000 chars, preserves newlines). */
export function sanitizeSellerReply(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const cleaned = raw
    .replace(/\r\n?/g, '\n')
    .replace(/[^\P{Cc}\n]+/gu, '')
    .trim()
    .slice(0, 5000)
    .trim();
  return cleaned || null;
}

export interface WriterPointRowInput {
  kind?: string | null;
  criterion_key?: string | null;
  body?: string | null;
  method?: string | null;
}

export interface ExtractedWriterReviewPoints {
  pros: string[];
  cons: string[];
  criterionPoints: Record<string, { pros: string[]; cons: string[] }>;
}

/** Splits writer-authored `rate.review_points` rows into overall and per-criterion lists. */
export function extractWriterReviewPoints(
  rows: readonly WriterPointRowInput[] | null | undefined
): ExtractedWriterReviewPoints {
  const pros: string[] = [];
  const cons: string[] = [];
  const criterionPoints: Record<string, { pros: string[]; cons: string[] }> =
    {};
  if (!Array.isArray(rows)) {
    return { pros, cons, criterionPoints };
  }
  for (const row of rows) {
    if (!row || typeof row !== 'object' || row.method !== 'writer') continue;
    const body =
      typeof row.body === 'string'
        ? row.body
            .replace(/\p{Cc}+/gu, ' ')
            .replace(/\s+/g, ' ')
            .trim()
            .slice(0, 120)
        : '';
    if (!body) continue;
    const kind = row.kind === 'pro' ? 'pro' : row.kind === 'con' ? 'con' : null;
    if (!kind) continue;
    const critKey =
      typeof row.criterion_key === 'string' &&
      /^[a-z][a-z_]{1,31}$/.test(row.criterion_key)
        ? row.criterion_key
        : null;
    if (!critKey) {
      if (kind === 'pro') pros.push(body);
      else cons.push(body);
    } else {
      const bucket = criterionPoints[critKey] ?? { pros: [], cons: [] };
      if (kind === 'pro') bucket.pros.push(body);
      else bucket.cons.push(body);
      criterionPoints[critKey] = bucket;
    }
  }
  return { pros, cons, criterionPoints };
}
