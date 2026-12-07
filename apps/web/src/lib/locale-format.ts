// Locale-aware number, price, percent and date formatting for page text
// (DOS/Rate#1369).
//
// Vietnamese pages keep the exact strings they printed before this module
// existed: VND grouping through `toLocaleString('vi-VN')`, decimals through
// `toFixed`, dates through `toLocaleDateString('vi-VN')`.
// English pages use standard English formats (DOS/Rate#2441): comma thousands
// (`2,690,000 ₫`), a dot for decimals, and an unambiguous month-name date
// (`Dec 3, 2026`) instead of the Vietnamese day-first `3/12/2026`.
// Czech pages get the Czech form from Intl cs-CZ: a non-breaking space as the
// thousands separator, a decimal comma, a non-breaking space before `%` and
// `₫`, and `29. 10. 2026` for dates.
//
// API payloads and CSV/JSON exports do not go through this module; they keep
// their fixed machine-readable form, while page text and localized Copy
// Markdown summaries format through these helpers (DOS/Rate#1711, #1842).

export type FormatLocale = 'vi' | 'en' | 'cs';

/** U+00A0, the space Intl cs-CZ puts between groups and before units. */
export const NBSP = String.fromCharCode(0xa0);

const UNSAFE_KEYS: ReadonlySet<string> = new Set([
  '__proto__',
  'constructor',
  'prototype',
]);

const HAS_LONE_SURROGATE_RE =
  /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;
const LONE_SURROGATE_RE =
  /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g;
const LOCALE_SEP_RE = /[-_]/;
const VI_DECIMAL_RE = /^(-?\d+)\.(\d+)$/;
const LEADING_SLASHES_RE = /^\/+/;
const PLAIN_DECIMAL_RE = /^-?\d+(?:\.\d+)?$/;
const DECIMAL_POINT_RE = /(?<=\d)\.(?=\d)/g;
const WHITESPACE_RUN_RE = /\s+/g;
const NBSP_ONLY_RE = /^[\xa0]+$/;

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

function normalizeZero(value: number): number {
  return Object.is(value, -0) ? 0 : value;
}

function sanitizeLoneSurrogates(value: string): string {
  if (!HAS_LONE_SURROGATE_RE.test(value)) return value;
  return value.replace(LONE_SURROGATE_RE, '');
}

function truncateCodePoints(text: string, max: number): string {
  if (text.length <= max) return text;
  let out = '';
  for (const ch of text) {
    if (out.length + ch.length > max) break;
    out += ch;
  }
  return out;
}

function clampDigits(digits: number): number {
  if (typeof digits !== 'number' || !Number.isFinite(digits)) return 0;
  const truncated = Math.trunc(normalizeZero(digits));
  if (truncated < 0) return 0;
  if (truncated > 20) return 20;
  return truncated;
}

function isDateInstance(value: unknown): value is Date {
  if (value === null || typeof value !== 'object') return false;
  try {
    return value instanceof Date;
  } catch {
    return false;
  }
}

function safeDateTime(date: Date): number {
  try {
    return date.getTime();
  } catch {
    return Number.NaN;
  }
}

const CS_MAX_FRACTION_3_OPTS: Intl.NumberFormatOptions = (() => {
  const opts = Object.create(null) as Intl.NumberFormatOptions;
  setOwnProperty(opts, 'maximumFractionDigits', 3);
  return opts;
})();

/** Maps any page locale to a formatter locale; anything unknown is `vi`. */
export function toFormatLocale(locale?: string | null): FormatLocale {
  if (typeof locale !== 'string') return 'vi';
  const primary = sanitizeLoneSurrogates(locale)
    .trim()
    .slice(0, 32)
    .toLowerCase()
    .split(LOCALE_SEP_RE)[0];
  return primary === 'en' || primary === 'cs' ? primary : 'vi';
}

const isCs = (locale?: string | null) => toFormatLocale(locale) === 'cs';
const isVi = (locale?: string | null) => toFormatLocale(locale) === 'vi';
const isEn = (locale?: string | null) => toFormatLocale(locale) === 'en';

/**
 * Vietnamese writes the decimal mark as a comma (`92,4`); its thousands
 * separator is the dot that prices already use (DOS/Rate#2345). Only a plain
 * `digits.digits` string changes; anything else passes through.
 */
function viDecimalComma(text: string): string {
  return text.replace(VI_DECIMAL_RE, '$1,$2');
}

const csNumberFormats = new Map<string, Intl.NumberFormat>();

function csNumberFormat(
  digits: number | null,
  useGrouping: boolean
): Intl.NumberFormat {
  const safeDigits = digits == null ? null : clampDigits(digits);
  const key = `${safeDigits ?? 'auto'}:${useGrouping ? 1 : 0}`;
  let nf = csNumberFormats.get(key);
  if (!nf) {
    const opts = Object.create(null) as Intl.NumberFormatOptions;
    setOwnProperty(opts, 'useGrouping', useGrouping);
    if (safeDigits == null) {
      setOwnProperty(opts, 'maximumFractionDigits', 20);
    } else {
      setOwnProperty(opts, 'minimumFractionDigits', safeDigits);
      setOwnProperty(opts, 'maximumFractionDigits', safeDigits);
    }
    nf = new Intl.NumberFormat('cs-CZ', opts);
    csNumberFormats.set(key, nf);
  }
  return nf;
}

/**
 * Formats a number for cs-CZ. The value goes in as the exact decimal string
 * that `toFixed` / `String` gives, so Czech pages show the same digits as the
 * Vietnamese page and only the separators differ.
 */
function formatCs(
  value: number,
  digits: number | null,
  useGrouping: boolean
): string {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    return typeof value === 'number' ? String(value) : 'NaN';
  }
  const safeValue = normalizeZero(value);
  const safeDigits = digits == null ? null : clampDigits(digits);
  const exact =
    safeDigits == null ? String(safeValue) : safeValue.toFixed(safeDigits);
  // Intl accepts a decimal string and keeps all of its digits.
  try {
    return csNumberFormat(safeDigits, useGrouping).format(
      exact as unknown as number
    );
  } catch {
    return exact;
  }
}

/**
 * Grouped integer or plain number, e.g. a price without its currency sign,
 * a follower count or a budget inside a message.
 * vi: `value.toLocaleString('vi-VN')` (`1.550.000`); en: `1,550,000`;
 * cs: `1 550 000`.
 */
export function formatNumber(value: number, locale?: string | null): string {
  if (typeof value !== 'number') return 'NaN';
  if (!Number.isFinite(value)) return String(value);
  const safeValue = normalizeZero(value);
  if (isEn(locale)) return safeValue.toLocaleString('en-US');
  if (isCs(locale)) {
    return safeValue.toLocaleString('cs-CZ', CS_MAX_FRACTION_3_OPTS);
  }
  return safeValue.toLocaleString('vi-VN');
}

export interface PriceFormatOptions {
  /** Currency sign after the number; `₫` by default. */
  symbol?: string;
}

/**
 * Price in VND with its sign.
 * vi: `${value.toLocaleString('vi-VN')} ₫` (`1.550.000 ₫`); en: `1,550,000 ₫`;
 * cs: `1 550 000 ₫` with non-breaking spaces.
 */
export function formatPriceVnd(
  value: number,
  locale?: string | null,
  options: PriceFormatOptions = {}
): string {
  const rawSymbol = ownProp(options, 'symbol');
  const symbol =
    typeof rawSymbol === 'string'
      ? truncateCodePoints(sanitizeLoneSurrogates(rawSymbol), 32)
      : '₫';
  const space = isCs(locale) ? NBSP : ' ';
  return `${formatNumber(value, locale)}${space}${symbol}`;
}

export function normalizePriceCurrency(
  currency?: string | null
): 'VND' | 'PCT' {
  return typeof currency === 'string' &&
    sanitizeLoneSurrogates(currency).trim().toUpperCase() === 'PCT'
    ? 'PCT'
    : 'VND';
}

export function sanitizeCurrencyPriceValue(
  raw: number,
  currency?: string | null
): number {
  if (typeof raw !== 'number' || !Number.isFinite(raw) || raw <= 0) return 0;
  if (normalizePriceCurrency(currency) === 'PCT') {
    const scaled = Math.round(raw * 100) / 100;
    return Number.isFinite(scaled) ? normalizeZero(scaled) : 0;
  }
  return normalizeZero(Math.round(raw));
}

export type PlacePriceUnit = 'vnd_per_person' | 'vnd_per_night_ref';

export interface ListingPriceFormatOptions {
  /** Optional canonical category slug or path (`'bank-savings'`, `'internet-telecom'`, `'restaurants'`, etc.). */
  categorySlug?: string | null;
  /** Append localized unit suffixes (`%/năm`/`/yr`/`/rok`, `/tháng`/`/mo`/`/měs.`, `/người`/`/person`/`/os.`, `/đêm`/`/night`/`/noc`). Default `true`. */
  includeUnitSuffix?: boolean;
  /** Optional explicit place price unit (`'vnd_per_person'` | `'vnd_per_night_ref'`) overriding category default. */
  priceUnit?: PlacePriceUnit | string | null;
}

const YEARLY_PCT_UNIT_SUFFIX: ReadonlyMap<FormatLocale, string> = new Map([
  ['vi', '/năm'],
  ['en', '/yr'],
  ['cs', '/rok'],
]);

const MONTHLY_VND_UNIT_SUFFIX: ReadonlyMap<FormatLocale, string> = new Map([
  ['vi', '/tháng'],
  ['en', '/mo'],
  ['cs', '/měs.'],
]);

const PER_PERSON_VND_UNIT_SUFFIX: ReadonlyMap<FormatLocale, string> = new Map([
  ['vi', '/người'],
  ['en', '/person'],
  ['cs', '/os.'],
]);

const PER_NIGHT_VND_UNIT_SUFFIX: ReadonlyMap<FormatLocale, string> = new Map([
  ['vi', '/đêm'],
  ['en', '/night'],
  ['cs', '/noc'],
]);

/**
 * Returns the localized periodic or unit suffix for a currency + category + price_unit pair,
 * such as `'/năm'`/`'/yr'`/`'/rok'` for `'PCT'` rates, `'/tháng'`/`'/mo'`/`'/měs.'`
 * for `'internet-telecom'`, `'/người'`/`'/person'`/`'/os.'` for `'restaurants'`/`'cafes'`
 * or `'vnd_per_person'`, and `'/đêm'`/`'/night'`/`'/noc'` for `'hotels'`/`'homestays'` or `'vnd_per_night_ref'`.
 */
export function resolveListingUnitSuffix(
  currency: string | null | undefined,
  categorySlug?: string | null,
  locale?: string | null,
  priceUnit?: PlacePriceUnit | string | null
): string {
  const loc = toFormatLocale(locale);
  if (normalizePriceCurrency(currency) === 'PCT') {
    return YEARLY_PCT_UNIT_SUFFIX.get(loc) ?? '';
  }
  const normalizedUnit =
    typeof priceUnit === 'string'
      ? sanitizeLoneSurrogates(priceUnit).trim().toLowerCase()
      : '';
  if (normalizedUnit === 'vnd_per_month') {
    return MONTHLY_VND_UNIT_SUFFIX.get(loc) ?? '';
  }
  if (normalizedUnit === 'vnd_per_person') {
    return PER_PERSON_VND_UNIT_SUFFIX.get(loc) ?? '';
  }
  if (normalizedUnit === 'vnd_per_night_ref') {
    return PER_NIGHT_VND_UNIT_SUFFIX.get(loc) ?? '';
  }
  const normalizedCategory =
    typeof categorySlug === 'string'
      ? (
          sanitizeLoneSurrogates(categorySlug)
            .trim()
            .replace(LEADING_SLASHES_RE, '')
            .split('/')[0] ?? ''
        ).toLowerCase()
      : '';
  if (
    normalizedCategory === 'internet-telecom' ||
    normalizedCategory === 'vps-hosting'
  ) {
    return MONTHLY_VND_UNIT_SUFFIX.get(loc) ?? '';
  }
  if (normalizedCategory === 'credit-cards') {
    return YEARLY_PCT_UNIT_SUFFIX.get(loc) ?? '';
  }
  if (normalizedCategory === 'restaurants' || normalizedCategory === 'cafes') {
    return PER_PERSON_VND_UNIT_SUFFIX.get(loc) ?? '';
  }
  if (normalizedCategory === 'hotels' || normalizedCategory === 'homestays') {
    return PER_NIGHT_VND_UNIT_SUFFIX.get(loc) ?? '';
  }
  return '';
}

export function hasListingUnitSuffix(
  currency: string | null | undefined,
  categorySlug?: string | null,
  priceUnit?: PlacePriceUnit | string | null
): boolean {
  return (
    resolveListingUnitSuffix(currency, categorySlug, 'vi', priceUnit) !== ''
  );
}

/**
 * Formats a product price in VND or a service rate in percent (`PCT`),
 * preserving up to 2 decimal places for `PCT` (e.g. `5.4%/năm`, `5.4%/yr`, `5,4 %/rok`)
 * and localized category/place unit suffixes (`/tháng`, `/người`, `/đêm`).
 */
export function formatListingPrice(
  value: number,
  currency: string | null | undefined,
  locale?: string | null,
  options: ListingPriceFormatOptions = {}
): string {
  const normalizedCurrency = normalizePriceCurrency(currency);
  const rawIncludeUnit = ownProp(options, 'includeUnitSuffix');
  const includeUnit = rawIncludeUnit !== false;
  const rawCategorySlug = ownProp(options, 'categorySlug');
  const categorySlug =
    typeof rawCategorySlug === 'string' ? rawCategorySlug : null;
  const rawPriceUnit = ownProp(options, 'priceUnit');
  const priceUnit = typeof rawPriceUnit === 'string' ? rawPriceUnit : null;
  const suffix = includeUnit
    ? resolveListingUnitSuffix(
        normalizedCurrency,
        categorySlug,
        locale,
        priceUnit
      )
    : '';
  const safeValue =
    typeof value === 'number'
      ? Number.isFinite(value)
        ? normalizeZero(value)
        : value
      : Number.NaN;
  if (normalizedCurrency === 'PCT') {
    let safePct = safeValue;
    if (Number.isFinite(safeValue)) {
      const rounded = Math.round(safeValue * 100) / 100;
      safePct = Number.isFinite(rounded) ? normalizeZero(rounded) : safeValue;
    }
    return `${formatPercent(safePct, locale)}${suffix}`;
  }
  const safeVnd = Number.isFinite(safeValue)
    ? normalizeZero(Math.round(safeValue))
    : safeValue;
  return `${formatPriceVnd(safeVnd, locale)}${suffix}`;
}

export interface DecimalFormatOptions {
  /** Group thousands in cs (vi/en never group, like `toFixed`). */
  grouping?: boolean;
}

/**
 * Fixed-digit decimal such as a rating or a screen size.
 * en: `value.toFixed(digits)` (`4.92`, `5.0`); vi and cs use the decimal comma
 * (`4,92`, `5,0`). Use `formatDecimalMachine` for an attribute that code parses.
 */
export function formatDecimal(
  value: number,
  locale: string | null | undefined,
  digits: number,
  options: DecimalFormatOptions = {}
): string {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    return typeof value === 'number' ? String(value) : 'NaN';
  }
  const safeValue = normalizeZero(value);
  const safeDigits = clampDigits(digits);
  const grouping = ownProp(options, 'grouping') === true;
  if (isCs(locale)) return formatCs(safeValue, safeDigits, grouping);
  const text = safeValue.toFixed(safeDigits);
  return isVi(locale) ? viDecimalComma(text) : text;
}

/**
 * `formatDecimal` as it was before vi got the comma: a dot on vi/en, a comma
 * on cs. For `data-*` attributes that tests and scripts read back with
 * `Number()`; never for text a visitor reads.
 */
export function formatDecimalMachine(
  value: number,
  locale: string | null | undefined,
  digits: number
): string {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    return typeof value === 'number' ? String(value) : 'NaN';
  }
  const safeValue = normalizeZero(value);
  const safeDigits = clampDigits(digits);
  if (isCs(locale)) return formatCs(safeValue, safeDigits, false);
  return safeValue.toFixed(safeDigits);
}

/**
 * A number shown as-is, the way a message argument or a template literal
 * prints it today: `String(value)` on vi/en (`13.1`), a decimal comma on cs
 * (`13,1`). A numeric string is treated like its number on cs and kept as-is
 * on vi/en; `null` and `undefined` print an empty string, like an ICU message
 * argument does.
 */
export function formatPlainNumber(
  value: number | string | null | undefined,
  locale?: string | null
): string {
  if (value == null) return '';
  if (typeof value === 'number') {
    const safeValue = normalizeZero(value);
    if (!isCs(locale)) return String(safeValue);
    return formatCs(safeValue, null, false);
  }
  if (typeof value !== 'string') return '';
  const clean = sanitizeLoneSurrogates(value);
  if (!isCs(locale)) return clean;
  const trimmed = clean.trim();
  if (!PLAIN_DECIMAL_RE.test(trimmed)) return clean;
  const dot = trimmed.indexOf('.');
  const digits = dot === -1 ? 0 : Math.min(20, trimmed.length - dot - 1);
  return formatCs(normalizeZero(Number(trimmed)), digits, false);
}

/**
 * The number inside a percent message (`{pct}%`): `formatPlainNumber`, but
 * with the Vietnamese decimal comma (`92,4`). en keeps the dot, cs has its
 * comma already (DOS/Rate#2345).
 */
export function formatPlainPercent(
  value: number | string | null | undefined,
  locale?: string | null
): string {
  const text = formatPlainNumber(value, locale);
  return isVi(locale) ? viDecimalComma(text) : text;
}

/**
 * A plain decimal that a visitor reads (a score such as `4.35`): like
 * `formatPlainNumber`, with the Vietnamese decimal comma (`4,35`).
 */
export function formatPlainDecimal(
  value: number | string | null | undefined,
  locale?: string | null
): string {
  return formatPlainPercent(value, locale);
}

export interface PercentFormatOptions {
  /** Fixed fraction digits (`toFixed`); omit to print the number as-is. */
  digits?: number;
  /**
   * vi/en only: put a space before `%` (`13.1 %`). Default false (`13.1%`).
   * Czech always uses a non-breaking space before `%`.
   */
  spaced?: boolean;
}

/**
 * Percent of a value that is already in percent units (13.1 means 13.1 %).
 * vi: `13,1%` (decimal comma); en: `13.1%`, both as each call site printed it
 * (`spaced` adds a space); cs: `13,1 %` with a non-breaking space.
 */
export function formatPercent(
  value: number,
  locale?: string | null,
  options: PercentFormatOptions = {}
): string {
  const rawDigits = ownProp(options, 'digits');
  const safeDigits =
    typeof rawDigits === 'number' ? clampDigits(rawDigits) : null;
  const spaced = ownProp(options, 'spaced') === true;
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    const text = typeof value === 'number' ? String(value) : 'NaN';
    if (isCs(locale)) return `${text}${NBSP}%`;
    return `${text}${spaced ? ' ' : ''}%`;
  }
  const safeValue = normalizeZero(value);
  if (isCs(locale)) {
    return `${formatCs(safeValue, safeDigits, false)}${NBSP}%`;
  }
  const num =
    safeDigits == null ? String(safeValue) : safeValue.toFixed(safeDigits);
  return `${isVi(locale) ? viDecimalComma(num) : num}${spaced ? ' ' : ''}%`;
}

export type DateInput = Date | number | string;

const DATE_FIELDS = [
  'weekday',
  'era',
  'year',
  'month',
  'day',
  'hour',
  'minute',
  'second',
  'dayPeriod',
  'dateStyle',
  'timeStyle',
] as const;

const TIME_FIELDS = ['hour', 'minute', 'second', 'timeStyle'] as const;

function sanitizeDateOptions(
  options?: Intl.DateTimeFormatOptions
): Intl.DateTimeFormatOptions | undefined {
  if (!isPlainRecord(options)) return undefined;
  let keys: string[];
  try {
    keys = Object.keys(options);
  } catch {
    return undefined;
  }
  const clean = Object.create(null) as Intl.DateTimeFormatOptions;
  let hasAny = false;
  for (let i = 0; i < keys.length; i += 1) {
    const key = keys[i]!;
    if (UNSAFE_KEYS.has(key)) continue;
    const val = ownProp(options, key);
    if (val === undefined) continue;
    setOwnProperty(
      clean,
      key,
      typeof val === 'string' ? sanitizeLoneSurrogates(val) : val
    );
    hasAny = true;
  }
  return hasAny ? clean : undefined;
}

/**
 * The English form of a date's options: standard English writes a month name
 * (`Dec 3, 2026`), never the ambiguous numeric `12/03/2026`. No date field
 * asked for gives the default `Dec 3, 2026`; a numeric or 2-digit month becomes
 * the short month name, and a 2-digit day loses its zero. A time that was
 * asked for keeps its fields (en-US prints `2:30 PM`).
 */
function englishDateOptions(
  options?: Intl.DateTimeFormatOptions
): Intl.DateTimeFormatOptions {
  const given =
    sanitizeDateOptions(options) ??
    (Object.create(null) as Intl.DateTimeFormatOptions);
  let hasDateField = false;
  for (let i = 0; i < DATE_FIELDS.length; i += 1) {
    if (ownProp(given, DATE_FIELDS[i]!) !== undefined) {
      hasDateField = true;
      break;
    }
  }
  if (!hasDateField) {
    setOwnProperty(given, 'year', 'numeric');
    setOwnProperty(given, 'month', 'short');
    setOwnProperty(given, 'day', 'numeric');
    return given;
  }
  const month = ownProp(given, 'month');
  if (month === 'numeric' || month === '2-digit') {
    setOwnProperty(given, 'month', 'short');
  }
  if (ownProp(given, 'day') === '2-digit') {
    setOwnProperty(given, 'day', 'numeric');
  }
  return given;
}

/**
 * Calendar date.
 * vi: `toLocaleDateString('vi-VN', options)` (`29/10/2026`);
 * en: `toLocaleDateString('en-US', ...)` with a month name (`Oct 29, 2026`);
 * cs: `toLocaleDateString('cs-CZ', options)` (`29. 10. 2026`).
 * An invalid date prints `Invalid Date`, as `toLocaleDateString` does.
 */
export function formatDate(
  value: DateInput,
  locale?: string | null,
  options?: Intl.DateTimeFormatOptions
): string {
  let date: Date;
  if (isDateInstance(value)) {
    date = value;
  } else if (typeof value === 'number') {
    date = new Date(normalizeZero(value));
  } else if (typeof value === 'string') {
    date = new Date(sanitizeLoneSurrogates(value));
  } else {
    return 'Invalid Date';
  }
  const ms = safeDateTime(date);
  if (!Number.isFinite(ms)) {
    return 'Invalid Date';
  }
  const safeDate = new Date(ms);
  if (isEn(locale)) {
    const opts = englishDateOptions(options);
    let hasTime = false;
    for (let i = 0; i < TIME_FIELDS.length; i += 1) {
      if (ownProp(opts, TIME_FIELDS[i]!) !== undefined) {
        hasTime = true;
        break;
      }
    }
    try {
      return hasTime
        ? safeDate.toLocaleString('en-US', opts)
        : safeDate.toLocaleDateString('en-US', opts);
    } catch {
      return safeDate.toLocaleDateString('en-US');
    }
  }
  const targetLocale = isCs(locale) ? 'cs-CZ' : 'vi-VN';
  const safeOpts = sanitizeDateOptions(options);
  try {
    return safeDate.toLocaleDateString(targetLocale, safeOpts);
  } catch {
    return safeDate.toLocaleDateString(targetLocale);
  }
}

/**
 * A display string with numbers already in it, such as a crawler's
 * `6.1" OLED` or `6.1 inch`: on cs a decimal point between two digits
 * becomes a comma (`6,1" OLED`); vi/en get the input unchanged. A null or
 * undefined input gives an empty string.
 */
export function localizeDecimalPoints(
  text: string | null | undefined,
  locale?: string | null
): string {
  if (typeof text !== 'string') return '';
  const clean = sanitizeLoneSurrogates(text);
  if (!isCs(locale)) return clean;
  return clean.replace(DECIMAL_POINT_RE, ',');
}

// Measurement units that follow a number, with or without a space or hyphen
// (`2.6GHz`, `6.1 inch`, `7.6-inch`). A word boundary follows each, so `in`,
// `x`, `g` and the like never match as the start of a word.
const MEASURE_UNIT =
  'GHz|MHz|kHz|Hz|GB|TB|MB|KB|Gbps|Mbps|mAh|Wh|nm|µm|mm|cm|km|ms|fps|MP|inch|kg|mg|ml|%';
const NOT_WORD = '(?![\\p{L}\\p{M}\\d])';
const NUM = '\\d+(?:\\.\\d+)?';

// A number, or a range of two ("1.5-2.5GHz", "2.4 - 3.1 GHz"), that a unit, an
// inch mark or a ratio follows. A single-letter unit (`4.5W`, `3.5x`) counts
// only when it touches the number. Both ends of a range convert, or neither.
const CS_DECIMAL_RE = new RegExp(
  `(?<![\\d.,])(${NUM})(?:(\\s?[-\\u2013\\u2014]\\s?)(${NUM}))?` +
    `(?=\\s?-?(${MEASURE_UNIT})${NOT_WORD}|(?:W|V|x)${NOT_WORD}|["”″]|:\\d)`,
  'gu'
);
const CS_F_NUMBER_RE = /(?<=\bf\/)(\d+)\.(\d+)/g;

// A version, not a measure: "Bluetooth 5.3", "Android 14.1", "iOS 17.2",
// "Wi-Fi 6.0", "USB 3.2", "HDMI 2.1", "v1.2". Frequencies are measures even
// here ("Wi-Fi 5.8GHz").
const VERSION_BEFORE =
  /(?:bluetooth|android|ios|ipados|harmonyos|wi-?fi|usb|hdmi|displayport|qi|gen|one ui|version|\bv)\s?$/i;
const FREQUENCY = /^[GMk]?Hz$/;

/**
 * A spec value or label with the cs decimal comma on its measured numbers
 * (`2.6GHz` is `2,6GHz`, `7.6-inch` is `7,6-inch`, `1.5-2.5GHz` is
 * `1,5-2,5GHz`, `f/1.8` is `f/1,8`), the rest of the text untouched. Versions
 * such as `Bluetooth 5.3` keep their dot. vi/en get the input unchanged.
 */
export function localizeMeasuredDecimals(
  text: string | null | undefined,
  locale?: string | null
): string {
  if (typeof text !== 'string') return '';
  const clean = sanitizeLoneSurrogates(text);
  if (!isCs(locale) || !clean.includes('.')) return clean;
  return clean
    .replace(
      CS_DECIMAL_RE,
      (
        match: string,
        a: string,
        sep: string | undefined,
        b: string | undefined,
        unit: string | undefined,
        offset: number,
        whole: string
      ) => {
        if (
          !FREQUENCY.test(unit ?? '') &&
          VERSION_BEFORE.test(whole.slice(Math.max(0, offset - 12), offset))
        ) {
          return match;
        }
        return `${a.replace('.', ',')}${sep ?? ''}${(b ?? '').replace('.', ',')}`;
      }
    )
    .replace(CS_F_NUMBER_RE, '$1,$2');
}

/**
 * Collapses runs of whitespace to one space, as `.replace(/\s+/g, ' ')` does
 * on vi/en. On cs a run that is only non-breaking spaces stays one U+00A0,
 * so `1 550 000 ₫` and `13,1 %` keep their non-breaking spaces.
 */
export function collapseWhitespace(
  text: string,
  locale?: string | null
): string {
  if (typeof text !== 'string') return '';
  const clean = sanitizeLoneSurrogates(text);
  return clean.replace(WHITESPACE_RUN_RE, (run) => collapseRun(run, locale));
}

/** The replacement for one whitespace run, see `collapseWhitespace`. */
export function collapseRun(run: string, locale?: string | null): string {
  if (typeof run !== 'string') return ' ';
  return isCs(locale) && NBSP_ONLY_RE.test(run) ? NBSP : ' ';
}
