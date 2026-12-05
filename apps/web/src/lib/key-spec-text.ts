import { isVietnamese } from './content-lang';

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
const RECURRING_VI_TO_EN: Array<[RegExp, string]> = [
  [viWord('xem video đến'), 'video playback up to'],
  // A decimal comma reads as a point in English: "1,5 giờ" is "1.5 hours".
  [/(?<![\p{L}\p{M}\d])(\d+),(\d+)\s*giờ(?![\p{L}\p{M}])/giu, '$1.$2 hours'],
  [/(?<![\p{L}\p{M}\d.,])1\s*giờ(?![\p{L}\p{M}])/giu, '1 hour'],
  [/(?<![\p{L}\p{M}])(\d+(?:[.,]\d+)?)\s*giờ(?![\p{L}\p{M}])/giu, '$1 hours'],
  [/(?<![\p{L}\p{M}])(\d+)\s*phút(?![\p{L}\p{M}])/giu, '$1 min'],
  [/(?<![\p{L}\p{M}])(\d+)\s*nhân(?![\p{L}\p{M}])/giu, '$1-core'],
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
 * A key-spec value for a client component: in the `en` locale the recurring
 * Vietnamese phrases read in English and the crawler fragment is dropped; any
 * other locale shows the stored text. `lang` is set when Vietnamese remains.
 */
export function localizeKeySpecText(
  raw: string,
  locale: string
): { text: string; lang?: 'vi' } {
  if (locale !== 'en') return { text: raw };
  const stored = stripSourceMarkup(raw).replace(/\s+/g, ' ').trim();
  const text = applyRecurringViToEn(stored);
  // Vietnamese left over: show the stored value whole, not half English.
  return isVietnamese(text) ? { text: stored, lang: 'vi' } : { text };
}
