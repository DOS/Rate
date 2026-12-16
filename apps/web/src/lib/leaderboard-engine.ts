import {
  catalogRowSlug,
  getCategoryRouteHref,
  getMasterProductCategorySlug,
  getMasterProductHref,
  normalizeCompareFiveStarRating,
  resolveCompareEffectiveUserRating,
  resolveListingPriceCurrency,
  resolveProductImageUrl,
  resolveStoredRatingScore,
} from './rate-domain-shell';
import { sanitizeCurrencyPriceValue } from './locale-format';
import type { ItemCatalogRow } from './item-directory';
import { canonicalVersusOrder } from './item-compare';
import { displayedScore5, roundScore } from './rating-display';
import {
  filterExpertCriteriaScoresForOrigin,
  isRecordAutomatedBenchmarkOnly,
  isSubjectiveAutomatedBenchmarkCriterion,
  readExpertScoreOrigin,
  type ExpertScoreOrigin,
} from './expert-citations';
import type { CanonicalCategorySlug, MasterProduct } from './rate-api';
import type { ProductSpecifications } from '@repo/shared-data';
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
  expertScoreOrigin?: ExpertScoreOrigin | null;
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
  'hospitals-clinics',
  'schools',
] as const;

const VALID_LEADERBOARD_CATEGORY_SET: ReadonlySet<string> = new Set(
  VALID_LEADERBOARD_CATEGORIES
);
const VALID_LEADERBOARD_CRITERION_SET: ReadonlySet<string> = new Set(
  VALID_LEADERBOARD_CRITERIA
);

const MAX_LEADERBOARD_COUNT_CEILING = 10_000_000;
const MAX_LEADERBOARD_PRODUCTS_SCAN = 5_000;
const MAX_LEADERBOARD_LIMIT = 500;
const MAX_WEIGHTED_CRITERIA_KEYS = 1_000;
const LEADERBOARD_CONTROL_CHAR_RE = /\p{Cc}/gu;
const LONE_SURROGATE_RE =
  /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g;
const HAS_LONE_SURROGATE_RE =
  /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;
const ARRAY_INDEX_RE = /^(?:0|[1-9]\d*)$/;
const UNSAFE_OBJECT_KEYS: ReadonlySet<string> = new Set([
  '__proto__',
  'constructor',
  'prototype',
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

function readBoundedOwnPlainRecords(
  raw: unknown,
  limit: number
): MasterProduct[] {
  const out: MasterProduct[] = [];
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
      if (isPlainRecord(entry)) {
        appendItem(out, entry as unknown as MasterProduct);
      }
    } catch {
      // Ignore throwing getters on individual array slots.
    }
  }
  return out;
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

function normalizeZero(value: number): number {
  return Object.is(value, -0) ? 0 : value;
}

export function normalizeLeaderboardCategory(
  raw?: string | null
): CanonicalCategorySlug {
  if (typeof raw !== 'string' || HAS_LONE_SURROGATE_RE.test(raw)) {
    return 'smartphones';
  }
  const cleaned = raw
    .replace(LEADERBOARD_CONTROL_CHAR_RE, '')
    .toLowerCase()
    .trim() as CanonicalCategorySlug;
  if (VALID_LEADERBOARD_CATEGORY_SET.has(cleaned)) {
    return cleaned;
  }
  return 'smartphones';
}

export function normalizeLeaderboardCriterion(
  raw?: string | null
): CategoryLeaderboardCriterionKey {
  if (typeof raw !== 'string' || HAS_LONE_SURROGATE_RE.test(raw)) {
    return 'combined';
  }
  const cleaned = raw
    .replace(LEADERBOARD_CONTROL_CHAR_RE, '')
    .toLowerCase()
    .trim();
  if (UNSAFE_OBJECT_KEYS.has(cleaned)) {
    return 'combined';
  }
  if (VALID_LEADERBOARD_CRITERION_SET.has(cleaned)) {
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
  if (typeof raw !== 'string' || HAS_LONE_SURROGATE_RE.test(raw)) {
    return 'all';
  }
  const cleaned = raw
    .replace(LEADERBOARD_CONTROL_CHAR_RE, '')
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

function sanitizeLeaderboardText(raw: unknown, maxLen: number): string {
  if (typeof raw !== 'string') return '';
  return raw
    .replace(LONE_SURROGATE_RE, '')
    .replace(LEADERBOARD_CONTROL_CHAR_RE, '')
    .trim()
    .slice(0, maxLen)
    .replace(LONE_SURROGATE_RE, '');
}

function sanitizeLeaderboardSlug(raw: unknown): string {
  if (typeof raw !== 'string' || HAS_LONE_SURROGATE_RE.test(raw)) return '';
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
  return normalizeZero(roundScore(Math.min(5.0, value), 2));
}

function toSafePositiveNumber(raw: unknown): number {
  if (typeof raw !== 'number' && typeof raw !== 'string') return 0;
  if (typeof raw === 'string') {
    if (HAS_LONE_SURROGATE_RE.test(raw)) return 0;
    const cleaned = raw.replace(LEADERBOARD_CONTROL_CHAR_RE, '').trim();
    if (!cleaned || cleaned.length > 32 || /^[+-]?0[xbo]/i.test(cleaned)) {
      return 0;
    }
    const n = Number(cleaned);
    return Number.isFinite(n) && n > 0 ? normalizeZero(n) : 0;
  }
  return Number.isFinite(raw) && raw > 0 ? normalizeZero(raw) : 0;
}

function toSafeNonNegativeNumber(raw: unknown): number {
  if (typeof raw !== 'number' && typeof raw !== 'string') return NaN;
  if (typeof raw === 'string') {
    if (HAS_LONE_SURROGATE_RE.test(raw)) return NaN;
    const cleaned = raw.replace(LEADERBOARD_CONTROL_CHAR_RE, '').trim();
    if (!cleaned || cleaned.length > 32 || /^[+-]?0[xbo]/i.test(cleaned)) {
      return NaN;
    }
    const n = Number(cleaned);
    return Number.isFinite(n) && n >= 0 ? normalizeZero(n) : NaN;
  }
  return Number.isFinite(raw) && raw >= 0 ? normalizeZero(raw) : NaN;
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
  if (!isPlainRecord(specs)) {
    return {} as ProductSpecifications;
  }
  const out: Record<string, unknown> = {};
  const categorySlug = ownEntry(specs, 'category_slug');
  if (
    typeof categorySlug === 'string' &&
    !HAS_LONE_SURROGATE_RE.test(categorySlug)
  ) {
    setOwnProperty(out, 'category_slug', categorySlug);
  }
  for (const [group, fields] of Object.entries(LEADERBOARD_SPEC_FIELDS)) {
    const block = ownEntry(specs, group);
    if (!isPlainRecord(block)) continue;
    const kept: Record<string, unknown> = {};
    let keptCount = 0;
    for (let i = 0; i < fields.length; i += 1) {
      const field = fields[i]!;
      const value = ownEntry(block, field);
      if (value !== undefined) {
        setOwnProperty(kept, field, value);
        keptCount += 1;
      }
    }
    if (keptCount > 0) setOwnProperty(out, group, kept);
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
  let safeSlug: string | undefined;
  if (
    typeof categorySlug === 'string' &&
    !HAS_LONE_SURROGATE_RE.test(categorySlug)
  ) {
    const cleaned = categorySlug
      .replace(LEADERBOARD_CONTROL_CHAR_RE, '')
      .trim()
      .toLowerCase();
    if (cleaned && !UNSAFE_OBJECT_KEYS.has(cleaned)) {
      safeSlug = cleaned;
    }
  }
  const criteria = getRatingCriteria(safeSlug);
  const out: RatingCriterionKey[] = [];
  for (let i = 0; i < criteria.length; i += 1) {
    appendItem(out, criteria[i]!.key);
  }
  return out;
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

function copyOwnPlainRecord(
  value: unknown
): Record<string, unknown> | undefined {
  if (!isPlainRecord(value)) return undefined;
  const out: Record<string, unknown> = {};
  let keys: string[];
  try {
    keys = Object.keys(value);
  } catch {
    return out;
  }
  for (let i = 0; i < keys.length; i += 1) {
    const key = keys[i]!;
    if (UNSAFE_OBJECT_KEYS.has(key)) continue;
    try {
      if (!Object.hasOwn(value, key)) continue;
      setOwnProperty(out, key, value[key]);
    } catch {
      // Ignore throwing getters on individual properties.
    }
  }
  return out;
}

function toSafeProductSnapshot(rawItem: unknown): MasterProduct {
  if (!isPlainRecord(rawItem)) {
    return { slug: '' } as MasterProduct;
  }
  const rawMeta = ownEntry(rawItem, 'metadata');
  const safeMeta = copyOwnPlainRecord(rawMeta);
  if (safeMeta) {
    const metaCategorySlug = ownEntry(rawMeta, 'category_slug');
    if (metaCategorySlug !== undefined) {
      setOwnProperty(safeMeta, 'category_slug', metaCategorySlug);
    }
    const metaCurrency = ownEntry(rawMeta, 'currency');
    if (metaCurrency !== undefined) {
      setOwnProperty(safeMeta, 'currency', metaCurrency);
    }
  }
  const rawSpecs = ownEntry(rawItem, 'specifications');
  let safeSpecs: Record<string, unknown> | undefined;
  if (isPlainRecord(rawSpecs)) {
    safeSpecs = {};
    const specsCategorySlug = ownEntry(rawSpecs, 'category_slug');
    if (specsCategorySlug !== undefined) {
      setOwnProperty(safeSpecs, 'category_slug', specsCategorySlug);
    }
  }
  const rawImages = ownEntry(rawItem, 'images');
  const safeImages = safeIsArray(rawImages)
    ? readBoundedOwnStrings(rawImages, 100)
    : undefined;
  const rawSlug = ownEntry(rawItem, 'slug');
  const rawItemSlug = ownEntry(rawItem, 'item_slug');
  const rawName = ownEntry(rawItem, 'name');
  const rawModel = ownEntry(rawItem, 'model');
  const rawCategoryId = ownEntry(rawItem, 'category_id');
  const rawThumbnail = ownEntry(rawItem, 'thumbnail');
  const rawRatingScore = ownEntry(rawItem, 'rating_score');
  const rawUserRatingWeighted = ownEntry(rawItem, 'user_rating_weighted');
  const rawAverageRating = ownEntry(rawItem, 'average_rating');
  const rawTotalReviews = ownEntry(rawItem, 'total_reviews');
  const rawAuthenticReviews = ownEntry(rawItem, 'authentic_review_count');

  return {
    slug: typeof rawSlug === 'string' ? rawSlug : '',
    ...(typeof rawItemSlug === 'string' ? { item_slug: rawItemSlug } : {}),
    ...(typeof rawName === 'string' ? { name: rawName } : {}),
    ...(typeof rawModel === 'string' ? { model: rawModel } : {}),
    ...(typeof rawCategoryId === 'string'
      ? { category_id: rawCategoryId }
      : {}),
    ...(safeMeta ? { metadata: safeMeta } : {}),
    ...(safeSpecs ? { specifications: safeSpecs } : {}),
    ...(typeof rawThumbnail === 'string' ? { thumbnail: rawThumbnail } : {}),
    ...(safeImages ? { images: safeImages } : {}),
    ...(rawRatingScore !== undefined ? { rating_score: rawRatingScore } : {}),
    ...(rawUserRatingWeighted !== undefined
      ? { user_rating_weighted: rawUserRatingWeighted }
      : {}),
    ...(rawAverageRating !== undefined
      ? { average_rating: rawAverageRating }
      : {}),
    // The marketplace average counts only with reviews behind it (DOS/Rate#2872).
    ...(rawTotalReviews !== undefined
      ? { total_reviews: rawTotalReviews }
      : {}),
    ...(rawAuthenticReviews !== undefined
      ? { authentic_review_count: rawAuthenticReviews }
      : {}),
  } as unknown as MasterProduct;
}

function readCriterionScoreFromStores(
  community: unknown,
  expert: unknown,
  keys: readonly string[],
  minWriters: number,
  expertScale10Only = false
): number | null {
  if (isPlainRecord(community)) {
    for (const k of keys) {
      const entry = ownEntry(community, k);
      if (!isPlainRecord(entry)) continue;
      const writers = toSafePositiveNumber(ownEntry(entry, 'writers'));
      const score = toSafePositiveNumber(ownEntry(entry, 'score'));
      if (writers >= minWriters && score > 0 && score <= 5) {
        return score;
      }
    }
  }
  if (isPlainRecord(expert)) {
    for (const k of keys) {
      const v = toSafePositiveNumber(ownEntry(expert, k));
      if (v > 0 && v <= 10) {
        return clampScore5(expertScale10Only ? v / 2 : v > 5 ? v / 2 : v);
      }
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
  const safeItem = isPlainRecord(item) ? item : null;
  const effectiveMinWriters =
    typeof minWriters === 'number' &&
    Number.isFinite(minWriters) &&
    minWriters > 0
      ? minWriters
      : CRITERION_SHOW_WRITERS;
  const community = safeItem
    ? ownEntry(safeItem, 'criteria_scores')
    : undefined;
  const rawOverride =
    typeof categorySlugOverride === 'string' &&
    !HAS_LONE_SURROGATE_RE.test(categorySlugOverride)
      ? categorySlugOverride
          .replace(LEADERBOARD_CONTROL_CHAR_RE, '')
          .trim()
          .toLowerCase()
      : '';
  const categorySlug =
    rawOverride && !UNSAFE_OBJECT_KEYS.has(rawOverride)
      ? rawOverride
      : getMasterProductCategorySlug(toSafeProductSnapshot(safeItem));
  const isAutomatedOnly = isRecordAutomatedBenchmarkOnly(safeItem);
  const expert = safeItem
    ? filterExpertCriteriaScoresForOrigin(
        ownEntry(safeItem, 'expert_criteria_scores'),
        categorySlug,
        isAutomatedOnly
      )
    : undefined;

  const out: CategoryCriteriaBreakdown = {};
  const criteriaList = getRatingCriteria(categorySlug);
  for (let i = 0; i < criteriaList.length; i += 1) {
    const criterion = criteriaList[i]!;
    const keys = [
      criterion.key,
      ...categoryCriterionAliases(categorySlug, criterion.key),
    ];
    const effectiveExpert =
      isAutomatedOnly &&
      isSubjectiveAutomatedBenchmarkCriterion(categorySlug, criterion.key)
        ? undefined
        : expert;
    setOwnProperty(
      out,
      criterion.key,
      readCriterionScoreFromStores(
        community,
        effectiveExpert,
        keys,
        effectiveMinWriters,
        isAutomatedOnly
      )
    );
  }
  return out;
}

function readJReviewsCriterion(
  applies: ReadonlySet<LeaderboardScoreCriterion>,
  community: unknown,
  expert: unknown,
  criterion: LeaderboardScoreCriterion,
  effectiveMinWriters: number,
  expertScale10Only = false
): number | null {
  if (!applies.has(criterion)) return null;
  return readCriterionScoreFromStores(
    community,
    expert,
    CRITERION_SCORE_KEYS[criterion],
    effectiveMinWriters,
    expertScale10Only
  );
}

function selectJReviewsExpertCriteriaStore(
  expert: unknown,
  isAutomatedOnly: boolean,
  categorySlug: string,
  criterion: LeaderboardScoreCriterion
): unknown {
  return isAutomatedOnly &&
    isSubjectiveAutomatedBenchmarkCriterion(categorySlug, criterion)
    ? undefined
    : expert;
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
  const safeItem = isPlainRecord(item) ? item : null;
  const effectiveMinWriters =
    typeof minWriters === 'number' &&
    Number.isFinite(minWriters) &&
    minWriters > 0
      ? minWriters
      : CRITERION_SHOW_WRITERS;
  const community = safeItem
    ? ownEntry(safeItem, 'criteria_scores')
    : undefined;
  const categorySlug = getMasterProductCategorySlug(
    toSafeProductSnapshot(safeItem)
  );
  const isAutomatedOnly = isRecordAutomatedBenchmarkOnly(safeItem);
  const expert = safeItem
    ? filterExpertCriteriaScoresForOrigin(
        ownEntry(safeItem, 'expert_criteria_scores'),
        categorySlug,
        isAutomatedOnly
      )
    : undefined;
  const applies = new Set<LeaderboardScoreCriterion>(
    leaderboardCriteriaForCategory(categorySlug)
  );

  return {
    screen: readJReviewsCriterion(
      applies,
      community,
      selectJReviewsExpertCriteriaStore(
        expert,
        isAutomatedOnly,
        categorySlug,
        'screen'
      ),
      'screen',
      effectiveMinWriters,
      isAutomatedOnly
    ),
    performance: readJReviewsCriterion(
      applies,
      community,
      selectJReviewsExpertCriteriaStore(
        expert,
        isAutomatedOnly,
        categorySlug,
        'performance'
      ),
      'performance',
      effectiveMinWriters,
      isAutomatedOnly
    ),
    camera: readJReviewsCriterion(
      applies,
      community,
      selectJReviewsExpertCriteriaStore(
        expert,
        isAutomatedOnly,
        categorySlug,
        'camera'
      ),
      'camera',
      effectiveMinWriters,
      isAutomatedOnly
    ),
    battery: readJReviewsCriterion(
      applies,
      community,
      selectJReviewsExpertCriteriaStore(
        expert,
        isAutomatedOnly,
        categorySlug,
        'battery'
      ),
      'battery',
      effectiveMinWriters,
      isAutomatedOnly
    ),
    value: readJReviewsCriterion(
      applies,
      community,
      selectJReviewsExpertCriteriaStore(
        expert,
        isAutomatedOnly,
        categorySlug,
        'value'
      ),
      'value',
      effectiveMinWriters,
      isAutomatedOnly
    ),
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

/** Filtered-review counts per master id, as read from stored reviews. */
export type FilteredReviewCountsByMaster = Readonly<Record<string, number>>;

export function scoreMasterProductForLeaderboard(
  item: MasterProduct,
  criterion: CategoryLeaderboardCriterionKey = 'combined',
  filteredReviewCounts?: FilteredReviewCountsByMaster | null
): Omit<ScoredLeaderboardItem, 'rank'> {
  const safeItem = (isPlainRecord(item) ? item : {}) as MasterProduct;
  const snapshot = toSafeProductSnapshot(safeItem);
  const safeCriterion = normalizeLeaderboardCriterion(criterion);
  const categorySlug = getMasterProductCategorySlug(snapshot);
  const categoryPath = getCategoryRouteHref(categorySlug);
  // An Item's row links to the Item (DOS/Rate#1155).
  const productHref = getMasterProductHref({
    ...snapshot,
    slug: catalogRowSlug(snapshot as ItemCatalogRow),
  });
  const rawThumbnail = resolveProductImageUrl({
    slug: snapshot.slug,
    name: snapshot.name,
    model: snapshot.model,
    category_id: snapshot.category_id,
    metadata: snapshot.metadata,
    thumbnail: snapshot.thumbnail,
    images: snapshot.images,
  });
  const thumbnail =
    typeof rawThumbnail === 'string' &&
    rawThumbnail &&
    !HAS_LONE_SURROGATE_RE.test(rawThumbnail)
      ? rawThumbnail
      : '';

  const rawAuthentic = toSafeNonNegativeNumber(
    ownEntry(safeItem, 'authentic_review_count')
  );
  const rawTotal = toSafePositiveNumber(ownEntry(safeItem, 'total_reviews'));
  const safeTotal =
    rawTotal > 0
      ? Math.min(Math.floor(rawTotal), MAX_LEADERBOARD_COUNT_CEILING)
      : 0;
  const authenticReviewCount =
    Number.isFinite(rawAuthentic) && rawAuthentic >= 0
      ? Math.min(Math.floor(rawAuthentic), MAX_LEADERBOARD_COUNT_CEILING)
      : safeTotal;
  // The rating every page shows (D3): the stored Bayesian score, kept
  // unrounded so a page rounds once, else the weighted user rating, then the
  // marketplace average, each read as the pages read them (DOS/Rate#1545).
  // Without a stored score, a weighted user rating or a review that passed
  // the filter, the only value left is the marketplace's own unfiltered
  // average (5.00 on a 34-rating listing whose every review was filtered
  // out). It is not a Rate rating, so the row is unrated and shows no stars
  // (DOS/Rate#3518).
  const rawUserScore5 = resolveCompareEffectiveUserRating(snapshot);
  const hasRateRating =
    authenticReviewCount > 0 ||
    resolveStoredRatingScore(snapshot) > 0 ||
    normalizeCompareFiveStarRating(
      ownEntry(safeItem, 'user_rating_weighted') as
        number | string | null | undefined
    ) > 0;
  const userScore5 =
    typeof rawUserScore5 === 'number' &&
    Number.isFinite(rawUserScore5) &&
    rawUserScore5 > 0 &&
    hasRateRating
      ? normalizeZero(rawUserScore5)
      : 0;

  const rawExpert = toSafePositiveNumber(ownEntry(safeItem, 'expert_rating'));
  const expertScore10: number | null =
    Number.isFinite(rawExpert) && rawExpert > 0 && rawExpert <= 10
      ? normalizeZero(
          roundScore(Math.min(10, rawExpert > 5 ? rawExpert : rawExpert * 2), 1)
        )
      : null;
  const expertScore5: number | null =
    expertScore10 != null
      ? normalizeZero(roundScore(expertScore10 / 2, 2))
      : null;
  const expertScoreOrigin: ExpertScoreOrigin | null =
    expertScore10 != null ? readExpertScoreOrigin(safeItem) : null;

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
  let criteriaSum = 0;
  let criteriaCount = 0;
  for (let i = 0; i < categoryKeys.length; i += 1) {
    const v = ownEntry(rankCategoryCriteria, categoryKeys[i]!);
    if (typeof v === 'number' && Number.isFinite(v) && v > 0) {
      criteriaSum += v;
      criteriaCount += 1;
    }
  }
  const criteriaAvg = criteriaCount > 0 ? criteriaSum / criteriaCount : 0;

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
      ? ownEntry(rankCategoryCriteria, safeCriterion)
      : undefined;
    const legacyScore = ownEntry(rankCriteria, safeCriterion);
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

  // Only reviews Rate.vn stored and the analyser excluded. total_reviews is
  // the marketplaces' own rating count, so total minus authentic is not a
  // number of blocked reviews (DOS/Rate#1139).
  const filteredNoiseReviewCount = readFilteredReviewCount(
    filteredReviewCounts,
    ownEntry(safeItem, 'id')
  );

  const itemCurrency = resolveListingPriceCurrency({ master: snapshot });
  const rawMinPrice = toSafePositiveNumber(ownEntry(safeItem, 'min_price'));
  const sanitizedMinPrice =
    rawMinPrice > 0 && rawMinPrice <= 1_000_000_000
      ? sanitizeCurrencyPriceValue(rawMinPrice, itemCurrency)
      : 0;
  const minPrice =
    sanitizedMinPrice > 0 && sanitizedMinPrice <= 1_000_000_000
      ? sanitizedMinPrice
      : 0;
  const rawMaxPrice = toSafePositiveNumber(ownEntry(safeItem, 'max_price'));
  const sanitizedMaxPrice =
    rawMaxPrice > 0 && rawMaxPrice <= 1_000_000_000
      ? sanitizeCurrencyPriceValue(rawMaxPrice, itemCurrency)
      : 0;
  const maxPrice =
    sanitizedMaxPrice > 0 && sanitizedMaxPrice <= 1_000_000_000
      ? Math.max(minPrice, sanitizedMaxPrice)
      : minPrice;
  const rawMerchantCount = toSafePositiveNumber(
    ownEntry(safeItem, 'merchant_count')
  );
  const merchantCount =
    rawMerchantCount > 0
      ? Math.min(Math.floor(rawMerchantCount), MAX_LEADERBOARD_COUNT_CEILING)
      : 0;

  return {
    slug: sanitizeLeaderboardSlug(ownEntry(safeItem, 'slug')),
    name: sanitizeLeaderboardText(ownEntry(safeItem, 'name'), 300),
    brand: sanitizeLeaderboardText(ownEntry(safeItem, 'brand'), 128),
    model: sanitizeLeaderboardText(ownEntry(safeItem, 'model'), 256),
    categorySlug,
    categoryPath,
    productHref,
    thumbnail,
    userScore5,
    expertScore10,
    ...(expertScoreOrigin ? { expertScoreOrigin } : {}),
    combinedScore5: normalizeZero(combinedScore5),
    activeScore5: normalizeZero(activeScore5),
    activeScore10: normalizeZero(
      safeCriterion === 'expert'
        ? (expertScore10 ?? 0)
        : roundScore(displayedScore5(activeScore5) * 2, 1)
    ),
    authenticReviewCount: normalizeZero(authenticReviewCount),
    filteredNoiseReviewCount: normalizeZero(filteredNoiseReviewCount),
    minPrice: normalizeZero(minPrice),
    maxPrice: normalizeZero(maxPrice),
    merchantCount: normalizeZero(merchantCount),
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
  if (
    !isPlainRecord(counts) ||
    typeof masterId !== 'string' ||
    HAS_LONE_SURROGATE_RE.test(masterId)
  ) {
    return 0;
  }
  const raw = toSafePositiveNumber(ownEntry(counts, masterId));
  return raw > 0 ? Math.min(Math.floor(raw), MAX_LEADERBOARD_COUNT_CEILING) : 0;
}

function getBattleSideSlug(item: ScoredLeaderboardItem): string {
  return item.productHref.split('/').pop() || item.slug;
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
  const safeOptions = isPlainRecord(options) ? options : undefined;
  const rawCategory = safeOptions
    ? ownEntry(safeOptions, 'category')
    : undefined;
  const category: CanonicalCategorySlug | 'all' =
    typeof rawCategory === 'string' &&
    !HAS_LONE_SURROGATE_RE.test(rawCategory) &&
    rawCategory
      .replace(LEADERBOARD_CONTROL_CHAR_RE, '')
      .trim()
      .toLowerCase() === 'all'
      ? 'all'
      : normalizeLeaderboardCategory(
          typeof rawCategory === 'string' ? rawCategory : undefined
        );
  const rawCriterion = safeOptions
    ? ownEntry(safeOptions, 'criterion')
    : undefined;
  const criterion = normalizeLeaderboardCriterion(
    typeof rawCriterion === 'string' ? rawCriterion : undefined
  );
  const rawPriceSegment = safeOptions
    ? ownEntry(safeOptions, 'priceSegment')
    : undefined;
  const priceSegment = normalizeLeaderboardPriceSegment(
    typeof rawPriceSegment === 'string' ? rawPriceSegment : undefined
  );
  const rawBrand = safeOptions ? ownEntry(safeOptions, 'brand') : undefined;
  const brand = sanitizeLeaderboardText(rawBrand ?? 'all', 128) || 'all';
  const rawQuery = safeOptions ? ownEntry(safeOptions, 'query') : undefined;
  const q = sanitizeLeaderboardText(rawQuery ?? '', 256).toLowerCase();
  const rawFilteredCounts = safeOptions
    ? ownEntry(safeOptions, 'filteredReviewCounts')
    : undefined;
  const filteredReviewCounts = isPlainRecord(rawFilteredCounts)
    ? (rawFilteredCounts as FilteredReviewCountsByMaster)
    : undefined;

  const safeProducts = readBoundedOwnPlainRecords(
    products,
    MAX_LEADERBOARD_PRODUCTS_SCAN
  );
  const filtered: Omit<ScoredLeaderboardItem, 'rank'>[] = [];
  const brandLower = brand.toLowerCase();

  for (let i = 0; i < safeProducts.length; i += 1) {
    const entry = scoreMasterProductForLeaderboard(
      safeProducts[i]!,
      criterion,
      filteredReviewCounts
    );
    if (category !== 'all' && entry.categorySlug !== category) {
      continue;
    }
    if (criterion === 'expert' && entry.expertScore10 == null) {
      continue;
    }
    if (criterion === 'user' && entry.userScore5 <= 0) {
      continue;
    }
    // The overall view keeps a product with no rating yet but an expert
    // score: it ranks after every rated one, by the composite.
    if (
      criterion === 'combined'
        ? entry.combinedScore5 <= 0
        : entry.activeScore5 <= 0
    ) {
      continue;
    }
    if (brand !== 'all' && entry.brand.toLowerCase() !== brandLower) {
      continue;
    }
    if (priceSegment !== 'all') {
      if (entry.minPrice <= 0) {
        continue;
      }
      if (priceSegment === 'under15m' && entry.minPrice >= 15_000_000) {
        continue;
      }
      if (
        priceSegment === '15to25m' &&
        (entry.minPrice < 15_000_000 || entry.minPrice > 25_000_000)
      ) {
        continue;
      }
      if (priceSegment === 'over25m' && entry.minPrice <= 25_000_000) {
        continue;
      }
    }
    if (q) {
      const rawKeySpecs = ownEntry(entry.product, 'key_specs');
      const keySpecs = isPlainRecord(rawKeySpecs) ? rawKeySpecs : null;
      const modelKey = sanitizeLeaderboardText(
        ownEntry(entry.product, 'model_key'),
        256
      );
      const chip = keySpecs
        ? sanitizeLeaderboardText(ownEntry(keySpecs, 'chip'), 256)
        : '';
      const screen = keySpecs
        ? sanitizeLeaderboardText(ownEntry(keySpecs, 'screen'), 256)
        : '';
      const hay =
        `${entry.name} ${entry.brand} ${entry.model} ${entry.slug} ${modelKey} ${chip} ${screen}`.toLowerCase();
      if (!hay.includes(q)) continue;
    }
    appendItem(filtered, entry);
  }

  filtered.sort((a, b) => {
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
  });

  const rawLimitOption = safeOptions
    ? ownEntry(safeOptions, 'limit')
    : undefined;
  const rawLimit = typeof rawLimitOption === 'number' ? rawLimitOption : NaN;
  const effectiveLimit =
    Number.isFinite(rawLimit) && rawLimit >= 1
      ? Math.min(Math.floor(rawLimit), MAX_LEADERBOARD_LIMIT, filtered.length)
      : filtered.length;

  const ranked: ScoredLeaderboardItem[] = [];
  for (let idx = 0; idx < effectiveLimit; idx += 1) {
    appendItem(ranked, {
      ...filtered[idx]!,
      rank: idx + 1,
    });
  }
  return ranked;
}

/**
 * Compute a specific MasterProduct's exact Leaderboard standing within its canonical category
 * across Combined + top performing sub-criteria so ProductDetailView can surface live rank badges.
 */
export function computeProductStandingInCategory(
  targetProduct: MasterProduct,
  categoryProducts: MasterProduct[]
): ProductLeaderboardBadgeInfo[] {
  if (!isPlainRecord(targetProduct)) {
    return [];
  }
  const targetSlug = sanitizeLeaderboardSlug(ownEntry(targetProduct, 'slug'));
  if (!targetSlug) return [];
  const categorySlug = getMasterProductCategorySlug(
    toSafeProductSnapshot(targetProduct)
  );
  const safeCategoryProducts = readBoundedOwnPlainRecords(
    categoryProducts,
    MAX_LEADERBOARD_PRODUCTS_SCAN
  );
  const peers: MasterProduct[] = [];
  let hasTarget = false;
  for (let i = 0; i < safeCategoryProducts.length; i += 1) {
    const p = safeCategoryProducts[i]!;
    if (
      getMasterProductCategorySlug(toSafeProductSnapshot(p)) !== categorySlug
    ) {
      continue;
    }
    appendItem(peers, p);
    if (sanitizeLeaderboardSlug(ownEntry(p, 'slug')) === targetSlug) {
      hasTarget = true;
    }
  }
  if (!hasTarget) {
    appendItem(peers, targetProduct);
  }

  const totalInCategory = peers.length;
  const categoryCriteriaKeys = categoryCriteriaForSlug(categorySlug);
  const fallbackLegacyKeys =
    categoryCriteriaKeys.length > 0
      ? []
      : leaderboardCriteriaForCategory(categorySlug);
  const criteriaSet = new Set<CategoryLeaderboardCriterionKey>();
  criteriaSet.add('combined');
  for (let i = 0; i < categoryCriteriaKeys.length; i += 1) {
    criteriaSet.add(categoryCriteriaKeys[i]!);
  }
  for (let i = 0; i < fallbackLegacyKeys.length; i += 1) {
    criteriaSet.add(fallbackLegacyKeys[i]!);
  }
  criteriaSet.add('user');
  criteriaSet.add('expert');

  const badges: ProductLeaderboardBadgeInfo[] = [];

  for (const crit of criteriaSet) {
    if (badges.length >= 4) break;
    const ranked = rankMasterProductsForLeaderboard(peers, {
      category: categorySlug,
      criterion: crit,
    });
    let found: ScoredLeaderboardItem | undefined;
    for (let i = 0; i < ranked.length; i += 1) {
      if (ranked[i]!.slug === targetSlug) {
        found = ranked[i];
        break;
      }
    }
    if (!found) continue;
    // A criterion ranks only the products with a real score on it, and needs
    // at least two of them: "#1 of 1" is not a ranking (DOS/Rate#1143).
    if (crit !== 'combined' && ranked.length < 2) continue;

    // Always include overall combined rank; also include top-3 sub-criteria ranks
    if (crit === 'combined' || found.rank <= 3) {
      appendItem(badges, {
        criterion: crit,
        rank: found.rank,
        totalInCategory: crit === 'combined' ? totalInCategory : ranked.length,
        score5: found.activeScore5,
        score10: found.activeScore10,
        categorySlug,
      });
    }
  }

  return badges;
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
  for (let i = 0; i < candidateIndices.length; i += 1) {
    if (pairs.length >= safeMaxPairs) break;
    const [idxA, idxB] = candidateIndices[i]!;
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
    // One URL per pair, sides sorted (DOS/Rate#1367).
    const [firstSide, secondSide] = canonicalVersusOrder(
      getBattleSideSlug(itemA),
      getBattleSideSlug(itemB)
    );
    const versusSlug = `${firstSide}-vs-${secondSide}`;
    // The rating as shown decides the pair; the composite breaks a tie (D3).
    const shownA = displayedScore5(itemA.userScore5);
    const shownB = displayedScore5(itemB.userScore5);
    const scoreDelta5 = normalizeZero(roundScore(Math.abs(shownA - shownB), 1));
    const priceDeltaVnd = normalizeZero(
      itemA.minPrice > 0 && itemB.minPrice > 0
        ? Math.abs(itemA.minPrice - itemB.minPrice)
        : 0
    );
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

    appendItem(pairs, {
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
  const safeAll = readBoundedOwnPlainRecords(
    products,
    MAX_LEADERBOARD_PRODUCTS_SCAN
  );
  const ranked = rankMasterProductsForLeaderboard(safeAll, {
    category: 'all',
    criterion: 'combined',
    filteredReviewCounts,
  });
  const rankedSet = new Set<MasterProduct>();
  const orderedProducts: MasterProduct[] = [];
  for (let i = 0; i < ranked.length; i += 1) {
    const prod = ranked[i]!.product;
    rankedSet.add(prod);
    appendItem(orderedProducts, prod);
  }
  for (let i = 0; i < safeAll.length; i += 1) {
    const prod = safeAll[i]!;
    if (!rankedSet.has(prod)) {
      appendItem(orderedProducts, prod);
    }
  }
  const safeSiteUrl =
    typeof siteUrl === 'string' && !HAS_LONE_SURROGATE_RE.test(siteUrl)
      ? siteUrl.replace(LEADERBOARD_CONTROL_CHAR_RE, '').trim()
      : '';
  const base = safeSiteUrl.replace(/\/$/, '');
  const limit =
    typeof maxItems === 'number' && Number.isFinite(maxItems)
      ? Math.min(Math.max(0, Math.floor(maxItems)), MAX_LEADERBOARD_LIMIT)
      : 15;
  const itemLimit = Math.min(limit, ranked.length);
  const itemListElements: Array<{
    '@type': 'ListItem';
    position: number;
    name: string;
    url: string;
  }> = [];
  for (let index = 0; index < itemLimit; index += 1) {
    const entry = ranked[index]!;
    const rawName = ownEntry(entry.product, 'name');
    const name =
      typeof rawName === 'string'
        ? rawName
            .replace(LONE_SURROGATE_RE, '')
            .replace(LEADERBOARD_CONTROL_CHAR_RE, '')
            .trim() || entry.name
        : entry.name;
    const snapshot = toSafeProductSnapshot(entry.product);
    appendItem(itemListElements, {
      '@type': 'ListItem' as const,
      position: index + 1,
      name,
      url: `${base}${getMasterProductHref({
        ...snapshot,
        slug: catalogRowSlug(snapshot as ItemCatalogRow),
      })}`,
    });
  }
  return { orderedProducts, itemListElements };
}
