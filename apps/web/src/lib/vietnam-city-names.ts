/**
 * City names inside a stored free-text field (a hosting provider's datacenter
 * location is `Hà Nội / TP.HCM`). vi keeps the stored text; en and cs read the
 * big cities, and every other word stays as stored (DOS/Rate#2798).
 *
 * Kept apart from `place-details.ts` so only server code that renders stored
 * text carries these tables, never a client bundle.
 */
const HAS_LONE_SURROGATE_RE =
  /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;
const LONE_SURROGATE_GLOBAL_RE =
  /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g;

function sanitizeLoneSurrogates(value: string): string {
  if (!HAS_LONE_SURROGATE_RE.test(value)) return value;
  return value.replace(LONE_SURROGATE_GLOBAL_RE, '');
}

const CITY_TEXT_PATTERNS: ReadonlyArray<readonly [RegExp, string, string]> = [
  [
    /\b(?:TP\.?\s*HCM|TP\.?\s*Hồ Chí Minh|Hồ Chí Minh|Sài Gòn|Sai Gon|Saigon)\b/giu,
    'Ho Chi Minh City',
    'Ho Či Minovo Město',
  ],
  [/Hà Nội/giu, 'Hanoi', 'Hanoj'],
  [/Đà Nẵng/giu, 'Da Nang', 'Da Nang'],
  [/Bình Dương/giu, 'Binh Duong', 'Binh Duong'],
  [/Hưng Yên/giu, 'Hung Yen', 'Hung Yen'],
  [/Việt Nam/giu, 'Vietnam', 'Vietnam'],
];

export function localizeVietnamCityNames(
  text: string,
  locale?: string | null
): string {
  if (typeof text !== 'string') return '';
  const cleanText = sanitizeLoneSurrogates(text);
  const cleaned =
    typeof locale === 'string'
      ? sanitizeLoneSurrogates(locale).trim().toLowerCase()
      : '';
  const lang = cleaned.startsWith('cs')
    ? 'cs'
    : cleaned.startsWith('en')
      ? 'en'
      : 'vi';
  if (lang === 'vi' || cleanText.length > 400) return cleanText;
  let out = cleanText;
  for (let i = 0; i < CITY_TEXT_PATTERNS.length; i += 1) {
    const entry = CITY_TEXT_PATTERNS[i];
    if (!entry) continue;
    out = out.replace(entry[0], lang === 'cs' ? entry[2] : entry[1]);
  }
  return out;
}
