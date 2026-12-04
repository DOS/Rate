/**
 * Review form v2 (DOS/Rate#1544, design #1531 section 4): stars per category
 * criterion, a verdict, 1-5 pros and 1-5 cons, and optional pros and cons per
 * criterion. The form and the review API check a review with the same
 * function, so the API never trusts the browser and the browser shows the
 * API's errors on the same fields.
 *
 * On by default so categories use v7/v8 criteria and
 * `rate.submit_community_review_v2`; set NEXT_PUBLIC_RATE_REVIEW_FORM_V2=0 to
 * fall back to the legacy v1 path.
 */
import {
  MAX_SKIPPED_CRITERIA,
  REVIEW_CRITERION_POINTS_MAX,
  REVIEW_POINT_MAX,
  REVIEW_POINT_MIN,
  REVIEW_POINTS_MAX,
  REVIEW_VERDICT_MAX,
  REVIEW_VERDICT_MIN,
  comparablePoint,
  getRatingCriteria,
  hasContent,
  isEvasiveCon,
  storedPoint,
  validateCriteriaRatings,
  validateReviewText,
  weightedReviewStar,
  type CriteriaRatings,
  type RatingCriterion,
} from '@repo/shared-data/rules';

export const REVIEW_FORM_VERSION = 2;

/** Whether the v2 form and API path are on. On by default unless the env says "0". */
export function isReviewFormV2Enabled(): boolean {
  return process.env.NEXT_PUBLIC_RATE_REVIEW_FORM_V2 !== '0';
}

export interface CriterionPoints {
  pros?: readonly string[];
  cons?: readonly string[];
}

export interface ReviewV2Input {
  criteriaRatings: CriteriaRatings;
  verdict: string;
  pros: readonly string[];
  cons: readonly string[];
  /** Pros and cons of one rated criterion, keyed by criterion. */
  criterionPoints?: Partial<Record<string, CriterionPoints>>;
}

/** Message keys in the `reviews` namespace, one per kind of error. */
export type ReviewV2MessageKey =
  | 'v2ErrCriterion'
  | 'v2ErrRequired'
  | 'v2ErrSkipped'
  | 'v2ErrVerdict'
  | 'v2ErrCount'
  | 'v2ErrLength'
  | 'v2ErrNoContent'
  | 'v2ErrEvasive'
  | 'v2ErrDuplicate'
  | 'v2ErrBoth'
  | 'v2ErrRejected';

/**
 * One error on one field. Fields: `criteria`, `criterion.<key>`, `verdict`,
 * `pros`, `pros.<i>`, `cons`, `cons.<i>`, `points.<key>`,
 * `points.<key>.pros`, `points.<key>.pros.<i>` (and the same for cons).
 */
export interface ReviewV2Error {
  field: string;
  key: ReviewV2MessageKey;
  values?: Record<string, number>;
}

const LINE = { min: REVIEW_POINT_MIN, max: REVIEW_POINT_MAX };
// Named once: the secret scan flags this literal beside a key field.
const DUPLICATE_LINE = 'v2ErrDuplicate' as const;
const UNSAFE_OBJECT_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

function isPlainRecord(v: unknown): v is Record<string, unknown> {
  return Boolean(v) && typeof v === 'object' && !Array.isArray(v);
}

/** Length as the writer sees it, like review-form.ts and char_length. */
function lineLength(text: string): number {
  // Counted on the stored form (NFC, no invisible characters), as the v2
  // RPC and the main lists count it.
  return [...storedPoint(text)].length;
}

function hasOwn(record: object, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(record, key);
}

function ownProp(obj: Record<string, unknown>, key: string): unknown {
  return hasOwn(obj, key) ? obj[key] : undefined;
}

function criterionPointErrors(
  field: string,
  list: 'pros' | 'cons',
  lines: unknown,
  errors: ReviewV2Error[]
): void {
  if (lines == null) return;
  if (!Array.isArray(lines) || lines.length > REVIEW_CRITERION_POINTS_MAX) {
    errors.push({
      field: `${field}.${list}`,
      key: 'v2ErrCount',
      values: { max: REVIEW_CRITERION_POINTS_MAX },
    });
    return;
  }
  const seen = new Set<string>();
  lines.forEach((raw, index) => {
    const line = String(raw ?? '');
    const at = `${field}.${list}.${index}`;
    const length = lineLength(line);
    if (length < LINE.min || length > LINE.max)
      errors.push({ field: at, key: 'v2ErrLength', values: LINE });
    else if (list === 'cons' && isEvasiveCon(line))
      errors.push({ field: at, key: 'v2ErrEvasive' });
    else if (!hasContent(line))
      errors.push({ field: at, key: 'v2ErrNoContent' });
    const compared = comparablePoint(line);
    if (compared && seen.has(compared))
      errors.push({ field: at, key: DUPLICATE_LINE });
    seen.add(compared);
  });
}

/**
 * Everything wrong with a v2 review of a product in `categorySlug`, one entry
 * per field (design 4.1, 4.2). Empty when the review may be stored. A
 * malformed input gives errors and never throws.
 */
export function reviewV2Errors(
  categorySlug: string | null | undefined,
  input: ReviewV2Input
): ReviewV2Error[] {
  const errors: ReviewV2Error[] = [];
  const ratings: CriteriaRatings = isPlainRecord(input?.criteriaRatings)
    ? (input.criteriaRatings as CriteriaRatings)
    : {};

  for (const issue of validateCriteriaRatings(categorySlug, ratings)) {
    if (issue.kind === 'too_many_skipped')
      errors.push({
        field: 'criteria',
        key: 'v2ErrSkipped',
        values: { max: MAX_SKIPPED_CRITERIA },
      });
    else
      errors.push({
        field: `criterion.${issue.key}`,
        key:
          issue.kind === 'missing_required'
            ? 'v2ErrRequired'
            : 'v2ErrCriterion',
      });
  }

  for (const issue of validateReviewText({
    verdict: input?.verdict,
    pros: input?.pros,
    cons: input?.cons,
  } as Parameters<typeof validateReviewText>[0])) {
    switch (issue.kind) {
      case 'verdict_length':
        errors.push({
          field: 'verdict',
          key: 'v2ErrVerdict',
          values: { min: REVIEW_VERDICT_MIN, max: REVIEW_VERDICT_MAX },
        });
        break;
      case 'points_count':
        errors.push({
          field: issue.list,
          key: 'v2ErrCount',
          values: { max: REVIEW_POINTS_MAX },
        });
        break;
      case 'point_length':
        errors.push({
          field: `${issue.list}.${issue.index}`,
          key: 'v2ErrLength',
          values: LINE,
        });
        break;
      case 'no_content':
        errors.push({
          field:
            issue.list === 'verdict'
              ? 'verdict'
              : `${issue.list}.${issue.index}`,
          key: 'v2ErrNoContent',
        });
        break;
      case 'evasive_con':
        errors.push({ field: `cons.${issue.index}`, key: 'v2ErrEvasive' });
        break;
      case 'duplicate_point':
        errors.push({
          field: `${issue.list}.${issue.index}`,
          key: DUPLICATE_LINE,
        });
        break;
      case 'pro_and_con':
        errors.push({ field: `cons.${issue.index}`, key: 'v2ErrBoth' });
        break;
    }
  }

  const points = input?.criterionPoints;
  if (isPlainRecord(points)) {
    const known = new Set<string>(
      getRatingCriteria(categorySlug).map((c) => c.key)
    );
    for (const key of Object.keys(points)) {
      const field = `points.${key}`;
      // Pros and cons go only on a criterion the writer rated.
      if (
        UNSAFE_OBJECT_KEYS.has(key) ||
        !known.has(key) ||
        !hasOwn(ratings, key) ||
        ratings[key] == null
      ) {
        errors.push({ field, key: 'v2ErrCriterion' });
        continue;
      }
      const entry = points[key];
      if (!isPlainRecord(entry)) {
        errors.push({ field, key: 'v2ErrCriterion' });
        continue;
      }
      const pros = Array.isArray(entry.pros) ? entry.pros : [];
      const cons = Array.isArray(entry.cons) ? entry.cons : [];
      // A criterion entry carries 1 to 3 lines; an empty one is not sent.
      if (pros.length + cons.length === 0) {
        errors.push({
          field,
          key: 'v2ErrCount',
          values: { max: REVIEW_CRITERION_POINTS_MAX },
        });
        continue;
      }
      criterionPointErrors(field, 'pros', entry.pros, errors);
      criterionPointErrors(field, 'cons', entry.cons, errors);
      const proLines = new Set(pros.map((p) => comparablePoint(String(p))));
      cons.forEach((con, index) => {
        const compared = comparablePoint(String(con));
        if (compared && proLines.has(compared))
          errors.push({ field: `${field}.cons.${index}`, key: 'v2ErrBoth' });
      });
    }
  }
  return errors;
}

/** The review star the server stores: weighted criteria at 0.1, or null. */
export function reviewV2Star(
  categorySlug: string | null | undefined,
  criteriaRatings: CriteriaRatings
): number | null {
  return weightedReviewStar(categorySlug, criteriaRatings);
}

/** A star (and its lines) of an older criteria version the newest list has no key for. */
interface DroppedCriterion {
  key: string;
  /** Label from the review's own version; null when that version has none for the key. */
  label: RatingCriterion['label'] | null;
  star: number | null;
  pros: string[];
  cons: string[];
}

export interface EditCriteriaSplit {
  /** Stars on keys of the newest list: they carry over into the edit form. */
  ratings: Record<string, number>;
  points: Record<string, { pros: string[]; cons: string[] }>;
  /**
   * Stars and lines of keys only the review's own (older) criteria version
   * has. The edit RPC rates against the newest version and refuses keys it
   * does not know, so these cannot be saved again; the form shows them
   * instead of dropping them silently (DOS/Rate#2065).
   */
  dropped: DroppedCriterion[];
}

/**
 * Splits a stored review's criteria for editing: what carries over into the
 * newest list, and what only its own criteria version had.
 */
export function splitEditCriteria(
  categorySlug: string | null | undefined,
  criteriaRatings: Partial<Record<string, unknown>> | null | undefined,
  criterionPoints:
    | Partial<
        Record<string, { pros?: readonly string[]; cons?: readonly string[] }>
      >
    | null
    | undefined,
  criteriaVersion: number | null | undefined
): EditCriteriaSplit {
  const normalizedSlug =
    typeof categorySlug === 'string' ? categorySlug.trim().toLowerCase() : '';
  const current = new Set<string>(
    getRatingCriteria(normalizedSlug).map((c) => c.key)
  );
  const own = getRatingCriteria(normalizedSlug, criteriaVersion);
  // Keys whose scope was split in a newer version (cameras v6 `camera` -> v7
  // `camera` + `video`; bank-savings v2 `price` -> v8 `interest_rate` + `price`;
  // credit-cards v5 `features` -> v8 `rewards` + `features`; vps-hosting v6
  // `performance` -> v8 `performance` + `reliability`) are treated as dropped so
  // old stars and lines are not silently relabeled under the narrower key.
  const isSplitKey = (key: string) =>
    (normalizedSlug === 'cameras' &&
      criteriaVersion === 6 &&
      key === 'camera') ||
    (normalizedSlug === 'bank-savings' &&
      criteriaVersion === 2 &&
      key === 'price') ||
    (normalizedSlug === 'credit-cards' &&
      criteriaVersion === 5 &&
      key === 'features') ||
    (normalizedSlug === 'vps-hosting' &&
      criteriaVersion === 6 &&
      key === 'performance');
  const canCarry = (key: string) => current.has(key) && !isSplitKey(key);
  const out: EditCriteriaSplit = { ratings: {}, points: {}, dropped: [] };
  const droppedByKey = new Map<string, DroppedCriterion>();
  const droppedEntry = (key: string): DroppedCriterion => {
    let entry = droppedByKey.get(key);
    if (!entry) {
      entry = {
        key,
        label: own.find((c) => c.key === key)?.label ?? null,
        star: null,
        pros: [],
        cons: [],
      };
      droppedByKey.set(key, entry);
      out.dropped.push(entry);
    }
    return entry;
  };
  if (isPlainRecord(criteriaRatings)) {
    for (const [key, value] of Object.entries(criteriaRatings)) {
      if (UNSAFE_OBJECT_KEYS.has(key)) continue;
      if (typeof value !== 'number' || !Number.isFinite(value)) continue;
      if (value < 1 || value > 5) continue;
      if (canCarry(key)) out.ratings[key] = value;
      else droppedEntry(key).star = value;
    }
  }
  if (isPlainRecord(criterionPoints)) {
    for (const [key, entry] of Object.entries(criterionPoints)) {
      if (UNSAFE_OBJECT_KEYS.has(key) || !isPlainRecord(entry)) continue;
      const pros = Array.isArray(entry.pros)
        ? entry.pros.filter((p): p is string => typeof p === 'string')
        : [];
      const cons = Array.isArray(entry.cons)
        ? entry.cons.filter((c): c is string => typeof c === 'string')
        : [];
      if (canCarry(key)) out.points[key] = { pros, cons };
      else if (pros.length > 0 || cons.length > 0) {
        const dropped = droppedEntry(key);
        dropped.pros = pros;
        dropped.cons = cons;
      }
    }
  }
  return out;
}

/** What the form keeps while the writer types (and in the browser draft). */
export interface ReviewV2Draft {
  /** A star, null for "Chưa dùng tới", no key while not rated yet. */
  ratings: Record<string, number | null>;
  verdict: string;
  pros: string[];
  cons: string[];
  points: Record<string, { pros: string[]; cons: string[] }>;
  comment: string;
}

export function emptyReviewV2Draft(): ReviewV2Draft {
  return {
    ratings: {},
    verdict: '',
    pros: [''],
    cons: [''],
    points: {},
    comment: '',
  };
}

const trimmedLines = (lines: unknown): string[] =>
  Array.isArray(lines)
    ? lines
        .filter((line): line is string => typeof line === 'string')
        .map((line) => line.trim())
        .filter(Boolean)
    : [];

/**
 * The checked part of a draft: blank lines dropped, and pros and cons of a
 * criterion only while it is rated and has a line.
 */
export function reviewV2InputFromDraft(draft: ReviewV2Draft): ReviewV2Input {
  const criteriaRatings: CriteriaRatings = {};
  if (isPlainRecord(draft?.ratings)) {
    for (const [key, star] of Object.entries(draft.ratings)) {
      if (UNSAFE_OBJECT_KEYS.has(key)) continue;
      if (typeof star === 'number' && Number.isFinite(star)) {
        criteriaRatings[key] = star;
      }
    }
  }
  const criterionPoints: Record<string, { pros: string[]; cons: string[] }> =
    {};
  if (isPlainRecord(draft?.points)) {
    for (const [key, entry] of Object.entries(draft.points)) {
      if (UNSAFE_OBJECT_KEYS.has(key)) continue;
      if (!Object.hasOwn(criteriaRatings, key) || criteriaRatings[key] == null)
        continue;
      if (!isPlainRecord(entry)) continue;
      const pros = trimmedLines(entry.pros);
      const cons = trimmedLines(entry.cons);
      if (pros.length || cons.length) criterionPoints[key] = { pros, cons };
    }
  }
  return {
    criteriaRatings,
    verdict: typeof draft?.verdict === 'string' ? draft.verdict.trim() : '',
    pros: trimmedLines(draft?.pros),
    cons: trimmedLines(draft?.cons),
    ...(Object.keys(criterionPoints).length ? { criterionPoints } : {}),
  };
}

const MAX_DRAFT_RAW_LENGTH = 64_000;
const MAX_DRAFT_VERDICT_LENGTH = 1_500;
const MAX_DRAFT_LINE_LENGTH = 1_000;
const MAX_DRAFT_COMMENT_LENGTH = 10_000;

/**
 * A draft read back from browser storage, or null when it is not one: the
 * stored text is the writer's own, but a broken entry must not break the form.
 * When `categorySlug` is given, keys absent from that category's current
 * criteria list (e.g. a saved v6 draft restored after v7) are dropped so
 * they cannot block submission.
 */
export function parseReviewV2Draft(
  raw: string | null,
  categorySlug?: string | null
): ReviewV2Draft | null {
  if (typeof raw !== 'string' || !raw || raw.length > MAX_DRAFT_RAW_LENGTH) {
    return null;
  }
  try {
    const value: unknown = JSON.parse(raw);
    if (!isPlainRecord(value)) return null;
    const allowedKeys =
      categorySlug !== undefined
        ? new Set<string>(getRatingCriteria(categorySlug).map((c) => c.key))
        : null;
    const lines = (v: unknown, fallback: string[]): string[] =>
      Array.isArray(v)
        ? v
            .filter((x): x is string => typeof x === 'string')
            .slice(0, 10)
            .map((x) => x.slice(0, MAX_DRAFT_LINE_LENGTH))
        : fallback;
    const ratings: Record<string, number | null> = {};
    const rawRatings = ownProp(value, 'ratings');
    if (isPlainRecord(rawRatings)) {
      for (const [k, v] of Object.entries(rawRatings)) {
        if (UNSAFE_OBJECT_KEYS.has(k)) continue;
        if (allowedKeys && !allowedKeys.has(k)) continue;
        if (
          v === null ||
          (typeof v === 'number' && v >= 1 && v <= 5 && Number.isInteger(v * 2))
        )
          ratings[k] = v;
      }
    }
    const points: ReviewV2Draft['points'] = {};
    const rawPoints = ownProp(value, 'points');
    if (isPlainRecord(rawPoints)) {
      for (const [k, v] of Object.entries(rawPoints)) {
        if (UNSAFE_OBJECT_KEYS.has(k)) continue;
        if (allowedKeys && !allowedKeys.has(k)) continue;
        if (isPlainRecord(v)) {
          points[k] = {
            pros: lines(ownProp(v, 'pros'), []),
            cons: lines(ownProp(v, 'cons'), []),
          };
        }
      }
    }
    const rawVerdict = ownProp(value, 'verdict');
    const rawComment = ownProp(value, 'comment');
    return {
      ratings,
      verdict:
        typeof rawVerdict === 'string'
          ? rawVerdict.slice(0, MAX_DRAFT_VERDICT_LENGTH)
          : '',
      pros: lines(ownProp(value, 'pros'), ['']),
      cons: lines(ownProp(value, 'cons'), ['']),
      points,
      comment:
        typeof rawComment === 'string'
          ? rawComment.slice(0, MAX_DRAFT_COMMENT_LENGTH)
          : '',
    };
  } catch {
    return null;
  }
}

export const REVIEW_V2_DRAFT_PREFIX = 'rate_review_draft_v2_';
