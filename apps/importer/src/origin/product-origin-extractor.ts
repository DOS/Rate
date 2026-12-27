/**
 * Pure, deterministic product origin, GS1 GTIN/EAN/UPC, market code, and
 * Vietnamese regulatory certification extractor for `@repo/crawlers`
 * (Phase 2.5 dry-run foundation, DOS/Rate#4357).
 *
 * Security, privacy, and honesty invariants:
 * - Zero database, network, filesystem, or environment side effects.
 * - ReDoS-safe bounded regexes with strict input length caps.
 * - Zero-PII invariant: strictly rejects 15-digit IMEI, 16-digit IMEISV,
 *   personal device serial numbers, phone/hotline numbers, and Vietnamese
 *   12-digit personal/household MST / CCCD identifiers (and 10+3 branch MSTs).
 *   Rejected diagnostics are always redacted so raw PII never leaks into logs.
 * - Anti-misleading invariant: `gs1_prefix_country` (barcode registrant
 *   country) is kept strictly separated from `country_of_origin` (physical
 *   manufacturing country printed on packaging).
 * - Regulatory honesty invariant: every extracted certification is emitted
 *   with `verification_status: 'unverified'` and `source: 'crawler_extracted'`
 *   and never claims `authority_matched` or `brand_attested`.
 */

import {
  brandsConflict,
  isUnknownBrand,
  resolveOfferBrandForMatch,
} from '../shopee/brand-mismatch.js';

export const EXTRACTED_IDENTIFIER_TYPES = [
  'gtin14',
  'ean13',
  'ean8',
  'upc_a',
  'brand_mpn',
  'market_code',
] as const;

export type ExtractedIdentifierType = (typeof EXTRACTED_IDENTIFIER_TYPES)[number];

export const GTIN_FORMAT_TYPES = ['gtin14', 'ean13', 'ean8', 'upc_a'] as const;

export type GtinFormatType = (typeof GTIN_FORMAT_TYPES)[number];

export const EXTRACTED_CERTIFICATION_TYPES = [
  'attp_registration',
  'attp_self_declaration',
  'cosmetic_notification',
  'cr_conformity',
  'ict_conformity',
  'import_permit',
  'tccs',
  'iso_standard',
] as const;

export type ExtractedCertificationType = (typeof EXTRACTED_CERTIFICATION_TYPES)[number];

export type DbProductCertificationType =
  | 'vn_attp_dksp'
  | 'vn_attp_self_decl'
  | 'vn_cbmp'
  | 'vn_cr_ict'
  | 'vn_import_permit'
  | 'gmp_haccp_iso'
  | 'other';

export const DB_CERTIFICATION_TYPE_MAP: Readonly<
  Record<ExtractedCertificationType, DbProductCertificationType>
> = Object.freeze({
  attp_registration: 'vn_attp_dksp',
  attp_self_declaration: 'vn_attp_self_decl',
  cosmetic_notification: 'vn_cbmp',
  cr_conformity: 'vn_cr_ict',
  ict_conformity: 'vn_cr_ict',
  import_permit: 'vn_import_permit',
  tccs: 'other',
  iso_standard: 'gmp_haccp_iso',
});

export const EXTRACTOR_VERIFICATION_STATUS = 'unverified' as const;
export const EXTRACTOR_SOURCE = 'crawler_extracted' as const;

/**
 * Database CHECK-compatible values for `rate.product_identifiers` and
 * `rate.product_certifications` (DOS/DOS.Me#2995). Writers persisting
 * crawler-extracted rows MUST use these constants (or the provided
 * `mapExtracted*ToDbRow` helpers) rather than passing `'unverified'` or
 * `'crawler_extracted'` directly into CHECK-constrained SQL columns.
 */
export const DB_CERTIFICATION_VERIFICATION_STATUS = 'format_valid' as const;
export const DB_EXTRACTED_PROVENANCE = 'open_catalog' as const;

export type IdentifierRejectionReason =
  | 'empty'
  | 'too_long'
  | 'imei_rejected'
  | 'serial_rejected'
  | 'phone_rejected'
  | 'pii_mst_cccd_rejected'
  | 'non_gtin_format'
  | 'invalid_length'
  | 'all_zero_rejected'
  | 'invalid_checksum';

export type OriginRejectionReason =
  | IdentifierRejectionReason
  | 'ambiguous_origin'
  | 'sentinel_origin'
  | 'brand_mismatch_origin'
  | 'invalid_mpn';

export interface ExtractedProductIdentifier {
  readonly identifier_type: ExtractedIdentifierType;
  readonly identifier_value: string;
  readonly normalized_value: string;
  readonly gtin14: string | null;
  readonly market_code: string | null;
  readonly gs1_prefix_country: string | null;
  readonly source: typeof EXTRACTOR_SOURCE;
  readonly db_provenance: typeof DB_EXTRACTED_PROVENANCE;
}

export interface ExtractedProductCertification {
  readonly cert_type: ExtractedCertificationType;
  readonly db_cert_type: DbProductCertificationType;
  readonly cert_number: string;
  readonly issuing_authority: string;
  readonly verification_status: typeof EXTRACTOR_VERIFICATION_STATUS;
  readonly db_verification_status: typeof DB_CERTIFICATION_VERIFICATION_STATUS;
  readonly source: typeof EXTRACTOR_SOURCE;
  readonly db_provenance: typeof DB_EXTRACTED_PROVENANCE;
}

export interface ProductIdentifierDbInsertRow {
  readonly master_product_id: string;
  readonly item_id: string | null;
  readonly identifier_type: ExtractedIdentifierType;
  readonly identifier_value: string;
  readonly normalized_value: string;
  readonly market_code: string | null;
  readonly gs1_prefix_country: string | null;
  readonly country_of_origin: string | null;
  readonly provenance: typeof DB_EXTRACTED_PROVENANCE;
  readonly source_url: string | null;
}

export interface ProductCertificationDbInsertRow {
  readonly master_product_id: string | null;
  readonly item_id: string | null;
  readonly cert_type: DbProductCertificationType;
  readonly cert_number: string;
  readonly issuing_authority: string;
  readonly verification_status: typeof DB_CERTIFICATION_VERIFICATION_STATUS;
  readonly provenance: typeof DB_EXTRACTED_PROVENANCE;
}

export interface RejectedOriginCandidate {
  readonly kind: 'identifier' | 'origin_country' | 'certification';
  readonly reason: OriginRejectionReason;
  readonly field: string;
  /** Redacted diagnostic hint so raw PII, IMEI, CCCD, or phone numbers are never echoed. */
  readonly redacted_hint: string;
}

export interface ProductOriginAttributeInput {
  readonly name: string;
  readonly value: string;
}

export interface ProductOriginExtractionInput {
  readonly title?: string | null;
  readonly description?: string | null;
  readonly expectedBrand?: string | null;
  readonly sku?: string | null;
  readonly gtin?: string | null;
  readonly barcode?: string | null;
  readonly ean?: string | null;
  readonly upc?: string | null;
  readonly mpn?: string | null;
  readonly attributes?:
    readonly ProductOriginAttributeInput[] | Readonly<Record<string, unknown>> | null;
  readonly specifications?: Readonly<Record<string, unknown>> | null;
}

export interface ProductOriginExtractionResult {
  readonly identifiers: readonly ExtractedProductIdentifier[];
  readonly country_of_origin: string | null;
  readonly gs1_prefix_country: string | null;
  readonly market_code: string | null;
  readonly certifications: readonly ExtractedProductCertification[];
  readonly rejected: readonly RejectedOriginCandidate[];
}

export type GtinParseResult =
  | {
      readonly ok: true;
      readonly identifier_type: GtinFormatType;
      readonly identifier_value: string;
      readonly normalized_value: string;
      readonly gtin14: string;
      readonly gs1_prefix_country: string | null;
    }
  | {
      readonly ok: false;
      readonly reason: IdentifierRejectionReason;
    };

export interface ValidateGtinOptions {
  readonly contextLabel?: string;
}

// ---------------------------------------------------------------------------
// Input bounds & text sanitization (ReDoS-safe)
// ---------------------------------------------------------------------------

const MAX_TITLE_LENGTH = 512;
const MAX_DESCRIPTION_LENGTH = 32_768;
const MAX_GTIN_RAW_LENGTH = 64;
const MAX_ATTR_COUNT = 200;
const MAX_SPEC_ATTR_COUNT = 200;
const MAX_NESTED_SPEC_ATTR_COUNT = 100;
const MAX_RECORD_KEY_SCAN = 1000;
const MAX_ATTR_NAME_LENGTH = 128;
const MAX_ATTR_VALUE_LENGTH = 512;
const MAX_CERT_NUMBER_LENGTH = 128;
const MAX_MPN_LENGTH = 64;
const MAX_REGEX_MATCHES = 64;

const LONE_SURROGATE_RE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g;
const BIDI_AND_FORMAT_RE = /[\u061C\u200B-\u200F\u202A-\u202E\u2066-\u2069\uFEFF]+/g;
const CONTROL_CHARS_RE = /\p{Cc}+/gu;
const COMBINING_MARKS_RE = /\p{M}+/gu;
const MULTI_SPACE_RE = /[ \t]{2,}/g;
const PURE_DIGITS_RE = /^[0-9]+$/;
const ALL_ZERO_RE = /^0+$/;
const DIGITS_AND_SEPARATORS_RE = /^[0-9][0-9\s-]{0,63}$/;

function sanitizeText(raw: unknown, maxLen: number): string {
  if (typeof raw !== 'string') return '';
  const bounded = raw.length > maxLen ? raw.slice(0, maxLen) : raw;
  return bounded
    .normalize('NFC')
    .replace(LONE_SURROGATE_RE, '')
    .replace(BIDI_AND_FORMAT_RE, '')
    .replace(CONTROL_CHARS_RE, ' ')
    .replace(MULTI_SPACE_RE, ' ')
    .trim();
}

function sanitizeMultilineText(raw: unknown, maxLen: number): string {
  if (typeof raw !== 'string') return '';
  const bounded = raw.length > maxLen ? raw.slice(0, maxLen) : raw;
  return bounded
    .normalize('NFC')
    .replace(LONE_SURROGATE_RE, '')
    .replace(BIDI_AND_FORMAT_RE, '')
    .replace(/[\r\n]+/g, '\n')
    .replace(/[^\S\n]+/g, ' ')
    .replace(/(?!\n)\p{Cc}/gu, ' ')
    .trim();
}

function foldDiacritics(input: string): string {
  return input
    .normalize('NFD')
    .replace(COMBINING_MARKS_RE, '')
    .replace(/đ/g, 'd')
    .replace(/Đ/g, 'D')
    .toLowerCase();
}

function redactHint(raw: string, category: string): string {
  const digitCount = (raw.match(/[0-9]/g) ?? []).length;
  return `${category}:len=${raw.length},digits=${digitCount}`;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

// ---------------------------------------------------------------------------
// GS1 Mod-10 checksum & GS1 registrant prefix country lookup
// ---------------------------------------------------------------------------

interface Gs1PrefixRange {
  readonly min: number;
  readonly max: number;
  readonly countryCode: string;
}

/**
 * Standard GS1 3-digit prefix allocations mapped to ISO-3166-1 alpha-2 codes
 * (or null for internal/restricted/coupon ranges). Strictly identifies the
 * barcode registrant country, NEVER guaranteed physical manufacturing origin.
 */
const GS1_PREFIX_COUNTRY_RANGES: readonly Gs1PrefixRange[] = [
  { min: 0, max: 19, countryCode: 'US' },
  { min: 30, max: 39, countryCode: 'US' },
  { min: 60, max: 139, countryCode: 'US' },
  { min: 300, max: 379, countryCode: 'FR' },
  { min: 380, max: 380, countryCode: 'BG' },
  { min: 383, max: 383, countryCode: 'SI' },
  { min: 385, max: 385, countryCode: 'HR' },
  { min: 387, max: 387, countryCode: 'BA' },
  { min: 400, max: 440, countryCode: 'DE' },
  { min: 450, max: 459, countryCode: 'JP' },
  { min: 460, max: 469, countryCode: 'RU' },
  { min: 470, max: 470, countryCode: 'KG' },
  { min: 471, max: 471, countryCode: 'TW' },
  { min: 474, max: 474, countryCode: 'EE' },
  { min: 475, max: 475, countryCode: 'LV' },
  { min: 476, max: 476, countryCode: 'AZ' },
  { min: 477, max: 477, countryCode: 'LT' },
  { min: 478, max: 478, countryCode: 'UZ' },
  { min: 479, max: 479, countryCode: 'LK' },
  { min: 480, max: 480, countryCode: 'PH' },
  { min: 481, max: 481, countryCode: 'BY' },
  { min: 482, max: 482, countryCode: 'UA' },
  { min: 484, max: 484, countryCode: 'MD' },
  { min: 485, max: 485, countryCode: 'AM' },
  { min: 486, max: 486, countryCode: 'GE' },
  { min: 487, max: 487, countryCode: 'KZ' },
  { min: 488, max: 488, countryCode: 'TJ' },
  { min: 489, max: 489, countryCode: 'HK' },
  { min: 490, max: 499, countryCode: 'JP' },
  { min: 500, max: 509, countryCode: 'GB' },
  { min: 520, max: 521, countryCode: 'GR' },
  { min: 528, max: 528, countryCode: 'LB' },
  { min: 529, max: 529, countryCode: 'CY' },
  { min: 530, max: 530, countryCode: 'AL' },
  { min: 531, max: 531, countryCode: 'MK' },
  { min: 535, max: 535, countryCode: 'MT' },
  { min: 539, max: 539, countryCode: 'IE' },
  { min: 540, max: 549, countryCode: 'BE' },
  { min: 560, max: 560, countryCode: 'PT' },
  { min: 569, max: 569, countryCode: 'IS' },
  { min: 570, max: 579, countryCode: 'DK' },
  { min: 590, max: 590, countryCode: 'PL' },
  { min: 594, max: 594, countryCode: 'RO' },
  { min: 599, max: 599, countryCode: 'HU' },
  { min: 600, max: 601, countryCode: 'ZA' },
  { min: 619, max: 619, countryCode: 'TN' },
  { min: 622, max: 622, countryCode: 'EG' },
  { min: 628, max: 628, countryCode: 'SA' },
  { min: 629, max: 629, countryCode: 'AE' },
  { min: 640, max: 649, countryCode: 'FI' },
  { min: 690, max: 699, countryCode: 'CN' },
  { min: 700, max: 709, countryCode: 'NO' },
  { min: 729, max: 729, countryCode: 'IL' },
  { min: 730, max: 739, countryCode: 'SE' },
  { min: 750, max: 750, countryCode: 'MX' },
  { min: 754, max: 755, countryCode: 'CA' },
  { min: 760, max: 769, countryCode: 'CH' },
  { min: 770, max: 771, countryCode: 'CO' },
  { min: 779, max: 779, countryCode: 'AR' },
  { min: 780, max: 780, countryCode: 'CL' },
  { min: 789, max: 790, countryCode: 'BR' },
  { min: 800, max: 839, countryCode: 'IT' },
  { min: 840, max: 849, countryCode: 'ES' },
  { min: 850, max: 850, countryCode: 'CU' },
  { min: 858, max: 858, countryCode: 'SK' },
  { min: 859, max: 859, countryCode: 'CZ' },
  { min: 860, max: 860, countryCode: 'RS' },
  { min: 865, max: 865, countryCode: 'MN' },
  { min: 868, max: 869, countryCode: 'TR' },
  { min: 870, max: 879, countryCode: 'NL' },
  { min: 880, max: 880, countryCode: 'KR' },
  { min: 883, max: 883, countryCode: 'MM' },
  { min: 884, max: 884, countryCode: 'KH' },
  { min: 885, max: 885, countryCode: 'TH' },
  { min: 888, max: 888, countryCode: 'SG' },
  { min: 890, max: 890, countryCode: 'IN' },
  { min: 893, max: 893, countryCode: 'VN' },
  { min: 896, max: 896, countryCode: 'PK' },
  { min: 899, max: 899, countryCode: 'ID' },
  { min: 900, max: 919, countryCode: 'AT' },
  { min: 930, max: 939, countryCode: 'AU' },
  { min: 940, max: 949, countryCode: 'NZ' },
  { min: 955, max: 955, countryCode: 'MY' },
  { min: 958, max: 958, countryCode: 'MO' },
];

/**
 * Computes the GS1 Mod-10 check digit for EAN-8 (7 payload digits),
 * UPC-A (11 payload digits), EAN-13 (12 payload digits), or GTIN-14
 * (13 payload digits). Returns null on invalid length or non-digits.
 */
export function computeGs1Mod10CheckDigit(digitsWithoutCheck: string): number | null {
  if (typeof digitsWithoutCheck !== 'string' || !PURE_DIGITS_RE.test(digitsWithoutCheck)) {
    return null;
  }
  const len = digitsWithoutCheck.length;
  if (len !== 7 && len !== 11 && len !== 12 && len !== 13) return null;

  let sum = 0;
  for (let i = len - 1, posFromRight = 1; i >= 0; i -= 1, posFromRight += 1) {
    const digit = digitsWithoutCheck.charCodeAt(i) - 48;
    sum += posFromRight % 2 === 1 ? digit * 3 : digit;
  }
  return (10 - (sum % 10)) % 10;
}

/**
 * Maps a validated GTIN (8, 12, 13, or 14 digits) to its GS1 barcode
 * registrant ISO-3166-1 alpha-2 country code, or null for special/internal
 * ranges (in-store, coupon, ISSN/ISBN) or unallocated prefixes.
 */
export function lookupGs1PrefixCountry(gtinDigits: string): string | null {
  if (typeof gtinDigits !== 'string' || !PURE_DIGITS_RE.test(gtinDigits)) {
    return null;
  }
  let prefixStr: string;
  if (gtinDigits.length === 8) {
    // GS1-8 codes starting with 0 or 2 are velocity / restricted circulation ranges, not country prefixes.
    if (gtinDigits.startsWith('0') || gtinDigits.startsWith('2')) {
      return null;
    }
    prefixStr = gtinDigits.slice(0, 3);
  } else if (gtinDigits.length === 13) {
    if (gtinDigits.startsWith('00000')) {
      const ean8Body = gtinDigits.slice(5);
      if (ean8Body.startsWith('0') || ean8Body.startsWith('2')) {
        return null;
      }
      prefixStr = ean8Body.slice(0, 3);
    } else {
      prefixStr = gtinDigits.slice(0, 3);
    }
  } else if (gtinDigits.length === 12) {
    prefixStr = `0${gtinDigits.slice(0, 2)}`;
  } else if (gtinDigits.length === 14) {
    if (gtinDigits.slice(1, 6) === '00000') {
      const ean8Body = gtinDigits.slice(6);
      if (ean8Body.startsWith('0') || ean8Body.startsWith('2')) {
        return null;
      }
      prefixStr = ean8Body.slice(0, 3);
    } else {
      prefixStr = gtinDigits.slice(1, 4);
    }
  } else {
    return null;
  }

  const num = Number.parseInt(prefixStr, 10);
  if (!Number.isInteger(num)) return null;
  for (const range of GS1_PREFIX_COUNTRY_RANGES) {
    if (num >= range.min && num <= range.max) {
      return range.countryCode;
    }
  }
  return null;
}

// ---------------------------------------------------------------------------
// Zero-PII / IMEI / Serial / Phone / MST / CCCD guards
// ---------------------------------------------------------------------------

const IMEI_CONTEXT_RE = /(?<![a-z0-9])(?:imeisv|imei\s{0,2}[12]?|meid|esn|eid|iccid)(?![a-z0-9])/i;
const SERIAL_CONTEXT_RE =
  /(?<![a-z0-9])(?:serial(?:\s{1,2}(?:no|num|number))?|s\/n|so\s{1,2}se-?ri|ma\s{1,2}se-?ri|service\s{1,2}tag|udid)(?![a-z0-9])/i;
const PHONE_CONTEXT_RE =
  /(?<![a-z0-9])(?:hotline|sdt|so\s{1,2}dien\s{1,2}thoai|dien\s{1,2}thoai|tong\s{1,2}dai|cskh|zalo|tel|telephone|phone|mobile|fax|lien\s{1,2}he|tu\s{1,2}van)(?![a-z0-9])/i;
const MST_CCCD_CONTEXT_RE =
  /(?<![a-z0-9])(?:mst|ma\s{1,2}so\s{1,2}thue|so\s{1,2}thue|tax\s{1,2}(?:id|code|no|number)|cccd|cmnd|can\s{1,2}cuoc|so\s{1,2}dinh\s{1,2}danh|dinh\s{1,2}danh\s{1,2}ca\s{1,2}nhan|citizen\s{1,2}id|personal\s{1,2}id|gpkd|dkkd|msdn|ma\s{1,2}so\s{1,2}doanh\s{1,2}nghiep|ho\s{1,2}kinh\s{1,2}doanh|hkd)(?![a-z0-9])/i;

const VN_BRANCH_MST_FORMAT_RE = /^\d{10}-\d{3}$/;
const VN_HOTLINE_8_RE = /^1[89]00\d{4}$/;
const VN_MOBILE_10_RE = /^0(?:3[2-9]|5[25689]|7[06-9]|8[1-9]|9[0-9])\d{7}$/;
const VN_LANDLINE_10_11_RE = /^02\d{8,9}$/;
const INTL_PHONE_PREFIX_RE = /^(?:\+|\(\+?84\))/;
const VN_INTL_PHONE_RE =
  /^(?:\+84[\s.-]?|(?:0084|84)[\s.-])(?:2(?:[\s.-]?\d){8,9}|[35789](?:[\s.-]?\d){8})$/;
const DOT_PHONE_FORMAT_RE = /^0\d{2,3}\.\d{3,4}\.\d{3,4}$/;

const IMEI_VALUE_PREFIX_RE =
  /^(?:imeisv|imei(?:\s{0,2}[12])?|meid|esn|eid)(?![\p{L}\d])(?:\s{0,2}[:#]\s{0,2}|\s{1,2})/iu;
const SERIAL_VALUE_PREFIX_RE =
  /^(?:serial(?:\s{1,2}(?:no\.?|num|number))?|s\/n|sn|s[oố]\s{1,2}s[eê]-?ri)(?![\p{L}\d])(?:\s{0,2}[:#]\s{0,2}|\s{1,2})/iu;
const MST_CCCD_VALUE_PREFIX_RE =
  /^(?:mst|m[aã]\s{1,2}s[oố]\s{1,2}thu[eế]|cccd|cmnd|c[aă]n\s{1,2}c[uư][oớ]c|s[oố]\s{1,2}[đd][iị]nh\s{1,2}danh|tax\s{1,2}(?:id|code)|gpkd|dkkd|msdn|hkd|h[oộ]\s{1,2}kinh\s{1,2}doanh)(?![\p{L}\d])(?:\s{0,2}[:#]\s{0,2}|\s{1,2})/iu;
const PHONE_VALUE_PREFIX_RE =
  /^(?:hotline|s[đd]t|[đd]t|tel|phone|zalo|fax|cskh|t[oổ]ng\s{1,2}[đd][aà]i)(?![\p{L}\d])(?:\s{0,2}[:#]\s{0,2}|\s{1,2})/iu;

function classifySensitiveContext(foldedLabel: string): IdentifierRejectionReason | null {
  if (!foldedLabel) return null;
  if (IMEI_CONTEXT_RE.test(foldedLabel)) return 'imei_rejected';
  if (MST_CCCD_CONTEXT_RE.test(foldedLabel)) return 'pii_mst_cccd_rejected';
  if (SERIAL_CONTEXT_RE.test(foldedLabel)) return 'serial_rejected';
  if (PHONE_CONTEXT_RE.test(foldedLabel)) return 'phone_rejected';
  return null;
}

/**
 * Validates and normalizes a single GTIN/EAN/UPC candidate (EAN-8, UPC-A,
 * EAN-13, or GTIN-14) with strict GS1 Mod-10 check-digit verification and
 * Zero-PII/IMEI/Phone/MST/CCCD rejection.
 */
export function validateAndNormalizeGtin(
  rawInput: unknown,
  options?: ValidateGtinOptions
): GtinParseResult {
  if (typeof rawInput !== 'string') {
    return { ok: false, reason: 'empty' };
  }

  const contextLabel = options?.contextLabel ? foldDiacritics(options.contextLabel) : '';
  const contextRejection = classifySensitiveContext(contextLabel);
  if (contextRejection) {
    return { ok: false, reason: contextRejection };
  }

  const clean = sanitizeText(rawInput, MAX_GTIN_RAW_LENGTH + 8);
  if (!clean) {
    return { ok: false, reason: 'empty' };
  }
  if (clean.length > MAX_GTIN_RAW_LENGTH) {
    return { ok: false, reason: 'too_long' };
  }

  if (IMEI_VALUE_PREFIX_RE.test(clean)) {
    return { ok: false, reason: 'imei_rejected' };
  }
  if (MST_CCCD_VALUE_PREFIX_RE.test(clean)) {
    return { ok: false, reason: 'pii_mst_cccd_rejected' };
  }
  if (SERIAL_VALUE_PREFIX_RE.test(clean)) {
    return { ok: false, reason: 'serial_rejected' };
  }
  if (PHONE_VALUE_PREFIX_RE.test(clean)) {
    return { ok: false, reason: 'phone_rejected' };
  }

  // Reject Vietnamese 10+3 branch tax IDs (e.g. 0301234567-001) before stripping hyphens.
  if (VN_BRANCH_MST_FORMAT_RE.test(clean)) {
    return { ok: false, reason: 'pii_mst_cccd_rejected' };
  }

  // Reject explicit international or dot-separated phone formats.
  if (
    INTL_PHONE_PREFIX_RE.test(clean) ||
    VN_INTL_PHONE_RE.test(clean) ||
    DOT_PHONE_FORMAT_RE.test(clean)
  ) {
    return { ok: false, reason: 'phone_rejected' };
  }

  if (!DIGITS_AND_SEPARATORS_RE.test(clean)) {
    return { ok: false, reason: 'non_gtin_format' };
  }

  const digits = clean.replace(/[\s-]+/g, '');
  if (!PURE_DIGITS_RE.test(digits)) {
    return { ok: false, reason: 'non_gtin_format' };
  }

  // Strictly reject 15-digit IMEI and 16-digit IMEISV.
  if (digits.length === 15 || digits.length === 16) {
    return { ok: false, reason: 'imei_rejected' };
  }

  // Strictly reject Vietnamese hotlines (1800xxxx / 1900xxxx) and phone numbers.
  if (
    VN_HOTLINE_8_RE.test(digits) ||
    VN_MOBILE_10_RE.test(digits) ||
    VN_LANDLINE_10_11_RE.test(digits)
  ) {
    return { ok: false, reason: 'phone_rejected' };
  }

  let identifierType: GtinFormatType;
  if (digits.length === 8) {
    identifierType = 'ean8';
  } else if (digits.length === 12) {
    identifierType = 'upc_a';
  } else if (digits.length === 13) {
    identifierType = 'ean13';
  } else if (digits.length === 14) {
    identifierType = 'gtin14';
  } else {
    return { ok: false, reason: 'invalid_length' };
  }

  if (ALL_ZERO_RE.test(digits)) {
    return { ok: false, reason: 'all_zero_rejected' };
  }

  const expectedCheck = computeGs1Mod10CheckDigit(digits.slice(0, -1));
  const actualCheck = digits.charCodeAt(digits.length - 1) - 48;
  if (expectedCheck === null || expectedCheck !== actualCheck) {
    return { ok: false, reason: 'invalid_checksum' };
  }

  const gtin14 = digits.padStart(14, '0');
  const gs1PrefixCountry = lookupGs1PrefixCountry(digits);

  return {
    ok: true,
    identifier_type: identifierType,
    identifier_value: digits,
    normalized_value: digits,
    gtin14,
    gs1_prefix_country: gs1PrefixCountry,
  };
}

// ---------------------------------------------------------------------------
// Vietnamese & English Country-of-Origin -> ISO-3166-1 alpha-2 normalization
// ---------------------------------------------------------------------------

const ORIGIN_SENTINEL_RE =
  /(?<![\p{L}\d])(?:nhi[eề]u\s{1,2}(?:n[uư][oơớ]c|qu[oố]c\s{1,2}gia)|t[uù]y\s{1,2}(?:theo\s{1,2})?(?:l[oô](?:\s{1,2}h[aà]ng)?|[đd][oơợ]t)|(?:[đd]ang\s{1,2})?c[aậ]p\s{1,2}nh[aậ]t(?:\s{1,2}sau)?|ch[uư]a\s{1,2}(?:c[aậ]p\s{1,2}nh[aậ]t|r[oõ])|kh[oô]ng\s{1,2}r[oõ]|kh[aá]c|ch[aâ]u\s{1,2}[aâ]u|europe|eu|various|multiple|unknown|others?|n\/?a)(?![\p{L}\d])/iu;

const ORIGIN_SPLIT_RE = /[,;/|&]|(?<![\p{L}\d])(?:ho[aặ]c|v[aà]|or|and)(?![\p{L}\d])/iu;

const ORIGIN_ISO2_DIRECT: Readonly<Record<string, string>> = Object.freeze({
  vn: 'VN',
  jp: 'JP',
  kr: 'KR',
  cn: 'CN',
  prc: 'CN',
  de: 'DE',
  us: 'US',
  usa: 'US',
  th: 'TH',
  tw: 'TW',
  my: 'MY',
  id: 'ID',
  fr: 'FR',
  it: 'IT',
  ch: 'CH',
  gb: 'GB',
  uk: 'GB',
  sg: 'SG',
  au: 'AU',
  nz: 'NZ',
  ca: 'CA',
  nl: 'NL',
  es: 'ES',
  pl: 'PL',
  be: 'BE',
  se: 'SE',
  at: 'AT',
  dk: 'DK',
  no: 'NO',
  fi: 'FI',
  ie: 'IE',
  cz: 'CZ',
  in: 'IN',
  ph: 'PH',
  hk: 'HK',
  ru: 'RU',
  tr: 'TR',
  mx: 'MX',
  br: 'BR',
  pt: 'PT',
  gr: 'GR',
  hu: 'HU',
  sk: 'SK',
  ro: 'RO',
  il: 'IL',
  ae: 'AE',
  uae: 'AE',
  za: 'ZA',
  cl: 'CL',
  ar: 'AR',
});

const ORIGIN_COUNTRY_RULES: ReadonlyArray<readonly [RegExp, string]> = [
  [/(?<![\p{L}\d])(?:vi[eệ]t\s{0,2}nam|viet\s{0,2}nam)(?![\p{L}\d])/iu, 'VN'],
  [/(?<![\p{L}\d])(?:nh[aậ]t\s{1,2}b[aả]n|japan)(?![\p{L}\d])/iu, 'JP'],
  [
    /(?<![\p{L}\d])(?:h[aà]n\s{1,2}qu[oố]c|south\s{1,2}korea|republic\s{1,2}of\s{1,2}korea|korea)(?![\p{L}\d])/iu,
    'KR',
  ],
  [/(?<![\p{L}\d])(?:trung\s{1,2}qu[oố]c|china|p\.?r\.?c\.?)(?![\p{L}\d])/iu, 'CN'],
  [
    /(?<![\p{L}\d])(?:chlb\s{1,2}đ[uứ]c|c[oộ]ng\s{1,2}h[oò]a\s{1,2}li[eê]n\s{1,2}bang\s{1,2}đ[uứ]c|germany)(?![\p{L}\d])/iu,
    'DE',
  ],
  [
    /(?<![\p{L}\d])(?:u\.?s\.?a\.?|united\s{1,2}states(?:\s{1,2}of\s{1,2}america)?|america|hoa\s{1,2}k[yỳ])(?![\p{L}\d])/iu,
    'US',
  ],
  [/(?<![\p{L}\d])(?:th[aá]i\s{1,2}lan|thailand)(?![\p{L}\d])/iu, 'TH'],
  [/(?<![\p{L}\d])(?:[đd][aà]i\s{1,2}loan|taiwan)(?![\p{L}\d])/iu, 'TW'],
  [/(?<![\p{L}\d])(?:malaysia|m[aã]\s{1,2}lai)(?![\p{L}\d])/iu, 'MY'],
  [/(?<![\p{L}\d])(?:indonesia|in-?[đd][oô]-?n[eê]-?xi-?a)(?![\p{L}\d])/iu, 'ID'],
  [/(?<![\p{L}\d])(?:france|c[oộ]ng\s{1,2}h[oò]a\s{1,2}ph[aá]p)(?![\p{L}\d])/iu, 'FR'],
  [/(?<![\p{L}\d])(?:italy|italia)(?![\p{L}\d])/iu, 'IT'],
  [/(?<![\p{L}\d])(?:th[uụ][yỵ]\s{1,2}s[iĩyỹ]|switzerland|swiss)(?![\p{L}\d])/iu, 'CH'],
  [
    /(?<![\p{L}\d])(?:united\s{1,2}kingdom|great\s{1,2}britain|v[uư][oơ]ng\s{1,2}qu[oố]c\s{1,2}anh|anh\s{1,2}qu[oố]c|england|scotland|u\.?k\.?)(?![\p{L}\d])/iu,
    'GB',
  ],
  [/(?<![\p{L}\d])singapore(?![\p{L}\d])/iu, 'SG'],
  [/(?<![\p{L}\d])australia(?![\p{L}\d])/iu, 'AU'],
  [/(?<![\p{L}\d])new\s{1,2}zealand(?![\p{L}\d])/iu, 'NZ'],
  [/(?<![\p{L}\d])canada(?![\p{L}\d])/iu, 'CA'],
  [/(?<![\p{L}\d])(?:h[aà]\s{1,2}lan|netherlands|holland)(?![\p{L}\d])/iu, 'NL'],
  [/(?<![\p{L}\d])(?:t[aâ]y\s{1,2}ban\s{1,2}nha|spain)(?![\p{L}\d])/iu, 'ES'],
  [/(?<![\p{L}\d])(?:ba\s{1,2}lan|poland)(?![\p{L}\d])/iu, 'PL'],
  [/(?<![\p{L}\d])belgium(?![\p{L}\d])/iu, 'BE'],
  [/(?<![\p{L}\d])(?:th[uụ]y\s{1,2}[đd]i[eể]n|sweden)(?![\p{L}\d])/iu, 'SE'],
  [/(?<![\p{L}\d])austria(?![\p{L}\d])/iu, 'AT'],
  [/(?<![\p{L}\d])(?:[đd]an\s{1,2}m[aạ]ch|denmark)(?![\p{L}\d])/iu, 'DK'],
  [/(?<![\p{L}\d])(?:na\s{1,2}uy|norway)(?![\p{L}\d])/iu, 'NO'],
  [/(?<![\p{L}\d])(?:ph[aầ]n\s{1,2}lan|finland)(?![\p{L}\d])/iu, 'FI'],
  [/(?<![\p{L}\d])ireland(?![\p{L}\d])/iu, 'IE'],
  [
    /(?<![\p{L}\d])(?:c[oộ]ng\s{1,2}h[oò]a\s{1,2}s[eé]c|czech\s{1,2}republic|czechia)(?![\p{L}\d])/iu,
    'CZ',
  ],
  [/(?<![\p{L}\d])(?:[aấ]n\s{1,2}[đd][oộ]|india)(?![\p{L}\d])/iu, 'IN'],
  [/(?<![\p{L}\d])philippines(?![\p{L}\d])/iu, 'PH'],
  [/(?<![\p{L}\d])(?:h[oồ]ng\s{1,2}k[oô]ng|hong\s{1,2}kong)(?![\p{L}\d])/iu, 'HK'],
  [/(?<![\p{L}\d])(?:russia|li[eê]n\s{1,2}bang\s{1,2}nga)(?![\p{L}\d])/iu, 'RU'],
  [/(?<![\p{L}\d])(?:th[oổ]\s{1,2}nh[iĩ]\s{1,2}k[yỳ]|turkey|t[uü]rkiye)(?![\p{L}\d])/iu, 'TR'],
  [/(?<![\p{L}\d])mexico(?![\p{L}\d])/iu, 'MX'],
  [/(?<![\p{L}\d])brazil(?![\p{L}\d])/iu, 'BR'],
  [/(?<![\p{L}\d])(?:b[oồ]\s{1,2}[đd][aà]o\s{1,2}nha|portugal)(?![\p{L}\d])/iu, 'PT'],
  [/(?<![\p{L}\d])(?:hy\s{1,2}l[aạ]p|greece)(?![\p{L}\d])/iu, 'GR'],
  [/(?<![\p{L}\d])hungary(?![\p{L}\d])/iu, 'HU'],
  [/(?<![\p{L}\d])slovakia(?![\p{L}\d])/iu, 'SK'],
  [/(?<![\p{L}\d])romania(?![\p{L}\d])/iu, 'RO'],
  [/(?<![\p{L}\d])israel(?![\p{L}\d])/iu, 'IL'],
  [/(?<![\p{L}\d])(?:nam\s{1,2}phi|south\s{1,2}africa)(?![\p{L}\d])/iu, 'ZA'],
  [/(?<![\p{L}\d])chile(?![\p{L}\d])/iu, 'CL'],
  [/(?<![\p{L}\d])argentina(?![\p{L}\d])/iu, 'AR'],
];

// Single-syllable Vietnamese country names collide with domestic place names
// (e.g. Mỹ Tho, Mỹ Phước, Đức Hòa, Nga Sơn, Ý Yên) and common nouns, so they
// only match when the entire cleaned origin segment is that exact country name
// (optionally preceded by "nước" or followed by "quốc").
const ORIGIN_EXACT_SHORT_RULES: ReadonlyArray<readonly [RegExp, string]> = [
  [/^(?:n[uư][oơớ]c\s{1,2})?nh[aậ]t(?:\s{1,2}qu[oố]c)?$/iu, 'JP'],
  [/^(?:n[uư][oơớ]c\s{1,2})?h[aà]n(?:\s{1,2}qu[oố]c)?$/iu, 'KR'],
  [/^(?:n[uư][oơớ]c\s{1,2})?đ[uứ]c(?:\s{1,2}qu[oố]c)?$/iu, 'DE'],
  [/^(?:n[uư][oơớ]c\s{1,2})?m[ỹĩ](?:\s{1,2}qu[oố]c)?$/iu, 'US'],
  [/^(?:n[uư][oơớ]c\s{1,2})?ph[aá]p(?:\s{1,2}qu[oố]c)?$/iu, 'FR'],
  [/^(?:n[uư][oơớ]c\s{1,2})?ý(?:\s{1,2}qu[oố]c)?$/iu, 'IT'],
  [/^(?:n[uư][oơớ]c\s{1,2})?anh(?:\s{1,2}qu[oố]c)?$/iu, 'GB'],
  [/^(?:n[uư][oơớ]c\s{1,2})?úc(?:\s{1,2}qu[oố]c)?$/iu, 'AU'],
  [/^(?:n[uư][oơớ]c\s{1,2})?bỉ(?:\s{1,2}qu[oố]c)?$/iu, 'BE'],
  [/^(?:n[uư][oơớ]c\s{1,2})?áo(?:\s{1,2}qu[oố]c)?$/iu, 'AT'],
  [/^(?:n[uư][oơớ]c\s{1,2})?s[eé]c(?:\s{1,2}qu[oố]c)?$/iu, 'CZ'],
  [/^(?:n[uư][oơớ]c\s{1,2})?nga(?:\s{1,2}qu[oố]c)?$/iu, 'RU'],
];

const ORIGIN_FALSE_CONTEXT_RULES: Readonly<Record<string, RegExp>> = {
  KR: /(?<![\p{L}\d])(?:north\s{1,2}korea|dprk|b[aắ]c\s{1,2}h[aà]n|tri[eề]u\s{1,2}ti[eê]n)(?![\p{L}\d])/iu,
};

const ORIGIN_LEADING_PREFIX_RE =
  /^(?:xu[aấ]t\s{1,2}x[uứ](?:\s{1,2}(?:s[aả]n\s{1,2}ph[aẩ]m|h[aà]ng\s{1,2}h[oó]a))?|n[oơ]i\s{1,2}s[aả]n\s{1,2}xu[aấ]t|n[uư][oơớ]c\s{1,2}s[aả]n\s{1,2}xu[aấ]t|qu[oố]c\s{1,2}gia\s{1,2}s[aả]n\s{1,2}xu[aấ]t|s[aả]n\s{1,2}xu[aấ]t\s{1,2}t[aạ]i|l[aắ]p\s{1,2}r[aá]p\s{1,2}t[aạ]i|made\s{1,2}in|manufactured\s{1,2}in|assembled\s{1,2}in|product\s{1,2}of|country\s{1,2}of\s{1,2}origin)\s{0,2}[:=-]?\s{0,2}/iu;

function matchIso2InOriginSegment(segment: string): Set<string> {
  const matched = new Set<string>();
  const cleaned = segment
    .replace(ORIGIN_LEADING_PREFIX_RE, '')
    .replace(/^[(\s]+|[).\s]+$/g, '')
    .trim();
  if (!cleaned) return matched;

  const exactLower = cleaned.toLowerCase();
  if (Object.prototype.hasOwnProperty.call(ORIGIN_ISO2_DIRECT, exactLower)) {
    matched.add(ORIGIN_ISO2_DIRECT[exactLower]!);
    return matched;
  }

  for (const [pattern, iso2] of ORIGIN_EXACT_SHORT_RULES) {
    if (pattern.test(cleaned)) {
      matched.add(iso2);
      return matched;
    }
  }

  for (const [pattern, iso2] of ORIGIN_COUNTRY_RULES) {
    if (!pattern.test(cleaned)) continue;
    const falseRe = ORIGIN_FALSE_CONTEXT_RULES[iso2];
    if (falseRe && falseRe.test(cleaned)) continue;
    matched.add(iso2);
  }
  return matched;
}

/**
 * Normalizes a Vietnamese or English country-of-origin value (`Xuất xứ`,
 * `Nơi sản xuất`, `Made in`) into an uppercase ISO-3166-1 alpha-2 country code.
 * Fails closed (`null`) on sentinels (`Nhiều nước`, `Tùy lô hàng`, `Đang cập nhật`,
 * `Châu Âu`) and conflicting multi-country strings (`Việt Nam / Trung Quốc`).
 */
export function normalizeOriginCountryIso2(rawInput: unknown): string | null {
  const text = sanitizeText(rawInput, 120);
  if (!text) return null;
  if (ORIGIN_SENTINEL_RE.test(text)) return null;

  const rawSegments = text
    .split(ORIGIN_SPLIT_RE)
    .map(part => part.trim())
    .filter(part => part.length > 0);
  if (rawSegments.length === 0) return null;

  const countries = new Set<string>();
  for (const seg of rawSegments) {
    if (ORIGIN_SENTINEL_RE.test(seg)) return null;
    const segMatches = matchIso2InOriginSegment(seg);
    if (segMatches.size === 0) {
      return null;
    }
    for (const iso2 of segMatches) {
      countries.add(iso2);
      if (countries.size > 1) return null;
    }
  }

  if (countries.size !== 1) return null;
  return [...countries][0] ?? null;
}

// ---------------------------------------------------------------------------
// Market code extraction (`VN/A`, `LL/A`, `JP/A`, `CH/A`, etc.)
// ---------------------------------------------------------------------------

const TWO_LETTER_MARKET_CODES: ReadonlySet<string> = new Set([
  'VN/A',
  'LL/A',
  'JP/A',
  'CH/A',
  'ZP/A',
  'ZA/A',
  'KH/A',
  'TH/A',
  'MY/A',
  'SA/A',
  'SG/A',
  'TA/A',
  'ID/A',
  'HN/A',
  'EU/A',
  'ZD/A',
  'AE/A',
  'TU/A',
  'PP/A',
  'PA/A',
  'RU/A',
  'KR/A',
  'US/A',
  'UK/A',
  'AU/A',
]);

const SINGLE_LETTER_MARKET_CODES: ReadonlySet<string> = new Set([
  'J/A',
  'B/A',
  'D/A',
  'F/A',
  'X/A',
  'C/A',
]);

const STANDALONE_MARKET_CODE_RE = /(?<![A-Za-z0-9/])([A-Za-z]{2}\/[Aa])(?![A-Za-z0-9/])/g;
const MPN_SUFFIX_2L_MARKET_CODE_RE =
  /(?<![A-Za-z0-9/])[A-Za-z0-9]{4,7}([A-Za-z]{2}\/[Aa])(?![A-Za-z0-9/])/g;
const MPN_SUFFIX_1L_MARKET_CODE_RE =
  /(?<![A-Za-z0-9/])[A-Za-z0-9]{4,6}([JBDFXCjbdfxc]\/[Aa])(?![A-Za-z0-9/])/g;
const NEGATED_OR_COMPARISON_MARKET_PREFIX_RE =
  /(?:kh[oô]ng\s{1,2}ph[aả]i|so\s{1,2}v[oớ]i|kh[aá]c\s{1,2}v[oớ]i|thay\s{1,2}v[iì]|instead\s{1,2}of|unlike)\s{1,2}(?:b[aả]n\s{1,2}|m[aã]\s{1,2})?$/iu;

/**
 * Extracts deterministic regional retail market codes (e.g. `VN/A`, `LL/A`,
 * `JP/A`, `CH/A`, `ZP/A`) from product titles, MPNs, or packaging text.
 * Rejects `N/A` and comparison negations (`không phải bản LL/A`).
 */
export function extractMarketCodes(rawText: string): readonly string[] {
  const text = sanitizeText(rawText, MAX_DESCRIPTION_LENGTH);
  if (!text) return [];
  const found = new Set<string>();

  const collect = (regex: RegExp, allowSingleLetter: boolean): void => {
    regex.lastIndex = 0;
    let matches = 0;
    let match: RegExpExecArray | null;
    while ((match = regex.exec(text)) !== null) {
      matches += 1;
      if (matches > MAX_REGEX_MATCHES) break;
      const rawCode = match[1];
      if (!rawCode) continue;
      const code = rawCode.toUpperCase();
      if (allowSingleLetter) {
        if (!SINGLE_LETTER_MARKET_CODES.has(code)) continue;
        // Skip single-letter suffix when the trailing 2-letter code (e.g. ZD/A) is a known 2L code.
        const matchEnd = match.index + match[0].length;
        const twoLetterCandidate = text.slice(Math.max(0, matchEnd - 4), matchEnd).toUpperCase();
        if (TWO_LETTER_MARKET_CODES.has(twoLetterCandidate)) continue;
      } else if (!TWO_LETTER_MARKET_CODES.has(code)) {
        continue;
      }
      const prefixWindow = text.slice(Math.max(0, match.index - 28), match.index);
      if (NEGATED_OR_COMPARISON_MARKET_PREFIX_RE.test(prefixWindow)) {
        continue;
      }
      found.add(code);
    }
  };

  collect(STANDALONE_MARKET_CODE_RE, false);
  collect(MPN_SUFFIX_2L_MARKET_CODE_RE, false);
  collect(MPN_SUFFIX_1L_MARKET_CODE_RE, true);
  return [...found];
}

// ---------------------------------------------------------------------------
// Brand MPN extraction
// ---------------------------------------------------------------------------

const MPN_TOKEN_RE = /^[A-Za-z0-9][A-Za-z0-9._/-]{2,63}$/;
const MPN_HAS_LETTER_RE = /[A-Za-z]/;
const MPN_HAS_DIGIT_RE = /[0-9]/;
const MPN_NON_MPN_SPEC_RE =
  /^(?:\d{1,5}(?:\.\d{1,2})?(?:gb|tb|mb|ml|l|g|kg|mg|mcg|w|kw|v|hz|mah|wh|mm|cm|m|inch|btu|fps|mp|nm|db|rpm|k)|(?:19|20)\d{2}[-/]\d{1,2}[-/]\d{1,2}|\d{1,2}[-/]\d{1,2}[-/](?:19|20)\d{2}|https?:\/\/.*)$/i;
const MPN_URL_OR_EMAIL_RE = /(?:https?:\/\/|@|www\.)/i;
// Internal Vietnamese retailer ERP SKUs (e.g. HuraSoft / HACOM / An Phát PC:
// 2-letter category prefix + 2-letter brand code + 4-digit sequence such as
// DTAP0341, LTAU0913, MTBP0324, TNSO0311, NBAP0267, MOAS0186, IPAD0088) and
// explicit retailer-prefixed SKU codes. Kept narrow so genuine manufacturer
// MPNs (e.g. CPH2859, VA1650, U2424H, GS25F2A, SM-X526B, MDHA4SA/A) pass.
const RETAILER_INTERNAL_SKU_RE =
  /^(?:(?:(?:DT|LT|LA|NB|MT|TN|MO|CM|DH|KB|VG|MB|OC|PK)[A-Z]{2}|IPAD)\d{4}|(?:HACOM|ANPHAT|ANPHATPC|PHONGVU|TGDD|FPTSHOP|CELLPHONES|GEARVN|MEDIAMART|HOANGHA|VIETTELSTORE)[-_]?\d{3,10}|(?:CPS|DMX)[-_]\d{5,10})$/i;
const MPN_LABELED_TEXT_RE =
  /(?<![\p{L}\d])(?:mpn|brand[\s_-]{0,2}mpn|part[\s-]{0,2}(?:number|no\.?)|p\/n|model(?:\s{1,2}(?:number|code|no\.?))?|m[aã]\s{1,2}(?:model|part|s[aả]n\s{1,2}ph[aẩ]m|hi[eệ]u|nh[aà]\s{1,2}s[aả]n\s{1,2}xu[aấ]t))\s{0,2}[:#=-]\s{0,2}([A-Za-z0-9][A-Za-z0-9._/-]{2,63})(?![\p{L}\d._/-])/giu;
const LOWERCASE_SLUG_CHARS_RE = /^[a-z0-9]+(?:-[a-z0-9]+){2,}$/;
const LOWERCASE_ALPHA_WORD_RE = /^[a-z]{3,}$/;
const LOWERCASE_LONG_ALPHA_WORD_RE = /^[a-z]{4,}$/;
const LOWERCASE_SPEC_OR_NUM_SEG_RE =
  /^(?:[a-z]{2,}|\d{1,5}(?:gb|tb|mb|ml|l|g|kg|mg|w|kw|v|hz|mah|wh|mm|cm|m|inch|hp|btu|fps|mp|k)?)$/;
const VN_DRUG_REG_EXACT_RE = /^(?:VN|VD|VS|QL[ĐD]B|GC)-\d{3,6}-\d{2}$/iu;
const VN_DRUG_REG_UNAMBIGUOUS_MPN_EXCLUDE_RE = /^(?:VN|VD|QL[ĐD]B)-\d{3,6}-\d{2}$/iu;

/**
 * Returns true when a candidate MPN looks like a lowercase multi-hyphen URL
 * slug (e.g. `iphone-17-pro-512gb`, `samsung-galaxy-s25-ultra`,
 * `macbook-air-m4`, `iphone-16-256gb`) rather than a manufacturer part number.
 */
function isLowercaseUrlSlug(candidate: string): boolean {
  if (!LOWERCASE_SLUG_CHARS_RE.test(candidate)) return false;
  const segments = candidate.split('-');
  if (segments.length >= 4) {
    return segments.some(seg => LOWERCASE_ALPHA_WORD_RE.test(seg));
  }
  const alphaWordCount = segments.filter(seg => LOWERCASE_ALPHA_WORD_RE.test(seg)).length;
  if (alphaWordCount >= 2) return true;
  return (
    LOWERCASE_LONG_ALPHA_WORD_RE.test(segments[0] ?? '') &&
    segments.every(seg => LOWERCASE_SPEC_OR_NUM_SEG_RE.test(seg))
  );
}

/**
 * Returns true when a candidate token matches a known retailer-internal SKU
 * format rather than a manufacturer part number (MPN).
 */
export function isRetailerInternalSku(raw: string): boolean {
  const clean = sanitizeText(raw, MAX_MPN_LENGTH + 8);
  if (!clean) return false;
  return RETAILER_INTERNAL_SKU_RE.test(clean);
}

function normalizeBrandMpn(raw: unknown): string | null {
  const clean = sanitizeText(raw, MAX_MPN_LENGTH + 8);
  if (!clean || clean.length > MAX_MPN_LENGTH) return null;
  if (containsSensitiveDigitRun(clean)) {
    return null;
  }
  if (MPN_URL_OR_EMAIL_RE.test(clean)) return null;

  // Allow compact Apple-style space before market code (e.g. "MYW33 VN/A" -> "MYW33VN/A").
  const compact = clean.replace(/^([A-Za-z0-9]{4,7})\s+([A-Za-z]{1,2}\/A)$/i, '$1$2');
  if (!MPN_TOKEN_RE.test(compact)) return null;
  if (!MPN_HAS_LETTER_RE.test(compact) || !MPN_HAS_DIGIT_RE.test(compact)) return null;
  if (MPN_NON_MPN_SPEC_RE.test(compact)) return null;
  if (isLowercaseUrlSlug(compact)) return null;

  // Do not classify standalone market codes, internal retailer SKUs, or certification tokens as brand MPNs.
  const upper = compact.toUpperCase();
  if (RETAILER_INTERNAL_SKU_RE.test(upper)) {
    return null;
  }
  if (TWO_LETTER_MARKET_CODES.has(upper) || SINGLE_LETTER_MARKET_CODES.has(upper)) {
    return null;
  }
  if (
    /^\d{1,7}\/\d{2,4}\/(?:ĐKSP|DKSP|ATTP-XNCB|ATTP-TNCB|TCB|TNCB|CBPH|(?:[A-Z0-9Đ]{2,16}[-/])?(?:ĐKCB|DKCB)|CBMP-[A-ZĐ]{2,8})$/iu.test(
      upper
    ) ||
    VN_DRUG_REG_UNAMBIGUOUS_MPN_EXCLUDE_RE.test(upper) ||
    /^QCVN/i.test(upper) ||
    /^TCCS/i.test(upper) ||
    /^ISO/i.test(upper) ||
    /^FSC-?C\d{6}$/i.test(upper)
  ) {
    return null;
  }

  return upper;
}

// ---------------------------------------------------------------------------
// Vietnamese regulatory certification extraction
// ---------------------------------------------------------------------------

const UNKNOWN_ISSUING_AUTHORITY = 'unknown (crawler_extracted)';

function inferEvidencedIssuingAuthority(normalizedCertNumber: string): string {
  if (/\/CBMP-QLD$/i.test(normalizedCertNumber)) {
    return 'Drug Administration of Vietnam (CBMP-QLD)';
  }
  if (/\/BTTTT$/i.test(normalizedCertNumber)) {
    return 'Ministry of Information and Communications (BTTTT)';
  }
  if (/\/BKHCN$/i.test(normalizedCertNumber)) {
    return 'Ministry of Science and Technology (BKHCN)';
  }
  if (/\/QUATEST3$/i.test(normalizedCertNumber)) {
    return 'QUATEST 3';
  }
  if (/\/BYT(?:-[A-Z0-9-]+)?$/i.test(normalizedCertNumber) || /-BYT$/i.test(normalizedCertNumber)) {
    return 'Ministry of Health (BYT)';
  }
  if (/^FSC-C\d{6}$/i.test(normalizedCertNumber)) {
    return 'Forest Stewardship Council (FSC)';
  }
  return UNKNOWN_ISSUING_AUTHORITY;
}

/** Maps an extractor certification type to the `rate.product_certifications.cert_type` enum. */
export function mapCertificationTypeToDb(
  certType: ExtractedCertificationType
): DbProductCertificationType {
  return DB_CERTIFICATION_TYPE_MAP[certType];
}

/**
 * Maps an extracted identifier into a CHECK-compliant insert payload for
 * `rate.product_identifiers` (`provenance = 'open_catalog'`).
 */
export function mapExtractedIdentifierToDbRow(
  identifier: ExtractedProductIdentifier,
  anchor: {
    readonly master_product_id: string;
    readonly item_id?: string | null;
    readonly country_of_origin?: string | null;
    readonly source_url?: string | null;
  }
): ProductIdentifierDbInsertRow {
  return {
    master_product_id: anchor.master_product_id,
    item_id: anchor.item_id ?? null,
    identifier_type: identifier.identifier_type,
    identifier_value: identifier.identifier_value,
    normalized_value: identifier.normalized_value,
    market_code: identifier.market_code,
    gs1_prefix_country: identifier.gs1_prefix_country,
    country_of_origin: anchor.country_of_origin ?? null,
    provenance: DB_EXTRACTED_PROVENANCE,
    source_url: anchor.source_url ?? null,
  };
}

/**
 * Maps an extracted certification into a CHECK-compliant insert payload for
 * `rate.product_certifications` (`verification_status = 'format_valid'`,
 * `provenance = 'open_catalog'`).
 */
export function mapExtractedCertificationToDbRow(
  cert: ExtractedProductCertification,
  anchor: {
    readonly master_product_id?: string | null;
    readonly item_id?: string | null;
  }
): ProductCertificationDbInsertRow {
  return {
    master_product_id: anchor.master_product_id ?? null,
    item_id: anchor.item_id ?? null,
    cert_type: cert.db_cert_type,
    cert_number: cert.cert_number,
    issuing_authority: cert.issuing_authority,
    verification_status: DB_CERTIFICATION_VERIFICATION_STATUS,
    provenance: DB_EXTRACTED_PROVENANCE,
  };
}

// Unambiguous self-identifying Vietnamese regulatory tokens (ReDoS-safe bounded patterns)
const ATTP_REG_TOKEN_RE =
  /(?<![A-Z0-9/])(\d{1,6}\/\d{4}\/(?:ĐKSP|DKSP|ATTP-XNCB|ATTP-TNCB))(?![A-Z0-9/-])/giu;
const ATTP_REG_LABELED_RE =
  /(?<![\p{L}\d])(?:s[oố]\s{1,2}(?:[đd]ksp|gi[aấ]y\s{1,2}ti[eế]p\s{1,2}nh[aậ]n\s{1,2}[đd][aă]ng\s{1,2}k[yý]\s{1,2}b[aả]n\s{1,2}c[oô]ng\s{1,2}b[oố](?:\s{1,2}s[aả]n\s{1,2}ph[aẩ]m)?|ti[eế]p\s{1,2}nh[aậ]n\s{1,2}[đd][aă]ng\s{1,2}k[yý]\s{1,2}b[aả]n\s{1,2}c[oô]ng\s{1,2}b[oố](?:\s{1,2}s[aả]n\s{1,2}ph[aẩ]m)?|[đd][aă]ng\s{1,2}k[yý]\s{1,2}s[aả]n\s{1,2}ph[aẩ]m|xncb)|[đd]ksp)(?:[ \t]{0,2}[:#=-][ \t]{0,2}|[ \t]{1,2})([A-Z0-9Đ][A-Z0-9Đ._/-]{4,40})(?![A-Z0-9Đ/_-])/giu;

const ATTP_SELF_DECL_TOKEN_RE =
  /(?<![A-Z0-9/.-])(\d{1,5}\/\d{4}\/(?:(?:[A-Z0-9Đ]{2,16}[-/])?(?:ĐKCB|DKCB)|TCB|TNCB|CBPH))(?![A-Z0-9/-])/giu;
const ATTP_SELF_DECL_LABELED_RE =
  /(?<![\p{L}\d])(?:s[oố]\s{1,2}(?:tcb|[đd]kcb|(?:b[aả]n\s{1,2})?t[uự]\s{1,2}c[oô]ng\s{1,2}b[oố](?:\s{1,2}s[aả]n\s{1,2}ph[aẩ]m)?|gi[aấ]y\s{1,2}c[oô]ng\s{1,2}b[oố](?:\s{1,2}s[aả]n\s{1,2}ph[aẩ]m)?)|(?:(?:b[aả]n\s{1,2})?t[uự]|gi[aấ]y)\s{1,2}c[oô]ng\s{1,2}b[oố]\s{1,2}s[oố]|tcb|[đd]kcb)(?:[ \t]{0,2}[:#=-][ \t]{0,2}|[ \t]{1,2})([A-Z0-9Đ][A-Z0-9Đ._/-]{4,48})(?![A-Z0-9Đ/_-])/giu;
const VN_DRUG_REG_TOKEN_RE =
  /(?<![A-Z0-9/.-])((?:VN|VD|VS|QL[ĐD]B|GC)-\d{3,6}-\d{2})(?![A-Z0-9/-])/giu;
const VN_DRUG_REG_CONTEXT_RE =
  /(?<![\p{L}\d])(?:s[oố][^\S\r\n]{1,2}(?:[đd][aă]ng[^\S\r\n]{1,2}k[yý](?![^\S\r\n]{1,2}(?:kinh[^\S\r\n]{1,2}doanh|doanh[^\S\r\n]{1,2}nghi[eệ]p|b[aả]o[^\S\r\n]{1,2}h[aà]nh))(?:[^\S\r\n]{1,2}(?:thu[oố]c|l[uư]u[^\S\r\n]{1,2}h[aà]nh|s[aả]n[^\S\r\n]{1,2}ph[aẩ]m))?|gi[aấ]y[^\S\r\n]{1,2}(?:[đd][aă]ng[^\S\r\n]{1,2}k[yý]|ph[eé]p)[^\S\r\n]{1,2}l[uư]u[^\S\r\n]{1,2}h[aà]nh|[đd]k(?:[^\S\r\n]{1,2}(?:thu[oố]c|l[uư]u[^\S\r\n]{1,2}h[aà]nh))?)|s[đd]k)(?![\p{L}\d])(?:\)?[^\S\r\n]{0,2}[:#=-][^\S\r\n]{0,2}\(?|[^\S\r\n]{1,2}\(?)$/iu;
const VN_DRUG_REG_LIST_SEP_RE =
  /^(?:[^\S\r\n]{0,2}[,/&][^\S\r\n]{0,2}(?:(?:v[aà]|ho[aặ]c)[^\S\r\n]{1,2})?|[^\S\r\n]{1,2}(?:v[aà]|ho[aặ]c)[^\S\r\n]{1,2})$/iu;
const ATTP_SELF_DECL_COMPLETE_LABELED_TOKEN_RE =
  /^(?:\d{1,5}\/[A-Z0-9Đ._-]{2,24}\/(?:19|20)\d{2}|\d{1,5}\/(?:19|20)\d{2}\/[A-Z0-9Đ._-]{2,24})$/iu;

const COSMETIC_CBMP_TOKEN_RE =
  /(?<![A-Z0-9/])(\d{1,7}\/\d{2,4}\/CBMP-[A-ZĐ]{2,8})(?![A-Z0-9/-])/giu;
const COSMETIC_CBMP_LABELED_RE =
  /(?<![\p{L}\d])(?:s[oố]\s{1,2}(?:c[oô]ng\s{1,2}b[oố]\s{1,2}m[ỹĩ]\s{1,2}ph[aẩ]m|phi[eế]u\s{1,2}c[oô]ng\s{1,2}b[oố](?:\s{1,2}(?:s[aả]n\s{1,2}ph[aẩ]m\s{1,2})?m[ỹĩ]\s{1,2}ph[aẩ]m)?|cbmp)|cbmp)(?:[ \t]{0,2}[:#=-][ \t]{0,2}|[ \t]{1,2})([A-Z0-9Đ][A-Z0-9Đ._/-]{4,48})(?![A-Z0-9Đ/_-])/giu;

const QCVN_TOKEN_RE =
  /(?<![A-Z0-9/])(QCVN[ \t]{1,2}\d{1,3}(?:-\d{1,2})?:\d{4}\/[A-Z]{2,10})(?![A-Z0-9/-])/gi;
const ICT_LABELED_RE =
  /(?<![\p{L}\d])(?:(?:s[oố]\s{1,2})?(?:gi[aấ]y\s{1,2})?ch[uứ]ng\s{1,2}nh[aậ]n\s{1,2}h[oợ]p\s{1,2}quy\s{1,2}ict|(?:s[oố]\s{1,2}|m[aã]\s{1,2})?h[oợ]p\s{1,2}quy\s{1,2}ict|m[aã]\s{1,2}ict|ict\s{1,2}conformity)(?:[ \t]{0,2}s[oố][ \t]{0,2}[:#=-]?[ \t]{1,2}|[ \t]{0,2}[:#=-][ \t]{0,2})([A-Z0-9][A-Z0-9./:-]{4,48})(?![A-Z0-9/-])/giu;
const CR_LABELED_RE =
  /(?<![\p{L}\d])(?:(?:s[oố]\s{1,2})?(?:gi[aấ]y\s{1,2})?ch[uứ]ng\s{1,2}nh[aậ]n\s{1,2}h[oợ]p\s{1,2}quy(?:\s{1,2}cr)?|(?:s[oố]\s{1,2}|m[aã]\s{1,2}|d[aấ]u\s{1,2})?h[oợ]p\s{1,2}quy\s{1,2}cr|cr\s{1,2}conformity)(?:[ \t]{0,2}s[oố][ \t]{0,2}[:#=-]?[ \t]{1,2}|[ \t]{0,2}[:#=-][ \t]{0,2})([A-Z0-9][A-Z0-9./:-]{4,48})(?![A-Z0-9/-])/giu;

const IMPORT_PERMIT_LABELED_RE =
  /(?<![\p{L}\d])(?:(?:s[oố]\s{1,2})?(?:gi[aấ]y\s{1,2}ph[eé]p\s{1,2}nh[aậ]p\s{1,2}kh[aẩ]u|gpnk)|gi[aấ]y\s{1,2}ph[eé]p\s{1,2}nh[aậ]p\s{1,2}kh[aẩ]u\s{1,2}s[oố]|import\s{1,2}permit(?:\s{1,2}(?:no\.?|number))?)(?:[ \t]{0,2}[:#=-][ \t]{0,2}|[ \t]{1,2})([A-Z0-9Đ][A-Z0-9Đ._/-]{4,48})(?![A-Z0-9Đ/_-])/giu;

const TCCS_TOKEN_RE =
  /(?<![\p{L}\d])(TCCS\s{0,2}\d{1,4}:\d{4}(?:\/[A-Z0-9Đ][A-Z0-9Đ._-]{1,24})?)(?![\p{L}\d/-])/giu;
const TCCS_LABELED_RE =
  /(?<![\p{L}\d])(?:ti[eê]u\s{1,2}chu[aẩ]n\s{1,2}c[oơ]\s{1,2}s[oở]|s[oố]\s{1,2}tccs|tccs)\s{0,2}[:#=-]\s{0,2}((?:TCCS\s{0,2})?\d{1,4}:\d{4}(?:\/[A-Z0-9Đ][A-Z0-9Đ._-]{1,24})?)(?![\p{L}\d/-])/giu;

// ISO standards (strictly avoiding camera sensitivity like ISO 100 / ISO 6400 / ISO 12800
// and non-certification consumer/physical/IT specs such as watch water-resistance ISO 22810 / ISO 6425).
const EXCLUDED_NON_CERT_ISO_NUMBERS: ReadonlySet<string> = new Set([
  '22810', // Horology - Water-resistant watches (e.g. ISO 22810:2010)
  '2281', // Legacy watch water-resistance standard replaced by ISO 22810
  '6425', // Horology - Divers' watches
  '20653', // Road vehicles - Degrees of protection (IP code)
  '12232', // Photography - Digital still cameras - Exposure index / ISO speed
  '2813', // Paints and varnishes - Gloss value
  '9241', // Ergonomics of human-system interaction
  '13406', // Flat-panel visual display ergonomics
  '8601', // Date and time format
  '3166', // Country codes
  '4217', // Currency codes
  '8859', // Character encodings
  '10646', // Universal Coded Character Set
  '7810', // Identification cards - Physical characteristics
  '7816', // Identification cards - Integrated circuit cards
  '14443', // Contactless smart cards (NFC)
  '15693', // Vicinity cards (NFC/RFID)
]);
// Extract the numeric ISO standard identifier via an unanchored prefix match so
// dash-year spellings (e.g. ISO-22810-2010, ISO 6425-1996), alternative separators
// (ISO.22810-2010, ISO:6425-1996), or revision suffixes cannot bypass
// EXCLUDED_NON_CERT_ISO_NUMBERS. Bare numeric tokens require an ISO-shaped suffix
// so Vietnamese GMP certs (e.g. 6425/2024/ATTP-CNGMP, 6425-2024/ATTP-CNGMP) are
// not falsely excluded.
const ISO_NUMBER_EXTRACT_RE =
  /^(?:ISO(?:\/(?:IEC|TS|TR))?[\s_.:/-]?(\d{3,5})(?!\d)|(\d{3,5})(?:(?:[-_:]\d{1,4}){1,2}(?:\/(?:AMD|COR)\d{1,2})?)?$)/i;
const PURE_DATE_TOKEN_RE =
  /^(?:\d{1,2}[./-]\d{1,2}[./-](?:19|20)\d{2}|(?:19|20)\d{2}[./-]\d{1,2}[./-]\d{1,2})$/;
const ISO_YEAR_STANDARD_RE =
  /(?<![A-Z0-9/])(ISO(?:\/(?:IEC|TS|TR))?\s{1,2}\d{3,5}(?:-\d{1,2})?:\d{4})(?![A-Z0-9/-])/gi;
const ISO_KNOWN_CERT_NUMBER_RE =
  /(?<![A-Z0-9/])(ISO(?:\/(?:IEC|TS))?\s{1,2}(?:9001|14001|13485|22000|22716|45001|27001|17025|10993|50001|15378|16128|16949)(?:-(?:19|20)\d{2})?)(?![0-9:-])/gi;
const GMP_HACCP_LABELED_RE =
  /(?<![\p{L}\d])(?:(?:s[oố]\s{1,2})?(?:gi[aấ]y\s{1,2})?ch[uứ]ng\s{1,2}nh[aậ]n\s{1,2}(?:who[- ]?gmp|cgmp|gmp|haccp)|(?:who[- ]?gmp|cgmp|gmp|haccp)\s{1,2}(?:s[oố]|cert(?:ificate)?(?:\s{1,2}(?:no\.?|number))?))(?:[ \t]{0,2}s[oố][ \t]{0,2}[:#=-]?[ \t]{1,2}|[ \t]{0,2}[:#=-][ \t]{0,2}|[ \t]{1,2})([A-Z0-9Đ][A-Z0-9Đ._/:-]{4,48})(?![A-Z0-9Đ/_-])/giu;
const FSC_LICENSE_RE = /(?<![A-Z0-9/])(FSC[\s-]{1,2}C\d{6})(?![A-Z0-9])/gi;

const EMBEDDED_DIGIT_RUN_RE = /(?<![A-Za-z0-9])(\d(?:[\s.-]?\d){7,19})(?![A-Za-z0-9])/g;
// For certification numbers, also catch PII digit runs immediately preceded by a letter
// (e.g. A079092001233 or A123456789) while preserving trailing alphanumeric boundaries so
// genuine MIC/BTTTT ICT certificates such as A012345678924A04A2 are not falsely rejected.
const CERT_EMBEDDED_DIGIT_RUN_RE = /(?<![0-9])(\d(?:[\s.-]?\d){7,19})(?![A-Za-z0-9])/g;
const CERT_FALLBACK_STRUCTURED_TOKEN_RE = /^[A-Z0-9Đ][A-Z0-9Đ._/:-]{4,63}$/iu;
const CERT_FALLBACK_HAS_DELIMITER_RE = /[/:_-]/;
const ICT_ALPHANUMERIC_CERT_TOKEN_RE = /^[A-Z][A-Z0-9]{11,23}$/i;
const ISO_FALLBACK_TOKEN_RE =
  /^ISO(?:\/(?:IEC|TS|TR))?\s+(?:9001|14001|13485|22000|22716|45001|27001|17025|10993|50001|15378|16128|16949)(?:-\d{1,3})?[-:](?:19|20)\d{2}(?:\/[A-Z0-9._-]{1,24})?$/i;
// Structured company self-declaration numbers explicitly stored under a
// self-declaration attribute (e.g. "So Giay cong bo", "So tu cong bo"):
// - "08.2025 - HK/Cordyceps Gold" (compact uppercase entity code + up to 3 TitleCase/uppercase tokens)
// - "03/PROFA/2024", "01/CONG TY ABC/2024" (up to 3 uppercase/alphanumeric tokens)
// Case-sensitive token caps reject lowercase Vietnamese marketing/placeholder prose.
const SELF_DECL_SEQ_YEAR_PREFIX_RE =
  /^\d{1,5}[./-](?:19|20)\d{2}[ \t]{0,2}-[ \t]{0,2}[\p{Lu}0-9][\p{Lu}0-9._-]{0,15}\/[\p{Lu}0-9][\p{L}0-9._-]{0,19}(?: [\p{Lu}0-9][\p{L}0-9._-]{0,19}){0,2}$/u;
const SELF_DECL_SEQ_ENTITY_YEAR_RE =
  /^\d{1,5}\/[\p{Lu}0-9][\p{Lu}0-9._-]{0,15}(?: [\p{Lu}0-9][\p{Lu}0-9._-]{0,15}){0,2}\/(?:19|20)\d{2}$/u;
const CERT_FALLBACK_SENTINEL_RE =
  /(?<![\p{L}\d])(?:(?:[đd]ang\s{1,2})?c[aậ]p\s{1,2}nh[aậ]t|ch[uư]a\s{1,2}(?:c[oó]|c[aậ]p\s{1,2}nh[aậ]t|r[oõ])|kh[oô]ng\s{1,2}(?:c[oó]|r[oõ])|li[eê]n\s{1,2}h[eệ]|updating|unknown|n\/?a)(?![\p{L}\d])/iu;

function classifySensitiveDigitRun(
  text: string,
  scanLetterPrefixedDigits = false
): IdentifierRejectionReason | null {
  if (IMEI_VALUE_PREFIX_RE.test(text)) {
    return 'imei_rejected';
  }
  if (MST_CCCD_VALUE_PREFIX_RE.test(text) || VN_BRANCH_MST_FORMAT_RE.test(text)) {
    return 'pii_mst_cccd_rejected';
  }
  if (SERIAL_VALUE_PREFIX_RE.test(text)) {
    return 'serial_rejected';
  }
  if (
    PHONE_VALUE_PREFIX_RE.test(text) ||
    INTL_PHONE_PREFIX_RE.test(text) ||
    VN_INTL_PHONE_RE.test(text) ||
    DOT_PHONE_FORMAT_RE.test(text)
  ) {
    return 'phone_rejected';
  }

  const runRe = scanLetterPrefixedDigits ? CERT_EMBEDDED_DIGIT_RUN_RE : EMBEDDED_DIGIT_RUN_RE;
  runRe.lastIndex = 0;
  let count = 0;
  let match: RegExpExecArray | null;
  while ((match = runRe.exec(text)) !== null) {
    count += 1;
    if (count > MAX_REGEX_MATCHES) break;
    const rawRun = match[1];
    if (!rawRun) continue;
    if (VN_BRANCH_MST_FORMAT_RE.test(rawRun)) {
      return 'pii_mst_cccd_rejected';
    }
    if (DOT_PHONE_FORMAT_RE.test(rawRun)) {
      return 'phone_rejected';
    }
    const digits = rawRun.replace(/[\s.-]+/g, '');
    if (digits.length === 15 || digits.length === 16) {
      return 'imei_rejected';
    }
    if (
      VN_HOTLINE_8_RE.test(digits) ||
      VN_MOBILE_10_RE.test(digits) ||
      VN_LANDLINE_10_11_RE.test(digits)
    ) {
      return 'phone_rejected';
    }
    if (digits.length === 9 || digits.length === 12) {
      return 'pii_mst_cccd_rejected';
    }
  }
  return null;
}

function containsSensitiveDigitRun(text: string, scanLetterPrefixedDigits = false): boolean {
  return classifySensitiveDigitRun(text, scanLetterPrefixedDigits) !== null;
}

function isValidCertFallbackToken(certType: ExtractedCertificationType, value: string): boolean {
  const trimmed = sanitizeText(value, MAX_CERT_NUMBER_LENGTH);
  if (!trimmed) return false;
  if (certType === 'attp_self_declaration' && VN_DRUG_REG_EXACT_RE.test(trimmed)) {
    return false;
  }
  if (
    CERT_FALLBACK_STRUCTURED_TOKEN_RE.test(trimmed) &&
    CERT_FALLBACK_HAS_DELIMITER_RE.test(trimmed) &&
    /[0-9]/.test(trimmed)
  ) {
    return true;
  }
  if (
    certType === 'ict_conformity' &&
    ICT_ALPHANUMERIC_CERT_TOKEN_RE.test(trimmed) &&
    /[0-9]/.test(trimmed) &&
    /[A-Z].*[A-Z]/i.test(trimmed)
  ) {
    return true;
  }
  if (certType === 'iso_standard' && ISO_FALLBACK_TOKEN_RE.test(trimmed)) {
    return true;
  }
  if (
    certType === 'attp_self_declaration' &&
    /\p{L}/u.test(trimmed) &&
    !CERT_FALLBACK_SENTINEL_RE.test(trimmed) &&
    (SELF_DECL_SEQ_YEAR_PREFIX_RE.test(trimmed) || SELF_DECL_SEQ_ENTITY_YEAR_RE.test(trimmed))
  ) {
    return true;
  }
  return false;
}

function normalizeCertNumber(raw: string): string | null {
  const cleaned = sanitizeText(raw, MAX_CERT_NUMBER_LENGTH)
    .replace(/\s+/g, ' ')
    .replace(/[.,;)]+$/g, '')
    .trim();
  if (!cleaned || cleaned.length < 4 || cleaned.length > MAX_CERT_NUMBER_LENGTH) {
    return null;
  }
  if (!/[0-9]/.test(cleaned)) return null;
  if (PURE_DATE_TOKEN_RE.test(cleaned)) return null;
  // Never accept pure-digit PII (9-digit CMND, 10-digit MST/mobile, 11-digit landline,
  // 12-digit CCCD/personal MST, 15/16-digit IMEI) or embedded phone/PII digit runs.
  const digitsOnly = cleaned.replace(/[\s.-]+/g, '');
  if (PURE_DIGITS_RE.test(digitsOnly)) {
    if (
      digitsOnly.length === 9 ||
      digitsOnly.length === 10 ||
      digitsOnly.length === 11 ||
      digitsOnly.length === 12 ||
      digitsOnly.length === 15 ||
      digitsOnly.length === 16 ||
      VN_HOTLINE_8_RE.test(digitsOnly)
    ) {
      return null;
    }
  }
  if (containsSensitiveDigitRun(cleaned, true)) return null;
  return cleaned.toUpperCase();
}

function normalizeIsoOrFscCert(raw: string): string | null {
  const base = normalizeCertNumber(raw);
  if (!base) return null;
  if (base.startsWith('FSC')) {
    return base.replace(/^FSC[\s-]+/, 'FSC-');
  }
  const normalized = base.replace(/^ISO(\/(?:IEC|TS|TR))?(?:[\s_.:-]+|\/(?=\d))/, 'ISO$1 ');
  const isoMatch = ISO_NUMBER_EXTRACT_RE.exec(normalized);
  const isoNumber = isoMatch?.[1] ?? isoMatch?.[2];
  if (isoNumber && EXCLUDED_NON_CERT_ISO_NUMBERS.has(isoNumber)) {
    return null;
  }
  // Canonicalize ISO dash-year spellings (e.g. ISO 9001-2015 -> ISO 9001:2015) so
  // dash and colon forms of the same standard dedupe onto one gmp_haccp_iso row.
  if (/^ISO(?:\/(?:IEC|TS|TR))? \d{3,5}(?:-\d{1,3})?-(?:19|20)\d{2}(?:\/|$)/i.test(normalized)) {
    return normalized.replace(/-(19\d{2}|20\d{2})(?=\/|$)/, ':$1');
  }
  return normalized;
}

function normalizeTccsCert(raw: string): string | null {
  const base = normalizeCertNumber(raw);
  if (!base) return null;
  if (base.startsWith('TCCS')) {
    return base.replace(/^TCCS\s*/, 'TCCS ');
  }
  return `TCCS ${base}`;
}

type AddCertStatus = 'added' | 'duplicate' | 'rejected';

function addCert(
  certs: ExtractedProductCertification[],
  seen: Set<string>,
  certType: ExtractedCertificationType,
  rawNumber: string,
  options?: {
    readonly authorityOverride?: string;
    readonly dbCertTypeOverride?: DbProductCertificationType;
  }
): AddCertStatus {
  let normalized: string | null;
  if (certType === 'iso_standard') {
    normalized = normalizeIsoOrFscCert(rawNumber);
  } else if (certType === 'tccs') {
    normalized = normalizeTccsCert(rawNumber);
  } else {
    normalized = normalizeCertNumber(rawNumber);
  }
  if (!normalized) return 'rejected';

  const isFsc = /^FSC-C\d{6}$/i.test(normalized);
  const dbCertType: DbProductCertificationType =
    options?.dbCertTypeOverride ?? (isFsc ? 'other' : mapCertificationTypeToDb(certType));

  // Dedupe on the exact DB unique key (db_cert_type + upper(cert_number)) so
  // shared DB buckets such as cr_conformity + ict_conformity -> vn_cr_ict never
  // emit duplicate rows that violate uq_rate_product_certifications_anchor_type_num.
  const dedupeKey = `${dbCertType}:${normalized.toUpperCase()}`;
  if (seen.has(dedupeKey)) return 'duplicate';
  seen.add(dedupeKey);

  certs.push({
    cert_type: certType,
    db_cert_type: dbCertType,
    cert_number: normalized,
    issuing_authority: options?.authorityOverride ?? inferEvidencedIssuingAuthority(normalized),
    verification_status: EXTRACTOR_VERIFICATION_STATUS,
    db_verification_status: DB_CERTIFICATION_VERIFICATION_STATUS,
    source: EXTRACTOR_SOURCE,
    db_provenance: DB_EXTRACTED_PROVENANCE,
  });
  return 'added';
}

function extractCertsFromFreeText(
  text: string,
  certs: ExtractedProductCertification[],
  seen: Set<string>,
  options?: { readonly allowUnlabeledDrugReg?: boolean }
): boolean {
  if (!text) return false;
  let matchedExplicitToken = false;

  const recordCert = (
    certType: ExtractedCertificationType,
    rawNumber: string,
    options?: {
      readonly authorityOverride?: string;
      readonly dbCertTypeOverride?: DbProductCertificationType;
    }
  ): void => {
    const status = addCert(certs, seen, certType, rawNumber, options);
    if (status === 'added' || status === 'duplicate') {
      matchedExplicitToken = true;
    }
  };

  const scan = (regex: RegExp, onMatch: (captured: string) => void): void => {
    regex.lastIndex = 0;
    let count = 0;
    let match: RegExpExecArray | null;
    while ((match = regex.exec(text)) !== null) {
      count += 1;
      if (count > MAX_REGEX_MATCHES) break;
      const captured = match[1];
      if (captured) onMatch(captured);
    }
  };

  // 1. Self-identifying ATTP registration & cosmetic tokens first
  scan(ATTP_REG_TOKEN_RE, token => recordCert('attp_registration', token));
  scan(ATTP_REG_LABELED_RE, token => {
    if (/CBMP-/i.test(token)) {
      recordCert('cosmetic_notification', token);
    } else if (/\/(?:TCB|TNCB|CBPH|(?:[A-Z0-9Đ]{2,16}[-/])?(?:ĐKCB|DKCB))$/iu.test(token)) {
      recordCert('attp_self_declaration', token);
    } else if (VN_DRUG_REG_EXACT_RE.test(token)) {
      recordCert('attp_registration', token, {
        authorityOverride: 'Drug Administration of Vietnam (DAV)',
        dbCertTypeOverride: 'other',
      });
    } else {
      recordCert('attp_registration', token);
    }
  });

  // 2. Self-declaration (TCB / DKCB / company self-declaration)
  scan(ATTP_SELF_DECL_TOKEN_RE, token => recordCert('attp_self_declaration', token));
  scan(ATTP_SELF_DECL_LABELED_RE, token => {
    const cleanToken = token.replace(/[.,;)]+$/g, '');
    if (/\/(?:ĐKSP|DKSP)$/iu.test(cleanToken)) {
      recordCert('attp_registration', cleanToken);
    } else if (/CBMP-/i.test(cleanToken)) {
      recordCert('cosmetic_notification', cleanToken);
    } else if (
      /\/(?:TCB|TNCB|CBPH|(?:[A-Z0-9Đ]{2,16}[-/])?(?:ĐKCB|DKCB))$/iu.test(cleanToken) ||
      ATTP_SELF_DECL_COMPLETE_LABELED_TOKEN_RE.test(cleanToken)
    ) {
      recordCert('attp_self_declaration', cleanToken);
    }
  });

  // 3. Cosmetic product notification (CBMP)
  scan(COSMETIC_CBMP_TOKEN_RE, token => recordCert('cosmetic_notification', token));
  scan(COSMETIC_CBMP_LABELED_RE, token => {
    if (token.includes('/')) {
      recordCert('cosmetic_notification', token);
    }
  });

  // 4. QCVN standards (split MIC/BTTTT -> ict_conformity, others -> cr_conformity)
  scan(QCVN_TOKEN_RE, token => {
    const normalized = token.replace(/\s+/g, ' ').toUpperCase();
    if (normalized.endsWith('/BTTTT')) {
      recordCert('ict_conformity', normalized);
    } else {
      recordCert('cr_conformity', normalized);
    }
  });

  // 5. Labeled ICT & CR certificate numbers
  scan(ICT_LABELED_RE, token => {
    if (/^QCVN/i.test(token)) return;
    recordCert('ict_conformity', token);
  });
  scan(CR_LABELED_RE, token => {
    if (/^QCVN/i.test(token)) return;
    if (/^ICT/i.test(token)) {
      recordCert('ict_conformity', token);
      return;
    }
    recordCert('cr_conformity', token);
  });

  // 6. Import permits
  scan(IMPORT_PERMIT_LABELED_RE, token => recordCert('import_permit', token));

  // 7. TCCS basic standards
  scan(TCCS_TOKEN_RE, token => recordCert('tccs', token));
  scan(TCCS_LABELED_RE, token => recordCert('tccs', token));

  // 8. ISO, numbered GMP/HACCP/WHO-GMP/cGMP, & FSC standards
  scan(ISO_YEAR_STANDARD_RE, token => recordCert('iso_standard', token));
  scan(ISO_KNOWN_CERT_NUMBER_RE, token => {
    // Avoid duplicating e.g. "ISO 9001" if "ISO 9001:2015" or "ISO 9001-2015" was already extracted.
    const normalized = normalizeIsoOrFscCert(token);
    if (!normalized) return;
    const colonPrefix = `${normalized}:`;
    const dashPrefix = `${normalized}-`;
    const alreadyHasYearVersion = certs.some(
      c =>
        c.cert_type === 'iso_standard' &&
        (c.cert_number.startsWith(colonPrefix) || c.cert_number.startsWith(dashPrefix))
    );
    if (alreadyHasYearVersion) {
      matchedExplicitToken = true;
    } else {
      recordCert('iso_standard', normalized);
    }
  });
  scan(GMP_HACCP_LABELED_RE, token => {
    if (isValidCertFallbackToken('iso_standard', token)) {
      recordCert('iso_standard', token);
    }
  });
  scan(FSC_LICENSE_RE, token =>
    recordCert('iso_standard', token, {
      authorityOverride: 'Forest Stewardship Council (FSC)',
      dbCertTypeOverride: 'other',
    })
  );

  // 9. Vietnam Drug Administration (DAV) drug registration numbers (VN-, VD-, VS-, QLDB-, GC-)
  // Require either an explicit drug-registration attribute context or direct binding to
  // a same-line Vietnamese registration label ("So dang ky", "SDK") so unrelated prose,
  // clause breaks, or appliance model codes like GC-0245-16 / VS-1234-21 are never
  // misclassified as DAV drugs.
  VN_DRUG_REG_TOKEN_RE.lastIndex = 0;
  let drugRegMatches = 0;
  let prevDrugRegEnd = -1;
  let drugRegMatch: RegExpExecArray | null;
  while ((drugRegMatch = VN_DRUG_REG_TOKEN_RE.exec(text)) !== null) {
    drugRegMatches += 1;
    if (drugRegMatches > MAX_REGEX_MATCHES) break;
    const token = drugRegMatch[1];
    if (!token) continue;
    let hasDrugContext = options?.allowUnlabeledDrugReg === true;
    if (!hasDrugContext && prevDrugRegEnd >= 0 && drugRegMatch.index - prevDrugRegEnd <= 16) {
      const gap = text.slice(prevDrugRegEnd, drugRegMatch.index);
      hasDrugContext = VN_DRUG_REG_LIST_SEP_RE.test(gap);
    }
    if (!hasDrugContext) {
      const lastNewline = text.lastIndexOf('\n', drugRegMatch.index);
      const windowStart = Math.max(lastNewline + 1, drugRegMatch.index - 80);
      const linePrefix = text.slice(windowStart, drugRegMatch.index);
      hasDrugContext = VN_DRUG_REG_CONTEXT_RE.test(linePrefix);
    }
    if (!hasDrugContext) {
      prevDrugRegEnd = -1;
      continue;
    }
    prevDrugRegEnd = drugRegMatch.index + drugRegMatch[0].length;
    recordCert('attp_registration', token, {
      authorityOverride: 'Drug Administration of Vietnam (DAV)',
      dbCertTypeOverride: 'other',
    });
  }

  return matchedExplicitToken;
}

// ---------------------------------------------------------------------------
// Attribute normalization & field classification
// ---------------------------------------------------------------------------

interface NormalizedAttributeEntry {
  readonly rawName: string;
  readonly foldedName: string;
  readonly rawValue: string;
  readonly wasNumeric: boolean;
}

const BARCODE_ATTR_NAMES: ReadonlySet<string> = new Set([
  'gtin',
  'gtin14',
  'gtin-14',
  'gtin13',
  'gtin-13',
  'gtin12',
  'gtin-12',
  'gtin8',
  'gtin-8',
  'ean',
  'ean13',
  'ean-13',
  'ean8',
  'ean-8',
  'upc',
  'upc-a',
  'upca',
  'jan',
  'jan code',
  'barcode',
  'bar code',
  'ma vach',
  'ma vach san pham',
  'ma gtin',
  'ma ean',
  'ma upc',
  'ma jan',
]);

const MPN_ATTR_NAMES: ReadonlySet<string> = new Set([
  'mpn',
  'brand_mpn',
  'brand mpn',
  'part number',
  'part-number',
  'partnumber',
  'part no',
  'part no.',
  'part-no',
  'p/n',
  'manufacturer part number',
  'model',
  'model number',
  'model code',
  'ma model',
  'ma part',
  'ma san pham',
  'ma hieu',
  'ma may',
  'ma nha san xuat',
]);

const MARKET_CODE_ATTR_NAMES: ReadonlySet<string> = new Set([
  'market_code',
  'market code',
  'ma thi truong',
  'ma vung',
  'phien ban thi truong',
  'phien ban',
  'region code',
]);

const ORIGIN_ATTR_NAMES: ReadonlySet<string> = new Set([
  'xuat xu',
  'xuat xu (made in)',
  'xuat xu san pham',
  'xuat xu hang hoa',
  'noi san xuat',
  'nuoc san xuat',
  'quoc gia san xuat',
  'san xuat tai',
  'made in',
  'country of origin',
  'origin',
  'origin country',
  'origin_country',
  'custom:origin_country',
  'custom_fields.origin_country',
]);

const LISTING_BRAND_ATTR_NAMES: ReadonlySet<string> = new Set([
  'brand',
  'brand name',
  'brand_name',
  'thuong hieu',
  'ten thuong hieu',
  'nhan hieu',
  'nhan hang',
  'hang',
]);

const BRAND_STOP_TOKENS: ReadonlySet<string> = new Set([
  'inc',
  'corp',
  'corporation',
  'co',
  'ltd',
  'llc',
  'limited',
  'gmbh',
  'ag',
  'sa',
  'group',
  'company',
  'international',
  'global',
  'electronics',
  'electronic',
  'technology',
  'technologies',
  'official',
  'store',
  'shop',
  'vn',
  'vietnam',
  'vina',
  'chinh',
  'hang',
]);

interface NormalizedBrandIdentity {
  readonly tokens: readonly string[];
  readonly compact: string;
}

function normalizeBrandForComparison(raw: unknown): NormalizedBrandIdentity | null {
  const cleaned = sanitizeText(raw, MAX_ATTR_VALUE_LENGTH);
  if (!cleaned) return null;
  const folded = foldDiacritics(cleaned);
  const rawTokens = folded.split(/[^a-z0-9]+/).filter(Boolean);
  if (rawTokens.length === 0) return null;
  const coreTokens = rawTokens.filter(token => !BRAND_STOP_TOKENS.has(token));
  const tokens = coreTokens.length > 0 ? coreTokens : rawTokens;
  const compact = tokens.join('');
  if (!compact) return null;
  return { tokens, compact };
}

function areBrandsCompatible(
  expected: NormalizedBrandIdentity,
  listing: NormalizedBrandIdentity
): boolean {
  if (expected.compact === listing.compact) return true;
  if (
    expected.compact.length >= 2 &&
    expected.tokens.every(token => listing.tokens.includes(token))
  ) {
    return true;
  }
  if (
    listing.compact.length >= 2 &&
    listing.tokens.every(token => expected.tokens.includes(token))
  ) {
    return true;
  }
  if (expected.compact.length >= 4 && listing.compact.startsWith(expected.compact)) {
    return true;
  }
  if (listing.compact.length >= 4 && expected.compact.startsWith(listing.compact)) {
    return true;
  }
  return false;
}

function detectListingBrandMismatch(
  expectedBrandRaw: string | null | undefined,
  attrs: readonly NormalizedAttributeEntry[]
): boolean {
  if (typeof expectedBrandRaw !== 'string' || isUnknownBrand(expectedBrandRaw)) {
    return false;
  }
  const expectedBrandTokens = normalizeBrandForComparison(expectedBrandRaw);

  let sawConcreteListingBrand = false;
  for (const attr of attrs) {
    if (!LISTING_BRAND_ATTR_NAMES.has(attr.foldedName)) continue;
    // Skip unknown placeholders ("Others", "ODM", "No Brand", "Không xác định")
    // and non-brand marketplace/storefront phrases ("Hàng chính hãng", "Tiki Trading").
    const concreteListingBrand = resolveOfferBrandForMatch(undefined, attr.rawValue);
    if (!concreteListingBrand) continue;
    sawConcreteListingBrand = true;
    // Reuse the canonical entity-matcher brand alias & family guard first
    // (e.g. Redmi/POCO -> Xiaomi, Hewlett-Packard -> HP, ROG -> ASUS, Alienware -> Dell).
    if (!brandsConflict(concreteListingBrand, expectedBrandRaw)) {
      return false;
    }
    const listingBrandTokens = normalizeBrandForComparison(concreteListingBrand);
    if (
      expectedBrandTokens &&
      listingBrandTokens &&
      areBrandsCompatible(expectedBrandTokens, listingBrandTokens)
    ) {
      return false;
    }
  }
  return sawConcreteListingBrand;
}

function isBrandOriginAttr(foldedName: string): boolean {
  return /(?:thuong\s{0,2}hieu|brand)/i.test(foldedName);
}

function isDrugRegistrationAttrName(foldedName: string): boolean {
  if (/(?:kinh\s{1,2}doanh|doanh\s{1,2}nghiep|bao\s{1,2}hanh)/.test(foldedName)) {
    return false;
  }
  return /^(?:so\s{1,2}dang\s{1,2}ky(?:\s{1,2}(?:thuoc|luu\s{1,2}hanh|san\s{1,2}pham))?|so\s{1,2}giay\s{1,2}(?:dang\s{1,2}ky|phep)\s{1,2}luu\s{1,2}hanh|sdk)$/.test(
    foldedName
  );
}

function classifyCertAttributeName(foldedName: string): ExtractedCertificationType | null {
  if (
    /(?:dksp|dang\s{1,2}ky\s{1,2}ban\s{1,2}cong\s{1,2}bo|dang\s{1,2}ky\s{1,2}san\s{1,2}pham|xncb)/.test(
      foldedName
    )
  ) {
    return 'attp_registration';
  }
  if (/(?:tu\s{1,2}cong\s{1,2}bo|so\s{1,2}tcb|\btcb\b|\bdkcb\b)/.test(foldedName)) {
    return 'attp_self_declaration';
  }
  if (/(?:cbmp|cong\s{1,2}bo\s{1,2}my\s{1,2}pham|phieu\s{1,2}cong\s{1,2}bo)/.test(foldedName)) {
    return 'cosmetic_notification';
  }
  if (
    /(?:hop\s{1,2}quy\s{1,2}ict|chung\s{1,2}nhan\s{1,2}ict|ma\s{1,2}ict|\bict\b)/.test(foldedName)
  ) {
    return 'ict_conformity';
  }
  if (/(?:hop\s{1,2}quy|chung\s{1,2}nhan\s{1,2}cr|qcvn)/.test(foldedName)) {
    return 'cr_conformity';
  }
  if (/(?:giay\s{1,2}phep\s{1,2}nhap\s{1,2}khau|\bgpnk\b|import\s{1,2}permit)/.test(foldedName)) {
    return 'import_permit';
  }
  if (/(?:tieu\s{1,2}chuan\s{1,2}co\s{1,2}so|\btccs\b)/.test(foldedName)) {
    return 'tccs';
  }
  if (
    /(?:chung\s{1,2}nhan\s{1,2}iso|tieu\s{1,2}chuan\s{1,2}iso|\bfsc\b|iso\s{1,2}standard|(?:chung\s{1,2}nhan\s{1,2}|so\s{1,2})?(?:who[- ]?gmp|cgmp|\bgmp\b|\bhaccp\b))/.test(
      foldedName
    )
  ) {
    return 'iso_standard';
  }
  if (/giay\s{1,2}cong\s{1,2}bo(?!\s{1,2}hop\s{1,2}(?:quy|chuan))/.test(foldedName)) {
    return 'attp_self_declaration';
  }
  return null;
}

const NESTED_SPEC_CONTAINER_KEYS: ReadonlySet<string> = new Set([
  'custom_fields',
  'customfields',
  'specs',
]);
const FORBIDDEN_NESTED_KEYS: ReadonlySet<string> = new Set([
  '__proto__',
  'constructor',
  'prototype',
]);

function collectAttributes(input: ProductOriginExtractionInput): NormalizedAttributeEntry[] {
  const out: NormalizedAttributeEntry[] = [];
  const pushEntry = (rawName: unknown, rawValue: unknown): boolean => {
    const name = sanitizeText(rawName, MAX_ATTR_NAME_LENGTH);
    if (!name) return false;
    let valueStr = '';
    let wasNumeric = false;
    if (typeof rawValue === 'string') {
      valueStr = sanitizeText(rawValue, MAX_ATTR_VALUE_LENGTH);
    } else if (typeof rawValue === 'number' && Number.isFinite(rawValue)) {
      valueStr = String(rawValue);
      wasNumeric = true;
    }
    if (!valueStr) return false;
    out.push({
      rawName: name,
      foldedName: foldDiacritics(name).replace(/\s*:\s*$/, ''),
      rawValue: valueStr,
      wasNumeric,
    });
    return true;
  };

  const pushRecordEntries = (
    record: Record<string, unknown>,
    flatBudget: number,
    nestedBudgetPerContainer: number
  ): void => {
    let flatCount = 0;
    const nestedCountsByContainer = new Map<string, number>();
    const processedNestedKeys = new Set<string>();

    const collectNestedContainer = (
      containerKey: string,
      normalizedContainerKey: string,
      containerVal: unknown
    ): void => {
      const currentNestedCount = nestedCountsByContainer.get(normalizedContainerKey) ?? 0;
      if (currentNestedCount >= nestedBudgetPerContainer) return;
      if (!isPlainRecord(containerVal)) return;
      processedNestedKeys.add(containerKey);
      let nestedCount = currentNestedCount;
      let nestedScanned = 0;
      for (const nestedKey in containerVal) {
        if (!Object.prototype.hasOwnProperty.call(containerVal, nestedKey)) continue;
        if (nestedCount >= nestedBudgetPerContainer || nestedScanned >= MAX_RECORD_KEY_SCAN) break;
        nestedScanned += 1;
        if (FORBIDDEN_NESTED_KEYS.has(nestedKey)) continue;
        if (pushEntry(nestedKey, containerVal[nestedKey])) {
          nestedCount += 1;
        }
      }
      nestedCountsByContainer.set(normalizedContainerKey, nestedCount);
    };

    // Prioritize canonical nested containers (custom_fields, customfields, specs) via
    // O(1) own-property lookup with independent per-container budgets so neither flat
    // keys nor a large custom_fields object can starve specs (or vice versa).
    for (const canonicalKey of NESTED_SPEC_CONTAINER_KEYS) {
      if (Object.prototype.hasOwnProperty.call(record, canonicalKey)) {
        collectNestedContainer(canonicalKey, canonicalKey, record[canonicalKey]);
      }
    }

    let keysScanned = 0;
    for (const k in record) {
      if (!Object.prototype.hasOwnProperty.call(record, k)) continue;
      if (keysScanned >= MAX_RECORD_KEY_SCAN) break;
      keysScanned += 1;
      if (FORBIDDEN_NESTED_KEYS.has(k) || processedNestedKeys.has(k)) continue;
      const v = record[k];
      const normalizedKey = k.trim().toLowerCase();
      if (NESTED_SPEC_CONTAINER_KEYS.has(normalizedKey) && isPlainRecord(v)) {
        collectNestedContainer(k, normalizedKey, v);
        continue;
      }
      if (flatCount < flatBudget && pushEntry(k, v)) {
        flatCount += 1;
      }
    }
  };

  if (Array.isArray(input.attributes)) {
    let attrCount = 0;
    let scanned = 0;
    for (const entry of input.attributes) {
      if (attrCount >= MAX_ATTR_COUNT || scanned >= MAX_RECORD_KEY_SCAN) break;
      scanned += 1;
      if (!entry || typeof entry !== 'object') continue;
      const rec = entry as unknown as Record<string, unknown>;
      if (pushEntry(rec.name, rec.value)) {
        attrCount += 1;
      }
    }
  } else if (isPlainRecord(input.attributes)) {
    pushRecordEntries(input.attributes, MAX_ATTR_COUNT, MAX_NESTED_SPEC_ATTR_COUNT);
  }

  // Give `specifications` and its nested containers their own isolated bounded budget
  // so listings with >= MAX_ATTR_COUNT flat attributes never starve them.
  if (isPlainRecord(input.specifications)) {
    pushRecordEntries(input.specifications, MAX_SPEC_ATTR_COUNT, MAX_NESTED_SPEC_ATTR_COUNT);
  }

  return out;
}

// ---------------------------------------------------------------------------
// Free-text labeled GTIN and Origin extractors
// ---------------------------------------------------------------------------

const LABELED_BARCODE_IN_TEXT_RE =
  /(?<![\p{L}\d])(?:gtin(?:-?(?:8|12|13|14))?|ean(?:-?(?:8|13))?|upc(?:-?a)?|jan(?:[ \t]{1,2}code)?|barcode|bar[ \t]{1,2}code|m[aã][ \t]{1,2}(?:v[aạ]ch|gtin|ean|upc|jan))[ \t]{0,2}[:#=-][ \t]{0,2}([0-9]{1,20}(?:[ -][0-9]{1,20}){0,5})(?![0-9])/giu;

const LABELED_ORIGIN_IN_TEXT_RE =
  /(?<![\p{L}\d])(?:xu[aấ]t[ \t]{1,2}x[uứ](?:[ \t]{1,2}(?:s[aả]n[ \t]{1,2}ph[aẩ]m|h[aà]ng[ \t]{1,2}h[oó]a))?|n[oơ]i[ \t]{1,2}s[aả]n[ \t]{1,2}xu[aấ]t|n[uư][oơớ]c[ \t]{1,2}s[aả]n[ \t]{1,2}xu[aấ]t|qu[oố]c[ \t]{1,2}gia[ \t]{1,2}s[aả]n[ \t]{1,2}xu[aấ]t|s[aả]n[ \t]{1,2}xu[aấ]t[ \t]{1,2}t[aạ]i|l[aắ]p[ \t]{1,2}r[aá]p[ \t]{1,2}t[aạ]i|made[ \t]{1,2}in|manufactured[ \t]{1,2}in|assembled[ \t]{1,2}in|product[ \t]{1,2}of|country[ \t]{1,2}of[ \t]{1,2}origin)(?:[ \t]{0,2}[:=-][ \t]{0,2}|[ \t]{1,2})([^\n.;|()]{1,64})/giu;

const BRAND_ORIGIN_PREFIX_GUARD_RE =
  /(?:xu[aấ]t[ \t]{1,2}x[uứ][ \t]{1,2}th[uư][oơ]ng[ \t]{1,2}hi[eệ]u|brand[ \t]{1,2}origin)/iu;

const SENSITIVE_TEXT_SCAN_RULES: ReadonlyArray<readonly [RegExp, IdentifierRejectionReason]> = [
  [
    /(?<![\p{L}\d])(?:imeisv|imei[ \t]{0,2}[12]?|meid)[ \t]{0,2}[:#=-][ \t]{0,2}([0-9]{1,20}(?:[ -][0-9]{1,20}){0,5})(?![0-9])/giu,
    'imei_rejected',
  ],
  [
    /(?<![\p{L}\d])(?:mst|m[aã][ \t]{1,2}s[oố][ \t]{1,2}thu[eế]|cccd|cmnd|c[aă]n[ \t]{1,2}c[uư][oớ]c(?:[ \t]{1,2}c[oô]ng[ \t]{1,2}d[aâ]n)?|s[oố][ \t]{1,2}[đd][iị]nh[ \t]{1,2}danh)(?:[ \t]{1,2}(?:c[aá][ \t]{1,2}nh[aâ]n|h[oộ][ \t]{1,2}kinh[ \t]{1,2}doanh|ch[uủ][ \t]{1,2}h[oộ]|doanh[ \t]{1,2}nghi[eệ]p))?[ \t]{0,2}[:#=-][ \t]{0,2}([0-9]{1,16}(?:[ -][0-9]{1,16}){0,4})(?![0-9])/giu,
    'pii_mst_cccd_rejected',
  ],
  [
    /(?<![\p{L}\d])(?:serial(?:[ \t]{1,2}(?:no\.?|number))?|s\/n|s[oố][ \t]{1,2}s[eê]-?ri)[ \t]{0,2}[:#=-][ \t]{0,2}([A-Za-z0-9-]{5,32})(?![A-Za-z0-9-])/giu,
    'serial_rejected',
  ],
];

/**
 * Extracts only Vietnamese regulatory certifications from structured specs
 * and PDP text. Every returned certification is tagged with
 * `verification_status: 'unverified'` and `source: 'crawler_extracted'`.
 */
export function extractRegulatoryCertifications(
  input: ProductOriginExtractionInput
): readonly ExtractedProductCertification[] {
  const certs: ExtractedProductCertification[] = [];
  const seen = new Set<string>();
  const attrs = collectAttributes(input);

  for (const attr of attrs) {
    if (classifySensitiveContext(attr.foldedName) !== null) {
      continue;
    }
    const explicitType = classifyCertAttributeName(attr.foldedName);
    const allowUnlabeledDrugReg =
      isDrugRegistrationAttrName(attr.foldedName) || explicitType === 'attp_registration';
    if (explicitType) {
      // First parse any explicit structured tokens inside the attribute value.
      const matchedExplicitToken = extractCertsFromFreeText(attr.rawValue, certs, seen, {
        allowUnlabeledDrugReg,
      });
      if (!matchedExplicitToken && isValidCertFallbackToken(explicitType, attr.rawValue)) {
        addCert(certs, seen, explicitType, attr.rawValue);
      }
    } else {
      extractCertsFromFreeText(attr.rawValue, certs, seen, { allowUnlabeledDrugReg });
    }
  }

  const title = sanitizeText(input.title, MAX_TITLE_LENGTH);
  const description = sanitizeMultilineText(input.description, MAX_DESCRIPTION_LENGTH);
  if (title) extractCertsFromFreeText(title, certs, seen);
  if (description) extractCertsFromFreeText(description, certs, seen);

  return certs;
}

/**
 * Pure, deterministic end-to-end extractor for public packaging identifiers
 * (GTIN/EAN/UPC, MPN, market code), ISO-3166-1 alpha-2 country of origin, and
 * Vietnamese regulatory certification numbers.
 */
export function extractProductOrigin(
  input: ProductOriginExtractionInput
): ProductOriginExtractionResult {
  const identifiers: ExtractedProductIdentifier[] = [];
  const seenIdentifiers = new Set<string>();
  const rejected: RejectedOriginCandidate[] = [];

  const title = sanitizeText(input.title, MAX_TITLE_LENGTH);
  const description = sanitizeMultilineText(input.description, MAX_DESCRIPTION_LENGTH);
  const attrs = collectAttributes(input);
  // Extract certifications first so verified regulatory certificate numbers
  // (e.g. labeled GC-/VS- drug registrations) are never also emitted as brand_mpn.
  const certifications = extractRegulatoryCertifications(input);
  const extractedCertNumberSet = new Set(certifications.map(c => c.cert_number.toUpperCase()));

  const pushIdentifier = (entry: ExtractedProductIdentifier): void => {
    const key = `${entry.identifier_type}:${entry.normalized_value}`;
    if (seenIdentifiers.has(key)) return;
    seenIdentifiers.add(key);
    identifiers.push(entry);
  };

  const tryGtin = (raw: unknown, field: string, contextLabel?: string): void => {
    if (raw === null || raw === undefined) return;
    if (typeof raw !== 'string') return;
    const trimmed = raw.trim();
    if (!trimmed) return;
    const parsed = validateAndNormalizeGtin(trimmed, { contextLabel });
    if (!parsed.ok) {
      rejected.push({
        kind: 'identifier',
        reason: parsed.reason,
        field,
        redacted_hint: redactHint(trimmed, parsed.reason),
      });
      return;
    }
    pushIdentifier({
      identifier_type: parsed.identifier_type,
      identifier_value: parsed.identifier_value,
      normalized_value: parsed.normalized_value,
      gtin14: parsed.gtin14,
      market_code: null,
      gs1_prefix_country: parsed.gs1_prefix_country,
      source: EXTRACTOR_SOURCE,
      db_provenance: DB_EXTRACTED_PROVENANCE,
    });
  };

  const tryMpn = (raw: unknown, field: string, marketCodeBucket: Set<string>): void => {
    if (raw === null || raw === undefined || typeof raw !== 'string') return;
    const trimmed = sanitizeText(raw, MAX_MPN_LENGTH + 16);
    if (!trimmed) return;

    // If an MPN field actually carries a sensitive token or embedded PII digit run,
    // record a redacted rejection and drop it.
    const sensitiveReason = classifySensitiveDigitRun(trimmed);
    if (sensitiveReason) {
      rejected.push({
        kind: 'identifier',
        reason: sensitiveReason,
        field,
        redacted_hint: redactHint(trimmed, sensitiveReason),
      });
      return;
    }

    // If an MPN attribute actually contains a pure-digit barcode, route to GTIN validator.
    const digitsOnly = trimmed.replace(/[\s-]+/g, '');
    if (PURE_DIGITS_RE.test(digitsOnly)) {
      if (digitsOnly.length === 8 || digitsOnly.length === 13 || digitsOnly.length === 14) {
        const gtinCheck = validateAndNormalizeGtin(trimmed);
        if (gtinCheck.ok) {
          pushIdentifier({
            identifier_type: gtinCheck.identifier_type,
            identifier_value: gtinCheck.identifier_value,
            normalized_value: gtinCheck.normalized_value,
            gtin14: gtinCheck.gtin14,
            market_code: null,
            gs1_prefix_country: gtinCheck.gs1_prefix_country,
            source: EXTRACTOR_SOURCE,
            db_provenance: DB_EXTRACTED_PROVENANCE,
          });
        }
      }
      return;
    }

    if (isRetailerInternalSku(trimmed)) {
      rejected.push({
        kind: 'identifier',
        reason: 'invalid_mpn',
        field,
        redacted_hint: redactHint(trimmed, 'retailer_sku_rejected'),
      });
      return;
    }

    if (isLowercaseUrlSlug(trimmed)) {
      rejected.push({
        kind: 'identifier',
        reason: 'invalid_mpn',
        field,
        redacted_hint: redactHint(trimmed, 'url_slug_rejected'),
      });
      return;
    }

    const mpn = normalizeBrandMpn(trimmed);
    if (!mpn) return;
    if (extractedCertNumberSet.has(mpn)) {
      rejected.push({
        kind: 'identifier',
        reason: 'invalid_mpn',
        field,
        redacted_hint: redactHint(trimmed, 'cert_number_collision'),
      });
      return;
    }
    const embeddedMarketCodes = extractMarketCodes(mpn);
    const embeddedMarket = embeddedMarketCodes.length === 1 ? embeddedMarketCodes[0]! : null;
    pushIdentifier({
      identifier_type: 'brand_mpn',
      identifier_value: mpn,
      normalized_value: mpn,
      gtin14: null,
      market_code: embeddedMarket,
      gs1_prefix_country: null,
      source: EXTRACTOR_SOURCE,
      db_provenance: DB_EXTRACTED_PROVENANCE,
    });
    for (const mc of embeddedMarketCodes) {
      marketCodeBucket.add(mc);
    }
  };

  // Track market codes by priority tier so comparison prose never overrides explicit title/MPN codes.
  const structuredMarketCodes = new Set<string>();
  const titleMarketCodes = new Set<string>();
  const descriptionMarketCodes = new Set<string>();

  // 1. Direct top-level GTIN / barcode / MPN fields
  tryGtin(input.gtin, 'gtin');
  tryGtin(input.barcode, 'barcode');
  tryGtin(input.ean, 'ean');
  tryGtin(input.upc, 'upc');
  tryMpn(input.mpn, 'mpn', structuredMarketCodes);

  if (typeof input.sku === 'string' && input.sku.trim()) {
    for (const mc of extractMarketCodes(input.sku)) {
      structuredMarketCodes.add(mc);
    }
  }

  // 2. Structured attributes and specifications
  const attrOriginCountries = new Set<string>();
  const hasListingBrandMismatch = detectListingBrandMismatch(input.expectedBrand, attrs);
  let sawSentinelOriginAttr = false;

  for (const attr of attrs) {
    const sensitiveReason = classifySensitiveContext(attr.foldedName);
    if (sensitiveReason) {
      rejected.push({
        kind: 'identifier',
        reason: sensitiveReason,
        field: 'attribute:<redacted>',
        redacted_hint: redactHint(attr.rawValue, sensitiveReason),
      });
      continue;
    }

    if (BARCODE_ATTR_NAMES.has(attr.foldedName)) {
      // GTIN/EAN/UPC values must be passed as strings so leading zeros (e.g. UPC-A 036...)
      // are never silently stripped by JavaScript number parsing.
      if (attr.wasNumeric) {
        rejected.push({
          kind: 'identifier',
          reason: 'non_gtin_format',
          field: `attribute:${attr.rawName}`,
          redacted_hint: redactHint(attr.rawValue, 'numeric_barcode_rejected'),
        });
        continue;
      }
      tryGtin(attr.rawValue, `attribute:${attr.rawName}`, attr.rawName);
      continue;
    }

    if (MPN_ATTR_NAMES.has(attr.foldedName)) {
      tryMpn(attr.rawValue, `attribute:${attr.rawName}`, structuredMarketCodes);
      continue;
    }

    if (MARKET_CODE_ATTR_NAMES.has(attr.foldedName)) {
      const upperVal = attr.rawValue.toUpperCase().trim();
      if (TWO_LETTER_MARKET_CODES.has(upperVal) || SINGLE_LETTER_MARKET_CODES.has(upperVal)) {
        structuredMarketCodes.add(upperVal);
      } else {
        for (const mc of extractMarketCodes(attr.rawValue)) {
          structuredMarketCodes.add(mc);
        }
      }
      continue;
    }

    if (ORIGIN_ATTR_NAMES.has(attr.foldedName) && !isBrandOriginAttr(attr.foldedName)) {
      if (hasListingBrandMismatch) {
        rejected.push({
          kind: 'origin_country',
          reason: 'brand_mismatch_origin',
          field: `attribute:${attr.rawName}`,
          redacted_hint: 'origin:brand_mismatch',
        });
        continue;
      }
      if (ORIGIN_SENTINEL_RE.test(attr.rawValue)) {
        sawSentinelOriginAttr = true;
        rejected.push({
          kind: 'origin_country',
          reason: 'sentinel_origin',
          field: `attribute:${attr.rawName}`,
          redacted_hint: 'origin:sentinel',
        });
        continue;
      }
      const iso2 = normalizeOriginCountryIso2(attr.rawValue);
      if (iso2) {
        attrOriginCountries.add(iso2);
      } else {
        rejected.push({
          kind: 'origin_country',
          reason: 'ambiguous_origin',
          field: `attribute:${attr.rawName}`,
          redacted_hint: 'origin:ambiguous_or_unknown',
        });
      }
    }
  }

  // 3. Free-text labeled GTINs, MPNs, sensitive PII rejection audit, and origin extraction
  const textOriginCountries = new Set<string>();

  if (description) {
    // Audit explicitly labeled sensitive PII/IMEI/Serial values in description so dry-runs
    // surface redacted rejection telemetry without ever persisting raw values.
    for (const [pattern, reason] of SENSITIVE_TEXT_SCAN_RULES) {
      pattern.lastIndex = 0;
      let count = 0;
      let match: RegExpExecArray | null;
      while ((match = pattern.exec(description)) !== null) {
        count += 1;
        if (count > MAX_REGEX_MATCHES) break;
        const captured = match[1];
        if (!captured) continue;
        rejected.push({
          kind: 'identifier',
          reason,
          field: 'description',
          redacted_hint: redactHint(captured, reason),
        });
      }
    }

    LABELED_BARCODE_IN_TEXT_RE.lastIndex = 0;
    let barcodeMatches = 0;
    let barcodeMatch: RegExpExecArray | null;
    while ((barcodeMatch = LABELED_BARCODE_IN_TEXT_RE.exec(description)) !== null) {
      barcodeMatches += 1;
      if (barcodeMatches > MAX_REGEX_MATCHES) break;
      const captured = barcodeMatch[1];
      if (!captured) continue;
      // Guard against immediately preceding sensitive keywords like "MST / Barcode:"
      const prefixWindow = description.slice(
        Math.max(0, barcodeMatch.index - 24),
        barcodeMatch.index
      );
      const prefixRejection = classifySensitiveContext(foldDiacritics(prefixWindow));
      if (prefixRejection) {
        rejected.push({
          kind: 'identifier',
          reason: prefixRejection,
          field: 'description',
          redacted_hint: redactHint(captured, prefixRejection),
        });
        continue;
      }
      tryGtin(captured, 'description');
    }

    MPN_LABELED_TEXT_RE.lastIndex = 0;
    let mpnMatches = 0;
    let mpnMatch: RegExpExecArray | null;
    while ((mpnMatch = MPN_LABELED_TEXT_RE.exec(description)) !== null) {
      mpnMatches += 1;
      if (mpnMatches > MAX_REGEX_MATCHES) break;
      const captured = mpnMatch[1];
      if (!captured) continue;
      const prefixWindow = description.slice(Math.max(0, mpnMatch.index - 28), mpnMatch.index);
      if (NEGATED_OR_COMPARISON_MARKET_PREFIX_RE.test(prefixWindow)) {
        continue;
      }
      tryMpn(captured, 'description', descriptionMarketCodes);
    }

    LABELED_ORIGIN_IN_TEXT_RE.lastIndex = 0;
    let originMatches = 0;
    let originMatch: RegExpExecArray | null;
    while ((originMatch = LABELED_ORIGIN_IN_TEXT_RE.exec(description)) !== null) {
      originMatches += 1;
      if (originMatches > MAX_REGEX_MATCHES) break;
      const fullMatch = originMatch[0] ?? '';
      const captured = originMatch[1]?.trim() ?? '';
      if (!captured) continue;
      // Exclude "Xuất xứ thương hiệu: Mỹ" / "Brand origin: US"
      if (
        BRAND_ORIGIN_PREFIX_GUARD_RE.test(fullMatch) ||
        /^th[uư][oơ]ng\s{1,2}hi[eệ]u/iu.test(captured)
      ) {
        continue;
      }
      const iso2 = normalizeOriginCountryIso2(captured);
      if (iso2) {
        if (hasListingBrandMismatch) {
          rejected.push({
            kind: 'origin_country',
            reason: 'brand_mismatch_origin',
            field: 'description',
            redacted_hint: 'origin:brand_mismatch',
          });
        } else {
          textOriginCountries.add(iso2);
        }
      }
    }

    for (const mc of extractMarketCodes(description)) {
      descriptionMarketCodes.add(mc);
    }
  }

  if (title) {
    for (const mc of extractMarketCodes(title)) {
      titleMarketCodes.add(mc);
    }
    // Also support explicit "Made in <Country>" directly in title if no attribute origin exists.
    if (attrOriginCountries.size === 0 && textOriginCountries.size === 0) {
      LABELED_ORIGIN_IN_TEXT_RE.lastIndex = 0;
      const titleOriginMatch = LABELED_ORIGIN_IN_TEXT_RE.exec(title);
      if (titleOriginMatch?.[1] && !BRAND_ORIGIN_PREFIX_GUARD_RE.test(titleOriginMatch[0])) {
        const iso2 = normalizeOriginCountryIso2(titleOriginMatch[1]);
        if (iso2) {
          if (hasListingBrandMismatch) {
            rejected.push({
              kind: 'origin_country',
              reason: 'brand_mismatch_origin',
              field: 'title',
              redacted_hint: 'origin:brand_mismatch',
            });
          } else {
            textOriginCountries.add(iso2);
          }
        }
      }
    }
  }

  // 4. Resolve market codes (structured > title > description)
  const winningMarketCodes =
    structuredMarketCodes.size > 0
      ? structuredMarketCodes
      : titleMarketCodes.size > 0
        ? titleMarketCodes
        : descriptionMarketCodes;

  for (const mc of winningMarketCodes) {
    pushIdentifier({
      identifier_type: 'market_code',
      identifier_value: mc,
      normalized_value: mc,
      gtin14: null,
      market_code: mc,
      gs1_prefix_country: null,
      source: EXTRACTOR_SOURCE,
      db_provenance: DB_EXTRACTED_PROVENANCE,
    });
  }
  const resolvedMarketCode =
    winningMarketCodes.size === 1 ? ([...winningMarketCodes][0] ?? null) : null;

  // 5. Resolve physical country_of_origin (fail closed on conflict; NEVER fall back to GS1 prefix)
  let countryOfOrigin: string | null = null;
  if (attrOriginCountries.size === 1) {
    countryOfOrigin = [...attrOriginCountries][0] ?? null;
  } else if (attrOriginCountries.size > 1) {
    rejected.push({
      kind: 'origin_country',
      reason: 'ambiguous_origin',
      field: 'attributes',
      redacted_hint: 'origin:conflicting_attributes',
    });
  } else if (!sawSentinelOriginAttr) {
    if (textOriginCountries.size === 1) {
      countryOfOrigin = [...textOriginCountries][0] ?? null;
    } else if (textOriginCountries.size > 1) {
      rejected.push({
        kind: 'origin_country',
        reason: 'ambiguous_origin',
        field: 'description',
        redacted_hint: 'origin:conflicting_text',
      });
    }
  }

  // 6. Resolve top-level gs1_prefix_country (strictly separate from country_of_origin)
  const gs1Countries = new Set<string>();
  for (const id of identifiers) {
    if (id.gs1_prefix_country) {
      gs1Countries.add(id.gs1_prefix_country);
    }
  }
  const gs1PrefixCountry = gs1Countries.size === 1 ? ([...gs1Countries][0] ?? null) : null;

  return {
    identifiers,
    country_of_origin: countryOfOrigin,
    gs1_prefix_country: gs1PrefixCountry,
    market_code: resolvedMarketCode,
    certifications,
    rejected,
  };
}

// ---------------------------------------------------------------------------
// Permutation-invariant master-level origin consensus across sibling listings
// ---------------------------------------------------------------------------

export interface MasterOriginSignal {
  readonly countryOfOrigin: string;
  readonly sourcePriority: number;
  readonly confidence: number;
}

export interface MasterOriginConsensus {
  readonly countryOfOrigin: string | null;
  readonly winningTier: {
    readonly sourcePriority: number;
    readonly confidence: number;
  } | null;
  readonly conflictInWinningTier: boolean;
}

/**
 * Resolves a master product's physical `country_of_origin` across all sibling
 * listings and explicit master specifications in a strictly permutation-invariant
 * manner. Selects the highest `(sourcePriority, confidence)` tier with non-null
 * origins; resolves cleanly when that tier agrees on a single ISO-2 country,
 * and fails closed (`countryOfOrigin: null`, `conflictInWinningTier: true`)
 * when equal-strength sources in the winning tier disagree.
 */
export function resolveMasterOriginConsensus(
  signals: readonly MasterOriginSignal[]
): MasterOriginConsensus {
  let bestTier: { readonly sourcePriority: number; readonly confidence: number } | null = null;
  const bestTierOrigins = new Set<string>();

  for (const signal of signals) {
    const origin = typeof signal.countryOfOrigin === 'string' ? signal.countryOfOrigin.trim() : '';
    if (!origin) continue;
    const sourcePriority = Number.isFinite(signal.sourcePriority) ? signal.sourcePriority : 0;
    const confidence = Number.isFinite(signal.confidence) ? signal.confidence : 0;
    if (bestTier === null) {
      bestTier = { sourcePriority, confidence };
      bestTierOrigins.add(origin);
      continue;
    }
    const tierDiff =
      sourcePriority !== bestTier.sourcePriority
        ? sourcePriority > bestTier.sourcePriority
          ? 1
          : -1
        : confidence !== bestTier.confidence
          ? confidence > bestTier.confidence
            ? 1
            : -1
          : 0;
    if (tierDiff > 0) {
      bestTier = { sourcePriority, confidence };
      bestTierOrigins.clear();
      bestTierOrigins.add(origin);
    } else if (tierDiff === 0) {
      bestTierOrigins.add(origin);
    }
  }

  if (bestTier === null) {
    return {
      countryOfOrigin: null,
      winningTier: null,
      conflictInWinningTier: false,
    };
  }
  if (bestTierOrigins.size === 1) {
    return {
      countryOfOrigin: [...bestTierOrigins][0] ?? null,
      winningTier: bestTier,
      conflictInWinningTier: false,
    };
  }
  return {
    countryOfOrigin: null,
    winningTier: bestTier,
    conflictInWinningTier: true,
  };
}
