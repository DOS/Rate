/**
 * Variant facts a name states that a trigram match cannot tell apart (DOS/Rate#2535): the pack
 * size and stage of a formula, the connectivity and case material of a watch. "Nestlé NAN Optipro
 * Plus số 2 6HMO 400g" and "... số 4 6HMO 800g" are 95% alike to pg_trgm, and so are a GPS and a
 * cellular watch; the matcher must not link a listing to a master that names another value.
 */

export interface VariantAttributes {
  /** Pack sizes in g or ml (`1.5kg` is 1500). */
  readonly packs: ReadonlySet<number>;
  /** Formula stage: `số 2`, `step 2`, `stage 2`, `2+` (`0+` is 0). */
  readonly stage: string | null;
  /** `cellular` for cellular, LTE, 4G, 5G or eSIM, else null (GPS, Bluetooth and Wi-Fi are the base). */
  readonly connectivity: 'cellular' | null;
  /** `titanium` or `steel` for a case that is not the aluminium base, else null. */
  readonly material: 'titanium' | 'steel' | null;
}

const PACK_RE = /(?<![\p{L}\d.,])(\d+(?:[.,]\d+)?)\s*(kg|g|ml|l)(?![\p{L}\d])/giu;
const STAGE_RE = /(?<![\p{L}\d])(?:(?:số|so|step|stage|bước)\s*(\d)|(\d)\s*\+)(?![\p{L}\d])/iu;
const CELLULAR_RE = /(?<![\p{L}\d])(?:cellular|lte|4g|5g|esim|e-sim)(?![\p{L}\d])/iu;
const TITANIUM_RE = /(?<![\p{L}\d])(?:titan|titanium)(?![\p{L}\d])/iu;
const STEEL_RE = /(?<![\p{L}\d])(?:stainless|thép\s+không\s+gỉ|inox)(?![\p{L}\d])/iu;

/** Reads the variant facts a name states. A fact the name leaves out is absent, not guessed. */
export function readVariantAttributes(name: string): VariantAttributes {
  const text = String(name ?? '').normalize('NFC');
  const packs = new Set<number>();
  for (const match of text.matchAll(PACK_RE)) {
    const value = Number(match[1]!.replace(',', '.'));
    const unit = match[2]!.toLowerCase();
    // "5G" is a network, not 5 g.
    if (!Number.isFinite(value) || value <= 0 || (unit === 'g' && value < 10)) continue;
    packs.add(Math.round(unit === 'kg' || unit === 'l' ? value * 1000 : value));
  }
  const stageMatch = STAGE_RE.exec(text);
  return {
    packs,
    stage: stageMatch ? (stageMatch[1] ?? stageMatch[2] ?? null) : null,
    connectivity: CELLULAR_RE.test(text) ? 'cellular' : null,
    material: TITANIUM_RE.test(text) ? 'titanium' : STEEL_RE.test(text) ? 'steel' : null,
  };
}

/**
 * The variant facts on which two names of one category disagree. Mother-baby names disagree on
 * pack size and stage when both state one; smartwatch names disagree on connectivity and case
 * material when exactly one of them departs from the base (a cellular watch is not the GPS one
 * a name without the word stands for). Other categories have no such fact here: their keys carry
 * it (storage, RAM, a 5G suffix). An empty list means the names may be the same product.
 */
export function conflictingVariantAttributes(
  a: string,
  b: string,
  categorySlug: string | null | undefined
): string[] {
  const conflicts: string[] = [];
  if (categorySlug === 'mother-baby') {
    const left = readVariantAttributes(a);
    const right = readVariantAttributes(b);
    if (left.packs.size > 0 && right.packs.size > 0) {
      const shared = [...left.packs].some(pack => right.packs.has(pack));
      if (!shared) conflicts.push('pack');
    }
    if (left.stage !== null && right.stage !== null && left.stage !== right.stage) {
      conflicts.push('stage');
    }
  } else if (categorySlug === 'smartwatches') {
    const left = readVariantAttributes(a);
    const right = readVariantAttributes(b);
    if (left.connectivity !== right.connectivity) conflicts.push('connectivity');
    if (left.material !== right.material) conflicts.push('material');
  }
  return conflicts;
}
