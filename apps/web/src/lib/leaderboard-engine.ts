import {
  getCategoryRouteHref,
  getMasterProductCategorySlug,
  getMasterProductHref,
  resolveCompareEffectiveUserRating,
  resolveListingPriceCurrency,
  resolveProductImageUrl,
} from './rate-domain-core';
import { sanitizeCurrencyPriceValue } from './locale-format';
import { catalogRowSlug, type ItemCatalogRow } from './item-directory';
import { canonicalVersusOrder } from './item-compare';
import { displayedScore5, roundScore } from './rating-display';
import type { CanonicalCategorySlug, MasterProduct } from './rate-api';
import type { KeySpecs, ProductSpecifications } from '@repo/shared-data';
import {
  getRatingCriteria,
  isRatingCriterionKey,
  type RatingCriterionKey,
} from '@repo/shared-data/rules';

export type LeaderboardCriterionKey =
  | 'combined'
  | 'user'
  | 'expert'
  | 'screen'
  | 'performance'
  | 'camera'
  | 'battery'
  | 'value';

/** Dynamic category-specific leaderboard criterion key (v7/v8 + legacy keys). */
export type CategoryLeaderboardCriterionKey =
  | 'combined'
  | 'user'
  | 'expert'
  | RatingCriterionKey
  | LeaderboardScoreCriterion;

/** Per-criterion scores keyed by canonical v7/v8 `RatingCriterionKey`. */
export type CategoryCriteriaBreakdown = Partial<
  Record<RatingCriterionKey, number | null>
>;

export type LeaderboardPriceSegment =
  'all' | 'under15m' | '15to25m' | 'over25m';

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
 * for it (DOS/Rate#1143): pages show "Chưa đủ dữ liệu" and no rank.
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

export interface ScoredLeaderboardItem {
  rank: number;
  slug: string;
  name: string;
  brand: string;
  model: string;
  categorySlug: CanonicalCategorySlug;
  categoryPath: string;
  productHref: string;
  thumbnail: string;
  /** The one rating (D3): the stored `rating_score`, unrounded. */
  userScore5: number;
  expertScore10: number | null;
  /** The composite: it only breaks ties between equal ratings (D3). */
  combinedScore5: number;
  activeScore5: number;
  activeScore10: number;
  authenticReviewCount: number;
  filteredNoiseReviewCount: number;
  minPrice: number;
  maxPrice: number;
  merchantCount: number;
  /** Criterion scores to show: 3 or more writers (D9). */
  criteria: LeaderboardCriteriaBreakdown;
  /** Criterion scores to rank and weigh by: 5 or more writers (D9). */
  rankCriteria: LeaderboardCriteriaBreakdown;
  /** Category-specific v7/v8 criterion scores to show: 3 or more writers (D9). */
  categoryCriteria: CategoryCriteriaBreakdown;
  /** Category-specific v7/v8 criterion scores to rank by: 5 or more writers (D9). */
  rankCategoryCriteria: CategoryCriteriaBreakdown;
  product: MasterProduct;
}

export interface ProductLeaderboardBadgeInfo {
  criterion: CategoryLeaderboardCriterionKey;
  rank: number;
  totalInCategory: number;
  score5: number;
  score10: number;
  categorySlug: CanonicalCategorySlug;
}

export type ProductCategoryStandingBadge = ProductLeaderboardBadgeInfo;

export const VALID_LEADERBOARD_CRITERIA: readonly LeaderboardCriterionKey[] = [
  'combined',
  'user',
  'expert',
  'screen',
  'performance',
  'camera',
  'battery',
  'value',
] as const;

export const VALID_LEADERBOARD_CATEGORIES: readonly CanonicalCategorySlug[] = [
  'smartphones',
  'tablets',
  'laptops',
  'smartwatches',
  'earbuds',
  'tvs',
  'air-conditioners',
  'refrigerators',
  'washing-machines',
  'air-purifiers',
  'bank-savings',
  'internet-telecom',
  'supplements',
  'cosmetics',
  'mother-baby',
  'restaurants',
  'cafes',
  'hotels',
  'homestays',
  'dental-clinics',
  'gyms-fitness',
  'spas-aesthetics',
  'english-centers',
  'credit-cards',
  'monitors',
  'cameras',
  'vps-hosting',
  'real-estate-projects',
  'real-estate-developers',
  'real-estate-contractors',
  'property-management',
  'chains',
  'banks',
  'bank-branches',
  'hosting-providers',
  'telecom-providers',
] as const;

export function normalizeLeaderboardCategory(
  raw?: string | null
): CanonicalCategorySlug {
  if (typeof raw !== 'string') return 'smartphones';
  const cleaned = raw
    .replace(/\p{Cc}+/gu, '')
    .toLowerCase()
    .trim() as CanonicalCategorySlug;
  if (VALID_LEADERBOARD_CATEGORIES.includes(cleaned)) {
    return cleaned;
  }
  return 'smartphones';
}

export function normalizeLeaderboardCriterion(
  raw?: string | null
): CategoryLeaderboardCriterionKey {
  if (typeof raw !== 'string') return 'combined';
  const cleaned = raw
    .replace(/\p{Cc}+/gu, '')
    .toLowerCase()
    .trim();
  if (VALID_LEADERBOARD_CRITERIA.includes(cleaned as LeaderboardCriterionKey)) {
    return cleaned as LeaderboardCriterionKey;
  }
  if (isRatingCriterionKey(cleaned)) {
    return cleaned;
  }
  return 'combined';
}

export function normalizeLeaderboardPriceSegment(
  raw?: string | null
): LeaderboardPriceSegment {
  if (typeof raw !== 'string') return 'all';
  const cleaned = raw
    .replace(/\p{Cc}+/gu, '')
    .toLowerCase()
    .trim() as LeaderboardPriceSegment;
  if (
    cleaned === 'under15m' ||
    cleaned === '15to25m' ||
    cleaned === 'over25m'
  ) {
    return cleaned;
  }
  return 'all';
}

const MAX_LEADERBOARD_COUNT_CEILING = 10_000_000;
const MAX_LEADERBOARD_PRODUCTS_SCAN = 5_000;
const MAX_LEADERBOARD_LIMIT = 500;
const LEADERBOARD_CONTROL_CHAR_RE = /\p{Cc}/gu;

function sanitizeLeaderboardText(raw: unknown, maxLen: number): string {
  if (typeof raw !== 'string') return '';
  return raw.replace(LEADERBOARD_CONTROL_CHAR_RE, '').trim().slice(0, maxLen);
}

function sanitizeLeaderboardSlug(raw: unknown): string {
  const cleaned = sanitizeLeaderboardText(raw, 256);
  if (
    !cleaned ||
    !/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,255}$/.test(cleaned) ||
    cleaned.endsWith('.') ||
    cleaned.includes('..') ||
    /^(?:0+|null|undefined|nan|infinity|-infinity|true|false)$/i.test(cleaned)
  ) {
    return '';
  }
  return cleaned;
}

function clampScore5(value: number): number {
  if (!Number.isFinite(value) || value <= 0) return 0;
  return roundScore(Math.min(5.0, value), 2);
}

function toSafePositiveNumber(raw: unknown): number {
  if (typeof raw !== 'number' && typeof raw !== 'string') return 0;
  if (typeof raw === 'string') {
    const cleaned = raw.replace(LEADERBOARD_CONTROL_CHAR_RE, '').trim();
    if (!cleaned || cleaned.length > 32 || /^[+-]?0[xbo]/i.test(cleaned)) {
      return 0;
    }
    const n = Number(cleaned);
    return Number.isFinite(n) && n > 0 ? n : 0;
  }
  return Number.isFinite(raw) && raw > 0 ? raw : 0;
}

function toSafeNonNegativeNumber(raw: unknown): number {
  if (typeof raw !== 'number' && typeof raw !== 'string') return NaN;
  if (typeof raw === 'string') {
    const cleaned = raw.replace(LEADERBOARD_CONTROL_CHAR_RE, '').trim();
    if (!cleaned || cleaned.length > 32 || /^[+-]?0[xbo]/i.test(cleaned)) {
      return NaN;
    }
    const n = Number(cleaned);
    return Number.isFinite(n) && n >= 0 ? n : NaN;
  }
  return Number.isFinite(raw) && raw >= 0 ? raw : NaN;
}

/**
 * The spec fields a client that ranks or pairs products, such as the
 * leaderboard and the compare picker's popular pairs, keeps instead of the
 * whole spec sheet (DOS/Rate#1515). The scores no longer read specs
 * (DOS/Rate#1143); a test checks this file reads none.
 */
export const LEADERBOARD_SPEC_FIELDS = {
  battery: ['capacity_mah', 'charging', 'fast_charging_w'],
  camera: ['front_camera', 'second_camera'],
  connectivity: ['bluetooth', 'location', 'sensors'],
  design: ['resistance', 'weight_g'],
  display: ['protection', 'refresh_rate_hz', 'type'],
  hardware: ['chipset', 'ram_gb'],
  multimedia: ['audio_features', 'loudspeaker'],
} as const satisfies Partial<Record<keyof ProductSpecifications, string[]>>;

/** A spec sheet cut to what the scores read, plus the category slug. */
export function leaderboardSpecsOnly(specs: unknown): ProductSpecifications {
  if (!specs || typeof specs !== 'object' || Array.isArray(specs)) {
    return {} as ProductSpecifications;
  }
  const source = specs as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  if (typeof source.category_slug === 'string') {
    out.category_slug = source.category_slug;
  }
  for (const [group, fields] of Object.entries(LEADERBOARD_SPEC_FIELDS)) {
    const block = source[group];
    if (!block || typeof block !== 'object' || Array.isArray(block)) continue;
    const kept: Record<string, unknown> = {};
    for (const field of fields) {
      const value = (block as Record<string, unknown>)[field];
      if (value !== undefined) kept[field] = value;
    }
    if (Object.keys(kept).length > 0) out[group] = kept;
  }
  return out as ProductSpecifications;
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
    return LEADERBOARD_SCORE_CRITERIA.filter((c) => c !== 'screen');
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
    categorySlug === 'chains'
  ) {
    return ['value'];
  }
  if (
    categorySlug === 'real-estate-developers' ||
    categorySlug === 'real-estate-contractors' ||
    categorySlug === 'banks' ||
    categorySlug === 'bank-branches' ||
    categorySlug === 'hosting-providers' ||
    categorySlug === 'telecom-providers'
  ) {
    return [];
  }
  return LEADERBOARD_SCORE_CRITERIA;
}

// The stored keys each legacy criterion reads from criteria_scores and
// expert_criteria_scores.
const CRITERION_SCORE_KEYS: Record<LeaderboardScoreCriterion, string[]> = {
  screen: ['screen', 'display', 'man_hinh', 'design', 'comfort'],
  performance: ['performance', 'hardware', 'hieu_nang', 'connectivity'],
  camera: ['camera', 'audio', 'multimedia', 'sound', 'sensors'],
  battery: ['battery', 'pin', 'endurance'],
  value: ['value', 'price_value', 'dang_tien', 'price'],
};

/**
 * Canonical v7/v8 criterion keys for a category from `@repo/shared-data/rules`.
 */
export function categoryCriteriaForSlug(
  categorySlug: CanonicalCategorySlug | string | null | undefined
): readonly RatingCriterionKey[] {
  return getRatingCriteria(categorySlug).map((criterion) => criterion.key);
}

function categoryCriterionAliases(
  categorySlug: string,
  key: RatingCriterionKey
): readonly string[] {
  switch (key) {
    case 'display':
      return categorySlug === 'earbuds' ? [] : ['screen', 'man_hinh'];
    case 'sound':
      return categorySlug === 'earbuds'
        ? ['screen', 'audio', 'multimedia']
        : ['audio', 'multimedia'];
    case 'anc':
      return categorySlug === 'earbuds' ? ['camera'] : [];
    case 'health':
      return categorySlug === 'smartwatches' ? ['sensors'] : [];
    case 'apps':
      return categorySlug === 'smartwatches' ? ['connectivity'] : [];
    case 'performance':
      return ['hardware', 'hieu_nang'];
    case 'battery':
      return ['pin', 'endurance'];
    case 'value':
      return ['price_value', 'dang_tien', 'price'];
    case 'price':
      return ['value', 'price_value', 'dang_tien'];
    default:
      return [];
  }
}

/** Writers a criterion score needs to be shown, and to rank (D9). */
export const CRITERION_SHOW_WRITERS = 3;
export const CRITERION_RANK_WRITERS = 5;

function plainRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function ownEntry(record: Record<string, unknown>, key: string): unknown {
  return Object.prototype.hasOwnProperty.call(record, key)
    ? record[key]
    : undefined;
}

function readCriterionScoreFromStores(
  community: Record<string, unknown>,
  expert: Record<string, unknown>,
  keys: readonly string[],
  minWriters: number
): number | null {
  for (const k of keys) {
    const entry = plainRecord(ownEntry(community, k));
    const writers = toSafePositiveNumber(entry.writers);
    const score = toSafePositiveNumber(entry.score);
    if (writers >= minWriters && score > 0 && score <= 5) {
      return score;
    }
  }
  for (const k of keys) {
    const v = toSafePositiveNumber(ownEntry(expert, k));
    if (v > 0 && v <= 10) {
      return clampScore5(v > 5 ? v / 2 : v);
    }
  }
  return null;
}

/**
 * A product's per-criterion scores on its category's v7/v8 criteria
 * (`getRatingCriteria`), reading canonical keys first and falling back to
 * historical legacy key aliases (`screen`, `hardware`, `man_hinh`, etc.).
 */
export function computeCategoryCriteriaScores(
  item: MasterProduct,
  minWriters: number = CRITERION_SHOW_WRITERS,
  categorySlugOverride?: CanonicalCategorySlug | string | null
): CategoryCriteriaBreakdown {
  const safeItem = (
    item && typeof item === 'object' && !Array.isArray(item) ? item : {}
  ) as MasterProduct;
  const effectiveMinWriters =
    Number.isFinite(minWriters) && minWriters > 0
      ? minWriters
      : CRITERION_SHOW_WRITERS;
  const community = plainRecord(safeItem.criteria_scores);
  const expert = plainRecord(safeItem.expert_criteria_scores);
  const rawOverride =
    typeof categorySlugOverride === 'string'
      ? categorySlugOverride.replace(LEADERBOARD_CONTROL_CHAR_RE, '').trim()
      : '';
  const categorySlug = rawOverride
    ? rawOverride.toLowerCase()
    : getMasterProductCategorySlug(safeItem);

  const out: CategoryCriteriaBreakdown = {};
  for (const criterion of getRatingCriteria(categorySlug)) {
    const keys = [
      criterion.key,
      ...categoryCriterionAliases(categorySlug, criterion.key),
    ];
    out[criterion.key] = readCriterionScoreFromStores(
      community,
      expert,
      keys,
      effectiveMinWriters
    );
  }
  return out;
}

/**
 * A product's per-criterion scores, out of 5, from the scores stored for each
 * criterion only. A criterion with no stored score, or one that does not
 * apply to the category, is null: it is never derived from the star rating,
 * the specs or the price, which made every well-rated product score 5.00
 * and tie (DOS/Rate#1143).
 *
 * The reviewers' score (`criteria_scores`, DOS/Rate#1545) counts when at
 * least `minWriters` wrote it; otherwise the expert score stands.
 */
export function computeJReviewsCriteriaScores(
  item: MasterProduct,
  minWriters: number = CRITERION_SHOW_WRITERS
): LeaderboardCriteriaBreakdown {
  const safeItem = (
    item && typeof item === 'object' && !Array.isArray(item) ? item : {}
  ) as MasterProduct;
  const effectiveMinWriters =
    Number.isFinite(minWriters) && minWriters > 0
      ? minWriters
      : CRITERION_SHOW_WRITERS;
  const community = plainRecord(safeItem.criteria_scores);
  const expert = plainRecord(safeItem.expert_criteria_scores);
  const applies = leaderboardCriteriaForCategory(
    getMasterProductCategorySlug(safeItem)
  );

  const read = (criterion: LeaderboardScoreCriterion): number | null => {
    if (!applies.includes(criterion)) return null;
    return readCriterionScoreFromStores(
      community,
      expert,
      CRITERION_SCORE_KEYS[criterion],
      effectiveMinWriters
    );
  };

  return {
    screen: read('screen'),
    performance: read('performance'),
    camera: read('camera'),
    battery: read('battery'),
    value: read('value'),
  };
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
  let sum = 0;
  let weightSum = 0;
  for (const c of only) {
    const score = criteria?.[c];
    const weight = weights?.[c];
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
  return weightSum > 0 ? roundScore(sum / weightSum, 2) : null;
}

/** The criteria both products have a score for. */
export function sharedScoredCriteria(
  a: LeaderboardCriteriaBreakdown,
  b: LeaderboardCriteriaBreakdown
): LeaderboardScoreCriterion[] {
  return LEADERBOARD_SCORE_CRITERIA.filter(
    (c) => (a?.[c] ?? 0) > 0 && (b?.[c] ?? 0) > 0
  );
}

/** Filtered-review counts per master id, as read from stored reviews. */
export type FilteredReviewCountsByMaster = Readonly<Record<string, number>>;

export function scoreMasterProductForLeaderboard(
  item: MasterProduct,
  criterion: CategoryLeaderboardCriterionKey = 'combined',
  filteredReviewCounts?: FilteredReviewCountsByMaster | null
): Omit<ScoredLeaderboardItem, 'rank'> {
  const safeItem = (
    item && typeof item === 'object' && !Array.isArray(item) ? item : {}
  ) as MasterProduct;
  const safeCriterion = normalizeLeaderboardCriterion(criterion);
  const categorySlug = getMasterProductCategorySlug(safeItem);
  const categoryPath = getCategoryRouteHref(categorySlug);
  // An Item's row links to the Item (DOS/Rate#1155).
  const productHref = getMasterProductHref({
    ...safeItem,
    slug: catalogRowSlug(safeItem as ItemCatalogRow),
  });
  const thumbnail =
    resolveProductImageUrl({
      slug: safeItem.slug,
      name: safeItem.name,
      model: safeItem.model,
      category_id: safeItem.category_id,
      metadata: safeItem.metadata,
      thumbnail: safeItem.thumbnail,
      images: safeItem.images,
    }) || '/img/devices/apple-iphone-16-pro-max-256gb.jpg';

  // The rating every page shows (D3): the stored Bayesian score, kept
  // unrounded so a page rounds once, else the weighted user rating, then the
  // marketplace average, each read as the pages read them (DOS/Rate#1545).
  const userScore5 = resolveCompareEffectiveUserRating(safeItem);

  const rawExpert = toSafePositiveNumber(safeItem.expert_rating);
  const expertScore10: number | null =
    Number.isFinite(rawExpert) && rawExpert > 0 && rawExpert <= 10
      ? roundScore(Math.min(10, rawExpert > 5 ? rawExpert : rawExpert * 2), 1)
      : null;
  const expertScore5: number | null =
    expertScore10 != null ? roundScore(expertScore10 / 2, 2) : null;

  // Only real criterion scores join the composite; a product without them
  // ranks on its user and expert scores alone (DOS/Rate#1143). Ranking reads
  // the scores past the ranking threshold only (D9).
  const criteria = computeJReviewsCriteriaScores(safeItem);
  const rankCriteria = computeJReviewsCriteriaScores(
    safeItem,
    CRITERION_RANK_WRITERS
  );
  const categoryCriteria = computeCategoryCriteriaScores(
    safeItem,
    CRITERION_SHOW_WRITERS,
    categorySlug
  );
  const rankCategoryCriteria = computeCategoryCriteriaScores(
    safeItem,
    CRITERION_RANK_WRITERS,
    categorySlug
  );
  const categoryKeys = categoryCriteriaForSlug(categorySlug);
  const criteriaValues = categoryKeys
    .map((c) => rankCategoryCriteria[c])
    .filter((v): v is number => v != null && v > 0);
  const criteriaAvg =
    criteriaValues.length > 0
      ? criteriaValues.reduce((a, b) => a + b, 0) / criteriaValues.length
      : 0;

  let combinedScore5 = 0;
  if (userScore5 > 0 && expertScore5 != null) {
    combinedScore5 =
      criteriaAvg > 0
        ? clampScore5(
            userScore5 * 0.45 + expertScore5 * 0.35 + criteriaAvg * 0.2
          )
        : clampScore5(userScore5 * 0.6 + expertScore5 * 0.4);
  } else if (userScore5 > 0) {
    combinedScore5 =
      criteriaAvg > 0
        ? clampScore5(userScore5 * 0.8 + criteriaAvg * 0.2)
        : userScore5;
  } else if (expertScore5 != null) {
    combinedScore5 =
      criteriaAvg > 0
        ? clampScore5(expertScore5 * 0.8 + criteriaAvg * 0.2)
        : expertScore5;
  } else if (criteriaAvg > 0) {
    combinedScore5 = clampScore5(criteriaAvg);
  }

  // The overall view shows the one rating (D3); the composite only breaks
  // ties. A criterion view ranks on scores past the ranking threshold (D9).
  let activeScore5 = userScore5;
  if (safeCriterion === 'expert') activeScore5 = expertScore5 ?? 0;
  else if (safeCriterion !== 'combined' && safeCriterion !== 'user') {
    const categoryScore = isRatingCriterionKey(safeCriterion)
      ? ownEntry(rankCategoryCriteria as Record<string, unknown>, safeCriterion)
      : undefined;
    const legacyScore = Object.prototype.hasOwnProperty.call(
      rankCriteria,
      safeCriterion
    )
      ? ownEntry(rankCriteria as Record<string, unknown>, safeCriterion)
      : undefined;
    const resolvedCategoryScore =
      typeof categoryScore === 'number' && Number.isFinite(categoryScore)
        ? categoryScore
        : null;
    const resolvedLegacyScore =
      typeof legacyScore === 'number' && Number.isFinite(legacyScore)
        ? legacyScore
        : null;
    activeScore5 = resolvedCategoryScore ?? resolvedLegacyScore ?? 0;
  }

  const rawAuthentic = toSafeNonNegativeNumber(safeItem.authentic_review_count);
  const rawTotal = toSafePositiveNumber(safeItem.total_reviews);
  const safeTotal =
    rawTotal > 0
      ? Math.min(Math.floor(rawTotal), MAX_LEADERBOARD_COUNT_CEILING)
      : 0;
  const authenticReviewCount =
    Number.isFinite(rawAuthentic) && rawAuthentic >= 0
      ? Math.min(Math.floor(rawAuthentic), MAX_LEADERBOARD_COUNT_CEILING)
      : safeTotal;
  // Only reviews Rate.vn stored and the analyser excluded. total_reviews is
  // the marketplaces' own rating count, so total minus authentic is not a
  // number of blocked reviews (DOS/Rate#1139).
  const filteredNoiseReviewCount = readFilteredReviewCount(
    filteredReviewCounts,
    safeItem.id
  );

  const itemCurrency = resolveListingPriceCurrency({ master: safeItem });
  const rawMinPrice = toSafePositiveNumber(safeItem.min_price);
  const sanitizedMinPrice =
    rawMinPrice > 0 && rawMinPrice <= 1_000_000_000
      ? sanitizeCurrencyPriceValue(rawMinPrice, itemCurrency)
      : 0;
  const minPrice =
    sanitizedMinPrice > 0 && sanitizedMinPrice <= 1_000_000_000
      ? sanitizedMinPrice
      : 0;
  const rawMaxPrice = toSafePositiveNumber(safeItem.max_price);
  const sanitizedMaxPrice =
    rawMaxPrice > 0 && rawMaxPrice <= 1_000_000_000
      ? sanitizeCurrencyPriceValue(rawMaxPrice, itemCurrency)
      : 0;
  const maxPrice =
    sanitizedMaxPrice > 0 && sanitizedMaxPrice <= 1_000_000_000
      ? Math.max(minPrice, sanitizedMaxPrice)
      : minPrice;
  const rawMerchantCount = toSafePositiveNumber(safeItem.merchant_count);
  const merchantCount =
    rawMerchantCount > 0
      ? Math.min(Math.floor(rawMerchantCount), MAX_LEADERBOARD_COUNT_CEILING)
      : 0;

  return {
    slug: sanitizeLeaderboardSlug(safeItem.slug),
    name: sanitizeLeaderboardText(safeItem.name, 300),
    brand: sanitizeLeaderboardText(safeItem.brand, 128),
    model: sanitizeLeaderboardText(safeItem.model, 256),
    categorySlug,
    categoryPath,
    productHref,
    thumbnail,
    userScore5,
    expertScore10,
    combinedScore5,
    activeScore5,
    activeScore10:
      safeCriterion === 'expert'
        ? (expertScore10 ?? 0)
        : roundScore(displayedScore5(activeScore5) * 2, 1),
    authenticReviewCount,
    filteredNoiseReviewCount,
    minPrice,
    maxPrice,
    merchantCount,
    criteria,
    rankCriteria,
    categoryCriteria,
    rankCategoryCriteria,
    product: safeItem,
  };
}

// A score as the page shows it: one decimal, rounded once (D3). Defined with
// the star display, re-exported here for the callers that already import it.
export { displayedScore5 };

function readFilteredReviewCount(
  counts: FilteredReviewCountsByMaster | null | undefined,
  masterId: unknown
): number {
  if (!counts || typeof counts !== 'object' || typeof masterId !== 'string') {
    return 0;
  }
  if (!Object.prototype.hasOwnProperty.call(counts, masterId)) return 0;
  const raw = Number(counts[masterId]);
  return Number.isFinite(raw) && raw > 0
    ? Math.min(Math.floor(raw), MAX_LEADERBOARD_COUNT_CEILING)
    : 0;
}

export function rankMasterProductsForLeaderboard(
  products: MasterProduct[],
  options?: {
    category?: CanonicalCategorySlug | 'all';
    criterion?: CategoryLeaderboardCriterionKey;
    priceSegment?: LeaderboardPriceSegment;
    brand?: string;
    query?: string;
    limit?: number;
    filteredReviewCounts?: FilteredReviewCountsByMaster | null;
  }
): ScoredLeaderboardItem[] {
  const safeOptions =
    options && typeof options === 'object' && !Array.isArray(options)
      ? options
      : undefined;
  const rawCategory = safeOptions?.category;
  const category: CanonicalCategorySlug | 'all' =
    typeof rawCategory === 'string' &&
    rawCategory
      .replace(/\p{Cc}+/gu, '')
      .trim()
      .toLowerCase() === 'all'
      ? 'all'
      : normalizeLeaderboardCategory(rawCategory);
  const criterion = normalizeLeaderboardCriterion(safeOptions?.criterion);
  const priceSegment = normalizeLeaderboardPriceSegment(
    safeOptions?.priceSegment
  );
  const brand =
    sanitizeLeaderboardText(safeOptions?.brand ?? 'all', 128) || 'all';
  const q = sanitizeLeaderboardText(
    safeOptions?.query ?? '',
    256
  ).toLowerCase();

  const safeProducts = Array.isArray(products)
    ? products
        .filter((p): p is MasterProduct =>
          Boolean(p && typeof p === 'object' && !Array.isArray(p))
        )
        .slice(0, MAX_LEADERBOARD_PRODUCTS_SCAN)
    : [];

  const filtered = safeProducts
    .map((item) =>
      scoreMasterProductForLeaderboard(
        item,
        criterion,
        safeOptions?.filteredReviewCounts
      )
    )
    .filter((entry) => {
      if (category !== 'all' && entry.categorySlug !== category) {
        return false;
      }
      if (criterion === 'expert' && entry.expertScore10 == null) {
        return false;
      }
      if (criterion === 'user' && entry.userScore5 <= 0) {
        return false;
      }
      // The overall view keeps a product with no rating yet but an expert
      // score: it ranks after every rated one, by the composite.
      if (
        criterion === 'combined'
          ? entry.combinedScore5 <= 0
          : entry.activeScore5 <= 0
      ) {
        return false;
      }
      if (
        brand !== 'all' &&
        entry.brand.toLowerCase() !== brand.toLowerCase()
      ) {
        return false;
      }
      if (priceSegment !== 'all') {
        if (entry.minPrice <= 0) {
          return false;
        }
        if (priceSegment === 'under15m' && entry.minPrice >= 15_000_000) {
          return false;
        }
        if (
          priceSegment === '15to25m' &&
          (entry.minPrice < 15_000_000 || entry.minPrice > 25_000_000)
        ) {
          return false;
        }
        if (priceSegment === 'over25m' && entry.minPrice <= 25_000_000) {
          return false;
        }
      }
      if (q) {
        const keySpecs = (entry.product.key_specs || {}) as KeySpecs;
        const hay = [
          entry.name,
          entry.brand,
          entry.model,
          entry.slug,
          entry.product.model_key || '',
          keySpecs.chip || '',
          keySpecs.screen || '',
        ]
          .join(' ')
          .toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    })
    .sort((a, b) => {
      // The rating views rank by the score as shown, so two products showing
      // 4.6 never rank by a hidden decimal; the composite breaks the tie (D3).
      const ratingView = criterion === 'combined' || criterion === 'user';
      const shownA = ratingView
        ? displayedScore5(a.activeScore5)
        : a.activeScore5;
      const shownB = ratingView
        ? displayedScore5(b.activeScore5)
        : b.activeScore5;
      if (shownB !== shownA) {
        return shownB - shownA;
      }
      if (b.combinedScore5 !== a.combinedScore5) {
        return b.combinedScore5 - a.combinedScore5;
      }
      if (b.authenticReviewCount !== a.authenticReviewCount) {
        return b.authenticReviewCount - a.authenticReviewCount;
      }
      if (a.minPrice > 0 && b.minPrice > 0 && a.minPrice !== b.minPrice) {
        return a.minPrice - b.minPrice;
      }
      if (a.minPrice > 0 && b.minPrice <= 0) {
        return -1;
      }
      if (a.minPrice <= 0 && b.minPrice > 0) {
        return 1;
      }
      return a.slug.localeCompare(b.slug);
    })
    .map((entry, idx) => ({
      ...entry,
      rank: idx + 1,
    }));

  const rawLimit =
    typeof safeOptions?.limit === 'number' ? safeOptions.limit : NaN;
  if (Number.isFinite(rawLimit) && rawLimit >= 1) {
    return filtered.slice(
      0,
      Math.min(Math.floor(rawLimit), MAX_LEADERBOARD_LIMIT)
    );
  }
  return filtered;
}

/**
 * Compute a specific MasterProduct's exact Leaderboard standing within its canonical category
 * across Combined + top performing sub-criteria so ProductDetailView can surface live rank badges.
 */
export function computeProductStandingInCategory(
  targetProduct: MasterProduct,
  categoryProducts: MasterProduct[]
): ProductLeaderboardBadgeInfo[] {
  if (
    !targetProduct ||
    typeof targetProduct !== 'object' ||
    Array.isArray(targetProduct)
  ) {
    return [];
  }
  const targetSlug = sanitizeLeaderboardSlug(targetProduct.slug);
  if (!targetSlug) return [];
  const categorySlug = getMasterProductCategorySlug(targetProduct);
  const safeCategoryProducts = Array.isArray(categoryProducts)
    ? categoryProducts.filter((p): p is MasterProduct =>
        Boolean(p && typeof p === 'object' && !Array.isArray(p))
      )
    : [];
  const peers = safeCategoryProducts.filter(
    (p) => getMasterProductCategorySlug(p) === categorySlug
  );
  if (!peers.some((p) => sanitizeLeaderboardSlug(p.slug) === targetSlug)) {
    peers.push(targetProduct);
  }

  const totalInCategory = peers.length;
  const categoryCriteriaKeys = categoryCriteriaForSlug(categorySlug);
  const fallbackLegacyKeys =
    categoryCriteriaKeys.length > 0
      ? []
      : leaderboardCriteriaForCategory(categorySlug);
  const criteriaToCheck: CategoryLeaderboardCriterionKey[] = [
    ...new Set<CategoryLeaderboardCriterionKey>([
      'combined',
      ...categoryCriteriaKeys,
      ...fallbackLegacyKeys,
      'user',
      'expert',
    ]),
  ];

  const badges: ProductLeaderboardBadgeInfo[] = [];

  for (const crit of criteriaToCheck) {
    const ranked = rankMasterProductsForLeaderboard(peers, {
      category: categorySlug,
      criterion: crit,
    });
    const found = ranked.find((r) => r.slug === targetSlug);
    if (!found) continue;
    // A criterion ranks only the products with a real score on it, and needs
    // at least two of them: "#1 of 1" is not a ranking (DOS/Rate#1143).
    if (crit !== 'combined' && ranked.length < 2) continue;

    // Always include overall combined rank; also include top-3 sub-criteria ranks
    if (crit === 'combined' || found.rank <= 3) {
      badges.push({
        criterion: crit,
        rank: found.rank,
        totalInCategory: crit === 'combined' ? totalInCategory : ranked.length,
        score5: found.activeScore5,
        score10: found.activeScore10,
        categorySlug,
      });
    }
  }

  return badges.slice(0, 4);
}

export interface Flagship1v1BattlePair {
  versusSlug: string;
  versusHref: string;
  categorySlug: CanonicalCategorySlug;
  productA: ScoredLeaderboardItem;
  productB: ScoredLeaderboardItem;
  winnerSlug: string | null;
  scoreDelta5: number;
  priceDeltaVnd: number;
}

/**
 * Deterministically build curated 1v1 Head-to-Head Flagship Showdown pairs
 * strictly within the same canonical category (#1 vs #2, #1 vs #3, #2 vs #3, #3 vs #4)
 * for `/compare`, `/leaderboard`, and dynamic `sitemap.xml`.
 */
export function buildPopular1v1BattlesForCategory(
  products: MasterProduct[],
  category: CanonicalCategorySlug,
  maxPairs: number = 3
): Flagship1v1BattlePair[] {
  const safeCategory = normalizeLeaderboardCategory(category);
  const safeMaxPairs =
    typeof maxPairs === 'number' && Number.isFinite(maxPairs) && maxPairs >= 0
      ? Math.min(Math.floor(maxPairs), 20)
      : 3;
  if (safeMaxPairs === 0) return [];
  const ranked = rankMasterProductsForLeaderboard(products, {
    category: safeCategory,
    criterion: 'combined',
  });
  if (ranked.length < 2) return [];

  const candidateIndices: Array<[number, number]> = [
    [0, 1],
    [0, 2],
    [1, 2],
    [2, 3],
    [0, 3],
  ];

  const pairs: Flagship1v1BattlePair[] = [];
  for (const [idxA, idxB] of candidateIndices) {
    if (pairs.length >= safeMaxPairs) break;
    const itemA = ranked[idxA];
    const itemB = ranked[idxB];
    if (
      !itemA ||
      !itemB ||
      !itemA.slug ||
      !itemB.slug ||
      itemA.slug === itemB.slug
    )
      continue;

    // The page each row links to names the versus side: its Item under the
    // Item model, so the link needs no 308 hop (DOS/Rate#1275).
    const sideSlug = (item: typeof itemA) =>
      item.productHref.split('/').pop() || item.slug;
    // One URL per pair, sides sorted (DOS/Rate#1367).
    const [firstSide, secondSide] = canonicalVersusOrder(
      sideSlug(itemA),
      sideSlug(itemB)
    );
    const versusSlug = `${firstSide}-vs-${secondSide}`;
    // The rating as shown decides the pair; the composite breaks a tie (D3).
    const shownA = displayedScore5(itemA.userScore5);
    const shownB = displayedScore5(itemB.userScore5);
    const scoreDelta5 = roundScore(Math.abs(shownA - shownB), 1);
    const priceDeltaVnd =
      itemA.minPrice > 0 && itemB.minPrice > 0
        ? Math.abs(itemA.minPrice - itemB.minPrice)
        : 0;
    const winnerSlug =
      shownA > shownB
        ? itemA.slug
        : shownB > shownA
          ? itemB.slug
          : itemA.combinedScore5 > itemB.combinedScore5
            ? itemA.slug
            : itemB.combinedScore5 > itemA.combinedScore5
              ? itemB.slug
              : null;

    pairs.push({
      versusSlug,
      versusHref: `/compare/${versusSlug}`,
      categorySlug: safeCategory,
      productA: itemA,
      productB: itemB,
      winnerSlug,
      scoreDelta5,
      priceDeltaVnd,
    });
  }

  return pairs;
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

/**
 * Orders a cross-category leaderboard pool by the shown rating
 * (`displayedScore5`) then composite (`combinedScore5`), matching the visible
 * ranking, and builds the top-N JSON-LD `ItemList` entries (DOS/Rate#1647).
 */
export function buildLeaderboardItemListElements(
  products: MasterProduct[],
  siteUrl: string,
  filteredReviewCounts?: FilteredReviewCountsByMaster | null,
  maxItems = 15
): {
  orderedProducts: MasterProduct[];
  itemListElements: Array<{
    '@type': 'ListItem';
    position: number;
    name: string;
    url: string;
  }>;
} {
  const safeAll = Array.isArray(products) ? products : [];
  const ranked = rankMasterProductsForLeaderboard(safeAll, {
    category: 'all',
    criterion: 'combined',
    filteredReviewCounts,
  });
  const rankedSet = new Set(ranked.map((entry) => entry.product));
  const orderedProducts = [
    ...ranked.map((entry) => entry.product),
    ...safeAll.filter((p) => !rankedSet.has(p)),
  ];
  const base = siteUrl.replace(/\/$/, '');
  const limit = Number.isFinite(maxItems)
    ? Math.max(0, Math.floor(maxItems))
    : 15;
  const itemListElements = ranked.slice(0, limit).map((entry, index) => ({
    '@type': 'ListItem' as const,
    position: index + 1,
    name: entry.product.name,
    url: `${base}${getMasterProductHref({
      ...entry.product,
      slug: catalogRowSlug(entry.product as ItemCatalogRow),
    })}`,
  }));
  return { orderedProducts, itemListElements };
}
