/**
 * Zero-domain leaderboard criterion constants, breakdown/weight types, and pure
 * score/price comparison helpers (DOS/Rate#4966).
 *
 * Kept free of `rate-domain-shell`, `master-category-slug`, and full catalog
 * ranking so client scoreboards and versus math never pull domain shells into
 * client bundles. Re-exported with strict reference identity from
 * `leaderboard-engine.ts`.
 */
import type { CanonicalCategorySlug } from './canonical-category-slugs';
import {
  appendItem,
  isPlainRecord,
  normalizeZero,
  safeIsArray,
} from './client-guards';
import { roundScore } from './rating-display';

/** The criteria a product can be scored on, besides its overall scores. */
export const LEADERBOARD_SCORE_CRITERIA = [
  'screen',
  'performance',
  'camera',
  'battery',
  'value',
] as const;

export type LeaderboardScoreCriterion =
  (typeof LEADERBOARD_SCORE_CRITERIA)[number];

/**
 * A product's score on each criterion, or null when there is no real score
 * for it (DOS/Rate#1143): pages show no data and no rank.
 */
export type LeaderboardCriteriaBreakdown = Record<
  LeaderboardScoreCriterion,
  number | null
>;

/** A weight per criterion, as the persona and custom weights set them. */
export type LeaderboardCriteriaWeights = Record<
  LeaderboardScoreCriterion,
  number
>;

/** Writers a criterion score needs to be shown, and to rank (D9). */
export const CRITERION_SHOW_WRITERS = 3;
export const CRITERION_RANK_WRITERS = 5;

const MAX_WEIGHTED_CRITERIA_KEYS = 1_000;
const HAS_LONE_SURROGATE_RE =
  /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;
const ARRAY_INDEX_RE = /^(?:0|[1-9]\d*)$/;
const UNSAFE_OBJECT_KEYS: ReadonlySet<string> = new Set([
  '__proto__',
  'constructor',
  'prototype',
]);

function ownEntry(record: unknown, key: string): unknown {
  if (!isPlainRecord(record) || UNSAFE_OBJECT_KEYS.has(key)) {
    return undefined;
  }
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

function readBoundedOwnStrings(raw: unknown, limit: number): string[] {
  const out: string[] = [];
  if (!safeIsArray(raw) || limit <= 0) return out;
  const length = safeArrayLength(raw);
  if (length === 0) return out;
  let keys: string[];
  try {
    keys = Object.getOwnPropertyNames(raw);
  } catch {
    return out;
  }
  for (let i = 0; i < keys.length && out.length < limit; i += 1) {
    const key = keys[i]!;
    if (!isArrayIndexKey(key, length)) continue;
    try {
      if (!Object.hasOwn(raw, key)) continue;
      const entry = raw[Number(key)];
      if (typeof entry === 'string' && !HAS_LONE_SURROGATE_RE.test(entry)) {
        appendItem(out, entry);
      }
    } catch {
      // Ignore throwing getters on individual array slots.
    }
  }
  return out;
}

/**
 * The criteria that apply to a category: earbuds have no screen
 * (DOS/Rate#1143), and score noise cancelling as their "camera" criterion
 * (DOS/Rate#1250).
 */
export function leaderboardCriteriaForCategory(
  categorySlug: CanonicalCategorySlug
): readonly LeaderboardScoreCriterion[] {
  if (categorySlug === 'earbuds') {
    return ['performance', 'camera', 'battery', 'value'];
  }
  if (categorySlug === 'tvs') {
    return ['screen', 'value'];
  }
  if (categorySlug === 'monitors') {
    return ['screen', 'performance', 'value'];
  }
  if (categorySlug === 'cameras') {
    return ['performance', 'camera', 'battery', 'value'];
  }
  if (categorySlug === 'vps-hosting') {
    return ['performance', 'value'];
  }
  if (
    categorySlug === 'air-conditioners' ||
    categorySlug === 'refrigerators' ||
    categorySlug === 'washing-machines' ||
    categorySlug === 'air-purifiers'
  ) {
    return ['value'];
  }
  if (
    categorySlug === 'bank-savings' ||
    categorySlug === 'internet-telecom' ||
    categorySlug === 'supplements' ||
    categorySlug === 'cosmetics' ||
    categorySlug === 'mother-baby' ||
    categorySlug === 'restaurants' ||
    categorySlug === 'cafes' ||
    categorySlug === 'hotels' ||
    categorySlug === 'homestays' ||
    categorySlug === 'dental-clinics' ||
    categorySlug === 'gyms-fitness' ||
    categorySlug === 'spas-aesthetics' ||
    categorySlug === 'english-centers' ||
    categorySlug === 'credit-cards' ||
    categorySlug === 'real-estate-projects' ||
    categorySlug === 'property-management' ||
    categorySlug === 'chains' ||
    categorySlug === 'schools'
  ) {
    return ['value'];
  }
  if (
    categorySlug === 'real-estate-developers' ||
    categorySlug === 'real-estate-contractors' ||
    categorySlug === 'banks' ||
    categorySlug === 'bank-branches' ||
    categorySlug === 'hosting-providers' ||
    categorySlug === 'telecom-providers' ||
    categorySlug === 'hospitals-clinics'
  ) {
    return [];
  }
  return LEADERBOARD_SCORE_CRITERIA;
}

/**
 * The weighted average of the criteria that have a score, out of 5, or null
 * when none of the weighted ones has one. `only` limits it to the criteria
 * both sides of a 1v1 have, so neither wins on a criterion the other lacks.
 */
export function weightedCriteriaScore5(
  criteria: Partial<Record<string, number | null>>,
  weights: Partial<Record<string, number>>,
  only: readonly string[] = LEADERBOARD_SCORE_CRITERIA
): number | null {
  if (!isPlainRecord(criteria) || !isPlainRecord(weights)) {
    return null;
  }
  const safeOnly = safeIsArray(only)
    ? readBoundedOwnStrings(only, MAX_WEIGHTED_CRITERIA_KEYS)
    : LEADERBOARD_SCORE_CRITERIA;
  let sum = 0;
  let weightSum = 0;
  for (let i = 0; i < safeOnly.length; i += 1) {
    const c = safeOnly[i]!;
    if (UNSAFE_OBJECT_KEYS.has(c)) continue;
    const score = ownEntry(criteria, c);
    const weight = ownEntry(weights, c);
    if (
      typeof score !== 'number' ||
      !Number.isFinite(score) ||
      score <= 0 ||
      typeof weight !== 'number' ||
      !Number.isFinite(weight) ||
      weight <= 0
    ) {
      continue;
    }
    sum += score * weight;
    weightSum += weight;
  }
  if (weightSum <= 0 || !Number.isFinite(sum) || !Number.isFinite(weightSum)) {
    return null;
  }
  const ratio = sum / weightSum;
  return Number.isFinite(ratio) ? normalizeZero(roundScore(ratio, 2)) : null;
}

/** The criteria both products have a score for. */
export function sharedScoredCriteria(
  a: LeaderboardCriteriaBreakdown,
  b: LeaderboardCriteriaBreakdown
): LeaderboardScoreCriterion[] {
  if (!isPlainRecord(a) || !isPlainRecord(b)) {
    return [];
  }
  const out: LeaderboardScoreCriterion[] = [];
  for (let i = 0; i < LEADERBOARD_SCORE_CRITERIA.length; i += 1) {
    const c = LEADERBOARD_SCORE_CRITERIA[i]!;
    const scoreA = ownEntry(a, c);
    const scoreB = ownEntry(b, c);
    if (
      typeof scoreA === 'number' &&
      Number.isFinite(scoreA) &&
      scoreA > 0 &&
      typeof scoreB === 'number' &&
      Number.isFinite(scoreB) &&
      scoreB > 0
    ) {
      appendItem(out, c);
    }
  }
  return out;
}

/**
 * Compare two minimum VND prices (`minPriceA` vs `minPriceB`) while treating
 * non-positive (`<= 0`) values as unpriced.
 * Returns `'A'` when A is strictly cheaper (or A is priced and B is unpriced),
 * `'B'` when B is strictly cheaper (or B is priced and A is unpriced),
 * `'equal'` when both are priced and equal, and `'unknown'` when neither is priced.
 */
export function comparePositiveMinPrices(
  minPriceA: number,
  minPriceB: number
): 'A' | 'B' | 'equal' | 'unknown' {
  const validA =
    typeof minPriceA === 'number' &&
    Number.isFinite(minPriceA) &&
    minPriceA > 0 &&
    minPriceA <= 1_000_000_000;
  const validB =
    typeof minPriceB === 'number' &&
    Number.isFinite(minPriceB) &&
    minPriceB > 0 &&
    minPriceB <= 1_000_000_000;
  if (validA && validB) {
    if (minPriceA < minPriceB) return 'A';
    if (minPriceB < minPriceA) return 'B';
    return 'equal';
  }
  if (validA && !validB) return 'A';
  if (!validA && validB) return 'B';
  return 'unknown';
}
