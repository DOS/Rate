import { isVietnamese } from './content-lang';
import { normalizeRateLocale } from './rate-i18n';

/**
 * Vietnamese color names, as the data stores them, in English
 * (DOS/Rate#2634). A name is read as a run of whole phrases, longest first, so
 * a compound is never translated word by word: "Vàng Hồng" and "Hồng Vàng" are
 * Rose Gold, not "Yellow Pink". The marketing suffix after the base color
 * ("Cobalt", "Graphite", "Cream") is not in the map and stays as it is.
 */
const COLOR_PHRASES_EN: ReadonlyArray<readonly [string, string]> = [
  // Compounds first.
  ['Vàng Hồng', 'Rose Gold'],
  ['Hồng Vàng', 'Rose Gold'],
  ['Tím Than', 'Dark Purple'],
  ['Tím Phong Lan', 'Orchid Purple'],
  ['Xanh Da Trời', 'Sky Blue'],
  ['Xanh Mây Trời', 'Cloud Blue'],
  ['Xanh Lưu Ly', 'Ultramarine'],
  ['Xanh Mòng Két', 'Teal'],
  ['Xanh Dương', 'Blue'],
  ['Xanh Lam', 'Blue'],
  ['Xanh Lá', 'Green'],
  ['Xanh Mint', 'Mint Green'],
  ['Xanh Navy', 'Navy Blue'],
  // Single base colors.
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
  // The finish, as in "Vàng Hồng Titan": Rose Gold Titanium.
  ['Titan', 'Titanium'],
];

/** Lowercase, accents stripped, đ as d: "Than" and "Thân" compare equal. */
const fold = (word: string): string =>
  word
    .normalize('NFD')
    .replace(/\p{M}+/gu, '')
    .replace(/[đĐ]/g, 'd')
    .toLowerCase();

const tokensOf = (text: string): string[] =>
  text.normalize('NFC').split(/\s+/).filter(Boolean);

// Longest phrase first, so a compound wins over the single colors in it.
const PHRASES = COLOR_PHRASES_EN.map(([vi, en]) => ({
  words: tokensOf(vi).map((w) => w.toLowerCase()),
  en,
})).sort((a, b) => b.words.length - a.words.length);

/**
 * Vietnamese words without diacritics that can be left over next to a mapped
 * color ("Than", "Nhạt"), plus every word of the map itself: a name that still
 * holds one of them is not fully translated.
 */
const VIETNAMESE_ASCII_WORDS: ReadonlySet<string> = new Set([
  ...COLOR_PHRASES_EN.flatMap(([vi]) => tokensOf(vi).map(fold)),
  'than',
  'nhat',
  'dam',
  'sang',
  'ngoc',
  'bich',
  'nham',
  'bong',
  'tuoi',
  'rong',
  'chuoi',
  'xanh',
]);

const isVietnameseWord = (token: string): boolean =>
  isVietnamese(token) || VIETNAMESE_ASCII_WORDS.has(fold(token));

/**
 * A color name as the page shows it in `locale`. The `en` locale gets the
 * English color; every other locale keeps the stored text. So does any name
 * with a token the map leaves untranslated, Vietnamese words without
 * diacritics included: "Tím Titan Nhạt" is never half English.
 */
export function localizeColorName(
  raw: string | null | undefined,
  locale?: string
): string {
  const text = typeof raw === 'string' ? raw.trim() : '';
  if (!text || normalizeRateLocale(locale) !== 'en') return text;
  const tokens = tokensOf(text);
  const out: string[] = [];
  for (let i = 0; i < tokens.length;) {
    const hit = PHRASES.find((phrase) =>
      phrase.words.every((w, k) => tokens[i + k]?.toLowerCase() === w)
    );
    if (hit) {
      out.push(hit.en);
      i += hit.words.length;
      continue;
    }
    const token = tokens[i] ?? '';
    if (isVietnameseWord(token)) return text;
    out.push(token);
    i += 1;
  }
  return out.join(' ');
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
