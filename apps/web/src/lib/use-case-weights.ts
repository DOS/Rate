/**
 * RTINGS-style category use-case presets, normalized 0..100 custom weight math,
 * per-criterion score extraction, and shareable URL query state (DOS/Rate#1864).
 *
 * Re-exports all zero-domain helpers from `use-case-weights-core.ts` with
 * strict reference identity and wraps `extractCategoryCriteriaScores` and
 * `computeCustomWeightedScore5` with `rate-domain-shell` product fallbacks
 * (DOS/Rate#4966).
 */
import type { MasterProduct } from '@repo/shared-data';
import type { RatingCriterionKey } from '@repo/shared-data/rules';
import {
  CRITERION_RANK_WRITERS,
  type LeaderboardCriteriaBreakdown,
} from './leaderboard-score-utils';
import {
  getMasterProductCategorySlug,
  resolveCompareEffectiveUserRating,
} from './rate-domain-shell';
import { isPlainRecord } from './client-guards';
import {
  computeCustomWeightedScore5 as computeCustomWeightedScore5Core,
  extractCategoryCriteriaScoresForCategory,
  toSafeProductSnapshot,
  type CategoryCriteriaScores,
  type CustomWeightedScoreResult,
} from './use-case-weights-core';

export {
  availableCategoryUseCasePresets,
  defaultCategoryWeights,
  extractCategoryCriteriaScoresForCategory,
  formatNormalizedWeightSummary,
  isDefaultCategoryWeights,
  mergeUseCaseQueryIntoSearch,
  normalizeCategoryWeights,
  parseUseCaseWeightsFromParams,
  parseWeightsParam,
  resolveCategoryPreset,
  resolveLocalizedPresetName,
  sanitizeSliderWeight,
  scoredCategoryCriteriaForProducts,
  serializeWeightsParam,
  sharedCategoryCriteriaForPair,
  toLegacyCriteriaWeights,
  toLegacyVersusPersona,
  type ActiveWeightMode,
  type CategoryCriteriaScores,
  type CategoryCriterionWeights,
  type CustomWeightedScoreResult,
  type NormalizedCategoryWeights,
  type ParsedUseCaseUrlState,
} from './use-case-weights-core';

const HAS_LONE_SURROGATE_RE =
  /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;
const UNSAFE_OBJECT_KEYS: ReadonlySet<string> = new Set<string>([
  '__proto__',
  'constructor',
  'prototype',
  'toString',
  'valueOf',
]);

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

/**
 * Extracts a product's real per-criterion scores (`0..5`) for `categorySlug`
 * (or infers the category slug from `product` via `getMasterProductCategorySlug`
 * when omitted), without ever fabricating missing criteria (`#1143`, `#1531 D9`).
 */
export function extractCategoryCriteriaScores(
  product: Partial<MasterProduct> | null | undefined,
  categorySlug?: string | null,
  minWriters: number = CRITERION_RANK_WRITERS,
  fallbackBreakdown?: LeaderboardCriteriaBreakdown | null
): Record<RatingCriterionKey, number | null> {
  let resolvedSlug: string | null | undefined = categorySlug;
  if (
    typeof categorySlug !== 'string' ||
    categorySlug.length > 64 ||
    HAS_LONE_SURROGATE_RE.test(categorySlug) ||
    !categorySlug.trim()
  ) {
    const safeProduct = isPlainRecord(product) ? product : null;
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
    resolvedSlug = inferred;
  }
  return extractCategoryCriteriaScoresForCategory(
    product,
    resolvedSlug,
    minWriters,
    fallbackBreakdown
  );
}

/**
 * Computes `Your Custom Score` (`0..5`, decimal-safe 2 decimals matching
 * `weightedCriteriaScore5`) alongside the unchanged official `Rate Score`
 * (`#1531 D3/D9`), falling back to `resolveCompareEffectiveUserRating` when
 * `options.product` is passed without `options.officialScore5`.
 */
export function computeCustomWeightedScore5(
  categorySlug: string | null | undefined,
  criteriaScores: CategoryCriteriaScores | null | undefined,
  rawWeights: unknown,
  options?: {
    readonly onlyCriteria?: readonly RatingCriterionKey[];
    readonly officialScore5?: number;
    readonly product?: Partial<MasterProduct> | null;
    readonly resolveOfficialScore5?: (product: MasterProduct) => number;
  }
): CustomWeightedScoreResult {
  if (isPlainRecord(options)) {
    const hasOfficial = ownValue(options, 'officialScore5') !== undefined;
    const hasResolver =
      typeof ownValue(options, 'resolveOfficialScore5') === 'function';
    const rawProduct = ownValue(options, 'product');
    if (!hasOfficial && !hasResolver && isPlainRecord(rawProduct)) {
      const rawOnlyCriteria = ownValue(options, 'onlyCriteria');
      return computeCustomWeightedScore5Core(
        categorySlug,
        criteriaScores,
        rawWeights,
        {
          ...(rawOnlyCriteria !== undefined
            ? {
                onlyCriteria: rawOnlyCriteria as readonly RatingCriterionKey[],
              }
            : {}),
          product: rawProduct as Partial<MasterProduct>,
          resolveOfficialScore5: resolveCompareEffectiveUserRating,
        }
      );
    }
  }
  return computeCustomWeightedScore5Core(
    categorySlug,
    criteriaScores,
    rawWeights,
    options
  );
}
