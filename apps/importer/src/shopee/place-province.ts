/**
 * Province and name rules for places (DOS/Rate#2533, #2534). Pure, no database access.
 *
 * `resolveProvinceCodeFromAddress` returns the province code (the codes `rate.place_details`
 * already stores: `hcm`, `hanoi`, `danang`, ...) that the TAIL of an address names. Only the
 * last two segments (split on commas, after the country and a postal code are dropped) are read,
 * and a segment counts only when it IS a province name, optionally prefixed by "Thành phố",
 * "TP.", "Tỉnh" or suffixed by "city": a street called "Xa lộ Hà Nội" or "Đường Đà Nẵng" does
 * not name a province. Accents are folded. Two different provinces in the tail give null.
 */

/** The province code of a place whose province was not resolved. */
export const UNRESOLVED_PLACE_PROVINCE = 'vn';

/** Province code -> the folded names a whole address segment can carry. */
const PROVINCE_NAMES: ReadonlyArray<readonly [code: string, names: readonly string[]]> = [
  ['hcm', ['ho chi minh', 'hcm', 'hcmc', 'tphcm']],
  ['hanoi', ['ha noi', 'hanoi']],
  ['danang', ['da nang', 'danang']],
  ['haiphong', ['hai phong']],
  ['cantho', ['can tho']],
  ['dongnai', ['dong nai']],
  ['lamdong', ['lam dong', 'da lat', 'dalat']],
  ['khanhhoa', ['khanh hoa', 'nha trang']],
  ['laocai', ['lao cai', 'sa pa', 'sapa']],
  ['quangnam', ['quang nam', 'hoi an']],
  ['binhduong', ['binh duong']],
  ['kiengiang', ['kien giang', 'phu quoc']],
  ['bariavungtau', ['ba ria vung tau', 'ba ria', 'vung tau']],
  ['hung-yen', ['hung yen']],
];

const fold = (text: string): string =>
  text
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .replace(/đ/gi, 'd')
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .trim();

const COUNTRY_SEGMENT = /^(?:viet ?nam|vietnam|vn)$/;
const LEADING_ADMIN_WORD = /^(?:thanh pho|tp\.?|t\.p\.?|tinh)\s*/;

function isDigitOrWhitespace(ch: string): boolean {
  return (ch >= '0' && ch <= '9') || ch.trim() === '';
}

function isDotOrWhitespace(ch: string): boolean {
  return ch === '.' || ch.trim() === '';
}

function trimTrailingBy(value: string, predicate: (ch: string) => boolean): string {
  let end = value.length;
  while (end > 0 && predicate(value[end - 1]!)) {
    end -= 1;
  }
  return end === value.length ? value : value.slice(0, end);
}

function stripTrailingAdminWord(value: string): string {
  for (const suffix of ['city', 'province'] as const) {
    if (value.endsWith(suffix)) {
      return value.slice(0, value.length - suffix.length).trimEnd();
    }
  }
  return value;
}

function segmentName(segment: string): string {
  const withoutPostal = trimTrailingBy(segment, isDigitOrWhitespace); // a postal code after the name ("Hà Nội 100000")
  const withoutLeading = withoutPostal.replace(LEADING_ADMIN_WORD, '');
  const withoutTrailing = stripTrailingAdminWord(withoutLeading);
  return trimTrailingBy(withoutTrailing, isDotOrWhitespace).trim();
}

/** The province the tail of an address names, or null when it names none or two. */
export function resolveProvinceCodeFromAddress(address: string | null | undefined): string | null {
  if (!address || address.trim() === '') return null;
  const segments = fold(address)
    .split(',')
    .map(s => s.trim())
    .filter(s => s !== '' && !/^\d+$/.test(s) && !COUNTRY_SEGMENT.test(s));
  const hits = new Set<string>();
  for (const segment of segments.slice(-2)) {
    const name = segmentName(segment);
    if (name === '') continue;
    for (const [code, names] of PROVINCE_NAMES) {
      if (names.includes(name)) hits.add(code);
    }
  }
  return hits.size === 1 ? [...hits][0]! : null;
}

/** A letter of the Latin alphabet, accented ones (Vietnamese) included. */
const LATIN_LETTER_RE = /\p{Script=Latin}/u;

/**
 * True when the name has at least one Latin letter. A name that mixes Latin and CJK ("Hotel 小川
 * Saigon") has a Vietnamese or English part and passes; "イースティン・グランド・ホテル" or
 * "いからし歯科", with no Latin letter, does not.
 */
export function hasLatinLetters(name: string | null | undefined): boolean {
  return typeof name === 'string' && LATIN_LETTER_RE.test(name);
}

/** Scripts that are not Vietnamese or English; a Vietnam place name or address carries none. */
const FOREIGN_SCRIPT_RE =
  /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}\p{Script=Thai}\p{Script=Cyrillic}\p{Script=Arabic}\p{Script=Devanagari}]/u;

/** True when the text holds a CJK, Thai, Cyrillic, Arabic or Devanagari character. */
export function hasForeignScript(text: string | null | undefined): boolean {
  return typeof text === 'string' && FOREIGN_SCRIPT_RE.test(text);
}

/**
 * True when fewer than half of the name's letters are Latin ("ウィンザー Hotel" has Latin
 * letters but is mostly Japanese). A name with no letters at all is not "mostly" anything.
 */
export function isMostlyNonLatinName(name: string | null | undefined): boolean {
  if (typeof name !== 'string') return false;
  let letters = 0;
  let latin = 0;
  for (const ch of name) {
    if (!/\p{L}/u.test(ch)) continue;
    letters += 1;
    if (LATIN_LETTER_RE.test(ch)) latin += 1;
  }
  return letters > 0 && latin * 2 < letters;
}

/**
 * Publish blockers for a place's name and address script (DOS/Rate#3644). Shared by the importer
 * and by any mirror of its publish predicate (Rate-Services' `wave-e-publish`): a place with a
 * name or address in a foreign script stays a draft until a Vietnamese or English name and
 * address are set. An empty list means the script check passes.
 */
export function placeScriptBlockers(
  name: string | null | undefined,
  address: string | null | undefined
): string[] {
  const problems: string[] = [];
  if (!hasLatinLetters(name)) {
    problems.push(
      `name ${JSON.stringify(name ?? null)} has no Latin letters: keep it in review until a Vietnamese or English name is set`
    );
  } else if (isMostlyNonLatinName(name)) {
    problems.push(
      `name ${JSON.stringify(name)} is mostly non-Latin script: keep it in review until a Vietnamese or English name is set`
    );
  }
  if (hasForeignScript(address)) {
    problems.push(
      `address ${JSON.stringify(address)} is in a foreign script: keep it in review until a Vietnamese or English address is set`
    );
  }
  return problems;
}

/**
 * The province to store: a stated province stays, `vn` (unresolved) or empty is replaced by
 * the one the address names, and with no answer it stays `vn`.
 */
export function effectiveProvinceCode(
  provinceCode: string | null | undefined,
  address: string | null | undefined
): string {
  const stated = (provinceCode ?? '').trim();
  if (stated !== '' && stated !== UNRESOLVED_PLACE_PROVINCE) return stated;
  return resolveProvinceCodeFromAddress(address) ?? UNRESOLVED_PLACE_PROVINCE;
}
