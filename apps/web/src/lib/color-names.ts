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
  // Names the sweep of the top phones and tablets found (DOS/Rate#2799).
  ['Xanh Ngọc Titan', 'Turquoise Titanium'],
  ['Đen Tuyền Titan', 'Jet Black Titanium'],
  ['Bạc Titan', 'Silver Titanium'],
  ['Xanh Lá Xô Thơm', 'Sage Green'],
  ['Xanh Lục Bảo', 'Emerald Green'],
  ['Xanh Sóng Biển', 'Sea Blue'],
  ['Xanh Đại Dương', 'Ocean Blue'],
  ['Xanh Đêm', 'Night Blue'],
  ['Xanh Đậm', 'Deep Blue'],
  ['Xanh Băng', 'Ice Blue'],
  ['Bạc Ánh Kim', 'Metallic Silver'],
  ['Vàng Ánh Kim', 'Metallic Gold'],
  ['Trắng Vân Mây', 'Cloud White'],
  ['Trắng Mây', 'Cloud White'],
  ['Đen Không Gian', 'Space Black'],
  ['Đen Thiên Hà', 'Galaxy Black'],
  ['Cam Vũ Trụ', 'Cosmic Orange'],
  ['Cam Nhạt', 'Light Orange'],
  ['Vàng Nhạt', 'Light Yellow'],
  ['Hồng Phai', 'Faded Pink'],
  ['Tím Oải Hương', 'Lavender'],
  ['Tím Thạch Anh', 'Quartz Purple'],
  ['Tím Ngọc', 'Jade Purple'],
  ['Tím Nhạt', 'Light Purple'],
  ['Băng Thanh', 'Clear Ice'],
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
  ['Xanh Shadow', 'Blue Shadow'],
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

/**
 * The same names in Czech (DOS/Rate#2799). Czech puts the adjective first, so
 * a Titan finish is a whole phrase ("Đen Titan" and "Titan Đen" are both
 * "Černý titan"). The marketing suffix after the base color ("Shadow",
 * "Graphite", "Cream") is not in the map and stays as it is.
 */
const COLOR_PHRASES_CS: ReadonlyArray<readonly [string, string]> = [
  // Titan finishes and compounds first.
  // Names the sweep of the top phones and tablets found (DOS/Rate#2799).
  ['Xanh Ngọc Titan', 'Tyrkysový titan'],
  ['Đen Tuyền Titan', 'Čistě černý titan'],
  ['Bạc Titan', 'Stříbrný titan'],
  ['Xanh Lá Xô Thơm', 'Šalvějově zelená'],
  ['Xanh Lục Bảo', 'Smaragdově zelená'],
  ['Xanh Sóng Biển', 'Mořsky modrá'],
  ['Xanh Đại Dương', 'Oceánsky modrá'],
  ['Xanh Đêm', 'Noční modrá'],
  ['Xanh Đậm', 'Tmavě modrá'],
  ['Xanh Băng', 'Ledově modrá'],
  ['Bạc Ánh Kim', 'Metalická stříbrná'],
  ['Vàng Ánh Kim', 'Metalická zlatá'],
  ['Trắng Vân Mây', 'Oblačná bílá'],
  ['Trắng Mây', 'Oblačná bílá'],
  ['Đen Không Gian', 'Vesmírně černá'],
  ['Đen Thiên Hà', 'Galaktická černá'],
  ['Cam Vũ Trụ', 'Kosmická oranžová'],
  ['Cam Nhạt', 'Světle oranžová'],
  ['Vàng Nhạt', 'Světle žlutá'],
  ['Hồng Phai', 'Pastelově růžová'],
  ['Tím Oải Hương', 'Levandulová'],
  ['Tím Thạch Anh', 'Křemenná fialová'],
  ['Tím Ngọc', 'Nefritově fialová'],
  ['Tím Nhạt', 'Světle fialová'],
  ['Băng Thanh', 'Ledová'],
  ['Vàng Hồng Titan', 'Růžově zlatý titan'],
  ['Titan Sa Mạc', 'Pouštní titan'],
  ['Titan Tự Nhiên', 'Přírodní titan'],
  ['Titan Trắng', 'Bílý titan'],
  ['Trắng Titan', 'Bílý titan'],
  ['Titan Đen', 'Černý titan'],
  ['Đen Titan', 'Černý titan'],
  ['Vàng Titan', 'Zlatý titan'],
  ['Xanh Titan', 'Modrý titan'],
  ['Vàng Hồng', 'Růžové zlato'],
  ['Hồng Vàng', 'Růžové zlato'],
  ['Tím Than', 'Tmavě fialová'],
  ['Tím Phong Lan', 'Orchidejová fialová'],
  ['Xanh Da Trời', 'Nebesky modrá'],
  ['Xanh Mây Trời', 'Světle modrá'],
  ['Xanh Lưu Ly', 'Ultramarínová'],
  ['Xanh Mòng Két', 'Tyrkysová'],
  ['Xanh Dương', 'Modrá'],
  ['Xanh Lam', 'Modrá'],
  ['Xanh Lá', 'Zelená'],
  ['Xanh Mint', 'Mátově zelená'],
  ['Xanh Navy', 'Námořnická modrá'],
  ['Xanh Shadow', 'Modrá Shadow'],
  ['Trời Đêm', 'Noční obloha'],
  ['Trắng Ánh Sao', 'Hvězdná bílá'],
  // Single base colors.
  ['Tím', 'Fialová'],
  ['Đen', 'Černá'],
  ['Trắng', 'Bílá'],
  ['Hồng', 'Růžová'],
  ['Xám', 'Šedá'],
  ['Vàng', 'Žlutá'],
  ['Đỏ', 'Červená'],
  ['Cam', 'Oranžová'],
  ['Bạc', 'Stříbrná'],
  ['Nâu', 'Hnědá'],
  ['Kem', 'Krémová'],
  ['Titan', 'Titan'],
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
const phrasesOf = (list: ReadonlyArray<readonly [string, string]>) =>
  list
    .map(([vi, out]) => ({
      words: tokensOf(vi).map((w) => w.toLowerCase()),
      out,
    }))
    .sort((a, b) => b.words.length - a.words.length);
const PHRASES = {
  en: phrasesOf(COLOR_PHRASES_EN),
  cs: phrasesOf(COLOR_PHRASES_CS),
};

/**
 * Vietnamese words without diacritics that can be left over next to a mapped
 * color ("Than", "Nhạt"), plus every word of the map itself: a name that still
 * holds one of them is not fully translated.
 */
const VIETNAMESE_ASCII_WORDS: ReadonlySet<string> = new Set([
  // "Shadow" is a marketing suffix, kept as it is in every locale.
  ...[...COLOR_PHRASES_EN, ...COLOR_PHRASES_CS]
    .flatMap(([vi]) => tokensOf(vi).map(fold))
    .filter((word) => word !== 'shadow'),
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
 * A color name as the page shows it in `locale`. The `en` and `cs` locales get
 * the English or Czech color; `vi` keeps the stored text. So does any name
 * with a token the map leaves untranslated, Vietnamese words without
 * diacritics included: "Tím Titan Nhạt" is never half English.
 */
export function localizeColorName(
  raw: string | null | undefined,
  locale?: string
): string {
  const text = typeof raw === 'string' ? raw.trim() : '';
  const lang = normalizeRateLocale(locale);
  if (!text || (lang !== 'en' && lang !== 'cs')) return text;
  const phrases = PHRASES[lang];
  const tokens = tokensOf(text);
  const out: string[] = [];
  for (let i = 0; i < tokens.length;) {
    const hit = phrases.find((phrase) =>
      phrase.words.every((w, k) => tokens[i + k]?.toLowerCase() === w)
    );
    if (hit) {
      out.push(hit.out);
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
