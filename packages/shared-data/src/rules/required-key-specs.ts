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
  /**
   * Model keys that are exempt for this key, each with the reason. For a master whose official
   * page does not give one value: the maker sells that storage variant in several RAM sizes, so
   * any single value would be a guess.
   */
  readonly notStatedForModelKeys?: Readonly<Record<string, string>>;
}

export interface RequiredKeySpecRule {
  readonly store: RequiredKeyStore;
  readonly keys: readonly RequiredKeySpec[];
}

const APPLE_NO_RAM = ['apple'] as const;

/**
 * Phones whose official page sells the stored storage variant in more than one RAM size
 * (checked 2026-12-12 on the maker's Vietnam page; the seed leaves the RAM out on purpose).
 */
const RAM_SOLD_IN_SEVERAL_SIZES: Readonly<Record<string, string>> = {
  'honor:600:256gb': 'honor.com/vn lists 8GB+256GB and 12GB+256GB',
  'honor:x9d:256gb': 'honor.com/vn lists 8GB+256GB and 12GB+256GB',
  'oppo:a7-pro:256gb': 'oppo.com/vn lists 6GB+256GB and 8GB+256GB',
  'samsung:galaxy-a27:128gb':
    'Samsung Vietnam sells SM-A276B in 6GB/128GB and 8GB/128GB',
  'samsung:galaxy-a37:128gb':
    'samsung.com/vn lists 128GB with 6GB and with 8GB',
  'xiaomi:17-pro-max:512gb': 'mi.com sells 12GB+512GB and 16GB+512GB',
  'xiaomi:redmi-note-14:128gb': 'mi.com/vn lists 6GB+128GB and 8GB+128GB',
  'xiaomi:redmi-note-15-pro:256gb': 'mi.com/vn lists 8GB+256GB and 12GB+256GB',
  'xiaomi:redmi-note-15-pro-5g:256gb':
    'mi.com/vn lists 8GB+256GB and 12GB+256GB',
  'xiaomi:redmi-note-17-pro:256gb':
    'mi.com/vn lists 6GB+256GB, 8GB+256GB and 12GB+256GB',
  'xiaomi:redmi-note-17-pro-max:256gb':
    'mi.com/vn lists 8GB+256GB and 12GB+256GB',
};

const WATCH_CHIP_NOT_PUBLISHED: Readonly<Record<string, string>> = {
  'garmin:forerunner-165:unknown':
    'garmin.com and Garmin owner manual state no processor/SoC',
  'garmin:forerunner-165-music:4gb':
    'garmin.com and Garmin owner manual state no processor/SoC',
};

const WIRED_HEADPHONES_NO_BATTERY: Readonly<Record<string, string>> = {
  'sony:mdr-zx310ap:unknown': 'Wired passive headphones with no battery',
};

// The table is a plain const that is exported below: the browser-safety test in
// shared-data.test.ts scans each exported statement of the compiled file for import specifiers,
// and a string literal inside an `export const` initializer would read as one.
const REQUIRED_KEY_SPECS: Record<string, RequiredKeySpecRule> = {
  smartphones: {
    store: 'key_specs',
    keys: [
      { key: 'chip' },
      {
        key: 'ram',
        notPublishedByMaker: APPLE_NO_RAM,
        notStatedForModelKeys: RAM_SOLD_IN_SEVERAL_SIZES,
      },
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
    // Huawei's watch pages state no chip (checked 2026-12-12); Garmin states none on Forerunner 165.
    keys: [
      { key: 'screen' },
      { key: 'battery' },
      {
        key: 'chip',
        notPublishedByMaker: ['huawei'],
        notStatedForModelKeys: WATCH_CHIP_NOT_PUBLISHED,
      },
    ],
  },
  earbuds: {
    store: 'key_specs',
    keys: [
      { key: 'battery', notStatedForModelKeys: WIRED_HEADPHONES_NO_BATTERY },
    ],
  },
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
  modelKey?: string | null;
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
  const modelKey = (input.modelKey ?? '').trim();
  const missing: string[] = [];
  for (const spec of rule.keys) {
    const names = [spec.key, ...(spec.aliases ?? [])];
    if (
      names.some((n) => !INTERNAL_KEY_SPEC_KEYS.has(n) && isFilled(record[n]))
    )
      continue;
    if (brand !== '' && spec.notPublishedByMaker?.includes(brand)) continue;
    if (
      modelKey !== '' &&
      spec.notStatedForModelKeys &&
      Object.hasOwn(spec.notStatedForModelKeys, modelKey)
    ) {
      continue;
    }
    missing.push(spec.key);
  }
  return missing;
}
