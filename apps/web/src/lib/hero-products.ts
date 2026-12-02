import type { EntityType, MasterProduct } from '@repo/shared-data';
import {
  getCategorySpecTemplate,
  sanitizeCustomFields,
} from '@repo/shared-data/rules';
import {
  getMasterProductCategorySlug,
  isCanonicalCategorySlug,
  resolveListingPriceCurrency,
  usableImageUrls,
} from './rate-domain-core';
import { leaderboardSpecsOnly } from './leaderboard-engine';
import { resolveApplianceCategorySlug } from './product-display-title';

/**
 * The product fields the hero search box shows, filters on and links with.
 * Pages pass these instead of whole MasterProduct rows: full spec sheets made
 * up most of the home page's client payload (DOS/Rate#748).
 */
export type HeroProductSuggestion = Pick<
  MasterProduct,
  | 'id'
  | 'slug'
  | 'name'
  | 'brand'
  | 'model'
  | 'model_key'
  | 'variant_name'
  | 'key_specs'
  | 'storage_gb'
  | 'images'
  | 'thumbnail'
  | 'min_price'
  | 'merchant_count'
  | 'rating_score'
  | 'user_rating_weighted'
  | 'average_rating'
  | 'category_id'
  | 'entity_type'
  | 'metadata'
  | 'specifications'
> & {
  screen_size_inch?: number | null;
  currency?: string | null;
  price_unit?: string | null;
};

export const MAX_HERO_PRODUCTS = 200;

const VALID_HERO_ENTITY_TYPES: ReadonlySet<EntityType> = new Set([
  'product',
  'service',
  'place',
  'organization',
]);

const VALID_HERO_PRICE_UNITS = new Set([
  'vnd_per_person',
  'vnd_per_night_ref',
  'vnd_per_month',
]);

function sanitizeHeroEntityType(value: unknown): EntityType | undefined {
  if (typeof value !== 'string') return undefined;
  const normalized = value
    .replace(/\p{Cc}+/gu, '')
    .trim()
    .toLowerCase();
  return VALID_HERO_ENTITY_TYPES.has(normalized as EntityType)
    ? (normalized as EntityType)
    : undefined;
}

function sanitizeHeroPriceUnit(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const normalized = value
    .replace(/\p{Cc}+/gu, '')
    .trim()
    .toLowerCase();
  return VALID_HERO_PRICE_UNITS.has(normalized) ? normalized : undefined;
}

function sanitizeOptionalSpecText(
  value: unknown,
  maxLen = 160
): string | undefined {
  if (typeof value !== 'string') return undefined;
  const cleaned = value
    .replace(/\p{Cc}+/gu, '')
    .trim()
    .slice(0, maxLen);
  return cleaned || undefined;
}

// getMasterProductHref only reads category_slug from these two objects. An
// empty object, not null, matches their non-nullable schema type.
export const categorySlugOnly = <T>(value: T): T => {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return {} as T;
  }
  const raw = (value as Record<string, unknown>).category_slug;
  if (typeof raw !== 'string') return {} as T;
  const slug = raw
    .replace(/\p{Cc}+/gu, '')
    .trim()
    .toLowerCase()
    .slice(0, 64);
  return (isCanonicalCategorySlug(slug) ? { category_slug: slug } : {}) as T;
};

// The box matches on and shows only the chip and the screen.
const searchKeySpecs = (
  keySpecs: HeroProductSuggestion['key_specs']
): HeroProductSuggestion['key_specs'] => {
  if (!keySpecs || typeof keySpecs !== 'object' || Array.isArray(keySpecs)) {
    return {};
  }
  return {
    chip: sanitizeOptionalSpecText(keySpecs.chip),
    screen: sanitizeOptionalSpecText(keySpecs.screen),
  };
};

// Preserve appliance custom_fields (and TV display.size_inch / display.resolution)
// on slimmed client rows so client-side lists, search, compare, leaderboard, and
// watchlist can format localized appliance titles without shipping full spec sheets.
function preserveApplianceMetadata<T>(p: {
  metadata: T;
  specifications?: unknown;
}): T {
  const base = categorySlugOnly(p.metadata);
  if (!resolveApplianceCategorySlug(p as Record<string, unknown>)) {
    return base;
  }
  const rawMeta = p.metadata;
  if (!rawMeta || typeof rawMeta !== 'object' || Array.isArray(rawMeta)) {
    return base;
  }
  const safeCustom = sanitizeCustomFields(
    (rawMeta as Record<string, unknown>).custom_fields
  );
  if (!safeCustom) return base;
  return {
    ...(base as Record<string, unknown>),
    custom_fields: safeCustom,
  } as T;
}

function preserveApplianceSpecifications<T>(
  baseSpecs: T,
  p: { metadata?: unknown; specifications?: unknown }
): T {
  const applianceCategory = resolveApplianceCategorySlug(
    p as Record<string, unknown>
  );
  if (!applianceCategory) return baseSpecs;
  const rawSpecs = p.specifications;
  if (!rawSpecs || typeof rawSpecs !== 'object' || Array.isArray(rawSpecs)) {
    return baseSpecs;
  }
  const source = rawSpecs as Record<string, unknown>;
  const out = { ...(baseSpecs as Record<string, unknown>) };
  const safeCustom = sanitizeCustomFields(source.custom_fields);
  if (safeCustom) {
    out.custom_fields = safeCustom;
  }
  if (applianceCategory === 'tvs') {
    const rawDisplay = source.display;
    if (
      rawDisplay &&
      typeof rawDisplay === 'object' &&
      !Array.isArray(rawDisplay)
    ) {
      const displaySource = rawDisplay as Record<string, unknown>;
      const sizeInch = displaySource.size_inch;
      const hasValidSize =
        typeof sizeInch === 'number' &&
        Number.isFinite(sizeInch) &&
        sizeInch > 0;
      const resolution = sanitizeOptionalSpecText(displaySource.resolution, 64);
      if (hasValidSize || resolution !== undefined) {
        const existingDisplay =
          out.display &&
          typeof out.display === 'object' &&
          !Array.isArray(out.display)
            ? (out.display as Record<string, unknown>)
            : {};
        out.display = {
          ...existingDisplay,
          ...(hasValidSize ? { size_inch: sizeInch } : {}),
          ...(resolution !== undefined ? { resolution } : {}),
        };
      }
    }
  }
  return out as T;
}

export function toHeroProductSuggestions(
  products: readonly HeroProductSuggestion[]
): HeroProductSuggestion[] {
  if (!Array.isArray(products)) return [];
  return products
    .filter(
      (p): p is HeroProductSuggestion =>
        Boolean(p) && typeof p === 'object' && !Array.isArray(p)
    )
    .slice(0, MAX_HERO_PRODUCTS)
    .map((p) => {
      const categorySlug = getMasterProductCategorySlug(p);
      const specTemplate = getCategorySpecTemplate(categorySlug);
      const entityType = sanitizeHeroEntityType(p.entity_type);
      const rawMeta =
        p.metadata &&
        typeof p.metadata === 'object' &&
        !Array.isArray(p.metadata)
          ? (p.metadata as Record<string, unknown>)
          : null;
      const resolvedCurrency = resolveListingPriceCurrency({
        currency: p.currency,
        categorySlug,
        metadata: p.metadata,
        master: p,
      });
      const hasExplicitCurrency =
        (typeof p.currency === 'string' && p.currency.trim() !== '') ||
        (typeof rawMeta?.currency === 'string' &&
          rawMeta.currency.trim() !== '') ||
        resolvedCurrency === 'PCT';
      const priceUnit = sanitizeHeroPriceUnit(
        p.price_unit ?? rawMeta?.price_unit
      );

      return {
        id: p.id,
        slug: p.slug,
        name: p.name,
        brand: p.brand,
        model: p.model,
        model_key: p.model_key,
        variant_name: p.variant_name,
        key_specs: searchKeySpecs(p.key_specs),
        storage_gb: specTemplate.storage ? p.storage_gb : null,
        ...(resolveApplianceCategorySlug(p) === 'tvs' &&
        typeof p.screen_size_inch === 'number' &&
        Number.isFinite(p.screen_size_inch) &&
        p.screen_size_inch > 0
          ? { screen_size_inch: p.screen_size_inch }
          : {}),
        // The first usable image, not the first entry, which can be junk such as
        // "[object Object]" (DOS/Rate#810).
        images: usableImageUrls(p.images).slice(0, 1),
        thumbnail: p.thumbnail,
        min_price: p.min_price,
        merchant_count: p.merchant_count,
        rating_score: p.rating_score,
        user_rating_weighted: p.user_rating_weighted,
        average_rating: p.average_rating,
        category_id: p.category_id,
        ...(entityType ? { entity_type: entityType } : {}),
        ...(hasExplicitCurrency ? { currency: resolvedCurrency } : {}),
        ...(priceUnit ? { price_unit: priceUnit } : {}),
        metadata: preserveApplianceMetadata(p),
        specifications: preserveApplianceSpecifications(
          categorySlugOnly(p.specifications),
          p
        ),
      };
    });
}

/**
 * A catalog row for a client list that shows names, prices, ratings and links:
 * the spec sheet and the long expert texts dropped, the category slug kept for
 * links. They were 27% of the watchlist page's HTML and 8% of a category
 * page's (DOS/Rate#1353).
 */
export type WithoutSpecSheet<T extends MasterProduct> = Omit<
  T,
  'description' | 'expert_review_summary'
> & { description: null; expert_review_summary: null };

/**
 * `key_specs` without the importer's price audit: no page reads it, and at
 * about 600 bytes a row it was a third of the leaderboard's client payload
 * (DOS/Rate#2204).
 */
function withoutPriceAudit<T>(keySpecs: T): T {
  if (
    !keySpecs ||
    typeof keySpecs !== 'object' ||
    Array.isArray(keySpecs) ||
    !('price_spread_audit' in keySpecs)
  ) {
    return keySpecs;
  }
  const { price_spread_audit: _audit, ...rest } = keySpecs as Record<
    string,
    unknown
  >;
  return rest as T;
}

export function withoutSpecSheet<T extends MasterProduct>(
  p: T
): WithoutSpecSheet<T> {
  return {
    ...p,
    key_specs: withoutPriceAudit(p.key_specs),
    // The lists that take these rows never show a row's timestamps; empty
    // values keep the row's type.
    created_at: '',
    updated_at: '',
    metadata: preserveApplianceMetadata(p),
    specifications: preserveApplianceSpecifications(
      categorySlugOnly(p.specifications),
      p
    ),
    spec_provenance: {},
    expert_review_summary: null,
    description: null,
  };
}

/**
 * A leaderboard row: withScoringSpecs, plus the two fields the explorer reads
 * in a smaller form (DOS/Rate#2204). `images` repeated the thumbnail (the first
 * usable image is all the explorer shows), and an Item's variant chips are read
 * only for their id and key, to pin a compare link to the variant on the row.
 */
export function withLeaderboardRow<T extends MasterProduct>(
  p: T
): WithoutSpecSheet<T> {
  const { item_variants: chips, ...row } = withScoringSpecs(p) as ReturnType<
    typeof withScoringSpecs<T>
  > & { item_variants?: readonly { id: string; variant_key: string }[] };
  return {
    ...row,
    images: usableImageUrls(row.images).slice(0, 1),
    ...(Array.isArray(chips) && chips.length > 1
      ? {
          // Display fields the explorer never reads; empty values keep the
          // chip's type.
          item_variants: chips.map((chip) => ({
            id: chip.id,
            variant_key: chip.variant_key,
            storage_gb: null,
            min_price: 0,
          })),
        }
      : {}),
  } as unknown as WithoutSpecSheet<T>;
}

/**
 * A catalog row for a client that ranks or pairs products (the leaderboard, the
 * compare picker): like withoutSpecSheet, but it keeps the spec fields the
 * scores read, so ranks and popular pairs come out the same (DOS/Rate#1515).
 */
export function withScoringSpecs<T extends MasterProduct>(
  p: T
): WithoutSpecSheet<T> {
  return {
    ...withoutSpecSheet(p),
    specifications: preserveApplianceSpecifications(
      leaderboardSpecsOnly(p.specifications),
      p
    ),
  };
}
