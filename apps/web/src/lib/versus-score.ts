// The 1v1 score and winner, shared by the versus page
// (`VersusInteractiveScoreboard`) and `GET /api/v1/rate/versus` so both
// always name the same winner, the same tie and the same criterion winners
// (DOS/Rate#1647, item 5).
//
// The final winner reads the product's rating as every page shows it. Each
// criterion has its own winner on its shown stars. A use-case preset or
// custom weights add a separate lead that blends the rating with the
// weighted criteria both models have a real score for:
// 0.35 * rating + 0.65 * criteria; it never replaces the final winner.

import {
  getRatingCriteria,
  type RatingCriterion,
  type RatingCriterionKey,
} from '@repo/shared-data/rules';
import { comparePositiveMinPrices } from './rate-domain';
import type { ScoredLeaderboardItem } from './rate-domain';
import {
  leaderboardCriteriaForCategory,
  sharedScoredCriteria,
  weightedCriteriaScore5,
  type LeaderboardCriteriaBreakdown,
} from './leaderboard-engine';
import {
  displayedScore5,
  formatScoreFixed,
  roundScore,
} from './rating-display';
import { isVersusScoreTie } from './versus-verdict';
import { canonicalVersusOrder } from './item-compare';

export type ScoredVersusItem = Omit<ScoredLeaderboardItem, 'rank'>;

export type PersonaPresetKey =
  | 'default'
  | 'photography'
  | 'gaming'
  | 'endurance'
  | 'business'
  | 'value_hunter'
  | 'custom';

export interface CriteriaWeights {
  screen: number;
  performance: number;
  camera: number;
  battery: number;
  value: number;
}

export const PERSONA_WEIGHTS: Record<
  Exclude<PersonaPresetKey, 'custom'>,
  CriteriaWeights
> = {
  default: { screen: 20, performance: 20, camera: 20, battery: 20, value: 20 },
  photography: {
    screen: 20,
    performance: 15,
    camera: 45,
    battery: 10,
    value: 10,
  },
  gaming: { screen: 25, performance: 45, camera: 5, battery: 15, value: 10 },
  endurance: {
    screen: 15,
    performance: 15,
    camera: 10,
    battery: 45,
    value: 15,
  },
  business: { screen: 35, performance: 25, camera: 10, battery: 20, value: 10 },
  value_hunter: {
    screen: 15,
    performance: 20,
    camera: 10,
    battery: 15,
    value: 40,
  },
};

/** Share of the shown rating in a preset or custom score. */
const VERSUS_RATING_SHARE = 0.35;
/** Share of the weighted criteria in a preset or custom score. */
const VERSUS_CRITERIA_SHARE = 0.65;

const UNSAFE_KEYS: ReadonlySet<string> = new Set([
  '__proto__',
  'constructor',
  'prototype',
  'toString',
  'valueOf',
]);
const ARRAY_INDEX_RE = /^(?:0|[1-9]\d*)$/;
const MAX_SHARED_CRITERIA_SCAN = 1_024;
const MAX_SLUG_LEN = 256;
const MAX_CATEGORY_SLUG_LEN = 64;
const MAX_SCORE_STR_LEN = 64;
const MAX_CRITERION_KEY_LEN = 64;
const LONE_SURROGATE_RE =
  /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g;
const HAS_LONE_SURROGATE_RE =
  /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

const CRITERIA_WEIGHT_KEYS: readonly (keyof CriteriaWeights)[] = [
  'screen',
  'performance',
  'camera',
  'battery',
  'value',
];

const PERSONA_PRESET_KEYS: readonly Exclude<PersonaPresetKey, 'custom'>[] = [
  'default',
  'photography',
  'gaming',
  'endurance',
  'business',
  'value_hunter',
];

const VALID_PERSONA_SET: ReadonlySet<string> = new Set<PersonaPresetKey>([
  'default',
  'photography',
  'gaming',
  'endurance',
  'business',
  'value_hunter',
  'custom',
]);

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

function safeOwnProp(obj: unknown, key: string): unknown {
  if (!isPlainRecord(obj) || UNSAFE_KEYS.has(key)) return undefined;
  try {
    return Object.hasOwn(obj, key) ? obj[key] : undefined;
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

function normalizeZero(value: number): number {
  return Object.is(value, -0) ? 0 : value;
}

function sanitizeFiniteNumber(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value)
    ? normalizeZero(value)
    : null;
}

function truncateUtf16Safe(value: string, maxLen: number): string {
  if (value.length <= maxLen) return value;
  if (maxLen <= 0) return '';
  let end = maxLen;
  const code = value.charCodeAt(end - 1);
  if (code >= 0xd800 && code <= 0xdbff) {
    end -= 1;
  }
  return value.slice(0, end);
}

function sanitizeText(value: unknown): string {
  if (typeof value !== 'string') return '';
  return truncateUtf16Safe(value, MAX_SLUG_LEN).replace(LONE_SURROGATE_RE, '');
}

function parseStrictScoreNumber(raw: unknown): number | null {
  if (typeof raw === 'number') {
    return Number.isFinite(raw) ? normalizeZero(raw) : null;
  }
  if (typeof raw === 'string') {
    if (raw.length > MAX_SCORE_STR_LEN || HAS_LONE_SURROGATE_RE.test(raw)) {
      return null;
    }
    const trimmed = raw.trim();
    if (!trimmed || trimmed.length > 32 || /^[+-]?0[xbo]/i.test(trimmed)) {
      return null;
    }
    const num = Number(trimmed);
    return Number.isFinite(num) ? normalizeZero(num) : null;
  }
  return null;
}

function readOwnStringSet(raw: unknown): Set<string> {
  const out = new Set<string>();
  if (!safeIsArray(raw)) return out;
  let length: number;
  try {
    length = raw.length;
  } catch {
    return out;
  }
  if (!Number.isSafeInteger(length) || length <= 0) return out;
  let keys: string[];
  try {
    keys = Object.keys(raw);
  } catch {
    return out;
  }
  const scanLimit = Math.min(keys.length, MAX_SHARED_CRITERIA_SCAN);
  for (let i = 0; i < scanLimit; i += 1) {
    const key = keys[i]!;
    if (!isArrayIndexKey(key, length)) continue;
    try {
      if (!Object.hasOwn(raw, key)) continue;
      const item = raw[Number(key)];
      if (
        typeof item === 'string' &&
        item.length <= MAX_CRITERION_KEY_LEN &&
        !HAS_LONE_SURROGATE_RE.test(item)
      ) {
        out.add(item);
      }
    } catch {
      // Ignore throwing getters on individual array slots.
    }
  }
  return out;
}

function sanitizeWeight(value: unknown): number {
  const num = sanitizeFiniteNumber(value);
  if (num === null) return 0;
  return normalizeZero(Math.max(0, Math.min(100, num)));
}

function sanitizeCriteriaWeights(weights: unknown): CriteriaWeights {
  if (!isPlainRecord(weights)) {
    return {
      screen: PERSONA_WEIGHTS.default.screen,
      performance: PERSONA_WEIGHTS.default.performance,
      camera: PERSONA_WEIGHTS.default.camera,
      battery: PERSONA_WEIGHTS.default.battery,
      value: PERSONA_WEIGHTS.default.value,
    };
  }
  return {
    screen: sanitizeWeight(safeOwnProp(weights, 'screen')),
    performance: sanitizeWeight(safeOwnProp(weights, 'performance')),
    camera: sanitizeWeight(safeOwnProp(weights, 'camera')),
    battery: sanitizeWeight(safeOwnProp(weights, 'battery')),
    value: sanitizeWeight(safeOwnProp(weights, 'value')),
  };
}

function readPositiveCriterion(
  raw: unknown,
  key: keyof CriteriaWeights
): number | null {
  const val = sanitizeFiniteNumber(safeOwnProp(raw, key));
  return val !== null && val > 0 ? Math.min(5, val) : null;
}

function sanitizeCriteriaBreakdown(raw: unknown): LeaderboardCriteriaBreakdown {
  return {
    screen: readPositiveCriterion(raw, 'screen'),
    performance: readPositiveCriterion(raw, 'performance'),
    camera: readPositiveCriterion(raw, 'camera'),
    battery: readPositiveCriterion(raw, 'battery'),
    value: readPositiveCriterion(raw, 'value'),
  };
}

function sanitizeCategorySlug(
  scoreA: unknown
): ScoredVersusItem['categorySlug'] {
  const raw = safeOwnProp(scoreA, 'categorySlug');
  return (
    typeof raw === 'string' &&
    raw.length <= MAX_CATEGORY_SLUG_LEN &&
    !UNSAFE_KEYS.has(raw) &&
    !HAS_LONE_SURROGATE_RE.test(raw)
      ? raw
      : 'smartphones'
  ) as ScoredVersusItem['categorySlug'];
}

function sanitizePersonaKey(persona: unknown): PersonaPresetKey {
  return typeof persona === 'string' && VALID_PERSONA_SET.has(persona)
    ? (persona as PersonaPresetKey)
    : 'default';
}

export function sanitizeVersusScore5(value: unknown): number {
  const num = parseStrictScoreNumber(value);
  if (num === null || num <= 0) return 0;
  // Unrounded: the page rounds once, to 1 decimal (D3).
  return Math.min(5, num);
}

/** A criterion score out of 5, or null when there is no real one. */
export function versusCriterionScore5(value: unknown): number | null {
  if (value == null) return null;
  const score = sanitizeVersusScore5(value);
  return score > 0 ? score : null;
}

/**
 * Who wins one criterion (DOS/Rate#1647): the criterion stars as shown, at
 * one decimal, so 4.34 and 4.26 (both 4.3) are level. Null when either side
 * has no real score: the criterion is not won or lost (DOS/Rate#1143).
 */
export function versusCriterionWinner(
  scoreA: unknown,
  scoreB: unknown
): 'A' | 'B' | 'tie' | null {
  const a = versusCriterionScore5(scoreA);
  const b = versusCriterionScore5(scoreB);
  if (a == null || b == null) return null;
  const shownA = displayedScore5(a);
  const shownB = displayedScore5(b);
  return shownA > shownB ? 'A' : shownB > shownA ? 'B' : 'tie';
}

/**
 * The criterion rows of a pair, for its category (no screen for earbuds):
 * each side's real score out of 5, or null, and the row's winner. The page's
 * table and the API's `criteria_head_to_head` both read these rows.
 */
export function versusCriteriaHeadToHead(
  scoreA: Pick<ScoredVersusItem, 'categorySlug' | 'criteria'>,
  scoreB: Pick<ScoredVersusItem, 'criteria'>
) {
  const categorySlug = sanitizeCategorySlug(scoreA);
  const criteriaA = safeOwnProp(scoreA, 'criteria');
  const criteriaB = safeOwnProp(scoreB, 'criteria');
  const keys = leaderboardCriteriaForCategory(categorySlug);
  const rows: {
    key: (typeof keys)[number];
    aVal: number | null;
    bVal: number | null;
    winner: 'A' | 'B' | 'tie' | null;
  }[] = [];
  for (let i = 0; i < keys.length; i += 1) {
    const key = keys[i]!;
    const aVal = versusCriterionScore5(safeOwnProp(criteriaA, key));
    const bVal = versusCriterionScore5(safeOwnProp(criteriaB, key));
    appendItem(rows, {
      key,
      aVal,
      bVal,
      winner: versusCriterionWinner(aVal, bVal),
    });
  }
  return rows;
}

export interface VersusCategoryCriterionRow {
  readonly key: RatingCriterionKey;
  readonly criterion: RatingCriterion;
  readonly aVal: number | null;
  readonly bVal: number | null;
  readonly winner: 'A' | 'B' | 'tie' | null;
}

function legacyCriterionScoreFallback(
  categorySlug: string,
  key: RatingCriterionKey,
  criteria?: unknown
): unknown {
  if (!isPlainRecord(criteria)) return null;
  if (key === 'display' && categorySlug !== 'earbuds') {
    return safeOwnProp(criteria, 'screen');
  }
  if (key === 'sound' && categorySlug === 'earbuds') {
    return safeOwnProp(criteria, 'screen');
  }
  if (key === 'anc' && categorySlug === 'earbuds') {
    return safeOwnProp(criteria, 'camera');
  }
  if (key === 'performance') return safeOwnProp(criteria, 'performance');
  if (key === 'camera') return safeOwnProp(criteria, 'camera');
  if (key === 'battery') return safeOwnProp(criteria, 'battery');
  if (key === 'value' || key === 'price') return safeOwnProp(criteria, 'value');
  return null;
}

/**
 * Category-driven v7/v8 criterion rows of a 1v1 pair from
 * `getRatingCriteria(categorySlug)`, preserving canonical criterion metadata
 * for localized labels and weights.
 */
export function versusCategoryCriteriaHeadToHead(
  scoreA: Pick<
    ScoredVersusItem,
    'categorySlug' | 'criteria' | 'categoryCriteria'
  >,
  scoreB: Pick<ScoredVersusItem, 'criteria' | 'categoryCriteria'>
): VersusCategoryCriterionRow[] {
  const categorySlug = sanitizeCategorySlug(scoreA);
  const rawCatA = safeOwnProp(scoreA, 'categoryCriteria');
  const rawCatB = safeOwnProp(scoreB, 'categoryCriteria');
  const catA = isPlainRecord(rawCatA) ? rawCatA : null;
  const catB = isPlainRecord(rawCatB) ? rawCatB : null;
  const criteriaA = safeOwnProp(scoreA, 'criteria');
  const criteriaB = safeOwnProp(scoreB, 'criteria');
  const criteriaList = getRatingCriteria(categorySlug);
  const rows: VersusCategoryCriterionRow[] = [];

  for (let i = 0; i < criteriaList.length; i += 1) {
    const criterion = criteriaList[i]!;
    const rawA =
      catA !== null
        ? safeOwnProp(catA, criterion.key)
        : rawCatA == null
          ? legacyCriterionScoreFallback(categorySlug, criterion.key, criteriaA)
          : null;
    const rawB =
      catB !== null
        ? safeOwnProp(catB, criterion.key)
        : rawCatB == null
          ? legacyCriterionScoreFallback(categorySlug, criterion.key, criteriaB)
          : null;
    const aVal = versusCriterionScore5(rawA);
    const bVal = versusCriterionScore5(rawB);
    appendItem(rows, {
      key: criterion.key,
      criterion,
      aVal,
      bVal,
      winner: versusCriterionWinner(aVal, bVal),
    });
  }
  return rows;
}

/**
 * The use-case presets worth offering for a pair (DOS/Rate#1556): one whose
 * heaviest criterion both models have a real score for. With no criterion
 * scored on both sides every preset would read as the default one.
 */
export function versusAvailablePersonas(
  shared: readonly string[]
): Exclude<PersonaPresetKey, 'custom'>[] {
  const sharedSet = readOwnStringSet(shared);
  if (sharedSet.size === 0) return [];
  const out: Exclude<PersonaPresetKey, 'custom'>[] = [];
  for (let i = 0; i < PERSONA_PRESET_KEYS.length; i += 1) {
    const key = PERSONA_PRESET_KEYS[i]!;
    if (key === 'default') {
      appendItem(out, key);
      continue;
    }
    const weights = PERSONA_WEIGHTS[key];
    let lead: keyof CriteriaWeights = CRITERIA_WEIGHT_KEYS[0]!;
    for (let j = 1; j < CRITERIA_WEIGHT_KEYS.length; j += 1) {
      const candidate = CRITERIA_WEIGHT_KEYS[j]!;
      if (weights[candidate] > weights[lead]) {
        lead = candidate;
      }
    }
    if (sharedSet.has(lead)) {
      appendItem(out, key);
    }
  }
  return out;
}

/**
 * The preset and weights a pair is scored with: a preset the pair cannot be
 * weighed by (its heaviest criterion is not scored on both sides), or custom
 * weights when no criterion is, falls back to the default weights, as the
 * page does (DOS/Rate#1556).
 */
export function resolveVersusPersona(
  scoreA: Pick<ScoredVersusItem, 'rankCriteria'>,
  scoreB: Pick<ScoredVersusItem, 'rankCriteria'>,
  persona: PersonaPresetKey,
  weights: CriteriaWeights
): { persona: PersonaPresetKey; weights: CriteriaWeights } {
  const safePersona = sanitizePersonaKey(persona);
  const rankA = sanitizeCriteriaBreakdown(safeOwnProp(scoreA, 'rankCriteria'));
  const rankB = sanitizeCriteriaBreakdown(safeOwnProp(scoreB, 'rankCriteria'));
  const available = versusAvailablePersonas(sharedScoredCriteria(rankA, rankB));
  const availableSet = new Set<string>(available);
  const active: PersonaPresetKey =
    safePersona === 'custom'
      ? available.length > 0
        ? 'custom'
        : 'default'
      : availableSet.has(safePersona)
        ? safePersona
        : 'default';
  return {
    persona: active,
    weights:
      active === persona
        ? sanitizeCriteriaWeights(weights)
        : sanitizeCriteriaWeights(PERSONA_WEIGHTS.default),
  };
}

/**
 * Where a model's overall versus score comes from (DOS/Rate#1663):
 * `buyers` for its buyer rating, `expert_criteria` for a model with no buyer
 * rating yet, which keeps its composite (the expert score and/or the
 * criterion scores, `combinedScore5`). Null when it shows no score at all.
 */
export type VersusOverallScoreSource = 'buyers' | 'expert_criteria';

/**
 * A model's overall versus score, unrounded, and where it comes from: the
 * product's rating as every page shows it (DOS/Rate#1470), or for a model
 * with no buyer rating yet its composite, labelled as such (DOS/Rate#1663,
 * JOY 2026-11-16: keep it and label it).
 */
function versusOverallScore(
  item: Pick<ScoredVersusItem, 'userScore5' | 'combinedScore5'>
): { score5: number; source: VersusOverallScoreSource | null } {
  const buyerScore5 = sanitizeVersusScore5(safeOwnProp(item, 'userScore5'));
  const fromBuyers = buyerScore5 > 0;
  const score5 = fromBuyers
    ? buyerScore5
    : sanitizeVersusScore5(safeOwnProp(item, 'combinedScore5'));
  return {
    score5,
    // A score that shows as no stars has no source either.
    source:
      displayedScore5(score5) > 0
        ? fromBuyers
          ? 'buyers'
          : 'expert_criteria'
        : null,
  };
}

function calcWeightedVersusScore(
  baseScore5: number,
  rankCriteria: LeaderboardCriteriaBreakdown,
  safePersona: PersonaPresetKey,
  effectiveWeights: Record<keyof CriteriaWeights, number>,
  shared: readonly string[]
): { score: number; byCriteria: boolean } {
  // The product's rating as every page shows it (DOS/Rate#1470); a model
  // with no buyer rating yet keeps its composite (expert or criteria).
  if (safePersona === 'default') {
    return { score: baseScore5, byCriteria: false };
  }
  // Only the criteria both models have a real score for are weighed; with
  // none in common the weights change nothing (DOS/Rate#1143).
  const wAvg = weightedCriteriaScore5(rankCriteria, effectiveWeights, shared);
  if (wAvg == null) return { score: baseScore5, byCriteria: false };
  return {
    // Float noise trimmed at 6 decimals, so a blend worth 3.85 is not
    // 3.8499999999999996 and shows 3.9, rounded once on the decimal (D3).
    score: sanitizeVersusScore5(
      roundScore(
        baseScore5 * VERSUS_RATING_SHARE + wAvg * VERSUS_CRITERIA_SHARE,
        6
      )
    ),
    byCriteria: true,
  };
}

export function computeVersusWeightedResult(
  scoreA: ScoredVersusItem,
  scoreB: ScoredVersusItem,
  weights: CriteriaWeights,
  persona: PersonaPresetKey
) {
  const safePersona = sanitizePersonaKey(persona);
  const safeWeights = isPlainRecord(weights)
    ? sanitizeCriteriaWeights(weights)
    : { screen: 0, performance: 0, camera: 0, battery: 0, value: 0 };
  const rawSumW =
    safeWeights.screen +
    safeWeights.performance +
    safeWeights.camera +
    safeWeights.battery +
    safeWeights.value;

  const rankA = sanitizeCriteriaBreakdown(safeOwnProp(scoreA, 'rankCriteria'));
  const rankB = sanitizeCriteriaBreakdown(safeOwnProp(scoreB, 'rankCriteria'));
  // Weights read the scores past the ranking threshold (D9).
  const shared = sharedScoredCriteria(rankA, rankB);

  const overallA = versusOverallScore(scoreA);
  const overallB = versusOverallScore(scoreB);
  const effectiveWeights: Record<keyof CriteriaWeights, number> =
    rawSumW > 0
      ? {
          screen: safeWeights.screen,
          performance: safeWeights.performance,
          camera: safeWeights.camera,
          battery: safeWeights.battery,
          value: safeWeights.value,
        }
      : { screen: 1, performance: 1, camera: 1, battery: 1, value: 1 };

  const weightedA = calcWeightedVersusScore(
    overallA.score5,
    rankA,
    safePersona,
    effectiveWeights,
    shared
  );
  const weightedB = calcWeightedVersusScore(
    overallB.score5,
    rankB,
    safePersona,
    effectiveWeights,
    shared
  );
  const finalA = weightedA.score;
  const finalB = weightedB.score;
  const rawMinPriceA = sanitizeFiniteNumber(safeOwnProp(scoreA, 'minPrice'));
  const rawMinPriceB = sanitizeFiniteNumber(safeOwnProp(scoreB, 'minPrice'));
  const minPriceA =
    rawMinPriceA !== null &&
    rawMinPriceA > 0 &&
    rawMinPriceA <= Number.MAX_SAFE_INTEGER
      ? rawMinPriceA
      : 0;
  const minPriceB =
    rawMinPriceB !== null &&
    rawMinPriceB > 0 &&
    rawMinPriceB <= Number.MAX_SAFE_INTEGER
      ? rawMinPriceB
      : 0;
  const tiePriceSide = comparePositiveMinPrices(minPriceA, minPriceB);
  const slugA = sanitizeText(safeOwnProp(scoreA, 'slug'));
  const slugB = sanitizeText(safeOwnProp(scoreB, 'slug'));
  // On level scores the lower price, then the pair's canonical first slug,
  // so the pick never depends on the order the pair was asked in.
  const winnerSide: 'A' | 'B' =
    finalA > finalB
      ? 'A'
      : finalB > finalA
        ? 'B'
        : tiePriceSide === 'A' || tiePriceSide === 'B'
          ? tiePriceSide
          : canonicalVersusOrder(slugA, slugB)[0] === slugA
            ? 'A'
            : 'B';
  const winner = winnerSide === 'A' ? scoreA : scoreB;

  const shownA = displayedScore5(finalA);
  const shownB = displayedScore5(finalB);
  const bothScored = shownA > 0 && shownB > 0;
  const anyScored = shownA > 0 || shownB > 0;

  return {
    finalA,
    finalB,
    // Where each side's overall score comes from (DOS/Rate#1663); under a
    // preset it is the source of the rating share of the blend.
    sourceA: overallA.source,
    sourceB: overallB.source,
    bothScored,
    // What the scores weigh: the shown rating alone, or blended with the
    // criteria both models have a real score for.
    basis:
      weightedA.byCriteria && weightedB.byCriteria
        ? ('rating_and_criteria' as const)
        : ('rating' as const),
    // The gap between the scores as shown, at one decimal; null when one side
    // has no score at all so an unrated 0 never creates a fake gap (#1647).
    delta: bothScored
      ? formatScoreFixed(Math.abs(shownA - shownB), 1)
      : !anyScored
        ? '0.0'
        : null,
    winner,
    winnerSide,
    // Level at the shown precision: no lead for either (DOS/Rate#1209).
    tie: isVersusScoreTie(finalA, finalB),
  };
}

/**
 * The 1v1 result the page and the API show (DOS/Rate#1647): the final
 * winner and tie always come from the overall rating as shown, whatever
 * preset or weights are picked ("the overall stars are the final
 * comparison"). A preset or custom weights only add `persona`, the
 * 0.35 * rating + 0.65 * criteria lead under those weights, shown apart;
 * null when the default weights apply (also after a fallback) or when the
 * weights fall on no criterion both models have a score for.
 */
export function computeVersusResult(
  scoreA: ScoredVersusItem,
  scoreB: ScoredVersusItem,
  persona: PersonaPresetKey,
  weights: CriteriaWeights
) {
  const applied = resolveVersusPersona(scoreA, scoreB, persona, weights);
  const byPersona =
    applied.persona === 'default'
      ? null
      : computeVersusWeightedResult(
          scoreA,
          scoreB,
          applied.weights,
          applied.persona
        );
  return {
    overall: computeVersusWeightedResult(
      scoreA,
      scoreB,
      PERSONA_WEIGHTS.default,
      'default'
    ),
    // No lead when the weights reach no shared criterion: it would only
    // repeat the overall result.
    persona: byPersona?.basis === 'rating_and_criteria' ? byPersona : null,
    appliedPersona: applied.persona,
    appliedWeights: applied.weights,
  };
}
