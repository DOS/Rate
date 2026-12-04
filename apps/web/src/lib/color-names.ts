import { isVietnamese } from './content-lang';
import { normalizeRateLocale } from './rate-i18n';

/**
 * Vietnamese color names, as the data stores them, in English
 * (DOS/Rate#2634). Longest phrases first: "Xanh Da Trời" must win over a
 * shorter match inside it. The marketing suffix after the base color
 * ("Cobalt", "Graphite", "Cream") is not in the map and stays as it is.
 */
const COLOR_PHRASES_EN: ReadonlyArray<readonly [string, string]> = [
  ['Xanh Da Trời', 'Sky Blue'],
  ['Xanh Mây Trời', 'Cloud Blue'],
  ['Xanh Lưu Ly', 'Ultramarine'],
  ['Xanh Mòng Két', 'Teal'],
  ['Xanh Dương', 'Blue'],
  ['Xanh Lam', 'Blue'],
  ['Xanh Lá', 'Green'],
  ['Xanh Mint', 'Mint Green'],
  ['Xanh Navy', 'Navy Blue'],
  ['Tím Phong Lan', 'Orchid Purple'],
  ['Tím', 'Purple'],
  ['Đen', 'Black'],
  ['Trắng', 'White'],
  ['Hồng', 'Pink'],
  ['Xám', 'Gray'],
  ['Vàng', 'Yellow'],
  ['Đỏ', 'Red'],
  ['Cam', 'Orange'],
  ['Bạc', 'Silver'],
  ['Nâu', 'Brown'],
  ['Kem', 'Cream'],
];

const escapeRegExp = (value: string): string =>
  value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

// A phrase only matches whole words, Vietnamese letters included, so "Cam" is
// not found inside "Camera" and "Tím" not inside "Tímx".
const COLOR_PATTERNS_EN: ReadonlyArray<readonly [RegExp, string]> =
  COLOR_PHRASES_EN.map(([phrase, english]) => [
    new RegExp(
      `(?<![\\p{L}\\p{M}])${escapeRegExp(phrase).replace(/ /g, '\\s+')}(?![\\p{L}\\p{M}])`,
      'giu'
    ),
    english,
  ]);

/**
 * A color name as the page shows it in `locale`. The `en` locale gets the
 * English base color; every other locale, and a name the map does not fully
 * cover, keeps the stored text (the Vietnamese page is unchanged).
 */
export function localizeColorName(
  raw: string | null | undefined,
  locale?: string
): string {
  const text = typeof raw === 'string' ? raw.trim() : '';
  if (!text || normalizeRateLocale(locale) !== 'en') return text;
  const source = text.normalize('NFC');
  let result = source;
  for (const [pattern, english] of COLOR_PATTERNS_EN) {
    result = result.replace(pattern, english);
  }
  // A Vietnamese word the map does not know ("Xanh" alone is blue or green)
  // keeps the whole stored name rather than a half translated one.
  if (isVietnamese(result) || /(?<![\p{L}])xanh(?![\p{L}])/iu.test(result)) {
    return text;
  }
  return result.replace(/\s+/g, ' ').trim();
}

/** {@link localizeColorName} over a list, dropping empty entries. */
export function localizeColorNames(
  raw: readonly (string | null | undefined)[] | null | undefined,
  locale?: string
): string[] {
  return (raw ?? [])
    .map((c) => localizeColorName(c, locale))
    .filter((c) => c !== '');
}
