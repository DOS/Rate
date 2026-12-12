import type { HeroProductSuggestion } from '@/lib/hero-products';

function isNonEmptyRecord(value: unknown): value is Record<string, unknown> {
  return (
    value !== null &&
    typeof value === 'object' &&
    !Array.isArray(value) &&
    Object.keys(value).length > 0
  );
}

/**
 * Strips null, zero, undefined, and redundant fields from HeroProductSuggestion
 * rows before crossing the RSC boundary into HeroSearchInspector (DOS/Rate#3742).
 * `sanitizeHeroProductSuggestions` restores defaults cleanly on the client.
 */
export function compactHomeHeroProducts(
  suggestions: readonly HeroProductSuggestion[]
): HeroProductSuggestion[] {
  return suggestions.map((item) => {
    const out: Record<string, unknown> = {
      id: item.id,
      slug: item.slug,
      name: item.name,
    };
    if (item.brand) out.brand = item.brand;
    if (item.model && item.model !== item.name) out.model = item.model;
    if (item.model_key && item.model_key !== item.slug) {
      out.model_key = item.model_key;
    }
    if (item.variant_name) out.variant_name = item.variant_name;

    if (isNonEmptyRecord(item.key_specs)) {
      const compactKeySpecs: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(item.key_specs)) {
        if (typeof v === 'string' && v.trim() !== '') {
          compactKeySpecs[k] = v;
        }
      }
      if (Object.keys(compactKeySpecs).length > 0) {
        out.key_specs = compactKeySpecs;
      }
    }

    if (typeof item.storage_gb === 'number' && item.storage_gb > 0) {
      out.storage_gb = item.storage_gb;
    }
    if (
      typeof item.screen_size_inch === 'number' &&
      item.screen_size_inch > 0
    ) {
      out.screen_size_inch = item.screen_size_inch;
    }
    if (item.thumbnail) {
      out.thumbnail = item.thumbnail;
    }
    if (
      Array.isArray(item.images) &&
      item.images.length > 0 &&
      !(item.images.length === 1 && item.images[0] === item.thumbnail)
    ) {
      out.images = item.images;
    }
    if (typeof item.min_price === 'number' && item.min_price > 0) {
      out.min_price = item.min_price;
    }
    if (typeof item.merchant_count === 'number' && item.merchant_count > 0) {
      out.merchant_count = item.merchant_count;
    }
    if (typeof item.rating_score === 'number' && item.rating_score > 0) {
      out.rating_score = item.rating_score;
    }
    if (
      typeof item.user_rating_weighted === 'number' &&
      item.user_rating_weighted > 0
    ) {
      out.user_rating_weighted = item.user_rating_weighted;
    }
    const hasPositiveAverage =
      typeof item.average_rating === 'number' && item.average_rating > 0;
    if (hasPositiveAverage) {
      out.average_rating = item.average_rating;
    }
    if (typeof item.total_reviews === 'number' && item.total_reviews > 0) {
      out.total_reviews = item.total_reviews;
    }
    // Preserve explicit 0 authentic_review_count when average_rating > 0 so
    // the client keeps the #3518 unrated guard intact.
    if (
      typeof item.authentic_review_count === 'number' &&
      (item.authentic_review_count > 0 || hasPositiveAverage)
    ) {
      out.authentic_review_count = item.authentic_review_count;
    }
    if (
      item.entity_type === 'service' ||
      item.entity_type === 'place' ||
      item.entity_type === 'organization'
    ) {
      out.entity_type = item.entity_type;
    }
    if (item.currency) out.currency = item.currency;
    if (item.price_unit) out.price_unit = item.price_unit;

    const hasMetaCategory =
      isNonEmptyRecord(item.metadata) &&
      typeof item.metadata.category_slug === 'string' &&
      item.metadata.category_slug.trim() !== '';
    const hasSpecsCategory =
      isNonEmptyRecord(item.specifications) &&
      typeof item.specifications.category_slug === 'string' &&
      item.specifications.category_slug.trim() !== '';

    if (isNonEmptyRecord(item.metadata)) {
      out.metadata = item.metadata;
    }
    if (isNonEmptyRecord(item.specifications)) {
      // Avoid duplicating category_slug in both metadata and specifications
      // when specifications carries no other display-title fields.
      const specKeys = Object.keys(item.specifications);
      if (!(
        hasMetaCategory &&
        specKeys.length === 1 &&
        specKeys[0] === 'category_slug'
      )) {
        out.specifications = item.specifications;
      }
    }
    if (!hasMetaCategory && !hasSpecsCategory && item.category_id) {
      out.category_id = item.category_id;
    }

    return out as unknown as HeroProductSuggestion;
  });
}
