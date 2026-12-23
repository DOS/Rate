import type { EntityType, MasterProduct } from '@repo/shared-data';
import type {
  CrossPlatformDealRadarItem,
  CrossPlatformDealRadarResponse,
  CrossPlatformPriceSpreadItem,
} from '@/lib/deal-radar-client';
import {
  filterExpertCriteriaScoresForOrigin,
  type ExpertScoreOrigin,
} from '@/lib/expert-citations';
import {
  getMasterProductCategorySlug,
  isCanonicalCategorySlug,
  isImageUrl,
  normalizeCompareFiveStarRating,
  resolveListingPriceCurrency,
  resolveStoredRatingScore,
  usableImageUrls,
} from '@/lib/rate-domain-core';
import { localizedDealProductName } from '@/lib/product-display-title';
import { isPlainRecord } from '@/lib/client-guards';

const MAX_CLIENT_RADAR_SLUG_LEN = 160;

const VALID_ENTITY_TYPES: ReadonlySet<EntityType> = new Set([
  'product',
  'service',
  'place',
  'organization',
]);

const UNSAFE_KEYS: ReadonlySet<string> = new Set([
  '__proto__',
  'constructor',
  'prototype',
]);

function ownProp(obj: Record<string, unknown>, key: string): unknown {
  try {
    return Object.prototype.hasOwnProperty.call(obj, key)
      ? obj[key]
      : undefined;
  } catch {
    return undefined;
  }
}

function sanitizeText(value: unknown, maxLen: number): string | undefined {
  if (typeof value !== 'string') return undefined;
  const cleaned = value
    .replace(/\p{Cc}+/gu, '')
    .trim()
    .slice(0, maxLen);
  return cleaned || undefined;
}

function finitePositiveNumber(value: unknown): number | null {
  if (typeof value === 'number') {
    return Number.isFinite(value) && value > 0 ? value : null;
  }
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (!trimmed || trimmed.length > 32) return null;
    const parsed = Number(trimmed);
    return Number.isFinite(parsed) && parsed > 0 ? parsed : null;
  }
  return null;
}

function finiteNonNegativeNumber(value: unknown): number | null {
  if (typeof value === 'number') {
    return Number.isFinite(value) && value >= 0 ? value : null;
  }
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (!trimmed || trimmed.length > 32) return null;
    const parsed = Number(trimmed);
    return Number.isFinite(parsed) && parsed >= 0 ? parsed : null;
  }
  return null;
}

function copyNonEmptyRecord(
  value: unknown
): Record<string, unknown> | undefined {
  if (!isPlainRecord(value)) return undefined;
  let keys: string[];
  try {
    keys = Object.keys(value);
  } catch {
    return undefined;
  }
  const out: Record<string, unknown> = {};
  let hasAny = false;
  for (const key of keys) {
    if (UNSAFE_KEYS.has(key)) continue;
    const entry = ownProp(value, key);
    if (entry === undefined) continue;
    out[key] = entry;
    hasAny = true;
  }
  return hasAny ? out : undefined;
}

function sanitizeEntityType(value: unknown): EntityType | undefined {
  if (typeof value !== 'string') return undefined;
  const normalized = value
    .replace(/\p{Cc}+/gu, '')
    .trim()
    .toLowerCase();
  return VALID_ENTITY_TYPES.has(normalized as EntityType)
    ? (normalized as EntityType)
    : undefined;
}

function sanitizeExpertOrigin(value: unknown): ExpertScoreOrigin | undefined {
  return value === 'external_expert' ||
    value === 'automated_benchmark' ||
    value === 'mixed'
    ? value
    : undefined;
}

function sanitizeVariantKey(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.replace(/\p{Cc}+/gu, '').trim();
  return trimmed || undefined;
}

function normalizeNonNegativeInt(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0
    ? Math.floor(value)
    : 0;
}

function canonicalRadarHref(
  categorySlug: string | undefined,
  productSlug: string | undefined,
  itemSlug: string | undefined,
  variantKey: string | undefined
): string | null {
  if (!categorySlug) return null;
  const targetSlug = itemSlug || productSlug;
  if (!targetSlug) return null;
  const query = variantKey ? `?v=${encodeURIComponent(variantKey)}` : '';
  return `/${categorySlug}/${targetSlug}${query}`;
}

/**
 * Minimal client-safe product shape serialized across the `/deals` Server ->
 * Client boundary into `LazyDealFinderWorkspace` / `DealFinderWorkspace`
 * (DOS/Rate#4597).
 *
 * Strips heavy server-only fields (`description`, `specifications`, verbose
 * `metadata`, extra `images`, `key_specs`, `colors`, `item_variants`,
 * `spec_provenance`, `expert_review_summary`, timestamps) AND omits client-dead
 * or default-valued fields (`id`, `model`, redundant `category_id`, empty
 * `specifications: {}`, empty `images: []`, superseded `user_rating_weighted` /
 * `average_rating` / `total_reviews`, redundant `max_price === min_price`,
 * `item_slug === slug`, and zero/null defaults) while preserving `model_key`
 * for production row-budget guards and full scoring / 5-star UI parity.
 */
export interface SlimDealsClientProduct {
  readonly brand?: string | null;
  readonly model_key?: string | null;
  readonly name?: string | null;
  readonly slug?: string | null;
  readonly item_slug?: string;
  readonly thumbnail?: string;
  readonly images?: string[];
  readonly min_price?: number;
  readonly max_price?: number;
  readonly merchant_count?: number;
  readonly rating_score?: number;
  readonly user_rating_weighted?: number;
  readonly average_rating?: number;
  readonly total_reviews?: number;
  readonly authentic_review_count?: number;
  readonly expert_rating?: number;
  readonly expert_review_count?: number;
  readonly expert_score_origin?: ExpertScoreOrigin;
  readonly expert_criteria_scores?: Record<string, unknown>;
  readonly criteria_scores?: Record<string, unknown>;
  readonly entity_type?: EntityType;
  readonly metadata?: {
    readonly category_slug?: string;
    readonly currency?: string;
  };
  readonly category_id?: string | null;
}

/**
 * Projects a `MasterProduct` (raw or pre-slimmed via `withDealRow`) down to
 * the exact minimal fields read on the `/deals` client boundary (DOS/Rate#4597).
 */
export function slimDealsProductForClient<T extends MasterProduct>(
  product: T
): T {
  const record = isPlainRecord(product) ? product : {};
  const brand = ownProp(record, 'brand');
  const modelKey = ownProp(record, 'model_key');
  const name = ownProp(record, 'name');
  const rawSlug = ownProp(record, 'slug');
  const slug = typeof rawSlug === 'string' ? rawSlug : undefined;
  const rawItemSlug = ownProp(record, 'item_slug');
  const itemSlug =
    typeof rawItemSlug === 'string' &&
    rawItemSlug.trim() &&
    rawItemSlug.trim() !== slug
      ? rawItemSlug.trim()
      : undefined;

  const rawThumbnail = ownProp(record, 'thumbnail');
  const hasValidThumbnail =
    typeof rawThumbnail === 'string' && isImageUrl(rawThumbnail);
  const thumbnail = hasValidThumbnail ? rawThumbnail.trim() : undefined;
  const rawImages = ownProp(record, 'images');
  const fallbackImages = hasValidThumbnail
    ? undefined
    : usableImageUrls(Array.isArray(rawImages) ? rawImages : undefined).slice(
        0,
        1
      );
  const images =
    fallbackImages && fallbackImages.length > 0 ? fallbackImages : undefined;

  const minPrice = finitePositiveNumber(ownProp(record, 'min_price'));
  const rawMaxPrice = finitePositiveNumber(ownProp(record, 'max_price'));
  const maxPrice =
    rawMaxPrice !== null && (minPrice === null || rawMaxPrice > minPrice)
      ? rawMaxPrice
      : undefined;

  const rawMerchantCount = finitePositiveNumber(
    ownProp(record, 'merchant_count')
  );
  const merchantCount =
    rawMerchantCount !== null ? Math.floor(rawMerchantCount) : undefined;

  const rawRatingScore = ownProp(record, 'rating_score');
  const rawUserRatingWeighted = ownProp(record, 'user_rating_weighted');
  const rawAverageRating = ownProp(record, 'average_rating');
  const totalReviews = finitePositiveNumber(ownProp(record, 'total_reviews'));
  const authenticReviews = finiteNonNegativeNumber(
    ownProp(record, 'authentic_review_count')
  );

  // Preserve the exact effective rating precedence and scale normalization
  // (5-point, 10-point, and 100-point) from `resolveCompareEffectiveUserRating`
  // and `scoreDealRow` without shipping superseded rating/review columns.
  let outRatingScore: number | undefined;
  let outUserRatingWeighted: number | undefined;
  let outAverageRating: number | undefined;
  let outTotalReviews: number | undefined;
  let outAuthenticReviews: number | undefined;

  const storedRating5 = resolveStoredRatingScore(
    record as unknown as MasterProduct
  );
  const weightedRating5 = normalizeCompareFiveStarRating(
    rawUserRatingWeighted as number | string | null | undefined
  );
  const averageRating5 = normalizeCompareFiveStarRating(
    rawAverageRating as number | string | null | undefined
  );

  if (storedRating5 > 0) {
    outRatingScore = finitePositiveNumber(rawRatingScore) ?? storedRating5;
  } else if (weightedRating5 > 0) {
    outUserRatingWeighted =
      finitePositiveNumber(rawUserRatingWeighted) ?? weightedRating5;
  } else if (
    averageRating5 > 0 &&
    totalReviews !== null &&
    authenticReviews !== 0
  ) {
    outAverageRating = finitePositiveNumber(rawAverageRating) ?? averageRating5;
    outTotalReviews = Math.floor(totalReviews);
  }

  if (authenticReviews !== null) {
    if (authenticReviews > 0) {
      outAuthenticReviews = Math.floor(authenticReviews);
    }
    // When authenticReviews === 0, omitting both authentic_review_count and
    // total_reviews yields authenticReviewCount = 0 in scoreDealRow.
  } else if (totalReviews !== null && outTotalReviews === undefined) {
    outTotalReviews = Math.floor(totalReviews);
  }

  const rawExpertRating = finitePositiveNumber(
    ownProp(record, 'expert_rating')
  );
  const expertRating =
    rawExpertRating !== null && rawExpertRating <= 10
      ? rawExpertRating
      : undefined;
  const rawExpertReviewCount = finitePositiveNumber(
    ownProp(record, 'expert_review_count')
  );
  const expertReviewCount =
    rawExpertReviewCount !== null && expertRating !== undefined
      ? Math.round(rawExpertReviewCount)
      : undefined;
  const rawExpertOrigin = sanitizeExpertOrigin(
    ownProp(record, 'expert_score_origin')
  );

  const rawMeta = ownProp(record, 'metadata');
  const rawMetaSlug = isPlainRecord(rawMeta)
    ? sanitizeText(ownProp(rawMeta, 'category_slug'), 64)?.toLowerCase()
    : undefined;
  const rawSpecs = ownProp(record, 'specifications');
  const rawSpecsSlug = isPlainRecord(rawSpecs)
    ? sanitizeText(ownProp(rawSpecs, 'category_slug'), 64)?.toLowerCase()
    : undefined;
  const resolvedSlug = isCanonicalCategorySlug(rawMetaSlug)
    ? rawMetaSlug
    : isCanonicalCategorySlug(rawSpecsSlug)
      ? rawSpecsSlug
      : getMasterProductCategorySlug(record as unknown as MasterProduct);
  const canonicalCategorySlug = isCanonicalCategorySlug(resolvedSlug)
    ? resolvedSlug
    : undefined;

  const rawCurrency = isPlainRecord(rawMeta)
    ? sanitizeText(ownProp(rawMeta, 'currency'), 16)
    : undefined;
  const normalizedCurrency = rawCurrency
    ? rawCurrency.toUpperCase()
    : undefined;
  const categoryDefaultCurrency = resolveListingPriceCurrency({
    categorySlug: canonicalCategorySlug,
  });
  const currency =
    normalizedCurrency && normalizedCurrency !== categoryDefaultCurrency
      ? normalizedCurrency
      : undefined;

  const metadata =
    canonicalCategorySlug || currency
      ? {
          ...(canonicalCategorySlug
            ? { category_slug: canonicalCategorySlug }
            : {}),
          ...(currency ? { currency } : {}),
        }
      : undefined;

  const categoryId =
    !canonicalCategorySlug && typeof ownProp(record, 'category_id') === 'string'
      ? (ownProp(record, 'category_id') as string)
      : undefined;

  const expertCriteriaScores = copyNonEmptyRecord(
    filterExpertCriteriaScoresForOrigin(
      ownProp(record, 'expert_criteria_scores'),
      canonicalCategorySlug ?? null,
      rawExpertOrigin
    )
  );
  const expertScoreOrigin =
    rawExpertOrigin !== undefined &&
    (expertRating !== undefined || expertCriteriaScores !== undefined)
      ? rawExpertOrigin
      : undefined;
  const criteriaScores = copyNonEmptyRecord(ownProp(record, 'criteria_scores'));
  const entityType = sanitizeEntityType(ownProp(record, 'entity_type'));

  const out: SlimDealsClientProduct = {
    ...(brand !== undefined && brand !== null && brand !== ''
      ? { brand: brand as string }
      : {}),
    ...(modelKey !== undefined && modelKey !== null && modelKey !== ''
      ? { model_key: modelKey as string }
      : {}),
    ...(name !== undefined && name !== null && name !== ''
      ? { name: name as string }
      : {}),
    ...(slug !== undefined ? { slug } : {}),
    ...(itemSlug !== undefined ? { item_slug: itemSlug } : {}),
    ...(thumbnail !== undefined ? { thumbnail } : {}),
    ...(images !== undefined ? { images } : {}),
    ...(minPrice !== null ? { min_price: minPrice } : {}),
    ...(maxPrice !== undefined ? { max_price: maxPrice } : {}),
    ...(merchantCount !== undefined ? { merchant_count: merchantCount } : {}),
    ...(outRatingScore !== undefined ? { rating_score: outRatingScore } : {}),
    ...(outUserRatingWeighted !== undefined
      ? { user_rating_weighted: outUserRatingWeighted }
      : {}),
    ...(outAverageRating !== undefined
      ? { average_rating: outAverageRating }
      : {}),
    ...(outTotalReviews !== undefined
      ? { total_reviews: outTotalReviews }
      : {}),
    ...(outAuthenticReviews !== undefined
      ? { authentic_review_count: outAuthenticReviews }
      : {}),
    ...(expertRating !== undefined ? { expert_rating: expertRating } : {}),
    ...(expertReviewCount !== undefined
      ? { expert_review_count: expertReviewCount }
      : {}),
    ...(expertScoreOrigin !== undefined
      ? { expert_score_origin: expertScoreOrigin }
      : {}),
    ...(expertCriteriaScores !== undefined
      ? { expert_criteria_scores: expertCriteriaScores }
      : {}),
    ...(criteriaScores !== undefined
      ? { criteria_scores: criteriaScores }
      : {}),
    ...(entityType && entityType !== 'product'
      ? { entity_type: entityType }
      : {}),
    ...(metadata !== undefined ? { metadata } : {}),
    ...(categoryId !== undefined ? { category_id: categoryId } : {}),
  };

  return out as unknown as T;
}

function slimRadarDealForClient(
  raw: unknown,
  locale?: string | null
): Record<string, unknown> | null {
  if (!isPlainRecord(raw)) return null;
  const productSlug =
    typeof ownProp(raw, 'productSlug') === 'string'
      ? (ownProp(raw, 'productSlug') as string)
      : undefined;
  const rawVariantKey = ownProp(raw, 'variantKey');
  const variantKey = sanitizeVariantKey(rawVariantKey);
  const rawItemSlug = ownProp(raw, 'itemSlug');
  const trimmedItemSlug =
    typeof rawItemSlug === 'string' && rawItemSlug.trim()
      ? rawItemSlug.trim()
      : undefined;
  // Keep `itemSlug` whenever it differs from `productSlug` OR when `variantKey`
  // is present so `resolveRadarProductHref` preserves the `?v=` variant query.
  const itemSlug =
    trimmedItemSlug &&
    (trimmedItemSlug !== productSlug || variantKey !== undefined)
      ? trimmedItemSlug
      : undefined;
  const categorySlug =
    typeof ownProp(raw, 'categorySlug') === 'string'
      ? (ownProp(raw, 'categorySlug') as string)
      : undefined;
  const rawHref =
    typeof ownProp(raw, 'productHref') === 'string'
      ? (ownProp(raw, 'productHref') as string).trim()
      : undefined;
  const derivedHref = canonicalRadarHref(
    categorySlug,
    productSlug,
    itemSlug,
    itemSlug ? variantKey : undefined
  );
  const canClientReconstructSlug =
    (!productSlug || productSlug.length <= MAX_CLIENT_RADAR_SLUG_LEN) &&
    (!trimmedItemSlug || trimmedItemSlug.length <= MAX_CLIENT_RADAR_SLUG_LEN);
  const productHref =
    rawHref && (!canClientReconstructSlug || rawHref !== derivedHref)
      ? rawHref
      : undefined;
  // Preserve `itemSlug` whenever `productHref` is emitted too so
  // `resolveRadarProductHref` enters its `cleanItemSlug` branch and honors
  // explicit `variantKey: null` to strip any stale `?v=` query.
  const outItemSlug =
    itemSlug !== undefined
      ? itemSlug
      : trimmedItemSlug && productHref !== undefined
        ? trimmedItemSlug
        : undefined;
  // Preserve explicit `variantKey: null` whenever `productHref` is still sent
  // so `resolveRadarProductHref` suppresses any stale `?v=` query in the href.
  const outVariantKey: string | null | undefined =
    variantKey !== undefined
      ? variantKey
      : rawVariantKey === null && productHref !== undefined
        ? null
        : undefined;

  const productName = localizedDealProductName(
    raw as unknown as Pick<
      CrossPlatformDealRadarItem,
      'productName' | 'displayNames'
    >,
    locale
  );

  const rawImageUrl = ownProp(raw, 'imageUrl');
  const imageUrl =
    typeof rawImageUrl === 'string' && rawImageUrl.trim()
      ? rawImageUrl.trim()
      : undefined;

  const rawCurrency = ownProp(raw, 'currency');
  const normalizedCurrency =
    rawCurrency === 'VND' || rawCurrency === 'PCT' ? rawCurrency : undefined;
  const defaultRadarCurrency = resolveListingPriceCurrency({
    categorySlug: isCanonicalCategorySlug(categorySlug)
      ? categorySlug
      : undefined,
  });
  // Always keep 'PCT' because `buildRadarIndex` reads raw radar entries
  // directly without a category-level currency fallback.
  const currency =
    normalizedCurrency &&
    (normalizedCurrency === 'PCT' ||
      normalizedCurrency !== defaultRadarCurrency)
      ? normalizedCurrency
      : undefined;

  const priceCurrent = finitePositiveNumber(ownProp(raw, 'priceCurrent')) ?? 0;
  const rawPriceOriginal = finitePositiveNumber(ownProp(raw, 'priceOriginal'));
  const priceOriginal =
    rawPriceOriginal !== null && rawPriceOriginal > priceCurrent
      ? rawPriceOriginal
      : undefined;

  const marketMedianPrice =
    finitePositiveNumber(ownProp(raw, 'marketMedianPrice')) ?? 0;
  const savingsVsMedianVnd = finitePositiveNumber(
    ownProp(raw, 'savingsVsMedianVnd')
  );
  const savingsVsMedianPct = finitePositiveNumber(
    ownProp(raw, 'savingsVsMedianPct')
  );
  const claimedDiscountPct = finitePositiveNumber(
    ownProp(raw, 'claimedDiscountPct')
  );
  const fakeMarkupPct = finitePositiveNumber(ownProp(raw, 'fakeMarkupPct'));
  const expertScore = finitePositiveNumber(ownProp(raw, 'jreviewsScore10'));
  const isOfficialMall = ownProp(raw, 'isOfficialMall') === true;

  return {
    id: ownProp(raw, 'id'),
    verdict: ownProp(raw, 'verdict'),
    productSlug,
    ...(outItemSlug !== undefined ? { itemSlug: outItemSlug } : {}),
    ...(outVariantKey !== undefined ? { variantKey: outVariantKey } : {}),
    productName,
    brand: ownProp(raw, 'brand'),
    categorySlug,
    ...(productHref !== undefined ? { productHref } : {}),
    ...(imageUrl !== undefined ? { imageUrl } : {}),
    platform: ownProp(raw, 'platform'),
    merchantName: ownProp(raw, 'merchantName'),
    ...(isOfficialMall ? { isOfficialMall: true } : {}),
    ...(currency !== undefined ? { currency } : {}),
    priceCurrent,
    ...(priceOriginal !== undefined ? { priceOriginal } : {}),
    ...(marketMedianPrice > 0 ? { marketMedianPrice } : {}),
    ...(savingsVsMedianVnd !== null ? { savingsVsMedianVnd } : {}),
    ...(savingsVsMedianPct !== null ? { savingsVsMedianPct } : {}),
    ...(claimedDiscountPct !== null ? { claimedDiscountPct } : {}),
    ...(fakeMarkupPct !== null ? { fakeMarkupPct } : {}),
    ...(expertScore !== null ? { jreviewsScore10: expertScore } : {}),
  };
}

function slimRadarSpreadForClient(
  raw: unknown,
  locale?: string | null
): Record<string, unknown> | null {
  if (!isPlainRecord(raw)) return null;
  const productSlug =
    typeof ownProp(raw, 'productSlug') === 'string'
      ? (ownProp(raw, 'productSlug') as string)
      : undefined;
  const rawVariantKey = ownProp(raw, 'variantKey');
  const variantKey = sanitizeVariantKey(rawVariantKey);
  const rawItemSlug = ownProp(raw, 'itemSlug');
  const trimmedItemSlug =
    typeof rawItemSlug === 'string' && rawItemSlug.trim()
      ? rawItemSlug.trim()
      : undefined;
  // Keep `itemSlug` whenever it differs from `productSlug` OR when `variantKey`
  // is present so `resolveRadarProductHref` preserves the `?v=` variant query.
  const itemSlug =
    trimmedItemSlug &&
    (trimmedItemSlug !== productSlug || variantKey !== undefined)
      ? trimmedItemSlug
      : undefined;
  const categorySlug =
    typeof ownProp(raw, 'categorySlug') === 'string'
      ? (ownProp(raw, 'categorySlug') as string)
      : undefined;
  const rawHref =
    typeof ownProp(raw, 'productHref') === 'string'
      ? (ownProp(raw, 'productHref') as string).trim()
      : undefined;
  const derivedHref = canonicalRadarHref(
    categorySlug,
    productSlug,
    itemSlug,
    itemSlug ? variantKey : undefined
  );
  const canClientReconstructSlug =
    (!productSlug || productSlug.length <= MAX_CLIENT_RADAR_SLUG_LEN) &&
    (!trimmedItemSlug || trimmedItemSlug.length <= MAX_CLIENT_RADAR_SLUG_LEN);
  const productHref =
    rawHref && (!canClientReconstructSlug || rawHref !== derivedHref)
      ? rawHref
      : undefined;
  // Preserve `itemSlug` whenever `productHref` is emitted too so
  // `resolveRadarProductHref` enters its `cleanItemSlug` branch and honors
  // explicit `variantKey: null` to strip any stale `?v=` query.
  const outItemSlug =
    itemSlug !== undefined
      ? itemSlug
      : trimmedItemSlug && productHref !== undefined
        ? trimmedItemSlug
        : undefined;
  // Preserve explicit `variantKey: null` whenever `productHref` is still sent
  // so `resolveRadarProductHref` suppresses any stale `?v=` query in the href.
  const outVariantKey: string | null | undefined =
    variantKey !== undefined
      ? variantKey
      : rawVariantKey === null && productHref !== undefined
        ? null
        : undefined;

  const productName = localizedDealProductName(
    raw as unknown as Pick<
      CrossPlatformPriceSpreadItem,
      'productName' | 'displayNames'
    >,
    locale
  );

  const rawImageUrl = ownProp(raw, 'imageUrl');
  const imageUrl =
    typeof rawImageUrl === 'string' && rawImageUrl.trim()
      ? rawImageUrl.trim()
      : undefined;

  const rawCurrency = ownProp(raw, 'currency');
  const normalizedCurrency =
    rawCurrency === 'VND' || rawCurrency === 'PCT' ? rawCurrency : undefined;
  const defaultRadarCurrency = resolveListingPriceCurrency({
    categorySlug: isCanonicalCategorySlug(categorySlug)
      ? categorySlug
      : undefined,
  });
  // Always keep 'PCT' because `buildRadarIndex` reads raw radar entries
  // directly without a category-level currency fallback.
  const currency =
    normalizedCurrency &&
    (normalizedCurrency === 'PCT' ||
      normalizedCurrency !== defaultRadarCurrency)
      ? normalizedCurrency
      : undefined;

  const medianPrice = finitePositiveNumber(ownProp(raw, 'medianPrice'));

  return {
    id: ownProp(raw, 'id'),
    productSlug,
    ...(outItemSlug !== undefined ? { itemSlug: outItemSlug } : {}),
    ...(outVariantKey !== undefined ? { variantKey: outVariantKey } : {}),
    productName,
    brand: ownProp(raw, 'brand'),
    categorySlug,
    ...(productHref !== undefined ? { productHref } : {}),
    ...(imageUrl !== undefined ? { imageUrl } : {}),
    ...(currency !== undefined ? { currency } : {}),
    minPrice: ownProp(raw, 'minPrice'),
    maxPrice: ownProp(raw, 'maxPrice'),
    ...(medianPrice !== null ? { medianPrice } : {}),
    spreadVnd: ownProp(raw, 'spreadVnd'),
    spreadPct: ownProp(raw, 'spreadPct'),
    cheapestPlatform: ownProp(raw, 'cheapestPlatform'),
    cheapestMerchantName: ownProp(raw, 'cheapestMerchantName'),
    priciestPlatform: ownProp(raw, 'priciestPlatform'),
    priciestMerchantName: ownProp(raw, 'priciestMerchantName'),
  };
}

/**
 * Omits default, null, zero, and canonical-derivable fields from a
 * `CrossPlatformDealRadarResponse` before serializing across the `/deals`
 * RSC boundary (DOS/Rate#4597). `sanitizeRadarDealItem` and
 * `sanitizeRadarSpreadItem` restore defaults and derive canonical `productHref`
 * identically on the client.
 */
export function slimDealsRadarForClient(
  radar: CrossPlatformDealRadarResponse | null | undefined,
  locale?: string | null
): CrossPlatformDealRadarResponse | null {
  if (!isPlainRecord(radar)) return null;
  const rawGenuine = ownProp(radar, 'genuineDeals');
  const rawTraps = ownProp(radar, 'fakeSaleTraps');
  const rawSpreads = ownProp(radar, 'priceSpreadLeaders');

  const genuineDeals: Record<string, unknown>[] = [];
  if (Array.isArray(rawGenuine)) {
    for (const item of rawGenuine) {
      const slim = slimRadarDealForClient(item, locale);
      if (slim) genuineDeals.push(slim);
    }
  }
  const fakeSaleTraps: Record<string, unknown>[] = [];
  if (Array.isArray(rawTraps)) {
    for (const item of rawTraps) {
      const slim = slimRadarDealForClient(item, locale);
      if (slim) fakeSaleTraps.push(slim);
    }
  }
  const priceSpreadLeaders: Record<string, unknown>[] = [];
  if (Array.isArray(rawSpreads)) {
    for (const item of rawSpreads) {
      const slim = slimRadarSpreadForClient(item, locale);
      if (slim) priceSpreadLeaders.push(slim);
    }
  }

  return {
    totalClustersAnalyzed: normalizeNonNegativeInt(
      ownProp(radar, 'totalClustersAnalyzed')
    ),
    totalOffersAnalyzed: normalizeNonNegativeInt(
      ownProp(radar, 'totalOffersAnalyzed')
    ),
    genuineDeals,
    fakeSaleTraps,
    priceSpreadLeaders,
  } as unknown as CrossPlatformDealRadarResponse;
}
