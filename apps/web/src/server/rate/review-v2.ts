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
import {
  isPlainRecord,
  normalizeZero,
  safeIsArray,
  safeIsError,
} from '@/lib/client-guards';

const LEGACY_CRITERIA_KEYS = [
  'screen',
  'performance',
  'camera',
  'battery',
  'value',
] as const;

const UNSAFE_OBJECT_KEYS = new Set([
  '__proto__',
  'constructor',
  'prototype',
  'toString',
  'valueOf',
  'hasOwnProperty',
]);
const UNSAFE_OBJECT_KEYS_LOWER = new Set(
  [...UNSAFE_OBJECT_KEYS].map((key) => key.toLowerCase())
);

const ARRAY_INDEX_REGEX = /^(?:0|[1-9]\d*)$/;
const MAX_CRITERIA_KEYS = 64;
const MAX_ALL_POINT_LINES = 500;
const MAX_STRIP_CONTROLS_INPUT = 32_768;
const MAX_ONE_LINE_INPUT = 8_192;

function isUnsafeObjectKey(key: string): boolean {
  return (
    typeof key !== 'string' ||
    UNSAFE_OBJECT_KEYS.has(key) ||
    UNSAFE_OBJECT_KEYS_LOWER.has(key.toLowerCase())
  );
}

function safeObjectKeys(value: object): string[] {
  try {
    return Object.keys(value);
  } catch {
    return [];
  }
}

function isArrayIndexKey(key: string): boolean {
  if (!ARRAY_INDEX_REGEX.test(key)) return false;
  const idx = Number(key);
  return Number.isSafeInteger(idx) && idx >= 0 && idx < 4_294_967_295;
}

function hasLoneSurrogate(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = i + 1 < value.length ? value.charCodeAt(i + 1) : 0;
      if (next >= 0xdc00 && next <= 0xdfff) {
        i += 1;
        continue;
      }
      return true;
    }
    if (code >= 0xdc00 && code <= 0xdfff) {
      return true;
    }
  }
  return false;
}

function stripLoneSurrogates(value: string): string {
  if (value.length === 0) return '';
  let out = '';
  let chunkStart = 0;
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = i + 1 < value.length ? value.charCodeAt(i + 1) : 0;
      if (next >= 0xdc00 && next <= 0xdfff) {
        i += 1;
        continue;
      }
      out += value.slice(chunkStart, i);
      chunkStart = i + 1;
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      out += value.slice(chunkStart, i);
      chunkStart = i + 1;
    }
  }
  if (chunkStart === 0) return value;
  return out + value.slice(chunkStart);
}

function truncateUtf16Safe(value: string, maxLen: number): string {
  if (maxLen <= 0 || value.length === 0) return '';
  if (value.length <= maxLen) return value;
  let end = maxLen;
  const lastCode = value.charCodeAt(end - 1);
  if (lastCode >= 0xd800 && lastCode <= 0xdbff) {
    end -= 1;
  }
  return value.slice(0, end);
}

function ownProp(obj: unknown, key: string): unknown {
  if (!obj || typeof obj !== 'object' || isUnsafeObjectKey(key)) {
    return undefined;
  }
  try {
    return Object.prototype.hasOwnProperty.call(obj, key)
      ? (obj as Record<string, unknown>)[key]
      : undefined;
  } catch {
    return undefined;
  }
}

function denseArrayElements(value: unknown, maxItems = 10_000): unknown[] {
  if (!safeIsArray(value) || maxItems <= 0) return [];
  const keys = safeObjectKeys(value);
  const out: unknown[] = [];
  for (let i = 0; i < keys.length && out.length < maxItems; i += 1) {
    const key = keys[i];
    if (key === undefined || !isArrayIndexKey(key)) continue;
    try {
      out.push(value[Number(key)]);
    } catch {
      // Ignore throwing index getters or revoked proxies.
    }
  }
  return out;
}

function resolveObjectMethod(
  obj: unknown,
  methodName: string
): ((...args: unknown[]) => unknown) | null {
  if (!obj || typeof obj !== 'object' || isUnsafeObjectKey(methodName)) {
    return null;
  }
  try {
    let cur: object | null = obj;
    let depth = 0;
    while (cur && cur !== Object.prototype && depth < 16) {
      depth += 1;
      if (Object.prototype.hasOwnProperty.call(cur, methodName)) {
        const desc = Object.getOwnPropertyDescriptor(cur, methodName);
        if (desc && 'value' in desc && typeof desc.value === 'function') {
          return (desc.value as (...args: unknown[]) => unknown).bind(obj);
        }
        return null;
      }
      cur = Object.getPrototypeOf(cur) as object | null;
    }
    return null;
  } catch {
    return null;
  }
}

function sanitizeCriteriaStars(raw: unknown): Record<string, number> {
  if (!isPlainRecord(raw)) return {};
  const entries = new Map<string, number>();
  const keys = safeObjectKeys(raw);
  for (let i = 0; i < keys.length && entries.size < MAX_CRITERIA_KEYS; i += 1) {
    const key = keys[i];
    if (key === undefined || isUnsafeObjectKey(key)) continue;
    const star = ownProp(raw, key);
    if (typeof star === 'number' && Number.isFinite(star)) {
      entries.set(key, normalizeZero(star));
    }
  }
  return Object.fromEntries(entries);
}

function sanitizeCriterionPoints(
  raw: unknown,
  options?: { dropEmptyLines?: boolean }
): Record<string, { pros: string[]; cons: string[] }> {
  if (!isPlainRecord(raw)) return {};
  const dropEmpty = options?.dropEmptyLines === true;
  const filterLines = (value: unknown): string[] => {
    const out: string[] = [];
    for (const line of denseArrayElements(value, 100)) {
      if (typeof line !== 'string') continue;
      const clean = stripLoneSurrogates(line);
      if (dropEmpty && !clean) continue;
      out.push(clean);
    }
    return out;
  };
  const entries = new Map<string, { pros: string[]; cons: string[] }>();
  const keys = safeObjectKeys(raw);
  for (let i = 0; i < keys.length && entries.size < MAX_CRITERIA_KEYS; i += 1) {
    const key = keys[i];
    if (key === undefined || isUnsafeObjectKey(key)) continue;
    const entry = ownProp(raw, key);
    if (!isPlainRecord(entry)) continue;
    const pros = filterLines(ownProp(entry, 'pros'));
    const cons = filterLines(ownProp(entry, 'cons'));
    if (dropEmpty && pros.length === 0 && cons.length === 0) continue;
    entries.set(key, { pros, cons });
  }
  return Object.fromEntries(entries);
}

export const stripControls = (s: unknown): string =>
  typeof s === 'string'
    ? stripLoneSurrogates(truncateUtf16Safe(s, MAX_STRIP_CONTROLS_INPUT))
        .replace(/\r\n?/g, '\n')
        .replace(/[^\P{Cc}\n]+/gu, '')
        .trim()
    : '';

/** One line: control characters and line breaks become spaces. */
export const oneLine = (s: unknown): string =>
  typeof s === 'string'
    ? stripLoneSurrogates(truncateUtf16Safe(s, MAX_ONE_LINE_INPUT))
        .replace(/\p{Cc}+/gu, ' ')
        .replace(/\s+/g, ' ')
        .trim()
    : '';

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
  const safeFallback =
    typeof fallback === 'number' && Object.is(fallback, -0) ? 0 : fallback;
  if (typeof value === 'number') {
    return Number.isFinite(value) ? normalizeZero(value) : safeFallback;
  }
  if (typeof value !== 'string') {
    return safeFallback;
  }
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > 64) {
    return safeFallback;
  }
  const n = Number(trimmed);
  return Number.isFinite(n) ? normalizeZero(n) : safeFallback;
}

export function toSafeCount(value: unknown): number {
  const n = asNumber(value, 0);
  return n > 0 ? Math.min(100_000_000, Math.floor(n)) : 0;
}

export function sanitizeLegacyCriteria(
  raw: Record<string, unknown> | undefined
): Record<string, number> {
  if (!isPlainRecord(raw)) return {};
  const entries = new Map<string, number>();
  for (const key of LEGACY_CRITERIA_KEYS) {
    if (isUnsafeObjectKey(key)) continue;
    const val = asNumber(ownProp(raw, key), NaN);
    if (Number.isFinite(val) && val >= 1 && val <= 5) {
      entries.set(key, Math.round(val * 10) / 10);
    }
  }
  return Object.fromEntries(entries);
}

/** Stored v2 criterion stars: valid criterion keys, 1 to 5. */
function v2StoredCriteria(raw: unknown): Record<string, number> {
  if (!isPlainRecord(raw)) return {};
  const entries = new Map<string, number>();
  for (const key of safeObjectKeys(raw).slice(0, 32)) {
    if (isUnsafeObjectKey(key) || !/^[a-z][a-z_]{1,31}$/.test(key)) {
      continue;
    }
    const star = asNumber(ownProp(raw, key), NaN);
    if (Number.isFinite(star) && star >= 1 && star <= 5) {
      entries.set(key, star);
    }
  }
  return Object.fromEntries(entries);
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
  const safeRecord = isPlainRecord(record) ? record : null;
  const safeFallbackCriteria = isPlainRecord(criteria)
    ? sanitizeLegacyCriteria(criteria)
    : {};
  const verdict = safeRecord ? ownProp(safeRecord, 'verdict') : undefined;
  const rawFlag = safeRecord ? ownProp(safeRecord, 'flag_category') : undefined;
  const rawStar = asNumber(
    safeRecord ? ownProp(safeRecord, 'rating_star') : undefined,
    5
  );
  const clampedStar =
    rawStar > 0 ? Math.max(1, Math.min(5, Math.round(rawStar))) : 0;
  const clampedWeight = normalizeZero(
    Math.max(
      0,
      Math.min(
        10,
        asNumber(
          safeRecord ? ownProp(safeRecord, 'helpfulness_weight') : undefined,
          0
        )
      )
    )
  );
  const rawRecordCriteria = safeRecord
    ? ownProp(safeRecord, 'criteria_ratings')
    : undefined;
  const sanitizedRecordCriteria = isPlainRecord(rawRecordCriteria)
    ? sanitizeLegacyCriteria(rawRecordCriteria)
    : {};
  const effectiveCriteria =
    Object.keys(sanitizedRecordCriteria).length > 0
      ? sanitizedRecordCriteria
      : safeFallbackCriteria;
  const createdVal = safeRecord ? ownProp(safeRecord, 'created_at') : undefined;
  const rawCreatedAt =
    typeof createdVal === 'string'
      ? stripLoneSurrogates(truncateUtf16Safe(createdVal, 128))
          .replace(/\p{Cc}+/gu, '')
          .trim()
      : '';
  const createdMs =
    rawCreatedAt && rawCreatedAt.length <= 64 ? Date.parse(rawCreatedAt) : NaN;
  const createdAt =
    Number.isFinite(createdMs) && createdMs > 0
      ? rawCreatedAt
      : new Date().toISOString();
  const commentVal = safeRecord ? ownProp(safeRecord, 'comment') : undefined;
  const cleanComment =
    typeof commentVal === 'string'
      ? truncateUtf16Safe(
          stripLoneSurrogates(truncateUtf16Safe(commentVal, 12_000))
            .replace(/\r\n?/g, '\n')
            .replace(/[^\P{Cc}\n]+/gu, '')
            .trim(),
          3000
        )
      : '';
  const variationVal = safeRecord
    ? ownProp(safeRecord, 'variation')
    : undefined;
  const cleanVariation =
    typeof variationVal === 'string'
      ? truncateUtf16Safe(
          stripLoneSurrogates(truncateUtf16Safe(variationVal, 512))
            .replace(/\p{Cc}+/gu, '')
            .trim(),
          120
        ) || null
      : null;
  const reasonVal = safeRecord ? ownProp(safeRecord, 'reason') : undefined;
  const cleanReason =
    typeof reasonVal === 'string'
      ? truncateUtf16Safe(
          stripLoneSurrogates(truncateUtf16Safe(reasonVal, 2000))
            .replace(/\p{Cc}+/gu, '')
            .trim(),
          500
        ) || null
      : null;
  const rawFakeProb = asNumber(
    safeRecord ? ownProp(safeRecord, 'fake_probability') : undefined,
    NaN
  );
  const rawExact = asNumber(
    safeRecord ? ownProp(safeRecord, 'rating_exact') : undefined,
    NaN
  );
  const editedAt = sanitizeReviewTimestamp(
    safeRecord ? ownProp(safeRecord, 'edited_at') : undefined
  );
  const sellerReply = sanitizeSellerReply(
    safeRecord ? ownProp(safeRecord, 'seller_reply') : undefined
  );
  const sellerReplyAt = sellerReply
    ? sanitizeReviewTimestamp(
        safeRecord ? ownProp(safeRecord, 'seller_reply_at') : undefined
      )
    : null;
  const writerVerdictVal = safeRecord
    ? ownProp(safeRecord, 'writer_verdict')
    : undefined;
  const writerVerdict =
    typeof writerVerdictVal === 'string'
      ? truncateUtf16Safe(
          stripLoneSurrogates(truncateUtf16Safe(writerVerdictVal, 2000))
            .replace(/\p{Cc}+/gu, '')
            .trim(),
          500
        ) || null
      : null;
  const rawCriteriaVersion = safeRecord
    ? ownProp(safeRecord, 'criteria_version')
    : undefined;
  const criteriaVersion =
    typeof rawCriteriaVersion === 'number' &&
    Number.isInteger(rawCriteriaVersion) &&
    rawCriteriaVersion >= 0
      ? normalizeZero(rawCriteriaVersion)
      : null;
  const rawId = safeRecord ? ownProp(safeRecord, 'id') : undefined;
  const rawAuthorName = safeRecord
    ? ownProp(safeRecord, 'author_name')
    : undefined;
  const rawOrigin = safeRecord ? ownProp(safeRecord, 'origin') : undefined;
  const rawReviewerType = safeRecord
    ? ownProp(safeRecord, 'reviewer_type')
    : undefined;
  const rawImages = safeRecord ? ownProp(safeRecord, 'images') : undefined;

  return {
    id:
      typeof rawId === 'string' ||
      (typeof rawId === 'number' && Number.isFinite(rawId))
        ? truncateUtf16Safe(
            stripLoneSurrogates(
              truncateUtf16Safe(
                typeof rawId === 'number'
                  ? String(normalizeZero(rawId))
                  : rawId,
                512
              )
            )
              .replace(/\p{Cc}+/gu, '')
              .trim(),
            120
          )
        : '',
    author_name:
      typeof rawAuthorName === 'string'
        ? truncateUtf16Safe(
            stripLoneSurrogates(truncateUtf16Safe(rawAuthorName, 512))
              .replace(/\p{Cc}+/gu, '')
              .trim(),
            80
          )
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
    ...(rawOrigin === 'community' || rawOrigin === 'crawl'
      ? { origin: rawOrigin }
      : {}),
    reviewer_type: rawReviewerType === 'expert' ? 'expert' : 'user',
    upvotes: toSafeCount(
      safeRecord ? ownProp(safeRecord, 'upvotes') : undefined
    ),
    downvotes: toSafeCount(
      safeRecord ? ownProp(safeRecord, 'downvotes') : undefined
    ),
    report_count: toSafeCount(
      safeRecord ? ownProp(safeRecord, 'report_count') : undefined
    ),
    helpfulness_weight: clampedWeight,
    include_in_rating:
      (safeRecord ? ownProp(safeRecord, 'include_in_rating') : undefined) ===
      true,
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
      ? normalizeZero(Math.max(0, Math.min(1, rawFakeProb)))
      : null,
    flag_category:
      typeof rawFlag === 'string' &&
      FLAG_CATEGORIES.has(rawFlag as ReviewFlagCategory)
        ? (rawFlag as ReviewFlagCategory)
        : 'authentic',
    reason: cleanReason,
    images: sanitizeReviewImages(
      safeIsArray(rawImages) ? denseArrayElements(rawImages, 100) : undefined
    ),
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
  const safeRecord = isPlainRecord(record) ? record : {};
  const safeOptions = isPlainRecord(options) ? options : {};
  const optIsV2 = ownProp(safeOptions, 'isV2');
  const rawCriteriaVersion = ownProp(safeRecord, 'criteria_version');
  const hasV2Version =
    optIsV2 === true ||
    (typeof rawCriteriaVersion === 'number' &&
      Number.isInteger(rawCriteriaVersion));
  const rawVerdict = ownProp(safeRecord, 'verdict');
  const writerVerdict =
    typeof rawVerdict === 'string'
      ? truncateUtf16Safe(
          stripLoneSurrogates(truncateUtf16Safe(rawVerdict, 2000))
            .replace(/\p{Cc}+/gu, '')
            .trim(),
          500
        ) || null
      : null;

  const baseEntries = new Map<string, unknown>();
  for (const key of safeObjectKeys(safeRecord)) {
    if (isUnsafeObjectKey(key)) continue;
    baseEntries.set(key, ownProp(safeRecord, key));
  }
  const flagVerdict = ownProp(safeRecord, 'flag_verdict');
  baseEntries.set('verdict', flagVerdict ?? 'unanalyzed');
  baseEntries.set('writer_verdict', writerVerdict);
  baseEntries.set('origin', 'community');

  const rawFallbackCriteria = ownProp(safeOptions, 'fallbackCriteria');
  const base = toReviewItem(
    Object.fromEntries(baseEntries),
    isPlainRecord(rawFallbackCriteria)
      ? (rawFallbackCriteria as Record<string, number>)
      : {}
  );
  const rawCriteriaRatings = ownProp(safeRecord, 'criteria_ratings');
  const criteria = hasV2Version
    ? v2StoredCriteria(rawCriteriaRatings)
    : Object.keys(base.criteria_ratings).length > 0
      ? base.criteria_ratings
      : v2StoredCriteria(rawCriteriaRatings);

  const normalizedPoints = sanitizeCriterionPoints(
    ownProp(safeOptions, 'criterionPoints'),
    { dropEmptyLines: true }
  );

  const pros: string[] = [];
  for (const line of denseArrayElements(ownProp(safeOptions, 'pros'), 100)) {
    if (typeof line !== 'string') continue;
    const clean = stripLoneSurrogates(line);
    if (clean) pros.push(clean);
  }
  const cons: string[] = [];
  for (const line of denseArrayElements(ownProp(safeOptions, 'cons'), 100)) {
    if (typeof line !== 'string') continue;
    const clean = stripLoneSurrogates(line);
    if (clean) cons.push(clean);
  }
  const includeEmptyCriterionPoints =
    ownProp(safeOptions, 'includeEmptyCriterionPoints') === true;
  const allPointLines: string[] = [];
  const pushBoundedLines = (lines: readonly string[]): void => {
    for (
      let i = 0;
      i < lines.length && allPointLines.length < MAX_ALL_POINT_LINES;
      i += 1
    ) {
      const line = lines[i];
      if (line !== undefined) {
        allPointLines.push(line);
      }
    }
  };
  pushBoundedLines(pros);
  pushBoundedLines(cons);
  for (const lines of Object.values(normalizedPoints)) {
    pushBoundedLines(lines.pros);
    pushBoundedLines(lines.cons);
    if (allPointLines.length >= MAX_ALL_POINT_LINES) break;
  }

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
      : includeEmptyCriterionPoints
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

function cleanOptionalText(value: unknown, max: number): string | null {
  if (typeof value !== 'string') return null;
  const safeMax =
    typeof max === 'number' && Number.isFinite(max) && max > 0
      ? Math.trunc(max)
      : 0;
  if (safeMax <= 0) return null;
  return (
    truncateUtf16Safe(
      stripLoneSurrogates(truncateUtf16Safe(value, safeMax * 4))
        .replace(/\p{Cc}+/gu, '')
        .trim(),
      safeMax
    ) || null
  );
}

function sanitizeV2InputCriteria(raw: unknown): CriteriaRatings {
  if (!isPlainRecord(raw)) return {};
  const entries = new Map<string, number | null>();
  const keys = safeObjectKeys(raw);
  for (let i = 0; i < keys.length && entries.size < MAX_CRITERIA_KEYS; i += 1) {
    const key = keys[i];
    if (key === undefined || isUnsafeObjectKey(key)) continue;
    const val = ownProp(raw, key);
    if (val === null) {
      entries.set(key, null);
    } else if (typeof val === 'number' && Number.isFinite(val)) {
      entries.set(key, normalizeZero(val));
    }
  }
  return Object.fromEntries(entries);
}

function sanitizeInputCriterionPoints(
  raw: unknown
): Partial<Record<string, CriterionPoints>> | undefined {
  if (raw === undefined) return undefined;
  if (!isPlainRecord(raw)) return {};
  const entries = new Map<string, CriterionPoints>();
  const keys = safeObjectKeys(raw);
  for (let i = 0; i < keys.length && entries.size < MAX_CRITERIA_KEYS; i += 1) {
    const key = keys[i];
    if (key === undefined || isUnsafeObjectKey(key)) continue;
    const entry = ownProp(raw, key);
    if (!isPlainRecord(entry)) {
      entries.set(key, null as unknown as CriterionPoints);
      continue;
    }
    const rawPros = ownProp(entry, 'pros');
    const rawCons = ownProp(entry, 'cons');
    const cleanEntry: CriterionPoints = {};
    if (rawPros !== undefined) {
      cleanEntry.pros = denseArrayElements(rawPros, 100)
        .filter((line): line is string => typeof line === 'string')
        .map(stripLoneSurrogates);
    }
    if (rawCons !== undefined) {
      cleanEntry.cons = denseArrayElements(rawCons, 100)
        .filter((line): line is string => typeof line === 'string')
        .map(stripLoneSurrogates);
    }
    entries.set(key, cleanEntry);
  }
  return Object.fromEntries(entries);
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
  const safeCategorySlug = typeof categorySlug === 'string' ? categorySlug : '';
  const safeBody = isPlainRecord(body) ? body : null;
  const rawMasterProductId = safeBody
    ? ownProp(safeBody, 'masterProductId')
    : undefined;
  const rawAuthorName = safeBody ? ownProp(safeBody, 'authorName') : undefined;
  const rawVariation = safeBody ? ownProp(safeBody, 'variation') : undefined;
  const rawComment = safeBody ? ownProp(safeBody, 'comment') : undefined;
  const criteriaRatings = sanitizeV2InputCriteria(
    safeBody ? ownProp(safeBody, 'criteriaRatings') : undefined
  );
  const rawVerdict = safeBody ? ownProp(safeBody, 'verdict') : undefined;
  const verdict =
    typeof rawVerdict === 'string' ? stripLoneSurrogates(rawVerdict) : '';
  const pros = denseArrayElements(
    safeBody ? ownProp(safeBody, 'pros') : undefined,
    100
  )
    .filter((line): line is string => typeof line === 'string')
    .map(stripLoneSurrogates);
  const cons = denseArrayElements(
    safeBody ? ownProp(safeBody, 'cons') : undefined,
    100
  )
    .filter((line): line is string => typeof line === 'string')
    .map(stripLoneSurrogates);
  const criterionPoints = sanitizeInputCriterionPoints(
    safeBody ? ownProp(safeBody, 'criterionPoints') : undefined
  );

  const fieldErrors = reviewV2Errors(safeCategorySlug, {
    criteriaRatings,
    verdict,
    pros,
    cons,
    ...(criterionPoints !== undefined ? { criterionPoints } : {}),
  });
  const ratingStar = reviewV2Star(safeCategorySlug, criteriaRatings);
  if (fieldErrors.length > 0 || ratingStar == null) {
    return { ok: false, fieldErrors };
  }
  const cleanComment =
    typeof rawComment === 'string' ? stripLoneSurrogates(rawComment) : '';
  return {
    ok: true,
    submission: {
      masterProductId:
        typeof rawMasterProductId === 'string'
          ? truncateUtf16Safe(stripLoneSurrogates(rawMasterProductId), 128)
          : '',
      authorName: cleanOptionalText(rawAuthorName, 80) ?? 'Người dùng Rate',
      variation: cleanOptionalText(rawVariation, 120),
      comment: cleanComment || null,
      ratingStar,
      criteriaVersion: getRatingCriteriaVersion(safeCategorySlug),
      criteriaRatings,
      verdict,
      pros,
      cons,
      criterionPoints: sanitizeCriterionPoints(criterionPoints),
    },
  };
}

export interface ReviewV2RpcError {
  code?: string;
  message?: string;
  details?: string | null;
}

export type PostgrestRpcEnvelopeResult =
  | {
      readonly ok: true;
      readonly data: Record<string, unknown>;
      readonly status: number | null;
    }
  | {
      readonly ok: false;
      readonly kind: 'outage' | 'malformed' | 'rpc_error';
      readonly status: number | null;
      readonly error: ReviewV2RpcError | null;
      readonly allowRejectionMapping: boolean;
      readonly allowMissingRpcMapping: boolean;
    };

export type PostgrestRecordEnvelopeResult =
  | { readonly ok: true; readonly data: Record<string, unknown> }
  | { readonly ok: false };

export type PostgrestCountEnvelopeResult =
  { readonly ok: true; readonly count: number } | { readonly ok: false };

export type ReviewV2SubmitResult =
  | { ok: true; record: Record<string, unknown> }
  | {
      ok: false;
      missing: boolean;
      error: ReviewV2RpcError | null;
      outage?: true;
    };

const GATEWAY_OUTAGE_HTTP_STATUSES: ReadonlySet<number> = new Set([
  0, 429, 502, 503, 504,
]);

const NESTED_ERROR_OUTAGE_HTTP_STATUSES: ReadonlySet<number> = new Set([
  0, 401, 403, 408, 429,
]);

type SafeOwnPropRead =
  | { readonly ok: true; readonly present: boolean; readonly value: unknown }
  | { readonly ok: false };

function hasOwnProtoKey(value: object): boolean {
  const keys = Reflect.ownKeys(value);
  for (let i = 0; i < keys.length; i += 1) {
    if (keys[i] === '__proto__') {
      return true;
    }
  }
  return false;
}

function safeReadOwnProp(obj: object, key: string): SafeOwnPropRead {
  if (isUnsafeObjectKey(key)) {
    return { ok: false };
  }
  try {
    const desc = Object.getOwnPropertyDescriptor(obj, key);
    if (desc === undefined) {
      return { ok: true, present: false, value: undefined };
    }
    const hasValue = Object.prototype.hasOwnProperty.call(desc, 'value');
    const hasGetter =
      Object.prototype.hasOwnProperty.call(desc, 'get') &&
      typeof desc.get === 'function';
    if (!hasValue && !hasGetter) {
      return { ok: false };
    }
    return {
      ok: true,
      present: true,
      value: (obj as Record<string, unknown>)[key],
    };
  } catch {
    return { ok: false };
  }
}

function safeIsAccessiblePlainRecord(
  value: unknown
): value is Record<string, unknown> {
  if (!isPlainRecord(value)) {
    return false;
  }
  try {
    return !hasOwnProtoKey(value);
  } catch {
    return false;
  }
}

function safeIsAccessibleErrorObject(
  value: unknown
): value is Record<string, unknown> | Error {
  if (safeIsAccessiblePlainRecord(value)) {
    return true;
  }
  if (!safeIsError(value)) {
    return false;
  }
  try {
    return !hasOwnProtoKey(value);
  } catch {
    return false;
  }
}

function parsePostgrestHttpStatus(raw: unknown): {
  readonly ok: boolean;
  readonly status: number | null;
} {
  if (raw === undefined) {
    return { ok: true, status: null };
  }
  if (typeof raw !== 'number' || !Number.isFinite(raw)) {
    return { ok: false, status: null };
  }
  if (Object.is(raw, -0)) {
    return { ok: false, status: null };
  }
  if (raw === 0) {
    return { ok: true, status: 0 };
  }
  if (!Number.isInteger(raw) || raw < 100 || raw >= 600) {
    return { ok: false, status: null };
  }
  return { ok: true, status: raw };
}

function isGatewayOrServerOutageStatus(status: number | null): boolean {
  if (status === null) return false;
  return (
    GATEWAY_OUTAGE_HTTP_STATUSES.has(status) || (status >= 501 && status < 600)
  );
}

function isNestedErrorOutageStatus(status: number | null): boolean {
  if (status === null) return false;
  return (
    status < 400 ||
    NESTED_ERROR_OUTAGE_HTTP_STATUSES.has(status) ||
    (status >= 500 && status < 600)
  );
}

function isTransientPgErrorCode(code: string | undefined): boolean {
  if (!code) return false;
  const upper = code.trim().toUpperCase();
  return (
    upper.startsWith('PGRST00') ||
    upper.startsWith('08') ||
    upper.startsWith('53') ||
    upper.startsWith('57') ||
    upper.startsWith('58')
  );
}

function isValidMutationRecordId(value: unknown): value is string {
  if (typeof value !== 'string') return false;
  if (hasLoneSurrogate(value) || /\p{Cc}/u.test(value)) return false;
  return value.trim().length > 0;
}

function inspectRpcErrorObject(rawError: unknown): {
  readonly readable: boolean;
  readonly error: ReviewV2RpcError;
  readonly errorStatus: number | null;
} {
  if (!safeIsAccessibleErrorObject(rawError)) {
    return { readable: false, error: {}, errorStatus: null };
  }
  const codeProp = safeReadOwnProp(rawError, 'code');
  const messageProp = safeReadOwnProp(rawError, 'message');
  const detailsProp = safeReadOwnProp(rawError, 'details');
  const statusProp = safeReadOwnProp(rawError, 'status');
  if (!codeProp.ok || !messageProp.ok || !detailsProp.ok || !statusProp.ok) {
    return { readable: false, error: {}, errorStatus: null };
  }
  const normalized: ReviewV2RpcError = {};
  if (codeProp.present && typeof codeProp.value === 'string') {
    normalized.code = codeProp.value;
  }
  if (messageProp.present && typeof messageProp.value === 'string') {
    normalized.message = messageProp.value;
  }
  if (
    detailsProp.present &&
    (typeof detailsProp.value === 'string' || detailsProp.value === null)
  ) {
    normalized.details = detailsProp.value;
  }
  let errorStatus: number | null = null;
  if (statusProp.present && statusProp.value !== undefined) {
    const parsedErrStatus = parsePostgrestHttpStatus(statusProp.value);
    if (!parsedErrStatus.ok) {
      return { readable: false, error: {}, errorStatus: null };
    }
    errorStatus = parsedErrStatus.status;
  }
  return { readable: true, error: normalized, errorStatus };
}

/**
 * Validates a PostgREST RPC response envelope with prototype-safe own-property
 * reads, strict HTTP status validation, and gateway/transport outage detection.
 * Preserves deliberate Postgres RAISE EXCEPTION SQLSTATEs on HTTP 400-499
 * (excluding 429) and HTTP 500 while failing closed on gateway/server outages
 * (0, 429, 501-599), nested error.status outages (0, 401, 403, 408, 429,
 * 500-599, or contradictory < 400), 204/205, error-less non-2xx, malformed
 * envelopes, non-plain/non-Error error objects, write-only accessors, own
 * __proto__ properties, throwing getters, and missing/invalid mutation IDs.
 */
export function validatePostgrestRpcEnvelope(
  raw: unknown,
  options?: { readonly requireId?: boolean }
): PostgrestRpcEnvelopeResult {
  if (!safeIsAccessiblePlainRecord(raw)) {
    return {
      ok: false,
      kind: 'malformed',
      status: null,
      error: null,
      allowRejectionMapping: false,
      allowMissingRpcMapping: false,
    };
  }

  const dataProp = safeReadOwnProp(raw, 'data');
  const errorProp = safeReadOwnProp(raw, 'error');
  const statusProp = safeReadOwnProp(raw, 'status');
  if (!dataProp.ok || !errorProp.ok || !statusProp.ok) {
    return {
      ok: false,
      kind: 'malformed',
      status: null,
      error: null,
      allowRejectionMapping: false,
      allowMissingRpcMapping: false,
    };
  }

  if (!dataProp.present || !errorProp.present) {
    return {
      ok: false,
      kind: 'malformed',
      status: null,
      error: null,
      allowRejectionMapping: false,
      allowMissingRpcMapping: false,
    };
  }

  const parsedStatus = parsePostgrestHttpStatus(
    statusProp.present ? statusProp.value : undefined
  );
  if (!parsedStatus.ok) {
    return {
      ok: false,
      kind: 'malformed',
      status: null,
      error: null,
      allowRejectionMapping: false,
      allowMissingRpcMapping: false,
    };
  }

  const status = parsedStatus.status;
  const rawError = errorProp.value;
  const hasError = rawError !== null && rawError !== undefined;

  if (isGatewayOrServerOutageStatus(status)) {
    const inspected = hasError ? inspectRpcErrorObject(rawError) : null;
    const safeError = inspected && inspected.readable ? inspected.error : null;
    return {
      ok: false,
      kind: 'outage',
      status,
      error: safeError,
      allowRejectionMapping: false,
      allowMissingRpcMapping: false,
    };
  }

  if (hasError) {
    const inspected = inspectRpcErrorObject(rawError);
    if (!inspected.readable) {
      return {
        ok: false,
        kind: 'malformed',
        status,
        error: inspected.error,
        allowRejectionMapping: false,
        allowMissingRpcMapping: false,
      };
    }
    if (isNestedErrorOutageStatus(inspected.errorStatus)) {
      return {
        ok: false,
        kind: 'outage',
        status: status ?? inspected.errorStatus,
        error: inspected.error,
        allowRejectionMapping: false,
        allowMissingRpcMapping: false,
      };
    }
    if (status !== null && status >= 200 && status < 300) {
      return {
        ok: false,
        kind: 'malformed',
        status,
        error: inspected.error,
        allowRejectionMapping: false,
        allowMissingRpcMapping: false,
      };
    }
    if (status !== null && (status < 200 || (status >= 300 && status < 400))) {
      return {
        ok: false,
        kind: 'malformed',
        status,
        error: inspected.error,
        allowRejectionMapping: false,
        allowMissingRpcMapping: false,
      };
    }
    if (isTransientPgErrorCode(inspected.error.code)) {
      return {
        ok: false,
        kind: 'outage',
        status,
        error: inspected.error,
        allowRejectionMapping: false,
        allowMissingRpcMapping: false,
      };
    }
    const allowMissingRpcMapping =
      status === null || (status >= 400 && status < 500);
    return {
      ok: false,
      kind: 'rpc_error',
      status,
      error: inspected.error,
      allowRejectionMapping: true,
      allowMissingRpcMapping,
    };
  }

  if (status === 500) {
    return {
      ok: false,
      kind: 'outage',
      status: 500,
      error: null,
      allowRejectionMapping: false,
      allowMissingRpcMapping: false,
    };
  }

  if (
    status !== null &&
    (status === 204 || status === 205 || status < 200 || status >= 300)
  ) {
    return {
      ok: false,
      kind: 'malformed',
      status,
      error: null,
      allowRejectionMapping: false,
      allowMissingRpcMapping: false,
    };
  }

  const rawData = dataProp.value;
  if (!safeIsAccessiblePlainRecord(rawData)) {
    return {
      ok: false,
      kind: 'malformed',
      status,
      error: null,
      allowRejectionMapping: false,
      allowMissingRpcMapping: false,
    };
  }

  if (options?.requireId) {
    const idProp = safeReadOwnProp(rawData, 'id');
    if (
      !idProp.ok ||
      !idProp.present ||
      !isValidMutationRecordId(idProp.value)
    ) {
      return {
        ok: false,
        kind: 'malformed',
        status,
        error: null,
        allowRejectionMapping: false,
        allowMissingRpcMapping: false,
      };
    }
  }

  return { ok: true, data: rawData, status };
}

/**
 * Executes a PostgREST RPC promise and validates its response envelope,
 * treating rejected/thrown transport calls as fail-closed outages.
 */
export async function executePostgrestRpcEnvelope(
  rpcCall: () => PromiseLike<unknown>,
  options?: { readonly requireId?: boolean }
): Promise<PostgrestRpcEnvelopeResult> {
  let raw: unknown;
  try {
    raw = await rpcCall();
  } catch {
    return {
      ok: false,
      kind: 'outage',
      status: null,
      error: null,
      allowRejectionMapping: false,
      allowMissingRpcMapping: false,
    };
  }
  return validatePostgrestRpcEnvelope(raw, options);
}

/**
 * Validates a PostgREST single-record query response (`maybeSingle()` / `single()`),
 * failing closed on any error, non-2xx/204/205/invalid status, malformed envelope,
 * write-only accessors, own __proto__ properties, or non-plain-record `data`.
 */
export function validatePostgrestRecordEnvelope(
  raw: unknown
): PostgrestRecordEnvelopeResult {
  const validated = validatePostgrestRpcEnvelope(raw, { requireId: false });
  if (!validated.ok) {
    return { ok: false };
  }
  return { ok: true, data: validated.data };
}

/**
 * Validates a PostgREST count query response (`{ count: 'exact', head: true }`),
 * failing closed on any error, status other than undefined/200/206, malformed
 * envelope, write-only accessors, own __proto__ properties, throwing getters,
 * or invalid non-integer/negative/`-0` count.
 */
export function validatePostgrestCountEnvelope(
  raw: unknown
): PostgrestCountEnvelopeResult {
  if (!safeIsAccessiblePlainRecord(raw)) {
    return { ok: false };
  }
  const errorProp = safeReadOwnProp(raw, 'error');
  const countProp = safeReadOwnProp(raw, 'count');
  const statusProp = safeReadOwnProp(raw, 'status');
  const dataProp = safeReadOwnProp(raw, 'data');
  if (!errorProp.ok || !countProp.ok || !statusProp.ok || !dataProp.ok) {
    return { ok: false };
  }
  if (!errorProp.present || !countProp.present) {
    return { ok: false };
  }
  const parsedStatus = parsePostgrestHttpStatus(
    statusProp.present ? statusProp.value : undefined
  );
  if (!parsedStatus.ok) {
    return { ok: false };
  }
  const status = parsedStatus.status;
  if (status !== null && status !== 200 && status !== 206) {
    return { ok: false };
  }
  const rawError = errorProp.value;
  if (rawError !== null && rawError !== undefined) {
    return { ok: false };
  }
  const rawCount = countProp.value;
  if (
    typeof rawCount !== 'number' ||
    !Number.isSafeInteger(rawCount) ||
    rawCount < 0 ||
    Object.is(rawCount, -0)
  ) {
    return { ok: false };
  }
  return { ok: true, count: rawCount };
}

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
  const safeSubmission = isPlainRecord(submission) ? submission : null;
  const rpcFn = resolveObjectMethod(rateClient, 'rpc');
  if (!safeSubmission || !rpcFn) {
    return { ok: false, missing: false, error: null };
  }
  const masterProductId = ownProp(safeSubmission, 'masterProductId');
  const verdict = ownProp(safeSubmission, 'verdict');
  const authorName = ownProp(safeSubmission, 'authorName');
  if (
    typeof masterProductId !== 'string' ||
    typeof verdict !== 'string' ||
    typeof authorName !== 'string'
  ) {
    return { ok: false, missing: false, error: null };
  }
  const criteria = sanitizeCriteriaStars(
    ownProp(safeSubmission, 'criteriaRatings')
  );
  const cleanPoints = sanitizeCriterionPoints(
    ownProp(safeSubmission, 'criterionPoints')
  );
  const pros = denseArrayElements(ownProp(safeSubmission, 'pros')).filter(
    (line): line is string => typeof line === 'string'
  );
  const cons = denseArrayElements(ownProp(safeSubmission, 'cons')).filter(
    (line): line is string => typeof line === 'string'
  );
  const rawComment = ownProp(safeSubmission, 'comment');
  const comment =
    typeof rawComment === 'string' && rawComment ? rawComment : null;
  const rawVariation = ownProp(safeSubmission, 'variation');
  const variation =
    typeof rawVariation === 'string' && rawVariation ? rawVariation : null;

  const envelope = await executePostgrestRpcEnvelope(
    () =>
      rpcFn('submit_community_review_v2', {
        p_master_product_id: masterProductId,
        p_criteria_ratings: criteria,
        p_verdict: verdict,
        p_pros: pros,
        p_cons: cons,
        ...(Object.keys(cleanPoints).length > 0
          ? { p_criterion_points: cleanPoints as Record<string, never> }
          : {}),
        ...(comment ? { p_comment: comment } : {}),
        p_author_name: authorName,
        ...(variation ? { p_variation: variation } : {}),
      }) as PromiseLike<unknown>,
    { requireId: true }
  );

  if (!envelope.ok) {
    if (envelope.kind === 'outage') {
      return {
        ok: false,
        missing: false,
        error: envelope.error,
        outage: true,
      };
    }
    if (envelope.kind === 'rpc_error') {
      const safeError = envelope.error ?? {};
      return {
        ok: false,
        missing:
          envelope.allowMissingRpcMapping && isMissingRpcError(safeError),
        error: safeError,
      };
    }
    const safeMalformedError =
      envelope.error !== null && Object.keys(envelope.error).length === 0
        ? envelope.error
        : null;
    return { ok: false, missing: false, error: safeMalformedError };
  }

  return { ok: true, record: envelope.data };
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
    p_review_id:
      typeof reviewId === 'string'
        ? truncateUtf16Safe(stripLoneSurrogates(reviewId), 128)
        : '',
  };
  const safeInput = isPlainRecord(input) ? input : null;
  if (!safeInput) {
    return args;
  }

  const mode = ownProp(safeInput, 'mode');
  if (mode === 'v2') {
    args.p_criteria_ratings = sanitizeCriteriaStars(
      ownProp(safeInput, 'criteriaRatings')
    );
    const rawVerdict = ownProp(safeInput, 'verdict');
    args.p_verdict =
      typeof rawVerdict === 'string' ? stripLoneSurrogates(rawVerdict) : '';
    args.p_pros = denseArrayElements(ownProp(safeInput, 'pros'), 100)
      .filter((line): line is string => typeof line === 'string')
      .map(stripLoneSurrogates);
    args.p_cons = denseArrayElements(ownProp(safeInput, 'cons'), 100)
      .filter((line): line is string => typeof line === 'string')
      .map(stripLoneSurrogates);

    const rawCriterionPoints = ownProp(safeInput, 'criterionPoints');
    if (rawCriterionPoints !== undefined) {
      const cleanedPoints = sanitizeCriterionPoints(rawCriterionPoints);
      args.p_criterion_points =
        rawCriterionPoints === null ||
        !isPlainRecord(rawCriterionPoints) ||
        Object.keys(cleanedPoints).length === 0
          ? {}
          : cleanedPoints;
    }
  } else if (mode === 'v1') {
    const rawRatingStar = ownProp(safeInput, 'ratingStar');
    if (typeof rawRatingStar === 'number' && Number.isFinite(rawRatingStar)) {
      args.p_rating_star = normalizeZero(rawRatingStar);
    }
    const rawCriteriaRatings = ownProp(safeInput, 'criteriaRatings');
    if (rawCriteriaRatings !== undefined && isPlainRecord(rawCriteriaRatings)) {
      args.p_criteria_ratings = sanitizeCriteriaStars(rawCriteriaRatings);
    }
  }

  const rawComment = ownProp(safeInput, 'comment');
  if (rawComment !== undefined) {
    args.p_comment = rawComment === null ? '' : stripControls(rawComment);
  }
  const rawVariation = ownProp(safeInput, 'variation');
  if (rawVariation !== undefined) {
    args.p_variation =
      rawVariation === null ? '' : (cleanOptionalText(rawVariation, 120) ?? '');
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
  if (
    typeof detail !== 'string' ||
    detail.length > 128 ||
    /\p{Cc}/u.test(detail) ||
    hasLoneSurrogate(detail)
  ) {
    return null;
  }
  const d = detail.trim();
  if (/^(verdict|pros|cons|criteria|comment)$/.test(d)) return d;
  if (/^(pros|cons)\.\d{1,2}$/.test(d)) return d;
  const criterion = /^criteria\.([a-z][a-z_]{1,31})$/.exec(d);
  if (criterion?.[1]) {
    return isUnsafeObjectKey(criterion[1]) ? null : `criterion.${criterion[1]}`;
  }
  const points =
    /^criterion_points(?:\.([a-z][a-z_]{1,31})(?:\.(pros|cons)(?:\.(\d{1,2}))?)?)?$/.exec(
      d
    );
  if (points) {
    if (points[1] && isUnsafeObjectKey(points[1])) return null;
    // The form shows pros and cons lists only, so a whole entry (an unknown
    // key, a value that is no object) is marked on the criteria box.
    if (!points[1] || !points[2]) return 'criteria';
    return ['points', points[1], points[2], points[3]]
      .filter((part): part is string => Boolean(part))
      .join('.');
  }
  return null;
}
