/**
 * A review's value score (DOS/Rate#1547, design #1531 section 6, D6, D7): 0
 * to 100 from completeness, specificity, a verified purchase, helpful votes
 * and the writer's trust. It sorts reviews and gives a public tier; only the
 * writer sees the number (D7). Of the five parts only completeness touches
 * the product rating, through a weight factor from x1.00 to x1.25 (D6).
 *
 * Plain data and functions only, like the rest of `rules`, and no database:
 * the scoring job reads a review into a ReviewValueInput and stores the
 * result through `rate.store_review_values`, which keeps the number in the
 * private `rate.review_values` and the tier in `rate.reviews.value_tier`
 * (DOS/Rate#1580). The DOS-Me rating refresh reads `weightCompleteness` from
 * the stored breakdown and applies completenessWeightFactor, so the two stay
 * equal.
 */
import { getRatingCriteria, hasRatingCriteria } from './rating-criteria.js';
import type { ReviewDepth } from './review-depth.js';
import {
  REVIEW_POINT_MAX,
  REVIEW_POINT_MIN,
  REVIEW_VERDICT_MAX,
  REVIEW_VERDICT_MIN,
  comparablePoint,
  hasContent,
  isEvasiveCon,
  storedPoint,
} from './review-form.js';

/** The `value_breakdown` shape; bump when a part's rule changes. */
export const REVIEW_VALUE_VERSION = 1;

/** Each part's maximum, design 6.1; they sum to 100. */
export const REVIEW_VALUE_MAX = Object.freeze({
  completeness: 35,
  specificity: 20,
  verified: 15,
  helpful: 20,
  trust: 10,
} as const);

/** The completeness items, design 6.1; they sum to 35. */
export const REVIEW_COMPLETENESS_POINTS = Object.freeze({
  /** Every criterion of the category rated. */
  criteria: 10,
  /** A verdict. */
  verdict: 5,
  /** At least one pro and one con of the whole review. */
  prosCons: 10,
  /** Pros or cons for at least REVIEW_CRITERION_POINTS_MIN_CRITERIA criteria. */
  criterionPoints: 5,
  /** A real photo. */
  photo: 5,
} as const);

/** The criteria with their own pros or cons that earn `criterionPoints`. */
export const REVIEW_CRITERION_POINTS_MIN_CRITERIA = 2;

/** D6: a complete review weighs at most this much more (x1.25). */
export const REVIEW_COMPLETENESS_WEIGHT_LIFT = 0.25;
/** A review's rating weight never exceeds this, as in the product rating. */
export const REVIEW_RATING_WEIGHT_CAP = 3;

/** The completeness a review needs for the "Đầy đủ" tier. */
export const REVIEW_TIER_COMPLETE_MIN = 30;
/** The value score a complete review needs for the "Xuất sắc" tier. */
export const REVIEW_TIER_EXCELLENT_MIN = 70;

/**
 * Specificity points per depth. Length counts only through the depth, so
 * padding past a depth's threshold adds nothing, and `reviewDepth` leaves
 * repeats out of the length, so padding up to a threshold adds nothing
 * either.
 */
export const REVIEW_SPECIFICITY_POINTS: Readonly<Record<ReviewDepth, number>> =
  Object.freeze({
    stars_only: 0,
    platform_label: 0,
    filler: 0,
    low_effort: 5,
    specific_short: 12,
    detailed: 17,
    expert_depth: 20,
  });

// An unknown depth counts as no text. A constant, because the rules import
// check reads a quote on an export line as a module path.
const NO_TEXT: ReviewDepth = 'stars_only';

/** Depths that earn no completeness: filling the boxes is not enough (6.4). */
const SUPERFICIAL: ReadonlySet<ReviewDepth> = new Set<ReviewDepth>([
  'stars_only',
  'platform_label',
  'filler',
  'low_effort',
]);

export interface ReviewValuePoint {
  kind: 'pro' | 'con';
  /** The line's own criterion, or null for a pro or con of the whole review. */
  criterionKey: string | null;
  body: string;
  /**
   * `rate.review_points.method`: 'ai' lines are extracted from a marketplace
   * review for clustering (design 4.3) and earn nothing here.
   */
  method?: 'writer' | 'ai';
}

export interface ReviewValueInput {
  categorySlug: string | null;
  /**
   * Criteria schema version the review was written with (`rate.reviews.criteria_version`),
   * or null/undefined to validate against the category's newest criteria list.
   */
  criteriaVersion?: number | null;
  /**
   * Blocked by a gate (fake, copied, filler, excluded from the rating): the
   * value score is 0 however complete the review is (6.1).
   */
  gated: boolean;
  /**
   * Axis C, measured on all the review's text: comment, verdict and lines;
   * `reviewDepth` (`review-depth.ts`) classifies it.
   */
  depth: ReviewDepth;
  /** `rate.reviews.criteria_ratings`. */
  criteriaRatings: unknown;
  verdict: string | null;
  points: readonly ReviewValuePoint[];
  /** At least one photo of the product itself, not a stock image. */
  hasRealPhoto: boolean;
  /** A marketplace's purchase mark, later an invoice. */
  verifiedPurchase: boolean;
  /** Helpful and unhelpful votes, weighted as the review sort counts them. */
  helpfulVotes: number;
  unhelpfulVotes: number;
  /**
   * Axis D, the writer's trust from 0 to 1 (account age, review history,
   * category standing); null when unknown, which counts as 0.5.
   */
  authorTrust: number | null;
}

/** A completeness item or another step that would raise the score. */
export type ReviewValueGap =
  | 'detail'
  | 'criteria'
  | 'verdict'
  | 'pros_cons'
  | 'criterion_points'
  | 'photo'
  | 'verified';

export type ReviewValueTier = 'basic' | 'complete' | 'excellent';

/** What `rate.reviews.value_breakdown` holds; `score` is `value_score`. */
export interface ReviewValue {
  version: number;
  gated: boolean;
  score: number;
  completeness: number;
  /**
   * The completeness the rating weight reads (D6): completeness, less the
   * photo of a review without pros and cons, so a marketplace review keeps
   * its weight (6.2). The DOS-Me refresh reads this key.
   */
  weightCompleteness: number;
  specificity: number;
  verified: number;
  helpful: number;
  trust: number;
  /** The public tier (D7); null for a gated review, which shows none. */
  tier: ReviewValueTier | null;
  /** For the writer only: what would raise the score, in form order. */
  gaps: ReviewValueGap[];
}

const UNSAFE_KEYS: ReadonlySet<string> = new Set([
  '__proto__',
  'constructor',
  'prototype',
]);

const ARRAY_INDEX_RE = /^(?:0|[1-9]\d*)$/;

const round2 = (value: number): number => Math.round(value * 100) / 100;

const clamp = (value: number, min: number, max: number): number =>
  Math.min(max, Math.max(min, value));

function finiteOr(value: unknown, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback;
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
  return proto === Object.prototype || proto === null;
}

function safeOwnValue(record: unknown, key: string): unknown {
  if (!isPlainRecord(record) || UNSAFE_KEYS.has(key)) return undefined;
  try {
    return Object.hasOwn(record, key) ? record[key] : undefined;
  } catch {
    return undefined;
  }
}

function isArrayIndexKey(key: string, length: number): boolean {
  if (!ARRAY_INDEX_RE.test(key)) return false;
  const index = Number(key);
  return Number.isSafeInteger(index) && index >= 0 && index < length;
}

function appendItem<T>(list: T[], item: T): void {
  const desc = Object.create(null) as PropertyDescriptor;
  desc.value = item;
  desc.writable = true;
  desc.enumerable = true;
  desc.configurable = true;
  Object.defineProperty(list, list.length, desc);
}

function denseOwnElements(value: unknown): unknown[] {
  if (!safeIsArray(value)) return [];
  let length: number;
  try {
    length = value.length;
  } catch {
    return [];
  }
  if (!Number.isSafeInteger(length) || length <= 0) return [];
  let keys: string[];
  try {
    keys = Object.keys(value);
  } catch {
    return [];
  }
  const result: unknown[] = [];
  for (let i = 0; i < keys.length; i += 1) {
    const key = keys[i]!;
    if (!isArrayIndexKey(key, length)) continue;
    try {
      appendItem(result, value[Number(key)]);
    } catch {
      // Ignore throwing getters on individual array slots.
    }
  }
  return result;
}

/**
 * The 95% Wilson lower bound of the helpful share, at four decimals: two
 * votes out of two do not beat ninety out of a hundred. The same formula as
 * computeWilsonLowerBound in apps/web, which sorts reviews today.
 */
export function wilsonLowerBound(helpful: number, unhelpful: number): number {
  const pos = clamp(finiteOr(helpful, 0), 0, 10_000_000);
  const neg = clamp(finiteOr(unhelpful, 0), 0, 10_000_000);
  const n = pos + neg;
  if (n <= 0) return 0;
  const z = 1.96;
  const pHat = pos / n;
  const z2 = z * z;
  const radicand = Math.max(0, (pHat * (1 - pHat) + z2 / (4 * n)) / n);
  const bound = (pHat + z2 / (2 * n) - z * Math.sqrt(radicand)) / (1 + z2 / n);
  if (!Number.isFinite(bound)) return 0;
  return Number(clamp(bound, 0, 1).toFixed(4));
}

function isStar(value: unknown): boolean {
  return (
    typeof value === 'number' &&
    Number.isFinite(value) &&
    value >= 1 &&
    value <= 5
  );
}

/**
 * The words a line is scored on: comparablePoint without diacritics, so a
 * copy typed without them ("Pin dung ca ngay") is the same line. Stricter
 * than the form, which keeps "sạc" and "sắc" apart: a false merge here only
 * drops one line's credit.
 */
function scoringWords(text: string): string[] {
  return comparablePoint(text)
    .normalize('NFD')
    .replace(/\p{M}+/gu, '')
    .replace(/đ/g, 'd')
    .split(' ')
    .filter(Boolean);
}

// Words of praise that say nothing about the product ("rất tốt", "sản phẩm
// ok", "dùng ổn"), without diacritics. A line made only of them earns
// nothing (6.4).
const GENERIC_WORDS: ReadonlySet<string> = new Set([
  'a',
  'bt',
  'binh',
  'chat',
  'cuc',
  'cung',
  'dep',
  'duoc',
  'dung',
  'em',
  'good',
  'great',
  'hai',
  'hang',
  'kha',
  'ky',
  'lam',
  'long',
  'luong',
  'may',
  'minh',
  'ngon',
  'nha',
  'nhe',
  'nice',
  'ok',
  'oke',
  'on',
  'pham',
  'qua',
  'rat',
  'san',
  'sp',
  'thich',
  'thuong',
  'tot',
  'tuyet',
  'ung',
  'very',
  'voi',
  'xai',
  'xin',
  'y',
]);

interface NormalizedPoint {
  kind: 'pro' | 'con';
  criterionKey: string | null;
  body: string;
}

/**
 * A writer's line that counts: the form's length, words in it, not a dodge,
 * not praise alone. Lines extracted by AI and malformed lines count for
 * nothing.
 */
function normalizePoint(raw: unknown): NormalizedPoint | null {
  if (!isPlainRecord(raw)) return null;
  const kind = safeOwnValue(raw, 'kind');
  if (kind !== 'pro' && kind !== 'con') return null;
  if (safeOwnValue(raw, 'method') === 'ai') return null;
  const rawBody = safeOwnValue(raw, 'body');
  if (typeof rawBody !== 'string') return null;
  const rawCriterionKey = safeOwnValue(raw, 'criterionKey');
  let criterionKey: string | null;
  if (rawCriterionKey === null || rawCriterionKey === undefined) {
    criterionKey = null;
  } else if (
    typeof rawCriterionKey === 'string' &&
    !UNSAFE_KEYS.has(rawCriterionKey)
  ) {
    criterionKey = rawCriterionKey;
  } else {
    return null;
  }
  const length = [...storedPoint(rawBody)].length;
  if (length < REVIEW_POINT_MIN || length > REVIEW_POINT_MAX) return null;
  if (!hasContent(rawBody) || isEvasiveCon(rawBody)) return null;
  if (scoringWords(rawBody).every((word) => GENERIC_WORDS.has(word))) {
    return null;
  }
  return { kind, criterionKey, body: rawBody };
}

interface CompletenessParts {
  criteria: boolean;
  verdict: boolean;
  prosCons: boolean;
  criterionPoints: boolean;
  photo: boolean;
}

function completenessParts(input: Record<string, unknown>): CompletenessParts {
  // A category without its own list has no criteria to complete: never the
  // smartphone fallback of getRatingCriteria.
  const rawCategorySlug = safeOwnValue(input, 'categorySlug');
  const categorySlug =
    typeof rawCategorySlug === 'string' && !UNSAFE_KEYS.has(rawCategorySlug)
      ? rawCategorySlug
      : null;
  const rawCriteriaVersion = safeOwnValue(input, 'criteriaVersion');
  const criteriaVersion =
    typeof rawCriteriaVersion === 'number' &&
    Number.isInteger(rawCriteriaVersion) &&
    rawCriteriaVersion > 0
      ? rawCriteriaVersion
      : undefined;
  const criteria =
    categorySlug !== null && hasRatingCriteria(categorySlug)
      ? getRatingCriteria(categorySlug, criteriaVersion)
      : [];
  const keys = new Set<string>(criteria.map((criterion) => criterion.key));
  const rawVerdict = safeOwnValue(input, 'verdict');
  const verdict = typeof rawVerdict === 'string' ? rawVerdict : '';
  // Each line counts once, wherever it is repeated: the same words as a pro
  // and a con, twice in a list, again under a criterion, or with other
  // diacritics, case, punctuation or spacing.
  const seen = new Set<string>();
  let pro = false;
  let con = false;
  const criteriaWithLines = new Set<string>();
  // Lines of the whole review first, so a criterion line copied from one is
  // the one dropped.
  const generalPoints: NormalizedPoint[] = [];
  const criterionPointsList: NormalizedPoint[] = [];
  for (const rawPoint of denseOwnElements(safeOwnValue(input, 'points'))) {
    const point = normalizePoint(rawPoint);
    if (!point) continue;
    if (point.criterionKey === null) {
      appendItem(generalPoints, point);
    } else {
      appendItem(criterionPointsList, point);
    }
  }
  const ordered = [...generalPoints, ...criterionPointsList];
  for (const point of ordered) {
    const compared = scoringWords(point.body).join('');
    if (seen.has(compared)) continue;
    seen.add(compared);
    if (point.criterionKey === null) {
      if (point.kind === 'pro') pro = true;
      else con = true;
    } else if (keys.has(point.criterionKey)) {
      criteriaWithLines.add(point.criterionKey);
    }
  }
  const criteriaRatings = safeOwnValue(input, 'criteriaRatings');
  const verdictLength = [...storedPoint(verdict)].length;
  return {
    criteria:
      criteria.length > 0 &&
      isPlainRecord(criteriaRatings) &&
      criteria.every((criterion) =>
        isStar(safeOwnValue(criteriaRatings, criterion.key))
      ),
    // The form's verdict, and not one of the lines again.
    verdict:
      verdictLength >= REVIEW_VERDICT_MIN &&
      verdictLength <= REVIEW_VERDICT_MAX &&
      hasContent(verdict) &&
      !seen.has(scoringWords(verdict).join('')),
    prosCons: pro && con,
    criterionPoints:
      criteriaWithLines.size >= REVIEW_CRITERION_POINTS_MIN_CRITERIA,
    photo: safeOwnValue(input, 'hasRealPhoto') === true,
  };
}

// A malformed input reads as an empty review. A function of its own, because
// the rules import check reads a quote on an export line as a module path.
function asInput(raw: unknown): Record<string, unknown> {
  return isPlainRecord(raw) ? raw : {};
}

function resolveDepth(raw: unknown): ReviewDepth {
  return typeof raw === 'string' &&
    !UNSAFE_KEYS.has(raw) &&
    Object.hasOwn(REVIEW_SPECIFICITY_POINTS, raw)
    ? (raw as ReviewDepth)
    : NO_TEXT;
}

/**
 * The value score of one review and its parts (design 6.1). A gated review
 * scores 0. Completeness counts only when the text is more than superficial,
 * each pro or con line counts once however often or however it is retyped,
 * and length counts only through the depth.
 */
export function reviewValue(raw: ReviewValueInput): ReviewValue {
  const input = asInput(raw);
  if (safeOwnValue(input, 'gated') === true) {
    return {
      version: REVIEW_VALUE_VERSION,
      gated: true,
      score: 0,
      completeness: 0,
      weightCompleteness: 0,
      specificity: 0,
      verified: 0,
      helpful: 0,
      trust: 0,
      tier: null,
      gaps: [],
    };
  }
  const depth = resolveDepth(safeOwnValue(input, 'depth'));
  const parts = completenessParts(input);
  const superficial = SUPERFICIAL.has(depth);
  const P = REVIEW_COMPLETENESS_POINTS;
  const completeness = superficial
    ? 0
    : (parts.criteria ? P.criteria : 0) +
      (parts.verdict ? P.verdict : 0) +
      (parts.prosCons ? P.prosCons : 0) +
      (parts.criterionPoints ? P.criterionPoints : 0) +
      (parts.photo ? P.photo : 0);
  const weightCompleteness =
    completeness -
    (parts.photo && !parts.prosCons && completeness ? P.photo : 0);
  const specificity = REVIEW_SPECIFICITY_POINTS[depth];
  const verified =
    safeOwnValue(input, 'verifiedPurchase') === true
      ? REVIEW_VALUE_MAX.verified
      : 0;
  const helpful = round2(
    REVIEW_VALUE_MAX.helpful *
      wilsonLowerBound(
        safeOwnValue(input, 'helpfulVotes') as number,
        safeOwnValue(input, 'unhelpfulVotes') as number
      )
  );
  const trust = round2(
    REVIEW_VALUE_MAX.trust *
      clamp(finiteOr(safeOwnValue(input, 'authorTrust'), 0.5), 0, 1)
  );

  const gaps: ReviewValueGap[] = [];
  if (superficial) appendItem(gaps, 'detail');
  if (!parts.criteria) appendItem(gaps, 'criteria');
  if (!parts.verdict) appendItem(gaps, 'verdict');
  if (!parts.prosCons) appendItem(gaps, 'pros_cons');
  if (!parts.criterionPoints) appendItem(gaps, 'criterion_points');
  if (!parts.photo) appendItem(gaps, 'photo');
  if (!verified) appendItem(gaps, 'verified');

  const score = round2(
    clamp(completeness + specificity + verified + helpful + trust, 0, 100)
  );
  const tier: ReviewValueTier =
    completeness < REVIEW_TIER_COMPLETE_MIN
      ? 'basic'
      : score >= REVIEW_TIER_EXCELLENT_MIN
        ? 'excellent'
        : 'complete';
  return {
    version: REVIEW_VALUE_VERSION,
    gated: false,
    score,
    completeness,
    weightCompleteness,
    specificity,
    verified,
    helpful,
    trust,
    tier,
    gaps,
  };
}

/**
 * D6: the rating weight factor of a review's `weightCompleteness`, from 1
 * (nothing) to 1.25 (everything), at four decimals. A number outside 0 to
 * 35 counts as its nearest bound; anything else, a numeric string included,
 * as 0, so a review the job has not scored yet keeps its weight. Read the
 * stored value as a number (jsonb `->`, not `->>`).
 */
export function completenessWeightFactor(completeness: unknown): number {
  const c = clamp(finiteOr(completeness, 0), 0, REVIEW_VALUE_MAX.completeness);
  return Number(
    (
      1 +
      (REVIEW_COMPLETENESS_WEIGHT_LIFT * c) / REVIEW_VALUE_MAX.completeness
    ).toFixed(4)
  );
}

function isPositiveNumber(value: unknown): value is number {
  return typeof value === 'number' && !Number.isNaN(value) && value > 0;
}

/**
 * A review's weight in the product rating: the stored helpfulness weight
 * times the factor of its weightCompleteness, capped at
 * REVIEW_RATING_WEIGHT_CAP (6.2).
 */
export function reviewRatingWeight(
  helpfulnessWeight: number,
  weightCompleteness: unknown
): number {
  if (!isPositiveNumber(helpfulnessWeight)) return 0;
  return Math.min(
    REVIEW_RATING_WEIGHT_CAP,
    helpfulnessWeight * completenessWeightFactor(weightCompleteness)
  );
}
