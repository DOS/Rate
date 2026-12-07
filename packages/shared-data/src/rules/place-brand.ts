/**
 * Place and chain brand hygiene (DOS/Rate#2200).
 *
 * A place source (Overture Maps) can label a Vietnamese branch with the name of another
 * branch of the same chain that sits abroad, so a gym in Thu Duc, Ho Chi Minh City got the
 * brand "Anytime Fitness Sec-7 Dwarka Delhi". The brand then reaches the catalog card, the
 * brand facet, the 1v1 label and the compare page. These pure helpers let the web layer show
 * the clean brand and let the importer refuse to publish a draft whose brand still carries
 * such a label. Plain functions only (no zod, no Supabase), like the rest of `rules`.
 *
 * Deliberately narrow. The only pattern is a sector or locality marker as Indian addresses
 * write it ("Sec-7", "Sector 15") that is followed by more place words, and the label is
 * everything from the marker on. A bare city word is never a match: "The Delhi Indian
 * Restaurant", "Taj Mumbai" and "Nhà hàng Ấn Độ Delhi" are real Vietnamese venues. Callers
 * apply it to place categories only, never to a product brand.
 */

/** "Sec-7", "Sector 15", "Sec 7B", then a separator and at least one more word. */
const FOREIGN_BRANCH_LABEL_RE =
  /(?<![\p{L}\d])sec(?:tor)?[\s.-]*\d{1,3}[a-z]?(?=[\s,.-]+[\p{L}])/iu;

const TRAILING_SEPARATOR_CHARS = new Set([
  ',',
  ';',
  ':',
  '|',
  '/',
  '\\',
  '-',
  '\u2013',
  '\u2014',
  '(',
  ')',
  '[',
  ']',
]);
const SINGLE_WHITESPACE_RE = /^\s$/u;
const MAX_PLACE_BRAND_LENGTH = 512;
const LONE_SURROGATE_RE =
  /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g;

/** Strips trailing Unicode whitespace and punctuation separators in O(n) time. */
function trimTrailingSeparators(value: string): string {
  let end = value.length;
  while (end > 0) {
    const ch = value.charAt(end - 1);
    if (!TRAILING_SEPARATOR_CHARS.has(ch) && !SINGLE_WHITESPACE_RE.test(ch)) {
      break;
    }
    end -= 1;
  }
  return end === value.length ? value : value.slice(0, end);
}

function collapse(value: string): string {
  return value.replace(/\s+/g, ' ').trim();
}

/** The brand as bounded, lone-surrogate-free, collapsed NFC text, or null for a non-string. */
function brandText(brand: unknown): string | null {
  if (typeof brand !== 'string') return null;
  return collapse(
    brand
      .slice(0, MAX_PLACE_BRAND_LENGTH)
      .replace(LONE_SURROGATE_RE, '')
      .replace(/\p{Cc}+/gu, ' ')
      .normalize('NFC')
  );
}

/**
 * The foreign branch label in a brand (from the sector marker to the end), or null. A marker
 * at the very start of the brand is ignored: there is no brand left before it.
 */
export function foreignBranchLabelInBrand(
  brand: string | null | undefined
): string | null {
  const text = brandText(brand);
  if (text === null) return null;
  const match = FOREIGN_BRANCH_LABEL_RE.exec(text);
  if (!match || match.index === 0) return null;
  return text.slice(match.index);
}

/**
 * The brand without the foreign branch label ("Anytime Fitness Sec-7 Dwarka Delhi" gives
 * "Anytime Fitness"). A brand with no such label, one that would be left with less than two
 * characters, and a non-string come back as they are (trimmed; null for a non-string).
 */
export function cleanPlaceBrand(brand: string): string;
export function cleanPlaceBrand(brand: null | undefined): null;
export function cleanPlaceBrand(
  brand: string | null | undefined
): string | null;
export function cleanPlaceBrand(
  brand: string | null | undefined
): string | null {
  const text = brandText(brand);
  if (text === null) return null;
  const label = foreignBranchLabelInBrand(text);
  if (label === null) return text;
  const kept = trimTrailingSeparators(
    text.slice(0, text.length - label.length)
  );
  return kept.length >= 2 ? kept : text;
}

/** True when the brand carries a foreign branch label (so it is not fit to publish as is). */
export function brandHasForeignBranchLabel(
  brand: string | null | undefined
): boolean {
  return foreignBranchLabelInBrand(brand) !== null;
}
