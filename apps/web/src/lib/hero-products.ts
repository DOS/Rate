import type { EntityType, MasterProduct } from '@repo/shared-data';
import {
  getCategorySpecTemplate,
  sanitizeCustomFields,
  type CustomFields,
} from '@repo/shared-data/rules';
import {
  getMasterProductCategorySlug,
  isCanonicalCategorySlug,
  resolveListingPriceCurrency,
  usableImageUrls,
} from './rate-domain-core';
import { leaderboardSpecsOnly } from './leaderboard-engine';
import {
  resolveDisplayTitleCategorySlug,
  type DisplayTitleCategory,
} from './product-display-title';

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

const isPlainRecord = (value: unknown): value is Record<string, unknown> =>
  Boolean(value) && typeof value === 'object' && !Array.isArray(value);

/**
 * Per-category allowlist of compact `custom_fields` keys actually read by
 * `formatProductDisplayTitle`, keeping heavy or irrelevant fields out of
 * slimmed client payloads (DOS/Rate#2406).
 */
export const DISPLAY_TITLE_CUSTOM_FIELD_KEYS: Readonly<
  Record<DisplayTitleCategory, readonly string[]>
> = {
  tvs: ['screen_size_inch', 'panel_tech', 'resolution'],
  'air-conditioners': [
    'inverter',
    'cooling_ways',
    'two_way',
    'hp_rating',
    'btu',
    'capacity_btu',
  ],
  refrigerators: ['inverter', 'capacity_liters', 'fridge_style', 'door_style'],
  'washing-machines': ['inverter', 'capacity_kg', 'drum_type', 'washer_dryer'],
  'air-purifiers': ['coverage_m2', 'room_area_m2'],
  laptops: ['ram_gb', 'storage_gb'],
  monitors: [
    'size_inch',
    'screen_size_inch',
    'panel_type',
    'resolution',
    'refresh_rate_hz',
  ],
  cameras: [],
  tablets: ['size_inch', 'screen_size_inch', 'has_5g', 'ram_gb', 'storage_gb'],
  smartwatches: ['case_size_mm', 'case_material'],
  earbuds: [],
  cosmetics: ['product_form', 'spf_pa', 'volume_ml_g'],
  supplements: ['dosage_form', 'serving_size'],
  'mother-baby': [
    'product_type',
    'formula_stage',
    'weight_or_size',
    'diaper_count',
  ],
  'bank-savings': [
    'product_line',
    'tenor_months',
    'term_months',
    'tenor_label',
    'account_type',
    'channel',
  ],
  'internet-telecom': ['package_code', 'download_mbps', 'speed'],
  'credit-cards': ['card_network', 'card_tier'],
  'vps-hosting': ['vcpu', 'ram_gb', 'storage_gb', 'storage_type'],
};

interface SpecGroupPickSpec {
  readonly numeric?: readonly string[];
  readonly text?: readonly { readonly key: string; readonly maxLen: number }[];
  readonly boolean?: readonly string[];
}

const DISPLAY_TITLE_SPEC_GROUPS: Partial<
  Record<
    DisplayTitleCategory,
    Partial<Record<'display' | 'hardware' | 'cellular', SpecGroupPickSpec>>
  >
> = {
  tvs: {
    display: {
      numeric: ['size_inch'],
      text: [{ key: 'resolution', maxLen: 64 }],
    },
  },
  monitors: {
    display: {
      numeric: ['size_inch', 'refresh_rate_hz'],
      text: [
        { key: 'panel_type', maxLen: 64 },
        { key: 'type', maxLen: 64 },
        { key: 'resolution', maxLen: 64 },
      ],
    },
  },
  laptops: {
    hardware: {
      numeric: ['ram_gb', 'storage_gb'],
      text: [
        { key: 'chipset', maxLen: 160 },
        { key: 'cpu', maxLen: 160 },
        { key: 'gpu', maxLen: 160 },
      ],
    },
  },
  tablets: {
    display: {
      numeric: ['size_inch'],
    },
    hardware: {
      numeric: ['ram_gb', 'storage_gb'],
    },
    cellular: {
      boolean: ['has_5g'],
    },
  },
};

function pickDisplayTitleCustomFields(
  rawCustom: unknown,
  category: DisplayTitleCategory
): CustomFields | undefined {
  if (!isPlainRecord(rawCustom)) return undefined;
  const allowedKeys = DISPLAY_TITLE_CUSTOM_FIELD_KEYS[category];
  if (allowedKeys.length === 0) return undefined;
  const picked: Record<string, unknown> = {};
  let hasAny = false;
  for (const key of allowedKeys) {
    if (Object.hasOwn(rawCustom, key)) {
      picked[key] = rawCustom[key];
      hasAny = true;
    }
  }
  if (!hasAny) return undefined;
  return sanitizeCustomFields(picked);
}

function pickSpecGroupFields(
  rawGroup: unknown,
  spec: SpecGroupPickSpec
): Record<string, unknown> | undefined {
  if (!isPlainRecord(rawGroup)) return undefined;
  const picked: Record<string, unknown> = {};
  let hasAny = false;
  for (const key of spec.numeric ?? []) {
    if (!Object.hasOwn(rawGroup, key)) continue;
    const val = rawGroup[key];
    if (typeof val === 'number' && Number.isFinite(val) && val > 0) {
      picked[key] = val;
      hasAny = true;
    }
  }
  for (const { key, maxLen } of spec.text ?? []) {
    if (!Object.hasOwn(rawGroup, key)) continue;
    const cleaned = sanitizeOptionalSpecText(rawGroup[key], maxLen);
    if (cleaned !== undefined) {
      picked[key] = cleaned;
      hasAny = true;
    }
  }
  for (const key of spec.boolean ?? []) {
    if (!Object.hasOwn(rawGroup, key)) continue;
    const val = rawGroup[key];
    if (typeof val === 'boolean') {
      picked[key] = val;
      hasAny = true;
    }
  }
  return hasAny ? picked : undefined;
}

// Preserve only allowlisted display-title custom_fields (and compact display,
// hardware, or cellular title fields) on slimmed client rows so client lists,
// search, compare, leaderboard, and watchlist can format localized titles
// without shipping full spec sheets or heavy custom fields.
function preserveDisplayTitleMetadata<T>(p: {
  metadata: T;
  specifications?: unknown;
}): T {
  const base = categorySlugOnly(p.metadata);
  const displayCategory = resolveDisplayTitleCategorySlug(
    p as Record<string, unknown>
  );
  if (!displayCategory) return base;
  if (!isPlainRecord(p.metadata)) return base;

  const safeCustom = pickDisplayTitleCustomFields(
    p.metadata.custom_fields,
    displayCategory
  );
  const termMonths =
    displayCategory === 'bank-savings' &&
    typeof p.metadata.term_months === 'number' &&
    Number.isInteger(p.metadata.term_months) &&
    p.metadata.term_months >= 1 &&
    p.metadata.term_months <= 120
      ? p.metadata.term_months
      : undefined;

  if (!safeCustom && termMonths === undefined) return base;
  return {
    ...(base as Record<string, unknown>),
    ...(safeCustom ? { custom_fields: safeCustom } : {}),
    ...(termMonths !== undefined ? { term_months: termMonths } : {}),
  } as T;
}

function preserveDisplayTitleSpecifications<T>(
  baseSpecs: T,
  p: { metadata?: unknown; specifications?: unknown }
): T {
  const displayCategory = resolveDisplayTitleCategorySlug(
    p as Record<string, unknown>
  );
  if (!displayCategory) return baseSpecs;
  if (!isPlainRecord(p.specifications)) return baseSpecs;

  const source = p.specifications;
  const out = { ...(baseSpecs as Record<string, unknown>) };
  const safeCustom = pickDisplayTitleCustomFields(
    source.custom_fields,
    displayCategory
  );
  if (safeCustom) {
    out.custom_fields = safeCustom;
  }

  const groupSpecs = DISPLAY_TITLE_SPEC_GROUPS[displayCategory];
  if (groupSpecs) {
    for (const [groupName, pickSpec] of Object.entries(groupSpecs) as Array<
      ['display' | 'hardware' | 'cellular', SpecGroupPickSpec | undefined]
    >) {
      if (!pickSpec) continue;
      const pickedGroup = pickSpecGroupFields(source[groupName], pickSpec);
      if (!pickedGroup) continue;
      const existingGroup = isPlainRecord(out[groupName])
        ? (out[groupName] as Record<string, unknown>)
        : {};
      out[groupName] = {
        ...existingGroup,
        ...pickedGroup,
      };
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
      const displayCategory = resolveDisplayTitleCategorySlug(
        p as Record<string, unknown>
      );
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
      const keepScreenSize =
        (displayCategory === 'tvs' ||
          displayCategory === 'monitors' ||
          displayCategory === 'tablets') &&
        typeof p.screen_size_inch === 'number' &&
        Number.isFinite(p.screen_size_inch) &&
        p.screen_size_inch > 0;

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
        ...(keepScreenSize ? { screen_size_inch: p.screen_size_inch } : {}),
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
        metadata: preserveDisplayTitleMetadata(p),
        specifications: preserveDisplayTitleSpecifications(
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
    metadata: preserveDisplayTitleMetadata(p),
    specifications: preserveDisplayTitleSpecifications(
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
    specifications: preserveDisplayTitleSpecifications(
      leaderboardSpecsOnly(p.specifications),
      p
    ),
  };
}
