/**
 * City names inside a stored free-text field (a hosting provider's datacenter
 * location is `Hà Nội / TP.HCM`). vi keeps the stored text; en and cs read the
 * big cities, and every other word stays as stored (DOS/Rate#2798).
 *
 * Kept apart from `place-details.ts` so only server code that renders stored
 * text carries these tables, never a client bundle.
 */
const CITY_TEXT_PATTERNS: ReadonlyArray<{
  re: RegExp;
  en: string;
  cs: string;
}> = [
  {
    re: /\b(?:TP\.?\s*HCM|TP\.?\s*Hồ Chí Minh|Hồ Chí Minh|Sài Gòn|Sai Gon|Saigon)\b/giu,
    en: 'Ho Chi Minh City',
    cs: 'Ho Či Minovo Město',
  },
  { re: /Hà Nội/giu, en: 'Hanoi', cs: 'Hanoj' },
  { re: /Đà Nẵng/giu, en: 'Da Nang', cs: 'Da Nang' },
  { re: /Bình Dương/giu, en: 'Binh Duong', cs: 'Binh Duong' },
  { re: /Hưng Yên/giu, en: 'Hung Yen', cs: 'Hung Yen' },
  { re: /Việt Nam/giu, en: 'Vietnam', cs: 'Vietnam' },
];

export function localizeVietnamCityNames(
  text: string,
  locale?: string | null
): string {
  const cleaned = typeof locale === 'string' ? locale.trim().toLowerCase() : '';
  const lang = cleaned.startsWith('cs')
    ? 'cs'
    : cleaned.startsWith('en')
      ? 'en'
      : 'vi';
  if (lang === 'vi' || text.length > 400) return text;
  let out = text;
  for (const { re, en, cs } of CITY_TEXT_PATTERNS) {
    out = out.replace(re, lang === 'cs' ? cs : en);
  }
  return out;
}
