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
  /** Review count behind `average_rating`; without it the average shows no star (#2872). */
  total_reviews?: number | null;
  /** Reviews that passed the filter; 0 leaves the marketplace average unrated (#3518). */
  authentic_review_count?: number | null;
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

const isPlainRecord = (value: unknown): value is Record<string, unknown> =>
  Boolean(value) && typeof value === 'object' && !Array.isArray(value);

function ownProp(obj: Record<string, unknown>, key: string): unknown {
  return Object.prototype.hasOwnProperty.call(obj, key) ? obj[key] : undefined;
}

function ownCategorySlugSnapshot(
  record: unknown
): Record<string, unknown> | undefined {
  if (!isPlainRecord(record)) return undefined;
  const categorySlug = ownProp(record, 'category_slug');
  return categorySlug !== undefined ? { category_slug: categorySlug } : {};
}

function resolveOwnDisplayTitleCategorySlug(
  p: Record<string, unknown>
): DisplayTitleCategory | null {
  const categorySlug = ownProp(p, 'category_slug');
  return resolveDisplayTitleCategorySlug({
    ...(typeof categorySlug === 'string'
      ? { category_slug: categorySlug }
      : {}),
    metadata: ownCategorySlugSnapshot(ownProp(p, 'metadata')),
    specifications: ownCategorySlugSnapshot(ownProp(p, 'specifications')),
  });
}

function ownSpecsSnapshot(specs: unknown): Record<string, unknown> | undefined {
  if (!isPlainRecord(specs)) return undefined;
  const snapshot: Record<string, unknown> = {};
  const categorySlug = ownProp(specs, 'category_slug');
  if (typeof categorySlug === 'string') {
    snapshot.category_slug = categorySlug;
  }
  for (const key of Object.keys(specs)) {
    if (key === 'category_slug') continue;
    const group = ownProp(specs, key);
    if (isPlainRecord(group)) {
      snapshot[key] = { ...group };
    }
  }
  return snapshot;
}

// getMasterProductHref only reads category_slug from these two objects. An
// empty object, not null, matches their non-nullable schema type.
export const categorySlugOnly = <T>(value: T): T => {
  if (!isPlainRecord(value)) {
    return {} as T;
  }
  const raw = ownProp(value, 'category_slug');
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
  keySpecs: unknown
): HeroProductSuggestion['key_specs'] => {
  if (!isPlainRecord(keySpecs)) {
    return {};
  }
  return {
    chip: sanitizeOptionalSpecText(ownProp(keySpecs, 'chip')),
    screen: sanitizeOptionalSpecText(ownProp(keySpecs, 'screen')),
  };
};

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
    const val = ownProp(rawCustom, key);
    if (val !== undefined) {
      picked[key] = val;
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
    const val = ownProp(rawGroup, key);
    if (typeof val === 'number' && Number.isFinite(val) && val > 0) {
      picked[key] = val;
      hasAny = true;
    }
  }
  for (const { key, maxLen } of spec.text ?? []) {
    const cleaned = sanitizeOptionalSpecText(ownProp(rawGroup, key), maxLen);
    if (cleaned !== undefined) {
      picked[key] = cleaned;
      hasAny = true;
    }
  }
  for (const key of spec.boolean ?? []) {
    const val = ownProp(rawGroup, key);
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
  if (!isPlainRecord(p)) return {} as T;
  const rawMeta = ownProp(p, 'metadata');
  const base = categorySlugOnly(rawMeta) as T;
  const displayCategory = resolveOwnDisplayTitleCategorySlug(p);
  if (!displayCategory) return base;
  if (!isPlainRecord(rawMeta)) return base;

  const safeCustom = pickDisplayTitleCustomFields(
    ownProp(rawMeta, 'custom_fields'),
    displayCategory
  );
  const rawTermMonths = ownProp(rawMeta, 'term_months');
  const termMonths =
    displayCategory === 'bank-savings' &&
    typeof rawTermMonths === 'number' &&
    Number.isInteger(rawTermMonths) &&
    rawTermMonths >= 1 &&
    rawTermMonths <= 120
      ? rawTermMonths
      : undefined;

  if (!safeCustom && termMonths === undefined) return base;
  return {
    ...(isPlainRecord(base) ? base : {}),
    ...(safeCustom ? { custom_fields: safeCustom } : {}),
    ...(termMonths !== undefined ? { term_months: termMonths } : {}),
  } as T;
}

function preserveDisplayTitleSpecifications<T>(
  baseSpecs: T,
  p: { metadata?: unknown; specifications?: unknown }
): T {
  const safeBase = (isPlainRecord(baseSpecs) ? baseSpecs : {}) as T;
  if (!isPlainRecord(p)) return safeBase;
  const displayCategory = resolveOwnDisplayTitleCategorySlug(p);
  if (!displayCategory) return safeBase;
  const source = ownProp(p, 'specifications');
  if (!isPlainRecord(source)) return safeBase;

  const out: Record<string, unknown> = {
    ...(safeBase as Record<string, unknown>),
  };
  const safeCustom = pickDisplayTitleCustomFields(
    ownProp(source, 'custom_fields'),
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
      const pickedGroup = pickSpecGroupFields(
        ownProp(source, groupName),
        pickSpec
      );
      if (!pickedGroup) continue;
      const rawExistingGroup = ownProp(out, groupName);
      const existingGroup = isPlainRecord(rawExistingGroup)
        ? rawExistingGroup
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
    .filter(isPlainRecord)
    .slice(0, MAX_HERO_PRODUCTS)
    .map((p) => {
      const id = ownProp(p, 'id');
      const slug = ownProp(p, 'slug');
      const name = ownProp(p, 'name');
      const brand = ownProp(p, 'brand');
      const model = ownProp(p, 'model');
      const modelKey = ownProp(p, 'model_key');
      const variantName = ownProp(p, 'variant_name');
      const rawKeySpecs = ownProp(p, 'key_specs');
      const rawStorageGb = ownProp(p, 'storage_gb');
      const rawScreenSizeInch = ownProp(p, 'screen_size_inch');
      const rawImages = ownProp(p, 'images');
      const thumbnail = ownProp(p, 'thumbnail');
      const minPrice = ownProp(p, 'min_price');
      const merchantCount = ownProp(p, 'merchant_count');
      const ratingScore = ownProp(p, 'rating_score');
      const userRatingWeighted = ownProp(p, 'user_rating_weighted');
      const averageRating = ownProp(p, 'average_rating');
      const totalReviews = ownProp(p, 'total_reviews');
      const authenticReviews = ownProp(p, 'authentic_review_count');
      const categoryId = ownProp(p, 'category_id');
      const rawEntityType = ownProp(p, 'entity_type');
      const rawCurrency = ownProp(p, 'currency');
      const rawPriceUnit = ownProp(p, 'price_unit');
      const rawMetaProp = ownProp(p, 'metadata');
      const rawMeta = isPlainRecord(rawMetaProp) ? rawMetaProp : null;
      const rawSpecsProp = ownProp(p, 'specifications');
      const rawSpecs = isPlainRecord(rawSpecsProp) ? rawSpecsProp : null;

      const rawMetaCurrency = rawMeta
        ? ownProp(rawMeta, 'currency')
        : undefined;
      const cleanMetaForLookup = rawMeta
        ? {
            ...ownCategorySlugSnapshot(rawMeta),
            ...(typeof rawMetaCurrency === 'string'
              ? { currency: rawMetaCurrency }
              : {}),
          }
        : null;
      const cleanSpecsForLookup = rawSpecs
        ? ownCategorySlugSnapshot(rawSpecs)
        : null;
      const cleanMasterForLookup = {
        slug: typeof slug === 'string' ? slug : '',
        name: typeof name === 'string' ? name : null,
        model: typeof model === 'string' ? model : null,
        category_id: typeof categoryId === 'string' ? categoryId : null,
        metadata: cleanMetaForLookup,
        specifications: cleanSpecsForLookup,
      };

      const categorySlug = getMasterProductCategorySlug(cleanMasterForLookup);
      const displayCategory = resolveOwnDisplayTitleCategorySlug(p);
      const specTemplate = getCategorySpecTemplate(categorySlug);
      const entityType = sanitizeHeroEntityType(rawEntityType);
      const ownCurrency = typeof rawCurrency === 'string' ? rawCurrency : null;
      const resolvedCurrency = resolveListingPriceCurrency({
        currency: ownCurrency,
        categorySlug,
        metadata: cleanMetaForLookup,
        master: cleanMasterForLookup,
      });
      const hasExplicitCurrency =
        (ownCurrency !== null && ownCurrency.trim() !== '') ||
        (typeof rawMetaCurrency === 'string' &&
          rawMetaCurrency.trim() !== '') ||
        resolvedCurrency === 'PCT';
      const rawMetaPriceUnit = rawMeta
        ? ownProp(rawMeta, 'price_unit')
        : undefined;
      const priceUnit = sanitizeHeroPriceUnit(rawPriceUnit ?? rawMetaPriceUnit);
      const keepScreenSize =
        (displayCategory === 'tvs' ||
          displayCategory === 'monitors' ||
          displayCategory === 'tablets') &&
        typeof rawScreenSizeInch === 'number' &&
        Number.isFinite(rawScreenSizeInch) &&
        rawScreenSizeInch > 0;

      return {
        id: id as HeroProductSuggestion['id'],
        slug: slug as HeroProductSuggestion['slug'],
        name: name as HeroProductSuggestion['name'],
        brand: brand as HeroProductSuggestion['brand'],
        model: model as HeroProductSuggestion['model'],
        model_key: modelKey as HeroProductSuggestion['model_key'],
        variant_name: variantName as HeroProductSuggestion['variant_name'],
        key_specs: searchKeySpecs(rawKeySpecs),
        storage_gb: specTemplate.storage
          ? (rawStorageGb as HeroProductSuggestion['storage_gb'])
          : null,
        ...(keepScreenSize ? { screen_size_inch: rawScreenSizeInch } : {}),
        // The first usable image, not the first entry, which can be junk such as
        // "[object Object]" (DOS/Rate#810).
        images: usableImageUrls(
          Array.isArray(rawImages) ? rawImages : undefined
        ).slice(0, 1),
        thumbnail: thumbnail as HeroProductSuggestion['thumbnail'],
        min_price: minPrice as HeroProductSuggestion['min_price'],
        merchant_count:
          merchantCount as HeroProductSuggestion['merchant_count'],
        rating_score: ratingScore as HeroProductSuggestion['rating_score'],
        user_rating_weighted:
          userRatingWeighted as HeroProductSuggestion['user_rating_weighted'],
        average_rating:
          averageRating as HeroProductSuggestion['average_rating'],
        total_reviews: totalReviews as HeroProductSuggestion['total_reviews'],
        ...(authenticReviews !== undefined
          ? {
              authentic_review_count:
                authenticReviews as HeroProductSuggestion['authentic_review_count'],
            }
          : {}),
        category_id: categoryId as HeroProductSuggestion['category_id'],
        ...(entityType ? { entity_type: entityType } : {}),
        ...(hasExplicitCurrency ? { currency: resolvedCurrency } : {}),
        ...(priceUnit ? { price_unit: priceUnit } : {}),
        metadata: preserveDisplayTitleMetadata(
          p as unknown as {
            metadata: HeroProductSuggestion['metadata'];
            specifications?: unknown;
          }
        ),
        specifications: preserveDisplayTitleSpecifications(
          categorySlugOnly(
            rawSpecsProp
          ) as HeroProductSuggestion['specifications'],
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
    !isPlainRecord(keySpecs) ||
    !Object.prototype.hasOwnProperty.call(keySpecs, 'price_spread_audit')
  ) {
    return keySpecs;
  }
  const { price_spread_audit: _audit, ...rest } = keySpecs;
  return rest as T;
}

export function withoutSpecSheet<T extends MasterProduct>(
  p: T
): WithoutSpecSheet<T> {
  const record = isPlainRecord(p) ? p : {};
  const rawKeySpecs = ownProp(record, 'key_specs') as T['key_specs'];
  const rawSpecs = ownProp(record, 'specifications');
  return {
    ...(record as T),
    key_specs: withoutPriceAudit(rawKeySpecs),
    // The lists that take these rows never show a row's timestamps; empty
    // values keep the row's type.
    created_at: '',
    updated_at: '',
    metadata: preserveDisplayTitleMetadata(
      record as unknown as {
        metadata: T['metadata'];
        specifications?: unknown;
      }
    ),
    specifications: preserveDisplayTitleSpecifications(
      categorySlugOnly(rawSpecs) as T['specifications'],
      record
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
  > & { item_variants?: readonly unknown[] };
  const safeChips = Array.isArray(chips) ? chips.filter(isPlainRecord) : [];
  const rawImages = ownProp(row as Record<string, unknown>, 'images');
  return {
    ...row,
    images: usableImageUrls(
      Array.isArray(rawImages) ? rawImages : undefined
    ).slice(0, 1),
    ...(safeChips.length > 1
      ? {
          // Display fields the explorer never reads; empty values keep the
          // chip's type.
          item_variants: safeChips.map((chip) => ({
            id: ownProp(chip, 'id'),
            variant_key: ownProp(chip, 'variant_key'),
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
  const record = isPlainRecord(p) ? p : {};
  const rawSpecs = ownProp(record, 'specifications');
  return {
    ...withoutSpecSheet(p),
    specifications: preserveDisplayTitleSpecifications(
      leaderboardSpecsOnly(ownSpecsSnapshot(rawSpecs)),
      record
    ),
  };
}

/**
 * A row for the Deal Finder (DOS/Rate#3158): withLeaderboardRow, plus the
 * metadata currency it ranks by. The Deal Finder resolves a row's currency
 * from `metadata.currency` before its category, and the leaderboard row keeps
 * only `category_slug` in the metadata.
 */
export function withDealRow<T extends MasterProduct>(
  p: T
): WithoutSpecSheet<T> {
  const row = withLeaderboardRow(p);
  const rawMeta = isPlainRecord(p) ? ownProp(p, 'metadata') : undefined;
  const currency = isPlainRecord(rawMeta)
    ? ownProp(rawMeta, 'currency')
    : undefined;
  if (typeof currency !== 'string' || !currency.trim()) return row;
  return {
    ...row,
    metadata: {
      ...(isPlainRecord(row.metadata) ? row.metadata : {}),
      currency,
    },
  } as unknown as WithoutSpecSheet<T>;
}
