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

export const APPLIANCE_DISPLAY_CATEGORIES = new Set([
  'tvs',
  'air-conditioners',
  'refrigerators',
  'washing-machines',
  'air-purifiers',
]);

export const COMPUTING_IMAGING_DISPLAY_CATEGORIES = new Set([
  'laptops',
  'monitors',
  'cameras',
]);

export const CONSUMER_ELECTRONICS_DISPLAY_CATEGORIES = new Set([
  'tablets',
  'smartwatches',
  'earbuds',
]);

export type ApplianceDisplayCategory =
  | 'tvs'
  | 'air-conditioners'
  | 'refrigerators'
  | 'washing-machines'
  | 'air-purifiers';

export type ComputingImagingDisplayCategory =
  'laptops' | 'monitors' | 'cameras';

export type ConsumerElectronicsDisplayCategory =
  'tablets' | 'smartwatches' | 'earbuds';

export type DisplayTitleCategory =
  | ApplianceDisplayCategory
  | ComputingImagingDisplayCategory
  | ConsumerElectronicsDisplayCategory;

export const STANDARD_TV_INCH_SIZES = new Set<number>([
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

const isPlainRecord = (v: unknown): v is Record<string, unknown> =>
  Boolean(v) && typeof v === 'object' && !Array.isArray(v);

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
  return (
    raw
      .trim()
      .toLowerCase()
      .replace(/^\/+|\/+$/g, '')
      .split('/')[0] ?? ''
  );
}

export function isApplianceDisplayCategory(
  categorySlug: unknown
): categorySlug is ApplianceDisplayCategory {
  return APPLIANCE_DISPLAY_CATEGORIES.has(normalizeCategorySlug(categorySlug));
}

export function isDisplayTitleCategory(
  categorySlug: unknown
): categorySlug is DisplayTitleCategory {
  const clean = normalizeCategorySlug(categorySlug);
  return (
    APPLIANCE_DISPLAY_CATEGORIES.has(clean) ||
    COMPUTING_IMAGING_DISPLAY_CATEGORIES.has(clean) ||
    CONSUMER_ELECTRONICS_DISPLAY_CATEGORIES.has(clean)
  );
}

function resolveCategorySlugByPredicate<T extends string>(
  product: ProductDisplayTitleInput | null | undefined,
  categorySlugOverride: string | null | undefined,
  predicate: (slug: string) => slug is T
): T | null {
  const candidates: unknown[] = [
    categorySlugOverride,
    product?.category_slug,
    isPlainRecord(product?.specifications)
      ? product?.specifications.category_slug
      : undefined,
    isPlainRecord(product?.metadata)
      ? product?.metadata.category_slug
      : undefined,
  ];
  for (const candidate of candidates) {
    const clean = normalizeCategorySlug(candidate);
    if (clean) {
      return predicate(clean) ? clean : null;
    }
  }
  return null;
}

export function resolveApplianceCategorySlug(
  product: ProductDisplayTitleInput | null | undefined,
  categorySlugOverride?: string | null
): ApplianceDisplayCategory | null {
  return resolveCategorySlugByPredicate(
    product,
    categorySlugOverride,
    isApplianceDisplayCategory
  );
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
  const trimmed = modelOrSlug.trim();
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

function readMergedCustomFields(
  product: ProductDisplayTitleInput
): CustomFields {
  const specCustom = isPlainRecord(product.specifications)
    ? sanitizeCustomFields(product.specifications.custom_fields)
    : undefined;
  const metaCustom = isPlainRecord(product.metadata)
    ? sanitizeCustomFields(product.metadata.custom_fields)
    : undefined;
  return {
    ...(metaCustom ?? {}),
    ...(specCustom ?? {}),
  };
}

function toPositiveFinite(raw: unknown): number | null {
  if (typeof raw === 'number') {
    return Number.isFinite(raw) && raw > 0 ? raw : null;
  }
  if (typeof raw === 'string') {
    const clean = raw.trim().replace(',', '.');
    if (!/^\d+(?:\.\d+)?$/.test(clean)) return null;
    const num = Number(clean);
    return Number.isFinite(num) && num > 0 ? num : null;
  }
  return null;
}

function toOptionalBool(raw: unknown): boolean | null {
  if (typeof raw === 'boolean') return raw;
  if (typeof raw === 'string') {
    const norm = raw.trim().toLowerCase();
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
    if (raw === 2) return true;
    if (raw === 1) return false;
    return null;
  }
  const asBool = toOptionalBool(raw);
  if (asBool !== null) return asBool;
  if (typeof raw === 'string') {
    const norm = raw.trim().toLowerCase();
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
  const custom = readMergedCustomFields(product);
  const displaySize =
    isPlainRecord(product.specifications) &&
    isPlainRecord(product.specifications.display)
      ? product.specifications.display.size_inch
      : undefined;

  for (const raw of [
    custom.screen_size_inch,
    product.screen_size_inch,
    displaySize,
  ]) {
    const parsed = toPositiveFinite(raw);
    if (parsed !== null && parsed >= 10 && parsed <= 200) {
      return Math.round(parsed);
    }
  }

  return (
    inferTvInchFromModelCode(product.model) ??
    inferTvInchFromModelCode(product.name) ??
    inferTvInchFromModelCode(product.slug)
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
  return stripPromoWords(raw.replace(/\s+/g, ' ').trim());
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
  const cleanToken = token.trim();
  if (!cleanToken || !haystack) return false;
  const normalizedToken = escapeRegExp(cleanToken).replace(/\s+/g, '\\s+');
  const re = new RegExp(
    `(?<![A-Za-z0-9\\p{L}])${normalizedToken}(?![A-Za-z0-9\\p{L}])`,
    'iu'
  );
  return re.test(haystack);
}

function stripLeadingBrand(text: string, brand: string): string {
  if (!text || !brand) return text;
  const re = new RegExp(
    `^${escapeRegExp(brand)}(?=$|[\\s\\-_/.,:])[\\s\\-_/.,:]*`,
    'iu'
  );
  let out = text.trim();
  while (re.test(out)) {
    out = out.replace(re, '').trim();
  }
  return out;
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

function cleanModelRemainder(text: string): string {
  let out = text.replace(/\s+/g, ' ').trim();
  for (let i = 0; i < 8; i++) {
    const next = out
      .replace(/\([-\u2013\u2014|/,.\s]*\)/g, ' ')
      .replace(/\([-\u2013\u2014|/,.\s]+/g, '(')
      .replace(/[-\u2013\u2014|/,.\s]+\)/g, ')')
      .replace(/\s*\/\s*(?:\/\s*)+/g, ' / ')
      .replace(/\s*\|\s*(?:\|\s*)+/g, ' | ')
      .replace(/\s*,\s*(?:,\s*)+/g, ', ')
      .replace(/,\s*[-\u2013\u2014|/]\s+/g, ', ')
      .replace(/\s*[-\u2013\u2014|/]\s*,/g, ',')
      .replace(/(^|\s)[-\u2013\u2014](?: [-\u2013\u2014])+(?=\s|$)/g, '$1-')
      .replace(/\s+/g, ' ')
      .trim()
      .replace(/^[\s\-\u2013\u2014|/,.:;+]+/g, '')
      .replace(/[\s\-\u2013\u2014|/,.:;]+$/g, '')
      .replace(/(?:^|\s)[+]+$/g, '')
      .replace(/[\s\-\u2013\u2014|/,.:;]+$/g, '')
      .replace(/\s+/g, ' ')
      .trim();
    if (next === out) break;
    out = next;
  }
  return out;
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
  const rawName = typeof product.name === 'string' ? product.name.trim() : '';
  const rawModel =
    typeof product.model === 'string' &&
    !UNKNOWN_BRAND_RE.test(product.model.trim())
      ? product.model.trim()
      : '';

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
  const raw = typeof product.brand === 'string' ? product.brand.trim() : '';
  if (!raw || UNKNOWN_BRAND_RE.test(raw)) return '';
  return raw;
}

function stripSpecTokensFromFallback(
  text: string,
  tokensToStrip: readonly string[]
): string {
  let out = text;
  const sortedTokens = [...tokensToStrip]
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

function resolveModelSegment(
  product: ProductDisplayTitleInput,
  brand: string,
  knownSpecTokens: readonly string[]
): string {
  const explicitModel =
    typeof product.model === 'string' ? product.model.trim() : '';
  if (explicitModel && !UNKNOWN_BRAND_RE.test(explicitModel)) {
    const withoutBrand = stripLeadingBrand(explicitModel, brand);
    return withoutBrand || explicitModel;
  }

  const rawName = typeof product.name === 'string' ? product.name.trim() : '';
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
    return withoutBrand || rawName;
  }
  return remainder;
}

function resolveDoorStyleLabel(
  rawStyle: unknown,
  locale: FormatLocale
): string {
  if (typeof rawStyle !== 'string') return '';
  const key = rawStyle
    .trim()
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/đ/g, 'd')
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '');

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
  return map[key]?.[locale] ?? '';
}

function resolveWashingStyleLabel(
  custom: CustomFields,
  locale: FormatLocale
): string {
  const rawDrum =
    typeof custom.drum_type === 'string'
      ? custom.drum_type
          .trim()
          .toLowerCase()
          .normalize('NFKD')
          .replace(/[\u0300-\u036f]/g, '')
          .replace(/đ/g, 'd')
          .replace(/[^a-z0-9]+/g, '_')
          .replace(/^_+|_+$/g, '')
      : '';
  const isWasherDryer =
    toOptionalBool(custom.washer_dryer) === true || rawDrum === 'washer_dryer';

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
  const raw = typeof product.name === 'string' ? product.name.trim() : '';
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
  const explicit = toOptionalBool(custom.inverter);
  if (explicit !== null) return explicit;
  if (!cleanName || INVERTER_NEGATIVE_RE.test(cleanName)) return false;
  return INVERTER_POSITIVE_RE.test(cleanName);
}

function formatTvTitle(
  product: ProductDisplayTitleInput,
  locale: FormatLocale,
  brand: string,
  custom: CustomFields
): string {
  const cleanName = cleanNameForDescriptors(product);
  const explicitPanelTech = cleanSpecToken(custom.panel_tech);
  const panelNameMatch = matchFirstRule(cleanName, TV_PANEL_TECH_RULES);
  const panelTech = explicitPanelTech || panelNameMatch?.value || '';

  const displayRes =
    isPlainRecord(product.specifications) &&
    isPlainRecord(product.specifications.display)
      ? product.specifications.display.resolution
      : undefined;
  const explicitResolution = normalizeTvResolution(
    custom.resolution ?? displayRes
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
    ...(TV_RESOLUTION_SYNONYMS[resolution] ?? []),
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
  const explicitTwoWay = toTwoWayBool(custom.cooling_ways ?? custom.two_way);
  const twoWayMatch =
    explicitTwoWay === null &&
    cleanName &&
    !AC_TWO_WAY_NEGATIVE_RE.test(cleanName)
      ? cleanName.match(AC_TWO_WAY_POSITIVE_RE)
      : null;
  const isTwoWay =
    explicitTwoWay !== null ? explicitTwoWay === true : twoWayMatch !== null;

  const explicitHp = toPositiveFinite(custom.hp_rating);
  const explicitBtu = toPositiveFinite(custom.btu ?? custom.capacity_btu);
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
  const explicitLiters = toPositiveFinite(custom.capacity_liters);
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
  const explicitRawStyle = custom.fridge_style ?? custom.door_style;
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
  const explicitKg = toPositiveFinite(custom.capacity_kg);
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
    toPositiveFinite(custom.coverage_m2) ??
    toPositiveFinite(custom.room_area_m2);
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
  const prefix = prefixes[locale];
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
    const withoutVram = candidate.replace(/\s+\d{1,2}\s*gb$/i, '').trim();
    if (withoutVram && withoutVram !== candidate) {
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

/**
 * A hardware value the importer stored as a sentence ("32-core GPU with Neural Accelerators
 * and hardware-accelerated ray tracing; 153GB/s memory bandwidth") is cut to its first clause
 * for a name, so the size and storage after it stay inside a search-result title
 * (DOS/Rate#2252). A plain value ("Apple M5 Max", "NVIDIA GeForce RTX 4060, 8GB") is unchanged.
 */
export function compactHardwareToken(raw: string): string {
  return (
    raw.split(/\s*;\s*|\s+(?:with|featuring|kèm theo|kèm)\s+/iu)[0]?.trim() ??
    ''
  );
}

function formatLaptopTitle(
  product: ProductDisplayTitleInput,
  locale: FormatLocale,
  brand: string,
  custom: CustomFields
): string {
  const cleanName = cleanNameForDescriptors(product, false);
  const hardware =
    isPlainRecord(product.specifications) &&
    isPlainRecord(product.specifications.hardware)
      ? product.specifications.hardware
      : undefined;

  const { memoryToken, knownTokens: memoryKnownTokens } = resolveMemoryTokens({
    cleanName,
    explicitRam: toPositiveFinite(custom.ram_gb ?? hardware?.ram_gb),
    explicitStorage: toPositiveFinite(
      custom.storage_gb ?? hardware?.storage_gb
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

  const rawChipset =
    typeof (hardware?.chipset ?? hardware?.cpu) === 'string'
      ? compactHardwareToken(String(hardware?.chipset ?? hardware?.cpu))
      : '';
  const chipToken =
    rawChipset && !UNKNOWN_BRAND_RE.test(rawChipset)
      ? stripLeadingBrand(rawChipset, brand) || rawChipset
      : '';

  const rawGpu =
    typeof hardware?.gpu === 'string' ? compactHardwareToken(hardware.gpu) : '';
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

  const trailing: string[] = [];
  if (chipToken && !hasNormalizedHardwareToken(model, rawChipset, brand)) {
    trailing.push(chipToken);
  }
  if (gpuToken && !hasNormalizedHardwareToken(model, rawGpu, brand)) {
    trailing.push(gpuToken);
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
    custom.size_inch,
    custom.screen_size_inch,
    product.screen_size_inch,
    display?.size_inch,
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
  const display =
    isPlainRecord(product.specifications) &&
    isPlainRecord(product.specifications.display)
      ? product.specifications.display
      : undefined;

  const { sizeInch, sizeNum, sizeToken, fallbackMatchedText } =
    resolveInchScreenSize(product, custom, display, cleanName, locale, 13, 65);

  const explicitPanelRaw = cleanSpecToken(
    custom.panel_type ?? display?.panel_type ?? display?.type
  );
  const explicitPanelMatched = explicitPanelRaw
    ? (matchFirstRule(explicitPanelRaw, MONITOR_PANEL_RULES)?.value ??
      explicitPanelRaw)
    : '';
  const panelNameMatch = matchFirstRule(cleanName, MONITOR_PANEL_RULES);
  const panelType = explicitPanelMatched || panelNameMatch?.value || '';

  const explicitResolution = normalizeMonitorResolution(
    custom.resolution ?? display?.resolution
  );
  const resolutionNameMatch = matchFirstRule(
    cleanName,
    MONITOR_RESOLUTION_RULES
  );
  const resolution = explicitResolution || resolutionNameMatch?.value || '';

  const explicitHz = toPositiveFinite(
    custom.refresh_rate_hz ?? display?.refresh_rate_hz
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
    ...(MONITOR_PANEL_SYNONYMS[panelType] ?? []),
    ...(panelNameMatch
      ? (MONITOR_PANEL_SYNONYMS[panelNameMatch.value] ?? [])
      : []),
    resolution,
    resolutionNameMatch?.value ?? '',
    resolutionNameMatch?.matchedText ?? '',
    ...(MONITOR_RESOLUTION_SYNONYMS[resolution] ?? []),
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
    const lensPart = kitMatch[1]
      .replace(/^(?:(?:kit|lens|[oố]ng\s+k[ií]nh)\s+)+/iu, '')
      .replace(/\s*mm\b/gi, 'mm')
      .replace(/\s+/g, ' ')
      .trim();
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
  const specs = isPlainRecord(product.specifications)
    ? product.specifications
    : undefined;
  const display = isPlainRecord(specs?.display) ? specs.display : undefined;
  const hardware = isPlainRecord(specs?.hardware) ? specs.hardware : undefined;
  const cellular = isPlainRecord(specs?.cellular) ? specs.cellular : undefined;

  const { sizeInch, sizeNum, sizeToken, fallbackMatchedText } =
    resolveInchScreenSize(product, custom, display, cleanName, locale, 6, 20);

  const connectivityMatch = matchFirstRule(
    cleanName,
    TABLET_CONNECTIVITY_RULES
  );
  const explicitHas5g =
    toOptionalBool(custom.has_5g ?? cellular?.has_5g ?? product.has_5g) ===
    true;
  const connectivityToken =
    connectivityMatch?.value ?? (explicitHas5g ? '5G' : '');

  const { memoryToken, knownTokens: memoryKnownTokens } = resolveMemoryTokens({
    cleanName,
    explicitRam: toPositiveFinite(
      custom.ram_gb ?? hardware?.ram_gb ?? product.ram_gb
    ),
    explicitStorage: toPositiveFinite(
      custom.storage_gb ?? hardware?.storage_gb ?? product.storage_gb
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

  const explicitCase = toPositiveFinite(custom.case_size_mm);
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
  const explicitMaterial = cleanSpecToken(custom.case_material);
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

/**
 * Formats a localized display title for appliance categories (`tvs`,
 * `air-conditioners`, `refrigerators`, `washing-machines`, `air-purifiers`),
 * computing/imaging categories (`laptops`, `monitors`, `cameras`), and consumer
 * electronics categories (`tablets`, `smartwatches`, `earbuds`) across `vi`,
 * `en`, and `cs`. Unsupported categories return `product.name` unchanged.
 */
export function formatProductDisplayTitle(
  product: ProductDisplayTitleInput | null | undefined,
  locale?: string | null,
  options?: FormatProductDisplayTitleOptions
): string {
  const rawName = typeof product?.name === 'string' ? product.name : '';
  if (!product || typeof product !== 'object') return rawName;

  const categorySlug = resolveDisplayTitleCategorySlug(
    product,
    options?.categorySlug
  );
  if (!categorySlug) return rawName;

  const loc = toFormatLocale(locale);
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
      formatted = formatCameraTitle(product, loc, brand);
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
  const formatted = formatProductDisplayTitle(product, locale, options);
  if (!formatted || formatted === product.name) return product;
  return { ...product, name: formatted };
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
  const categorySlug = resolveDisplayTitleCategorySlug(
    product,
    options?.categorySlug
  );
  if (!categorySlug) return undefined;
  return {
    vi: formatProductDisplayTitle(product, 'vi', { categorySlug }),
    en: formatProductDisplayTitle(product, 'en', { categorySlug }),
    cs: formatProductDisplayTitle(product, 'cs', { categorySlug }),
  };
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
  const loc = toFormatLocale(locale);
  return deal.displayNames?.[loc] || deal.productName;
}
