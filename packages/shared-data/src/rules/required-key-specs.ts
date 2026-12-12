/**
 * The key specs a published product master should carry, per category (DOS/Rate#3675).
 *
 * A short list (2-4 keys) of what a buyer compares first. It is a coverage rule for the audit
 * and the backfill plan, never a publishing gate: a master that misses a key stays published.
 *
 * Tech categories keep the facts in `key_specs` (free text from the maker's page); appliance,
 * beauty and baby categories keep them in `specifications.custom_fields` (the keys the product
 * page already shows). A key may have other names for the same fact (`aliases`), and any one of
 * them counts. Plain functions and constants only, shared by the importer audit and web.
 */

export type RequiredKeyStore = 'key_specs' | 'custom_fields';

export interface RequiredKeySpec {
  /** The key the product page shows. */
  readonly key: string;
  /** Other keys that state the same fact; any one counts as present. */
  readonly aliases?: readonly string[];
  /**
   * Lowercase brands that do not publish this fact: a master of such a brand is not counted as
   * missing it (Apple does not publish RAM).
   */
  readonly notPublishedByMaker?: readonly string[];
}

export interface RequiredKeySpecRule {
  readonly store: RequiredKeyStore;
  readonly keys: readonly RequiredKeySpec[];
}

const APPLE_NO_RAM = ['apple'] as const;

// The table is a plain const that is exported below: the browser-safety test in
// shared-data.test.ts scans each exported statement of the compiled file for import specifiers,
// and a string literal inside an `export const` initializer would read as one.
const REQUIRED_KEY_SPECS: Record<string, RequiredKeySpecRule> = {
  smartphones: {
    store: 'key_specs',
    keys: [
      { key: 'chip' },
      { key: 'ram', notPublishedByMaker: APPLE_NO_RAM },
      { key: 'storage' },
      { key: 'battery' },
    ],
  },
  tablets: {
    store: 'key_specs',
    keys: [
      { key: 'chip' },
      { key: 'ram', notPublishedByMaker: APPLE_NO_RAM },
      { key: 'storage' },
      { key: 'screen' },
    ],
  },
  laptops: {
    store: 'key_specs',
    keys: [
      { key: 'chip' },
      { key: 'ram', notPublishedByMaker: APPLE_NO_RAM },
      { key: 'storage' },
      { key: 'screen' },
    ],
  },
  smartwatches: {
    store: 'key_specs',
    keys: [{ key: 'screen' }, { key: 'battery' }, { key: 'chip' }],
  },
  earbuds: { store: 'key_specs', keys: [{ key: 'battery' }] },
  refrigerators: {
    store: 'custom_fields',
    keys: [
      { key: 'capacity_liters' },
      { key: 'door_style', aliases: ['fridge_style'] },
      { key: 'inverter' },
    ],
  },
  'washing-machines': {
    store: 'custom_fields',
    keys: [{ key: 'capacity_kg' }, { key: 'drum_type' }, { key: 'inverter' }],
  },
  'air-conditioners': {
    store: 'custom_fields',
    keys: [
      { key: 'hp_rating', aliases: ['capacity_btu', 'btu'] },
      { key: 'inverter' },
      { key: 'two_way', aliases: ['cooling_ways'] },
    ],
  },
  'air-purifiers': {
    store: 'custom_fields',
    keys: [
      { key: 'cadr_m3h' },
      { key: 'room_area_m2', aliases: ['coverage_m2'] },
    ],
  },
  cameras: {
    store: 'custom_fields',
    keys: [{ key: 'sensor_format' }, { key: 'megapixels' }],
  },
  tvs: {
    store: 'custom_fields',
    keys: [
      { key: 'screen_size_inch' },
      { key: 'resolution' },
      { key: 'panel_tech' },
    ],
  },
  monitors: {
    store: 'custom_fields',
    keys: [
      { key: 'size_inch' },
      { key: 'resolution' },
      { key: 'refresh_rate_hz' },
    ],
  },
  cosmetics: {
    store: 'custom_fields',
    keys: [{ key: 'volume_ml_g' }, { key: 'origin_country' }],
  },
  'mother-baby': {
    store: 'custom_fields',
    keys: [{ key: 'weight_or_size' }, { key: 'origin_country' }],
  },
  supplements: {
    store: 'custom_fields',
    keys: [{ key: 'serving_size' }, { key: 'origin_country' }],
  },
};

/** Keys that live in `key_specs` for the audit's own bookkeeping, never a buyer-facing spec. */
const INTERNAL_KEYS: ReadonlySet<string> = new Set(['price_spread_audit']);
export const INTERNAL_KEY_SPEC_KEYS: ReadonlySet<string> = INTERNAL_KEYS;

export const REQUIRED_KEY_SPECS_BY_CATEGORY: Readonly<
  Record<string, RequiredKeySpecRule>
> = REQUIRED_KEY_SPECS;

const isFilled = (v: unknown): boolean => {
  if (v === null || v === undefined) return false;
  if (typeof v === 'string') return v.trim() !== '';
  if (typeof v === 'number') return Number.isFinite(v);
  if (Array.isArray(v)) return v.length > 0;
  return true;
};

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

/**
 * The required keys a master does not carry. A category with no rule has none. A key counts as
 * carried when it, or one of its aliases, holds a non-empty value in the category's store
 * (`false` counts: "no inverter" is a stated fact). A key the maker does not publish for the
 * master's brand is not reported.
 */
export function missingRequiredKeySpecs(input: {
  categorySlug: string;
  brand?: string | null;
  keySpecs?: unknown;
  customFields?: unknown;
}): string[] {
  const rule = Object.hasOwn(REQUIRED_KEY_SPECS_BY_CATEGORY, input.categorySlug)
    ? REQUIRED_KEY_SPECS_BY_CATEGORY[input.categorySlug]
    : undefined;
  if (!rule) return [];
  const source =
    rule.store === 'key_specs' ? input.keySpecs : input.customFields;
  const record = isRecord(source) ? source : {};
  const brand = (input.brand ?? '').trim().toLowerCase();
  const missing: string[] = [];
  for (const spec of rule.keys) {
    const names = [spec.key, ...(spec.aliases ?? [])];
    if (
      names.some((n) => !INTERNAL_KEY_SPEC_KEYS.has(n) && isFilled(record[n]))
    )
      continue;
    if (brand !== '' && spec.notPublishedByMaker?.includes(brand)) continue;
    missing.push(spec.key);
  }
  return missing;
}
