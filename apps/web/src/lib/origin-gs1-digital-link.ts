/**
 * Pure, deterministic GS1 Digital Link URI parser for `/inspect` Product Origin
 * Verification (Phase 1.5, DOS/Rate#4332).
 *
 * Security & privacy invariants:
 * - Zero network calls, zero DOM/Node dependencies, zero side effects.
 * - AI `21` (serial number) is NEVER exposed unmasked in results, NEVER written
 *   into `maskedUrl` or `safeHandoffUrl`, and NEVER eligible for URL or
 *   `localStorage` persistence.
 * - Anti-misleading invariant: GTIN prefix decoding ALWAYS sets
 *   `isManufacturingOriginGuaranteed: false`.
 */

import {
  lookupGs1Prefix,
  sanitizeOriginInput,
  type Gs1PrefixInfo,
} from './origin-code-verify';

const PURE_DIGITS_RE = /^[0-9]+$/;
const HTTP_SCHEME_RE = /^https?:\/\//i;
const GS1_NUMERIC_AI_RE = /^[0-9]{2,4}$/;
const MAX_LOT_LENGTH = 64;
const MAX_PATH_SEGMENTS = 64;
const MAX_QUERY_ENTRIES = 128;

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
  /** Safe URL preview with credentials stripped and AI 21 serial masked. */
  readonly maskedUrl: string;
  /** Safe URL for /inspect & DOSafe handoff with credentials and AI 21 serial stripped. */
  readonly safeHandoffUrl: string;
}

const KNOWN_ALPHA_AIS: Readonly<Record<string, string>> = {
  gtin: '01',
  lot: '10',
  ser: '21',
  cpv: '22',
};

function normalizeAiKey(rawKey: string): string | null {
  const trimmed = rawKey.trim();
  if (!trimmed) return null;
  if (GS1_NUMERIC_AI_RE.test(trimmed)) return trimmed;
  const lower = trimmed.toLowerCase();
  return Object.hasOwn(KNOWN_ALPHA_AIS, lower) ? KNOWN_ALPHA_AIS[lower]! : null;
}

function safeDecodeSegment(segment: string): string {
  try {
    return decodeURIComponent(segment);
  } catch {
    return segment;
  }
}

function isValidGtinLength(digits: string): boolean {
  const len = digits.length;
  return (
    PURE_DIGITS_RE.test(digits) &&
    (len === 8 || len === 12 || len === 13 || len === 14)
  );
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

  if (rawDigits.length === 8 || gtin14.startsWith('000000')) {
    format = 'ean8';
    normalizedCode = gtin14.slice(6);
    gs1Prefix = lookupGs1Prefix(normalizedCode);
  } else if (rawDigits.length === 12) {
    format = 'upca';
    normalizedCode = gtin14.slice(2);
    gs1Prefix = lookupGs1Prefix(normalizedCode);
  } else if (gtin14.startsWith('0')) {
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

  const refYear = now.getUTCFullYear();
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
    now.getUTCFullYear() * 10_000 +
    (now.getUTCMonth() + 1) * 100 +
    now.getUTCDate();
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

function buildSanitizedUrls(
  parsed: URL,
  serialPathIndices: ReadonlySet<number>
): { readonly maskedUrl: string; readonly safeHandoffUrl: string } {
  const rawSegments = parsed.pathname
    .split('/')
    .filter((seg) => seg.length > 0);

  const maskedSegments: string[] = [];
  const strippedSegments: string[] = [];

  for (let i = 0; i < rawSegments.length; i += 1) {
    if (serialPathIndices.has(i) && i + 1 < rawSegments.length) {
      maskedSegments.push(rawSegments[i]!, '****');
      i += 1;
      continue;
    }
    maskedSegments.push(rawSegments[i]!);
    strippedSegments.push(rawSegments[i]!);
  }

  const maskedUrlObj = new URL(parsed.origin);
  maskedUrlObj.pathname =
    maskedSegments.length > 0 ? `/${maskedSegments.join('/')}` : '/';

  const strippedUrlObj = new URL(parsed.origin);
  strippedUrlObj.pathname =
    strippedSegments.length > 0 ? `/${strippedSegments.join('/')}` : '/';

  let count = 0;
  for (const [key, value] of parsed.searchParams.entries()) {
    count += 1;
    if (count > MAX_QUERY_ENTRIES) break;
    const ai = normalizeAiKey(key);
    if (ai === '21') {
      maskedUrlObj.searchParams.append(key, '****');
      continue;
    }
    maskedUrlObj.searchParams.append(key, value);
    strippedUrlObj.searchParams.append(key, value);
  }

  return {
    maskedUrl: maskedUrlObj.toString(),
    safeHandoffUrl: strippedUrlObj.toString(),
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

  const rawSegments = parsed.pathname
    .split('/')
    .filter((seg) => seg.length > 0)
    .slice(0, MAX_PATH_SEGMENTS);

  let gtinValue: string | null = null;
  let lotValue: string | null = null;
  let mfgRaw: string | null = null;
  let expRaw: string | null = null;
  let serialRaw: string | null = null;
  const serialPathIndices = new Set<number>();

  // 1. Scan path segments for primary identification key `01` (or `gtin`) + valid GTIN digits.
  let gtinSegmentIndex = -1;
  for (let i = 0; i + 1 < rawSegments.length; i += 1) {
    const ai = normalizeAiKey(safeDecodeSegment(rawSegments[i]!));
    if (ai === '01') {
      const candidate = sanitizeOriginInput(
        safeDecodeSegment(rawSegments[i + 1]!)
      );
      if (isValidGtinLength(candidate)) {
        gtinValue = candidate;
        gtinSegmentIndex = i;
        break;
      }
    }
  }

  // Walk key/value AI pairs following `/01/<gtin>`.
  if (gtinSegmentIndex >= 0) {
    for (let j = gtinSegmentIndex + 2; j + 1 < rawSegments.length; j += 2) {
      const ai = normalizeAiKey(safeDecodeSegment(rawSegments[j]!));
      if (!ai) break;
      const val = sanitizeOriginInput(safeDecodeSegment(rawSegments[j + 1]!));
      if (!val) continue;
      if (ai === '10' && lotValue === null) {
        lotValue = val.slice(0, MAX_LOT_LENGTH);
      } else if (ai === '11' && mfgRaw === null) {
        mfgRaw = val;
      } else if (ai === '17' && expRaw === null) {
        expRaw = val;
      } else if (ai === '21') {
        serialPathIndices.add(j);
        if (serialRaw === null) {
          serialRaw = val;
        }
      }
    }
  }

  // 2. Scan query parameters for AI `01` (if not in path) and additional AIs.
  let queryScanned = 0;
  for (const [key, rawVal] of parsed.searchParams.entries()) {
    queryScanned += 1;
    if (queryScanned > MAX_QUERY_ENTRIES) break;
    const ai = normalizeAiKey(key);
    if (!ai) continue;
    const val = sanitizeOriginInput(rawVal);
    if (!val) continue;
    if (ai === '01' && gtinValue === null && isValidGtinLength(val)) {
      gtinValue = val;
    } else if (ai === '10' && lotValue === null) {
      lotValue = val.slice(0, MAX_LOT_LENGTH);
    } else if (ai === '11' && mfgRaw === null) {
      mfgRaw = val;
    } else if (ai === '17' && expRaw === null) {
      expRaw = val;
    } else if (ai === '21' && serialRaw === null) {
      serialRaw = val;
    }
  }

  if (!gtinValue) return null;

  const gtin = parseGtinValue(gtinValue);
  if (!gtin) return null;

  const productionDate = mfgRaw !== null ? parseGs1Date(mfgRaw, now) : null;
  const expiryDate = expRaw !== null ? parseGs1Date(expRaw, now) : null;
  const expiryStatus =
    expiryDate !== null ? evaluateExpiryStatus(expiryDate, now) : null;

  const hasSerial = serialRaw !== null && serialRaw.length > 0;
  const maskedSerial = hasSerial ? maskGs1Serial(serialRaw!) : null;
  const { maskedUrl, safeHandoffUrl } = buildSanitizedUrls(
    parsed,
    serialPathIndices
  );

  return {
    hostname: parsed.hostname.toLowerCase(),
    gtin,
    lot: lotValue,
    productionDate,
    expiryDate,
    expiryStatus,
    hasSerial,
    maskedSerial,
    maskedUrl,
    safeHandoffUrl,
  };
}

/**
 * Conservative privacy guard returning `true` when an input URL appears to be a
 * GS1 Digital Link containing AI `21` (serial number) in either path or query
 * parameters, even if the GTIN segment itself is malformed.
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

  const segments = parsed.pathname
    .split('/')
    .filter((seg) => seg.length > 0)
    .slice(0, MAX_PATH_SEGMENTS);

  let hasGs1Anchor = false;
  let hasSerialSegment = false;
  for (let i = 0; i + 1 < segments.length; i += 1) {
    const ai = normalizeAiKey(safeDecodeSegment(segments[i]!));
    const nextVal = sanitizeOriginInput(safeDecodeSegment(segments[i + 1]!));
    if (!ai || !nextVal) continue;
    if (ai === '01' || ai === '10' || ai === '11' || ai === '17') {
      hasGs1Anchor = true;
    }
    if (ai === '21') {
      hasSerialSegment = true;
    }
  }

  let hasSerialQuery = false;
  let queryScanned = 0;
  for (const [key, rawVal] of parsed.searchParams.entries()) {
    queryScanned += 1;
    if (queryScanned > MAX_QUERY_ENTRIES) break;
    const ai = normalizeAiKey(key);
    const val = sanitizeOriginInput(rawVal);
    if (!ai || !val) continue;
    if (ai === '01' || ai === '10' || ai === '11' || ai === '17') {
      hasGs1Anchor = true;
    }
    if (ai === '21') {
      hasSerialQuery = true;
    }
  }

  return hasGs1Anchor && (hasSerialSegment || hasSerialQuery);
}
