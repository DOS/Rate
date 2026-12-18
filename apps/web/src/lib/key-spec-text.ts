import { isVietnamese } from './content-lang';

/*
 * The small, client-safe part of the spec localizer (DOS/Rate#2633): the
 * Vietnamese phrases that key specs and spec values repeat, in English. It
 * stays apart from `spec-localizer.ts` so a client component can show a
 * localized key spec without bundling the whole translation table, which the
 * product page's phone budget (e2e/perf-budget.spec.ts) does not allow.
 */

const HAS_LONE_SURROGATE_RE =
  /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;
const LONE_SURROGATE_GLOBAL_RE =
  /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g;
const WHITESPACE_RUN_RE = /\s+/g;
const HAS_LINK_REMOVED_RE = /\[link-removed\]/i;
const LINK_REMOVED_QUOTED_RE =
  /\(?\s?\[link-removed\]\s*:\s*(?:"[^"]{0,200}"|'[^']{0,200}')\s*\)?/gi;
const LINK_REMOVED_BARE_RE = /\s?\[link-removed\]/gi;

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

function createKeySpecResult(
  text: string,
  lang?: 'vi'
): { text: string; lang?: 'vi' } {
  const result = {} as { text: string; lang?: 'vi' };
  setOwnProperty(result, 'text', text);
  if (lang !== undefined) {
    setOwnProperty(result, 'lang', lang);
  }
  return result;
}

/**
 * A Vietnamese phrase as a whole-word pattern. `\\b` does not see Vietnamese
 * letters as word characters, so the edges are Unicode letter lookarounds.
 */
const viWord = (phrase: string, lookahead = ''): RegExp =>
  new RegExp(
    `(?<![\\p{L}\\p{M}])${phrase.replace(/ /g, '\\s+')}(?![\\p{L}\\p{M}])${lookahead}`,
    'giu'
  );

/**
 * The Vietnamese phrases the key specs and spec values repeat (DOS/Rate#2633),
 * in English. Longer phrases first. The `en` locale only rewrites what it
 * knows: a value with any other Vietnamese stays as it is stored.
 */
export const RECURRING_VI_TO_EN: Array<[RegExp, string]> = [
  [viWord('xem video đến'), 'video playback up to'],
  // A decimal comma reads as a point in English: "1,5 giờ" is "1.5 hours".
  [/(?<![\p{L}\p{M}\d])(\d+),(\d+)\s*giờ(?![\p{L}\p{M}])/giu, '$1.$2 hours'],
  [/(?<![\p{L}\p{M}\d.,])1\s*giờ(?![\p{L}\p{M}])/giu, '1 hour'],
  [/(?<![\p{L}\p{M}\d])(\d+(?:[.,]\d+)?)\s*giờ(?![\p{L}\p{M}])/giu, '$1 hours'],
  [/(?<![\p{L}\p{M}\d])(\d+)\s*phút(?![\p{L}\p{M}])/giu, '$1 min'],
  [/(?<![\p{L}\p{M}\d])(\d+)\s*nhân(?![\p{L}\p{M}])/giu, '$1-core'],
  [viWord('sạc không dây'), 'wireless charging'],
  [viWord('sạc ngược'), 'reverse charging'],
  [viWord('sạc nhanh'), 'fast charging'],
  [viWord('sạc'), 'charging'],
  [viWord('có dây'), 'wired'],
  [viWord('không dây'), 'wireless'],
  [viWord('ngoài trời'), 'outdoor'],
  [viWord('Loa kép Stereo'), 'Dual stereo speakers'],
  [viWord('Loa kép'), 'Dual speakers'],
  [viWord('ánh sáng xanh thấp'), 'low blue light'],
  [viWord('giải pháp phần cứng'), 'hardware solution'],
  [viWord('giải pháp phần mềm'), 'software solution'],
  [viWord('không nhấp nháy'), 'flicker-free'],
  [viWord('Hiện có sẵn'), 'Available'],
  [/\(\s*hỗ trợ(?![\p{L}\p{M}])/giu, '(supports'],
  [viWord('hỗ trợ'), 'with support for'],
  // "Chính 6.9" ... phụ 4.1" ..." on a foldable: main and secondary screen.
  [/(?<![\p{L}\p{M}])Chính(?=\s*[\d"“])/gu, 'Main'],
  [/(?<![\p{L}\p{M}])phụ(?=\s*[\d"“])/giu, 'secondary'],
];

/** The recurring phrases of `text` in English; any other text is unchanged. */
export function applyRecurringViToEn(text: string): string {
  if (typeof text !== 'string') return '';
  let out = sanitizeLoneSurrogates(text);
  for (let i = 0; i < RECURRING_VI_TO_EN.length; i += 1) {
    const entry = RECURRING_VI_TO_EN[i];
    if (!entry) continue;
    out = out.replace(entry[0], entry[1]);
  }
  return out;
}

/**
 * Drops a crawler fragment left in a stored value: `Available ([link-removed]:
 * "Hiện có sẵn")` reads `Available` (DOS/Rate#2633). The stored text is not
 * changed, only what the page shows.
 */
export function stripSourceMarkup(raw: string): string {
  if (typeof raw !== 'string') return '';
  const clean = sanitizeLoneSurrogates(raw);
  // Fast exit keeps long adversarial input linear (DOS/Rate#2564 ReDoS suite).
  if (!HAS_LINK_REMOVED_RE.test(clean)) return clean;
  return clean
    .replace(LINK_REMOVED_QUOTED_RE, '')
    .replace(LINK_REMOVED_BARE_RE, '')
    .trim();
}

/** Vietnamese letters or Vietnamese words with acute vowels only. */
const VI_LEFTOVER_RE =
  /(?<![\p{L}\p{M}])(?:Chính|phụ|trước|Sau)(?![\p{L}\p{M}])/u;

/**
 * A key-spec value for a client component: in the `en` locale the recurring
 * Vietnamese phrases read in English, and the crawler fragment is dropped;
 * `vi` shows the stored text. `lang` is set when Vietnamese remains.
 */
export function localizeKeySpecText(
  raw: string,
  locale: string
): { text: string; lang?: 'vi' } {
  const safeRaw = typeof raw === 'string' ? sanitizeLoneSurrogates(raw) : '';
  const safeLocale =
    typeof locale === 'string' ? sanitizeLoneSurrogates(locale) : '';
  if (safeLocale !== 'en') {
    return createKeySpecResult(safeRaw);
  }
  const stored = stripSourceMarkup(safeRaw)
    .replace(WHITESPACE_RUN_RE, ' ')
    .trim();
  const text = applyRecurringViToEn(stored);
  // Vietnamese left over: show the stored value whole, not half translated.
  return isVietnamese(text) || VI_LEFTOVER_RE.test(text)
    ? createKeySpecResult(stored, 'vi')
    : createKeySpecResult(text);
}
