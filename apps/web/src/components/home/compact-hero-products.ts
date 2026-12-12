import type { HeroProductSuggestion } from '@/lib/hero-products';

const UNSAFE_KEYS: ReadonlySet<string> = new Set([
  '__proto__',
  'constructor',
  'prototype',
]);

const RADIX_PREFIX_RE = /^[+-]?0[xbo]/i;

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    return false;
  }
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function isNonEmptyPlainRecord(
  value: unknown
): value is Record<string, unknown> {
  return isPlainRecord(value) && Object.keys(value).length > 0;
}

function parseFiniteNumber(value: unknown): number | null {
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) return null;
    return Object.is(value, -0) ? 0 : value;
  }
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (!trimmed || trimmed.length > 32 || RADIX_PREFIX_RE.test(trimmed)) {
      return null;
    }
    const parsed = Number(trimmed);
    if (!Number.isFinite(parsed)) return null;
    return Object.is(parsed, -0) ? 0 : parsed;
  }
  return null;
}

/**
 * Strips null, zero, undefined, and redundant fields from HeroProductSuggestion
 * rows before crossing the RSC boundary into HeroSearchInspector (DOS/Rate#3742).
 * Always preserves non-empty `model` and `model_key` so client display titles
 * and autocomplete haystack matching stay identical to uncompacted rows.
 */
export function compactHomeHeroProducts(
  suggestions: readonly HeroProductSuggestion[]
): HeroProductSuggestion[] {
  if (!Array.isArray(suggestions)) return [];

  const compacted: HeroProductSuggestion[] = [];
  for (const item of suggestions) {
    if (!isPlainRecord(item)) continue;
    const out: Record<string, unknown> = {
      id: item.id,
      slug: item.slug,
      name: item.name,
    };
    if (typeof item.brand === 'string' && item.brand !== '') {
      out.brand = item.brand;
    }
    if (typeof item.model === 'string' && item.model !== '') {
      out.model = item.model;
    }
    if (typeof item.model_key === 'string' && item.model_key !== '') {
      out.model_key = item.model_key;
    }
    if (typeof item.variant_name === 'string' && item.variant_name !== '') {
      out.variant_name = item.variant_name;
    }

    if (isNonEmptyPlainRecord(item.key_specs)) {
      const compactKeySpecs: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(item.key_specs)) {
        if (UNSAFE_KEYS.has(k)) continue;
        if (typeof v === 'string' && v.trim() !== '') {
          compactKeySpecs[k] = v;
        }
      }
      if (Object.keys(compactKeySpecs).length > 0) {
        out.key_specs = compactKeySpecs;
      }
    }

    const storageGb = parseFiniteNumber(item.storage_gb);
    if (storageGb !== null && storageGb > 0) {
      out.storage_gb = storageGb;
    }
    const screenSizeInch = parseFiniteNumber(item.screen_size_inch);
    if (screenSizeInch !== null && screenSizeInch > 0) {
      out.screen_size_inch = screenSizeInch;
    }
    if (typeof item.thumbnail === 'string' && item.thumbnail !== '') {
      out.thumbnail = item.thumbnail;
    }
    if (
      Array.isArray(item.images) &&
      item.images.length > 0 &&
      !(item.images.length === 1 && item.images[0] === item.thumbnail)
    ) {
      out.images = item.images;
    }
    const minPrice = parseFiniteNumber(item.min_price);
    if (minPrice !== null && minPrice > 0) {
      out.min_price = minPrice;
    }
    const merchantCount = parseFiniteNumber(item.merchant_count);
    if (merchantCount !== null && merchantCount > 0) {
      out.merchant_count = merchantCount;
    }
    const ratingScore = parseFiniteNumber(item.rating_score);
    if (ratingScore !== null && ratingScore > 0) {
      out.rating_score = ratingScore;
    }
    const userRatingWeighted = parseFiniteNumber(item.user_rating_weighted);
    if (userRatingWeighted !== null && userRatingWeighted > 0) {
      out.user_rating_weighted = userRatingWeighted;
    }
    const averageRating = parseFiniteNumber(item.average_rating);
    const hasPositiveAverage = averageRating !== null && averageRating > 0;
    if (hasPositiveAverage) {
      out.average_rating = averageRating;
    }
    const totalReviews = parseFiniteNumber(item.total_reviews);
    if (totalReviews !== null && totalReviews > 0) {
      out.total_reviews = totalReviews;
    }
    // Preserve explicit 0 authentic_review_count when average_rating > 0 so
    // the client keeps the #3518 unrated guard intact.
    const authenticReviewCount = parseFiniteNumber(item.authentic_review_count);
    if (
      authenticReviewCount !== null &&
      (authenticReviewCount > 0 ||
        (authenticReviewCount === 0 && hasPositiveAverage))
    ) {
      out.authentic_review_count = authenticReviewCount;
    }
    if (
      item.entity_type === 'service' ||
      item.entity_type === 'place' ||
      item.entity_type === 'organization'
    ) {
      out.entity_type = item.entity_type;
    }
    if (typeof item.currency === 'string' && item.currency !== '') {
      out.currency = item.currency;
    }
    if (typeof item.price_unit === 'string' && item.price_unit !== '') {
      out.price_unit = item.price_unit;
    }

    const metaCategory =
      isNonEmptyPlainRecord(item.metadata) &&
      typeof item.metadata.category_slug === 'string'
        ? item.metadata.category_slug.trim()
        : '';
    const specsCategory =
      isNonEmptyPlainRecord(item.specifications) &&
      typeof item.specifications.category_slug === 'string'
        ? item.specifications.category_slug.trim()
        : '';

    if (isNonEmptyPlainRecord(item.metadata)) {
      out.metadata = item.metadata;
    }
    if (isNonEmptyPlainRecord(item.specifications)) {
      // Avoid duplicating category_slug in both metadata and specifications
      // only when both carry the exact same category_slug and specifications
      // has no other display-title fields.
      const specKeys = Object.keys(item.specifications);
      if (!(
        metaCategory !== '' &&
        specsCategory === metaCategory &&
        specKeys.length === 1 &&
        specKeys[0] === 'category_slug'
      )) {
        out.specifications = item.specifications;
      }
    }
    if (
      metaCategory === '' &&
      specsCategory === '' &&
      typeof item.category_id === 'string' &&
      item.category_id !== ''
    ) {
      out.category_id = item.category_id;
    }

    compacted.push(out as unknown as HeroProductSuggestion);
  }

  return compacted;
}
