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
import {
  MAX_CUSTOM_FIELDS,
  MAX_CUSTOM_FIELD_STRING_LENGTH,
  sanitizeCustomFieldValue,
  sanitizeCustomFields,
  type CustomFields,
} from '@repo/shared-data/rules';
import {
  extractMarketplaceAttributeCustomFieldsDetailed,
  parseTvScreenSizeFromKeySpec,
  type MarketplaceAttributeExtractionResult,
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

export interface MarketplaceConsensusResult {
  readonly agreed: CustomFields;
  readonly conflictedKeys: ReadonlySet<string>;
}

export interface PlanCustomFieldGapFillOptions {
  readonly extractMarketplaceAttributes?: (
    categorySlug: string,
    attributes: unknown
  ) => MarketplaceAttributeExtractionResult;
}

const MAX_ATTRIBUTES = 200;
const MAX_CUSTOM_ATTR_NAME_LEN = 128;
const MAX_STORED_KEYS = 500;
const MAX_STORED_RAW_KEY_LEN = 256;
const MAX_LISTINGS = 2000;
const OWN_PROP_THREW = Symbol('OWN_PROP_THREW');

const UNSAFE_KEYS: ReadonlySet<string> = new Set([
  '__proto__',
  'constructor',
  'prototype',
  'tostring',
  'tolocalestring',
  'valueof',
  'hasownproperty',
  'isprototypeof',
  'propertyisenumerable',
  ...Object.getOwnPropertyNames(Object.prototype).map(key => key.toLowerCase()),
]);

function isUnsafeKey(key: string): boolean {
  return UNSAFE_KEYS.has(key.toLowerCase());
}

function safeIsArray(v: unknown): v is readonly unknown[] {
  try {
    return Array.isArray(v);
  } catch {
    return false;
  }
}

function isRecord(v: unknown): v is Record<string, unknown> {
  if (typeof v !== 'object' || v === null || safeIsArray(v)) {
    return false;
  }
  try {
    const proto = Object.getPrototypeOf(v);
    return proto === Object.prototype || proto === null;
  } catch {
    return false;
  }
}

function readOwnPropStrict(obj: Record<string, unknown>, key: string): unknown {
  if (isUnsafeKey(key)) return undefined;
  try {
    return Object.prototype.hasOwnProperty.call(obj, key) ? obj[key] : undefined;
  } catch {
    return OWN_PROP_THREW;
  }
}

function readOwnProp(obj: Record<string, unknown>, key: string): unknown {
  const value = readOwnPropStrict(obj, key);
  return value === OWN_PROP_THREW ? undefined : value;
}

function setOwnProperty<T extends object>(target: T, key: PropertyKey, value: unknown): void {
  const desc = Object.create(null) as PropertyDescriptor;
  desc.value = value;
  desc.writable = true;
  desc.enumerable = true;
  desc.configurable = true;
  Object.defineProperty(target, key, desc);
}

function safeOwnKeys(obj: Record<string, unknown>): string[] {
  try {
    return Object.keys(obj);
  } catch {
    return [];
  }
}

function safeArrayLength(arr: readonly unknown[]): number {
  try {
    const len = arr.length;
    return typeof len === 'number' && Number.isSafeInteger(len) && len > 0 ? len : 0;
  } catch {
    return 0;
  }
}

function safeReadArrayElement(
  arr: readonly unknown[],
  index: number
): { readonly ok: true; readonly value: unknown } | { readonly ok: false } {
  try {
    if (!Object.prototype.hasOwnProperty.call(arr, index)) {
      return { ok: false };
    }
    return { ok: true, value: arr[index] };
  } catch {
    return { ok: false };
  }
}

/** A `custom:*` attribute value (always text) as the typed value the key stores. */
export function coerceAttributeValue(
  key: string,
  raw: unknown
): string | number | boolean | undefined {
  if (typeof key !== 'string' || !key || isUnsafeKey(key)) return undefined;
  if (typeof raw !== 'string') return undefined;
  const names = keyNames(key);
  if (names.some(name => BOOLEAN_KEYS.has(name))) {
    if (raw.length > MAX_CUSTOM_FIELD_STRING_LENGTH) return undefined;
    const text = raw.trim();
    if (!text) return undefined;
    if (/^true$/i.test(text)) return true;
    if (/^false$/i.test(text)) return false;
    return undefined;
  }
  if (names.some(name => NUMBER_KEYS.has(name))) {
    if (raw.length > MAX_CUSTOM_FIELD_STRING_LENGTH) return undefined;
    const text = raw.trim();
    if (!text) return undefined;
    if (!/^\d{1,9}(?:\.\d{1,3})?$/.test(text)) return undefined;
    const n = Number(text);
    return Number.isFinite(n) ? (n === 0 ? 0 : n) : undefined;
  }
  const sanitized = sanitizeCustomFieldValue(raw);
  return typeof sanitized === 'string' ? sanitized : undefined;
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

function canonicalGapKey(key: string): string {
  return Object.hasOwn(GAP_KEY_ALIASES, key) ? GAP_KEY_ALIASES[key]! : key;
}

/** Every name of the same fact as `key`, `key` first. */
function keyNames(key: string): string[] {
  const names = [key];
  const seen = new Set<string>([key]);
  const canon = canonicalGapKey(key);
  if (!seen.has(canon)) {
    seen.add(canon);
    names.push(canon);
  }
  for (const [from, to] of Object.entries(GAP_KEY_ALIASES)) {
    if (to === canon && !seen.has(from)) {
      seen.add(from);
      names.push(from);
    }
  }
  return names;
}

function ownCustomFields(value: unknown): CustomFields {
  if (!isRecord(value)) return {};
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
  for (const rawKey of safeOwnKeys(stored).slice(0, MAX_STORED_KEYS)) {
    if (rawKey.trim().length > 0 && !isUnsafeKey(rawKey)) {
      keys.add(rawKey);
    }
    const normalized = rawKey
      .slice(0, MAX_STORED_RAW_KEY_LEN)
      .trim()
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '_')
      .replace(/^_+|_+$/g, '');
    if (normalized.length > 0 && !isUnsafeKey(normalized)) {
      keys.add(normalized);
    }
  }
  for (const key of safeOwnKeys(ownCustomFields(stored))) {
    if (key.length > 0 && !isUnsafeKey(key)) {
      keys.add(key);
    }
  }
  for (const key of [...keys]) {
    for (const name of keyNames(key)) {
      if (name.length > 0 && !isUnsafeKey(name)) {
        keys.add(name);
      }
    }
  }
  return keys;
}

export function attributeCustomFields(attributes: unknown): CustomFields {
  const out: Record<string, string | number | boolean> = {};
  if (!safeIsArray(attributes)) return out;
  const limit = Math.min(safeArrayLength(attributes), MAX_ATTRIBUTES);
  let count = 0;
  for (let i = 0; i < limit; i += 1) {
    if (count >= MAX_CUSTOM_FIELDS) break;
    const elem = safeReadArrayElement(attributes, i);
    if (!elem.ok || !isRecord(elem.value)) continue;
    const rawName = readOwnProp(elem.value, 'name');
    if (typeof rawName !== 'string' || rawName.length > MAX_CUSTOM_ATTR_NAME_LEN) continue;
    if (!rawName.startsWith('custom:')) continue;
    const key = rawName.slice('custom:'.length);
    if (!/^[a-z][a-z0-9_]{0,63}$/.test(key) || isUnsafeKey(key) || Object.hasOwn(out, key)) {
      continue;
    }
    const rawValue = readOwnProp(elem.value, 'value');
    const value = coerceAttributeValue(key, rawValue);
    if (value !== undefined) {
      setOwnProperty(out, key, value);
      count += 1;
    }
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
  const rawScreen = readOwnProp(keySpecs, 'screen');
  const size = parseTvScreenSizeFromKeySpec(rawScreen);
  if (size === undefined) return {};
  return ownCustomFields({ screen_size_inch: size });
}

function customFieldValuesEqual(a: CustomFields[string], b: CustomFields[string]): boolean {
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) {
      return false;
    }
    for (let i = 0; i < a.length; i += 1) {
      if (!Object.is(a[i], b[i])) return false;
    }
    return true;
  }
  return Object.is(a, b);
}

/**
 * Aggregates per-listing marketplace attribute extractions into agreed and conflicted keys,
 * canonicalizing `GAP_KEY_ALIASES` before consensus comparison so disagreements across alias
 * names (e.g., `btu` vs `capacity_btu`) mark conflicted and block fallback for both names.
 */
export function resolveMarketplaceConsensus(
  results: readonly MarketplaceAttributeExtractionResult[]
): MarketplaceConsensusResult {
  const consensus = new Map<
    string,
    { value: CustomFields[string] | undefined; conflicted: boolean }
  >();
  if (safeIsArray(results)) {
    const limit = Math.min(safeArrayLength(results), MAX_LISTINGS);
    for (let i = 0; i < limit; i += 1) {
      const elem = safeReadArrayElement(results, i);
      if (!elem.ok || !isRecord(elem.value)) continue;
      const rawConflicted = readOwnProp(elem.value, 'conflictedKeys');
      try {
        if (rawConflicted instanceof Set) {
          for (const rawKey of rawConflicted) {
            if (typeof rawKey !== 'string' || !rawKey || isUnsafeKey(rawKey)) continue;
            const canon = canonicalGapKey(rawKey);
            if (isUnsafeKey(canon)) continue;
            consensus.set(canon, { value: undefined, conflicted: true });
          }
        }
      } catch {
        // Ignore hostile conflictedKeys sets.
      }
      const rawFields = readOwnProp(elem.value, 'fields');
      const extracted = ownCustomFields(rawFields);
      for (const key of safeOwnKeys(extracted)) {
        if (isUnsafeKey(key)) continue;
        const value = extracted[key];
        if (value === undefined) continue;
        const canon = canonicalGapKey(key);
        if (isUnsafeKey(canon)) continue;
        const prev = consensus.get(canon);
        if (!prev) {
          consensus.set(canon, { value, conflicted: false });
        } else if (
          !prev.conflicted &&
          (prev.value === undefined || !customFieldValuesEqual(prev.value, value))
        ) {
          prev.conflicted = true;
        }
      }
    }
  }
  const agreed: Record<string, CustomFields[string]> = {};
  const conflictedKeys = new Set<string>();
  for (const [canon, slot] of consensus.entries()) {
    if (slot.conflicted) {
      for (const name of keyNames(canon)) {
        if (name.length > 0 && !isUnsafeKey(name)) {
          conflictedKeys.add(name);
        }
      }
    } else if (slot.value !== undefined) {
      setOwnProperty(agreed, canon, slot.value);
    }
  }
  return { agreed, conflictedKeys };
}

interface SafeListingSnapshot {
  readonly title: string | undefined;
  readonly metadataCustomFields: unknown;
  readonly attributes: unknown;
}

function readSafeListings(rawListings: unknown): SafeListingSnapshot[] {
  if (!safeIsArray(rawListings)) return [];
  const limit = Math.min(safeArrayLength(rawListings), MAX_LISTINGS);
  const out: SafeListingSnapshot[] = [];
  for (let i = 0; i < limit; i += 1) {
    const elem = safeReadArrayElement(rawListings, i);
    if (!elem.ok || !isRecord(elem.value)) continue;
    const rawMeta = readOwnProp(elem.value, 'metadata');
    const metadataCustomFields = isRecord(rawMeta)
      ? readOwnProp(rawMeta, 'custom_fields')
      : undefined;
    const attributes = readOwnProp(elem.value, 'attributes');
    const rawTitle = readOwnProp(elem.value, 'title');
    out.push({
      title: typeof rawTitle === 'string' ? rawTitle : undefined,
      metadataCustomFields,
      attributes,
    });
  }
  return out;
}

/**
 * The custom fields to add to a master so its page shows the facts its own sources state.
 * Precedence for one key: stored value (kept), master metadata, listing metadata, listing
 * `custom:*` attribute, consensus marketplace attributes across listings (DOS/Rate#4240),
 * then the title of the master and of its listings. Only keys the page shows for the category
 * are planned, under the name the source states (`coverage_m2` for the page's `room_area_m2`);
 * a stored alias counts as stored.
 */
export function planCustomFieldGapFill(
  master: GapMaster,
  options?: PlanCustomFieldGapFillOptions
): GapPlan {
  if (!isRecord(master)) return { add: {}, sources: {} };
  const categorySlug = readOwnProp(master, 'categorySlug');
  if (
    typeof categorySlug !== 'string' ||
    !categorySlug ||
    isUnsafeKey(categorySlug) ||
    !Object.hasOwn(GAP_FILL_KEYS_BY_CATEGORY, categorySlug)
  ) {
    return { add: {}, sources: {} };
  }
  const allowed = GAP_FILL_KEYS_BY_CATEGORY[categorySlug]!;
  const rawStored = readOwnPropStrict(master, 'storedCustomFields');
  if (rawStored === OWN_PROP_THREW) {
    return { add: {}, sources: {} };
  }
  const stored = storedCustomFieldKeys(rawStored);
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
      if (found === undefined || isUnsafeKey(found)) continue;
      const val = readOwnProp(fields, found);
      if (val === undefined) continue;
      setOwnProperty(add, found, val as CustomFields[string]);
      setOwnProperty(sources, found, source);
    }
  };
  const rawMetaCustom = readOwnProp(master, 'metadataCustomFields');
  offer(ownCustomFields(rawMetaCustom), 'master-metadata');

  const safeListings = readSafeListings(readOwnProp(master, 'listings'));
  for (const listing of safeListings) {
    offer(ownCustomFields(listing.metadataCustomFields), 'listing-metadata');
  }
  for (const listing of safeListings) {
    offer(attributeCustomFields(listing.attributes), 'listing-attribute');
  }

  const rawExtractFn = isRecord(options)
    ? readOwnProp(options, 'extractMarketplaceAttributes')
    : undefined;
  const extractMarketplaceAttributes =
    typeof rawExtractFn === 'function'
      ? (rawExtractFn as (
          slug: string,
          attributes: unknown
        ) => MarketplaceAttributeExtractionResult)
      : extractMarketplaceAttributeCustomFieldsDetailed;

  const marketplaceResults: MarketplaceAttributeExtractionResult[] = [];
  for (const listing of safeListings) {
    try {
      marketplaceResults.push(extractMarketplaceAttributes(categorySlug, listing.attributes));
    } catch {
      // Skip throwing extractor invocation for a single malformed listing.
    }
  }
  const { agreed: agreedMarketplaceFields, conflictedKeys: conflictedMarketplaceKeys } =
    resolveMarketplaceConsensus(marketplaceResults);
  offer(agreedMarketplaceFields, 'marketplace-attribute', conflictedMarketplaceKeys);

  const titles: string[] = [];
  const rawName = readOwnProp(master, 'name');
  if (typeof rawName === 'string' && rawName.trim().length > 0) {
    titles.push(rawName);
  }
  for (const listing of safeListings) {
    if (typeof listing.title === 'string' && listing.title.trim().length > 0) {
      titles.push(listing.title);
    }
  }
  for (const title of titles) {
    offer(titleCustomFields(categorySlug, title), 'title', conflictedMarketplaceKeys);
  }
  const rawKeySpecs = readOwnProp(master, 'keySpecs');
  offer(
    masterKeySpecsCustomFields(categorySlug, rawKeySpecs),
    'master-key-specs',
    conflictedMarketplaceKeys
  );
  return { add, sources };
}
