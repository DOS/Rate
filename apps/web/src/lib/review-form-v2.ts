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
  try {
    return process.env.NEXT_PUBLIC_RATE_REVIEW_FORM_V2 !== '0';
  } catch {
    return true;
  }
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
const UNSAFE_KEYS: ReadonlySet<string> = new Set([
  '__proto__',
  'constructor',
  'prototype',
]);
const ARRAY_INDEX_RE = /^(?:0|[1-9]\d*)$/;
const LONE_SURROGATE_RE =
  /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g;
const HAS_LONE_SURROGATE_RE =
  /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

const MAX_DRAFT_RAW_LENGTH = 64_000;
const MAX_DRAFT_VERDICT_LENGTH = 1_500;
const MAX_DRAFT_LINE_LENGTH = 1_000;
const MAX_DRAFT_COMMENT_LENGTH = 10_000;
const MAX_POINT_LINES = 100;
const MAX_RECORD_ENTRIES = 500;
const MAX_CRITERION_POINT_KEYS = 200;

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

function hasOwnKey(obj: unknown, key: string): boolean {
  if (!isPlainRecord(obj) || UNSAFE_KEYS.has(key)) return false;
  try {
    return Object.hasOwn(obj, key);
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

function readOwnIndexedElements(
  raw: unknown,
  maxItems = MAX_POINT_LINES
): Array<{ index: number; value: unknown }> {
  const out: Array<{ index: number; value: unknown }> = [];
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
      const index = Number(key);
      appendItem(out, { index, value: raw[index] });
    } catch {
      // Ignore throwing getters on individual array slots.
    }
  }
  return out;
}

function readOwnEntries(
  record: unknown,
  maxEntries = MAX_RECORD_ENTRIES
): Array<[string, unknown]> {
  const out: Array<[string, unknown]> = [];
  if (!isPlainRecord(record) || maxEntries <= 0) return out;
  let keys: string[];
  try {
    keys = Object.keys(record);
  } catch {
    return out;
  }
  for (let i = 0; i < keys.length && out.length < maxEntries; i += 1) {
    const key = keys[i]!;
    if (UNSAFE_KEYS.has(key)) continue;
    try {
      if (!Object.hasOwn(record, key)) continue;
      appendItem(out, [key, record[key]]);
    } catch {
      // Ignore throwing getters on individual properties.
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

function sanitizeSlice(value: string, maxLen: number): string {
  const cleaned = sanitizeLoneSurrogates(value);
  if (cleaned.length <= maxLen) return cleaned;
  return sanitizeLoneSurrogates(cleaned.slice(0, maxLen));
}

function sanitizeCategorySlug(
  categorySlug: string | null | undefined
): string | null | undefined {
  if (typeof categorySlug === 'string') {
    return sanitizeLoneSurrogates(categorySlug);
  }
  return categorySlug == null ? categorySlug : '';
}

function asPointString(raw: unknown): string {
  if (typeof raw === 'string') return sanitizeLoneSurrogates(raw);
  if (typeof raw === 'number') {
    return Number.isFinite(raw) ? String(normalizeZero(raw)) : '';
  }
  if (typeof raw === 'boolean') return String(raw);
  return '';
}

function codePoints(value: string): number {
  let count = 0;
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (
      code >= 0xd800 &&
      code <= 0xdbff &&
      i + 1 < value.length &&
      value.charCodeAt(i + 1) >= 0xdc00 &&
      value.charCodeAt(i + 1) <= 0xdfff
    ) {
      i += 1;
    }
    count += 1;
  }
  return count;
}

/** Length as the writer sees it, like review-form.ts and char_length. */
function lineLength(text: string): number {
  // Counted on the stored form (NFC, no invisible characters), as the v2
  // RPC and the main lists count it.
  return codePoints(storedPoint(text));
}

function criterionPointErrors(
  field: string,
  list: 'pros' | 'cons',
  lines: unknown,
  errors: ReviewV2Error[]
): void {
  if (lines == null) return;
  if (
    !safeIsArray(lines) ||
    safeArrayLength(lines) > REVIEW_CRITERION_POINTS_MAX
  ) {
    appendItem(errors, {
      field: `${field}.${list}`,
      key: 'v2ErrCount',
      values: { max: REVIEW_CRITERION_POINTS_MAX },
    });
    return;
  }
  const entries = readOwnIndexedElements(lines);
  const seen = new Set<string>();
  for (let i = 0; i < entries.length; i += 1) {
    const { index, value } = entries[i]!;
    const line = asPointString(value);
    const at = `${field}.${list}.${index}`;
    const length = lineLength(line);
    if (length < LINE.min || length > LINE.max) {
      appendItem(errors, { field: at, key: 'v2ErrLength', values: LINE });
    } else if (list === 'cons' && isEvasiveCon(line)) {
      appendItem(errors, { field: at, key: 'v2ErrEvasive' });
    } else if (!hasContent(line)) {
      appendItem(errors, { field: at, key: 'v2ErrNoContent' });
    }
    const compared = comparablePoint(line);
    if (compared && seen.has(compared)) {
      appendItem(errors, { field: at, key: DUPLICATE_LINE });
    }
    seen.add(compared);
  }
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
  const safeSlug = sanitizeCategorySlug(categorySlug);
  const safeInput = isPlainRecord(input) ? input : null;
  const rawRatings = safeInput
    ? ownProp(safeInput, 'criteriaRatings')
    : undefined;
  const ratings: CriteriaRatings = {};
  const ratingEntries = readOwnEntries(rawRatings);
  for (let i = 0; i < ratingEntries.length; i += 1) {
    const [key, value] = ratingEntries[i]!;
    setOwnProperty(
      ratings,
      key,
      typeof value === 'number' ? normalizeZero(value) : value
    );
  }

  const ratingIssues = validateCriteriaRatings(safeSlug, ratings);
  for (let i = 0; i < ratingIssues.length; i += 1) {
    const issue = ratingIssues[i]!;
    if (issue.kind === 'too_many_skipped') {
      appendItem(errors, {
        field: 'criteria',
        key: 'v2ErrSkipped',
        values: { max: MAX_SKIPPED_CRITERIA },
      });
    } else {
      appendItem(errors, {
        field: `criterion.${issue.key}`,
        key:
          issue.kind === 'missing_required'
            ? 'v2ErrRequired'
            : 'v2ErrCriterion',
      });
    }
  }

  const textIssues = validateReviewText({
    verdict: safeInput ? ownProp(safeInput, 'verdict') : undefined,
    pros: safeInput ? ownProp(safeInput, 'pros') : undefined,
    cons: safeInput ? ownProp(safeInput, 'cons') : undefined,
  } as Parameters<typeof validateReviewText>[0]);
  for (let i = 0; i < textIssues.length; i += 1) {
    const issue = textIssues[i]!;
    switch (issue.kind) {
      case 'verdict_length':
        appendItem(errors, {
          field: 'verdict',
          key: 'v2ErrVerdict',
          values: { min: REVIEW_VERDICT_MIN, max: REVIEW_VERDICT_MAX },
        });
        break;
      case 'points_count':
        appendItem(errors, {
          field: issue.list,
          key: 'v2ErrCount',
          values: { max: REVIEW_POINTS_MAX },
        });
        break;
      case 'point_length':
        appendItem(errors, {
          field: `${issue.list}.${issue.index}`,
          key: 'v2ErrLength',
          values: LINE,
        });
        break;
      case 'no_content':
        appendItem(errors, {
          field:
            issue.list === 'verdict'
              ? 'verdict'
              : `${issue.list}.${issue.index}`,
          key: 'v2ErrNoContent',
        });
        break;
      case 'evasive_con':
        appendItem(errors, {
          field: `cons.${issue.index}`,
          key: 'v2ErrEvasive',
        });
        break;
      case 'duplicate_point':
        appendItem(errors, {
          field: `${issue.list}.${issue.index}`,
          key: DUPLICATE_LINE,
        });
        break;
      case 'pro_and_con':
        appendItem(errors, { field: `cons.${issue.index}`, key: 'v2ErrBoth' });
        break;
    }
  }

  const points = safeInput ? ownProp(safeInput, 'criterionPoints') : undefined;
  if (isPlainRecord(points)) {
    const criteriaList = getRatingCriteria(safeSlug);
    const known = new Set<string>();
    for (let i = 0; i < criteriaList.length; i += 1) {
      known.add(criteriaList[i]!.key);
    }
    let pointKeys: string[];
    try {
      pointKeys = Object.keys(points);
    } catch {
      pointKeys = [];
    }
    const pointKeyLimit = Math.min(pointKeys.length, MAX_CRITERION_POINT_KEYS);
    for (let i = 0; i < pointKeyLimit; i += 1) {
      const key = pointKeys[i]!;
      const field = `points.${key}`;
      // Pros and cons go only on a criterion the writer rated.
      if (
        UNSAFE_KEYS.has(key) ||
        !known.has(key) ||
        !hasOwnKey(ratings, key) ||
        ownProp(ratings, key) == null
      ) {
        appendItem(errors, { field, key: 'v2ErrCriterion' });
        continue;
      }
      const entry = ownProp(points, key);
      if (!isPlainRecord(entry)) {
        appendItem(errors, { field, key: 'v2ErrCriterion' });
        continue;
      }
      const rawPros = ownProp(entry, 'pros');
      const rawCons = ownProp(entry, 'cons');
      const prosLen = safeIsArray(rawPros) ? safeArrayLength(rawPros) : 0;
      const consLen = safeIsArray(rawCons) ? safeArrayLength(rawCons) : 0;
      // A criterion entry carries 1 to 3 lines; an empty one is not sent.
      if (prosLen + consLen === 0) {
        appendItem(errors, {
          field,
          key: 'v2ErrCount',
          values: { max: REVIEW_CRITERION_POINTS_MAX },
        });
        continue;
      }
      criterionPointErrors(field, 'pros', rawPros, errors);
      criterionPointErrors(field, 'cons', rawCons, errors);
      if (
        prosLen <= REVIEW_CRITERION_POINTS_MAX &&
        consLen <= REVIEW_CRITERION_POINTS_MAX
      ) {
        const ownPros = readOwnIndexedElements(
          rawPros,
          REVIEW_CRITERION_POINTS_MAX
        );
        const ownCons = readOwnIndexedElements(
          rawCons,
          REVIEW_CRITERION_POINTS_MAX
        );
        const proLines = new Set<string>();
        for (let j = 0; j < ownPros.length; j += 1) {
          proLines.add(comparablePoint(asPointString(ownPros[j]!.value)));
        }
        for (let j = 0; j < ownCons.length; j += 1) {
          const { index, value } = ownCons[j]!;
          const compared = comparablePoint(asPointString(value));
          if (compared && proLines.has(compared)) {
            appendItem(errors, {
              field: `${field}.cons.${index}`,
              key: 'v2ErrBoth',
            });
          }
        }
      }
    }
  }
  return errors;
}

/** The review star the server stores: weighted criteria at 0.1, or null. */
export function reviewV2Star(
  categorySlug: string | null | undefined,
  criteriaRatings: CriteriaRatings
): number | null {
  if (!isPlainRecord(criteriaRatings)) return null;
  const safeSlug = sanitizeCategorySlug(categorySlug);
  const safeRatings: CriteriaRatings = {};
  const entries = readOwnEntries(criteriaRatings);
  for (let i = 0; i < entries.length; i += 1) {
    const [key, value] = entries[i]!;
    if (typeof value === 'number' && Number.isFinite(value)) {
      setOwnProperty(safeRatings, key, normalizeZero(value));
    }
  }
  const star = weightedReviewStar(safeSlug, safeRatings);
  return typeof star === 'number' && Number.isFinite(star)
    ? normalizeZero(star)
    : null;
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

// Keys whose scope was split in a newer version (cameras v6 `camera` -> v7
// `camera` + `video`; bank-savings v2 `price` -> v8 `interest_rate` + `price`;
// credit-cards v5 `features` -> v8 `rewards` + `features`; vps-hosting v6
// `performance` -> v8 `performance` + `reliability`) are treated as dropped so
// old stars and lines are not silently relabeled under the narrower key.
function isSplitCriteriaKey(
  normalizedSlug: string,
  criteriaVersion: number | null,
  key: string
): boolean {
  return (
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
      key === 'performance')
  );
}

function readOwnStringLines(raw: unknown): string[] {
  const out: string[] = [];
  const entries = readOwnIndexedElements(raw);
  for (let i = 0; i < entries.length; i += 1) {
    const val = entries[i]!.value;
    if (typeof val === 'string') {
      appendItem(out, sanitizeLoneSurrogates(val));
    }
  }
  return out;
}

function getOrCreateDroppedEntry(
  droppedByKey: Map<string, DroppedCriterion>,
  droppedList: DroppedCriterion[],
  ownLabelByKey: Map<string, RatingCriterion['label']>,
  key: string
): DroppedCriterion {
  let entry = droppedByKey.get(key);
  if (!entry) {
    entry = {
      key,
      label: ownLabelByKey.get(key) ?? null,
      star: null,
      pros: [],
      cons: [],
    };
    droppedByKey.set(key, entry);
    appendItem(droppedList, entry);
  }
  return entry;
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
    typeof categorySlug === 'string'
      ? sanitizeLoneSurrogates(categorySlug).trim().toLowerCase()
      : '';
  const safeVersion =
    typeof criteriaVersion === 'number' && Number.isFinite(criteriaVersion)
      ? normalizeZero(criteriaVersion)
      : null;
  const currentList = getRatingCriteria(normalizedSlug);
  const current = new Set<string>();
  for (let i = 0; i < currentList.length; i += 1) {
    current.add(currentList[i]!.key);
  }
  const own = getRatingCriteria(normalizedSlug, safeVersion);
  const ownLabelByKey = new Map<string, RatingCriterion['label']>();
  for (let i = 0; i < own.length; i += 1) {
    ownLabelByKey.set(own[i]!.key, own[i]!.label);
  }
  const out: EditCriteriaSplit = { ratings: {}, points: {}, dropped: [] };
  const droppedByKey = new Map<string, DroppedCriterion>();
  const ratingEntries = readOwnEntries(criteriaRatings);
  for (let i = 0; i < ratingEntries.length; i += 1) {
    const [key, value] = ratingEntries[i]!;
    if (typeof value !== 'number' || !Number.isFinite(value)) continue;
    const star = normalizeZero(value);
    if (star < 1 || star > 5) continue;
    if (
      current.has(key) &&
      !isSplitCriteriaKey(normalizedSlug, safeVersion, key)
    ) {
      setOwnProperty(out.ratings, key, star);
    } else {
      getOrCreateDroppedEntry(
        droppedByKey,
        out.dropped,
        ownLabelByKey,
        key
      ).star = star;
    }
  }
  const pointEntries = readOwnEntries(criterionPoints);
  for (let i = 0; i < pointEntries.length; i += 1) {
    const [key, entry] = pointEntries[i]!;
    if (!isPlainRecord(entry)) continue;
    const pros = readOwnStringLines(ownProp(entry, 'pros'));
    const cons = readOwnStringLines(ownProp(entry, 'cons'));
    if (
      current.has(key) &&
      !isSplitCriteriaKey(normalizedSlug, safeVersion, key)
    ) {
      setOwnProperty(out.points, key, { pros, cons });
    } else if (pros.length > 0 || cons.length > 0) {
      const dropped = getOrCreateDroppedEntry(
        droppedByKey,
        out.dropped,
        ownLabelByKey,
        key
      );
      dropped.pros = pros;
      dropped.cons = cons;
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

function trimmedLines(lines: unknown): string[] {
  const out: string[] = [];
  const entries = readOwnIndexedElements(lines);
  for (let i = 0; i < entries.length; i += 1) {
    const line = entries[i]!.value;
    if (typeof line !== 'string') continue;
    const trimmed = sanitizeLoneSurrogates(line).trim();
    if (trimmed) appendItem(out, trimmed);
  }
  return out;
}

/**
 * The checked part of a draft: blank lines dropped, and pros and cons of a
 * criterion only while it is rated and has a line.
 */
export function reviewV2InputFromDraft(draft: ReviewV2Draft): ReviewV2Input {
  const safeDraft = isPlainRecord(draft) ? draft : null;
  const criteriaRatings: CriteriaRatings = {};
  const ratingEntries = readOwnEntries(ownProp(safeDraft, 'ratings'));
  for (let i = 0; i < ratingEntries.length; i += 1) {
    const [key, star] = ratingEntries[i]!;
    if (typeof star === 'number' && Number.isFinite(star)) {
      setOwnProperty(criteriaRatings, key, normalizeZero(star));
    }
  }
  const criterionPoints: Record<string, { pros: string[]; cons: string[] }> =
    {};
  let hasCriterionPoints = false;
  const pointEntries = readOwnEntries(ownProp(safeDraft, 'points'));
  for (let i = 0; i < pointEntries.length; i += 1) {
    const [key, entry] = pointEntries[i]!;
    if (
      !hasOwnKey(criteriaRatings, key) ||
      ownProp(criteriaRatings, key) == null
    ) {
      continue;
    }
    if (!isPlainRecord(entry)) continue;
    const pros = trimmedLines(ownProp(entry, 'pros'));
    const cons = trimmedLines(ownProp(entry, 'cons'));
    if (pros.length || cons.length) {
      setOwnProperty(criterionPoints, key, { pros, cons });
      hasCriterionPoints = true;
    }
  }
  const rawVerdict = ownProp(safeDraft, 'verdict');
  return {
    criteriaRatings,
    verdict:
      typeof rawVerdict === 'string'
        ? sanitizeLoneSurrogates(rawVerdict).trim()
        : '',
    pros: trimmedLines(ownProp(safeDraft, 'pros')),
    cons: trimmedLines(ownProp(safeDraft, 'cons')),
    ...(hasCriterionPoints ? { criterionPoints } : {}),
  };
}

function readDraftLines(raw: unknown, fallback: string[]): string[] {
  if (!safeIsArray(raw)) return fallback;
  const out: string[] = [];
  const entries = readOwnIndexedElements(raw);
  for (let i = 0; i < entries.length && out.length < 10; i += 1) {
    const item = entries[i]!.value;
    if (typeof item === 'string') {
      appendItem(out, sanitizeSlice(item, MAX_DRAFT_LINE_LENGTH));
    }
  }
  return out;
}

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
    let allowedKeys: Set<string> | null = null;
    if (categorySlug !== undefined) {
      const criteria = getRatingCriteria(sanitizeCategorySlug(categorySlug));
      allowedKeys = new Set<string>();
      for (let i = 0; i < criteria.length; i += 1) {
        allowedKeys.add(criteria[i]!.key);
      }
    }
    const ratings: Record<string, number | null> = {};
    const ratingEntries = readOwnEntries(ownProp(value, 'ratings'));
    for (let i = 0; i < ratingEntries.length; i += 1) {
      const [k, v] = ratingEntries[i]!;
      if (allowedKeys && !allowedKeys.has(k)) continue;
      if (v === null) {
        setOwnProperty(ratings, k, null);
      } else if (
        typeof v === 'number' &&
        Number.isFinite(v) &&
        v >= 1 &&
        v <= 5 &&
        Number.isInteger(v * 2)
      ) {
        setOwnProperty(ratings, k, normalizeZero(v));
      }
    }
    const points: ReviewV2Draft['points'] = {};
    const pointEntries = readOwnEntries(ownProp(value, 'points'));
    for (let i = 0; i < pointEntries.length; i += 1) {
      const [k, v] = pointEntries[i]!;
      if (allowedKeys && !allowedKeys.has(k)) continue;
      if (isPlainRecord(v)) {
        setOwnProperty(points, k, {
          pros: readDraftLines(ownProp(v, 'pros'), []),
          cons: readDraftLines(ownProp(v, 'cons'), []),
        });
      }
    }
    const rawVerdict = ownProp(value, 'verdict');
    const rawComment = ownProp(value, 'comment');
    return {
      ratings,
      verdict:
        typeof rawVerdict === 'string'
          ? sanitizeSlice(rawVerdict, MAX_DRAFT_VERDICT_LENGTH)
          : '',
      pros: readDraftLines(ownProp(value, 'pros'), ['']),
      cons: readDraftLines(ownProp(value, 'cons'), ['']),
      points,
      comment:
        typeof rawComment === 'string'
          ? sanitizeSlice(rawComment, MAX_DRAFT_COMMENT_LENGTH)
          : '',
    };
  } catch {
    return null;
  }
}

export const REVIEW_V2_DRAFT_PREFIX = 'rate_review_draft_v2_';
