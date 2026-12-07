import { formatDecimal } from './locale-format';

const HAS_LONE_SURROGATE_RE =
  /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;
const LONE_SURROGATE_RE =
  /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g;

function normalizeZero(value: number): number {
  return Object.is(value, -0) ? 0 : value;
}

function sanitizeLoneSurrogates(value: string): string {
  if (!HAS_LONE_SURROGATE_RE.test(value)) return value;
  return value.replace(LONE_SURROGATE_RE, '');
}

const MAX_LOCALE_INPUT_LEN = 128;
const MAX_UNIT_SUFFIX_LEN = 128;

function sanitizeBoundedText(value: unknown, maxLen: number): string {
  if (typeof value !== 'string') return '';
  const bounded = value.length > maxLen ? value.slice(0, maxLen) : value;
  return sanitizeLoneSurrogates(bounded);
}

/**
 * A slider value for a visitor: whole numbers as they are, a fraction with the
 * locale's decimal sign (`0,5` vi and cs, `0.5` en; DOS/Rate#2431).
 */
export function formatSliderNumber(
  value: number,
  locale?: string | null
): string {
  if (typeof value !== 'number') return 'NaN';
  if (!Number.isFinite(value)) return String(value);
  const safeValue = normalizeZero(value);
  if (Number.isInteger(safeValue)) return String(safeValue);
  const text = String(safeValue);
  const dot = text.indexOf('.');
  const fractionLength = dot === -1 ? 0 : text.length - dot - 1;
  const safeLocale =
    typeof locale === 'string'
      ? sanitizeBoundedText(locale, MAX_LOCALE_INPUT_LEN)
      : null;
  return formatDecimal(
    safeValue,
    safeLocale,
    Math.min(2, Math.max(1, fractionLength))
  );
}

/**
 * The spoken value of a slider handle: the number and its unit, so a screen
 * reader says "2 trieu dong" instead of a bare "2" (DOS/Rate#2307).
 */
export function sliderValueText(
  value: number,
  unitSuffix = '',
  locale?: string | null
): string {
  const text = formatSliderNumber(value, locale);
  const cleanUnit = sanitizeBoundedText(unitSuffix, MAX_UNIT_SUFFIX_LEN);
  return cleanUnit.length > 0 ? `${text} ${cleanUnit}` : text;
}
