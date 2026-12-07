const MAX_DISPLAY_SOLD_COUNT = 100_000_000;

const INVALID_SOLD_LABELS: ReadonlySet<string> = new Set([
  '0',
  'null',
  'undefined',
  'nan',
  'infinity',
  '-infinity',
  'true',
  'false',
]);

const CONTROL_CHARS_GLOBAL_RE = /\p{Cc}+/gu;
const WHITESPACE_GLOBAL_RE = /\s+/g;
const RADIX_PREFIX_RE = /^[+-]?0[xbo]/i;
const STRICT_DECIMAL_RE = /^[+-]?\d+(?:\.\d+)?$/;
const HAS_DIGIT_RE = /\p{N}/u;
const HAS_LONE_SURROGATE_RE =
  /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;
const LONE_SURROGATE_GLOBAL_RE =
  /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g;

function normalizeZero(value: number): number {
  return Object.is(value, -0) ? 0 : value;
}

function sanitizeLoneSurrogates(value: string): string {
  if (!HAS_LONE_SURROGATE_RE.test(value)) return value;
  return value.replace(LONE_SURROGATE_GLOBAL_RE, '');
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

function createCompactFormatOptions(): Intl.NumberFormatOptions {
  const options = Object.create(null) as Intl.NumberFormatOptions;
  setOwnProperty(options, 'notation', 'compact');
  setOwnProperty(options, 'maximumFractionDigits', 1);
  return options;
}

function createPlainFormatOptions(): Intl.NumberFormatOptions {
  return Object.create(null) as Intl.NumberFormatOptions;
}

function parseDecimalSoldCount(raw: unknown): number {
  if (typeof raw === 'number') {
    return Number.isFinite(raw) ? normalizeZero(raw) : NaN;
  }
  if (typeof raw === 'string') {
    if (raw.length === 0 || raw.length > 512) return NaN;
    const trimmed = sanitizeLoneSurrogates(raw)
      .replace(CONTROL_CHARS_GLOBAL_RE, '')
      .trim();
    if (
      !trimmed ||
      trimmed.length > 32 ||
      RADIX_PREFIX_RE.test(trimmed) ||
      !STRICT_DECIMAL_RE.test(trimmed)
    ) {
      return NaN;
    }
    const n = Number(trimmed);
    return Number.isFinite(n) ? normalizeZero(n) : NaN;
  }
  return NaN;
}

function resolveSafeSoldLocale(locale: unknown): string {
  if (
    typeof locale !== 'string' ||
    locale.length === 0 ||
    locale.length > 128
  ) {
    return 'vi-VN';
  }
  const cleaned = sanitizeLoneSurrogates(locale)
    .replace(CONTROL_CHARS_GLOBAL_RE, '')
    .trim();
  if (!cleaned || cleaned.length > 35) return 'vi-VN';
  try {
    const canonical = Intl.getCanonicalLocales(cleaned);
    const first = Object.hasOwn(canonical, 0) ? canonical[0] : undefined;
    return typeof first === 'string' && first ? first : 'vi-VN';
  } catch {
    return 'vi-VN';
  }
}

/**
 * Sold count for display (DOS/Rate-Services#201). When the marketplace only
 * showed a label ("20k+"), `historical_sold` holds that label's floor and
 * `historical_sold_display` the label: show it as a floor, never as an exact
 * number. Vietnamese pages keep the marketplace's own label; other locales get
 * a compact floor with "+" ("1tr+" means nothing outside Vietnamese).
 */
export function formatSoldCount(
  historicalSold: number,
  historicalSoldDisplay: string | null | undefined,
  locale: string
): string {
  const rawSold = parseDecimalSoldCount(historicalSold);
  const sold =
    Number.isFinite(rawSold) && rawSold > 0 && rawSold <= MAX_DISPLAY_SOLD_COUNT
      ? normalizeZero(Math.trunc(rawSold))
      : 0;
  const rawLabel =
    typeof historicalSoldDisplay === 'string'
      ? sanitizeLoneSurrogates(
          sanitizeLoneSurrogates(historicalSoldDisplay.slice(0, 256))
            .replace(CONTROL_CHARS_GLOBAL_RE, ' ')
            .replace(WHITESPACE_GLOBAL_RE, ' ')
            .trim()
            .slice(0, 40)
        )
      : '';
  const label =
    rawLabel &&
    !Set.prototype.has.call(INVALID_SOLD_LABELS, rawLabel.toLowerCase()) &&
    HAS_DIGIT_RE.test(rawLabel)
      ? rawLabel
      : '';
  const safeLocale = resolveSafeSoldLocale(locale);
  const isVi = safeLocale === 'vi' || safeLocale.startsWith('vi-');
  if (label && sold > 0) {
    if (isVi) return label;
    // Round down first: the label is a lower bound, so 1,950 must not show
    // "2K+". Compact notation with one decimal shows 0.1 of the unit.
    const step =
      sold >= 1_000_000_000
        ? 100_000_000
        : sold >= 1_000_000
          ? 100_000
          : sold >= 1_000
            ? 100
            : 1;
    const floored = normalizeZero(Math.floor(sold / step) * step);
    try {
      const compact = new Intl.NumberFormat(
        safeLocale,
        createCompactFormatOptions()
      ).format(floored);
      return `${compact}+`;
    } catch {
      return `${floored}+`;
    }
  }
  try {
    return new Intl.NumberFormat(
      isVi ? 'vi-VN' : safeLocale,
      createPlainFormatOptions()
    ).format(sold);
  } catch {
    return String(sold);
  }
}

/**
 * Whether the store reported a sold count. Many retail sites publish none,
 * and their 0 must not read as "nobody bought this" (DOS/Rate#1252).
 */
export function hasSoldCount(historicalSold: unknown): boolean {
  const sold = parseDecimalSoldCount(historicalSold);
  return Number.isFinite(sold) && sold >= 1 && sold <= MAX_DISPLAY_SOLD_COUNT;
}
