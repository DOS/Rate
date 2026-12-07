/**
 * Ranks catalogue search candidates against a listing title or a keyword, so
 * a lookup picks the model the title names and not one that only contains it:
 * "Apple iPhone 16 128GB" is the iPhone 16, not the 16e or the 16 Plus, and
 * "iPhone 16e" is never the iPhone 16 (DOS/Rate#1379, #594).
 *
 * The catalogue search returns every model whose text contains the query,
 * newest first, so the first row is not the best match.
 */

const UNSAFE_KEYS: ReadonlySet<string> = new Set([
  '__proto__',
  'constructor',
  'prototype',
]);

const MAX_TEXT_LEN = 2_048;
const MAX_MODEL_KEY_LEN = 256;
const MAX_CANDIDATES_SCAN = 5_000;
const MAX_MODEL_TOKENS = 256;

const ARRAY_INDEX_RE = /^(?:0|[1-9]\d*)$/;
const HAS_LONE_SURROGATE_RE =
  /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;
const LONE_SURROGATE_GLOBAL_RE =
  /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g;

/** Words that make a different model when added to a model name. */
const MODEL_SUFFIXES: ReadonlySet<string> = new Set([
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

const PLUS_GLOBAL_RE = /\+/g;
const COMBINING_MARKS_GLOBAL_RE = /[\u0300-\u036f]/g;
const D_STROKE_GLOBAL_RE = /đ/g;
const NON_ALNUM_GLOBAL_RE = /[^a-z0-9]+/g;
const WHITESPACE_GLOBAL_RE = /\s+/g;
const WHITESPACE_SPLIT_RE = /\s+/;
const NUMBER_LETTERS_RE = /^(\d+)([a-z]+)$/;
const FIVE_G_TOKEN_RE = /\b5\s?g\b/i;
const FOUR_G_TOKEN_RE = /\b4\s?g\b/i;
const FOUR_FIVE_G_COMBO_RE = /\b(?:4\s?g\/5\s?g|5\s?g\/4\s?g)\b/i;
const CANDIDATE_FIVE_G_RE = /\b5 ?g\b/i;
const TRAILING_5G_KEY_RE = /-5g$/;

function safeIsArray(value: unknown): value is readonly unknown[] {
  try {
    return Array.isArray(value);
  } catch {
    return false;
  }
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== 'object' || safeIsArray(value)) {
    return false;
  }
  try {
    const proto = Object.getPrototypeOf(value);
    if (proto === Object.prototype || proto === null) return true;
    return (
      Object.getPrototypeOf(proto) === Object.prototype &&
      !Object.hasOwn(proto, 'constructor')
    );
  } catch {
    return false;
  }
}

function ownProp(obj: unknown, key: string): unknown {
  if (!isPlainRecord(obj) || UNSAFE_KEYS.has(key)) return undefined;
  try {
    return Object.hasOwn(obj, key) ? obj[key] : undefined;
  } catch {
    return undefined;
  }
}

function setOwnProperty<T extends object>(
  target: T,
  key: PropertyKey,
  value: unknown
): void {
  const desc = Object.create(null) as PropertyDescriptor;
  desc.value = value;
  desc.writable = true;
  desc.enumerable = true;
  desc.configurable = true;
  Object.defineProperty(target, key, desc);
}

function appendItem<T>(list: T[], item: T): void {
  setOwnProperty(list, list.length, item);
}

function isArrayIndexKey(key: string, length: number): boolean {
  if (!ARRAY_INDEX_RE.test(key)) return false;
  const index = Number(key);
  return Number.isSafeInteger(index) && index >= 0 && index < length;
}

function safeArrayLength(arr: readonly unknown[]): number {
  try {
    const len = arr.length;
    return typeof len === 'number' && Number.isSafeInteger(len) && len >= 0
      ? len
      : 0;
  } catch {
    return 0;
  }
}

function forEachOwnArrayItem(
  raw: unknown,
  visitor: (item: unknown) => boolean | void,
  maxItems = MAX_CANDIDATES_SCAN
): void {
  if (!safeIsArray(raw)) return;
  const length = safeArrayLength(raw);
  if (length === 0) return;
  let keys: string[];
  try {
    keys = Object.keys(raw);
  } catch {
    return;
  }
  let visited = 0;
  for (let i = 0; i < keys.length && visited < maxItems; i += 1) {
    const key = keys[i]!;
    if (!isArrayIndexKey(key, length)) continue;
    visited += 1;
    let item: unknown;
    try {
      if (!Object.hasOwn(raw, key)) continue;
      item = raw[Number(key)];
    } catch {
      continue;
    }
    if (visitor(item) === false) break;
  }
}

function normalizeZero(value: number): number {
  return Object.is(value, -0) ? 0 : value;
}

function truncateUtf16Safe(value: string, maxUnits: number): string {
  if (maxUnits <= 0) return '';
  if (value.length <= maxUnits) return value;
  let end = maxUnits;
  const lastCode = value.charCodeAt(end - 1);
  if (lastCode >= 0xd800 && lastCode <= 0xdbff) {
    end -= 1;
  }
  return value.slice(0, end);
}

function sanitizeLoneSurrogates(value: string): string {
  if (!HAS_LONE_SURROGATE_RE.test(value)) return value;
  return value.replace(LONE_SURROGATE_GLOBAL_RE, '');
}

function sanitizeBoundedText(value: string, maxLen = MAX_TEXT_LEN): string {
  return truncateUtf16Safe(sanitizeLoneSurrogates(value), maxLen);
}

function ownStringProp(
  obj: unknown,
  key: string,
  maxLen = MAX_TEXT_LEN
): string | null {
  const raw = ownProp(obj, key);
  if (typeof raw !== 'string') return null;
  return sanitizeBoundedText(raw, maxLen);
}

function ownFiniteNumberProp(obj: unknown, key: string): number | null {
  const raw = ownProp(obj, key);
  if (typeof raw !== 'number' || !Number.isFinite(raw)) return null;
  return normalizeZero(raw);
}

// A lone letter ("VN/A", "Galaxy Z") is not counted: it is noise as often as
// a model letter.
function isSuffix(token: string): boolean {
  return MODEL_SUFFIXES.has(token) || token.startsWith(GLUED_MARK);
}

/** How many times each model suffix occurs: "MacBook Pro M4 Pro" has two. */
function suffixCounts(tokens: readonly string[]): Map<string, number> {
  const counts = new Map<string, number>();
  for (let i = 0; i < tokens.length; i += 1) {
    const t = tokens[i]!;
    if (isSuffix(t)) counts.set(t, (counts.get(t) ?? 0) + 1);
  }
  return counts;
}

export function modelTokens(text: string): string[] {
  if (typeof text !== 'string') return [];
  const normalized = sanitizeBoundedText(text, MAX_TEXT_LEN)
    .toLowerCase()
    .replace(PLUS_GLOBAL_RE, ' plus ')
    .normalize('NFD')
    .replace(COMBINING_MARKS_GLOBAL_RE, '')
    .replace(D_STROKE_GLOBAL_RE, 'd')
    .replace(NON_ALNUM_GLOBAL_RE, ' ')
    .trim();
  if (!normalized) return [];
  const parts = normalized.split(WHITESPACE_SPLIT_RE);
  const out: string[] = [];
  for (let i = 0; i < parts.length && out.length < MAX_MODEL_TOKENS; i += 1) {
    const t = parts[i]!;
    if (!t || SIZE_TOKEN.test(t)) continue;
    const m = NUMBER_LETTERS_RE.exec(t);
    if (!m) {
      appendItem(out, t);
      continue;
    }
    const number = m[1]!;
    const letters = m[2]!;
    if (MODEL_SUFFIXES.has(letters)) {
      appendItem(out, number);
      if (out.length < MAX_MODEL_TOKENS) appendItem(out, letters);
    } else if (letters.length <= 2) {
      appendItem(out, number);
      if (out.length < MAX_MODEL_TOKENS) {
        appendItem(out, `${GLUED_MARK}${letters}`);
      }
    } else {
      appendItem(out, t);
    }
  }
  return out;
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
  if (typeof query !== 'string') return false;
  const cleaned = sanitizeBoundedText(query, MAX_TEXT_LEN)
    .normalize('NFC')
    .replace(QUERY_PROMO_BRACKET_RE, (b) =>
      QUERY_PROMO_BRACKET_CONTENT_RE.test(b) ? ' ' : b
    )
    .replace(QUERY_GIFT_CUT_RE, ' ')
    .replace(QUERY_SIM_5G_RE, ' ')
    .replace(WHITESPACE_GLOBAL_RE, ' ')
    .trim();
  if (!FIVE_G_TOKEN_RE.test(cleaned)) return false;
  if (FOUR_G_TOKEN_RE.test(cleaned) && !FOUR_FIVE_G_COMBO_RE.test(cleaned)) {
    return false;
  }
  return true;
}

function candidateText(candidate: unknown): string {
  const name = ownStringProp(candidate, 'name');
  if (name) return name;
  const brand = ownStringProp(candidate, 'brand');
  const model = ownStringProp(candidate, 'model');
  if (brand !== null && model !== null) return `${brand} ${model}`;
  if (brand !== null) return brand;
  if (model !== null) return model;
  return '';
}

function candidateBaseModelKey(
  candidate: unknown,
  tokens: readonly string[]
): string {
  const modelKey = ownStringProp(candidate, 'model_key', MAX_MODEL_KEY_LEN);
  if (modelKey) {
    const parts = modelKey.toLowerCase().split(':');
    if (parts.length >= 2) {
      return `${parts[0]}:${parts[1]!.replace(TRAILING_5G_KEY_RE, '')}`;
    }
  }
  return tokens.join(' ');
}

interface PreparedCandidateRow<T extends ModelCandidate> {
  candidate: T;
  index: number;
  mismatch: number;
  storageMiss: number;
  candidateHas5g: boolean;
  baseKey: string;
  fiveGMiss: number;
}

interface BaseFiveGFlags {
  has5g: boolean;
  hasNon5g: boolean;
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
  if (!safeIsArray(candidates)) return [];
  const safeQuery = typeof query === 'string' ? query : '';
  const wanted = suffixCounts(modelTokens(safeQuery));
  const queryHas5g = hasQuery5g(safeQuery);
  const targetStorageGb =
    typeof storageGb === 'number' &&
    Number.isFinite(storageGb) &&
    storageGb > 0 &&
    storageGb <= Number.MAX_SAFE_INTEGER
      ? normalizeZero(storageGb)
      : null;

  const prepared: PreparedCandidateRow<T>[] = [];
  let seqIndex = 0;

  forEachOwnArrayItem(candidates, (item) => {
    if (!isPlainRecord(item)) return;
    const candidate = item as T;
    const text = candidateText(candidate);
    const tokens = modelTokens(text);
    const found = suffixCounts(tokens);
    let mismatch = 0;
    const allSuffixes = new Set<string>();
    for (const k of wanted.keys()) allSuffixes.add(k);
    for (const k of found.keys()) allSuffixes.add(k);
    for (const suffix of allSuffixes) {
      mismatch += Math.abs(
        (wanted.get(suffix) ?? 0) - (found.get(suffix) ?? 0)
      );
    }
    const candidateStorageGb = ownFiniteNumberProp(candidate, 'storage_gb');
    const storageMiss =
      targetStorageGb !== null && candidateStorageGb !== targetStorageGb
        ? 1
        : 0;
    const candidateHas5g = CANDIDATE_FIVE_G_RE.test(text);
    const baseKey = candidateBaseModelKey(candidate, tokens);

    const row = Object.create(null) as PreparedCandidateRow<T>;
    setOwnProperty(row, 'candidate', candidate);
    setOwnProperty(row, 'index', seqIndex);
    setOwnProperty(row, 'mismatch', mismatch);
    setOwnProperty(row, 'storageMiss', storageMiss);
    setOwnProperty(row, 'candidateHas5g', candidateHas5g);
    setOwnProperty(row, 'baseKey', baseKey);
    setOwnProperty(row, 'fiveGMiss', 0);
    appendItem(prepared, row);
    seqIndex += 1;
  });

  if (prepared.length === 0) return [];

  // Only apply 4G/5G tie-breaking for base models that actually have both a 5G
  // and a non-5G candidate in the list so 5G queries never jump unrelated models.
  const flagsByBase = new Map<string, BaseFiveGFlags>();
  for (let i = 0; i < prepared.length; i += 1) {
    const row = prepared[i]!;
    let entry = flagsByBase.get(row.baseKey);
    if (!entry) {
      entry = Object.create(null) as BaseFiveGFlags;
      setOwnProperty(entry, 'has5g', false);
      setOwnProperty(entry, 'hasNon5g', false);
      flagsByBase.set(row.baseKey, entry);
    }
    if (row.candidateHas5g) {
      setOwnProperty(entry, 'has5g', true);
    } else {
      setOwnProperty(entry, 'hasNon5g', true);
    }
  }

  for (let i = 0; i < prepared.length; i += 1) {
    const row = prepared[i]!;
    const pair = flagsByBase.get(row.baseKey);
    const isDual = Boolean(pair?.has5g && pair?.hasNon5g);
    const fiveGMiss = isDual && queryHas5g !== row.candidateHas5g ? 1 : 0;
    setOwnProperty(row, 'fiveGMiss', fiveGMiss);
  }

  prepared.sort(
    (a, b) =>
      a.mismatch - b.mismatch ||
      a.storageMiss - b.storageMiss ||
      a.fiveGMiss - b.fiveGMiss ||
      a.index - b.index
  );

  const ranked: T[] = [];
  for (let i = 0; i < prepared.length; i += 1) {
    appendItem(ranked, prepared[i]!.candidate);
  }
  return ranked;
}
