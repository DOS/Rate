/**
 * Pure, deterministic GS1 Digital Link URI parser and URL privacy sanitizer
 * for `/inspect` Product Origin Verification (Phase 1.5, DOS/Rate#4332).
 *
 * Security & privacy invariants:
 * - Zero network calls, zero DOM/Node dependencies, zero side effects.
 * - On GS1-anchored URLs, AI `21` / `ser` (serial number) and explicit
 *   serial/IMEI parameters or fragments are NEVER exposed unmasked in results,
 *   NEVER written into `maskedUrl` or `safeHandoffUrl`, and NEVER eligible for
 *   `localStorage` persistence.
 * - On non-GS1 ordinary URLs (e.g. `/2026/12/21/slug`, `?story_fbid=123...`,
 *   `?sig=...`), DOSafe handoff preserves the exact URL unchanged unless
 *   explicit serial/IMEI keys (`serial*`, `imei*`, `meid`) or credentials are
 *   present, preventing false-clean phishing verdicts.
 * - Iterative percent-decoding (bounded) prevents `%2532%2531` / `%73erial`
 *   encoding bypasses.
 * - Anti-misleading invariant: GTIN prefix decoding ALWAYS sets
 *   `isManufacturingOriginGuaranteed: false`.
 */

import {
  isSensitiveSerialOrImei,
  lookupGs1Prefix,
  sanitizeOriginInput,
  type Gs1PrefixInfo,
} from './origin-code-verify';

const PURE_DIGITS_RE = /^[0-9]+$/;
const HTTP_SCHEME_RE = /^https?:\/\//i;
const GS1_NUMERIC_AI_RE = /^[0-9]{2,4}$/;
const EXPLICIT_IMEI_LABEL_RE = /^(?:IMEISV|IMEI)\s*[:#-]?\s*[0-9\s-]{15,24}$/i;
const MAX_LOT_LENGTH = 64;
export const MAX_GS1_PATH_SEGMENTS = 64;
export const MAX_GS1_QUERY_ENTRIES = 128;
const MAX_DECODE_PASSES = 3;

const EXPLICIT_SERIAL_IMEI_KEYS = new Set([
  'serial',
  'serialno',
  'serialnum',
  'serialnumber',
  'imei',
  'imeisv',
  'meid',
]);

export type Gs1GtinFormat = 'ean8' | 'upca' | 'ean13' | 'gtin14';

export interface Gs1DigitalLinkGtin {
  readonly rawValue: string;
  readonly gtin14: string;
  readonly format: Gs1GtinFormat;
  readonly normalizedCode: string;
  readonly formattedCode: string;
  readonly validChecksum: boolean;
  readonly actualCheckDigit: number;
  readonly expectedCheckDigit: number;
  readonly gs1Prefix: Gs1PrefixInfo | null;
  readonly isManufacturingOriginGuaranteed: false;
  readonly catalogSearchToken: string;
}

export interface Gs1DateInfo {
  readonly raw: string;
  readonly valid: boolean;
  readonly year: number | null;
  readonly month: number | null;
  readonly day: number | null;
  readonly effectiveDay: number | null;
  readonly isoDate: string | null;
  readonly monthOnly: boolean;
}

export type Gs1ExpiryStatus = 'valid' | 'expired' | 'invalid';

export interface Gs1DigitalLinkResult {
  readonly hostname: string;
  readonly gtin: Gs1DigitalLinkGtin;
  readonly lot: string | null;
  readonly productionDate: Gs1DateInfo | null;
  readonly expiryDate: Gs1DateInfo | null;
  readonly expiryStatus: Gs1ExpiryStatus | null;
  readonly hasSerial: boolean;
  readonly maskedSerial: string | null;
  /** Safe URL preview with credentials stripped and sensitive serial/IMEI masked. */
  readonly maskedUrl: string;
  /** Safe URL for /inspect & DOSafe handoff with credentials and sensitive serial/IMEI stripped. */
  readonly safeHandoffUrl: string;
}

export interface SanitizedOriginQrUrl {
  readonly maskedUrl: string;
  readonly safeHandoffUrl: string;
  readonly hasSerial: boolean;
  readonly hasSensitiveData: boolean;
}

const KNOWN_ALPHA_AIS: Readonly<Record<string, string>> = {
  gtin: '01',
  lot: '10',
  ser: '21',
  cpv: '22',
};

/**
 * Decodes percent-encoded strings iteratively (up to 3 passes) so double- or
 * triple-encoded keys/values like `%2532%2531` cannot bypass privacy guards.
 */
export function safeDecodeIterative(raw: string): string {
  let current = raw;
  for (let pass = 0; pass < MAX_DECODE_PASSES; pass += 1) {
    let decoded: string;
    try {
      decoded = decodeURIComponent(current);
    } catch {
      break;
    }
    if (decoded === current) break;
    current = decoded;
  }
  return current;
}

function normalizeCompactKey(rawKey: string): string {
  return sanitizeOriginInput(safeDecodeIterative(rawKey))
    .toLowerCase()
    .replace(/[\s_-]+/g, '');
}

function normalizeAiKey(rawKey: string): string | null {
  const decoded = sanitizeOriginInput(safeDecodeIterative(rawKey));
  if (!decoded) return null;
  if (GS1_NUMERIC_AI_RE.test(decoded)) return decoded;
  const lower = decoded.toLowerCase();
  return Object.hasOwn(KNOWN_ALPHA_AIS, lower) ? KNOWN_ALPHA_AIS[lower]! : null;
}

function isExplicitSerialOrImeiKey(rawKey: string): boolean {
  const compact = normalizeCompactKey(rawKey);
  return compact.length > 0 && EXPLICIT_SERIAL_IMEI_KEYS.has(compact);
}

function isExplicitlyLabeledImei(rawValue: string): boolean {
  const decoded = sanitizeOriginInput(safeDecodeIterative(rawValue));
  return (
    EXPLICIT_IMEI_LABEL_RE.test(decoded) && isSensitiveSerialOrImei(decoded)
  );
}

function isValidGtinLength(digits: string): boolean {
  const len = digits.length;
  return (
    PURE_DIGITS_RE.test(digits) &&
    (len === 8 || len === 12 || len === 13 || len === 14)
  );
}

const YEAR_SEGMENT_RE = /^(?:19|20)[0-9]{2}$/;
const PUBLIC_GS1_PATH_AIS = new Set(['01', '10', '11', '17']);

function isLikelyGs1AnchorValue(
  rawVal: string,
  keyIsExplicitGtin: boolean,
  hasAdjacentGs1Ai: boolean
): boolean {
  if (!rawVal) return false;
  if (isValidGtinLength(rawVal)) return true;
  if (keyIsExplicitGtin) return true;
  // Keep malformed non-numeric GTIN values (e.g. `/01/badgtin/21/SN998877`)
  // when accompanied by another GS1 AI, while rejecting short numeric date/day
  // segments such as `/2026/01/21/article-slug`.
  return hasAdjacentGs1Ai && !PURE_DIGITS_RE.test(rawVal) && rawVal.length >= 4;
}

function isGs1PathAnchorAt(
  segments: readonly string[],
  index: number
): boolean {
  if (index + 1 >= segments.length) return false;
  const rawKey = segments[index]!;
  if (normalizeAiKey(rawKey) !== '01') return false;
  const decodedKey = sanitizeOriginInput(safeDecodeIterative(rawKey))
    .trim()
    .toLowerCase();
  const keyIsExplicitGtin = decodedKey === 'gtin';
  const nextVal = sanitizeOriginInput(
    safeDecodeIterative(segments[index + 1]!)
  );
  if (!nextVal) return false;

  if (keyIsExplicitGtin) return true;

  // 12-, 13-, or 14-digit pure numeric GTINs cannot collide with DD or
  // YYYYMMDD date segments, so keep them anchored even under `/YYYY/01/...`.
  if (
    PURE_DIGITS_RE.test(nextVal) &&
    (nextVal.length === 12 || nextVal.length === 13 || nextVal.length === 14)
  ) {
    return true;
  }

  const prevSeg =
    index > 0
      ? sanitizeOriginInput(safeDecodeIterative(segments[index - 1]!))
      : '';
  if (YEAR_SEGMENT_RE.test(prevSeg)) {
    return false;
  }

  if (PURE_DIGITS_RE.test(nextVal) && nextVal.length === 8) {
    return true;
  }

  const afterNextAi =
    index + 2 < segments.length ? normalizeAiKey(segments[index + 2]!) : null;
  const hasAdjacentGs1Ai =
    afterNextAi !== null &&
    (afterNextAi === '21' || PUBLIC_GS1_PATH_AIS.has(afterNextAi));
  return isLikelyGs1AnchorValue(nextVal, false, hasAdjacentGs1Ai);
}

/**
 * Returns `true` when the URL contains a GS1 primary identification key
 * (`01`/`gtin`) in path or query, distinguishing GS1 Digital Link URLs (even
 * with malformed GTINs) from ordinary news/blog/e-commerce URLs such as
 * `/2026/01/21/article-slug` or `/2026/01/20260115/slug`.
 */
function hasGs1AnchorInUrl(parsed: URL): boolean {
  const segments = parsed.pathname.split('/').filter((s) => s.length > 0);
  for (let i = 0; i + 1 < segments.length; i += 1) {
    if (isGs1PathAnchorAt(segments, i)) {
      return true;
    }
  }
  let hasOtherGs1QueryAi = false;
  for (const [key] of parsed.searchParams.entries()) {
    const ai = normalizeAiKey(key);
    if (ai && ai !== '01') {
      hasOtherGs1QueryAi = true;
      break;
    }
  }
  for (const [key, rawVal] of parsed.searchParams.entries()) {
    const ai = normalizeAiKey(key);
    if (ai !== '01') continue;
    const decodedKey = sanitizeOriginInput(safeDecodeIterative(key))
      .trim()
      .toLowerCase();
    const val = sanitizeOriginInput(safeDecodeIterative(rawVal));
    if (
      isLikelyGs1AnchorValue(val, decodedKey === 'gtin', hasOtherGs1QueryAi)
    ) {
      return true;
    }
  }
  return false;
}

/**
 * Computes the standard GS1 Mod-10 check digit for 7, 11, 12, or 13 data digits
 * (covering GTIN-8, GTIN-12/UPC-A, GTIN-13/EAN-13, and GTIN-14).
 */
export function computeGtinMod10CheckDigit(
  digitsWithoutCheck: string
): number | null {
  if (!PURE_DIGITS_RE.test(digitsWithoutCheck)) return null;
  const len = digitsWithoutCheck.length;
  if (len !== 7 && len !== 11 && len !== 12 && len !== 13) return null;

  let sum = 0;
  for (let i = len - 1, posFromRight = 1; i >= 0; i -= 1, posFromRight += 1) {
    const digit = digitsWithoutCheck.charCodeAt(i) - 48;
    sum += posFromRight % 2 === 1 ? digit * 3 : digit;
  }
  return (10 - (sum % 10)) % 10;
}

function formatGtinCode(format: Gs1GtinFormat, digits: string): string {
  if (format === 'ean13' && digits.length === 13) {
    return `${digits.slice(0, 3)} ${digits.slice(3, 7)} ${digits.slice(7, 12)} ${digits.slice(12)}`;
  }
  if (format === 'upca' && digits.length === 12) {
    return `${digits.slice(0, 1)} ${digits.slice(1, 6)} ${digits.slice(6, 11)} ${digits.slice(11)}`;
  }
  if (format === 'ean8' && digits.length === 8) {
    return `${digits.slice(0, 4)} ${digits.slice(4)}`;
  }
  if (format === 'gtin14' && digits.length === 14) {
    return `${digits.slice(0, 1)} ${digits.slice(1, 4)} ${digits.slice(4, 8)} ${digits.slice(8, 13)} ${digits.slice(13)}`;
  }
  return digits;
}

function parseGtinValue(rawDigits: string): Gs1DigitalLinkGtin | null {
  if (!isValidGtinLength(rawDigits)) return null;

  const gtin14 = rawDigits.padStart(14, '0');
  const expectedCheckDigit = computeGtinMod10CheckDigit(gtin14.slice(0, 13));
  if (expectedCheckDigit === null) return null;
  const actualCheckDigit = gtin14.charCodeAt(13) - 48;

  let format: Gs1GtinFormat;
  let normalizedCode: string;
  let gs1Prefix: Gs1PrefixInfo | null;

  if (
    rawDigits.length === 8 ||
    (rawDigits.length === 14 && gtin14.startsWith('000000'))
  ) {
    format = 'ean8';
    normalizedCode = gtin14.slice(6);
    gs1Prefix = lookupGs1Prefix(normalizedCode);
  } else if (
    rawDigits.length === 12 ||
    (rawDigits.length === 14 && gtin14.startsWith('00'))
  ) {
    format = 'upca';
    normalizedCode = gtin14.slice(2);
    gs1Prefix = lookupGs1Prefix(normalizedCode);
  } else if (rawDigits.length === 13 || gtin14.startsWith('0')) {
    format = 'ean13';
    normalizedCode = gtin14.slice(1);
    gs1Prefix = lookupGs1Prefix(normalizedCode);
  } else {
    format = 'gtin14';
    normalizedCode = gtin14;
    // Strip the leading packaging indicator digit (1-9) to decode the 3-digit GS1 prefix.
    gs1Prefix = lookupGs1Prefix(gtin14.slice(1));
  }

  return {
    rawValue: rawDigits,
    gtin14,
    format,
    normalizedCode,
    formattedCode: formatGtinCode(format, normalizedCode),
    validChecksum: actualCheckDigit === expectedCheckDigit,
    actualCheckDigit,
    expectedCheckDigit,
    gs1Prefix,
    isManufacturingOriginGuaranteed: false,
    catalogSearchToken: normalizedCode,
  };
}

function daysInMonth(year: number, month: number): number {
  return new Date(Date.UTC(year, month, 0)).getUTCDate();
}

/**
 * Resolves a GS1 2-digit year into a 4-digit year using the official GS1
 * sliding century window (GS1 General Specifications Section 7.12).
 */
function resolveGs1Year(twoDigitYear: number, referenceYear: number): number {
  const currentCentury = Math.floor(referenceYear / 100) * 100;
  const currentTwoDigit = referenceYear % 100;
  const diff = twoDigitYear - currentTwoDigit;
  if (diff >= 51) {
    return currentCentury - 100 + twoDigitYear;
  }
  if (diff <= -50) {
    return currentCentury + 100 + twoDigitYear;
  }
  return currentCentury + twoDigitYear;
}

/**
 * Parses a GS1 `YYMMDD` date string (AI `11` production date or AI `17` expiry
 * date). Supports GS1 `DD = 00` meaning the last day of the month.
 */
export function parseGs1Date(
  rawDate: string,
  now: Date = new Date()
): Gs1DateInfo {
  const clean = sanitizeOriginInput(rawDate);
  if (clean.length !== 6 || !PURE_DIGITS_RE.test(clean)) {
    return {
      raw: clean,
      valid: false,
      year: null,
      month: null,
      day: null,
      effectiveDay: null,
      isoDate: null,
      monthOnly: false,
    };
  }

  const yy = Number.parseInt(clean.slice(0, 2), 10);
  const mm = Number.parseInt(clean.slice(2, 4), 10);
  const dd = Number.parseInt(clean.slice(4, 6), 10);

  if (!Number.isInteger(mm) || mm < 1 || mm > 12) {
    return {
      raw: clean,
      valid: false,
      year: null,
      month: null,
      day: null,
      effectiveDay: null,
      isoDate: null,
      monthOnly: false,
    };
  }

  const refYear = now.getFullYear();
  const fullYear = resolveGs1Year(yy, refYear);
  const maxDay = daysInMonth(fullYear, mm);
  const pad2 = (n: number) => String(n).padStart(2, '0');

  if (dd === 0) {
    return {
      raw: clean,
      valid: true,
      year: fullYear,
      month: mm,
      day: null,
      effectiveDay: maxDay,
      isoDate: `${fullYear}-${pad2(mm)}`,
      monthOnly: true,
    };
  }

  if (!Number.isInteger(dd) || dd < 1 || dd > maxDay) {
    return {
      raw: clean,
      valid: false,
      year: null,
      month: null,
      day: null,
      effectiveDay: null,
      isoDate: null,
      monthOnly: false,
    };
  }

  return {
    raw: clean,
    valid: true,
    year: fullYear,
    month: mm,
    day: dd,
    effectiveDay: dd,
    isoDate: `${fullYear}-${pad2(mm)}-${pad2(dd)}`,
    monthOnly: false,
  };
}

function evaluateExpiryStatus(expiry: Gs1DateInfo, now: Date): Gs1ExpiryStatus {
  if (
    !expiry.valid ||
    expiry.year === null ||
    expiry.month === null ||
    expiry.effectiveDay === null
  ) {
    return 'invalid';
  }
  const expiryYmd =
    expiry.year * 10_000 + expiry.month * 100 + expiry.effectiveDay;
  const todayYmd =
    now.getFullYear() * 10_000 + (now.getMonth() + 1) * 100 + now.getDate();
  return expiryYmd < todayYmd ? 'expired' : 'valid';
}

/**
 * Masks a GS1 AI `21` serial number so the raw serial is never shown in UI or
 * recoverable from screenshots.
 */
export function maskGs1Serial(rawSerial: string): string {
  const clean = sanitizeOriginInput(rawSerial);
  if (clean.length <= 4) return '****';
  if (clean.length <= 6) {
    return `${clean.slice(0, 1)}****${clean.slice(-1)}`;
  }
  return `${clean.slice(0, 2)}****${clean.slice(-2)}`;
}

interface FragmentInspection {
  readonly hasSerial: boolean;
  readonly hasSensitiveData: boolean;
  readonly serialValue: string | null;
}

function inspectUrlFragment(
  rawHash: string,
  hasGs1Anchor: boolean
): FragmentInspection {
  const stripped = rawHash.startsWith('#') ? rawHash.slice(1) : rawHash;
  const clean = sanitizeOriginInput(stripped);
  if (!clean) {
    return { hasSerial: false, hasSensitiveData: false, serialValue: null };
  }

  let hasSerial = false;
  let hasSensitiveData = false;
  let serialValue: string | null = null;

  if (isExplicitlyLabeledImei(clean)) {
    hasSensitiveData = true;
  }

  // Check path-like fragments such as `#/21/SN998877` (on GS1 URLs) or `#/serial/XYZ`.
  const fragSegments = clean.split('/').filter((s) => s.length > 0);
  for (let i = 0; i < fragSegments.length; i += 1) {
    if (isExplicitlyLabeledImei(fragSegments[i]!)) {
      hasSensitiveData = true;
    }
    if (i + 1 < fragSegments.length) {
      const ai = normalizeAiKey(fragSegments[i]!);
      const nextVal = sanitizeOriginInput(
        safeDecodeIterative(fragSegments[i + 1]!)
      );
      if (hasGs1Anchor && ai === '21' && nextVal) {
        hasSerial = true;
        hasSensitiveData = true;
        if (serialValue === null) serialValue = nextVal;
      } else if (isExplicitSerialOrImeiKey(fragSegments[i]!) && nextVal) {
        hasSensitiveData = true;
      }
    }
  }

  // Check query-like fragments such as `#21=SN998877` (on GS1 URLs) or `#serial=XYZ` / `#imei=...`.
  const queryCandidate = clean.includes('?')
    ? clean.slice(clean.indexOf('?') + 1)
    : clean;
  if (queryCandidate.includes('=')) {
    const params = new URLSearchParams(queryCandidate);
    let count = 0;
    for (const [k, v] of params.entries()) {
      count += 1;
      if (count > MAX_GS1_QUERY_ENTRIES) {
        if (hasGs1Anchor) hasSensitiveData = true;
        break;
      }
      const ai = normalizeAiKey(k);
      const decodedVal = sanitizeOriginInput(safeDecodeIterative(v));
      if (hasGs1Anchor && ai === '21' && decodedVal) {
        hasSerial = true;
        hasSensitiveData = true;
        if (serialValue === null) serialValue = decodedVal;
      } else if (
        isExplicitSerialOrImeiKey(k) ||
        isExplicitlyLabeledImei(decodedVal)
      ) {
        hasSensitiveData = true;
      }
    }
  }

  return { hasSerial, hasSensitiveData, serialValue };
}

/**
 * Sanitizes an `http(s)` QR URL for UI preview (`maskedUrl`) and DOSafe /
 * `/inspect` handoff (`safeHandoffUrl`).
 *
 * - For GS1-anchored URLs (containing AI `01`/`gtin`, even if the GTIN digits
 *   are malformed), masks/strips AI `21`/`ser` in any position (path, query,
 *   or fragment), explicit serial/IMEI keys, and excess tail segments/params.
 * - For ordinary non-GS1 URLs, masks/strips ONLY explicitly named serial/IMEI
 *   keys (`serial*`, `imei*`, `meid`), `IMEI:`-labeled values, and credentials;
 *   when none are present, returns the exact normalized URL unchanged (preserving
 *   dates like `/2026/12/21/slug`, trailing slashes, numeric post IDs, and
 *   signed query params so DOSafe checks the exact target URL).
 */
export function sanitizeOriginQrUrl(rawInput: string): SanitizedOriginQrUrl {
  const clean = sanitizeOriginInput(rawInput);
  if (!clean || !HTTP_SCHEME_RE.test(clean)) {
    return {
      maskedUrl: clean,
      safeHandoffUrl: clean,
      hasSerial: false,
      hasSensitiveData: false,
    };
  }

  let parsed: URL;
  try {
    parsed = new URL(clean);
  } catch {
    return {
      maskedUrl: clean,
      safeHandoffUrl: clean,
      hasSerial: false,
      hasSensitiveData: false,
    };
  }

  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return {
      maskedUrl: clean,
      safeHandoffUrl: clean,
      hasSerial: false,
      hasSensitiveData: false,
    };
  }

  const hadCredentials = Boolean(parsed.username || parsed.password);
  parsed.username = '';
  parsed.password = '';
  const canonicalUrl = parsed.toString();

  const isGs1Anchored = hasGs1AnchorInUrl(parsed);
  let hasSerial = false;
  let hasSensitiveData = hadCredentials;
  let mutated = hadCredentials;

  const hasTrailingSlash =
    parsed.pathname.length > 1 && parsed.pathname.endsWith('/');
  const allSegments = parsed.pathname
    .split('/')
    .filter((seg) => seg.length > 0);
  const pathExceedsCap =
    isGs1Anchored && allSegments.length > MAX_GS1_PATH_SEGMENTS;
  if (pathExceedsCap) {
    hasSensitiveData = true;
    mutated = true;
  }
  const segmentsToProcess = isGs1Anchored
    ? allSegments.slice(0, MAX_GS1_PATH_SEGMENTS)
    : allSegments;

  const maskedSegments: string[] = [];
  const strippedSegments: string[] = [];

  for (let i = 0; i < segmentsToProcess.length; i += 1) {
    const rawSeg = segmentsToProcess[i]!;
    const decodedSeg = sanitizeOriginInput(safeDecodeIterative(rawSeg));
    const ai = normalizeAiKey(rawSeg);

    if (isGs1Anchored && ai === '21') {
      hasSerial = true;
      hasSensitiveData = true;
      mutated = true;
      if (i + 1 < segmentsToProcess.length) {
        maskedSegments.push(rawSeg, '****');
        i += 1;
      } else {
        maskedSegments.push(rawSeg);
      }
      continue;
    }

    if (isExplicitSerialOrImeiKey(rawSeg)) {
      hasSensitiveData = true;
      mutated = true;
      if (i + 1 < segmentsToProcess.length) {
        maskedSegments.push(rawSeg, '****');
        i += 1;
      } else {
        maskedSegments.push(rawSeg);
      }
      continue;
    }

    if (
      isGs1Anchored &&
      ai !== null &&
      PUBLIC_GS1_PATH_AIS.has(ai) &&
      i + 1 < segmentsToProcess.length
    ) {
      const valSeg = segmentsToProcess[i + 1]!;
      if (!isExplicitlyLabeledImei(valSeg)) {
        maskedSegments.push(rawSeg, valSeg);
        strippedSegments.push(rawSeg, valSeg);
        i += 1;
        continue;
      }
    }

    if (
      isExplicitlyLabeledImei(rawSeg) ||
      (isGs1Anchored && isSensitiveSerialOrImei(decodedSeg))
    ) {
      hasSensitiveData = true;
      mutated = true;
      maskedSegments.push('****');
      continue;
    }

    maskedSegments.push(rawSeg);
    strippedSegments.push(rawSeg);
  }

  const maskedUrlObj = new URL(parsed.origin);
  maskedUrlObj.pathname =
    maskedSegments.length > 0
      ? `/${maskedSegments.join('/')}${hasTrailingSlash ? '/' : ''}`
      : '/';

  const strippedUrlObj = new URL(parsed.origin);
  strippedUrlObj.pathname =
    strippedSegments.length > 0
      ? `/${strippedSegments.join('/')}${hasTrailingSlash ? '/' : ''}`
      : '/';

  let queryCount = 0;
  for (const [key, value] of parsed.searchParams.entries()) {
    queryCount += 1;
    if (isGs1Anchored && queryCount > MAX_GS1_QUERY_ENTRIES) {
      hasSensitiveData = true;
      mutated = true;
      break;
    }
    const ai = normalizeAiKey(key);
    const decodedVal = sanitizeOriginInput(safeDecodeIterative(value));
    if (isGs1Anchored && ai === '21') {
      hasSerial = true;
      hasSensitiveData = true;
      mutated = true;
      maskedUrlObj.searchParams.append(key, '****');
      continue;
    }
    if (
      isExplicitSerialOrImeiKey(key) ||
      isExplicitlyLabeledImei(value) ||
      (isGs1Anchored && decodedVal && isSensitiveSerialOrImei(decodedVal))
    ) {
      hasSensitiveData = true;
      mutated = true;
      maskedUrlObj.searchParams.append(key, '****');
      continue;
    }
    maskedUrlObj.searchParams.append(key, value);
    strippedUrlObj.searchParams.append(key, value);
  }

  const fragmentCheck = inspectUrlFragment(parsed.hash, isGs1Anchored);
  if (fragmentCheck.hasSerial) {
    hasSerial = true;
    hasSensitiveData = true;
    mutated = true;
  } else if (fragmentCheck.hasSensitiveData) {
    hasSensitiveData = true;
    mutated = true;
  }

  if (!mutated) {
    return {
      maskedUrl: canonicalUrl,
      safeHandoffUrl: canonicalUrl,
      hasSerial: false,
      hasSensitiveData: false,
    };
  }

  if (parsed.hash) {
    if (fragmentCheck.hasSensitiveData || fragmentCheck.hasSerial) {
      maskedUrlObj.hash = '#****';
      strippedUrlObj.hash = '';
    } else {
      maskedUrlObj.hash = parsed.hash;
      strippedUrlObj.hash = isGs1Anchored ? '' : parsed.hash;
    }
  }

  return {
    maskedUrl: maskedUrlObj.toString(),
    safeHandoffUrl: strippedUrlObj.toString(),
    hasSerial,
    hasSensitiveData,
  };
}

/**
 * Detects and parses a GS1 Digital Link URL (both path AI pairs and query-string
 * AI variants). Returns `null` when the input is not a GS1 Digital Link URL.
 */
export function parseGs1DigitalLink(
  rawInput: string,
  now: Date = new Date()
): Gs1DigitalLinkResult | null {
  const clean = sanitizeOriginInput(rawInput);
  if (!clean || !HTTP_SCHEME_RE.test(clean)) return null;

  let parsed: URL;
  try {
    parsed = new URL(clean);
  } catch {
    return null;
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return null;
  }

  // Strip any embedded credentials before further processing.
  parsed.username = '';
  parsed.password = '';

  const allSegments = parsed.pathname
    .split('/')
    .filter((seg) => seg.length > 0);
  const rawSegments = allSegments.slice(0, MAX_GS1_PATH_SEGMENTS);

  let gtinValue: string | null = null;
  let lotValue: string | null = null;
  let mfgRaw: string | null = null;
  let expRaw: string | null = null;
  let serialRaw: string | null = null;

  // 1. Scan path segments for primary identification key `01` (or `gtin`) + valid GTIN digits
  // using the exact same path-anchor guard as `hasGs1AnchorInUrl` so parser and sanitizer never diverge.
  let gtinSegmentIndex = -1;
  for (let i = 0; i + 1 < rawSegments.length; i += 1) {
    if (!isGs1PathAnchorAt(rawSegments, i)) continue;
    const candidate = sanitizeOriginInput(
      safeDecodeIterative(rawSegments[i + 1]!)
    );
    if (isValidGtinLength(candidate)) {
      gtinValue = candidate;
      gtinSegmentIndex = i;
      break;
    }
  }

  // Walk key/value AI pairs following `/01/<gtin>`.
  if (gtinSegmentIndex >= 0) {
    for (let j = gtinSegmentIndex + 2; j + 1 < rawSegments.length; j += 2) {
      const ai = normalizeAiKey(rawSegments[j]!);
      if (!ai) break;
      const val = sanitizeOriginInput(safeDecodeIterative(rawSegments[j + 1]!));
      if (!val) continue;
      if (ai === '10' && lotValue === null) {
        lotValue = val.slice(0, MAX_LOT_LENGTH);
      } else if (ai === '11' && mfgRaw === null) {
        mfgRaw = val;
      } else if (ai === '17' && expRaw === null) {
        expRaw = val;
      } else if (ai === '21' && serialRaw === null) {
        serialRaw = val;
      }
    }
  }

  // 1b. Security pass: detect AI `21`/`ser` anywhere in the full path (before `/01/`,
  // after non-AI segments, when GTIN is in query, or past segment cap).
  for (let i = 0; i + 1 < allSegments.length; i += 1) {
    const ai = normalizeAiKey(allSegments[i]!);
    if (ai === '21') {
      const val = sanitizeOriginInput(safeDecodeIterative(allSegments[i + 1]!));
      if (val && serialRaw === null) {
        serialRaw = val;
      }
    }
  }

  // 2. Scan query parameters for AI `01` (if not in path) and additional AIs.
  let queryScanned = 0;
  for (const [key, rawVal] of parsed.searchParams.entries()) {
    queryScanned += 1;
    const ai = normalizeAiKey(key);
    if (!ai) continue;
    const val = sanitizeOriginInput(safeDecodeIterative(rawVal));
    if (!val) continue;
    if (ai === '21') {
      if (serialRaw === null) serialRaw = val;
      continue;
    }
    if (queryScanned > MAX_GS1_QUERY_ENTRIES) continue;
    if (ai === '01' && gtinValue === null && isValidGtinLength(val)) {
      gtinValue = val;
    } else if (ai === '10' && lotValue === null) {
      lotValue = val.slice(0, MAX_LOT_LENGTH);
    } else if (ai === '11' && mfgRaw === null) {
      mfgRaw = val;
    } else if (ai === '17' && expRaw === null) {
      expRaw = val;
    }
  }

  // 3. Inspect fragment for AI `21` serial so `#21=...` cannot bypass privacy masking.
  const fragmentInfo = inspectUrlFragment(parsed.hash, true);
  if (
    fragmentInfo.hasSerial &&
    serialRaw === null &&
    fragmentInfo.serialValue !== null
  ) {
    serialRaw = fragmentInfo.serialValue;
  }

  if (!gtinValue) return null;

  const gtin = parseGtinValue(gtinValue);
  if (!gtin) return null;

  const productionDate = mfgRaw !== null ? parseGs1Date(mfgRaw, now) : null;
  const expiryDate = expRaw !== null ? parseGs1Date(expRaw, now) : null;
  const expiryStatus =
    expiryDate !== null ? evaluateExpiryStatus(expiryDate, now) : null;

  const sanitized = sanitizeOriginQrUrl(parsed.toString());
  const hasSerial =
    (serialRaw !== null && serialRaw.length > 0) ||
    fragmentInfo.hasSerial ||
    sanitized.hasSerial;
  const maskedSerial =
    serialRaw !== null && serialRaw.length > 0
      ? maskGs1Serial(serialRaw)
      : hasSerial
        ? '****'
        : null;

  return {
    hostname: parsed.hostname.toLowerCase(),
    gtin,
    lot: lotValue,
    productionDate,
    expiryDate,
    expiryStatus,
    hasSerial,
    maskedSerial,
    maskedUrl: sanitized.maskedUrl,
    safeHandoffUrl: sanitized.safeHandoffUrl,
  };
}

/**
 * Conservative privacy guard returning `true` when an input URL appears to
 * contain GS1 AI `21` (serial number) in path, query, or fragment (including
 * percent-encoded variants or malformed GTIN URLs).
 */
export function hasGs1DigitalLinkSerial(rawInput: string): boolean {
  const clean = sanitizeOriginInput(rawInput);
  if (!clean || !HTTP_SCHEME_RE.test(clean)) return false;

  const parsedLink = parseGs1DigitalLink(clean);
  if (parsedLink?.hasSerial) return true;

  let parsed: URL;
  try {
    parsed = new URL(clean);
  } catch {
    return false;
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return false;
  }

  if (!hasGs1AnchorInUrl(parsed)) {
    return false;
  }

  const segments = parsed.pathname.split('/').filter((seg) => seg.length > 0);
  for (let i = 0; i + 1 < segments.length; i += 1) {
    const ai = normalizeAiKey(segments[i]!);
    const nextVal = sanitizeOriginInput(safeDecodeIterative(segments[i + 1]!));
    if (ai === '21' && nextVal) {
      return true;
    }
  }

  for (const [key, rawVal] of parsed.searchParams.entries()) {
    const ai = normalizeAiKey(key);
    const val = sanitizeOriginInput(safeDecodeIterative(rawVal));
    if (ai === '21' && val) {
      return true;
    }
  }

  return inspectUrlFragment(parsed.hash, true).hasSerial;
}
