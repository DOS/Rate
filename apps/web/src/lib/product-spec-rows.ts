import type { KeySpecs, ProductSpecifications } from '@repo/shared-data';
import {
  specFieldApplies,
  type CategorySpecTemplate,
  type SpecGroupKey,
} from '@repo/shared-data/rules';
import { isVietnamese } from './content-lang';
import {
  localizedSpecValue,
  normalizeStorageExpansion,
  type SpecUiDictionary,
} from './spec-localizer';
import { normalizeRateLocale } from './rate-i18n';
import { localizeDecimalPoints } from './locale-format';

interface ProductSpecRow {
  label: string;
  value: string;
  /** The value's language when it is not the page's (DOS/Rate#1371). */
  lang?: 'en' | 'vi';
}

export interface ProductSpecGroup {
  group: SpecGroupKey;
  rows: ProductSpecRow[];
}

/** The flat columns the spec section falls back to. */
export interface ProductSpecFallbacks {
  screen_size_inch?: number | null;
  ram_gb?: number | null;
  storage_gb?: number | null;
  battery_mah?: number | null;
  has_5g?: boolean | null;
}

const UNSAFE_KEYS: ReadonlySet<string> = new Set([
  '__proto__',
  'constructor',
  'prototype',
]);
const ARRAY_INDEX_RE = /^(?:0|[1-9]\d*)$/;
const LONE_SURROGATE_RE =
  /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g;
const HAS_LONE_SURROGATE_RE =
  /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;
const KNOWN_5G_TRUE: ReadonlySet<string> = new Set(['true', 'yes', 'có']);
const KNOWN_5G_FALSE: ReadonlySet<string> = new Set(['false', 'no', 'không']);
const VALID_SPEC_GROUPS: ReadonlySet<SpecGroupKey> = new Set<SpecGroupKey>([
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
const SPEC_JOIN_SEPARATOR = ' | ';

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

function ownProp(obj: unknown, key: string): unknown {
  if (!isPlainRecord(obj) || UNSAFE_KEYS.has(key)) return undefined;
  try {
    return Object.hasOwn(obj, key) ? obj[key] : undefined;
  } catch {
    return undefined;
  }
}

function ownRecord(obj: unknown, key: string): Record<string, unknown> | null {
  const value = ownProp(obj, key);
  return isPlainRecord(value) ? value : null;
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

function safeArrayLength(arr: readonly unknown[]): number {
  try {
    const len = arr.length;
    return typeof len === 'number' && Number.isSafeInteger(len) && len >= 0
      ? len
      : 0;
  } catch {
    return 0;
  }
}

function readOwnArrayItems(raw: unknown, maxItems = 256): unknown[] {
  const out: unknown[] = [];
  if (!safeIsArray(raw)) return out;
  const length = safeArrayLength(raw);
  if (length === 0) return out;
  let keys: string[];
  try {
    keys = Object.keys(raw);
  } catch {
    return out;
  }
  const cap =
    typeof maxItems === 'number' && Number.isFinite(maxItems) && maxItems > 0
      ? Math.floor(maxItems)
      : 256;
  for (let i = 0; i < keys.length; i += 1) {
    if (out.length >= cap) break;
    const key = keys[i]!;
    if (!isArrayIndexKey(key, length)) continue;
    try {
      if (!Object.hasOwn(raw, key)) continue;
      appendItem(out, raw[Number(key)]);
    } catch {
      // Ignore throwing getters on individual array slots.
    }
  }
  return out;
}

function normalizeZero(value: number): number {
  return Object.is(value, -0) ? 0 : value;
}

function sanitizeLoneSurrogates(value: string): string {
  if (!HAS_LONE_SURROGATE_RE.test(value)) return value;
  return value.replace(LONE_SURROGATE_RE, '');
}

function safeLocale(locale: unknown): string {
  return typeof locale === 'string' ? sanitizeLoneSurrogates(locale) : '';
}

function ownString(obj: unknown, key: string): string {
  const value = ownProp(obj, key);
  return typeof value === 'string' ? sanitizeLoneSurrogates(value) : '';
}

function ownSpecPrimitive(
  obj: unknown,
  key: string
): string | number | boolean | undefined {
  const value = ownProp(obj, key);
  if (typeof value === 'string') return sanitizeLoneSurrogates(value);
  if (typeof value === 'number') {
    return Number.isFinite(value) ? normalizeZero(value) : undefined;
  }
  if (typeof value === 'boolean') return value;
  return undefined;
}

function formatWithUnit(value: unknown, unit: string): string {
  if (typeof value === 'number') {
    if (!Number.isFinite(value) || value <= 0) return '';
    return `${normalizeZero(value)} ${unit}`;
  }
  if (typeof value === 'string') {
    const cleaned = sanitizeLoneSurrogates(value).trim();
    return cleaned ? `${cleaned} ${unit}` : '';
  }
  return '';
}

function formatYesNo(value: unknown, yes: string, no: string): string {
  if (value === true) return yes;
  if (value === false) return no;
  return '';
}

function formatSarPart(prefix: string, value: unknown): string {
  if (typeof value === 'number') {
    if (!Number.isFinite(value) || value <= 0) return '';
    return `${prefix}: ${normalizeZero(value)}`;
  }
  if (typeof value === 'string') {
    const cleaned = sanitizeLoneSurrogates(value);
    return cleaned ? `${prefix}: ${cleaned}` : '';
  }
  return '';
}

function readKnown5g(v: unknown): boolean | null {
  if (typeof v === 'boolean') return v;
  if (typeof v !== 'string' || HAS_LONE_SURROGATE_RE.test(v)) return null;
  const text = v.trim().toLowerCase();
  if (KNOWN_5G_TRUE.has(text)) return true;
  if (KNOWN_5G_FALSE.has(text)) return false;
  return null;
}

function joinNonEmpty(parts: readonly string[], separator: string): string {
  const kept: string[] = [];
  for (let i = 0; i < parts.length; i += 1) {
    const part = parts[i];
    if (part) appendItem(kept, part);
  }
  return kept.join(separator);
}

/** A value the page has nothing to show for: empty or a lone dash. */
export function isEmptySpecValue(value: string | null | undefined): boolean {
  if (typeof value !== 'string') return true;
  const text = sanitizeLoneSurrogates(value).trim();
  return text === '' || text === '-';
}

/**
 * Whether compare shows a row (DOS/Rate#1186): not when no compared product
 * has a value, so "-" stays only where another column has one. With
 * `diffOnly`, rows where every column agrees are left out too.
 */
export function compareRowIsShown(
  values: readonly string[],
  diffOnly: boolean
): boolean {
  if (!safeIsArray(values)) return false;
  if (safeArrayLength(values) === 0) return true;
  const ownValues = readOwnArrayItems(values);
  if (ownValues.length === 0) return false;
  const normalized: string[] = [];
  let hasNonEmpty = false;
  for (let i = 0; i < ownValues.length; i += 1) {
    const raw = ownValues[i];
    const text = typeof raw === 'string' ? sanitizeLoneSurrogates(raw) : '';
    if (!isEmptySpecValue(text)) hasNonEmpty = true;
    appendItem(normalized, text);
  }
  if (!hasNonEmpty) return false;
  if (!diffOnly || normalized.length < 2) return true;
  const distinct = new Set<string>();
  for (let i = 0; i < normalized.length; i += 1) {
    distinct.add(normalized[i]!.trim());
  }
  return distinct.size > 1;
}

/**
 * A stored 5G flag as known true, known false or unknown (null). Older
 * enricher rows may hold "true" / "yes" as text; anything else is unknown
 * (DOS/Rate#1193). The nested spec wins over the flat column.
 */
export function known5g(nested: unknown, flat: unknown): boolean | null {
  return readKnown5g(nested) ?? readKnown5g(flat);
}

const specPartKey = (text: string): string =>
  text
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim();

/** A value's comma clauses; commas inside brackets do not split. */
function splitSpecClauses(text: string): string[] {
  const clauses: string[] = [];
  let depth = 0;
  let start = 0;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (ch === '(' || ch === '[') depth += 1;
    else if (ch === ')' || ch === ']') depth = Math.max(0, depth - 1);
    else if (ch === ',' && depth === 0) {
      const piece = text.slice(start, i).trim();
      if (piece) appendItem(clauses, piece);
      start = i + 1;
    }
  }
  const tail = text.slice(start).trim();
  if (tail) appendItem(clauses, tail);
  return clauses;
}

/**
 * One row built from several stored values (materials and build, video and
 * flash, ...). On a Czech page each value is localized on its
 * own, then a value that repeats another one is shown once, and a value that
 * stays Vietnamese next to one that does not is left out: it is the same
 * thing in the source language, and the page never joins a raw value to its
 * translation with " | " (DOS/Rate#2937). Values that all stay in one
 * language keep the " | " join and that language's mark. Vietnamese and
 * English pages localize the joined text as before.
 */
export function localizeSpecParts(
  parts: ReadonlyArray<string | number | boolean | null | undefined>,
  locale: string
): { value: string; lang?: 'en' | 'vi' } {
  const ownParts = readOwnArrayItems(parts, 64);
  const raws: string[] = [];
  for (let i = 0; i < ownParts.length; i += 1) {
    const p = ownParts[i];
    if (typeof p === 'string') {
      const trimmed = sanitizeLoneSurrogates(p).trim();
      if (trimmed) appendItem(raws, trimmed);
    } else if (typeof p === 'number') {
      if (Number.isFinite(p)) {
        appendItem(raws, String(normalizeZero(p)));
      }
    } else if (p === true) {
      appendItem(raws, 'true');
    }
  }
  if (raws.length === 0) return { value: '' };
  const cleanLocale = safeLocale(locale);
  const page = normalizeRateLocale(cleanLocale);
  if (page !== 'cs' || raws.length === 1) {
    const { text, lang } = localizedSpecValue(
      raws.join(SPEC_JOIN_SEPARATOR),
      cleanLocale
    );
    const cleanText = sanitizeLoneSurrogates(text);
    return lang ? { value: cleanText, lang } : { value: cleanText };
  }
  const localized: Array<{ text: string; lang?: 'en' | 'vi' }> = [];
  let vietnameseCount = 0;
  for (let i = 0; i < raws.length; i += 1) {
    const loc = localizedSpecValue(raws[i], cleanLocale);
    const cleanText = sanitizeLoneSurrogates(loc.text);
    const item = loc.lang
      ? { text: cleanText, lang: loc.lang }
      : { text: cleanText };
    if (isVietnamese(cleanText)) vietnameseCount += 1;
    appendItem(localized, item);
  }
  const candidates: Array<{ text: string; lang?: 'en' | 'vi' }> = [];
  const dropVietnamese =
    vietnameseCount > 0 && vietnameseCount < localized.length;
  for (let i = 0; i < localized.length; i += 1) {
    const item = localized[i]!;
    if (dropVietnamese && isVietnamese(item.text)) continue;
    appendItem(candidates, item);
  }
  const kept: Array<{ text: string; lang?: 'en' | 'vi' }> = [];
  const seen = new Set<string>();
  let text = '';
  let lastClause = '';
  for (let i = 0; i < candidates.length; i += 1) {
    const part = candidates[i]!;
    const clauses = splitSpecClauses(part.text);
    const fresh: string[] = [];
    for (let j = 0; j < clauses.length; j += 1) {
      const clause = clauses[j]!;
      if (!seen.has(specPartKey(clause))) {
        appendItem(fresh, clause);
      }
    }
    if (fresh.length === 0) continue;
    // The later value repeats the earlier one's last clause as its first:
    // "..., Grade 5 Titanium frame" then "Titanium frame grade 5, super
    // strong", so the second continues the first instead of restating it.
    const continues =
      fresh.length < clauses.length &&
      seen.size > 0 &&
      specPartKey(clauses[0] ?? '') === specPartKey(lastClause);
    for (let j = 0; j < fresh.length; j += 1) {
      seen.add(specPartKey(fresh[j]!));
    }
    const piece = fresh.join(', ');
    text = text
      ? `${text}${continues ? ', ' : SPEC_JOIN_SEPARATOR}${piece}`
      : piece;
    lastClause = fresh[fresh.length - 1] ?? '';
    appendItem(kept, part);
  }
  const langs = new Set<string>();
  for (let i = 0; i < kept.length; i += 1) {
    langs.add(kept[i]!.lang ?? '');
  }
  const onlyLang = langs.size === 1 ? (langs.values().next().value ?? '') : '';
  return onlyLang
    ? { value: text, lang: onlyLang as 'en' | 'vi' }
    : { value: text };
}

function collectNonEmptyRows(
  candidates: readonly (ProductSpecRow | false)[]
): ProductSpecRow[] {
  const rows: ProductSpecRow[] = [];
  for (let i = 0; i < candidates.length; i += 1) {
    const row = candidates[i];
    if (row && !isEmptySpecValue(row.value)) {
      appendItem(rows, row);
    }
  }
  return rows;
}

function locSpecRow(
  v: string | number | boolean | null | undefined,
  cleanLocale: string
): Pick<ProductSpecRow, 'value' | 'lang'> {
  const safeVal =
    typeof v === 'string'
      ? sanitizeLoneSurrogates(v)
      : typeof v === 'number'
        ? Number.isFinite(v)
          ? normalizeZero(v)
          : undefined
        : typeof v === 'boolean'
          ? v
          : undefined;
  const { text, lang } = localizedSpecValue(safeVal, cleanLocale);
  const cleanText = sanitizeLoneSurrogates(text);
  return lang ? { value: cleanText, lang } : { value: cleanText };
}

function showsSpecField(
  template: CategorySpecTemplate,
  group: SpecGroupKey,
  field: string
): boolean {
  try {
    return specFieldApplies(template, group, field);
  } catch {
    return false;
  }
}

/**
 * The product page's spec groups in the category's template order, with the
 * rows that have no value left out and a group with no row left out
 * (DOS/Rate#1186). The page used to print those rows as "-".
 */
export function buildProductSpecGroups(input: {
  specs: ProductSpecifications | null | undefined;
  keySpecs: KeySpecs | null | undefined;
  product: ProductSpecFallbacks;
  template: CategorySpecTemplate;
  ui: SpecUiDictionary;
  locale: string;
}): ProductSpecGroup[] {
  if (!isPlainRecord(input)) return [];
  const rawSpecs = ownProp(input, 'specs');
  const rawKeySpecs = ownProp(input, 'keySpecs');
  const rawProduct = ownProp(input, 'product');
  const rawTemplate = ownProp(input, 'template');
  const rawUi = ownProp(input, 'ui');
  const cleanLocale = safeLocale(ownProp(input, 'locale'));

  if (!isPlainRecord(rawTemplate) || !isPlainRecord(rawUi)) return [];
  const fieldsRecord = ownRecord(rawUi, 'fields');
  if (!fieldsRecord) return [];

  const template = rawTemplate as unknown as CategorySpecTemplate;
  const s = isPlainRecord(rawSpecs) ? rawSpecs : null;
  const k = isPlainRecord(rawKeySpecs) ? rawKeySpecs : null;
  const product = isPlainRecord(rawProduct) ? rawProduct : null;

  const uiYes = ownString(rawUi, 'yes');
  const uiNo = ownString(rawUi, 'no');
  const uiSupported = ownString(rawUi, 'supported');
  const uiHas5gYes = ownString(rawUi, 'has5gYes');

  const sDisplay = ownRecord(s, 'display');
  const sHardware = ownRecord(s, 'hardware');
  const sCamera = ownRecord(s, 'camera');
  const sBattery = ownRecord(s, 'battery');
  const sDesign = ownRecord(s, 'design');
  const sCellular = ownRecord(s, 'cellular');
  const sConnectivity = ownRecord(s, 'connectivity');
  const sMultimedia = ownRecord(s, 'multimedia');
  const sAvailability = ownRecord(s, 'availability');
  const sRegulatory = ownRecord(s, 'regulatory');

  const showBands5g = showsSpecField(template, 'cellular', 'bands_5g');
  const batteryCapacity =
    formatWithUnit(ownProp(sBattery, 'capacity_mah'), 'mAh') ||
    formatWithUnit(ownProp(product, 'battery_mah'), 'mAh');
  const storageExpansionRaw = ownString(sHardware, 'storage_expansion');
  const reverseChargingRaw = ownProp(sBattery, 'reverse_charging');

  const groups = new Map<SpecGroupKey, ProductSpecRow[]>();
  groups.set(
    'display',
    collectNonEmptyRows([
      {
        label: ownString(fieldsRecord, 'screenSize'),
        value: localizeDecimalPoints(
          formatWithUnit(ownProp(sDisplay, 'size_inch'), 'inch') ||
            formatWithUnit(ownProp(product, 'screen_size_inch'), 'inch'),
          cleanLocale
        ),
      },
      {
        label: ownString(fieldsRecord, 'panelType'),
        ...locSpecRow(
          ownSpecPrimitive(sDisplay, 'type') || ownSpecPrimitive(k, 'screen'),
          cleanLocale
        ),
      },
      {
        label: ownString(fieldsRecord, 'resolution'),
        ...locSpecRow(ownSpecPrimitive(sDisplay, 'resolution'), cleanLocale),
      },
      {
        label: ownString(fieldsRecord, 'refreshRate'),
        value: formatWithUnit(ownProp(sDisplay, 'refresh_rate_hz'), 'Hz'),
      },
      {
        label: ownString(fieldsRecord, 'ppi'),
        value: formatWithUnit(ownProp(sDisplay, 'ppi'), 'ppi'),
      },
      {
        label: ownString(fieldsRecord, 'protection'),
        ...locSpecRow(ownSpecPrimitive(sDisplay, 'protection'), cleanLocale),
      },
      {
        label: ownString(fieldsRecord, 'displayFeatures'),
        ...locSpecRow(ownSpecPrimitive(sDisplay, 'features'), cleanLocale),
      },
    ])
  );

  groups.set(
    'hardware',
    collectNonEmptyRows([
      {
        label: ownString(fieldsRecord, 'chipset'),
        ...locSpecRow(
          ownSpecPrimitive(sHardware, 'chipset') || ownSpecPrimitive(k, 'chip'),
          cleanLocale
        ),
      },
      showsSpecField(template, 'hardware', 'cpu') && {
        label: ownString(fieldsRecord, 'cpu'),
        ...locSpecRow(ownSpecPrimitive(sHardware, 'cpu'), cleanLocale),
      },
      showsSpecField(template, 'hardware', 'gpu') && {
        label: ownString(fieldsRecord, 'gpu'),
        ...locSpecRow(ownSpecPrimitive(sHardware, 'gpu'), cleanLocale),
      },
      showsSpecField(template, 'hardware', 'ram_gb') && {
        label: ownString(fieldsRecord, 'ram'),
        value:
          formatWithUnit(ownProp(sHardware, 'ram_gb'), 'GB') ||
          formatWithUnit(ownProp(product, 'ram_gb'), 'GB'),
      },
      showsSpecField(template, 'hardware', 'storage_gb') && {
        label: ownString(fieldsRecord, 'storage'),
        value:
          formatWithUnit(ownProp(sHardware, 'storage_gb'), 'GB') ||
          formatWithUnit(ownProp(product, 'storage_gb'), 'GB'),
      },
      showsSpecField(template, 'hardware', 'storage_expansion') && {
        label: ownString(fieldsRecord, 'storageExpansion'),
        ...locSpecRow(
          storageExpansionRaw
            ? normalizeStorageExpansion(storageExpansionRaw)
            : undefined,
          cleanLocale
        ),
      },
      showsSpecField(template, 'hardware', 'os') && {
        label: ownString(fieldsRecord, 'os'),
        ...locSpecRow(ownSpecPrimitive(sHardware, 'os'), cleanLocale),
      },
    ])
  );

  groups.set(
    'camera',
    collectNonEmptyRows([
      {
        label: ownString(fieldsRecord, 'rearSetup'),
        ...locSpecRow(ownSpecPrimitive(sCamera, 'rear_setup'), cleanLocale),
      },
      {
        label: ownString(fieldsRecord, 'mainCamera'),
        ...locSpecRow(
          ownSpecPrimitive(sCamera, 'main_camera') ||
            ownSpecPrimitive(k, 'camera'),
          cleanLocale
        ),
      },
      {
        label: ownString(fieldsRecord, 'secondCamera'),
        ...locSpecRow(ownSpecPrimitive(sCamera, 'second_camera'), cleanLocale),
      },
      {
        label: ownString(fieldsRecord, 'thirdCamera'),
        ...locSpecRow(ownSpecPrimitive(sCamera, 'third_camera'), cleanLocale),
      },
      {
        label: ownString(fieldsRecord, 'fourthCamera'),
        ...locSpecRow(ownSpecPrimitive(sCamera, 'fourth_camera'), cleanLocale),
      },
      {
        label: ownString(fieldsRecord, 'frontCamera'),
        ...locSpecRow(ownSpecPrimitive(sCamera, 'front_camera'), cleanLocale),
      },
      {
        label: ownString(fieldsRecord, 'videoAndFlash'),
        ...localizeSpecParts(
          [
            ownSpecPrimitive(sCamera, 'video_recording'),
            ownSpecPrimitive(sCamera, 'flash'),
          ],
          cleanLocale
        ),
      },
    ])
  );

  groups.set(
    'battery',
    collectNonEmptyRows([
      {
        label: ownString(fieldsRecord, 'batteryCapacity'),
        ...(batteryCapacity
          ? { value: batteryCapacity }
          : locSpecRow(ownSpecPrimitive(k, 'battery'), cleanLocale)),
      },
      {
        label: ownString(fieldsRecord, 'batteryType'),
        ...locSpecRow(ownSpecPrimitive(sBattery, 'type'), cleanLocale),
      },
      {
        label: ownString(fieldsRecord, 'chargingTech'),
        ...locSpecRow(ownSpecPrimitive(sBattery, 'charging'), cleanLocale),
      },
      {
        label: ownString(fieldsRecord, 'fastCharging'),
        value: formatWithUnit(ownProp(sBattery, 'fast_charging_w'), 'W'),
      },
      {
        label: ownString(fieldsRecord, 'reverseCharging'),
        ...(typeof reverseChargingRaw === 'string'
          ? locSpecRow(reverseChargingRaw, cleanLocale)
          : { value: formatYesNo(reverseChargingRaw, uiSupported, uiNo) }),
      },
    ])
  );

  groups.set(
    'design',
    collectNonEmptyRows([
      {
        label: ownString(fieldsRecord, 'dimensions'),
        ...locSpecRow(ownSpecPrimitive(sDesign, 'dimensions'), cleanLocale),
      },
      {
        label: ownString(fieldsRecord, 'weight'),
        value: formatWithUnit(ownProp(sDesign, 'weight_g'), 'g'),
      },
      {
        label: ownString(fieldsRecord, 'materialsAndBuild'),
        ...localizeSpecParts(
          [
            ownSpecPrimitive(sDesign, 'materials'),
            ownSpecPrimitive(sDesign, 'build'),
          ],
          cleanLocale
        ),
      },
      {
        label: ownString(fieldsRecord, 'resistance'),
        ...locSpecRow(ownSpecPrimitive(sDesign, 'resistance'), cleanLocale),
      },
      showsSpecField(template, 'design', 'biometrics') && {
        label: ownString(fieldsRecord, 'biometrics'),
        ...locSpecRow(ownSpecPrimitive(sDesign, 'biometrics'), cleanLocale),
      },
      {
        label: ownString(fieldsRecord, 'physicalKeys'),
        ...locSpecRow(ownSpecPrimitive(sDesign, 'keys'), cleanLocale),
      },
    ])
  );

  groups.set(
    'cellular',
    collectNonEmptyRows([
      // Unknown is empty, not "No" (DOS/Rate#1193).
      showsSpecField(template, 'cellular', 'has_5g') && {
        label: ownString(fieldsRecord, 'support5g'),
        value: formatYesNo(
          known5g(ownProp(sCellular, 'has_5g'), ownProp(product, 'has_5g')),
          uiHas5gYes,
          uiNo
        ),
      },
      {
        label: ownString(fieldsRecord, 'networkTech'),
        ...locSpecRow(ownSpecPrimitive(sCellular, 'technology'), cleanLocale),
      },
      {
        label: ownString(fieldsRecord, 'simType'),
        ...locSpecRow(ownSpecPrimitive(sCellular, 'sim_type'), cleanLocale),
      },
      {
        label: ownString(fieldsRecord, 'dataSpeed'),
        ...locSpecRow(ownSpecPrimitive(sCellular, 'data_speed'), cleanLocale),
      },
      {
        label: showBands5g
          ? ownString(fieldsRecord, 'bands5g4g')
          : ownString(fieldsRecord, 'bands4g'),
        ...localizeSpecParts(
          [
            showBands5g ? ownSpecPrimitive(sCellular, 'bands_5g') : null,
            ownSpecPrimitive(sCellular, 'bands_4g'),
          ],
          cleanLocale
        ),
      },
      {
        label: ownString(fieldsRecord, 'volteVowifi'),
        value: joinNonEmpty(
          [
            ownProp(sCellular, 'volte') ? 'VoLTE' : '',
            ownProp(sCellular, 'vowifi') ? 'VoWiFi' : '',
          ],
          ' + '
        ),
      },
    ])
  );

  groups.set(
    'connectivity',
    collectNonEmptyRows([
      showsSpecField(template, 'connectivity', 'wlan') && {
        label: ownString(fieldsRecord, 'wlan'),
        ...locSpecRow(ownSpecPrimitive(sConnectivity, 'wlan'), cleanLocale),
      },
      {
        label: ownString(fieldsRecord, 'bluetooth'),
        ...locSpecRow(
          ownSpecPrimitive(sConnectivity, 'bluetooth'),
          cleanLocale
        ),
      },
      {
        label: ownString(fieldsRecord, 'usbPort'),
        ...locSpecRow(ownSpecPrimitive(sConnectivity, 'usb'), cleanLocale),
      },
      showsSpecField(template, 'connectivity', 'nfc') && {
        label: ownString(fieldsRecord, 'nfc'),
        value: formatYesNo(ownProp(sConnectivity, 'nfc'), uiYes, uiNo),
      },
      showsSpecField(template, 'connectivity', 'location') && {
        label: ownString(fieldsRecord, 'locationGps'),
        ...locSpecRow(ownSpecPrimitive(sConnectivity, 'location'), cleanLocale),
      },
      {
        label: ownString(fieldsRecord, 'sensorsAndOther'),
        ...localizeSpecParts(
          [
            ownSpecPrimitive(sConnectivity, 'sensors'),
            ownSpecPrimitive(sConnectivity, 'other'),
          ],
          cleanLocale
        ),
      },
    ])
  );

  groups.set(
    'multimedia',
    collectNonEmptyRows([
      {
        label: ownString(fieldsRecord, 'loudspeaker'),
        ...locSpecRow(
          ownSpecPrimitive(sMultimedia, 'loudspeaker'),
          cleanLocale
        ),
      },
      showsSpecField(template, 'multimedia', 'headphone_jack_35mm') && {
        label: ownString(fieldsRecord, 'jack35mm'),
        value: formatYesNo(
          ownProp(sMultimedia, 'headphone_jack_35mm'),
          uiYes,
          uiNo
        ),
      },
      {
        label: ownString(fieldsRecord, 'audioFeatures'),
        ...locSpecRow(
          ownSpecPrimitive(sMultimedia, 'audio_features'),
          cleanLocale
        ),
      },
    ])
  );

  groups.set(
    'availability',
    collectNonEmptyRows([
      {
        label: ownString(fieldsRecord, 'announcedDate'),
        ...locSpecRow(
          ownSpecPrimitive(sAvailability, 'announced'),
          cleanLocale
        ),
      },
      {
        label: ownString(fieldsRecord, 'commercialStatus'),
        ...locSpecRow(ownSpecPrimitive(sAvailability, 'status'), cleanLocale),
      },
      {
        label: ownString(fieldsRecord, 'msrpPrice'),
        ...locSpecRow(
          ownSpecPrimitive(sAvailability, 'prices_msrp'),
          cleanLocale
        ),
      },
    ])
  );

  groups.set(
    'regulatory',
    collectNonEmptyRows([
      {
        label: ownString(fieldsRecord, 'certifications'),
        ...locSpecRow(
          ownSpecPrimitive(sRegulatory, 'certifications'),
          cleanLocale
        ),
      },
      {
        label: ownString(fieldsRecord, 'fccApproval'),
        ...locSpecRow(
          ownSpecPrimitive(sRegulatory, 'fcc_approval'),
          cleanLocale
        ),
      },
      {
        label: ownString(fieldsRecord, 'sarLevel'),
        value: joinNonEmpty(
          [
            formatSarPart(
              ownString(fieldsRecord, 'sarHeadPrefix'),
              ownProp(sRegulatory, 'sar_head')
            ),
            formatSarPart(
              ownString(fieldsRecord, 'sarBodyPrefix'),
              ownProp(sRegulatory, 'sar_body')
            ),
          ],
          ' | '
        ),
      },
    ])
  );

  const templateGroups = readOwnArrayItems(ownProp(rawTemplate, 'groups'), 64);
  const result: ProductSpecGroup[] = [];
  for (let i = 0; i < templateGroups.length; i += 1) {
    const group = templateGroups[i];
    if (
      typeof group !== 'string' ||
      UNSAFE_KEYS.has(group) ||
      !VALID_SPEC_GROUPS.has(group as SpecGroupKey)
    ) {
      continue;
    }
    const rows = groups.get(group as SpecGroupKey);
    if (rows && rows.length > 0) {
      appendItem(result, { group: group as SpecGroupKey, rows });
    }
  }
  return result;
}
