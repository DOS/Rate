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

/** Maps any page locale to a formatter locale; anything unknown is `vi`. */
export function toFormatLocale(locale?: string | null): FormatLocale {
  if (typeof locale !== 'string') return 'vi';
  const primary = locale.trim().slice(0, 32).toLowerCase().split(/[-_]/)[0];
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
  return text.replace(/^(-?\d+)\.(\d+)$/, '$1,$2');
}

const csNumberFormats = new Map<string, Intl.NumberFormat>();

function csNumberFormat(
  digits: number | null,
  useGrouping: boolean
): Intl.NumberFormat {
  const key = `${digits ?? 'auto'}:${useGrouping ? 1 : 0}`;
  let nf = csNumberFormats.get(key);
  if (!nf) {
    nf = new Intl.NumberFormat('cs-CZ', {
      useGrouping,
      ...(digits == null
        ? { maximumFractionDigits: 20 }
        : { minimumFractionDigits: digits, maximumFractionDigits: digits }),
    });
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
  if (!Number.isFinite(value)) return String(value);
  const exact = digits == null ? String(value) : value.toFixed(digits);
  // Intl accepts a decimal string and keeps all of its digits.
  return csNumberFormat(digits, useGrouping).format(exact as unknown as number);
}

/**
 * Grouped integer or plain number, e.g. a price without its currency sign,
 * a follower count or a budget inside a message.
 * vi: `value.toLocaleString('vi-VN')` (`1.550.000`); en: `1,550,000`;
 * cs: `1 550 000`.
 */
export function formatNumber(value: number, locale?: string | null): string {
  if (isEn(locale)) return value.toLocaleString('en-US');
  if (isCs(locale)) {
    if (!Number.isFinite(value)) return value.toLocaleString('cs-CZ');
    return value.toLocaleString('cs-CZ', { maximumFractionDigits: 3 });
  }
  return value.toLocaleString('vi-VN');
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
  const symbol = options.symbol ?? '₫';
  const space = isCs(locale) ? NBSP : ' ';
  return `${formatNumber(value, locale)}${space}${symbol}`;
}

export function normalizePriceCurrency(
  currency?: string | null
): 'VND' | 'PCT' {
  return typeof currency === 'string' && currency.trim().toUpperCase() === 'PCT'
    ? 'PCT'
    : 'VND';
}

export function sanitizeCurrencyPriceValue(
  raw: number,
  currency?: string | null
): number {
  if (!Number.isFinite(raw) || raw <= 0) return 0;
  return normalizePriceCurrency(currency) === 'PCT'
    ? Math.round(raw * 100) / 100
    : Math.round(raw);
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

const YEARLY_PCT_UNIT_SUFFIX: Record<FormatLocale, string> = {
  vi: '/năm',
  en: '/yr',
  cs: '/rok',
};

const MONTHLY_VND_UNIT_SUFFIX: Record<FormatLocale, string> = {
  vi: '/tháng',
  en: '/mo',
  cs: '/měs.',
};

const PER_PERSON_VND_UNIT_SUFFIX: Record<FormatLocale, string> = {
  vi: '/người',
  en: '/person',
  cs: '/os.',
};

const PER_NIGHT_VND_UNIT_SUFFIX: Record<FormatLocale, string> = {
  vi: '/đêm',
  en: '/night',
  cs: '/noc',
};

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
    return YEARLY_PCT_UNIT_SUFFIX[loc];
  }
  const normalizedUnit =
    typeof priceUnit === 'string' ? priceUnit.trim().toLowerCase() : '';
  if (normalizedUnit === 'vnd_per_month') {
    return MONTHLY_VND_UNIT_SUFFIX[loc];
  }
  if (normalizedUnit === 'vnd_per_person') {
    return PER_PERSON_VND_UNIT_SUFFIX[loc];
  }
  if (normalizedUnit === 'vnd_per_night_ref') {
    return PER_NIGHT_VND_UNIT_SUFFIX[loc];
  }
  const normalizedCategory =
    typeof categorySlug === 'string'
      ? (
          categorySlug.trim().replace(/^\/+/, '').split('/')[0] ?? ''
        ).toLowerCase()
      : '';
  if (
    normalizedCategory === 'internet-telecom' ||
    normalizedCategory === 'vps-hosting'
  ) {
    return MONTHLY_VND_UNIT_SUFFIX[loc];
  }
  if (normalizedCategory === 'credit-cards') {
    return YEARLY_PCT_UNIT_SUFFIX[loc];
  }
  if (normalizedCategory === 'restaurants' || normalizedCategory === 'cafes') {
    return PER_PERSON_VND_UNIT_SUFFIX[loc];
  }
  if (normalizedCategory === 'hotels' || normalizedCategory === 'homestays') {
    return PER_NIGHT_VND_UNIT_SUFFIX[loc];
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
  const includeUnit = options.includeUnitSuffix !== false;
  const suffix = includeUnit
    ? resolveListingUnitSuffix(
        normalizedCurrency,
        options.categorySlug,
        locale,
        options.priceUnit
      )
    : '';
  if (normalizedCurrency === 'PCT') {
    const safePct = Math.round(value * 100) / 100;
    return `${formatPercent(safePct, locale)}${suffix}`;
  }
  return `${formatPriceVnd(Math.round(value), locale)}${suffix}`;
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
  if (isCs(locale)) return formatCs(value, digits, options.grouping ?? false);
  const text = value.toFixed(digits);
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
  if (isCs(locale)) return formatCs(value, digits, false);
  return value.toFixed(digits);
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
  if (!isCs(locale)) return String(value);
  if (typeof value === 'number') return formatCs(value, null, false);
  const trimmed = value.trim();
  if (!/^-?\d+(\.\d+)?$/.test(trimmed)) return value;
  const dot = trimmed.indexOf('.');
  const digits = dot === -1 ? 0 : trimmed.length - dot - 1;
  return formatCs(Number(trimmed), digits, false);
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
  const { digits, spaced = false } = options;
  if (isCs(locale)) {
    return `${formatCs(value, digits ?? null, false)}${NBSP}%`;
  }
  const num = digits == null ? String(value) : value.toFixed(digits);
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
  const given = options ?? {};
  if (!DATE_FIELDS.some((field) => given[field] !== undefined)) {
    return { ...given, year: 'numeric', month: 'short', day: 'numeric' };
  }
  const next = { ...given };
  if (next.month === 'numeric' || next.month === '2-digit') {
    next.month = 'short';
  }
  if (next.day === '2-digit') next.day = 'numeric';
  return next;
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
  const date = value instanceof Date ? value : new Date(value);
  if (isEn(locale)) {
    const opts = englishDateOptions(options);
    const hasTime = ['hour', 'minute', 'second', 'timeStyle'].some(
      (field) => opts[field as keyof Intl.DateTimeFormatOptions] !== undefined
    );
    return hasTime
      ? date.toLocaleString('en-US', opts)
      : date.toLocaleDateString('en-US', opts);
  }
  return date.toLocaleDateString(isCs(locale) ? 'cs-CZ' : 'vi-VN', options);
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
  if (!isCs(locale)) return text;
  return text.replace(/(?<=\d)\.(?=\d)/g, ',');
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
  `(?<![\\d.,])(${NUM})(?:(\\s?[-–—]\\s?)(${NUM}))?` +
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
  if (!isCs(locale) || !text.includes('.')) return text;
  return text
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
  return text.replace(/\s+/g, (run) => collapseRun(run, locale));
}

/** The replacement for one whitespace run, see `collapseWhitespace`. */
export function collapseRun(run: string, locale?: string | null): string {
  return isCs(locale) && /^[\xa0]+$/.test(run) ? NBSP : ' ';
}
