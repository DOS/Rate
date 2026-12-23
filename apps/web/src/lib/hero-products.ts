import type { EntityType, MasterProduct } from '@repo/shared-data';
import {
  getCategorySpecTemplate,
  sanitizeCustomFields,
  type CustomFields,
} from '@repo/shared-data/rules';
import {
  getMasterProductCategorySlug,
  isCanonicalCategorySlug,
  isImageUrl,
  resolveListingPriceCurrency,
  usableImageUrls,
} from './rate-domain-core';
import { leaderboardSpecsOnly } from './leaderboard-engine';
import {
  filterExpertCriteriaScoresForOrigin,
  isRecordAutomatedBenchmarkOnly,
} from './expert-citations';
import {
  localizedDealProductName,
  resolveDisplayTitleCategorySlug,
  type DisplayTitleCategory,
} from './product-display-title';
import type {
  CrossPlatformDealRadarItem,
  CrossPlatformDealRadarResponse,
  CrossPlatformPriceSpreadItem,
} from './deal-radar-client';
import { isPlainOrDelegatedRecord } from './client-guards';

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

function ownProp(obj: Record<string, unknown>, key: string): unknown {
  try {
    return Object.prototype.hasOwnProperty.call(obj, key)
      ? obj[key]
      : undefined;
  } catch {
    return undefined;
  }
}

function ownCategorySlugSnapshot(
  record: unknown
): Record<string, unknown> | undefined {
  if (!isPlainOrDelegatedRecord(record)) return undefined;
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
  if (!isPlainOrDelegatedRecord(specs)) return undefined;
  const snapshot: Record<string, unknown> = {};
  const categorySlug = ownProp(specs, 'category_slug');
  if (typeof categorySlug === 'string') {
    snapshot.category_slug = categorySlug;
  }
  for (const key of Object.keys(specs)) {
    if (key === 'category_slug') continue;
    const group = ownProp(specs, key);
    if (isPlainOrDelegatedRecord(group)) {
      snapshot[key] = { ...group };
    }
  }
  return snapshot;
}

// getMasterProductHref only reads category_slug from these two objects. An
// empty object, not null, matches their non-nullable schema type.
export const categorySlugOnly = <T>(value: T): T => {
  if (!isPlainOrDelegatedRecord(value)) {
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
  if (!isPlainOrDelegatedRecord(keySpecs)) {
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
  if (!isPlainOrDelegatedRecord(rawCustom)) return undefined;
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
  if (!isPlainOrDelegatedRecord(rawGroup)) return undefined;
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
  if (!isPlainOrDelegatedRecord(p)) return {} as T;
  const rawMeta = ownProp(p, 'metadata');
  const base = categorySlugOnly(rawMeta) as T;
  const displayCategory = resolveOwnDisplayTitleCategorySlug(p);
  if (!displayCategory) return base;
  if (!isPlainOrDelegatedRecord(rawMeta)) return base;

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
    ...(isPlainOrDelegatedRecord(base) ? base : {}),
    ...(safeCustom ? { custom_fields: safeCustom } : {}),
    ...(termMonths !== undefined ? { term_months: termMonths } : {}),
  } as T;
}

function preserveDisplayTitleSpecifications<T>(
  baseSpecs: T,
  p: { metadata?: unknown; specifications?: unknown }
): T {
  const safeBase = (isPlainOrDelegatedRecord(baseSpecs) ? baseSpecs : {}) as T;
  if (!isPlainOrDelegatedRecord(p)) return safeBase;
  const displayCategory = resolveOwnDisplayTitleCategorySlug(p);
  if (!displayCategory) return safeBase;
  const source = ownProp(p, 'specifications');
  if (!isPlainOrDelegatedRecord(source)) return safeBase;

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
      const existingGroup = isPlainOrDelegatedRecord(rawExistingGroup)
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
    .filter(isPlainOrDelegatedRecord)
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
      const rawMeta = isPlainOrDelegatedRecord(rawMetaProp)
        ? rawMetaProp
        : null;
      const rawSpecsProp = ownProp(p, 'specifications');
      const rawSpecs = isPlainOrDelegatedRecord(rawSpecsProp)
        ? rawSpecsProp
        : null;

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
    !isPlainOrDelegatedRecord(keySpecs) ||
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
  const record = isPlainOrDelegatedRecord(p) ? p : {};
  const rawKeySpecs = ownProp(record, 'key_specs') as T['key_specs'];
  const rawSpecs = ownProp(record, 'specifications');
  const rawExpertCriteria = ownProp(record, 'expert_criteria_scores');
  const shouldSanitizeExpertCriteria =
    rawExpertCriteria !== undefined &&
    rawExpertCriteria !== null &&
    isRecordAutomatedBenchmarkOnly(record);
  const resolvedCatSlug = shouldSanitizeExpertCriteria
    ? getMasterProductCategorySlug(record as unknown as MasterProduct)
    : null;
  return {
    ...(record as T),
    ...(shouldSanitizeExpertCriteria
      ? {
          expert_criteria_scores: filterExpertCriteriaScoresForOrigin(
            rawExpertCriteria,
            resolvedCatSlug,
            'automated_benchmark'
          ) as T['expert_criteria_scores'],
        }
      : {}),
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
  const safeChips = Array.isArray(chips)
    ? chips.filter(isPlainOrDelegatedRecord)
    : [];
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
  const record = isPlainOrDelegatedRecord(p) ? p : {};
  const rawSpecs = ownProp(record, 'specifications');
  return {
    ...withoutSpecSheet(p),
    specifications: preserveDisplayTitleSpecifications(
      leaderboardSpecsOnly(ownSpecsSnapshot(rawSpecs)),
      record
    ),
  };
}

const UNSAFE_RECORD_KEYS: ReadonlySet<string> = new Set([
  '__proto__',
  'constructor',
  'prototype',
]);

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
  for (const key of keys) {
    if (UNSAFE_RECORD_KEYS.has(key)) continue;
    const entry = ownProp(value, key);
    if (entry === undefined) continue;
    out[key] = entry;
    hasAny = true;
  }
  return hasAny ? out : undefined;
}

function normalizeNonNegativeInt(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0
    ? Math.floor(value)
    : 0;
}

function sanitizeRadarCurrency(value: unknown): 'VND' | 'PCT' | undefined {
  return value === 'VND' || value === 'PCT' ? value : undefined;
}

function sanitizeRadarVariantKey(value: unknown): string | null | undefined {
  if (value === null) return null;
  if (typeof value === 'string') {
    const trimmed = value.replace(/\p{Cc}+/gu, '').trim();
    return trimmed || undefined;
  }
  return undefined;
}

/**
 * Ultra-slim catalog row for `/deals` (DOS/Rate#3158, DOS/Rate#4017).
 *
 * Unlike `withLeaderboardRow` / `withScoringSpecs`, this keeps ONLY the fields
 * actually read by `scoreDealRow`, `DealFinderWorkspace`, `DealFinderSsrFacade`,
 * `deals-export`, and `e2e/perf-budget-production.spec.ts` (`model_key`).
 * `/deals/page.tsx` runs `withFormattedDisplayName` before `withDealRow`, so
 * prose spec sheets, `key_specs`, `colors`, `item_variants`, hardware specs,
 * `spec_provenance`, and timestamps are never needed on the client.
 */
export function withDealRow<T extends MasterProduct>(p: T): T {
  const record = isPlainOrDelegatedRecord(p) ? p : {};
  const id = ownProp(record, 'id');
  const categoryId = ownProp(record, 'category_id');
  const brand = ownProp(record, 'brand');
  const model = ownProp(record, 'model');
  const modelKey = ownProp(record, 'model_key');
  const name = ownProp(record, 'name');
  const slug = ownProp(record, 'slug');
  const rawItemSlug = ownProp(record, 'item_slug');
  const itemSlug =
    typeof rawItemSlug === 'string' && rawItemSlug.trim()
      ? rawItemSlug.trim()
      : undefined;
  const rawThumbnail = ownProp(record, 'thumbnail');
  const hasValidThumbnail =
    typeof rawThumbnail === 'string' && isImageUrl(rawThumbnail);
  const thumbnail = hasValidThumbnail ? rawThumbnail.trim() : null;
  const rawImages = ownProp(record, 'images');
  const images = hasValidThumbnail
    ? []
    : usableImageUrls(Array.isArray(rawImages) ? rawImages : undefined).slice(
        0,
        1
      );
  const minPrice = ownProp(record, 'min_price');
  const maxPrice = ownProp(record, 'max_price');
  const merchantCount = ownProp(record, 'merchant_count');
  const totalReviews = ownProp(record, 'total_reviews');
  const averageRating = ownProp(record, 'average_rating');
  const ratingScore = ownProp(record, 'rating_score');
  const userRatingWeighted = ownProp(record, 'user_rating_weighted');
  const authenticReviews = ownProp(record, 'authentic_review_count');
  const expertRating = ownProp(record, 'expert_rating');
  const rawExpertReviewCount = ownProp(record, 'expert_review_count');
  const expertReviewCount =
    typeof rawExpertReviewCount === 'number' &&
    Number.isFinite(rawExpertReviewCount) &&
    rawExpertReviewCount > 0
      ? Math.round(rawExpertReviewCount)
      : undefined;
  const rawExpertOrigin = ownProp(record, 'expert_score_origin');
  const expertScoreOrigin =
    rawExpertOrigin === 'external_expert' ||
    rawExpertOrigin === 'automated_benchmark' ||
    rawExpertOrigin === 'mixed'
      ? rawExpertOrigin
      : undefined;
  const resolvedCategorySlug = getMasterProductCategorySlug(
    record as unknown as MasterProduct
  );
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
  const entityType = sanitizeHeroEntityType(ownProp(record, 'entity_type'));
  const rawMeta = ownProp(record, 'metadata');
  const baseMeta = categorySlugOnly(rawMeta);
  const rawCurrency = isPlainOrDelegatedRecord(rawMeta)
    ? ownProp(rawMeta, 'currency')
    : undefined;
  const currency = sanitizeOptionalSpecText(rawCurrency, 16);
  const metadata = currency
    ? {
        ...(isPlainOrDelegatedRecord(baseMeta) ? baseMeta : {}),
        currency,
      }
    : baseMeta;
  const specifications = categorySlugOnly(ownProp(record, 'specifications'));

  return {
    ...(id !== undefined ? { id } : {}),
    ...(categoryId !== undefined ? { category_id: categoryId } : {}),
    ...(brand !== undefined ? { brand } : {}),
    ...(model !== undefined ? { model } : {}),
    ...(modelKey !== undefined ? { model_key: modelKey } : {}),
    ...(name !== undefined ? { name } : {}),
    ...(slug !== undefined ? { slug } : {}),
    ...(itemSlug !== undefined ? { item_slug: itemSlug } : {}),
    thumbnail,
    images,
    ...(minPrice !== undefined ? { min_price: minPrice } : {}),
    ...(maxPrice !== undefined ? { max_price: maxPrice } : {}),
    ...(merchantCount !== undefined ? { merchant_count: merchantCount } : {}),
    ...(totalReviews !== undefined ? { total_reviews: totalReviews } : {}),
    ...(averageRating !== undefined ? { average_rating: averageRating } : {}),
    ...(ratingScore !== undefined ? { rating_score: ratingScore } : {}),
    ...(userRatingWeighted !== undefined
      ? { user_rating_weighted: userRatingWeighted }
      : {}),
    ...(authenticReviews !== undefined
      ? { authentic_review_count: authenticReviews }
      : {}),
    ...(expertRating !== undefined ? { expert_rating: expertRating } : {}),
    ...(expertReviewCount !== undefined
      ? { expert_review_count: expertReviewCount }
      : {}),
    ...(expertScoreOrigin !== undefined
      ? { expert_score_origin: expertScoreOrigin }
      : {}),
    ...(expertCriteriaScores
      ? { expert_criteria_scores: expertCriteriaScores }
      : {}),
    ...(criteriaScores ? { criteria_scores: criteriaScores } : {}),
    ...(entityType && entityType !== 'product'
      ? { entity_type: entityType }
      : {}),
    metadata,
    specifications,
  } as unknown as T;
}

export type SlimDealRadarItem = Pick<
  CrossPlatformDealRadarItem,
  | 'id'
  | 'verdict'
  | 'productSlug'
  | 'itemSlug'
  | 'variantKey'
  | 'productName'
  | 'brand'
  | 'categorySlug'
  | 'productHref'
  | 'imageUrl'
  | 'platform'
  | 'merchantName'
  | 'isOfficialMall'
  | 'currency'
  | 'priceCurrent'
  | 'priceOriginal'
  | 'marketMedianPrice'
  | 'savingsVsMedianVnd'
  | 'savingsVsMedianPct'
  | 'claimedDiscountPct'
  | 'fakeMarkupPct'
  | 'jreviewsScore10'
>;

export type SlimPriceSpreadItem = Pick<
  CrossPlatformPriceSpreadItem,
  | 'id'
  | 'productSlug'
  | 'itemSlug'
  | 'variantKey'
  | 'productName'
  | 'brand'
  | 'categorySlug'
  | 'productHref'
  | 'imageUrl'
  | 'currency'
  | 'minPrice'
  | 'maxPrice'
  | 'medianPrice'
  | 'spreadVnd'
  | 'spreadPct'
  | 'cheapestPlatform'
  | 'cheapestMerchantName'
  | 'priciestPlatform'
  | 'priciestMerchantName'
>;

export interface SlimDealRadarPayload {
  totalClustersAnalyzed: number;
  totalOffersAnalyzed: number;
  genuineDeals: SlimDealRadarItem[];
  fakeSaleTraps: SlimDealRadarItem[];
  priceSpreadLeaders: SlimPriceSpreadItem[];
}

function slimDealRadarItem(
  raw: unknown,
  locale?: string | null
): SlimDealRadarItem | null {
  if (!isPlainOrDelegatedRecord(raw)) return null;
  const productName = localizedDealProductName(
    raw as unknown as Pick<
      CrossPlatformDealRadarItem,
      'productName' | 'displayNames'
    >,
    locale
  );
  const rawItemSlug = ownProp(raw, 'itemSlug');
  const itemSlug =
    typeof rawItemSlug === 'string' && rawItemSlug.trim()
      ? rawItemSlug.trim()
      : undefined;
  const variantKey = sanitizeRadarVariantKey(ownProp(raw, 'variantKey'));
  const currency = sanitizeRadarCurrency(ownProp(raw, 'currency'));
  const priceOriginal = ownProp(raw, 'priceOriginal');
  const jreviewsScore10 = ownProp(raw, 'jreviewsScore10');

  return {
    id: ownProp(raw, 'id') as SlimDealRadarItem['id'],
    verdict: ownProp(raw, 'verdict') as SlimDealRadarItem['verdict'],
    productSlug: ownProp(
      raw,
      'productSlug'
    ) as SlimDealRadarItem['productSlug'],
    ...(itemSlug !== undefined ? { itemSlug } : {}),
    ...(variantKey !== undefined ? { variantKey } : {}),
    productName,
    brand: ownProp(raw, 'brand') as SlimDealRadarItem['brand'],
    categorySlug: ownProp(
      raw,
      'categorySlug'
    ) as SlimDealRadarItem['categorySlug'],
    productHref: ownProp(
      raw,
      'productHref'
    ) as SlimDealRadarItem['productHref'],
    imageUrl: ownProp(raw, 'imageUrl') as SlimDealRadarItem['imageUrl'],
    platform: ownProp(raw, 'platform') as SlimDealRadarItem['platform'],
    merchantName: ownProp(
      raw,
      'merchantName'
    ) as SlimDealRadarItem['merchantName'],
    isOfficialMall: ownProp(raw, 'isOfficialMall') === true,
    ...(currency !== undefined ? { currency } : {}),
    priceCurrent: ownProp(
      raw,
      'priceCurrent'
    ) as SlimDealRadarItem['priceCurrent'],
    priceOriginal: (priceOriginal !== undefined
      ? priceOriginal
      : null) as SlimDealRadarItem['priceOriginal'],
    marketMedianPrice: ownProp(
      raw,
      'marketMedianPrice'
    ) as SlimDealRadarItem['marketMedianPrice'],
    savingsVsMedianVnd: ownProp(
      raw,
      'savingsVsMedianVnd'
    ) as SlimDealRadarItem['savingsVsMedianVnd'],
    savingsVsMedianPct: ownProp(
      raw,
      'savingsVsMedianPct'
    ) as SlimDealRadarItem['savingsVsMedianPct'],
    claimedDiscountPct: ownProp(
      raw,
      'claimedDiscountPct'
    ) as SlimDealRadarItem['claimedDiscountPct'],
    fakeMarkupPct: ownProp(
      raw,
      'fakeMarkupPct'
    ) as SlimDealRadarItem['fakeMarkupPct'],
    jreviewsScore10: (jreviewsScore10 !== undefined
      ? jreviewsScore10
      : null) as SlimDealRadarItem['jreviewsScore10'],
  };
}

function slimDealRadarSpreadItem(
  raw: unknown,
  locale?: string | null
): SlimPriceSpreadItem | null {
  if (!isPlainOrDelegatedRecord(raw)) return null;
  const productName = localizedDealProductName(
    raw as unknown as Pick<
      CrossPlatformPriceSpreadItem,
      'productName' | 'displayNames'
    >,
    locale
  );
  const rawItemSlug = ownProp(raw, 'itemSlug');
  const itemSlug =
    typeof rawItemSlug === 'string' && rawItemSlug.trim()
      ? rawItemSlug.trim()
      : undefined;
  const variantKey = sanitizeRadarVariantKey(ownProp(raw, 'variantKey'));
  const currency = sanitizeRadarCurrency(ownProp(raw, 'currency'));

  return {
    id: ownProp(raw, 'id') as SlimPriceSpreadItem['id'],
    productSlug: ownProp(
      raw,
      'productSlug'
    ) as SlimPriceSpreadItem['productSlug'],
    ...(itemSlug !== undefined ? { itemSlug } : {}),
    ...(variantKey !== undefined ? { variantKey } : {}),
    productName,
    brand: ownProp(raw, 'brand') as SlimPriceSpreadItem['brand'],
    categorySlug: ownProp(
      raw,
      'categorySlug'
    ) as SlimPriceSpreadItem['categorySlug'],
    productHref: ownProp(
      raw,
      'productHref'
    ) as SlimPriceSpreadItem['productHref'],
    imageUrl: ownProp(raw, 'imageUrl') as SlimPriceSpreadItem['imageUrl'],
    ...(currency !== undefined ? { currency } : {}),
    minPrice: ownProp(raw, 'minPrice') as SlimPriceSpreadItem['minPrice'],
    maxPrice: ownProp(raw, 'maxPrice') as SlimPriceSpreadItem['maxPrice'],
    // Kept because `buildDealRadarCsvRows` exports the median price column for
    // price spread rows (DOS/Rate#4017).
    medianPrice: ownProp(
      raw,
      'medianPrice'
    ) as SlimPriceSpreadItem['medianPrice'],
    spreadVnd: ownProp(raw, 'spreadVnd') as SlimPriceSpreadItem['spreadVnd'],
    spreadPct: ownProp(raw, 'spreadPct') as SlimPriceSpreadItem['spreadPct'],
    cheapestPlatform: ownProp(
      raw,
      'cheapestPlatform'
    ) as SlimPriceSpreadItem['cheapestPlatform'],
    cheapestMerchantName: ownProp(
      raw,
      'cheapestMerchantName'
    ) as SlimPriceSpreadItem['cheapestMerchantName'],
    priciestPlatform: ownProp(
      raw,
      'priciestPlatform'
    ) as SlimPriceSpreadItem['priciestPlatform'],
    priciestMerchantName: ownProp(
      raw,
      'priciestMerchantName'
    ) as SlimPriceSpreadItem['priciestMerchantName'],
  };
}

/**
 * Slims a `CrossPlatformDealRadarResponse` for the `/deals` page Flight payload
 * (DOS/Rate#4017): pre-resolves `productName` for the active locale and strips
 * unused fields (`displayNames`, `explanationVi`, `offerUrl`, `cheapestOfferUrl`,
 * `merchantId`, `verdictBadgeVi`, `marketMinPrice`, `marketMaxPrice`,
 * `merchantRiskScore`, `marketOfferCount`, `platformCount`, `offerCount`, plus
 * unused top-level metadata) while preserving every field read by
 * `DealFinderSsrFacade`, `DealFinderWorkspace`, `deal-radar-client`,
 * `deal-radar-store-filter`, and `deals-export` (exact MD/CSV parity and ranked
 * JSON parity; Deal Radar JSON downloads backfill sanitized defaults for the
 * omitted non-UI fields via `sanitizeRadarDealItem`/`sanitizeRadarSpreadItem`).
 */
export function slimDealRadarForDealsPage(
  radar: CrossPlatformDealRadarResponse | null | undefined,
  locale?: string | null
): CrossPlatformDealRadarResponse | null {
  if (!isPlainOrDelegatedRecord(radar)) return null;
  const rawGenuine = ownProp(radar, 'genuineDeals');
  const rawTraps = ownProp(radar, 'fakeSaleTraps');
  const rawSpreads = ownProp(radar, 'priceSpreadLeaders');

  const genuineDeals: SlimDealRadarItem[] = [];
  if (Array.isArray(rawGenuine)) {
    for (const item of rawGenuine) {
      const slim = slimDealRadarItem(item, locale);
      if (slim) genuineDeals.push(slim);
    }
  }
  const fakeSaleTraps: SlimDealRadarItem[] = [];
  if (Array.isArray(rawTraps)) {
    for (const item of rawTraps) {
      const slim = slimDealRadarItem(item, locale);
      if (slim) fakeSaleTraps.push(slim);
    }
  }
  const priceSpreadLeaders: SlimPriceSpreadItem[] = [];
  if (Array.isArray(rawSpreads)) {
    for (const item of rawSpreads) {
      const slim = slimDealRadarSpreadItem(item, locale);
      if (slim) priceSpreadLeaders.push(slim);
    }
  }

  const payload: SlimDealRadarPayload = {
    totalClustersAnalyzed: normalizeNonNegativeInt(
      ownProp(radar, 'totalClustersAnalyzed')
    ),
    totalOffersAnalyzed: normalizeNonNegativeInt(
      ownProp(radar, 'totalOffersAnalyzed')
    ),
    genuineDeals,
    fakeSaleTraps,
    priceSpreadLeaders,
  };

  return payload as unknown as CrossPlatformDealRadarResponse;
}
