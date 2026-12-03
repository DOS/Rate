/**
 * Province and name rules for places (DOS/Rate#2534). Pure, no database access.
 *
 * - `resolveProvinceCodeFromAddress`: the province code (the codes `rate.place_details` already
 *   stores: `hcm`, `hanoi`, `danang`, ...) a Vietnamese or English address names, or null when
 *   it names none or more than one. Accents are folded, so "Hồ Chí Minh" and "Ho Chi Minh" match.
 * - `isLatinScriptName`: false for a name written in Japanese, Chinese, Korean, Thai, Cyrillic
 *   or Arabic script. A place with such a name is not published (a visitor would see no
 *   Vietnamese or English name).
 */

/** The province code of a place whose province was not resolved. */
export const UNRESOLVED_PLACE_PROVINCE = 'vn';

const PROVINCE_PATTERNS: ReadonlyArray<readonly [code: string, pattern: RegExp]> = [
  ['hcm', /\b(?:ho chi minh|hcmc|tp\.? ?hcm|tphcm)\b/],
  ['hanoi', /\b(?:ha noi|hanoi)\b/],
  ['danang', /\b(?:da nang|danang)\b/],
  ['haiphong', /\bhai phong\b/],
  ['cantho', /\bcan tho\b/],
  ['dongnai', /\bdong nai\b/],
  ['lamdong', /\b(?:lam dong|da lat|dalat)\b/],
  ['khanhhoa', /\b(?:khanh hoa|nha trang)\b/],
  ['laocai', /\b(?:lao cai|sa pa|sapa)\b/],
  ['quangnam', /\b(?:quang nam|hoi an)\b/],
  ['binhduong', /\bbinh duong\b/],
  ['kiengiang', /\b(?:kien giang|phu quoc)\b/],
  ['bariavungtau', /\b(?:ba ria|vung tau)\b/],
  ['hung-yen', /\bhung yen\b/],
];

const fold = (text: string): string =>
  text.normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/đ/gi, 'd').toLowerCase().replace(/\s+/g, ' ');

/** The province an address names, or null when it names none or two different ones. */
export function resolveProvinceCodeFromAddress(address: string | null | undefined): string | null {
  if (!address || address.trim() === '') return null;
  const folded = fold(address);
  const hits = PROVINCE_PATTERNS.filter(([, pattern]) => pattern.test(folded)).map(
    ([code]) => code
  );
  return hits.length === 1 ? hits[0]! : null;
}

/** Japanese, Chinese, Korean, Thai, Cyrillic and Arabic scripts. */
const NON_LATIN_SCRIPT_RE = /[Ѐ-ӿ؀-ۿ฀-๿぀-ヿ㐀-䶿一-鿿가-힯]/u;

/** False when the name has any CJK, Thai, Cyrillic or Arabic character. */
export function isLatinScriptName(name: string | null | undefined): boolean {
  return typeof name === 'string' && name.trim() !== '' && !NON_LATIN_SCRIPT_RE.test(name);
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
