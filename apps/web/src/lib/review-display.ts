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
} from './review-scoring';

/**
 * Badge shown on a review card. Community reviews are stored unanalyzed and
 * excluded from the rating (DOS-Me 20261018100000) until an analyzer scores
 * them, so they get their own neutral state instead of the category fallback.
 */

// The formula as the analyzer writes it, kind or not (cached rows).
const FORMULA_RE = /^A=[\d.]+ · B=[\d.]+ /;
const RADIX_PREFIX_RE = /^[+-]?0[xbo]/i;
const CRITERION_KEY_RE = /^[a-z][a-z_]{1,31}$/;
const ARRAY_INDEX_RE = /^(?:0|[1-9]\d*)$/;
const CTRL_CHARS_RE = /\p{Cc}+/gu;
const CTRL_CHARS_EXCEPT_LF_RE = /[^\P{Cc}\n]+/gu;
const WHITESPACE_RUN_RE = /\s+/g;
const CRLF_OR_CR_RE = /\r\n?/g;
const CS_DECIMAL_DOT_RE = /(\d)\.(\d)/g;
const HAS_LONE_SURROGATE_RE =
  /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;
const LONE_SURROGATE_RE =
  /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g;

const MAX_MERGED_REVIEWS = 10_000;
const MAX_REVIEW_IMAGES = 100;
const MAX_WRITER_POINT_ROWS = 2_000;
const MAX_CRITERION_BUCKETS = 100;
const MAX_PLAIN_RECORD_KEYS = 500;

const UNSAFE_KEYS: ReadonlySet<string> = new Set([
  '__proto__',
  'constructor',
  'prototype',
]);

export type ReviewBadgeKind = ReviewFlagCategory | 'pending';

const VALID_REVIEW_FLAG_CATEGORIES: ReadonlySet<ReviewFlagCategory> = new Set([
  'authentic',
  'low_value_coin_spam',
  'seeding_fake',
  'competitor_sabotage',
  'review_bombing',
]);

const VALID_VOTE_TYPES: ReadonlySet<'up' | 'down' | 'report' | 'clear'> =
  new Set(['up', 'down', 'report', 'clear']);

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
  try {
    const proto = Object.getPrototypeOf(value);
    if (proto === Object.prototype || proto === null) return true;
    return (
      Object.getPrototypeOf(proto) === Object.prototype &&
      !Object.hasOwn(proto, 'constructor')
    );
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

function isArrayIndexKey(key: string, length: number): boolean {
  if (!ARRAY_INDEX_RE.test(key)) return false;
  const index = Number(key);
  return Number.isSafeInteger(index) && index >= 0 && index < length;
}

function safeArrayLength(arr: readonly unknown[]): number {
  try {
    const len = arr.length;
    return typeof len === 'number' && Number.isSafeInteger(len) && len >= 0
      ? len
      : 0;
  } catch {
    return 0;
  }
}

function readOwnArrayItemsBounded(raw: unknown, maxItems: number): unknown[] {
  const out: unknown[] = [];
  if (!safeIsArray(raw) || maxItems <= 0) return out;
  const length = safeArrayLength(raw);
  if (length === 0) return out;
  let keys: string[];
  try {
    keys = Object.keys(raw);
  } catch {
    return out;
  }
  for (let i = 0; i < keys.length && out.length < maxItems; i += 1) {
    const key = keys[i]!;
    if (!isArrayIndexKey(key, length)) continue;
    try {
      if (!Object.hasOwn(raw, key)) continue;
      appendItem(out, raw[Number(key)]);
    } catch {
      // Ignore throwing getters on individual array slots.
    }
  }
  return out;
}

function normalizeZero(value: number): number {
  return Object.is(value, -0) ? 0 : value;
}

function sanitizeLoneSurrogates(value: string): string {
  if (!HAS_LONE_SURROGATE_RE.test(value)) return value;
  return value.replace(LONE_SURROGATE_RE, '');
}

function copySafePlainRecord(
  source: Record<string, unknown>
): Record<string, unknown> {
  const copy: Record<string, unknown> = {};
  let keys: string[];
  try {
    keys = Object.keys(source);
  } catch {
    return copy;
  }
  const limit = Math.min(keys.length, MAX_PLAIN_RECORD_KEYS);
  for (let i = 0; i < limit; i += 1) {
    const key = keys[i]!;
    if (UNSAFE_KEYS.has(key)) continue;
    try {
      if (!Object.hasOwn(source, key)) continue;
      setOwnProperty(copy, key, source[key]);
    } catch {
      // Ignore throwing getters on individual properties.
    }
  }
  return copy;
}

function countSafeOwnKeys(source: Record<string, unknown>): number {
  let keys: string[];
  try {
    keys = Object.keys(source);
  } catch {
    return 0;
  }
  let count = 0;
  const limit = Math.min(keys.length, MAX_PLAIN_RECORD_KEYS);
  for (let i = 0; i < limit; i += 1) {
    const key = keys[i]!;
    if (!UNSAFE_KEYS.has(key)) count += 1;
  }
  return count;
}

function parseDecimalReviewNumber(raw: unknown): number {
  if (typeof raw === 'number') {
    return Number.isFinite(raw) ? normalizeZero(raw) : Number.NaN;
  }
  if (typeof raw === 'string') {
    const cleaned = sanitizeLoneSurrogates(raw)
      .replace(CTRL_CHARS_RE, '')
      .trim();
    if (!cleaned || cleaned.length > 32 || RADIX_PREFIX_RE.test(cleaned)) {
      return Number.NaN;
    }
    const parsed = Number(cleaned);
    return Number.isFinite(parsed) ? normalizeZero(parsed) : Number.NaN;
  }
  return Number.NaN;
}

export function isPendingReview(review: Pick<ReviewItem, 'verdict'>): boolean {
  return ownProp(review, 'verdict') === 'unanalyzed';
}

export function reviewBadgeKind(
  review: Pick<ReviewItem, 'verdict' | 'flag_category'>
): ReviewBadgeKind {
  if (!isPlainRecord(review)) return 'authentic';
  if (isPendingReview(review)) return 'pending';
  const rawCat = ownProp(review, 'flag_category');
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
  if (!isPlainRecord(review)) return false;
  if (isPendingReview(review)) return false;
  const includeInRating = ownProp(review, 'include_in_rating');
  const weight = parseDecimalReviewNumber(
    ownProp(review, 'helpfulness_weight')
  );
  return !includeInRating || !Number.isFinite(weight) || weight <= 0;
}

export type SponsorshipBadgeKey =
  | 'sponsorshipBadgeSponsoredBalanced'
  | 'sponsorshipBadgeSponsoredPromo'
  | 'sponsorshipBadgeIncentivized'
  | 'sponsorshipBadgeAffiliate';

const SPONSORSHIP_BADGE_KEY_MAP = new Map<string, SponsorshipBadgeKey>([
  ['sponsored_balanced', 'sponsorshipBadgeSponsoredBalanced'],
  ['sponsored_promo', 'sponsorshipBadgeSponsoredPromo'],
  ['incentivized', 'sponsorshipBadgeIncentivized'],
  ['affiliate', 'sponsorshipBadgeAffiliate'],
]);

/**
 * Localized message key for the disclosure badge of a review. Mirrors the
 * cases where `evaluateReviewTrustAssessment` sets `sponsorshipBadgeVi`, which
 * is Vietnamese only, so the UI never shows that string directly.
 */
export function sponsorshipBadgeKey(
  independence: ReviewIndependenceAxis
): SponsorshipBadgeKey | null {
  if (typeof independence !== 'string') {
    return null;
  }
  return SPONSORSHIP_BADGE_KEY_MAP.get(independence) ?? null;
}

type WeightExplanationKey =
  | 'weightExplanationShippingOnly'
  | 'weightExplanationFiller'
  | 'weightExplanationSabotage'
  | 'weightExplanationBombing'
  | 'weightExplanationSeeding'
  | 'weightExplanationStarsOnly'
  | 'weightExplanationPlatformLabel'
  | 'weightExplanationLowEffort';

const WEIGHT_EXPLANATION_KEY_MAP = new Map<string, WeightExplanationKey>([
  ['shipping_only', 'weightExplanationShippingOnly'],
  ['filler', 'weightExplanationFiller'],
  ['sabotage', 'weightExplanationSabotage'],
  ['bombing', 'weightExplanationBombing'],
  ['seeding', 'weightExplanationSeeding'],
  ['stars_only', 'weightExplanationStarsOnly'],
  ['platform_label', 'weightExplanationPlatformLabel'],
  ['low_effort', 'weightExplanationLowEffort'],
]);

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
  const safeLocale =
    typeof locale === 'string' ? sanitizeLoneSurrogates(locale) : null;
  if (!isPlainRecord(breakdown)) {
    const empty = {} as { text: string };
    setOwnProperty(empty, 'text', '');
    return empty;
  }
  const kind = ownProp(breakdown, 'explanationKind');
  const mappedKey =
    typeof kind === 'string' && kind !== 'formula'
      ? WEIGHT_EXPLANATION_KEY_MAP.get(kind)
      : undefined;
  if (!mappedKey) {
    const rawExplanation = ownProp(breakdown, 'explanationVi');
    const cleanText =
      typeof rawExplanation === 'string'
        ? sanitizeLoneSurrogates(
            sanitizeLoneSurrogates(rawExplanation)
              .replace(CTRL_CHARS_RE, ' ')
              .replace(WHITESPACE_RUN_RE, ' ')
              .trim()
              .slice(0, 300)
          ).trim()
        : '';
    // The 6-factor formula ("A=1 · C=1.2 -> 1.20x") is notation, not
    // words: on cs its decimals take the comma (DOS/Rate#1411).
    const out = {} as { text: string };
    setOwnProperty(
      out,
      'text',
      toFormatLocale(safeLocale) === 'cs' &&
        (kind === 'formula' || FORMULA_RE.test(cleanText))
        ? cleanText.replace(CS_DECIMAL_DOT_RE, '$1,$2')
        : cleanText
    );
    return out;
  }
  const rawWeight = parseDecimalReviewNumber(ownProp(breakdown, 'weight'));
  const safeWeight = Number.isFinite(rawWeight)
    ? normalizeZero(Math.max(0, Math.min(10, rawWeight)))
    : 0;
  const values = {} as { weight: string };
  setOwnProperty(values, 'weight', formatDecimal(safeWeight, safeLocale, 2));
  const out = {} as { key: WeightExplanationKey; values: { weight: string } };
  setOwnProperty(out, 'key', mappedKey);
  setOwnProperty(out, 'values', values);
  return out;
}

export type BlendNoteKey =
  | 'blendNoteBlended'
  | 'blendNoteBlendedAutomated'
  | 'blendNoteSeparateLowConfidence'
  | 'blendNoteUserOnly'
  | 'blendNoteExpertOnly'
  | 'blendNoteAutomatedOnly'
  | 'blendNoteInsufficientData';

const BLEND_NOTE_KEY_MAP = new Map<string, BlendNoteKey>([
  ['blended', 'blendNoteBlended'],
  ['separate_low_confidence', 'blendNoteSeparateLowConfidence'],
  ['user_only', 'blendNoteUserOnly'],
  ['expert_only', 'blendNoteExpertOnly'],
  ['insufficient_data', 'blendNoteInsufficientData'],
]);

/** Localized key for the `blendFormulaNoteVi` case `computeCombinedDualScore` picked. */
export function blendNoteKey(
  mode: CombinedDualScoreBlendMode,
  options?: { readonly isAutomatedBenchmark?: boolean }
): BlendNoteKey {
  if (typeof mode !== 'string') {
    return 'blendNoteInsufficientData';
  }
  if (options?.isAutomatedBenchmark === true) {
    if (mode === 'blended') return 'blendNoteBlendedAutomated';
    if (mode === 'expert_only') return 'blendNoteAutomatedOnly';
  }
  return BLEND_NOTE_KEY_MAP.get(mode) ?? 'blendNoteInsufficientData';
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

const VALID_SUBMIT_ERROR_KEYS: ReadonlySet<SubmitErrorKey> = new Set([
  'errLoginRequired',
  'errRealAccountRequired',
  'errDuplicateReview',
  'errRateLimited',
  'errInvalidReview',
  'errNoLinkedListing',
  'errReviewNotFound',
  'v2ErrInvalid',
  'errSubmitFailed',
  'errEditFailed',
  'errDeleteFailed',
]);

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
  const safeFallback: SubmitErrorKey =
    typeof fallbackKey === 'string' &&
    VALID_SUBMIT_ERROR_KEYS.has(fallbackKey as SubmitErrorKey)
      ? fallbackKey
      : 'errSubmitFailed';
  if (typeof code !== 'string') return safeFallback;
  const normalized = sanitizeLoneSurrogates(code)
    .replace(CTRL_CHARS_RE, '')
    .trim()
    .toUpperCase();
  if (!normalized || normalized.length > 64) return safeFallback;
  return SUBMIT_ERROR_KEYS.get(normalized) ?? safeFallback;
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
  const prevPlain = isPlainRecord(prev) ? prev : null;
  const updatedPlain = isPlainRecord(updated) ? updated : null;
  const merged = updatedPlain
    ? copySafePlainRecord(updatedPlain)
    : prevPlain
      ? copySafePlainRecord(prevPlain)
      : {};

  setOwnProperty(merged, 'upvotes', ownProp(prevPlain, 'upvotes'));
  setOwnProperty(merged, 'downvotes', ownProp(prevPlain, 'downvotes'));
  setOwnProperty(merged, 'report_count', ownProp(prevPlain, 'report_count'));

  const updatedImagesRaw = ownProp(updatedPlain, 'images');
  const updatedImages = safeIsArray(updatedImagesRaw)
    ? readOwnArrayItemsBounded(updatedImagesRaw, MAX_REVIEW_IMAGES)
    : [];
  const prevImagesRaw = ownProp(prevPlain, 'images');
  const resolvedImages =
    updatedImages.length > 0
      ? updatedImages
      : safeIsArray(prevImagesRaw)
        ? readOwnArrayItemsBounded(prevImagesRaw, MAX_REVIEW_IMAGES)
        : prevImagesRaw;
  setOwnProperty(merged, 'images', resolvedImages);

  const updatedSellerReply = ownProp(updatedPlain, 'seller_reply');
  const prevSellerReply = ownProp(prevPlain, 'seller_reply');
  if (updatedSellerReply !== undefined) {
    setOwnProperty(merged, 'seller_reply', updatedSellerReply);
  } else if (prevSellerReply !== undefined) {
    setOwnProperty(merged, 'seller_reply', prevSellerReply);
  }

  const updatedSellerReplyAt = ownProp(updatedPlain, 'seller_reply_at');
  const prevSellerReplyAt = ownProp(prevPlain, 'seller_reply_at');
  if (updatedSellerReplyAt !== undefined) {
    setOwnProperty(merged, 'seller_reply_at', updatedSellerReplyAt);
  } else if (prevSellerReplyAt !== undefined) {
    setOwnProperty(merged, 'seller_reply_at', prevSellerReplyAt);
  }

  const updatedPoints = ownProp(updatedPlain, 'writer_criterion_points');
  const prevPoints = ownProp(prevPlain, 'writer_criterion_points');
  if (updatedPoints !== undefined) {
    if (
      !isPlainRecord(updatedPoints) ||
      countSafeOwnKeys(updatedPoints) === 0
    ) {
      delete merged.writer_criterion_points;
    } else {
      setOwnProperty(
        merged,
        'writer_criterion_points',
        copySafePlainRecord(updatedPoints)
      );
    }
  } else if (prevPoints !== undefined && isPlainRecord(prevPoints)) {
    setOwnProperty(
      merged,
      'writer_criterion_points',
      copySafePlainRecord(prevPoints)
    );
  }

  return merged as unknown as ReviewItem;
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
  const safeVoteType: 'up' | 'down' | 'report' | 'clear' =
    typeof voteType === 'string' && VALID_VOTE_TYPES.has(voteType)
      ? voteType
      : 'clear';
  const body = {} as {
    voteType: 'up' | 'down' | 'report' | 'clear';
    reportReason?: ReviewReportReason;
  };
  setOwnProperty(body, 'voteType', safeVoteType);
  if (safeVoteType !== 'report') {
    return body;
  }
  const safeReason: ReviewReportReason =
    typeof reportReason === 'string' && REPORT_REASON_SET.has(reportReason)
      ? reportReason
      : 'spam';
  setOwnProperty(body, 'reportReason', safeReason);
  return body;
}

/**
 * Appends a paginated page of reviews onto the already-loaded list without
 * introducing duplicate review IDs.
 */
export function mergeLoadedReviews(
  existing: readonly ReviewItem[],
  incoming: readonly ReviewItem[]
): ReviewItem[] {
  const existingItems = readOwnArrayItemsBounded(existing, MAX_MERGED_REVIEWS);
  const incomingItems = readOwnArrayItemsBounded(incoming, MAX_MERGED_REVIEWS);
  const out: ReviewItem[] = [];
  const seen = new Set<string>();
  for (let i = 0; i < existingItems.length; i += 1) {
    const r = existingItems[i];
    if (!isPlainRecord(r)) continue;
    const id = ownProp(r, 'id');
    if (typeof id === 'string' && id) seen.add(id);
    appendItem(out, r as unknown as ReviewItem);
  }
  for (
    let i = 0;
    i < incomingItems.length && out.length < MAX_MERGED_REVIEWS;
    i += 1
  ) {
    const r = incomingItems[i];
    if (!isPlainRecord(r)) continue;
    const id = ownProp(r, 'id');
    if (typeof id !== 'string' || !id) continue;
    if (seen.has(id)) continue;
    seen.add(id);
    appendItem(out, r as unknown as ReviewItem);
  }
  return out;
}

/** Sanitizes an optional ISO timestamp from a review row or RPC payload. */
export function sanitizeReviewTimestamp(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const cleaned = sanitizeLoneSurrogates(raw).replace(CTRL_CHARS_RE, '').trim();
  if (!cleaned || cleaned.length > 64) return null;
  const ms = Date.parse(cleaned);
  return Number.isFinite(ms) && ms > 0 ? cleaned : null;
}

/** Sanitizes an optional seller reply string (max 5000 chars, preserves newlines). */
export function sanitizeSellerReply(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const cleaned = sanitizeLoneSurrogates(
    sanitizeLoneSurrogates(raw)
      .replace(CRLF_OR_CR_RE, '\n')
      .replace(CTRL_CHARS_EXCEPT_LF_RE, '')
      .trim()
      .slice(0, 5000)
  ).trim();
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
  const bucketMap = new Map<string, { pros: string[]; cons: string[] }>();
  const safeRows = readOwnArrayItemsBounded(rows, MAX_WRITER_POINT_ROWS);
  for (let i = 0; i < safeRows.length; i += 1) {
    const row = safeRows[i];
    if (!isPlainRecord(row) || ownProp(row, 'method') !== 'writer') continue;
    const rawBody = ownProp(row, 'body');
    const body =
      typeof rawBody === 'string'
        ? sanitizeLoneSurrogates(
            sanitizeLoneSurrogates(rawBody)
              .replace(CTRL_CHARS_RE, ' ')
              .replace(WHITESPACE_RUN_RE, ' ')
              .trim()
              .slice(0, 120)
          ).trim()
        : '';
    if (!body) continue;
    const rawKind = ownProp(row, 'kind');
    const kind = rawKind === 'pro' ? 'pro' : rawKind === 'con' ? 'con' : null;
    if (!kind) continue;
    const rawCritKey = ownProp(row, 'criterion_key');
    const critKey =
      typeof rawCritKey === 'string' &&
      !UNSAFE_KEYS.has(rawCritKey) &&
      CRITERION_KEY_RE.test(rawCritKey)
        ? rawCritKey
        : null;
    if (!critKey) {
      appendItem(kind === 'pro' ? pros : cons, body);
    } else {
      let bucket = bucketMap.get(critKey);
      if (!bucket) {
        if (bucketMap.size >= MAX_CRITERION_BUCKETS) continue;
        bucket = {} as { pros: string[]; cons: string[] };
        setOwnProperty(bucket, 'pros', []);
        setOwnProperty(bucket, 'cons', []);
        bucketMap.set(critKey, bucket);
      }
      appendItem(kind === 'pro' ? bucket.pros : bucket.cons, body);
    }
  }
  for (const [key, bucket] of bucketMap.entries()) {
    setOwnProperty(criterionPoints, key, bucket);
  }
  const result = {} as ExtractedWriterReviewPoints;
  setOwnProperty(result, 'pros', pros);
  setOwnProperty(result, 'cons', cons);
  setOwnProperty(result, 'criterionPoints', criterionPoints);
  return result;
}

const CANONICAL_SIGN_IN_ORIGIN = 'https://rate.vn';
const MAX_SIGN_IN_RETURN_TARGET_LEN = 512;
const SIGN_IN_WHITESPACE_RE = /\s/;
const SIGN_IN_SINGLE_CTRL_RE = /\p{Cc}/u;
const SIGN_IN_SCHEME_PREFIX_RE = /^[a-zA-Z][a-zA-Z0-9+.-]*:/;
const SIGN_IN_ENCODED_BACKSLASH_RE = /%5c/i;
const SIGN_IN_ENCODED_PATH_SEPARATOR_RE = /%2f|%5c/i;
const SIGN_IN_ENCODED_LEADING_SLASH_RE = /^\/(?:%2f|%5c)/i;
const SIGN_IN_AUTH_ROUTE_RE =
  /^\/(?:(?:vi|en|cs)\/)?(?:login|register|forgot-password|two-factor-auth)\/?$/i;
const SIGN_IN_ANCHOR_RE = /^#[A-Za-z0-9_-]{1,80}$/;

/**
 * Builds a safe internal `/login?callbackUrl=...` href returning the reader to
 * the active product page (including query parameters and `#jreviews-section`)
 * after signing in with DOS ID, while blocking open-redirect and auth-loop paths.
 */
export function buildReviewSignInHref(
  locationLike?: { pathname?: unknown; search?: unknown } | null,
  anchor = '#jreviews-section'
): string {
  let rawPathname: unknown = undefined;
  let rawSearch: unknown = undefined;
  try {
    const src =
      locationLike !== undefined
        ? locationLike
        : typeof window !== 'undefined'
          ? window.location
          : null;
    if (src && typeof src === 'object') {
      rawPathname = (src as { pathname?: unknown }).pathname;
      rawSearch = (src as { search?: unknown }).search;
    }
  } catch {
    rawPathname = undefined;
    rawSearch = undefined;
  }

  if (typeof rawPathname !== 'string' || rawPathname.length === 0) {
    return '/login';
  }
  const cleanPath = sanitizeLoneSurrogates(rawPathname)
    .replace(CTRL_CHARS_RE, '')
    .trim();
  const cleanSearch =
    typeof rawSearch === 'string'
      ? sanitizeLoneSurrogates(rawSearch).replace(CTRL_CHARS_RE, '').trim()
      : '';
  const cleanAnchor =
    typeof anchor === 'string' && SIGN_IN_ANCHOR_RE.test(anchor.trim())
      ? anchor.trim()
      : '';

  const pathWithoutHash = (cleanPath.split('#')[0] ?? '').trim();
  const querySeparatorIdx = pathWithoutHash.indexOf('?');
  const pathnameOnly =
    querySeparatorIdx >= 0
      ? pathWithoutHash.slice(0, querySeparatorIdx).trim()
      : pathWithoutHash;
  const inlineSearch =
    querySeparatorIdx >= 0
      ? pathWithoutHash.slice(querySeparatorIdx).trim()
      : '';
  const searchWithoutHash = (cleanSearch.split('#')[0] ?? '').trim();
  const normalizedSearch =
    searchWithoutHash.length > 0
      ? searchWithoutHash.startsWith('?')
        ? searchWithoutHash
        : `?${searchWithoutHash}`
      : inlineSearch;

  const fullCandidate = `${pathnameOnly}${normalizedSearch}${cleanAnchor}`;
  const candidate =
    fullCandidate.length > MAX_SIGN_IN_RETURN_TARGET_LEN &&
    normalizedSearch.length > 0
      ? `${pathnameOnly}${cleanAnchor}`
      : fullCandidate;
  if (
    !candidate ||
    candidate.length > MAX_SIGN_IN_RETURN_TARGET_LEN ||
    !candidate.startsWith('/') ||
    candidate.startsWith('//') ||
    candidate.startsWith('/\\') ||
    candidate.includes('\\') ||
    SIGN_IN_WHITESPACE_RE.test(candidate) ||
    SIGN_IN_SCHEME_PREFIX_RE.test(candidate) ||
    SIGN_IN_ENCODED_LEADING_SLASH_RE.test(candidate) ||
    SIGN_IN_ENCODED_BACKSLASH_RE.test(candidate)
  ) {
    return '/login';
  }

  try {
    const parsed = new URL(candidate, CANONICAL_SIGN_IN_ORIGIN);
    if (
      parsed.origin !== CANONICAL_SIGN_IN_ORIGIN ||
      !parsed.pathname.startsWith('/') ||
      parsed.pathname.startsWith('//') ||
      parsed.pathname.includes('\\') ||
      SIGN_IN_ENCODED_PATH_SEPARATOR_RE.test(parsed.pathname)
    ) {
      return '/login';
    }
    const decodedPathname = decodeURIComponent(parsed.pathname);
    if (
      !decodedPathname.startsWith('/') ||
      decodedPathname.startsWith('//') ||
      decodedPathname.includes('\\') ||
      SIGN_IN_ENCODED_PATH_SEPARATOR_RE.test(decodedPathname) ||
      SIGN_IN_SINGLE_CTRL_RE.test(decodedPathname) ||
      SIGN_IN_WHITESPACE_RE.test(decodedPathname)
    ) {
      return '/login';
    }
    const collapsedPathname = new URL(
      decodedPathname.replace(/\/+/g, '/'),
      CANONICAL_SIGN_IN_ORIGIN
    ).pathname;
    if (
      SIGN_IN_AUTH_ROUTE_RE.test(parsed.pathname) ||
      SIGN_IN_AUTH_ROUTE_RE.test(collapsedPathname)
    ) {
      return '/login';
    }
    const fullSafeTarget = `${parsed.pathname}${parsed.search}${parsed.hash}`;
    const safeTarget =
      fullSafeTarget.length > MAX_SIGN_IN_RETURN_TARGET_LEN &&
      parsed.search.length > 0
        ? `${parsed.pathname}${parsed.hash}`
        : fullSafeTarget;
    if (
      safeTarget === '/' ||
      safeTarget.length > MAX_SIGN_IN_RETURN_TARGET_LEN
    ) {
      return '/login';
    }
    return `/login?callbackUrl=${encodeURIComponent(safeTarget)}`;
  } catch {
    return '/login';
  }
}
