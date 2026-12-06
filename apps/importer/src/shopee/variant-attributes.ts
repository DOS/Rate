/**
 * Variant facts a name states that a trigram match cannot tell apart (DOS/Rate#2535): the pack
 * size and stage of a formula, the connectivity and case material of an Apple Watch. "Nestlé NAN
 * Optipro Plus số 2 6HMO 400g" and "... số 4 6HMO 800g" are 95% alike to pg_trgm, and so are a
 * GPS and a cellular Apple Watch; the matcher must not link a listing to a master that names
 * another value. The scope is what Production proved: other brands and categories are untouched.
 */

import { foldLookalikes } from './lookalike-fold.js';

export interface VariantAttributes {
  /** Pack sizes in g or ml (`1.5kg` is 1500). */
  readonly packs: ReadonlySet<number>;
  /** Formula stage from a real token: `số 2`, `step 2`, `stage 2`, `bước 2`, `0+`, `2+`. */
  readonly stage: string | null;
  /** `cellular` when the name says cellular, LTE, 4G, 5G or eSIM and does not name GPS. */
  readonly connectivity: 'cellular' | null;
  /** `titanium` for a titanium case beside cellular, else null. */
  readonly material: 'titanium' | null;
}

const PACK_RE = /(?<![\p{L}\d.,])(\d+(?:[.,]\d+)?)\s*(kg|gram|gam|gr|g|ml|l)(?![\p{L}\d])/giu;
// A word token ("số 2", "stage 2") or a glued "N+" ("0+", "2+"); never "2 + 1" or "2+1" (a promo).
const STAGE_RE =
  /(?<![\p{L}\d])(?:(?:số|so|step|stage|bước)\s*(\d)(?![\p{L}\d])|(\d)\+(?![\p{L}\d]))/iu;
const CELLULAR_RE = /(?<![\p{L}\d])(?:cellular|lte|4g|5g|esim|e-sim)(?![\p{L}\d])/iu;
const GPS_RE = /(?<![\p{L}\d])gps(?![\p{L}\d])/iu;
const TITANIUM_RE = /(?<![\p{L}\d])(?:titan|titanium)(?![\p{L}\d])/iu;
const FORMULA_RE = /(?<![\p{L}\d])(?:sữa|sua|milk|formula)(?![\p{L}\d])/iu;
const APPLE_WATCH_RE = /^\s*apple\s+watch(?![\p{L}])/iu;
/** Two packs within this ratio are one pack with a rounded label (800 g and 850 g). */
const PACK_LABEL_TOLERANCE = 0.08;

/** Reads the variant facts a name states. A fact the name leaves out is absent, not guessed. */
export function readVariantAttributes(name: string): VariantAttributes {
  const text = foldLookalikes(String(name ?? '')).normalize('NFC');
  const packs = new Set<number>();
  for (const match of text.matchAll(PACK_RE)) {
    const value = Number(match[1]!.replace(',', '.'));
    const rawUnit = match[2]!.toLowerCase();
    const unit = rawUnit === 'gram' || rawUnit === 'gam' || rawUnit === 'gr' ? 'g' : rawUnit;
    // "5G" is a network, not 5 g.
    if (!Number.isFinite(value) || value <= 0 || (unit === 'g' && value < 10)) continue;
    packs.add(Math.round(unit === 'kg' || unit === 'l' ? value * 1000 : value));
  }
  const stageMatch = STAGE_RE.exec(text);
  // "GPS + Cellular" offers both options: it states no connectivity (DOS/Rate#1422).
  const cellular = CELLULAR_RE.test(text) && !GPS_RE.test(text);
  return {
    packs,
    stage: stageMatch ? (stageMatch[1] ?? stageMatch[2] ?? null) : null,
    connectivity: cellular ? 'cellular' : null,
    material: cellular && TITANIUM_RE.test(text) ? 'titanium' : null,
  };
}

function samePack(a: number, b: number): boolean {
  return Math.abs(a - b) / Math.max(a, b) <= PACK_LABEL_TOLERANCE;
}

/**
 * The variant facts on which two names of one category disagree. Formula names (mother-baby
 * names with "sữa", "milk" or "formula") disagree on pack size, unless a pack is a label away
 * from the other's, when exactly one states a pack, and on stage, when both state one. Apple Watch names disagree on
 * connectivity and case material when exactly one of them departs from the base. Everything else
 * (other watch brands, other categories) keys through its own rules. An empty list means the
 * names may be the same product.
 */
export function conflictingVariantAttributes(
  a: string,
  b: string,
  categorySlug: string | null | undefined
): string[] {
  const conflicts: string[] = [];
  if (categorySlug === 'mother-baby' && FORMULA_RE.test(a) && FORMULA_RE.test(b)) {
    const left = readVariantAttributes(a);
    const right = readVariantAttributes(b);
    if (left.packs.size > 0 && right.packs.size > 0) {
      const shared = [...left.packs].some(l => [...right.packs].some(r => samePack(l, r)));
      if (!shared) conflicts.push('pack');
    } else if (left.packs.size > 0 !== right.packs.size > 0) {
      // A name with no pack may be any tin: it never links into a master that names one, so a
      // crawl that lost the pack makes its own master instead of mixing 380 g into 800 g
      // (DOS/Rate#2543).
      conflicts.push('pack');
    }
    if (left.stage !== null && right.stage !== null && left.stage !== right.stage) {
      conflicts.push('stage');
    }
  } else if (categorySlug === 'smartwatches' && APPLE_WATCH_RE.test(a) && APPLE_WATCH_RE.test(b)) {
    const left = readVariantAttributes(a);
    const right = readVariantAttributes(b);
    if (left.connectivity !== right.connectivity) conflicts.push('connectivity');
    if (left.material !== right.material) conflicts.push('material');
  }
  return conflicts;
}
