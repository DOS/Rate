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

export type ApplianceDisplayCategory =
  | 'tvs'
  | 'air-conditioners'
  | 'refrigerators'
  | 'washing-machines'
  | 'air-purifiers';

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

const PROMO_PHRASE_PATTERNS: readonly RegExp[] = [
  new RegExp(`${LB}ch[ií]nh\\s+h[aã]ng${RB}`, 'giu'),
  new RegExp(`${LB}gi[aáả]m\\s+s[oố]c${RB}`, 'giu'),
  new RegExp(`${LB}gi[aá]\\s+s[oố]c${RB}`, 'giu'),
  new RegExp(`${LB}gi[aá]\\s+r[eẻ]${RB}`, 'giu'),
  new RegExp(`${LB}khuy[eế]n\\s+m[aã]i${RB}`, 'giu'),
  new RegExp(`${LB}tr[aả]\\s+g[oó]p\\s+0%`, 'giu'),
  new RegExp(`${LB}freeship${RB}`, 'giu'),
  new RegExp(`${LB}smart${RB}`, 'giu'),
  new RegExp(`${LB}android${RB}`, 'giu'),
  new RegExp(`${LB}google${RB}`, 'giu'),
  new RegExp(`${LB}ai${RB}`, 'giu'),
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

export function resolveApplianceCategorySlug(
  product: ProductDisplayTitleInput | null | undefined,
  categorySlugOverride?: string | null
): ApplianceDisplayCategory | null {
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
    if (isApplianceDisplayCategory(clean)) {
      return clean;
    }
  }
  return null;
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

function stripPromoWords(value: string): string {
  let out = value;
  for (const re of PROMO_PHRASE_PATTERNS) {
    out = out.replace(re, ' ');
  }
  return out.replace(/\s+/g, ' ').trim();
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
  return text.replace(re, '').trim();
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

function cleanNameForDescriptors(product: ProductDisplayTitleInput): string {
  const raw = typeof product.name === 'string' ? product.name.trim() : '';
  if (!raw) return '';
  return stripPromoWords(raw.normalize('NFC').replace(/\s+/g, ' ').trim());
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
  const match = pattern.exec(text);
  const raw = match?.[1];
  if (!match || !raw) return null;
  const num = Number.parseFloat(raw.replace(',', '.'));
  if (!Number.isFinite(num) || num < min || num > max) return null;
  return { value: num, matchedText: match[0] };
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

/**
 * Formats a localized display title for appliance categories (`tvs`,
 * `air-conditioners`, `refrigerators`, `washing-machines`, `air-purifiers`)
 * across `vi`, `en`, and `cs`. Non-appliance categories return `product.name`
 * unchanged.
 */
export function formatProductDisplayTitle(
  product: ProductDisplayTitleInput | null | undefined,
  locale?: string | null,
  options?: FormatProductDisplayTitleOptions
): string {
  const rawName = typeof product?.name === 'string' ? product.name : '';
  if (!product || typeof product !== 'object') return rawName;

  const categorySlug = resolveApplianceCategorySlug(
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
  }
  return formatted || rawName;
}

/**
 * Returns a copy of `product` whose `name` is formatted for `locale` when it
 * belongs to an appliance category, preserving `slug` and `model_key`.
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
 * Builds `{ vi, en, cs }` localized display names for appliance rows, or
 * `undefined` when the category is not an appliance (so non-appliance payloads
 * stay unchanged).
 */
export function buildLocalizedDisplayNames(
  product: ProductDisplayTitleInput,
  options?: FormatProductDisplayTitleOptions
): LocalizedDisplayNames | undefined {
  const categorySlug = resolveApplianceCategorySlug(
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
