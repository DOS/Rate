/**
 * Linear-time, ReDoS-safe alphanumeric boundary normalization and bounded search
 * query variant generation for catalog search (DOS/Rate#4165).
 *
 * Retailer and catalog titles vary spacing at letter-digit and prefix-series
 * boundaries ("Buds 3" <-> "Buds3", "Watch 8" <-> "Watch8",
 * "Tab S10" <-> "TabS10" <-> "Tab S 10", "A 56" <-> "A56"). Every transformation
 * in this module scans bounded UTF-16 code units linearly without backtracking
 * regular expressions.
 */

export const MAX_ALPHANUMERIC_SEARCH_LEN = 256;
export const MAX_ALPHANUMERIC_HAYSTACK_LEN = 2_048;
const MAX_SEARCH_TOKENS = 48;
const MAX_SEARCH_VARIANTS_CAP = 8;

const UNSAFE_OBJECT_KEYS: ReadonlySet<string> = new Set([
  '__proto__',
  'constructor',
  'prototype',
]);

const GLUED_SERIES_STEMS: ReadonlyArray<
  readonly [stem: string, series: readonly string[]]
> = [
  ['tab', ['s', 'a']],
  ['watch', ['gt']],
  ['find', ['x']],
  ['mate', ['x']],
];

const STRICT_MODEL_SUFFIX_TOKENS: ReadonlySet<string> = new Set([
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
  'classic',
  'active',
  'titanium',
  'lte',
  'esim',
  'cellular',
  'anc',
]);

const DEFAULT_WATCH_CONNECTIVITY_TOKENS: ReadonlySet<string> = new Set([
  'gps',
  'bluetooth',
]);

const OFFER_ACCESSORY_GUARD_PHRASES: ReadonlyArray<string> = [
  'day deo',
  'day thay the',
  'op lung',
  'bao da',
  'vo bao ve',
  'case bao ve',
  'cuong luc',
  'kinh cuong luc',
  'dan man hinh',
];

const DIMENSION_UNITS: ReadonlySet<string> = new Set([
  'mm',
  'gb',
  'tb',
  'inch',
  'g',
  'mah',
  'hz',
  'w',
]);

function setOwnProp<T extends object>(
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

function pushItem<T>(list: T[], item: T): void {
  setOwnProp(list, list.length, item);
}

function safeIsArray(value: unknown): value is readonly unknown[] {
  try {
    return Array.isArray(value);
  } catch {
    return false;
  }
}

function safeArrayLength(value: readonly unknown[]): number {
  try {
    const rawLen = value.length;
    return typeof rawLen === 'number' &&
      Number.isSafeInteger(rawLen) &&
      rawLen > 0
      ? rawLen
      : 0;
  } catch {
    return 0;
  }
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== 'object' || safeIsArray(value)) {
    return false;
  }
  try {
    const proto = Object.getPrototypeOf(value);
    return proto === Object.prototype || proto === null;
  } catch {
    return false;
  }
}

function readOwnString(obj: unknown, key: string): string {
  if (!isPlainObject(obj) || UNSAFE_OBJECT_KEYS.has(key)) return '';
  try {
    const val = Object.hasOwn(obj, key) ? obj[key] : undefined;
    return typeof val === 'string' ? val : '';
  } catch {
    return '';
  }
}

function isAsciiUpper(code: number): boolean {
  return code >= 0x41 && code <= 0x5a;
}

function isAsciiLower(code: number): boolean {
  return code >= 0x61 && code <= 0x7a;
}

function isAsciiLetter(code: number): boolean {
  return isAsciiUpper(code) || isAsciiLower(code);
}

function isAsciiDigit(code: number): boolean {
  return code >= 0x30 && code <= 0x39;
}

function isControlOrSpaceCode(code: number): boolean {
  return (
    code <= 0x20 ||
    (code >= 0x7f && code <= 0xa0) ||
    code === 0x1680 ||
    (code >= 0x2000 && code <= 0x200a) ||
    code === 0x2028 ||
    code === 0x2029 ||
    code === 0x202f ||
    code === 0x205f ||
    code === 0x3000 ||
    code === 0xfeff
  );
}

/**
 * Truncates a string to at most `maxUnits` UTF-16 code units while stripping
 * lone surrogates, control characters, and redundant whitespace in O(n) time.
 */
export function sanitizeBoundedSearchText(
  raw: unknown,
  maxUnits = MAX_ALPHANUMERIC_SEARCH_LEN
): string {
  if (typeof raw !== 'string' || maxUnits <= 0 || raw.length === 0) {
    return '';
  }
  const limit = Math.min(raw.length, maxUnits);
  let out = '';
  let pendingSpace = false;

  for (let i = 0; i < limit; i += 1) {
    const code = raw.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      if (i + 1 >= limit) break;
      const next = raw.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        if (pendingSpace && out.length > 0) {
          out += ' ';
        }
        pendingSpace = false;
        out += raw[i]! + raw[i + 1]!;
        i += 1;
      }
      continue;
    }
    if (code >= 0xdc00 && code <= 0xdfff) {
      continue;
    }
    if (isControlOrSpaceCode(code)) {
      pendingSpace = out.length > 0;
      continue;
    }
    if (pendingSpace && out.length > 0) {
      out += ' ';
      pendingSpace = false;
    }
    out += raw[i]!;
  }

  return out;
}

function isPureAsciiLettersToken(token: string): boolean {
  if (token.length === 0 || token.length > 32) return false;
  for (let i = 0; i < token.length; i += 1) {
    if (!isAsciiLetter(token.charCodeAt(i))) return false;
  }
  return true;
}

function isPureAsciiDigitsToken(token: string, maxDigits = 4): boolean {
  if (token.length === 0 || token.length > maxDigits) return false;
  for (let i = 0; i < token.length; i += 1) {
    if (!isAsciiDigit(token.charCodeAt(i))) return false;
  }
  return true;
}

function isPureAsciiDigitsOrPlusToken(token: string, maxDigits = 4): boolean {
  if (token.length === 0) return false;
  const hasPlus = token.charCodeAt(token.length - 1) === 0x2b; /* '+' */
  const digitsPart = hasPlus ? token.slice(0, -1) : token;
  return isPureAsciiDigitsToken(digitsPart, maxDigits);
}

function splitAlphaPlusDigitsWithOptionalPlus(token: string): {
  letters: string;
  digitsWithPlus: string;
  digitsOnly: string;
  hasTrailingPlus: boolean;
} | null {
  if (token.length < 2 || token.length > 37) return null;
  const hasTrailingPlus = token.charCodeAt(token.length - 1) === 0x2b; /* '+' */
  const core = hasTrailingPlus ? token.slice(0, -1) : token;
  if (core.length < 2 || core.length > 36) return null;
  let splitAt = 0;
  while (splitAt < core.length && isAsciiLetter(core.charCodeAt(splitAt))) {
    splitAt += 1;
  }
  if (splitAt === 0 || splitAt >= core.length) return null;
  const digitCount = core.length - splitAt;
  if (digitCount < 1 || digitCount > 4) return null;
  for (let i = splitAt; i < core.length; i += 1) {
    if (!isAsciiDigit(core.charCodeAt(i))) return null;
  }
  const digitsOnly = core.slice(splitAt);
  return {
    letters: core.slice(0, splitAt),
    digitsWithPlus: hasTrailingPlus ? `${digitsOnly}+` : digitsOnly,
    digitsOnly,
    hasTrailingPlus,
  };
}

/**
 * Splits glued model-family prefix + series-code + digits tokens such as
 * "TabS10" -> ["Tab", "S10"], "TabS10+" -> ["Tab", "S10+"],
 * "tabs10" -> ["tab", "s10"], and "WatchGT7" -> ["Watch", "GT7"], without
 * splitting non-numeric camelCase brand names like "iPhone", "iPad",
 * "MacBook", "AirPods", or "OnePlus".
 */
function splitGluedModelPrefixToken(token: string): string[] {
  const split = splitAlphaPlusDigitsWithOptionalPlus(token);
  if (!split || split.letters.length < 3) {
    return [token];
  }
  const { letters, digitsWithPlus } = split;

  // 1. Mixed-case camel boundary before 1..2 uppercase series letters + digits: "TabS10", "WatchGT7".
  for (
    let idx = letters.length - 1;
    idx >= 2 && letters.length - idx <= 2;
    idx -= 1
  ) {
    if (
      isAsciiLower(letters.charCodeAt(idx - 1)) &&
      isAsciiUpper(letters.charCodeAt(idx))
    ) {
      let allUpperSeries = true;
      for (let j = idx; j < letters.length; j += 1) {
        if (!isAsciiUpper(letters.charCodeAt(j))) {
          allUpperSeries = false;
          break;
        }
      }
      if (allUpperSeries) {
        return [
          letters.slice(0, idx),
          `${letters.slice(idx)}${digitsWithPlus}`,
        ];
      }
    }
  }

  // 2. Case-insensitive known model stem glued to series code before digits: "tabs10", "TABS10".
  const lowerLetters = letters.toLowerCase();
  for (let s = 0; s < GLUED_SERIES_STEMS.length; s += 1) {
    const [stem, seriesList] = GLUED_SERIES_STEMS[s]!;
    if (!lowerLetters.startsWith(stem) || lowerLetters.length <= stem.length) {
      continue;
    }
    const suffix = lowerLetters.slice(stem.length);
    for (let k = 0; k < seriesList.length; k += 1) {
      if (suffix === seriesList[k]) {
        return [
          letters.slice(0, stem.length),
          `${letters.slice(stem.length)}${digitsWithPlus}`,
        ];
      }
    }
  }

  return [token];
}

function splitOnSingleSpaceBounded(
  text: string,
  maxTokens = MAX_SEARCH_TOKENS
): string[] {
  const tokens: string[] = [];
  if (!text) return tokens;
  let start = 0;
  for (let i = 0; i <= text.length && tokens.length < maxTokens; i += 1) {
    if (i === text.length || text.charCodeAt(i) === 0x20) {
      if (i > start) {
        pushItem(tokens, text.slice(start, i));
      }
      start = i + 1;
    }
  }
  return tokens;
}

/**
 * Folds diacritics, lowercases, splits camelCase model-series codes ("TabS10"),
 * and normalizes every letter-digit and digit-letter boundary to single-space
 * separated ASCII tokens in linear O(n) time.
 */
export function normalizeAlphanumericSearchText(
  raw: unknown,
  maxUnits = MAX_ALPHANUMERIC_HAYSTACK_LEN
): string {
  const clean = sanitizeBoundedSearchText(raw, maxUnits);
  if (!clean) return '';

  // Pre-insert space at camelCase series-code boundaries ("TabS10" -> "Tab S10")
  // before NFD/lowercase folding so "iPhone" and "MacBook" remain single words.
  let camelExpanded = '';
  for (let i = 0; i < clean.length; i += 1) {
    const ch = clean.charCodeAt(i);
    if (i >= 2 && isAsciiUpper(ch) && isAsciiLower(clean.charCodeAt(i - 1))) {
      // Check if 1..2 uppercase letters are immediately followed by a digit.
      const next1 = i + 1 < clean.length ? clean.charCodeAt(i + 1) : 0;
      const next2 = i + 2 < clean.length ? clean.charCodeAt(i + 2) : 0;
      if (isAsciiDigit(next1) || (isAsciiUpper(next1) && isAsciiDigit(next2))) {
        camelExpanded += ' ';
      }
    }
    if (ch === 0x2b /* '+' */) {
      camelExpanded += ' plus ';
    } else if (ch === 0x0111 || ch === 0x0110 /* 'đ' | 'Đ' */) {
      camelExpanded += 'd';
    } else {
      camelExpanded += clean[i]!;
    }
  }

  const decomposed = camelExpanded.normalize('NFD').toLowerCase();
  const limit = Math.min(decomposed.length, maxUnits * 2);

  // Linear scan separating non-alphanumeric runs and letter <-> digit boundaries.
  const rawTokens: string[] = [];
  let current = '';
  let prevKind = 0; // 0 = none, 1 = letter, 2 = digit

  for (let i = 0; i < limit; i += 1) {
    const code = decomposed.charCodeAt(i);
    if (code >= 0x0300 && code <= 0x036f) {
      continue;
    }
    if (code === 0x0111) {
      if (prevKind === 2 && current.length > 0) {
        pushItem(rawTokens, current);
        current = '';
      }
      current += 'd';
      prevKind = 1;
      continue;
    }
    const kind = isAsciiLower(code) ? 1 : isAsciiDigit(code) ? 2 : 0;
    if (kind === 0) {
      if (current.length > 0) {
        pushItem(rawTokens, current);
        current = '';
      }
      prevKind = 0;
      continue;
    }
    if (prevKind !== 0 && prevKind !== kind && current.length > 0) {
      pushItem(rawTokens, current);
      current = '';
    }
    current += decomposed[i]!;
    prevKind = kind;
  }
  if (current.length > 0) {
    pushItem(rawTokens, current);
  }

  // Handle lowercase glued stems before digits ("tabs" + "10" -> "tab" + "s" + "10")
  // only when originally adjacent in `decomposed`? Even simpler: check known stems
  // followed by a numeric token ("tabs" before "10" -> "tab", "s").
  const finalTokens: string[] = [];
  for (let i = 0; i < rawTokens.length; i += 1) {
    const tok = rawTokens[i]!;
    const nextTok = i + 1 < rawTokens.length ? rawTokens[i + 1]! : '';
    let splitApplied = false;
    if (nextTok && isPureAsciiDigitsToken(nextTok, 4) && tok.length >= 3) {
      for (let s = 0; s < GLUED_SERIES_STEMS.length; s += 1) {
        const [stem, seriesList] = GLUED_SERIES_STEMS[s]!;
        if (!tok.startsWith(stem) || tok.length <= stem.length) continue;
        const suffix = tok.slice(stem.length);
        for (let k = 0; k < seriesList.length; k += 1) {
          if (suffix === seriesList[k]) {
            pushItem(finalTokens, stem);
            pushItem(finalTokens, suffix);
            splitApplied = true;
            break;
          }
        }
        if (splitApplied) break;
      }
    }
    if (!splitApplied) {
      pushItem(finalTokens, tok);
    }
  }

  return finalTokens.join(' ');
}

/**
 * Generates up to `maxVariants` deduplicated query strings covering spaced and
 * concatenated alphanumeric model boundaries:
 * - "Samsung Galaxy Buds 3 Pro" <-> "Samsung Galaxy Buds3 Pro"
 * - "Samsung Galaxy Watch 8" <-> "Samsung Galaxy Watch8"
 * - "Samsung Galaxy Tab S10 FE" <-> "Samsung Galaxy TabS10 FE" <-> "Samsung Galaxy Tab S 10 FE"
 * - "Samsung Galaxy A 56" <-> "Samsung Galaxy A56"
 *
 * The sanitized original query is always placed at index 0.
 */
export function buildAlphanumericSearchVariants(
  rawQuery: unknown,
  maxVariants = 6
): string[] {
  const base = sanitizeBoundedSearchText(rawQuery, MAX_ALPHANUMERIC_SEARCH_LEN);
  if (!base) return [];
  const cap =
    typeof maxVariants === 'number' &&
    Number.isInteger(maxVariants) &&
    maxVariants >= 1
      ? Math.min(maxVariants, MAX_SEARCH_VARIANTS_CAP)
      : 6;

  const variants: string[] = [];
  const seenLower = new Set<string>();
  const addVariant = (candidate: string): void => {
    if (variants.length >= cap) return;
    const cleaned = sanitizeBoundedSearchText(
      candidate,
      MAX_ALPHANUMERIC_SEARCH_LEN
    );
    if (!cleaned) return;
    const key = cleaned.toLowerCase();
    if (seenLower.has(key)) return;
    seenLower.add(key);
    pushItem(variants, cleaned);
  };

  addVariant(base);
  if (variants.length >= cap) return variants;

  const baseTokens = splitOnSingleSpaceBounded(base);
  const expandedTokens: string[] = [];
  for (
    let i = 0;
    i < baseTokens.length && expandedTokens.length < MAX_SEARCH_TOKENS;
    i += 1
  ) {
    const parts = splitGluedModelPrefixToken(baseTokens[i]!);
    for (
      let j = 0;
      j < parts.length && expandedTokens.length < MAX_SEARCH_TOKENS;
      j += 1
    ) {
      pushItem(expandedTokens, parts[j]!);
    }
  }

  // 1. Prefix-split form ("TabS10" -> "Tab S10", "TabS10+" -> "Tab S10+").
  addVariant(expandedTokens.join(' '));

  // 2. Join short 1..2 letter series token + digits/+ ("Tab S 10" -> "Tab S10", "S 25+" -> "S25+").
  const shortSeriesJoined: string[] = [];
  for (let i = 0; i < expandedTokens.length; i += 1) {
    const cur = expandedTokens[i]!;
    const next = i + 1 < expandedTokens.length ? expandedTokens[i + 1]! : '';
    if (
      next &&
      isPureAsciiLettersToken(cur) &&
      cur.length <= 2 &&
      isPureAsciiDigitsOrPlusToken(next, 4)
    ) {
      pushItem(shortSeriesJoined, `${cur}${next}`);
      i += 1;
    } else {
      pushItem(shortSeriesJoined, cur);
    }
  }
  addVariant(shortSeriesJoined.join(' '));

  // 3. Join any pure alphabetic word + digits/+ ("Buds 3" -> "Buds3", "Watch 8" -> "Watch8").
  const allLetterDigitsJoined: string[] = [];
  for (let i = 0; i < shortSeriesJoined.length; i += 1) {
    const cur = shortSeriesJoined[i]!;
    const next =
      i + 1 < shortSeriesJoined.length ? shortSeriesJoined[i + 1]! : '';
    if (
      next &&
      isPureAsciiLettersToken(cur) &&
      isPureAsciiDigitsOrPlusToken(next, 4)
    ) {
      pushItem(allLetterDigitsJoined, `${cur}${next}`);
      i += 1;
    } else {
      pushItem(allLetterDigitsJoined, cur);
    }
  }
  addVariant(allLetterDigitsJoined.join(' '));

  // 4. Expand trailing '+' on model tokens into "Plus" ("Tab S10+" -> "Tab S10 Plus", "S25+" -> "S25 Plus").
  const plusWordExpanded: string[] = [];
  for (let i = 0; i < shortSeriesJoined.length; i += 1) {
    const cur = shortSeriesJoined[i]!;
    const split = splitAlphaPlusDigitsWithOptionalPlus(cur);
    if (split && split.hasTrailingPlus) {
      pushItem(plusWordExpanded, `${split.letters}${split.digitsOnly}`);
      pushItem(plusWordExpanded, 'Plus');
    } else if (cur.length >= 2 && isPureAsciiDigitsOrPlusToken(cur, 4)) {
      if (cur.charCodeAt(cur.length - 1) === 0x2b) {
        pushItem(plusWordExpanded, cur.slice(0, -1));
        pushItem(plusWordExpanded, 'Plus');
      } else {
        pushItem(plusWordExpanded, cur);
      }
    } else {
      pushItem(plusWordExpanded, cur);
    }
  }
  addVariant(plusWordExpanded.join(' '));

  // 5. Split multi-letter WordDigits ("Buds3" -> "Buds 3", "Watch8" -> "Watch 8"), keeping 1..2 letter codes intact.
  const multiLetterSplit: string[] = [];
  for (let i = 0; i < expandedTokens.length; i += 1) {
    const cur = expandedTokens[i]!;
    const split = splitAlphaPlusDigitsWithOptionalPlus(cur);
    if (split && split.letters.length >= 3) {
      pushItem(multiLetterSplit, split.letters);
      pushItem(multiLetterSplit, split.digitsWithPlus);
    } else {
      pushItem(multiLetterSplit, cur);
    }
  }
  addVariant(multiLetterSplit.join(' '));

  // 6. Split all AlphaDigits including 1..2 letter series codes ("A56" -> "A 56", "S10" -> "S 10", "S25+" -> "S 25+").
  const allAlphaDigitSplit: string[] = [];
  for (let i = 0; i < expandedTokens.length; i += 1) {
    const cur = expandedTokens[i]!;
    const split = splitAlphaPlusDigitsWithOptionalPlus(cur);
    if (split) {
      pushItem(allAlphaDigitSplit, split.letters);
      pushItem(allAlphaDigitSplit, split.digitsWithPlus);
    } else {
      pushItem(allAlphaDigitSplit, cur);
    }
  }
  addVariant(allAlphaDigitSplit.join(' '));

  // 7. Join prefix word + 1..2 letter series-digit code ("Tab S10" -> "TabS10", "Tab S10+" -> "TabS10+").
  const prefixSeriesGlued: string[] = [];
  for (let i = 0; i < shortSeriesJoined.length; i += 1) {
    const cur = shortSeriesJoined[i]!;
    const next =
      i + 1 < shortSeriesJoined.length ? shortSeriesJoined[i + 1]! : '';
    const nextSplit = next ? splitAlphaPlusDigitsWithOptionalPlus(next) : null;
    if (
      nextSplit &&
      nextSplit.letters.length <= 2 &&
      isPureAsciiLettersToken(cur) &&
      cur.length >= 2
    ) {
      pushItem(prefixSeriesGlued, `${cur}${next}`);
      i += 1;
    } else {
      pushItem(prefixSeriesGlued, cur);
    }
  }
  addVariant(prefixSeriesGlued.join(' '));

  return variants;
}

function buildSearchMatchUnits(normalizedQuery: string): string[] {
  const tokens = splitOnSingleSpaceBounded(normalizedQuery);
  const units: string[] = [];
  for (let i = 0; i < tokens.length; i += 1) {
    const cur = tokens[i]!;
    const next = i + 1 < tokens.length ? tokens[i + 1]! : '';

    // Keep [word, number] atomic ("watch 8", "buds 3", "a 56", "s 10") so
    // "Watch 8" never matches "Watch6 8GB".
    if (
      next &&
      isPureAsciiLettersToken(cur) &&
      isPureAsciiDigitsToken(next, 4)
    ) {
      // Unless `next` is actually attached to a unit token after it ("watch 44 mm"):
      const afterNext = i + 2 < tokens.length ? tokens[i + 2]! : '';
      if (!afterNext || !DIMENSION_UNITS.has(afterNext)) {
        pushItem(units, `${cur} ${next}`);
        i += 1;
        continue;
      }
    }

    // Keep [number, unit] atomic ("44 mm", "128 gb", "5 g").
    if (next && isPureAsciiDigitsToken(cur, 6) && DIMENSION_UNITS.has(next)) {
      pushItem(units, `${cur} ${next}`);
      i += 1;
      continue;
    }

    pushItem(units, cur);
  }
  return units;
}

/**
 * Linear-time in-memory keyword matcher across product fields. Matches
 * alphanumeric boundary variants and multi-token queries with strict token
 * boundaries ("Apple Watch SE" never prefix-matches "Apple Watch Series 11",
 * "Pro" never prefix-matches "Processor", and "Watch 8" never matches "Watch6 8GB").
 */
export function matchesAlphanumericSearchQuery(
  rawQuery: unknown,
  fields: readonly unknown[]
): boolean {
  const cleanQuery = sanitizeBoundedSearchText(
    rawQuery,
    MAX_ALPHANUMERIC_SEARCH_LEN
  );
  if (!cleanQuery) return true;
  if (!safeIsArray(fields)) return false;

  const combinedParts: string[] = [];
  const maxFields = Math.min(safeArrayLength(fields), 16);
  for (let i = 0; i < maxFields; i += 1) {
    let entry: unknown;
    try {
      if (!Object.hasOwn(fields, i)) continue;
      entry = fields[i];
    } catch {
      continue;
    }
    if (typeof entry === 'string' && entry.length > 0) {
      pushItem(
        combinedParts,
        sanitizeBoundedSearchText(entry, MAX_ALPHANUMERIC_HAYSTACK_LEN)
      );
    }
  }
  if (combinedParts.length === 0) return false;

  const combinedRawLower = combinedParts.join(' ').toLowerCase();

  const normalizedQuery = normalizeAlphanumericSearchText(
    cleanQuery,
    MAX_ALPHANUMERIC_SEARCH_LEN
  );
  if (!normalizedQuery) {
    return combinedRawLower.includes(cleanQuery.toLowerCase());
  }

  const normalizedHaystack = normalizeAlphanumericSearchText(
    combinedRawLower,
    MAX_ALPHANUMERIC_HAYSTACK_LEN
  );
  if (!normalizedHaystack) return false;

  const paddedHaystack = ` ${normalizedHaystack} `;
  if (paddedHaystack.includes(` ${normalizedQuery} `)) {
    return true;
  }

  const units = buildSearchMatchUnits(normalizedQuery);
  if (units.length === 0) return false;

  for (let i = 0; i < units.length; i += 1) {
    if (!paddedHaystack.includes(` ${units[i]!} `)) {
      return false;
    }
  }
  return true;
}

/**
 * Extracts explicit millimeter case-size tokens (e.g. "44mm" or "44 mm" in
 * "Samsung Galaxy Watch 8 44mm" or "Samsung Galaxy Watch 8 44mm GPS") so
 * catalog search can resolve parent smartwatch clusters whose case size lives
 * on offer listings while strictly verifying the requested size and
 * connectivity tier against offer titles.
 */
export function extractMillimeterCaseSizeFallback(rawQuery: unknown): {
  baseQuery: string;
  requiredMmSizes: string[];
} | null {
  const clean = sanitizeBoundedSearchText(
    rawQuery,
    MAX_ALPHANUMERIC_SEARCH_LEN
  );
  if (!clean) return null;

  const tokens = splitOnSingleSpaceBounded(clean);
  const keptTokens: string[] = [];
  const requiredMmSizes: string[] = [];
  const seenSizes = new Set<string>();

  for (let i = 0; i < tokens.length; i += 1) {
    const cur = tokens[i]!;
    const lower = cur.toLowerCase();

    // Case 1: glued "<digits>mm" (e.g. "44mm", "42mm").
    if (
      lower.length >= 4 &&
      lower.length <= 5 &&
      lower.endsWith('mm') &&
      isPureAsciiDigitsToken(lower.slice(0, -2), 3)
    ) {
      const size = lower.slice(0, -2);
      if (!seenSizes.has(size)) {
        seenSizes.add(size);
        pushItem(requiredMmSizes, size);
      }
      continue;
    }

    // Case 2: spaced "<digits> mm" (e.g. "44 mm").
    const next = i + 1 < tokens.length ? tokens[i + 1]!.toLowerCase() : '';
    if (
      next === 'mm' &&
      isPureAsciiDigitsToken(lower, 3) &&
      lower.length >= 2
    ) {
      if (!seenSizes.has(lower)) {
        seenSizes.add(lower);
        pushItem(requiredMmSizes, lower);
      }
      i += 1;
      continue;
    }

    pushItem(keptTokens, cur);
  }

  if (requiredMmSizes.length === 0 || keptTokens.length === 0) {
    return null;
  }

  // Strip default non-cellular watch connectivity tokens ("GPS", "Bluetooth")
  // from `baseQuery` so parent clusters like "Samsung Galaxy Watch8" remain
  // discoverable while `fullQuery` retains full tier/connectivity checks.
  const strippedTokens: string[] = [];
  for (let i = 0; i < keptTokens.length; i += 1) {
    const tok = keptTokens[i]!;
    if (!DEFAULT_WATCH_CONNECTIVITY_TOKENS.has(tok.toLowerCase())) {
      pushItem(strippedTokens, tok);
    }
  }
  const effectiveBaseTokens =
    strippedTokens.length > 0 ? strippedTokens : keptTokens;
  const baseQuery = effectiveBaseTokens.join(' ').trim();
  if (baseQuery.length < 2) return null;

  return { baseQuery, requiredMmSizes };
}

function extractMillimeterValuesFromNormalized(
  normalizedText: string
): Set<string> {
  const found = new Set<string>();
  if (!normalizedText) return found;
  const tokens = splitOnSingleSpaceBounded(normalizedText, 128);
  for (let i = 0; i + 1 < tokens.length; i += 1) {
    const cur = tokens[i]!;
    const next = tokens[i + 1]!;
    if (
      next === 'mm' &&
      cur.length >= 2 &&
      cur.length <= 3 &&
      isPureAsciiDigitsToken(cur, 3)
    ) {
      found.add(cur);
    }
  }
  return found;
}

function collectStrictModelSuffixes(normalizedText: string): Set<string> {
  const found = new Set<string>();
  if (!normalizedText) return found;
  const tokens = splitOnSingleSpaceBounded(normalizedText, 128);
  for (let i = 0; i < tokens.length; i += 1) {
    const cur = tokens[i]!;
    if (STRICT_MODEL_SUFFIX_TOKENS.has(cur)) {
      found.add(cur);
    }
    // Check "4 g" / "5 g" network designations.
    if (
      (cur === '4' || cur === '5') &&
      i + 1 < tokens.length &&
      tokens[i + 1] === 'g'
    ) {
      found.add(`${cur}g`);
    }
  }
  return found;
}

function hasEqualTokenSet(
  a: ReadonlySet<string>,
  b: ReadonlySet<string>
): boolean {
  if (a.size !== b.size) return false;
  for (const item of a) {
    if (!b.has(item)) return false;
  }
  return true;
}

function readSafeRequiredMmSizes(rawSizes: readonly string[]): string[] {
  if (!safeIsArray(rawSizes)) return [];
  const out: string[] = [];
  const max = Math.min(safeArrayLength(rawSizes), 8);
  for (let i = 0; i < max; i += 1) {
    try {
      if (!Object.hasOwn(rawSizes, i)) continue;
      const item = rawSizes[i];
      if (typeof item === 'string' && isPureAsciiDigitsToken(item, 3)) {
        pushItem(out, item);
      }
    } catch {
      continue;
    }
  }
  return out;
}

function offerTitleMatchesRequestedMmVariant(
  offer: unknown,
  requiredMmSizes: readonly string[],
  requiredSet: ReadonlySet<string>,
  querySuffixes: ReadonlySet<string>,
  requireExplicitMmInOfferTitle: boolean
): boolean {
  const title = readOwnString(offer, 'title');
  if (!title) return !requireExplicitMmInOfferTitle;
  const normTitle = normalizeAlphanumericSearchText(
    title,
    MAX_ALPHANUMERIC_HAYSTACK_LEN
  );
  if (!normTitle) return !requireExplicitMmInOfferTitle;

  const paddedTitle = ` ${normTitle} `;
  for (let a = 0; a < OFFER_ACCESSORY_GUARD_PHRASES.length; a += 1) {
    if (paddedTitle.includes(` ${OFFER_ACCESSORY_GUARD_PHRASES[a]!} `)) {
      return false;
    }
  }

  const offerMmSizes = extractMillimeterValuesFromNormalized(normTitle);
  for (const mm of offerMmSizes) {
    if (!requiredSet.has(mm)) {
      return false;
    }
  }
  if (requireExplicitMmInOfferTitle) {
    if (offerMmSizes.size === 0) return false;
    for (let i = 0; i < requiredMmSizes.length; i += 1) {
      if (!offerMmSizes.has(requiredMmSizes[i]!)) {
        return false;
      }
    }
  }

  const offerSuffixes = collectStrictModelSuffixes(normTitle);
  for (const suffix of offerSuffixes) {
    if (!querySuffixes.has(suffix)) {
      return false;
    }
  }

  return true;
}

/**
 * Verifies that a candidate retrieved via millimeter-stripped base-model fallback
 * genuinely represents the requested case-size variant without any conflicting
 * model tier, connectivity tier, or case dimension, and scopes mixed-size parent
 * cluster offers down to only those matching the requested millimeter variant so
 * cheaper sibling sizes (e.g. 40mm vs 44mm) or unrequested cellular tiers (LTE)
 * never contaminate `verified_min_price_vnd` or `in_stock_offer_count`.
 */
export function filterOffersForMillimeterFallback<T>(params: {
  fullQuery: string;
  baseQuery: string;
  requiredMmSizes: readonly string[];
  product: unknown;
  offers: readonly T[];
  plausibleOffers?: readonly T[];
}): { matches: boolean; scopedOffers: T[] } {
  const safeRequiredSizes = readSafeRequiredMmSizes(params.requiredMmSizes);
  if (!isPlainObject(params.product) || safeRequiredSizes.length === 0) {
    return { matches: false, scopedOffers: [] };
  }

  const normalizedFullQuery = normalizeAlphanumericSearchText(
    params.fullQuery,
    MAX_ALPHANUMERIC_SEARCH_LEN
  );
  const normalizedBaseQuery = normalizeAlphanumericSearchText(
    params.baseQuery,
    MAX_ALPHANUMERIC_SEARCH_LEN
  );
  if (!normalizedBaseQuery) {
    return { matches: false, scopedOffers: [] };
  }

  const productIdentityNorm = normalizeAlphanumericSearchText(
    [
      readOwnString(params.product, 'brand'),
      readOwnString(params.product, 'name'),
      readOwnString(params.product, 'model'),
      readOwnString(params.product, 'variant_name'),
      readOwnString(params.product, 'slug'),
    ].join(' '),
    MAX_ALPHANUMERIC_HAYSTACK_LEN
  );
  if (!productIdentityNorm) {
    return { matches: false, scopedOffers: [] };
  }

  // 1. Base model query must match the candidate product identity.
  if (
    !matchesAlphanumericSearchQuery(params.baseQuery, [
      readOwnString(params.product, 'brand'),
      readOwnString(params.product, 'name'),
      readOwnString(params.product, 'model'),
      readOwnString(params.product, 'model_key'),
      readOwnString(params.product, 'variant_name'),
    ])
  ) {
    return { matches: false, scopedOffers: [] };
  }

  // 2. Strict model/tier suffix equality between full query and product identity
  // (rejects "Ultra", "Classic", "Active", "Titanium", "SE", "FE", "Pro", "LTE", "eSIM", "4G", "5G", "Cellular" mismatches).
  const querySuffixes = collectStrictModelSuffixes(normalizedFullQuery);
  const productSuffixes = collectStrictModelSuffixes(productIdentityNorm);
  if (!hasEqualTokenSet(querySuffixes, productSuffixes)) {
    return { matches: false, scopedOffers: [] };
  }

  // 3. Product identity must never carry a conflicting millimeter size
  // (e.g. rejects "Apple Watch Series 11 46mm" when "42mm" was queried).
  const requiredSet = new Set<string>(safeRequiredSizes);
  const productMmSizes =
    extractMillimeterValuesFromNormalized(productIdentityNorm);
  for (const mm of productMmSizes) {
    if (!requiredSet.has(mm)) {
      return { matches: false, scopedOffers: [] };
    }
  }
  const productHasAllMm = safeRequiredSizes.every((mm) =>
    productMmSizes.has(mm)
  );

  const verificationPool = params.plausibleOffers ?? params.offers;
  if (!productHasAllMm) {
    if (!safeIsArray(verificationPool)) {
      return { matches: false, scopedOffers: [] };
    }
    const maxCheck = Math.min(safeArrayLength(verificationPool), 128);
    let hasPlausibleMatchingOffer = false;
    for (let i = 0; i < maxCheck; i += 1) {
      let offer: unknown;
      try {
        if (!Object.hasOwn(verificationPool, i)) continue;
        offer = verificationPool[i];
      } catch {
        continue;
      }
      if (
        offerTitleMatchesRequestedMmVariant(
          offer,
          safeRequiredSizes,
          requiredSet,
          querySuffixes,
          true
        )
      ) {
        hasPlausibleMatchingOffer = true;
        break;
      }
    }
    if (!hasPlausibleMatchingOffer) {
      return { matches: false, scopedOffers: [] };
    }
  }

  const scopedOffers: T[] = [];
  if (safeIsArray(params.offers)) {
    const maxOffers = Math.min(safeArrayLength(params.offers), 256);
    for (let i = 0; i < maxOffers; i += 1) {
      let offer: T;
      try {
        if (!Object.hasOwn(params.offers, i)) continue;
        offer = params.offers[i]!;
      } catch {
        continue;
      }
      if (
        offerTitleMatchesRequestedMmVariant(
          offer,
          safeRequiredSizes,
          requiredSet,
          querySuffixes,
          !productHasAllMm
        )
      ) {
        pushItem(scopedOffers, offer);
      }
    }
  }

  return { matches: true, scopedOffers };
}

/**
 * Boolean predicate wrapper around `filterOffersForMillimeterFallback` verifying
 * whether a candidate product and its plausible in-stock offers satisfy a
 * millimeter case-size query.
 */
export function candidateMatchesMillimeterFallback(params: {
  fullQuery: string;
  baseQuery: string;
  requiredMmSizes: readonly string[];
  product: unknown;
  plausibleOffers: readonly unknown[];
}): boolean {
  return filterOffersForMillimeterFallback({
    fullQuery: params.fullQuery,
    baseQuery: params.baseQuery,
    requiredMmSizes: params.requiredMmSizes,
    product: params.product,
    offers: params.plausibleOffers,
    plausibleOffers: params.plausibleOffers,
  }).matches;
}
