// Locale-aware number, price, percent and date formatting for page text
// (DOS/Rate#1369).
//
// Vietnamese pages keep the exact strings they printed before this module
// existed: VND grouping through `toLocaleString('vi-VN')`, decimal comma for
// displayed decimals, dates through `toLocaleDateString('vi-VN')`.
// English pages use standard English formats (DOS/Rate#2441): comma thousands
// (`2,690,000 ₫`), a dot for decimals, and an unambiguous month-name date
// (`Dec 3, 2026`) instead of the Vietnamese day-first `3/12/2026`.
//
// API payloads and CSV/JSON exports do not go through this module; they keep
// their fixed machine-readable form, while page text and localized Copy
// Markdown summaries format through these helpers (DOS/Rate#1711, #1842).

export type FormatLocale = 'vi' | 'en';

/** U+00A0 non-breaking space constant. */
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
const WHITESPACE_RUN_RE = /\s+/g;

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

/** Maps any page locale to a formatter locale; anything unknown is `vi`. */
export function toFormatLocale(locale?: string | null): FormatLocale {
  if (typeof locale !== 'string') return 'vi';
  const primary = sanitizeLoneSurrogates(locale)
    .trim()
    .slice(0, 32)
    .toLowerCase()
    .split(LOCALE_SEP_RE)[0];
  return primary === 'en' ? 'en' : 'vi';
}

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

/**
 * Grouped integer or plain number, e.g. a price without its currency sign,
 * a follower count or a budget inside a message.
 * vi: `value.toLocaleString('vi-VN')` (`1.550.000`); en: `1,550,000`.
 */
export function formatNumber(value: number, locale?: string | null): string {
  if (typeof value !== 'number') return 'NaN';
  if (!Number.isFinite(value)) return String(value);
  const safeValue = normalizeZero(value);
  if (isEn(locale)) return safeValue.toLocaleString('en-US');
  return safeValue.toLocaleString('vi-VN');
}

export interface PriceFormatOptions {
  /** Currency sign after the number; `₫` by default. */
  symbol?: string;
}

/**
 * Price in VND with its sign.
 * vi: `${value.toLocaleString('vi-VN')} ₫` (`1.550.000 ₫`); en: `1,550,000 ₫`.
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
  return `${formatNumber(value, locale)} ${symbol}`;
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
  /** Append localized unit suffixes (`%/năm`/`/yr`, `/tháng`/`/mo`, `/người`/`/person`, `/đêm`/`/night`). Default `true`. */
  includeUnitSuffix?: boolean;
  /** Optional explicit place price unit (`'vnd_per_person'` | `'vnd_per_night_ref'`) overriding category default. */
  priceUnit?: PlacePriceUnit | string | null;
}

const YEARLY_PCT_UNIT_SUFFIX: ReadonlyMap<FormatLocale, string> = new Map([
  ['vi', '/năm'],
  ['en', '/yr'],
]);

const MONTHLY_VND_UNIT_SUFFIX: ReadonlyMap<FormatLocale, string> = new Map([
  ['vi', '/tháng'],
  ['en', '/mo'],
]);

const PER_PERSON_VND_UNIT_SUFFIX: ReadonlyMap<FormatLocale, string> = new Map([
  ['vi', '/người'],
  ['en', '/person'],
]);

const PER_NIGHT_VND_UNIT_SUFFIX: ReadonlyMap<FormatLocale, string> = new Map([
  ['vi', '/đêm'],
  ['en', '/night'],
]);

/**
 * Returns the localized periodic or unit suffix for a currency + category + price_unit pair,
 * such as `'/năm'`/`'/yr'` for `'PCT'` rates, `'/tháng'`/`'/mo'`
 * for `'internet-telecom'`, `'/người'`/`'/person'` for `'restaurants'`/`'cafes'`
 * or `'vnd_per_person'`, and `'/đêm'`/`'/night'` for `'hotels'`/`'homestays'` or `'vnd_per_night_ref'`.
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
 * preserving up to 2 decimal places for `PCT` (e.g. `5,4%/năm`, `5.4%/yr`)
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
  /** Retained for caller compatibility; vi/en fixed decimals do not group thousands. */
  grouping?: boolean;
}

/**
 * Fixed-digit decimal such as a rating or a screen size.
 * en: `value.toFixed(digits)` (`4.92`, `5.0`); vi uses the decimal comma
 * (`4,92`, `5,0`). Use `formatDecimalMachine` for an attribute that code parses.
 */
export function formatDecimal(
  value: number,
  locale: string | null | undefined,
  digits: number,
  _options: DecimalFormatOptions = {}
): string {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    return typeof value === 'number' ? String(value) : 'NaN';
  }
  const safeValue = normalizeZero(value);
  const safeDigits = clampDigits(digits);
  const text = safeValue.toFixed(safeDigits);
  return isVi(locale) ? viDecimalComma(text) : text;
}

/**
 * Machine-readable decimal with a dot separator for `data-*` attributes that
 * tests and scripts read back with `Number()`; never for text a visitor reads.
 */
export function formatDecimalMachine(
  value: number,
  _locale: string | null | undefined,
  digits: number
): string {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    return typeof value === 'number' ? String(value) : 'NaN';
  }
  const safeValue = normalizeZero(value);
  const safeDigits = clampDigits(digits);
  return safeValue.toFixed(safeDigits);
}

/**
 * A number shown as-is: `String(value)` (`13.1`). `null` and `undefined` print
 * an empty string, like an ICU message argument does.
 */
export function formatPlainNumber(
  value: number | string | null | undefined,
  _locale?: string | null
): string {
  if (value == null) return '';
  if (typeof value === 'number') {
    const safeValue = normalizeZero(value);
    return String(safeValue);
  }
  if (typeof value !== 'string') return '';
  return sanitizeLoneSurrogates(value);
}

/**
 * The number inside a percent message (`{pct}%`): `formatPlainNumber`, but
 * with the Vietnamese decimal comma (`92,4`). en keeps the dot (DOS/Rate#2345).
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
   * Put a space before `%` (`13.1 %`). Default false (`13.1%`).
   */
  spaced?: boolean;
}

/**
 * Percent of a value that is already in percent units (13.1 means 13.1 %).
 * vi: `13,1%` (decimal comma); en: `13.1%` (`spaced` adds a space).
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
    return `${text}${spaced ? ' ' : ''}%`;
  }
  const safeValue = normalizeZero(value);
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
 * en: `toLocaleDateString('en-US', ...)` with a month name (`Oct 29, 2026`).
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
  const safeOpts = sanitizeDateOptions(options);
  try {
    return safeDate.toLocaleDateString('vi-VN', safeOpts);
  } catch {
    return safeDate.toLocaleDateString('vi-VN');
  }
}

/**
 * Returns a sanitized display string unchanged for vi/en. A null or undefined
 * input gives an empty string.
 */
export function localizeDecimalPoints(
  text: string | null | undefined,
  _locale?: string | null
): string {
  if (typeof text !== 'string') return '';
  return sanitizeLoneSurrogates(text);
}

/**
 * Returns a sanitized spec value or label unchanged for vi/en.
 */
export function localizeMeasuredDecimals(
  text: string | null | undefined,
  _locale?: string | null
): string {
  if (typeof text !== 'string') return '';
  return sanitizeLoneSurrogates(text);
}

/**
 * Collapses runs of whitespace to one space, as `.replace(/\s+/g, ' ')` does.
 */
export function collapseWhitespace(
  text: string,
  _locale?: string | null
): string {
  if (typeof text !== 'string') return '';
  const clean = sanitizeLoneSurrogates(text);
  return clean.replace(WHITESPACE_RUN_RE, ' ');
}

/** The replacement for one whitespace run, see `collapseWhitespace`. */
export function collapseRun(_run: string, _locale?: string | null): string {
  return ' ';
}
