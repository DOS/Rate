/**
 * Gap fill for the `specifications.custom_fields` of published masters that show fewer than
 * three spec rows (DOS/Rate#2870).
 *
 * Since #1923 the normalizer stores a listing's `metadata.custom_fields` with the specs of a
 * new master, but a master created earlier, or one whose later listings state more, never
 * got them: the matcher does not rewrite the specs of an existing master. The facts are still
 * on the master's `metadata`, on its listings' `metadata.custom_fields` and `custom:*`
 * attributes, in the listing titles and (Tiki) in the marketplace "Made in" attribute.
 *
 * Pure planning only: no I/O. `jobs/backfill-custom-fields.ts` reads the rows and writes the
 * plan. A value already stored is never replaced, a key the product page does not show for
 * the category is never added, and nothing is invented: a key with no source stays out.
 */
import { sanitizeCustomFields, type CustomFields } from '@repo/shared-data/rules';
import {
  type CanonicalCategorySlug,
  extractConsumableAttributeCustomFields,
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
  'master-metadata' | 'listing-metadata' | 'listing-attribute' | 'marketplace-attribute' | 'title';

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
  if (BOOLEAN_KEYS.has(key)) {
    if (/^true$/i.test(text)) return true;
    if (/^false$/i.test(text)) return false;
    return undefined;
  }
  if (NUMBER_KEYS.has(key)) {
    if (!/^\d{1,9}(?:\.\d{1,3})?$/.test(text)) return undefined;
    const n = Number(text);
    return Number.isFinite(n) ? n : undefined;
  }
  return text;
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

/**
 * The custom fields to add to a master so its page shows the facts its own sources state.
 * Precedence for one key: stored value (kept), master metadata, listing metadata, listing
 * `custom:*` attribute, marketplace "Made in" attribute, then the title of the master and
 * of its listings. Only keys the page shows for the category are planned.
 */
export function planCustomFieldGapFill(master: GapMaster): GapPlan {
  const allowed = GAP_FILL_KEYS_BY_CATEGORY[master.categorySlug];
  if (!allowed) return { add: {}, sources: {} };
  const stored = storedCustomFieldKeys(master.storedCustomFields);
  const add: Record<string, CustomFields[string]> = {};
  const sources: Record<string, GapSource> = {};
  const offer = (fields: CustomFields, source: GapSource) => {
    for (const key of allowed) {
      if (stored.has(key) || Object.hasOwn(add, key)) continue;
      if (!Object.hasOwn(fields, key)) continue;
      add[key] = fields[key]!;
      sources[key] = source;
    }
  };
  const listings = master.listings ?? [];
  offer(ownCustomFields(master.metadataCustomFields), 'master-metadata');
  for (const l of listings) {
    const meta = isRecord(l.metadata) ? l.metadata.custom_fields : undefined;
    offer(ownCustomFields(meta), 'listing-metadata');
  }
  for (const l of listings) offer(attributeCustomFields(l.attributes), 'listing-attribute');
  if (WAVE_E3_CATEGORIES.has(master.categorySlug)) {
    for (const l of listings) {
      offer(
        ownCustomFields(extractConsumableAttributeCustomFields(l.attributes)),
        'marketplace-attribute'
      );
    }
  }
  const titles = [master.name, ...listings.map(l => l.title ?? '')].filter(
    (t): t is string => typeof t === 'string' && t.trim().length > 0
  );
  for (const title of titles) offer(titleCustomFields(master.categorySlug, title), 'title');
  return { add, sources };
}
