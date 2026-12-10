/**
 * Display names without the seller's and the listing page's own words (DOS/Rate#3527).
 *
 * - `cleanPlaceDisplayName`: "Nha Khoa Otis - Nha Khoa Uy Tín Quận 1 , chuyên nhổ răng khôn, ..." is
 *   the dental clinic "Nha Khoa Otis".
 * - `stripSellerClaim`: "Hàng chính hãng" is the seller's claim, not a product name.
 *
 * Pure. The name is cut before the first separator segment (" - ", "- ", " -", "|", ", ") from the
 * second one on that holds a seller phrase (uy tín, hàng đầu, giá rẻ, địa chỉ, "chuyên trị/nhổ/
 * máy/..."), so the brand part and an address part before it stay. The first segment is never
 * tested: "Trường Mầm Non Chất Lượng Cao ..." and "Phòng khám Chuyên khoa ..." keep their names. A
 * name with no separator loses only a trailing "uy tín". A cut that leaves under two letters or
 * less than half a word returns the name unchanged.
 */

/** A seller or SEO phrase. "chuyên khoa" and "chất lượng cao" are real names and not listed. */
const SEO_PHRASE_RE =
  /(?<![\p{L}\d])(?:uy\s*tín|hàng\s*đầu|giá\s*rẻ|địa\s*chỉ(?!\s*:|\s*\d)|chuyên\s+(?:trị|nhổ|máy|điều\s*trị|cung\s*cấp|tư\s*vấn|về|làm|sửa|bán|phân\s*phối|thi\s*công|lắp\s*đặt))(?![\p{L}\d])/iu;

/** Segment separators: " - ", "- ", " -", "–", "—", "|" and ", " (a comma followed by a space). */
const SEPARATOR_RE = /\s*[-–—|]\s+|\s+[-–—|]\s*|\s*,\s+/gu;

const TRAILING_SEO_RE = /\s+uy\s*tín\s*$/iu;

/** A place name is short; a longer text is left as it is (the separator scan is quadratic). */
const MAX_CLEAN_LENGTH = 300;

export function cleanPlaceDisplayName(name: string): string {
  const text = name.normalize('NFC').replace(/\s+/g, ' ').trim();
  if (text.length > MAX_CLEAN_LENGTH) return text;
  const separators = [...text.matchAll(SEPARATOR_RE)];
  let cutAt = -1;
  for (let i = 0; i < separators.length; i += 1) {
    const sep = separators[i]!;
    const start = sep.index! + sep[0].length;
    const next = separators[i + 1];
    const segment = text.slice(start, next ? next.index! : text.length);
    if (SEO_PHRASE_RE.test(segment)) {
      cutAt = sep.index!;
      break;
    }
  }
  let cleaned = cutAt >= 0 ? text.slice(0, cutAt) : text;
  if (cutAt < 0) {
    const trimmed = cleaned.replace(TRAILING_SEO_RE, '');
    if (trimmed.split(' ').length >= 3) cleaned = trimmed;
  }
  cleaned = cleaned.replace(/[\s,;:|\-–—]+$/u, '').trim();
  return /\p{L}.*\p{L}/u.test(cleaned) ? cleaned : text;
}

/** "Hàng chính hãng", "chính hãng": a claim of the seller, never part of a model or a name. */
export const SELLER_CLAIM_RE = /(?<![\p{L}\d])(?:h[aà]ng\s+)?ch[ií]nh\s+h[aã]ng(?![\p{L}\d])/giu;

/** The text without the seller claim, spaces closed and edge separators cut; unchanged if nothing is left. */
export function stripSellerClaim(name: string): string {
  const text = name.normalize('NFC').replace(/\s+/g, ' ').trim();
  const cleaned = text
    .replace(SELLER_CLAIM_RE, ' ')
    .replace(/\(\s*\)|\[\s*\]/g, ' ')
    .replace(/\s+/g, ' ')
    .replace(/\s+([,;:])/g, '$1')
    .replace(/^[\s,;:|\-–—]+|[\s,;:|\-–—]+$/gu, '');
  return /\p{L}.*\p{L}/u.test(cleaned) ? cleaned : text;
}
