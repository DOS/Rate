/**
 * Place and chain brand hygiene (DOS/Rate#2200).
 *
 * A place source (Overture Maps) can label a Vietnamese branch with the name of another
 * branch of the same chain that sits abroad, so a gym in Thu Duc, Ho Chi Minh City got the
 * brand "Anytime Fitness Sec-7 Dwarka Delhi". The brand then reaches the catalog card, the
 * brand facet, the 1v1 label and the compare page. These pure helpers let the web layer show
 * the clean brand and let the importer refuse to publish a draft whose brand still names a
 * place outside Vietnam. Plain functions only (no zod, no Supabase), like the rest of `rules`.
 *
 * The list is deliberately conservative: a brand is only trimmed when a foreign location
 * follows at least one other word, so a legitimate brand that merely looks like a city
 * ("Singapore Airlines", "Seoul Center") is never touched. Extend `FOREIGN_LOCATION_WORDS`
 * when a sweep finds another pattern.
 */

/**
 * Cities and districts outside Vietnam seen in place-source brand names, as regular
 * expression sources (lower case, ASCII folded). "New Delhi" is matched whole, so the brand
 * is not left ending in "New".
 */
const FOREIGN_LOCATION_WORDS: readonly string[] = [
  '(?:new[\\s-]+)?delhi',
  'dwarka',
  'mumbai',
  'bangalore',
  'bengaluru',
  'hyderabad',
  'chennai',
  'kolkata',
  'pune',
  'gurgaon',
  'gurugram',
  'noida',
  'ahmedabad',
  'jaipur',
  'lucknow',
  'chandigarh',
];

/** A sector or block marker as Indian addresses write it: "Sec-7", "Sector 7", "Sec 7". */
const SECTOR_MARKER_SOURCE = '(?:sec(?:tor)?)[\\s.-]*\\d{1,3}[a-z]?';

const FOREIGN_LOCATION_RE = new RegExp(
  `(?<![\\p{L}\\d])(?:${FOREIGN_LOCATION_WORDS.join('|')}|${SECTOR_MARKER_SOURCE})(?![\\p{L}\\d])`,
  'iu'
);

const TRAILING_SEPARATORS_RE = /[\s,;:|/\\\-–—()[\]]+$/u;

function collapse(value: string): string {
  return value.replace(/\s+/g, ' ').trim();
}

/** The brand as collapsed NFC text, or null for a non-string. */
function brandText(brand: unknown): string | null {
  return typeof brand === 'string' ? collapse(brand.normalize('NFC')) : null;
}

/**
 * The first foreign location word or sector marker in a brand, or null. A match at the very
 * start of the brand is ignored: a brand that is itself a place name is not a branch label.
 */
export function foreignLocationInBrand(
  brand: string | null | undefined
): string | null {
  const text = brandText(brand);
  if (text === null) return null;
  const match = FOREIGN_LOCATION_RE.exec(text);
  if (!match || match.index === 0) return null;
  return match[0];
}

/**
 * The brand without the foreign branch label: everything from the first foreign location
 * word or sector marker on is dropped ("Anytime Fitness Sec-7 Dwarka Delhi" gives "Anytime
 * Fitness"). A brand with no foreign location, one that would be left with less than two
 * characters, and a non-string come back as they are (trimmed).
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
  const match = FOREIGN_LOCATION_RE.exec(text);
  if (!match || match.index === 0) return text;
  const kept = text.slice(0, match.index).replace(TRAILING_SEPARATORS_RE, '');
  return kept.length >= 2 ? kept : text;
}

/** True when the brand names a place outside Vietnam (so it is not fit to publish as is). */
export function brandNamesForeignLocation(
  brand: string | null | undefined
): boolean {
  return foreignLocationInBrand(brand) !== null;
}
