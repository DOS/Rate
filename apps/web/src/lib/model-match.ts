/**
 * Ranks catalogue search candidates against a listing title or a keyword, so
 * a lookup picks the model the title names and not one that only contains it:
 * "Apple iPhone 16 128GB" is the iPhone 16, not the 16e or the 16 Plus, and
 * "iPhone 16e" is never the iPhone 16 (DOS/Rate#1379, #594).
 *
 * The catalogue search returns every model whose text contains the query,
 * newest first, so the first row is not the best match.
 */

/** Words that make a different model when added to a model name. */
const MODEL_SUFFIXES = new Set([
  'plus',
  'pro',
  'max',
  'ultra',
  'mini',
  'fe',
  'lite',
  'air',
  'se',
  'fold',
  'flip',
  'neo',
  'edge',
  'slim',
]);

/**
 * Storage, RAM and screen sizes (the variant, not the model) and network
 * generations, which say nothing about the model. "14T" is a model, "1T" a
 * size.
 */
const SIZE_TOKEN =
  /^(\d+(gb|tb|mm|inch)|[345]g|(8|16|32|64|128|256|512)g|[12]t)$/;

/** Letters glued to a model number ("16e", "14T", "13C") make a model. */
const GLUED_MARK = '~';

// A lone letter ("VN/A", "Galaxy Z") is not counted: it is noise as often as
// a model letter.
function isSuffix(token: string): boolean {
  return MODEL_SUFFIXES.has(token) || token.startsWith(GLUED_MARK);
}

/** How many times each model suffix occurs: "MacBook Pro M4 Pro" has two. */
function suffixCounts(tokens: readonly string[]): Map<string, number> {
  const counts = new Map<string, number>();
  for (const t of tokens) {
    if (isSuffix(t)) counts.set(t, (counts.get(t) ?? 0) + 1);
  }
  return counts;
}

export function modelTokens(text: string): string[] {
  return text
    .toLowerCase()
    .replace(/\+/g, ' plus ')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/đ/g, 'd')
    .replace(/[^a-z0-9]+/g, ' ')
    .trim()
    .split(/\s+/)
    .filter(Boolean)
    .filter((t) => !SIZE_TOKEN.test(t))
    .flatMap((t) => {
      const m = t.match(/^(\d+)([a-z]+)$/);
      if (!m) return [t];
      const number = m[1]!;
      const letters = m[2]!;
      if (MODEL_SUFFIXES.has(letters)) return [number, letters];
      return letters.length <= 2 ? [number, `${GLUED_MARK}${letters}`] : [t];
    });
}

export interface ModelCandidate {
  name?: string | null;
  brand?: string | null;
  model?: string | null;
  storage_gb?: number | null;
  model_key?: string | null;
}

const QUERY_PROMO_BRACKET_RE =
  /\[[^[\]]{0,160}\]|\([^()]{0,160}\)|【[^】]{0,160}】/gu;
const QUERY_PROMO_BRACKET_CONTENT_RE =
  /(?<![\p{L}\d])(?:sim|e-?sim|tặng|tang|kèm|kem|ưu\s*đãi|uu\s*dai|quà|qua\s*tang|khuyến\s*mãi|khuyen\s*mai|km|data|gói\s*cước|goi\s*cuoc|voucher)(?![\p{L}\d])/iu;
const QUERY_GIFT_CUT_RE =
  /(?<![\p{L}\d])(?:tặng|tang|kèm|kem|ưu\s*đãi|uu\s*dai)\s+(?:[^\s|()[\]]{1,24}\s+){0,4}?(?:sim|e-?sim|data|goi|gói)\b.*$|(?<![\p{L}\d])(?:tặng|kèm)(?![\p{L}\d]).*$| \+ .*$/iu;
const QUERY_SIM_5G_RE =
  /(?<![\p{L}\d])(?:e-?sim|sim)(?:\s+(?:data|4g\/5g|4g|vật\s*lý|vat\s*ly))?\s*5\s?g(?![\p{L}\d])/giu;

function hasQuery5g(query: string): boolean {
  const cleaned = query
    .normalize('NFC')
    .replace(QUERY_PROMO_BRACKET_RE, (b) =>
      QUERY_PROMO_BRACKET_CONTENT_RE.test(b) ? ' ' : b
    )
    .replace(QUERY_GIFT_CUT_RE, ' ')
    .replace(QUERY_SIM_5G_RE, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!/\b5\s?g\b/i.test(cleaned)) return false;
  if (
    /\b4\s?g\b/i.test(cleaned) &&
    !/\b(?:4\s?g\/5\s?g|5\s?g\/4\s?g)\b/i.test(cleaned)
  ) {
    return false;
  }
  return true;
}

function candidateText(candidate: ModelCandidate): string {
  return (
    candidate.name ||
    [candidate.brand, candidate.model]
      .filter((s): s is string => typeof s === 'string')
      .join(' ')
  );
}

// The name alone: it already holds the brand and the model, and reading them
// again would double the suffix counts.
function candidateTokens(candidate: ModelCandidate): string[] {
  return modelTokens(candidateText(candidate));
}

function candidateBaseModelKey(
  candidate: ModelCandidate,
  tokens: readonly string[]
): string {
  if (typeof candidate.model_key === 'string' && candidate.model_key) {
    const parts = candidate.model_key.toLowerCase().split(':');
    if (parts.length >= 2) {
      return `${parts[0]}:${parts[1]!.replace(/-5g$/, '')}`;
    }
  }
  return tokens.join(' ');
}

/**
 * The candidates, best match first. A candidate is worse the more model
 * suffixes it has that the query does not (16 Plus, 16e for "iPhone 16") and
 * the more of the query's model suffixes it lacks (16 for "iPhone 16e"); a
 * matching storage size and, when both 4G and 5G variants of the same base
 * model exist in the candidate list, 4G/5G designation break ties; otherwise
 * the search order is kept. Callers rank the cleaned title the search used,
 * without bracketed promotions ("Tặng ốp lưng Pro").
 */
export function rankModelCandidates<T extends ModelCandidate>(
  query: string,
  candidates: readonly T[],
  storageGb?: number | null
): T[] {
  const wanted = suffixCounts(modelTokens(query));
  const queryHas5g = hasQuery5g(query);
  const prepared = candidates.map((candidate, index) => {
    const tokens = candidateTokens(candidate);
    const found = suffixCounts(tokens);
    let mismatch = 0;
    for (const suffix of new Set([...wanted.keys(), ...found.keys()])) {
      mismatch += Math.abs(
        (wanted.get(suffix) ?? 0) - (found.get(suffix) ?? 0)
      );
    }
    const storageMiss = storageGb && candidate.storage_gb !== storageGb ? 1 : 0;
    const candidateHas5g = /\b5 ?g\b/i.test(candidateText(candidate));
    const baseKey = candidateBaseModelKey(candidate, tokens);
    return { candidate, index, mismatch, storageMiss, candidateHas5g, baseKey };
  });

  // Only apply 4G/5G tie-breaking for base models that actually have both a 5G
  // and a non-5G candidate in the list so 5G queries never jump unrelated models.
  const flagsByBase = new Map<string, { has5g: boolean; hasNon5g: boolean }>();
  for (const row of prepared) {
    const entry = flagsByBase.get(row.baseKey) ?? {
      has5g: false,
      hasNon5g: false,
    };
    if (row.candidateHas5g) entry.has5g = true;
    else entry.hasNon5g = true;
    flagsByBase.set(row.baseKey, entry);
  }

  return prepared
    .map((row) => {
      const pair = flagsByBase.get(row.baseKey);
      const isDual = Boolean(pair?.has5g && pair?.hasNon5g);
      const fiveGMiss = isDual && queryHas5g !== row.candidateHas5g ? 1 : 0;
      return { ...row, fiveGMiss };
    })
    .sort(
      (a, b) =>
        a.mismatch - b.mismatch ||
        a.storageMiss - b.storageMiss ||
        a.fiveGMiss - b.fiveGMiss ||
        a.index - b.index
    )
    .map((r) => r.candidate);
}
