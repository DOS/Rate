import type { EntityType, MasterProduct } from '@repo/shared-data';
import type { ItemCatalogRow } from './item-directory';
import {
  filterExpertCriteriaScoresForOrigin,
  type ExpertScoreOrigin,
} from './expert-citations';
import {
  getMasterProductCategorySlug,
  isImageUrl,
  usableImageUrls,
  type CanonicalCategorySlug,
} from './rate-domain-core';
import { isPlainOrDelegatedRecord } from './client-guards';

export interface CompareCandidateMetadataDto {
  readonly category_slug: CanonicalCategorySlug;
  readonly currency?: string;
}

/**
 * Slim projection of a catalog candidate row for `/compare` and
 * `/compare/[versus]` RSC payloads (DOS/Rate#4625).
 *
 * Keeps only the fields required by `VersusMatchupSwitcher`,
 * `CompareWorkspace`, `CompareHubSsrFacade`, and leaderboard/popular-battle
 * ranking while stripping heavy `images[]`, `specifications`,
 * `spec_provenance`, `expert_review_summary`, `description`, `colors`,
 * `key_specs`, `item_variants`, `created_at`, and `updated_at`.
 */
export interface CompareCandidateDto {
  readonly id: string;
  readonly slug: string;
  readonly item_slug?: string;
  readonly name: string;
  readonly brand: string;
  readonly model: string;
  readonly model_key?: string;
  readonly category_id: string;
  readonly entity_type?: EntityType;
  readonly thumbnail: string | null;
  readonly min_price: number;
  readonly max_price?: number;
  readonly merchant_count?: number;
  readonly rating_score?: number | null;
  readonly user_rating_weighted?: number | null;
  readonly average_rating?: number | null;
  readonly total_reviews?: number | null;
  readonly authentic_review_count?: number | null;
  readonly expert_rating?: number | null;
  readonly expert_review_count?: number | null;
  readonly expert_score_origin?: ExpertScoreOrigin;
  readonly expert_criteria_scores?: Record<string, unknown>;
  readonly criteria_scores?: Record<string, unknown>;
  readonly currency?: string;
  readonly metadata: CompareCandidateMetadataDto;
}

export const COMPARE_CANDIDATE_STRIPPED_KEYS = [
  'images',
  'specifications',
  'spec_provenance',
  'expert_review_summary',
  'description',
  'colors',
  'created_at',
  'updated_at',
  'key_specs',
  'item_variants',
] as const;

export const COMPARE_WORKSPACE_PRODUCT_STRIPPED_KEYS = [
  'images',
  'spec_provenance',
  'expert_review_summary',
  'description',
  'created_at',
  'updated_at',
  'item_variants',
] as const;

export interface CompareWorkspaceProductDto extends CompareCandidateDto {
  readonly display_name?: string;
  readonly colors?: readonly string[];
  readonly specifications?: Record<string, unknown>;
  readonly key_specs?: Record<string, unknown>;
  readonly screen_size_inch?: number;
  readonly ram_gb?: number;
  readonly storage_gb?: number;
  readonly battery_mah?: number;
  readonly has_5g?: boolean;
}

export interface VersusScoreboardProductDto {
  readonly slug: string;
  readonly min_price: number;
  readonly currency?: string;
  readonly metadata: CompareCandidateMetadataDto;
  readonly criteria_scores?: Record<string, unknown>;
  readonly expert_criteria_scores?: Record<string, unknown>;
  readonly expert_score_origin?: ExpertScoreOrigin;
}

const UNSAFE_KEYS: ReadonlySet<string> = new Set([
  '__proto__',
  'constructor',
  'prototype',
]);

const VALID_ENTITY_TYPES: ReadonlySet<EntityType> = new Set([
  'product',
  'service',
  'place',
  'organization',
]);

const CONTROL_CHARS_RE = /\p{Cc}+/gu;

function ownProp(obj: Record<string, unknown>, key: string): unknown {
  if (UNSAFE_KEYS.has(key)) return undefined;
  try {
    return Object.prototype.hasOwnProperty.call(obj, key)
      ? obj[key]
      : undefined;
  } catch {
    return undefined;
  }
}

function sanitizeShortText(value: unknown, maxLen: number): string | undefined {
  if (typeof value !== 'string') return undefined;
  const cleaned = value.replace(CONTROL_CHARS_RE, '').trim().slice(0, maxLen);
  return cleaned || undefined;
}

function sanitizeEntityType(value: unknown): EntityType | undefined {
  if (typeof value !== 'string') return undefined;
  const normalized = value.replace(CONTROL_CHARS_RE, '').trim().toLowerCase();
  return VALID_ENTITY_TYPES.has(normalized as EntityType)
    ? (normalized as EntityType)
    : undefined;
}

function copyNonEmptyOwnRecord(
  value: unknown
): Record<string, unknown> | undefined {
  if (!isPlainOrDelegatedRecord(value)) return undefined;
  let keys: string[];
  try {
    keys = Object.keys(value);
  } catch {
    return undefined;
  }
  const out: Record<string, unknown> = {};
  let hasAny = false;
  for (let i = 0; i < keys.length; i += 1) {
    const key = keys[i]!;
    if (UNSAFE_KEYS.has(key)) continue;
    const entry = ownProp(value, key);
    if (entry === undefined) continue;
    out[key] = entry;
    hasAny = true;
  }
  return hasAny ? out : undefined;
}

function resolveCandidateThumbnail(
  record: Record<string, unknown>
): string | null {
  const rawThumbnail = ownProp(record, 'thumbnail');
  if (typeof rawThumbnail === 'string' && isImageUrl(rawThumbnail)) {
    return rawThumbnail.trim();
  }
  const rawImages = ownProp(record, 'images');
  const firstUsable = usableImageUrls(
    Array.isArray(rawImages) ? rawImages : undefined
  )[0];
  return typeof firstUsable === 'string' && firstUsable ? firstUsable : null;
}

/**
 * Projects a `MasterProduct` / `ItemCatalogRow` to a slim `CompareCandidateDto`
 * containing only the fields needed by compare switchers, pickers, and ranking.
 */
export function toCompareCandidateDto(
  product: MasterProduct | ItemCatalogRow
): CompareCandidateDto {
  const record = isPlainOrDelegatedRecord(product)
    ? (product as unknown as Record<string, unknown>)
    : {};

  const resolvedCategorySlug = getMasterProductCategorySlug(
    record as unknown as MasterProduct
  );

  const rawId = ownProp(record, 'id');
  const rawSlug = ownProp(record, 'slug');
  const rawItemSlug = ownProp(record, 'item_slug');
  const rawName = ownProp(record, 'name');
  const rawBrand = ownProp(record, 'brand');
  const rawModel = ownProp(record, 'model');
  const rawModelKey = ownProp(record, 'model_key');
  const rawCategoryId = ownProp(record, 'category_id');
  const entityType = sanitizeEntityType(ownProp(record, 'entity_type'));
  const thumbnail = resolveCandidateThumbnail(record);

  const rawMinPrice = ownProp(record, 'min_price');
  const minPrice =
    typeof rawMinPrice === 'number' && Number.isFinite(rawMinPrice)
      ? rawMinPrice
      : 0;
  const rawMaxPrice = ownProp(record, 'max_price');
  const rawMerchantCount = ownProp(record, 'merchant_count');
  const rawRatingScore = ownProp(record, 'rating_score');
  const rawUserRatingWeighted = ownProp(record, 'user_rating_weighted');
  const rawAverageRating = ownProp(record, 'average_rating');
  const rawTotalReviews = ownProp(record, 'total_reviews');
  const rawAuthenticReviews = ownProp(record, 'authentic_review_count');
  const rawExpertRating = ownProp(record, 'expert_rating');
  const rawExpertReviewCount = ownProp(record, 'expert_review_count');
  const expertReviewCount =
    typeof rawExpertReviewCount === 'number' &&
    Number.isFinite(rawExpertReviewCount) &&
    rawExpertReviewCount > 0
      ? Math.round(rawExpertReviewCount)
      : undefined;
  const rawExpertOrigin = ownProp(record, 'expert_score_origin');
  const expertScoreOrigin: ExpertScoreOrigin | undefined =
    rawExpertOrigin === 'external_expert' ||
    rawExpertOrigin === 'automated_benchmark' ||
    rawExpertOrigin === 'mixed'
      ? rawExpertOrigin
      : undefined;

  const expertCriteriaScores = copyNonEmptyOwnRecord(
    filterExpertCriteriaScoresForOrigin(
      ownProp(record, 'expert_criteria_scores'),
      resolvedCategorySlug,
      expertScoreOrigin
    )
  );
  const criteriaScores = copyNonEmptyOwnRecord(
    ownProp(record, 'criteria_scores')
  );

  const rawMeta = ownProp(record, 'metadata');
  const metaCurrency = isPlainOrDelegatedRecord(rawMeta)
    ? sanitizeShortText(ownProp(rawMeta, 'currency'), 16)
    : undefined;
  const ownCurrency = sanitizeShortText(ownProp(record, 'currency'), 16);

  const metadata: CompareCandidateMetadataDto = metaCurrency
    ? { category_slug: resolvedCategorySlug, currency: metaCurrency }
    : { category_slug: resolvedCategorySlug };

  const itemSlug = sanitizeShortText(rawItemSlug, 256);

  return {
    id: typeof rawId === 'string' ? rawId : '',
    slug: typeof rawSlug === 'string' ? rawSlug : '',
    ...(itemSlug ? { item_slug: itemSlug } : {}),
    name: typeof rawName === 'string' ? rawName : '',
    brand: typeof rawBrand === 'string' ? rawBrand : '',
    model: typeof rawModel === 'string' ? rawModel : '',
    ...(typeof rawModelKey === 'string' && rawModelKey
      ? { model_key: rawModelKey }
      : {}),
    category_id: typeof rawCategoryId === 'string' ? rawCategoryId : '',
    ...(entityType && entityType !== 'product'
      ? { entity_type: entityType }
      : {}),
    thumbnail,
    min_price: minPrice,
    ...(typeof rawMaxPrice === 'number' && Number.isFinite(rawMaxPrice)
      ? { max_price: rawMaxPrice }
      : {}),
    ...(typeof rawMerchantCount === 'number' &&
    Number.isFinite(rawMerchantCount)
      ? { merchant_count: rawMerchantCount }
      : {}),
    ...(rawRatingScore !== undefined
      ? { rating_score: rawRatingScore as number | null }
      : {}),
    ...(rawUserRatingWeighted !== undefined
      ? { user_rating_weighted: rawUserRatingWeighted as number | null }
      : {}),
    ...(rawAverageRating !== undefined
      ? { average_rating: rawAverageRating as number | null }
      : {}),
    ...(rawTotalReviews !== undefined
      ? { total_reviews: rawTotalReviews as number | null }
      : {}),
    ...(rawAuthenticReviews !== undefined
      ? { authentic_review_count: rawAuthenticReviews as number | null }
      : {}),
    ...(rawExpertRating !== undefined
      ? { expert_rating: rawExpertRating as number | null }
      : {}),
    ...(expertReviewCount !== undefined
      ? { expert_review_count: expertReviewCount }
      : {}),
    ...(expertScoreOrigin ? { expert_score_origin: expertScoreOrigin } : {}),
    ...(expertCriteriaScores
      ? { expert_criteria_scores: expertCriteriaScores }
      : {}),
    ...(criteriaScores ? { criteria_scores: criteriaScores } : {}),
    ...(ownCurrency ? { currency: ownCurrency } : {}),
    metadata,
  };
}

/**
 * Convenience adapter that projects a candidate row to `CompareCandidateDto`
 * while preserving the caller's `MasterProduct` / `ItemCatalogRow` array type
 * for compare client components.
 */
export function withCompareCandidateDto<T extends MasterProduct>(
  product: T
): T {
  return toCompareCandidateDto(product) as unknown as T;
}

function hasDesignColors(
  specifications: Record<string, unknown> | undefined
): boolean {
  if (!specifications) return false;
  const design = ownProp(specifications, 'design');
  if (!isPlainOrDelegatedRecord(design)) return false;
  const designColors = ownProp(design, 'colors');
  return (
    Array.isArray(designColors) &&
    designColors.some(
      (entry) => typeof entry === 'string' && entry.trim().length > 0
    )
  );
}

function sanitizeColorsList(value: unknown): readonly string[] | undefined {
  if (!Array.isArray(value) || value.length === 0) return undefined;
  const out: string[] = [];
  for (let i = 0; i < value.length && out.length < 32; i += 1) {
    const cleaned = sanitizeShortText(value[i], 64);
    if (cleaned) out.push(cleaned);
  }
  return out.length > 0 ? out : undefined;
}

/**
 * Projects a compared `MasterProduct` / `ItemCatalogRow` for `CompareWorkspace`
 * and `CompareHubSsrFacade` initial products (DOS/Rate#4759).
 *
 * Strips unused heavy blobs (`description`, `spec_provenance`,
 * `expert_review_summary`, `item_variants`, excess `images[]`, `created_at`,
 * `updated_at`, and `metadata.custom_fields`) while preserving
 * `specifications`, `key_specs`, fallback `colors` (only when
 * `specifications.design.colors` is absent/empty), and every rendered
 * display/rating/price field.
 */
export function toCompareWorkspaceProductDto(
  product: MasterProduct | ItemCatalogRow
): CompareWorkspaceProductDto {
  const base = toCompareCandidateDto(product);
  const record = isPlainOrDelegatedRecord(product)
    ? (product as unknown as Record<string, unknown>)
    : {};

  const displayName = sanitizeShortText(ownProp(record, 'display_name'), 256);
  const specifications = copyNonEmptyOwnRecord(
    ownProp(record, 'specifications')
  );
  const fallbackColors = hasDesignColors(specifications)
    ? undefined
    : sanitizeColorsList(ownProp(record, 'colors'));
  const keySpecs = copyNonEmptyOwnRecord(ownProp(record, 'key_specs'));
  const rawScreenSize = ownProp(record, 'screen_size_inch');
  const rawRamGb = ownProp(record, 'ram_gb');
  const rawStorageGb = ownProp(record, 'storage_gb');
  const rawBatteryMah = ownProp(record, 'battery_mah');
  const rawHas5g = ownProp(record, 'has_5g');

  return {
    ...base,
    ...(displayName ? { display_name: displayName } : {}),
    ...(fallbackColors ? { colors: fallbackColors } : {}),
    ...(specifications ? { specifications } : {}),
    ...(keySpecs ? { key_specs: keySpecs } : {}),
    ...(typeof rawScreenSize === 'number' &&
    Number.isFinite(rawScreenSize) &&
    rawScreenSize > 0
      ? { screen_size_inch: rawScreenSize }
      : {}),
    ...(typeof rawRamGb === 'number' &&
    Number.isFinite(rawRamGb) &&
    rawRamGb > 0
      ? { ram_gb: rawRamGb }
      : {}),
    ...(typeof rawStorageGb === 'number' &&
    Number.isFinite(rawStorageGb) &&
    rawStorageGb > 0
      ? { storage_gb: rawStorageGb }
      : {}),
    ...(typeof rawBatteryMah === 'number' &&
    Number.isFinite(rawBatteryMah) &&
    rawBatteryMah > 0
      ? { battery_mah: rawBatteryMah }
      : {}),
    ...(typeof rawHas5g === 'boolean' ? { has_5g: rawHas5g } : {}),
  };
}

/**
 * Convenience adapter that projects an initial compared product to
 * `CompareWorkspaceProductDto` while preserving the caller's `MasterProduct`
 * type for compare workspace and SSR facade props (DOS/Rate#4759).
 */
export function withCompareWorkspaceProductDto<T extends MasterProduct>(
  product: T
): T {
  return toCompareWorkspaceProductDto(product) as unknown as T;
}

/**
 * Projects `score.product` for `VersusInteractiveScoreboard` and
 * `VersusScoreboardSsrFacade` so raw `MasterProduct` rows never cross the RSC
 * boundary (DOS/Rate#4759).
 */
export function toVersusScoreboardProductDto(
  product: MasterProduct | ItemCatalogRow
): VersusScoreboardProductDto {
  const base = toCompareCandidateDto(product);
  return {
    slug: base.slug,
    min_price: base.min_price,
    ...(base.currency ? { currency: base.currency } : {}),
    metadata: base.metadata,
    ...(base.criteria_scores ? { criteria_scores: base.criteria_scores } : {}),
    ...(base.expert_criteria_scores
      ? { expert_criteria_scores: base.expert_criteria_scores }
      : {}),
    ...(base.expert_score_origin
      ? { expert_score_origin: base.expert_score_origin }
      : {}),
  };
}

/**
 * Returns a shallow copy of a `ScoredVersusItem` whose nested `.product` has
 * been compacted via `toVersusScoreboardProductDto` (DOS/Rate#4759).
 */
export function withCompactVersusScoreProduct<
  T extends { readonly product: MasterProduct },
>(score: T): T {
  return {
    ...score,
    product: toVersusScoreboardProductDto(
      score.product
    ) as unknown as T['product'],
  };
}
