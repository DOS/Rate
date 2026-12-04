import { splitModelKey } from '@repo/shared-data';
import { extractTvScreenSizeFromModelCode } from './product-normalizer.js';

export interface FuzzyIdentityConflict {
  kind: 'screen_size' | 'model_code';
  candidateValue: string;
  matchValue: string;
}

const MAX_INPUT_LENGTH = 2000;
const MIN_SCREEN_SIZE_INCH = 10;
const MAX_SCREEN_SIZE_INCH = 120;
const SCREEN_SIZE_EPSILON = 0.5;

const EXPLICIT_INCH_RE =
  /(?<![a-z0-9.])(\d{2,3}(?:\.\d)?)(?:-|\s{0,2})(?:inches|inch|["″]|'')(?![a-z0-9])/i;

const REGION_SLASH_CODES = new Set([
  'vn/a',
  'll/a',
  'za/a',
  'zp/a',
  'ch/a',
  'hk/a',
  'kh/a',
  'j/a',
  'th/a',
  'sg/a',
  'my/a',
  'id/a',
  'ph/a',
  'kr/a',
  'b/a',
  'hn/a',
]);

const HYPHEN_MARKETING_RE =
  /^(?:wi-?fi-?\d+[a-z]?|[24568]k-?(?:uhd|qhd|fhd|tv)?|hdr-?\d+[a-z]?|\d+-in-\d+|usb-?c|type-?c)$/;

const SKU_PREFIX_RE = /^(?:[a-z]{1,3}|[24]t)$/;

const NON_MODEL_CODE_PATTERNS: ReadonlyArray<RegExp> = [
  /^\d+(?:gb|tb|mb|kb|ram|rom)$/,
  /^(?:[2-6]g|wifi\d+[a-z]?|bt\d+(?:\.\d+)?|usb\d+[a-z]?|hdmi\d+(?:\.\d+)?|dp\d+(?:\.\d+)?|pcie\d+|ddr\d+[a-z]?|lpddr\d+[a-z]?|ufs\d+(?:\.\d+)?|sata\d+|nvme\d+|cat\d+[a-z]?|ip\d{2}[a-z]?)$/,
  /^(?:[24568]k|hdr\d+[a-z]?|1080p|720p|1440p|2160p|4320p|[23]d)$/,
  /^\d+(?:\.\d+)?(?:hz|khz|mhz|ghz|w|kw|wh|mah|ah|v|kv|a|ma|mm|cm|m|ml|l|kg|g|mg|btu|hp|rpm|db|nits|lm|ms|fps|mp|px|ppi|nm|in|inch|inches|ft|lb|oz|cc|bar|psi|pa|kpa|m2|m3)$/,
  /^\d+(?:st|nd|rd|th|pcs|pack|set|in\d+|x\d+)$/,
  /^x\d+$/,
  /^(?:20\d{2}|19\d{2})[a-z]?$/,
];

function isAsciiLetter(ch: string): boolean {
  const code = ch.charCodeAt(0);
  return code >= 97 && code <= 122;
}

function isAsciiDigit(ch: string): boolean {
  const code = ch.charCodeAt(0);
  return code >= 48 && code <= 57;
}

function isAsciiAlnum(ch: string): boolean {
  return isAsciiLetter(ch) || isAsciiDigit(ch);
}

/** Linear-time trim of leading/trailing non-ASCII-alphanumeric punctuation. */
function trimToAsciiAlnum(raw: string): string {
  let start = 0;
  let end = raw.length;
  while (start < end && !isAsciiAlnum(raw[start]!)) {
    start += 1;
  }
  while (end > start && !isAsciiAlnum(raw[end - 1]!)) {
    end -= 1;
  }
  return raw.slice(start, end);
}

function hasLetterAndDigit(token: string): boolean {
  let hasLetter = false;
  let hasDigit = false;
  for (let i = 0; i < token.length; i += 1) {
    const ch = token[i]!;
    if (isAsciiLetter(ch)) hasLetter = true;
    else if (isAsciiDigit(ch)) hasDigit = true;
    if (hasLetter && hasDigit) return true;
  }
  return false;
}

function isPlausibleModelCodeToken(token: string): boolean {
  if (!token || !hasLetterAndDigit(token)) return false;
  for (const excluded of NON_MODEL_CODE_PATTERNS) {
    if (excluded.test(token)) return false;
  }
  if (token.length >= 4) return true;
  return /^[a-z]\d{2}$/.test(token) || /^[a-z]{2}\d$/.test(token);
}

function pushTokenIfModelCode(token: string, out: string[], seen: Set<string>): void {
  if (!isPlausibleModelCodeToken(token) || seen.has(token)) return;
  seen.add(token);
  out.push(token);
}

function processCleanSegment(segment: string, out: string[], seen: Set<string>): void {
  if (!segment) return;
  if (!segment.includes('-')) {
    pushTokenIfModelCode(segment, out, seen);
    return;
  }
  if (HYPHEN_MARKETING_RE.test(segment)) return;

  const parts = segment.split('-').filter(Boolean);
  if (parts.length < 2) {
    pushTokenIfModelCode(parts[0] ?? '', out, seen);
    return;
  }

  // Strip a trailing single-letter color/variant suffix (e.g. "fp-j30e-a" -> "fp-j30e")
  // when the prefix before it already carries an alphanumeric model stem.
  const effectiveParts = [...parts];
  const last = effectiveParts[effectiveParts.length - 1]!;
  if (effectiveParts.length >= 2 && last.length === 1 && isAsciiLetter(last)) {
    const withoutLast = effectiveParts.slice(0, -1).join('');
    if (withoutLast.length >= 4 && hasLetterAndDigit(withoutLast)) {
      effectiveParts.pop();
    }
  }

  // Collapse classic SKU codes such as "fp-j30e", "kd-55x80l", "wh-1000xm5", "sm-s938b",
  // "nr-tv301bpkv", "2t-c32bd1x" while keeping brand-series-model tokens split cleanly.
  if (
    effectiveParts.length === 2 &&
    SKU_PREFIX_RE.test(effectiveParts[0]!) &&
    hasLetterAndDigit(effectiveParts[1]!)
  ) {
    pushTokenIfModelCode(`${effectiveParts[0]}${effectiveParts[1]}`, out, seen);
    return;
  }

  for (const part of effectiveParts) {
    pushTokenIfModelCode(part, out, seen);
  }
}

/**
 * Extracts normalized alphanumeric model-code tokens from a product title or model string.
 * Excludes storage capacities, connectivity tags, display resolutions, physical units, and years.
 */
export function extractModelCodeTokens(text: string): string[] {
  if (!text) return [];
  const normalized = text.slice(0, MAX_INPUT_LENGTH).normalize('NFC').toLowerCase();
  const rawTokens = normalized.split(/[\s,()[\]{};:+|]+/);
  const out: string[] = [];
  const seen = new Set<string>();

  for (const raw of rawTokens) {
    const clean = trimToAsciiAlnum(raw);
    if (!clean) continue;
    if (clean.includes('/')) {
      if (REGION_SLASH_CODES.has(clean)) continue;
      for (const slashPart of clean.split('/')) {
        const sub = trimToAsciiAlnum(slashPart);
        processCleanSegment(sub, out, seen);
      }
      continue;
    }
    processCleanSegment(clean, out, seen);
  }

  return out;
}

/**
 * Extracts display diagonal size in inches from either a TV model code (`UA55M8XHA` -> 55)
 * or an explicit inch annotation (`13 inch`, `15.6"`, `27''`, `55-inch`).
 */
export function extractExplicitScreenSizeInches(text: string): number | null {
  if (!text) return null;
  const bounded = text.slice(0, MAX_INPUT_LENGTH).normalize('NFC');
  const tvModelInches = extractTvScreenSizeFromModelCode(bounded);
  if (tvModelInches !== null && Number.isFinite(tvModelInches)) {
    return tvModelInches;
  }
  const m = bounded.match(EXPLICIT_INCH_RE);
  if (!m?.[1]) return null;
  const parsed = Number.parseFloat(m[1]);
  if (!Number.isFinite(parsed) || parsed < MIN_SCREEN_SIZE_INCH || parsed > MAX_SCREEN_SIZE_INCH) {
    return null;
  }
  return parsed;
}

function keyModelSegment(key?: string | null): string {
  if (!key) return '';
  const parsed = splitModelKey(key);
  const base = parsed ? parsed.itemKey : key;
  const colonIdx = base.indexOf(':');
  if (colonIdx === -1) return base;
  const afterBrand = base.slice(colonIdx + 1);
  const secondColon = afterBrand.indexOf(':');
  return secondColon === -1 ? afterBrand : afterBrand.slice(0, secondColon);
}

function areModelCodesCompatible(a: string, b: string): boolean {
  if (a === b) return true;
  const [short, long] = a.length <= b.length ? [a, b] : [b, a];
  // Regional letter-only suffix extension (e.g. UA55M8XHA vs UA55M8XHAXXV, 55QNED80 vs 55QNED80TSA).
  // Require 2..4 trailing letters so distinct 1-letter suffixes (U2724D vs U2724DE) are rejected.
  if (short.length >= 6 && long.startsWith(short)) {
    const suffix = long.slice(short.length);
    if (/^[a-z]{2,4}$/.test(suffix)) return true;
  }
  return false;
}

function alphaSkeleton(code: string): string {
  let out = '';
  let inDigits = false;
  for (let i = 0; i < code.length; i += 1) {
    const ch = code[i]!;
    if (isAsciiDigit(ch)) {
      if (!inDigits) {
        out += '#';
        inDigits = true;
      }
    } else {
      inDigits = false;
      out += ch;
    }
  }
  return out;
}

function digitRuns(code: string): string {
  const runs: string[] = [];
  let cur = '';
  for (let i = 0; i < code.length; i += 1) {
    const ch = code[i]!;
    if (isAsciiDigit(ch)) {
      cur += ch;
    } else if (cur) {
      runs.push(cur);
      cur = '';
    }
  }
  if (cur) runs.push(cur);
  return runs.join(',');
}

function collectCandidateScreenSize(title: string, model?: string | null): number | null {
  const fromTitle = extractExplicitScreenSizeInches(title);
  if (fromTitle !== null) return fromTitle;
  return model ? extractExplicitScreenSizeInches(model) : null;
}

function collectMatchScreenSize(name?: string | null, key?: string | null): number | null {
  const fromName = name ? extractExplicitScreenSizeInches(name) : null;
  if (fromName !== null) return fromName;
  const seg = keyModelSegment(key);
  if (!seg) return null;
  // Pass uppercase/space-friendly form so TV_MODEL_CODE_PATTERNS matches hyphenated keys cleanly.
  return extractExplicitScreenSizeInches(seg.replaceAll('-', ' '));
}

function collectCandidateModelCodes(title: string, model?: string | null): string[] {
  const codes = extractModelCodeTokens(title);
  if (!model) return codes;
  const seen = new Set(codes);
  for (const tok of extractModelCodeTokens(model)) {
    if (!seen.has(tok)) {
      seen.add(tok);
      codes.push(tok);
    }
  }
  return codes;
}

function collectMatchModelCodes(name?: string | null, key?: string | null): string[] {
  const fromName = name ? extractModelCodeTokens(name) : [];
  if (fromName.length > 0) return fromName;
  const seg = keyModelSegment(key);
  if (!seg) return [];
  // Fallback when matched row has a short/generic name (or test stub) and model lives in the key.
  return extractModelCodeTokens(seg);
}

/**
 * Detects whether a Tier 2 fuzzy match candidate provably conflicts on screen size or model code.
 * Returns `null` when either side lacks enough identity tokens or when all tokens are compatible.
 */
export function detectFuzzyIdentityConflict(
  candidate: { title: string; model?: string | null },
  match: { name?: string | null; key?: string | null }
): FuzzyIdentityConflict | null {
  const sizeA = collectCandidateScreenSize(candidate.title, candidate.model);
  const sizeB = collectMatchScreenSize(match.name, match.key);
  if (sizeA !== null && sizeB !== null && Math.abs(sizeA - sizeB) >= SCREEN_SIZE_EPSILON) {
    return {
      kind: 'screen_size',
      candidateValue: `${sizeA}inch`,
      matchValue: `${sizeB}inch`,
    };
  }

  const codesA = collectCandidateModelCodes(candidate.title, candidate.model);
  const codesB = collectMatchModelCodes(match.name, match.key);
  if (codesA.length === 0 || codesB.length === 0) return null;

  let anyCompatible = false;
  for (const a of codesA) {
    for (const b of codesB) {
      if (areModelCodesCompatible(a, b)) {
        anyCompatible = true;
        break;
      }
    }
    if (anyCompatible) break;
  }
  if (!anyCompatible) {
    return {
      kind: 'model_code',
      candidateValue: codesA[0]!,
      matchValue: codesB[0]!,
    };
  }

  const unmatchedA = codesA.filter(a => !codesB.some(b => areModelCodesCompatible(a, b)));
  const unmatchedB = codesB.filter(b => !codesA.some(a => areModelCodesCompatible(a, b)));
  if (unmatchedA.length > 0 && unmatchedB.length > 0) {
    for (const a of unmatchedA) {
      const skelA = alphaSkeleton(a);
      const digitsA = digitRuns(a);
      for (const b of unmatchedB) {
        if (skelA === alphaSkeleton(b) && digitsA !== digitRuns(b)) {
          return {
            kind: 'model_code',
            candidateValue: a,
            matchValue: b,
          };
        }
      }
    }
  }

  return null;
}
