import { z } from 'zod';
import type { Json } from '@repo/shared-data';
import type { CriteriaRatings } from '@repo/shared-data/rules';
import { getRatingCriteriaVersion, storedPoint } from '@repo/shared-data/rules';
import {
  evaluateReviewTrustAssessment,
  sanitizeReviewImages,
  type ReviewFlagCategory,
  type ReviewItem,
} from '@/lib/rate-domain-core';
import {
  sanitizeReviewTimestamp,
  sanitizeSellerReply,
} from '@/lib/review-display';
import {
  reviewV2Errors,
  reviewV2Star,
  type CriterionPoints,
  type ReviewV2Error,
} from '@/lib/review-form-v2';
import {
  isMissingRpcError,
  type AuthenticatedRateRequest,
  type RpcRejection,
} from './request-auth';

const LEGACY_CRITERIA_KEYS = [
  'screen',
  'performance',
  'camera',
  'battery',
  'value',
] as const;

const UNSAFE_OBJECT_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

function isPlainRecord(v: unknown): v is Record<string, unknown> {
  return Boolean(v) && typeof v === 'object' && !Array.isArray(v);
}

function sanitizeCriteriaStars(raw: unknown): Record<string, number> {
  const out: Record<string, number> = {};
  if (!isPlainRecord(raw)) return out;
  for (const [key, star] of Object.entries(raw)) {
    if (UNSAFE_OBJECT_KEYS.has(key)) continue;
    if (typeof star === 'number' && Number.isFinite(star)) {
      out[key] = star;
    }
  }
  return out;
}

function sanitizeCriterionPoints(
  raw: unknown,
  options?: { dropEmptyLines?: boolean }
): Record<string, { pros: string[]; cons: string[] }> {
  const out: Record<string, { pros: string[]; cons: string[] }> = {};
  if (!isPlainRecord(raw)) return out;
  const dropEmpty = options?.dropEmptyLines === true;
  const filterLines = (value: unknown): string[] => {
    if (!Array.isArray(value)) return [];
    return value.filter(
      (line): line is string =>
        typeof line === 'string' && (!dropEmpty || Boolean(line))
    );
  };
  for (const [key, entry] of Object.entries(raw)) {
    if (UNSAFE_OBJECT_KEYS.has(key) || !isPlainRecord(entry)) continue;
    const pros = filterLines(entry.pros);
    const cons = filterLines(entry.cons);
    if (dropEmpty && pros.length === 0 && cons.length === 0) continue;
    out[key] = { pros, cons };
  }
  return out;
}

export const stripControls = (s: string) =>
  s
    .replace(/\r\n?/g, '\n')
    .replace(/[^\P{Cc}\n]+/gu, '')
    .trim();

/** One line: control characters and line breaks become spaces. */
export const oneLine = (s: string) =>
  s
    .replace(/\p{Cc}+/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();

// Generous caps against an oversized body; the real limits are the D5 rules
// in reviewV2Errors, which name the field that breaks them.
const V2Line = z.string().max(600).transform(oneLine);
export const V2Lines = z.array(V2Line).max(20);

const FLAG_CATEGORIES = new Set<ReviewFlagCategory>([
  'authentic',
  'low_value_coin_spam',
  'seeding_fake',
  'competitor_sabotage',
  'review_bombing',
]);

// SQLSTATEs raised deliberately by rate.submit_community_review[_v2] and
// rate.edit_community_review / rate.delete_community_review.
export const REVIEW_RPC_REJECTIONS: Record<string, RpcRejection> = {
  // invalid length / stars / product id
  '22023': {
    status: 400,
    code: 'REJECTED',
    error: 'Dữ liệu đánh giá không hợp lệ.',
  },
  // no linked retail listing for this master product / place
  P0002: {
    status: 422,
    code: 'NO_LINKED_LISTING',
    error: 'Mục này chưa có nơi bán hoặc listing liên kết để gắn đánh giá.',
  },
  // not signed in, anonymous sign-in, or not the review author
  '42501': {
    status: 403,
    code: 'FORBIDDEN',
    error: 'Bạn cần đăng nhập bằng tài khoản thật để thực hiện thao tác này.',
  },
  // one review per user and product
  '23505': {
    status: 409,
    code: 'DUPLICATE_REVIEW',
    error: 'Bạn đã gửi đánh giá cho sản phẩm này.',
  },
  // more than 5 reviews in 24h (active + deleted submissions)
  '54000': {
    status: 429,
    code: 'RATE_LIMIT_EXCEEDED',
    error: 'Bạn đã gửi quá 5 đánh giá trong 24 giờ, vui lòng thử lại sau.',
  },
};

export function asNumber(value: unknown, fallback: number): number {
  if (
    value === null ||
    value === undefined ||
    typeof value === 'boolean' ||
    (typeof value === 'string' && !value.trim())
  ) {
    return fallback;
  }
  const n = typeof value === 'number' ? value : Number(String(value).trim());
  return Number.isFinite(n) ? n : fallback;
}

export function toSafeCount(value: unknown): number {
  const n = asNumber(value, 0);
  return n > 0 ? Math.min(100_000_000, Math.floor(n)) : 0;
}

export function sanitizeLegacyCriteria(
  raw: Record<string, unknown> | undefined
): Record<string, number> {
  const out: Record<string, number> = {};
  if (!raw || typeof raw !== 'object') return out;
  for (const key of LEGACY_CRITERIA_KEYS) {
    const val = asNumber(raw[key], NaN);
    if (Number.isFinite(val) && val >= 1 && val <= 5) {
      out[key] = Math.round(val * 10) / 10;
    }
  }
  return out;
}

/** Stored v2 criterion stars: valid criterion keys, 1 to 5. */
function v2StoredCriteria(raw: unknown): Record<string, number> {
  const out: Record<string, number> = {};
  if (!isPlainRecord(raw)) return out;
  for (const [key, value] of Object.entries(raw).slice(0, 32)) {
    if (UNSAFE_OBJECT_KEYS.has(key) || !/^[a-z][a-z_]{1,31}$/.test(key))
      continue;
    const star = asNumber(value, NaN);
    if (Number.isFinite(star) && star >= 1 && star <= 5) out[key] = star;
  }
  return out;
}

/**
 * Builds the response item from what rate.submit_community_review[_v2] or
 * rate.edit_community_review stored, so the verdict and weight shown to the
 * user are the ones the database applied.
 */
export function toReviewItem(
  record: Record<string, unknown>,
  criteria: Record<string, number>
): ReviewItem {
  const safeRecord =
    record && typeof record === 'object' && !Array.isArray(record)
      ? record
      : {};
  const safeFallbackCriteria =
    criteria && typeof criteria === 'object' && !Array.isArray(criteria)
      ? sanitizeLegacyCriteria(criteria)
      : {};
  const verdict = safeRecord.verdict;
  const flag = safeRecord.flag_category as ReviewFlagCategory;
  const rawStar = asNumber(safeRecord.rating_star, 5);
  const clampedStar =
    rawStar > 0 ? Math.max(1, Math.min(5, Math.round(rawStar))) : 0;
  const clampedWeight = Math.max(
    0,
    Math.min(10, asNumber(safeRecord.helpfulness_weight, 0))
  );
  const sanitizedRecordCriteria =
    safeRecord.criteria_ratings &&
    typeof safeRecord.criteria_ratings === 'object' &&
    !Array.isArray(safeRecord.criteria_ratings)
      ? sanitizeLegacyCriteria(
          safeRecord.criteria_ratings as Record<string, unknown>
        )
      : {};
  const effectiveCriteria =
    Object.keys(sanitizedRecordCriteria).length > 0
      ? sanitizedRecordCriteria
      : safeFallbackCriteria;
  const rawCreatedAt =
    typeof safeRecord.created_at === 'string'
      ? safeRecord.created_at.replace(/\p{Cc}+/gu, '').trim()
      : '';
  const createdMs =
    rawCreatedAt && rawCreatedAt.length <= 64 ? Date.parse(rawCreatedAt) : NaN;
  const createdAt =
    Number.isFinite(createdMs) && createdMs > 0
      ? rawCreatedAt
      : new Date().toISOString();
  const cleanComment =
    typeof safeRecord.comment === 'string'
      ? safeRecord.comment
          .replace(/\r\n?/g, '\n')
          .replace(/[^\P{Cc}\n]+/gu, '')
          .trim()
          .slice(0, 3000)
      : '';
  const cleanVariation =
    typeof safeRecord.variation === 'string'
      ? safeRecord.variation
          .replace(/\p{Cc}+/gu, '')
          .trim()
          .slice(0, 120) || null
      : null;
  const cleanReason =
    typeof safeRecord.reason === 'string'
      ? safeRecord.reason
          .replace(/\p{Cc}+/gu, '')
          .trim()
          .slice(0, 500) || null
      : null;
  const rawFakeProb = asNumber(safeRecord.fake_probability, NaN);
  const rawExact = asNumber(safeRecord.rating_exact, NaN);
  const editedAt = sanitizeReviewTimestamp(safeRecord.edited_at);
  const sellerReply = sanitizeSellerReply(safeRecord.seller_reply);
  const sellerReplyAt = sellerReply
    ? sanitizeReviewTimestamp(safeRecord.seller_reply_at)
    : null;
  const writerVerdict =
    typeof safeRecord.writer_verdict === 'string'
      ? safeRecord.writer_verdict.trim() || null
      : null;
  const criteriaVersion =
    typeof safeRecord.criteria_version === 'number' &&
    Number.isInteger(safeRecord.criteria_version)
      ? safeRecord.criteria_version
      : null;

  return {
    id:
      typeof safeRecord.id === 'string' ||
      (typeof safeRecord.id === 'number' && Number.isFinite(safeRecord.id))
        ? String(safeRecord.id)
            .replace(/\p{Cc}+/gu, '')
            .trim()
            .slice(0, 120)
        : '',
    author_name:
      typeof safeRecord.author_name === 'string'
        ? safeRecord.author_name
            .replace(/\p{Cc}+/gu, '')
            .trim()
            .slice(0, 80)
        : '',
    rating_star: clampedStar,
    ...(Number.isFinite(rawExact) && rawExact >= 1 && rawExact <= 5
      ? { rating_exact: rawExact }
      : {}),
    comment: cleanComment,
    variation: cleanVariation,
    created_at: createdAt,
    ...(editedAt !== null ? { edited_at: editedAt } : {}),
    ...(sellerReply !== null ? { seller_reply: sellerReply } : {}),
    ...(sellerReplyAt !== null ? { seller_reply_at: sellerReplyAt } : {}),
    ...(safeRecord.origin === 'community' || safeRecord.origin === 'crawl'
      ? { origin: safeRecord.origin }
      : {}),
    reviewer_type: safeRecord.reviewer_type === 'expert' ? 'expert' : 'user',
    upvotes: toSafeCount(safeRecord.upvotes),
    downvotes: toSafeCount(safeRecord.downvotes),
    report_count: toSafeCount(safeRecord.report_count),
    helpfulness_weight: clampedWeight,
    include_in_rating: safeRecord.include_in_rating === true,
    criteria_ratings: effectiveCriteria,
    ...(criteriaVersion !== null ? { criteria_version: criteriaVersion } : {}),
    verdict:
      verdict === 'authentic' ||
      verdict === 'suspicious' ||
      verdict === 'fake' ||
      verdict === 'unanalyzed'
        ? verdict
        : null,
    fake_probability: Number.isFinite(rawFakeProb)
      ? Math.max(0, Math.min(1, rawFakeProb))
      : null,
    flag_category: FLAG_CATEGORIES.has(flag) ? flag : 'authentic',
    reason: cleanReason,
    images: sanitizeReviewImages(safeRecord.images),
    signals: {
      source: 'rate_community_jreviews',
      criteria_count: Object.keys(effectiveCriteria).length,
      comment_length: cleanComment.length,
    },
    ...(writerVerdict !== null ? { writer_verdict: writerVerdict } : {}),
  };
}

/**
 * Enriches an RPC review record (from `submit_community_review_v2` or
 * `edit_community_review`) into a full `ReviewItem` with category criteria,
 * writer points, and client-side trust assessment.
 */
export function buildReviewItemFromMutationRecord(
  record: Record<string, unknown>,
  options: {
    isV2?: boolean;
    pros?: readonly string[];
    cons?: readonly string[];
    criterionPoints?: Partial<Record<string, CriterionPoints>>;
    includeEmptyCriterionPoints?: boolean;
    fallbackCriteria?: Record<string, number>;
  } = {}
): ReviewItem {
  const hasV2Version =
    options.isV2 === true ||
    (typeof record.criteria_version === 'number' &&
      Number.isInteger(record.criteria_version));
  const writerVerdict =
    typeof record.verdict === 'string' && record.verdict.trim()
      ? record.verdict.trim()
      : null;
  const base = toReviewItem(
    {
      ...record,
      verdict: record.flag_verdict ?? 'unanalyzed',
      writer_verdict: writerVerdict,
      origin: 'community',
    },
    options.fallbackCriteria ?? {}
  );
  const criteria = hasV2Version
    ? v2StoredCriteria(record.criteria_ratings)
    : Object.keys(base.criteria_ratings).length > 0
      ? base.criteria_ratings
      : v2StoredCriteria(record.criteria_ratings);

  const normalizedPoints = sanitizeCriterionPoints(options.criterionPoints, {
    dropEmptyLines: true,
  });

  const pros = options.pros ? [...options.pros].filter(Boolean) : [];
  const cons = options.cons ? [...options.cons].filter(Boolean) : [];
  const allPointLines = [
    ...pros,
    ...cons,
    ...Object.values(normalizedPoints).flatMap((lines) => [
      ...lines.pros,
      ...lines.cons,
    ]),
  ];

  const enriched: ReviewItem = {
    ...base,
    criteria_ratings: criteria,
    signals: {
      ...base.signals,
      criteria_count: Object.keys(criteria).length,
    },
    ...(pros.length > 0 ? { writer_pros: pros } : {}),
    ...(cons.length > 0 ? { writer_cons: cons } : {}),
    ...(Object.keys(normalizedPoints).length > 0
      ? { writer_criterion_points: normalizedPoints }
      : options.includeEmptyCriterionPoints
        ? { writer_criterion_points: {} }
        : {}),
  };

  enriched.trust_assessment = evaluateReviewTrustAssessment(enriched, {
    ...(writerVerdict ? { verdict: writerVerdict } : {}),
    ...(allPointLines.length > 0
      ? { points: allPointLines.map(storedPoint) }
      : {}),
  });
  return enriched;
}

/** A checked v2 review, as `rate.submit_community_review_v2` takes it. */
export interface ReviewV2Submission {
  masterProductId: string;
  authorName: string;
  variation: string | null;
  comment: string | null;
  /** Computed on the server from the criteria, never read from the body. */
  ratingStar: number;
  criteriaVersion: number;
  criteriaRatings: CriteriaRatings;
  verdict: string;
  pros: readonly string[];
  cons: readonly string[];
  criterionPoints: Partial<Record<string, CriterionPoints>>;
}

/** A parsed v2 body, before the category's rules are applied. */
export interface ReviewV2Body {
  masterProductId: string;
  authorName?: string;
  variation?: string;
  comment?: string;
  criteriaRatings: CriteriaRatings;
  verdict: string;
  pros: string[];
  cons: string[];
  criterionPoints?: Partial<Record<string, CriterionPoints>>;
}

function cleanOptionalText(
  value: string | undefined,
  max: number
): string | null {
  return (
    (value || '')
      .replace(/\p{Cc}+/gu, '')
      .trim()
      .slice(0, max) || null
  );
}

/**
 * Checks a v2 body against its product's category and builds what is
 * stored. The star comes from the criteria and the category's weights; a
 * star in the body is never read.
 */
export function buildReviewV2Submission(
  categorySlug: string,
  body: ReviewV2Body
):
  | { ok: true; submission: ReviewV2Submission }
  | { ok: false; fieldErrors: ReviewV2Error[] } {
  const fieldErrors = reviewV2Errors(categorySlug, body);
  const ratingStar = reviewV2Star(categorySlug, body.criteriaRatings);
  if (fieldErrors.length > 0 || ratingStar == null)
    return { ok: false, fieldErrors };
  return {
    ok: true,
    submission: {
      masterProductId: body.masterProductId,
      authorName:
        cleanOptionalText(body.authorName, 80) ?? 'Người dùng Rate.vn',
      variation: cleanOptionalText(body.variation, 120),
      comment: body.comment || null,
      ratingStar,
      criteriaVersion: getRatingCriteriaVersion(categorySlug),
      criteriaRatings: body.criteriaRatings,
      verdict: body.verdict,
      pros: body.pros,
      cons: body.cons,
      criterionPoints: body.criterionPoints ?? {},
    },
  };
}

interface ReviewV2RpcError {
  code?: string;
  message?: string;
  details?: string | null;
}

export type ReviewV2SubmitResult =
  | { ok: true; record: Record<string, unknown> }
  | { ok: false; missing: boolean; error: ReviewV2RpcError | null };

/**
 * Stores a v2 review through `rate.submit_community_review_v2` (DOS-Me
 * 20261102090000), as the signed-in user: the database takes the author
 * from auth.uid(), checks the same D5 rules again, refuses anonymous
 * accounts, a second review of the same product and more than 5 a day, and
 * stores the review excluded until it is analysed.
 */
export async function submitCommunityReviewV2(
  rateClient: AuthenticatedRateRequest['rateClient'],
  submission: ReviewV2Submission
): Promise<ReviewV2SubmitResult> {
  const criteria = sanitizeCriteriaStars(submission.criteriaRatings);
  const cleanPoints = sanitizeCriterionPoints(submission.criterionPoints);
  const { data, error } = await rateClient.rpc('submit_community_review_v2', {
    p_master_product_id: submission.masterProductId,
    p_criteria_ratings: criteria,
    p_verdict: submission.verdict,
    p_pros: [...submission.pros],
    p_cons: [...submission.cons],
    ...(Object.keys(cleanPoints).length > 0
      ? { p_criterion_points: cleanPoints as Record<string, never> }
      : {}),
    ...(submission.comment ? { p_comment: submission.comment } : {}),
    p_author_name: submission.authorName,
    ...(submission.variation ? { p_variation: submission.variation } : {}),
  });
  if (error) {
    return { ok: false, missing: isMissingRpcError(error), error };
  }
  if (
    !data ||
    typeof data !== 'object' ||
    Array.isArray(data) ||
    !('id' in data)
  ) {
    return { ok: false, missing: false, error: null };
  }
  return { ok: true, record: data as Record<string, unknown> };
}

interface EditCommunityReviewV2Input {
  mode: 'v2';
  criteriaRatings: Record<string, number | null>;
  verdict: string;
  pros: readonly string[];
  cons: readonly string[];
  /** undefined = preserve existing; null or {} = clear; non-empty object = replace. */
  criterionPoints?: Partial<Record<string, CriterionPoints>> | null;
  /** undefined = preserve existing; null or '' = clear; string = replace. */
  comment?: string | null;
  /** undefined = preserve existing; null or '' = clear; string = replace. */
  variation?: string | null;
}

interface EditCommunityReviewV1Input {
  mode: 'v1';
  ratingStar: number;
  criteriaRatings?: Record<string, number>;
  /** undefined = preserve existing; null or '' = clear (rejected by SQL <15 chars). */
  comment?: string | null;
  /** undefined = preserve existing; null or '' = clear; string = replace. */
  variation?: string | null;
}

export type EditCommunityReviewInput =
  EditCommunityReviewV2Input | EditCommunityReviewV1Input;

export interface EditCommunityReviewRpcArgs {
  p_review_id: string;
  p_criteria_ratings?: Json;
  p_verdict?: string;
  p_pros?: Json;
  p_cons?: Json;
  p_comment?: string;
  p_variation?: string;
  p_rating_star?: number;
  p_criterion_points?: Json;
}

/**
 * Maps an edit payload to `rate.edit_community_review` RPC arguments while
 * preserving Critical Contract 2 (omit vs clear):
 * - omitted (`undefined`) fields are omitted from RPC args -> SQL sees `NULL` -> preserves existing;
 * - cleared (`null` or `''`) `comment`/`variation` sends `''` -> SQL clears;
 * - cleared (`null` or `{}`) `criterionPoints` sends `{}` -> SQL clears.
 */
export function buildEditCommunityReviewRpcArgs(
  reviewId: string,
  input: EditCommunityReviewInput
): EditCommunityReviewRpcArgs {
  const args: EditCommunityReviewRpcArgs = {
    p_review_id: reviewId,
  };

  if (input.mode === 'v2') {
    args.p_criteria_ratings = sanitizeCriteriaStars(input.criteriaRatings);
    args.p_verdict = input.verdict;
    args.p_pros = [...input.pros];
    args.p_cons = [...input.cons];

    if (input.criterionPoints !== undefined) {
      args.p_criterion_points =
        input.criterionPoints === null ||
        !isPlainRecord(input.criterionPoints) ||
        Object.keys(input.criterionPoints).length === 0
          ? {}
          : sanitizeCriterionPoints(input.criterionPoints);
    }
  } else {
    args.p_rating_star = input.ratingStar;
    if (
      input.criteriaRatings !== undefined &&
      isPlainRecord(input.criteriaRatings)
    ) {
      args.p_criteria_ratings = sanitizeCriteriaStars(input.criteriaRatings);
    }
  }

  if (input.comment !== undefined) {
    args.p_comment = input.comment === null ? '' : stripControls(input.comment);
  }
  if (input.variation !== undefined) {
    args.p_variation =
      input.variation === null
        ? ''
        : (cleanOptionalText(input.variation, 120) ?? '');
  }

  return args;
}

/**
 * The form field a 22023 rejection names in its DETAIL ('pros.2',
 * 'criteria.battery', 'criterion_points.anc.cons.0'), in the form's own
 * field names (`criterion.<key>`, `points.<key>...`). Null for a detail the
 * form has no field for.
 */
export function reviewV2FieldFromRpcDetail(detail: unknown): string | null {
  if (typeof detail !== 'string') return null;
  const d = detail.trim();
  if (/^(verdict|pros|cons|criteria|comment)$/.test(d)) return d;
  if (/^(pros|cons)\.\d{1,2}$/.test(d)) return d;
  const criterion = /^criteria\.([a-z][a-z_]{1,31})$/.exec(d);
  if (criterion) return `criterion.${criterion[1]}`;
  const points =
    /^criterion_points(?:\.([a-z][a-z_]{1,31})(?:\.(pros|cons)(?:\.(\d{1,2}))?)?)?$/.exec(
      d
    );
  if (points) {
    // The form shows pros and cons lists only, so a whole entry (an unknown
    // key, a value that is no object) is marked on the criteria box.
    if (!points[1] || !points[2]) return 'criteria';
    return ['points', points[1], points[2], points[3]]
      .filter((part): part is string => Boolean(part))
      .join('.');
  }
  return null;
}
