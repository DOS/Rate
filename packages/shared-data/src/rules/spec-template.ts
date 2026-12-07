/**
 * Which spec groups and fields apply to each category (DOS/Rate#1142).
 *
 * The spec schema is one phone-shaped schema for every device, and the AI
 * enricher fills it for earbuds and watches too: earbuds came out with a
 * "1 inch" screen, 1GB RAM and microphones as cameras, and a cellular watch
 * with 5G. rate.vn renders each category with its own template, and the
 * importer drops the fields a category does not have before it writes a
 * master. Plain data and functions only, like the rest of `rules`.
 */

export type SpecGroupKey =
  | 'display'
  | 'hardware'
  | 'camera'
  | 'battery'
  | 'design'
  | 'cellular'
  | 'connectivity'
  | 'multimedia'
  | 'availability'
  | 'regulatory';

export type KeySpecKey =
  'screen' | 'chip' | 'camera' | 'battery' | 'storage' | 'ram';

export interface CategorySpecTemplate {
  /** Groups the category has, in display order. */
  groups: readonly SpecGroupKey[];
  /** Fields of a listed group that the category does not have. */
  hiddenFields: Partial<Record<SpecGroupKey, readonly string[]>>;
  /**
   * Fields the page does not show although a model may really have them, so
   * the importer keeps them: a few watches do carry 5G (RedCap).
   */
  displayHiddenFields: Partial<Record<SpecGroupKey, readonly string[]>>;
  /** `key_specs` entries that apply. */
  keySpecs: readonly KeySpecKey[];
  /** Whether the top-level `ram_gb` / `storage_gb` / `screen_size_inch` apply. */
  ram: boolean;
  storage: boolean;
  screen: boolean;
  /**
   * Whether the page shows 5G. Watches sell as LTE / GPS + Cellular and the
   * enricher flags them 5G wrongly; the stored flag is cleared only for a
   * category without a cellular group.
   */
  has5g: boolean;
}

const UNSAFE_KEYS: ReadonlySet<string> = new Set([
  '__proto__',
  'constructor',
  'prototype',
]);

// Unpaired UTF-16 surrogate halves (rejected by PostgreSQL JSONB/UTF-8).
const LONE_SURROGATE_RE =
  /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;
const LONE_SURROGATE_GLOBAL_RE =
  /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g;

const ARRAY_INDEX_RE = /^(?:0|[1-9]\d*)$/;
const MAX_SLUG_LENGTH = 128;
const MAX_KEY_LENGTH = 128;
const MAX_LIST_ITEMS = 256;
const MAX_RECORD_KEYS = 256;
const MAX_CELLULAR_TEXT_LENGTH = 100_000;

function clipCodePoints(value: string, maxUnits: number): string {
  if (value.length <= maxUnits) return value;
  let out = '';
  for (const ch of value) {
    if (out.length + ch.length > maxUnits) break;
    out += ch;
  }
  return out;
}

function safeIsArray(value: unknown): value is readonly unknown[] {
  try {
    return Array.isArray(value);
  } catch {
    return false;
  }
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== 'object' || safeIsArray(value)) {
    return false;
  }
  let proto: unknown;
  try {
    proto = Object.getPrototypeOf(value);
  } catch {
    return false;
  }
  return proto === Object.prototype || proto === null;
}

function safeHasOwn(record: Record<string, unknown>, key: string): boolean {
  if (UNSAFE_KEYS.has(key)) return false;
  try {
    return Object.hasOwn(record, key);
  } catch {
    return false;
  }
}

function safeOwnKeys(record: Record<string, unknown>): string[] | null {
  try {
    return Object.keys(record);
  } catch {
    return null;
  }
}

function safeGetOwn(
  record: Record<string, unknown>,
  key: string
): { ok: true; present: boolean; value: unknown } | { ok: false } {
  if (UNSAFE_KEYS.has(key))
    return { ok: true, present: false, value: undefined };
  try {
    if (!Object.hasOwn(record, key)) {
      return { ok: true, present: false, value: undefined };
    }
    return { ok: true, present: true, value: record[key] };
  } catch {
    return { ok: false };
  }
}

function setOwnProperty<T extends object>(
  target: T,
  key: PropertyKey,
  value: unknown
): void {
  const desc = Object.create(null) as PropertyDescriptor;
  desc.value = value;
  desc.writable = true;
  desc.enumerable = true;
  desc.configurable = true;
  Object.defineProperty(target, key, desc);
}

function appendItem<T>(list: T[], item: T): void {
  setOwnProperty(list, list.length, item);
}

function isArrayIndexKey(key: string, length: number): boolean {
  if (!ARRAY_INDEX_RE.test(key)) return false;
  const index = Number(key);
  return Number.isSafeInteger(index) && index >= 0 && index < length;
}

function denseOwnStringList(value: unknown): string[] | null {
  if (!safeIsArray(value)) return null;
  let length: number;
  try {
    length = value.length;
  } catch {
    return null;
  }
  if (
    typeof length !== 'number' ||
    !Number.isSafeInteger(length) ||
    length < 0
  ) {
    return null;
  }
  if (length === 0) return [];
  let keys: string[];
  try {
    keys = Object.keys(value);
  } catch {
    return null;
  }
  const result: string[] = [];
  let inspected = 0;
  for (let i = 0; i < keys.length; i += 1) {
    const key = keys[i]!;
    if (!isArrayIndexKey(key, length)) continue;
    if (inspected >= MAX_LIST_ITEMS) break;
    inspected += 1;
    let item: unknown;
    try {
      if (!Object.hasOwn(value, key)) continue;
      item = value[Number(key)];
    } catch {
      return null;
    }
    if (
      typeof item === 'string' &&
      item.length <= MAX_KEY_LENGTH &&
      !UNSAFE_KEYS.has(item) &&
      !LONE_SURROGATE_RE.test(item)
    ) {
      appendItem(result, item);
    }
  }
  return result;
}

function safeClonePlainRecord(
  record: Record<string, unknown>
): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  const keys = safeOwnKeys(record);
  if (keys === null) return out;
  const limit = Math.min(keys.length, MAX_RECORD_KEYS);
  for (let i = 0; i < limit; i += 1) {
    const key = keys[i]!;
    if (UNSAFE_KEYS.has(key)) continue;
    const prop = safeGetOwn(record, key);
    if (!prop.ok || !prop.present) continue;
    setOwnProperty(out, key, prop.value);
  }
  return out;
}

function freezeFieldMap(
  map: Partial<Record<SpecGroupKey, readonly string[]>>
): Partial<Record<SpecGroupKey, readonly string[]>> {
  const frozen: Partial<Record<SpecGroupKey, readonly string[]>> = {};
  for (const key of Object.keys(map) as SpecGroupKey[]) {
    const list = map[key];
    if (list) {
      frozen[key] = Object.freeze([...list]);
    }
  }
  return Object.freeze(frozen);
}

function freezeTemplate(template: CategorySpecTemplate): CategorySpecTemplate {
  return Object.freeze({
    groups: Object.freeze([...template.groups]),
    hiddenFields: freezeFieldMap(template.hiddenFields),
    displayHiddenFields: freezeFieldMap(template.displayHiddenFields),
    keySpecs: Object.freeze([...template.keySpecs]),
    ram: template.ram,
    storage: template.storage,
    screen: template.screen,
    has5g: template.has5g,
  });
}

const ALL_GROUPS: readonly SpecGroupKey[] = Object.freeze([
  'display',
  'hardware',
  'camera',
  'battery',
  'design',
  'cellular',
  'connectivity',
  'multimedia',
  'availability',
  'regulatory',
]);

const ALL_GROUPS_SET: ReadonlySet<string> = new Set(ALL_GROUPS);

const ALL_KEY_SPECS: readonly KeySpecKey[] = Object.freeze([
  'screen',
  'chip',
  'camera',
  'battery',
  'storage',
  'ram',
]);

const ALL_KEY_SPECS_SET: ReadonlySet<string> = new Set(ALL_KEY_SPECS);

const PHONE_TEMPLATE: CategorySpecTemplate = freezeTemplate({
  groups: ALL_GROUPS,
  hiddenFields: {},
  displayHiddenFields: {},
  keySpecs: ALL_KEY_SPECS,
  ram: true,
  storage: true,
  screen: true,
  has5g: true,
});

const NON_HARDWARE_TEMPLATE: CategorySpecTemplate = freezeTemplate({
  groups: ['availability', 'regulatory'],
  hiddenFields: {},
  displayHiddenFields: {},
  keySpecs: [],
  ram: false,
  storage: false,
  screen: false,
  has5g: false,
});

const APPLIANCE_TEMPLATE: CategorySpecTemplate = freezeTemplate({
  groups: ['design', 'connectivity', 'availability', 'regulatory'],
  hiddenFields: {
    design: ['biometrics'],
    connectivity: ['nfc', 'location', 'gps'],
  },
  displayHiddenFields: {},
  keySpecs: [],
  ram: false,
  storage: false,
  screen: false,
  has5g: false,
});

const SPEC_TEMPLATES: Readonly<Record<string, CategorySpecTemplate>> = {
  smartphones: PHONE_TEMPLATE,
  tablets: PHONE_TEMPLATE,
  // Laptops keep the full template: some ship with 5G modems.
  laptops: PHONE_TEMPLATE,
  smartwatches: freezeTemplate({
    groups: [
      'display',
      'hardware',
      'battery',
      'design',
      'cellular',
      'connectivity',
      'multimedia',
      'availability',
      'regulatory',
    ],
    hiddenFields: {},
    displayHiddenFields: {
      hardware: ['gpu', 'storage_expansion'],
      cellular: ['has_5g', 'bands_5g'],
    },
    keySpecs: ['screen', 'chip', 'battery', 'storage', 'ram'],
    ram: true,
    storage: true,
    screen: true,
    has5g: false,
  }),
  earbuds: freezeTemplate({
    groups: [
      'multimedia',
      'battery',
      'connectivity',
      'hardware',
      'design',
      'availability',
      'regulatory',
    ],
    hiddenFields: {
      // The audio chip (Apple H2, BES2700) is the one hardware fact earbuds have.
      hardware: [
        'cpu',
        'gpu',
        'ram_gb',
        'storage_gb',
        'storage_expansion',
        'os',
      ],
      design: ['biometrics'],
      connectivity: ['wlan', 'location', 'nfc'],
      multimedia: ['headphone_jack_35mm'],
    },
    displayHiddenFields: {},
    keySpecs: ['chip', 'battery'],
    ram: false,
    storage: false,
    screen: false,
    has5g: false,
  }),
  tvs: freezeTemplate({
    groups: [
      'display',
      'multimedia',
      'connectivity',
      'hardware',
      'design',
      'availability',
      'regulatory',
    ],
    hiddenFields: {
      display: ['protection'],
      hardware: ['ram_gb', 'storage_gb', 'storage_expansion', 'gpu'],
      connectivity: ['nfc'],
    },
    displayHiddenFields: {},
    keySpecs: ['screen', 'chip'],
    ram: false,
    storage: false,
    screen: true,
    has5g: false,
  }),
  'air-conditioners': APPLIANCE_TEMPLATE,
  refrigerators: APPLIANCE_TEMPLATE,
  'washing-machines': APPLIANCE_TEMPLATE,
  'air-purifiers': APPLIANCE_TEMPLATE,
  'bank-savings': NON_HARDWARE_TEMPLATE,
  'internet-telecom': NON_HARDWARE_TEMPLATE,
  supplements: NON_HARDWARE_TEMPLATE,
  cosmetics: NON_HARDWARE_TEMPLATE,
  'mother-baby': NON_HARDWARE_TEMPLATE,
  restaurants: NON_HARDWARE_TEMPLATE,
  cafes: NON_HARDWARE_TEMPLATE,
  hotels: NON_HARDWARE_TEMPLATE,
  homestays: NON_HARDWARE_TEMPLATE,
  'dental-clinics': NON_HARDWARE_TEMPLATE,
  'gyms-fitness': NON_HARDWARE_TEMPLATE,
  'spas-aesthetics': NON_HARDWARE_TEMPLATE,
  'english-centers': NON_HARDWARE_TEMPLATE,
  'credit-cards': NON_HARDWARE_TEMPLATE,
  monitors: freezeTemplate({
    groups: [
      'display',
      'connectivity',
      'multimedia',
      'design',
      'availability',
      'regulatory',
    ],
    hiddenFields: {
      display: ['protection'],
      design: ['biometrics'],
      connectivity: ['nfc', 'location', 'gps'],
    },
    displayHiddenFields: {},
    keySpecs: ['screen'],
    ram: false,
    storage: false,
    screen: true,
    has5g: false,
  }),
  cameras: freezeTemplate({
    groups: [
      'design',
      'display',
      'battery',
      'connectivity',
      'availability',
      'regulatory',
    ],
    hiddenFields: {
      design: ['biometrics'],
    },
    displayHiddenFields: {},
    keySpecs: [],
    ram: false,
    storage: false,
    screen: false,
    has5g: false,
  }),
  'vps-hosting': NON_HARDWARE_TEMPLATE,
  'real-estate-projects': NON_HARDWARE_TEMPLATE,
  'real-estate-developers': NON_HARDWARE_TEMPLATE,
  'real-estate-contractors': NON_HARDWARE_TEMPLATE,
  'property-management': NON_HARDWARE_TEMPLATE,
  chains: NON_HARDWARE_TEMPLATE,
  banks: NON_HARDWARE_TEMPLATE,
  'bank-branches': NON_HARDWARE_TEMPLATE,
  'hosting-providers': NON_HARDWARE_TEMPLATE,
  'telecom-providers': NON_HARDWARE_TEMPLATE,
  'hospitals-clinics': NON_HARDWARE_TEMPLATE,
  schools: NON_HARDWARE_TEMPLATE,
};
Object.freeze(SPEC_TEMPLATES);

const normalizeSlug = (categorySlug: unknown): string => {
  if (
    typeof categorySlug !== 'string' ||
    categorySlug.length > MAX_SLUG_LENGTH ||
    LONE_SURROGATE_RE.test(categorySlug)
  ) {
    return '';
  }
  const normalized = categorySlug.trim().toLowerCase();
  return UNSAFE_KEYS.has(normalized) ? '' : normalized;
};

/** The template for a category slug; unknown slugs keep the full phone template. */
export function getCategorySpecTemplate(
  categorySlug: string | null | undefined
): CategorySpecTemplate {
  const slug = normalizeSlug(categorySlug);
  if (slug.length === 0 || !Object.hasOwn(SPEC_TEMPLATES, slug)) {
    return PHONE_TEMPLATE;
  }
  return SPEC_TEMPLATES[slug]!;
}

function readHiddenFieldList(
  record: unknown,
  group: string
): { ok: true; fields: string[] } | { ok: false } {
  if (record === undefined || record === null) {
    return { ok: true, fields: [] };
  }
  if (!isPlainRecord(record)) {
    return { ok: false };
  }
  const listProp = safeGetOwn(record, group);
  if (!listProp.ok) return { ok: false };
  if (
    !listProp.present ||
    listProp.value === undefined ||
    listProp.value === null
  ) {
    return { ok: true, fields: [] };
  }
  const list = denseOwnStringList(listProp.value);
  if (list === null) return { ok: false };
  return { ok: true, fields: list };
}

function hiddenInSafe(
  template: Record<string, unknown>,
  group: string,
  forStorage: boolean
): { ok: true; fields: string[] } | { ok: false } {
  const hiddenProp = safeGetOwn(template, 'hiddenFields');
  if (!hiddenProp.ok) return { ok: false };
  const hiddenRes = readHiddenFieldList(hiddenProp.value, group);
  if (!hiddenRes.ok) return { ok: false };

  const out: string[] = [];
  for (let i = 0; i < hiddenRes.fields.length; i += 1) {
    appendItem(out, hiddenRes.fields[i]!);
  }

  if (!forStorage) {
    const displayProp = safeGetOwn(template, 'displayHiddenFields');
    if (!displayProp.ok) return { ok: false };
    const displayRes = readHiddenFieldList(displayProp.value, group);
    if (!displayRes.ok) return { ok: false };
    for (let i = 0; i < displayRes.fields.length; i += 1) {
      appendItem(out, displayRes.fields[i]!);
    }
  }
  return { ok: true, fields: out };
}

/** Whether the page shows a field of a group for the category. */
export function specFieldApplies(
  template: CategorySpecTemplate,
  group: SpecGroupKey,
  field: string
): boolean {
  if (!isPlainRecord(template)) return false;
  if (
    typeof group !== 'string' ||
    group.length === 0 ||
    group.length > MAX_KEY_LENGTH ||
    UNSAFE_KEYS.has(group) ||
    LONE_SURROGATE_RE.test(group)
  ) {
    return false;
  }
  if (
    typeof field !== 'string' ||
    field.length === 0 ||
    field.length > MAX_KEY_LENGTH ||
    UNSAFE_KEYS.has(field) ||
    LONE_SURROGATE_RE.test(field)
  ) {
    return false;
  }
  const groupsProp = safeGetOwn(template, 'groups');
  if (!groupsProp.ok || !groupsProp.present) return false;
  const groups = denseOwnStringList(groupsProp.value);
  if (groups === null || !groups.includes(group)) return false;

  const hidden = hiddenInSafe(template, group, false);
  if (!hidden.ok) return false;
  return !hidden.fields.includes(field);
}

export interface CategoryScopedSpecs {
  specifications?: unknown;
  key_specs?: unknown;
  ram_gb?: number | null;
  storage_gb?: number | null;
  screen_size_inch?: number | null;
  has_5g?: boolean | null;
}

// Free-text cellular fields the enricher writes for a watch, such as
// "LTE / 5G" (DOS/Rate#1166).
const FREE_TEXT_CELLULAR_FIELDS: readonly string[] = Object.freeze([
  'technology',
  'data_speed',
  'sim_type',
]);
const CELLULAR_SPLIT_RE = /[/,|;]/;
const CELLULAR_SEPARATOR_RE = /(?<!\s)\s*[/,|;]\s*/;
const FIVE_G_WORD_RE = /\b5G\b/i;
// Parenthesized group; matched groups containing 5G (e.g. "LTE (5G RedCap)") are stripped via callback.
const PAREN_GROUP_RE = /\([^()]*\)/g;
// "5G" with its qualifiers, also slash-joined ones: "5G SA/NSA/Sub6",
// "5G NR Sub-6", "5G-ready".
const FIVE_G_PHRASE_RE =
  /\b5G\b(?:(?:\s*\/\s*|[\s-]*)(?:NR|SA|NSA|Sub-?6(?:\s*GHz)?|mmWave|RedCap|ready)\b)*/gi;

/** Trim leading whitespace/hyphens and trailing whitespace/open-parens/hyphens in O(n). */
const trimCellularEdges = (value: string): string => {
  let start = 0;
  let end = value.length;
  while (start < end && (value[start] === '-' || /\s/.test(value[start]!))) {
    start++;
  }
  while (
    end > start &&
    (value[end - 1] === '-' ||
      value[end - 1] === '(' ||
      /\s/.test(value[end - 1]!))
  ) {
    end--;
  }
  return value.slice(start, end);
};

/** The text without its 5G parts, or null when nothing else is left. */
const withoutFiveG = (text: string): string | null => {
  const bounded = clipCodePoints(text, MAX_CELLULAR_TEXT_LENGTH);
  const sanitized = bounded.replace(LONE_SURROGATE_GLOBAL_RE, '');
  const stripped = sanitized
    .replace(PAREN_GROUP_RE, (group) =>
      FIVE_G_WORD_RE.test(group) ? '' : group
    )
    .replace(FIVE_G_PHRASE_RE, '');
  const kept = stripped
    .split(CELLULAR_SPLIT_RE)
    .map((part) => trimCellularEdges(part.replace(/\s+/g, ' ')))
    .filter(Boolean);
  if (kept.length === 0) return null;
  const separator = CELLULAR_SEPARATOR_RE.exec(sanitized)?.[0] ?? ' / ';
  return kept.join(separator);
};

const withoutFiveGText = (
  cellular: Record<string, unknown>
): Record<string, unknown> => {
  const out = safeClonePlainRecord(cellular);
  for (let i = 0; i < FREE_TEXT_CELLULAR_FIELDS.length; i += 1) {
    const field = FREE_TEXT_CELLULAR_FIELDS[i]!;
    if (!Object.hasOwn(out, field)) continue;
    const value = out[field];
    if (typeof value !== 'string' || !FIVE_G_WORD_RE.test(value)) continue;
    const cleaned = withoutFiveG(value);
    if (cleaned === null) delete out[field];
    else setOwnProperty(out, field, cleaned);
  }
  return out;
};

function normalizeNumericColumn(
  target: Record<string, unknown>,
  key: string
): void {
  if (!Object.hasOwn(target, key)) return;
  const value = target[key];
  if (typeof value !== 'number') return;
  if (!Number.isFinite(value)) {
    setOwnProperty(target, key, null);
  } else if (Object.is(value, -0)) {
    setOwnProperty(target, key, 0);
  }
}

/**
 * A copy of a product with the spec groups, fields and flat columns its
 * category does not have removed. Fields outside the ten groups (such as
 * `category_slug`) are kept. Values the category has are never changed,
 * except that display mode drops the 5G parts of a free-text network field
 * ("LTE / 5G" becomes "LTE") for a category that hides 5G, so applying it
 * twice gives the same result. It only narrows: removed flat
 * columns become `null` (`has_5g` becomes `false`) and groups lose keys, so
 * callers should type those fields as nullable, as the row types do.
 *
 * `forStorage` (the importer) removes only what the category cannot have and
 * keeps what the page merely hides, such as a watch's real 5G support.
 */
export function applyCategorySpecTemplate<T extends CategoryScopedSpecs>(
  categorySlug: string | null | undefined,
  product: T,
  options?: { forStorage?: boolean } | null
): T {
  if (!isPlainRecord(product)) return product;
  let forStorage = false;
  if (isPlainRecord(options)) {
    const forStorageProp = safeGetOwn(options, 'forStorage');
    if (forStorageProp.ok && forStorageProp.value === true) {
      forStorage = true;
    }
  }
  const template = getCategorySpecTemplate(categorySlug);
  if (template === PHONE_TEMPLATE) return product;
  const out = safeClonePlainRecord(product);

  const specsProp = safeGetOwn(product, 'specifications');
  if (specsProp.ok && specsProp.present && isPlainRecord(specsProp.value)) {
    const rawSpecs = specsProp.value;
    const specs: Record<string, unknown> = {};
    const specKeys = safeOwnKeys(rawSpecs);
    if (specKeys !== null) {
      const specLimit = Math.min(specKeys.length, MAX_RECORD_KEYS);
      for (let i = 0; i < specLimit; i += 1) {
        const group = specKeys[i]!;
        if (UNSAFE_KEYS.has(group)) continue;
        const groupProp = safeGetOwn(rawSpecs, group);
        if (!groupProp.ok || !groupProp.present) continue;
        const value = groupProp.value;
        if (!ALL_GROUPS_SET.has(group)) {
          setOwnProperty(specs, group, value);
          continue;
        }
        if (!template.groups.includes(group as SpecGroupKey)) continue;
        const hiddenRes = hiddenInSafe(
          template as unknown as Record<string, unknown>,
          group,
          forStorage
        );
        const hidden = hiddenRes.ok ? hiddenRes.fields : [];
        if (isPlainRecord(value)) {
          const hiddenSet = hidden.length > 0 ? new Set(hidden) : null;
          const filteredGroup: Record<string, unknown> = {};
          const fieldKeys = safeOwnKeys(value);
          if (fieldKeys !== null) {
            const fieldLimit = Math.min(fieldKeys.length, MAX_RECORD_KEYS);
            for (let j = 0; j < fieldLimit; j += 1) {
              const field = fieldKeys[j]!;
              if (UNSAFE_KEYS.has(field)) continue;
              if (hiddenSet !== null && hiddenSet.has(field)) continue;
              const fieldProp = safeGetOwn(value, field);
              if (!fieldProp.ok || !fieldProp.present) continue;
              setOwnProperty(filteredGroup, field, fieldProp.value);
            }
          }
          setOwnProperty(specs, group, filteredGroup);
        } else {
          setOwnProperty(specs, group, value);
        }
      }
    }
    // The page hides 5G for the category, so it also leaves it out of the
    // free-text network fields.
    const shownCellularProp = safeGetOwn(specs, 'cellular');
    if (
      !forStorage &&
      !template.has5g &&
      shownCellularProp.ok &&
      shownCellularProp.present &&
      isPlainRecord(shownCellularProp.value)
    ) {
      setOwnProperty(
        specs,
        'cellular',
        withoutFiveGText(shownCellularProp.value)
      );
    }
    setOwnProperty(out, 'specifications', specs);
  }

  const keySpecsProp = safeGetOwn(product, 'key_specs');
  if (
    keySpecsProp.ok &&
    keySpecsProp.present &&
    isPlainRecord(keySpecsProp.value)
  ) {
    const rawKeySpecs = keySpecsProp.value;
    const keySpecs: Record<string, unknown> = {};
    const ksKeys = safeOwnKeys(rawKeySpecs);
    if (ksKeys !== null) {
      const ksLimit = Math.min(ksKeys.length, MAX_RECORD_KEYS);
      for (let i = 0; i < ksLimit; i += 1) {
        const key = ksKeys[i]!;
        if (UNSAFE_KEYS.has(key)) continue;
        if (
          ALL_KEY_SPECS_SET.has(key) &&
          !(template.keySpecs as readonly string[]).includes(key)
        ) {
          continue;
        }
        const prop = safeGetOwn(rawKeySpecs, key);
        if (!prop.ok || !prop.present) continue;
        setOwnProperty(keySpecs, key, prop.value);
      }
    }
    setOwnProperty(out, 'key_specs', keySpecs);
  }

  if (safeHasOwn(product, 'ram_gb')) {
    if (!template.ram) {
      setOwnProperty(out, 'ram_gb', null);
    } else {
      normalizeNumericColumn(out, 'ram_gb');
    }
  }
  if (safeHasOwn(product, 'storage_gb')) {
    if (!template.storage) {
      setOwnProperty(out, 'storage_gb', null);
    } else {
      normalizeNumericColumn(out, 'storage_gb');
    }
  }
  if (safeHasOwn(product, 'screen_size_inch')) {
    if (!template.screen) {
      setOwnProperty(out, 'screen_size_inch', null);
    } else {
      normalizeNumericColumn(out, 'screen_size_inch');
    }
  }
  const shows5g = forStorage
    ? template.groups.includes('cellular')
    : template.has5g;
  if (!shows5g && safeHasOwn(product, 'has_5g')) {
    setOwnProperty(out, 'has_5g', false);
  }
  return out as T;
}
