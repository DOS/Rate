/** The user-review fields the buyer score reads. */
export interface JReviewsUserScoreReview {
  reviewer_type?: string | null;
  include_in_rating: boolean;
  helpfulness_weight: number;
  rating_star: number;
}

export interface JReviewsUserScores {
  /** Plain weighted mean of the counted buyer reviews ("TB trọng số"). */
  user: number | null;
  /** Bayesian buyer score: the number the product header shows. */
  bayesianUser: number | null;
  bayesianConfidence: number;
  userWeightSum: number;
}

const PRIOR_MEAN = 4.2;
const PRIOR_STRENGTH = 3;
const MAX_STAR_RATING = 5;
const MAX_REVIEWS_SCAN = 20_000;
const MAX_REVIEWER_TYPE_LEN = 64;

const UNSAFE_KEYS: ReadonlySet<string> = new Set([
  '__proto__',
  'constructor',
  'prototype',
]);

const ARRAY_INDEX_RE = /^(?:0|[1-9]\d*)$/;
const HAS_LONE_SURROGATE_RE =
  /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;
const LONE_SURROGATE_GLOBAL_RE =
  /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g;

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

function normalizeZero(value: number): number {
  return Object.is(value, -0) ? 0 : value;
}

function sanitizeLoneSurrogates(value: string): string {
  if (!HAS_LONE_SURROGATE_RE.test(value)) return value;
  return value.replace(LONE_SURROGATE_GLOBAL_RE, '');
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

function forEachOwnArrayItem(
  raw: unknown,
  visitor: (item: unknown) => boolean | void,
  maxItems = MAX_REVIEWS_SCAN
): void {
  if (!safeIsArray(raw)) return;
  const length = safeArrayLength(raw);
  if (length === 0) return;
  let keys: string[];
  try {
    keys = Object.keys(raw);
  } catch {
    return;
  }
  let visited = 0;
  for (let i = 0; i < keys.length && visited < maxItems; i += 1) {
    const key = keys[i]!;
    if (!isArrayIndexKey(key, length)) continue;
    visited += 1;
    let item: unknown;
    try {
      if (!Object.hasOwn(raw, key)) continue;
      item = raw[Number(key)];
    } catch {
      continue;
    }
    if (visitor(item) === false) break;
  }
}

function readOwnProp(
  record: Record<string, unknown>,
  key: string
):
  | { readonly ok: true; readonly present: true; readonly value: unknown }
  | { readonly ok: true; readonly present: false; readonly value: undefined }
  | { readonly ok: false } {
  if (UNSAFE_KEYS.has(key)) return { ok: false };
  try {
    if (!Object.hasOwn(record, key)) {
      return { ok: true, present: false, value: undefined };
    }
    return { ok: true, present: true, value: record[key] };
  } catch {
    return { ok: false };
  }
}

function safePositiveStarRating(value: unknown): number | null {
  if (
    typeof value !== 'number' ||
    !Number.isFinite(value) ||
    value <= 0 ||
    value > MAX_STAR_RATING
  ) {
    return null;
  }
  return normalizeZero(value);
}

function round2(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return normalizeZero(Number(value.toFixed(2)));
}

/**
 * Buyer scores of the reviews section. The composite score must start from
 * bayesianUser, the buyer score the header shows, not the raw mean: 9
 * rating-only 5-star reviews are 4.54 in the header and were 5.0 in the
 * composite (DOS/Rate#1144).
 */
export function computeJReviewsUserScores(
  reviews: readonly JReviewsUserScoreReview[],
  userRatingWeighted: number | null | undefined,
  averageRating: number
): JReviewsUserScores {
  let userWeightSum = 0;
  let userWeightedStars = 0;

  forEachOwnArrayItem(reviews, (raw) => {
    if (!isPlainRecord(raw)) return;

    const reviewerTypeProp = readOwnProp(raw, 'reviewer_type');
    const includeProp = readOwnProp(raw, 'include_in_rating');
    const weightProp = readOwnProp(raw, 'helpfulness_weight');
    const starProp = readOwnProp(raw, 'rating_star');

    if (
      !reviewerTypeProp.ok ||
      !includeProp.ok ||
      !weightProp.ok ||
      !starProp.ok
    ) {
      return;
    }

    if (
      reviewerTypeProp.present &&
      typeof reviewerTypeProp.value === 'string' &&
      reviewerTypeProp.value.length <= MAX_REVIEWER_TYPE_LEN &&
      sanitizeLoneSurrogates(reviewerTypeProp.value) === 'expert'
    ) {
      return;
    }

    if (!includeProp.present || includeProp.value !== true) {
      return;
    }

    if (
      !weightProp.present ||
      typeof weightProp.value !== 'number' ||
      !Number.isFinite(weightProp.value) ||
      weightProp.value <= 0
    ) {
      return;
    }

    if (
      !starProp.present ||
      typeof starProp.value !== 'number' ||
      !Number.isFinite(starProp.value) ||
      starProp.value < 0 ||
      starProp.value > MAX_STAR_RATING
    ) {
      return;
    }

    const weight = normalizeZero(weightProp.value);
    const star = normalizeZero(starProp.value);
    const nextWeightSum = userWeightSum + weight;
    const nextWeightedStars = userWeightedStars + star * weight;
    if (
      !Number.isFinite(nextWeightSum) ||
      !Number.isFinite(nextWeightedStars)
    ) {
      return;
    }
    userWeightSum = normalizeZero(nextWeightSum);
    userWeightedStars = normalizeZero(nextWeightedStars);
  });

  let user: number | null = safePositiveStarRating(userRatingWeighted);
  const safeAverage = safePositiveStarRating(averageRating);

  if (userWeightSum > 0) {
    user = round2(userWeightedStars / userWeightSum);
  } else if (user === null && safeAverage !== null) {
    user = round2(safeAverage);
  }

  const bayesianUser =
    userWeightSum > 0
      ? round2(
          (PRIOR_STRENGTH * PRIOR_MEAN + userWeightedStars) /
            (PRIOR_STRENGTH + userWeightSum)
        )
      : user;

  const bayesianConfidence =
    userWeightSum > 0
      ? round2(userWeightSum / (userWeightSum + PRIOR_STRENGTH))
      : 0;

  const result = {} as JReviewsUserScores;
  setOwnProperty(result, 'user', user);
  setOwnProperty(result, 'bayesianUser', bayesianUser);
  setOwnProperty(result, 'bayesianConfidence', bayesianConfidence);
  setOwnProperty(result, 'userWeightSum', normalizeZero(userWeightSum));
  return result;
}
