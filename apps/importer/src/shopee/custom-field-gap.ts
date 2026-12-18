/**
 * Gap fill for the `specifications.custom_fields` of published masters that show fewer than
 * three spec rows (DOS/Rate#2870).
 *
 * Since #1923 the normalizer stores a listing's `metadata.custom_fields` with the specs of a
 * new master, but a master created earlier, or one whose later listings state more, never
 * got them: the matcher does not rewrite the specs of an existing master. The facts are still
 * on the master's `metadata`, on its listings' `metadata.custom_fields` and `custom:*`
 * attributes, in raw Vietnamese marketplace attributes across Wave E categories (DOS/Rate#4240),
 * and in the listing titles.
 *
 * Pure planning only: no I/O. `jobs/backfill-custom-fields.ts` reads the rows and writes the
 * plan. A value already stored is never replaced, a key the product page does not show for
 * the category is never added, and nothing is invented: a key with no source stays out.
 */
import { sanitizeCustomFields, type CustomFields } from '@repo/shared-data/rules';
import {
  extractMarketplaceAttributeCustomFieldsDetailed,
  parseTvScreenSizeFromKeySpec,
} from './marketplace-attribute-custom-fields.js';
import {
  type CanonicalCategorySlug,
  extractConsumableCustomFields,
  extractHardwareCustomFields,
  extractWaveE1CustomFields,
} from './product-normalizer.js';

/**
 * The keys the product page shows per category, in its order. Mirrors
 * `CATEGORY_CUSTOM_FIELD_ORDER` in `apps/web/src/lib/custom-fields-display.ts`
 * (a test keeps the two in step): a key outside this list is stored but never a row.
 */
export const GAP_FILL_KEYS_BY_CATEGORY: Readonly<Record<string, readonly string[]>> = {
  'air-conditioners': ['capacity_btu', 'hp_rating', 'inverter', 'two_way', 'refrigerant_gas'],
  refrigerators: ['capacity_liters', 'door_style', 'inverter', 'energy_rating'],
  'washing-machines': ['capacity_kg', 'drum_type', 'spin_rpm', 'inverter', 'washer_dryer'],
  tvs: ['screen_size_inch', 'panel_tech', 'resolution', 'refresh_rate_hz', 'smart_os'],
  'air-purifiers': ['cadr_m3h', 'room_area_m2', 'filter_grades', 'noise_db', 'has_pm25_sensor'],
  cosmetics: [
    'product_form',
    'volume_ml_g',
    'skin_type',
    'spf_pa',
    'active_ingredients',
    'origin_country',
  ],
  'mother-baby': [
    'product_type',
    'formula_stage',
    'age_range_months',
    'weight_or_size',
    'diaper_count',
    'origin_country',
  ],
  supplements: [
    'dosage_form',
    'serving_size',
    'key_actives',
    'target_benefit',
    'is_otc_safe',
    'origin_country',
  ],
  monitors: [
    'size_inch',
    'panel_type',
    'resolution',
    'refresh_rate_hz',
    'response_time_ms',
    'curved',
    'usb_c_pd_w',
  ],
  cameras: ['camera_type', 'sensor_format', 'megapixels', 'video_resolution', 'lens_mount', 'ibis'],
};

const WAVE_E1_CATEGORIES: ReadonlySet<string> = new Set([
  'air-conditioners',
  'refrigerators',
  'washing-machines',
  'tvs',
  'air-purifiers',
]);
const WAVE_E3_CATEGORIES: ReadonlySet<string> = new Set([
  'cosmetics',
  'supplements',
  'mother-baby',
]);
const WAVE_E6_CATEGORIES: ReadonlySet<string> = new Set(['monitors', 'cameras']);

const BOOLEAN_KEYS: ReadonlySet<string> = new Set([
  'inverter',
  'two_way',
  'washer_dryer',
  'has_pm25_sensor',
  'curved',
  'ibis',
  'is_otc_safe',
]);
const NUMBER_KEYS: ReadonlySet<string> = new Set([
  'capacity_btu',
  'hp_rating',
  'capacity_liters',
  'capacity_kg',
  'spin_rpm',
  'screen_size_inch',
  'refresh_rate_hz',
  'cadr_m3h',
  'room_area_m2',
  'noise_db',
  'size_inch',
  'response_time_ms',
  'usb_c_pd_w',
  'megapixels',
  'diaper_count',
]);

/** Where a planned value came from, strongest first. */
export type GapSource =
  | 'master-metadata'
  | 'listing-metadata'
  | 'listing-attribute'
  | 'marketplace-attribute'
  | 'title'
  | 'master-key-specs';

export interface GapListing {
  readonly title?: string | null;
  readonly metadata?: unknown;
  readonly attributes?: unknown;
}

export interface GapMaster {
  readonly categorySlug: string;
  readonly name: string;
  /** `specifications.custom_fields` as stored. */
  readonly storedCustomFields?: unknown;
  /** `metadata.custom_fields` of the master row. */
  readonly metadataCustomFields?: unknown;
  /** `key_specs` of the master row (used for TV `screen_size_inch` fallback from `key_specs.screen`). */
  readonly keySpecs?: unknown;
  readonly listings?: readonly GapListing[];
}

export interface GapPlan {
  /** The keys to add to `specifications.custom_fields`; empty when there is nothing to add. */
  readonly add: CustomFields;
  readonly sources: Readonly<Record<string, GapSource>>;
}

const isRecord = (v: unknown): v is Record<string, unknown> =>
  Boolean(v) && typeof v === 'object' && !Array.isArray(v);

/** A `custom:*` attribute value (always text) as the typed value the key stores. */
export function coerceAttributeValue(
  key: string,
  raw: unknown
): string | number | boolean | undefined {
  if (typeof raw !== 'string') return undefined;
  const text = raw.trim();
  if (!text) return undefined;
  const names = keyNames(key);
  if (names.some(name => BOOLEAN_KEYS.has(name))) {
    if (/^true$/i.test(text)) return true;
    if (/^false$/i.test(text)) return false;
    return undefined;
  }
  if (names.some(name => NUMBER_KEYS.has(name))) {
    if (!/^\d{1,9}(?:\.\d{1,3})?$/.test(text)) return undefined;
    const n = Number(text);
    return Number.isFinite(n) ? n : undefined;
  }
  return text;
}

/**
 * Keys that name the same fact under two names: the importer extractors write the first, the
 * product page shows the second. Mirrors CUSTOM_FIELD_KEY_ALIASES in
 * apps/web/src/lib/custom-fields-display.ts (a test keeps the two in step). A master that stores
 * one name already has the fact, so the other is never added (DOS/Rate#3461).
 */
export const GAP_KEY_ALIASES: Readonly<Record<string, string>> = {
  btu: 'capacity_btu',
  cooling_ways: 'two_way',
  fridge_style: 'door_style',
  coverage_m2: 'room_area_m2',
  hepa_grade: 'filter_grades',
  project_type: 'property_type',
  land_area_ha: 'total_area_ha',
  construction_density_pct: 'building_density_pct',
  building_count: 'total_towers',
  primary_segments: 'primary_segment',
  specialty_scope: 'specialty',
  operation_standard: 'operating_standard',
  has_atm_24_7: 'atm_24_7',
  has_cdm: 'cdm_deposit',
};

/** Every name of the same fact as `key`, `key` first. */
function keyNames(key: string): string[] {
  const names = [key];
  for (const [from, to] of Object.entries(GAP_KEY_ALIASES)) {
    if (to === key) names.push(from);
    else if (from === key) names.push(to);
  }
  return names;
}

function ownCustomFields(value: unknown): CustomFields {
  return sanitizeCustomFields(value) ?? {};
}

/**
 * The keys a stored `custom_fields` already holds, whatever their value: the raw keys, their
 * snake_case form and the keys the sanitizer keeps. A stored entry the sanitizer would drop
 * (an invalid value, over the cap) still counts, so the plan never offers a value for it.
 */
export function storedCustomFieldKeys(stored: unknown): Set<string> {
  const keys = new Set<string>();
  if (!isRecord(stored)) return keys;
  for (const rawKey of Object.keys(stored).slice(0, 500)) {
    keys.add(rawKey);
    keys.add(
      rawKey
        .trim()
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, '_')
        .replace(/^_+|_+$/g, '')
    );
  }
  for (const key of Object.keys(ownCustomFields(stored))) keys.add(key);
  for (const key of [...keys]) for (const name of keyNames(key)) keys.add(name);
  return keys;
}

function attributeCustomFields(attributes: unknown): CustomFields {
  const out: Record<string, string | number | boolean> = {};
  if (!Array.isArray(attributes)) return out;
  for (const attr of attributes.slice(0, 200)) {
    if (!isRecord(attr) || typeof attr.name !== 'string') continue;
    if (!attr.name.startsWith('custom:')) continue;
    const key = attr.name.slice('custom:'.length);
    if (!/^[a-z][a-z0-9_]{0,63}$/.test(key) || Object.hasOwn(out, key)) continue;
    const value = coerceAttributeValue(key, attr.value);
    if (value !== undefined) out[key] = value;
  }
  return out;
}

function titleCustomFields(categorySlug: string, title: string): CustomFields {
  let fields: unknown;
  if (WAVE_E3_CATEGORIES.has(categorySlug)) {
    fields = extractConsumableCustomFields(categorySlug, title);
  } else if (WAVE_E1_CATEGORIES.has(categorySlug)) {
    fields = extractWaveE1CustomFields(categorySlug as CanonicalCategorySlug, title, null);
  } else if (WAVE_E6_CATEGORIES.has(categorySlug)) {
    fields = extractHardwareCustomFields(categorySlug, title, null);
  }
  return ownCustomFields(fields);
}

function masterKeySpecsCustomFields(categorySlug: string, keySpecs: unknown): CustomFields {
  if (categorySlug !== 'tvs' || !isRecord(keySpecs)) return {};
  let rawScreen: unknown;
  try {
    rawScreen = Object.hasOwn(keySpecs, 'screen') ? keySpecs.screen : undefined;
  } catch {
    return {};
  }
  const size = parseTvScreenSizeFromKeySpec(rawScreen);
  if (size === undefined) return {};
  return ownCustomFields({ screen_size_inch: size });
}

/**
 * The custom fields to add to a master so its page shows the facts its own sources state.
 * Precedence for one key: stored value (kept), master metadata, listing metadata, listing
 * `custom:*` attribute, consensus marketplace attributes across listings (DOS/Rate#4240),
 * then the title of the master and of its listings. Only keys the page shows for the category
 * are planned, under the name the source states (`coverage_m2` for the page's `room_area_m2`);
 * a stored alias counts as stored.
 */
export function planCustomFieldGapFill(master: GapMaster): GapPlan {
  const allowed = GAP_FILL_KEYS_BY_CATEGORY[master.categorySlug];
  if (!allowed) return { add: {}, sources: {} };
  const stored = storedCustomFieldKeys(master.storedCustomFields);
  const add: Record<string, CustomFields[string]> = {};
  const sources: Record<string, GapSource> = {};
  const offer = (
    fields: CustomFields,
    source: GapSource,
    blocked: ReadonlySet<string> = new Set()
  ) => {
    for (const key of allowed) {
      const names = keyNames(key);
      if (names.some(name => stored.has(name) || Object.hasOwn(add, name) || blocked.has(name))) {
        continue;
      }
      const found = names.find(name => Object.hasOwn(fields, name));
      if (found === undefined) continue;
      add[found] = fields[found]!;
      sources[found] = source;
    }
  };
  const listings = master.listings ?? [];
  offer(ownCustomFields(master.metadataCustomFields), 'master-metadata');
  for (const l of listings) {
    const meta = isRecord(l.metadata) ? l.metadata.custom_fields : undefined;
    offer(ownCustomFields(meta), 'listing-metadata');
  }
  for (const l of listings) offer(attributeCustomFields(l.attributes), 'listing-attribute');
  const marketplaceConsensus = new Map<
    string,
    { value: CustomFields[string] | undefined; conflicted: boolean }
  >();
  for (let i = 0; i < listings.length; i += 1) {
    if (!Object.hasOwn(listings, i)) continue;
    let l: unknown;
    try {
      l = listings[i];
    } catch {
      continue;
    }
    if (!isRecord(l)) continue;
    let rawAttrs: unknown;
    try {
      rawAttrs = Object.hasOwn(l, 'attributes') ? l.attributes : undefined;
    } catch {
      continue;
    }
    const detailed = extractMarketplaceAttributeCustomFieldsDetailed(master.categorySlug, rawAttrs);
    for (const key of detailed.conflictedKeys) {
      marketplaceConsensus.set(key, { value: undefined, conflicted: true });
    }
    const extracted = ownCustomFields(detailed.fields);
    for (const [key, value] of Object.entries(extracted)) {
      const prev = marketplaceConsensus.get(key);
      if (!prev) {
        marketplaceConsensus.set(key, { value, conflicted: false });
      } else if (!prev.conflicted && !Object.is(prev.value, value)) {
        prev.conflicted = true;
      }
    }
  }
  const agreedMarketplaceFields: Record<string, CustomFields[string]> = {};
  const conflictedMarketplaceKeys = new Set<string>();
  for (const [key, slot] of marketplaceConsensus.entries()) {
    if (slot.conflicted) {
      for (const name of keyNames(key)) conflictedMarketplaceKeys.add(name);
    } else if (slot.value !== undefined) {
      agreedMarketplaceFields[key] = slot.value;
    }
  }
  offer(agreedMarketplaceFields, 'marketplace-attribute');
  const titles = [master.name, ...listings.map(l => l.title ?? '')].filter(
    (t): t is string => typeof t === 'string' && t.trim().length > 0
  );
  for (const title of titles) {
    offer(titleCustomFields(master.categorySlug, title), 'title', conflictedMarketplaceKeys);
  }
  offer(
    masterKeySpecsCustomFields(master.categorySlug, master.keySpecs),
    'master-key-specs',
    conflictedMarketplaceKeys
  );
  return { add, sources };
}
