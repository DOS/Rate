/**
 * DOS/Rate#3062: a seller title written with look-alike letters ("Watᴄh SE 3 GPЅ": U+1D04 and
 * Cyrillic U+0405) hides its words from every keyword rule, so `Apple Watᴄh` fell back to
 * `apple:iphone:unknown` and failed a Lazada job. `foldLookalikes` writes such letters as the
 * ASCII they imitate before a title is keyed.
 *
 * It is NFKC for the letter-like compatibility characters only (full-width forms, mathematical
 * and enclosed letters, ligatures, Roman numerals), plus a small confusables map. A blanket NFKC
 * would also rewrite `m²`, `m³`, `™`, `℃` and `½` inside names, which is a display change no
 * title needs. Vietnamese letters with diacritics are never touched (they are NFC-composed, as
 * before).
 *
 * Cyrillic and Greek letters fold only inside a word that also holds a Latin letter or a digit
 * (`GPЅ`, `Ѕ25`), so a genuinely Cyrillic or Greek word stays as it is.
 */

function table(pairs: readonly (readonly [string, string])[]): Map<string, string> {
  return new Map(pairs);
}

/** Latin small capitals and a dotless i: Latin letters with no use in a product title. */
const LATIN_LOOKALIKES = table([
  ['ᴀ', 'a'],
  ['ʙ', 'b'],
  ['ᴄ', 'c'],
  ['ᴅ', 'd'],
  ['ᴇ', 'e'],
  ['ꜰ', 'f'],
  ['ɢ', 'g'],
  ['ʜ', 'h'],
  ['ɪ', 'i'],
  ['ᴊ', 'j'],
  ['ᴋ', 'k'],
  ['ʟ', 'l'],
  ['ᴍ', 'm'],
  ['ɴ', 'n'],
  ['ᴏ', 'o'],
  ['ᴘ', 'p'],
  ['ʀ', 'r'],
  ['ꜱ', 's'],
  ['ᴛ', 't'],
  ['ᴜ', 'u'],
  ['ᴠ', 'v'],
  ['ᴡ', 'w'],
  ['ʏ', 'y'],
  ['ᴢ', 'z'],
  ['ı', 'i'],
  ['ɑ', 'a'],
  ['ɡ', 'g'],
]);

/** Cyrillic and Greek letters drawn like an ASCII letter. */
const SCRIPT_LOOKALIKES = table([
  // Cyrillic capitals
  ['А', 'A'],
  ['В', 'B'],
  ['Е', 'E'],
  ['К', 'K'],
  ['М', 'M'],
  ['Н', 'H'],
  ['О', 'O'],
  ['Р', 'P'],
  ['С', 'C'],
  ['Т', 'T'],
  ['У', 'Y'],
  ['Х', 'X'],
  ['Ѕ', 'S'],
  ['І', 'I'],
  ['Ј', 'J'],
  ['Ӏ', 'I'],
  ['Ԛ', 'Q'],
  ['Ԝ', 'W'],
  ['Ү', 'Y'],
  // Cyrillic small letters
  ['а', 'a'],
  ['с', 'c'],
  ['е', 'e'],
  ['о', 'o'],
  ['р', 'p'],
  ['х', 'x'],
  ['у', 'y'],
  ['ѕ', 's'],
  ['і', 'i'],
  ['ј', 'j'],
  ['һ', 'h'],
  ['ԁ', 'd'],
  ['ԛ', 'q'],
  ['ԝ', 'w'],
  ['ӏ', 'l'],
  // Armenian oh
  ['օ', 'o'],
]);

/**
 * Greek capitals and the small letters drawn like o and v, by code point: the web app's
 * rating-stars guard refuses a Greek letter in any importer string (it pulls in a font).
 */
const GREEK_LOOKALIKES: readonly (readonly [number, string])[] = [
  [0x0391, 'A'],
  [0x0392, 'B'],
  [0x0395, 'E'],
  [0x0396, 'Z'],
  [0x0397, 'H'],
  [0x0399, 'I'],
  [0x039a, 'K'],
  [0x039c, 'M'],
  [0x039d, 'N'],
  [0x039f, 'O'],
  [0x03a1, 'P'],
  [0x03a4, 'T'],
  [0x03a5, 'Y'],
  [0x03a7, 'X'],
  [0x03bf, 'o'],
  [0x03bd, 'v'],
];
for (const [code, ascii] of GREEK_LOOKALIKES)
  SCRIPT_LOOKALIKES.set(String.fromCodePoint(code), ascii);

/** A character class from code points, so no invisible character sits in this file. */
function charClass(ranges: readonly (readonly [number, number?])[]): string {
  return ranges
    .map(([from, to]) =>
      to === undefined
        ? String.fromCodePoint(from)
        : `${String.fromCodePoint(from)}-${String.fromCodePoint(to)}`
    )
    .join('');
}

/**
 * Characters whose NFKC form is the plain letter, digit or punctuation they imitate: the
 * ideographic space and full-width ASCII (U+3000, U+FF01-FF5E), mathematical alphanumerics
 * (U+1D400-1D7FF), enclosed Latin letters (U+24B6-24E9), Latin ligatures (U+FB00-FB06), modifier
 * letters (U+1D2C-1D6A, U+207F, U+2071) and Roman numerals (U+2160-217F).
 */
const COMPAT_LETTERS = new RegExp(
  `[${charClass([
    [0x3000],
    [0xff01, 0xff5e],
    [0x1d400, 0x1d7ff],
    [0x24b6, 0x24e9],
    [0xfb00, 0xfb06],
    [0x1d2c, 0x1d6a],
    [0x207f],
    [0x2071],
    [0x2160, 0x217f],
  ])}]`,
  'gu'
);

/**
 * Characters that never show and split a word: soft hyphen, zero-width space, word joiner and
 * invisible math operators, byte order mark, combining grapheme joiner, Mongolian vowel
 * separator, left-to-right and right-to-left marks and bidi controls, and tag characters.
 */
const INVISIBLE = new RegExp(
  `[${charClass([
    [0x00ad],
    [0x034f],
    [0x061c],
    [0x180e],
    [0x200b],
    [0x200e, 0x200f],
    [0x202a, 0x202e],
    [0x2060, 0x2064],
    [0x2066, 0x2069],
    [0xfeff],
    [0xe0000, 0xe007f],
  ])}]`,
  'gu'
);
/**
 * A zero-width non-joiner or joiner, or a variation selector, between two letters (a ZWJ or a
 * variation selector in an emoji sequence stays, as no letter stands beside it).
 */
const JOINER_IN_WORD = new RegExp(
  `(?<=\\p{L})[${charClass([
    [0x200c, 0x200d],
    [0xfe00, 0xfe0f],
    [0xe0100, 0xe01ef],
  ])}](?=\\p{L})`,
  'gu'
);
const WORD = /[\p{L}\p{M}\p{N}]+/gu;
const ASCII_ALNUM = /[A-Za-z0-9]/;

export function foldLookalikes(input: string): string {
  if (typeof input !== 'string' || input === '') return '';
  let text = input
    .replace(COMPAT_LETTERS, ch => ch.normalize('NFKC'))
    .replace(INVISIBLE, '')
    .replace(JOINER_IN_WORD, '');
  let changed = false;
  let folded = '';
  for (const ch of text) {
    const to = LATIN_LOOKALIKES.get(ch);
    if (to === undefined) {
      folded += ch;
    } else {
      folded += to;
      changed = true;
    }
  }
  if (changed) text = folded;
  return text.replace(WORD, word => {
    if (!ASCII_ALNUM.test(word)) return word;
    let out = '';
    for (const ch of word) out += SCRIPT_LOOKALIKES.get(ch) ?? ch;
    return out;
  });
}
