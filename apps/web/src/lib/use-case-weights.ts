/**
 * RTINGS-style category use-case presets, normalized 0..100 custom weight math,
 * per-criterion score extraction, and shareable URL query state (DOS/Rate#1864).
 *
 * Pure client-safe module: zero server-only imports.
 * Preserves Design Rule #1531 D3/D9:
 * - Official `Rate.vn Score` stays unchanged alongside `Your Custom Score`.
 * - Missing or unrated criteria are never fabricated; weights renormalize over
 *   rated criteria or return `null` when none exist.
 * - Decimal-safe rounding matches `weightedCriteriaScore5` (`roundScore(..., 2)`)
 *   and `displayedScore5` (`roundScore(..., 1)`).
 */
import type { MasterProduct } from '@repo/shared-data';
import {
  getRatingCriteria,
  getRatingCriterionLabel,
  getRatingUseCasePresetLabel,
  getRatingUseCasePresets,
  isRatingCriterionKey,
  type RatingCriterion,
  type RatingCriterionKey,
  type RatingUseCasePreset,
  type UseCasePresetId,
} from '@repo/shared-data/rules';
import {
  CRITERION_RANK_WRITERS,
  type LeaderboardCriteriaBreakdown,
  type LeaderboardCriteriaWeights,
} from './leaderboard-engine';
import {
  filterExpertCriteriaScoresForOrigin,
  isRecordAutomatedBenchmarkOnly,
  isSubjectiveAutomatedBenchmarkCriterion,
} from './expert-citations';
import { formatPercent } from './locale-format';
import {
  getMasterProductCategorySlug,
  resolveCompareEffectiveUserRating,
} from './rate-domain-shell';
import { displayedScore5, roundScore } from './rating-display';
import type { PersonaPresetKey } from './versus-score';

export type ActiveWeightMode = UseCasePresetId | 'custom';

export type CategoryCriterionWeights = Partial<
  Record<RatingCriterionKey, number>
>;

export type CategoryCriteriaScores = Partial<
  Record<RatingCriterionKey, number | null>
>;

export interface NormalizedCategoryWeights {
  readonly sliderWeights: Record<RatingCriterionKey, number>;
  readonly normalizedPercent: Record<RatingCriterionKey, number>;
  readonly wasAllZeroReset: boolean;
}

export interface ParsedUseCaseUrlState {
  readonly mode: ActiveWeightMode;
  readonly weights: Record<RatingCriterionKey, number>;
  readonly normalizedPercent: Record<RatingCriterionKey, number>;
}

export interface CustomWeightedScoreResult {
  readonly customScore5: number | null;
  readonly displayedCustomScore5: number | null;
  readonly officialScore5: number;
  readonly displayedOfficialScore5: number;
  readonly ratedCriteriaCount: number;
  readonly totalCriteriaCount: number;
  readonly effectiveSharesPercent: Partial<Record<RatingCriterionKey, number>>;
}

const CONTROL_CHARS_RE = /\p{Cc}+/gu;
const HAS_CONTROL_CHAR_RE = /\p{Cc}/u;
const LONE_SURROGATE_RE =
  /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g;
const HAS_LONE_SURROGATE_RE =
  /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;
const HEX_BIN_OCT_RE = /^[+-]?0[xbo]/i;
const PRESET_SLUG_RE = /^[a-z0-9][a-z0-9_-]{0,39}$/;
const WEIGHT_TOKEN_DECIMAL_RE = /^(?:0|[1-9]\d{0,2})(?:\.\d{1,4})?$/;
const ARRAY_INDEX_RE = /^(?:0|[1-9]\d*)$/;
const MAX_QUERY_PARAM_LEN = 256;
const MAX_SEARCH_LEN = 8_192;
const MAX_LABEL_LEN = 128;
const MAX_LOCALE_LEN = 64;
const MAX_SNAPSHOT_TEXT_LEN = 256;
const MAX_NUMERIC_INPUT_LEN = 64;
const MAX_CRITERION_KEY_LEN = 64;
const MAX_WEIGHT_TOKENS = 16;
const MAX_CRITERIA_INPUT_SCAN = 1_024;
const MAX_PRODUCTS_SCAN = 5_000;

const UNSAFE_OBJECT_KEYS: ReadonlySet<string> = new Set<string>([
  '__proto__',
  'constructor',
  'prototype',
  'toString',
  'valueOf',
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

function ownValue(record: unknown, key: string): unknown {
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

function setSafeKey<V>(target: Record<string, V>, key: string, value: V): void {
  if (UNSAFE_OBJECT_KEYS.has(key)) return;
  setOwnProperty(target, key, value);
}

function appendItem<T>(list: T[], item: T): void {
  setOwnProperty(list, list.length, item);
}

function normalizeZero(value: number): number {
  return Object.is(value, -0) ? 0 : value;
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

function readOwnCriterionKeySet(
  raw: unknown,
  allowedKeys?: ReadonlySet<RatingCriterionKey>
): Set<RatingCriterionKey> {
  const out = new Set<RatingCriterionKey>();
  if (!safeIsArray(raw)) return out;
  const length = safeArrayLength(raw);
  if (length === 0) return out;
  let keys: string[];
  try {
    keys = Object.keys(raw);
  } catch {
    return out;
  }
  const scanLimit = Math.min(keys.length, MAX_CRITERIA_INPUT_SCAN);
  for (let i = 0; i < scanLimit; i += 1) {
    const key = keys[i]!;
    if (!isArrayIndexKey(key, length)) continue;
    try {
      if (!Object.hasOwn(raw, key)) continue;
      const entry = raw[Number(key)];
      if (
        typeof entry === 'string' &&
        entry.length <= MAX_CRITERION_KEY_LEN &&
        !HAS_LONE_SURROGATE_RE.test(entry) &&
        isRatingCriterionKey(entry) &&
        (!allowedKeys || allowedKeys.has(entry))
      ) {
        out.add(entry);
        if (allowedKeys && out.size === allowedKeys.size) break;
      }
    } catch {
      // Ignore throwing getters on individual array slots.
    }
  }
  return out;
}

function readFirstOwnString(raw: readonly unknown[]): string | undefined {
  const length = safeArrayLength(raw);
  if (length === 0) return undefined;
  try {
    if (!Object.hasOwn(raw, '0')) return undefined;
    const first = raw[0];
    return typeof first === 'string' &&
      first.length <= 2048 &&
      !HAS_LONE_SURROGATE_RE.test(first)
      ? first
      : undefined;
  } catch {
    return undefined;
  }
}

function buildCriterionKeys(criteria: readonly RatingCriterion[]): {
  keys: RatingCriterionKey[];
  keySet: Set<RatingCriterionKey>;
} {
  const keys: RatingCriterionKey[] = [];
  const keySet = new Set<RatingCriterionKey>();
  for (let i = 0; i < criteria.length; i += 1) {
    const key = criteria[i]!.key;
    appendItem(keys, key);
    keySet.add(key);
  }
  return { keys, keySet };
}

function resolveEffectiveActiveKeys(
  allKeys: readonly RatingCriterionKey[],
  allKeySet: ReadonlySet<RatingCriterionKey>,
  availableCriteria: unknown
): {
  activeKeys: RatingCriterionKey[];
  activeKeySet: Set<RatingCriterionKey>;
  hasExplicitFilter: boolean;
} {
  const parsed = readOwnCriterionKeySet(availableCriteria, allKeySet);
  if (parsed.size === 0) {
    const fallbackKeys: RatingCriterionKey[] = [];
    for (let i = 0; i < allKeys.length; i += 1) {
      appendItem(fallbackKeys, allKeys[i]!);
    }
    return {
      activeKeys: fallbackKeys,
      activeKeySet: new Set<RatingCriterionKey>(allKeys),
      hasExplicitFilter: false,
    };
  }
  const activeKeys: RatingCriterionKey[] = [];
  for (let i = 0; i < allKeys.length; i += 1) {
    const key = allKeys[i]!;
    if (parsed.has(key)) {
      appendItem(activeKeys, key);
    }
  }
  return {
    activeKeys,
    activeKeySet: parsed,
    hasExplicitFilter: true,
  };
}

function copyWeightsRecord(
  source: Readonly<Record<RatingCriterionKey, number>>,
  orderedKeys: readonly RatingCriterionKey[]
): Record<RatingCriterionKey, number> {
  const out = {} as Record<RatingCriterionKey, number>;
  for (let i = 0; i < orderedKeys.length; i += 1) {
    const key = orderedKeys[i]!;
    const raw = ownValue(source, key);
    setSafeKey(
      out,
      key,
      typeof raw === 'number' && Number.isFinite(raw) ? normalizeZero(raw) : 0
    );
  }
  return out;
}

function toSafeProductSnapshot(rawProduct: unknown): MasterProduct {
  if (!isPlainRecord(rawProduct)) {
    return { slug: '' } as MasterProduct;
  }
  const out: Record<string, unknown> = {};
  const rawSlug = ownValue(rawProduct, 'slug');
  setOwnProperty(
    out,
    'slug',
    typeof rawSlug === 'string' &&
      rawSlug.length <= MAX_SNAPSHOT_TEXT_LEN &&
      !HAS_LONE_SURROGATE_RE.test(rawSlug)
      ? rawSlug
      : ''
  );

  const rawName = ownValue(rawProduct, 'name');
  if (
    typeof rawName === 'string' &&
    rawName.length <= MAX_SNAPSHOT_TEXT_LEN &&
    !HAS_LONE_SURROGATE_RE.test(rawName)
  ) {
    setOwnProperty(out, 'name', rawName);
  }
  const rawModel = ownValue(rawProduct, 'model');
  if (
    typeof rawModel === 'string' &&
    rawModel.length <= MAX_SNAPSHOT_TEXT_LEN &&
    !HAS_LONE_SURROGATE_RE.test(rawModel)
  ) {
    setOwnProperty(out, 'model', rawModel);
  }
  const rawCategoryId = ownValue(rawProduct, 'category_id');
  if (
    typeof rawCategoryId === 'string' &&
    rawCategoryId.length <= MAX_SNAPSHOT_TEXT_LEN &&
    !HAS_LONE_SURROGATE_RE.test(rawCategoryId)
  ) {
    setOwnProperty(out, 'category_id', rawCategoryId);
  }

  const rawMeta = ownValue(rawProduct, 'metadata');
  if (isPlainRecord(rawMeta)) {
    const metaCategorySlug = ownValue(rawMeta, 'category_slug');
    if (
      typeof metaCategorySlug === 'string' &&
      metaCategorySlug.length <= MAX_SNAPSHOT_TEXT_LEN &&
      !HAS_LONE_SURROGATE_RE.test(metaCategorySlug)
    ) {
      const safeMeta: Record<string, unknown> = {};
      setOwnProperty(safeMeta, 'category_slug', metaCategorySlug);
      setOwnProperty(out, 'metadata', safeMeta);
    }
  }

  const rawSpecs = ownValue(rawProduct, 'specifications');
  if (isPlainRecord(rawSpecs)) {
    const specsCategorySlug = ownValue(rawSpecs, 'category_slug');
    if (
      typeof specsCategorySlug === 'string' &&
      specsCategorySlug.length <= MAX_SNAPSHOT_TEXT_LEN &&
      !HAS_LONE_SURROGATE_RE.test(specsCategorySlug)
    ) {
      const safeSpecs: Record<string, unknown> = {};
      setOwnProperty(safeSpecs, 'category_slug', specsCategorySlug);
      setOwnProperty(out, 'specifications', safeSpecs);
    }
  }

  const rawRatingScore = ownValue(rawProduct, 'rating_score');
  if (rawRatingScore !== undefined) {
    setOwnProperty(out, 'rating_score', rawRatingScore);
  }
  const rawUserRatingWeighted = ownValue(rawProduct, 'user_rating_weighted');
  if (rawUserRatingWeighted !== undefined) {
    setOwnProperty(out, 'user_rating_weighted', rawUserRatingWeighted);
  }
  const rawAverageRating = ownValue(rawProduct, 'average_rating');
  if (rawAverageRating !== undefined) {
    setOwnProperty(out, 'average_rating', rawAverageRating);
  }
  const rawTotalReviews = ownValue(rawProduct, 'total_reviews');
  if (rawTotalReviews !== undefined) {
    setOwnProperty(out, 'total_reviews', rawTotalReviews);
  }
  const rawAuthenticReviews = ownValue(rawProduct, 'authentic_review_count');
  if (rawAuthenticReviews !== undefined) {
    setOwnProperty(out, 'authentic_review_count', rawAuthenticReviews);
  }

  return out as unknown as MasterProduct;
}

/**
 * Sanitizes an interactive slider input into an integer `0..100`.
 * Rejects NaN, Infinity, control chars, hex/octal/binary prefixes, and
 * non-primitive values by falling back to `fallback` (clamped `0..100`).
 */
export function sanitizeSliderWeight(value: unknown, fallback = 0): number {
  const safeFallback =
    typeof fallback === 'number' && Number.isFinite(fallback)
      ? normalizeZero(Math.max(0, Math.min(100, Math.round(fallback))))
      : 0;
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) return safeFallback;
    return normalizeZero(Math.max(0, Math.min(100, Math.round(value))));
  }
  if (typeof value === 'string') {
    if (
      value.length > MAX_NUMERIC_INPUT_LEN ||
      HAS_CONTROL_CHAR_RE.test(value) ||
      HAS_LONE_SURROGATE_RE.test(value)
    ) {
      return safeFallback;
    }
    const trimmed = value.trim();
    if (!trimmed || trimmed.length > 16 || HEX_BIN_OCT_RE.test(trimmed)) {
      return safeFallback;
    }
    const parsed = Number(trimmed);
    if (!Number.isFinite(parsed)) return safeFallback;
    return normalizeZero(Math.max(0, Math.min(100, Math.round(parsed))));
  }
  return safeFallback;
}

/**
 * Strict parser for URL query weight values (`?weights=camera:45,...`).
 * Rejects negative numbers, NaN, Infinity, values > 100, and non-decimal strings
 * rather than clamping huge or negative query input silently.
 */
function parseStrictQueryWeight(raw: string): number | null {
  if (
    raw.length > MAX_NUMERIC_INPUT_LEN ||
    HAS_CONTROL_CHAR_RE.test(raw) ||
    HAS_LONE_SURROGATE_RE.test(raw)
  ) {
    return null;
  }
  const trimmed = raw.trim();
  if (
    !trimmed ||
    trimmed.length > 12 ||
    !WEIGHT_TOKEN_DECIMAL_RE.test(trimmed)
  ) {
    return null;
  }
  const num = Number(trimmed);
  if (!Number.isFinite(num) || num < 0 || num > 100) {
    return null;
  }
  return normalizeZero(Math.round(num));
}

function normalizeCategorySlugInput(
  categorySlug: string | null | undefined
): string {
  if (
    typeof categorySlug !== 'string' ||
    categorySlug.length > 64 ||
    HAS_LONE_SURROGATE_RE.test(categorySlug)
  ) {
    return 'smartphones';
  }
  const cleaned = categorySlug
    .replace(CONTROL_CHARS_RE, '')
    .trim()
    .toLowerCase();
  if (!cleaned || UNSAFE_OBJECT_KEYS.has(cleaned)) {
    return 'smartphones';
  }
  return cleaned;
}

/**
 * Returns the category's Balanced Default weights from `@repo/shared-data/rules`
 * (`sum === 100`).
 */
export function defaultCategoryWeights(
  categorySlug: string | null | undefined
): Record<RatingCriterionKey, number> {
  const cat = normalizeCategorySlugInput(categorySlug);
  const out = {} as Record<RatingCriterionKey, number>;
  const criteria = getRatingCriteria(cat);
  for (let i = 0; i < criteria.length; i += 1) {
    const criterion = criteria[i]!;
    setSafeKey(out, criterion.key, normalizeZero(criterion.weight));
  }
  return out;
}

interface RemainderEntry {
  readonly key: RatingCriterionKey;
  readonly index: number;
  readonly w: number;
  readonly floor: number;
  readonly rem: number;
}

function compareRemainderEntry(a: RemainderEntry, b: RemainderEntry): number {
  if (b.rem !== a.rem) return b.rem - a.rem;
  if (b.w !== a.w) return b.w - a.w;
  return a.index - b.index;
}

/**
 * Largest-remainder (Hare-Niemeyer) integer normalization to exact `100%`
 * using exact integer arithmetic (`(w * 100) / sum` and `(w * 100) % sum`).
 */
function largestRemainderPercent(
  orderedKeys: readonly RatingCriterionKey[],
  weights: Readonly<Record<string, number>>
): Partial<Record<RatingCriterionKey, number>> {
  const out: Partial<Record<RatingCriterionKey, number>> = {};
  let sum = 0;
  for (let i = 0; i < orderedKeys.length; i += 1) {
    const key = orderedKeys[i]!;
    const raw = ownValue(weights, key);
    const w = typeof raw === 'number' && Number.isFinite(raw) ? raw : 0;
    if (w > 0) sum += w;
  }
  if (!Number.isFinite(sum) || sum <= 0) {
    for (let i = 0; i < orderedKeys.length; i += 1) {
      setSafeKey(out, orderedKeys[i]!, 0);
    }
    return out;
  }
  const entries: RemainderEntry[] = [];
  let floorSum = 0;
  for (let index = 0; index < orderedKeys.length; index += 1) {
    const key = orderedKeys[index]!;
    const raw = ownValue(weights, key);
    const w =
      typeof raw === 'number' && Number.isFinite(raw) ? Math.max(0, raw) : 0;
    const scaled = w * 100;
    const floor = Number.isFinite(scaled)
      ? Math.floor(scaled / sum)
      : Math.floor((w / sum) * 100);
    const rem = Number.isFinite(scaled) ? scaled % sum : 0;
    floorSum += floor;
    appendItem(entries, { key, index, w, floor, rem });
  }
  let remainder = 100 - floorSum;
  const byRemainder: RemainderEntry[] = [];
  for (let i = 0; i < entries.length; i += 1) {
    const item = entries[i]!;
    appendItem(byRemainder, item);
    let j = byRemainder.length - 1;
    while (j > 0 && compareRemainderEntry(byRemainder[j - 1]!, item) > 0) {
      setOwnProperty(byRemainder, j, byRemainder[j - 1]!);
      j -= 1;
    }
    setOwnProperty(byRemainder, j, item);
  }
  const bonusKeys = new Set<RatingCriterionKey>();
  for (let i = 0; i < byRemainder.length && remainder > 0; i += 1) {
    const candidate = byRemainder[i];
    if (candidate && candidate.w > 0) {
      bonusKeys.add(candidate.key);
      remainder -= 1;
    }
  }
  for (let i = 0; i < entries.length; i += 1) {
    const entry = entries[i]!;
    setSafeKey(
      out,
      entry.key,
      normalizeZero(entry.floor + (bonusKeys.has(entry.key) ? 1 : 0))
    );
  }
  return out;
}

/**
 * Normalizes custom `0..100` integer slider weights for a category so their
 * normalized shares always sum to exact `100%`.
 *
 * When all active criteria sliders are `0` (or `rawWeights` is invalid),
 * gracefully resets to Balanced Default (`wasAllZeroReset: true`).
 */
export function normalizeCategoryWeights(
  categorySlug: string | null | undefined,
  rawWeights: unknown,
  availableCriteria?: readonly RatingCriterionKey[]
): NormalizedCategoryWeights {
  const cat = normalizeCategorySlugInput(categorySlug);
  const criteria = getRatingCriteria(cat);
  const { keys: allKeys, keySet: allKeySet } = buildCriterionKeys(criteria);
  const { activeKeys: effectiveActiveKeys, activeKeySet } =
    resolveEffectiveActiveKeys(allKeys, allKeySet, availableCriteria);

  const defaults = defaultCategoryWeights(cat);
  const record = isPlainRecord(rawWeights) ? rawWeights : null;

  const sliderWeights = {} as Record<RatingCriterionKey, number>;
  let activeRawSum = 0;

  if (record) {
    for (let i = 0; i < criteria.length; i += 1) {
      const criterion = criteria[i]!;
      const rawVal = ownValue(record, criterion.key);
      const safeVal =
        rawVal === undefined ? 0 : sanitizeSliderWeight(rawVal, 0);
      setSafeKey(sliderWeights, criterion.key, safeVal);
      if (activeKeySet.has(criterion.key)) {
        activeRawSum += safeVal;
      }
    }
  }

  if (!record || activeRawSum <= 0) {
    const resetNormalized = {} as Record<RatingCriterionKey, number>;
    for (let i = 0; i < allKeys.length; i += 1) {
      setSafeKey(resetNormalized, allKeys[i]!, 0);
    }
    const activeShares = largestRemainderPercent(effectiveActiveKeys, defaults);
    for (let i = 0; i < effectiveActiveKeys.length; i += 1) {
      const key = effectiveActiveKeys[i]!;
      const share = ownValue(activeShares, key);
      setSafeKey(
        resetNormalized,
        key,
        typeof share === 'number' && Number.isFinite(share)
          ? normalizeZero(share)
          : 0
      );
    }
    return {
      sliderWeights: copyWeightsRecord(defaults, allKeys),
      normalizedPercent: resetNormalized,
      wasAllZeroReset: true,
    };
  }

  const normalizedPercent = {} as Record<RatingCriterionKey, number>;
  for (let i = 0; i < allKeys.length; i += 1) {
    setSafeKey(normalizedPercent, allKeys[i]!, 0);
  }
  const activeShares = largestRemainderPercent(
    effectiveActiveKeys,
    sliderWeights
  );
  for (let i = 0; i < effectiveActiveKeys.length; i += 1) {
    const key = effectiveActiveKeys[i]!;
    const share = ownValue(activeShares, key);
    setSafeKey(
      normalizedPercent,
      key,
      typeof share === 'number' && Number.isFinite(share)
        ? normalizeZero(share)
        : 0
    );
  }

  return {
    sliderWeights,
    normalizedPercent,
    wasAllZeroReset: false,
  };
}

const PRESET_URL_ALIASES: ReadonlyMap<string, UseCasePresetId> = new Map<
  string,
  UseCasePresetId
>([
  ['balanced', 'default'],
  ['none', 'default'],
  ['standard', 'default'],
  ['photography', 'camera'],
  ['photo', 'camera'],
  ['vlog', 'camera'],
  ['value_hunter', 'value'],
  ['best_value', 'value'],
  ['anc', 'commute_anc'],
  ['commute', 'commute_anc'],
  ['calls', 'calls_work'],
  ['meetings', 'calls_work'],
  ['music', 'audiophile'],
  ['sound', 'audiophile'],
  ['study', 'study_work'],
  ['productivity', 'study_work'],
  ['health', 'fitness'],
]);

function mapCategoryPresetAlias(
  categorySlug: string | null | undefined,
  cleaned: string
): string {
  if (cleaned === 'business') {
    const cat = normalizeCategorySlugInput(categorySlug);
    if (cat === 'laptops') return 'office';
    if (cat === 'tablets') return 'study_work';
    if (cat === 'smartwatches') return 'smart_daily';
  }
  const aliased = PRESET_URL_ALIASES.get(cleaned);
  if (aliased !== undefined) {
    return aliased;
  }
  return cleaned;
}

/**
 * Resolves a preset id or URL alias for `categorySlug`, falling back safely to
 * `'default'` when unknown or unsafe (`__proto__`, `constructor`, etc.).
 */
export function resolveCategoryPreset(
  categorySlug: string | null | undefined,
  presetInput: unknown
): RatingUseCasePreset {
  const cat = normalizeCategorySlugInput(categorySlug);
  const presets = getRatingUseCasePresets(cat);
  const defaultPreset = presets[0]!;
  if (
    typeof presetInput !== 'string' ||
    presetInput.length > 64 ||
    HAS_LONE_SURROGATE_RE.test(presetInput)
  ) {
    return defaultPreset;
  }
  const cleaned = presetInput
    .replace(CONTROL_CHARS_RE, '')
    .trim()
    .toLowerCase();
  if (
    !cleaned ||
    UNSAFE_OBJECT_KEYS.has(cleaned) ||
    !PRESET_SLUG_RE.test(cleaned)
  ) {
    return defaultPreset;
  }
  const targetId = mapCategoryPresetAlias(cat, cleaned);
  for (let i = 0; i < presets.length; i += 1) {
    const preset = presets[i]!;
    if (preset.id === targetId) return preset;
  }
  return defaultPreset;
}

/**
 * Returns presets worth offering when only `availableCriteria` have real scores
 * (`#1553` / `#1556`). Empty when `availableCriteria` has zero valid category keys.
 */
export function availableCategoryUseCasePresets(
  categorySlug: string | null | undefined,
  availableCriteria: readonly RatingCriterionKey[]
): RatingUseCasePreset[] {
  const cat = normalizeCategorySlugInput(categorySlug);
  const criteria = getRatingCriteria(cat);
  const { keySet: allKeySet } = buildCriterionKeys(criteria);
  const availableSet = readOwnCriterionKeySet(availableCriteria, allKeySet);
  if (availableSet.size === 0) return [];
  const presets = getRatingUseCasePresets(cat);
  const out: RatingUseCasePreset[] = [];
  for (let i = 0; i < presets.length; i += 1) {
    const preset = presets[i]!;
    if (preset.id === 'default') {
      appendItem(out, preset);
      continue;
    }
    let leadKey: RatingCriterionKey | null = null;
    let leadWeight = -1;
    for (let j = 0; j < criteria.length; j += 1) {
      const c = criteria[j]!;
      const rawW = ownValue(preset.weights, c.key);
      const w = typeof rawW === 'number' && Number.isFinite(rawW) ? rawW : 0;
      if (w > leadWeight) {
        leadWeight = w;
        leadKey = c.key;
      }
    }
    if (leadKey !== null && availableSet.has(leadKey)) {
      appendItem(out, preset);
    }
  }
  return out;
}

export function isDefaultCategoryWeights(
  categorySlug: string | null | undefined,
  mode: ActiveWeightMode,
  weights: unknown,
  availableCriteria?: readonly RatingCriterionKey[]
): boolean {
  if (mode === 'default') return true;
  const cat = normalizeCategorySlugInput(categorySlug);
  const criteria = getRatingCriteria(cat);
  const { keys: allKeys, keySet: allKeySet } = buildCriterionKeys(criteria);
  const { activeKeys } = resolveEffectiveActiveKeys(
    allKeys,
    allKeySet,
    availableCriteria
  );

  const normalized = normalizeCategoryWeights(cat, weights, availableCriteria);
  if (normalized.wasAllZeroReset) return true;
  const defaults = defaultCategoryWeights(cat);

  let sliderSum = 0;
  let defaultSum = 0;
  for (let i = 0; i < activeKeys.length; i += 1) {
    const key = activeKeys[i]!;
    const rawW = ownValue(normalized.sliderWeights, key);
    const rawD = ownValue(defaults, key);
    sliderSum += typeof rawW === 'number' && Number.isFinite(rawW) ? rawW : 0;
    defaultSum += typeof rawD === 'number' && Number.isFinite(rawD) ? rawD : 0;
  }
  if (sliderSum <= 0 || defaultSum <= 0) return true;
  for (let i = 0; i < activeKeys.length; i += 1) {
    const key = activeKeys[i]!;
    const rawW = ownValue(normalized.sliderWeights, key);
    const rawD = ownValue(defaults, key);
    const w = typeof rawW === 'number' && Number.isFinite(rawW) ? rawW : 0;
    const d = typeof rawD === 'number' && Number.isFinite(rawD) ? rawD : 0;
    if (w * defaultSum !== d * sliderSum) {
      return false;
    }
  }
  return true;
}

/**
 * Encodes custom slider weights compactly as `key:weight,key:weight` in canonical
 * category criterion order (omitting zero weights while keeping integer percentages
 * for display).
 */
export function serializeWeightsParam(
  categorySlug: string | null | undefined,
  rawWeights: unknown,
  availableCriteria?: readonly RatingCriterionKey[]
): string {
  const cat = normalizeCategorySlugInput(categorySlug);
  const criteria = getRatingCriteria(cat);
  const { keys: allKeys, keySet: allKeySet } = buildCriterionKeys(criteria);
  const { activeKeySet, hasExplicitFilter } = resolveEffectiveActiveKeys(
    allKeys,
    allKeySet,
    availableCriteria
  );
  const normalized = normalizeCategoryWeights(
    cat,
    rawWeights,
    availableCriteria
  );
  if (normalized.wasAllZeroReset) return '';
  const parts: string[] = [];
  for (let i = 0; i < criteria.length; i += 1) {
    const criterion = criteria[i]!;
    if (hasExplicitFilter && !activeKeySet.has(criterion.key)) {
      continue;
    }
    const rawWeight = ownValue(normalized.sliderWeights, criterion.key);
    const weight =
      typeof rawWeight === 'number' && Number.isFinite(rawWeight)
        ? normalizeZero(rawWeight)
        : 0;
    if (weight > 0) {
      appendItem(parts, `${criterion.key}:${weight}`);
    }
  }
  return parts.join(',');
}

function legacyKeyToCanonical(
  cat: string,
  validKeys: ReadonlySet<RatingCriterionKey>,
  key: string
): RatingCriterionKey | null {
  if (key === 'screen') {
    return cat === 'earbuds'
      ? 'sound'
      : validKeys.has('display')
        ? 'display'
        : null;
  }
  if (isRatingCriterionKey(key) && validKeys.has(key)) {
    return key;
  }
  return null;
}

/**
 * Parses a `?weights=...` query value strictly for `categorySlug`.
 * Rejects prototype keys, duplicate keys, foreign criteria, negative/NaN/huge
 * numbers, and oversized query strings. Returns `null` when invalid or all-zero.
 */
export function parseWeightsParam(
  categorySlug: string | null | undefined,
  rawParam: unknown
): Record<RatingCriterionKey, number> | null {
  if (
    typeof rawParam !== 'string' ||
    rawParam.length > MAX_QUERY_PARAM_LEN ||
    HAS_CONTROL_CHAR_RE.test(rawParam) ||
    HAS_LONE_SURROGATE_RE.test(rawParam)
  ) {
    return null;
  }
  const trimmed = rawParam.trim();
  if (!trimmed || trimmed.length > MAX_QUERY_PARAM_LEN) return null;

  const cat = normalizeCategorySlugInput(categorySlug);
  const criteria = getRatingCriteria(cat);
  const { keySet: validKeys } = buildCriterionKeys(criteria);

  const tokens = trimmed.split(',');
  if (tokens.length === 0 || tokens.length > MAX_WEIGHT_TOKENS) return null;

  const parsed = {} as Record<RatingCriterionKey, number>;
  for (let i = 0; i < criteria.length; i += 1) {
    setSafeKey(parsed, criteria[i]!.key, 0);
  }
  const seenKeys = new Set<RatingCriterionKey>();

  for (let i = 0; i < tokens.length; i += 1) {
    const token = tokens[i]!.trim();
    if (!token) return null;
    const colonIdx = token.indexOf(':');
    if (colonIdx <= 0 || token.indexOf(':', colonIdx + 1) !== -1) {
      return null;
    }
    const rawKey = token.slice(0, colonIdx).trim().toLowerCase();
    const rawVal = token.slice(colonIdx + 1).trim();
    if (!rawKey || UNSAFE_OBJECT_KEYS.has(rawKey)) {
      return null;
    }
    const canonicalKey = legacyKeyToCanonical(cat, validKeys, rawKey);
    if (!canonicalKey || seenKeys.has(canonicalKey)) {
      return null;
    }
    const weight = parseStrictQueryWeight(rawVal);
    if (weight === null) {
      return null;
    }
    seenKeys.add(canonicalKey);
    setSafeKey(parsed, canonicalKey, weight);
  }

  let finalPositiveSum = 0;
  for (let i = 0; i < criteria.length; i += 1) {
    const val = ownValue(parsed, criteria[i]!.key);
    if (typeof val === 'number' && Number.isFinite(val)) {
      finalPositiveSum += val;
    }
  }
  if (seenKeys.size === 0 || finalPositiveSum <= 0) {
    return null;
  }
  return parsed;
}

type SearchParamsInput =
  | URLSearchParams
  | Readonly<Record<string, string | string[] | undefined>>
  | string
  | null
  | undefined;

function isUrlSearchParams(value: unknown): value is URLSearchParams {
  try {
    return value instanceof URLSearchParams;
  } catch {
    return false;
  }
}

function readFirstSearchParam(
  input: SearchParamsInput,
  key: 'preset' | 'weights'
): string | undefined {
  if (!input) return undefined;
  if (typeof input === 'string') {
    const q = input.startsWith('?') ? input.slice(1) : input;
    if (q.length > 2048 || HAS_LONE_SURROGATE_RE.test(q)) return undefined;
    const sp = new URLSearchParams(q);
    const val = sp.get(key);
    return val !== null &&
      val.length <= 2048 &&
      !HAS_LONE_SURROGATE_RE.test(val)
      ? val
      : undefined;
  }
  if (isUrlSearchParams(input)) {
    try {
      const val = input.get(key);
      return typeof val === 'string' &&
        val.length <= 2048 &&
        !HAS_LONE_SURROGATE_RE.test(val)
        ? val
        : undefined;
    } catch {
      return undefined;
    }
  }
  if (isPlainRecord(input)) {
    const v = ownValue(input, key);
    if (typeof v === 'string') {
      return v.length <= 2048 && !HAS_LONE_SURROGATE_RE.test(v) ? v : undefined;
    }
    if (safeIsArray(v)) {
      return readFirstOwnString(v);
    }
  }
  return undefined;
}

/**
 * Restores `{ mode, weights, normalizedPercent }` from URL query params
 * (`?preset=...` or `?weights=...`), falling back cleanly to Balanced Default
 * when absent, malformed, all-zero, or containing prototype keys.
 */
export function parseUseCaseWeightsFromParams(
  categorySlug: string | null | undefined,
  params: SearchParamsInput,
  availableCriteria?: readonly RatingCriterionKey[]
): ParsedUseCaseUrlState {
  const cat = normalizeCategorySlugInput(categorySlug);
  const rawWeights = readFirstSearchParam(params, 'weights');
  if (rawWeights !== undefined && rawWeights.trim() !== '') {
    const parsedWeights = parseWeightsParam(cat, rawWeights);
    if (parsedWeights) {
      const normalized = normalizeCategoryWeights(
        cat,
        parsedWeights,
        availableCriteria
      );
      if (!normalized.wasAllZeroReset) {
        const isDef = isDefaultCategoryWeights(
          cat,
          'custom',
          normalized.sliderWeights,
          availableCriteria
        );
        if (isDef) {
          const defNorm = normalizeCategoryWeights(
            cat,
            defaultCategoryWeights(cat),
            availableCriteria
          );
          return {
            mode: 'default',
            weights: defNorm.sliderWeights,
            normalizedPercent: defNorm.normalizedPercent,
          };
        }
        return {
          mode: 'custom',
          weights: normalized.sliderWeights,
          normalizedPercent: normalized.normalizedPercent,
        };
      }
    }
  }

  const rawPreset = readFirstSearchParam(params, 'preset');
  if (rawPreset !== undefined && rawPreset.trim() !== '') {
    const preset = resolveCategoryPreset(cat, rawPreset);
    const hasAvailableCriteria =
      safeIsArray(availableCriteria) && safeArrayLength(availableCriteria) > 0;
    let allowed = true;
    if (hasAvailableCriteria) {
      const offered = availableCategoryUseCasePresets(cat, availableCriteria);
      allowed = false;
      for (let i = 0; i < offered.length; i += 1) {
        if (offered[i]!.id === preset.id) {
          allowed = true;
          break;
        }
      }
    }
    const effectivePreset = allowed ? preset : getRatingUseCasePresets(cat)[0]!;
    const normalized = normalizeCategoryWeights(
      cat,
      effectivePreset.weights,
      availableCriteria
    );
    return {
      mode: effectivePreset.id,
      weights: normalized.sliderWeights,
      normalizedPercent: normalized.normalizedPercent,
    };
  }

  const defNorm = normalizeCategoryWeights(
    cat,
    defaultCategoryWeights(cat),
    availableCriteria
  );
  return {
    mode: 'default',
    weights: defNorm.sliderWeights,
    normalizedPercent: defNorm.normalizedPercent,
  };
}

/**
 * Merges `preset` or `weights` into an existing query string (`window.location.search`),
 * removing both when Balanced Default is active so default URLs stay clean.
 */
export function mergeUseCaseQueryIntoSearch(
  currentSearch: string,
  categorySlug: string | null | undefined,
  mode: ActiveWeightMode,
  weights: unknown,
  availableCriteria?: readonly RatingCriterionKey[]
): string {
  const safeSearch =
    typeof currentSearch === 'string'
      ? truncateUtf16Safe(currentSearch, MAX_SEARCH_LEN).replace(
          LONE_SURROGATE_RE,
          ''
        )
      : '';
  const cleanSearch = safeSearch.startsWith('?')
    ? safeSearch.slice(1)
    : safeSearch;
  const params = new URLSearchParams(cleanSearch);
  params.delete('preset');
  params.delete('weights');

  if (
    !isDefaultCategoryWeights(categorySlug, mode, weights, availableCriteria)
  ) {
    if (mode === 'custom') {
      const encoded = serializeWeightsParam(
        categorySlug,
        weights,
        availableCriteria
      );
      if (encoded) params.set('weights', encoded);
    } else {
      const resolved = resolveCategoryPreset(categorySlug, mode);
      if (resolved.id !== 'default') {
        params.set('preset', resolved.id);
      }
    }
  }

  const next = params.toString();
  return next ? `?${next}` : '';
}

function toSafePositiveNumber(raw: unknown): number {
  if (typeof raw === 'number') {
    return Number.isFinite(raw) && raw > 0 ? normalizeZero(raw) : 0;
  }
  if (typeof raw === 'string') {
    if (
      raw.length > MAX_NUMERIC_INPUT_LEN ||
      HAS_CONTROL_CHAR_RE.test(raw) ||
      HAS_LONE_SURROGATE_RE.test(raw)
    ) {
      return 0;
    }
    const cleaned = raw.trim();
    if (!cleaned || cleaned.length > 32 || HEX_BIN_OCT_RE.test(cleaned)) {
      return 0;
    }
    const n = Number(cleaned);
    return Number.isFinite(n) && n > 0 ? normalizeZero(n) : 0;
  }
  return 0;
}

function legacyAliasesForCriterion(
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

function legacyBreakdownFallback(
  categorySlug: string,
  key: RatingCriterionKey,
  breakdown: unknown
): number | null {
  if (!isPlainRecord(breakdown)) return null;
  let candidate: unknown;
  if (key === 'display' && categorySlug !== 'earbuds') {
    candidate = ownValue(breakdown, 'screen');
  } else if (key === 'sound' && categorySlug === 'earbuds') {
    candidate = ownValue(breakdown, 'screen');
  } else if (key === 'anc' && categorySlug === 'earbuds') {
    candidate = ownValue(breakdown, 'camera');
  } else if (
    key === 'performance' &&
    (categorySlug === 'smartphones' ||
      categorySlug === 'tablets' ||
      categorySlug === 'laptops')
  ) {
    candidate = ownValue(breakdown, 'performance');
  } else if (key === 'camera' && categorySlug === 'smartphones') {
    candidate = ownValue(breakdown, 'camera');
  } else if (key === 'battery') {
    candidate = ownValue(breakdown, 'battery');
  } else if (key === 'value' || key === 'price') {
    candidate = ownValue(breakdown, 'value');
  }
  const n = toSafePositiveNumber(candidate);
  return n > 0 && n <= 5 ? n : null;
}

function readCommunityCriterionScore(
  community: unknown,
  key: string,
  minWriters: number
): number | null {
  const entry = ownValue(community, key);
  if (!isPlainRecord(entry)) return null;
  const writers = toSafePositiveNumber(ownValue(entry, 'writers'));
  const score = toSafePositiveNumber(ownValue(entry, 'score'));
  return writers >= minWriters && score > 0 && score <= 5 ? score : null;
}

function readExpertCriterionScore(
  expert: unknown,
  key: string,
  expertScale10Only = false
): number | null {
  const v = toSafePositiveNumber(ownValue(expert, key));
  if (v > 0 && v <= 10) {
    return normalizeZero(
      roundScore(Math.min(5, expertScale10Only ? v / 2 : v > 5 ? v / 2 : v), 2)
    );
  }
  return null;
}

/**
 * Extracts a product's real per-criterion scores (`0..5`) for `categorySlug`
 * without ever fabricating missing criteria from overall ratings, specs, or prices
 * (`#1143`, `#1531 D9`).
 */
export function extractCategoryCriteriaScores(
  product: Partial<MasterProduct> | null | undefined,
  categorySlug?: string | null,
  minWriters: number = CRITERION_RANK_WRITERS,
  fallbackBreakdown?: LeaderboardCriteriaBreakdown | null
): Record<RatingCriterionKey, number | null> {
  const safeProduct = isPlainRecord(product) ? product : null;
  const effectiveMinWriters = Math.max(
    1,
    typeof minWriters === 'number' && Number.isFinite(minWriters)
      ? minWriters
      : CRITERION_RANK_WRITERS
  );
  let resolvedCat: string;
  if (
    typeof categorySlug === 'string' &&
    categorySlug.length <= 64 &&
    !HAS_LONE_SURROGATE_RE.test(categorySlug) &&
    categorySlug.trim()
  ) {
    resolvedCat = normalizeCategorySlugInput(categorySlug);
  } else {
    let inferred = 'smartphones';
    if (safeProduct) {
      try {
        inferred = getMasterProductCategorySlug(
          toSafeProductSnapshot(safeProduct)
        );
      } catch {
        inferred = 'smartphones';
      }
    }
    resolvedCat = normalizeCategorySlugInput(inferred);
  }
  const rawCommunity = safeProduct
    ? ownValue(safeProduct, 'criteria_scores')
    : undefined;
  const community = isPlainRecord(rawCommunity) ? rawCommunity : null;
  const isAutomatedOnly = isRecordAutomatedBenchmarkOnly(safeProduct);
  const rawExpert = safeProduct
    ? filterExpertCriteriaScoresForOrigin(
        ownValue(safeProduct, 'expert_criteria_scores'),
        resolvedCat,
        isAutomatedOnly
      )
    : undefined;
  const expert = isPlainRecord(rawExpert) ? rawExpert : null;

  const out = {} as Record<RatingCriterionKey, number | null>;
  const criteria = getRatingCriteria(resolvedCat);
  for (let i = 0; i < criteria.length; i += 1) {
    const criterion = criteria[i]!;
    const keysToTry: string[] = [];
    appendItem(keysToTry, criterion.key);
    const aliases = legacyAliasesForCriterion(resolvedCat, criterion.key);
    for (let j = 0; j < aliases.length; j += 1) {
      appendItem(keysToTry, aliases[j]!);
    }
    let resolvedScore: number | null = null;
    if (community) {
      for (let j = 0; j < keysToTry.length; j += 1) {
        const comm = readCommunityCriterionScore(
          community,
          keysToTry[j]!,
          effectiveMinWriters
        );
        if (comm !== null) {
          resolvedScore = comm;
          break;
        }
      }
    }
    if (
      resolvedScore === null &&
      expert &&
      !(
        isAutomatedOnly &&
        isSubjectiveAutomatedBenchmarkCriterion(resolvedCat, criterion.key)
      )
    ) {
      for (let j = 0; j < keysToTry.length; j += 1) {
        const exp = readExpertCriterionScore(
          expert,
          keysToTry[j]!,
          isAutomatedOnly
        );
        if (exp !== null) {
          resolvedScore = exp;
          break;
        }
      }
    }
    if (resolvedScore === null && fallbackBreakdown) {
      resolvedScore = legacyBreakdownFallback(
        resolvedCat,
        criterion.key,
        fallbackBreakdown
      );
    }
    setSafeKey(out, criterion.key, resolvedScore);
  }
  return out;
}

/**
 * Returns the category's criteria for which at least one product in `items`
 * has a real criterion score (`> 0`).
 */
export function scoredCategoryCriteriaForProducts(
  categorySlug: string | null | undefined,
  items: ReadonlyArray<{
    readonly product?: Partial<MasterProduct> | null;
    readonly rankCriteria?: LeaderboardCriteriaBreakdown | null;
  }>,
  minWriters: number = CRITERION_RANK_WRITERS
): RatingCriterionKey[] {
  const cat = normalizeCategorySlugInput(categorySlug);
  const criteria = getRatingCriteria(cat);
  const scored = new Set<RatingCriterionKey>();
  if (safeIsArray(items)) {
    const length = safeArrayLength(items);
    if (length > 0) {
      let keys: string[] = [];
      try {
        keys = Object.keys(items);
      } catch {
        keys = [];
      }
      let scanned = 0;
      for (let i = 0; i < keys.length && scanned < MAX_PRODUCTS_SCAN; i += 1) {
        const key = keys[i]!;
        if (!isArrayIndexKey(key, length)) continue;
        scanned += 1;
        let entry: unknown;
        try {
          if (!Object.hasOwn(items, key)) continue;
          entry = items[Number(key)];
        } catch {
          continue;
        }
        if (!isPlainRecord(entry)) continue;
        const map = extractCategoryCriteriaScores(
          ownValue(entry, 'product') as
            Partial<MasterProduct> | null | undefined,
          cat,
          minWriters,
          ownValue(entry, 'rankCriteria') as
            LeaderboardCriteriaBreakdown | null | undefined
        );
        for (let j = 0; j < criteria.length; j += 1) {
          const c = criteria[j]!;
          const val = ownValue(map, c.key);
          if (typeof val === 'number' && Number.isFinite(val) && val > 0) {
            scored.add(c.key);
          }
        }
        if (scored.size === criteria.length) break;
      }
    }
  }
  const out: RatingCriterionKey[] = [];
  for (let i = 0; i < criteria.length; i += 1) {
    const key = criteria[i]!.key;
    if (scored.has(key)) {
      appendItem(out, key);
    }
  }
  return out;
}

/**
 * Returns the category's criteria that BOTH sides of a 1v1 pair have a real
 * criterion score for (`#1556`).
 */
export function sharedCategoryCriteriaForPair(
  categorySlug: string | null | undefined,
  scoresA: CategoryCriteriaScores,
  scoresB: CategoryCriteriaScores
): RatingCriterionKey[] {
  const criteria = getRatingCriteria(normalizeCategorySlugInput(categorySlug));
  const out: RatingCriterionKey[] = [];
  for (let i = 0; i < criteria.length; i += 1) {
    const key = criteria[i]!.key;
    const rawA = ownValue(scoresA, key);
    const rawB = ownValue(scoresB, key);
    if (
      typeof rawA === 'number' &&
      Number.isFinite(rawA) &&
      rawA > 0 &&
      rawA <= 5 &&
      typeof rawB === 'number' &&
      Number.isFinite(rawB) &&
      rawB > 0 &&
      rawB <= 5
    ) {
      appendItem(out, key);
    }
  }
  return out;
}

/**
 * Computes `Your Custom Score` (`0..5`, decimal-safe 2 decimals matching
 * `weightedCriteriaScore5`) alongside the unchanged official `Rate.vn Score`
 * (`#1531 D3/D9`).
 *
 * Unrated criteria (`null`) are never fabricated: weights renormalize over
 * rated criteria, or `customScore5` is `null` when none of the weighted
 * criteria has a real score.
 */
export function computeCustomWeightedScore5(
  categorySlug: string | null | undefined,
  criteriaScores: CategoryCriteriaScores | null | undefined,
  rawWeights: unknown,
  options?: {
    readonly onlyCriteria?: readonly RatingCriterionKey[];
    readonly officialScore5?: number;
    readonly product?: Partial<MasterProduct> | null;
  }
): CustomWeightedScoreResult {
  const cat = normalizeCategorySlugInput(categorySlug);
  const criteria = getRatingCriteria(cat);
  const safeOptions = isPlainRecord(options) ? options : null;
  const rawOnlyCriteria = safeOptions
    ? ownValue(safeOptions, 'onlyCriteria')
    : undefined;
  const allowedSet =
    rawOnlyCriteria !== undefined
      ? readOwnCriterionKeySet(rawOnlyCriteria)
      : null;
  const candidateCriteria: RatingCriterion[] = [];
  for (let i = 0; i < criteria.length; i += 1) {
    const criterion = criteria[i]!;
    if (!allowedSet || allowedSet.has(criterion.key)) {
      appendItem(candidateCriteria, criterion);
    }
  }

  const rawOptOfficial = safeOptions
    ? ownValue(safeOptions, 'officialScore5')
    : undefined;
  const rawOptProduct = safeOptions
    ? ownValue(safeOptions, 'product')
    : undefined;
  let rawOfficial: unknown = 0;
  if (rawOptOfficial !== undefined) {
    rawOfficial = rawOptOfficial;
  } else if (isPlainRecord(rawOptProduct)) {
    try {
      rawOfficial = resolveCompareEffectiveUserRating(
        toSafeProductSnapshot(rawOptProduct)
      );
    } catch {
      rawOfficial = 0;
    }
  }
  const officialScore5 =
    typeof rawOfficial === 'number' &&
    Number.isFinite(rawOfficial) &&
    rawOfficial > 0
      ? normalizeZero(Math.min(5, rawOfficial))
      : 0;
  const displayedOfficialScore5 = normalizeZero(
    displayedScore5(officialScore5)
  );

  if (candidateCriteria.length === 0 || !isPlainRecord(rawWeights)) {
    return {
      customScore5: null,
      displayedCustomScore5: null,
      officialScore5,
      displayedOfficialScore5,
      ratedCriteriaCount: 0,
      totalCriteriaCount: candidateCriteria.length,
      effectiveSharesPercent: {},
    };
  }

  const candidateKeys: RatingCriterionKey[] = [];
  for (let i = 0; i < candidateCriteria.length; i += 1) {
    appendItem(candidateKeys, candidateCriteria[i]!.key);
  }
  const normalized = normalizeCategoryWeights(cat, rawWeights, candidateKeys);
  if (normalized.wasAllZeroReset) {
    return {
      customScore5: null,
      displayedCustomScore5: null,
      officialScore5,
      displayedOfficialScore5,
      ratedCriteriaCount: 0,
      totalCriteriaCount: candidateCriteria.length,
      effectiveSharesPercent: {},
    };
  }

  const safeScores = isPlainRecord(criteriaScores) ? criteriaScores : null;

  let weightedSum = 0;
  let weightSum = 0;
  const contributingKeys: RatingCriterionKey[] = [];
  const contributingWeights: Record<string, number> = {};

  for (let i = 0; i < candidateCriteria.length; i += 1) {
    const criterion = candidateCriteria[i]!;
    const rawScore = safeScores
      ? ownValue(safeScores, criterion.key)
      : undefined;
    const rawWeight = ownValue(normalized.sliderWeights, criterion.key);
    const weight =
      typeof rawWeight === 'number' && Number.isFinite(rawWeight)
        ? rawWeight
        : 0;
    if (
      typeof rawScore !== 'number' ||
      !Number.isFinite(rawScore) ||
      rawScore <= 0 ||
      rawScore > 5 ||
      weight <= 0
    ) {
      continue;
    }
    weightedSum += rawScore * weight;
    weightSum += weight;
    appendItem(contributingKeys, criterion.key);
    setSafeKey(contributingWeights, criterion.key, weight);
  }

  if (weightSum <= 0) {
    return {
      customScore5: null,
      displayedCustomScore5: null,
      officialScore5,
      displayedOfficialScore5,
      ratedCriteriaCount: 0,
      totalCriteriaCount: candidateCriteria.length,
      effectiveSharesPercent: {},
    };
  }

  const customScore5 = normalizeZero(
    Math.min(5, roundScore(weightedSum / weightSum, 2))
  );
  const displayedCustomScore5 = normalizeZero(displayedScore5(customScore5));
  const effectiveSharesPercent = largestRemainderPercent(
    contributingKeys,
    contributingWeights
  );

  return {
    customScore5,
    displayedCustomScore5,
    officialScore5,
    displayedOfficialScore5,
    ratedCriteriaCount: contributingKeys.length,
    totalCriteriaCount: candidateCriteria.length,
    effectiveSharesPercent,
  };
}

/**
 * Formats a concise localized weight breakdown summary
 * (e.g. `Hiệu năng 40% · Pin và sạc 25% · Màn hình 15% ...`).
 */
export function formatNormalizedWeightSummary(
  categorySlug: string | null | undefined,
  normalizedPercent: Readonly<Partial<Record<RatingCriterionKey, number>>>,
  locale: string | null | undefined,
  criterionLabels?: Readonly<Partial<Record<RatingCriterionKey, string>>>,
  availableCriteria?: readonly RatingCriterionKey[]
): string {
  const cat = normalizeCategorySlugInput(categorySlug);
  const safeLocale =
    typeof locale === 'string' &&
    locale.length <= MAX_LOCALE_LEN &&
    !HAS_LONE_SURROGATE_RE.test(locale)
      ? locale
      : undefined;
  const criteria = getRatingCriteria(cat);
  const { keySet: allKeySet } = buildCriterionKeys(criteria);
  const allowed = readOwnCriterionKeySet(availableCriteria, allKeySet);
  const hasFilter = allowed.size > 0;
  const parts: string[] = [];
  for (let i = 0; i < criteria.length; i += 1) {
    const criterion = criteria[i]!;
    if (hasFilter && !allowed.has(criterion.key)) continue;
    const rawPct = ownValue(normalizedPercent, criterion.key);
    const pct =
      typeof rawPct === 'number' && Number.isFinite(rawPct)
        ? normalizeZero(Math.min(100, rawPct))
        : 0;
    if (pct <= 0) continue;
    const rawCustomLabel = ownValue(criterionLabels, criterion.key);
    const label =
      (typeof rawCustomLabel === 'string' &&
      rawCustomLabel.length <= MAX_LABEL_LEN &&
      !HAS_LONE_SURROGATE_RE.test(rawCustomLabel) &&
      rawCustomLabel.trim()
        ? rawCustomLabel
        : undefined) || getRatingCriterionLabel(criterion, safeLocale);
    appendItem(parts, `${label} ${formatPercent(pct, safeLocale)}`);
  }
  return parts.join(' · ');
}

export function resolveLocalizedPresetName(
  categorySlug: string | null | undefined,
  mode: ActiveWeightMode,
  locale: string | null | undefined,
  presetLabels?: Readonly<Partial<Record<UseCasePresetId, string>>>,
  customLabel = 'Custom'
): string {
  const safeCustomLabel =
    typeof customLabel === 'string'
      ? truncateUtf16Safe(customLabel, MAX_LABEL_LEN).replace(
          LONE_SURROGATE_RE,
          ''
        )
      : 'Custom';
  if (mode === 'custom') return safeCustomLabel;
  if (
    typeof mode === 'string' &&
    mode.length <= MAX_CRITERION_KEY_LEN &&
    !UNSAFE_OBJECT_KEYS.has(mode) &&
    !HAS_LONE_SURROGATE_RE.test(mode)
  ) {
    const fromCopy = ownValue(presetLabels, mode);
    if (
      typeof fromCopy === 'string' &&
      fromCopy.length <= MAX_LABEL_LEN &&
      !HAS_LONE_SURROGATE_RE.test(fromCopy) &&
      fromCopy.trim()
    ) {
      return fromCopy;
    }
  }
  const safeLocale =
    typeof locale === 'string' &&
    locale.length <= MAX_LOCALE_LEN &&
    !HAS_LONE_SURROGATE_RE.test(locale)
      ? locale
      : undefined;
  const preset = resolveCategoryPreset(categorySlug, mode);
  return getRatingUseCasePresetLabel(preset, safeLocale);
}

function readNormWeight(
  norm: Readonly<Record<RatingCriterionKey, number>>,
  key: RatingCriterionKey
): number {
  const raw = ownValue(norm, key);
  return typeof raw === 'number' && Number.isFinite(raw)
    ? normalizeZero(raw)
    : 0;
}

/**
 * Bridges category criterion weights onto the 5 legacy `LeaderboardCriteriaWeights`
 * buckets (`screen`, `performance`, `camera`, `battery`, `value`) used by
 * `computeVersusResult` and legacy exports.
 */
export function toLegacyCriteriaWeights(
  categorySlug: string | null | undefined,
  rawWeights: unknown,
  availableCriteria?: readonly RatingCriterionKey[]
): LeaderboardCriteriaWeights {
  const cat = normalizeCategorySlugInput(categorySlug);
  const norm = normalizeCategoryWeights(
    cat,
    rawWeights,
    availableCriteria
  ).normalizedPercent;
  if (cat === 'earbuds') {
    return {
      screen: 0,
      performance:
        readNormWeight(norm, 'comfort') +
        readNormWeight(norm, 'calls') +
        readNormWeight(norm, 'connectivity'),
      camera: readNormWeight(norm, 'sound') + readNormWeight(norm, 'anc'),
      battery: readNormWeight(norm, 'battery'),
      value: readNormWeight(norm, 'value'),
    };
  }
  if (cat === 'smartwatches') {
    return {
      screen: readNormWeight(norm, 'display') + readNormWeight(norm, 'design'),
      performance: readNormWeight(norm, 'apps'),
      camera: readNormWeight(norm, 'health'),
      battery: readNormWeight(norm, 'battery'),
      value: readNormWeight(norm, 'value'),
    };
  }
  if (cat === 'laptops') {
    return {
      screen:
        readNormWeight(norm, 'display') +
        readNormWeight(norm, 'design') +
        readNormWeight(norm, 'keyboard'),
      performance:
        readNormWeight(norm, 'performance') +
        readNormWeight(norm, 'thermals') +
        readNormWeight(norm, 'connectivity'),
      camera: 0,
      battery: readNormWeight(norm, 'battery'),
      value: readNormWeight(norm, 'value'),
    };
  }
  if (cat === 'tablets') {
    return {
      screen: readNormWeight(norm, 'display') + readNormWeight(norm, 'design'),
      performance:
        readNormWeight(norm, 'performance') + readNormWeight(norm, 'software'),
      camera: readNormWeight(norm, 'sound') + readNormWeight(norm, 'camera'),
      battery: readNormWeight(norm, 'battery'),
      value: readNormWeight(norm, 'value'),
    };
  }
  // Criteria v7 (DOS/Rate#2065): every criterion lands in one of the buckets,
  // so the legacy weights still add up to 100.
  if (cat === 'tvs') {
    return {
      screen: readNormWeight(norm, 'display') + readNormWeight(norm, 'design'),
      performance:
        readNormWeight(norm, 'software') +
        readNormWeight(norm, 'gaming') +
        readNormWeight(norm, 'connectivity'),
      camera: readNormWeight(norm, 'sound'),
      battery: 0,
      value: readNormWeight(norm, 'value'),
    };
  }
  if (cat === 'monitors') {
    return {
      screen:
        readNormWeight(norm, 'color') +
        readNormWeight(norm, 'brightness') +
        readNormWeight(norm, 'design'),
      performance:
        readNormWeight(norm, 'response_time') +
        readNormWeight(norm, 'connectivity'),
      camera: 0,
      battery: 0,
      value: readNormWeight(norm, 'value'),
    };
  }
  if (cat === 'cameras') {
    return {
      screen: readNormWeight(norm, 'design'),
      performance: readNormWeight(norm, 'performance'),
      camera: readNormWeight(norm, 'camera') + readNormWeight(norm, 'video'),
      battery: readNormWeight(norm, 'battery'),
      value: readNormWeight(norm, 'value'),
    };
  }
  // Criteria v8 (DOS/Rate#2070 & #2082): map all non-electronics and Real Estate
  // category criteria cleanly into the 5 legacy buckets alongside smartphones so
  // weights always sum to 100.
  return {
    screen:
      readNormWeight(norm, 'display') +
      readNormWeight(norm, 'design') +
      readNormWeight(norm, 'ambiance') +
      readNormWeight(norm, 'room_quality') +
      readNormWeight(norm, 'cleanliness') +
      readNormWeight(norm, 'hygiene') +
      readNormWeight(norm, 'packaging') +
      readNormWeight(norm, 'skin_feel') +
      readNormWeight(norm, 'comfort') +
      readNormWeight(norm, 'safety') +
      readNormWeight(norm, 'build_quality') +
      readNormWeight(norm, 'amenities') +
      readNormWeight(norm, 'handover_quality') +
      readNormWeight(norm, 'structural_quality') +
      readNormWeight(norm, 'finishing_me') +
      readNormWeight(norm, 'security_hygiene') +
      readNormWeight(norm, 'consistency'),
    performance:
      readNormWeight(norm, 'performance') +
      readNormWeight(norm, 'software') +
      readNormWeight(norm, 'cooling') +
      readNormWeight(norm, 'capacity') +
      readNormWeight(norm, 'wash_quality') +
      readNormWeight(norm, 'filtration') +
      readNormWeight(norm, 'noise') +
      readNormWeight(norm, 'features') +
      readNormWeight(norm, 'ease_of_use') +
      readNormWeight(norm, 'service_quality') +
      readNormWeight(norm, 'service_attitude') +
      readNormWeight(norm, 'attitude') +
      readNormWeight(norm, 'speed') +
      readNormWeight(norm, 'effectiveness') +
      readNormWeight(norm, 'location') +
      readNormWeight(norm, 'service') +
      readNormWeight(norm, 'reliability') +
      readNormWeight(norm, 'management_ops') +
      readNormWeight(norm, 'delivery_timeliness') +
      readNormWeight(norm, 'schedule_adherence') +
      readNormWeight(norm, 'response_attitude') +
      readNormWeight(norm, 'maintenance') +
      readNormWeight(norm, 'convenience') +
      readNormWeight(norm, 'digital_experience') +
      readNormWeight(norm, 'uptime_reliability') +
      readNormWeight(norm, 'support_quality') +
      readNormWeight(norm, 'network_speed') +
      readNormWeight(norm, 'customer_service'),
    camera:
      readNormWeight(norm, 'camera') +
      readNormWeight(norm, 'food_quality') +
      readNormWeight(norm, 'ingredients') +
      readNormWeight(norm, 'tolerance') +
      readNormWeight(norm, 'quality') +
      readNormWeight(norm, 'rewards') +
      readNormWeight(norm, 'interest_rate') +
      readNormWeight(norm, 'legal_progress') +
      readNormWeight(norm, 'legal_track_record') +
      readNormWeight(norm, 'transparency') +
      readNormWeight(norm, 'safety_compliance') +
      readNormWeight(norm, 'financial_transparency') +
      readNormWeight(norm, 'fees_transparency') +
      readNormWeight(norm, 'security_features') +
      readNormWeight(norm, 'pricing_transparency'),
    battery:
      readNormWeight(norm, 'battery') +
      readNormWeight(norm, 'energy_efficiency') +
      readNormWeight(norm, 'filter_cost') +
      readNormWeight(norm, 'durability') +
      readNormWeight(norm, 'after_sales') +
      readNormWeight(norm, 'warranty') +
      readNormWeight(norm, 'product_ecosystem') +
      readNormWeight(norm, 'coverage_infrastructure') +
      readNormWeight(norm, 'equipment_ecosystem'),
    value:
      readNormWeight(norm, 'value') +
      readNormWeight(norm, 'price') +
      readNormWeight(norm, 'pricing_value'),
  };
}

/**
 * Maps an `ActiveWeightMode` onto `PersonaPresetKey` for `computeVersusResult`.
 */
export function toLegacyVersusPersona(
  mode: ActiveWeightMode
): PersonaPresetKey {
  switch (mode) {
    case 'default':
      return 'default';
    case 'camera':
    case 'audiophile':
    case 'commute_anc':
    case 'media':
      return 'photography';
    case 'gaming':
    case 'creator':
      return 'gaming';
    case 'endurance':
    case 'fitness':
      return 'endurance';
    case 'office':
    case 'study_work':
    case 'smart_daily':
      return 'business';
    case 'value':
      return 'value_hunter';
    default:
      return 'custom';
  }
}
