// How a 0-5 rating is shown on screen (DOS/Rate#1528): stars with a
// fractional fill, the value at one decimal and the count in parentheses.
// The value itself is never changed here, only rounded for display.

import {
  formatDecimal,
  formatDecimalMachine,
  toFormatLocale,
  type FormatLocale,
} from './locale-format';

/** The colour band of a rating: green, orange or red stars. */
export type RatingTone = 'good' | 'fair' | 'poor';

/** 5-tier Trustpilot-style star colour band (DOS/Rate#3501). */
export type StarTier = 't5' | 't4' | 't3' | 't2' | 't1';

/** At or above this the stars are green. */
const RATING_GOOD_MIN = 4.0;
/** At or above this (and below good) the stars are orange; below, red. */
const RATING_FAIR_MIN = 3.0;

const POSITIVE_DECIMAL_RE = /^(\d+)(?:\.(\d+))?(?:e([+-]?\d+))?$/i;
const RADIX_PREFIX_RE = /^[+-]?0[xbo]/i;
const CONTROL_CHAR_RE = /\p{Cc}/u;
const HAS_LONE_SURROGATE_RE =
  /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;
const MAX_RATING_RAW_STR_LEN = 128;
const MAX_LOCALE_STR_LEN = 32;

const LOCALE_TAG_MAP: ReadonlyMap<FormatLocale, string> = new Map<
  FormatLocale,
  string
>([
  ['vi', 'vi-VN'],
  ['en', 'en-US'],
  ['cs', 'cs-CZ'],
]);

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

const COUNT_FORMAT_OPTS: Intl.NumberFormatOptions = (() => {
  const opts = Object.create(null) as Intl.NumberFormatOptions;
  setOwnProperty(opts, 'maximumFractionDigits', 0);
  return opts;
})();

function normalizeZero(value: number): number {
  return Object.is(value, -0) ? 0 : value;
}

function normalizeScoreDigits(digits: unknown): number {
  if (typeof digits !== 'number' || !Number.isInteger(digits) || digits < 0) {
    return 1;
  }
  return normalizeZero(Math.min(6, digits));
}

function safeLocaleInput(locale: unknown): string | undefined {
  if (
    typeof locale !== 'string' ||
    locale.length > MAX_LOCALE_STR_LEN ||
    HAS_LONE_SURROGATE_RE.test(locale)
  ) {
    return undefined;
  }
  return locale;
}

function parseSafeRatingNumber(value: unknown): number {
  if (typeof value === 'number') {
    return Number.isFinite(value) ? normalizeZero(value) : Number.NaN;
  }
  if (typeof value === 'string') {
    if (
      value.length > MAX_RATING_RAW_STR_LEN ||
      HAS_LONE_SURROGATE_RE.test(value) ||
      CONTROL_CHAR_RE.test(value)
    ) {
      return Number.NaN;
    }
    const cleaned = value.trim();
    if (!cleaned || cleaned.length > 64 || RADIX_PREFIX_RE.test(cleaned)) {
      return Number.NaN;
    }
    const parsed = Number(cleaned);
    return Number.isFinite(parsed) ? normalizeZero(parsed) : Number.NaN;
  }
  return Number.NaN;
}

/** A finite rating above 0, kept within 0-5; anything else is no rating. */
export function displayRating(value: unknown): number | null {
  const n = parseSafeRatingNumber(value);
  if (!Number.isFinite(n) || n <= 0) return null;
  return Math.min(5, n);
}

/**
 * Decimal-safe half-up fixed-point string (`1.005 -> "1.01"`, `4.345 -> "4.35"`,
 * `4.35 -> "4.4"` at 1 digit). Reads the shortest decimal form of `value`
 * instead of scaling in binary float or calling `toFixed` on a midpoint
 * (DOS/Rate#1647). Non-finite or non-positive values print zero (`0.0`).
 */
export function formatScoreFixed(value: number, digits = 1): string {
  const d = normalizeScoreDigits(digits);
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) {
    return d === 0 ? '0' : `0.${'0'.repeat(d)}`;
  }
  const match = POSITIVE_DECIMAL_RE.exec(String(value));
  if (!match) return value.toFixed(d);
  const digitsOnly = match[1] + (match[2] ?? '');
  const fracLen = (match[2] ?? '').length;
  const exp = match[3] ? Number(match[3]) : 0;
  const shift = exp - fracLen + d;
  if (shift > 20) return value.toFixed(d);
  let roundedScaled: bigint;
  if (shift >= 0) {
    roundedScaled = BigInt(digitsOnly) * 10n ** BigInt(shift);
  } else if (-shift > digitsOnly.length) {
    roundedScaled = 0n;
  } else {
    const div = 10n ** BigInt(-shift);
    roundedScaled = (BigInt(digitsOnly) + div / 2n) / div;
  }
  const s = roundedScaled.toString().padStart(d + 1, '0');
  return d === 0 ? s : `${s.slice(0, -d)}.${s.slice(-d)}`;
}

/** Decimal-safe half-up rounding to `digits` decimals (`0` when `<= 0`). */
export function roundScore(value: number, digits = 1): number {
  const rounded = Number(formatScoreFixed(value, digits));
  return Number.isFinite(rounded) ? normalizeZero(rounded) : 0;
}

/**
 * A score as the page shows it: one decimal, rounded once (D3). This is the
 * one rounding of a 0-5 rating, shared by the star display, the compare and
 * versus marks, the API's `rating_score_5` and the `minRating` filter.
 *
 * It rounds half up on the decimal value, like the database does
 * (`round(numeric, 1)`): a stored 4.350 is 4.4. `toFixed(1)` alone reads the
 * binary float, which sits just under 4.35, and gives 4.3 (DOS/Rate#1631).
 */
export function displayedScore5(score: number): number {
  return typeof score === 'number' && Number.isFinite(score) && score > 0
    ? roundScore(score, 1)
    : 0;
}

/** The value at the printed precision, rounded half up on the decimal value. */
function shownValue(value: number, digits: number): number {
  return roundScore(value, digits);
}

/**
 * The band of the value as it is printed, so a 3.96 shown as "4.0" is
 * green, never an orange "4.0".
 */
export function ratingTone(value: number, digits = 1): RatingTone {
  const shown = shownValue(value, digits);
  if (shown >= RATING_GOOD_MIN) return 'good';
  if (shown >= RATING_FAIR_MIN) return 'fair';
  return 'poor';
}

/**
 * 5-tier star colour band judged on the printed value so a displayed score
 * always matches its star colour (DOS/Rate#3501).
 */
export function ratingStarTier(value: number, digits = 1): StarTier {
  const shown = shownValue(value, digits);
  if (shown >= 4.3) return 't5';
  if (shown >= 3.8) return 't4';
  if (shown >= 2.8) return 't3';
  if (shown >= 1.8) return 't2';
  return 't1';
}

/** Filled share of the five stars, 0-100, as printed. */
export function ratingFillPercent(value: number, digits = 1): number {
  const shown = shownValue(value, digits);
  const pct = (shown / 5) * 100;
  return normalizeZero(
    Math.max(0, Math.min(100, Number.isFinite(pct) ? pct : 0))
  );
}

/**
 * The value as printed: `4.6` (vi, en), `4,6` (cs). At one decimal a value
 * that is not a score above 0 prints as `0.0`; callers show their own empty
 * state for it.
 */
export function formatRatingValue(
  value: number,
  locale: string | null | undefined,
  digits = 1
): string {
  const d = normalizeScoreDigits(digits);
  return formatDecimal(shownValue(value, d), safeLocaleInput(locale), d);
}

/**
 * The same value for a `data-rating` attribute that tests and scripts read
 * back: `4.6` on vi and en, `4,6` on cs. Never shown to a visitor.
 */
export function formatRatingAttr(
  value: number,
  locale: string | null | undefined,
  digits = 1
): string {
  const d = normalizeScoreDigits(digits);
  return formatDecimalMachine(shownValue(value, d), safeLocaleInput(locale), d);
}

/**
 * A review count with the locale's thousands separator: `11.204` (vi),
 * `11,204` (en), `11 204` (cs, non-breaking).
 */
export function formatRatingCount(
  count: number,
  locale: string | null | undefined
): string {
  const n =
    typeof count === 'number' && Number.isFinite(count) && count > 0
      ? normalizeZero(Math.min(Number.MAX_SAFE_INTEGER, Math.round(count)))
      : 0;
  const tag =
    LOCALE_TAG_MAP.get(toFormatLocale(safeLocaleInput(locale))) ?? 'vi-VN';
  try {
    return n.toLocaleString(tag, COUNT_FORMAT_OPTS);
  } catch {
    return String(n);
  }
}

/**
 * An expert, lab or criteria score stored on 0-10, as the 0-5 star value the
 * page shows (score / 2, then the one rounding of `displayedScore5`). Users
 * never see the 10-point number: every rating Rate shows is stars on a 5-star
 * scale (DOS/Rate#2062); the 0-10 value stays in stored data and the API.
 * Returns null when there is no score above 0.
 */
export function expertScore10ToStars5(score10: unknown): number | null {
  const n = parseSafeRatingNumber(score10);
  if (!Number.isFinite(n) || n <= 0) return null;
  const stars = displayedScore5(Math.min(10, n) / 2);
  return stars > 0 ? stars : null;
}

/**
 * A 0-5 rating (or a gap between two) for text-only places: `★ 4.8`, never a
 * bare "4.8" (AGENTS.md 0.8, DOS/Rate#2194).
 */
export function formatStarsText(
  value5: number,
  locale: string | null | undefined,
  digits = 1
): string {
  return `★ ${formatRatingValue(value5, locale, digits)}`;
}

/**
 * The star form of an expert score for text-only places (Markdown, share
 * text, OG images): `★ 3.1`. Null when there is no score above 0.
 */
export function formatExpertStarsText(
  score10: unknown,
  locale: string | null | undefined
): string | null {
  const stars = expertScore10ToStars5(score10);
  return stars == null ? null : `★ ${formatRatingValue(stars, locale, 1)}`;
}
