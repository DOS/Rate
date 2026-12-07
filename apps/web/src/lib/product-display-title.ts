import { isVietnamese } from './content-lang';
import {
  sanitizeCustomFields,
  type CustomFields,
} from '@repo/shared-data/rules';
import {
  collapseWhitespace,
  formatNumber,
  formatPlainNumber,
  toFormatLocale,
  type FormatLocale,
} from './locale-format';
import { localizeBankSavingsText } from './bank-savings-locale';
import { trimOuterChars } from './string-trim';

const APPLIANCE_DISPLAY_CATEGORIES = new Set([
  'tvs',
  'air-conditioners',
  'refrigerators',
  'washing-machines',
  'air-purifiers',
]);

const COMPUTING_IMAGING_DISPLAY_CATEGORIES = new Set([
  'laptops',
  'monitors',
  'cameras',
]);

const CONSUMER_ELECTRONICS_DISPLAY_CATEGORIES = new Set([
  'tablets',
  'smartwatches',
  'earbuds',
]);

export const CONSUMABLE_DISPLAY_CATEGORIES = new Set([
  'cosmetics',
  'supplements',
  'mother-baby',
]);

export const SERVICE_DISPLAY_CATEGORIES = new Set([
  'bank-savings',
  'internet-telecom',
  'credit-cards',
  'vps-hosting',
]);

type ApplianceDisplayCategory =
  | 'tvs'
  | 'air-conditioners'
  | 'refrigerators'
  | 'washing-machines'
  | 'air-purifiers';

type ComputingImagingDisplayCategory = 'laptops' | 'monitors' | 'cameras';

type ConsumerElectronicsDisplayCategory =
  'tablets' | 'smartwatches' | 'earbuds';

export type ConsumableDisplayCategory =
  'cosmetics' | 'supplements' | 'mother-baby';

export type ServiceDisplayCategory =
  'bank-savings' | 'internet-telecom' | 'credit-cards' | 'vps-hosting';

export type DisplayTitleCategory =
  | ApplianceDisplayCategory
  | ComputingImagingDisplayCategory
  | ConsumerElectronicsDisplayCategory
  | ConsumableDisplayCategory
  | ServiceDisplayCategory;

const STANDARD_TV_INCH_SIZES = new Set<number>([
  24, 32, 40, 42, 43, 48, 50, 55, 58, 60, 65, 70, 75, 77, 83, 85, 86, 98, 100,
  110, 115,
]);

export interface ProductDisplayTitleInput {
  readonly name?: string | null;
  readonly brand?: string | null;
  readonly model?: string | null;
  readonly slug?: string | null;
  readonly category_id?: string | null;
  readonly category_slug?: string | null;
  readonly screen_size_inch?: number | null;
  readonly ram_gb?: number | null;
  readonly storage_gb?: number | null;
  readonly has_5g?: boolean | null;
  readonly metadata?: Record<string, unknown> | null;
  readonly specifications?: Record<string, unknown> | null;
}

export interface FormatProductDisplayTitleOptions {
  readonly categorySlug?: string | null;
}

export type LocalizedDisplayNames = Readonly<Record<FormatLocale, string>>;

const MAX_TITLE_INPUT_LEN = 1_024;
const MAX_HARDWARE_INPUT_LEN = 65_536;
const MAX_SPEC_TOKEN_LEN = 256;
const MAX_SLUG_INPUT_LEN = 256;
const MAX_BRAND_INPUT_LEN = 256;
const MAX_NUMERIC_STRING_LEN = 64;
const MAX_BOOL_STRING_LEN = 128;

const UNSAFE_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

const LONE_SURROGATE_RE =
  /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g;

function sliceSafeUtf16(raw: string, maxLen: number): string {
  if (raw.length <= maxLen) return raw;
  let end = maxLen;
  const lastCode = raw.charCodeAt(end - 1);
  if (lastCode >= 0xd800 && lastCode <= 0xdbff) {
    end -= 1;
  }
  return raw.slice(0, end);
}

function sanitizeString(raw: string, maxLen = MAX_TITLE_INPUT_LEN): string {
  if (!raw) return '';
  return sliceSafeUtf16(raw, maxLen).replace(LONE_SURROGATE_RE, '');
}

function normalizeZero(value: number): number {
  return value === 0 ? 0 : value;
}

function safeLocale(locale: unknown): FormatLocale {
  return toFormatLocale(
    typeof locale === 'string'
      ? sanitizeString(locale, MAX_SLUG_INPUT_LEN)
      : undefined
  );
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
  try {
    const proto = Object.getPrototypeOf(value);
    return proto === Object.prototype || proto === null;
  } catch {
    return false;
  }
}

function safeGetOwn(obj: Record<string, unknown>, key: string): unknown {
  if (UNSAFE_KEYS.has(key)) return undefined;
  try {
    return Object.hasOwn(obj, key) ? obj[key] : undefined;
  } catch {
    return undefined;
  }
}

const ownProp = safeGetOwn;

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

function readOwnProp(container: unknown, key: string): unknown {
  return isPlainRecord(container) ? safeGetOwn(container, key) : undefined;
}

function readOwnRecord(
  container: unknown,
  key: string
): Record<string, unknown> | undefined {
  const value = readOwnProp(container, key);
  return isPlainRecord(value) ? value : undefined;
}

function readOwnString(
  container: unknown,
  key: string,
  maxLen = MAX_TITLE_INPUT_LEN
): string {
  const value = readOwnProp(container, key);
  return typeof value === 'string' ? sanitizeString(value, maxLen) : '';
}

function lookupOwn<T>(
  table: Readonly<Record<string, T>>,
  key: string
): T | undefined {
  if (UNSAFE_KEYS.has(key)) return undefined;
  try {
    return Object.hasOwn(table, key) ? table[key] : undefined;
  } catch {
    return undefined;
  }
}

const UNIT_SUFFIX_BLACKLIST = new Set([
  'hz',
  'khz',
  'mhz',
  'ghz',
  'gb',
  'mb',
  'tb',
  'kb',
  'db',
  'nit',
  'nits',
  'fps',
  'btu',
  'hp',
  'mah',
  'wh',
  'mm',
  'cm',
  'km',
  'kg',
  'ml',
  'm2',
]);

const PRECEDED_NON_SIZE_WORDS = new Set([
  'series',
  'gen',
  'hdmi',
  'usb',
  'version',
  'ver',
  'v',
  'wifi',
  'bt',
  'android',
  'ios',
  'webos',
  'tizen',
]);

const LB = '(?<![A-Za-z0-9\\p{L}])';
const RB = '(?![A-Za-z0-9\\p{L}])';

const RETAIL_PROMO_PHRASE_PATTERNS: readonly RegExp[] = [
  new RegExp(`${LB}(?:h[aà]ng\\s+)?ch[ií]nh\\s+h[aã]ng${RB}`, 'giu'),
  new RegExp(`${LB}gi[aáả]m\\s+s[oố]c${RB}`, 'giu'),
  new RegExp(`${LB}gi[aá]\\s+s[oố]c${RB}`, 'giu'),
  new RegExp(`${LB}gi[aá]\\s+r[eẻ]${RB}`, 'giu'),
  new RegExp(`${LB}gi[aá]\\s+t[oố]t${RB}`, 'giu'),
  new RegExp(`${LB}khuy[eế]n\\s+m[aã]i${RB}`, 'giu'),
  new RegExp(`${LB}tr[aả]\\s+g[oó]p\\s+0%`, 'giu'),
  new RegExp(`${LB}freeship${RB}`, 'giu'),
  new RegExp(`${LB}nguy[eê]n\\s+seal${RB}`, 'giu'),
  new RegExp(`${LB}full\\s*box${RB}`, 'giu'),
  new RegExp(`${LB}(?:new|m[oớ]i)\\s+100%`, 'giu'),
  new RegExp(`${LB}vn\\/a${RB}`, 'giu'),
  new RegExp(
    `${LB}(?:b[aả]o\\s+h[aà]nh(?:\\s+ch[ií]nh\\s+h[aã]ng)?(?:\\s+\\d+\\s*(?:th[aá]ng|n[aă]m))?|bh\\s+\\d+\\s*(?:th[aá]ng|n[aă]m))${RB}`,
    'giu'
  ),
];

const APPLIANCE_NOISE_PATTERNS: readonly RegExp[] = [
  new RegExp(`${LB}smart${RB}`, 'giu'),
  new RegExp(`${LB}android${RB}`, 'giu'),
  new RegExp(`${LB}google${RB}`, 'giu'),
  new RegExp(`${LB}ai${RB}`, 'giu'),
];

const PROMO_PHRASE_PATTERNS: readonly RegExp[] = [
  ...RETAIL_PROMO_PHRASE_PATTERNS,
  ...APPLIANCE_NOISE_PATTERNS,
];

const CATEGORY_PREFIX_PATTERNS: readonly RegExp[] = [
  new RegExp(`^(?:smart\\s+|android\\s+|google\\s+)?tivi${RB}`, 'iu'),
  new RegExp(`^televize${RB}`, 'iu'),
  new RegExp(`^điều\\s+hòa${RB}`, 'iu'),
  new RegExp(`^dieu\\s+hoa${RB}`, 'iu'),
  new RegExp(`^máy\\s+lạnh${RB}`, 'iu'),
  new RegExp(`^may\\s+lanh${RB}`, 'iu'),
  new RegExp(`^klimatizace${RB}`, 'iu'),
  new RegExp(`^tủ\\s+lạnh${RB}`, 'iu'),
  new RegExp(`^tu\\s+lanh${RB}`, 'iu'),
  new RegExp(`^lednice${RB}`, 'iu'),
  new RegExp(`^máy\\s+giặt${RB}`, 'iu'),
  new RegExp(`^may\\s+giat${RB}`, 'iu'),
  new RegExp(`^pračka${RB}`, 'iu'),
  new RegExp(`^pracka${RB}`, 'iu'),
  new RegExp(`^máy\\s+lọc\\s+không\\s+khí${RB}`, 'iu'),
  new RegExp(`^may\\s+loc\\s+khong\\s+khi${RB}`, 'iu'),
  new RegExp(`^čistička\\s+vzduchu${RB}`, 'iu'),
  new RegExp(`^cisticka\\s+vzduchu${RB}`, 'iu'),
];

const LAPTOP_CATEGORY_PREFIX_PATTERNS: readonly RegExp[] = [
  new RegExp(
    `^(?:gaming\\s+)?(?:laptop|m[aá]y\\s+t[ií]nh\\s+x[aá]ch\\s+tay|notebook)(?:\\s+(?:gaming|v[aă]n\\s+ph[oò]ng|[đd][oồ]\\s+h[oọ]a|m[oỏ]ng\\s+nh[eẹ]))?${RB}`,
    'iu'
  ),
];

const LAPTOP_NOISE_PHRASE_PATTERNS: readonly RegExp[] = [
  new RegExp(`${LB}m[aá]y\\s+t[ií]nh\\s+x[aá]ch\\s+tay${RB}`, 'giu'),
  new RegExp(`${LB}laptop${RB}`, 'giu'),
  new RegExp(`${LB}notebook${RB}`, 'giu'),
];

const MONITOR_CATEGORY_PREFIX_PATTERNS: readonly RegExp[] = [
  new RegExp(
    `^(?:gaming\\s+)?(?:m[aà]n\\s+h[iì]nh(?:\\s+(?:m[aá]y\\s+t[ií]nh|gaming|[đd][oồ]\\s+h[oọ]a|v[aă]n\\s+ph[oò]ng|cong))?|monitor(?:\\s+gaming)?)${RB}`,
    'iu'
  ),
];

const MONITOR_NOISE_PHRASE_PATTERNS: readonly RegExp[] = [
  new RegExp(`${LB}m[aà]n\\s+h[iì]nh\\s+m[aá]y\\s+t[ií]nh${RB}`, 'giu'),
  new RegExp(`${LB}m[aà]n\\s+h[iì]nh${RB}`, 'giu'),
  new RegExp(`^monitor${RB}`, 'giu'),
];

const CAMERA_CATEGORY_PREFIX_PATTERNS: readonly RegExp[] = [
  new RegExp(
    `^(?:m[aá]y\\s+[aả]nh(?:\\s+(?:k[yỹ]\\s+thu[aậ]t\\s+s[oố]|kh[oô]ng\\s+g[uư][oơ]ng\\s+l[aậ]t|mirrorless|dslr|compact|du\\s+l[iị]ch))?|fotoapar[aá]t|digital\\s+camera|mirrorless\\s+camera)${RB}`,
    'iu'
  ),
];

const CAMERA_NOISE_PHRASE_PATTERNS: readonly RegExp[] = [
  new RegExp(`${LB}m[aá]y\\s+[aả]nh${RB}`, 'giu'),
  new RegExp(`${LB}fotoapar[aá]t${RB}`, 'giu'),
];

const TABLET_CATEGORY_PREFIX_PATTERNS: readonly RegExp[] = [
  new RegExp(
    `^(?:m[aá]y\\s+t[ií]nh\\s+b[aả]ng|may\\s+tinh\\s+bang|tablety?)${RB}`,
    'iu'
  ),
];

const TABLET_NOISE_PHRASE_PATTERNS: readonly RegExp[] = [
  new RegExp(`${LB}m[aá]y\\s+t[ií]nh\\s+b[aả]ng${RB}`, 'giu'),
  new RegExp(`${LB}may\\s+tinh\\s+bang${RB}`, 'giu'),
  new RegExp(`${LB}tablety?${RB}`, 'giu'),
];

const WATCH_CATEGORY_PREFIX_PATTERNS: readonly RegExp[] = [
  new RegExp(
    `^(?:[đd][oồ]ng\\s+h[oồ](?:\\s+(?:th[oô]ng\\s+minh|th[eể]\\s+thao|[đd][iị]nh\\s+v[iị]))?|dong\\s+ho(?:\\s+(?:thong\\s+minh|the\\s+thao|dinh\\s+vi))?|smart\\s*watch(?:es)?|chytr[eé]\\s+hodinky|hodinky)${RB}`,
    'iu'
  ),
];

const WATCH_NOISE_PHRASE_PATTERNS: readonly RegExp[] = [
  new RegExp(
    `${LB}(?:[đd][oồ]ng\\s+h[oồ]\\s+(?:th[oô]ng\\s+minh|th[eể]\\s+thao|[đd][iị]nh\\s+v[iị])|dong\\s+ho\\s+(?:thong\\s+minh|the\\s+thao|dinh\\s+vi))${RB}`,
    'giu'
  ),
  new RegExp(`${LB}smart\\s*watch(?:es)?${RB}`, 'giu'),
  new RegExp(`${LB}chytr[eé]\\s+hodinky${RB}`, 'giu'),
];

const EARBUDS_CATEGORY_PREFIX_PATTERNS: readonly RegExp[] = [
  new RegExp(
    `^(?:tai\\s+nghe(?:\\s+(?:bluetooth(?:\\s+v?\\d+(?:\\.\\d+)?)?|kh[oô]ng\\s+d[aâ]y|true\\s+wireless|nh[eé]t\\s+tai|ch[uụ]p\\s+tai|tws)){0,4}|(?:true\\s+wireless|wireless|bluetooth(?:\\s+v?\\d+(?:\\.\\d+)?)?|in[-\\s]*ear|tws)\\s+earbuds|earbuds|bezdr[aá]tov[aá]\\s+sluch[aá]tka|sluch[aá]tka)${RB}`,
    'iu'
  ),
];

const EARBUDS_NOISE_PHRASE_PATTERNS: readonly RegExp[] = [
  new RegExp(
    `${LB}tai\\s+nghe(?:\\s+(?:bluetooth(?:\\s+v?\\d+(?:\\.\\d+)?)?|kh[oô]ng\\s+d[aâ]y|true\\s+wireless|nh[eé]t\\s+tai|ch[uụ]p\\s+tai|tws))*${RB}`,
    'giu'
  ),
  new RegExp(
    `${LB}(?:true\\s+wireless|wireless|bluetooth(?:\\s+v?\\d+(?:\\.\\d+)?)?|in[-\\s]*ear|tws)\\s+earbuds${RB}`,
    'giu'
  ),
  new RegExp(`${LB}bezdr[aá]tov[aá]\\s+sluch[aá]tka${RB}`, 'giu'),
  new RegExp(`${LB}true\\s+wireless${RB}`, 'giu'),
  new RegExp(`${LB}nh[eé]t\\s+tai(?:\\s+kh[oô]ng\\s+d[aâ]y)?${RB}`, 'giu'),
  new RegExp(`${LB}bluetooth(?:\\s+v?\\d+(?:\\.\\d+)?)?${RB}`, 'giu'),
  new RegExp(`${LB}tws${RB}`, 'giu'),
];

const CATEGORY_WORD_PATTERNS: readonly RegExp[] = [
  new RegExp(`${LB}air\\s+conditioner${RB}`, 'giu'),
  new RegExp(`${LB}washing\\s+machine${RB}`, 'giu'),
  new RegExp(`${LB}air\\s+purifier${RB}`, 'giu'),
  new RegExp(`${LB}refrigerator${RB}`, 'giu'),
  new RegExp(`${LB}tv${RB}`, 'giu'),
];

const UNKNOWN_BRAND_RE = /^(?:unknown|n\/a|na|none|null|-+)$/i;

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function normalizeCategorySlug(raw: unknown): string {
  if (typeof raw !== 'string') return '';
  const safe = sanitizeString(raw, MAX_SLUG_INPUT_LEN);
  return trimOuterChars(safe.trim().toLowerCase(), '/').split('/')[0] ?? '';
}

export function isConsumableDisplayCategory(
  categorySlug: unknown
): categorySlug is ConsumableDisplayCategory {
  return CONSUMABLE_DISPLAY_CATEGORIES.has(normalizeCategorySlug(categorySlug));
}

export function isServiceDisplayCategory(
  categorySlug: unknown
): categorySlug is ServiceDisplayCategory {
  return SERVICE_DISPLAY_CATEGORIES.has(normalizeCategorySlug(categorySlug));
}

export function isDisplayTitleCategory(
  categorySlug: unknown
): categorySlug is DisplayTitleCategory {
  const clean = normalizeCategorySlug(categorySlug);
  return (
    APPLIANCE_DISPLAY_CATEGORIES.has(clean) ||
    COMPUTING_IMAGING_DISPLAY_CATEGORIES.has(clean) ||
    CONSUMER_ELECTRONICS_DISPLAY_CATEGORIES.has(clean) ||
    CONSUMABLE_DISPLAY_CATEGORIES.has(clean) ||
    SERVICE_DISPLAY_CATEGORIES.has(clean)
  );
}

function resolveCategorySlugByPredicate<T extends string>(
  product: ProductDisplayTitleInput | null | undefined,
  categorySlugOverride: string | null | undefined,
  predicate: (slug: string) => slug is T
): T | null {
  const specs = readOwnRecord(product, 'specifications');
  const meta = readOwnRecord(product, 'metadata');
  const candidates: unknown[] = [
    categorySlugOverride,
    readOwnProp(product, 'category_slug'),
    specs ? ownProp(specs, 'category_slug') : undefined,
    meta ? ownProp(meta, 'category_slug') : undefined,
  ];
  for (const candidate of candidates) {
    const clean = normalizeCategorySlug(candidate);
    if (clean) {
      return predicate(clean) ? clean : null;
    }
  }
  return null;
}

export function resolveDisplayTitleCategorySlug(
  product: ProductDisplayTitleInput | null | undefined,
  categorySlugOverride?: string | null
): DisplayTitleCategory | null {
  return resolveCategorySlugByPredicate(
    product,
    categorySlugOverride,
    isDisplayTitleCategory
  );
}

/**
 * Infers a standard TV diagonal screen size (in inches) from a TV model code
 * or slug (e.g. `55M77H` -> `55`, `QA65QN70H` -> `65`, `2T-C32BD1X` -> `32`,
 * `UA43DU7000` -> `43`, `KD-75X85L` -> `75`), validated against standard TV
 * sizes to prevent false positives.
 */
export function inferTvInchFromModelCode(
  modelOrSlug: string | null | undefined
): number | null {
  if (typeof modelOrSlug !== 'string') return null;
  const trimmed = sanitizeString(modelOrSlug, MAX_TITLE_INPUT_LEN).trim();
  if (!trimmed) return null;

  // Explicit inch marker like `55"` or `55 inch`
  const explicitMatch =
    /(?<![A-Za-z0-9])(\d{2,3})\s*(?:inch|inches|in|")(?![A-Za-z0-9])/i.exec(
      trimmed
    );
  if (explicitMatch) {
    const num = Number(explicitMatch[1]);
    if (STANDARD_TV_INCH_SIZES.has(num)) return num;
  }

  const tokens = trimmed.split(/[\s/_-]+/).filter(Boolean);

  // Pass 1: SKU token containing an inch size before a model series suffix
  // (e.g. `55M77H`, `QA65QN70H`, `C32BD1X`, `UA43DU7000`, `75X85L`, `OLED55C4`).
  for (const token of tokens) {
    const skuMatch =
      /^(?:[A-Za-z]{1,4})?(\d{2,3})([A-Za-z][A-Za-z0-9]{1,})$/.exec(token);
    if (!skuMatch) continue;
    const num = Number(skuMatch[1]);
    const suffix = (skuMatch[2] ?? '').toLowerCase();
    if (!STANDARD_TV_INCH_SIZES.has(num)) continue;
    if (UNIT_SUFFIX_BLACKLIST.has(suffix)) continue;
    return num;
  }

  // Pass 2: Standalone numeric token in a slug or name (e.g. `lg-oled-55-c4`).
  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i]!;
    if (!/^\d{2,3}$/.test(token)) continue;
    const num = Number(token);
    if (!STANDARD_TV_INCH_SIZES.has(num)) continue;
    const prev = (tokens[i - 1] ?? '').toLowerCase();
    const next = (tokens[i + 1] ?? '').toLowerCase().replace(/^[^a-z0-9]+/, '');
    if (PRECEDED_NON_SIZE_WORDS.has(prev)) continue;
    if (UNIT_SUFFIX_BLACKLIST.has(next)) continue;
    return num;
  }

  return null;
}

function copyCustomFieldsInto(
  target: CustomFields,
  source: CustomFields | undefined
): void {
  if (!source) return;
  let keys: string[];
  try {
    keys = Object.keys(source);
  } catch {
    return;
  }
  for (let i = 0; i < keys.length; i += 1) {
    const key = keys[i]!;
    if (UNSAFE_KEYS.has(key)) continue;
    try {
      if (!Object.hasOwn(source, key)) continue;
      setOwnProperty(target, key, source[key]);
    } catch {
      // Ignore throwing getters on custom field entries.
    }
  }
}

function readMergedCustomFields(
  product: ProductDisplayTitleInput
): CustomFields {
  const merged = Object.create(null) as CustomFields;
  if (!isPlainRecord(product)) return merged;
  const specs = readOwnRecord(product, 'specifications');
  const meta = readOwnRecord(product, 'metadata');
  const specCustom = specs
    ? sanitizeCustomFields(safeGetOwn(specs, 'custom_fields'))
    : undefined;
  const metaCustom = meta
    ? sanitizeCustomFields(safeGetOwn(meta, 'custom_fields'))
    : undefined;
  copyCustomFieldsInto(merged, metaCustom);
  copyCustomFieldsInto(merged, specCustom);
  return merged;
}

function toPositiveFinite(raw: unknown): number | null {
  if (typeof raw === 'number') {
    if (!Number.isFinite(raw) || raw <= 0) return null;
    return normalizeZero(raw);
  }
  if (typeof raw === 'string') {
    const clean = sanitizeString(raw, MAX_NUMERIC_STRING_LEN)
      .trim()
      .replace(',', '.');
    if (!/^\d+(?:\.\d+)?$/.test(clean)) return null;
    const num = Number(clean);
    if (!Number.isFinite(num) || num <= 0) return null;
    return normalizeZero(num);
  }
  return null;
}

function toOptionalBool(raw: unknown): boolean | null {
  if (typeof raw === 'boolean') return raw;
  if (typeof raw === 'string') {
    const norm = sanitizeString(raw, MAX_BOOL_STRING_LEN).trim().toLowerCase();
    if (['true', 'yes', 'có', 'co', 'ano', '1', 'inverter'].includes(norm)) {
      return true;
    }
    if (['false', 'no', 'không', 'khong', 'ne', '0'].includes(norm)) {
      return false;
    }
  }
  return null;
}

function toTwoWayBool(raw: unknown): boolean | null {
  if (typeof raw === 'number') {
    if (!Number.isFinite(raw)) return null;
    if (raw === 2) return true;
    if (raw === 1) return false;
    return null;
  }
  const asBool = toOptionalBool(raw);
  if (asBool !== null) return asBool;
  if (typeof raw === 'string') {
    const norm = sanitizeString(raw, MAX_BOOL_STRING_LEN).trim().toLowerCase();
    if (
      norm === '2' ||
      norm.includes('2 chiều') ||
      norm.includes('2 chieu') ||
      norm.includes('2-way') ||
      norm.includes('2_way') ||
      norm.includes('two_way') ||
      norm.includes('dvoucest')
    ) {
      return true;
    }
    if (
      norm === '1' ||
      norm.includes('1 chiều') ||
      norm.includes('1 chieu') ||
      norm.includes('1-way') ||
      norm.includes('1_way') ||
      norm.includes('one_way') ||
      norm.includes('jednocest')
    ) {
      return false;
    }
  }
  return null;
}

/**
 * Resolves TV screen size in inches from stored `custom_fields.screen_size_inch`,
 * `product.screen_size_inch`, `specifications.display.size_inch`, or the
 * model/name/slug inch code fallback.
 */
export function resolveTvScreenSizeInch(
  product: ProductDisplayTitleInput
): number | null {
  if (!isPlainRecord(product)) return null;
  const custom = readMergedCustomFields(product);
  const display = readOwnRecord(
    readOwnRecord(product, 'specifications'),
    'display'
  );
  const displaySize = display ? ownProp(display, 'size_inch') : undefined;

  for (const raw of [
    ownProp(custom, 'screen_size_inch'),
    readOwnProp(product, 'screen_size_inch'),
    displaySize,
  ]) {
    const parsed = toPositiveFinite(raw);
    if (parsed !== null && parsed >= 10 && parsed <= 200) {
      return Math.round(parsed);
    }
  }

  return (
    inferTvInchFromModelCode(readOwnString(product, 'model')) ??
    inferTvInchFromModelCode(readOwnString(product, 'name')) ??
    inferTvInchFromModelCode(readOwnString(product, 'slug'))
  );
}

function stripPatternList(
  value: string,
  patterns: readonly RegExp[],
  replacement = ' '
): string {
  let out = value;
  for (const re of patterns) {
    out = out.replace(re, replacement);
  }
  return out.replace(/\s+/g, ' ').trim();
}

function stripPromoWords(value: string, includeApplianceNoise = true): string {
  const patterns = includeApplianceNoise
    ? PROMO_PHRASE_PATTERNS
    : RETAIL_PROMO_PHRASE_PATTERNS;
  return stripPatternList(value, patterns, ' ');
}

function cleanSpecToken(raw: unknown): string {
  if (typeof raw !== 'string') return '';
  return stripPromoWords(
    sanitizeString(raw, MAX_SPEC_TOKEN_LEN).replace(/\s+/g, ' ').trim()
  );
}

function normalizeTvResolution(raw: unknown): string {
  const clean = cleanSpecToken(raw);
  if (!clean) return '';
  const lower = clean.toLowerCase();
  if (/\b8k\b|7680\s*[x×]\s*4320|4320p/i.test(lower)) return '8K';
  if (/\b4k\b|3840\s*[x×]\s*2160|2160p/i.test(lower)) return '4K';
  if (/\bfull\s*hd\b|\bfhd\b|1920\s*[x×]\s*1080|1080p/i.test(lower)) {
    return 'Full HD';
  }
  if (/\b2k\b|\bqhd\b|2560\s*[x×]\s*1440|1440p/i.test(lower)) return '2K';
  if (/\bhd\b|1366\s*[x×]\s*768|1280\s*[x×]\s*720|720p/i.test(lower)) {
    return 'HD';
  }
  return clean;
}

function hasTokenBoundary(haystack: string, token: string): boolean {
  const cleanToken = token.normalize('NFC').trim();
  const normHaystack = haystack ? haystack.normalize('NFC') : '';
  if (!cleanToken || !normHaystack) return false;
  const normalizedToken = escapeRegExp(cleanToken).replace(/\s+/g, '\\s+');
  const re = new RegExp(
    `(?<![A-Za-z0-9\\p{L}])${normalizedToken}(?![A-Za-z0-9\\p{L}])`,
    'iu'
  );
  return re.test(normHaystack);
}

function stripLeadingBrand(text: string, brand: string): string {
  const cleanBrand = brand ? brand.normalize('NFC').trim() : '';
  if (!text || !cleanBrand) return text;
  const re = new RegExp(
    `^${escapeRegExp(cleanBrand)}(?=$|[\\s\\-_/.,:])[\\s\\-_/.,:]*`,
    'iu'
  );
  let out = text.normalize('NFC').trim();
  let match: RegExpExecArray | null;
  while ((match = re.exec(out)) !== null) {
    if (!match[0]) break;
    out = out.slice(match[0].length).trimStart();
  }
  return out.trim();
}

function stripCategoryPhrases(text: string): string {
  let out = text.trim();
  for (const re of CATEGORY_PREFIX_PATTERNS) {
    out = out.replace(re, '').trim();
  }
  for (const re of CATEGORY_WORD_PATTERNS) {
    out = out.replace(re, ' ').trim();
  }
  return out.replace(/\s+/g, ' ').trim();
}

function findTrailingUnclosedParenIndex(text: string): number {
  if (!text) return -1;
  let openCount = 0;
  let closeCount = 0;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (ch === '(') openCount++;
    else if (ch === ')') closeCount++;
  }
  if (openCount <= closeCount) return -1;
  const lastOpen = text.lastIndexOf('(');
  const lastClose = text.lastIndexOf(')');
  if (lastOpen <= lastClose || lastOpen <= 0) return -1;
  return lastOpen;
}

function repairUnclosedModelParenthesis(text: string): string {
  const lastOpen = findTrailingUnclosedParenIndex(text);
  if (lastOpen < 0) return text;
  if (!/[A-Za-z0-9-]/.test(text[lastOpen - 1] ?? '')) return text;

  const after = text.slice(lastOpen + 1);
  const codeMatch = /^([A-Za-z0-9-]{1,6})(?=\s|$)/.exec(after);
  if (!codeMatch) return text;
  const suffixLen = codeMatch[1]!.length;
  return `${text.slice(0, lastOpen + 1 + suffixLen)})${after.slice(suffixLen)}`;
}

const TRAILING_MODEL_PUNCT_RE =
  /(?<![\s\-\u2013\u2014|/,.:;])[\s\-\u2013\u2014|/,.:;]+$/g;

function cleanModelRemainder(text: string): string {
  let out = text.replace(/\s+/g, ' ').trim();
  for (let i = 0; i < 8; i++) {
    const next = out
      .replace(/\([-\u2013\u2014|/,.\s]*\)/g, ' ')
      .replace(/\([-\u2013\u2014|/,.\s]+/g, '(')
      .replace(/(?<![-\u2013\u2014|/,.\s])[-\u2013\u2014|/,.\s]+\)/g, ')')
      .replace(/\s+/g, ' ')
      .replace(/ ?\/(?: ?\/)+ ?/g, ' / ')
      .replace(/ ?\|(?: ?\|)+ ?/g, ' | ')
      .replace(/ ?,(?: ?,)+ ?/g, ', ')
      .replace(/, ?[-\u2013\u2014|/] /g, ', ')
      .replace(/ ?[-\u2013\u2014|/] ?,/g, ',')
      .replace(/(^|\s)[-\u2013\u2014](?: [-\u2013\u2014])+(?=\s|$)/g, '$1-')
      .replace(/\s+/g, ' ')
      .trim()
      .replace(/^[\s\-\u2013\u2014|/,.:;+]+/g, '')
      .replace(TRAILING_MODEL_PUNCT_RE, '')
      .replace(/(?:^|\s)[+]+$/g, '')
      .replace(TRAILING_MODEL_PUNCT_RE, '')
      .replace(/\s+/g, ' ')
      .trim();
    if (next === out) break;
    out = next;
  }
  return repairUnclosedModelParenthesis(out);
}

function cleanComputingImagingSegment(
  raw: string,
  brand: string,
  knownSpecTokens: readonly string[],
  prefixPatterns: readonly RegExp[],
  noisePatterns: readonly RegExp[]
): string {
  if (!raw) return '';
  let out = stripPromoWords(raw.normalize('NFC'), false);
  out = stripPatternList(out, prefixPatterns, '');
  out = stripPatternList(out, noisePatterns, ' ');
  out = stripLeadingBrand(out, brand);
  out = stripPatternList(out, prefixPatterns, '');
  out = stripLeadingBrand(out, brand);
  out = stripSpecTokensFromFallback(out, knownSpecTokens);
  out = stripLeadingBrand(out, brand);
  out = stripPatternList(out, prefixPatterns, '');
  out = stripLeadingBrand(out, brand);
  return cleanModelRemainder(out);
}

function resolveComputingImagingModelSegment(
  product: ProductDisplayTitleInput,
  brand: string,
  knownSpecTokens: readonly string[],
  prefixPatterns: readonly RegExp[],
  noisePatterns: readonly RegExp[]
): string {
  const rawName = readOwnString(product, 'name').trim();
  const modelText = readOwnString(product, 'model').trim();
  const rawModel =
    modelText && !UNKNOWN_BRAND_RE.test(modelText) ? modelText : '';

  const nameRemainder = cleanComputingImagingSegment(
    rawName,
    brand,
    knownSpecTokens,
    prefixPatterns,
    noisePatterns
  );
  const modelRemainder = cleanComputingImagingSegment(
    rawModel,
    brand,
    knownSpecTokens,
    prefixPatterns,
    noisePatterns
  );

  if (!nameRemainder) return modelRemainder;
  if (!modelRemainder) return nameRemainder;
  if (hasTokenBoundary(nameRemainder, modelRemainder)) return nameRemainder;
  if (hasTokenBoundary(modelRemainder, nameRemainder)) return modelRemainder;
  return nameRemainder;
}

function resolveBrand(product: ProductDisplayTitleInput): string {
  const raw = readOwnString(product, 'brand')
    .normalize('NFC')
    .replace(/\s+/g, ' ')
    .trim();
  if (!raw || raw.length > 120 || UNKNOWN_BRAND_RE.test(raw)) return '';
  return raw;
}

function stripSpecTokensFromFallback(
  text: string,
  tokensToStrip: readonly string[]
): string {
  let out = text.normalize('NFC');
  const sortedTokens = [...tokensToStrip]
    .map((t) => t.normalize('NFC').trim())
    .filter(Boolean)
    .sort((a, b) => b.length - a.length);
  for (const tok of sortedTokens) {
    const escaped = escapeRegExp(tok).replace(/\s+/g, '\\s+');
    const re = new RegExp(
      `(?<![A-Za-z0-9\\p{L}])${escaped}(?![A-Za-z0-9\\p{L}])`,
      'giu'
    );
    out = out.replace(re, ' ');
  }
  return out.replace(/\s+/g, ' ').trim();
}

function cleanModelSegmentWithFallback(candidate: string): string {
  const trimmed = candidate.trim();
  if (!trimmed) return '';
  return cleanModelRemainder(trimmed) || trimmed;
}

function resolveModelSegment(
  product: ProductDisplayTitleInput,
  brand: string,
  knownSpecTokens: readonly string[]
): string {
  const explicitModel = readOwnString(product, 'model').trim();
  if (explicitModel && !UNKNOWN_BRAND_RE.test(explicitModel)) {
    const withoutBrand = stripLeadingBrand(explicitModel, brand);
    return cleanModelSegmentWithFallback(withoutBrand || explicitModel);
  }

  const rawName = readOwnString(product, 'name').trim();
  if (!rawName) return '';

  let remainder = stripPromoWords(rawName);
  remainder = stripCategoryPhrases(remainder);
  remainder = stripLeadingBrand(remainder, brand);
  // Strip category prefix a second time in case brand came after category
  remainder = stripCategoryPhrases(remainder);
  remainder = stripLeadingBrand(remainder, brand);
  remainder = stripPromoWords(remainder);
  remainder = stripSpecTokensFromFallback(remainder, knownSpecTokens);
  remainder = stripLeadingBrand(remainder, brand);

  if (!remainder) {
    const withoutBrand = stripLeadingBrand(rawName, brand);
    return cleanModelSegmentWithFallback(withoutBrand || rawName);
  }
  return cleanModelSegmentWithFallback(remainder);
}

function normalizeUnderscoreLookupKey(raw: string): string {
  return trimOuterChars(
    raw
      .trim()
      .toLowerCase()
      .normalize('NFKD')
      .replace(/[\u0300-\u036f]/g, '')
      .replace(/đ/g, 'd')
      .replace(/[^a-z0-9]+/g, '_'),
    '_'
  );
}

function resolveDoorStyleLabel(
  rawStyle: unknown,
  locale: FormatLocale
): string {
  if (typeof rawStyle !== 'string') return '';
  const key = normalizeUnderscoreLookupKey(rawStyle);

  const map: Record<string, Record<FormatLocale, string>> = {
    side_by_side: {
      vi: 'Side by Side',
      en: 'Side-by-Side',
      cs: 'Side-by-Side',
    },
    french_door: {
      vi: 'French Door',
      en: 'French Door',
      cs: 'French Door',
    },
    french: {
      vi: 'French Door',
      en: 'French Door',
      cs: 'French Door',
    },
    multidoor: {
      vi: 'Multi Door',
      en: 'Multi-Door',
      cs: 'vícedveřová',
    },
    multi_door: {
      vi: 'Multi Door',
      en: 'Multi-Door',
      cs: 'vícedveřová',
    },
    ngan_da_duoi: {
      vi: 'ngăn đá dưới',
      en: 'Bottom-Freezer',
      cs: 's mrazákem dole',
    },
    bottom_freezer: {
      vi: 'ngăn đá dưới',
      en: 'Bottom-Freezer',
      cs: 's mrazákem dole',
    },
    ngan_da_tren: {
      vi: 'ngăn đá trên',
      en: 'Top-Freezer',
      cs: 's mrazákem nahoře',
    },
    top_freezer: {
      vi: 'ngăn đá trên',
      en: 'Top-Freezer',
      cs: 's mrazákem nahoře',
    },
    mini: {
      vi: 'mini',
      en: 'Mini',
      cs: 'mini',
    },
  };
  return lookupOwn(map, key)?.[locale] ?? '';
}

function resolveWashingStyleLabel(
  custom: CustomFields,
  locale: FormatLocale
): string {
  const rawDrumProp = ownProp(custom, 'drum_type');
  const rawDrum =
    typeof rawDrumProp === 'string'
      ? normalizeUnderscoreLookupKey(rawDrumProp)
      : '';
  const isWasherDryer =
    toOptionalBool(ownProp(custom, 'washer_dryer')) === true ||
    rawDrum === 'washer_dryer';

  if (rawDrum === 'mini') {
    return locale === 'en' ? 'Mini' : 'mini';
  }
  if (isWasherDryer) {
    return locale === 'vi'
      ? 'sấy'
      : locale === 'en'
        ? 'Washer-Dryer'
        : 'se sušičkou';
  }
  if (
    rawDrum === 'front_load' ||
    rawDrum === 'cua_truoc' ||
    rawDrum === 'long_ngang'
  ) {
    return locale === 'vi'
      ? 'cửa trước'
      : locale === 'en'
        ? 'Front-Load'
        : 's předním plněním';
  }
  if (
    rawDrum === 'top_load' ||
    rawDrum === 'cua_tren' ||
    rawDrum === 'long_dung'
  ) {
    return locale === 'vi'
      ? 'cửa trên'
      : locale === 'en'
        ? 'Top-Load'
        : 's horním plněním';
  }
  return '';
}

function pushIfMissing(
  parts: string[],
  token: string,
  checkAgainst: string
): void {
  const clean = token.trim();
  if (!clean) return;
  if (hasTokenBoundary(checkAgainst, clean)) return;
  if (parts.some((existing) => hasTokenBoundary(existing, clean))) return;
  parts.push(clean);
}

function hasTvSizeToken(text: string, sizeInch: number): boolean {
  const re = new RegExp(
    `(?<![A-Za-z0-9])${sizeInch}\\s*(?:inch|inches|in|")(?![A-Za-z0-9])`,
    'i'
  );
  return re.test(text);
}

function hasMeasureToken(
  text: string,
  formattedNum: string,
  unitPattern: string
): boolean {
  const numEsc = escapeRegExp(formattedNum);
  const dotEsc = escapeRegExp(formattedNum.replace(',', '.'));
  const commaEsc = escapeRegExp(formattedNum.replace('.', ','));
  const numGroup = `(?:${numEsc}|${dotEsc}|${commaEsc})`;
  const re = new RegExp(
    `(?<![A-Za-z0-9])${numGroup}\\s*(?:${unitPattern})(?![A-Za-z0-9\\p{L}])`,
    'iu'
  );
  return re.test(text);
}

interface MatchedRule<T> {
  readonly value: T;
  readonly matchedText: string;
}

const TV_PANEL_TECH_RULES: ReadonlyArray<readonly [RegExp, string]> = [
  [/(?<![\p{L}\d])neo[\s-]*qled(?![\p{L}\d])/iu, 'Neo QLED'],
  [/(?<![\p{L}\d])(?:qd[\s-]*)?mini[\s-]*led(?![\p{L}\d])/iu, 'Mini LED'],
  [/(?<![\p{L}\d])qd[\s-]*oled(?![\p{L}\d])/iu, 'QD-OLED'],
  [/(?<![\p{L}\d])micro[\s-]*led(?![\p{L}\d])/iu, 'Micro LED'],
  [/(?<![\p{L}\d])oled(?![\p{L}\d])/iu, 'OLED'],
  [/(?<![\p{L}\d])qled(?![\p{L}\d])/iu, 'QLED'],
  [/(?<![\p{L}\d])qned(?![\p{L}\d])/iu, 'QNED'],
  [/(?<![\p{L}\d])nano[\s-]*cell(?![\p{L}\d])/iu, 'NanoCell'],
  [/(?<![\p{L}\d])crystal[\s-]*uhd(?![\p{L}\d])/iu, 'Crystal UHD'],
  [/(?<![\p{L}\d])uled(?![\p{L}\d])/iu, 'ULED'],
  [/(?<![\p{L}\d])led(?![\p{L}\d])/iu, 'LED'],
];

const TV_RESOLUTION_RULES: ReadonlyArray<readonly [RegExp, string]> = [
  [/(?<![\p{L}\d])(?:8k|7680\s*[x×]\s*4320|4320p)(?![\p{L}\d])/iu, '8K'],
  [
    /(?<![\p{L}\d])(?:4k|ultra[\s-]*hd|(?<!crystal\s)uhd|3840\s*[x×]\s*2160|2160p)(?![\p{L}\d])/iu,
    '4K',
  ],
  [
    /(?<![\p{L}\d])(?:full[\s-]*hd|fhd|1920\s*[x×]\s*1080|1080p)(?![\p{L}\d])/iu,
    'Full HD',
  ],
  [/(?<![\p{L}\d])(?:2k|qhd|2560\s*[x×]\s*1440|1440p)(?![\p{L}\d])/iu, '2K'],
  [
    /(?<![\p{L}\d])(?:hd|1366\s*[x×]\s*768|1280\s*[x×]\s*720|720p)(?![\p{L}\d])/iu,
    'HD',
  ],
];

const TV_RESOLUTION_SYNONYMS: Record<string, readonly string[]> = {
  '8K': ['8K', '4320p'],
  '4K': ['4K', 'UHD', 'Ultra HD', '2160p'],
  'Full HD': ['Full HD', 'FHD', '1080p'],
  '2K': ['2K', 'QHD', '1440p'],
  HD: ['HD', '720p'],
};

const INVERTER_NEGATIVE_RE =
  /(?<![\p{L}\d])(?:non[\s-]*(?:inverter|bi[eế]n\s*t[aầ]n)|kh[oô]ng\s+(?:c[oó]\s+|d[uù]ng\s+|trang\s+b[iị]\s+)?(?:inverter|bi[eế]n\s*t[aầ]n))(?![\p{L}\d])/iu;
const INVERTER_POSITIVE_RE =
  /(?<![\p{L}\d])(?:inverter|bi[eế]n\s*t[aầ]n)(?![\p{L}\d])/iu;

const AC_TWO_WAY_NEGATIVE_RE =
  /(?<![\p{L}\d])(?:(?:1|m[oộ]t)[\s-]*(?:chi[eề]u|way)|one[\s-]*way|jednocestn[aá])(?![\p{L}\d])/iu;
const AC_TWO_WAY_POSITIVE_RE =
  /(?<![\p{L}\d])(?:(?:2|hai)[\s-]*(?:chi[eề]u|way)|two[\s-]*way|dvoucestn[aá])(?![\p{L}\d])/iu;

const FRIDGE_STYLE_RULES: ReadonlyArray<readonly [RegExp, string]> = [
  [/(?<![\p{L}\d])side[\s-]*by[\s-]*side(?![\p{L}\d])/iu, 'side_by_side'],
  [/(?<![\p{L}\d])french[\s-]*door(?![\p{L}\d])/iu, 'french_door'],
  [
    /(?<![\p{L}\d])(?:multi[\s-]*door|multidoor|nhi[eề]u\s+c[uử]a|v[ií]cedve[rř]ov[aá])(?![\p{L}\d])/iu,
    'multi_door',
  ],
  [
    /(?<![\p{L}\d])(?:bottom[\s-]*freezer|ng[aă]n\s*[đd][aá]\s*d[uư][oớ]i|s\s+mraz[aá]kem\s+dole)(?![\p{L}\d])/iu,
    'bottom_freezer',
  ],
  [
    /(?<![\p{L}\d])(?:top[\s-]*freezer|ng[aă]n\s*[đd][aá]\s*tr[eê]n|s\s+mraz[aá]kem\s+naho[rř]e)(?![\p{L}\d])/iu,
    'top_freezer',
  ],
  [/(?<![\p{L}\d])mini(?![\p{L}\d])/iu, 'mini'],
];

const WASHER_STYLE_RULES: ReadonlyArray<readonly [RegExp, string]> = [
  [
    /(?<![\p{L}\d])(?:m[aá]y\s+gi[aặ]t\s+s[aấ]y|gi[aặ]t\s+s[aấ]y|washer[\s-]*dryer|se\s+su[sš]i[cč]kou)(?![\p{L}\d])/iu,
    'washer_dryer',
  ],
  [/(?<![\p{L}\d])mini(?![\p{L}\d])/iu, 'mini'],
  [
    /(?<![\p{L}\d])(?:c[uử]a\s+tr[uư][oớ]c|l[oồ]ng\s+ngang|front[\s-]*load|s\s+p[rř]edn[ií]m\s+pln[eě]n[ií]m)(?![\p{L}\d])/iu,
    'front_load',
  ],
  [
    /(?<![\p{L}\d])(?:c[uử]a\s+tr[eê]n|l[oồ]ng\s+[đd][uứ]ng|top[\s-]*load|s\s+horn[ií]m\s+pln[eě]n[ií]m)(?![\p{L}\d])/iu,
    'top_load',
  ],
];

function cleanNameForDescriptors(
  product: ProductDisplayTitleInput,
  includeApplianceNoise = true
): string {
  const raw = readOwnString(product, 'name').trim();
  if (!raw) return '';
  return stripPromoWords(
    raw.normalize('NFC').replace(/\s+/g, ' ').trim(),
    includeApplianceNoise
  );
}

function matchFirstRule<T>(
  text: string,
  rules: ReadonlyArray<readonly [RegExp, T]>
): MatchedRule<T> | null {
  if (!text) return null;
  for (const [pattern, value] of rules) {
    const match = pattern.exec(text);
    if (match) {
      return { value, matchedText: match[0] };
    }
  }
  return null;
}

function extractNumberMeasure(
  text: string,
  pattern: RegExp,
  min: number,
  max: number
): MatchedRule<number> | null {
  if (!text) return null;
  const globalFlags = pattern.flags.includes('g')
    ? pattern.flags
    : `${pattern.flags}g`;
  const globalRe = new RegExp(pattern.source, globalFlags);
  let match: RegExpExecArray | null;
  while ((match = globalRe.exec(text)) !== null) {
    const raw = match[1];
    if (!raw) continue;
    const num = Number.parseFloat(raw.replace(',', '.'));
    if (Number.isFinite(num) && num >= min && num <= max) {
      return { value: num, matchedText: match[0] };
    }
  }
  return null;
}

function extractBtuMeasure(text: string): MatchedRule<number> | null {
  if (!text) return null;
  const match =
    /(?<![\p{L}\d])(\d{1,3}(?:[.,\s\u00a0]\d{3})+|\d{4,6})\s*btu(?:\/h)?(?![\p{L}\d-])/iu.exec(
      text
    );
  const raw = match?.[1];
  if (!match || !raw) return null;
  const num = Number.parseInt(raw.replace(/[.,\s\u00a0]/g, ''), 10);
  if (!Number.isFinite(num) || num < 3000 || num > 100000) return null;
  return { value: num, matchedText: match[0] };
}

function resolveInverterWithFallback(
  custom: CustomFields,
  cleanName: string
): boolean {
  const explicit = toOptionalBool(ownProp(custom, 'inverter'));
  if (explicit !== null) return explicit;
  if (!cleanName || INVERTER_NEGATIVE_RE.test(cleanName)) return false;
  return INVERTER_POSITIVE_RE.test(cleanName);
}

/**
 * Infers TV panel technology from a TV model code, name, or slug when explicit
 * specifications and word-boundary panel tokens are absent.
 */
export function inferTvPanelTechFromModelCode(
  code: string | null | undefined,
  brand: string
): string {
  if (typeof code !== 'string') return '';
  const trimmed = sanitizeString(code, MAX_TITLE_INPUT_LEN).trim();
  if (!trimmed) return '';

  if (/(?:^|[^A-Z])(?:\d{2,3})?QNED\d/i.test(trimmed)) return 'QNED';
  if (/(?:^|[^A-Z])OLED\d{2,3}[A-Z]/i.test(trimmed)) return 'OLED';
  if (/(?:^|[^A-Z])\d{2,3}NANO\d/i.test(trimmed)) return 'NanoCell';

  const cleanBrand =
    typeof brand === 'string'
      ? sanitizeString(brand, MAX_BRAND_INPUT_LEN).trim()
      : '';
  const prefixMatch = /^Q[AN](\d{2,3})/i.exec(trimmed);
  const isSamsungOrQaQn =
    /^samsung$/i.test(cleanBrand) ||
    Boolean(
      (!cleanBrand || UNKNOWN_BRAND_RE.test(cleanBrand)) &&
      prefixMatch &&
      STANDARD_TV_INCH_SIZES.has(Number(prefixMatch[1]))
    );

  if (isSamsungOrQaQn) {
    const neoMatch = /\bQ[AN](\d{2,3})QN\d/i.exec(trimmed);
    if (neoMatch && STANDARD_TV_INCH_SIZES.has(Number(neoMatch[1]))) {
      return 'Neo QLED';
    }
    const oledMatch = /\bQA(\d{2,3})S\d{2}/i.exec(trimmed);
    if (oledMatch && STANDARD_TV_INCH_SIZES.has(Number(oledMatch[1]))) {
      return 'OLED';
    }
    const qledMatch = /\bQA(\d{2,3})Q\d/i.exec(trimmed);
    if (qledMatch && STANDARD_TV_INCH_SIZES.has(Number(qledMatch[1]))) {
      return 'QLED';
    }
  }

  return '';
}

function formatTvTitle(
  product: ProductDisplayTitleInput,
  locale: FormatLocale,
  brand: string,
  custom: CustomFields
): string {
  const cleanName = cleanNameForDescriptors(product);
  const explicitPanelTech = cleanSpecToken(ownProp(custom, 'panel_tech'));
  const panelNameMatch = matchFirstRule(cleanName, TV_PANEL_TECH_RULES);
  const inferredPanelTech =
    !explicitPanelTech && !panelNameMatch
      ? ([
          readOwnString(product, 'model'),
          readOwnString(product, 'name'),
          readOwnString(product, 'slug'),
        ]
          .map((code) => inferTvPanelTechFromModelCode(code, brand))
          .find(Boolean) ?? '')
      : '';
  const panelTech =
    explicitPanelTech || panelNameMatch?.value || inferredPanelTech;

  const display = readOwnRecord(
    readOwnRecord(product, 'specifications'),
    'display'
  );
  const displayRes = display ? ownProp(display, 'resolution') : undefined;
  const explicitResolution = normalizeTvResolution(
    ownProp(custom, 'resolution') ?? displayRes
  );
  const resolutionNameMatch = matchFirstRule(cleanName, TV_RESOLUTION_RULES);
  const resolution = explicitResolution || resolutionNameMatch?.value || '';

  const sizeInch = resolveTvScreenSizeInch(product);
  const sizeToken =
    sizeInch !== null
      ? locale === 'vi'
        ? `${sizeInch} inch`
        : `${sizeInch}"`
      : '';

  const knownTokens = [
    panelTech,
    panelNameMatch?.value ?? '',
    panelNameMatch?.matchedText ?? '',
    resolution,
    resolutionNameMatch?.value ?? '',
    resolutionNameMatch?.matchedText ?? '',
    ...(lookupOwn(TV_RESOLUTION_SYNONYMS, resolution) ?? []),
    ...(sizeInch !== null
      ? [
          `${sizeInch} inch`,
          `${sizeInch} inches`,
          `${sizeInch} in`,
          `${sizeInch}inch`,
          `${sizeInch}"`,
        ]
      : []),
  ].filter(Boolean);
  const model = resolveModelSegment(product, brand, knownTokens);

  const parts: string[] = [];
  if (locale === 'vi') {
    parts.push('Tivi');
  } else if (locale === 'cs') {
    parts.push('Televize');
  }
  if (brand) parts.push(brand);
  if (panelTech) pushIfMissing(parts, panelTech, model);
  if (resolution) pushIfMissing(parts, resolution, model);
  if (sizeInch !== null && sizeToken && !hasTvSizeToken(model, sizeInch)) {
    parts.push(sizeToken);
  }
  if (locale === 'en') {
    parts.push('TV');
  }
  if (model && model.toLowerCase() !== brand.toLowerCase()) {
    parts.push(model);
  }
  return collapseWhitespace(parts.join(' '), locale).trim();
}

function formatAirConditionerTitle(
  product: ProductDisplayTitleInput,
  locale: FormatLocale,
  brand: string,
  custom: CustomFields
): string {
  const cleanName = cleanNameForDescriptors(product);
  const isInverter = resolveInverterWithFallback(custom, cleanName);
  const explicitTwoWay = toTwoWayBool(
    ownProp(custom, 'cooling_ways') ?? ownProp(custom, 'two_way')
  );
  const twoWayMatch =
    explicitTwoWay === null &&
    cleanName &&
    !AC_TWO_WAY_NEGATIVE_RE.test(cleanName)
      ? cleanName.match(AC_TWO_WAY_POSITIVE_RE)
      : null;
  const isTwoWay =
    explicitTwoWay !== null ? explicitTwoWay === true : twoWayMatch !== null;

  const explicitHp = toPositiveFinite(ownProp(custom, 'hp_rating'));
  const explicitBtu = toPositiveFinite(
    ownProp(custom, 'btu') ?? ownProp(custom, 'capacity_btu')
  );
  const hpFallback =
    explicitHp === null && explicitBtu === null
      ? extractNumberMeasure(
          cleanName,
          /(?<![\p{L}\d])(\d+(?:[.,]\d+)?)\s*(?:hp|ng[uự]a)(?![\p{L}\d-])/iu,
          0.5,
          10
        )
      : null;
  const btuFallback =
    explicitHp === null && explicitBtu === null && hpFallback === null
      ? extractBtuMeasure(cleanName)
      : null;
  const hp = explicitHp ?? hpFallback?.value ?? null;
  const btu = hp === null ? (explicitBtu ?? btuFallback?.value ?? null) : null;

  const inverterToken = isInverter ? 'Inverter' : '';
  const waysToken = isTwoWay
    ? locale === 'vi'
      ? '2 chiều'
      : locale === 'en'
        ? '2-way'
        : 'dvoucestná'
    : '';
  const hpFormatted = hp !== null ? formatPlainNumber(hp, locale) : '';
  const btuRounded = btu !== null ? Math.round(btu) : null;
  const btuRaw = btuRounded !== null ? String(btuRounded) : '';
  const btuFormatted =
    btuRounded !== null
      ? locale === 'en'
        ? btuRounded.toLocaleString('en-US')
        : formatNumber(btuRounded, locale)
      : '';
  const capacityToken = hpFormatted
    ? `${hpFormatted} HP`
    : btuFormatted
      ? `${btuFormatted} BTU`
      : '';

  const knownTokens = [
    inverterToken,
    '2 chiều',
    '2-way',
    'dvoucestná',
    twoWayMatch?.[0] ?? '',
    hpFallback?.matchedText ?? '',
    btuFallback?.matchedText ?? '',
    ...(hp !== null
      ? [
          `${formatPlainNumber(hp, 'vi')} HP`,
          `${formatPlainNumber(hp, 'vi')}HP`,
          `${formatPlainNumber(hp, 'cs')} HP`,
        ]
      : []),
    ...(btuRounded !== null
      ? [
          `${btuRaw} BTU`,
          `${btuRaw}BTU`,
          `${formatNumber(btuRounded, 'vi')} BTU`,
          `${formatNumber(btuRounded, 'en')} BTU`,
          `${formatNumber(btuRounded, 'cs')} BTU`,
        ]
      : []),
  ].filter(Boolean);
  const model = resolveModelSegment(product, brand, knownTokens);

  const parts: string[] = [];
  if (locale === 'vi') {
    parts.push('Điều hòa');
  } else if (locale === 'cs') {
    parts.push('Klimatizace');
  }
  if (brand) parts.push(brand);
  if (inverterToken) pushIfMissing(parts, inverterToken, model);
  if (waysToken) pushIfMissing(parts, waysToken, model);
  if (capacityToken) {
    const alreadyHasCapacity =
      (hpFormatted && hasMeasureToken(model, hpFormatted, 'hp')) ||
      (btuFormatted &&
        (hasMeasureToken(model, btuFormatted, 'btu') ||
          (btuRaw !== '' && hasMeasureToken(model, btuRaw, 'btu'))));
    if (!alreadyHasCapacity) {
      parts.push(capacityToken);
    }
  }
  if (locale === 'en') {
    parts.push('Air Conditioner');
  }
  if (model && model.toLowerCase() !== brand.toLowerCase()) {
    parts.push(model);
  }
  return collapseWhitespace(parts.join(' '), locale).trim();
}

function formatRefrigeratorTitle(
  product: ProductDisplayTitleInput,
  locale: FormatLocale,
  brand: string,
  custom: CustomFields
): string {
  const cleanName = cleanNameForDescriptors(product);
  const isInverter = resolveInverterWithFallback(custom, cleanName);
  const explicitLiters = toPositiveFinite(ownProp(custom, 'capacity_liters'));
  const litersFallback =
    explicitLiters === null
      ? extractNumberMeasure(
          cleanName,
          /(?<![\p{L}\d])(\d{2,4}(?:[.,]\d+)?)\s*(?:l[ií]t|liters?|litres?|lit|l)(?![\p{L}\d-])/iu,
          20,
          1500
        )
      : null;
  const liters = explicitLiters ?? litersFallback?.value ?? null;
  const litersNum = liters !== null ? formatPlainNumber(liters, locale) : '';
  const litersToken = litersNum
    ? locale === 'vi'
      ? `${litersNum} lít`
      : locale === 'en'
        ? `${litersNum}L`
        : `${litersNum} l`
    : '';
  const explicitRawStyle =
    ownProp(custom, 'fridge_style') ?? ownProp(custom, 'door_style');
  const explicitStyleToken = resolveDoorStyleLabel(explicitRawStyle, locale);
  const styleFallback = !explicitStyleToken
    ? matchFirstRule(cleanName, FRIDGE_STYLE_RULES)
    : null;
  const rawStyle = explicitStyleToken ? explicitRawStyle : styleFallback?.value;
  const styleToken =
    explicitStyleToken || resolveDoorStyleLabel(rawStyle, locale);

  const knownTokens = [
    isInverter ? 'Inverter' : '',
    litersFallback?.matchedText ?? '',
    styleFallback?.matchedText ?? '',
    ...(liters !== null
      ? [
          `${formatPlainNumber(liters, 'vi')} lít`,
          `${formatPlainNumber(liters, 'en')}L`,
          `${formatPlainNumber(liters, 'en')} L`,
          `${formatPlainNumber(liters, 'cs')} l`,
        ]
      : []),
    resolveDoorStyleLabel(rawStyle, 'vi'),
    resolveDoorStyleLabel(rawStyle, 'en'),
    resolveDoorStyleLabel(rawStyle, 'cs'),
  ].filter(Boolean);
  const model = resolveModelSegment(product, brand, knownTokens);

  const parts: string[] = [];
  if (locale === 'vi') {
    parts.push('Tủ lạnh');
  } else if (locale === 'cs') {
    parts.push('Lednice');
  }
  if (brand) parts.push(brand);
  if (isInverter) pushIfMissing(parts, 'Inverter', model);
  if (litersToken && !hasMeasureToken(model, litersNum, 'l|lít|lit')) {
    parts.push(litersToken);
  }
  if (styleToken) pushIfMissing(parts, styleToken, model);
  if (locale === 'en') {
    parts.push('Refrigerator');
  }
  if (model && model.toLowerCase() !== brand.toLowerCase()) {
    parts.push(model);
  }
  return collapseWhitespace(parts.join(' '), locale).trim();
}

function formatWashingMachineTitle(
  product: ProductDisplayTitleInput,
  locale: FormatLocale,
  brand: string,
  custom: CustomFields
): string {
  const cleanName = cleanNameForDescriptors(product);
  const isInverter = resolveInverterWithFallback(custom, cleanName);
  const explicitKg = toPositiveFinite(ownProp(custom, 'capacity_kg'));
  const kgFallback =
    explicitKg === null
      ? extractNumberMeasure(
          cleanName,
          /(?<![\p{L}\d])(\d{1,2}(?:[.,]\d+)?)\s*(?:\/\s*\d{1,2}(?:[.,]\d+)?\s*)?kg(?![\p{L}\d-])/iu,
          1,
          30
        )
      : null;
  const kg = explicitKg ?? kgFallback?.value ?? null;
  const kgNum = kg !== null ? formatPlainNumber(kg, locale) : '';
  const kgToken = kgNum ? `${kgNum} kg` : '';
  const explicitStyleToken = resolveWashingStyleLabel(custom, locale);
  const styleFallback = !explicitStyleToken
    ? matchFirstRule(cleanName, WASHER_STYLE_RULES)
    : null;
  const effectiveCustom: CustomFields = styleFallback
    ? { ...custom, drum_type: styleFallback.value }
    : custom;
  const styleToken =
    explicitStyleToken || resolveWashingStyleLabel(effectiveCustom, locale);

  const knownTokens = [
    isInverter ? 'Inverter' : '',
    kgFallback?.matchedText ?? '',
    styleFallback?.matchedText ?? '',
    ...(kg !== null
      ? [
          `${formatPlainNumber(kg, 'vi')} kg`,
          `${formatPlainNumber(kg, 'vi')}kg`,
          `${formatPlainNumber(kg, 'cs')} kg`,
        ]
      : []),
    resolveWashingStyleLabel(effectiveCustom, 'vi'),
    resolveWashingStyleLabel(effectiveCustom, 'en'),
    resolveWashingStyleLabel(effectiveCustom, 'cs'),
    'lồng ngang',
    'lồng đứng',
  ].filter(Boolean);
  const model = resolveModelSegment(product, brand, knownTokens);

  const parts: string[] = [];
  if (locale === 'vi') {
    parts.push('Máy giặt');
    if (styleToken) pushIfMissing(parts, styleToken, model);
    if (brand) parts.push(brand);
    if (isInverter) pushIfMissing(parts, 'Inverter', model);
    if (kgToken && !hasMeasureToken(model, kgNum, 'kg')) {
      parts.push(kgToken);
    }
  } else if (locale === 'en') {
    if (brand) parts.push(brand);
    if (isInverter) pushIfMissing(parts, 'Inverter', model);
    if (kgToken && !hasMeasureToken(model, kgNum, 'kg')) {
      parts.push(kgToken);
    }
    if (styleToken) pushIfMissing(parts, styleToken, model);
    parts.push('Washing Machine');
  } else {
    parts.push('Pračka');
    if (styleToken) pushIfMissing(parts, styleToken, model);
    if (brand) parts.push(brand);
    if (isInverter) pushIfMissing(parts, 'Inverter', model);
    if (kgToken && !hasMeasureToken(model, kgNum, 'kg')) {
      parts.push(kgToken);
    }
  }
  if (model && model.toLowerCase() !== brand.toLowerCase()) {
    parts.push(model);
  }
  return collapseWhitespace(parts.join(' '), locale).trim();
}

function formatAirPurifierTitle(
  product: ProductDisplayTitleInput,
  locale: FormatLocale,
  brand: string,
  custom: CustomFields
): string {
  const cleanName = cleanNameForDescriptors(product);
  const explicitM2 =
    toPositiveFinite(ownProp(custom, 'coverage_m2')) ??
    toPositiveFinite(ownProp(custom, 'room_area_m2'));
  const m2Fallback =
    explicitM2 === null
      ? extractNumberMeasure(
          cleanName,
          /(?<![\p{L}\d])(?:\d+(?:[.,]\d+)?\s*[-\u2013~]\s*)?(\d{1,3}(?:[.,]\d+)?)\s*m\s*[2²](?![\p{L}\d-])/iu,
          5,
          300
        )
      : null;
  const m2 = explicitM2 ?? m2Fallback?.value ?? null;
  const m2Num = m2 !== null ? formatPlainNumber(m2, locale) : '';
  const m2Token = m2Num ? `${m2Num} m²` : '';

  const knownTokens = [
    m2Fallback?.matchedText ?? '',
    ...(m2 !== null
      ? [
          `${formatPlainNumber(m2, 'vi')} m²`,
          `${formatPlainNumber(m2, 'cs')} m²`,
          `${formatPlainNumber(m2, 'vi')} m2`,
          `${formatPlainNumber(m2, 'vi')}m²`,
          `${formatPlainNumber(m2, 'vi')}m2`,
        ]
      : []),
  ].filter(Boolean);
  const model = resolveModelSegment(product, brand, knownTokens);

  const parts: string[] = [];
  if (locale === 'vi') {
    parts.push('Máy lọc không khí');
  } else if (locale === 'cs') {
    parts.push('Čistička vzduchu');
  }
  if (brand) parts.push(brand);
  if (m2Token && !hasMeasureToken(model, m2Num, 'm2|m²')) {
    parts.push(m2Token);
  }
  if (locale === 'en') {
    parts.push('Air Purifier');
  }
  if (model && model.toLowerCase() !== brand.toLowerCase()) {
    parts.push(model);
  }
  return collapseWhitespace(parts.join(' '), locale).trim();
}

const VALID_LAPTOP_RAM_GB = new Set([
  4, 8, 12, 16, 18, 24, 32, 36, 48, 64, 96, 128,
]);

const MONITOR_PANEL_RULES: ReadonlyArray<readonly [RegExp, string]> = [
  [/(?<![\p{L}\d])qd[\s-]*oled(?![\p{L}\d])/iu, 'QD-OLED'],
  [/(?<![\p{L}\d])woled(?![\p{L}\d])/iu, 'WOLED'],
  [/(?<![\p{L}\d])oled(?![\p{L}\d])/iu, 'OLED'],
  [/(?<![\p{L}\d])(?:qd[\s-]*)?mini[\s-]*led(?![\p{L}\d])/iu, 'Mini LED'],
  [/(?<![\p{L}\d])nano[\s-]*ips(?![\p{L}\d])/iu, 'Nano IPS'],
  [/(?<![\p{L}\d])fast[\s-]*ips(?![\p{L}\d])/iu, 'Fast IPS'],
  [/(?<![\p{L}\d])ips(?![\p{L}\d])/iu, 'IPS'],
  [/(?<![\p{L}\d])fast[\s-]*va(?![\p{L}\d])/iu, 'Fast VA'],
  [/(?<![\p{L}\d])va(?![\p{L}\d])/iu, 'VA'],
  [/(?<![\p{L}\d])tn(?![\p{L}\d])/iu, 'TN'],
];

const MONITOR_RESOLUTION_RULES: ReadonlyArray<readonly [RegExp, string]> = [
  [/(?<![\p{L}\d])(?:5k|5120\s*[x×]\s*(?:2880|2160))(?![\p{L}\d])/iu, '5K'],
  [
    /(?<![\p{L}\d])(?:4k|ultra[\s-]*hd|uhd|3840\s*[x×]\s*2160|2160p)(?![\p{L}\d])/iu,
    '4K',
  ],
  [/(?<![\p{L}\d])(?:uwqhd|3440\s*[x×]\s*1440)(?![\p{L}\d])/iu, 'UWQHD'],
  [/(?<![\p{L}\d])(?:wqhd|qhd|2560\s*[x×]\s*1440|1440p)(?![\p{L}\d])/iu, 'QHD'],
  [/(?<![\p{L}\d])2k(?![\p{L}\d])/iu, '2K'],
  [
    /(?<![\p{L}\d])(?:full[\s-]*hd|fhd|1920\s*[x×]\s*1080|1080p)(?![\p{L}\d])/iu,
    'Full HD',
  ],
  [
    /(?<![\p{L}\d])(?:hd|1366\s*[x×]\s*768|1280\s*[x×]\s*720|720p)(?![\p{L}\d])/iu,
    'HD',
  ],
];

const MONITOR_RESOLUTION_SYNONYMS: Record<string, readonly string[]> = {
  '5K': ['5K', '5120x2880', '5120 x 2880', '5120x2160', '5120 x 2160'],
  '4K': ['4K', 'UHD', 'Ultra HD', '3840x2160', '3840 x 2160', '2160p'],
  UWQHD: ['UWQHD', '3440x1440', '3440 x 1440'],
  QHD: ['QHD', 'WQHD', '2K', '2560x1440', '2560 x 1440', '1440p'],
  '2K': ['2K', 'QHD', '1440p'],
  'Full HD': ['Full HD', 'FHD', '1920x1080', '1920 x 1080', '1080p'],
  HD: ['HD', '720p'],
};

const MONITOR_PANEL_SYNONYMS: Record<string, readonly string[]> = {
  'QD-OLED': ['QD-OLED', 'OLED'],
  WOLED: ['WOLED', 'OLED'],
  'Nano IPS': ['Nano IPS', 'IPS'],
  'Fast IPS': ['Fast IPS', 'IPS'],
  'Fast VA': ['Fast VA', 'VA'],
};

function parseStorageToGb(rawToken: string, minGb = 64): number | null {
  const match = /^(\d{1,4})\s*(gb?|tb?)$/i.exec(rawToken.trim());
  if (!match) return null;
  const num = Number.parseInt(match[1] ?? '', 10);
  const unit = (match[2] ?? '').toLowerCase();
  if (!Number.isFinite(num) || num <= 0) return null;
  if (unit.startsWith('t')) return num * 1024;
  return num >= minGb ? num : null;
}

function formatStorageToken(storageGb: number): string {
  const rounded = Math.round(storageGb);
  if (rounded >= 1024 && rounded % 1024 === 0) {
    return `${rounded / 1024}TB`;
  }
  return `${rounded}GB`;
}

function formatInchToken(
  sizeInch: number,
  locale: FormatLocale
): { readonly sizeNum: string; readonly sizeToken: string } {
  const sizeNum = formatPlainNumber(sizeInch, locale);
  const sizeToken = locale === 'vi' ? `${sizeNum} inch` : `${sizeNum}"`;
  return { sizeNum, sizeToken };
}

function buildInchSizeVariants(sizeInch: number): string[] {
  const dot = formatPlainNumber(sizeInch, 'en');
  const comma = formatPlainNumber(sizeInch, 'cs');
  const raw = String(sizeInch);
  const nums = Array.from(new Set([dot, comma, raw]));
  const variants: string[] = [];
  for (const n of nums) {
    variants.push(
      `${n} inch`,
      `${n} inches`,
      `${n} in`,
      `${n}-inch`,
      `${n}inch`,
      `${n}"`
    );
  }
  return variants;
}

function buildConsumerTechTitle(
  locale: FormatLocale,
  prefixes: Partial<Record<FormatLocale, string>>,
  brand: string,
  model: string,
  trailing: readonly string[]
): string {
  const parts: string[] = [];
  const prefix = lookupOwn(prefixes, locale);
  if (prefix) parts.push(prefix);
  if (brand) parts.push(brand);
  if (model && model.toLowerCase() !== brand.toLowerCase()) {
    parts.push(model);
  }
  for (const token of trailing) {
    if (token) parts.push(token);
  }
  return collapseWhitespace(parts.join(' '), locale).trim();
}

interface ResolveMemoryOptions {
  readonly cleanName: string;
  readonly explicitRam: number | null;
  readonly explicitStorage: number | null;
  readonly validRamGb: ReadonlySet<number>;
  readonly minStorageGb: number;
  readonly guardGpuVram: boolean;
  readonly requireGbSuffix: boolean;
}

interface ResolvedMemoryResult {
  readonly memoryToken: string;
  readonly knownTokens: readonly string[];
}

function resolveMemoryTokens(
  options: ResolveMemoryOptions
): ResolvedMemoryResult {
  const {
    cleanName,
    explicitRam,
    explicitStorage,
    validRamGb,
    minStorageGb,
    guardGpuVram,
    requireGbSuffix,
  } = options;
  const gbUnit = requireGbSuffix ? 'gb' : 'g(?:b)?';
  const tbUnit = requireGbSuffix ? 'tb' : 't(?:b)?';
  const pairRe = new RegExp(
    `(?<![\\p{L}\\d])(?:ram\\s*)?(\\d{1,3})\\s*${gbUnit}(?:\\s*ram)?\\s*(?:\\/|-|\\||\\s)\\s*(?:ssd\\s*)?(\\d{2,4}\\s*${gbUnit}|\\d{1,2}\\s*${tbUnit})(?:\\s*ssd)?(?![\\p{L}\\d])`,
    'giu'
  );
  let pairMatch: RegExpExecArray | null = null;
  let pairRam: number | null = null;
  let pairStorage: number | null = null;
  let pm: RegExpExecArray | null;
  while ((pm = pairRe.exec(cleanName)) !== null) {
    if (
      guardGpuVram &&
      !/[/|]|\bram\b|\bssd\b/i.test(pm[0]) &&
      isPrecededByGpuModel(cleanName, pm.index)
    ) {
      pairRe.lastIndex = pm.index + 1;
      continue;
    }
    const candidateRam = Number.parseInt(pm[1] ?? '', 10);
    const candidateStorage = parseStorageToGb(pm[2] ?? '', minStorageGb);
    if (validRamGb.has(candidateRam) && candidateStorage !== null) {
      pairMatch = pm;
      pairRam = candidateRam;
      pairStorage = candidateStorage;
      break;
    }
  }
  const hasValidPair = pairMatch !== null;

  let ramFallback: MatchedRule<number> | null = null;
  if (!hasValidPair) {
    const ramChoices = Array.from(validRamGb).join('|');
    const ramRe = new RegExp(
      `(?<![\\p{L}\\d])(?:ram\\s+)?(${ramChoices})\\s*${gbUnit}(?:\\s+ram)?(?![\\p{L}\\d])`,
      'giu'
    );
    let m: RegExpExecArray | null;
    while ((m = ramRe.exec(cleanName)) !== null) {
      if (
        guardGpuVram &&
        !/\bram\b/i.test(m[0]) &&
        isPrecededByGpuModel(cleanName, m.index)
      ) {
        continue;
      }
      const parsed = Number.parseInt(m[1] ?? '', 10);
      if (validRamGb.has(parsed)) {
        ramFallback = { value: parsed, matchedText: m[0] };
        break;
      }
    }
  }

  let storageFallback: MatchedRule<number> | null = null;
  if (!hasValidPair) {
    const storageSizes =
      minStorageGb <= 32 ? '32|64|128|256|512' : '128|256|512';
    const storageRe = new RegExp(
      `(?<![\\p{L}\\d])(?:ssd\\s+)?((?:${storageSizes})\\s*${gbUnit}|[1248]\\s*${tbUnit})(?:\\s+ssd)?(?![\\p{L}\\d])`,
      'iu'
    );
    const m = storageRe.exec(cleanName);
    if (m && m[1]) {
      const parsed = parseStorageToGb(m[1], minStorageGb);
      if (parsed !== null) {
        storageFallback = { value: parsed, matchedText: m[0] };
      }
    }
  }

  const ramGb =
    explicitRam ?? (hasValidPair ? pairRam : (ramFallback?.value ?? null));
  const storageGb =
    explicitStorage ??
    (hasValidPair ? pairStorage : (storageFallback?.value ?? null));

  let memoryToken = '';
  if (ramGb !== null && storageGb !== null) {
    memoryToken = `${Math.round(ramGb)}GB/${formatStorageToken(storageGb)}`;
  } else if (storageGb !== null) {
    memoryToken = formatStorageToken(storageGb);
  } else if (ramGb !== null) {
    memoryToken = `${Math.round(ramGb)}GB`;
  }

  const knownTokens = [
    hasValidPair ? (pairMatch?.[0] ?? '') : '',
    ramFallback?.matchedText ?? '',
    storageFallback?.matchedText ?? '',
    ...(ramGb === null && storageGb !== null
      ? [formatStorageToken(storageGb)]
      : []),
    ...(ramGb !== null && storageGb !== null
      ? [
          `${Math.round(ramGb)}GB/${formatStorageToken(storageGb)}`,
          `${Math.round(ramGb)}GB / ${formatStorageToken(storageGb)}`,
          `${Math.round(ramGb)}GB-${formatStorageToken(storageGb)}`,
          `${Math.round(ramGb)}GB ${formatStorageToken(storageGb)}`,
        ]
      : []),
  ].filter(Boolean);

  return { memoryToken, knownTokens };
}

function normalizeMonitorResolution(raw: unknown): string {
  const clean = cleanSpecToken(raw);
  if (!clean) return '';
  const matched = matchFirstRule(clean, MONITOR_RESOLUTION_RULES);
  return matched?.value ?? clean;
}

const GPU_VRAM_LOOKBACK_RE =
  /(?:rtx|gtx|rx|arc|radeon|geforce|vram)\s*[\w-]*\s*$/i;

function isPrecededByGpuModel(text: string, index: number): boolean {
  return GPU_VRAM_LOOKBACK_RE.test(text.slice(0, index));
}

const SILICON_VENDOR_PREFIX_RE =
  /^(?:intel(?:\s+core)?|amd|nvidia(?:\s+geforce)?)\s+/i;

function normalizeHardwareCompare(value: string): string {
  return value
    .normalize('NFC')
    .replace(/[-_]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function hasNormalizedHardwareToken(
  haystack: string,
  rawToken: string,
  brand: string
): boolean {
  if (!haystack || !rawToken) return false;
  const normHaystack = normalizeHardwareCompare(haystack);
  const withoutBrand = stripLeadingBrand(rawToken, brand) || rawToken;
  const candidates = new Set<string>([rawToken, withoutBrand]);

  const vendorOnlyStripped = withoutBrand
    .replace(/^(?:intel|amd|nvidia)\s+/i, '')
    .trim();
  if (vendorOnlyStripped) candidates.add(vendorOnlyStripped);

  const vendorSeriesStripped = withoutBrand
    .replace(SILICON_VENDOR_PREFIX_RE, '')
    .trim();
  if (vendorSeriesStripped) candidates.add(vendorSeriesStripped);

  for (const candidate of Array.from(candidates)) {
    const normalized = candidate.replace(/\s+/g, ' ').trim();
    const withoutVram = normalized.replace(/ \d{1,2} ?gb$/i, '').trim();
    if (withoutVram && withoutVram !== normalized) {
      candidates.add(withoutVram);
    }
  }

  for (const candidate of candidates) {
    const normCandidate = normalizeHardwareCompare(candidate);
    if (normCandidate && hasTokenBoundary(normHaystack, normCandidate)) {
      return true;
    }
  }
  return false;
}

function stripParentheticalClauses(text: string): string {
  if (!text.includes('(')) return text;
  let out = '';
  let depth = 0;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!;
    if (ch === '(') {
      depth++;
      continue;
    }
    if (ch === ')' && depth > 0) {
      depth--;
      continue;
    }
    if (depth === 0) {
      out += ch;
    }
  }
  return out;
}

/**
 * A hardware value the importer stored as a sentence ("32-core GPU with Neural Accelerators
 * and hardware-accelerated ray tracing; 153GB/s memory bandwidth") or with parenthetical
 * marketing annotations ("Apple M4 Pro (3 nm)", "Intel Core Ultra 7 Processor 258V
 * (Lunar Lake, 47 TOPS Intel AI Boost NPU)") is compacted to its concise model identifier
 * (DOS/Rate#2252, #2551). Plain values ("Apple M5 Max", "NVIDIA GeForce RTX 4060, 8GB")
 * remain unchanged.
 */
function compactHardwareToken(raw: string): string {
  const safe = sanitizeString(raw, MAX_HARDWARE_INPUT_LEN);
  const withoutParens = sliceSafeUtf16(
    stripParentheticalClauses(safe).replace(/\s+/g, ' ').trim(),
    MAX_TITLE_INPUT_LEN
  );
  if (!withoutParens) return '';

  const semiIdx = withoutParens.indexOf(';');
  let out =
    semiIdx >= 0 ? withoutParens.slice(0, semiIdx).trim() : withoutParens;

  const clauseMatch = / (?:with|featuring|kèm theo|kèm) /iu.exec(out);
  if (clauseMatch) {
    out = out.slice(0, clauseMatch.index).trim();
  }

  out = out.replace(
    /\b(Core(?: Ultra)? i?[3579]|Ryzen(?: AI)? [3579]) Processor /giu,
    '$1 '
  );
  return out.replace(/\s+/g, ' ').trim();
}

const GPU_CORE_DESCRIPTOR_SUFFIX_RE = /\b(\d{1,3}[- ]core GPU(?:\b.*)?)$/iu;

function stripRedundantGpuChipPrefix(
  gpuToken: string,
  model: string,
  chipToken: string,
  brand: string
): string {
  const normalizedGpu = gpuToken.replace(/\s+/g, ' ').trim();
  const match = GPU_CORE_DESCRIPTOR_SUFFIX_RE.exec(normalizedGpu);
  if (!match || match.index === 0) return normalizedGpu;
  if (normalizedGpu[match.index - 1] !== ' ') return normalizedGpu;

  const leadingChip = normalizedGpu.slice(0, match.index).trim();
  const coreDescriptor = (match[1] ?? '').trim();
  if (!leadingChip || !coreDescriptor) return normalizedGpu;
  if (
    hasNormalizedHardwareToken(model, leadingChip, brand) ||
    hasNormalizedHardwareToken(chipToken, leadingChip, brand)
  ) {
    return coreDescriptor;
  }
  return normalizedGpu;
}

function formatLaptopTitle(
  product: ProductDisplayTitleInput,
  locale: FormatLocale,
  brand: string,
  custom: CustomFields
): string {
  const cleanName = cleanNameForDescriptors(product, false);
  const hardware = readOwnRecord(
    readOwnRecord(product, 'specifications'),
    'hardware'
  );

  const { memoryToken, knownTokens: memoryKnownTokens } = resolveMemoryTokens({
    cleanName,
    explicitRam: toPositiveFinite(
      ownProp(custom, 'ram_gb') ??
        (hardware ? ownProp(hardware, 'ram_gb') : undefined)
    ),
    explicitStorage: toPositiveFinite(
      ownProp(custom, 'storage_gb') ??
        (hardware ? ownProp(hardware, 'storage_gb') : undefined)
    ),
    validRamGb: VALID_LAPTOP_RAM_GB,
    minStorageGb: 64,
    guardGpuVram: true,
    requireGbSuffix: false,
  });

  const explicitSizeMatch = extractNumberMeasure(
    cleanName,
    /(?<![\p{L}\d])(\d{2}(?:[.,]\d)?)\s*(?:-?\s*(?:inch|inches|in)|")(?![\p{L}\d])/iu,
    11,
    18.5
  );
  const sizeFormatted = explicitSizeMatch
    ? formatInchToken(explicitSizeMatch.value, locale)
    : null;
  const sizeToken = sizeFormatted?.sizeToken ?? '';

  const rawChipVal = hardware
    ? (ownProp(hardware, 'chipset') ?? ownProp(hardware, 'cpu'))
    : undefined;
  const rawChipset =
    typeof rawChipVal === 'string' ? compactHardwareToken(rawChipVal) : '';
  const chipToken =
    rawChipset && !UNKNOWN_BRAND_RE.test(rawChipset)
      ? stripLeadingBrand(rawChipset, brand) || rawChipset
      : '';

  const rawGpuVal = hardware ? ownProp(hardware, 'gpu') : undefined;
  const rawGpu =
    typeof rawGpuVal === 'string' ? compactHardwareToken(rawGpuVal) : '';
  const gpuToken =
    rawGpu && !UNKNOWN_BRAND_RE.test(rawGpu)
      ? stripLeadingBrand(rawGpu, brand) || rawGpu
      : '';

  const knownTokens = [
    ...memoryKnownTokens,
    explicitSizeMatch?.matchedText ?? '',
    ...(explicitSizeMatch
      ? buildInchSizeVariants(explicitSizeMatch.value)
      : []),
  ].filter(Boolean);

  const model = resolveComputingImagingModelSegment(
    product,
    brand,
    knownTokens,
    LAPTOP_CATEGORY_PREFIX_PATTERNS,
    LAPTOP_NOISE_PHRASE_PATTERNS
  );

  const dedupedGpuToken = gpuToken
    ? stripRedundantGpuChipPrefix(gpuToken, model, chipToken, brand)
    : '';

  const trailing: string[] = [];
  if (chipToken && !hasNormalizedHardwareToken(model, rawChipset, brand)) {
    trailing.push(chipToken);
  }
  if (
    dedupedGpuToken &&
    !hasNormalizedHardwareToken(model, rawGpu, brand) &&
    !hasNormalizedHardwareToken(model, dedupedGpuToken, brand)
  ) {
    trailing.push(dedupedGpuToken);
  }
  if (
    sizeToken &&
    sizeFormatted &&
    !hasMeasureToken(model, sizeFormatted.sizeNum, 'inch|inches|in|"')
  ) {
    trailing.push(sizeToken);
  }
  if (memoryToken) {
    pushIfMissing(trailing, memoryToken, model);
  }
  return buildConsumerTechTitle(
    locale,
    { vi: 'Laptop', cs: 'Notebook' },
    brand,
    model,
    trailing
  );
}

interface ResolvedInchScreenSize {
  readonly sizeInch: number | null;
  readonly sizeNum: string;
  readonly sizeToken: string;
  readonly fallbackMatchedText: string;
}

function resolveInchScreenSize(
  product: ProductDisplayTitleInput,
  custom: CustomFields,
  display: Record<string, unknown> | undefined,
  cleanName: string,
  locale: FormatLocale,
  minInch: number,
  maxInch: number
): ResolvedInchScreenSize {
  let explicitSize: number | null = null;
  for (const raw of [
    ownProp(custom, 'size_inch'),
    ownProp(custom, 'screen_size_inch'),
    readOwnProp(product, 'screen_size_inch'),
    isPlainRecord(display) ? ownProp(display, 'size_inch') : undefined,
  ]) {
    const parsed = toPositiveFinite(raw);
    if (parsed !== null && parsed >= minInch && parsed <= maxInch) {
      explicitSize = parsed;
      break;
    }
  }
  const sizeFallback = extractNumberMeasure(
    cleanName,
    /(?<![\p{L}\d])(\d{1,2}(?:[.,]\d{1,2})?)\s*(?:-?\s*(?:inch|inches|in)|")(?![\p{L}\d])/iu,
    minInch,
    maxInch
  );
  const sizeInch = explicitSize ?? sizeFallback?.value ?? null;
  const formatted =
    sizeInch !== null ? formatInchToken(sizeInch, locale) : null;
  return {
    sizeInch,
    sizeNum: formatted?.sizeNum ?? '',
    sizeToken: formatted?.sizeToken ?? '',
    fallbackMatchedText: sizeFallback?.matchedText ?? '',
  };
}

function formatMonitorTitle(
  product: ProductDisplayTitleInput,
  locale: FormatLocale,
  brand: string,
  custom: CustomFields
): string {
  const cleanName = cleanNameForDescriptors(product, false);
  const display = readOwnRecord(
    readOwnRecord(product, 'specifications'),
    'display'
  );

  const { sizeInch, sizeNum, sizeToken, fallbackMatchedText } =
    resolveInchScreenSize(product, custom, display, cleanName, locale, 13, 65);

  const explicitPanelRaw = cleanSpecToken(
    ownProp(custom, 'panel_type') ??
      (display
        ? (ownProp(display, 'panel_type') ?? ownProp(display, 'type'))
        : undefined)
  );
  const explicitPanelMatched = explicitPanelRaw
    ? (matchFirstRule(explicitPanelRaw, MONITOR_PANEL_RULES)?.value ??
      explicitPanelRaw)
    : '';
  const panelNameMatch = matchFirstRule(cleanName, MONITOR_PANEL_RULES);
  const panelType = explicitPanelMatched || panelNameMatch?.value || '';

  const explicitResolution = normalizeMonitorResolution(
    ownProp(custom, 'resolution') ??
      (display ? ownProp(display, 'resolution') : undefined)
  );
  const resolutionNameMatch = matchFirstRule(
    cleanName,
    MONITOR_RESOLUTION_RULES
  );
  const resolution = explicitResolution || resolutionNameMatch?.value || '';

  const explicitHz = toPositiveFinite(
    ownProp(custom, 'refresh_rate_hz') ??
      (display ? ownProp(display, 'refresh_rate_hz') : undefined)
  );
  const hzFallback = extractNumberMeasure(
    cleanName,
    /(?<![\p{L}\d])(\d{2,3})\s*hz(?![\p{L}\d])/iu,
    50,
    600
  );
  const hzVal =
    explicitHz !== null && explicitHz >= 50 && explicitHz <= 600
      ? Math.round(explicitHz)
      : hzFallback !== null
        ? Math.round(hzFallback.value)
        : null;
  const hzToken = hzVal !== null ? `${hzVal}Hz` : '';

  const knownTokens = [
    fallbackMatchedText,
    ...(sizeInch !== null ? buildInchSizeVariants(sizeInch) : []),
    panelType,
    panelNameMatch?.value ?? '',
    panelNameMatch?.matchedText ?? '',
    ...(lookupOwn(MONITOR_PANEL_SYNONYMS, panelType) ?? []),
    ...(panelNameMatch
      ? (lookupOwn(MONITOR_PANEL_SYNONYMS, panelNameMatch.value) ?? [])
      : []),
    resolution,
    resolutionNameMatch?.value ?? '',
    resolutionNameMatch?.matchedText ?? '',
    ...(lookupOwn(MONITOR_RESOLUTION_SYNONYMS, resolution) ?? []),
    hzToken,
    hzFallback?.matchedText ?? '',
    ...(hzVal !== null ? [`${hzVal} Hz`, `${hzVal}Hz`] : []),
  ].filter(Boolean);

  const model = resolveComputingImagingModelSegment(
    product,
    brand,
    knownTokens,
    MONITOR_CATEGORY_PREFIX_PATTERNS,
    MONITOR_NOISE_PHRASE_PATTERNS
  );

  const trailing: string[] = [];
  if (sizeToken && !hasMeasureToken(model, sizeNum, 'inch|inches|in|"')) {
    trailing.push(sizeToken);
  }
  if (resolution) pushIfMissing(trailing, resolution, model);
  if (panelType) pushIfMissing(trailing, panelType, model);
  if (hzToken && !hasMeasureToken(model, String(hzVal), 'hz')) {
    trailing.push(hzToken);
  }
  return buildConsumerTechTitle(
    locale,
    { vi: 'Màn hình', cs: 'Monitor' },
    brand,
    model,
    trailing
  );
}

const CAMERA_KIT_RE =
  /(?<![\p{L}\d])(?:kit(?:\s+(?:[oố]ng\s+k[ií]nh|lens))?|(?:\+|k[eè]m)(?:\s+kit)?(?:\s+(?:[oố]ng\s+k[ií]nh|lens))?(?:\s+kit(?:\s+lens)?)?)\s+((?:[A-Za-z0-9./-]{1,10}\s+){0,2}\d{1,3}(?:[.,]\d+)?(?:\s*-\s*\d{1,3}(?:[.,]\d+)?)?\s*mm(?:\s+(?:f\/?\d+(?:[.,]\d+)?(?:-\d+(?:[.,]\d+)?)?|IS|USM|STM|OSS|VR|PZ|OIS|WR|LM|ED|Macro|APO|DG|DN|DC|VC|Di|HSM|II|III))*)(?![\p{L}\d])/iu;

const CAMERA_BODY_RE =
  /(?<![\p{L}\d])(?:body(?:\s+only)?|th[aâ]n\s+m[aá]y)(?![\p{L}\d])/iu;

function formatCameraTitle(
  product: ProductDisplayTitleInput,
  locale: FormatLocale,
  brand: string
): string {
  const cleanName = cleanNameForDescriptors(product, false);
  const kitMatch = CAMERA_KIT_RE.exec(cleanName);
  const bodyMatch = !kitMatch ? CAMERA_BODY_RE.exec(cleanName) : null;

  let variantToken = '';
  if (kitMatch && kitMatch[1]) {
    const normalizedKit = kitMatch[1]
      .replace(/^(?:(?:kit|lens|[oố]ng\s+k[ií]nh)\s+)+/iu, '')
      .replace(/\s+/g, ' ')
      .trim();
    const lensPart = normalizedKit.replace(/ ?mm\b/gi, 'mm');
    variantToken = `Kit ${lensPart}`;
  } else if (bodyMatch) {
    variantToken = 'Body';
  }

  const knownTokens = [
    kitMatch?.[0] ?? '',
    bodyMatch?.[0] ?? '',
    variantToken,
    'Body Only',
    'Body',
    'Thân máy',
  ].filter(Boolean);

  const model = resolveComputingImagingModelSegment(
    product,
    brand,
    knownTokens,
    CAMERA_CATEGORY_PREFIX_PATTERNS,
    CAMERA_NOISE_PHRASE_PATTERNS
  );

  const trailing: string[] = [];
  if (variantToken) {
    pushIfMissing(trailing, variantToken, model);
  }
  return buildConsumerTechTitle(
    locale,
    { vi: 'Máy ảnh', cs: 'Fotoaparát' },
    brand,
    model,
    trailing
  );
}

const VALID_TABLET_RAM_GB = new Set([2, 3, 4, 6, 8, 12, 16, 24]);

const TABLET_CONNECTIVITY_RULES: ReadonlyArray<readonly [RegExp, string]> = [
  [/(?<![\p{L}\d])(?:wi[\s-]*fi\s*(?:\+|&|\/)?\s*)?5g(?![\p{L}\d])/iu, '5G'],
  [
    /(?<![\p{L}\d])(?:wi[\s-]*fi\s*(?:\+|&|\/)?\s*)?(?:4g\s*)?lte(?![\p{L}\d])/iu,
    'LTE',
  ],
  [/(?<![\p{L}\d])(?:wi[\s-]*fi\s*(?:\+|&|\/)?\s*)?4g(?![\p{L}\d])/iu, '4G'],
  [
    /(?<![\p{L}\d])(?:wi[\s-]*fi\s*(?:\+|&|\/)?\s*)?cellular(?![\p{L}\d])/iu,
    'Cellular',
  ],
  [
    /(?<![\p{L}\d])wi[\s-]*fi(?:\s+only)?(?!\s*(?:6e?|7)(?![\p{L}\d]))(?![\p{L}\d])/iu,
    'Wi-Fi',
  ],
];

function formatTabletTitle(
  product: ProductDisplayTitleInput,
  locale: FormatLocale,
  brand: string,
  custom: CustomFields
): string {
  const cleanName = cleanNameForDescriptors(product, false);
  const specs = readOwnRecord(product, 'specifications');
  const display = specs ? readOwnRecord(specs, 'display') : undefined;
  const hardware = specs ? readOwnRecord(specs, 'hardware') : undefined;
  const cellular = specs ? readOwnRecord(specs, 'cellular') : undefined;

  const { sizeInch, sizeNum, sizeToken, fallbackMatchedText } =
    resolveInchScreenSize(product, custom, display, cleanName, locale, 6, 20);

  const connectivityMatch = matchFirstRule(
    cleanName,
    TABLET_CONNECTIVITY_RULES
  );
  const explicitHas5g =
    toOptionalBool(
      ownProp(custom, 'has_5g') ??
        (cellular ? ownProp(cellular, 'has_5g') : undefined) ??
        readOwnProp(product, 'has_5g')
    ) === true;
  const connectivityToken =
    connectivityMatch?.value ?? (explicitHas5g ? '5G' : '');

  const { memoryToken, knownTokens: memoryKnownTokens } = resolveMemoryTokens({
    cleanName,
    explicitRam: toPositiveFinite(
      ownProp(custom, 'ram_gb') ??
        (hardware ? ownProp(hardware, 'ram_gb') : undefined) ??
        readOwnProp(product, 'ram_gb')
    ),
    explicitStorage: toPositiveFinite(
      ownProp(custom, 'storage_gb') ??
        (hardware ? ownProp(hardware, 'storage_gb') : undefined) ??
        readOwnProp(product, 'storage_gb')
    ),
    validRamGb: VALID_TABLET_RAM_GB,
    minStorageGb: 32,
    guardGpuVram: false,
    requireGbSuffix: true,
  });

  const knownTokens = [
    fallbackMatchedText,
    ...(sizeInch !== null ? buildInchSizeVariants(sizeInch) : []),
    connectivityMatch?.matchedText ?? '',
    connectivityToken,
    ...memoryKnownTokens,
  ].filter(Boolean);

  const model = resolveComputingImagingModelSegment(
    product,
    brand,
    knownTokens,
    TABLET_CATEGORY_PREFIX_PATTERNS,
    TABLET_NOISE_PHRASE_PATTERNS
  );

  const trailing: string[] = [];
  if (sizeToken && !hasMeasureToken(model, sizeNum, 'inch|inches|in|"')) {
    trailing.push(sizeToken);
  }
  if (connectivityToken) {
    pushIfMissing(trailing, connectivityToken, model);
  }
  if (memoryToken) {
    pushIfMissing(trailing, memoryToken, model);
  }
  return buildConsumerTechTitle(
    locale,
    { vi: 'Máy tính bảng', cs: 'Tablet' },
    brand,
    model,
    trailing
  );
}

const WATCH_CONNECTIVITY_RULES: ReadonlyArray<readonly [RegExp, string]> = [
  [/(?<![\p{L}\d])gps\s*\+\s*cellular(?![\p{L}\d])/iu, 'GPS + Cellular'],
  [/(?<![\p{L}\d])gps\s*[+/]\s*lte(?![\p{L}\d])/iu, 'LTE'],
  [/(?<![\p{L}\d])(?:4g\s*)?lte(?![\p{L}\d])/iu, 'LTE'],
  [/(?<![\p{L}\d])cellular(?![\p{L}\d])/iu, 'Cellular'],
  [/(?<![\p{L}\d])4g(?![\p{L}\d])/iu, '4G'],
  [/(?<![\p{L}\d])gps(?![\p{L}\d])/iu, 'GPS'],
];

const WATCH_MATERIAL_RE =
  /(?<![\p{L}\d])(?:(?:v[oỏ]|vi[eề]n|khung)\s+titan(?:ium)?|titanium)(?![\p{L}\d])/iu;

function formatSmartwatchTitle(
  product: ProductDisplayTitleInput,
  locale: FormatLocale,
  brand: string,
  custom: CustomFields
): string {
  const cleanName = cleanNameForDescriptors(product, false);

  const explicitCase = toPositiveFinite(ownProp(custom, 'case_size_mm'));
  const validExplicitCase =
    explicitCase !== null && explicitCase >= 36 && explicitCase <= 56
      ? explicitCase
      : null;
  const caseFallback = extractNumberMeasure(
    cleanName,
    /(?<![\p{L}\d])(\d{2}(?:[.,]\d)?)\s*mm(?![\p{L}\d])/iu,
    36,
    56
  );
  const caseMm = validExplicitCase ?? caseFallback?.value ?? null;
  const caseNum = caseMm !== null ? formatPlainNumber(caseMm, locale) : '';
  const caseToken = caseNum ? `${caseNum}mm` : '';

  const connectivityMatch = matchFirstRule(cleanName, WATCH_CONNECTIVITY_RULES);
  const connectivityToken = connectivityMatch?.value ?? '';

  const materialMatch =
    brand.toLowerCase() !== 'titan' ? WATCH_MATERIAL_RE.exec(cleanName) : null;
  const explicitMaterial = cleanSpecToken(ownProp(custom, 'case_material'));
  const materialToken =
    materialMatch || /^titanium$/i.test(explicitMaterial) ? 'Titanium' : '';

  const knownTokens = [
    caseFallback?.matchedText ?? '',
    ...(caseMm !== null
      ? [
          `${formatPlainNumber(caseMm, 'en')}mm`,
          `${formatPlainNumber(caseMm, 'en')} mm`,
          `${formatPlainNumber(caseMm, 'cs')}mm`,
          `${formatPlainNumber(caseMm, 'cs')} mm`,
        ]
      : []),
    connectivityMatch?.matchedText ?? '',
    connectivityToken,
    materialMatch?.[0] ?? '',
    materialToken,
  ].filter(Boolean);

  const model = resolveComputingImagingModelSegment(
    product,
    brand,
    knownTokens,
    WATCH_CATEGORY_PREFIX_PATTERNS,
    WATCH_NOISE_PHRASE_PATTERNS
  );

  const trailing: string[] = [];
  if (caseToken && !hasMeasureToken(model, caseNum, 'mm')) {
    trailing.push(caseToken);
  }
  if (connectivityToken) {
    pushIfMissing(trailing, connectivityToken, model);
  }
  if (materialToken) {
    pushIfMissing(trailing, materialToken, model);
  }
  return buildConsumerTechTitle(
    locale,
    { vi: 'Đồng hồ thông minh', cs: 'Chytré hodinky' },
    brand,
    model,
    trailing
  );
}

const EARBUDS_ANC_NEGATIVE_RE =
  /(?<![\p{L}\d])(?:no|without|non|kh[oô]ng(?:\s+c[oó])?|bez)[\s-]+(?:anc|ch[oố]ng\s+[oồ]n\s+ch[uủ]\s+[đd][oộ]ng|active\s+noise\s+cancell?ation)(?![\p{L}\d])/iu;

const EARBUDS_ANC_RE =
  /(?<![\p{L}\d])(?:anc|ch[oố]ng\s+[oồ]n\s+ch[uủ]\s+[đd][oộ]ng|active\s+noise\s+cancell?ation)(?![\p{L}\d])/giu;

function formatEarbudsTitle(
  product: ProductDisplayTitleInput,
  locale: FormatLocale,
  brand: string
): string {
  const cleanName = cleanNameForDescriptors(product, false);
  const ancNegated = EARBUDS_ANC_NEGATIVE_RE.test(cleanName);
  const ancMatches = !ancNegated ? (cleanName.match(EARBUDS_ANC_RE) ?? []) : [];
  const hasAnc = ancMatches.length > 0;

  const knownTokens = [...ancMatches, hasAnc ? 'ANC' : ''].filter(Boolean);

  const model = resolveComputingImagingModelSegment(
    product,
    brand,
    knownTokens,
    EARBUDS_CATEGORY_PREFIX_PATTERNS,
    EARBUDS_NOISE_PHRASE_PATTERNS
  );

  const trailing: string[] = [];
  if (hasAnc) {
    pushIfMissing(trailing, 'ANC', model);
  }
  return buildConsumerTechTitle(
    locale,
    { vi: 'Tai nghe', cs: 'Sluchátka' },
    brand,
    model,
    trailing
  );
}

const MAX_CONSUMABLE_INPUT_LEN = 1_024;
const MAX_CONSUMABLE_MODEL_LEN = 200;
const MAX_CONSUMABLE_SERVING_LEN = 40;

function cleanConsumableName(product: ProductDisplayTitleInput): string {
  const raw = readOwnString(product, 'name')
    .trim()
    .slice(0, MAX_CONSUMABLE_INPUT_LEN);
  if (!raw) return '';
  return stripPromoWords(
    raw.normalize('NFC').replace(/\s+/g, ' ').trim(),
    false
  );
}

type ConsumableMeasureUnitGroup = 'ml' | 'g' | 'l' | 'kg';

interface ParsedConsumableMeasure {
  readonly formatted: string;
  readonly numericValue: number;
  readonly numVariants: readonly string[];
  readonly unitGroup: ConsumableMeasureUnitGroup;
  readonly matchedText: string;
}

interface ParsedSpfPa {
  readonly spfVal: number | null;
  readonly spfPlus: boolean;
  readonly spfToken: string;
  readonly paPluses: string;
  readonly paToken: string;
  readonly matchedSpfText: string;
  readonly matchedPaText: string;
}

function normalizeConsumableLookupKey(raw: unknown): string {
  if (typeof raw !== 'string') return '';
  return normalizeUnderscoreLookupKey(raw.slice(0, 128));
}

function clipBoundedText(text: string, maxLen: number): string {
  if (text.length <= maxLen) return text;
  let cut = '';
  for (const ch of text) {
    if (cut.length + ch.length > maxLen) break;
    cut += ch;
  }
  const space = cut.lastIndexOf(' ');
  return (space > maxLen / 2 ? cut.slice(0, space) : cut).trim();
}

function cleanConsumableModelRemainder(text: string): string {
  let out = text.replace(/\s+/g, ' ').trim();
  for (let i = 0; i < 4; i++) {
    const next = out
      .replace(/\(\s*[-|/,.\s]{0,12}\)/g, ' ')
      .replace(/\(\s*[-|/,.\s]{1,12}/g, '(')
      .replace(/(?<![-|/,.\s])[-|/,.\s]{1,12}\)/g, ')')
      .replace(/ ?\/ ?(?:\/ ?){1,8}/g, ' / ')
      .replace(/ ?\| ?(?:\| ?){1,8}/g, ' | ')
      .replace(/ ?, ?(?:, ?){1,8}/g, ', ')
      .replace(/, ?[-|/] ?/g, ', ')
      .replace(/ ?[-|/] ?,/g, ',')
      .replace(/\s+/g, ' ')
      .trim()
      .replace(/^[\s\-|/,.:;+]+/g, '')
      .replace(/(?<![\s\-|/,.:;])[\s\-|/,.:;]+$/g, '')
      .replace(/(?:^|\s)[+]{1,8}$/g, '')
      .replace(/\s+/g, ' ')
      .trim();
    if (next === out) break;
    out = next;
  }
  return out;
}

function stripStandaloneBrand(text: string, brand: string): string {
  const cleanBrand = brand ? brand.normalize('NFC').trim() : '';
  if (!text || cleanBrand.length < 2 || cleanBrand.length > 120) return text;
  const escaped = escapeRegExp(cleanBrand).replace(/\s+/g, '\\s+');
  const re = new RegExp(
    `(?<![A-Za-z0-9\\p{L}])${escaped}(?![A-Za-z0-9\\p{L}])`,
    'giu'
  );
  return text.normalize('NFC').replace(re, ' ').replace(/\s+/g, ' ').trim();
}

function cleanConsumableSegment(
  raw: string,
  brand: string,
  knownSpecTokens: readonly string[],
  prefixPatterns: readonly RegExp[],
  noisePatterns: readonly RegExp[],
  stripMidBrand = true
): string {
  if (!raw) return '';
  let out = stripPromoWords(
    raw.slice(0, MAX_CONSUMABLE_INPUT_LEN).normalize('NFC'),
    false
  );
  out = stripPatternList(out, prefixPatterns, '');
  out = stripPatternList(out, noisePatterns, ' ');
  out = stripLeadingBrand(out, brand);
  out = stripPatternList(out, prefixPatterns, '');
  out = stripLeadingBrand(out, brand);
  out = stripSpecTokensFromFallback(out, knownSpecTokens);
  out = stripLeadingBrand(out, brand);
  out = stripPatternList(out, prefixPatterns, '');
  out = stripLeadingBrand(out, brand);
  if (stripMidBrand) {
    out = stripStandaloneBrand(out, brand);
  }
  return clipBoundedText(
    cleanConsumableModelRemainder(out),
    MAX_CONSUMABLE_MODEL_LEN
  );
}

function resolveConsumableModelSegment(
  product: ProductDisplayTitleInput,
  brand: string,
  knownSpecTokens: readonly string[],
  prefixPatterns: readonly RegExp[],
  noisePatterns: readonly RegExp[]
): string {
  const rawName = readOwnString(product, 'name')
    .trim()
    .slice(0, MAX_CONSUMABLE_INPUT_LEN);
  const modelText = readOwnString(product, 'model').trim();
  const rawModel =
    modelText && !UNKNOWN_BRAND_RE.test(modelText)
      ? modelText.slice(0, MAX_CONSUMABLE_INPUT_LEN)
      : '';

  const nameRemainder = cleanConsumableSegment(
    rawName,
    brand,
    knownSpecTokens,
    prefixPatterns,
    noisePatterns
  );
  const modelRemainder = cleanConsumableSegment(
    rawModel,
    brand,
    knownSpecTokens,
    prefixPatterns,
    noisePatterns
  );

  if (!nameRemainder) return modelRemainder;
  if (!modelRemainder) return nameRemainder;
  if (hasTokenBoundary(nameRemainder, modelRemainder)) return nameRemainder;
  if (hasTokenBoundary(modelRemainder, nameRemainder)) return modelRemainder;
  return nameRemainder;
}

function formatNormalizedMeasureNumber(rawNum: string): string {
  const clean = rawNum.replace(',', '.');
  const num = Number.parseFloat(clean);
  if (!Number.isFinite(num) || num <= 0) return '';
  return Number.isInteger(num)
    ? String(num)
    : clean.replace(/(\.\d*?[1-9])0+$/, '$1').replace(/\.0+$/, '');
}

function buildParsedConsumableMeasure(
  rawNum: string,
  rawUnit: string,
  locale: FormatLocale,
  matchedText: string
): ParsedConsumableMeasure | null {
  const cleanNum = formatNormalizedMeasureNumber(rawNum);
  if (!cleanNum) return null;
  const val = Number.parseFloat(cleanNum);
  const unitLower = rawUnit.toLowerCase();

  let unitGroup: ConsumableMeasureUnitGroup | null = null;
  let canonicalUnit = '';
  if (unitLower === 'ml') {
    if (val < 1 || val > 10_000) return null;
    unitGroup = 'ml';
    canonicalUnit = 'ml';
  } else if (
    unitLower === 'g' ||
    unitLower === 'gr' ||
    unitLower === 'gram' ||
    unitLower === 'grams'
  ) {
    if (val < 0.1 || val > 10_000) return null;
    unitGroup = 'g';
    canonicalUnit = 'g';
  } else if (
    unitLower === 'l' ||
    unitLower === 'lít' ||
    unitLower === 'lit' ||
    unitLower === 'liter' ||
    unitLower === 'liters' ||
    unitLower === 'litre' ||
    unitLower === 'litres'
  ) {
    if (val < 0.1 || val > 50) return null;
    unitGroup = 'l';
    canonicalUnit = 'L';
  } else if (unitLower === 'kg') {
    if (val < 0.1 || val > 50) return null;
    unitGroup = 'kg';
    canonicalUnit = 'kg';
  }
  if (!unitGroup) return null;

  const localizedNum = formatPlainNumber(cleanNum, locale);
  const numVariants = Array.from(
    new Set([cleanNum, cleanNum.replace('.', ','), localizedNum])
  );
  return {
    formatted: `${localizedNum}${canonicalUnit}`,
    numericValue: val,
    numVariants,
    unitGroup,
    matchedText,
  };
}

const CONSUMABLE_EXACT_MEASURE_RE =
  /^(\d{1,4}(?:[.,]\d{1,2})?)\s{0,2}(ml|grams?|gr|g|litres?|liters?|l[ií]t|lit|l|kg)$/iu;
const CONSUMABLE_INLINE_MEASURE_RE =
  /(?<![\p{L}\d.])(\d{1,4}(?:[.,]\d{1,2})?)\s{0,2}(ml|grams?|gr|g|litres?|liters?|l[ií]t|lit|l|kg)(?![\p{L}\d])/iu;

function parseConsumableMeasure(
  raw: unknown,
  locale: FormatLocale
): ParsedConsumableMeasure | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.slice(0, 32).normalize('NFC').trim();
  const match = CONSUMABLE_EXACT_MEASURE_RE.exec(trimmed);
  if (!match?.[1] || !match[2]) return null;
  return buildParsedConsumableMeasure(match[1], match[2], locale, match[0]);
}

function extractConsumableMeasure(
  text: string,
  locale: FormatLocale
): ParsedConsumableMeasure | null {
  if (!text) return null;
  const globalRe = new RegExp(
    CONSUMABLE_INLINE_MEASURE_RE.source,
    `${CONSUMABLE_INLINE_MEASURE_RE.flags}g`
  );
  let m: RegExpExecArray | null;
  while ((m = globalRe.exec(text)) !== null) {
    const start = m.index ?? 0;
    const end = start + m[0].length;
    const prefix = text.slice(Math.max(0, start - 16), start);
    const trailing = text.slice(end, end + 8);
    if (
      /(?:\d\s{0,2}[-~]\s{0,2}|(?:d[uư][oơớ]i|tr[eê]n|t[uừ]|cho\s{1,2}b[eé])\s{0,2})$/iu.test(
        prefix
      ) ||
      /^\s{0,2}[-~]\s{0,2}\d/iu.test(trailing)
    ) {
      continue;
    }
    const parsed = buildParsedConsumableMeasure(m[1]!, m[2]!, locale, m[0]);
    if (parsed) return parsed;
  }
  return null;
}

const CONSUMABLE_UNIT_PATTERNS: Record<ConsumableMeasureUnitGroup, string> = {
  ml: 'ml',
  g: 'grams?|gr|g',
  l: 'litres?|liters?|l[ií]t|lit|l',
  kg: 'kg',
};

const CONSUMABLE_CONTAINER_UNITS_PATTERN =
  '(?:lon|h[oộ]p|l[oọ]|g[oó]i|t[uú]i|b[iị]ch|chai|h[uũ]|tu[yý]p|v[iỉ]|can|box|pack|bottle|jar)';

function getEquivalentConsumableMeasures(
  measure: ParsedConsumableMeasure
): ReadonlyArray<{
  readonly unitGroup: ConsumableMeasureUnitGroup;
  readonly numVariants: readonly string[];
}> {
  const equivalents: Array<{
    readonly unitGroup: ConsumableMeasureUnitGroup;
    readonly numVariants: readonly string[];
  }> = [{ unitGroup: measure.unitGroup, numVariants: measure.numVariants }];

  const val = measure.numericValue;
  if (
    (measure.unitGroup === 'g' || measure.unitGroup === 'ml') &&
    val >= 1000
  ) {
    const scaled = formatNormalizedMeasureNumber(
      String(Number((val / 1000).toFixed(4)))
    );
    if (scaled) {
      equivalents.push({
        unitGroup: measure.unitGroup === 'g' ? 'kg' : 'l',
        numVariants: Array.from(new Set([scaled, scaled.replace('.', ',')])),
      });
    }
  } else if (measure.unitGroup === 'kg' || measure.unitGroup === 'l') {
    const scaledVal = Number((val * 1000).toFixed(3));
    if (scaledVal >= 1 && scaledVal <= 50_000) {
      const scaled = formatNormalizedMeasureNumber(String(scaledVal));
      if (scaled) {
        equivalents.push({
          unitGroup: measure.unitGroup === 'kg' ? 'g' : 'ml',
          numVariants: Array.from(new Set([scaled, scaled.replace('.', ',')])),
        });
      }
    }
  }

  return equivalents;
}

function buildConsumableMeasureStripPattern(
  measure: ParsedConsumableMeasure
): RegExp {
  const branches = getEquivalentConsumableMeasures(measure).map(
    ({ unitGroup, numVariants }) => {
      const numPat = numVariants.map((n) => escapeRegExp(n)).join('|');
      const unitPat = CONSUMABLE_UNIT_PATTERNS[unitGroup];
      return `(?:${numPat})\\s{0,2}(?:${unitPat})`;
    }
  );
  return new RegExp(
    `(?<![A-Za-z0-9\\p{L}.])(?:${branches.join('|')})(?:\\s{0,2}\\/\\s{0,2}${CONSUMABLE_CONTAINER_UNITS_PATTERN})?(?![A-Za-z0-9\\p{L}])`,
    'giu'
  );
}

function buildConsumableMeasureKnownTokens(
  measure: ParsedConsumableMeasure
): string[] {
  const unitLists: Record<ConsumableMeasureUnitGroup, readonly string[]> = {
    ml: ['ml', ' ml'],
    g: ['g', ' g', 'gr', ' gr', 'gram', ' gram', 'grams'],
    l: ['L', ' L', 'l', ' l', 'lít', ' lít', 'lit', ' liter', ' liters'],
    kg: ['kg', ' kg'],
  };
  const out = new Set<string>([measure.matchedText]);
  for (const { unitGroup, numVariants } of getEquivalentConsumableMeasures(
    measure
  )) {
    for (const num of numVariants) {
      for (const suffix of unitLists[unitGroup]) {
        out.add(`${num}${suffix}`);
      }
    }
  }
  return Array.from(out);
}

function hasConsumableMeasureToken(
  text: string,
  measure: ParsedConsumableMeasure
): boolean {
  if (!text) return false;
  const norm = text.normalize('NFC');
  return getEquivalentConsumableMeasures(measure).some(
    ({ unitGroup, numVariants }) => {
      const unitPat = CONSUMABLE_UNIT_PATTERNS[unitGroup];
      return numVariants.some((num) => hasMeasureToken(norm, num, unitPat));
    }
  );
}

function buildConsumableLocalizedTitle(
  locale: FormatLocale,
  prefixLabel: string,
  shouldPrependPrefix: boolean,
  brand: string,
  model: string,
  enSuffixLabel: string,
  shouldAppendEnSuffix: boolean,
  trailing: readonly string[]
): string {
  const parts: string[] = [];
  if (
    (locale === 'vi' || locale === 'cs') &&
    shouldPrependPrefix &&
    prefixLabel
  ) {
    parts.push(prefixLabel);
  }
  if (brand) parts.push(brand);
  if (model && model.toLowerCase() !== brand.toLowerCase()) {
    parts.push(model);
  }
  if (locale === 'en' && shouldAppendEnSuffix && enSuffixLabel) {
    parts.push(enSuffixLabel);
  }
  for (const token of trailing) {
    if (token) parts.push(token);
  }
  return collapseWhitespace(parts.join(' '), locale).trim();
}

type CosmeticsProductFormCode =
  | 'sunscreen'
  | 'micellar_water'
  | 'cleanser'
  | 'serum'
  | 'mask'
  | 'toner'
  | 'lotion'
  | 'scrub'
  | 'balm'
  | 'gel'
  | 'cream'
  | 'wash';

const COSMETICS_FORM_LABELS: Readonly<
  Record<CosmeticsProductFormCode, Readonly<Record<FormatLocale, string>>>
> = {
  sunscreen: { vi: 'Kem chống nắng', en: 'Sunscreen', cs: 'Opalovací krém' },
  micellar_water: {
    vi: 'Nước tẩy trang',
    en: 'Micellar Water',
    cs: 'Micelární voda',
  },
  cleanser: {
    vi: 'Sữa rửa mặt',
    en: 'Cleanser',
    cs: 'Čisticí přípravek',
  },
  serum: { vi: 'Serum', en: 'Serum', cs: 'Sérum' },
  mask: { vi: 'Mặt nạ', en: 'Mask', cs: 'Pleťová maska' },
  toner: { vi: 'Toner', en: 'Toner', cs: 'Tonikum' },
  lotion: { vi: 'Sữa dưỡng', en: 'Lotion', cs: 'Pleťové mléko' },
  scrub: { vi: 'Tẩy tế bào chết', en: 'Exfoliating Scrub', cs: 'Peeling' },
  balm: { vi: 'Sáp dưỡng', en: 'Balm', cs: 'Balzám' },
  gel: { vi: 'Gel dưỡng', en: 'Gel', cs: 'Gel' },
  cream: { vi: 'Kem dưỡng', en: 'Cream', cs: 'Krém' },
  wash: { vi: 'Sữa tắm', en: 'Wash', cs: 'Mycí gel' },
};

const COSMETICS_FORM_CODE_ALIASES: Readonly<
  Record<string, CosmeticsProductFormCode>
> = {
  sunscreen: 'sunscreen',
  sunblock: 'sunscreen',
  kem_chong_nang: 'sunscreen',
  opalovaci_krem: 'sunscreen',
  micellar_water: 'micellar_water',
  nuoc_tay_trang: 'micellar_water',
  micelarni_voda: 'micellar_water',
  cleanser: 'cleanser',
  facial_cleanser: 'cleanser',
  sua_rua_mat: 'cleanser',
  cistici_pripravek: 'cleanser',
  cistici_gel: 'cleanser',
  serum: 'serum',
  tinh_chat: 'serum',
  tinh_chat_serum: 'serum',
  mask: 'mask',
  mat_na: 'mask',
  pletova_maska: 'mask',
  toner: 'toner',
  nuoc_can_bang: 'toner',
  nuoc_can_bang_toner: 'toner',
  nuoc_hoa_hong: 'toner',
  tonikum: 'toner',
  lotion: 'lotion',
  sua_duong: 'lotion',
  sua_duong_lotion: 'lotion',
  pletove_mleko: 'lotion',
  scrub: 'scrub',
  exfoliating_scrub: 'scrub',
  tay_te_bao_chet: 'scrub',
  peeling: 'scrub',
  balm: 'balm',
  sap_duong: 'balm',
  balzam: 'balm',
  gel: 'gel',
  gel_duong: 'gel',
  cream: 'cream',
  kem_duong: 'cream',
  krem: 'cream',
  wash: 'wash',
  sua_tam: 'wash',
  gel_rua_mat_sua_tam: 'wash',
  myci_gel: 'wash',
};

const COSMETICS_FORM_RULES: ReadonlyArray<
  readonly [RegExp, CosmeticsProductFormCode]
> = [
  [
    /(?<![\p{L}\d])(?:kem\s+ch[oố]ng\s+n[aắ]ng|s[uữ]a\s+ch[oố]ng\s+n[aắ]ng|gel\s+ch[oố]ng\s+n[aắ]ng|x[iị]t\s+ch[oố]ng\s+n[aắ]ng|ch[oố]ng\s+n[aắ]ng|opalovac[ií]\s+kr[eé]m|sunscreen|sunblock|sun\s+(?:cream|fluid|milk|gel))(?![\p{L}\d])/iu,
    'sunscreen',
  ],
  [
    /(?<![\p{L}\d])(?:n[uư][oơớ]c\s+t[aẩ]y\s+trang|d[aầ]u\s+t[aẩ]y\s+trang|s[aá]p\s+t[aẩ]y\s+trang|t[aẩ]y\s+trang|micel[aá]rn[ií]\s+voda|micellar\s+water|cleansing\s+(?:water|oil|balm)|makeup\s+remover)(?![\p{L}\d])/iu,
    'micellar_water',
  ],
  [
    /(?<![\p{L}\d])(?:t[aẩ]y\s+t[eế]\s+b[aà]o\s+ch[eế]t|t[aẩ]y\s+da\s+ch[eế]t|exfoliating\s+scrub|(?:body|face|facial)\s+scrub|scrub|peeling)(?![\p{L}\d])/iu,
    'scrub',
  ],
  [
    /(?<![\p{L}\d])(?:s[uữ]a\s+t[aắ]m|gel\s+t[aắ]m|gel\s+r[uử]a\s+m[aặ]t|body\s+wash|shower\s+gel|myc[ií]\s+gel)(?![\p{L}\d])/iu,
    'wash',
  ],
  [
    /(?<![\p{L}\d])(?:s[uữ]a\s+r[uử]a\s+m[aặ]t|b[oọ]t\s+r[uử]a\s+m[aặ]t|[čc]istic[ií]\s+p[rř][ií]pravek|[čc]istic[ií]\s+gel|(?:facial|foaming)\s+cleanser|cleansing\s+foam|face\s+wash|cleanser)(?![\p{L}\d])/iu,
    'cleanser',
  ],
  [
    /(?<![\p{L}\d])(?:m[aặ]t\s+n[aạ]|ple[tť]ov[aá]\s+maska|sleeping\s+mask|clay\s+mask|sheet\s+mask|mask)(?![\p{L}\d])/iu,
    'mask',
  ],
  [
    /(?<![\p{L}\d])(?:n[uư][oơớ]c\s+hoa\s+h[oồ]ng|n[uư][oơớ]c\s+c[aâ]n\s+b[aằ]ng|tonikum|toner)(?![\p{L}\d])/iu,
    'toner',
  ],
  [
    /(?<![\p{L}\d])(?:tinh\s+ch[aấ]t|s[eé]rum|ampoule|essence)(?![\p{L}\d])/iu,
    'serum',
  ],
  [
    /(?<![\p{L}\d])(?:s[uữ]a\s+d[uư][oỡ]ng|d[uư][oỡ]ng\s+th[eể]|ple[tť]ov[eé]\s+ml[eé]ko|body\s+lotion|lotion|emulsion)(?![\p{L}\d])/iu,
    'lotion',
  ],
  [
    /(?<![\p{L}\d])(?:s[aá]p\s+d[uư][oỡ]ng|son\s+d[uư][oỡ]ng|balz[aá]m|lip\s+balm|balm)(?![\p{L}\d])/iu,
    'balm',
  ],
  [
    /(?<![\p{L}\d])(?:kem\s+d[uư][oỡ]ng|kem\s+m[aắ]t|kem\s+tr[iị]\s+m[uụ]n|kr[eé]m|moisturizer|cream)(?![\p{L}\d])/iu,
    'cream',
  ],
  [/(?<![\p{L}\d])(?:gel\s+d[uư][oỡ]ng|gel)(?![\p{L}\d])/iu, 'gel'],
  [/(?<![\p{L}\d])baume(?![\p{L}\d])/iu, 'balm'],
];

const COSMETICS_CATEGORY_PREFIX_PATTERNS: readonly RegExp[] = [
  new RegExp(
    `^(?:kem\\s+ch[oố]ng\\s+n[aắ]ng|s[uữ]a\\s+ch[oố]ng\\s+n[aắ]ng|gel\\s+ch[oố]ng\\s+n[aắ]ng|x[iị]t\\s+ch[oố]ng\\s+n[aắ]ng|opalovac[ií]\\s+kr[eé]m|sunscreen|sunblock)${RB}`,
    'iu'
  ),
  new RegExp(
    `^(?:n[uư][oơớ]c\\s+t[aẩ]y\\s+trang|d[aầ]u\\s+t[aẩ]y\\s+trang|s[aá]p\\s+t[aẩ]y\\s+trang|micel[aá]rn[ií]\\s+voda|micellar\\s+water)${RB}`,
    'iu'
  ),
  new RegExp(
    `^(?:t[aẩ]y\\s+t[eế]\\s+b[aà]o\\s+ch[eế]t|t[aẩ]y\\s+da\\s+ch[eế]t|exfoliating\\s+scrub|peeling)${RB}`,
    'iu'
  ),
  new RegExp(
    `^(?:s[uữ]a\\s+r[uử]a\\s+m[aặ]t|b[oọ]t\\s+r[uử]a\\s+m[aặ]t|gel\\s+r[uử]a\\s+m[aặ]t|[čc]istic[ií]\\s+p[rř][ií]pravek|[čc]istic[ií]\\s+gel|facial\\s+cleanser|cleanser)${RB}`,
    'iu'
  ),
  new RegExp(
    `^(?:s[uữ]a\\s+t[aắ]m|gel\\s+t[aắ]m|body\\s+wash|shower\\s+gel|myc[ií]\\s+gel)${RB}`,
    'iu'
  ),
  new RegExp(`^(?:m[aặ]t\\s+n[aạ]|ple[tť]ov[aá]\\s+maska|mask)${RB}`, 'iu'),
  new RegExp(
    `^(?:n[uư][oơớ]c\\s+hoa\\s+h[oồ]ng|n[uư][oơớ]c\\s+c[aâ]n\\s+b[aằ]ng(?:\\s*\\(toner\\))?|tonikum|toner)${RB}`,
    'iu'
  ),
  new RegExp(
    `^(?:tinh\\s+ch[aấ]t(?:\\s*\\(serum\\))?|s[eé]rum|serum)${RB}`,
    'iu'
  ),
  new RegExp(
    `^(?:s[uữ]a\\s+d[uư][oỡ]ng(?:\\s*\\(lotion\\))?|d[uư][oỡ]ng\\s+th[eể]|ple[tť]ov[eé]\\s+ml[eé]ko|lotion)${RB}`,
    'iu'
  ),
  new RegExp(`^(?:s[aá]p\\s+d[uư][oỡ]ng|balz[aá]m|balm)${RB}`, 'iu'),
  new RegExp(
    `^(?:kem\\s+d[uư][oỡ]ng(?:\\s+[aẩ]m)?|kem\\s+m[aắ]t|kr[eé]m|cream)${RB}`,
    'iu'
  ),
  new RegExp(`^(?:gel\\s+d[uư][oỡ]ng(?:\\s+[aẩ]m)?|gel)${RB}`, 'iu'),
];

const COSMETICS_EN_FORM_PRESENCE_RE: Readonly<
  Record<CosmeticsProductFormCode, RegExp>
> = {
  sunscreen:
    /(?<![\p{L}\d])(?:sunscreen|sunblock|sun\s+(?:cream|fluid|milk|gel))(?![\p{L}\d])/iu,
  micellar_water:
    /(?<![\p{L}\d])(?:micellar\s+water|cleansing\s+(?:water|oil|balm)|makeup\s+remover)(?![\p{L}\d])/iu,
  cleanser:
    /(?<![\p{L}\d])(?:cleanser|cleansing\s+foam|face\s+wash)(?![\p{L}\d])/iu,
  serum: /(?<![\p{L}\d])(?:serum|ampoule|essence)(?![\p{L}\d])/iu,
  mask: /(?<![\p{L}\d])mask(?![\p{L}\d])/iu,
  toner: /(?<![\p{L}\d])toner(?![\p{L}\d])/iu,
  lotion: /(?<![\p{L}\d])(?:lotion|emulsion)(?![\p{L}\d])/iu,
  scrub: /(?<![\p{L}\d])scrub(?![\p{L}\d])/iu,
  balm: /(?<![\p{L}\d])(?:balm|baume)(?![\p{L}\d])/iu,
  gel: /(?<![\p{L}\d])gel(?![\p{L}\d])/iu,
  cream: /(?<![\p{L}\d])(?:cream|moisturizer)(?![\p{L}\d])/iu,
  wash: /(?<![\p{L}\d])(?:wash|shower\s+gel)(?![\p{L}\d])/iu,
};

function parseSpfPa(raw: unknown): ParsedSpfPa | null {
  if (typeof raw !== 'string') return null;
  const clean = raw.slice(0, 64).normalize('NFC').trim();
  if (!clean) return null;

  const spfMatch =
    /(?<![\p{L}\d])spf\s*[:=]?\s*(\d{1,3})(\+)?(?![\p{L}\d+])/iu.exec(clean);
  let spfVal: number | null = null;
  let spfPlus = false;
  let spfToken = '';
  let matchedSpfText = '';
  if (spfMatch?.[1]) {
    const parsed = Number.parseInt(spfMatch[1], 10);
    if (Number.isInteger(parsed) && parsed >= 2 && parsed <= 100) {
      spfVal = parsed;
      spfPlus = Boolean(spfMatch[2]);
      spfToken = `SPF ${parsed}${spfPlus ? '+' : ''}`;
      matchedSpfText = spfMatch[0];
    }
  }

  const paMatch = /(?<![\p{L}\d])pa\s*[:=]?\s*(\+{1,4})(?![\p{L}\d+])/iu.exec(
    clean
  );
  const paPluses = paMatch?.[1] ?? '';
  const paToken = paPluses ? `PA${paPluses}` : '';
  const matchedPaText = paMatch?.[0] ?? '';

  if (!spfToken && !paToken) return null;
  return {
    spfVal,
    spfPlus,
    spfToken,
    paPluses,
    paToken,
    matchedSpfText,
    matchedPaText,
  };
}

function hasSpfToken(text: string, spfVal: number, spfPlus: boolean): boolean {
  if (!text) return false;
  const plusPart = spfPlus ? '\\+' : '';
  const re = new RegExp(
    `(?<![\\p{L}\\d])spf\\s*[:=]?\\s*${spfVal}${plusPart}(?![\\p{L}\\d+])`,
    'iu'
  );
  return re.test(text.normalize('NFC'));
}

function hasPaToken(text: string, paPluses: string): boolean {
  if (!text || !paPluses) return false;
  const re = new RegExp(
    `(?<![\\p{L}\\d])pa\\s*[:=]?\\s*\\+{${paPluses.length}}(?![\\p{L}\\d+])`,
    'iu'
  );
  return re.test(text.normalize('NFC'));
}

const COSMETICS_FACE_MASK_RE =
  /(?<![\p{L}\d])(?:kh[aẩ]u\s+trang|medical\s+mask|surgical\s+mask)(?![\p{L}\d])/iu;

function formatCosmeticsTitle(
  product: ProductDisplayTitleInput,
  locale: FormatLocale,
  brand: string,
  custom: CustomFields
): string {
  const cleanName = cleanConsumableName(product);
  const isFaceMask = COSMETICS_FACE_MASK_RE.test(cleanName);

  const explicitFormCode = lookupOwn(
    COSMETICS_FORM_CODE_ALIASES,
    normalizeConsumableLookupKey(ownProp(custom, 'product_form'))
  );
  const fallbackFormCode =
    !explicitFormCode && !isFaceMask
      ? matchFirstRule(cleanName, COSMETICS_FORM_RULES)?.value
      : undefined;
  const formCode =
    isFaceMask &&
    (explicitFormCode === 'sunscreen' || explicitFormCode === 'mask')
      ? undefined
      : (explicitFormCode ?? fallbackFormCode);

  const parsedCustomSpf = parseSpfPa(ownProp(custom, 'spf_pa'));
  const parsedNameSpf = parseSpfPa(cleanName);
  const spfVal = parsedCustomSpf?.spfVal ?? parsedNameSpf?.spfVal ?? null;
  const spfPlus =
    parsedCustomSpf?.spfVal !== null && parsedCustomSpf?.spfVal !== undefined
      ? parsedCustomSpf.spfPlus
      : (parsedNameSpf?.spfPlus ?? false);
  const spfToken = parsedCustomSpf?.spfToken || parsedNameSpf?.spfToken || '';
  const paPluses = parsedCustomSpf?.paPluses || parsedNameSpf?.paPluses || '';
  const paToken = parsedCustomSpf?.paToken || parsedNameSpf?.paToken || '';

  const parsedMeasure =
    parseConsumableMeasure(ownProp(custom, 'volume_ml_g'), locale) ??
    extractConsumableMeasure(cleanName, locale);

  const knownTokens = [
    parsedNameSpf?.matchedSpfText ?? '',
    parsedNameSpf?.matchedPaText ?? '',
    spfToken,
    paToken,
    ...(spfVal !== null
      ? [
          `SPF${spfVal}${spfPlus ? '+' : ''}`,
          `SPF ${spfVal}${spfPlus ? '+' : ''}`,
        ]
      : []),
    ...(parsedMeasure ? buildConsumableMeasureKnownTokens(parsedMeasure) : []),
  ].filter(Boolean);

  const model = resolveConsumableModelSegment(
    product,
    brand,
    knownTokens,
    COSMETICS_CATEGORY_PREFIX_PATTERNS,
    parsedMeasure ? [buildConsumableMeasureStripPattern(parsedMeasure)] : []
  );

  const formLabel = formCode ? COSMETICS_FORM_LABELS[formCode][locale] : '';
  const shouldPrependPrefix =
    Boolean(formLabel) && !hasTokenBoundary(model, formLabel);
  const shouldAppendEnSuffix =
    Boolean(formCode) &&
    Boolean(formLabel) &&
    !COSMETICS_EN_FORM_PRESENCE_RE[formCode!].test(model);

  const trailing: string[] = [];
  if (spfToken && (spfVal === null || !hasSpfToken(model, spfVal, spfPlus))) {
    trailing.push(spfToken);
  }
  if (paToken && !hasPaToken(model, paPluses)) {
    trailing.push(paToken);
  }
  if (parsedMeasure && !hasConsumableMeasureToken(model, parsedMeasure)) {
    trailing.push(parsedMeasure.formatted);
  }

  return buildConsumableLocalizedTitle(
    locale,
    formLabel,
    shouldPrependPrefix,
    brand,
    model,
    formLabel,
    shouldAppendEnSuffix,
    trailing
  );
}

type SupplementsDosageFormCode =
  | 'effervescent'
  | 'softgel'
  | 'capsule'
  | 'tablet'
  | 'liquid'
  | 'gummy'
  | 'powder'
  | 'drops'
  | 'spray';

const SUPPLEMENTS_DOSAGE_LABELS: Readonly<
  Record<SupplementsDosageFormCode, Readonly<Record<FormatLocale, string>>>
> = {
  effervescent: {
    vi: 'Viên sủi',
    en: 'Effervescent Tablet',
    cs: 'Šumivá tableta',
  },
  softgel: { vi: 'Viên nang mềm', en: 'Softgel', cs: 'Měkká tobolka' },
  capsule: { vi: 'Viên nang', en: 'Capsule', cs: 'Kapsle' },
  tablet: { vi: 'Viên nén', en: 'Tablet', cs: 'Tableta' },
  liquid: { vi: 'Dạng lỏng', en: 'Liquid', cs: 'Tekutá forma' },
  gummy: { vi: 'Kẹo dẻo', en: 'Gummy', cs: 'Žvýkací bonbóny' },
  powder: { vi: 'Dạng bột', en: 'Powder', cs: 'Prášek' },
  drops: { vi: 'Dạng nhỏ giọt', en: 'Drops', cs: 'Kapky' },
  spray: { vi: 'Dạng xịt', en: 'Spray', cs: 'Sprej' },
};

const SUPPLEMENTS_DOSAGE_CODE_ALIASES: Readonly<
  Record<string, SupplementsDosageFormCode>
> = {
  effervescent: 'effervescent',
  effervescent_tablet: 'effervescent',
  vien_sui: 'effervescent',
  sumiva_tableta: 'effervescent',
  softgel: 'softgel',
  vien_nang_mem: 'softgel',
  mekka_tobolka: 'softgel',
  capsule: 'capsule',
  vien_nang: 'capsule',
  kapsle: 'capsule',
  tablet: 'tablet',
  vien_nen: 'tablet',
  tableta: 'tablet',
  liquid: 'liquid',
  dang_long: 'liquid',
  dang_long_siro: 'liquid',
  tekuta_forma: 'liquid',
  gummy: 'gummy',
  keo_deo: 'gummy',
  zvykaci_bonbony: 'gummy',
  powder: 'powder',
  dang_bot: 'powder',
  prasek: 'powder',
  drops: 'drops',
  dang_nho_giot: 'drops',
  kapky: 'drops',
  spray: 'spray',
  dang_xit: 'spray',
  sprej: 'spray',
};

const SUPPLEMENTS_DOSAGE_RULES: ReadonlyArray<
  readonly [RegExp, SupplementsDosageFormCode]
> = [
  [
    /(?<![\p{L}\d])(?:vi[eê]n\s+s[uủ]i|c\s+s[uủ]i|[šs]umiv[aá]\s+tableta|effervescent(?:\s+tablet)?)(?![\p{L}\d])/iu,
    'effervescent',
  ],
  [
    /(?<![\p{L}\d])(?:vi[eê]n\s+nang\s+m[eề]m|nang\s+m[eề]m|m[eě]kk[aá]\s+tobolka|softgels?)(?![\p{L}\d])/iu,
    'softgel',
  ],
  [
    /(?<![\p{L}\d])(?:vi[eê]n\s+nang|kapsle|capsules?|veggie\s+caps?)(?![\p{L}\d])/iu,
    'capsule',
  ],
  [
    /(?<![\p{L}\d])(?:vi[eê]n\s+n[eé]n|vi[eê]n\s+nhai|vi[eê]n\s+ng[aậ]m|tableta|tablets?|caplets?|chewables?)(?![\p{L}\d])/iu,
    'tablet',
  ],
  [
    /(?<![\p{L}\d])(?:k[eẹ]o\s+d[eẻ]o|vi[eê]n\s+d[eẻ]o|[žz]v[yý]kac[ií]\s+bonb[oó]ny|gumm(?:y|ies))(?![\p{L}\d])/iu,
    'gummy',
  ],
  [
    /(?<![\p{L}\d])(?:d[aạ]ng\s+nh[oỏ]\s+gi[oọ]t|nh[oỏ]\s+gi[oọ]t|d[aạ]ng\s+gi[oọ]t|kapky|oral\s+drops|drops)(?![\p{L}\d])/iu,
    'drops',
  ],
  [
    /(?<![\p{L}\d])(?:d[aạ]ng\s+x[iị]t|x[iị]t\s+d[uư][oơớ]i\s+l[uư][oơỡ]i|sprej|oral\s+spray|spray)(?![\p{L}\d])/iu,
    'spray',
  ],
  [
    /(?<![\p{L}\d])(?:d[aạ]ng\s+b[oộ]t|b[oộ]t\s+pha|b[oộ]t\s+u[oố]ng|c[oố]m\s+pha|pr[aá][šs]ek|powder)(?![\p{L}\d])/iu,
    'powder',
  ],
  [
    /(?<![\p{L}\d])(?:d[aạ]ng\s+l[oỏ]ng|d[aạ]ng\s+n[uư][oơớ]c|d[aạ]ng\s+[oố]ng|n[uư][oơớ]c\s+u[oố]ng|tekut[aá]\s+forma|siro|syrup|liquid)(?![\p{L}\d])/iu,
    'liquid',
  ],
];

const SUPPLEMENTS_CATEGORY_PREFIX_PATTERNS: readonly RegExp[] = [
  new RegExp(
    `^(?:th[uự]c\\s+ph[aẩ]m\\s+b[aả]o\\s+v[eệ]\\s+s[uứ]c\\s+kh[oỏ]e|th[uự]c\\s+ph[aẩ]m\\s+ch[uứ]c\\s+n[aă]ng|th[uự]c\\s+ph[aẩ]m\\s+b[oổ]\\s+sung|tpbvsk|tpcn|dietary\\s+supplement|dopln[eě]k\\s+stravy)${RB}`,
    'iu'
  ),
  new RegExp(
    `^(?:vi[eê]n\\s+u[oố]ng|vi[eê]n\\s+s[uủ]i|vi[eê]n\\s+nang\\s+m[eề]m|vi[eê]n\\s+nang|vi[eê]n\\s+n[eé]n|k[eẹ]o\\s+d[eẻ]o|d[aạ]ng\\s+l[oỏ]ng(?:\\s*\\/\\s*siro)?|d[aạ]ng\\s+b[oộ]t|d[aạ]ng\\s+nh[oỏ]\\s+gi[oọ]t|d[aạ]ng\\s+x[iị]t)${RB}`,
    'iu'
  ),
  new RegExp(
    `^(?:[šs]umiv[aá]\\s+tableta|m[eě]kk[aá]\\s+tobolka|kapsle|tableta|tekut[aá]\\s+forma|[žz]v[yý]kac[ií]\\s+bonb[oó]ny|pr[aá][šs]ek|kapky|sprej)${RB}`,
    'iu'
  ),
];

const SUPPLEMENTS_EN_FORM_PRESENCE_RE: Readonly<
  Record<SupplementsDosageFormCode, RegExp>
> = {
  effervescent: /(?<![\p{L}\d])effervescent(?![\p{L}\d])/iu,
  softgel: /(?<![\p{L}\d])softgels?(?![\p{L}\d])/iu,
  capsule: /(?<![\p{L}\d])(?:capsules?|veggie\s+caps?)(?![\p{L}\d])/iu,
  tablet: /(?<![\p{L}\d])(?:tablets?|caplets?|chewables?)(?![\p{L}\d])/iu,
  liquid: /(?<![\p{L}\d])(?:liquid|syrup)(?![\p{L}\d])/iu,
  gummy: /(?<![\p{L}\d])gumm(?:y|ies)(?![\p{L}\d])/iu,
  powder: /(?<![\p{L}\d])powder(?![\p{L}\d])/iu,
  drops: /(?<![\p{L}\d])drops(?![\p{L}\d])/iu,
  spray: /(?<![\p{L}\d])spray(?![\p{L}\d])/iu,
};

const SUPPLEMENTS_GENERIC_PILL_PREFIX_RE = /^vi[eê]n\s+u[oố]ng(?![\p{L}\d])/iu;

/**
 * Collapses whitespace around `/` separators in linear time without regexes.
 */
function normalizeSlashSpacing(text: string): string {
  return text
    .split('/')
    .map((part) => part.trim())
    .join('/');
}

function parseServingSize(raw: unknown): string {
  if (typeof raw !== 'string') return '';
  const clean = normalizeSlashSpacing(
    raw
      .slice(0, MAX_CONSUMABLE_SERVING_LEN * 2)
      .normalize('NFC')
      .replace(/\s+/g, ' ')
  );
  if (!clean || clean.length > MAX_CONSUMABLE_SERVING_LEN) return '';
  if (!/\d/.test(clean)) return '';
  if (!/^[A-Za-z0-9\p{L}\s/.,+-]+$/u.test(clean)) return '';
  return clean;
}

function extractSupplementsServingSize(text: string): string {
  if (!text) return '';
  const dailyMatch =
    /(?<![\p{L}\d])(\d{1,2})\s{0,2}(vi[eê]n|gi[oọ]t|g[oó]i|[oố]ng|ml|mu[oỗ]ng|th[iì]a|nh[aá]t|capsules?|tablets?|softgels?|gummies|drops?|scoops?)\s{0,2}(?:\/\s{0,2}(?:ng[aà]y|day)|daily)(?![\p{L}\d])/iu.exec(
      text
    );
  if (dailyMatch?.[1] && dailyMatch[2]) {
    const n = Number.parseInt(dailyMatch[1], 10);
    if (Number.isInteger(n) && n >= 1 && n <= 20) {
      const unitLower = dailyMatch[2].toLowerCase();
      const isEnglish =
        /^(?:capsules?|tablets?|softgels?|gummies|drops?|scoops?)$/.test(
          unitLower
        );
      return isEnglish ? `${n} ${unitLower} daily` : `${n} ${unitLower}/ngày`;
    }
  }
  const perDoseMatch =
    /(?<![\p{L}\d])(\d{1,2})\s{0,2}(vi[eê]n|gi[oọ]t|g[oó]i|[oố]ng|ml|mu[oỗ]ng|th[iì]a|nh[aá]t|capsules?|tablets?|softgels?|gummies|drops?|scoops?)\s{0,2}\/\s{0,2}(?:l[aầ]n|dose)(?![\p{L}\d])/iu.exec(
      text
    );
  if (perDoseMatch?.[1] && perDoseMatch[2]) {
    const n = Number.parseInt(perDoseMatch[1], 10);
    if (Number.isInteger(n) && n >= 1 && n <= 20) {
      return `${n} ${perDoseMatch[2].toLowerCase()}/lần`;
    }
  }
  return '';
}

const SUPPLEMENTS_CONTAINER_UNITS_PATTERN =
  '(?:lon|h[oộ]p|l[oọ]|chai|g[oó]i|t[uú]i|b[iị]ch|h[uũ]|tu[yý]p|v[iỉ]|th[uù]ng|can|box(?:es)?|bottles?|packs?|jars?|tubes?|vials?|ampoules?|sachets?|pouches?|blisters?)';

const SUPPLEMENTS_EXACT_CONTAINER_UNIT_RE = new RegExp(
  `^${SUPPLEMENTS_CONTAINER_UNITS_PATTERN}$`,
  'iu'
);

const SUPPLEMENTS_CONTAINER_PREFIX_RE =
  /^(?:l[oọ]|h[oộ]p|chai|g[oó]i|t[uú]i|[oố]ng|v[iỉ]|h[uũ]|tu[yý]p|b[iị]ch|lon|th[uù]ng|box(?:es)?|bottles?|packs?|jars?|cans?|tubes?|vials?|ampoules?|sachets?|pouches?|blisters?|tins?|tubs?)(?:\s+of\s+|\s*[:-]\s*|\s+)(.+)$/iu;

const SUPPLEMENTS_COUNT_UNITS_PATTERN =
  '(?:vi[eê]n|g[oó]i|[oố]ng|gi[oọ]t|mu[oỗ]ng|th[iì]a|nh[aá]t|v[iỉ]|t[uú]i|h[oộ]p|l[oọ]|chai|capsules?|caps?|tablets?|tabs?|softgels?|sgs?|gumm(?:y|ies)|lozenges?|chews?|drops?|scoops?|pcs?|pieces?|count|ct|ks)';

const SUPPLEMENTS_TRAILING_COUNT_MARKER_RE =
  /(?:[-/+]|(?<![\p{L}\d])(?:vitamin|omega|coq|b|d3?|k2?|c|e))$/iu;

/**
 * Builds a regex to strip a known serving size token along with any attached
 * packaging container suffix (such as `/hộp`, `/lọ`, `/chai`, `/gói`, `/túi`),
 * preventing orphaned container fragments in the formatted title.
 */
function buildServingSizeStripPattern(servingSize: string): RegExp | null {
  const norm = normalizeSlashSpacing(
    servingSize.normalize('NFC').replace(/\s+/g, ' ')
  );
  if (!norm || norm.length > MAX_CONSUMABLE_SERVING_LEN) return null;

  const slashIdx = norm.lastIndexOf('/');
  const base =
    slashIdx > 0 &&
    SUPPLEMENTS_EXACT_CONTAINER_UNIT_RE.test(norm.slice(slashIdx + 1))
      ? norm.slice(0, slashIdx).trim()
      : norm;

  const patternBody = base
    .split('/')
    .map((part) => escapeRegExp(part).replace(/\s+/g, '\\s{0,2}'))
    .join('\\s{0,2}\\/\\s{0,2}');

  return new RegExp(
    `(?<![A-Za-z0-9\\p{L}.])(?:${patternBody})(?:\\s{0,2}\\/\\s{0,2}${SUPPLEMENTS_CONTAINER_UNITS_PATTERN})?(?![A-Za-z0-9\\p{L}])`,
    'giu'
  );
}

/**
 * Extracts the bare numeric count from a package serving size so a redundant
 * trailing bare count on the model name can be stripped before appending the
 * full serving size token. Daily/per-dose rates are excluded.
 */
function extractServingCountForBareStrip(servingSize: string): string {
  const norm = normalizeSlashSpacing(
    servingSize.normalize('NFC').replace(/\s+/g, ' ')
  );
  if (!norm) return '';
  if (/(?:\/(?:ng[aà]y|day|l[aầ]n|dose)|daily)(?![\p{L}\d])/iu.test(norm)) {
    return '';
  }
  const containerMatch = SUPPLEMENTS_CONTAINER_PREFIX_RE.exec(norm);
  const core = (containerMatch?.[1] ?? norm).trim();
  const match = new RegExp(
    `^(\\d{1,4})\\s{0,2}${SUPPLEMENTS_COUNT_UNITS_PATTERN}(?:\\s*\\/\\s*${SUPPLEMENTS_CONTAINER_UNITS_PATTERN})?$`,
    'iu'
  ).exec(core);
  if (match?.[1]) return match[1];
  if (containerMatch && /^\d{1,4}$/.test(core)) return core;
  return '';
}

/**
 * Strips a redundant trailing bare count `<N>` from a supplement model segment
 * unless it is immediately preceded by a nutrient/code marker or operator.
 */
function stripTrailingBareSupplementCount(
  model: string,
  count: string
): string {
  if (!model || !count || !/^\d{1,4}$/.test(count)) return model;
  const suffixRe = new RegExp(`\\s+${escapeRegExp(count)}$`);
  const match = suffixRe.exec(model);
  if (!match) return model;
  const prefix = model.slice(0, match.index).trimEnd();
  if (!prefix) return model;
  if (SUPPLEMENTS_TRAILING_COUNT_MARKER_RE.test(prefix)) return model;
  return cleanConsumableModelRemainder(prefix) || model;
}

function hasServingSizeToken(text: string, servingSize: string): boolean {
  if (!text || !servingSize) return false;
  const normText = normalizeSlashSpacing(text.normalize('NFC'));
  const normToken = normalizeSlashSpacing(
    servingSize.normalize('NFC').replace(/\s+/g, ' ')
  );
  if (hasTokenBoundary(normText, normToken)) return true;

  const containerMatch = SUPPLEMENTS_CONTAINER_PREFIX_RE.exec(normToken);
  if (containerMatch?.[1]) {
    const core = containerMatch[1].trim();
    if (core && hasTokenBoundary(normText, core)) return true;

    const countUnitMatch =
      /^(\d{1,5})(?:\s+([A-Za-z\p{L}][A-Za-z0-9\p{L}\s/.-]*))?$/u.exec(core);
    if (countUnitMatch?.[1]) {
      const count = escapeRegExp(countUnitMatch[1]);
      const unit = countUnitMatch[2]?.trim();
      if (unit) {
        const unitPat = escapeRegExp(unit).replace(/\s+/g, '\\s{0,2}');
        const re = new RegExp(
          `(?<![A-Za-z0-9\\p{L}])${count}\\s{0,2}${unitPat}(?![A-Za-z0-9\\p{L}])`,
          'iu'
        );
        if (re.test(normText)) return true;
      } else {
        const bareCountWithUnitRe = new RegExp(
          `(?<![A-Za-z0-9\\p{L}])${count}\\s{0,2}${SUPPLEMENTS_COUNT_UNITS_PATTERN}(?![A-Za-z0-9\\p{L}])`,
          'iu'
        );
        if (bareCountWithUnitRe.test(normText)) return true;
      }
    }
  }

  return false;
}

function formatSupplementsTitle(
  product: ProductDisplayTitleInput,
  locale: FormatLocale,
  brand: string,
  custom: CustomFields
): string {
  const cleanName = cleanConsumableName(product);

  const explicitDosageCode = lookupOwn(
    SUPPLEMENTS_DOSAGE_CODE_ALIASES,
    normalizeConsumableLookupKey(ownProp(custom, 'dosage_form'))
  );
  const fallbackDosageCode = !explicitDosageCode
    ? matchFirstRule(cleanName, SUPPLEMENTS_DOSAGE_RULES)?.value
    : undefined;
  const dosageCode = explicitDosageCode ?? fallbackDosageCode;
  const hadGenericViPillPrefix =
    !dosageCode && SUPPLEMENTS_GENERIC_PILL_PREFIX_RE.test(cleanName);

  const servingSize =
    parseServingSize(ownProp(custom, 'serving_size')) ||
    extractSupplementsServingSize(cleanName);
  const servingVariants = servingSize
    ? [servingSize, servingSize.replace(/\//g, ' / ')]
    : [];
  const servingStripRe = servingSize
    ? buildServingSizeStripPattern(servingSize)
    : null;

  let model = resolveConsumableModelSegment(
    product,
    brand,
    servingVariants,
    SUPPLEMENTS_CATEGORY_PREFIX_PATTERNS,
    servingStripRe ? [servingStripRe] : []
  );

  const bareCount = servingSize
    ? extractServingCountForBareStrip(servingSize)
    : '';
  if (servingSize && bareCount && !hasServingSizeToken(model, servingSize)) {
    model = stripTrailingBareSupplementCount(model, bareCount);
  }

  const prefixLabel = dosageCode
    ? SUPPLEMENTS_DOSAGE_LABELS[dosageCode][locale]
    : hadGenericViPillPrefix && locale === 'vi'
      ? 'Viên uống'
      : '';
  const shouldPrependPrefix =
    Boolean(prefixLabel) && !hasTokenBoundary(model, prefixLabel);
  const enSuffixLabel = dosageCode
    ? SUPPLEMENTS_DOSAGE_LABELS[dosageCode].en
    : '';
  const shouldAppendEnSuffix =
    Boolean(dosageCode) &&
    Boolean(enSuffixLabel) &&
    !SUPPLEMENTS_EN_FORM_PRESENCE_RE[dosageCode!].test(model);

  const trailing: string[] = [];
  if (servingSize && !hasServingSizeToken(model, servingSize)) {
    trailing.push(servingSize);
  }

  return buildConsumableLocalizedTitle(
    locale,
    prefixLabel,
    shouldPrependPrefix,
    brand,
    model,
    enSuffixLabel,
    shouldAppendEnSuffix,
    trailing
  );
}

type MotherBabyProductTypeCode =
  | 'formula_milk'
  | 'liquid_milk'
  | 'diaper'
  | 'feeding_bottle'
  | 'pacifier_teat'
  | 'baby_food';

const MOTHER_BABY_TYPE_LABELS: Readonly<
  Record<MotherBabyProductTypeCode, Readonly<Record<FormatLocale, string>>>
> = {
  formula_milk: {
    vi: 'Sữa bột',
    en: 'Infant Formula',
    cs: 'Kojenecké mléko',
  },
  liquid_milk: {
    vi: 'Sữa pha sẵn',
    en: 'Ready-to-Feed Milk',
    cs: 'Tekuté kojenecké mléko',
  },
  diaper: { vi: 'Tã bỉm', en: 'Diaper', cs: 'Plenky' },
  feeding_bottle: {
    vi: 'Bình sữa',
    en: 'Feeding Bottle',
    cs: 'Kojenecká láhev',
  },
  pacifier_teat: {
    vi: 'Ti giả & Núm ti',
    en: 'Pacifier & Teat',
    cs: 'Dudlík a savička',
  },
  baby_food: {
    vi: 'Thực phẩm ăn dặm',
    en: 'Baby Food',
    cs: 'Dětská výživa',
  },
};

const MOTHER_BABY_TYPE_CODE_ALIASES: Readonly<
  Record<string, MotherBabyProductTypeCode>
> = {
  formula_milk: 'formula_milk',
  sua_bot_cong_thuc: 'formula_milk',
  sua_bot: 'formula_milk',
  infant_formula: 'formula_milk',
  kojenecke_mleko: 'formula_milk',
  kojenecka_vyziva: 'formula_milk',
  liquid_milk: 'liquid_milk',
  sua_pha_san: 'liquid_milk',
  ready_to_feed_milk: 'liquid_milk',
  tekute_kojenecke_mleko: 'liquid_milk',
  diaper: 'diaper',
  ta_bim: 'diaper',
  plenky: 'diaper',
  feeding_bottle: 'feeding_bottle',
  binh_sua: 'feeding_bottle',
  kojenecka_lahev: 'feeding_bottle',
  pacifier_teat: 'pacifier_teat',
  ti_gia_num_ti: 'pacifier_teat',
  dudlik_a_savicka: 'pacifier_teat',
  baby_food: 'baby_food',
  thuc_pham_an_dam: 'baby_food',
  an_dam: 'baby_food',
  detska_vyziva: 'baby_food',
};

const MOTHER_BABY_TYPE_RULES: ReadonlyArray<
  readonly [RegExp, MotherBabyProductTypeCode]
> = [
  [
    /(?<![\p{L}\d])(?:ti\s+gi[aả]|ty\s+gi[aả]|n[uú]m\s+ti|n[uú]m\s+ty|dudl[ií]k(?:\s+a\s+savi[čc]ka)?|pacifier|teat|soother)(?![\p{L}\d])/iu,
    'pacifier_teat',
  ],
  [
    /(?<![\p{L}\d])(?:b[iì]nh\s+s[uữ]a|b[iì]nh\s+t[aậ]p\s+u[oố]ng|kojeneck[aá]\s+l[aá]hev|feeding\s+bottle|baby\s+bottle)(?![\p{L}\d])/iu,
    'feeding_bottle',
  ],
  [
    /(?<![\p{L}\d])(?:s[uữ]a\s+b[oộ]t\s+pha\s+s[aẵ]n|s[uữ]a\s+pha\s+s[aẵ]n|s[uữ]a\s+n[uư][oơớ]c|tekut[eé]\s+kojeneck[eé]\s+ml[eé]ko|ready[\s-]+to[\s-]+feed(?:\s+milk)?|liquid\s+milk)(?![\p{L}\d])/iu,
    'liquid_milk',
  ],
  [
    /(?<![\p{L}\d])(?:s[uữ]a\s+b[oộ]t(?:\s+c[oô]ng\s+th[uứ]c)?|s[uữ]a\s+c[oô]ng\s+th[uứ]c|s[uữ]a\s+non|s[uữ]a\s+b[aầ]u|kojeneck[eé]\s+ml[eé]ko|kojeneck[aá]\s+v[yý][žz]iva|infant\s+formula|formula\s+milk)(?![\p{L}\d])/iu,
    'formula_milk',
  ],
  [
    /(?<![\p{L}\d])(?:t[aã]\s+d[aá]n|t[aã]\s+qu[aầ]n|b[iỉ]m\s+d[aá]n|b[iỉ]m\s+qu[aầ]n|t[aã]\s+b[iỉ]m|mi[eế]ng\s+l[oó]t\s+s[oơ]\s+sinh|t[aã]\s+l[oó]t|b[iỉ]m|tã|plenky|diapers?|nappies|nappy)(?![\p{L}\d])/iu,
    'diaper',
  ],
  [
    /(?<![\p{L}\d])(?:b[oộ]t\s+[aă]n\s+d[aặ]m|ch[aá]o\s+[aă]n\s+d[aặ]m|b[aá]nh\s+[aă]n\s+d[aặ]m|th[uự]c\s+ph[aẩ]m\s+[aă]n\s+d[aặ]m|[aă]n\s+d[aặ]m|d[eě]tsk[aá]\s+v[yý][žz]iva|baby\s+food|baby\s+cereal|puree)(?![\p{L}\d])/iu,
    'baby_food',
  ],
];

const MOTHER_BABY_CATEGORY_PREFIX_PATTERNS: readonly RegExp[] = [
  new RegExp(
    `^(?:ti\\s+gi[aả]\\s*&\\s*n[uú]m\\s+ti|ti\\s+gi[aả]|ty\\s+gi[aả]|n[uú]m\\s+ti|n[uú]m\\s+ty|dudl[ií]k(?:\\s+a\\s+savi[čc]ka)?|pacifier\\s*&\\s*teat|pacifier)${RB}`,
    'iu'
  ),
  new RegExp(
    `^(?:b[iì]nh\\s+s[uữ]a|b[iì]nh\\s+t[aậ]p\\s+u[oố]ng|kojeneck[aá]\\s+l[aá]hev|feeding\\s+bottle)${RB}`,
    'iu'
  ),
  new RegExp(
    `^(?:s[uữ]a\\s+b[oộ]t\\s+pha\\s+s[aẵ]n|s[uữ]a\\s+pha\\s+s[aẵ]n|tekut[eé]\\s+kojeneck[eé]\\s+ml[eé]ko|ready[\\s-]+to[\\s-]+feed(?:\\s+milk)?)${RB}`,
    'iu'
  ),
  new RegExp(
    `^(?:s[uữ]a\\s+b[oộ]t(?:\\s+c[oô]ng\\s+th[uứ]c)?|s[uữ]a\\s+c[oô]ng\\s+th[uứ]c|kojeneck[eé]\\s+ml[eé]ko|kojeneck[aá]\\s+v[yý][žz]iva|infant\\s+formula|formula\\s+milk)${RB}`,
    'iu'
  ),
  new RegExp(
    `^(?:t[aã]\\s+d[aá]n|t[aã]\\s+qu[aầ]n|b[iỉ]m\\s+d[aá]n|b[iỉ]m\\s+qu[aầ]n|t[aã]\\s+b[iỉ]m|b[iỉ]m|tã|plenky|diapers?)${RB}`,
    'iu'
  ),
  new RegExp(
    `^(?:b[oộ]t\\s+[aă]n\\s+d[aặ]m|ch[aá]o\\s+[aă]n\\s+d[aặ]m|b[aá]nh\\s+[aă]n\\s+d[aặ]m|th[uự]c\\s+ph[aẩ]m\\s+[aă]n\\s+d[aặ]m|d[eě]tsk[aá]\\s+v[yý][žz]iva|baby\\s+food)${RB}`,
    'iu'
  ),
];

const MOTHER_BABY_EN_TYPE_PRESENCE_RE: Readonly<
  Record<MotherBabyProductTypeCode, RegExp>
> = {
  formula_milk:
    /(?<![\p{L}\d])(?:infant\s+formula|formula\s+milk)(?![\p{L}\d])/iu,
  liquid_milk:
    /(?<![\p{L}\d])(?:ready[\s-]+to[\s-]+feed|liquid\s+milk)(?![\p{L}\d])/iu,
  diaper: /(?<![\p{L}\d])(?:diapers?|nappies|nappy)(?![\p{L}\d])/iu,
  feeding_bottle:
    /(?<![\p{L}\d])(?:feeding\s+bottle|baby\s+bottle)(?![\p{L}\d])/iu,
  pacifier_teat: /(?<![\p{L}\d])(?:pacifier|teat|soother)(?![\p{L}\d])/iu,
  baby_food: /(?<![\p{L}\d])(?:baby\s+food|baby\s+cereal)(?![\p{L}\d])/iu,
};

const MOTHER_BABY_VI_SUBTYPE_PREFIX_RULES: Readonly<
  Partial<
    Record<MotherBabyProductTypeCode, ReadonlyArray<readonly [RegExp, string]>>
  >
> = {
  diaper: [
    [/^t[aã]\s+qu[aầ]n(?![\p{L}\d])/iu, 'Tã quần'],
    [/^t[aã]\s+d[aá]n(?![\p{L}\d])/iu, 'Tã dán'],
    [/^b[iỉ]m\s+qu[aầ]n(?![\p{L}\d])/iu, 'Bỉm quần'],
    [/^b[iỉ]m\s+d[aá]n(?![\p{L}\d])/iu, 'Bỉm dán'],
  ],
  baby_food: [
    [/^b[oộ]t\s+[aă]n\s+d[aặ]m(?![\p{L}\d])/iu, 'Bột ăn dặm'],
    [/^ch[aá]o\s+[aă]n\s+d[aặ]m(?![\p{L}\d])/iu, 'Cháo ăn dặm'],
    [/^b[aá]nh\s+[aă]n\s+d[aặ]m(?![\p{L}\d])/iu, 'Bánh ăn dặm'],
  ],
  pacifier_teat: [
    [/^n[uú]m\s+t[iy](?![\p{L}\d])/iu, 'Núm ti'],
    [/^t[iy]\s+gi[aả](?![\p{L}\d])/iu, 'Ti giả'],
  ],
};

function parseFormulaStageDigit(raw: unknown): string {
  if (typeof raw === 'number') {
    return Number.isInteger(raw) && raw >= 0 && raw <= 5 ? String(raw) : '';
  }
  if (typeof raw !== 'string') return '';
  const clean = raw.slice(0, 24).normalize('NFC').trim();
  const match = /^(?:s[oố]|stage|step|stupe[nň])?\s*([0-5])$/iu.exec(clean);
  return match?.[1] ?? '';
}

function extractFormulaStageFromText(
  text: string
): { readonly digit: string; readonly matchedText: string } | null {
  if (!text) return null;
  const re =
    /(?<![\p{L}\d])(?:s[oố]|stage|step|stupe[nň])\s{0,2}([0-5])(?![\p{L}\d])/giu;
  let m: RegExpExecArray | null;
  while ((m = re.exec(text)) !== null) {
    const start = m.index ?? 0;
    const prefix = text.slice(Math.max(0, start - 16), start);
    if (
      /(?:h[oộ]p|lon|g[oó]i|b[iị]ch|t[uú]i|th[uù]ng|size|c[oỡ])\s{0,2}$/iu.test(
        prefix
      )
    ) {
      continue;
    }
    if (m[1]) return { digit: m[1], matchedText: m[0] };
  }
  return null;
}

function formatFormulaStageToken(digit: string, locale: FormatLocale): string {
  if (!digit) return '';
  const prefix = locale === 'vi' ? 'Số' : locale === 'en' ? 'Stage' : 'Stupeň';
  return `${prefix} ${digit}`;
}

const FORMULA_STAGE_FOLLOWING_DISQUALIFIERS =
  '(?:hmo|g|gr|grams?|kg|mg|mcg|iu|ml|l|l[ií]t|lit|liters?|litres?|th[aá]ng|tu[oổ]i|n[aă]m|ng[aà]y|m|y|months?|years?|days?|m[eě]s[ií]c[uů]?|rok[uy]?|let|h[oộ]p|lon|g[oó]i|t[uú]i|b[iị]ch|chai|h[uũ]|tu[yý]p|can|box|pack|mi[eế]ng|pcs?|pieces?|ks|vi[eê]n|trong)';

function hasFormulaStageToken(text: string, digit: string): boolean {
  if (!text || !digit) return false;
  const norm = text.normalize('NFC');
  const escapedDigit = escapeRegExp(digit);
  const explicitRe = new RegExp(
    `(?<![\\p{L}\\d])(?:s[oố]|stage|step|stupe[nň])\\s*${escapedDigit}(?![\\p{L}\\d])`,
    'iu'
  );
  if (explicitRe.test(norm)) return true;

  if (/^[1-4]$/.test(digit)) {
    const standaloneRe = new RegExp(
      `(?:^|(?<![\\p{L}\\d.,/-])(?!trong\\s+)[\\p{L}][A-Za-z0-9\\p{L}]{0,31}\\+?\\s+)${escapedDigit}(?![A-Za-z0-9\\p{L}])(?![.,]\\d)(?!\\s*[-~]\\s*\\d)(?!\\s*\\+)(?!\\s*\\/\\s*\\d)(?!\\s{0,2}${FORMULA_STAGE_FOLLOWING_DISQUALIFIERS}(?![A-Za-z0-9\\p{L}]))`,
      'iu'
    );
    return standaloneRe.test(norm);
  }

  return false;
}

function parseClothingOrDiaperSize(
  raw: unknown
): { readonly sizeCode: string; readonly token: string } | null {
  if (typeof raw !== 'string') return null;
  const clean = raw.slice(0, 24).normalize('NFC').replace(/\s+/g, ' ').trim();
  const match =
    /^(?:(?:size|c[oỡ])(?: ?[:=] ?| )?)?(nb|xxxl|xxl|3xl|2xl|xl|xs|s|m|l)$/iu.exec(
      clean
    );
  if (!match?.[1]) return null;
  const code = match[1].toUpperCase();
  return { sizeCode: code, token: `Size ${code}` };
}

function parseDiaperCount(raw: unknown): number | null {
  const parsed = toPositiveFinite(raw);
  if (parsed === null || !Number.isInteger(parsed)) return null;
  if (parsed < 1 || parsed > 2000) return null;
  return parsed;
}

function extractDiaperCountFromText(
  text: string
): { readonly count: number; readonly matchedText: string } | null {
  if (!text) return null;
  const explicitMatch =
    /(?<![\p{L}\d.])(\d{1,3})\s{0,2}(?:mi[eế]ng|pcs?|pieces?|ks)(?![\p{L}\d])/iu.exec(
      text
    );
  if (explicitMatch?.[1]) {
    const n = Number.parseInt(explicitMatch[1], 10);
    if (Number.isInteger(n) && n >= 1 && n <= 500) {
      return { count: n, matchedText: explicitMatch[0] };
    }
  }
  return null;
}

function extractDiaperShorthand(text: string): {
  readonly sizeCode: string;
  readonly count: number;
  readonly matchedText: string;
} | null {
  if (!text) return null;
  const match =
    /(?<![\p{L}\d])(NB|XXXL|XXL|3XL|2XL|XL|S|M|L)\s{0,1}(\d{2,3})(?![\p{L}\d])/u.exec(
      text
    );
  if (!match?.[1] || !match[2]) return null;
  const count = Number.parseInt(match[2], 10);
  if (!Number.isInteger(count) || count < 10 || count > 300) return null;
  return { sizeCode: match[1], count, matchedText: match[0] };
}

function hasDiaperSizeToken(text: string, sizeCode: string): boolean {
  if (!text || !sizeCode) return false;
  const re = new RegExp(
    `(?<![\\p{L}\\d])(?:size|c[oỡ])\\s*[:=]?\\s*${escapeRegExp(sizeCode)}(?![\\p{L}\\d])`,
    'iu'
  );
  return re.test(text.normalize('NFC'));
}

function hasDiaperShorthandToken(
  text: string,
  sizeCode: string | null,
  count: number | null
): boolean {
  if (!text || !sizeCode || count === null) return false;
  const re = new RegExp(
    `(?<![\\p{L}\\d])${escapeRegExp(sizeCode)}\\s*${count}(?![\\p{L}\\d])`,
    'iu'
  );
  return re.test(text.normalize('NFC'));
}

const FORMULA_REDUNDANT_SUA_POWDER_RE =
  /(?<![\p{L}\d])(?:s[uữ]a\s+b[oộ]t(?:\s+c[oô]ng\s+th[uứ]c)?|s[uữ]a\s+c[oô]ng\s+th[uứ]c)(?![\p{L}\d])/giu;
const FORMULA_LEADING_SUA_RE =
  /^s[uữ]a\s+(?!(?:non|b[aầ]u|chua|t[uư][oơ]i|d[eê]|h[aạ]t|g[aạ]o|m[aá]t|[đd][aặ]c|[đd][aậ]u|n[uư][oơớ]c|t[aắ]m|r[uử]a)(?![\p{L}\d]))/iu;

function formatMotherBabyTitle(
  product: ProductDisplayTitleInput,
  locale: FormatLocale,
  brand: string,
  custom: CustomFields
): string {
  const cleanName = cleanConsumableName(product);

  const explicitTypeCode = lookupOwn(
    MOTHER_BABY_TYPE_CODE_ALIASES,
    normalizeConsumableLookupKey(ownProp(custom, 'product_type'))
  );
  const fallbackTypeCode = !explicitTypeCode
    ? matchFirstRule(cleanName, MOTHER_BABY_TYPE_RULES)?.value
    : undefined;
  const typeCode = explicitTypeCode ?? fallbackTypeCode;

  const isDiaper = typeCode === 'diaper';
  const stageFromCustom = !isDiaper
    ? parseFormulaStageDigit(ownProp(custom, 'formula_stage'))
    : '';
  const stageFromName =
    !isDiaper && !stageFromCustom
      ? extractFormulaStageFromText(cleanName)
      : null;
  const stageDigit = stageFromCustom || stageFromName?.digit || '';
  const stageToken = formatFormulaStageToken(stageDigit, locale);

  const rawWeightOrSize = ownProp(custom, 'weight_or_size');
  const sizeFromCustom = parseClothingOrDiaperSize(rawWeightOrSize);
  const measureFromCustom = !sizeFromCustom
    ? parseConsumableMeasure(rawWeightOrSize, locale)
    : null;
  const sizeFromNameMatch =
    !sizeFromCustom && !measureFromCustom
      ? /(?<![\p{L}\d])(?:size|c[oỡ])\s{0,2}[:=]?\s{0,2}(nb|xxxl|xxl|3xl|2xl|xl|xs|s|m|l)(?![\p{L}\d])/iu.exec(
          cleanName
        )
      : null;
  const sizeFromName = sizeFromNameMatch?.[1]
    ? {
        sizeCode: sizeFromNameMatch[1].toUpperCase(),
        token: `Size ${sizeFromNameMatch[1].toUpperCase()}`,
        matchedText: sizeFromNameMatch[0],
      }
    : null;

  const shorthand = isDiaper ? extractDiaperShorthand(cleanName) : null;
  const countFromCustom = parseDiaperCount(ownProp(custom, 'diaper_count'));
  const countFromName =
    isDiaper && countFromCustom === null
      ? extractDiaperCountFromText(cleanName)
      : null;
  const diaperCount =
    countFromCustom ?? countFromName?.count ?? shorthand?.count ?? null;

  const effectiveSize =
    sizeFromCustom ??
    (sizeFromName
      ? { sizeCode: sizeFromName.sizeCode, token: sizeFromName.token }
      : shorthand
        ? { sizeCode: shorthand.sizeCode, token: `Size ${shorthand.sizeCode}` }
        : null);

  const effectiveMeasure = !effectiveSize
    ? (measureFromCustom ?? extractConsumableMeasure(cleanName, locale))
    : null;

  const diaperCountToken =
    diaperCount !== null
      ? locale === 'vi'
        ? `${diaperCount} miếng`
        : locale === 'en'
          ? `${diaperCount} pcs`
          : `${diaperCount} ks`
      : '';

  const knownTokens = [
    stageFromName?.matchedText ?? '',
    ...(stageDigit
      ? [
          `Số ${stageDigit}`,
          `Stage ${stageDigit}`,
          `Step ${stageDigit}`,
          `Stupeň ${stageDigit}`,
        ]
      : []),
    sizeFromName?.matchedText ?? '',
    ...(effectiveSize
      ? [`Size ${effectiveSize.sizeCode}`, `Cỡ ${effectiveSize.sizeCode}`]
      : []),
    ...(effectiveMeasure
      ? buildConsumableMeasureKnownTokens(effectiveMeasure)
      : []),
    countFromName?.matchedText ?? '',
    ...(diaperCount !== null
      ? [
          `${diaperCount} miếng`,
          `${diaperCount} pcs`,
          `${diaperCount} pieces`,
          `${diaperCount} ks`,
        ]
      : []),
    shorthand?.matchedText ?? '',
  ].filter(Boolean);

  const measureNoisePatterns = effectiveMeasure
    ? [buildConsumableMeasureStripPattern(effectiveMeasure)]
    : [];

  let model = resolveConsumableModelSegment(
    product,
    brand,
    knownTokens,
    MOTHER_BABY_CATEGORY_PREFIX_PATTERNS,
    measureNoisePatterns
  );
  if (typeCode === 'formula_milk' && model) {
    const cleanedFormulaModel = model
      .replace(FORMULA_REDUNDANT_SUA_POWDER_RE, ' ')
      .replace(/\s+/g, ' ')
      .trim()
      .replace(FORMULA_LEADING_SUA_RE, '')
      .trim();
    model = cleanConsumableModelRemainder(cleanedFormulaModel) || model;
  }

  let prefixLabel = typeCode ? MOTHER_BABY_TYPE_LABELS[typeCode][locale] : '';
  if (locale === 'vi' && typeCode) {
    const viRules = MOTHER_BABY_VI_SUBTYPE_PREFIX_RULES[typeCode];
    if (viRules) {
      const subtype = matchFirstRule(cleanName, viRules);
      if (subtype) prefixLabel = subtype.value;
    }
  }
  const shouldPrependPrefix =
    Boolean(prefixLabel) && !hasTokenBoundary(model, prefixLabel);
  const enSuffixLabel = typeCode ? MOTHER_BABY_TYPE_LABELS[typeCode].en : '';
  const shouldAppendEnSuffix =
    Boolean(typeCode) &&
    Boolean(enSuffixLabel) &&
    !MOTHER_BABY_EN_TYPE_PRESENCE_RE[typeCode!].test(model);

  const shorthandLockedInModel = hasDiaperShorthandToken(
    model,
    effectiveSize?.sizeCode ?? null,
    diaperCount
  );

  const trailing: string[] = [];
  if (stageToken && !hasFormulaStageToken(model, stageDigit)) {
    trailing.push(stageToken);
  }
  if (
    effectiveSize &&
    !shorthandLockedInModel &&
    !hasDiaperSizeToken(model, effectiveSize.sizeCode)
  ) {
    trailing.push(effectiveSize.token);
  }
  if (effectiveMeasure && !hasConsumableMeasureToken(model, effectiveMeasure)) {
    trailing.push(effectiveMeasure.formatted);
  }
  if (
    diaperCountToken &&
    diaperCount !== null &&
    !shorthandLockedInModel &&
    !hasMeasureToken(model, String(diaperCount), 'mi[eế]ng|pcs?|pieces?|ks')
  ) {
    trailing.push(diaperCountToken);
  }

  return buildConsumableLocalizedTitle(
    locale,
    prefixLabel,
    shouldPrependPrefix,
    brand,
    model,
    enSuffixLabel,
    shouldAppendEnSuffix,
    trailing
  );
}

const MAX_SERVICE_INPUT_LEN = 1_024;
const MAX_SERVICE_MODEL_LEN = 200;
const MAX_SERVICE_OUTPUT_LEN = 260;

function boundServiceText(
  raw: unknown,
  maxLen = MAX_SERVICE_INPUT_LEN
): string {
  if (typeof raw !== 'string') return '';
  const trimmed = raw.trim().slice(0, maxLen);
  if (!trimmed) return '';
  return trimmed.normalize('NFC').replace(/\s+/g, ' ').trim();
}

function cleanServiceRemainder(text: string): string {
  if (!text) return '';
  return text
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/^[\s\-|/,.:;+]+/g, '')
    .replace(/(?<![\s\-|/,.:;])[\s\-|/,.:;]+$/g, '')
    .trim();
}

function buildServiceTitleBase(
  product: ProductDisplayTitleInput,
  brand: string,
  fallbackLine?: unknown
): string {
  const rawName = boundServiceText(readOwnProp(product, 'name'));
  const rawModelProp = readOwnString(product, 'model');
  const rawModel =
    rawModelProp && !UNKNOWN_BRAND_RE.test(rawModelProp.trim())
      ? boundServiceText(rawModelProp)
      : '';
  const rawFallback =
    typeof fallbackLine === 'string' &&
    !UNKNOWN_BRAND_RE.test(fallbackLine.trim())
      ? boundServiceText(fallbackLine, 128)
      : '';

  const nameRemainder = cleanServiceRemainder(
    stripLeadingBrand(rawName, brand)
  );
  const modelRemainder = cleanServiceRemainder(
    stripLeadingBrand(rawModel, brand)
  );
  const fallbackRemainder = cleanServiceRemainder(
    stripLeadingBrand(rawFallback, brand)
  );
  const body = nameRemainder || modelRemainder || fallbackRemainder;

  if (!body) return brand;
  if (brand && !hasTokenBoundary(body, brand)) {
    return `${brand} ${body}`;
  }
  return body;
}

function finalizeServiceTitle(
  base: string,
  trailing: readonly string[],
  locale: FormatLocale
): string {
  const boundedBase =
    trailing.length > 0
      ? clipBoundedText(base, MAX_SERVICE_MODEL_LEN)
      : clipBoundedText(base, MAX_SERVICE_OUTPUT_LEN);
  const parts = boundedBase ? [boundedBase, ...trailing] : [...trailing];
  const joined = collapseWhitespace(
    parts.filter(Boolean).join(' '),
    locale
  ).trim();
  return clipBoundedText(joined, MAX_SERVICE_OUTPUT_LEN);
}

type BankSavingsChannelCode = 'online' | 'counter';

const BANK_SAVINGS_CHANNEL_LABELS: Readonly<
  Record<BankSavingsChannelCode, Readonly<Record<FormatLocale, string>>>
> = {
  online: {
    vi: 'Online',
    en: 'Online',
    cs: 'Online',
  },
  counter: {
    vi: 'Tại quầy',
    en: 'Over-the-counter',
    cs: 'Na pobočce',
  },
};

const BANK_SAVINGS_CHANNEL_ALIASES: Readonly<
  Record<string, BankSavingsChannelCode>
> = {
  online: 'online',
  truc_tuyen: 'online',
  gui_truc_tuyen: 'online',
  ebanking: 'online',
  e_banking: 'online',
  counter: 'counter',
  tai_quay: 'counter',
  over_the_counter: 'counter',
  otc: 'counter',
  na_pobocce: 'counter',
};

const BANK_CHANNEL_ONLINE_PRESENCE_RE =
  /(?<![\p{L}\d])(?:online|tr[uự]c\s{1,2}tuy[eế]n|e-?banking)(?![\p{L}\d])/iu;
const BANK_CHANNEL_COUNTER_PRESENCE_RE =
  /(?<![\p{L}\d])(?:t[aạ]i\s{1,2}qu[aầ]y|over[\s-]{1,2}the[\s-]{1,2}counter|counter|na\s{1,2}pobo[čc]ce)(?![\p{L}\d])/iu;

function parseBankTermMonths(
  product: ProductDisplayTitleInput,
  custom: CustomFields
): number | null {
  const meta = readOwnRecord(product, 'metadata');
  const metaTerm = meta ? ownProp(meta, 'term_months') : undefined;
  for (const candidate of [
    ownProp(custom, 'tenor_months'),
    ownProp(custom, 'term_months'),
    metaTerm,
  ]) {
    const parsed = toPositiveFinite(candidate);
    if (
      parsed !== null &&
      Number.isInteger(parsed) &&
      parsed >= 1 &&
      parsed <= 120
    ) {
      return parsed;
    }
  }
  const rawTenorLabel = ownProp(custom, 'tenor_label');
  if (typeof rawTenorLabel === 'string') {
    const clean = boundServiceText(rawTenorLabel, 64);
    const monthsMatch = /^(\d{1,3})\s{0,2}(?:th[aá]ng|months?|m)$/iu.exec(
      clean
    );
    if (monthsMatch?.[1]) {
      const n = Number.parseInt(monthsMatch[1], 10);
      if (Number.isInteger(n) && n >= 1 && n <= 120) return n;
    }
    const yearsMatch = /^(\d{1,2})\s{0,2}(?:n[aă]m|years?|yrs?)$/iu.exec(clean);
    if (yearsMatch?.[1]) {
      const n = Number.parseInt(yearsMatch[1], 10) * 12;
      if (Number.isInteger(n) && n >= 1 && n <= 120) return n;
    }
  }
  return null;
}

function formatBankTermMonthsToken(
  months: number,
  locale: FormatLocale
): string {
  if (locale === 'vi') return `${months} tháng`;
  if (locale === 'en') {
    return `${months} ${months === 1 ? 'month' : 'months'}`;
  }
  if (months === 1) return '1 měsíc';
  if (months >= 2 && months <= 4) return `${months} měsíce`;
  return `${months} měsíců`;
}

function hasBankTermMonthsToken(text: string, months: number): boolean {
  if (!text) return false;
  const norm = text.normalize('NFC');
  const monthRe = new RegExp(
    `(?<![\\p{L}\\d.])${months}\\s{0,2}(?:th[aá]ng|months?|m[eě]s[ií]c(?:[uů]m|[uů]|e)?|m|t)(?![\\p{L}\\d])`,
    'iu'
  );
  if (monthRe.test(norm)) return true;
  if (months % 12 === 0) {
    const years = months / 12;
    const yearRe = new RegExp(
      `(?<![\\p{L}\\d.])${years}\\s{0,2}(?:n[aă]m|years?|yrs?|rok[uy]?|let)(?![\\p{L}\\d])`,
      'iu'
    );
    if (yearRe.test(norm)) return true;
  }
  return false;
}

function formatBankSavingsTitle(
  product: ProductDisplayTitleInput,
  locale: FormatLocale,
  brand: string,
  custom: CustomFields
): string {
  // One name per Item in a locale: the Vietnamese words of the stored name
  // (`Tiết kiệm VND 12 tháng`) read in the page language like the tenor and
  // channel added below (DOS/Rate#2635).
  const base = localizeBankSavingsText(
    buildServiceTitleBase(product, brand, ownProp(custom, 'product_line')),
    locale
  );
  if (!base) return '';

  const termMonths = parseBankTermMonths(product, custom);
  const channelCode = lookupOwn(
    BANK_SAVINGS_CHANNEL_ALIASES,
    normalizeConsumableLookupKey(
      ownProp(custom, 'account_type') ?? ownProp(custom, 'channel')
    )
  );

  const trailing: string[] = [];
  if (termMonths !== null && !hasBankTermMonthsToken(base, termMonths)) {
    trailing.push(formatBankTermMonthsToken(termMonths, locale));
  }
  if (channelCode) {
    const alreadyPresent =
      channelCode === 'online'
        ? BANK_CHANNEL_ONLINE_PRESENCE_RE.test(base)
        : BANK_CHANNEL_COUNTER_PRESENCE_RE.test(base);
    if (!alreadyPresent) {
      trailing.push(BANK_SAVINGS_CHANNEL_LABELS[channelCode][locale]);
    }
  }

  return finalizeServiceTitle(base, trailing, locale);
}

const TELECOM_SPEED_STR_RE =
  /^(\d{1,6}(?:[.,]\d{1,2})?)\s{0,2}(gbps|gb\/s|mbps|mb\/s|kbps|kb\/s)$/iu;

function resolveTelecomDownloadMbps(custom: CustomFields): number | null {
  const explicitMbps = toPositiveFinite(ownProp(custom, 'download_mbps'));
  if (explicitMbps !== null && explicitMbps >= 1 && explicitMbps <= 1_000_000) {
    return explicitMbps;
  }
  const rawSpeed = ownProp(custom, 'speed');
  if (typeof rawSpeed === 'string') {
    const clean = boundServiceText(rawSpeed, 64);
    const match = TELECOM_SPEED_STR_RE.exec(clean);
    if (match?.[1] && match[2]) {
      const val = toPositiveFinite(match[1]);
      if (val === null) return null;
      const unitLower = match[2].toLowerCase();
      if (unitLower.startsWith('g')) {
        const mbps = Math.round(val * 1000 * 1000) / 1000;
        return mbps >= 1 && mbps <= 1_000_000 ? mbps : null;
      }
      if (unitLower.startsWith('m')) {
        return val >= 1 && val <= 1_000_000 ? val : null;
      }
      const mbps = Math.round((val / 1000) * 1000) / 1000;
      return mbps >= 1 && mbps <= 1_000_000 ? mbps : null;
    }
  }
  return null;
}

function formatTelecomSpeedToken(mbps: number, locale: FormatLocale): string {
  if (mbps >= 1000 && mbps % 1000 === 0) {
    return `${formatPlainNumber(mbps / 1000, locale)}Gbps`;
  }
  return `${formatPlainNumber(mbps, locale)}Mbps`;
}

function hasServiceMeasureToken(
  text: string,
  numVariants: readonly string[],
  unitPattern: string
): boolean {
  if (!text || numVariants.length === 0) return false;
  const escaped = Array.from(new Set(numVariants.filter(Boolean))).map((n) =>
    escapeRegExp(n)
  );
  if (escaped.length === 0) return false;
  const re = new RegExp(
    `(?<![\\p{L}\\d.])(?:${escaped.join('|')})\\s{0,2}(?:${unitPattern})(?![\\p{L}\\d])`,
    'iu'
  );
  return re.test(text.normalize('NFC'));
}

function buildNumberFormatVariants(num: number): string[] {
  const en = formatPlainNumber(num, 'en');
  const cs = formatPlainNumber(num, 'cs');
  const groupedDot = Number.isInteger(num) ? num.toLocaleString('vi-VN') : en;
  const groupedComma = Number.isInteger(num) ? num.toLocaleString('en-US') : en;
  return Array.from(new Set([String(num), en, cs, groupedDot, groupedComma]));
}

function hasTelecomSpeedToken(text: string, mbps: number): boolean {
  if (!text) return false;
  if (
    hasServiceMeasureToken(text, buildNumberFormatVariants(mbps), 'mbps|mb\\/s')
  ) {
    return true;
  }
  if (mbps >= 1000) {
    const gbps = Math.round((mbps / 1000) * 1000) / 1000;
    if (
      hasServiceMeasureToken(
        text,
        buildNumberFormatVariants(gbps),
        'gbps|gb\\/s'
      )
    ) {
      return true;
    }
  }
  return false;
}

function cleanUnclosedServiceParenthesis(text: string): string {
  const lastOpen = findTrailingUnclosedParenIndex(text);
  if (lastOpen < 0) return text;
  if (!/\s/.test(text[lastOpen - 1] ?? '')) return text;

  const inner = text.slice(lastOpen + 1).trim();
  const prefix = text.slice(0, lastOpen).trimEnd();
  if (!prefix) return text;

  if (/^\d+(?:[.,]\d+)?\s*(?:Mbps|Gbps|Kbps|GB|TB)$/iu.test(inner)) {
    return `${prefix} (${inner})`;
  }
  return cleanServiceRemainder(prefix) || prefix;
}

function formatInternetTelecomTitle(
  product: ProductDisplayTitleInput,
  locale: FormatLocale,
  brand: string,
  custom: CustomFields
): string {
  const base = cleanUnclosedServiceParenthesis(
    buildServiceTitleBase(product, brand, ownProp(custom, 'package_code'))
  );
  if (!base) return '';

  const downloadMbps = resolveTelecomDownloadMbps(custom);
  const trailing: string[] = [];
  if (downloadMbps !== null && !hasTelecomSpeedToken(base, downloadMbps)) {
    trailing.push(formatTelecomSpeedToken(downloadMbps, locale));
  }

  return finalizeServiceTitle(base, trailing, locale);
}

type IssuerNetworkLabel = 'Visa' | 'Mastercard' | 'JCB' | 'Amex' | 'NAPAS';
type BankTierLabel =
  | 'Classic'
  | 'Gold'
  | 'Titanium'
  | 'Platinum'
  | 'Signature'
  | 'World'
  | 'Infinite';

const ISSUER_NETWORK_LABELS: Readonly<Record<string, IssuerNetworkLabel>> = {
  visa: 'Visa',
  mastercard: 'Mastercard',
  master_card: 'Mastercard',
  jcb: 'JCB',
  amex: 'Amex',
  american_express: 'Amex',
  napas: 'NAPAS',
};

const ISSUER_NETWORK_PRESENCE_RE: Readonly<Record<IssuerNetworkLabel, RegExp>> =
  {
    Visa: /(?<![\p{L}\d])visa(?![\p{L}\d])/iu,
    Mastercard: /(?<![\p{L}\d])master\s{0,2}card(?![\p{L}\d])/iu,
    JCB: /(?<![\p{L}\d])jcb(?![\p{L}\d])/iu,
    Amex: /(?<![\p{L}\d])(?:amex|american\s{1,2}express)(?![\p{L}\d])/iu,
    NAPAS: /(?<![\p{L}\d])napas(?![\p{L}\d])/iu,
  };

const BANK_TIER_LABELS: Readonly<Record<string, BankTierLabel>> = {
  classic: 'Classic',
  hang_chuan: 'Classic',
  gold: 'Gold',
  hang_vang: 'Gold',
  titanium: 'Titanium',
  platinum: 'Platinum',
  signature: 'Signature',
  world: 'World',
  infinite: 'Infinite',
};

const BANK_TIER_PRESENCE_RE: Readonly<Record<BankTierLabel, RegExp>> = {
  Classic: /(?<![\p{L}\d])(?:classic|h[aạ]ng\s{1,2}chu[aẩ]n)(?![\p{L}\d])/iu,
  Gold: /(?<![\p{L}\d])(?:gold|h[aạ]ng\s{1,2}v[aà]ng)(?![\p{L}\d])/iu,
  Titanium: /(?<![\p{L}\d])titanium(?![\p{L}\d])/iu,
  Platinum: /(?<![\p{L}\d])platinum(?![\p{L}\d])/iu,
  Signature: /(?<![\p{L}\d])signature(?![\p{L}\d])/iu,
  World: /(?<![\p{L}\d])world(?![\p{L}\d])/iu,
  Infinite: /(?<![\p{L}\d])infinite(?![\p{L}\d])/iu,
};

function formatIssuerOfferTitle(
  product: ProductDisplayTitleInput,
  locale: FormatLocale,
  brand: string,
  custom: CustomFields
): string {
  const base = buildServiceTitleBase(product, brand);
  if (!base) return '';

  const network = lookupOwn(
    ISSUER_NETWORK_LABELS,
    normalizeConsumableLookupKey(ownProp(custom, 'card_network'))
  );
  const tier = lookupOwn(
    BANK_TIER_LABELS,
    normalizeConsumableLookupKey(ownProp(custom, 'card_tier'))
  );

  const trailing: string[] = [];
  if (network && !ISSUER_NETWORK_PRESENCE_RE[network].test(base)) {
    trailing.push(network);
  }
  if (tier && !BANK_TIER_PRESENCE_RE[tier].test(base)) {
    trailing.push(tier);
  }

  return finalizeServiceTitle(base, trailing, locale);
}

function normalizeVpsStorageType(raw: unknown): string {
  if (typeof raw !== 'string') return '';
  const clean = normalizeConsumableLookupKey(raw);
  if (!clean) return '';
  if (clean.includes('nvme')) return 'NVMe';
  if (clean.includes('ssd')) return 'SSD';
  if (clean.includes('hdd')) return 'HDD';
  return '';
}

function hasVpsVcpuToken(text: string, vcpu: number): boolean {
  if (!text) return false;
  const re = new RegExp(
    `(?<![\\p{L}\\d.])${vcpu}\\s{0,2}(?:vcpu|cores?|cpu|nh[aâ]n)(?![\\p{L}\\d])`,
    'iu'
  );
  return re.test(text.normalize('NFC'));
}

function hasVpsRamToken(
  text: string,
  ramGb: number,
  storageGb: number | null
): boolean {
  if (!text) return false;
  const norm = text.normalize('NFC');
  const variants = buildNumberFormatVariants(ramGb)
    .map((n) => escapeRegExp(n))
    .join('|');
  const explicitRamRe = new RegExp(
    `(?<![\\p{L}\\d.])(?:(?:${variants})\\s{0,2}(?:gb|mb)\\s{0,2}(?:ram|ddr[345]?|ecc)|ram\\s{0,2}[:=-]?\\s{0,2}(?:${variants})\\s{0,2}(?:gb|mb))(?![\\p{L}\\d])`,
    'iu'
  );
  if (explicitRamRe.test(norm)) return true;
  if (ramGb < 1) {
    const mb = Math.round(ramGb * 1024);
    if (hasServiceMeasureToken(norm, buildNumberFormatVariants(mb), 'mb')) {
      return true;
    }
  }
  if (storageGb === null || ramGb !== storageGb) {
    const gbVariants = buildNumberFormatVariants(ramGb)
      .map((n) => escapeRegExp(n))
      .join('|');
    const standaloneRe = new RegExp(
      `(?<![\\p{L}\\d.])(?:${gbVariants})\\s{0,2}gb(?!\\s{0,2}(?:bandwidth|transfer|traffic))(?![\\p{L}\\d])`,
      'iu'
    );
    if (standaloneRe.test(norm)) return true;
  }
  return false;
}

function hasVpsStorageToken(text: string, storageGb: number): boolean {
  if (!text) return false;
  const norm = text.normalize('NFC');
  if (
    hasServiceMeasureToken(norm, buildNumberFormatVariants(storageGb), 'gb')
  ) {
    return true;
  }
  if (storageGb >= 1024 && storageGb % 1024 === 0) {
    const tb = storageGb / 1024;
    if (hasServiceMeasureToken(norm, buildNumberFormatVariants(tb), 'tb')) {
      return true;
    }
  }
  return false;
}

function formatVpsHostingTitle(
  product: ProductDisplayTitleInput,
  locale: FormatLocale,
  brand: string,
  custom: CustomFields
): string {
  const base = buildServiceTitleBase(product, brand);
  if (!base) return '';

  const rawVcpu = toPositiveFinite(ownProp(custom, 'vcpu'));
  const vcpu =
    rawVcpu !== null &&
    Number.isInteger(rawVcpu) &&
    rawVcpu >= 1 &&
    rawVcpu <= 256
      ? rawVcpu
      : null;

  const rawRam = toPositiveFinite(ownProp(custom, 'ram_gb'));
  const ramGb =
    rawRam !== null && rawRam >= 0.25 && rawRam <= 2048 ? rawRam : null;

  const rawStorage = toPositiveFinite(ownProp(custom, 'storage_gb'));
  const storageGb =
    rawStorage !== null && rawStorage >= 1 && rawStorage <= 65536
      ? rawStorage
      : null;
  const storageType = normalizeVpsStorageType(ownProp(custom, 'storage_type'));

  const trailing: string[] = [];
  if (vcpu !== null && !hasVpsVcpuToken(base, vcpu)) {
    trailing.push(`${vcpu} vCPU`);
  }
  if (ramGb !== null && !hasVpsRamToken(base, ramGb, storageGb)) {
    trailing.push(`${formatPlainNumber(ramGb, locale)}GB RAM`);
  }
  if (storageGb !== null && !hasVpsStorageToken(base, storageGb)) {
    const cap =
      storageGb >= 1024 && storageGb % 1024 === 0
        ? `${formatPlainNumber(storageGb / 1024, locale)}TB`
        : `${formatPlainNumber(storageGb, locale)}GB`;
    trailing.push(storageType ? `${cap} ${storageType}` : cap);
  }

  return finalizeServiceTitle(base, trailing, locale);
}

// Vietnamese words without diacritics that a name can carry (`2 trong 1`).
const VI_UNACCENTED_WORDS = new Set([
  'trong',
  'voi',
  'hop',
  'goi',
  'vien',
  'mieng',
  'chai',
  'tui',
  'lon',
  'cho',
  'va',
  'bao',
  'da',
  'nam',
  'tpbvsk',
  'hoa',
  'anh',
  'tinh',
  'dau',
  'sua',
  'thao',
  'kem',
  'nuoc',
  'dich',
  'duong',
  'chiet',
  'xuat',
  'chong',
  'nang',
  'thuoc',
  'dung',
  'trang',
  'sung',
  'tia',
  'ong',
  'chua',
  'tang',
  'cuong',
  'suc',
  'khoe',
  'tro',
  'giam',
  'tri',
  'ngua',
  'mun',
  'rua',
]);

// Count plus unit: `30 viên` reads `30 pcs` / `30 ks` off the page.
const VI_COUNT_UNIT_RE =
  /(?<![\p{L}\p{M}\d.,])(\d+(?:\s?\+\s?\d+)?(?:[.,]\d+)?)\s?(viên|ống|gói|miếng|tờ|túi|bao|chai|lon|tuổi|v)(?![\p{L}\p{M}\d])/giu;

const VI_COUNT_UNIT_LABELS: Readonly<
  Record<string, Readonly<Record<'en' | 'cs', string>>>
> = {
  viên: { en: 'pcs', cs: 'ks' },
  v: { en: 'pcs', cs: 'ks' },
  ống: { en: 'ampoules', cs: 'ampulí' },
  gói: { en: 'sachets', cs: 'sáčků' },
  miếng: { en: 'pcs', cs: 'ks' },
  tờ: { en: 'sheets', cs: 'listů' },
  túi: { en: 'bags', cs: 'sáčků' },
  bao: { en: 'pcs', cs: 'ks' },
  chai: { en: 'bottles', cs: 'lahví' },
  lon: { en: 'cans', cs: 'plechovek' },
  tuổi: { en: 'years', cs: 'let' },
};

// Colour words in camera names (`Combo Đen`).
const VI_CAMERA_COLORS: Readonly<
  Record<string, Readonly<Record<'en' | 'cs', string>>>
> = {
  đen: { en: 'Black', cs: 'Černá' },
  trắng: { en: 'White', cs: 'Bílá' },
  xám: { en: 'Gray', cs: 'Šedá' },
  đỏ: { en: 'Red', cs: 'Červená' },
  xanh: { en: 'Blue', cs: 'Modrá' },
  vàng: { en: 'Yellow', cs: 'Žlutá' },
  hồng: { en: 'Pink', cs: 'Růžová' },
  tím: { en: 'Purple', cs: 'Fialová' },
  bạc: { en: 'Silver', cs: 'Stříbrná' },
  nâu: { en: 'Brown', cs: 'Hnědá' },
  cam: { en: 'Orange', cs: 'Oranžová' },
};

// Czech words the unit table writes that have an acute vowel only, so a second
// pass over a finished title does not take them for Vietnamese.
const CS_KEPT_WORDS = new Set(['ampulí', 'lahví']);

function foldVietnamese(text: string): string {
  return text
    .normalize('NFD')
    .replace(/\p{M}+/gu, '')
    .replace(/đ/g, 'd')
    .replace(/Đ/g, 'D')
    .normalize('NFC');
}

/** True when a title still has a Vietnamese letter or a Vietnamese word. */
function hasVietnameseWord(text: string): boolean {
  if (isVietnamese(text)) return true;
  // `gói` and `túi` have acute vowels only, which Czech uses too.
  if (new RegExp(VI_COUNT_UNIT_RE.source, 'iu').test(text)) return true;
  for (const m of text.matchAll(/[\p{L}\p{M}]+/gu)) {
    if (VI_UNACCENTED_WORDS.has(m[0].toLowerCase())) return true;
  }
  return false;
}

/**
 * The words of a name that are not Vietnamese. A word is Vietnamese when it
 * holds any accented letter or is a known unaccented Vietnamese word. A short
 * Latin word stays even next to a Vietnamese one (`Centrum Men Viên uống`), so
 * sibling variants keep distinct titles.
 */
function dropVietnameseWords(text: string, colors: boolean, lang: 'en' | 'cs') {
  const words: Array<{ word: string; start: number; end: number }> = [];
  for (const m of text.matchAll(/[\p{L}\p{M}]+/gu)) {
    words.push({
      word: m[0],
      start: m.index ?? 0,
      end: (m.index ?? 0) + m[0].length,
    });
  }
  const color = (w: string): string | null => {
    if (!colors) return null;
    const hit = ownProp(VI_CAMERA_COLORS, w.toLowerCase());
    return typeof hit === 'object' && hit
      ? ((hit as Record<string, string>)[lang] ?? null)
      : null;
  };
  const vi = words.map(
    ({ word }) =>
      color(word) === null &&
      !CS_KEPT_WORDS.has(word.toLowerCase()) &&
      (isVietnamese(word) ||
        // An acute-only word (`gói`) is Vietnamese unless it holds a Czech letter.
        (/\P{ASCII}/u.test(word) && !/[ěščřžůďťň]/i.test(word)) ||
        VI_UNACCENTED_WORDS.has(word.toLowerCase()))
  );
  // `Y Tế` (medical): the lone `Y` is Vietnamese only before `Tế`.
  words.forEach(({ word }, i) => {
    if (word === 'Y' && words[i + 1]?.word.toLowerCase() === 'tế') vi[i] = true;
  });
  let out = '';
  let at = 0;
  words.forEach(({ word, start, end }, i) => {
    out += text.slice(at, start);
    const c = color(word);
    out += c ?? (vi[i] ? '' : word);
    at = end;
  });
  return out + text.slice(at);
}

/**
 * Consumable and camera names are a brand plus a Vietnamese description. On en
 * and cs the page title may not hold Vietnamese (DOS/Rate#2871): the brand
 * (diacritics folded), the category noun the builder wrote (before the brand),
 * the Latin words of the name (`Amfagold Cordy Plus`) and the size
 * (`30 pcs`) stay, and the Vietnamese words go. A name with no Vietnamese is
 * returned untouched, and vi is never changed.
 */
function withoutVietnamese(
  title: string,
  locale: FormatLocale,
  brand: string,
  colors: boolean
): string {
  if (locale === 'vi' || !title || !hasVietnameseWord(title)) return title;
  const lang = locale === 'cs' ? 'cs' : 'en';
  const text = title.normalize('NFC');
  const cleanBrand = brand.normalize('NFC');
  // A brand with Vietnamese letters is found with or without its diacritics, so
  // a title that was already folded is read the same way.
  const foldedBrand = foldVietnamese(cleanBrand).toLowerCase();
  const at = cleanBrand
    ? isVietnamese(cleanBrand)
      ? foldVietnamese(text).toLowerCase().indexOf(foldedBrand)
      : text.toLowerCase().indexOf(cleanBrand.toLowerCase())
    : -1;
  const head = at >= 0 ? text.slice(0, at) : '';
  const rawBrand = at >= 0 ? text.slice(at, at + cleanBrand.length) : '';
  // Only Vietnamese letters are folded: `Nestlé` and `Värna` stay as they are.
  const shownBrand = isVietnamese(rawBrand)
    ? foldVietnamese(rawBrand)
    : rawBrand;
  let rest = at >= 0 ? text.slice(at + cleanBrand.length) : text;
  // The brand written twice in a row (`An Tam An Tam UV`) stands once.
  const leading = rest.length - rest.trimStart().length;
  if (
    at >= 0 &&
    foldedBrand &&
    foldVietnamese(
      rest.slice(leading, leading + cleanBrand.length)
    ).toLowerCase() === foldedBrand
  ) {
    rest = rest.slice(leading + cleanBrand.length);
  }
  // Sizes first, so the unit words are not taken for Vietnamese. Each one is
  // parked as a private-use marker while the words are dropped.
  const units: string[] = [];
  rest = rest.replace(VI_COUNT_UNIT_RE, (_m, count: string, unit: string) => {
    const label = safeGetOwn(VI_COUNT_UNIT_LABELS, unit.toLowerCase());
    const word = isPlainRecord(label) ? readOwnString(label, lang) : '';
    units.push(`${count} ${word}`.trim());
    return `\uE000${units.length - 1}\uE000`;
  });
  // `2 trong 1` is "2 in 1".
  rest = rest.replace(
    /(?<![\p{L}\p{M}\d.,])(\d{1,3}) trong (\d{1,3})(?![\p{L}\p{M}\d])/giu,
    (_m, a: string, b: string) => (lang === 'cs' ? `${a}v${b}` : `${a}-in-${b}`)
  );
  // `Số 1` is the formula stage.
  rest = rest.replace(
    /(?<![\p{L}\p{M}])số(?= \d)/giu,
    lang === 'cs' ? 'Stupeň' : 'Stage'
  );
  rest = rest.replace(
    /(?<![\p{L}\p{M}])ngày(?![\p{L}\p{M}])/giu,
    lang === 'cs' ? 'den' : 'day'
  );
  rest = dropVietnameseWords(rest, colors, lang)
    .replace(/\uE000(\d+)\uE000/g, (_m, i: string) => units[Number(i)] ?? '')
    .replace(/\(\s*\)/g, ' ')
    .replace(/(?<=^|\s)[|/&+,;:-]+(?=\s|$)/g, ' ')
    .replace(/(?<=^|\s)\/+(?=[\p{L}\d])/gu, '')
    .replace(/\s+/g, ' ')
    .trim();
  return collapseWhitespace(
    `${head}${shownBrand} ${dropRepeatedTail(dropRepeatedSize(rest))}`,
    locale
  ).trim();
}

const TRANSLATED_SIZE_RE =
  /(?<![\p{L}\p{M}\d.,])\d+(?:[.,]\d+)? (?:pcs|ks|ampoules|ampulí|sachets|sáčků|bags|sheets|listů|bottles|lahví|cans|plechovek|years|let)(?:\/(?:day|den))?(?![\p{L}\p{M}])/giu;

/** The same size twice (`120 pcs ... 120 pcs`) keeps its first mention. */
function dropRepeatedSize(text: string): string {
  const seen = new Set<string>();
  return text
    .replace(TRANSLATED_SIZE_RE, (size) => {
      const key = size.toLowerCase();
      if (seen.has(key)) return '';
      seen.add(key);
      return size;
    })
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * A size the builder already wrote reads twice once its unit is translated
 * (`2 pcs/day 2 pcs/day`), so a tail of up to four words that repeats the
 * words before it is dropped. Re-formatting a title stays stable.
 */
function dropRepeatedTail(text: string): string {
  const words = text.split(' ');
  for (let k = Math.min(4, Math.floor(words.length / 2)); k >= 1; k--) {
    const tail = words.slice(-k).join(' ');
    if (tail && tail === words.slice(-2 * k, -k).join(' ')) {
      return words.slice(0, -k).join(' ');
    }
  }
  return text;
}

/**
 * Formats a localized display title for appliance categories (`tvs`,
 * `air-conditioners`, `refrigerators`, `washing-machines`, `air-purifiers`),
 * computing/imaging categories (`laptops`, `monitors`, `cameras`), consumer
 * electronics categories (`tablets`, `smartwatches`, `earbuds`), consumable
 * categories (`cosmetics`, `supplements`, `mother-baby`), and service
 * categories (`bank-savings`, `internet-telecom`, `credit-cards`,
 * `vps-hosting`) across `vi`, `en`, and `cs`. Unsupported categories return
 * `product.name` unchanged.
 */
export function formatProductDisplayTitle(
  product: ProductDisplayTitleInput | null | undefined,
  locale?: string | null,
  options?: FormatProductDisplayTitleOptions
): string {
  if (!isPlainRecord(product)) return '';
  const rawName = readOwnString(product, 'name');
  const rawCategorySlugOverride = readOwnProp(options, 'categorySlug');
  const categorySlugOverride =
    typeof rawCategorySlugOverride === 'string'
      ? rawCategorySlugOverride
      : undefined;

  const categorySlug = resolveDisplayTitleCategorySlug(
    product,
    categorySlugOverride
  );
  if (!categorySlug) return rawName;

  const loc = safeLocale(locale);
  const brand = resolveBrand(product);
  const custom = readMergedCustomFields(product);

  let formatted = rawName;
  switch (categorySlug) {
    case 'tvs':
      formatted = formatTvTitle(product, loc, brand, custom);
      break;
    case 'air-conditioners':
      formatted = formatAirConditionerTitle(product, loc, brand, custom);
      break;
    case 'refrigerators':
      formatted = formatRefrigeratorTitle(product, loc, brand, custom);
      break;
    case 'washing-machines':
      formatted = formatWashingMachineTitle(product, loc, brand, custom);
      break;
    case 'air-purifiers':
      formatted = formatAirPurifierTitle(product, loc, brand, custom);
      break;
    case 'laptops':
      formatted = formatLaptopTitle(product, loc, brand, custom);
      break;
    case 'monitors':
      formatted = formatMonitorTitle(product, loc, brand, custom);
      break;
    case 'cameras':
      formatted = withoutVietnamese(
        formatCameraTitle(product, loc, brand),
        loc,
        brand,
        true
      );
      break;
    case 'tablets':
      formatted = formatTabletTitle(product, loc, brand, custom);
      break;
    case 'smartwatches':
      formatted = formatSmartwatchTitle(product, loc, brand, custom);
      break;
    case 'earbuds':
      formatted = formatEarbudsTitle(product, loc, brand);
      break;
    case 'cosmetics':
      formatted = withoutVietnamese(
        formatCosmeticsTitle(product, loc, brand, custom),
        loc,
        brand,
        false
      );
      break;
    case 'supplements':
      formatted = withoutVietnamese(
        formatSupplementsTitle(product, loc, brand, custom),
        loc,
        brand,
        false
      );
      break;
    case 'mother-baby':
      formatted = withoutVietnamese(
        formatMotherBabyTitle(product, loc, brand, custom),
        loc,
        brand,
        false
      );
      break;
    case 'bank-savings':
      formatted = formatBankSavingsTitle(product, loc, brand, custom);
      break;
    case 'internet-telecom':
      formatted = formatInternetTelecomTitle(product, loc, brand, custom);
      break;
    case 'credit-cards':
      formatted = formatIssuerOfferTitle(product, loc, brand, custom);
      break;
    case 'vps-hosting':
      formatted = formatVpsHostingTitle(product, loc, brand, custom);
      break;
  }
  return formatted || rawName;
}

/**
 * Returns a copy of `product` whose `name` is formatted for `locale` when it
 * belongs to a supported display category, preserving `slug` and `model_key`.
 */
export function withFormattedDisplayName<T extends ProductDisplayTitleInput>(
  product: T,
  locale?: string | null,
  options?: FormatProductDisplayTitleOptions
): T {
  if (!isPlainRecord(product)) return product;
  const formatted = formatProductDisplayTitle(product, locale, options);
  const currentName = safeGetOwn(product, 'name');
  if (!formatted || formatted === currentName) return product;
  let proto: unknown;
  try {
    proto = Object.getPrototypeOf(product);
  } catch {
    return product;
  }
  const copy = (proto === null ? Object.create(null) : {}) as T;
  let keys: string[];
  try {
    keys = Object.keys(product);
  } catch {
    return product;
  }
  for (let i = 0; i < keys.length; i += 1) {
    const key = keys[i]!;
    if (UNSAFE_KEYS.has(key) || key === 'name') continue;
    try {
      if (!Object.hasOwn(product, key)) continue;
      setOwnProperty(copy, key, (product as Record<string, unknown>)[key]);
    } catch {
      // Ignore throwing getters on unrelated own properties.
    }
  }
  setOwnProperty(copy, 'name', formatted);
  return copy;
}

/**
 * Builds `{ vi, en, cs }` localized display names for supported display
 * categories, or `undefined` when the category is unsupported (so other
 * payloads stay unchanged).
 */
export function buildLocalizedDisplayNames(
  product: ProductDisplayTitleInput,
  options?: FormatProductDisplayTitleOptions
): LocalizedDisplayNames | undefined {
  if (!isPlainRecord(product)) return undefined;
  const rawCategorySlugOverride = readOwnProp(options, 'categorySlug');
  const categorySlugOverride =
    typeof rawCategorySlugOverride === 'string'
      ? rawCategorySlugOverride
      : undefined;
  const categorySlug = resolveDisplayTitleCategorySlug(
    product,
    categorySlugOverride
  );
  if (!categorySlug) return undefined;
  const result = {} as Record<FormatLocale, string>;
  setOwnProperty(
    result,
    'vi',
    formatProductDisplayTitle(product, 'vi', { categorySlug })
  );
  setOwnProperty(
    result,
    'en',
    formatProductDisplayTitle(product, 'en', { categorySlug })
  );
  setOwnProperty(
    result,
    'cs',
    formatProductDisplayTitle(product, 'cs', { categorySlug })
  );
  return result;
}

/**
 * Resolves the localized display title for a Deal Radar item/spread entry.
 */
export function localizedDealProductName(
  deal: {
    readonly productName: string;
    readonly displayNames?: Partial<Record<FormatLocale, string>>;
  },
  locale?: string | null
): string {
  if (!isPlainRecord(deal)) return '';
  const loc = safeLocale(locale);
  const displayNames = readOwnRecord(deal, 'displayNames');
  const localized = displayNames ? safeGetOwn(displayNames, loc) : undefined;
  const safeLocalized =
    typeof localized === 'string'
      ? sanitizeString(localized, MAX_TITLE_INPUT_LEN)
      : '';
  const fallback = readOwnString(deal, 'productName');
  return safeLocalized || fallback;
}
