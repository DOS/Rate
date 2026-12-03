import { formatDecimal } from './locale-format';

/**
 * A slider value for a visitor: whole numbers as they are, a fraction with the
 * locale's decimal sign (`0,5` vi and cs, `0.5` en; DOS/Rate#2431).
 */
export function formatSliderNumber(
  value: number,
  locale?: string | null
): string {
  if (!Number.isFinite(value) || Number.isInteger(value)) return String(value);
  const fraction = String(value).split('.')[1] ?? '';
  return formatDecimal(
    value,
    locale,
    Math.min(2, Math.max(1, fraction.length))
  );
}

/**
 * The spoken value of a slider handle: the number and its unit, so a screen
 * reader says "2 triệu đồng" instead of a bare "2" (DOS/Rate#2307).
 */
export function sliderValueText(
  value: number,
  unitSuffix = '',
  locale?: string | null
): string {
  const text = formatSliderNumber(value, locale);
  return unitSuffix ? `${text} ${unitSuffix}` : text;
}
