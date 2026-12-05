import { isVietnamese } from './content-lang';
import { localizeMeasuredDecimals } from './locale-format';

/*
 * The small, client-safe part of the spec localizer (DOS/Rate#2633): the
 * Vietnamese phrases that key specs and spec values repeat, in English. It
 * stays apart from `spec-localizer.ts` so a client component can show a
 * localized key spec without bundling the whole translation table, which the
 * product page's phone budget (e2e/perf-budget.spec.ts) does not allow.
 */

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
  let out = text;
  for (const [pattern, replacement] of RECURRING_VI_TO_EN) {
    out = out.replace(pattern, replacement);
  }
  return out;
}

/**
 * Drops a crawler fragment left in a stored value: `Available ([link-removed]:
 * "Hiện có sẵn")` reads `Available` (DOS/Rate#2633). The stored text is not
 * changed, only what the page shows.
 */
export function stripSourceMarkup(raw: string): string {
  // Fast exit keeps long adversarial input linear (DOS/Rate#2564 ReDoS suite).
  if (!/\[link-removed\]/i.test(raw)) return raw;
  return raw
    .replace(
      /\(?\s?\[link-removed\]\s*:\s*(?:"[^"]{0,200}"|'[^']{0,200}')\s*\)?/gi,
      ''
    )
    .replace(/\s?\[link-removed\]/gi, '')
    .trim();
}

/**
 * The Czech reading of the chip, screen and battery phrases (DOS/Rate#2799),
 * in the order they apply. Shared with the server glossary
 * (`spec-localizer-cs.ts`); small on purpose, since the leaderboard and hero
 * components bundle it.
 */
export const CS_KEY_SPEC_RULES: Array<
  [RegExp, string | ((...match: string[]) => string)]
> = [
  [
    /(?<!\d)(\d+)\s*nhân(?![\p{L}\p{M}])/giu,
    // Czech counts: 1 jádro, 2 to 4 jádra, 5 and more jader.
    (_m, count = '') =>
      `${count} ${count === '1' ? 'jádro' : /^[234]$/.test(count) ? 'jádra' : 'jader'}`,
  ],
  [/(?<![\p{L}\p{M}])tối\s+đa(?![\p{L}\p{M}])/giu, 'až'],
  [/\(ngoài trời\)/giu, '(venku)'],
  [/\(ngoài\)/giu, '(vnější)'],
  [/\(trong\)/giu, '(vnitřní)'],
  [/\(màn hình ngoài\)/giu, '(vnější displej)'],
  [/\(màn hình trong\)/giu, '(vnitřní displej)'],
  [/(?<![\p{L}\p{M}])gập(?![\p{L}\p{M}])/giu, 'skládací'],
  [/(?<![\p{L}\p{M}])Chính(?=\s*[\d"“])/gu, 'Hlavní'],
  [/(?<![\p{L}\p{M}])phụ(?=\s*[\d"“])/giu, 'vedlejší'],
  [
    /(?<![\p{L}\p{M}])xem\s+video\s+đến(?![\p{L}\p{M}])/giu,
    'přehrávání videa až',
  ],
  [/(?<!\d)(\d+(?:[.,]\d+)?)\s*giờ(?![\p{L}\p{M}])/giu, '$1 h'],
  [/(?<!\d)(\d+)\s*phút(?![\p{L}\p{M}])/giu, '$1 min'],
  [
    /(?<![\p{L}\p{M}])sạc\s+(\d+)\s*%\s+trong\s+(\d+ min)/giu,
    'nabití na $1 % za $2',
  ],
  [/(?<![\p{L}\p{M}\d])(\d+)\s*%\s+trong\s+(\d+ min)/giu, '$1 % za $2'],
  [/\(bộ sạc\s+(\d+W(?:\s+AVS)?)\s+trở lên\)/giu, '(adaptér $1 a výše)'],
  [/\(bộ sạc từ\s+(\d+W)\)/giu, '(adaptér od $1)'],
  [/\(bộ sạc\s+(\d+W(?:\s+AVS)?)\)/giu, '(adaptér $1)'],
  [
    /(?<![\p{L}\p{M}])sạc\s+không\s+dây(?![\p{L}\p{M}])/giu,
    'bezdrátové nabíjení',
  ],
  [/(?<![\p{L}\p{M}])sạc\s+nhanh(?![\p{L}\p{M}])/giu, 'rychlé nabíjení'],
  [/(?<![\p{L}\p{M}])sạc(?![\p{L}\p{M}])/giu, 'nabíjení'],
  [/(?<![\p{L}\p{M}])không\s+dây(?![\p{L}\p{M}])/giu, 'bezdrátově'],
  [/(?<![\p{L}\p{M}])có\s+dây(?![\p{L}\p{M}])/giu, 'kabelem'],
  [/\(bản nano SIM\)/giu, '(verze s nano SIM)'],
  [/\(điển hình\)/giu, '(typicky)'],
  [/(?<![\p{L}\p{M}])Pin silicon-carbon/giu, 'Křemíko-uhlíková baterie'],
  [/\(typ\)/giu, '(typ.)'],
  [/\(typical(?=[;)])/giu, '(typicky'],
  [/\breverse wired\b/giu, 'zpětně kabelem'],
  [/\breverse wireless\b/giu, 'zpětně bezdrátově'],
  [/(\d\s?W)\s+wired\b/giu, '$1 kabelem'],
  [/(\d\s?W)\s+wireless\b/giu, '$1 bezdrátově'],
];

/** Vietnamese letters or Vietnamese words with acute vowels only. */
const VI_LEFTOVER_RE =
  /(?<![\p{L}\p{M}])(?:Chính|phụ|trước|Sau)(?![\p{L}\p{M}])/u;

/**
 * A key-spec value for a client component: in the `en` locale the recurring
 * Vietnamese phrases read in English, in `cs` in Czech, and the crawler
 * fragment is dropped; `vi` shows the stored text. `lang` is set when Vietnamese remains.
 */
export function localizeKeySpecText(
  raw: string,
  locale: string
): { text: string; lang?: 'vi' } {
  if (locale !== 'en' && locale !== 'cs') return { text: raw };
  const stored = stripSourceMarkup(raw).replace(/\s+/g, ' ').trim();
  let text = stored;
  if (locale === 'en') {
    text = applyRecurringViToEn(stored);
  } else {
    for (const [pattern, replacement] of CS_KEY_SPEC_RULES) {
      text = text.replace(pattern, replacement as string);
    }
  }
  // Vietnamese left over: show the stored value whole, not half translated.
  // A measured number takes the Czech decimal comma either way (DOS/Rate#2937).
  return isVietnamese(text) || VI_LEFTOVER_RE.test(text)
    ? { text: localizeMeasuredDecimals(stored, locale), lang: 'vi' }
    : { text: localizeMeasuredDecimals(text, locale) };
}
