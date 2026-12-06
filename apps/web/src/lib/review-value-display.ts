import type { ReviewValueGap, ReviewValueTier } from '@repo/shared-data/rules';

/**
 * Review value on the web (DOS/Rate#1547, D7). The public sees a review's
 * tier (`rate.reviews.value_tier`); only the writer sees the number and what
 * would raise it, read through `rate.my_review_values` as that writer.
 */

const TIER_SET: ReadonlySet<string> = new Set([
  'basic',
  'complete',
  'excellent',
]);

const UNSAFE_KEYS: ReadonlySet<string> = new Set([
  '__proto__',
  'constructor',
  'prototype',
]);

const ARRAY_INDEX_RE = /^(?:0|[1-9]\d*)$/;
const RADIX_PREFIX_RE = /^[+-]?0[xbo]/i;
const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SESSION_COOKIE_RE =
  /(?:^|;\s*)sb-[a-z0-9_-]{1,64}-auth-token(?:\.\d{1,3})?=[^;\s]/i;
const CTRL_CHARS_RE = /\p{Cc}+/gu;
const HAS_LONE_SURROGATE_RE =
  /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;
const LONE_SURROGATE_RE =
  /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g;

const MAX_VALUE_GAPS = 64;
const MAX_SHOWN_GAPS = 3;
const MAX_COOKIE_LENGTH = 16_384;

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

function safeFiniteOrZero(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value)
    ? normalizeZero(value)
    : 0;
}

function safeNonNegativeFinite(value: unknown): number {
  const n = safeFiniteOrZero(value);
  return n > 0 ? n : 0;
}

function safeTimestampMs(raw: unknown): number {
  if (typeof raw !== 'string') return 0;
  const cleaned = sanitizeLoneSurrogates(raw).replace(CTRL_CHARS_RE, '').trim();
  if (!cleaned || cleaned.length > 64) return 0;
  const ms = Date.parse(cleaned);
  return Number.isFinite(ms) ? normalizeZero(ms) : 0;
}

/** The tier of a stored review, null when it is unscored, gated or unknown. */
export function parseReviewValueTier(raw: unknown): ReviewValueTier | null {
  return typeof raw === 'string' && TIER_SET.has(raw)
    ? (raw as ReviewValueTier)
    : null;
}

/** Sort rank of a tier: an unscored review ranks with a basic one. */
export function reviewTierRank(tier: ReviewValueTier | null | undefined) {
  return tier === 'excellent' ? 2 : tier === 'complete' ? 1 : 0;
}

/**
 * The tier a review shows and sorts by. A review the rating leaves out (a
 * flag or zero weight since it was scored) shows none, so a stale tier never
 * lifts it.
 */
export function shownReviewTier(review: {
  value_tier?: ReviewValueTier | null;
  include_in_rating: boolean;
  helpfulness_weight: number;
}): ReviewValueTier | null {
  if (!isPlainRecord(review)) return null;
  const includeInRating = ownProp(review, 'include_in_rating') === true;
  const weight = safeFiniteOrZero(ownProp(review, 'helpfulness_weight'));
  if (!includeInRating || weight <= 0) return null;
  return parseReviewValueTier(ownProp(review, 'value_tier'));
}

interface QualitySortedReview {
  value_tier?: ReviewValueTier | null;
  include_in_rating: boolean;
  helpfulness_weight: number;
  upvotes: number;
  downvotes: number;
  created_at: string | null;
}

/** Buyers voted it down: more down than up votes, at least 3 in all. */
function votedDown(r: unknown): boolean {
  const up = safeNonNegativeFinite(ownProp(r, 'upvotes'));
  const down = safeNonNegativeFinite(ownProp(r, 'downvotes'));
  return down > up && up + down >= 3;
}

function safeWilsonScore(
  wilson: (upvotes: number, downvotes: number) => number,
  upvotes: number,
  downvotes: number
): number {
  if (typeof wilson !== 'function') return 0;
  try {
    const score = wilson(upvotes, downvotes);
    return typeof score === 'number' && Number.isFinite(score)
      ? normalizeZero(score)
      : 0;
  } catch {
    return 0;
  }
}

/**
 * The "most helpful" order: the shown tier first (design 6.3), unless buyers
 * voted the review down, so votes still outrank a complete form; then the
 * helpful-vote order and the newest. `wilson` is the Wilson lower bound of a
 * review's votes.
 */
export function compareByQuality<T extends QualitySortedReview>(
  a: T,
  b: T,
  wilson: (upvotes: number, downvotes: number) => number
): number {
  const aRank = isPlainRecord(a)
    ? votedDown(a)
      ? 0
      : reviewTierRank(shownReviewTier(a))
    : 0;
  const bRank = isPlainRecord(b)
    ? votedDown(b)
      ? 0
      : reviewTierRank(shownReviewTier(b))
    : 0;
  const tierGap = bRank - aRank;
  if (tierGap !== 0) return normalizeZero(tierGap);

  const aIncluded = ownProp(a, 'include_in_rating') === true;
  const bIncluded = ownProp(b, 'include_in_rating') === true;
  const aUp = safeNonNegativeFinite(ownProp(a, 'upvotes'));
  const aDown = safeNonNegativeFinite(ownProp(a, 'downvotes'));
  const bUp = safeNonNegativeFinite(ownProp(b, 'upvotes'));
  const bDown = safeNonNegativeFinite(ownProp(b, 'downvotes'));
  const wilsonA = safeWilsonScore(wilson, aUp, aDown);
  const wilsonB = safeWilsonScore(wilson, bUp, bDown);
  if (aIncluded && bIncluded && Math.abs(wilsonB - wilsonA) >= 0.005) {
    return normalizeZero(wilsonB - wilsonA);
  }

  const aWeight = safeFiniteOrZero(ownProp(a, 'helpfulness_weight'));
  const bWeight = safeFiniteOrZero(ownProp(b, 'helpfulness_weight'));
  if (bWeight !== aWeight) {
    return normalizeZero(bWeight - aWeight);
  }

  const aTime = safeTimestampMs(ownProp(a, 'created_at'));
  const bTime = safeTimestampMs(ownProp(b, 'created_at'));
  return normalizeZero(bTime - aTime);
}

/**
 * The gaps the writer is shown: at most three they can act on. A verified
 * purchase has no path from the form yet, and criteria gaps need a category
 * with a criteria list.
 */
export function shownReviewValueGaps(
  gaps: readonly ReviewValueGap[],
  hasCriteria: boolean
): ReviewValueGap[] {
  const items = readOwnArrayItemsBounded(gaps, MAX_VALUE_GAPS);
  const out: ReviewValueGap[] = [];
  const seen = new Set<ReviewValueGap>();
  const allowCriteria = hasCriteria === true;
  for (let i = 0; i < items.length && out.length < MAX_SHOWN_GAPS; i += 1) {
    const gap = items[i];
    if (reviewValueGapKey(gap) === null) continue;
    const validGap = gap as ReviewValueGap;
    if (validGap === 'verified') continue;
    if (
      !allowCriteria &&
      (validGap === 'criteria' || validGap === 'criterion_points')
    ) {
      continue;
    }
    if (seen.has(validGap)) continue;
    seen.add(validGap);
    appendItem(out, validGap);
  }
  return out;
}

/** The badge a tier shows: basic and unscored show none (less text). */
export function reviewTierBadgeKey(
  tier: ReviewValueTier | null | undefined
): 'valueTierExcellent' | 'valueTierComplete' | null {
  return tier === 'excellent'
    ? 'valueTierExcellent'
    : tier === 'complete'
      ? 'valueTierComplete'
      : null;
}

const GAP_KEYS = {
  detail: 'valueGapDetail',
  criteria: 'valueGapCriteria',
  verdict: 'valueGapVerdict',
  pros_cons: 'valueGapProsCons',
  criterion_points: 'valueGapCriterionPoints',
  photo: 'valueGapPhoto',
  verified: 'valueGapVerified',
} as const satisfies Record<ReviewValueGap, string>;

export type ReviewValueGapKey = (typeof GAP_KEYS)[ReviewValueGap];

const GAP_KEY_MAP = new Map<string, ReviewValueGapKey>([
  ['detail', GAP_KEYS.detail],
  ['criteria', GAP_KEYS.criteria],
  ['verdict', GAP_KEYS.verdict],
  ['pros_cons', GAP_KEYS.pros_cons],
  ['criterion_points', GAP_KEYS.criterion_points],
  ['photo', GAP_KEYS.photo],
  ['verified', GAP_KEYS.verified],
]);

/** The locale key naming a gap, null for a name this build does not know. */
export function reviewValueGapKey(gap: unknown): ReviewValueGapKey | null {
  return typeof gap === 'string' ? (GAP_KEY_MAP.get(gap) ?? null) : null;
}

/** True for a review id the value lookup can carry. */
export function isReviewId(id: unknown): id is string {
  return typeof id === 'string' && id.length === 36 && UUID_RE.test(id);
}

/** What the writer of a review sees about its value. */
export interface MyReviewValue {
  score: number;
  gaps: ReviewValueGap[];
}

/** At most this many ids per call, as `rate.my_review_values` allows. */
export const MY_REVIEW_VALUES_MAX_IDS = 100;
/** At most this many ids per call, as `rate.my_review_ids` allows. */
export const MY_REVIEW_IDS_MAX_IDS = 200;

/** The distinct review ids of a request, null when any is not a uuid. */
export function parseReviewIds(
  raw: unknown,
  maxIds = MY_REVIEW_VALUES_MAX_IDS
): string[] | null {
  if (typeof maxIds !== 'number' || !Number.isFinite(maxIds) || maxIds < 0) {
    return null;
  }
  const cappedMax = Math.floor(normalizeZero(maxIds));
  if (!safeIsArray(raw)) {
    return null;
  }
  const length = safeArrayLength(raw);
  if (length > cappedMax) {
    return null;
  }
  if (length === 0) {
    return [];
  }
  let keys: string[];
  try {
    keys = Object.keys(raw);
  } catch {
    return null;
  }
  let indexKeyCount = 0;
  const ids = new Set<string>();
  const out: string[] = [];
  for (let i = 0; i < keys.length; i += 1) {
    const key = keys[i]!;
    if (!isArrayIndexKey(key, length)) continue;
    indexKeyCount += 1;
    let id: unknown;
    try {
      if (!Object.hasOwn(raw, key)) return null;
      id = raw[Number(key)];
    } catch {
      return null;
    }
    if (!isReviewId(id)) return null;
    const lowered = id.toLowerCase();
    if (!ids.has(lowered)) {
      ids.add(lowered);
      appendItem(out, lowered);
    }
  }
  // Sparse arrays with holes have fewer own index keys than length.
  if (indexKeyCount !== length) {
    return null;
  }
  return out;
}

/**
 * One row of `rate.my_review_values` (or of the route's answer) as the
 * writer's value; null for a row that is not a scored review.
 */
export function parseMyReviewValue(
  score: unknown,
  breakdown: unknown
): MyReviewValue | null {
  let n: number;
  if (typeof score === 'number') {
    n = score;
  } else if (typeof score === 'string') {
    const cleaned = sanitizeLoneSurrogates(score)
      .replace(CTRL_CHARS_RE, '')
      .trim();
    if (!cleaned || cleaned.length > 32 || RADIX_PREFIX_RE.test(cleaned)) {
      return null;
    }
    n = Number(cleaned);
  } else {
    return null;
  }
  if (!Number.isFinite(n) || n < 0 || n > 100) {
    return null;
  }
  const roundedScore = normalizeZero(Math.round(n));
  const rawGaps = ownProp(breakdown, 'gaps');
  const gapItems = readOwnArrayItemsBounded(rawGaps, MAX_VALUE_GAPS);
  const seen = new Set<ReviewValueGap>();
  const gaps: ReviewValueGap[] = [];
  for (let i = 0; i < gapItems.length; i += 1) {
    const candidate = gapItems[i];
    if (reviewValueGapKey(candidate) === null) continue;
    const validGap = candidate as ReviewValueGap;
    if (seen.has(validGap)) continue;
    seen.add(validGap);
    appendItem(gaps, validGap);
  }
  const result = {} as MyReviewValue;
  setOwnProperty(result, 'score', roundedScore);
  setOwnProperty(result, 'gaps', gaps);
  return result;
}

/** True when the browser holds a Supabase session cookie. */
export function hasSessionCookie(cookie: string): boolean {
  if (typeof cookie !== 'string' || cookie.length === 0) {
    return false;
  }
  const bounded =
    cookie.length > MAX_COOKIE_LENGTH
      ? cookie.slice(0, MAX_COOKIE_LENGTH)
      : cookie;
  return SESSION_COOKIE_RE.test(bounded);
}
